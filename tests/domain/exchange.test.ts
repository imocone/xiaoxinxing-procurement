import test from 'node:test';
import assert from 'node:assert/strict';
import type {
  ProjectItemDto,
  ScopeItemSnapshotDto,
  CorrespondenceDto,
  SupplierProposalDto,
  WorkbenchRoundNodeDto,
  WorkbenchSupplierNodeDto,
} from '../../shared/api.interface';
import {
  sentEquipment,
  comparisonFocus,
  actionChoices,
  availableRequests, revisionReceipt,
  defaultRound,
  exchanges,
  exchangeGroups,
  exchangeFocus,
  responsesTo,
} from '../../client/src/pages/workbench/exchange';

const event = (id: string, day: number, additional: Partial<CorrespondenceDto> = {}) =>
  ({
    id,
    createdAt: '2026-12-' + day,
    occurredAt: '2026-12-' + day,
    direction: 'outbound',
    deliveryStatus: 'notified',
    eventType: 'initial_rfq',
    ...additional,
  }) as CorrespondenceDto;
const first = event('first', 14);
const receipt = event('receipt', 16, {
  direction: 'inbound',
  deliveryStatus: 'received',
  eventType: 'inbound_files',
});
const call = event('call', 17, { eventType: 'follow_up', channel: 'phone' });
const quote = {
  versionId: 'v1',
  supplierVersionNo: 1,
  entryRevision: 1,
  receiptId: 'receipt',
  requestId: 'first',
  createdAt: '2026-12-18',
  isLatest: true,
};
const draft = event('draft', 15, { deliveryStatus: 'pending_notify' });
const round = {
  invitation: { status: 'sent_waiting' },
  versions: [quote],
  events: [receipt, draft, call, first],
} as unknown as WorkbenchRoundNodeDto;

test('按实际时间展开，回件与对应报价合成一行，待发不算发出', () => {
  assert.deepEqual(
    exchanges(round).map((e) => e.title),
    ['我方询价', '厂家报价 v1', '我方电话要求'],
  );
  assert.equal(
    defaultRound([
      round,
      { versions: [], invitation: { status: 'draft' } } as unknown as WorkbenchRoundNodeDto,
    ]),
    round,
  );
});
test('原函、电话和修正函各自关联对应版本。旧范围不会套用修正报价', () => {
  const proposals = [
    {
      status: 'active',
      latestVersionId: 'v3',
      versions: [
        {
          id: 'v1',
          basedOnScopeCorrespondenceId: 'first',
          primaryCorrespondenceId: 'receipt',
          createdAt: '2026-12-16',
        },
        { id: 'v2', basedOnScopeCorrespondenceId: 'first', requestId: 'call', createdAt: '2026-12-17' },
        { id: 'v3', basedOnScopeCorrespondenceId: 'changed', requestId: 'changed', createdAt: '2026-12-18' },
      ],
    },
  ] as unknown as SupplierProposalDto[];
  assert.deepEqual(
    responsesTo('first', proposals).map((r) => r.v.id),
    ['v1'],
  );
  assert.equal(responsesTo('call', proposals)[0].v.id, 'v2');
  const choices = actionChoices(
    [first, receipt, draft, call, event('note', 18, { direction: 'internal_note', channel: 'phone' })],
    proposals,
  );
  assert.deepEqual(
    choices.map((c) => c.action.id),
    ['call', 'first'],
  );
  assert.equal(choices[1].receipt?.id, 'receipt');
  assert.equal(actionChoices([draft, call], proposals).length, 0);
});

test('同一次往来以厂家回复为准，未回才定位我方。选历史发函不会跳到新报价', () => {
  const target = { eventId: 'call' };
  const response = event('answer', 18, {
    direction: 'inbound',
    deliveryStatus: 'received',
    eventType: 'clarification_in',
    requestId: 'call',
  });
  const pending = { ...round, events: [first, receipt, call] };
  assert.deepEqual(exchangeFocus(pending, target), target);
  assert.deepEqual(exchangeFocus(pending, { eventId: 'first' }), { versionId: 'v1' });
  const answered = { ...pending, events: [...pending.events, response] };
  assert.deepEqual(exchangeFocus(answered, target), { eventId: 'answer' });
  assert.deepEqual(exchangeFocus(answered, { eventId: 'answer' }), { eventId: 'answer' });
  const newer = {
    ...answered,
    versions: [
      { ...round.versions[0], isLatest: false },
      { ...round.versions[0], versionId: 'v2', requestId: 'call', receiptId: 'answer' },
    ],
  };
  for (const id of ['answer', 'call'])
    assert.deepEqual(exchangeFocus(newer, { eventId: id }), { versionId: 'v2' });
  for (const id of ['first', 'receipt'])
    assert.deepEqual(exchangeFocus(newer, { eventId: id }), { versionId: 'v1' });
  assert.deepEqual(exchangeFocus(newer), { versionId: 'v2' });
  assert.deepEqual(exchangeFocus(newer, { versionId: 'v1' }), { versionId: 'v1' });
});

test('未报价的首轮在回件后立即切到来件，补件仍归原回复', () => {
  const sent = { ...round, events: [first], versions: [] };
  assert.deepEqual(exchangeFocus(sent), { eventId: 'first' });
  const file = { ...receipt, requestId: 'first' };
  const received = { ...sent, events: [first, file, { ...file, id: 'extra', supplementTo: 'receipt' }] };
  for (const target of [{}, { eventId: 'first' }, { eventId: 'extra' }])
    assert.deepEqual(exchangeFocus(received, target), { eventId: 'receipt' });
});

