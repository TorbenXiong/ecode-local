import * as vscode from 'vscode';
import * as path from 'path';
import { readFile } from 'fs/promises';
import {
  parseEcodeComponentCalls,
  type EcodeComponentCall,
} from './componentRegistry';

const SOURCE_GLOB = '**/*.{js,jsx,ts,tsx}';
const EXCLUDE_GLOB = '**/{node_modules,out,dist,.git,.vscode-test,.ecode-local}/**';
const INDEX_CONCURRENCY = 8;
const SOURCE_LANGUAGES = new Set([
  'javascript',
  'javascriptreact',
  'typescript',
  'typescriptreact',
]);

export interface IndexedEcodeComponentCall extends EcodeComponentCall {
  uri: vscode.Uri;
  range: vscode.Range;
}

export interface RegisteredEcodeComponent {
  appId: string;
  name: string;
  definitions: readonly IndexedEcodeComponentCall[];
}

export class WorkspaceComponentRegistry implements vscode.Disposable {
  private readonly disposables: vscode.Disposable[];
  private readonly changed = new vscode.EventEmitter<vscode.Uri>();
  readonly onDidChange = this.changed.event;
  private readonly callsByUri = new Map<
    string,
    readonly IndexedEcodeComponentCall[]
  >();
  private readonly uriRevisions = new Map<string, number>();
  private sourceRoots: string[] = [];
  private readonly indexed = new Set<string>();
  private readonly pending = new Map<string, Promise<void>>();
  private activeReads = 0;
  private readonly waitingReads: Array<() => void> = [];

  constructor() {
    const watcher = vscode.workspace.createFileSystemWatcher(SOURCE_GLOB);
    this.disposables = [
      this.changed,
      watcher,
      watcher.onDidCreate(uri => this.refreshTrackedFile(uri)),
      watcher.onDidChange(uri => this.refreshTrackedFile(uri)),
      watcher.onDidDelete(uri => {
        if (this.tracks(uri)) {
          this.removeUri(uri);
        }
      }),
      vscode.workspace.onDidOpenTextDocument(document => {
        if (isSourceDocument(document) && this.tracks(document.uri)) {
          this.updateDocument(document);
        }
      }),
      vscode.workspace.onDidCloseTextDocument(document => {
        if (isSourceDocument(document) && this.tracks(document.uri)) {
          if (document.uri.scheme === 'untitled') {
            this.removeUri(document.uri);
          } else {
            this.refreshTrackedFile(document.uri);
          }
        }
      }),
      vscode.workspace.onDidChangeTextDocument(event => {
        if (isSourceDocument(event.document) && this.tracks(event.document.uri)) {
          this.updateDocument(event.document);
        }
      }),
    ];
  }

  dispose(): void {
    for (const disposable of this.disposables) {
      disposable.dispose();
    }
  }

  async getRegisteredComponents(
    appId: string,
    sourceUri?: vscode.Uri,
  ): Promise<readonly RegisteredEcodeComponent[]> {
    await this.ensureIndex(this.sourceRootFor(sourceUri));
    const definitions = this.callsForSource(sourceUri)
      .filter(call => call.kind === 'definition' && call.appId === appId);
    const grouped = new Map<string, IndexedEcodeComponentCall[]>();
    for (const definition of definitions) {
      const calls = grouped.get(definition.name) ?? [];
      calls.push(definition);
      grouped.set(definition.name, calls);
    }
    return [...grouped.entries()]
      .map(([name, calls]) => ({
        appId,
        name,
        definitions: calls,
      }))
      .sort((left, right) => left.name.localeCompare(right.name));
  }

  async getSnapshot(
    sourceRoot: string,
  ): Promise<readonly IndexedEcodeComponentCall[]> {
    const root = path.resolve(sourceRoot);
    await this.ensureIndex(root);
    return this.currentCalls()
      .filter(call =>
        call.uri.scheme === 'file'
        && isInside(root, path.resolve(call.uri.fsPath)))
      .sort(compareCalls);
  }

  async refreshSourceRoot(sourceRoot: string): Promise<void> {
    const root = path.resolve(sourceRoot);
    this.sourceRoots = uniqueSourceRoots([...this.sourceRoots, root]);
    await this.ensureIndex(root, true);
  }

