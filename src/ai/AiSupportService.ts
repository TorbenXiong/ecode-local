import * as fs from 'fs/promises';
import * as path from 'path';
import * as vscode from 'vscode';
import {
  ECODE_COMMON_DIRECTORY,
  ECODE_AI_DIRECTORY,
  ECODE_LOCAL_DIRECTORY,
} from '../domain/constants';
import { resolveEnvironmentSourceRoot } from '../domain/paths';
import { hashText } from '../domain/text';
import type { ConnectionProfile } from '../domain/types';
import type { WorkspaceComponentRegistry } from '../language/WorkspaceComponentRegistry';
import type {
  WorkspaceFormMetadataRegistry,
} from '../language/WorkspaceFormMetadataRegistry';
import {
  generateAiGuide,
  generateComponentDeclarations,
  generateGlobalDeclarations,
  generateWorkspaceComponents,
  generateWorkspaceFormMetadata,
} from './AiSupportGenerator';

const AGENTS_START = '<!-- ecode-local:ai-start -->';
const AGENTS_END = '<!-- ecode-local:ai-end -->';
const COMMON_MANAGED_FILES = [
  'ecode-globals.d.ts',
  'ecode-components.d.ts',
  'ecode-ai-guide.md',
  'skills/ecode-local/SKILL.md',
  'skills/ecode-local/agents/openai.yaml',
  'skills/ecode-local/references/actions.md',
  'skills/ecode-local/scripts/ecode-agent.cjs',
  'manifest.json',
] as const;
const ENVIRONMENT_MANAGED_FILES = [
  'workspace-components.md',
  'workspace-form-metadata.md',
  'manifest.json',
] as const;

export interface AiSupportRefreshResult {
  directory: string;
  commonDirectory: string;
  changedFiles: readonly string[];
}

export type AiRefreshMode = 'full' | 'automatic' | 'components';

export class AiSupportService {
  private operationQueue: Promise<void> = Promise.resolve();
  private commonFiles?: Record<string, string>;
  private readonly installedCommonDirectories = new Set<string>();
  private lastEnvironment?: { directory: string; files: Record<string, string> };

  constructor(
    private readonly registry: WorkspaceComponentRegistry,
    private readonly formRegistry: WorkspaceFormMetadataRegistry,
    private readonly extensionVersion: string,
    private readonly output: vscode.LogOutputChannel,
    private readonly extensionRoot: string,
  ) {}

  isEnabled(workspaceFolder: string): boolean {
    return vscode.workspace
      .getConfiguration('ecode', vscode.Uri.file(workspaceFolder))
      .get<boolean>('aiSupport.enabled', true);
  }

  refresh(
    profile: ConnectionProfile,
    mode: AiRefreshMode = 'full',
  ): Promise<AiSupportRefreshResult> {
    return this.enqueue(() => this.refreshNow(profile, mode));
  }

  private async refreshNow(
    profile: ConnectionProfile,
    mode: AiRefreshMode,
  ): Promise<AiSupportRefreshResult> {
    if (!this.isEnabled(profile.workspaceFolder)) {
      return {
        directory: environmentAiDirectory(profile),
        commonDirectory: commonAiDirectory(profile.workspaceFolder),
        changedFiles: [],
      };
    }
    const sourceRoot = resolveEnvironmentSourceRoot(
      profile.workspaceFolder,
      profile.environmentDirectory,
    );
    if (mode === 'full') {
      await this.registry.refreshSourceRoot(sourceRoot);
    }
    const calls = await this.registry.getSnapshot(sourceRoot);
    const directory = environmentAiDirectory(profile);
    const commonDirectory = commonAiDirectory(profile.workspaceFolder);
    const changedFiles: string[] = [];
    if (mode === 'full' || !this.installedCommonDirectories.has(commonDirectory)) {
      this.installedCommonDirectories.delete(commonDirectory);
      if (!this.commonFiles) {
        const common: Record<string, string> = {
          'ecode-globals.d.ts': generateGlobalDeclarations(),
          'ecode-components.d.ts': generateComponentDeclarations(),
          'ecode-ai-guide.md': generateAiGuide(),
          ...await this.loadSkillFiles(),
        };
        common['manifest.json'] = generatedManifest(this.extensionVersion, common);
        this.commonFiles = common;
      }
      await writeGeneratedFiles(commonDirectory, this.commonFiles, changedFiles);
      this.installedCommonDirectories.add(commonDirectory);
    }

    const previous = mode === 'components' && this.lastEnvironment?.directory === directory
      ? this.lastEnvironment.files
      : undefined;
    const components = generateWorkspaceComponents(
      profile.workspaceFolder,
      calls,
      profile.environmentDirectory,
    );
    if (previous?.['workspace-components.md'] === components) {
      return { directory, commonDirectory, changedFiles };
    }
    const environmentGenerated: Record<string, string> = {
      'workspace-components.md': components,
      'workspace-form-metadata.md': previous?.['workspace-form-metadata.md']
        ?? generateWorkspaceFormMetadata(this.formRegistry.getSnapshot(), profile.environmentDirectory),
    };
    environmentGenerated['manifest.json'] = generatedManifest(
      this.extensionVersion,
      environmentGenerated,
    );

    this.lastEnvironment = undefined;
    await writeGeneratedFiles(directory, environmentGenerated, changedFiles, previous);

    if (!previous) {
      const agentsFile = path.join(profile.workspaceFolder, 'AGENTS.md');
      const currentAgents = await readOptionalFile(agentsFile);
      const nextAgents = updateManagedAgentsContent(currentAgents, profile.environmentDirectory);
      if (nextAgents !== currentAgents && await writeIfChanged(agentsFile, nextAgents)) {
        changedFiles.push(agentsFile);
      }
    }
    this.lastEnvironment = { directory, files: environmentGenerated };
    if (changedFiles.length > 0) {
      this.output.info(
        `AI coding support refreshed: ${changedFiles
          .map(file => path.relative(profile.workspaceFolder, file))
          .join(', ')}`,
      );
    }
    return { directory, commonDirectory, changedFiles };
  }

