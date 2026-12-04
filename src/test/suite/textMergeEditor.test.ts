import * as assert from 'assert';
import * as fs from 'fs/promises';
import * as path from 'path';
import * as vscode from 'vscode';
import { openTextMergeEditor } from '../../ui/TextMergeEditor';

suite('Native text merge editor', () => {
  test('opens the three input files in a merge tab with a separate result', async () => {
    const workspace = vscode.workspace.workspaceFolders?.[0];
    assert.ok(workspace, 'Native merge test requires the temporary test workspace');
    // VS Code on Windows can keep a directory watcher open until the test host exits.
    // runTest removes the entire test workspace after that host has stopped.
    const root = await fs.mkdtemp(path.join(workspace.uri.fsPath, 'ecode-merge-editor-'));
    const inputs = { base: path.join(root, 'base.js'), local: path.join(root, 'local.js'),
      remote: path.join(root, 'remote.js'), result: path.join(root, 'ecode-test-result.js') };
    try {
      await Promise.all([
        fs.writeFile(inputs.base, 'base A\ncommon\nbase B\n'),
        fs.writeFile(inputs.local, 'local A\ncommon\nbase B\n'),
        fs.writeFile(inputs.remote, 'base A\ncommon\nremote B\n'),
        fs.writeFile(inputs.result, '<<<<<<< 本地\n=======\n>>>>>>> 远端\n'),
      ]);
      await openTextMergeEditor(inputs);
      const tab = () => vscode.window.tabGroups.all.flatMap(group => group.tabs)
        .find(item => item.label.includes(path.basename(inputs.result)));
      const deadline = Date.now() + 5000;
      let accepted: { successful: boolean } | undefined;
      while (!accepted && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 30));
        if (tab()?.isActive) {
          accepted = await vscode.commands.executeCommand('mergeEditor.acceptMerge');
        }
      }
      assert.ok(accepted?.successful);
      assert.strictEqual((await fs.readFile(inputs.result, 'utf8')).replace(/\r\n/g, '\n'),
        'local A\ncommon\nremote B\n');
    } finally {
      const openedTabs = vscode.window.tabGroups.all.flatMap(group => group.tabs)
        .filter(tab => tab.label.includes(path.basename(inputs.result)));
      if (openedTabs.length) {
        await vscode.window.tabGroups.close(openedTabs);
      }
    }
  });
});
