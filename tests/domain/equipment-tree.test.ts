import test from 'node:test';
import { readFileSync } from 'node:fs';
import { reviewGroup } from '../../client/src/pages/workbench/review-tasks';
import assert from 'node:assert/strict';
import type {
  ProjectItemDto,
  QuoteLineDto,
  ScopeItemSnapshotDto,
} from '../../shared/api.interface';
import {
  buildParentChildHierarchy,
  computeVisibleTreeGeometry,
  REQUIREMENT_SECTION_LABELS,
  REVIEW_GROUP_LABELS,
} from '../../shared/equipment-tree';
import {
  hydrateItemRevision,
  hydrateScopeItemSnapshot,
} from '../../server/domain/equipment-hydration';
import type { QuoteOrigin, ReviewTask } from '../../shared/review';
import {
  quoteEquipment,
  sentBranches,
  type QuoteGroup,
} from '../../client/src/pages/workbench/equipment-tree';

const item = (id: string, parentId?: string) =>
  ({ id, parentId, itemCode: id, itemKind: 'demand' }) as ProjectItemDto;
const sent = (id: string) =>
  ({ projectItemId: id, snapshotName: '已发 ' + id }) as ScopeItemSnapshotDto;
const line = (n: number, ...ids: string[]) =>
  ({
    lineNo: n,
    id: 'line' + n,
    proposalVersionId: 'v1',
    supplierLineTotalMinor: '1000',
    itemLinks: ids.map((projectItemId) => ({ projectItemId })),
  }) as QuoteLineDto;
const flatten = (rows: QuoteGroup[]): string[] =>
  rows.flatMap((r) => [...(r.line ? [r.line.id] : []), ...flatten(r.children)]);
const project = [
  item('A6'),
  item('A6-02', 'A6'),
  item('A6-04', 'A6'),
  item('B'),
  item('B-01', 'B'),
];

test('发函按父子归属显示已发快照，漏掉父项也不吞子项', () => {
  const items = [sent('A6-02'), sent('A6'), sent('B-01')];
  const rows = sentBranches(items, project);
  assert.deepEqual(
    rows.map((r) => [r.row.snapshotName, r.depth, r.size]),
    [
      ['已发 A6', 0, 1],
      ['已发 A6-02', 1, 0],
      ['已发 B-01', 0, 0],
    ],
  );
  assert.equal(items[0].projectItemId, 'A6-02');
});

test('报价先子后主，按我方层级展开，原行号与金额不改', () => {
  const lines = [line(5, 'A6-04'), line(6, 'A6-02'), line(8, 'A6')];
  const before = JSON.stringify(lines);
  const tree = quoteEquipment(lines, project, undefined, []);
  assert.deepEqual(flatten(tree.roots), ['line8', 'line6', 'line5']);
  assert.deepEqual(tree.ancestorsByLineId.get('line5'), ['line8']);
  assert.equal(JSON.stringify(lines), before);
  const missing = quoteEquipment(lines.slice(0, 2), project, undefined, []);
  assert.equal(missing.roots[0].line, undefined);
  assert.equal(missing.roots[0].item?.id, 'A6');
});

test('厂家分解与配套可逐层跟随我方子项，旧单不明收费只留原件', () => {
  const tree = quoteEquipment(
    [line(1, 'A6-02'), line(2), line(3), line(4)],
    project,
    {
      line2: { parentLineNo: 1, partKind: 'split' },
      line3: { parentLineNo: 2, partKind: 'accessory' },
      line4: { parentLineNo: 1, partKind: 'outside' },
    } as unknown as Record<string, QuoteOrigin>,
    [],
  );
  assert.deepEqual(tree.ancestorsByLineId.get('line3'), [
    'item-A6',
    'line1',
    'line2',
  ]);
  assert.deepEqual(flatten(tree.originals), ['line4']);
  assert.deepEqual(flatten(tree.roots), ['line1', 'line2', 'line3']);
});

