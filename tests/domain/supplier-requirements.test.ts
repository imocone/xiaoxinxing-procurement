import { test } from 'node:test';
import assert from 'node:assert/strict';
import { asTable, block, pastedBlocks } from '../../shared/requirements-grid';
import { supplierData, supplierFields, changeParameters } from '../../shared/supplier-requirements';

test('旧报价按原文读入，字段、表格与工况分开，编辑参数不改供货', () => {
  const line = { techNote: '电机\t90 kW\n防护\tIP55', conditionNote: '含柜和工具。' };
  const initial = supplierData(line);
  assert.deepEqual(
    initial.specs.map((s) => s.section),
    ['参数', '参数', '供货'],
  );
  assert.equal(supplierFields(initial).conditionNote, line.conditionNote);
  const table = asTable('参数', [
    ['型号', '供电', '备注'],
    ['E96', '380 V', '保留\n换行'],
  ]);
  const data = { conditions: '含水率 8%', specs: [...initial.specs, table, block('工况', 'text', '室外')] };
  const fields = supplierFields(data);
  assert.deepEqual(supplierData(JSON.parse(JSON.stringify(fields))), data);
  assert.match(fields.techNote, /工况：含水率 8%\n室外/);
  const changed = changeParameters(fields, pastedBlocks('参数', [['功率', '110 kW']]));
  assert.equal(changed.conditionNote, line.conditionNote);
  assert.equal(changed.techNote, '工况：含水率 8%\n室外\n功率 110 kW');
  assert.deepEqual(data.specs[3], table);
});