  private async scan(root: string): Promise<void> {
    const fileUris = await vscode.workspace.findFiles(
      root ? new vscode.RelativePattern(root, SOURCE_GLOB) : SOURCE_GLOB,
      EXCLUDE_GLOB,
    );
    const discovered = new Set(fileUris.map(uri => uri.toString()));
    // Open documents may be unsaved or outside the set returned by findFiles.
    for (const document of vscode.workspace.textDocuments) {
      if (!isSourceDocument(document) || discovered.has(document.uri.toString())) {
        continue;
      }
      if (!root || (document.uri.scheme === 'file' && isInside(root, document.uri.fsPath))) {
        if (document.uri.scheme === 'untitled') {
          this.updateDocument(document);
        } else {
          // Deleted files can remain open in the editor.
          try {
            await vscode.workspace.fs.stat(document.uri);
            fileUris.push(document.uri);
            discovered.add(document.uri.toString());
          } catch {
            this.removeUri(document.uri);
          }
        }
      }
    }
    let next = 0;
    const worker = async (): Promise<void> => {
      while (next < fileUris.length) {
        await this.loadFile(fileUris[next++]);
      }
    };
    await Promise.all(Array.from({ length: Math.min(INDEX_CONCURRENCY, fileUris.length) }, worker));

    const staleUris = [...this.callsByUri.keys()]
      .map(key => vscode.Uri.parse(key))
      .filter(uri =>
        uri.scheme === 'file'
        && (!root || isInside(root, path.resolve(uri.fsPath)))
        && !discovered.has(uri.toString()));
    for (const uri of staleUris) {
      try {
        await vscode.workspace.fs.stat(uri);
        await this.loadFile(uri);
      } catch {
        this.removeUri(uri);
      }
    }
  }

  setSourceRoots(sourceRoots: readonly string[]): void {
    this.sourceRoots = uniqueSourceRoots(sourceRoots);
  }

  async getDefinitions(
    call: EcodeComponentCall,
    sourceUri?: vscode.Uri,
  ): Promise<vscode.Location[]> {
    await this.ensureIndex(this.sourceRootFor(sourceUri));
    return this.findDefinitions(call, sourceUri);
  }

  async getReferences(
    call: EcodeComponentCall,
    includeDeclaration: boolean,
    sourceUri?: vscode.Uri,
  ): Promise<vscode.Location[]> {
    await this.ensureIndex(this.sourceRootFor(sourceUri));
    return this.callsForSource(sourceUri)
      .filter(candidate =>
        sameComponent(candidate, call)
        && (includeDeclaration || candidate.kind === 'reference'))
      .map(candidate => new vscode.Location(candidate.uri, candidate.range));
  }

  private findDefinitions(
    call: EcodeComponentCall,
    sourceUri?: vscode.Uri,
  ): vscode.Location[] {
    return this.callsForSource(sourceUri)
      .filter(candidate =>
        candidate.kind === 'definition'
        && sameComponent(candidate, call))
      .map(candidate => new vscode.Location(candidate.uri, candidate.range));
  }

  private async ensureIndex(root = '', force = false): Promise<void> {
    const pending = this.pending.get(root);
    if (pending) {
      return pending;
    }
    if (!force && this.indexed.has(root)) {
      return;
    }
    const scan = this.scan(root);
    this.pending.set(root, scan);
    try {
      await scan;
      this.indexed.add(root);
    } finally {
      if (this.pending.get(root) === scan) {
        this.pending.delete(root);
      }
    }
  }

  private tracks(uri: vscode.Uri): boolean {
    if (this.indexed.has('') || this.pending.has('')) {
      return true;
    }
    return uri.scheme === 'file' && [...this.indexed, ...this.pending.keys()]
      .some(root => isInside(root, uri.fsPath));
  }

  private refreshTrackedFile(uri: vscode.Uri): void {
    if (this.tracks(uri)) {
      void this.loadFile(uri);
    }
  }

  private async loadFile(
    uri: vscode.Uri,
  ): Promise<void> {
    const key = uri.toString();
    const revision = this.bumpRevision(key);
    try {
      const document = vscode.workspace.textDocuments
        .find(candidate => candidate.uri.toString() === key);
      const source = document && isSourceDocument(document)
        ? document.getText()
        : await this.readSource(uri, key, revision);
      if (source !== undefined && this.uriRevisions.get(key) === revision) {
        this.setCalls(uri, indexCalls(uri, source));
      }
    } catch {
      if ((this.uriRevisions.get(key) ?? 0) === revision) {
        if (this.callsByUri.delete(key)) {
          this.changed.fire(uri);
        }
      }
    }
  }

  private async readSource(uri: vscode.Uri, key: string, revision: number): Promise<string | undefined> {
    if (this.activeReads < INDEX_CONCURRENCY) {
      this.activeReads++;
    } else {
      await new Promise<void>(resolve => this.waitingReads.push(resolve));
    }
    try {
      if (this.uriRevisions.get(key) !== revision) {
        return undefined;
      }
      const bytes = uri.scheme === 'file'
        ? await readFile(uri.fsPath)
        : await vscode.workspace.fs.readFile(uri);
      return new TextDecoder().decode(bytes);
    } finally {
      const next = this.waitingReads.shift();
      if (next) {
        next();
      } else {
        this.activeReads--;
      }
    }
  }

