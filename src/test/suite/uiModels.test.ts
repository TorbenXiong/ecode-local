import * as assert from 'assert';
import type * as vscode from 'vscode';
import type {
  ChangeSet,
  EnvironmentProfile,
  LifecycleChangeRecord,
  PushRecord,
  SyncChange,
} from '../../domain/types';
import type { EcodeSyncService } from '../../sync/EcodeSyncService';
import { EcodeTreeProvider } from '../../ui/EcodeTreeProvider';
import { PromotionDiffProvider } from '../../ui/PromotionDiffProvider';
import {
  BASELINE_SCHEME,
  LOCAL_SCHEME,
  REMOTE_SCHEME,
  VirtualDocumentProvider,
  virtualUri,
} from '../../ui/VirtualDocumentProvider';

suite('Ecode UI models', () => {
  test('refreshes the existing active environment node for local file changes', () => {
    const provider = new EcodeTreeProvider();
    const dev: EnvironmentProfile = {
      version: 2,
      id: 'dev',
      name: '开发',
      directory: 'dev',
      serverUrl: 'http://localhost',
      username: 'tester',
      workspaceFolder: process.cwd(),
    };
    const prod = { ...dev, id: 'prod', name: '生产', directory: 'prod' };
    provider.update([
      { environment: prod, active: false },
      { environment: dev, active: true },
    ]);
    const [active, inactive] = provider.getChildren();
    const events: unknown[] = [];
    const listener = provider.onDidChangeTreeData(node => events.push(node));
    const changes: SyncChange[] = [{ path: 'Type/only.js', status: 'localAdded' }];
    provider.updateLocalChanges(prod.id, changes);
    provider.updateLocalChanges('missing', changes);
    assert.deepStrictEqual(events, []);

    provider.updateLocalChanges(dev.id, changes);
    assert.strictEqual(events.length, 1);
    assert.strictEqual(events[0], active);
    assert.strictEqual(provider.getChildren()[1], inactive);
    const group = provider.getChildren(active).find(node =>
      node.type === 'group' && node.label === '变更 (1)');
    assert.ok(group);
    assert.deepStrictEqual(provider.getChildren(group), [{ type: 'change', change: changes[0] }]);
    listener.dispose();
  });

  test('groups source, sync state, and changes below each environment', () => {
    const provider = new EcodeTreeProvider();
    const changes: SyncChange[] = [{
      path: 'Type/a.js',
      status: 'conflict',
      conflictReason: 'bothModified',
    }];
    const environment: EnvironmentProfile = {
      version: 2,
      id: 'test',
      name: '集成测试环境',
      directory: 'integration_env',
      serverUrl: 'http://localhost:8099',
      username: 'tester',
      workspaceFolder: 'D:\\workspace',
    };
    const inactiveEnvironment: EnvironmentProfile = {
      version: 2,
      id: 'prod',
      name: '生产环境',
      directory: 'prod_01',
      serverUrl: 'https://prod.example.com',
      username: 'publisher',
      workspaceFolder: 'D:\\workspace',
    };
    const pushRecord: PushRecord = {
      schemaVersion: 1,
      id: 'PUSH-20260730120000-test',
      name: '采购校验推送',
      environmentId: environment.id,
      createdAt: '2026-07-30T12:00:00.000Z',
      status: 'succeeded',
      requestedPaths: ['Type/a.js'],
      files: [{
        path: 'Type/a.js',
        operation: 'modify',
        verifiedAt: '2026-07-30T12:00:00.000Z',
      }],
    };
    const changeSet: ChangeSet = {
      schemaVersion: 2,
      id: 'CS-20260730121000-test',
      name: '采购校验',
      sourceEnvironmentId: environment.id,
      createdAt: '2026-07-30T12:10:00.000Z',
      updatedAt: '2026-07-30T12:10:00.000Z',
      files: {
        'Type/a.js': pushRecord.files[0],
      },
      lifecycleChanges: {
        'filePreload:type/a.js': {
          kind: 'filePreload',
          path: 'Type/a.js',
          before: false,
          after: true,
          verifiedAt: '2026-07-30T12:05:00.000Z',
        },
      },
    };
    const lifecycleRecord: LifecycleChangeRecord = {
      schemaVersion: 1,
      id: 'LIFECYCLE-test',
      environmentId: environment.id,
      createdAt: '2026-07-30T12:05:00.000Z',
      change: changeSet.lifecycleChanges!['filePreload:type/a.js'],
    };

    provider.update([{
      environment,
      active: true,
      lastSync: '2026/7/23 17:00:00',
      changes,
      pushRecords: [pushRecord],
      lifecycleRecords: [lifecycleRecord],
    }, {
      environment: inactiveEnvironment,
      active: false,
      lastSync: '2026/7/22 12:00:00',
    }], [changeSet]);
    const roots = provider.getChildren();
    const labels = roots.map(item => provider.getTreeItem(item).label);
    const activeRoot = roots.find(item =>
      provider.getTreeItem(item).label === '集成测试环境');
    const environmentChildren = activeRoot
      ? provider.getChildren(activeRoot)
      : [];
    const syncGroup = environmentChildren.find(item =>
      provider.getTreeItem(item).label === '连接与同步');
    const changesGroup = environmentChildren.find(item =>
      provider.getTreeItem(item).label === '变更 (1)');
    const syncLabels = syncGroup
      ? provider.getChildren(syncGroup).map(item => provider.getTreeItem(item).label)
      : [];
    const sourceDirectory = environmentChildren
      .map(item => provider.getTreeItem(item))
      .find(item => item.label === '源码目录');
    const conflict = changesGroup
      ? provider.getChildren(changesGroup)[0]
      : undefined;
    const promotion = roots.find(item =>
      provider.getTreeItem(item).label === '跨环境变更集');
    const pushGroup = environmentChildren.find(item =>
      provider.getTreeItem(item).label === '推送记录 (1)');
    const pushNode = pushGroup
      ? provider.getChildren(pushGroup)[0]
      : undefined;
    const lifecycleGroup = environmentChildren.find(item =>
      provider.getTreeItem(item).label === '生命周期记录 (1)');
    const lifecycleGroupItem = lifecycleGroup
      ? provider.getTreeItem(lifecycleGroup)
      : undefined;
    const lifecycleItem = lifecycleGroup
      ? provider.getTreeItem(provider.getChildren(lifecycleGroup)[0])
      : undefined;
    const pushItem = pushNode ? provider.getTreeItem(pushNode) : undefined;
    const pushFile = pushNode
      ? provider.getTreeItem(provider.getChildren(pushNode)[0])
      : undefined;
    const changeSetNode = promotion
      ? provider.getChildren(promotion).find(item =>
          provider.getTreeItem(item).label === changeSet.name)
      : undefined;
    const changeSetItem = changeSetNode
      ? provider.getTreeItem(changeSetNode)
      : undefined;
    const changeSetFile = changeSetNode
      ? provider.getTreeItem(provider.getChildren(changeSetNode)[0])
      : undefined;
    const changeSetLifecycle = changeSetNode
      ? provider.getTreeItem(provider.getChildren(changeSetNode)[1])
      : undefined;

    assert.deepStrictEqual(labels, [
      '集成测试环境',
      '生产环境',
      '跨环境变更集',
    ]);
    assert.ok(syncLabels.includes('上次同步'));
    assert.strictEqual(sourceDirectory?.description, 'integration_env/');
    assert.strictEqual(provider.getTreeItem(activeRoot!).description, '当前环境');
    assert.strictEqual(themeIconId(provider.getTreeItem(activeRoot!)), 'server-environment');
    assert.ok(sourceDirectory?.resourceUri?.fsPath.endsWith('integration_env'));
    assert.strictEqual(themeIconId(sourceDirectory!), 'root-folder');
    assert.strictEqual(themeIconColor(sourceDirectory!), undefined);
    provider.setLifecycleLoading(true);
    const loadingSourceDirectory = provider.getChildren(activeRoot!)
      .map(item => provider.getTreeItem(item))
      .find(item => item.label === '源码目录');
    assert.strictEqual(themeIconId(loadingSourceDirectory!), 'sync~spin');
    assert.strictEqual(themeIconColor(loadingSourceDirectory!), 'charts.blue');
    assert.match(String(loadingSourceDirectory?.tooltip), /正在刷新/);
    provider.setLifecycleLoading(false);
    const readySourceDirectory = provider.getChildren(activeRoot!)
      .map(item => provider.getTreeItem(item))
      .find(item => item.label === '源码目录');
    assert.strictEqual(themeIconId(readySourceDirectory!), 'root-folder');
    assert.ok(!environmentChildren.some(item =>
      provider.getTreeItem(item).label === 'Ecode 源码结构'));
    assert.strictEqual(themeIconId(provider.getTreeItem(syncGroup!)), 'sync');
    assert.strictEqual(themeIconId(provider.getTreeItem(changesGroup!)), 'source-control');
    assert.strictEqual(themeIconId(provider.getTreeItem(conflict!)), 'warning');
    assert.strictEqual(themeIconId(provider.getTreeItem(promotion!)), 'git-pull-request');
    assert.strictEqual(themeIconId(provider.getTreeItem(pushGroup!)), 'history');
    assert.strictEqual(pushItem?.command, undefined);
    assert.strictEqual(pushItem?.label, pushRecord.name);
    assert.strictEqual(pushItem?.contextValue, 'ecode.pushRecord');
    assert.strictEqual(pushFile?.command?.command, 'ecode.openPromotionDiff');
    assert.strictEqual(pushFile?.contextValue, 'ecode.pushRecordFile');
    assert.strictEqual(lifecycleItem?.contextValue, 'ecode.lifecycleRecord');
    assert.strictEqual(lifecycleGroupItem?.contextValue, 'ecode.lifecycleRecordsGroup.active');
    assert.strictEqual(lifecycleItem?.label, 'Type/a.js');
    assert.strictEqual(lifecycleItem?.description, '设置前置加载');
    assert.match(String(lifecycleItem?.tooltip), /停用 → 启用/);
    assert.strictEqual(changeSetItem?.contextValue, 'ecode.changeSet');
    assert.match(String(changeSetItem?.tooltip), /变更：1 个文件 · 1 项生命周期/);
    assert.strictEqual(changeSetFile?.command?.command, 'ecode.openPromotionDiff');
    assert.strictEqual(changeSetFile?.contextValue, 'ecode.changeSetFile');
    assert.strictEqual(changeSetLifecycle?.contextValue, 'ecode.changeSetLifecycle');
  });

  test('shows baseline initialization instead of reporting local changes', () => {
    const provider = new EcodeTreeProvider();
    const environment: EnvironmentProfile = {
      version: 2,
      id: 'integration',
      name: '集成环境',
      directory: 'integration_env',
      serverUrl: 'http://localhost:8099',
      username: 'tester',
      workspaceFolder: 'D:\\workspace',
    };

    provider.update([{
      environment,
      active: true,
      changes: [],
    }]);
    const environmentNode = provider.getChildren()[0];
    const syncGroup = provider.getChildren(environmentNode)
      .find(node => provider.getTreeItem(node).label === '连接与同步');
    const item = syncGroup
      ? provider.getChildren(syncGroup).map(node => provider.getTreeItem(node))
        .find(treeItem => treeItem.label === '当前环境尚未建立同步基线')
      : undefined;
    const lifecycleGroup = provider.getChildren(environmentNode)
      .map(node => provider.getTreeItem(node))
      .find(treeItem => treeItem.label === '生命周期记录 (0)');

    assert.strictEqual(item?.description, '请先执行全量拉取');
    assert.strictEqual(item?.command?.command, 'ecode.pull');
    assert.strictEqual(lifecycleGroup?.contextValue, 'ecode.lifecycleRecordsGroup');
  });

  test('uses native source icons and includes remote and locally added resources', () => {
    const provider = new EcodeTreeProvider();
    const environment: EnvironmentProfile = {
      version: 2,
      id: 'icons',
      name: '图标环境',
      directory: 'icons_env',
      serverUrl: 'http://localhost:8099',
      username: 'tester',
      workspaceFolder: 'D:\\workspace',
    };
    provider.update([{
      environment,
      active: true,
      lifecycleFresh: true,
      changes: [{
        path: 'Type/Released/resources/test.png',
        status: 'localAdded',
        kind: 'resource',
        localHash: 'local-resource-hash',
        localSize: 8,
      }],
      apps: [{
        appId: 'app-42',
        nodeId: 'released',
        path: 'Type/Released',
        status: 'released',
        preStateOrder: '10000',
        preloadFiles: ['Type/Released/app.js'],
        resourceRoots: ['Type/Released/resources'],
        resources: ['Type/Released/resources/logo.png'],
        configs: [],
        debugMode: 'n',
      }, {
        appId: 'app-unreleased',
        nodeId: 'plain',
        path: 'Type/Plain',
        status: '',
        preStateOrder: '10000',
        preloadFiles: [],
        resourceRoots: [],
        resources: [],
        configs: [],
        debugMode: 'n',
      }, {
        appId: 'system-app',
        nodeId: 'system',
        path: 'System',
        status: 'released',
        preStateOrder: '10000',
        preloadFiles: [],
        resourceRoots: [],
        resources: [],
        configs: [],
        debugMode: 'n',
      }],
      lifecycle: {
        capabilities: { systemInfo: true, releaseList: true },
        categories: [
          { id: 'type', path: 'Type' },
          { id: 'pending', path: 'Pending' },
          { id: 'empty', path: 'Unused' },
          { id: 'system', path: 'System' },
        ],
        folders: [{
          id: 'released',
          path: 'Type/Released',
          rootFolder: true,
          released: true,
          preStateOrder: '10000',
        }, {
          id: 'plain',
          path: 'Type/Plain',
          rootFolder: true,
          released: false,
          preStateOrder: '10000',
        }, {
          id: 'nested',
          path: 'Type/Plain/components',
          rootFolder: false,
          released: false,
        }, {
          id: 'unknown-release',
          path: 'Pending/Unknown',
          rootFolder: true,
          preStateOrder: '10000',
        }],
        files: [{
          id: 'app',
          path: 'Type/Released/app.js',
          fileType: 'js',
          preloadState: 'preloaded',
          canPreload: true,
        }, {
          id: 'normal',
          path: 'Type/Released/normal.js',
          fileType: 'js',
          preloadState: 'normal',
          canPreload: true,
        }, {
          id: 'postloaded',
          path: 'Type/Released/postloaded.js',
          fileType: 'js',
          preloadState: 'postloaded',
          canPreload: true,
        }, {
          id: 'unknown',
          path: 'Type/Released/unknown.js',
          fileType: 'js',
          preloadState: 'unknown',
          canPreload: true,
        }],
      },
    }]);

    const environmentNode = provider.getChildren()[0];
    const sourceDirectory = provider.getChildren(environmentNode)
      .find(node => provider.getTreeItem(node).label === '源码目录');
    assert.ok(sourceDirectory);
    const sourceNodes = provider.getChildren(sourceDirectory);
    const category = sourceNodes.find(node =>
      provider.getTreeItem(node).label === 'Type');
    const emptyCategory = sourceNodes.find(node =>
      provider.getTreeItem(node).label === 'Unused');
    const pendingCategory = sourceNodes.find(node =>
      provider.getTreeItem(node).label === 'Pending');
    const systemCategory = sourceNodes.find(node =>
      provider.getTreeItem(node).label === 'System');
    assert.ok(category);
    assert.ok(emptyCategory);
    assert.ok(pendingCategory);
    assert.ok(systemCategory);
    const categoryItem = provider.getTreeItem(category);
    const emptyCategoryItem = provider.getTreeItem(emptyCategory);
    const pendingCategoryItem = provider.getTreeItem(pendingCategory);
    const folders = provider.getChildren(category);
    const released = folders.find(node =>
      provider.getTreeItem(node).label === 'Released');
    const plain = folders.find(node =>
      provider.getTreeItem(node).label === 'Plain');
    assert.ok(released);
    assert.ok(plain);
    const releasedItem = provider.getTreeItem(released);
    const plainItem = provider.getTreeItem(plain);
    const unknownReleaseItem = provider.getTreeItem(
      provider.getChildren(pendingCategory)[0],
    );
    const nestedItem = provider.getTreeItem(provider.getChildren(plain)[0]);
    const releasedChildren = provider.getChildren(released);
    const fileItem = provider.getTreeItem(releasedChildren.find(node =>
      provider.getTreeItem(node).label === 'app.js')!);
    const normalFileItem = provider.getTreeItem(releasedChildren.find(node =>
      provider.getTreeItem(node).label === 'normal.js')!);
    const postloadedFileItem = provider.getTreeItem(releasedChildren.find(node =>
      provider.getTreeItem(node).label === 'postloaded.js')!);
    const unknownFileItem = provider.getTreeItem(releasedChildren.find(node =>
      provider.getTreeItem(node).label === 'unknown.js')!);
    const resources = releasedChildren.find(node =>
      provider.getTreeItem(node).label === 'resources');
    assert.ok(resources);
    const resourceItems = provider.getChildren(resources)
      .map(node => provider.getTreeItem(node));
    const remoteResourceItem = resourceItems.find(item => item.label === 'logo.png');
    const localResourceItem = resourceItems.find(item => item.label === 'test.png');

    assert.strictEqual(themeIconId(categoryItem), 'folder-library');
    assert.strictEqual(themeIconColor(categoryItem), 'charts.blue');
    assert.strictEqual(categoryItem.resourceUri?.scheme, 'ecode-lifecycle-tree');
    assert.ok(categoryItem.resourceUri?.path.endsWith('Type'));
    assert.strictEqual(categoryItem.contextValue, 'ecode.lifecycle.category');
    assert.strictEqual(categoryItem.description, undefined);
    assert.strictEqual(themeIconId(emptyCategoryItem), 'folder-library');
    assert.strictEqual(themeIconColor(emptyCategoryItem), 'disabledForeground');
    assert.ok(emptyCategoryItem.resourceUri?.path.endsWith('Unused'));
    assert.strictEqual(themeIconId(pendingCategoryItem), 'folder-library');
    assert.strictEqual(themeIconColor(pendingCategoryItem), 'disabledForeground');
    assert.match(String(pendingCategoryItem.tooltip), /发布状态未完全读取/);
    assert.strictEqual(themeIconId(releasedItem), 'package');
    assert.strictEqual(themeIconColor(releasedItem), 'charts.green');
    assert.strictEqual(releasedItem.contextValue, 'ecode.lifecycle.folder.released');
    assert.strictEqual(
      releasedItem.description,
      '前置 10000',
    );
    assert.match(String(releasedItem.tooltip), /App ID: app-42/);
    assert.match(String(releasedItem.tooltip), /发布状态: 已发布/);
    assert.match(String(releasedItem.tooltip), /资源数量: 1/);
    assert.strictEqual(themeIconId(plainItem), 'package');
    assert.strictEqual(themeIconColor(plainItem), 'disabledForeground');
    assert.strictEqual(plainItem.contextValue, 'ecode.lifecycle.folder.unreleased');
    assert.strictEqual(plainItem.description, '前置 10000');
    assert.match(String(plainItem.tooltip), /发布状态: 未发布/);
    assert.match(String(provider.getTreeItem(systemCategory).tooltip), /发布状态: 已发布/);
    assert.strictEqual(themeIconId(unknownReleaseItem), 'package');
    assert.strictEqual(themeIconColor(unknownReleaseItem), 'disabledForeground');
    assert.strictEqual(unknownReleaseItem.contextValue, 'ecode.lifecycle.folder.unknown');
    assert.strictEqual(unknownReleaseItem.description, '发布状态未知 · 10000');
    assert.match(String(unknownReleaseItem.tooltip), /Ecode 发布状态未知/);
    assert.strictEqual(
      new URLSearchParams(unknownReleaseItem.resourceUri?.query).get('state'),
      'unknown',
    );
    assert.strictEqual(themeIconId(nestedItem), 'folder-opened');
    assert.strictEqual(nestedItem.description, undefined);
    assert.strictEqual(
      nestedItem.tooltip,
      'Type/Plain/components\nEcode 内部文件夹',
    );
    assert.ok(nestedItem.resourceUri?.path.endsWith('components'));
    assert.strictEqual(nestedItem.contextValue, 'ecode.lifecycle.folder');
    assert.strictEqual(themeIconId(fileItem), undefined);
    assert.ok(fileItem.resourceUri?.path.endsWith('app.js'));
    assert.strictEqual(
      new URLSearchParams(fileItem.resourceUri?.query).get('kind'),
      'preload',
    );
    assert.strictEqual(
      new URLSearchParams(fileItem.resourceUri?.query).get('state'),
      'preloaded',
    );
    assert.strictEqual(fileItem.description, '前置加载');
    assert.strictEqual(fileItem.contextValue, 'ecode.lifecycle.file.preloaded');
    assert.strictEqual(normalFileItem.contextValue, 'ecode.lifecycle.file.preloadable');
    assert.strictEqual(postloadedFileItem.contextValue, 'ecode.lifecycle.file');
    assert.strictEqual(unknownFileItem.contextValue, 'ecode.lifecycle.file');
    assert.strictEqual(fileItem.command?.command, 'vscode.open');
    assert.strictEqual((fileItem.command?.arguments?.[0] as vscode.Uri).scheme, 'file');
    assert.strictEqual(remoteResourceItem?.command?.command, 'vscode.open');
    assert.strictEqual(localResourceItem?.command?.command, 'vscode.open');
  });

  test('renders a cached source tree immediately and schedules one live refresh', () => {
    const provider = new EcodeTreeProvider();
    let refreshes = 0;
    provider.setLifecycleRefreshHandler(() => refreshes++);
    const environment: EnvironmentProfile = {
      version: 2,
      id: 'cached',
      name: '缓存环境',
      directory: 'cached_env',
      serverUrl: 'http://localhost:8099',
      username: 'tester',
      workspaceFolder: 'D:\\workspace',
    };
    const lifecycle = {
      capabilities: { systemInfo: true, releaseList: true },
      categories: [{ id: 'type', path: 'Type' }],
      folders: [],
      files: [],
    };
    provider.update([{
      environment,
      active: true,
      lifecycle,
      lifecycleFresh: false,
    }]);

    const environmentNode = provider.getChildren()[0];
    const cachedSource = provider.getChildren(environmentNode)
      .find(node => provider.getTreeItem(node).label === '源码目录');
    assert.ok(cachedSource);
    assert.strictEqual(
      provider.getTreeItem(provider.getChildren(cachedSource)[0]).label,
      'Type',
    );
    assert.strictEqual(refreshes, 1);

    provider.update([{
      environment,
      active: true,
      lifecycle,
      lifecycleFresh: true,
    }]);
    const freshEnvironment = provider.getChildren()[0];
    const freshSource = provider.getChildren(freshEnvironment)
      .find(node => provider.getTreeItem(node).label === '源码目录');
    assert.ok(freshSource);
    provider.getChildren(freshSource);
    assert.strictEqual(refreshes, 1);
  });

  test('serves baseline and remote content through read-only virtual documents', async () => {
    const service = {
      getBaselineContent: async (remotePath: string) => `baseline:${remotePath}`,
      getLatestRemoteContent: async (remotePath: string) => `remote:${remotePath}`,
      getLocalContent: async (remotePath: string) => `local:${remotePath}`,
    } as EcodeSyncService;
    const remotePath = 'Type/含空格/a.js';
    const baseline = new VirtualDocumentProvider(BASELINE_SCHEME, service);
    const remote = new VirtualDocumentProvider(REMOTE_SCHEME, service);
    const local = new VirtualDocumentProvider(LOCAL_SCHEME, service);

    assert.strictEqual(
      await baseline.provideTextDocumentContent(virtualUri(BASELINE_SCHEME, remotePath)),
      `baseline:${remotePath}`,
    );
    assert.strictEqual(
      await remote.provideTextDocumentContent(virtualUri(REMOTE_SCHEME, remotePath)),
      `remote:${remotePath}`,
    );
    assert.strictEqual(
      await local.provideTextDocumentContent(virtualUri(LOCAL_SCHEME, remotePath)),
      `local:${remotePath}`,
    );
  });

  test('serves immutable push snapshots for file-level diffs', () => {
    const provider = new PromotionDiffProvider();
    const uris = provider.createDiff(
      'Type/a.js',
      'const before = true;\n',
      'const after = true;\n',
    );

    assert.strictEqual(
      provider.provideTextDocumentContent(uris.before),
      'const before = true;\n',
    );
    assert.strictEqual(
      provider.provideTextDocumentContent(uris.after),
      'const after = true;\n',
    );
  });

  test('evicts old promotion diffs after the configured history limit', () => {
    const provider = new PromotionDiffProvider(2);
    const first = provider.createDiff('Type/first.js', 'first-before', 'first-after');
    const second = provider.createDiff('Type/second.js', 'second-before', 'second-after');
    const third = provider.createDiff('Type/third.js', 'third-before', 'third-after');

    assert.strictEqual(provider.provideTextDocumentContent(first.before), '');
    assert.strictEqual(provider.provideTextDocumentContent(first.after), '');
    assert.strictEqual(provider.provideTextDocumentContent(second.before), 'second-before');
    assert.strictEqual(provider.provideTextDocumentContent(third.after), 'third-after');
  });
});

function themeIconId(item: {
  iconPath?: unknown;
}): string | undefined {
  return (item.iconPath as { id?: string } | undefined)?.id;
}

function themeIconColor(item: {
  iconPath?: unknown;
}): string | undefined {
  return (item.iconPath as { color?: { id?: string } } | undefined)?.color?.id;
}
