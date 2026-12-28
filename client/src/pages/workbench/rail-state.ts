import type {
  InvitationWorkspaceResponse,
  WorkbenchRoundNodeDto,
  WorkbenchVersionLeafDto,
} from '@shared/api.interface';
import {
  exchangeGroups,
  externalVersions,
  isSystemNoticeFollowUp,
  type ExchangeRowItem,
} from './exchange';
import { resolveQuoteContext, type ProcessState } from './useQuoteContext';

function readRecordSummary(
  record: ExchangeRowItem['record'],
  workspace?: InvitationWorkspaceResponse | null,
): string | null {
  if (!record) return null;
  if (typeof record.summary === 'string') return record.summary;
  return workspace?.correspondences?.find((c) => c.id === record.id)?.summary ?? null;
}

function isSystemNoticeRecord(
  record: ExchangeRowItem['record'],
  workspace?: InvitationWorkspaceResponse | null,
): boolean {
  if (!record) return false;
  return isSystemNoticeFollowUp({
    eventType: record.eventType,
    summary: readRecordSummary(record, workspace),
  });
}

export function formatDeltaBadge(pct: number | null) {
  if (!pct || !Number.isFinite(pct)) return null;
  return {
    text: (pct < 0 ? '↓' : '↑') + Math.abs(pct).toFixed(1) + '%',
    tone: 'bg-slate-100 text-slate-700',
  };
}

export function railStatus(
  item: ExchangeRowItem,
  process: ProcessState | undefined,
  hasReply: boolean,
  hasQuote: boolean,
) {
  if (item.version) return item.version.integrityHold ? '待核' : '';
  if (item.record?.eventType === 'supplier_update') return '待录新版';
  if (item.isOurs) {
    if (
      item.record?.supplementTo ||
      item.record?.direction === 'internal_note' ||
      isSystemNoticeRecord(item.record)
    )
      return '';
    if (process === 'pending_verify') return '待核';
    if (process === 'partial_reply' || !hasReply) return '待回';
  } else if (process === 'pending_entry') {
    return hasQuote ? '待录新版' : '待录首报';
  }
  return '';
}

export type ExchangeGroupState = 'effective' | 'history' | 'pending' | 'locked';

export type ExchangeRowTone =
  | 'effective-selected'
  | 'effective-idle'
  | 'effective-ours'
  | 'pending-selected'
  | 'pending-idle'
  | 'history-selected'
  | 'ours-idle'
  | 'history-idle'
  | 'locked-selected'
  | 'locked-ours-idle'
  | 'locked-idle';

export function getExchangeItemKey(item: Pick<ExchangeRowItem, 'version' | 'record'>): string | null {
  return item.version?.versionId ?? item.record?.id ?? null;
}

/** 按同一 eventKey 找出最新实际已发轮次（currentScopeCorrespondenceId 非空），草稿不顶掉前轮，锁定/淘汰轮次不视为激活 */
export function getActiveSentRoundId(
  rounds: readonly WorkbenchRoundNodeDto[],
  eventKey: string,
): string | null {
  let latestSent: WorkbenchRoundNodeDto | null = null;
  for (const rd of rounds) {
    if (rd.invitation.eventKey !== eventKey) continue;
    if (!rd.invitation.currentScopeCorrespondenceId) continue;
    if (
      !latestSent ||
      rd.invitation.roundNo > latestSent.invitation.roundNo ||
      (rd.invitation.roundNo === latestSent.invitation.roundNo &&
        Date.parse(rd.invitation.createdAt) > Date.parse(latestSent.invitation.createdAt))
    ) {
      latestSent = rd;
    }
  }
  if (!latestSent || latestSent.eventStage === 'eliminated' || Boolean(latestSent.locked)) {
    return null;
  }
  return latestSent.invitation.id;
}

