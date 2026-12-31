import { formatRoundVersion, versionSourceHint } from '@shared/version-format';
import { originalQuote } from '@shared/quote-coverage';
import {
  describePanoramaPrice,
  summarizeComparisonColumn,
  type ComparisonPopupFocusTarget,
} from './comparison-helpers';
import { getComparisonReviews, getProjectReviewTasks } from '../../api/sourcing';
import { matchesName } from '@client/src/utils/name-search';
import { createPortal } from 'react-dom';
import { PaneControls, useExpandedPane } from './PaneControls';
import { expandAncestorsForTarget } from '@client/src/components/pane-controls-helpers';
import { Awards } from './Awards';
import { classOf } from '@shared/requirements-grid';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { ComparisonZoom, captureViewportAnchor, createZoom, type AnchorSnapshot } from './ComparisonZoom';
import { RemoveVendorButton, UnifiedComparisonTable } from './UnifiedComparisonTable';
import { toast } from 'sonner';
import { Button } from '@client/src/components/ui/button';
import { Input } from '@client/src/components/ui/input';
import { Popover, PopoverTrigger, PopoverContent } from '@client/src/components/ui/popover';
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@client/src/components/ui/dialog';
import {
  DropdownMenu,
  DropdownMenuItem,
  DropdownMenuContent,
  DropdownMenuTrigger,
  DropdownMenuSeparator,
} from '@client/src/components/ui/dropdown-menu';
import {
  Users,
  Plus,
  Download,
  Eye,
  EyeOff,
  GripVertical,
  Search,
  Printer,
  ArrowDown,
  ArrowUp,
  MoreHorizontal,
  Check,
  ChevronDown,
  X,
  Lock,
  Scale,
} from 'lucide-react';
import * as api from '@client/src/api';
import {
  extractApiErrorMessage,
  formatYuanClean,
  getCurrencyMinorUnit,
} from '@client/src/utils/format';
import type {
  ComparisonColumnView,
  DocumentDto,
  ComparisonEvaluationResponse,
  ComparisonMatrixRow,
  ProjectItemDto,
  PackageDto,
} from '@shared/api.interface';
import {
  canReuseEvaluation,
  matchesOfferedUnion,
  findPeers,
  supplierScope,
  indexCoverage,
  resolveMatrixInit,
  type MatrixSeed,
  type VendorCoverage,
} from './coverage';
import { readIntegrityHold } from './quote-origin';
import './comparison-toolbar.css';

interface Props {
  documents: DocumentDto[];
  tools?: HTMLDivElement | null;
  projectId: string;
  currency: string;
  packages: PackageDto[];
  items: ProjectItemDto[];
  seed?: MatrixSeed;
  active: boolean;
  initialPackageId?: string;
  viewer: string;
  canWrite?: boolean;
  canViewPrice?: boolean;
  initialItems?: string[];
  lockTarget?: string;
  onAdjust: (ids: string[]) => void;
  resetTarget: () => void;
  onOpenFollow?: () => void;
  onSource: (
    c: ComparisonColumnView,
    docId?: string | null,
    ref?: string | null,
    focusLineId?: string,
    exclusion?: string,
    focus?: ComparisonPopupFocusTarget,
  ) => void;
}

const option = 'block min-h-11 w-full rounded px-3 py-2 text-left hover:bg-zinc-100';
const control =
  'inline-flex items-center justify-center h-8 rounded-md border border-zinc-200 bg-white px-2.5 text-xs text-zinc-700 hover:bg-zinc-50';
const blank = 'py-10 text-center text-sm text-zinc-500';

export function QuoteMatrix(props: Props) {
  // 与全量比价底表并行预热全项目待办，避免表格挂载后再串行等待
  useQuery({
    queryKey: ['review-tasks', props.projectId, 'global'],
    queryFn: () => getProjectReviewTasks(props.projectId),
    enabled: props.active,
    retry: false,
  });
  const query = useQuery({
    queryKey: ['comparison-eval-union', props.projectId, 'project-coverage', props.currency],
    queryFn: () =>
      api.evaluation.evaluateComparison(props.projectId, {
        scopeMode: 'custom_items',
        columns: [],
        selectedLines: [],
        comparisonCurrency: props.currency,
        minorUnit: getCurrencyMinorUnit(props.currency),
      }),
    enabled: props.active,
  });
  if (query.isError)
    return (
      <div className={blank}>
        {extractApiErrorMessage(query.error, '读取报价失败')}
        <button type="button" className={control} onClick={() => void query.refetch()}>
          重试
        </button>
      </div>
    );
  if (!query.data) return <div className={blank}>正在核对各厂最新报价…</div>;
  return <CoverageTable {...props} data={query.data} loading={query.isFetching} />;
}

function compactMoney(value: string | null | undefined, col: ComparisonColumnView): string {
  return formatYuanClean(value, col.minorUnit, col.currency);
}

const panoramaPriceInfo = describePanoramaPrice;

