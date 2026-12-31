import {
  isComparisonScopeMode,
  isCoverageRole,
  isDeviationLevel,
  isFeeBindingMode,
  isItemKind,
  isQuotePricingRole,
  isQuoteResponseType,
  type DeviationLevel,
} from './contracts/enums';
import type {
  ComparisonCellDto,
  ComparisonCellLineSummary,
  ComparisonColumnView,
  ComparisonEvaluationResponse,
  ComparisonMatrixRow,
  ExchangeRateEntry,
} from './contracts/evaluation';
import type { QuoteLineDto, SupplierProposalDto } from './contracts/responses';
import {
  computeLegacyV23GroupTotalMinor,
  evaluateComparisonMatrix,
  isKnownCalcRuleVersion,
  isLegacyV23RuleVersion,
  type ColumnScopeMeta,
  type TargetItemEvalInput,
} from './comparison-engine';
import { decimalToMinorBigInt, formatMinorToDecimal, isPositiveDecimal, scaleMinorBigInt, tryParseMinorBigInt } from './money';
import {
  buildVersionLineGraph,
  getLineContractMeta,
  type VersionLineGraph,
} from './quote-graph';

const PURE_SERVICE_FEE_NAME_RE =
  /(运费|运输费|运杂费|保险费|装卸费|吊装费|安装费|调试费|指导费|培训费|差旅费|税费|包装费)$/;

export function isNonSupplyServiceFeeLine(line: QuoteLineDto | undefined): boolean {
  if (!line) return false;
  if (line.pricingRole === 'separate_fee' || line.pricingRole === 'discount') return true;
  if (
    line.itemLinks.length === 0 &&
    ((line.groupItemIds?.length ?? 0) > 0 || (line.groupCodes?.length ?? 0) > 0) &&
    PURE_SERVICE_FEE_NAME_RE.test(line.supplierItemName.trim())
  ) {
    return true;
  }
  return false;
}

// A quote may name the same equipment on multiple lines. Never infer supply from
// an invitation, a fee, an explanatory line or an explicit refusal.
export function offeredItems(
  lines: readonly QuoteLineDto[],
  byCode?: ReadonlyMap<string, string>,
  mode: 'priced' | 'technical' = 'priced',
): Set<string> {
  const ids = new Set<string>();
  for (const line of lines) {
    if (line.responseType !== 'offered') continue;
    if (isNonSupplyServiceFeeLine(line)) continue;
    if (!['single_item', 'bundle_total', 'included_in_line', 'free_of_charge'].includes(line.pricingRole))
      continue;
    // 脱敏后的技术视角按供货关系展示，不能用隐藏的金额判断是否供货。
    if (
      mode === 'priced' &&
      (line.pricingRole === 'single_item' || line.pricingRole === 'bundle_total') &&
      line.supplierLineTotalMinor == null &&
      line.unitPriceDecimal == null
    )
      continue;
    if (line.groupItemIds && line.groupItemIds.length > 0) {
      for (const gid of line.groupItemIds) {
        const cleanId = gid.trim();
        if (cleanId) ids.add(cleanId);
      }
    } else {
      for (const code of line.groupCodes ?? []) {
        const id = byCode?.get(code.trim());
        if (id) ids.add(id);
      }
    }
    for (const link of line.itemLinks) {
      if (link.coverageRole === 'supply_primary' || link.coverageRole === 'supply_included')
        ids.add(link.projectItemId);
    }
  }
  return ids;
}

export function latestScope(
  proposals: readonly SupplierProposalDto[],
  byCode?: ReadonlyMap<string, string>,
) {
  const versions = proposals
    .filter((p) => p.status === 'active' && p.latestVersionId)
    .map((p) => p.versions.find((v) => v.id === p.latestVersionId));
  const versionIds = versions.flatMap((v) => (v ? [v.id] : [])).sort();
  return {
    versionIds,
    incomplete: versionIds.length !== versions.length,
    ids: offeredItems(versions.flatMap((v) => v?.lines ?? []), byCode),
  };
}

// The manufacturer's version owns the price. Display filters and demand links
// never enter this calculation, including when a quoted item was later retired.
export function originalQuote(quote: {
  lines: readonly QuoteLineDto[];
  coverTotalMinor: string | null;
  computedLinesTotalMinor?: string | null;
}) {
  const lines = (quote.lines ?? []).filter(line =>
    line.responseType === 'offered' && line.pricingRole !== 'info_breakdown',
  );
  const priced = lines.filter(line => line.pricingRole !== 'included_in_line');
  const complete = priced.length > 0 && priced.every(line => line.supplierLineTotalMinor != null);
  const cover = quote.coverTotalMinor;
  return {
    count: lines.length,
    amount: cover ?? (complete ? quote.computedLinesTotalMinor ?? null : null),
    label: cover != null ? '原单总价' : complete && quote.computedLinesTotalMinor != null ? '明细合计' : '未列总价',
  };
}

export function quoteRowLabel(quote: { lines: readonly QuoteLineDto[] }) {
  const rows = new Set(quote.lines.map(l => l.sourceRowOrder));
  const count = quote.lines.length;
  if (rows.has(undefined) || !count) return '明细 ' + count + ' 条';
  return '原报 ' + rows.size + ' 行' + (rows.size === count ? '' : ' · 明细 ' + count + ' 条');
}

/** 合并设备名称与厂家规格型号，自动去重（避免原表合列时在比价/报价/导出中把型号重复印两次） */
export function formatOfferTitle(
  name?: string | null,
  spec?: string | null,
  fallback = '',
): string {
  const n = (name ?? '').trim();
  const s = (spec ?? '').trim();
  if (!n && !s) return fallback;
  if (!n) return s;
  if (!s) return n;
  const norm = (v: string) => v.replace(/\s+/g, '').toLowerCase();
  const nn = norm(n);
  const ns = norm(s);
  if (nn === ns || nn.includes(ns)) return n;
  if (ns.includes(nn)) return s;
  return `${n} ${s}`;
}

/** 统计比价列中的独立供应商家数（同厂多方案 / 多轮只计 1 家） */
export function countDistinctSuppliers(
  cols: ReadonlyArray<{ supplierId?: string | null; invitationId?: string | null; proposalVersionId: string }>,
): number {
  return new Set(
    cols.map((c) => c.supplierId?.trim() || c.invitationId?.trim() || c.proposalVersionId),
  ).size;
}

/** 统一表头对比厂家文案（同厂多方案显式标注方案数，避免将 1 家 2 方案误标为 2 家） */
export function formatComparisonSupplierSummary(
  cols: ReadonlyArray<{ supplierId?: string | null; invitationId?: string | null; proposalVersionId: string }>,
): string {
  const supplierCount = countDistinctSuppliers(cols);
  if (cols.length === 0) return '0 家';
  if (supplierCount === cols.length) return `${supplierCount} 家`;
  return `${supplierCount} 家（${cols.length} 个方案）`;
}

/**
 * 判断某厂家列在比价矩阵某设备行上是否具备真实设备商业报价：
 * - 含合法定价（single_item / bundle_total 且原件有合价）、合法免费供货（free_of_charge）、合法已含供货（included_in_line）
 * - 排除明确不供、仅技术回复、未填价（unpriced_pending / 空合价）、仅构成说明（info_breakdown）、仅关联独立费用/优惠，以及仅参考/部分构成
 */
export function hasQuotedOfferForRow(
  row: Pick<ComparisonMatrixRow, 'projectItemId' | 'itemCode' | 'cellsByVersionId'>,
  col: Pick<ComparisonColumnView, 'proposalVersionId' | 'lines'>,
): boolean {
  const cell = row.cellsByVersionId[col.proposalVersionId];
  if (!cell || (cell.lines?.length ?? 0) === 0) return false;
  if (
    cell.status === 'not_offered' ||
    cell.status === 'tech_only' ||
    cell.status === 'not_quoted_in_scope' ||
    cell.status === 'not_invited'
  ) {
    return false;
  }
  const lineById = new Map((col.lines ?? []).map((l) => [l.id, l]));
  const code = row.itemCode.trim();
  return (cell.lines ?? []).some((cl) => {
    if (
      cl.pricingRole !== 'single_item' &&
      cl.pricingRole !== 'bundle_total' &&
      cl.pricingRole !== 'free_of_charge' &&
      cl.pricingRole !== 'included_in_line'
    ) {
      return false;
    }
    const full = lineById.get(cl.quoteLineId);
    if (full) {
      if (full.responseType !== 'offered') return false;
      const hasGroupMatch =
        (full.groupItemIds?.length ?? 0) > 0
          ? full.groupItemIds!.some((gid) => gid.trim() === row.projectItemId)
          : code.length > 0 && (full.groupCodes ?? []).some((g) => g.trim() === code);
      const hasSupplyCoverage =
        hasGroupMatch ||
        full.itemLinks.some(
          (lk) =>
            lk.projectItemId === row.projectItemId &&
            (lk.coverageRole === 'supply_primary' || lk.coverageRole === 'supply_included'),
        );
      if (!hasSupplyCoverage) return false;
      if (full.pricingRole === 'free_of_charge' || full.pricingRole === 'included_in_line') {
        return true;
      }
      const fullMinor = parseMinor(full.supplierLineTotalMinor);
      return fullMinor !== null && fullMinor > 0n;
    }
    if (cell.status === 'unpriced_pending') return false;
    if (cl.pricingRole === 'free_of_charge' || cl.pricingRole === 'included_in_line') {
      return true;
    }
    const fallbackMinor = parseMinor(cl.groupTotalMinor ?? cl.lineTotalMinor);
    return fallbackMinor !== null && fallbackMinor > 0n;
  });
}

/** Explain the row minimum only. This is not a supplier disqualification. */
export function rankingNote(reason?: string, level?: DeviationLevel) {
  if (!reason) return null;
  const sameLevel = (reason === '待澄清' && level === 'pending_clarify') ||
    (reason === '已记录偏差' && (level === 'minor_deviation' || level === 'major_deviation'));
  const why = reason === '已记录偏差'
    ? level === 'major_deviation' ? '重大偏差' : level === 'minor_deviation' ? '一般偏差' : '有偏差'
    : reason === '附带采购条件，不能按单项参评' ? '附带采购条件'
    : reason === '多工位合报，不可拆价排名' ? '多工位合报' : reason;
  return { text: why + ' · 暂不评最低价', sameLevel };
}

