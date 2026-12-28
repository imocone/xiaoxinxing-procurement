import {
  isCommercialConditionRuleType,
  isDocumentPurpose,
  tryParseMinorBigInt,
  type CommercialConditionRule,
  type DocumentPurpose,
  type FeeBindingMode,
  type QuoteLineDto,
  type QuoteLineInput,
} from '@shared/api.interface';
import type { QuoteOrigin } from '@shared/review';

export type QuotePartKind = NonNullable<QuoteOrigin['partKind']>;
export type ManualPartKind = 'split' | 'accessory';
export type QuoteCostMode = NonNullable<QuoteOrigin['costMode']>;

export interface QuoteLineContract extends QuoteLineDto {
  accessoryParentCode?: string;
  groupCodes?: string[];
  groupItemIds?: string[];
  parentLineNo?: number;
  partKind?: QuotePartKind;
  costMode?: QuoteCostMode;
}

export interface VersionIntegrityContract {
  integrityHold?: string;
}

export function readIntegrityHold(
  target: object | null | undefined,
): string | undefined {
  if (!target) return undefined;
  const raw = (target as VersionIntegrityContract).integrityHold;
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  return trimmed || undefined;
}

export function readLineGroupCodes(
  line: QuoteLineDto | undefined,
  origin?: QuoteOrigin,
): string[] {
  const fromLine = (line as QuoteLineContract | undefined)?.groupCodes;
  const source =
    Array.isArray(fromLine) && fromLine.length > 0
      ? fromLine
      : origin?.groupCodes;
  if (!Array.isArray(source) || source.length === 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const code of source) {
    const trimmed = String(code ?? '').trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
}

export const PART_KIND_LABELS: Record<QuotePartKind, string> = {
  split: '厂家分解',
  accessory: '厂家配套',
  outside: '厂家多报',
};

export const partChipClass = (kind?: QuotePartKind) =>
  kind === 'outside' ? 'supplier-origin origin-outside' :
  kind === 'accessory' ? 'supplier-origin origin-accessory' : 'supplier-origin origin-split';

export const COST_MODE_LABELS: Record<QuoteCostMode, string> = {
  included: '已含',
  additional: '另计',
  optional: '可选',
  unknown: '计费待确认',
};

export const costChipClass = (costMode?: string): string => {
  if (costMode === 'included') {
    return 'inline-flex items-center rounded border border-emerald-200 bg-emerald-50 px-1.5 py-0 text-xs text-emerald-700';
  }
  if (costMode === 'unknown') {
    return 'inline-flex items-center rounded border border-amber-200 bg-amber-50 px-1.5 py-0 text-xs text-amber-800';
  }
  return 'inline-flex items-center rounded border border-zinc-200 bg-zinc-50 px-1.5 py-0 text-xs text-zinc-600';
};

export interface OriginHierarchyMeta {
  partKind?: QuotePartKind;
  partLabel: string;
  costMode?: QuoteCostMode;
  costLabel: string;
  isOutside: boolean;
  parentLineNo?: number;
  order?: number;
}

export function originHierarchyMeta(
  origin: QuoteOrigin | undefined,
  line?: QuoteLineDto,
): OriginHierarchyMeta {
  const ext = line as QuoteLineContract | undefined;
  const isStandaloneOutOfList =
    ext?.partKind === 'outside' ||
    origin?.partKind === 'outside' ||
    Boolean(
      origin &&
        (origin.kind === 'extra' || origin.kind === 'previous') &&
        !origin.groupCodes?.length &&
        !origin.parentLineNo &&
        !origin.accessoryParentCode &&
        !origin.partKind,
    ) ||
    Boolean(
      line &&
        !origin &&
        !line.itemLinks.length &&
        !line.groupCodes?.length &&
        !line.groupItemIds?.length &&
        !line.requiredWithQuoteLineId &&
        !line.includedInQuoteLineId &&
        !line.accessoryParentCode &&
        !ext?.parentLineNo &&
        !ext?.partKind &&
        line.responseType === 'offered' &&
        ['single_item', 'free_of_charge'].includes(line.pricingRole),
    );
  const partKind: QuotePartKind | undefined =
    ext?.partKind === 'split' || ext?.partKind === 'accessory'
      ? ext.partKind
      : origin?.partKind === 'split' || origin?.partKind === 'accessory'
        ? origin.partKind
        : isStandaloneOutOfList
          ? 'outside'
          : undefined;
  const costMode: QuoteCostMode | undefined =
    ext?.costMode === 'included' ||
    ext?.costMode === 'additional' ||
    ext?.costMode === 'optional' ||
    ext?.costMode === 'unknown'
      ? ext.costMode
      : origin?.costMode;
  const parentLineNo: number | undefined =
    typeof ext?.parentLineNo === 'number' &&
    Number.isInteger(ext.parentLineNo) &&
    ext.parentLineNo > 0
      ? ext.parentLineNo
      : origin?.parentLineNo;
  return {
    partKind,
    partLabel: partKind === 'accessory' && !parentLineNo
      ? ((line?.accessoryParentCode ?? origin?.accessoryParentCode)
          ? '厂家配套' : '配套待归属')
      : partKind ? PART_KIND_LABELS[partKind] : '',
    costMode,
    costLabel: costMode ? COST_MODE_LABELS[costMode] : '',
    isOutside: partKind === 'outside',
    parentLineNo,
    order: origin?.order,
  };
}

export interface QuoteLineTreeNode<T extends { id: string; lineNo: number }> {
  line: T;
  origin?: QuoteOrigin;
  depth: number;
  children: QuoteLineTreeNode<T>[];
  descendantCount: number;
  parentLineNo?: number;
}

export interface QuoteLineHierarchy<T extends { id: string; lineNo: number }> {
  hasHierarchy: boolean;
  roots: QuoteLineTreeNode<T>[];
  outside: Array<{ line: T; origin?: QuoteOrigin }>;
  ancestorsByLineId: Map<string, string[]>;
  childrenCountByLineId: Map<string, number>;
}

/**
 * Organize quote lines by `origin.parentLineNo` while keeping `partKind === 'outside'`
 * in a dedicated visible section and gracefully degrading to flat lines when no hierarchy exists.
 */
export function buildQuoteLineHierarchy<
  T extends {
    id: string;
    lineNo: number;
    parentLineNo?: number;
    partKind?: QuotePartKind;
    costMode?: QuoteCostMode;
  },
>(
  sortedLines: readonly T[],
  origins: Record<string, QuoteOrigin> | undefined,
): QuoteLineHierarchy<T> {
  const ancestorsByLineId = new Map<string, string[]>();
  const childrenCountByLineId = new Map<string, number>();

  const readParentNo = (line: T): number | undefined => {
    const own = line.parentLineNo;
    if (typeof own === 'number' && Number.isInteger(own) && own > 0) return own;
    return origins?.[line.id]?.parentLineNo;
  };
  const readPartKind = (line: T): QuotePartKind | undefined =>
    line.partKind ?? origins?.[line.id]?.partKind;

  const hasAnyMeta =
    Boolean(origins) ||
    sortedLines.some(
      (l: T) => l.parentLineNo !== undefined || l.partKind !== undefined || l.costMode !== undefined,
    );

  if (!hasAnyMeta) {
    return {
      hasHierarchy: false,
      roots: sortedLines.map((line: T) => ({
        line,
        origin: undefined,
        depth: 0,
        children: [],
        descendantCount: 0,
      })),
      outside: [],
      ancestorsByLineId,
      childrenCountByLineId,
    };
  }

  const byLineNo = new Map<number, T>();
  for (const line of sortedLines) {
    byLineNo.set(line.lineNo, line);
  }

  const outside: Array<{ line: T; origin?: QuoteOrigin }> = [];
  const childMap = new Map<number, T[]>();
  const rootLines: T[] = [];
  let hasHierarchy = false;

  const isValidParent = (line: T, parentNo: number): boolean => {
    if (!byLineNo.has(parentNo) || parentNo === line.lineNo) return false;
    const seen = new Set<number>([line.lineNo]);
    let cur: number | undefined = parentNo;
    while (cur !== undefined) {
      if (seen.has(cur)) return false;
      seen.add(cur);
      const node = byLineNo.get(cur);
      if (!node) return false;
      if (readPartKind(node) === 'outside') return false;
      cur = readParentNo(node);
    }
    return true;
  };

  for (const line of sortedLines) {
    const origin = origins?.[line.id];
    const partKind = readPartKind(line);
    const parentNo = readParentNo(line);
    if (partKind === 'outside') {
      hasHierarchy = true;
      outside.push({ line, origin });
      continue;
    }
    if (parentNo && isValidParent(line, parentNo)) {
      hasHierarchy = true;
      const list = childMap.get(parentNo) ?? [];
      list.push(line);
      childMap.set(parentNo, list);
      continue;
    }
    if (partKind) {
      hasHierarchy = true;
    }
    rootLines.push(line);
  }

  const buildNode = (
    line: T,
    depth: number,
    ancestors: string[],
  ): QuoteLineTreeNode<T> => {
    ancestorsByLineId.set(line.id, ancestors);
    const origin = origins?.[line.id];
    const directChildren = childMap.get(line.lineNo) ?? [];
    const nextAncestors = [...ancestors, line.id];
    const children = directChildren.map((child: T) =>
      buildNode(child, depth + 1, nextAncestors),
    );
    const descendantCount = children.reduce(
      (sum: number, child: QuoteLineTreeNode<T>) => sum + 1 + child.descendantCount,
      0,
    );
    childrenCountByLineId.set(line.id, descendantCount);
    return {
      line,
      origin,
      depth,
      children,
      descendantCount,
      parentLineNo: readParentNo(line),
    };
  };

  const roots = rootLines.map((line: T) => buildNode(line, 0, []));

  return {
    hasHierarchy,
    roots,
    outside,
    ancestorsByLineId,
    childrenCountByLineId,
  };
}

function resolveHostByHierarchy(
  line: QuoteLineDto,
  lines: readonly QuoteLineDto[],
  origins?: Record<string, QuoteOrigin>,
): QuoteLineDto | undefined {
  if (line.requiredWithQuoteLineId) {
    return lines.find((x: QuoteLineDto) => x.id === line.requiredWithQuoteLineId);
  }
  const byLineNo = new Map<number, QuoteLineDto>(lines.map((x: QuoteLineDto) => [x.lineNo, x]));
  const visited = new Set<number>([line.lineNo]);
  let cur: QuoteLineDto | undefined = line;
  let root: QuoteLineDto | undefined;
  while (cur) {
    const pNo = originHierarchyMeta(origins?.[cur.id], cur).parentLineNo;
    if (!pNo || visited.has(pNo)) break;
    visited.add(pNo);
    const parent = byLineNo.get(pNo);
    if (!parent) break;
    root = parent;
    cur = parent;
  }
  return root;
}

export interface PriceAddonItem {
  line: QuoteLineDto;
  partKind?: QuotePartKind;
  costMode?: QuoteCostMode;
  amountMinor: string | null;
  includedInGroupTotal: boolean;
}

export interface LinePricingBreakdown {
  hostMinor: string | null;
  mandatoryItems: PriceAddonItem[];
  splitMinor: string | null;
  accessoryMinor: string | null;
  otherFeeMinor: string | null;
  addonMinor: string | null;
  addonLabel: string;
  totalMinor: string | null;
  optionalItems: PriceAddonItem[];
  optionalMinor: string | null;
  includedItems: PriceAddonItem[];
}

const parseMinorSafe = tryParseMinorBigInt;

const asOptString = (v: unknown): string | null => (typeof v === 'string' ? v : null);

/** 规范化待恢复草稿中的附件关联：复用共享契约 isDocumentPurpose，按大小写不敏感 UUID 合并重复附件用途且绝不丢失合法用途 */
export function normalizeDraftDocumentLinksForRestore(
  raw: unknown,
): Array<{ documentId: string; purposes: DocumentPurpose[] }> {
  if (!Array.isArray(raw)) return [];
  const byDocId = new Map<string, { documentId: string; purposes: DocumentPurpose[] }>();
  const out: Array<{ documentId: string; purposes: DocumentPurpose[] }> = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const rec = entry as Record<string, unknown>;
    const rawDocId = typeof rec.documentId === 'string' ? rec.documentId.trim() : '';
    if (!rawDocId) continue;
    const canonicalKey = rawDocId.toLowerCase();
    const purposes: DocumentPurpose[] = Array.isArray(rec.purposes)
      ? Array.from(
          new Set(
            rec.purposes
              .filter((p): p is string => typeof p === 'string')
              .map((p) => p.trim())
              .filter((p): p is DocumentPurpose => isDocumentPurpose(p)),
          ),
        )
      : [];
    const existing = byDocId.get(canonicalKey);
    if (existing) {
      for (const p of purposes) {
        if (!existing.purposes.includes(p)) {
          existing.purposes.push(p);
        }
      }
    } else {
      const item = { documentId: canonicalKey, purposes };
      byDocId.set(canonicalKey, item);
      out.push(item);
    }
  }
  return out;
}

