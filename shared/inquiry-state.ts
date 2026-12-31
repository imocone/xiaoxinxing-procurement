/**
 * 唯一询价状态与资料/待办就绪真源（供首页总览、跟进列表、MCP 工具、比价与工作台共用）。
 *
 * 两层客观就绪明确解耦：
 * 1. docsReady       — 本轮有效报价存在、原表无挂起、报价单与技术协议齐全（系统自动推导）
 * 2. noOpenBlockers  — docsReady 且无未关闭的阻断待办/技术偏差（系统自动推导；可顺畅进入比价定标）
 */

import type { InvitationStatus } from './contracts/enums';

export type InquiryWaitingOn = 'supplier' | 'internal_procurement' | 'none';

export interface TechReadinessState {
  docsReady: boolean;
  noOpenBlockers: boolean;
  techReadinessLabel: string;
}

export interface UnifiedInquiryStateInput {
  isEliminated?: boolean;
  isLocked?: boolean;
  listChanges?: { pending?: number; sent?: number };
  isSupersededRound?: boolean;
  status: InvitationStatus;
  hasIssuedScope: boolean;
  pendingScopeDraftCount: number;
  hasQuoteDraft?: boolean;
  hasStructuredQuoteForCurrentScope: boolean;
  hasAnyHistoricalQuote?: boolean;
  hasInboundAttachments?: boolean;
  isOverdue?: boolean;
  dueDate?: string | null;
  originalStatus?: 'verified' | 'held';
  missingDocs: string[];
  openClarificationCount: number;
  openBlockingCount?: number;
  openSupplierClarificationCount?: number;
  openInternalClarificationCount?: number;
  hasRepliedPendingVerify?: boolean;
  hasUnissuedSupplierClarification?: boolean;
}

export interface UnifiedInquiryState {
  readiness: TechReadinessState;
  waitingOn: InquiryWaitingOn;
  waitingOnLabel: string;
  /** 简洁跟进阶段标签（跟进表与 MCP follow_list 统一使用） */
  stageLabel: string;
  currentBlocker: string;
  /** 是否存在待推进动作（供 follow_list onlyOpenActions 与首页待办筛选统一使用） */
  needsAction: boolean;
}

export function deriveTechReadiness(input: {
  hasStructuredQuoteForCurrentScope: boolean;
  originalStatus?: 'verified' | 'held';
  missingDocs: string[];
  openBlockingCount?: number;
}): TechReadinessState {
  const docsReady = Boolean(
    input.hasStructuredQuoteForCurrentScope &&
      input.originalStatus !== 'held' &&
      input.missingDocs.length === 0,
  );
  const noOpenBlockers = Boolean(docsReady && (input.openBlockingCount ?? 0) === 0);
  const techReadinessLabel = noOpenBlockers
    ? '资料齐·无阻断'
    : docsReady
      ? '资料齐全（有阻断待办）'
      : '资料待补齐';

  return {
    docsReady,
    noOpenBlockers,
    techReadinessLabel,
  };
}

