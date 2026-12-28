import assert from 'node:assert/strict';
import test from 'node:test';
import type {
  ComparisonColumnView,
  ComparisonExtraLineRow,
  ComparisonMatrixRow,
  QuoteLineDto,
  SupplierProposalDto,
} from '../../shared/api.interface';
import { latestScope, offeredItems } from '../../shared/quote-coverage';
import {
  canReuseEvaluation,
  indexCoverage,
  originalExtras,
  resolveMatrixInit,
  supplierScope,
  findPeers,
  inSelection,
} from '../../client/src/pages/workbench/coverage';

function column(name: string, ids: number[], version = name): ComparisonColumnView {
  return {
    supplierId: name,
    supplierName: name,
    proposalVersionId: version,
    currentResponse: true,
    lines: ids.map((id) => ({
      responseType: 'offered',
      pricingRole: 'single_item',
      supplierLineTotalMinor: '1000',
      itemLinks: [{ projectItemId: String(id), coverageRole: 'supply_primary' }],
    })),
  } as unknown as ComparisonColumnView;
}
function matrix(cols: ComparisonColumnView[], size = 8) {
  const cells = Object.fromEntries(
    cols.map((c) => [c.proposalVersionId, { inScopeAtQuoteTime: true, inCurrentScope: true }]),
  );
  const rows = Array.from({ length: size }, (_, i) => ({
    projectItemId: String(i + 1),
    cellsByVersionId: cells,
  })) as unknown as ComparisonMatrixRow[];
  return indexCoverage(rows, cols);
}
test('同报按甲方选中厂家的设备计算，手选取并集，家数跨多个报价去重', () => {
  const { vendors, count } = matrix([
    column('A', [1, 2, 3, 4, 5]),
    column('A', [1, 2], 'A2'),
    column('D', [2]),
    column('B', [1, 2, 3, 4, 5, 6]),
    column('C', [1, 2, 3]),
    column('E', [7]),
  ]);
  assert.deepEqual(
    findPeers(vendors[0], vendors).map((p) => [p.vendor.name, p.common]),
    [
      ['B', 5],
      ['C', 3],
      ['D', 1],
    ],
  );
  assert.equal(count.get('1'), 3);
  assert.equal(count.get('2'), 4);
  assert.equal(count.get('7'), 1);
  assert.equal(count.get('8') ?? 0, 0);
  const abc = vendors.filter((v) => 'ABC'.includes(v.name));
  const ids = [...count.keys()];
  assert.deepEqual(
    ids.filter((id) => inSelection(id, abc, 'union')),
    ['1', '2', '3', '4', '5', '6'],
  );
  assert.deepEqual(
    ids.filter((id) => inSelection(id, abc, 'common')),
    ['1', '2', '3'],
  );
  assert.deepEqual(
    ids.filter((id) => inSelection(id, abc, 'unique')),
    ['6'],
  );
  assert.equal(inSelection('6', abc, 'anchor', abc[0]), false);
});
test('最新三项替代旧四项，原函、拒报、未定价及失效列不回填', () => {
  const old = { ...column('A', [1, 2, 3, 4], 'old'), hasNewerVersion: true };
  const current = column('A', [1, 2, 3]);
  const p = {
    status: 'active',
    latestVersionId: 'A',
    versions: [
      { id: 'old', lines: old.lines },
      { id: 'A', lines: current.lines },
    ],
  } as unknown as SupplierProposalDto;
  assert.deepEqual([...latestScope([p]).ids], ['1', '2', '3']);
  const missing = latestScope([{ ...p, latestVersionId: 'missing' }]);
  assert.ok(missing.incomplete);
  const { count } = matrix([
    old,
    current,
    { ...column('B', [4]), isExpired: true },
    { ...column('C', [4]), currentResponse: false },
  ]);
  assert.equal(count.has('4'), false);
  const ln = current.lines[0];
  assert.equal(
    offeredItems([
      { ...ln, responseType: 'not_offered' },
      { ...ln, pricingRole: 'separate_fee' },
      { ...ln, supplierLineTotalMinor: null, unitPriceDecimal: null },
    ] as QuoteLineDto[]).size,
    0,
  );
});
test('200 项 × 30 家按设备和厂家计算，多个版本不增加厂家数', () => {
  const ids = Array.from({ length: 200 }, (_, i) => i + 1);
  const { vendors, count } = matrix(
    Array.from({ length: 30 }, (_, i) => column('S' + i, ids)),
    200,
  );
  assert.equal(count.size, 200);
  assert.equal(count.get('200'), 30);
  assert.equal(findPeers(vendors[0], vendors).filter((p) => p.common === 200).length, 29);
});

