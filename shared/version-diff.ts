import type { ProposalVersionDto as Version, QuoteLineDto as Line } from './contracts/responses';
import type { ReviewField, ReviewPin, ReviewSheet } from './review';
import { normalizeDecimalText, tryParseMinorBigInt } from './money';
import { originalQuote } from './quote-coverage';
import {
  areTermValuesEquivalent,
  isRemarksCoveredByCommercialFields,
  normEngineeringText,
  projectQuoteTerms,
  serializeCanonicalConditionsSignature,
  type CanonicalQuoteTerm,
  type QuoteTermSection,
  type TermSourceConflict,
} from './quote-terms';

type DiffSource =
  | { kind: 'frozen' }
  | {
      kind: 'live';
      currentVersion: Version;
      versions: readonly Version[];
      canViewPrice: boolean;
      sheets?: Record<string, Pick<ReviewSheet, 'fields' | 'origins'>>;
      receivedDocIds?: readonly string[];
      /** 可选：显式指定要对比的祖先基准版本 ID；省略时默认对比直接前版 previousVersionId */
      baseVersionId?: string | null;
    };

export type Change = { previous: string | null; current: string | null };

export type FieldChange = Change & {
  key: string;
  label: string;
  /** 仅用于展示（如合报行里带位号 `[A1] 供货范围`）；`label` 始终保持原字段名以保证 FieldMark 精确匹配 */
  displayLabel?: string;
  itemCode?: string;
  fieldId?: string;
  status: 'added' | 'updated' | 'removed';
  previousPins?: ReviewPin[];
  currentPins?: ReviewPin[];
};

export type TermDiff = FieldChange & {
  section: QuoteTermSection;
  /** 兼容无摘录兜底卡片里的行 key（tax / payment / delivery / freight / install / warranty） */
  legacyKey?: string;
  sourceKind?: CanonicalQuoteTerm['sourceKind'];
  conflict?: TermSourceConflict;
  /** 若发布后人工修订了当前工作摘录，给出当前最新工作值，历史发布差异仍保持不变 */
  workingValue?: string | null;
  hasWorkingDrift?: boolean;
};

export type LinePricingChangeKind =
  | 'unchanged'
  | 'price_changed'
  | 'qty_driven_total'
  | 'became_unpriced'
  | 'became_priced';

export type LineStructureConversion = {
  kind: 'split_from_group' | 'merged_to_group';
  previousTotalMinor: string | null;
  currentTotalMinor: string | null;
  previousLabels: string[];
  currentLabels: string[];
};

export type QuietChangeBadge =
  | '新增'
  | '构成有改'
  | '供货有改'
  | '改型'
  | '数量有改'
  | '参数有改'
  | null;

export type LineDiff = {
  status: 'unchanged' | 'added' | 'modified' | 'structure_changed';
  previousLineId?: string;
  price?: ReturnType<typeof moneyChange>;
  unitPrice?: Change;
  pricingChangeKind: LinePricingChangeKind;
  quantity?: Change;
  spec?: Change;
  supplyCondition?: Change;
  coverageQty?: Change;
  fields: FieldChange[];
  receivedDocumentIds: string[];
  structureConversion?: LineStructureConversion;
  /** 平时态单因轻标（每行最多 1 个配置主因；纯调价为 null） */
  quietBadge: QuietChangeBadge;
  /** 对比态用于支持按旧名称/旧型号搜索 */
  previousSearchText?: string;
  previousLineSummary?: {
    supplierItemName: string;
    supplierSpecText: string | null;
    quantityText: string;
    unitPriceDecimal: string | null;
    supplierLineTotalMinor: string | null;
  };
  dimensions: {
    price: boolean;
    pricingStatus: boolean;
    quantity: boolean;
    spec: boolean;
    params: boolean;
    supply: boolean;
    structure: boolean;
    added: boolean;
  };
};

export type ComparableBaseVersion = {
  id: string;
  supplierVersionNo: number;
  entryRevision: number;
  quoteDate: string | null;
  createdAt: string;
  coverTotalMinor: string | null;
  computedLinesTotalMinor: string | null;
  currency: string;
  minorUnit: number;
  isDirectPrevious: boolean;
  scopeChanged: boolean;
  recordChangeNote: string | null;
};

export type RemovedLineMeta = {
  lineId: string;
  previousParentLabel: string | null;
  searchText: string;
};

export type VersionDiffHighlights = {
  topPriceImpacts: Array<{
    lineId: string;
    label: string;
    deltaMinor: string;
    deltaPct: string | null;
    specChanged: boolean;
  }>;
  specChangedLineIds: string[];
  supplyChangedLineIds: string[];
  structureChangedLineIds: string[];
  removedCount: number;
  unmentionedTermCount: number;
};

const norm = (v?: string | null) => normEngineeringText(v);
const keyOf = (...values: string[]) => JSON.stringify(values);

function buckets<T>(rows: readonly T[], key: (row: T) => string) {
  const out = new Map<string, T[]>();
  for (const row of rows) {
    const k = key(row);
    const group = out.get(k);
    if (group) group.push(row);
    else out.set(k, [row]);
  }
  return out;
}

function lineCoverageItemIds(l: Line): string[] {
  const group = [...new Set(l.groupItemIds?.map((s) => s.trim()).filter(Boolean))].sort();
  if (group.length) return group;
  return [
    ...new Set(
      l.itemLinks
        .filter((i) => i.coverageRole === 'supply_primary' || i.coverageRole === 'info_reference')
        .map((i) => i.projectItemId)
        .filter(Boolean),
    ),
  ].sort();
}

