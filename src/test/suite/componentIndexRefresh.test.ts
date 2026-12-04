import * as assert from 'assert';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { AiSupportService } from '../../ai/AiSupportService';
import type { ConnectionProfile } from '../../domain/types';
import { WorkspaceComponentRegistry } from '../../language/WorkspaceComponentRegistry';
import type { WorkspaceFormMetadataRegistry } from '../../language/WorkspaceFormMetadataRegistry';

suite('组件索引与 AI 增量刷新', () => {
  test('uses the active source root for first completion and keeps open edits in its snapshot', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ecode-index-scopes-'));
    const registry = new WorkspaceComponentRegistry();
    try {
      const dev = path.join(root, 'dev');
      const prod = path.join(root, 'prod');
      for (const directory of [dev, prod]) {
        await fs.mkdir(directory);
        await fs.writeFile(path.join(directory, 'entry.js'),
          `ecodeSDK.setCom("app", "${path.basename(directory)}", Widget);`);
      }
      registry.setSourceRoots([dev, prod]);
      const uri = vscode.Uri.file(path.join(dev, 'entry.js'));
      // Opening both documents also exercises out-of-workspace source roots.
      const doc = await vscode.workspace.openTextDocument(uri);
      await vscode.workspace.openTextDocument(vscode.Uri.file(path.join(prod, 'entry.js')));
      assert.deepStrictEqual(
        (await registry.getRegisteredComponents('app', uri)).map(item => item.name),
        ['dev'],
      );
      const changed = new Promise<void>(resolve => {
        const subscription = registry.onDidChange(changedUri => {
          if (changedUri.toString() === uri.toString()) {
            subscription.dispose();
            resolve();
          }
        });
      });
      const edit = new vscode.WorkspaceEdit();
      edit.replace(uri, new vscode.Range(0, 0, 0, doc.lineAt(0).text.length),
        'ecodeSDK.setCom("app", "edited", Widget);');
      assert.ok(await vscode.workspace.applyEdit(edit));
      await changed;
      assert.deepStrictEqual((await registry.getSnapshot(dev)).map(item => item.name), ['edited']);
      await vscode.window.showTextDocument(doc);
      await vscode.commands.executeCommand('undo');
    } finally {
      registry.dispose();
      await fs.rm(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
    }
  });

  test('automatic component updates reuse public files and form data, explicit refresh repairs them', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ecode-index-refresh-'));
    let rescans = 0;
    let formReads = 0;
    const registry = {
      refreshSourceRoot: async () => { rescans++; },
      getSnapshot: async () => [],
    } as unknown as WorkspaceComponentRegistry;
    const forms = {
      getSnapshot: () => { formReads++; return []; },
    } as unknown as WorkspaceFormMetadataRegistry;
    const profile: ConnectionProfile = {
      version: 4, environmentId: 'dev', environmentDirectory: 'dev', workspaceFolder: root,
      serverUrl: 'https://example.test', username: 'tester',
    };
    const output = vscode.window.createOutputChannel('ecode-ai-test', { log: true });
    const service = new AiSupportService(registry, forms, 'test', output,
      path.resolve(__dirname, '..', '..', '..'));
    try {
      const first = await service.refresh(profile, 'automatic');
      const globals = path.join(first.commonDirectory, 'ecode-globals.d.ts');
      await fs.writeFile(globals, 'modified');
      assert.deepStrictEqual((await service.refresh(profile, 'components')).changedFiles, []);
      assert.strictEqual(await fs.readFile(globals, 'utf8'), 'modified');
      assert.strictEqual(rescans, 0);
      assert.strictEqual(formReads, 1);
      assert.deepStrictEqual((await service.refresh(profile)).changedFiles, [globals]);
      assert.strictEqual(rescans, 1);
      assert.strictEqual(formReads, 2);
      await service.remove(profile);
      assert.ok((await service.refresh(profile, 'components')).changedFiles.includes(globals));
    } finally {
      output.dispose();
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
