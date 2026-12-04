import * as path from 'path';
import * as vscode from 'vscode';
import { findGbkIncompatibleCharacters, formatUnicodeCodePoint } from '../domain/gbk';
import { isSupportedText } from '../domain/text';
import { EcodeCompileError, EcodeCompiler } from '../sync/EcodeCompiler';
import { isResourcePath } from '../sync/LocalWorkspaceScanner';

export function registerSourceDiagnostics(
  sourceRoot: string,
  getResourceRoots: () => Promise<ReadonlySet<string>>,
  output: vscode.LogOutputChannel,
): vscode.Disposable {
  const collection = vscode.languages.createDiagnosticCollection('ecode-source');
  const compiler = new EcodeCompiler();
  let disposed = false;

  const save = vscode.workspace.onDidSaveTextDocument(async document => {
    if (document.uri.scheme !== 'file') {
      return;
    }
    const relative = path.relative(sourceRoot, document.uri.fsPath);
    if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`)
      || path.isAbsolute(relative)) {
      return;
    }
    const remotePath = relative.split(path.sep).join('/');
    const version = document.version;
    try {
      const roots = await getResourceRoots();
      if (disposed || document.isClosed || document.version !== version) {
        return;
      }
      collection.set(document.uri, isResourcePath(remotePath, roots)
        ? [] : diagnoseText(document, remotePath, compiler));
    } catch (error: unknown) {
      if (!disposed && document.version === version) {
        collection.delete(document.uri);
        output.warn(`保存时源码检查失败: ${remotePath}: ${String(error)}`);
      }
    }
  });
  const close = vscode.workspace.onDidCloseTextDocument(document => collection.delete(document.uri));
  return new vscode.Disposable(() => {
    disposed = true;
    save.dispose();
    close.dispose();
    collection.dispose();
  });
}

function diagnoseText(
  document: vscode.TextDocument,
  remotePath: string,
  compiler: EcodeCompiler,
): vscode.Diagnostic[] {
  const source = document.getText();
  if (!isSupportedText(source)) {
    return [];
  }
  const diagnostics = findGbkIncompatibleCharacters(source).map(issue => {
    const start = new vscode.Position(issue.line - 1, issue.column - 1);
    const range = new vscode.Range(start, start.translate(0, issue.character.length));
    return new vscode.Diagnostic(
      range,
      `GBK 无法保存字符 ${JSON.stringify(issue.character)} (${formatUnicodeCodePoint(issue.codePoint)})`,
      vscode.DiagnosticSeverity.Error,
    );
  });
  try {
    compiler.compile(remotePath, source);
  } catch (error: unknown) {
    if (!(error instanceof EcodeCompileError)) {
      throw error;
    }
    const start = new vscode.Position(error.position?.line ?? 0, error.position?.column ?? 0);
    const range = document.validateRange(new vscode.Range(start, start.translate(0, 1)));
    diagnostics.push(new vscode.Diagnostic(range, error.message.split('\n')[0], vscode.DiagnosticSeverity.Error));
  }
  for (const diagnostic of diagnostics) {
    diagnostic.source = 'Ecode';
  }
  return diagnostics;
}
