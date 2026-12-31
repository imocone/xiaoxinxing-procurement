import { formatRevisionBadge, formatVersionTag } from '@shared/version-format';
import { exchangeFiles, exchangeTabs } from './exchange-presentation';
import { ExchangeSummary, RevisionHistory } from './ExchangeSummary';
import { ExchangeActions } from './ExchangeActions';
import { SupplierUpdateReceipt } from './SupplierUpdateReceipt';
import { QuoteFiles } from './QuoteFiles';
import { diffVersions } from '@shared/version-diff';
import { receiptBatch, useQuoteContext, manualVersionSource, type ReceiptBinding } from './useQuoteContext';
import { useClarificationAction } from './useClarificationAction';
import { isInternalTask, taskBelongsToVersion } from './review-tasks';

import { useAgreement,type ReviewTarget } from './useAgreement';
import { EquipmentChoice } from '../items/EquipmentChoice';

import {sentEquipment, actionChoices, availableRequests, eventTitle} from './exchange';
import {Letter,ScopeComparison} from './ExchangeView';
import { matchesName } from '@client/src/utils/name-search';
import { SearchSelect } from '@client/src/components/SearchChoice';
import { PaneControls, useExpandedPane } from './PaneControls';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ClarificationModal } from './ClarificationModal';
import { ClarificationReceiptBox } from './ClarificationReceiptBox';
import {
  AlertTriangle,
  ArrowUpRight,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Edit3,
  FileText,
  Lock,
  MoreHorizontal,
  Loader2,
  Maximize2,
  Plus,
  RotateCcw,
  Save,
  Search,
  Sparkles,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import { logger } from '@lark-apaas/client-toolkit/logger';
import { uploadFile } from '@client/src/components/business-ui/api/files/service';
import * as api from '@client/src/api';
import { invalidateProjectQueries } from '@client/src/api/query-invalidation';
import { Badge } from '@client/src/components/ui/badge';
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger,
} from '@client/src/components/ui/dropdown-menu';
import { Button } from '@client/src/components/ui/button';
import { Checkbox } from '@client/src/components/ui/checkbox';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from '@client/src/components/ui/dialog';
import { Input } from '@client/src/components/ui/input';
import { Label } from '@client/src/components/ui/label';
import { Skeleton } from '@client/src/components/ui/skeleton';
import { QuoteRead, QuoteTab } from './QuoteRead';
import { Textarea } from '@client/src/components/ui/textarea';
import { DualSourceViewer } from '@client/src/features/documents/DocumentUploaderAndViewer';
import { originalQuote } from '@shared/quote-coverage';
import {
  CURRENCY_OPTIONS,
  cleanDecimalInput,
  decimalInputToMinorString,
  extractApiErrorMessage,
  formatDateShort,
  formatMinorCompact,
  formatMinorInput,
  formatQtyWithUnit,
  formatYuanWanHint,
  generateIdempotencyKey,
  getCurrencyMinorUnit,
  inferDocumentPurposesFromFileName,
  isDecimalMoneyInputInvalid,
  sanitizePastedMoney,
} from '@client/src/utils/format';
import {
  type ClarificationDto,
  type CommercialConditionRule,

  type CorrespondenceDto,
  type DocumentDto,
  type DocumentPurpose,
  type ProjectItemDto,
  type ProposalVersionDto,
  type PublishProposalVersionRequest,
  type QuoteLineInput,
  type RfqInvitationDto,
  type ScopeItemSnapshotDto,
  type SupplierProposalDto,
  type TaxMode,
} from '@shared/api.interface';
import {
  fromSimpleKind,
  makeGridRow,
  QuoteLineEditorGrid,
  toSimpleKind,
  type GridLineDraft,
} from './QuoteLineEditorGrid';
import {
  collectMissingSourceScopeIds,
  collectRetryableSourceScopeIds,
  getEditorScopeBlockingState,
  hydrateManualLineRelations,
  normalizeDraftCommercialConditionsForRestore,
  normalizeDraftDocumentLinksForRestore,
  normalizeDraftLinesForRestore,
  patchPendingGroupRowsAfterScopeLoad,
  preserveCommercialConditionsOnRevision,
  readIntegrityHold,
  reconcileDraftRowsForTargetScope,
  resolveEditorScopeStatus,
  serializeManualLineRelations,
  type EditorScopeCacheEntry,
  type ManualPartKind,
  type QuoteCostMode,
} from './quote-origin';

type TaxPreset = 'tax_included_13' | 'tax_included_other' | 'tax_excluded' | 'unknown';
type WorkspaceSubView = 'quote' | 'ours' | 'files';


interface UnsavedLocalEditorDraft {
  publishKey?: string;
  editMode: 'new_supplier_version' | 'internal_revision';
  quoteChoice?:string;
  binding?:ReceiptBinding;
  editProposalId: string | null;
  editBaseVersion: ProposalVersionDto | null;
  editBaselineLockVersion: number | null;
  carryForwardSourceVer: ProposalVersionDto | null;
  targetScopeCorrespondenceId?: string | null;
  currency: string;
  minorUnit?: number | null;
  preservedConditions: CommercialConditionRule[];
  coverYuanText: string;
  taxPreset: TaxPreset;
  taxRate: string;
  quoteDate: string;
  deliveryTerms: string;
  freight: string;
  installation: string;
  paymentTerms: string;
  warranty: string;
  validUntil: string;
  recordChangeNote: string;
  selectedDocs: Array<{ documentId: string; purposes: DocumentPurpose[] }>;
  answeredClarIds: string[];
  lines: GridLineDraft[];
}

// 按「项目:邀请」隔离保存切厂时未提交的编辑草稿，防止误点另一家丢失半页录入数据！
const unsavedEditorCache: Map<string, UnsavedLocalEditorDraft> = new Map();



interface Props {
  popup?: {
    readOnly: boolean;
    host: HTMLElement | null;
    close: () => void;
    onOpenFullPage?: () => void;
    focusLineId?: string;
    focusFieldId?: string;
    focusTaskId?: string;
    focusQuoteSection?: 'commercial' | 'technical';
    focusListChange?: boolean;
    focusStamp?: number;
    exclusion?: string;
    original: boolean;

    docsLoading?: boolean;
    docsError?: boolean;
    docId?: string | null;
    pageRef?: string | null;
  };
  viewer?:string;
  projectId: string;
  projectName?: string;
  defaultCurrency?: string;
  canWrite?: boolean;
  canViewPrice?: boolean;
  invitation: RfqInvitationDto;
  selectedVersionId: string | null;
  selectedEventId?: string;
  historicalRound?: boolean;
  initialSubView?: 'ours' | 'quote';
  docsLoading?: boolean;
  docsError?: boolean;
  projectItems: ProjectItemDto[];
  projectDocs: DocumentDto[];
  reviewTarget?:ReviewTarget;
  onReviewJump?:(target:ReviewTarget)=>void;
  triggerAction?: { type: 'reply' | 'clarify' | 'quote' | 'tasks' | 'update'; nonce: number; issueIds?: string[] } | null;
  onReceived?: (requestId?: string | null) => void;
  onSelectEvent?: (eventId: string | undefined) => void;
  onSelectVersion: (versionId: string | null) => void;
  onStartComparison?: (proposalId: string, versionId: string, isHistorical?: boolean) => void;
  onMatch?: () => void;
  onAdjust?: () => void;
  onDeskOpenChange?: (open: boolean) => void;
  onLock?: () => void;
  headerLeading?: React.ReactNode;
  onOpenFollow?: () => void;
}

