import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  analyzeListImpact,
  buildListChangeRequoteQuestion,
} from '@shared/list-change-diff';
import type { ListChangeImpactItemDto } from '@shared/contracts/sourcing';
import { groupListChanges, revisionTargets, scopeOptions } from '../../client/src/pages/workbench/list-change-actions';
import { pickPopupFocusForRisk } from '../../client/src/pages/workbench/comparison-helpers';
import { indexCoverage } from '../../client/src/pages/workbench/coverage';
import { listChangeLabel } from '../../client/src/pages/workbench/quote-presentation';
import type { ReviewTask } from '@shared/review';
import type { ComparisonColumnView, ComparisonMatrixRow, QuoteLineDto } from '@shared/api.interface';
import { validateReviewCommandInput, reviewCommandSchema } from '../../server/domain/sourcing-validation';
import { buildRoundRailEntries, getActiveSentRoundId, getEffectiveExchangeItemKeys } from '../../client/src/pages/workbench/rail-state';
import type { WorkbenchRoundNodeDto } from '@shared/api.interface';

test('analyzeListImpact 准确区分已取消、硬指标变更（规格/数量/功率）与纯工况文字更新', () => {
  const cancelled: ListChangeImpactItemDto = {
    projectItemId: 'item-x4',
    itemCode: 'QY-CX-CXJ-X4',
    name: '磁选机\n浓缩磁选',
    oldName: '磁选机\n浓缩磁选',
    newName: null,
    changeType: 'deactivated',
    quotedRevisionId: 'rev-1',
    quotedRevisionNo: 1,
    currentRevisionId: 'rev-1',
    currentRevisionNo: 1,
    oldModelSpec: '由厂家根据工况选型',
    newModelSpec: null,
    oldQuantity: '1 台',
    newQuantity: null,
    oldOperatingConditions: '浓缩磁选 41.67 t/h',
    newOperatingConditions: null,
    oldSpecs: [{ name: '技术要求及选型数据', value: '磁场强度 2500 Gs' }],
    newSpecs: [],
    changeSummary: '新版清单已取消/停用此项',
  };
  const aCancelled = analyzeListImpact(cancelled);
  assert.equal(aCancelled.isDeactivated, true);
  assert.equal(aCancelled.isCoreChange, true);
  assert.equal(aCancelled.oldModel, '由厂家根据工况选型');
  assert.equal(aCancelled.changedSpecRows.length, 1);

  const coreModified: ListChangeImpactItemDto = {
    projectItemId: 'item-w3',
    itemCode: 'QY-WKCL-NMJ-W3',
    name: '液压中心传动浓缩机\n尾矿浓缩',
    oldName: '深锥浓缩机\n细粒浓缩',
    newName: '液压中心传动浓缩机\n尾矿浓缩',
    changeType: 'modified',
    quotedRevisionId: 'rev-1',
    quotedRevisionNo: 1,
    currentRevisionId: 'rev-2',
    currentRevisionNo: 2,
    oldModelSpec: '直径≥18 m',
    newModelSpec: 'NZY-21',
    oldQuantity: '1 台',
    newQuantity: '1 台',
    oldOperatingConditions: '深锥高浓度底流 58%',
    newOperatingConditions: '底流浓度 38%',
    oldSpecs: [
      { name: '功率说明', value: '厂家核算' },
      { name: '技术要求及选型数据', value: '直径 18 m' },
    ],
    newSpecs: [
      { name: '单机功率', value: '7.5', unit: 'kW' },
      { name: '技术要求及选型数据', value: '槽体内径 21000 mm' },
    ],
    changeSummary: '规格型号变更',
  };
  const aCore = analyzeListImpact(coreModified);
  assert.equal(aCore.isDeactivated, false);
  assert.equal(aCore.isCoreChange, true);
  assert.equal(aCore.nameChanged, true);
  assert.equal(aCore.modelChanged, true);
  assert.equal(aCore.qtyChanged, false);
  assert.equal(aCore.powerChanged, true);
  assert.equal(aCore.oldPower, '厂家核算');
  assert.equal(aCore.newPower, '7.5 kW');
  assert.equal(aCore.conditionsChanged, true);
  assert.equal(aCore.changedSpecRows.length, 1);

  const textOnlyModified: ListChangeImpactItemDto = {
    projectItemId: 'item-m1',
    itemCode: 'QY-MKFJ-ZSJ-M1',
    name: '立式双辊制砂机\n超细碎',
    oldName: '超细对辊机\n开路超细碎',
    newName: '立式双辊制砂机\n超细碎',
    changeType: 'modified',
    quotedRevisionId: 'rev-1',
    quotedRevisionNo: 1,
    currentRevisionId: 'rev-2',
    currentRevisionNo: 2,
    oldModelSpec: 'DR132',
    newModelSpec: 'DR132',
    oldQuantity: '1 台',
    newQuantity: '1 台',
    oldOperatingConditions: '旧工况文字',
    newOperatingConditions: '新工况文字',
    oldSpecs: [{ name: '单机功率', value: '220', unit: 'kW' }],
    newSpecs: [{ name: '单机功率', value: '220', unit: 'kW' }],
    changeSummary: '名称与工况更新',
  };
  const aTextOnly = analyzeListImpact(textOnlyModified);
  assert.equal(aTextOnly.isDeactivated, false);
  assert.equal(aTextOnly.isCoreChange, false);
  assert.equal(aTextOnly.nameChanged, true);
  assert.equal(aTextOnly.conditionsChanged, true);

  const qText = buildListChangeRequoteQuestion([cancelled, coreModified], 2);
  assert.match(qText, /设备清单升级至 V2 要求重报/);
  assert.match(qText, /QY-CX-CXJ-X4.*已取消停用/);
  assert.match(qText, /QY-WKCL-NMJ-W3.*规格型号 直径≥18 m → NZY-21/);
});

