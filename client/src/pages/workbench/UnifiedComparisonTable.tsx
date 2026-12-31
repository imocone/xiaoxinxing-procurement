import { versionSourceHint, formatRoundVersion, formatProposalVersion } from '@shared/version-format';
import { PriceSource } from './PriceSource';
import {
  buildComparisonMatrixFeeDisplayContext,
  formatOfferTitle,
  getVisibleCellRiskFlags,
  quoteRowLabel,
  originalQuote,
  rankingNote,
  resolveComparisonFeeLineDisplayMode,
  resolveComparisonHostDisplayPricing,
  type ScopedQuoteSummary,
} from '@shared/quote-coverage';
import {
  collectDescendantParts,
  COMPARISON_COMMERCIAL_FIELDS,
  filterOpenVersionTasks,
  pickPopupFocusForRisk,
  riskFlagButtonClass,
  summarizeComparisonColumn,
  type ComparisonPopupFocusTarget,
} from './comparison-helpers';
import { ComparisonViewport, type ZoomControl } from './ComparisonZoom';
import { EquipmentDetailsDialog } from './EquipmentDetailsDialog';
// Presentation from archive/v1-legacy-snapshot (960012c), backed by current evaluation DTOs.
import React, { useState } from 'react';
import { X, ChevronDown, ChevronRight } from 'lucide-react';
import type {
  ComparisonColumnView as Column,
  ComparisonMatrixRow as Row,
  ComparisonCellLineSummary as Line,
  ProjectItemDto,
  DocumentDto,
  ComparisonExtraLineRow,
} from '@shared/api.interface';
import { formatQtyWithUnit, formatUnitPriceDisplay, formatYuanClean } from '@client/src/utils/format';
import {
  detectWholeOfferIssueLevel,
  docAttachmentStatus,
  orderedTerms,
} from './quote-presentation';
import { OneLine } from '../../components/OneLine';
import { useQuery } from '@tanstack/react-query';
import { getComparisonReviews, getProjectReviewTasks } from '../../api/sourcing';
import { ComparisonExtract } from './ComparisonExtract';
import { QuoteNote, StructuredQuoteSpecs } from './StructuredQuoteSpecs';
import { originalExtras, type VendorCoverage } from './coverage';
import {
  costChipClass,
  originHierarchyMeta,
  PART_KIND_LABELS,
  partChipClass,
  readIntegrityHold,
  readLineGroupCodes,
  summarizeLinePricing,
  summarizeQuoteAddons,
} from './quote-origin';
import { activeTasksForQuoteLine, shortItemCode } from './review-tasks';

// Miaoda's editor decorates JSX components. Keep those attributes off fragments.
function ColumnPair({ children }: React.PropsWithChildren) {
  return <>{children}</>;
}
function money(value: string | null | undefined, c: Column) {
  return formatYuanClean(value, c.minorUnit, c.currency);
}
function quantity(line: { quantityRaw: string | null; quantityNum?: string | null; unit?: string | null }) {
  return formatQtyWithUnit(line.quantityRaw || line.quantityNum, line.unit);
}
const isCharge = (line: Line) => line.pricingRole === 'separate_fee' || line.pricingRole === 'discount';
function linePrice(line: Line, c: Column, isGroupLine: boolean = false) {
  if (line.pricingRole === 'included_in_line') return '已含';
  if (line.pricingRole === 'free_of_charge') return '免费';
  if (line.lineTotalMinor == null) return line.displayText;
  if (isGroupLine) return '合报 ' + money(line.lineTotalMinor, c);
  if (line.groupTotalMinor != null) return '主项 ' + money(line.lineTotalMinor, c);
  return (line.pricingRole === 'bundle_total' ? '整套 ' : '') + money(line.lineTotalMinor, c);
}
const conditions = COMPARISON_COMMERCIAL_FIELDS;
interface Props {
  canViewPrice?: boolean;
  documents: DocumentDto[];
  viewer: string;
  active: boolean;
  projectId: string;
  vendors: VendorCoverage[];
  allRows?: Row[];
  rows: Row[];
  visible: Row[];
  defaultScope: boolean;
  projectCount: Map<string, number>;
  items: ProjectItemDto[];
  zoom: ZoomControl;
  isFullscreen: boolean;
  scrollContainerRef: React.RefObject<HTMLDivElement | null>;
  compactSpecs: boolean;
  collapsedParents?: string[];
  onCollapsedParentsChange?: React.Dispatch<React.SetStateAction<string[]>>;
  count: Map<string, number>;
  anchor?: VendorCoverage;
  overlap: Map<string, number>;
  picked: string[];
  onToggleItem: (id: string) => void;
  onToggleItems?: (ids: string[]) => void;
  onClearPicked?: () => void;
  onMatch: (id: string) => void;
  onRemove: (id: string) => void;
  onSource: (
    c: Column,
    docId?: string | null,
    ref?: string | null,
    focusLineId?: string,
    exclusion?: string,
    focus?: ComparisonPopupFocusTarget,
  ) => void;
  extraRows: ComparisonExtraLineRow[];
  onChoose: () => void;
  addVendor: React.ReactNode;
  lowByItem: Map<string, string[]>;
  searchActive?: boolean;
}
export function RemoveVendorButton({
  vendor, onRemove,
}: { vendor: VendorCoverage; onRemove: (id: string) => void }) {
  return (
    <button
      type="button"
      className="no-print grid size-5 shrink-0 place-items-center rounded text-zinc-300 transition-colors hover:bg-white/15 hover:text-white [@media(pointer:coarse)]:size-10"
      title={`从比价表移除${vendor.name}`}
      aria-label={'移除' + vendor.name}
      onClick={() => onRemove(vendor.id)}
    >
      <X size={13} />
    </button>
  );
}

