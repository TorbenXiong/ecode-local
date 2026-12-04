import type { FormContext, FormMetadataCache } from '../domain/formMetadata';
import type { ReleaseArtifact } from '../domain/types';
import { getApiEntry } from '../language/knowledge';
import { loadBabel } from './EcodeCompiler';

interface ArgumentNode {
  type: string;
  value?: string | number;
  name?: string;
  object?: ArgumentNode;
  property?: ArgumentNode;
  computed?: boolean;
  loc?: { start: { line: number } };
}

interface CallNode extends ArgumentNode {
  callee: ArgumentNode;
  arguments: ArgumentNode[];
}

interface FieldReference {
  kind: 'workflow' | 'mode';
  line: number;
  method: string;
  literal?: string;
  id?: string;
  name?: string;
  table?: string;
}

function readReferences(file: string, source: string): FieldReference[] {
  const references: FieldReference[] = [];
  function call({ node }: { node: CallNode }): void {
    const member = node.callee;
    const receiver = member.object;
    if (member.type !== 'MemberExpression' || member.computed || !receiver) {
      return;
    }
    const object = receiver.type === 'Identifier' ? receiver.name
      : receiver.type === 'MemberExpression' && !receiver.computed
        && receiver.object?.name === 'window' ? receiver.property?.name : undefined;
    if (object !== 'WfForm' && object !== 'ModeForm') {
      return;
    }
    const method = member.property?.name ?? '';
    const entry = getApiEntry(object, method);
    entry?.parameters.forEach((parameter, index) => {
      const argument = node.arguments[index];
      if (!argument || !['fieldId', 'fieldMark', 'fieldMarks', 'fieldName', 'detailOrFieldMark'].includes(parameter.name)) {
        return;
      }
      const ref: FieldReference = {
        kind: object === 'WfForm' ? 'workflow' : 'mode',
        method: `${object}.${method}`,
        line: argument.loc?.start.line ?? 1,
      };
      if (argument.type !== 'StringLiteral' && argument.type !== 'NumericLiteral') {
        references.push(ref);
        return;
      }
      const literal = String(argument.value);
      if (parameter.name === 'fieldName') {
        const scope = node.arguments[index + 1];
        const table = scope ? scope.value : 'main';
        references.push(typeof table === 'string' && /^(main|detail_\d+)$/.test(table)
          ? { ...ref, literal, name: literal, table } : { ...ref, literal });
        return;
      }
      for (const token of (parameter.name === 'fieldMarks' ? literal.split(',') : [literal])) {
        const field = token.trim();
        if (parameter.name === 'detailOrFieldMark' && /^detail_\d+$/.test(field)) {
          continue;
        }
        const id = /^field(\d+)(?:_\d+)?$/i.exec(field)?.[1]
          ?? (parameter.name === 'fieldId' && /^\d+$/.test(field) ? field : undefined);
        references.push({ ...ref, literal: field, id });
      }
    });
  }
  const syntax = ['decorators-legacy', 'classProperties', 'optionalChaining', 'nullishCoalescingOperator'];
  if (/\.tsx?$/i.test(file)) {
    syntax.push('typescript');
  }
  if (!/\.ts$/i.test(file)) {
    syntax.push('jsx');
  }
  loadBabel().transform(source, {
    code: false, ast: false, babelrc: false, sourceType: 'unambiguous',
    parserOpts: { plugins: syntax },
    plugins: [() => ({ visitor: { CallExpression: call } })],
  });
  return references;
}

function lookup(contexts: FormContext[], ref: FieldReference) {
  const candidates = contexts.filter(context => context.kind === ref.kind || context.kind === 'shared');
  if (candidates.length !== 1) {
    return { label: candidates.length ? '存在多个表单上下文' : '缺少表单元数据' };
  }
  const fields = candidates[0].tables.filter(table => !ref.table || ref.table === table.mark)
    .flatMap(table => table.fields.filter(field => ref.name
      ? field.name === ref.name : field.id === ref.id).map(field => ({ field, table })));
  if (fields.length !== 1) {
    return { label: fields.length ? '匹配多个字段' : '缓存中未找到字段' };
  }
  const { field, table } = fields[0];
  return {
    label: `${table.mark} / ${table.tableName ?? '未知表名'} / ${field.name ?? '未知字段名'} (${field.label})`,
    mark: table.mark, tableName: table.tableName, name: field.name,
  };
}

export function checkFormFields(
  artifacts: ReleaseArtifact[],
  source: FormMetadataCache | undefined,
  target: FormMetadataCache,
): { checked: number; logicalMatches: number; findings: string[] } {
  const findings: string[] = [];
  let checked = 0;
  let logicalMatches = 0;
  for (const artifact of artifacts) {
    if (artifact.operation === 'delete' || artifact.kind === 'resource' || !artifact.resultContent
      || !/\.[jt]sx?$/i.test(artifact.path) || !/\b(?:WfForm|ModeForm)\b/.test(artifact.resultContent)) {
      continue;
    }
    let references: FieldReference[];
    try {
      references = readReferences(artifact.path, artifact.resultContent);
    } catch {
      findings.push(`${artifact.path}：无法确认，字段检查器无法解析此文件`);
      continue;
    }
    for (const ref of references) {
      const where = `${artifact.path}:${ref.line} ${ref.method} ${ref.literal ?? ''}`.trimEnd();
      if (!ref.id && !ref.name) {
        findings.push(`${where}：无法确认，字段或所属表为动态表达式或未识别的引用`);
        continue;
      }
      const from = lookup(source?.files[artifact.path]?.contexts ?? [], ref);
      const to = lookup(target.files[artifact.path]?.contexts ?? [], ref);
      let reason: string;
      if (!from.name || !to.name) {
        reason = '无法确认';
      } else if (from.name !== to.name || from.mark !== to.mark
        || (from.tableName && to.tableName && from.tableName !== to.tableName)) {
        reason = '字段映射不同';
      } else if (!from.tableName || !to.tableName) {
        logicalMatches++;
        continue;
      } else {
        checked++;
        continue;
      }
      findings.push(`${where}：${reason}；来源 ${from.label}；目标 ${to.label}`);
    }
  }
  return { checked, logicalMatches, findings };
}