/**
 * 规范化待恢复草稿或历史版本中的商务条件（fail-closed）：
 * 既杜绝 requiredLineIds 非数组、null 元素导致前端保存/发布崩溃，又把畸形或未知规则显式保留为 unclear，绝不静默洗白。
 */
export function normalizeDraftCommercialConditionsForRestore(
  raw: unknown,
): CommercialConditionRule[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    return [{ ruleType: 'unclear', note: '历史商务条件格式异常，请核实' }];
  }
  const out: CommercialConditionRule[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      out.push({ ruleType: 'unclear', note: '历史商务条件记录异常，请核实' });
      continue;
    }
    const rec = entry as Record<string, unknown>;
    if (typeof rec.ruleType !== 'string' || !isCommercialConditionRuleType(rec.ruleType)) {
      out.push({ ruleType: 'unclear', note: '历史商务条件类型无法识别，请核实' });
      continue;
    }
    if (
      rec.targetLineId !== undefined &&
      rec.targetLineId !== null &&
      typeof rec.targetLineId !== 'string'
    ) {
      out.push({ ruleType: 'unclear', note: '历史商务条件目标行异常，请核实' });
      continue;
    }
    const targetLineId =
      typeof rec.targetLineId === 'string'
        ? rec.targetLineId.trim() || null
        : rec.targetLineId === null
          ? null
          : undefined;
    if (rec.ruleType === 'requires_lines') {
      if (
        !Array.isArray(rec.requiredLineIds) ||
        rec.requiredLineIds.length === 0 ||
        rec.requiredLineIds.some((rid) => typeof rid !== 'string' || !rid.trim())
      ) {
        out.push({
          ruleType: 'unclear',
          note: '历史关联行采购条件记录异常，请核实',
        });
        continue;
      }
      out.push({
        ruleType: 'requires_lines',
        ...(targetLineId !== undefined ? { targetLineId } : {}),
        requiredLineIds: rec.requiredLineIds.map((rid) => (rid as string).trim()),
        ...(typeof rec.note === 'string' ? { note: rec.note } : {}),
      });
      continue;
    }
    out.push({
      ruleType: rec.ruleType,
      ...(targetLineId !== undefined ? { targetLineId } : {}),
      ...(typeof rec.note === 'string' ? { note: rec.note } : {}),
    });
  }
  return out;
}

/**
 * 报价更正/改版时保留原有商务条件（fail-closed）：
 * - 若关联行 requiredLineIds 中存在已删除或失效的行，绝不删除整条条件，而是降级为 unclear 待核实；
 * - 若 targetLineId 指向已不存在于基线版本的历史失效行，同样保留为整单 unclear 待核实，绝不静默洗白。
 */
export function preserveCommercialConditionsOnRevision(
  rawConditions: unknown,
  keptSourceIds: ReadonlySet<string>,
  baselineLineIds?: ReadonlySet<string>,
): CommercialConditionRule[] {
  const normalized = normalizeDraftCommercialConditionsForRestore(rawConditions);
  const out: CommercialConditionRule[] = [];
  for (const cond of normalized) {
    if (cond.targetLineId && !keptSourceIds.has(cond.targetLineId)) {
      if (baselineLineIds && baselineLineIds.has(cond.targetLineId)) {
        // 目标行本身被采购员在本版主动删除，仅该行专属条件随行移除
        continue;
      }
      // 历史失效目标行，保留为整单待核条件
      out.push({
        ruleType: 'unclear',
        note: cond.note ? `${cond.note}（原目标行已失效，请核实）` : '原商务条件目标行已失效，请核实',
      });
      continue;
    }
    if (
      cond.ruleType === 'requires_lines' &&
      (!Array.isArray(cond.requiredLineIds) ||
        cond.requiredLineIds.length === 0 ||
        cond.requiredLineIds.some((rid) => !keptSourceIds.has(rid)))
    ) {
      out.push({
        ruleType: 'unclear',
        ...(cond.targetLineId !== undefined ? { targetLineId: cond.targetLineId } : {}),
        note: cond.note
          ? `${cond.note}（原关联采购行已移除或失效，适用条件待重新核实）`
          : '原关联采购行已移除或失效，适用条件待重新核实',
      });
      continue;
    }
    out.push(cond);
  }
  return out;
}

/** 规范化待恢复草稿中的报价行：保证任何通过后端校验或历史存量的草稿在编辑器中安全恢复不崩溃 */
export function normalizeDraftLinesForRestore(
  draftPayload: { lines?: unknown } | null | undefined,
): Array<
  Partial<QuoteLineInput> & {
    supplierItemName: string;
    itemLinks: NonNullable<QuoteLineInput['itemLinks']>;
  }