export function CoverageTable({
  documents,
  tools,
  data,
  active,
  viewer,
  canWrite: propCanWrite = true,
  canViewPrice: propCanViewPrice = true,
  initialPackageId,
  initialItems,
  lockTarget,
  onAdjust,
  resetTarget,
  seed,
  projectId,
  currency,
  items,
  packages,
  onOpenFollow,
  onSource,
  loading,
}: Props & { data: ComparisonEvaluationResponse; loading: boolean }) {
  const canViewPrice = data.canViewPrice !== false && propCanViewPrice;
  const canWrite = data.canWrite !== false && propCanWrite;
  const canLock = canWrite && canViewPrice;
  const rows = useMemo(
    () => data.targetItems.filter((r) => !r.contextOnly && r.itemKind === 'demand'),
    [data],
  );
  const { vendors, count: projectCount } = useMemo(
    () => indexCoverage(rows, data.columns, canViewPrice),
    [rows, data.columns, canViewPrice],
  );

  const [locking, setLocking] = useState(Boolean(lockTarget));
  const [lockItemIds, setLockItemIds] = useState<string[] | null>(null);
  const [lockConfirmIds, setLockConfirmIds] = useState<string[] | null>(null);

  const isDefaultFreeMode =
    (!seed || seed.mode === 'empty') && !initialPackageId && !initialItems?.length;
  const cmpStateKey = `miaoda:cmp-state:${projectId}`;
  const [initState] = useState(() => {
    const base = resolveMatrixInit(seed, initialPackageId, initialItems);
    if (!isDefaultFreeMode) return { ...base, customIds: [] as string[] };
    const vendorIds = new Set(vendors.map((v) => v.id));
    try {
      const raw = window.sessionStorage.getItem(cmpStateKey);
      if (raw) {
        const saved = JSON.parse(raw) as {
          manual?: string[] | null;
          anchorId?: string;
          group?: string;
          customIds?: string[];
        };
        const safeManual = Array.isArray(saved.manual)
          ? saved.manual.filter((id) => vendorIds.has(id))
          : saved.manual === null
            ? null
            : [];
        const safeAnchor =
          typeof saved.anchorId === 'string' && vendorIds.has(saved.anchorId)
            ? saved.anchorId
            : '';
        return {
          manual: safeManual,
          anchorId: safeAnchor,
          group: typeof saved.group === 'string' ? saved.group : '',
          onlyPicked: false,
          customIds: Array.isArray(saved.customIds) ? saved.customIds : [],
        };
      }
    } catch {
      // ignore storage read errors
    }
    return {
      ...base,
      manual: vendors.slice(0, 4).map((v) => v.id),
      customIds: [] as string[],
    };
  });
  const [manual, setManual] = useState<string[] | null>(initState.manual);
  const [anchorId, setAnchor] = useState(initState.anchorId);
  const preMatchManualRef = useRef<string[] | null>(
    seed?.mode === 'match' ? [seed.id] : null,
  );
  const [gap, setGap] = useState(-1);
  const [group, setGroup] = useState(initState.group);
  useEffect(() => {
    if (initialPackageId) {
      setGroup('p:' + initialPackageId);
      setManual(null);
    }
  }, [initialPackageId]);
  const [picked, setPicked] = useState<string[]>(initialItems ?? []);
  const [onlyPicked, setOnlyPicked] = useState(initState.onlyPicked);
  const [search, setSearch] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedSearch(search), 300);
    return () => window.clearTimeout(timer);
  }, [search]);
  const [picker, setPicker] = useState(false);
  const [query, setQuery] = useState('');
  const [zoom] = useState(() => createZoom(false));
  const [tiny, setTiny] = useState(false);
  const [full, setFull] = useState(false);
  const [compactSpecs, setCompactSpecs] = useState(false);
  const [scopeQuery, setScopeQuery] = useState('');
  const [scopeOpen, setScopeOpen] = useState(false);
  const [customIds, setCustomIds] = useState<string[]>(initState.customIds);
  useEffect(() => {
    if (!isDefaultFreeMode) return;
    try {
      window.sessionStorage.setItem(
        cmpStateKey,
        JSON.stringify({ manual, anchorId, group, customIds }),
      );
    } catch {
      // ignore storage quota errors
    }
  }, [isDefaultFreeMode, cmpStateKey, manual, anchorId, group, customIds]);
  const [scopeDraft, setScopeDraft] = useState<string[]>([]);
  const [quickScope, setQuickScope] = useState(false);
  const [onlyChecked, setOnlyChecked] = useState(false);
  const [statsOpen, setStatsOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [draggingId, setDraggingId] = useState<string | null>(null);

  const scroller = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const prePanoramaAnchorRef = useRef<AnchorSnapshot | null>(null);
  const [collapsedParents, setCollapsedParents] = useState<string[]>([]);
  const seenParentIdsRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    const newParents: string[] = [];
    for (const r of rows) {
      if (r.parentId && !seenParentIdsRef.current.has(r.parentId)) {
        seenParentIdsRef.current.add(r.parentId);
        newParents.push(r.parentId);
      }
    }
    if (newParents.length > 0) {
      setCollapsedParents((prev) => [...new Set([...prev, ...newParents])]);
    }
  }, [rows]);

  const anchor = vendors.find((v) => v.id === anchorId);
  const peers = useMemo(() => (anchor ? findPeers(anchor, vendors) : []), [anchor, vendors]);
  const overlap = new Map(peers.map((p) => [p.vendor.id, p.common]));
  const auto = anchor ? [anchor, ...peers.map((p) => p.vendor)] : [];
  const activeRows = rows.filter((row) => !row.inactive);
  const classes = new Map(items.map((i) => [i.id, classOf(i.tags)]));
  const categoryNames = [
    ...new Set(rows.map((r) => r.categoryPath).filter((s): s is string => Boolean(s))),
  ];
  const pkg = packages.find((p) => 'p:' + p.id === group);
  const choices = scopeOpen && !quickScope ? activeRows.filter(r =>
    (!onlyChecked || scopeDraft.includes(r.projectItemId)) &&
    matchesName(scopeQuery, r.itemCode, r.itemCode.split('-').slice(3).join('-'), r.name, r.modelSpec, r.categoryPath),
  ) : [];
  const custom = group === 'custom';
  const fixed = custom || onlyPicked || group.includes(':') || group === 'project';
  const candidates = (fixed && !onlyPicked ? activeRows : rows).filter((r) =>
    onlyPicked
      ? picked.includes(r.projectItemId)
      : custom ? customIds.includes(r.projectItemId)
      : !fixed ||
        group === 'project' ||
        (pkg
          ? pkg.itemIds.includes(r.projectItemId)
          : group.startsWith('k:')
            ? 'k:' + classes.get(r.projectItemId) === group
            : 'c:' + r.categoryPath === group),
  );
  const selected =
    manual === null
      ? anchor
        ? auto
        : onlyPicked || custom || group.includes(':')
          ? vendors
              .map((v) => ({ v, hits: candidates.filter((r) => v.items.has(r.projectItemId)).length }))
              .filter((o) => o.hits > 0)
              .sort((a, b) => b.hits - a.hits)
              .map((o) => o.v)
          : []
      : manual.flatMap((id) => vendors.filter((v) => v.id === id));
  const selectedIds = selected.map((v) => v.id);
  const all = vendors.length > 0 && selected.length === vendors.length;
  const { rows: base, count } = supplierScope(
    candidates,
    selected,
    fixed ? 'equipment' : group === 'common' || group === 'deviation' ? group : 'union',
    !onlyPicked && group === 'anchor' ? anchor : undefined,
  );
  const n = (r: ComparisonMatrixRow) => count.get(r.projectItemId) ?? 0;
  const scopedRows = gap < 0 ? base : base.filter((r) => Math.min(n(r), 2) === gap);
  const defaultScope = !onlyPicked && !group && gap < 0;
  const visible = search.trim()
    ? scopedRows.filter((row) => matchesName(search, row.itemCode, row.name, row.modelSpec))
    : scopedRows;
  const options = anchor ? [...auto, ...vendors.filter((v) => !auto.includes(v))] : vendors;

  const resetScroll = () => scroller.current?.scrollTo({ left: 0, top: 0 });
  const clearScope = () => {
    setSearch('');
    setSearchOpen(false);
    setGap(-1);
    setGroup('');
    setPicked([]);
    setOnlyPicked(false);
    resetScroll();
  };
  const match = (id: string) => {
    resetScroll();
    if (anchorId === id) {
      setAnchor('');
      const restore = preMatchManualRef.current;
      preMatchManualRef.current = null;
      setManual(restore && restore.length > 0 ? restore : [id]);
      if (group === 'anchor') setGroup('');
      setPicker(false);
      setQuery('');
      return;
    }
    if (!anchorId) {
      preMatchManualRef.current = selectedIds.length > 0 ? selectedIds : [id];
    }
    setManual(null);
    setAnchor(id);
    if (!onlyPicked && (!group || group === 'anchor')) {
      setGroup('anchor');
    }
    setPicker(false);
    setQuery('');
  };
  // null 表示按基准/范围自动选厂，空数组表示未选厂家（默认空态或已清空）。
  const removeVendor = (id: string) => {
    const next = selectedIds.filter((selectedId) => selectedId !== id);
    setManual(next);
    if (next.length === 0) setTiny(false);
    if (id === anchorId) {
      // 移除同报基准后仍保留用户指定的「只看该厂所报」设备。
      if (group === 'anchor') {
        setCustomIds(activeRows.filter((row) => anchor?.items.has(row.projectItemId)).map((row) => row.projectItemId));
        setGroup('custom');
      }
      setAnchor('');
      preMatchManualRef.current = null;
    }
  };
  const toggle = (id: string) => {
    if (selectedIds.includes(id)) removeVendor(id);
    else setManual([...selectedIds, id]);
    resetScroll();
  };

  // 全景和缩放密度完全解耦：进入全景不改 zoom，返回明细保留密度与跨布局语义锚点（按设备/厂家业务身份定位）
  const enterPanorama = () => {
    const el = scroller.current;
    if (el) {
      prePanoramaAnchorRef.current = captureViewportAnchor(
        el,
        zoom.getLayout().step,
        false,
        selected.map((v) => v.id),
      );
    }
    setTiny(true);
  };

  const exitPanorama = (itemId?: string, vendorId?: string) => {
    if (vendorId && itemId) {
      prePanoramaAnchorRef.current = null;
      zoom.scheduleAnchor(null);
      setCollapsedParents((prev) => expandAncestorsForTarget(prev, itemId, rows));
      setTiny(false);
      requestAnimationFrame(() => {
        const current = scroller.current;
        if (!current) return;
        const target = current.querySelector<HTMLElement>(
          `[data-cell-key="${CSS.escape(`${itemId}::${vendorId}`)}"]`,
        );
        target?.scrollIntoView({ block: 'center', inline: 'center' });
      });
      return;
    }
    if (vendorId) {
      prePanoramaAnchorRef.current = null;
      zoom.scheduleAnchor({
        continuous: false,
        prevScrollLeft: 0,
        prevStep: zoom.getLayout().step,
        anchorColumnId: vendorId,
        anchorAttr: null,
        anchorValue: null,
        offsetFromHead: 0,
        capturedAt: Date.now(),
      });
      setTiny(false);
      return;
    }
    zoom.scheduleAnchor(prePanoramaAnchorRef.current);
    prePanoramaAnchorRef.current = null;
    setTiny(false);
  };

  // 支持 '/' 快捷键原地展开设备搜索
  useEffect(() => {
    if (!active || locking) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== '/' || e.ctrlKey || e.metaKey || e.altKey) return;
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }
      if (document.querySelector('[data-slot="dialog-content"][data-state="open"]')) return;
      e.preventDefault();
      setSearchOpen(true);
      requestAnimationFrame(() => searchInputRef.current?.focus());
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [active, locking]);

  const filterNames = ['无人报', '仅 1 家', '至少 2 家'];
  const cols = selected.flatMap((v) => v.columns);
  const scopeTitle = onlyPicked
    ? '所选设备'
    : custom ? '自选'
    : group === 'project'
      ? '项目全部设备'
      : group === 'common'
        ? '共同报价'
        : group === 'deviation'
          ? '有偏差或待澄清'
          : group === 'anchor'
            ? anchor?.name || '锚定厂家'
            : pkg?.name || group.slice(2) || '范围';
  const scopeCount = scopedRows.length;
  const coverageCounts = [0, 0, 0];
  for (const row of base) coverageCounts[Math.min(n(row), 2)]++;
  const scopeBadgeText = group.startsWith('p:')
    ? '分包'
    : group.startsWith('k:')
      ? '分类'
      : group.startsWith('c:')
        ? '工段'
        : '';
  const selectedVendors = selected;
  const onMoveVendor = (id: string, d: number) => {
    const ids = selectedIds.slice();
    const i = ids.indexOf(id);
    if (i < 0) return;
    ids.splice(i, 1);
    ids.splice(i + d, 0, id);
    setManual(ids);
  };
  const handleDropVendor = (id: string) => {
    if (draggingId) onMoveVendor(draggingId, selectedIds.indexOf(id) - selectedIds.indexOf(draggingId));
    setDraggingId(null);
  };
  const onToggleCompactSpecs = () => {
    setCompactSpecs((prev) => !prev);
    if (tiny) exitPanorama();
  };

  const inputs = cols.map((c) => ({ proposalId: c.proposalId, proposalVersionId: c.proposalVersionId }));
  const debouncedVisible = debouncedSearch.trim()
    ? scopedRows.filter((row) => matchesName(debouncedSearch, row.itemCode, row.name, row.modelSpec))
    : scopedRows;
  const ids = debouncedVisible.map((r) => r.projectItemId);
  const liveUnion = defaultScope && !debouncedSearch.trim() && matchesOfferedUnion(cols, ids, data.targetItems);
  const hasScope = !!inputs.length && (liveUnion || !!ids.length);
  const request = {
    ...(liveUnion
      ? { scopeMode: 'selected_union' as const }
      : { scopeMode: 'custom_items' as const, customItemIds: ids }),
    columns: inputs,
    selectedLines: [],
    comparisonCurrency: currency,
    minorUnit: getCurrencyMinorUnit(currency),
  };
  const sameScope = canReuseEvaluation(data.columns, cols, ids, ids.length === rows.length && !debouncedSearch.trim());
  const scoped = useQuery({
    queryKey: ['comparison-eval-union', projectId, 'matrix', request],
    queryFn: () => api.evaluation.evaluateComparison(projectId, request),
    enabled: active && !sameScope && hasScope && !loading,
    placeholderData: keepPreviousData,
  });
  const sums = sameScope ? data : scoped.data;
  const panoramaVersionIds = useMemo(
    () => [...new Set(selected.flatMap((v) => v.columns.map((c) => c.proposalVersionId)))].sort(),
    [selected],
  );
  const panoramaReviews = useQuery({
    queryKey: ['comparison-reviews', projectId, viewer, panoramaVersionIds],
    queryFn: () => getComparisonReviews(projectId, panoramaVersionIds),
    enabled: active && !compactSpecs && panoramaVersionIds.length > 0,
    retry: false,
  });
  const lowByItem = useMemo(
    () => new Map(sums?.targetItems.map((r) => [r.projectItemId, r.lowestVersionIds ?? []])),
    [sums],
  );

  const [isExporting, setExporting] = useState(false);
  const onExportExcel = async () => {
    setExporting(true);
    try {
      await api.reporting.downloadLiveComparisonExcel(projectId, {
        ...request, title: '并排比价表',
        ledgerScope: defaultScope && !debouncedSearch.trim() ? 'full' : 'selection',
      });
    } catch (err) {
      toast.error(extractApiErrorMessage(err, '导出失败'));
    } finally {
      setExporting(false);
    }
  };
  const onPrint = () => window.print();

  const toggleFull = (next: boolean) => {
    zoom.preserveAnchor();
    setFull(next);
  };
  const pane = useExpandedPane(full && active && !locking, toggleFull);
  useEffect(() => {
    if (!active || locking) setFull(false);
  }, [active, locking]);

  const chooseGroup = (value: string) => {
    // 清除设备范围时保留用户已选的厂家与排序
    if (
      (!value || value === 'custom') &&
      manual === null &&
      !anchor &&
      selected.length > 0 &&
      (group.includes(':') || onlyPicked || custom)
    ) {
      setManual(selectedIds);
    }
    // 尚未选厂时，按分包/工段/分类/自选设备筛选会自动带出对应已报价厂家
    const shouldAutoMatch =
      selected.length === 0 && (value === 'custom' || value.includes(':'));
    clearScope();
    if (shouldAutoMatch) setManual(null);
    setGroup(value);
    setScopeOpen(false);
  };

  const openLockConfirm = (targetIds: string[]) => {
    setLockConfirmIds(targetIds);
  };

  const confirmEnterLock = () => {
    if (!lockConfirmIds) return;
    setLockItemIds(lockConfirmIds);
    setLockConfirmIds(null);
    setLocking(true);
  };

  const lockConfirmItems = useMemo(() => {
    if (!lockConfirmIds) return [];
    const set = new Set(lockConfirmIds);
    return items.filter((i) => set.has(i.id));
  }, [lockConfirmIds, items]);

  if (locking) {
    const effectiveLockIds = lockItemIds ?? ids;
    return (
      <Awards
        adjust={onAdjust}
        rows={data.targetItems}
        viewer={viewer}
        projectId={projectId}
        columns={
          lockTarget
            ? data.columns.filter((c) => c.invitationId === lockTarget)
            : selected.flatMap((v) => v.columns)
        }
        items={items.filter((i) => lockTarget || effectiveLockIds.includes(i.id))}
        allItems={items}
        close={() => {
          setLocking(false);
          setLockItemIds(null);
          resetTarget();
        }}
      />
    );
  }

  const searchExpanded = searchOpen || Boolean(search);
  const hasPicked = picked.length > 0;
  const togglePickedFilter = () => {
    const nextOnly = !onlyPicked;
    setOnlyPicked(nextOnly);
    if (nextOnly && selected.length === 0) setManual(null);
    setGap(-1);
    resetScroll();
  };
  const clearPicked = () => {
    setPicked([]);
    setOnlyPicked(false);
    resetScroll();
  };
  const scopeFailed = !sameScope && scoped.isError;
  const searchPending = search !== debouncedSearch;
  const exportDisabled = loading || searchPending || scoped.isFetching || scopeFailed || !sums || isExporting || !hasScope;
  const exportDisabledReason = loading || searchPending || scoped.isFetching
    ? '比价数据更新中'
    : !hasScope
      ? '当前无可导出的报价范围'
      : scopeFailed || !sums
        ? '请先重新加载比价数据'
        : undefined;

  const renderUnifiedToolbar = (isFullscreenBar: boolean) => (
    <div
      className={isFullscreenBar ? 'cmp-bar-full no-print' : 'cmp-bar-inline no-print'}
      data-has-picked={hasPicked ? 'true' : 'false'}
      data-search-open={searchExpanded ? 'true' : 'false'}
    >
      {/* 左侧聚合条件区：范围 · 厂家 · 搜索 · 统计即筛选 · (选中设备时) 批量动作 */}
      <div className="cmp-bar-left">
        {/* 1. 范围选择 */}
        <Popover
          open={scopeOpen}
          onOpenChange={(open) => {
            setScopeOpen(open);
            if (open) {
              const previous = onlyPicked ? picked : custom ? customIds : picked;
              setScopeDraft(activeRows.filter(r => previous.includes(r.projectItemId)).map(r => r.projectItemId));
              setQuickScope(false);
              setOnlyChecked(false);
              setScopeQuery('');
            }
          }}
        >
          <PopoverTrigger asChild>
            <button
              type="button"
              className={`cmp-scope-btn inline-flex items-center gap-1 rounded-md border font-medium transition-colors shrink-0 ${
                defaultScope
                  ? 'border-slate-200 bg-white text-slate-800 hover:border-m-accent-border hover:bg-m-accent-bg hover:text-[var(--m-graphite-dark)]'
                  : 'border-m-accent-border bg-m-accent-bg text-[var(--m-graphite-dark)] hover:bg-m-accent-bg/70'
              }`}
              title={`设备范围：${defaultScope ? '厂家报价范围' : scopeTitle}（${scopeCount} 项）`}
            >
              {scopeBadgeText && (
                <span className="cmp-scope-kind px-1 py-0 rounded bg-m-accent-bg/80 text-m-accent text-xs font-medium shrink-0">
                  {scopeBadgeText}
                </span>
              )}
              <span className="truncate">{scopeTitle}</span>
              <span className="cmp-scope-count text-xs text-slate-500 tabular-nums shrink-0">
                · {scopeCount}项
              </span>
              <ChevronDown className="w-3.5 h-3.5 text-slate-400 shrink-0" />
            </button>
          </PopoverTrigger>
          <PopoverContent align="start" aria-label="选择比价设备"
            onOpenAutoFocus={e => e.preventDefault()}
            className="w-[min(408px,94vw)] max-h-[min(70dvh,580px,var(--radix-popover-content-available-height))] flex flex-col p-0 bg-white border-zinc-200 overflow-hidden">
            <div className="flex shrink-0 items-center gap-4 border-b px-3 text-sm">
              {[false, true].map(quick => (
                <button key={String(quick)} type="button" aria-pressed={quickScope === quick}
                  className="min-h-11 border-b-2 border-transparent text-zinc-500 aria-pressed:border-zinc-900 aria-pressed:font-semibold aria-pressed:text-zinc-950"
                  onClick={() => {setQuickScope(quick);setScopeQuery('')}}>
                  {quick ? '快捷范围' : '自选设备'}
                </button>
              ))}
              {!quickScope && <span className="ml-auto text-xs text-zinc-600 tabular-nums">已选 {scopeDraft.length} 项</span>}
            </div>
            {!quickScope ? (
              <>
                <div className="shrink-0 border-b px-3 pt-3 text-xs">
                  <Input type="search" aria-label="搜索设备" className="h-9 text-sm" placeholder="搜编号、设备或型号"
                    value={scopeQuery} onChange={e=>setScopeQuery(e.target.value)} />
                  <div className="flex items-center gap-4 text-zinc-600">
                    <button type="button" className="min-h-10 hover:underline" disabled={!choices.length || onlyChecked}
                      onClick={()=>setScopeDraft([...new Set([...scopeDraft,...choices.map(r=>r.projectItemId)])])}>
                      全选当前 {choices.length} 项
                    </button>
                    <button type="button" className="min-h-10 hover:underline" disabled={!scopeDraft.length}
                      onClick={()=>{setScopeDraft([]);setOnlyChecked(false)}}>清空</button>
                    <button type="button" className="ml-auto min-h-10 aria-pressed:font-semibold aria-pressed:text-zinc-950"
                      aria-pressed={onlyChecked} onClick={()=>{setOnlyChecked(!onlyChecked);setScopeQuery('')}}>
                      {onlyChecked ? '查看全部' : '只看已选'}
                    </button>
                  </div>
                </div>
                <div key={scopeQuery + String(onlyChecked)} className="min-h-0 flex-auto overflow-y-auto overscroll-contain px-2">
                  {!choices.length && <p className="p-4 text-sm text-zinc-500">{onlyChecked && !scopeDraft.length ? '还没有勾选设备' : '没有匹配的设备'}</p>}
                  {choices.map(r=>{
                    const checked = scopeDraft.includes(r.projectItemId);
                    const code = r.itemCode.split('-').slice(3).join('-') || r.itemCode;
                    return <label key={r.projectItemId} title={r.itemCode}
                      className="flex min-h-11 cursor-pointer items-center gap-2.5 rounded-md px-2 py-1.5 hover:bg-zinc-50 has-[:checked]:bg-zinc-100">
                      <input type="checkbox" className="size-4 shrink-0 accent-zinc-900"
                        aria-label={code + ' ' + r.name} checked={checked}
                        onChange={e=>setScopeDraft(e.target.checked ? [...scopeDraft,r.projectItemId] : scopeDraft.filter(id=>id!==r.projectItemId))}/>
                      <span className="w-14 shrink-0 font-mono text-xs text-zinc-600">{code}</span>
                      <span className="min-w-0 flex-1 text-[13px] leading-5">{r.name.replace(/\s*\n\s*/g, ' · ')}</span>
                      <span className="shrink-0 text-xs tabular-nums text-zinc-500">{n(r) ? n(r)+' 家报' : '未报价'}</span>
                    </label>
                  })}
                </div>
                <div className="flex shrink-0 items-center justify-between gap-4 border-t px-3 py-2">
                  <button type="button" className="min-h-9 px-2 text-sm" onClick={()=>setScopeOpen(false)}>取消</button>
                  <Button size="sm" className="min-h-9" disabled={!scopeDraft.length} onClick={()=>{
                    setCustomIds(scopeDraft);chooseGroup('custom');
                  }}>应用 {scopeDraft.length} 项</Button>
                </div>
              </>
            ) : <>
            <div className="p-2 border-b">
              <Input
                className="h-8 text-xs"
                placeholder="搜工段、分类或分包"
                value={scopeQuery}
                onChange={(e) => setScopeQuery(e.target.value)}
              />
            </div>
            <div className="min-h-0 overflow-auto overscroll-contain p-2 text-xs">
              <button type="button" className={option} onClick={() => chooseGroup('')}>
                全部已报价设备
              </button>
              <button type="button" className={option} onClick={() => chooseGroup('project')}>
                项目全部设备 · {activeRows.length} 项（含未报价）
              </button>
              <button type="button" className={option} onClick={() => chooseGroup('common')}>
                所选厂家共同报价
              </button>
              <button type="button" className={option} onClick={() => chooseGroup('deviation')}>
                有偏差或待澄清
              </button>
              {anchor && (
                <button type="button" className={option} onClick={() => chooseGroup('anchor')}>
                  只看 {anchor.name} 所报
                </button>
              )}
              <details open={scopeQuery ? true : undefined}>
                <summary className="cursor-pointer border-t px-2 py-3 text-zinc-600">按分类、工段或分包</summary>
              {Array.from(new Set(classes.values()))
                .filter((c) => c && matchesName(scopeQuery, c))
                .map((c) => (
                  <button key={c} type="button" className={option} onClick={() => chooseGroup('k:' + c)}>
                    分类 · {c}
                  </button>
                ))}
              {categoryNames
                .filter((c) => matchesName(scopeQuery, c))
                .map((c) => (
                  <button key={c} type="button" className={option} onClick={() => chooseGroup('c:' + c)}>
                    工段 · {c}
                  </button>
                ))}
              {packages
                .filter((p) => matchesName(scopeQuery, p.name, p.code))
                .map((p) => (
                  <button key={p.id} type="button" className={option} onClick={() => chooseGroup('p:' + p.id)}>
                    分包 · {p.name}
                  </button>
                ))}
              </details>
            </div></>}
          </PopoverContent>
        </Popover>

        {!defaultScope && (
          <button
            type="button"
            aria-label="清除设备范围筛选"
            title="恢复厂家报价范围（保留已选厂家）"
            className="cmp-icon-btn cmp-scope-clear"
            onClick={() => chooseGroup('')}
          >
            <X size={13} />
          </button>
        )}

        {/* 2. 厂家选择 */}
        <Popover open={picker} onOpenChange={setPicker}>
          <PopoverTrigger asChild>
            <button
              type="button"
              className="cmp-chip-btn cmp-vendors shrink-0"
              title="选择、排序对比厂家或找同报"
            >
              <Users className="w-3.5 h-3.5 text-zinc-500 shrink-0" />
              <span>厂家</span>
              <span className="px-1 rounded bg-zinc-100 text-zinc-900 font-semibold tabular-nums text-xs">
                {selected.length}
              </span>
              <ChevronDown className="w-3 h-3 text-zinc-500 shrink-0" />
            </button>
          </PopoverTrigger>
          <PopoverContent
            onOpenAutoFocus={(e) => e.preventDefault()}
            align="start"
            className="max-h-[80dvh] overflow-auto w-[min(330px,94vw)] sm:w-[360px] p-0 bg-white border-zinc-200"
          >
            <div className="p-2.5 border-b border-zinc-100 space-y-2">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-semibold text-zinc-900">
                  {selected.length === 0
                    ? `尚未选择厂家（共 ${vendors.length} 家已报价）`
                    : `已选厂家（${selected.length} 家 · 可调左右顺序）`}
                </span>
                <div className="flex items-center gap-2 shrink-0">
                  {selected.length < vendors.length && (
                    <button
                      type="button"
                      className="text-xs text-zinc-600 hover:text-zinc-950 hover:underline"
                      onClick={() => {
                        setManual(vendors.map((v) => v.id));
                        setAnchor('');
                        preMatchManualRef.current = null;
                        if (group === 'anchor') setGroup('');
                        resetScroll();
                      }}
                    >
                      全选 {vendors.length} 家
                    </button>
                  )}
                  {selected.length > 0 && (
                    <button
                      type="button"
                      className="text-xs text-zinc-600 hover:text-zinc-950 hover:underline"
                      onClick={() => {
                        setManual([]);
                        setAnchor('');
                        setTiny(false);
                        preMatchManualRef.current = null;
                        if (group === 'anchor') setGroup('');
                        resetScroll();
                      }}
                    >
                      清空
                    </button>
                  )}
                </div>
              </div>
              {selectedVendors.length === 0 ? (
                <div className="text-xs text-zinc-500 py-1">勾选下方厂家加入比价，或点右侧「找同报」带出同类厂家</div>
              ) : (
                <div className="max-h-[25dvh] overflow-auto space-y-1">
                  {selectedVendors.map((v: VendorCoverage, idx: number) => (
                    <div
                      key={v.id}
                      draggable
                      onDragStart={() => setDraggingId(v.id)}
                      onDragOver={(e: React.DragEvent<HTMLDivElement>) => e.preventDefault()}
                      onDrop={() => handleDropVendor(v.id)}
                      onDragEnd={() => setDraggingId(null)}
                      className={`flex items-center justify-between gap-2 px-2 py-1.5 rounded-md border bg-zinc-50/80 text-xs ${
                        draggingId === v.id ? 'border-zinc-500 opacity-50' : 'border-zinc-200/80'
                      }`}
                    >
                      <div className="flex items-center gap-1.5 min-w-0 flex-1">
                        <GripVertical className="w-3.5 h-3.5 text-zinc-500 cursor-grab shrink-0 hidden sm:block" />
                        <span className="w-4 h-4 rounded bg-zinc-900 text-white text-xs font-semibold inline-flex items-center justify-center shrink-0">
                          {idx + 1}
                        </span>
                        <span className="font-medium text-zinc-900 truncate">{v.name}</span>
                        <span className="text-xs text-zinc-500 tabular-nums shrink-0">
                          {v.columns.length === 1
                            ? originalQuote(v.columns[0]).count + ' 项'
                            : v.columns.length + ' 份报价'}
                        </span>
                      </div>
                      <div className="flex items-center gap-0.5 shrink-0">
                        <button
                          type="button"
                          aria-label={`前移 ${v.name}`}
                          disabled={idx === 0}
                          onClick={() => onMoveVendor(v.id, -1)}
                          className="h-7 w-7 inline-flex items-center justify-center rounded text-zinc-500 hover:bg-white hover:text-zinc-950 disabled:opacity-30"
                        >
                          <ArrowUp className="w-3.5 h-3.5" />
                        </button>
                        <button
                          type="button"
                          aria-label={`后移 ${v.name}`}
                          disabled={idx === selectedVendors.length - 1}
                          onClick={() => onMoveVendor(v.id, 1)}
                          className="h-7 w-7 inline-flex items-center justify-center rounded text-zinc-500 hover:bg-white hover:text-zinc-950 disabled:opacity-30"
                        >
                          <ArrowDown className="w-3.5 h-3.5" />
                        </button>
                        <button
                          type="button"
                          aria-label={`移出 ${v.name}`}
                          onClick={() => removeVendor(v.id)}
                          className="h-7 w-7 inline-flex items-center justify-center rounded text-zinc-500 hover:bg-m-danger-bg hover:text-m-danger"
                        >
                          <X className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div className="p-2.5 space-y-2">
              <Input
                className="h-8 text-xs"
                placeholder="搜索已报价厂家"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
              <div className="max-h-[32dvh] overflow-auto">
                {options
                  .filter((v) => matchesName(query, v.name))
                  .map((v) => (
                    <div className="flex items-center gap-2" key={v.id}>
                      <button
                        type="button"
                        aria-pressed={selectedIds.includes(v.id)}
                        className="flex min-h-9 min-w-0 flex-1 items-center gap-2 text-left text-xs"
                        onClick={() => toggle(v.id)}
                      >
                        <span className="grid size-4 shrink-0 place-items-center rounded border">
                          {selectedIds.includes(v.id) && <Check size={13} />}
                        </span>
                        <span className="flex-1 break-words">{v.name}</span>
                        <span className="text-xs text-zinc-500 tabular-nums shrink-0">
                          {anchor && v.id !== anchor.id
                            ? '同报 ' + (overlap.get(v.id) ?? 0) + ' 项'
                            : v.columns.length === 1
                              ? originalQuote(v.columns[0]).count + ' 项'
                              : v.columns.length + ' 份报价'}
                        </span>
                      </button>
                      <button
                        type="button"
                        className="min-h-9 px-2 text-xs text-zinc-700 hover:underline shrink-0"
                        onClick={() => match(v.id)}
                      >
                        找同报
                      </button>
                    </div>
                  ))}
              </div>
              <button
                type="button"
                className="w-full h-8 rounded-md bg-zinc-950 text-xs text-white"
                onClick={() => setPicker(false)}
              >
                {selected.length === 0 ? '关闭' : `查看 ${selected.length} 家报价`}
              </button>
            </div>
          </PopoverContent>
        </Popover>

        {/* 3. 就地展开搜索框（支持 / 快捷键，有词持续可见并可独立清除） */}
        {searchExpanded ? (
          <div className="cmp-search-box">
            <Search className="w-3.5 h-3.5 text-zinc-500 absolute left-2 pointer-events-none" />
            <Input
              ref={searchInputRef}
              autoFocus={searchOpen && !search}
              value={search}
              placeholder="搜编号/名称/规格"
              aria-label="搜索设备（编号、名称、规格）"
              onChange={(e) => setSearch(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape' && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  e.stopPropagation();
                  if (!search) setSearchOpen(false);
                  e.currentTarget.blur();
                }
              }}
              onBlur={() => {
                if (!search) setSearchOpen(false);
              }}
            />
            {search && (
              <button
                type="button"
                aria-label="清除搜索词"
                title="清除搜索词"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => {
                  setSearch('');
                  searchInputRef.current?.focus();
                }}
                className="absolute right-1 grid size-5 place-items-center rounded text-zinc-500 hover:bg-zinc-200 hover:text-zinc-900"
              >
                <X size={12} />
              </button>
            )}
          </div>
        ) : (
          <button
            type="button"
            aria-label="搜索设备（快捷键 /）"
            title="按编号、名称、规格搜索设备（快捷键 /）"
            className="cmp-icon-btn"
            onClick={() => {
              setSearchOpen(true);
              requestAnimationFrame(() => searchInputRef.current?.focus());
            }}
          >
            <Search size={14} />
          </button>
        )}

        {/* 4. 统计即筛选（行数 · 家数 ▾） */}
        <Popover open={statsOpen} onOpenChange={setStatsOpen}>
          <PopoverTrigger asChild>
            <button
              type="button"
              aria-pressed={gap >= 0}
              className="cmp-chip-btn tabular-nums shrink-0"
              title="按报价覆盖家数筛选（统计覆盖全部已选厂家）"
            >
              {loading ? (
                <span>更新中…</span>
              ) : gap >= 0 ? (
                <>
                  <span>{filterNames[gap]}</span>
                  <span className="font-semibold">
                    {visible.length}/{base.length}
                  </span>
                </>
              ) : (
                <span>
                  {visible.length}行 · {selected.length}家
                </span>
              )}
              <ChevronDown className="w-3 h-3 text-zinc-500 shrink-0" />
            </button>
          </PopoverTrigger>
          <PopoverContent align="start" className="w-72 p-2 bg-white border-zinc-200 text-xs space-y-1.5">
            <div className="px-2 py-1 rounded bg-zinc-50 text-zinc-600 space-y-0.5">
              <div>
                统计范围：<strong className="text-zinc-900">{defaultScope ? '厂家报价范围' : scopeTitle}</strong>
              </div>
              <div>
                覆盖全部已选 <strong className="text-zinc-900">{selected.length}</strong> 家
                {all && selected.length === vendors.length ? '（全部厂家）' : ''}
              </div>
              {anchor && (
                <div className="truncate text-zinc-700" title={anchor.name}>
                  锚定：{anchor.name} · 同报 {selected.filter((v) => overlap.has(v.id)).length} 家
                </div>
              )}
            </div>
            <div className="space-y-0.5">
              <button
                type="button"
                aria-pressed={gap < 0}
                className={`flex w-full items-center justify-between rounded px-2.5 py-2 text-left ${
                  gap < 0 ? 'bg-zinc-100 font-semibold text-zinc-950' : 'hover:bg-zinc-50 text-zinc-700'
                }`}
                onClick={() => {
                  setGap(-1);
                  setStatsOpen(false);
                  resetScroll();
                }}
              >
                <span>全部设备</span>
                <b className="tabular-nums text-zinc-900">{base.length}</b>
              </button>
              {filterNames.map((label, i) =>
                i === 0 && !fixed ? null : (
                  <button
                    type="button"
                    key={label}
                    disabled={gap !== i && !coverageCounts[i]}
                    aria-pressed={gap === i}
                    className={`flex w-full items-center justify-between rounded px-2.5 py-2 text-left disabled:opacity-40 ${
                      gap === i ? 'bg-zinc-100 font-semibold text-zinc-950' : 'hover:bg-zinc-50 text-zinc-700'
                    }`}
                    onClick={() => {
                      setGap(gap === i ? -1 : i);
                      setStatsOpen(false);
                      resetScroll();
                    }}
                  >
                    <span>{label}</span>
                    <b
                      className={
                        'tabular-nums ' + ['text-m-danger', 'text-m-pending', 'text-zinc-900'][i]
                      }
                    >
                      {coverageCounts[i]}
                    </b>
                  </button>
                ),
              )}
              {!fixed && (
                <div className="px-2 pt-1 text-zinc-500">
                  切换到「项目全部设备」或指定分包/工段后可统计无人报项
                </div>
              )}
            </div>
          </PopoverContent>
        </Popover>

        {/* 5. 选中设备后才出现的批量操作组 */}
        {hasPicked && (
          <>
            <div className="cmp-picked-group" role="group" aria-label="已选设备操作">
              <span className="px-1.5 text-xs font-semibold tabular-nums">已选 {picked.length} 项</span>
              <button
                type="button"
                aria-pressed={onlyPicked}
                onClick={togglePickedFilter}
              >
                {onlyPicked ? '看全部' : '只看'}
              </button>
              <button
                type="button"
                onClick={clearPicked}
              >
                清选
              </button>
              {canLock && (
                <button
                  type="button"
                  disabled={!selected.length}
                  title={selected.length ? '对已选设备执行锁定确认' : '请先选择对比厂家'}
                  onClick={() => openLockConfirm(picked)}
                >
                  锁定
                </button>
              )}
            </div>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button type="button" className="cmp-chip-btn cmp-picked-menu shrink-0" aria-pressed={onlyPicked}>
                  已选 {picked.length} <ChevronDown size={12} />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem onClick={togglePickedFilter}>{onlyPicked ? '看全部' : '只看已选设备'}</DropdownMenuItem>
                <DropdownMenuItem onClick={clearPicked}>清除选择</DropdownMenuItem>
                {canLock && (
                  <DropdownMenuItem disabled={!selected.length} onClick={() => openLockConfirm(picked)}>锁定所选设备</DropdownMenuItem>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          </>
        )}
      </div>

      {/* 右侧显示与动作区：全景+1–5家精工磁吸滑块 · 跟进 · | · 全屏 · 更多（文字与纯图标分组不混排） */}
      <div className="cmp-bar-right">
        <ComparisonZoom
          zoom={zoom}
          count={selected.length}
          panorama={tiny}
          onEnterPanorama={enterPanorama}
          onExitPanorama={exitPanorama}
        />

        {onOpenFollow && (
          <button
            type="button"
            className="cmp-text-btn cmp-lowfreq"
            title="打开项目询价跟进"
            onClick={onOpenFollow}
          >
            跟进
          </button>
        )}

        <span className="cmp-bar-sep cmp-midfreq" />

        {!isFullscreenBar && <div className="cmp-midfreq">
          <PaneControls expanded={false} change={toggleFull} name="比价表" />
        </div>}

        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              data-expand-fallback=""
              aria-label="更多操作"
              title="更多操作（精简看价 / 导出 / 打印 / 锁定）"
              className="cmp-icon-btn"
            >
              <MoreHorizontal className="w-4 h-4" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-52 bg-white">
            <DropdownMenuItem onClick={onToggleCompactSpecs} className="text-xs gap-2">
              {compactSpecs ? <Eye className="w-3.5 h-3.5" /> : <EyeOff className="w-3.5 h-3.5" />}
              <span>
                {compactSpecs
                  ? '展开技术参数详情'
                  : canViewPrice
                    ? '精简看价（折叠参数）'
                    : '精简模式（折叠参数）'}
              </span>
            </DropdownMenuItem>
            {canViewPrice && (
              <DropdownMenuItem
                disabled={exportDisabled}
                title={exportDisabledReason}
                onClick={() => void onExportExcel()}
                className="text-xs gap-2"
              >
                <Download className="w-3.5 h-3.5" />
                <span>
                  {isExporting
                    ? '正在生成 Excel...'
                    : exportDisabledReason
                      ? `导出 Excel（${exportDisabledReason}）`
                      : '导出同口径 Excel'}
                </span>
              </DropdownMenuItem>
            )}
            <DropdownMenuItem
              disabled={loading || searchPending || scoped.isFetching || scopeFailed || !hasScope}
              onClick={onPrint}
              className="text-xs gap-2"
            >
              <Printer className="w-3.5 h-3.5" />
              <span>{loading || searchPending || scoped.isFetching ? '数据更新中...' : '打印 / 另存 PDF'}</span>
            </DropdownMenuItem>
            {canLock && (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  disabled={!selected.length || (!ids.length && !picked.length)}
                  onClick={() => openLockConfirm(onlyPicked && picked.length ? picked : ids)}
                  className="text-xs gap-2"
                >
                  <Lock className="w-3.5 h-3.5" />
                  <span>锁定采购结果</span>
                </DropdownMenuItem>
              </>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
        {isFullscreenBar && <PaneControls expanded change={toggleFull} name="比价表" />}
      </div>
    </div>
  );

  return (
    <section
      data-quote-matrix=""
      ref={pane}
      role={full ? 'dialog' : undefined}
      aria-label="比价表"
      aria-modal={full || undefined}
      className={
        full
          ? 'expanded-pane flex flex-col overflow-auto bg-zinc-50 p-2 gap-2'
          : tiny
            ? 'flex h-[calc(100dvh-var(--work-bar-height,44px)-62px)] min-h-[340px] min-w-0 flex-col'
            : 'min-w-0'
      }
    >
      {tools && !full && active
        ? createPortal(renderUnifiedToolbar(false), tools)
        : renderUnifiedToolbar(full)}

      {data.columns.filter(c => !c.hasNewerVersion && readIntegrityHold(c)).map(c =>
        <div
          key={c.proposalVersionId}
          className="mb-2 shrink-0 flex items-center gap-2 rounded-lg border border-m-danger-border bg-m-danger-bg/80 px-3 py-1.5 text-xs text-m-danger"
        >
          <span className="inline-block h-1.5 w-1.5 shrink-0 rounded-full bg-m-danger" />
          <span>
            <strong className="font-semibold">{c.supplierName}</strong> 原表待核，未纳入本次比价 · {readIntegrityHold(c)}
          </span>
        </div>)}
      {scopeFailed && (
        <button type="button" className={control} onClick={() => void scoped.refetch()}>
          比价数据加载失败，点此重试
        </button>
      )}

      {!visible.length && !(defaultScope && !search && !tiny && selected.length) ? (
        selected.length === 0 && !search ? (
          <div className="rounded-xl border border-dashed border-slate-300 bg-white px-6 py-12 text-center space-y-5">
            <div className="space-y-1.5">
              <div className="mx-auto flex h-11 w-11 items-center justify-center rounded-full bg-slate-100 text-slate-600">
                <Scale className="h-5 w-5" />
              </div>
              <div className="text-sm font-semibold text-zinc-900">尚未选择对比厂家</div>
              <p className="mx-auto max-w-md text-xs text-zinc-500">
                {vendors.length > 0
                  ? '选厂或按范围筛选后开始比价；从询价单点「加入比价」会直接带入对应厂家。'
                  : '当前项目尚无有效报价，请先在询价工作台录入厂家报价。'}
              </p>
            </div>
            {vendors.length > 0 && (
              <>
                <div className="flex flex-wrap items-center justify-center gap-2">
                  <button
                    type="button"
                    className="inline-flex h-8 items-center gap-1.5 rounded-md bg-zinc-900 px-3.5 text-xs font-medium text-white hover:bg-zinc-800"
                    onClick={() => setPicker(true)}
                  >
                    <Plus className="h-3.5 w-3.5" />
                    选择对比厂家
                  </button>
                  <button
                    type="button"
                    className={control}
                    onClick={() => setScopeOpen(true)}
                  >
                    按范围筛选
                  </button>
                  <button
                    type="button"
                    className="inline-flex h-8 items-center px-2.5 text-xs text-zinc-600 hover:text-zinc-950 hover:underline"
                    onClick={() => {
                      setManual(vendors.map((v) => v.id));
                      setAnchor('');
                      preMatchManualRef.current = null;
                      resetScroll();
                    }}
                  >
                    加载全部 {vendors.length} 家
                  </button>
                </div>
                <div className="mx-auto max-w-2xl border-t border-slate-100 pt-4 space-y-2">
                  <div className="text-xs text-zinc-500">或点选一家直接开始：</div>
                  <div className="flex flex-wrap items-center justify-center gap-1.5">
                    {vendors.slice(0, 12).map((v) => (
                      <button
                        key={v.id}
                        type="button"
                        className="inline-flex items-center gap-1.5 rounded-md border border-slate-200 bg-slate-50/70 px-2.5 py-1 text-xs text-zinc-800 transition-colors hover:border-zinc-400 hover:bg-white hover:text-zinc-950"
                        onClick={() => {
                          setManual([v.id]);
                          setAnchor('');
                          preMatchManualRef.current = null;
                          resetScroll();
                        }}
                      >
                        <span className="font-medium">{v.name}</span>
                        <span className="text-zinc-500 tabular-nums">
                          {v.columns.length === 1
                            ? (v.items.size || originalQuote(v.columns[0]).count) + '项'
                            : v.columns.length + '份'}
                        </span>
                      </button>
                    ))}
                  </div>
                </div>
              </>
            )}
          </div>
        ) : (
          <div className={blank + ' space-y-2'}>
            <div>
              {search
                ? '没有匹配的设备'
                : defaultScope
                  ? '暂无有效报价，可在范围中查看项目全部设备'
                  : '当前范围没有对应设备'}
            </div>
          </div>
        )
      ) : !tiny ? (
        <UnifiedComparisonTable
          canViewPrice={canViewPrice}
          documents={documents}
          viewer={viewer}
          active={active}
          projectId={projectId}
          allRows={rows}
          rows={scopedRows}
          visible={visible}
          defaultScope={defaultScope}
          projectCount={projectCount}
          items={items}
          vendors={selected}
          count={count}
          anchor={anchor}
          overlap={overlap}
          zoom={zoom}
          isFullscreen={full}
          scrollContainerRef={scroller}
          compactSpecs={compactSpecs}
          collapsedParents={collapsedParents}
          onCollapsedParentsChange={setCollapsedParents}
          searchActive={Boolean(search.trim())}
          picked={picked}
          onToggleItem={(id) => {
            const next = picked.includes(id) ? picked.filter((x) => x !== id) : [...picked, id];
            setPicked(next);
            if (!next.length) setOnlyPicked(false);
          }}
          onToggleItems={(groupIds) => {
            if (!groupIds.length) return;
            const allIn = groupIds.every((gid) => picked.includes(gid));
            const next = allIn
              ? picked.filter((x) => !groupIds.includes(x))
              : [...new Set([...picked, ...groupIds])];
            setPicked(next);
            if (!next.length) setOnlyPicked(false);
          }}
          onClearPicked={clearPicked}
          onMatch={match}
          onRemove={removeVendor}
          onSource={onSource}
          extraRows={sums?.extraRows ?? data.extraRows}
          onChoose={() => setPicker(true)}
          addVendor={<AddComparisonVendor
            candidates={options.filter(v => !selectedIds.includes(v.id))}
            onAdd={id => setManual([...selectedIds, id])}
            onManage={() => setPicker(true)}
          />}
          lowByItem={lowByItem}
        />
      ) : (
        <div
          ref={scroller}
          className="cmp-panorama min-h-0 flex-1"
        >
          {(() => {
            const pickedSet = new Set(picked);
            const pickedRows = picked.length > 0 ? rows.filter((r) => pickedSet.has(r.projectItemId)) : [];
            const panScopeMode: 'picked' | 'filtered' | 'none' =
              pickedRows.length > 0
                ? 'picked'
                : !defaultScope || visible !== scopedRows
                  ? 'filtered'
                  : 'none';
            const panTargetRows =
              panScopeMode === 'picked' ? pickedRows : panScopeMode === 'filtered' ? visible : [];
            const panLabel = panScopeMode === 'picked' ? '已选' : '当前';
            return (
          <table>
            <thead>
              <tr>
                <th>
                  <div className="flex items-center justify-between gap-1.5">
                    <span>设备（{visible.length} 项）</span>
                    {panScopeMode === 'picked' ? (
                      <button
                        type="button"
                        className="no-print rounded bg-white/15 px-1.5 py-0 text-xs font-normal text-white/90 hover:bg-white/25"
                        onClick={clearPicked}
                      >
                        已选 {pickedRows.length} · 清选
                      </button>
                    ) : panScopeMode === 'filtered' ? (
                      <span className="rounded bg-white/15 px-1.5 py-0 text-xs font-normal text-white/90">
                        当前 {panTargetRows.length} 项
                      </span>
                    ) : null}
                  </div>
                </th>
                {selected.map((v) => {
                  const primaryQuote = v.columns.length === 1 ? originalQuote(v.columns[0]) : null;
                  const held = v.columns.some((c) => Boolean(readIntegrityHold(c)));
                  const panScoped =
                    panScopeMode !== 'none' && v.columns.length === 1
                      ? summarizeComparisonColumn(
                          v.columns[0],
                          panTargetRows,
                          rows,
                          panoramaReviews.data?.[v.columns[0].proposalVersionId]?.origins,
                        )
                      : null;
                  return (
                    <th key={v.id} style={{ minWidth: '116px' }}>
                      <div className="flex items-start justify-between gap-1">
                        <button
                          type="button"
                          className="min-w-0 flex-1 text-left hover:underline"
                          title={[`定位查看 ${v.name}`, ...v.columns.map(col =>
                            [col.proposalCode, formatRoundVersion(col.roundNo ?? 1, col), versionSourceHint(col)].filter(Boolean).join(' · '),
                          )].join('\n')}
                          aria-label={`定位查看 ${v.name}`}
                          onClick={() => exitPanorama(undefined, v.id)}
                        >
                          <div className="truncate max-w-[140px]">
                            {v.name}
                            {held ? ' · 待核' : ''}
                            {v.columns.length === 1 && (
                              <span className="ml-1 font-mono text-xs font-normal text-white/65">{formatRoundVersion(v.columns[0].roundNo ?? 1, v.columns[0])}</span>
                            )}
                          </div>
                          {!canViewPrice ? (
                            <div className="mt-0.5 text-xs font-normal text-white/70 tabular-nums">
                              {panScoped
                                ? `${panLabel} ${panScoped.coveredCount}/${panScoped.totalCount} 项`
                                : `${v.items.size} 项已报`}
                            </div>
                          ) : panScoped ? (
                            <div className="mt-0.5 space-y-0.5 text-xs font-normal tabular-nums">
                              <div className="font-semibold text-white">
                                <span
                                  className={
                                    panScoped.hold || panScoped.coveredCount === 0
                                      ? 'text-white/50 font-normal'
                                      : panScoped.coveredCount === panScoped.totalCount &&
                                          !panScoped.hasUnpriced &&
                                          !panScoped.hasCrossItemBundle
                                        ? 'text-m-positive-border font-medium'
                                        : 'text-m-pending-border font-medium'
                                  }
                                >
                                  {panLabel} {panScoped.coveredCount}/{panScoped.totalCount}
                                </span>{' '}
                                {panScoped.hold
                                  ? '待核'
                                  : panScoped.coveredCount === 0
                                    ? '未报'
                                    : panScoped.amountMinor != null
                                      ? compactMoney(panScoped.amountMinor, v.columns[0])
                                      : '待核价'}
                              </div>
                              {!panScoped.hold &&
                                panScoped.addonAmountMinor != null &&
                                panScoped.hostAmountMinor != null && (
                                  <div className="text-m-pending-border">
                                    主 {compactMoney(panScoped.hostAmountMinor, v.columns[0])} + 另{' '}
                                    {compactMoney(panScoped.addonAmountMinor, v.columns[0])}
                                  </div>
                                )}
                              {primaryQuote ? (
                                <div className="text-white/70">
                                  整单 {compactMoney(primaryQuote.amount, v.columns[0])}
                                </div>
                              ) : null}
                            </div>
                          ) : (
                            <div className="text-xs font-normal text-white/75 tabular-nums">
                              {primaryQuote
                                ? `整单 ${compactMoney(primaryQuote.amount, v.columns[0])}`
                                : `${v.columns.length} 份报价`}
                            </div>
                          )}
                        </button>
                        <RemoveVendorButton vendor={v} onRemove={removeVendor} />
                      </div>
                    </th>
                  );
                })}
              </tr>
            </thead>
            <tbody>
              {(() => {
                const panGroupDtoByAg = new Map<string, ProjectItemDto>();
                for (const it of items) {
                  const ag = (it.assemblyGroup ?? '').trim();
                  if (ag && it.itemKind === 'group' && !panGroupDtoByAg.has(ag)) {
                    panGroupDtoByAg.set(ag, it);
                  }
                }
                const panMembersByAg = new Map<string, ComparisonMatrixRow[]>();
                for (const r of rows) {
                  if (r.inactive) continue;
                  const ag = (r.assemblyGroup ?? '').trim();
                  if (ag) {
                    const list = panMembersByAg.get(ag) ?? [];
                    list.push(r);
                    panMembersByAg.set(ag, list);
                  }
                }
                const renderedPanAg = new Set<string>();
                return visible.map((row, rowIdx) => {
                  const cov = n(row);
                  const lowest = lowByItem.get(row.projectItemId) ?? [];
                  const isPickedRow = pickedSet.has(row.projectItemId);
                  const agName = (row.assemblyGroup ?? '').trim();
                  const showPanAg = Boolean(agName) && !renderedPanAg.has(agName);
                  if (showPanAg) renderedPanAg.add(agName);
                  const agMembers = showPanAg ? (panMembersByAg.get(agName) ?? []) : [];
                  const panAgSums = new Map<
                    string,
                    { summary: ReturnType<typeof summarizeComparisonColumn>; col: ComparisonColumnView }
                  >();
                  let panMinAmt: bigint | null = null;
                  const panLowestVendorIds = new Set<string>();
                  if (showPanAg && agMembers.length > 0) {
                    const currencies = new Set<string>();
                    const cands: Array<{ vendorId: string; supplierId: string; amt: bigint }> = [];
                    for (const vendor of selected) {
                      let bestDisplay:
                        | { summary: ReturnType<typeof summarizeComparisonColumn>; col: ComparisonColumnView }
                        | undefined;
                      let bestEligible: { amt: bigint; currency: string; col: ComparisonColumnView; summary: ReturnType<typeof summarizeComparisonColumn> } | undefined;
                      for (const col of vendor.columns) {
                        const s = summarizeComparisonColumn(
                          col,
                          agMembers,
                          rows,
                          panoramaReviews.data?.[col.proposalVersionId]?.origins,
                        );
                        if (
                          !bestDisplay ||
                          (s?.coveredCount ?? 0) > (bestDisplay.summary?.coveredCount ?? 0)
                        ) {
                          bestDisplay = { summary: s, col };
                        }
                        if (
                          s &&
                          !s.hold &&
                          s.coveredCount === s.totalCount &&
                          s.quantityShortCount === 0 &&
                          s.amountMinor != null
                        ) {
                          try {
                            const amt = BigInt(s.amountMinor);
                            if (amt > 0n && (!bestEligible || amt < bestEligible.amt)) {
                              bestEligible = { amt, currency: col.currency, col, summary: s };
                            }
                          } catch {
                            // ignore
                          }
                        }
                      }
                      if (bestEligible) {
                        panAgSums.set(vendor.id, { summary: bestEligible.summary, col: bestEligible.col });
                        currencies.add(bestEligible.currency);
                        cands.push({
                          vendorId: vendor.id,
                          supplierId: (bestEligible.col.supplierId ?? vendor.id).trim(),
                          amt: bestEligible.amt,
                        });
                        if (panMinAmt === null || bestEligible.amt < panMinAmt) {
                          panMinAmt = bestEligible.amt;
                        }
                      } else if (bestDisplay) {
                        panAgSums.set(vendor.id, bestDisplay);
                      }
                    }
                    const distinctSuppliers = new Set(cands.map((c) => c.supplierId).filter(Boolean));
                    if (currencies.size === 1 && panMinAmt !== null && distinctSuppliers.size >= 2) {
                      for (const c of cands) {
                        if (c.amt === panMinAmt) panLowestVendorIds.add(c.vendorId);
                      }
                    }
                  }
                  const isSub = Boolean(row.parentId);
                  const isSharedAcc = Boolean(agName) && !isSub && row.itemRole === 'accessory';
                  return (
                    <React.Fragment key={row.projectItemId}>
                      {showPanAg && (
                        <tr className="bg-white border-y border-slate-200">
                          <td className="!bg-white font-semibold text-slate-950">
                            <div className="flex items-center gap-1.5">
                              <span className="shrink-0 rounded border border-slate-300 bg-slate-100 px-1 py-0 text-xs font-semibold text-slate-800">
                                机组
                              </span>
                              <span className="font-mono text-xs text-slate-600">
                                {panGroupDtoByAg.get(agName)?.itemCode}
                              </span>
                              <span className="truncate font-bold text-slate-950">{agName}</span>
                            </div>
                          </td>
                          {selected.map((vendor) => {
                            const entry = panAgSums.get(vendor.id);
                            const s = entry?.summary;
                            const col = entry?.col ?? vendor.columns[0];
                            const isLow = canViewPrice && panLowestVendorIds.has(vendor.id);
                            const txt = !canViewPrice
                              ? !s || s.coveredCount === 0
                                ? '—'
                                : s.coveredCount === s.totalCount
                                  ? `齐套 ${s.coveredCount}/${s.totalCount}`
                                  : `覆 ${s.coveredCount}/${s.totalCount}`
                              : !s || s.coveredCount === 0
                                ? '—'
                                : s.hold
                                  ? '待核'
                                  : s.amountMinor != null
                                    ? compactMoney(s.amountMinor, col)
                                    : vendor.columns.length > 1
                                      ? `${vendor.columns.length} 份`
                                      : '待核价';
                            const subParts = [
                              canViewPrice && vendor.columns.length > 1 && s && s.amountMinor != null
                                ? `${vendor.columns.length} 份中最低`
                                : '',
                              s && s.coveredCount > 0 && s.coveredCount < s.totalCount
                                ? `缺${s.totalCount - s.coveredCount}项`
                                : s && s.quantityShortCount > 0
                                  ? `数量不符${s.quantityShortCount}项`
                                  : '',
                              s && s.hasCrossItemBundle ? '含跨组合报' : '',
                            ].filter(Boolean);
                            const subTxt = subParts.length > 0 ? subParts.join(' · ') : undefined;
                            return (
                              <td key={vendor.id} className="!bg-white">
                                <button
                                  type="button"
                                  data-lowest={isLow ? 'true' : undefined}
                                  data-missing={!s || s.coveredCount === 0 ? 'true' : undefined}
                                  title={
                                    s && s.coveredCount > 0
                                      ? `${agName} · 已覆 ${s.coveredCount}/${s.totalCount} 项${s.hasCrossItemBundle ? ' · 含跨组合报价（不可拆价，计入一次）' : ''}`
                                      : undefined
                                  }
                                  className="cmp-panorama-cell font-bold"
                                  onClick={() => exitPanorama(row.projectItemId, vendor.id)}
                                >
                                  {subTxt ? (
                                    <span className="flex flex-col items-end leading-tight">
                                      <span>{txt}</span>
                                      <span className="text-xs font-normal text-m-pending">{subTxt}</span>
                                    </span>
                                  ) : (
                                    txt
                                  )}
                                </button>
                              </td>
                            );
                          })}
                        </tr>
                      )}
                      <tr
                        className="cmp-panorama-row"
                        data-coverage={Math.min(cov, 2)}
                      >
                        <td
                          className={
                            isPickedRow
                              ? '!bg-m-accent-bg/90'
                              : agName
                                ? isSub
                                  ? '!bg-slate-100/75'
                                  : '!bg-slate-50/80'
                                : undefined
                          }
                        >
                          <button
                            type="button"
                            aria-pressed={isPickedRow}
                            aria-label={`选择设备 ${row.itemCode} ${row.name}`}
                            onClick={() => {
                              const next = isPickedRow
                                ? picked.filter((x) => x !== row.projectItemId)
                                : [...picked, row.projectItemId];
                              setPicked(next);
                              if (!next.length) setOnlyPicked(false);
                            }}
                            className={`flex w-full items-center justify-between gap-2 text-left ${
                              agName ? (isSub ? 'pl-6' : 'pl-3') : isSub ? 'pl-3' : ''
                            }`}
                          >
                            <div className="min-w-0">
                              <span className="font-mono text-zinc-500 mr-1.5">
                                {isSub ? '└ ' : isSharedAcc ? '· ' : ''}
                                {row.itemCode}
                              </span>
                              <span className="font-medium text-zinc-900 break-words">{row.name}</span>
                              {isSharedAcc && (
                                <span className="ml-1 inline-block rounded bg-zinc-200/80 px-1 py-0 text-xs text-zinc-600">
                                  共用配套
                                </span>
                              )}
                              {isPickedRow ? (
                                <span className="ml-1.5 inline-block rounded bg-m-accent-bg px-1 py-0 text-xs font-medium text-m-accent">
                                  已选
                                </span>
                              ) : null}
                            </div>
                            <span
                              className={
                                'shrink-0 tabular-nums font-semibold ' +
                                (cov === 0
                                  ? 'text-m-danger'
                                  : cov === 1
                                    ? 'text-m-pending'
                                    : 'text-zinc-500')
                              }
                            >
                              {cov}家
                            </span>
                          </button>
                        </td>
                        {selected.map((vendor, colIdx) => {
                          const versions = vendor.items.get(row.projectItemId);
                          const isLowest =
                            canViewPrice &&
                            !agName &&
                            !isSub &&
                            Boolean(versions?.length) &&
                            versions!.some((c) => lowest.includes(c.proposalVersionId));
                          const info = !versions?.length
                            ? { text: '—' }
                            : !canViewPrice
                              ? {
                                  text: versions.length > 1 ? `${versions.length} 份` : '已报',
                                  titleDetail: versions
                                    .flatMap((c) => row.cellsByVersionId[c.proposalVersionId]?.lines ?? [])
                                    .map((l) => [l.supplierItemName, l.specText].filter(Boolean).join(' '))
                                    .filter(Boolean)
                                    .join('；') || '已报',
                                }
                              : versions.length > 1
                                ? { text: `${versions.length} 份` }
                                : panoramaPriceInfo(row, versions[0]);
                          const label = `${row.itemCode} ${row.name} · ${vendor.name} · ${info.titleDetail ?? info.text}`;
                          return (
                            <td key={vendor.id}>
                              <button
                                type="button"
                                data-pos={`${rowIdx}-${colIdx}`}
                                title={label}
                                aria-label={label}
                                data-lowest={isLowest ? 'true' : undefined}
                                data-missing={!versions?.length ? 'true' : undefined}
                                data-zero-row={cov === 0 ? 'true' : undefined}
                                className="cmp-panorama-cell"
                                onClick={() => exitPanorama(row.projectItemId, vendor.id)}
                              >
                                {info.subtext ? (
                                  <span className="flex flex-col items-end leading-tight">
                                    <span>{info.text}</span>
                                    <span className="text-xs font-normal text-m-pending">{info.subtext}</span>
                                  </span>
                                ) : (
                                  info.text
                                )}
                              </button>
                            </td>
                          );
                        })}
                      </tr>
                    </React.Fragment>
                  );
                });
              })()}
            </tbody>
          </table>
            );
          })()}
        </div>
      )}

      {selected.length > 0 && (
        <div className="no-print px-2 py-1 text-xs text-zinc-500">
          {tiny
            ? canViewPrice
              ? '全景紧凑价格矩阵 · 绿格为最低价 · 左侧红条无人报、橙条仅 1 家 · 点格回明细并保留原密度'
              : '全景覆盖矩阵 · 左侧红条无人报、橙条仅 1 家 · 点格回技术明细并保留原密度'
            : canViewPrice
              ? '显示厂家原报 · 同厂只计一家 · 按 / 搜设备 · 点设备选行，点厂名找同报，点格查来源'
              : '显示厂家技术参数与型号（价格已隐藏）· 按 / 搜设备 · 点设备选行，点厂名找同报，点格看明细'}
        </div>
      )}

      {/* 锁定前显示实际影响范围确认 */}
      <Dialog
        open={Boolean(lockConfirmIds)}
        onOpenChange={(open) => {
          if (!open) setLockConfirmIds(null);
        }}
      >
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>确认锁定影响范围</DialogTitle>
          </DialogHeader>
          <div className="space-y-2.5 py-1 text-xs text-zinc-700">
            <div className="rounded-md border border-zinc-200 bg-zinc-50 p-3 space-y-1.5">
              <div>
                涉及设备：<strong className="text-zinc-950">{lockConfirmItems.length} 项</strong>
                {lockConfirmIds && picked.length > 0 && lockConfirmIds === picked ? '（已选设备）' : '（当前范围）'}
              </div>
              <ul className="max-h-[30dvh] overflow-auto text-zinc-600">
                {lockConfirmItems.map(item => <li key={item.id}>
                  {item.itemCode} {item.currentRevision?.name}
                </li>)}
              </ul>
              <div>
                参与厂家：<strong className="text-zinc-950">{selected.length} 家</strong>
                {selected.length > 0 && (
                  <div className="mt-1 text-zinc-600 break-words">
                    {selected.map((v) => v.name).join('、')}
                  </div>
                )}
              </div>
              {selected.some((v) => v.columns.some((c) => Boolean(readIntegrityHold(c)))) && (
                <div
                  role="alert"
                  className="rounded border border-m-danger-border bg-m-danger-bg px-2.5 py-1.5 text-xs text-m-danger"
                >
                  以下报价未通过整单完整性核验，进入锁定后将自动拦截不可选：
                  {selected
                    .flatMap((v) => v.columns)
                    .filter((c) => Boolean(readIntegrityHold(c)))
                    .map((c) => `${c.supplierName}（${readIntegrityHold(c)}）`)
                    .join('；')}
                </div>
              )}
            </div>
            <p className="text-zinc-500">
              进入锁定页后仍可逐项核对数量与金额，只有在最终确认锁定时才会占用设备数量。
            </p>
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" size="sm" onClick={() => setLockConfirmIds(null)}>
              取消
            </Button>
            <Button
              type="button"
              size="sm"
              className="bg-zinc-900 text-white hover:bg-zinc-800"
              disabled={!lockConfirmItems.length || !selected.length}
              onClick={confirmEnterLock}
            >
              继续进入锁定
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  );
}

function AddComparisonVendor({ candidates, onAdd, onManage }: {
  candidates: VendorCoverage[];
  onAdd: (id: string) => void;
  onManage: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const manageAfterClose = useRef(false);
  const choices = candidates.filter(v => matchesName(query, v.name));
  const close = () => { setOpen(false); setQuery(''); };
  return (
    <Popover open={open} onOpenChange={value => value ? setOpen(true) : close()}>
      <PopoverTrigger asChild>
        <button type="button"><Plus size={16} aria-hidden="true" />增加供应商</button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-[min(300px,90vw)] space-y-2 p-2 text-sm"
        onCloseAutoFocus={event => {
          // Returning focus to this trigger would dismiss the newly opened manufacturer picker.
          if (!manageAfterClose.current) return;
          manageAfterClose.current = false;
          event.preventDefault();
          onManage();
        }}>
        {candidates.length > 6 && <Input value={query} placeholder="搜索已报价厂家" aria-label="搜索可加入的供应商"
          onChange={event => setQuery(event.target.value)} />}
        <div className="max-h-[45dvh] overflow-auto">
          {choices.map(v => (
            <button type="button" key={v.id} className="flex min-h-10 w-full items-center gap-2 rounded px-2 text-left hover:bg-zinc-100 focus-visible:bg-zinc-100"
              onClick={() => { onAdd(v.id); close(); }}>
              <Plus size={15} aria-hidden="true" className="shrink-0 text-zinc-500" />
              {v.name}
            </button>
          ))}
          {!choices.length && <p className="p-2 text-zinc-600">
            {candidates.length ? '没有匹配的厂家' : '已报价的供应商均已加入比价'}
          </p>}
        </div>
        <button type="button" className="min-h-8 px-2 text-xs text-zinc-600 hover:underline"
          onClick={() => { manageAfterClose.current = true; close(); }}>管理对比厂家</button>
      </PopoverContent>
    </Popover>
  );
}