function rootKey(l: Line) {
  const group = [...new Set(l.groupItemIds?.map((s) => s.trim()).filter(Boolean))].sort();
  if (group.length) return keyOf('group', ...group);
  const ids = new Set(
    l.itemLinks
      .filter((i) => i.coverageRole === 'supply_primary' || i.coverageRole === 'info_reference')
      .map((i) => i.projectItemId)
      .filter(Boolean),
  );
  if (ids.size === 1) return keyOf('item', ...ids);
  if (ids.size === 0 && l.partKind === 'outside') {
    return keyOf('outside', norm(l.supplierItemName), norm(l.supplierSpecText));
  }
  return '';
}

function childKey(l: Line) {
  const name = norm(l.supplierItemName),
    specText = norm(l.supplierSpecText);
  return name || specText ? keyOf(l.pricingRole, l.partKind ?? '', name, specText) : '';
}

function sumMinor(lines: readonly Line[]): string | null {
  let total = 0n;
  let any = false;
  for (const l of lines) {
    const v = tryParseMinorBigInt(l.supplierLineTotalMinor);
    if (v == null) return null;
    total += v;
    any = true;
  }
  return any ? total.toString() : null;
}

// 行号仅在各自原单内解引用父项。跨单身份只能来自采购项、合报集合或已对齐的父项。
function localTree(lines: Line[]) {
  const byNo = buckets(lines, (l) => String(l.lineNo));
  const byId = new Map(lines.map((l) => [l.id, l]));
  const byCode = buckets(
    lines.flatMap((l) => l.itemLinks.map((i) => ({ code: i.itemCode, line: l }))),
    (i) => norm(i.code),
  );
  const roots: Line[] = [],
    children = new Map<string, Line[]>(),
    accessoryGroups = new Map<string, Line[]>(),
    parentLabelByLineId = new Map<string, string>();
  for (const line of lines) {
    const { parentLineNo, accessoryParentCode, partKind } = line;
    let parent = line.requiredWithQuoteLineId || line.includedInQuoteLineId;
    if (!parent && parentLineNo != null) {
      const candidates = byNo.get(String(parentLineNo));
      if (candidates?.length === 1) parent = candidates[0].id;
    } else if (!parent && accessoryParentCode) {
      const codeKey = norm(accessoryParentCode);
      const codeHits = byCode.get(codeKey);
      const candidates = new Set(codeHits?.map((i) => i.line.id).filter((id) => id !== line.id));
      if (candidates.size === 1) {
        parent = [...candidates][0];
      } else if (codeKey) {
        const itemIds = new Set(
          codeHits
            ?.filter((i) => i.line.id !== line.id)
            .flatMap((i) =>
              i.line.itemLinks
                .filter((lk) => norm(lk.itemCode) === codeKey)
                .map((lk) => lk.projectItemId),
            )
            .filter(Boolean),
        );
        const groupKey =
          itemIds.size === 1 ? keyOf('acc-item', [...itemIds][0]) : keyOf('acc-code', codeKey);
        const list = accessoryGroups.get(groupKey) ?? [];
        list.push(line);
        accessoryGroups.set(groupKey, list);
        parentLabelByLineId.set(line.id, accessoryParentCode);
        continue;
      }
    }
    if (parent) {
      const list = children.get(parent) ?? [];
      list.push(line);
      children.set(parent, list);
      const pLine = byId.get(parent);
      if (pLine) {
        const pCode = pLine.itemLinks[0]?.itemCode;
        parentLabelByLineId.set(
          line.id,
          [pCode, pLine.supplierItemName].filter(Boolean).join(' '),
        );
      }
    } else if ((!partKind || partKind === 'outside') && parentLineNo == null && !accessoryParentCode) {
      roots.push(line);
    }
  }
  return { roots, children, accessoryGroups, parentLabelByLineId };
}