export function deriveInquiryState(input: UnifiedInquiryStateInput): UnifiedInquiryState {
  const openBlockingCount =
    input.openBlockingCount !== undefined
      ? input.openBlockingCount
      : input.openClarificationCount === 0
        ? 0
        : input.openClarificationCount;
  const readiness = deriveTechReadiness({
    hasStructuredQuoteForCurrentScope: input.hasStructuredQuoteForCurrentScope,
    originalStatus: input.originalStatus,
    missingDocs: input.missingDocs,
    openBlockingCount,
  });

  if (input.isEliminated) {
    return {
      readiness,
      waitingOn: 'none',
      waitingOnLabel: '已淘汰',
      stageLabel: '已淘汰',
      currentBlocker: '已淘汰（历史留档，不计入有效进度）',
      needsAction: false,
    };
  }
  const pending = input.listChanges?.pending ?? 0;
  const sent = input.listChanges?.sent ?? 0;
  if ((pending || sent) && !input.isSupersededRound && input.status !== 'declined' && input.status !== 'closed') {
    const label = pending ? '清单有改' : '已让重报';
    return {
      readiness: { ...readiness, noOpenBlockers: false, techReadinessLabel: readiness.docsReady ? '资料齐全（有阻断待办）' : readiness.techReadinessLabel },
      waitingOn: pending ? 'internal_procurement' : 'supplier',
      waitingOnLabel: label,
      stageLabel: label,
      currentBlocker: [pending && `${pending} 项清单有改`, sent && `${sent} 项已让重报`].filter(Boolean).join('，'),
      needsAction: true,
    };
  }
  if (input.isLocked) {
    return {
      readiness,
      waitingOn: 'none',
      waitingOnLabel: '已锁定',
      stageLabel: '已锁定',
      currentBlocker: '已完成定标锁定',
      needsAction: false,
    };
  }
  if (input.status === 'declined' || input.status === 'closed') {
    const label = input.status === 'declined' ? '未参与' : '已结束';
    return {
      readiness,
      waitingOn: 'none',
      waitingOnLabel: label,
      stageLabel: '已结束',
      currentBlocker: label,
      needsAction: false,
    };
  }
  if (input.isSupersededRound) {
    return {
      readiness,
      waitingOn: 'none',
      waitingOnLabel: '历史轮次',
      stageLabel: '历史轮次',
      currentBlocker: '已进入更高轮次询价，本轮仅留档只读',
      needsAction: false,
    };
  }
  if (!input.hasIssuedScope) {
    return {
      readiness,
      waitingOn: 'internal_procurement',
      waitingOnLabel: '等我方发询',
      stageLabel: '待发',
      currentBlocker:
        input.pendingScopeDraftCount > 0 ? '有待告知发询草稿尚未发出' : '尚未登记发询范围',
      needsAction: true,
    };
  }
  if (input.pendingScopeDraftCount > 0) {
    return {
      readiness,
      waitingOn: 'internal_procurement',
      waitingOnLabel: '等我方告知追加',
      stageLabel: '待发',
      currentBlocker: `有 ${input.pendingScopeDraftCount} 条追加/变更草稿待实际告知供应商`,
      needsAction: true,
    };
  }
  if (input.hasQuoteDraft) {
    return {
      readiness,
      waitingOn: 'internal_procurement',
      waitingOnLabel: '等我方核对报价草稿',
      stageLabel: '待核报价',
      currentBlocker: '有暂存报价草稿待核对发布',
      needsAction: true,
    };
  }
  if (input.originalStatus === 'held') {
    return {
      readiness,
      waitingOn: 'internal_procurement',
      waitingOnLabel: '原表待核',
      stageLabel: '待核报价',
      currentBlocker: '本轮有报价未核完整原表，暂不能采用',
      needsAction: true,
    };
  }
  if (!input.hasStructuredQuoteForCurrentScope) {
    if (input.hasInboundAttachments) {
      return {
        readiness,
        waitingOn: 'internal_procurement',
        waitingOnLabel: '等我方录单/催重报',
        stageLabel: input.hasAnyHistoricalQuote ? '待重报' : '待核报价',
        currentBlocker: input.hasAnyHistoricalQuote
          ? '已追加范围，旧版不适用，待收或收录新版完整报价'
          : '已收到原件，尚未录入结构化完整报价',
        needsAction: true,
      };
    }
    return {
      readiness,
      waitingOn: 'supplier',
      waitingOnLabel: input.hasAnyHistoricalQuote ? '等供应商重报' : '等供应商回函',
      stageLabel: input.hasAnyHistoricalQuote ? '待重报' : '等报价',
      currentBlocker:
        input.isOverdue && input.dueDate
          ? `已过约定回函日（${input.dueDate}）`
          : input.hasAnyHistoricalQuote
            ? '询价范围已更新，等待厂家重报'
            : '已发询，等待厂家回复',
      needsAction: true,
    };
  }
  if (input.missingDocs.length > 0) {
    return {
      readiness,
      waitingOn: 'supplier',
      waitingOnLabel: '等供应商补件',
      stageLabel: '待补原件',
      currentBlocker: `本版缺件：${input.missingDocs.join('、')}`,
      needsAction: true,
    };
  }
  if (input.openClarificationCount > 0) {
    const internalOpen = input.openInternalClarificationCount ?? 0;
    const supplierOpen =
      input.openSupplierClarificationCount ?? Math.max(0, input.openClarificationCount - internalOpen);
    const waitingOn: InquiryWaitingOn =
      supplierOpen > 0 && !input.hasUnissuedSupplierClarification && !input.hasRepliedPendingVerify
        ? 'supplier'
        : 'internal_procurement';
    const stageLabel = input.hasUnissuedSupplierClarification
      ? '待发澄清'
      : input.hasRepliedPendingVerify
        ? '待核实'
        : supplierOpen === 0
          ? '待处理'
          : '等澄清';
    const waitingOnLabel = supplierOpen > 0 ? '澄清跟进中' : '等我方核实';
    const currentBlocker = [
      supplierOpen > 0 && `向厂家澄清 ${supplierOpen} 项`,
      internalOpen > 0 && `我方核实 ${internalOpen} 项`,
    ]
      .filter(Boolean)
      .join(' · ');
    return {
      readiness,
      waitingOn,
      waitingOnLabel,
      stageLabel,
      currentBlocker: currentBlocker || `有 ${input.openClarificationCount} 项待办跟进中`,
      needsAction: true,
    };
  }
  return {
    readiness,
    waitingOn: 'none',
    waitingOnLabel: '已就绪',
    stageLabel: '已报价',
    currentBlocker: '可进入比价定标',
    needsAction: false,
  };
}
