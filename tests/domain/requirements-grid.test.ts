import { draftWriter, listDrafts } from '../../client/src/pages/items/sheet-drafts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  asTable,
  block,
  pasteAt,
  parseGrid,
  pastedBlocks,
  fieldNames,
  scalarValue,
  autoCode,
} from '../../shared/requirements-grid';
import { remaining, productMinor, chooseOffer } from '../../shared/award-math';
import {
  makeWorkbook,
  pasteRows,
  mergeImport,
  changes,
  rowOf,
  sheetView,
  sheetIssues,
} from '../../client/src/pages/items/sheet';
import { parseStandardExcelBuffer } from '../../server/domain/excel-import';
import type { ProjectItemDto } from '../../shared/api.interface';

test('空列、换行、原始空格、引号与两列字段', () => {
  assert.deepEqual(parseGrid('A\t"B\n""C"""\t\r\n1\t 2 \t3\r\n'), [
    ['A', 'B\n"C"', ''],
    ['1', ' 2 ', '3'],
  ]);
  const names = pastedBlocks('工况', parseGrid('进风\t低\n排风\t强'));
  assert.deepEqual(
    names.map((s) => s.name),
    ['进风', '排风'],
  );
  assert.equal(pastedBlocks('供货', [['a', '', 'b']])[0].format, 'table');
  assert.deepEqual(
    pasteAt(
      [
        ['a', 'b'],
        ['c', 'd'],
      ],
      [['']],
      0,
      1,
    ),
    [
      ['a', ''],
      ['c', 'd'],
    ],
  );
  assert.equal(autoCode(new Set(['EQ-0001', '001'])), 'EQ-0002');
});
test('同义词限设备类别和技术栏，范围值、约数和单位不明不算数值', () => {
  const s = { ...block('参数', 'field', '20'), name: '给料粒度', unit: 'mm' };
  const pairs = [{ left: s.name, right: '给料颗粒度', kind: '筛子', section: '参数' as const }];
  assert.equal(fieldNames(s, '筛子', pairs).size, 2);
  assert.equal(fieldNames(s, '水泵', pairs).size, 1);
  assert.equal(fieldNames({ ...s, section: '工况' }, '筛子', pairs).size, 1);
  assert.equal(scalarValue(s, 'mm'), 20);
  assert.equal(scalarValue(s, 'cm'), null);
  for (const value of ['10~20', '约20', '≥10', '']) assert.equal(scalarValue({ ...s, value }, 'mm'), null);
});
test('同名字段、表格与多段原文经历 Excel 调序再导入，单改一格保留来源', async () => {
  const specs = [
    { ...block('工况', 'field', '  3.00  '), name: '数量', unit: '台', note: '现场', sourceRef: '原始!C4' },
    { ...block('供货', 'field', '2'), name: '数量', unit: '台' },
    asTable('参数', [
      ['项目', 'A', 'B'],
      ['去向', '湿\n矿', ''],
    ]),
    block('参数', 'text', '原始要求'),
    block('参数', 'text', '补充'),
  ];
  const items = ['001', '001-a'].map(
    (itemCode, i) =>
      ({
        id: itemCode,
        itemCode,
        parentId: i ? '001' : null,
        itemKind: 'demand',
        lockVersion: 1,
        status: 'active',
        tags: ['分类：风机'],
        sortOrder: i,
        currentRevision: {
          name: '风机',
          modelSpec: 'Φ50*5',
          quantityRaw: '2',
          unit: '台',
          specs,
          operatingConditions: '每天\n16 小时',
          sourceNote: '需复核｜来源：原件',
          documentIds: ['d1'],
        },
      }) as unknown as ProjectItemDto,
  );
  const renamed = { ...rowOf(items[0], items), itemCode: '主机A', reason: '不应写进修订' };
  const child = { ...rowOf(items[1], items), name: '子机B' };
  const savedPair = changes([renamed, child], items);
  assert.equal(savedPair[0].metadataOnly, true);
  assert.equal(savedPair[0].changeReason, null);
  assert.equal(savedPair[1].parentCode, '主机A');
  assert.equal(sheetIssues([renamed, { ...child, lock: 0 }], items)[0].index, 1);
  const wb = await makeWorkbook(items.slice().reverse(), items);
  wb.worksheets[0].getCell('A2').value = '电机';
  const read = await parseStandardExcelBuffer(
    '回读.xlsx',
    Buffer.from(await wb.xlsx.writeBuffer()),
    items.map((i) => i.itemCode),
  );
  assert.equal(read.errorCount, 0);
  assert.deepEqual(read.rows[0].specs[2].cells, specs[2].cells);
  assert.equal(read.rows[0].specs[0].section, '工况');
  assert.equal(read.rows[0].specs[1].section, '供货');
  const updated = changes(
    read.rows.map((r) => mergeImport(r, items)),
    items,
  );
  assert.equal(updated.length, 1);
  assert.equal(updated[0].parentCode, '001');
  assert.equal(updated[0].changeReason, 'Excel 导入更新');
  const added = mergeImport(read.rows[0], []);
  assert.equal(added.reason, '');
  const existing = { ...rowOf(items[0], items), name: '排风机', reason: '更正名称' };
  const mixed = changes([existing, { ...added, itemCode: '002', reason: '旧草稿残留' }], items);
  assert.deepEqual(
    mixed.map((r) => r.changeReason),
    ['更正名称', null],
  );
  assert.deepEqual(updated[0].specs, specs);
  const change = rowOf(items[0], items);
  change.specs = specs.map((s, i) => (i ? s : { ...s, value: '4' }));
  assert.equal(changes([change], items)[0].specs?.[0].sourceRef, '原始!C4');
  const outgoing = await makeWorkbook(items, items, true, '请确认范围');
  assert.ok(!outgoing.getWorksheet('字段映射'));
  assert.equal(outgoing.getWorksheet('询价说明')?.getCell('A1').text, '请确认范围');
  assert.ok(!JSON.stringify(outgoing.worksheets[0].getSheetValues()).includes('需复核'));
});
test('临界金额与余量按十进制，范围不能直接运算', () => {
  assert.equal(productMinor('1.005', '1', 2), '101');
  assert.equal(productMinor('1.235', '2', 2), '247');
  assert.equal(remaining('12.300', ['2.3']), '10');
  assert.equal(remaining('0.3', ['0.1', '0.2']), '0');
  assert.throws(() => productMinor('10', '2-3', 2));
});

