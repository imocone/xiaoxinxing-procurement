import type {
  ComparisonCellLineSummary,
  ComparisonColumnView,
  ComparisonMatrixRow,
  QuoteLineDto,
} from '@shared/api.interface';
import {
  summarizeScopedColumn,
  type ScopedQuoteSummary,
} from '@shared/quote-coverage';
import type { QuoteOrigin, ReviewSheet, ReviewTask } from '@shared/review';
import {
  formatCurrencyPrefix,
  formatUnitPriceDisplay,
  formatYuanClean,
} from '../../utils/format';
import { quoteComposition } from './equipment-tree';
import {
  originHierarchyMeta,
  readLineGroupCodes,
} from './quote-origin';
import { formatTaxLabel } from './quote-presentation';
import {
  getTaskLineIds,
  isClosedTask,
  isInternalTask,
  sortTasksForWorkbench,
  taskIssueText,
} from './review-tasks';

export interface DescendantQuotePart {
  line: QuoteLineDto;
  depth: number;
}

/** 唯一真源：按厂家分解/配套层级递归收集某主机行的全部子项（防环，供实时比价与指定版比价共用） */
export function collectDescendantParts(
  lines: readonly QuoteLineDto[],
  origins: Record<string, QuoteOrigin> | undefined,
  quoteLineId: string,
): DescendantQuotePart[] {
  const { meta } = quoteComposition(lines, origins);
  const parentLine = lines.find((l) => l.id === quoteLineId);
  if (!parentLine) return [];
  const result: DescendantQuotePart[] = [];
  const walk = (parentNo: number, depth: number, visited: Set<number>) => {
    for (const candidate of lines) {
      const o = meta[candidate.id];
      if (o?.parentLineNo === parentNo && !visited.has(candidate.lineNo)) {
        visited.add(candidate.lineNo);
        result.push({ line: candidate, depth });
        walk(candidate.lineNo, depth + 1, visited);
      }
    }
  };
  walk(parentLine.lineNo, 1, new Set([parentLine.lineNo]));
  return result;
}

/** 唯一真源：按范围汇总单列报价（明细表与全景表共用同一套 zeroLineIds / 配套层级 / 合报口径） */
export function summarizeComparisonColumn(
  column: ComparisonColumnView,
  targetRows: readonly ComparisonMatrixRow[],
  allRows: readonly ComparisonMatrixRow[],
  origins?: Record<string, QuoteOrigin>,
): ScopedQuoteSummary {
  const zeroLineIds = new Set<string>();
  if (origins) {
    for (const [lid, o] of Object.entries(origins)) {
      if (o?.kind === 'zero') zeroLineIds.add(lid);
    }
  }
  const lineById = new Map(column.lines.map((l) => [l.id, l]));
  return summarizeScopedColumn(column, targetRows, {
    allRows,
    zeroLineIds,
    getGroupCodes: (lid) => readLineGroupCodes(lineById.get(lid), origins?.[lid]),
    getPartKind: (lid) => originHierarchyMeta(origins?.[lid], lineById.get(lid)).partKind,
    getParentLineNo: (lid) => originHierarchyMeta(origins?.[lid], lineById.get(lid)).parentLineNo,
  });
}

export interface PanoramaPriceDisplay {
  text: string;
  subtext?: string;
  titleDetail?: string;
}