  remove(
    profile: ConnectionProfile,
    environmentDirectories: readonly string[] = [profile.environmentDirectory],
  ): Promise<void> {
    return this.enqueue(() => this.removeNow(profile, environmentDirectories));
  }

  private async removeNow(
    profile: ConnectionProfile,
    environmentDirectories: readonly string[],
  ): Promise<void> {
    this.installedCommonDirectories.delete(commonAiDirectory(profile.workspaceFolder));
    this.lastEnvironment = undefined;
    await this.removeManagedDirectory(
      commonAiDirectory(profile.workspaceFolder),
      COMMON_MANAGED_FILES,
    );
    for (const environmentDirectory of new Set(environmentDirectories)) {
      await this.removeManagedDirectory(
        environmentAiDirectory({ ...profile, environmentDirectory }),
        ENVIRONMENT_MANAGED_FILES,
      );
    }

    const agentsFile = path.join(profile.workspaceFolder, 'AGENTS.md');
    const currentAgents = await readOptionalFile(agentsFile);
    if (currentAgents !== undefined) {
      const nextAgents = removeManagedAgentsContent(currentAgents);
      if (nextAgents !== currentAgents) {
        await writeIfChanged(agentsFile, nextAgents);
      }
    }
  }

  private async removeManagedDirectory(
    directory: string,
    managedFiles: readonly string[],
  ): Promise<void> {
    for (const name of managedFiles) {
      await removeOptionalFile(path.join(directory, name));
    }
    try {
      await fs.rmdir(directory);
    } catch (error: unknown) {
      if (!isFileSystemError(error, 'ENOENT') && !isFileSystemError(error, 'ENOTEMPTY')) {
        throw error;
      }
    }
    await removeEmptyDirectories([
      path.join(directory, 'skills', 'ecode-local', 'agents'),
      path.join(directory, 'skills', 'ecode-local', 'references'),
      path.join(directory, 'skills', 'ecode-local', 'scripts'),
      path.join(directory, 'skills', 'ecode-local'),
      path.join(directory, 'skills'),
      directory,
    ]);
  }

  guideUri(workspaceFolder: string): vscode.Uri {
    return vscode.Uri.file(path.join(
      commonAiDirectory(workspaceFolder),
      'ecode-ai-guide.md',
    ));
  }

  skillUri(workspaceFolder: string): vscode.Uri {
    return vscode.Uri.file(path.join(
      commonAiDirectory(workspaceFolder),
      'skills',
      'ecode-local',
      'SKILL.md',
    ));
  }

  cliUri(workspaceFolder: string): vscode.Uri {
    return vscode.Uri.file(path.join(
      commonAiDirectory(workspaceFolder),
      'skills',
      'ecode-local',
      'scripts',
      'ecode-agent.cjs',
    ));
  }

  private async loadSkillFiles(): Promise<Record<string, string>> {
    const sourceRoot = path.join(
      this.extensionRoot,
      'resources',
      'skills',
      'ecode-local',
    );
    const entries = [
      ['skills/ecode-local/SKILL.md', 'SKILL.md'],
      ['skills/ecode-local/agents/openai.yaml', 'agents/openai.yaml'],
      ['skills/ecode-local/references/actions.md', 'references/actions.md'],
      ['skills/ecode-local/scripts/ecode-agent.cjs', 'scripts/ecode-agent.cjs'],
    ] as const;
    return Object.fromEntries(await Promise.all(entries.map(async ([target, source]) => [
      target,
      await fs.readFile(path.join(sourceRoot, ...source.split('/')), 'utf8'),
    ])));
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.operationQueue.then(operation, operation);
    this.operationQueue = result.then(() => undefined, () => undefined);
    return result;
  }
}