/** 计算某轮次中属于「当前轮有效回件」的记录键集合；旧轮、同轮旧版、锁定/淘汰轮均返回空集 */
export function getEffectiveExchangeItemKeys(
  rounds: readonly WorkbenchRoundNodeDto[],
  round: WorkbenchRoundNodeDto,
  isSupplierExcluded: boolean = false,
): Set<string> {
  const effectiveKeys: Set<string> = new Set<string>();
  if (isSupplierExcluded || round.eventStage === 'eliminated' || Boolean(round.locked)) {
    return effectiveKeys;
  }
  const activeRoundId: string | null = getActiveSentRoundId(rounds, round.invitation.eventKey);
  if (activeRoundId !== round.invitation.id) {
    return effectiveKeys;
  }

  if (round.versions.length > 0) {
    const bestByProposal: Map<string, WorkbenchVersionLeafDto> = new Map<
      string,
      WorkbenchVersionLeafDto
    >();
    for (const ver of round.versions) {
      if (!ver.isLatest) continue;
      const prev: WorkbenchVersionLeafDto | undefined = bestByProposal.get(ver.proposalId);
      if (
        !prev ||
        ver.supplierVersionNo > prev.supplierVersionNo ||
        (ver.supplierVersionNo === prev.supplierVersionNo && ver.entryRevision > prev.entryRevision) ||
        (ver.supplierVersionNo === prev.supplierVersionNo &&
          ver.entryRevision === prev.entryRevision &&
          Date.parse(ver.createdAt) > Date.parse(prev.createdAt))
      ) {
        bestByProposal.set(ver.proposalId, ver);
      }
    }
    for (const ver of bestByProposal.values()) {
      effectiveKeys.add(ver.versionId);
    }
    return effectiveKeys;
  }

  return effectiveKeys;
}

export function getExchangeGroupState(params: {
  items: readonly ExchangeRowItem[];
  effectiveKeys: ReadonlySet<string>;
  isActiveSentRound: boolean;
  isLocked: boolean;
  isEliminated: boolean;
  process?: ProcessState;
}): ExchangeGroupState {
  const { items, effectiveKeys, isActiveSentRound, isLocked, isEliminated } = params;
  if (isLocked) return 'locked';
  if (isEliminated || !isActiveSentRound) return 'history';
  if (
    params.process &&
    ['partial_reply', 'pending_verify', 'pending_entry', 'waiting_reply'].includes(params.process)
  )
    return 'pending';
  if (!params.process && items.some((i) => !i.isOurs && !i.version && i.record?.direction === 'inbound'))
    return 'pending';
  if (
    items.some((item: ExchangeRowItem) => {
      const key: string | null = getExchangeItemKey(item);
      return key !== null && effectiveKeys.has(key);
    })
  ) {
    return 'effective';
  }
  if (
    isActiveSentRound &&
    items.length > 0 &&
    items.every((item: ExchangeRowItem) => item.isOurs && !isSystemNoticeRecord(item.record))
  ) {
    return 'pending';
  }
  return 'history';
}

export function getExchangeRowTone(params: {
  isActive: boolean;
  isEffective: boolean;
  isOurs: boolean;
  isLocked: boolean;
  groupState?: ExchangeGroupState;
}): ExchangeRowTone {
  const { isActive, isEffective, isOurs, isLocked, groupState } = params;
  if (isLocked) {
    if (isActive) return 'locked-selected';
    return isOurs ? 'locked-ours-idle' : 'locked-idle';
  }
  if (isActive && (isEffective || groupState === 'effective')) return 'effective-selected';
  if (isEffective) return 'effective-idle';
  if (groupState === 'pending') return isActive ? 'pending-selected' : 'pending-idle';
  if (isActive) return 'history-selected';
  if (isOurs) {
    if (groupState === 'effective') return 'effective-ours';

    return 'ours-idle';
  }
  return 'history-idle';
}

export type RoundVersionRailEntry =
  | {
      kind: 'version';
      key: string;
      date: string;
      version: WorkbenchVersionLeafDto;
      sourceTag: string;
      isEffective: boolean;
      status: string;
    }
  | {
      kind: 'pending';
      key: string;
      eventId: string;
      date: string;
      label: string;
      status: string;
      tone: 'pending' | 'history';
    };

