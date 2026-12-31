import type {
  ComparisonColumnView,
  ComparisonMatrixRow,
  ComparisonExtraLineRow,
  QuoteLineDto,
} from '@shared/api.interface';
import { offeredItems } from '@shared/quote-coverage';
import { readIntegrityHold, readLineGroupCodes } from './quote-origin';

export interface VendorCoverage {
  id: string;
  name: string;
  columns: ComparisonColumnView[];
  items: Map<string, ComparisonColumnView[]>;
}

export type MatrixSeed =
  | { mode: 'empty' }
  | { mode: 'only'; ids: string[] }
  | { mode: 'match'; id: string };

export function resolveMatrixInit(
  seed: MatrixSeed | undefined,
  initialPackageId?: string,
  initialItems?: readonly string[],
): {
  manual: string[] | null;
  anchorId: string;
  group: string;
  onlyPicked: boolean;
} {
  if (seed?.mode === 'only') {
    return {
      manual: [...seed.ids],
      anchorId: '',
      group: initialPackageId ? 'p:' + initialPackageId : '',
      onlyPicked: Boolean(initialItems?.length),
    };
  }
  if (seed?.mode === 'match') {
    return {
      manual: null,
      anchorId: seed.id,
      group: initialPackageId ? 'p:' + initialPackageId : initialItems?.length ? '' : 'anchor',
      onlyPicked: Boolean(initialItems?.length),
    };
  }
  if (initialPackageId) {
    return {
      manual: null,
      anchorId: '',
      group: 'p:' + initialPackageId,
      onlyPicked: Boolean(initialItems?.length),
    };
  }
  if (initialItems?.length) {
    return {
      manual: null,
      anchorId: '',
      group: '',
      onlyPicked: true,
    };
  }
  return {
    manual: [],
    anchorId: '',
    group: '',
    onlyPicked: false,
  };
}

export function indexCoverage(rows: ComparisonMatrixRow[], columns: ComparisonColumnView[], canViewPrice = true) {
  const vendors = new Map<string, VendorCoverage>();
  const byId = new Map(rows.map((row) => [row.projectItemId, row]));
  const codeToItemId = new Map(
    rows
      .filter((row) => Boolean(row.itemCode?.trim()))
      .map((row) => [row.itemCode.trim(), row.projectItemId]),
  );
  const count = new Map<string, number>();
  for (const col of columns) {
    if (!col.supplierId || !col.currentResponse || col.hasNewerVersion || col.isExpired) continue;
    const vendor: VendorCoverage = vendors.get(col.supplierId) ?? {
      id: col.supplierId,
      name: col.supplierName,
      items: new Map(),
      columns: [],
    };
    // An invoice may consist solely of extra charges or carry an integrityHold.
    // Keep it visible so the original quote and hold reason can be inspected.
    let used =
      Boolean(readIntegrityHold(col) && col.lines.length > 0) ||
      col.lines.some(
        (line) =>
          (!line.itemLinks.length || line.pricingRole === 'separate_fee' || line.pricingRole === 'discount') &&
          line.responseType === 'offered' &&
          (line.supplierLineTotalMinor != null || line.unitPriceDecimal != null),
      );
    for (const id of offeredItems(col.lines, codeToItemId, canViewPrice ? 'priced' : 'technical')) {
      const cell = byId.get(id)?.cellsByVersionId[col.proposalVersionId];
      // A later requirement edit affects eligibility, never the rows on the offer.
      if (!cell) continue;
      const prior = vendor.items.get(id);
      if (!prior) count.set(id, (count.get(id) ?? 0) + 1);
      vendor.items.set(id, [...(prior ?? []), col]);
      used = true;
    }
    if (used) {
      vendor.columns.push(col);
      vendors.set(vendor.id, vendor);
    }
  }
  return { vendors: [...vendors.values()], count };
}

// An anchor's five items remain the denominator even if another supplier offers fifty.
export function findPeers(anchor: VendorCoverage, vendors: VendorCoverage[]) {
  return vendors
    .filter((v) => v.id !== anchor.id)
    .map((v) => ({
      vendor: v,
      common: [...anchor.items.keys()].filter((id) => v.items.has(id)).length,
    }))
    .filter((x) => x.common > 0)
    .sort(
      (a, b) =>
        b.common - a.common ||
        a.vendor.items.size - b.vendor.items.size ||
        a.vendor.name.localeCompare(b.vendor.name, 'zh'),
    );
}