/** 唯一真源：全景紧凑价格格展示（实时比价全景与指定版全景 100% 同口径） */
export function describePanoramaPrice(
  row: ComparisonMatrixRow,
  col: ComparisonColumnView,
): PanoramaPriceDisplay {
  const cell = row.cellsByVersionId[col.proposalVersionId];
  if (!cell) return { text: '—' };
  if (cell.status === 'priced_bundle') {
    const firstId = cell.matchingLineIds?.[0];
    const line = firstId ? col.lines.find((l) => l.id === firstId) : undefined;
    return { text: readLineGroupCodes(line).length > 0 ? '合报价' : '整套价' };
  }
  if (cell.status === 'included_in_line') return { text: '已含' };
  if (cell.status === 'free_of_charge') {
    const primary: ComparisonCellLineSummary | undefined = cell.lines?.[0];
    if (
      primary?.groupTotalMinor != null &&
      /^[+-]?\d+$/.test(primary.groupTotalMinor) &&
      BigInt(primary.groupTotalMinor) > 0n
    ) {
      const addonText = formatYuanClean(primary.groupTotalMinor, col.minorUnit, col.currency);
      return {
        text: '免费',
        subtext: `+另 ${addonText}`,
        titleDetail: `主项 免费 + 必配费用 ${addonText} = 合计 ${addonText}`,
      };
    }
    return { text: '免费' };
  }
  if (cell.status === 'priced_single') {
    const primary: ComparisonCellLineSummary | undefined = cell.lines?.[0];
    if (
      primary?.groupTotalMinor != null &&
      primary.lineTotalMinor != null &&
      /^[+-]?\d+$/.test(primary.groupTotalMinor) &&
      /^[+-]?\d+$/.test(primary.lineTotalMinor)
    ) {
      const hostBig = BigInt(primary.lineTotalMinor);
      const totalBig = BigInt(primary.groupTotalMinor);
      if (totalBig > hostBig) {
        const hostText = formatYuanClean(primary.lineTotalMinor, col.minorUnit, col.currency);
        const addonText = formatYuanClean((totalBig - hostBig).toString(), col.minorUnit, col.currency);
        const totalText = formatYuanClean(primary.groupTotalMinor, col.minorUnit, col.currency);
        return {
          text: `主 ${hostText}`,
          subtext: `+另 ${addonText}`,
          titleDetail: `主项 ${hostText} + 分解/配套 ${addonText} = 合计 ${totalText}`,
        };
      }
    }
    return { text: formatYuanClean(cell.lineTotalMinor, col.minorUnit, col.currency) };
  }
  if (cell.lineTotalMinor != null) {
    return { text: formatYuanClean(cell.lineTotalMinor, col.minorUnit, col.currency) };
  }
  if (cell.unitPriceDecimal != null) {
    return {
      text: `${formatCurrencyPrefix(col.currency)}${formatUnitPriceDisplay(cell.unitPriceDecimal)}/单`,
    };
  }
  return { text: cell.displayText || '—' };
}

export interface ComparisonCommercialField {
  key: string;
  label: string;
  panelLabel?: string;
  read: (column: ComparisonColumnView) => string | null | undefined;
}

/** 唯一真源：比价商务条款字段字典与读取逻辑（实时比价与指定版比价共用） */
export const COMPARISON_COMMERCIAL_FIELDS: readonly ComparisonCommercialField[] = [
  { key: 'quoteDate', label: '报价日期', read: (c) => c.quoteDate },
  { key: 'tax', label: '税费', panelLabel: '含税与税率', read: (c) => formatTaxLabel(c.taxMode, c.taxRate) },
  { key: 'docs', label: '资料挂接', read: (c) => c.completeness.label },
  { key: 'payment', label: '付款条件', panelLabel: '付款方式', read: (c) => c.commercialTerms?.paymentTerms },
  { key: 'delivery', label: '交货期', panelLabel: '交货期/交付条件', read: (c) => c.deliveryTerms },
  { key: 'freight', label: '运输', panelLabel: '运费说明', read: (c) => c.commercialTerms?.freight },
  { key: 'install', label: '安装', panelLabel: '安装调试', read: (c) => c.commercialTerms?.installation },
  { key: 'warranty', label: '质保与售后', read: (c) => c.commercialTerms?.warranty },
  { key: 'remarks', label: '其他条款', read: (c) => c.commercialTerms?.remarks },
];

