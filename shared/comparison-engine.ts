import { formatVersionTag } from './version-format';
/* 全站唯一统一比价矩阵与采购组合成立校验引擎（页面、历史快照、Excel、打印共用同一口径） */
import type {
  CombinationEvaluationResult,
  CommercialConditionRule,
  ComparisonCellDto,
  ComparisonCellLineSummary,
  ComparisonColumnView,
  ComparisonEvaluationResponse,
  ComparisonExtraLineRow,
  ComparisonMatrixRow,
  ComparisonReferenceItemSnapshot,
  ComparisonRiskFlag,
  ComparisonScopeMode,
  ComparisonSelectionInput,
  ComparisonWarningItem,
  CurrencyTotalBucket,
  DeviationLevel,
  ExchangeRateEntry,
  FeeBindingMode,
  QuoteLineDto,
} from './api.interface';
import {
  buildVersionLineGraph,
  collectIncludedDescendantLines,
  evaluateCommercialConditionRules,
  findPartialBuyerSplitLineIds,
  getLineContractMeta,
  getLineGroupCodes,
  getLineGroupItemIds,
  getUnresolvedMandatoryFees,
  isMandatoryFeeHostRole,
  isMultiSupplySingleItemLine,
  isSupplyCoverageRole,
  resolveExplicitFeeHost,
  resolveIncludedCarrierRoot,
  resolveLineAnchorRoot,
  type QuoteLineCostMode,
  type QuoteLinePartKind,
  type QuoteLineWithContract,
  type VersionLineGraph,
} from './quote-graph';
import {
  convertMinorWithRate,
  formatMinorToDecimal,
  isPositiveDecimal,
  tryParseMinorBigInt,
  parseQuantityScaledBigInt,
  scaleMinorBigInt,
} from './money';

/** 当前统一比价计算规则版本号（v2.5：全量有效报价参评排名 + 风险牌 + 排名/组合/定标三层解耦） */
export const CURRENT_CALC_RULE_VERSION = 'v2.5';

/** 显式口径白名单：禁止用 `!== CURRENT_CALC_RULE_VERSION` 误把 v2.4 快照送进 v2.3 兼容分支 */
export const V23_LEGACY_RULE_VERSIONS: ReadonlySet<string> = new Set([
  'v2.3',
  'v2.2',
  'v2.1',
  'v2.0',
  'v2',
  'v1',
]);
export const KNOWN_CALC_RULE_VERSIONS: ReadonlySet<string> = new Set([
  ...V23_LEGACY_RULE_VERSIONS,
  'v2.4',
  'v2.5',
]);
export const isLegacyV23RuleVersion = (ver: string | undefined | null): boolean =>
  typeof ver === 'string' && V23_LEGACY_RULE_VERSIONS.has(ver);
export const isKnownCalcRuleVersion = (ver: string | undefined | null): boolean =>
  typeof ver === 'string' && KNOWN_CALC_RULE_VERSIONS.has(ver);

export {
  buildVersionLineGraph,
  evaluateCommercialConditionRules,
  findPartialBuyerSplitLineIds,
  getLineContractMeta,
  getLineGroupCodes,
  getLineGroupItemIds,
  getUnresolvedMandatoryFees,
  isMandatoryFeeHostRole,
  isMultiSupplySingleItemLine,
  isSupplyCoverageRole,
  resolveExplicitFeeHost,
  resolveLineAnchorRoot,
  type QuoteLineCostMode,
  type QuoteLinePartKind,
  type QuoteLineWithContract,
  type VersionLineGraph,
};

export interface TargetItemEvalInput {
  projectItemId: string;
  parentId: string | null;
  depth?: number;
  contextOnly?: boolean;
  inactive?: boolean;
  requiredChildIds?: string[];
  itemCode: string;
  itemKind: 'demand' | 'group';
  itemRole?: import('./api.interface').ItemRole;
  assemblyGroup?: string | null;
  name: string;
  modelSpec?: string | null;
  quantityRaw: string | null;
  quantityNum: string | null;
  unit: string | null;
  categoryPath: string | null;
  packageName?: string | null;
  currentRevisionId: string | null;
  currentRevisionNo: number;
}

export interface ColumnScopeMeta {
  inactive?: boolean;
  scopeRevisionByItemId: Record<string, string>;
  currentScopeRevisions?: Record<string, string>;
  quotedInquiryQuantities?: Record<string, string | null>;
  currentInquiryQuantities?: Record<string, string | null>;
  listChanges?: Record<string, { accepted?: boolean; suppressed?: boolean; requoteSent?: boolean }>;
  currentScopeItemIds: string[];
  appendedItemIds: string[];
  commercialConditions: CommercialConditionRule[];
  commercialTerms: {
    freight?: string;
    installation?: string;
    paymentTerms?: string;
    warranty?: string;
    remarks?: string;
  };
}

export interface FrozenSnapshotReplayContext {
  originalRowsByItemId: ReadonlyMap<string, ComparisonMatrixRow>;
  originalCombination?: CombinationEvaluationResult;
  originalCalcRuleVersion?: string;
}

export interface EvaluateComparisonInput {
  fullProject?: boolean;
  scopeMode: ComparisonScopeMode;
  targetItems: TargetItemEvalInput[];
  /** 可选完整项目设备清单（仅用于核验筛选范围外已含子项的需求数量/单位/修订，绝不改变返回矩阵展示行） */
  allProjectItems?: TargetItemEvalInput[];
  columns: ComparisonColumnView[];
  columnMetaByVersionId: Record<string, ColumnScopeMeta>;
  selectedLines: ComparisonSelectionInput[];
  comparisonCurrency: string;
  minorUnit: number;
  exchangeRates: ExchangeRateEntry[];
  /** 仅用于历史冻结快照只读回放：禁止自动扩选未曾冻结的隐藏费用，且不放宽原快照已记录的排除或失效结论 */
  frozenSnapshotContext?: FrozenSnapshotReplayContext;
  /** 回放历史冻结快照时保留原始生成时间戳 */
  evaluatedAtOverride?: string;
}

export interface ComparisonColumnWithHold extends ComparisonColumnView {
  integrityHold?: string;
}

export const getColumnIntegrityHold = (
  col: ComparisonColumnView | undefined,
): string | undefined => {
  if (!col) return undefined;
  const raw = (col as ComparisonColumnWithHold).integrityHold;
  const trimmed: string = typeof raw === 'string' ? raw.trim() : '';
  return trimmed || undefined;
};

// Whole-offer blocking issues elevate every line's effective deviationLevel in DB reads.
// Detect that pattern so comparison UI & Excel surface it once at the offer level
// instead of mislabeling every equipment row as an independent technical deviation.
export const detectWholeOfferIssueLevel = (
  col: Pick<ComparisonColumnView, 'lines'>,
): DeviationLevel | null => {
  const lines = col.lines ?? [];
  if (lines?.[0]?.wholeOfferIssueLevel !== undefined) return lines[0].wholeOfferIssueLevel;
  if (lines.length < 2) return null;
  const allElevated = lines.every(
    (l: QuoteLineDto) =>
      l.deviationLevel === 'pending_clarify' || l.deviationLevel === 'major_deviation',
  );
  if (!allElevated) return null;
  const hasUniformInherited = lines.some(
    (l: QuoteLineDto) =>
      (l.recordedLevel === 'normal' || l.recordedLevel === 'conforming') &&
      !l.deviationNote?.trim(),
  );
  if (!hasUniformInherited) return null;
  return lines.every((l: QuoteLineDto) => l.deviationLevel === 'major_deviation')
    ? 'major_deviation'
    : 'pending_clarify';
};

export const effectiveLineDisplayDeviation = (
  line: QuoteLineDto,
  wholeLevel: DeviationLevel | null,
): DeviationLevel => {
  const lv: DeviationLevel = line.deviationLevel ?? 'normal';
  if (!wholeLevel) return lv;
  if (line.ownIssueLevel !== undefined) return line.ownIssueLevel ?? line.recordedLevel ?? 'normal';
  if (line.deviationNote?.trim()) return lv;
  if (
    line.recordedLevel &&
    line.recordedLevel !== 'normal' &&
    line.recordedLevel !== 'conforming'
  ) {
    return lv;
  }
  if (wholeLevel === 'pending_clarify' && lv === 'major_deviation') return lv;
  return line.recordedLevel ?? 'normal';
};

const isPricedCarrierRole = (role: QuoteLineDto['pricingRole']): boolean =>
  role === 'single_item' ||
  role === 'bundle_total' ||
  role === 'separate_fee' ||
  role === 'discount' ||
  role === 'free_of_charge';

const findExchangeRate = (
  fromCurrency: string,
  toCurrency: string,
  rates: ExchangeRateEntry[],
): ExchangeRateEntry | null => {
  if (fromCurrency === toCurrency) {
    return { fromCurrency, toCurrency, rate: '1', rateDate: '' };
  }
  const direct: ExchangeRateEntry | undefined = rates.find(
    (r: ExchangeRateEntry) =>
      r.fromCurrency === fromCurrency &&
      r.toCurrency === toCurrency &&
      isPositiveDecimal(r.rate),
  );
  return direct ?? null;
};

const formatSingleLineSummary = (
  line: QuoteLineDto,
  currency: string,
  minorUnit: number,
  groupTotalMinor?: string,
): { status: ComparisonCellDto['status']; displayText: string } => {
  if (line.responseType === 'not_offered') {
    return { status: 'not_offered', displayText: '明确不供' };
  }
  if (line.responseType === 'tech_only') {
    return { status: 'tech_only', displayText: '仅技术资料' };
  }
  if (line.pricingRole === 'included_in_line') {
    return { status: 'included_in_line', displayText: '已含于承价行' };
  }
  const parsedSupplierMinor: bigint | null = tryParseMinorBigInt(line.supplierLineTotalMinor);
  const parsedComputedMinor: bigint | null = tryParseMinorBigInt(line.computedLineTotalMinor);
  const parsedGroupMinor: bigint | null = tryParseMinorBigInt(groupTotalMinor);
  if (line.pricingRole === 'free_of_charge') {
    if (parsedGroupMinor !== null && parsedGroupMinor > 0n) {
      return {
        status: 'free_of_charge',
        displayText: `免费（含必配 ${formatMinorToDecimal(parsedGroupMinor, minorUnit)} ${currency}）`,
      };
    }
    return { status: 'free_of_charge', displayText: '免费（0）' };
  }
  const groupCodes: string[] = getLineGroupCodes(line);
  if (groupCodes.length > 0 && line.pricingRole !== 'info_breakdown') {
    const amtText: string =
      parsedSupplierMinor !== null
        ? formatMinorToDecimal(parsedSupplierMinor, minorUnit)
        : parsedComputedMinor !== null
          ? `复算 ${formatMinorToDecimal(parsedComputedMinor, minorUnit)}`
          : '未填价';
    return {
      status: 'priced_bundle',
      displayText: `合报 ${amtText} ${currency}（覆 ${groupCodes.length} 项：${groupCodes.join('、')}）`,
    };
  }
  if (line.pricingRole === 'bundle_total') {
    const amtText: string =
      parsedSupplierMinor !== null
        ? formatMinorToDecimal(parsedSupplierMinor, minorUnit)
        : parsedComputedMinor !== null
          ? `复算 ${formatMinorToDecimal(parsedComputedMinor, minorUnit)}`
          : '未填价';
    return {
      status: 'priced_bundle',
      displayText: `整套 ${amtText} ${currency}（覆 ${line.itemLinks.length} 项）`,
    };
  }
  if (line.pricingRole === 'single_item') {
    if (parsedSupplierMinor !== null) {
      if (parsedGroupMinor !== null) {
        return {
          status: 'priced_single',
          displayText: `组价 ${formatMinorToDecimal(parsedGroupMinor, minorUnit)} ${currency}（主机价 ${formatMinorToDecimal(parsedSupplierMinor, minorUnit)}）`,
        };
      }
      return {
        status: 'priced_single',
        displayText: `${formatMinorToDecimal(parsedSupplierMinor, minorUnit)} ${currency}`,
      };
    }
    if (parsedComputedMinor !== null) {
      return {
        status: 'unpriced_pending',
        displayText: `复算 ${formatMinorToDecimal(parsedComputedMinor, minorUnit)} ${currency}（原件未写合价）`,
      };
    }
    return { status: 'unpriced_pending', displayText: '价格未知/待澄清' };
  }
  if (line.pricingRole === 'info_breakdown') {
    const refAmt: string =
      parsedSupplierMinor !== null ? formatMinorToDecimal(parsedSupplierMinor, minorUnit) : '—';
    return { status: 'unpriced_pending', displayText: `仅构成说明(${refAmt})` };
  }
  if (line.pricingRole === 'separate_fee' || line.pricingRole === 'discount') {
    const amtText: string =
      parsedSupplierMinor !== null
        ? `${formatMinorToDecimal(parsedSupplierMinor, minorUnit)} ${currency}`
        : '金额待明确';
    return {
      status: parsedSupplierMinor !== null ? 'priced_single' : 'unpriced_pending',
      displayText: `${line.pricingRole === 'discount' ? '优惠' : '独立费用'} ${amtText}`,
    };
  }
  return { status: 'unpriced_pending', displayText: '待澄清' };
};

const DEVIATION_SEVERITY_RANK: Record<DeviationLevel, number> = {
  normal: 0,
  conforming: 1,
  pending_clarify: 2,
  minor_deviation: 3,
  major_deviation: 4,
};

const pickWorstDeviation = (
  lines: QuoteLineDto[],
  wholeLevel: DeviationLevel | null = null,
): DeviationLevel => {
  let worst: DeviationLevel = 'normal';
  for (const ln of lines) {
    const lv: DeviationLevel = effectiveLineDisplayDeviation(ln, wholeLevel);
    if (DEVIATION_SEVERITY_RANK[lv] > DEVIATION_SEVERITY_RANK[worst]) {
      worst = lv;
    }
  }
  return worst;
};

/** 与 coverageProblem 统一的实报有效单位解析（单行优先采用已确认单位 confirmedUnit；排除纯参考关联） */
const resolveEffectiveOfferedUnit = (
  line: QuoteLineDto,
  link: QuoteLineDto['itemLinks'][number],
): string => {
  const supplyLinkCount = line.itemLinks.filter((lk) => lk.coverageRole !== 'info_reference').length;
  const single = supplyLinkCount === 1 && line.pricingRole !== 'bundle_total';
  if (single && line.confirmedUnit?.trim()) return line.confirmedUnit.trim();
  return (link.offeredUnit ?? (single ? line.unit : null))?.trim() ?? '';
};

const lineSortWeight = (ln: QuoteLineDto): number => {
  if (ln.responseType === 'offered' && (ln.pricingRole === 'single_item' || ln.pricingRole === 'bundle_total')) {
    return 0;
  }
  if (ln.responseType === 'offered' && ln.pricingRole === 'free_of_charge') return 1;
  if (ln.responseType === 'offered' && ln.pricingRole === 'included_in_line') return 2;
  if (ln.responseType === 'not_offered') return 3;
  return 4;
};

const invalidVersion = (
  col: ComparisonColumnView,
  meta: ColumnScopeMeta,
  options?: { enforceCurrentResponse?: boolean },
): string | null => {
  const hold = getColumnIntegrityHold(col);
  if (hold) return hold;
  const enforceCurrent = options?.enforceCurrentResponse ?? true;
  if (meta.inactive || col.hasNewerVersion || (enforceCurrent && col.currentResponse === false)) {
    return '非当前有效报价';
  }
  if (col.isExpired) return '报价已过期';
  if (!col.completeness.hasTechAgreementDoc) return '缺技术协议';
  if (!col.completeness.isComplete || !col.completeness.hasQuoteDoc) return '报价资料未齐';
  if (col.latestTechVerdict === 'clarification_needed') return '技术评审待澄清';
  if (col.latestTechVerdict && !['acceptable', 'applicable'].includes(col.latestTechVerdict)) {
    return '技术评审未通过';
  }
  return null;
};

/** 仅检查单行是否具备客观可比的数量/单位/供货完整性（v2.5 价格排名硬门槛，不含技术偏差与范围修订） */
const objectiveQuantityUnitProblem = (
  item: TargetItemEvalInput,
  line: QuoteLineDto,
  link: QuoteLineDto['itemLinks'][number],
  meta?: ColumnScopeMeta,
): { reason: string; isPartialInquiryOnly?: boolean } | null => {
  if (item.inactive) return { reason: '历史设备' };
  if (link.coverageRole !== 'supply_primary' && link.coverageRole !== 'supply_included') {
    return { reason: '供货范围不完整' };
  }
  const required = parseQuantityScaledBigInt(item.quantityNum);
  const inquiryRequired = parseInquiryQuantityScaledBigInt(
    meta?.quotedInquiryQuantities?.[item.projectItemId],
  );
  const supplyLinkCount = line.itemLinks.filter((lk) => lk.coverageRole !== 'info_reference').length;
  const single = supplyLinkCount === 1 && line.pricingRole !== 'bundle_total';
  const offered = parseQuantityScaledBigInt(link.offeredQtyNum ?? (single ? line.quantityNum : null));
  const singleLineQty =
    single && line.quantityNum != null ? parseQuantityScaledBigInt(line.quantityNum) : null;
  const unit = item.unit?.trim();
  const confirmed = single ? line.confirmedUnit?.trim() : undefined;
  const unitMismatch =
    !unit ||
    (confirmed
      ? confirmed !== unit
      : (link.offeredUnit ?? (single ? line.unit : null))?.trim() !== unit ||
        (single && line.unit != null && line.unit.trim() !== unit));

  const matchesPlantQty =
    required !== null &&
    required > 0n &&
    offered === required &&
    (singleLineQty === null || singleLineQty === required);

  if (!matchesPlantQty) {
    // 供应商精准满足单厂拆分询价数量时：仅不参与全厂同量单项总价排名，绝不误贴“数量缺失或不符”定标/组合阻断
    const matchesPartialInquiryQty =
      inquiryRequired !== null &&
      inquiryRequired > 0n &&
      offered === inquiryRequired &&
      (singleLineQty === null || singleLineQty === inquiryRequired);
    if (matchesPartialInquiryQty) {
      if (unitMismatch) return { reason: '单位缺失或不符' };
      return { reason: '按单厂拆量询价，暂不参整量单项排名', isPartialInquiryOnly: true };
    }
    return { reason: '数量缺失或不符' };
  }
  if (unitMismatch) return { reason: '单位缺失或不符' };
  return null;
};

