import * as assert from 'assert';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { registerSourceDiagnostics } from '../../ui/SourceDiagnostics';

suite('Ecode save diagnostics', () => {
  test('marks saved source positions and clears errors after a fix', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ecode-diagnostics-'));
    const sourceRoot = path.join(root, 'active');
    const log = vscode.window.createOutputChannel('Ecode diagnostics test', { log: true });
    const subscription = registerSourceDiagnostics(sourceRoot, async () => new Set(['assets']), log);
    try {
      await fs.mkdir(path.join(sourceRoot, 'assets'), { recursive: true });
      const open = async (file: string): Promise<vscode.TextDocument> => {
        await fs.writeFile(file, '');
        return vscode.workspace.openTextDocument(vscode.Uri.file(file));
      };
      const outside = await open(path.join(root, 'outside.js'));
      const resource = await open(path.join(sourceRoot, 'assets', 'raw.js'));
      const source = await open(path.join(sourceRoot, 'component.jsx'));
      const broken = '// 😀›\nconst = ;';
      await saveText(outside, broken);
      await saveText(resource, broken);
      await saveText(source, broken);
      const issues = await waitForDiagnostics(source, 3);
      assert.deepStrictEqual(issues.map(issue => source.getText(issue.range)).sort(),
        ['😀', '›', '='].sort());
      assert.ok(issues.every(issue => issue.severity === vscode.DiagnosticSeverity.Error));
      assert.ok(issues.some(issue => issue.message.includes('前端编译失败')));
      assert.strictEqual(ecodeDiagnostics(outside).length, 0);
      assert.strictEqual(ecodeDiagnostics(resource).length, 0);

      await saveText(source, 'const component = <div />;');
      await waitForDiagnostics(source, 0);
      const css = await open(path.join(sourceRoot, 'style.css'));
      await saveText(css, '/* › */');
      const [issue] = await waitForDiagnostics(css, 1);
      assert.match(issue.message, /GBK/);
      subscription.dispose();
      await waitForDiagnostics(css, 0);
    } finally {
      subscription.dispose();
      log.dispose();
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});

async function saveText(document: vscode.TextDocument, value: string): Promise<void> {
  const edit = new vscode.WorkspaceEdit();
  edit.replace(document.uri, new vscode.Range(document.positionAt(0),
    document.positionAt(document.getText().length)), value);
  assert.ok(await vscode.workspace.applyEdit(edit));
  assert.ok(await document.save());
}

function ecodeDiagnostics(document: vscode.TextDocument): vscode.Diagnostic[] {
  return vscode.languages.getDiagnostics(document.uri).filter(issue => issue.source === 'Ecode');
}

async function waitForDiagnostics(document: vscode.TextDocument, count: number): Promise<vscode.Diagnostic[]> {
  const deadline = Date.now() + 3000;
  while (ecodeDiagnostics(document).length !== count && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  const issues = ecodeDiagnostics(document);
  assert.strictEqual(issues.length, count, document.uri.fsPath);
  return issues;
}