/** v2.5 统一单元格风险标签提炼（网页比价表与 Excel 导出共用，避免重复展示与行内偏差徽章重叠） */
export function getVisibleCellRiskFlags(
  cell: Pick<ComparisonCellDto, 'riskFlags'> | undefined,
  lineLevel?: DeviationLevel,
) {
  const flags = cell?.riskFlags ?? [];
  if (!flags.length) return [];
  return flags.filter((f) => {
    if (f.code === 'LINE_MAJOR_DEVIATION' && lineLevel === 'major_deviation') return false;
    if (f.code === 'LINE_MINOR_DEVIATION' && lineLevel === 'minor_deviation') return false;
    if (f.code === 'LINE_PENDING_CLARIFY' && lineLevel === 'pending_clarify') return false;
    return true;
  });
}

export interface ScopedQuoteSummary {
  hold: boolean;
  totalCount: number;
  coveredCount: number;
  pricedCount: number;
  /** 已覆盖但存在数量不足/数量不符风险的项数（>0 时绝不认定整组齐套或整组最低） */
  quantityShortCount: number;
  amountMinor: string | null;
  hostAmountMinor: string | null;
  addonAmountMinor: string | null;
  addonLabel: string;
  hasCrossItemBundle: boolean;
  extraBundledCodes: string[];
  hasUnpriced: boolean;
  hasIncludedFromOutside: boolean;
}

const INT_MINOR_RE = /^[+-]?\d+$/;

function parseMinor(value: string | null | undefined): bigint | null {
  if (!value) return null;
  const trimmed = value.trim();
  return INT_MINOR_RE.test(trimmed) ? BigInt(trimmed) : null;
}

function resolveScopedAddonLabel(hasSplit: boolean, hasAccessory: boolean, hasOther: boolean): string {
  if (hasSplit && hasAccessory) return '分解/配套';
  if (hasAccessory) return '配套';
  if (hasSplit) return '分解';
  if (hasOther) return '必配';
  return '另计';
}

function resolveFeeHostId(
  line: QuoteLineDto,
  byId: ReadonlyMap<string, QuoteLineDto>,
  byLineNo: ReadonlyMap<number, QuoteLineDto>,
  getParentLineNo?: (lineId: string) => number | undefined,
): string | null {
  if (line.requiredWithQuoteLineId && byId.has(line.requiredWithQuoteLineId)) {
    return line.requiredWithQuoteLineId;
  }
  const visited = new Set<number>([line.lineNo]);
  let cur: QuoteLineDto | undefined = line;
  let rootId: string | null = null;
  while (cur) {
    const pNo = getParentLineNo?.(cur.id) ?? cur.parentLineNo;
    if (!pNo || visited.has(pNo)) break;
    visited.add(pNo);
    const parent = byLineNo.get(pNo);
    if (!parent) break;
    rootId = parent.id;
    cur = parent;
  }
  return rootId;
}

/**
 * Compute an exact BigInt subtotal for a vendor column over a specific subset of target items
 * (e.g. left-column picked items or filtered scope), strictly separated from the whole-quote total.
 * - Deduplicates shared `groupCodes` / `bundle_total` lines so multi-station offers are counted once.
 * - Flags `hasCrossItemBundle` when a counted shared line also covers items outside `targetRows`.
 * - Uses `groupTotalMinor` (host + mandatory bound fees) without double-counting bound fee lines
 *   (whether bound via `requiredWithQuoteLineId` or `parentLineNo`).
 * - Excludes optional add-on fees from mandatory totals and separates discounts from split/accessory addons.
 * - Never fabricates a price for `integrityHold` offers or `zeroLineIds` (`原表填 0 · 供货待核`).
 */
