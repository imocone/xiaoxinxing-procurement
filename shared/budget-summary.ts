/* 全站唯一项目级全景预算与覆盖统计纯函数引擎（比价全景页面、顶部盘子条、双页预算 Excel 导出 100% 同口径） */
import type {
  Award,
  ComparisonColumnView,
  ComparisonEvaluationResponse,
  ComparisonExtraLineRow,
  ComparisonMatrixRow,
  ComparisonRiskFlag,
  ExchangeRateEntry,
  Follow,
  ItemBudgetEstimateDto,
} from './api.interface';
import { formatShanghaiDate } from './date';
import {
  convertMinorWithRate,
  isPositiveDecimal,
  scaleMinorBigInt,
  tryParseMinorBigInt,
} from './money';
import {
  originalQuote,
  summarizeScopedColumn,
  type ScopedQuoteSummary,
} from './quote-coverage';
import type { QuoteOrigin } from './review';

/** 仅按单行实质严重偏差/过期/隔离剔除（绝不因整单缺公章或仅清单改版待重报误杀全部正常报价） */
export const SINGLE_LINE_MAJOR_RISK_CODES: ReadonlySet<ComparisonRiskFlag['code']> = new Set([
  'LINE_MAJOR_DEVIATION',
  'TECH_REVIEW_FAILED',
  'EXPIRED_QUOTE',
  'INTEGRITY_HOLD',
  'NOT_CURRENT_RESPONSE',
  'INACTIVE_ITEM',
]);

export const HIGH_SPREAD_THRESHOLD_PCT = 30;

export type BudgetCoverageStatus =
  | 'locked'
  | 'multi_quoted'
  | 'single_quoted'
  | 'invited_waiting'
  | 'uninvited';

export type BudgetReferenceSource =
  | 'locked'
  | 'median'
  | 'single'
  | 'estimate'
  | 'included_in_host'
  | 'none';

export interface BudgetOfferSample {
  supplierId: string;
  supplierName: string;
  proposalVersionId: string;
  supplierVersionNo: number;
  amountMinor: string;
  originalCurrency: string;
  originalMinor: string | null;
  originalMinorUnit: number;
  singleLineRiskLabels: string[];
  excludedByToggle: boolean;
}

export interface BudgetWaitingSupplier {
  invitationId: string;
  supplierId: string;
  supplierName: string;
  dueDate: string | null;
  isOverdue: boolean;
  isRequote: boolean;
  statusLabel: string;
  recentDate: string | null;
}

export interface BudgetEliminatedSupplier {
  invitationId: string;
  supplierId: string;
  supplierName: string;
}

export interface BudgetEstimateResolved {
  id: string;
  estimateMinor: string;
  originalMinor: string;
  originalCurrency: string;
  originalMinorUnit: number;
  note: string | null;
  updatedAt: string;
  missingRate?: boolean;
}

export interface BudgetItemSummary {
  projectItemId: string;
  itemCode: string;
  name: string;
  modelSpec: string | null;
  quantityRaw: string | null;
  unit: string | null;
  categoryPath: string;
  assemblyGroup: string | null;
  parentId: string | null;
  itemRole: 'main' | 'accessory';
  coverageStatus: BudgetCoverageStatus;
  /** 有效报价（含价或含于主机/合报）独立供应商数量 */
  coveredSupplierCount: number;
  /** 参与金额统计的有效供应商数量 */
  pricedSupplierCount: number;
  /** 被「剔除单行重大偏差」开关筛掉的报价家数 */
  excludedOfferCount: number;
  /** 已被至少一家「含于主机」覆盖且本行无单独报价 */
  includedInHostOnly: boolean;
  includedSupplierNames: string[];
  bundleSupplierNames: string[];
  offers: BudgetOfferSample[];
  waitingSuppliers: BudgetWaitingSupplier[];
  eliminatedSuppliers: BudgetEliminatedSupplier[];
  hasOverdueWaiting: boolean;
  draftWaitingCount: number;
  minMinor: string | null;
  minSupplierName: string | null;
  medianMinor: string | null;
  maxMinor: string | null;
  maxSupplierName: string | null;
  spreadMinor: string | null;
  spreadPct: number | null;
  isHighSpread: boolean;
  hasSingleLineMajorIssue: boolean;
  singleLineIssueNotes: string[];
  lockedMinor: string | null;
  lockedSuppliers: string[];
  isBundleLocked: boolean;
  estimate: BudgetEstimateResolved | null;
  /** 当厂家已正式报价而历史预估仍存在时，可用于对比超支/结余 */
  estimateVarianceMinor: string | null;
  budgetMinor: string | null;
  budgetSource: BudgetReferenceSource;
}

export interface BudgetAssemblyGroupSummary {
  assemblyGroup: string;
  categoryPath: string;
  memberItemIds: string[];
  memberCount: number;
  coveredMemberCount: number;
  completeSupplierCount: number;
  isPartialGroup: boolean;
  minMinor: string | null;
  medianMinor: string | null;
  maxMinor: string | null;
  lockedMinor: string | null;
  budgetMinor: string | null;
  budgetSource: BudgetReferenceSource;
  perVendorAmountMinor: Record<string, string | null>;
}

export interface BudgetCategorySummary {
  categoryPath: string;
  itemCount: number;
  coveredCount: number;
  unquotedCount: number;
  lockedCount: number;
  minMinor: string | null;
  marketMedianMinor: string | null;
  budgetMinor: string | null;
  maxMinor: string | null;
}

export interface BudgetColumnTailLine {
  quoteLineId: string;
  supplierItemName: string;
  pricingRole: string;
  amountMinor: string;
  originalAmountMinor: string | null;
  currency: string;
  minorUnit: number;
}

export interface BudgetColumnReconciliation {
  proposalVersionId: string;
  supplierId: string;
  supplierName: string;
  currency: string;
  minorUnit: number;
  /** 当前表内可见设备行的实报小计（原币种） */
  tableSubtotalOriginalMinor: string;
  /** 当前表内可见设备行的实报小计（基准币种，缺汇率时为 null） */
  tableSubtotalTargetMinor: string | null;
  /** 原始报价单封面全价（原币种） */
  originalCoverMinor: string | null;
  /** 附1：原件封面全价 - 表内分项合计（原币种） */
  unallocatedTailOriginalMinor: string | null;
  /** 附1换算到基准币种（供顶部透明提醒） */
  unallocatedTailTargetMinor: string | null;
  /** 属于表尾未关联整包费的具体明细行 */
  tailLines: BudgetColumnTailLine[];
  missingRate: boolean;
}

