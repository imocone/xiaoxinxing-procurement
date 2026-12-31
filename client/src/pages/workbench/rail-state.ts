import type {
  InvitationWorkspaceResponse,
  WorkbenchRoundNodeDto,
  WorkbenchSupplierNodeDto,
  WorkbenchVersionLeafDto,
} from '@shared/api.interface';
import {
  defaultRound,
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

/** 按同一 eventKey 找出最新实际已发轮次（currentScopeCorrespondenceId 非空），草稿不顶掉前轮，淘汰轮次不视为激活 */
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
  if (!latestSent || latestSent.eventStage === 'eliminated') {
    return null;
  }
  return latestSent.invitation.id;
}

/** 计算某轮次中属于「当前轮有效回件」的记录键集合；旧轮、同轮旧版、淘汰轮均返回空集 */
export function getEffectiveExchangeItemKeys(
  rounds: readonly WorkbenchRoundNodeDto[],
  round: WorkbenchRoundNodeDto,
  isSupplierExcluded: boolean = false,
): Set<string> {
  const effectiveKeys: Set<string> = new Set<string>();
  if (isSupplierExcluded || round.eventStage === 'eliminated') {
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
  const supplementedReceiptIds = new Set(
    round.versions.flatMap((v) => v.supplementReceiptIds ?? []),
  );
  const pending: RoundVersionRailEntry[] = [];
  const groups = exchangeGroups(round);

  for (const group of groups) {
    if (group.items.some((item) => Boolean(item.version))) continue;
    const outbound = group.items.find(
      (item) => item.isOurs && !item.record?.supplementTo && item.record?.direction !== 'internal_note',
    );
    const latestInbound = [...group.items].reverse().find((item) => !item.isOurs);
    if (latestInbound?.record && supplementedReceiptIds.has(latestInbound.record.id)) continue;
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
      if (outbound.record.historical) {
        if (!isGroupSelected) continue;
        pending.push({
          kind: 'pending',
          key: primaryId,
          eventId: primaryId,
          date: primary.date,
          label: hasReply ? '历史澄清回复' : '历史澄清',
          status: '',
          tone: 'history',
        });
        continue;
      }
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

export type SupplierCardStatusTone =
  | 'danger'
  | 'action'
  | 'waiting'
  | 'pending_review'
  | 'locked'
  | 'ready'
  | 'muted';

export interface SupplierCardStatus {
  /** 左栏卡片第二行展示的唯一当前询价状态短文案 */
  label: string;
  /** 语义色档（严格守住全站风险优先中性灰度规范） */
  tone: SupplierCardStatusTone;
  /** 悬停详细说明 */
  title: string;
  /** 点击状态是否优先打开待办/澄清面板 */
  opensTasks?: boolean;
}

/**
 * 推导左侧供应商卡片的唯一当前询价状态（供折叠态一眼识别卡在谁手里）。
 * 直接复用 `buildRoundRailEntries` 与活跃轮判定，确保卡片摘要与展开后的二级树状态同源、不自相矛盾，
 * 且不依赖当前选中 `workspace`，避免切换选中时文案跳变。
 */
export function deriveSupplierCardStatus(params: {
  node: WorkbenchSupplierNodeDto;
  isGreyed: boolean;
  showPrice: boolean;
  canWrite: boolean;
  primaryNote?: string;
}): SupplierCardStatus {
  const { node, isGreyed, showPrice, primaryNote = '' } = params;
  if (isGreyed || node.projectSupplier.participationStatus === 'excluded' || node.allEventsEliminated) {
    return {
      label: '已淘汰',
      tone: 'muted',
      title: '该供应商已淘汰，保留历史档案',
    };
  }

  // 按每个未淘汰的 eventKey 收集当前最新活跃轮次（已发优先，尚无已发轮则取最新草稿轮）
  const activeRounds: WorkbenchRoundNodeDto[] = [];
  const eligibleRounds = node.rounds.filter((r) => r.eventStage !== 'eliminated');
  const eventKeys = Array.from(new Set(eligibleRounds.map((r) => r.invitation.eventKey)));
  for (const ek of eventKeys) {
    const activeSentId = getActiveSentRoundId(node.rounds, ek);
    const activeSent = activeSentId
      ? eligibleRounds.find((r) => r.invitation.id === activeSentId)
      : undefined;
    if (activeSent) {
      activeRounds.push(activeSent);
    } else {
      const latestDraft = eligibleRounds
        .filter((r) => r.invitation.eventKey === ek)
        .sort(
          (a, b) =>
            b.invitation.roundNo - a.invitation.roundNo ||
            Date.parse(b.invitation.createdAt) - Date.parse(a.invitation.createdAt),
        )[0];
      if (latestDraft) activeRounds.push(latestDraft);
    }
  }
  if (activeRounds.length === 0) {
    const fallback = defaultRound(node.rounds);
    if (fallback) activeRounds.push(fallback);
  }

  const allVersions = node.rounds.flatMap((r) => r.versions);
  const hasAnyVersion = allVersions.length > 0;
  const listChangePending = node.listChangeImpactCount ?? 0;
  const listChangeSent = node.listChangeSentCount ?? 0;
  const openTodos = node.openClarificationCount ?? 0;

  // 聚合各活跃轮的未闭环过程条目
  const pendingEntries: Array<Extract<RoundVersionRailEntry, { kind: 'pending' }>> = [];
  for (const rd of activeRounds) {
    const isActiveSentRound =
      Boolean(rd.invitation.currentScopeCorrespondenceId) &&
      getActiveSentRoundId(node.rounds, rd.invitation.eventKey) === rd.invitation.id;
    const effectiveKeys = getEffectiveExchangeItemKeys(node.rounds, rd, false);
    const entries = buildRoundRailEntries({
      round: rd,
      effectiveKeys,
      isActiveSentRound,
      showPrice,
    });
    for (const e of entries) {
      if (e.kind === 'pending' && e.tone === 'pending') {
        pendingEntries.push(e);
      }
    }
  }

  const hasQuoteDraft = showPrice && activeRounds.some((r) => r.hasDraft);
  const hasPendingNewVersion =
    pendingEntries.some((e) => e.status === '待录新版') ||
    (hasAnyVersion && pendingEntries.some((e) => e.status === '待录首报'));
  const hasPendingFirstEntry =
    !hasAnyVersion &&
    (pendingEntries.some((e) => e.status === '待录首报') || node.totalDocCount > 0);
  const hasPendingVerify = pendingEntries.some((e) => e.status === '待核');
  const hasClarWaiting = pendingEntries.some((e) => e.label === '澄清' && e.status === '待收件');
  const hasScopeWaiting = pendingEntries.some((e) => e.label === '范围修正' && e.status === '待回');
  const hasRfqWaiting =
    pendingEntries.some((e) => e.label === '已发询价' && e.status === '待回函') ||
    activeRounds.some(
      (r) =>
        !r.hasNextRound &&
        r.invitation.status === 'sent_waiting' &&
        r.versions.length === 0 &&
        r.docCount === 0,
    );
  const hasPendingScopeDraft = activeRounds.some(
    (r) => Boolean(r.invitation.currentScopeCorrespondenceId) && r.invitation.pendingDraftCount > 0,
  );
  const hasOnlyDraftInv =
    activeRounds.length > 0 &&
    activeRounds.every(
      (r) => !r.invitation.currentScopeCorrespondenceId && r.invitation.status === 'draft',
    );
  const allClosedOrDeclined =
    activeRounds.length > 0 &&
    activeRounds.every(
      (r) => r.invitation.status === 'declined' || r.invitation.status === 'closed',
    );
  const isLocked = activeRounds.length > 0 && activeRounds.every((r) => Boolean(r.locked));
  const isIntercepted = showPrice && !hasAnyVersion && /拦截/.test(primaryNote);

  // 1. 最高优：卡在我方的硬阻断 / 必办项（统一 3~4 字短标，保证第一行在窄栏不切厂名）
  if (node.latestIntegrityHold) {
    return {
      label: '原表待核',
      tone: 'danger',
      title: node.latestIntegrityHold,
    };
  }
  if (listChangePending > 0) {
    return {
      label: '清单有改',
      tone: 'action',
      title: `设备清单已更新，该厂家有 ${listChangePending} 项待核对变化（认可原报或发重报），点击查看`,
      opensTasks: true,
    };
  }
  if (hasQuoteDraft) {
    return {
      label: '草稿待发',
      tone: 'action',
      title: '有暂存报价草稿，待核对并发布正式版',
    };
  }
  if (hasPendingNewVersion) {
    return {
      label: '新件待录',
      tone: 'action',
      title: '厂家已提交新来件或更新报价，待录入新版本',
    };
  }
  if (hasPendingFirstEntry) {
    const cnt = node.totalDocCount;
    return {
      label: '来件待录',
      tone: 'action',
      title:
        cnt > 0
          ? `已收到 ${cnt} 份原件，尚未录入首版报价`
          : '已收到厂家来件，待录入首版报价',
    };
  }
  if (hasPendingVerify) {
    return {
      label: '已回待核',
      tone: 'action',
      title: '厂家已回复澄清，待我方核实并闭环',
      opensTasks: true,
    };
  }
  if (hasPendingScopeDraft) {
    return {
      label: '变更待发',
      tone: 'action',
      title: '有已草拟的范围变更或追加草稿尚未告知厂家',
    };
  }
  if (isIntercepted) {
    return {
      label: '已拦截',
      tone: 'action',
      title: primaryNote,
    };
  }

  // 2. 次优：已发出正式要求，正在等厂家回函
  if (listChangeSent > 0) {
    return {
      label: '重报待回',
      tone: 'waiting',
      title: hasClarWaiting
        ? `已发 ${listChangeSent} 项清单变更重报与澄清函，等待厂家回函`
        : `已向厂家发出 ${listChangeSent} 项清单变更重报要求，等待厂家回函`,
    };
  }
  if (hasClarWaiting) {
    return {
      label: '待回函',
      tone: 'waiting',
      title: '已发出澄清要求，等待厂家回函',
    };
  }
  if (hasScopeWaiting) {
    return {
      label: '待回函',
      tone: 'waiting',
      title: '已发出范围修正函，等待厂家回函重报',
    };
  }
  if (hasRfqWaiting) {
    return {
      label: '待回函',
      tone: 'waiting',
      title: '已发询价函，等待厂家首次回函报价',
    };
  }

  // 3. 已闭环 / 常规待办推进态
  if (allClosedOrDeclined) {
    const declined = activeRounds.every((r) => r.invitation.status === 'declined');
    return {
      label: declined ? '未参与' : '已结束',
      tone: 'muted',
      title: declined ? '厂家未参与本次询价' : '本次询价已结束',
    };
  }
  if (hasOnlyDraftInv) {
    return {
      label: '待发询',
      tone: 'muted',
      title: '询价草稿已建，尚未向厂家发出',
    };
  }
  if (isLocked && openTodos === 0) {
    return {
      label: '已选定',
      tone: 'locked',
      title: '已完成采购定标锁定',
    };
  }
  if (openTodos > 0) {
    return {
      label: isLocked ? '已选定' : '待澄清',
      tone: isLocked ? 'locked' : 'pending_review',
      title: isLocked
        ? `已完成定标锁定，当前仍有 ${openTodos} 项待办跟进中`
        : `当前有 ${openTodos} 项未完待办尚未发函或闭环，点击查看`,
      opensTasks: true,
    };
  }
  if (hasAnyVersion) {
    return {
      label: '已核清',
      tone: 'ready',
      title: '报价已核清，无未完待办，可进入比价定标',
    };
  }
  return {
    label: '暂无报价',
    tone: 'muted',
    title: '尚无报价记录',
  };
}
