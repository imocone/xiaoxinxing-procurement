import { useClarificationAction } from './useClarificationAction';
import React, { useCallback, useState, useRef, useEffect, useMemo } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { axiosForBackend } from '@client/src/api/procurement-http';
import { toast } from 'sonner';
import { createClarification } from '@client/src/api/evaluation';
import { actOnClarification } from '@client/src/api/letters';
import { acceptListChange, revokeListChange } from '@client/src/api/sourcing';
import { revisionTargets } from './list-change-actions';
import {
  extractApiErrorMessage,
  generateIdempotencyKey,
} from '@client/src/utils/format';
import type {
  DocumentDto,
  ListChangeImpactItemDto,
  InvitationWorkspaceResponse,
  ProposalVersionDto,
  RfqInvitationDto,
} from '@shared/api.interface';
import type {
  ReviewCreateOptions,
  ReviewField,
  ReviewDeskApi,
  ReviewPin,
  ReviewTask,
  ReviewSuggestion,
} from '@shared/review';
import { includedFields } from './equipment-tree';
import { useProjectTaskDesk } from './ProjectTaskDeskContext';
import {
  buildUnifiedCommercialColumns,
  isPureValidityLabel,
} from './quote-presentation';
import { reviewContents } from './review-contents';
import { ReviewCards } from './ReviewCards';
import { ReviewDesk, type QuoteLineOption } from './ReviewDesk';
import { ReviewSource } from './ReviewSource';
import {
  activeTasksForQuoteLine,
  getTaskLineIds,
  isClosedTask,
  mergeWorkspaceTasks,
  projectTaskForVersion,
  shortItemCode,
  taskBelongsToVersion,
  taskMatchesQuoteLine,
} from './review-tasks';

export type ReviewTarget = {
  task: ReviewTask;
  stamp: number;
  revision?: string;
  focusLineId?: string;
  focusItemCode?: string;
};
type Options = {
  diff?: import('@shared/version-diff').VersionDiff | null;
  viewer: string;
  projectName?: string;
  invitation: RfqInvitationDto;
  workspace?: InvitationWorkspaceResponse;
  docs: DocumentDto[];
  version: ProposalVersionDto | null;
  enabled: boolean;
  preview: boolean;
  frozen?: boolean;
  host?: HTMLElement | null;
  initialLineId?: string;
  initialFocus?: {
    lineId?: string;
    fieldId?: string;
    taskId?: string;
    quoteSection?: 'commercial' | 'technical';
    listChange?: boolean;
    stamp: number;
  };
  historical: boolean;
  target?: ReviewTarget;
  jump?: (target: ReviewTarget) => void;
  onOpenEpisode?: (requestId:string) => void;
  onSelectEvent?: (eventId?: string) => void;
  scope: boolean;
};
type Source = { initial?: ReviewPin; accept?: (pin: ReviewPin) => void };
type Line = ProposalVersionDto['lines'][number];

