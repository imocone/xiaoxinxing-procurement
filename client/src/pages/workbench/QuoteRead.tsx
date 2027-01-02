import { withChangeAnchors, type LineDiff, type VersionDiff } from '@shared/version-diff';
import { formatVersionTag } from '@shared/version-format';
import {
  ChangeSummary,
  CompareLineHint,
  ComparePriceDelta,
  FieldMark,
  FileDiffPanel,
  LineDetailDiffPanel,
  QuietLineBadge,
  RemovedLines,
  TermDiffPanel,
  UnmentionedTermsFooter,
  VersionCompareBar,
  type CompareDeviceFilter,
  type CompareTab,
} from './QuoteChanges';
import {
  ListChangeDiffCard,
  ListImpactInlineBadge,
  ListImpactInlineDelta,
} from './QuoteListChanges';
import './quote-price.css';
import React, { useMemo, useState } from 'react';
import {
  costChipClass,
  explainPrice,
  originHierarchyMeta,
  partChipClass,
  readIntegrityHold,
  summarizeLinePricing,
  summarizeQuoteAddons,
} from './quote-origin';
import { PriceSource } from './PriceSource';
import { OneLine } from '../../components/OneLine';
import {
  buildUnifiedCommercialColumns,
  detectWholeOfferIssueLevel,
  docAttachmentStatus,
  formatTaxLabel,
  isRemarksCoveredByCommercialFields,
  listChangeLabel,
  notePresentation,
} from './quote-presentation';
import { ChevronDown, ListFilter, Search } from 'lucide-react';
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@client/src/components/ui/dropdown-menu';
import { Badge } from '@client/src/components/ui/badge';
import { EquipmentSummary } from '../items/EquipmentSections';
import { supplierData } from '@shared/supplier-requirements';
import { formatOfferTitle, originalQuote } from '@shared/quote-coverage';
import {
  formatQtyWithUnit,
  formatUnitPriceDisplay,
  formatYuanClean,
} from '@client/src/utils/format';
import {
  DEVIATION_LEVEL_LABELS,
  FEE_BINDING_MODE_LABELS,
  QUOTE_PRICING_ROLE_LABELS,
  QUOTE_RESPONSE_TYPE_LABELS,
  type DeviationLevel,
  type ProjectItemDto,
  type ProposalVersionDto,
  type QuoteLineDto,
} from '@shared/api.interface';
import {
  shortItemCode,
  taskTitleText,
  isInternalTask,
  isClosedTask,
} from './review-tasks';
import { quoteEquipment, type QuoteGroup } from './equipment-tree';
import {
  computeVisibleTreeGeometry,
  type TreeRowGeometry,
} from '@shared/equipment-tree';
import {
  EquipmentBranch,
  EquipmentTreeRow,
  EquipmentTitle,
  EquipmentDetails,
  useEquipmentTree,
} from '../items/EquipmentTree';
import './equipment-branch.css';
import { EquipmentIssues } from './SupplierTasksPanel';

export function QuoteTab({
  active,
  label,
  count,
  onClick,
}: {
  active: boolean;
  label: string;
  count?: number;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={onClick}
      className={
        'inline-flex shrink-0 items-center gap-1.5 border-b-2 py-2 text-xs transition-colors ' +
        (active
          ? 'border-[var(--m-graphite-dark)] font-semibold text-slate-900'
          : 'border-transparent text-slate-500 hover:text-slate-900')
      }
    >
      <span>{label}</span>
      {count != null && (
        <span className="rounded-full bg-slate-100 px-1.5 text-xs font-normal tabular-nums text-slate-600">{count}</span>
      )}
    </button>
  );
}