test('跨设备合报保留一次，问题关联不代表厂家已分配，其他版本不串入', () => {
  const tasks = [
    {
      context: {
        versionId: 'v1',
        lineIds: ['line1', 'line2'],
        itemIds: ['A6-02', 'B-01'],
      },
    },
    { context: { versionId: 'v0', lineId: 'line3', itemIds: ['B'] } },
  ] as ReviewTask[];
  const tree = quoteEquipment(
    [line(1), line(2), line(3), line(4, 'A6', 'B')],
    project,
    undefined,
    tasks,
    project.map((i) => sent(i.id)),
  );
  assert.equal(
    tree.roots.find((r) => r.item?.id === 'B')?.sharedLine?.id,
    'line4',
  );
  assert.equal(tree.roots.find((r) => r.item?.id === 'A6')?.line?.id, 'line4');
  assert.equal(tree.roots.find((r) => r.id === 'line1')?.related, undefined);
  assert.deepEqual(tree.ancestorsByLineId.get('line3'), []);
  assert.deepEqual(flatten(tree.roots).sort(), [
    'line1',
    'line2',
    'line3',
    'line4',
  ]);
});

test('问题跟随原字段，其次采用 Skill 指定的栏目，旧问题仍能找到', () => {
  const task = {
    issueType: 'technical',
    context: { group: 'line' },
  } as ReviewTask;
  assert.equal(reviewGroup(task), 'line');
  assert.equal(
    reviewGroup({
      ...task,
      currentField: {
        id: 'field',
        label: '附件',
        lineId: 'eq',
        value: '',
        pins: [],
        group: 'aux',
      },
    }),
    'aux',
  );
  assert.equal(reviewGroup({ ...task, context: undefined }), 'params');
  assert.equal(
    reviewGroup({ ...task, issueType: 'commercial', context: undefined }),
    'supply',
  );
});

test('同一合报在每个工位可查，原价只出现一次，旧增列只能作原件证据', () => {
  const rows = [line(1), line(2), line(3)];
  const origin = {
    kind: 'extra' as const,
    code: 'A6/B',
    originalMinor: '1000',
    order: 1,
  };
  const tree = quoteEquipment(
    rows,
    project,
    {
      line1: { ...origin, groupCodes: ['A6-02', 'B-01'] },
      line2: {
        ...origin,
        order: 2,
        code: null,
        partKind: 'outside',
        evidenceCode: 'B',
      },
      line3: { ...origin, order: 3, code: null },
    },
    [],
  );
  assert.deepEqual(
    tree.roots.map((n) => n.item?.id),
    ['A6', 'B'],
  );
  assert.deepEqual(flatten(tree.roots), ['line1']);
  assert.equal(tree.roots[1].children[0].sharedLine?.id, 'line1');
  assert.equal(tree.roots[1].evidence?.[0].id, 'line2');
  assert.deepEqual(flatten(tree.originals), ['line3']);
  assert.equal(tree.roots[0].subtotal, undefined);
});
test('分项小计只累加独立原价，空价不当零', () => {
  const lines = [line(1, 'A6-02'), line(2, 'A6-04')].map((l) => ({
    ...l,
    pricingRole: 'single_item' as const,
    responseType: 'offered' as const,
  }));
  assert.equal(
    quoteEquipment(lines, project, undefined, []).roots[0].subtotal,
    '2000',
  );
  assert.equal(
    quoteEquipment(
      [lines[0], { ...lines[1], supplierLineTotalMinor: null }],
      project,
      undefined,
      [],
    ).roots[0].subtotal,
    undefined,
  );
});

test('统一树形几何计算支持任意深度与多层祖先续线，与设备清单/询价单/询价范围/报价单同源', () => {
  const nodes = [
    { id: 'A', depth: 0 },
    { id: 'A-1', depth: 1 },
    { id: 'A-1-a', depth: 2 },
    { id: 'A-1-b', depth: 2 },
    { id: 'A-2', depth: 1 },
    { id: 'B', depth: 0 },
  ];
  const geom = computeVisibleTreeGeometry(nodes, (n) => n.depth);
  assert.deepEqual(
    geom.map((g, i) => [nodes[i].id, g.depth, g.isChild, g.isLast, g.continuations]),
    [
      ['A', 0, false, false, []],
      ['A-1', 1, true, false, []],
      ['A-1-a', 2, true, false, [0]],
      ['A-1-b', 2, true, true, [0]],
      ['A-2', 1, true, true, []],
      ['B', 0, false, true, []],
    ],
  );
});