export interface BudgetSupplierActionRow {
  invitationId: string;
  supplierId: string;
  supplierName: string;
  priority: number;
  statusCategory: 'overdue' | 'requote' | 'waiting' | 'deviation' | 'clarifying' | 'eliminated';
  statusText: string;
  dueDate: string | null;
  recentDate: string | null;
  affectedItemCodes: string[];
  openClarificationCount: number;
}

export interface BudgetTotals {
  currency: string;
  minorUnit: number;
  minMinor: string | null;
  marketMedianMinor: string | null;
  budgetMinor: string | null;
  maxMinor: string | null;
  lockedAmountMinor: string;
  estimateAmountMinor: string;
  /** 存在表尾未分摊费用的厂家数及具体明细行总数 */
  tailFeeSupplierCount: number;
  tailFeeLineCount: number;
  tailFeeTargetTotalMinor: string;
  counts: {
    total: number;
    locked: number;
    multiQuoted: number;
    singleQuoted: number;
    invitedWaiting: number;
    overdueWaiting: number;
    uninvited: number;
    includedInHost: number;
    highSpread: number;
    singleLineIssue: number;
    estimated: number;
    /** 最终预算盘子仍无金额支撑的缺口项数（未报且未填估价，或关闭了含估价） */
    unpricedGap: number;
  };
}

export interface ProjectBudgetSummary {
  currency: string;
  minorUnit: number;
  asOfDate: string;
  itemsById: Record<string, BudgetItemSummary>;
  orderedItems: BudgetItemSummary[];
  assemblyGroups: Record<string, BudgetAssemblyGroupSummary>;
  categories: BudgetCategorySummary[];
  totals: BudgetTotals;
  reconciliations: BudgetColumnReconciliation[];
  supplierActions: BudgetSupplierActionRow[];
}

export interface ComputeProjectBudgetInput {
  evaluation: ComparisonEvaluationResponse;
  awards?: readonly Award[];
  followItems?: readonly Follow[];
  estimates?: readonly ItemBudgetEstimateDto[];
  originsByVersionId?: Record<string, Record<string, QuoteOrigin> | undefined>;
  exchangeRates?: readonly ExchangeRateEntry[];
  options?: {
    excludeSingleLineMajorDeviation?: boolean;
    preferLocked?: boolean;
    includeEstimates?: boolean;
    visibleRowIds?: ReadonlySet<string>;
    selectedSupplierIds?: ReadonlySet<string>;
    todayShanghai?: string;
  };
}

/** 非负 BigInt 数组精确中位数（偶数取中间两项 Half-away-from-zero 均值） */
export function medianBigInt(values: readonly bigint[]): bigint | null {
  if (values.length === 0) return null;
  const sorted: bigint[] = [...values].sort((a: bigint, b: bigint) => (a < b ? -1 : a > b ? 1 : 0));
  const mid: number = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid];
  const sum: bigint = sorted[mid - 1] + sorted[mid];
  return sum >= 0n ? (sum + 1n) / 2n : (sum - 1n) / 2n;
}

function findRate(
  fromCurrency: string,
  toCurrency: string,
  rates: readonly ExchangeRateEntry[],
): string | null {
  const from: string = fromCurrency.trim().toUpperCase();
  const to: string = toCurrency.trim().toUpperCase();
  if (from === to) return '1';
  const hit = rates.find(
    (r: ExchangeRateEntry) =>
      r.fromCurrency.trim().toUpperCase() === from &&
      r.toCurrency.trim().toUpperCase() === to &&
      isPositiveDecimal(r.rate),
  );
  return hit ? hit.rate : null;
}

function convertToTargetMinor(
  minorStr: string | null | undefined,
  fromCurrency: string,
  fromMinorUnit: number,
  targetCurrency: string,
  targetMinorUnit: number,
  rates: readonly ExchangeRateEntry[],
): { minor: bigint | null; missingRate: boolean } {
  const parsed: bigint | null = tryParseMinorBigInt(minorStr);
  if (parsed === null) return { minor: null, missingRate: false };
  const from: string = fromCurrency.trim().toUpperCase();
  const to: string = targetCurrency.trim().toUpperCase();
  if (from === to) {
    return {
      minor: scaleMinorBigInt(parsed, fromMinorUnit, targetMinorUnit),
      missingRate: false,
    };
  }
  const rate = findRate(from, to, rates);
  if (!rate) return { minor: null, missingRate: true };
  return {
    minor: convertMinorWithRate(parsed, fromMinorUnit, rate, targetMinorUnit),
    missingRate: false,
  };
}

function getSingleLineRiskFlags(flags: readonly ComparisonRiskFlag[] | undefined): ComparisonRiskFlag[] {
  if (!flags?.length) return [];
  return flags.filter((rf: ComparisonRiskFlag) => SINGLE_LINE_MAJOR_RISK_CODES.has(rf.code));
}

function addNullableBigInt(a: bigint | null, b: bigint | null): bigint | null {
  if (a === null && b === null) return null;
  return (a ?? 0n) + (b ?? 0n);
}

function summarizeColumnWithOrigins(
  col: ComparisonColumnView,
  targetRows: readonly ComparisonMatrixRow[],
  allDemandRows: readonly ComparisonMatrixRow[],
  origins: Record<string, QuoteOrigin> | undefined,
): ScopedQuoteSummary {
  const zeroLineIds = new Set<string>();
  if (origins) {
    for (const [lid, o] of Object.entries(origins)) {
      if (o?.kind === 'zero') zeroLineIds.add(lid);
    }
  }
  const lineById = new Map(col.lines.map((l) => [l.id, l]));
  return summarizeScopedColumn(col, targetRows, {
    allRows: allDemandRows,
    zeroLineIds,
    getGroupCodes: (lid) => {
      const origin = origins?.[lid];
      if (origin?.groupCodes?.length) return origin.groupCodes;
      const line = lineById.get(lid);
      return line?.groupCodes ?? [];
    },
    getPartKind: (lid) => origins?.[lid]?.partKind ?? lineById.get(lid)?.partKind,
    getParentLineNo: (lid) => origins?.[lid]?.parentLineNo ?? lineById.get(lid)?.parentLineNo,
  });
}