export function QuoteRead({
  canViewPrice = true,
  diff,
  previousVersionForDiff,
  previousOriginsForDiff,
  onChangeBaseVersion,
  viewingVersion,
  scopeItems,
  projectItems,
  sources,
  setFilePreview,
  agreement,
  focusLineId,
}: {
  canViewPrice?: boolean;
  diff?: VersionDiff | null;
  previousVersionForDiff?: ProposalVersionDto | null;
  previousOriginsForDiff?: Record<string, import('@shared/review').QuoteOrigin>;
  onChangeBaseVersion?: (baseVersionId: string | null) => void;
  viewingVersion: ProposalVersionDto;
  scopeItems?: import('@shared/api.interface').ScopeItemSnapshotDto[];
  projectItems: ProjectItemDto[];
  sources: import('@shared/api.interface').DocumentDto[];
  setFilePreview: (id: string) => void;
  agreement?: ReturnType<typeof import('./useAgreement').useAgreement>;
  focusLineId?: string;
}) {
  const uid = React.useId();
  const [termsOpen, setTermsOpen] = useState<boolean>(false);
  const [reviewMode, setReviewMode] = useState<'normal' | 'listChanges' | 'quoteChanges'>('normal');
  const [compareTab, setCompareTab] = useState<CompareTab>('devices');
  const [compareDeviceFilter, setCompareDeviceFilter] = useState<CompareDeviceFilter>('all');
  const hasData = (ln: ProposalVersionDto['lines'][number]) =>
    Boolean(
      agreement?.active ||
        agreement?.origins?.[ln.id] ||
        ln.feeBindingMode === 'mandatory' ||
        ln.deviationNote ||
        ln.techNote ||
        ln.conditionNote ||
        ln.sourcePageRef ||
        ln.sourceDocumentId ||
        ln.supplierRequirements ||
        viewingVersion.documentLinks?.some((d) =>
          d.purposes.includes('tech_agreement'),
        ),
    );
  const tree = useEquipmentTree();
  const matches = useEquipmentTree();
  const sortedReadLines = useMemo(
    () => [...viewingVersion.lines].sort((a, b) => a.lineNo - b.lineNo),
    [viewingVersion.lines],
  );
  const previousLinesById = useMemo(
    () => new Map((previousVersionForDiff?.lines ?? []).map((l) => [l.id, l])),
    [previousVersionForDiff],
  );
  const [showMissing, setShowMissing] = useState(false);
  const [find, setFind] = useState('');
  const onlyChanged = Boolean(diff && reviewMode === 'quoteChanges');
  const onlyDevicesCompare = onlyChanged && compareTab === 'devices';
  const changed = useMemo(() => {
    if (!diff) return new Set<string>();
    const matchFilter = (ld?: LineDiff) => {
      if (!ld || ld.status === 'unchanged') return false;
      if (compareDeviceFilter === 'all') return true;
      if (compareDeviceFilter === 'price') return ld.dimensions.price || ld.dimensions.pricingStatus;
      if (compareDeviceFilter === 'spec_params') return ld.dimensions.spec || ld.dimensions.params;
      if (compareDeviceFilter === 'supply_structure')
        return ld.dimensions.supply || ld.dimensions.structure;
      if (compareDeviceFilter === 'added_removed') return ld.dimensions.added;
      return true;
    };
    return new Set(diff.changedLineIds.filter((id) => matchFilter(diff.lineDiffsById[id])));
  }, [diff, compareDeviceFilter]);
  const [onlyIssues, setOnlyIssues] = useState(false);
  const activeListImpacts = useMemo(
    () => (agreement && !agreement.historical ? agreement.listChangeImpacts.filter((it) => it.proposalVersionId === viewingVersion.id) : []),
    [agreement?.historical, agreement?.listChangeImpacts, viewingVersion.id],
  );
  const activeListVersionNo = agreement?.activeListVersionNo ?? 1;
  const impactByItemId = useMemo(
    () => new Map(activeListImpacts.map((it) => [it.projectItemId, it])),
    [activeListImpacts],
  );
  const onlyListChanged = activeListImpacts.length > 0 && reviewMode === 'listChanges';
  const enterQuoteCompare = (preferredTab?: CompareTab) => {
    if (!diff) return;
    const defaultTab: CompareTab =
      preferredTab ??
      (diff.deviceChangedCount > 0
        ? 'devices'
        : diff.termChangedCount > 0
          ? 'terms'
          : diff.fileChangedCount > 0
            ? 'files'
            : 'devices');
    setReviewMode('quoteChanges');
    setCompareTab(defaultTab);
    setCompareDeviceFilter('all');
  };
  const exitQuoteCompare = () => {
    setReviewMode('normal');
    setCompareDeviceFilter('all');
    onChangeBaseVersion?.(null);
  };
  const toggleQuoteCompare = () => {
    if (onlyChanged) exitQuoteCompare();
    else enterQuoteCompare();
  };
  const jumpToCompareLine = (lineId: string) => {
    if (!lineId) return;
    setFind('');
    setCompareTab('devices');
    setCompareDeviceFilter('all');
    activeTree.open([...(hierarchy.ancestorsByLineId.get(lineId) ?? []), lineId], false);
    setLitJumpLineId(lineId);
    requestAnimationFrame(() => {
      const rowEl = document.querySelector<HTMLElement>(`[data-quote-line-row="${lineId}"]`);
      rowEl?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    });
    window.setTimeout(() => {
      setLitJumpLineId((cur) => (cur === lineId ? null : cur));
    }, 2300);
  };
  const jumpToRemoved = () => {
    setCompareTab('devices');
    requestAnimationFrame(() => {
      const el = document.getElementById(uid + 'removed-lines');
      el?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    });
  };
  const scopeById = useMemo(
    () => new Map(scopeItems?.map((s) => [s.projectItemId, s])),
    [scopeItems],
  );
  const hierarchy = useMemo(
    () =>
      quoteEquipment(
        sortedReadLines,
        projectItems,
        agreement?.origins,
        agreement?.invitationTasks ?? [],
        showMissing ? scopeItems : [],
      ),
    [
      sortedReadLines,
      projectItems,
      agreement?.origins,
      agreement?.invitationTasks,
      showMissing,
      scopeItems,
    ],
  );
  const defaultAssemblyGroupIds = useMemo(
    () => hierarchy.roots.filter((r) => r.isAssemblyGroup).map((r) => r.id),
    [hierarchy.roots],
  );
  const initAssemblyVerRef = React.useRef('');
  React.useEffect(() => {
    const key = viewingVersion.id + ':' + defaultAssemblyGroupIds.join(',');
    if (!defaultAssemblyGroupIds.length || initAssemblyVerRef.current === key) return;
    initAssemblyVerRef.current = key;
    tree.open(defaultAssemblyGroupIds, false);
  }, [viewingVersion.id, defaultAssemblyGroupIds]);

  const allExpandableParentIds = useMemo(() => {
    const ids: string[] = [];
    hierarchy.childrenCountByLineId.forEach((cnt: number, id: string) => {
      if (cnt > 0) ids.push(id);
    });
    for (const line of sortedReadLines)
      if (agreement?.parts(line.id).length && !ids.includes(line.id))
        ids.push(line.id);
    return ids;
  }, [hierarchy.childrenCountByLineId, agreement, sortedReadLines]);

  const lastFocus = React.useRef('');
  const [litJumpLineId, setLitJumpLineId] = useState<string | null>(null);
  React.useEffect(() => {
    const targetId = agreement?.focus?.lineId || focusLineId;
    const token = targetId + '/' + (agreement?.focus?.stamp ?? '');
    if (
      !targetId ||
      !hierarchy.ancestorsByLineId.has(targetId) ||
      lastFocus.current === token
    )
      return;
    lastFocus.current = token;
    setFind('');
    setOnlyIssues(false);
    setReviewMode('normal');
    onChangeBaseVersion?.(null);
    tree.open(hierarchy.ancestorsByLineId.get(targetId) ?? [], false);
    tree.open([targetId]);
    tree.text(targetId, true);
    setLitJumpLineId(targetId);
    const hasExactField = Boolean(agreement?.focus?.fieldId);
    const frame = !hasExactField
      ? requestAnimationFrame(() => {
          const rowEl = document.querySelector<HTMLElement>(
            `[data-quote-line-row="${targetId}"]`,
          );
          rowEl?.scrollIntoView({ behavior: 'smooth', block: 'center' });
        })
      : 0;
    const timer = window.setTimeout(() => {
      setLitJumpLineId((cur) => (cur === targetId ? null : cur));
    }, 2300);
    return () => {
      if (frame) cancelAnimationFrame(frame);
      window.clearTimeout(timer);
    };
  }, [agreement?.focus, focusLineId, hierarchy.ancestorsByLineId]);

  React.useEffect(() => {
    const quoteSec = agreement?.focus?.quoteSection;
    if (!quoteSec) return;
    setTermsOpen(true);
  }, [agreement?.focus?.quoteSection, agreement?.focus?.stamp]);

  const focusRow = React.useRef<HTMLTableRowElement>(null);
  React.useEffect(() => {
    if (!focusLineId) return;
    const frame = requestAnimationFrame(() =>
      focusRow.current?.scrollIntoView({
        block: agreement?.active ? 'start' : 'center',
      }),
    );
    return () => cancelAnimationFrame(frame);
  }, [focusLineId, agreement?.active, agreement?.focus?.stamp]);

  const sourceOrders = viewingVersion.lines.map(l => agreement?.origins?.[l.id]?.order);
  const originalCount = sourceOrders.every(x=>x!=null) ? new Set(sourceOrders).size : sourceOrders.length;
  const docs = viewingVersion.documentLinks ?? [];
  const terms = viewingVersion.commercialTerms;
  const tax = formatTaxLabel(viewingVersion.taxMode, viewingVersion.taxRate);
  const hasCoverDiff = viewingVersion.hasCoverDiff;
  const itemById: Map<string, ProjectItemDto> = useMemo(
    () => new Map(projectItems.map((i) => [i.id, i])),
    [projectItems],
  );
  const quote = originalQuote(viewingVersion);
  const quoteAddons = useMemo(
    () => summarizeQuoteAddons(sortedReadLines, agreement?.origins),
    [sortedReadLines, agreement?.origins],
  );
  const term = find.trim().toLowerCase();
  const issueIndex = new Map(
    sortedReadLines.map((l) => [l.id, agreement?.lineTasks(l) ?? []]),
  );
  const money = (value: string | null) =>
    formatYuanClean(value, viewingVersion.minorUnit, viewingVersion.currency);
  const originLink = (line: QuoteLineDto) => (
    <PriceSource
      doc={sources.find((doc) => doc.id === line.sourceDocumentId)}
      reference={line.sourcePageRef}
    />
  );
  const originalEvidence = (line: QuoteLineDto) => {
    if (onlyDevicesCompare && !changed.has(line.id)) return null;
    const origin = hierarchy.meta[line.id];
    const tasks = issueIndex.get(line.id) ?? [];
    const evDiff = diff?.lineDiffsById[line.id];
    return (
      <div key={line.id} data-original={line.lineNo} id={uid + line.id}>
        <aside className="quote-annotation">
          <b>原单第 {origin?.order ?? line.lineNo} 行</b>
          <span>
            {formatOfferTitle(line.supplierItemName, line.supplierSpecText)} ·{' '}
            {formatQtyWithUnit(line.quantityRaw, line.unit)}
            {canViewPrice ? <> · {money(line.supplierLineTotalMinor)}</> : null} {originLink(line)}
            {canViewPrice && onlyDevicesCompare && diff && (
              <ComparePriceDelta line={evDiff} diff={diff} />
            )}
          </span>
          {origin?.note && (
            <>
              <b>说明</b>
              <span>{origin.note}</span>
            </>
          )}
        </aside>
        {onlyDevicesCompare && diff && evDiff && (
          <LineDetailDiffPanel
            line={evDiff}
            diff={diff}
            docs={sources}
            onPreviewDoc={setFilePreview}
          />
        )}
        {agreement?.active && (() => {
          const renderedFieldIds = agreement.boundFieldIds(line);
          const unlinkedTasks = tasks.filter(
            (t) => !t.context?.fieldId || !renderedFieldIds.has(t.context.fieldId),
          );
          return agreement.cards(
            line,
            false,
            undefined,
            unlinkedTasks.length ? <EquipmentIssues tasks={unlinkedTasks} desk={agreement} /> : null,
          );
        })()}
      </div>
    );
  };
  const whole =
    agreement?.invitationTasks.filter(
      (t) =>
        !isClosedTask(t) &&
        t.context?.wholeOffer &&
        (!t.context.versionId || t.context.versionId === viewingVersion.id),
    ) ?? [];
  const inferredWholeLevel = useMemo(
    () => detectWholeOfferIssueLevel(sortedReadLines),
    [sortedReadLines],
  );
  const integrityHold = readIntegrityHold(viewingVersion);
  const docStatus = docAttachmentStatus(viewingVersion.completeness);
  const commercial = canViewPrice
    ? whole.filter((t) => t.context?.quoteSection === 'commercial')
    : [];
  const technical = whole.filter(
    (t) => t.context?.quoteSection === 'technical',
  );
  const other = whole.filter((t) => !t.context?.quoteSection);
  const techFields = agreement?.quoteFields('technical');
  const termsTaskCount = new Set([...commercial, ...technical].map((t) => t.id)).size;
  const branchTasks = new Map<string, Set<string>>();
  const tasksById = new Map(
    [...issueIndex.values()].flatMap((tasks) => tasks.map((t) => [t.id, t] as const)),
  );
  const tasksForBranch = (id: string) =>
    [...(branchTasks.get(id) ?? [])].flatMap((key) => tasksById.get(key) ?? []);
  const issueTitle = (tasks: typeof whole) =>
    tasks.map((t) => (t.context?.kind === 'deviation' ? '【偏差】' : '') + taskTitleText(t)).join('、');
  const issueTag = (tasks: typeof whole, fallback = '', level: DeviationLevel = 'normal') => {
    const tone = tasks.some((t) => t.context?.kind === 'deviation') || level === 'major_deviation'
      ? 'deviation'
      : tasks.length && tasks.every(isInternalTask) ? 'internal'
        : level === 'conforming' && !tasks.length ? 'conforming' : 'pending';
    return (
      <span className="eq-issue-tag" data-tone={tone}>
        {tasks.length ? (
          <span><span className="eq-issue-prefix">待办 </span>{tasks.length} 项</span>
        ) : fallback}
      </span>
    );
  };
  const directMatches = new Set<string>();
  const evidenceParents = new Set<string>();
  const branchListImpactIds = new Map<string, Set<string>>();
  const impactsForNode = (node: QuoteGroup) => {
    if (impactByItemId.size === 0) return [];
    if (node.item) {
      const hit = impactByItemId.get(node.item.id);
      return hit ? [hit] : [];
    }
    const ln = node.line ?? node.sharedLine;
    if (!ln) return [];
    const seen = new Set<string>();
    const out: typeof activeListImpacts = [];
    for (const id of [...ln.itemLinks.map((link) => link.projectItemId), ...(ln.groupItemIds ?? [])]) {
      const hit = impactByItemId.get(id);
      if (hit && !seen.has(hit.projectItemId)) {
        seen.add(hit.projectItemId);
        out.push(hit);
      }
    }
    return out;
  };
  const changedNode = (node: QuoteGroup) =>
    changed.has(node.line?.id ?? node.sharedLine?.id ?? node.id) || node.evidence?.some(l => changed.has(l.id));
  const filtering = !!term || onlyIssues || onlyDevicesCompare || onlyListChanged;
  const activeTree = filtering ? matches : tree;
  const isExpanded = (id: string) => activeTree.expanded.has(id);
  const inspect = (node: QuoteGroup, parentMatch = false) => {
    const row = node.line ?? node.sharedLine;
    const rowDiff = row ? diff?.lineDiffsById[row.id] : undefined;
    const nodeImpacts = impactsForNode(node);
    const impactIds = new Set(nodeImpacts.map((it) => it.projectItemId));
    const tasks = [
      ...(issueIndex.get(row?.id ?? node.id) ?? []),
      ...(node.evidence ?? []).flatMap((l) => issueIndex.get(l.id) ?? []),
    ];
    const ids = new Set(tasks.map((t) => t.id));
    const matched =
      parentMatch ||
      !term ||
      [
        node.item?.itemCode,
        node.item?.currentRevision?.name,
        row?.supplierItemName,
        row?.supplierSpecText,
        row?.itemLinks.map((i) => i.itemCode).join(' '),
        rowDiff?.previousSearchText,
        ...(node.related ?? []),
        ...(node.evidence ?? []).flatMap((l) => [
          l.supplierItemName,
          diff?.lineDiffsById[l.id]?.previousSearchText,
        ]),
        hierarchy.meta[row?.id ?? node.id]?.code,
        hierarchy.meta[row?.id ?? node.id]?.note,
        ...tasks.map((t) => taskTitleText(t)),
        ...(agreement?.parts(node.id).map((f) => f.label) ?? []),
      ]
        .join(' ')
        .toLowerCase()
        .includes(term);
    for (const child of node.children) {
      inspect(child, matched);
      branchTasks.get(child.id)?.forEach((id) => ids.add(id));
      branchListImpactIds.get(child.id)?.forEach((id) => impactIds.add(id));
    }
    branchTasks.set(node.id, ids);
    branchListImpactIds.set(node.id, impactIds);
    if (
      (!onlyIssues || ids.size) &&
      matched &&
      (!onlyDevicesCompare || changedNode(node)) &&
      (!onlyListChanged || nodeImpacts.length > 0)
    ) {
      directMatches.add(node.id);
      if (onlyDevicesCompare && node.evidence?.some(l => changed.has(l.id))) evidenceParents.add(node.id);
    }
  };
  hierarchy.roots.forEach((node) => inspect(node));
  hierarchy.originals.forEach((node) => inspect(node));
  const keep = withChangeAnchors(directMatches, hierarchy.ancestorsByLineId);
  const visibleMainNodes: QuoteGroup[] = [];
  const walk = (nodes: QuoteGroup[]) => {
    const shown = nodes.filter((n) => keep.has(n.id));
    for (const node of shown) {
      visibleMainNodes.push(node);
      if (isExpanded(node.id)) walk(node.children);
    }
  };
  walk(hierarchy.roots);
  walk(hierarchy.originals);
  const visibleGeometries = computeVisibleTreeGeometry(
    visibleMainNodes,
    (node) => node.depth,
  );
  const geometryById = new Map<string, TreeRowGeometry>(
    visibleMainNodes.map((node, idx) => [node.id, visibleGeometries[idx]]),
  );
  React.useEffect(() => {
    if (!filtering) return;
    const parents = [...keep].filter((id) =>
      hierarchy.childrenCountByLineId.get(id),
    );
    matches.reset(parents);
    if (evidenceParents.size) matches.open(evidenceParents);
    matches.open(
      [...keep].filter((id) =>
        agreement
          ?.parts(id)
          .some((f) => term && f.label.toLowerCase().includes(term)),
      ),
    );
  }, [term, onlyIssues, onlyDevicesCompare, onlyListChanged, showMissing, diff, compareDeviceFilter]);
  const toggleTreeParent = (id: string) => activeTree.toggle(id);
  // Counts take the reader to the first issue, including issues on a child node.
  const showIssue = (node: QuoteGroup) => {
    const target = (current: QuoteGroup): QuoteGroup | undefined => {
      if (
        issueIndex.get(current.sharedLine?.id ?? current.id)?.length ||
        current.evidence?.some((l) => issueIndex.get(l.id)?.length)
      )
        return current;
      for (const child of current.children) {
        if (!keep.has(child.id)) continue;
        const found = target(child);
        if (found) return found;
      }
    };
    const id = target(node)?.id ?? node.id;
    activeTree.open([...(hierarchy.ancestorsByLineId.get(id) ?? []), id]);
    requestAnimationFrame(() => {
      const cell = document.getElementById(uid + id);
      const trigger = cell?.querySelector<HTMLElement>('.rc-issue-toggle');
      (trigger ?? cell)?.scrollIntoView({ block: 'center' });
      trigger?.focus({ preventScroll: true });
    });
  };
  const compact = (id: string) => activeTree.compact.has(id);
  const accessoryMarker = (node: QuoteGroup) => {
    const names = node.children.flatMap(({line}) => line &&
      originHierarchyMeta(hierarchy.meta[line.id], line).partKind === 'accessory' ? [line.supplierItemName] : []);
    if (node.line) {
      names.push(...(agreement?.parts(node.line.id) ?? []).filter(f=>f.label.startsWith('厂家配套 · ')).map(f=>f.label.slice(7)));
    }
    return names.length ? <span className={partChipClass('accessory')}
      title={'含厂家配套 · '+names.join('、')}>含厂家配套</span> : null;
  };
  const renderLineRow = (
    node: QuoteGroup,
    ln: QuoteLineDto,
    childCount: number,
    linkedRows: number,
    treeExpanded: boolean,
  ) => {
    const depth = node.depth;
    const lineDiff = diff?.lineDiffsById[ln.id];
    const rowImpacts = impactsForNode(node);
    const isRowDeactivated =
      rowImpacts.length > 0 && rowImpacts.every((it) => it.changeType === 'deactivated');
    const seqNo = ln.lineNo;
    const shared = node.related?.length;
    const short = node.item ? shortItemCode(node.item.itemCode) : '';
    const annotation = !!(
      hierarchy.meta[ln.id]?.note ||
      hierarchy.meta[ln.id]?.parentLineNo ||
      shared
    );
    const lineTasks = issueIndex.get(ln.id) ?? [];
    const parts = agreement?.parts(ln.id) ?? [];
    const ownTasks = lineTasks.filter(
      (t) => !parts.some((f) => f.id === t.context?.fieldId),
    );
    const todoCount = ownTasks.length;
    const suggested = agreement?.active ? agreement.suggested(ln) : 0;
    const origin = hierarchy.meta[ln.id];
    const originMeta = originHierarchyMeta(origin, ln);
    const info = explainPrice(ln, sortedReadLines, origin, (amount) =>
      formatYuanClean(
        amount,
        viewingVersion.minorUnit,
        viewingVersion.currency,
      ),
    );
    const pricing = summarizeLinePricing(
      ln,
      sortedReadLines,
      hierarchy.meta,
      info.groupTotal,
      node.item?.itemCode,
    );
    const toggle =
      hasData(ln) ||
      info.detail ||
      lineTasks.length ||
      rowImpacts.length > 0 ||
      childCount ||
      agreement?.active
        ? () => {
            toggleTreeParent(node.id);
            agreement?.selectLine(treeExpanded ? '' : ln.id);
          }
        : undefined;
    const qtyStr: string = formatQtyWithUnit(
      ln.quantityRaw ?? ln.quantityNum,
      ln.unit,
    );
    const recordedSafe =
      ln.recordedLevel === 'normal' || ln.recordedLevel === 'conforming';
    const inherited =
      recordedSafe &&
      !ln.deviationNote?.trim() &&
      !lineTasks.length && !ln.ownIssueLevel &&
      (whole.some((t) => t.context?.blocking) ||
        (!agreement?.active && inferredWholeLevel !== null));
    const devLevel: DeviationLevel =
      inherited ||
      (lineTasks.length &&
        !todoCount &&
        treeExpanded &&
        recordedSafe)
        ? (ln.recordedLevel ?? 'normal')
        : info.unresolved && !shared
          ? 'pending_clarify'
          : (ln.deviationLevel ?? 'normal');
    const originalCode =
      origin?.code &&
      !ln.itemLinks.some((link) => link.itemCode === origin.code)
        ? origin.code
        : null;
    const showReason =
      !!ln.deviationNote?.trim() &&
      (devLevel === 'major_deviation' || info.unresolved);
    const displayName = ln.supplierItemName.replace(/^未归项\s*·\s*/, '');
    const codes =
      shared && node.item ? (
        <span className="eq-code">{node.item.itemCode}</span>
      ) : ln.itemLinks.length ? (
        ln.itemLinks.map((lk) => {
          const pi = itemById.get(lk.projectItemId);
          return (
            <span
              key={lk.id}
              className="eq-code"
              title={pi?.currentRevision?.modelSpec ?? undefined}
            >
              {lk.itemCode || pi?.itemCode}
            </span>
          );
        })
      ) : originalCode ? (
        <span className="eq-code">原报 {originalCode}</span>
      ) : null;

    const shownTasks = treeExpanded ? ownTasks : tasksForBranch(node.id);
    const badgeCount = shownTasks.length;
    const title = badgeCount
      ? issueTitle(shownTasks)
      : suggested ? '核实建议' : DEVIATION_LEVEL_LABELS[devLevel];
    const badgeText = suggested ? '核实'
      : devLevel === 'major_deviation' ? '受限'
        : devLevel === 'minor_deviation' ? '偏差'
          : devLevel === 'pending_clarify' ? '待核' : DEVIATION_LEVEL_LABELS[devLevel];

    const reasonBranch =
      showReason &&
      !agreement?.showsReason(ln) &&
      ln.deviationNote !== info.detail ? (
        <EquipmentBranch term={info.unresolved ? '对应' : '偏离'}>
          <div className="min-w-0 text-xs leading-5">
            {ln.deviationNote || '缺少具体依据，须先核对原件。'}{' '}
            <PriceSource
              doc={sources.find((doc) => doc.id === ln.sourceDocumentId)}
              reference={ln.sourcePageRef}
            />
          </div>
        </EquipmentBranch>
      ) : null;

    const legacyNoteBranch =
      !showReason && ln.deviationNote ? (
        <EquipmentBranch term={notePresentation(devLevel).label}>
          <div className="min-w-0 whitespace-pre-wrap [overflow-wrap:anywhere]">
            {ln.deviationNote}
          </div>
        </EquipmentBranch>
      ) : null;

    const partsContent =
      parts.length > 0 && agreement ? agreement.cards(ln, true) : undefined;
    const isAnchorDimmed = (onlyDevicesCompare || onlyListChanged) && !directMatches.has(node.id);
    const prevLineForPricing =
      onlyDevicesCompare && lineDiff?.previousLineId
        ? previousLinesById.get(lineDiff.previousLineId)
        : undefined;
    const previousPricing =
      prevLineForPricing && previousVersionForDiff
        ? summarizeLinePricing(
            prevLineForPricing,
            previousVersionForDiff.lines,
            previousOriginsForDiff,
            undefined,
            node.item?.itemCode,
          )
        : undefined;
    const prevSpecOnly = lineDiff?.previousLineSummary?.supplierSpecText;
    const showCompareSpec = Boolean(
      onlyDevicesCompare &&
        lineDiff?.spec &&
        (prevSpecOnly ?? '').trim() !== (ln.supplierSpecText ?? '').trim(),
    );

    return (
      <EquipmentTreeRow
        key={node.id}
        data-original={node.sharedLine ? undefined : ln.lineNo}
        data-quote-line-row={ln.id}
        geometry={geometryById.get(node.id)}
        code={node.item?.itemCode ?? displayName}
        count={childCount}
        linkedRows={linkedRows}
        open={treeExpanded}
        toggle={toggle}
        controls={uid + node.id}
        ref={node.id === focusLineId ? focusRow : undefined}
        className={`${depth >= 2 ? 'bg-slate-100/75' : depth === 1 ? 'bg-slate-50/80' : ''}${litJumpLineId === ln.id ? ' is-task-jump-lit' : ''}`.trim()}
        data-outside={originMeta.isOutside || undefined}
        data-focused={node.id === focusLineId || litJumpLineId === ln.id}
      >
        <td className={`quote-key ${isRowDeactivated ? 'text-slate-400 line-through' : isAnchorDimmed ? 'text-slate-400' : ''}`}>
          {short || (originMeta.isOutside ? '—' : depth ? '↳' : '')}
        </td>
        <td className={`eq-number ${isRowDeactivated ? 'text-slate-400 line-through' : isAnchorDimmed ? 'text-slate-400' : ''}`}>
          {codes || (originMeta.isOutside || depth ? '原行 ' + (origin?.order ?? ln.lineNo) : '—')}
        </td>
        <td className={`eq-identity ${isAnchorDimmed ? 'text-slate-400' : ''}`}>
          <div className="min-w-0">
            {codes && (
              <div className={`eq-code-inline ${isRowDeactivated ? 'text-slate-400 line-through' : ''}`}>
                {codes}
              </div>
            )}
            <div className="flex flex-wrap items-center gap-1.5">
              <EquipmentTitle>
                <span className={`eq-name ${isRowDeactivated ? 'text-slate-400 line-through' : isAnchorDimmed ? 'text-slate-500' : ''}`}>
                  {displayName}
                </span>
                {!onlyDevicesCompare && diff && <QuietLineBadge line={lineDiff} />}
                {onlyDevicesCompare && lineDiff?.status === 'added' && (
                  <span className="shrink-0 rounded bg-slate-100 px-1.5 py-0 text-xs font-normal text-slate-600">
                    本版新增
                  </span>
                )}
                <ListImpactInlineBadge
                  impacts={rowImpacts}
                  activeListVersionNo={activeListVersionNo}
                />
                {node.item && !node.item.parentId && node.item.itemRole === 'accessory' && (
                  <span className="rounded bg-zinc-200/80 px-1.5 py-0 text-xs font-normal text-zinc-600">
                    共用配套
                  </span>
                )}
                {originMeta.partLabel ? (
                  <span className={partChipClass(originMeta.partKind)}>{originMeta.partLabel}</span>
                ) : !treeExpanded && accessoryMarker(node)}
              </EquipmentTitle>
              {canViewPrice && originMeta.costLabel ? (
                <span className={costChipClass(originMeta.costMode)}>
                  {originMeta.costLabel}
                </span>
              ) : null}
              {canViewPrice && info.label ? (
                !annotation && !originMeta.isOutside && (
                  <span className="text-xs text-zinc-600">{info.label}</span>
                )
              ) : ln.responseType !== 'offered' ? (
                <Badge variant="secondary">
                  {QUOTE_RESPONSE_TYPE_LABELS[ln.responseType]}
                </Badge>
              ) : canViewPrice && ln.pricingRole !== 'single_item' && !originMeta.costLabel ? (
                <Badge variant="outline">
                  {ln.pricingRole === 'separate_fee' &&
                  ln.feeBindingMode === 'optional'
                    ? FEE_BINDING_MODE_LABELS.optional
                    : QUOTE_PRICING_ROLE_LABELS[ln.pricingRole]}
                </Badge>
              ) : null}
            </div>
            <ListImpactInlineDelta
              impacts={rowImpacts}
              activeListVersionNo={activeListVersionNo}
            />
            {onlyDevicesCompare && diff && (
              <CompareLineHint line={lineDiff} diff={diff} expanded={treeExpanded} />
            )}
            {!!node.related?.length && (
              <div className="text-xs text-zinc-600">
                合报 {node.related.map(shortItemCode).join('、')}
              </div>
            )}
          </div>
        </td>
        <td className={`eq-model ${isRowDeactivated || isAnchorDimmed ? 'text-slate-400' : ''}`}>
          {showCompareSpec ? (
            <div className="text-xs leading-5">
              <div className="text-slate-400 line-through decoration-slate-300">
                {prevSpecOnly || '未写明'}
              </div>
              <div className="font-medium text-slate-900">
                {ln.supplierSpecText || '未写明'}
              </div>
            </div>
          ) : (
            <OneLine text={ln.supplierSpecText || '—'} />
          )}
        </td>
        <td className={`eq-amount ${isRowDeactivated || isAnchorDimmed ? 'text-slate-400' : ''}`}>
          {onlyDevicesCompare && lineDiff?.quantity ? (
            <div className="text-xs leading-5 tabular-nums">
              <span className="text-slate-400 line-through decoration-slate-300">
                {lineDiff.quantity.previous || '—'}
              </span>
              <span className="mx-0.5 text-slate-400">→</span>
              <strong className="text-slate-900">
                {shared ? '共 ' : ''}
                {qtyStr || '—'}
              </strong>
            </div>
          ) : (
            <strong>
              {shared ? '共 ' : ''}
              {qtyStr || '—'}
            </strong>
          )}
        </td>
        {canViewPrice && <td className="quote-price-cell text-right font-mono text-xs">
          <div className="quote-price">
            <div className={`quote-price-primary flex flex-wrap items-baseline justify-end font-semibold ${isRowDeactivated ? 'text-slate-400' : originMeta.isOutside ? 'text-m-pending' : 'text-zinc-900'}`}>
              {node.sharedLine
                ? '合价见 ' + shortItemCode(node.related![0])
                : ln.responseType === 'not_offered'
                  ? '不供'
                  : ln.responseType === 'tech_only'
                    ? origin?.kind === 'zero'
                      ? '原表填 0'
                      : info.reference
                        ? '见原表'
                        : '仅技术'
                    : pricing.addonMinor != null && pricing.totalMinor != null ? (
                        <>
                          <span className="mr-1 font-sans text-xs font-normal text-slate-500">主项</span>
                          <span>
                            {formatYuanClean(
                              pricing.hostMinor,
                              viewingVersion.minorUnit,
                              viewingVersion.currency,
                            )}
                          </span>
                        </>
                      ) : (shared ? '合报 ' : info.groupTotal != null ? '组价 ' : '') +
                        formatYuanClean(
                          info.groupTotal ?? ln.supplierLineTotalMinor,
                          viewingVersion.minorUnit,
                          viewingVersion.currency,
                        )}
            </div>
            <div className="price-details">
              {pricing.addonMinor != null && pricing.totalMinor != null ? (
                <div className="flex w-full flex-col items-end">
                  <div
                    className="w-full border-b border-slate-200 pb-0.5 text-right font-normal text-slate-500 break-words"
                    title={pricing.mandatoryItems
                      .map((it) => `${it.line.supplierItemName} ${money(it.amountMinor)}`)
                      .join(' + ')}
                  >
                    + {pricing.addonLabel}{' '}
                    {formatYuanClean(
                      pricing.addonMinor,
                      viewingVersion.minorUnit,
                      viewingVersion.currency,
                    )}
                  </div>
                  <div className="flex flex-wrap items-baseline justify-end gap-1.5 pt-0.5 text-zinc-950">
                    {(!treeExpanded || (!annotation && !info.pricing)) && originLink(ln)}
                    <span className="font-semibold break-words">
                      <span className="mr-1 font-sans font-normal text-slate-500">合计</span>
                      {formatYuanClean(
                        pricing.totalMinor,
                        viewingVersion.minorUnit,
                        viewingVersion.currency,
                      )}
                    </span>
                  </div>
                </div>
              ) : (
                <>
                  {(!treeExpanded || (!annotation && !info.pricing)) && originLink(ln)}
                  {pricing.optionalItems.length > 0 && pricing.optionalMinor != null ? (
                    <div
                      className="w-full text-right font-normal text-m-pending break-words"
                      title={pricing.optionalItems
                        .map((it) => `${it.line.supplierItemName} ${money(it.amountMinor)}`)
                        .join(' + ')}
                    >
                      + 另列配套{' '}
                      {formatYuanClean(
                        pricing.optionalMinor,
                        viewingVersion.minorUnit,
                        viewingVersion.currency,
                      )}
                    </div>
                  ) : null}
                  {info.groupTotal != null ? (
                    <div className="quote-unit font-normal text-slate-500">
                      主项{' '}
                      {formatYuanClean(
                        ln.supplierLineTotalMinor,
                        viewingVersion.minorUnit,
                        viewingVersion.currency,
                      )}
                    </div>
                  ) : originMeta.costMode === 'included' &&
                    ln.supplierLineTotalMinor &&
                    ln.supplierLineTotalMinor !== '0' ? (
                    <div className="quote-unit font-normal text-slate-500">
                      已含于上级，不重计
                    </div>
                  ) : ln.responseType === 'offered' && ln.unitPriceDecimal ? (
                    <div className="quote-unit font-normal text-slate-500">
                      <span className="eq-code-inline">单价 </span>
                      {formatUnitPriceDisplay(ln.unitPriceDecimal)}
                    </div>
                  ) : null}
                </>
              )}
            </div>
            {isRowDeactivated && (
              <div className="quote-unit font-sans font-medium text-m-danger">待核减</div>
            )}
            {onlyDevicesCompare && diff && !node.sharedLine && (
              <ComparePriceDelta
                line={lineDiff}
                diff={diff}
                currentPricing={pricing}
                previousPricing={previousPricing}
              />
            )}
          </div>
        </td>}
        <td
          className="quote-actions"
          data-empty={!badgeCount && !suggested && devLevel === 'normal'}
        >
          {badgeCount || suggested || devLevel !== 'normal' ? (
            <button
              type="button"
              className="eq-issue-count"
              title={title}
              aria-label={
                (node.item?.itemCode ?? displayName) +
                ' · ' +
                (badgeCount ? badgeCount + ' 项待办 · ' : '') +
                title
              }
              aria-expanded={treeExpanded && !compact(node.id)}
              onClick={() => showIssue(node)}
            >
              {issueTag(shownTasks, badgeText, devLevel)}
            </button>
          ) : null}
        </td>
        {toggle && treeExpanded && (
          <EquipmentDetails
            compact={compact(node.id)}
            onText={(show) => activeTree.text(node.id, show)}
            issues={todoCount}
            parts={partsContent}
            actions={
              agreement?.active &&
              !agreement.disabled &&
              !isRowDeactivated && (
                <button type="button" onClick={() => agreement.openDesk(ln.id)}>
                  ＋ 记待办
                </button>
              )
            }
            remarks={
              (annotation || (canViewPrice && info.pricing)) && (
                <aside className="quote-annotation" aria-label={canViewPrice ? '报价说明' : '明细说明'}>
                  {canViewPrice && info.pricing && (
                    <>
                      <b>价格组成</b>
                      <span>{info.pricing}</span>
                    </>
                  )}
                  {shared || origin?.allocation ? (
                    <>
                      <b>{shared ? '原单合报' : '我方拆分'}</b>
                      <span>
                        {shared ? '原报' : '拆自原报'}第 {origin?.order ?? seqNo} 行
                        {origin?.code ? ' · ' + origin.code : ' · ' + ln.supplierItemName}
                        {' · '}{originLink(ln)}
                      </span>
                    </>
                  ) : (
                    <>
                      {info.note && (
                        <>
                          <b>{origin?.review ? '编号核对' : '说明'}</b>
                          <span>{info.note}</span>
                        </>
                      )}
                      <b>原单出处</b>
                      <span>
                        {!origin?.review && <>明细第 {origin?.order ?? seqNo} 行 · </>}
                        {originMeta.parentLineNo ? '随明细第 ' + originMeta.parentLineNo + ' 行报价 · ' : ''}
                        {originLink(ln)} {info.label}
                      </span>
                    </>
                  )}
                </aside>
              )
            }
          >
            {rowImpacts.length > 0 && (
              <ListChangeDiffCard
                impacts={rowImpacts}
                activeListVersionNo={activeListVersionNo}
                onHandle={canViewPrice ? agreement?.openListChange : undefined}
                onRevoke={canViewPrice ? agreement?.revokeListChange : undefined}
                busy={agreement?.busy}
              />
            )}
            {onlyDevicesCompare && diff && lineDiff && lineDiff.status === 'added' && (
              <div className="mb-2 rounded-md border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs text-slate-600">
                本版新增设备（{formatVersionTag(diff.previousVersionNo)} 无此项），以下为本版完整参数与待办
              </div>
            )}
            {onlyDevicesCompare && diff && lineDiff && (
              <LineDetailDiffPanel
                line={lineDiff}
                diff={diff}
                docs={sources}
                onPreviewDoc={setFilePreview}
              />
            )}
            {(() => {
              const hasCompareDetailTable = Boolean(
                onlyDevicesCompare &&
                  diff &&
                  lineDiff &&
                  lineDiff.status !== 'added' &&
                  (lineDiff.fields.length > 0 ||
                    lineDiff.supplyCondition ||
                    lineDiff.coverageQty),
              );
              const supplierDetailBody = (
                <>
                  {node.evidence?.map(originalEvidence)}
                  {agreement?.active ? (
                    (() => {
                      const renderedFieldIds = agreement.boundFieldIds(ln);
                      const unlinkedTasks = ownTasks.filter(
                        (t) => !t.context?.fieldId || !renderedFieldIds.has(t.context.fieldId),
                      );
                      return agreement.cards(
                        ln,
                        false,
                        undefined,
                        unlinkedTasks.length ? <EquipmentIssues tasks={unlinkedTasks} desk={agreement} /> : null,
                        reasonBranch,
                      );
                    })()
                  ) : (
                    <EquipmentSummary
                      showFull
                      {...supplierData(ln)}
                      code={ln.supplierItemName}
                      before={
                        reasonBranch || legacyNoteBranch ? (
                          <>
                            {reasonBranch}
                            {legacyNoteBranch}
                          </>
                        ) : null
                      }
                      after={
                        docs.some((d) => d.purposes.includes('tech_agreement')) && (
                          <EquipmentBranch term="原件">
                            <div className="flex min-w-0 flex-wrap items-start gap-x-3">
                              {docs
                                .filter((d) => d.purposes.includes('tech_agreement'))
                                .map((d, i, links) => (
                                  <button
                                    key={d.documentId}
                                    type="button"
                                    className="text-left underline underline-offset-2"
                                    title={d.fileName}
                                    aria-label={
                                      (d.purposes.includes('tech_agreement')
                                        ? '技术协议 '
                                        : '报价原件 ') + d.fileName
                                    }
                                    onClick={() => setFilePreview(d.documentId)}
                                  >
                                    {d.purposes.includes('tech_agreement')
                                      ? '技术协议'
                                      : '报价原件'}
                                    {links.filter((link) =>
                                      link.purposes.includes('tech_agreement'),
                                    ).length > 1 && ' ' + (i + 1)}
                                  </button>
                                ))}
                            </div>
                          </EquipmentBranch>
                        )
                      }
                    />
                  )}
                </>
              );
              if (isRowDeactivated) {
                return (
                  <details className="mt-2 rounded-md border border-slate-200 bg-slate-50/70 px-3 py-1.5 text-xs text-slate-500">
                    <summary className="cursor-pointer select-none">
                      查看厂家原报技术参数留底（该设备已取消，无需再审参数）
                    </summary>
                    <div className="mt-2 opacity-75">{supplierDetailBody}</div>
                  </details>
                );
              }
              if (hasCompareDetailTable) {
                return (
                  <details className="mt-1.5 rounded-md border border-slate-200/80 bg-slate-50/60 px-3 py-1.5 text-xs text-slate-600">
                    <summary className="cursor-pointer select-none hover:text-slate-900">
                      查看本版完整技术参数与待办编辑
                    </summary>
                    <div className="mt-2">{supplierDetailBody}</div>
                  </details>
                );
              }
              return supplierDetailBody;
            })()}
          </EquipmentDetails>
        )}
      </EquipmentTreeRow>
    );
  };

  const renderNode = (node: QuoteGroup) => {
    const expanded = isExpanded(node.id);
    const childTasks = tasksForBranch(node.id);
    const branchImpactCount = branchListImpactIds.get(node.id)?.size ?? 0;
    const parts = node.line ? (agreement?.parts(node.id) ?? []) : [];
    const count = node.children.length + parts.length;
    const sent = node.item ? scopeById.get(node.item.id) : undefined;
    const isAgNode = Boolean(node.isAssemblyGroup);
    const label = isAgNode
      ? (node.item?.currentRevision?.name || node.assemblyGroup)
      : (sent?.snapshotName ?? node.item?.currentRevision?.name);
    const code = sent?.itemCode ?? node.item?.itemCode ?? '';
    const line = node.line ?? node.sharedLine;
    const isParentAnchorDimmed = (onlyDevicesCompare || onlyListChanged) && !directMatches.has(node.id);
    return line ? (
      renderLineRow(node, line, count, node.children.length, expanded)
    ) : (
      <EquipmentTreeRow
        key={node.id}
        geometry={geometryById.get(node.id)}
        code={code || (node.assemblyGroup ?? '')}
        controls={uid + node.id}
        open={expanded}
        count={count}
        linkedRows={node.children.length}
        toggle={
          count || node.evidence ? () => toggleTreeParent(node.id) : undefined
        }
        className={
          isAgNode
            ? 'bg-white border-y border-slate-200'
            : 'eq-parent-context'
        }
        data-context-id={node.item?.id}
      >
          <td className={`quote-key ${isParentAnchorDimmed ? 'text-slate-400' : ''}`}>
            {isAgNode ? (
              <span className="rounded border border-slate-300 bg-slate-100 px-1 py-0 text-xs font-semibold text-slate-800">
                机组
              </span>
            ) : (
              shortItemCode(code)
            )}
          </td>
          <td className={isAgNode ? `eq-number font-semibold ${isParentAnchorDimmed ? 'text-slate-500' : 'text-slate-900'}` : `eq-number ${isParentAnchorDimmed ? 'text-slate-400' : ''}`}>{code || '—'}</td>
          <td className={`eq-identity ${isParentAnchorDimmed ? 'text-slate-500' : ''}`}>
            <div>
              {code && (
                <div className="eq-code-inline">
                  <span className="eq-code">{code}</span>
                </div>
              )}
              <EquipmentTitle>
                <span className={isAgNode ? 'eq-name font-bold text-slate-950' : 'eq-name'}>
                  {label?.replace(/\s*\n\s*/g, ' · ')}
                </span>
                {!isAgNode && node.item && !node.item.parentId && node.item.itemRole === 'accessory' && (
                  <span className="rounded bg-zinc-200/80 px-1.5 py-0 text-xs font-normal text-zinc-600">
                    共用配套
                  </span>
                )}
                {!expanded && branchImpactCount > 0 && (
                  <span className="shrink-0 rounded border border-m-pending-border bg-m-pending-bg px-1.5 py-0 text-xs font-medium text-m-pending">
                    含 {branchImpactCount} 项清单变更
                  </span>
                )}
                {!expanded && accessoryMarker(node)}
              </EquipmentTitle>
            </div>
          </td>
          <td className="eq-model">
            {count
              ? [
                  ...new Set(
                    node.children
                      .map((c) => (c.line ?? c.sharedLine)?.supplierSpecText)
                      .filter(Boolean),
                  ),
                ].join(' / ') || '—'
              : '未报'}
          </td>
          <td className="eq-amount">
            {isAgNode
              ? '1 组'
              : sent &&
                '需 ' +
                  formatQtyWithUnit(sent.snapshotQuantityRaw, sent.snapshotUnit)}
          </td>
          {canViewPrice && (
          <td className="quote-price-cell text-right text-xs">
            {node.subtotal ? (
              <>
                <strong className={isAgNode ? 'font-mono text-sm font-bold text-slate-950' : 'font-mono'}>
                  {money(node.subtotal)}
                </strong>
                <div className="text-zinc-500">
                  {isAgNode
                    ? '整组小计'
                    : node.evidence
                      ? '小计不含增列'
                      : '分项小计'}
                </div>
              </>
            ) : count ? (
              node.children.some((c) => c.related) ? (
                '按工位合报'
              ) : (
                '分项报价'
              )
            ) : (
              ''
            )}
          </td>
          )}
          <td
            className="quote-actions"
            data-empty={!childTasks.length}
          >
            {!!childTasks.length && (
              <button
                type="button"
                className="eq-issue-count"
                onClick={() => showIssue(node)}
                title={issueTitle(childTasks)}
                aria-label={code + ' · 子项待办 ' + childTasks.length + ' 项 · ' + issueTitle(childTasks)}
              >
                {issueTag(childTasks)}
              </button>
            )}
          </td>
          {expanded && node.evidence && (
            <EquipmentDetails>
              <>{node.evidence.map(originalEvidence)}</>
            </EquipmentDetails>
          )}
      </EquipmentTreeRow>
    );
  };

  const allParentsExpanded =
    allExpandableParentIds.length > 0 &&
    allExpandableParentIds.every(isExpanded);

  return (
    <div className="@container space-y-2">
      <div className="quote-summary">
        <div className="quote-total">
          {canViewPrice ? (
            <>
              <span>{integrityHold ? '待核小计' : quote.label}</span>
              <strong>
                {formatYuanClean(
                  quote.amount,
                  viewingVersion.minorUnit,
                  viewingVersion.currency,
                )}
              </strong>
              <span
                className="inline-flex flex-wrap items-center gap-1 text-slate-500"
                title={[
                  originalCount !== viewingVersion.lines.length && `按工位拆为 ${viewingVersion.lines.length} 条`,
                  hierarchy.originals.length > 0 && `含 ${hierarchy.originals.length} 行仅在原单列价`,
                  docStatus.label,
                ].filter(Boolean).join(' · ')}
              >
                <span>{viewingVersion.coverTotalMinor == null ? '已录' : '原单'} {originalCount} 行</span>
                {docStatus.complete ? (
                  <span>· 资料已附</span>
                ) : (
                  <span className="inline-flex items-center rounded border border-m-pending-border bg-m-pending-bg px-1.5 py-0 text-xs font-medium text-m-pending">
                    {docStatus.label.replace(/^资料：/, '')}
                  </span>
                )}
              </span>
              {diff && <ChangeSummary diff={diff} onClick={toggleQuoteCompare} />}
            </>
          ) : (
            <>
              <span>技术明细</span>
              <strong>{originalCount} 项设备</strong>
              <span className="inline-flex flex-wrap items-center gap-1 text-slate-500">
                <span>{viewingVersion.quoteDate ? `回函日 ${viewingVersion.quoteDate}` : '价格信息已隐藏'}</span>
                {!docStatus.complete && (
                  <span className="inline-flex items-center rounded border border-m-pending-border bg-m-pending-bg px-1.5 py-0 text-xs font-medium text-m-pending">
                    {docStatus.label.replace(/^资料：/, '')}
                  </span>
                )}
              </span>
            </>
          )}
        </div>
        <div className="quote-inspect no-print">
          <div className="quote-lookup">
            <label className="relative w-44 min-w-28 @xl:w-52">
              <Search size={13} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400" />
              <input
                type="search"
                className="quote-find"
                placeholder="搜编号、名称或型号…"
                aria-label="查找报价设备"
                value={find}
                onChange={(e) => {
                  setFind(e.target.value);
                }}
              />
            </label>
            {(agreement || !!scopeItems?.length || allExpandableParentIds.length > 0 || find) && (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <button
                    type="button"
                    className="quote-options"
                    aria-label="筛选和展开报价"
                    title="筛选和展开报价"
                    data-filtered={
                      showMissing || (onlyDevicesCompare && compareDeviceFilter !== 'all')
                    }
                  >
                    <ListFilter size={14} />
                  </button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  {onlyDevicesCompare && (
                    <>
                      <DropdownMenuCheckboxItem
                        checked={compareDeviceFilter === 'all'}
                        onCheckedChange={() => setCompareDeviceFilter('all')}
                      >
                        全部变化设备
                      </DropdownMenuCheckboxItem>
                      <DropdownMenuCheckboxItem
                        checked={compareDeviceFilter === 'price'}
                        onCheckedChange={() =>
                          setCompareDeviceFilter(compareDeviceFilter === 'price' ? 'all' : 'price')
                        }
                      >
                        仅看金额或计价变化
                      </DropdownMenuCheckboxItem>
                      <DropdownMenuCheckboxItem
                        checked={compareDeviceFilter === 'spec_params'}
                        onCheckedChange={() =>
                          setCompareDeviceFilter(
                            compareDeviceFilter === 'spec_params' ? 'all' : 'spec_params',
                          )
                        }
                      >
                        仅看改型或参数变化
                      </DropdownMenuCheckboxItem>
                      <DropdownMenuCheckboxItem
                        checked={compareDeviceFilter === 'supply_structure'}
                        onCheckedChange={() =>
                          setCompareDeviceFilter(
                            compareDeviceFilter === 'supply_structure' ? 'all' : 'supply_structure',
                          )
                        }
                      >
                        仅看供货或构成变化
                      </DropdownMenuCheckboxItem>
                      <DropdownMenuCheckboxItem
                        checked={compareDeviceFilter === 'added_removed'}
                        onCheckedChange={() =>
                          setCompareDeviceFilter(
                            compareDeviceFilter === 'added_removed' ? 'all' : 'added_removed',
                          )
                        }
                      >
                        仅看新增与未再列出
                      </DropdownMenuCheckboxItem>
                    </>
                  )}
                  {activeListImpacts.length > 0 && (
                    <DropdownMenuCheckboxItem
                      checked={onlyListChanged}
                      onCheckedChange={(checked) => {
                        if (checked) {
                          setReviewMode('listChanges');
                          onChangeBaseVersion?.(null);
                        } else if (reviewMode === 'listChanges') {
                          setReviewMode('normal');
                        }
                      }}
                    >
                      只看清单变更设备 ({activeListImpacts.length})
                    </DropdownMenuCheckboxItem>
                  )}
                  {agreement && (
                    <DropdownMenuCheckboxItem
                      checked={onlyIssues}
                      onCheckedChange={setOnlyIssues}
                    >
                      只看有待办的设备
                    </DropdownMenuCheckboxItem>
                  )}
                  {!!scopeItems?.length && (
                    <DropdownMenuCheckboxItem
                      checked={showMissing}
                      onCheckedChange={setShowMissing}
                    >
                      显示未报价设备
                    </DropdownMenuCheckboxItem>
                  )}
                  {allExpandableParentIds.length > 0 && (
                    <DropdownMenuItem
                      onSelect={() =>
                        activeTree.reset(
                          allParentsExpanded ? [] : allExpandableParentIds,
                        )
                      }
                    >
                      {allParentsExpanded ? '收起全部子项' : '展开全部子项'}
                    </DropdownMenuItem>
                  )}
                  {(showMissing || onlyIssues || onlyChanged || onlyListChanged || find) && (
                    <DropdownMenuItem
                      onSelect={() => {
                        setShowMissing(false);
                        setReviewMode('normal');
                        setCompareDeviceFilter('all');
                        onChangeBaseVersion?.(null);
                        setOnlyIssues(false);
                        setFind('');
                      }}
                    >
                      清除筛选
                    </DropdownMenuItem>
                  )}
                </DropdownMenuContent>
              </DropdownMenu>
            )}
          </div>
          {activeListImpacts.length > 0 && (() => {
            const topLabel = listChangeLabel(activeListImpacts);
            const pendingImpacts = activeListImpacts.filter((it) => !it.accepted && !it.requoteSent);
            const displayCount = topLabel === '清单有改' ? pendingImpacts.length : activeListImpacts.length;
            const isAmber = topLabel === '清单有改';
            return (
              <button
                type="button"
                className={`h-7 rounded-md border px-2 text-xs font-medium tabular-nums transition-colors ${
                  isAmber
                    ? onlyListChanged
                      ? 'border-m-pending-border bg-m-pending-bg text-m-pending'
                      : 'border-m-pending-border bg-m-pending-bg text-m-pending hover:bg-m-pending-bg/80'
                    : onlyListChanged
                      ? 'border-slate-400 bg-slate-100 text-slate-900'
                      : 'border-slate-200 bg-slate-50 text-slate-600 hover:bg-slate-100'
                }`}
                aria-pressed={onlyListChanged}
                title={`筛选受现行清单 V${activeListVersionNo} 影响的 ${activeListImpacts.length} 项设备`}
                onClick={() => {
                  const next = !onlyListChanged;
                  if (next) {
                    setReviewMode('listChanges');
                    onChangeBaseVersion?.(null);
                  } else {
                    setReviewMode('normal');
                  }
                }}
              >
                {topLabel} ({displayCount})
              </button>
            );
          })()}
          {Boolean(diff) && (
            <button
              type="button"
              className={`quote-todo-filter ${diff && diff.totalChangeCount > 0 ? 'quote-change-filter' : ''}`}
              aria-pressed={onlyChanged}
              title="切换厂家报价版本对照模式（保留上级定位，不重算整单总价）"
              onClick={toggleQuoteCompare}
            >
              {onlyChanged ? '本版变化 ✓' : '本版变化'}
            </button>
          )}
          {agreement && (
            <button
              className="quote-todo-filter"
              type="button"
              onClick={() => setOnlyIssues((v) => !v)}
              aria-pressed={onlyIssues}
              title={onlyIssues ? '显示全部设备' : '只看有待办的设备'}
            >
              {onlyIssues ? '仅看待办 ✓' : '只看待办'}
            </button>
          )}
          {(canViewPrice || Boolean(techFields) || technical.length > 0) && (
            <button
              type="button"
              className="h-7 border border-slate-200 bg-white"
              aria-expanded={onlyChanged ? compareTab === 'terms' : termsOpen}
              title={
                onlyChanged
                  ? '切换到条款变化对照'
                  : canViewPrice
                    ? '展开或收起商务与技术条款'
                    : '展开或收起技术协议通用条款'
              }
              onClick={() => {
                if (onlyChanged) {
                  setCompareTab(compareTab === 'terms' ? 'devices' : 'terms');
                } else {
                  setTermsOpen((v) => !v);
                }
              }}
            >
              {canViewPrice ? '条款' : '技术条款'}
              {termsTaskCount > 0 && <span className="font-medium text-m-pending">{termsTaskCount}</span>}
              <ChevronDown size={13} className="text-slate-400" />
            </button>
          )}
        </div>
      </div>
      {canViewPrice && onlyChanged && diff && (
        <VersionCompareBar
          currentVersionNo={viewingVersion.supplierVersionNo}
          diff={diff}
          activeTab={compareTab}
          onTabChange={setCompareTab}
          onChangeBaseVersion={(id) => onChangeBaseVersion?.(id)}
          onExit={exitQuoteCompare}
          onJumpToLine={jumpToCompareLine}
          onJumpToRemoved={jumpToRemoved}
        />
      )}
      {canViewPrice && integrityHold && (
        <div
          role="alert"
          className="rounded-md border border-m-danger-border bg-m-danger-bg px-3 py-2 text-xs text-m-danger"
        >
          <strong className="font-semibold">整单待核　</strong>
          <span>{integrityHold}</span>
        </div>
      )}

      {!onlyChanged && termsOpen && (
        <div className="flex flex-wrap items-center gap-2 text-xs text-slate-600">
          {canViewPrice && quoteAddons.hasAddons && quoteAddons.hostMinor && quoteAddons.addonMinor && (() => {
            const sumMinor = (BigInt(quoteAddons.hostMinor) + BigInt(quoteAddons.addonMinor)).toString();
            const sumSuffix =
              quote.amount != null && sumMinor === quote.amount
                ? ` = ${money(quote.amount)}`
                : `（小计 ${money(sumMinor)}）`;
            return (
              <span
                className="rounded border border-slate-200 bg-slate-50 px-1.5 py-0 text-xs font-normal text-slate-600 tabular-nums"
                title={`主项 ${money(quoteAddons.hostMinor)} + ${quoteAddons.addonLabel} ${money(quoteAddons.addonMinor)}${sumSuffix}`}
              >
                主项 {money(quoteAddons.hostMinor)} + {quoteAddons.addonLabel} {money(quoteAddons.addonMinor)}
              </span>
            );
          })()}
          {viewingVersion.quoteDate ? (
            <span
              className="rounded border border-slate-200 bg-slate-50 px-1.5 py-0 text-xs font-normal text-slate-600 tabular-nums"
              title="报价单落款日期"
            >
              {canViewPrice ? '报价' : '回函'} {viewingVersion.quoteDate}
            </span>
          ) : canViewPrice ? (
            <span
              className="rounded border border-m-pending-border bg-m-pending-bg px-1.5 py-0 text-xs font-normal text-m-pending"
              title="未填写报价日期，可在「更多 → 更正本版」中补充"
            >
              报价日未注明
            </span>
          ) : null}
        </div>
      )}
      {!onlyChanged && termsOpen && (() => {
        const commercialHeader = {
          taxLabel: tax,
          paymentTerms: terms?.paymentTerms,
          deliveryTerms: viewingVersion.deliveryTerms,
          freight: terms?.freight,
          installation: terms?.installation,
          warranty: terms?.warranty,
        };
        const renderedTechIds = agreement?.active
          ? agreement.boundQuoteFieldIds('technical')
          : new Set<string>();
        const unlinkedTechnical = technical.filter(
          (t) => !t.context?.fieldId || !renderedTechIds.has(t.context.fieldId),
        );
        const removedCommercialTerms =
          diff?.commercialDiffs.filter((t) => t.status === 'removed') ?? [];
        const removedTechnicalTerms =
          diff?.technicalTermDiffs.filter((t) => t.status === 'removed') ?? [];
        const hasTechBlock = Boolean(
          (agreement?.active && (techFields || unlinkedTechnical.length > 0)) ||
            (canViewPrice && removedTechnicalTerms.length > 0),
        );
        const liveCommercialFields =
          agreement?.commercialFields ??
          (viewingVersion.snapshotFields ?? []).filter(
            (f) => !f.lineId && f.quoteSection === 'commercial',
          );
        const showRemarks = Boolean(
          terms?.remarks && !isRemarksCoveredByCommercialFields(terms.remarks, liveCommercialFields),
        );

        if (!canViewPrice) {
          if (!hasTechBlock) return null;
          return (
            <div className="quote-panel-card quote-wide" data-section="technical-only">
              <div className="quote-tech-general" data-section="technical">
                <h4 className="quote-tech-general-title">技术协议通用条款</h4>
                {techFields}
                {unlinkedTechnical.length > 0 && (
                  <EquipmentIssues tasks={unlinkedTechnical} desk={agreement!} />
                )}
              </div>
            </div>
          );
        }

        if (agreement?.active) {
          const commercialPanel = agreement.quoteFields('commercial', commercialHeader);
          const renderedCommercialIds = agreement.boundQuoteFieldIds('commercial');
          const unlinkedCommercial = commercial.filter(
            (t) => !t.context?.fieldId || !renderedCommercialIds.has(t.context.fieldId),
          );
          return (
            <div className="quote-panel-card quote-wide" data-section="commercial-and-technical">
              {commercialPanel}
              {unlinkedCommercial.length > 0 && (
                <EquipmentIssues tasks={unlinkedCommercial} desk={agreement} />
              )}
              {showRemarks && (
                <div className="quote-remarks">
                  <OneLine text={terms!.remarks!} />
                </div>
              )}
              {diff && (
                <UnmentionedTermsFooter
                  items={removedCommercialTerms}
                  previousVersionNo={diff.previousVersionNo}
                />
              )}
              {hasTechBlock && (
                <div className="quote-tech-general" data-section="technical">
                  <h4 className="quote-tech-general-title">技术协议通用条款</h4>
                  {techFields}
                  {unlinkedTechnical.length > 0 && (
                    <EquipmentIssues tasks={unlinkedTechnical} desk={agreement} />
                  )}
                  {diff && (
                    <UnmentionedTermsFooter
                      items={removedTechnicalTerms}
                      previousVersionNo={diff.previousVersionNo}
                    />
                  )}
                </div>
              )}
            </div>
          );
        }
        const fallbackColumns = buildUnifiedCommercialColumns({
          fields: [],
          ...commercialHeader,
        });
        return (
          <div className="quote-panel-card" data-section="commercial">
            <div className="quote-terms">
              {fallbackColumns.map((col) => (
                <section key={col.key}>
                  <h4>{col.title}</h4>
                  <dl>
                    {col.fallbackRows.map((row) => (
                      <div key={row.key}>
                        <dt>
                          {row.label}
                          <FieldMark
                            change={diff?.commercialDiffs.find(
                              (f) => f.legacyKey === row.key || f.key === row.key,
                            )}
                          />
                        </dt>
                        <dd>{row.value || <span className="quote-blank">未注明</span>}</dd>
                      </div>
                    ))}
                  </dl>
                </section>
              ))}
            </div>
            {showRemarks && (
              <div className="quote-remarks">
                <OneLine text={terms!.remarks!} />
              </div>
            )}
            {diff && (
              <UnmentionedTermsFooter
                items={removedCommercialTerms}
                previousVersionNo={diff.previousVersionNo}
              />
            )}
          </div>
        );
      })()}
      {canViewPrice && hasCoverDiff && (
        <div className="flex flex-wrap gap-2 rounded-md border border-m-pending-border bg-m-pending-bg px-3 py-2 text-xs text-m-pending">
          <span>
            原单与明细不符，明细合计{' '}
            {formatYuanClean(
              viewingVersion.computedLinesTotalMinor ?? null,
              viewingVersion.minorUnit,
              viewingVersion.currency,
            )}
          </span>
        </div>
      )}
      {other.length > 0 && agreement?.active && (
        <details className="whole-review">
          <summary>
            整单待办 {other.length} · {taskTitleText(other[0])}
          </summary>
          <EquipmentIssues tasks={other} desk={agreement} />
        </details>
      )}
      {onlyChanged && diff && compareTab === 'terms' ? (
        <TermDiffPanel
          currentVersionNo={viewingVersion.supplierVersionNo}
          diff={diff}
          docs={sources}
          onPreviewDoc={setFilePreview}
        />
      ) : onlyChanged && diff && compareTab === 'files' ? (
        <FileDiffPanel diff={diff} onPreviewDoc={setFilePreview} />
      ) : (
        /* 与设备清单共用一台一行，资料格在同一行内跨列。 */
        <div className="overflow-x-auto rounded-lg border border-slate-200 bg-white">
          <table
            className="supplier-quote-table offer-tree"
            aria-label="报价设备与技术资料"
          >
            <thead>
              <tr>
                <th>编号</th>
                <th className="eq-number">采购编号</th>
                <th>设备名称</th>
                <th>厂家型号</th>
                <th>数量</th>
                {canViewPrice && (
                  <th className="text-right">
                    <span className="quote-price">
                      <span>{quoteAddons.hasAddons ? '主项' : '合价'}</span>
                      <span>
                        <span className="eq-code-inline"> / </span>
                        {onlyDevicesCompare && diff
                          ? `较 ${formatVersionTag(diff.previousVersionNo)}`
                          : quoteAddons.hasAddons
                            ? '含配合计'
                            : '单价'}
                      </span>
                    </span>
                  </th>
                )}
                <th className="text-center">{agreement ? '待办' : '偏差'}</th>
              </tr>
            </thead>
            <tbody>
              {visibleMainNodes.map(renderNode)}
              {!visibleMainNodes.length && (
                <tr className="eq-included-parts">
                  <td colSpan={canViewPrice ? 7 : 6}>
                    {onlyDevicesCompare && !changed.size
                      ? compareDeviceFilter !== 'all'
                        ? '当前子筛选下没有变化的设备行'
                        : '较该基准版本没有新增或修改的设备行'
                      : '没有匹配的设备'}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
          {diff && (
            <RemovedLines
              diff={diff}
              onlyChanged={onlyDevicesCompare}
              searchTerm={find}
              sectionId={uid + 'removed-lines'}
              key={`${diff.previousVersionId}:${String(onlyDevicesCompare)}`}
            />
          )}
        </div>
      )}
    </div>
  );
}
