import assert from 'node:assert/strict';
import test from 'node:test';
import {
  formatVersionTag,
  formatProposalVersion,
  formatRoundVersion,
  formatRevisionBadge,
} from '../../shared/version-format';
import type {
  ClarificationDto,
  ComparisonColumnView,
  DocumentDto,
  CorrespondenceDto,
  ProposalVersionDto,
  SupplierProposalDto,
  WorkbenchRoundNodeDto,
  WorkbenchSupplierNodeDto,
} from '../../shared/api.interface';
import {
  resolveQuoteContext,
  receiptBatch,
  manualVersionSource,
} from '../../client/src/pages/workbench/useQuoteContext';
import {
  comparisonFocus,
  exchangeFocus,
  treeFocus,
  exchanges,
  exchangeGroups,
  actionChoices,
  availableRequests,
} from '../../client/src/pages/workbench/exchange';
import {
  buildRoundRailEntries,
  deriveSupplierCardStatus,
  getEffectiveExchangeItemKeys,
  getExchangeGroupState,
  getExchangeRowTone,
  railStatus,
  formatDeltaBadge,
} from '../../client/src/pages/workbench/rail-state';

import {
  exchangeFiles,
  exchangeMeta,
  exchangeTabs,
} from '../../client/src/pages/workbench/exchange-presentation';

function record(
  id: string,
  day: number,
  type: CorrespondenceDto['eventType'],
  props: Partial<CorrespondenceDto> = {},
) {
  const sent = type === 'initial_rfq' || type === 'clarification_out';
  return {
    id,
    createdAt: '2026-12-' + day,
    occurredAt: '2026-12-' + day,
    eventType: type,
    documentIds: [],
    direction: sent ? 'outbound' : 'inbound',
    deliveryStatus: sent ? 'notified' : 'received',
    requestId: null,
    ...props,
  } as CorrespondenceDto;
}
const rfq = record('rfq', 10, 'initial_rfq');
const first = record('first', 11, 'inbound_files', { requestId: 'rfq', documentIds: ['pdf'] });
const ask = record('ask', 12, 'clarification_out');
const oral = record('oral', 13, 'clarification_in', { requestId: 'ask' });
const target = { targetProposalId: 's2', basedOnScopeId: 'rfq' };
const update = record('new', 14, 'supplier_update', { ...target, documentIds: ['C1', 'C3'] });
const extra = record('extra', 15, 'inbound_files', {
  ...target,
  supplementTo: 'new',
  documentIds: ['W3', 'W4'],
});
const cancelled = record('undo', 15, 'inbound_files', {
  ...target,
  supplementTo: 'new',
  documentIds: ['bad'],
  deliveryStatus: 'cancelled',
});
const newQuote = record('reply', 16, 'clarification_in', { requestId: 'ask', documentIds: ['pdf2'] });
const records = [rfq, first, ask, oral, update, extra, cancelled, newQuote];
function version(
  id: string,
  n: number,
  root: CorrespondenceDto,
  docs: string[],
  props: Partial<ProposalVersionDto> = {},
) {
  return {
    id,
    proposalId: 's2',
    supplierVersionNo: n,
    entryRevision: 1,
    createdAt: root.createdAt,
    primaryCorrespondenceId: root.id,
    requestId: root.requestId,
    basedOnScopeCorrespondenceId: 'rfq',
    lines: [],
    documentLinks: docs.map((documentId) => ({ documentId })),
    ...props,
  } as ProposalVersionDto;
}
const v1 = version('v1', 1, first, ['pdf']);
const v2 = version('v2', 2, update, ['pdf', 'C1', 'C3', 'W3', 'W4'], {
  triggerType: 'supplier_voluntary_revision',
  previousVersionId: 'v1',
});
const corrected = { ...v2, id: 'fixed', entryRevision: 2, recordChangeNote: '修正录入' };
const v3 = version('v3', 3, newQuote, ['pdf2'], { previousVersionId: 'fixed' });
function scheme(versions: ProposalVersionDto[] = [v1, v2, corrected, v3]) {
  return {
    id: 's2',
    status: 'active',
    latestVersionId: versions.at(-1)?.id,
    versions,
  } as SupplierProposalDto;
}
const other = { ...scheme([{ ...v1, id: 'other', proposalId: 's1' }]), id: 's1' };
const live = {
  kind: 'live' as const,
  proposals: [other, scheme()],
  correspondences: records,
  currentScopeId: 'rfq',
};
const round = {
  invitation: { id: 'r', roundNo: 1, eventKey: 'event', currentScopeCorrespondenceId: 'rfq' },
  events: records,
  versions: scheme().versions.map((v) => ({
    ...v,
    versionId: v.id,
    receiptId: v.primaryCorrespondenceId,
    isLatest: v.id === 'v3',
  })),
} as unknown as WorkbenchRoundNodeDto;
const issue = (status: string) =>
  ({
    status,
    refs: [{ refRole: 'outbound_correspondence', correspondenceId: 'ask' }],
  }) as ClarificationDto;