export type RowMode = 'union' | 'common' | 'unique' | 'anchor';
export function inSelection(id: string, vendors: VendorCoverage[], mode: RowMode, anchor?: VendorCoverage) {
  if (mode === 'anchor' && anchor) return anchor.items.has(id);
  if (mode === 'common') return vendors.length > 0 && vendors.every((v) => v.items.has(id));
  if (mode === 'unique') return vendors.filter((v) => v.items.has(id)).length === 1;
  return vendors.some((v) => v.items.has(id));
}

export function hasDeviation(row: ComparisonMatrixRow, columns: ComparisonColumnView[]) {
  return columns.some((col) =>
    row.cellsByVersionId[col.proposalVersionId]?.lines?.some(
      (line) =>
        line.deviationNote?.trim() ||
        ['pending_clarify', 'minor_deviation', 'major_deviation'].includes(line.deviationLevel),
    ),
  );
}

// Coverage is counted by supplier, even when a supplier has several current offers.
export function supplierScope(
  candidates: ComparisonMatrixRow[],
  vendors: VendorCoverage[],
  scope: 'union' | 'common' | 'deviation' | 'equipment',
  anchor?: VendorCoverage,
) {
  const count = new Map<string, number>();
  for (const v of vendors) for (const id of v.items.keys()) count.set(id, (count.get(id) ?? 0) + 1);
  const columns = vendors.flatMap((v) => v.columns);
  const rows = candidates.filter((row) => {
    if (scope === 'equipment') return true;
    const id = row.projectItemId;
    if (anchor) return anchor.items.has(id);
    if (scope === 'deviation') return count.has(id) && hasDeviation(row, columns);
    return scope === 'union' ? count.has(id) : inSelection(id, vendors, 'common');
  });
  return { rows, count };
}

// Preserve the explicit list if an older revision, a removed item, or groupCodes would diverge.
export function matchesOfferedUnion(columns: ComparisonColumnView[], ids: string[], rows?: ComparisonMatrixRow[]) {
  const byId = new Set(rows?.map((r) => r.projectItemId));
  const byCode = new Map(rows?.map((r) => [r.itemCode.trim(), r.projectItemId]));
  const lines = columns.flatMap((c) => c.lines);
  if (
    lines.some((line) => {
      if (line.groupItemIds && line.groupItemIds.length > 0) {
        return Boolean(rows) && line.groupItemIds.some((gid) => !byId.has(gid.trim()));
      }
      return readLineGroupCodes(line).some((code) => !byCode.has(code));
    })
  ) {
    return false;
  }
  const all = offeredItems(lines, byCode);
  return all.size === ids.length && ids.every((id) => all.has(id));
}

// Removing unquoted rows or reordering the same versions changes no server totals or rankings.
// A single omitted link (including a bundle member or groupCodes line) requires a fresh evaluation.
export function canReuseEvaluation(
  original: ComparisonColumnView[],
  selected: ComparisonColumnView[],
  ids: string[],
  allRows: boolean,
) {
  if (selected.length !== original.length || !ids.length) return false;
  const versions = new Set(selected.map((c) => c.proposalVersionId));
  if (!original.every((c) => versions.has(c.proposalVersionId))) return false;
  if (allRows) return true;
  const kept = new Set(ids);
  return original.every((c) =>
    c.lines.every(
      (line) =>
        (line.groupItemIds?.length ?? 0) === 0 &&
        readLineGroupCodes(line).length === 0 &&
        line.itemLinks.every((link) => kept.has(link.projectItemId)),
    ),
  );
}

// Never infer extras from a filtered matrix: hidden equipment is still part of the original scope.
export function originalExtras(vendors: VendorCoverage[], rows: ComparisonExtraLineRow[]) {
  const byVersion = new Map<string, ComparisonExtraLineRow[]>();
  for (const row of rows) {
    const bucket = byVersion.get(row.proposalVersionId) ?? [];
    bucket.push(row);
    byVersion.set(row.proposalVersionId, bucket);
  }
  return new Map(
    vendors.map((v) => [
      v.id,
      v.columns.flatMap((c) => {
        const extras = byVersion.get(c.proposalVersionId);
        if (!extras) return [];
        const lines = new Map(c.lines.map((line) => [line.id, line]));
        return extras.map((row) => ({ row, c, line: lines.get(row.quoteLineId) }));
      }),
    ]),
  );
}
