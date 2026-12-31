import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';
import {
  Copy,
  Download,
  FileText,
  GripHorizontal,
  Link2,
  MessageCircle,
  PanelRight,
  Paperclip,
  Phone,
  PictureInPicture2,
  Upload,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import { exportLetter } from '@client/src/api/letters';
import { extractApiErrorMessage, formatFileSize } from '@client/src/utils/format';
import type { DocumentDto } from '@shared/contracts/documents';
import type { ClarificationAction, LetterContent } from '@shared/contracts/letters';
import type { QuoteLineDto } from '@shared/contracts/responses';
import type { CorrespondenceDto, ListChangeImpactItemDto } from '@shared/contracts/sourcing';
import type {
  ReviewDeskApi,
  ReviewField,
  ReviewPin,
  ReviewTask,
} from '@shared/review';
import {
  clampFloatRect,
  useProjectTaskDesk,
  type DeskDisplayMode,
  type FloatRect,
} from './ProjectTaskDeskContext';
import { citationName, pinLabel } from './review-citations';
import {
  buildOutboundCopyText,
  buildOutboundLetterItems,
  canSelectForOutbound,
  canVerifyTask,
  getTaskEquipmentAnchors,
  getTaskLegacySource,
  getTaskPins,
  hasStructuredContext,
  isClosedTask,
  isInternalTask,
  mergeReviewPin,
  outboundBatch,
  shortItemCode,
  sortTasksForWorkbench,
  taskIssueText,
  taskKindMeta,
  taskScopeDisplay,
  taskStatusMeta,
  taskTitleText,
  VERIFY_DECISIONS,
  type ReplyDecision,
  type VerifyDecision,
} from './review-tasks';
import {
  buildListChangeRequoteQuestion,
} from './QuoteListChanges';
import { groupListChanges, scopeOptions } from './list-change-actions';
import './review-citation.css';
import './review-desk.css';

function ListChangeActions({
  items, groups, disabled, busy, locate, jump, accept, merge, revoke, focusId,
}: {
  items: ListChangeImpactItemDto[];
  groups: ReturnType<typeof groupListChanges>;
  disabled: boolean;
  busy: boolean;
  locate: ReviewDeskProps['onLocateItemCode'];
  jump: (task: ReviewTask) => void;
  accept: ReviewDeskProps['onAcceptListChange'];
  merge: (items: ListChangeImpactItemDto[]) => Promise<void>;
  revoke: ReviewDeskProps['onRevokeListChange'];
  focusId?: string;
}) {
  const { covered, pending, requoteSent, accepted, suggested } = groups;
  const focusPending = Boolean(focusId && pending.some((it) => it.projectItemId === focusId));
  const [picked, setPicked] = useState(() =>
    focusId && focusPending && !suggested.includes(focusId)
      ? [...suggested, focusId]
      : suggested,
  );
  const [confirm, setConfirm] = useState(false);
  useEffect(() => {
    if (!focusId || !focusPending) return;
    setPicked((prev) => (prev.includes(focusId) ? prev : [...prev, focusId]));
    setConfirm(false);
  }, [focusId, focusPending]);
  const selected = pending.filter((it) => picked.includes(it.projectItemId));
  const label = (it: ListChangeImpactItemDto) => it.changeType === 'deactivated'
    ? '停用' : it.currentRevisionNo ? `R${it.currentRevisionNo}` : '新版';
  const awarded = (it: ListChangeImpactItemDto) => it.awardedToThisSupplier &&
    <span className="rounded bg-slate-100 px-1.5 py-0.5 text-xs text-slate-600">已选定</span>;
  const rowClass = (id: string) => 'flex flex-wrap items-center gap-1.5 rounded-md px-1.5 py-1 ' +
    (id === focusId ? 'bg-m-accent-bg' : '');
  if (!covered.size && !pending.length && !requoteSent.length && !accepted.length) return null;
  return (
    <section aria-label="清单变更" className="mb-3 space-y-1 border-b border-slate-200 pb-3 text-[13px] tabular-nums">
      <div className="flex items-center justify-between gap-2">
        <h3 className="font-semibold text-slate-800">
          {pending.length > 0 || covered.size > 0
            ? '清单有改'
            : requoteSent.length > 0
              ? '清单变更 · 已让重报'
              : '清单变更已认可'}
        </h3>
        {!disabled && accept && pending.length > 1 && !confirm && (
          <button
            type="button"
            className="rd-link-action text-xs"
            disabled={busy}
            onClick={() =>
              setPicked(
                selected.length === pending.length ? [] : pending.map((it) => it.projectItemId),
              )
            }
          >
            {selected.length === pending.length ? '取消全选' : '全选'}
          </button>
        )}
      </div>
      {items.map((it) => {
        const task = covered.get(it.projectItemId);
        return task && <div key={it.projectItemId} data-change-row={it.projectItemId} className={rowClass(it.projectItemId)}>
          <span>{it.itemCode} · {label(it)}</span>{awarded(it)}
          <button type="button" className="rd-link-action" onClick={() => jump(task)}>已在下方待办跟进</button>
        </div>;
      })}
      {pending.map((it) => (
        <div key={it.projectItemId} data-change-row={it.projectItemId} className={rowClass(it.projectItemId)}>
          <label className="flex min-h-8 min-w-0 flex-1 cursor-pointer items-center gap-2">
            {!disabled && <input type="checkbox" className="size-4 shrink-0" disabled={busy || confirm}
              checked={picked.includes(it.projectItemId)}
              onChange={(e) => setPicked(e.target.checked ? [...picked, it.projectItemId] : picked.filter((id) => id !== it.projectItemId))} />}
            <span className="min-w-0 break-words">{it.itemCode} · {it.name} · {label(it)}</span>
          </label>
          {awarded(it)}
          {locate && <button type="button" className="rd-link-action" onClick={() => locate(it.itemCode)}>看对照</button>}
        </div>
      ))}
      {!disabled && accept && pending.length > 0 && (confirm ?
        <div className="space-y-2 rounded-md bg-slate-50 p-2">
          <p>确认以下设备仍适用原报价？</p>
          <p className="break-words text-xs text-slate-600">{selected.map((it) => it.itemCode + ' · ' + label(it)).join('、')}</p>
          <div className="flex gap-2">
            <button type="button" className="rd-btn-primary" disabled={busy || !selected.length}
              onClick={async () => { await accept(selected); setConfirm(false); }}>确认认可</button>
            <button type="button" className="rd-btn-subtle" disabled={busy} onClick={() => setConfirm(false)}>取消</button>
          </div>
        </div> :
        <div className="space-y-1 px-1.5 pb-1">
          <div className="flex flex-wrap gap-2">
            <button type="button" className="rd-btn-primary" disabled={busy || !selected.length}
              onClick={() => setConfirm(true)}>认可原报价</button>
            <button type="button" className="rd-btn-subtle" disabled={busy || !selected.length}
              onClick={() => void merge(selected)}>并入澄清</button>
          </div>
          <p className="text-xs text-slate-500">
            {selected.length > 0 ? '不影响下方已有待办' : '请先勾选上方设备（不影响下方已有待办）'}
          </p>
        </div>)}
      {requoteSent.map((it) => (
        <div key={it.projectItemId} data-change-row={it.projectItemId} className={rowClass(it.projectItemId)}>
          <span className="min-w-0 flex-1 break-words text-slate-700">
            {it.itemCode} · {it.name} · {label(it)}
          </span>
          <span className="rounded border border-slate-300 bg-slate-100 px-1.5 py-0.5 text-xs text-slate-700">
            已让重报
          </span>
          {awarded(it)}
          {locate && <button type="button" className="rd-link-action" onClick={() => locate(it.itemCode)}>看对照</button>}
        </div>
      ))}
      {accepted.map((it) => (
        <div key={it.projectItemId} className="flex flex-wrap items-center gap-2 px-1.5 text-xs text-slate-500">
          <span title={[it.acceptedBy, it.acceptedAt && new Date(it.acceptedAt).toLocaleString()].filter(Boolean).join(' · ')}>
            ✓ 已认可原报价（{it.itemCode} · {label(it)}）
          </span>
          {revoke && !disabled && <button type="button" className="rd-link-action" disabled={busy} onClick={() => void revoke(it)}>撤销</button>}
        </div>
      ))}
    </section>
  );
}

type DeskStage = 'open' | 'sent' | 'done';
type DeskMode = 'list' | 'compose' | 'reply' | 'verify' | 'end';
type ClarifyChannel = 'phone' | 'wechat' | 'letter';
type QuickAddKind = 'supplier' | 'design_institute' | 'internal_decision';
type ActionPayload = Omit<
  ClarificationAction,
  'invitationId' | 'expectedLockVersion' | 'idempotencyKey'
>;

export interface QuoteLineOption {
  id: string;
  lineNo: number;
  code: string;
  shortCode: string;
  name: string;
  spec: string;
}

export type ReviewDeskProps = ReviewDeskApi & {
  host?: HTMLElement | null;
  intent?: {
    id: string;
    action: 'compose' | 'verify' | 'reply' | 'inspect' | 'list' | 'changes';
    ids?: string[];
    channel?: ClarifyChannel;
    stamp: number;
  } | null;
  supplierName?: string;
  roundNo?: number;
  projectId?: string;
  projectName?: string;
  defaultAllView?: boolean;
  activeLineId?: string;
  quoteLines?: QuoteLineOption[];
  rawQuoteLines?: ReadonlyArray<
    Pick<QuoteLineDto, 'id' | 'supplierItemName' | 'supplierSpecText' | 'itemLinks'>
  >;
  projectItems?: Array<{ id: string; code: string; name: string }>;
  projectInvitations?: Array<{ invitationId: string; label: string }>;
  activeListVersionNo?: number;
  listChangeImpacts?: ListChangeImpactItemDto[];
  invitationLock?: number;
  historyLocked?: boolean;
  sentItemIds?: string[];
  onAcceptListChange?: (items: ListChangeImpactItemDto[]) => Promise<void>;
  onRevokeListChange?: (item: ListChangeImpactItemDto) => Promise<void>;
  onLocateItemCode?: (itemCode: string) => void;
  onOpenEpisode?: (requestId:string) => void;
  onCreateInternal?: (
    scopeKind: 'design_institute' | 'internal_decision',
    question: string,
    pins?: ReviewPin[],
    lineIds?: string[],
    wholeOffer?: boolean,
  ) => Promise<void>;
  onCreateStandalone?: (input: {
    scopeKind: 'design_institute' | 'internal_decision';
    question: string;
    invitationId?: string | null;
    itemIds?: string[];
  }) => Promise<void>;
};

interface ScopeDraftState {
  phase: DeskStage;
  mode: DeskMode;
  draft: string;
  lastSeedText: string;
  lastSeedStamp: number | null;
  pins: ReviewPin[];
  boundField: ReviewField | null;
  suggestionId?: string;
  selectedLineIds: string[];
  lineSelectionManual?: boolean;
  select: string[];
  selectCustomized?: boolean;
  notes: Record<string, string>;
  composeChannel: ClarifyChannel | '';
  focusId: string | null;
  answer: string[];
  replyChannel: ClarifyChannel;
  replySummary: string;
  verifyIds: string[];
  verifyDecision: VerifyDecision | '';
  verifySummary: string;
  endReason: string;
}

interface FieldMetaEntry {
  label: string;
  value: string;
}

interface ClarifyGroup {
  corr: CorrespondenceDto;
  num: number;
  tasks: ReviewTask[];
}

interface ScopeFileBag {
  compose: File[];
  reply: File[];
}

const STORAGE_PREFIX = 'review-desk:v2:';
const FIELD_META_PREFIX = 'review-desk:fields:v1:';
const ACCEPTED_FILES =
  'application/pdf,image/*,.pdf,.png,.jpg,.jpeg,.webp,.heic,.gif,.doc,.docx,.xls,.xlsx';
const STAGES: Array<{ key: DeskStage; label: string; emptyText: string }> = [
  { key: 'open', label: '待处理', emptyText: '暂无待我处理的事项' },
  { key: 'sent', label: '等回', emptyText: '暂无等待厂家回复的事项' },
  { key: 'done', label: '已完', emptyText: '暂无已完事项' },
];
const CHANNEL_META: Array<{
  value: ClarifyChannel;
  label: string;
  shortLabel: string;
  hint: string;
  icon: typeof Phone;
}> = [
  {
    value: 'phone',
    label: '电话沟通',
    shortLabel: '电话',
    hint: '附件选填',
    icon: Phone,
  },
  {
    value: 'wechat',
    label: '微信沟通',
    shortLabel: '微信',
    hint: '附件选填',
    icon: MessageCircle,
  },
  {
    value: 'letter',
    label: '正式澄清函',
    shortLabel: '澄清函',
    hint: '附件必填',
    icon: FileText,
  },
];

const FILE_DRAFTS = new Map<string, ScopeFileBag>();

const defaultDraftState = (): ScopeDraftState => ({
  phase: 'open',
  mode: 'list',
  draft: '',
  lastSeedText: '',
  lastSeedStamp: null,
  pins: [],
  boundField: null,
  selectedLineIds: [],
  lineSelectionManual: false,
  select: [],
  notes: {},
  composeChannel: '',
  focusId: null,
  answer: [],
  replyChannel: 'wechat',
  replySummary: '',
  verifyIds: [],
  verifyDecision: '',
  verifySummary: '',
  endReason: '',
});

const isValidStage = (v: unknown): v is DeskStage =>
  v === 'open' || v === 'sent' || v === 'done';

const isValidMode = (v: unknown): v is DeskMode =>
  v === 'list' ||
  v === 'compose' ||
  v === 'reply' ||
  v === 'verify' ||
  v === 'end';

const isValidChannel = (v: unknown): v is ClarifyChannel =>
  v === 'phone' || v === 'wechat' || v === 'letter';

const isValidVerifyDecision = (v: unknown): v is VerifyDecision =>
  v === 'satisfied' || v === 'revise' || v === 'accepted' || v === 'mistake';

const readScopeState = (scopeKey: string): ScopeDraftState => {
  const fallback = defaultDraftState();
  if (typeof window === 'undefined') return fallback;
  try {
    const raw = window.sessionStorage.getItem(`${STORAGE_PREFIX}${scopeKey}`);
    if (!raw) return fallback;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return fallback;
    const obj = parsed as Partial<ScopeDraftState>;
    return {
      phase: isValidStage(obj.phase) ? obj.phase : 'open',
      mode: isValidMode(obj.mode) ? obj.mode : 'list',
      draft: typeof obj.draft === 'string' ? obj.draft : '',
      lastSeedText:
        typeof obj.lastSeedText === 'string' ? obj.lastSeedText : '',
      lastSeedStamp:
        typeof obj.lastSeedStamp === 'number' &&
        Number.isFinite(obj.lastSeedStamp)
          ? obj.lastSeedStamp
          : null,
      pins: Array.isArray(obj.pins) ? obj.pins : [],
      suggestionId:
        typeof obj.suggestionId === 'string' ? obj.suggestionId : undefined,
      boundField:
        obj.boundField && typeof obj.boundField === 'object'
          ? obj.boundField
          : null,
      selectedLineIds: Array.isArray(obj.selectedLineIds)
        ? obj.selectedLineIds.filter(
            (x: unknown): x is string => typeof x === 'string',
          )
        : [],
      lineSelectionManual: obj.lineSelectionManual === true,
      selectCustomized: obj.selectCustomized === true,
      select: Array.isArray(obj.select)
        ? obj.select.filter((x: unknown): x is string => typeof x === 'string')
        : [],
      notes:
        obj.notes && typeof obj.notes === 'object'
          ? (obj.notes as Record<string, string>)
          : {},
      composeChannel: isValidChannel(obj.composeChannel)
        ? obj.composeChannel
        : '',
      focusId: typeof obj.focusId === 'string' ? obj.focusId : null,
      answer: Array.isArray(obj.answer)
        ? obj.answer.filter((x: unknown): x is string => typeof x === 'string')
        : [],
      replyChannel: isValidChannel(obj.replyChannel)
        ? obj.replyChannel
        : 'wechat',
      replySummary:
        typeof obj.replySummary === 'string' ? obj.replySummary : '',
      verifyIds: Array.isArray(obj.verifyIds)
        ? obj.verifyIds.filter(
            (x: unknown): x is string => typeof x === 'string',
          )
        : [],
      verifyDecision: isValidVerifyDecision(obj.verifyDecision)
        ? obj.verifyDecision
        : '',
      verifySummary:
        typeof obj.verifySummary === 'string' ? obj.verifySummary : '',
      endReason: typeof obj.endReason === 'string' ? obj.endReason : '',
    };
  } catch {
    return fallback;
  }
};

const writeScopeState = (scopeKey: string, state: ScopeDraftState): void => {
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage.setItem(
      `${STORAGE_PREFIX}${scopeKey}`,
      JSON.stringify(state),
    );
  } catch {
    // Ignore storage quota or private mode restrictions.
  }
};