export function updateManagedAgentsContent(
  current: string | undefined,
  environmentDirectory: string,
): string {
  const block = [
    AGENTS_START,
    '## Ecode 工作区',
    '',
    '源码由泛微 E-cology 9 在浏览器中加载。表单 API、ecodeSDK、ecCom 和 antd 由平台提供，JavaScript 兼容 Babel 7.5.5。',
    '',
    `- 当前活动环境源码目录为 \`${environmentDirectory}/\`。业务代码修改和推送以此目录为范围，其他文件仅按用户明确要求修改。`,
    `- 当前环境项目知识位于 \`.ecode-local/${environmentDirectory}/ecode-ai/\`。`,
    '- 编辑 Ecode 源码、查询知识或操作扩展时，按 [Ecode Skill](.ecode-local/common/ecode-ai/skills/ecode-local/SKILL.md) 选择资料或 CLI 操作。',
    AGENTS_END,
  ].join('\n');
  if (current === undefined || current.length === 0) {
    return `${block}\n`;
  }
  const range = managedRange(current);
  if (!range) {
    return `${current.replace(/\s+$/, '')}\n\n${block}\n`;
  }
  return `${current.slice(0, range.start)}${block}${current.slice(range.end)}`;
}

export function removeManagedAgentsContent(current: string): string {
  const range = managedRange(current, true);
  if (!range) {
    return current;
  }
  let before = current.slice(0, range.start);
  let after = current.slice(range.end);
  before = before.replace(/(\r?\n)\r?\n$/, '$1');
  after = after.replace(/^\r?\n/, '');
  return `${before}${after}`;
}

function managedRange(
  current: string,
  allowMissing = false,
): { start: number; end: number } | undefined {
  const starts = allIndexes(current, AGENTS_START);
  const ends = allIndexes(current, AGENTS_END);
  if (starts.length === 0 && ends.length === 0) {
    return undefined;
  }
  if (
    starts.length !== 1
    || ends.length !== 1
    || starts[0] > ends[0]
  ) {
    throw new Error(
      `AGENTS.md 中的 ${AGENTS_START} / ${AGENTS_END} 标记残缺、重复或顺序错误，已停止覆盖`,
    );
  }
  const end = ends[0] + AGENTS_END.length;
  if (!allowMissing && current.slice(starts[0] + AGENTS_START.length, ends[0])
    .includes(AGENTS_START)) {
    throw new Error('AGENTS.md 中的 Ecode 管理区块存在嵌套标记，已停止覆盖');
  }
  return { start: starts[0], end };
}

function allIndexes(value: string, search: string): number[] {
  const indexes: number[] = [];
  let offset = 0;
  while (offset <= value.length) {
    const index = value.indexOf(search, offset);
    if (index < 0) {
      return indexes;
    }
    indexes.push(index);
    offset = index + search.length;
  }
  return indexes;
}

async function writeGeneratedFiles(
  directory: string,
  generated: Record<string, string>,
  changedFiles: string[],
  previous?: Record<string, string>,
): Promise<void> {
  for (const [name, content] of Object.entries(generated)) {
    const file = path.join(directory, name);
    if (previous?.[name] !== content && await writeIfChanged(file, content)) {
      changedFiles.push(file);
    }
  }
}

async function writeIfChanged(file: string, content: string): Promise<boolean> {
  if (await readOptionalFile(file) === content) {
    return false;
  }
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  await fs.writeFile(temporary, content, 'utf8');
  try {
    await fs.rename(temporary, file);
  } catch (error: unknown) {
    await removeOptionalFile(temporary);
    throw error;
  }
  return true;
}

async function readOptionalFile(file: string): Promise<string | undefined> {
  try {
    return await fs.readFile(file, 'utf8');
  } catch (error: unknown) {
    if (isFileSystemError(error, 'ENOENT')) {
      return undefined;
    }
    throw error;
  }
}

async function removeOptionalFile(file: string): Promise<void> {
  try {
    await fs.unlink(file);
  } catch (error: unknown) {
    if (!isFileSystemError(error, 'ENOENT')) {
      throw error;
    }
  }
}

async function removeEmptyDirectories(directories: readonly string[]): Promise<void> {
  for (const directory of directories) {
    try {
      await fs.rmdir(directory);
    } catch (error: unknown) {
      if (!isFileSystemError(error, 'ENOENT') && !isFileSystemError(error, 'ENOTEMPTY')) {
        throw error;
      }
    }
  }
}

function isFileSystemError(error: unknown, code: string): boolean {
  return (error as NodeJS.ErrnoException).code === code;
}

function commonAiDirectory(workspaceFolder: string): string {
  return path.join(
    workspaceFolder,
    ECODE_LOCAL_DIRECTORY,
    ECODE_COMMON_DIRECTORY,
    ECODE_AI_DIRECTORY,
  );
}

function environmentAiDirectory(profile: ConnectionProfile): string {
  return path.join(
    profile.workspaceFolder,
    ECODE_LOCAL_DIRECTORY,
    profile.environmentDirectory,
    ECODE_AI_DIRECTORY,
  );
}

function generatedManifest(
  extensionVersion: string,
  generated: Record<string, string>,
): string {
  return `${JSON.stringify({
    schemaVersion: 1,
    generatorVersion: extensionVersion,
    knowledgeHash: hashText(Object.entries(generated)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([name, content]) => `${name}\0${content}`)
      .join('\0')),
  }, null, 2)}\n`;
}