export function summarizeScopedColumn(
  column: Pick<ComparisonColumnView, 'proposalVersionId' | 'lines' | 'integrityHold'>,
  targetRows: readonly ComparisonMatrixRow[],
  options?: {
    allRows?: readonly ComparisonMatrixRow[];
    zeroLineIds?: ReadonlySet<string>;
    getGroupCodes?: (quoteLineId: string) => readonly string[];
    getPartKind?: (quoteLineId: string) => 'split' | 'accessory' | 'outside' | undefined;
    getParentLineNo?: (quoteLineId: string) => number | undefined;
  },
): ScopedQuoteSummary {
  const totalCount = targetRows.length;
  if (column.integrityHold) {
    return {
      hold: true,
      totalCount,
      coveredCount: 0,
      pricedCount: 0,
      quantityShortCount: 0,
      amountMinor: null,
      hostAmountMinor: null,
      addonAmountMinor: null,
      addonLabel: '',
      hasCrossItemBundle: false,
      extraBundledCodes: [],
      hasUnpriced: false,
      hasIncludedFromOutside: false,
    };
  }

  const targetIds = new Set(targetRows.map((r) => r.projectItemId));
  const targetCodes = new Set(
    targetRows.map((r) => r.itemCode.trim()).filter(Boolean),
  );
  const codeById = new Map<string, string>();
  for (const r of options?.allRows ?? targetRows) {
    if (r.itemCode?.trim()) codeById.set(r.projectItemId, r.itemCode.trim());
  }

  const lineById = new Map<string, QuoteLineDto>();
  const lineByNo = new Map<number, QuoteLineDto>();
  for (const ln of column.lines) {
    lineById.set(ln.id, ln);
    lineByNo.set(ln.lineNo, ln);
  }

  // 校验供货承价行对当前目标行是否具备真实供货关系（UUID 优先，排除仅作 info_reference 参考关联的主机，兜底兼容历史冻结快照）
  const lineSuppliesRow = (
    fullLine: QuoteLineDto | undefined,
    quoteLineId: string,
    row: ComparisonMatrixRow,
  ): boolean => {
    if (!fullLine) return true;
    if (isNonSupplyServiceFeeLine(fullLine)) return false;
    const groupItemIds = fullLine.groupItemIds ?? [];
    if (groupItemIds.length > 0) {
      return groupItemIds.some((gid) => gid.trim() === row.projectItemId);
    }
    const lineGroupCodes = options?.getGroupCodes
      ? options.getGroupCodes(quoteLineId)
      : (fullLine.groupCodes ?? []);
    if (lineGroupCodes.length > 0) {
      const rowCode = row.itemCode?.trim() ?? '';
      return rowCode.length > 0 && lineGroupCodes.some((c) => c.trim() === rowCode);
    }
    if (fullLine.itemLinks.length === 0) return true;
    return fullLine.itemLinks.some(
      (lk) => lk.projectItemId === row.projectItemId && lk.coverageRole !== 'info_reference',
    );
  };

  // Pass 1: Track visible supply hosts in targetRows + legacy direct-host rolled-up fees.
  const scopedSupplyHostIds = new Set<string>();
  const legacyCoveredHostIds = new Set<string>();
  const legacyRolledUpFeeIds = new Set<string>();
  for (const row of targetRows) {
    const cell = row.cellsByVersionId[column.proposalVersionId];
    if (!cell?.lines?.length) continue;
    for (const ln of cell.lines) {
      if (options?.zeroLineIds?.has(ln.quoteLineId)) continue;
      if (!lineSuppliesRow(lineById.get(ln.quoteLineId), ln.quoteLineId, row)) continue;
      if (
        ln.pricingRole === 'single_item' ||
        ln.pricingRole === 'bundle_total' ||
        ln.pricingRole === 'free_of_charge'
      ) {
        scopedSupplyHostIds.add(ln.quoteLineId);
      }
      const hasAtomicFeeIds =
        Array.isArray(ln.includedMandatoryFeeLineIds) && ln.includedMandatoryFeeLineIds.length > 0;
      if (
        !hasAtomicFeeIds &&
        (ln.pricingRole === 'single_item' ||
          ln.pricingRole === 'bundle_total' ||
          ln.pricingRole === 'free_of_charge') &&
        ln.groupTotalMinor != null
      ) {
        legacyCoveredHostIds.add(ln.quoteLineId);
      }
    }
  }

  const graph = buildVersionLineGraph(column.lines);
  const mandatoryFeesByHost = new Map<string, QuoteLineDto[]>();
  const legacyHeadMatchedFeesByHost = new Map<string, QuoteLineDto[]>();
  const pushUniqueFee = (map: Map<string, QuoteLineDto[]>, hostId: string, fee: QuoteLineDto) => {
    const list = map.get(hostId) ?? [];
    if (!list.some((f) => f.id === fee.id)) {
      list.push(fee);
      map.set(hostId, list);
    }
  };
  for (const [hostId, graphFees] of graph.mandatoryFeesByHostId.entries()) {
    for (const f of graphFees) {
      pushUniqueFee(mandatoryFeesByHost, hostId, f);
      pushUniqueFee(legacyHeadMatchedFeesByHost, hostId, f);
    }
  }
  for (const ln of column.lines) {
    if (ln.pricingRole !== 'separate_fee' || ln.feeBindingMode !== 'mandatory') {
      continue;
    }
    const feeGroupCodes = options?.getGroupCodes
      ? options.getGroupCodes(ln.id)
      : (ln.groupCodes ?? []);
    const rawHostId =
      graph.resolveExplicitFeeHost(ln)?.id ??
      resolveFeeHostId(ln, lineById, lineByNo, options?.getParentLineNo);
    const hostId = rawHostId
      ? (graph.carrierRootByLineId.get(rawHostId)?.id ?? rawHostId)
      : null;
    if (hostId) {
      pushUniqueFee(mandatoryFeesByHost, hostId, ln);
      pushUniqueFee(legacyHeadMatchedFeesByHost, hostId, ln);
      if (legacyCoveredHostIds.has(hostId)) {
        legacyRolledUpFeeIds.add(ln.id);
      }
      continue;
    }
    // 兼容历史冻结快照（旧引擎无 includedMandatoryFeeLineIds，按单设备 itemLinks 直接并入主机 groupTotalMinor）
    if (feeGroupCodes.length === 0 && ln.itemLinks.length === 1) {
      const feeItemId = ln.itemLinks[0].projectItemId;
      for (const legacyHostId of legacyCoveredHostIds) {
        const fullHost = lineById.get(legacyHostId);
        if (!fullHost || fullHost.id === ln.id) continue;
        const hasSupplyMatch = fullHost.itemLinks.some(
          (lk) =>
            lk.projectItemId === feeItemId &&
            (lk.coverageRole === 'supply_primary' || lk.coverageRole === 'supply_included'),
        );
        if (hasSupplyMatch) {
          pushUniqueFee(mandatoryFeesByHost, legacyHostId, ln);
          pushUniqueFee(legacyHeadMatchedFeesByHost, legacyHostId, ln);
          legacyRolledUpFeeIds.add(ln.id);
        } else if (fullHost.itemLinks.some((lk) => lk.projectItemId === feeItemId)) {
          // 旧版 HEAD 快照未过滤主机 info_reference，可能将同一笔费用同时滚入参考主机 groupTotalMinor
          pushUniqueFee(legacyHeadMatchedFeesByHost, legacyHostId, ln);
        }
      }
    }
  }

  /** 读取主机承价单元的候选必配费（涵盖显式绑定、结构化父行与单设备归属），用于缺价识别与防漏算 */
  const getUnitMandatoryFees = (hostId: string): QuoteLineDto[] =>
    (mandatoryFeesByHost.get(hostId) ?? []).filter((f) => {
      const fGroupCodes = options?.getGroupCodes ? options.getGroupCodes(f.id) : (f.groupCodes ?? []);
      const parentNo = options?.getParentLineNo?.(f.id) ?? getLineContractMeta(f).parentLineNo;
      return (
        fGroupCodes.length === 0 &&
        (Boolean(f.requiredWithQuoteLineId) || parentNo !== undefined || f.itemLinks.length === 1)
      );
    });

  const countedLineIds = new Set<string>();
  const extraBundledCodes = new Set<string>();
  let sumMinor = 0n;
  let hostSumMinor = 0n;
  let addonSumMinor = 0n;
  let hasSplitAddon = false;
  let hasAccessoryAddon = false;
  let hasOtherAddon = false;
  let coveredCount = 0;
  let pricedCount = 0;
  let hasCrossItemBundle = false;
  let hasUnpriced = false;
  let hasIncludedFromOutside = false;
  let hasPricedLine = false;

  const recordAddonKind = (quoteLineId: string, full?: QuoteLineDto) => {
    const pk = options?.getPartKind?.(quoteLineId) ?? full?.partKind;
    if (pk === 'split') hasSplitAddon = true;
    else if (pk === 'accessory') hasAccessoryAddon = true;
    else hasOtherAddon = true;
  };

  /** 按唯一原子行 ID 累加必配费（全局去重，跨多主机共享同一必配费时绝不重复计费） */
  const addAtomicFeeLine = (feeLineId: string): void => {
    if (countedLineIds.has(feeLineId) || options?.zeroLineIds?.has(feeLineId)) return;
    const fee = lineById.get(feeLineId);
    if (!fee || fee.responseType !== 'offered') return;
    const feeMinor = parseMinor(fee.supplierLineTotalMinor);
    if (feeMinor == null) return;
    countedLineIds.add(feeLineId);
    sumMinor += feeMinor;
    if (fee.pricingRole === 'separate_fee' && feeMinor > 0n) {
      addonSumMinor += feeMinor;
      recordAddonKind(feeLineId, fee);
    } else {
      hostSumMinor += feeMinor;
    }
    hasPricedLine = true;
  };

  // Pass 2: Sum unique atomic lines (hosts + mandatory fees + visible fees/discounts) across targetRows.
  let quantityShortCount = 0;
  const deferredGroupServiceFees: Array<{
    ln: ComparisonCellLineSummary;
    fullLine: QuoteLineDto;
  }> = [];

  for (const row of targetRows) {
    const cell = row.cellsByVersionId[column.proposalVersionId];
    if (!cell?.lines?.length) continue;

    let rowCovered = false;
    let rowPriced = false;
    let offeredQtySumScaled = 0n;
    let hasCountableSingleQty = false;
    let hasBundleLine = false;

    for (const ln of cell.lines) {
      if (options?.zeroLineIds?.has(ln.quoteLineId)) {
        hasUnpriced = true;
        continue;
      }
      const fullLine = lineById.get(ln.quoteLineId);
      if (fullLine && fullLine.responseType !== 'offered') {
        if (fullLine.responseType === 'tech_only') hasUnpriced = true;
        continue;
      }
      if (ln.pricingRole === 'info_breakdown') continue;

      // 跨多设备附加服务费（如无单一主机的整单运费/安装费）：绝不单独令设备变成 rowCovered=true；
      // 仅在范围内存在真实供货覆盖时计入小计
      if (fullLine && isNonSupplyServiceFeeLine(fullLine) && ln.pricingRole !== 'separate_fee' && ln.pricingRole !== 'discount') {
        deferredGroupServiceFees.push({ ln, fullLine });
        continue;
      }

      const isSupplyRole =
        ln.pricingRole === 'single_item' ||
        ln.pricingRole === 'bundle_total' ||
        ln.pricingRole === 'free_of_charge' ||
        ln.pricingRole === 'included_in_line';
      if (isSupplyRole && !lineSuppliesRow(fullLine, ln.quoteLineId, row)) {
        continue;
      }

      if (ln.pricingRole === 'bundle_total' || (fullLine?.groupItemIds?.length ?? 0) > 1 || (fullLine?.groupCodes?.length ?? 0) > 1) {
        hasBundleLine = true;
      } else if (isSupplyRole && fullLine) {
        const lk = fullLine.itemLinks.find(
          (x) => x.projectItemId === row.projectItemId && x.coverageRole !== 'info_reference',
        );
        const qtyStr = lk?.offeredQtyNum ?? fullLine.quantityNum;
        if (qtyStr && isPositiveDecimal(qtyStr)) {
          const scaled = decimalToMinorBigInt(qtyStr, 6);
          if (scaled != null) {
            offeredQtySumScaled += scaled;
            hasCountableSingleQty = true;
          }
        }
      }

      if (ln.pricingRole === 'included_in_line') {
        rowCovered = true;
        rowPriced = true;
        if (fullLine?.includedInQuoteLineId) {
          const parentLine = lineById.get(fullLine.includedInQuoteLineId);
          const parentInside = parentLine?.itemLinks.some(
            (lk) =>
              (lk.coverageRole === 'supply_primary' || lk.coverageRole === 'supply_included') &&
              targetIds.has(lk.projectItemId),
          );
          if (parentLine && !parentInside) {
            hasIncludedFromOutside = true;
          }
        }
        continue;
      }

      if (ln.pricingRole === 'free_of_charge') {
        rowCovered = true;
        const atomicFeeIds = ln.includedMandatoryFeeLineIds;
        if (Array.isArray(atomicFeeIds) && atomicFeeIds.length > 0) {
          rowPriced = true;
          hasPricedLine = true;
          countedLineIds.add(ln.quoteLineId);
          for (const fid of atomicFeeIds) addAtomicFeeLine(fid);
        } else {
          const unitFees = getUnitMandatoryFees(ln.quoteLineId);
          const hasUnpricedUnitFee = unitFees.some(
            (f) =>
              f.responseType !== 'offered' ||
              parseMinor(f.supplierLineTotalMinor) == null ||
              options?.zeroLineIds?.has(f.id),
          );
          if (hasUnpricedUnitFee) {
            hasUnpriced = true;
          } else {
            rowPriced = true;
          }
          hasPricedLine = true;
          const freeGroupMinor = parseMinor(ln.groupTotalMinor);
          if (freeGroupMinor != null && freeGroupMinor > 0n && !countedLineIds.has(ln.quoteLineId)) {
            countedLineIds.add(ln.quoteLineId);
            sumMinor += freeGroupMinor;
            addonSumMinor += freeGroupMinor;
            const hostFees = mandatoryFeesByHost.get(ln.quoteLineId) ?? [];
            if (hostFees.length > 0) {
              for (const fee of hostFees) recordAddonKind(fee.id, fee);
            } else {
              hasOtherAddon = true;
            }
          } else if (ln.groupTotalMinor == null && unitFees.length > 0) {
            countedLineIds.add(ln.quoteLineId);
            for (const f of unitFees) addAtomicFeeLine(f.id);
          }
        }
        continue;
      }

      if (ln.pricingRole === 'separate_fee' || ln.pricingRole === 'discount') {
        // Optional separate fees are not mandatory costs for the scoped equipment subtotal.
        if (ln.pricingRole === 'separate_fee' && (ln.feeBindingMode ?? fullLine?.feeBindingMode) === 'optional') {
          continue;
        }
        if (countedLineIds.has(ln.quoteLineId) || legacyRolledUpFeeIds.has(ln.quoteLineId)) {
          continue;
        }
        const hostId =
          ln.requiredWithQuoteLineId ??
          (fullLine ? graph.resolveExplicitFeeHost(fullLine)?.id ?? resolveFeeHostId(fullLine, lineById, lineByNo, options?.getParentLineNo) : null);
        if (hostId) {
          if (legacyCoveredHostIds.has(hostId)) continue;
          const carrierHost = graph.carrierRootByLineId.get(hostId) ?? lineById.get(hostId);
          const carrierHostId = carrierHost?.id ?? hostId;
          // 必配/配套费用存在明确主机归属（requiredWithQuoteLineId / parentLineNo）时，
          // 计价归属以实际所属主机为准：若所属主机不在当前筛选范围，绝不凭参考关联污染他项范围小计！
          if (lineById.has(carrierHostId) && !scopedSupplyHostIds.has(carrierHostId)) {
            continue;
          }
        } else if (fullLine && ((fullLine.groupItemIds?.length ?? 0) > 0 || (fullLine.groupCodes?.length ?? 0) > 0)) {
          // 跨多设备整单附加费用（无单一主机）：延后待确认范围内有真实设备供货后再计入，不单独触发覆盖
          deferredGroupServiceFees.push({ ln, fullLine });
          continue;
        }
        const feeMinor = parseMinor(ln.lineTotalMinor);
        if (feeMinor != null) {
          countedLineIds.add(ln.quoteLineId);
          sumMinor += feeMinor;
          if (ln.pricingRole === 'separate_fee' && feeMinor > 0n) {
            addonSumMinor += feeMinor;
            recordAddonKind(ln.quoteLineId, fullLine);
          } else {
            hostSumMinor += feeMinor;
          }
          hasPricedLine = true;
        }
        continue;
      }

      if (ln.pricingRole === 'single_item' || ln.pricingRole === 'bundle_total') {
        rowCovered = true;

        // Check whether this line also covers demand items outside targetRows.
        const groupItemIds = fullLine?.groupItemIds ?? [];
        if (groupItemIds.length > 0) {
          for (const rawId of groupItemIds) {
            const gid = rawId.trim();
            if (gid && !targetIds.has(gid)) {
              hasCrossItemBundle = true;
              extraBundledCodes.add(codeById.get(gid) ?? gid);
            }
          }
        } else {
          const groupCodes = options?.getGroupCodes
            ? options.getGroupCodes(ln.quoteLineId)
            : (fullLine?.groupCodes ?? []);
          for (const rawCode of groupCodes) {
            const code = rawCode.trim();
            if (code && !targetCodes.has(code)) {
              hasCrossItemBundle = true;
              extraBundledCodes.add(code);
            }
          }
        }
        if (fullLine) {
          for (const lk of fullLine.itemLinks) {
            if (lk.coverageRole !== 'supply_primary' && lk.coverageRole !== 'supply_included') {
              continue;
            }
            if (!targetIds.has(lk.projectItemId)) {
              hasCrossItemBundle = true;
              const code = codeById.get(lk.projectItemId);
              if (code) extraBundledCodes.add(code);
            }
          }
        }

        const atomicFeeIds = ln.includedMandatoryFeeLineIds;
        if (Array.isArray(atomicFeeIds) && atomicFeeIds.length > 0) {
          // 服务端已明确给出承价单元关联必配费 ID：按主机自身原价 + 逐条原子费用行 ID 去重累加，彻底杜绝多主机共享费用重复计费
          const hostOnlyMinor = parseMinor(ln.lineTotalMinor);
          if (hostOnlyMinor == null) {
            hasUnpriced = true;
          } else {
            rowPriced = true;
            hasPricedLine = true;
            if (!countedLineIds.has(ln.quoteLineId)) {
              countedLineIds.add(ln.quoteLineId);
              sumMinor += hostOnlyMinor;
              hostSumMinor += hostOnlyMinor;
            }
            for (const fid of atomicFeeIds) addAtomicFeeLine(fid);
          }
        } else {
          // 兼容无 includedMandatoryFeeLineIds 的普通行、缺价承价单元与历史冻结快照
          const lineMinor = parseMinor(ln.groupTotalMinor ?? ln.lineTotalMinor);
          const hostOnlyMinor = parseMinor(ln.lineTotalMinor);
          const unitFees = getUnitMandatoryFees(ln.quoteLineId);
          const hasUnpricedUnitFee = unitFees.some(
            (f) =>
              f.responseType !== 'offered' ||
              parseMinor(f.supplierLineTotalMinor) == null ||
              options?.zeroLineIds?.has(f.id),
          );
          if (hasUnpricedUnitFee) {
            hasUnpriced = true;
          }
          if (lineMinor == null) {
            hasUnpriced = true;
            // 主机自身未填价时，仍保留同单元已知必配费金额，不让已知费用凭空消失
            for (const f of unitFees) addAtomicFeeLine(f.id);
          } else {
            if (!hasUnpricedUnitFee) {
              rowPriced = true;
            }
            hasPricedLine = true;
            if (!countedLineIds.has(ln.quoteLineId)) {
              // 若能从 column.lines 精确还原出历史 groupTotalMinor 的原子费用构成：
              // 1) 真实归属当前主机的必配费按原子行 ID 去重计入；
              // 2) 旧版 HEAD 误因 info_reference 滚入的跨设备费用在拆解还原后严格剥离，绝不混入当前范围（如仅筛 A1 时绝不计入 B2 安装费）
              const legitHostFees = mandatoryFeesByHost.get(ln.quoteLineId) ?? [];
              const legitFeeIds = new Set<string>(legitHostFees.map((f) => f.id));
              const matchedLegacyFees =
                ln.groupTotalMinor != null && hostOnlyMinor != null && lineMinor > hostOnlyMinor
                  ? (() => {
                      const expectedDiff = lineMinor - hostOnlyMinor;
                      for (const candidateList of [
                        legitHostFees,
                        legacyHeadMatchedFeesByHost.get(ln.quoteLineId) ?? [],
                      ]) {
                        if (candidateList.length === 0) continue;
                        let feeSum = 0n;
                        let allPriced = true;
                        for (const f of candidateList) {
                          const fm = parseMinor(f.supplierLineTotalMinor);
                          if (fm == null) {
                            allPriced = false;
                            break;
                          }
                          feeSum += fm;
                        }
                        if (allPriced && feeSum === expectedDiff) return candidateList;
                      }
                      return null;
                    })()
                  : null;
              if (matchedLegacyFees && hostOnlyMinor != null) {
                countedLineIds.add(ln.quoteLineId);
                sumMinor += hostOnlyMinor;
                hostSumMinor += hostOnlyMinor;
                for (const fee of matchedLegacyFees) {
                  if (legitFeeIds.has(fee.id)) {
                    addAtomicFeeLine(fee.id);
                  }
                }
              } else {
                countedLineIds.add(ln.quoteLineId);
                sumMinor += lineMinor;
                if (ln.groupTotalMinor != null && hostOnlyMinor != null && lineMinor > hostOnlyMinor) {
                  hostSumMinor += hostOnlyMinor;
                  addonSumMinor += lineMinor - hostOnlyMinor;
                  const hostFees = mandatoryFeesByHost.get(ln.quoteLineId) ?? [];
                  if (hostFees.length > 0) {
                    for (const fee of hostFees) recordAddonKind(fee.id, fee);
                  } else {
                    hasOtherAddon = true;
                  }
                } else {
                  hostSumMinor += lineMinor;
                  // 承价单元存在未填价必配费（未形成 groupTotalMinor）或未归一化快照：把已填价必配费按原子行 ID 去重累加，不静默丢弃已知费用
                  if (ln.groupTotalMinor == null && unitFees.length > 0) {
                    for (const f of unitFees) addAtomicFeeLine(f.id);
                  }
                }
              }
            }
          }
        }
      }
    }

    if (rowCovered) {
      coveredCount += 1;
      const hasQtyMismatchFlag = Boolean(
        cell.riskFlags?.some((f) => f.code === 'SCOPE_MISMATCH' && /数量/.test(f.label)),
      );
      let isQtyShort = hasQtyMismatchFlag;
      if (!isQtyShort && !hasBundleLine && hasCountableSingleQty && row.quantityNum && isPositiveDecimal(row.quantityNum)) {
        const reqScaled = decimalToMinorBigInt(row.quantityNum, 6);
        if (reqScaled != null && offeredQtySumScaled < reqScaled) {
          isQtyShort = true;
        }
      }
      if (isQtyShort) quantityShortCount += 1;
    }
    if (rowPriced) pricedCount += 1;
  }

  // 仅当当前范围内至少有 1 台真实设备已供货时，才计入关联该范围的跨设备纯服务费（如整单运费）
  if (coveredCount > 0 && deferredGroupServiceFees.length > 0) {
    for (const { ln, fullLine } of deferredGroupServiceFees) {
      if (countedLineIds.has(ln.quoteLineId)) continue;
      const feeMinor = parseMinor(ln.lineTotalMinor ?? fullLine.supplierLineTotalMinor);
      if (feeMinor == null) continue;
      const groupItemIds = fullLine.groupItemIds ?? [];
      if (groupItemIds.length > 0) {
        for (const rawId of groupItemIds) {
          const gid = rawId.trim();
          if (gid && !targetIds.has(gid)) {
            hasCrossItemBundle = true;
            extraBundledCodes.add(codeById.get(gid) ?? gid);
          }
        }
      } else {
        for (const rawCode of fullLine.groupCodes ?? []) {
          const code = rawCode.trim();
          if (code && !targetCodes.has(code)) {
            hasCrossItemBundle = true;
            extraBundledCodes.add(code);
          }
        }
      }
      countedLineIds.add(ln.quoteLineId);
      sumMinor += feeMinor;
      if (feeMinor > 0n) {
        addonSumMinor += feeMinor;
        recordAddonKind(ln.quoteLineId, fullLine);
      } else {
        hostSumMinor += feeMinor;
      }
      hasPricedLine = true;
    }
  }

  return {
    hold: false,
    totalCount,
    coveredCount,
    pricedCount,
    quantityShortCount,
    amountMinor: hasPricedLine ? sumMinor.toString() : null,
    hostAmountMinor: hasPricedLine ? hostSumMinor.toString() : null,
    addonAmountMinor: hasPricedLine && addonSumMinor > 0n ? addonSumMinor.toString() : null,
    addonLabel:
      hasPricedLine && addonSumMinor > 0n
        ? resolveScopedAddonLabel(hasSplitAddon, hasAccessoryAddon, hasOtherAddon)
        : '',
    hasCrossItemBundle,
    extraBundledCodes: [...extraBundledCodes],
    hasUnpriced,
    hasIncludedFromOutside,
  };
}