function align(previous: Line[], current: Line[]) {
  const old = localTree(previous),
    next = localTree(current);
  const pairs = new Map<string, Line>(),
    added = new Set<string>(),
    removed: Line[] = [],
    conversions = new Map<string, LineStructureConversion>();

  // 检测合报 <-> 分项拆分（覆盖集合严格一致时，标为结构转换而不误报新增+删除）
  const oldKeys = buckets(old.roots, rootKey);
  const nextKeys = buckets(next.roots, rootKey);
  const handledOldRootIds = new Set<string>();
  const handledNewRootIds = new Set<string>();

  const unmatchedOldRoots = old.roots.filter((l) => {
    const k = rootKey(l);
    return !k || !nextKeys.has(k);
  });
  const unmatchedNewRoots = next.roots.filter((l) => {
    const k = rootKey(l);
    return !k || !oldKeys.has(k);
  });

  // 1) 旧合报 -> 新分项拆分
  const newSingleByItemId = new Map<string, Line[]>();
  for (const nl of unmatchedNewRoots) {
    const ids = lineCoverageItemIds(nl);
    if (ids.length === 1 && !(nl.groupItemIds && nl.groupItemIds.length > 1)) {
      const arr = newSingleByItemId.get(ids[0]) ?? [];
      arr.push(nl);
      newSingleByItemId.set(ids[0], arr);
    }
  }
  for (const ol of unmatchedOldRoots) {
    const gIds = ol.groupItemIds?.map((s) => s.trim()).filter(Boolean) ?? [];
    if (gIds.length < 2) continue;
    const uniqueG = [...new Set(gIds)];
    if (uniqueG.every((id) => (newSingleByItemId.get(id)?.length ?? 0) === 1)) {
      const splitLines = uniqueG.map((id) => newSingleByItemId.get(id)![0]);
      if (splitLines.some((sl) => handledNewRootIds.has(sl.id))) continue;
      handledOldRootIds.add(ol.id);
      const conv: LineStructureConversion = {
        kind: 'split_from_group',
        previousTotalMinor: ol.supplierLineTotalMinor,
        currentTotalMinor: sumMinor(splitLines),
        previousLabels: [ol.supplierItemName],
        currentLabels: splitLines.map((sl) => sl.supplierItemName),
      };
      for (const sl of splitLines) {
        handledNewRootIds.add(sl.id);
        conversions.set(sl.id, conv);
      }
    }
  }

  // 2) 旧分项 -> 新合报合并
  const oldSingleByItemId = new Map<string, Line[]>();
  for (const ol of unmatchedOldRoots) {
    if (handledOldRootIds.has(ol.id)) continue;
    const ids = lineCoverageItemIds(ol);
    if (ids.length === 1 && !(ol.groupItemIds && ol.groupItemIds.length > 1)) {
      const arr = oldSingleByItemId.get(ids[0]) ?? [];
      arr.push(ol);
      oldSingleByItemId.set(ids[0], arr);
    }
  }
  for (const nl of unmatchedNewRoots) {
    if (handledNewRootIds.has(nl.id)) continue;
    const gIds = nl.groupItemIds?.map((s) => s.trim()).filter(Boolean) ?? [];
    if (gIds.length < 2) continue;
    const uniqueG = [...new Set(gIds)];
    if (uniqueG.every((id) => (oldSingleByItemId.get(id)?.length ?? 0) === 1)) {
      const oldLines = uniqueG.map((id) => oldSingleByItemId.get(id)![0]);
      if (oldLines.some((ol) => handledOldRootIds.has(ol.id))) continue;
      handledNewRootIds.add(nl.id);
      for (const ol of oldLines) handledOldRootIds.add(ol.id);
      conversions.set(nl.id, {
        kind: 'merged_to_group',
        previousTotalMinor: sumMinor(oldLines),
        currentTotalMinor: nl.supplierLineTotalMinor,
        previousLabels: oldLines.map((ol) => ol.supplierItemName),
        currentLabels: [nl.supplierItemName],
      });
    }
  }

  // 未能证明身份或归属的行保持未配对，不拿顺序、金额或近似文本补配。
  function compare(before: Line[], after: Line[], key: (line: Line) => string) {
    const a = buckets(before, key),
      b = buckets(after, key);
    // 同一父项下名称或规格都换了，无法区分改名与替换，不宣称旧件已取消。
    const uncertainReplacement =
      key === childKey &&
      [...a.keys()].some((k) => !b.has(k)) &&
      [...b.keys()].some((k) => !a.has(k));
    for (const id of new Set([...a.keys(), ...b.keys()])) {
      const left = a.get(id) ?? [],
        right = b.get(id) ?? [];
      if (!id) continue;
      // 修复重复键旧行全消失/全新增被静默吞掉的盲区：两边都有歧义才跳过猜测
      if (left.length > 1 || right.length > 1) {
        if (left.length > 0 && right.length === 0 && !uncertainReplacement) {
          for (const prev of left) {
            removed.push(prev);
            compare(old.children.get(prev.id) ?? [], [], childKey);
          }
        } else if (right.length > 0 && left.length === 0 && !uncertainReplacement) {
          for (const cur of right) {
            added.add(cur.id);
            compare([], next.children.get(cur.id) ?? [], childKey);
          }
        }
        continue;
      }
      const prev = left[0],
        cur = right[0];
      if (prev && cur) {
        pairs.set(cur.id, prev);
        compare(old.children.get(prev.id) ?? [], next.children.get(cur.id) ?? [], childKey);
      } else if (uncertainReplacement) {
        continue;
      } else if (prev) {
        removed.push(prev);
        compare(old.children.get(prev.id) ?? [], [], childKey);
      } else if (cur) {
        added.add(cur.id);
        compare([], next.children.get(cur.id) ?? [], childKey);
      }
    }
  }

  compare(
    old.roots.filter((l) => !handledOldRootIds.has(l.id)),
    next.roots.filter((l) => !handledNewRootIds.has(l.id)),
    rootKey,
  );
  for (const itemId of new Set([...old.accessoryGroups.keys(), ...next.accessoryGroups.keys()])) {
    compare(old.accessoryGroups.get(itemId) ?? [], next.accessoryGroups.get(itemId) ?? [], childKey);
  }
  return {
    pairs,
    added,
    removed,
    conversions,
    oldParentLabels: old.parentLabelByLineId,
  };
}

function moneyChange(previous: string | null, current: string | null) {
  const a = tryParseMinorBigInt(previous),
    b = tryParseMinorBigInt(current);
  const delta = a != null && b != null ? b - a : null;
  let deltaPct: string | null = null;
  if (delta != null && a != null && a !== 0n) {
    const base = a < 0n ? -a : a;
    const pct = ((delta < 0n ? -delta : delta) * 10000n + base / 2n) / base;
    deltaPct =
      (delta < 0n && pct ? '-' : '') +
      String(pct / 100n) +
      '.' +
      String(pct % 100n).padStart(2, '0');
  }
  return { previous, current, deltaMinor: delta?.toString() ?? null, deltaPct };
}