test('对外报价、并列方案、轮次和录入更正使用独立标记', () => {
  assert.equal(formatVersionTag(1), 'v1');
  assert.equal(formatVersionTag(corrected), 'v2');
  const tag = { ...corrected, proposalCode: 'S2' };
  assert.equal(formatProposalVersion(tag, false), 'v2');
  assert.equal(formatProposalVersion(tag, true), 'S2 · v2');
  assert.equal(formatRoundVersion(1, corrected), 'R1·v2');
  assert.equal(formatRevisionBadge(1), '');
  assert.equal(formatRevisionBadge(2), '录入更正 #2');
  assert.equal(formatDeltaBadge(-1.2)?.tone, formatDeltaBadge(1.2)?.tone);
  assert.equal(formatDeltaBadge(-1.2)?.text, '↓1.2%');
  assert.equal(formatDeltaBadge(0), null);
});

test('双边首报、主动更新和原澄清后续回复分别追到真实主来件和直接前版', () => {
  const initial = resolveQuoteContext({ ...live, selectedVersionId: 'v1' });
  assert.equal(initial.episodeKind, 'initial_rfq');
  assert.equal(initial.outboundRequest, rfq);
  assert.equal(initial.primaryCorrespondence, first);
  assert.equal(initial.previousVersion, null);
  const single = resolveQuoteContext({ ...live, selectedEventId: 'extra' });
  assert.equal(single.proposal?.id, 's2');
  assert.equal(single.episodeKind, 'supplier_update');
  assert.equal(single.outboundRequest, null);
  assert.equal(single.viewingVersion, corrected);
  assert.equal(single.latestVersion, v3);
  assert.equal(single.previousVersion, v1);
  assert.deepEqual(single.entryRevisions, [corrected]);
  assert.deepEqual(single.supplements, [extra]);
  assert.deepEqual(single.receivedDocs, ['C1', 'C3', 'W3', 'W4']);
  assert.deepEqual(single.carriedDocs, ['pdf']);
  assert.deepEqual(receiptBatch(extra, records), []);
  const later = resolveQuoteContext({ ...live, selectedEventId: 'ask' });
  assert.equal(later.primaryCorrespondence, newQuote);
  assert.equal(later.episodeKind, 'clarification');
  assert.equal(later.previousVersion, corrected);
  assert.equal(later.outboundRequest, ask);
  assert.equal(resolveQuoteContext({ ...live, selectedEventId: 'undo' }).processState, 'cancelled');
});

test('发布时原件来源优先于后续往来，旧数据缺少来源仍可查看', () => {
  const snapshot = {
    ...v2,
    documentOrigins: [
      { documentId: 'pdf', origin: 'carried', fromVersionId: 'v1' },
      { documentId: 'C1', origin: 'received' },
    ],
  } as ProposalVersionDto;
  const c = resolveQuoteContext({
    ...live,
    proposals: [scheme([v1, snapshot])],
    selectedVersionId: 'v2',
  });
  assert.deepEqual(c.receivedDocs, ['C1']);
  assert.deepEqual(c.carriedDocs, ['pdf']);
  const legacy = resolveQuoteContext({ ...live, correspondences: [], selectedVersionId: 'v1' });
  assert.equal(legacy.viewingVersion, v1);
  assert.deepEqual(legacy.receivedDocs, []);
});