/** 严格隔离冻结快照与实时 React Query 摘录缓存：回看历史快照时绝不读取今日工作摘录 */
export function resolveActiveSnapshotReviews(
  viewingScenario: unknown,
  liveReviews: Record<string, ReviewSheet> | undefined,
): Record<string, ReviewSheet> | undefined {
  return viewingScenario ? undefined : liveReviews;
}

/** 防止筛选零命中时把空数组 customItemIds=[] 误传成“导出全项目设备” */
export function resolveLiveExportScope(params: {
  hasClientFilter: boolean;
  filteredDemandItemIds: readonly string[];
  effectiveScopeMode: 'selected_union' | 'single_package' | 'custom_items';
  matrixItemIds?: readonly string[];
  effectivePackageId?: string;
}): {
  allowed: boolean;
  scopeMode: 'selected_union' | 'single_package' | 'custom_items';
  customItemIds?: string[];
  packageId?: string;
} {
  if (params.hasClientFilter) {
    if (params.filteredDemandItemIds.length === 0) {
      return { allowed: false, scopeMode: 'custom_items', customItemIds: [] };
    }
    return {
      allowed: true,
      scopeMode: 'custom_items',
      customItemIds: [...params.filteredDemandItemIds],
      packageId: undefined,
    };
  }
  return {
    allowed: true,
    scopeMode: params.effectiveScopeMode,
    customItemIds: params.matrixItemIds ? [...params.matrixItemIds] : undefined,
    packageId: params.effectivePackageId,
  };
}

/** 网页组合测算、实时导出与冻结归档共用同一请求范围构建器，确保三者口径 100% 一致 */
export function buildEffectiveLiveComparisonRequest(params: {
  hasClientFilter: boolean;
  filteredDemandItemIds: readonly string[];
  effectiveScopeMode: 'selected_union' | 'single_package' | 'custom_items';
  matrixItemIds?: readonly string[];
  effectivePackageId?: string;
  columns: ReadonlyArray<{ proposalId: string; proposalVersionId: string }>;
  selectedLines: ReadonlyArray<{ quoteLineId: string }>;
  comparisonCurrency: string;
  minorUnit: number;
  exchangeRates: ReadonlyArray<{
    fromCurrency: string;
    toCurrency: string;
    rate: string;
    rateDate: string;
    basisNote?: string;
  }>;
}) {
  const scope = resolveLiveExportScope({
    hasClientFilter: params.hasClientFilter,
    filteredDemandItemIds: params.filteredDemandItemIds,
    effectiveScopeMode: params.effectiveScopeMode,
    matrixItemIds: params.matrixItemIds,
    effectivePackageId: params.effectivePackageId,
  });
  return {
    allowed: scope.allowed,
    request: {
      scopeMode: scope.scopeMode,
      customItemIds: scope.customItemIds,
      packageId: scope.packageId,
      columns: [...params.columns],
      selectedLines: [...params.selectedLines],
      comparisonCurrency: params.comparisonCurrency,
      minorUnit: params.minorUnit,
      exchangeRates: [...params.exchangeRates],
    },
  };
}

export interface ComparisonPopupFocusTarget {
  focusLineId?: string;
  focusFieldId?: string;
  focusTaskId?: string;
  focusQuoteSection?: 'commercial' | 'technical';
  focusListChange?: boolean;
}

/** 唯一真源：比价表红/黄/灰风险标签按钮样式（实时比价与指定版比价共用） */
export function riskFlagButtonClass(severity: string): string {
  const tone =
    severity === 'red'
      ? 'border-red-200 bg-red-50 font-medium text-red-700 hover:bg-red-100/80'
      : severity === 'yellow'
        ? 'border-amber-200 bg-amber-50 text-amber-800 hover:bg-amber-100/80'
        : 'border-zinc-200 bg-zinc-50 text-zinc-600 hover:bg-zinc-100';
  return `inline-block cursor-pointer rounded border px-1 py-0 text-xs transition-colors hover:underline ${tone}`;
}