  private updateDocument(document: vscode.TextDocument): void {
    const key = document.uri.toString();
    this.bumpRevision(key);
    this.setCalls(document.uri, indexCalls(document.uri, document.getText()));
  }

  private removeUri(uri: vscode.Uri): void {
    const key = uri.toString();
    this.bumpRevision(key);
    if (this.callsByUri.delete(key)) {
      this.changed.fire(uri);
    }
  }

  private bumpRevision(key: string): number {
    const revision = (this.uriRevisions.get(key) ?? 0) + 1;
    this.uriRevisions.set(key, revision);
    return revision;
  }

  private setCalls(
    uri: vscode.Uri,
    calls: readonly IndexedEcodeComponentCall[],
  ): void {
    const key = uri.toString();
    const previous = this.callsByUri.get(key) ?? [];
    if (calls.length > 0) {
      this.callsByUri.set(key, calls);
    } else {
      this.callsByUri.delete(key);
    }
    if (!sameCalls(previous, calls)) {
      this.changed.fire(uri);
    }
  }

  private currentCalls(): readonly IndexedEcodeComponentCall[] {
    return [...this.callsByUri.values()].flat();
  }

  private callsForSource(
    sourceUri?: vscode.Uri,
  ): readonly IndexedEcodeComponentCall[] {
    const sourceRoot = this.sourceRootFor(sourceUri);
    return sourceRoot
      ? this.currentCalls().filter(call =>
        call.uri.scheme === 'file'
        && isInside(sourceRoot, path.resolve(call.uri.fsPath)))
      : this.currentCalls();
  }

  private sourceRootFor(uri?: vscode.Uri): string | undefined {
    return uri?.scheme === 'file'
      ? this.sourceRoots.find(root => isInside(root, uri.fsPath))
      : undefined;
  }
}

function uniqueSourceRoots(sourceRoots: readonly string[]): string[] {
  return [...new Set(sourceRoots.map(sourceRoot => path.resolve(sourceRoot)))]
    .sort((left, right) => right.length - left.length);
}

function sameCalls(
  left: readonly IndexedEcodeComponentCall[],
  right: readonly IndexedEcodeComponentCall[],
): boolean {
  return left.length === right.length
    && left.every((call, index) => {
      const candidate = right[index];
      return candidate !== undefined
        && call.kind === candidate.kind
        && call.appId === candidate.appId
        && call.name === candidate.name
        && call.nameRange.start === candidate.nameRange.start
        && call.nameRange.end === candidate.nameRange.end
        && call.range.isEqual(candidate.range);
    });
}

function isInside(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative === ''
    || (!relative.startsWith(`..${path.sep}`)
      && relative !== '..'
      && !path.isAbsolute(relative));
}

function compareCalls(
  left: IndexedEcodeComponentCall,
  right: IndexedEcodeComponentCall,
): number {
  return left.appId.localeCompare(right.appId)
    || left.name.localeCompare(right.name)
    || left.kind.localeCompare(right.kind)
    || left.uri.fsPath.localeCompare(right.uri.fsPath)
    || left.range.start.line - right.range.start.line
    || left.range.start.character - right.range.start.character;
}

function isSourceDocument(document: vscode.TextDocument): boolean {
  return SOURCE_LANGUAGES.has(document.languageId)
    && (document.uri.scheme === 'file' || document.uri.scheme === 'untitled');
}

function sameComponent(
  left: EcodeComponentCall,
  right: EcodeComponentCall,
): boolean {
  return left.appId === right.appId && left.name === right.name;
}

function indexCalls(
  uri: vscode.Uri,
  source: string,
): readonly IndexedEcodeComponentCall[] {
  return parseEcodeComponentCalls(source).map(call => ({
    ...call,
    uri,
    range: rangeAtOffsets(source, call.nameRange.start, call.nameRange.end),
  }));
}

function rangeAtOffsets(
  source: string,
  start: number,
  end: number,
): vscode.Range {
  return new vscode.Range(
    positionAtOffset(source, start),
    positionAtOffset(source, end),
  );
}

function positionAtOffset(source: string, offset: number): vscode.Position {
  const prefix = source.slice(0, offset);
  const line = (prefix.match(/\n/g) ?? []).length;
  const lastLineBreak = prefix.lastIndexOf('\n');
  return new vscode.Position(
    line,
    offset - (lastLineBreak + 1),
  );
}
