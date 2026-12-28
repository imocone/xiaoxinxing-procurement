import { test } from 'node:test';
import assert from 'node:assert/strict';
import { block, asTable } from '../../shared/requirements-grid';
import {
  initialReading,
  toggleReading,
  technicalSummary,
  singleLineExcerpt,
} from '../../client/src/pages/items/technical-summary';

test('摘要只取原文完整行或句子，不截半个单位，不更改原文', () => {
  const text = '粗碎150 t干矿/h，P100=-160 mm。';
  const original = block('工况', 'text', text + '\n给矿波动系数1.1。');
  assert.deepEqual(technicalSummary([original]), { text, more: true });
  assert.deepEqual(technicalSummary([block('工况', 'text', text)]), { text, more: false });
  assert.equal(original.value, text + '\n给矿波动系数1.1。');
  const long = '大于'.repeat(30) + '12.5 mm';
  assert.equal(technicalSummary([block('供货', 'text', long)]).text, long);
  assert.deepEqual(technicalSummary([block('参数', 'text', text + long)]), { text, more: true });
});
test('多列表格预告行列，混合输入保留字段顺序、数值与单位', () => {
  const table = asTable('参数', [
    ['项目', '甲', '乙'],
    ['工时', '5', ''],
  ]);
  const field = { ...block('参数', 'field', '<10'), name: '滤饼水分', unit: '%' };
  assert.match(technicalSummary([table]).text, /2 行 × 3 列/);
  assert.deepEqual(technicalSummary([field, table, field]), { text: '滤饼水分 <10 %', more: true });
  assert.equal(technicalSummary([field]).more, false);
});

test('设备收起再打开保留各栏全文，切换一栏不影响其他栏', () => {
  const start = initialReading('技术摘要', []);
  const both = toggleReading(toggleReading(start, '工况'), '参数');
  const closed = toggleReading(both);
  assert.equal(closed.shown, false);
  assert.deepEqual(toggleReading(closed), both);
  assert.deepEqual(toggleReading(both, '工况'), { shown: true, full: ['参数'] });
  assert.deepEqual(start, { shown: true, full: [] });
});
test('简表可单独打开一台，搜索临时显示命中栏，全表模式有独立默认值', () => {
  assert.deepEqual(initialReading('精简清单', []), { shown: false, full: [] });
  assert.deepEqual(toggleReading(initialReading('精简清单', [])), initialReading('技术摘要', []));
  assert.deepEqual(initialReading('精简清单', ['参数']), { shown: true, full: ['参数'] });
  assert.deepEqual(initialReading('只看供货', ['供货']), { shown: true, full: ['供货'] });
  assert.deepEqual(initialReading('完整资料', []).full, ['工况', '参数', '供货']);
});

test('厂家单行摘要超宽时在分组处收住，短说明不加省略号', () => {
  const first = '入料≤480，排口80时160–210 t/h，11.8 t [协四.2]';
  const full = first + '｜电机：皖南90 kW、IP55、西驰软启｜轴承：SKF，自动润滑测温 [同]';
  assert.equal(singleLineExcerpt(full, true), first + '…');
  assert.equal(singleLineExcerpt('含柜和工具。', false), '含柜和工具。');
  assert.equal(singleLineExcerpt('轴承｜SKF', false), '轴承｜SKF');
  assert.equal(singleLineExcerpt('供货范围\n另附清单', false), '供货范围…');
  assert.equal(singleLineExcerpt('首段。', false, true), '首段。…');
  // 无分组时保持完整原文，由浏览器按可用宽度显示省略号。
  assert.equal(singleLineExcerpt(first, true), first);
});
