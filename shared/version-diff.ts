import type { ProposalVersionDto as Version, QuoteLineDto as Line } from './contracts/responses';
import { COMMERCIAL_CONDITION_LABELS } from './contracts/enums';
import type { ReviewField, ReviewSheet } from './review';
import { formatTaxLabel, normalizeDecimalText, tryParseMinorBigInt } from './money';
import { originalQuote } from './quote-coverage';

type DiffSource =
  | { kind: 'frozen' }
  | {
      kind: 'live';
      currentVersion: Version;
      versions: readonly Version[];
      canViewPrice: boolean;
      sheets?: Record<string, Pick<ReviewSheet, 'fields' | 'origins'>>;
      receivedDocIds?: readonly string[];
    };
type Change = { previous: string | null; current: string | null };
export type FieldChange = Change & {
  key: string;
  label: string;
  fieldId?: string;
  status: 'added' | 'updated' | 'removed';
};
export type LineDiff = {
  status: 'unchanged' | 'added' | 'modified' | 'structure_changed';
  previousLineId?: string;
  price?: ReturnType<typeof moneyChange>;
  unitPrice?: Change;
  quantity?: Change;
  spec?: Change;
  fields: FieldChange[];
  receivedDocumentIds: string[];
};
const norm = (v?: string | null) => v?.normalize('NFKC').trim().replace(/\s+/g, ' ') ?? '';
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
    return keyOf(
      'outside',
      norm(l.supplierItemName),
      norm(l.supplierSpecText),
    );
  }
  return '';
}
function childKey(l: Line) {
  const name = norm(l.supplierItemName),
    spec = norm(l.supplierSpecText);
  return name || spec ? keyOf(l.pricingRole, l.partKind ?? '', name, spec) : '';
}

