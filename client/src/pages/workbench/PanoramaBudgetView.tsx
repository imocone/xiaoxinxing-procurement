import React, { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import {
  ChevronDown,
  ChevronRight,
  ExternalLink,
  PhoneCall,
  Send,
  Trash2,
} from 'lucide-react';
import { toast } from 'sonner';
import * as api from '@client/src/api';
import { Button } from '@client/src/components/ui/button';
import { Input } from '@client/src/components/ui/input';
import { Popover, PopoverContent, PopoverTrigger } from '@client/src/components/ui/popover';
import {
  extractApiErrorMessage,
  formatCleanAmountNoSymbol,
  formatCurrencyPrefix,
  formatMinorInput,
  formatYuanClean,
} from '@client/src/utils/format';
import {
  tryParseMinorBigInt,
  type BudgetAssemblyGroupSummary,
  type BudgetItemSummary,
  type ComparisonMatrixRow,
  type ProjectBudgetSummary,
  type ProjectItemDto,
} from '@shared/api.interface';
import { originalQuote } from '@shared/quote-coverage';
import { formatRoundVersion, versionSourceHint } from '@shared/version-format';
import { describePanoramaPrice } from './comparison-helpers';
import type { VendorCoverage } from './coverage';
import { readIntegrityHold } from './quote-origin';

export type BudgetQuickFilter =
  | 'all'
  | 'uninvited'
  | 'waiting'
  | 'single'
  | 'multi'
  | 'locked'
  | 'high_spread'
  | 'single_issue'
  | 'estimated';

export interface PanoramaBudgetExportState {
  displayUnit: 'wan' | 'yuan';
  excludeSingleLineMajorDeviation: boolean;
  preferLocked: boolean;
  includeEstimates: boolean;
}

interface PanoramaBudgetViewProps {
  projectId: string;
  currency: string;
  canViewPrice: boolean;
  canWrite: boolean;
  items: ProjectItemDto[];
  displayedRows: ComparisonMatrixRow[];
  totalBaseCount: number;
  selected: VendorCoverage[];
  picked: string[];
  budget: ProjectBudgetSummary;
  displayUnit: 'wan' | 'yuan';
  summaryOnly: boolean;
  quickFilter: BudgetQuickFilter;
  followLoading?: boolean;
  scrollerRef: React.RefObject<HTMLDivElement | null>;
  onResetFilters: () => void;
  onTogglePick: (itemId: string) => void;
  onClearPicked: () => void;
  onDrillDown: (itemId?: string, vendorId?: string) => void;
  onOpenFollow?: () => void;
}

/** 精确按万元或元格式化金额（全程 BigInt，零浮点误差） */
function formatBudgetAmount(
  minorStr: string | null | undefined,
  minorUnit: number,
  displayUnit: 'wan' | 'yuan',
  currency: string,
  withPrefix = false,
): string {
  const big = tryParseMinorBigInt(minorStr);
  if (big === null) return '';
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
  const clean = formatCleanAmountNoSymbol(minorStr, minorUnit);
  return `${prefix}${clean}`;
}

function formatEstimateEditInput(
  minorStr: string | null | undefined,
  minorUnit: number,
  displayUnit: 'wan' | 'yuan',
): string {
  const big = tryParseMinorBigInt(minorStr);
  if (big === null) return '';
  if (displayUnit === 'wan') {
    const shift = minorUnit + 4;
    const scale = 10n ** BigInt(shift);
    const rounded4 = (big * 10000n + scale / 2n) / scale;
    const intPart = (rounded4 / 10000n).toString();
    const fracPart = (rounded4 % 10000n).toString().padStart(4, '0').replace(/0+$/, '');
    return fracPart ? `${intPart}.${fracPart}` : intPart;
  }
  return formatMinorInput(minorStr, minorUnit);
}

/** 将用户输入的万元文本无损转成元十进制文本（字符串小数点右移 4 位，零浮点误差） */
function wanTextToYuanDecimal(raw: string): string | null {
  const clean = raw.replace(/[,，\s]/g, '').trim();
  if (!/^\d+(?:\.\d+)?$/.test(clean)) return null;
  const [intPart, fracPart = ''] = clean.split('.');
  const padded = fracPart.padEnd(4, '0');
  const shiftedInt = (intPart + padded.slice(0, 4)).replace(/^0+(?=\d)/, '') || '0';
  const remFrac = padded.slice(4).replace(/0+$/, '');
  return remFrac ? `${shiftedInt}.${remFrac}` : shiftedInt;
}

/**
 * 项目内无冲突短编号（例如 QY-PSYX-ZDJ-P1 → P1、QY-LHF-PT-A2.01 → A2.01）：
 * 仅在项目内唯一且不冲突时启用短码，若发生重名则自动回退至更长后缀或完整编号，
 * 完整采购编号始终保留在悬停、详情、汇总模式、搜索与 Excel 导出中。
 */
function buildCompactItemCodeMap(items: ProjectItemDto[]): Map<string, string> {
  const active = items.filter((i) => i.status !== 'inactive');
  const candidates = new Map<string, string>();
  const freq = new Map<string, number>();

  for (const it of active) {
    const parts = it.itemCode.split('-').filter(Boolean);
    const tail = parts.length >= 4 ? parts.slice(3).join('-') : parts[parts.length - 1] ?? it.itemCode;
    const short = tail.length <= 7 ? tail : it.itemCode;
    candidates.set(it.id, short);
    freq.set(short, (freq.get(short) ?? 0) + 1);
  }

  const out = new Map<string, string>();
  for (const it of active) {
    const cand = candidates.get(it.id) ?? it.itemCode;
    if ((freq.get(cand) ?? 0) === 1) {
      out.set(it.id, cand);
    } else {
      const parts = it.itemCode.split('-').filter(Boolean);
      const fallback = parts.length >= 2 ? parts.slice(-2).join('-') : it.itemCode;
      out.set(it.id, fallback.length <= 10 ? fallback : it.itemCode);
    }
  }
  return out;
}

/**
 * 厂家单行表头防折行智能缩写（同项目内严格无碰撞）：
 * - <= 5 字保持原简称（如 海川重工、瑞丰重选、锐力机械）；
 * - > 5 字先去尾缀行业词（矿机/磁选/机械/设备/重工/选矿/机电/科技/环保/集团/公司）得清晰 4–5 字简称（如 华东天山矿机 → 华东天山、华中恒磁磁选 → 华中恒磁）；
 * - 若去尾缀仍重名或仍 > 5 字，则保留唯一区分词并由单行 ellipsis 兜底，悬停与点击完整保留全称。
 */
function buildCompactVendorHeaderMap(vendors: VendorCoverage[]): Map<string, string> {
  const SUFFIX_RE = /(?:有限责任公司|股份有限公司|有限公司|集团公司|矿山机械|选矿设备|磁选设备|重工机械|机械制造|矿机|磁选|选矿|机械|设备|重工|机电|科技|环保|集团|公司)$/;
  const candidates = new Map<string, string>();
  const freq = new Map<string, number>();

  for (const v of vendors) {
    const raw = v.name.trim();
    let short = raw;
    if (raw.length > 5) {
      const stripped = raw.replace(SUFFIX_RE, '').trim();
      if (stripped.length >= 3) {
        short = stripped;
      }
    }
    candidates.set(v.id, short);
    freq.set(short, (freq.get(short) ?? 0) + 1);
  }

  const out = new Map<string, string>();
  for (const v of vendors) {
    const cand = candidates.get(v.id) ?? v.name;
    out.set(v.id, (freq.get(cand) ?? 0) === 1 ? cand : v.name);
  }
  return out;
}

const EstimateEditorCell: React.FC<{
  projectId: string;
  currency: string;
  minorUnit: number;
  displayUnit: 'wan' | 'yuan';
  canWrite: boolean;
  item: BudgetItemSummary;
}> = ({ projectId, currency, minorUnit, displayUnit, canWrite, item }) => {
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [amountText, setAmountText] = useState('');
  const [noteText, setNoteText] = useState('');

  const handleOpenChange = (next: boolean) => {
    setOpen(next);
    if (next) {
      setAmountText(
        item.estimate
          ? formatEstimateEditInput(item.estimate.estimateMinor, minorUnit, displayUnit)
          : '',
      );
      setNoteText(item.estimate?.note ?? '');
    }
  };

  const saveMutation = useMutation({
    mutationFn: () => {
      const cleaned = amountText.replace(/[,，\s]/g, '').trim();
      const yuanDecimal =
        displayUnit === 'wan'
          ? wanTextToYuanDecimal(cleaned)
          : /^\d+(?:\.\d+)?$/.test(cleaned)
            ? cleaned
            : null;
      if (!yuanDecimal) {
        throw new Error(`请输入有效的${displayUnit === 'wan' ? '万元' : '元'}金额`);
      }
      return api.evaluation.upsertBudgetEstimate(projectId, item.projectItemId, {
        estimateDecimal: yuanDecimal,
        currency,
        minorUnit,
        note: noteText.trim() || null,
      });
    },
    retry: false,
    onSuccess: () => {
      toast.success(`已保存「${item.itemCode}」预估价`);
      setOpen(false);
      void queryClient.invalidateQueries({ queryKey: ['budget-estimates', projectId] });
    },
    onError: (err: unknown) => {
      toast.error(extractApiErrorMessage(err, '保存预估价失败'));
    },
  });

  const deleteMutation = useMutation({
    mutationFn: () => api.evaluation.deleteBudgetEstimate(projectId, item.projectItemId),
    retry: false,
    onSuccess: () => {
      toast.success(`已清除「${item.itemCode}」预估价`);
      setOpen(false);
      void queryClient.invalidateQueries({ queryKey: ['budget-estimates', projectId] });
    },
    onError: (err: unknown) => {
      toast.error(extractApiErrorMessage(err, '清除预估价失败'));
    },
  });

  const unitWord = displayUnit === 'wan' ? '万元' : '元';
  const mainAmountText =
    item.budgetMinor !== null
      ? formatBudgetAmount(item.budgetMinor, minorUnit, displayUnit, currency)
      : item.includedInHostOnly
        ? '含主机'
        : '';

  const sourceHint =
    item.budgetSource === 'locked'
      ? '已定标成交价'
      : item.budgetSource === 'estimate'
        ? `内部参考预估${item.estimate?.note ? `：${item.estimate.note}` : ''}`
        : item.budgetSource === 'single'
          ? '独家实报价'
          : item.budgetSource === 'median'
            ? '多厂市场中位数'
            : '';

  const content = (
    <span className="inline-flex items-baseline justify-end gap-1 w-full whitespace-nowrap">
      {item.budgetMinor === null && canWrite && !item.includedInHostOnly ? (
        <span className="pb-add-est" aria-hidden="true">＋</span>
      ) : (
        <>
          {item.budgetSource === 'estimate' && (
            <span className="text-m-pending font-normal">估</span>
          )}
          {item.budgetSource === 'locked' && (
            <span className="text-m-positive font-normal">定</span>
          )}
          <span
            className={
              item.budgetSource === 'locked'
                ? 'font-semibold text-m-positive'
                : item.budgetSource === 'estimate'
                  ? 'font-medium text-m-pending'
                  : item.budgetMinor !== null
                    ? 'font-semibold text-m-ink'
                    : 'text-m-hint'
            }
          >
            {mainAmountText || '—'}
          </span>
        </>
      )}
    </span>
  );

  if (!canWrite) {
    return (
      <div
        className="cmp-panorama-stat-cell"
        title={sourceHint ? `${sourceHint}${mainAmountText ? ` · ${mainAmountText}${unitWord}` : ''}` : undefined}
      >
        {content}
      </div>
    );
  }

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger asChild>
        <button
          type="button"
          className="cmp-panorama-stat-cell cmp-panorama-stat-btn"
          aria-label={
            item.budgetMinor === null
              ? `填写 ${item.itemCode} 内部参考预估价`
              : `编辑 ${item.itemCode} 内部参考预估价`
          }
          title={
            item.estimate
              ? `内部预估：${formatBudgetAmount(item.estimate.estimateMinor, minorUnit, displayUnit, currency)} ${unitWord}${item.estimate.note ? `（${item.estimate.note}）` : ''} · 点击修改`
              : sourceHint
                ? `${sourceHint} · 点击可填内部参考预估`
                : '点击填写内部参考预估价（厂家回函后自动改用实报）'
          }
        >
          {content}
        </button>
      </PopoverTrigger>
      <PopoverContent align="end" collisionPadding={12} className="w-72 p-3 bg-white border-m-border text-xs space-y-2.5">
        <div className="space-y-0.5">
          <div className="font-semibold text-m-ink">
            {item.itemCode} · 内部参考预估价
          </div>
          <div className="text-m-muted">
            仅看价同事可见，绝不混充厂家报价；正式回函入库后自动改用厂家实报。
          </div>
        </div>
        <div className="space-y-1">
          <label className="block text-m-body font-medium" htmlFor={`est-amt-${item.projectItemId}`}>
            预估总价（单位：{unitWord}，{currency}）
          </label>
          <Input
            id={`est-amt-${item.projectItemId}`}
            value={amountText}
            onChange={(e: React.ChangeEvent<HTMLInputElement>) => setAmountText(e.target.value)}
            onKeyDown={(e: React.KeyboardEvent<HTMLInputElement>) => {
              if (e.key === 'Enter' && !saveMutation.isPending) {
                e.preventDefault();
                saveMutation.mutate();
              }
            }}
            placeholder={displayUnit === 'wan' ? '例如：52' : '例如：520000'}
            className="h-8 text-xs tabular-nums"
          />
        </div>
        <div className="space-y-1">
          <label className="block text-m-body font-medium" htmlFor={`est-note-${item.projectItemId}`}>
            说明（选填）
          </label>
          <Input
            id={`est-note-${item.projectItemId}`}
            value={noteText}
            onChange={(e: React.ChangeEvent<HTMLInputElement>) => setNoteText(e.target.value)}
            onKeyDown={(e: React.KeyboardEvent<HTMLInputElement>) => {
              if (e.key === 'Enter' && !saveMutation.isPending) {
                e.preventDefault();
                saveMutation.mutate();
              }
            }}
            placeholder="例如：市场估价 26万/台×2，待回函替换"
            className="h-8 text-xs"
          />
        </div>
        {item.medianMinor !== null && item.estimate && (
          <div className="rounded bg-m-subheader px-2 py-1.5 text-m-muted">
            当前已有厂家报价（中位 {formatBudgetAmount(item.medianMinor, minorUnit, displayUnit, currency)} {unitWord}），原预估仅作参考对比。
          </div>
        )}
        <div className="flex items-center justify-between gap-2 pt-1">
          {item.estimate ? (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={deleteMutation.isPending || saveMutation.isPending}
              onClick={() => deleteMutation.mutate()}
              className="h-7 px-2 text-xs text-m-danger hover:bg-m-danger-bg hover:text-m-danger"
            >
              <Trash2 className="w-3.5 h-3.5 mr-1" />
              清除
            </Button>
          ) : (
            <span />
          )}
          <div className="flex items-center gap-1.5">
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => setOpen(false)}
              className="h-7 px-2.5 text-xs"
            >
              取消
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={saveMutation.isPending || !amountText.trim()}
              onClick={() => saveMutation.mutate()}
              className="h-7 px-3 text-xs bg-[var(--m-graphite-dark)] text-white hover:bg-m-body"
            >
              {saveMutation.isPending ? '保存中…' : '保存'}
            </Button>
          </div>
        </div>
      </PopoverContent>
    </Popover>
  );
};

