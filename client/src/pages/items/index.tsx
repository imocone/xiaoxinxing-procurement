import { SearchMenuContent } from '@client/src/components/SearchMenuContent';
import { matchesName } from '@client/src/utils/name-search';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Check,
  SlidersHorizontal,
  ChevronDown,
  ChevronRight,
  FileSpreadsheet,
  FolderPlus,
  Layers,
  Minus,
  Package,
  PackagePlus,
  Plus,
  Scale,
  Search,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import * as api from '@client/src/api';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@client/src/components/ui/alert-dialog';
import { Badge } from '@client/src/components/ui/badge';
import { Button } from '@client/src/components/ui/button';
import { Checkbox } from '@client/src/components/ui/checkbox';
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@client/src/components/ui/dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@client/src/components/ui/dropdown-menu';
import { Input } from '@client/src/components/ui/input';
import { Label } from '@client/src/components/ui/label';
import { Skeleton } from '@client/src/components/ui/skeleton';
import { Textarea } from '@client/src/components/ui/textarea';
import {
  extractApiErrorMessage,
  isApiConflictError,
  generateIdempotencyKey,
} from '@client/src/utils/format';
import {
  buildParentChildHierarchy,
  computeVisibleTreeGeometry,
  type ImportItemsPreviewResponse,
  type PackageDto,
  type PackagePlanDto,
  type ProjectItemDto,
  type TreeRowGeometry,
} from '@shared/api.interface';
import { PaneControls, useExpandedPane } from '@client/src/components/PaneControls';
import { computeScrollAnchorDelta } from '@client/src/components/pane-controls-helpers';
import { SheetEditor } from './SheetEditor';
import { listDrafts, type Session } from './sheet-drafts';
import {Fields} from './Fields';
import {classOf,fieldNames} from '@shared/requirements-grid';
import {rowOf,previewRows,exportSheet,type Row} from './sheet';
import { EquipmentRow } from './EquipmentRow';
import {readingModes,type ReadingMode,type EquipmentReading} from './technical-summary';
import './equipment-list.css';
import './sheet.css';
import { ItemDetailDrawer } from './ItemDetailDrawer';
import {
  generateNextPackageCode,
  splitSourceNote,
  suggestPackageName,
} from './item-helpers';

type ScopeFilter = { kind: 'all' } | { kind: 'unassigned' } | { kind: 'package'; packageId: string };
type GroupByMode = 'category' | 'flat';

interface MainItemGroup {
  key: string;
  label: string;
  mains: ProjectItemDto[];
  unassignedCount: number;
}

// Rebind when browser zoom or moving the window changes the screen pixel size.
function trackScreenPixel(table: HTMLTableElement | null) {
  if (!table) return;
  let resolution: MediaQueryList;
  function sync() {
    const ratio = window.devicePixelRatio || 1;
    table?.style.setProperty('--screen-pixel', 1 / ratio + 'px');
    resolution = window.matchMedia('(resolution: ' + ratio + 'dppx)');
    resolution.addEventListener('change', sync, { once: true });
  }
  sync();
  return () => resolution.removeEventListener('change', sync);
}