function change(a?: string | null, b?: string | null): Change | undefined {
  return norm(a) === norm(b) ? undefined : { previous: a || null, current: b || null };
}

function parseScaledInt(decimalStr?: string | null): { value: bigint; scale: number } | null {
  const s = normalizeDecimalText(decimalStr);
  if (!s || !/^\d+(?:\.\d+)?$/.test(s)) return null;
  const [intPart, fracPart = ''] = s.split('.');
  return {
    value: BigInt(intPart + fracPart),
    scale: fracPart.length,
  };
}

/** 精确判断合价变化是否完全由数量变化驱动（单价未变） */
function isPureQuantityDrivenTotal(prior: Line, cur: Line): boolean {
  const q1 = parseScaledInt(prior.quantityNum);
  const q2 = parseScaledInt(cur.quantityNum);
  const p1 = tryParseMinorBigInt(prior.supplierLineTotalMinor);
  const p2 = tryParseMinorBigInt(cur.supplierLineTotalMinor);
  if (!q1 || !q2 || p1 == null || p2 == null || q1.value === 0n || q2.value === 0n) return false;
  if (q1.value === q2.value && q1.scale === q2.scale) return false;
  const u1 = normalizeDecimalText(prior.unitPriceDecimal);
  const u2 = normalizeDecimalText(cur.unitPriceDecimal);
  if (u1 && u2 && u1 !== u2) return false;
  // 校验 p1 / q1 === p2 / q2（用 BigInt 交叉乘法，零浮点误差）
  const scaleDiff = q1.scale - q2.scale;
  const q1Adj = scaleDiff < 0 ? q1.value * 10n ** BigInt(-scaleDiff) : q1.value;
  const q2Adj = scaleDiff > 0 ? q2.value * 10n ** BigInt(scaleDiff) : q2.value;
  return p1 * q2Adj === p2 * q1Adj;
}

function fieldChange(
  key: string,
  label: string,
  a?: string | null,
  b?: string | null,
  fieldId?: string,
  extra?: Pick<FieldChange, 'itemCode' | 'displayLabel' | 'previousPins' | 'currentPins'>,
): FieldChange[] {
  const values = change(a, b);
  return values
    ? [
        {
          key,
          label,
          ...values,
          fieldId,
          ...extra,
          status: !norm(a) ? 'added' : !norm(b) ? 'removed' : 'updated',
        },
      ]
    : [];
}

function fieldChanges(
  before: ReviewField[],
  after: ReviewField[],
  singleLineItemCode?: string,
): FieldChange[] {
  const normSingleCode = singleLineItemCode ? norm(singleLineItemCode) : '';
  const canonicalItemCode = (raw?: string) => {
    const code = norm(raw ?? '');
    if (!code) return '';
    return normSingleCode && code === normSingleCode ? '' : code;
  };
  const key = (f: ReviewField) =>
    keyOf(f.quoteSection ?? '', f.group, canonicalItemCode(f.itemCode), norm(f.label));
  const a = buckets(before, key),
    b = buckets(after, key);
  return [...new Set([...a.keys(), ...b.keys()])].flatMap((k) => {
    const x = a.get(k) ?? [],
      y = b.get(k) ?? [];
    const values = (fs: ReviewField[]) =>
      fs
        .map((f) => f.value.trim())
        .filter(Boolean)
        .sort()
        .join('；');
    const base = y[0] ?? x[0];
    const effectiveItemCode = canonicalItemCode(base.itemCode) ? base.itemCode : undefined;
    const displayLabel = effectiveItemCode ? `[${effectiveItemCode}] ${base.label}` : base.label;
    return fieldChange(
      k,
      base.label,
      values(x),
      values(y),
      y.length === 1 ? y[0].id : undefined,
      {
        itemCode: base.itemCode,
        displayLabel,
        previousPins: x.flatMap((f) => f.pins ?? []),
        currentPins: y.flatMap((f) => f.pins ?? []),
      },
    );
  });
}

function legacyKeyForTerm(term: CanonicalQuoteTerm): string | undefined {
  if (term.key === 'comm:tax') return 'tax';
  if (term.key === 'comm:payment') return 'payment';
  if (term.key === 'comm:delivery') return 'delivery';
  if (term.key === 'comm:freight') return 'freight';
  if (term.key === 'comm:install') return 'install';
  if (term.key === 'comm:warranty') return 'warranty';
  if (term.key === 'comm:remarks') return 'remarks';
  if (term.key === 'comm:valid') return 'valid';
  if (term.key === 'comm:currency') return 'currency';
  if (term.key === 'comm:conditions') return 'conditions';
  return undefined;
}

