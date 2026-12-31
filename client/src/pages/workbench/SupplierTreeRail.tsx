import { formatVersionTag } from '@shared/version-format';
import { type InvitationWorkspaceResponse } from '@shared/api.interface';
import { exchangeDate } from './exchange-presentation';
import { resolveQuoteContext } from './useQuoteContext';
import {
  deriveSupplierCardStatus,
  formatDeltaBadge,
  getActiveSentRoundId,
  getEffectiveExchangeItemKeys,
  getExchangeGroupState,
  getExchangeItemKey,
  getExchangeRowTone,
  railStatus,
  type ExchangeGroupState,
} from './rail-state';
export * from './rail-state';
import {
  defaultRound,
  latestActive,
  exchangeGroups,
  externalVersions,
  type ExchangeRowItem,
} from './exchange';
import { matchesName } from '@client/src/utils/name-search';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Ban,
  Check,
  ChevronDown,
  ChevronRight,
  FileText,
  Lock,
  MoreHorizontal,
  Plus,
  RotateCcw,
  Search,
  SlidersHorizontal,
  X,
} from 'lucide-react';
import { Button } from '@client/src/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@client/src/components/ui/dropdown-menu';
import { Input } from '@client/src/components/ui/input';
import { formatMinorCompact } from '@client/src/utils/format';
import type {
  WorkbenchRoundNodeDto,
  WorkbenchSupplierNodeDto,
  WorkbenchVersionLeafDto,
} from '@shared/api.interface';

export interface SelectedTreeFocus {
  supplierId: string;
  invitationId: string;
  versionId?: string | null;
  eventId?: string;
  rowKey?: string;
  initialSubView?: 'ours' | 'quote';
}

const waitingForReply = (node: WorkbenchSupplierNodeDto) =>
  node.rounds.some(
    (round) => !round.hasNextRound && round.invitation.status === 'sent_waiting' && !round.docCount,
  );

type RailFilter = 'all' | 'quoted' | 'waiting';

interface Props {
  nodes: WorkbenchSupplierNodeDto[];
  selected: SelectedTreeFocus | null;
  onSelect: (focus: SelectedTreeFocus) => void;
  onPrefetchInvitation?: (invitationId: string) => void;
  onOpenInvite: () => void;
  hasInviteDraft?: boolean;
  onQuickReceiveReply: (round: WorkbenchRoundNodeDto) => void;
  workspace?: InvitationWorkspaceResponse;
  onQuickUpdate: (round: WorkbenchRoundNodeDto) => void;
  onQuickClarify: (round: WorkbenchRoundNodeDto, showList?: boolean) => void;
  onOpenNextRound: (round: WorkbenchRoundNodeDto) => void;
  onEliminateSupplier: (node: WorkbenchSupplierNodeDto, eventKey?: string) => void;
  onRestoreSupplier: (node: WorkbenchSupplierNodeDto, eventKey?: string) => void;
  canWrite?: boolean;
  canViewPrice?: boolean;
}

const getAllVersionsOfNode = (node: WorkbenchSupplierNodeDto): WorkbenchVersionLeafDto[] =>
  node.rounds.flatMap((r) => r.versions);

function compactVersionLabel(
  item: ExchangeRowItem,
  showPrice: boolean,
): string {
  const v = item.version;
  if (!v) return item.title;
  const isVoluntary =
    item.record?.eventType === 'supplier_update' ||
    v.triggerType === 'supplier_voluntary_revision';
  if (!showPrice) return '报价';
  if (isVoluntary) return '更新';
  if (v.triggerType === 'clarification_revision') return '改报';
  if (v.triggerType === 'post_append_rebid') return '重报';
  return '报价';
}