test('77 项选报 4 项，调整后只跟 3 项。共同报 2 项，项目未报仍可查', () => {
  const a = column('A', [1, 2, 3, 4]);
  assert.equal(matrix([a], 77).count.size, 4);
  const now = column('A', [1, 2, 3], 'A2');
  const { vendors, count } = matrix([{ ...a, hasNewerVersion: true }, now, column('B', [2, 3, 4])], 77);
  assert.equal(vendors[0].items.size, 3);
  assert.equal(count.size, 4);
  const ids = ['1', '2', '3', '4', '77'];
  assert.deepEqual(
    ids.filter((id) => inSelection(id, vendors, 'common')),
    ['2', '3'],
  );
  assert.deepEqual(
    ids.filter((id) => inSelection(id, vendors, 'unique')),
    ['1', '4'],
  );
  assert.equal(count.has('77'), false);
});

test('只隐藏无人报价行可以沿用服务端比价，少一家或少一个关联项必须重算', () => {
  const a = column('甲', [2, 4, 6, 7]);
  const b = column('乙', [2, 4, 6, 7]);
  const ids = ['2', '4', '6', '7'];
  assert.equal(canReuseEvaluation([a, b], [b, a], ids, false), true);
  assert.equal(canReuseEvaluation([a, b], [a], ids, false), false);
  assert.equal(canReuseEvaluation([a, b], [a, b], ids.slice(1), false), false);
  assert.equal(canReuseEvaluation([a, b], [a, column('乙', [2, 4, 6, 7], 'v2')], ids, true), false);
});

test('原单另列项跟随选中版本，不增加清单覆盖，不串厂或合并同名行', () => {
  const a = column('甲', [1, 2], 'A1');
  const b = column('乙', [1], 'B1');
  const a2 = column('甲', [2], 'A2');
  const extra = (version: string, id: string, price: string) =>
    ({
      proposalVersionId: version,
      quoteLineId: id,
      supplierItemName: '给料机',
      amountMinor: price,
    }) as ComparisonExtraLineRow;
  const rows = [
    extra('A1', 'x', '9550000'),
    extra('A2', 'y', '12000'),
    extra('B1', 'z', '16000000'),
    extra('旧版', 'old', '123'),
  ];
  a.lines.push({
    id: 'x',
    responseType: 'offered',
    pricingRole: 'separate_fee',
    itemLinks: [],
  } as unknown as QuoteLineDto);
  const { vendors, count } = matrix([a, b, a2]);
  const result = originalExtras(vendors, rows);
  assert.deepEqual(
    result.get('甲')?.map((entry) => entry.row.amountMinor),
    ['9550000', '12000'],
  );
  assert.equal(result.get('甲')?.[0].line?.id, 'x');
  assert.deepEqual(
    result.get('乙')?.map((entry) => entry.row.amountMinor),
    ['16000000'],
  );
  assert.deepEqual(
    [...count],
    [
      ['1', 2],
      ['2', 1],
    ],
  );
  assert.equal(originalExtras(vendors.slice(0, 1), rows).has('乙'), false);
  assert.deepEqual(originalExtras(vendors, []).get('甲'), []);
});