test('比价打开同厂同事项最新激活回复，未回复的新轮、其他事项和其他厂家不挤占，指定的历史版保留原证据', () => {
  const record = (
    id: string,
    eventKey: string,
    roundNo: number,
    versions: (typeof quote & { proposalId?: string })[],
  ) => ({
    ...round,
    invitation: { id, eventKey, roundNo, status: 'sent_waiting' },
    versions,
  });
  const active = { ...quote, proposalId: 'P2', versionId: 'active', createdAt: '2026-12-20' };
  const tree = [
    {
      projectSupplier: { supplierId: 'A' },
      rounds: [
        record('R1', 'crush', 1, [quote]),
        record('R2', 'crush', 2, [
          { ...quote, versionId: 'v2', proposalId: 'P1' },
          active,
          { ...quote, versionId: 'withdrawn', createdAt: '2026-12-28', isLatest: false },
        ]),
        record('R3', 'crush', 3, []),
        record('R4', 'other', 4, [{ ...quote, versionId: 'other', createdAt: '2026-12-29' }]),
      ],
    },
  ] as unknown as WorkbenchSupplierNodeDto[];
  const col = { supplierId: 'A', invitationId: 'R1', proposalVersionId: 'v1' };
  const current = comparisonFocus(tree, col);
  assert.equal(current?.invitation.id, 'R2');
  assert.equal(current?.versionId, 'active');
  assert.equal(
    comparisonFocus(tree, { ...col, invitationId: 'R2', proposalId: 'P1' })?.versionId,
    'v2',
  );
  assert.equal(comparisonFocus(tree, col, { pinned: true })?.versionId, 'v1');
  assert.equal(comparisonFocus(tree, col, { pinned: true })?.invitation.id, 'R1');
  assert.equal(comparisonFocus(tree, { ...col, supplierId: 'B' }), undefined);
  assert.equal(current?.readOnly, false);
  assert.equal(comparisonFocus(tree, col, { pinned: true })?.readOnly, true);
  const live = { ...col, invitationId: 'R2', proposalVersionId: 'active' };
  assert.equal(comparisonFocus(tree, live, { pinned: true })?.readOnly, false);
  assert.equal(comparisonFocus(tree, live, { original: true })?.readOnly, true);
  assert.equal(comparisonFocus(tree, live, { frozen: true })?.readOnly, true);
});

test('整单发出后清单修订，发函仍保留当时的设备、名称和顺序', () => {
  const snapshot = ['b', 'a', 'c'].map(projectItemId => ({
    projectItemId, itemKind: 'demand', snapshotName: '原名' + projectItemId,
  })) as ScopeItemSnapshotDto[];
  const current = ['c', 'a', 'b', 'd'].map(id => ({
    id, status: id === 'a' ? 'inactive' : 'active', currentRevision: {name: '新名'},
  })) as ProjectItemDto[];
  assert.deepEqual(sentEquipment(snapshot, current).map(i => i.snapshotName), ['原名c', '原名a', '原名b']);
});

test('同一轮分两次回复，按原要求分组，不夹进另一项澄清', () => {
  const a = event('a', 17, { eventType: 'clarification_out', channel: 'phone' });
  const b = event('b', 18, { eventType: 'clarification_out', channel: 'wechat' });
  const answer = (id: string, requestId: string, date: number) =>
    event(id, date, { direction: 'inbound', deliveryStatus: 'received', eventType: 'clarification_in', requestId });
  const groups = exchangeGroups({ ...round, versions: [], events: [
    a, b, answer('a1', 'a', 19), answer('b1', 'b', 20), answer('a2', 'a', 21)
  ] });
  assert.deepEqual(groups.map(g => g.items.map(i => i.record?.id)), [['a','a1','a2'],['b','b1']]);
  assert.deepEqual(groups[0].items.map(i => i.isOurs), [true, false, false]);
});

test('原函新版入口只关联唯一有效的附件回件，排除未收、错函、重复和已录', () => {
  const letter = event('letter', 19, { eventType: 'clarification_out' });
  const response = event('answer', 20, {
    direction: 'inbound', deliveryStatus: 'received', requestId: letter.id, documentIds: ['doc'],
  });
  const find = (...inbound: CorrespondenceDto[]) => {
    const records = [first, letter, ...inbound];
    return revisionReceipt(letter, records, availableRequests(actionChoices(records, []), first, records));
  };
  assert.equal(find(), undefined);
  assert.equal(find({...response, requestId: first.id}), undefined);
  assert.equal(find({...response, documentIds: []}), undefined);
  assert.equal(find({...response, deliveryStatus: 'cancelled'}), undefined);
  assert.equal(find(response, {...response, id:'second'}), undefined);
  assert.equal(find(response)?.id, 'answer');
  assert.equal(revisionReceipt(letter, [response], []), undefined);
});

test('系统撤回/停询类 outbound follow_up 通知不得作为有效我方要求锚点', () => {
  const notices = ['撤回澄清', '停询通知', '撤回本轮询价'].map((summary, i) =>
    event(`notice-${i}`, 18 + i, { eventType: 'follow_up', channel: 'wechat', summary }),
  );
  const realPrompt = event('real-prompt', 22, {
    eventType: 'follow_up',
    channel: 'wechat',
    summary: '微信请厂家重新核对叶轮材质并降价',
  });
  const choices = actionChoices([first, ...notices, realPrompt], []);
  assert.deepEqual(
    choices.map((c) => c.action.id),
    ['real-prompt', 'first'],
  );
});
