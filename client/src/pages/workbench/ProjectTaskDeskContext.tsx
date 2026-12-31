import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { useLocation, useNavigate, useParams } from 'react-router-dom';
import { hashKey, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { MessageSquareText } from 'lucide-react';
import { toast } from 'sonner';
import * as api from '@client/src/api';
import { axiosForBackend } from '@client/src/api/procurement-http';
import { extractApiErrorMessage, generateIdempotencyKey } from '@client/src/utils/format';
import type { DocumentDto, ProjectItemDto, WorkbenchSupplierNodeDto } from '@shared/api.interface';
import type { ReviewPin, ReviewTask } from '@shared/review';
import { ReviewDesk } from './ReviewDesk';
import { isClosedTask } from './review-tasks';

export type DeskDisplayMode = 'docked' | 'floating';

export interface FloatRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PendingTaskJump {
  task: ReviewTask;
  revDocId?: string;
  focusLineId?: string;
  focusItemCode?: string;
  stamp: number;
}

export interface ActiveQuoteDeskHost {
  projectId: string;
  invitationId: string;
  supplierName: string;
  activeCount: number;
  openList: () => void;
  close: () => void;
}

interface ProjectTaskDeskContextValue {
  projectId: string | undefined;
  open: boolean;
  setOpen: (next: boolean) => void;
  displayMode: DeskDisplayMode;
  setDisplayMode: (mode: DeskDisplayMode) => void;
  toggleDisplayMode: () => void;
  floatRect: FloatRect;
  setFloatRect: React.Dispatch<React.SetStateAction<FloatRect>>;
  fabY: number;
  setFabY: (y: number) => void;
  activeHost: ActiveQuoteDeskHost | null;
  registerHost: (host: ActiveQuoteDeskHost | null) => void;
  badgeCount: number | null;
  toggleDesk: () => void;
  pendingJump: PendingTaskJump | null;
  clearPendingJump: (stamp: number) => void;
  jumpToTaskFromAnywhere: (
    task: ReviewTask,
    opts?: { revDocId?: string; focusLineId?: string; focusItemCode?: string },
  ) => void;
}

const MODE_KEY = 'miaoda:task-desk:mode:v1';
const FAB_Y_KEY = 'miaoda:task-desk:fab-y:v2';
const FLOAT_RECT_KEY = 'miaoda:task-desk:float-rect:v1';

const DEFAULT_FLOAT_W = 440;
const DEFAULT_FLOAT_H = 620;

export function clampFabY(y: number): number {
  if (typeof window === 'undefined') return 260;
  const minY = 64;
  const maxY = Math.max(minY, window.innerHeight - 96);
  return Math.round(Math.min(Math.max(y, minY), maxY));
}

export function clampFloatRect(rect: FloatRect): FloatRect {
  if (typeof window === 'undefined') return rect;
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const maxW = Math.max(320, Math.min(760, vw - 24));
  const maxH = Math.max(360, Math.min(860, vh - 64));
  const width = Math.round(Math.min(Math.max(rect.width, 340), maxW));
  const height = Math.round(Math.min(Math.max(rect.height, 380), maxH));
  const x = Math.round(Math.min(Math.max(rect.x, 12), Math.max(12, vw - width - 12)));
  const y = Math.round(Math.min(Math.max(rect.y, 48), Math.max(48, vh - height - 12)));
  return { x, y, width, height };
}

function readStoredMode(): DeskDisplayMode {
  if (typeof window === 'undefined') return 'docked';
  try {
    const raw = window.localStorage.getItem(MODE_KEY);
    return raw === 'floating' ? 'floating' : 'docked';
  } catch {
    return 'docked';
  }
}

function readStoredFabY(): number {
  if (typeof window === 'undefined') return 260;
  try {
    const raw = Number(window.localStorage.getItem(FAB_Y_KEY));
    if (Number.isFinite(raw) && raw > 0) return clampFabY(raw);
  } catch {
    // ignore
  }
  return clampFabY(window.innerHeight - 104);
}

function defaultFloatRect(): FloatRect {
  const fallback: FloatRect = {
    x: typeof window !== 'undefined' ? Math.max(24, window.innerWidth - DEFAULT_FLOAT_W - 24) : 600,
    y: 64,
    width: DEFAULT_FLOAT_W,
    height:
      typeof window !== 'undefined'
        ? Math.min(DEFAULT_FLOAT_H, Math.max(440, window.innerHeight - 96))
        : DEFAULT_FLOAT_H,
  };
  return clampFloatRect(fallback);
}

function readStoredFloatRect(): { rect: FloatRect; customized: boolean } {
  const fallback = defaultFloatRect();
  if (typeof window === 'undefined') return { rect: fallback, customized: false };
  try {
    const raw = window.localStorage.getItem(FLOAT_RECT_KEY);
    if (!raw) return { rect: fallback, customized: false };
    const parsed = JSON.parse(raw) as Partial<FloatRect> & { customized?: boolean };
    if (
      parsed.customized === true &&
      typeof parsed.x === 'number' &&
      typeof parsed.y === 'number' &&
      typeof parsed.width === 'number' &&
      typeof parsed.height === 'number'
    ) {
      return {
        rect: clampFloatRect({
          x: parsed.x,
          y: parsed.y,
          width: parsed.width,
          height: parsed.height,
        }),
        customized: true,
      };
    }
  } catch {
    // ignore
  }
  return { rect: fallback, customized: false };
}

const ProjectTaskDeskContext = createContext<ProjectTaskDeskContextValue | null>(null);

export const useProjectTaskDesk = (): ProjectTaskDeskContextValue | null =>
  useContext(ProjectTaskDeskContext);

function useCachedQueryData<T>(queryKey: readonly unknown[]): T | undefined {
  const queryClient = useQueryClient();
  const keyHash = hashKey(queryKey);
  const subscribe = useCallback(
    (onStoreChange: () => void) =>
      queryClient.getQueryCache().subscribe((event) => {
        if (event.query.queryHash === keyHash) {
          onStoreChange();
        }
      }),
    [queryClient, keyHash],
  );
  const getSnapshot = useCallback(
    () => queryClient.getQueryCache().get<T, Error, T>(keyHash)?.state.data,
    [queryClient, keyHash],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export const ProjectTaskDeskProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { projectId } = useParams<{ projectId?: string }>();
  const navigate = useNavigate();
  const location = useLocation();

  const [open, setOpen] = useState<boolean>(false);
  const [displayMode, setDisplayModeState] = useState<DeskDisplayMode>(readStoredMode);
  const [fabY, setFabYState] = useState<number>(readStoredFabY);
  const initialFloat = useMemo(() => readStoredFloatRect(), []);
  const hasCustomFloatRef = useRef<boolean>(initialFloat.customized);
  const [floatRect, setFloatRectState] = useState<FloatRect>(initialFloat.rect);
  const setFloatRect: React.Dispatch<React.SetStateAction<FloatRect>> = useCallback((action) => {
    hasCustomFloatRef.current = true;
    setFloatRectState((prev) => {
      const next = clampFloatRect(typeof action === 'function' ? action(prev) : action);
      try {
        window.localStorage.setItem(
          FLOAT_RECT_KEY,
          JSON.stringify({ ...next, customized: true }),
        );
      } catch {
        // ignore
      }
      return next;
    });
  }, []);
  const [activeHost, setActiveHost] = useState<ActiveQuoteDeskHost | null>(null);
  const [pendingJump, setPendingJump] = useState<PendingTaskJump | null>(null);

  // Reactively subscribe to existing caches (0 extra HTTP calls, 0 QueryObserver option clobbering) so top-bar badge stays live.
  const overviewCached = useCachedQueryData<{ summary?: { openClarifications?: number } }>([
    'overview',
    projectId,
  ]);
  const treeCached = useCachedQueryData<WorkbenchSupplierNodeDto[]>([
    'workbench-tree',
    projectId,
  ]);
  const globalTasksCached = useCachedQueryData<ReviewTask[]>([
    'review-tasks',
    projectId,
    'global',
  ]);

  const isHostActive = Boolean(activeHost && projectId && activeHost.projectId === projectId);
  const treeOpenCount = Array.isArray(treeCached)
    ? treeCached.reduce((sum, n) => sum + (n.openClarificationCount || 0), 0)
    : null;
  const fallbackActiveCount = Array.isArray(globalTasksCached)
    ? globalTasksCached.filter((t) => !isClosedTask(t)).length
    : (overviewCached?.summary?.openClarifications ?? treeOpenCount);
  const badgeCount = isHostActive ? activeHost!.activeCount : fallbackActiveCount;

  const toggleDesk = useCallback(() => {
    if (activeHost && projectId && activeHost.projectId === projectId) {
      if (open) activeHost.close();
      else activeHost.openList();
      return;
    }
    setOpen((prev) => !prev);
  }, [activeHost, projectId, open]);

  const prevProjectRef = useRef<string | undefined>(projectId);
  useEffect(() => {
    if (prevProjectRef.current !== projectId) {
      prevProjectRef.current = projectId;
      setOpen(false);
      setActiveHost(null);
      setPendingJump(null);
    }
  }, [projectId]);

  const setDisplayMode = useCallback((mode: DeskDisplayMode) => {
    setDisplayModeState(mode);
    try {
      window.localStorage.setItem(MODE_KEY, mode);
    } catch {
      // ignore
    }
  }, []);

  const toggleDisplayMode = useCallback(() => {
    setDisplayModeState((prev) => {
      const next: DeskDisplayMode = prev === 'docked' ? 'floating' : 'docked';
      try {
        window.localStorage.setItem(MODE_KEY, next);
      } catch {
        // ignore
      }
      if (next === 'floating') {
        setFloatRectState((cur) =>
          hasCustomFloatRef.current ? clampFloatRect(cur) : defaultFloatRect(),
        );
      }
      return next;
    });
  }, []);

  const setFabY = useCallback((y: number) => {
    const clamped = clampFabY(y);
    setFabYState(clamped);
    try {
      window.localStorage.setItem(FAB_Y_KEY, String(clamped));
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onResize = () => {
      setFabYState((y) => clampFabY(y));
      setFloatRectState((r) =>
        hasCustomFloatRef.current ? clampFloatRect(r) : defaultFloatRect(),
      );
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  const registerHost = useCallback((host: ActiveQuoteDeskHost | null) => {
    setActiveHost((prev) => {
      if (host === null && prev === null) return prev;
      if (
        host &&
        prev &&
        host.projectId === prev.projectId &&
        host.invitationId === prev.invitationId &&
        host.supplierName === prev.supplierName &&
        host.activeCount === prev.activeCount &&
        host.openList === prev.openList &&
        host.close === prev.close
      ) {
        return prev;
      }
      return host;
    });
  }, []);

  const clearPendingJump = useCallback((stamp: number) => {
    setPendingJump((cur) => (cur?.stamp === stamp ? null : cur));
  }, []);

  const jumpToTaskFromAnywhere = useCallback(
    (
      task: ReviewTask,
      opts?: { revDocId?: string; focusLineId?: string; focusItemCode?: string },
    ) => {
      if (!projectId) return;
      const stamp = Date.now();
      const targetPayload: PendingTaskJump = {
        task,
        revDocId: opts?.revDocId,
        focusLineId: opts?.focusLineId,
        focusItemCode: opts?.focusItemCode,
        stamp,
      };
      setPendingJump(targetPayload);

      // Keep the task desk open on desktop/tablet so users can inspect items one by one smoothly.
      const narrow = typeof window !== 'undefined' && window.innerWidth < 860;
      if (narrow) setOpen(false);

      if (!task.invitationId) {
        // Project-level standalone task: jump to items list (or update ?q= when already on /items).
        const itemCode = opts?.focusItemCode ?? task.context?.itemCodes?.[0] ?? task.itemCodes?.[0];
        if (itemCode) {
          navigate(`/projects/${projectId}/items?q=${encodeURIComponent(itemCode)}`);
        } else {
          toast.info('该待办为项目独立事项，未关联具体报价单或设备');
        }
        return;
      }

      const versionId =
        task.context?.versionId ||
        task.refs.find((r) => r.refRole === 'raised_on_version')?.proposalVersionId ||
        '';
      const lineId = opts?.focusLineId || task.context?.lineId || task.context?.lineIds?.[0] || '';
      const params = new URLSearchParams();
      params.set('invitationId', task.invitationId);
      if (versionId) params.set('versionId', versionId);
      if (lineId) params.set('lineId', lineId);
      params.set('keepDesk', '1');
      navigate(`/projects/${projectId}/workbench?${params.toString()}`);
    },
    [projectId, navigate, location.pathname],
  );

  const value = useMemo<ProjectTaskDeskContextValue>(
    () => ({
      projectId,
      open,
      setOpen,
      displayMode,
      setDisplayMode,
      toggleDisplayMode,
      floatRect,
      setFloatRect,
      fabY,
      setFabY,
      activeHost,
      registerHost,
      badgeCount,
      toggleDesk,
      pendingJump,
      clearPendingJump,
      jumpToTaskFromAnywhere,
    }),
    [
      projectId,
      open,
      displayMode,
      setDisplayMode,
      toggleDisplayMode,
      floatRect,
      fabY,
      setFabY,
      activeHost,
      registerHost,
      badgeCount,
      toggleDesk,
      pendingJump,
      clearPendingJump,
      jumpToTaskFromAnywhere,
    ],
  );

  return (
    <ProjectTaskDeskContext.Provider value={value}>
      {children}
      {projectId ? <ProjectTaskDock projectId={projectId} /> : null}
    </ProjectTaskDeskContext.Provider>
  );
};

export const ProjectTaskNavButton: React.FC = () => {
  const ctx = useProjectTaskDesk();
  if (!ctx?.projectId) return null;
  const isHost = Boolean(ctx.activeHost && ctx.activeHost.projectId === ctx.projectId);
  const count = ctx.badgeCount;
  const hasCount = count !== null && count > 0;
  const title = isHost
    ? `${ctx.activeHost!.supplierName} · 待办与澄清${hasCount ? `（${count} 项）` : ''}（点击展开或收起）`
    : `本项目待办${hasCount ? `（${count} 项）` : ''}（点击展开或收起）`;
  return (
    <button
      type="button"
      onClick={ctx.toggleDesk}
      aria-pressed={ctx.open}
      aria-label={
        ctx.open
          ? '收起待办侧栏'
          : `打开待办侧栏${hasCount ? `，共 ${count} 项` : ''}`
      }
      title={title}
      className={`rd-nav-trigger inline-flex h-8 shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-md border text-xs font-medium transition-colors ${
        hasCount ? 'px-2.5' : 'w-8 px-0'
      } ${
        ctx.open
          ? 'border-[var(--m-graphite-dark)] bg-[var(--m-graphite-dark)] text-white'
          : 'border-slate-200 bg-white text-[var(--m-graphite-dark)] hover:border-blue-200 hover:bg-blue-50/70'
      }`}
    >
      <MessageSquareText className="h-4 w-4 shrink-0" aria-hidden="true" />
      {hasCount ? (
        <span
          className={`text-xs font-semibold leading-none tabular-nums ${
            ctx.open ? 'text-white' : 'text-amber-800'
          }`}
        >
          {count}
        </span>
      ) : null}
    </button>
  );
};

const ProjectTaskDock: React.FC<{ projectId: string }> = ({ projectId }) => {
  const ctx = useProjectTaskDesk();
  const queryClient = useQueryClient();

  const isHostActive = Boolean(ctx?.activeHost && ctx.activeHost.projectId === projectId);
  const isFallbackOpen = Boolean(ctx?.open && !isHostActive);

  const projectCached = useCachedQueryData<{ canWrite?: boolean }>(['project', projectId]);
  const overviewCached = useCachedQueryData<{ canWrite?: boolean }>(['overview', projectId]);
  const projectAccessFallback = useQuery({
    queryKey: ['project', projectId],
    enabled:
      isFallbackOpen &&
      projectCached?.canWrite === undefined &&
      overviewCached?.canWrite === undefined,
    queryFn: () => api.requirements.getProject(projectId),
  });
  // Fail-closed until project access resolves so read-only viewers never see write forms flash
  const canWrite = Boolean(
    projectCached?.canWrite ??
      projectAccessFallback.data?.canWrite ??
      overviewCached?.canWrite ??
      false,
  );

  // Lazy load full project tasks only when the fallback desk opens (0 extra SQL on page load).
  const allTasksQuery = useQuery({
    queryKey: ['review-tasks', projectId, 'global'],
    enabled: isFallbackOpen,
    retry: false,
    queryFn: async () =>
      (
        await axiosForBackend<ReviewTask[]>({
          url: `/api/sourcing/projects/${projectId}/review/tasks`,
          method: 'GET',
        })
      ).data,
  });

  const treeQuery = useQuery<WorkbenchSupplierNodeDto[]>({
    queryKey: ['workbench-tree', projectId],
    enabled: isFallbackOpen,
    queryFn: () => api.sourcing.getWorkbenchTree(projectId),
  });

  const itemsQuery = useQuery<ProjectItemDto[]>({
    queryKey: ['items', projectId],
    enabled: isFallbackOpen,
    queryFn: () => api.requirements.listProjectItems(projectId),
  });

  const docsQuery = useQuery<DocumentDto[]>({
    queryKey: ['documents', projectId],
    enabled: isFallbackOpen,
    queryFn: () => api.documents.listDocuments(projectId),
  });

  const createStandaloneMutation = useMutation({
    retry: false,
    mutationFn: async (input: {
      scopeKind: 'design_institute' | 'internal_decision';
      question: string;
      invitationId?: string | null;
      itemIds?: string[];
    }) => {
      return api.evaluation.createClarification(projectId, {
        scopeKind: input.scopeKind,
        invitationId: input.invitationId ?? null,
        issueType: input.scopeKind === 'design_institute' ? 'design_verify' : 'owner_decision',
        question: input.question,
        refs: (input.itemIds ?? []).map((id) => ({
          refRole: 'target_item' as const,
          projectItemId: id,
        })),
        idempotencyKey: generateIdempotencyKey('global-todo'),
      });
    },
    onSuccess: async () => {
      toast.success('已记下待办');
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['review-tasks', projectId] }),
        queryClient.invalidateQueries({ queryKey: ['clarifications-all', projectId] }),
        queryClient.invalidateQueries({ queryKey: ['overview', projectId] }),
        queryClient.invalidateQueries({ queryKey: ['workbench-tree', projectId] }),
      ]);
    },
    onError: (err) => toast.error(extractApiErrorMessage(err, '创建待办失败')),
  });

  if (!ctx || typeof document === 'undefined' || !isFallbackOpen) return null;

  const invitationChoices = (Array.isArray(treeQuery.data) ? treeQuery.data : []).flatMap((node) =>
    node.rounds.map((r) => ({
      invitationId: r.invitation.id,
      label: `${node.projectSupplier.supplierShortName || node.projectSupplier.supplierName} · 第${r.invitation.roundNo}轮`,
    })),
  );

  const projectItemChoices = (itemsQuery.data ?? [])
    .filter((i) => i.itemKind === 'demand' && i.status === 'active')
    .map((i) => ({
      id: i.id,
      code: i.itemCode,
      name: i.currentRevision?.name || i.itemCode,
    }));

  return (
    <ReviewDesk
          scopeKey={`project-global:${projectId}`}
          title="本项目 · 全部待办"
          disabled={!canWrite}
          busy={allTasksQuery.isFetching || createStandaloneMutation.isPending}
          open={ctx.open}
          setOpen={ctx.setOpen}
          defaultAllView
          tasks={allTasksQuery.data ?? []}
          allTasks={allTasksQuery.data ?? []}
          onAll={() => {}}
          docs={docsQuery.data ?? []}
          exchanges={[]}
          projectItems={projectItemChoices}
          projectInvitations={invitationChoices}
          onView={(pin: ReviewPin) => {
            window.open(
              `${window.location.pathname.split('/projects/')[0]}/original/${pin.documentId}?page=${pin.page}`,
              '_blank',
              'noopener,noreferrer',
            );
          }}
          onPick={() => {
            toast.info('进入具体厂家报价单后可直接框选原件页码出处');
          }}
          onCreate={async () => {
            toast.info('请先点击某条待办进入对应报价单，或切到“设计院核实 / 内部决策”记录项目待办');
          }}
          onCreateStandalone={async (input) => {
            await createStandaloneMutation.mutateAsync(input);
          }}
          onAction={async (payload) => {
            const taskMap = new Map((allTasksQuery.data ?? []).map((t) => [t.id, t]));
            const targetTasks = payload.issues
              .map((item) => taskMap.get(item.id))
              .filter((t): t is ReviewTask => Boolean(t));
            const allStandalone =
              targetTasks.length > 0 && targetTasks.every((t) => !t.invitationId);
            if (
              allStandalone &&
              (payload.action === 'end' ||
                (payload.action === 'verify' && payload.decision !== 'revise'))
            ) {
              const status =
                payload.action === 'verify' && payload.decision === 'accepted'
                  ? 'accepted_deviation'
                  : 'resolved';
              const note =
                payload.action === 'end'
                  ? `手动结束 · ${(payload.summary ?? '').trim()}`
                  : (payload.summary ?? '').trim();
              for (const item of payload.issues) {
                await api.evaluation.resolveClarification(projectId, item.id, {
                  expectedLockVersion: item.lockVersion,
                  status,
                  resolutionNote: note,
                });
              }
              toast.success('已办结项目待办');
              await Promise.all([
                queryClient.invalidateQueries({ queryKey: ['review-tasks', projectId] }),
                queryClient.invalidateQueries({ queryKey: ['clarifications-all', projectId] }),
                queryClient.invalidateQueries({ queryKey: ['overview', projectId] }),
              ]);
              return;
            }
            toast.info('请先点开对应厂家报价单办理澄清或复核');
            throw new Error('SUPPLIER_DESK_REQUIRED');
          }}
          onJump={(task, revDocId, focusLineId, focusItemCode) => {
            ctx.jumpToTaskFromAnywhere(task, { revDocId, focusLineId, focusItemCode });
          }}
        />
  );
};