> {
  if (!draftPayload || !Array.isArray(draftPayload.lines)) return [];
  return draftPayload.lines
    .filter((ln): ln is Record<string, unknown> => Boolean(ln) && typeof ln === 'object')
    .map((ln, idx) => {
      const rawLinks = Array.isArray(ln.itemLinks) ? ln.itemLinks : [];
      const itemLinks = rawLinks
        .filter((lk): lk is Record<string, unknown> => Boolean(lk) && typeof lk === 'object' && typeof lk.projectItemId === 'string')
        .map((lk) => ({
          projectItemId: lk.projectItemId as string,
          coverageRole: (lk.coverageRole as NonNullable<QuoteLineInput['itemLinks']>[number]['coverageRole']) ?? 'supply_primary',
          offeredQtyRaw: asOptString(lk.offeredQtyRaw),
          offeredQtyNum: asOptString(lk.offeredQtyNum),
          offeredUnit: asOptString(lk.offeredUnit),
        }));
      return {
        ...(ln as Partial<QuoteLineInput>),
        lineNo: typeof ln.lineNo === 'number' ? ln.lineNo : idx + 1,
        supplierItemName: typeof ln.supplierItemName === 'string' ? ln.supplierItemName : '',
        supplierSpecText: asOptString(ln.supplierSpecText),
        quantityRaw: asOptString(ln.quantityRaw),
        quantityNum: asOptString(ln.quantityNum),
        unit: asOptString(ln.unit),
        unitPriceDecimal: asOptString(ln.unitPriceDecimal),
        supplierLineTotalMinor: asOptString(ln.supplierLineTotalMinor),
        sourcePageRef: asOptString(ln.sourcePageRef),
        techNote: asOptString(ln.techNote),
        deviationNote: asOptString(ln.deviationNote),
        conditionNote: asOptString(ln.conditionNote),
        itemLinks,
      };
    });
}

function resolveAddonLabel(hasSplit: boolean, hasAccessory: boolean, hasOther: boolean): string {
  if (hasSplit && hasAccessory) return '分解/配套';
  if (hasAccessory) return '配套';
  if (hasSplit) return '分解';
  if (hasOther) return '必配';
  return '另计';
}

/**
 * Unified main-item vs split/accessory pricing breakdown shared across single-vendor quotes,
 * side-by-side comparison cells, panorama matrix, and column headers.
 * Never alters original line totals; splits the visible price into `主项 + 分解/配套 = 合计`.
 */
export function summarizeLinePricing(
  hostLine: QuoteLineDto,
  allLines: readonly QuoteLineDto[],
  origins?: Record<string, QuoteOrigin>,
  knownGroupTotalMinor?: string | null,
  hostItemCode?: string | null,
): LinePricingBreakdown {
  const hostMinor = hostLine.supplierLineTotalMinor ?? null;
  const hostCodes = new Set<string>(
    [
      hostItemCode?.trim() || '',
      ...hostLine.itemLinks.map((lk) => lk.itemCode?.trim() || ''),
    ].filter(Boolean),
  );
  const byLineNo = new Map<number, QuoteLineDto>(allLines.map((l) => [l.lineNo, l]));

  const belongsToHostViaParent = (candidate: QuoteLineDto): boolean => {
    if (candidate.id === hostLine.id) return false;
    if (candidate.requiredWithQuoteLineId) return candidate.requiredWithQuoteLineId === hostLine.id;
    if (candidate.includedInQuoteLineId) return candidate.includedInQuoteLineId === hostLine.id;
    const visited = new Set<number>([candidate.lineNo]);
    let cur: QuoteLineDto | undefined = candidate;
    while (cur) {
      const pNo = originHierarchyMeta(origins?.[cur.id], cur).parentLineNo;
      if (!pNo || visited.has(pNo)) return false;
      visited.add(pNo);
      const parent = byLineNo.get(pNo);
      if (!parent) return false;
      if (parent.id === hostLine.id) return true;
      cur = parent;
    }
    return false;
  };

  const mandatoryItems: PriceAddonItem[] = [];
  const optionalItems: PriceAddonItem[] = [];
  const includedItems: PriceAddonItem[] = [];
  const seenIds = new Set<string>([hostLine.id]);

  for (const candidate of allLines) {
    if (seenIds.has(candidate.id)) continue;
    const origin = origins?.[candidate.id];
    const meta = originHierarchyMeta(origin, candidate);
    if (meta.isOutside) continue;

    const attached = belongsToHostViaParent(candidate);
    const accParentCode =
      (candidate as QuoteLineContract).accessoryParentCode?.trim() ||
      origin?.accessoryParentCode?.trim() ||
      '';
    const standaloneAccessoryForHost =
      !attached &&
      meta.partKind === 'accessory' &&
      !meta.parentLineNo &&
      Boolean(accParentCode && hostCodes.has(accParentCode));

    if (!attached && !standaloneAccessoryForHost) continue;
    seenIds.add(candidate.id);

    const isIncluded =
      meta.costMode === 'included' ||
      candidate.includedInQuoteLineId === hostLine.id ||
      candidate.pricingRole === 'included_in_line' ||
      candidate.pricingRole === 'info_breakdown';

    if (isIncluded) {
      includedItems.push({
        line: candidate,
        partKind: meta.partKind,
        costMode: 'included',
        amountMinor: candidate.supplierLineTotalMinor ?? null,
        includedInGroupTotal: false,
      });
      continue;
    }

    const isMandatory =
      attached &&
      candidate.responseType === 'offered' &&
      candidate.pricingRole === 'separate_fee' &&
      candidate.feeBindingMode === 'mandatory';

    if (isMandatory) {
      mandatoryItems.push({
        line: candidate,
        partKind: meta.partKind,
        costMode: meta.costMode ?? 'additional',
        amountMinor: candidate.supplierLineTotalMinor ?? null,
        includedInGroupTotal: true,
      });
      continue;
    }

    if (candidate.responseType === 'offered') {
      optionalItems.push({
        line: candidate,
        partKind: meta.partKind ?? (standaloneAccessoryForHost ? 'accessory' : undefined),
        costMode: meta.costMode ?? (candidate.feeBindingMode === 'optional' ? 'optional' : 'additional'),
        amountMinor: candidate.supplierLineTotalMinor ?? null,
        includedInGroupTotal: false,
      });
    }
  }

  let splitSum = 0n;
  let hasSplit = false;
  let accSum = 0n;
  let hasAcc = false;
  let otherSum = 0n;
  let hasOther = false;
  let mandatorySum = 0n;
  let allMandatoryPriced = mandatoryItems.length > 0;

  for (const item of mandatoryItems) {
    const val = parseMinorSafe(item.amountMinor);
    if (val === null) {
      allMandatoryPriced = false;
      continue;
    }
    mandatorySum += val;
    if (item.partKind === 'split') {
      splitSum += val;
      hasSplit = true;
    } else if (item.partKind === 'accessory') {
      accSum += val;
      hasAcc = true;
    } else {
      otherSum += val;
      hasOther = true;
    }
  }

  const hostBig = parseMinorSafe(hostMinor);
  const knownGroupBig = parseMinorSafe(knownGroupTotalMinor);

  let addonMinor: string | null = null;
  let totalMinor: string | null = null;

  if (knownGroupBig !== null && hostBig !== null && knownGroupBig > hostBig) {
    addonMinor = (knownGroupBig - hostBig).toString();
    totalMinor = knownGroupBig.toString();
  } else if (allMandatoryPriced && hostBig !== null && mandatorySum > 0n) {
    addonMinor = mandatorySum.toString();
    totalMinor = (hostBig + mandatorySum).toString();
  }

  let optSum = 0n;
  let hasOptPriced = false;
  for (const item of optionalItems) {
    const val = parseMinorSafe(item.amountMinor);
    if (val !== null && val > 0n) {
      optSum += val;
      hasOptPriced = true;
    }
  }

  return {
    hostMinor,
    mandatoryItems,
    splitMinor: hasSplit ? splitSum.toString() : null,
    accessoryMinor: hasAcc ? accSum.toString() : null,
    otherFeeMinor: hasOther ? otherSum.toString() : null,
    addonMinor,
    addonLabel: resolveAddonLabel(hasSplit, hasAcc, hasOther),
    totalMinor,
    optionalItems,
    optionalMinor: hasOptPriced ? optSum.toString() : null,
    includedItems,
  };
}