const CoverageBadgePopover: React.FC<{
  projectId: string;
  item: BudgetItemSummary;
  canWrite: boolean;
  canViewPrice: boolean;
  followLoading?: boolean;
  displayUnit: 'wan' | 'yuan';
  minorUnit: number;
  currency: string;
  onOpenFollow?: () => void;
  onDrillDown: (itemId?: string, vendorId?: string) => void;
}> = ({
  projectId,
  item,
  canWrite,
  canViewPrice,
  followLoading,
  displayUnit,
  minorUnit,
  currency,
  onOpenFollow,
  onDrillDown,
}) => {
  const unitWord = displayUnit === 'wan' ? '万' : '元';
  let badgeText = '';
  let badgeClass = 'text-m-muted';

  if (item.coverageStatus === 'locked') {
    badgeText = '已定';
    badgeClass = 'text-m-positive font-medium';
  } else if (item.includedInHostOnly) {
    badgeText = '含主';
    badgeClass = 'text-m-hint';
  } else if (item.coverageStatus === 'multi_quoted') {
    badgeText = `${item.coveredSupplierCount}家`;
    badgeClass = 'text-m-body';
  } else if (item.coverageStatus === 'single_quoted') {
    badgeText = '独报';
    badgeClass = 'text-m-pending font-medium';
  } else if (item.coverageStatus === 'invited_waiting') {
    badgeText = `待回${item.waitingSuppliers.length}`;
    badgeClass = item.hasOverdueWaiting
      ? 'text-m-danger font-medium'
      : 'text-m-pending font-medium';
  } else if (followLoading) {
    badgeText = '未报';
    badgeClass = 'text-m-hint';
  } else {
    badgeText = '未询';
    badgeClass = 'text-m-danger font-medium';
  }

  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type="button"
          className="cmp-panorama-cov-btn"
          title={
            item.hasSingleLineMajorIssue
              ? `${badgeText} · 含单行偏差：${item.singleLineIssueNotes.join('；')}（点击查看详情）`
              : `${badgeText}（点击查看报价/催办详情）`
          }
          aria-label={`${item.itemCode} 状态：${badgeText}，点开查看详情`}
        >
          <span className={`inline-flex items-center gap-1 whitespace-nowrap tabular-nums ${badgeClass}`}>
            <span>{badgeText}</span>
            {item.hasSingleLineMajorIssue && (
              <span className="pb-dot pb-dot-danger" aria-hidden="true" />
            )}
          </span>
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        collisionPadding={12}
        className="w-80 max-h-[min(68dvh,440px)] flex flex-col overflow-hidden p-0 bg-white border-m-border text-xs"
      >
        <div className="shrink-0 px-3 pt-3 pb-2 border-b border-m-border">
          <div className="font-semibold text-m-ink">
            {item.itemCode} · {item.name.replace(/\r?\n/g, ' ')}
          </div>
          {item.modelSpec && <div className="text-m-muted mt-0.5">初选规格：{item.modelSpec}</div>}
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-3 py-2 space-y-2.5">
          {item.coverageStatus === 'locked' && (
            <div className="rounded bg-m-positive-bg px-2.5 py-1.5 text-m-positive">
              已定标：{item.lockedSuppliers.join('、')}
              {canViewPrice && item.lockedMinor !== null
                ? ` · ${formatBudgetAmount(item.lockedMinor, minorUnit, displayUnit, currency)} ${unitWord}`
                : ''}
            </div>
          )}

          {item.offers.length > 0 && (
            <div className="space-y-1">
              <div className="font-medium text-m-graphite">
                已报价（{item.offers.length} 家{item.excludedOfferCount > 0 ? `，已剔除 ${item.excludedOfferCount} 家偏差` : ''}）
              </div>
              <div className="divide-y divide-neutral-100 rounded border border-m-border">
                {item.offers.map((o) => (
                  <button
                    key={`${o.supplierId}-${o.proposalVersionId}`}
                    type="button"
                    onClick={() => onDrillDown(item.projectItemId, o.supplierId)}
                    className="flex w-full items-center justify-between gap-2 px-2 py-1.5 text-left hover:bg-m-hover"
                  >
                    <span className="min-w-0 truncate text-m-body">
                      {o.supplierName}
                      {o.excludedByToggle && <span className="ml-1 text-m-pending">（已剔）</span>}
                    </span>
                    <span className="shrink-0 flex items-center gap-1.5">
                      {o.singleLineRiskLabels.length > 0 && (
                        <span className="rounded bg-m-danger-bg px-1 py-0 text-xs text-m-danger">
                          {o.singleLineRiskLabels[0]}
                        </span>
                      )}
                      {canViewPrice && (
                        <span className="font-semibold tabular-nums text-m-ink">
                          {formatBudgetAmount(o.amountMinor, minorUnit, displayUnit, currency)} {unitWord}
                        </span>
                      )}
                    </span>
                  </button>
                ))}
              </div>
            </div>
          )}

          {item.waitingSuppliers.length > 0 && (
            <div className="space-y-1">
              <div className="font-medium text-m-graphite">
                已发询待回函（{item.waitingSuppliers.length} 家）
              </div>
              <div className="space-y-1">
                {item.waitingSuppliers.map((w) => (
                  <div
                    key={w.invitationId}
                    className="flex items-center justify-between gap-2 rounded bg-m-subheader px-2 py-1.5"
                  >
                    <span className="font-medium text-m-ink truncate">{w.supplierName}</span>
                    <span className={w.isOverdue ? 'text-m-danger font-medium shrink-0' : 'text-m-pending shrink-0'}>
                      {w.dueDate ? `约 ${w.dueDate.slice(5)}` : '未设回函日'}
                      {w.isOverdue ? ' · 已逾期' : ''}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {item.waitingSuppliers.length === 0 && item.coveredSupplierCount === 0 && (
            <div className="rounded bg-m-danger-bg px-2.5 py-1.5 text-m-danger">
              此设备尚未向任何厂家发出正式询价。
            </div>
          )}

          {item.eliminatedSuppliers.length > 0 && (
            <div className="text-m-muted">
              已淘汰留档：{item.eliminatedSuppliers.map((e) => e.supplierName).join('、')}
            </div>
          )}
        </div>

        <div className="shrink-0 flex flex-wrap items-center gap-2 px-3 py-2 border-t border-m-border bg-m-subheader">
          {onOpenFollow && (
            <button
              type="button"
              onClick={onOpenFollow}
              className="inline-flex h-7 items-center gap-1 rounded border border-m-border bg-white px-2 text-xs text-m-body hover:bg-m-hover hover:text-m-ink"
            >
              <PhoneCall className="w-3 h-3" />
              去跟进催办
            </button>
          )}
          {canWrite && (
            <Link
              to={`/projects/${projectId}/workbench?invite=1&items=${item.projectItemId}`}
              className="inline-flex h-7 items-center gap-1 rounded bg-[var(--m-graphite-dark)] px-2.5 text-xs font-medium text-white hover:bg-m-body"
            >
              <Send className="w-3 h-3" />
              发起询价
            </Link>
          )}
          <Link
            to={`/projects/${projectId}/workbench?track=${item.projectItemId}`}
            className="inline-flex h-7 items-center gap-1 px-1 text-xs text-m-accent hover:underline ml-auto"
          >
            询价记录
            <ExternalLink className="w-3 h-3" />
          </Link>
        </div>
      </PopoverContent>
    </Popover>
  );
};

export const PanoramaBudgetView: React.FC<PanoramaBudgetViewProps> = ({
  projectId,
  currency,
  canViewPrice,
  canWrite,
  items,
  displayedRows,
  totalBaseCount,
  selected,
  picked,
  budget,
  displayUnit,
  summaryOnly,
  quickFilter,
  followLoading,
  scrollerRef,
  onResetFilters,
  onTogglePick,
  onClearPicked,
  onDrillDown,
  onOpenFollow,
}) => {
  const [tailExpanded, setTailExpanded] = useState(false);

  const pickedSet = useMemo(() => new Set(picked), [picked]);
  const compactCodes = useMemo(() => buildCompactItemCodeMap(items), [items]);
  const compactVendorHeaders = useMemo(() => buildCompactVendorHeaderMap(selected), [selected]);
  const panGroupDtoByAg = useMemo(() => {
    const map = new Map<string, ProjectItemDto>();
    for (const it of items) {
      const ag = (it.assemblyGroup ?? '').trim();
      if (ag && it.itemKind === 'group' && !map.has(ag)) {
        map.set(ag, it);
      }
    }
    return map;
  }, [items]);

  const catSummaryMap = useMemo(
    () => new Map(budget.categories.map((c) => [c.categoryPath, c])),
    [budget.categories],
  );

  // 按厂家汇总核对（修复多方案同厂误相加：多方案明确标「多方案」，展开附1按报价版本逐份核对）
  const recBySupplier = useMemo(() => {
    const map = new Map<
      string,
      {
        versionCount: number;
        subOrig: bigint;
        tailOrig: bigint | null;
        coverOrig: bigint | null;
        currency: string;
        minorUnit: number;
      }
    >();
    for (const r of budget.reconciliations) {
      const cur = map.get(r.supplierId);
      const sub = tryParseMinorBigInt(r.tableSubtotalOriginalMinor) ?? 0n;
      const tail = tryParseMinorBigInt(r.unallocatedTailOriginalMinor);
      const cov = tryParseMinorBigInt(r.originalCoverMinor);
      if (!cur) {
        map.set(r.supplierId, {
          versionCount: 1,
          subOrig: sub,
          tailOrig: tail,
          coverOrig: cov,
          currency: r.currency,
          minorUnit: r.minorUnit,
        });
      } else {
        cur.versionCount += 1;
      }
    }
    return map;
  }, [budget.reconciliations]);

  const tailReconciliations = useMemo(
    () =>
      budget.reconciliations.filter(
        (r) =>
          (r.unallocatedTailOriginalMinor !== null && r.unallocatedTailOriginalMinor !== '0') ||
          r.tailLines.length > 0,
      ),
    [budget.reconciliations],
  );

  const unitLabel = displayUnit === 'wan' ? '万元' : '元';
  const minorUnit = budget.minorUnit;
  const counts = budget.totals.counts;
  const showVendorCols = !summaryOnly && selected.length > 0;
  const totalTableCols = (canViewPrice ? 5 : 2) + (showVendorCols ? selected.length : 0);

  const renderedCategories = new Set<string>();
  const renderedAssemblies = new Set<string>();
  let isFirstCatRow = true;

  return (
    <div
      ref={scrollerRef}
      className="cmp-panorama cmp-panorama-budget min-h-0 flex-1"
      data-summary-only={summaryOnly ? 'true' : 'false'}
      data-can-price={canViewPrice ? 'true' : 'false'}
      data-unit={displayUnit}
    >
      <table>
        <thead>
          <tr>
            <th className="pb-col-item">
              <div className="flex items-center justify-between gap-1.5">
                <span>
                  {summaryOnly ? '设备及初选规格' : '设备'}
                  <span className="ml-1 font-normal text-m-muted tabular-nums">
                    {displayedRows.length}
                    {displayedRows.length !== totalBaseCount ? `/${totalBaseCount}` : ''}
                  </span>
                </span>
                {picked.length > 0 && (
                  <button
                    type="button"
                    className="no-print font-normal text-m-accent hover:underline"
                    onClick={onClearPicked}
                  >
                    清选({picked.length})
                  </button>
                )}
              </div>
            </th>
            <th className="pb-col-cov">状态</th>
            {canViewPrice && (
              <>
                <th className="pb-col-min">最低</th>
                <th className="pb-col-bud" title="默认按已定标成交价 → 多家市场中位 → 独报实价 → 内部参考预估顺序取值">
                  预算
                </th>
                <th className="pb-col-max">最高</th>
              </>
            )}
            {showVendorCols &&
              selected.map((v) => {
                const primaryQuote = v.columns.length === 1 ? originalQuote(v.columns[0]) : null;
                const held = v.columns.some((c) => Boolean(readIntegrityHold(c)));
                const headLabel = compactVendorHeaders.get(v.id) ?? v.name;
                return (
                  <th key={v.id} className="pb-col-vendor">
                    <button
                      type="button"
                      className="pb-vendor-head-btn"
                      title={[
                        `点击切到细比查看 ${v.name}`,
                        primaryQuote && canViewPrice
                          ? `原单封面总价：${formatYuanClean(primaryQuote.amount, v.columns[0].minorUnit, v.columns[0].currency)}`
                          : v.columns.length > 1
                            ? `含 ${v.columns.length} 份报价方案`
                            : null,
                        ...v.columns.map((col) =>
                          [
                            col.proposalCode,
                            formatRoundVersion(col.roundNo ?? 1, col),
                            versionSourceHint(col),
                          ]
                            .filter(Boolean)
                            .join(' · '),
                        ),
                      ]
                        .filter(Boolean)
                        .join('\n')}
                      aria-label={`定位查看 ${v.name}`}
                      onClick={() => onDrillDown(undefined, v.id)}
                    >
                      <span className="pb-vendor-head-name">
                        {headLabel}
                        {held ? '*' : ''}
                        {v.columns.length > 1 ? `(${v.columns.length})` : ''}
                      </span>
                    </button>
                  </th>
                );
              })}
          </tr>
        </thead>

        <tbody>
          {displayedRows.length === 0 ? (
            <tr>
              <td colSpan={totalTableCols} className="py-10 text-center text-xs text-m-muted">
                当前筛选条件下没有匹配设备。
                {quickFilter !== 'all' && (
                  <button
                    type="button"
                    onClick={onResetFilters}
                    className="ml-2 text-m-accent hover:underline"
                  >
                    清除筛选
                  </button>
                )}
              </td>
            </tr>
          ) : (
            displayedRows.flatMap((row, rowIdx) => {
              const itemSum = budget.itemsById[row.projectItemId];
              if (!itemSum) return [];
              const catName = itemSum.categoryPath;
              const showCatRow = !renderedCategories.has(catName);
              if (showCatRow) renderedCategories.add(catName);
              const catSum = showCatRow ? catSummaryMap.get(catName) : undefined;
              const catIsFirst = showCatRow ? isFirstCatRow : false;
              if (showCatRow) isFirstCatRow = false;

              const agName = itemSum.assemblyGroup;
              const showAgRow = Boolean(agName) && !renderedAssemblies.has(agName!);
              if (showAgRow && agName) renderedAssemblies.add(agName);
              const agSum: BudgetAssemblyGroupSummary | undefined =
                showAgRow && agName ? budget.assemblyGroups[agName] : undefined;

              const isPickedRow = pickedSet.has(row.projectItemId);
              const isSub = Boolean(row.parentId);
              const isSharedAcc = Boolean(agName) && !isSub && row.itemRole === 'accessory';
              const offerBySup = new Map(itemSum.offers.map((o) => [o.supplierId, o]));
              const activeOfferCount = itemSum.offers.filter((o) => !o.excludedByToggle).length;
              const cleanItemName = row.name.replace(/\r?\n/g, ' ');
              const displayCode = summaryOnly
                ? row.itemCode
                : (compactCodes.get(row.projectItemId) ?? row.itemCode);
              const itemFullTitle = [
                row.itemCode,
                cleanItemName,
                row.quantityRaw ? `×${row.quantityRaw}${row.unit ?? ''}` : null,
                itemSum.modelSpec ? `初选：${itemSum.modelSpec}` : null,
              ]
                .filter(Boolean)
                .join(' · ');

              const renderedRows: React.ReactNode[] = [];
              if (showCatRow && catSum) {
                renderedRows.push(
                  <tr
                    key={`cat-${row.projectItemId}`}
                    className="pb-cat-row"
                    data-first-cat={catIsFirst ? 'true' : undefined}
                  >
                      <td className="pb-col-item">
                        <span className="font-semibold text-m-ink truncate block">{catName}</span>
                      </td>
                      <td
                        className="pb-col-cov text-right tabular-nums"
                        title={`共 ${catSum.itemCount} 项：已报 ${catSum.coveredCount} 项，未报 ${catSum.unquotedCount} 项`}
                      >
                        {catSum.coveredCount === 0 ? (
                          <span className="text-m-danger font-medium">{catSum.itemCount}项未报</span>
                        ) : catSum.unquotedCount > 0 ? (
                          <span className="text-m-muted">
                            {catSum.coveredCount}/{catSum.itemCount}报
                          </span>
                        ) : (
                          <span className="text-m-hint">全已报</span>
                        )}
                      </td>
                      {canViewPrice && (
                        <>
                          <td className="pb-col-min">
                            <div className="cmp-panorama-stat-cell font-medium text-m-body">
                              {formatBudgetAmount(catSum.minMinor, minorUnit, displayUnit, currency)}
                            </div>
                          </td>
                          <td className="pb-col-bud">
                            <div className="cmp-panorama-stat-cell font-semibold text-m-ink">
                              {formatBudgetAmount(catSum.budgetMinor, minorUnit, displayUnit, currency)}
                            </div>
                          </td>
                          <td className="pb-col-max">
                            <div className="cmp-panorama-stat-cell font-medium text-m-body">
                              {formatBudgetAmount(catSum.maxMinor, minorUnit, displayUnit, currency)}
                            </div>
                          </td>
                        </>
                      )}
                      {showVendorCols && <td colSpan={selected.length} className="pb-cat-tail" />}
                    </tr>,
                );
              }
              if (showAgRow && agName && agSum) {
                renderedRows.push(
                  <tr key={`ag-${row.projectItemId}`} className="pb-ag-row">
                      <td className="pb-col-item">
                        <div
                          className="flex items-center gap-1 min-w-0 pl-1"
                          title={`成套机组：${panGroupDtoByAg.get(agName)?.itemCode ? `${panGroupDtoByAg.get(agName)?.itemCode} · ` : ''}${agName}`}
                        >
                          <span className="shrink-0 font-semibold text-m-muted">组</span>
                          <span className="truncate font-semibold text-m-ink">{agName}</span>
                        </div>
                      </td>
                      <td
                        className="pb-col-cov text-right tabular-nums"
                        title={
                          agSum.isPartialGroup
                            ? `机组共 ${agSum.memberCount} 项：尚无整套报齐，当前按已有分项汇总`
                            : `机组共 ${agSum.memberCount} 项：${agSum.completeSupplierCount} 家整套报齐`
                        }
                      >
                        {agSum.budgetSource === 'locked' ? (
                          <span className="text-m-positive font-medium">组已定</span>
                        ) : agSum.completeSupplierCount > 0 ? (
                          <span className="text-m-muted">{agSum.completeSupplierCount}家齐</span>
                        ) : (
                          <span className="text-m-pending">未报齐</span>
                        )}
                      </td>
                      {canViewPrice && (
                        <>
                          <td className="pb-col-min">
                            <div className="cmp-panorama-stat-cell font-semibold text-m-body">
                              {formatBudgetAmount(agSum.minMinor, minorUnit, displayUnit, currency)}
                            </div>
                          </td>
                          <td className="pb-col-bud">
                            <div className="cmp-panorama-stat-cell font-semibold text-m-ink">
                              {formatBudgetAmount(agSum.budgetMinor, minorUnit, displayUnit, currency)}
                            </div>
                          </td>
                          <td className="pb-col-max">
                            <div className="cmp-panorama-stat-cell font-semibold text-m-body">
                              {formatBudgetAmount(agSum.maxMinor, minorUnit, displayUnit, currency)}
                            </div>
                          </td>
                        </>
                      )}
                      {showVendorCols &&
                        selected.map((vendor) => {
                          const vAmt = agSum.perVendorAmountMinor[vendor.id];
                          if (!vAmt) {
                            return <td key={vendor.id} className="pb-col-vendor" />;
                          }
                          const isLow =
                            canViewPrice &&
                            agSum.minMinor != null &&
                            agSum.completeSupplierCount >= 2 &&
                            vAmt === agSum.minMinor;
                          return (
                            <td key={vendor.id} className="pb-col-vendor">
                              <button
                                type="button"
                                data-lowest={isLow ? 'true' : undefined}
                                className="cmp-panorama-cell font-semibold"
                                onClick={() => onDrillDown(row.projectItemId, vendor.id)}
                              >
                                {!canViewPrice
                                  ? '已报'
                                  : formatBudgetAmount(vAmt, minorUnit, displayUnit, currency)}
                              </button>
                            </td>
                          );
                        })}
                    </tr>,
                );
              }
              renderedRows.push(
                <tr
                  key={row.projectItemId}
                  className="cmp-panorama-row"
                  data-picked={isPickedRow ? 'true' : undefined}
                >
                    <td className="pb-col-item">
                      <button
                        type="button"
                        aria-pressed={isPickedRow}
                        aria-label={`选择设备 ${row.itemCode} ${cleanItemName}`}
                        title={itemFullTitle}
                        onClick={() => onTogglePick(row.projectItemId)}
                        className={`pb-item-btn ${
                          agName ? (isSub ? 'pl-5' : 'pl-2.5') : isSub ? 'pl-3' : ''
                        }`}
                      >
                        {summaryOnly ? (
                          <span className="truncate min-w-0 flex-1">
                            <span className="font-mono text-m-muted mr-2">
                              {isSub ? '└ ' : isSharedAcc ? '· ' : ''}
                              {displayCode}
                            </span>
                            <span className="text-m-ink">{cleanItemName}</span>
                            {itemSum.modelSpec && (
                              <span className="ml-2 text-m-muted">{itemSum.modelSpec}</span>
                            )}
                          </span>
                        ) : (
                          <>
                            <span className="pb-item-code font-mono text-m-muted shrink-0">
                              {isSub ? '└' : isSharedAcc ? '·' : ''}
                              {displayCode}
                            </span>
                            <span className="truncate min-w-0 flex-1 text-m-ink">
                              {cleanItemName}
                            </span>
                          </>
                        )}
                        {row.quantityRaw && (
                          <span className="shrink-0 text-m-muted tabular-nums">
                            ×{row.quantityRaw}
                            {summaryOnly ? (row.unit ?? '') : ''}
                          </span>
                        )}
                      </button>
                    </td>

                    <td className="pb-col-cov">
                      <CoverageBadgePopover
                        projectId={projectId}
                        item={itemSum}
                        canWrite={canWrite}
                        canViewPrice={canViewPrice}
                        followLoading={followLoading}
                        displayUnit={displayUnit}
                        minorUnit={minorUnit}
                        currency={currency}
                        onOpenFollow={onOpenFollow}
                        onDrillDown={onDrillDown}
                      />
                    </td>

                    {canViewPrice && (
                      <>
                        <td className="pb-col-min">
                          <div
                            className="cmp-panorama-stat-cell"
                            title={itemSum.minSupplierName ? `最低：${itemSum.minSupplierName}` : undefined}
                          >
                            <span className={itemSum.minMinor !== null ? 'text-m-body tabular-nums' : 'text-m-hint'}>
                              {itemSum.minMinor !== null
                                ? formatBudgetAmount(itemSum.minMinor, minorUnit, displayUnit, currency)
                                : ''}
                            </span>
                          </div>
                        </td>
                        <td className="pb-col-bud">
                          <EstimateEditorCell
                            projectId={projectId}
                            currency={currency}
                            minorUnit={minorUnit}
                            displayUnit={displayUnit}
                            canWrite={canWrite}
                            item={itemSum}
                          />
                        </td>
                        <td className="pb-col-max">
                          <div
                            className="cmp-panorama-stat-cell"
                            title={
                              itemSum.maxSupplierName
                                ? `最高：${itemSum.maxSupplierName}${itemSum.spreadPct !== null ? `（高低差 +${itemSum.spreadPct}%）` : ''}`
                                : undefined
                            }
                          >
                            <span
                              className={
                                itemSum.maxMinor === null
                                  ? 'text-m-hint'
                                  : itemSum.isHighSpread
                                    ? 'text-m-pending font-medium tabular-nums'
                                    : 'text-m-body tabular-nums'
                              }
                            >
                              {itemSum.maxMinor !== null
                                ? formatBudgetAmount(itemSum.maxMinor, minorUnit, displayUnit, currency)
                                : ''}
                            </span>
                          </div>
                        </td>
                      </>
                    )}

                    {showVendorCols &&
                      selected.map((vendor, colIdx) => {
                        const versions = vendor.items.get(row.projectItemId);
                        if (!versions?.length) {
                          // 未报格保持纯粹留白：无圆点噪点、无多余键盘停靠点
                          return <td key={vendor.id} className="pb-col-vendor" />;
                        }

                        const offer = offerBySup.get(vendor.id);
                        const isLowest =
                          canViewPrice &&
                          !agName &&
                          !isSub &&
                          Boolean(offer) &&
                          !offer!.excludedByToggle &&
                          activeOfferCount >= 2 &&
                          itemSum.minMinor !== null &&
                          offer!.amountMinor === itemSum.minMinor;

                        let cellText = '';
                        let dotTone: 'danger' | 'pending' | null = null;
                        let cellTitle = `${row.itemCode} · ${vendor.name}`;

                        if (!canViewPrice) {
                          cellText = versions.length > 1 ? `${versions.length}份` : '已报';
                          cellTitle = `${row.itemCode} · ${vendor.name} · 已投报`;
                        } else if (offer) {
                          cellText = formatBudgetAmount(
                            offer.amountMinor,
                            minorUnit,
                            displayUnit,
                            currency,
                          );
                          if (!offer.excludedByToggle && offer.singleLineRiskLabels.length > 0) {
                            const hasMajorLabel = offer.singleLineRiskLabels.some(
                              (lbl) => lbl !== '已让重报' && lbl !== '清单已改',
                            );
                            dotTone = hasMajorLabel ? 'danger' : 'pending';
                          }
                          cellTitle = `${row.itemCode} · ${vendor.name} · ${formatYuanClean(offer.originalMinor, offer.originalMinorUnit, offer.originalCurrency)}${offer.excludedByToggle ? ' · 偏差已剔除' : ''}${offer.singleLineRiskLabels.length ? ` · ${offer.singleLineRiskLabels.join('、')}` : ''}`;
                        } else {
                          const info =
                            versions.length > 1
                              ? { text: `${versions.length}份` }
                              : describePanoramaPrice(row, versions[0]);
                          cellText = info.text;
                          cellTitle = `${row.itemCode} · ${vendor.name} · ${info.titleDetail ?? info.text}`;
                        }

                        return (
                          <td key={vendor.id} className="pb-col-vendor">
                            <button
                              type="button"
                              data-pos={`${rowIdx}-${colIdx}`}
                              title={cellTitle}
                              aria-label={cellTitle}
                              data-lowest={isLowest ? 'true' : undefined}
                              data-excluded={offer?.excludedByToggle ? 'true' : undefined}
                              className="cmp-panorama-cell"
                              onClick={() => onDrillDown(row.projectItemId, vendor.id)}
                            >
                              {dotTone && (
                                <span
                                  className={`pb-dot ${dotTone === 'danger' ? 'pb-dot-danger' : 'pb-dot-pending'}`}
                                  aria-hidden="true"
                                />
                              )}
                              <span>{cellText}</span>
                            </button>
                          </td>
                        );
                      })}
                  </tr>,
              );
              return renderedRows;
            })
          )}
        </tbody>

        {/* 轻盈表尾：一行预算合计 + 两行可原位展开核对（屏幕轻盈、打印保留财务双底线） */}
        {canViewPrice && totalBaseCount > 0 && (
          <tfoot className="pb-tfoot">
            <tr className="pb-foot-total">
              <td className="pb-col-item font-semibold text-m-ink">
                预算合计
              </td>
              <td className="pb-col-cov text-right text-m-muted tabular-nums">
                {counts.total - counts.uninvited - counts.invitedWaiting}/{counts.total}报
              </td>
              <td className="pb-col-min">
                <div className="cmp-panorama-stat-cell font-semibold text-m-body">
                  {formatBudgetAmount(budget.totals.minMinor, minorUnit, displayUnit, currency)}
                </div>
              </td>
              <td className="pb-col-bud">
                <div className="cmp-panorama-stat-cell font-semibold text-m-ink">
                  {formatBudgetAmount(budget.totals.budgetMinor, minorUnit, displayUnit, currency)}
                </div>
              </td>
              <td className="pb-col-max">
                <div className="cmp-panorama-stat-cell font-semibold text-m-body">
                  {formatBudgetAmount(budget.totals.maxMinor, minorUnit, displayUnit, currency)}
                </div>
              </td>
              {showVendorCols &&
                selected.map((v) => {
                  const rec = recBySupplier.get(v.id);
                  return (
                    <td key={v.id} className="pb-col-vendor">
                      <div className="cmp-panorama-stat-cell font-semibold text-m-ink">
                        {rec
                          ? rec.versionCount > 1
                            ? '多方案'
                            : rec.subOrig > 0n
                              ? formatBudgetAmount(rec.subOrig.toString(), rec.minorUnit, displayUnit, rec.currency)
                              : ''
                          : ''}
                      </div>
                    </td>
                  );
                })}
            </tr>

            {/* 附1：表外金额（汇总模式与含各厂模式均可原位展开逐厂核对） */}
            {(showVendorCols || tailReconciliations.length > 0) && (
              <tr className="pb-foot-tail">
                <td className="pb-col-item">
                  <button
                    type="button"
                    aria-expanded={tailExpanded}
                    onClick={() => setTailExpanded((v) => !v)}
                    className="inline-flex items-center gap-1 text-m-muted hover:text-m-ink"
                    title="含厂家表尾未分摊整包费、范围外设备或偏差剔除项（点此展开逐厂对账明细）"
                  >
                    {tailExpanded ? (
                      <ChevronDown className="w-3.5 h-3.5 shrink-0" />
                    ) : (
                      <ChevronRight className="w-3.5 h-3.5 shrink-0" />
                    )}
                    <span>附1 · 表外金额</span>
                    {tailReconciliations.length > 0 && (
                      <span className="text-m-pending tabular-nums">({tailReconciliations.length}家)</span>
                    )}
                  </button>
                </td>
                <td className="pb-col-cov" />
                <td className="pb-col-min" />
                <td className="pb-col-bud" />
                <td className="pb-col-max" />
                {showVendorCols &&
                  selected.map((v) => {
                    const rec = recBySupplier.get(v.id);
                    const hasTail = rec?.tailOrig != null && rec.tailOrig !== 0n;
                    return (
                      <td key={v.id} className="pb-col-vendor">
                        <div className="cmp-panorama-stat-cell text-m-muted">
                          {rec && rec.versionCount > 1
                            ? '见明细'
                            : hasTail
                              ? formatBudgetAmount(
                                  rec!.tailOrig!.toString(),
                                  rec!.minorUnit,
                                  displayUnit,
                                  rec!.currency,
                                )
                              : ''}
                        </div>
                      </td>
                    );
                  })}
              </tr>
            )}

            {tailExpanded && (
              <tr className="pb-foot-detail">
                <td colSpan={totalTableCols} className="p-2.5 bg-m-subheader">
                  {tailReconciliations.length === 0 ? (
                    <div className="text-xs text-m-muted">
                      当前所选厂家的报价均已完整纳入表内，无表外未分摊差额。
                    </div>
                  ) : (
                    <div className="space-y-2">
                      <div className="text-xs text-m-muted">
                        各厂表外金额明细（＝ 原单封面全价 − 当前表内分项合计，含表尾整包费、未入当前范围项或被剔除项；各厂报价互为替代方案，不跨厂加总）：
                      </div>
                      <div className="grid gap-2 md:grid-cols-2 lg:grid-cols-3">
                        {tailReconciliations.map((rec) => (
                          <div
                            key={rec.proposalVersionId}
                            className="rounded-md border border-m-border bg-white p-2 text-xs space-y-1"
                          >
                            <div className="flex items-center justify-between gap-2">
                              <strong className="text-m-ink truncate">{rec.supplierName}</strong>
                              <span className="font-semibold text-m-pending tabular-nums shrink-0">
                                差额{' '}
                                {formatBudgetAmount(
                                  rec.unallocatedTailOriginalMinor,
                                  rec.minorUnit,
                                  displayUnit,
                                  rec.currency,
                                  true,
                                )}
                                {unitLabel}
                              </span>
                            </div>
                            <div className="text-m-muted tabular-nums">
                              表内 {formatBudgetAmount(rec.tableSubtotalOriginalMinor, rec.minorUnit, displayUnit, rec.currency)}
                              {' ＋ '}表外 {formatBudgetAmount(rec.unallocatedTailOriginalMinor, rec.minorUnit, displayUnit, rec.currency)}
                              {' ＝ 封面 '}
                              <span className="text-m-body font-medium">
                                {formatBudgetAmount(rec.originalCoverMinor, rec.minorUnit, displayUnit, rec.currency)}
                              </span>
                              {unitLabel}
                            </div>
                            {rec.tailLines.length > 0 && (
                              <div className="pt-1 border-t border-m-border space-y-0.5 text-m-body">
                                {rec.tailLines.slice(0, 6).map((tl) => (
                                  <div key={tl.quoteLineId} className="flex items-center justify-between gap-2">
                                    <span className="truncate text-m-muted">{tl.supplierItemName}</span>
                                    <span className="tabular-nums shrink-0">
                                      {formatBudgetAmount(tl.originalAmountMinor, tl.minorUnit, displayUnit, tl.currency)}
                                      {unitLabel}
                                    </span>
                                  </div>
                                ))}
                                {rec.tailLines.length > 6 && (
                                  <div className="text-m-muted">… 其余 {rec.tailLines.length - 6} 项见导出 Excel</div>
                                )}
                              </div>
                            )}
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </td>
              </tr>
            )}

            {showVendorCols && (
              <tr className="pb-foot-cover">
                <td
                  className="pb-col-item text-m-body"
                  title="各厂原始报价单封面全价（＝ 表内分项合计 ＋ 附1 表外金额）"
                >
                  附2 · 原单封面全价
                </td>
                <td className="pb-col-cov" />
                <td className="pb-col-min" />
                <td className="pb-col-bud" />
                <td className="pb-col-max" />
                {selected.map((v) => {
                  const rec = recBySupplier.get(v.id);
                  return (
                    <td key={v.id} className="pb-col-vendor">
                      <div className="cmp-panorama-stat-cell text-m-body">
                        {rec
                          ? rec.versionCount > 1
                            ? '多方案'
                            : rec.coverOrig != null
                              ? formatBudgetAmount(
                                  rec.coverOrig.toString(),
                                  rec.minorUnit,
                                  displayUnit,
                                  rec.currency,
                                )
                              : ''
                          : ''}
                      </div>
                    </td>
                  );
                })}
              </tr>
            )}
          </tfoot>
        )}
      </table>
    </div>
  );
};