/**
 * 纯版本树左栏条目：
 * - 轮次下直接列出对外报价版本（v1、v2、S2 等），不再将「我方询价」拆为独立行与框套框；
 * - 仅在待回函、澄清待收件/待核或来件待录新版时追加轻状态行；
 * - 无看价权时不暴露主动更新来件细节与版本变更来源。
 */
export function buildRoundRailEntries(params: {
  round: WorkbenchRoundNodeDto;
  effectiveKeys: ReadonlySet<string>;
  isActiveSentRound: boolean;
  showPrice: boolean;
  workspace?: InvitationWorkspaceResponse | null;
  selectedEventId?: string;
}): RoundVersionRailEntry[] {
  const { round, effectiveKeys, isActiveSentRound, showPrice, workspace, selectedEventId } = params;
  const corrs = round.events ?? [];
  const activeRecords = corrs.filter(
    (c) => c.deliveryStatus === 'notified' || c.deliveryStatus === 'received',
  );
  const byId = new Map(activeRecords.map((c) => [c.id, c]));

  const versions = externalVersions(round.versions)
    .filter((v) => !corrs.some((c) => c.id === v.receiptId && c.deliveryStatus === 'cancelled'))
    .map((v) => {
      const record = v.receiptId ? byId.get(v.receiptId) : undefined;
      const inbound = record?.direction === 'inbound' ? record : undefined;
      const date = inbound?.occurredAt ?? inbound?.createdAt ?? v.quoteDate ?? v.createdAt;
      const isVoluntary =
        inbound?.eventType === 'supplier_update' || v.triggerType === 'supplier_voluntary_revision';
      const sourceTag = !showPrice
        ? ''
        : isVoluntary
          ? '更新'
          : v.triggerType === 'clarification_revision'
            ? '澄清'
            : v.triggerType === 'post_append_rebid'
              ? '修正'
              : '';
      return {
        kind: 'version' as const,
        key: v.versionId,
        date,
        version: v,
        sourceTag,
        isEffective: effectiveKeys.has(v.versionId),
        status: v.integrityHold ? '待核' : '',
        sortCreated: inbound?.createdAt ?? v.createdAt,
      };
    })
    .sort(
      (a, b) =>
        Date.parse(a.date) - Date.parse(b.date) ||
        Date.parse(a.sortCreated) - Date.parse(b.sortCreated) ||
        a.version.supplierVersionNo - b.version.supplierVersionNo ||
        a.version.entryRevision - b.version.entryRevision,
    );

  const hasVersions = versions.length > 0;
  const pending: RoundVersionRailEntry[] = [];
  const groups = exchangeGroups(round);

  for (const group of groups) {
    if (group.items.some((item) => Boolean(item.version))) continue;
    const outbound = group.items.find(
      (item) => item.isOurs && !item.record?.supplementTo && item.record?.direction !== 'internal_note',
    );
    const latestInbound = [...group.items].reverse().find((item) => !item.isOurs);
    const hasReply = Boolean(latestInbound);
    const primary = latestInbound ?? outbound ?? group.items[0];
    const primaryId = primary?.record?.id;
    if (!primary || !primaryId) continue;

    const isGroupSelected = Boolean(
      selectedEventId && group.items.some((item) => item.record?.id === selectedEventId),
    );
    const episode =
      workspace && group.items.some((item) => item.record?.id === primaryId)
        ? resolveQuoteContext({ kind: 'live', ...workspace, selectedEventId: primaryId })
        : null;
    const process = episode && !episode.unavailable ? episode.processState : undefined;

    // 1. 厂家主动更新待录新版
    if (latestInbound?.record?.eventType === 'supplier_update') {
      if (!showPrice) continue;
      pending.push({
        kind: 'pending',
        key: latestInbound.record.id,
        eventId: latestInbound.record.id,
        date: latestInbound.date,
        label: '厂家更新',
        status: hasVersions ? '待录新版' : '待录首报',
        tone: 'pending',
      });
      continue;
    }

    // 2. 澄清（未回 / 待录新版 / 待核实；已口头闭环仅在显式选中时展示）
    const isClarification =
      outbound?.record?.eventType === 'clarification_out' ||
      (outbound?.record?.eventType === 'follow_up' &&
        outbound?.record?.direction === 'outbound' &&
        !isSystemNoticeRecord(outbound.record, workspace));
    if (isClarification && outbound?.record) {
      if (!hasReply) {
        if (!isActiveSentRound && !isGroupSelected) continue;
        pending.push({
          kind: 'pending',
          key: outbound.record.id,
          eventId: outbound.record.id,
          date: outbound.date,
          label: '澄清',
          status: '待收件',
          tone: 'pending',
        });
      } else if (latestInbound?.record) {
        if (process === 'oral_closed' && !isGroupSelected) continue;
        if (!process && round.openClarificationCount === 0 && !isGroupSelected) continue;
        const status =
          process === 'pending_entry'
            ? hasVersions
              ? '待录新版'
              : '待录首报'
            : process === 'pending_verify' || process === 'partial_reply'
              ? '待核'
              : process === 'oral_closed'
                ? ''
                : '待核';
        pending.push({
          kind: 'pending',
          key: latestInbound.record.id,
          eventId: latestInbound.record.id,
          date: latestInbound.date,
          label: '澄清回复',
          status,
          tone: status ? 'pending' : 'history',
        });
      }
      continue;
    }

    // 3. 范围修正未形成新版（系统随澄清自动同步的后台范围快照不单独在左栏展示重复待回）
    if (outbound?.record?.eventType === 'scope_change') {
      const scopeSummary = readRecordSummary(outbound.record, workspace) ?? '';
      if (!hasReply && scopeSummary.includes('同步至当前激活设备清单 V')) continue;
      if (!isActiveSentRound && !hasReply && !isGroupSelected) continue;
      pending.push({
        kind: 'pending',
        key: primaryId,
        eventId: primaryId,
        date: primary.date,
        label: hasReply ? '修正来件' : '范围修正',
        status: hasReply ? (hasVersions ? '待录新版' : '待录首报') : '待回',
        tone: 'pending',
      });
      continue;
    }

    // 4. 初始询价（仅在尚无任何正式报价版本时展示一条待回/待录状态行）
    if (outbound?.record?.eventType === 'initial_rfq') {
      if (hasVersions) continue;
      if (hasReply && latestInbound?.record) {
        pending.push({
          kind: 'pending',
          key: latestInbound.record.id,
          eventId: latestInbound.record.id,
          date: latestInbound.date,
          label: round.hasDraft ? '报价草稿' : '厂家来件',
          status: round.hasDraft ? '待发布' : '待录首报',
          tone: 'pending',
        });
      } else if (round.hasDraft) {
        pending.push({
          kind: 'pending',
          key: outbound.record.id,
          eventId: outbound.record.id,
          date: outbound.date,
          label: '报价草稿',
          status: '待发布',
          tone: 'pending',
        });
      } else {
        pending.push({
          kind: 'pending',
          key: outbound.record.id,
          eventId: outbound.record.id,
          date: outbound.date,
          label: '已发询价',
          status: '待回函',
          tone: 'pending',
        });
      }
      continue;
    }

    // 5. 其他未归属入版的独立来件
    if (latestInbound?.record) {
      pending.push({
        kind: 'pending',
        key: latestInbound.record.id,
        eventId: latestInbound.record.id,
        date: latestInbound.date,
        label: round.hasDraft && !hasVersions ? '报价草稿' : '厂家来件',
        status: round.hasDraft && !hasVersions ? '待发布' : hasVersions ? '待录新版' : '待录首报',
        tone: 'pending',
      });
    }
  }

  return [
    ...versions.map(({ sortCreated: _sortCreated, ...entry }) => entry),
    ...pending,
  ];
}