export const SupplierTreeRail: React.FC<Props> = ({
  nodes,
  selected,
  onSelect,
  onPrefetchInvitation,
  onOpenInvite,
  hasInviteDraft = false,
  onQuickReceiveReply,
  onQuickUpdate,
  workspace,
  onQuickClarify,
  onOpenNextRound,
  onEliminateSupplier,
  onRestoreSupplier,
  canWrite = true,
  canViewPrice = true,
}) => {
  const showPrice = canViewPrice && (!workspace || workspace.canViewPrice !== false);
  const [search, setSearch] = useState<string>('');
  const [statusFilter, setStatusFilter] = useState<RailFilter>('all');
  const [expandedSups, setExpandedSups] = useState<Record<string, boolean>>({});
  const [collapsedRounds, setCollapsedRounds] = useState<Record<string, boolean>>({});
  const [showEliminated, setShowEliminated] = useState<boolean>(false);
  const hoverTimerRef = useRef<number | null>(null);
  const clearHoverPrefetch = () => {
    if (hoverTimerRef.current !== null) {
      window.clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = null;
    }
  };
  const scheduleHoverPrefetch = (invId: string | undefined) => {
    clearHoverPrefetch();
    if (!invId || !onPrefetchInvitation) return;
    hoverTimerRef.current = window.setTimeout(() => {
      hoverTimerRef.current = null;
      onPrefetchInvitation(invId);
    }, 80);
  };
  useEffect(() => () => clearHoverPrefetch(), []);
  const prevSelectedSupplierRef = useRef<string | undefined>(selected?.supplierId);

  // 切换选中厂家时自动收起上一家，并按当前轮折叠其余轮次；点左侧箭头仍可手动展开多家
  useEffect(() => {
    if (prevSelectedSupplierRef.current !== selected?.supplierId) {
      prevSelectedSupplierRef.current = selected?.supplierId;
      setExpandedSups({});
      setCollapsedRounds({});
    }
  }, [selected?.supplierId]);

  const activeAll: WorkbenchSupplierNodeDto[] = useMemo(
    () =>
      nodes.filter(
        (n: WorkbenchSupplierNodeDto) =>
          n.projectSupplier.participationStatus !== 'excluded' && !n.allEventsEliminated,
      ),
    [nodes],
  );

  const quotedCount: number = useMemo(
    () => activeAll.filter((n) => getAllVersionsOfNode(n).length > 0).length,
    [activeAll],
  );
  const waitingCount: number = activeAll.filter(waitingForReply).length;

  const filteredNodes: WorkbenchSupplierNodeDto[] = useMemo(() => {
    const kw: string = search.trim().toLowerCase();
    return nodes.filter((n: WorkbenchSupplierNodeDto) => {
      const isElim: boolean =
        n.projectSupplier.participationStatus === 'excluded' || n.allEventsEliminated;
      if (!isElim) {
        const hasQuote: boolean = getAllVersionsOfNode(n).length > 0;
        if (statusFilter === 'quoted' && !hasQuote) return false;
        if (statusFilter === 'waiting' && !waitingForReply(n)) return false;
      }
      if (!kw) return true;
      const name: string = (
        n.projectSupplier.supplierShortName || n.projectSupplier.supplierName
      ).toLowerCase();
      const fullName: string = n.projectSupplier.supplierName.toLowerCase();
      const roundMatch: boolean = n.rounds.some((r) => matchesName(kw, r.invitation.roundTitle));
      return matchesName(kw, name, fullName) || roundMatch;
    });
  }, [nodes, search, statusFilter]);

  const activeNodes: WorkbenchSupplierNodeDto[] = useMemo(
    () =>
      filteredNodes.filter(
        (n: WorkbenchSupplierNodeDto) =>
          n.projectSupplier.participationStatus !== 'excluded' && !n.allEventsEliminated,
      ),
    [filteredNodes],
  );

  const eliminatedNodes: WorkbenchSupplierNodeDto[] = useMemo(
    () =>
      filteredNodes.filter(
        (n: WorkbenchSupplierNodeDto) =>
          n.projectSupplier.participationStatus === 'excluded' || n.allEventsEliminated,
      ),
    [filteredNodes],
  );

  const renderSupplierNode = (
    node: WorkbenchSupplierNodeDto,
    isGreyed: boolean,
  ): React.ReactNode => {
    const ps = node.projectSupplier;
    const displayName: string = ps.supplierShortName || ps.supplierName;
    const keyword = search.trim().toLowerCase();
    const byTitle = keyword && !matchesName(keyword, displayName, ps.supplierName);
    const matches = byTitle
      ? node.rounds.filter((r) => matchesName(keyword, r.invitation.roundTitle))
      : node.rounds;
    const expanded =
      expandedSups[ps.supplierId] ??
      (Boolean(byTitle) || selected?.supplierId === ps.supplierId);
    const hasMultiEvents: boolean = node.distinctEventKeys.length > 1;
    const isSupSelected: boolean = selected?.supplierId === ps.supplierId;
    const primaryFlowRound: WorkbenchRoundNodeDto | undefined = (() => {
      const activeSelected =
        selected?.supplierId === ps.supplierId
          ? matches.find((r) => r.invitation.id === selected.invitationId)
          : undefined;
      const candidate = activeSelected ?? defaultRound(matches);
      if (
        !candidate ||
        isGreyed ||
        candidate.eventStage === 'eliminated' ||
        candidate.invitation.currentScopeItemCount <= 0
      ) {
        return undefined;
      }
      return candidate;
    })();

    const allVers: WorkbenchVersionLeafDto[] = getAllVersionsOfNode(node);
    const totalExtVerCount: number = node.rounds.reduce(
      (sum, r) => sum + externalVersions(r.versions).length,
      0,
    );
    const hasMultiProposals: boolean = new Set(allVers.map((v) => v.proposalId)).size > 1;
    const primaryNote = showPrice
      ? ((primaryFlowRound ?? defaultRound(matches))?.invitation.nextActionNote?.trim() ?? '')
      : '';

    const pickDefaultRound = (): void => {
      const targetRound: WorkbenchRoundNodeDto | undefined = defaultRound(matches);
      if (!targetRound) return;
      setExpandedSups({ [ps.supplierId]: true });
      setCollapsedRounds({});
      const lv: WorkbenchVersionLeafDto | undefined = latestActive(targetRound);
      onSelect({
        supplierId: ps.supplierId,
        invitationId: targetRound.invitation.id,
        versionId: lv?.versionId ?? null,
      });
    };

    const isCardActive = !isGreyed && isSupSelected;
    const cardStatus = deriveSupplierCardStatus({
      node,
      isGreyed,
      showPrice,
      canWrite,
      primaryNote,
    });
    const showTodoBadge = !isGreyed && node.openClarificationCount > 0;
    const listChangeCount = !isGreyed ? (node.listChangeImpactCount ?? 0) : 0;
    const listChangeSentCount = !isGreyed ? (node.listChangeSentCount ?? 0) : 0;
    const unquotedDocHint =
      !isGreyed && allVers.length === 0 && node.totalDocCount > 0 && showPrice
        ? `已收 ${node.totalDocCount} 件`
        : '';
    const handleOpenTodos = (e?: React.MouseEvent): void => {
      e?.stopPropagation();
      if (
        canWrite &&
        showPrice &&
        primaryFlowRound &&
        (node.openClarificationCount > 0 || (node.listChangeImpactCount ?? 0) > 0)
      ) {
        onQuickClarify(primaryFlowRound, true);
      } else {
        pickDefaultRound();
      }
    };
    const hasNextRoundBtn =
      canWrite &&
      Boolean(primaryFlowRound) && !primaryFlowRound?.locked &&
      !primaryFlowRound?.hasNextRound &&
      Boolean(primaryFlowRound?.invitation.currentScopeCorrespondenceId);

    const defaultOpenRoundId =
      selected?.supplierId === ps.supplierId
        ? selected.invitationId
        : defaultRound(matches)?.invitation.id;

    const supplierActionMenu = !canWrite ? null : isGreyed ? (
      <Button
        type="button"
        size="sm"
        variant="outline"
        className="h-6 shrink-0 border-emerald-200 bg-white px-2 text-xs text-emerald-700 hover:bg-emerald-50"
        onClick={() => onRestoreSupplier(node)}
      >
        <RotateCcw className="mr-1 h-2.5 w-2.5" />
        恢复
      </Button>
    ) : (
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            type="button"
            size="icon"
            variant="ghost"
            aria-label="供应商操作"
            className={`h-5 w-5 shrink-0 transition-opacity ${
              isCardActive
                ? 'text-slate-400 opacity-80 hover:bg-slate-200/70 hover:text-slate-900 hover:opacity-100'
                : 'text-slate-400 opacity-0 group-hover/sup:opacity-100 group-focus-within/sup:opacity-100 hover:bg-slate-200/70 hover:text-slate-900 focus-visible:opacity-100'
            }`}
          >
            <MoreHorizontal className="h-3.5 w-3.5" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-44 text-xs">
          <DropdownMenuItem onClick={pickDefaultRound}>
            <FileText className="mr-2 h-3.5 w-3.5 text-zinc-500" />
            查看单厂报价单
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          {hasMultiEvents ? (
            <>
              {node.distinctEventKeys.map((ek: string) => {
                const rSample = node.rounds.find((r) => r.invitation.eventKey === ek);
                if (!rSample || rSample.eventStage === 'eliminated') return null;
                return (
                  <DropdownMenuItem key={ek} onClick={() => onEliminateSupplier(node, ek)}>
                    <Ban className="mr-2 h-3.5 w-3.5 text-zinc-500" />
                    只淘汰「{rSample.invitation.roundTitle}」
                  </DropdownMenuItem>
                );
              })}
              <DropdownMenuSeparator />
            </>
          ) : null}
          <DropdownMenuItem
            className="text-red-700 focus:text-red-700"
            onClick={() => onEliminateSupplier(node)}
          >
            <Ban className="mr-2 h-3.5 w-3.5" />
            {hasMultiEvents ? '整项目淘汰（变灰）' : '淘汰此厂家（变灰）'}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    );

    return (
      <div key={ps.supplierId}>
        {/* Level 1（最宽独立记录主卡）：柔和钢蓝激活态 + 精工白底未选态，展开子节点不包进外框 */}
        <div
          onPointerEnter={() => {
            const invId = defaultOpenRoundId ?? defaultRound(matches)?.invitation.id;
            scheduleHoverPrefetch(invId);
          }}
          onPointerLeave={clearHoverPrefetch}
          onFocus={() => {
            const invId = defaultOpenRoundId ?? defaultRound(matches)?.invitation.id;
            if (invId) onPrefetchInvitation?.(invId);
          }}
          className={`group/sup overflow-hidden rounded-xl border py-2 pr-2.5 transition-all ${
            isGreyed
              ? 'border-slate-200/80 bg-slate-100/75 pl-1.5 text-slate-500 opacity-75'
              : isCardActive
                ? 'border-blue-200/90 border-l-[3px] border-l-[var(--m-graphite-dark)] bg-blue-50/40 pl-1 text-slate-950 shadow-[0_2px_10px_rgba(30,58,95,0.08)]'
                : 'border-slate-200/95 bg-white pl-1.5 text-slate-900 shadow-[0_1px_2px_rgba(15,23,42,0.04)] hover:border-slate-300 hover:shadow-[0_2px_6px_rgba(15,23,42,0.06)]'
          }`}
        >
          <div className="flex items-start gap-1.5">
            <button
              type="button"
              aria-expanded={expanded}
              title="展开或收起轮次与往来版本"
              aria-label="展开或收起供应商"
              onClick={() => setExpandedSups((prev) => ({ ...prev, [ps.supplierId]: !expanded }))}
              className={`mt-0.5 flex h-5 w-4 shrink-0 items-center justify-center rounded transition-colors ${
                isCardActive
                  ? 'text-[var(--m-graphite-dark)] hover:bg-blue-50'
                  : 'text-slate-400 hover:bg-slate-100 hover:text-slate-800'
              }`}
            >
              {expanded ? (
                <ChevronDown className="h-3.5 w-3.5" />
              ) : (
                <ChevronRight className="h-3.5 w-3.5" />
              )}
            </button>

            <div className="min-w-0 flex-1">
              {/* Row 1：厂名 + 当前唯一询价状态（3~4字短标） + 右对齐等宽金额 */}
              <div className="flex w-full min-w-0 items-center gap-1">
                <button
                  type="button"
                  onClick={pickDefaultRound}
                  aria-current={isSupSelected ? true : undefined}
                  className={`min-w-0 truncate text-left text-sm leading-5 tracking-tight ${
                    isGreyed
                      ? 'font-medium text-slate-400 line-through'
                      : isCardActive
                        ? 'font-semibold text-slate-950'
                        : 'font-semibold text-slate-800 group-hover/sup:text-slate-950'
                  }`}
                  title={ps.supplierName}
                >
                  {displayName}
                </button>
                <button
                  type="button"
                  onClick={(e: React.MouseEvent) => {
                    e.stopPropagation();
                    if (cardStatus.opensTasks) {
                      handleOpenTodos(e);
                    } else {
                      pickDefaultRound();
                    }
                  }}
                  title={cardStatus.title}
                  className="inline-flex shrink-0 items-center text-xs leading-none"
                >
                  {cardStatus.tone === 'danger' ? (
                    <span className="inline-flex items-center rounded border border-red-200/90 bg-red-50/85 px-1 py-0.5 text-xs font-semibold text-red-800">
                      {cardStatus.label}
                    </span>
                  ) : cardStatus.tone === 'action' ? (
                    <span className="inline-flex items-center rounded border border-amber-300/90 bg-amber-50/90 px-1 py-0.5 text-xs font-semibold text-amber-900">
                      {cardStatus.label}
                    </span>
                  ) : cardStatus.tone === 'waiting' ? (
                    <span className="inline-flex items-center rounded border border-slate-200/95 bg-slate-100/90 px-1 py-0.5 text-xs font-medium text-slate-700">
                      {cardStatus.label}
                    </span>
                  ) : cardStatus.tone === 'locked' ? (
                    <span className="inline-flex items-center gap-0.5 rounded bg-slate-100 px-1 py-0.5 text-xs font-medium text-slate-700">
                      <Lock className="h-3 w-3 text-slate-500" />
                      <span>{cardStatus.label}</span>
                    </span>
                  ) : cardStatus.tone === 'ready' ? (
                    <span className="inline-flex items-center gap-1 px-0.5 py-0.5 text-xs text-emerald-700/85">
                      <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
                      <span>{cardStatus.label}</span>
                    </span>
                  ) : cardStatus.tone === 'pending_review' ? (
                    <span className="inline-flex items-center gap-1 rounded px-0.5 py-0.5 text-xs text-slate-600 transition-colors hover:bg-amber-50 hover:text-amber-800">
                      <span className="h-1.5 w-1.5 rounded-full bg-amber-500/85" />
                      <span>{cardStatus.label}</span>
                    </span>
                  ) : (
                    <span className="inline-flex items-center gap-1 px-0.5 py-0.5 text-xs text-slate-400">
                      <span className="h-1.5 w-1.5 rounded-full bg-slate-300" />
                      <span>{cardStatus.label}</span>
                    </span>
                  )}
                </button>
                <button
                  type="button"
                  onClick={pickDefaultRound}
                  className="ml-auto shrink-0 whitespace-nowrap text-right text-xs"
                >
                  {hasMultiEvents ? (
                    <span className="text-slate-500">{node.distinctEventKeys.length} 件询价</span>
                  ) : !showPrice && allVers.length ? (
                    <span className="text-slate-500">已报价</span>
                  ) : node.latestHeadlineMinor ? (
                    <span
                      title={node.latestIntegrityHold ? '原表待核小计' : undefined}
                      className={`font-mono text-sm tabular-nums ${
                        isGreyed
                          ? 'font-medium text-slate-400'
                          : isCardActive
                            ? 'font-bold text-[var(--m-graphite-dark)]'
                            : 'font-semibold text-slate-900'
                      }`}
                    >
                      {formatMinorCompact(
                        node.latestHeadlineMinor,
                        node.latestMinorUnit,
                        node.latestCurrency,
                      )}
                    </span>
                  ) : null}
                </button>
              </div>

              {/* Row 2：待办数与清单变更项数等次级计数 + 折叠态轮次/版本右齐摘要 + 悬停微动作 */}
              <div className="mt-1 flex items-center justify-between gap-1 text-xs leading-4">
                <button
                  type="button"
                  onClick={() => {
                    if (showTodoBadge || listChangeCount > 0) {
                      handleOpenTodos();
                    } else {
                      pickDefaultRound();
                    }
                  }}
                  className="flex min-w-0 flex-wrap items-center gap-1.5 text-left tabular-nums"
                >
                  {showTodoBadge ? (
                    isCardActive ? (
                      <span
                        title={`点击查看未完待办 ${node.openClarificationCount} 项`}
                        className="inline-flex items-center gap-1 rounded-full border border-amber-200/80 bg-amber-50 px-2 py-0 text-xs font-medium text-amber-800 transition-colors hover:bg-amber-100/80"
                      >
                        <span className="h-1.5 w-1.5 rounded-full bg-amber-500" />
                        <span>待办 {node.openClarificationCount}</span>
                      </span>
                    ) : (
                      <span
                        title={`点击查看未完待办 ${node.openClarificationCount} 项`}
                        className="inline-flex items-center gap-1.5 text-xs text-slate-500 transition-colors hover:text-amber-800"
                      >
                        <span className="h-1.5 w-1.5 rounded-full bg-amber-500/85" />
                        <span>
                          待办{' '}
                          <span className="font-medium text-slate-700">
                            {node.openClarificationCount}
                          </span>
                        </span>
                      </span>
                    )
                  ) : null}
                  {listChangeCount > 0 ? (
                    <span
                      title={`设备清单变更待处理 ${listChangeCount} 项`}
                      className="text-xs font-medium text-amber-800"
                    >
                      变更 {listChangeCount} 项
                    </span>
                  ) : listChangeSentCount > 0 ? (
                    <span
                      title={`已向厂家发出 ${listChangeSentCount} 项清单变更重报要求`}
                      className="text-xs text-slate-400"
                    >
                      重报 {listChangeSentCount} 项
                    </span>
                  ) : null}
                  {unquotedDocHint ? (
                    <span className="text-xs text-amber-700">{unquotedDocHint}</span>
                  ) : null}
                  {hasMultiProposals && !hasMultiEvents && !isGreyed && (
                    <span className="rounded bg-slate-100 px-1 font-medium text-slate-600">
                      多方案
                    </span>
                  )}
                </button>

                <div
                  className={`relative flex shrink-0 items-center justify-end gap-0.5 ${
                    !isCardActive && !expanded && !isGreyed && node.rounds.length > 0
                      ? 'min-w-[46px]'
                      : ''
                  }`}
                >
                  {!expanded && !isGreyed && node.rounds.length > 0 ? (
                    <span
                      className={
                        isCardActive
                          ? 'mr-1 text-xs tabular-nums text-slate-400'
                          : 'pointer-events-none absolute right-0 whitespace-nowrap text-xs tabular-nums text-slate-400 transition-opacity group-hover/sup:opacity-0 group-focus-within/sup:opacity-0'
                      }
                    >
                      {node.rounds.length}轮
                      {totalExtVerCount > 0 ? ` · ${totalExtVerCount}版` : ''}
                    </span>
                  ) : null}
                  {hasNextRoundBtn && primaryFlowRound && (
                    <button
                      type="button"
                      aria-label={`对${displayName}发起第 ${primaryFlowRound.invitation.roundNo + 1} 轮报价`}
                      title={`发起第 ${primaryFlowRound.invitation.roundNo + 1} 轮报价（须上传正式询价函）`}
                      onClick={(e: React.MouseEvent) => {
                        e.stopPropagation();
                        onOpenNextRound(primaryFlowRound);
                      }}
                      className={`inline-flex h-5 w-5 items-center justify-center rounded transition-opacity ${
                        isCardActive
                          ? 'text-slate-500 opacity-90 hover:bg-blue-50 hover:text-[var(--m-graphite-dark)] hover:opacity-100'
                          : 'text-slate-400 opacity-0 group-hover/sup:opacity-100 group-focus-within/sup:opacity-100 hover:bg-slate-200/70 hover:text-[var(--m-graphite-dark)] focus-visible:opacity-100'
                      }`}
                    >
                      <Plus className="h-3.5 w-3.5" />
                    </button>
                  )}
                  {supplierActionMenu}
                </div>
              </div>

              {/* 跟进备注统一单独折行轻灰展示 */}
              {!isGreyed && primaryNote ? (
                <p title={primaryNote} className="mt-1 truncate text-xs leading-4 text-slate-400">
                  {primaryNote}
                </p>
              ) : null}
            </div>
          </div>
        </div>

        {/* Level 2（Trunk 1 从供应商箭头直下贯通各轮次）→ Level 3（Trunk 2 从本轮箭头长出，呈现双半来回卡与单条独立卡） */}
        {expanded ? (
          <div className="rail-tree-rounds pb-1">
            {matches.map((rd: WorkbenchRoundNodeDto) => {
              const inv = rd.invitation;
              const isRdExpanded = !(
                collapsedRounds[inv.id] ??
                (matches.length > 1 && inv.id !== defaultOpenRoundId)
              );
              const isRdSelected: boolean =
                selected?.invitationId === inv.id &&
                !selected.versionId &&
                !selected.eventId;
              const isRdEliminated: boolean = rd.eventStage === 'eliminated';
              const isRdLocked: boolean = Boolean(
                (rd as WorkbenchRoundNodeDto & { locked?: boolean }).locked,
              );
              const rdDelta = showPrice && formatDeltaBadge(rd.deltaPercentFromPrevRound);
              const extVersions = externalVersions(rd.versions);
              const distinctPropCount: number = new Set(extVersions.map((v) => v.proposalId)).size;
              const isActiveSentRound: boolean =
                !isGreyed &&
                getActiveSentRoundId(node.rounds, inv.eventKey) === inv.id;
              const effectiveKeys: Set<string> = getEffectiveExchangeItemKeys(node.rounds, rd, isGreyed);
              const hasEffectiveItem: boolean = effectiveKeys.size > 0;
              const isCurrentRound = selected?.invitationId === inv.id;

              return (
                <div
                  key={inv.id}
                  className={`rail-tree-branch ${isRdEliminated ? 'opacity-55' : ''}`}
                >
                  {/* Level 2：带清晰轮廓的轮次条（比主卡短一截，冷灰微底 + 1px 清晰边框） */}
                  <div
                    onPointerEnter={() => scheduleHoverPrefetch(inv.id)}
                    onPointerLeave={clearHoverPrefetch}
                    className={`round-head group flex items-center justify-between gap-1 rounded-lg border py-1 pl-1.5 pr-2 text-xs transition-colors ${
                      isRdSelected
                        ? 'border-blue-300/90 bg-blue-50/70 font-semibold text-slate-950 shadow-[0_1px_2px_rgba(30,58,95,0.06)]'
                        : isCurrentRound
                          ? 'border-slate-300/90 bg-slate-100/90 font-semibold text-slate-900 shadow-[0_1px_2px_rgba(15,23,42,0.03)]'
                          : isRdLocked
                            ? 'border-slate-200/90 bg-slate-100/70 text-slate-500 hover:bg-slate-100'
                            : 'border-slate-200/95 bg-white text-slate-700 shadow-[0_1px_2px_rgba(15,23,42,0.03)] hover:border-slate-300 hover:bg-slate-50/80'
                    }`}
                  >
                    <div className="flex min-w-0 flex-1 items-center gap-1">
                      <button
                        type="button"
                        aria-label="展开或收起轮次"
                        aria-expanded={isRdExpanded}
                        onClick={() =>
                          setCollapsedRounds((prev) => ({ ...prev, [inv.id]: isRdExpanded }))
                        }
                        className="flex h-5 w-4 shrink-0 items-center justify-center rounded text-slate-500 hover:bg-slate-200/80 hover:text-slate-900"
                      >
                        {isRdExpanded ? (
                          <ChevronDown className="h-3 w-3" />
                        ) : (
                          <ChevronRight className="h-3 w-3" />
                        )}
                      </button>

                      <button
                        type="button"
                        onClick={() => {
                          setCollapsedRounds((prev) => {
                            const next = { ...prev };
                            for (const other of matches) {
                              next[other.invitation.id] = other.invitation.id !== inv.id;
                            }
                            return next;
                          });
                          const lv = latestActive(rd);
                          onSelect({
                            supplierId: ps.supplierId,
                            invitationId: inv.id,
                            versionId: lv?.versionId ?? null,
                          });
                        }}
                        title={inv.roundTitle}
                        className="flex min-w-0 flex-1 items-center gap-1 text-left"
                      >
                        <span className="flex min-w-0 whitespace-nowrap font-semibold">
                          {hasMultiEvents && (
                            <span className="truncate">{inv.roundTitle} · </span>
                          )}
                          第 {inv.roundNo} 轮
                        </span>
                        {!isRdExpanded && hasEffectiveItem ? (
                          <span
                            title="当前轮有效版本"
                            aria-label="当前轮有效版本"
                            className="h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-600"
                          />
                        ) : null}
                        <span className="shrink-0 text-xs font-normal text-slate-500">
                          {inv.currentScopeItemCount}项
                        </span>
                        {!isRdExpanded && extVersions.length > 0 ? (
                          <span className="shrink-0 rounded bg-slate-100 px-1 text-xs font-normal tabular-nums text-slate-600">
                            {extVersions.length}版
                          </span>
                        ) : null}
                        {isRdLocked ? (
                          <span className="inline-flex shrink-0 items-center gap-0.5 rounded bg-slate-200 px-1.5 py-0 text-xs font-normal text-slate-600">
                            <Lock className="h-2.5 w-2.5" />
                            已选定
                          </span>
                        ) : rdDelta ? (
                          <span
                            className={`shrink-0 rounded px-1 py-0 font-mono text-xs font-medium ${rdDelta.tone}`}
                          >
                            {rdDelta.text}
                          </span>
                        ) : null}
                      </button>
                    </div>

                    {!isGreyed &&
                    !isRdEliminated &&
                    isActiveSentRound &&
                    canWrite &&
                    showPrice &&
                    rd.writable &&
                    inv.currentScopeCorrespondenceId ? (
                      <div className="round-tools flex shrink-0 items-center gap-0.5">
                        <button
                          type="button"
                          className="rounded px-1.5 py-0.5 text-xs font-medium text-slate-600 transition-colors hover:bg-white hover:text-[var(--m-graphite-dark)]"
                          title={
                            hasEffectiveItem
                              ? '登记厂家主动更新 / 新来件'
                              : '查看本轮文件或登记首版来件'
                          }
                          onClick={(e: React.MouseEvent) => {
                            e.stopPropagation();
                            if (hasEffectiveItem) onQuickUpdate(rd);
                            else onQuickReceiveReply(rd);
                          }}
                        >
                          收件
                        </button>
                        {hasEffectiveItem ? (
                          <button
                            type="button"
                            title={`对第 ${inv.roundNo} 轮发起澄清`}
                            onClick={(e: React.MouseEvent) => {
                              e.stopPropagation();
                              onQuickClarify(rd);
                            }}
                            className="rounded px-1.5 py-0.5 text-xs font-medium text-[var(--m-graphite-dark)] transition-colors hover:bg-white"
                          >
                            澄清
                          </button>
                        ) : null}
                      </div>
                    ) : null}
                  </div>

                  {/* Level 3：从当前轮次 ▾ 箭头正下方长出，双边为「上下两半」一体卡，单边为「单条整体」独立卡 */}
                  {isRdExpanded ? (() => {
                    const rawGroups = exchangeGroups(rd);
                    const live = workspace && selected?.invitationId === inv.id ? workspace : null;
                    const selectedKey =
                      selected?.invitationId === inv.id
                        ? (selected.rowKey ?? selected.versionId ?? selected.eventId)
                        : null;

                    const renderedGroups = rawGroups
                      .map((group) => {
                        const visibleItems = group.items.filter(
                          (it) =>
                            showPrice || it.version || it.record?.eventType !== 'supplier_update',
                        );
                        if (visibleItems.length === 0) return null;

                        const episode =
                          live && visibleItems.some((i) => i.record?.id === group.key)
                            ? resolveQuoteContext({
                                kind: 'live',
                                ...live,
                                selectedEventId: group.key,
                              })
                            : null;
                        const process =
                          episode && !episode.unavailable ? episode.processState : undefined;
                        const groupState: ExchangeGroupState = getExchangeGroupState({
                          process,
                          items: visibleItems,
                          effectiveKeys,
                          isActiveSentRound,
                          isLocked: isRdLocked && !isActiveSentRound,
                          isEliminated: isGreyed || isRdEliminated,
                        });
                        const hasReply = visibleItems.some((item) => !item.isOurs);
                        const hasActive = visibleItems.some((item) => {
                          const k = getExchangeItemKey(item);
                          return Boolean(k) && selectedKey === k;
                        });
                        const paired = visibleItems.length > 1;
                        return {
                          key: group.key,
                          items: visibleItems,
                          episode,
                          process,
                          groupState,
                          hasReply,
                          hasActive,
                          paired,
                        };
                      })
                      .filter((g): g is NonNullable<typeof g> => g !== null);

                    const showPendingDraft: boolean =
                      renderedGroups.length === 0 &&
                      !rd.versions.length &&
                      !inv.currentScopeCorrespondenceId &&
                      !rd.hasDraft;
                    const showFallbackEmpty: boolean =
                      renderedGroups.length === 0 && !showPendingDraft;
                    const showClarification: boolean =
                      Boolean(rd.openClarificationCount) && hasMultiEvents;

                    return (
                      <div className="rail-tree-groups">
                        {renderedGroups.map(
                          ({
                            key: groupKey,
                            items: visibleItems,
                            episode,
                            process,
                            groupState,
                            hasReply,
                            hasActive,
                            paired,
                          }) => {
                            const cardBorder = hasActive
                              ? 'border-blue-300/95 shadow-[0_2px_6px_rgba(30,58,95,0.08)]'
                              : groupState === 'pending'
                                ? 'border-amber-200/90 shadow-[0_1px_2px_rgba(15,23,42,0.03)]'
                                : 'border-slate-200/95 shadow-[0_1px_2px_rgba(15,23,42,0.03)]';

                            return (
                              <div
                                key={groupKey}
                                className="rail-tree-group"
                                data-exchange-group={groupState}
                                data-exchange-unit={paired ? 'paired' : 'single'}
                              >
                                <div
                                  className={`overflow-hidden rounded-lg border bg-white transition-all ${cardBorder} ${
                                    paired ? 'divide-y divide-slate-200/80' : ''
                                  }`}
                                >
                                  {visibleItems.map((item, itemIdx) => {
                                    const { record, version, title, date, isOurs } = item;
                                    const itemKey = getExchangeItemKey(item);
                                    const active = Boolean(itemKey) && selectedKey === itemKey;
                                    const isEffective =
                                      Boolean(itemKey) && effectiveKeys.has(itemKey!);
                                    const tone = getExchangeRowTone({
                                      isActive: active,
                                      isEffective,
                                      isOurs,
                                      isLocked: isRdLocked && !isActiveSentRound,
                                      groupState,
                                    });
                                    const itemProcess =
                                      !version &&
                                      !isOurs &&
                                      live &&
                                      record &&
                                      record.id !== episode?.primaryCorrespondence?.id
                                        ? resolveQuoteContext({
                                            kind: 'live',
                                            ...live,
                                            selectedEventId: record.id,
                                          }).processState
                                        : process;
                                    const status = railStatus(
                                      item,
                                      itemProcess,
                                      hasReply,
                                      Boolean(rd.versions.length),
                                    );
                                    const day = exchangeDate(date);
                                    const versionTag = version ? formatVersionTag(version) : '';
                                    const versionVerb = version
                                      ? compactVersionLabel(item, showPrice)
                                      : '';
                                    const amount = version
                                      ? !showPrice
                                        ? '已报'
                                        : version.integrityHold
                                          ? '原表待核'
                                          : version.headlineTotalMinor != null
                                            ? formatMinorCompact(
                                                version.headlineTotalMinor,
                                                version.minorUnit,
                                                version.currency,
                                              )
                                            : ''
                                      : '';
                                    const full = [day, title, status, amount]
                                      .filter(Boolean)
                                      .join(' ');

                                    const rowSurface = active
                                      ? 'bg-[var(--m-graphite-dark)] text-white font-semibold'
                                      : isOurs
                                        ? paired
                                          ? 'bg-slate-50/90 text-slate-600 hover:bg-slate-100/90 hover:text-slate-900'
                                          : groupState === 'pending'
                                            ? 'bg-amber-50/35 text-slate-700 hover:bg-amber-50/70'
                                            : 'bg-slate-50/80 text-slate-600 hover:bg-slate-100/80 hover:text-slate-900'
                                        : version && isEffective
                                          ? 'bg-blue-50/70 text-slate-900 font-medium hover:bg-blue-100/70'
                                          : !version && status
                                            ? 'bg-white text-slate-800 hover:bg-amber-50/50'
                                            : 'bg-white text-slate-700 hover:bg-slate-50 hover:text-slate-950';

                                    return (
                                      <button
                                        key={itemKey ?? `${groupKey}-${itemIdx}`}
                                        type="button"
                                        title={full}
                                        aria-current={active ? 'true' : undefined}
                                        data-row-tone={tone}
                                        data-effective={isEffective ? 'true' : undefined}
                                        className={`exchange-row flex h-7 w-full min-w-0 items-center gap-1.5 overflow-hidden whitespace-nowrap px-2 text-left text-xs transition-colors ${rowSurface}`}
                                        onClick={() =>
                                          onSelect({
                                            supplierId: ps.supplierId,
                                            invitationId: inv.id,
                                            versionId: version?.versionId ?? null,
                                            eventId: version ? undefined : record?.id,
                                          })
                                        }
                                      >
                                        <span
                                          aria-hidden="true"
                                          className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                                            active
                                              ? version
                                                ? 'bg-blue-300'
                                                : isOurs
                                                  ? 'bg-slate-300'
                                                  : 'bg-amber-300'
                                              : version && isEffective
                                                ? 'bg-emerald-600'
                                                : !isOurs && !version && status
                                                  ? 'bg-amber-500'
                                                  : isOurs
                                                    ? groupState === 'pending'
                                                      ? 'bg-amber-400'
                                                      : 'bg-slate-300'
                                                    : 'bg-slate-300'
                                          }`}
                                        />
                                        <span
                                          className={`shrink-0 tabular-nums ${
                                            active ? 'text-slate-300' : 'text-slate-400'
                                          }`}
                                        >
                                          {day}
                                        </span>
                                        {version ? (
                                          <span className="flex min-w-0 flex-1 items-center gap-1 overflow-hidden">
                                            {distinctPropCount > 1 ? (
                                              <span
                                                className={`shrink-0 rounded px-1 text-xs font-medium ${
                                                  active
                                                    ? 'bg-white/15 text-white'
                                                    : 'bg-slate-200/80 text-slate-700'
                                                }`}
                                              >
                                                {version.proposalCode ||
                                                  version.proposalTitle.slice(0, 4)}
                                              </span>
                                            ) : null}
                                            <span className="truncate">{versionVerb}</span>
                                            <span
                                              className={`shrink-0 font-mono font-semibold ${
                                                active
                                                  ? 'text-blue-200'
                                                  : isEffective
                                                    ? 'text-[var(--m-accent)]'
                                                    : 'text-slate-700'
                                              }`}
                                            >
                                              {versionTag}
                                            </span>
                                          </span>
                                        ) : (
                                          <span className="min-w-0 flex-1 truncate">{title}</span>
                                        )}
                                        {amount && !status ? (
                                          <span
                                            className={`ml-auto shrink-0 tabular-nums ${
                                              version?.integrityHold
                                                ? active
                                                  ? 'font-medium text-red-200'
                                                  : 'font-medium text-red-700'
                                                : 'font-mono'
                                            }`}
                                          >
                                            {amount}
                                          </span>
                                        ) : null}
                                        {status ? (
                                          <span
                                            className={`ml-auto shrink-0 rounded px-1.5 py-0 text-xs ${
                                              active
                                                ? 'bg-white/15 text-amber-200'
                                                : 'border border-amber-200/70 bg-amber-50 text-amber-800'
                                            }`}
                                          >
                                            {status}
                                          </span>
                                        ) : null}
                                      </button>
                                    );
                                  })}
                                </div>
                              </div>
                            );
                          },
                        )}

                        {showPendingDraft ? (
                          <div className="rail-tree-group">
                            <button
                              type="button"
                              className="exchange-row flex h-7 w-full items-center gap-1.5 rounded-lg border border-slate-200/95 bg-white px-2 text-left text-xs text-slate-600 shadow-[0_1px_2px_rgba(15,23,42,0.03)] hover:border-slate-300 hover:text-slate-950"
                              onClick={() =>
                                onSelect({ supplierId: ps.supplierId, invitationId: inv.id })
                              }
                            >
                              <span
                                aria-hidden="true"
                                className="h-1.5 w-1.5 shrink-0 rounded-full bg-slate-300"
                              />
                              <span className="truncate">查看待发询价</span>
                            </button>
                          </div>
                        ) : null}

                        {showFallbackEmpty ? (
                          <div className="rail-tree-group">
                            <button
                              type="button"
                              className="exchange-row flex h-7 w-full items-center gap-1.5 rounded-lg border border-slate-200/95 bg-white px-2 text-left text-xs text-slate-500 shadow-[0_1px_2px_rgba(15,23,42,0.03)] hover:border-slate-300 hover:text-slate-900"
                              onClick={() =>
                                onSelect({
                                  supplierId: ps.supplierId,
                                  invitationId: inv.id,
                                  versionId: null,
                                })
                              }
                            >
                              <span
                                aria-hidden="true"
                                className="h-1.5 w-1.5 shrink-0 rounded-full bg-slate-300"
                              />
                              <span className="truncate">
                                {rd.hasDraft && canWrite && showPrice
                                  ? '报价草稿 · 待发布'
                                  : rd.docCount > 0
                                    ? canWrite && showPrice
                                      ? `已收 ${rd.docCount} 份原件，点此录价`
                                      : `已收 ${rd.docCount} 份文件`
                                    : '已发询价 · 待回函'}
                              </span>
                            </button>
                          </div>
                        ) : null}

                        {showClarification ? (
                          <div className="rail-tree-group">
                            {!rd.writable || !canWrite || !showPrice ? (
                              <div className="px-2 py-1 text-xs text-slate-500">
                                本轮待办 {rd.openClarificationCount} 项（只读）
                              </div>
                            ) : (
                              <button
                                type="button"
                                className="rail-todo flex h-7 w-fit items-center px-2 text-xs hover:underline"
                                onClick={() => onQuickClarify(rd, true)}
                              >
                                本轮待办 {rd.openClarificationCount} 项
                              </button>
                            )}
                          </div>
                        ) : null}
                      </div>
                    );
                  })() : null}
                </div>
              );
            })}
          </div>
        ) : null}
      </div>
    );
  };

  return (
    <aside className="no-print flex w-full shrink-0 flex-col bg-transparent md:sticky md:top-[50px] md:max-h-[calc(100dvh-58px)] md:w-[276px] xl:w-[300px]">
      {/* 独立顶部工具条：搜索 + 状态筛选 + 发起询价，下方每家供应商为完全独立的卡片与外部结构线层级树 */}
      <div className="shrink-0 space-y-1.5 bg-[var(--m-canvas)] pb-2">
        <div className="flex items-center gap-1.5">
          <div className="relative min-w-0 flex-1">
            <Search className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-slate-400" />
            <Input
              className={`h-7 border-slate-200/95 bg-white pl-7 text-xs shadow-[0_1px_2px_rgba(15,23,42,0.03)] transition-colors ${
                search ? 'pr-6' : 'pr-2'
              }`}
              placeholder={`搜厂家 (${activeAll.length})`}
              value={search}
              onChange={(e: React.ChangeEvent<HTMLInputElement>) => {
                setSearch(e.target.value);
                setExpandedSups({});
              }}
            />
            {search ? (
              <button
                type="button"
                aria-label="清空厂家搜索"
                onClick={() => {
                  setSearch('');
                  setExpandedSups({});
                }}
                className="absolute right-1 top-1 grid size-5 place-items-center rounded text-slate-400 hover:bg-slate-100 hover:text-slate-700"
              >
                <X className="h-3 w-3" />
              </button>
            ) : null}
          </div>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                aria-label="按报价状态筛选供应商"
                title={`状态筛选：全部 ${activeAll.length} · 已报价 ${quotedCount} · 待回函 ${waitingCount}`}
                className={`relative inline-flex h-7 shrink-0 items-center gap-1 rounded-md border px-1.5 text-xs font-medium shadow-[0_1px_2px_rgba(15,23,42,0.03)] transition-colors ${
                  statusFilter !== 'all'
                    ? 'border-blue-200 bg-blue-50 text-[var(--m-accent)]'
                    : 'border-slate-200/95 bg-white text-slate-600 hover:bg-slate-50 hover:text-slate-900'
                }`}
              >
                <SlidersHorizontal className="h-3.5 w-3.5" />
                {statusFilter === 'quoted' ? (
                  <span>已报</span>
                ) : statusFilter === 'waiting' ? (
                  <span>待回</span>
                ) : null}
                {statusFilter === 'all' && waitingCount > 0 ? (
                  <span className="h-1.5 w-1.5 rounded-full bg-amber-500" />
                ) : null}
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-40 text-xs">
              <DropdownMenuItem onSelect={() => setStatusFilter('all')}>
                <span>全部供应商</span>
                <span className="ml-auto tabular-nums text-slate-500">{activeAll.length}</span>
                {statusFilter === 'all' ? (
                  <Check className="ml-1 h-3.5 w-3.5 text-[var(--m-accent)]" />
                ) : null}
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => setStatusFilter('quoted')}>
                <span>已报价</span>
                <span className="ml-auto tabular-nums text-slate-500">{quotedCount}</span>
                {statusFilter === 'quoted' ? (
                  <Check className="ml-1 h-3.5 w-3.5 text-[var(--m-accent)]" />
                ) : null}
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => setStatusFilter('waiting')}>
                <span>待回函</span>
                <span className="ml-auto tabular-nums text-slate-500">{waitingCount}</span>
                {statusFilter === 'waiting' ? (
                  <Check className="ml-1 h-3.5 w-3.5 text-[var(--m-accent)]" />
                ) : null}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
          {canWrite ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-7 shrink-0 border-slate-200/95 bg-white px-2 text-xs text-slate-700 shadow-[0_1px_2px_rgba(15,23,42,0.03)] hover:border-blue-200 hover:bg-blue-50/70 hover:text-[var(--m-graphite-dark)]"
              title={hasInviteDraft ? '继续编辑未完成的发询草稿' : '发起新的询价'}
              aria-label={hasInviteDraft ? '继续发询草稿' : '发起新的询价'}
              onClick={onOpenInvite}
            >
              <Plus className="h-3.5 w-3.5" />
              {hasInviteDraft ? (
                <span className="inline-flex items-center gap-1">
                  <span>草稿</span>
                  <span className="h-1.5 w-1.5 rounded-full bg-amber-500" aria-hidden="true" />
                </span>
              ) : (
                <span className="ml-0.5 hidden xl:inline">询价</span>
              )}
            </Button>
          ) : null}
        </div>
      </div>

      {/* 可滚动独立供应商卡片列表（展开时直接从卡片下方以结构线逐层缩进展开，不包外框） */}
      <div className="min-h-0 flex-1 space-y-2 overflow-y-auto pb-2 pr-0.5">
        {activeNodes.length === 0 && eliminatedNodes.length === 0 ? (
          <div className="rounded-xl border border-dashed border-slate-300 bg-white p-5 text-center text-xs text-slate-500">
            {canWrite ? '没有匹配的供应商，点上方「+ 询价」发起记录。' : '没有匹配的供应商。'}
          </div>
        ) : (
          activeNodes.map((node: WorkbenchSupplierNodeDto) =>
            renderSupplierNode(node, false),
          )
        )}

        {/* 已淘汰变灰折叠区（保留历史档案，直接一键恢复） */}
        {eliminatedNodes.length > 0 ? (
          <div className="mt-2 border-t border-slate-200/80 pt-2">
            <button
              type="button"
              onClick={() => setShowEliminated((v: boolean) => !v)}
              className="flex w-full items-center justify-between rounded-lg px-2 py-1.5 text-xs font-medium text-slate-500 hover:bg-slate-200/60 hover:text-slate-700"
            >
              <span className="inline-flex items-center gap-1.5">
                {showEliminated ? (
                  <ChevronDown className="h-3.5 w-3.5" />
                ) : (
                  <ChevronRight className="h-3.5 w-3.5" />
                )}
                <span>已淘汰（{eliminatedNodes.length} 家 · 保留档案）</span>
              </span>
            </button>
            {showEliminated ? (
              <div className="mt-1.5 space-y-2">
                {eliminatedNodes.map((node: WorkbenchSupplierNodeDto) =>
                  renderSupplierNode(node, true),
                )}
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
    </aside>
  );
};
