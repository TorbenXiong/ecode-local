import * as assert from 'assert';
import type { FormMetadataCache, FormContextKind } from '../../domain/formMetadata';
import { checkFormFields } from '../../sync/FormFieldCheck';

const file = 'App/form.tsx';

function cache(name: string, kind: FormContextKind = 'workflow'): FormMetadataCache {
  return {
    schemaVersion: 1, serverFingerprint: 'test', syncRoot: '', updatedAt: '',
    files: { [file]: { path: file, remoteId: '1', updatedAt: '', contexts: [{
      kind, tables: [{ mark: 'detail_1', tableName: 'items', fields: [{ id: '123', name, label: name }] }],
    }] } },
  };
}

suite('Cross-environment field checks', () => {
  test('compares literal fields from the released TSX snapshot and reports dynamic values', () => {
    const resultContent = [
      '// WfForm.getFieldValue("field000")',
      'const msg = "WfForm.getFieldValue(ignored)";',
      'const view: JSX.Element = <div>{window.WfForm.getFieldValue("field123_3")}</div>;',
      'WfForm.getFieldValue(variable);',
    ].join('\n');
    const artifacts = [{ path: file, operation: 'modify' as const, resultContent }];
    const changed = checkFormFields(artifacts, cache('cost'), cache('owner'));
    assert.strictEqual(changed.findings.length, 2);
    assert.match(changed.findings[0], /form.tsx:3.*映射不同.*cost.*owner/);
    assert.match(changed.findings[1], /form.tsx:4.*无法确认/);
    assert.strictEqual(checkFormFields(artifacts, cache('cost'), cache('cost')).checked, 1);
  });

  test('checks ModeForm names by table and treats missing metadata or fields as unknown', () => {
    const artifacts = [{ path: file, operation: 'add' as const,
      resultContent: 'ModeForm.convertFieldNameToId("cost", "detail_1");' }];
    const from = cache('cost', 'mode');
    assert.strictEqual(checkFormFields(artifacts, from, from).checked, 1);
    assert.match(checkFormFields(artifacts, undefined, from).findings[0], /缺少表单元数据/);
    assert.match(checkFormFields(artifacts, from, cache('other', 'mode')).findings[0], /未找到字段/);
    assert.strictEqual(checkFormFields([{ ...artifacts[0], operation: 'delete' }], from, from).checked, 0);
  });

  test('summarizes logical matches when live metadata omits physical table names', () => {
    const source = cache('cost');
    delete source.files[file].contexts[0].tables[0].tableName;
    const artifacts = [{ path: file, operation: 'modify' as const,
      resultContent: 'WfForm.getFieldValue("field123");' }];
    assert.deepStrictEqual(checkFormFields(artifacts, source, source),
      { checked: 0, logicalMatches: 1, findings: [] });
    assert.match(checkFormFields(artifacts, source, cache('owner')).findings[0], /字段映射不同/);
  });
});
