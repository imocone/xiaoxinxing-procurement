import { formatProposalVersion } from '@shared/version-format';
import type {
  ProjectItemDto,
  ScopeItemSnapshotDto,
  CorrespondenceDto,
  ExchangeIndex,
  WorkbenchVersionLeafDto,
  SupplierProposalDto,
  WorkbenchRoundNodeDto,
  WorkbenchSupplierNodeDto,
} from '@shared/api.interface';

import { sentBranches } from './equipment-tree';

// Order by the equipment list, but always display the original sent revision.
export function sentEquipment(
  snapshot: readonly ScopeItemSnapshotDto[],
  items: readonly ProjectItemDto[],
) {
  const order = new Map(items.map((item, index) => [item.id, index]));
  const ordered = snapshot
    .filter((item) => item.itemKind === 'demand')
    .sort((a, b) => (order.get(a.projectItemId) ?? Infinity) - (order.get(b.projectItemId) ?? Infinity));
  return sentBranches(ordered, items).map((entry) => entry.row);
}

export function isHistoricalRound(tree: WorkbenchSupplierNodeDto[], round: WorkbenchRoundNodeDto) {
  const current = round.invitation;
  const supplier = tree.find((s) => s.projectSupplier.supplierId === current.supplierId);
  return round.eventStage === 'eliminated' || supplier?.projectSupplier.participationStatus === 'excluded' ||
    supplier?.rounds.some(({ invitation }) =>
      invitation.eventKey === current.eventKey && invitation.roundNo > current.roundNo &&
      !!invitation.currentScopeCorrespondenceId,
    );
}

export function latestActive(round: WorkbenchRoundNodeDto) {
  return round.versions
    .filter((v) => v.isLatest)
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0];
}
export function defaultRound(rounds: WorkbenchRoundNodeDto[]) {
  const recent = [...rounds].reverse();
  const eligible = recent.filter((r) => r.eventStage !== 'eliminated');
  // Sort different events by their last actual response, independent of the event key.
  const latestPerEvent = new Map<string, WorkbenchRoundNodeDto>();
  for (const r of eligible) {
    if (!latestActive(r)) continue;
    const current = latestPerEvent.get(r.invitation.eventKey);
    if (!current || r.invitation.roundNo > current.invitation.roundNo)
      latestPerEvent.set(r.invitation.eventKey, r);
  }
  return (
    [...latestPerEvent.values()].sort(
      (a, b) => Date.parse(latestActive(b)!.createdAt) - Date.parse(latestActive(a)!.createdAt),
    )[0] ??
    eligible.find((r) => r.invitation.status !== 'draft') ??
    eligible[0] ??
    recent[0]
  );
}

// Same selection as the rail, restricted to the inquiry behind the clicked column.
// File links and explicitly selected versions must keep their original evidence.
export function comparisonFocus(
  tree: WorkbenchSupplierNodeDto[],
  column: { supplierId: string; invitationId: string; proposalVersionId: string; proposalId?: string },
  { pinned, original, frozen }: { pinned?: boolean; original?: boolean; frozen?: boolean } = {},
) {
  const supplier = tree.find((node) => node.projectSupplier.supplierId === column.supplierId);
  const origin = supplier?.rounds.find((r) => r.invitation.id === column.invitationId);
  if (!supplier || !origin) return;
  const round = defaultRound(
    supplier.rounds.filter((r) => r.invitation.eventKey === origin.invitation.eventKey),
  );
  const active =
    round &&
    (column.proposalId
      ? round.versions.find((v) => v.isLatest && v.proposalId === column.proposalId)
      : latestActive(round));
  if (pinned || original || frozen) {
    const exact = origin.versions.find((v) => v.versionId === column.proposalVersionId);
    if (column.proposalId && exact && exact.proposalId !== column.proposalId) {
      return {
        invitation: origin.invitation,
        versionId: null,
        readOnly: true,
        error: '该版本不属于所选方案，请重新选择。',
      };
    }
    return {
      invitation: origin.invitation,
      versionId: column.proposalVersionId,
      readOnly: Boolean(
        original ||
          frozen ||
          round !== origin ||
          origin.eventStage === 'eliminated' ||
          active?.versionId !== column.proposalVersionId,
      ),
    };
  }
  if (column.proposalId && !active) {
    return {
      invitation: origin.invitation,
      versionId: null,
      readOnly: true,
      error: '该方案在当前轮次已失效，请返回比价表重新选择方案。',
    };
  }
  if (!round || !active || round.eventStage === 'eliminated') return;
  return { invitation: round.invitation, versionId: active.versionId, readOnly: false };
}