test('厂家报价范围随所选厂家变化，项目全部设备包含无人报，找同报保留双方独有项', () => {
  const a = column('A', [1, 2]);
  const b = column('B', [2, 3]);
  const { vendors } = matrix([a, b, column('C', [1, 4])]);
  const rows = ['1', '2', '3', '4', '5'].map((projectItemId) => ({
    projectItemId,
    cellsByVersionId: {
      A: { lines: [{ deviationLevel: 'normal', techNote: '参数不同' }] },
      B: {
        lines: [{ deviationLevel: projectItemId === '3' ? 'pending_clarify' : 'conforming' }],
      },
    },
  })) as unknown as ComparisonMatrixRow[];
  const peers = [vendors[0], ...findPeers(vendors[0], vendors.slice(0, 2)).map((p) => p.vendor)];
  const ids = (mode: Parameters<typeof supplierScope>[2], selected = peers) =>
    supplierScope(rows, selected, mode).rows.map((r) => r.projectItemId);
  assert.deepEqual(ids('union'), ['1', '2', '3']);
  assert.deepEqual(ids('union', vendors), ['1', '2', '3', '4']);
  assert.deepEqual(ids('union', [vendors[1]]), ['2', '3']);
  assert.deepEqual(ids('equipment'), ['1', '2', '3', '4', '5']);
  assert.deepEqual(ids('common'), ['2']);
  assert.deepEqual(ids('deviation'), ['3']);
  assert.equal(supplierScope(rows, peers, 'union').count.get('1'), 1);
});
test('只有另列报价可查原单，不算作清单内报价', () => {
  const a = column('A', [1]);
  a.lines[0].itemLinks = [];
  a.lines[0].pricingRole = 'separate_fee';
  const { vendors, count } = matrix([a]);
  assert.equal(vendors.length, 1);
  assert.equal(count.size, 0);
});

test('整单发出、厂家自选，停用和修订不抹掉原报价，未选项不生成报价', () => {
  const rows = Array.from({length:80}, (_, i) => ({
    projectItemId: String(i + 1), inactive: i === 0,
    cellsByVersionId: { A: { inScopeAtQuoteTime:true, inCurrentScope:true, requirementChangedSinceScope: i === 6 } },
  })) as unknown as ComparisonMatrixRow[];
  const {vendors, count} = indexCoverage(rows, [column('A', [1,2,4,6,7])]);
  assert.deepEqual([...count.keys()], ['1','2','4','6','7']);
  assert.equal(supplierScope(rows, vendors, 'union').rows.length, 5);
});

test('直接进比价默认为空，从询价单跳转仅带入该厂，找同报与分包/设备链接按范围自动带出', () => {
  // 1. 直接进入比价（无 seed、无分包、无指定设备）-> 默认空列表
  assert.deepEqual(resolveMatrixInit({ mode: 'empty' }), {
    manual: [],
    anchorId: '',
    group: '',
    onlyPicked: false,
  });
  assert.deepEqual(resolveMatrixInit(undefined, '', []), {
    manual: [],
    anchorId: '',
    group: '',
    onlyPicked: false,
  });
  // 2. 从询价单点「加入比价」-> 只带入点进去的这一家，不自动拉入其他厂
  assert.deepEqual(resolveMatrixInit({ mode: 'only', ids: ['sup-shenba'] }), {
    manual: ['sup-shenba'],
    anchorId: '',
    group: '',
    onlyPicked: false,
  });
  // 3. 从询价跟进勾选 1 家或多家 -> 严格按勾选集合进入，单家不误触发找同报
  assert.deepEqual(resolveMatrixInit({ mode: 'only', ids: ['sup-a', 'sup-b'] }), {
    manual: ['sup-a', 'sup-b'],
    anchorId: '',
    group: '',
    onlyPicked: false,
  });
  // 4. 从询价菜单明确点「找同报厂家」-> 设为锚定基准并收窄到该厂所报设备
  assert.deepEqual(resolveMatrixInit({ mode: 'match', id: 'sup-shenba' }), {
    manual: null,
    anchorId: 'sup-shenba',
    group: 'anchor',
    onlyPicked: false,
  });
  // 5. 按分包 / 按指定设备跳转 -> 自动匹配报过这些设备的厂家
  assert.deepEqual(resolveMatrixInit({ mode: 'empty' }, 'pkg-1'), {
    manual: null,
    anchorId: '',
    group: 'p:pkg-1',
    onlyPicked: false,
  });
  assert.deepEqual(resolveMatrixInit({ mode: 'empty' }, '', ['item-1', 'item-2']), {
    manual: null,
    anchorId: '',
    group: '',
    onlyPicked: true,
  });
});
