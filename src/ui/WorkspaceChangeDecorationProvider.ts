import * as path from 'path';
import * as vscode from 'vscode';
import { resolveSafeLocalPath } from '../domain/paths';
import type { SyncChange, SyncChangeStatus } from '../domain/types';

const CHANGE_DECORATIONS: Partial<Record<SyncChangeStatus, {
  badge: string;
  tooltip: string;
  color: string;
}>> = {
  localAdded: {
    badge: 'A',
    tooltip: 'Ecode：本地新增',
    color: 'gitDecoration.addedResourceForeground',
  },
  localModified: {
    badge: 'M',
    tooltip: 'Ecode：本地修改',
    color: 'gitDecoration.modifiedResourceForeground',
  },
  localDeleted: {
    badge: 'D',
    tooltip: 'Ecode：本地删除',
    color: 'gitDecoration.deletedResourceForeground',
  },
  remoteAdded: remoteDecoration('远端新增，等待拉取'),
  remoteModified: remoteDecoration('远端修改，等待拉取'),
  remoteDeleted: remoteDecoration('远端删除，等待拉取'),
  conflict: {
    badge: '!',
    tooltip: 'Ecode：同步冲突',
    color: 'gitDecoration.conflictingResourceForeground',
  },
  unsupported: {
    badge: '!',
    tooltip: 'Ecode：不支持同步',
    color: 'list.warningForeground',
  },
};

export class WorkspaceChangeDecorationProvider implements vscode.FileDecorationProvider {
  private readonly changed = new vscode.EventEmitter<vscode.Uri | vscode.Uri[] | undefined>();
  readonly onDidChangeFileDecorations = this.changed.event;

  private sourceRoot: string | undefined;
  private changes = new Map<string, { localPath: string; status: SyncChangeStatus }>();

  update(sourceRoot: string | undefined, changes: readonly SyncChange[]): void {
    const root = sourceRoot ? path.resolve(sourceRoot) : undefined;
    const previous = this.changes;
    const next = new Map<string, { localPath: string; status: SyncChangeStatus }>();
    if (root) {
      for (const change of changes) {
        if (change.status === 'clean') {
          continue;
        }
        try {
          const localPath = resolveSafeLocalPath(root, change.path);
          next.set(remotePathKey(change.path), { localPath, status: change.status });
        } catch {
          // Unsupported remote names may have no corresponding Explorer URI.
        }
      }
    }
    const sameRoot = this.sourceRoot && root
      ? path.relative(this.sourceRoot, root) === ''
      : this.sourceRoot === root;
    this.sourceRoot = root;
    this.changes = next;
    if (!sameRoot) {
      this.changed.fire(undefined);
      return;
    }

    const changedPaths = new Set<string>();
    for (const [key, old] of previous) {
      if (next.get(key)?.localPath !== old.localPath) {
        changedPaths.add(old.localPath);
      }
    }
    for (const [key, current] of next) {
      const old = previous.get(key);
      if (old?.status !== current.status || old.localPath !== current.localPath) {
        changedPaths.add(current.localPath);
      }
    }
    if (changedPaths.size > 0) {
      this.changed.fire(Array.from(changedPaths, localPath => vscode.Uri.file(localPath)));
    }
  }

  provideFileDecoration(uri: vscode.Uri): vscode.FileDecoration | undefined {
    const remotePath = this.remotePath(uri);
    if (!remotePath) {
      return undefined;
    }
    const change = this.changes.get(remotePathKey(remotePath));
    return change && changeDecoration(change.status);
  }

  dispose(): void {
    this.changed.dispose();
  }

  private remotePath(uri: vscode.Uri): string | undefined {
    if (!this.sourceRoot || uri.scheme !== 'file') {
      return undefined;
    }
    const relative = path.relative(this.sourceRoot, uri.fsPath);
    if (
      !relative
      || relative === '..'
      || relative.startsWith(`..${path.sep}`)
      || path.isAbsolute(relative)
    ) {
      return undefined;
    }
    return relative.split(path.sep).join('/');
  }
}

function changeDecoration(status: SyncChangeStatus): vscode.FileDecoration | undefined {
  const decoration = CHANGE_DECORATIONS[status];
  return decoration
    ? {
        badge: decoration.badge,
        tooltip: decoration.tooltip,
        color: new vscode.ThemeColor(decoration.color),
        propagate: true,
      }
    : undefined;
}

function remoteDecoration(tooltip: string): {
  badge: string;
  tooltip: string;
  color: string;
} {
  return { badge: '↓', tooltip: `Ecode：${tooltip}`, color: 'charts.blue' };
}

function remotePathKey(value: string): string {
  return value.toLocaleLowerCase('en-US');
}