export interface ComparisonFieldTaskInfo {
  tone: 'danger' | 'pending' | 'internal';
  tasks: ReviewTask[];
  primary: ReviewTask;
  summary: string;
}

/** 筛选当前报价版本下未办结的待办（按工作台优先级排序） */
export function filterOpenVersionTasks(
  tasks: readonly ReviewTask[] | undefined,
  versionId: string,
  invitationId?: string,
): ReviewTask[] {
  if (!tasks?.length) return [];
  const matched = tasks.filter((t) => {
    if (isClosedTask(t)) return false;
    const ctxVer = t.context?.versionId;
    if (ctxVer) return ctxVer === versionId;
    if (t.refs?.some((r) => r.refRole === 'raised_on_version' && r.proposalVersionId === versionId)) {
      return true;
    }
    return Boolean(invitationId && t.invitationId === invitationId && !ctxVer);
  });
  return sortTasksForWorkbench(matched);
}

function resolveFieldTone(tasks: readonly ReviewTask[]): 'danger' | 'pending' | 'internal' {
  if (tasks.some((t) => !isInternalTask(t) && t.context?.kind === 'deviation')) {
    return 'danger';
  }
  if (tasks.some((t) => !isInternalTask(t))) {
    return 'pending';
  }
  return 'internal';
}

/** 比价表技术资料参数行的未办结偏差配色与定位信息（与报价单 ReviewCards 保持同一语义） */
export function getComparisonFieldTaskInfo(
  versionTasks: readonly ReviewTask[] | undefined,
  lineId: string,
  fieldId: string,
): ComparisonFieldTaskInfo | null {
  if (!versionTasks?.length || !fieldId) return null;
  const matched = versionTasks.filter((t) => {
    if (isClosedTask(t) || t.context?.fieldId !== fieldId) return false;
    if (t.context?.wholeOffer) return false;
    const tids = getTaskLineIds(t);
    return tids.length === 0 || tids.includes(lineId);
  });
  if (!matched.length) return null;
  const ordered = sortTasksForWorkbench(matched);
  const primary = ordered[0];
  return {
    tone: resolveFieldTone(ordered),
    tasks: ordered,
    primary,
    summary: taskIssueText(primary) || primary.question?.trim() || '待核实偏差',
  };
}

const WHOLE_TECH_FLAG_CODES = new Set([
  'MISSING_TECH_AGREEMENT',
  'TECH_REVIEW_FAILED',
  'TECH_REVIEW_CLARIFY',
]);
const WHOLE_COMM_FLAG_CODES = new Set([
  'COMMERCIAL_CONDITION',
  'COMMERCIAL_CONDITION_UNMET',
]);
const WHOLE_GENERAL_FLAG_CODES = new Set([
  'WHOLE_OFFER_BLOCKING',
  'WHOLE_OFFER_PENDING',
]);

