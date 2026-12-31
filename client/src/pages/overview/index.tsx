import React, { useMemo, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Layers,
  MessageSquareWarning,
  Plus,
  Scale,
  Search,
  Send,
  UserCog,
  Users,
} from 'lucide-react';
import { toast } from 'sonner';
import * as api from '@client/src/api';
import { invalidateProjectQueries } from '@client/src/api/query-invalidation';
import { ProjectMembersDialog } from '@client/src/components/ProjectMembersDialog';
import { Badge } from '@client/src/components/ui/badge';
import { Button } from '@client/src/components/ui/button';
import { Input } from '@client/src/components/ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@client/src/components/ui/select';
import { Skeleton } from '@client/src/components/ui/skeleton';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@client/src/components/ui/table';
import { Textarea } from '@client/src/components/ui/textarea';
import { extractApiErrorMessage, formatDateShort } from '@client/src/utils/format';
import {
  CLARIFICATION_ISSUE_TYPE_LABELS,
  CLARIFICATION_SCOPE_KIND_LABELS,
  CLARIFICATION_STATUS_LABELS,
  type ClarificationDto,
  type ClarificationScopeKind,
  type InvitationProgressRow,
  type PackageScheduleRow,
} from '@shared/api.interface';

const formatExternalVersionOnly = (label: string | null | undefined): string =>
  (label ?? '').replace(/\s*·\s*录入更正\s*#\d+/g, '').trim();

const OverviewPage: React.FC = () => {
  const { projectId } = useParams<{ projectId: string }>();
  const queryClient = useQueryClient();

  const [viewTab, setViewTab] = useState<'invitations' | 'packages' | 'clarifications'>('invitations');
  const [clarScopeFilter, setClarScopeFilter] = useState<'all' | ClarificationScopeKind>('all');
  const [clarStatusFilter, setClarStatusFilter] = useState<'open' | 'closed' | 'all'>('open');
  const [todoQuery, setTodoQuery] = useState('');
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({});
  const [showNewTodo, setShowNewTodo] = useState<boolean>(false);
  const [newTodoScope, setNewTodoScope] = useState<'design_institute' | 'internal_decision'>(
    'design_institute',
  );
  const [newTodoQuestion, setNewTodoQuestion] = useState<string>('');
  const [newTodoSummary, setNewTodoSummary] = useState<string>('');
  const [resolvingClarId, setResolvingClarId] = useState<string | null>(null);
  const [createKey, setCreateKey] = useState(() => crypto.randomUUID());
  const [resolveVersion, setResolveVersion] = useState<number>();
  const [resolveNote, setResolveNote] = useState<string>('');
  const [membersOpen, setMembersOpen] = useState<boolean>(false);

  const {
    data: overview,
    isLoading,
    isError,
    error,
    refetch: refetchOverview,
  } = useQuery({
    queryKey: ['overview', projectId],
    queryFn: () => api.reporting.getProjectOverview(projectId as string),
    enabled: Boolean(projectId),
  });

  // 仅切到「澄清待办」页签时按需加载全量澄清明细，首屏只发 1 次 SQL 请求
  const {
    data: allClarifications = [],
    isLoading: clarsLoading,
    isSuccess: clarsLoaded,
  } = useQuery({
    queryKey: ['clarifications-all', projectId],
    queryFn: () => api.evaluation.listClarifications(projectId as string),
    enabled: Boolean(projectId && viewTab === 'clarifications'),
  });

  const createProjectTodoMutation = useMutation({
    mutationFn: () =>
      api.evaluation.createClarification(projectId as string, {
        scopeKind: newTodoScope,
        idempotencyKey: createKey,
        invitationId: null,
        issueType: newTodoScope === 'design_institute' ? 'design_verify' : 'owner_decision',
        question: newTodoQuestion.trim(),
        outboundSummary: newTodoSummary.trim() || undefined,
      }),
    retry: false,
    onSuccess: () => {
      toast.success(`已新增「${CLARIFICATION_SCOPE_KIND_LABELS[newTodoScope]}」待办`);
      setNewTodoQuestion('');
      setNewTodoSummary('');
      setCreateKey(crypto.randomUUID());
      setShowNewTodo(false);
      void invalidateProjectQueries(queryClient, projectId);
    },
    onError: (err: unknown) => toast.error(extractApiErrorMessage(err, '创建待办失败')),
  });

  const resolveClarMutation = useMutation({
    mutationFn: (cl: ClarificationDto) =>
      api.evaluation.resolveClarification(projectId as string, cl.id, {
        expectedLockVersion: resolveVersion,
        status: 'resolved',
        resolutionNote: resolveNote.trim(),
      }),
    retry: false,
    onSuccess: () => {
      toast.success('已核验关闭该事项');
      setResolvingClarId(null);
      setResolveNote('');
      void invalidateProjectQueries(queryClient, projectId);
    },
    onError: (err: unknown) => toast.error(extractApiErrorMessage(err, '关闭澄清失败')),
  });

  const openClarCount: number = useMemo(
    () =>
      allClarifications.filter(
        (c: ClarificationDto) => c.status !== 'resolved' && c.status !== 'accepted_deviation',
      ).length,
    [allClarifications],
  );

  const filteredClars: ClarificationDto[] = useMemo(
    () =>
      allClarifications.filter((c: ClarificationDto) => {
        const isClosed: boolean = c.status === 'resolved' || c.status === 'accepted_deviation';
        if (clarStatusFilter === 'open' && isClosed) return false;
        if (clarStatusFilter === 'closed' && !isClosed) return false;
        const sk: ClarificationScopeKind = c.scopeKind ?? 'supplier';
        if (clarScopeFilter !== 'all' && sk !== clarScopeFilter) return false;
        const q = todoQuery.trim().toLowerCase();
        return (
          !q ||
          [
            c.supplierName,
            c.title,
            c.guidance,
            c.question,
            c.ownerName,
            ...(c.itemCodes ?? []),
            overview?.invitations.find((i) => i.invitationId === c.invitationId)?.supplierShortName,
          ].some((value) => value?.toLowerCase().includes(q))
        );
      }),
    [allClarifications, clarScopeFilter, clarStatusFilter, todoQuery, overview],
  );

  const groups = useMemo(() => {
    const map = new Map<string, ClarificationDto[]>();
    for (const task of filteredClars) {
      const groupKey = task.invitationId ?? task.scopeKind ?? 'project';
      const list = map.get(groupKey) ?? [];
      list.push(task);
      map.set(groupKey, list);
    }
    return map;
  }, [filteredClars]);

  const toggleGroup = (key: string) => {
    setExpandedGroups((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  if (isError) {
    return (
      <div className="rounded-lg border border-red-200 bg-red-50/70 p-8 text-center space-y-3">
        <div className="text-sm font-semibold text-red-800">
          加载项目总控进度失败：{extractApiErrorMessage(error, '网络或服务异常')}
        </div>
        <div className="flex items-center justify-center gap-2">
          <Button type="button" size="sm" variant="outline" onClick={() => void refetchOverview()}>
            重新加载
          </Button>
          <Button type="button" size="sm" asChild>
            <Link to="/">返回项目列表</Link>
          </Button>
        </div>
      </div>
    );
  }

  if (isLoading || !overview) {
    return (
      <div className="space-y-5">
        <div className="flex items-end justify-between">
          <div className="space-y-2">
            <Skeleton className="h-7 w-72" />
            <Skeleton className="h-4 w-52" />
          </div>
          <Skeleton className="h-6 w-36" />
        </div>
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
          {Array.from({ length: 5 }).map((_, idx: number) => (
            <div
              key={idx}
              className="rounded-lg border border-slate-200 bg-white p-4 space-y-2"
            >
              <Skeleton className="h-4 w-24" />
              <Skeleton className="h-7 w-20" />
              <Skeleton className="h-3.5 w-32" />
            </div>
          ))}
        </div>
        <div className="rounded-lg border border-slate-200 bg-white p-5 space-y-3">
          {Array.from({ length: 6 }).map((_, idx: number) => (
            <Skeleton key={idx} className="h-11 w-full" />
          ))}
        </div>
      </div>
    );
  }

  const { summary } = overview;
  const canWrite = overview.canWrite !== false;
  const canViewPrice = overview.canViewPrice !== false;
  const canManageMembers = overview.canManageMembers === true;
  const openClarDisplay = clarsLoaded ? openClarCount : summary.openClarifications;

  const blockerBadgeClass = (row: InvitationProgressRow): string => {
    const label = row.waitingOnLabel || '';
    if (row.isOverdue || label.includes('待核') || label.includes('驳回') || label.includes('阻塞')) {
      return 'border-red-200 bg-red-50 text-red-700 font-medium';
    }
    if (label.includes('澄清')) {
      return 'border-slate-200 bg-slate-50 text-slate-700 font-medium';
    }
    if (label.includes('待回') || label.includes('待发') || label.includes('待核实')) {
      return 'border-amber-200 bg-amber-50/70 text-amber-800 font-medium';
    }
    if (row.waitingOn === 'none') {
      return 'border-slate-200 bg-slate-50 text-slate-600 font-normal';
    }
    return 'border-slate-200 bg-white text-slate-700 font-medium';
  };

  return (
    <div className="proc-page overview-page space-y-5">
      {/* 清爽开放页头 */}
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <span className="rounded border border-slate-200 bg-white px-2 py-0.5 font-mono text-xs font-medium text-slate-600">
              {overview.projectCode}
            </span>
            <h1 className="text-xl font-semibold tracking-tight text-slate-900">
              {overview.projectName}
            </h1>
          </div>
          <p className="mt-1 text-xs text-slate-500">
            总控进度一览 · 聚焦原件回函、本范围报价与待办澄清
          </p>
        </div>
        {canManageMembers ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="h-8 bg-white text-xs"
            onClick={() => setMembersOpen(true)}
          >
            <UserCog className="mr-1.5 h-3.5 w-3.5" />
            项目成员
          </Button>
        ) : null}
      </div>

      {/* 4 张核心进度轻卡片 */}
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Link
          to={`/projects/${projectId}/items`}
          className="group rounded-lg border border-slate-200 bg-white p-4 shadow-2xs transition-all hover:border-blue-200 hover:shadow-xs"
        >
          <div className="flex items-center justify-between text-xs font-medium text-slate-500">
            <span className="inline-flex items-center gap-1.5">
              <Layers className="h-3.5 w-3.5 text-slate-400 group-hover:text-blue-700" />
              采购设备
            </span>
            <ArrowRight className="h-3.5 w-3.5 text-slate-300 transition-transform group-hover:translate-x-0.5 group-hover:text-blue-700" />
          </div>
          <div className="mt-2 flex items-baseline gap-1.5 tabular-nums">
            <span className="text-2xl font-semibold tracking-tight text-slate-900">
              {summary.totalDemandItems}
            </span>
            <span className="text-xs text-slate-500">项</span>
          </div>
          <div className="mt-1 text-xs text-slate-500 tabular-nums">
            {summary.totalGroupItems > 0 ? `机组 ${summary.totalGroupItems} · ` : ''}
            主项 {summary.totalMainDemandItems ?? summary.totalDemandItems} · 配套{' '}
            {summary.totalSubDemandItems ?? 0}
          </div>
        </Link>

        <Link
          to={`/projects/${projectId}/workbench`}
          className="group rounded-lg border border-slate-200 bg-white p-4 shadow-2xs transition-all hover:border-blue-200 hover:shadow-xs"
        >
          <div className="flex items-center justify-between text-xs font-medium text-slate-500">
            <span className="inline-flex items-center gap-1.5">
              <Users className="h-3.5 w-3.5 text-slate-400 group-hover:text-blue-700" />
              活跃厂家
            </span>
            <ArrowRight className="h-3.5 w-3.5 text-slate-300 transition-transform group-hover:translate-x-0.5 group-hover:text-blue-700" />
          </div>
          <div className="mt-2 flex items-baseline gap-1.5 tabular-nums">
            <span className="text-2xl font-semibold tracking-tight text-slate-900">
              {summary.invitedUniqueSuppliers}
            </span>
            <span className="text-xs text-slate-500">家</span>
          </div>
          <div className="mt-1 text-xs text-slate-500 tabular-nums">
            已发询 {summary.activeInvitations} · 已收原件 {summary.invitationsWithAttachments}
            {summary.eliminatedUniqueSuppliers ? ` · 淘汰 ${summary.eliminatedUniqueSuppliers}` : ''}
          </div>
        </Link>

        <Link
          to={`/projects/${projectId}/workbench?tab=comparison`}
          className={`group rounded-lg border bg-white p-4 shadow-2xs transition-all hover:shadow-xs ${
            summary.heldInvitations > 0
              ? 'border-red-200 hover:border-red-300'
              : 'border-slate-200 hover:border-blue-200'
          }`}
        >
          <div className="flex items-center justify-between text-xs font-medium text-slate-500">
            <span className="inline-flex items-center gap-1.5">
              <Scale className="h-3.5 w-3.5 text-slate-400 group-hover:text-blue-700" />
              {canViewPrice ? '已报厂家与比价' : '已报厂家与技术对比'}
            </span>
            <ArrowRight className="h-3.5 w-3.5 text-slate-300 transition-transform group-hover:translate-x-0.5 group-hover:text-blue-700" />
          </div>
          <div className="mt-2 flex items-baseline gap-1.5 tabular-nums">
            <span className="text-2xl font-semibold tracking-tight text-slate-900">
              {summary.invitationsQuotedCurrentScope}
            </span>
            <span className="text-xs text-slate-400">/ {summary.activeInvitations} 已报</span>
          </div>
          <div className="mt-1 text-xs tabular-nums">
            {summary.heldInvitations > 0 && canViewPrice ? (
              <span className="font-medium text-red-700">
                {summary.heldInvitations} 家数据待核对
              </span>
            ) : (
              <span className="text-slate-500">
                {canViewPrice ? '点击进入并排比价与定标' : '点击进入并排技术对比'}
              </span>
            )}
          </div>
        </Link>

        <button
          type="button"
          onClick={() => setViewTab('clarifications')}
          className="group rounded-lg border border-slate-200 bg-white p-4 text-left shadow-2xs transition-all hover:border-blue-200 hover:shadow-xs"
        >
          <div className="flex items-center justify-between text-xs font-medium text-slate-500">
            <span className="inline-flex items-center gap-1.5">
              <MessageSquareWarning
                className={`h-3.5 w-3.5 ${
                  openClarDisplay > 0 ? 'text-amber-600' : 'text-slate-400'
                }`}
              />
              未结澄清待办
            </span>
            <ArrowRight className="h-3.5 w-3.5 text-slate-300 transition-transform group-hover:translate-x-0.5 group-hover:text-blue-700" />
          </div>
          <div className="mt-2 flex items-baseline gap-1.5 tabular-nums">
            <span className="text-2xl font-semibold tracking-tight text-slate-900">
              {openClarDisplay}
            </span>
            <span className="text-xs text-slate-500">项</span>
          </div>
          <div className="mt-1 text-xs tabular-nums">
            {summary.overdueInvitations > 0 ? (
              <span className="font-medium text-red-700">逾期 {summary.overdueInvitations} 家</span>
            ) : (
              <span className="text-slate-500">点击直达澄清总表</span>
            )}
          </div>
        </button>
      </div>

      {/* 主内容卡片：底部线式主 Tab + 高信噪比表格 */}
      <div className="overflow-hidden rounded-lg border border-slate-200 bg-white shadow-2xs">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 px-4">
          <div className="flex items-center gap-1" role="tablist" aria-label="项目概览视图">
            {(
              [
                ['invitations', '询价跟进', overview.invitations.length],
                ['packages', '分包进度', overview.packageSchedule.length],
                ['clarifications', '澄清待办', openClarDisplay],
              ] as const
            ).map(([key, label, count]) => {
              const active = viewTab === key;
              return (
                <button
                  key={key}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => setViewTab(key)}
                  className={`relative inline-flex h-11 items-center gap-1.5 px-3 text-[13px] font-medium transition-colors ${
                    active
                      ? 'text-[var(--m-graphite-dark)] font-semibold after:absolute after:inset-x-1 after:bottom-0 after:h-[2px] after:bg-[var(--m-graphite-dark)]'
                      : 'text-slate-500 hover:text-slate-900'
                  }`}
                >
                  <span>{label}</span>
                  <span
                    className={`rounded-full px-1.5 py-0.5 text-xs tabular-nums leading-none ${
                      key === 'clarifications' && count > 0
                        ? 'bg-amber-50 text-amber-800 border border-amber-200/80'
                        : active
                          ? 'bg-blue-50 text-[var(--m-graphite-dark)]'
                          : 'bg-slate-100 text-slate-500'
                    }`}
                  >
                    {count}
                  </span>
                </button>
              );
            })}
          </div>
        </div>

        {/* Tab 1：询价跟进 */}
        {viewTab === 'invitations' && (
          <div>
            {overview.invitations.length === 0 ? (
              <div className="p-12 text-center text-sm text-slate-500">
                {summary.totalDemandItems
                  ? '清单已就绪，可勾选设备发起询价，或直接在工作台选择厂家。'
                  : '尚无设备，请先新增设备或导入清单。'}
              </div>
            ) : (
              <Table className="progress-table">
                <TableHeader>
                  <TableRow className="bg-slate-50/90 hover:bg-slate-50/90">
                    <TableHead className="text-xs font-semibold text-slate-600">供应商 / 询价事项</TableHead>
                    <TableHead className="text-xs font-semibold text-slate-600">有效范围</TableHead>
                    <TableHead className="text-xs font-semibold text-slate-600">1. 原件回函</TableHead>
                    <TableHead className="text-xs font-semibold text-slate-600">2. 本范围报价</TableHead>
                    <TableHead className="text-xs font-semibold text-slate-600">当前卡点 / 风险提示</TableHead>
                    <TableHead className="text-xs font-semibold text-slate-600">负责人 / 截止</TableHead>
                    <TableHead className="text-right text-xs font-semibold text-slate-600">操作</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {overview.invitations.map((row: InvitationProgressRow) => {
                    const isHold = (row.waitingOnLabel || '').includes('待核');
                    return (
                      <TableRow
                        key={row.invitationId}
                        className={
                          row.isEliminated
                            ? 'bg-slate-50/70 opacity-60'
                            : isHold
                              ? 'bg-red-50/25 hover:bg-red-50/40'
                              : 'hover:bg-slate-50/80'
                        }
                      >
                        <TableCell className="py-3">
                          <div className="flex items-center gap-1.5">
                            <Link
                              to={`/projects/${projectId}/workbench?invitationId=${row.invitationId}`}
                              className={`text-sm font-semibold transition-colors ${
                                row.isEliminated
                                  ? 'text-slate-400 line-through'
                                  : 'text-slate-900 hover:text-blue-700'
                              }`}
                            >
                              {row.supplierShortName || row.supplierName}
                            </Link>
                            {row.isEliminated ? (
                              <Badge variant="secondary" className="text-xs text-slate-500">
                                已淘汰
                              </Badge>
                            ) : null}
                          </div>
                          <div className="mt-0.5 text-xs text-slate-500">
                            {row.roundTitle} · 第 {row.roundNo} 轮
                          </div>
                        </TableCell>
                        <TableCell className="py-3 text-xs tabular-nums">
                          <div className="font-medium text-slate-700">
                            <span className="hidden font-normal text-slate-400 max-[1100px]:inline">
                              范围{' '}
                            </span>
                            {row.scopeItemCount} 项
                          </div>
                          {row.pendingDraftCount > 0 ? (
                            <Badge variant="outline" className="mt-1 border-amber-300 bg-amber-50 text-amber-800">
                              {row.pendingDraftCount} 条待告知
                            </Badge>
                          ) : null}
                        </TableCell>
                        <TableCell className="py-3 text-xs">
                          {row.hasInboundAttachments ? (
                            <span className="inline-flex items-center gap-1 text-slate-600">
                              <CheckCircle2 className="h-3.5 w-3.5 text-emerald-600" />
                              已收原件
                            </span>
                          ) : (
                            <span className="inline-flex items-center rounded border border-amber-200 bg-amber-50/80 px-1.5 py-0.5 text-amber-800">
                              未收到
                            </span>
                          )}
                        </TableCell>
                        <TableCell className="py-3 text-xs">
                          {row.hasStructuredQuoteForCurrentScope ? (
                            <div className="space-y-0.5">
                              <span className="inline-flex items-center rounded border border-slate-200 bg-slate-50 px-2 py-0.5 font-mono text-xs font-medium text-slate-700">
                                {formatExternalVersionOnly(row.latestVersionLabel)}
                              </span>
                              {row.latestVersionMissingDocs.length > 0 ? (
                                <div className="text-xs font-medium text-amber-700">
                                  缺：{row.latestVersionMissingDocs.join('、')}
                                </div>
                              ) : null}
                            </div>
                          ) : row.originalStatus === 'held' && row.latestVersionLabel ? (
                            <div className="space-y-0.5">
                              <span className="inline-flex items-center rounded border border-red-200 bg-red-50 px-2 py-0.5 font-mono text-xs font-medium text-red-700">
                                {formatExternalVersionOnly(row.latestVersionLabel)} · 原表待核
                              </span>
                            </div>
                          ) : row.latestVersionLabel ? (
                            <div className="font-medium text-amber-800">
                              旧版 {formatExternalVersionOnly(row.latestVersionLabel)}（待重报）
                            </div>
                          ) : (
                            <span className="text-slate-400">未录报价</span>
                          )}
                        </TableCell>
                        <TableCell className="py-3">
                          <div className="flex items-center gap-1.5">
                            {row.isOverdue || isHold ? (
                              <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-red-600" />
                            ) : null}
                            <Badge
                              variant="outline"
                              className={`inline-flex items-center gap-1.5 text-xs ${blockerBadgeClass(row)}`}
                            >
                              {!row.isOverdue && !isHold && (row.waitingOnLabel || '').includes('澄清') ? (
                                <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-amber-500" aria-hidden="true" />
                              ) : null}
                              <span>{row.waitingOnLabel}</span>
                            </Badge>
                          </div>
                          <div
                            className={`mt-1 text-xs ${
                              isHold ? 'font-medium text-red-700' : 'text-slate-600'
                            }`}
                          >
                            {row.currentBlocker}
                          </div>
                        </TableCell>
                        <TableCell className="py-3 text-xs text-slate-600">
                          <div className="flex flex-col max-[1100px]:flex-row max-[1100px]:flex-wrap max-[1100px]:items-center max-[1100px]:gap-x-2">
                            <div className="whitespace-nowrap font-medium text-slate-700">
                              <span className="hidden font-normal text-slate-400 max-[1100px]:inline">
                                负责{' '}
                              </span>
                              {row.nextActionOwner || row.ownerName || '未指定'}
                            </div>
                            <div
                              className={`mt-0.5 whitespace-nowrap tabular-nums max-[1100px]:mt-0 ${
                                row.isOverdue ? 'font-semibold text-red-600' : 'text-slate-400'
                              }`}
                            >
                              <span className="hidden font-normal text-slate-400 max-[1100px]:inline">
                                · 截止{' '}
                              </span>
                              {row.dueDate || '未设期限'}
                            </div>
                          </div>
                        </TableCell>
                        <TableCell className="py-3 text-right">
                          <Button
                            size="sm"
                            variant="outline"
                            className="h-8 border-slate-200 bg-white px-3 text-xs font-medium text-[var(--m-graphite-dark)] hover:border-blue-200 hover:bg-blue-50 hover:text-blue-700"
                            asChild
                          >
                            <Link to={`/projects/${projectId}/workbench?invitationId=${row.invitationId}`}>
                              {canWrite ? '办理' : '查看'}
                            </Link>
                          </Button>
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            )}
          </div>
        )}

        {/* Tab 2：分包进度 */}
        {viewTab === 'packages' && (
          <div>
            {overview.packageSchedule.length === 0 ? (
              <div className="p-12 text-center space-y-2">
                <div className="text-sm font-medium text-slate-700">暂未建立分包方案</div>
                <p className="text-xs text-slate-500">
                  前往「清单与分包」可建立整包、拆包等多套候选分包方案。
                </p>
                <div className="pt-1">
                  <Button size="sm" variant="outline" asChild>
                    <Link to={`/projects/${projectId}/items`}>前往清单与分包</Link>
                  </Button>
                </div>
              </div>
            ) : (
              <Table>
                <TableHeader>
                  <TableRow className="bg-slate-50/90 hover:bg-slate-50/90">
                    <TableHead className="text-xs font-semibold text-slate-600">所属方案 / 采购包</TableHead>
                    <TableHead className="text-xs font-semibold text-slate-600">目标条目数</TableHead>
                    <TableHead className="text-xs font-semibold text-slate-600">已询厂家（去重）</TableHead>
                    <TableHead className="text-xs font-semibold text-slate-600">收原件 / 录报价</TableHead>
                    <TableHead className="text-xs font-semibold text-slate-600">待澄清 / 逾期</TableHead>
                    <TableHead className="text-xs font-semibold text-slate-600">当前首要卡点</TableHead>
                    <TableHead className="text-right text-xs font-semibold text-slate-600">快捷入口</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {overview.packageSchedule.map((pkg: PackageScheduleRow) => (
                    <TableRow key={pkg.packageId} className="hover:bg-slate-50/80">
                      <TableCell>
                        <div className="text-xs text-slate-500">{pkg.planName}</div>
                        <div className="font-medium text-slate-900">
                          {pkg.packageCode} · {pkg.packageName}
                        </div>
                      </TableCell>
                      <TableCell className="text-sm font-medium tabular-nums">{pkg.demandItemCount} 项</TableCell>
                      <TableCell className="text-sm tabular-nums">{pkg.invitedSupplierCount} 家</TableCell>
                      <TableCell className="text-xs text-slate-700 tabular-nums">
                        {pkg.receivedAttachmentSupplierCount} 收件 · {pkg.quotedCurrentScopeSupplierCount}{' '}
                        录价
                      </TableCell>
                      <TableCell className="text-xs tabular-nums">
                        <span className={pkg.openClarificationCount > 0 ? 'font-medium text-amber-800' : 'text-slate-600'}>
                          {pkg.openClarificationCount} 澄清
                        </span>
                        {' / '}
                        <span className={pkg.overdueInvitationCount > 0 ? 'font-medium text-red-700' : 'text-slate-500'}>
                          {pkg.overdueInvitationCount} 逾期
                        </span>
                      </TableCell>
                      <TableCell className="text-xs text-slate-600">{pkg.topBlocker}</TableCell>
                      <TableCell className="text-right">
                        <Button size="sm" variant="outline" className="h-8 text-xs" asChild>
                          <Link
                            to={`/projects/${projectId}/workbench?tab=comparison&packageId=${pkg.packageId}`}
                          >
                            {canViewPrice ? '按此包比价' : '按此包对比'}
                          </Link>
                        </Button>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
          </div>
        )}

        {/* Tab 3：澄清待办 */}
        {viewTab === 'clarifications' && (
          <div className="px-4 pb-4">
            {/* 全部统一 32px 高度的清爽筛选条 */}
            <div className="flex flex-wrap items-center gap-2.5 border-b border-slate-200 py-3">
              <div className="inline-flex h-8 items-center rounded-md border border-slate-200 bg-slate-100/80 p-0.5 text-xs">
                {(
                  [
                    ['open', '待处理', openClarCount],
                    ['closed', '已办结', allClarifications.length - openClarCount],
                    ['all', '全部', allClarifications.length],
                  ] as const
                ).map(([key, label, count]) => (
                  <button
                    key={key}
                    type="button"
                    aria-pressed={clarStatusFilter === key}
                    onClick={() => setClarStatusFilter(key)}
                    className={`h-[26px] rounded px-2.5 font-medium tabular-nums transition-colors ${
                      clarStatusFilter === key
                        ? 'bg-white text-[var(--m-graphite-dark)] shadow-2xs'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    {label} {clarsLoaded ? count : '…'}
                  </button>
                ))}
              </div>

              <Select
                value={clarScopeFilter}
                onValueChange={(v) => setClarScopeFilter(v as typeof clarScopeFilter)}
              >
                <SelectTrigger className="!h-8 w-[124px] bg-white text-xs" aria-label="待办对象">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">全部对象</SelectItem>
                  <SelectItem value="supplier">供应商</SelectItem>
                  <SelectItem value="design_institute">设计院</SelectItem>
                  <SelectItem value="internal_decision">内部决策</SelectItem>
                </SelectContent>
              </Select>

              <div className="relative w-72 max-w-full">
                <Search className="pointer-events-none absolute left-2.5 top-2 h-4 w-4 text-slate-400" />
                <Input
                  className="h-8 bg-white pl-8 text-xs"
                  value={todoQuery}
                  onChange={(e) => setTodoQuery(e.target.value)}
                  aria-label="搜索待办"
                  placeholder="搜厂家、设备编号、问题或负责人..."
                />
              </div>

              {canWrite ? (
                <Button
                  className="ml-auto h-8 bg-white text-xs"
                  size="sm"
                  variant="outline"
                  onClick={() => setShowNewTodo((v) => !v)}
                >
                  <Plus className="mr-1 h-3.5 w-3.5" />
                  {showNewTodo ? '收起登记' : '内部待办'}
                </Button>
              ) : null}
            </div>

            {canWrite && showNewTodo ? (
              <div className="mt-3 rounded-lg border border-slate-200 bg-slate-50/80 p-3.5 space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="inline-flex h-8 items-center rounded-md border border-slate-200 bg-white p-0.5 text-xs">
                    {(['design_institute', 'internal_decision'] as const).map((sk) => (
                      <button
                        key={sk}
                        type="button"
                        onClick={() => setNewTodoScope(sk)}
                        className={`h-7 rounded px-2.5 font-medium transition-colors ${
                          newTodoScope === sk
                            ? 'bg-[var(--m-graphite-dark)] text-white'
                            : 'text-slate-600 hover:text-slate-900'
                        }`}
                      >
                        {CLARIFICATION_SCOPE_KIND_LABELS[sk]}
                      </button>
                    ))}
                  </div>
                  <span className="text-xs text-slate-500">全项目级事项，无需绑定单一供应商</span>
                </div>
                <Textarea
                  rows={2}
                  className="bg-white text-xs"
                  placeholder={
                    newTodoScope === 'design_institute'
                      ? '写清需设计院复核的工况、图纸、电压/功率或配置疑问...'
                      : '写清需业主/老板拍板的选型、预算或分包决策事项...'
                  }
                  value={newTodoQuestion}
                  onChange={(e: React.ChangeEvent<HTMLTextAreaElement>) => setNewTodoQuestion(e.target.value)}
                />
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <Input
                    className="h-8 max-w-xs bg-white text-xs"
                    placeholder="简短背景/对应设备备注（可选）"
                    value={newTodoSummary}
                    onChange={(e: React.ChangeEvent<HTMLInputElement>) => setNewTodoSummary(e.target.value)}
                  />
                  <Button
                    type="button"
                    size="sm"
                    className="h-8 text-xs"
                    disabled={createProjectTodoMutation.isPending || !newTodoQuestion.trim()}
                    onClick={() => createProjectTodoMutation.mutate()}
                  >
                    <Send className="mr-1 h-3.5 w-3.5" />
                    {createProjectTodoMutation.isPending ? '保存中...' : '登记入总表'}
                  </Button>
                </div>
              </div>
            ) : null}

            {clarsLoading ? (
              <div className="mt-3 space-y-2">
                {Array.from({ length: 4 }).map((_, idx: number) => (
                  <Skeleton key={idx} className="h-14 w-full" />
                ))}
              </div>
            ) : filteredClars.length === 0 ? (
              <div className="mt-4 rounded-lg border border-dashed border-slate-200 p-10 text-center text-xs text-slate-500">
                当前筛选条件下没有澄清或待办记录
              </div>
            ) : (
              <div className="divide-y divide-slate-200">
                {[...groups.entries()].map(([key, items]) => {
                  const inv = overview.invitations.find((r) => r.invitationId === key);
                  const name =
                    inv?.supplierShortName ||
                    items[0].supplierName ||
                    CLARIFICATION_SCOPE_KIND_LABELS[items[0].scopeKind ?? 'internal_decision'];
                  const supplierCount = items.filter((t) => (t.scopeKind ?? 'supplier') === 'supplier').length;
                  const internalCount = items.length - supplierCount;
                  const isOpen = Boolean(todoQuery.trim() || expandedGroups[key]);
                  return (
                    <div key={key} className="py-1">
                      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-md px-2 py-2.5 transition-colors hover:bg-slate-50">
                        <button
                          type="button"
                          aria-expanded={isOpen}
                          onClick={() => toggleGroup(key)}
                          className="flex min-w-0 flex-1 items-center gap-2 text-left"
                        >
                          {isOpen ? (
                            <ChevronDown className="h-4 w-4 shrink-0 text-slate-500" />
                          ) : (
                            <ChevronRight className="h-4 w-4 shrink-0 text-slate-400" />
                          )}
                          <strong className="text-[13px] font-semibold text-slate-900">
                            {name}
                          </strong>
                          {inv && (
                            <span className="truncate text-xs text-slate-500">
                              {inv.roundTitle} · 第 {inv.roundNo} 轮
                            </span>
                          )}
                        </button>
                        <div className="flex shrink-0 items-center gap-3 text-xs tabular-nums">
                          {!!supplierCount && (
                            <span className="task-owner font-medium" data-owner="supplier">
                              向厂家澄清 {supplierCount} 项
                            </span>
                          )}
                          {!!internalCount && (
                            <span className="task-owner font-medium" data-owner="internal">
                              我方核实 {internalCount} 项
                            </span>
                          )}
                          {items[0].invitationId && (
                            <Link
                              className="inline-flex items-center gap-1 rounded px-2 py-1 text-xs font-medium text-blue-700 transition-colors hover:bg-blue-50 hover:text-blue-800"
                              to={`/projects/${projectId}/workbench?invitationId=${items[0].invitationId}&desk=tasks`}
                            >
                              {canWrite ? '去办理' : '查看'}
                              <ArrowRight className="h-3.5 w-3.5" />
                            </Link>
                          )}
                        </div>
                      </div>

                      {isOpen && (
                        <ol className="divide-y divide-slate-100 pb-2 pl-7 pr-2">
                          {items.map((cl, idx) => {
                            const isClosed =
                              cl.status === 'resolved' || cl.status === 'accepted_deviation';
                            const isResolving = resolvingClarId === cl.id;
                            const internal = (cl.scopeKind ?? 'supplier') !== 'supplier';
                            return (
                              <li key={cl.id} className="py-3 text-xs">
                                <div className="flex items-start gap-3">
                                  <span className="mt-0.5 w-5 shrink-0 tabular-nums text-slate-400">
                                    {idx + 1}.
                                  </span>
                                  <div className="min-w-0 flex-1 space-y-1.5">
                                    {!!cl.itemCodes?.length && (
                                      <div className="flex flex-wrap items-center gap-1">
                                        {cl.itemCodes.map((code) => (
                                          <span
                                            key={code}
                                            className="rounded border border-slate-200 bg-slate-50 px-1.5 py-0.5 font-mono text-xs text-slate-600"
                                          >
                                            {code}
                                          </span>
                                        ))}
                                      </div>
                                    )}
                                    <p className="text-[13px] leading-5 text-slate-900">
                                      {cl.title || cl.question}
                                    </p>
                                    {cl.guidance ? (
                                      <p className="text-xs leading-5 text-slate-600">
                                        建议处置：{cl.guidance}
                                      </p>
                                    ) : null}
                                    <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-slate-500">
                                      <span
                                        className="task-owner font-medium"
                                        data-owner={internal ? 'internal' : 'supplier'}
                                      >
                                        {internal
                                          ? cl.scopeKind === 'design_institute'
                                            ? '设计院核实'
                                            : '我方核实'
                                          : '向厂家澄清'}
                                      </span>
                                      <span>·</span>
                                      <span>
                                        {internal
                                          ? CLARIFICATION_SCOPE_KIND_LABELS[cl.scopeKind!]
                                          : CLARIFICATION_ISSUE_TYPE_LABELS[cl.issueType]}
                                      </span>
                                      <span>·</span>
                                      <span className="tabular-nums">
                                        {formatDateShort(cl.createdAt)} {cl.ownerName}
                                      </span>
                                    </div>
                                    {cl.outboundSummary && (
                                      <p className="text-slate-600">{cl.outboundSummary}</p>
                                    )}
                                    {cl.resolutionNote && (
                                      <p className="rounded bg-slate-50 px-2.5 py-1.5 text-slate-700">
                                        核验结论 · {cl.resolutionNote} {cl.resolvedBy}
                                      </p>
                                    )}
                                  </div>
                                  <div className="flex shrink-0 items-center gap-2 pt-0.5">
                                    <span
                                      className={`rounded px-2 py-0.5 text-xs ${
                                        isClosed
                                          ? 'bg-emerald-50 text-emerald-700'
                                          : internal
                                            ? 'bg-slate-100 text-slate-600'
                                            : 'bg-amber-50 text-amber-800'
                                      }`}
                                    >
                                      {internal && !isClosed
                                        ? '内部核对'
                                        : CLARIFICATION_STATUS_LABELS[cl.status]}
                                    </span>
                                    {canWrite && internal && cl.reviewTask && !isClosed && cl.invitationId && (
                                      <Link
                                        className="font-medium text-blue-700 underline-offset-4 hover:underline"
                                        to={`/projects/${projectId}/workbench?invitationId=${cl.invitationId}&desk=tasks&taskId=${cl.id}`}
                                      >
                                        去核实
                                      </Link>
                                    )}
                                    {canWrite && internal && !cl.reviewTask && !isClosed && !isResolving && (
                                      <button
                                        type="button"
                                        className="inline-flex items-center gap-1 font-medium text-blue-700 hover:underline"
                                        onClick={() => {
                                          setResolvingClarId(cl.id);
                                          setResolveVersion(cl.lockVersion);
                                          setResolveNote('');
                                        }}
                                      >
                                        <CheckCircle2 className="h-3.5 w-3.5" />
                                        记录结果
                                      </button>
                                    )}
                                  </div>
                                </div>
                                {isResolving ? (
                                  <div className="mt-2.5 ml-8 flex flex-wrap items-center gap-2 border-t border-amber-200/70 pt-2.5">
                                    <Input
                                      className="h-8 flex-1 bg-white text-xs"
                                      placeholder="填写核实/决策结论..."
                                      value={resolveNote}
                                      onChange={(e: React.ChangeEvent<HTMLInputElement>) =>
                                        setResolveNote(e.target.value)
                                      }
                                    />
                                    <Button
                                      type="button"
                                      size="sm"
                                      className="h-8 text-xs"
                                      disabled={
                                        resolveClarMutation.isPending ||
                                        !resolveNote.trim() ||
                                        resolveVersion !== cl.lockVersion
                                      }
                                      onClick={() => resolveClarMutation.mutate(cl)}
                                    >
                                      {resolveClarMutation.isPending ? '关闭中...' : '确认关闭'}
                                    </Button>
                                    <Button
                                      type="button"
                                      size="sm"
                                      variant="ghost"
                                      className="h-8 text-xs"
                                      onClick={() => setResolvingClarId(null)}
                                    >
                                      取消
                                    </Button>
                                  </div>
                                ) : null}
                              </li>
                            );
                          })}
                        </ol>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </div>
      {canManageMembers && projectId ? (
        <ProjectMembersDialog
          projectId={projectId}
          projectName={overview.projectName}
          open={membersOpen}
          onOpenChange={setMembersOpen}
        />
      ) : null}
    </div>
  );
};

export default OverviewPage;