const ItemsPage: React.FC = () => {
  const { projectId } = useParams<{ projectId: string }>();
  const [searchParams] = useSearchParams();
  const initialQueryKeyword = searchParams.get('q') ?? '';
  const queryClient = useQueryClient();
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const [selectedItemIds, setSelectedItemIds] = useState<string[]>([]);
  const [activePlanId, setActivePlanId] = useState<string>('');
  const [scopeFilter, setScopeFilter] = useState<ScopeFilter>({ kind: 'all' });
  const [groupBy, setGroupBy] = useState<GroupByMode>('category');
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});
  const [collapsedAssemblies, setCollapsedAssemblies] = useState<Record<string, boolean>>({});
  const [parentOpen, setParentOpen] = useState<Record<string, boolean>>({});
  const [keyword, setKeyword] = useState<string>(initialQueryKeyword);
  useEffect(() => {
    const q = searchParams.get('q');
    if (q !== null) setKeyword(q);
  }, [searchParams]);
  const [showInactive, setShowInactive] = useState<boolean>(false);
  const [isFullscreen, setIsFullscreen] = useState<boolean>(false);

  // 底部悬浮操作岛：一键新建分包
  const [quickPkgName, setQuickPkgName] = useState<string>('');
  const [quickPkgDirty, setQuickPkgDirty] = useState<boolean>(false);

  const lastClickedMainIdxRef = useRef<number | null>(null);


  // 右侧设备详情抽屉 + 确认弹窗
  const [detailItemId, setDetailItemId] = useState<string | null>(null);
  const [confirmDeletePkg, setConfirmDeletePkg] = useState<PackageDto | null>(null);
  const [confirmDeactivateItem, setConfirmDeactivateItem] = useState<ProjectItemDto | null>(null);

  const [session,setSession]=useState<Session|null>(null);
  const [historyItemId,setHistoryItemId]=useState<string|null>(null);
  const [readingMode,setReadingMode]=useState<ReadingMode>('技术摘要');
  const [reading,setReading]=useState<Record<string,EquipmentReading>>({});
  const [searchReading,setSearchReading]=useState<Record<string,EquipmentReading>>({});
  useEffect(()=>setSearchReading({}),[keyword]);
  const [kind,setKind]=useState('');
  const [affected,setAffected]=useState<string[]>([]);
  const [fields,showFields]=useState(false);
  const projectInfo=useQuery({queryKey:['project',projectId],queryFn:()=>api.requirements.getProject(projectId!),enabled:!!projectId}).data;
  const canWrite = projectInfo?.canWrite !== false;
  const canViewPrice = projectInfo?.canViewPrice !== false;
  const viewer=projectInfo?.viewerId;
  const storageKey='requirements:v2:'+projectId+':'+viewer;
  const [draftVersion, refreshDrafts] = React.useReducer((x:number)=>x+1,0);
  useEffect(()=>{
    function onDraft(event:StorageEvent){
      if(!event.key || event.key===storageKey || event.key.startsWith(storageKey+':draft:')) refreshDrafts();
    }
    window.addEventListener('storage',onDraft);
    return ()=>window.removeEventListener('storage',onDraft);
  },[storageKey]);
  const drafts = useMemo(()=> viewer && !session ? listDrafts(localStorage,storageKey) : [],[viewer,storageKey,session,draftVersion]);
  const listAnchorRef = useRef<{ id: string | null; offset: number; scrollTop: number } | null>(null);
  const measureStickyBottom = (scroller: HTMLElement): number => {
    const theadBottom =
      scroller.getBoundingClientRect().top +
      (scroller.querySelector('thead')?.offsetHeight ?? 0);
    let bottom = theadBottom;
    for (const group of scroller.querySelectorAll<HTMLElement>('.eq-group')) {
      const rect = group.getBoundingClientRect();
      if (rect.height === 0) continue;
      if (rect.top <= theadBottom + 2 && rect.bottom > bottom) {
        if (window.getComputedStyle(group).position === 'sticky') {
          bottom = rect.bottom;
        }
      }
    }
    return bottom;
  };
  const captureListAnchor = () => {
    const scroller = listRef.current;
    if (!scroller) return;
    const stickyBottom = measureStickyBottom(scroller);
    const anchor = Array.from(scroller.querySelectorAll<HTMLElement>('.eq-line')).find(
      (el) => el.getBoundingClientRect().bottom > stickyBottom + 1,
    );
    listAnchorRef.current = {
      id: anchor?.id || null,
      offset: anchor ? anchor.getBoundingClientRect().top - stickyBottom : 0,
      scrollTop: scroller.scrollTop,
    };
  };
  const toggleFullscreen = (next: boolean) => {
    captureListAnchor();
    setIsFullscreen(next);
  };
  const pane = useExpandedPane(isFullscreen && !session, toggleFullscreen);

  function resumeDraft(draft:Session){
    const latest=listDrafts(localStorage,storageKey).find(x=>x.draftKey===draft.draftKey);
    if(latest){
      captureListAnchor();
      setSession(latest);
    }
    else { refreshDrafts(); toast.info('这份草稿已在其他窗口处理'); }
  }
  function startSheet(rows:Row[],title:string,info?:string[]){
    if(!viewer){toast.info('正在核对项目身份，请稍后重试');return}
    captureListAnchor();
    setDetailItemId(null);
    setSession({rows,title,key:generateIdempotencyKey('sheet'),info});
  }

  // 新建方案弹窗
  const [openPlanModal, setOpenPlanModal] = useState<boolean>(false);
  const [planName, setPlanName] = useState<string>('');
  const [planDesc, setPlanDesc] = useState<string>('');
  const [listVersionsOpen, setListVersionsOpen] = useState<boolean>(false);
  const [upgradePreview, setUpgradePreview] = useState<ImportItemsPreviewResponse | null>(null);

  const { data: listVersionsData } = useQuery({
    queryKey: ['item-list-versions', projectId],
    queryFn: () => api.requirements.listProjectListVersions(projectId as string),
    enabled: Boolean(projectId),
  });
  const activeListVersionNo =
    listVersionsData?.activeListVersionNo ?? projectInfo?.activeListVersionNo ?? 1;

  const {
    data: items = [],
    isLoading: itemsLoading,
    isError: itemsError,
    error: itemsErr,
    refetch: refetchItems,
  } = useQuery({
    queryKey: ['items', projectId],
    queryFn: () => api.requirements.listProjectItems(projectId as string),
    enabled: Boolean(projectId),
  });

  const { data: plans = [] } = useQuery({
    queryKey: ['package-plans', projectId],
    queryFn: () => api.requirements.listPackagePlans(projectId as string),
    enabled: Boolean(projectId),
  });

  const { data: itemRevisions = [] } = useQuery({
    queryKey: ['item-revisions', projectId, historyItemId],
    queryFn: () =>
      api.requirements.listItemRevisions(projectId as string, historyItemId as string),
    enabled: Boolean(projectId && historyItemId),
  });

  React.useLayoutEffect(() => {
    if (session) return;
    const saved = listAnchorRef.current;
    const scroller = listRef.current;
    if (!saved || !scroller) return;
    listAnchorRef.current = null;
    const stickyBottom = measureStickyBottom(scroller);
    const target = saved.id ? document.getElementById(saved.id) : null;
    if (target && scroller.contains(target)) {
      const delta = computeScrollAnchorDelta(
        saved.offset,
        target.getBoundingClientRect().top,
        stickyBottom,
      );
      if (Math.abs(delta) > 0.5) {
        scroller.scrollTop = Math.max(0, scroller.scrollTop + delta);
      }
    } else {
      scroller.scrollTop = saved.scrollTop;
    }
  }, [isFullscreen, session]);

  useEffect(() => {
    setParentOpen({});
  }, [keyword]);

  const currentPlan: PackagePlanDto | undefined = useMemo(() => {
    if (plans.length === 0) return undefined;
    return plans.find((p: PackagePlanDto) => p.id === activePlanId) ?? plans[0];
  }, [plans, activePlanId]);

  // 切换方案时，若当前筛选的 packageId 不在新方案内则自动切回全部
  useEffect(() => {
    if (scopeFilter.kind !== 'package') return;
    const exists: boolean = Boolean(
      currentPlan?.packages.some((p: PackageDto) => p.id === scopeFilter.packageId),
    );
    if (!exists) {
      setScopeFilter({ kind: 'all' });
    }
  }, [currentPlan, scopeFilter]);

  const activeFilterPkg: PackageDto | null = useMemo(() => {
    if (scopeFilter.kind !== 'package' || !currentPlan) return null;
    return currentPlan.packages.find((p: PackageDto) => p.id === scopeFilter.packageId) ?? null;
  }, [scopeFilter, currentPlan]);

  const itemPkgMap: Map<string, PackageDto> = useMemo(() => {
    const map: Map<string, PackageDto> = new Map();
    if (!currentPlan) return map;
    for (const pkg of currentPlan.packages) {
      for (const id of pkg.itemIds) {
        map.set(id, pkg);
      }
    }
    return map;
  }, [currentPlan]);

  const itemById: Map<string, ProjectItemDto> = useMemo(() => {
    const map: Map<string, ProjectItemDto> = new Map();
    for (const it of items) map.set(it.id, it);
    return map;
  }, [items]);

  const inactiveItemCount: number = useMemo(
    () => items.filter((i: ProjectItemDto) => i.status === 'inactive').length,
    [items],
  );

  // 按活跃状态过滤后，通过唯一树构建纯函数生成父子树（支持任意层级，防环不丢项）
  const { mainItems, childrenByParentId, totalGroupCount, totalMainCount, totalSubCount } = useMemo(() => {
    const pool: ProjectItemDto[] = items.filter((i: ProjectItemDto) =>
      showInactive ? true : i.status !== 'inactive',
    );
    const { roots, childrenByParentId: childMap } = buildParentChildHierarchy(
      pool,
      (it) => it.id,
      (it) => it.parentId,
    );
    const groupCnt = pool.filter((i) => i.itemKind === 'group').length;
    const demandPool = pool.filter((i) => i.itemKind !== 'group');
    const mainCnt = demandPool.filter(
      (i) => (i.itemRole ?? (i.parentId ? 'accessory' : 'main')) === 'main',
    ).length;
    return {
      mainItems: roots,
      childrenByParentId: childMap,
      totalGroupCount: groupCnt,
      totalMainCount: mainCnt,
      totalSubCount: demandPool.length - mainCnt,
    };
  }, [items, showInactive]);

  const unassignedMainCount: number = useMemo(
    () =>
      mainItems.filter(
        (m: ProjectItemDto) => m.itemKind !== 'group' && !itemPkgMap.has(m.id),
      ).length,
    [mainItems, itemPkgMap],
  );

  const matchesKeyword = (it: ProjectItemDto, kw: string): boolean => {
    const rev = it.currentRevision;
    if (matchesName(kw,it.itemCode,rev?.name,rev?.modelSpec,it.categoryPath,it.assemblyGroup,classOf(it.tags))) return true;
    const specText: string = (rev?.specs ?? []).map(s=>[...fieldNames(s,classOf(it.tags),projectInfo?.fieldAliases??[]),s.value,s.note,s.unit].join(" ")).join(' ');
    return `${classOf(it.tags)} ${it.itemCode} ${it.assemblyGroup ?? ''} ${rev?.name ?? ''} ${rev?.modelSpec ?? ''} ${it.categoryPath ?? ''} ${rev?.sourceNote ?? ''} ${rev?.operatingConditions ?? ''} ${specText}`
      .toLowerCase()
      .includes(kw);
  };

  // 按顶部筛选（全部 / 未入包 / 指定分包）与搜索关键词过滤主项；子项命中关键词时自动保留并展开父项
  const { filteredMains, autoExpandedBySearchIds } = useMemo(() => {
    const kw: string = keyword.trim().toLowerCase();
    const pkgItemSet: Set<string> | null = activeFilterPkg
      ? new Set(activeFilterPkg.itemIds)
      : null;
    const autoExpand: Set<string> = new Set();

    const matchedDemands: ProjectItemDto[] = mainItems.filter((main: ProjectItemDto) => {
      if (main.itemKind === 'group') return false;
      const subs: ProjectItemDto[] = childrenByParentId.get(main.id) ?? [];
      if (scopeFilter.kind === 'unassigned') {
        const mainInPkg: boolean = itemPkgMap.has(main.id);
        const anySubUnassigned: boolean = subs.some((s) => !itemPkgMap.has(s.id));
        if (mainInPkg && !anySubUnassigned) return false;
      }
      if (pkgItemSet) {
        const inPkg: boolean = pkgItemSet.has(main.id) || subs.some((s) => pkgItemSet.has(s.id));
        if (!inPkg) return false;
      }
      if(kind && classOf(main.tags)!==kind && !subs.some(x=>classOf(x.tags)===kind))return false;
      if (!kw) return true;
      const mainHit=matchesKeyword(main,kw);
      const subHit: boolean = subs.some((s) => matchesKeyword(s, kw));
      if (subHit) autoExpand.add(main.id);
      return mainHit || subHit;
    });
    const matchedDemandIdSet = new Set(matchedDemands.map((m) => m.id));
    const matchedAssemblyGroups = new Set(
      matchedDemands.map((m) => (m.assemblyGroup ?? '').trim()).filter(Boolean),
    );
    // 保留命中机组的正式一级机组标题行（itemKind='group'），确保按分包或搜索筛选时仍保留机组编码与机组详情
    const list: ProjectItemDto[] = mainItems.filter((main: ProjectItemDto) => {
      if (main.itemKind !== 'group') return matchedDemandIdSet.has(main.id);
      const ag = (main.assemblyGroup ?? '').trim();
      if (ag && matchedAssemblyGroups.has(ag)) return true;
      return !pkgItemSet && scopeFilter.kind === 'all' && !kind && (!kw || matchesKeyword(main, kw));
    });

    return { filteredMains: list, autoExpandedBySearchIds: autoExpand };
  }, [mainItems, childrenByParentId, scopeFilter, activeFilterPkg, itemPkgMap, keyword,kind,projectInfo]);

  const expandableMainIds: string[] = useMemo(
    () =>
      filteredMains
        .filter((m: ProjectItemDto) => (childrenByParentId.get(m.id)?.length ?? 0) > 0)
        .map((m: ProjectItemDto) => m.id),
    [filteredMains, childrenByParentId],
  );

  const isParentExpanded = (id: string) =>
    parentOpen[id] ?? (readingMode !== '精简清单' || autoExpandedBySearchIds.has(id));
  const allSubsExpanded = expandableMainIds.length > 0 && expandableMainIds.every(isParentExpanded);
  const toggleExpandParent = (id: string) => {
    const next = !isParentExpanded(id);
    setParentOpen(old => ({...old, [id]: next}));
  };
  const toggleExpandAllSubs = () => {
    setParentOpen(old => ({...old, ...Object.fromEntries(expandableMainIds.map(id => [id, !allSubsExpanded]))}));
  };

  const groupedMains: MainItemGroup[] = useMemo(() => {
    if (groupBy === 'flat') {
      const unassigned: number = filteredMains.filter(
        (m) => m.itemKind !== 'group' && !itemPkgMap.has(m.id),
      ).length;
      return [
        {
          key: '__all__',
          label: '全部设备',
          mains: filteredMains,
          unassignedCount: unassigned,
        },
      ];
    }

    const orderVal = (it: ProjectItemDto): number =>
      it.sortOrder > 0 ? it.sortOrder : Number.MAX_SAFE_INTEGER;

    const map: Map<string, MainItemGroup & { minSortOrder: number }> = new Map();
    for (const m of filteredMains) {
      const key: string = (m.categoryPath ?? '').trim() || '未分工艺工段';
      const existing = map.get(key) ?? {
        key,
        label: key,
        mains: [],
        unassignedCount: 0,
        minSortOrder: Number.MAX_SAFE_INTEGER,
      };
      existing.mains.push(m);
      const ord: number = orderVal(m);
      if (ord < existing.minSortOrder) existing.minSortOrder = ord;
      if (m.itemKind !== 'group' && !itemPkgMap.has(m.id)) existing.unassignedCount += 1;
      map.set(key, existing);
    }
    return Array.from(map.values())
      .sort((a, b) => {
        if (a.minSortOrder !== b.minSortOrder) return a.minSortOrder - b.minSortOrder;
        return a.label.localeCompare(b.label, 'zh-CN');
      })
      .map(({ key, label, mains, unassignedCount }) => ({
        key,
        label,
        mains,
        unassignedCount,
      }));
  }, [filteredMains, groupBy, itemPkgMap]);

  // 展平当前可见实际需求根项（排除 group 归组行，用于 Shift 范围连选）
  const orderedVisibleMains: ProjectItemDto[] = useMemo(
    () =>
      groupedMains.flatMap((g) =>
        collapsedGroups[g.key] ? [] : g.mains.filter((m) => m.itemKind !== 'group'),
      ),
    [groupedMains, collapsedGroups],
  );

  const selectedSet: Set<string> = useMemo(() => new Set(selectedItemIds), [selectedItemIds]);

  const selectedItemObjects: ProjectItemDto[] = useMemo(
    () => items.filter((i: ProjectItemDto) => selectedSet.has(i.id)),
    [items, selectedSet],
  );

  // 勾选设备变化且用户未手改包名时，自动推算顺口默认包名
  useEffect(() => {
    if (selectedItemIds.length === 0) {
      setQuickPkgName('');
      setQuickPkgDirty(false);
      return;
    }
    if (quickPkgDirty) return;
    setQuickPkgName(
      suggestPackageName(selectedItemObjects, currentPlan?.packages.length ?? 0),
    );
  }, [selectedItemIds.length, selectedItemObjects, quickPkgDirty, currentPlan?.packages.length]);

  const collectWithCollapsedChildren = (mainIds: string[]): string[] => {
    const out: string[] = [];
    for (const id of mainIds) {
      out.push(id);
      const subs: ProjectItemDto[] = childrenByParentId.get(id) ?? [];
      if (subs.length > 0 && !isParentExpanded(id)) {
        for (const s of subs) out.push(s.id);
      }
    }
    return out;
  };

  const toggleSelectMain = (main: ProjectItemDto, visibleIdx: number, shiftKey: boolean): void => {
    const subs: ProjectItemDto[] = childrenByParentId.get(main.id) ?? [];
    setSelectedItemIds((prev: string[]) => {
      if (shiftKey && lastClickedMainIdxRef.current !== null) {
        const start: number = Math.min(lastClickedMainIdxRef.current, visibleIdx);
        const end: number = Math.max(lastClickedMainIdxRef.current, visibleIdx);
        const rangeMainIds: string[] = orderedVisibleMains
          .slice(start, end + 1)
          .map((x) => x.id);
        const idsToAdd: string[] = collectWithCollapsedChildren(rangeMainIds);
        return Array.from(new Set([...prev, ...idsToAdd]));
      }
      const alreadyChecked: boolean = prev.includes(main.id);
      if (alreadyChecked) {
        const removeIds: Set<string> = new Set([main.id, ...subs.map((s) => s.id)]);
        return prev.filter((id) => !removeIds.has(id));
      }
      const addIds: string[] =
        subs.length > 0 && !isParentExpanded(main.id)
          ? [main.id, ...subs.map((s) => s.id)]
          : [main.id];
      return Array.from(new Set([...prev, ...addIds]));
    });
    lastClickedMainIdxRef.current = visibleIdx;
  };

  const toggleSelectSub = (subId: string): void => {
    setSelectedItemIds((prev) =>
      prev.includes(subId) ? prev.filter((id) => id !== subId) : [...prev, subId],
    );
  };

  const toggleSelectGroup = (mains: ProjectItemDto[]): void => {
    const demandRoots = mains.filter((m) => m.itemKind !== 'group');
    const mainIds: string[] = demandRoots.map((m) => m.id);
    const allMainSelected: boolean =
      mainIds.length > 0 && mainIds.every((id) => selectedSet.has(id));
    const allRelatedIds: string[] = [];
    for (const m of demandRoots) {
      allRelatedIds.push(m.id);
      for (const s of childrenByParentId.get(m.id) ?? []) {
        if (s.itemKind !== 'group') allRelatedIds.push(s.id);
      }
    }
    if (allMainSelected) {
      const rem: Set<string> = new Set(allRelatedIds);
      setSelectedItemIds((prev) => prev.filter((id) => !rem.has(id)));
    } else {
      setSelectedItemIds((prev) => Array.from(new Set([...prev, ...allRelatedIds])));
    }
  };

  // ==================== Mutations ====================

  const toggleItemStatusMutation = useMutation({
    mutationFn: (item: ProjectItemDto) =>
      api.requirements.updateItemMetadata(projectId as string, item.id, {
        expectedLockVersion: item.lockVersion,
        status: item.status === 'inactive' ? 'active' : 'inactive',
      }),
    retry: false,
    onSuccess: (updated: ProjectItemDto) => {
      toast.success(
        updated.status === 'inactive'
          ? `已停用条目「${updated.itemCode}」`
          : `已恢复启用条目「${updated.itemCode}」`,
      );
      setConfirmDeactivateItem(null);
      setSelectedItemIds((prev) => prev.filter((id) => id !== updated.id));
      void queryClient.invalidateQueries({ queryKey: ['items', projectId] });
      void queryClient.invalidateQueries({ queryKey: ['overview', projectId] });
    },
    onError: (err: unknown) => {
      if (isApiConflictError(err)) {
        void queryClient.invalidateQueries({ queryKey: ['items', projectId] });
        void queryClient.invalidateQueries({ queryKey: ['overview', projectId] });
        toast.error(`${extractApiErrorMessage(err, '条目已被他人更新')}（已自动刷新最新清单，请核对后重试）`);
        return;
      }
      toast.error(extractApiErrorMessage(err, '更新条目状态失败'));
    },
  });

  const importPreviewMutation = useMutation({
    mutationFn: (payload: { fileName: string; base64Content: string }) =>
      api.requirements.previewStandardExcel(projectId as string, payload),
    retry: false,
    onSuccess: (data:ImportItemsPreviewResponse)=>{
      try{
        if(!data.rows.length)throw Error('未找到设备');
        if (items.length > 0 && data.errorCount === 0 && data.versionDiff) {
          setUpgradePreview(data);
          return;
        }
        startSheet(previewRows(data.rows,items),'导入预览 · '+data.mainCount+' 主项 '+data.subCount+' 配套',
          [...data.cleaningHighlights??[],...data.footerNotes,...data.rows.flatMap(r=>r.warnings.filter(w=>!w.includes('项目内已存在')).map(w=>r.itemCode+' '+w))]);
      }catch(err){toast.error(String(err))}
    },
    onError:(err:unknown)=>toast.error(extractApiErrorMessage(err,'读取 Excel 失败')),
  });

  const commitWholeListMutation = useMutation({
    mutationFn: async (preview: ImportItemsPreviewResponse) => {
      const valid = preview.rows.filter((r) => !r.errors?.length);
      return api.requirements.commitImportItems(projectId as string, {
        replaceWholeList: true,
        fileName: preview.fileName,
        idempotencyKey: generateIdempotencyKey('list-upgrade'),
        rows: valid.map((r, idx) => ({
          itemCode: r.itemCode,
          name: r.name,
          modelSpec: r.modelSpec ?? null,
          parentCode: r.parentCode ?? null,
          itemKind: r.itemKind ?? 'demand',
          itemRole: r.itemRole,
          assemblyGroup: r.assemblyGroup ?? null,
          equipmentClass: r.equipmentClass,
          categoryPath: r.categoryPath ?? null,
          quantityRaw: r.quantityRaw ?? null,
          quantityNum: r.quantityNum ?? null,
          unit: r.unit ?? null,
          specs: r.specs ?? [],
          operatingConditions: r.operatingConditions ?? null,
          sourceNote: r.sourceNote ?? null,
          sortOrder: (idx + 1) * 10,
        })),
      });
    },
    retry: false,
    onSuccess: (res) => {
      setUpgradePreview(null);
      toast.success(
        `已激活新版清单 V${res.listVersionNo ?? activeListVersionNo + 1}（新增 ${res.createdCount} · 修改 ${res.modifiedCount ?? 0} · 停用 ${res.deactivatedCount ?? 0} · 未变 ${res.unchangedCount ?? 0}）`,
      );
      void queryClient.invalidateQueries({ queryKey: ['items', projectId] });
      void queryClient.invalidateQueries({ queryKey: ['project', projectId] });
      void queryClient.invalidateQueries({ queryKey: ['item-list-versions', projectId] });
      void queryClient.invalidateQueries({ queryKey: ['workbench-tree', projectId] });
      void queryClient.invalidateQueries({ queryKey: ['overview', projectId] });
    },
    onError: (err: unknown) => {
      if (isApiConflictError(err)) {
        void queryClient.invalidateQueries({ queryKey: ['items', projectId] });
        void queryClient.invalidateQueries({ queryKey: ['project', projectId] });
        toast.error(`${extractApiErrorMessage(err, '清单已被他人修改，整批导入已安全回滚')}（已自动刷新最新清单，请重新预检提交）`);
        setUpgradePreview(null);
        return;
      }
      toast.error(extractApiErrorMessage(err, '整表升级失败'));
    },
  });

  const createPlanMutation = useMutation({
    mutationFn: () =>
      api.requirements.createPackagePlan(projectId as string, {
        name: planName.trim(),
        description: planDesc.trim() || undefined,
        isDefault: plans.length === 0,
      }),
    retry: false,
    onSuccess: (created: PackagePlanDto) => {
      toast.success(`分包方案「${created.name}」已建立`);
      setOpenPlanModal(false);
      setPlanName('');
      setPlanDesc('');
      setActivePlanId(created.id);
      setScopeFilter({ kind: 'all' });
      void queryClient.invalidateQueries({ queryKey: ['package-plans', projectId] });
    },
    onError: (err: unknown) => toast.error(extractApiErrorMessage(err, '建立分包方案失败')),
  });

  // 底部悬浮黑条一步建包：若项目尚无分包方案，自动先建「默认分包方案」再建包，彻底零门槛！
  const quickCreatePkgMutation = useMutation({
    mutationFn: async (): Promise<{ planId: string; pkg: PackageDto }> => {
      if (!projectId) throw new Error('缺少项目 ID');
      if (selectedItemIds.length === 0) throw new Error('请先勾选设备');

      let targetPlan: PackagePlanDto | undefined = currentPlan;
      if (!targetPlan) {
        targetPlan = await api.requirements.createPackagePlan(projectId, {
          name: '默认分包方案',
          description: '快捷建包自动创建',
          isDefault: true,
        });
      }

      const nextCode: string = generateNextPackageCode(
        targetPlan.packages.map((p: PackageDto) => p.code),
      );
      const finalName: string =
        quickPkgName.trim() || `采购分包 ${targetPlan.packages.length + 1}`;
      const demandSelectedIds = selectedItemIds.filter(
        (id) => itemById.get(id)?.itemKind !== 'group',
      );
      if (demandSelectedIds.length === 0) throw new Error('请先勾选具体设备或配套条目');
      const createdPkg: PackageDto = await api.requirements.createPackage(projectId, {
        planId: targetPlan.id,
        code: nextCode,
        name: finalName,
        itemIds: demandSelectedIds,
      });
      return { planId: targetPlan.id, pkg: createdPkg };
    },
    retry: false,
    onSuccess: ({ planId, pkg }) => {
      toast.success(`已建成新分包「${pkg.code} ${pkg.name}」（含 ${pkg.itemIds.length} 项）`);
      setActivePlanId(planId);
      setSelectedItemIds([]);
      setQuickPkgName('');
      setQuickPkgDirty(false);
      void queryClient.invalidateQueries({ queryKey: ['package-plans', projectId] });
      void queryClient.invalidateQueries({ queryKey: ['overview', projectId] });
    },
    onError: (err: unknown) => toast.error(extractApiErrorMessage(err, '新建分包失败')),
  });

  const updatePkgItemsMutation = useMutation({
    mutationFn: ({
      packageId,
      itemIds,
    }: {
      packageId: string;
      itemIds: string[];
      successMsg: string;
    }) =>
      api.requirements.updatePackageItems(projectId as string, packageId, {
        itemIds: itemIds.filter((id) => itemById.get(id)?.itemKind !== 'group'),
      }),
    retry: false,
    onSuccess: (_data, vars) => {
      toast.success(vars.successMsg);
      setSelectedItemIds([]);
      void queryClient.invalidateQueries({ queryKey: ['package-plans', projectId] });
      void queryClient.invalidateQueries({ queryKey: ['overview', projectId] });
    },
    onError: (err: unknown) => toast.error(extractApiErrorMessage(err, '更新包内条目失败')),
  });

  const deletePkgMutation = useMutation({
    mutationFn: (packageId: string) =>
      api.requirements.deletePackage(projectId as string, packageId),
    retry: false,
    onSuccess: () => {
      toast.success('采购包已删除（设备清单条目完好保留）');
      setScopeFilter({ kind: 'all' });
      void queryClient.invalidateQueries({ queryKey: ['package-plans', projectId] });
      void queryClient.invalidateQueries({ queryKey: ['overview', projectId] });
    },
    onError: (err: unknown) => toast.error(extractApiErrorMessage(err, '删除采购包失败')),
  });

  const openCreateItem=()=>startSheet([rowOf()],'新增设备');
  const openEditItem=(item:ProjectItemDto)=>startSheet([rowOf(item,items)],'修订设备');

  const handleExcelSelect = async (file: File): Promise<void> => {
    const buf: ArrayBuffer = await file.arrayBuffer();
    const bytes: Uint8Array = new Uint8Array(buf);
    let binary: string = '';
    for (let i: number = 0; i < bytes.byteLength; i += 1) {
      binary += String.fromCharCode(bytes[i]);
    }
    const base64Content: string = btoa(binary);
    importPreviewMutation.mutate({ fileName: file.name, base64Content });
  };

  const detailItem: ProjectItemDto | null = detailItemId
    ? (itemById.get(detailItemId) ?? null)
    : null;
  const detailParent: ProjectItemDto | null =
    detailItem?.parentId ? (itemById.get(detailItem.parentId) ?? null) : null;
  const detailChildren: ProjectItemDto[] = detailItem
    ? (childrenByParentId.get(detailItem.id) ?? [])
    : [];
  const detailPkgLabels: string[] = useMemo(() => {
    if (!detailItem) return [];
    const pkg = itemPkgMap.get(detailItem.id);
    return pkg ? [`${pkg.code} ${pkg.name}`] : [];
  }, [detailItem, itemPkgMap]);

  const selectedInActivePkgCount: number = useMemo(() => {
    if (!activeFilterPkg) return 0;
    const set: Set<string> = new Set(activeFilterPkg.itemIds);
    return selectedItemIds.filter((id) => set.has(id)).length;
  }, [activeFilterPkg, selectedItemIds]);

  const allVisibleMainsSelected: boolean =
    orderedVisibleMains.length > 0 &&
    orderedVisibleMains.every((m: ProjectItemDto) => selectedSet.has(m.id));

  let runningMainIdx: number = 0;

  const showPackages = Boolean(currentPlan?.packages.length);
  const listRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    listRef.current?.scrollTo(0, 0);
  }, [keyword, groupBy, scopeFilter, activePlanId]);

  const showRemarks=items.some(i=>!!splitSourceNote(i.currentRevision?.sourceNote).remark);
  function applyReadingMode(next:ReadingMode) {
    const scroller=listRef.current;
    const stickyBottom=scroller?measureStickyBottom(scroller):0;
    const anchor=Array.from(scroller?.querySelectorAll<HTMLElement>('.eq-line')??[]).find(el=>el.getBoundingClientRect().bottom>stickyBottom+1);
    const offset=anchor?anchor.getBoundingClientRect().top-stickyBottom:0;
    setReadingMode(next);
    setParentOpen({});
    setReading({});
    setSearchReading({});
    requestAnimationFrame(()=>{
      if(scroller && anchor?.isConnected){
        const delta=computeScrollAnchorDelta(offset,anchor.getBoundingClientRect().top,measureStickyBottom(scroller));
        if(Math.abs(delta)>0.5) scroller.scrollTop=Math.max(0,scroller.scrollTop+delta);
      }
    });
  }

  function renderEquipment(item: ProjectItemDto, idx: number, geometry: TreeRowGeometry) {
    const subs = childrenByParentId.get(item.id) ?? [];
    return (
      <EquipmentRow
        key={item.id}
        open={(keyword.trim()?searchReading:reading)[item.id]}
        mode={readingMode}
        search={keyword.trim().toLowerCase()}
        changeOpen={state=>(keyword.trim()?setSearchReading:setReading)(old=>({...old,[item.id]:state}))}
        item={item}
        parent={item.parentId ? itemById.get(item.parentId) : undefined}
        siblings={item.parentId ? childrenByParentId.get(item.parentId) : undefined}
        components={subs}
        expanded={subs.length > 0 && isParentExpanded(item.id)}
        geometry={geometry}
        checked={selectedSet.has(item.id)}
        flat={groupBy === 'flat'}
        pkg={itemPkgMap.get(item.id)}
        showPackages={showPackages}
        busy={toggleItemStatusMutation.isPending}
        select={(shift) => (item.parentId ? toggleSelectSub(item.id) : toggleSelectMain(item, idx, shift))}
        toggleChildren={() => toggleExpandParent(item.id)}
        filterPackage={(packageId) => setScopeFilter({ kind: 'package', packageId })}
        view={() => setDetailItemId(item.id)}
        edit={() => openEditItem(item)}
        history={() => setHistoryItemId(item.id)}
        canWrite={canWrite}
        canViewPrice={canViewPrice}
        changeStatus={() =>
          item.status === 'inactive' ? toggleItemStatusMutation.mutate(item) : setConfirmDeactivateItem(item)
        }
      />
    );
  }

  const visibleIds=new Set(filteredMains.flatMap(m=>[m.id,...(childrenByParentId.get(m.id)??[]).map(c=>c.id)]));
  const outside=selectedItemIds.filter(id=>!visibleIds.has(id)).length;
  const workIds=selectedItemObjects.filter(i=>i.status==='active'&&i.itemKind==='demand').map(i=>i.id);
  const editRows=(list:ProjectItemDto[])=>startSheet(list.length?list.map(x=>rowOf(x,items)):[rowOf()],'编辑清单');
  if(session&&projectId)return <SheetEditor session={session} projectId={projectId} storageKey={storageKey} items={items}
    close={ids=>{setSession(null);if(ids)setAffected(ids)}}/>;
  const scopeName = activeFilterPkg?.name ?? (scopeFilter.kind === 'unassigned' ? '未入包' : '全部设备');

  return (
    <div
      ref={pane}
      role={isFullscreen ? 'dialog' : undefined}
      aria-modal={isFullscreen || undefined}
      aria-label="设备清单"
      className={isFullscreen ? 'equipment-page eq-fullscreen' : 'equipment-page'}
    >
      {fields&&projectInfo&&<Fields project={projectInfo} items={items} close={()=>showFields(false)} select={ids=>setSelectedItemIds(old=>[...new Set([...old,...ids])])}/>}
      <h1 className="sr-only">设备清单与分包</h1>
      <div className="equipment-panel">
        {!!affected.length&&<div className="px-3 py-2 bg-amber-50 text-sm">影响 {affected.length} 条询价，原函未变。<Link className="text-zinc-600 hover:text-zinc-950 hover:underline" to={'/projects/'+projectId+'/workbench?correct='+affected.join(',')}>核对修正函</Link></div>}
        <div className="eq-toolbar">
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button type="button" className="eq-scope" title="切换设备范围、分包及方案">
                <span className="truncate">{scopeName}</span>
                <ChevronDown size={16} />
              </button>
            </DropdownMenuTrigger>
            <SearchMenuContent align="start" className="w-64" placeholder="搜分包、方案或首字母">{matches=><>
              {matches('全部设备') && <DropdownMenuItem onSelect={() => setScopeFilter({ kind: 'all' })}>
                <Layers />
                全部设备 <span className="ml-auto">{totalMainCount} 主项</span>
              </DropdownMenuItem>}
              {matches('未入包') && <DropdownMenuItem onSelect={() => setScopeFilter({ kind: 'unassigned' })}>
                <Package />
                未入包 <span className="ml-auto">{unassignedMainCount} 主项</span>
              </DropdownMenuItem>}
              {(currentPlan?.packages ?? []).filter(pkg=>matches(pkg.code,pkg.name)).map((pkg) => (
                <DropdownMenuItem
                  key={pkg.id}
                  onSelect={() => setScopeFilter({ kind: 'package', packageId: pkg.id })}
                >
                  <span className="truncate">
                    {pkg.code} {pkg.name}
                  </span>
                  <span className="ml-auto shrink-0">{pkg.itemIds.length} 项</span>
                </DropdownMenuItem>
              ))}
              <DropdownMenuSeparator />
              {plans.some(pl=>matches(pl.name))&&<DropdownMenuLabel>分包方案</DropdownMenuLabel>}
              {plans.filter(pl=>matches(pl.name)).map((pl) => (
                <DropdownMenuItem key={pl.id} onSelect={() => setActivePlanId(pl.id)}>
                  <span className="truncate">
                    {pl.name} · {pl.packages.length} 包
                  </span>
                  {currentPlan?.id === pl.id && <Check className="ml-auto" />}
                </DropdownMenuItem>
              ))}
              {canWrite && matches('新建方案') && <DropdownMenuItem onSelect={() => setOpenPlanModal(true)}>
                <FolderPlus />
                新建方案
              </DropdownMenuItem>}
            </>}</SearchMenuContent>
          </DropdownMenu>
          <span className="eq-count">
            {!keyword && scopeFilter.kind === 'all' && totalGroupCount > 0 && `${totalGroupCount} 机组 · `}
            {!keyword && scopeFilter.kind === 'all'
              ? totalMainCount
              : filteredMains.filter(
                  (m) => m.itemKind !== 'group' && (m.itemRole ?? 'main') === 'main',
                ).length}{' '}
            主项
            {!keyword && scopeFilter.kind === 'all' && totalSubCount > 0 && (
              <>
                {' '}
                · {totalSubCount} 配套
                <span className="hidden lg:inline"> · 共 {totalMainCount + totalSubCount} 项</span>
              </>
            )}
            {showPackages && unassignedMainCount === 0 && ' · 全部入包'}
          </span>
          {items.length > 0 && activeListVersionNo > 0 ? (
            <button
              type="button"
              onClick={() => setListVersionsOpen(true)}
              title="查看设备清单版本历史与换版记录"
              className="inline-flex h-6 shrink-0 items-center gap-1 rounded-full border border-emerald-200 bg-emerald-50 px-2.5 text-xs font-semibold text-emerald-800 transition-colors hover:bg-emerald-100"
            >
              <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
              <span>清单 V{activeListVersionNo} · 当前激活</span>
            </button>
          ) : null}
          <div role="group" aria-label="整表阅读方式" className="eq-reader">
            {(['精简清单','技术摘要','完整资料'] as const).map((mode,i)=>(
              <button key={mode} type="button" title={mode} aria-label={mode}
                aria-pressed={mode===readingMode} onClick={()=>applyReadingMode(mode)}>
                {['简表','摘要','全文'][i]}
              </button>
            ))}
          </div>
          <span aria-hidden="true" className="hidden xl:block h-4 w-px bg-slate-200 shrink-0" />
          <div className="eq-search">
            <Search size={15} />
            <Input
              value={keyword}
              aria-label="搜索设备"
              placeholder="编号 / 名称"
              title="按编号、设备名称、规格、工况或参数搜索"
              onChange={(e) => setKeyword(e.target.value)}
            />
            {keyword && (
              <button type="button" aria-label="清空搜索" onClick={() => setKeyword('')}>
                <X size={16} />
              </button>
            )}
          </div>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button className="eq-command eq-filter" type="button" aria-label="清单视图" title="切换视图、展开配套">
                <SlidersHorizontal size={16} />
                <span>{readingMode.startsWith('只看')?readingMode:kind||'视图'}</span>
              </button>
            </DropdownMenuTrigger>
            <SearchMenuContent align="end" className="w-52" placeholder="搜分类、视图或首字母">{matches=><>
              {canWrite && matches('表格编辑 / 粘贴清单') && <DropdownMenuItem onSelect={()=>editRows(items.filter(i=>visibleIds.has(i.id)))}>表格编辑 / 粘贴清单</DropdownMenuItem>}
              {matches('导出 Excel') && <DropdownMenuItem onSelect={()=>void exportSheet(selectedItemObjects.length?selectedItemObjects:items.filter(i=>visibleIds.has(i.id)),items).catch(e=>toast.error(String(e)))}>导出 Excel{selectedItemObjects.length?'（已选）':'（当前范围）'}</DropdownMenuItem>}
              <DropdownMenuSeparator/>
              {matches('按字段筛选 / 同义名称') && <DropdownMenuItem onSelect={()=>showFields(true)}>按字段筛选 / 同义名称</DropdownMenuItem>}
              {kind&&matches('清除分类') && <DropdownMenuItem onSelect={()=>setKind('')}>清除分类 · {kind}</DropdownMenuItem>}
              {Array.from(new Set(items.map(i=>classOf(i.tags)).filter(Boolean))).filter(c=>matches(c)).map(c=><DropdownMenuItem key={c} onSelect={()=>setKind(c)}>分类 · {c}</DropdownMenuItem>)}
              {matches('按工段分组') && <DropdownMenuItem onSelect={() => setGroupBy('category')}>
                按工段分组 {groupBy === 'category' && <Check className="ml-auto" />}
              </DropdownMenuItem>}
              {matches('平铺设备') && <DropdownMenuItem onSelect={() => setGroupBy('flat')}>
                平铺设备 {groupBy === 'flat' && <Check className="ml-auto" />}
              </DropdownMenuItem>}
              <DropdownMenuSeparator />
              <div>
                {readingModes.filter(mode=>matches(mode)).map(mode=><DropdownMenuItem key={mode} onSelect={()=>applyReadingMode(mode)}>{mode}{mode===readingMode&&<Check className="ml-auto"/>}</DropdownMenuItem>)}
                <DropdownMenuSeparator/>
              </div>
              {matches('收起全部配套','展开全部配套') && <DropdownMenuItem onSelect={toggleExpandAllSubs} disabled={!expandableMainIds.length}>
                {allSubsExpanded ? '收起全部配套' : '展开全部配套'}
              </DropdownMenuItem>}
              {inactiveItemCount > 0 && matches('隐藏停用设备','显示停用设备') && <DropdownMenuItem onSelect={() => setShowInactive((v) => !v)}>
                  {showInactive ? '隐藏' : '显示'}停用设备（{inactiveItemCount}）
                </DropdownMenuItem>}
            </>}</SearchMenuContent>
          </DropdownMenu>
          {canWrite && drafts.length>0 && <DropdownMenu>
            <DropdownMenuTrigger asChild><button className="eq-command eq-resume text-zinc-600 hover:text-zinc-950 hover:underline" aria-label="继续草稿">草稿 {drafts.length}</button></DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuLabel>继续本机草稿</DropdownMenuLabel>
              {drafts.map(d=><DropdownMenuItem key={d.draftKey} onSelect={()=>resumeDraft(d)}>
                <div className="max-w-64"><div className="truncate">{d.first || d.rows[0]?.name || d.title} · {d.count ?? d.rows.length} 项</div>
                <div className="text-xs text-zinc-500">{d.title} · {d.savedAt ? new Date(d.savedAt).toLocaleString('zh-CN') : '早期草稿'}</div></div>
              </DropdownMenuItem>)}
            </DropdownMenuContent>
          </DropdownMenu>}
          {canWrite && (
            <>
              <button className="eq-command eq-edit-start" aria-label="编辑清单" disabled={!viewer || !visibleIds.size} onClick={()=>editRows(items.filter(i=>visibleIds.has(i.id)))}>编辑<span>清单</span></button>
              <input
                ref={fileInputRef}
                type="file"
                accept=".xlsx"
                className="hidden"
                onChange={(e: React.ChangeEvent<HTMLInputElement>) => {
                  const f: File | undefined = e.target.files?.[0];
                  if (f) {
                    void handleExcelSelect(f);
                    e.target.value = '';
                  }
                }}
              />
              <button
                type="button"
                className="eq-command eq-upload"
                aria-label="导入 Excel"
                title="导入 Excel"
                onClick={() => fileInputRef.current?.click()}
                disabled={importPreviewMutation.isPending}
              >
                <Upload size={16} />
                <span>{importPreviewMutation.isPending ? '读取中' : '导入 Excel'}</span>
              </button>
              <button
                type="button"
                className="eq-command eq-new"
                aria-label="新增设备"
                title="新增设备"
                disabled={!viewer}
                onClick={openCreateItem}
              >
                <Plus size={17} />
                <span>新增<span>设备</span></span>
              </button>
            </>
          )}
          <PaneControls expanded={isFullscreen} change={toggleFullscreen} name="设备清单" />
        </div>
        {/* 选中某个具体分包时的 1 行快捷上下文操作条 */}
        {activeFilterPkg ? (
          <div className="mx-3 mt-2 flex flex-wrap items-center justify-between gap-2 rounded-lg bg-[var(--m-graphite-dark)] px-4 py-2 text-xs text-white shrink-0">
            <div className="flex flex-wrap items-center gap-2">
              <span className="rounded bg-white/15 px-1.5 py-0.5 font-mono text-xs">
                {activeFilterPkg.code}
              </span>
              <span className="font-semibold">{activeFilterPkg.name}</span>
              <span className="text-slate-200 tabular-nums">
                已装入 {activeFilterPkg.itemIds.length} 项
                {activeFilterPkg.ownerName ? ` · 负责：${activeFilterPkg.ownerName}` : ''}
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              <Button
                size="sm"
                asChild
                className="h-7 bg-white text-[var(--m-graphite-dark)] hover:bg-blue-50 text-xs font-semibold"
              >
                <Link to={`/projects/${projectId}/workbench?packageId=${activeFilterPkg.id}`}>
                  <Scale className="mr-1 h-3 w-3" />
                  {canViewPrice ? '按此包去比价' : '按此包对比'}
                </Link>
              </Button>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="h-7 text-xs text-slate-100 hover:bg-white/15 hover:text-white"
                onClick={() => setSelectedItemIds(activeFilterPkg.itemIds)}
              >
                勾选本包全部
              </Button>
              {canWrite ? (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="h-7 text-xs text-red-200 hover:bg-red-500/20 hover:text-white"
                  onClick={() => setConfirmDeletePkg(activeFilterPkg)}
                >
                  <Trash2 className="mr-1 h-3 w-3" />
                  删除此包
                </Button>
              ) : null}
              <button
                type="button"
                onClick={() => setScopeFilter({ kind: 'all' })}
                className="h-7 px-2 text-xs text-slate-200 hover:text-white"
              >
                看全部
              </button>
            </div>
          </div>
        ) : null}
        <div ref={listRef} className="eq-scroll" data-selection={selectedItemIds.length > 0}>
          {itemsError ? (
            <div className="p-12 text-center space-y-3">
              <div className="text-sm font-semibold text-red-700">
                加载设备清单失败：{extractApiErrorMessage(itemsErr, '网络或服务异常')}
              </div>
              <div className="flex items-center justify-center gap-2">
                <Button type="button" size="sm" variant="outline" onClick={() => void refetchItems()}>
                  重新加载
                </Button>
                <Button type="button" size="sm" asChild>
                  <Link to="/">返回项目列表</Link>
                </Button>
              </div>
            </div>
          ) : itemsLoading ? (
            <div className="space-y-3 p-5">
              {Array.from({ length: 8 }).map((_, idx: number) => (
                <Skeleton key={idx} className="h-10 w-full" />
              ))}
            </div>
          ) : filteredMains.length === 0 ? (
            <div className="p-14 text-center text-sm text-zinc-500">
              <FileSpreadsheet className="mx-auto mb-2 h-8 w-8 text-zinc-300" />
              {items.length === 0
                ? '尚无项目设备条目。请点击右上角「导入 Excel」或「新增设备」。'
                : '当前筛选或搜索条件下没有匹配设备。'}
            </div>
          ) : (
            <table ref={trackScreenPixel} className="equipment-table" aria-label="设备清单" data-packages={showPackages} data-remarks={showRemarks} data-mode={readingMode}>
              <thead>
                <tr>
                  <th className="eq-pick">
                    <Checkbox
                      checked={allVisibleMainsSelected}
                      aria-label="全选当前设备"
                      onCheckedChange={() => toggleSelectGroup(orderedVisibleMains)}
                    />
                  </th>
                  <th className="eq-number">采购编号</th>
                  <th className="eq-identity"><span className="eq-code-inline">采购编号 / </span>设备名称</th>
                  <th className="eq-model">初选规格</th>
                  <th className="eq-amount">数量<span className="eq-power-inline">功率</span></th>
                  <th className="eq-watts">功率</th>
                  <th className="eq-remark">备注</th>
                  {showPackages && <th className="eq-package-col">所属分包</th>}
                  <th className="eq-progress">询价 / 报价</th>
                  <th className="eq-actions">操作</th>
                </tr>
              </thead>
              <tbody>
                {groupedMains.flatMap((group: MainItemGroup): React.ReactNode[] => {
                  const isGrpCollapsed: boolean = Boolean(collapsedGroups[group.key]);
                  const grpDemandRoots = group.mains.filter((m) => m.itemKind !== 'group');
                  const grpSelectedCnt: number = grpDemandRoots.filter((m) => selectedSet.has(m.id)).length;
                  const allGrpSelected: boolean =
                    grpDemandRoots.length > 0 && grpSelectedCnt === grpDemandRoots.length;
                  const someGrpSelected: boolean = grpSelectedCnt > 0 && grpSelectedCnt < grpDemandRoots.length;

                  const groupRows: React.ReactNode[] = [];
                  if (groupBy === 'category') {
                    const family = grpDemandRoots.flatMap(m => [m,...(childrenByParentId.get(m.id) ?? [])]);
                    const grpGroupCnt = group.mains.filter((i) => i.itemKind === 'group').length;
                    const grpMainCnt = family.filter(
                      (i) => (i.itemRole ?? (i.parentId ? 'accessory' : 'main')) === 'main',
                    ).length;
                    const grpSubCnt = family.length - grpMainCnt;
                    const sent = family.filter(i=>i.progress?.sent).length;
                    const quoted = family.filter(i=>i.progress?.quoted).length;
                    const locked = family.filter(i=>i.progress?.locked).length;
                    groupRows.push(
                      <tr key={`grp-${group.key}`} className="eq-group">
                        <td className="eq-pick">
                          <Checkbox
                            checked={allGrpSelected ? true : someGrpSelected ? 'indeterminate' : false}
                            aria-label={`整组勾选 ${group.label}`}
                            onCheckedChange={() => toggleSelectGroup(grpDemandRoots)}
                          />
                        </td>
                        <td colSpan={showPackages ? 9 : 8}>
                          <div className="flex items-center justify-between gap-2">
                            <button
                              type="button"
                              aria-expanded={!isGrpCollapsed}
                              onClick={() =>
                                setCollapsedGroups((prev) => ({
                                  ...prev,
                                  [group.key]: !prev[group.key],
                                }))
                              }
                              className="inline-flex items-center gap-1.5 text-xs font-semibold text-zinc-800 hover:text-zinc-950"
                            >
                              {isGrpCollapsed ? (
                                <ChevronRight className="h-3.5 w-3.5 text-zinc-500" />
                              ) : (
                                <ChevronDown className="h-3.5 w-3.5 text-zinc-500" />
                              )}
                              <span>{group.label}</span>
                              <span className="font-normal text-zinc-500 tabular-nums">
                                {grpGroupCnt > 0 ? `${grpGroupCnt} 机组 · ` : ''}
                                {grpMainCnt} 主项 · {grpSubCnt} 配套
                              </span>
                            </button>
                            <div className="flex items-center gap-2 text-xs tabular-nums">
                              {family.some(i=>i.progress) && <span className="eq-stage-progress">
                                {sent || quoted || locked ? `已询 ${sent} · 有报价 ${quoted} · 有锁定 ${locked} 项` : family.some(i=>i.progress?.pending||i.progress?.history) ? '暂无当前报价' : '尚未发询'}
                              </span>}
                              {grpSelectedCnt > 0 ? (
                                <span className="rounded bg-[var(--m-graphite-dark)] px-1.5 py-0.5 text-xs text-white">
                                  已选 {grpSelectedCnt}
                                </span>
                              ) : null}
                              {!showPackages ? null : group.unassignedCount > 0 ? (
                                <span className="text-amber-700">未入包 {group.unassignedCount}</span>
                              ) : (
                                <span className="text-emerald-700">全入包</span>
                              )}
                            </div>
                          </div>
                        </td>
                      </tr>,
                    );
                  }

                  if (!isGrpCollapsed) {
                    const segments: Array<{ assemblyGroup: string | null; roots: ProjectItemDto[] }> = [];
                    const segMap = new Map<string, { assemblyGroup: string; roots: ProjectItemDto[] }>();
                    for (const item of group.mains) {
                      const ag = (item.assemblyGroup ?? '').trim() || null;
                      if (!ag) {
                        segments.push({ assemblyGroup: null, roots: [item] });
                      } else {
                        const existing = segMap.get(ag);
                        if (existing) {
                          existing.roots.push(item);
                        } else {
                          const created = { assemblyGroup: ag, roots: [item] };
                          segMap.set(ag, created);
                          segments.push(created);
                        }
                      }
                    }

                    for (const seg of segments) {
                      const agKey = seg.assemblyGroup ? `${group.key}::${seg.assemblyGroup}` : null;
                      const isAgCollapsed = agKey ? Boolean(collapsedAssemblies[agKey]) : false;
                      // 若段内已有正式「机组」归组行（itemKind === 'group'），提取作顶级标题行，避免重复展示两行机组
                      const groupHeaderItem = seg.assemblyGroup
                        ? seg.roots.find((m) => m.itemKind === 'group')
                        : undefined;
                      const memberRoots = groupHeaderItem
                        ? seg.roots.filter((m) => m.id !== groupHeaderItem.id)
                        : seg.roots;
                      if (seg.assemblyGroup && agKey) {
                        const agFamily = memberRoots.flatMap((m) => [m, ...(childrenByParentId.get(m.id) ?? [])]);
                        const agMainCnt = agFamily.filter(
                          (i) => (i.itemRole ?? (i.parentId ? 'accessory' : 'main')) === 'main',
                        ).length;
                        const agSubCnt = agFamily.length - agMainCnt;
                        const agSelCnt = memberRoots.filter((m) => selectedSet.has(m.id)).length;
                        const agAllSel = memberRoots.length > 0 && agSelCnt === memberRoots.length;
                        const agSomeSel = agSelCnt > 0 && agSelCnt < memberRoots.length;
                        const groupTitle = groupHeaderItem?.currentRevision?.name
                          ? groupHeaderItem.currentRevision.name.replace(/\r?\n/g, ' · ')
                          : seg.assemblyGroup;
                        groupRows.push(
                          <tr key={`ag-${agKey}`} className="eq-assembly-group">
                            <td className="eq-pick">
                              <Checkbox
                                checked={agAllSel ? true : agSomeSel ? 'indeterminate' : false}
                                aria-label={`整组勾选机组 ${seg.assemblyGroup}`}
                                onCheckedChange={() => toggleSelectGroup(memberRoots)}
                              />
                            </td>
                            <td colSpan={showPackages ? 9 : 8}>
                              <div className="flex flex-wrap items-center justify-between gap-2">
                                <button
                                  type="button"
                                  aria-expanded={!isAgCollapsed}
                                  onClick={() =>
                                    setCollapsedAssemblies((prev) => ({
                                      ...prev,
                                      [agKey]: !prev[agKey],
                                    }))
                                  }
                                  className="inline-flex items-center gap-2 text-sm font-bold text-slate-900 hover:text-slate-950"
                                >
                                  {isAgCollapsed ? (
                                    <ChevronRight className="h-4 w-4 text-slate-500" />
                                  ) : (
                                    <ChevronDown className="h-4 w-4 text-slate-500" />
                                  )}
                                  {groupHeaderItem?.itemCode && (
                                    <span className="font-mono text-xs font-bold text-slate-700">
                                      {groupHeaderItem.itemCode}
                                    </span>
                                  )}
                                  <span className="rounded bg-slate-100 px-1.5 py-0.5 text-xs font-semibold text-slate-800 border border-slate-200">
                                    机组
                                  </span>
                                  <span>{groupTitle}</span>
                                  <span className="text-xs font-normal text-slate-500 tabular-nums">
                                    {agMainCnt} 主项{agSubCnt > 0 ? ` · ${agSubCnt} 配套/子项` : ''}
                                  </span>
                                </button>
                                {groupHeaderItem && (
                                  <button
                                    type="button"
                                    onClick={() => setDetailItemId(groupHeaderItem.id)}
                                    className="text-xs font-normal text-slate-500 hover:text-slate-900 hover:underline"
                                  >
                                    机组详情
                                  </button>
                                )}
                              </div>
                            </td>
                          </tr>,
                        );
                      }

                      if (!isAgCollapsed) {
                        const baseDepth = seg.assemblyGroup ? 1 : 0;
                        const visibleEntries: Array<{ item: ProjectItemDto; mainIdx: number; depth: number }> = [];
                        const collectVisible = (node: ProjectItemDto, mainIdx: number, depth: number) => {
                          visibleEntries.push({ item: node, mainIdx, depth });
                          const subs = childrenByParentId.get(node.id) ?? [];
                          if (subs.length > 0 && isParentExpanded(node.id)) {
                            for (const sub of subs) {
                              collectVisible(sub, mainIdx, depth + 1);
                            }
                          }
                        };
                        for (const item of memberRoots) {
                          const myIdx: number = runningMainIdx++;
                          collectVisible(item, myIdx, baseDepth);
                        }
                        const geometries = computeVisibleTreeGeometry(visibleEntries, (entry) => entry.depth);
                        visibleEntries.forEach((entry, idx) => {
                          groupRows.push(renderEquipment(entry.item, entry.mainIdx, geometries[idx]));
                        });
                      }
                    }
                  }
                  return groupRows;
                })}
              </tbody>
            </table>
          )}
        </div>
      </div>

      {/* 底部悬浮操作岛（选中任意设备立刻浮现，一步建包 / 装入已有包 / 移出当前包！窄屏自动抬高避开右下角平台角标） */}
      {selectedItemIds.length > 0 ? (
        <div className="no-print fixed bottom-16 xl:bottom-4 left-1/2 z-50 w-[min(94vw,920px)] -translate-x-1/2 rounded-xl bg-[var(--m-graphite-dark)] px-4 py-2.5 text-white shadow-2xl ring-1 ring-white/15">
          <div className="flex flex-wrap items-center justify-between gap-2.5">
            <div className="flex flex-wrap items-center gap-2 text-xs shrink-0">
              <span className="inline-flex h-5 min-w-[22px] items-center justify-center rounded-full bg-white px-1.5 font-semibold text-[var(--m-graphite-dark)] tabular-nums text-xs">
                {selectedItemIds.length}
              </span>
              <span className="text-slate-100">项已选{outside?' · 筛选外 '+outside:''}</span>
              {canWrite ? (
                <button
                  type="button"
                  onClick={()=>editRows(selectedItemObjects)}
                  className="inline-flex h-7 items-center rounded-md border border-white/20 bg-white/10 px-2.5 text-xs font-medium text-white transition-colors hover:bg-white/20"
                >
                  批量编辑
                </button>
              ) : null}
              {workIds.length>0&&<>
                {canWrite ? (
                  <Link
                    className="inline-flex h-7 items-center rounded-md bg-white px-2.5 text-xs font-semibold text-[var(--m-graphite-dark)] transition-colors hover:bg-blue-50"
                    to={'/projects/'+projectId+'/workbench?invite=1&items='+workIds.join(',')}
                  >
                    发起询价
                  </Link>
                ) : null}
                <Link
                  className="inline-flex h-7 items-center rounded-md border border-white/20 px-2.5 text-xs font-medium text-slate-100 transition-colors hover:bg-white/15 hover:text-white"
                  to={'/projects/'+projectId+'/workbench?tab=comparison&items='+workIds.join(',')}
                >
                  {canViewPrice ? '去比价' : '去对比'}
                </Link>
              </>}
              {currentPlan ? (
                <span className="hidden sm:inline text-xs text-slate-300">
                  · 方案「{currentPlan.name}」
                </span>
              ) : null}
            </div>

            <div className="flex flex-1 flex-wrap items-center justify-end gap-1.5 min-w-[200px]">
              {canWrite ? (
              <>
              <div className="flex flex-1 items-center gap-1.5 min-w-[200px] max-w-[340px]">
                <Input
                  value={quickPkgName}
                  onChange={(e: React.ChangeEvent<HTMLInputElement>) => {
                    setQuickPkgName(e.target.value);
                    setQuickPkgDirty(true);
                  }}
                  onKeyDown={(e: React.KeyboardEvent<HTMLInputElement>) => {
                    if (e.key === 'Enter' && !quickCreatePkgMutation.isPending) {
                      e.preventDefault();
                      quickCreatePkgMutation.mutate();
                    }
                  }}
                  placeholder="输入新分包名，按回车建包..."
                  aria-label="新分包名称"
                  className="h-7 border-white/25 bg-white/10 text-xs text-white placeholder:text-slate-300 focus-visible:ring-white/40"
                />
                <Button
                  type="button"
                  size="sm"
                  disabled={quickCreatePkgMutation.isPending}
                  onClick={() => quickCreatePkgMutation.mutate()}
                  className="h-7 shrink-0 bg-white px-3 text-xs font-semibold text-[var(--m-graphite-dark)] hover:bg-blue-50"
                >
                  <PackagePlus className="mr-1 h-3.5 w-3.5" />
                  {quickCreatePkgMutation.isPending ? '建包中...' : '新建分包'}
                </Button>
              </div>

              {(currentPlan?.packages.length ?? 0) > 0 ? (
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button
                      type="button"
                      size="sm"
                      variant="secondary"
                      disabled={updatePkgItemsMutation.isPending}
                      className="h-7 border border-white/20 bg-white/10 px-2.5 text-xs text-white hover:bg-white/20"
                    >
                      <span>装入已有包</span>
                      <ChevronDown className="ml-1 h-3 w-3" />
                    </Button>
                  </DropdownMenuTrigger>
                  <SearchMenuContent align="end" className="w-56 bg-white" placeholder="搜分包或首字母">{matches=><>
                    {(currentPlan?.packages ?? []).filter(pkg=>matches(pkg.code,pkg.name)).map((pkg: PackageDto) => (
                      <DropdownMenuItem
                        key={pkg.id}
                        className="text-xs justify-between cursor-pointer"
                        onClick={() =>
                          updatePkgItemsMutation.mutate({
                            packageId: pkg.id,
                            itemIds: Array.from(new Set([...pkg.itemIds, ...selectedItemIds])),
                            successMsg: `已将所选 ${selectedItemIds.length} 项加入「${pkg.code} ${pkg.name}」`,
                          })
                        }
                      >
                        <span className="truncate">
                          {pkg.code} {pkg.name}
                        </span>
                        <span className="text-xs text-slate-500 tabular-nums shrink-0 ml-2">
                          现{pkg.itemIds.length}项
                        </span>
                      </DropdownMenuItem>
                    ))}
                  </>}</SearchMenuContent>
                </DropdownMenu>
              ) : null}

              {activeFilterPkg && selectedInActivePkgCount > 0 ? (
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  disabled={updatePkgItemsMutation.isPending}
                  onClick={() => {
                    const nextIds: string[] = activeFilterPkg.itemIds.filter(
                      (id) => !selectedSet.has(id),
                    );
                    updatePkgItemsMutation.mutate({
                      packageId: activeFilterPkg.id,
                      itemIds: nextIds,
                      successMsg: `已从「${activeFilterPkg.name}」移出 ${selectedInActivePkgCount} 项`,
                    });
                  }}
                  className="h-7 border border-amber-300/30 bg-amber-400/20 px-2.5 text-xs text-amber-100 hover:bg-amber-400/30"
                >
                  <Minus className="mr-1 h-3 w-3" />
                  移出本包 ({selectedInActivePkgCount})
                </Button>
              ) : null}
              </>
              ) : null}

              <button
                type="button"
                onClick={() => setSelectedItemIds([])}
                className="h-7 px-2 text-xs text-slate-300 hover:text-white transition-colors"
              >
                清空
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {/* 右侧设备完整详情滑出抽屉 */}
      <ItemDetailDrawer
        item={detailItem}
        parentItem={detailParent}
        childItems={detailChildren}
        packageLabels={detailPkgLabels}
        canWrite={canWrite}
        canViewPrice={canViewPrice}
        onClose={() => setDetailItemId(null)}
        onSelectItem={(it: ProjectItemDto) => setDetailItemId(it.id)}
        onEdit={openEditItem}
        onOpenHistory={(id: string) => setHistoryItemId(id)}
      />

      {/* 停用条目确认 */}
      <AlertDialog
        open={Boolean(confirmDeactivateItem)}
        onOpenChange={(open: boolean) => {
          if (!open) setConfirmDeactivateItem(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              确认停用设备条目「{confirmDeactivateItem?.itemCode}{' '}
              {confirmDeactivateItem?.currentRevision?.name}」？
            </AlertDialogTitle>
            <AlertDialogDescription>
              停用后该条目将从新询价默认清单与项目目标总数中隐藏，但已发出的历史询价范围和历史报价单仍完整保留，随时可恢复启用。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>取消</AlertDialogCancel>
            <AlertDialogAction
              disabled={toggleItemStatusMutation.isPending}
              onClick={() => {
                if (confirmDeactivateItem) toggleItemStatusMutation.mutate(confirmDeactivateItem);
              }}
            >
              {toggleItemStatusMutation.isPending ? '停用中...' : '确认停用'}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* 删除采购包确认 */}
      <AlertDialog
        open={Boolean(confirmDeletePkg)}
        onOpenChange={(open: boolean) => {
          if (!open) setConfirmDeletePkg(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>确认删除采购包「{confirmDeletePkg?.name}」？</AlertDialogTitle>
            <AlertDialogDescription>
              删除采购包仅解除条目与包的归属关系，绝不会删除项目设备条目，也不会影响已发出的历史询价范围。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>取消</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                if (confirmDeletePkg) {
                  deletePkgMutation.mutate(confirmDeletePkg.id);
                  setConfirmDeletePkg(null);
                }
              }}
            >
              确认删除
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* 修订历史弹窗 */}
      <Dialog
        open={Boolean(historyItemId)}
        onOpenChange={(open: boolean) => {
          if (!open) setHistoryItemId(null);
        }}
      >
        <DialogContent className="max-w-xl">
          <DialogHeader>
            <DialogTitle>需求修订历史</DialogTitle>
          </DialogHeader>
          <div className="max-h-[400px] space-y-2 overflow-auto py-2">
            {itemRevisions.map((rev) => (
              <div
                key={rev.id}
                className="rounded-lg border border-zinc-200 bg-zinc-50/60 p-3 text-xs space-y-1"
              >
                <div className="flex items-center justify-between">
                  <Badge variant="outline" className="font-mono">
                    R{rev.revisionNo}
                  </Badge>
                  <span className="text-zinc-500">{rev.createdAt.slice(0, 16)}</span>
                </div>
                <div className="font-medium text-zinc-900">
                  {rev.name} · 数量：{rev.quantityRaw ?? '空白'} {rev.unit ?? ''}
                </div>
                {rev.sourceNote ? (
                  <div className="text-zinc-600">备注：{splitSourceNote(rev.sourceNote).remark || rev.sourceNote}</div>
                ) : null}
                {rev.changeReason ? (
                  <div className="text-zinc-500">原因：{rev.changeReason}</div>
                ) : null}
              </div>
            ))}
          </div>
        </DialogContent>
      </Dialog>

      {/* 新建候选分包方案弹窗 */}
      <Dialog open={openPlanModal} onOpenChange={setOpenPlanModal}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>新建平行分包方案</DialogTitle>
          </DialogHeader>
          <div className="space-y-3 py-2">
            <div className="space-y-1.5">
              <Label>方案名称</Label>
              <Input
                value={planName}
                onChange={(e: React.ChangeEvent<HTMLInputElement>) => setPlanName(e.target.value)}
                placeholder="例如：整包方案 / 按工段拆包方案"
              />
            </div>
            <div className="space-y-1.5">
              <Label>说明（选填）</Label>
              <Textarea
                rows={2}
                value={planDesc}
                onChange={(e: React.ChangeEvent<HTMLTextAreaElement>) =>
                  setPlanDesc(e.target.value)
                }
                placeholder="记录这套分包思路的适用场景..."
              />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setOpenPlanModal(false)}>
              取消
            </Button>
            <Button
              className="bg-zinc-900 text-white hover:bg-zinc-800"
              disabled={createPlanMutation.isPending || !planName.trim()}
              onClick={() => createPlanMutation.mutate()}
            >
              确认新建
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* 设备清单版本历史弹窗 */}
      <Dialog open={listVersionsOpen} onOpenChange={setListVersionsOpen}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>设备清单版本记录</DialogTitle>
          </DialogHeader>
          <div className="max-h-[420px] space-y-2.5 overflow-auto py-2">
            {(listVersionsData?.items ?? []).length === 0 ? (
              <p className="text-xs text-zinc-500">当前项目为初始清单 V{activeListVersionNo}。</p>
            ) : (
              (listVersionsData?.items ?? []).map((ver) => {
                const isActive = ver.versionNo === activeListVersionNo;
                return (
                  <div
                    key={ver.id}
                    className={`rounded-lg border p-3 text-xs space-y-1.5 ${
                      isActive ? 'border-emerald-200 bg-emerald-50/40' : 'border-zinc-200 bg-zinc-50/60'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <span className="font-semibold text-zinc-900">{ver.title}</span>
                        {isActive ? (
                          <Badge className="bg-emerald-600 text-white text-xs">当前激活</Badge>
                        ) : (
                          <Badge variant="outline" className="text-xs text-zinc-500">历史归档</Badge>
                        )}
                      </div>
                      <span className="text-zinc-500 tabular-nums">{ver.createdAt.slice(0, 16).replace('T', ' ')}</span>
                    </div>
                    {ver.sourceFileName ? (
                      <div className="text-zinc-600 truncate">来源文件：{ver.sourceFileName}</div>
                    ) : null}
                    <div className="flex flex-wrap gap-2 text-zinc-600 tabular-nums">
                      <span>新增 {ver.summary.addedCount}</span>
                      <span>·</span>
                      <span>修改 {ver.summary.modifiedCount}</span>
                      <span>·</span>
                      <span>停用 {ver.summary.deactivatedCount}</span>
                      <span>·</span>
                      <span>未变 {ver.summary.unchangedCount}</span>
                      {ver.summary.activeMainCount != null ? (
                        <>
                          <span>｜</span>
                          <span>
                            启用 {ver.summary.activeMainCount} 主项
                            {ver.summary.activeSubCount ? ` / ${ver.summary.activeSubCount} 配套` : ''}
                          </span>
                        </>
                      ) : null}
                    </div>
                  </div>
                );
              })
            )}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setListVersionsOpen(false)}>
              关闭
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* 整表升级预检确认框（清单 V1 -> V2） */}
      <Dialog
        open={Boolean(upgradePreview)}
        onOpenChange={(open: boolean) => {
          if (!open && !commitWholeListMutation.isPending) setUpgradePreview(null);
        }}
      >
        <DialogContent className="max-w-xl">
          <DialogHeader>
            <DialogTitle>
              设备清单整表升级预检（清单 V{upgradePreview?.versionDiff?.currentListVersionNo ?? activeListVersionNo} → V
              {upgradePreview?.versionDiff?.nextListVersionNo ?? activeListVersionNo + 1}）
            </DialogTitle>
          </DialogHeader>
          {upgradePreview?.versionDiff ? (
            <div className="space-y-3 py-2 text-xs">
              <div className="text-zinc-600">
                导入文件：<span className="font-medium text-zinc-900">{upgradePreview.fileName}</span>
              </div>
              <div className="grid grid-cols-4 gap-2">
                <div className="rounded-lg border border-emerald-200 bg-emerald-50/60 p-2.5 text-center">
                  <div className="text-zinc-500">新增设备</div>
                  <div className="mt-0.5 text-base font-bold text-emerald-700 tabular-nums">
                    +{upgradePreview.versionDiff.addedCount}
                  </div>
                </div>
                <div className="rounded-lg border border-amber-200 bg-amber-50/60 p-2.5 text-center">
                  <div className="text-zinc-500">参数/数量修改</div>
                  <div className="mt-0.5 text-base font-bold text-amber-700 tabular-nums">
                    {upgradePreview.versionDiff.modifiedCount}
                  </div>
                </div>
                <div className="rounded-lg border border-red-200 bg-red-50/60 p-2.5 text-center">
                  <div className="text-zinc-500">停用旧项</div>
                  <div className="mt-0.5 text-base font-bold text-red-700 tabular-nums">
                    {upgradePreview.versionDiff.deactivatedCount}
                  </div>
                </div>
                <div className="rounded-lg border border-zinc-200 bg-zinc-50 p-2.5 text-center">
                  <div className="text-zinc-500">未变（沿用）</div>
                  <div className="mt-0.5 text-base font-bold text-zinc-700 tabular-nums">
                    {upgradePreview.versionDiff.unchangedCount}
                  </div>
                </div>
              </div>

              {(upgradePreview.versionDiff.awardedImpactedItems?.length ?? 0) > 0 && (
                <div
                  role="alert"
                  className="rounded-lg border border-red-200 bg-red-50/80 p-3 space-y-1.5"
                >
                  <div className="font-semibold text-red-800">
                    重要提醒：本次变更涉及 {upgradePreview.versionDiff.awardedImpactedItems!.length} 项已锁定采购的设备
                  </div>
                  <div className="max-h-32 space-y-1 overflow-auto pt-0.5 text-red-900">
                    {upgradePreview.versionDiff.awardedImpactedItems!.map((aw) => (
                      <div key={aw.itemId} className="flex items-center justify-between gap-2">
                        <span className="truncate font-medium">
                          {aw.itemCode} {aw.name}（{aw.changeKind === 'deactivated' ? '拟停用' : '拟修订'}）
                        </span>
                        <span className="shrink-0 text-red-700 tabular-nums">
                          已锁：{aw.awardedSuppliers.join('、')} · {aw.awardedTotalQty}
                          {aw.unit ?? ''}
                        </span>
                      </div>
                    ))}
                  </div>
                  <div className="text-red-700">
                    请确认是否确需变更已定标设备；确认激活后请在定标与询价页同步核实原锁定结果。
                  </div>
                </div>
              )}

              <div className="rounded-lg border border-zinc-200 bg-zinc-50/70 p-3 space-y-1.5">
                <div className="font-semibold text-zinc-800">
                  供应商报价影响预判：预计提醒{' '}
                  <span className="text-amber-700">{upgradePreview.versionDiff.impactedSuppliers.length} 家</span>
                  ，未受影响免打扰{' '}
                  <span className="text-emerald-700">{upgradePreview.versionDiff.unaffectedQuotedCount} 家</span>
                </div>
                {upgradePreview.versionDiff.impactedSuppliers.length > 0 ? (
                  <div className="max-h-36 space-y-1 overflow-auto pt-1">
                    {upgradePreview.versionDiff.impactedSuppliers.map((sup) => (
                      <div key={sup.invitationId} className="flex items-center justify-between gap-2 text-zinc-600">
                        <span className="font-medium text-zinc-800 truncate">{sup.supplierName}</span>
                        <span className="shrink-0 text-amber-700 tabular-nums">
                          涉及 {sup.affectedCount} 项变更
                        </span>
                      </div>
                    ))}
                  </div>
                ) : (
                  <div className="text-zinc-500">当前无已报价供应商受本次清单变动影响。</div>
                )}
              </div>

              <div className="text-zinc-500 leading-relaxed">
                确认激活后：未变动设备自动沿用原修订、已报价不打扰；旧清单取消的设备仅做停用归档，绝不删除历史报价；受影响厂家将在询价工作台自动亮起「清单变更」提示，可一键合并进澄清要求重报或点击「保持现报」。
              </div>
            </div>
          ) : null}
          <DialogFooter className="gap-2 sm:gap-0">
            <Button
              variant="outline"
              disabled={commitWholeListMutation.isPending}
              onClick={() => {
                const data = upgradePreview;
                setUpgradePreview(null);
                if (data) {
                  startSheet(
                    previewRows(data.rows, items),
                    '导入预览 · ' + data.mainCount + ' 主项 ' + data.subCount + ' 配套',
                    [
                      ...(data.cleaningHighlights ?? []),
                      ...data.footerNotes,
                      ...data.rows.flatMap((r) =>
                        r.warnings.filter((w) => !w.includes('项目内已存在')).map((w) => r.itemCode + ' ' + w),
                      ),
                    ],
                  );
                }
              }}
            >
              进入表格逐行微调
            </Button>
            <Button
              className="bg-[var(--m-graphite-dark)] text-white hover:bg-slate-800"
              disabled={commitWholeListMutation.isPending || !upgradePreview}
              onClick={() => {
                if (upgradePreview) commitWholeListMutation.mutate(upgradePreview);
              }}
            >
              {commitWholeListMutation.isPending
                ? '激活升级中...'
                : `确认激活清单 V${upgradePreview?.versionDiff?.nextListVersionNo ?? activeListVersionNo + 1}`}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
};

export default function ProjectItems(){const {projectId}=useParams();return <ItemsPage key={projectId}/>;}