const impact = (id: string, extra: Partial<ListChangeImpactItemDto> = {}) => ({
  projectItemId: id, itemCode: 'EQ-' + id, proposalVersionId: 'S1', changeType: 'modified',
  currentRevisionId: 'R2', currentRevisionNo: 2, accepted: false, requoteSent: false, ...extra,
}) as ListChangeImpactItemDto;

test('0059 单厂报价只保留对照与撤销，右栏按版确认，普通发函不暗改范围', () => {
  const workbench = (file: string) => readFileSync('client/src/pages/workbench/' + file + '.tsx', 'utf8');
  const hook = workbench('useAgreement');
  const desk = workbench('ReviewDesk');
  const read = workbench('QuoteRead');
  const diff = workbench('QuoteListChanges');
  const api = readFileSync('client/src/api/sourcing.ts', 'utf8');
  const letters = readFileSync('client/src/api/letters.ts', 'utf8');
  assert.doesNotMatch([hook, desk, read, diff, letters].join('\n'),
    /ListChangeBanner|整单保持现报|此项保持现报|不是问题\s*·\s*保持现报|syncActiveListScope/);
  assert.match(hook, /proposalVersionId === version.id/);
  assert.match(read, /ListChangeDiffCard/);
  assert.match(read, /ListImpactInlineBadge/);
  assert.match(diff, /去右侧处理 →/);
  assert.match(diff, /已认可原报价适用于/);
  for (const text of ['认可原报价', '不影响下方已有待办', '确认认可', '并入澄清', '已选定', '已在下方待办跟进', '撤销',
    '本次同时向厂家发出更新后的设备要求']) assert.ok(desk.includes(text), text);
  assert.match(hook, /revokeListChange/);
  assert.match(api, /revoke-list-change/);
  assert.match(desk, /scopeUpdates.length \? \{ scopeUpdates \} : \{\}/);
  assert.match(letters, /action.action === 'send' && scopeUpdates\?\.length/);
  const table = workbench('UnifiedComparisonTable');
  assert.doesNotMatch(table, /旧清单价·待重报/);
  assert.match(table, /displayLabel = flag.label/);
});

test('认可及撤销锁定当前方案和各设备修订，禁止空选、跨版本、已发和无目标撤销', () => {
  const a = impact('A');
  const inactive = impact('B', { changeType: 'deactivated' });
  assert.deepEqual(revisionTargets([a, inactive], 'S1'), [
    { projectItemId: 'A', expectedRevisionId: 'R2' },
    { projectItemId: 'B', expectedRevisionId: 'inactive_acknowledged' },
  ]);
  assert.deepEqual(revisionTargets([impact('A', { accepted: true, acceptedRevisionId: 'R2' })], 'S1', true),
    [{ projectItemId: 'A', expectedRevisionId: 'R2' }]);
  assert.throws(() => revisionTargets([], 'S1'));
  assert.throws(() => revisionTargets([a], 'S2'));
  assert.throws(() => revisionTargets([impact('A', { requoteSent: true })], 'S1'));
  assert.throws(() => revisionTargets([impact('A', { accepted: true })], 'S1', true));
});