test('分次答复保留口头节点，不升版。部分回复、待核实与当前有效版本互不替代', () => {
  const input = { ...live, proposals: [scheme([v1, v2])], selectedEventId: 'oral' };
  const c = resolveQuoteContext(input);
  assert.equal(c.viewingVersion, null);
  assert.equal(c.latestVersion, v2);
  assert.equal(c.episodeKind, 'oral_only');
  assert.equal(c.processState, 'oral_closed');
  assert.equal(
    resolveQuoteContext({ ...input, clarifications: [issue('replied_pending_verify')] }).processState,
    'pending_verify',
  );
  const partial = resolveQuoteContext({
    ...input,
    clarifications: [issue('replied_pending_verify'), issue('sent')],
  });
  assert.equal(partial.processState, 'partial_reply');
  const pending = resolveQuoteContext({
    ...live,
    proposals: [other, scheme([v1])],
    selectedEventId: 'new',
  });
  assert.equal(pending.processState, 'pending_entry');
  assert.equal(pending.latestVersion, v1);
  const group = exchangeGroups(round).find((g) => g.key === 'ask')!;
  const effectiveKeys = getEffectiveExchangeItemKeys([round], round);
  assert.deepEqual([...effectiveKeys], ['v3']);
  const state = getExchangeGroupState({
    items: group.items,
    effectiveKeys,
    isActiveSentRound: true,
    isLocked: false,
    isEliminated: false,
    process: partial.processState,
  });
  assert.equal(state, 'pending');
  assert.equal(
    getExchangeRowTone({
      isActive: false,
      isEffective: false,
      isOurs: false,
      isLocked: false,
      groupState: state,
    }),
    'pending-idle',
  );
});

test('新外版时间取实际收件，不拦截之前已发且未完的澄清，拒绝倒序或重复消费', () => {
  function eligible(rows: CorrespondenceDto[], proposal: SupplierProposalDto) {
    return availableRequests(actionChoices(rows, [proposal]), rfq, rows, proposal).map(
      (o) => o.action.id,
    );
  }
  assert.deepEqual(eligible(records, scheme([v1, v2])), ['ask']);
  assert.deepEqual(eligible(records.slice(0, -1), scheme([v1, v2])), []);
  assert.deepEqual(eligible(records, scheme()), []);
  assert.deepEqual(exchangeFocus(round, { eventId: 'ask' }), { versionId: 'v3' });
  assert.deepEqual(exchangeFocus(round, { eventId: 'oral' }), { eventId: 'oral' });
  assert.deepEqual(exchangeFocus(round, { eventId: 'extra' }), { versionId: 'fixed' });
  assert.deepEqual(
    exchanges(round)
      .filter((e) => e.version)
      .map((e) => e.version?.versionId),
    ['v1', 'fixed', 'v3'],
  );
  assert.equal(exchangeGroups(round).find((g) => g.key === 'new')?.items.length, 1);
  assert.equal(
    exchanges(round).some((e) => e.record?.id === 'undo'),
    false,
  );
});

test('失效方案给出提示，共用来件和目标方案冲突均不回退到主方案', () => {
  const tree = [
    { projectSupplier: { supplierId: 's' }, rounds: [round] },
  ] as unknown as WorkbenchSupplierNodeDto[];
  const result = comparisonFocus(tree, {
    supplierId: 's',
    invitationId: 'r',
    proposalVersionId: 'other',
    proposalId: 's1',
  });
  assert.match(result?.error ?? '', /方案.*失效/);
  assert.equal(result?.versionId, null);
  assert.equal(resolveQuoteContext({ ...live, selectedEventId: 'first' }).proposal, null);
  assert.equal(
    resolveQuoteContext({ ...live, selectedEventId: 'new', selectedProposalId: 's1' }).unavailable,
    true,
  );
  assert.equal(resolveQuoteContext({ ...live, selectedVersionId: 'missing' }).viewingVersion, null);
});

test('冻结下钻白名单不读取当前版本、最新更正、往来、过程和任务', () => {
  const frozenColumn = {
    ...v1,
    proposalVersionId: 'v1',
    lines: [],
    entryRevision: 1,
    recordChangeNote: '不应透传',
    primaryCorrespondenceId: 'live-id',
  } as unknown as ComparisonColumnView;
  const frozen = resolveQuoteContext({ ...live, kind: 'frozen', frozenColumn });
  assert.deepEqual(Object.keys(frozen).sort(), ['kind', 'verdict', 'viewingVersion']);
  assert.equal(frozen.viewingVersion.recordChangeNote, null);
  assert.equal(frozen.viewingVersion.primaryCorrespondenceId, null);
  assert.equal(frozen.viewingVersion.requestId, null);
  assert.doesNotMatch(JSON.stringify(frozen), /live-id|不应透传|修正录入|C3/);
});