test('buildParentChildHierarchy 防环且保留孤儿子项，sentBranches 优先读取快照自带 parentId', () => {
  const cyclic = [
    { id: '1', parentId: '2' },
    { id: '2', parentId: '1' },
    { id: '3', parentId: 'missing' },
  ];
  const tree = buildParentChildHierarchy(cyclic, (x) => x.id, (x) => x.parentId);
  assert.deepEqual(
    tree.flat.map((n) => n.row.id).sort(),
    ['1', '2', '3'],
  );

  // 快照自带 parentId 时不依赖 projectItems 也能正确建父子树
  const snapWithParent = [
    { projectItemId: 'A6-02', parentId: 'A6', snapshotName: '子项' } as ScopeItemSnapshotDto,
    { projectItemId: 'A6', parentId: null, snapshotName: '主项' } as ScopeItemSnapshotDto,
  ];
  const branches = sentBranches(snapWithParent, []);
  assert.deepEqual(
    branches.map((b) => [b.row.projectItemId, b.depth, b.size]),
    [
      ['A6', 0, 1],
      ['A6-02', 1, 0],
    ],
  );
});

test('后端快照与需求修订唯一装配入口统一清洗数量尾零并携带层级字段', () => {
  const snap = hydrateScopeItemSnapshot({
    id: 's1',
    correspondenceId: 'c1',
    projectItemId: 'i2',
    parentId: 'i1',
    sortOrder: 12,
    itemCode: 'QY-A2-01',
    itemKind: 'demand',
    itemRequirementRevisionId: 'r1',
    revisionNo: 2,
    snapshotName: '浮选机',
    inquiryQuantity: '2.000000',
    snapshotQuantityRaw: '1.000000',
    snapshotQuantityNum: '1.000000',
    snapshotUnit: '台',
    snapshotSpecsRaw: [],
  });
  assert.equal(snap.parentId, 'i1');
  assert.equal(snap.sortOrder, 12);
  assert.equal(snap.snapshotQuantityRaw, '2');
  assert.equal(snap.snapshotQuantityNum, '2');

  const rev = hydrateItemRevision(
    {
      id: 'r1',
      projectId: 'p1',
      projectItemId: 'i2',
      revisionNo: 3,
      name: '浮选机',
      quantityRaw: '3.500000',
      quantityNum: '3.500000',
      unit: '台',
      specsJson: [],
    },
    ['doc1'],
  );
  assert.equal(rev.quantityRaw, '3.5');
  assert.equal(rev.quantityNum, '3.5');
  assert.deepEqual(rev.documentIds, ['doc1']);
  assert.equal(REQUIREMENT_SECTION_LABELS.工况, '工况条件');
  assert.equal(REVIEW_GROUP_LABELS.line, '工况');
});

test('设备树与资料分支连线 CSS 收口为唯一真源，禁止业务样式文件越权覆写树线结构', () => {
  const treeCss = readFileSync('client/src/pages/items/equipment-tree.css', 'utf8');
  assert.ok(treeCss.includes('--tree-x:'), 'equipment-tree.css 必须定义唯一坐标变量 --tree-x');
  assert.ok(treeCss.includes('td.scope-response'), 'equipment-tree.css 必须覆盖询价范围折行竖线');
  assert.ok(treeCss.includes('.eq-requirements > .eq-section::before'), 'equipment-tree.css 必须统一托管分支弯钩');

  // 其余业务 CSS 不得重新定义 .eq-requirements 分支弯钩或覆写 td.eq-information 左右锚点
  for (const file of [
    'client/src/pages/items/equipment-list.css',
    'client/src/components/procurement.css',
    'client/src/pages/workbench/equipment-branch.css',
    'client/src/pages/workbench/review-cards.css',
  ]) {
    const css = readFileSync(file, 'utf8');
    assert.doesNotMatch(
      css,
      /\.eq-requirements\s*>\s*\.eq-section::before/,
      file + ' 不得重复定义分支弯钩连线',
    );
    assert.doesNotMatch(
      css,
      /\.eq-line\s*>\s*(?:td)?\.eq-information\s*\{[^}]*padding(?:-left|-inline)?:/,
      file + ' 不得越权覆写 td.eq-information 内边距',
    );
  }
});