export function summarizeQuoteAddons(
  lines: readonly QuoteLineDto[],
  origins?: Record<string, QuoteOrigin>,
): {
  hasAddons: boolean;
  hostMinor: string | null;
  addonMinor: string | null;
  addonLabel: string;
  addonCount: number;
} {
  let hostSum = 0n;
  let addonSum = 0n;
  let hasSplit = false;
  let hasAcc = false;
  let hasOther = false;
  let addonCount = 0;

  for (const line of lines) {
    if (line.responseType !== 'offered') continue;
    if (line.pricingRole === 'info_breakdown' || line.pricingRole === 'included_in_line') continue;
    const isMandatoryBoundFee =
      line.pricingRole === 'separate_fee' &&
      line.feeBindingMode === 'mandatory' &&
      Boolean(resolveHostByHierarchy(line, lines, origins));
    const val = parseMinorSafe(line.supplierLineTotalMinor);
    if (val === null) continue;
    if (isMandatoryBoundFee) {
      addonSum += val;
      addonCount += 1;
      const pk = originHierarchyMeta(origins?.[line.id], line).partKind;
      if (pk === 'split') hasSplit = true;
      else if (pk === 'accessory') hasAcc = true;
      else hasOther = true;
    } else {
      hostSum += val;
    }
  }

  if (addonCount === 0 || addonSum === 0n) {
    return {
      hasAddons: false,
      hostMinor: null,
      addonMinor: null,
      addonLabel: '',
      addonCount: 0,
    };
  }
  return {
    hasAddons: true,
    hostMinor: hostSum.toString(),
    addonMinor: addonSum.toString(),
    addonLabel: resolveAddonLabel(hasSplit, hasAcc, hasOther),
    addonCount,
  };
}

export function explainPrice(line: QuoteLineDto, lines: QuoteLineDto[],
  origin: QuoteOrigin | undefined, money: (minor: string) => string) {
  const fee = line.pricingRole === 'separate_fee' && line.feeBindingMode === 'mandatory';
  const host = fee ? resolveHostByHierarchy(line, lines) : line;
  const related = host
    ? lines.filter((x: QuoteLineDto) => {
        if (x.id === host.id) return false;
        if (x.pricingRole !== 'separate_fee' || x.feeBindingMode !== 'mandatory') return false;
        if (x.requiredWithQuoteLineId) return x.requiredWithQuoteLineId === host.id;
        return resolveHostByHierarchy(x, lines)?.id === host.id;
      })
    : [];
  const groupCodes = readLineGroupCodes(line, origin);
  const hostCode = host?.itemLinks[0]?.itemCode?.split('-').slice(3).join('-') || host?.supplierSpecText || host?.supplierItemName;
  const parts = host && related.length ? [host,...related] : [];
  const sum = parts.length && parts.every(x => x.supplierLineTotalMinor != null)
    ? parts.reduce((total,x) => total + BigInt(x.supplierLineTotalMinor!),0n).toString() : null;
  const breakdown = parts.map(x => x.supplierItemName + ' ' +
    (x.supplierLineTotalMinor==null?'未列价':money(x.supplierLineTotalMinor))).join(' + ');
  const unresolved = (line.partKind ?? origin?.partKind)!=='accessory' && !groupCodes.length && !line.itemLinks.length && line.pricingRole==='single_item' && line.responseType==='offered';
  const reference = line.responseType==='tech_only' && line.pricingRole==='info_breakdown';
  const label = fee ? (hostCode ? '随 '+hostCode+' 计价' : '主机待核')
    : origin?.review ? (origin.code ? '原报 '+origin.code : '原单未填号') + ' · 我方核对'
    : origin?.supplement ? '补件填号'
    : groupCodes.length ? '合报'
    : origin?.kind==='previous' ? '原需求已变'
    : unresolved ? (origin?.code?.includes('/') ? '合报待核' : origin?.code ? '编号待核' : origin ? '原单无号' : '对应待核')
    : origin?.allocation ? '我方拆分'
    : reference ? '供货待核' : '';
  const pricing = fee && !host ? '未找到对应主机，暂不能计算组价。' : parts.length
    ? breakdown + (sum===null?'，金额不全，暂不合计。':' = '+money(sum)+'。已计入原单总额。')
    : null;
  const note = origin?.note || (!pricing && unresolved ? '保留在原单总额中，未计入单台设备比价。' : reference ? line.conditionNote : null);
  const detail = pricing ? pricing + (note ?? '') : note;
  return { label, pricing, note, detail, unresolved, reference, fee, groupTotal: fee ? null : sum };
}

export type ManualSimpleLineKind =
  | 'single_item'
  | 'bundle_total'
  | 'separate_fee'
  | 'discount'
  | 'free_of_charge'
  | 'included_in_line'
  | 'info_breakdown'
  | 'not_offered'
  | 'tech_only';

export interface PendingRawGroupRecord {
  groupCodes: string[];
  groupItemIds: string[];
  sourceScopeId?: string | null;
}

export interface ManualHierarchyRowLike {
  localKey: string;
  sourceLineId?: string | null;
  parentLineKey?: string | null;
  partKind?: ManualPartKind | null;
  costMode?: QuoteCostMode | null;
  accessoryParentCode?: string;
  groupCodes?: string[];
  groupItemIds?: string[];
  groupReconfirmReason?: string | null;
  pendingRawGroup?: PendingRawGroupRecord | null;
  simpleKind: ManualSimpleLineKind;
  feeBindingMode: FeeBindingMode;
  includedInQuoteLineId?: string | null;
  requiredWithQuoteLineId?: string | null;
}

export function applyCostModeToDraft(
  costMode: QuoteCostMode,
  currentSimpleKind: ManualSimpleLineKind,
): {
  costMode: QuoteCostMode;
  simpleKind: ManualSimpleLineKind;
  feeBindingMode: FeeBindingMode;
} {
  if (costMode === 'included') {
    return {
      costMode,
      simpleKind:
        currentSimpleKind === 'info_breakdown' ? 'info_breakdown' : 'included_in_line',
      feeBindingMode: 'independent',
    };
  }
  if (costMode === 'additional') {
    return {
      costMode,
      simpleKind: 'separate_fee',
      feeBindingMode: 'mandatory',
    };
  }
  if (costMode === 'optional') {
    return {
      costMode,
      simpleKind: 'separate_fee',
      feeBindingMode: 'optional',
    };
  }
  return {
    costMode: 'unknown',
    simpleKind: 'separate_fee',
    feeBindingMode: 'independent',
  };
}

export function computeDraftHierarchy<T extends Pick<ManualHierarchyRowLike, 'localKey' | 'parentLineKey'>>(
  rows: readonly T[],
): {
  depthByKey: Map<string, number>;
  rootKeyByKey: Map<string, string>;
  indexByKey: Map<string, number>;
  descendantsByKey: Map<string, Set<string>>;
} {
  const byKey = new Map<string, T>();
  const indexByKey = new Map<string, number>();
  rows.forEach((row: T, idx: number) => {
    byKey.set(row.localKey, row);
    indexByKey.set(row.localKey, idx);
  });

  const depthByKey = new Map<string, number>();
  const rootKeyByKey = new Map<string, string>();
  const descendantsByKey = new Map<string, Set<string>>();
  for (const row of rows) {
    descendantsByKey.set(row.localKey, new Set<string>());
  }

  for (const row of rows) {
    const visited = new Set<string>([row.localKey]);
    let depth = 0;
    let curKey: string | null | undefined = row.parentLineKey;
    let rootKey: string = row.localKey;
    while (curKey && byKey.has(curKey) && !visited.has(curKey)) {
      visited.add(curKey);
      depth += 1;
      rootKey = curKey;
      descendantsByKey.get(curKey)?.add(row.localKey);
      curKey = byKey.get(curKey)?.parentLineKey;
    }
    depthByKey.set(row.localKey, depth);
    rootKeyByKey.set(row.localKey, rootKey);
  }

  return { depthByKey, rootKeyByKey, indexByKey, descendantsByKey };
}

export function insertChildAfterSubtree<T extends Pick<ManualHierarchyRowLike, 'localKey' | 'parentLineKey'>>(
  rows: readonly T[],
  parentKey: string,
  child: T,
): T[] {
  const { descendantsByKey } = computeDraftHierarchy(rows);
  const descendants = descendantsByKey.get(parentKey) ?? new Set<string>();
  let insertAt = rows.findIndex((r: T) => r.localKey === parentKey);
  if (insertAt < 0) return [...rows, child];
  for (let i = insertAt + 1; i < rows.length; i += 1) {
    if (descendants.has(rows[i].localKey)) {
      insertAt = i;
    }
  }
  const next = [...rows];
  next.splice(insertAt + 1, 0, child);
  return next;
}

export function removeRowsPreservingChildren<
  T extends Pick<ManualHierarchyRowLike, 'localKey' | 'parentLineKey' | 'partKind' | 'costMode'>,
>(rows: readonly T[], removeKeys: ReadonlySet<string>): T[] {
  const byKey = new Map<string, T>(rows.map((r: T) => [r.localKey, r]));
  const findSurvivingAncestor = (startKey: string | null | undefined): string | null => {
    const seen = new Set<string>();
    let cur = startKey;
    while (cur && !seen.has(cur)) {
      seen.add(cur);
      if (!removeKeys.has(cur) && byKey.has(cur)) return cur;
      cur = byKey.get(cur)?.parentLineKey ?? null;
    }
    return null;
  };
  return rows
    .filter((r: T) => !removeKeys.has(r.localKey))
    .map((r: T) => {
      if (!r.parentLineKey || !removeKeys.has(r.parentLineKey)) return r;
      const nextParent = findSurvivingAncestor(r.parentLineKey);
      return nextParent
        ? { ...r, parentLineKey: nextParent }
        : { ...r, parentLineKey: null, partKind: null, costMode: null };
    });
}

