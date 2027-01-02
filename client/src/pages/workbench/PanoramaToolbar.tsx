import React, { useState } from 'react';
import {
  ChevronLeft,
  ChevronRight,
  Download,
  HelpCircle,
  Lock,
  MoreHorizontal,
  PhoneCall,
  Printer,
  Search,
  SlidersHorizontal,
  X,
} from 'lucide-react';
import { PaneControls } from './PaneControls';
import { Button } from '@client/src/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from '@client/src/components/ui/dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@client/src/components/ui/dropdown-menu';
import { Input } from '@client/src/components/ui/input';
import { Popover, PopoverContent, PopoverTrigger } from '@client/src/components/ui/popover';
import { formatCleanAmountNoSymbol, formatCurrencyPrefix } from '@client/src/utils/format';
import { tryParseMinorBigInt, type ProjectBudgetSummary } from '@shared/api.interface';
import type { BudgetQuickFilter, PanoramaBudgetExportState } from './PanoramaBudgetView';

export interface PanoramaToolbarProps {
  isFullscreen: boolean;
  canViewPrice: boolean;
  canLock: boolean;
  currency: string;
  budget: ProjectBudgetSummary;
  displayedCount: number;
  baseCount: number;
  selectedVendorCount: number;
  totalVendorCount: number;
  scopeLabel: string;
  isDefaultProjectScope: boolean;
  search: string;
  searchInputRef: React.RefObject<HTMLInputElement | null>;
  filterOpen: boolean;
  onFilterOpenChange: (open: boolean) => void;
  quickFilter: BudgetQuickFilter;
  onQuickFilterChange: (next: BudgetQuickFilter) => void;
  onSearchChange: (next: string) => void;
  onResetFilters: () => void;
  displayUnit: 'wan' | 'yuan';
  onDisplayUnitChange: (next: 'wan' | 'yuan') => void;
  summaryOnly: boolean;
  onSummaryOnlyChange: (next: boolean) => void;
  excludeMajor: boolean;
  onExcludeMajorChange: (next: boolean) => void;
  preferLocked: boolean;
  onPreferLockedChange: (next: boolean) => void;
  includeEstimates: boolean;
  onIncludeEstimatesChange: (next: boolean) => void;
  followLoading: boolean;
  metaLoading: boolean;
  metaError: boolean;
  onRetryMeta?: () => void;
  pickedCount: number;
  onlyPicked: boolean;
  onTogglePickedFilter: () => void;
  onClearPicked: () => void;
  onLockPicked: () => void;
  onLockScope: () => void;
  isExportingBudget: boolean;
  exportDisabled: boolean;
  onExportBudget: (opts: PanoramaBudgetExportState) => void;
  onOpenFollow?: () => void;
  onToggleFullscreen: (next: boolean) => void;
  onPrint: () => void;
  zoomControl: React.ReactNode;
  renderScopePanel: () => React.ReactNode;
  renderVendorPanel: () => React.ReactNode;
}