test('quoteEquipment 支持成套机组三级归组与去重整组小计（分项报、整组打包、含专属子项均准确）', () => {
  const agProject: ProjectItemDto[] = [
    { id: 'G-A', itemCode: 'QY-LHF-FXJ-A', itemKind: 'group', itemRole: 'main', assemblyGroup: '硫化物浮选机组' } as ProjectItemDto,
    { id: 'A2', itemCode: 'QY-LHF-FXJ-A2', itemKind: 'demand', itemRole: 'main', assemblyGroup: '硫化物浮选机组' } as ProjectItemDto,
    { id: 'A6', itemCode: 'QY-LHF-FXJ-A6', itemKind: 'demand', itemRole: 'main', assemblyGroup: '硫化物浮选机组' } as ProjectItemDto,
    { id: 'A6-01', parentId: 'A6', itemCode: 'QY-LHF-PT-A6.01', itemKind: 'demand', itemRole: 'accessory', assemblyGroup: '硫化物浮选机组' } as ProjectItemDto,
    { id: 'PT-A1', itemCode: 'QY-LHF-PT-A.01', itemKind: 'demand', itemRole: 'accessory', assemblyGroup: '硫化物浮选机组' } as ProjectItemDto,
    { id: 'P2', itemCode: 'QY-PSSF-ESJ-P2', itemKind: 'demand', itemRole: 'main', assemblyGroup: null } as ProjectItemDto,
  ];
  const mkOffered = (n: number, minor: string | null, role: QuoteLineDto['pricingRole'], ...ids: string[]) =>
    ({
      lineNo: n,
      id: 'ln-' + n,
      proposalVersionId: 'v1',
      responseType: 'offered',
      pricingRole: role,
      supplierLineTotalMinor: minor,
      itemLinks: ids.map((projectItemId) => ({ projectItemId })),
    }) as QuoteLineDto;

  // 1) 分项报价：机组 0 级 → 主项/共用配套 1 级 → 专属子项 2 级，整组小计精确相加
  const itemized = quoteEquipment(
    [
      mkOffered(1, '200000', 'single_item', 'A2'),
      mkOffered(2, '100000', 'single_item', 'A6'),
      mkOffered(3, '25000', 'single_item', 'A6-01'),
      mkOffered(4, '30000', 'single_item', 'PT-A1'),
      mkOffered(5, '500000', 'single_item', 'P2'),
    ],
    agProject,
    undefined,
    [],
  );
  assert.equal(itemized.roots.length, 2);
  assert.equal(itemized.roots[0].isAssemblyGroup, true);
  assert.equal(itemized.roots[0].item?.itemCode, 'QY-LHF-FXJ-A');
  assert.equal(itemized.roots[0].depth, 0);
  assert.equal(itemized.roots[0].subtotal, '355000');
  assert.equal(itemized.roots[0].children.map((c) => c.item?.id).join(','), 'A2,A6,PT-A1');
  assert.equal(itemized.roots[0].children[1].depth, 1);
  assert.equal(itemized.roots[0].children[1].children[0].depth, 2);
  assert.equal(itemized.roots[1].item?.id, 'P2');
  assert.equal(itemized.roots[1].depth, 0);

  // 2) 整组打包（bundle_total 覆盖多成员）：按 line.id 去重只计一次，绝不重复翻倍
  const bundled = quoteEquipment(
    [mkOffered(1, '340000', 'bundle_total', 'A2', 'A6', 'A6-01', 'PT-A1')],
    agProject,
    undefined,
    [],
  );
  assert.equal(bundled.roots[0].isAssemblyGroup, true);
  assert.equal(bundled.roots[0].subtotal, '340000');
});