test('选满换厂得到147万，拆量按余量补足，原报不变', () => {
  const col = (versionId: string, prices: number[]) =>
    prices.map((v, i) => ({ versionId, itemId: String(i), price: String(v * 10000), qty: '1' }));
  const a = col('A', [10, 20, 30, 40, 50]),
    b = col('B', [11, 21, 32, 38, 49]);
  const trial = chooseOffer(chooseOffer(a, b[3], '1'), b[4], '1');
  const amount = (lines: typeof a) =>
    lines.reduce((sum, p) => sum + BigInt(productMinor(p.price, p.qty, 2)), 0n);
  assert.deepEqual([a, b, trial].map(amount), [150000000n, 151000000n, 147000000n]);
  assert.deepEqual(
    chooseOffer([a[0]], { ...b[0], qty: '2' }, '2').map((p) => p.qty),
    ['1', '1'],
  );
});

test('总表带三栏粘贴保留多段原文和同名自定义字段，不把错位编号写入已有设备', () => {
  const rows = pasteRows(
    [],
    0,
    'name',
    parseGrid('采购编号\t设备名称\t供货\t工况\t参数\n001\t风机\t支架\t室外\t"两级\n调速"'),
  );
  assert.equal(rows[0].conditions, '室外');
  assert.deepEqual(
    rows[0].specs.map((s) => [s.section, s.value]),
    [
      ['供货', '支架'],
      ['参数', '两级\n调速'],
    ],
  );
  const old = {
    ...rows[0],
    id: 'x',
    specs: [
      ...rows[0].specs,
      { ...block('参数', 'field', '5'), name: '单机功率' },
      block('参数', 'text', '附加要求'),
    ],
  };
  const update = pasteRows([old], 0, 'name', [
    ['设备名称', '参数', '工况'],
    ['风机', '改速', ''],
  ]);
  assert.deepEqual(
    update[0].specs.map((s) => s.value),
    ['支架', '改速', '5', '附加要求'],
  );
  assert.equal(update[0].conditions, '室外');
  assert.throws(
    () =>
      pasteRows([old], 0, 'name', [
        ['设备名称', '采购编号'],
        ['风机', '002'],
      ]),
    /不一致/,
  );
  assert.equal(old.itemCode, '001');
});

test('整组粘贴、草稿恢复与勾选保存按设备隔离三类资料及主配关系', () => {
  const rows = pasteRows([rowOf()], 0, 'name', [
    ['设备名称', '采购编号', '主项编号', '工况', '技术参数', '供货范围'],
    ['主机', 'A01', '', '150 t/h', '80 mm', '含电机'],
    ['配套', 'A02', 'A01', '180 t/h', '650 mm', '含机架'],
  ]);
  rows[1].specs.push(
    { ...block('工况', 'field', '30'), name: '温度', unit: '℃' },
    asTable('供货', [['托辊', '3']]),
  );
  const restored = JSON.parse(JSON.stringify(rows));
  const saved = changes(restored, []);
  assert.deepEqual(
    saved.map((r) => [r.itemCode, r.parentCode, r.operatingConditions]),
    [
      ['A01', null, '150 t/h'],
      ['A02', 'A01', '180 t/h'],
    ],
  );
  assert.deepEqual(
    saved[0].specs?.map((s) => s.value),
    ['80 mm', '含电机'],
  );
  assert.deepEqual(saved[1].specs?.map((s) => s.value).slice(0, 3), ['650 mm', '含机架', '30']);
  assert.deepEqual(saved[1].specs?.at(-1)?.cells, [['托辊', '3']]);
  restored[1].included = false;
  assert.deepEqual(changes(restored, []), [saved[0]]);
});