type HydratableLine = (QuoteLineDto | QuoteLineInput) & {
  id?: string;
  accessoryParentCode?: string;
  groupCodes?: string[];
  groupItemIds?: string[];
  parentLineNo?: number;
  partKind?: QuotePartKind;
  costMode?: QuoteCostMode;
};

export interface EditorScopeItemRef {
  projectItemId: string;
  itemCode: string;
}

export interface EditorProjectItemRef {
  id: string;
  itemCode: string;
}

export interface ReconcileGroupScopeOptions {
  /** 来源报价或草稿所依据的原始发函冻结快照 ID */
  sourceScopeId?: string | null;
  /** 来源报价或草稿所依据的原始发函冻结设备范围（仅在未传 scopesById 且未发生跨行 sourceScopeId 覆盖时使用） */
  sourceScopeItems?: readonly EditorScopeItemRef[] | null;
  /** 当前即将保存/发布的目标发函冻结快照 ID */
  targetScopeId?: string | null;
  /** 当前即将保存/发布的目标发函冻结设备范围（仅在未传 scopesById 时使用） */
  targetScopeItems?: readonly EditorScopeItemRef[] | null;
  /**
   * 不可拆分的「发函快照 ID -> 冻结设备清单」真源映射：
   * 强制每条待恢复记录严格按自身的 sourceScopeId / targetScopeId 取对应快照，
   * 从数据结构上杜绝将 S1 的 ID 与 S2 的设备数组混拼导致串设备！
   */
  scopesById?: Readonly<Record<string, readonly EditorScopeItemRef[] | null | undefined>>;
}

export interface ReconciledGroupIdentity {
  groupCodes: string[];
  groupItemIds: string[];
  reconfirmReason: string | null;
  /** 当因目标或来源快照暂未就绪而清空界面归属时，持久保留原始合报恢复依据（跨自动保存/刷新不丢） */
  pendingRawGroup: PendingRawGroupRecord | null;
}

function lookupBoundScope(
  scopeId: string | null | undefined,
  scopesById: Readonly<Record<string, readonly EditorScopeItemRef[] | null | undefined>> | undefined,
  fallbackItems: readonly EditorScopeItemRef[] | null | undefined,
): readonly EditorScopeItemRef[] | null {
  if (scopesById) {
    if (!scopeId) return null;
    const hit = scopesById[scopeId];
    return hit && hit.length > 0 ? hit : null;
  }
  return fallbackItems && fallbackItems.length > 0 ? fallbackItems : null;
}

/**
 * 收集所有待恢复且无稳定 UUID 的合报行实际依赖但尚未就绪（或返回为空）的来源快照 ID，
 * 用于刷新后自动重拉及对失败/异常空来源快照提供统一重试入口。
 */
export function collectMissingSourceScopeIds(
  rows: readonly {
    groupReconfirmReason?: string | null;
    pendingRawGroup?: PendingRawGroupRecord | null;
  }[],
  scopesById: Readonly<Record<string, readonly EditorScopeItemRef[] | null | undefined>>,
): string[] {
  const missing: string[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    const raw = row.pendingRawGroup;
    if (!raw || !row.groupReconfirmReason) continue;
    // 无 UUID 的历史合报必须加载其原始发函快照；已有 UUID 时仅依赖目标快照
    if (raw.groupItemIds.length >= 2) continue;
    const srcId = raw.sourceScopeId?.trim();
    if (!srcId || seen.has(srcId)) continue;
    const hit = scopesById[srcId];
    if (!hit || hit.length === 0) {
      seen.add(srcId);
      missing.push(srcId);
    }
  }
  return missing;
}

/**
 * 筛选仍被待恢复合报行依赖且加载失败或返回异常空数组的来源快照 ID，确保界面始终提供重试入口。
 */
export function collectRetryableSourceScopeIds<TItem extends EditorScopeItemRef>(
  rows: readonly {
    groupReconfirmReason?: string | null;
    pendingRawGroup?: PendingRawGroupRecord | null;
  }[],
  scopesById: Readonly<Record<string, readonly EditorScopeItemRef[] | null | undefined>>,
  scopeStates: Readonly<Record<string, EditorScopeCacheEntry<TItem>>>,
): string[] {
  return collectMissingSourceScopeIds(rows, scopesById).filter((id) => {
    const st = scopeStates[id];
    return st?.status === 'error' || (st?.status === 'ready' && st.items.length === 0);
  });
}

/**
 * 在来源发函快照与目标发函快照之间通过稳定 UUID 无损衔接多工位合报身份：
 * 1) 已有 groupItemIds 时，以稳定 UUID 为唯一身份来源，绝不因编号复用改变设备归属；
 * 2) 无 groupItemIds 的历史合报，仅允许在「与 sourceScopeId 严格绑定的原始发函冻结范围」内反查 UUID，绝不用新发函或当前项目编号猜测；
 * 3) 若提供了目标发函冻结范围，所有设备必须仍在目标发函范围内，并按目标发函重新生成规范化 groupCodes；
 *    任何设备已被移出目标发函范围，或缺失原始冻结快照无法核实身份时，一律 fail-closed 标记需人工重选；
 *    因快照尚未加载导致的暂缓态会同步保留 pendingRawGroup 恢复依据，跨自动保存与刷新均可无损还原。
 */
export function reconcileGroupIdentityForTargetScope(
  rawGroupCodes: readonly string[] | undefined,
  rawGroupItemIds: readonly string[] | undefined,
  options?: ReconcileGroupScopeOptions,
): ReconciledGroupIdentity {
  const codes = Array.from(
    new Set((rawGroupCodes ?? []).map((c) => String(c ?? '').trim()).filter(Boolean)),
  );
  const explicitIds = Array.from(
    new Set((rawGroupItemIds ?? []).map((id) => String(id ?? '').trim()).filter(Boolean)),
  );
  if (codes.length === 0 && explicitIds.length === 0) {
    return { groupCodes: [], groupItemIds: [], reconfirmReason: null, pendingRawGroup: null };
  }
  const recoveryRecord: PendingRawGroupRecord = {
    groupCodes: codes,
    groupItemIds: explicitIds,
    sourceScopeId: options?.sourceScopeId ?? null,
  };

  const resolvedTargetScope = lookupBoundScope(
    options?.targetScopeId,
    options?.scopesById,
    options?.targetScopeItems,
  );

  let resolvedIds: string[] = [];
  if (explicitIds.length >= 2) {
    resolvedIds = explicitIds;
  } else if (explicitIds.length === 1) {
    return {
      groupCodes: [],
      groupItemIds: [],
      reconfirmReason: '合报设备标识不足 2 台，请点击「关联」重新确认合报设备',
      pendingRawGroup: null,
    };
  } else if (codes.length >= 2) {
    // 铁律：无稳定 UUID 的历史合报必须具备明确可信的 sourceScopeId，否则绝不允许自动认领设备！
    const cleanSourceScopeId = options?.sourceScopeId?.trim() || null;
    if (!cleanSourceScopeId) {
      return {
        groupCodes: [],
        groupItemIds: [],
        reconfirmReason:
          '历史合报缺少稳定设备标识且来源发函快照未知，无法自动恢复，请点击「关联」重新确认合报设备',
        pendingRawGroup: { ...recoveryRecord, sourceScopeId: null },
      };
    }
    const sameScope =
      Boolean(options?.targetScopeId) && cleanSourceScopeId === options?.targetScopeId;
    const explicitSourceScope = lookupBoundScope(
      cleanSourceScopeId,
      options?.scopesById,
      options?.sourceScopeItems,
    );
    const trustedSourceScope =
      explicitSourceScope ?? (sameScope ? resolvedTargetScope : null);
    if (!trustedSourceScope) {
      return {
        groupCodes: [],
        groupItemIds: [],
        reconfirmReason:
          '历史合报缺少稳定设备标识且未加载原发函冻结快照，无法自动继承，请点击「关联」重新确认合报设备',
        pendingRawGroup: { ...recoveryRecord, sourceScopeId: cleanSourceScopeId },
      };
    }
    const sourceIdByCode = new Map<string, string>();
    for (const si of trustedSourceScope) {
      const code = si.itemCode.trim();
      if (code && !sourceIdByCode.has(code)) sourceIdByCode.set(code, si.projectItemId);
    }
    const matchedIds: string[] = [];
    const seen = new Set<string>();
    for (const c of codes) {
      const id = sourceIdByCode.get(c);
      if (!id || seen.has(id)) {
        return {
          groupCodes: [],
          groupItemIds: [],
          reconfirmReason: `历史合报编号「${c}」无法在原发函冻结范围中唯一还原设备，请点击「关联」重新确认`,
          pendingRawGroup: null,
        };
      }
      seen.add(id);
      matchedIds.push(id);
    }
    resolvedIds = matchedIds;
  } else {
    return {
      groupCodes: [],
      groupItemIds: [],
      reconfirmReason: '合报至少需要 2 台不同设备，请点击「关联」重新确认',
      pendingRawGroup: null,
    };
  }

  const targetScope = resolvedTargetScope;
  if (options?.targetScopeId && !(targetScope && targetScope.length > 0)) {
    return {
      groupCodes: [],
      groupItemIds: [],
      reconfirmReason: '目标发函冻结范围尚未加载完成，暂不可跳过范围校验，请稍候或重试加载',
      pendingRawGroup: recoveryRecord,
    };
  }
  if (targetScope && targetScope.length > 0) {
    const targetCodeById = new Map<string, string>();
    for (const si of targetScope) {
      const code = si.itemCode.trim();
      if (code && !targetCodeById.has(si.projectItemId)) {
        targetCodeById.set(si.projectItemId, code);
      }
    }
    const targetCodes: string[] = [];
    const seenTargetCodes = new Set<string>();
    for (const id of resolvedIds) {
      const targetCode = targetCodeById.get(id);
      if (!targetCode) {
        return {
          groupCodes: [],
          groupItemIds: [],
          reconfirmReason:
            '原合报包含已移出本轮发函范围的设备，不能自动按复用旧号匹配，请点击「关联」重新确认本轮合报设备',
          pendingRawGroup: null,
        };
      }
      if (seenTargetCodes.has(targetCode)) {
        return {
          groupCodes: [],
          groupItemIds: [],
          reconfirmReason: `目标发函范围存在重复编号「${targetCode}」，请点击「关联」重新确认合报设备`,
          pendingRawGroup: null,
        };
      }
      seenTargetCodes.add(targetCode);
      targetCodes.push(targetCode);
    }
    return {
      groupCodes: targetCodes,
      groupItemIds: resolvedIds,
      reconfirmReason: null,
      pendingRawGroup: null,
    };
  }

  if (codes.length !== resolvedIds.length) {
    return {
      groupCodes: [],
      groupItemIds: [],
      reconfirmReason: '合报编号与设备标识数量不一致，请点击「关联」重新确认合报设备',
      pendingRawGroup: null,
    };
  }
  return {
    groupCodes: codes,
    groupItemIds: resolvedIds,
    reconfirmReason: null,
    pendingRawGroup: null,
  };
}