export type ComparisonFeeLineDisplayMode =
  | 'normal'
  | 'rolled_up_in_scope'
  | 'bound_host_outside_scope';

export interface ComparisonMatrixFeeDisplayContext {
  rolledUpFeeIds: Set<string>;
  matrixHostIds: Set<string>;
  graph: VersionLineGraph;
}

/**
 * 网页比价表（ComparisonPanel / UnifiedComparisonTable）与 Excel Sheet 1 共用的费用归属展示上下文：
 * - `rolledUpFeeIds`：已并入当前展示范围内主机组价的必配费（不应在其他参考设备上重复显示金额）；
 * - `matrixHostIds`：当前展示范围内实际出现的供货承价主机（用于识别归属表外主机的费用）。
 */
export function buildComparisonMatrixFeeDisplayContext(
  column: Pick<ComparisonColumnView, 'proposalVersionId' | 'lines'>,
  matrixRows: readonly ComparisonMatrixRow[],
  existingGraph?: VersionLineGraph,
): ComparisonMatrixFeeDisplayContext {
  const graph = existingGraph ?? buildVersionLineGraph(column.lines ?? []);
  const rolledUpFeeIds = new Set<string>();
  const matrixHostIds = new Set<string>();

  for (const row of matrixRows) {
    if (row.itemKind === 'group' || Boolean(row.contextOnly)) continue;
    const cell = row.cellsByVersionId[column.proposalVersionId];
    for (const cl of cell?.lines ?? []) {
      const isHostRole =
        cl.pricingRole === 'single_item' ||
        cl.pricingRole === 'bundle_total' ||
        cl.pricingRole === 'free_of_charge';
      if (!isHostRole) continue;
      matrixHostIds.add(cl.quoteLineId);
      const hostBaseVal =
        cl.pricingRole === 'free_of_charge'
          ? 0n
          : tryParseMinorBigInt(cl.groupTotalMinor ?? cl.lineTotalMinor);
      if (hostBaseVal === null) continue;
      if (Array.isArray(cl.includedMandatoryFeeLineIds) && cl.includedMandatoryFeeLineIds.length > 0) {
        for (const fid of cl.includedMandatoryFeeLineIds) {
          rolledUpFeeIds.add(fid);
        }
      } else if (cl.groupTotalMinor != null) {
        // 兼容未带 includedMandatoryFeeLineIds 的历史已组价主机
        for (const fee of graph.mandatoryFeesByHostId.get(cl.quoteLineId) ?? []) {
          if (fee.responseType === 'offered' && tryParseMinorBigInt(fee.supplierLineTotalMinor) !== null) {
            rolledUpFeeIds.add(fee.id);
          }
        }
      }
    }
  }

  return { rolledUpFeeIds, matrixHostIds, graph };
}