export const isLetter = (c: CorrespondenceDto) =>
  c.deliveryStatus === 'notified' &&
  c.direction === 'outbound' &&
  (c.eventType === 'initial_rfq' || c.eventType === 'scope_change');

export const SYSTEM_NOTICE_SUMMARIES: readonly string[] = [
  '撤回澄清',
  '停询通知',
  '撤回本轮询价',
];

export function isSystemNoticeFollowUp(
  c?: { eventType?: string | null; summary?: string | null } | null,
): boolean {
  return Boolean(
    c &&
      c.eventType === 'follow_up' &&
      typeof c.summary === 'string' &&
      SYSTEM_NOTICE_SUMMARIES.includes(c.summary.trim()),
  );
}

export function eventTitle(c: ExchangeIndex) {
  if (c.supplementTo) {
    if (c.direction === 'internal_note') return '附件更正';
    if (c.direction === 'outbound') return '澄清补证';
    return '厂家补件';
  }
  if (c.direction === 'internal_note') return c.requestId ? '澄清补证' : '内部记录';
  if (c.eventType === 'clarification_out') {
    if (c.channel === 'phone') return '电话澄清';
    if (c.channel === 'wechat') return '微信澄清';
    if (c.channel === 'letter') return '书面澄清函';
    return '我方要求澄清';
  }
  if (c.eventType === 'supplier_update') return '厂家主动更新';
  if (c.channel === 'phone') return c.direction === 'inbound' ? '厂家电话回复' : '我方电话要求';
  return {
    initial_rfq: '我方询价函',
    scope_change: '我方修正函',
    clarification_out: '我方要求澄清',
    clarification_in: '厂家澄清回复',
    inbound_files: '厂家来件',
    follow_up: c.direction === 'inbound' ? '厂家回复' : '我方跟进',
  }[c.eventType];
}

function rowTitle(record: ExchangeIndex) {
  if (record.supplementTo || record.direction === 'internal_note') return eventTitle(record);
  switch (record.eventType) {
    case 'initial_rfq': return '我方询价';
    case 'scope_change': return '我方修正';
    case 'clarification_out': return '我方澄清';
    case 'supplier_update': return '厂家来件';
    case 'clarification_in': return '厂家回复';
    default: return eventTitle(record);
  }
}

export function externalVersions(versions: readonly WorkbenchVersionLeafDto[]) {
  const byNumber = new Map<string, WorkbenchVersionLeafDto>();
  for (const v of versions) {
    const key = v.proposalId + ':' + v.supplierVersionNo;
    const prev = byNumber.get(key);
    if (!prev || prev.entryRevision < v.entryRevision) byNumber.set(key, v);
  }
  return [...byNumber.values()];
}

export function exchanges(round: WorkbenchRoundNodeDto) {
  const corrs = round.events ?? [];
  const records = corrs.filter(
    (c) => c.deliveryStatus === 'notified' || c.deliveryStatus === 'received',
  );
  const events: {
    record?: ExchangeIndex;
    version?: WorkbenchVersionLeafDto;
    title: string;
    date: string;
  }[] = [];
  const used = new Set<string>();
  const multi = new Set(round.versions.map((v) => v.proposalId)).size > 1;
  for (const v of externalVersions(round.versions)) {
    if (corrs.some((c) => c.id === v.receiptId && c.deliveryStatus === 'cancelled')) continue;
    const record = records.find((c) => c.id === v.receiptId && c.direction === 'inbound');
    if (record) used.add(record.id);
    const voluntary =
      record?.eventType === 'supplier_update' || v.triggerType === 'supplier_voluntary_revision';
    events.push({
      record,
      version: v,
      date: record?.occurredAt ?? record?.createdAt ?? v.createdAt,
      title: (voluntary ? '厂家更新 ' : '厂家报价 ') + formatProposalVersion(v, multi),
    });
  }
  for (const record of records) {
    if (record.direction === 'inbound' && record.supplementTo) continue;
    if (!used.has(record.id))
      events.push({ record, title: rowTitle(record), date: record.occurredAt ?? record.createdAt });
  }
  return events.sort(
    (a, b) =>
      Date.parse(a.date) - Date.parse(b.date) ||
      Date.parse(a.record?.createdAt ?? a.date) - Date.parse(b.record?.createdAt ?? b.date) ||
      (a.version?.supplierVersionNo ?? 0) - (b.version?.supplierVersionNo ?? 0) ||
      (a.version?.entryRevision ?? 0) - (b.version?.entryRevision ?? 0),
  );
}