test('手工带入锁定主件、前版和范围，主动更新绝不代答澄清；陈旧或跨方案草稿拒绝提交', () => {
  const binding = { id: 'new', scopeId: 'rfq', previousId: 'v1', invitationLock: 7 };
  const publish = (root: CorrespondenceDto, base = v1) =>
    manualVersionSource('new_supplier_version', base, binding, root, undefined, 'rfq', ['issue']);
  assert.deepEqual(publish(update), {
    requestId: null,
    primaryCorrespondenceId: 'new',
    expectedPreviousVersionId: 'v1',
    expectedInvitationLockVersion: 7,
    basedOnScopeCorrespondenceId: 'rfq',
    answeredClarificationIds: [],
    triggerType: 'supplier_voluntary_revision',
  });
  assert.throws(() => publish(extra));
  assert.throws(() => publish({ ...update, deliveryStatus: 'cancelled' }));
  assert.throws(() => publish({ ...update, targetProposalId: 's1' }));
  assert.throws(() => publish({ ...update, requestId: 'ask' }));
  assert.throws(() => publish(update, corrected));
  const correction = manualVersionSource('internal_revision', v2, undefined, undefined, ask, 'other', [
    'issue',
  ]);
  assert.equal(correction.requestId, null);
  assert.equal(correction.primaryCorrespondenceId, 'new');
  assert.equal(correction.basedOnScopeCorrespondenceId, 'rfq');
  assert.equal(correction.expectedPreviousVersionId, 'v2');
  const later = manualVersionSource(
    'new_supplier_version',
    corrected,
    { ...binding, id: 'reply', previousId: 'fixed' },
    newQuote,
    ask,
    'rfq',
    ['issue'],
  );
  assert.equal(later.requestId, 'ask');
  assert.equal(later.expectedPreviousVersionId, 'fixed');
  assert.deepEqual(later.answeredClarificationIds, ['issue']);
});

test('同一往来共用回合，选择我方和厂家的行分别打开我方信息和报价', () => {
  for (const [id, versionId] of [['rfq', 'v1'], ['ask', 'v3']]) {
    assert.deepEqual(treeFocus(round, { eventId: id }), {
      versionId, initialSubView: 'ours', rowKey: id,
    });
    assert.deepEqual(treeFocus(round, { versionId }), {
      versionId, initialSubView: 'quote', rowKey: versionId,
    });
  }
  assert.deepEqual(treeFocus(round, { versionId: 'v2' }), {
    versionId: 'v2', initialSubView: 'quote', rowKey: 'fixed',
  });
  const groups = exchangeGroups(round);
  assert.deepEqual(groups.map((g) => g.items.map((i) => i.title)), [
    ['我方询价', '厂家报价 v1'],
    ['我方澄清', '厂家回复', '厂家报价 v3'],
    ['厂家更新 v2'],
  ]);
  assert.equal(railStatus(groups[0].items[0], 'published', true, true), '');
  assert.equal(railStatus(groups[1].items[0], 'pending_verify', true, true), '待核');
  assert.equal(railStatus(groups[1].items[0], 'waiting_reply', false, true), '待回');
  assert.equal(railStatus(groups[2].items[0], 'published', true, true), '');
});

test('标签取自本次我方动作，主动来件不拿沿用范围冒充我方发函', () => {
  const view = (selectedVersionId: string) => resolveQuoteContext({ ...live, selectedVersionId });
  assert.deepEqual(exchangeTabs(view('v1'), false), { ours: '我方询价信息', quote: '报价单 v1' });
  assert.deepEqual(exchangeTabs(view('fixed'), false), { ours: null, quote: '报价单 v2' });
  assert.deepEqual(exchangeTabs(view('v3'), false), { ours: '我方澄清信息', quote: '报价单 v3' });
  const pending = resolveQuoteContext({ ...live, proposals: [scheme([v1])], selectedEventId: 'new' });
  assert.deepEqual(exchangeTabs(pending, false), { ours: null, quote: '厂家来件 · 待录' });
  const oralOnly = resolveQuoteContext({ ...live, selectedEventId: 'oral' });
  assert.deepEqual(exchangeTabs(oralOnly, false), { ours: '我方澄清信息', quote: '厂家回复' });
  const changed = resolveQuoteContext({
    ...live, selectedEventId: 'changed',
    correspondences: [...records, { ...rfq, id: 'changed', eventType: 'scope_change' }],
  });
  assert.deepEqual(exchangeTabs(changed, false), { ours: '我方修正信息', quote: '录入报价' });
  assert.equal(exchangeTabs(changed, true).quote, '报价草稿');
});