const readFieldMeta = (scopeKey: string): Record<string, FieldMetaEntry> => {
  if (typeof window === 'undefined') return {};
  try {
    const raw = window.sessionStorage.getItem(
      `${FIELD_META_PREFIX}${scopeKey}`,
    );
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return {};
    return parsed as Record<string, FieldMetaEntry>;
  } catch {
    return {};
  }
};

const writeFieldMeta = (
  scopeKey: string,
  meta: Record<string, FieldMetaEntry>,
): void => {
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage.setItem(
      `${FIELD_META_PREFIX}${scopeKey}`,
      JSON.stringify(meta),
    );
  } catch {
    // Ignore storage errors.
  }
};

const getFileBag = (scopeKey: string): ScopeFileBag => {
  const existing = FILE_DRAFTS.get(scopeKey);
  if (existing) return existing;
  return { compose: [], reply: [] };
};

const saveFileBag = (scopeKey: string, bag: ScopeFileBag): void => {
  if (bag.compose.length === 0 && bag.reply.length === 0) {
    FILE_DRAFTS.delete(scopeKey);
    return;
  }
  FILE_DRAFTS.set(scopeKey, bag);
};

const taskStage = (task: ReviewTask): DeskStage => {
  if (isClosedTask(task)) return 'done';
  if (isInternalTask(task)) return 'open';
  if (task.status === 'sent') return 'sent';
  return 'open';
};

const countActiveTasks = (list: readonly ReviewTask[]): number =>
  list.filter((t: ReviewTask) => !isClosedTask(t)).length;

const channelLabel = (channel: string | null | undefined): string => {
  if (channel === 'phone') return '电话';
  if (channel === 'wechat') return '微信';
  if (channel === 'letter') return '正式澄清函';
  return channel?.trim() || '沟通';
};

const mergePin = mergeReviewPin;

const formatPinLabel = (
  pin: ReviewPin,
  docs: ReadonlyMap<string, DocumentDto>,
  revision = false,
): string =>
  pinLabel(pin, docs.get(pin.documentId), { revision, clause: true });

const getOutboundCorrId = (task: ReviewTask): string | null => {
  const matches = task.refs.filter(
    (r) => r.refRole === 'outbound_correspondence' && r.correspondenceId,
  );
  if (matches.length === 0) return null;
  return matches[matches.length - 1].correspondenceId;
};

const getInboundCorrId = (task: ReviewTask): string | null => {
  const matches = task.refs.filter(
    (r) => r.refRole === 'inbound_correspondence' && r.correspondenceId,
  );
  if (matches.length === 0) return null;
  return matches[matches.length - 1].correspondenceId;
};

const corrTimestamp = (c: CorrespondenceDto): number => {
  const parsed = Date.parse(c.occurredAt ?? c.createdAt);
  return Number.isFinite(parsed) ? parsed : 0;
};

const sourceGroupKey = (task: ReviewTask): string =>
  [
    task.invitationId ?? 'standalone',
    task.supplierId || 'project',
    task.roundNo || 0,
  ].join('::');

const sourceGroupTitle = (task: ReviewTask): string => {
  if (!task.invitationId) return '项目独立待办';
  const round = task.roundNo > 0 ? ` · 第 ${task.roundNo} 轮` : '';
  return `${task.supplierName}${round}`;
};

const hasBlockingModalOpen = (deskNode: HTMLElement | null): boolean => {
  if (typeof document === 'undefined') return false;
  const dialogs = document.querySelectorAll(
    '[role="dialog"], [aria-modal="true"]',
  );
  for (let i = 0; i < dialogs.length; i += 1) {
    const el = dialogs[i];
    if (deskNode && (deskNode.contains(el) || el.contains(deskNode))) continue;
    // In-place expanded panes sit below ReviewDesk (z-index 40 < 45) and must not block ReviewDesk Escape.
    if (el.hasAttribute('data-expanded-pane')) continue;
    return true;
  }
  return false;
};

async function copyTextToClipboard(text: string): Promise<boolean> {
  if (!text.trim()) return false;
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall back below
  }
  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(area);
    return ok;
  } catch {
    return false;
  }
}