export type ExchangeRowItem = ReturnType<typeof exchanges>[number] & { isOurs: boolean };

/** 将同一次我方要求及其厂家回件/报价/补证归为一组，保持时间顺序 */
export function exchangeGroups(
  round: WorkbenchRoundNodeDto,
): Array<{ key: string; items: ExchangeRowItem[] }> {
  const flat = exchanges(round);
  const groups: Array<{ key: string; items: ExchangeRowItem[] }> = [];
  const byKey = new Map<string, { key: string; items: ExchangeRowItem[] }>();
  for (const item of flat) {
    const isOurs = !item.version && item.record?.direction !== 'inbound';
    const key = item.version
      ? (item.version.requestId ??
        item.record?.requestId ??
        item.record?.supplementTo ??
        item.record?.id ??
        item.version.versionId)
      : (item.record?.requestId ?? item.record?.supplementTo ?? item.record?.id ?? item.date);
    let group = byKey.get(key);
    if (!group) {
      group = { key, items: [] };
      byKey.set(key, group);
      groups.push(group);
    }
    group.items.push({ ...item, isOurs });
  }
  return groups;
}

type ExchangeTarget = { versionId?: string | null; eventId?: string };

// The row clicked and the selected row can differ. A scope may serve several
// versions, so only the request for this response (or its receipt) identifies it.
export function exchangeFocus(
  round: WorkbenchRoundNodeDto,
  target: ExchangeTarget = {},
): ExchangeTarget {
  const events = (round.events ?? []).filter((e) => e.deliveryStatus !== 'cancelled');
  if (target.versionId) return { versionId: target.versionId };
  let event = events.find((e) => e.id === target.eventId);
  if (!event && target.eventId) return { eventId: target.eventId };
  if (!event) {
    const active = latestActive(round);
    if (active) return { versionId: active.versionId };
    event = exchanges(round)
      .reverse()
      .find((e) => e.record && !e.record.supplementTo && e.record.direction !== 'internal_note')?.record;
  }
  if (!event) return {};
  const inbound = event.direction === 'inbound';
  const requestId = inbound ? event.requestId : (event.supplementTo ?? event.requestId ?? event.id);
  const receipt = inbound ? event : newestReply(events, requestId);
  const receiptId = receipt?.supplementTo ?? receipt?.id;
  const versions = externalVersions(
    round.versions.filter((v) =>
      receiptId ? v.receiptId === receiptId : requestId && v.requestId === requestId,
    ),
  );
  // Multiple schemes may share a bilateral receipt. Let the reader pick the scheme.
  if (new Set(versions.map((v) => v.proposalId)).size > 1) return { eventId: receiptId ?? event.id };
  const version = versions.sort((a, b) => b.supplierVersionNo - a.supplierVersionNo)[0];
  if (version) return { versionId: version.versionId };
  return { eventId: receiptId ?? event.id };
}

// 保留原点击行。请求定位到同一回件后，仍能区分用户要看哪一方。
export function treeFocus(round: WorkbenchRoundNodeDto, target: ExchangeTarget) {
  const resolved = exchangeFocus(round, target);
  const event = round.events?.find((e) => e.id === (target.eventId ?? resolved.eventId));
  const ours = event && event.direction !== 'inbound' && !target.versionId;
  const version = round.versions.find((v) => v.versionId === resolved.versionId);
  const row = version && externalVersions(round.versions).find((v) =>
    v.proposalId === version.proposalId && v.supplierVersionNo === version.supplierVersionNo);
  const initialSubView: 'ours' | 'quote' = ours ? 'ours' : 'quote';
  return {
    ...resolved,
    rowKey: ours ? event.id : row?.versionId ?? resolved.eventId,
    initialSubView,
  };
}