export const QuoteSheetWorkspace: React.FC<Props> = ({
  popup,viewer='',projectId,projectName,
  defaultCurrency = 'CNY',
  canWrite: propCanWrite = true,
  canViewPrice: propCanViewPrice = true,
  invitation,
  selectedVersionId,selectedEventId,initialSubView = 'quote',historicalRound,
  projectItems,
  projectDocs, docsLoading = popup?.docsLoading, docsError = popup?.docsError,
  triggerAction, reviewTarget,onReviewJump,
  onReceived,
  onSelectEvent,
  onSelectVersion,
  onStartComparison,
  onMatch,
  onAdjust,
  onDeskOpenChange,
  onLock,
  headerLeading,
  onOpenFollow,
}) => {
  // The popup supplies geometry and navigation. Only archival lookups need preview mode.
  const preview = popup?.readOnly ? popup : undefined;
  const queryClient = useQueryClient();
  const quickFileInputRef = useRef<HTMLInputElement | null>(null);
  const publishIdemKeyRef = useRef<string>('');
  const editorSessionIdRef = useRef<number>(0);
  const pendingRawGroupsRef = useRef<
    Record<string, { groupCodes: string[]; groupItemIds: string[]; sourceScopeId?: string | null }>
  >({});


  // 查看内容、放大和原件对照各自独立。
  const [subView, setSubView] = useState<WorkspaceSubView>(initialSubView);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [confirmClearServerDraft, setConfirmClearServerDraft] = useState<SupplierProposalDto | null>(null);
  const [expanded, setExpanded] = useState(false);
  const pane = useExpandedPane(expanded, setExpanded);
  const normalPosition = useRef({top: 0, left: 0, tab: subView});
  function resizePane(next: boolean) {
    const body = scrollBody.current;
    if (next && body) normalPosition.current = {top: body.scrollTop, left: body.scrollLeft, tab: subView};
    setExpanded(next);
  }
  React.useLayoutEffect(() => {
    if (!expanded && normalPosition.current.tab === subView) {
      scrollBody.current?.scrollTo(normalPosition.current.left, normalPosition.current.top);
    }
  }, [expanded]);
  const scrollBody = useRef<HTMLDivElement>(null);
  React.useLayoutEffect(() => { scrollBody.current?.scrollTo(0, 0); }, [subView, selectedVersionId, selectedEventId]);
  const [fullscreenOpen, setFullscreenOpen] = useState<boolean>(false);
  const [filePreview, setFilePreview] = useState<string | null>(null);

  const [previewDocId, setPreviewDocId] = useState<string | null>(null);

  // 多并列方案（S1 主方案 / S2 备选方案）切换与就地新建
  const [selectedProposalId, setSelectedProposalId] = useState<string | null>(null);
  const [creatingProposal, setCreatingProposal] = useState<boolean>(false);
  const [newPropTitle, setNewPropTitle] = useState<string>('');
  const [newPropDesc, setNewPropDesc] = useState<string>('');

  // 顶部内置极速拖放传原件状态
  const [barDragging, setBarDragging] = useState<boolean>(false);
  const [receiptChoice,setReceiptChoice]=useState('');
  const [binding,setBinding]=useState<ReceiptBinding>();
  const [receiptDialog,setReceiptDialog]=useState<'update'|'supplement'>();
  const {uploadFiles}=useClarificationAction(projectId,invitation.supplierId,invitation.id);
  const [quoteChoice,setQuoteChoice]=useState('');
  const [answer,setAnswer]=useState('');
  const [answered,setAnswered]=useState<string[]>([]);
  const [callText,setCallText]=useState('');
  const [callDate,setCallDate]=useState('');
  const [needsAction,setNeedsAction]=useState(false);
  const [callOpen,setCallOpen]=useState(false);
  const [receivedOn, setReceivedOn] = useState('');
  const [sentOn, setSentOn] = useState('');
  const [draftLetterFile, setDraftLetterFile] = useState<File | null>(null);
  const draftLetterCacheRef = useRef(
    new WeakMap<File, { documentId: string; purposes: DocumentPurpose[] }>(),
  );
  const [barUploading, setBarUploading] = useState<boolean>(false);

  // 单厂家邀请工作区一次 BFF 聚合查询（1 HTTP + 1 SQL 替代原 5 并发接口 / ~30 SQL！）
  const { data: workspace, isLoading: proposalsLoading, isError: workspaceError,refetch:reloadWorkspace } = useQuery({
    queryKey: ['invitation-workspace', projectId, invitation.id],
    queryFn: () => api.sourcing.getInvitationWorkspace(projectId, invitation.id),
    enabled: Boolean(projectId && invitation.id),
  });

  const canViewPrice = workspace ? workspace.canViewPrice === true : propCanViewPrice;
  const canWrite = workspace ? workspace.canWrite === true : propCanWrite;

  // 澄清和待办来自同一份工作区。弹窗以打开时的版本为准，后台刷新不覆盖编辑基线。
  const clarificationInvitation = {
    ...invitation,
    lockVersion: workspace?.agreement?.lockVersion ?? invitation.lockVersion,
  };

  // 编辑态（与全屏浮窗共享同一份状态）
  const [editMode, setEditMode] = useState<'none' | 'new_supplier_version' | 'internal_revision'>(
    'none',
  );
  const [editProposalId, setEditProposalId] = useState<string | null>(null);
  const [editBaseVersion, setEditBaseVersion] = useState<ProposalVersionDto | null>(null);
  const [editBaselineLockVersion, setEditBaselineLockVersion] = useState<number | null>(null);
  const [carryForwardSourceVer, setCarryForwardSourceVer] = useState<ProposalVersionDto | null>(
    null,
  );
  const [lastDraftSavedAt, setLastDraftSavedAt] = useState<string>('');

  // 报价单表头与明细状态
  const [currency, setCurrency] = useState<string>(defaultCurrency || 'CNY');
  const [versionMinorUnit, setVersionMinorUnit] = useState<number | null>(null);
  const [preservedConditions, setPreservedConditions] = useState<CommercialConditionRule[]>([]);
  const [originalCount,setOriginalCount]=useState('');
  const [originalAmount,setOriginalAmount]=useState('');
  React.useEffect(()=>{setOriginalCount('');setOriginalAmount('')},[editProposalId,invitation.id]);
  const [coverYuanText, setCoverYuanText] = useState<string>('');
  const [taxPreset, setTaxPreset] = useState<TaxPreset>('tax_included_13');
  const [taxRate, setTaxRate] = useState<string>('0.13');
  const [quoteDate, setQuoteDate] = useState<string>('');
  const [deliveryTerms, setDeliveryTerms] = useState<string>('');
  const [freight, setFreight] = useState<string>('');
  const [installation, setInstallation] = useState<string>('');
  const [paymentTerms, setPaymentTerms] = useState<string>('');
  const [warranty, setWarranty] = useState<string>('');
  const [validUntil, setValidUntil] = useState<string>('');
  const [showMoreTerms, setShowMoreTerms] = useState<boolean>(false);
  const [recordChangeNote, setRecordChangeNote] = useState<string>('');
  const [selectedDocs, setSelectedDocs] = useState<
    Array<{ documentId: string; purposes: DocumentPurpose[] }>
  >([]);
  const [answeredClarIds, setAnsweredClarIds] = useState<string[]>([]);
  const [lines, setLines] = useState<GridLineDraft[]>([]);

  const activeMinorUnit: number = versionMinorUnit ?? getCurrencyMinorUnit(currency);

  // 澄清弹窗与待发问题勾选状态（弹窗替代「办理澄清」页签）
  const [clarModalOpen, setClarModalOpen] = useState<boolean>(false);
  const [clarModalMode, setClarModalMode] = useState<'send' | 'supplement'>('send');
  const [clarPreselectIds, setClarPreselectIds] = useState<string[] | undefined>(undefined);
  const [clarSupplementTarget, setClarSupplementTarget] = useState<CorrespondenceDto | null>(null);
  // 历史/现行单据原地更正附件（留理由与旧件，不造新版本）
  const [fixDocOpen, setFixDocOpen] = useState<boolean>(false);
  const [fixDocReason, setFixDocReason] = useState<string>('');
  const [fixDocFiles, setFixDocFiles] = useState<File[]>([]);
  const fixDocInputRef = useRef<HTMLInputElement | null>(null);
  const fixDocIdemRef = useRef<string>(generateIdempotencyKey('fix-doc'));

  // 内置「发询范围」就地追加设备状态（零弹窗！）
  const [appendOpen, setAppendOpen] = useState<boolean>(false);
  const [appendItemIds, setAppendItemIds] = useState<string[]>([]);
  const [scopeSearch, setScopeSearch] = useState<string>('');
  const [scopeSummary, setScopeSummary] = useState<string>('');

  const draftRoot = "quote:"+viewer+":"+projectId+":"+invitation.id;
  const proposalKey = (id: string | null) => draftRoot + ':' + (id ?? 'new');
  const draftCacheKey = proposalKey(editProposalId);
  function clearDraft(key: string) {
    unsavedEditorCache.delete(key);
    localStorage.removeItem(key);
    if (localStorage.getItem(draftRoot + ':active') === key) localStorage.removeItem(draftRoot + ':active');
  }
  const latestEditorRef = useRef<UnsavedLocalEditorDraft | null>(null);
  latestEditorRef.current =
    editMode !== 'none'
      ? {
          publishKey: publishIdemKeyRef.current,
          editMode,
          quoteChoice,editProposalId,binding,
          editBaseVersion,
          editBaselineLockVersion,
          carryForwardSourceVer,
          targetScopeCorrespondenceId:
            editMode === 'internal_revision'
              ? (editBaseVersion?.basedOnScopeCorrespondenceId ??
                invitation.currentScopeCorrespondenceId ??
                null)
              : (invitation.currentScopeCorrespondenceId ?? null),
          currency,
          minorUnit: versionMinorUnit,
          preservedConditions,
          coverYuanText,
          taxPreset,
          taxRate,
          quoteDate,
          deliveryTerms,
          freight,
          installation,
          paymentTerms,
          warranty,
          validUntil,
          recordChangeNote,
          selectedDocs,
          answeredClarIds,
          lines,
        }
      : null;

  function restoreEditor(key: string, proposalId: string | null) {
    const sessionId = ++editorSessionIdRef.current;
    let saved: UnsavedLocalEditorDraft | null = unsavedEditorCache.get(key) ?? null;
    if (!saved) {
      try {
        const raw = localStorage.getItem(key);
        saved = raw ? (JSON.parse(raw) as UnsavedLocalEditorDraft | null) : null;
      } catch {
        clearDraft(key);
        saved = null;
      }
    }
    if (saved && workspace) {
      const liveProp = saved.editProposalId
        ? workspace.proposals.find((p) => p.id === saved.editProposalId)
        : null;
      const staleMissingProp = Boolean(saved.editProposalId && !liveProp);
      const staleVersion = Boolean(
        liveProp && (saved.editBaseVersion?.id ?? null) !== (liveProp.latestVersionId ?? null),
      );
      const staleLock = Boolean(
        liveProp &&
          saved.editBaselineLockVersion !== null &&
          saved.editBaselineLockVersion !== liveProp.lockVersion,
      );
      if (staleMissingProp || staleVersion || staleLock) {
        clearDraft(key);
        saved = null;
        toast.info('检测到报价已有更新，已自动清理过期的本机草稿');
      }
    }
    publishIdemKeyRef.current = saved?.publishKey || '';
    if (saved) {
      setEditMode(saved.editMode);
      setQuoteChoice(saved.quoteChoice??'');
      setBinding(saved.binding);
      setEditProposalId(saved.editProposalId);
      setEditBaseVersion(saved.editBaseVersion);
      setEditBaselineLockVersion(saved.editBaselineLockVersion);
      setCarryForwardSourceVer(saved.carryForwardSourceVer);
      setCurrency(saved.currency);
      setVersionMinorUnit(typeof saved.minorUnit === 'number' ? saved.minorUnit : null);
      setPreservedConditions(normalizeDraftCommercialConditionsForRestore(saved.preservedConditions));
      setCoverYuanText(saved.coverYuanText);
      setTaxPreset(saved.taxPreset);
      setTaxRate(saved.taxRate);
      setQuoteDate(saved.quoteDate);
      setDeliveryTerms(saved.deliveryTerms);
      setFreight(saved.freight);
      setInstallation(saved.installation);
      setPaymentTerms(saved.paymentTerms);
      setWarranty(saved.warranty);
      setValidUntil(saved.validUntil);
      setRecordChangeNote(saved.recordChangeNote);
      setSelectedDocs(normalizeDraftDocumentLinksForRestore(saved.selectedDocs));
      setAnsweredClarIds(saved.answeredClarIds);
      const savedTargetScopeId =
        saved.editMode === 'internal_revision'
          ? (saved.editBaseVersion?.basedOnScopeCorrespondenceId ??
            saved.targetScopeCorrespondenceId ??
            invitation.currentScopeCorrespondenceId ??
            null)
          : (invitation.currentScopeCorrespondenceId ?? null);
      const sourceScopeId = saved.targetScopeCorrespondenceId ?? null;
      const rawGroupsByKey: Record<
        string,
        { groupCodes: string[]; groupItemIds: string[]; sourceScopeId?: string | null }
      > = {};
      for (const ln of saved.lines) {
        const gCodes = (ln.groupCodes?.length ?? 0) > 0 ? ln.groupCodes! : (ln.pendingRawGroup?.groupCodes ?? []);
        const gIds = (ln.groupItemIds?.length ?? 0) > 0 ? ln.groupItemIds! : (ln.pendingRawGroup?.groupItemIds ?? []);
        if (gCodes.length > 0 || gIds.length > 0) {
          rawGroupsByKey[ln.localKey] = {
            groupCodes: [...gCodes],
            groupItemIds: [...gIds],
            // 若行内 pendingRawGroup 已显式记录 sourceScopeId（含 null 表示未知来源），绝不用外层 sourceScopeId 覆盖！
            sourceScopeId: ln.pendingRawGroup
              ? (ln.pendingRawGroup.sourceScopeId ?? null)
              : sourceScopeId,
          };
        }
      }
      pendingRawGroupsRef.current = rawGroupsByKey;
      const reconciledLines = reconcileDraftRowsForTargetScope(saved.lines, {
        sourceScopeId,
        targetScopeId: savedTargetScopeId,
        scopesById: readyScopesById,
      });
      setLines(reconciledLines);
      const scopeIdsToFetch = new Set<string>(
        collectMissingSourceScopeIds(reconciledLines, readyScopesById),
      );
      if (
        savedTargetScopeId &&
        !readyScopesById[savedTargetScopeId] &&
        saved.editMode === 'internal_revision'
      ) {
        scopeIdsToFetch.add(savedTargetScopeId);
      }
      for (const neededScopeId of scopeIdsToFetch) {
        void loadScopeDemandItemsById(neededScopeId).then((fetched) => {
          if (editorSessionIdRef.current !== sessionId || !fetched || fetched.length === 0) return;
          const nextScopesById = { ...readyScopesById, [neededScopeId]: fetched };
          setLines((prev) =>
            patchPendingGroupRowsAfterScopeLoad(prev, rawGroupsByKey, {
              sourceScopeId: null,
              targetScopeId: savedTargetScopeId,
              scopesById: nextScopesById,
            }),
          );
        });
      }
      setSubView('quote');
      toast.info('已自动恢复本厂家刚才未提交的录入内容');
    } else {
      setEditMode('none');
      setBinding(undefined);
      setEditProposalId(null);
      setEditBaseVersion(null);
      setEditBaselineLockVersion(null);
      setCarryForwardSourceVer(null);
      setSelectedDocs([]);
      setAnsweredClarIds([]);
      setSubView('quote');
    }
    setSelectedProposalId(saved?.editProposalId ?? proposalId);
    setCreatingProposal(false);
    setNewPropTitle('');
    setNewPropDesc('');
    setPreviewDocId(null);
    setLastDraftSavedAt('');
    setAppendOpen(false);
    setAppendItemIds([]);
    setScopeSearch('');

  }

  const correspondences: CorrespondenceDto[] = workspace?.correspondences ?? [];
  const scopeSnapshot = workspace?.scopeSnapshot ?? undefined;
  const proposals: SupplierProposalDto[] = workspace?.proposals ?? [];
  const clarifications: ClarificationDto[] = workspace?.clarifications ?? [];

  const contextRecords=useMemo(()=>[...workspace?.correspondences??[],...workspace?.cancelledCorrespondences??[]],[workspace]);
  const context = useQuoteContext({
    kind:'live',proposals,clarifications,correspondences:contextRecords,
    selectedProposalId:editMode==='none' && (selectedEventId || selectedVersionId) ? null : selectedProposalId,
    selectedEventId:editMode==='none'?selectedEventId:binding?.id,
    selectedVersionId:editMode==='none'?selectedVersionId:null,currentScopeId:invitation.currentScopeCorrespondenceId,
  });
  const {proposal:viewingProposal,viewingVersion,latestVersion}=context;
  const isViewingHistorical = Boolean(historicalRound || (viewingVersion &&
    (!latestVersion || viewingVersion.id !== latestVersion.id || viewingProposal?.status !== 'active')));
  const isLocked = !canWrite || !canViewPrice || !workspace?.writable || isViewingHistorical;
  useEffect(() => {
    if (isLocked) {
      setEditMode('none');
      return;
    }
    if (!viewer || !workspace || workspace.locked || preview || selectedVersionId || selectedEventId) return;
    const activeKey = localStorage.getItem(draftRoot + ':active');
    const selected = activeKey?.startsWith(draftRoot + ':') ? activeKey : draftRoot;
    restoreEditor(selected, null);
  }, [draftRoot, viewer, Boolean(workspace), isLocked]);

  useEffect(() => {
    const draft = latestEditorRef.current;
    if (!viewer || !draft) return;
    unsavedEditorCache.set(draftCacheKey,draft);
    try {
      localStorage.setItem(draftCacheKey, JSON.stringify(draft));
      localStorage.setItem(draftRoot + ':active', draftCacheKey);
      // Migrate a legacy invitation draft only after the proposal copy is durable.
      const legacy = localStorage.getItem(draftRoot);
      if (legacy) {
        try {
          if (JSON.parse(legacy)?.editProposalId === draft.editProposalId) {
            localStorage.removeItem(draftRoot);
          }
        } catch {
          localStorage.removeItem(draftRoot);
        }
      }
    } catch {
      toast.error('本机存储不足，请点暂存草稿');
    }
  });
  function selectProposal(id: string, version: string | null) {
    if (editMode !== 'none' && editProposalId === id) return;
    if (!preview && !isLocked && !workspace?.locked) restoreEditor(proposalKey(id), id);
    onSelectVersion(version);
  }
  const updateNonce=useRef<number | null>(null);
  const writable=!!workspace?.writable && !isLocked && !preview;
  useEffect(()=>{
    if(triggerAction?.type!=='update' || !writable || updateNonce.current===triggerAction.nonce)return;
    updateNonce.current=triggerAction.nonce;
    setReceiptDialog('update');
  },[triggerAction,writable]);
  function refreshBatch(id?:string) {
    setReceiptDialog(undefined);
    for(const key of ['documents','invitation-workspace','workbench-tree','overview','clarifications-all'])
      void queryClient.invalidateQueries({queryKey:[key,projectId]});
    void queryClient.invalidateQueries({queryKey:['follow']});
    if(!pane.current)return;
    if(id)onReceived?.(id);
    else {toast.success('已撤销本次主动更新');onSelectVersion(latestVersion?.id??null);}
  }
  // 冻结下钻走独立的 FrozenPreview。实时也只比较此刻展开的一份报价。
  const [compareBaseVersionId, setCompareBaseVersionId] = useState<string | null>(null);
  useEffect(() => {
    setCompareBaseVersionId(null);
  }, [viewingVersion?.id, viewingProposal?.id]);
  const diff = useMemo(() => {
    if (editMode !== 'none' || (subView !== 'quote' && !fullscreenOpen) || !workspace?.agreement || !viewingVersion || !viewingProposal) return null;
    return diffVersions({
      kind: 'live',
      currentVersion: viewingVersion,
      versions: viewingProposal.versions,
      canViewPrice,
      sheets: workspace.agreement.sheets,
      receivedDocIds: context.receivedDocs,
      baseVersionId: compareBaseVersionId,
    });
  }, [editMode, subView, fullscreenOpen, workspace, viewingVersion, viewingProposal, context.receivedDocs, canViewPrice, compareBaseVersionId]);
  const previousVersionForDiff = useMemo(() => {
    if (!diff || !viewingProposal) return null;
    return viewingProposal.versions.find((v) => v.id === diff.previousVersionId) ?? null;
  }, [diff, viewingProposal]);
  const previousOriginsForDiff = useMemo(() => {
    if (!diff || !workspace?.agreement?.sheets) return undefined;
    return workspace.agreement.sheets[diff.previousVersionId]?.origins;
  }, [diff, workspace]);
  const selectedRecord = correspondences.find(c=>c.id===selectedEventId);
  const bound=editMode==='new_supplier_version' && binding
    ? correspondences.find(c=>c.id===binding.id && c.deliveryStatus==='received' && !c.supplementTo) : undefined;
  const options=actionChoices(correspondences,proposals).map(o=>{
    const root=bound ?? context.primaryCorrespondence;
    return root?.requestId===o.action.id?{...o,receipt:root}:o;
  });
  const receivingId=subView==='quote' ? context.outboundRequest?.id :
    selectedRecord?.id===receiptChoice && selectedRecord.direction==='inbound' ? selectedRecord.requestId : receiptChoice;
  const receiving=options.find(o=>o.action.id===receivingId) ??
    (!receivingId && subView==='files' ? options.find(o=>!o.receipt&&!o.used.length) : undefined);
  const scopeEvent=correspondences.find(c=>c.id===invitation.currentScopeCorrespondenceId);
  const editing=proposals.find(p=>p.id===editProposalId);
  const allowed=availableRequests(options,scopeEvent,correspondences,editing);
  const voluntary=bound?.eventType==='supplier_update';
  const choice=allowed.find(o=>o.action.id===quoteChoice) ?? (!quoteChoice && allowed.length===1 ? allowed[0] : undefined);
  const basis=voluntary
    ? bound.targetProposalId===editing?.id && bound.basedOnScopeId===scopeEvent?.id &&
      !editing?.versions.some(v=>v.primaryCorrespondenceId===bound.id)
      ? {action:bound,receipt:bound,used:[]} : undefined
    : binding && choice?.receipt?.id!==binding.id ? undefined : choice;
  const eligibleDocs=new Set([...(editBaseVersion?.documentLinks??[]).map(l=>l.documentId),
    ...receiptBatch(basis?.receipt,correspondences).flatMap(c=>c.documentIds)]);
  const answerMutation=useMutation({
    mutationFn:(idempotencyKey:string)=>{
      if(!receiving || receiving.receipt || receiving.used.length)throw Error('请先选择待回复的我方要求');
      return api.sourcing.recordCorrespondence(projectId,invitation.id,{
        direction:'inbound',eventType:'clarification_in',summary:answer.trim(),channel:'other',
        requestId:receiving.action.id,answeredClarificationIds:answered,idempotencyKey
      });
    },
    retry:false,
    onSuccess:async(receipt)=>{
      if(editMode==='none' && pane.current) onReceived?.(receipt.id);
      setAnswer('');setAnswered([]);
      for(const key of [['invitation-workspace',projectId,invitation.id],['comparison-eval-union',projectId],['comparison-reviews',projectId],['workbench-tree',projectId],['follow'],['clarifications-all',projectId]])
        void queryClient.invalidateQueries({queryKey:key});
      toast.success('已登记厂家回复');
    },
    onError:e=>toast.error(extractApiErrorMessage(e,'登记失败'))
  });
  const phone=useMutation({
    mutationFn:(idempotencyKey:string)=>api.sourcing.recordCorrespondence(projectId,invitation.id,{
      direction:'outbound',channel:'phone',eventType:'follow_up',summary:callText.trim(),idempotencyKey,
      occurredAt:callDate ? new Date(callDate).toISOString() : undefined
    }),
    retry:false,
    onSuccess:async c=>{
      setCallText('');setCallDate('');setCallOpen(false);
      await queryClient.invalidateQueries({queryKey:['invitation-workspace',projectId,invitation.id]});
      void queryClient.invalidateQueries({queryKey:['workbench-tree',projectId]});
      void queryClient.invalidateQueries({queryKey:['follow']});
      setReceiptChoice(c.id);setQuoteChoice(c.id);setNeedsAction(false);setAnswer('');setAnswered([]);
      toast.success('已登记我方电话要求');
    },
    onError:e=>toast.error(extractApiErrorMessage(e,'登记失败'))
  });
  const callForm=<div className="text-xs">
    <button type="button" className="rounded-md border bg-white px-3 py-2" onClick={()=>setCallOpen(!callOpen)}>{callOpen?'取消登记':'登记我方电话要求'}</button>
    {callOpen && <div className="my-2 flex flex-wrap items-center gap-2">
      <input type="datetime-local" aria-label="实际通话时间" className="rounded border p-2" value={callDate} onChange={e=>setCallDate(e.target.value)}/>
      <input className="min-w-48 flex-1 rounded border p-2" aria-label="我方电话要求" placeholder="我方提出了什么要求" value={callText} onChange={e=>setCallText(e.target.value)}/>
      <Button size="sm" type="button" disabled={!callText.trim()||phone.isPending||!callDate||Date.parse(callDate)>Date.now()} onClick={()=>phone.mutate(generateIdempotencyKey('phone'))}>确认已通话</Button>
    </div>}
  </div>;


  const { outboundDocs, inboundDocs } = useMemo(() => {
    const previews = new Set(workspace?.agreement?.previews);
    const markPreview = (d: DocumentDto) => (previews.has(d.id) ? { ...d, hasPagePreview: true } : d);

    const outIds: Set<string> = new Set();
    const inIds: Set<string> = new Set();
    for (const c of correspondences) {
      for (const did of c.documentIds) {
        if (c.direction === 'inbound') inIds.add(did);
        else outIds.add(did);
      }
    }
    for (const p of proposals) {
      for (const v of p.versions) {
        for (const dl of v.documentLinks) inIds.add(dl.documentId);
        for (const line of v.lines) if (line.sourceDocumentId) inIds.add(line.sourceDocumentId);
      }
    }
    if (!workspace?.agreement) return { outboundDocs: [], inboundDocs: [] };
    const outList: DocumentDto[] = projectDocs.filter((d) => outIds.has(d.id));
    const inList: DocumentDto[] = projectDocs.filter(
      (d) =>
        inIds.has(d.id) &&
        d.docScope !== 'supplier_qualification',
    );
    return { outboundDocs: outList.map(markPreview), inboundDocs: inList.map(markPreview) };
  }, [correspondences, proposals, projectDocs, workspace?.agreement?.previews]);



  const activeVersionIds = useMemo(
    () =>
      new Set(
        proposals
          .filter((p) => p.status === 'active' && Boolean(p.latestVersionId))
          .map((p) => p.latestVersionId as string),
      ),
    [proposals],
  );

  const modalClarifications: ClarificationDto[] = useMemo(
    () =>
      clarModalMode === 'supplement'
        ? clarifications
        : clarifications.filter((c) => {
            const matched = workspace?.agreement?.tasks.find((t) => t.id === c.id);
            return taskBelongsToVersion(matched ?? { refs: c.refs }, '', {
              historical: false,
              activeVersionIds,
            });
          }),
    [clarModalMode, clarifications, workspace?.agreement?.tasks, activeVersionIds],
  );

  const openClars: ClarificationDto[] = useMemo(
    () => editMode !== 'new_supplier_version' || voluntary ? [] : clarifications.filter(c=> {
      const matched = workspace?.agreement?.tasks.find(t=>t.id===c.id);
      return (
        !['resolved','accepted_deviation'].includes(c.status) &&
        !isInternalTask(matched??c) &&
        taskBelongsToVersion(matched ?? { refs: c.refs }, '', { historical: false, activeVersionIds }) &&
        (basis?.action.eventType!=='clarification_out' ||
          c.refs.some(r=>r.refRole==='outbound_correspondence' && r.correspondenceId===basis.action.id))
      );
    }),
    [clarifications, editMode, voluntary, workspace?.agreement?.tasks, basis, activeVersionIds],
  );
  const pendingDraftCorrs: CorrespondenceDto[] = useMemo(
    () => correspondences.filter((c) => c.deliveryStatus === 'pending_notify'),
    [correspondences],
  );
  const scopeDemandItems: ScopeItemSnapshotDto[] = useMemo(
    () => sentEquipment(scopeSnapshot?.items ?? [], projectItems),
    [scopeSnapshot, projectItems],
  );
  const [editorScopeStates, setEditorScopeStates] = useState<
    Record<string, EditorScopeCacheEntry<ScopeItemSnapshotDto>>
  >({});
  const readyScopesById: Record<string, ScopeItemSnapshotDto[]> = useMemo(() => {
    const out: Record<string, ScopeItemSnapshotDto[]> = {};
    if (scopeSnapshot?.correspondenceId && scopeDemandItems.length > 0) {
      out[scopeSnapshot.correspondenceId] = scopeDemandItems;
    }
    for (const [id, entry] of Object.entries(editorScopeStates)) {
      if (entry.status === 'ready' && entry.items.length > 0) {
        out[id] = entry.items;
      }
    }
    return out;
  }, [scopeSnapshot?.correspondenceId, scopeDemandItems, editorScopeStates]);
  const activeEditorScope = useMemo(
    () =>
      resolveEditorScopeStatus({
        editMode,
        editBaseVersionScopeId: editBaseVersion?.basedOnScopeCorrespondenceId ?? null,
        currentWorkspaceScopeId:
          scopeSnapshot?.correspondenceId ?? invitation.currentScopeCorrespondenceId ?? null,
        currentWorkspaceScopeItems: scopeDemandItems,
        cachedScopesById: editorScopeStates,
      }),
    [
      editMode,
      editBaseVersion?.basedOnScopeCorrespondenceId,
      scopeSnapshot?.correspondenceId,
      invitation.currentScopeCorrespondenceId,
      scopeDemandItems,
      editorScopeStates,
    ],
  );
  const hasGroupLinesNeedingScope: boolean = useMemo(
    () =>
      lines.some(
        (l) =>
          (l.groupCodes?.length ?? 0) > 0 ||
          (l.groupItemIds?.length ?? 0) > 0 ||
          Boolean(l.pendingRawGroup) ||
          Boolean(l.groupReconfirmReason),
      ),
    [lines],
  );
  const activeEditorScopeBlock = useMemo(
    () => getEditorScopeBlockingState(activeEditorScope, hasGroupLinesNeedingScope),
    [activeEditorScope, hasGroupLinesNeedingScope],
  );
  const activeEditorScopeBlockedReason: string | null = activeEditorScopeBlock.reason;
  const assertEditorScopeReady = (): void => {
    if (activeEditorScopeBlockedReason) {
      throw new Error(activeEditorScopeBlockedReason);
    }
  };

  const loadScopeDemandItemsById = async (
    correspondenceId: string | null | undefined,
    forceRetry = false,
  ): Promise<ScopeItemSnapshotDto[] | null> => {
    if (!correspondenceId) return null;
    if (correspondenceId === scopeSnapshot?.correspondenceId) return scopeDemandItems;
    const existing = editorScopeStates[correspondenceId];
    if (!forceRetry && existing?.status === 'ready') return existing.items;
    setEditorScopeStates((prev) => ({
      ...prev,
      [correspondenceId]: { status: 'loading' },
    }));
    try {
      const snap = await queryClient.fetchQuery({
        queryKey: ['scope-snapshot', projectId, correspondenceId],
        queryFn: () => api.sourcing.getScopeSnapshot(projectId, correspondenceId),
        staleTime: forceRetry ? 0 : 60_000,
      });
      const items = sentEquipment(snap?.items ?? [], projectItems);
      setEditorScopeStates((prev) => ({
        ...prev,
        [correspondenceId]: { status: 'ready', items },
      }));
      return items;
    } catch (err: unknown) {
      setEditorScopeStates((prev) => ({
        ...prev,
        [correspondenceId]: {
          status: 'error',
          error: extractApiErrorMessage(err, '网络或权限异常'),
        },
      }));
      return null;
    }
  };
  useEffect(() => {
    if (
      editMode === 'internal_revision' &&
      activeEditorScope.targetScopeId &&
      activeEditorScope.targetScopeId !== scopeSnapshot?.correspondenceId &&
      !editorScopeStates[activeEditorScope.targetScopeId]
    ) {
      void loadScopeDemandItemsById(activeEditorScope.targetScopeId);
    }
  }, [editMode, activeEditorScope.targetScopeId, scopeSnapshot?.correspondenceId, editorScopeStates]);
  // 当当前工作区快照或任一历史快照重新变为就绪且非空时，自动按严格 scopesById 无损回填待恢复合报行（严禁把 targetScopeId 当作未知行的 sourceScopeId！）
  useEffect(() => {
    if (editMode === 'none') return;
    if (Object.keys(readyScopesById).length === 0) return;
    if (!lines.some((l) => Boolean(l.pendingRawGroup) && Boolean(l.groupReconfirmReason))) return;
    setLines((prev) =>
      patchPendingGroupRowsAfterScopeLoad(prev, pendingRawGroupsRef.current, {
        sourceScopeId: null,
        targetScopeId: activeEditorScope.targetScopeId,
        scopesById: readyScopesById,
      }),
    );
  }, [editMode, activeEditorScope.targetScopeId, readyScopesById, lines]);

  // 顶部内置一键直传原件（拖进来就传好 + 自动登记入往来，再也不用点弹窗！）
  const handleQuickBarUpload = async (files: FileList | File[]): Promise<void> => {
    const arr: File[] = Array.from(files);
    if (arr.length === 0 || barUploading) return;
    if(!receiving || (receiving.used.length && !receiving.receipt)) return void toast.error('请先登记对应的我方要求');
    if(receivedOn && receivedOn < (receiving.action.occurredAt??receiving.action.createdAt).slice(0,10))
      return void toast.error('收件日早于我方要求');
    if(receivedOn && Date.parse(receivedOn+'T00:00:00+08:00')>Date.now())return void toast.error('收件日不能晚于今天');
    setBarUploading(true);
    try {
      const ids=await uploadFiles(arr);
      const uploadedLinks=ids.map((documentId,i)=>({documentId,purposes:inferDocumentPurposesFromFileName(arr[i].name)}));

      // 自动登记一条「收到厂家来件」往来，零二次操作！
      const receipt=await api.sourcing.recordCorrespondence(projectId, invitation.id, {

        direction: 'inbound',
        eventType: 'inbound_files',
        requestId:receiving.action.id,supplementTo:receiving.receipt?.id,
        idempotencyKey:generateIdempotencyKey('receipt'),
        occurredAt: receivedOn ? new Date(Math.max(Date.parse(receivedOn+'T00:00:00+08:00'),Date.parse(receiving.action.occurredAt??receiving.action.createdAt))).toISOString() : undefined,
        channel: 'other',
        deliveryStatus: 'received',
        summary: `收到厂家原件：${arr.map((f) => f.name).join('、')}`,
        documentLinks: uploadedLinks,
      });

      // 若正处于录单编辑态，顺手把刚传的新文件自动勾上！
      if (editMode !== 'none' && basis?.action.id===receiving.action.id) {
        setSelectedDocs((prev) => {
          const existing = new Set(prev.map((d) => d.documentId));
          const extra = uploadedLinks.filter((u) => !existing.has(u.documentId));
          return [...prev, ...extra];
        });
      }

      if(editMode==='none' && pane.current) onReceived?.(receiving.receipt?.id ?? receipt.id);
      setReceivedOn('');setAnswer('');setAnswered([]);
      toast.success(`已上传并归档 ${arr.length} 份原件`);
      void queryClient.invalidateQueries({ queryKey: ['documents', projectId] });
      void queryClient.invalidateQueries({
        queryKey: ['invitation-workspace', projectId, invitation.id],
      });
      void queryClient.invalidateQueries({ queryKey: ['workbench-tree', projectId] });
      void queryClient.invalidateQueries({ queryKey: ['overview', projectId] });
    } catch (err: unknown) {
      logger.error('极速传原件失败', err);
      toast.error(extractApiErrorMessage(err, '上传原件失败'));
    } finally {
      setBarUploading(false);
    }
  };

  // 智能勾选本版新原件（v2 重报时绝不自动勾选 v1 用过的旧 PDF！）
  const populateFromVersion = (
    ver: ProposalVersionDto,
    keepPrices: boolean,
    sameDocument = false,
    scopeContext?: {
      sourceScopeItems?: ScopeItemSnapshotDto[] | null;
      targetScopeId?: string | null;
      targetScopeItems?: ScopeItemSnapshotDto[] | null;
    },
  ): Record<string, { groupCodes: string[]; groupItemIds: string[]; sourceScopeId?: string | null }> => {
    setCurrency(ver.currency || defaultCurrency || 'CNY');
    setVersionMinorUnit(typeof ver.minorUnit === 'number' ? ver.minorUnit : null);
    setPreservedConditions(normalizeDraftCommercialConditionsForRestore(ver.commercialConditions));
    setCoverYuanText(
      keepPrices && ver.coverTotalMinor !== null
        ? formatMinorInput(ver.coverTotalMinor, ver.minorUnit)
        : '',
    );
    if (ver.taxMode === 'tax_excluded') setTaxPreset('tax_excluded');
    else if (ver.taxMode === 'unknown') setTaxPreset('unknown');
    else if (cleanDecimalInput(ver.taxRate) === '0.13') setTaxPreset('tax_included_13');
    else setTaxPreset('tax_included_other');
    setTaxRate(cleanDecimalInput(ver.taxRate));
    setQuoteDate(sameDocument ? ver.quoteDate ?? '' : '');
    setDeliveryTerms(ver.deliveryTerms ?? '');
    setFreight(ver.commercialTerms.freight ?? '');
    setInstallation(ver.commercialTerms.installation ?? '');
    setPaymentTerms(ver.commercialTerms.paymentTerms ?? '');
    setWarranty(ver.commercialTerms.warranty ?? '');
    setValidUntil(sameDocument ? ver.validUntil ?? '' : '');

    const sortedLines = [...ver.lines].sort((a, b) => a.lineNo - b.lineNo);
    const localKeys = sortedLines.map(
      (ln, idx) => `r-ver-${ln.id}-${idx}`,
    );
    const resolvedTargetScopeId =
      scopeContext?.targetScopeId ??
      (sameDocument
        ? (ver.basedOnScopeCorrespondenceId ?? scopeSnapshot?.correspondenceId ?? null)
        : (scopeSnapshot?.correspondenceId ?? invitation.currentScopeCorrespondenceId ?? null));
    const originsMap = workspace?.agreement?.sheets[ver.id]?.origins;
    const rawGroupsByKey: Record<
      string,
      { groupCodes: string[]; groupItemIds: string[]; sourceScopeId?: string | null }
    > = {};
    sortedLines.forEach((ln, idx) => {
      const origin = originsMap?.[ln.id];
      const gCodes = ln.groupCodes?.length ? ln.groupCodes : (origin?.groupCodes ?? []);
      const gIds = ln.groupItemIds?.length ? ln.groupItemIds : (origin?.groupItemIds ?? []);
      if (gCodes.length > 0 || gIds.length > 0) {
        rawGroupsByKey[localKeys[idx]] = {
          groupCodes: [...gCodes],
          groupItemIds: [...gIds],
          sourceScopeId: ver.basedOnScopeCorrespondenceId ?? null,
        };
      }
    });
    const effectiveScopesById: Record<string, ScopeItemSnapshotDto[]> = { ...readyScopesById };
    if (ver.basedOnScopeCorrespondenceId && scopeContext?.sourceScopeItems?.length) {
      effectiveScopesById[ver.basedOnScopeCorrespondenceId] = scopeContext.sourceScopeItems;
    }
    if (resolvedTargetScopeId && scopeContext?.targetScopeItems?.length) {
      effectiveScopesById[resolvedTargetScopeId] = scopeContext.targetScopeItems;
    }
    const relations = hydrateManualLineRelations(
      sortedLines,
      localKeys,
      originsMap,
      {
        sourceScopeId: ver.basedOnScopeCorrespondenceId ?? null,
        targetScopeId: resolvedTargetScopeId,
        scopesById: effectiveScopesById,
      },
    );

    setLines(
      sortedLines.length > 0
        ? sortedLines.map((ln, idx) =>
            makeGridRow({
              localKey: localKeys[idx],
              sourceLineId: ln.id,
              parentLineKey: relations[idx].parentLineKey,
              partKind: relations[idx].partKind,
              costMode: relations[idx].costMode,
              accessoryParentCode: relations[idx].accessoryParentCode,
              groupCodes: relations[idx].groupCodes,
              groupItemIds: relations[idx].groupItemIds,
              groupReconfirmReason: relations[idx].groupReconfirmReason,
              pendingRawGroup: relations[idx].pendingRawGroup,
              includedInQuoteLineId: ln.includedInQuoteLineId,
              requiredWithQuoteLineId: ln.requiredWithQuoteLineId,
              sourceDocumentId: sameDocument ? ln.sourceDocumentId : null,
              sourcePageRef: sameDocument ? ln.sourcePageRef : null,
              deviationNote: ln.deviationNote,
              conditionNote: ln.conditionNote,
              originalItemLinks: ln.itemLinks.map((lk) => ({
                projectItemId: lk.projectItemId,
                coverageRole: lk.coverageRole,
                offeredQtyRaw: lk.offeredQtyRaw,
                offeredQtyNum: lk.offeredQtyNum,
                offeredUnit: lk.offeredUnit,
              })),
              supplierItemName: ln.supplierItemName,
              supplierSpecText: ln.supplierSpecText ?? '',
              simpleKind: toSimpleKind(ln.responseType, ln.pricingRole),
              bundleBreakable: ln.bundleBreakable,
              quantityRaw: cleanDecimalInput(ln.quantityRaw ?? ln.quantityNum),
                unit:ln.unit??'',
              unitPriceDecimal: keepPrices && ln.unitPriceDecimal ? cleanDecimalInput(ln.unitPriceDecimal) : '',
              totalYuanText:
                keepPrices && ln.supplierLineTotalMinor !== null
                  ? formatMinorInput(ln.supplierLineTotalMinor, ver.minorUnit)
                  : '',
              totalAutoFilled: false,
              coveredItemIds: ln.itemLinks.map((lk) => lk.projectItemId),
              supplierRequirements: ln.supplierRequirements,
              techNote: ln.techNote ?? '',
              deviationLevel: ln.recordedLevel ?? ln.deviationLevel ?? 'normal',
              feeBindingMode: ln.feeBindingMode ?? 'independent',
            }),
          )
        : [makeGridRow()],
    );
    return rawGroupsByKey;
  };

  // 进入录单编辑器（支持：首版只填实报 / v2 智能承接框架 / 草稿续填 / 内部笔误更正）
  const enterEditor = (
    mode: 'new_supplier_version' | 'internal_revision',
    targetProp: SupplierProposalDto | null,
    baseVer: ProposalVersionDto | null,
    openInFullscreen: boolean = false,
    fromClarification = false,
    primary?: CorrespondenceDto,
  ): void => {
    if (preview || isLocked || (workspace?.locked && mode === 'internal_revision')) return;
    if(mode==='new_supplier_version' && targetProp?.latestVersionId && baseVer?.id!==targetProp.latestVersionId)
      return void toast.error('最新报价缺失，请刷新后重试');
    const draft=mode==='new_supplier_version'?targetProp?.draftPayload:null;
    const cacheKey=proposalKey(targetProp?.id??null);
    if (unsavedEditorCache.has(cacheKey) || localStorage.getItem(cacheKey)) {
      let saved: UnsavedLocalEditorDraft | null = unsavedEditorCache.get(cacheKey) ?? null;
      if (!saved) {
        try {
          const raw = localStorage.getItem(cacheKey);
          saved = raw ? (JSON.parse(raw) as UnsavedLocalEditorDraft | null) : null;
        } catch {
          clearDraft(cacheKey);
          saved = null;
        }
      }
      if (saved && workspace) {
        const liveProp = saved.editProposalId
          ? workspace.proposals.find((p) => p.id === saved!.editProposalId)
          : null;
        const staleMissingProp = Boolean(saved.editProposalId && !liveProp);
        const staleVersion = Boolean(
          liveProp && (saved.editBaseVersion?.id ?? null) !== (liveProp.latestVersionId ?? null),
        );
        const staleLock = Boolean(
          liveProp &&
            saved.editBaselineLockVersion !== null &&
            saved.editBaselineLockVersion !== liveProp.lockVersion,
        );
        const staleReceipt = Boolean(
          saved.binding?.id &&
            !correspondences.some(
              (c) => c.id === saved!.binding!.id && c.deliveryStatus === 'received',
            ),
        );
        if (staleMissingProp || staleVersion || staleLock || staleReceipt) {
          clearDraft(cacheKey);
          saved = null;
        }
      }
      if (saved) {
        if (primary && saved.binding?.id !== primary.id) {
          return void toast.error('本机有其他来件的草稿，请先继续录入或清除该草稿');
        }
        restoreEditor(cacheKey, targetProp?.id ?? null);
        return;
      }
    }
    if(primary && draft && draft.primaryCorrespondenceId!==primary.id)
      return void toast.error('本方案有其他草稿，请先处理原草稿');
    const root=primary ?? correspondences.find(c=>c.id===draft?.primaryCorrespondenceId);
    if(draft?.primaryCorrespondenceId && !root) return void toast.error('草稿关联的来件已失效');
    if(draft?.expectedPreviousVersionId!==undefined && draft.expectedPreviousVersionId!==(baseVer?.id??null))
      return void toast.error('前版已变化，请先核对草稿');
    if(mode==='new_supplier_version' && !draft && !root && !availableRequests(options,scopeEvent,correspondences,targetProp).length) {
      setNeedsAction(true);setSubView('files');setFullscreenOpen(false);return;
    }
    const batch=receiptBatch(root,correspondences);
    const carried=normalizeDraftDocumentLinksForRestore(baseVer?.documentLinks??[]);
    const received=[...new Set(batch.flatMap(c=>c.documentIds))].filter(id=>!carried.some(l=>l.documentId===id))
      .map(documentId=>({documentId,purposes:inferDocumentPurposesFromFileName(projectDocs.find(d=>d.id===documentId)?.fileName??'')}));
    setBinding(root?{id:root.id,previousId:baseVer?.id??null,scopeId:root.basedOnScopeId??draft?.basedOnScopeCorrespondenceId??invitation.currentScopeCorrespondenceId??null,
      invitationLock:clarificationInvitation.lockVersion}:undefined);
    setNeedsAction(false);
    setSubView('quote');
    setEditMode(mode);
    setSelectedProposalId(targetProp?.id??null);
    setQuoteChoice(root?.requestId ?? root?.id ?? draft?.requestId ?? '');
    setEditProposalId(targetProp?.id ?? null);
    setEditBaseVersion(baseVer);
    setEditBaselineLockVersion(targetProp?.lockVersion ?? null);
    setCarryForwardSourceVer(null);
    unsavedEditorCache.delete(proposalKey(targetProp?.id ?? null));
    const sessionId = ++editorSessionIdRef.current;
    setRecordChangeNote(draft?.recordChangeNote??'');
    setAnsweredClarIds([]);
    setLastDraftSavedAt('');
    publishIdemKeyRef.current = generateIdempotencyKey(`pub-${invitation.id.slice(0, 8)}`);

    if (mode === 'internal_revision' && baseVer) {
      const baseScopeId = baseVer.basedOnScopeCorrespondenceId ?? scopeSnapshot?.correspondenceId ?? null;
      const syncBaseScope =
        baseScopeId === scopeSnapshot?.correspondenceId
          ? scopeDemandItems
          : baseScopeId && editorScopeStates[baseScopeId]?.status === 'ready'
            ? (editorScopeStates[baseScopeId] as { status: 'ready'; items: ScopeItemSnapshotDto[] }).items
            : null;
      const pendingRawGroups = populateFromVersion(baseVer, true, true, {
        sourceScopeItems: syncBaseScope,
        targetScopeId: baseScopeId,
        targetScopeItems: syncBaseScope,
      });
      pendingRawGroupsRef.current = pendingRawGroups;
      if (baseScopeId && !syncBaseScope) {
        void loadScopeDemandItemsById(baseScopeId).then((fetched) => {
          if (editorSessionIdRef.current !== sessionId || !fetched || fetched.length === 0) return;
          const nextScopesById = { ...readyScopesById, [baseScopeId]: fetched };
          setLines((prev) =>
            patchPendingGroupRowsAfterScopeLoad(prev, pendingRawGroups, {
              sourceScopeId: null,
              targetScopeId: baseScopeId,
              scopesById: nextScopesById,
            }),
          );
        });
      }
      setSelectedDocs(
        baseVer.documentLinks.map((d) => ({ documentId: d.documentId, purposes: d.purposes })),
      );
    } else if (targetProp?.draftPayload) {
      const d: PublishProposalVersionRequest = targetProp.draftPayload;
      const draftScale: number = d.minorUnit ?? getCurrencyMinorUnit(d.currency || defaultCurrency || 'CNY');
      setCurrency(d.currency || defaultCurrency || 'CNY');
      setVersionMinorUnit(typeof d.minorUnit === 'number' ? d.minorUnit : null);
      setPreservedConditions(normalizeDraftCommercialConditionsForRestore(d.commercialConditions));
      const rawTaxRate = typeof d.taxRate === 'string' ? d.taxRate : null;
      const rawCoverMinor = typeof d.coverTotalMinor === 'string' ? d.coverTotalMinor : null;
      setCoverYuanText(rawCoverMinor ? formatMinorInput(rawCoverMinor, draftScale) : '');
      if (d.taxMode === 'tax_excluded') setTaxPreset('tax_excluded');
      else if (d.taxMode === 'unknown') setTaxPreset('unknown');
      else if (cleanDecimalInput(rawTaxRate) === '0.13') setTaxPreset('tax_included_13');
      else setTaxPreset('tax_included_other');
      setTaxRate(cleanDecimalInput(rawTaxRate));
      setQuoteDate(typeof d.quoteDate === 'string' ? d.quoteDate : '');
      setDeliveryTerms(typeof d.deliveryTerms === 'string' ? d.deliveryTerms : '');
      setFreight(typeof d.commercialTerms?.freight === 'string' ? d.commercialTerms.freight : '');
      setInstallation(typeof d.commercialTerms?.installation === 'string' ? d.commercialTerms.installation : '');
      setPaymentTerms(typeof d.commercialTerms?.paymentTerms === 'string' ? d.commercialTerms.paymentTerms : '');
      setWarranty(typeof d.commercialTerms?.warranty === 'string' ? d.commercialTerms.warranty : '');
      setValidUntil(typeof d.validUntil === 'string' ? d.validUntil : '');
      setSelectedDocs(normalizeDraftDocumentLinksForRestore(d.documentLinks));
      const draftLines = normalizeDraftLinesForRestore(d);
      const draftLocalKeys = draftLines.map(
        (ln, idx) => `r-draft-${ln.id ?? ln.lineNo}-${idx}`,
      );
      const draftSourceScopeId = d.basedOnScopeCorrespondenceId ?? null;
      const targetScopeId =
        scopeSnapshot?.correspondenceId ?? invitation.currentScopeCorrespondenceId ?? null;
      const draftSourceScopeItems =
        draftSourceScopeId && draftSourceScopeId === scopeSnapshot?.correspondenceId
          ? scopeDemandItems
          : draftSourceScopeId && editorScopeStates[draftSourceScopeId]?.status === 'ready'
            ? (editorScopeStates[draftSourceScopeId] as { status: 'ready'; items: ScopeItemSnapshotDto[] }).items
            : null;
      const pendingDraftGroups: Record<
        string,
        { groupCodes: string[]; groupItemIds: string[]; sourceScopeId?: string | null }
      > = {};
      draftLines.forEach((ln, idx) => {
        if ((ln.groupCodes?.length ?? 0) > 0 || (ln.groupItemIds?.length ?? 0) > 0) {
          pendingDraftGroups[draftLocalKeys[idx]] = {
            groupCodes: [...(ln.groupCodes ?? [])],
            groupItemIds: [...(ln.groupItemIds ?? [])],
            sourceScopeId: draftSourceScopeId,
          };
        }
      });
      pendingRawGroupsRef.current = pendingDraftGroups;
      const draftRelations = hydrateManualLineRelations(
        draftLines as QuoteLineInput[],
        draftLocalKeys,
        undefined,
        {
          sourceScopeId: draftSourceScopeId,
          targetScopeId,
          scopesById: readyScopesById,
        },
      );
      setLines(
        draftLines.length > 0
          ? draftLines.map((ln, idx) =>
              makeGridRow({
                localKey: draftLocalKeys[idx],
                sourceLineId: ln.id ?? null,
                parentLineKey: draftRelations[idx].parentLineKey,
                partKind: draftRelations[idx].partKind,
                costMode: draftRelations[idx].costMode,
                accessoryParentCode: draftRelations[idx].accessoryParentCode,
                groupCodes: draftRelations[idx].groupCodes,
                groupItemIds: draftRelations[idx].groupItemIds,
                groupReconfirmReason: draftRelations[idx].groupReconfirmReason,
                pendingRawGroup: draftRelations[idx].pendingRawGroup,
                includedInQuoteLineId: ln.includedInQuoteLineId ?? null,
                requiredWithQuoteLineId: ln.requiredWithQuoteLineId ?? null,
                sourceDocumentId: ln.sourceDocumentId ?? null,
                sourcePageRef: ln.sourcePageRef ?? null,
                deviationNote: ln.deviationNote ?? null,
                conditionNote: ln.conditionNote ?? null,
                originalItemLinks: ln.itemLinks.map((lk) => ({
                  projectItemId: lk.projectItemId,
                  coverageRole: lk.coverageRole,
                  offeredQtyRaw: lk.offeredQtyRaw ?? null,
                  offeredQtyNum: lk.offeredQtyNum ?? null,
                  offeredUnit: lk.offeredUnit ?? null,
                })),
                supplierItemName: ln.supplierItemName,
                supplierSpecText: ln.supplierSpecText ?? '',
                simpleKind: toSimpleKind(ln.responseType ?? 'offered', ln.pricingRole ?? 'single_item'),
                bundleBreakable: ln.bundleBreakable ?? 'no',
                quantityRaw: cleanDecimalInput(ln.quantityRaw ?? ln.quantityNum),
                unit: ln.unit ?? '',
                unitPriceDecimal: cleanDecimalInput(ln.unitPriceDecimal),
                totalYuanText: ln.supplierLineTotalMinor
                  ? formatMinorInput(ln.supplierLineTotalMinor, draftScale)
                  : '',
                totalAutoFilled: false,
                coveredItemIds: ln.itemLinks.map((lk) => lk.projectItemId),
                supplierRequirements: ln.supplierRequirements,
                techNote: ln.techNote ?? '',
                deviationLevel: ln.deviationLevel ?? 'normal',
                feeBindingMode: ln.feeBindingMode ?? 'independent',
              }),
            )
          : [makeGridRow()],
      );
      if (
        draftSourceScopeId &&
        !draftSourceScopeItems &&
        draftLines.some((ln) => (ln.groupCodes?.length ?? 0) >= 2 && !(ln.groupItemIds?.length))
      ) {
        void loadScopeDemandItemsById(draftSourceScopeId).then((fetched) => {
          if (editorSessionIdRef.current !== sessionId || !fetched || fetched.length === 0) return;
          const nextScopesById = { ...readyScopesById, [draftSourceScopeId]: fetched };
          setLines((prev) =>
            patchPendingGroupRowsAfterScopeLoad(prev, pendingDraftGroups, {
              sourceScopeId: null,
              targetScopeId,
              scopesById: nextScopesById,
            }),
          );
        });
      }
      toast.info('已恢复上次暂存的报价草稿');
    } else if (baseVer) {
      // 智能 v2 续录：跨发函快照时严格通过来源冻结快照恢复稳定 UUID，再按当前发函快照重映射 groupCodes！
      setCarryForwardSourceVer(baseVer);
      const srcScopeId = baseVer.basedOnScopeCorrespondenceId ?? null;
      const targetScopeId =
        scopeSnapshot?.correspondenceId ?? invitation.currentScopeCorrespondenceId ?? null;
      const syncSourceScope =
        srcScopeId && srcScopeId === scopeSnapshot?.correspondenceId
          ? scopeDemandItems
          : srcScopeId && editorScopeStates[srcScopeId]?.status === 'ready'
            ? (editorScopeStates[srcScopeId] as { status: 'ready'; items: ScopeItemSnapshotDto[] }).items
            : null;
      const pendingRawGroups = populateFromVersion(baseVer, !fromClarification, root?.eventType==='supplier_update', {

        sourceScopeItems: syncSourceScope,
        targetScopeId,
        targetScopeItems: scopeDemandItems,
      });
      pendingRawGroupsRef.current = pendingRawGroups;
      if (
        srcScopeId &&
        !syncSourceScope &&
        baseVer.lines.some((ln) => (ln.groupCodes?.length ?? 0) >= 2 && !(ln.groupItemIds?.length))
      ) {
        void loadScopeDemandItemsById(srcScopeId).then((fetched) => {
          if (editorSessionIdRef.current !== sessionId || !fetched || fetched.length === 0) return;
          const nextScopesById = { ...readyScopesById, [srcScopeId]: fetched };
          setLines((prev) =>
            patchPendingGroupRowsAfterScopeLoad(prev, pendingRawGroups, {
              sourceScopeId: null,
              targetScopeId,
              scopesById: nextScopesById,
            }),
          );
        });
      }
      setSelectedDocs([...carried,...received]);
      toast.info(`已带入 ${formatVersionTag(baseVer)} 条款与设备清单（请核对并勾选本次原件）`);
    } else {
      // 全新首版只录实际报价，保留单设备快捷填充
      setCurrency(defaultCurrency || 'CNY');
      setVersionMinorUnit(null);
      setPreservedConditions([]);
      setCoverYuanText('');
      setTaxPreset('tax_included_13');
      setTaxRate('0.13');
      setQuoteDate('');
      setDeliveryTerms('');
      setFreight('');
      setInstallation('');
      setPaymentTerms('');
      setWarranty('');
      setValidUntil('');
      setSelectedDocs(received);
      if (scopeDemandItems.length === 1) {
        setLines(
          scopeDemandItems.map((si) =>
            makeGridRow({
              supplierItemName: si.snapshotName,
              supplierSpecText: si.snapshotModelSpec ?? '',
              simpleKind: 'single_item',
              quantityRaw: si.snapshotQuantityRaw ?? '',
              coveredItemIds: [si.projectItemId],
            }),
          ),
        );
      } else {
        setLines([makeGridRow()]);
      }
    }

    if (openInFullscreen) setFullscreenOpen(true);
  };

  // 就地创建并列备选方案（如 华辰重工 S2 备选方案 312万）
  const createProposalMutation = useMutation({
    mutationFn: () => {
      const nextNum: number = proposals.length + 1;
      const code: string = `S${nextNum}`;
      return api.responses.createProposal(projectId, {
        invitationId: invitation.id,
        proposalCode: code,
        title: newPropTitle.trim() || `备选方案 ${code}`,
        description: newPropDesc.trim() || undefined,
      });
    },
    retry: false,
    onSuccess: (created: SupplierProposalDto) => {
      toast.success(`已新增并列方案「${created.proposalCode} ${created.title}」`);
      setCreatingProposal(false);
      setNewPropTitle('');
      setNewPropDesc('');
      setSelectedProposalId(created.id);
      onSelectVersion(null);
      void queryClient.invalidateQueries({
        queryKey: ['invitation-workspace', projectId, invitation.id],
      });
      void queryClient.invalidateQueries({ queryKey: ['workbench-tree', projectId] });
      // 顺滑直接进入新方案首版录单！
      enterEditor('new_supplier_version', created, null, false);
    },
    onError: (err: unknown) => toast.error(extractApiErrorMessage(err, '创建备选方案失败')),
  });

  const buildPublishPayload = (
    prop: SupplierProposalDto | null,
  ): PublishProposalVersionRequest => {
    const source = editMode === 'internal_revision' ? editBaseVersion : prop?.draftPayload ?? (voluntary ? editBaseVersion : undefined);
    const resolvedTaxMode: TaxMode =
      taxPreset === 'tax_excluded'
        ? 'tax_excluded'
        : taxPreset === 'unknown'
          ? 'unknown'
          : 'tax_included';
    const resolvedTaxRate: string | null =
      taxPreset === 'tax_included_13'
        ? '0.13'
        : taxPreset === 'tax_included_other' || taxPreset === 'tax_excluded'
          ? taxRate.trim() || null
          : null;

    const filledLines: GridLineDraft[] = lines.filter(
      (l) => l.supplierItemName.trim().length > 0,
    );
    const keptSourceIds: Set<string> = new Set(
      filledLines
        .filter((l) => Boolean(l.sourceLineId))
        .map((l) => l.sourceLineId as string),
    );
    assertEditorScopeReady();
    const serializedRelations = serializeManualLineRelations(
      filledLines.map((l) => ({ ...l, sourceLineId: l.sourceLineId ?? l.localKey })),
      activeEditorScope.items,
      { requireTargetScope: Boolean(activeEditorScope.targetScopeId) },
    );
    if (serializedRelations.error) {
      throw new Error(serializedRelations.error);
    }

    type QuoteLineInputWithContract = QuoteLineInput & {
      groupCodes?: string[];
      groupItemIds?: string[];
      parentLineNo?: number;
      partKind?: ManualPartKind;
      costMode?: QuoteCostMode;
    };

    const payloadLines: QuoteLineInput[] = filledLines.map((l, idx): QuoteLineInput => {
      const rel = serializedRelations.relations[idx];
      const { responseType, pricingRole } = fromSimpleKind(rel?.groupCodes?.length?'single_item':l.simpleKind);
      const totalMinor: string | null =
        responseType === 'offered' && pricingRole === 'free_of_charge'
          ? '0'
          : responseType === 'offered' && pricingRole !== 'included_in_line'
            ? decimalInputToMinorString(l.totalYuanText, activeMinorUnit)
            : null;
      const linePayload: QuoteLineInputWithContract = {
        id: l.sourceLineId ?? l.localKey,
        lineNo: idx + 1,
        responseType,
        pricingRole,
        bundleBreakable: pricingRole === 'bundle_total' ? l.bundleBreakable : 'unknown',
        includedInQuoteLineId: rel?.includedInQuoteLineId ?? null,
        requiredWithQuoteLineId: rel?.requiredWithQuoteLineId ?? null,
        ...(rel?.groupCodes
          ? {
              groupCodes: rel.groupCodes,
              ...(rel.groupItemIds ? { groupItemIds: rel.groupItemIds } : {}),
            }
          : {}),
        ...(rel?.partKind==='accessory' && !rel.parentLineNo
          ? {partKind:rel.partKind, accessoryParentCode:rel.accessoryParentCode} : {}),
        ...(rel?.parentLineNo !== undefined
          ? {
              parentLineNo: rel.parentLineNo,
              partKind: rel.partKind,
              costMode: rel.costMode,
            }
          : {}),
        supplierItemName: l.supplierItemName.trim(),
        supplierSpecText: l.supplierSpecText.trim() || null,
        quantityRaw: l.quantityRaw.trim() || null,
        unit:l.unit?.trim()||undefined,
        unitPriceDecimal:
          responseType === 'offered' && pricingRole !== 'included_in_line' && l.unitPriceDecimal.trim()
            ? sanitizePastedMoney(l.unitPriceDecimal)
            : null,
        supplierLineTotalMinor: totalMinor,
        sourceDocumentId: l.sourceDocumentId ?? null,
        sourcePageRef: l.sourcePageRef ?? null,
        supplierRequirements: l.supplierRequirements,
        techNote: l.techNote.trim() ? l.techNote : null,
        deviationNote: l.deviationNote ?? null,
        conditionNote: l.conditionNote ?? null,
        deviationLevel: l.deviationLevel,
        feeBindingMode: pricingRole === 'separate_fee' ? l.feeBindingMode : 'independent',
        itemLinks:
          rel?.parentLineNo !== undefined || (rel?.groupCodes?.length ?? 0) >= 2
            ? []
            : l.coveredItemIds.map((itemId) => {
                const orig = l.originalItemLinks?.find((x) => x.projectItemId === itemId);
                const original=editBaseVersion?.lines.find(ln=>ln.id===l.sourceLineId);
                const edited=original&&l.coveredItemIds.length===1&&l.simpleKind==='single_item'&&
                  (cleanDecimalInput(original.quantityRaw??original.quantityNum)!==cleanDecimalInput(l.quantityRaw)||(original.unit??'')!==(l.unit??''));
                return orig&&!edited
                  ? {
                      projectItemId: itemId,
                      coverageRole: orig.coverageRole,
                      offeredQtyRaw: orig.offeredQtyRaw ?? undefined,
                      offeredQtyNum: orig.offeredQtyNum ?? undefined,
                      offeredUnit: orig.offeredUnit ?? undefined,
                    }
                  : {
                      projectItemId: itemId,
                      coverageRole: orig?.coverageRole??'supply_primary',
                    };
              }),
      };
      return linePayload;
    });

    // 更正/改版时绝不静默删掉原采购条件：关联行已移除时降级为 unclear 待重新核实，失效历史目标行亦保留为待核
    const baselineLineIds = editBaseVersion ? new Set(editBaseVersion.lines.map((l) => l.id)) : undefined;
    const validConditions: CommercialConditionRule[] = preserveCommercialConditionsOnRevision(
      preservedConditions,
      keptSourceIds,
      baselineLineIds,
    );

    return {
      expectedLockVersion: editBaselineLockVersion ?? prop?.lockVersion,
      ...manualVersionSource(editMode==='internal_revision'?'internal_revision':'new_supplier_version',
        editBaseVersion,binding,basis?.receipt,basis?.action,invitation.currentScopeCorrespondenceId,
        answeredClarIds.filter(id=>openClars.some(c=>c.id===id))),
      publishMode: editMode === 'internal_revision' ? 'internal_revision' : 'new_supplier_version',
      baseVersionId: editMode === 'internal_revision' ? editBaseVersion?.id ?? null : null,
      targetSupplierVersionNo:
        editMode === 'internal_revision' ? editBaseVersion?.supplierVersionNo : undefined,
      recordChangeReason:
        editMode === 'internal_revision' ? 'entry_correction' : 'initial_entry',
      recordChangeNote: recordChangeNote.trim() || undefined,
      supplierDocNo: source?.supplierDocNo ?? undefined,
      notes: source?.notes ?? undefined,
      quoteDate: quoteDate.trim() || undefined,
      validUntil: validUntil.trim() || undefined,
      deliveryTerms: deliveryTerms.trim() || undefined,
      currency: currency.trim().toUpperCase() || 'CNY',
      minorUnit: activeMinorUnit,
      coverTotalMinor: decimalInputToMinorString(coverYuanText, activeMinorUnit),
      taxMode: resolvedTaxMode,
      taxRate: resolvedTaxRate,
      commercialTerms: {
        remarks: source?.commercialTerms?.remarks,
        freight: freight.trim() || undefined,
        installation: installation.trim() || undefined,
        paymentTerms: paymentTerms.trim() || undefined,
        warranty: warranty.trim() || undefined,
      },
      commercialConditions: validConditions,
      lines: payloadLines,
      documentLinks: selectedDocs,

      idempotencyKey:
        publishIdemKeyRef.current || generateIdempotencyKey(`pub-${invitation.id.slice(0, 8)}`),
    };
  };

  function assignNewProposal(id: string) {
    setEditProposalId(id);
    setSelectedProposalId(id);
    const draft = latestEditorRef.current;
    if (draft && viewer) {
      try {
        localStorage.setItem(proposalKey(id), JSON.stringify({ ...draft, editProposalId:id }));
        localStorage.setItem(draftRoot+':active',proposalKey(id));
        clearDraft(proposalKey(null));
      } catch { toast.error('无法更新本机草稿，已保留原件'); }
    }
    void queryClient.invalidateQueries({ queryKey: ['invitation-workspace', projectId, invitation.id] });
  }
  const assertValidMoneyInputs = (targetLines: GridLineDraft[], actionLabel: string): void => {
    if (isDecimalMoneyInputInvalid(coverYuanText)) {
      throw new Error(`封面总价格式异常，请填入纯数字后再${actionLabel}`);
    }
    for (let idx: number = 0; idx < targetLines.length; idx += 1) {
      const l = targetLines[idx];
      const noPrice: boolean =
        l.simpleKind === 'not_offered' ||
        l.simpleKind === 'tech_only' ||
        l.simpleKind === 'free_of_charge' ||
        l.simpleKind === 'included_in_line';
      if (noPrice) continue;
      if (isDecimalMoneyInputInvalid(l.unitPriceDecimal)) {
        throw new Error(`第 ${idx + 1} 行「${l.supplierItemName.trim()}」单价格式异常，请填入纯数字后再${actionLabel}`);
      }
      if (isDecimalMoneyInputInvalid(l.totalYuanText)) {
        throw new Error(`第 ${idx + 1} 行「${l.supplierItemName.trim()}」合价格式异常，请填入纯数字后再${actionLabel}`);
      }
    }
  };

  const saveDraftMutation = useMutation({
    mutationFn: async () => {
      assertEditorScopeReady();
      const filledDraftLines = lines.filter((l) => l.supplierItemName.trim().length > 0);
      assertValidMoneyInputs(filledDraftLines, '暂存草稿');
      const draftRelationCheck = serializeManualLineRelations(
        filledDraftLines.map((l) => ({ ...l, sourceLineId: l.sourceLineId ?? l.localKey })),
        activeEditorScope.items,
        { requireTargetScope: Boolean(activeEditorScope.targetScopeId) },
      );
      if (draftRelationCheck.error) {
        throw new Error(draftRelationCheck.error);
      }
      let targetProp = editProposalId ? proposals.find((p) => p.id === editProposalId) : null;
      if (editProposalId && !targetProp) throw Error('找不到草稿对应方案，请刷新后核对');
      if (!editProposalId && proposals.length) throw Error('本地草稿没有关联报价方案，请先核对已有方案');
      if (!targetProp) {
        targetProp = await api.responses.createProposal(projectId, {
          invitationId: invitation.id,
          proposalCode: 'S1',
          title: '主报价方案',
        });
        assignNewProposal(targetProp.id);
      }
      const expectedLock: number | undefined =
        editBaselineLockVersion !== null ? editBaselineLockVersion : targetProp.lockVersion;
      const payload = buildPublishPayload(targetProp);
      return api.responses.saveDraft(projectId, targetProp.id, {
        expectedLockVersion: expectedLock,
        draftPayload: payload,
      });
    },
    retry: false,
    onSuccess: (res) => {
      const hhmmss: string = new Date().toTimeString().slice(0, 8);
      setEditBaselineLockVersion(res.lockVersion);
      setLastDraftSavedAt(hhmmss);
      toast.success(`草稿已暂存（${hhmmss}）`);
      void queryClient.invalidateQueries({
        queryKey: ['invitation-workspace', projectId, invitation.id],
      });
      void queryClient.invalidateQueries({ queryKey: ['workbench-tree', projectId] });
    },
    onError: (err: unknown) => toast.error(extractApiErrorMessage(err, '暂存草稿失败')),
  });

  const clearServerDraftMutation = useMutation({
    mutationFn: async (targetProp: SupplierProposalDto) =>
      api.responses.saveDraft(projectId, targetProp.id, {
        expectedLockVersion: targetProp.lockVersion,
        draftPayload: null,
      }),
    retry: false,
    onSuccess: (_res, targetProp) => {
      clearDraft(proposalKey(targetProp.id));
      if (editProposalId === targetProp.id) {
        setEditMode('none');
        setBinding(undefined);
        setEditBaselineLockVersion(null);
        setCarryForwardSourceVer(null);
      }
      setConfirmClearServerDraft(null);
      setConfirmDiscard(false);
      toast.success('已清除暂存草稿');
      void queryClient.invalidateQueries({
        queryKey: ['invitation-workspace', projectId, invitation.id],
      });
      void queryClient.invalidateQueries({ queryKey: ['workbench-tree', projectId] });
      void queryClient.invalidateQueries({ queryKey: ['overview', projectId] });
      void queryClient.invalidateQueries({ queryKey: ['follow'] });
    },
    onError: (err: unknown) => toast.error(extractApiErrorMessage(err, '清除暂存草稿失败')),
  });

  const publishMutation = useMutation({
    mutationFn: async () => {
      assertEditorScopeReady();
      if(editMode==='new_supplier_version'&&!basis) throw Error('请核对本轮来件与发函，来源已失效或已被使用');
      if(binding && lines.some(l=>l.sourceDocumentId && !selectedDocs.some(d=>d.documentId===l.sourceDocumentId)))
        throw Error('有报价行引用了未勾选的文件，请先更换行出处或勾选该原件');
      if(binding && selectedDocs.some(d=>!eligibleDocs.has(d.documentId))) throw Error('请核对所选文件是否来自本次收件或直接前版');
      if(binding && !selectedDocs.some(d=>receiptBatch(bound,correspondences).some(c=>c.documentIds.includes(d.documentId))))
        throw Error('请至少勾选一份本次新交原件');
      const filledLines = lines.filter((l) => l.supplierItemName.trim().length > 0);
      if (filledLines.length === 0) throw new Error('请至少填写 1 条报价明细名称');
      if ((editMode==='internal_revision' || editBaseVersion) && !recordChangeNote.trim())
        throw Error('请填写本版变更说明');
      // 严禁把标红的非法数字静默吞成空价发布进数据库！
      if (isDecimalMoneyInputInvalid(coverYuanText)) {
        throw new Error('封面总价格式异常，请填入纯数字后再发布');
      }
      const relationCheck = serializeManualLineRelations(
        filledLines,
        activeEditorScope.items,
        { requireTargetScope: Boolean(activeEditorScope.targetScopeId) },
      );
      if (relationCheck.error) {
        throw new Error(relationCheck.error);
      }
      for (let idx: number = 0; idx < filledLines.length; idx += 1) {
        const l = filledLines[idx];
        const hasParentChild = Boolean(l.parentLineKey);
        const hasGroupCodes = (l.groupCodes?.length ?? 0) >= 2;
        if (!hasParentChild && l.partKind==='accessory' && !l.accessoryParentCode)
          throw Error('第 '+(idx+1)+' 行请选择配套所属工位');
        if (!hasParentChild && l.partKind==='accessory' && (hasGroupCodes || l.coveredItemIds.length || l.simpleKind!=='single_item'))
          throw Error('第 '+(idx+1)+' 行配套单独列价，不能同时占用设备数量或合报');
        if (
          !hasParentChild && l.partKind!=='accessory' &&
          !hasGroupCodes &&
          ['single_item','bundle_total','included_in_line','free_of_charge'].includes(l.simpleKind) &&
          !l.coveredItemIds.length
        ) {
          throw new Error('第 '+(idx+1)+' 行请关联项目设备（或设为上级子项 / 多工位合报）。超出我方范围时先核实，勿自行加设备。');
        }
        const noPrice: boolean =
          l.simpleKind === 'not_offered' ||
          l.simpleKind === 'tech_only' ||
          l.simpleKind === 'free_of_charge' ||
          l.simpleKind === 'included_in_line';
        if (noPrice) continue;
        if (isDecimalMoneyInputInvalid(l.unitPriceDecimal)) {
          throw new Error(`第 ${idx + 1} 行「${l.supplierItemName.trim()}」单价格式异常，请填纯数字`);
        }
        if (isDecimalMoneyInputInvalid(l.totalYuanText)) {
          throw new Error(`第 ${idx + 1} 行「${l.supplierItemName.trim()}」行合价格式异常，请填纯数字`);
        }
      }

      const totalMinor = decimalInputToMinorString(coverYuanText.trim()||originalAmount, activeMinorUnit);
      if(!/^\d+$/.test(originalCount)||Number(originalCount)<1||totalMinor==null)
        throw Error('请对照原件核实原报价条数（≥1）和总金额，未核清可先暂存');
      let targetProp = editProposalId ? proposals.find((p) => p.id === editProposalId) : null;
      if (editProposalId && !targetProp) throw Error('找不到草稿对应方案，请刷新后核对');
      if (!editProposalId && proposals.length) throw Error('本地草稿没有关联报价方案，请先核对已有方案');
      if (!targetProp) {
        targetProp = await api.responses.createProposal(projectId, {
          invitationId: invitation.id,
          proposalCode: 'S1',
          title: '主报价方案',
        });
        assignNewProposal(targetProp.id);
      }
      const payload = buildPublishPayload(targetProp);
      payload.manualCheck={rowCount:Number(originalCount),totalMinor};
      return api.responses.publishVersion(projectId, targetProp.id, payload);
    },
    retry: false,
    onSuccess: (res) => {
      toast.success(
        editMode === 'internal_revision'
          ? `已保存更正（仍为 ${formatVersionTag(res)}）`
          : `已发布报价 ${formatVersionTag(res)}（共 ${res.lineCount} 行）`,
      );
      publishIdemKeyRef.current = '';
      clearDraft(draftCacheKey);
      if (latestEditorRef.current) clearDraft(proposalKey(latestEditorRef.current.editProposalId));
      setEditMode('none');
      setBinding(undefined);
      setEditBaseVersion(null);
      setEditBaselineLockVersion(null);
      setCarryForwardSourceVer(null);
      onSelectVersion(res.versionId);
      void invalidateProjectQueries(queryClient, projectId);
    },
    onError: (err: unknown) => toast.error(extractApiErrorMessage(err, '发布报价失败')),
  });

  // 原地更正历史/现行报价版本附件（例如已有 V3 时更正 V2 附件：留理由和旧件，不造 V4）
  const fixDocMutation = useMutation({
    retry: false,
    mutationFn: async (args: { primaryCorrId: string; reqId: string }) => {
      if (!fixDocReason.trim()) throw new Error('请填写更正理由');
      if (fixDocFiles.length === 0) throw new Error('请选择更正后的附件');
      const uploadedLinks: Array<{ documentId: string; purposes: DocumentPurpose[] }> = [];
      for (const file of fixDocFiles) {
        const up = await uploadFile(file);
        const hashBuf = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
        const contentSha256 = Array.from(new Uint8Array(hashBuf), (b) =>
          b.toString(16).padStart(2, '0'),
        ).join('');
        const dotIdx = file.name.lastIndexOf('.');
        const ext = dotIdx >= 0 ? file.name.slice(dotIdx + 1).toLowerCase() : '';
        const inferred = inferDocumentPurposesFromFileName(file.name);
        const doc = await api.documents.registerDocument({
          projectId,
          supplierId: invitation.supplierId,
          fileName: file.name,
          fileExt: ext || undefined,
          fileSize: file.size,
          contentSha256,
          storageType: 'dataloom',
          bucketId: up.bucketId,
          storagePath: up.filePath,
          fileUrl: up.url,
          containsPrice: true,
          uploadRequestId: `fix-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        });
        uploadedLinks.push({ documentId: doc.id, purposes: inferred });
      }
      return api.sourcing.recordCorrespondence(projectId, invitation.id, {
        direction: 'inbound',
        eventType: 'inbound_files',
        requestId: args.reqId,
        supplementTo: args.primaryCorrId,
        idempotencyKey: fixDocIdemRef.current,
        channel: 'other',
        deliveryStatus: 'received',
        summary: `更正附件：${fixDocReason.trim()}`,
        detailNote: fixDocReason.trim(),
        documentLinks: uploadedLinks,
      });
    },
    onSuccess: () => {
      fixDocIdemRef.current = generateIdempotencyKey('fix-doc');
      setFixDocOpen(false);
      setFixDocReason('');
      setFixDocFiles([]);
      for (const key of [
        ['invitation-workspace', projectId, invitation.id],
        ['comparison-eval-union', projectId],
        ['comparison-reviews', projectId],
        ['documents', projectId],
        ['workbench-tree', projectId],
        ['follow'],
      ]) {
        void queryClient.invalidateQueries({ queryKey: key });
      }
      toast.success('已更正附件，旧件与理由已保留（未生成新版本）');
    },
    onError: (err) => toast.error(extractApiErrorMessage(err, '更正附件失败')),
  });

  // 就地追加设备到本厂范围（双按钮一步直达：保存待发 / 登记已发）
  const appendScopeMutation = useMutation({
    mutationFn: async (notifyNow: boolean): Promise<void> => {
      const summary = scopeSummary.trim() || `追加询价设备（${appendItemIds.length} 项）`;
      const upsertItems = appendItemIds.map((id) => ({ projectItemId: id }));
      if (notifyNow) {
        await api.sourcing.confirmScopeChange(projectId, invitation.id, {
          expectedLockVersion: invitation.lockVersion,
          expectedPrevScopeId: invitation.currentScopeCorrespondenceId,
          upsertItems,
          removeItemIds: [],
          channel: 'wechat',
          summary,
          idempotencyKey: generateIdempotencyKey(`append-send-${invitation.id.slice(0, 8)}`),
        });
        return;
      }
      await api.sourcing.saveScopeDraft(projectId, invitation.id, {
        expectedPrevScopeId: invitation.currentScopeCorrespondenceId,
        upsertItems,
        summary,
      });
    },
    retry: false,
    onSuccess: (_res, notifyNow) => {
      toast.success(
        notifyNow
          ? `已登记发出追加设备（+${appendItemIds.length} 项），原有设备已发参数与询价数量保持不变`
          : `已保存待发草稿（+${appendItemIds.length} 项），未对外发出`,
      );
      setAppendOpen(false);
      setAppendItemIds([]);
      setScopeSearch('');
      setScopeSummary('');
      void queryClient.invalidateQueries({
        queryKey: ['invitation-workspace', projectId, invitation.id],
      });
      void queryClient.invalidateQueries({ queryKey: ['workbench-tree', projectId] });
      void queryClient.invalidateQueries({ queryKey: ['items', projectId] });
      void queryClient.invalidateQueries({ queryKey: ['overview', projectId] });
      void queryClient.invalidateQueries({ queryKey: ['follow'] });
    },
    onError: (err: unknown) => toast.error(extractApiErrorMessage(err, '追加设备失败')),
  });

  const confirmDraftScopeMutation = useMutation({
    mutationFn: async (draft: CorrespondenceDto) => {
      const needsFormalLetter =
        invitation.roundNo >= 2 && !invitation.currentScopeCorrespondenceId;
      const existingDocs = draft.documentIds?.length ?? 0;
      let documentLinks: Array<{ documentId: string; purposes: DocumentPurpose[] }> | undefined;
      if (draftLetterFile) {
        const cachedLink = draftLetterCacheRef.current.get(draftLetterFile);
        if (cachedLink) {
          documentLinks = [cachedLink];
        } else {
          const up = await uploadFile(draftLetterFile);
          const hashBuf = await crypto.subtle.digest('SHA-256', await draftLetterFile.arrayBuffer());
          const contentSha256 = Array.from(new Uint8Array(hashBuf), (b) =>
            b.toString(16).padStart(2, '0'),
          ).join('');
          const dotIdx = draftLetterFile.name.lastIndexOf('.');
          const ext = dotIdx >= 0 ? draftLetterFile.name.slice(dotIdx + 1).toLowerCase() : '';
          const doc = await api.documents.registerDocument({
            projectId,
            supplierId: invitation.supplierId,
            fileName: draftLetterFile.name,
            fileExt: ext || undefined,
            fileSize: draftLetterFile.size,
            contentSha256,
            storageType: 'dataloom',
            bucketId: up.bucketId,
            storagePath: up.filePath,
            fileUrl: up.url,
            containsPrice: true,
            uploadRequestId: `confirm-r${invitation.roundNo}-${Date.now()}`,
          });
          const link: { documentId: string; purposes: DocumentPurpose[] } = {
            documentId: doc.id,
            purposes: ['rfq_outbound'],
          };
          draftLetterCacheRef.current.set(draftLetterFile, link);
          documentLinks = [link];
        }
      } else if (needsFormalLetter && existingDocs === 0) {
        throw new Error(`第 ${invitation.roundNo} 轮正式发出前必须先上传实发询价函附件`);
      }
      const todayStr = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(new Date());
      return api.sourcing.confirmScopeChange(projectId, invitation.id, {
        expectedLockVersion: invitation.lockVersion,
        draftCorrespondenceId: draft.id,
        occurredAt: sentOn && sentOn !== todayStr ? sentOn + 'T23:59:59+08:00' : undefined,
        channel: needsFormalLetter ? 'letter' : (draft.channel ?? undefined),
        documentLinks,
        idempotencyKey: `confirm-draft-${draft.id}`,
      });
    },
    retry: false,
    onSuccess: () => {
      setSentOn('');
      setDraftLetterFile(null);
      toast.success('已确认发出本轮询价范围');
      void queryClient.invalidateQueries({
        queryKey: ['invitation-workspace', projectId, invitation.id],
      });
      void queryClient.invalidateQueries({ queryKey: ['workbench-tree', projectId] });
      void queryClient.invalidateQueries({ queryKey: ['items', projectId] });
      void queryClient.invalidateQueries({ queryKey: ['overview', projectId] });
    },
    onError: (err: unknown) => toast.error(extractApiErrorMessage(err, '确认发出失败')),
  });

  const toggleEditorDoc = (docId: string, fileName: string): void => {
    setSelectedDocs((prev) => {
      const exists = prev.find((d) => d.documentId === docId);
      if (exists) return prev.filter((d) => d.documentId !== docId);
      const original=editBaseVersion?.documentLinks.find(d=>d.documentId===docId);
      return [...prev, { documentId: docId, purposes: original?.purposes??inferDocumentPurposesFromFileName(fileName) }];
    });
  };

  const toggleEditorDocPurpose = (docId: string, purpose: DocumentPurpose): void => {
    setSelectedDocs((prev) =>
      prev.map((d) => {
        if (d.documentId !== docId) return d;
        const has = d.purposes.includes(purpose);
        const next = has ? d.purposes.filter((p) => p !== purpose) : [...d.purposes, purpose];
        return { ...d, purposes: next.length > 0 ? next : [purpose] };
      }),
    );
  };

  const existingScopeIds: Set<string> = useMemo(
    () => new Set(scopeDemandItems.map((si) => si.projectItemId)),
    [scopeDemandItems],
  );

  const appendableItems: ProjectItemDto[] = useMemo(() => {
    const kw: string = scopeSearch.trim().toLowerCase();
    return projectItems
      .filter((pi) => pi.itemKind === 'demand' && pi.status === 'active' && !existingScopeIds.has(pi.id))
      .filter((pi) => {
        if (!kw) return true;
        return (
          matchesName(kw,pi.itemCode,pi.currentRevision?.name,pi.currentRevision?.modelSpec)
        );
      });
  }, [projectItems, existingScopeIds, scopeSearch]);

  const draftKey=proposalKey(viewingProposal?.id??null);
  const canResume=canViewPrice && !preview && (unsavedEditorCache.has(draftKey)||!!localStorage.getItem(draftKey));
  const readOnlyQuote = editMode === 'none';
  const selectableProposals = preview ? proposals.filter(p=>p.versions.length>0) : proposals;
  const showSelectors = selectableProposals.length > 1;
  const busy =
    saveDraftMutation.isPending ||
    clearServerDraftMutation.isPending ||
    publishMutation.isPending ||
    createProposalMutation.isPending;

  const isOriginsBackedVersion = Boolean(
    viewingVersion &&
      (Boolean(viewingVersion.documentOrigins?.length) ||
        Boolean(workspace?.agreement?.sheets?.[viewingVersion.id]?.origins)),
  );

  function quoteActions(inComparison: boolean) {
    if (preview) return null;
    return (
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button type="button" className="quote-more" title="更多操作" aria-label="更多操作" disabled={busy}>
            <MoreHorizontal size={18} />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-52">
          {canViewPrice && invitation.nextActionNote?.trim() && (
            <div className="max-h-40 overflow-auto whitespace-pre-wrap break-words border-b p-2 text-xs text-slate-700">
              {invitation.nextActionNote}
            </div>
          )}
          {writable && viewingVersion && !isViewingHistorical && viewingProposal?.status==='active' && (
            <>
              {viewingProposal.draftPayload?.publishMode==='new_supplier_version' &&
                <DropdownMenuItem onSelect={()=>enterEditor('new_supplier_version',viewingProposal,latestVersion,inComparison)}>
                  继续录入新版草稿
                </DropdownMenuItem>}
              {viewingProposal.hasDraft && (
                <DropdownMenuItem onSelect={() => setConfirmClearServerDraft(viewingProposal)}>
                  <Trash2 />清除暂存草稿
                </DropdownMenuItem>
              )}
              <DropdownMenuItem onSelect={()=>{setFullscreenOpen(false);setReceiptDialog('update');}}>
                <Plus />登记厂家新来件
              </DropdownMenuItem>
              {!workspace?.locked && !isOriginsBackedVersion && <DropdownMenuItem onSelect={() => enterEditor('internal_revision', viewingProposal, viewingVersion, inComparison)}>
                <Edit3 />更正本版笔误
              </DropdownMenuItem>}
            </>
          )}
          {!inComparison && (
            <>
              {!isLocked && readOnlyQuote && (
                <>
                  {!workspace?.locked && <DropdownMenuItem onSelect={() => {
                    setCreatingProposal(true);
                    setNewPropTitle('方案' + (proposals.length + 1));
                    scrollBody.current?.scrollTo(0, 0);
                  }}>
                    <Plus />新增备选方案
                  </DropdownMenuItem>}
                  <DropdownMenuSeparator />
                  {viewingVersion && !readIntegrityHold(viewingVersion) && (
                    <DropdownMenuItem onSelect={onMatch}>找同报厂家</DropdownMenuItem>
                  )}
                  {canWrite && canViewPrice && viewingVersion && !isViewingHistorical && !viewingVersion.isExpired && !readIntegrityHold(viewingVersion) &&
                    <DropdownMenuItem onSelect={onLock}>去比价定标</DropdownMenuItem>}
                </>
              )}
              {isLocked && readOnlyQuote && viewingVersion && !readIntegrityHold(viewingVersion) && onMatch && (
                <DropdownMenuItem onSelect={onMatch}>找同报厂家</DropdownMenuItem>
              )}
              {onOpenFollow && (
                <>
                  {!isLocked && readOnlyQuote && <DropdownMenuSeparator />}
                  <DropdownMenuItem onSelect={onOpenFollow}>询价跟进</DropdownMenuItem>
                </>
              )}
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
    );
  }

  // 渲染报价单核心主体（主界面与全屏浮窗 100% 复用同一套组件与状态！）
  const renderQuoteSheetBody = (inFullscreen: boolean): React.ReactNode => {
    if (editMode !== 'none') {
      return (
        <div className="space-y-4 pb-16">
          {/* v2 智能承接框架提示条 */}
          {carryForwardSourceVer ? (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-zinc-200 bg-zinc-50/70 px-3 py-2 text-xs text-zinc-900">
              <div className="flex items-center gap-1.5">
                <Sparkles className="h-3.5 w-3.5 text-zinc-600" />
                <span>
                  正在基于 <strong>{formatVersionTag(carryForwardSourceVer)}</strong> 录入新版。已带入商务条款与设备清单，请按本次原件核价并重新标注出处。
                </span>
              </div>
              <div className="flex items-center gap-1.5">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="h-7 bg-white text-xs"
                  onClick={() => {
                    populateFromVersion(carryForwardSourceVer, false);
                    toast.info('已清空旧价，保留设备清单与型号框架');
                  }}
                >
                  <RotateCcw className="mr-1 h-3 w-3" />
                  清空旧价只留框架
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="h-7 text-xs"
                  onClick={() => {
                    populateFromVersion(carryForwardSourceVer, true);
                    toast.info('已带入旧版价格，请按本次原件逐行核对');
                  }}
                >
                  保留旧价微调
                </Button>
              </div>
            </div>
          ) : null}

          {editMode==='new_supplier_version' && binding && <p className="text-xs">{basis?(voluntary?'厂家主动更新':'已关联本次来件')+' · '+bound?.summary:'来件已失效或已被使用，请核对后重新录入'}</p>}
          {editMode==='new_supplier_version' && !binding && <div className="flex flex-wrap items-center gap-2 text-xs">
            <label className="flex min-w-0 max-w-full flex-1 items-center gap-2">
              <span className="shrink-0 text-slate-600">对应我方要求</span>
              <select
                aria-label="报价对应要求"
                className="h-8 w-full min-w-0 max-w-96 flex-1 truncate rounded-md border border-slate-200 bg-white pl-2.5 pr-6 py-0 text-xs leading-[30px] text-slate-800"
                value={basis?.action.id??''}
                onChange={e=>setQuoteChoice(e.target.value)}
              >
                <option value="">请选择已发要求</option>
                {allowed.map(({action})=><option key={action.id} value={action.id}>{eventTitle(action)} · {action.summary}</option>)}
              </select>
            </label>
            {!basis && (scopeEvent ? <><span>请关联真实回复，厂家主动改报请点「收件」</span>{callForm}</> : <span>未关联已发询价，只能暂存草稿。</span>)}
          </div>}
          {editMode==='new_supplier_version' && editBaseVersion && <label className="block space-y-1 text-xs">本版变更说明（必填）
            <Input required value={recordChangeNote} onChange={e=>setRecordChangeNote(e.target.value)} placeholder="说明本版调整的价格、条款或技术资料"/>
          </label>}
          {editMode === 'internal_revision' ? (
            <div className="rounded-lg border border-slate-200 bg-slate-50 p-3 space-y-1.5">
              <div className="text-xs font-medium text-slate-800">
                更正 {editBaseVersion && formatVersionTag(editBaseVersion)} 录入笔误（对外版本号保持 {editBaseVersion && formatVersionTag(editBaseVersion)}）
              </div>
              <Input
                className="h-8 bg-white text-xs"
                placeholder="请简述更正原因（如：修正单价少录一个0 / 补挂技术协议PDF） *"
                value={recordChangeNote}
                onChange={(e: React.ChangeEvent<HTMLInputElement>) =>
                  setRecordChangeNote(e.target.value)
                }
              />
            </div>
          ) : null}

          {/* 核心商务头 5 格 + 展开更多条款 */}
          <div className="rounded-xl border border-zinc-200 bg-zinc-50/60 p-3 space-y-2.5">
            <div className="quote-entry-fields">
              <div className="space-y-1">
                <div className="flex flex-wrap items-center justify-between gap-x-1">
                  <Label className="text-xs text-zinc-600">封面总价（{currency}）</Label>
                  {currency === 'CNY' && formatYuanWanHint(coverYuanText) ? (
                    <span className="whitespace-nowrap text-xs font-medium text-zinc-600">
                      {formatYuanWanHint(coverYuanText)}
                    </span>
                  ) : null}
                </div>
                <Input
                  className={`h-8 bg-white font-mono text-xs font-semibold ${
                    isDecimalMoneyInputInvalid(coverYuanText)
                      ? 'border-m-danger-border bg-m-danger-bg text-m-danger'
                      : ''
                  }`}
                  placeholder="照抄报价单封面总价"
                  value={coverYuanText}
                  onChange={(e: React.ChangeEvent<HTMLInputElement>) =>
                    setCoverYuanText(e.target.value)
                  }
                />
              </div>

              <div className="space-y-1">
                <Label className="text-xs text-zinc-600">原报明细条数</Label>
                <Input aria-label="原报明细行数" inputMode="numeric" placeholder="按原件实际条数核对（不必等于系统展开行数）" value={originalCount} onChange={e=>setOriginalCount(e.target.value)}/>
              </div>
              {!coverYuanText.trim()&&<div className="space-y-1">
                <Label className="text-xs text-zinc-600">无封面总价时的原表合计</Label>
                <Input aria-label="原表复算合计" inputMode="decimal" placeholder="按原件复算" value={originalAmount} onChange={e=>setOriginalAmount(e.target.value)}/>
              </div>}
              <div className="space-y-1">
                <Label className="text-xs text-zinc-600">报价币种</Label>
                <SearchSelect aria-label="报价币种" className="h-8 bg-white text-xs" value={currency} onValueChange={(v: string) => { if (v !== currency) { setCurrency(v); setVersionMinorUnit(null); } }}>
                    {CURRENCY_OPTIONS.map((opt) => (
                      <option key={opt.code} value={opt.code}>
                        {opt.label}
                      </option>
                    ))}
                  </SearchSelect>
              </div>

              <div className="space-y-1">
                <Label className="text-xs text-zinc-600">含税口径</Label>
                <div className="flex gap-1">
                  <SearchSelect aria-label="含税口径" className="h-8 bg-white text-xs"
                    value={taxPreset}
                    onValueChange={(v: string) => {
                      const next = v as TaxPreset;
                      if (next === taxPreset) return;
                      setTaxPreset(next);
                      if (next === 'tax_included_13') setTaxRate('0.13');
                      else if (next === 'tax_excluded' || next === 'unknown') setTaxRate('');
                    }}
                  >
                      <option value="tax_included_13">含税 13%</option>
                      <option value="tax_included_other">含税（其他税率）</option>
                      <option value="tax_excluded">不含税</option>
                      <option value="unknown">暂未明确</option>
                    </SearchSelect>
                  {taxPreset === 'tax_included_other' || taxPreset === 'tax_excluded' ? (
                    <Input
                      className="h-8 w-16 bg-white font-mono text-xs"
                      placeholder={taxPreset === 'tax_excluded' ? '可选如0.13' : '0.09'}
                      value={taxRate}
                      onChange={(e: React.ChangeEvent<HTMLInputElement>) =>
                        setTaxRate(e.target.value)
                      }
                    />
                  ) : null}
                </div>
              </div>

              <div className="space-y-1">
                <Label className="text-xs text-zinc-600">报价日期</Label>
                <Input
                  className="h-8 bg-white text-xs"
                  placeholder="YYYY-MM-DD"
                  value={quoteDate}
                  onChange={(e: React.ChangeEvent<HTMLInputElement>) =>
                    setQuoteDate(e.target.value)
                  }
                />
              </div>

              <div className="space-y-1">
                <Label className="text-xs text-zinc-600">交货期 / 交付地点</Label>
                <Input
                  className="h-8 bg-white text-xs"
                  placeholder="如：45天内到项目现场"
                  value={deliveryTerms}
                  onChange={(e: React.ChangeEvent<HTMLInputElement>) =>
                    setDeliveryTerms(e.target.value)
                  }
                />
              </div>
            </div>

            <div className="flex items-center justify-between pt-0.5">
              <button
                type="button"
                onClick={() => setShowMoreTerms((v) => !v)}
                aria-expanded={showMoreTerms}
                className="inline-flex min-h-8 items-center gap-1 text-xs text-zinc-500 hover:text-zinc-900"
              >
                {showMoreTerms ? (
                  <ChevronUp className="h-3.5 w-3.5" />
                ) : (
                  <ChevronDown className="h-3.5 w-3.5" />
                )}
                <span>
                  {showMoreTerms
                    ? '收起运费/安装/付款/质保'
                    : '展开运费、安装、付款、质保'}
                </span>
              </button>

            </div>

            {showMoreTerms ? (
              <div className="grid grid-cols-1 gap-2.5 border-t border-zinc-200/70 pt-2.5 sm:grid-cols-2 lg:grid-cols-4">
                <div className="space-y-1">
                  <Label className="text-xs text-zinc-500">运费说明</Label>
                  <Input
                    className="h-8 bg-white text-xs"
                    placeholder="含运费到现场 / 不含运"
                    value={freight}
                    onChange={(e: React.ChangeEvent<HTMLInputElement>) => setFreight(e.target.value)}
                  />
                </div>
                <div className="space-y-1">
                  <Label className="text-xs text-zinc-500">安装调试</Label>
                  <Input
                    className="h-8 bg-white text-xs"
                    placeholder="含指导安装 / 不含安装"
                    value={installation}
                    onChange={(e: React.ChangeEvent<HTMLInputElement>) =>
                      setInstallation(e.target.value)
                    }
                  />
                </div>
                <div className="space-y-1">
                  <Label className="text-xs text-zinc-500">付款方式</Label>
                  <Input
                    className="h-8 bg-white text-xs"
                    placeholder="3-3-3-1 / 预付30%"
                    value={paymentTerms}
                    onChange={(e: React.ChangeEvent<HTMLInputElement>) =>
                      setPaymentTerms(e.target.value)
                    }
                  />
                </div>
                <div className="space-y-1">
                  <Label className="text-xs text-zinc-500">质保期</Label>
                  <Input
                    className="h-8 bg-white text-xs"
                    placeholder="12个月 / 投产1年"
                    value={warranty}
                    onChange={(e: React.ChangeEvent<HTMLInputElement>) =>
                      setWarranty(e.target.value)
                    }
                  />
                </div>
              </div>
            ) : null}
          </div>

          {/* 关联原件与本版已回应澄清（零弹窗，直接点选标签！） */}
          {inboundDocs.length > 0 ? (
            <div className="rounded-lg border border-zinc-200 bg-white px-3 py-2 space-y-1.5">
              <div className="flex items-center justify-between text-xs">
                <span className="font-medium text-zinc-700">
                  勾选本版依据的厂家原件（已选 {selectedDocs.length} 份 · 点标签切换用途）
                </span>
                <span className="text-xs text-zinc-500">
                  按原件性质选择，配置表不可代替技术协议
                </span>
              </div>
              <div className="flex flex-wrap gap-1.5">
                {inboundDocs.filter(doc=>!binding || eligibleDocs.has(doc.id)).map((doc) => {
                  const chosen = selectedDocs.find((d) => d.documentId === doc.id);
                  return (
                    <div
                      key={doc.id}
                      className={`inline-flex items-center gap-1.5 rounded-md border px-2 py-1 text-xs transition-colors ${
                        chosen
                          ? 'border-zinc-300 bg-zinc-50/70 text-zinc-950'
                          : 'border-zinc-200 bg-zinc-50 text-zinc-600'
                      }`}
                    >
                      <Checkbox
                        checked={Boolean(chosen)}
                        aria-label={'关联文件 ' + doc.fileName}
                        onCheckedChange={() => toggleEditorDoc(doc.id, doc.fileName)}
                      />
                      <button
                        type="button"
                        onClick={() => {
                          setPreviewDocId(doc.id);
                          setFullscreenOpen(true);
                        }}
                        className="max-w-[180px] break-all text-left hover:underline"
                        title={doc.fileName}
                      >
                        {doc.fileName}
                      </button>
                      {chosen ? (
                        <div className="quote-purpose flex shrink-0 items-center gap-0.5 border-l border-zinc-200 pl-1.5">
                          <button
                            type="button"
                            aria-pressed={chosen.purposes.includes('quote')}
                            onClick={() => toggleEditorDocPurpose(doc.id, 'quote')}
                            className={`rounded px-1 py-0.5 text-xs ${
                              chosen.purposes.includes('quote')
                                ? 'bg-zinc-900 text-white'
                                : 'bg-white text-zinc-500'
                            }`}
                          >
                            报价
                          </button>
                          <button
                            type="button"
                            aria-pressed={chosen.purposes.includes('tech_agreement')}
                            onClick={() => toggleEditorDocPurpose(doc.id, 'tech_agreement')}
                            className={`rounded px-1 py-0.5 text-xs ${
                              chosen.purposes.includes('tech_agreement')
                                ? 'bg-zinc-900 text-white'
                                : 'bg-white text-zinc-500'
                            }`}
                          >
                            协议
                          </button>
                        </div>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            </div>
          ) : null}

          {openClars.length > 0 ? (
            <details className="rounded-lg border px-3 py-2 space-y-1">
              <summary className="cursor-pointer text-xs font-medium">
                勾选厂家本次已答复的问题 · 已选 {openClars.filter(c=>answeredClarIds.includes(c.id)).length}/{openClars.length}，提交后待复核
              </summary>
              <div className="flex flex-wrap gap-2">
                {openClars.map((cl) => (
                  <label
                    key={cl.id}
                    className="flex cursor-pointer items-center gap-1.5 rounded bg-white px-2 py-1 text-xs text-zinc-700 border border-m-pending-border/70"
                  >
                    <Checkbox
                      checked={answeredClarIds.includes(cl.id)}
                      onCheckedChange={() =>
                        setAnsweredClarIds((prev) =>
                          prev.includes(cl.id)
                            ? prev.filter((x) => x !== cl.id)
                            : [...prev, cl.id],
                        )
                      }
                    />
                    <span className="min-w-0 whitespace-pre-wrap [overflow-wrap:anywhere]">{cl.title || cl.question}</span>
                  </label>
                ))}
              </div>
            </details>
          ) : null}

          {(() => {
            const retryableSourceScopeIds = collectRetryableSourceScopeIds(
              lines,
              readyScopesById,
              editorScopeStates,
            );
            if (!activeEditorScopeBlockedReason && retryableSourceScopeIds.length === 0) return null;
            return (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-m-pending-border bg-m-pending-bg px-3 py-2 text-xs text-m-pending">
              <span>
                {activeEditorScopeBlockedReason ??
                  '部分历史合报依赖的原发函冻结快照加载失败或返回为空，请点击重试加载以还原设备归属'}
              </span>
              {activeEditorScopeBlock.canRetry && activeEditorScope.targetScopeId ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="h-7 bg-white text-xs"
                  onClick={() => {
                    const retrySessionId = editorSessionIdRef.current;
                    const scopeId = activeEditorScope.targetScopeId;
                    if (!scopeId) return;
                    if (scopeId === scopeSnapshot?.correspondenceId) {
                      void queryClient.refetchQueries({
                        queryKey: ['invitation-workspace', projectId, invitation.id],
                      });
                      return;
                    }
                    void loadScopeDemandItemsById(scopeId, true).then((fetched) => {
                      if (editorSessionIdRef.current !== retrySessionId || !fetched || fetched.length === 0) return;
                      const nextScopesById = { ...readyScopesById, [scopeId]: fetched };
                      setLines((prev) =>
                        patchPendingGroupRowsAfterScopeLoad(prev, pendingRawGroupsRef.current, {
                          sourceScopeId: null,
                          targetScopeId: scopeId,
                          scopesById: nextScopesById,
                        }),
                      );
                    });
                  }}
                >
                  重试加载原发函范围
                </Button>
              ) : retryableSourceScopeIds.length > 0 ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="h-7 bg-white text-xs"
                  onClick={() => {
                    const retrySessionId = editorSessionIdRef.current;
                    for (const srcId of retryableSourceScopeIds) {
                      void loadScopeDemandItemsById(srcId, true).then((fetched) => {
                        if (editorSessionIdRef.current !== retrySessionId || !fetched || fetched.length === 0) return;
                        const nextScopesById = { ...readyScopesById, [srcId]: fetched };
                        setLines((prev) =>
                          patchPendingGroupRowsAfterScopeLoad(prev, pendingRawGroupsRef.current, {
                            sourceScopeId: null,
                            targetScopeId: activeEditorScope.targetScopeId,
                            scopesById: nextScopesById,
                          }),
                        );
                      });
                    }
                  }}
                >
                  重试加载原发函范围
                </Button>
              ) : null}
            </div>
      );
    })()}

          {/* 电子表格级批量录价器（含 Excel 粘贴 + Shift 批量条 + 6 道防呆） */}
          <QuoteLineEditorGrid
            lines={lines}
            onChangeLines={setLines}
            projectItems={projectItems}
            scopeDemandItems={activeEditorScope.items}
            scopeBlockedReason={activeEditorScopeBlockedReason}
            sources={binding?inboundDocs.filter(d=>eligibleDocs.has(d.id)):inboundDocs}
            coverYuanText={coverYuanText}
            currency={currency}
            minorUnit={activeMinorUnit}
          />

          {/* 底部提交栏（严格留出 pb-16 避免与妙搭悬浮标重叠！） */}
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-zinc-200 bg-white px-4 py-3 shadow-xs">
            <div className="flex items-center gap-2 text-xs text-zinc-500">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={saveDraftMutation.isPending || publishMutation.isPending}
                onClick={() => setConfirmDiscard(true)}
              >
                取消编辑
              </Button>
              {lastDraftSavedAt ? (
                <span className="text-m-positive">已暂存 {lastDraftSavedAt}</span>
              ) : null}
            </div>

            <div className="flex items-center gap-2">
              {editMode === 'new_supplier_version' ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={
                    saveDraftMutation.isPending ||
                    publishMutation.isPending ||
                    Boolean(activeEditorScopeBlockedReason)
                  }
                  onClick={() => saveDraftMutation.mutate()}
                >
                  <Save className="mr-1.5 h-3.5 w-3.5" />
                  {saveDraftMutation.isPending ? '暂存中...' : '暂存草稿'}
                </Button>
              ) : null}
              <Button
                type="button"
                size="sm"
                disabled={
                  publishMutation.isPending ||
                  saveDraftMutation.isPending ||
                  Boolean(activeEditorScopeBlockedReason) ||
                  (!!editBaseVersion && !recordChangeNote.trim()) ||
                  (editMode==='new_supplier_version' && !basis)
                }
                onClick={() => publishMutation.mutate()}
              >
                {publishMutation.isPending ? (
                  <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
                ) : (
                  <CheckCircle2 className="mr-1.5 h-3.5 w-3.5" />
                )}
                {editMode === 'internal_revision' ? '保存更正' : '确认发布本版报价'}
              </Button>
            </div>
          </div>
        </div>
      );
    }

    // 权限刷新后不渲染缓存中的带价旧单。正常脱敏响应仍保留设备和数量。
    if (!canViewPrice && viewingVersion && (
      viewingVersion.coverTotalMinor != null || viewingVersion.computedLinesTotalMinor != null ||
      viewingVersion.lines.some((line) => line.supplierLineTotalMinor != null || line.unitPriceDecimal != null)
    )) return <p className="text-xs text-slate-500">无看价权限</p>;
    if (preview && !viewingVersion) return <p className="p-6 text-sm">该版本的报价明细暂不可用。</p>;
    if (!viewingVersion && invitation.status === 'draft' && !invitation.currentScopeCorrespondenceId && !viewingProposal && !inboundDocs.length) {
      return (
        <p className="p-6 text-center text-sm text-zinc-600">
          {canWrite
            ? '询价尚未发出。线下发给厂家后，在上方登记发函日并确认已发。'
            : '该轮询价尚未正式发出。'}
        </p>
      );
    }
    if (!viewingVersion) {
      const noteText = invitation.nextActionNote?.trim() || '';
      const isIntercepted = /拦截/.test(noteText);
      return (
        <div className="rounded-xl border border-dashed border-zinc-300 bg-zinc-50/50 p-10 text-center space-y-3">
          <div className="mx-auto flex h-11 w-11 items-center justify-center rounded-full bg-white text-zinc-700 shadow-2xs">
            <FileText className="h-5 w-5" />
          </div>
          <div className="space-y-1">
            <div className="text-sm font-semibold text-zinc-900">
              {!canWrite || !canViewPrice
                ? inboundDocs.length > 0
                  ? `已收到 ${inboundDocs.length} 份厂家文件，暂未发布正式明细`
                  : '已发询，等待供应商回复'
                : viewingProposal?.hasDraft
                  ? '报价已暂存，尚未发布'
                  : viewingProposal
                    ? `方案「${viewingProposal.proposalCode} ${viewingProposal.title}」尚未录入报价明细`
                    : isIntercepted
                      ? '收到来件但已触发拦截，暂未录入报价'
                      : inboundDocs.length > 0
                        ? `已收到 ${inboundDocs.length} 份厂家原件，随时可以对照原件录入报价`
                        : '已发询，等待供应商回复报价单'}
            </div>
            <p className="mx-auto max-w-md text-xs text-zinc-500">
              {!canWrite || !canViewPrice
                ? inboundDocs.length > 0
                  ? '可在「文件」页签查看可见的技术协议或往来附件。'
                  : '厂家回函并由操作员整理发布后，可在此查看明细与技术参数。'
                : viewingProposal?.hasDraft
                  ? '可继续填写并对照原件核实。'
                  : isIntercepted
                    ? '请按下方说明确认处理口径；确认需录入后再上传原件并录入报价。'
                    : '在「文件」中登记厂家来件，回到报价单后点「开始录入报价」。只录实报设备，支持整块粘贴。'}
            </p>
          </div>
          {noteText ? (
            <div className="mx-auto max-w-xl rounded-lg border border-m-pending-border bg-m-pending-bg px-4 py-3 text-left text-xs leading-5 text-m-pending">
              <div className="mb-1 flex items-center gap-1.5 font-semibold text-m-pending">
                <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-m-pending" />
                <span>{isIntercepted ? '暂停录入 / 拦截说明' : '跟进备注'}</span>
              </div>
              <p className="whitespace-pre-wrap break-words text-m-pending">{noteText}</p>
            </div>
          ) : null}
          {!isLocked && <div className="flex flex-wrap justify-center gap-2">
            {viewingProposal?.hasDraft ? (
              <>
                <Button
                  size="sm"
                  onClick={() => enterEditor('new_supplier_version', viewingProposal, null, false)}
                >
                  <Edit3 className="mr-1.5 h-3.5 w-3.5" />
                  继续填写已暂存草稿
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={clearServerDraftMutation.isPending}
                  onClick={() => setConfirmClearServerDraft(viewingProposal)}
                >
                  <Trash2 className="mr-1.5 h-3.5 w-3.5" />
                  清除暂存草稿
                </Button>
              </>
            ) : (
              <Button
                size="sm"
                onClick={() => enterEditor('new_supplier_version', viewingProposal, null, false)}
              >
                <Edit3 className="mr-1.5 h-3.5 w-3.5" />
                开始录入报价
              </Button>
            )}
            {inboundDocs.length > 0 && !inFullscreen ? (
              <Button
                size="sm"
                variant="outline"
                onClick={() => enterEditor('new_supplier_version', viewingProposal, null, true)}
              >
                <Maximize2 className="mr-1.5 h-3.5 w-3.5" />
                全屏对照原件录入
              </Button>
            ) : null}
          </div>}
        </div>
      );
    }

    return (
      <div className="@container space-y-2">
        {inFullscreen && (
          <div className="flex items-center justify-between gap-2 text-xs text-zinc-600">
            <span>{viewingProposal?.title} · {formatVersionTag(viewingVersion)}</span>
            {!isLocked && quoteActions(true)}
          </div>
        )}
        {popup?.exclusion && <p className="text-xs text-m-pending">{popup.exclusion}</p>}
        <QuoteRead
          canViewPrice={canViewPrice}
          diff={diff}
          previousVersionForDiff={previousVersionForDiff}
          previousOriginsForDiff={previousOriginsForDiff}
          onChangeBaseVersion={setCompareBaseVersionId}
          scopeItems={relatedScope===scopeSnapshot?.correspondenceId ? scopeDemandItems : undefined}
          sources={inboundDocs}
          agreement={agreement}
          focusLineId={agreement.focus?.lineId||popup?.focusLineId||agreement.direct||undefined}
          key={viewingVersion.id}
          projectItems={projectItems}
          viewingVersion={viewingVersion}
          setFilePreview={setFilePreview}
        />
      </div>
    );
  };

  const request=context.outboundRequest;
  const pairVersion=viewingVersion;
  const relatedScope=context.scopeId;
  const files = exchangeFiles(context, inboundDocs, outboundDocs, correspondences);
  const contextDocs = files.groups.flatMap((group) => group.docs);
  const contextIds = new Set(contextDocs.map((d) => d.id));
  const compareScope = <ScopeComparison key={'scope-'+relatedScope} equipmentOnly
    canViewPrice={canViewPrice}
    projectItems={projectItems} projectId={projectId} current={scopeSnapshot}
    scopeId={relatedScope} loading={proposalsLoading}/>;
  const showLetter=(c:CorrespondenceDto)=><Letter key={c.id} record={c} docs={[...outboundDocs,...inboundDocs]} questions={clarifications} preview={setFilePreview}/>;
  React.useLayoutEffect(()=>{
    setFilePreview(null);
    setCallOpen(false);
    setNeedsAction(false);setReceiptChoice(selectedEventId??'');setAnswered([]);setAnswer('');
    if(selectedVersionId || selectedEventId) {
      setBinding(undefined);
      setEditMode('none');setSelectedProposalId(null);setCreatingProposal(false);setPreviewDocId(null);
    }
    setFullscreenOpen(false);
    setSubView(triggerAction?.type === 'reply' ? 'files' : initialSubView);
    if(triggerAction?.type!=='update')setReceiptDialog(undefined);
  },[selectedEventId,selectedVersionId,triggerAction,initialSubView]);
  React.useLayoutEffect(() => {
    if (!proposalsLoading && subView === 'ours' && !request) setSubView('quote');
  }, [proposalsLoading, subView, request]);
  const openedOriginal = useRef(false);
  useEffect(() => {
    if (!preview?.original || openedOriginal.current || !viewingVersion || viewingVersion.id!==selectedVersionId) return;
    if (preview.docsLoading) return;
    openedOriginal.current = true;
    setSubView('files');
    const docId = preview.docId ?? viewingVersion.documentLinks.find(d=>d.purposes.includes('quote'))?.documentId;
    if (docId && contextDocs.some(d=>d.id===docId)) setFilePreview(docId);
  }, [preview, viewingVersion, selectedVersionId, contextDocs]);
  const popupInitialFocus = useMemo(
    () =>
      popup && (popup.focusFieldId || popup.focusTaskId || popup.focusQuoteSection || popup.focusLineId || popup.focusListChange)
        ? {
            lineId: popup.focusLineId,
            fieldId: popup.focusFieldId,
            taskId: popup.focusTaskId,
            quoteSection: popup.focusQuoteSection,
            listChange: popup.focusListChange,
            stamp: popup.focusStamp ?? 1,
          }
        : undefined,
    [
      popup?.focusLineId,
      popup?.focusFieldId,
      popup?.focusTaskId,
      popup?.focusQuoteSection,
      popup?.focusListChange,
      popup?.focusStamp,
    ],
  );
  const agreement = useAgreement({
    diff,
    viewer,
    projectName,
    invitation,
    workspace,
    docs: projectDocs,
    version: viewingVersion,
    host: popup?.host,
    initialLineId: popup ? (popup.focusLineId ?? '') : undefined,
    initialFocus: popupInitialFocus,
    enabled: editMode === 'none',
    preview: !!preview,

    historical:
      isViewingHistorical ||
      (!!viewingProposal && viewingProposal.status !== 'active'),
    onSelectEvent: (eid) => {
      if (eid) {
        setSubView('quote');
        onSelectEvent?.(eid);
      } else {
        onSelectEvent?.(undefined);
      }
    },
    scope: (subView !== 'quote' && !fullscreenOpen) || !viewingVersion,
    target: reviewTarget,
    jump: onReviewJump,
    onOpenEpisode:writable ? onSelectEvent : undefined,
  });
  useEffect(() => {
    if (reviewTarget?.task.invitationId !== invitation.id) return;
    if (reviewTarget.task.context?.versionId === '') {
      const scopeId = relatedScope ?? invitation.currentScopeCorrespondenceId;
      if (request) setSubView('ours');
      else if (scopeId) onSelectEvent?.(scopeId);
    } else if (subView !== 'quote') {
      setSubView('quote');
    }
  }, [reviewTarget, invitation.id]);
  useEffect(() => {
    if (popup) return;
    onDeskOpenChange?.(Boolean(agreement.active && agreement.deskDockedOpen));
  }, [agreement.active, agreement.deskDockedOpen, onDeskOpenChange, popup]);
  useEffect(() => {
    if (popup) return;
    return () => {
      onDeskOpenChange?.(false);
    };
  }, [onDeskOpenChange, popup]);
  const openTaskCount = useMemo(
    () =>
      agreement.invitationTasks.filter(
        (t) => !['resolved', 'accepted_deviation'].includes(t.status),
      ).length,
    [agreement.invitationTasks],
  );
  const openedDesk = useRef<number | null>(null);
  useEffect(()=>{
    if (
      (triggerAction?.type !== 'clarify' && triggerAction?.type !== 'tasks') ||
      (triggerAction.type === 'clarify' && isLocked) ||
      preview ||
      openedDesk.current === triggerAction.nonce
    ) return;
    if (triggerAction.type === 'clarify' && !agreement.active) {
      openedDesk.current = triggerAction.nonce;
      setClarModalMode('send');
      setClarSupplementTarget(null);
      setClarPreselectIds(triggerAction.issueIds);
      setClarModalOpen(true);
      return;
    }
    if (!agreement.active) return;
    openedDesk.current = triggerAction.nonce;
    if (triggerAction.type === 'clarify' && triggerAction.issueIds?.length) {
      agreement.openRound('compose',triggerAction.issueIds);
      return;
    }
    if(triggerAction.issueIds?.length===1) {
      agreement.focusTask(triggerAction.issueIds[0],'inspect');
      return;
    }
    agreement.openRound('list',triggerAction.issueIds);
  },[triggerAction, agreement.active, isLocked, preview]);
  if(workspaceError) return <div className="flex items-center justify-between p-3">
    <button type="button" onClick={()=>void reloadWorkspace()}>读取本轮资料失败，点此重试</button>
    {popup && <PaneControls expanded change={popup.close} name="比价表" />}
  </div>;
  if (proposalsLoading) return <div className="flex h-full flex-col p-3">
    <div className="flex items-center justify-between"><span>正在读取询价记录…</span>{popup && <PaneControls expanded change={popup.close} name="比价表" />}</div>
    <Skeleton className="flex-1" />
  </div>;
  if (popup && editMode==='none' && selectedVersionId && selectedVersionId !== viewingVersion?.id) return (
    <div className="flex justify-between gap-3 p-4">
      <p>未找到对应的报价版本。请刷新比价表后重试。</p>
      <button type="button" onClick={popup.close}>关闭</button>
    </div>
  );
  const tabs = exchangeTabs(context, !!viewingProposal?.hasDraft || canResume || !readOnlyQuote);
  const scopeCount = relatedScope && relatedScope === scopeSnapshot?.correspondenceId
    ? scopeDemandItems.length
    : correspondences.find((record) => record.id === relatedScope)?.scopeItemCount ??
      (relatedScope && relatedScope === invitation.currentScopeCorrespondenceId ? invitation.currentScopeItemCount : undefined);
  const subTabs = (
    <div className="proposal-tabs flex items-center gap-5 text-xs">
      {tabs.ours && <QuoteTab active={subView === 'ours'} label={tabs.ours} count={scopeCount}
        onClick={() => setSubView('ours')} />}
      <QuoteTab active={subView === 'quote'} label={tabs.quote} onClick={() => setSubView('quote')} />
      <QuoteTab active={subView === 'files'} label="文件" count={docsLoading || docsError ? undefined : files.count} onClick={() => setSubView('files')} />
    </div>
  );
  const fixTarget =
    pairVersion?.triggerType!=='supplier_voluntary_revision' && pairVersion?.primaryCorrespondenceId &&
    (pairVersion.requestId ?? pairVersion.basedOnScopeCorrespondenceId)
      ? {
          primaryCorrId: pairVersion.primaryCorrespondenceId,
          reqId: (pairVersion.requestId ?? pairVersion.basedOnScopeCorrespondenceId) as string,
        }
      : null;
  const fixSupplements = fixTarget
    ? correspondences.filter(
        (c) => c.deliveryStatus !== 'cancelled' && c.supplementTo === fixTarget.primaryCorrId,
      )
    : [];
  const filing=<>
          {!preview && !isLocked && <details key={triggerAction?.nonce} open={subView==='quote'||triggerAction?.type==='reply'||barUploading||fixDocOpen||!!receiving && !receiving.receipt && !!receiptChoice} className="rounded-lg border border-slate-200 bg-white px-3.5 text-xs">
          <summary className="cursor-pointer py-3 font-medium text-slate-900">登记来件、补件或更正附件</summary>
          <div className="space-y-3 pb-3.5">
          {receiving && !receiving.receipt && receiving.action.eventType !== 'clarification_out' ? (
            <div className="rounded-md border border-slate-200/90 bg-slate-50/80 px-3 py-2 text-xs leading-5 text-slate-600">
              <span className="font-medium text-slate-800">录入说明：</span>
              系统按「先留存厂家原件，再录报价明细」流转——
              <span className="font-medium text-slate-900">① 先在下方上传厂家回函报价单 / 技术协议</span>
              （若仅微信或电话文字答复，点底部「登记厂家文字回复」）；
              <span className="font-medium text-slate-900">② 登记完成后，本区会自动出现「{latestVersion ? '手工带入上版录新版' : '手工录入首报'}」与「复制给 AI 审标」按钮</span>。
            </div>
          ) : null}
          <div className="flex flex-wrap items-center gap-2 text-xs">
            {needsAction && <span className="w-full text-m-pending">{scopeEvent ? '请在左栏选择实际回复，厂家主动改报请点「收件」。' : '请先关联已发询价。'}</span>}
            <label className="flex min-w-0 max-w-full flex-1 items-center gap-2">
              <span className="shrink-0 text-slate-600">对应我方要求</span>
              <select
                disabled={subView==='quote' && !!request}
                className="h-8 w-full min-w-0 max-w-full flex-1 truncate rounded-md border border-slate-200 bg-white pl-2.5 pr-6 py-0 text-xs leading-[30px] text-slate-800 disabled:bg-slate-50 disabled:text-slate-600"
                aria-label="收件对应要求"
                value={receiving?.action.id??''}
                onChange={e=>{setReceiptChoice(e.target.value);setAnswered([]);setAnswer('');}}
              >
                <option value="">选择已发要求或为原回复补件</option>
                {options.map(({action,receipt,used})=><option value={action.id} key={action.id} disabled={!!used.length&&!receipt}>
                  {receipt?'仅补件 · ':''}{eventTitle(action)} · {action.summary}</option>)}
              </select>
            </label>
            {subView==='files' && (scopeEvent ? callForm : '请先确认本轮询价已发')}
            {receiving && !receiving.receipt && !latestVersion && !viewingProposal?.hasDraft &&
              !receiving.used.length && receiving.action.id===scopeEvent?.id && editMode==='none' &&
              <Button variant="outline" size="sm" onClick={()=>{
                enterEditor('new_supplier_version',viewingProposal,null);
                if(!canResume)setQuoteChoice(receiving.action.id);
              }}>手工录入首报</Button>}
          </div>
        <div
          onDragOver={(e: React.DragEvent) => {
            e.preventDefault();
            setBarDragging(true);
          }}
          onDragLeave={() => setBarDragging(false)}
          onDrop={(e: React.DragEvent) => {
            e.preventDefault();
            setBarDragging(false);
            if (e.dataTransfer.files?.length) void handleQuickBarUpload(e.dataTransfer.files);
          }}
          className={`proposal-docs flex flex-wrap items-center gap-2 rounded-lg border border-dashed border-zinc-300 p-3 text-xs transition-colors ${
            barDragging ? 'bg-zinc-50' : 'bg-zinc-50/50'
          }`}
        >
          <span className="mr-auto text-zinc-600">
            {receiving
              ? receiving.receipt
                ? '当前要求已登记主来件，此处仅用于补充遗漏附件（重报请点左侧轮次条的「收件」）。'
                : '拖入或点击右侧按钮上传厂家报价单 / 技术协议原件，上传后即可进入手工录入或交给 AI 审标。'
              : '新回复前请先选择上方对应的我方要求。'}
          </span>
          <label className="flex items-center gap-1" title="补录原件时填写，留空按今天登记">
            收件日
            <input type="date" className="h-7 rounded border bg-white px-1" disabled={barUploading}
              value={receivedOn} onChange={(e) => setReceivedOn(e.target.value)} />
          </label>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="h-7 shrink-0 bg-white px-2.5 text-xs"
            disabled={barUploading||!receiving}
            onClick={() => quickFileInputRef.current?.click()}
          >
            {barUploading ? (
              <Loader2 className="mr-1 h-3 w-3 animate-spin" />
            ) : (
              <Upload className="mr-1 h-3 w-3" />
            )}
            {barUploading ? '上传中...' : receiving?.receipt?'补充原附件':'上传并登记来件'}
          </Button>
          <input
            ref={quickFileInputRef}
            type="file"
            multiple
            accept=".pdf,.xlsx,.xls,.doc,.docx,.png,.jpg,.jpeg,.webp"
            className="hidden"
            onChange={(e: React.ChangeEvent<HTMLInputElement>) => {
              if (e.target.files?.length) {
                void handleQuickBarUpload(e.target.files);
                e.target.value = '';
              }
            }}
          />
        </div>

          {receiving?.action.eventType === 'clarification_out' && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-zinc-200 bg-zinc-100 px-3 py-2 text-xs text-zinc-800">
              <span>所选要求属于澄清函，请在原澄清函下方灰区直接收件并办结待办。</span>
              <Button
                type="button"
                size="sm"
                className="h-7 bg-zinc-900 px-2.5 text-xs text-white"
                onClick={() => {
                  onSelectEvent?.(receiving.action.id);
                  setSubView('ours');
                }}
              >
                去原澄清函收件
              </Button>
            </div>
          )}

          {/* 非特定函文字回复：不预选澄清项 */}
          {receiving && !receiving.receipt && !receiving.used.length && receiving.action.eventType !== 'clarification_out' && <details className="rounded-md border border-slate-200 bg-slate-50/40 p-3 text-xs">
            <summary className="cursor-pointer font-medium text-slate-700">登记厂家文字回复（无附件，如微信 / 电话回复请点此展开输入）</summary>
            <Textarea className="my-2 bg-white" value={answer} placeholder="输入厂家微信、电话或邮件中的实际答复内容" onChange={e=>setAnswer(e.target.value)}/>
            <Button size="sm" type="button" disabled={answerMutation.isPending||!answer.trim()} onClick={()=>answerMutation.mutate(generateIdempotencyKey('answer'))}>确认已收到</Button>
          </details>}

          {/* 已有后续版本（如 V3 改 V2）时原地更正报价附件：留理由和旧件，不造 V4 */}
          {fixTarget && (
            <div className="space-y-2 rounded-lg border border-zinc-200 bg-zinc-50/70 p-2.5 text-xs">
              <div className="flex items-center justify-between gap-2">
                <span className="text-zinc-600">
                  当前查看 {pairVersion && formatVersionTag(pairVersion)} 原件
                  {fixSupplements.length > 0 ? ` · 已有 ${fixSupplements.length} 条更正留档` : ''}
                </span>
                <button
                  type="button"
                  className="text-zinc-700 hover:text-zinc-950 hover:underline"
                  onClick={() => {
                    setFixDocOpen((v) => !v);
                    setFixDocReason('');
                    setFixDocFiles([]);
                    fixDocIdemRef.current = generateIdempotencyKey('fix-doc');
                  }}
                >
                  {fixDocOpen ? '收起更正' : '更正附件（不造新版）'}
                </button>
              </div>
              {fixDocOpen && (
                <div className="space-y-2 border-t border-zinc-200 pt-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <Input
                      className="h-8 flex-1 bg-white text-xs"
                      placeholder="填写更正理由（旧件保留可查，不产生新版本）"
                      value={fixDocReason}
                      onChange={(e) => setFixDocReason(e.target.value)}
                    />
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="h-8 bg-white text-xs"
                      onClick={() => fixDocInputRef.current?.click()}
                    >
                      <Upload className="mr-1 h-3 w-3" />
                      选更正件
                    </Button>
                    <input
                      ref={fixDocInputRef}
                      type="file"
                      multiple
                      className="hidden"
                      onChange={(e) => {
                        if (e.target.files?.length) {
                          setFixDocFiles(Array.from(e.target.files));
                          e.target.value = '';
                        }
                      }}
                    />
                  </div>
                  {fixDocFiles.length > 0 && (
                    <div className="flex flex-wrap gap-1.5 text-zinc-700">
                      {fixDocFiles.map((f, i) => (
                        <span key={`${f.name}-${i}`} className="rounded border border-zinc-200 bg-white px-2 py-0.5">
                          {f.name}
                        </span>
                      ))}
                    </div>
                  )}
                  <div className="flex justify-end gap-1.5">
                    <Button type="button" size="sm" variant="ghost" className="h-7 text-xs" onClick={() => setFixDocOpen(false)}>
                      取消
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      className="h-7 bg-zinc-900 text-xs text-white"
                      disabled={!fixDocReason.trim() || fixDocFiles.length === 0 || fixDocMutation.isPending}
                      onClick={() => fixDocMutation.mutate(fixTarget)}
                    >
                      {fixDocMutation.isPending ? '上传中…' : '确认更正'}
                    </Button>
                  </div>
                </div>
              )}
              {fixSupplements.length > 0 && (
                <details className="text-zinc-600">
                  <summary className="cursor-pointer hover:text-zinc-900">查看历史更正理由与旧件（{fixSupplements.length}）</summary>
                  <div className="mt-1.5 space-y-1 pl-3">
                    {fixSupplements.map((s) => (
                      <div key={s.id} className="space-y-0.5 border-t border-zinc-200/70 pt-1 first:border-t-0 first:pt-0">
                        <div>{(s.occurredAt ?? s.createdAt).slice(0, 10)} · {s.summary}</div>
                      </div>
                    ))}
                  </div>
                </details>
              )}
            </div>
          )}
          </div></details>}
  </>;
  const activeProposalVersionIds = new Set(
    proposals
      .filter((p) => p.status === 'active' && Boolean(p.latestVersionId))
      .map((p) => p.latestVersionId as string),
  );
  const isHistoricalClarification = (() => {
    if (request?.eventType !== 'clarification_out' || context.issues.length === 0) return false;
    const taskCtxById = new Map((workspace?.agreement?.tasks ?? []).map((t) => [t.id, t.context]));
    return context.issues.every((iss) => {
      const ctxVerId = taskCtxById.get(iss.id)?.versionId?.trim() || '';
      if (ctxVerId) return !activeProposalVersionIds.has(ctxVerId);
      const raisedIds = (iss.refs ?? [])
        .filter((r) => r.refRole === 'raised_on_version' && Boolean(r.proposalVersionId))
        .map((r) => r.proposalVersionId as string);
      return raisedIds.length > 0 && raisedIds.every((vid) => !activeProposalVersionIds.has(vid));
    });
  })();
  const clarification=request?.eventType==='clarification_out' && (
                  <ClarificationReceiptBox key={request.id}
                    projectId={projectId}
                    projectName={projectName}
                    invitation={clarificationInvitation}
                    record={request}
                    correspondences={correspondences}
                    clarifications={clarifications}
                    proposals={proposals}
                    docs={[...outboundDocs, ...inboundDocs]}
                    locked={isLocked || isHistoricalClarification}
                    readOnly={Boolean(preview) || isHistoricalClarification}
                    onPreviewDoc={setFilePreview}
                    onOpenSupplement={(rec) => {
                      setClarModalMode('supplement');
                      setClarSupplementTarget(rec);
                      setClarPreselectIds(undefined);
                      setClarModalOpen(true);
                    }}
                    onReceived={onReceived}
                    onAfterUndoLetter={() => onSelectEvent?.(undefined)}
                  />
  );
  const root=context.primaryCorrespondence;
  const blocked=context.unavailable || context.processState==='cancelled';
  const canHandle=writable && !blocked && editMode==='none' && !viewingVersion;
  const showFiling = subView === 'files' && !blocked && context.episodeKind !== 'supplier_update' && (readOnlyQuote || !binding);
  const ambiguous=!!root && !viewingProposal && proposals.some(p=>p.versions.some(v=>v.primaryCorrespondenceId===root.id));
  const historical = isViewingHistorical || viewingProposal?.status !== 'active' || !latestVersion || historicalRound;
  const versionBadge = viewingVersion ? (
    <span className={`inline-flex shrink-0 items-center gap-1 rounded border px-1.5 py-0.5 text-xs font-semibold ${
      historical ? 'border-transparent bg-m-canvas text-m-graphite' : 'border-transparent bg-m-accent-bg text-m-accent'
    }`}>
      <span className={`size-1.5 rounded-full ${historical ? 'bg-m-hint' : 'bg-m-accent'}`} />
      {formatVersionTag(viewingVersion)} {historical ? '历史' : '当前有效'}
    </span>
  ) : !blocked && readOnlyQuote && (
    <span className="rounded bg-m-pending-bg px-1.5 py-0.5 text-xs font-medium text-m-pending">
      {ambiguous ? '待选方案' : context.episodeKind === 'supplier_update' ? '待录新版'
        : context.episodeKind === 'oral_only' ? '已回复' : viewingProposal?.hasDraft ? '报价草稿'
          : root ? latestVersion ? '待录新版' : '待录首报' : request ? '待回复' : '待发询'}
    </span>
  );
  return (

    <section ref={pane} className={'quote-shell' + (popup ? ' quote-window' : '') + (expanded ? ' expanded-pane' : '') + (isLocked ? ' bg-zinc-100 text-zinc-600' : '')}
      role={expanded ? 'dialog' : undefined} aria-modal={expanded || undefined}
      aria-label={invitation.supplierShortName || invitation.supplierName}>
      {workspace?.locked && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-200 bg-zinc-100 px-3 py-2 text-xs text-zinc-700">
          <span className="inline-flex items-center gap-1.5 font-medium text-zinc-800">
            <Lock className="h-3.5 w-3.5 text-zinc-500" />
            {isViewingHistorical ? '已选定 · 历史版本只读' : '已选定 · 原定标记录保留'}
          </span>
          {writable && workspace.locked && onLock && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-7 bg-white text-xs"
              onClick={onLock}
            >
              查看定标
            </Button>
          )}
        </div>
      )}
      <div className="quote-head">
        {headerLeading ? (
          <div className="no-print flex shrink-0 items-center gap-1.5 pr-1 border-r border-slate-200/90">
            {headerLeading}
          </div>
        ) : null}
        <h2 title={invitation.supplierName + ' · ' + invitation.roundTitle}>{invitation.supplierShortName || invitation.supplierName}</h2>
        <span className="shrink-0 rounded bg-slate-100 px-1.5 py-0.5 text-xs font-semibold text-slate-700">第 {invitation.roundNo} 轮</span>
        {viewingProposal && viewingVersion && readOnlyQuote && viewingProposal.versions.length > 1 ? (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button type="button" className="inline-flex" title="切换版本" disabled={busy}>
                {versionBadge}
              </button>
            </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="min-w-[200px] text-xs">
                  {viewingProposal.versions.map((v) => {
                    const active = v.id === viewingVersion?.id;
                    return (
                      <DropdownMenuItem
                        key={v.id}
                        onSelect={() => onSelectVersion(v.id)}
                      >
                        <span className="font-mono tabular-nums">
                          {formatVersionTag(v)}
                          {v.entryRevision > 1 ? ' · '+formatRevisionBadge(v.entryRevision) : ''}
                          {canViewPrice
                            ? ' · ' + formatMinorCompact(originalQuote(v).amount, v.minorUnit, v.currency)
                            : v.quoteDate
                              ? ' · ' + v.quoteDate
                              : ''}
                        </span>
                        {active ? (
                          <Check className="ml-auto h-3.5 w-3.5 shrink-0 text-[var(--m-accent)]" />
                        ) : null}
                      </DropdownMenuItem>
                    );
                  })}
                </DropdownMenuContent>
          </DropdownMenu>
        ) : versionBadge}
        {isLocked && !workspace?.locked && <span className="text-xs text-slate-500">只读</span>}
        {canViewPrice && readOnlyQuote && <RevisionHistory context={context} onVersion={onSelectVersion} />}
        <div className="ml-auto flex items-center gap-1.5">
          {!preview && agreement.active && expanded && !popup && editMode === 'none' && (
            <button
              type="button"
              className={`quote-compare-source quote-desk-trigger${agreement.deskOpen ? ' is-open' : ''}`}
              aria-pressed={agreement.deskOpen}
              aria-label={agreement.deskOpen ? '收起本轮待办栏' : '打开本轮待办与澄清'}
              title="打开或收起本轮待办侧栏（支持勾选合并澄清函）"
              onClick={() => (agreement.deskOpen ? agreement.closeDesk() : agreement.openRound())}
            >
              <span>待办</span>
              {openTaskCount > 0 && (
                <span className="quote-desk-badge tabular-nums">{openTaskCount}</span>
              )}
            </button>
          )}
          {(canViewPrice || inboundDocs.length > 0) && (viewingVersion || editMode!=='none') && (
            <button type="button" className="quote-compare-source" onClick={() => {
              setPreviewDocId(null);
              setFullscreenOpen(true);
            }}>
              对照原件
            </button>
          )}
          {!preview && readOnlyQuote && viewingVersion && !isViewingHistorical && viewingProposal && onStartComparison && (
            <button
              type="button"
              className="quote-compare-source quote-join disabled:opacity-50"
              disabled={canViewPrice && Boolean(readIntegrityHold(viewingVersion))}
              title={
                canViewPrice && readIntegrityHold(viewingVersion)
                  ? `整单待核，暂不可比：${readIntegrityHold(viewingVersion)}`
                  : canViewPrice
                    ? '仅带当前厂家进入比价表'
                    : '仅带当前厂家进入技术对比'
              }
              onClick={() =>
                onStartComparison(viewingProposal.id, viewingVersion.id, false)
              }
            >
              {canViewPrice ? '加入比价' : '加入对比'}
            </button>
          )}
          {!preview && !isLocked && !workspace?.locked && readOnlyQuote && canResume && !context.unavailable && <button type="button" className="quote-compare-source" onClick={()=>restoreEditor(draftKey,viewingProposal?.id??null)}>继续录入</button>}
          {!preview && ((!isLocked && readOnlyQuote) || (readOnlyQuote && viewingVersion && onMatch) || onOpenFollow) && quoteActions(false)}
          {popup?.onOpenFullPage && (
            <button
              type="button"
              className="quote-compare-source"
              title="关闭弹窗并在完整询价页打开该版本"
              onClick={popup.onOpenFullPage}
            >
              <ArrowUpRight size={14} />去询价页
            </button>
          )}
          <PaneControls expanded={!!popup || expanded} change={popup?.close ?? resizePane} name={popup ? "比价表" : "当前内容"} />
        </div>
      </div>
      {readOnlyQuote && !blocked && <ExchangeSummary context={context} canViewPrice={canViewPrice} />}
      <div className="quote-nav overflow-x-auto">
        {subTabs}
        {readOnlyQuote && showSelectors && (
          <div className="quote-selectors">
            {selectableProposals.length > 1 && (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <button
                    type="button"
                    aria-label="报价方案"
                    disabled={busy}
                    className="inline-flex h-7 max-w-[200px] items-center gap-1 rounded-md border border-slate-200 bg-white px-2 text-xs font-medium text-slate-700 transition-colors hover:border-slate-300 hover:bg-slate-50 disabled:opacity-50"
                  >
                    <span className="truncate">
                      {viewingProposal
                        ? `${viewingProposal.proposalCode} · ${viewingProposal.title}`
                        : '选择报价方案'}
                    </span>
                    <ChevronDown className="h-3.5 w-3.5 shrink-0 text-slate-400" />
                  </button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="max-w-xs text-xs">
                  {selectableProposals.map((prop) => {
                    const hasDraftTag =
                      !preview &&
                      (prop.hasDraft ||
                        unsavedEditorCache.has(proposalKey(prop.id)) ||
                        Boolean(localStorage.getItem(proposalKey(prop.id))));
                    const active = prop.id === viewingProposal?.id;
                    return (
                      <DropdownMenuItem
                        key={prop.id}
                        onSelect={() =>
                          selectProposal(prop.id, prop.latestVersionId ?? prop.versions[0]?.id ?? null)
                        }
                      >
                        <span className="truncate">
                          {prop.proposalCode} · {prop.title}
                          {hasDraftTag ? '（草稿）' : ''}
                        </span>
                        {active ? (
                          <Check className="ml-auto h-3.5 w-3.5 shrink-0 text-[var(--m-accent)]" />
                        ) : null}
                      </DropdownMenuItem>
                    );
                  })}
                </DropdownMenuContent>
              </DropdownMenu>
            )}
          </div>
        )}
      </div>
      <div className="quote-scroll" ref={scrollBody}>
        {creatingProposal && !isLocked && readOnlyQuote && (
                <div className="m-2 flex flex-wrap items-center gap-2 rounded-md border border-zinc-200 bg-zinc-50 p-2">
                  <Input
                    className="h-6 w-36 bg-white text-xs"
                    placeholder="如：S2 全静压轴承方案"
                    value={newPropTitle}
                    onChange={(e: React.ChangeEvent<HTMLInputElement>) =>
                      setNewPropTitle(e.target.value)
                    }
                  />
                  <Input
                    className="h-6 w-36 bg-white text-xs"
                    placeholder="简要差异说明（可选）"
                    value={newPropDesc}
                    onChange={(e: React.ChangeEvent<HTMLInputElement>) =>
                      setNewPropDesc(e.target.value)
                    }
                  />
                  <Button
                    type="button"
                    size="sm"
                    className="h-6 px-2 text-xs"
                    disabled={createProposalMutation.isPending || saveDraftMutation.isPending || publishMutation.isPending || !newPropTitle.trim()}
                    onClick={() => createProposalMutation.mutate()}
                  >
                    {createProposalMutation.isPending ? '创建中...' : '建方案并录价'}
                  </Button>
                  <button
                    type="button"
                    aria-label="取消新增方案"
                    onClick={() => setCreatingProposal(false)}
                    className="rounded p-0.5 text-zinc-500 hover:text-zinc-700"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
        )}
        <div hidden={subView !== 'files'} className="space-y-3 p-3">

          {showFiling && triggerAction?.type === 'reply' && filing}
          {docsLoading && <Skeleton className="h-20" />}
          {docsError && <p className="text-sm text-m-pending">文件列表加载失败，请刷新后重试。</p>}
          {subView==='files' && !docsLoading && !docsError &&
            <QuoteFiles key={viewingVersion?.id ?? root?.id ?? request?.id} groups={files.groups} onPreview={setFilePreview}/>}
          {showFiling && triggerAction?.type !== 'reply' && filing}
        </div>
        {/* 待发范围草稿提醒（如 R2 草稿未点正式发出） */}
        {!preview && !isLocked && pendingDraftCorrs.length > 0 ? (() => {
          const activeDraft = pendingDraftCorrs[0];
          const needsLetterAttachment =
            invitation.roundNo >= 2 &&
            !invitation.currentScopeCorrespondenceId &&
            (activeDraft.documentIds?.length ?? 0) === 0;
          return (
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-m-pending-border bg-m-pending-bg px-4 py-2 text-xs text-m-pending">
              <span className="inline-flex items-center gap-1.5">
                <AlertTriangle className="h-3.5 w-3.5 text-m-pending" />
                有 {pendingDraftCorrs.length} 条待发询价范围草稿尚未标记发出：{activeDraft.summary}
              </span>
              <div className="flex flex-wrap items-center gap-2">
                {needsLetterAttachment && (
                  <label className="inline-flex cursor-pointer items-center gap-1 rounded border border-m-pending-border bg-white px-2 py-1 text-xs text-m-pending hover:bg-m-pending-bg">
                    <Upload className="h-3 w-3" />
                    <span>{draftLetterFile ? draftLetterFile.name : '上传实发询价函（必填）'}</span>
                    <input
                      type="file"
                      className="hidden"
                      disabled={confirmDraftScopeMutation.isPending}
                      onChange={(e) => setDraftLetterFile(e.target.files?.[0] ?? null)}
                    />
                  </label>
                )}
                <label className="flex items-center gap-1" title="补录发函时填写，留空按今天登记">
                  发函日
                  <input type="date" className="h-7 rounded border bg-white px-1" disabled={confirmDraftScopeMutation.isPending}
                    value={sentOn} onChange={(e) => setSentOn(e.target.value)} />
                </label>
                <Button
                  type="button"
                  size="sm"
                  className="h-7 text-xs"
                  disabled={confirmDraftScopeMutation.isPending || (needsLetterAttachment && !draftLetterFile)}
                  onClick={() => confirmDraftScopeMutation.mutate(activeDraft)}
                >
                  确认已发给对方
                </Button>
              </div>
            </div>
          );
        })() : null}

        {/* 子视图内容区 */}
        <div hidden={subView === 'files'} className="px-4 py-3">
          {subView==='files'?null:subView==='quote'?(
            editMode!=='none'?renderQuoteSheetBody(false):
            blocked?<p className="p-3 text-sm">该来件已撤销或当前方案不可用，请重新选择。</p>:<>
              {!viewingVersion && root && canViewPrice && (
                <div className="mb-3 space-y-2">
                  {context.episodeKind === 'oral_only' ? (
                    <>
                      {showLetter(root)}
                      {latestVersion && (
                        <button type="button" className="text-xs text-m-accent hover:underline" onClick={() => onSelectVersion(latestVersion.id)}>
                          查看当前报价 {formatVersionTag(latestVersion)}
                        </button>
                      )}
                    </>
                  ) : (
                    root.detailNote && <p className="whitespace-pre-wrap break-words text-xs leading-5 text-slate-700">{root.detailNote}</p>
                  )}
                  {context.supplements.map((s) => <p key={s.id} className="break-words text-xs text-slate-600">{s.summary}</p>)}
                </div>
              )}
              {ambiguous && <div className="flex flex-wrap items-center gap-2 py-2 text-sm">本次来件对应多个方案，请选择
                {proposals.map(p=>{
                  const v=p.versions.filter(item=>item.primaryCorrespondenceId===root.id).sort((a,b)=>b.entryRevision-a.entryRevision)[0];
                  return v && <Button key={p.id} size="sm" variant="outline" onClick={()=>onSelectVersion(v.id)}>{p.proposalCode} · {formatVersionTag(v)}</Button>;
                })}
              </div>}
              {canHandle && !ambiguous && (root || request) && <ExchangeActions key={'actions:'+(root?.id??request?.id??'none')}
                projectId={projectId} invitation={clarificationInvitation} context={context}
                canUndo={!workspace?.locked} onSupplement={()=>setReceiptDialog('supplement')} onUndo={()=>refreshBatch()}
                onManual={p=>enterEditor('new_supplier_version',p,p?.versions.find(v=>v.id===p.latestVersionId)??null,false,
                  request?.eventType==='clarification_out',root)}>
                {!root && !clarification && !viewingProposal?.hasDraft && filing}
              </ExchangeActions>}
              {!viewingVersion && !root && clarification && (
                <button type="button" onClick={() => setSubView('ours')} className="text-xs text-m-accent hover:underline">
                  等待厂家回复，去我方澄清信息收件
                </button>
              )}
              {!viewingVersion && root && canViewPrice && !!context.receivedDocs.length && (
                <div className="mt-3">
                  {docsLoading ? <Skeleton className="h-20" /> : docsError
                    ? <p className="text-xs text-m-pending">文件列表加载失败，请刷新后重试。</p>
                    : <QuoteFiles searchable={false} groups={[{name: '本次来件', docs: contextDocs.filter((d) => context.receivedDocs.includes(d.id))}]} onPreview={setFilePreview} />}
                </div>
              )}
              {(viewingVersion || (!root && (!request || !!viewingProposal?.hasDraft))) && renderQuoteSheetBody(false)}
            </>
          ) : (
            <div className="space-y-4">
              {clarification || (request && showLetter(request))}
              <div className="flex flex-wrap items-center gap-2">
                <h3 className="mr-auto text-xs font-semibold text-slate-800">
                  本轮询价范围{scopeCount != null && `（共 ${scopeCount} 项已发清单）`}
                </h3>
                {writable && relatedScope && relatedScope === invitation.currentScopeCorrespondenceId && <>
                <Button
                  type="button"
                  size="sm"
                  variant={appendOpen ? 'secondary' : 'outline'}
                  className="h-7 text-xs"
                  onClick={() => {
                    setAppendOpen(v=>!v);
                  }}
                >
                  <Plus className="mr-1 h-3 w-3" />
                  {appendOpen ? '收起追加面板' : '向本厂追加设备'}
                </Button>
                </>}
              </div>

              {writable && appendOpen && relatedScope && relatedScope===invitation.currentScopeCorrespondenceId ? (
                <div className="rounded-xl border border-zinc-200 bg-zinc-50/50 p-3 space-y-2.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <div className="relative flex-1 min-w-[180px]">
                      <Search className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-zinc-500" />
                      <Input
                        className="h-8 bg-white pl-8 text-xs"
                        placeholder="搜索待追加的设备编号、名称或型号..."
                        value={scopeSearch}
                        onChange={(e: React.ChangeEvent<HTMLInputElement>) =>
                          setScopeSearch(e.target.value)
                        }
                      />
                    </div>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="h-8 bg-white text-xs"
                      onClick={() =>
                        setAppendItemIds((prev) =>
                          Array.from(new Set([...prev, ...appendableItems.map((i) => i.id)])),
                        )
                      }
                    >
                      累加全选当前 ({appendableItems.length})
                    </Button>
                    <Input
                      className="h-8 w-44 bg-white text-xs"
                      placeholder="追加说明（可选）"
                      value={scopeSummary}
                      onChange={(e: React.ChangeEvent<HTMLInputElement>) =>
                        setScopeSummary(e.target.value)
                      }
                    />
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="h-8 bg-white text-xs"
                      disabled={appendScopeMutation.isPending || appendItemIds.length === 0}
                      onClick={() => appendScopeMutation.mutate(false)}
                    >
                      {appendScopeMutation.isPending
                        ? '处理中...'
                        : `保存待发 (${appendItemIds.length})`}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      className="h-8 text-xs"
                      disabled={appendScopeMutation.isPending || appendItemIds.length === 0}
                      onClick={() => appendScopeMutation.mutate(true)}
                    >
                      {appendScopeMutation.isPending
                        ? '处理中...'
                        : `登记已发 (${appendItemIds.length})`}
                    </Button>
                  </div>
                  {appendItemIds.length > 0 && (
                    <p className="text-xs text-zinc-600">
                      本次追加 <strong className="text-zinc-900">{appendItemIds.length}</strong> 项设备，原询价范围 {scopeCount ?? 0} 项，变更后共 <strong className="text-zinc-900">{(scopeCount ?? 0) + appendItemIds.length}</strong> 项（原有设备已发参数与询价数量保持不变）
                    </p>
                  )}

                  <div className="max-h-44 space-y-1 overflow-y-auto rounded-lg border border-zinc-200/70 bg-white p-2">
                    {appendableItems.length === 0 ? (
                      <div className="py-4 text-center text-xs text-zinc-500">
                        没有可追加的其余项目设备
                      </div>
                    ) : (
                      appendableItems.map((pi) => (
                        <label
                          key={pi.id}
                          className="flex cursor-pointer items-center justify-between gap-2 rounded px-2 py-1 text-xs hover:bg-zinc-50"
                        >
                          <div className="flex min-w-0 items-center gap-2">
                            <Checkbox
                              checked={appendItemIds.includes(pi.id)}
                              onCheckedChange={() =>
                                setAppendItemIds((prev) =>
                                  prev.includes(pi.id)
                                    ? prev.filter((x) => x !== pi.id)
                                    : [...prev, pi.id],
                                )
                              }
                            />
                            <EquipmentChoice parent={pi.parentId && projectItems.find(p=>p.id===pi.parentId)?.itemCode} code={pi.itemCode} name={pi.currentRevision?.name} model={pi.currentRevision?.modelSpec} />
                          </div>
                          <span className="shrink-0 text-zinc-600">
                            {formatQtyWithUnit(
                              pi.currentRevision?.quantityRaw,
                              pi.currentRevision?.unit,
                            )}
                          </span>
                        </label>
                      ))
                    )}
                  </div>
                </div>
              ) : null}

              {compareScope}
            </div>
          )}
        </div>
      </div>

      {filePreview && (
        <Dialog open onOpenChange={open => { if (!open) setFilePreview(null); }}>
          <DialogContent showCloseButton={false} className="flex h-[96dvh] w-[97vw] max-w-[97vw] flex-col gap-2 p-3">
            <div className="flex items-center justify-between gap-2">
              <DialogTitle className="text-sm">{invitation.supplierShortName || invitation.supplierName} · 本轮文件</DialogTitle>
              <PaneControls expanded change={() => setFilePreview(null)} name="文件列表" />
            </div>
            <DualSourceViewer outboundDocs={outboundDocs} inboundDocs={inboundDocs} activeDocId={filePreview} reference={popup?.docId === filePreview ? popup.pageRef : undefined} className="min-h-0 flex-1" />
          </DialogContent>
        </Dialog>
      )}
      <Dialog open={confirmDiscard} onOpenChange={setConfirmDiscard}>
        <DialogContent className="max-w-md">
          <DialogTitle>放弃本次编辑？</DialogTitle>
          {(() => {
            const editingProp = editProposalId
              ? proposals.find((p) => p.id === editProposalId)
              : null;
            const hasServerDraft = Boolean(editingProp?.hasDraft);
            return (
              <>
                <p className="text-sm text-zinc-600">
                  {hasServerDraft
                    ? '可仅退出当前本机编辑，或一并清除云端已暂存的报价草稿；已发布的正式报价不受影响。'
                    : '将清除这份报价的本机录入内容，已保存的报价不受影响。'}
                </p>
                <div className="flex flex-wrap justify-end gap-2">
                  <Button variant="outline" onClick={() => setConfirmDiscard(false)}>继续编辑</Button>
                  {hasServerDraft && editingProp && (
                    <Button
                      variant="outline"
                      disabled={clearServerDraftMutation.isPending}
                      onClick={() => {
                        clearDraft(draftCacheKey);
                        setEditMode('none');
                        setBinding(undefined);
                        setEditBaselineLockVersion(null);
                        setCarryForwardSourceVer(null);
                        setConfirmDiscard(false);
                      }}
                    >
                      仅放弃本机
                    </Button>
                  )}
                  <Button
                    variant="destructive"
                    disabled={clearServerDraftMutation.isPending}
                    onClick={() => {
                      if (hasServerDraft && editingProp) {
                        clearServerDraftMutation.mutate(editingProp);
                      } else {
                        clearDraft(draftCacheKey);
                        setEditMode('none');
                        setBinding(undefined);
                        setEditBaselineLockVersion(null);
                        setCarryForwardSourceVer(null);
                        setConfirmDiscard(false);
                      }
                    }}
                  >
                    {hasServerDraft ? (clearServerDraftMutation.isPending ? '清除中...' : '清除草稿并退出') : '放弃修改'}
                  </Button>
                </div>
              </>
            );
          })()}
        </DialogContent>
      </Dialog>
      <Dialog open={Boolean(confirmClearServerDraft)} onOpenChange={(open) => { if (!open) setConfirmClearServerDraft(null); }}>
        <DialogContent className="max-w-md">
          <DialogTitle>清除已暂存的报价草稿？</DialogTitle>
          <p className="text-sm text-zinc-600">
            将清除方案「{confirmClearServerDraft?.proposalCode} {confirmClearServerDraft?.title}」未发布的暂存草稿（含本机缓存），已发布的正式报价与原件不受影响。清除后即可正常重新录价或换版。
          </p>
          <div className="flex justify-end gap-2">
            <Button variant="outline" disabled={clearServerDraftMutation.isPending} onClick={() => setConfirmClearServerDraft(null)}>取消</Button>
            <Button
              variant="destructive"
              disabled={clearServerDraftMutation.isPending}
              onClick={() => {
                if (confirmClearServerDraft) {
                  clearServerDraftMutation.mutate(confirmClearServerDraft);
                }
              }}
            >
              {clearServerDraftMutation.isPending ? '清除中...' : '确认清除草稿'}
            </Button>
          </div>
        </DialogContent>
      </Dialog>
      {/* 唯一全屏对照浮窗：左 PDF 原件 + 右完整报价单（彻底修好左右分栏防重叠！） */}
      <Dialog open={fullscreenOpen} onOpenChange={setFullscreenOpen}>
        <DialogContent showCloseButton={false} className="flex h-[96dvh] w-[97vw] max-w-[97vw] flex-col gap-0 overflow-hidden p-0">
          <DialogHeader className="flex shrink-0 flex-row items-center justify-between border-b border-zinc-200 bg-white px-5 py-3">
            <DialogTitle className="flex items-center gap-2 text-sm font-semibold">
              <span>
                {invitation.supplierShortName || invitation.supplierName} · 全屏对照原件与报价单
              </span>
              {viewingProposal ? (
                <Badge variant="secondary" className="text-xs font-normal">
                  {viewingProposal.proposalCode} {viewingProposal.title}
                </Badge>
              ) : null}
            </DialogTitle>
            <PaneControls expanded change={setFullscreenOpen} name="原件对照" />
          </DialogHeader>

          {fullscreenOpen ? (
            <div className="grid min-h-0 flex-1 grid-cols-1 grid-rows-2 overflow-hidden bg-zinc-50 md:grid-cols-12 md:grid-rows-1">
              {/* 左半：厂家来件 / 我方发件 PDF 预览 */}
              <div className="min-h-0 overflow-hidden border-b border-zinc-200 p-3 md:col-span-5 md:border-b-0 md:border-r">
                <DualSourceViewer
                  outboundDocs={outboundDocs}
                  inboundDocs={inboundDocs.filter(d=>binding?eligibleDocs.has(d.id):!viewingVersion || contextIds.has(d.id))}
                  activeDocId={previewDocId ?? viewingVersion?.lines.find(line => line.sourceDocumentId)?.sourceDocumentId ?? selectedDocs.find(doc => doc.purposes.includes('quote'))?.documentId}
                  onQuickUploadClick={preview || isLocked || binding || editMode==='none' ? undefined : () => {setFullscreenOpen(false);setSubView('files');}}
                  className="h-full min-h-0"
                />
              </div>

              {/* 右半：同一份报价单（只读或实时录价，零丢数据！） */}
              <div className="min-h-0 overflow-y-auto bg-white p-4 md:col-span-7">
                {renderQuoteSheetBody(true)}
              </div>
            </div>
          ) : null}
        </DialogContent>
      </Dialog>
      {!preview && !isLocked && (
        <ClarificationModal
          open={clarModalOpen}
          onOpenChange={setClarModalOpen}
          mode={clarModalMode}
          projectId={projectId}
          projectName={projectName}
          viewer={viewer}
          invitation={clarificationInvitation}
          clarifications={modalClarifications}
          reviewTasks={agreement.invitationTasks}
          preselectedIssueIds={clarPreselectIds}
          supplementTarget={clarSupplementTarget}
          viewingVersionId={viewingVersion?.id ?? null}
          onSuccess={(corrId) => {
            if (corrId) {
              setSubView('quote');
              onSelectEvent?.(corrId);
            }
          }}

        />
      )}
      {writable && receiptDialog && (receiptDialog==='update'||(root && canHandle)) &&
        <SupplierUpdateReceipt projectId={projectId} invitation={clarificationInvitation} proposals={proposals}
          docs={projectDocs} records={correspondences} parent={receiptDialog==='supplement'?root:undefined}
          onClose={()=>setReceiptDialog(undefined)} onSaved={refreshBatch}/>}
      {agreement.overlay}
    </section>
  );
};