test('下方待办仅按清单重报待办归并去重，普通审标待办不隐藏认可入口，整单阻断不默认勾选', () => {
  const task = (context: object, status = 'open', extra: Partial<ReviewTask> = {}) => ({
    context: { versionId: 'S1', ...context }, status, refs: [], ...extra,
  }) as unknown as ReviewTask;
  const items = [
    impact('A'),
    impact('B'),
    impact('C'),
    impact('D', { accepted: true }),
    impact('E', { requoteSent: true }),
    impact('F'),
    impact('G'),
  ];
  const a = task({ itemIds: ['A'], listChangeRequote: true });
  const b = task({ lineId: 'line-b', listChangeRequote: true });
  const f = task({ lineId: 'line-fg', listChangeRequote: true });
  const g = task({ listChangeRequote: true }, 'open', { itemCodes: ['EQ-G'] });
  const normalLineTask = task({ lineId: 'line-c', itemIds: ['C'], blocking: true, kind: 'clarify' });
  const normalCodeTask = task({ blocking: true, kind: 'deviation' }, 'open', { itemCodes: ['EQ-C'] });
  const tasks = [
    a,
    b,
    f,
    g,
    normalLineTask,
    normalCodeTask,
    task({ itemIds: ['C'], versionId: 'S2', listChangeRequote: true }),
    task({ itemIds: ['C'], listChangeRequote: true }, 'resolved'),
  ];
  const lines = [
    { id: 'line-b', itemLinks: [{ projectItemId: 'B' }] },
    { id: 'line-fg', itemLinks: [], groupItemIds: ['F'] },
  ] as QuoteLineDto[];
  const groups = groupListChanges(items, tasks, lines);
  assert.deepEqual([...groups.covered], [['A', a], ['B', b], ['F', f], ['G', g]]);
  assert.deepEqual(groups.pending, [items[2]]);
  assert.deepEqual(groups.suggested, ['C']);
  assert.deepEqual(groups.accepted, [items[3]]);
  assert.deepEqual(groupListChanges(items, [...tasks, task({ blocking: true })], lines).suggested, []);
  const unanchoredRequote = task({ listChangeRequote: true });
  assert.deepEqual([...groupListChanges([items[2]], [unanchoredRequote], lines).covered], [['C', unanchoredRequote]]);
  assert.equal(groupListChanges([items[0]], [task({ versionId: 'S2', listChangeRequote: true })]).covered.size, 0);
  // 比价表点击 REQUIREMENT_CHANGED 标签应定位到清单变更而非普通行待办
  assert.deepEqual(
    pickPopupFocusForRisk([normalLineTask], { lineId: 'line-c', flagCode: 'REQUIREMENT_CHANGED' }),
    { focusLineId: 'line-c', focusListChange: true },
  );
});

test('变更发函只列本厂未发、未认可且有效的设备，不覆盖该厂自定询价数量', () => {
  const a = impact('A', { awardedToThisSupplier: true });
  const sent = impact('B', { requoteSent: true });
  const accepted = impact('C', { accepted: true });
  const items = [a, sent, accepted, impact('D', { changeType: 'deactivated' }), impact('E')];
  assert.deepEqual(scopeOptions(items, ['A', 'B', 'C', 'D']), [
    { code: 'EQ-A', revisionNo: 2, update: { projectItemId: 'A', itemRequirementRevisionId: 'R2' } },
  ]);
  assert.deepEqual(scopeOptions(items, []), []);
  assert.equal(listChangeLabel([accepted, sent, a]), '清单有改');
  assert.equal(listChangeLabel([accepted, sent]), '已让重报');
  assert.equal(listChangeLabel([accepted]), '已认可');
});