/**
 * 网页与 Excel Sheet 1 唯一费用展示判定器：
 * - `rolled_up_in_scope`：已并入当前范围主机组价（展示「已并入主机组价」，不重复显价）；
 * - `bound_host_outside_scope`：显式归属于当前范围外主机（展示「随他项主机组价」，不跨设备显价）；
 * - `normal`：正常展示自身金额。
 */
export function resolveComparisonFeeLineDisplayMode(
  lineSummary: Pick<ComparisonCellLineSummary, 'quoteLineId' | 'pricingRole' | 'requiredWithQuoteLineId'>,
  fullLine: QuoteLineDto | undefined,
  ctx: ComparisonMatrixFeeDisplayContext,
  alreadyCountedElsewhere?: boolean,
): ComparisonFeeLineDisplayMode {
  if (lineSummary.pricingRole !== 'separate_fee') return 'normal';
  if (alreadyCountedElsewhere || ctx.rolledUpFeeIds.has(lineSummary.quoteLineId)) {
    return 'rolled_up_in_scope';
  }
  const explicitHost = fullLine ? ctx.graph.resolveExplicitFeeHost(fullLine) : undefined;
  const rawHostId = explicitHost?.id ?? lineSummary.requiredWithQuoteLineId ?? null;
  if (rawHostId) {
    const carrierHostId = ctx.graph.carrierRootByLineId.get(rawHostId)?.id ?? rawHostId;
    if (ctx.graph.byId.has(carrierHostId) && !ctx.matrixHostIds.has(carrierHostId)) {
      return 'bound_host_outside_scope';
    }
  }
  return 'normal';
}

export interface ComparisonHostDisplayPricing {
  hasRolledMandatoryFees: boolean;
  hostMinor: string | null;
  addonMinor: string | null;
  totalMinor: string | null;
  rolledFeeLines: QuoteLineDto[];
}

/**
 * 网页比价表（ComparisonPanel / UnifiedComparisonTable）唯一承价主机组价展示模型：
 * - 统一消费服务端产出的 `includedMandatoryFeeLineIds`（涵盖单项价、整套打包、多工位合报、免费四类主机），
 *   并在历史旧快照缺 `includedMandatoryFeeLineIds` 但有 `groupTotalMinor` 时兼容回退关系图；
 * - 跨行共享主机在非首次展示行（`isRepeatShared: true`）绝不重复输出必配费组成与合计金额。
 */
export function resolveComparisonHostDisplayPricing(
  lineSummary: Pick<
    ComparisonCellLineSummary,
    'quoteLineId' | 'pricingRole' | 'lineTotalMinor' | 'groupTotalMinor' | 'includedMandatoryFeeLineIds'
  >,
  colLines: readonly QuoteLineDto[],
  options?: { isRepeatShared?: boolean; lineById?: ReadonlyMap<string, QuoteLineDto> },
): ComparisonHostDisplayPricing {
  if (options?.isRepeatShared) {
    return {
      hasRolledMandatoryFees: false,
      hostMinor: null,
      addonMinor: null,
      totalMinor: null,
      rolledFeeLines: [],
    };
  }
  const byId = options?.lineById ?? new Map(colLines.map((l) => [l.id, l]));
  const rolledFeeLines: QuoteLineDto[] = [];
  const seenFeeIds = new Set<string>();
  const pushFee = (fee: QuoteLineDto | undefined) => {
    if (!fee || seenFeeIds.has(fee.id)) return;
    if (fee.responseType !== 'offered' || tryParseMinorBigInt(fee.supplierLineTotalMinor) === null) {
      return;
    }
    seenFeeIds.add(fee.id);
    rolledFeeLines.push(fee);
  };

  if (Array.isArray(lineSummary.includedMandatoryFeeLineIds) && lineSummary.includedMandatoryFeeLineIds.length > 0) {
    for (const fid of lineSummary.includedMandatoryFeeLineIds) {
      pushFee(byId.get(fid));
    }
  } else if (lineSummary.groupTotalMinor != null) {
    const graph = buildVersionLineGraph(colLines);
    for (const fee of graph.mandatoryFeesByHostId.get(lineSummary.quoteLineId) ?? []) {
      pushFee(fee);
    }
  }

  const hostBig =
    lineSummary.pricingRole === 'free_of_charge'
      ? 0n
      : tryParseMinorBigInt(lineSummary.lineTotalMinor);
  const groupBig = tryParseMinorBigInt(lineSummary.groupTotalMinor);
  let feeSum = 0n;
  for (const fee of rolledFeeLines) {
    const fm = tryParseMinorBigInt(fee.supplierLineTotalMinor);
    if (fm !== null) feeSum += fm;
  }

  let totalBig: bigint | null = null;
  let addonBig: bigint | null = null;
  if (groupBig !== null) {
    totalBig = groupBig;
    if (hostBig !== null && groupBig > hostBig) {
      addonBig = groupBig - hostBig;
    } else if (feeSum > 0n) {
      addonBig = feeSum;
    }
  } else if (hostBig !== null && feeSum > 0n) {
    totalBig = hostBig + feeSum;
    addonBig = feeSum;
  } else if (hostBig !== null) {
    totalBig = hostBig;
  }

  const hasRolledMandatoryFees = addonBig !== null && addonBig > 0n && totalBig !== null;
  return {
    hasRolledMandatoryFees,
    hostMinor: hostBig !== null ? hostBig.toString() : null,
    addonMinor: hasRolledMandatoryFees ? addonBig!.toString() : null,
    totalMinor: hasRolledMandatoryFees ? totalBig!.toString() : null,
    rolledFeeLines: hasRolledMandatoryFees ? rolledFeeLines : [],
  };
}

export interface NormalizeSnapshotOptions {
  exchangeRates?: unknown;
  /** 从数据库 comparison_scenarios.calc_rule_version 传入的可信回退口径版本（仅当快照自身缺 calcRuleVersion 时启用） */
  fallbackCalcRuleVersion?: string | null;
}

/** 读侧防崩溃汇率安全解析器：对历史库中非数组（如 `{}`）、空值或残缺成员一律 fail-closed 过滤，绝不抛 TypeError */
export function readExchangeRatesSafely(raw: unknown): ExchangeRateEntry[] {
  if (!Array.isArray(raw)) return [];
  const out: ExchangeRateEntry[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const rec = entry as Record<string, unknown>;
    if (
      typeof rec.fromCurrency !== 'string' ||
      typeof rec.toCurrency !== 'string' ||
      typeof rec.rate !== 'string'
    ) {
      continue;
    }
    const fromCurrency = rec.fromCurrency.trim().toUpperCase();
    const toCurrency = rec.toCurrency.trim().toUpperCase();
    const rate = rec.rate.trim();
    if (!fromCurrency || !toCurrency || !isPositiveDecimal(rate)) continue;
    out.push({
      fromCurrency,
      toCurrency,
      rate,
      rateDate: typeof rec.rateDate === 'string' ? rec.rateDate.trim() : '',
      ...(typeof rec.basisNote === 'string' ? { basisNote: rec.basisNote } : {}),
    });
  }
  return out;
}

/**
 * 历史冻结比价快照的唯一只读重演入口：
 * 不再维护第二套手写补丁，而是直接复用全站唯一引擎 `evaluateComparisonMatrix`（开启 `frozenSnapshotContext`）
 * 对冻结在快照中的报价列、目标行、范围外被引用需求、全项目口径、选中行与冻结汇率做确定性只读重演（绝不改动数据库原始 JSON）：
 * - 单项参评资格、必配费组价/偏差/缺价、独立供应商数、跨币种汇率与最低价判定与实时 100% 同源；
 * - 组合范围越界（OUT_OF_SCOPE_SELECTION）、跨承价单元重复覆盖（DUPLICATE_COVERAGE）、漏选必配费、多设备 single_item 与实时 100% 同源；
 * - 新版 v2.4 快照保存 fullProject / referenceItems / referenceRevisionChangedByVer / inactiveVersionIds / requiredChildIds，冻结前后零漂移；
 * - 旧版快照缺失范围外需求依据时，严格 fail-closed 取消相关最低价并阻断不可证实完整性的组合；
 * - 严格幂等：重复调用输出深度相等；历史畸形汇率 JSON（如 `{}`）安全降级零崩溃。
 */
const buildCorruptedSnapshotFallback = (
  snapshot: ComparisonEvaluationResponse,
  reason: string,
): ComparisonEvaluationResponse => {
  const rawWarnings = Array.isArray(snapshot?.combination?.warnings)
    ? snapshot.combination.warnings
    : [];
  const existingWarnings = rawWarnings.filter(
    (w) =>
      Boolean(w) &&
      typeof w === 'object' &&
      typeof w.code === 'string' &&
      typeof w.message === 'string',
  );
  const nextWarnings = existingWarnings.some(
    (w) => w.code === 'COMMERCIAL_CONDITION_UNMET' && w.message === reason,
  )
    ? existingWarnings
    : [
        ...existingWarnings,
        { code: 'COMMERCIAL_CONDITION_UNMET' as const, severity: 'error' as const, message: reason },
      ];
  // 对损坏或缺失报价依据的快照返回结构完全干净的安全只读结果：
  // 清空不可信的损坏列/明细/最低价与金额，杜绝 Excel、ComparisonPanel 及详情服务在任意下游环节崩溃或残留无依据最低价！
  return {
    calcRuleVersion: typeof snapshot?.calcRuleVersion === 'string' ? snapshot.calcRuleVersion : 'v2',
    scopeMode: snapshot?.scopeMode ?? 'selected_union',
    ...(snapshot?.fullProject ? { fullProject: true } : {}),
    evaluatedAt: snapshot?.evaluatedAt,
    targetItems: [],
    extraRows: [],
    columns: [],
    combination: {
      status: 'invalid',
      isCombinationValid: false,
      comparisonCurrency:
        typeof snapshot?.combination?.comparisonCurrency === 'string'
          ? snapshot.combination.comparisonCurrency
          : 'CNY',
      minorUnit: typeof snapshot?.combination?.minorUnit === 'number' ? snapshot.combination.minorUnit : 2,
      convertedTotalMinor: null,
      totalsByCurrency: [],
      selectedLineIds: Array.isArray(snapshot?.combination?.selectedLineIds)
        ? snapshot.combination.selectedLineIds.filter((id): id is string => typeof id === 'string')
        : [],
      coveredDemandItemIds: [],
      missingDemandItemIds: [],
      duplicateDemandItemIds: [],
      hasUnknownCostTerms: Boolean(snapshot?.combination?.hasUnknownCostTerms),
      warnings: nextWarnings,
    },
  };
};

