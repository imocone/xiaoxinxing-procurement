import { distinguishCitations } from './review-citations';
import { EquipmentChoice } from '../items/EquipmentChoice';
import { defaultRound, latestActive, exchangeFocus, treeFocus, isHistoricalRound } from './exchange';
import { QuotePreview, type PreviewSource, type QuoteActions } from './QuotePreview';
import { matchesName } from '@client/src/utils/name-search';
import { SearchSelect, SearchChoice } from '@client/src/components/SearchChoice';
import {FollowList,type FollowView} from './Follow';
import {exportSheet} from '../items/sheet';
import { latestScope } from '@shared/quote-coverage';
import { QuoteMatrix } from './QuoteMatrix';
import type { MatrixSeed } from './coverage';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useLocation, useParams, useSearchParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, PanelLeftClose, PanelLeftOpen, Plus, Search, Send } from 'lucide-react';
import { toast } from 'sonner';
import * as api from '@client/src/api';
import { invalidateProjectQueries } from '@client/src/api/query-invalidation';
import { uploadFile } from '@client/src/components/business-ui/api/files/service';
import { registerDocument } from '@client/src/api/documents';
import { Button } from '@client/src/components/ui/button';
import { Checkbox } from '@client/src/components/ui/checkbox';
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@client/src/components/ui/dialog';
import { Input } from '@client/src/components/ui/input';
import { Label } from '@client/src/components/ui/label';
import { Skeleton } from '@client/src/components/ui/skeleton';
import {
  extractApiErrorMessage,
  isApiConflictError,
  formatQtyWithUnit,
  generateIdempotencyKey,
} from '@client/src/utils/format';
import type {
  DocumentDto,
  PackageDto,
  PackagePlanDto,
  ProjectItemDto,
  SupplierDto,
  WorkbenchRoundNodeDto,
  WorkbenchSupplierNodeDto,
} from '@shared/api.interface';
import { NextRoundModal } from './NextRoundModal';
import { useProjectTaskDesk } from './ProjectTaskDeskContext';
import { QuoteSheetWorkspace } from './QuoteSheetWorkspace';
import { taskBelongsToVersion } from './review-tasks';
import { SupplierTreeRail, type SelectedTreeFocus } from './SupplierTreeRail';

const WorkbenchPage: React.FC = () => {
  const { projectId } = useParams<{projectId:string}>();
  return <ProjectWorkbench key={projectId}/>;
};
type QuoteVisit = {
  from: 'follow' | 'comparison';
  parentKey: string;
  parentTab: 'comparison' | 'sourcing';
  focus: SelectedTreeFocus;
  railWasOpen: boolean;
};