/**
 * 对本地缓存或未提交草稿中的报价行按当前目标发函范围重新对齐合报身份（跨快照、跨刷新与快照失败不丢恢复依据，且严格禁止跨快照 ID 混用设备数组）。
 */
export function reconcileDraftRowsForTargetScope<
  T extends {
    groupCodes?: string[];
    groupItemIds?: string[];
    groupReconfirmReason?: string | null;
    pendingRawGroup?: PendingRawGroupRecord | null;
  },
>(rows: readonly T[], options: ReconcileGroupScopeOptions): T[] {
  return rows.map((row) => {
    const rawCodes =
      (row.groupCodes?.length ?? 0) > 0
        ? row.groupCodes
        : row.pendingRawGroup?.groupCodes;
    const rawIds =
      (row.groupItemIds?.length ?? 0) > 0
        ? row.groupItemIds
        : row.pendingRawGroup?.groupItemIds;
    const hasGroupData = (rawCodes?.length ?? 0) > 0 || (rawIds?.length ?? 0) > 0;
    if (!hasGroupData) return row;
    const hasRowPendingSource = Boolean(
      row.pendingRawGroup && 'sourceScopeId' in row.pendingRawGroup,
    );
    // 一旦行内 pendingRawGroup 明确记录了来源快照（哪怕显式为 null 表示未知来源！），绝不回退继承外层 sourceScopeId 或 sourceScopeItems！
    const effectiveSourceScopeId = hasRowPendingSource
      ? (row.pendingRawGroup!.sourceScopeId ?? null)
      : (options.sourceScopeId ?? null);
    const sourceIdOverridden =
      hasRowPendingSource &&
      (effectiveSourceScopeId === null || effectiveSourceScopeId !== options.sourceScopeId);
    const reconciled = reconcileGroupIdentityForTargetScope(rawCodes, rawIds, {
      ...options,
      sourceScopeId: effectiveSourceScopeId,
      sourceScopeItems:
        sourceIdOverridden || effectiveSourceScopeId === null
          ? undefined
          : options.sourceScopeItems,
    });
    return {
      ...row,
      groupCodes: reconciled.groupCodes,
      groupItemIds: reconciled.groupItemIds,
      groupReconfirmReason: reconciled.reconfirmReason,
      pendingRawGroup: reconciled.pendingRawGroup,
    };
  });
}

/**
 * 异步历史发函快照返回后，仅针对仍处于待重选状态的原始合报行做无损回填：
 * - 优先使用持久化在行上的 pendingRawGroup（跨刷新/失败不丢），次选外部传入映射；
 * - 严格按每行自身的 sourceScopeId 从 scopesById 查表，绝不将 S2 误当作 S1；
 * - 绝不重置或覆盖用户已编辑的交期、金额、单价、备注或已手动改选的设备关联；
 * - 仅更新 groupCodes / groupItemIds / groupReconfirmReason / pendingRawGroup。
 */
export function patchPendingGroupRowsAfterScopeLoad<
  T extends {
    localKey: string;
    groupCodes?: string[];
    groupItemIds?: string[];
    groupReconfirmReason?: string | null;
    pendingRawGroup?: PendingRawGroupRecord | null;
  },
>(
  currentRows: readonly T[],
  pendingRawGroupsByKey: Readonly<
    Record<string, { groupCodes: readonly string[]; groupItemIds: readonly string[]; sourceScopeId?: string | null }>
  >,
  options: ReconcileGroupScopeOptions,
): T[] {
  let changed = false;
  const nextRows = currentRows.map((row) => {
    const raw = row.pendingRawGroup ?? pendingRawGroupsByKey[row.localKey];
    if (!raw || !row.groupReconfirmReason) return row;
    const hasRowSource = 'sourceScopeId' in raw;
    // 严格遵守：raw.sourceScopeId === null 代表「来源明确未知」，绝不可被外层 targetScopeId 或异步返回的某份快照 ID 顶替！
    const effectiveSourceScopeId = hasRowSource
      ? (raw.sourceScopeId ?? null)
      : (options.sourceScopeId ?? null);
    const sourceIdOverridden =
      hasRowSource &&
      (effectiveSourceScopeId === null || effectiveSourceScopeId !== options.sourceScopeId);
    const reconciled = reconcileGroupIdentityForTargetScope(
      raw.groupCodes,
      raw.groupItemIds,
      {
        ...options,
        sourceScopeId: effectiveSourceScopeId,
        sourceScopeItems:
          sourceIdOverridden || effectiveSourceScopeId === null
            ? undefined
            : options.sourceScopeItems,
      },
    );
    const sameCodes =
      (row.groupCodes?.length ?? 0) === reconciled.groupCodes.length &&
      reconciled.groupCodes.every((c, i) => row.groupCodes?.[i] === c);
    const sameIds =
      (row.groupItemIds?.length ?? 0) === reconciled.groupItemIds.length &&
      reconciled.groupItemIds.every((id, i) => row.groupItemIds?.[i] === id);
    const sameReason = (row.groupReconfirmReason ?? null) === reconciled.reconfirmReason;
    const samePending =
      JSON.stringify(row.pendingRawGroup ?? null) ===
      JSON.stringify(reconciled.pendingRawGroup ?? null);
    if (sameCodes && sameIds && sameReason && samePending) return row;
    changed = true;
    return {
      ...row,
      groupCodes: reconciled.groupCodes,
      groupItemIds: reconciled.groupItemIds,
      groupReconfirmReason: reconciled.reconfirmReason,
      pendingRawGroup: reconciled.pendingRawGroup,
    };
  });
  return changed ? nextRows : (currentRows as T[]);
}

export type EditorScopeCacheEntry<TItem extends EditorScopeItemRef = EditorScopeItemRef> =
  | { status: 'loading' }
  | { status: 'ready'; items: TItem[] }
  | { status: 'error'; error: string };

export type ResolvedEditorScopeStatus<TItem extends EditorScopeItemRef = EditorScopeItemRef> =
  | { status: 'ready'; targetScopeId: string | null; items: TItem[]; error?: undefined }
  | { status: 'loading'; targetScopeId: string; items: TItem[]; error?: undefined }
  | { status: 'error'; targetScopeId: string; items: TItem[]; error: string };

/**
 * 严格区分编辑器目标发函快照的「已加载 / 加载中 / 加载失败」三态：
 * 当内部更正绑定历史快照 S1 而工作区当前发函为 S2 时，绝不允许在加载中或加载失败时静默回退到 S2！
 */