test('公共栏隐藏文件名和价格说明，内部更正不会取代本版变更原因', () => {
  const context = resolveQuoteContext({
    ...live, selectedVersionId: 'fixed',
    proposals: [scheme([v1, { ...v2, recordChangeNote: '总价不变，补交四份参数' }, corrected])],
  });
  assert.deepEqual(exchangeMeta(context, true), {
    title: '厂家主动更新', time: '12/14', note: '总价不变，补交四份参数',
  });
  assert.equal(exchangeMeta(context, false), null);
  const bilateral = resolveQuoteContext({
    ...live, selectedVersionId: 'v1',
    correspondences: [{ ...rfq, channel: 'letter' }, { ...first, channel: 'wechat', summary: '报价1195.25万元.pdf' }],
  });
  assert.deepEqual(exchangeMeta(bilateral, true), {
    title: '我方发询 → 厂家首报', time: '12/10 书面发出 / 12/11 微信收件', note: undefined,
  });
  assert.equal(exchangeMeta({ ...bilateral, externalVersion: { ...v1, recordChangeNote: '总额' } }, false)?.note, undefined);
  assert.equal(exchangeMeta(resolveQuoteContext({ ...live, selectedVersionId: 'v3' }), true)?.title, '我方澄清 → 厂家改报');
});

test('文件角标按本回合去重，主动补件排在沿用原件前，首报不计后续补件', () => {
  const docs = (...ids: string[]) => ids.map((id) => ({ id }) as DocumentDto);
  const input = { ...live, correspondences: [{ ...rfq, documentIds: ['letter'] }, ...records.slice(1)] };
  const files = (selectedVersionId: string) => exchangeFiles(
    resolveQuoteContext({ ...input, selectedVersionId }),
    docs('pdf', 'pdf2', 'C1', 'C3', 'W3', 'W4', 'C1', 'bad'), docs('letter'), input.correspondences,
  );
  assert.deepEqual(files('fixed'), {
    count: 5, groups: [
      { name: '本版新交 / 更新', docs: docs('C1', 'C3', 'W3', 'W4') },
      { name: '沿用上版有效原件', docs: docs('pdf') },
    ],
  });
  assert.deepEqual(files('v1'), {
    count: 2, groups: [
      { name: '本版新交 / 更新', docs: docs('pdf') },
      { name: '我方发函附件', docs: docs('letter') },
    ],
  });
});

test('左栏纯版本树直接列出对外版本，去掉已报价轮的我方询价行，仅保留真实待办状态行并遵守看价隔离', () => {
  const effectiveKeys = getEffectiveExchangeItemKeys([round], round);
  const fullEntries = buildRoundRailEntries({
    round,
    effectiveKeys,
    isActiveSentRound: true,
    showPrice: true,
  });
  assert.deepEqual(
    fullEntries.map((e) => (e.kind === 'version' ? [e.version.versionId, e.sourceTag, e.isEffective] : [e.label, e.status])),
    [
      ['v1', '', false],
      ['fixed', '更新', false],
      ['v3', '', true],
    ],
  );

  // 未报价仅发询时展示一条「已发询价 · 待回函」，有草稿时显示「报价草稿 · 待发布」
  const unquotedRound = {
    ...round,
    versions: [],
    events: [rfq],
    hasDraft: false,
    openClarificationCount: 0,
  } as unknown as WorkbenchRoundNodeDto;
  assert.deepEqual(
    buildRoundRailEntries({
      round: unquotedRound,
      effectiveKeys: new Set(),
      isActiveSentRound: true,
      showPrice: true,
    }).map((e) => (e.kind === 'pending' ? [e.eventId, e.label, e.status] : e.key)),
    [['rfq', '已发询价', '待回函']],
  );
  assert.deepEqual(
    buildRoundRailEntries({
      round: { ...unquotedRound, hasDraft: true } as unknown as WorkbenchRoundNodeDto,
      effectiveKeys: new Set(),
      isActiveSentRound: true,
      showPrice: true,
    }).map((e) => (e.kind === 'pending' ? [e.eventId, e.label, e.status] : e.key)),
    [['rfq', '报价草稿', '待发布']],
  );

  // 已报价轮存在未回澄清与未录主动更新时，仅追加对应待办状态行；无看价权不暴露主动更新与变更标签
  const pendingRound = {
    ...round,
    versions: [round.versions[0]],
    events: [rfq, first, ask, update],
    openClarificationCount: 1,
  } as unknown as WorkbenchRoundNodeDto;
  const v1Eff = new Set(['v1']);
  assert.deepEqual(
    buildRoundRailEntries({
      round: pendingRound,
      effectiveKeys: v1Eff,
      isActiveSentRound: true,
      showPrice: true,
    }).map((e) => (e.kind === 'version' ? ['ver', e.version.versionId] : ['pending', e.eventId, e.label, e.status])),
    [
      ['ver', 'v1'],
      ['pending', 'ask', '澄清', '待收件'],
      ['pending', 'new', '厂家更新', '待录新版'],
    ],
  );
  assert.deepEqual(
    buildRoundRailEntries({
      round: pendingRound,
      effectiveKeys: v1Eff,
      isActiveSentRound: true,
      showPrice: false,
    }).map((e) => (e.kind === 'version' ? ['ver', e.version.versionId, e.sourceTag] : ['pending', e.eventId, e.label])),
    [
      ['ver', 'v1', ''],
      ['pending', 'ask', '澄清'],
    ],
  );
});