export function UnifiedComparisonTable({
  canViewPrice = true,
  documents, viewer, active,
  projectId,
  vendors,
  allRows,
  rows,
  visible,
  defaultScope,
  projectCount,
  items,
  zoom,
  isFullscreen,
  scrollContainerRef,
  compactSpecs,
  collapsedParents,
  onCollapsedParentsChange,
  count,
  anchor,
  overlap,
  picked,
  onToggleItem,
  onToggleItems,
  onClearPicked,
  onMatch,
  onRemove,
  onSource,
  extraRows,
  onChoose,
  addVendor,
  lowByItem,
  searchActive = false,
}: Props) {
  const [localCollapsed, setLocalCollapsed] = useState<string[]>([]);
  // 成套机组默认收起（展示整组含配总价），点击展开查看各主机与共用配套分项价；搜索命中时自动展开
  const [expandedAssemblies, setExpandedAssemblies] = useState<Record<string, boolean>>({});
  const collapsed = collapsedParents ?? localCollapsed;
  const setCollapsed = onCollapsedParentsChange ?? setLocalCollapsed;
  const versionIds = [...new Set(vendors.flatMap(v => v.columns.map(c => c.proposalVersionId)))].sort();
  const reviews = useQuery({
    queryKey: ['comparison-reviews', projectId, viewer, versionIds],
    queryFn: () => getComparisonReviews(projectId, versionIds),
    enabled: active && !compactSpecs && versionIds.length > 0,
    retry: false,
  });
  const reviewTasksQuery = useQuery({
    queryKey: ['review-tasks', projectId, 'global'],
    queryFn: () => getProjectReviewTasks(projectId),
    enabled: active && versionIds.length > 0,
    retry: false,
  });
  const tasksByVersionId = React.useMemo(() => {
    const map = new Map<string, import('@shared/review').ReviewTask[]>();
    const allTasks = reviewTasksQuery.data;
    if (!allTasks?.length) return map;
    for (const v of vendors) {
      for (const col of v.columns) {
        if (!map.has(col.proposalVersionId)) {
          map.set(
            col.proposalVersionId,
            filterOpenVersionTasks(allTasks, col.proposalVersionId, col.invitationId),
          );
        }
      }
    }
    return map;
  }, [reviewTasksQuery.data, vendors]);
  const openColumnFocus = (
    column: Column,
    focus: ComparisonPopupFocusTarget,
    exclusion?: string,
  ) => {
    onSource(column, null, null, focus.focusLineId, exclusion, focus);
  };
  const isReference = (c: Column, line: Line) =>
    reviews.data?.[c.proposalVersionId]?.origins?.[line.quoteLineId]?.kind === 'zero';
  const childLinesOf = (c: Column, quoteLineId: string) =>
    collectDescendantParts(c.lines, reviews.data?.[c.proposalVersionId]?.origins, quoteLineId);
  // Track multi-station shared quotes (groupCodes / bundle_total) so total price displays once.
  const firstSharedStationByVer = new Map<string, Map<string, string>>();
  const anyIntegrityHold = vendors.some((v) =>
    v.columns.some((col) => Boolean(readIntegrityHold(col))),
  );
  const vendorCount = vendors.length;
  const fontScaleClass = 'text-xs';
  const demands = new Set(items.filter((item) => item.itemKind === 'demand').map((item) => item.id));
  const itemIndex = new Map(items.map((item) => [item.id, item.currentRevision]));
  const parentIds = new Set(rows.map((r) => r.parentId).filter(Boolean));
  const childCountByParentId = new Map<string, number>();
  for (const r of rows) {
    if (r.parentId) {
      childCountByParentId.set(r.parentId, (childCountByParentId.get(r.parentId) ?? 0) + 1);
    }
  }
  const allAssemblyNames = [...new Set(rows.map((r) => (r.assemblyGroup ?? '').trim()).filter(Boolean))];
  const allParentsList = rows.filter((r) => parentIds.has(r.projectItemId)).map((r) => r.projectItemId);
  const hasCollapsibleHierarchy = allAssemblyNames.length > 0 || allParentsList.length > 0;
  const anyCollapsed =
    allAssemblyNames.some((ag) => !(expandedAssemblies[ag] ?? searchActive)) ||
    allParentsList.some((pid) => collapsed.includes(pid));
  const toggleAllHierarchy = () => {
    if (anyCollapsed) {
      setExpandedAssemblies(Object.fromEntries(allAssemblyNames.map((ag) => [ag, true])));
      setCollapsed([]);
    } else {
      setExpandedAssemblies(Object.fromEntries(allAssemblyNames.map((ag) => [ag, false])));
      setCollapsed(allParentsList);
    }
  };
  const hidden = new Set<string>();
  const visibleRows = visible.filter((r) => {
    if (
      !searchActive &&
      visible === rows &&
      r.parentId &&
      (hidden.has(r.parentId) || collapsed.includes(r.parentId))
    ) {
      hidden.add(r.projectItemId);
      return false;
    }
    return true;
  });
  const pickedSet = new Set(picked);
  const poolRows = allRows ?? rows;
  const pickedRows = picked.length > 0 ? poolRows.filter((r) => pickedSet.has(r.projectItemId)) : [];
  const scopeMode: 'picked' | 'filtered' | 'none' =
    pickedRows.length > 0
      ? 'picked'
      : !defaultScope || visible !== rows
        ? 'filtered'
        : 'none';
  const scopeTargetRows =
    scopeMode === 'picked' ? pickedRows : scopeMode === 'filtered' ? visible : [];
  const scopeLabel = scopeMode === 'picked' ? '已选' : '当前';
  const computeColumnScoped = (column: Column): ScopedQuoteSummary | null => {
    if (scopeMode === 'none') return null;
    return summarizeComparisonColumn(
      column,
      scopeTargetRows,
      poolRows,
      reviews.data?.[column.proposalVersionId]?.origins,
    );
  };
  const gap = <td className="bg-zinc-50/70 border-0 p-0" />;
  const feeDisplayCtxByVer = new Map(
    vendors.flatMap((v) =>
      v.columns.map((c) => [
        c.proposalVersionId,
        buildComparisonMatrixFeeDisplayContext(c, visibleRows),
      ]),
    ),
  );
  const extras = originalExtras(vendors, extraRows);
  // Unlinked original lines have no common equipment identity. Keep each in its own offer.
  const showExtras = vendors.some((v) => extras.get(v.id)?.length);
  const allExtraEntries = vendors.flatMap((v) => extras.get(v.id) ?? []);
  const isOutOfListExtraEntry = (entry: (typeof allExtraEntries)[number]) => {
    const origin = reviews.data?.[entry.c.proposalVersionId]?.origins?.[entry.row.quoteLineId];
    const originMeta = originHierarchyMeta(origin, entry.line);
    return (
      originMeta.isOutside ||
      (entry.line
        ? !entry.line.itemLinks.length &&
          !entry.line.requiredWithQuoteLineId &&
          !entry.line.groupCodes?.length &&
          !entry.line.accessoryParentCode &&
          ['single_item', 'bundle_total', 'free_of_charge'].includes(entry.line.pricingRole)
        : ['single_item', 'bundle_total', 'free_of_charge'].includes(entry.row.pricingRole))
    );
  };
  const afterOffers = visibleRows.reduce(
    (end, row, i) => (vendors.some((v) => v.items.has(row.projectItemId)) ? i + 1 : end),
    0,
  );
  const extraSection = showExtras && (
    <tr className="m-print-block border-y border-zinc-300 bg-zinc-50">
      <td className="m-sticky-col sticky left-0 z-10 bg-zinc-50 border-r border-zinc-200 px-2.5 py-3 align-top text-xs">
        <strong>报价明细</strong>
      </td>
      {vendors.map((v) => (
        <ColumnPair key={v.id}>
          {gap}
          <td className="align-top px-3 py-3 text-xs space-y-2">
            {extras.get(v.id)?.length
              ? extras.get(v.id)?.map((entry) => {
                  const { row, c, line } = entry;
                  const origin = reviews.data?.[c.proposalVersionId]?.origins?.[row.quoteLineId];
                  const originMeta = originHierarchyMeta(origin, line);
                  const isOutOfList = isOutOfListExtraEntry(entry);
                  const exFeeCtx = feeDisplayCtxByVer.get(c.proposalVersionId);
                  const exFeeMode = exFeeCtx
                    ? resolveComparisonFeeLineDisplayMode(
                        {
                          quoteLineId: row.quoteLineId,
                          pricingRole: line?.pricingRole ?? row.pricingRole,
                          requiredWithQuoteLineId: line?.requiredWithQuoteLineId ?? null,
                        },
                        line,
                        exFeeCtx,
                      )
                    : 'normal';
                  const lineTasks =
                    isOutOfList && line
                      ? activeTasksForQuoteLine(
                          tasksByVersionId.get(c.proposalVersionId) ?? [],
                          c.proposalVersionId,
                          line,
                        )
                      : [];
                  return (
                  <div key={row.rowKey} className="space-y-1">
                    <button
                      type="button"
                      onClick={() => onSource(c, null, null, row.quoteLineId)}
                      className="w-full text-left space-y-1 hover:underline"
                    >
                      {exFeeMode === 'rolled_up_in_scope' && line?.requiredWithQuoteLineId && line.feeBindingMode === 'mandatory' && (
                        <span className="text-xs text-zinc-500">已计入 {c.lines.find(x => x.id === line.requiredWithQuoteLineId)?.itemLinks[0]?.itemCode} 组价</span>
                      )}
                      {v.columns.length > 1 && (
                        <div>
                          {formatProposalVersion(c,true)}
                        </div>
                      )}
                      <div className={`flex flex-wrap items-center gap-1 font-semibold ${isOutOfList ? 'text-amber-800' : ''}`}>
                        <span>
                          {isOutOfList && origin?.code ? `原报 ${origin.code} · ` : ''}
                          {formatOfferTitle(row.supplierItemName, row.supplierSpecText)}
                        </span>
                        {isOutOfList ? (
                          <span className={partChipClass('outside')}>{PART_KIND_LABELS.outside}</span>
                        ) : originMeta.partLabel ? (
                          <span className={partChipClass(originMeta.partKind)}>
                            {originMeta.partLabel}
                          </span>
                        ) : null}
                        {!isOutOfList && originMeta.costLabel && (
                          <span className={costChipClass(originMeta.costMode)}>
                            {originMeta.costLabel}
                          </span>
                        )}
                      </div>
                      <div className={`flex flex-wrap justify-between gap-2 ${isOutOfList ? 'text-amber-800' : 'text-zinc-600'}`}>
                        <span>
                          {line ? quantity(line) : formatQtyWithUnit(row.quantityRaw, null)}
                          {exFeeMode === 'normal' && line?.unitPriceDecimal != null &&
                            ` · 单价 ${formatUnitPriceDisplay(line.unitPriceDecimal)}`}
                        </span>
                        <strong className={exFeeMode !== 'normal' ? 'text-xs font-normal italic text-zinc-500' : isOutOfList ? 'text-amber-800 tabular-nums' : 'text-zinc-950 tabular-nums'}>
                          {exFeeMode === 'rolled_up_in_scope'
                            ? '已并入主机组价'
                            : exFeeMode === 'bound_host_outside_scope'
                              ? '随他项主机组价'
                              : row.amountMinor == null
                                ? row.displayText
                                : money(row.amountMinor, c)}
                        </strong>
                      </div>
                    </button>
                    {isOutOfList && lineTasks.length > 0 ? (
                      <div className="space-y-1">
                        {lineTasks.map((t) => (
                          <button
                            key={t.id}
                            type="button"
                            onClick={() =>
                              onSource(c, null, null, row.quoteLineId, undefined, {
                                focusLineId: row.quoteLineId,
                                focusTaskId: t.id,
                              })
                            }
                            className="block w-full text-left text-xs text-amber-800 hover:underline"
                          >
                            待澄清：{t.context?.title || t.question}
                          </button>
                        ))}
                      </div>
                    ) : (
                      <QuoteNote level={row.deviationLevel ?? line?.deviationLevel}
                        text={compactSpecs ? undefined : line?.deviationNote} />
                    )}
                  </div>
                  );
                })
              : '—'}
          </td>
        </ColumnPair>
      ))}
    </tr>
  );
  return (
    <div className="m-print-sheet rounded-lg border border-slate-200 bg-white shadow-2xs overflow-hidden">
      {!compactSpecs && reviews.isError && (
        <button type="button" className="no-print p-2 text-xs text-amber-800" onClick={() => void reviews.refetch()}>
          协议摘录读取失败，当前仅显示报价原文。点击重试
        </button>
      )}
      {!compactSpecs && reviews.isLoading && <div className="no-print p-2 text-xs" role="status">正在读取协议摘录…</div>}
      <ComparisonViewport
        target={scrollContainerRef}
        zoom={zoom}
        count={vendorCount}
        columnIds={vendors.map((v) => v.id)}
        full={isFullscreen}
        onChoose={onChoose}
        addVendor={addVendor}
      >
        <colgroup>
          <col />
          {vendors.flatMap((v: VendorCoverage) => [
            <col key={`cg-gap-${v.id}`} />,
            <col key={`cg-v-${v.id}`} />,
          ])}
        </colgroup>

        {/* 冻结顶表头（保留经典沉稳深色压阵块 × 紧凑 2 行高密度布局） */}
        <thead className="sticky top-0 z-30">
          <tr>
            <th
              data-empty={vendorCount === 0}
              className="m-sticky-col sticky left-0 top-0 z-40 border-r border-slate-700/80 border-b-2 border-slate-900 bg-slate-800 px-2.5 py-1.5 text-left align-middle text-xs font-semibold text-white shadow-[inset_0_1px_0_rgba(255,255,255,0.06),2px_0_6px_-2px_rgba(15,23,42,0.22)]"
            >
              <div className="flex items-baseline justify-between gap-2 leading-5">
                <span className="truncate text-[13px] font-semibold tracking-tight text-white" title="点击下方任意设备行即可勾选，按所选设备汇总各厂小计">我方清单基准</span>
                <span className="shrink-0 whitespace-nowrap text-xs font-normal text-slate-300 tabular-nums">
                  {visible !== rows ? `${visible.length}/` : ''}
                  {vendorCount ? `${rows.length} 项` : '暂无报价'}
                </span>
              </div>
              {(scopeMode !== 'none' || hasCollapsibleHierarchy) ? (
                <div className="mt-1 flex flex-wrap items-center justify-between gap-1 leading-4">
                  {hasCollapsibleHierarchy ? (
                    <button
                      type="button"
                      className="no-print rounded border border-white/15 bg-white/10 px-1.5 py-0 text-xs font-normal leading-5 text-slate-100 transition-colors hover:bg-white/20"
                      onClick={toggleAllHierarchy}
                    >
                      {anyCollapsed
                        ? '展开全部明细'
                        : allAssemblyNames.length > 0
                          ? '收起至机组'
                          : '收起全部配套'}
                    </button>
                  ) : <span />}
                  {scopeMode !== 'none' ? (
                    <span className="inline-flex items-center gap-1 rounded border border-white/15 bg-white/10 px-1.5 py-0 text-xs font-medium leading-5 text-white tabular-nums">
                      <span>
                        {scopeMode === 'picked'
                          ? `已选 ${scopeTargetRows.length} 项`
                          : `当前 ${scopeTargetRows.length} 项`}
                      </span>
                      {scopeMode === 'picked' && onClearPicked ? (
                        <button
                          type="button"
                          className="no-print text-xs font-normal text-slate-200 underline underline-offset-2 hover:text-white"
                          onClick={onClearPicked}
                        >
                          清选
                        </button>
                      ) : null}
                    </span>
                  ) : null}
                </div>
              ) : null}
            </th>
            {vendors.map((v) => {
              const c = v.columns[0];
              const pending = rows.some((r) =>
                v.items
                  .get(r.projectItemId)
                  ?.some((col) =>
                    r.cellsByVersionId[col.proposalVersionId]?.lines?.some(
                      (line) => line.deviationLevel === 'pending_clarify',
                    ),
                  ),
              );
              const peerOverlapLabel =
                anchor && anchor.id !== v.id
                  ? '同报 ' + (overlap.get(v.id) ?? 0) + '/' + anchor.items.size
                  : '';
              return (
                <ColumnPair key={v.id}>
                  <th className="bg-[var(--m-canvas)] border-0 p-0 sticky top-0 z-30" />
                  <th
                    data-col-id={v.id}
                    className="sticky top-0 z-30 h-px border-b-2 border-slate-900 bg-slate-800 px-2.5 py-1.5 text-left align-top text-white shadow-[inset_0_1px_0_rgba(255,255,255,0.06)]"
                  >
                    <div className="flex h-full flex-col justify-between gap-1">
                    {/* 第 1 行：厂家名优先保证完整展示，版本标 + 找同报/同报数 + 移除并排 */}
                    <div className="vendor-title flex items-center justify-between gap-1 leading-5">
                      <div className="flex min-w-0 flex-1 items-center gap-1">
                        <span
                          className="cmp-vendor-name min-w-0 truncate font-semibold leading-5 tracking-tight text-white"
                          title={
                            v.columns.length === 1
                              ? v.name
                              : [
                                  v.name,
                                  ...v.columns.map((col) =>
                                    [col.proposalCode, formatRoundVersion(col.roundNo ?? 1, col), versionSourceHint(col)]
                                      .filter(Boolean)
                                      .join(' · '),
                                  ),
                                ].join('\n')
                          }
                        >
                          {v.name}
                        </span>
                        {v.columns.length === 1 ? (
                          <span
                            title={versionSourceHint(c)}
                            className="cmp-header-badge shrink-0 rounded border border-white/15 bg-white/10 px-1 py-0 font-mono text-xs leading-4 text-slate-200"
                          >
                            {formatRoundVersion(c.roundNo ?? 1, c)}
                          </span>
                        ) : (
                          <span className="cmp-header-badge shrink-0 whitespace-nowrap rounded border border-white/15 bg-white/10 px-1 py-0 text-xs font-normal leading-4 text-slate-200 tabular-nums">
                            {v.columns.length} 份报价
                          </span>
                        )}
                      </div>
                      <div className="flex shrink-0 items-center gap-0.5">
                        <button
                          type="button"
                          className={`cmp-header-action no-print shrink-0 whitespace-nowrap rounded px-1.5 py-0 text-xs font-normal leading-5 tabular-nums transition-colors [@media(pointer:coarse)]:min-h-9 ${
                            anchor?.id === v.id
                              ? 'bg-white/20 font-medium text-white'
                              : peerOverlapLabel
                                ? 'bg-white/10 text-slate-200 hover:bg-white/18 hover:text-white'
                                : 'text-slate-300 hover:bg-white/12 hover:text-white'
                          }`}
                          title={
                            anchor?.id === v.id
                              ? '点击取消同报筛选，恢复全部厂家与设备'
                              : peerOverlapLabel
                                ? `与基准厂${peerOverlapLabel}项 · 点击切换以 ${v.name} 为基准找同报`
                                : '找同报 · 只看与 ' + v.name + ' 同报的设备与厂家'
                          }
                          aria-label={anchor?.id === v.id ? '取消' + v.name + '同报筛选' : '查看与' + v.name + '同报的厂家'}
                          aria-pressed={anchor?.id === v.id}
                          onClick={() => onMatch(v.id)}
                        >
                          {anchor?.id === v.id ? '基准' : peerOverlapLabel || '找同报'}
                        </button>
                        <RemoveVendorButton vendor={v} onRemove={onRemove} />
                      </div>
                    </div>
                    {v.columns.map((column) => {
                      const quote = originalQuote(column);
                      const hold = readIntegrityHold(column);
                      const wholeLevel = detectWholeOfferIssueLevel(column.lines);
                      const docStatus = docAttachmentStatus(column.completeness);
                      const colOrigins = reviews.data?.[column.proposalVersionId]?.origins;
                      const quoteAddons = summarizeQuoteAddons(column.lines, colOrigins);
                      const scopedSum = computeColumnScoped(column);
                      const scopedFull =
                        scopedSum != null &&
                        !scopedSum.hold &&
                        scopedSum.totalCount > 0 &&
                        scopedSum.coveredCount === scopedSum.totalCount &&
                        !scopedSum.hasUnpriced &&
                        !scopedSum.hasCrossItemBundle;
                      // Only show non-obvious accounting caveats; coverage ratio X/Y already conveys missing count.
                      const scopedCaveat =
                        scopedSum == null || scopedSum.hold
                          ? null
                          : scopedSum.hasCrossItemBundle
                            ? '含合报'
                            : scopedSum.hasUnpriced
                              ? '含待核'
                              : null;
                      const scopedTooltip =
                        scopedSum == null
                          ? undefined
                          : scopedSum.hold
                            ? `整单待核，暂不参与所选合计：${hold}`
                            : scopedSum.coveredCount === 0
                              ? `${scopeLabel} ${scopedSum.totalCount} 项中，该厂均未报价`
                              : [
                                  `${scopeLabel} ${scopedSum.totalCount} 项中已报 ${scopedSum.coveredCount} 项`,
                                  scopedSum.coveredCount < scopedSum.totalCount
                                    ? `缺 ${scopedSum.totalCount - scopedSum.coveredCount} 项`
                                    : '',
                                  scopedSum.amountMinor != null
                                    ? scopedSum.addonAmountMinor != null && scopedSum.hostAmountMinor != null
                                      ? `主项 ${money(scopedSum.hostAmountMinor, column)} + ${scopedSum.addonLabel || '另计'} ${money(scopedSum.addonAmountMinor, column)} = 合计 ${money(scopedSum.amountMinor, column)}`
                                      : `合计 ${money(scopedSum.amountMinor, column)}`
                                    : '存在未列合价项',
                                  scopedSum.hasCrossItemBundle
                                    ? `含跨项合报（同时覆盖未选的 ${scopedSum.extraBundledCodes.map(shortItemCode).join('、') || '其他设备'}，不可拆价，已按原合报计入一次）`
                                    : '',
                                  scopedSum.hasUnpriced ? '含原表填 0 或未列合价项' : '',
                                  scopedSum.hasIncludedFromOutside ? '部分设备价格已含在未选主项中' : '',
                                ]
                                  .filter(Boolean)
                                  .join(' · ');
                      const wholeTooltip =
                        `${quote.label}（${quoteRowLabel(column)}）` +
                        (quoteAddons.hasAddons && quoteAddons.hostMinor && quoteAddons.addonMinor
                          ? ` · 含主项 ${money(quoteAddons.hostMinor, column)} + ${quoteAddons.addonLabel} ${money(quoteAddons.addonMinor, column)}`
                          : '') +
                        ' · 点击查看完整报价单';
                      const statusTooltip = `${docStatus.label}${wholeLevel ? (wholeLevel === 'major_deviation' ? ' · 整单有偏差' : ' · 整单待澄清') : pending ? ' · 有待澄清项' : ''}`;
                      const colTasks = tasksByVersionId.get(column.proposalVersionId);
                      const statusLine = (
                        <span
                          title={statusTooltip}
                          className="cmp-header-status inline-flex min-w-0 items-center gap-1 whitespace-nowrap text-xs"
                        >
                          {!docStatus.complete ? (
                            <button
                              type="button"
                              title={`${docStatus.label} · 点击弹窗查看当前版本报价单`}
                              onClick={() =>
                                openColumnFocus(
                                  column,
                                  pickPopupFocusForRisk(colTasks, { headerKind: 'docs' }),
                                )
                              }
                              className="rounded border border-amber-400/40 bg-amber-500/15 px-1.5 py-0 font-medium text-amber-200 transition-colors hover:bg-amber-500/25 hover:underline"
                            >
                              {docStatus.label.replace(/^资料：/, '')}
                            </button>
                          ) : (
                            <span
                              title="资料已齐"
                              className="inline-flex items-center gap-1 text-slate-300"
                            >
                              <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" aria-hidden="true" />
                              <span>{wholeLevel ? '资料齐' : '资料已齐'}</span>
                            </span>
                          )}
                          {wholeLevel ? (
                            <button
                              type="button"
                              title={`${wholeLevel === 'major_deviation' ? '整单有偏差' : '整单待澄清'} · 点击弹窗定位当前版本对应问题`}
                              onClick={() =>
                                openColumnFocus(
                                  column,
                                  pickPopupFocusForRisk(colTasks, {
                                    headerKind:
                                      wholeLevel === 'major_deviation'
                                        ? 'whole_deviation'
                                        : 'whole_clarify',
                                  }),
                                )
                              }
                              className={`rounded border px-1.5 py-0 font-medium transition-colors hover:underline ${
                                wholeLevel === 'major_deviation'
                                  ? 'border-red-400/45 bg-red-500/20 text-red-100 hover:bg-red-500/30'
                                  : 'border-amber-400/40 bg-amber-500/15 text-amber-200 hover:bg-amber-500/25'
                              }`}
                            >
                              {wholeLevel === 'major_deviation' ? '有偏差' : '待澄清'}
                            </button>
                          ) : pending && v.columns.length === 1 ? (
                            <>
                              <span className="text-slate-500">·</span>
                              <button
                                type="button"
                                title="有待澄清项 · 点击弹窗定位当前版本待办"
                                onClick={() =>
                                  openColumnFocus(
                                    column,
                                    pickPopupFocusForRisk(colTasks, { headerKind: 'clarify' }),
                                  )
                                }
                                className="text-amber-200 hover:text-amber-100 hover:underline"
                              >
                                有澄清
                              </button>
                            </>
                          ) : null}
                        </span>
                      );
                      return (
                        <div
                          key={column.proposalVersionId}
                          className="flex flex-1 flex-col gap-0.5 text-xs font-normal leading-5 tabular-nums"
                        >
                          {!canViewPrice ? (
                            <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5">
                              <button
                                type="button"
                                className="group inline-flex items-baseline gap-1 whitespace-nowrap text-left text-white hover:underline"
                                aria-label={'查看' + v.name + '技术明细 ' + column.proposalCode}
                                onClick={() => onSource(column)}
                              >
                                {v.columns.length > 1 && (
                                  <span className="font-mono text-zinc-300">{formatProposalVersion(column, true)}</span>
                                )}
                                <span className="text-slate-300">
                                  {scopedSum
                                    ? `${scopeLabel}覆盖 ${scopedSum.coveredCount}/${scopedSum.totalCount}`
                                    : `已报 ${v.items.size} 项`}
                                </span>
                                <ChevronRight size={12} className="no-print self-center text-slate-400 group-hover:text-white" />
                              </button>
                              {statusLine}
                            </div>
                          ) : scopedSum ? (
                            <>
                              <div
                                title={scopedTooltip}
                                data-scoped-total={scopedSum.amountMinor ?? ''}
                                className="rounded bg-white/12 px-1.5 py-0.5"
                              >
                                <div className="flex items-baseline justify-between gap-1.5">
                                  <span
                                    className={
                                      scopedSum.hold || scopedSum.coveredCount === 0
                                        ? 'shrink-0 text-zinc-400'
                                        : scopedFull
                                          ? 'shrink-0 font-medium text-emerald-300'
                                          : 'shrink-0 font-medium text-amber-200'
                                    }
                                  >
                                    {v.columns.length > 1 ? `${column.proposalCode} ` : ''}
                                    {scopeLabel} {scopedSum.coveredCount}/{scopedSum.totalCount}
                                  </span>
                                  <span className="inline-flex items-baseline gap-1 whitespace-nowrap">
                                    {scopedSum.hold ? (
                                      <button
                                        type="button"
                                        title={`原表待核 · 点击弹窗查看当前版本：${hold}`}
                                        onClick={() =>
                                          openColumnFocus(
                                            column,
                                            pickPopupFocusForRisk(colTasks, { headerKind: 'integrity' }),
                                          )
                                        }
                                        className="font-medium text-red-300 hover:text-red-200 hover:underline"
                                      >
                                        原表待核
                                      </button>
                                    ) : scopedSum.coveredCount === 0 ? (
                                      <span className="text-zinc-400">未报</span>
                                    ) : scopedSum.amountMinor == null ? (
                                      <span className="text-amber-200">待核价</span>
                                    ) : (
                                      <strong className="text-[13px] font-bold text-white">
                                        {money(scopedSum.amountMinor, column)}
                                      </strong>
                                    )}
                                    {scopedCaveat ? (
                                      <span className="rounded bg-amber-400/25 px-1 py-0 text-xs font-medium text-amber-100">
                                        {scopedCaveat}
                                      </span>
                                    ) : null}
                                  </span>
                                </div>
                                {!scopedSum.hold &&
                                  scopedSum.addonAmountMinor != null &&
                                  scopedSum.hostAmountMinor != null && (
                                    <div className="flex flex-wrap items-baseline gap-x-1.5 text-xs text-amber-200">
                                      <span className="whitespace-nowrap">
                                        主项 {money(scopedSum.hostAmountMinor, column)}
                                      </span>
                                      <span className="whitespace-nowrap">
                                        + {scopedSum.addonLabel || '另计'} {money(scopedSum.addonAmountMinor, column)}
                                      </span>
                                    </div>
                                  )}
                              </div>
                              <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5">
                                <button
                                  type="button"
                                  className="group inline-flex items-baseline gap-1 whitespace-nowrap text-left text-zinc-200 hover:text-white hover:underline"
                                  aria-label={'查看' + v.name + '整单 ' + column.proposalCode}
                                  title={[wholeTooltip, versionSourceHint(column)].filter(Boolean).join('\n')}
                                  onClick={() => onSource(column)}
                                >
                                  {v.columns.length > 1 && (
                                    <span className="font-mono text-zinc-300">{formatProposalVersion(column, true)}</span>
                                  )}
                                  <span className="text-zinc-300">整单</span>
                                  <b className="font-semibold text-zinc-100">
                                    {quote.amount != null ? money(quote.amount, column) : '未列总价'}
                                  </b>
                                  <ChevronRight size={12} className="no-print self-center text-zinc-400 group-hover:text-white" />
                                </button>
                                {statusLine}
                              </div>
                            </>
                          ) : (
                            /* 第 2 行：整单金额 + 资料/澄清状态紧凑同排，避免百万/千万报价在 4 列适屏下折至第 3 行 */
                            <div className="flex flex-wrap items-center justify-between gap-x-1.5 gap-y-0.5">
                              <button
                                type="button"
                                className="group inline-flex items-baseline gap-0.5 whitespace-nowrap text-left text-white hover:underline"
                                aria-label={'查看' + v.name + '整单 ' + column.proposalCode}
                                title={[wholeTooltip, versionSourceHint(column)].filter(Boolean).join('\n')}
                                onClick={() => onSource(column)}
                              >
                                {v.columns.length > 1 && (
                                  <span className="font-mono text-zinc-300">{formatProposalVersion(column, true)}</span>
                                )}
                                <b className="cmp-header-price text-[14px] font-bold tracking-tight text-white">
                                  {quote.amount != null ? money(quote.amount, column) : '未列总价'}
                                </b>
                                <ChevronRight size={12} className="no-print self-center text-slate-400 group-hover:text-white" />
                              </button>
                              <div className="flex flex-wrap items-center gap-1">
                                {statusLine}
                                {quoteAddons.hasAddons && quoteAddons.addonMinor && (
                                  <span
                                    title={[wholeTooltip, versionSourceHint(column)].filter(Boolean).join('\n')}
                                    className="shrink-0 whitespace-nowrap text-xs text-amber-200"
                                  >
                                    含{quoteAddons.addonLabel} {money(quoteAddons.addonMinor, column)}
                                  </span>
                                )}
                              </div>
                            </div>
                          )}
                          {hold && (
                            <div
                              role="alert"
                              className="rounded border border-red-200 bg-red-50 px-1.5 py-0.5 text-xs font-medium text-red-800 whitespace-normal"
                            >
                              不可比·不可锁：{hold}
                            </div>
                          )}
                        </div>
                      );
                    })}
                    </div>
                  </th>
                </ColumnPair>
              );
            })}
          </tr>
        </thead>
        <tbody>
          {afterOffers === 0 && extraSection}
          {(() => {
            // 统计每个所属机组在全池与当前可见行中的分布（机组默认收起比整组含配总价，点开看分项明细）
            const groupDtoByAssembly = new Map<string, ProjectItemDto>();
            for (const it of items) {
              const ag = (it.assemblyGroup ?? '').trim();
              if (ag && it.itemKind === 'group' && !groupDtoByAssembly.has(ag)) {
                groupDtoByAssembly.set(ag, it);
              }
            }
            const totalInAssembly = new Map<string, Row[]>();
            for (const pr of poolRows) {
              if (pr.inactive) continue;
              const ag = (pr.assemblyGroup ?? '').trim();
              if (ag) {
                const list = totalInAssembly.get(ag) ?? [];
                list.push(pr);
                totalInAssembly.set(ag, list);
              }
            }
            const visibleByAssembly = new Map<string, Row[]>();
            for (const vr of visibleRows) {
              if (vr.inactive) continue;
              const ag = (vr.assemblyGroup ?? '').trim();
              if (ag) {
                const list = visibleByAssembly.get(ag) ?? [];
                list.push(vr);
                visibleByAssembly.set(ag, list);
              }
            }
            // 为独立主项（非机组且带专属子项，如 410 / C4）预建立子项映射，便于在主项行直接呈现「成套含配总价」与成套最低
            const childrenByParentRowId = new Map<string, Row[]>();
            for (const pr of poolRows) {
              if (pr.inactive) continue;
              if (pr.parentId && !pr.assemblyGroup) {
                const list = childrenByParentRowId.get(pr.parentId) ?? [];
                list.push(pr);
                childrenByParentRowId.set(pr.parentId, list);
              }
            }
            // 同币种完整覆盖最低总价判定器（缺项、原表待核、单家独报、多币种混排均不误贴「最低」）
            const computeCompleteSetLowest = (targetSet: Row[], isPartialScope: boolean) => {
              const sumByVer = new Map<string, ScopedQuoteSummary | null>();
              const candidates: Array<{
                verId: string;
                supplierId: string;
                amount: bigint;
                currency: string;
              }> = [];
              for (const v of vendors) {
                for (const col of v.columns) {
                  const s = summarizeComparisonColumn(
                    col,
                    targetSet,
                    poolRows,
                    reviews.data?.[col.proposalVersionId]?.origins,
                  );
                  sumByVer.set(col.proposalVersionId, s);
                  if (
                    !isPartialScope &&
                    s &&
                    !s.hold &&
                    s.coveredCount === s.totalCount &&
                    s.quantityShortCount === 0 &&
                    s.totalCount > 0 &&
                    s.amountMinor != null
                  ) {
                    try {
                      const amt = BigInt(s.amountMinor);
                      if (amt > 0n) {
                        candidates.push({
                          verId: col.proposalVersionId,
                          supplierId: col.supplierId?.trim() ?? '',
                          amount: amt,
                          currency: col.currency,
                        });
                      }
                    } catch {
                      // ignore non-integer
                    }
                  }
                }
              }
              const currencies = new Set(candidates.map((c) => c.currency));
              const hasMissingSupplierId = candidates.some((c) => !c.supplierId);
              const distinctSuppliers = new Set(candidates.map((c) => c.supplierId));
              const lowestIds = new Set<string>();
              if (!hasMissingSupplierId && distinctSuppliers.size >= 2 && currencies.size === 1) {
                let minAmt = candidates[0].amount;
                for (const c of candidates) {
                  if (c.amount < minAmt) minAmt = c.amount;
                }
                for (const c of candidates) {
                  if (c.amount === minAmt) lowestIds.add(c.verId);
                }
              }
              return { sumByVer, lowestIds };
            };
            const renderedAssemblyHeaders = new Set<string>();
            return visibleRows.map((row, i) => {
            const id = row.projectItemId,
              rev = itemIndex.get(id),
              n = count.get(id) ?? 0;
            const sub = !!row.parentId && demands.has(row.parentId);
            const sharedAcc = !sub && row.itemRole === 'accessory';
            const lowest = lowByItem.get(id) ?? [];
            const agName = (row.assemblyGroup ?? '').trim();
            const showAgHeader = Boolean(agName) && !renderedAssemblyHeaders.has(agName);
            if (showAgHeader) renderedAssemblyHeaders.add(agName);
            const agAllPoolRows = agName ? totalInAssembly.get(agName) ?? [] : [];
            const agVisibleRows = agName ? visibleByAssembly.get(agName) ?? [] : [];
            // 若该机组全池未被筛选裁切，整组比价目标按全池成员算（即使主项下子项被折叠，也 100% 计入整组总价！）
            const agTargetRows =
              agName && !searchActive && visible === rows ? agAllPoolRows : agVisibleRows;
            const agTotalCount = agAllPoolRows.length || agTargetRows.length;
            const isAgPartial = agTargetRows.length < agTotalCount;
            const isAgExpanded = agName
              ? (expandedAssemblies[agName] ?? searchActive)
              : true;
            const agEval = showAgHeader ? computeCompleteSetLowest(agTargetRows, isAgPartial) : null;
            const groupItemDto = showAgHeader ? groupDtoByAssembly.get(agName) : undefined;
            const agMainCnt = showAgHeader
              ? agTargetRows.filter((r) => (r.itemRole ?? (r.parentId ? 'accessory' : 'main')) === 'main').length
              : 0;
            const agAccCnt = showAgHeader ? agTargetRows.length - agMainCnt : 0;

            // 独立单机 + 专属子项（如 410 / C4）：按整套（主项 + 全部子项）算成套总价与成套最低
            const standaloneChildren = !agName ? (childrenByParentRowId.get(id) ?? []) : [];
            const isStandaloneSetParent = !agName && !sub && standaloneChildren.length > 0;
            const standaloneSetEval = isStandaloneSetParent
              ? computeCompleteSetLowest([row, ...standaloneChildren], false)
              : null;
            // 机组内部明细、独立主项下的子项、以及已按成套总价评最低的独立主项行，均不显示容易误导的裸机单行「最低」绿标
            const suppressRowRankBadge = Boolean(agName) || sub || isStandaloneSetParent;
            return (
              <ColumnPair key={id}>
                {showAgHeader && agEval && (
                  <tr
                    className="m-print-block bg-white border-y border-slate-200"
                    data-assembly-group-row={agName}
                  >
                    <td className="m-sticky-col sticky left-0 z-10 bg-white border-r border-zinc-200 px-2.5 py-2.5 align-middle shadow-[2px_0_6px_-3px_rgba(0,0,0,0.08)]">
                      <div className="space-y-1">
                        <button
                          type="button"
                          aria-expanded={isAgExpanded}
                          onClick={() =>
                            setExpandedAssemblies((prev) => ({
                              ...prev,
                              [agName]: !(prev[agName] ?? searchActive),
                            }))
                          }
                          className="flex w-full items-start gap-1.5 text-left hover:text-slate-950"
                        >
                          {isAgExpanded ? (
                            <ChevronDown size={15} className="mt-0.5 shrink-0 text-slate-600" />
                          ) : (
                            <ChevronRight size={15} className="mt-0.5 shrink-0 text-slate-600" />
                          )}
                          <span className="min-w-0 flex-1 space-y-0.5">
                            <span className="flex items-center gap-1.5">
                              {groupItemDto?.itemCode && (
                                <span className="font-mono text-xs font-bold text-slate-700">
                                  {groupItemDto.itemCode}
                                </span>
                              )}
                              <span className="shrink-0 rounded border border-slate-300 bg-slate-100 px-1.5 py-0 text-xs font-semibold text-slate-800">
                                机组
                              </span>
                            </span>
                            <span className="block text-[13px] font-bold text-slate-950 leading-snug break-words">
                              {agName}
                            </span>
                          </span>
                        </button>
                        <div className="pl-5 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-slate-500">
                          <span className="min-w-0 whitespace-normal leading-snug tabular-nums">
                            {isAgPartial
                              ? `已筛 ${agTargetRows.length}/${agTotalCount} 项`
                              : `${agMainCnt} 主项${agAccCnt > 0 ? ` · ${agAccCnt} 配套` : ''} · ${isAgExpanded ? '收起明细' : '展开看分项'}`}
                          </span>
                          {onToggleItems && agTargetRows.length > 0 && (() => {
                            const agIds = agTargetRows.map((x) => x.projectItemId);
                            const allAgPicked = agIds.every((xid) => pickedSet.has(xid));
                            return (
                              <button
                                type="button"
                                onClick={() => onToggleItems(agIds)}
                                className={`no-print rounded px-1.5 py-0 text-xs transition-colors ${
                                  allAgPicked
                                    ? 'bg-blue-100 font-medium text-blue-800 hover:bg-blue-200'
                                    : 'border border-slate-200 bg-slate-50 text-slate-600 hover:bg-slate-100 hover:text-slate-900'
                                }`}
                              >
                                {allAgPicked ? '已选整组' : '选整组'}
                              </button>
                            );
                          })()}
                        </div>
                      </div>
                    </td>
                    {vendors.map((v) => (
                      <ColumnPair key={`ag-col-${agName}-${v.id}`}>
                        {gap}
                        <td className="px-2.5 py-2.5 align-middle text-xs tabular-nums bg-white">
                          <div className="space-y-1.5">
                            {v.columns.map((column) => {
                              const agSum = agEval.sumByVer.get(column.proposalVersionId);
                              if (!agSum || agSum.coveredCount === 0) {
                                return (
                                  <div key={column.proposalVersionId} className="text-zinc-400">
                                    {v.columns.length > 1 ? `${column.proposalCode} ` : ''}—
                                  </div>
                                );
                              }
                              const fullCovered =
                                agSum.coveredCount === agSum.totalCount &&
                                agSum.quantityShortCount === 0 &&
                                !isAgPartial;
                              const isAgLowest = agEval.lowestIds.has(column.proposalVersionId);
                              const agCodeSet = new Set(agTargetRows.map((x) => x.itemCode));
                              const colOrigins = reviews.data?.[column.proposalVersionId]?.origins;
                              let standaloneAccMinor = 0n;
                              for (const ln of column.lines) {
                                if (ln.itemLinks.length > 0 || ln.responseType !== 'offered') continue;
                                if (ln.pricingRole === 'included_in_line' || ln.pricingRole === 'free_of_charge' || ln.pricingRole === 'info_breakdown') continue;
                                if (ln.pricingRole === 'separate_fee' && ln.feeBindingMode === 'optional') continue;
                                const om = originHierarchyMeta(colOrigins?.[ln.id], ln);
                                const accParent = (ln.accessoryParentCode ?? colOrigins?.[ln.id]?.accessoryParentCode ?? '').trim();
                                if (om.partKind === 'accessory' && !om.parentLineNo && accParent && agCodeSet.has(accParent) && ln.supplierLineTotalMinor) {
                                  try {
                                    standaloneAccMinor += BigInt(ln.supplierLineTotalMinor);
                                  } catch {
                                    // ignore non-integer
                                  }
                                }
                              }
                              const agTitleParts = [
                                `${agName}（${isAgPartial ? `已筛 ${agTargetRows.length}/${agTotalCount} 项` : '整组含配套'}）· 已覆 ${agSum.coveredCount}/${agSum.totalCount} 项`,
                                agSum.hasCrossItemBundle
                                  ? '含同时覆盖组外设备的合报价（不可拆价，已按原合报计入一次）'
                                  : '',
                                standaloneAccMinor > 0n
                                  ? `另有厂家单独增列配套 ${money(standaloneAccMinor.toString(), column)} 未计入主项合计，展开明细可见`
                                  : '',
                              ].filter(Boolean);
                              return (
                                <div
                                  key={column.proposalVersionId}
                                  className="space-y-0.5"
                                  title={agTitleParts.join(' · ')}
                                >
                                  <div className="flex flex-wrap items-baseline gap-1.5">
                                    {v.columns.length > 1 && (
                                      <span className="font-mono text-slate-500">{column.proposalCode}</span>
                                    )}
                                    {canViewPrice ? (
                                      agSum.hold ? (
                                        <span className="font-medium text-red-700">原表待核</span>
                                      ) : agSum.amountMinor != null ? (
                                        <span className="text-[13px] font-bold text-slate-950">
                                          {money(agSum.amountMinor, column)}
                                        </span>
                                      ) : (
                                        <span className="font-medium text-amber-800">待核价</span>
                                      )
                                    ) : (
                                      <span className="text-[13px] font-semibold text-slate-800">
                                        {fullCovered ? '整组齐套' : `覆盖 ${agSum.coveredCount}/${agSum.totalCount}`}
                                      </span>
                                    )}
                                    {canViewPrice && isAgLowest && (
                                      <span className="inline-block rounded border border-emerald-200 bg-emerald-50 px-1.5 py-0 text-xs font-medium text-emerald-800">
                                        {agEval.lowestIds.size > 1 ? '并列最低' : '整组最低'}
                                      </span>
                                    )}
                                  </div>
                                  <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs">
                                    <span
                                      className={
                                        fullCovered
                                          ? 'text-slate-500'
                                          : 'font-medium text-amber-700'
                                      }
                                    >
                                      {fullCovered
                                        ? `整组齐套 (${agSum.coveredCount}/${agSum.totalCount})`
                                        : agSum.coveredCount === agSum.totalCount && agSum.quantityShortCount > 0
                                          ? `数量不符 ${agSum.quantityShortCount} 项 (${agSum.coveredCount}/${agSum.totalCount})`
                                          : isAgPartial
                                            ? `已筛 ${agSum.coveredCount}/${agSum.totalCount}`
                                            : `缺 ${agSum.totalCount - agSum.coveredCount} 项 (${agSum.coveredCount}/${agSum.totalCount})`}
                                    </span>
                                    {canViewPrice && agSum.hasCrossItemBundle && (
                                      <span className="rounded border border-amber-200 bg-amber-50 px-1 py-0 text-xs text-amber-800">
                                        含跨组合报
                                      </span>
                                    )}
                                    {canViewPrice && standaloneAccMinor > 0n && (
                                      <span className="text-slate-500">
                                        另列配套 +{money(standaloneAccMinor.toString(), column)}
                                      </span>
                                    )}
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        </td>
                      </ColumnPair>
                    ))}
                  </tr>
                )}
                {isAgExpanded && (
                <tr className="m-print-block" data-anchor-row={id}>
                  <td
                    className={
                      'm-sticky-col sticky left-0 z-10 align-top border-b border-zinc-200/90 border-r border-zinc-200 shadow-[2px_0_6px_-3px_rgba(0,0,0,0.08)] ' +
                      (agName
                        ? sub
                          ? 'bg-slate-100/80 pl-8 pr-2 py-1.5'
                          : 'bg-slate-50 pl-5 pr-2 py-2'
                        : sub
                          ? 'bg-slate-50 pl-5 pr-2 py-1.5'
                          : 'bg-white px-2.5 py-2.5')
                    }
                  >
                    <div className="relative">
                      <button
                        type="button"
                        aria-pressed={picked.includes(id)}
                        aria-label={'选择设备 ' + row.itemCode + ' ' + row.name}
                        onClick={() => onToggleItem(id)}
                        className="w-full text-left space-y-0.5 min-h-11 rounded px-1 py-0.5 -mx-1 transition-colors hover:bg-slate-50 aria-pressed:bg-blue-50/90 aria-pressed:ring-1 aria-pressed:ring-inset aria-pressed:ring-blue-300"
                      >
                        <span className="flex flex-wrap items-center justify-between gap-x-1.5 gap-y-0.5 font-mono text-xs text-zinc-500 leading-tight">
                          <span className="break-words">
                            {sub && '└ '}
                            {sharedAcc && '· '}
                            {row.itemCode}
                          </span>
                          {picked.includes(id) ? (
                            <span className="no-print shrink-0 rounded bg-blue-100 px-1 py-0 font-sans text-xs font-medium text-blue-800">
                              已选
                            </span>
                          ) : sharedAcc ? (
                            <span className="shrink-0 rounded bg-zinc-200/80 px-1 py-0 font-sans text-xs text-zinc-600">
                              共用配套
                            </span>
                          ) : null}
                        </span>
                        <span
                          className="block text-xs font-semibold text-slate-900 leading-snug break-words"
                        >
                          {row.name}
                          {row.modelSpec ? (
                            <span className="mt-0.5 block font-normal text-slate-500">
                              {row.modelSpec}
                            </span>
                          ) : null}
                        </span>
                        <span className="min-h-6 pr-10 text-xs text-zinc-500 flex items-center gap-1.5 flex-wrap tabular-nums">
                          {quantity(row)}{' '}
                          <span className={`min-w-0 whitespace-normal ${n === 0 ? 'text-red-700' : n === 1 ? 'text-amber-700' : ''}`}>
                            {(projectCount.get(id) ?? 0) > n
                              ? <span className="inline-flex flex-wrap gap-x-1">
                                  <span>所选 {n} 家</span><span>项目 {projectCount.get(id)} 家</span>
                                </span>
                              : n === 0
                                ? '无人报'
                                : n === 1
                                  ? '仅 1 家'
                                  : n + ' 家报'}
                          </span>
                        </span>
                      </button>
                      <div className="absolute bottom-0 right-0">
                        <EquipmentDetailsDialog projectId={projectId} row={row} current={rev} />
                      </div>
                    </div>
                    {parentIds.has(id) && (
                      <button
                        type="button"
                        onClick={() =>
                          setCollapsed((prev) =>
                            prev.includes(id) ? prev.filter((it) => it !== id) : [...prev, id],
                          )
                        }
                        className="mt-1 inline-flex items-center text-xs text-zinc-500"
                      >
                        {collapsed.includes(id) ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
                        配套{childCountByParentId.get(id) ? ` (${childCountByParentId.get(id)})` : ''}
                      </button>
                    )}
                  </td>
                  {vendors.map((v, j) => {
                    // A vendor can price a service on an item supplied by another vendor.
                    // Show the service without counting it as an equipment offer.
                    const supplied = v.items.get(id) ?? [];
                    const offers = v.columns.filter(
                      (c) =>
                        supplied.includes(c) ||
                        row.cellsByVersionId[c.proposalVersionId]?.lines?.some(line => isCharge(line) || isReference(c, line)),
                    );
                    return (
                      <ColumnPair key={v.id}>
                        {gap}
                        <td
                          data-pos={i + '-' + j}
                          data-cell-key={`${id}::${v.id}`}
                          className="cmp-quote-cell align-top border-b border-zinc-200/90 hover:bg-zinc-50"
                        >
                          {!offers.length ? (
                            <div className="py-2 text-center text-zinc-300">—</div>
                          ) : (
                            offers.map((c) => {
                              const cell = row.cellsByVersionId[c.proposalVersionId];
                              const isLowest = lowest.includes(c.proposalVersionId);
                              const setSum = standaloneSetEval?.sumByVer.get(c.proposalVersionId) ?? null;
                              const isSetLowest = Boolean(standaloneSetEval?.lowestIds.has(c.proposalVersionId));
                              const isSetFull = Boolean(setSum && setSum.coveredCount === setSum.totalCount);
                              return (
                                <div key={c.proposalVersionId} className="space-y-2">
                                  {offers.length > 1 && (
                                    <div className="text-xs text-zinc-600">
                                      {c.proposalTitle} · {formatRoundVersion(c.roundNo??1,c)}
                                    </div>
                                  )}
                                  {canViewPrice && isStandaloneSetParent && setSum && setSum.coveredCount > 0 && (
                                    <div className="flex flex-wrap items-baseline justify-between gap-1 rounded border border-slate-200 bg-slate-50 px-2 py-1 text-xs tabular-nums">
                                      <span className="text-slate-600">
                                        成套含配
                                        <span className={isSetFull ? 'ml-1 text-slate-500' : 'ml-1 font-medium text-amber-700'}>
                                          ({setSum.coveredCount}/{setSum.totalCount})
                                        </span>
                                      </span>
                                      <span className="inline-flex items-baseline gap-1.5">
                                        {setSum.hold ? (
                                          <span className="font-medium text-red-700">原表待核</span>
                                        ) : setSum.amountMinor != null ? (
                                          <strong className="text-[13px] font-bold text-slate-950">
                                            {money(setSum.amountMinor, c)}
                                          </strong>
                                        ) : (
                                          <span className="text-amber-800">待核价</span>
                                        )}
                                        {isSetLowest && (
                                          <span className="inline-block rounded border border-emerald-200 bg-emerald-50 px-1.5 py-0 text-xs font-medium text-emerald-800">
                                            {standaloneSetEval!.lowestIds.size > 1 ? '并列最低' : '成套最低'}
                                          </span>
                                        )}
                                      </span>
                                    </div>
                                  )}
                                  {cell.lines
                                    ?.filter((line) => supplied.includes(c) || isCharge(line) || isReference(c, line))
                                    .map((line, k) => {
                                      const fullLine = c.lines.find((l) => l.id === line.quoteLineId);
                                      const lineOrigin =
                                        reviews.data?.[c.proposalVersionId]?.origins?.[line.quoteLineId];
                                      const groupCodes = readLineGroupCodes(fullLine, lineOrigin);
                                      const isGroupLine = groupCodes.length > 0;
                                      const isShared = isGroupLine || line.pricingRole === 'bundle_total';
                                      let sharedFirstCode: string | undefined;
                                      if (isShared) {
                                        let verMap = firstSharedStationByVer.get(c.proposalVersionId);
                                        if (!verMap) {
                                          verMap = new Map<string, string>();
                                          firstSharedStationByVer.set(c.proposalVersionId, verMap);
                                        }
                                        const existingFirst = verMap.get(line.quoteLineId);
                                        if (existingFirst) {
                                          sharedFirstCode = existingFirst;
                                        } else {
                                          verMap.set(line.quoteLineId, row.itemCode);
                                        }
                                      }
                                      const titleRaw = [
                                        k > 0 ? '[' + (k + 1) + '] ' : '',
                                        isCharge(line)
                                          ? line.pricingRole === 'discount'
                                            ? '折扣 · '
                                            : '费用 · '
                                          : '',
                                        formatOfferTitle(line.supplierItemName, line.specText),
                                      ]
                                        .join('')
                                        .trimEnd();
                                      const tailMatch = titleRaw.match(
                                        /([A-Za-z0-9][A-Za-z0-9/._×xX-]{0,18}|.{1,2})$/,
                                      );
                                      const titleTail = tailMatch ? tailMatch[0] : titleRaw;
                                      const titleHead = titleRaw.slice(
                                        0,
                                        titleRaw.length - titleTail.length,
                                      );
                                      const label = (
                                        <span
                                          className={
                                            fontScaleClass +
                                            ' font-semibold text-zinc-950 leading-snug break-words min-w-0 flex-1 whitespace-pre-wrap'
                                          }
                                        >
                                          {titleHead}
                                          <span className="whitespace-nowrap">
                                            {titleTail}
                                            <ChevronRight size={13} className="no-print inline align-[-2px] text-zinc-500" />
                                          </span>
                                        </span>
                                      );
                                      const feeDisplayCtx = feeDisplayCtxByVer.get(c.proposalVersionId);
                                      const feeDisplayMode = feeDisplayCtx
                                        ? resolveComparisonFeeLineDisplayMode(line, fullLine, feeDisplayCtx)
                                        : 'normal';
                                      const hostDisplayPricing = resolveComparisonHostDisplayPricing(
                                        line,
                                        c.lines,
                                        { isRepeatShared: Boolean(sharedFirstCode) },
                                      );
                                      const hasHostBreakdown =
                                        !sharedFirstCode &&
                                        !isReference(c, line) &&
                                        !isGroupLine &&
                                        line.pricingRole !== 'bundle_total' &&
                                        hostDisplayPricing.hasRolledMandatoryFees;
                                      const amount = (
                                        <span
                                          className={
                                            sharedFirstCode || feeDisplayMode !== 'normal'
                                              ? 'text-xs font-normal italic text-zinc-500'
                                              : hasHostBreakdown
                                                ? 'text-[13px] font-semibold text-zinc-800 whitespace-nowrap'
                                                : 'cmp-amount font-bold text-zinc-950'
                                          }
                                        >
                                          {sharedFirstCode ? (
                                            (isGroupLine ? '合价见 ' : '含于整套 · 见 ') + shortItemCode(sharedFirstCode)
                                          ) : feeDisplayMode !== 'normal' ? (
                                            feeDisplayMode === 'rolled_up_in_scope'
                                              ? '已并入主机组价'
                                              : '随他项主机组价'
                                          ) : isReference(c, line) ? (
                                            '原表填 0 · 供货待核'
                                          ) : hasHostBreakdown ? (
                                            <>
                                              <span className="mr-1 text-xs font-normal text-slate-500">主项</span>
                                              <span>{money(line.lineTotalMinor!, c)}</span>
                                            </>
                                          ) : (
                                            linePrice(line, c, isGroupLine)
                                          )}
                                        </span>
                                      );
                                      const qty = (
                                        <span className="text-xs text-slate-500 tabular-nums">
                                          {isGroupLine ? '共 ' : ''}
                                          {quantity(line)}
                                          {canViewPrice && feeDisplayMode === 'normal' && !hostDisplayPricing.hasRolledMandatoryFees && line.unitPriceDecimal != null
                                            ? ' × ' + formatUnitPriceDisplay(line.unitPriceDecimal)
                                            : ''}
                                        </span>
                                      );
                                      const rank = canViewPrice && k === 0 ? rankingNote(cell.priceExclusionReason ?? cell.exclusionReason, line.deviationLevel) : null;
                                      const baseCellRiskFlags =
                                        k === 0
                                          ? getVisibleCellRiskFlags(cell, line.deviationLevel).filter(
                                              (f) =>
                                                f.code !== 'WHOLE_OFFER_BLOCKING' &&
                                                f.code !== 'WHOLE_OFFER_PENDING' &&
                                                f.code !== 'INCOMPLETE_DOCS' &&
                                                f.code !== 'MISSING_TECH_AGREEMENT',
                                            )
                                          : [];
                                      const cellRiskFlags =
                                        k === 0 &&
                                        line.deviationLevel === 'major_deviation' &&
                                        !rank?.sameLevel &&
                                        !baseCellRiskFlags.some((f) => f.code === 'LINE_MAJOR_DEVIATION')
                                          ? [
                                              ...baseCellRiskFlags,
                                              {
                                                code: 'LINE_MAJOR_DEVIATION' as const,
                                                severity: 'red' as const,
                                                label: '重大偏差',
                                              },
                                            ]
                                          : baseCellRiskFlags;
                                      return (
                                        <div
                                          key={line.quoteLineId}
                                          className={k ? 'pt-2 border-t border-dashed border-zinc-200' : ''}
                                        >
                                          <div className="ce-offer">
                                            <button type="button" className="ce-open" title={canViewPrice ? '查看报价单对应行' : '查看技术明细对应行'}
                                              aria-label={'查看' + v.name + '明细对应行 · ' + line.supplierItemName}
                                              onClick={() => onSource(c, null, null, line.quoteLineId, rank?.text)}>
                                              {label}
                                            </button>
                                            {canViewPrice && (
                                              <div className="ce-price tabular-nums">
                                                {amount}
                                              </div>
                                            )}
                                            <div className="ce-qty">
                                              {qty}
                                              <PriceSource doc={documents.find(doc => doc.id === line.sourceDocumentId)}
                                                reference={line.sourcePageRef} />
                                            </div>
                                          </div>
                                          {isGroupLine && (
                                            <div className="text-xs text-zinc-600">
                                              合报 {groupCodes.map(shortItemCode).join('、')}（只计一次）
                                            </div>
                                          )}
                                          {(() => {
                                            const colOrigins = reviews.data?.[c.proposalVersionId]?.origins;
                                            const originMeta = originHierarchyMeta(lineOrigin, fullLine);
                                            const pricing =
                                              !sharedFirstCode && fullLine
                                                ? summarizeLinePricing(
                                                    fullLine,
                                                    c.lines,
                                                    colOrigins,
                                                    hostDisplayPricing.totalMinor ?? line.groupTotalMinor ?? undefined,
                                                    row.itemCode,
                                                  )
                                                : null;
                                            // 必配费明细与合计严格消费唯一的 hostDisplayPricing 原子结果，绝不混用两套来源导致「64,000 + 6,000 = 64,000」算术矛盾
                                            const mergedMandatoryItems =
                                              !sharedFirstCode && hostDisplayPricing.hasRolledMandatoryFees
                                                ? hostDisplayPricing.rolledFeeLines.map((fee) => {
                                                    const feeMeta = originHierarchyMeta(colOrigins?.[fee.id], fee);
                                                    return {
                                                      line: fee,
                                                      amountMinor: fee.supplierLineTotalMinor ?? null,
                                                      partKind: feeMeta.partKind,
                                                      costMode: feeMeta.costMode,
                                                      includedInGroupTotal: true,
                                                    };
                                                  })
                                                : [];
                                            const effectiveAddonMinor =
                                              !sharedFirstCode && hostDisplayPricing.hasRolledMandatoryFees
                                                ? hostDisplayPricing.addonMinor
                                                : null;
                                            const effectiveTotalMinor =
                                              !sharedFirstCode && hostDisplayPricing.hasRolledMandatoryFees
                                                ? hostDisplayPricing.totalMinor
                                                : null;
                                            const hasSplitFee = mergedMandatoryItems.some((it) => it.partKind === 'split');
                                            const hasAccessoryFee = mergedMandatoryItems.some((it) => it.partKind === 'accessory');
                                            const effectiveAddonLabel =
                                              hasSplitFee && hasAccessoryFee
                                                ? '分解/配套'
                                                : hasAccessoryFee
                                                  ? '配套'
                                                  : hasSplitFee
                                                    ? '分解'
                                                    : '必配';
                                            const mandatoryIds = new Set(
                                              mergedMandatoryItems.map((it) => it.line.id),
                                            );
                                            const optionalIds = new Set(
                                              (pricing?.optionalItems ?? []).map((it) => it.line.id),
                                            );
                                            const remainingSubLines = sharedFirstCode
                                              ? []
                                              : childLinesOf(c, line.quoteLineId).filter(
                                                  ({ line: subLn }) =>
                                                    !mandatoryIds.has(subLn.id) && !optionalIds.has(subLn.id),
                                                );
                                            const renderAddonRow = (
                                              item: NonNullable<typeof pricing>['mandatoryItems'][number],
                                            ) => {
                                              const shortKind =
                                                item.partKind === 'accessory'
                                                  ? '配套'
                                                  : item.partKind === 'split'
                                                    ? '分解'
                                                    : '必配';
                                              return (
                                                <button
                                                  key={item.line.id}
                                                  type="button"
                                                  title={`查看原报价行：${item.line.supplierItemName}`}
                                                  onClick={() => onSource(c, null, null, item.line.id)}
                                                  className="group flex w-full items-baseline justify-between gap-2 py-0.5 text-left transition-colors"
                                                >
                                                  <span className="min-w-0 flex-1 break-words text-slate-600 group-hover:text-zinc-950 group-hover:underline underline-offset-2">
                                                    <span className="mr-1 text-slate-400">+</span>
                                                    <span>{item.line.supplierItemName}</span>
                                                    {item.partKind === 'accessory' ? (
                                                      <span className="ml-1.5 inline-block whitespace-nowrap rounded bg-amber-50 px-1 py-0 text-xs font-medium text-amber-800">
                                                        配套
                                                      </span>
                                                    ) : (
                                                      <span className="ml-1 inline-block whitespace-nowrap text-xs text-slate-400">
                                                        · {shortKind}
                                                      </span>
                                                    )}
                                                  </span>
                                                  {canViewPrice && (
                                                    <span className="shrink-0 font-mono text-slate-600 group-hover:text-zinc-950 tabular-nums">
                                                      {item.amountMinor != null ? money(item.amountMinor, c) : '待核'}
                                                    </span>
                                                  )}
                                                </button>
                                              );
                                            };
                                            return (
                                              <>
                                                {canViewPrice && effectiveAddonMinor && effectiveTotalMinor && (
                                                  <div
                                                    className="mt-1.5 text-xs tabular-nums"
                                                    data-pricing-breakdown="mandatory"
                                                  >
                                                    {mergedMandatoryItems.length > 0 &&
                                                      (mergedMandatoryItems.length <= 3 ? (
                                                        <div className="space-y-0.5">
                                                          {mergedMandatoryItems.map(renderAddonRow)}
                                                        </div>
                                                      ) : (
                                                        <details>
                                                          <summary className="flex cursor-pointer items-baseline justify-between gap-2 py-0.5 text-slate-600 hover:text-zinc-950">
                                                            <span>
                                                              + {effectiveAddonLabel}（{mergedMandatoryItems.length} 项）
                                                            </span>
                                                            <span className="shrink-0 font-mono text-slate-600 tabular-nums">
                                                              {money(effectiveAddonMinor, c)}
                                                            </span>
                                                          </summary>
                                                          <div className="mt-0.5 space-y-0.5 pl-2">
                                                            {mergedMandatoryItems.map(renderAddonRow)}
                                                          </div>
                                                        </details>
                                                      ))}
                                                    <div className="mt-1 flex items-baseline justify-between gap-2 border-t border-slate-200 pt-1">
                                                      <span className="text-xs font-medium text-slate-500">合计</span>
                                                      <span className="font-mono text-[13px] font-bold text-zinc-950 tabular-nums whitespace-nowrap">
                                                        {money(effectiveTotalMinor, c)}
                                                      </span>
                                                    </div>
                                                  </div>
                                                )}
                                                {pricing && pricing.optionalItems.length > 0 && (
                                                  <div
                                                    className="mt-2 border-t border-dashed border-slate-200 pt-1.5 text-xs tabular-nums"
                                                    data-pricing-breakdown="optional"
                                                  >
                                                    <div className="flex flex-wrap items-baseline justify-between gap-x-2 text-slate-500">
                                                      <span>另列配套（未计入主项）</span>
                                                      {canViewPrice && pricing.optionalMinor && pricing.optionalItems.length > 2 ? (
                                                        <span className="font-mono tabular-nums">
                                                          {money(pricing.optionalMinor, c)}
                                                        </span>
                                                      ) : null}
                                                    </div>
                                                    {pricing.optionalItems.length <= 2 ? (
                                                      <div className="mt-0.5 space-y-0.5">
                                                        {pricing.optionalItems.map(renderAddonRow)}
                                                      </div>
                                                    ) : (
                                                      <details className="mt-0.5">
                                                        <summary className="cursor-pointer text-slate-600 hover:text-zinc-950">
                                                          展开 {pricing.optionalItems.length} 项明细
                                                        </summary>
                                                        <div className="mt-0.5 space-y-0.5">
                                                          {pricing.optionalItems.map(renderAddonRow)}
                                                        </div>
                                                      </details>
                                                    )}
                                                  </div>
                                                )}
                                                {rank && (
                                                  <button
                                                    type="button"
                                                    title="点击弹窗定位到报价单对应偏差与核实依据"
                                                    className={'mt-1 block text-left text-xs font-medium hover:underline underline-offset-2 ' + (line.deviationLevel === 'major_deviation' ? 'text-red-700' : 'text-amber-800')}
                                                    onClick={() =>
                                                      openColumnFocus(
                                                        c,
                                                        pickPopupFocusForRisk(
                                                          tasksByVersionId.get(c.proposalVersionId),
                                                          {
                                                            lineId: line.quoteLineId,
                                                            flagCode:
                                                              line.deviationLevel === 'major_deviation'
                                                                ? 'LINE_MAJOR_DEVIATION'
                                                                : line.deviationLevel === 'pending_clarify'
                                                                  ? 'LINE_PENDING_CLARIFY'
                                                                  : undefined,
                                                          },
                                                        ),
                                                        rank.text,
                                                      )
                                                    }
                                                  >
                                                    {rank.text}
                                                  </button>
                                                )}
                                                {(k === 0 && ((canViewPrice && !suppressRowRankBadge && (isLowest || (cell.rank && cell.rank > 1))) || cellRiskFlags.length > 0)) && (
                                                  <div className="mt-1 flex flex-wrap items-center gap-1">
                                                    {canViewPrice && !suppressRowRankBadge && isLowest ? (
                                                      <span className="inline-block rounded border border-emerald-200 bg-emerald-50 px-1.5 py-0 text-xs font-medium text-emerald-800">
                                                        {lowest.length > 1 ? '并列最低' : '最低'}
                                                      </span>
                                                    ) : canViewPrice && !suppressRowRankBadge && cell.rank && cell.rank > 1 ? (
                                                      <span className="inline-block rounded border border-zinc-200 bg-zinc-50 px-1 py-0 text-xs font-medium text-zinc-600 tabular-nums">
                                                        第{cell.rank}名
                                                      </span>
                                                    ) : null}
                                                    {cellRiskFlags.map((flag) => {
                                                      const displayLabel = flag.label;
                                                      return (
                                                      <button
                                                        type="button"
                                                        key={`${flag.code}:${flag.label}`}
                                                        title={`${displayLabel} · 点击弹窗定位当前版本对应位置`}
                                                        onClick={() =>
                                                          openColumnFocus(
                                                            c,
                                                            pickPopupFocusForRisk(
                                                              tasksByVersionId.get(c.proposalVersionId),
                                                              { lineId: line.quoteLineId, flagCode: flag.code },
                                                            ),
                                                            rank?.text,
                                                          )
                                                        }
                                                        className={riskFlagButtonClass(flag.severity)}
                                                      >
                                                        {displayLabel}
                                                      </button>
                                                      );
                                                    })}
                                                  </div>
                                                )}
                                                {(originMeta.partLabel || originMeta.costLabel) && (
                                                  <div className="flex flex-wrap items-center gap-1">
                                                    {originMeta.partLabel && (
                                                      <span className={partChipClass(originMeta.partKind)}>
                                                        {originMeta.partLabel}
                                                      </span>
                                                    )}
                                                    {originMeta.costLabel && (
                                                      <span className={costChipClass(originMeta.costMode)}>
                                                        {originMeta.costLabel}
                                                      </span>
                                                    )}
                                                  </div>
                                                )}
                                                {remainingSubLines.length > 0 && (
                                                  <details className="text-xs text-zinc-600">
                                                    <summary className="cursor-pointer hover:text-zinc-950">
                                                      含 {remainingSubLines.length} 项构成明细
                                                    </summary>
                                                    <div className="mt-1 space-y-1 border-l border-zinc-200 pl-2">
                                                      {remainingSubLines.map(({ line: subLn, depth }) => {
                                                        const subMeta = originHierarchyMeta(
                                                          colOrigins?.[subLn.id],
                                                          subLn,
                                                        );
                                                        return (
                                                          <div
                                                            key={subLn.id}
                                                            style={{ paddingLeft: `${(depth - 1) * 10}px` }}
                                                            className="flex flex-wrap items-baseline justify-between gap-1"
                                                          >
                                                            <span className="min-w-0">
                                                              <span className="text-zinc-400">└ </span>
                                                              <span className="text-zinc-800">{subLn.supplierItemName}</span>
                                                              {subMeta.partLabel && (
                                                                <span className={`ml-1 ${partChipClass(subMeta.partKind)}`}>
                                                                  {subMeta.partLabel}
                                                                </span>
                                                              )}
                                                              {subMeta.costLabel && (
                                                                <span className={`ml-1 ${costChipClass(subMeta.costMode)}`}>
                                                                  {subMeta.costLabel}
                                                                </span>
                                                              )}
                                                            </span>
                                                            {canViewPrice && (
                                                              <span className="shrink-0 font-mono text-zinc-700 tabular-nums">
                                                                {subMeta.costMode === 'included'
                                                                  ? '已含'
                                                                  : subLn.supplierLineTotalMinor != null
                                                                    ? money(subLn.supplierLineTotalMinor, c)
                                                                    : '—'}
                                                              </span>
                                                            )}
                                                          </div>
                                                        );
                                                      })}
                                                    </div>
                                                  </details>
                                                )}
                                              </>
                                            );
                                          })()}
                                          {reviews.data?.[c.proposalVersionId]?.origins?.[line.quoteLineId]?.kind === 'reviewed' && (
                                            <span className="text-xs text-zinc-500" title={reviews.data?.[c.proposalVersionId]?.origins?.[line.quoteLineId]?.note}>编号经我方核对</span>
                                          )}
                                          {!compactSpecs && reviews.isError ? (
                                            <StructuredQuoteSpecs tech={line.techNote} supply={line.conditionNote}
                                              level={rank?.sameLevel ? 'normal' : line.deviationLevel} note={line.deviationNote}
                                              onJumpPage={(ref) => onSource(c, line.sourceDocumentId, ref)} />
                                          ) : !compactSpecs && reviews.isLoading ? (
                                            <div aria-hidden="true" className="h-24" />
                                          ) : (
                                            <ComparisonExtract
                                              scroller={scrollContainerRef}
                                              key={c.proposalVersionId + ':' + line.quoteLineId}
                                              projectId={projectId}
                                              docs={documents}
                                              targetItemCode={row.itemCode}
                                              sheet={reviews.data?.[c.proposalVersionId]}
                                              versionTasks={tasksByVersionId.get(c.proposalVersionId)}
                                              onOpenFocus={(target) =>
                                                openColumnFocus(c, target, rank?.text)
                                              }
                                              line={line}
                                              levelShown={
                                                Boolean(rank?.sameLevel) ||
                                                cellRiskFlags.some(
                                                  (f) => f.code === 'LINE_MAJOR_DEVIATION',
                                                )
                                              }
                                              compact={compactSpecs}
                                            />
                                          )}
                                        </div>
                                      );
                                    })}
                                </div>
                              );
                            })
                          )}
                        </td>
                      </ColumnPair>
                    );
                  })}
                </tr>
                )}
                {i + 1 === afterOffers && extraSection}
              </ColumnPair>
            );
          });
          })()}
          {canViewPrice && (
          <tr className="bg-zinc-100/90">
            <td className="m-sticky-col sticky left-0 z-10 bg-zinc-100 px-2.5 py-2.5 text-xs font-semibold text-zinc-950 border-t-2 border-zinc-400 border-b border-zinc-300 border-r border-zinc-200 shadow-[2px_0_6px_-3px_rgba(0,0,0,0.08)]">
              <div>{vendors.some(v=>v.columns.some(c=>readIntegrityHold(c)))?'报价汇总':'整单报价'}</div>
            </td>
            {vendors.map((v) => (
              <ColumnPair key={v.id}>
                {gap}
                <td className="px-3 py-2.5 border-t-2 border-zinc-400 border-b border-zinc-300 tabular-nums text-right">
                  {v.columns.map((c) => {
                    const quote = originalQuote(c);
                    const hold = readIntegrityHold(c);
                    return (
                      <div key={c.proposalVersionId}>
                        {hold && (
                          <button
                            type="button"
                            title={`整单待核 · 点击弹窗查看当前版本：${hold}`}
                            onClick={() =>
                              openColumnFocus(
                                c,
                                pickPopupFocusForRisk(tasksByVersionId.get(c.proposalVersionId), {
                                  headerKind: 'integrity',
                                }),
                              )
                            }
                            className="mr-2 rounded border border-red-200 bg-red-50 px-1.5 py-0 text-xs font-medium text-red-700 hover:bg-red-100/80 hover:underline"
                          >
                            整单待核
                          </button>
                        )}
                        <span className="mr-2 text-xs text-zinc-600">
                          {v.columns.length > 1 && c.proposalCode + ' '}
                          {quoteRowLabel(c)}{c.coverTotalMinor == null && ' · ' + quote.label}
                        </span>
                        <strong className="text-sm text-zinc-950">{money(quote.amount, c)}</strong>
                      </div>
                    );
                  })}
                </td>
              </ColumnPair>
            ))}
          </tr>
          )}
        </tbody>
        <tbody>
          {canViewPrice && (
          <>
          <tr className="bg-zinc-100/80">
            <td className="m-sticky-col sticky left-0 z-10 bg-zinc-100 px-2.5 py-2 text-xs font-semibold text-zinc-900 border-t-2 border-zinc-400 border-b border-zinc-200 border-r border-zinc-200 shadow-[2px_0_6px_-3px_rgba(0,0,0,0.08)]">
              商务条款对比
            </td>
            {vendors.flatMap((v: VendorCoverage) => [
              <td key={`bhgap-${v.id}`} className="bg-zinc-50/70 border-0 p-0" />,
              <td
                key={`bhval-${v.id}`}
                className="px-3 py-2 text-xs text-zinc-500 border-t-2 border-zinc-400 border-b border-zinc-200"
              >
                <div className="flex items-center justify-between gap-1 flex-wrap">
                  <span className="font-medium text-zinc-800">{v.name}</span>
                  {(v.columns?.length ?? 0) >= 2 && (
                    <span className="text-xs text-amber-700 bg-amber-50 px-1.5 py-0 rounded border border-amber-200">
                      跨 {v.columns?.length} 份回函
                    </span>
                  )}
                </div>
              </td>,
            ])}
          </tr>
          {anyIntegrityHold && (
            <tr className="m-print-block bg-red-50/50">
              <td className="m-sticky-col sticky left-0 z-10 bg-red-50 px-2.5 shadow-[2px_0_6px_-3px_rgba(0,0,0,0.08)] py-2.5 text-xs font-semibold text-red-800 border-b border-red-200 border-r">
                整单完整性核验
              </td>
              {vendors.map((v) => (
                <ColumnPair key={`hold-${v.id}`}>
                  {gap}
                  <td className="px-3 py-2 align-top text-xs leading-relaxed border-b border-red-200 whitespace-pre-wrap break-words">
                    {v.columns.map((c) => {
                      const hold = readIntegrityHold(c);
                      return (
                        <div key={c.proposalVersionId} className={hold ? 'font-medium text-red-800' : 'text-zinc-600'}>
                          {v.columns.length > 1 && c.proposalCode + ' '}
                          {hold ? `不可比·不可锁：${hold}` : '已通过完整性核验'}
                        </div>
                      );
                    })}
                  </td>
                </ColumnPair>
              ))}
            </tr>
          )}
          {orderedTerms(conditions.filter(({ read }) => vendors.some(v => v.columns.some(c => read(c)))))
            .map(({label, read, group}) => (
              <tr className="m-print-block" key={label} data-terms={group}>
                <td className="m-sticky-col sticky left-0 z-10 bg-zinc-50 px-2.5 shadow-[2px_0_6px_-3px_rgba(0,0,0,0.08)] py-2.5 text-xs font-medium text-zinc-800 border-b border-zinc-200/80 border-r">
                  {label}
                </td>
                {vendors.map((v) => (
                  <ColumnPair key={v.id}>
                    {gap}
                    <td className="px-3 py-2 align-top text-xs leading-relaxed text-zinc-700 border-b border-zinc-200 whitespace-pre-wrap break-words">
                      {v.columns.map((c) => (
                        <div key={c.proposalVersionId}>
                          {v.columns.length > 1 && c.proposalCode + ' '}
                          <OneLine text={read(c) || '—'} />
                        </div>
                      ))}
                    </td>
                  </ColumnPair>
                ))}
              </tr>
            ))}
          </>
          )}
          <tr className="no-print">
            <td className="m-sticky-col sticky left-0 z-10 bg-zinc-50 px-2.5 py-2 text-xs">{canViewPrice ? '报价单' : '明细'}</td>
            {vendors.map((v) => (
              <ColumnPair key={v.id}>
                {gap}
                <td>
                  {v.columns.map((c) => (
                    <button
                      type="button"
                      className="px-3 py-2 text-xs text-zinc-700 underline"
                      key={c.proposalVersionId}
                      onClick={() => onSource(c)}
                    >
                      {formatProposalVersion(c,true)} · {canViewPrice ? '查看报价单' : '查看技术明细'}
                    </button>
                  ))}
                </td>
              </ColumnPair>
            ))}
          </tr>
        </tbody>
      </ComparisonViewport>
    </div>
  );
}