const isPlainRecord = (v: unknown): v is Record<string, unknown> =>
  Boolean(v) && typeof v === 'object' && !Array.isArray(v);

const isNonEmptyString = (v: unknown): v is string =>
  typeof v === 'string' && v.trim().length > 0;

const isOptionalNullableString = (v: unknown): boolean =>
  v === undefined || v === null || typeof v === 'string';

const isOptionalStringArray = (v: unknown): boolean =>
  v === undefined || (Array.isArray(v) && v.every((item) => typeof item === 'string'));

/** 报价与比价货币最小单位精度：与数据库 CHECK (minor_unit BETWEEN 0 AND 4) 及发布校验严格对齐 */
const isValidMinorUnit = (v: unknown): v is number =>
  typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 4;

const isNullableValidMinor = (v: unknown): boolean =>
  v === null || (typeof v === 'string' && tryParseMinorBigInt(v) !== null);

const isOptionalNullableValidMinor = (v: unknown): boolean =>
  v === undefined || isNullableValidMinor(v);

const isValidSafeVersionInt = (v: unknown): boolean =>
  v === undefined || (typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 999_999_999);

/** 检测冻结快照重演前后是否存在数据篡改或精度/金额自相矛盾（一旦矛盾，排名与组合结论共同失效） */
const hasFrozenSnapshotArithmeticContradiction = (
  original: ComparisonEvaluationResponse,
  replayed: ComparisonEvaluationResponse,
  resolvedCalcRuleVersion?: string,
): boolean => {
  const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const containsFormattedAmount = (text: string, decimalStr: string): boolean => {
    const re = new RegExp(`(?:^|[^0-9.])${escapeRegExp(decimalStr)}(?=$|[^0-9.])`);
    return re.test(text);
  };

  // 1) 逐列逐格检查：
  //    - 原冻结行合价 / 组价与当前 col.lines 重演结果不一致（如篡改必配费金额或主机金额）；
  //    - 原冻结 displayText 明显属于其他 minorUnit（0..4），而列 minorUnit 被篡改为不同合法精度（如 2 -> 4 把 70,000 变 700）。
  const colByVer = new Map(original.columns.map((c) => [c.proposalVersionId, c]));
  const replayedRowById = new Map(replayed.targetItems.map((r) => [r.projectItemId, r]));
  for (const origRow of original.targetItems) {
    const repRow = replayedRowById.get(origRow.projectItemId);
    for (const [verId, origCell] of Object.entries(origRow.cellsByVersionId ?? {})) {
      if (!origCell) continue;
      const col = colByVer.get(verId);
      if (!col) continue;
      const repCell = repRow?.cellsByVersionId?.[verId];

      // 1a) 精度一致性检查（同时覆盖已评估与 not_evaluated 快照）
      const origLineMinor = tryParseMinorBigInt(origCell.lineTotalMinor);
      if (
        origLineMinor !== null &&
        origLineMinor > 0n &&
        typeof origCell.displayText === 'string' &&
        origCell.displayText.trim().length > 0
      ) {
        const expectedAtColUnit = formatMinorToDecimal(origLineMinor, col.minorUnit);
        if (!containsFormattedAmount(origCell.displayText, expectedAtColUnit)) {
          for (let otherUnit = 0; otherUnit <= 4; otherUnit += 1) {
            if (otherUnit === col.minorUnit) continue;
            const altText = formatMinorToDecimal(origLineMinor, otherUnit);
            if (containsFormattedAmount(origCell.displayText, altText)) {
              return true;
            }
          }
        }
      }

      // 1b) 冻结组价/主机合价一致性检查：
      //     - 同 ID 行自身合价与当前 col.lines 不符 -> 直接判矛盾；
      //     - 原冻结与重演均存在明确 groupTotalMinor 且数值不同时，仅允许「旧版 v2.3 白名单快照且原组价严格等于 v2.3 历史口径」的合法跨版本演进（严禁 v2.4/v2.5 借此放行）
      const repLinesById = new Map((repCell?.lines ?? []).map((cl) => [cl.quoteLineId, cl]));
      const colLinesById = new Map(col.lines.map((l) => [l.id, l]));
      const isLegacyRuleVersion = isLegacyV23RuleVersion(resolvedCalcRuleVersion ?? original.calcRuleVersion);
      for (const origLn of origCell.lines ?? []) {
        const repLn = repLinesById.get(origLn.quoteLineId);
        if (!repLn) continue;
        const origSelf = tryParseMinorBigInt(origLn.lineTotalMinor);
        const repSelf = tryParseMinorBigInt(repLn.lineTotalMinor);
        if (origSelf !== null && repSelf !== null && origSelf !== repSelf) {
          return true;
        }
        const origGroup = tryParseMinorBigInt(origLn.groupTotalMinor);
        const repGroup = tryParseMinorBigInt(repLn.groupTotalMinor);
        if (origGroup !== null && repGroup !== null && origGroup !== repGroup) {
          const fullHost = colLinesById.get(origLn.quoteLineId);
          const legacyV23Group =
            isLegacyRuleVersion && fullHost
              ? computeLegacyV23GroupTotalMinor(fullHost, col.lines)
              : null;
          if (legacyV23Group === null || origGroup !== legacyV23Group) {
            return true;
          }
        }
      }
    }
  }

  // 2) 组合分币种合计与折算总额的精确标度等价性校验（同时拦截必配费金额被篡改与列 minorUnit 被篡改）
  const origComb = original.combination;
  const repComb = replayed.combination;
  if (
    origComb.isCombinationValid &&
    Array.isArray(origComb.totalsByCurrency) &&
    origComb.totalsByCurrency.length > 0 &&
    repComb.isCombinationValid
  ) {
    if (origComb.totalsByCurrency.length !== repComb.totalsByCurrency.length) {
      return true;
    }
    const repByCur = new Map(repComb.totalsByCurrency.map((b) => [b.currency, b]));
    for (const origBucket of origComb.totalsByCurrency) {
      if (!isPlainRecord(origBucket)) return true;
      const cur = typeof origBucket.currency === 'string' ? origBucket.currency : '';
      const origMinor = tryParseMinorBigInt(origBucket.totalMinor);
      const origUnit = origBucket.minorUnit;
      const repBucket = repByCur.get(cur);
      if (!repBucket || origMinor === null || !isValidMinorUnit(origUnit)) return true;
      const repMinor = tryParseMinorBigInt(repBucket.totalMinor);
      if (repMinor === null) return true;
      const maxUnit = Math.max(origUnit, repBucket.minorUnit);
      if (
        scaleMinorBigInt(origMinor, origUnit, maxUnit) !==
        scaleMinorBigInt(repMinor, repBucket.minorUnit, maxUnit)
      ) {
        return true;
      }
    }
    const origConv = tryParseMinorBigInt(origComb.convertedTotalMinor);
    const repConv = tryParseMinorBigInt(repComb.convertedTotalMinor);
    if (
      origConv !== null &&
      repConv !== null &&
      origComb.comparisonCurrency === repComb.comparisonCurrency
    ) {
      const maxUnit = Math.max(origComb.minorUnit, repComb.minorUnit);
      if (
        scaleMinorBigInt(origConv, origComb.minorUnit, maxUnit) !==
        scaleMinorBigInt(repConv, repComb.minorUnit, maxUnit)
      ) {
        return true;
      }
    }
  }

  return false;
};