const hasDeviation = (line: QuoteLineDto): boolean =>
  line.deviationLevel != null && !['normal', 'conforming'].includes(line.deviationLevel);

/** 认可和选满后的提醒屏蔽仅作用于本列该项，不改变原报和已发快照。 */
function itemChangeLabel(meta: ColumnScopeMeta, id: string, revision: string | null) {
  const quoted = meta.scopeRevisionByItemId[id];
  const state = meta.listChanges?.[id];
  if (!quoted || !revision || state?.accepted || state?.suppressed) return null;
  const current = meta.currentScopeRevisions?.[id];
  const quantityChanged = (meta.quotedInquiryQuantities?.[id] ?? null) !==
    (meta.currentInquiryQuantities?.[id] ?? null);
  if (quoted === revision && (!current || current === revision) && !quantityChanged) return null;
  return state?.requoteSent ? '已让重报' : '清单有改';
}

/** 从单厂询价数量文本（如 "2台" / "2.5 套"）提取明确正数；复合写法（如 "2用1备" / "2-3台"）返回 null 并回退总需求量 */
export function parseInquiryQuantityScaledBigInt(raw: string | null | undefined): bigint | null {
  const clean = (raw ?? '').trim();
  if (!clean) return null;
  const m = /^([0-9]+(?:\.[0-9]+)?)(?:\s*[^0-9\s./+×*xX~～-].*)?$/.exec(clean);
  if (!m) return null;
  const tail = clean.slice(m[1].length);
  if (/[0-9]/.test(tail)) return null;
  const parsed = parseQuantityScaledBigInt(m[1]);
  return parsed !== null && parsed > 0n ? parsed : null;
}

// A coverage link can refine the quantity of a bundle. For an individual item,
// a conflicting value on the supplier's original line must not be hidden by a link.
const coverageProblem = (
  item: TargetItemEvalInput,
  line: QuoteLineDto,
  link: QuoteLineDto['itemLinks'][number],
  meta: ColumnScopeMeta,
  wholeLevel: DeviationLevel | null = null,
): string | null => {
  if (item.inactive) return '历史设备';
  if (!meta.currentScopeItemIds.includes(item.projectItemId)) return '不在当前询价范围';
  const revision = meta.scopeRevisionByItemId[item.projectItemId];
  if (!revision || !item.currentRevisionId) return '询价范围未核实';
  if (itemChangeLabel(meta, item.projectItemId, item.currentRevisionId)) return '需求已修订';
  if (link.coverageRole !== 'supply_primary' && link.coverageRole !== 'supply_included') return '供货范围不完整';
  if (hasDeviation(line)) {
    const ownLevel = effectiveLineDisplayDeviation(line, wholeLevel);
    if (wholeLevel && (ownLevel === 'normal' || ownLevel === 'conforming')) {
      return wholeLevel === 'major_deviation' ? '整单存在受限事项' : '整单待澄清';
    }
    return line.deviationLevel === 'pending_clarify' ? '待澄清' : '已记录偏差';
  }
  const required =
    parseInquiryQuantityScaledBigInt(meta.quotedInquiryQuantities?.[item.projectItemId]) ??
    parseQuantityScaledBigInt(item.quantityNum);
  const supplyLinkCount = line.itemLinks.filter((lk) => lk.coverageRole !== 'info_reference').length;
  const single = supplyLinkCount === 1 && line.pricingRole !== 'bundle_total';
  const offered = parseQuantityScaledBigInt(link.offeredQtyNum ?? (single ? line.quantityNum : null));
  if (required === null || required <= 0n || offered !== required ||
      (single && line.quantityNum != null && parseQuantityScaledBigInt(line.quantityNum) !== required)) {
    return '数量缺失或不符';
  }
  const unit = item.unit?.trim();
  const confirmed = single ? line.confirmedUnit?.trim() : undefined;
  if (!unit) return '单位缺失或不符';
  if (confirmed) {
    if (confirmed !== unit) return '单位缺失或不符';
  } else if (
    (link.offeredUnit ?? (single ? line.unit : null))?.trim() !== unit ||
    (single && line.unit != null && line.unit.trim() !== unit)
  ) {
    return '单位缺失或不符';
  }
  return null;
};

const mandatoryFor = (
  fee: QuoteLineDto,
  host: QuoteLineDto,
  allLines?: readonly QuoteLineDto[],
  graph?: VersionLineGraph,
): boolean => {
  if (fee.id === host.id) return false;
  if (fee.pricingRole !== 'separate_fee' || fee.feeBindingMode !== 'mandatory') return false;
  if (fee.requiredWithQuoteLineId) return fee.requiredWithQuoteLineId === host.id;
  if (allLines && getLineContractMeta(fee).parentLineNo !== undefined) {
    return resolveExplicitFeeHost(fee, allLines, graph)?.id === host.id;
  }
  return fee.itemLinks.some((link) =>
    host.itemLinks.some(
      (h) =>
        h.projectItemId === link.projectItemId &&
        (h.coverageRole === 'supply_primary' || h.coverageRole === 'supply_included'),
    ),
  );
};

/**
 * 原子承价单元（主机 + 全部递归 included_in_line 已含子项）的统一必配费依赖判定：
 * 选用主机即一并采用其全部已含子项，因此挂在主机或任一已含子项上的必配费均归属该承价单元。
 * 先做 O(1) 非必配费快速剪枝，彻底消除普通报价行的冗余遍历。
 */
const mandatoryForCarrierUnit = (
  fee: QuoteLineDto,
  host: QuoteLineDto,
  allLines: readonly QuoteLineDto[],
  graph?: VersionLineGraph,
): boolean => {
  if (fee.id === host.id || fee.pricingRole !== 'separate_fee' || fee.feeBindingMode !== 'mandatory') {
    return false;
  }
  if (graph) {
    const fees = graph.mandatoryFeesByHostId.get(host.id);
    return Boolean(fees && fees.some((f) => f.id === fee.id));
  }
  if (mandatoryFor(fee, host, allLines)) return true;
  return collectIncludedDescendantLines(host, allLines).some((child) =>
    mandatoryFor(fee, child, allLines),
  );
};

export interface MandatoryGroupSummary {
  groupTotalMinor?: string;
  includedFeeLineIds: string[];
}

/**
 * 计算所有合法承价主机（single_item / bundle_total / free_of_charge，含多工位合报 groupCodes）及其原子承价单元内必配费的归属费用行 ID 与组价：
 * - includedFeeLineIds 对全部 4 类承价形态统一输出，供网页端与 Excel 按原子行 ID 去重汇总，杜绝漏算与共享费用重计
 * - groupTotalMinor 保持面向非合报 single_item 与 free_of_charge 的单项组价展示契约
 */
export function resolveMandatoryGroupSummary(
  host: QuoteLineDto,
  lines: readonly QuoteLineDto[],
  graph?: VersionLineGraph,
): MandatoryGroupSummary {
  if (!isMandatoryFeeHostRole(host.pricingRole) || host.responseType !== 'offered') {
    return { includedFeeLineIds: [] };
  }
  const candidateFees = graph
    ? (graph.mandatoryFeesByHostId.get(host.id) ?? [])
    : lines.filter((f) => mandatoryForCarrierUnit(f, host, lines));
  const fees = candidateFees.filter(
    (f: QuoteLineDto) =>
      getLineGroupCodes(f).length === 0 &&
      (Boolean(f.requiredWithQuoteLineId) ||
        getLineContractMeta(f).parentLineNo !== undefined ||
        f.itemLinks.length === 1),
  );
  if (!fees.length) return { includedFeeLineIds: [] };
  let total: bigint | null =
    host.pricingRole === 'free_of_charge'
      ? 0n
      : tryParseMinorBigInt(host.supplierLineTotalMinor);
  if (total === null) return { includedFeeLineIds: [] };
  const includedFeeLineIds: string[] = [];
  for (const fee of fees) {
    const cost = tryParseMinorBigInt(fee.supplierLineTotalMinor);
    if (fee.responseType !== 'offered' || cost === null) {
      return { includedFeeLineIds: [] };
    }
    total += cost;
    includedFeeLineIds.push(fee.id);
  }
  const isGroupHost = getLineGroupCodes(host).length > 0;
  return {
    groupTotalMinor:
      host.pricingRole === 'bundle_total' || isGroupHost ? undefined : total.toString(),
    includedFeeLineIds,
  };
}

export function resolveMandatoryGroupTotal(
  host: QuoteLineDto,
  lines: readonly QuoteLineDto[],
  graph?: VersionLineGraph,
): string | undefined {
  return resolveMandatoryGroupSummary(host, lines, graph).groupTotalMinor;
}

/**
 * 精确复现历史 v2.3（HEAD c695f7c）单主机必配组价口径，仅用于跨版本只读重演时区分：
 * - 合法跨版本口径演进（如 v2.3 未计已含子项必配费 65k → v2.4 71k，或 v2.3 误含 info_reference 71k → v2.4 65k）；
 * - 冻结数据本身金额不一致（新旧两套口径均无法从当前报价行推导出的矛盾金额）。
 */
export function computeLegacyV23GroupTotalMinor(
  host: QuoteLineDto,
  lines: readonly QuoteLineDto[],
): bigint | null {
  if (
    host.pricingRole !== 'single_item' ||
    host.responseType !== 'offered' ||
    getLineGroupCodes(host).length > 0
  ) {
    return null;
  }
  const fees = lines.filter((f) => {
    if (f.id === host.id) return false;
    if (f.pricingRole !== 'separate_fee' || f.feeBindingMode !== 'mandatory') return false;
    if (getLineGroupCodes(f).length > 0) return false;
    if (
      !f.requiredWithQuoteLineId &&
      getLineContractMeta(f).parentLineNo === undefined &&
      f.itemLinks.length !== 1
    ) {
      return false;
    }
    if (f.requiredWithQuoteLineId) return f.requiredWithQuoteLineId === host.id;
    if (getLineContractMeta(f).parentLineNo !== undefined) {
      return resolveLineAnchorRoot(f, lines)?.id === host.id;
    }
    return f.itemLinks.some((link) =>
      host.itemLinks.some((h) => h.projectItemId === link.projectItemId),
    );
  });
  if (fees.length === 0) return null;
  let total = tryParseMinorBigInt(host.supplierLineTotalMinor);
  if (total === null) return null;
  for (const fee of fees) {
    const cost = tryParseMinorBigInt(fee.supplierLineTotalMinor);
    if (fee.responseType !== 'offered' || cost === null) return null;
    total += cost;
  }
  return total;
}

export interface QuoteLineScopeResolution {
  anchored: boolean;
  hitsScope: boolean;
  spansScope: boolean;
  resolvedIds: string[];
  resolvedCodes: string[];
}

/**
 * 全仓唯一报价行范围归属判定器（比价组合计算引擎与 Excel 导出 Sheet 2 明细台账共用同一套口径）：
 * - 同时识别报价行自身关联设备、多工位合报编号、配套归属编号
 * - 识别 included_in_line 子项归属到此承价行的设备（防止仅筛子项时 Excel 漏掉承价主机）
 * - 识别 requiredWithQuoteLineId / parentLineNo 绑定主机关联的设备（防止必配费另挂范围外设备时 Excel 漏行）
 */
export const resolveQuoteLineScope = (
  line: QuoteLineDto,
  colLines: readonly QuoteLineDto[],
  scopeIds: ReadonlySet<string>,
  scopeCodes: ReadonlySet<string>,
  codeByItemId?: ReadonlyMap<string, string>,
  graph?: VersionLineGraph,
): QuoteLineScopeResolution => {
  const ownGroupCodes: string[] = getLineGroupCodes(line);
  const idSet: Set<string> = new Set();
  const codeSet: Set<string> = new Set();
  const groupCodeSet: Set<string> = new Set();

  const collectFromLine = (src: QuoteLineDto, includeNonSupply: boolean): void => {
    for (const lk of src.itemLinks) {
      if (
        !includeNonSupply &&
        lk.coverageRole !== 'supply_primary' &&
        lk.coverageRole !== 'supply_included'
      ) {
        continue;
      }
      idSet.add(lk.projectItemId);
      const code = (lk.itemCode || codeByItemId?.get(lk.projectItemId) || '').trim();
      if (code) codeSet.add(code);
    }
    const gIds = getLineGroupItemIds(src);
    if (gIds.length > 0) {
      for (const gid of gIds) {
        idSet.add(gid);
        const mapped = codeByItemId?.get(gid)?.trim();
        if (mapped) codeSet.add(mapped);
      }
    } else {
      for (const code of getLineGroupCodes(src)) {
        const clean = code.trim();
        if (clean) {
          codeSet.add(clean);
          groupCodeSet.add(clean);
        }
      }
    }
  };

  // 同时收集目标行自身及其全部已含子项（included_in_line，支持多层递归）所覆盖的设备，确保「子项 -> 主机 -> 必配费」范围传递不断链；
  // 传入关系图时通过迭代后序 DP 摘要实现严格 O(N) 时间复杂度（即使 2,000 层深链导出 Excel 也无二次/三次退化）
  const collectLineAndIncludedChildren = (
    target: QuoteLineDto,
    includeNonSupply: boolean,
  ): void => {
    if (graph) {
      if (includeNonSupply) {
        collectFromLine(target, true);
      }
      const summary = graph.getSubtreeSupplySummary(target.id);
      for (const id of summary.itemIds) {
        idSet.add(id);
      }
      for (const code of summary.directItemCodes) {
        codeSet.add(code);
      }
      for (const id of summary.itemIdsMissingDirectCode) {
        const mapped = codeByItemId?.get(id)?.trim();
        if (mapped) codeSet.add(mapped);
      }
      if (summary.groupItemIds.length > 0) {
        for (const gid of summary.groupItemIds) {
          idSet.add(gid);
          const mapped = codeByItemId?.get(gid)?.trim();
          if (mapped) codeSet.add(mapped);
        }
      } else {
        for (const code of summary.groupCodes) {
          codeSet.add(code);
          groupCodeSet.add(code);
        }
      }
      return;
    }
    collectFromLine(target, includeNonSupply);
    const descendants = collectIncludedDescendantLines(target, colLines);
    for (const child of descendants) {
      collectFromLine(child, false);
    }
  };

  const isFeeOrDiscount = line.pricingRole === 'separate_fee' || line.pricingRole === 'discount';
  const explicitFeeHost =
    line.pricingRole === 'separate_fee' ? resolveExplicitFeeHost(line, colLines, graph) : undefined;

  if (explicitFeeHost) {
    // 显式绑定承价主机的独立费用（requiredWithQuoteLineId 或 parentLineNo）：
    // 命中范围（hitsScope）严格由所属主机的真实供货范围决定，绝不因自身参考关联（info_reference）混入他项设备的范围或组合！
    const hostIdSet = new Set<string>();
    const hostCodeSet = new Set<string>();
    const collectHostScope = (target: QuoteLineDto): void => {
      if (graph) {
        const summary = graph.getSubtreeSupplySummary(target.id);
        for (const id of summary.itemIds) {
          hostIdSet.add(id);
          idSet.add(id);
        }
        for (const code of summary.directItemCodes) {
          hostCodeSet.add(code);
          codeSet.add(code);
        }
        for (const id of summary.itemIdsMissingDirectCode) {
          const mapped = codeByItemId?.get(id)?.trim();
          if (mapped) {
            hostCodeSet.add(mapped);
            codeSet.add(mapped);
          }
        }
        if (summary.groupItemIds.length > 0) {
          for (const gid of summary.groupItemIds) {
            hostIdSet.add(gid);
            idSet.add(gid);
            const mapped = codeByItemId?.get(gid)?.trim();
            if (mapped) {
              hostCodeSet.add(mapped);
              codeSet.add(mapped);
            }
          }
        } else {
          for (const code of summary.groupCodes) {
            hostCodeSet.add(code);
            codeSet.add(code);
            groupCodeSet.add(code);
          }
        }
      } else {
        for (const src of [target, ...collectIncludedDescendantLines(target, colLines)]) {
          for (const lk of src.itemLinks) {
            if (lk.coverageRole !== 'supply_primary' && lk.coverageRole !== 'supply_included') continue;
            hostIdSet.add(lk.projectItemId);
            idSet.add(lk.projectItemId);
            const code = (lk.itemCode || codeByItemId?.get(lk.projectItemId) || '').trim();
            if (code) {
              hostCodeSet.add(code);
              codeSet.add(code);
            }
          }
          const srcGroupIds = getLineGroupItemIds(src);
          if (srcGroupIds.length > 0) {
            for (const gid of srcGroupIds) {
              hostIdSet.add(gid);
              idSet.add(gid);
              const mapped = codeByItemId?.get(gid)?.trim();
              if (mapped) {
                hostCodeSet.add(mapped);
                codeSet.add(mapped);
              }
            }
          } else {
            for (const code of getLineGroupCodes(src)) {
              const clean = code.trim();
              if (clean) {
                hostCodeSet.add(clean);
                codeSet.add(clean);
                groupCodeSet.add(clean);
              }
            }
          }
        }
      }
    };
    collectHostScope(explicitFeeHost);
    // 保留费用自身参考关联到 resolvedIds/resolvedCodes 供跨范围提示（spansScope）与台账展示，但绝不赋权 hitsScope
    collectLineAndIncludedChildren(line, true);

    const resolvedIds = Array.from(idSet);
    const resolvedCodes = Array.from(codeSet);
    const anchored = resolvedIds.length > 0 || resolvedCodes.length > 0;
    const hitsScope =
      Array.from(hostIdSet).some((id) => scopeIds.has(id)) ||
      Array.from(hostCodeSet).some((code) => scopeCodes.has(code));
    const spansScope =
      hitsScope &&
      (resolvedIds.some((id) => !scopeIds.has(id)) ||
        Array.from(groupCodeSet).some((code) => !scopeCodes.has(code)));
    return { anchored, hitsScope, spansScope, resolvedIds, resolvedCodes };
  }

  collectLineAndIncludedChildren(line, isFeeOrDiscount);

  if (line.accessoryParentCode?.trim()) {
    codeSet.add(line.accessoryParentCode.trim());
  }

  // Inherit scope from explicitly required host, structured parent host, and ANY host matched by mandatoryForCarrierUnit
  const inheritedHostIds = new Set<string>([line.id]);
  const inheritHostScope = (host: QuoteLineDto | undefined): void => {
    if (!host || inheritedHostIds.has(host.id)) return;
    inheritedHostIds.add(host.id);
    collectLineAndIncludedChildren(host, false);
  };

  const requiredHost = line.requiredWithQuoteLineId
    ? (graph ? graph.byId.get(line.requiredWithQuoteLineId) : colLines.find((l) => l.id === line.requiredWithQuoteLineId))
    : undefined;
  inheritHostScope(requiredHost);

  const rootHost = resolveLineAnchorRoot(line, colLines, graph);
  if (rootHost && !inheritedHostIds.has(rootHost.id)) {
    if (line.itemLinks.length === 0 && ownGroupCodes.length === 0) {
      inheritHostScope(rootHost);
    } else if (mandatoryForCarrierUnit(line, rootHost, colLines, graph)) {
      inheritHostScope(rootHost);
    }
  }

  if (line.pricingRole === 'separate_fee' && line.feeBindingMode === 'mandatory') {
    const candidateHosts = graph
      ? (graph.hostsByMandatoryFeeId.get(line.id) ?? [])
      : colLines.filter(
          (candidateHost) =>
            candidateHost.responseType === 'offered' &&
            isMandatoryFeeHostRole(candidateHost.pricingRole) &&
            mandatoryForCarrierUnit(line, candidateHost, colLines),
        );
    for (const candidateHost of candidateHosts) {
      if (inheritedHostIds.has(candidateHost.id)) continue;
      inheritHostScope(candidateHost);
    }
  }

  const resolvedIds = Array.from(idSet);
  const resolvedCodes = Array.from(codeSet);
  const anchored = resolvedIds.length > 0 || resolvedCodes.length > 0;
  const hitsScope =
    resolvedIds.some((id) => scopeIds.has(id)) ||
    resolvedCodes.some((code) => scopeCodes.has(code));
  const spansScope =
    hitsScope &&
    (resolvedIds.some((id) => !scopeIds.has(id)) ||
      Array.from(groupCodeSet).some((code) => !scopeCodes.has(code)));

  return { anchored, hitsScope, spansScope, resolvedIds, resolvedCodes };
};