export function ReviewDesk(props: ReviewDeskProps): React.ReactElement | null {
  const {
    scopeKey,
    title,
    disabled,
    busy,
    open,
    setOpen,
    tasks,
    allTasks,
    onAll,
    docs,
    exchanges,
    seed,
    onCreate,
    onAction,
    onView,
    onPick,
    onJump,
    supplierName,
    roundNo,
    projectId,
    projectName,
    defaultAllView = false,
    activeLineId = '',
    quoteLines = [],
    rawQuoteLines,
    projectItems = [],
    projectInvitations = [],
    activeListVersionNo = 1,
    listChangeImpacts = [],
    onRevokeListChange,
    onAcceptListChange,
    onLocateItemCode,
    onOpenEpisode,
    onCreateInternal,
    onCreateStandalone,
  } = props;

  const projectDesk = useProjectTaskDesk();
  const [localDisplayMode, setLocalDisplayMode] =
    useState<DeskDisplayMode>('docked');
  const [localFloatRect, setLocalFloatRect] = useState<FloatRect>(() =>
    clampFloatRect({ x: 560, y: 64, width: 440, height: 620 }),
  );
  const displayMode: DeskDisplayMode =
    projectDesk?.displayMode ?? localDisplayMode;
  const floatRect: FloatRect = projectDesk?.floatRect ?? localFloatRect;
  const setFloatRect = projectDesk?.setFloatRect ?? setLocalFloatRect;
  const toggleGlobalDisplayMode = projectDesk?.toggleDisplayMode;
  const toggleDisplayMode = useCallback(() => {
    if (toggleGlobalDisplayMode) {
      toggleGlobalDisplayMode();
    } else {
      setLocalDisplayMode((prev) =>
        prev === 'docked' ? 'floating' : 'docked',
      );
    }
  }, [toggleGlobalDisplayMode]);

  const [isFloatingNarrow, setIsFloatingNarrow] = useState<boolean>(
    () => typeof window !== 'undefined' && window.innerWidth < 640,
  );
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onResize = () => setIsFloatingNarrow(window.innerWidth < 640);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);
  const isFloating = displayMode === 'floating' && !isFloatingNarrow && !props.host;

  const [stateScope, setStateScope] = useState<string>(scopeKey);
  const [desk, setDesk] = useState<ScopeDraftState>(() =>
    readScopeState(scopeKey),
  );
  const [fieldMeta, setFieldMeta] = useState<Record<string, FieldMetaEntry>>(
    () => readFieldMeta(scopeKey),
  );
  const [composeFiles, setComposeFiles] = useState<File[]>(
    () => getFileBag(scopeKey).compose,
  );
  const [replyFiles, setReplyFiles] = useState<File[]>(
    () => getFileBag(scopeKey).reply,
  );
  const [quickKind, setQuickKind] = useState<QuickAddKind>(() =>
    defaultAllView ? 'design_institute' : 'supplier',
  );
  const [quickExpanded, setQuickExpanded] = useState<boolean>(false);
  const [linePickerOpen, setLinePickerOpen] = useState<boolean>(false);
  const [lineSearch, setLineSearch] = useState<string>('');
  const [standaloneInvId, setStandaloneInvId] = useState<string>('');
  const [standaloneItemIds, setStandaloneItemIds] = useState<string[]>([]);
  const [standaloneDraft, setStandaloneDraft] = useState<string>('');
  const [deleting, setDeleting] = useState<{
    id: string;
    lockVersion: number;
  } | null>(null);
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});

  const [allView, setAllView] = useState<boolean>(defaultAllView);
  const [allLoaded, setAllLoaded] = useState<boolean>(defaultAllView);
  const [globalPhase, setGlobalPhase] = useState<DeskStage>('open');
  const [filterVendor, setFilterVendor] = useState<string>('');
  const [submitting, setSubmitting] = useState<boolean>(false);
  const [dismissingId, setDismissingId] = useState<string | null>(null);
  const [exportingFormat, setExportingFormat] = useState<'docx' | 'pdf' | null>(null);
  const [formError, setFormError] = useState<string>('');
  const [litTaskId, setLitTaskId] = useState<string | null>(null);
  const [dragActive, setDragActive] = useState<boolean>(false);

  const deskRef = useRef<HTMLElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const quickInputRef = useRef<HTMLInputElement | null>(null);
  const verifySummaryRef = useRef<HTMLTextAreaElement | null>(null);
  const endReasonRef = useRef<HTMLTextAreaElement | null>(null);
  const loadedScopeRef = useRef<string>(scopeKey);
  const allViewRef = useRef<boolean>(defaultAllView);
  const prevTaskIdsRef = useRef<Set<string>>(
    new Set(tasks.map((t: ReviewTask) => t.id)),
  );
  const expectLitNewTaskRef = useRef<boolean>(false);
  const windowDragRef = useRef<{
    type: 'move' | 'resize';
    pointerId: number;
    startX: number;
    startY: number;
    origin: FloatRect;
  } | null>(null);

  const isLocked = disabled || busy || submitting;

  useEffect(() => {
    allViewRef.current = allView;
  }, [allView]);

  useEffect(() => {
    if (loadedScopeRef.current === scopeKey) return;
    loadedScopeRef.current = scopeKey;
    const restored = readScopeState(scopeKey);
    const bag = getFileBag(scopeKey);
    setStateScope(scopeKey);
    setDeleting(null);
    setQuickExpanded(false);
    setLinePickerOpen(false);
    setLineSearch('');
    setDesk(restored);
    setFieldMeta(readFieldMeta(scopeKey));
    setComposeFiles(bag.compose);
    setReplyFiles(bag.reply);
    setQuickKind(defaultAllView ? 'design_institute' : 'supplier');
    setFormError('');
    setLitTaskId(null);
    expectLitNewTaskRef.current = false;
    prevTaskIdsRef.current = new Set(tasks.map((t: ReviewTask) => t.id));
    if (!defaultAllView && allViewRef.current) {
      setAllView(false);
      onAll(false);
    }
  }, [scopeKey, onAll, tasks, defaultAllView]);

  // Sync activeLineId into quick-add anchor when user clicks "+ 记待办" on a specific line
  useEffect(() => {
    if (defaultAllView || !activeLineId) return;
    if (!quoteLines.some((l) => l.id === activeLineId)) return;
    setDesk((prev) => {
      if (prev.lineSelectionManual) return prev;
      if (
        prev.selectedLineIds.length === 1 &&
        prev.selectedLineIds[0] === activeLineId
      ) {
        return prev;
      }
      return { ...prev, selectedLineIds: [activeLineId] };
    });
  }, [activeLineId, quoteLines, defaultAllView]);

  useEffect(() => {
    if (stateScope !== scopeKey) return;
    writeScopeState(scopeKey, desk);
  }, [stateScope, scopeKey, desk]);

  useEffect(() => {
    if (stateScope !== scopeKey) return;
    writeFieldMeta(scopeKey, fieldMeta);
  }, [stateScope, scopeKey, fieldMeta]);

  useEffect(() => {
    if (stateScope !== scopeKey) return;
    saveFileBag(scopeKey, { compose: composeFiles, reply: replyFiles });
  }, [stateScope, scopeKey, composeFiles, replyFiles]);

  useEffect(() => {
    if (allTasks.length > 0) {
      setAllLoaded(true);
    }
  }, [allTasks.length]);

  useEffect(() => {
    if (!seed || stateScope !== scopeKey) return;
    if (desk.lastSeedStamp === seed.stamp) return;

    const { field, suggestion } = seed;
    const seedText =
      suggestion?.text ??
      (field?.value
        ? `${field.label}（${field.value}）`
        : (field?.label ?? ''));
    const protectDraft =
      Boolean(desk.draft.trim()) && desk.draft !== desk.lastSeedText;
    if (field) {
      setFieldMeta((prev) => ({
        ...prev,
        [field.id]: { label: field.label, value: field.value },
      }));
    }

    const seedLineId = seed.lineId || field?.lineId || activeLineId || '';
    setQuickKind('supplier');
    setDesk((prev: ScopeDraftState) => {
      if (prev.lastSeedStamp === seed.stamp) return prev;
      const next = protectDraft
        ? {}
        : {
            draft: seedText,
            lastSeedText: seedText,
            boundField: field ?? null,
            suggestionId: suggestion?.id,
            pins: suggestion?.pins ?? field?.pins ?? [],
            selectedLineIds: seedLineId ? [seedLineId] : [],
            lineSelectionManual: false,
          };
      return {
        ...prev,
        ...next,
        lastSeedStamp: seed.stamp,
        mode: 'list',
        phase: 'open',
      };
    });

    if (allViewRef.current) {
      setAllView(false);
      onAll(false);
    }
    setFormError(
      protectDraft
        ? '已保留正在编辑的草稿。请先记下或清空，再选择新问题。'
        : '',
    );
    setOpen(true);

    window.setTimeout(() => {
      quickInputRef.current?.focus();
    }, 30);
  }, [
    seed,
    stateScope,
    scopeKey,
    activeLineId,
    desk.lastSeedStamp,
    desk.draft,
    desk.lastSeedText,
    onAll,
    setOpen,
  ]);

  useEffect(() => {
    const prevIds = prevTaskIdsRef.current;
    if (expectLitNewTaskRef.current) {
      const added = tasks.find((t: ReviewTask) => !prevIds.has(t.id));
      if (added) {
        expectLitNewTaskRef.current = false;
        setLitTaskId(added.id);
        window.setTimeout(() => {
          const rowEl = deskRef.current?.querySelector(
            `[data-task-row="${added.id}"]`,
          );
          rowEl?.scrollIntoView({ block: 'nearest' });
        }, 30);
        window.setTimeout(() => {
          setLitTaskId((cur: string | null) => (cur === added.id ? null : cur));
        }, 3100);
      }
    }
    prevTaskIdsRef.current = new Set(tasks.map((t: ReviewTask) => t.id));
  }, [tasks]);

  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape' || e.isComposing || e.defaultPrevented) return;
      if (hasBlockingModalOpen(deskRef.current)) return;
      if (linePickerOpen) {
        e.preventDefault();
        setLinePickerOpen(false);
        return;
      }
      e.preventDefault();
      if (props.host) {
        e.stopPropagation();
      }
      if (!defaultAllView && allViewRef.current) {
        setAllView(false);
        onAll(false);
      }
      setOpen(false);
    };
    window.addEventListener('keydown', handleKeyDown, Boolean(props.host));
    return () =>
      window.removeEventListener('keydown', handleKeyDown, Boolean(props.host));
  }, [open, onAll, setOpen, props.host, linePickerOpen, defaultAllView]);

  // Floating window drag & resize pointer handlers
  const handleHeaderPointerDown = (e: React.PointerEvent<HTMLElement>) => {
    if (!isFloating) return;
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    const target = e.target as HTMLElement | null;
    if (target?.closest('button, input, select, textarea, a')) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    windowDragRef.current = {
      type: 'move',
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      origin: floatRect,
    };
    setDragActive(true);
  };

  const handleResizePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!isFloating) return;
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    windowDragRef.current = {
      type: 'resize',
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      origin: floatRect,
    };
    setDragActive(true);
  };

  const handleFloatPointerMove = (e: React.PointerEvent<HTMLElement>) => {
    const st = windowDragRef.current;
    if (!st || st.pointerId !== e.pointerId) return;
    const dx = e.clientX - st.startX;
    const dy = e.clientY - st.startY;
    if (st.type === 'move') {
      setFloatRect(
        clampFloatRect({
          ...st.origin,
          x: st.origin.x + dx,
          y: st.origin.y + dy,
        }),
      );
    } else {
      setFloatRect(
        clampFloatRect({
          ...st.origin,
          width: st.origin.width + dx,
          height: st.origin.height + dy,
        }),
      );
    }
  };

  const handleFloatPointerUp = (e: React.PointerEvent<HTMLElement>) => {
    const st = windowDragRef.current;
    if (!st || st.pointerId !== e.pointerId) return;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    windowDragRef.current = null;
    setDragActive(false);
  };

  const docMap = useMemo(() => {
    const map = new Map<string, DocumentDto>();
    for (const doc of docs) {
      map.set(doc.id, doc);
    }
    return map;
  }, [docs]);

  const quoteLineMap = useMemo(
    () => new Map(quoteLines.map((l) => [l.id, l])),
    [quoteLines],
  );

  const exchangeMap = useMemo(() => {
    const map = new Map<string, CorrespondenceDto>();
    for (const ex of exchanges) {
      map.set(ex.id, ex);
    }
    return map;
  }, [exchanges]);

  const outboundClarifications = useMemo(() => {
    return exchanges
      .filter(
        (c: CorrespondenceDto) =>
          c.direction === 'outbound' &&
          (c.eventType === 'clarification_out' || (c.eventType === 'scope_change' &&
            tasks.some((task) => getOutboundCorrId(task) === c.id))) &&
          c.deliveryStatus !== 'cancelled',
      )
      .sort(
        (a: CorrespondenceDto, b: CorrespondenceDto) =>
          corrTimestamp(a) - corrTimestamp(b),
      );
  }, [exchanges, tasks]);

  const outboundNumMap = useMemo(() => {
    const map = new Map<string, number>();
    outboundClarifications.forEach((c: CorrespondenceDto, idx: number) => {
      map.set(c.id, idx + 1);
    });
    return map;
  }, [outboundClarifications]);

  const sentGroups = useMemo((): {
    groups: ClarifyGroup[];
    ungrouped: ReviewTask[];
  } => {
    const sentTasks = tasks.filter((t: ReviewTask) => taskStage(t)==='sent' || (t.status==='replied_pending_verify' && !isInternalTask(t)));
    const byCorrId = new Map<string, ReviewTask[]>();
    const ungrouped: ReviewTask[] = [];
    for (const t of sentTasks) {
      const cid = getOutboundCorrId(t);
      if (cid && outboundNumMap.has(cid)) {
        const arr = byCorrId.get(cid) ?? [];
        arr.push(t);
        byCorrId.set(cid, arr);
      } else {
        ungrouped.push(t);
      }
    }
    const groups: ClarifyGroup[] = [];
    outboundClarifications.forEach((corr: CorrespondenceDto, idx: number) => {
      const list = byCorrId.get(corr.id);
      if (list && list.length > 0) {
        groups.push({ corr, num: idx + 1, tasks: list });
      }
    });
    return { groups, ungrouped };
  }, [tasks, outboundClarifications, outboundNumMap]);

  const lastUndoableReceipt = useMemo((): CorrespondenceDto | null => {
    const inboundCandidates = exchanges
      .filter(
        (c: CorrespondenceDto) =>
          c.direction === 'inbound' &&
          c.eventType === 'clarification_in' &&
          c.deliveryStatus === 'received' &&
          !c.supplementTo,
      )
      .sort(
        (a: CorrespondenceDto, b: CorrespondenceDto) =>
          corrTimestamp(b) - corrTimestamp(a),
      );

    for (const receipt of inboundCandidates) {
      const linked = tasks.filter((t: ReviewTask) =>
        t.refs.some(
          (r) =>
            r.refRole === 'inbound_correspondence' &&
            r.correspondenceId === receipt.id,
        ),
      );
      if (linked.length === 0) continue;
      const allUndoable = linked.every(
        (t: ReviewTask) =>
          t.status === 'resolved' || t.status === 'replied_pending_verify',
      );
      if (allUndoable) return receipt;
    }
    return null;
  }, [exchanges, tasks]);

  // Strictly only supplier `open` tasks may be selected for outbound compose / copy / export.
  const selectableOpenTasks = useMemo(
    () => sortTasksForWorkbench(outboundBatch(tasks)),
    [tasks],
  );
  const chosenOpenTasks = useMemo(
    () =>
      selectableOpenTasks.filter((t: ReviewTask) => desk.select.includes(t.id)),
    [selectableOpenTasks, desk.select],
  );

  const groups = groupListChanges(listChangeImpacts, tasks, rawQuoteLines);
  const options = scopeOptions(listChangeImpacts, props.sentItemIds ?? []);
  const scopeSignature = JSON.stringify([scopeKey, props.invitationLock, options, desk.select]);
  const [scopeChoice, setScopeChoice] = useState({ signature: '', ids: [] as string[] });
  const scopeIds = scopeChoice.signature === scopeSignature ? scopeChoice.ids : [];
  useEffect(() => {
    if (!open || disabled || desk.mode !== 'compose' || scopeChoice.signature !== scopeSignature) {
      setScopeChoice((prev) => prev.ids.length ? { signature: '', ids: [] } : prev);
    }
  }, [open, disabled, desk.mode, scopeChoice.signature, scopeSignature]);

  // Auto-select all open supplier tasks initially if the user hasn't customized selection.
  useEffect(() => {
    if (defaultAllView || desk.selectCustomized) return;
    const allIds = selectableOpenTasks.map((t) => t.id);
    if (
      allIds.length > 0 &&
      desk.select.length === 0 &&
      desk.mode === 'list' &&
      desk.phase === 'open'
    ) {
      setDesk((prev) =>
        prev.selectCustomized || prev.select.length > 0
          ? prev
          : { ...prev, select: allIds },
      );
    }
  }, [defaultAllView, selectableOpenTasks, desk.selectCustomized, desk.select.length, desk.mode, desk.phase]);

  const vendorNames = useMemo(() => {
    const names = new Set<string>();
    for (const t of allTasks) {
      if (t.supplierName) names.add(t.supplierName);
    }
    return Array.from(names);
  }, [allTasks]);

  const filteredAllTasks = useMemo(() => {
    if (!filterVendor) return allTasks;
    return allTasks.filter((t: ReviewTask) => t.supplierName === filterVendor);
  }, [allTasks, filterVendor]);

  const currentActiveCount = useMemo(() => countActiveTasks(tasks), [tasks]);
  const allActiveCount = useMemo(() => countActiveTasks(allTasks), [allTasks]);
  const visibleTasksPool = allView ? filteredAllTasks : tasks;
  const activeStage: DeskStage = allView ? globalPhase : desk.phase;

  const stageCounts = useMemo(() => {
    const counts: Record<DeskStage, number> = { open: 0, sent: 0, done: 0 };
    for (const t of visibleTasksPool) {
      counts[taskStage(t)] += 1;
    }
    return counts;
  }, [visibleTasksPool]);

  const getTaskRevisionDocs = useCallback(
    (task: ReviewTask): string[] => {
      const inboundId = getInboundCorrId(task);
      if (!inboundId) return [];
      const corr = exchangeMap.get(inboundId);
      if (!corr || !corr.documentIds || corr.documentIds.length === 0) {
        return [];
      }
      return corr.documentIds;
    },
    [exchangeMap],
  );

  const handleToggleOpen = useCallback((): void => {
    const nextOpen = !open;
    if (nextOpen) {
      if (!defaultAllView && allViewRef.current) {
        setAllView(false);
        onAll(false);
      }
      setDesk((prev: ScopeDraftState) => {
        if (
          prev.mode === 'list' &&
          prev.phase !== 'open' &&
          !tasks.some((t: ReviewTask) => taskStage(t) === prev.phase)
        ) {
          return { ...prev, phase: 'open' };
        }
        return prev;
      });
    } else if (!defaultAllView && allViewRef.current) {
      setAllView(false);
      onAll(false);
    }
    setOpen(nextOpen);
  }, [open, onAll, setOpen, tasks, defaultAllView]);

  const handleSwitchAll = useCallback((): void => {
    setFormError('');
    setAllView(true);
    setAllLoaded(true);
    onAll(true);
    let nextPhase: DeskStage = desk.phase;
    if (
      allTasks.length > 0 &&
      !allTasks.some((t: ReviewTask) => taskStage(t) === nextPhase)
    ) {
      const fallbackStage = STAGES.find((s) =>
        allTasks.some((t: ReviewTask) => taskStage(t) === s.key),
      );
      if (fallbackStage) nextPhase = fallbackStage.key;
    }
    setGlobalPhase(nextPhase);
    setFilterVendor('');
  }, [desk.phase, allTasks, onAll]);

  const handleSwitchCurrent = useCallback((): void => {
    if (defaultAllView) return;
    setFormError('');
    if (allViewRef.current) {
      setAllView(false);
      onAll(false);
    }
  }, [onAll, defaultAllView]);

  const handlePickPin = useCallback((): void => {
    if (isLocked) return;
    const originScope = scopeKey;
    const initialPin =
      desk.pins.length > 0 ? desk.pins[desk.pins.length - 1] : undefined;
    onPick(initialPin, (pin: ReviewPin) => {
      if (loadedScopeRef.current !== originScope) {
        const stored = readScopeState(originScope);
        writeScopeState(originScope, {
          ...stored,
          pins: mergePin(stored.pins, pin),
          phase: 'open',
          mode: 'list',
        });
        return;
      }
      setDesk((prev: ScopeDraftState) => ({
        ...prev,
        pins: mergePin(prev.pins, pin),
        phase: 'open',
        mode: 'list',
      }));
      if (!defaultAllView && allViewRef.current) {
        setAllView(false);
        onAll(false);
      }
      setOpen(true);
      window.setTimeout(() => {
        quickInputRef.current?.focus();
      }, 30);
    });
  }, [isLocked, scopeKey, desk.pins, onPick, onAll, setOpen, defaultAllView]);

  const validSelectedLineIds = useMemo(
    () => desk.selectedLineIds.filter((id) => quoteLineMap.has(id)),
    [desk.selectedLineIds, quoteLineMap],
  );

  const toggleDraftLineId = (id: string) => {
    setDesk((prev) => {
      const exists = prev.selectedLineIds.includes(id);
      return {
        ...prev,
        lineSelectionManual: true,
        selectedLineIds: exists
          ? prev.selectedLineIds.filter((x) => x !== id)
          : [...prev.selectedLineIds, id],
      };
    });
  };

  const handleQuickSubmit = async (
    e: React.FormEvent<HTMLFormElement>,
  ): Promise<void> => {
    e.preventDefault();
    if (isLocked) return;
    const question = desk.draft.trim();
    if (!question) {
      quickInputRef.current?.focus();
      return;
    }
    setFormError('');
    setSubmitting(true);
    expectLitNewTaskRef.current = true;
    const lineIds = validSelectedLineIds;
    const wholeOffer = lineIds.length === 0;
    try {
      if (quickKind !== 'supplier' && onCreateInternal) {
        await onCreateInternal(
          quickKind,
          question,
          desk.pins,
          lineIds,
          wholeOffer,
        );
      } else {
        await onCreate(
          question,
          desk.pins,
          desk.boundField ?? undefined,
          desk.suggestionId,
          {
            scopeKind: quickKind,
            lineIds,
            wholeOffer,
          },
        );
      }
      setLinePickerOpen(false);
      setDesk((prev: ScopeDraftState) => ({
        ...prev,
        draft: '',
        suggestionId: undefined,
        lastSeedText: '',
        pins: [],
        boundField: null,
      }));
    } catch {
      expectLitNewTaskRef.current = false;
    } finally {
      setSubmitting(false);
    }
  };

  const handleStandaloneSubmit = async (
    e: React.FormEvent<HTMLFormElement>,
  ): Promise<void> => {
    e.preventDefault();
    if (isLocked || !onCreateStandalone) return;
    const question = standaloneDraft.trim();
    if (!question) return;
    const scopeKind: 'design_institute' | 'internal_decision' =
      quickKind === 'internal_decision' ? 'internal_decision' : 'design_institute';
    setSubmitting(true);
    try {
      await onCreateStandalone({
        scopeKind,
        question,
        invitationId: standaloneInvId || null,
        itemIds: standaloneItemIds,
      });
      setStandaloneDraft('');
      setStandaloneItemIds([]);
      setLinePickerOpen(false);
    } finally {
      setSubmitting(false);
    }
  };

  const handleToggleSelect = (taskId: string, checked: boolean): void => {
    const scrollTop = contentRef.current?.scrollTop ?? 0;
    setDesk((prev: ScopeDraftState) => ({
      ...prev,
      selectCustomized: true,
      select: checked
        ? Array.from(new Set([...prev.select, taskId]))
        : prev.select.filter((id: string) => id !== taskId),
    }));
    window.requestAnimationFrame(() => {
      if (contentRef.current) contentRef.current.scrollTop = scrollTop;
    });
  };

  const handleToggleAnswer = (taskId: string, checked: boolean): void => {
    const scrollTop = contentRef.current?.scrollTop ?? 0;
    setDesk((prev: ScopeDraftState) => ({
      ...prev,
      answer: checked
        ? Array.from(new Set([...prev.answer, taskId]))
        : prev.answer.filter((id: string) => id !== taskId),
    }));
    window.requestAnimationFrame(() => {
      if (contentRef.current) contentRef.current.scrollTop = scrollTop;
    });
  };

  const handleCopyOutbound = async (
    targetTasks: readonly ReviewTask[],
  ): Promise<void> => {
    const safe = outboundBatch(targetTasks);
    if (safe.some((t) => !(desk.notes[t.id] ?? t.question).trim())) {
      toast.info('请填写完整的对外问句，或取消勾选该项');
      return;
    }
    if (safe.length === 0) {
      toast.info('请先勾选可外发的供应商待办');
      return;
    }
    const text = buildOutboundCopyText(safe, {
      supplierName:
        supplierName ||
        safe[0]?.supplierName ||
        title.split(' · ')[0] ||
        '供应商',
      roundNo: roundNo ?? safe[0]?.roundNo ?? 1,
      notes: desk.notes,
    });
    const ok = await copyTextToClipboard(text);
    if (ok) {
      toast.success(
        `已复制 ${safe.length} 项对外文字（仍属待发，实际联系后再登记）`,
      );
    } else {
      toast.error('无法自动复制，请手动复制文本');
    }
  };

  const handleExportLetter = async (
    targetTasks: readonly ReviewTask[],
    format: 'docx' | 'pdf',
  ): Promise<void> => {
    if (!projectId || exportingFormat) return;
    const safe = outboundBatch(targetTasks);
    if (safe.some((t) => !(desk.notes[t.id] ?? t.question).trim())) {
      toast.info('请填写完整的对外问句，或取消勾选该项');
      return;
    }
    if (safe.length === 0) {
      toast.info('请先勾选可外发的供应商待办');
      return;
    }
    const resolvedSupplier =
      supplierName ||
      safe[0]?.supplierName ||
      title.split(' · ')[0] ||
      '供应商';
    const resolvedRound = roundNo ?? safe[0]?.roundNo ?? 1;
    const resolvedProject =
      projectName || title.split(' · ').slice(-1)[0] || '选厂设备采购项目';
    const today = new Date().toISOString().slice(0, 10);
    const items = buildOutboundLetterItems(safe, {
      notes: desk.notes,
      docsById: docMap,
    });
    const content: LetterContent = {
      name: '技术与商务澄清函',
      kind: 'clarification',
      title: '技术与商务澄清函',
      supplier: resolvedSupplier,
      project: resolvedProject,
      reference: `第 ${resolvedRound} 轮报价澄清`,
      date: today,
      intro: `贵司就「${resolvedProject}」提交的第 ${resolvedRound} 轮报价及技术资料已收到。经核查，现有以下 ${items.length} 项事宜请贵司书面澄清或确认：`,
      closing:
        '请贵司逐项书面回复并加盖公章（如涉及价格、供货范围或技术参数调整，请一并提供更新后的完整报价单或技术协议）。感谢支持！',
      issuer: '项目采购组',
      items,
    };
    setExportingFormat(format);
    try {
      const blob = await exportLetter(projectId, content, format);
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = `${resolvedProject}_${resolvedSupplier}_第${resolvedRound}轮技术与商务澄清函_${today}.${format}`;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      toast.success(`已导出澄清函（${format.toUpperCase()}）`);
    } catch (err) {
      toast.error(extractApiErrorMessage(err) || '导出澄清函失败');
    } finally {
      setExportingFormat(null);
    }
  };

  const handleQuickDismiss = async (task: ReviewTask): Promise<void> => {
    if (isLocked || dismissingId) return;
    setDismissingId(task.id);
    setFormError('');
    try {
      await onAction(
        {
          action: 'verify',
          decision: 'mistake',
          summary: '经人工审阅核实无需澄清，予以撤回',
          issues: [{ id: task.id, lockVersion: task.lockVersion }],
        },
        [],
      );
      setDesk((prev) => ({
        ...prev,
        select: prev.select.filter((id) => id !== task.id),
      }));
      toast.success('已取消该待办（不再要求澄清）');
    } catch {
      // useAgreement surfaces server conflict and refreshes the list.
    } finally {
      setDismissingId(null);
    }
  };

  const appendFilesFor = (
    target: 'compose' | 'reply',
    incoming: FileList | File[],
  ): void => {
    const list = Array.from(incoming).filter((f: File) => f.size > 0);
    if (list.length === 0) return;
    setFormError('');
    if (target === 'compose') {
      setComposeFiles((prev: File[]) => [...prev, ...list]);
    } else {
      setReplyFiles((prev: File[]) => [...prev, ...list]);
    }
  };

  const handlePasteFiles = (
    target: 'compose' | 'reply',
    channel: ClarifyChannel | '',
    e: React.ClipboardEvent,
  ): void => {
    if (!channel) return;
    const items = e.clipboardData?.items;
    if (!items) return;
    const pasted: File[] = [];
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      if (item.kind === 'file') {
        const raw = item.getAsFile();
        if (raw) {
          const stamp = new Date()
            .toISOString()
            .slice(11, 19)
            .replace(/:/g, '');
          const prefix =
            channel === 'phone'
              ? '电话凭证'
              : channel === 'wechat'
                ? target === 'compose'
                  ? '微信澄清'
                  : '微信回复'
                : '澄清附件';
          const name =
            raw.name && raw.name !== 'image.png'
              ? raw.name
              : `${prefix}-${stamp}.png`;
          pasted.push(new File([raw], name, { type: raw.type }));
        }
      }
    }
    if (pasted.length > 0) {
      appendFilesFor(target, pasted);
      toast.info(`已暂存 ${pasted.length} 份附件`);
    }
  };

  const handleComposeChannelChange = (next: ClarifyChannel): void => {
    setFormError('');
    setDesk((prev: ScopeDraftState) => ({ ...prev, composeChannel: next }));
  };

  const handleReplyChannelChange = (next: ClarifyChannel): void => {
    setFormError('');
    setDesk((prev: ScopeDraftState) => ({ ...prev, replyChannel: next }));
  };

  const openComposeWithChannel = (channel: ClarifyChannel): void => {
    setFormError('');
    setDesk((prev) => ({
      ...prev,
      mode: 'compose',
      composeChannel: channel,
    }));
    if (contentRef.current) contentRef.current.scrollTop = 0;
  };

  const handleSendClarification = async (): Promise<void> => {
    if (isLocked || chosenOpenTasks.length === 0) return;

    const lines: string[] = [];
    for (const t of chosenOpenTasks) {
      const text = (desk.notes[t.id] ?? t.question).trim();
      if (!text) {
        setFormError('请填写每条待办的沟通内容');
        return;
      }
      lines.push(text);
    }

    const channel = desk.composeChannel;
    if (!channel) {
      setFormError('请先选择沟通方式');
      return;
    }
    if (channel === 'letter' && composeFiles.length === 0) {
      setFormError('正式澄清函必须上传实际发出的附件');
      return;
    }

    const mergedSummary =
      lines.length === 1
        ? lines[0]
        : lines
            .map((line: string, idx: number) => `${idx + 1}. ${line}`)
            .join('\n');

    const scopeUpdates = options.filter(({ update }) => scopeIds.includes(update.projectItemId)).map(({ update }) => update);

    const payload: ActionPayload = {
      action: 'send',
      channel,
      summary: mergedSummary,
      issues: chosenOpenTasks.map((t: ReviewTask) => ({
        id: t.id,
        lockVersion: t.lockVersion,
      })),
      ...(scopeUpdates.length ? { scopeUpdates } : {}),
    };

    setFormError('');
    setSubmitting(true);
    try {
      await onAction(payload, composeFiles);
      setComposeFiles([]);
      setDesk((prev: ScopeDraftState) => ({
        ...prev,
        select: [],
        selectCustomized: false,
        notes: {},
        composeChannel: '',
        mode: 'list',
        phase: 'sent',
      }));
    } catch {
      // Preserve draft inputs on failure; parent handles toast.
    } finally {
      setSubmitting(false);
    }
  };

  const handleOpenReply = (group: ClarifyGroup): void => {
    const actionable = group.tasks.filter(
      (t: ReviewTask) => t.status === 'sent',
    );
    const defaultCh: ClarifyChannel = isValidChannel(group.corr.channel)
      ? group.corr.channel
      : 'wechat';
    setFormError('');
    setReplyFiles([]);
    setDesk((prev: ScopeDraftState) => ({
      ...prev,
      mode: 'reply',
      phase: 'sent',
      focusId: group.corr.id,
      answer: actionable.map((t: ReviewTask) => t.id),
      replyChannel: defaultCh,
      replySummary: '',
    }));
  };

  const handleConfirmReply = async (decision: ReplyDecision): Promise<void> => {
    if (isLocked || !desk.focusId) return;
    const group = sentGroups.groups.find(
      (g: ClarifyGroup) => g.corr.id === desk.focusId,
    );
    if (!group) {
      setFormError('未找到原澄清记录，请返回列表刷新');
      return;
    }
    const chosenSent = group.tasks.filter(
      (t: ReviewTask) => (t.status === 'sent' || t.status === 'replied_pending_verify') && desk.answer.includes(t.id),
    );
    if (chosenSent.length === 0) {
      setFormError('请至少勾选一条本次收到回复的待办');
      return;
    }

    const channel = desk.replyChannel;
    const summary = desk.replySummary.trim();
    if (channel === 'letter' && replyFiles.length === 0) {
      setFormError('书面回函必须上传实际回件或修订件');
      return;
    }
    if (channel === 'phone' && !summary) {
      setFormError('电话回复必须填写答复要点（附件选填）');
      return;
    }
    if (channel === 'wechat' && !summary && replyFiles.length === 0) {
      setFormError('微信回复请填写答复要点或上传截图/附件');
      return;
    }

    const payload: ActionPayload = {
      action: 'reply',
      decision,
      requestId: group.corr.id,
      channel,
      summary,
      issues: chosenSent.map((t: ReviewTask) => ({
        id: t.id,
        lockVersion: t.lockVersion,
      })),
    };

    const answeredIds = new Set(chosenSent.map((t: ReviewTask) => t.id));
    const hasRemainingSent = tasks.some(
      (t: ReviewTask) => taskStage(t) === 'sent' && !answeredIds.has(t.id),
    );

    setFormError('');
    setSubmitting(true);
    try {
      await onAction(payload, replyFiles);
      setReplyFiles([]);
      setDesk((prev: ScopeDraftState) => ({
        ...prev,
        mode: 'list',
        focusId: null,
        answer: [],
        replySummary: '',
        phase:
          decision === 'pending' ? 'open' : hasRemainingSent ? 'sent' : 'done',
      }));
    } catch {
      // Preserve reply inputs and files on failure.
    } finally {
      setSubmitting(false);
    }
  };

  const handleOpenVerify = (task: ReviewTask): void => {
    setFormError('');
    setDesk((prev: ScopeDraftState) => ({
      ...prev,
      mode: 'verify',
      verifyIds: [task.id],
      verifyDecision: '',
      verifySummary: '',
    }));
    window.setTimeout(() => {
      verifySummaryRef.current?.focus();
    }, 30);
  };

  // The row and the batch list share the same compose, receipt and resolution forms.
  const appliedIntent = useRef<number | null>(null);
  useEffect(() => {
    const intent = props.intent;
    if (
      !open ||
      !intent ||
      appliedIntent.current === intent.stamp ||
      stateScope !== scopeKey ||
      busy ||
      submitting
    )
      return;
    if (intent.action === 'changes') {
      appliedIntent.current = intent.stamp;
      setAllView(false);
      setFormError('');
      setDesk((prev) => ({ ...prev, mode: 'list', phase: 'open' }));
      requestAnimationFrame(() => deskRef.current?.querySelector(`[data-change-row="${intent.id}"]`)?.scrollIntoView({ block: 'center' }));
      return;
    }
    const task = tasks.find((t) => t.id === intent.id);
    appliedIntent.current = intent.stamp;
    setAllView(false);
    setFormError('');
    const available = selectableOpenTasks.map((t) => t.id);
    if (
      intent.action === 'compose' ||
      intent.action === 'list' ||
      intent.action === 'inspect'
    ) {
      const drafting = intent.action === 'compose' && !disabled;
      const picked = intent.ids?.length
        ? available.filter((id) => intent.ids?.includes(id))
        : available;
      const compose = drafting && !!picked.length;
      setDesk((prev) => ({
        ...prev,
        mode: compose ? 'compose' : 'list',
        phase: task
          ? taskStage(task)
          : listChangeImpacts.length && intent.action === 'list' ? 'open'
          : !available.length && tasks.some((t) => t.status === 'sent')
            ? 'sent'
            : 'open',
        select:
          intent.ids?.length || !prev.selectCustomized
            ? picked
            : prev.select.filter((id) => available.includes(id)),
        selectCustomized: !!intent.ids?.length || prev.selectCustomized,
        composeChannel: compose
          ? (intent.channel ?? prev.composeChannel) || 'wechat'
          : prev.composeChannel,
      }));
      if (drafting && !picked.length) setFormError('没有待发的供应商事项。');
      if (task) {
        setExpandedIds((prev) => ({ ...prev, [task.id]: true }));
        setLitTaskId(task.id);
        requestAnimationFrame(() =>
          deskRef.current
            ?.querySelector('[data-task-row="' + task.id + '"]')
            ?.scrollIntoView({ block: 'center' }),
        );
      } else if (contentRef.current) contentRef.current.scrollTop = 0;
      return;
    }
    if (!task || isClosedTask(task) || isLocked) return;
    if (
      intent.action === 'reply' &&
      !isInternalTask(task) &&
      task.status === 'sent'
    ) {
      const group = sentGroups.groups.find((g) =>
        g.tasks.some((t) => t.id === task.id),
      );
      if (!group) {
        setDesk((prev) => ({ ...prev, mode: 'list', phase: 'sent' }));
        return;
      }
      setDesk((prev) => ({
        ...prev,
        mode: 'reply',
        phase: 'sent',
        focusId: group.corr.id,
        answer: [task.id],
        replyChannel:
          prev.focusId === group.corr.id
            ? prev.replyChannel
            : isValidChannel(group.corr.channel)
              ? group.corr.channel
              : 'wechat',
        replySummary: prev.focusId === group.corr.id ? prev.replySummary : '',
      }));
    } else if (intent.action === 'verify' && canVerifyTask(task)) {
      setDesk((prev) => ({
        ...prev,
        mode: 'verify',
        verifyIds: [task.id],
        verifyDecision: prev.verifyIds.includes(task.id)
          ? prev.verifyDecision
          : '',
        verifySummary: prev.verifyIds.includes(task.id)
          ? prev.verifySummary
          : '',
      }));
    }
  }, [
    props.intent,
    open,
    scopeKey,
    stateScope,
    isLocked,
    busy,
    submitting,
    disabled,
    selectableOpenTasks,
    tasks,
    sentGroups,
  ]);

  async function deleteUnissued(task: ReviewTask) {
    if (isLocked || !deleting || deleting.id !== task.id) return;
    setSubmitting(true);
    try {
      await onAction(
        { action: 'delete', summary: '删除未发出的手工待办', issues: [deleting] },
        [],
      );
      setDesk((prev) => ({
        ...prev,
        select: prev.select.filter((id) => id !== task.id),
      }));
      toast.success('已删除待办');
    } catch {
      // useAgreement surfaces the server conflict and refreshes the list.
    } finally {
      setDeleting(null);
      setSubmitting(false);
    }
  }

  const handleConfirmVerify = async (): Promise<void> => {
    if (isLocked || !desk.verifyDecision || desk.verifyIds.length === 0) return;
    const targets = tasks.filter(
      (t: ReviewTask) => desk.verifyIds.includes(t.id) && canVerifyTask(t),
    );
    if (targets.length === 0) {
      setFormError('对应待办状态已变化，请返回列表刷新');
      return;
    }
    if (
      desk.verifyDecision === 'revise' &&
      targets.some((t) => isInternalTask(t) || t.status === 'open')
    )
      return;
    const summary = desk.verifySummary.trim();
    if (!summary) {
      setFormError('请写明核实结论或依据');
      verifySummaryRef.current?.focus();
      return;
    }

    const payload: ActionPayload = {
      action: 'verify',
      decision: desk.verifyDecision,
      summary,
      issues: targets.map((t: ReviewTask) => ({
        id: t.id,
        lockVersion: t.lockVersion,
      })),
    };

    setFormError('');
    setSubmitting(true);
    try {
      await onAction(payload, []);
      const doneSet = new Set(targets.map((t: ReviewTask) => t.id));
      setDesk((prev: ScopeDraftState) => ({
        ...prev,
        mode: 'list',
        verifyIds: [],
        verifySummary: '',
        select: prev.select.filter((id: string) => !doneSet.has(id)),
        phase: prev.verifyDecision === 'revise' ? 'open' : prev.phase,
      }));
    } catch {
      // Preserve verify inputs on failure.
    } finally {
      setSubmitting(false);
    }
  };

  const handleOpenEnd = (taskId: string): void => {
    setFormError('');
    setDesk((prev: ScopeDraftState) => ({
      ...prev,
      mode: 'end',
      focusId: taskId,
      endReason: '',
    }));
    window.setTimeout(() => {
      endReasonRef.current?.focus();
    }, 30);
  };

  const handleConfirmEnd = async (): Promise<void> => {
    if (isLocked || !desk.focusId) return;
    const target = tasks.find((t: ReviewTask) => t.id === desk.focusId);
    if (!target) {
      setFormError('未找到对应待办，请返回列表刷新');
      return;
    }
    const reason = desk.endReason.trim();
    if (!reason) {
      setFormError('请写明结束理由');
      endReasonRef.current?.focus();
      return;
    }

    const payload: ActionPayload = {
      action: 'end',
      summary: reason,
      issues: [{ id: target.id, lockVersion: target.lockVersion }],
    };

    setFormError('');
    setSubmitting(true);
    try {
      await onAction(payload, []);
      setDesk((prev: ScopeDraftState) => ({
        ...prev,
        mode: 'list',
        focusId: null,
        endReason: '',
        select: prev.select.filter((id: string) => id !== target.id),
        phase: 'done',
      }));
    } catch {
      // Preserve reason on failure.
    } finally {
      setSubmitting(false);
    }
  };

  const handleUndoOutbound = async (corrId: string): Promise<void> => {
    if (isLocked || props.historyLocked) return;
    const payload: ActionPayload = {
      action: 'undo',
      requestId: corrId,
      summary: '',
      issues: [],
    };
    setFormError('');
    setSubmitting(true);
    try {
      await onAction(payload, []);
      setDesk((prev: ScopeDraftState) => ({
        ...prev,
        mode: 'list',
        phase: 'open',
      }));
      toast.success('已撤销本次澄清，所含偏差全部解锁退回待处理');
    } catch (err: unknown) {
      setFormError(extractApiErrorMessage(err, '撤销失败，可能已有回函或新版报价引用'));
    } finally {
      setSubmitting(false);
    }
  };

  const handleUndoReceipt = async (): Promise<void> => {
    if (isLocked || props.historyLocked || !lastUndoableReceipt) return;
    const payload: ActionPayload = {
      action: 'undo',
      requestId: lastUndoableReceipt.id,
      summary: '',
      issues: [],
    };
    setFormError('');
    setSubmitting(true);
    try {
      await onAction(payload, []);
      setDesk((prev: ScopeDraftState) => ({
        ...prev,
        mode: 'list',
        phase: 'sent',
      }));
    } catch {
      // Keep current state on failure.
    } finally {
      setSubmitting(false);
    }
  };

  const handleBackToList = (): void => {
    setFormError('');
    if (desk.mode === 'reply') {
      setReplyFiles([]);
    }
    setDesk((prev: ScopeDraftState) => ({
      ...prev,
      mode: 'list',
      focusId: null,
      verifyIds: prev.mode === 'verify' ? [] : prev.verifyIds,
      verifySummary: prev.mode === 'verify' ? '' : prev.verifySummary,
      answer: prev.mode === 'reply' ? [] : prev.answer,
      replySummary: prev.mode === 'reply' ? '' : prev.replySummary,
    }));
  };

  // Smooth jump: keep panel open on desktop/tablet so users can inspect quote lines one by one.
  const handleJumpToTask = (
    task: ReviewTask,
    revDocId?: string,
    focusLineId?: string,
    focusItemCode?: string,
  ): void => {
    const narrow = typeof window !== 'undefined' && window.innerWidth < 860;
    if (narrow) {
      if (!defaultAllView && allViewRef.current) {
        setAllView(false);
        onAll(false);
      }
      setOpen(false);
    }
    onJump(task, revDocId, focusLineId, focusItemCode);
  };

  const renderProofLinks = (
    docIds: readonly string[] | undefined,
  ): React.ReactNode => {
    if (!docIds || docIds.length === 0) return null;
    return (
      <div className="rd-proof-list">
        {docIds.map((docId: string) => {
          const doc = docMap.get(docId);
          return (
            <button
              key={docId}
              type="button"
              className="rd-link-action"
              onClick={() => onView({ documentId: docId, page: 1 })}
            >
              {doc?.fileName ?? '查看凭证原件'}
            </button>
          );
        })}
      </div>
    );
  };

  const renderTaskRow = (
    task: ReviewTask,
    inAllView: boolean,
  ): React.ReactElement => {
    const isDone = isClosedTask(task);
    const internal = isInternalTask(task);
    const selectable = !inAllView && canSelectForOutbound(task);
    const pins = getTaskPins(task, docMap);
    const legacySource =
      pins.length === 0 ? getTaskLegacySource(task, docMap) : null;
    const revDocIds = isDone ? getTaskRevisionDocs(task) : [];
    const primaryRevDocId =
      revDocIds.find((id) => /\.pdf$/i.test(docMap.get(id)?.fileName ?? '')) ??
      revDocIds[0];
    const existingPinDocIds = new Set(
      pins.map((p: ReviewPin) => p.documentId),
    );
    const extraRevDocIds = revDocIds.filter(
      (id: string) => !existingPinDocIds.has(id),
    );

    const fieldId = task.context?.fieldId;
    const knownField =
      task.currentField ??
      (fieldId && !allView ? fieldMeta[fieldId] : undefined);
    const fieldLabel = knownField?.label || (fieldId ? '关联字段' : '');
    const showChangedValue = Boolean(
      knownField &&
        task.context?.original &&
        knownField.value !== task.context.original,
    );

    const anchors = getTaskEquipmentAnchors(
      task,
      inAllView ? undefined : rawQuoteLines,
    );
    const kind = taskKindMeta(task);
    const status = taskStatusMeta(task);
    const headline = taskIssueText(task);
    const structured = hasStructuredContext(task);
    const isExpanded = Boolean(expandedIds[task.id]);

    const outboundId = getOutboundCorrId(task);
    const outboundCorr = outboundId ? exchangeMap.get(outboundId) : undefined;
    const outboundNum = outboundId ? outboundNumMap.get(outboundId) : undefined;
    const inboundId = getInboundCorrId(task);
    const inboundCorr = inboundId ? exchangeMap.get(inboundId) : undefined;

    const doneReason =
      task.resolutionNote?.trim() ||
      task.supplierReplySummary?.trim() ||
      (outboundNum ? `已收件 · 第 ${outboundNum} 次澄清` : '') ||
      status.label;

    return (
      <div
        key={task.id}
        data-task-row={task.id}
        tabIndex={-1}
        data-owner={internal ? 'internal' : 'supplier'}
        className={`rd-row${litTaskId === task.id ? ' is-lit' : ''}`}
      >
        {selectable ? (
          <input
            type="checkbox"
            aria-label={`选入澄清：${headline.slice(0, 24)}`}
            checked={desk.select.includes(task.id)}
            disabled={isLocked}
            onChange={(e: React.ChangeEvent<HTMLInputElement>) =>
              handleToggleSelect(task.id, e.target.checked)
            }
          />
        ) : null}

        <div className="rd-row-body">
          {/* Headline */}
          <div className="rd-row-head">
            {(inAllView ||
              task.status !== 'open' ||
              task.scopeKind === 'design_institute' ||
              task.scopeKind === 'internal_decision') && (
              <span
                className="task-owner text-xs"
                data-owner={internal ? 'internal' : 'supplier'}
              >
                {task.scopeKind === 'design_institute'
                  ? '设计院核实'
                  : task.scopeKind === 'internal_decision'
                    ? '内部决策'
                    : internal
                      ? '我方核实'
                      : '向厂家澄清'}
              </span>
            )}
            {!internal && kind.tone === 'danger' && (
              <span className="rd-pill is-danger">偏差</span>
            )}
            {task.status !== 'open' && (
              <span
                className={
                  status.tone === 'neutral'
                    ? 'rd-pill'
                    : `rd-pill is-${status.tone}`
                }
              >
                {status.label}
              </span>
            )}
            <strong className="rd-row-headline">{headline}</strong>
          </div>

          {/* Merged compact metadata row: equipment anchor + field + citations + actions */}
          <div className="rd-row-meta rd-row-meta-compact">
            {anchors.map((anc) =>
              anc.clickable ? (
                <button
                  key={anc.key}
                  type="button"
                  className="rd-pill is-scope rd-link rd-anchor-pill"
                  title={`跳到报价单定位并展开：${anc.full}`}
                  aria-label={`定位报价 · ${anc.full}`}
                  onClick={() =>
                    handleJumpToTask(task, undefined, anc.lineId, anc.itemCode)
                  }
                >
                  <span>{anc.short}</span>
                  {anchors.length === 1 && anc.name ? (
                    <span className="rd-anchor-name">{anc.name}</span>
                  ) : null}
                  <span aria-hidden="true">↗</span>
                </button>
              ) : (
                <span key={anc.key} className="rd-pill is-scope" title={anc.full}>
                  {anc.short}
                </span>
              ),
            )}

            {fieldLabel ? (
              <button
                type="button"
                className="rd-meta-text-btn"
                onClick={() => handleJumpToTask(task)}
              >
                {fieldLabel}
              </button>
            ) : null}

            {pins.map((pin: ReviewPin, idx: number) => (
              <button
                key={`${pin.documentId}-${pin.page}-${idx}`}
                type="button"
                className="review-citation"
                onClick={() => onView(pin)}
              >
                {formatPinLabel(pin, docMap)}
              </button>
            ))}

            {legacySource ? (
              <span className="rd-muted">{legacySource.label}</span>
            ) : null}

            {extraRevDocIds.map((docId: string) => (
              <button
                key={`rev-${docId}`}
                type="button"
                className="review-citation"
                onClick={() => onView({ documentId: docId, page: 1 })}
              >
                修订件 · {citationName(docMap.get(docId))}
              </button>
            ))}

            <span className="rd-row-actions">
              {structured ? (
                <button
                  type="button"
                  className="rd-meta-text-btn"
                  aria-expanded={isExpanded}
                  onClick={() =>
                    setExpandedIds((prev) => ({
                      ...prev,
                      [task.id]: !prev[task.id],
                    }))
                  }
                >
                  {isExpanded ? '收起' : '详情'}
                </button>
              ) : null}

              {!inAllView &&
                !disabled &&
                task.status === 'open' &&
                task.lockVersion === 1 &&
                !task.context?.issueKey &&
                !task.context?.decision &&
                !outboundId &&
                !inboundId &&
                !task.resolutionNote &&
                !task.supplierReplySummary && (
                  deleting?.id === task.id ? (
                    <>
                      <span>确认删除？</span>
                      <button
                        type="button"
                        disabled={isLocked}
                        className="rd-delete-task px-1.5 py-0.5 font-semibold"
                        onClick={() => void deleteUnissued(task)}
                      >
                        确认
                      </button>
                      <button
                        type="button"
                        disabled={isLocked}
                        className="rd-link-action"
                        onClick={() => setDeleting(null)}
                      >
                        取消
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      disabled={isLocked}
                      className="rd-delete-task px-1 py-0.5 hover:underline"
                      onClick={() =>
                        setDeleting({
                          id: task.id,
                          lockVersion: task.lockVersion,
                        })
                      }
                    >
                      删除
                    </button>
                  )
                )}
              {canVerifyTask(task) &&
              task.status === 'open' &&
              !inAllView &&
              !disabled ? (
                <button
                  type="button"
                  className="rd-link-action"
                  disabled={isLocked || Boolean(dismissingId)}
                  onClick={() => void handleQuickDismiss(task)}
                >
                  {dismissingId === task.id ? '取消中…' : '不是问题（取消）'}
                </button>
              ) : null}
              {canVerifyTask(task) && !inAllView && !disabled ? (
                <button
                  type="button"
                  className="rd-link-action"
                  disabled={isLocked || Boolean(dismissingId)}
                  onClick={() => handleOpenVerify(task)}
                >
                  {internal
                    ? '核对内部事项'
                    : task.status === 'open'
                      ? '处理结论'
                      : '复核回件'}
                </button>
              ) : null}
            </span>
          </div>

          {task.status==='replied_pending_verify' && !disabled && !isInternalTask(task) && getOutboundCorrId(task) && onOpenEpisode &&
            <button className="rd-link-action" type="button" onClick={()=>onOpenEpisode(getOutboundCorrId(task)!)}>查看回合 / 追加回复</button>}
          {task.status === 'replied_pending_verify' &&
          (task.supplierReplySummary || inboundCorr?.summary) ? (
            <small className="rd-small-block">
              已收回复：{task.supplierReplySummary || inboundCorr?.summary}
            </small>
          ) : null}

          {structured && isExpanded ? (
            <div className="rd-struct">
              {task.context?.requirement ? (
                <div className="rd-struct-item">
                  <span className="rd-struct-label">我方要求</span>
                  <span className="rd-struct-val">
                    {task.context.requirement}
                  </span>
                </div>
              ) : null}
              {task.context?.response ? (
                <div className="rd-struct-item">
                  <span className="rd-struct-label">厂家原报</span>
                  <span className="rd-struct-val">{task.context.response}</span>
                </div>
              ) : null}
              {task.context?.impact ? (
                <div className="rd-struct-item">
                  <span className="rd-struct-label">影响依据</span>
                  <span className="rd-struct-val">{task.context.impact}</span>
                </div>
              ) : null}
              {task.context?.guidance ? (
                <div className="rd-struct-item">
                  <span className="rd-struct-label">建议处置</span>
                  <span className="rd-struct-val">{task.context.guidance}</span>
                </div>
              ) : null}
              {internal ? (
                <div className="rd-struct-item">
                  <span className="rd-struct-label">核实要点</span>
                  <span className="rd-struct-val">{task.question}</span>
                </div>
              ) : (
                <details className="rd-details">
                  <summary>预览发给厂家的话术（转澄清函/微信时自动带入）</summary>
                  <div className="rd-details-body">{task.question}</div>
                </details>
              )}
              {task.context?.blocking && !isDone && (
                <span className="rd-muted">核清前暂缓选用</span>
              )}
            </div>
          ) : null}

          {showChangedValue && knownField && task.context?.original ? (
            <small className="rd-small-block">
              记录时为 {task.context.original} · 当前 {knownField.value}
            </small>
          ) : null}

          {isDone ? (
            <div className="rd-row-meta">
              <small>{doneReason}</small>
              {fieldId && primaryRevDocId && !disabled ? (
                <button
                  type="button"
                  className="rd-link-action"
                  onClick={() => handleJumpToTask(task, primaryRevDocId)}
                >
                  更新字段 →
                </button>
              ) : null}
            </div>
          ) : null}

          {(isDone || task.status === 'replied_pending_verify') &&
          outboundCorr ? (
            <details className="rd-details">
              <summary>
                {channelLabel(outboundCorr.channel)} · 第 {outboundNum ?? 1}{' '}
                次澄清
              </summary>
              <div className="rd-details-body">
                <div>{outboundCorr.summary}</div>
                {renderProofLinks(outboundCorr.documentIds)}
                {inboundCorr ? (
                  <>
                    <small className="rd-small-block">
                      厂家回复（{channelLabel(inboundCorr.channel)}）：
                      {inboundCorr.summary}
                    </small>
                    {renderProofLinks(inboundCorr.documentIds)}
                  </>
                ) : null}
              </div>
            </details>
          ) : null}
        </div>
      </div>
    );
  };

  const renderStandaloneQuickForm = (): React.ReactNode => {
    if (disabled || !onCreateStandalone || globalPhase !== 'open') return null;
    const kw = lineSearch.trim().toLowerCase();
    const filteredItems = projectItems.filter(
      (i) =>
        !kw ||
        i.code.toLowerCase().includes(kw) ||
        i.name.toLowerCase().includes(kw),
    );
    const showStandaloneControls =
      quickExpanded ||
      Boolean(standaloneDraft.trim()) ||
      Boolean(standaloneInvId) ||
      standaloneItemIds.length > 0 ||
      linePickerOpen;
    return (
      <form className="rd-quick" onSubmit={handleStandaloneSubmit}>
        <div className="rd-quick-row">
          <input
            ref={quickInputRef}
            className="rd-quick-input"
            aria-label="记一条设计院核实或内部决策"
            placeholder="记一条设计院核实或内部决策…"
            value={standaloneDraft}
            disabled={isLocked}
            onFocus={() => setQuickExpanded(true)}
            onChange={(e) => setStandaloneDraft(e.target.value)}
          />
          <button
            type="button"
            className={`rd-btn-subtle rd-quick-opt-btn${showStandaloneControls ? ' is-active' : ''}`}
            aria-expanded={showStandaloneControls}
            onClick={() => setQuickExpanded((v) => !v)}
          >
            {showStandaloneControls ? '收起' : '选项'}
          </button>
          <button
            type="submit"
            className="rd-btn-primary"
            disabled={isLocked || !standaloneDraft.trim()}
          >
            {submitting ? '记下中…' : '记下'}
          </button>
        </div>

        {showStandaloneControls ? (
          <>
            <div className="rd-quick-scope" role="group" aria-label="新增项目待办归属">
              {(
                [
                  ['design_institute', '设计院核实'],
                  ['internal_decision', '内部决策'],
                ] as const
              ).map(([k, label]) => (
                <button
                  key={k}
                  type="button"
                  aria-pressed={quickKind === k}
                  className={`rd-chip-toggle${quickKind === k ? ' is-on' : ''}`}
                  onClick={() => setQuickKind(k)}
                >
                  {label}
                </button>
              ))}
            </div>

            <div className="rd-anchor-selector-row">
              {projectInvitations.length > 0 ? (
                <select
                  className="rd-select rd-select-compact"
                  aria-label="关联报价单（可选）"
                  value={standaloneInvId}
                  disabled={isLocked}
                  onChange={(e) => setStandaloneInvId(e.target.value)}
                >
                  <option value="">不关联报价单（项目级）</option>
                  {projectInvitations.map((inv) => (
                    <option key={inv.invitationId} value={inv.invitationId}>
                      {inv.label}
                    </option>
                  ))}
                </select>
              ) : null}

              <button
                type="button"
                className={`rd-btn-subtle rd-btn-compact${linePickerOpen ? ' is-active' : ''}`}
                disabled={isLocked}
                onClick={() => setLinePickerOpen((v) => !v)}
              >
                <Link2 size={12} />
                <span>
                  {standaloneItemIds.length > 0
                    ? `已关联 ${standaloneItemIds.length} 台设备`
                    : '关联设备（可选）'}
                </span>
              </button>
            </div>

            {linePickerOpen ? (
              <div className="rd-line-picker">
                <div className="rd-line-picker-head">
                  <input
                    type="text"
                    className="rd-quick-input"
                    placeholder="搜编号或设备名…"
                    value={lineSearch}
                    onChange={(e) => setLineSearch(e.target.value)}
                  />
                  <button
                    type="button"
                    className="rd-link-action"
                    onClick={() => {
                      setStandaloneItemIds([]);
                      setLinePickerOpen(false);
                    }}
                  >
                    不关联设备
                  </button>
                </div>
                <div className="rd-line-picker-list">
                  {filteredItems.slice(0, 60).map((it) => {
                    const checked = standaloneItemIds.includes(it.id);
                    return (
                      <label
                        key={it.id}
                        className={`rd-line-option${checked ? ' is-picked' : ''}`}
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() =>
                            setStandaloneItemIds((prev) =>
                              prev.includes(it.id)
                                ? prev.filter((x) => x !== it.id)
                                : [...prev, it.id],
                            )
                          }
                        />
                        <span className="rd-line-opt-code">
                          {shortItemCode(it.code)}
                        </span>
                        <span className="rd-line-opt-name">{it.name}</span>
                      </label>
                    );
                  })}
                  {filteredItems.length === 0 ? (
                    <p className="rd-muted px-2 py-1">未找到匹配设备</p>
                  ) : null}
                </div>
              </div>
            ) : null}
          </>
        ) : null}
      </form>
    );
  };

  const renderAllList = (): React.ReactNode => {
    const stageTasks = sortTasksForWorkbench(
      filteredAllTasks.filter((t: ReviewTask) => taskStage(t) === globalPhase),
    );

    if (busy && allTasks.length === 0) {
      return <p className="rd-muted">正在加载全部待办…</p>;
    }

    const grouped: Array<{ key: string; title: string; tasks: ReviewTask[] }> =
      [];
    const map = new Map<
      string,
      { key: string; title: string; tasks: ReviewTask[] }
    >();
    for (const t of stageTasks) {
      const key = sourceGroupKey(t);
      let entry = map.get(key);
      if (!entry) {
        entry = { key, title: sourceGroupTitle(t), tasks: [] };
        map.set(key, entry);
        grouped.push(entry);
      }
      entry.tasks.push(t);
    }

    const stageMeta = STAGES.find((s) => s.key === globalPhase);

    return (
      <>
        {renderStandaloneQuickForm()}
        {stageTasks.length === 0 ? (
          <p className="rd-muted">{stageMeta?.emptyText ?? '暂无事项'}</p>
        ) : (
          grouped.map((g) => (
            <div key={g.key}>
              <div className="rd-line rd-group-head">
                <button
                  type="button"
                  className="rd-link-action"
                  onClick={() => handleJumpToTask(g.tasks[0])}
                >
                  {g.title}（{g.tasks.length}） ›
                </button>
              </div>
              {g.tasks.map((t: ReviewTask) => renderTaskRow(t, true))}
            </div>
          ))
        )}
      </>
    );
  };

  const renderCurrentList = (): React.ReactNode => {
    const stageTasks = sortTasksForWorkbench(
      tasks.filter((t: ReviewTask) => taskStage(t) === desk.phase),
    );
    const stageMeta = STAGES.find((s) => s.key === desk.phase);

    const supplierPendingVerify = stageTasks.filter(
      (t: ReviewTask) =>
        !isInternalTask(t) && t.status === 'replied_pending_verify',
    );
    const supplierOpen = stageTasks.filter(
      (t: ReviewTask) => !isInternalTask(t) && t.status === 'open',
    );
    const internalActionable = stageTasks.filter((t: ReviewTask) =>
      isInternalTask(t),
    );

    const kw = lineSearch.trim().toLowerCase();
    const filteredQuoteLines = quoteLines.filter(
      (ln) =>
        !kw ||
        ln.code.toLowerCase().includes(kw) ||
        ln.shortCode.toLowerCase().includes(kw) ||
        ln.name.toLowerCase().includes(kw) ||
        ln.spec.toLowerCase().includes(kw),
    );

    const showQuickControls =
      quickExpanded ||
      Boolean(desk.draft.trim()) ||
      desk.pins.length > 0 ||
      Boolean(desk.boundField) ||
      linePickerOpen ||
      desk.lineSelectionManual;

    return (
      <>
        {desk.phase === 'open' && !disabled ? (
          <form className="rd-quick" onSubmit={handleQuickSubmit}>
            <div className="rd-quick-row">
              <input
                ref={quickInputRef}
                className="rd-quick-input"
                aria-label={
                  quickKind === 'supplier'
                    ? '一句话写清要问厂家的问题'
                    : '一句话写清内部核实事项（禁外发）'
                }
                placeholder={
                  quickKind === 'supplier'
                    ? '一句话写清要问厂家的问题…'
                    : quickKind === 'design_institute'
                      ? '写清需设计院复核的问题（禁外发）…'
                      : '写清需我方内部拍板的事项（禁外发）…'
                }
                value={desk.draft}
                disabled={isLocked}
                onFocus={() => setQuickExpanded(true)}
                onChange={(e: React.ChangeEvent<HTMLInputElement>) =>
                  setDesk((prev: ScopeDraftState) => ({
                    ...prev,
                    draft: e.target.value,
                    ...(!e.target.value
                      ? {
                          suggestionId: undefined,
                          boundField: null,
                          pins: [],
                          lastSeedText: '',
                        }
                      : {}),
                  }))
                }
              />
              <button
                type="button"
                className={`rd-btn-subtle rd-quick-opt-btn${showQuickControls ? ' is-active' : ''}`}
                aria-expanded={showQuickControls}
                title="展开或收起归属、关联设备与原件出处选项"
                onClick={() => setQuickExpanded((v) => !v)}
              >
                {showQuickControls ? '收起' : '选项'}
              </button>
              <button
                type="submit"
                className="rd-btn-primary"
                disabled={isLocked || !desk.draft.trim()}
              >
                {submitting ? '记下中…' : '记下'}
              </button>
            </div>

            {showQuickControls ? (
              <>
                <div
                  className="rd-quick-scope"
                  role="group"
                  aria-label="新增待办归属"
                >
                  {(
                    [
                      ['supplier', '问厂家'],
                      ['design_institute', '设计院核实'],
                      ['internal_decision', '内部决策'],
                    ] as const
                  ).map(([k, label]) => (
                    <button
                      key={k}
                      type="button"
                      aria-pressed={quickKind === k}
                      className={`rd-chip-toggle${quickKind === k ? ' is-on' : ''}`}
                      onClick={() => setQuickKind(k)}
                    >
                      {label}
                    </button>
                  ))}
                </div>

                {/* Target equipment + citation source anchor row (works for ALL 3 kinds!) */}
                <div className="rd-anchor-selector-row">
                  {quoteLines.length > 0 ? (
                    <button
                      type="button"
                      className={`rd-btn-subtle rd-btn-compact${linePickerOpen ? ' is-active' : ''}`}
                      disabled={isLocked}
                      aria-expanded={linePickerOpen}
                      onClick={() => setLinePickerOpen((v) => !v)}
                    >
                      <Link2 size={12} />
                      <span>
                        {validSelectedLineIds.length === 0
                          ? '整单（不挂设备）'
                          : validSelectedLineIds.length === 1
                            ? `关联：${quoteLineMap.get(validSelectedLineIds[0])?.shortCode || quoteLineMap.get(validSelectedLineIds[0])?.name || '设备'}`
                            : `已关联 ${validSelectedLineIds.length} 台设备`}
                      </span>
                    </button>
                  ) : (
                    <span className="rd-pill is-scope">本轮整单</span>
                  )}

                  <button
                    type="button"
                    className="rd-btn-subtle rd-btn-compact"
                    disabled={isLocked}
                    onClick={handlePickPin}
                  >
                    <Paperclip size={12} />
                    <span>选原件出处</span>
                  </button>
                </div>

                {linePickerOpen && quoteLines.length > 0 ? (
                  <div className="rd-line-picker">
                    <div className="rd-line-picker-head">
                      <input
                        type="text"
                        className="rd-quick-input"
                        placeholder="按编号/名称/型号搜本报价单设备…"
                        value={lineSearch}
                        onChange={(e) => setLineSearch(e.target.value)}
                      />
                      <button
                        type="button"
                        className="rd-link-action"
                        onClick={() => {
                          setDesk((prev) => ({
                            ...prev,
                            lineSelectionManual: true,
                            selectedLineIds: [],
                          }));
                          setLinePickerOpen(false);
                        }}
                      >
                        整单/不关联
                      </button>
                    </div>
                    <div className="rd-line-picker-list">
                      {filteredQuoteLines.map((ln) => {
                        const checked = validSelectedLineIds.includes(ln.id);
                        return (
                          <label
                            key={ln.id}
                            className={`rd-line-option${checked ? ' is-picked' : ''}`}
                          >
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={() => toggleDraftLineId(ln.id)}
                            />
                            <span className="rd-line-opt-code">
                              {ln.shortCode || `L${ln.lineNo}`}
                            </span>
                            <span className="rd-line-opt-name">
                              {ln.name}
                              {ln.spec ? ` · ${ln.spec}` : ''}
                            </span>
                          </label>
                        );
                      })}
                      {filteredQuoteLines.length === 0 ? (
                        <p className="rd-muted px-2 py-1">本报价单无匹配设备</p>
                      ) : null}
                    </div>
                  </div>
                ) : null}

                {/* Selected equipment chips + source pins */}
                {validSelectedLineIds.length > 0 ||
                desk.pins.length > 0 ||
                desk.boundField ? (
                  <div className="rd-pinbar">
                    {validSelectedLineIds.map((lid) => {
                      const ln = quoteLineMap.get(lid);
                      if (!ln) return null;
                      return (
                        <span key={lid} className="rd-pin-item is-device-chip">
                          <span className="rd-tag">
                            {ln.shortCode || `L${ln.lineNo}`}
                            {ln.name ? ` ${ln.name}` : ''}
                          </span>
                          <button
                            type="button"
                            className="rd-remove"
                            aria-label={`取消关联 ${ln.shortCode || ln.name}`}
                            disabled={isLocked}
                            onClick={() => toggleDraftLineId(lid)}
                          >
                            ×
                          </button>
                        </span>
                      );
                    })}

                    {desk.pins.map((pin: ReviewPin, idx: number) => (
                      <span
                        key={`${pin.documentId}-${pin.page}-${idx}`}
                        className="rd-pin-item"
                      >
                        <button
                          type="button"
                          className="review-citation"
                          onClick={() => onView(pin)}
                        >
                          {formatPinLabel(pin, docMap)}
                        </button>
                        <button
                          type="button"
                          className="rd-remove"
                          aria-label="移除出处"
                          disabled={isLocked}
                          onClick={() =>
                            setDesk((prev: ScopeDraftState) => ({
                              ...prev,
                              pins: prev.pins.filter(
                                (_: ReviewPin, i: number) => i !== idx,
                              ),
                            }))
                          }
                        >
                          ×
                        </button>
                      </span>
                    ))}

                    {desk.boundField ? (
                      <span className="rd-pin-item">
                        <span className="rd-tag">{desk.boundField.label}</span>
                        <button
                          type="button"
                          className="rd-remove"
                          aria-label="取消关联字段"
                          disabled={isLocked}
                          onClick={() =>
                            setDesk((prev: ScopeDraftState) => ({
                              ...prev,
                              boundField: null,
                              suggestionId: undefined,
                            }))
                          }
                        >
                          ×
                        </button>
                      </span>
                    ) : null}
                  </div>
                ) : null}
              </>
            ) : null}
          </form>
        ) : null}

        {!allView && desk.phase === 'open' && listChangeImpacts.length > 0 && (
          <ListChangeActions
            key={JSON.stringify([scopeKey, props.invitationLock, listChangeImpacts.map((it) =>
              [it.projectItemId, it.currentRevisionId, it.accepted, it.requoteSent, it.changeType]), groups.suggested])}
            items={listChangeImpacts} groups={groups} disabled={disabled} busy={isLocked}
            accept={onAcceptListChange} revoke={onRevokeListChange} locate={onLocateItemCode}
            focusId={props.intent?.action === 'changes' ? props.intent.id : undefined}
            jump={(task) => {
              setDesk((prev) => ({ ...prev, phase: taskStage(task) }));
              setExpandedIds((prev) => ({ ...prev, [task.id]: true }));
              setLitTaskId(task.id);
              requestAnimationFrame(() => deskRef.current?.querySelector(`[data-task-row="${task.id}"]`)?.scrollIntoView({ block: 'center' }));
            }}
            merge={async (selected) => {
              if (isLocked || !selected.length) return;
              // 0056 对同次询价只允许一条未发的重报待办，不能将其他方案的设备并到旧问题上。
              if (tasks.some((t) => t.status === 'open' && t.context?.listChangeRequote)) {
                toast.info('本轮还有一条未发的清单重报待办，请先处理，再并入其他设备。');
                return;
              }
              setSubmitting(true);
              try {
                await onCreate(buildListChangeRequoteQuestion(selected, activeListVersionNo), [], undefined, undefined, {
                  scopeKind: 'supplier', itemIds: selected.map((it) => it.projectItemId), listChangeRequote: true,
                });
                toast.success('已并入下方待澄清列表');
              } catch {
                // 保存错误已由工作区提示，保留当前选择。
              } finally {
                setSubmitting(false);
              }
            }}
          />
        )}

        {stageTasks.length === 0 ? (
          !(desk.phase === 'open' && (groups.covered.size || groups.accepted.length || groups.pending.length)) && <p className="rd-muted">{stageMeta?.emptyText ?? '暂无事项'}</p>
        ) : desk.phase === 'open' ? (
          <>
            {supplierPendingVerify.length > 0 ? (
              <div>
                <div className="rd-line rd-group-head">
                  <b>已收回复 · 待复核（{supplierPendingVerify.length}）</b>
                </div>
                {supplierPendingVerify.map((t: ReviewTask) =>
                  renderTaskRow(t, false),
                )}
              </div>
            ) : null}

            {supplierOpen.length > 0 ? (
              <div>
                <div className="rd-line rd-group-head">
                  <b className="task-owner" data-owner="supplier">
                    向厂家澄清（{supplierOpen.length}）
                  </b>
                  {!disabled && supplierOpen.length > 1 ? (
                    <button
                      type="button"
                      className="rd-link-action"
                      onClick={() => {
                        const allIds = supplierOpen.map(
                          (t: ReviewTask) => t.id,
                        );
                        const allPicked = allIds.every((id: string) =>
                          desk.select.includes(id),
                        );
                        setDesk((prev: ScopeDraftState) => ({
                          ...prev,
                          selectCustomized: true,
                          select: allPicked ? [] : allIds,
                        }));
                      }}
                    >
                      {supplierOpen.every((t: ReviewTask) =>
                        desk.select.includes(t.id),
                      )
                        ? '取消全选'
                        : '全选可外发'}
                    </button>
                  ) : null}
                </div>
                {supplierOpen.map((t: ReviewTask) => renderTaskRow(t, false))}
              </div>
            ) : null}

            {internalActionable.length > 0 ? (
              <div>
                <div className="rd-internal-head">
                  <b className="task-owner" data-owner="internal">
                    我方核实（{internalActionable.length}）
                  </b>
                  <span className="rd-muted">仅内部 · 禁外发</span>
                </div>
                {internalActionable.map((t: ReviewTask) =>
                  renderTaskRow(t, false),
                )}
              </div>
            ) : null}
          </>
        ) : desk.phase === 'sent' ? (
          <>
            {sentGroups.groups.filter(g=>g.tasks.some(t=>t.status==='sent')).map((group: ClarifyGroup) => {
              const hasSent = group.tasks.some(
                (t: ReviewTask) => (t.status === 'sent' || t.status === 'replied_pending_verify'),
              );
              const hasInboundReply = exchanges.some(
                (c: CorrespondenceDto) =>
                  c.direction === 'inbound' &&
                  c.requestId === group.corr.id &&
                  c.deliveryStatus === 'received',
              );
              const canUndoGroup =
                !disabled && !props.historyLocked &&
                !hasInboundReply &&
                group.tasks.length > 0 &&
                group.tasks.every((t: ReviewTask) => t.status === 'sent');
              return (
                <div key={group.corr.id}>
                  <div className="rd-line rd-group-head">
                    <b>
                      第 {group.num} 次澄清 · {channelLabel(group.corr.channel)}
                    </b>
                    {!disabled && hasSent ? (
                      <div className="flex items-center gap-1.5">
                        {canUndoGroup ? (
                          <button
                            type="button"
                            className="rd-link-action text-m-danger"
                            disabled={isLocked}
                            title="回函前可整轮撤销，所含偏差全部解锁退回待处理"
                            onClick={() => void handleUndoOutbound(group.corr.id)}
                          >
                            撤销澄清
                          </button>
                        ) : null}
                        {onOpenEpisode && <button type="button" className="rd-link-action" disabled={isLocked}
                          onClick={()=>onOpenEpisode(group.corr.id)}>查看回合</button>}
                        <button
                          type="button"
                          className="rd-btn-subtle rd-btn-compact"
                          disabled={isLocked}
                          onClick={() => handleOpenReply(group)}
                        >
                          登记收件
                        </button>
                      </div>
                    ) : null}
                  </div>
                  <details className="rd-details">
                    <summary>查看沟通内容与附件</summary>
                    <div className="rd-details-body">
                      <div>{group.corr.summary}</div>
                      {renderProofLinks(group.corr.documentIds)}
                    </div>
                  </details>
                  {group.tasks.map((t: ReviewTask) => renderTaskRow(t, false))}
                </div>
              );
            })}

            {sentGroups.ungrouped.length > 0 ? (
              <div>
                <div className="rd-line rd-group-head">
                  <b>已发待回</b>
                </div>
                {sentGroups.ungrouped.map((t: ReviewTask) =>
                  renderTaskRow(t, false),
                )}
              </div>
            ) : null}
          </>
        ) : (
          stageTasks.map((t: ReviewTask) => renderTaskRow(t, false))
        )}
      </>
    );
  };

  const renderComposeView = (): React.ReactNode => {
    const channel: ClarifyChannel = desk.composeChannel || 'wechat';
    return (
      <div
        onPaste={(e: React.ClipboardEvent) =>
          handlePasteFiles('compose', channel, e)
        }
      >
        <b className="rd-section-title">
          发起沟通 / 澄清 · 已选 {chosenOpenTasks.length} /{' '}
          {selectableOpenTasks.length} 项
        </b>

        {/* Three-channel visual switcher */}
        <div
          className="rd-channel-grid"
          role="radiogroup"
          aria-label="选择沟通方式"
        >
          {CHANNEL_META.map((opt) => {
            const Icon = opt.icon;
            const active = channel === opt.value;
            return (
              <button
                key={opt.value}
                type="button"
                role="radio"
                aria-checked={active}
                disabled={isLocked}
                className={`rd-channel-card${active ? ' is-on' : ''}`}
                onClick={() => handleComposeChannelChange(opt.value)}
              >
                <div className="rd-channel-card-top">
                  <Icon size={14} />
                  <span>{opt.label}</span>
                </div>
                <span className="rd-channel-card-hint">{opt.hint}</span>
              </button>
            );
          })}
        </div>

        {!disabled && options.length > 0 && (
          <fieldset className="rounded-md border border-slate-200 p-2 text-[13px]">
            <legend className="px-1 font-medium text-slate-700">本次同时向厂家发出更新后的设备要求</legend>
            {options.map(({ code, revisionNo, update }) => (
              <label key={update.projectItemId} className="flex min-h-8 cursor-pointer items-center gap-2 tabular-nums">
                <input type="checkbox" disabled={isLocked} checked={scopeIds.includes(update.projectItemId)}
                  onChange={(e) => setScopeChoice({ signature: scopeSignature, ids: e.target.checked
                    ? [...scopeIds, update.projectItemId] : scopeIds.filter((id) => id !== update.projectItemId) })} />
                {code} · R{revisionNo}
              </label>
            ))}
            <p className="text-xs text-slate-500">只勾选本次实际发出的设备。不勾选则保留原询价范围。</p>
          </fieldset>
        )}

        {/* Context-aware helper actions */}
        <div className="rd-compose-tools">
          <button
            type="button"
            className="rd-btn-subtle rd-btn-compact"
            onClick={() => void handleCopyOutbound(chosenOpenTasks)}
          >
            <Copy size={12} />
            <span>
              {channel === 'phone'
                ? '复制问询提纲'
                : channel === 'wechat'
                  ? '复制微信文字'
                  : '复制纯文本'}
            </span>
          </button>
          {channel === 'letter' && projectId ? (
            <>
              <button
                type="button"
                className="rd-btn-subtle rd-btn-compact"
                disabled={isLocked || Boolean(exportingFormat)}
                onClick={() => void handleExportLetter(chosenOpenTasks, 'docx')}
              >
                <Download size={12} />
                <span>{exportingFormat === 'docx' ? '生成中…' : '下载 Word'}</span>
              </button>
              <button
                type="button"
                className="rd-btn-subtle rd-btn-compact"
                disabled={isLocked || Boolean(exportingFormat)}
                onClick={() => void handleExportLetter(chosenOpenTasks, 'pdf')}
              >
                <Download size={12} />
                <span>{exportingFormat === 'pdf' ? '生成中…' : '下载 PDF'}</span>
              </button>
            </>
          ) : null}
        </div>
        <p className="rd-sub-note">
          {channel === 'phone'
            ? '记录本次电话沟通的问题与要点；截图或纪要附件选填。'
            : channel === 'wechat'
              ? '复制文字贴微信发出后即可登记；聊天截图或附件选填（可直接 Ctrl+V 粘贴）。'
              : '正式发出后请上传实际发出的澄清函附件再登记。'}
        </p>

        {chosenOpenTasks.length === 0 ? (
          <p className="rd-muted">请至少勾选一条待办问题。</p>
        ) : null}

        <div className="rd-letter-list">
          {selectableOpenTasks.map((t, idx) => {
            const included = desk.select.includes(t.id);
            return (
              <div key={t.id} className="rd-letter-item">
                <input
                  type="checkbox"
                  checked={included}
                  disabled={isLocked}
                  aria-label={'纳入本次沟通 ' + taskTitleText(t)}
                  onChange={(e) => handleToggleSelect(t.id, e.target.checked)}
                />
                <details>
                  <summary>
                    {idx + 1}. {taskScopeDisplay(t).short} · {taskTitleText(t)}
                  </summary>
                  {t.context?.response && (
                    <p className="rd-muted">{t.context.response}</p>
                  )}
                  {getTaskPins(t, docMap).map((pin, i) => (
                    <button
                      key={i}
                      className="review-citation"
                      type="button"
                      onClick={() => onView(pin)}
                    >
                      {formatPinLabel(pin, docMap)}
                    </button>
                  ))}
                  <textarea
                    className="rd-textarea"
                    rows={3}
                    aria-label={'对外问句 ' + (idx + 1)}
                    disabled={!included || isLocked}
                    value={desk.notes[t.id] ?? t.question}
                    onChange={(e) => {
                      const val = e.target.value;
                      setFormError('');
                      setDesk((prev) => ({
                        ...prev,
                        notes: { ...prev.notes, [t.id]: val },
                      }));
                    }}
                  />
                </details>
              </div>
            );
          })}
        </div>

        {/* Attachment upload for ALL 3 channels (optional for phone/wechat, required for letter) */}
        <label className="rd-upload">
          <span className="rd-upload-title">
            <Upload size={12} />
            {channel === 'letter'
              ? '实际发出的澄清函附件（必填 · PDF / Word / 扫描件）'
              : channel === 'wechat'
                ? '微信截图或附件（选填 · 可直接 Ctrl+V 粘贴或上传图/PDF/Word）'
                : '电话纪要截图或附件（选填 · 支持图片/PDF/Word）'}
          </span>
          <input
            type="file"
            multiple
            disabled={isLocked}
            accept={ACCEPTED_FILES}
            onChange={(e: React.ChangeEvent<HTMLInputElement>) => {
              if (e.target.files) {
                appendFilesFor('compose', e.target.files);
              }
              e.target.value = '';
            }}
          />
        </label>
        {composeFiles.length > 0 ? (
          <div className="rd-file-list">
            {composeFiles.map((file: File, idx: number) => (
              <div
                key={`${file.name}-${file.size}-${idx}`}
                className="rd-file-item"
              >
                <span className="rd-file-name">
                  {file.name}
                  {file.size ? `（${formatFileSize(file.size)}）` : ''}
                </span>
                <button
                  type="button"
                  className="rd-link-action"
                  disabled={isLocked}
                  onClick={() =>
                    setComposeFiles((prev: File[]) =>
                      prev.filter((_: File, i: number) => i !== idx),
                    )
                  }
                >
                  移除
                </button>
              </div>
            ))}
          </div>
        ) : null}

        {formError ? <p className="rd-error">{formError}</p> : null}
      </div>
    );
  };

  const renderReplyView = (): React.ReactNode => {
    const group = sentGroups.groups.find(
      (g: ClarifyGroup) => g.corr.id === desk.focusId,
    );
    if (!group) {
      return (
        <div>
          <b className="rd-section-title">登记收件</b>
          <p className="rd-muted">该次澄清已无等待回复的事项。</p>
        </div>
      );
    }

    const sentRows = group.tasks.filter((t: ReviewTask) => (t.status === 'sent' || t.status === 'replied_pending_verify'));
    const channel = desk.replyChannel;

    return (
      <div
        onPaste={(e: React.ClipboardEvent) =>
          handlePasteFiles('reply', channel, e)
        }
      >
        <div className="rd-line">
          <b className="rd-section-title">登记收件 · 第 {group.num} 次澄清</b>
        </div>
        <p className="rd-sub-note">
          勾选本次收到答复的待办。修正版请随本次回件上传，登记后在对应回合录新版。
        </p>

        {sentRows.map((t: ReviewTask) => (
          <div key={t.id} className="rd-row">
            <input
              type="checkbox"
              aria-label={`本次收到回复：${taskTitleText(t).slice(0, 24)}`}
              checked={desk.answer.includes(t.id)}
              disabled={isLocked}
              onChange={(e: React.ChangeEvent<HTMLInputElement>) =>
                handleToggleAnswer(t.id, e.target.checked)
              }
            />
            <div className="rd-row-body">
              <div className="rd-row-title">{taskTitleText(t)}</div>
              {t.context?.guidance ? (
                <small className="rd-small-block">建议处置：{t.context.guidance}</small>
              ) : null}
            </div>
          </div>
        ))}

        <div
          className="rd-channel-grid"
          role="radiogroup"
          aria-label="选择收件方式"
        >
          {CHANNEL_META.map((opt) => {
            const Icon = opt.icon;
            const active = channel === opt.value;
            return (
              <button
                key={opt.value}
                type="button"
                role="radio"
                aria-checked={active}
                disabled={isLocked}
                className={`rd-channel-card${active ? ' is-on' : ''}`}
                onClick={() => handleReplyChannelChange(opt.value)}
              >
                <div className="rd-channel-card-top">
                  <Icon size={14} />
                  <span>
                    {opt.value === 'letter' ? '书面回函' : opt.label}
                  </span>
                </div>
                <span className="rd-channel-card-hint">{opt.hint}</span>
              </button>
            );
          })}
        </div>

        <label className="rd-field-label">
          {channel === 'letter'
            ? '答复说明（选填）'
            : '厂家答复要点（无附件时必填）'}
          <textarea
            className="rd-textarea"
            rows={2}
            disabled={isLocked}
            placeholder={
              channel === 'phone'
                ? '记下厂家电话答复的关键结论…'
                : channel === 'wechat'
                  ? '简述微信答复结论（可直接 Ctrl+V 粘贴回复截图）…'
                  : '补充本次回件要点（选填）…'
            }
            value={desk.replySummary}
            onChange={(e: React.ChangeEvent<HTMLTextAreaElement>) => {
              setFormError('');
              setDesk((prev: ScopeDraftState) => ({
                ...prev,
                replySummary: e.target.value,
              }));
            }}
          />
        </label>

        <label className="rd-upload">
          <span className="rd-upload-title">
            <Upload size={12} />
            {channel === 'letter'
              ? '书面回件 / 修订件（必填 · PDF / Word / 图片）'
              : channel === 'wechat'
                ? '微信回复截图或修订件（选填 · 支持 Ctrl+V 粘贴及 PDF/Word）'
                : '附纪要或修订件（选填 · 支持图片/PDF/Word）'}
          </span>
          <input
            type="file"
            multiple
            disabled={isLocked}
            accept={ACCEPTED_FILES}
            onChange={(e: React.ChangeEvent<HTMLInputElement>) => {
              if (e.target.files) {
                appendFilesFor('reply', e.target.files);
              }
              e.target.value = '';
            }}
          />
        </label>

        {replyFiles.length > 0 ? (
          <div className="rd-file-list">
            {replyFiles.map((file: File, idx: number) => (
              <div
                key={`${file.name}-${file.size}-${idx}`}
                className="rd-file-item"
              >
                <span className="rd-file-name">
                  {file.name}
                  {file.size ? `（${formatFileSize(file.size)}）` : ''}
                </span>
                <button
                  type="button"
                  className="rd-link-action"
                  disabled={isLocked}
                  onClick={() =>
                    setReplyFiles((prev: File[]) =>
                      prev.filter((_: File, i: number) => i !== idx),
                    )
                  }
                >
                  移除
                </button>
              </div>
            ))}
          </div>
        ) : null}

        {formError ? <p className="rd-error">{formError}</p> : null}
      </div>
    );
  };

  const renderVerifyView = (): React.ReactNode => {
    const targets = tasks.filter(
      (t: ReviewTask) => desk.verifyIds.includes(t.id) && canVerifyTask(t),
    );
    if (targets.length === 0) {
      return (
        <div>
          <b className="rd-section-title">记录结论</b>
          <p className="rd-muted">未找到可处理的待办，请返回列表。</p>
        </div>
      );
    }
    const currentDecisionMeta = VERIFY_DECISIONS.find(
      (d) => d.value === desk.verifyDecision,
    );

    return (
      <div>
        <b className="rd-section-title">
          记录结论{targets.length > 1 ? ` · ${targets.length} 项` : ''}
        </b>
        {targets.map((t: ReviewTask) => (
          <p key={t.id} className="rd-sub-note">
            [{taskScopeDisplay(t).short}] {taskTitleText(t)}
          </p>
        ))}

        <label className="rd-field-label">
          处理结果
          <select
            className="rd-select"
            value={desk.verifyDecision}
            disabled={isLocked}
            onChange={(e) => {
              const value = e.target.value;
              if (value === 'end') {
                handleOpenEnd(targets[0].id);
                return;
              }
              if (isValidVerifyDecision(value)) {
                setFormError('');
                setDesk((prev) => ({ ...prev, verifyDecision: value }));
              }
            }}
          >
            <option disabled value="">
              请选择处理结果
            </option>
            {VERIFY_DECISIONS.filter(
              (opt) =>
                opt.value !== 'revise' ||
                targets.every((t) => !isInternalTask(t) && t.status !== 'open'),
            ).map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
            {targets.length === 1 && (
              <option value="end">停止跟进，保留选用限制</option>
            )}
          </select>
        </label>
        {currentDecisionMeta && (
          <p className="rd-sub-note">{currentDecisionMeta.effect}</p>
        )}

        <label className="rd-field-label">
          结论与依据（必填）
          <textarea
            ref={verifySummaryRef}
            className="rd-textarea"
            rows={3}
            disabled={isLocked}
            placeholder={currentDecisionMeta?.placeholder ?? '填写处理依据'}
            value={desk.verifySummary}
            onChange={(e: React.ChangeEvent<HTMLTextAreaElement>) => {
              setFormError('');
              setDesk((prev: ScopeDraftState) => ({
                ...prev,
                verifySummary: e.target.value,
              }));
            }}
          />
        </label>

        {formError ? <p className="rd-error">{formError}</p> : null}
      </div>
    );
  };

  const renderEndView = (): React.ReactNode => {
    const target = tasks.find((t: ReviewTask) => t.id === desk.focusId);
    if (!target) {
      return (
        <div>
          <b className="rd-section-title">手动结束</b>
          <p className="rd-muted">未找到该条待办，请返回列表。</p>
        </div>
      );
    }
    return (
      <div>
        <b className="rd-section-title">手动结束</b>
        <p className="rd-sub-note">{taskTitleText(target)}</p>
        <textarea
          ref={endReasonRef}
          className="rd-textarea"
          aria-label="结束理由"
          placeholder="写明结束理由（放弃跟进不会让不合格报价恢复可选）"
          rows={3}
          disabled={isLocked}
          value={desk.endReason}
          onChange={(e: React.ChangeEvent<HTMLTextAreaElement>) => {
            setFormError('');
            setDesk((prev: ScopeDraftState) => ({
              ...prev,
              endReason: e.target.value,
            }));
          }}
        />
        {formError ? <p className="rd-error">{formError}</p> : null}
      </div>
    );
  };

  const renderFooter = (): React.ReactNode => {
    if (allView) return null;

    if (desk.mode === 'list') {
      if (
        desk.phase === 'open' &&
        selectableOpenTasks.length > 0 &&
        !disabled
      ) {
        const noChoice = isLocked || chosenOpenTasks.length === 0;
        return (
          <footer className="rd-footer rd-footer-stacked">
            <div className="rd-footer-meta">
              {tasks.some(
                (t) => isInternalTask(t) && taskStage(t) === 'open',
              ) && (
                <button
                  type="button"
                  className="task-owner rd-jump"
                  data-owner="internal"
                  onClick={() =>
                    contentRef.current
                      ?.querySelector('.rd-internal-head')
                      ?.scrollIntoView({ block: 'start' })
                  }
                >
                  我方核实{' '}
                  {
                    tasks.filter(
                      (t) => isInternalTask(t) && taskStage(t) === 'open',
                    ).length
                  }
                </button>
              )}
              <button
                type="button"
                className="task-owner rd-jump"
                data-owner="supplier"
                onClick={() =>
                  contentRef.current
                    ?.querySelector('.rd-group-head:has([data-owner="supplier"])')
                    ?.scrollIntoView({ block: 'start' })
                }
              >
                已选对外 {chosenOpenTasks.length} / {selectableOpenTasks.length}
              </button>
            </div>
            <div className="rd-footer-channels">
              <button
                type="button"
                className="rd-btn-subtle"
                disabled={noChoice}
                onClick={() => openComposeWithChannel('phone')}
              >
                <Phone size={13} />
                <span>电话沟通</span>
              </button>
              <button
                type="button"
                className="rd-btn-subtle"
                disabled={noChoice}
                onClick={() => openComposeWithChannel('wechat')}
              >
                <MessageCircle size={13} />
                <span>微信沟通</span>
              </button>
              <button
                type="button"
                className="rd-btn-primary"
                disabled={noChoice}
                onClick={() => openComposeWithChannel('letter')}
              >
                <FileText size={13} />
                <span>正式澄清函</span>
              </button>
            </div>
          </footer>
        );
      }
      if (desk.phase === 'done' && lastUndoableReceipt && !disabled && !props.historyLocked) {
        return (
          <footer className="rd-footer">
            <button
              type="button"
              className="rd-link-action"
              disabled={isLocked}
              onClick={handleUndoReceipt}
            >
              {submitting ? '撤回中…' : '撤回上次误收'}
            </button>
          </footer>
        );
      }
      return null;
    }

    if (desk.mode === 'compose') {
      const ch = desk.composeChannel || 'wechat';
      const needsProof = ch === 'letter' && composeFiles.length === 0;
      const submitLabel = submitting
        ? '提交中…'
        : ch === 'phone'
          ? '登记已电话沟通'
          : ch === 'wechat'
            ? '登记已微信沟通'
            : '上传附件并登记已发函';
      return (
        <footer className="rd-footer">
          <button
            type="button"
            className="rd-link-action"
            disabled={submitting}
            onClick={handleBackToList}
          >
            返回待办
          </button>
          <button
            type="button"
            className="rd-btn-primary"
            disabled={isLocked || chosenOpenTasks.length === 0 || needsProof}
            onClick={handleSendClarification}
          >
            {submitLabel}
          </button>
        </footer>
      );
    }

    if (desk.mode === 'reply') {
      const group = sentGroups.groups.find(
        (g: ClarifyGroup) => g.corr.id === desk.focusId,
      );
      const validAnswerCount = group
        ? group.tasks.filter(
            (t: ReviewTask) =>
              (t.status === 'sent' || t.status === 'replied_pending_verify') && desk.answer.includes(t.id),
          ).length
        : 0;
      const missingChannelInput =
        (desk.replyChannel === 'letter' && replyFiles.length === 0) ||
        (desk.replyChannel === 'phone' && !desk.replySummary.trim()) ||
        (desk.replyChannel === 'wechat' &&
          !desk.replySummary.trim() &&
          replyFiles.length === 0);
      const replyBlocked =
        isLocked || validAnswerCount === 0 || missingChannelInput;

      return (
        <footer className="rd-footer rd-footer-wrap">
          <button
            type="button"
            className="rd-link-action"
            disabled={submitting}
            onClick={handleBackToList}
          >
            返回
          </button>
          <button
            type="button"
            className="rd-btn-primary"
            disabled={replyBlocked}
            onClick={() => void handleConfirmReply('pending')}
          >
            先收件，待复核
          </button>
          <button
            type="button"
            className="rd-link-action"
            disabled={replyBlocked}
            onClick={() => void handleConfirmReply('satisfied')}
          >
            {submitting
              ? '提交中…'
              : `已核实，收件并办结 ${validAnswerCount} 项`}
          </button>
        </footer>
      );
    }

    if (desk.mode === 'verify') {
      return (
        <footer className="rd-footer">
          <button
            type="button"
            className="rd-link-action"
            disabled={submitting}
            onClick={handleBackToList}
          >
            返回
          </button>
          <button
            type="button"
            className="rd-btn-primary"
            disabled={
              isLocked || !desk.verifyDecision || !desk.verifySummary.trim()
            }
            onClick={() => void handleConfirmVerify()}
          >
            {submitting ? '提交中…' : '保存结论'}
          </button>
        </footer>
      );
    }

    return (
      <footer className="rd-footer">
        <button
          type="button"
          className="rd-link-action"
          disabled={submitting}
          onClick={handleBackToList}
        >
          返回
        </button>
        <button
          type="button"
          className="rd-btn-primary"
          disabled={isLocked || !desk.endReason.trim()}
          onClick={handleConfirmEnd}
        >
          {submitting ? '提交中…' : '确认结束'}
        </button>
      </footer>
    );
  };

  if (typeof document === 'undefined' || !open) return null;

  const isListMode = disabled || allView || desk.mode === 'list';

  const floatingStyle: React.CSSProperties | undefined =
    open && isFloating
      ? {
          left: `${floatRect.x}px`,
          top: `${floatRect.y}px`,
          width: `${floatRect.width}px`,
          height: `${floatRect.height}px`,
        }
      : undefined;

  const content = (
    <aside
      ref={deskRef}
      className={`rd-desk${isFloating ? ' is-floating' : ''}${dragActive ? ' is-dragging' : ''}`}
      style={floatingStyle}
      data-scope-key={scopeKey}
      data-display-mode={isFloating ? 'floating' : 'docked'}
      data-floating-overlay={open ? 'open' : undefined}
    >
      {open && (
        <div
          className="rd-floater"
          data-mode={isListMode ? 'list' : desk.mode}
          role="region"
          aria-label="待办"
        >
          <header
            className={`rd-header${isFloating ? ' is-draggable' : ''}`}
            onPointerDown={handleHeaderPointerDown}
            onPointerMove={handleFloatPointerMove}
            onPointerUp={handleFloatPointerUp}
            onPointerCancel={handleFloatPointerUp}
          >
            <div className="min-w-0 flex-1 space-y-1">
              <div className="flex items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-1.5">
                  {isFloating ? (
                    <GripHorizontal
                      size={14}
                      className="shrink-0 text-slate-400"
                      aria-hidden="true"
                    />
                  ) : null}
                  {defaultAllView ? (
                    <span className="rd-global-badge">
                      本项目待办 {allActiveCount}
                    </span>
                  ) : (
                    <div className="rd-seg" role="tablist" aria-label="待办范围">
                      <button
                        type="button"
                        role="tab"
                        aria-selected={!allView}
                        className={`rd-seg-btn${!allView ? ' is-on' : ''}`}
                        onClick={handleSwitchCurrent}
                      >
                        本轮 {currentActiveCount}
                      </button>
                      <button
                        type="button"
                        role="tab"
                        aria-selected={allView}
                        className={`rd-seg-btn${allView ? ' is-on' : ''}`}
                        onClick={handleSwitchAll}
                      >
                        {allLoaded || allTasks.length > 0
                          ? `本项目 ${allActiveCount}`
                          : '本项目'}
                      </button>
                    </div>
                  )}
                </div>

                <div className="flex shrink-0 items-center gap-1">
                  {!isFloatingNarrow && !props.host ? (
                    <button
                      type="button"
                      className="rd-btn-subtle rd-close-btn"
                      aria-label={
                        isFloating ? '切换为右侧停靠抽屉' : '切换为自由拖拽浮窗'
                      }
                      title={
                        isFloating
                          ? '停靠回右侧边栏'
                          : '切为自由浮窗（可拖拽移动、不挤压报价单）'
                      }
                      onClick={toggleDisplayMode}
                    >
                      {isFloating ? (
                        <PanelRight size={14} />
                      ) : (
                        <PictureInPicture2 size={14} />
                      )}
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="rd-btn-subtle rd-close-btn"
                    aria-label="关闭待办"
                    title="关闭待办侧栏（Esc）"
                    onClick={handleToggleOpen}
                  >
                    <X size={15} />
                  </button>
                </div>
              </div>
              <div className="rd-ctx-inline">
                <span
                  className="rd-ctx-title"
                  title={allView ? '本项目 · 全部待办' : title}
                >
                  {allView ? '本项目 · 全部厂家与独立事项' : title}
                </span>
                {allView ? (
                  <select
                    className="rd-select"
                    aria-label="按厂家筛选"
                    value={filterVendor}
                    onChange={(e: React.ChangeEvent<HTMLSelectElement>) =>
                      setFilterVendor(e.target.value)
                    }
                  >
                    <option value="">所有厂家</option>
                    {vendorNames.map((vendor: string) => (
                      <option key={vendor} value={vendor}>
                        {vendor}
                      </option>
                    ))}
                  </select>
                ) : null}
              </div>
            </div>
          </header>

          {isListMode ? (
            <div className="rd-stages" role="tablist" aria-label="待办阶段">
              {STAGES.map((stage) => (
                <button
                  key={stage.key}
                  type="button"
                  role="tab"
                  aria-selected={activeStage === stage.key}
                  className={`rd-stage${activeStage === stage.key ? ' is-on' : ''}`}
                  onClick={() => {
                    setFormError('');
                    if (allView) {
                      setGlobalPhase(stage.key);
                    } else {
                      setDesk((prev: ScopeDraftState) => ({
                        ...prev,
                        phase: stage.key,
                      }));
                    }
                  }}
                >
                  {stage.label} {stageCounts[stage.key]}
                </button>
              ))}
            </div>
          ) : null}

          <div ref={contentRef} className="rd-content">
            {allView
              ? renderAllList()
              : isListMode
                ? renderCurrentList()
                : desk.mode === 'compose'
                  ? renderComposeView()
                  : desk.mode === 'reply'
                    ? renderReplyView()
                    : desk.mode === 'verify'
                      ? renderVerifyView()
                      : renderEndView()}
          </div>

          {!disabled && renderFooter()}

          {isFloating ? (
            <div
              className="rd-resize-handle"
              role="separator"
              aria-label="拖动调整浮窗大小"
              title="拖动调整大小"
              onPointerDown={handleResizePointerDown}
              onPointerMove={handleFloatPointerMove}
              onPointerUp={handleFloatPointerUp}
              onPointerCancel={handleFloatPointerUp}
            />
          ) : null}
        </div>
      )}
    </aside>
  );

  return createPortal(content, props.host ?? document.body);
}