// 行号仅在各自原单内解引用父项。跨单身份只能来自采购项、合报集合或已对齐的父项。
function localTree(lines: Line[]) {
  const byNo = buckets(lines, (l) => String(l.lineNo));
  const byCode = buckets(
    lines.flatMap((l) => l.itemLinks.map((i) => ({ code: i.itemCode, line: l }))),
    (i) => norm(i.code),
  );
  const roots: Line[] = [],
    children = new Map<string, Line[]>(),
    accessoryGroups = new Map<string, Line[]>();
  for (const line of lines) {
    const { parentLineNo, accessoryParentCode, partKind } = line;
    let parent = line.requiredWithQuoteLineId || line.includedInQuoteLineId;
    if (!parent && parentLineNo != null) {
      const candidates = byNo.get(String(parentLineNo));
      if (candidates?.length === 1) parent = candidates[0].id;
    } else if (!parent && accessoryParentCode) {
      const codeKey = norm(accessoryParentCode);
      const codeHits = byCode.get(codeKey);
      const candidates = new Set(
        codeHits?.map((i) => i.line.id).filter((id) => id !== line.id),
      );
      if (candidates.size === 1) {
        parent = [...candidates][0];
      } else if (codeKey) {
        // 附件挂在合组父编号（如浮选机组 QY-LHF-FXJ-A3，子行编号为 -01/-02）或多行共享同一采购项时，按稳定宿主分组对齐。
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
        continue;
      }
    }
    if (parent) {
      const list = children.get(parent) ?? [];
      list.push(line);
      children.set(parent, list);
    } else if ((!partKind || partKind === 'outside') && parentLineNo == null && !accessoryParentCode) roots.push(line);
  }
  return { roots, children, accessoryGroups };
}
function align(previous: Line[], current: Line[]) {
  const old = localTree(previous),
    next = localTree(current);
  const pairs = new Map<string, Line>(),
    added = new Set<string>(),
    removed: Line[] = [];
  // 未能证明身份或归属的行保持未配对，不拿顺序、金额或近似文本补配。
  function compare(before: Line[], after: Line[], key: (line: Line) => string) {
    const a = buckets(before, key),
      b = buckets(after, key);
    // 同一父项下名称或规格都换了，无法区分改名与替换，不宣称旧件已取消。
    const uncertainReplacement =
      key === childKey && [...a.keys()].some((k) => !b.has(k)) && [...b.keys()].some((k) => !a.has(k));
    for (const id of new Set([...a.keys(), ...b.keys()])) {
      const left = a.get(id) ?? [],
        right = b.get(id) ?? [];
      if (!id || left.length > 1 || right.length > 1) continue;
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
  compare(old.roots, next.roots, rootKey);
  for (const itemId of new Set([...old.accessoryGroups.keys(), ...next.accessoryGroups.keys()])) {
    compare(old.accessoryGroups.get(itemId) ?? [], next.accessoryGroups.get(itemId) ?? [], childKey);
  }
  return { pairs, added, removed };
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
      (delta < 0n && pct ? '-' : '') + String(pct / 100n) + '.' + String(pct % 100n).padStart(2, '0');
  }
  return { previous, current, deltaMinor: delta?.toString() ?? null, deltaPct };
}
function change(a?: string | null, b?: string | null): Change | undefined {
  return norm(a) === norm(b) ? undefined : { previous: a || null, current: b || null };
}
function fieldChange(
  key: string,
  label: string,
  a?: string | null,
  b?: string | null,
  fieldId?: string,
): FieldChange[] {
  const values = change(a, b);
  return values
    ? [{ key, label, ...values, fieldId, status: !norm(a) ? 'added' : !norm(b) ? 'removed' : 'updated' }]
    : [];
}
function fieldChanges(before: ReviewField[], after: ReviewField[]) {
  const key = (f: ReviewField) => keyOf(f.quoteSection ?? '', f.group, norm(f.itemCode ?? ''), norm(f.label));
  const a = buckets(before, key),
    b = buckets(after, key);
  return [...new Set([...a.keys(), ...b.keys()])].flatMap((k) => {
    const x = a.get(k) ?? [],
      y = b.get(k) ?? [];
    // 同名字段多值按集合比较，不能把其中某一个标成另一个的前值。
    const values = (fs: ReviewField[]) =>
      fs
        .map((f) => f.value.trim())
        .sort()
        .join(' / ');
    const base = y[0] ?? x[0];
    const displayLabel = base.itemCode ? `[${base.itemCode}] ${base.label}` : base.label;
    return fieldChange(
      k,
      displayLabel,
      values(x),
      values(y),
      y.length === 1 ? y[0].id : undefined,
    );
  });
}
function terms(v: Version, canonical: (id: string) => string) {
  const names = new Map(v.lines.map((l) => [l.id, l.supplierItemName]));
  const rules = v.commercialConditions.map((r) => {
    const ids = r.requiredLineIds ?? [];
    const label = COMMERCIAL_CONDITION_LABELS[r.ruleType];
    const signature = keyOf(
      r.ruleType,
      r.targetLineId ? canonical(r.targetLineId) : '',
      norm(r.note),
      ...ids.map(canonical).sort(),
    );
    const text = [
      r.targetLineId && names.get(r.targetLineId),
      label,
      ...ids.map((id) => names.get(id)),
      r.note,
    ]
      .filter(Boolean)
      .join(' · ');
    return { signature, text };
  });
  return {
    key: JSON.stringify(rules.map((r) => r.signature).sort()),
    text: rules.map((r) => r.text).join('；'),
  };
}
function commercialChanges(a: Version, b: Version, pairs: Map<string, Line>) {
  const x = a.commercialTerms,
    y = b.commercialTerms;
  const left = terms(a, (id) => id),
    right = terms(b, (id) => pairs.get(id)?.id ?? id);
  const fields = [
    ...fieldChange('delivery', '交货期', a.deliveryTerms, b.deliveryTerms),
    ...fieldChange(
      'tax',
      '税费',
      formatTaxLabel(a.taxMode, a.taxRate),
      formatTaxLabel(b.taxMode, b.taxRate),
    ),
    ...fieldChange('valid', '有效期', a.validUntil, b.validUntil),
    ...fieldChange('payment', '付款方式', x.paymentTerms, y.paymentTerms),
    ...fieldChange('freight', '运费说明', x.freight, y.freight),
    ...fieldChange('install', '安装调试', x.installation, y.installation),
    ...fieldChange('warranty', '质保期', x.warranty, y.warranty),
    ...fieldChange('remarks', '商务备注', x.remarks, y.remarks),
    ...fieldChange('currency', '币种', a.currency, b.currency),
  ];
  if (left.key !== right.key)
    fields.push({
      key: 'conditions',
      label: '商务条件',
      previous: left.text || null,
      current: right.text || null,
      status: !left.text ? 'added' : !right.text ? 'removed' : 'updated',
    });
  return fields;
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

function documents(a: Version, b: Version, batch: readonly string[] = []) {
  const origins = new Map(b.documentOrigins?.map((o) => [o.documentId, o.origin]));
  const previous = new Set(a.documentLinks.map((d) => d.documentId)),
    current = new Set(b.documentLinks.map((d) => d.documentId));
  const received: Version['documentLinks'] = [],
    carried: Version['documentLinks'] = [];
  for (const doc of b.documentLinks) {
    const id = doc.documentId;
    const origin = origins.get(id) ?? (batch.includes(id) || !previous.has(id) ? 'received' : 'carried');
    (origin === 'received' ? received : carried).push(doc);
  }
  return { received, carried, removed: a.documentLinks.filter((d) => !current.has(d.documentId)) };
}
function quantity(l: Line) {
  return [normalizeDecimalText(l.quantityNum) ?? l.quantityRaw, l.unit].filter(Boolean).join(' ');
}
const spec = (l: Line) => [l.supplierItemName, l.supplierSpecText].filter(Boolean).join(' · ');

export function diffVersions(source: DiffSource) {
  if (source.kind === 'frozen' || !source.canViewPrice) return null;
  const current = source.currentVersion;
  if (!current.previousVersionId) return null;
  const previous = source.versions.find(
    (v) =>
      v.id === current.previousVersionId &&
      v.proposalId === current.proposalId &&
      v.projectId === current.projectId &&
      v.invitationId === current.invitationId &&
      v.supplierVersionNo < current.supplierVersionNo,
  );
  if (!previous) return null;
  const read = (v: Version) =>
    buckets(v.snapshotFields ?? source.sheets?.[v.id]?.fields ?? [], (f) => f.lineId || '');
  const old = read(previous),
    now = read(current);
  const baselineSource =
    previous.snapshotFields && current.snapshotFields
      ? ('snapshotFields' as const)
      : previous.snapshotFields || current.snapshotFields
        ? ('mixed' as const)
        : ('agreement' as const);
  const { pairs, added, removed } = align(previous.lines, current.lines);
  const documentDiff = documents(previous, current, source.receivedDocIds);
  const fresh = new Set(documentDiff.received.map((d) => d.documentId));
  const origins = source.sheets?.[current.id]?.origins;
  const comparable = previous.currency === current.currency && previous.minorUnit === current.minorUnit;
  const total = comparable
    ? moneyChange(originalQuote(previous).amount, originalQuote(current).amount)
    : null;
  const lineDiffsById: Record<string, LineDiff> = Object.create(null);
  const changedLineIds: string[] = [];
  let priceChangedCount = 0,
    paramAddedCount = 0,
    paramUpdatedCount = 0,
    paramRemovedCount = 0;
  const commercialDiffs = [
    ...commercialChanges(previous, current, pairs),
    ...fieldChanges(old.get('') ?? [], now.get('') ?? []),
  ];
  const fieldDiffsById: Record<string, FieldChange> = Object.create(null);
  for (const f of commercialDiffs) if (f.fieldId) fieldDiffsById[f.fieldId] = f;
  for (const line of current.lines) {
    const prior = pairs.get(line.id);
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
    const diff: LineDiff = {
      status: added.has(line.id) ? 'added' : 'structure_changed',
      fields: [],
      receivedDocumentIds,
      previousLineId: prior?.id,
    };
    if (prior || added.has(line.id)) {
      diff.fields = fieldChanges(prior ? (old.get(prior.id) ?? []) : [], fields);
      for (const field of diff.fields) {
        if (field.fieldId) fieldDiffsById[field.fieldId] = field;
        if (field.status === 'added') paramAddedCount++;
        if (field.status === 'updated') paramUpdatedCount++;
        if (field.status === 'removed') paramRemovedCount++;
      }
    }
    if (prior) {
      if (comparable) {
        if (prior.supplierLineTotalMinor !== line.supplierLineTotalMinor)
          diff.price = moneyChange(prior.supplierLineTotalMinor, line.supplierLineTotalMinor);
        diff.unitPrice = change(
          normalizeDecimalText(prior.unitPriceDecimal),
          normalizeDecimalText(line.unitPriceDecimal),
        );
        if (diff.price || diff.unitPrice) priceChangedCount++;
      }
      diff.quantity = change(quantity(prior), quantity(line));
      diff.spec = change(spec(prior), spec(line));
      const structural =
        prior.pricingRole !== line.pricingRole ||
        prior.responseType !== line.responseType ||
        prior.costMode !== line.costMode ||
        prior.feeBindingMode !== line.feeBindingMode ||
        prior.bundleBreakable !== line.bundleBreakable;
      diff.status = structural
        ? 'structure_changed'
        : diff.price ||
            diff.unitPrice ||
            diff.quantity ||
            diff.spec ||
            diff.fields.length ||
            receivedDocumentIds.length
          ? 'modified'
          : 'unchanged';
    }
    lineDiffsById[line.id] = diff;
    if (diff.status !== 'unchanged') changedLineIds.push(line.id);
  }
  // 一行多处改动只算一次。整单、文件变化在没有对应行的情况下仍须可见。
  const linked = new Set(Object.values(lineDiffsById).flatMap((l) => l.receivedDocumentIds));
  const count =
    changedLineIds.length +
    removed.length +
    commercialDiffs.length +
    documentDiff.removed.length +
    documentDiff.received.filter((d) => !linked.has(d.documentId)).length;
  const totalChangeCount = count || (total && total.previous !== total.current ? 1 : 0);
  return {
    previousVersionId: previous.id,
    previousVersionNo: previous.supplierVersionNo,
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
    paramAddedCount,
    paramUpdatedCount,
    paramRemovedCount,
    lineAddedCount: added.size,
    lineRemovedCount: removed.length,
    commercialChangedCount: commercialDiffs.length,
    totalChangeCount,
    changedLineIds,
    lineDiffsById,
    fieldDiffsById,
    removedLines: removed,
    commercialDiffs,
    documentDiff,
  };
}
export type VersionDiff = NonNullable<ReturnType<typeof diffVersions>>;