export function computeProjectBudgetSummary(
  input: ComputeProjectBudgetInput,
): ProjectBudgetSummary {
  const {
    evaluation,
    awards = [],
    followItems = [],
    estimates = [],
    originsByVersionId = {},
    exchangeRates = [],
    options = {},
  } = input;

  const excludeMajor = options.excludeSingleLineMajorDeviation === true;
  const preferLocked = options.preferLocked !== false;
  const includeEstimates = options.includeEstimates !== false;
  const today = options.todayShanghai || formatShanghaiDate();
  const targetCurrency = (evaluation.combination?.comparisonCurrency || 'CNY').trim().toUpperCase();
  const targetMinorUnit = evaluation.combination?.minorUnit ?? 2;

  const allDemandRows: ComparisonMatrixRow[] = evaluation.targetItems.filter(
    (r: ComparisonMatrixRow) => !r.contextOnly && r.itemKind === 'demand' && !r.inactive,
  );
  const visibleRows: ComparisonMatrixRow[] = options.visibleRowIds
    ? allDemandRows.filter((r: ComparisonMatrixRow) => options.visibleRowIds!.has(r.projectItemId))
    : allDemandRows;

  // 当前有效列（遵循前端选厂过滤，默认全项目所有有效报价列）
  const activeColumns: ComparisonColumnView[] = evaluation.columns.filter((col: ComparisonColumnView) => {
    if (col.currentResponse === false || col.integrityHold) return false;
    if (options.selectedSupplierIds && !options.selectedSupplierIds.has(col.supplierId)) {
      return false;
    }
    return true;
  });

  // 1) 索引有效锁定（withdrawn == null）
  const activeAwards: Award[] = awards.filter((a: Award) => !a.withdrawn);
  const lockedByItemId = new Map<
    string,
    { minor: bigint | null; suppliers: Set<string>; isBundle: boolean; lineIds: Set<string> }
  >();
  // 检测同一 award 内同一 lineId 覆盖了多少项（多于 1 项为整套合报锁定，防止重复加总）
  const lineItemCountByAwardLine = new Map<string, number>();
  for (const aw of activeAwards) {
    for (const ent of aw.entries) {
      const k = `${aw.id}::${ent.lineId}`;
      lineItemCountByAwardLine.set(k, (lineItemCountByAwardLine.get(k) ?? 0) + 1);
    }
  }
  const awardLineAmountByKey = new Map<string, bigint>();
  for (const aw of activeAwards) {
    for (const ent of aw.entries) {
      const k = `${aw.id}::${ent.lineId}`;
      const isBundle = (lineItemCountByAwardLine.get(k) ?? 1) > 1;
      const converted = convertToTargetMinor(
        ent.amount,
        ent.currency || targetCurrency,
        ent.minorUnit ?? targetMinorUnit,
        targetCurrency,
        targetMinorUnit,
        exchangeRates,
      );
      if (converted.minor !== null && !awardLineAmountByKey.has(k)) {
        awardLineAmountByKey.set(k, converted.minor);
      }
      const cur = lockedByItemId.get(ent.itemId) ?? {
        minor: null,
        suppliers: new Set<string>(),
        isBundle: false,
        lineIds: new Set<string>(),
      };
      cur.suppliers.add(aw.supplier);
      cur.lineIds.add(k);
      if (isBundle) {
        cur.isBundle = true;
      } else if (converted.minor !== null) {
        cur.minor = (cur.minor ?? 0n) + converted.minor;
      }
      lockedByItemId.set(ent.itemId, cur);
    }
  }

  // 2) 索引内部参考估价
  const estimateByItemId = new Map<string, BudgetEstimateResolved>();
  for (const est of estimates) {
    const conv = convertToTargetMinor(
      est.estimateMinor,
      est.currency || targetCurrency,
      est.minorUnit ?? targetMinorUnit,
      targetCurrency,
      targetMinorUnit,
      exchangeRates,
    );
    estimateByItemId.set(est.projectItemId, {
      id: est.id,
      estimateMinor: conv.minor !== null ? conv.minor.toString() : est.estimateMinor,
      originalMinor: est.estimateMinor,
      originalCurrency: est.currency || targetCurrency,
      originalMinorUnit: est.minorUnit ?? targetMinorUnit,
      note: est.note ?? null,
      updatedAt: est.updatedAt,
      missingRate: conv.missingRate,
    });
  }

  // 3) 索引每台设备的已发询、草稿、已淘汰厂家（来自 v2_qry_follow）
  const activeFollows: Follow[] = followItems.filter(
    (f: Follow) => !f.newer && f.status !== 'declined',
  );
  const sentFollowsByItemId = new Map<string, Follow[]>();
  const eliminatedFollowsByItemId = new Map<string, Follow[]>();
  const draftCountByItemId = new Map<string, number>();

  for (const f of activeFollows) {
    if (f.eliminated) {
      for (const itemId of f.ever ?? []) {
        const list = eliminatedFollowsByItemId.get(itemId) ?? [];
        if (!list.some((x) => x.supplierId === f.supplierId)) list.push(f);
        eliminatedFollowsByItemId.set(itemId, list);
      }
      continue;
    }
    if (f.status !== 'draft') {
      for (const itemId of Object.keys(f.sent ?? {})) {
        const list = sentFollowsByItemId.get(itemId) ?? [];
        if (!list.some((x) => x.invitationId === f.invitationId)) list.push(f);
        sentFollowsByItemId.set(itemId, list);
      }
    }
    for (const d of f.drafts ?? []) {
      for (const u of d.payload?.upsertItems ?? []) {
        if (u.projectItemId) {
          draftCountByItemId.set(u.projectItemId, (draftCountByItemId.get(u.projectItemId) ?? 0) + 1);
        }
      }
    }
  }

  // 4) 计算每一台可见设备的 BudgetItemSummary
  const itemsById: Record<string, BudgetItemSummary> = {};
  const orderedItems: BudgetItemSummary[] = [];

  for (const row of visibleRows) {
    // 同供应商去重：若同一供应商有多份方案覆盖本行，优先取其有效最低价（保持“同厂只计一家”）
    const bestOfferBySupplier = new Map<
      string,
      { sample: BudgetOfferSample; amount: bigint; hasMajor: boolean }
    >();
    const includedSuppliers = new Map<string, string>();
    const bundleSuppliers = new Map<string, string>();
    const coveredSupplierIds = new Set<string>();
    const singleLineIssueNotes: string[] = [];

    for (const col of activeColumns) {
      const cell = row.cellsByVersionId[col.proposalVersionId];
      if (!cell) continue;
      const singleRisks = getSingleLineRiskFlags(cell.riskFlags);
      const hasMajor = singleRisks.length > 0;
      const riskLabels = singleRisks.map((rf) => rf.label);

      if (cell.status === 'included_in_line') {
        coveredSupplierIds.add(col.supplierId);
        includedSuppliers.set(col.supplierId, col.supplierName);
        continue;
      }
      if (cell.status === 'priced_bundle') {
        coveredSupplierIds.add(col.supplierId);
        bundleSuppliers.set(col.supplierId, col.supplierName);
        if (hasMajor) {
          singleLineIssueNotes.push(`${col.supplierName}：${riskLabels.join('、')}`);
        }
        continue;
      }
      if (
        cell.status === 'priced_single' ||
        cell.status === 'free_of_charge'
      ) {
        // 优先使用 v2.5 权威统一币种排名金额；若因单位措辞/他行必配费未归属等原因退出单行排名，
        // 仍按该行真实实报金额（comparableMinor / groupTotalMinor / lineTotalMinor）换算纳入预算统计，绝不误判为红色「未报价」！
        let resolvedTargetAmt = tryParseMinorBigInt(cell.rankAmountMinor);
        const rawOrigMinorStr =
          cell.comparableMinor ??
          cell.lines?.[0]?.groupTotalMinor ??
          cell.lineTotalMinor ??
          null;
        if (resolvedTargetAmt === null && rawOrigMinorStr !== null) {
          const conv = convertToTargetMinor(
            rawOrigMinorStr,
            col.currency,
            col.minorUnit,
            targetCurrency,
            targetMinorUnit,
            exchangeRates,
          );
          resolvedTargetAmt = conv.minor;
        }
        // 即使缺汇率无法换算，只要厂家确实报了价，也计入已覆盖，避免误标「未报价」
        if (resolvedTargetAmt !== null) {
          coveredSupplierIds.add(col.supplierId);
          const reqChangeLabels = (cell.riskFlags ?? [])
            .filter((rf) => rf.code === 'REQUIREMENT_CHANGED')
            .map((rf) => rf.label);
          const sample: BudgetOfferSample = {
            supplierId: col.supplierId,
            supplierName: col.supplierName,
            proposalVersionId: col.proposalVersionId,
            supplierVersionNo: col.supplierVersionNo,
            amountMinor: resolvedTargetAmt.toString(),
            originalCurrency: col.currency,
            originalMinor: rawOrigMinorStr,
            originalMinorUnit: col.minorUnit,
            singleLineRiskLabels: [...riskLabels, ...reqChangeLabels],
            excludedByToggle: excludeMajor && hasMajor,
          };
          const prev = bestOfferBySupplier.get(col.supplierId);
          if (!prev || resolvedTargetAmt < prev.amount) {
            bestOfferBySupplier.set(col.supplierId, { sample, amount: resolvedTargetAmt, hasMajor });
          }
          if (hasMajor) {
            singleLineIssueNotes.push(`${col.supplierName}：${riskLabels.join('、')}`);
          }
        } else if (cell.status === 'free_of_charge' || rawOrigMinorStr !== null) {
          coveredSupplierIds.add(col.supplierId);
          if (cell.status === 'free_of_charge') {
            includedSuppliers.set(col.supplierId, col.supplierName);
          }
        }
      }
    }

    const offers: BudgetOfferSample[] = Array.from(bestOfferBySupplier.values())
      .sort((a, b) => (a.amount < b.amount ? -1 : a.amount > b.amount ? 1 : 0))
      .map((x) => x.sample);

    const activeOffers: Array<{ sample: BudgetOfferSample; amount: bigint }> = offers
      .filter((o) => !o.excludedByToggle)
      .map((sample) => ({ sample, amount: BigInt(sample.amountMinor) }));
    const excludedOfferCount = offers.length - activeOffers.length;

    const minEntry = activeOffers.length > 0 ? activeOffers[0] : null;
    const maxEntry = activeOffers.length > 0 ? activeOffers[activeOffers.length - 1] : null;
    const medBig = medianBigInt(activeOffers.map((x) => x.amount));
    const spreadBig =
      minEntry && maxEntry && activeOffers.length >= 2 ? maxEntry.amount - minEntry.amount : null;
    const spreadPct =
      spreadBig !== null && minEntry && minEntry.amount > 0n
        ? Math.round(Number((spreadBig * 100n) / minEntry.amount))
        : null;
    const isHighSpread =
      activeOffers.length >= 2 && spreadPct !== null && spreadPct >= HIGH_SPREAD_THRESHOLD_PCT;

    const lockRec = lockedByItemId.get(row.projectItemId);
    const lockedMinorBig = lockRec && !lockRec.isBundle ? lockRec.minor : null;
    const estRec = estimateByItemId.get(row.projectItemId) ?? null;
    const estMinorBig =
      estRec && !estRec.missingRate ? tryParseMinorBigInt(estRec.estimateMinor) : null;

    // 统计已询未报厂家（排除已有效覆盖的供应商）
    const waitingSuppliers: BudgetWaitingSupplier[] = [];
    for (const f of sentFollowsByItemId.get(row.projectItemId) ?? []) {
      if (coveredSupplierIds.has(f.supplierId)) continue;
      const dueDate = f.due ? f.due.slice(0, 10) : null;
      const isOverdue = Boolean(dueDate && dueDate < today);
      const isRequote = Boolean(f.listChanges?.sent && f.listChanges.sent > 0);
      waitingSuppliers.push({
        invitationId: f.invitationId,
        supplierId: f.supplierId,
        supplierName: f.supplier,
        dueDate,
        isOverdue,
        isRequote,
        statusLabel: isRequote
          ? isOverdue
            ? '待重报（已逾期）'
            : '已让重报'
          : isOverdue
            ? '待报价（已逾期）'
            : '等报价',
        recentDate: f.recent?.date ? f.recent.date.slice(0, 10) : null,
      });
    }
    waitingSuppliers.sort((a, b) => {
      if (a.isOverdue !== b.isOverdue) return a.isOverdue ? -1 : 1;
      return (a.dueDate ?? '9999-99-99').localeCompare(b.dueDate ?? '9999-99-99');
    });

    const eliminatedSuppliers: BudgetEliminatedSupplier[] = (
      eliminatedFollowsByItemId.get(row.projectItemId) ?? []
    ).map((f) => ({
      invitationId: f.invitationId,
      supplierId: f.supplierId,
      supplierName: f.supplier,
    }));

    const coveredSupplierCount = coveredSupplierIds.size;
    const includedInHostOnly =
      activeOffers.length === 0 && offers.length === 0 && includedSuppliers.size > 0;

    let coverageStatus: BudgetCoverageStatus;
    if (lockRec && lockRec.suppliers.size > 0) {
      coverageStatus = 'locked';
    } else if (coveredSupplierCount >= 2) {
      coverageStatus = 'multi_quoted';
    } else if (coveredSupplierCount === 1) {
      coverageStatus = 'single_quoted';
    } else if (waitingSuppliers.length > 0) {
      coverageStatus = 'invited_waiting';
    } else {
      coverageStatus = 'uninvited';
    }

    let budgetBig: bigint | null = null;
    let budgetSource: BudgetReferenceSource = 'none';
    if (preferLocked && lockedMinorBig !== null) {
      budgetBig = lockedMinorBig;
      budgetSource = 'locked';
    } else if (medBig !== null) {
      budgetBig = medBig;
      budgetSource = activeOffers.length >= 2 ? 'median' : 'single';
    } else if (includeEstimates && estMinorBig !== null) {
      budgetBig = estMinorBig;
      budgetSource = 'estimate';
    } else if (includedInHostOnly) {
      budgetBig = null;
      budgetSource = 'included_in_host';
    }

    const estimateVarianceMinor =
      estMinorBig !== null && medBig !== null ? (medBig - estMinorBig).toString() : null;

    const itemSummary: BudgetItemSummary = {
      projectItemId: row.projectItemId,
      itemCode: row.itemCode,
      name: row.name,
      modelSpec: row.modelSpec ?? null,
      quantityRaw: row.quantityRaw ?? null,
      unit: row.unit ?? null,
      categoryPath: (row.categoryPath ?? '').trim() || '未分工艺工段',
      assemblyGroup: (row.assemblyGroup ?? '').trim() || null,
      parentId: row.parentId ?? null,
      itemRole: row.itemRole ?? (row.parentId ? 'accessory' : 'main'),
      coverageStatus,
      coveredSupplierCount,
      pricedSupplierCount: activeOffers.length,
      excludedOfferCount,
      includedInHostOnly,
      includedSupplierNames: Array.from(includedSuppliers.values()),
      bundleSupplierNames: Array.from(bundleSuppliers.values()),
      offers,
      waitingSuppliers,
      eliminatedSuppliers,
      hasOverdueWaiting: waitingSuppliers.some((w) => w.isOverdue),
      draftWaitingCount: draftCountByItemId.get(row.projectItemId) ?? 0,
      minMinor: minEntry ? minEntry.amount.toString() : null,
      minSupplierName: minEntry ? minEntry.sample.supplierName : null,
      medianMinor: medBig !== null ? medBig.toString() : null,
      maxMinor: maxEntry ? maxEntry.amount.toString() : null,
      maxSupplierName: maxEntry ? maxEntry.sample.supplierName : null,
      spreadMinor: spreadBig !== null ? spreadBig.toString() : null,
      spreadPct,
      isHighSpread,
      hasSingleLineMajorIssue: singleLineIssueNotes.length > 0,
      singleLineIssueNotes,
      lockedMinor: lockedMinorBig !== null ? lockedMinorBig.toString() : null,
      lockedSuppliers: lockRec ? Array.from(lockRec.suppliers) : [],
      isBundleLocked: Boolean(lockRec?.isBundle),
      estimate: estRec,
      estimateVarianceMinor,
      budgetMinor: budgetBig !== null ? budgetBig.toString() : null,
      budgetSource,
    };

    itemsById[row.projectItemId] = itemSummary;
    orderedItems.push(itemSummary);
  }

  // 5) 成套机组整组汇总（按同厂整组实报算最低/中位/最高，杜绝主配重复叠加）
  const visibleRowsByAg = new Map<string, ComparisonMatrixRow[]>();
  for (const row of visibleRows) {
    const ag = (row.assemblyGroup ?? '').trim();
    if (!ag) continue;
    const list = visibleRowsByAg.get(ag) ?? [];
    list.push(row);
    visibleRowsByAg.set(ag, list);
  }

  const assemblyGroups: Record<string, BudgetAssemblyGroupSummary> = {};
  for (const [ag, members] of visibleRowsByAg.entries()) {
    const bestCompleteBySupplier = new Map<string, bigint>();
    const perVendorAmountMinor: Record<string, string | null> = {};

    for (const col of activeColumns) {
      const s = summarizeColumnWithOrigins(
        col,
        members,
        allDemandRows,
        originsByVersionId[col.proposalVersionId],
      );
      if (s.coveredCount === 0 || s.hold || s.amountMinor === null) {
        if (!(col.supplierId in perVendorAmountMinor)) {
          perVendorAmountMinor[col.supplierId] = null;
        }
        continue;
      }
      const conv = convertToTargetMinor(
        s.amountMinor,
        col.currency,
        col.minorUnit,
        targetCurrency,
        targetMinorUnit,
        exchangeRates,
      );
      if (conv.minor === null) continue;
      // 保留该厂显示值（同厂多方案取覆盖最多或最低价）
      const prevDisp = perVendorAmountMinor[col.supplierId];
      if (!prevDisp || conv.minor < BigInt(prevDisp)) {
        perVendorAmountMinor[col.supplierId] = conv.minor.toString();
      }
      if (s.coveredCount === s.totalCount && s.quantityShortCount === 0 && conv.minor > 0n) {
        const hasMemberMajor =
          excludeMajor &&
          members.some((m) =>
            getSingleLineRiskFlags(m.cellsByVersionId[col.proposalVersionId]?.riskFlags).length > 0,
          );
        if (!hasMemberMajor) {
          const prev = bestCompleteBySupplier.get(col.supplierId);
          if (prev === undefined || conv.minor < prev) {
            bestCompleteBySupplier.set(col.supplierId, conv.minor);
          }
        }
      }
    }

    const completeAmounts = Array.from(bestCompleteBySupplier.values()).sort((a, b) =>
      a < b ? -1 : a > b ? 1 : 0,
    );

    // 计算机组全锁金额（按 award line 去重，防止合报整套锁双算）
    const memberSummaries = members.map((m) => itemsById[m.projectItemId]);
    const allMembersLocked =
      memberSummaries.length > 0 &&
      memberSummaries.every((ms) => ms.coverageStatus === 'locked');
    let groupLockedBig: bigint | null = null;
    if (allMembersLocked) {
      const seenLockLines = new Set<string>();
      let acc = 0n;
      let anyLockAmt = false;
      for (const m of members) {
        const lockRec = lockedByItemId.get(m.projectItemId);
        if (!lockRec) continue;
        for (const lk of lockRec.lineIds) {
          if (seenLockLines.has(lk)) continue;
          seenLockLines.add(lk);
          const amt = awardLineAmountByKey.get(lk);
          if (amt !== undefined) {
            acc += amt;
            anyLockAmt = true;
          }
        }
      }
      if (anyLockAmt) groupLockedBig = acc;
    }

    const coveredMemberCount = memberSummaries.filter(
      (ms) => ms.coverageStatus === 'locked' || ms.coveredSupplierCount > 0,
    ).length;

    let minBig: bigint | null = null;
    let medBig: bigint | null = null;
    let maxBig: bigint | null = null;
    let isPartialGroup = false;

    if (completeAmounts.length > 0) {
      minBig = completeAmounts[0];
      medBig = medianBigInt(completeAmounts);
      maxBig = completeAmounts[completeAmounts.length - 1];
    } else {
      isPartialGroup = true;
      for (const ms of memberSummaries) {
        minBig = addNullableBigInt(minBig, tryParseMinorBigInt(ms.minMinor));
        medBig = addNullableBigInt(medBig, tryParseMinorBigInt(ms.medianMinor));
        maxBig = addNullableBigInt(maxBig, tryParseMinorBigInt(ms.maxMinor));
      }
    }

    let budgetBig: bigint | null = null;
    let budgetSource: BudgetReferenceSource = 'none';
    if (preferLocked && groupLockedBig !== null) {
      budgetBig = groupLockedBig;
      budgetSource = 'locked';
    } else if (medBig !== null) {
      budgetBig = medBig;
      budgetSource = completeAmounts.length >= 2 ? 'median' : 'single';
    } else if (includeEstimates) {
      let estAcc: bigint | null = null;
      for (const ms of memberSummaries) {
        estAcc = addNullableBigInt(estAcc, tryParseMinorBigInt(ms.budgetMinor));
      }
      if (estAcc !== null) {
        budgetBig = estAcc;
        budgetSource = 'estimate';
      }
    }

    assemblyGroups[ag] = {
      assemblyGroup: ag,
      categoryPath: (members[0]?.categoryPath ?? '').trim() || '未分工艺工段',
      memberItemIds: members.map((m) => m.projectItemId),
      memberCount: members.length,
      coveredMemberCount,
      completeSupplierCount: completeAmounts.length,
      isPartialGroup,
      minMinor: minBig !== null ? minBig.toString() : null,
      medianMinor: medBig !== null ? medBig.toString() : null,
      maxMinor: maxBig !== null ? maxBig.toString() : null,
      lockedMinor: groupLockedBig !== null ? groupLockedBig.toString() : null,
      budgetMinor: budgetBig !== null ? budgetBig.toString() : null,
      budgetSource,
      perVendorAmountMinor,
    };
  }

  // 6) 按工段和全项目汇总计算单元（成套机组整组计一次 + 非机组主配家族防重算 + 独立设备）
  const visibleRowById = new Map(visibleRows.map((r) => [r.projectItemId, r]));
  const nonAgChildrenByParent = new Map<string, ComparisonMatrixRow[]>();
  for (const row of visibleRows) {
    if ((row.assemblyGroup ?? '').trim()) continue;
    if (row.parentId && visibleRowById.has(row.parentId)) {
      const p = visibleRowById.get(row.parentId)!;
      if (!(p.assemblyGroup ?? '').trim()) {
        const list = nonAgChildrenByParent.get(row.parentId) ?? [];
        list.push(row);
        nonAgChildrenByParent.set(row.parentId, list);
      }
    }
  }

  const categoryOrder: string[] = [];
  const catAcc = new Map<
    string,
    {
      itemCount: number;
      coveredCount: number;
      unquotedCount: number;
      lockedCount: number;
      min: bigint | null;
      marketMed: bigint | null;
      budget: bigint | null;
      max: bigint | null;
    }
  >();
  const ensureCat = (cat: string) => {
    if (!catAcc.has(cat)) {
      categoryOrder.push(cat);
      catAcc.set(cat, {
        itemCount: 0,
        coveredCount: 0,
        unquotedCount: 0,
        lockedCount: 0,
        min: null,
        marketMed: null,
        budget: null,
        max: null,
      });
    }
    return catAcc.get(cat)!;
  };

  for (const it of orderedItems) {
    const c = ensureCat(it.categoryPath);
    c.itemCount += 1;
    if (it.coverageStatus === 'locked') c.lockedCount += 1;
    if (it.coverageStatus === 'locked' || it.coveredSupplierCount > 0) {
      c.coveredCount += 1;
    } else {
      c.unquotedCount += 1;
    }
  }

  // 把成套机组作为整体单元加进对应工段
  const consumedItemIds = new Set<string>();
  for (const grp of Object.values(assemblyGroups)) {
    for (const id of grp.memberItemIds) consumedItemIds.add(id);
    const c = ensureCat(grp.categoryPath);
    c.min = addNullableBigInt(c.min, tryParseMinorBigInt(grp.minMinor));
    c.marketMed = addNullableBigInt(c.marketMed, tryParseMinorBigInt(grp.medianMinor));
    c.budget = addNullableBigInt(c.budget, tryParseMinorBigInt(grp.budgetMinor));
    c.max = addNullableBigInt(c.max, tryParseMinorBigInt(grp.maxMinor));
  }

  // 非机组主项+下挂子项：若存在任一子项被某厂含于主机，整家族按同厂合计避免双算
  for (const [parentId, children] of nonAgChildrenByParent.entries()) {
    if (consumedItemIds.has(parentId)) continue;
    const hasMixedIncluded = children.some((ch) => itemsById[ch.projectItemId]?.includedSupplierNames.length > 0);
    if (!hasMixedIncluded) continue;
    const family = [visibleRowById.get(parentId)!, ...children];
    for (const fRow of family) consumedItemIds.add(fRow.projectItemId);

    const bestFamilyBySup = new Map<string, bigint>();
    for (const col of activeColumns) {
      const s = summarizeColumnWithOrigins(col, family, allDemandRows, originsByVersionId[col.proposalVersionId]);
      if (s.hold || s.coveredCount !== s.totalCount || s.quantityShortCount > 0 || s.amountMinor === null) {
        continue;
      }
      const hasMajor =
        excludeMajor &&
        family.some((m) => getSingleLineRiskFlags(m.cellsByVersionId[col.proposalVersionId]?.riskFlags).length > 0);
      if (hasMajor) continue;
      const conv = convertToTargetMinor(
        s.amountMinor,
        col.currency,
        col.minorUnit,
        targetCurrency,
        targetMinorUnit,
        exchangeRates,
      );
      if (conv.minor === null) continue;
      const prev = bestFamilyBySup.get(col.supplierId);
      if (prev === undefined || conv.minor < prev) bestFamilyBySup.set(col.supplierId, conv.minor);
    }
    const vals = Array.from(bestFamilyBySup.values()).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const c = ensureCat(itemsById[parentId].categoryPath);
    if (vals.length > 0) {
      const med = medianBigInt(vals);
      c.min = addNullableBigInt(c.min, vals[0]);
      c.marketMed = addNullableBigInt(c.marketMed, med);
      c.max = addNullableBigInt(c.max, vals[vals.length - 1]);
      // 家族若全部锁定则优先锁定价，否则取整家族中位
      const allLocked = family.every((r) => itemsById[r.projectItemId]?.coverageStatus === 'locked');
      let famLocked: bigint | null = null;
      if (allLocked && preferLocked) {
        const seen = new Set<string>();
        let acc = 0n;
        for (const r of family) {
          for (const lk of lockedByItemId.get(r.projectItemId)?.lineIds ?? []) {
            if (seen.has(lk)) continue;
            seen.add(lk);
            acc += awardLineAmountByKey.get(lk) ?? 0n;
          }
        }
        famLocked = acc;
      }
      c.budget = addNullableBigInt(c.budget, famLocked ?? med);
    } else {
      for (const r of family) {
        const it = itemsById[r.projectItemId];
        c.min = addNullableBigInt(c.min, tryParseMinorBigInt(it.minMinor));
        c.marketMed = addNullableBigInt(c.marketMed, tryParseMinorBigInt(it.medianMinor));
        c.budget = addNullableBigInt(c.budget, tryParseMinorBigInt(it.budgetMinor));
        c.max = addNullableBigInt(c.max, tryParseMinorBigInt(it.maxMinor));
      }
    }
  }

  // 其余独立设备（含未归并的独立主项/子项）
  for (const it of orderedItems) {
    if (consumedItemIds.has(it.projectItemId)) continue;
    const c = ensureCat(it.categoryPath);
    c.min = addNullableBigInt(c.min, tryParseMinorBigInt(it.minMinor));
    c.marketMed = addNullableBigInt(c.marketMed, tryParseMinorBigInt(it.medianMinor));
    c.budget = addNullableBigInt(c.budget, tryParseMinorBigInt(it.budgetMinor));
    c.max = addNullableBigInt(c.max, tryParseMinorBigInt(it.maxMinor));
  }

  const categories: BudgetCategorySummary[] = categoryOrder.map((cat) => {
    const a = catAcc.get(cat)!;
    return {
      categoryPath: cat,
      itemCount: a.itemCount,
      coveredCount: a.coveredCount,
      unquotedCount: a.unquotedCount,
      lockedCount: a.lockedCount,
      minMinor: a.min !== null ? a.min.toString() : null,
      marketMedianMinor: a.marketMed !== null ? a.marketMed.toString() : null,
      budgetMinor: a.budget !== null ? a.budget.toString() : null,
      maxMinor: a.max !== null ? a.max.toString() : null,
    };
  });

  // 7) 表底 3 行财务勾稽（附1表尾未关联费 + 附2原件封面全价）
  const extraByVersion = new Map<string, ComparisonExtraLineRow[]>();
  for (const er of evaluation.extraRows ?? []) {
    const list = extraByVersion.get(er.proposalVersionId) ?? [];
    list.push(er);
    extraByVersion.set(er.proposalVersionId, list);
  }

  const reconciliations: BudgetColumnReconciliation[] = [];
  let tailFeeSupplierCount = 0;
  let tailFeeLineCount = 0;
  let tailFeeTargetTotalBig = 0n;

  for (const col of activeColumns) {
    const summary = summarizeColumnWithOrigins(
      col,
      visibleRows,
      allDemandRows,
      originsByVersionId[col.proposalVersionId],
    );
    const subOrig = tryParseMinorBigInt(summary.amountMinor) ?? 0n;
    const origCover = tryParseMinorBigInt(originalQuote(col).amount);
    const tailOrig = origCover !== null ? origCover - subOrig : null;

    const subTargetConv = convertToTargetMinor(
      subOrig.toString(),
      col.currency,
      col.minorUnit,
      targetCurrency,
      targetMinorUnit,
      exchangeRates,
    );
    const tailTargetConv =
      tailOrig !== null
        ? convertToTargetMinor(
            tailOrig.toString(),
            col.currency,
            col.minorUnit,
            targetCurrency,
            targetMinorUnit,
            exchangeRates,
          )
        : { minor: null, missingRate: false };

    const rawExtras = extraByVersion.get(col.proposalVersionId) ?? [];
    const tailLines: BudgetColumnTailLine[] = [];
    for (const er of rawExtras) {
      const amtConv = convertToTargetMinor(
        er.amountMinor,
        col.currency,
        col.minorUnit,
        targetCurrency,
        targetMinorUnit,
        exchangeRates,
      );
      if (amtConv.minor === null && tryParseMinorBigInt(er.amountMinor) === null) continue;
      tailLines.push({
        quoteLineId: er.quoteLineId,
        supplierItemName: er.supplierItemName,
        pricingRole: er.pricingRole,
        amountMinor: (amtConv.minor ?? 0n).toString(),
        originalAmountMinor: er.amountMinor,
        currency: col.currency,
        minorUnit: col.minorUnit,
      });
    }

    if (tailOrig !== null && tailOrig !== 0n) {
      tailFeeSupplierCount += 1;
      tailFeeLineCount += Math.max(tailLines.length, 1);
      if (tailTargetConv.minor !== null) {
        tailFeeTargetTotalBig += tailTargetConv.minor;
      }
    }

    reconciliations.push({
      proposalVersionId: col.proposalVersionId,
      supplierId: col.supplierId,
      supplierName: col.supplierName,
      currency: col.currency,
      minorUnit: col.minorUnit,
      tableSubtotalOriginalMinor: subOrig.toString(),
      tableSubtotalTargetMinor: subTargetConv.minor !== null ? subTargetConv.minor.toString() : null,
      originalCoverMinor: origCover !== null ? origCover.toString() : null,
      unallocatedTailOriginalMinor: tailOrig !== null && tailOrig !== 0n ? tailOrig.toString() : null,
      unallocatedTailTargetMinor:
        tailTargetConv.minor !== null && tailTargetConv.minor !== 0n
          ? tailTargetConv.minor.toString()
          : null,
      tailLines,
      missingRate: subTargetConv.missingRate || tailTargetConv.missingRate,
    });
  }

  // 8) 汇总全项目 Totals
  let totMin: bigint | null = null;
  let totMarketMed: bigint | null = null;
  let totBudget: bigint | null = null;
  let totMax: bigint | null = null;
  for (const cat of categories) {
    totMin = addNullableBigInt(totMin, tryParseMinorBigInt(cat.minMinor));
    totMarketMed = addNullableBigInt(totMarketMed, tryParseMinorBigInt(cat.marketMedianMinor));
    totBudget = addNullableBigInt(totBudget, tryParseMinorBigInt(cat.budgetMinor));
    totMax = addNullableBigInt(totMax, tryParseMinorBigInt(cat.maxMinor));
  }

  let lockedAmountBig = 0n;
  const seenAllLockLines = new Set<string>();
  for (const it of orderedItems) {
    const lr = lockedByItemId.get(it.projectItemId);
    if (!lr) continue;
    for (const lk of lr.lineIds) {
      if (seenAllLockLines.has(lk)) continue;
      seenAllLockLines.add(lk);
      lockedAmountBig += awardLineAmountByKey.get(lk) ?? 0n;
    }
  }
  let estimateAmountBig = 0n;
  for (const it of orderedItems) {
    if (it.budgetSource === 'estimate' && it.budgetMinor !== null) {
      estimateAmountBig += BigInt(it.budgetMinor);
    }
  }

  const totals: BudgetTotals = {
    currency: targetCurrency,
    minorUnit: targetMinorUnit,
    minMinor: totMin !== null ? totMin.toString() : null,
    marketMedianMinor: totMarketMed !== null ? totMarketMed.toString() : null,
    budgetMinor: totBudget !== null ? totBudget.toString() : null,
    maxMinor: totMax !== null ? totMax.toString() : null,
    lockedAmountMinor: lockedAmountBig.toString(),
    estimateAmountMinor: estimateAmountBig.toString(),
    tailFeeSupplierCount,
    tailFeeLineCount,
    tailFeeTargetTotalMinor: tailFeeTargetTotalBig.toString(),
    counts: {
      total: orderedItems.length,
      locked: orderedItems.filter((x) => x.coverageStatus === 'locked').length,
      multiQuoted: orderedItems.filter((x) => x.coverageStatus === 'multi_quoted').length,
      singleQuoted: orderedItems.filter((x) => x.coverageStatus === 'single_quoted').length,
      invitedWaiting: orderedItems.filter((x) => x.coverageStatus === 'invited_waiting').length,
      overdueWaiting: orderedItems.filter(
        (x) => x.coverageStatus === 'invited_waiting' && x.hasOverdueWaiting,
      ).length,
      uninvited: orderedItems.filter((x) => x.coverageStatus === 'uninvited').length,
      includedInHost: orderedItems.filter((x) => x.includedInHostOnly).length,
      highSpread: orderedItems.filter((x) => x.isHighSpread).length,
      singleLineIssue: orderedItems.filter((x) => x.hasSingleLineMajorIssue).length,
      estimated: orderedItems.filter((x) => x.estimate !== null).length,
      unpricedGap: orderedItems.filter(
        (x) => x.budgetMinor === null && !x.includedInHostOnly && x.coverageStatus !== 'locked',
      ).length,
    },
  };

  // 9) 底部供应商催办/异常/淘汰一览
  const itemCodeById = new Map(allDemandRows.map((r) => [r.projectItemId, r.itemCode]));
  const majorIssueCodesBySupplier = new Map<string, string[]>();
  for (const it of orderedItems) {
    for (const o of it.offers) {
      if (o.singleLineRiskLabels.length > 0) {
        const list = majorIssueCodesBySupplier.get(o.supplierId) ?? [];
        if (!list.includes(it.itemCode)) list.push(it.itemCode);
        majorIssueCodesBySupplier.set(o.supplierId, list);
      }
    }
  }

  const supplierActions: BudgetSupplierActionRow[] = [];
  for (const f of activeFollows) {
    const dueDate = f.due ? f.due.slice(0, 10) : null;
    const recentDate = f.recent?.date ? f.recent.date.slice(0, 10) : null;
    const isOverdue = Boolean(dueDate && dueDate < today);
    const sentCodes = Object.keys(f.sent ?? {})
      .map((id) => itemCodeById.get(id))
      .filter((c): c is string => Boolean(c));

    if (f.eliminated) {
      supplierActions.push({
        invitationId: f.invitationId,
        supplierId: f.supplierId,
        supplierName: f.supplier,
        priority: 6,
        statusCategory: 'eliminated',
        statusText: '已淘汰（历史留档，不计入有效进度）',
        dueDate,
        recentDate,
        affectedItemCodes: sentCodes.slice(0, 8),
        openClarificationCount: 0,
      });
      continue;
    }

    const hasQuoted = (f.versions ?? []).some((v) => v.items.length > 0 && !v.integrityHold);
    const hasRequotePending = Boolean(f.listChanges?.sent && f.listChanges.sent > 0);
    const majorCodes = majorIssueCodesBySupplier.get(f.supplierId) ?? [];
    const openCount = (f.open ?? []).length;

    if (!hasQuoted && f.status !== 'draft') {
      supplierActions.push({
        invitationId: f.invitationId,
        supplierId: f.supplierId,
        supplierName: f.supplier,
        priority: isOverdue ? 1 : 3,
        statusCategory: isOverdue ? 'overdue' : 'waiting',
        statusText: isOverdue ? '未报价（已逾期）' : '未报价（待回函）',
        dueDate,
        recentDate,
        affectedItemCodes: sentCodes.slice(0, 8),
        openClarificationCount: openCount,
      });
    } else if (hasRequotePending) {
      supplierActions.push({
        invitationId: f.invitationId,
        supplierId: f.supplierId,
        supplierName: f.supplier,
        priority: 2,
        statusCategory: 'requote',
        statusText: isOverdue ? '已让重报（未回·已逾期）' : '已让重报（待回新版）',
        dueDate,
        recentDate,
        affectedItemCodes: sentCodes.slice(0, 8),
        openClarificationCount: openCount,
      });
    } else if (majorCodes.length > 0) {
      supplierActions.push({
        invitationId: f.invitationId,
        supplierId: f.supplierId,
        supplierName: f.supplier,
        priority: 2,
        statusCategory: 'deviation',
        statusText: `存在 ${majorCodes.length} 项规格/有效期待核实偏差`,
        dueDate,
        recentDate,
        affectedItemCodes: majorCodes.slice(0, 8),
        openClarificationCount: openCount,
      });
    } else if (openCount > 0) {
      supplierActions.push({
        invitationId: f.invitationId,
        supplierId: f.supplierId,
        supplierName: f.supplier,
        priority: 4,
        statusCategory: 'clarifying',
        statusText: `已报价，尚有 ${openCount} 项待澄清`,
        dueDate,
        recentDate,
        affectedItemCodes: sentCodes.slice(0, 8),
        openClarificationCount: openCount,
      });
    }
  }

  supplierActions.sort((a, b) => {
    if (a.priority !== b.priority) return a.priority - b.priority;
    return (a.dueDate ?? '9999-99-99').localeCompare(b.dueDate ?? '9999-99-99');
  });

  return {
    currency: targetCurrency,
    minorUnit: targetMinorUnit,
    asOfDate: today,
    itemsById,
    orderedItems,
    assemblyGroups,
    categories,
    totals,
    reconciliations,
    supplierActions,
  };
}