function computeUnifiedTermDiffs(
  previous: Version,
  current: Version,
  prevWholeFields: ReviewField[],
  curWholeFields: ReviewField[],
  curWorkingWholeFields: ReviewField[] | null,
  pairs: Map<string, Line>,
): TermDiff[] {
  const prevTerms = projectQuoteTerms(previous, prevWholeFields, {
    canonicalLineId: (id) => id,
  });
  const curTerms = projectQuoteTerms(current, curWholeFields, {
    canonicalLineId: (id) => pairs.get(id)?.id ?? id,
  });
  const workingTerms = curWorkingWholeFields
    ? new Map(
        projectQuoteTerms(current, curWorkingWholeFields, {
          canonicalLineId: (id) => pairs.get(id)?.id ?? id,
        }).map((t) => [t.key, t]),
      )
    : null;

  const prevCondSig = serializeCanonicalConditionsSignature(previous, (id) => id);
  const curCondSig = serializeCanonicalConditionsSignature(
    current,
    (id) => pairs.get(id)?.id ?? id,
  );

  const prevMap = new Map(prevTerms.map((t) => [t.key, t]));
  const curMap = new Map(curTerms.map((t) => [t.key, t]));
  const allKeys = [...new Set([...curMap.keys(), ...prevMap.keys()])];

  const diffs: TermDiff[] = [];
  for (const k of allKeys) {
    const a = prevMap.get(k);
    const b = curMap.get(k);

    // 币种相同且某一方仅来自默认表头而另一方已含在「税率与币种」摘录里，避免伪新增/伪删除
    if (k === 'comm:currency' && previous.currency === current.currency && (!a || !b)) {
      const only = a ?? b;
      if (only?.sourceKind === 'header') continue;
    }

    // commercialConditions 以规范签名判断等价性（重排行号或本地外键不变更）
    if (k === 'comm:conditions' && prevCondSig === curCondSig) {
      continue;
    }

    const sameValue = a && b ? areTermValuesEquivalent(a.values, b.values) : false;
    const hasConflict = Boolean(b?.conflict);
    if (sameValue && !hasConflict) continue;

    const ref = b ?? a!;
    const working = workingTerms?.get(k);
    const workingValue = working ? working.displayValue : null;
    const hasWorkingDrift = Boolean(
      workingTerms &&
        b &&
        working &&
        !areTermValuesEquivalent(b.values, working.values),
    );

    diffs.push({
      key: k,
      legacyKey: legacyKeyForTerm(ref),
      section: ref.section,
      label: ref.label,
      displayLabel: ref.label,
      previous: a ? a.displayValue : null,
      current: b ? b.displayValue : null,
      status: !a ? 'added' : !b ? 'removed' : 'updated',
      fieldId: b && b.fieldIds.length === 1 ? b.fieldIds[0] : undefined,
      sourceKind: b?.sourceKind ?? a?.sourceKind,
      previousPins: a?.pins ?? [],
      currentPins: b?.pins ?? [],
      conflict: b?.conflict,
      workingValue: hasWorkingDrift ? workingValue : null,
      hasWorkingDrift,
    });
  }

  const orderSection = (s: QuoteTermSection) =>
    s === 'commercial' ? 0 : s === 'technical' ? 1 : 2;
  diffs.sort((x, y) => {
    const sx = orderSection(x.section) - orderSection(y.section);
    if (sx !== 0) return sx;
    const rx = (curMap.get(x.key) ?? prevMap.get(x.key))?.rank ?? 999;
    const ry = (curMap.get(y.key) ?? prevMap.get(y.key))?.rank ?? 999;
    return rx - ry || x.label.localeCompare(y.label, 'zh-CN');
  });
  return diffs;
}

export function withChangeAnchors(
  ids: Iterable<string>,
  ancestors: ReadonlyMap<string, readonly string[]>,
) {
  const visible = new Set<string>();
  for (const id of ids) {
    visible.add(id);
    ancestors.get(id)?.forEach((parent) => visible.add(parent));
  }
  return visible;
}

/**
 * 严格沿 `previousVersionId` 链向前枚举当前版本的合法历史对比基准。
 * - 不跨项目、不跨邀请/轮次、不跨方案；
 * - 外部版本号严格递减，防环，断链即停不补猜。
 */
export function listComparableBaseVersions(
  current: Version,
  versions: readonly Version[],
): ComparableBaseVersion[] {
  const byId = new Map(versions.map((v) => [v.id, v]));
  const out: ComparableBaseVersion[] = [];
  const visited = new Set<string>([current.id]);
  let cursor: Version = current;
  let step = 0;

  while (cursor.previousVersionId) {
    const prev = byId.get(cursor.previousVersionId);
    if (!prev || visited.has(prev.id)) break;
    if (
      prev.proposalId !== current.proposalId ||
      prev.projectId !== current.projectId ||
      prev.invitationId !== current.invitationId ||
      prev.supplierVersionNo >= cursor.supplierVersionNo
    ) {
      break;
    }
    visited.add(prev.id);
    step += 1;
    out.push({
      id: prev.id,
      supplierVersionNo: prev.supplierVersionNo,
      entryRevision: prev.entryRevision,
      quoteDate: prev.quoteDate,
      createdAt: prev.createdAt,
      coverTotalMinor: prev.coverTotalMinor,
      computedLinesTotalMinor: prev.computedLinesTotalMinor,
      currency: prev.currency,
      minorUnit: prev.minorUnit,
      isDirectPrevious: step === 1,
      scopeChanged:
        Boolean(
          prev.basedOnScopeCorrespondenceId &&
            current.basedOnScopeCorrespondenceId &&
            prev.basedOnScopeCorrespondenceId !== current.basedOnScopeCorrespondenceId,
        ),
      recordChangeNote: prev.recordChangeNote,
    });
    cursor = prev;
  }

  return out;
}