const isStructurallyValidSnapshotForReplay = (snapshot: unknown): snapshot is ComparisonEvaluationResponse => {
  if (!isPlainRecord(snapshot)) return false;
  if (
    snapshot.calcRuleVersion !== undefined &&
    (typeof snapshot.calcRuleVersion !== 'string' || !isKnownCalcRuleVersion(snapshot.calcRuleVersion))
  ) {
    return false;
  }
  if (typeof snapshot.scopeMode !== 'string' || !isComparisonScopeMode(snapshot.scopeMode)) {
    return false;
  }
  if (!Array.isArray(snapshot.columns) || !Array.isArray(snapshot.targetItems)) return false;
  if (snapshot.extraRows !== undefined) {
    if (!Array.isArray(snapshot.extraRows)) return false;
    for (const ex of snapshot.extraRows) {
      if (!isPlainRecord(ex)) return false;
      if (
        typeof ex.proposalVersionId !== 'string' ||
        typeof ex.quoteLineId !== 'string' ||
        typeof ex.supplierItemName !== 'string' ||
        !isOptionalNullableString(ex.supplierSpecText) ||
        !isOptionalNullableString(ex.quantityRaw) ||
        !isOptionalNullableValidMinor(ex.amountMinor) ||
        (ex.minorUnit !== undefined && !isValidMinorUnit(ex.minorUnit))
      ) {
        return false;
      }
    }
  }
  if (snapshot.referenceItems !== undefined) {
    if (!Array.isArray(snapshot.referenceItems)) return false;
    for (const ref of snapshot.referenceItems) {
      if (!isPlainRecord(ref)) return false;
      if (
        typeof ref.projectItemId !== 'string' ||
        typeof ref.itemCode !== 'string' ||
        typeof ref.name !== 'string' ||
        typeof ref.itemKind !== 'string' ||
        !isItemKind(ref.itemKind) ||
        !isOptionalNullableString(ref.quantityRaw) ||
        !isOptionalNullableString(ref.quantityNum) ||
        !isOptionalNullableString(ref.unit) ||
        !isOptionalNullableString(ref.currentRevisionId)
      ) {
        return false;
      }
    }
  }
  if (!isOptionalStringArray(snapshot.inactiveVersionIds)) {
    return false;
  }
  if (snapshot.referenceRevisionChangedByVer !== undefined) {
    if (!isPlainRecord(snapshot.referenceRevisionChangedByVer)) return false;
    for (const val of Object.values(snapshot.referenceRevisionChangedByVer)) {
      if (!Array.isArray(val) || !val.every((x) => typeof x === 'string')) return false;
    }
  }
  if (snapshot.quotedInquiryQuantitiesByVer !== undefined) {
    if (!isPlainRecord(snapshot.quotedInquiryQuantitiesByVer)) return false;
    for (const verMap of Object.values(snapshot.quotedInquiryQuantitiesByVer)) {
      if (!isPlainRecord(verMap)) return false;
      for (const qVal of Object.values(verMap)) {
        if (!isOptionalNullableString(qVal)) return false;
      }
    }
  }
  if (!isPlainRecord(snapshot.combination)) return false;
  const comb = snapshot.combination;
  if (
    !Array.isArray(comb.selectedLineIds) ||
    !comb.selectedLineIds.every((id) => typeof id === 'string') ||
    typeof comb.comparisonCurrency !== 'string' ||
    !isValidMinorUnit(comb.minorUnit) ||
    !isOptionalNullableValidMinor(comb.convertedTotalMinor)
  ) {
    return false;
  }
  for (const col of snapshot.columns) {
    if (!isPlainRecord(col)) return false;
    if (
      !isNonEmptyString(col.proposalVersionId) ||
      !isNonEmptyString(col.proposalId) ||
      !isNonEmptyString(col.supplierId) ||
      !isNonEmptyString(col.invitationId) ||
      !isNonEmptyString(col.supplierName) ||
      !isNonEmptyString(col.currency) ||
      !isValidMinorUnit(col.minorUnit) ||
      !isValidSafeVersionInt(col.supplierVersionNo) ||
      !isValidSafeVersionInt(col.entryRevision) ||
      !isPlainRecord(col.completeness) ||
      !isOptionalNullableValidMinor(col.coverTotalMinor) ||
      !isOptionalNullableValidMinor(col.computedLinesTotalMinor) ||
      !isOptionalStringArray(col.scopeItemIdsAtQuoteTime) ||
      !isOptionalStringArray(col.currentScopeItemIds) ||
      !isOptionalStringArray(col.appendedItemIds) ||
      (col.commercialConditions !== undefined &&
        col.commercialConditions !== null &&
        (!Array.isArray(col.commercialConditions) ||
          !col.commercialConditions.every((cond) => isPlainRecord(cond)))) ||
      (col.commercialTerms !== undefined &&
        col.commercialTerms !== null &&
        (!isPlainRecord(col.commercialTerms) ||
          !Object.values(col.commercialTerms).every((v) => isOptionalNullableString(v)))) ||
      !Array.isArray(col.lines)
    ) {
      return false;
    }
    for (const ln of col.lines) {
      if (!isPlainRecord(ln)) return false;
      const isSeparateFee = ln.pricingRole === 'separate_fee';
      if (
        !isNonEmptyString(ln.id) ||
        typeof ln.lineNo !== 'number' ||
        !Number.isFinite(ln.lineNo) ||
        typeof ln.responseType !== 'string' ||
        !isQuoteResponseType(ln.responseType) ||
        typeof ln.pricingRole !== 'string' ||
        !isQuotePricingRole(ln.pricingRole) ||
        (isSeparateFee
          ? typeof ln.feeBindingMode !== 'string' || !isFeeBindingMode(ln.feeBindingMode)
          : ln.feeBindingMode !== undefined &&
            (typeof ln.feeBindingMode !== 'string' || !isFeeBindingMode(ln.feeBindingMode))) ||
        (ln.deviationLevel !== undefined &&
          (typeof ln.deviationLevel !== 'string' || !isDeviationLevel(ln.deviationLevel))) ||
        (ln.recordedLevel !== undefined &&
          (typeof ln.recordedLevel !== 'string' || !isDeviationLevel(ln.recordedLevel))) ||
        (ln.wholeOfferIssueLevel !== undefined &&
          ln.wholeOfferIssueLevel !== null &&
          (typeof ln.wholeOfferIssueLevel !== 'string' ||
            !isDeviationLevel(ln.wholeOfferIssueLevel))) ||
        (ln.ownIssueLevel !== undefined &&
          ln.ownIssueLevel !== null &&
          (typeof ln.ownIssueLevel !== 'string' || !isDeviationLevel(ln.ownIssueLevel))) ||
        typeof ln.supplierItemName !== 'string' ||
        !isOptionalNullableString(ln.supplierSpecText) ||
        !isOptionalNullableString(ln.quantityRaw) ||
        !isOptionalNullableString(ln.quantityNum) ||
        !isOptionalNullableString(ln.unit) ||
        !isOptionalNullableString(ln.unitPriceDecimal) ||
        !isOptionalNullableString(ln.techNote) ||
        !isOptionalNullableString(ln.deviationNote) ||
        !isOptionalNullableString(ln.conditionNote) ||
        !isOptionalNullableString(ln.sourcePageRef) ||
        !isOptionalNullableString(ln.requiredWithQuoteLineId) ||
        !isOptionalNullableString(ln.includedInQuoteLineId) ||
        !isOptionalNullableString(ln.accessoryParentCode) ||
        !isOptionalStringArray(ln.groupCodes) ||
        !isOptionalStringArray(ln.groupItemIds) ||
        (ln.parentLineNo !== undefined &&
          ln.parentLineNo !== null &&
          (typeof ln.parentLineNo !== 'number' || !Number.isInteger(ln.parentLineNo) || ln.parentLineNo <= 0)) ||
        !('supplierLineTotalMinor' in ln) ||
        !isNullableValidMinor(ln.supplierLineTotalMinor) ||
        !isOptionalNullableValidMinor(ln.computedLineTotalMinor) ||
        !Array.isArray(ln.itemLinks)
      ) {
        return false;
      }
      for (const lk of ln.itemLinks) {
        if (!isPlainRecord(lk)) return false;
        if (
          typeof lk.projectItemId !== 'string' ||
          typeof lk.coverageRole !== 'string' ||
          !isCoverageRole(lk.coverageRole) ||
          !isOptionalNullableString(lk.itemCode) ||
          !isOptionalNullableString(lk.offeredQtyRaw) ||
          !isOptionalNullableString(lk.offeredQtyNum) ||
          !isOptionalNullableString(lk.offeredUnit)
        ) {
          return false;
        }
      }
    }
  }
  for (const row of snapshot.targetItems) {
    if (!isPlainRecord(row)) return false;
    if (
      typeof row.projectItemId !== 'string' ||
      typeof row.itemCode !== 'string' ||
      typeof row.name !== 'string' ||
      typeof row.itemKind !== 'string' ||
      !isItemKind(row.itemKind) ||
      !isOptionalNullableString(row.modelSpec) ||
      !isOptionalNullableString(row.quantityRaw) ||
      !isOptionalNullableString(row.quantityNum) ||
      !isOptionalNullableString(row.unit) ||
      !isOptionalNullableString(row.categoryPath) ||
      !isOptionalNullableString(row.packageName) ||
      !isOptionalNullableString(row.currentRevisionId) ||
      !isOptionalStringArray(row.lowestVersionIds) ||
      !isOptionalStringArray(row.requiredChildIds) ||
      !isPlainRecord(row.cellsByVersionId)
    ) {
      return false;
    }
    for (const cell of Object.values(row.cellsByVersionId)) {
      if (cell === null || cell === undefined) continue;
      if (!isPlainRecord(cell)) return false;
      if (cell.lines !== undefined && (!Array.isArray(cell.lines) || !cell.lines.every((l) => isPlainRecord(l)))) {
        return false;
      }
      if (!isOptionalNullableString(cell.exclusionReason)) return false;
      if (!isOptionalNullableString(cell.priceExclusionReason)) return false;
      if (!isOptionalNullableValidMinor(cell.rankAmountMinor)) return false;
      if (
        cell.rank !== undefined &&
        (typeof cell.rank !== 'number' || !Number.isInteger(cell.rank) || cell.rank <= 0)
      ) {
        return false;
      }
      if (!isOptionalNullableString(cell.missingRequiredChildNote)) return false;
      if (!isOptionalStringArray(cell.combinationBlockers)) return false;
      if (!isOptionalStringArray(cell.awardBlockers)) return false;
      if (cell.riskFlags !== undefined) {
        if (
          !Array.isArray(cell.riskFlags) ||
          !cell.riskFlags.every(
            (f) =>
              isPlainRecord(f) &&
              typeof f.code === 'string' &&
              (f.severity === 'red' || f.severity === 'yellow' || f.severity === 'info') &&
              typeof f.label === 'string',
          )
        ) {
          return false;
        }
      }
    }
  }
  return true;
};