export const evaluateComparisonMatrix = (
  input: EvaluateComparisonInput,
): ComparisonEvaluationResponse => {
  // 冻结旧版只消费当时的修订、范围和商务字段，绝不套用后来的逐项决策。
  if (input.frozenSnapshotContext && input.frozenSnapshotContext.originalCalcRuleVersion !== 'v2.5') {
    input = { ...input, columnMetaByVersionId: Object.fromEntries(
      Object.entries(input.columnMetaByVersionId).map(([id, meta]) => [id, {
        inactive: meta.inactive, scopeRevisionByItemId: meta.scopeRevisionByItemId,
        currentScopeItemIds: meta.currentScopeItemIds, appendedItemIds: meta.appendedItemIds,
        commercialConditions: meta.commercialConditions, commercialTerms: meta.commercialTerms,
      }]),
    ) };
  }
  const warnings: ComparisonWarningItem[] = [];
  const targetItemMap: Map<string, TargetItemEvalInput> = new Map<string, TargetItemEvalInput>();
  const referenceItemMap: Map<string, TargetItemEvalInput> = new Map<string, TargetItemEvalInput>();
  const targetItemByCode: Map<string, TargetItemEvalInput> = new Map<string, TargetItemEvalInput>();
  const demandItemIds: string[] = [];
  const demandCodeSet: Set<string> = new Set<string>();

  for (const refItem of input.allProjectItems ?? []) {
    referenceItemMap.set(refItem.projectItemId, refItem);
  }
  for (const item of input.targetItems) {
    targetItemMap.set(item.projectItemId, item);
    referenceItemMap.set(item.projectItemId, item);
    if (item.itemCode?.trim()) {
      targetItemByCode.set(item.itemCode.trim(), item);
    }
    // 仅为树形定位补进来的祖先节点（contextOnly=true）及实时比价中的已停用设备，绝不计入组合采购分母！
    if (
      item.itemKind === 'demand' &&
      !item.contextOnly &&
      (!item.inactive || Boolean(input.frozenSnapshotContext))
    ) {
      demandItemIds.push(item.projectItemId);
      if (item.itemCode?.trim()) {
        demandCodeSet.add(item.itemCode.trim());
      }
    }
  }
  const demandItemSet: Set<string> = new Set<string>(demandItemIds);
  const isFilteredScope = input.scopeMode !== 'selected_union' && !input.fullProject;

  // Build line lookup & collect unlinked extra rows across all visible columns
  const lineIndex: Map<
    string,
    { line: QuoteLineDto; column: ComparisonColumnView; meta: ColumnScopeMeta }
  > = new Map();
  const columnByVersionId: Map<string, { column: ComparisonColumnView; meta: ColumnScopeMeta }> =
    new Map();
  const graphByVersionId: Map<string, VersionLineGraph> = new Map();
  const wholeLevelByVer: Map<string, DeviationLevel | null> = new Map();
  const extraRows: ComparisonExtraLineRow[] = [];
  const extraRowLineIds: Set<string> = new Set();

  for (const col of input.columns) {
    const graph = buildVersionLineGraph(col.lines);
    graphByVersionId.set(col.proposalVersionId, graph);
    const meta: ColumnScopeMeta = input.columnMetaByVersionId[col.proposalVersionId] ?? {
      scopeRevisionByItemId: {},
      currentScopeItemIds: [],
      appendedItemIds: [],
      commercialConditions: [],
      commercialTerms: {},
    };
    const wholeLevel: DeviationLevel | null = detectWholeOfferIssueLevel(col);
    wholeLevelByVer.set(col.proposalVersionId, wholeLevel);
    columnByVersionId.set(col.proposalVersionId, { column: col, meta });
    const hold: string | undefined = getColumnIntegrityHold(col);
    if (hold) {
      warnings.push({
        code: 'INCOMPLETE_DOCS',
        severity: 'error',
        proposalVersionId: col.proposalVersionId,
        message: `${col.supplierName} ${formatVersionTag(col)} 整单未通过完整性核验（不可比、不可锁）：${hold}`,
      });
    }
    if (wholeLevel) {
      warnings.push({
        code: 'COMMERCIAL_CONDITION_UNMET',
        severity: 'warning',
        proposalVersionId: col.proposalVersionId,
        message: `${col.supplierName} ${formatVersionTag(col)} 存在整单${wholeLevel === 'major_deviation' ? '受限' : '待澄清'}事项（归整单处理，非逐行独立技术偏差）`,
      });
    }

    const hostIsInDemandScope = (h: QuoteLineDto): boolean => {
      if (
        h.itemLinks.some(
          (lk) =>
            (lk.coverageRole === 'supply_primary' || lk.coverageRole === 'supply_included') &&
            demandItemSet.has(lk.projectItemId),
        )
      ) {
        return true;
      }
      const gIds = getLineGroupItemIds(h);
      if (gIds.length > 0) {
        return gIds.some((id) => demandItemSet.has(id));
      }
      return getLineGroupCodes(h).some((code) => demandCodeSet.has(code.trim()));
    };

    const isFeeRolledIntoVisibleHost = (feeLine: QuoteLineDto): boolean =>
      feeLine.pricingRole === 'separate_fee' &&
      feeLine.feeBindingMode === 'mandatory' &&
      (graph.hostsByMandatoryFeeId.get(feeLine.id) ?? []).some(
        (h) =>
          hostIsInDemandScope(h) &&
          resolveMandatoryGroupSummary(h, col.lines, graph).includedFeeLineIds.includes(feeLine.id),
      );

    for (const line of col.lines) {
      lineIndex.set(line.id, { line, column: col, meta });
      const groupCodes: string[] = getLineGroupCodes(line);
      const lineMeta = getLineContractMeta(line);
      const rootHost: QuoteLineDto | undefined = resolveLineAnchorRoot(line, col.lines, graph);

      let includeInExtra: boolean = false;
      if (line.itemLinks.length > 0) {
        // A fee may reference equipment that is outside demandItemSet. It has no cell in the matrix,
        // so show it in extraRows unless it is ALREADY rolled into a visible host's group total:
        // - In selected_union: keep unrolled separate_fee/discount lines referencing unoffered items.
        // - In filtered scopes (custom_items / package): ALSO keep unrolled mandatory fees whose bound host
        //   is in demandItemSet (e.g. host or sibling mandatory fee is unpriced so groupTotal could not form),
        //   preventing known mandatory fees from vanishing from Sheet 1!
        const boundHostAlreadyInMatrix = isFeeRolledIntoVisibleHost(line);
        const mandatoryFeeBoundToVisibleHost =
          line.pricingRole === 'separate_fee' &&
          line.feeBindingMode === 'mandatory' &&
          (graph.hostsByMandatoryFeeId.get(line.id) ?? []).some((h) => hostIsInDemandScope(h));
        includeInExtra =
          (input.scopeMode === 'selected_union' || mandatoryFeeBoundToVisibleHost) &&
          (line.pricingRole === 'separate_fee' || line.pricingRole === 'discount') &&
          !boundHostAlreadyInMatrix &&
          !line.itemLinks.some((link) => demandItemSet.has(link.projectItemId));
      } else if (lineMeta.partKind==='accessory' && !lineMeta.parentLineNo) {
        includeInExtra = !line.accessoryParentCode || !isFilteredScope || demandCodeSet.has(line.accessoryParentCode);
      } else if (groupCodes.length > 0 || getLineGroupItemIds(line).length > 0) {
        // Combined quotes point to multiple stations: prefer frozen UUID binding over string code matching
        // so renaming an item never drops the bundle or cross-wires reused codes.
        const gIds = getLineGroupItemIds(line);
        const matchedAnyTarget =
          gIds.length > 0
            ? gIds.some((gid) => targetItemMap.has(gid))
            : groupCodes.some((code: string) => targetItemByCode.has(code));
        includeInExtra = !matchedAnyTarget && !isFilteredScope;
      } else if (
        rootHost &&
        (rootHost.itemLinks.length > 0 || getLineGroupCodes(rootHost).length > 0)
      ) {
        const hostInScope: boolean =
          hostIsInDemandScope(rootHost) ||
          (graph.hostsByMandatoryFeeId.get(line.id) ?? []).some((h) => hostIsInDemandScope(h));
        if (isFeeRolledIntoVisibleHost(line)) {
          includeInExtra = false;
        } else if (
          line.pricingRole === 'included_in_line' ||
          line.pricingRole === 'info_breakdown' ||
          lineMeta.costMode === 'included'
        ) {
          includeInExtra = false;
        } else if (
          line.pricingRole === 'separate_fee' &&
          line.feeBindingMode === 'mandatory' &&
          (mandatoryFor(line, rootHost, col.lines, graph) ||
            (graph.hostsByMandatoryFeeId.get(line.id) ?? []).length > 0)
        ) {
          // 当主机或同组其他必配费缺价导致无法形成完整组价时，必须留在附加明细里显式展示已知费用与待核行，绝不静默消失！
          includeInExtra = !isFilteredScope || hostInScope;
        } else if (lineMeta.parentLineNo !== undefined) {
          // Structured factory split/accessory children attach to their parent equipment row,
          // never leaking into unallocated extraRows when parent is in scope or filtered out.
          includeInExtra = false;
        } else {
          includeInExtra = !isFilteredScope || hostInScope;
        }
      } else {
        // Truly unlinked lines: unallocated commercial charges/discounts stay visible;
        // unmapped standalone equipment rows only show in unfiltered union mode.
        const isCommercialCharge =
          line.pricingRole === 'separate_fee' || line.pricingRole === 'discount';
        includeInExtra = isCommercialCharge || !isFilteredScope;
      }

      if (includeInExtra) {
        extraRowLineIds.add(line.id);
        const formatted = formatSingleLineSummary(line, col.currency, col.minorUnit);
        extraRows.push({
          rowKey: `${col.proposalVersionId}:${line.id}`,
          proposalVersionId: col.proposalVersionId,
          quoteLineId: line.id,
          supplierName: col.supplierName,
          pricingRole: line.pricingRole,
          feeBindingMode: (line.feeBindingMode ?? 'independent') as FeeBindingMode,
          deviationLevel: effectiveLineDisplayDeviation(line, wholeLevel),
          supplierItemName: line.supplierItemName,
          supplierSpecText: line.supplierSpecText,
          quantityRaw: line.quantityRaw,
          displayText: formatted.displayText,
          amountMinor: tryParseMinorBigInt(line.supplierLineTotalMinor)?.toString() ?? null,
          currency: col.currency,
          minorUnit: col.minorUnit,
        });
      }
    }
    if (col.hasNewerVersion) {
      warnings.push({
        code: 'NEW_VERSION_AVAILABLE',
        severity: 'info',
        proposalVersionId: col.proposalVersionId,
        message: `${col.supplierName}（${col.proposalTitle}）已有更新版本可切换`,
      });
    }
    if (col.isExpired) {
      warnings.push({
        code: 'EXPIRED_QUOTE',
        severity: 'warning',
        proposalVersionId: col.proposalVersionId,
        message: `${col.supplierName} ${formatVersionTag(col)} 报价已过有效期（${col.validUntil ?? '未标明'}）`,
      });
    }
    if (!col.completeness.isComplete) {
      warnings.push({
        code: 'INCOMPLETE_DOCS',
        severity: 'warning',
        proposalVersionId: col.proposalVersionId,
        message: `${col.supplierName} ${formatVersionTag(col)} 资料未齐套：${col.completeness.label}`,
      });
    }
  }

  const children = new Map<string, Set<string>>();
  for (const item of input.targetItems) {
    const ids = children.get(item.projectItemId) ?? new Set<string>();
    for (const id of item.requiredChildIds ?? []) ids.add(id);
    children.set(item.projectItemId, ids);
    if (item.parentId && demandItemSet.has(item.projectItemId) && !item.inactive) {
      const siblings = children.get(item.parentId) ?? new Set<string>();
      siblings.add(item.projectItemId);
      children.set(item.parentId, siblings);
    }
  }

  // Eligibility only affects comparison of the individual line.
  const frozenCtx = input.frozenSnapshotContext;
  const origRuleVersion = frozenCtx?.originalCalcRuleVersion;
  const effectiveCalcRuleVersion =
    frozenCtx && isKnownCalcRuleVersion(origRuleVersion)
      ? origRuleVersion!
      : CURRENT_CALC_RULE_VERSION;
  const useLegacyV24Ranking = Boolean(frozenCtx && effectiveCalcRuleVersion !== 'v2.5');
  const allowV23InfoRefCompat = Boolean(frozenCtx && isLegacyV23RuleVersion(origRuleVersion));

  type CellAssessment = {
    exclusionReason?: string;
    comparableMinor?: string;
    rankAmountMinor?: string;
    priceExclusionReason?: string;
    riskFlags?: ComparisonRiskFlag[];
    combinationBlockers?: string[];
    awardBlockers?: string[];
    missingRequiredChildNote?: string;
  };

  const assessCell = (
    item: TargetItemEvalInput,
    col: ComparisonColumnView,
    meta: ColumnScopeMeta,
    lines: QuoteLineDto[],
    wholeLevel: DeviationLevel | null,
    primary?: QuoteLineDto,
    primaryStatus?: ComparisonCellDto['status'],
  ): CellAssessment => {
    const excluded = (
      reason: string,
      extras?: Pick<CellAssessment, 'riskFlags' | 'combinationBlockers' | 'awardBlockers' | 'missingRequiredChildNote'>,
    ): CellAssessment => ({
      exclusionReason: reason,
      ...(!useLegacyV24Ranking ? { priceExclusionReason: reason } : {}),
      ...(extras?.riskFlags?.length ? { riskFlags: extras.riskFlags } : {}),
      ...(extras?.combinationBlockers?.length ? { combinationBlockers: extras.combinationBlockers } : {}),
      ...(extras?.awardBlockers?.length ? { awardBlockers: extras.awardBlockers } : {}),
      ...(extras?.missingRequiredChildNote ? { missingRequiredChildNote: extras.missingRequiredChildNote } : {}),
    });
    const origFrozenCell = frozenCtx?.originalRowsByItemId
      .get(item.projectItemId)
      ?.cellsByVersionId?.[col.proposalVersionId];
    const cleanItemCode = item.itemCode?.trim() ?? '';
    const hosts = lines.filter(
      (l) =>
        l.responseType === 'offered' &&
        isSupplyCoverageRole(l.pricingRole) &&
        (l.itemLinks.some(
          (lk) => lk.projectItemId === item.projectItemId && lk.coverageRole !== 'info_reference',
        ) ||
          (cleanItemCode.length > 0 &&
            getLineGroupCodes(l).some((c) => c.trim() === cleanItemCode))),
    );

    // 历史 v2.3 / v2.4 冻结快照忠实保留历史严格排他口径，绝不静默改写为 v2.5 排名
    if (useLegacyV24Ranking) {
      // 历史冻结快照回放不放宽原快照已判定的排除资格（如原实时计算因范围外必配子项或未持久化参数而排除）；
      // 唯一例外：能够明确证实仅由旧版 v2.3（c695f7c）未过滤 info_reference 引发的误排除，允许按旧口径重核（严禁误用于 v2.4/v2.5）
      if (frozenCtx && origFrozenCell && origFrozenCell.comparableMinor == null && origFrozenCell.exclusionReason) {
        const isFxReason = /^缺少 .+ → .+ 汇率$/.test(origFrozenCell.exclusionReason);
        if (!isFxReason) {
          const singleSupplyHost =
            hosts.length === 1 && hosts[0].pricingRole === 'single_item' ? hosts[0] : undefined;
          const wasLegacyInfoRefMisExclusion =
            allowV23InfoRefCompat &&
            Boolean(singleSupplyHost) &&
            ((origFrozenCell.exclusionReason === '多项共价未拆分' &&
              singleSupplyHost!.itemLinks.length > 1 &&
              singleSupplyHost!.itemLinks.filter((lk) => lk.coverageRole !== 'info_reference').length === 1) ||
              (origFrozenCell.exclusionReason === '供货或计价范围不明确' &&
                col.lines.some(
                  (l) =>
                    l.id !== singleSupplyHost!.id &&
                    l.responseType === 'offered' &&
                    isSupplyCoverageRole(l.pricingRole) &&
                    l.itemLinks.some(
                      (lk) =>
                        lk.projectItemId === item.projectItemId && lk.coverageRole === 'info_reference',
                    ),
                )));
          if (!wasLegacyInfoRefMisExclusion) {
            return excluded(origFrozenCell.exclusionReason);
          }
        }
      }
      const issue = invalidVersion(col, meta, { enforceCurrentResponse: false });
      if (issue) return excluded(issue);
      if (hosts.length !== 1 || hosts[0].pricingRole !== 'single_item') return excluded('供货或计价范围不明确');
      const host = hosts[0];
      if (getLineGroupCodes(host).length > 0) return excluded('多工位合报，不可拆价排名');
      const supplyLinks = host.itemLinks.filter((lk) => lk.coverageRole !== 'info_reference');
      if (supplyLinks.length !== 1 || supplyLinks[0].projectItemId !== item.projectItemId) {
        return excluded('多项共价未拆分');
      }
      const coverage = coverageProblem(item, host, supplyLinks[0], meta, wholeLevel);
      if (coverage) return excluded(coverage);
      const graph = graphByVersionId.get(col.proposalVersionId);
      if (getUnresolvedMandatoryFees(col.lines, graph).length > 0) {
        return excluded('存在未能归属有效主机的必配费用待核');
      }
      let amount = tryParseMinorBigInt(host.supplierLineTotalMinor);
      if (amount === null || amount <= 0n || host.hasLineCalcDiff) return excluded('合价缺失或待核');
      const cellPickedIds: Set<string> = new Set([host.id]);
      const hostMandatoryFees = graph
        ? (graph.mandatoryFeesByHostId.get(host.id) ?? [])
        : col.lines.filter((fee) => mandatoryForCarrierUnit(fee, host, col.lines));
      for (const fee of hostMandatoryFees) {
        const cost = tryParseMinorBigInt(fee.supplierLineTotalMinor);
        const feeHasOwnOrBlockingDev = hasDeviation(fee);
        if (cost === null || cost < 0n || fee.responseType !== 'offered' || feeHasOwnOrBlockingDev ||
            fee.hasLineCalcDiff ||
            (!fee.requiredWithQuoteLineId && getLineContractMeta(fee).parentLineNo === undefined && fee.itemLinks.length !== 1)) {
          return excluded('必配费用待核');
        }
        cellPickedIds.add(fee.id);
        amount += cost;
      }
      if (frozenCtx && origFrozenCell) {
        const origHostLine = (origFrozenCell.lines ?? []).find((cl) => cl.quoteLineId === host.id);
        const origGroupMinor = tryParseMinorBigInt(origHostLine?.groupTotalMinor);
        const origComparableMinor = tryParseMinorBigInt(origFrozenCell.comparableMinor);
        const legacyV23Group = allowV23InfoRefCompat
          ? computeLegacyV23GroupTotalMinor(host, col.lines)
          : null;
        const groupMismatch =
          origGroupMinor !== null && origGroupMinor > amount && origGroupMinor !== legacyV23Group;
        const comparableMismatch =
          origComparableMinor !== null &&
          origComparableMinor > amount &&
          origComparableMinor !== legacyV23Group;
        if (groupMismatch || comparableMismatch) {
          return excluded('冻结快照组价依据不一致');
        }
      }
      if (findPartialBuyerSplitLineIds(cellPickedIds, col).length > 0) {
        return excluded('我方拆价须按原报整行采用');
      }
      const cellConditionIssues = evaluateCommercialConditionRules(
        meta.commercialConditions,
        cellPickedIds,
        col,
        graph,
      );
      if (cellConditionIssues.length > 0) {
        return excluded('附带采购条件，不能按单项参评');
      }
      const includedChildren = graph
        ? (graph.descendantsByHostId.get(host.id) ?? [])
        : collectIncludedDescendantLines(host, col.lines);
      const unitCoveredItems = new Set<string>([item.projectItemId]);
      for (const incLine of includedChildren) {
        if (hasDeviation(incLine)) {
          return excluded('所含配套存在偏差或待澄清');
        }
        for (const link of incLine.itemLinks) {
          if (link.coverageRole === 'info_reference') continue;
          if (link.coverageRole === 'partial_component') {
            return excluded('所含配套仅部分供货，口径待核');
          }
          if (unitCoveredItems.has(link.projectItemId)) {
            return excluded('所含配套重复覆盖同一设备');
          }
          unitCoveredItems.add(link.projectItemId);
          const childTarget = referenceItemMap.get(link.projectItemId);
          if (!childTarget) {
            return excluded('所含配套未纳入本次核对');
          }
          if (childTarget.itemKind === 'demand') {
            const childIssue = coverageProblem(childTarget, incLine, link, meta, wholeLevel);
            if (childIssue) {
              return excluded('所含配套未齐或待核 ' + childTarget.itemCode);
            }
          }
        }
      }
      const pending = [...(children.get(item.projectItemId) ?? [])];
      const visited = new Set([item.projectItemId]);
      while (pending.length) {
        const id = pending.pop()!;
        if (visited.has(id)) return excluded('配套层级异常');
        visited.add(id);
        const child = targetItemMap.get(id);
        if (!child) return excluded('配套未纳入本次核对');
        if (child.itemKind === 'demand') {
          const candidateLines = graph ? (graph.linesByItemId.get(id) ?? []) : col.lines;
          const offers = candidateLines.filter((l) => l.responseType === 'offered' && isSupplyCoverageRole(l.pricingRole)
            && l.itemLinks.some((link) => link.projectItemId === id && link.coverageRole !== 'info_reference'));
          const offer = offers[0];
          const link = offer?.itemLinks.find((lk) => lk.projectItemId === id);
          const carrierRoot =
            offer?.pricingRole === 'included_in_line'
              ? (graph ? graph.carrierRootByLineId.get(offer.id) : resolveIncludedCarrierRoot(offer, col.lines))
              : undefined;
          if (offers.length !== 1 || !link || coverageProblem(child, offer, link, meta, wholeLevel) ||
              (offer.pricingRole === 'included_in_line' && !(carrierRoot &&
                carrierRoot.responseType === 'offered' &&
                ['single_item', 'bundle_total'].includes(carrierRoot.pricingRole) && !hasDeviation(carrierRoot) &&
                !carrierRoot.hasLineCalcDiff && (tryParseMinorBigInt(carrierRoot.supplierLineTotalMinor) ?? 0n) > 0n)) ||
              (['single_item', 'bundle_total'].includes(offer.pricingRole) &&
                (offer.hasLineCalcDiff || (tryParseMinorBigInt(offer.supplierLineTotalMinor) ?? 0n) <= 0n))) {
            return excluded('必配项未齐或待核 ' + child.itemCode);
          }
        }
        pending.push(...(children.get(id) ?? []));
      }
      return { comparableMinor: amount.toString() };
    }

    // ====== v2.5 三层解耦评估：全量客观有效单价参加排名，偏差/缺协议/待澄清/条件转风险牌与独立阻断 ======
    const riskFlags: ComparisonRiskFlag[] = [];
    const seenFlag = new Set<string>();
    const addRiskFlag = (flag: ComparisonRiskFlag): void => {
      const k = `${flag.code}:${flag.label}`;
      if (!seenFlag.has(k)) {
        seenFlag.add(k);
        riskFlags.push(flag);
      }
    };
    const combinationBlockers: string[] = [];
    const addCombinationBlocker = (msg: string): void => {
      if (!combinationBlockers.includes(msg)) combinationBlockers.push(msg);
    };
    const awardBlockers: string[] = [];
    const addAwardBlocker = (msg: string): void => {
      if (!awardBlockers.includes(msg)) awardBlockers.push(msg);
    };
    let missingRequiredChildNote: string | undefined;

    // A) 收集非排他风险牌与组合/定标阻断（绝不因这些原因踢出价格排名）
    if (!col.completeness.hasTechAgreementDoc) {
      addRiskFlag({ code: 'MISSING_TECH_AGREEMENT', severity: 'yellow', label: '缺技术协议' });
      addCombinationBlocker('缺技术协议');
      addAwardBlocker('缺技术协议');
    } else if (!col.completeness.isComplete || !col.completeness.hasQuoteDoc) {
      addRiskFlag({ code: 'INCOMPLETE_DOCS', severity: 'yellow', label: '报价资料未齐' });
      addCombinationBlocker('报价资料未齐');
      addAwardBlocker('报价资料未齐');
    }
    if (!col.completeness.hasQuoteDoc) {
      addRiskFlag({ code: 'INCOMPLETE_DOCS', severity: 'yellow', label: '缺报价原件' });
      addCombinationBlocker('报价资料未齐');
      addAwardBlocker('报价资料未齐');
    }
    if (col.isExpired) {
      addRiskFlag({ code: 'EXPIRED_QUOTE', severity: 'yellow', label: '报价已过期' });
      addCombinationBlocker('报价已过期');
      addAwardBlocker('报价已过期');
    }
    if (col.latestTechVerdict === 'clarification_needed') {
      addRiskFlag({ code: 'TECH_REVIEW_CLARIFY', severity: 'yellow', label: '技术评审待澄清' });
      addCombinationBlocker('技术评审待澄清');
      addAwardBlocker('技术评审待澄清');
    } else if (col.latestTechVerdict && !['acceptable', 'applicable'].includes(col.latestTechVerdict)) {
      addRiskFlag({ code: 'TECH_REVIEW_FAILED', severity: 'red', label: '技术评审未通过' });
      addCombinationBlocker('技术评审未通过');
      addAwardBlocker('技术评审未通过');
    }
    if (!meta.currentScopeItemIds.includes(item.projectItemId)) {
      addRiskFlag({ code: 'OUT_OF_CURRENT_SCOPE', severity: 'yellow', label: '不在当前询价范围' });
      addCombinationBlocker('不在当前询价范围');
      addAwardBlocker('不在当前询价范围');
    }
    const scopeRev = meta.scopeRevisionByItemId[item.projectItemId];
    const changeLabel = itemChangeLabel(meta, item.projectItemId, item.currentRevisionId);
    if (!scopeRev || !item.currentRevisionId) {
      addRiskFlag({ code: 'SCOPE_UNVERIFIED', severity: 'yellow', label: '询价范围未核实' });
      addCombinationBlocker('询价范围未核实');
      addAwardBlocker('询价范围未核实');
    } else if (changeLabel) {
      addRiskFlag({ code: 'REQUIREMENT_CHANGED', severity: 'yellow', label: changeLabel });
      addCombinationBlocker('需求已修订');
      addAwardBlocker('需求已修订');
    }

    // 合报不可拆，关联工位变化只阻断本组，独立行仍可选。
    for (const line of lines) {
      if (line.responseType !== 'offered' || !isSupplyCoverageRole(line.pricingRole)) continue;
      const related = new Set([
        ...getLineGroupItemIds(line),
        ...(getLineGroupItemIds(line).length ? [] : getLineGroupCodes(line).flatMap((code) => {
          const peer = targetItemByCode.get(code);
          return peer ? [peer.projectItemId] : [];
        })),
        ...line.itemLinks.filter((lk) => lk.coverageRole !== 'info_reference').map((lk) => lk.projectItemId),
      ]);
      for (const id of related) {
        if (id === item.projectItemId) continue;
        const peer = referenceItemMap.get(id);
        if (peer && peer.inactive) {
          const reason = '合报关联设备已停用 ' + peer.itemCode;
          addCombinationBlocker(reason);
          addAwardBlocker(reason);
        } else if (peer && itemChangeLabel(meta, id, peer.currentRevisionId)) {
          const reason = '合报关联设备清单有改 ' + peer.itemCode;
          addCombinationBlocker(reason);
          addAwardBlocker(reason);
        }
      }
    }
    const extras = () => ({ riskFlags, combinationBlockers, awardBlockers, missingRequiredChildNote });
    const graph = graphByVersionId.get(col.proposalVersionId);
    const offeredLines = lines.filter((l) => l.responseType === 'offered');
    const activeLines = lines.filter(
      (l) => l.responseType === 'offered' || l.responseType === 'tech_only',
    );

    // A2) 独立于是否可拆价排名的行级/整单偏差、必配子项与采购条件评估（覆盖单机、多工位合报、成套包干、含入行、免费与纯技术响应 tech_only）
    if (wholeLevel === 'major_deviation') {
      addRiskFlag({ code: 'WHOLE_OFFER_BLOCKING', severity: 'red', label: '整单受限' });
      addCombinationBlocker('整单存在受限事项');
      addAwardBlocker('整单存在受限事项');
    } else if (wholeLevel === 'pending_clarify') {
      addRiskFlag({ code: 'WHOLE_OFFER_PENDING', severity: 'yellow', label: '整单待澄清' });
      addCombinationBlocker('整单待澄清');
      addAwardBlocker('整单待澄清');
    }
    for (const ln of activeLines) {
      if (!hasDeviation(ln)) continue;
      if (ln.deviationLevel === 'major_deviation') {
        addRiskFlag({ code: 'LINE_MAJOR_DEVIATION', severity: 'red', label: '重大偏差' });
        addCombinationBlocker('已记录偏差');
        addAwardBlocker('已记录偏差');
      } else if (ln.deviationLevel === 'pending_clarify') {
        addRiskFlag({ code: 'LINE_PENDING_CLARIFY', severity: 'yellow', label: '待澄清' });
        addCombinationBlocker('待澄清');
        addAwardBlocker('待澄清');
      } else {
        addRiskFlag({ code: 'LINE_MINOR_DEVIATION', severity: 'info', label: '一般偏差' });
        addCombinationBlocker('已记录偏差');
        addAwardBlocker('已记录偏差');
      }
    }

    // A3) 必配下级子项核对 -> 适用于所有供货形态（单机、合报、含入、免费均产出 missingRequiredChildNote 供定标独立消费）
    if (offeredLines.length > 0) {
      const pending = [...(children.get(item.projectItemId) ?? [])];
      const visited = new Set([item.projectItemId]);
      while (pending.length) {
        const id = pending.pop()!;
        if (visited.has(id)) {
          addRiskFlag({ code: 'REQUIRED_CHILD_PENDING', severity: 'yellow', label: '配套层级异常' });
          addCombinationBlocker('配套层级异常');
          break;
        }
        visited.add(id);
        const child = targetItemMap.get(id);
        if (!child) {
          addRiskFlag({ code: 'REQUIRED_CHILD_PENDING', severity: 'yellow', label: '配套未纳入本次核对' });
          addCombinationBlocker('配套未纳入本次核对');
          continue;
        }
        if (child.itemKind === 'demand') {
          const candidateLines = graph ? (graph.linesByItemId.get(id) ?? []) : col.lines;
          const offers = candidateLines.filter(
            (l) =>
              l.responseType === 'offered' &&
              isSupplyCoverageRole(l.pricingRole) &&
              l.itemLinks.some((link) => link.projectItemId === id && link.coverageRole !== 'info_reference'),
          );
          const offer = offers[0];
          const link = offer?.itemLinks.find((lk) => lk.projectItemId === id);
          const carrierRoot =
            offer?.pricingRole === 'included_in_line'
              ? graph
                ? graph.carrierRootByLineId.get(offer.id)
                : resolveIncludedCarrierRoot(offer, col.lines)
              : undefined;
          if (
            offers.length !== 1 ||
            !link ||
            coverageProblem(child, offer, link, meta, wholeLevel) ||
            (offer.pricingRole === 'included_in_line' &&
              !(
                carrierRoot &&
                carrierRoot.responseType === 'offered' &&
                ['single_item', 'bundle_total'].includes(carrierRoot.pricingRole) &&
                !hasDeviation(carrierRoot) &&
                !carrierRoot.hasLineCalcDiff &&
                (tryParseMinorBigInt(carrierRoot.supplierLineTotalMinor) ?? 0n) > 0n
              )) ||
            (['single_item', 'bundle_total'].includes(offer.pricingRole) &&
              (offer.hasLineCalcDiff || (tryParseMinorBigInt(offer.supplierLineTotalMinor) ?? 0n) <= 0n))
          ) {
            const note = '必配项未齐或待核 ' + child.itemCode;
            if (!missingRequiredChildNote) missingRequiredChildNote = note;
            addRiskFlag({ code: 'REQUIRED_CHILD_PENDING', severity: 'yellow', label: note });
            addCombinationBlocker(note);
          }
        }
        pending.push(...(children.get(id) ?? []));
      }
    }

    // B) 客观不可排名硬门禁（只有账目不可信、非当前有效、或数学上算不出单台可比价才退出单项排名；风险牌与阻断已完整保留）
    const hold = getColumnIntegrityHold(col);
    if (hold) {
      addRiskFlag({ code: 'INTEGRITY_HOLD', severity: 'red', label: hold });
      addCombinationBlocker(hold);
      addAwardBlocker(hold);
      return excluded(hold, extras());
    }
    if (meta.inactive || col.hasNewerVersion || col.currentResponse === false) {
      addRiskFlag({ code: 'NOT_CURRENT_RESPONSE', severity: 'red', label: '非当前有效报价' });
      addCombinationBlocker('非当前有效报价');
      addAwardBlocker('非当前有效报价');
      return excluded('非当前有效报价', extras());
    }
    if (item.inactive) {
      addRiskFlag({ code: 'INACTIVE_ITEM', severity: 'yellow', label: '历史设备' });
      addCombinationBlocker('历史设备');
      addAwardBlocker('历史设备');
      return excluded('历史设备', extras());
    }
    if (primary && getLineGroupCodes(primary).length > 0) {
      if (offeredLines.length > 0) {
        const bundleConditionIssues = evaluateCommercialConditionRules(
          meta.commercialConditions,
          new Set(offeredLines.map((l) => l.id)),
          col,
          graph,
        );
        if (bundleConditionIssues.length > 0) {
          addRiskFlag({ code: 'COMMERCIAL_CONDITION', severity: 'yellow', label: '附带采购条件' });
          addCombinationBlocker('附带采购条件');
          addAwardBlocker('附带采购条件');
        }
      }
      return excluded('多工位合报，不可拆价排名', extras());
    }
    if (primaryStatus && primaryStatus !== 'priced_single') {
      if (offeredLines.length > 0) {
        const nonSingleConditionIssues = evaluateCommercialConditionRules(
          meta.commercialConditions,
          new Set(offeredLines.map((l) => l.id)),
          col,
          graph,
        );
        if (nonSingleConditionIssues.length > 0) {
          addRiskFlag({ code: 'COMMERCIAL_CONDITION', severity: 'yellow', label: '附带采购条件' });
          addCombinationBlocker('附带采购条件');
          addAwardBlocker('附带采购条件');
        }
      }
      return {
        ...(riskFlags.length > 0 ? { riskFlags } : {}),
        ...(combinationBlockers.length > 0 ? { combinationBlockers } : {}),
        ...(awardBlockers.length > 0 ? { awardBlockers } : {}),
        ...(missingRequiredChildNote ? { missingRequiredChildNote } : {}),
      };
    }
    if (frozenCtx && origFrozenCell && origFrozenCell.comparableMinor == null && origFrozenCell.exclusionReason) {
      const isFxReason = /^缺少 .+ → .+ 汇率$/.test(origFrozenCell.exclusionReason);
      if (!isFxReason) {
        return excluded(origFrozenCell.exclusionReason, extras());
      }
    }
    if (hosts.length !== 1 || hosts[0].pricingRole !== 'single_item') {
      return excluded('供货或计价范围不明确', extras());
    }
    const host = hosts[0];
    if (getLineGroupCodes(host).length > 0) {
      return excluded('多工位合报，不可拆价排名', extras());
    }
    const supplyLinks = host.itemLinks.filter((lk) => lk.coverageRole !== 'info_reference');
    if (supplyLinks.length !== 1 || supplyLinks[0].projectItemId !== item.projectItemId) {
      return excluded('多项共价未拆分', extras());
    }

    const qtyUnitIssue = objectiveQuantityUnitProblem(item, host, supplyLinks[0], meta);
    if (qtyUnitIssue) {
      if (!qtyUnitIssue.isPartialInquiryOnly) {
        addCombinationBlocker(qtyUnitIssue.reason);
        addAwardBlocker(qtyUnitIssue.reason);
      }
      return excluded(qtyUnitIssue.reason, extras());
    }
    if (getUnresolvedMandatoryFees(col.lines, graph).length > 0) {
      addCombinationBlocker('存在未能归属有效主机的必配费用待核');
      addAwardBlocker('存在未能归属有效主机的必配费用待核');
      return excluded('存在未能归属有效主机的必配费用待核', extras());
    }
    let amount = tryParseMinorBigInt(host.supplierLineTotalMinor);
    if (amount === null || amount <= 0n || host.hasLineCalcDiff) {
      addCombinationBlocker('合价缺失或待核');
      addAwardBlocker('合价缺失或待核');
      return excluded('合价缺失或待核', extras());
    }
    const cellPickedIds: Set<string> = new Set([host.id]);
    const hostMandatoryFees = graph
      ? (graph.mandatoryFeesByHostId.get(host.id) ?? [])
      : col.lines.filter((fee) => mandatoryForCarrierUnit(fee, host, col.lines));
    for (const fee of hostMandatoryFees) {
      const cost = tryParseMinorBigInt(fee.supplierLineTotalMinor);
      if (
        cost === null ||
        cost < 0n ||
        fee.responseType !== 'offered' ||
        fee.hasLineCalcDiff ||
        (!fee.requiredWithQuoteLineId &&
          getLineContractMeta(fee).parentLineNo === undefined &&
          fee.itemLinks.length !== 1)
      ) {
        addCombinationBlocker('必配费用待核');
        addAwardBlocker('必配费用待核');
        return excluded('必配费用待核', extras());
      }
      if (hasDeviation(fee)) {
        addRiskFlag({ code: 'MANDATORY_FEE_DEVIATION', severity: 'yellow', label: '必配费用待核' });
        addCombinationBlocker('必配费用待核');
        addAwardBlocker('必配费用待核');
      }
      cellPickedIds.add(fee.id);
      amount += cost;
    }
    if (frozenCtx && origFrozenCell) {
      const origHostLine = (origFrozenCell.lines ?? []).find((cl) => cl.quoteLineId === host.id);
      const origGroupMinor = tryParseMinorBigInt(origHostLine?.groupTotalMinor);
      // 严禁用 converted rankAmountMinor 冒充原币 comparableMinor 做跨币种比较！
      const origComparableMinor = tryParseMinorBigInt(origFrozenCell.comparableMinor);
      if (
        (origGroupMinor !== null && origGroupMinor > amount) ||
        (origComparableMinor !== null && origComparableMinor > amount)
      ) {
        return excluded('冻结快照组价依据不一致', extras());
      }
    }
    if (findPartialBuyerSplitLineIds(cellPickedIds, col).length > 0) {
      addCombinationBlocker('我方拆价须按原报整行采用');
      addAwardBlocker('我方拆价须按原报整行采用');
      return excluded('我方拆价须按原报整行采用', extras());
    }

    // 附带整单采购条件但单价明确 -> 参加排名 + 标注条件风险牌
    const cellConditionIssues = evaluateCommercialConditionRules(
      meta.commercialConditions,
      cellPickedIds,
      col,
      graph,
    );
    if (cellConditionIssues.length > 0) {
      addRiskFlag({ code: 'COMMERCIAL_CONDITION', severity: 'yellow', label: '附带采购条件' });
      addCombinationBlocker('附带采购条件');
      addAwardBlocker('附带采购条件');
    }

    // 主机下挂已含子项问题 -> 参加排名 + 风险牌 + 组合/定标阻断
    const includedChildren = graph
      ? (graph.descendantsByHostId.get(host.id) ?? [])
      : collectIncludedDescendantLines(host, col.lines);
    const unitCoveredItems = new Set<string>([item.projectItemId]);
    for (const incLine of includedChildren) {
      if (hasDeviation(incLine)) {
        addRiskFlag({ code: 'INCLUDED_CHILD_ISSUE', severity: 'yellow', label: '所含配套有偏差/待澄清' });
        addCombinationBlocker('所含配套存在偏差或待澄清');
        addAwardBlocker('所含配套存在偏差或待澄清');
      }
      for (const link of incLine.itemLinks) {
        if (link.coverageRole === 'info_reference') continue;
        if (link.coverageRole === 'partial_component') {
          addRiskFlag({ code: 'INCLUDED_CHILD_ISSUE', severity: 'yellow', label: '所含配套仅部分供货' });
          addCombinationBlocker('所含配套仅部分供货，口径待核');
          addAwardBlocker('所含配套仅部分供货，口径待核');
          continue;
        }
        if (unitCoveredItems.has(link.projectItemId)) {
          addRiskFlag({ code: 'INCLUDED_CHILD_ISSUE', severity: 'yellow', label: '所含配套重复覆盖' });
          addCombinationBlocker('所含配套重复覆盖同一设备');
          addAwardBlocker('所含配套重复覆盖同一设备');
          continue;
        }
        unitCoveredItems.add(link.projectItemId);
        const childTarget = referenceItemMap.get(link.projectItemId);
        if (!childTarget) {
          addRiskFlag({ code: 'INCLUDED_CHILD_ISSUE', severity: 'yellow', label: '所含配套未纳入本次核对' });
          addCombinationBlocker('所含配套未纳入本次核对');
          addAwardBlocker('所含配套未纳入本次核对');
        } else if (childTarget.itemKind === 'demand') {
          const childIssue = coverageProblem(childTarget, incLine, link, meta, wholeLevel);
          if (childIssue) {
            addRiskFlag({
              code: 'INCLUDED_CHILD_ISSUE',
              severity: 'yellow',
              label: `所含配套待核 ${childTarget.itemCode}`,
            });
            addCombinationBlocker(`所含配套未齐或待核 ${childTarget.itemCode}`);
            addAwardBlocker(`所含配套未齐或待核 ${childTarget.itemCode}`);
          }
        }
      }
    }

    const amountStr = amount.toString();
    return {
      comparableMinor: amountStr,
      ...(riskFlags.length > 0 ? { riskFlags } : {}),
      ...(combinationBlockers.length > 0 ? { combinationBlockers } : {}),
      ...(awardBlockers.length > 0 ? { awardBlockers } : {}),
      ...(missingRequiredChildNote ? { missingRequiredChildNote } : {}),
    };
  };

  // 1) Build comparison matrix rows (strictly no backfill from older versions)
  const matrixRows: ComparisonMatrixRow[] = input.targetItems.map(
    (item: TargetItemEvalInput): ComparisonMatrixRow => {
      const cellsByVersionId: Record<string, ComparisonCellDto> = {};

      for (const col of input.columns) {
        const meta: ColumnScopeMeta = input.columnMetaByVersionId[col.proposalVersionId] ?? {
          scopeRevisionByItemId: {},
          currentScopeItemIds: [],
          appendedItemIds: [],
          commercialConditions: [],
          commercialTerms: {},
        };
        const origFrozenCellForScope = frozenCtx?.originalRowsByItemId
          .get(item.projectItemId)
          ?.cellsByVersionId?.[col.proposalVersionId];
        const scopeRevAtQuote: string | undefined = meta.scopeRevisionByItemId[item.projectItemId];
        const inScopeAtQuoteTime: boolean =
          Boolean(scopeRevAtQuote) || Boolean(origFrozenCellForScope?.inScopeAtQuoteTime);
        const inCurrentScope: boolean =
          meta.currentScopeItemIds.includes(item.projectItemId) ||
          Boolean(origFrozenCellForScope?.inCurrentScope);
        const isAppended: boolean =
          meta.appendedItemIds.includes(item.projectItemId) ||
          Boolean(origFrozenCellForScope?.isAppended);
        const requirementChangedSinceScope: boolean =
          Boolean(itemChangeLabel(meta, item.projectItemId, item.currentRevisionId)) ||
          Boolean(origFrozenCellForScope?.requirementChangedSinceScope);

        const colGraph = graphByVersionId.get(col.proposalVersionId)!;
        const byItem = colGraph.linesByItemId.get(item.projectItemId) ?? [];
        const byGroupItem = colGraph.linesByGroupItemId.get(item.projectItemId) ?? [];
        const cleanCode = item.itemCode?.trim() ?? '';
        const byCode = cleanCode ? (colGraph.linesByGroupCode.get(cleanCode) ?? []) : [];
        let matchedLines: QuoteLineDto[];
        if (byGroupItem.length === 0 && byCode.length === 0) {
          matchedLines = byItem.length <= 1 ? [...byItem] : [...byItem].sort((a, b) => lineSortWeight(a) - lineSortWeight(b));
        } else if (byItem.length === 0 && byCode.length === 0) {
          matchedLines = byGroupItem.length <= 1 ? [...byGroupItem] : [...byGroupItem].sort((a, b) => lineSortWeight(a) - lineSortWeight(b));
        } else if (byItem.length === 0 && byGroupItem.length === 0) {
          matchedLines = byCode.length <= 1 ? [...byCode] : [...byCode].sort((a, b) => lineSortWeight(a) - lineSortWeight(b));
        } else {
          const seenMatched = new Set<string>();
          matchedLines = [];
          for (const ln of [...byItem, ...byGroupItem, ...byCode]) {
            if (!seenMatched.has(ln.id)) {
              seenMatched.add(ln.id);
              matchedLines.push(ln);
            }
          }
          matchedLines.sort((a: QuoteLineDto, b: QuoteLineDto) => lineSortWeight(a) - lineSortWeight(b));
        }
        const matchingLineIds: string[] = matchedLines.map((ln: QuoteLineDto) => ln.id);

        if (matchedLines.length === 0) {
          if (item.contextOnly) {
            cellsByVersionId[col.proposalVersionId] = {
              inScopeAtQuoteTime,
              inCurrentScope,
              isAppended,
              requirementChangedSinceScope,
              status: 'not_invited',
              matchingLineIds: [],
              displayText: '—',
            };
          } else if (col.basedOnScopeCorrespondenceId === null) {
            cellsByVersionId[col.proposalVersionId] = {
              inScopeAtQuoteTime: false,
              inCurrentScope,
              isAppended,
              requirementChangedSinceScope: false,
              status: 'unpriced_pending',
              matchingLineIds: [],
              displayText: '询价依据未登记',
            };
          } else if (inScopeAtQuoteTime) {
            cellsByVersionId[col.proposalVersionId] = {
              inScopeAtQuoteTime: true,
              inCurrentScope,
              isAppended,
              requirementChangedSinceScope,
              status: 'not_quoted_in_scope',
              matchingLineIds: [],
              displayText: '未报',
            };
          } else if (inCurrentScope) {
            cellsByVersionId[col.proposalVersionId] = {
              inScopeAtQuoteTime: false,
              inCurrentScope: true,
              isAppended: true,
              requirementChangedSinceScope: false,
              status: 'not_invited',
              matchingLineIds: [],
              displayText: '该版后新增发询',
            };
          } else {
            cellsByVersionId[col.proposalVersionId] = {
              inScopeAtQuoteTime: false,
              inCurrentScope: false,
              isAppended: false,
              requirementChangedSinceScope: false,
              status: 'not_invited',
              matchingLineIds: [],
              displayText: '未向其询价',
            };
          }
          continue;
        }

        const wholeLevel: DeviationLevel | null = wholeLevelByVer.get(col.proposalVersionId) ?? null;
        const hold: string | undefined = getColumnIntegrityHold(col);
        const primary: QuoteLineDto = matchedLines[0];
        const primaryGroupSummary = resolveMandatoryGroupSummary(primary, col.lines, colGraph);
        const primaryGroupTotal: string | undefined = primaryGroupSummary.groupTotalMinor;
        const primaryFmt = formatSingleLineSummary(
          primary,
          col.currency,
          col.minorUnit,
          primaryGroupTotal,
        );
        const secondaryDisplayTexts: string[] = matchedLines
          .slice(1)
          .map((ln: QuoteLineDto) => {
            const subFmt = formatSingleLineSummary(
              ln,
              col.currency,
              col.minorUnit,
              resolveMandatoryGroupSummary(ln, col.lines, colGraph).groupTotalMinor,
            );
            return `${ln.supplierItemName}: ${subFmt.displayText}`;
          });
        const cellLines: ComparisonCellLineSummary[] = matchedLines.map((ln: QuoteLineDto) => {
          const lineGroupSummary = resolveMandatoryGroupSummary(ln, col.lines, colGraph);
          const lineGroupTotal: string | undefined = lineGroupSummary.groupTotalMinor;
          const fmt = formatSingleLineSummary(ln, col.currency, col.minorUnit, lineGroupTotal);
          return {
            quoteLineId: ln.id,
            pricingRole: ln.pricingRole,
            feeBindingMode: (ln.feeBindingMode ?? 'independent') as FeeBindingMode,
            requiredWithQuoteLineId: ln.requiredWithQuoteLineId ?? null,
            deviationLevel: effectiveLineDisplayDeviation(ln, wholeLevel),
            supplierItemName: ln.supplierItemName,
            specText: ln.supplierSpecText,
            quantityRaw: ln.quantityRaw,
            quantityNum: ln.quantityNum,
            unit: ln.unit,
            unitPriceDecimal: ln.unitPriceDecimal,
            lineTotalMinor: tryParseMinorBigInt(ln.supplierLineTotalMinor)?.toString() ?? null,
            groupTotalMinor: lineGroupTotal,
            ...(lineGroupSummary.includedFeeLineIds.length > 0
              ? { includedMandatoryFeeLineIds: lineGroupSummary.includedFeeLineIds }
              : {}),
            displayText: fmt.displayText,
            techNote: ln.techNote,
            deviationNote: ln.deviationNote,
            conditionNote: ln.conditionNote,
            sourceDocumentId: ln.sourceDocumentId,
            sourcePageRef: ln.sourcePageRef,
          };
        });

        const cellAssessment: CellAssessment =
          !item.contextOnly && item.itemKind === 'demand'
            ? useLegacyV24Ranking
              ? hold
                ? { exclusionReason: hold }
                : getLineGroupCodes(primary).length > 0
                  ? { exclusionReason: '多工位合报，不可拆价排名' }
                  : primaryFmt.status === 'priced_single'
                    ? assessCell(item, col, meta, matchedLines, wholeLevel, primary, primaryFmt.status)
                    : {}
              : matchedLines.some((ln) => ln.responseType === 'offered' || ln.responseType === 'tech_only') || Boolean(hold)
                ? assessCell(item, col, meta, matchedLines, wholeLevel, primary, primaryFmt.status)
                : {}
            : {};

        cellsByVersionId[col.proposalVersionId] = {
          inScopeAtQuoteTime,
          inCurrentScope,
          isAppended,
          requirementChangedSinceScope,
          ...cellAssessment,
          status: primaryFmt.status,
          matchingLineIds,
          lines: cellLines,
          worstDeviationLevel: pickWorstDeviation(matchedLines, wholeLevel),
          displayText: primaryFmt.displayText,
          secondaryDisplayTexts: secondaryDisplayTexts.length > 0 ? secondaryDisplayTexts : undefined,
          specText: primary.supplierSpecText,
          unitPriceDecimal: primaryGroupTotal != null ? null : primary.unitPriceDecimal,
          lineTotalMinor:
            primaryGroupTotal ?? tryParseMinorBigInt(primary.supplierLineTotalMinor)?.toString() ?? null,
        };
      }

      // A bare machine and a machine with a motor/accessory included have different price bases.
      // Compare the actual included items; if >=2 comparable offers exist and any carries vendor-added
      // mandatory accessories (not normalized to our equipment list), do not auto-rank as equal scope.
      const includedScopes = new Set<string>();
      let comparableCount = 0;
      let hasAnyExtraAccessory = false;
      for (const col of input.columns) {
        const cell = cellsByVersionId[col.proposalVersionId];
        if (cell.comparableMinor === undefined) continue;
        comparableCount += 1;
        const colGraph = graphByVersionId.get(col.proposalVersionId)!;
        const primaryHost = colGraph.byId.get(cell.matchingLineIds[0]);
        const includedScopeTokens = primaryHost
          ? (colGraph.descendantsByHostId.get(primaryHost.id) ?? []).flatMap((line) =>
              line.itemLinks
                .filter((link) => link.coverageRole !== 'info_reference')
                .map((link) => {
                  const roleKey =
                    link.coverageRole === 'supply_primary' || link.coverageRole === 'supply_included'
                      ? 'supply'
                      : link.coverageRole;
                  const single =
                    line.itemLinks.filter((lk) => lk.coverageRole !== 'info_reference').length === 1;
                  const qtyVal = parseQuantityScaledBigInt(
                    link.offeredQtyNum ?? (single ? line.quantityNum : null),
                  );
                  const unitVal = resolveEffectiveOfferedUnit(line, link);
                  return `${link.projectItemId}:${roleKey}:${qtyVal !== null ? qtyVal.toString() : '?'}:${unitVal}`;
                }),
            )
          : [];
        // 保留口径签名重复次数（不使用 Set 去重），避免同一设备被重复覆盖被误判为与单次覆盖口径相同
        includedScopes.add(JSON.stringify(includedScopeTokens.sort()));
        if (
          primaryHost &&
          (colGraph.mandatoryFeesByHostId.get(primaryHost.id) ?? []).some(
            (line) => getLineContractMeta(line).partKind === 'accessory',
          )
        ) {
          hasAnyExtraAccessory = true;
        }
      }
      if (includedScopes.size > 1 || (comparableCount >= 2 && hasAnyExtraAccessory)) {
        const scopeMismatchReason =
          includedScopes.size > 1 ? '主机含配套范围不同' : '含额外厂家配套，口径不同';
        if (useLegacyV24Ranking) {
          for (const cell of Object.values(cellsByVersionId)) {
            if (cell.comparableMinor === undefined) continue;
            delete cell.comparableMinor;
            cell.exclusionReason = scopeMismatchReason;
          }
        } else {
          // v2.5：口径差异不再踢出排名，全部保留名次并以醒目黄牌提示供货/配套边界差异
          const flag: ComparisonRiskFlag =
            includedScopes.size > 1
              ? { code: 'SCOPE_MISMATCH', severity: 'yellow', label: '主机含配套范围不同' }
              : { code: 'EXTRA_ACCESSORY', severity: 'yellow', label: '含额外厂家配套' };
          for (const cell of Object.values(cellsByVersionId)) {
            if (cell.comparableMinor === undefined) continue;
            const existing = cell.riskFlags ?? [];
            if (!existing.some((f) => f.code === flag.code)) {
              cell.riskFlags = [...existing, flag];
            }
          }
        }
      }

      // v2.5 统一比较币种折算：对本行所有可比报价一律折算为 comparisonCurrency / input.minorUnit 并写回 rankAmountMinor；
      // 即使全行同为外币（如均报 USD、比较币种 CNY）或缺汇率，也必须显式校验折算汇率，缺汇率仅退出该厂排名
      const v25ConvertedByVerId = new Map<string, bigint>();
      if (!item.contextOnly && item.itemKind === 'demand' && !useLegacyV24Ranking) {
        for (const col of input.columns) {
          const cell = cellsByVersionId[col.proposalVersionId];
          if (!cell || cell.comparableMinor === undefined) continue;
          const rawMinor = tryParseMinorBigInt(cell.comparableMinor);
          if (rawMinor === null) continue;
          if (col.currency === input.comparisonCurrency) {
            const scaled =
              col.minorUnit === input.minorUnit
                ? rawMinor
                : scaleMinorBigInt(rawMinor, col.minorUnit, input.minorUnit);
            cell.rankAmountMinor = scaled.toString();
            v25ConvertedByVerId.set(col.proposalVersionId, scaled);
          } else {
            const rateEntry = findExchangeRate(
              col.currency,
              input.comparisonCurrency,
              input.exchangeRates,
            );
            if (!rateEntry) {
              const fxReason = `缺少 ${col.currency} → ${input.comparisonCurrency} 汇率`;
              // P1-C: 保留原币单台可比金额 comparableMinor，仅清除统一币种排名金额 rankAmountMinor 并退出排名
              delete cell.rankAmountMinor;
              delete cell.rank;
              cell.priceExclusionReason = fxReason;
              cell.exclusionReason = fxReason;
              const fxMsg = frozenCtx
                ? `缺少 ${col.currency} → ${input.comparisonCurrency} 冻结汇率，该外币报价未参与统一币种排名（其余可折算厂家照常排名）`
                : `缺少 ${col.currency} → ${input.comparisonCurrency} 汇率，该外币报价未参与统一币种排名（原币照常展示，其余厂家照常排名）`;
              if (!warnings.some((w) => w.code === 'MISSING_EXCHANGE_RATE' && w.message === fxMsg)) {
                warnings.push({
                  code: 'MISSING_EXCHANGE_RATE',
                  severity: 'warning',
                  proposalVersionId: col.proposalVersionId,
                  message: fxMsg,
                });
              }
            } else {
              const converted = convertMinorWithRate(
                rawMinor,
                col.minorUnit,
                rateEntry.rate,
                input.minorUnit,
              );
              cell.rankAmountMinor = converted.toString();
              v25ConvertedByVerId.set(col.proposalVersionId, converted);
            }
          }
        }
      }

      let lowestVersionIds: string[] | undefined;
      if (!item.contextOnly && item.itemKind === 'demand' && input.columns.length >= 2) {
        if (!useLegacyV24Ranking) {
          const comparableScaled: Array<{ verId: string; supplierId: string; scaled: bigint }> = [];
          let hasMissingSupplierIdentity = false;
          for (const col of input.columns) {
            const scaled = v25ConvertedByVerId.get(col.proposalVersionId);
            if (scaled === undefined) continue;
            const sid = col.supplierId?.trim() ?? '';
            if (!sid) hasMissingSupplierIdentity = true;
            comparableScaled.push({ verId: col.proposalVersionId, supplierId: sid, scaled });
          }
          const distinctComparableSuppliers: number = hasMissingSupplierIdentity
            ? 0
            : new Set(comparableScaled.map((c) => c.supplierId)).size;
          if (comparableScaled.length >= 2 && distinctComparableSuppliers >= 2) {
            const sorted = [...comparableScaled].sort((a, b) =>
              a.scaled < b.scaled ? -1 : a.scaled > b.scaled ? 1 : 0,
            );
            const minVal: bigint = sorted[0].scaled;
            lowestVersionIds = sorted
              .filter((c) => c.scaled === minVal)
              .map((c) => c.verId);
            let prevScaled: bigint | null = null;
            let currentRank = 0;
            for (let idx = 0; idx < sorted.length; idx += 1) {
              if (prevScaled === null || sorted[idx].scaled !== prevScaled) {
                currentRank = idx + 1;
                prevScaled = sorted[idx].scaled;
              }
              const rankedCell = cellsByVersionId[sorted[idx].verId];
              if (rankedCell) rankedCell.rank = currentRank;
            }
          }
        } else {
          const comparableRaw: Array<{
            verId: string;
            supplierId: string;
            currency: string;
            minorUnit: number;
            rawMinor: bigint;
          }> = [];
          let hasMissingSupplierIdentity = false;
          for (const col of input.columns) {
            const cell = cellsByVersionId[col.proposalVersionId];
            if (cell?.comparableMinor !== undefined) {
              const rawMinor = tryParseMinorBigInt(cell.comparableMinor);
              if (rawMinor !== null) {
                const sid = col.supplierId?.trim() ?? '';
                if (!sid) {
                  hasMissingSupplierIdentity = true;
                }
                comparableRaw.push({
                  verId: col.proposalVersionId,
                  supplierId: sid,
                  currency: col.currency,
                  minorUnit: col.minorUnit,
                  rawMinor,
                });
              }
            }
          }
          const distinctComparableSuppliers: number = hasMissingSupplierIdentity
            ? 0
            : new Set(comparableRaw.map((c) => c.supplierId)).size;
          if (comparableRaw.length >= 2 && distinctComparableSuppliers >= 2) {
            const curSet: Set<string> = new Set(comparableRaw.map((c) => c.currency));
            const comparableScaled: Array<{ verId: string; supplierId: string; scaled: bigint }> = [];
            let canCompareRow: boolean = true;

            if (curSet.size === 1) {
              const maxUnit: number = comparableRaw.reduce(
                (m: number, c) => Math.max(m, c.minorUnit),
                input.minorUnit,
              );
              for (const c of comparableRaw) {
                comparableScaled.push({
                  verId: c.verId,
                  supplierId: c.supplierId,
                  scaled: scaleMinorBigInt(c.rawMinor, c.minorUnit, maxUnit),
                });
              }
            } else {
              for (const c of comparableRaw) {
                const rateEntry = findExchangeRate(
                  c.currency,
                  input.comparisonCurrency,
                  input.exchangeRates,
                );
                if (!rateEntry) {
                  canCompareRow = false;
                  if (frozenCtx) {
                    const fxMsg = `缺少 ${c.currency} → ${input.comparisonCurrency} 冻结汇率，已取消跨币种行最低价标识，请核对汇率或前往实时比价`;
                    if (!warnings.some((w) => w.code === 'MISSING_EXCHANGE_RATE' && w.message === fxMsg)) {
                      warnings.push({
                        code: 'MISSING_EXCHANGE_RATE',
                        severity: 'warning',
                        message: fxMsg,
                      });
                    }
                  }
                  break;
                }
                comparableScaled.push({
                  verId: c.verId,
                  supplierId: c.supplierId,
                  scaled:
                    c.currency === input.comparisonCurrency && c.minorUnit === input.minorUnit
                      ? c.rawMinor
                      : convertMinorWithRate(
                          c.rawMinor,
                          c.minorUnit,
                          rateEntry.rate,
                          input.minorUnit,
                        ),
                });
              }
            }

            if (canCompareRow && comparableScaled.length >= 2) {
              const sorted = [...comparableScaled].sort((a, b) =>
                a.scaled < b.scaled ? -1 : a.scaled > b.scaled ? 1 : 0,
              );
              const minVal: bigint = sorted[0].scaled;
              lowestVersionIds = sorted
                .filter((c) => c.scaled === minVal)
                .map((c) => c.verId);
            }
          }
        }
      }

      return {
        ...item,
        packageName: item.packageName ?? null,
        ...(item.requiredChildIds?.length ? { requiredChildIds: item.requiredChildIds } : {}),
        lowestVersionIds,
        cellsByVersionId,
      };
    },
  );

  // 收集冻结快照无损重演所需的轻量上下文（仅当存在筛选范围外被引用需求、修订变化或失效版本时才写入，避免冗余体积）
  const referencedOutsideIds = new Set<string>();
  for (const col of input.columns) {
    for (const ln of col.lines) {
      for (const lk of ln.itemLinks) {
        if (!targetItemMap.has(lk.projectItemId) && referenceItemMap.has(lk.projectItemId)) {
          referencedOutsideIds.add(lk.projectItemId);
        }
      }
    }
  }
  const referenceItems: ComparisonReferenceItemSnapshot[] = [];
  for (const refId of referencedOutsideIds) {
    const ref = referenceItemMap.get(refId);
    if (!ref) continue;
    referenceItems.push({
      projectItemId: ref.projectItemId,
      itemCode: ref.itemCode,
      itemKind: ref.itemKind,
      ...(ref.itemRole ? { itemRole: ref.itemRole } : {}),
      ...(ref.assemblyGroup ? { assemblyGroup: ref.assemblyGroup } : {}),
      name: ref.name,
      quantityRaw: ref.quantityRaw,
      quantityNum: ref.quantityNum,
      unit: ref.unit,
      currentRevisionId: ref.currentRevisionId,
      currentRevisionNo: ref.currentRevisionNo,
      ...(ref.inactive ? { inactive: true } : {}),
    });
  }
  const referenceRevisionChangedByVer: Record<string, string[]> = {};
  const inactiveVersionIds: string[] = [];
  const quotedInquiryQuantitiesByVer: Record<string, Record<string, string | null>> = {};
  for (const col of input.columns) {
    const meta = input.columnMetaByVersionId[col.proposalVersionId];
    if (meta?.inactive) inactiveVersionIds.push(col.proposalVersionId);
    if (meta?.quotedInquiryQuantities) {
      const nonEmptyQtyEntries: Record<string, string | null> = {};
      for (const [itemId, qtyVal] of Object.entries(meta.quotedInquiryQuantities)) {
        if (typeof qtyVal === 'string' && qtyVal.trim().length > 0) {
          nonEmptyQtyEntries[itemId] = qtyVal;
        }
      }
      if (Object.keys(nonEmptyQtyEntries).length > 0) {
        quotedInquiryQuantitiesByVer[col.proposalVersionId] = nonEmptyQtyEntries;
      }
    }
    if (meta && referenceItems.length > 0) {
      const changedIds: string[] = [];
      for (const ref of referenceItems) {
        if (itemChangeLabel(meta, ref.projectItemId, ref.currentRevisionId)) {
          changedIds.push(ref.projectItemId);
        }
      }
      if (changedIds.length > 0) {
        referenceRevisionChangedByVer[col.proposalVersionId] = changedIds;
      }
    }
  }
  const replayEnvelope = {
    ...(input.fullProject ? { fullProject: true } : {}),
    ...(referenceItems.length > 0 ? { referenceItems } : {}),
    ...(Object.keys(referenceRevisionChangedByVer).length > 0 ? { referenceRevisionChangedByVer } : {}),
    ...(inactiveVersionIds.length > 0 ? { inactiveVersionIds } : {}),
    ...(Object.keys(quotedInquiryQuantitiesByVer).length > 0 ? { quotedInquiryQuantitiesByVer } : {}),
  };

  // 2) Evaluate selected procurement combination (pure display mode skips combination errors!)
  const uniqueSelectedLineIds: string[] = [];
  const selectedIdSet: Set<string> = new Set<string>();
  const selectedInputByLineId: Map<string, ComparisonSelectionInput> = new Map();
  let hasDuplicateSelectedLine = false;
  for (const sel of input.selectedLines) {
    if (!lineIndex.has(sel.quoteLineId)) continue;
    if (!selectedIdSet.has(sel.quoteLineId)) {
      selectedIdSet.add(sel.quoteLineId);
      uniqueSelectedLineIds.push(sel.quoteLineId);
      selectedInputByLineId.set(sel.quoteLineId, sel);
    } else {
      hasDuplicateSelectedLine = true;
      // 严禁靠“整行在前、拆量在后”的重复提交顺序绕过禁止拆量校验
      const prevSel = selectedInputByLineId.get(sel.quoteLineId);
      const prevQty = prevSel?.selectedQtyNum?.trim() ?? '';
      const nextQty = sel.selectedQtyNum?.trim() ?? '';
      if (!prevQty && nextQty) {
        selectedInputByLineId.set(sel.quoteLineId, sel);
      }
    }
  }

  const codeByTargetItemId: Map<string, string> = new Map(
    input.targetItems.map((row) => [row.projectItemId, row.itemCode]),
  );
  const isLineInComparisonScope = (line: QuoteLineDto, column: ComparisonColumnView): boolean => {
    if (extraRowLineIds.has(line.id)) return true;
    const scope = resolveQuoteLineScope(
      line,
      column.lines,
      demandItemSet,
      demandCodeSet,
      codeByTargetItemId,
      graphByVersionId.get(column.proposalVersionId),
    );
    return scope.hitsScope;
  };

  // Selecting a machine in LIVE mode auto-includes its bound/unit mandatory fees that have NO visible checkbox
  // of their own in the current matrix or extraRows (preventing dead-end checkboxes).
  // In frozen snapshot replay mode, NEVER silently expand the saved selectedLineIds so legacy snapshots that
  // omitted a mandatory fee are accurately invalidated with MISSING_MANDATORY_FEE.
  if (!frozenCtx) {
    for (const id of [...uniqueSelectedLineIds]) {
      const entry = lineIndex.get(id);
      if (!entry || !isLineInComparisonScope(entry.line, entry.column)) continue;
      const colGraph = graphByVersionId.get(entry.column.proposalVersionId)!;
      const unitFees = colGraph.mandatoryFeesByHostId.get(id) ?? [];
      if (unitFees.length === 0) continue;
      const unitMemberIds = new Set<string>([
        id,
        ...(colGraph.descendantsByHostId.get(id) ?? []).map((d) => d.id),
      ]);
      for (const fee of unitFees) {
        const explicitHostId = colGraph.resolveExplicitFeeHost(fee)?.id;
        const boundToUnit =
          (Boolean(fee.requiredWithQuoteLineId) && unitMemberIds.has(fee.requiredWithQuoteLineId!)) ||
          (Boolean(explicitHostId) && unitMemberIds.has(explicitHostId!));
        // 属于本主机承价单元的必配费（显式绑定、父行绑定或单设备关联绑定），只要在当前矩阵与附加明细中均无独立可勾选入口，
        // 勾选主机时自动带入，杜绝“组价已含 6k 却无处可勾”的死锁
        const hasVisibleOwnCheckbox =
          fee.itemLinks.some((lk) => demandItemSet.has(lk.projectItemId)) ||
          extraRowLineIds.has(fee.id);
        const eligibleHiddenUnitFee = boundToUnit || fee.itemLinks.length === 1;
        if (
          !hasVisibleOwnCheckbox &&
          getLineGroupCodes(fee).length === 0 &&
          eligibleHiddenUnitFee &&
          !selectedIdSet.has(fee.id)
        ) {
          selectedIdSet.add(fee.id);
          uniqueSelectedLineIds.push(fee.id);
        }
      }
    }
  }
  // 纯展示模式（用户未勾选任何组合行）：不误报 MISSING_ITEM 红字！
  // 若为冻结快照重演且原快照已明确处于 invalid 状态（如所有选中行失效导致 selectedLineIds=[]），保留原 invalid 状态与审计证据，绝不退化为 not_evaluated 吞掉告警
  if (input.selectedLines.length === 0) {
    if (frozenCtx?.originalCombination?.status === 'invalid') {
      const mergedWarnings: ComparisonWarningItem[] = [...warnings];
      for (const origW of frozenCtx.originalCombination.warnings ?? []) {
        if (!mergedWarnings.some((w) => w.code === origW.code && w.message === origW.message)) {
          mergedWarnings.push(origW);
        }
      }
      return {
        calcRuleVersion: effectiveCalcRuleVersion,
        scopeMode: input.scopeMode,
        ...replayEnvelope,
        evaluatedAt: input.evaluatedAtOverride ?? new Date().toISOString(),
        targetItems: matrixRows,
        extraRows,
        columns: input.columns,
        combination: {
          ...frozenCtx.originalCombination,
          status: 'invalid',
          isCombinationValid: false,
          selectedLineIds: [],
          warnings: mergedWarnings,
        },
      };
    }
    return {
      calcRuleVersion: effectiveCalcRuleVersion,
      scopeMode: input.scopeMode,
      ...replayEnvelope,
      evaluatedAt: input.evaluatedAtOverride ?? new Date().toISOString(),
      targetItems: matrixRows,
      extraRows,
      columns: input.columns,
      combination: {
        status: 'not_evaluated',
        isCombinationValid: false,
        comparisonCurrency: input.comparisonCurrency,
        minorUnit: input.minorUnit,
        convertedTotalMinor: null,
        totalsByCurrency: [],
        selectedLineIds: [],
        coveredDemandItemIds: [],
        missingDemandItemIds: [],
        duplicateDemandItemIds: [],
        hasUnknownCostTerms: false,
        warnings,
      },
    };
  }

  let hasBlockingError = input.selectedLines.some((sel) => !lineIndex.has(sel.quoteLineId));
  if (hasBlockingError) warnings.push({ code: 'COMMERCIAL_CONDITION_UNMET', severity: 'error',
    message: '存在失效的报价行，请重新选择' });
  if (hasDuplicateSelectedLine) {
    hasBlockingError = true;
    warnings.push({
      code: 'COMMERCIAL_CONDITION_UNMET',
      severity: 'error',
      message: '存在重复提交的报价行，请勿重复勾选同一报价行',
    });
  }
  let hasUnknownCostTerms: boolean = false;

  // Rule A: Within one invitation, default to ONE proposal & ONE version in a combination
  const versionByInvitation: Map<string, { proposalId: string; versionId: string; supplierName: string }> =
    new Map();
  const selectedByVersionId: Map<string, Set<string>> = new Map();

  for (const lineId of uniqueSelectedLineIds) {
    const entry = lineIndex.get(lineId);
    if (!entry) continue;
    const { column } = entry;
    const prev = versionByInvitation.get(column.invitationId);
    if (prev && (prev.proposalId !== column.proposalId || prev.versionId !== column.proposalVersionId)) {
      hasBlockingError = true;
      warnings.push({
        code: 'MIXED_PROPOSAL_OR_VERSION',
        severity: 'error',
        quoteLineIds: [lineId],
        message: `${column.supplierName} 同一邀请下混选了不同方案或不同版本，无法构成供应商承诺的组合`,
      });
    } else if (!prev) {
      versionByInvitation.set(column.invitationId, {
        proposalId: column.proposalId,
        versionId: column.proposalVersionId,
        supplierName: column.supplierName,
      });
    }
    if (isLineInComparisonScope(entry.line, column)) {
      const verSet: Set<string> = selectedByVersionId.get(column.proposalVersionId) ?? new Set<string>();
      verSet.add(lineId);
      selectedByVersionId.set(column.proposalVersionId, verSet);
    }
  }

  // Rule B0: Evaluate commercial conditions & buyer-split integrity once per selected version
  // Strictly unified with assessCell, Awards.tsx, and 0031_procurement_integrity.sql!
  const skippedDiscountLineIds: Set<string> = new Set();
  for (const [verId, chosenInVer] of selectedByVersionId.entries()) {
    const entry = columnByVersionId.get(verId);
    if (!entry || chosenInVer.size === 0) continue;
    const { column, meta } = entry;
    const condIssues = evaluateCommercialConditionRules(
      meta.commercialConditions,
      chosenInVer,
      column,
      graphByVersionId.get(verId),
    );
    for (const issue of condIssues) {
      if (issue.blocksCombination) hasBlockingError = true;
      if (issue.skipsDiscountLineId) skippedDiscountLineIds.add(issue.skipsDiscountLineId);
      warnings.push({
        code: issue.code,
        severity: issue.severity,
        proposalVersionId: verId,
        quoteLineIds: issue.quoteLineIds,
        message: issue.message,
      });
    }
    const partialSplitIds = findPartialBuyerSplitLineIds(chosenInVer, column);
    if (partialSplitIds.length > 0) {
      hasBlockingError = true;
      warnings.push({
        code: 'COMMERCIAL_CONDITION_UNMET',
        severity: 'error',
        proposalVersionId: verId,
        quoteLineIds: partialSplitIds,
        message: `${column.supplierName} 的我方拆分报价行须按原报整行采用，不可单独采购其中部分设备`,
      });
    }
    // 未能归属有效供货主机的必配费用属于结构错误（正式锁定亦拒绝），无论是否手动勾选均阻断组合成立
    for (const unresolvedFee of getUnresolvedMandatoryFees(column.lines, graphByVersionId.get(verId))) {
      hasBlockingError = true;
      warnings.push({
        code: 'MISSING_MANDATORY_FEE',
        severity: 'error',
        proposalVersionId: verId,
        quoteLineIds: [unresolvedFee.id],
        message: `${column.supplierName} 存在未能归属有效供货主机的必配费用「${unresolvedFee.supplierItemName}」，须先修正归属主机后方可成立`,
      });
    }
  }

  // Rule B: Track demand coverage (strictly scoped to demandItemSet) AND whole-combination supply coverage
  // (decoupled from filter scope so cross-carrier-unit duplicate purchasing of filtered-out items can NEVER sneak through!)
  const coverageCountByItem: Map<string, string[]> = new Map();
  const allSelectedCoveredByItem: Map<string, string[]> = new Map();
  const currencyBuckets: Map<string, { minorUnit: number; totalMinor: bigint; lineCount: number }> =
    new Map();

  for (const lineId of uniqueSelectedLineIds) {
    const entry = lineIndex.get(lineId);
    if (!entry) continue;
    const { line, column, meta } = entry;

    const colGraph = graphByVersionId.get(column.proposalVersionId)!;
    const lineScope = resolveQuoteLineScope(
      line,
      column.lines,
      demandItemSet,
      demandCodeSet,
      codeByTargetItemId,
      colGraph,
    );
    if (!extraRowLineIds.has(line.id) && !lineScope.hitsScope) {
      hasBlockingError = true;
      warnings.push({
        code: 'OUT_OF_SCOPE_SELECTION',
        severity: 'error',
        quoteLineIds: [lineId],
        message: `${column.supplierName}「${line.supplierItemName}」不在当前比价范围内，未计入本次组合金额`,
      });
      continue;
    }
    if (
      line.pricingRole !== 'bundle_total' &&
      getLineGroupCodes(line).length === 0 &&
      lineScope.spansScope
    ) {
      warnings.push({
        code: 'UNBREAKABLE_BUNDLE_OUT_OF_SCOPE',
        severity: 'warning',
        quoteLineIds: [lineId],
        message: `${column.supplierName}「${line.supplierItemName}」同时覆盖或关联当前比价范围外的设备，已按原行金额列示并请核对范围`,
      });
    }

    const versionIssue = invalidVersion(column, meta, {
      enforceCurrentResponse: !useLegacyV24Ranking,
    });
    const parsedLineMinor: bigint | null = tryParseMinorBigInt(line.supplierLineTotalMinor);
    const invalidCharge =
      line.pricingRole === 'single_item' || line.pricingRole === 'bundle_total'
        ? parsedLineMinor === null || parsedLineMinor <= 0n
        : line.pricingRole === 'separate_fee'
          ? parsedLineMinor === null || parsedLineMinor < 0n
          : line.pricingRole === 'discount'
            ? parsedLineMinor === null
            : false;
    const explicitFeeHost =
      line.pricingRole === 'separate_fee' ? colGraph.resolveExplicitFeeHost(line) : undefined;
    const missingHost =
      Boolean(line.requiredWithQuoteLineId || explicitFeeHost) &&
      !(line.requiredWithQuoteLineId && selectedIdSet.has(line.requiredWithQuoteLineId)) &&
      !(explicitFeeHost && selectedIdSet.has(explicitFeeHost.id));
    if (missingHost || versionIssue || invalidCharge || hasDeviation(line) || line.hasLineCalcDiff ||
        (line.pricingRole !== 'free_of_charge' && parsedLineMinor === null)) {
      hasBlockingError = true;
      warnings.push({ code: 'COMMERCIAL_CONDITION_UNMET', severity: 'error', quoteLineIds: [lineId],
        message: column.supplierName + ' · ' + (versionIssue ?? '偏离、待澄清或合价未核实') });
    }

    // Reject partial-quantity selection parameter until split-quantity pricing is explicitly supported
    const selInput = selectedInputByLineId.get(lineId);
    if (selInput?.selectedQtyNum !== undefined && selInput.selectedQtyNum !== null && selInput.selectedQtyNum.trim() !== '') {
      hasBlockingError = true;
      warnings.push({
        code: 'PARTIAL_OR_QTY_MISMATCH',
        severity: 'error',
        quoteLineIds: [lineId],
        message: `行「${line.supplierItemName}」暂不支持拆分部分数量成交，请按整行核对`,
      });
    }

    if (
      line.responseType !== 'offered' ||
      line.pricingRole === 'info_breakdown' ||
      line.pricingRole === 'included_in_line'
    ) {
      hasBlockingError = true;
      warnings.push({
        code: 'COMMERCIAL_CONDITION_UNMET',
        severity: 'error',
        quoteLineIds: [lineId],
        message: `行「${line.supplierItemName}」不能单独作为有效成交承价行（${line.responseType}/${line.pricingRole}）`,
      });
      continue;
    }

    if (
      column.taxMode === 'unknown' ||
      !meta.commercialTerms.freight ||
      !meta.commercialTerms.installation
    ) {
      hasUnknownCostTerms = true;
    }

    for (const lk of line.itemLinks) {
      const tItem = targetItemMap.get(lk.projectItemId);
      if (tItem && itemChangeLabel(meta, lk.projectItemId, tItem.currentRevisionId)) {
        warnings.push({
          code: 'REQUIREMENT_CHANGED',
          severity: 'warning',
          projectItemIds: [lk.projectItemId],
          quoteLineIds: [lineId],
          message: `条目 ${tItem.itemCode}（${tItem.name}）的需求参数已修订，所选 ${column.supplierName} 报价适用性待核对`,
        });
      }
    }

    const lineGroupCodes: string[] = getLineGroupCodes(line);
    const lineGroupItemIds: string[] = getLineGroupItemIds(line);
    const wholeLevel: DeviationLevel | null =
      wholeLevelByVer.get(column.proposalVersionId) ?? null;

    if (lineGroupCodes.length > 0 || lineGroupItemIds.length > 0) {
      const outsideCodes: string[] =
        lineGroupItemIds.length > 0
          ? lineGroupItemIds
              .filter((gid) => !demandItemSet.has(gid))
              .map((gid) => referenceItemMap.get(gid)?.itemCode ?? gid)
          : lineGroupCodes.filter((code: string) => !demandCodeSet.has(code));
      if (outsideCodes.length > 0) {
        hasBlockingError = true;
        warnings.push({
          code: 'UNBREAKABLE_BUNDLE_OUT_OF_SCOPE',
          severity: 'error',
          quoteLineIds: [lineId],
          message: `${column.supplierName} 合报「${line.supplierItemName}」涵盖当前范围外的 ${outsideCodes.length} 项工位（${outsideCodes.join('、')}），不可擅自拆分金额`,
        });
      }
      if (line.itemLinks.length === 0) {
        hasBlockingError = true;
        warnings.push({
          code: 'PARTIAL_OR_QTY_MISMATCH',
          severity: 'error',
          quoteLineIds: [lineId],
          message: `${column.supplierName} 合报「${line.supplierItemName}」指向多工位（${lineGroupCodes.join('、')}），未经拆分确认不可按单台拆采`,
        });
      }
    }

    if (line.pricingRole === 'bundle_total') {
      const coveredDemandIds: string[] = line.itemLinks
        .filter((lk) => lk.coverageRole === 'supply_primary' || lk.coverageRole === 'supply_included')
        .map((lk) => lk.projectItemId);
      const outsideIds: string[] = coveredDemandIds.filter((id: string) => !demandItemSet.has(id));
      if (outsideIds.length > 0 && line.bundleBreakable !== 'yes') {
        warnings.push({
          code: 'UNBREAKABLE_BUNDLE_OUT_OF_SCOPE',
          severity: 'warning',
          projectItemIds: outsideIds,
          quoteLineIds: [lineId],
          message: `${column.supplierName} 整套价「${line.supplierItemName}」覆盖了当前比价范围外的 ${outsideIds.length} 项需求且不可拆购，不能擅自扣减金额`,
        });
      }
      if (parsedLineMinor === null) {
        hasBlockingError = true;
        warnings.push({
          code: 'BREAKABLE_WITHOUT_UNIT_PRICE',
          severity: 'error',
          quoteLineIds: [lineId],
          message: `${column.supplierName}「${line.supplierItemName}」未提供明确总价，待澄清`,
        });
      }
    } else if (
      (line.pricingRole === 'single_item' || line.pricingRole === 'separate_fee') &&
      parsedLineMinor === null
    ) {
      hasBlockingError = true;
      warnings.push({
        code: 'BREAKABLE_WITHOUT_UNIT_PRICE',
        severity: 'error',
        quoteLineIds: [lineId],
        message: `${column.supplierName}「${line.supplierItemName}」未报价格（空价绝不按 0 计算）`,
      });
    }

    const skipDiscountAmount: boolean = skippedDiscountLineIds.has(line.id);

    // Record demand coverage + offered quantity accumulation (using full referenceItemMap for requirement accuracy)
    const recordItemCoverage = (source: QuoteLineDto, link: QuoteLineDto['itemLinks'][number]): void => {
      const id = link.projectItemId;
      const list = coverageCountByItem.get(id) ?? [];
      if (!list.includes(source.id)) list.push(source.id);
      coverageCountByItem.set(id, list);
      const item = referenceItemMap.get(id);
      const issue = item ? coverageProblem(item, source, link, meta, wholeLevel) : '未找到设备';
      if (issue) {
        hasBlockingError = true;
        warnings.push({ code: 'PARTIAL_OR_QTY_MISMATCH', severity: 'error', projectItemIds: [id],
          quoteLineIds: [source.id], message: (item?.itemCode ?? id) + ' · ' + issue });
      }
    };

    // 整套已选组合的实际供货覆盖追踪（跨承价单元生效，独立于筛选分母 demandItemSet）
    const trackGlobalSupplyCoverage = (itemId: string, sourceLineId: string): void => {
      const list = allSelectedCoveredByItem.get(itemId) ?? [];
      list.push(sourceLineId);
      allSelectedCoveredByItem.set(itemId, list);
    };

    if (isSupplyCoverageRole(line.pricingRole)) {
      if (isMultiSupplySingleItemLine(line)) {
        hasBlockingError = true;
        warnings.push({
          code: 'COMMERCIAL_CONDITION_UNMET',
          severity: 'error',
          proposalVersionId: column.proposalVersionId,
          quoteLineIds: [line.id],
          message: `${column.supplierName}「${line.supplierItemName}」角色为单项报价却供货关联多台设备，请改用整套报价（bundle_total）或拆分明细行后再组合/锁定`,
        });
      }
      for (const lk of line.itemLinks) {
        if (lk.coverageRole === 'partial_component') {
          hasBlockingError = true;
          warnings.push({
            code: 'PARTIAL_OR_QTY_MISMATCH',
            severity: 'error',
            projectItemIds: [lk.projectItemId],
            quoteLineIds: [line.id],
            message: `「${line.supplierItemName}」对条目仅作部分构成供货，不能判为完整覆盖`,
          });
          continue;
        }
        if (lk.coverageRole === 'info_reference') continue;
        if (lk.coverageRole === 'supply_primary' || lk.coverageRole === 'supply_included') {
          trackGlobalSupplyCoverage(lk.projectItemId, line.id);
        }
        if (demandItemSet.has(lk.projectItemId)) {
          recordItemCoverage(line, lk);
        } else {
          const refItem = referenceItemMap.get(lk.projectItemId);
          if (refItem && refItem.itemKind === 'demand') {
            const issue = coverageProblem(refItem, line, lk, meta, wholeLevel);
            if (issue) {
              hasBlockingError = true;
              warnings.push({
                code: 'PARTIAL_OR_QTY_MISMATCH',
                severity: 'error',
                projectItemIds: [lk.projectItemId],
                quoteLineIds: [line.id],
                message: `${refItem.itemCode} · ${issue}`,
              });
            }
          } else if (frozenCtx) {
            // 与已含后代对称：主机自身、整套或免费行覆盖范围外设备却缺失冻结需求依据时，同样 fail-closed 阻断组合成立
            hasBlockingError = true;
            warnings.push({
              code: 'PARTIAL_OR_QTY_MISMATCH',
              severity: 'error',
              projectItemIds: [lk.projectItemId],
              quoteLineIds: [line.id],
              message: `${column.supplierName}「${line.supplierItemName}」覆盖的范围外设备缺少冻结需求数量/单位依据，无法核验完整性，请前往实时比价重新核对`,
            });
          }
        }
      }
      if (line.itemLinks.length === 0 && lineGroupCodes.length > 0) {
        for (const code of lineGroupCodes) {
          const item = targetItemByCode.get(code);
          if (!item || !demandItemSet.has(item.projectItemId)) continue;
          const list = coverageCountByItem.get(item.projectItemId) ?? [];
          if (!list.includes(line.id)) list.push(line.id);
          coverageCountByItem.set(item.projectItemId, list);
        }
      }
    }

    // Mandatory cost dependency check: ANY supply host (single_item / bundle_total / free_of_charge) MUST include all mandatory separate_fee lines bound to it OR any of its included_in_line descendants!
    if (isMandatoryFeeHostRole(line.pricingRole)) {
      const chosenInVer: Set<string> =
        selectedByVersionId.get(column.proposalVersionId) ?? new Set<string>();
      for (const peerLine of colGraph.mandatoryFeesByHostId.get(line.id) ?? []) {
        if (!chosenInVer.has(peerLine.id)) {
          hasBlockingError = true;
          warnings.push({
            code: 'MISSING_MANDATORY_FEE',
            severity: 'error',
            quoteLineIds: [line.id, peerLine.id],
            message: `「${peerLine.supplierItemName}」是「${line.supplierItemName}」的配套费用，选用该设备时请同步勾选以免漏算总价`,
          });
        }
      }
    }

    // Inherit coverage & carrier-unit integrity checks from ALL included_in_line descendants pointing (directly or transitively) to this carrier line
    for (const childLine of colGraph.descendantsByHostId.get(line.id) ?? []) {
      let childCoverageChecked = false;
      for (const lk of childLine.itemLinks) {
        if (lk.coverageRole === 'partial_component') {
          hasBlockingError = true;
          warnings.push({
            code: 'PARTIAL_OR_QTY_MISMATCH',
            severity: 'error',
            projectItemIds: [lk.projectItemId],
            quoteLineIds: [line.id, childLine.id],
            message: `「${childLine.supplierItemName}」对条目仅作部分构成供货，不能判为完整覆盖`,
          });
          continue;
        }
        if (lk.coverageRole !== 'supply_primary' && lk.coverageRole !== 'supply_included') {
          continue;
        }
        trackGlobalSupplyCoverage(lk.projectItemId, childLine.id);
        if (demandItemSet.has(lk.projectItemId)) {
          childCoverageChecked = true;
          recordItemCoverage(childLine, lk);
        } else {
          const refItem = referenceItemMap.get(lk.projectItemId);
          if (refItem && refItem.itemKind === 'demand') {
            childCoverageChecked = true;
            const issue = coverageProblem(refItem, childLine, lk, meta, wholeLevel);
            if (issue) {
              hasBlockingError = true;
              warnings.push({
                code: 'PARTIAL_OR_QTY_MISMATCH',
                severity: 'error',
                projectItemIds: [lk.projectItemId],
                quoteLineIds: [line.id, childLine.id],
                message: `${refItem.itemCode}（所含配套）· ${issue}`,
              });
            }
          } else if (frozenCtx) {
            // 历史冻结快照未保存范围外已含子项的需求数量/单位依据，无法核验是否足额供货 -> fail-closed 阻断组合成立
            hasBlockingError = true;
            warnings.push({
              code: 'PARTIAL_OR_QTY_MISMATCH',
              severity: 'error',
              projectItemIds: [lk.projectItemId],
              quoteLineIds: [line.id, childLine.id],
              message: `${column.supplierName} 所含范围外配套「${childLine.supplierItemName}」缺少冻结需求数量/单位依据，无法核验完整性，请前往实时比价重新核对`,
            });
          }
        }
      }
      // 即使已含后代未关联任何可查参考项，只要其自身存在偏差/待澄清也必须阻断组合成立！
      if (hasDeviation(childLine) && !childCoverageChecked) {
        hasBlockingError = true;
        const ownLevel = effectiveLineDisplayDeviation(childLine, wholeLevel);
        const devReason =
          wholeLevel && (ownLevel === 'normal' || ownLevel === 'conforming')
            ? wholeLevel === 'major_deviation'
              ? '整单存在受限事项'
              : '整单待澄清'
            : childLine.deviationLevel === 'pending_clarify'
              ? '待澄清'
              : '已记录偏差';
        warnings.push({
          code: 'PARTIAL_OR_QTY_MISMATCH',
          severity: 'error',
          quoteLineIds: [line.id, childLine.id],
          message: `${column.supplierName} 所含配套「${childLine.supplierItemName}」存在${devReason}，组合不成立`,
        });
      }
    }

    // P0-FIXED Money Summation: align minorUnit before adding BigInt within same currency!
    if (isPricedCarrierRole(line.pricingRole) && !skipDiscountAmount) {
      const minorVal: bigint | null = tryParseMinorBigInt(line.supplierLineTotalMinor);
      if (minorVal !== null) {
        const existing = currencyBuckets.get(column.currency);
        if (!existing) {
          currencyBuckets.set(column.currency, {
            minorUnit: column.minorUnit,
            totalMinor: minorVal,
            lineCount: 1,
          });
        } else {
          const targetUnit: number = Math.max(existing.minorUnit, column.minorUnit);
          const scaledPrev: bigint = scaleMinorBigInt(existing.totalMinor, existing.minorUnit, targetUnit);
          const scaledCur: bigint = scaleMinorBigInt(minorVal, column.minorUnit, targetUnit);
          currencyBuckets.set(column.currency, {
            minorUnit: targetUnit,
            totalMinor: scaledPrev + scaledCur,
            lineCount: existing.lineCount + 1,
          });
        }
      }
    }
  }

  // Rule C: Check missing, duplicate, AND quantity shortfalls on every demand item!
  const coveredDemandItemIds: string[] = [];
  const missingDemandItemIds: string[] = [];
  const duplicateDemandItemIds: string[] = [];

  for (const itemId of demandItemIds) {
    const coveringLines: string[] = coverageCountByItem.get(itemId) ?? [];
    if (coveringLines.length === 0) {
      missingDemandItemIds.push(itemId);
    } else {
      coveredDemandItemIds.push(itemId);
      if (coveringLines.length > 1) {
        duplicateDemandItemIds.push(itemId);
      }

      if ([...(children.get(itemId) ?? [])].some((id) => !targetItemMap.has(id))) {
        hasBlockingError = true;
        warnings.push({ code: 'MISSING_ITEM', severity: 'error', projectItemIds: [itemId],
          message: '必配子项不在本次核对范围，不能确认组合完整' });
      }
    }
  }

  if (missingDemandItemIds.length > 0) {
    hasBlockingError = true;
    const codes: string[] = missingDemandItemIds
      .slice(0, 6)
      .map((id: string) => targetItemMap.get(id)?.itemCode ?? id);
    warnings.push({
      code: 'MISSING_ITEM',
      severity: 'error',
      projectItemIds: missingDemandItemIds,
      message: `当前组合缺少 ${missingDemandItemIds.length} 项采购目标（${codes.join('、')}${missingDemandItemIds.length > 6 ? ' 等' : ''}），不能宣称已形成完整采购总价`,
    });
  }

  if (duplicateDemandItemIds.length > 0) {
    hasBlockingError = true;
    const codes: string[] = duplicateDemandItemIds
      .slice(0, 6)
      .map((id: string) => targetItemMap.get(id)?.itemCode ?? id);
    warnings.push({
      code: 'DUPLICATE_COVERAGE',
      severity: 'error',
      projectItemIds: duplicateDemandItemIds,
      message: `存在 ${duplicateDemandItemIds.length} 项采购目标被重复购买（${codes.join('、')}${duplicateDemandItemIds.length > 6 ? ' 等' : ''}），组合不成立`,
    });
  }

  // 独立于筛选分母检查整个已选组合的跨承价单元/同单元重复覆盖（含被筛掉的已含设备）
  const duplicateDemandSet = new Set<string>(duplicateDemandItemIds);
  for (const [coveredItemId, coveringLineIds] of allSelectedCoveredByItem.entries()) {
    if (coveringLineIds.length <= 1 || duplicateDemandSet.has(coveredItemId)) continue;
    const dupRef = referenceItemMap.get(coveredItemId);
    hasBlockingError = true;
    warnings.push({
      code: 'DUPLICATE_COVERAGE',
      severity: 'error',
      projectItemIds: [coveredItemId],
      quoteLineIds: Array.from(new Set(coveringLineIds)),
      message: `所选方案重复覆盖设备 ${dupRef?.itemCode ?? coveredItemId}（${coveringLineIds.length} 次），请避免重复采购`,
    });
  }

  if (hasUnknownCostTerms) {
    warnings.push({
      code: 'UNKNOWN_COST_TERMS',
      severity: 'warning',
      message: '所选报价存在税率、运费或安装费待明确项，合计金额仅为已知小计',
    });
  }

  // Rule D: Multi-currency conversion
  const totalsByCurrency: CurrencyTotalBucket[] = [];
  let convertedSum: bigint = 0n;
  let allConvertible: boolean = currencyBuckets.size > 0;

  for (const [currency, bucket] of currencyBuckets.entries()) {
    totalsByCurrency.push({
      currency,
      minorUnit: bucket.minorUnit,
      totalMinor: bucket.totalMinor.toString(),
      lineCount: bucket.lineCount,
    });
    const rateEntry: ExchangeRateEntry | null = findExchangeRate(
      currency,
      input.comparisonCurrency,
      input.exchangeRates,
    );
    if (!rateEntry) {
      allConvertible = false;
      warnings.push({
        code: 'MISSING_EXCHANGE_RATE',
        severity: 'warning',
        message: `缺少 ${currency} → ${input.comparisonCurrency} 汇率，已分币种展示而不强行合并`,
      });
    } else if (currency === input.comparisonCurrency && bucket.minorUnit === input.minorUnit) {
      convertedSum += bucket.totalMinor;
    } else {
      convertedSum += convertMinorWithRate(
        bucket.totalMinor,
        bucket.minorUnit,
        rateEntry.rate,
        input.minorUnit,
      );
    }
  }

  // 历史冻结快照回放：
  // 1) 绝不把原本已未成立的组合翻回成立；
  // 2) 无论本轮重演是否已产生其他阻断错误（如 MISSING_ITEM），均去重保留原快照中的错误审计证据（如“存在失效的报价行”等已从 selectedLineIds 剔除的原始告警）
  if (
    frozenCtx?.originalCombination &&
    frozenCtx.originalCombination.status !== 'not_evaluated' &&
    !frozenCtx.originalCombination.isCombinationValid
  ) {
    hasBlockingError = true;
    for (const origW of frozenCtx.originalCombination.warnings ?? []) {
      if (
        origW &&
        origW.severity === 'error' &&
        !warnings.some((w) => w.code === origW.code && w.message === origW.message)
      ) {
        warnings.push(origW);
      }
    }
  }

  const isCombinationValid: boolean =
    uniqueSelectedLineIds.length > 0 && demandItemIds.length > 0 && !hasBlockingError;

  const combination: CombinationEvaluationResult = {
    status: isCombinationValid ? 'valid' : 'invalid',
    isCombinationValid,
    comparisonCurrency: input.comparisonCurrency,
    minorUnit: input.minorUnit,
    convertedTotalMinor: allConvertible ? convertedSum.toString() : null,
    totalsByCurrency,
    selectedLineIds: uniqueSelectedLineIds,
    coveredDemandItemIds,
    missingDemandItemIds,
    duplicateDemandItemIds,
    hasUnknownCostTerms,
    warnings,
  };

  return {
    calcRuleVersion: effectiveCalcRuleVersion,
    scopeMode: input.scopeMode,
    ...replayEnvelope,
    evaluatedAt: input.evaluatedAtOverride ?? new Date().toISOString(),
    targetItems: matrixRows,
    extraRows,
    columns: input.columns,
    combination,
  };
};
