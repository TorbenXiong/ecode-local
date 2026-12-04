import type { Dirent } from 'fs';
import * as fs from 'fs/promises';
import * as path from 'path';
import { assertNoCaseCollisions, assertNoSymlinkSegments, resolveSafeLocalPath } from '../domain/paths';
import {
  formatResourceLimit,
  hashFileBytes,
  hashText,
  isSupportedText,
  MAX_RESOURCE_BYTES,
  textByteSize,
} from '../domain/text';
import type { FileKind, LocalFileState, LocalFileSummary, SyncChange } from '../domain/types';

export interface LocalScan {
  files: Map<string, LocalFileState>;
  directories: Set<string>;
  unsupported: SyncChange[];
}

interface LocalFileEntry {
  absolute: string;
  relative: string;
}

export class LocalWorkspaceScanner {
  private statusRevision = 0;
  private statusSnapshot?: {
    root: string;
    resourceRoots: string;
    files: Map<string, LocalFileSummary>;
    directories: Set<string>;
    unsupported: Map<string, SyncChange>;
  };

  constructor(private readonly readConcurrency = 8) {}

  async scanForStatus(
    syncRoot: string,
    resourceRoots: ReadonlySet<string>,
    changedPaths?: ReadonlySet<string>,
  ): Promise<{ files: ReadonlyMap<string, LocalFileSummary>; unsupported: SyncChange[] }> {
    const rootsKey = JSON.stringify([...resourceRoots].sort());
    const revision = ++this.statusRevision;
    const previous = this.statusSnapshot;
    if (changedPaths && previous?.root === syncRoot && previous.resourceRoots === rootsKey) {
      // Apply a complete batch together. An interrupted or ambiguous batch needs reconciliation.
      this.statusSnapshot = undefined;
      const parentEntries = new Map<string, Promise<Map<string, Dirent>>>();
      const updates = await mapConcurrent([...changedPaths], this.readConcurrency, async relative => {
        const parent = path.posix.dirname(relative);
        if (!relative || previous.directories.has(relative)
          || (parent !== '.' && !previous.directories.has(parent))) {
          return undefined;
        }
        let absolute: string;
        try {
          absolute = resolveSafeLocalPath(syncRoot, relative);
          assertNoSymlinkSegments(syncRoot, absolute);
        } catch {
          return undefined;
        }
        // Use the directory entry's exact spelling, including during case-only renames.
        let entries = parentEntries.get(parent);
        if (!entries) {
          entries = fs.readdir(path.dirname(absolute), { withFileTypes: true })
            .then(items => new Map(items.map(item => [item.name, item])));
          parentEntries.set(parent, entries);
        }
        try {
          const siblings = await entries;
          const name = path.basename(absolute);
          const entry = siblings.get(name);
          if (entry && !entry.isFile()) {
            return undefined;
          }
          if (!entry && [...siblings.keys()].some(item => item.toLowerCase() === name.toLowerCase())) {
            return undefined;
          }
          const warnings: SyncChange[] = [];
          const file = entry && await this.readDiscoveredFile(
            { absolute, relative }, warnings, isResourcePath(relative, resourceRoots),
          );
          return { relative, file, warning: warnings[0] };
        } catch (error: unknown) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code === 'ENOENT' || code === 'ENOTDIR') {
            return undefined;
          }
          throw error;
        }
      });
      if (updates.every(update => update !== undefined)) {
        const files = new Map(previous.files);
        const unsupported = new Map(previous.unsupported);
        for (const { relative, file, warning } of updates) {
          if (file) {
            files.set(relative, fileSummary(file));
          } else {
            files.delete(relative);
          }
          if (warning) {
            unsupported.set(relative, warning);
          } else {
            unsupported.delete(relative);
          }
        }
        try {
          assertNoCaseCollisions([...files.keys(), ...unsupported.keys()]);
          if (this.statusRevision === revision) {
            this.statusSnapshot = { ...previous, files, unsupported };
          }
          return {
            files,
            unsupported: [...unsupported.values()].sort((a, b) => a.path.localeCompare(b.path)),
          };
        } catch {
          // A watcher may deliver just the new spelling of a case-only rename.
          // Reconcile on disk so a real collision is still reported by the full scan.
        }
      }
    }
    return this.scan(syncRoot, resourceRoots);
  }

  async scan(
    syncRoot: string,
    resourceRoots: ReadonlySet<string> = new Set(),
    directory?: string,
  ): Promise<LocalScan> {
    const revision = ++this.statusRevision;
    this.statusSnapshot = undefined;
    const files = new Map<string, LocalFileState>();
    const directories = new Set<string>();
    const unsupported: SyncChange[] = [];
    const start = directory ? resolveSafeLocalPath(syncRoot, directory) : syncRoot;
    if (directory) {
      assertNoSymlinkSegments(syncRoot, start);
    }
    try {
      await fs.access(start);
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw error;
      }
      return { files, directories, unsupported };
    }

    const discoveredFiles: LocalFileEntry[] = [];
    const pendingDirectories = [start];
    for (let index = 0; index < pendingDirectories.length; index++) {
      const directory = pendingDirectories[index];
      for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
        const absolute = path.join(directory, entry.name);
        const relative = path.relative(syncRoot, absolute).split(path.sep).join('/');
        if (entry.isSymbolicLink()) {
          unsupported.push({
            path: relative,
            status: 'unsupported',
            message: '不跟随符号链接',
          });
        } else if (entry.isDirectory()) {
          directories.add(relative);
          pendingDirectories.push(absolute);
        } else if (entry.isFile()) {
          discoveredFiles.push({ absolute, relative });
        }
      }
    }

    const scanned = await mapConcurrent(
      discoveredFiles,
      this.readConcurrency,
      entry => this.readDiscoveredFile(
        entry,
        unsupported,
        isResourcePath(entry.relative, resourceRoots),
      ),
    );
    for (const file of scanned) {
      if (file) {
        files.set(file.path, file);
      }
    }
    assertNoCaseCollisions(files.keys());
    assertNoCaseCollisions(directories);
    unsupported.sort((left, right) => left.path.localeCompare(right.path));
    // 增量刷新需要完整环境索引，目录扫描只能返回给本次拉取使用。
    if (directory === undefined && this.statusRevision === revision) {
      this.statusSnapshot = {
        root: syncRoot,
        resourceRoots: JSON.stringify([...resourceRoots].sort()),
        files: new Map([...files].map(([name, file]) => [name, fileSummary(file)])),
        directories: new Set(directories),
        unsupported: new Map(unsupported.map(change => [change.path, change])),
      };
    }
    return { files, directories, unsupported };
  }

  async readFileIfExists(
    localPath: string,
    remotePath: string,
    kind: FileKind = 'text',
  ): Promise<LocalFileState | undefined> {
    try {
      const stat = await fs.lstat(localPath);
      if (stat.isSymbolicLink()) {
        throw new Error(`同步路径包含符号链接: ${localPath}`);
      }
      if (kind === 'resource') {
        const stat = await fs.stat(localPath);
        if (stat.size > MAX_RESOURCE_BYTES) {
          throw new Error(`资源文件超过 ${formatResourceLimit()} 上限: ${remotePath}`);
        }
        const result = await hashFileBytes(localPath);
        return {
          path: remotePath,
          kind: 'resource',
          sourcePath: localPath,
          hash: result.hash,
          size: result.size,
        };
      }
      const buffer = await fs.readFile(localPath);
      const content = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
      if (!isSupportedText(content)) {
        throw new Error(`当前版本不支持非文本本地文件: ${remotePath}`);
      }
      return {
        path: remotePath,
        kind: 'text',
        content,
        hash: hashText(content),
        size: textByteSize(content),
      };
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return undefined;
      }
      throw error;
    }
  }

  private async readDiscoveredFile(
    entry: LocalFileEntry,
    unsupported: SyncChange[],
    resource: boolean,
  ): Promise<LocalFileState | undefined> {
    if (resource) {
      const stat = await fs.stat(entry.absolute);
      if (stat.size > MAX_RESOURCE_BYTES) {
        unsupported.push({
          path: entry.relative,
          status: 'unsupported',
          kind: 'resource',
          localSize: stat.size,
          message: `资源文件超过 ${formatResourceLimit()} 上限`,
        });
        return undefined;
      }
      const result = await hashFileBytes(entry.absolute);
      return {
        path: entry.relative,
        kind: 'resource',
        sourcePath: entry.absolute,
        hash: result.hash,
        size: result.size,
      };
    }
    const buffer = await fs.readFile(entry.absolute);
    let content: string;
    try {
      content = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
    } catch {
      unsupported.push({
        path: entry.relative,
        status: 'unsupported',
        message: '当前版本仅支持 UTF-8 文本',
      });
      return undefined;
    }
    if (!isSupportedText(content)) {
      unsupported.push({
        path: entry.relative,
        status: 'unsupported',
        message: '当前版本不支持二进制文件',
      });
      return undefined;
    }
    return {
      path: entry.relative,
      kind: 'text',
      content,
      hash: hashText(content),
      size: textByteSize(content),
    };
  }
}

function fileSummary({ path, kind, hash, size }: LocalFileState): LocalFileSummary {
  return { path, kind, hash, size };
}

export function isResourcePath(
  remotePath: string,
  resourceRoots: ReadonlySet<string>,
): boolean {
  for (const root of resourceRoots) {
    if (remotePath === root || remotePath.startsWith(`${root}/`)) {
      return true;
    }
  }
  return false;
}

async function mapConcurrent<T, R>(
  values: T[],
  concurrency: number,
  operation: (value: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(values.length);
  let nextIndex = 0;
  const workers = Array.from(
    { length: Math.min(Math.max(1, concurrency), values.length) },
    async () => {
      while (true) {
        const index = nextIndex++;
        if (index >= values.length) {
          return;
        }
        results[index] = await operation(values[index], index);
      }
    },
  );
  await Promise.all(workers);
  return results;
}