function documents(
  a: Version,
  b: Version,
  isDirectPrevious: boolean,
  batch: readonly string[] = [],
) {
  const previous = new Set(a.documentLinks.map((d) => d.documentId)),
    current = new Set(b.documentLinks.map((d) => d.documentId));
  const received: Version['documentLinks'] = [],
    carried: Version['documentLinks'] = [];
  // 跨多版对比（如 v3 vs v1）严禁拿 v3 的相邻 documentOrigins 冒充跨版增量，直接按两端集合差计算
  const origins = isDirectPrevious
    ? new Map(b.documentOrigins?.map((o) => [o.documentId, o.origin]))
    : null;
  for (const doc of b.documentLinks) {
    const id = doc.documentId;
    const origin = isDirectPrevious
      ? (origins?.get(id) ?? (batch.includes(id) || !previous.has(id) ? 'received' : 'carried'))
      : previous.has(id)
        ? 'carried'
        : 'received';
    (origin === 'received' ? received : carried).push(doc);
  }
  return {
    received,
    carried,
    removed: a.documentLinks.filter((d) => !current.has(d.documentId)),
  };
}

function quantity(l: Line) {
  return [normalizeDecimalText(l.quantityNum) ?? l.quantityRaw, l.unit].filter(Boolean).join(' ');
}

const spec = (l: Line) => [l.supplierItemName, l.supplierSpecText].filter(Boolean).join(' · ');

/**
 * 计算行级供货/技术备注差异基线：
 * - 当行内存在结构化审标摘录 `fields` 时，`techNote` 与 `supplierRequirements` 均由 `projectReceiptLineRequirements` 自动投影生成，
 *   绝不再重复拼成大段「供货与备注」；
 * - 对 `conditionNote` 仅在未被本行 `fields` 覆盖时独立参与比对（既保留手工只改 conditionNote 的检出，又彻底消除重复）。
 */
function supplySummary(l: Line, lineFields: readonly ReviewField[]): string {
  const hasStructuredFields = lineFields.length > 0;
  const parts: string[] = [];
  if (
    norm(l.conditionNote) &&
    (!hasStructuredFields || !isRemarksCoveredByCommercialFields(l.conditionNote, lineFields))
  ) {
    parts.push(`供货条件：${l.conditionNote!.trim()}`);
  }
  if (!hasStructuredFields) {
    if (norm(l.techNote)) parts.push(`技术备注：${l.techNote!.trim()}`);
    if (norm(l.supplierRequirements?.conditions)) {
      parts.push(`工况：${l.supplierRequirements!.conditions.trim()}`);
    }
    if (l.supplierRequirements?.specs?.length) {
      const specStr = l.supplierRequirements.specs
        .map((s) => `${norm(s.name)}:${norm(s.value)}${norm(s.unit)}`)
        .filter(Boolean)
        .sort()
        .join('；');
      if (specStr) parts.push(`附带参数：${specStr}`);
    }
  }
  return parts.join(' | ');
}

function coverageQtySummary(l: Line): string {
  return l.itemLinks
    .map((lk) => {
      const q = [normalizeDecimalText(lk.offeredQtyNum) ?? lk.offeredQtyRaw, lk.offeredUnit]
        .filter(Boolean)
        .join(' ');
      return q ? `${lk.projectItemId}:${q}` : '';
    })
    .filter(Boolean)
    .sort()
    .join('；');
}

function pickQuietBadge(d: LineDiff['dimensions']): QuietChangeBadge {
  if (d.added) return '新增';
  if (d.structure || d.pricingStatus) return '构成有改';
  if (d.supply) return '供货有改';
  if (d.spec) return '改型';
  if (d.quantity) return '数量有改';
  if (d.params) return '参数有改';
  return null;
}