export function useAgreement({
  diff,
  viewer,
  projectName,
  invitation,
  workspace,
  docs,
  version,
  enabled,
  preview,
  frozen = false,
  host,
  initialLineId,
  initialFocus,
  historical,
  scope,
  target,
  jump,
  onOpenEpisode,
  onSelectEvent,
}: Options) {
  const { projectId, id: invitationId, supplierId } = invitation;
  const projectDesk = useProjectTaskDesk();
  const registerHost = projectDesk?.registerHost;
  const clearPendingJump = projectDesk?.clearPendingJump;
  const setGlobalOpen = projectDesk?.setOpen;
  const jumpFromAnywhere = projectDesk?.jumpToTaskFromAnywhere;
  const isHostedGlobal = Boolean(projectDesk && !host && !preview && !frozen);
  const supplierDisplay =
    invitation.supplierShortName || invitation.supplierName;
  const agreement = workspace?.agreement;
  const versionId = scope ? '' : (version?.id ?? '');
  const key = [viewer, projectId, invitationId, versionId].join(':');
  const requested =
    initialLineId ?? new URLSearchParams(window.location.search).get('lineId');
  const direct =
    !!requested && version?.lines.some((row) => row.id === requested) && !scope
      ? requested
      : '';
  const [selection, select] = useState({ key, id: direct });
  const lineId = selection.key === key ? selection.id : direct;
  const line = version?.lines.find((l) => l.id === lineId);
  const scopeKey = key + ':' + lineId;
  const [localOpen, setLocalOpen] = useState(false);
  const open = isHostedGlobal ? projectDesk!.open : localOpen;
  const setOpen = useCallback(
    (next: boolean) => {
      if (isHostedGlobal && setGlobalOpen) setGlobalOpen(next);
      else setLocalOpen(next);
    },
    [isHostedGlobal, setGlobalOpen],
  );
  const [all, setAll] = useState(false);
  const [focusedTask, setFocusedTask] = useState<{
    id: string;
    action: 'verify' | 'reply' | 'compose' | 'inspect' | 'list' | 'changes';
    ids?: string[];
    key: string;
    stamp: number;
  } | null>(null);
  const [seed, setSeed] = useState<{
    field?: ReviewField;
    suggestion?: ReviewSuggestion;
    lineId?: string;
    stamp: number;
    key: string;
  }>();
  const [source, setSource] = useState<Source>();
  const [focus, setFocus] = useState<{
    fieldId: string;
    taskId?: string;
    stamp: number;
    lineId: string;
    quoteSection?: 'commercial' | 'technical';
    key: string;
  }>();
  const [revision, setRevision] = useState<{
    field: ReviewField;
    pin: ReviewPin;
    key: string;
  }>();
  const handled = useRef(0);
  const handledInitialFocusRef = useRef<string>('');
  const client = useQueryClient();
  const base = '/api/sourcing/projects/' + projectId + '/review';
  const disabled =
    frozen || preview || !workspace?.writable || !agreement?.writable || !workspace.canViewPrice || historical;
  // 冻结快照下钻绝不读取当前可修订工作摘录，避免后续修改渗入历史回看视图
  const sheet = frozen ? undefined : agreement?.sheets[versionId];
  const ids = new Set([
    ...(version?.documentLinks ?? []).map((d) => d.documentId),
    ...(workspace?.correspondences ?? []).filter(c=>c.deliveryStatus!=='cancelled' && (!version ||
      c.id===version.primaryCorrespondenceId || (!!version.primaryCorrespondenceId && c.supplementTo===version.primaryCorrespondenceId))).flatMap(c=>c.documentIds),
  ]);
  const previews = new Set(agreement?.previews);
  const localDocs = docs
    .filter((d) => ids.has(d.id))
    .map((d) => (previews.has(d.id) ? { ...d, hasPagePreview: true } : d));
  const viewable = localDocs.filter(
    (d) =>
      agreement?.previews.includes(d.id) ||
      /\.(pdf|png|jpe?g|gif|webp)$/i.test(d.fileName),
  );

  const activeVersionIds = useMemo(
    () =>
      new Set(
        (workspace?.proposals ?? [])
          .filter((p) => p.status === 'active' && Boolean(p.latestVersionId))
          .map((p) => p.latestVersionId as string),
      ),
    [workspace?.proposals],
  );

  const allInvitationTasks = useMemo(() => {
    if (frozen) return [];
    const merged = mergeWorkspaceTasks(
      agreement?.tasks ?? [],
      workspace?.clarifications ?? [],
      invitation,
      workspace?.proposals ?? [],
    );
    return merged.map((task: ReviewTask) => {
      const ctx = task.context;
      if (!ctx?.fieldId) return task;
      const currentField = agreement?.sheets[ctx.versionId]?.fields.find(
        (f) => f.id === ctx.fieldId && (!f.lineId || f.lineId === ctx.lineId),
      );
      return { ...task, currentField };
    });
  }, [
    frozen,
    agreement?.tasks,
    agreement?.sheets,
    workspace?.clarifications,
    workspace?.proposals,
    invitation,
  ]);

  // Viewed version tasks: active version only sees its own + unscoped tasks;
  // historical version restores its read-only historical deviations & clarifications.
  const tasks = useMemo(() => {
    const scoped = allInvitationTasks
      .filter((t) =>
        taskBelongsToVersion(t, versionId, { historical, activeVersionIds }),
      )
      .map((t) => {
        const projected = projectTaskForVersion(t, versionId, historical);
        const ctx = projected.context;
        if (!ctx?.fieldId) return projected;
        const currentField = agreement?.sheets[ctx.versionId]?.fields.find(
          (f) => f.id === ctx.fieldId && (!f.lineId || f.lineId === ctx.lineId),
        );
        return { ...projected, currentField };
      });
    return scoped;
  }, [allInvitationTasks, versionId, historical, activeVersionIds, agreement?.sheets]);

  // An equipment field scopes a new note, never the supplier's open letter.
  const roundTasks = tasks.filter(t => t.invitationId === invitationId &&
    t.projectId === projectId && t.supplierId === supplierId && t.roundNo === invitation.roundNo);

  // Global right-edge FAB count strictly reflects active-version open tasks (never historical superseded versions).
  const activeOpenRoundCount = useMemo(
    () =>
      allInvitationTasks.filter(
        (t) =>
          t.invitationId === invitationId &&
          t.projectId === projectId &&
          t.supplierId === supplierId &&
          t.roundNo === invitation.roundNo &&
          !isClosedTask(t) &&
          taskBelongsToVersion(t, '', { historical: false, activeVersionIds }),
      ).length,
    [allInvitationTasks, invitationId, projectId, supplierId, invitation.roundNo, activeVersionIds],
  );

  const allQuery = useQuery({
    queryKey: ['review-tasks', projectId, viewer],
    enabled: !!agreement && enabled && !preview && all && open,
    retry: false,
    queryFn: async () =>
      (
        await axiosForBackend<ReviewTask[]>({
          url: base + '/tasks',
          method: 'GET',
        })
      ).data,
  });
  useEffect(() => {
    if (allQuery.isError) toast.error('项目待办暂时无法读取，请重试');
  }, [allQuery.isError]);

  const invalidateReviewQueries = async () => {
    await Promise.all(
      [
        ['invitation-workspace', projectId, invitationId],
        ['review-tasks', projectId],
        ['comparison-eval-union', projectId],
        ['comparison-reviews', projectId],
        ['workbench-tree', projectId],
        ['documents', projectId],
        ['follow'],
        ['clarifications-all', projectId],
        ['overview', projectId],
        ['items', projectId],
      ].map((queryKey) => client.invalidateQueries({ queryKey })),
    );
  };

  const {uploadFiles}=useClarificationAction(projectId,supplierId,invitationId);
  const last = useRef({ signature: '', id: '' });
  const gate = useRef(false);
  const write = useMutation({
    retry: false,
    mutationFn: async (input: {
      expectedLockVersion?: number;
      data: Record<string, unknown>;
      files?: File[];
      action?: Parameters<ReviewDeskApi['onAction']>[0];
    }) => {
      if (disabled || !agreement) throw Error('当前记录只读');
      const files = input.files ?? [];
      const documentIds=await uploadFiles(files);
      const expectedLockVersion = input.expectedLockVersion ?? agreement.lockVersion;
      const signature = JSON.stringify([
        scopeKey,
        input.data,
        input.action,
        documentIds,
        expectedLockVersion,
      ]);
      if (last.current.signature !== signature)
        last.current = { signature, id: generateIdempotencyKey('review') };
      const common = {
        invitationId,
        expectedLockVersion,
        idempotencyKey: last.current.id,
      };
      if (input.action) {
        const result=await actOnClarification(projectId, {
          ...input.action,
          ...common,
          documentIds,
        });
        if(input.action.action==='reply' && files.length && result.id) {
          setOpen(false);
          onOpenEpisode?.(result.id);
        }
      } else
        await axiosForBackend({
          url: base,
          method: 'POST',
          data: { versionId, lineId, ...input.data, ...common },
        });
    },
    onSettled: async () => {
      await invalidateReviewQueries();
    },
    onError: (e) => toast.error(extractApiErrorMessage(e, '未能保存，请重试')),
  });

  const internalKey=useRef({signature:'',id:''});
  const createInternalMutation = useMutation({
    retry: false,
    mutationFn: async (input: {
      scopeKind: 'design_institute' | 'internal_decision';
      question: string;
    }) => {
      if (disabled) throw Error('当前记录只读');
      const signature=JSON.stringify([scopeKey,line?.id,input]);
      if(internalKey.current.signature!==signature)
        internalKey.current={signature,id:generateIdempotencyKey('review-internal')};
      return createClarification(projectId, {
        scopeKind: input.scopeKind,
        invitationId,
        refs: line?.itemLinks.map(l=>({refRole:'target_item' as const, projectItemId:l.projectItemId})),
        issueType:
          input.scopeKind === 'design_institute'
            ? 'design_verify'
            : 'owner_decision',
        question: input.question,
        idempotencyKey: internalKey.current.id,
      });
    },
    onSuccess: async () => {
      internalKey.current={signature:'',id:''};
      toast.success('已记入内部核实（仅内部可见，不外发）');
      await invalidateReviewQueries();
    },
    onError: (e) =>
      toast.error(extractApiErrorMessage(e, '记录内部待办失败，请重试')),
  });

  async function run(input: Parameters<typeof write.mutateAsync>[0]) {
    if (gate.current) throw Error('正在保存');
    gate.current = true;
    try {
      await write.mutateAsync(input);
    } finally {
      gate.current = false;
    }
  }

  const create = (
    id: string,
    question: string,
    pins: ReviewPin[],
    field?: ReviewField,
    suggestionId?: string,
    options?: ReviewCreateOptions,
  ) => {
    const pickedLineIds = options?.wholeOffer
      ? []
      : (options?.lineIds?.length ? options.lineIds : id ? [id] : []);
    const primaryLineId = pickedLineIds[0] ?? '';
    const isWholeOffer = !primaryLineId && !options?.itemIds?.length;
    return run({
      data: {
        action: 'task',
        scopeKind: options?.scopeKind ?? 'supplier',
        question,
        lineId: primaryLineId,
        context: {
          versionId,
          lineId: primaryLineId,
          ...(pickedLineIds.length > 0 ? { lineIds: pickedLineIds } : {}),
          group: !isWholeOffer ? field?.group : undefined,
          kind: options?.kind,
          blocking: options?.blocking,
          wholeOffer: isWholeOffer || undefined,
          quoteSection: isWholeOffer ? field?.quoteSection : undefined,
          fieldId: field?.id,
          original: field?.value,
          suggestionId,
          pins,
          ...(options?.listChangeRequote ? { listChangeRequote: true, itemIds: options.itemIds } : {}),
        },
      },
    });
  };

  const onCreateTask = async (
    q: string,
    pins: ReviewPin[],
    field?: ReviewField,
    suggestionId?: string,
    options?: ReviewCreateOptions,
  ) => {
    const targetLineId = options?.wholeOffer || options?.itemIds?.length
      ? ''
      : (options?.lineIds?.[0] ?? lineId);
    if (
      suggestionId &&
      tasks.some(
        (t) =>
          t.context?.versionId === versionId &&
          t.context.lineId === targetLineId &&
          t.context.suggestionId === suggestionId,
      )
    ) {
      toast.error('这条建议已记为待办');
      throw Error('重复待办');
    }
    await create(targetLineId, q, pins, field, suggestionId, options);
    setSeed(undefined);
  };

  const onCreateInternal = async (
    scopeKind: 'design_institute' | 'internal_decision',
    question: string,
    pins: ReviewPin[] = [],
    lineIds: string[] = [],
    wholeOffer = false,
  ) => {
    if (agreement?.writable && !historical) {
      await create(
        wholeOffer ? '' : (lineIds[0] ?? ''),
        question,
        pins,
        undefined,
        undefined,
        { scopeKind, lineIds: wholeOffer ? [] : lineIds, wholeOffer },
      );
      toast.success('已记入内部核实（仅内部可见，不外发）');
      return;
    }
    await createInternalMutation.mutateAsync({ scopeKind, question });
  };

  const onAction: ReviewDeskApi['onAction'] = (action, files) =>
    run({ data: {}, files, action });

  const editTask = async (
    task: ReviewTask,
    patch: {
      question: string;
      scopeKind: 'supplier' | 'design_institute' | 'internal_decision';
      kind: 'deviation' | 'clarify' | 'internal';
      blocking?: boolean;
    },
  ) => {
    const payload: Record<string, unknown> = {
      action: 'edit_task',
      taskId: task.id,
      expectedTaskLockVersion: task.lockVersion,
      question: patch.question.trim(),
      scopeKind: patch.scopeKind,
      kind: patch.scopeKind === 'supplier' ? patch.kind : 'internal',
    };
    if (typeof patch.blocking === 'boolean') {
      payload.blocking = patch.blocking;
    }
    await run({ data: payload });
    toast.success('已更新偏差说明');
  };

  const verifyTaskInline = async (
    task: ReviewTask,
    input: {
      decision: 'satisfied' | 'accepted' | 'mistake';
      summary: string;
      channel?: 'phone' | 'wechat' | 'letter';
      files?: File[];
    },
  ) => {
    await run({
      data: {},
      files: input.files ?? [],
      action: {
        action: 'verify',
        decision: input.decision,
        channel: input.channel,
        summary: input.summary.trim(),
        issues: [{ id: task.id, lockVersion: task.lockVersion }],
      },
    });
    toast.success(
      input.decision === 'accepted'
        ? '已记为“我方接受差异”并办结待办'
        : '已核实无误并取消偏差，上方参数恢复正常',
    );
  };

  const createInlineTask = async (
    rowId: string,
    field: ReviewField,
    input: {
      question: string;
      scopeKind: 'supplier' | 'design_institute' | 'internal_decision';
      kind: 'deviation' | 'clarify' | 'internal';
    },
  ) => {
    await create(rowId, input.question.trim(), field.pins, field, undefined, {
      scopeKind: input.scopeKind,
      kind: input.scopeKind === 'supplier' ? input.kind : 'internal',
      blocking: input.scopeKind === 'supplier',
      wholeOffer: !rowId ? true : undefined,
    });
    toast.success(
      input.scopeKind === 'supplier'
        ? '已转为偏差并同步进入待办'
        : '已记入内部核实（不对外发函）',
    );
  };

  const onPick: ReviewDeskApi['onPick'] = (initial, accept) => {
    if (!viewable.length) {
      toast.info('本轮暂无可标记的分页原件或图片');
      return;
    }
    const preferred =
      initial?.documentId ??
      version?.documentLinks.find(
        (d) =>
          d.purposes.includes('tech_agreement') &&
          viewable.some((v) => v.id === d.documentId),
      )?.documentId;
    if (preferred && !viewable.some((v) => v.id === preferred)) {
      toast.info('这份文件尚未生成分页预览');
      return;
    }
    setSource({
      initial:
        initial ?? (preferred ? { documentId: preferred, page: 1 } : undefined),
      accept,
    });
  };

  const onView = (initial: ReviewPin) => {
    if (!docs.some((d) => d.id === initial.documentId)) {
      toast.error('原件未加载，请刷新后重试');
      return;
    }
    const doc = docs.find((d) => d.id === initial.documentId);
    if (
      doc &&
      !agreement?.previews.includes(doc.id) &&
      !/\.(pdf|png|jpe?g|gif|webp)$/i.test(doc.fileName)
    ) {
      toast.info('文件尚无分页预览，可在本轮文件中查看原件');
      return;
    }
    setSource({ initial });
  };

  const save = async (field: ReviewField, expectedLockVersion?:number) => {
    await run({ expectedLockVersion,data: { action: 'save', field, lineId: field.lineId } });
    setRevision(undefined);
    toast.success('摘录已保存');
  };

  const locateTaskQuoteLine = (
    task: ReviewTask,
    focusLineId?: string,
    focusItemCode?: string,
  ) => {
    const byExplicitLine = focusLineId
      ? version?.lines.find((l) => l.id === focusLineId)
      : undefined;
    const byExplicitCode = focusItemCode
      ? version?.lines.find((l) =>
          l.itemLinks.some((lk) => lk.itemCode === focusItemCode) ||
          Boolean(l.groupCodes?.includes(focusItemCode)),
        )
      : undefined;
    const targetIds = getTaskLineIds(task);
    const hitLine =
      byExplicitLine ??
      byExplicitCode ??
      (targetIds.length > 0
        ? version?.lines.find((l) => targetIds.includes(l.id))
        : undefined) ??
      version?.lines.find((l) => taskMatchesQuoteLine(task, versionId, l));
    if (!hitLine) {
      if (task.context?.wholeOffer) {
        select({ key, id: '' });
        if (task.context.quoteSection || task.context.fieldId || task.id) {
          setFocus({
            lineId: '',
            fieldId: task.context.fieldId ?? '',
            taskId: task.id,
            quoteSection: task.context.quoteSection ?? 'commercial',
            stamp: Date.now(),
            key,
          });
        } else {
          toast.info('该待办为整单事项，已在当前报价单顶部商务/技术区展示');
        }
        return;
      }
      toast.info('该待办未绑定具体报价行或属于整单');
      return;
    }
    select({ key, id: hitLine.id });
    setFocus({
      lineId: hitLine.id,
      fieldId: task.context?.fieldId ?? '',
      taskId: task.id,
      stamp: Date.now(),
      key,
    });
  };

  useEffect(() => {
    setSource(undefined);
    setRevision(undefined);
  }, [key]);

  // Apply explicit popup initial focus (e.g. clicking a deviation parameter or risk badge from comparison table).
  useEffect(() => {
    if (!initialFocus || !enabled || frozen || !agreement || !version) return;
    if (
      !initialFocus.fieldId &&
      !initialFocus.taskId &&
      !initialFocus.quoteSection &&
      !initialFocus.lineId &&
      !initialFocus.listChange
    )
      return;
    const token = [
      key,
      initialFocus.stamp,
      initialFocus.lineId ?? '',
      initialFocus.fieldId ?? '',
      initialFocus.taskId ?? '',
      initialFocus.quoteSection ?? '',
      initialFocus.listChange ? '1' : '0',
    ].join('|');
    if (handledInitialFocusRef.current === token) return;
    const hitLine =
      initialFocus.lineId && version.lines.some((l) => l.id === initialFocus.lineId)
        ? initialFocus.lineId
        : '';
    if (initialFocus.lineId && !hitLine && version.lines.length > 0) return;
    handledInitialFocusRef.current = token;
    select({ key, id: hitLine });
    if (
      initialFocus.fieldId ||
      initialFocus.taskId ||
      initialFocus.quoteSection ||
      hitLine
    ) {
      setFocus({
        lineId: hitLine,
        fieldId: initialFocus.fieldId ?? '',
        taskId: initialFocus.taskId,
        quoteSection: initialFocus.quoteSection,
        stamp: initialFocus.stamp,
        key,
      });
    }
    if (
      initialFocus.listChange &&
      !disabled &&
      !historical &&
      workspace?.proposals.some((p) => p.status === 'active' && p.latestVersionId === version.id)
    ) {
      const targetLineObj = hitLine ? version.lines.find((l) => l.id === hitLine) : undefined;
      const lineItemIds = new Set(
        targetLineObj
          ? [
              ...targetLineObj.itemLinks.map((lk) => lk.projectItemId),
              ...(targetLineObj.groupItemIds ?? []),
            ]
          : [],
      );
      const versionImpacts = (workspace.listChangeImpacts ?? []).filter(
        (it) => it.proposalVersionId === version.id && !it.accepted,
      );
      const pendingImpacts = versionImpacts.filter((it) => !it.requoteSent);
      const matchedImpact =
        pendingImpacts.find((it) => lineItemIds.has(it.projectItemId)) ??
        versionImpacts.find((it) => lineItemIds.has(it.projectItemId)) ??
        pendingImpacts[0] ??
        versionImpacts[0];
      setSeed(undefined);
      setAll(false);
      setFocusedTask({
        id: matchedImpact?.projectItemId ?? '',
        action: 'changes',
        key,
        stamp: initialFocus.stamp,
      });
      setOpen(true);
    }
  }, [initialFocus, enabled, frozen, agreement, version, key, disabled, historical, workspace, setOpen]);

  // Register active quote desk host so the global right-edge FAB controls this supplier's task desk.
  const active = enabled && !frozen && !!agreement;
  const openRoundCount = activeOpenRoundCount;
  const openListRef = useRef<() => void>(() => {});
  const closeDeskRef = useRef<() => void>(() => {});
  openListRef.current = () => {
    select({ key, id: '' });
    setSeed(undefined);
    setAll(false);
    setFocusedTask({ id: '', action: 'list', key, stamp: Date.now() });
    setOpen(true);
  };
  closeDeskRef.current = () => {
    setFocusedTask(null);
    setOpen(false);
  };
  const stableOpenList = useMemo(() => () => openListRef.current(), []);
  const stableCloseDesk = useMemo(() => () => closeDeskRef.current(), []);

  useEffect(() => {
    if (!isHostedGlobal || !active || !registerHost) return;
    registerHost({
      projectId,
      invitationId,
      supplierName: supplierDisplay,
      activeCount: openRoundCount,
      openList: stableOpenList,
      close: stableCloseDesk,
    });
    return () => {
      registerHost(null);
    };
  }, [
    isHostedGlobal,
    active,
    registerHost,
    projectId,
    invitationId,
    supplierDisplay,
    openRoundCount,
    stableOpenList,
    stableCloseDesk,
  ]);

  const effectiveTarget: ReviewTarget | undefined =
    target ??
    (projectDesk?.pendingJump &&
    projectDesk.pendingJump.task.invitationId === invitationId
      ? {
          task: projectDesk.pendingJump.task,
          stamp: projectDesk.pendingJump.stamp,
          revision: projectDesk.pendingJump.revDocId,
          focusLineId: projectDesk.pendingJump.focusLineId,
          focusItemCode: projectDesk.pendingJump.focusItemCode,
        }
      : undefined);

  useEffect(() => {
    if (
      !effectiveTarget ||
      !enabled ||
      !agreement ||
      effectiveTarget.stamp === handled.current ||
      effectiveTarget.task.invitationId !== invitationId
    )
      return;
    const ctx = effectiveTarget.task.context;
    if (ctx && ctx.versionId && versionId && ctx.versionId !== versionId) return;
    const byExplicitLine = effectiveTarget.focusLineId
      ? version?.lines.find((l) => l.id === effectiveTarget.focusLineId)
      : undefined;
    const byExplicitCode = effectiveTarget.focusItemCode
      ? version?.lines.find((l) =>
          l.itemLinks.some(
            (lk) => lk.itemCode === effectiveTarget.focusItemCode,
          ) || Boolean(l.groupCodes?.includes(effectiveTarget.focusItemCode!)),
        )
      : undefined;
    const lineIds = getTaskLineIds(effectiveTarget.task);
    const row =
      byExplicitLine ??
      byExplicitCode ??
      (lineIds.length > 0
        ? version?.lines.find((l) => lineIds.includes(l.id))
        : undefined) ??
      version?.lines.find((l) =>
        taskMatchesQuoteLine(effectiveTarget.task, versionId, l),
      );
    const id = row?.id ?? '';
    if (effectiveTarget.focusLineId && !row && version?.lines.length) return;
    handled.current = effectiveTarget.stamp;
    clearPendingJump?.(effectiveTarget.stamp);
    select({ key, id });
    if (id) {
      setFocus({
        lineId: id,
        fieldId: ctx?.fieldId ?? '',
        taskId: effectiveTarget.task.id,
        stamp: effectiveTarget.stamp,
        key,
      });
    } else if (ctx?.wholeOffer && (ctx.quoteSection || ctx.fieldId || effectiveTarget.task.id)) {
      setFocus({
        lineId: '',
        fieldId: ctx.fieldId ?? '',
        taskId: effectiveTarget.task.id,
        quoteSection: ctx.quoteSection ?? 'commercial',
        stamp: effectiveTarget.stamp,
        key,
      });
    }
    const narrow = typeof window !== 'undefined' && window.innerWidth < 860;
    if (!narrow) {
      setOpen(true);
    } else if (!row && !ctx?.fieldId) {
      setOpen(true);
    }
    setAll(false);
    if (effectiveTarget.revision && row && ctx?.fieldId && !disabled) {
      const field = reviewContents(row, sheet).fields.find(
        (f) => f.id === ctx.fieldId,
      );
      if (!viewable.some((d) => d.id === effectiveTarget.revision)) {
        toast.info('修订件尚无分页预览，请先补充分页文件');
        return;
      }
      if (field)
        setSource({
          initial: { documentId: effectiveTarget.revision, page: 1 },
          accept: (pin) => setRevision({ field, pin, key }),
        });
    }
  }, [
    effectiveTarget,
    enabled,
    agreement,
    invitationId,
    versionId,
    key,
    version,
    disabled,
    sheet,
    viewable,
    clearPendingJump,
    setOpen,
  ]);

  const busy = write.isPending || createInternalMutation.isPending;

  const quoteLineOptions = useMemo<QuoteLineOption[]>(() => {
    if (!version) return [];
    return [...version.lines]
      .sort((a, b) => a.lineNo - b.lineNo)
      .map((ln) => {
        const fullCode = ln.itemLinks.map((lk) => lk.itemCode).filter(Boolean).join('、');
        const short = ln.itemLinks.length
          ? ln.itemLinks.map((lk) => shortItemCode(lk.itemCode)).join('、')
          : '';
        return {
          id: ln.id,
          lineNo: ln.lineNo,
          code: fullCode,
          shortCode: short,
          name: ln.supplierItemName || fullCode || `第 ${ln.lineNo} 行`,
          spec: ln.supplierSpecText || '',
        };
      });
  }, [version]);

  function quoteFields(
    section: 'technical' | 'commercial',
    commercialHeader?: {
      taxLabel: string;
      paymentTerms?: string | null;
      deliveryTerms?: string | null;
      freight?: string | null;
      installation?: string | null;
      warranty?: string | null;
    },
  ) {
    const rawFields = sheet?.fields.filter((f) => f.quoteSection === section) ?? [];
    const rawFieldIds = new Set(rawFields.map((f) => f.id));
    const boundTasks = tasks.filter(
      (t) =>
        (!t.context?.versionId || t.context.versionId === versionId) &&
        t.context?.fieldId &&
        rawFieldIds.has(t.context.fieldId) &&
        t.status !== 'resolved',
    );
    const boundTaskFieldIds = new Set(
      boundTasks
        .map((t) => t.context?.fieldId)
        .filter((fid): fid is string => Boolean(fid)),
    );

    if (section === 'commercial') {
      const columns = buildUnifiedCommercialColumns({
        fields: rawFields,
        boundTaskFieldIds,
        taxLabel: commercialHeader?.taxLabel ?? '',
        paymentTerms: commercialHeader?.paymentTerms,
        deliveryTerms: commercialHeader?.deliveryTerms,
        freight: commercialHeader?.freight,
        installation: commercialHeader?.installation,
        warranty: commercialHeader?.warranty,
      });
      const visibleFields = columns.flatMap((c) => c.fields);
      const hasAnyContent = columns.some(
        (c) => c.fields.length > 0 || c.fallbackRows.length > 0,
      );
      if (!hasAnyContent) return null;
      return (
        <ReviewCards diff={diff}
          lockVersion={agreement?.lockVersion}
          quoteOnly
          quoteColumns={columns}
          lineId=""
          fields={visibleFields}
          suggestions={[]}
          converted={[]}
          docs={localDocs}
          disabled={disabled || busy}
          focus={
            focus?.key === key && !focus.lineId && focus.quoteSection === 'commercial'
              ? focus
              : undefined
          }
          onView={onView}
          onPick={onPick}
          onSave={save}
          fieldTasks={boundTasks}
          onCreateInlineTask={(field, input) => createInlineTask('', field, input)}
          onEditTask={editTask}
          onVerifyTask={verifyTaskInline}
          onOpenExchange={onSelectEvent}
          onFocusTask={(taskId) => {
            select({ key, id: '' });
            setSeed(undefined);
            setAll(false);
            setFocusedTask({ id: taskId, action: 'inspect', key, stamp: Date.now() });
            setOpen(true);
          }}
          onTask={(field) => {
            select({ key, id: '' });
            setSeed({ key: key + ':', field, lineId: '', stamp: Date.now() });
            setAll(false);
            setOpen(true);
          }}
          onConvert={() => {}}
          onDismiss={() => {}}
        />
      );
    }

    if (!rawFields.length) return null;
    return (
      <ReviewCards diff={diff}
        lockVersion={agreement?.lockVersion}
        quoteOnly
        lineId=""
        fields={rawFields}
        suggestions={[]}
        converted={[]}
        docs={localDocs}
        disabled={disabled || busy}
        focus={
          focus?.key === key && !focus.lineId && focus.quoteSection === 'technical'
            ? focus
            : undefined
        }
        onView={onView}
        onPick={onPick}
        onSave={save}
        fieldTasks={boundTasks}
        onCreateInlineTask={(field, input) => createInlineTask('', field, input)}
        onEditTask={editTask}
        onVerifyTask={verifyTaskInline}
        onOpenExchange={onSelectEvent}
        onFocusTask={(taskId) => {
          select({ key, id: '' });
          setSeed(undefined);
          setAll(false);
          setFocusedTask({ id: taskId, action: 'inspect', key, stamp: Date.now() });
          setOpen(true);
        }}
        onTask={(field) => {
          select({ key, id: '' });
          setSeed({ key: key + ':', field, lineId: '', stamp: Date.now() });
          setAll(false);
          setOpen(true);
        }}
        onConvert={() => {}}
        onDismiss={() => {}}
      />
    );
  }

  function cards(row: Line, partsOnly = false, renderPartTask?: (f:ReviewField)=>React.ReactNode, issues?: React.ReactNode, before?: React.ReactNode) {
    const { fields, suggestions } = reviewContents(row, sheet);
    const visibleFields = fields.filter(
      (f) =>
        f.label !== '我方分配依据' ||
        !sheet?.origins?.[row.id]?.allocation ||
        tasks.some((t) => t.context?.fieldId === f.id),
    );
    const visibleFieldIds = new Set(visibleFields.map((f) => f.id));
    const boundTasks = tasks.filter(
      (t) =>
        taskMatchesQuoteLine(t, versionId, row) &&
        t.context?.fieldId &&
        visibleFieldIds.has(t.context.fieldId) &&
        t.status !== 'resolved',
    );
    const convert = (s: ReviewSuggestion) => {
      const field = fields.find((f) => f.id === s.fieldId);
      select({ key, id: row.id });
      setSeed({
        key: key + ':' + row.id,
        field,
        suggestion: s,
        lineId: row.id,
        stamp: Date.now(),
      });
      setOpen(true);
    };
    return (
      <div
        onFocus={() => {
          if (lineId !== row.id) select({ key, id: row.id });
        }}
        onPointerDown={() => {
          if (lineId !== row.id) select({ key, id: row.id });
        }}
        onClick={(e) => e.stopPropagation()}
      >
        <ReviewCards diff={diff} lockVersion={agreement?.lockVersion}
          partsOnly={partsOnly} renderPartTask={renderPartTask} before={before} issues={issues}
          lineId={row.id}
          fields={visibleFields}
          fieldTasks={boundTasks}
          onCreateInlineTask={(field, input) => createInlineTask(row.id, field, input)}
          onEditTask={editTask}
          onVerifyTask={verifyTaskInline}
          onOpenExchange={onSelectEvent}
          onFocusTask={(taskId) => {
            select({ key, id: '' });
            setSeed(undefined);
            setAll(false);
            setFocusedTask({ id: taskId, action: 'inspect', key, stamp: Date.now() });
            setOpen(true);
          }}
          suggestions={suggestions}
          converted={tasks.flatMap((t) =>
            t.context?.versionId === versionId &&
            t.context.lineId === row.id &&
            t.context.suggestionId
              ? [t.context.suggestionId]
              : [],
          )}
          docs={localDocs}
          disabled={disabled || busy}
          focus={
            focus?.key === key && focus.lineId === row.id ? focus : undefined
          }
          onView={onView}
          onPick={onPick}
          onSave={save}
          onTask={(field) => {
            select({ key, id: row.id });
            setSeed({ key: key + ':' + row.id, field, lineId: row.id, stamp: Date.now() });
            setOpen(true);
          }}
          onConvert={convert}
          onDismiss={(s) => {
            void run({
              data: { action: 'dismiss', lineId: row.id, suggestionId: s.id },
            })
              .then(() => {
                toast.success(
                  s.dismissed ? '已恢复核实建议' : '已忽略，可在「已忽略」中撤销',
                );
              })
              .catch(() => {});
          }}
        />
      </div>
    );
  }

  const title = [
    supplierDisplay,
    scope
      ? '询价范围'
      : line?.supplierSpecText || line?.supplierItemName || '本轮报价',
  ].join(' · ');

  const activeListVersionNo = workspace?.activeListVersionNo ?? 1;
  const listChangeImpacts = useMemo(() =>
    !frozen && !historical && version && versionId
      ? (workspace?.listChangeImpacts ?? []).filter((it) => it.proposalVersionId === version.id)
      : [], [frozen, historical, version, versionId, workspace?.listChangeImpacts]);
  const canHandleChanges = !disabled && !!versionId && workspace?.proposals.some(
    (proposal) => proposal.status === 'active' && proposal.latestVersionId === versionId,
  );

  const locateQuoteLineByItemCode = useCallback(
    (itemCode: string) => {
      const hitLine = version?.lines.find((l) =>
        l.itemLinks.some((lk) => lk.itemCode === itemCode) ||
        Boolean(l.groupCodes?.includes(itemCode)),
      );
      if (!hitLine) {
        toast.info(`未在本版报价中找到 ${itemCode} 对应的设备行`);
        return;
      }
      select({ key, id: hitLine.id });
      setFocus({
        lineId: hitLine.id,
        fieldId: '',
        stamp: Date.now(),
        key,
      });
    },
    [key, version?.lines],
  );

  const decisionKey = useRef({ signature: '', id: '' });
  const [deciding, setDeciding] = useState(false);
  async function changeAcceptance(rows: ListChangeImpactItemDto[], revoke: boolean) {
    if (!canHandleChanges || !agreement || gate.current) return;
    gate.current = true;
    setDeciding(true);
    try {
      const items = revisionTargets(rows, versionId, revoke);
      const expectedLockVersion = agreement.lockVersion;
      const signature = JSON.stringify([key, revoke, items, expectedLockVersion]);
      if (decisionKey.current.signature !== signature) {
        decisionKey.current = { signature, id: generateIdempotencyKey(revoke ? 'revoke-list' : 'accept-list') };
      }
      await (revoke ? revokeListChange : acceptListChange)(projectId, invitationId, {
        proposalVersionId: versionId, items, expectedLockVersion, idempotencyKey: decisionKey.current.id,
      });
      decisionKey.current = { signature: '', id: '' };
      toast.success(revoke ? '已撤销认可，恢复待核实' : `已认可 ${items.length} 项原报价`);
    } catch (err) {
      const message = extractApiErrorMessage(err, revoke ? '撤销失败，请刷新后重试' : '认可失败，请刷新后重试');
      toast.error(revoke && /定标|已锁定|先解锁/.test(message)
        ? '该项认可已用于定标，请先在比价页解除对应选定。' : message);
    } finally {
      try { await invalidateReviewQueries(); }
      finally { gate.current = false; setDeciding(false); }
    }
  }
  const revoke = canHandleChanges ? (item: ListChangeImpactItemDto) => changeAcceptance([item], true) : undefined;
  const openListChange = canHandleChanges ? (id: string) => {
    setSeed(undefined);
    setAll(false);
    setFocusedTask({ id, action: 'changes', key, stamp: Date.now() });
    setOpen(true);
  } : undefined;

  const intent = focusedTask?.key === key && open ? focusedTask : null;
  const deskScope = key;
  const deskDockedOpen =
    open && (projectDesk?.displayMode ?? 'docked') === 'docked';
  const overlay = active && (
    <>
      {!preview && (
        <ReviewDesk
          host={host}
          key={deskScope}
          scopeKey={deskScope}
          projectId={projectId}
          projectName={projectName}
          intent={intent}
          title={title}
          supplierName={supplierDisplay}
          roundNo={invitation.roundNo}
          activeLineId={lineId}
          quoteLines={quoteLineOptions}
          rawQuoteLines={version?.lines}
          disabled={disabled}
          busy={busy || deciding}
          open={open}
          setOpen={(value) => {
            if (!value) setFocusedTask(null);
            setOpen(value);
          }}
          tasks={roundTasks}
          allTasks={allQuery.data ?? []}
          onAll={setAll}
          docs={docs}
          exchanges={workspace?.correspondences ?? []}
          seed={seed?.key === scopeKey ? seed : undefined}
          onView={onView}
          onPick={onPick}
          onCreate={onCreateTask}
          onCreateInternal={onCreateInternal}
          activeListVersionNo={activeListVersionNo}
          listChangeImpacts={listChangeImpacts}
          invitationLock={agreement?.lockVersion}
          historyLocked={workspace?.locked}
          sentItemIds={workspace?.scopeSnapshot?.items.map((it) => it.projectItemId)}
          onAcceptListChange={canHandleChanges ? (rows) => changeAcceptance(rows, false) : undefined}
          onRevokeListChange={revoke}
          onLocateItemCode={locateQuoteLineByItemCode}
          onOpenEpisode={onOpenEpisode && (id=>{setOpen(false);onOpenEpisode(id);})}
          onAction={onAction}
          onJump={(task, rev, focusLineId, focusItemCode) => {
            if (
              !scope &&
              task.invitationId === invitationId &&
              !rev &&
              (!task.context?.versionId || task.context.versionId === versionId)
            ) {
              locateTaskQuoteLine(task, focusLineId, focusItemCode);
              return;
            }
            if (jump) {
              jump({
                task,
                stamp: Date.now(),
                revision: rev,
                focusLineId,
                focusItemCode,
              });
            } else {
              jumpFromAnywhere?.(task, {
                revDocId: rev,
                focusLineId,
                focusItemCode,
              });
            }
          }}
        />
      )}
      {source && (
        <ReviewSource
          projectId={projectId}
          docs={
            source.accept
              ? viewable
              : docs
                  .filter(
                    (d) =>
                      viewable.some((v) => v.id === d.id) ||
                      d.id === source.initial?.documentId,
                  )
                  .map((d) =>
                    previews.has(d.id) ? { ...d, hasPagePreview: true } : d,
                  )
          }
          initial={source.initial}
          onPick={
            source.accept
              ? (pin) => {
                  source.accept?.(pin);
                  setSource(undefined);
                }
              : undefined
          }
          onClose={() => setSource(undefined)}
        />
      )}
      {revision && revision.key === key && (
        <Revision
          host={host}
          key={revision.field.id}
          field={revision.field}
          pin={revision.pin}
          save={save}
          cancel={() => setRevision(undefined)}
        />
      )}
    </>
  );

  return {
    active,
    historical,
    disabled,
    busy: busy || deciding,
    activeListVersionNo,
    listChangeImpacts,
    openListChange,
    revokeListChange: revoke,
    locateQuoteLineByItemCode,
    origins: sheet?.origins,
    commercialFields:
      sheet?.fields.filter((f) => !f.lineId && f.quoteSection === 'commercial') ?? [],
    quoteFields,
    parts: (id:string) => includedFields(sheet,id),
    invitationTasks: tasks,
    exchanges: workspace?.correspondences ?? [],
    docs,
    supplierDisplay,
    roundNo: invitation.roundNo,
    deskOpen: open,
    deskDockedOpen,
    closeDesk: () => {
      setFocusedTask(null);
      setOpen(false);
    },
    openRound: (action: 'list'|'compose'='list', ids?: string[]) => {
      select({key,id:''});
      setSeed(undefined);
      setAll(false);
      setFocusedTask({id:'',action,ids,key,stamp:Date.now()});
      setOpen(true);
    },
    focusTask: (taskId: string,action:'inspect'|'verify'|'reply') => {
      select({key,id:''});
      setSeed(undefined);
      setAll(false);
      setFocusedTask({ id:taskId,action,key,stamp:Date.now() });
      setOpen(true);
    },
    onAction,
    editTask,
    verifyTaskInline,
    createInlineTask,
    onSelectEvent,
    boundFieldIds: (row: Line) =>
      new Set(reviewContents(row, sheet).fields.map((f) => f.id)),
    boundQuoteFieldIds: (section: 'technical' | 'commercial') => {
      const sectionFields = (sheet?.fields ?? []).filter(
        (f) => f.quoteSection === section,
      );
      if (section !== 'commercial') {
        return new Set(sectionFields.map((f) => f.id));
      }
      const boundTaskFieldIds = new Set(
        tasks
          .filter(
            (t) =>
              (!t.context?.versionId || t.context.versionId === versionId) &&
              t.context?.fieldId &&
              t.status !== 'resolved',
          )
          .map((t) => t.context!.fieldId!),
      );
      return new Set(
        sectionFields
          .filter((f) => !isPureValidityLabel(f.label) || boundTaskFieldIds.has(f.id))
          .map((f) => f.id),
      );
    },
    onCreate: onCreateTask,
    onCreateInternal,
    onView,
    onPick,
    locateTaskQuoteLine,
    openDesk: (id='') => {
      setFocusedTask(null);
      select({key,id});
      setSeed(undefined);
      setAll(false);
      setOpen(true);
    },
    showsReason: (row: Line) =>
      active &&
      reviewContents(row, sheet).suggestions.some(
        (s) =>
          !s.dismissed &&
          s.pins.length > 0 &&
          s.text.trim() === row.deviationNote?.trim(),
      ),
    direct,
    cards,
    overlay,
    selectLine: (id: string) => select({ key, id }),
    focus: focus?.key === key ? focus : undefined,
    suggested: (row: Line) =>
      reviewContents(row, sheet).suggestions.filter(
        (s) =>
          !s.dismissed &&
          !tasks.some(
            (t) =>
              t.context?.lineId === row.id && t.context.suggestionId === s.id,
          ),
      ).length,
    lineTasks: (row: Line) => activeTasksForQuoteLine(tasks, versionId, row),
    count: (id: string) => {
      const row = version?.lines.find((l) => l.id === id);
      if (row) return activeTasksForQuoteLine(tasks, versionId, row).length;
      return tasks.filter(
        (t) =>
          (!t.context?.versionId || t.context.versionId === versionId) &&
          getTaskLineIds(t).includes(id) &&
          ['open', 'sent', 'replied_pending_verify'].includes(t.status),
      ).length;
    },
  };
}