export function newestReply<T extends ExchangeIndex>(records: readonly T[], requestId?: string | null) {
  if (!requestId) return undefined;
  return records
    .filter(
      (c) =>
        c.requestId === requestId &&
        c.direction === 'inbound' &&
        c.deliveryStatus === 'received' &&
        !c.supplementTo,
    )
    .sort(
      (a, b) =>
        Date.parse(b.occurredAt ?? b.createdAt) - Date.parse(a.occurredAt ?? a.createdAt) ||
        Date.parse(b.createdAt) - Date.parse(a.createdAt),
    )[0];
}

export function responsesTo(id: string, proposals: SupplierProposalDto[]) {
  return proposals
    .flatMap((p) =>
      p.versions
        .filter(
          (v) =>
            (v.requestId ??
              (v.triggerType === 'supplier_voluntary_revision'
                ? null
                : v.basedOnScopeCorrespondenceId)) === id,
        )
        .map((v) => ({ v, active: p.status === 'active' && v.id === p.latestVersionId })),
    )
    .sort(
      (a, b) =>
        Number(b.active) - Number(a.active) || Date.parse(b.v.createdAt) - Date.parse(a.v.createdAt),
    );
}

export function actionChoices(records: CorrespondenceDto[], proposals: SupplierProposalDto[]) {
  const versions = proposals.flatMap((p) => p.versions);
  const byId = new Map(records.map((c) => [c.id, c]));
  const time = (c: CorrespondenceDto) => Date.parse(c.occurredAt ?? c.createdAt);
  const sent = records.filter(isLetter);
  return records
    .filter(
      (c) =>
        c.direction === 'outbound' &&
        c.deliveryStatus === 'notified' &&
        (isLetter(c) ||
          c.eventType === 'clarification_out' ||
          (c.eventType === 'follow_up' && !isSystemNoticeFollowUp(c))) &&
        sent.some((s) => time(s) <= time(c)),
    )
    .sort((a, b) => time(b) - time(a))
    .map((action) => {
      const used = versions.filter(
        (v) =>
          (v.requestId ??
            (v.triggerType === 'supplier_voluntary_revision'
              ? null
              : v.basedOnScopeCorrespondenceId)) === action.id,
      );
      const primary = used.find((v) => v.primaryCorrespondenceId)?.primaryCorrespondenceId;
      const receipt = newestReply(records, action.id) ?? (primary ? byId.get(primary) : undefined);
      return { action, receipt, used };
    });
}

export function availableRequests(
  choices: ReturnType<typeof actionChoices>,
  scope: CorrespondenceDto | undefined,
  records: CorrespondenceDto[],
  proposal?: SupplierProposalDto | null,
) {
  if (!scope) return [];
  const prior = proposal?.versions.find((v) => v.id === proposal.latestVersionId);
  const receipt = records.find((c) => c.id === prior?.primaryCorrespondenceId);
  const since = Date.parse(scope.occurredAt ?? scope.createdAt);
  const last = prior ? Date.parse(receipt?.occurredAt ?? receipt?.createdAt ?? prior.createdAt) : 0;
  return choices.filter(({ action, receipt: reply, used }) => {
    const sent = Date.parse(action.occurredAt ?? action.createdAt);
    if (sent < since || (isLetter(action) && action.id !== scope.id)) return false;
    if (action.eventType !== 'clarification_out' && used.some((v) => v.proposalId === proposal?.id))
      return false;
    if (!reply) return true;
    const replyTime = Date.parse(reply.occurredAt ?? reply.createdAt);
    return (
      replyTime >= sent &&
      replyTime >= last &&
      !used.some((v) => v.proposalId === proposal?.id && v.primaryCorrespondenceId === reply.id)
    );
  });
}

/** Only hand off a single, filed response to this letter. Ambiguous replies need manual review. */
export function revisionReceipt(
  request: CorrespondenceDto | undefined,
  records: CorrespondenceDto[],
  available: ReturnType<typeof actionChoices>,
) {
  if (request?.eventType !== 'clarification_out' || request.deliveryStatus !== 'notified') return;
  const matches = records.filter(
    (c) =>
      c.direction === 'inbound' &&
      c.deliveryStatus === 'received' &&
      !c.supplementTo &&
      c.requestId === request.id,
  );
  if (matches.length !== 1 || !matches[0].documentIds?.length) return;
  if (available.some((c) => c.action.id === request.id && c.receipt?.id === matches[0].id))
    return matches[0];
}