test('deriveSupplierCardStatus 准确推导左栏卡片唯一当前询价状态并遵守优先级与看价隔离', () => {
  const makeNode = (
    overrides: Partial<{
      rounds: WorkbenchRoundNodeDto[];
      openClarificationCount: number;
      listChangeImpactCount: number;
      listChangeSentCount: number;
      totalDocCount: number;
      latestIntegrityHold: string;
      participationStatus: 'active' | 'excluded';
      allEventsEliminated: boolean;
    }> = {},
  ): WorkbenchSupplierNodeDto =>
    ({
      projectSupplier: {
        supplierId: 'sup-1',
        supplierName: '示例重工',
        supplierShortName: '示例重工',
        participationStatus: overrides.participationStatus ?? 'active',
      },
      distinctEventKeys: ['ev-1'],
      rounds: overrides.rounds ?? [round],
      latestIntegrityHold: overrides.latestIntegrityHold,
      latestHeadlineMinor: '295000000',
      latestCurrency: 'CNY',
      latestMinorUnit: 2,
      totalDocCount: overrides.totalDocCount ?? 0,
      openClarificationCount: overrides.openClarificationCount ?? 0,
      listChangeImpactCount: overrides.listChangeImpactCount ?? 0,
      listChangeSentCount: overrides.listChangeSentCount ?? 0,
      allEventsEliminated: overrides.allEventsEliminated ?? false,
    }) as unknown as WorkbenchSupplierNodeDto;

  const quotedBaseRound = {
    ...round,
    versions: [round.versions[0]],
    events: [rfq, first],
    hasDraft: false,
    locked: false,
    openClarificationCount: 0,
  } as unknown as WorkbenchRoundNodeDto;

  // 1. 已报价且已发清单变更重报+澄清待回函 -> 已让重报 · 待回
  const sentRequoteRound = {
    ...quotedBaseRound,
    events: [rfq, first, ask],
    openClarificationCount: 21,
  } as unknown as WorkbenchRoundNodeDto;
  const stRequote = deriveSupplierCardStatus({
    node: makeNode({ rounds: [sentRequoteRound], listChangeSentCount: 1, openClarificationCount: 21 }),
    isGreyed: false,
    showPrice: true,
    canWrite: true,
  });
  assert.equal(stRequote.label, '已让重报 · 待回');
  assert.equal(stRequote.tone, 'waiting');

  // 2. 清单有改（卡在我方）优先级高于已让重报和澄清待回
  const stListImpact = deriveSupplierCardStatus({
    node: makeNode({
      rounds: [sentRequoteRound],
      listChangeImpactCount: 2,
      listChangeSentCount: 1,
      openClarificationCount: 5,
    }),
    isGreyed: false,
    showPrice: true,
    canWrite: true,
  });
  assert.equal(stListImpact.label, '清单有改 · 2项');
  assert.equal(stListImpact.tone, 'action');
  assert.equal(stListImpact.opensTasks, true);

  // 3. 仅发澄清尚未回函 -> 澄清待回函
  const stClarWaiting = deriveSupplierCardStatus({
    node: makeNode({ rounds: [sentRequoteRound], openClarificationCount: 12 }),
    isGreyed: false,
    showPrice: true,
    canWrite: true,
  });
  assert.equal(stClarWaiting.label, '澄清待回函');
  assert.equal(stClarWaiting.tone, 'waiting');

  // 4. 已报价但收到厂家主动更新未录新版 -> 有看价权显示「新件待录」，无看价权不泄露更新而退回「澄清待回函」
  const updatePendingRound = {
    ...sentRequoteRound,
    events: [rfq, first, ask, update],
  } as unknown as WorkbenchRoundNodeDto;
  assert.equal(
    deriveSupplierCardStatus({
      node: makeNode({ rounds: [updatePendingRound], openClarificationCount: 3 }),
      isGreyed: false,
      showPrice: true,
      canWrite: true,
    }).label,
    '新件待录',
  );
  assert.equal(
    deriveSupplierCardStatus({
      node: makeNode({ rounds: [updatePendingRound], openClarificationCount: 3 }),
      isGreyed: false,
      showPrice: false,
      canWrite: false,
    }).label,
    '澄清待回函',
  );

  // 5. 报完价有未完待办、未发澄清函 -> 待澄清（与「澄清待回函」明确区分）
  const stPendingClar = deriveSupplierCardStatus({
    node: makeNode({ rounds: [quotedBaseRound], openClarificationCount: 8 }),
    isGreyed: false,
    showPrice: true,
    canWrite: true,
  });
  assert.equal(stPendingClar.label, '待澄清');
  assert.equal(stPendingClar.tone, 'pending_review');
  assert.equal(stPendingClar.opensTasks, true);

  // 6. 已报价无待办 -> 已核清；已锁标无待办 -> 已选定
  assert.equal(
    deriveSupplierCardStatus({
      node: makeNode({ rounds: [quotedBaseRound], openClarificationCount: 0 }),
      isGreyed: false,
      showPrice: true,
      canWrite: true,
    }).label,
    '已核清',
  );
  assert.equal(
    deriveSupplierCardStatus({
      node: makeNode({
        rounds: [{ ...quotedBaseRound, locked: true } as unknown as WorkbenchRoundNodeDto],
        openClarificationCount: 0,
      }),
      isGreyed: false,
      showPrice: true,
      canWrite: true,
    }).label,
    '已选定',
  );

  // 7. 未报价：已发询价未回 -> 询价待回函；已收件 -> 收2件 · 待录；仅草稿 -> 待发询
  const rfqOnlyRound = {
    ...quotedBaseRound,
    versions: [],
    events: [rfq],
    docCount: 0,
    invitation: { ...round.invitation, status: 'sent_waiting' },
  } as unknown as WorkbenchRoundNodeDto;
  assert.equal(
    deriveSupplierCardStatus({
      node: makeNode({ rounds: [rfqOnlyRound] }),
      isGreyed: false,
      showPrice: true,
      canWrite: true,
    }).label,
    '询价待回函',
  );
  assert.equal(
    deriveSupplierCardStatus({
      node: makeNode({
        rounds: [{ ...rfqOnlyRound, docCount: 2 } as unknown as WorkbenchRoundNodeDto],
        totalDocCount: 2,
      }),
      isGreyed: false,
      showPrice: true,
      canWrite: true,
    }).label,
    '收2件 · 待录',
  );
  assert.equal(
    deriveSupplierCardStatus({
      node: makeNode({
        rounds: [
          {
            ...rfqOnlyRound,
            events: [],
            invitation: { ...round.invitation, status: 'draft', currentScopeCorrespondenceId: null },
          } as unknown as WorkbenchRoundNodeDto,
        ],
      }),
      isGreyed: false,
      showPrice: true,
      canWrite: true,
    }).label,
    '待发询',
  );

  // 8. 原表待核优先显示危险态；淘汰显示已淘汰
  assert.equal(
    deriveSupplierCardStatus({
      node: makeNode({ rounds: [quotedBaseRound], latestIntegrityHold: '原表待核' }),
      isGreyed: false,
      showPrice: true,
      canWrite: true,
    }).tone,
    'danger',
  );
  assert.equal(
    deriveSupplierCardStatus({
      node: makeNode({ rounds: [quotedBaseRound] }),
      isGreyed: true,
      showPrice: true,
      canWrite: true,
    }).label,
    '已淘汰',
  );
});