export function diffVersions(source: DiffSource) {
  if (source.kind === 'frozen' || !source.canViewPrice) return null;
  const current = source.currentVersion;
  if (!current.previousVersionId) return null;

  const comparableBaseVersions = listComparableBaseVersions(current, source.versions);
  if (comparableBaseVersions.length === 0) return null;

  const targetBaseId = source.baseVersionId ?? current.previousVersionId;
  const baseOption = comparableBaseVersions.find((b) => b.id === targetBaseId);
  if (!baseOption) return null;

  const previous = source.versions.find((v) => v.id === baseOption.id);
  if (!previous) return null;

  const isDirectPrevious = baseOption.isDirectPrevious;
  const scopeChangedBetweenVersions = baseOption.scopeChanged;

  const read = (v: Version) =>
    buckets(v.snapshotFields ?? source.sheets?.[v.id]?.fields ?? [], (f) => f.lineId || '');
  const old = read(previous),
    now = read(current);
  const workingWholeFields =
    current.snapshotFields != null && source.sheets?.[current.id]?.fields
      ? source.sheets[current.id].fields.filter((f) => !f.lineId)
      : null;

  const baselineSource =
    previous.snapshotFields && current.snapshotFields
      ? ('snapshotFields' as const)
      : previous.snapshotFields || current.snapshotFields
        ? ('mixed' as const)
        : ('agreement' as const);

  const { pairs, added, removed, conversions, oldParentLabels } = align(
    previous.lines,
    current.lines,
  );
  const documentDiff = documents(previous, current, isDirectPrevious, source.receivedDocIds);
  const fresh = new Set(documentDiff.received.map((d) => d.documentId));
  const origins = source.sheets?.[current.id]?.origins;
  const comparable =
    previous.currency === current.currency && previous.minorUnit === current.minorUnit;
  const total = comparable
    ? moneyChange(originalQuote(previous).amount, originalQuote(current).amount)
    : null;

  const lineDiffsById: Record<string, LineDiff> = Object.create(null);
  const changedLineIds: string[] = [];
  let priceChangedCount = 0,
    qtyDrivenPriceCount = 0,
    pricingStatusChangedCount = 0,
    specChangedCount = 0,
    supplyChangedCount = 0,
    paramAddedCount = 0,
    paramUpdatedCount = 0,
    paramRemovedCount = 0;

  const allTermDiffs = computeUnifiedTermDiffs(
    previous,
    current,
    old.get('') ?? [],
    now.get('') ?? [],
    workingWholeFields,
    pairs,
  );
  const commercialDiffs = allTermDiffs.filter((t) => t.section === 'commercial');
  const technicalTermDiffs = allTermDiffs.filter((t) => t.section !== 'commercial');

  const fieldDiffsById: Record<string, FieldChange> = Object.create(null);
  for (const f of allTermDiffs) if (f.fieldId) fieldDiffsById[f.fieldId] = f;

  const priceImpactCandidates: Array<{
    lineId: string;
    label: string;
    absDelta: bigint;
    deltaMinor: string;
    deltaPct: string | null;
    specChanged: boolean;
  }> = [];
  const specChangedLineIds: string[] = [];
  const supplyChangedLineIds: string[] = [];
  const structureChangedLineIds: string[] = [];

  for (const line of current.lines) {
    const prior = pairs.get(line.id);
    const conversion = conversions.get(line.id);
    const fields = now.get(line.id) ?? [];
    const receivedDocumentIds = [
      ...new Set(
        [
          line.sourceDocumentId,
          origins?.[line.id]?.supplement?.documentId,
          ...fields.flatMap((f) => f.pins?.map((p) => p.documentId) ?? []),
        ].filter((id): id is string => !!id && fresh.has(id)),
      ),
    ];

    const isAdded = added.has(line.id);
    const dimensions: LineDiff['dimensions'] = {
      price: false,
      pricingStatus: false,
      quantity: false,
      spec: false,
      params: false,
      supply: false,
      structure: false,
      added: isAdded,
    };

    const diff: LineDiff = {
      status: isAdded ? 'added' : 'structure_changed',
      pricingChangeKind: 'unchanged',
      fields: [],
      receivedDocumentIds,
      previousLineId: prior?.id,
      structureConversion: conversion,
      quietBadge: null,
      dimensions,
    };

    if (prior || isAdded) {
      // 单设备行（一对一命中单个 itemCode 且非合报）下，旧版未填 itemCode 与新版填了本设备 itemCode 属于同一字段，必须归并配对
      const lineCodes = [
        ...new Set(
          [
            ...line.itemLinks.map((lk) => lk.itemCode?.trim() || ''),
            ...(prior?.itemLinks ?? []).map((lk) => lk.itemCode?.trim() || ''),
          ].filter(Boolean),
        ),
      ];
      const singleLineItemCode =
        lineCodes.length === 1 && !(line.groupItemIds && line.groupItemIds.length > 1)
          ? lineCodes[0]
          : undefined;
      diff.fields = fieldChanges(
        prior ? (old.get(prior.id) ?? []) : [],
        fields,
        singleLineItemCode,
      );
      for (const field of diff.fields) {
        if (field.fieldId) fieldDiffsById[field.fieldId] = field;
        if (field.status === 'added') paramAddedCount++;
        if (field.status === 'updated') paramUpdatedCount++;
        if (field.status === 'removed') paramRemovedCount++;
      }
      if (diff.fields.length > 0 && !isAdded) dimensions.params = true;
    }

    if (prior) {
      diff.previousSearchText = [
        prior.supplierItemName,
        prior.supplierSpecText,
        ...prior.itemLinks.map((lk) => lk.itemCode),
      ]
        .filter(Boolean)
        .join(' ');
      diff.previousLineSummary = {
        supplierItemName: prior.supplierItemName,
        supplierSpecText: prior.supplierSpecText,
        quantityText: quantity(prior),
        unitPriceDecimal: normalizeDecimalText(prior.unitPriceDecimal),
        supplierLineTotalMinor: prior.supplierLineTotalMinor,
      };

      diff.quantity = change(quantity(prior), quantity(line));
      diff.spec = change(spec(prior), spec(line));
      const priorFields = old.get(prior.id) ?? [];
      diff.supplyCondition = change(
        supplySummary(prior, priorFields),
        supplySummary(line, fields),
      );
      diff.coverageQty = change(coverageQtySummary(prior), coverageQtySummary(line));

      if (diff.quantity || diff.coverageQty) dimensions.quantity = true;
      if (diff.spec) {
        dimensions.spec = true;
        specChangedCount++;
        specChangedLineIds.push(line.id);
      }
      if (diff.supplyCondition) {
        dimensions.supply = true;
        supplyChangedCount++;
        supplyChangedLineIds.push(line.id);
      }

      if (comparable) {
        const hadTotal = prior.supplierLineTotalMinor != null;
        const hasTotal = line.supplierLineTotalMinor != null;
        if (prior.supplierLineTotalMinor !== line.supplierLineTotalMinor) {
          diff.price = moneyChange(prior.supplierLineTotalMinor, line.supplierLineTotalMinor);
        }
        diff.unitPrice = change(
          normalizeDecimalText(prior.unitPriceDecimal),
          normalizeDecimalText(line.unitPriceDecimal),
        );

        if (hadTotal && !hasTotal) {
          diff.pricingChangeKind = 'became_unpriced';
          dimensions.pricingStatus = true;
          pricingStatusChangedCount++;
        } else if (!hadTotal && hasTotal) {
          diff.pricingChangeKind = 'became_priced';
          dimensions.pricingStatus = true;
          pricingStatusChangedCount++;
        } else if (diff.price && !diff.unitPrice && isPureQuantityDrivenTotal(prior, line)) {
          diff.pricingChangeKind = 'qty_driven_total';
          dimensions.price = true;
          qtyDrivenPriceCount++;
        } else if (diff.price || diff.unitPrice) {
          diff.pricingChangeKind = 'price_changed';
          dimensions.price = true;
          priceChangedCount++;
        }

        if (
          diff.price?.deltaMinor &&
          diff.price.deltaMinor !== '0' &&
          (diff.pricingChangeKind === 'price_changed' ||
            diff.pricingChangeKind === 'qty_driven_total')
        ) {
          const dBig = BigInt(diff.price.deltaMinor);
          const absDelta = dBig < 0n ? -dBig : dBig;
          const codePrefix = line.itemLinks[0]?.itemCode;
          priceImpactCandidates.push({
            lineId: line.id,
            label: codePrefix ? `${codePrefix} ${line.supplierItemName}` : line.supplierItemName,
            absDelta,
            deltaMinor: diff.price.deltaMinor,
            deltaPct: diff.price.deltaPct,
            specChanged: Boolean(diff.spec),
          });
        }
      }

      const structural =
        prior.pricingRole !== line.pricingRole ||
        prior.responseType !== line.responseType ||
        prior.costMode !== line.costMode ||
        prior.feeBindingMode !== line.feeBindingMode ||
        prior.bundleBreakable !== line.bundleBreakable;
      if (structural) {
        dimensions.structure = true;
        structureChangedLineIds.push(line.id);
      }

      // 彻底剥离整单 PDF 文件关联污染：仅换文件、内容未变时不再把设备行标为 modified
      const hasSubstantiveChange =
        dimensions.price ||
        dimensions.pricingStatus ||
        dimensions.quantity ||
        dimensions.spec ||
        dimensions.params ||
        dimensions.supply;

      diff.status = structural
        ? 'structure_changed'
        : hasSubstantiveChange
          ? 'modified'
          : 'unchanged';
    } else if (!isAdded) {
      dimensions.structure = true;
      structureChangedLineIds.push(line.id);
    }

    diff.quietBadge = pickQuietBadge(dimensions);
    lineDiffsById[line.id] = diff;
    if (diff.status !== 'unchanged') changedLineIds.push(line.id);
  }

  priceImpactCandidates.sort((a, b) => (b.absDelta > a.absDelta ? 1 : b.absDelta < a.absDelta ? -1 : 0));

  const removedLineMetaById: Record<string, RemovedLineMeta> = Object.create(null);
  for (const r of removed) {
    removedLineMetaById[r.id] = {
      lineId: r.id,
      previousParentLabel: oldParentLabels.get(r.id) ?? null,
      searchText: [
        r.supplierItemName,
        r.supplierSpecText,
        ...r.itemLinks.map((lk) => lk.itemCode),
        oldParentLabels.get(r.id),
      ]
        .filter(Boolean)
        .join(' '),
    };
  }

  const deviceChangedCount = changedLineIds.length + removed.length;
  const termChangedCount = allTermDiffs.length;
  const fileChangedCount = documentDiff.received.length + documentDiff.removed.length;

  // 一行多处改动只算一次；整单条款和文件变化在无设备改动时仍须可见。
  const linked = new Set(Object.values(lineDiffsById).flatMap((l) => l.receivedDocumentIds));
  const unlinkedReceived = documentDiff.received.filter((d) => !linked.has(d.documentId)).length;
  const count =
    deviceChangedCount +
    termChangedCount +
    documentDiff.removed.length +
    (deviceChangedCount === 0 ? documentDiff.received.length : unlinkedReceived);
  const totalChangeCount = count || (total && total.previous !== total.current ? 1 : 0);

  const highlights: VersionDiffHighlights = {
    topPriceImpacts: priceImpactCandidates.slice(0, 3).map(({ absDelta: _a, ...rest }) => rest),
    specChangedLineIds,
    supplyChangedLineIds,
    structureChangedLineIds,
    removedCount: removed.length,
    unmentionedTermCount: allTermDiffs.filter((t) => t.status === 'removed').length,
  };

  return {
    previousVersionId: previous.id,
    previousVersionNo: previous.supplierVersionNo,
    isDirectPrevious,
    scopeChangedBetweenVersions,
    comparableBaseVersions,
    baselineSource,
    previousSnapshot: previous.snapshotFields != null,
    currentSnapshot: current.snapshotFields != null,
    totalDeltaMinor: total?.deltaMinor ?? null,
    totalDeltaPct: total?.deltaPct ?? null,
    currency: current.currency,
    minorUnit: current.minorUnit,
    previousCurrency: previous.currency,
    previousMinorUnit: previous.minorUnit,
    priceChangedCount,
    qtyDrivenPriceCount,
    pricingStatusChangedCount,
    specChangedCount,
    supplyChangedCount,
    paramAddedCount,
    paramUpdatedCount,
    paramRemovedCount,
    lineAddedCount: added.size,
    lineRemovedCount: removed.length,
    deviceChangedCount,
    commercialChangedCount: commercialDiffs.length,
    technicalTermChangedCount: technicalTermDiffs.length,
    termChangedCount,
    fileChangedCount,
    totalChangeCount,
    changedLineIds,
    lineDiffsById,
    fieldDiffsById,
    removedLines: removed,
    removedLineMetaById,
    commercialDiffs,
    technicalTermDiffs,
    allTermDiffs,
    documentDiff,
    highlights,
  };
}

export type VersionDiff = NonNullable<ReturnType<typeof diffVersions>>;