const ProjectWorkbench: React.FC = () => {
  const location = useLocation();
  const visit: QuoteVisit | undefined = location.state?.quoteVisit;
  const previousVisit = useRef(visit);
  const followView = useRef<FollowView | undefined>(undefined);
  const followDialog = useRef<HTMLDivElement>(null);
  const followScroll = useRef(0);
  const pageRef = useRef<HTMLDivElement>(null);
  const bar = useRef<HTMLDivElement>(null);
  const { projectId } = useParams<{ projectId: string }>();
  const [searchParams, setSearchParams] = useSearchParams();
  const queryClient = useQueryClient();

  const initialTab: 'sourcing' | 'comparison' =
    searchParams.get('tab') === 'comparison' || Boolean(searchParams.get('packageId'))
      ? 'comparison'
      : 'sourcing';
  const linkedIds=(searchParams.get('items')||'').split(',').filter(Boolean);
  const correctInvIds = useMemo(
    () => (searchParams.get('correct') || '').split(',').map((s) => s.trim()).filter(Boolean),
    [searchParams],
  );
  const initialInvId: string = searchParams.get('invitationId') ?? '';
  const urlPackageId: string = searchParams.get('packageId') ?? '';

  const [mainTab, setMainTab] = useState<'sourcing' | 'comparison'>(initialTab);
  const [tools,setTools]=useState<HTMLDivElement|null>(null);
  const [tracking,setTracking]=useState(searchParams.has('track'));
  const [trackedItem,setTrackedItem]=useState(searchParams.get('track') || undefined);
  const openInvitationFromShortcut = (ids: string[]) => {
    const firstId = ids[0];
    if (!firstId) return;
    const hitNode = treeNodes.find((n) => n.rounds.some((r) => r.invitation.id === firstId));
    if (hitNode) {
      openQuote('follow', {
        invitationId: firstId,
        supplierId: hitNode.projectSupplier.supplierId,
        versionId: null,
      });
    } else {
      setTracking(true);
    }
  };
  const [lockTarget,setLockTarget]=useState<string>();
  const [skip,setSkip]=useState<Record<string,string[]>>({});
  const [sent,setSent]=useState<string[]>([]);
  const [commonNote,setCommonNote]=useState('');
  const [returnToTable,setReturnToTable] = useState(initialTab === 'comparison');
  const [source, setSource] = useState<PreviewSource|null>(null);
  const [tableKey,setTableKey] = useState(0);
  const [railOpen, setRailOpen] = useState<boolean>(
    () => typeof window === 'undefined' || window.innerWidth >= 1024,
  );
  const [deskOpen, setDeskOpen] = useState(false);
  const railBeforeDeskRef = useRef<boolean | null>(null);
  const handleDeskOpenChange = useCallback((isOpen: boolean) => {
    setDeskOpen(isOpen);
    if (isOpen) {
      setRailOpen((prev) => {
        if (railBeforeDeskRef.current === null) railBeforeDeskRef.current = prev;
        return false;
      });
    } else if (railBeforeDeskRef.current !== null) {
      const restore = railBeforeDeskRef.current;
      railBeforeDeskRef.current = null;
      setRailOpen(restore);
    }
  }, []);
  const [seed, setSeed] = useState<MatrixSeed>({ mode: 'empty' });
  const [reviewTarget, setReviewTarget] = useState<
    import('./useAgreement').ReviewTarget
  >();
  const projectDesk = useProjectTaskDesk();
  const [selectedFocus, setSelectedFocus] = useState<SelectedTreeFocus | null>(null);
  const [triggerAction, setTriggerAction] = useState<{
    type: 'reply' | 'clarify' | 'quote' | 'tasks' | 'update';
    nonce: number;
    issueIds?: string[];
  } | null>(()=>initialInvId && searchParams.get('desk')==='tasks' ? {type:'tasks',nonce:Date.now(),issueIds:searchParams.getAll('taskId')} : null);
  const inviteIdemKeyRef = useRef<string>('');
  const nextRoundIdemKeyRef = useRef<string>('');

  // 发起询价弹窗（支持累加全选、Shift 连选、仅看已选 + 弹窗内就地补录设备）
  const [inviteOpen, setInviteOpen] = useState<boolean>(searchParams.has('invite'));
  const [rfqTitle, setRfqTitle] = useState<string>('');
  const [vendorSearch,setVendorSearch]=useState<Record<string,string>>({});
  const [selectedSupIds, setSelectedSupIds] = useState<string[]>([]);
  const [fromPkgId, setFromPkgId] = useState<string>('__custom__');
  const [selectedInitialItemIds, setSelectedInitialItemIds] = useState<string[]>(searchParams.has('invite')?linkedIds:[]);
  const [inviteItemSearch, setInviteItemSearch] = useState<string>('');
  const [onlyShowSelectedItems, setOnlyShowSelectedItems] = useState<boolean>(false);
  const [dueDate, setDueDate] = useState<string>('');
  const lastInviteItemIdxRef = useRef<number | null>(null);

  // 发起询价弹窗内就地补录缺失设备
  const [quickAddOpen, setQuickAddOpen] = useState<boolean>(false);
  const [quickCode, setQuickCode] = useState<string>('');
  const [quickName, setQuickName] = useState<string>('');
  const [quickModel, setQuickModel] = useState<string>('');
  const [quickQty, setQuickQty] = useState<string>('1');
  const [quickUnit, setQuickUnit] = useState<string>('台');

  // 发起下一轮弹窗
  const [nextRoundTarget, setNextRoundTarget] = useState<WorkbenchRoundNodeDto | null>(null);
  const [carryQs,setCarryQs]=useState<string[]>([]);
  const [nextRoundDueDate, setNextRoundDueDate] = useState<string>('');
  const [nextRoundLetterFile, setNextRoundLetterFile] = useState<File | null>(null);
  const [selectedNextItemIds, setSelectedNextItemIds] = useState<string[]>([]);
  const [keepOldRevItemIds, setKeepOldRevItemIds] = useState<string[]>([]);
  const nextRoundScopeInitRef = useRef<string>('');

  const { data: project } = useQuery({
    queryKey: ['project', projectId],
    queryFn: () => api.requirements.getProject(projectId as string),
    enabled: Boolean(projectId),
  });
  const canViewPrice = project?.canViewPrice === true;
  const canWrite = project?.canWrite === true && canViewPrice;

  const {
    data: rawTreeNodes,
    isLoading: treeLoading,
    isError: treeError,
    error: treeErr,
    refetch: refetchTree,
  } = useQuery({
    queryKey: ['workbench-tree', projectId],
    queryFn: () => api.sourcing.getWorkbenchTree(projectId as string),
    enabled: Boolean(projectId),
  });
  const treeNodes: WorkbenchSupplierNodeDto[] = useMemo(
    () => (Array.isArray(rawTreeNodes) ? rawTreeNodes : []),
    [rawTreeNodes],
  );

  const { data: items = [] } = useQuery({
    queryKey: ['items', projectId],
    queryFn: () => api.requirements.listProjectItems(projectId as string),
    enabled: Boolean(projectId),
  });

  // 全公司供应商库仅在打开「发起询价」弹窗时按需加载，不抢占首屏连接池！
  const { data: suppliers = [] } = useQuery({
    queryKey: ['suppliers'],
    queryFn: api.requirements.listSuppliers,
    enabled: inviteOpen,
  });

  const { data: plans = [] } = useQuery({
    queryKey: ['package-plans', projectId],
    queryFn: () => api.requirements.listPackagePlans(projectId as string),
    enabled: Boolean(projectId && (mainTab === 'comparison' || inviteOpen)),
  });

  const { data: projectDocs = [], isLoading: docsLoading, isError: docsError } = useQuery({
    queryKey: ['documents', projectId],
    queryFn: () => api.documents.listDocuments(projectId as string),
    select: distinguishCitations,
    enabled: Boolean(projectId),
  });

  const prefetchInvitation = useCallback(
    (invId: string | undefined | null) => {
      if (!projectId || !invId) return;
      void queryClient.prefetchQuery({
        queryKey: ['invitation-workspace', projectId, invId],
        queryFn: () => api.sourcing.getInvitationWorkspace(projectId, invId),
      });
    },
    [projectId, queryClient],
  );

  // 首屏进「询价」时与供应商树并行预取目标/上次查看厂家工作区，消除两段串行等待
  useEffect(() => {
    if (!projectId || initialTab !== 'sourcing') return;
    let targetInv = initialInvId;
    if (!targetInv) {
      try {
        targetInv = window.sessionStorage.getItem(`miaoda:last-inv:${projectId}`) ?? '';
      } catch {
        targetInv = '';
      }
    }
    if (targetInv) prefetchInvitation(targetInv);
  }, [projectId, initialTab, initialInvId, prefetchInvitation]);

  useEffect(() => {
    if (!projectId || !selectedFocus?.invitationId) return;
    try {
      window.sessionStorage.setItem(`miaoda:last-inv:${projectId}`, selectedFocus.invitationId);
    } catch {
      // ignore storage quota errors
    }
  }, [projectId, selectedFocus?.invitationId]);

  const roundSource = useQuery({
    queryKey: ['invitation-workspace', projectId, nextRoundTarget?.invitation.id],
    queryFn: () => api.sourcing.getInvitationWorkspace(projectId as string, nextRoundTarget!.invitation.id),
    enabled: Boolean(projectId && nextRoundTarget),
    staleTime: 0,
  });
  const pendingQs = useMemo(() => {
    const activeVersionIds = new Set(
      (roundSource.data?.proposals ?? [])
        .filter((p) => p.status === 'active' && Boolean(p.latestVersionId))
        .map((p) => p.latestVersionId as string),
    );
    const taskById = new Map(
      (roundSource.data?.agreement?.tasks ?? []).map((t) => [t.id, t] as const),
    );
    const selectedSet = new Set(selectedNextItemIds);
    const activeDemandIds = new Set(
      items.filter((it) => it.status === 'active' && it.itemKind === 'demand').map((it) => it.id),
    );
    return (roundSource.data?.clarifications ?? []).filter((q) => {
      if (q.scopeKind !== 'supplier' || q.status !== 'open') return false;
      const task = taskById.get(q.id);
      if (task?.context?.listChangeRequote === true) return false;
      if (
        !taskBelongsToVersion(task ?? { refs: q.refs }, '', {
          historical: false,
          activeVersionIds,
        })
      ) {
        return false;
      }
      // 仅关联已停用或本轮未勾选设备的旧待办，不列入“一并带入第 N 轮”选项，避免误升级为整单阻断
      if (task?.context?.wholeOffer !== true) {
        const boundIds = new Set<string>([
          ...(task?.context?.itemIds ?? []),
          ...q.refs
            .filter((r) => r.refRole === 'target_item' && Boolean(r.projectItemId))
            .map((r) => r.projectItemId as string),
        ]);
        if (boundIds.size > 0) {
          const checkPool = selectedSet.size > 0 ? selectedSet : activeDemandIds;
          const hasOverlap = Array.from(boundIds).some((id) => checkPool.has(id));
          if (!hasOverlap) return false;
        }
      }
      return true;
    });
  }, [roundSource.data, selectedNextItemIds, items]);

  useEffect(() => {
    const validIds = new Set(pendingQs.map((q) => q.id));
    setCarryQs((prev) => {
      const next = prev.filter((id) => validIds.has(id));
      return next.length === prev.length ? prev : next;
    });
  }, [pendingQs]);
  const nextRoundScopeSnap = roundSource.data?.scopeSnapshot;
  const nextScope = useMemo(() => {
    const byCode = new Map<string, string>();
    for (const it of items) {
      if (it.itemCode.trim()) byCode.set(it.itemCode.trim(), it.id);
    }
    for (const si of nextRoundScopeSnap?.items ?? []) {
      const snapCode = si.itemCode?.trim();
      if (snapCode) byCode.set(snapCode, si.projectItemId);
    }
    return latestScope(roundSource.data?.proposals ?? [], byCode);
  }, [roundSource.data, nextRoundScopeSnap, items]);
  const hasResponse = nextScope.versionIds.length > 0;

  const defaultNextItemIds = useMemo(() => {
    const orderById = new Map(items.map((it, idx) => [it.id, idx]));
    const itemById = new Map(items.map((it) => [it.id, it]));
    const raw = hasResponse
      ? [...nextScope.ids]
      : (nextRoundScopeSnap?.items ?? []).map((si) => si.projectItemId);
    return [...new Set(raw)]
      .filter((id) => {
        const it = itemById.get(id);
        return !it || (it.status === 'active' && it.itemKind === 'demand');
      })
      .sort(
        (a, b) => (orderById.get(a) ?? Number.MAX_SAFE_INTEGER) - (orderById.get(b) ?? Number.MAX_SAFE_INTEGER),
      );
  }, [items, hasResponse, nextScope.ids, nextRoundScopeSnap]);

  useEffect(() => {
    if (!nextRoundTarget || !roundSource.data || roundSource.isFetching) return;
    const initKey = [
      nextRoundTarget.invitation.id,
      nextRoundScopeSnap?.correspondenceId ?? '',
      nextScope.versionIds.join(','),
      defaultNextItemIds.join(','),
    ].join('|');
    if (nextRoundScopeInitRef.current === initKey) return;
    nextRoundScopeInitRef.current = initKey;
    setSelectedNextItemIds(defaultNextItemIds);
    setKeepOldRevItemIds([]);
  }, [
    nextRoundTarget,
    roundSource.data,
    roundSource.isFetching,
    nextRoundScopeSnap?.correspondenceId,
    nextScope.versionIds,
    defaultNextItemIds,
  ]);

  const canAdvance = Boolean(roundSource.data && !roundSource.isFetching && !roundSource.isError &&
    !nextScope.incomplete && selectedNextItemIds.length > 0);

  // Handle cross-page / cross-tab jump from the global task desk seamlessly
  const handledGlobalJumpRef = useRef<number>(0);
  useEffect(() => {
    const pj = projectDesk?.pendingJump;
    if (!pj || !pj.task.invitationId || handledGlobalJumpRef.current === pj.stamp) return;
    if (treeNodes.length === 0) return;
    const hitNode = treeNodes.find((n) =>
      n.rounds.some((r) => r.invitation.id === pj.task.invitationId),
    );
    const hitRound = hitNode?.rounds.find(
      (r) => r.invitation.id === pj.task.invitationId,
    );
    if (!hitNode || !hitRound) return;
    handledGlobalJumpRef.current = pj.stamp;
    const targetVer =
      pj.task.context?.versionId ||
      pj.task.refs.find((r) => r.refRole === 'raised_on_version')
        ?.proposalVersionId ||
      latestActive(hitRound)?.versionId ||
      null;
    setSource(null);
    setMainTab('sourcing');
    setSelectedFocus({
      supplierId: hitNode.projectSupplier.supplierId,
      invitationId: hitRound.invitation.id,
      versionId: targetVer,
    });
    setReviewTarget({
      task: pj.task,
      stamp: pj.stamp,
      revision: pj.revDocId,
      focusLineId: pj.focusLineId,
      focusItemCode: pj.focusItemCode,
    });
  }, [projectDesk?.pendingJump, treeNodes]);

  // 初始化默认选中目标/上次查看厂家的最新轮次，缺省时落到第一家活跃厂家
  useEffect(() => {
    if (treeNodes.length === 0) return;
    if (selectedFocus) {
      const stillExists = treeNodes.some((n) =>
        n.rounds.some((r) => r.invitation.id === selectedFocus.invitationId),
      );
      if (stillExists) return;
    }
    let savedInvId = initialInvId || correctInvIds[0] || '';
    if (!savedInvId && projectId) {
      try {
        savedInvId = window.sessionStorage.getItem(`miaoda:last-inv:${projectId}`) ?? '';
      } catch {
        savedInvId = '';
      }
    }
    if (savedInvId) {
      for (const node of treeNodes) {
        const hit = node.rounds.find((r) => r.invitation.id === savedInvId);
        if (hit) {
          const eventId = initialInvId ? (searchParams.get('eventId') || undefined) : undefined;
          const versionId =
            (initialInvId ? searchParams.get('versionId') : null) ||
            latestActive(hit)?.versionId ||
            null;
          setSelectedFocus({
            supplierId: node.projectSupplier.supplierId,
            invitationId: hit.invitation.id,
            eventId,
            versionId: eventId ? null : versionId,
          });
          return;
        }
      }
    }
    const firstNode = treeNodes[0];
    const lastRound = defaultRound(firstNode.rounds);
    if (lastRound) {
      const latestV =
        latestActive(lastRound);
      setSelectedFocus({
        supplierId: firstNode.projectSupplier.supplierId,
        invitationId: lastRound.invitation.id,
        versionId: latestV?.versionId ?? null,
      });
    }
  }, [treeNodes, selectedFocus, initialInvId, correctInvIds, projectId, searchParams]);

  const allPackages: Array<PackageDto & { planName: string }> = useMemo(
    () =>
      plans.flatMap((pl: PackagePlanDto) =>
        pl.packages.map((p: PackageDto) => ({ ...p, planName: pl.name })),
      ),
    [plans],
  );

  // 同步顶栏一级导航「询价」/「比价」点击导致的 URL 切换，保持比价表缓存状态不丢
  const urlTabParam = searchParams.get('tab');
  useEffect(() => {
    const wantsComparison = urlTabParam === 'comparison' || Boolean(urlPackageId);
    if (wantsComparison) {
      setMainTab('comparison');
      setReturnToTable(true);
      setTriggerAction(null);
    } else {
      setMainTab((prev) => {
        if (prev === 'comparison') {
          setRailOpen(true);
          setTriggerAction(null);
          return 'sourcing';
        }
        return prev;
      });
    }
  }, [urlTabParam, urlPackageId]);

  const activeRoundNode: WorkbenchRoundNodeDto | null = useMemo(() => {
    if (!selectedFocus) return null;
    for (const node of treeNodes) {
      const hit = node.rounds.find((r) => r.invitation.id === selectedFocus.invitationId);
      if (hit) return hit;
    }
    return null;
  }, [treeNodes, selectedFocus]);

  // Subscribe to the existing detail query without fetching a workspace per tree row.
  const {data:railWorkspace}=useQuery({
    queryKey:['invitation-workspace',projectId,activeRoundNode?.invitation.id],
    queryFn:()=>api.sourcing.getInvitationWorkspace(projectId!,activeRoundNode!.invitation.id),enabled:false,
  });
  // Re-evaluate when a pending request receives its reply or a receipt becomes a quote.
  const visibleFocus = activeRoundNode && selectedFocus &&
    (selectedFocus.eventId || selectedFocus.versionId || !activeRoundNode.versions.length)
    ? {supplierId:selectedFocus.supplierId, invitationId:selectedFocus.invitationId,
        ...treeFocus(activeRoundNode,selectedFocus)}
    : selectedFocus;

  const activeSuppliersOnly: SupplierDto[] = useMemo(
    () => suppliers.filter((s: SupplierDto) => s.status !== 'inactive'),
    [suppliers],
  );

  const filteredInviteItems: ProjectItemDto[] = useMemo(() => {
    const demands = items.filter((i) => i.itemKind === 'demand' && i.status === 'active');
    const kw = inviteItemSearch.trim().toLowerCase();
    return demands.filter((i) => {
      if (onlyShowSelectedItems && !selectedInitialItemIds.includes(i.id)) return false;
      if (!kw) return true;
      return (
        matchesName(kw,i.itemCode,i.currentRevision?.name,i.currentRevision?.modelSpec)
      );
    });
  }, [items, inviteItemSearch, onlyShowSelectedItems, selectedInitialItemIds]);

  const quickAddItemMutation = useMutation({
    mutationFn: () =>
      api.requirements.saveItemRevision(projectId as string, {
        itemCode: quickCode.trim(),
        itemKind: 'demand',
        name: quickName.trim(),
        modelSpec: quickModel.trim() || null,
        quantityRaw: quickQty.trim() || '1',
        unit: quickUnit.trim() || '台',
        changeReason: '发起询价时现场补录',
      }),
    retry: false,
    onSuccess: (res) => {
      toast.success(`已补录设备「${quickCode.trim()}」并自动勾选`);
      setSelectedInitialItemIds((prev) => Array.from(new Set([...prev, res.itemId])));
      setQuickCode('');
      setQuickName('');
      setQuickModel('');
      setQuickQty('1');
      setQuickAddOpen(false);
      void queryClient.invalidateQueries({ queryKey: ['items', projectId] });
      void queryClient.invalidateQueries({ queryKey: ['overview', projectId] });
    },
    onError: (err: unknown) => toast.error(extractApiErrorMessage(err, '补录设备失败')),
  });

  const fromPkg=allPackages.find(p=>p.id===fromPkgId);
  const sharedIds=(fromPkg?.itemIds??selectedInitialItemIds).filter(id=>items.some(i=>i.id===id&&i.status==='active'&&i.itemKind==='demand'));
  const forSupplier=(sid:string)=>sharedIds.filter(id=>!skip[sid]?.includes(id));
  const draftKey='invite:'+project?.viewerId+':'+projectId;
  const [restored,restore]=useState(false);
  useEffect(()=>{
    if(!project?.viewerId||restored)return;
    const json=localStorage.getItem(draftKey);
    if(json){
      try {
        const v=JSON.parse(json);
        if (v && typeof v === 'object') {
          setRfqTitle(v.title ?? '');setSelectedSupIds(Array.isArray(v.suppliers) ? v.suppliers : []);setFromPkgId(v.pkg ?? '__custom__');setSelectedInitialItemIds(Array.isArray(v.ids) ? v.ids : []);
          setSkip(v.skip && typeof v.skip === 'object' ? v.skip : {});setDueDate(v.due ?? '');setCommonNote(v.note ?? '');inviteIdemKeyRef.current=v.key ?? '';
          if(searchParams.has('invite'))toast.info('已恢复上次未完成的发询，请核对范围');
        }
      } catch {
        try {
          localStorage.removeItem(draftKey);
        } catch {
          // ignore
        }
      }
    }
    restore(true);
  },[draftKey,project?.viewerId,restored,searchParams]);
  useEffect(()=>{
    if(!restored||!inviteOpen||!project?.viewerId)return;
    if(!inviteIdemKeyRef.current)inviteIdemKeyRef.current=generateIdempotencyKey('inv');
    localStorage.setItem(draftKey,JSON.stringify({title:rfqTitle,suppliers:selectedSupIds,pkg:fromPkgId,ids:selectedInitialItemIds,
      skip,due:dueDate,note:commonNote,key:inviteIdemKeyRef.current}));
  },[restored,inviteOpen,draftKey,project?.viewerId,rfqTitle,selectedSupIds,fromPkgId,selectedInitialItemIds,skip,dueDate,commonNote]);
  const clearDraft=()=>{
    localStorage.removeItem(draftKey);inviteIdemKeyRef.current='';setSent([]);setSkip({});setCommonNote('');setDueDate('');
    setSelectedSupIds([]);setSelectedInitialItemIds([]);setRfqTitle('');setFromPkgId('__custom__');setInviteOpen(false);
    const next=new URLSearchParams(searchParams);next.delete('invite');next.delete('items');next.delete('tab');setSearchParams(next,{replace:true});
  };
  const inviteMutation = useMutation({
    mutationFn: async () => {
      const eventKey=inviteIdemKeyRef.current||generateIdempotencyKey('inv');
      inviteIdemKeyRef.current=eventKey;
      const invitations=[];
      const errors:string[]=[];
      for(const sid of selectedSupIds){
        try{
          const response=await api.sourcing.createRfqAndInvite(projectId!,{
            eventKey,title:rfqTitle.trim()||fromPkg?.name||'设备询价',sourcePackageId:fromPkg?.id??null,supplierIds:[sid],
            initialItems:forSupplier(sid).map(id=>({projectItemId:id,itemRequirementRevisionId:items.find(i=>i.id===id)?.currentRevisionId,sourcePackageId:fromPkg?.id,sourcePackageName:fromPkg?.name})),
            notifyImmediately:sent.includes(sid),detailNote:commonNote,dueDate:dueDate.trim()||undefined,idempotencyKey:eventKey+'-'+sid
          });
          invitations.push(...response.invitations.filter(i=>i.supplierId===sid));
        }catch(err){errors.push(extractApiErrorMessage(err,'登记失败'))}
      }
      if(errors.length){
        setSelectedSupIds(prev=>prev.filter(id=>!invitations.some(i=>i.supplierId===id)));
        void queryClient.invalidateQueries({queryKey:['workbench-tree',projectId]});
        throw Error('已处理 '+invitations.length+' 家。'+errors.join('；'));
      }
      return {invitations};
    },
    retry:false,
    onSuccess:res=>{
      toast.success('已发 '+selectedSupIds.filter(s=>sent.includes(s)).length+' 家 · 待发 '+selectedSupIds.filter(s=>!sent.includes(s)).length+' 家');
      clearDraft();
      void queryClient.invalidateQueries({queryKey:['follow']});
      inviteIdemKeyRef.current = '';
      setInviteOpen(false);
      setRfqTitle('');
      setSelectedSupIds([]);
      setSelectedInitialItemIds([]);
      setInviteItemSearch('');
      setOnlyShowSelectedItems(false);
      setMainTab('sourcing');
      if (res.invitations[0]) {
        setSelectedFocus({
          supplierId: res.invitations[0].supplierId,
          invitationId: res.invitations[0].id,
          versionId: null,
        });
      }
      void queryClient.invalidateQueries({ queryKey: ['workbench-tree', projectId] });
      void queryClient.invalidateQueries({ queryKey: ['invitations', projectId] });
      void queryClient.invalidateQueries({ queryKey: ['overview', projectId] });
    },
    onError: (err: unknown) => toast.error(extractApiErrorMessage(err, '发起询价失败')),
  });

  const nextRoundMutation = useMutation({
    mutationFn: async (notifyNow: boolean) => {
      if (!nextRoundTarget) throw new Error('未选择来源轮次');
      let documentLinks: Array<{ documentId: string; purposes: ['rfq_outbound'] }> | undefined;
      if (notifyNow) {
        if (!nextRoundLetterFile) {
          throw new Error('新一轮报价必须正式发函：请先上传实发询价函附件，或先存为待发草稿');
        }
        const uploaded = await uploadFile(nextRoundLetterFile);
        const doc = await registerDocument({
          projectId: projectId as string,
          supplierId: nextRoundTarget.invitation.supplierId,
          fileName: nextRoundLetterFile.name,
          fileSize: nextRoundLetterFile.size,
          fileExt: nextRoundLetterFile.name.split('.').pop()?.toLowerCase(),
          storageType: 'dataloom',
          bucketId: uploaded.bucketId,
          storagePath: uploaded.filePath,
          fileUrl: uploaded.url,
          containsPrice: true,
          uploadRequestId: generateIdempotencyKey('next-round-letter'),
        });
        documentLinks = [{ documentId: doc.id, purposes: ['rfq_outbound'] }];
      }
      const defaultSet = new Set(defaultNextItemIds);
      const scopeChanged =
        selectedNextItemIds.length !== defaultNextItemIds.length ||
        selectedNextItemIds.some((id) => !defaultSet.has(id));
      const snapByItemId = new Map(
        (nextRoundScopeSnap?.items ?? []).map((si) => [si.projectItemId, si]),
      );
      const itemById = new Map(items.map((it) => [it.id, it]));
      const keepOldSet = new Set(keepOldRevItemIds);
      const upgradeRevisionItemIds = selectedNextItemIds.filter((id) => {
        if (keepOldSet.has(id)) return false;
        const snap = snapByItemId.get(id);
        const proj = itemById.get(id);
        return Boolean(
          snap?.hasNewerItemRevision && proj?.status === 'active' && proj.currentRevisionId,
        );
      });
      const liveSourceScopeId =
        nextRoundScopeSnap?.correspondenceId ??
        nextRoundTarget.invitation.currentScopeCorrespondenceId;
      return api.sourcing.openNextRound(projectId as string, {
        sourceRoundId: nextRoundTarget.invitation.roundId,
        entries: [
          scopeChanged
            ? {
                sourceInvitationId: nextRoundTarget.invitation.id,
                expectedSourceScopeId: liveSourceScopeId,
                expectedQuoteVersionIds: nextScope.versionIds,
                adjustedItems: selectedNextItemIds.map((id) => {
                  const snap = snapByItemId.get(id);
                  const proj = itemById.get(id);
                  const hasNewer = Boolean(
                    snap?.hasNewerItemRevision && proj?.status === 'active' && proj.currentRevisionId,
                  );
                  const revId =
                    hasNewer && keepOldSet.has(id)
                      ? snap!.itemRequirementRevisionId
                      : (proj?.currentRevisionId ?? snap?.itemRequirementRevisionId ?? null);
                  return {
                    projectItemId: id,
                    inquiryQuantity: snap?.inquiryQuantity ?? undefined,
                    itemRequirementRevisionId: revId,
                    sourcePackageId: snap?.sourcePackageId ?? null,
                    sourcePackageName: snap?.sourcePackageName ?? null,
                  };
                }),
              }
            : {
                sourceInvitationId: nextRoundTarget.invitation.id,
                expectedSourceScopeId: liveSourceScopeId,
                upgradeRevisionItemIds,
                expectedQuoteVersionIds: nextScope.versionIds,
              },
        ],
        channel: 'letter',
        summary:carryQs.length?'本轮请确认 '+pendingQs.filter(q=>carryQs.includes(q.id)).map(q=>q.question).join('、'):undefined,
        carryClarificationIds: carryQs.length ? carryQs : undefined,
        notifyImmediately: notifyNow,
        dueDate: nextRoundDueDate.trim() || undefined,
        documentLinks,
        idempotencyKey:
          nextRoundIdemKeyRef.current ||
          generateIdempotencyKey(`rnext-${nextRoundTarget.invitation.id.slice(0, 8)}`),
      });
    },
    retry: false,
    onSuccess: (res, notifyNow) => {
      toast.success(notifyNow?'已登记正式发出本轮询价函':'已保存新轮草稿，原轮继续有效');
      nextRoundIdemKeyRef.current = '';
      nextRoundScopeInitRef.current = '';
      setNextRoundTarget(null);
      setNextRoundDueDate('');
      setNextRoundLetterFile(null);
      setSelectedNextItemIds([]);
      setKeepOldRevItemIds([]);
      if (res.invitations[0]) {
        setSelectedFocus({
          supplierId: res.invitations[0].supplierId,
          invitationId: res.invitations[0].id,
          versionId: null,
        });
      }
      void invalidateProjectQueries(queryClient, projectId);
      void queryClient.invalidateQueries({ queryKey: ['invitations', projectId] });
    },
    onError: (err: unknown) => {
      if (isApiConflictError(err)) {
        nextRoundIdemKeyRef.current = '';
        void queryClient.invalidateQueries({ queryKey: ['invitation-workspace', projectId, nextRoundTarget?.invitation.id] });
        void queryClient.invalidateQueries({ queryKey: ['workbench-tree', projectId] });
        void queryClient.invalidateQueries({ queryKey: ['items', projectId] });
        toast.error(`${extractApiErrorMessage(err, '数据已变化')}（已自动刷新最新状态，请核对后重试）`);
        return;
      }
      toast.error(extractApiErrorMessage(err, '发起下一轮失败'));
    },
  });

  const eliminateMutation = useMutation({
    mutationFn: async (args: {
      node: WorkbenchSupplierNodeDto;
      eventKey?: string;
      restore: boolean;
    }) => {
      const { node, eventKey, restore } = args;
      const supId = node.projectSupplier.supplierId;
      if (eventKey) {
        const rd = node.rounds.find((r) => r.invitation.eventKey === eventKey);
        await api.sourcing.updateEventSupplier(projectId as string, eventKey, supId, {
          expectedLockVersion: rd?.eventStageLockVersion,
          stage: restore ? 'active' : 'eliminated',
          eliminatedReason: restore ? null : '已淘汰（保留历史档案）',
        });
        return;
      }
      await api.sourcing.updateProjectSupplier(projectId as string, supId, {
        expectedLockVersion: node.projectSupplier.lockVersion,
        participationStatus: restore ? 'active' : 'excluded',
        statusReason: restore ? null : '淘汰（已变灰折叠）',
      });
      if (restore && node.distinctEventKeys.length === 1) {
        const ek = node.distinctEventKeys[0];
        const rd = node.rounds.find((r) => r.invitation.eventKey === ek);
        if (rd?.eventStage === 'eliminated') {
          await api.sourcing.updateEventSupplier(projectId as string, ek, supId, {
            expectedLockVersion: rd.eventStageLockVersion,
            stage: 'active',
          });
        }
      }
    },
    retry: false,
    onSuccess: (_data, vars) => {
      toast.success(vars.restore ? '已恢复该厂家跟进' : '已淘汰该厂家（变灰折叠，历史档案完整保留）');
      void invalidateProjectQueries(queryClient, projectId);
    },
    onError: (err: unknown) => toast.error(extractApiErrorMessage(err, '更新厂家状态失败')),
  });

  // Drill-down pushes one entry. A normal tab change replaces it and ends the visit.
  function openQuote(from: QuoteVisit['from'], focus: SelectedTreeFocus) {
    const params = new URLSearchParams(searchParams);
    params.delete('tab');
    params.delete('packageId');
    params.delete('track');
    params.set('invitationId', focus.invitationId);
    if (focus.versionId) params.set('versionId', focus.versionId);
    else params.delete('versionId');
    const quoteVisit: QuoteVisit = { from, focus, parentKey: location.key, parentTab: mainTab, railWasOpen: railOpen };
    setSearchParams(params, { state: { quoteVisit } });
  }

  React.useLayoutEffect(() => {
    const previous = previousVisit.current;
    previousVisit.current = visit;
    if (previous && previous.parentKey === location.key) {
      setMainTab(previous.parentTab);
      setRailOpen(previous.railWasOpen);
      if (visit) setSelectedFocus(visit.focus);
      if (previous.from === 'follow') {
        setTracking(true);
        requestAnimationFrame(() => followDialog.current?.scrollTo(0, followScroll.current));
      }
    } else if (visit) {
      setTracking(false);
      setTriggerAction(null);
      setMainTab('sourcing');
      setSelectedFocus(visit.focus);
      setRailOpen(true);
    }
  }, [location.key, visit]);

  function chooseSupplier(focus: SelectedTreeFocus, action?: 'reply' | 'clarify' | 'quote' | 'tasks' | 'update', issueIds?: string[]) {
    setReviewTarget(undefined);
    setSelectedFocus(focus);
    setTriggerAction(action ? {type: action, nonce: Date.now(), issueIds} : null);
    setMainTab('sourcing');
    const next = new URLSearchParams(searchParams);
    for (const key of ['tab', 'track', 'packageId', 'versionId']) next.delete(key);
    next.delete('desk');
    next.delete('eventId');
    next.delete('lineId');
    if (focus.eventId) next.set('eventId',focus.eventId);
    next.set('invitationId', focus.invitationId);
    if (focus.versionId) next.set('versionId', focus.versionId);
    setSearchParams(next, {replace: true});
  }

  // 比价统一进入唯一主比价表。
  const switchRightMode = (target: 'sourcing' | 'comparison'): void => {
    setMainTab(target);
    if (target === 'sourcing') setRailOpen(true);
    setTriggerAction(null);
    if (target === 'comparison') {
      setReturnToTable(true);
    }
    const nextParams = new URLSearchParams(searchParams);
    nextParams.delete('track');
    nextParams.delete('view');
    nextParams.delete('items');
    nextParams.delete('packageId');
    if (target === 'comparison') {
      nextParams.set('tab', 'comparison');
    } else {
      nextParams.delete('tab');
    }
    setSearchParams(nextParams, { replace: true });
  };

  const openInviteModalWithDefault = (): void => {
    if(inviteIdemKeyRef.current){setInviteOpen(true);return}
    inviteIdemKeyRef.current = generateIdempotencyKey('inv');
    setFromPkgId('__custom__');

    setRfqTitle('设备询价');
    setInviteOpen(true);
  };

  const toggleId = (list: string[], setList: (v: string[]) => void, id: string): void => {
    setList(list.includes(id) ? list.filter((x) => x !== id) : [...list, id]);
  };

  const toggleInviteItem = (id: string, idx: number, shiftKey: boolean): void => {
    setSelectedInitialItemIds((prev: string[]) => {
      if (shiftKey && lastInviteItemIdxRef.current !== null) {
        const start: number = Math.min(lastInviteItemIdxRef.current, idx);
        const end: number = Math.max(lastInviteItemIdxRef.current, idx);
        const rangeIds: string[] = filteredInviteItems.slice(start, end + 1).map((x) => x.id);
        return Array.from(new Set([...prev, ...rangeIds]));
      }
      return prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id];
    });
    lastInviteItemIdxRef.current = idx;
  };

  const quoteActions: QuoteActions = (invitation) => ({
    projectName: project?.name,
    defaultCurrency: project?.defaultCurrency || 'CNY',
    onReviewJump: (target) => {
      const t = target.task;
      if (!t.invitationId) return;
      setSource(null);
      const versionId = t.context?.versionId || t.refs.find(r => r.refRole === 'raised_on_version')?.proposalVersionId || null;
      chooseSupplier({invitationId:t.invitationId, supplierId:t.supplierId, versionId}, 'quote');
      setReviewTarget(target);
    },
    onStartComparison: () => {
      setSource(null);
      setLockTarget(undefined);
      setSeed({ mode: 'only', ids: [invitation.supplierId] });
      setTableKey((k) => k + 1);
      switchRightMode('comparison');
    },
    onAdjust: undefined,
    onLock: () => {
      setSource(null);
      setLockTarget(invitation.id);
      setTableKey(k => k + 1);
      switchRightMode('comparison');
    },
    onMatch: () => {
      setSource(null);
      setLockTarget(undefined);
      setSeed({ mode: 'match', id: invitation.supplierId });
      setTableKey((k) => k + 1);
      switchRightMode('comparison');
    },
  });

  const openFollow = useCallback(() => {
    followView.current = undefined;
    setTrackedItem(undefined);
    setTracking(true);
  }, []);

  const mergedSourcingBar: boolean =
    mainTab === 'sourcing' && !treeLoading && !treeError && Boolean(activeRoundNode && projectId);

  React.useLayoutEffect(() => {
    const page = pageRef.current;
    if (!page) return;
    if (mergedSourcingBar) {
      page.style.setProperty('--work-bar-height', '0px');
      return;
    }
    const toolbar = bar.current;
    if (!toolbar) {
      page.style.setProperty('--work-bar-height', '0px');
      return;
    }
    const resize = () => page.style.setProperty('--work-bar-height', toolbar.offsetHeight + 'px');
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(toolbar);
    return () => observer.disconnect();
  }, [mergedSourcingBar]);

  const showCompactNav =
    (Boolean(visit) && mainTab === 'sourcing') ||
    (mainTab === 'sourcing' && treeNodes.length > 0);
  const compactNavControls = showCompactNav ? (
    <>
      {visit && mainTab === 'sourcing' && (
        <button
          type="button"
          className="inline-flex h-7 items-center gap-1 rounded-md border border-slate-200 bg-white px-2 text-xs font-medium text-slate-700 hover:bg-m-accent-bg hover:text-[var(--m-graphite-dark)]"
          onClick={() => window.history.back()}
        >
          <ArrowLeft size={14} />
          <span className="hidden sm:inline">返回</span>
        </button>
      )}
      {mainTab === 'sourcing' && treeNodes.length > 0 && (
        <button
          type="button"
          className="inline-flex h-7 w-7 items-center justify-center rounded-md border border-slate-200 bg-white text-slate-600 transition-colors hover:border-m-accent-border hover:bg-m-accent-bg hover:text-[var(--m-graphite-dark)]"
          title={railOpen ? '收起供应商列表' : '展开供应商列表'}
          aria-label={railOpen ? '收起列表' : '展开列表'}
          aria-expanded={railOpen}
          aria-controls="supplier-list"
          onClick={() => {
            railBeforeDeskRef.current = null;
            setRailOpen(!railOpen);
          }}
        >
          {railOpen ? <PanelLeftClose size={15} /> : <PanelLeftOpen size={15} />}
        </button>
      )}
    </>
  ) : null;

  return (
    <div
      ref={pageRef}
      className="proc-page work-page"
      data-merged-bar={mergedSourcingBar ? 'true' : undefined}
      data-desk-open={deskOpen && mainTab === 'sourcing' ? 'true' : undefined}
    >
      <h1 className="sr-only">询比价工作台</h1>
      {!mergedSourcingBar && (
      <div
        className={`no-print proc-bar work-bar${mainTab === 'comparison' ? ' work-bar-comparison' : ''}`}
        ref={bar}
      >
        {compactNavControls && (
          <div className="work-bar-nav flex flex-wrap items-center gap-1.5">
            {compactNavControls}
          </div>
        )}

        <div className="matrix-mount" ref={setTools}/>
        {(!visit || mainTab !== 'sourcing') && (
          <button
            type="button"
            className="work-bar-global-action inline-flex h-7 items-center rounded-md border border-slate-200 bg-white px-2.5 text-xs font-medium text-slate-700 transition-colors hover:border-m-accent-border hover:bg-m-accent-bg hover:text-m-accent"
            onClick={openFollow}
          >
            询价跟进
          </button>
        )}
      </div>
      )}

      {/* 从设备清单变更跳转过来时，展示受影响厂家快捷定位条 */}
      {correctInvIds.length > 0 && treeNodes.length > 0 && mainTab === 'sourcing' && (
        <div className="mb-2 flex flex-wrap items-center gap-2 rounded-lg border border-m-pending-border bg-m-pending-bg px-3 py-2 text-xs text-m-pending">
          <span className="font-medium">
            清单修订影响了以下 {correctInvIds.length} 条询价（点击切换核对）：
          </span>
          {correctInvIds.map((cid) => {
            const hitNode = treeNodes.find((n) => n.rounds.some((r) => r.invitation.id === cid));
            const hitRound = hitNode?.rounds.find((r) => r.invitation.id === cid);
            if (!hitNode || !hitRound) return null;
            const isCurrent = selectedFocus?.invitationId === cid;
            return (
              <button
                key={cid}
                type="button"
                onClick={() =>
                  chooseSupplier(
                    {
                      supplierId: hitNode.projectSupplier.supplierId,
                      invitationId: hitRound.invitation.id,
                      versionId: latestActive(hitRound)?.versionId ?? null,
                    },
                    'quote',
                  )
                }
                className={`rounded border px-2 py-0.5 text-xs transition-colors ${
                  isCurrent
                    ? 'border-m-pending bg-m-pending text-white font-medium'
                    : 'border-m-pending-border bg-white text-m-pending hover:bg-m-pending-bg'
                }`}
              >
                {hitNode.projectSupplier.supplierShortName || hitNode.projectSupplier.supplierName} · R
                {hitRound.invitation.roundNo}
              </button>
            );
          })}
          <button
            type="button"
            className="ml-auto text-m-pending underline hover:text-m-pending"
            onClick={() => {
              const next = new URLSearchParams(searchParams);
              next.delete('correct');
              setSearchParams(next, { replace: true });
            }}
          >
            关闭提醒
          </button>
        </div>
      )}

      {/* 主体双栏工作台：左侧供应商列表固定常驻，右侧按开关切换「单厂报价」/「并排比价」 */}
      {treeError ? (
        <div className="rounded-xl border border-m-danger-border bg-m-danger-bg/70 p-10 text-center space-y-3">
          <div className="text-sm font-semibold text-m-danger">
            加载工作台供应商列表失败：{extractApiErrorMessage(treeErr, '网络或服务异常')}
          </div>
          <div className="flex items-center justify-center gap-2">
            <Button type="button" size="sm" variant="outline" onClick={() => void refetchTree()}>
              重新加载
            </Button>
            <Button type="button" size="sm" asChild>
              <Link to="/">返回项目列表</Link>
            </Button>
          </div>
        </div>
      ) : treeLoading ? (
        <div className="flex flex-col items-start gap-2.5 md:flex-row">
          <div className="w-full shrink-0 rounded-xl border border-zinc-200 bg-white p-4 space-y-3 md:w-[300px]">
            <Skeleton className="h-8 w-full" />
            {Array.from({ length: 6 }).map((_, idx: number) => (
              <Skeleton key={idx} className="h-14 w-full rounded-lg" />
            ))}
          </div>
          <div className="min-w-0 flex-1 w-full rounded-xl border border-zinc-200 bg-white p-6 space-y-4">
            <Skeleton className="h-10 w-64" />
            <Skeleton className="h-48 w-full rounded-lg" />
            <Skeleton className="h-48 w-full rounded-lg" />
          </div>
        </div>
      ) : treeNodes.length === 0 && mainTab === 'sourcing' ? (
        <div className="rounded-xl border border-dashed border-zinc-300 bg-white p-12 text-center space-y-3">
          <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-full bg-zinc-100 text-zinc-700">
            <Send className="h-5 w-5" />
          </div>
          <div className="space-y-1">
            <div className="text-base font-semibold text-zinc-900">
              {canWrite ? '从发起第一条询价开始' : '当前项目暂无询价记录'}
            </div>
            <p className="mx-auto max-w-md text-xs text-zinc-500">
              {canWrite
                ? '选好采购包（或自由勾选设备）和供应商，可以先保存草稿。线下发出后按厂家登记，再收报价、比价。'
                : '操作员或管理员发起供应商询价后，可在此查看往来进度与技术资料。'}
            </p>
          </div>
          {canWrite ? (
            <Button onClick={openInviteModalWithDefault}>
              <Plus className="mr-1.5 h-4 w-4" />
              发起询价
            </Button>
          ) : null}
        </div>
      ) : (
        <div className="flex flex-col items-start gap-2.5 md:flex-row">
          <div id="supplier-list" className={mainTab === 'sourcing' && railOpen ? 'contents' : 'hidden'}>
            <SupplierTreeRail
              nodes={treeNodes}
              selected={visibleFocus}
              workspace={railWorkspace}
              canWrite={canWrite}
              canViewPrice={canViewPrice}
              onSelect={focus => chooseSupplier(focus, 'quote')}
              onPrefetchInvitation={prefetchInvitation}
              onOpenInvite={openInviteModalWithDefault}
              hasInviteDraft={Boolean(restored && localStorage.getItem(draftKey))}
              onQuickReceiveReply={rd => chooseSupplier({supplierId: rd.invitation.supplierId, invitationId: rd.invitation.id, ...exchangeFocus(rd)}, 'reply')}
              onQuickUpdate={rd=>chooseSupplier({supplierId:rd.invitation.supplierId,invitationId:rd.invitation.id,...exchangeFocus(rd)},'update')}
              onQuickClarify={(rd,showList) => chooseSupplier({supplierId: rd.invitation.supplierId, invitationId: rd.invitation.id, ...exchangeFocus(rd)}, showList?'tasks':'clarify')}
              onOpenNextRound={(rd) => {
                nextRoundIdemKeyRef.current = generateIdempotencyKey(
                  `rnext-${rd.invitation.id.slice(0, 8)}`,
                );
                nextRoundScopeInitRef.current = '';
                setCarryQs([]);
                setNextRoundTarget(rd);
                setSelectedNextItemIds([]);
                setKeepOldRevItemIds([]);
                setNextRoundLetterFile(null);
              }}
              onEliminateSupplier={(node, eventKey) =>
                eliminateMutation.mutate({ node, eventKey, restore: false })
              }
              onRestoreSupplier={(node, eventKey) =>
                eliminateMutation.mutate({ node, eventKey, restore: true })
              }
            />
          </div>

          {/* 右侧主窗口：单厂报价 <-> 并排比价 */}
          <div className="work-main-stage min-w-0 flex-1 w-full">
            {mainTab === 'sourcing' ? (
              activeRoundNode && projectId ? (
                <QuoteSheetWorkspace
                  key={project?.viewerId+':'+activeRoundNode.invitation.id}
                  viewer={project?.viewerId||''}
                  projectId={projectId}
                  canWrite={canWrite}
                  canViewPrice={canViewPrice}
                  {...quoteActions(activeRoundNode.invitation)}
                  invitation={activeRoundNode.invitation}
                  selectedVersionId={visibleFocus?.versionId ?? null}
                  selectedEventId={visibleFocus?.eventId}
                  initialSubView={visibleFocus?.initialSubView}
                  historicalRound={isHistoricalRound(treeNodes, activeRoundNode)}
                  projectItems={items}
                  projectDocs={projectDocs as DocumentDto[]}
                  docsLoading={docsLoading}
                  docsError={docsError}
                  reviewTarget={reviewTarget}
                  triggerAction={triggerAction}
                  onDeskOpenChange={handleDeskOpenChange}
                  headerLeading={compactNavControls}
                  onOpenFollow={!visit ? openFollow : undefined}
                  onReceived={(requestId) => {
                    if (!selectedFocus || !requestId) return;
                    chooseSupplier({...selectedFocus, eventId:requestId, versionId:null},'quote');
                  }}
                  onSelectEvent={(eventId) => {
                    if (!selectedFocus) return;
                    chooseSupplier({ ...selectedFocus, eventId, versionId: null });
                  }}
                  onSelectVersion={(verId) =>
                    selectedFocus && chooseSupplier({...selectedFocus, eventId:undefined, versionId: verId}, 'quote')
                  }
                />
              ) : (
                <div className="rounded-xl border border-dashed border-zinc-300 bg-white p-12 text-center text-sm text-zinc-500">
                  {canWrite
                    ? '在左侧点击一家供应商或版本，即可在右侧查看和填写报价单。'
                    : '在左侧点击一家供应商或版本，即可在右侧查看往来与技术资料。'}
                </div>
              )
             ) : null}
            {projectId && (mainTab==='comparison'||returnToTable) && <div hidden={mainTab!=='comparison'}>
              <QuoteMatrix documents={projectDocs} tools={tools} viewer={project?.viewerId||''} canWrite={canWrite} canViewPrice={canViewPrice} lockTarget={canWrite && canViewPrice ? lockTarget : undefined} resetTarget={() => {
                setLockTarget(undefined);
                if (lockTarget) switchRightMode('sourcing');
              }} onAdjust={openInvitationFromShortcut} key={tableKey} initialItems={searchParams.get('tab')==='comparison' && linkedIds.length > 0 ? linkedIds : undefined} initialPackageId={urlPackageId} active={mainTab==='comparison'} items={items} projectId={projectId} currency={project?.defaultCurrency || 'CNY'} packages={allPackages} seed={seed}
                onOpenFollow={openFollow}
                onSource={(column, docId, ref, focusLineId, exclusion, focus) =>
                  setSource({
                    column,
                    docId,
                    ref,
                    focusLineId: focus?.focusLineId ?? focusLineId,
                    focusFieldId: focus?.focusFieldId,
                    focusTaskId: focus?.focusTaskId,
                    focusQuoteSection: focus?.focusQuoteSection,
                    focusListChange: focus?.focusListChange,
                    focusStamp: Date.now(),
                    exclusion,
                  })
                }/>
            </div>}
          </div>
        </div>
      )}

      {source && projectId && <QuotePreview actions={quoteActions} viewer={project?.viewerId || ''} canWrite={canWrite} canViewPrice={canViewPrice} projectId={projectId} treeNodes={treeNodes} source={source} items={items} projectDocs={projectDocs}
        docsLoading={docsLoading} docsError={docsError}
        onOpenFullPage={(invitationId, supplierId, versionId) =>
          openQuote('comparison', { invitationId, supplierId, versionId })
        }
        close={()=>setSource(null)}/>}
      {projectId&&tracking&&<Dialog open onOpenChange={setTracking}><DialogContent ref={followDialog} className="sm:max-w-[96vw] max-h-[92vh] overflow-auto">
        <DialogTitle>{trackedItem ? (items.find(i=>i.id===trackedItem)?.currentRevision?.name || '设备')+' · 询价记录' : '项目询价记录'}</DialogTitle><FollowList projectId={projectId} track={trackedItem} canWrite={canWrite} canViewPrice={canViewPrice} initialView={followView.current}
          compare={ids=>{setSeed({ mode: 'only', ids });setTableKey(k=>k+1);setTracking(false);switchRightMode('comparison')}}
          select={(r, view) => {
            followView.current = view;
            followScroll.current = followDialog.current?.scrollTop ?? 0;
            openQuote('follow', { invitationId: r.invitationId, supplierId: r.supplierId, versionId: null });
          }}
          onClarify={canWrite ? (r, issueIds) => {
            setTracking(false);
            chooseSupplier(
              { supplierId: r.supplierId, invitationId: r.invitationId, versionId: null },
              'clarify',
              issueIds,
            );
          } : undefined}
          adjust={ids=>{setTracking(false);openInvitationFromShortcut(ids)}}/>
      </DialogContent></Dialog>}
      {/* 弹窗 1：发起询价（累加全选 + Shift连选 + 仅看已选 + 现场补录设备） */}
      <Dialog open={inviteOpen} onOpenChange={setInviteOpen}>
        <DialogContent className="flex max-h-[88vh] max-w-2xl flex-col overflow-hidden">
          <DialogHeader className="shrink-0">
            <DialogTitle>发起询价</DialogTitle>
          </DialogHeader>
          <div className="min-h-0 flex-1 space-y-4 overflow-y-auto py-1 pr-1">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1">
                <Label className="text-xs">
                  询价名称 <span className="text-m-danger">*</span>
                </Label>
                <Input
                  className="h-8 text-xs"
                  value={rfqTitle}
                  onChange={(e: React.ChangeEvent<HTMLInputElement>) => setRfqTitle(e.target.value)}
                  placeholder="例如：磨浮主机询价 / 压滤机询价"
                />
              </div>
              <div className="space-y-1">
                <Label className="text-xs">期望回复日期（选填）</Label>
                <Input
                  className="h-8 text-xs"
                  value={dueDate}
                  onChange={(e: React.ChangeEvent<HTMLInputElement>) => setDueDate(e.target.value)}
                  placeholder="YYYY-MM-DD"
                />
              </div>
            </div>

            <div className="space-y-1.5">
              <Label className="text-xs">
                选择供应商 <span className="text-m-danger">*</span>（已选 {selectedSupIds.length} 家）
              </Label>
              <SearchChoice multiple label="选择供应商" className="w-full bg-white text-sm min-h-10"
                placeholder="输入供应商名称、拼音首字母或编号，可多选"
                empty="尚无可选供应商，请先在供应商库新增"
                value={selectedSupIds} onValueChange={ids=>{
                  setSelectedSupIds(ids);
                  setSent(old=>old.filter(id=>ids.includes(id)));
                }}
                options={activeSuppliersOnly.map(s=>({
                  value:s.id,label:s.shortName||s.name,
                  detail:[s.shortName && s.shortName!==s.name?s.name:null,s.code].filter(Boolean).join(' · '),
                  keywords:[s.name,s.code,...s.capabilities]
                }))}
              />
            </div>

            <div className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <Label className="text-xs">发询设备（套用采购包，或跨搜索累加自由勾选）</Label>
                {fromPkgId === '__custom__' ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="h-6 px-2 text-xs text-zinc-700 hover:bg-zinc-50"
                    onClick={() => setQuickAddOpen((v) => !v)}
                  >
                    <Plus className="mr-1 h-3 w-3" />
                    {quickAddOpen ? '收起补录' : '补录缺失设备'}
                  </Button>
                ) : null}
              </div>

              <SearchSelect aria-label="采购包" className="h-8 text-xs"
                value={fromPkgId}
                onValueChange={(v: string) => {
                  setFromPkgId(v);
                  const pkg = allPackages.find((p) => p.id === v);
                  if (pkg) setRfqTitle(pkg.name);
                }}
              >
                  <option value="__custom__">从项目清单自由勾选设备</option>
                  {allPackages.map((pkg) => (
                    <option key={pkg.id} value={pkg.id}>
                      套用采购包：{pkg.planName} · {pkg.code} {pkg.name}（{pkg.itemIds.length} 项）
                    </option>
                  ))}
                </SearchSelect>

              {/* 就地补录缺失设备（不中断发询！） */}
              {quickAddOpen && fromPkgId === '__custom__' ? (
                <div className="rounded-lg border border-zinc-200 bg-zinc-50/70 p-2.5 space-y-2">
                  <div className="text-xs font-medium text-zinc-900">
                    现场补录清单外新增设备（保存后自动写入项目总清单并勾选入本次询价）
                  </div>
                  <div className="grid grid-cols-12 gap-1.5">
                    <Input
                      className="col-span-3 h-7 bg-white text-xs"
                      placeholder="设备编号 *"
                      value={quickCode}
                      onChange={(e: React.ChangeEvent<HTMLInputElement>) =>
                        setQuickCode(e.target.value)
                      }
                    />
                    <Input
                      className="col-span-4 h-7 bg-white text-xs"
                      placeholder="设备名称 *"
                      value={quickName}
                      onChange={(e: React.ChangeEvent<HTMLInputElement>) =>
                        setQuickName(e.target.value)
                      }
                    />
                    <Input
                      className="col-span-3 h-7 bg-white text-xs"
                      placeholder="规格型号"
                      value={quickModel}
                      onChange={(e: React.ChangeEvent<HTMLInputElement>) =>
                        setQuickModel(e.target.value)
                      }
                    />
                    <Input
                      className="col-span-1 h-7 bg-white text-xs"
                      placeholder="数"
                      value={quickQty}
                      onChange={(e: React.ChangeEvent<HTMLInputElement>) =>
                        setQuickQty(e.target.value)
                      }
                    />
                    <Input
                      className="col-span-1 h-7 bg-white text-xs"
                      placeholder="单位"
                      value={quickUnit}
                      onChange={(e: React.ChangeEvent<HTMLInputElement>) =>
                        setQuickUnit(e.target.value)
                      }
                    />
                  </div>
                  <div className="flex justify-end">
                    <Button
                      type="button"
                      size="sm"
                      className="h-7 text-xs"
                      disabled={
                        quickAddItemMutation.isPending || !quickCode.trim() || !quickName.trim()
                      }
                      onClick={() => quickAddItemMutation.mutate()}
                    >
                      {quickAddItemMutation.isPending ? '保存中...' : '保存并立即勾选'}
                    </Button>
                  </div>
                </div>
              ) : null}

              {fromPkgId === '__custom__' ? (
                <div className="space-y-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <div className="relative flex-1 min-w-[160px]">
                      <Search className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-zinc-500" />
                      <Input
                        className="h-8 pl-8 text-xs"
                        placeholder="搜设备编号、名称或型号..."
                        value={inviteItemSearch}
                        onChange={(e: React.ChangeEvent<HTMLInputElement>) =>
                          setInviteItemSearch(e.target.value)
                        }
                      />
                    </div>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="h-8 text-xs"
                      onClick={() =>
                        setSelectedInitialItemIds((prev) =>
                          Array.from(new Set([...prev, ...filteredInviteItems.map((i) => i.id)])),
                        )
                      }
                    >
                      {inviteItemSearch.trim() || onlyShowSelectedItems ? '全选当前' : '选择整张清单'} ({filteredInviteItems.length})
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant={onlyShowSelectedItems ? 'default' : 'outline'}
                      className="h-8 text-xs"
                      onClick={() => setOnlyShowSelectedItems((v) => !v)}
                    >
                      仅看已选 ({selectedInitialItemIds.length})
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="h-8 text-xs"
                      onClick={() => setSelectedInitialItemIds([])}
                    >
                      清空
                    </Button>
                  </div>

                  <div className="max-h-52 space-y-1 overflow-auto rounded-lg border border-zinc-200 p-2">
                    {filteredInviteItems.length === 0 ? (
                      <div className="py-6 text-center text-xs text-zinc-500">
                        无匹配设备，可清空搜索词或点右上角「+ 补录缺失设备」
                      </div>
                    ) : (
                      filteredInviteItems.map((i, idx: number) => (
                        <div
                          key={i.id}
                          onClick={(e: React.MouseEvent) => toggleInviteItem(i.id, idx, e.shiftKey)}
                          className={`flex cursor-pointer items-center justify-between gap-2 rounded px-2 py-1 text-xs transition-colors ${
                            selectedInitialItemIds.includes(i.id)
                              ? 'bg-zinc-100 text-zinc-900'
                              : 'hover:bg-zinc-50'
                          }`}
                        >
                          <div className="flex min-w-0 items-center gap-2">
                            <Checkbox
                              aria-label={i.itemCode + " " + (i.currentRevision?.name ?? "")}
                              checked={selectedInitialItemIds.includes(i.id)}
                              onCheckedChange={() => undefined}
                            />
                            <EquipmentChoice parent={i.parentId && items.find(p=>p.id===i.parentId)?.itemCode} code={i.itemCode} name={i.currentRevision?.name} model={i.currentRevision?.modelSpec} />
                          </div>
                          <span className="shrink-0 text-zinc-600">
                            {formatQtyWithUnit(
                              i.currentRevision?.quantityRaw,
                              i.currentRevision?.unit,
                            )}
                          </span>
                        </div>
                      ))
                    )}
                  </div>
                </div>
              ) : null}
            </div>
            <Input placeholder="各厂共用的询价说明（选填）" value={commonNote} onChange={e=>setCommonNote(e.target.value)}/>
            {selectedSupIds.length>0&&<div className="text-xs space-y-2">
              <p>每家默认采用所选清单。仅对实际已发出的厂家勾选「线下已发」，其他留作待发草稿。</p>
              {selectedSupIds.map(sid=><div key={sid} className="border-t py-2">
                <label className="float-right"><input type="checkbox" checked={sent.includes(sid)} onChange={()=>toggleId(sent,setSent,sid)}/> 线下已发</label>
                <details><summary>{suppliers.find(s=>s.id===sid)?.name} · {forSupplier(sid).length} 项 · 调整本厂范围</summary>
                  <button className="p-2 text-zinc-600 hover:text-zinc-950 hover:underline" onClick={()=>void exportSheet(items.filter(i=>forSupplier(sid).includes(i.id)),items,true,commonNote)}>导出本厂清单</button>
                  <Input className="h-8 mb-1" placeholder="搜本厂设备、编号或拼音首字母" value={vendorSearch[sid]??''} onChange={e=>setVendorSearch({...vendorSearch,[sid]:e.target.value})}/>
                  {items.filter(i=>sharedIds.includes(i.id)&&matchesName(vendorSearch[sid]??'',i.itemCode,i.currentRevision?.name,i.currentRevision?.modelSpec)).map(i=><label className="block py-1" key={i.id}>
                    <input type="checkbox" checked={!skip[sid]?.includes(i.id)} onChange={e=>setSkip({...skip,[sid]:e.target.checked?(skip[sid]??[]).filter(x=>x!==i.id):[...skip[sid]??[],i.id]})}/>
                    <EquipmentChoice parent={i.parentId && items.find(p=>p.id===i.parentId)?.itemCode} code={i.itemCode} name={i.currentRevision?.name}/></label>)}
                </details>
              </div>)}
            </div>}
          </div>
          <DialogFooter className="shrink-0 border-t border-zinc-100 pt-3">
            <Button variant="outline" disabled={inviteMutation.isPending} onClick={clearDraft}>丢弃本机草稿</Button>
            <Button variant="outline" onClick={()=>setInviteOpen(false)}>稍后继续</Button>
            <Button disabled={!restored||inviteMutation.isPending||!selectedSupIds.length||selectedSupIds.some(s=>!forSupplier(s).length)}
              onClick={()=>inviteMutation.mutate()}>
              {inviteMutation.isPending?'保存中…':selectedSupIds.some(s=>sent.includes(s))?'确认已发并保存其余草稿':'保存待发草稿'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* 弹窗 2：单厂一键发起第 N+1 轮（统一精工结构线风格，支持勾选增删设备与需求切换，强制正式发函） */}
      <NextRoundModal
        target={nextRoundTarget}
        onClose={() => {
          nextRoundScopeInitRef.current = '';
          setNextRoundTarget(null);
        }}
        loading={roundSource.isFetching}
        error={roundSource.isError}
        incomplete={nextScope.incomplete}
        hasResponse={hasResponse}
        defaultItemIds={defaultNextItemIds}
        selectedItemIds={selectedNextItemIds}
        onSetSelectedItemIds={(ids) => {
          nextRoundIdemKeyRef.current = generateIdempotencyKey(
            `rnext-${nextRoundTarget?.invitation.id.slice(0, 8) ?? 'edit'}`,
          );
          setSelectedNextItemIds(ids);
        }}
        scopeSnapshotItems={nextRoundScopeSnap?.items ?? []}
        items={items}
        keepOldRevItemIds={keepOldRevItemIds}
        onToggleKeepOldRev={(itemId) => {
          nextRoundIdemKeyRef.current = generateIdempotencyKey(
            `rnext-${nextRoundTarget?.invitation.id.slice(0, 8) ?? 'rev'}`,
          );
          toggleId(keepOldRevItemIds, setKeepOldRevItemIds, itemId);
        }}
        onResetScope={() => {
          nextRoundIdemKeyRef.current = generateIdempotencyKey(
            `rnext-${nextRoundTarget?.invitation.id.slice(0, 8) ?? 'reset'}`,
          );
          setSelectedNextItemIds(defaultNextItemIds);
          setKeepOldRevItemIds([]);
        }}
        pendingQs={pendingQs}
        reviewTasks={roundSource.data?.agreement?.tasks ?? []}
        carryQs={carryQs}
        onSetCarryQs={(ids) => {
          nextRoundIdemKeyRef.current = generateIdempotencyKey(
            `rnext-${nextRoundTarget?.invitation.id.slice(0, 8) ?? 'qs'}`,
          );
          setCarryQs(ids);
        }}
        dueDate={nextRoundDueDate}
        onChangeDueDate={(v) => {
          nextRoundIdemKeyRef.current = generateIdempotencyKey(
            `rnext-${nextRoundTarget?.invitation.id.slice(0, 8) ?? 'due'}`,
          );
          setNextRoundDueDate(v);
        }}
        letterFile={nextRoundLetterFile}
        onChangeLetterFile={(f) => {
          nextRoundIdemKeyRef.current = generateIdempotencyKey(
            `rnext-${nextRoundTarget?.invitation.id.slice(0, 8) ?? 'doc'}`,
          );
          setNextRoundLetterFile(f);
        }}
        canAdvance={canAdvance}
        submitting={nextRoundMutation.isPending}
        onSubmit={(notifyNow) => nextRoundMutation.mutate(notifyNow)}
      />
    </div>
  );
};

export default WorkbenchPage;