export function resolveEditorScopeStatus<TItem extends EditorScopeItemRef>(params: {
  editMode: 'none' | 'new_supplier_version' | 'internal_revision';
  editBaseVersionScopeId?: string | null;
  currentWorkspaceScopeId?: string | null;
  currentWorkspaceScopeItems: TItem[];
  cachedScopesById: Readonly<Record<string, EditorScopeCacheEntry<TItem>>>;
}): ResolvedEditorScopeStatus<TItem> {
  const {
    editMode,
    editBaseVersionScopeId,
    currentWorkspaceScopeId,
    currentWorkspaceScopeItems,
    cachedScopesById,
  } = params;
  const targetScopeId =
    editMode === 'internal_revision'
      ? (editBaseVersionScopeId ?? currentWorkspaceScopeId ?? null)
      : (currentWorkspaceScopeId ?? null);

  if (!targetScopeId) {
    return { status: 'ready', targetScopeId: null, items: currentWorkspaceScopeItems };
  }
  if (targetScopeId === currentWorkspaceScopeId) {
    return { status: 'ready', targetScopeId, items: currentWorkspaceScopeItems };
  }
  const cached = cachedScopesById[targetScopeId];
  if (cached?.status === 'ready') {
    return { status: 'ready', targetScopeId, items: cached.items };
  }
  if (cached?.status === 'error') {
    return { status: 'error', targetScopeId, items: [], error: cached.error };
  }
  return { status: 'loading', targetScopeId, items: [] };
}

/**
 * 统一计算编辑器目标快照阻断状态（区分正常空范围与历史合报所依赖的异常空范围，保证界面提示、重试入口与提交校验完全一致）。
 */
export function getEditorScopeBlockingState<TItem extends EditorScopeItemRef>(
  scopeStatus: ResolvedEditorScopeStatus<TItem>,
  hasGroupLinesNeedingScope: boolean,
): { reason: string | null; canRetry: boolean } {
  if (scopeStatus.status === 'loading') {
    return {
      reason: '正在加载本版对应的原发函冻结范围，请稍候再编辑设备归属、暂存或提交',
      canRetry: false,
    };
  }
  if (scopeStatus.status === 'error') {
    return {
      reason: `原发函冻结范围加载失败（${scopeStatus.error}），禁止以当前发函范围替代编辑或提交，请先点击重试`,
      canRetry: Boolean(scopeStatus.targetScopeId),
    };
  }
  if (
    scopeStatus.targetScopeId &&
    scopeStatus.items.length === 0 &&
    hasGroupLinesNeedingScope
  ) {
    return {
      reason:
        '原发函冻结范围为空，无法核实或恢复本版多工位合报设备归属，请先点击重新加载或核对发函记录',
      canRetry: true,
    };
  }
  return { reason: null, canRetry: false };
}

/**
 * 编辑器读取某条合报行对应的稳定设备 UUID 列表：
 * 1) 优先直接返回行上持久化的 groupItemIds（绝不因项目后续改号或旧号复用发生漂移）；
 * 2) 仅在缺失 groupItemIds 时按「匹配的冻结发函范围」解析，严禁按当前项目编号猜测！
 */
export function resolveEditorGroupMemberIds(
  row: { groupCodes?: readonly string[]; groupItemIds?: readonly string[] },
  scopeItems: readonly EditorScopeItemRef[],
): string[] {
  const explicitIds = Array.from(
    new Set((row.groupItemIds ?? []).map((id) => String(id ?? '').trim()).filter(Boolean)),
  );
  if (explicitIds.length > 0) return explicitIds;

  const codes = Array.from(
    new Set((row.groupCodes ?? []).map((c) => String(c ?? '').trim()).filter(Boolean)),
  );
  if (codes.length < 2 || scopeItems.length === 0) return [];

  const scopeIdByCode = new Map<string, string>();
  for (const si of scopeItems) {
    const code = si.itemCode.trim();
    if (code && !scopeIdByCode.has(code)) scopeIdByCode.set(code, si.projectItemId);
  }

  const resolved: string[] = [];
  const seen = new Set<string>();
  for (const code of codes) {
    const id = scopeIdByCode.get(code);
    if (!id || seen.has(id)) return [];
    seen.add(id);
    resolved.push(id);
  }
  return resolved;
}

/**
 * 编辑器按已选稳定设备 UUID 生成多工位合报字段（groupItemIds + groupCodes）：
 * - 若存在本轮发函冻结快照（scopeItems），强约束所选设备必须均属于本轮发函范围，且 groupCodes 严格取本轮发函冻结编号，
 *   彻底杜绝改号/旧号复用导致的前端编号漂移与跨设备误归属。
 */
export function buildEditorGroupFromItemIds(
  itemIds: readonly string[],
  scopeItems: readonly EditorScopeItemRef[],
  projectItems: readonly EditorProjectItemRef[] = [],
):
  | { ok: true; groupCodes: string[]; groupItemIds: string[]; error?: undefined }
  | { ok: false; error: string; groupCodes?: undefined; groupItemIds?: undefined } {
  const uniqueIds = Array.from(
    new Set(itemIds.map((id) => String(id ?? '').trim()).filter(Boolean)),
  );
  if (uniqueIds.length < 2) {
    return { ok: false, error: '多工位合报至少需要选择 2 台不同设备' };
  }

  const scopeCodeById = new Map<string, string>();
  for (const si of scopeItems) {
    const code = si.itemCode.trim();
    if (code && !scopeCodeById.has(si.projectItemId)) {
      scopeCodeById.set(si.projectItemId, code);
    }
  }
  const projectCodeById = new Map<string, string>();
  for (const pi of projectItems) {
    const code = pi.itemCode.trim();
    if (code && !projectCodeById.has(pi.id)) {
      projectCodeById.set(pi.id, code);
    }
  }

  const enforceScope = scopeItems.length > 0;
  const groupCodes: string[] = [];
  const seenCodes = new Set<string>();
  for (const id of uniqueIds) {
    if (enforceScope && !scopeCodeById.has(id)) {
      return {
        ok: false,
        error: '多工位合报仅支持本轮发函范围内的设备，不可把未发函设备并入合报',
      };
    }
    const code = scopeCodeById.get(id) ?? projectCodeById.get(id);
    if (!code) {
      return { ok: false, error: '所选设备缺少有效采购编号，无法建立多工位合报' };
    }
    if (seenCodes.has(code)) {
      return { ok: false, error: `所选设备存在重复发函编号「${code}」，请先核对发函清单` };
    }
    seenCodes.add(code);
    groupCodes.push(code);
  }
  return { ok: true, groupCodes, groupItemIds: uniqueIds };
}

export function hydrateManualLineRelations(
  lines: readonly HydratableLine[],
  localKeys: readonly string[],
  origins?: Record<string, QuoteOrigin>,
  scopeOrOptions?: readonly EditorScopeItemRef[] | ReconcileGroupScopeOptions,
): Array<{
  parentLineKey: string | null;
  partKind: ManualPartKind | null;
  costMode: QuoteCostMode | null;
  accessoryParentCode?: string;
  groupCodes: string[];
  groupItemIds: string[];
  groupReconfirmReason: string | null;
  pendingRawGroup: PendingRawGroupRecord | null;
}> {
  const keyByLineNo = new Map<number, string>();
  const keyById = new Map<string, string>();
  lines.forEach((ln: HydratableLine, idx: number) => {
    keyByLineNo.set(ln.lineNo, localKeys[idx]);
    if (ln.id) keyById.set(ln.id, localKeys[idx]);
  });
  const reconcileOpts: ReconcileGroupScopeOptions | undefined = Array.isArray(scopeOrOptions)
    ? {
        sourceScopeId: '__same_scope__',
        targetScopeId: '__same_scope__',
        scopesById: { __same_scope__: scopeOrOptions },
      }
    : (scopeOrOptions as ReconcileGroupScopeOptions | undefined);

  return lines.map((ln: HydratableLine, idx: number) => {
    const selfKey = localKeys[idx];
    const origin = ln.id ? origins?.[ln.id] : undefined;
    const rawGroupCodes =
      Array.isArray(ln.groupCodes) && ln.groupCodes.length > 0
        ? ln.groupCodes
        : origin?.groupCodes ?? [];
    const rawGroupItemIds =
      Array.isArray(ln.groupItemIds) && ln.groupItemIds.length > 0
        ? ln.groupItemIds
        : origin?.groupItemIds ?? [];
    const reconciledGroup =
      rawGroupCodes.length === 0 && rawGroupItemIds.length === 0
        ? { groupCodes: [], groupItemIds: [], reconfirmReason: null, pendingRawGroup: null }
        : reconcileOpts
          ? reconcileGroupIdentityForTargetScope(rawGroupCodes, rawGroupItemIds, reconcileOpts)
          : {
              groupCodes: Array.from(
                new Set(rawGroupCodes.map((c: string) => String(c ?? '').trim()).filter(Boolean)),
              ),
              groupItemIds: Array.from(
                new Set(rawGroupItemIds.map((id: string) => String(id ?? '').trim()).filter(Boolean)),
              ),
              reconfirmReason: null,
              pendingRawGroup: null,
            };

    const directParentNo =
      typeof ln.parentLineNo === 'number' && ln.parentLineNo > 0
        ? ln.parentLineNo
        : origin?.parentLineNo;
    let parentLineKey: string | null =
      directParentNo !== undefined ? (keyByLineNo.get(directParentNo) ?? null) : null;
    if (!parentLineKey && ln.requiredWithQuoteLineId) {
      parentLineKey = keyById.get(ln.requiredWithQuoteLineId) ?? null;
    }
    if (!parentLineKey && ln.includedInQuoteLineId) {
      parentLineKey = keyById.get(ln.includedInQuoteLineId) ?? null;
    }
    if (parentLineKey === selfKey) parentLineKey = null;

    const rawPart = ln.partKind === 'split' || ln.partKind === 'accessory'
      ? ln.partKind
      : (origin?.partKind === 'split' || origin?.partKind === 'accessory' ? origin.partKind : undefined);
    const partKind: ManualPartKind | null = parentLineKey ? (rawPart ?? 'split') : rawPart === 'accessory' && !directParentNo ? 'accessory' : null;

    const rawCost = ln.costMode ?? origin?.costMode;
    let costMode: QuoteCostMode | null = rawCost ?? null;
    if (parentLineKey && !costMode) {
      costMode =
        ln.includedInQuoteLineId || ln.pricingRole === 'included_in_line' || ln.pricingRole === 'info_breakdown'
          ? 'included'
          : ln.feeBindingMode === 'optional'
            ? 'optional'
            : ln.feeBindingMode === 'mandatory'
              ? 'additional'
              : 'unknown';
    }
    if (!parentLineKey) costMode = null;

    return {
      parentLineKey,
      partKind,
      costMode,
      groupCodes: reconciledGroup.groupCodes,
      groupItemIds: reconciledGroup.groupItemIds,
      groupReconfirmReason: reconciledGroup.reconfirmReason,
      pendingRawGroup: reconciledGroup.pendingRawGroup,
      accessoryParentCode: ln.accessoryParentCode ?? origin?.accessoryParentCode,
    };
  });
}