test('20 台改 1 台不丢整列，无价按技术供货关系展示，拒报与费用不计入', () => {
  const rows = Array.from({ length: 22 }, (_, i) => ({
    projectItemId: String(i), itemCode: 'EQ-' + i,
    cellsByVersionId: { v1: { requirementChangedSinceScope: i === 0 } },
  })) as unknown as ComparisonMatrixRow[];
  const lines = rows.map((row, i) => ({
    pricingRole: i === 20 ? 'separate_fee' : 'single_item', responseType: i === 21 ? 'not_offered' : 'offered',
    itemLinks: [{ projectItemId: row.projectItemId, coverageRole: 'supply_primary' }],
    unitPriceDecimal: null, supplierLineTotalMinor: null,
  }));
  const column = { supplierId: 'A', proposalVersionId: 'v1', currentResponse: true, lines } as unknown as ComparisonColumnView;
  assert.equal(indexCoverage(rows, [column]).count.size, 0);
  const masked = indexCoverage(rows, [column], false);
  assert.equal(masked.count.size, 20);
  assert.equal(masked.count.get('0'), 1);
  assert.equal(masked.count.has('20'), false);
  assert.equal(masked.count.has('21'), false);
  const priced = { ...column, lines: column.lines.map((line) => ({ ...line, supplierLineTotalMinor: '100' })) };
  assert.deepEqual(indexCoverage(rows, [priced]).count, masked.count);
  assert.equal(indexCoverage(rows, [{ ...column, currentResponse: false }], false).count.size, 0);
});

test('逐台重报绑定明确版本和设备，禁止混入整单或重复设备', () => {
  const versionId = '22222222-2222-4222-8222-222222222222';
  const id = '33333333-3333-4333-8333-333333333333';
  const data = { action: 'task', invitationId: '11111111-1111-4111-8111-111111111111', versionId,
    expectedLockVersion: 1, idempotencyKey: 'requote-test-2', lineId: '', scopeKind: 'supplier', question: '请重报' };
  const context = { versionId, lineId: '', itemIds: [id], listChangeRequote: true, pins: [] };
  const parsed = validateReviewCommandInput({ ...data, context });
  assert.ok(parsed.action === 'task');
  assert.deepEqual(parsed.context.itemIds, [id]);
  for (const bad of [{ wholeOffer: true }, { versionId: id }, { itemIds: [id, id] }, { listChangeRequote: false }]) {
    assert.throws(() => validateReviewCommandInput({ ...data, context: { ...context, ...bad } }));
  }
});

test('reviewCommandSchema 完整保留 context.listChangeRequote 标记', () => {
  const parsed = reviewCommandSchema.parse({
    action: 'task',
    invitationId: '11111111-1111-4111-8111-111111111111',
    versionId: '22222222-2222-4222-8222-222222222222',
    lineId: '',
    expectedLockVersion: 3,
    idempotencyKey: 'requote-test-1',
    scopeKind: 'supplier',
    question: '设备清单升版要求重报',
    context: {
      lineId: '',
      versionId: '22222222-2222-4222-8222-222222222222',
      kind: 'clarify',
      wholeOffer: true,
      listChangeRequote: true,
      blocking: true,
      pins: [],
    },
  });
  assert.equal(parsed.action, 'task');
  if (parsed.action === 'task') {
    assert.equal(parsed.context.listChangeRequote, true);
  }
});

test('已选定的当前轮仍能收件换版，只保留各方案最新版，旧轮和淘汰厂不恢复', () => {
  const current = {
    locked: true, eventStage: 'active',
    invitation: { id: 'current', eventKey: 'main', roundNo: 1, currentScopeCorrespondenceId: 'scope2' },
    versions: [
      { versionId: 'S1-v1', proposalId: 'S1', isLatest: false },
      { versionId: 'S1-v2', proposalId: 'S1', isLatest: true },
      { versionId: 'S2-v1', proposalId: 'S2', isLatest: true },
    ],
  } as unknown as WorkbenchRoundNodeDto;
  const later = { ...current, invitation: { ...current.invitation, roundNo: 2, id: 'later' } };
  assert.equal(getActiveSentRoundId([current], 'main'), 'current');
  assert.deepEqual([...getEffectiveExchangeItemKeys([current], current)], ['S1-v2', 'S2-v1']);
  assert.equal(getEffectiveExchangeItemKeys([current, later], current).size, 0);
  assert.equal(getEffectiveExchangeItemKeys([current], current, true).size, 0);
  assert.equal(getActiveSentRoundId([{ ...current, eventStage: 'eliminated' }], 'main'), null);
});