function formatKpiAmount(
  minorStr: string | null | undefined,
  minorUnit: number,
  displayUnit: 'wan' | 'yuan',
  currency: string,
  withPrefix = false,
): string {
  const big = tryParseMinorBigInt(minorStr);
  if (big === null) return '—';
  const prefix = withPrefix ? formatCurrencyPrefix(currency) : '';
  if (displayUnit === 'wan') {
    const shift = minorUnit + 4;
    const scale = 10n ** BigInt(shift);
    const isNeg = big < 0n;
    const abs = isNeg ? -big : big;
    const rounded2 = (abs * 100n + scale / 2n) / scale;
    const intPart = (rounded2 / 100n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    const fracPart = (rounded2 % 100n).toString().padStart(2, '0');
    return `${isNeg ? '-' : ''}${prefix}${intPart}.${fracPart}`;
  }
  return `${prefix}${formatCleanAmountNoSymbol(minorStr, minorUnit)}`;
}

const FILTER_LABELS: Record<BudgetQuickFilter, string> = {
  all: '全部',
  uninvited: '未发询',
  waiting: '待回函',
  single: '独报',
  multi: '多家报',
  locked: '已定标',
  high_spread: '价差≥30%',
  single_issue: '重大偏差',
  estimated: '含预估',
};

export const PanoramaToolbar: React.FC<PanoramaToolbarProps> = ({
  isFullscreen,
  canViewPrice,
  canLock,
  currency,
  budget,
  displayedCount,
  baseCount,
  selectedVendorCount,
  totalVendorCount,
  scopeLabel,
  isDefaultProjectScope,
  search,
  searchInputRef,
  filterOpen,
  onFilterOpenChange,
  quickFilter,
  onQuickFilterChange,
  onSearchChange,
  onResetFilters,
  displayUnit,
  onDisplayUnitChange,
  summaryOnly,
  onSummaryOnlyChange,
  excludeMajor,
  onExcludeMajorChange,
  preferLocked,
  onPreferLockedChange,
  includeEstimates,
  onIncludeEstimatesChange,
  followLoading,
  metaLoading,
  metaError,
  onRetryMeta,
  pickedCount,
  onlyPicked,
  onTogglePickedFilter,
  onClearPicked,
  onLockPicked,
  onLockScope,
  isExportingBudget,
  exportDisabled,
  onExportBudget,
  onOpenFollow,
  onToggleFullscreen,
  onPrint,
  zoomControl,
  renderScopePanel,
  renderVendorPanel,
}) => {
  const [filterView, setFilterView] = useState<'main' | 'scope' | 'vendors'>('main');
  const [displayOpen, setDisplayOpen] = useState(false);
  const [legendOpen, setLegendOpen] = useState(false);

  const counts = budget.totals.counts;
  const minorUnit = budget.minorUnit;
  const unitLabel = displayUnit === 'wan' ? '万元' : '元';
  const hasLockedAny = counts.locked > 0;
  const hasEstimatedAny = counts.estimated > 0;
  const estimateAmountBig = tryParseMinorBigInt(budget.totals.estimateAmountMinor) ?? 0n;

  const unquotedActual = counts.uninvited + counts.invitedWaiting;
  const extraGapFromExclusion = Math.max(0, counts.unpricedGap - unquotedActual);
  const hasActiveFilter =
    quickFilter !== 'all' || Boolean(search.trim()) || !isDefaultProjectScope || selectedVendorCount < totalVendorCount;

  const hasNonDefaultDisplay =
    displayUnit !== 'wan' || excludeMajor || (hasLockedAny && !preferLocked) || (hasEstimatedAny && !includeEstimates);

  const waitingDetailLabel =
    counts.overdueWaiting <= 0
      ? `待回 ${counts.invitedWaiting}`
      : counts.overdueWaiting >= counts.invitedWaiting
        ? `待回 ${counts.invitedWaiting} · 全逾`
        : `待回 ${counts.invitedWaiting} · 逾${counts.overdueWaiting}`;

  const activeFilterSummary =
    quickFilter !== 'all'
      ? `${FILTER_LABELS[quickFilter]} ${displayedCount}`
      : search.trim()
        ? `搜：${search.trim()}`
        : !isDefaultProjectScope
          ? `${scopeLabel}`
          : selectedVendorCount < totalVendorCount
            ? `${selectedVendorCount}/${totalVendorCount}家`
            : '';

  const handleFilterPopoverChange = (next: boolean) => {
    onFilterOpenChange(next);
    if (!next) setFilterView('main');
  };

  const kpiBlock = canViewPrice ? (
    <div className="pan-tb-kpi" aria-label="项目预算摘要">
      {metaError ? (
        <button
          type="button"
          onClick={onRetryMeta}
          className="text-xs font-medium text-m-danger hover:underline"
        >
          补充数据加载异常，点此重试
        </button>
      ) : (
        <>
          <span className="pan-tb-kpi-item">
            <span className="text-m-muted">最低</span>
            <span className="text-m-body font-medium tabular-nums">
              {formatKpiAmount(budget.totals.minMinor, minorUnit, displayUnit, currency)}
            </span>
          </span>
          <span className="pan-tb-kpi-item pan-tb-kpi-main">
            <span className="text-m-muted">预算</span>
            <strong className="text-m-ink font-semibold tabular-nums">
              {formatKpiAmount(budget.totals.budgetMinor, minorUnit, displayUnit, currency, true)}
            </strong>
          </span>
          <span className="pan-tb-kpi-item">
            <span className="text-m-muted">最高</span>
            <span className="text-m-body font-medium tabular-nums">
              {formatKpiAmount(budget.totals.maxMinor, minorUnit, displayUnit, currency)}
            </span>
            <span className="text-m-muted">{unitLabel}</span>
          </span>

          {/* 严格区分「未报价」与「剔除偏差后的待补价」，绝不误标已报项为未报 */}
          {counts.unpricedGap > 0 && (
            <button
              type="button"
              onClick={() => {
                const targetFilter: BudgetQuickFilter =
                  extraGapFromExclusion > 0
                    ? 'single_issue'
                    : counts.invitedWaiting > 0
                      ? 'waiting'
                      : 'uninvited';
                onQuickFilterChange(quickFilter === targetFilter ? 'all' : targetFilter);
              }}
              className="pan-tb-gap-btn tabular-nums"
              title={
                extraGapFromExclusion > 0
                  ? `含 ${unquotedActual} 项未报 + ${extraGapFromExclusion} 项剔除重大偏差后暂无可用预算价（点击定位）`
                  : `${counts.unpricedGap} 项尚无报价（点击快速筛选）`
              }
            >
              {extraGapFromExclusion > 0
                ? `${counts.unpricedGap}项待补价`
                : `${counts.unpricedGap}项未报`}
            </button>
          )}

          {/* 口径非默认时必须在预算数字旁明示，避免误拿口径不同的数字汇报 */}
          {excludeMajor && (
            <span className="pan-tb-rule-tag">已剔大偏差</span>
          )}
          {hasLockedAny && !preferLocked && (
            <span className="pan-tb-rule-tag">纯市场</span>
          )}
          {includeEstimates && estimateAmountBig > 0n && (
            <span className="pan-tb-est-tag tabular-nums">
              含估 {formatKpiAmount(budget.totals.estimateAmountMinor, minorUnit, displayUnit, currency)}
            </span>
          )}
          {hasEstimatedAny && !includeEstimates && (
            <span className="pan-tb-rule-tag">仅实报</span>
          )}
          {metaLoading && (
            <span className="text-xs text-m-hint">同步中…</span>
          )}
        </>
      )}
    </div>
  ) : (
    <div className="pan-tb-kpi" aria-label="覆盖摘要">
      <span className="text-m-body tabular-nums">
        共 {counts.total} 项 · 已报 {counts.total - unquotedActual} ·{' '}
        <span className={counts.overdueWaiting > 0 ? 'text-m-danger font-medium' : 'text-m-muted'}>
          {followLoading ? `未报 ${unquotedActual}` : waitingDetailLabel}
        </span>
      </span>
    </div>
  );

  return (
    <div className={isFullscreen ? 'pan-tb-shell pan-tb-full no-print' : 'pan-tb-shell no-print'}>
      <div className="pan-tb-row">
        {/* 左区：统一搜索与筛选 + 唯一范围计数（不再拆分全景切换钮） */}
        <div className="pan-tb-left">
          <Popover open={filterOpen} onOpenChange={handleFilterPopoverChange}>
            <PopoverTrigger asChild>
              <button
                type="button"
                aria-pressed={hasActiveFilter}
                className="pan-tb-btn"
                title="搜索设备、调整范围/厂家或按报价状态筛选（快捷键 /）"
              >
                <Search className="w-3.5 h-3.5 text-m-muted shrink-0" />
                <span>筛选</span>
                {hasActiveFilter && <span className="pb-dot pb-dot-accent" aria-hidden="true" />}
              </button>
            </PopoverTrigger>
            <PopoverContent
              align="start"
              collisionPadding={12}
              onOpenAutoFocus={(e) => {
                if (filterView !== 'main') e.preventDefault();
              }}
              className="w-[min(360px,94vw)] max-h-[min(74dvh,560px)] flex flex-col overflow-hidden p-0 bg-white border-m-border text-xs"
            >
              {filterView === 'main' ? (
                <>
                  <div className="p-2.5 border-b border-m-border">
                    <div className="relative flex items-center">
                      <Search className="w-3.5 h-3.5 text-m-muted absolute left-2.5 pointer-events-none" />
                      <Input
                        ref={searchInputRef}
                        value={search}
                        onChange={(e) => onSearchChange(e.target.value)}
                        placeholder="搜设备编号、名称或型号（快捷键 /）"
                        aria-label="搜索设备"
                        className="h-8 pl-8 pr-7 text-xs"
                      />
                      {search && (
                        <button
                          type="button"
                          aria-label="清除搜索"
                          onClick={() => onSearchChange('')}
                          className="absolute right-1.5 grid size-5 place-items-center rounded text-m-muted hover:bg-m-hover hover:text-m-ink"
                        >
                          <X className="w-3 h-3" />
                        </button>
                      )}
                    </div>
                  </div>

                  <div className="min-h-0 flex-1 overflow-y-auto p-2 space-y-2.5">
                    <div className="space-y-0.5">
                      <div className="px-2 py-0.5 text-xs font-medium text-m-muted">
                        查看范围（影响预算统计）
                      </div>
                      <button
                        type="button"
                        onClick={() => setFilterView('scope')}
                        className="flex w-full items-center justify-between rounded px-2 py-1.5 text-left hover:bg-m-hover"
                      >
                        <span className="text-m-body">设备范围</span>
                        <span className="inline-flex items-center gap-1 text-m-ink font-medium tabular-nums">
                          <span className="truncate max-w-[160px]">{scopeLabel}</span>
                          <span className="text-m-muted font-normal">{baseCount}项</span>
                          <ChevronRight className="w-3.5 h-3.5 text-m-muted" />
                        </span>
                      </button>
                      <button
                        type="button"
                        onClick={() => setFilterView('vendors')}
                        className="flex w-full items-center justify-between rounded px-2 py-1.5 text-left hover:bg-m-hover"
                      >
                        <span className="text-m-body">参与厂家</span>
                        <span className="inline-flex items-center gap-1 text-m-ink font-medium tabular-nums">
                          <span>
                            {selectedVendorCount === totalVendorCount
                              ? `全部 ${totalVendorCount} 家`
                              : `已选 ${selectedVendorCount}/${totalVendorCount} 家`}
                          </span>
                          <ChevronRight className="w-3.5 h-3.5 text-m-muted" />
                        </span>
                      </button>
                    </div>

                    <div className="border-t border-m-border pt-2 space-y-0.5">
                      <div className="px-2 py-0.5 text-xs font-medium text-m-muted">
                        报价覆盖（仅定位设备，不改项目总盘）
                      </div>
                      {[
                        { key: 'all' as BudgetQuickFilter, label: '全部设备', count: counts.total, tone: 'text-m-ink' },
                        ...(counts.invitedWaiting > 0
                          ? [
                              {
                                key: 'waiting' as BudgetQuickFilter,
                                label:
                                  counts.overdueWaiting > 0
                                    ? counts.overdueWaiting >= counts.invitedWaiting
                                      ? '已询待回（全部逾期）'
                                      : `已询待回（含逾期 ${counts.overdueWaiting}）`
                                    : '已询待回',
                                count: counts.invitedWaiting,
                                tone: counts.overdueWaiting > 0 ? 'text-m-danger font-semibold' : 'text-m-pending font-semibold',
                              },
                            ]
                          : []),
                        ...(!followLoading && counts.uninvited > 0
                          ? [
                              {
                                key: 'uninvited' as BudgetQuickFilter,
                                label: '尚未发询',
                                count: counts.uninvited,
                                tone: 'text-m-danger font-semibold',
                              },
                            ]
                          : []),
                        ...(counts.singleQuoted > 0
                          ? [
                              {
                                key: 'single' as BudgetQuickFilter,
                                label: '独报（仅 1 家）',
                                count: counts.singleQuoted,
                                tone: 'text-m-pending font-semibold',
                              },
                            ]
                          : []),
                        { key: 'multi' as BudgetQuickFilter, label: '多家报价', count: counts.multiQuoted, tone: 'text-m-body' },
                        ...(counts.locked > 0
                          ? [
                              {
                                key: 'locked' as BudgetQuickFilter,
                                label: '已定标锁定',
                                count: counts.locked,
                                tone: 'text-m-positive font-semibold',
                              },
                            ]
                          : []),
                      ].map((row) => (
                        <button
                          key={row.key}
                          type="button"
                          aria-pressed={quickFilter === row.key}
                          onClick={() => {
                            onQuickFilterChange(quickFilter === row.key && row.key !== 'all' ? 'all' : row.key);
                            handleFilterPopoverChange(false);
                          }}
                          className={`flex w-full items-center justify-between rounded px-2 py-1.5 text-left ${
                            quickFilter === row.key ? 'bg-m-selected font-semibold text-m-ink' : 'hover:bg-m-hover text-m-body'
                          }`}
                        >
                          <span>{row.label}</span>
                          <span className={`tabular-nums ${row.tone}`}>{row.count}</span>
                        </button>
                      ))}
                    </div>

                    {canViewPrice && (counts.highSpread > 0 || counts.singleLineIssue > 0 || counts.estimated > 0) && (
                      <div className="border-t border-m-border pt-2 space-y-0.5">
                        <div className="px-2 py-0.5 text-xs font-medium text-m-muted">重点关注</div>
                        {counts.highSpread > 0 && (
                          <button
                            type="button"
                            aria-pressed={quickFilter === 'high_spread'}
                            onClick={() => {
                              onQuickFilterChange(quickFilter === 'high_spread' ? 'all' : 'high_spread');
                              handleFilterPopoverChange(false);
                            }}
                            className={`flex w-full items-center justify-between rounded px-2 py-1.5 text-left ${
                              quickFilter === 'high_spread' ? 'bg-m-selected font-semibold text-m-ink' : 'hover:bg-m-hover text-m-body'
                            }`}
                          >
                            <span>高低价差 ≥30%</span>
                            <span className="tabular-nums text-m-pending font-semibold">{counts.highSpread}</span>
                          </button>
                        )}
                        {counts.singleLineIssue > 0 && (
                          <button
                            type="button"
                            aria-pressed={quickFilter === 'single_issue'}
                            onClick={() => {
                              onQuickFilterChange(quickFilter === 'single_issue' ? 'all' : 'single_issue');
                              handleFilterPopoverChange(false);
                            }}
                            className={`flex w-full items-center justify-between rounded px-2 py-1.5 text-left ${
                              quickFilter === 'single_issue' ? 'bg-m-selected font-semibold text-m-ink' : 'hover:bg-m-hover text-m-body'
                            }`}
                          >
                            <span>含单行重大偏差</span>
                            <span className="tabular-nums text-m-danger font-semibold">{counts.singleLineIssue}</span>
                          </button>
                        )}
                        {counts.estimated > 0 && (
                          <button
                            type="button"
                            aria-pressed={quickFilter === 'estimated'}
                            onClick={() => {
                              onQuickFilterChange(quickFilter === 'estimated' ? 'all' : 'estimated');
                              handleFilterPopoverChange(false);
                            }}
                            className={`flex w-full items-center justify-between rounded px-2 py-1.5 text-left ${
                              quickFilter === 'estimated' ? 'bg-m-selected font-semibold text-m-ink' : 'hover:bg-m-hover text-m-body'
                            }`}
                          >
                            <span>已填内部预估价</span>
                            <span className="tabular-nums text-m-body">{counts.estimated}</span>
                          </button>
                        )}
                      </div>
                    )}
                  </div>

                  {hasActiveFilter && (
                    <div className="shrink-0 flex items-center justify-between border-t border-m-border bg-m-subheader px-3 py-2">
                      <span className="text-m-muted tabular-nums">
                        当前显示 {displayedCount}/{baseCount} 项
                      </span>
                      <button
                        type="button"
                        onClick={() => {
                          onResetFilters();
                          handleFilterPopoverChange(false);
                        }}
                        className="text-m-accent font-medium hover:underline"
                      >
                        清除筛选
                      </button>
                    </div>
                  )}
                </>
              ) : (
                <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
                  <div className="shrink-0 flex items-center gap-1.5 border-b border-m-border bg-m-subheader px-2.5 py-2">
                    <button
                      type="button"
                      onClick={() => setFilterView('main')}
                      className="inline-flex items-center gap-0.5 text-m-body font-medium hover:text-m-ink"
                    >
                      <ChevronLeft className="w-3.5 h-3.5" />
                      <span>返回筛选</span>
                    </button>
                    <span className="text-m-muted ml-auto">
                      {filterView === 'scope' ? '选择设备范围' : '选择参与厂家'}
                    </span>
                  </div>
                  <div className="min-h-0 flex-1 overflow-y-auto">
                    {filterView === 'scope' ? renderScopePanel() : renderVendorPanel()}
                  </div>
                </div>
              )}
            </PopoverContent>
          </Popover>

          {activeFilterSummary ? (
            <button
              type="button"
              onClick={onResetFilters}
              className="pan-tb-active-chip"
              title="点击清除当前筛选"
            >
              <span className="truncate max-w-[116px]">{activeFilterSummary}</span>
              <X className="w-3 h-3 shrink-0" />
            </button>
          ) : (
            <span className="pan-tb-meta tabular-nums">
              {baseCount}项 · {selectedVendorCount}家
            </span>
          )}

          {/* 选中设备后才出现的上下文批量操作 */}
          {pickedCount > 0 && (
            <div className="pan-tb-picked" role="group" aria-label="已选设备批量操作">
              <span className="font-semibold tabular-nums">选{pickedCount}</span>
              <button type="button" aria-pressed={onlyPicked} onClick={onTogglePickedFilter}>
                {onlyPicked ? '全部' : '只看'}
              </button>
              <button type="button" onClick={onClearPicked}>
                清选
              </button>
              {canLock && (
                <button type="button" onClick={onLockPicked}>
                  锁定
                </button>
              )}
            </div>
          )}
        </div>

        {/* 中区（桌面单行居中展示预算数字，平板换行到独立次行） */}
        <div className="pan-tb-center-desktop">{kpiBlock}</div>

        {/* 右区：口径 + 导出 + | + 右侧锚定一体化缩放条（与细比完全同位，零位移）+ 全屏 + 更多 */}
        <div className="pan-tb-right">
          <button
            type="button"
            className="pan-tb-btn pan-tb-tablet-only"
            onClick={() => onSummaryOnlyChange(!summaryOnly)}
          >
            {summaryOnly ? '看各厂' : '只看汇总'}
          </button>

          <Popover open={displayOpen} onOpenChange={setDisplayOpen}>
            <PopoverTrigger asChild>
              <button
                type="button"
                aria-pressed={hasNonDefaultDisplay || summaryOnly}
                className="pan-tb-btn"
                title="调整金额单位、厂家列显隐与预算计算口径"
              >
                <SlidersHorizontal className="w-3.5 h-3.5 text-m-muted shrink-0" />
                <span>口径</span>
                {hasNonDefaultDisplay && <span className="pb-dot pb-dot-accent" aria-hidden="true" />}
              </button>
            </PopoverTrigger>
            <PopoverContent align="end" collisionPadding={12} className="w-72 p-3 bg-white border-m-border text-xs space-y-3">
              <div className="space-y-2">
                <div className="font-semibold text-m-ink">显示</div>
                {canViewPrice && (
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-m-body">金额单位</span>
                    <div className="pan-mode-seg" role="group" aria-label="金额单位">
                      <button
                        type="button"
                        aria-pressed={displayUnit === 'wan'}
                        className="pan-mode-btn"
                        onClick={() => onDisplayUnitChange('wan')}
                      >
                        万元
                      </button>
                      <button
                        type="button"
                        aria-pressed={displayUnit === 'yuan'}
                        className="pan-mode-btn"
                        onClick={() => onDisplayUnitChange('yuan')}
                      >
                        元
                      </button>
                    </div>
                  </div>
                )}
                <label className="flex items-center justify-between gap-2 cursor-pointer py-0.5">
                  <span className="text-m-body">展开各厂家报价列</span>
                  <input
                    type="checkbox"
                    className="size-4 accent-zinc-900"
                    checked={!summaryOnly}
                    onChange={(e) => onSummaryOnlyChange(!e.target.checked)}
                  />
                </label>
              </div>

              {canViewPrice && (
                <div className="border-t border-m-border pt-2.5 space-y-2">
                  <div className="font-semibold text-m-ink">预算口径</div>
                  <label className="flex items-start justify-between gap-2 cursor-pointer py-0.5">
                    <span className="min-w-0">
                      <span className="block text-m-body">已定标优先按成交价</span>
                      <span className="block text-m-muted">关闭后全部按市场中位试算</span>
                    </span>
                    <input
                      type="checkbox"
                      className="size-4 mt-0.5 shrink-0 accent-zinc-900"
                      checked={preferLocked}
                      onChange={(e) => onPreferLockedChange(e.target.checked)}
                    />
                  </label>
                  <label className="flex items-start justify-between gap-2 cursor-pointer py-0.5">
                    <span className="min-w-0">
                      <span className="block text-m-body">未报价计入内部预估</span>
                      <span className="block text-m-muted">厂家正式回函后自动按实报算</span>
                    </span>
                    <input
                      type="checkbox"
                      className="size-4 mt-0.5 shrink-0 accent-zinc-900"
                      checked={includeEstimates}
                      onChange={(e) => onIncludeEstimatesChange(e.target.checked)}
                    />
                  </label>
                  <label className="flex items-start justify-between gap-2 cursor-pointer py-0.5">
                    <span className="min-w-0">
                      <span className="block text-m-body">剔除单行重大偏差报价</span>
                      <span className="block text-m-muted">仅剔规格缩容/过期等单行问题，不误杀已让重报</span>
                    </span>
                    <input
                      type="checkbox"
                      className="size-4 mt-0.5 shrink-0 accent-zinc-900"
                      checked={excludeMajor}
                      onChange={(e) => onExcludeMajorChange(e.target.checked)}
                    />
                  </label>
                </div>
              )}

              {(hasNonDefaultDisplay || summaryOnly) && (
                <div className="border-t border-m-border pt-2 flex justify-end">
                  <button
                    type="button"
                    onClick={() => {
                      onDisplayUnitChange('wan');
                      onExcludeMajorChange(false);
                      onPreferLockedChange(true);
                      onIncludeEstimatesChange(true);
                      onSummaryOnlyChange(false);
                    }}
                    className="text-m-accent hover:underline"
                  >
                    恢复默认
                  </button>
                </div>
              )}
            </PopoverContent>
          </Popover>

          {canViewPrice && (
            <Button
              type="button"
              size="sm"
              disabled={isExportingBudget || exportDisabled || metaLoading || metaError}
              onClick={() =>
                onExportBudget({
                  displayUnit,
                  excludeSingleLineMajorDeviation: excludeMajor,
                  preferLocked,
                  includeEstimates,
                })
              }
              className="pan-tb-export"
            >
              <Download className="w-3.5 h-3.5 mr-1 shrink-0" />
              <span>{isExportingBudget ? '导出中…' : '导出预算'}</span>
            </Button>
          )}

          <span className="cmp-bar-sep cmp-midfreq" />

          {/* 与细比共享完全一致的右侧锚定簇：一体化缩放条 + 全屏 + 更多 */}
          {zoomControl}

          {!isFullscreen && (
            <div className="cmp-midfreq">
              <PaneControls expanded={false} change={onToggleFullscreen} name="比价表" />
            </div>
          )}

          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                aria-label="更多操作"
                title="更多操作（跟进 / 打印 / 锁定 / 表格说明）"
                className="cmp-icon-btn"
              >
                <MoreHorizontal className="w-4 h-4" />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-48 bg-white">
              {onOpenFollow && (
                <DropdownMenuItem onClick={onOpenFollow} className="text-xs gap-2">
                  <PhoneCall className="w-3.5 h-3.5" />
                  <span>项目询价跟进</span>
                </DropdownMenuItem>
              )}
              <DropdownMenuItem onClick={onPrint} className="text-xs gap-2">
                <Printer className="w-3.5 h-3.5" />
                <span>打印 / 另存 PDF</span>
              </DropdownMenuItem>
              {canLock && (
                <DropdownMenuItem
                  disabled={selectedVendorCount === 0 || baseCount === 0}
                  onClick={onLockScope}
                  className="text-xs gap-2"
                >
                  <Lock className="w-3.5 h-3.5" />
                  <span>锁定采购结果</span>
                </DropdownMenuItem>
              )}
              <DropdownMenuSeparator />
              <DropdownMenuItem onClick={() => setLegendOpen(true)} className="text-xs gap-2">
                <HelpCircle className="w-3.5 h-3.5" />
                <span>表格与图例说明</span>
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>

          {isFullscreen && <PaneControls expanded change={onToggleFullscreen} name="比价表" />}
        </div>
      </div>

      {/* 平板 / 窄屏独立预算摘要行（不放按钮，最多 1.5 层） */}
      <div className="pan-tb-kpi-mobile">{kpiBlock}</div>

      <Dialog open={legendOpen} onOpenChange={setLegendOpen}>
        <DialogContent className="max-w-md bg-white text-xs space-y-2.5">
          <DialogHeader>
            <DialogTitle className="text-sm font-semibold text-m-ink">全景预算表说明</DialogTitle>
          </DialogHeader>
          <div className="space-y-2 text-m-body leading-relaxed">
            <p>
              <strong className="text-m-ink">预算列口径</strong>：默认已定标取成交价、多家报取中位数、独报取实报价、未报价按需计入内部参考预估（标 <span className="text-m-pending">估</span>）；点未报行 <span className="font-mono">＋</span> 可录内部预估。
            </p>
            <p>
              <strong className="text-m-ink">状态与催办</strong>：点状态列（如 <span className="text-m-danger">待回16</span>、<span className="text-m-pending">独报</span>）直接查看待回函厂家与逾期情况并去催办。
            </p>
            <p>
              <strong className="text-m-ink">单元格标记</strong>：<span className="text-m-positive font-semibold">绿字</span>为至少 2 家竞争中的最低价；<span className="inline-block pb-dot pb-dot-danger align-middle mx-0.5" />红点代表单行重大偏差；<span className="inline-block pb-dot pb-dot-pending align-middle mx-0.5" />陶点代表已让重报；点任意报价格直接跳回细比对应单元格。
            </p>
            <p>
              <strong className="text-m-ink">表底核对</strong>：点表底「附1 · 表外金额」可原位展开各厂表尾未分摊整包费或范围外金额，核对各厂原单封面全价。
            </p>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
};