test('新增、编辑和分批保存后的草稿按当前行判断可用操作和保存数量', () => {
  const original = { ...rowOf(), id: 'a', name: '风机' };
  const bases = new Map([[original.id, original]]);
  const added = { ...rowOf(), name: '电机' };
  const fresh = sheetView([added, rowOf()], bases, true);
  assert.equal(fresh.editing, false);
  assert.equal(fresh.canFilter, false);
  assert.equal(fresh.onlyDiff, false);
  assert.deepEqual(fresh.visible, [0, 1]);
  assert.equal(fresh.summary, '待新增 1 项');
  const single = sheetView([original], bases, false);
  assert.equal(single.editing, true);
  assert.equal(single.canFilter, false);
  assert.equal(single.selectedCount, 0);
  const modified = { ...original, name: '排风机' };
  const mixed = sheetView([modified, added, rowOf()], bases, true);
  assert.deepEqual(mixed.visible, [0, 1]);
  assert.equal(mixed.summary, '新增 1 · 修改 1');
  assert.equal(mixed.selectedCount, 2);
  const remaining = sheetView([{ ...added, included: false }], bases, true);
  assert.equal(remaining.editing, false);
  assert.equal(remaining.selectedCount, 0);
  assert.deepEqual(remaining.visible, [0]);
});

test('只看改动仍保留待核对行，待核对不计入修改数', () => {
  const existing = { ...rowOf(), id: 'one', name: '风机' };
  const review = {
    ...existing,
    review: { rowNo: 1 } as NonNullable<typeof existing.review>,
    included: false,
  };
  const bases = new Map([[existing.id, existing]]);
  assert.equal(sheetView([review], bases, false).editing, false);
  const view = sheetView([existing, review], bases, true);
  assert.deepEqual(view.visible, [1]);
  assert.equal(view.selectedCount, 0);
});

test('清单粘贴兼容辅助列和界面标题，明确命名的空参数可保存', () => {
  const [r] = pasteRows([rowOf()], 0, 'name', [
    ['序号', '层级', '设备名称', '技术参数与要求', '供货范围与报价说明'],
    ['1', '主项', '水泵', '常温', '带控制柜'],
  ]);
  r.specs.push({ ...block('参数', 'field', ''), name: '扬程' }, block('参数', 'field', ''));
  const saved = changes([r], [])[0];
  assert.equal(saved.name, '水泵');
  assert.deepEqual(
    saved.specs?.map((s) => s.value),
    ['常温', '带控制柜', ''],
  );
  assert.equal(saved.specs?.[2].name, '扬程');
  const problem = sheetIssues([r, { ...rowOf(), quantityRaw: '1' }], [])[0];
  assert.equal(problem.field, 'name');
  assert.match(problem.message, /第 2 行/);
});
test('两个窗口恢复同一份旧草稿，分开写入、丢弃和撤销', () => {
  const db = new Map<string, string>();
  const storage: Storage = {
    get length() {
      return db.size;
    },
    key: (n: number) => [...db.keys()][n] ?? null,
    getItem: (k: string) => db.get(k) ?? null,
    setItem: (k: string, value: string) => {
      db.set(k, value);
    },
    removeItem: (k: string) => {
      db.delete(k);
    },
    clear: () => db.clear(),
  };
  const row = { ...rowOf(), name: '初稿' };
  storage.setItem('project', JSON.stringify({ title: '设备', key: 'old', rows: [row] }));
  const original = listDrafts(storage, 'project')[0];
  const a = draftWriter(storage, 'project', original, 'A');
  const b = draftWriter(storage, 'project', original, 'B');
  a.write([{ ...row, name: '甲' }], new Map(), '1');
  assert.equal(b.current(), false);
  b.write([{ ...row, name: '乙' }], new Map(), '2');
  assert.equal(a.other(), true);
  assert.deepEqual(new Set(listDrafts(storage, 'project').map((d) => d.first)), new Set(['甲', '乙']));
  a.write([], new Map(), '3');
  assert.equal(listDrafts(storage, 'project')[0].first, '乙');
  b.write([rowOf()], new Map(), '4');
  assert.equal(listDrafts(storage, 'project').length, 0);
});