export interface SerializedLineRelation {
  parentLineNo?: number;
  partKind?: ManualPartKind;
  costMode?: QuoteCostMode;
  accessoryParentCode?: string;
  groupCodes?: string[];
  groupItemIds?: string[];
  requiredWithQuoteLineId: string | null;
  includedInQuoteLineId: string | null;
}

export function serializeManualLineRelations<T extends ManualHierarchyRowLike>(
  filledRows: readonly T[],
  targetScopeItems?: readonly EditorScopeItemRef[],
  options?: { requireTargetScope?: boolean },
): { relations: SerializedLineRelation[]; error?: string } {
  const byKey = new Map<string, T>();
  const lineNoByKey = new Map<string, number>();
  const keptSourceIds = new Set<string>();

  filledRows.forEach((row: T, idx: number) => {
    byKey.set(row.localKey, row);
    lineNoByKey.set(row.localKey, idx + 1);
    if (row.sourceLineId) keptSourceIds.add(row.sourceLineId);
  });

  const relations: SerializedLineRelation[] = [];

  for (let idx = 0; idx < filledRows.length; idx += 1) {
    const row = filledRows[idx];
    const lineNo = idx + 1;
    if (row.groupReconfirmReason?.trim()) {
      return {
        relations: [],
        error: `第 ${lineNo} 行：${row.groupReconfirmReason.trim()}`,
      };
    }
    let cleanGroupCodes = Array.from(
      new Set((row.groupCodes ?? []).map((c: string) => c.trim()).filter(Boolean)),
    );
    let cleanGroupItemIds = Array.from(
      new Set((row.groupItemIds ?? []).map((id: string) => id.trim()).filter(Boolean)),
    );
    if (cleanGroupCodes.length === 1) {
      return {
        relations: [],
        error: `第 ${lineNo} 行合报至少需要选择 2 个采购编号`,
      };
    }
    if (
      cleanGroupItemIds.length > 0 &&
      (cleanGroupCodes.length < 2 || cleanGroupItemIds.length !== cleanGroupCodes.length)
    ) {
      return {
        relations: [],
        error: `第 ${lineNo} 行合报设备标识（groupItemIds）与合报编号数量不一致，请重新确认合报范围`,
      };
    }
    if (
      options?.requireTargetScope &&
      !(targetScopeItems && targetScopeItems.length > 0) &&
      (cleanGroupCodes.length > 0 || cleanGroupItemIds.length > 0)
    ) {
      return {
        relations: [],
        error: `第 ${lineNo} 行：目标发函冻结范围尚未加载完成，禁止跳过范围校验保存或提交，请稍候或重试加载`,
      };
    }
    if (
      targetScopeItems &&
      targetScopeItems.length > 0 &&
      (cleanGroupCodes.length > 0 || cleanGroupItemIds.length > 0)
    ) {
      if (cleanGroupItemIds.length < 2) {
        return {
          relations: [],
          error: `第 ${lineNo} 行合报缺少稳定设备标识（groupItemIds），请点击「关联」按本轮发函范围重新确认`,
        };
      }
      const projected = buildEditorGroupFromItemIds(cleanGroupItemIds, targetScopeItems);
      if (!projected.ok) {
        return {
          relations: [],
          error: `第 ${lineNo} 行：${projected.error}`,
        };
      }
      cleanGroupCodes = projected.groupCodes;
      cleanGroupItemIds = projected.groupItemIds;
    }

    let parentLineNo: number | undefined;
    let rootSourceId: string | null = null;
    let directParentSourceId: string | null = null;

    if (row.parentLineKey) {
      if (!byKey.has(row.parentLineKey)) {
        return {
          relations: [],
          error: `第 ${lineNo} 行关联的上级行不存在或名称为空，请重新选择归属`,
        };
      }
      const seen = new Set<string>([row.localKey]);
      let curKey: string | null | undefined = row.parentLineKey;
      let rootRow: T | undefined;
      while (curKey) {
        if (seen.has(curKey)) {
          return {
            relations: [],
            error: `第 ${lineNo} 行存在循环上级归属，请修正层级关系`,
          };
        }
        seen.add(curKey);
        const parent = byKey.get(curKey);
        if (!parent) break;
        rootRow = parent;
        curKey = parent.parentLineKey;
      }
      parentLineNo = lineNoByKey.get(row.parentLineKey);
      const directParent = byKey.get(row.parentLineKey);
      directParentSourceId =
        directParent?.sourceLineId && keptSourceIds.has(directParent.sourceLineId)
          ? directParent.sourceLineId
          : null;
      rootSourceId =
        rootRow?.sourceLineId && keptSourceIds.has(rootRow.sourceLineId)
          ? rootRow.sourceLineId
          : null;
    }

    const partKind: ManualPartKind | undefined = parentLineNo
      ? (row.partKind ?? 'split')
      : undefined;
    const costMode: QuoteCostMode | undefined = parentLineNo
      ? (row.costMode ??
        (row.simpleKind === 'included_in_line' || row.simpleKind === 'info_breakdown'
          ? 'included'
          : row.feeBindingMode === 'optional'
            ? 'optional'
            : row.feeBindingMode === 'mandatory'
              ? 'additional'
              : 'unknown'))
      : undefined;

    if (parentLineNo && cleanGroupCodes.length > 0) {
      return {
        relations: [],
        error: `第 ${lineNo} 行不能同时作为子项明细与多工位合报`,
      };
    }

    const existingRequired =
      row.requiredWithQuoteLineId && keptSourceIds.has(row.requiredWithQuoteLineId)
        ? row.requiredWithQuoteLineId
        : null;
    const existingIncluded =
      row.includedInQuoteLineId && keptSourceIds.has(row.includedInQuoteLineId)
        ? row.includedInQuoteLineId
        : null;

    const isMandatoryFee =
      costMode === 'additional' ||
      (row.simpleKind === 'separate_fee' && row.feeBindingMode === 'mandatory');
    const isIncluded =
      costMode === 'included' || row.simpleKind === 'included_in_line';

    relations.push({
      ...(parentLineNo !== undefined ? { parentLineNo, partKind, costMode }
        : row.partKind === 'accessory' ? {partKind:'accessory' as const,accessoryParentCode:row.accessoryParentCode} : {}),
      ...(cleanGroupCodes.length >= 2
        ? {
            groupCodes: cleanGroupCodes,
            ...(cleanGroupItemIds.length === cleanGroupCodes.length
              ? { groupItemIds: cleanGroupItemIds }
              : {}),
          }
        : {}),
      requiredWithQuoteLineId: isMandatoryFee || costMode==='optional' ? (rootSourceId ?? existingRequired) : null,
      includedInQuoteLineId: isIncluded
        ? (rootSourceId ?? directParentSourceId ?? existingIncluded)
        : null,
    });
  }

  return { relations };
}