export function normalizeLegacyComparisonSnapshot(
  snapshot: ComparisonEvaluationResponse,
  options?: NormalizeSnapshotOptions,
): ComparisonEvaluationResponse {
  try {
    if (!isStructurallyValidSnapshotForReplay(snapshot)) {
      return buildCorruptedSnapshotFallback(
        snapshot,
        '历史冻结快照数据结构损坏，无法完成口径重演，原有效结论已失效',
      );
    }
    const rawSnapshotRuleVersion =
      typeof snapshot.calcRuleVersion === 'string' && snapshot.calcRuleVersion.trim().length > 0
        ? snapshot.calcRuleVersion.trim()
        : undefined;
    const rawFallbackRuleVersion =
      typeof options?.fallbackCalcRuleVersion === 'string' &&
      options.fallbackCalcRuleVersion.trim().length > 0
        ? options.fallbackCalcRuleVersion.trim()
        : undefined;
    const resolvedCalcRuleVersion = rawSnapshotRuleVersion ?? rawFallbackRuleVersion;
    if (!resolvedCalcRuleVersion || !isKnownCalcRuleVersion(resolvedCalcRuleVersion)) {
      return buildCorruptedSnapshotFallback(
        snapshot,
        '历史冻结快照缺少或包含未知计算口径版本，已停止自动重算，原有效结论已失效',
      );
    }
    const hasEmptyBackingLines =
      snapshot.columns.length > 0 && snapshot.columns.every((col) => col.lines.length === 0);
    if (snapshot.columns.length === 0 || snapshot.targetItems.length === 0 || hasEmptyBackingLines) {
      // 即使组合未标成立，只要原矩阵或组合残留无依据的价格/最低价/匹配行/附件行而底层报价行全空，同样降级为安全失效结果，防止残留虚假 64,000 与 [最低]
      const hasUnbackedMatrixClaims =
        hasEmptyBackingLines &&
        (snapshot.combination.convertedTotalMinor != null ||
          (snapshot.extraRows?.length ?? 0) > 0 ||
          snapshot.targetItems.some(
            (row) =>
              (row.lowestVersionIds?.length ?? 0) > 0 ||
              Object.values(row.cellsByVersionId).some(
                (cell) =>
                  cell &&
                  ((cell.matchingLineIds?.length ?? 0) > 0 ||
                    (cell.lines?.length ?? 0) > 0 ||
                    cell.lineTotalMinor != null ||
                    cell.comparableMinor != null),
              ),
          ));
      if (
        snapshot.combination.isCombinationValid ||
        snapshot.combination.convertedTotalMinor != null ||
        hasUnbackedMatrixClaims
      ) {
        return buildCorruptedSnapshotFallback(
          snapshot,
          '历史冻结快照缺少比价列、目标设备或报价明细依据，原价格排名与组合结论已失效',
        );
      }
      return snapshot;
    }

    const originalRowsByItemId = new Map<string, ComparisonMatrixRow>(
      snapshot.targetItems.map((row) => [row.projectItemId, row]),
    );

    const targetItems: TargetItemEvalInput[] = snapshot.targetItems.map((row) => ({
      projectItemId: row.projectItemId,
      parentId: row.parentId ?? null,
      ...(row.depth !== undefined ? { depth: row.depth } : {}),
      ...(row.contextOnly !== undefined ? { contextOnly: row.contextOnly } : {}),
      ...(row.inactive !== undefined ? { inactive: row.inactive } : {}),
      ...(row.requiredChildIds?.length ? { requiredChildIds: row.requiredChildIds } : {}),
      itemCode: row.itemCode,
      itemKind: row.itemKind,
      ...(row.itemRole !== undefined ? { itemRole: row.itemRole } : {}),
      ...(row.assemblyGroup !== undefined ? { assemblyGroup: row.assemblyGroup } : {}),
      name: row.name,
      modelSpec: row.modelSpec ?? null,
      quantityRaw: row.quantityRaw ?? null,
      quantityNum: row.quantityNum ?? null,
      unit: row.unit ?? null,
      categoryPath: row.categoryPath ?? null,
      packageName: row.packageName ?? null,
      currentRevisionId: row.currentRevisionId ?? null,
      currentRevisionNo: row.currentRevisionNo,
    }));

    const refSnapshots = Array.isArray(snapshot.referenceItems) ? snapshot.referenceItems : [];
    const allProjectItems: TargetItemEvalInput[] | undefined =
      refSnapshots.length > 0
        ? [
            ...targetItems,
            ...refSnapshots.map(
              (ref): TargetItemEvalInput => ({
                projectItemId: ref.projectItemId,
                parentId: null,
                inactive: ref.inactive,
                itemCode: ref.itemCode,
                itemKind: ref.itemKind,
                ...(ref.itemRole !== undefined ? { itemRole: ref.itemRole } : {}),
                ...(ref.assemblyGroup !== undefined ? { assemblyGroup: ref.assemblyGroup } : {}),
                name: ref.name,
                modelSpec: null,
                quantityRaw: ref.quantityRaw ?? null,
                quantityNum: ref.quantityNum ?? null,
                unit: ref.unit ?? null,
                categoryPath: null,
                packageName: null,
                currentRevisionId: ref.currentRevisionId ?? null,
                currentRevisionNo: ref.currentRevisionNo,
              }),
            ),
          ]
        : undefined;

    const inactiveVerSet = new Set<string>(snapshot.inactiveVersionIds ?? []);
    const columnMetaByVersionId: Record<string, ColumnScopeMeta> = {};
    for (const col of snapshot.columns) {
      const scopeRevisionByItemId: Record<string, string> = {};
      const listChanges: NonNullable<ColumnScopeMeta['listChanges']> = {};
      const currentScopeSet = new Set<string>(col.currentScopeItemIds ?? []);
      const appendedSet = new Set<string>(col.appendedItemIds ?? []);
      const atQuoteSet = new Set<string>(col.scopeItemIdsAtQuoteTime ?? []);
      const refChangedSet = new Set<string>(
        snapshot.referenceRevisionChangedByVer?.[col.proposalVersionId] ?? [],
      );

      for (const itemId of atQuoteSet) {
        scopeRevisionByItemId[itemId] = '__frozen_in_scope__';
      }
      for (const ref of refSnapshots) {
        if (!atQuoteSet.has(ref.projectItemId)) continue;
        if (refChangedSet.has(ref.projectItemId)) {
          scopeRevisionByItemId[ref.projectItemId] = '__frozen_stale_revision__';
        } else if (ref.currentRevisionId) {
          scopeRevisionByItemId[ref.projectItemId] = ref.currentRevisionId;
        } else {
          scopeRevisionByItemId[ref.projectItemId] = '__frozen_in_scope__';
        }
      }
      for (const row of snapshot.targetItems) {
        const origCell = row.cellsByVersionId?.[col.proposalVersionId];
        if (!origCell) continue;
        if (origCell.inCurrentScope) currentScopeSet.add(row.projectItemId);
        if (origCell.isAppended) appendedSet.add(row.projectItemId);
        if (!origCell.inScopeAtQuoteTime) continue;
        if (snapshot.calcRuleVersion === 'v2.5' && origCell.riskFlags?.some(
          (flag) => flag.code === 'REQUIREMENT_CHANGED' && flag.label === '已让重报',
        )) listChanges[row.projectItemId] = { requoteSent: true };
        if (origCell.requirementChangedSinceScope) {
          scopeRevisionByItemId[row.projectItemId] = '__frozen_stale_revision__';
        } else if (row.currentRevisionId) {
          scopeRevisionByItemId[row.projectItemId] = row.currentRevisionId;
        } else {
          scopeRevisionByItemId[row.projectItemId] = '__frozen_in_scope__';
        }
      }
      const savedQuotedQtys = snapshot.quotedInquiryQuantitiesByVer?.[col.proposalVersionId];
      columnMetaByVersionId[col.proposalVersionId] = {
        ...(inactiveVerSet.has(col.proposalVersionId) ? { inactive: true } : {}),
        scopeRevisionByItemId,
        listChanges,
        // 冻结快照中修订变化已由 scopeRevisionByItemId 精确还原；此处同步还原 quoted 与 current 单厂询价数量，避免 itemChangeLabel 误判数量变动
        ...(savedQuotedQtys
          ? {
              quotedInquiryQuantities: { ...savedQuotedQtys },
              currentInquiryQuantities: { ...savedQuotedQtys },
            }
          : {}),
        currentScopeItemIds: Array.from(currentScopeSet),
        appendedItemIds: Array.from(appendedSet),
        commercialConditions: col.commercialConditions ?? [],
        commercialTerms: col.commercialTerms ?? {},
      };
    }

    const savedSelectedIds =
      snapshot.combination &&
      snapshot.combination.status !== 'not_evaluated' &&
      Array.isArray(snapshot.combination.selectedLineIds)
        ? snapshot.combination.selectedLineIds
        : [];

    // 兼容存量未落库 fullProject 字段的旧版全项目快照（custom_items 且原 extraRows 明确保留了非筛选专属行如停用设备配套/未关联设备）：
    // 依据冻结快照自身留存的 extraRows 证据还原 fullProject，绝不把 96,000 全项目旧快照静默砍成 64,000
    let effectiveFullProject = snapshot.fullProject;
    if (effectiveFullProject === undefined && snapshot.scopeMode === 'custom_items' && Array.isArray(snapshot.extraRows) && snapshot.extraRows.length > 0) {
      const targetCodeSet = new Set<string>(
        snapshot.targetItems
          .filter((r) => r.itemKind === 'demand' && !r.contextOnly)
          .map((r) => r.itemCode?.trim())
          .filter((c): c is string => Boolean(c)),
      );
      const lineByVerAndId = new Map<string, QuoteLineDto>();
      for (const col of snapshot.columns) {
        for (const ln of col.lines) {
          lineByVerAndId.set(`${col.proposalVersionId}::${ln.id}`, ln);
        }
      }
      const hasFullProjectOnlyExtraRow = snapshot.extraRows.some((ex) => {
        const ln = lineByVerAndId.get(`${ex.proposalVersionId}::${ex.quoteLineId}`);
        if (!ln || ln.itemLinks.length > 0) return false;
        const meta = getLineContractMeta(ln);
        if (meta.partKind === 'accessory' && meta.parentLineNo === undefined) {
          const parentCode = ln.accessoryParentCode?.trim() ?? '';
          return parentCode.length > 0 && !targetCodeSet.has(parentCode);
        }
        const isCommercialCharge = ln.pricingRole === 'separate_fee' || ln.pricingRole === 'discount';
        return !isCommercialCharge;
      });
      if (hasFullProjectOnlyExtraRow) {
        effectiveFullProject = true;
      }
    }

    const replayed = evaluateComparisonMatrix({
      fullProject: effectiveFullProject,
      scopeMode: snapshot.scopeMode,
      targetItems,
      allProjectItems,
      columns: snapshot.columns,
      columnMetaByVersionId,
      selectedLines: savedSelectedIds.map((quoteLineId) => ({ quoteLineId })),
      comparisonCurrency: snapshot.combination?.comparisonCurrency ?? 'CNY',
      minorUnit: snapshot.combination?.minorUnit ?? 2,
      exchangeRates: readExchangeRatesSafely(options?.exchangeRates),
      frozenSnapshotContext: {
        originalRowsByItemId,
        originalCombination: snapshot.combination,
        originalCalcRuleVersion: resolvedCalcRuleVersion,
      },
      evaluatedAtOverride: snapshot.evaluatedAt,
    });
    if (hasFrozenSnapshotArithmeticContradiction(snapshot, replayed, resolvedCalcRuleVersion)) {
      return buildCorruptedSnapshotFallback(
        snapshot,
        '历史冻结快照金额或精度与原始冻结依据不一致，原价格排名与组合结论已失效',
      );
    }
    return replayed;
  } catch {
    return buildCorruptedSnapshotFallback(
      snapshot,
      '历史冻结快照重演异常，原价格排名与组合结论已失效',
    );
  }
}

/** 批量列表/总览统计专用隔离重演：单份损坏或畸形汇率历史快照仅自身判失效，绝不拖垮整个项目列表或总览 */
export function safeReplayLegacyScenarioValid(
  rawSnapshot: unknown,
  rawExchangeRates: unknown,
  fallbackCalcRuleVersion?: string | null,
): boolean {
  try {
    if (!rawSnapshot || typeof rawSnapshot !== 'object') return false;
    const replayed = normalizeLegacyComparisonSnapshot(
      rawSnapshot as ComparisonEvaluationResponse,
      {
        exchangeRates: readExchangeRatesSafely(rawExchangeRates),
        fallbackCalcRuleVersion,
      },
    );
    return Boolean(replayed?.combination?.isCombinationValid);
  } catch {
    return false;
  }
}