test('buildRoundRailEntries 对随澄清自动同步的范围快照不产生重复待回，且回新版后归零', () => {
  const baseRound = {
    invitation: {
      id: 'inv-1',
      eventKey: 'evt-1',
      roundNo: 1,
      supplierId: 'sup-1',
      status: 'responded',
      currentScopeCorrespondenceId: 'corr-sync',
    },
    versions: [
      {
        versionId: 'ver-1',
        proposalId: 'prop-1',
        proposalCode: 'S1',
        supplierVersionNo: 1,
        entryRevision: 1,
        isLatest: true,
        receiptId: 'corr-in-1',
        requestId: 'corr-init',
        createdAt: '2026-12-16T08:00:00Z',
        integrityHold: false,
      },
    ],
    events: [
      {
        id: 'corr-init',
        direction: 'outbound',
        channel: 'wechat',
        eventType: 'initial_rfq',
        deliveryStatus: 'notified',
        occurredAt: '2026-12-14T08:00:00Z',
        createdAt: '2026-12-14T08:00:00Z',
        summary: '发出首轮询价函',
      },
      {
        id: 'corr-in-1',
        direction: 'inbound',
        channel: 'wechat',
        eventType: 'inbound_files',
        deliveryStatus: 'received',
        requestId: 'corr-init',
        occurredAt: '2026-12-16T08:00:00Z',
        createdAt: '2026-12-16T08:00:00Z',
        summary: '收到首轮报价',
      },
      {
        id: 'corr-sync',
        direction: 'outbound',
        channel: 'wechat',
        eventType: 'scope_change',
        deliveryStatus: 'notified',
        occurredAt: '2026-12-27T09:59:59Z',
        createdAt: '2026-12-27T09:59:59Z',
        summary: '系统自动同步至当前激活设备清单 V2',
      },
      {
        id: 'corr-clar-out',
        direction: 'outbound',
        channel: 'letter',
        eventType: 'clarification_out',
        deliveryStatus: 'notified',
        occurredAt: '2026-12-27T10:00:00Z',
        createdAt: '2026-12-27T10:00:00Z',
        summary: '发出变更及重新报价函',
      },
    ],
    openClarificationCount: 1,
    hasDraft: false,
    eventStage: 'active',
  } as unknown as WorkbenchRoundNodeDto;

  const entriesBeforeReply = buildRoundRailEntries({
    round: baseRound,
    effectiveKeys: new Set(['ver-1']),
    isActiveSentRound: true,
    showPrice: true,
  });
  const pendingBefore = entriesBeforeReply.filter((e) => e.kind === 'pending');
  assert.equal(pendingBefore.length, 1);
  assert.equal(pendingBefore[0]?.label, '澄清');

  // 厂家回传新版 v2 绑定到 corr-clar-out 后，待回条目归零
  const roundAfterReply = {
    ...baseRound,
    versions: [
      { ...baseRound.versions[0], isLatest: false },
      {
        versionId: 'ver-2',
        proposalId: 'prop-1',
        proposalCode: 'S1',
        supplierVersionNo: 2,
        entryRevision: 1,
        isLatest: true,
        receiptId: 'corr-in-2',
        requestId: 'corr-clar-out',
        triggerType: 'clarification_revision',
        createdAt: '2026-12-28T08:00:00Z',
        integrityHold: false,
      },
    ],
    events: [
      ...(baseRound.events ?? []),
      {
        id: 'corr-in-2',
        direction: 'inbound',
        channel: 'letter',
        eventType: 'clarification_in',
        deliveryStatus: 'received',
        requestId: 'corr-clar-out',
        occurredAt: '2026-12-28T08:00:00Z',
        createdAt: '2026-12-28T08:00:00Z',
        summary: '收到重报新版报价',
      },
    ],
    openClarificationCount: 0,
  } as unknown as WorkbenchRoundNodeDto;

  const entriesAfterReply = buildRoundRailEntries({
    round: roundAfterReply,
    effectiveKeys: new Set(['ver-2']),
    isActiveSentRound: true,
    showPrice: true,
  });
  assert.equal(entriesAfterReply.filter((e) => e.kind === 'pending').length, 0);
});