function Revision({
  host,
  field,
  pin,
  save,
  cancel,
}: {
  host?: HTMLElement | null;
  field: ReviewField;
  pin: ReviewPin;
  save: (f: ReviewField) => Promise<void>;
  cancel: () => void;
}) {
  const [value, setValue] = useState(field.value);
  const previousFocusRef = useRef<HTMLElement | null>(
    typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null,
  );
  const dirty = value !== field.value;
  return (
    <Dialog.Root
      open
      onOpenChange={(nextOpen) => {
        if (!nextOpen) cancel();
      }}
    >
      <Dialog.Portal container={host ?? undefined}>
        <Dialog.Overlay className="fixed inset-0 z-[219] bg-black/20" />
        <Dialog.Content
          data-slot="dialog-content"
          data-floating-overlay="open"
          onPointerDownOutside={(e) => {
            if (dirty) e.preventDefault();
          }}
          onInteractOutside={(e) => {
            if (dirty) e.preventDefault();
          }}
          onCloseAutoFocus={(e) => {
            e.preventDefault();
            const prev = previousFocusRef.current;
            if (
              prev &&
              prev !== document.body &&
              prev !== document.documentElement &&
              prev.isConnected &&
              !prev.closest('[inert]')
            ) {
              prev.focus({ preventScroll: true });
            } else {
              const fallback = document.querySelector<HTMLElement>(
                '[data-floating-overlay="open"] button, [data-expanded-pane="true"] [data-restore]',
              );
              fallback?.focus({ preventScroll: true });
            }
          }}
          className="fixed left-1/2 top-1/2 z-[220] w-[min(440px,94vw)] -translate-x-1/2 -translate-y-1/2 rounded-lg border bg-white p-4 text-sm shadow-lg"
        >
          <form
            className="space-y-3"
            onSubmit={(e) => {
              e.preventDefault();
              void save({ ...field, value, pins: [pin] }).catch(() => {});
            }}
          >
            <Dialog.Title className="font-semibold text-zinc-950">
              {field.label} · 修订件 P.{pin.page}
            </Dialog.Title>
            <Dialog.Description className="text-zinc-600">
              原摘录　{field.value}
            </Dialog.Description>
            <textarea
              autoFocus
              required
              className="w-full rounded-md border p-2"
              value={value}
              onChange={(e) => setValue(e.target.value)}
            />
            <div className="flex justify-end gap-3">
              <button type="button" onClick={cancel}>
                取消
              </button>
              <button className="rounded-md bg-zinc-900 px-3 py-1.5 text-white">
                更新摘录与依据
              </button>
            </div>
          </form>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