/** 根据点击的比价表风险标签或列头状态，计算弹窗应落位到的具体设备行 / 字段 / 整单抽屉 */
export function pickPopupFocusForRisk(
  versionTasks: readonly ReviewTask[] | undefined,
  opts: {
    lineId?: string;
    flagCode?: string;
    headerKind?: 'whole_deviation' | 'whole_clarify' | 'tech_review' | 'clarify' | 'docs' | 'integrity';
  },
): ComparisonPopupFocusTarget {
  const openTasks = versionTasks ? sortTasksForWorkbench(versionTasks.filter((t) => !isClosedTask(t))) : [];
  const wholeTasks = openTasks.filter((t) => Boolean(t.context?.wholeOffer));
  const lineTasks = opts.lineId
    ? openTasks.filter((t) => !t.context?.wholeOffer && getTaskLineIds(t).includes(opts.lineId!))
    : [];

  const pickWhole = (section?: 'commercial' | 'technical', preferDeviation = false): ComparisonPopupFocusTarget => {
    const pool = section
      ? wholeTasks.filter((t) => t.context?.quoteSection === section)
      : wholeTasks;
    const hit =
      (preferDeviation
        ? pool.find((t) => !isInternalTask(t) && t.context?.kind === 'deviation')
        : undefined) ??
      pool.find((t) => Boolean(t.context?.fieldId)) ??
      pool[0];
    return {
      focusQuoteSection: hit?.context?.quoteSection ?? section ?? 'commercial',
      focusFieldId: hit?.context?.fieldId || undefined,
      focusTaskId: hit?.id,
    };
  };

  const pickLine = (preferKind?: 'deviation' | 'clarify'): ComparisonPopupFocusTarget => {
    const hit =
      (preferKind
        ? lineTasks.find((t) => !isInternalTask(t) && t.context?.kind === preferKind && Boolean(t.context?.fieldId)) ??
          lineTasks.find((t) => !isInternalTask(t) && t.context?.kind === preferKind)
        : undefined) ??
      lineTasks.find((t) => Boolean(t.context?.fieldId)) ??
      lineTasks[0];
    return {
      focusLineId: opts.lineId || (hit ? getTaskLineIds(hit)[0] : undefined),
      focusFieldId: hit?.context?.fieldId || undefined,
      focusTaskId: hit?.id,
    };
  };

  if (opts.flagCode) {
    if (opts.flagCode === 'REQUIREMENT_CHANGED') {
      return { focusLineId: opts.lineId, focusListChange: true };
    }
    if (WHOLE_TECH_FLAG_CODES.has(opts.flagCode)) {
      return pickWhole('technical', opts.flagCode === 'TECH_REVIEW_FAILED');
    }
    if (WHOLE_COMM_FLAG_CODES.has(opts.flagCode)) {
      return pickWhole('commercial', true);
    }
    if (WHOLE_GENERAL_FLAG_CODES.has(opts.flagCode)) {
      return pickWhole(undefined, opts.flagCode === 'WHOLE_OFFER_BLOCKING');
    }
    if (opts.flagCode === 'INCOMPLETE_DOCS' || opts.flagCode === 'INTEGRITY_HOLD') {
      return opts.lineId ? { focusLineId: opts.lineId } : {};
    }
    if (opts.flagCode === 'LINE_MAJOR_DEVIATION') {
      return pickLine('deviation');
    }
    if (opts.flagCode === 'LINE_PENDING_CLARIFY') {
      return pickLine('clarify');
    }
    return pickLine();
  }

  switch (opts.headerKind) {
    case 'whole_deviation':
      return pickWhole(undefined, true);
    case 'whole_clarify':
      return pickWhole(undefined, false);
    case 'tech_review':
      return pickWhole('technical', true);
    case 'clarify': {
      const firstLineTask = openTasks.find((t) => !t.context?.wholeOffer && getTaskLineIds(t).length > 0);
      if (firstLineTask) {
        return {
          focusLineId: getTaskLineIds(firstLineTask)[0],
          focusFieldId: firstLineTask.context?.fieldId || undefined,
          focusTaskId: firstLineTask.id,
        };
      }
      return pickWhole(undefined, false);
    }
    case 'docs':
    case 'integrity':
      return {};
    default:
      return opts.lineId ? pickLine() : {};
  }
}

/** 逐级向上检查任意祖先节点是否处于折叠态（带环路保护，确保折叠爷爷节点时孙级一并隐藏） */
export function hasCollapsedAncestor(
  rowId: string,
  parentById: ReadonlyMap<string, string | null>,
  collapsedParents: ReadonlySet<string>,
): boolean {
  let cursor: string | null | undefined = parentById.get(rowId);
  const visited: Set<string> = new Set([rowId]);
  let hops = 0;
  while (cursor && hops < 64) {
    if (collapsedParents.has(cursor)) return true;
    if (visited.has(cursor)) break;
    visited.add(cursor);
    cursor = parentById.get(cursor);
    hops += 1;
  }
  return false;
}
