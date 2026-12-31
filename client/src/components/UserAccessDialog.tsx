import React, { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ArrowLeft,
  Check,
  Loader2,
  Search,
  ShieldCheck,
  SlidersHorizontal,
  Trash2,
  UserPlus,
  Users,
} from 'lucide-react';
import { toast } from 'sonner';
import * as api from '@client/src/api';
import { Badge } from '@client/src/components/ui/badge';
import { Button } from '@client/src/components/ui/button';
import { Checkbox } from '@client/src/components/ui/checkbox';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@client/src/components/ui/dialog';
import { Input } from '@client/src/components/ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@client/src/components/ui/select';
import { extractApiErrorMessage } from '@client/src/utils/format';
import type {
  AccessProjectSummaryDto,
  MemberSearchUserDto,
  ProjectAccessLevel,
  SaveUserAccessRequest,
  UserAccessOverviewItemDto,
} from '@shared/api.interface';

type AssignableLevel = SaveUserAccessRequest['projectGrants'][number]['accessLevel'];

const LEVEL_OPTIONS: Array<{ value: AssignableLevel; label: string; shortLabel: string; hint: string }> = [
  {
    value: 'operator',
    label: '操作员',
    shortLabel: '操作员',
    hint: '可完整操作所选项目的询价、报价与比价',
  },
  {
    value: 'viewer_with_price',
    label: '仅查看 · 可看价格',
    shortLabel: '仅查看 · 含价',
    hint: '只读所选项目的全部信息（含价格）',
  },
  {
    value: 'viewer_no_price',
    label: '仅查看 · 不看价格',
    shortLabel: '仅查看 · 不含价',
    hint: '只读清单、技术与对比，屏蔽全部价格与供应商文件',
  },
];

const LEVEL_SHORT_MAP: Record<ProjectAccessLevel, string> = {
  owner: '负责人',
  operator: '操作员',
  viewer_with_price: '仅查看·含价',
  viewer_no_price: '仅查看·不含价',
};

const LEVEL_BADGE_CLASS: Record<ProjectAccessLevel, string> = {
  owner: 'border-transparent bg-m-accent-bg text-m-accent',
  operator: 'border-transparent bg-m-canvas text-m-graphite',
  viewer_with_price: 'border-transparent bg-m-canvas text-m-graphite',
  viewer_no_price: 'border-transparent bg-m-canvas text-m-graphite',
};

function renderAvatar(name: string, avatar?: string | null) {
  if (avatar) {
    return (
      <img
        src={avatar}
        alt={name}
        className="h-8 w-8 shrink-0 rounded-full border border-slate-200 object-cover"
      />
    );
  }
  const initial = (name.trim() || '?').slice(0, 1);
  return (
    <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full border border-slate-200 bg-slate-100 text-xs font-semibold text-slate-700">
      {initial}
    </div>
  );
}

interface EditingTarget {
  mode: 'create' | 'edit';
  userId: string;
  userName: string;
  avatar?: string | null;
  email?: string | null;
  isCurrentUser: boolean;
}

export interface UserAccessDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** 从具体项目进入时传入，用于快捷筛选与添加新人时默认勾选该项目 */
  defaultProjectId?: string | null;
  defaultProjectName?: string;
}

export const UserAccessDialog: React.FC<UserAccessDialogProps> = ({
  open,
  onOpenChange,
  defaultProjectId = null,
  defaultProjectName,
}) => {
  const queryClient = useQueryClient();

  // 列表视图状态
  const [scopeFilter, setScopeFilter] = useState<'all' | 'current'>('all');
  const [listKeyword, setListKeyword] = useState('');

  // 编辑 / 添加视图状态
  const [editing, setEditing] = useState<EditingTarget | null>(null);
  const [isAdminDraft, setIsAdminDraft] = useState(false);
  const [defaultLevel, setDefaultLevel] = useState<AssignableLevel>('viewer_no_price');
  const [grantsDraft, setGrantsDraft] = useState<Record<string, AssignableLevel>>({});
  const [ownerLockedProjects, setOwnerLockedProjects] = useState<Set<string>>(new Set());

  // 搜索新人状态（仅 mode === 'create' 且未选人时使用）
  const [searchText, setSearchText] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');

  const {
    data: directory,
    isLoading,
    isError,
    error,
  } = useQuery({
    queryKey: ['admin-users-directory'],
    queryFn: api.access.listUserAccessDirectory,
    enabled: open,
  });

  const projects: AccessProjectSummaryDto[] = directory?.projects ?? [];
  const users: UserAccessOverviewItemDto[] = directory?.users ?? [];
  const userById = useMemo(() => new Map(users.map((u) => [u.userId, u])), [users]);

  const { data: candidates = [], isFetching: searching } = useQuery({
    queryKey: ['admin-user-search', debouncedQuery],
    queryFn: () => api.access.searchInternalUsers(debouncedQuery),
    enabled: Boolean(open && editing?.mode === 'create' && debouncedQuery.length > 0),
    staleTime: 30_000,
  });

  useEffect(() => {
    if (!open) {
      setEditing(null);
      setSearchText('');
      setDebouncedQuery('');
      setListKeyword('');
      setScopeFilter('all');
      return;
    }
    setScopeFilter('all');
  }, [open]);

  useEffect(() => {
    if (!open || editing?.mode !== 'create') return;
    const timer = window.setTimeout(() => {
      setDebouncedQuery(searchText.trim());
    }, 240);
    return () => window.clearTimeout(timer);
  }, [searchText, open, editing?.mode]);

  const loadExistingUserIntoDraft = (existing: UserAccessOverviewItemDto) => {
    setIsAdminDraft(existing.isAdmin);
    const nextGrants: Record<string, AssignableLevel> = {};
    const lockedOwners = new Set<string>();
    let firstAssignable: AssignableLevel | null = null;
    for (const g of existing.projectGrants) {
      if (g.accessLevel === 'owner') {
        nextGrants[g.projectId] = 'operator';
        lockedOwners.add(g.projectId);
      } else {
        nextGrants[g.projectId] = g.accessLevel;
        if (!firstAssignable) firstAssignable = g.accessLevel;
      }
    }
    setDefaultLevel(firstAssignable ?? 'viewer_no_price');
    setGrantsDraft(nextGrants);
    setOwnerLockedProjects(lockedOwners);
  };

  const openEditUser = (u: UserAccessOverviewItemDto) => {
    setEditing({
      mode: 'edit',
      userId: u.userId,
      userName: u.userName,
      avatar: u.avatar,
      email: u.email,
      isCurrentUser: u.isCurrentUser,
    });
    loadExistingUserIntoDraft(u);
  };

  const openCreateUser = () => {
    setEditing({
      mode: 'create',
      userId: '',
      userName: '',
      avatar: null,
      email: null,
      isCurrentUser: false,
    });
    setSearchText('');
    setDebouncedQuery('');
    setIsAdminDraft(false);
    setDefaultLevel('viewer_no_price');
    setOwnerLockedProjects(new Set());
    if (defaultProjectId && projects.some((p) => p.id === defaultProjectId)) {
      setGrantsDraft({ [defaultProjectId]: 'viewer_no_price' });
    } else {
      setGrantsDraft({});
    }
  };

  const pickSearchCandidate = (u: MemberSearchUserDto) => {
    const existing = userById.get(u.userId);
    setEditing({
      mode: 'create',
      userId: u.userId,
      userName: u.name,
      avatar: u.avatar,
      email: u.email,
      isCurrentUser: existing?.isCurrentUser === true,
    });
    setSearchText(u.name);
    if (existing) {
      loadExistingUserIntoDraft(existing);
    } else {
      setIsAdminDraft(false);
      setOwnerLockedProjects(new Set());
      if (defaultProjectId && projects.some((p) => p.id === defaultProjectId)) {
        setGrantsDraft({ [defaultProjectId]: defaultLevel });
      }
    }
  };

  const toggleProject = (projectId: string) => {
    setGrantsDraft((prev) => {
      const next = { ...prev };
      if (projectId in next) {
        delete next[projectId];
      } else {
        next[projectId] = defaultLevel;
      }
      return next;
    });
  };

  const selectAllProjects = () => {
    const next: Record<string, AssignableLevel> = {};
    for (const p of projects) {
      next[p.id] = grantsDraft[p.id] ?? defaultLevel;
    }
    setGrantsDraft(next);
  };

  const clearAllProjects = () => {
    setGrantsDraft((prev) => {
      const next: Record<string, AssignableLevel> = {};
      for (const pid of ownerLockedProjects) {
        if (pid in prev) next[pid] = prev[pid];
      }
      return next;
    });
  };

  const applyLevelToSelected = (level: AssignableLevel) => {
    setDefaultLevel(level);
    setGrantsDraft((prev) => {
      const keys = Object.keys(prev);
      if (keys.length === 0) return prev;
      const next: Record<string, AssignableLevel> = {};
      for (const pid of keys) {
        next[pid] = level;
      }
      return next;
    });
  };

  const saveMutation = useMutation({
    mutationFn: (payload: { userId: string; body: SaveUserAccessRequest }) =>
      api.access.saveUserAccess(payload.userId, payload.body),
    retry: false,
    onSuccess: (res) => {
      const name = editing?.userName || editing?.userId || '该同事';
      if (res.removed) {
        toast.success(`已移除「${name}」的全部项目权限`);
      } else if (res.user?.isAdmin) {
        toast.success(`已将「${res.user.userName}」设为系统管理员`);
      } else {
        const count = res.user?.projectGrants.length ?? 0;
        toast.success(`已保存「${res.user?.userName || name}」的权限（可访问 ${count} 个项目）`);
      }
      setEditing(null);
      setSearchText('');
      setDebouncedQuery('');
      void queryClient.invalidateQueries({ queryKey: ['admin-users-directory'] });
      void queryClient.invalidateQueries({ queryKey: ['admin-members'] });
      void queryClient.invalidateQueries({ queryKey: ['project-members'] });
      void queryClient.invalidateQueries({ queryKey: ['auth-me'] });
    },
    onError: (err: unknown) => toast.error(extractApiErrorMessage(err, '保存权限失败')),
  });

  const handleSave = () => {
    if (!editing?.userId) return;
    const projectGrants = isAdminDraft
      ? []
      : Object.entries(grantsDraft).map(([projectId, accessLevel]) => ({
          projectId,
          accessLevel,
        }));
    saveMutation.mutate({
      userId: editing.userId,
      body: {
        userName: editing.userName || undefined,
        isAdmin: isAdminDraft,
        projectGrants,
      },
    });
  };

  const handleRevokeAll = () => {
    if (!editing?.userId || editing.isCurrentUser) return;
    saveMutation.mutate({
      userId: editing.userId,
      body: {
        userName: editing.userName || undefined,
        isAdmin: false,
        projectGrants: [],
      },
    });
  };

  const filteredUsers = useMemo(() => {
    const kw = listKeyword.trim().toLowerCase();
    return users.filter((u) => {
      if (scopeFilter === 'current' && defaultProjectId) {
        const hasCurrent = u.isAdmin || u.projectGrants.some((g) => g.projectId === defaultProjectId);
        if (!hasCurrent) return false;
      }
      if (!kw) return true;
      return (
        u.userName.toLowerCase().includes(kw) ||
        u.userId.toLowerCase().includes(kw) ||
        (u.email ?? '').toLowerCase().includes(kw) ||
        u.projectGrants.some(
          (g) => g.projectCode.toLowerCase().includes(kw) || g.projectName.toLowerCase().includes(kw),
        )
      );
    });
  }, [users, scopeFilter, defaultProjectId, listKeyword]);

  const selectedProjectCount = Object.keys(grantsDraft).length;
  const canSubmit =
    Boolean(editing?.userId) &&
    !saveMutation.isPending &&
    (isAdminDraft || editing?.mode === 'edit' || selectedProjectCount > 0);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[88vh] max-w-2xl flex-col overflow-hidden p-0">
        {/* 顶栏 */}
        <DialogHeader className="shrink-0 border-b border-slate-200/90 px-5 py-4">
          <div className="flex items-center justify-between gap-3 pr-6">
            <div className="min-w-0">
              <DialogTitle className="flex items-center gap-2 text-base text-slate-900">
                {editing ? (
                  <button
                    type="button"
                    onClick={() => setEditing(null)}
                    className="inline-flex h-7 w-7 items-center justify-center rounded-md border border-slate-200 bg-white text-slate-600 transition-colors hover:bg-slate-50 hover:text-slate-900"
                    aria-label="返回人员列表"
                  >
                    <ArrowLeft className="h-3.5 w-3.5" />
                  </button>
                ) : (
                  <Users className="h-4 w-4 text-[var(--m-graphite-dark)]" />
                )}
                <span>
                  {editing
                    ? editing.mode === 'create'
                      ? '添加同事并分配项目'
                      : `配置权限 · ${editing.userName || editing.userId}`
                    : '人员与权限管理'}
                </span>
              </DialogTitle>
              <DialogDescription className="mt-1 text-xs text-slate-500">
                {editing
                  ? '选定本企业内部同事后，可一次勾选多个可访问项目并分别设定权限档位（外部联系人已禁用）。'
                  : '按人总览并配置所有采购项目权限；管理员自动拥有全部项目完整权限。'}
              </DialogDescription>
            </div>
            {!editing ? (
              <Button
                type="button"
                size="sm"
                className="h-8 shrink-0 px-3 text-xs"
                onClick={openCreateUser}
              >
                <UserPlus className="mr-1.5 h-3.5 w-3.5" />
                添加同事
              </Button>
            ) : null}
          </div>
        </DialogHeader>

        {/* 主体内容 */}
        {!editing ? (
          <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-hidden px-5 py-4">
            {/* 筛选与搜索条 */}
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="relative min-w-[200px] flex-1">
                <Search className="pointer-events-none absolute left-2.5 top-2.5 h-3.5 w-3.5 text-slate-400" />
                <Input
                  value={listKeyword}
                  onChange={(e) => setListKeyword(e.target.value)}
                  placeholder="按姓名或项目编号筛选..."
                  className="h-8 bg-white pl-8 text-xs"
                  aria-label="筛选已授权人员"
                />
              </div>
              {defaultProjectId ? (
                <div className="inline-flex rounded-md border border-slate-200 bg-slate-50 p-0.5 text-xs">
                  <button
                    type="button"
                    onClick={() => setScopeFilter('all')}
                    className={`rounded px-2.5 py-1 font-medium transition-colors ${
                      scopeFilter === 'all'
                        ? 'bg-white text-slate-900 shadow-2xs'
                        : 'text-slate-500 hover:text-slate-800'
                    }`}
                  >
                    全部人员 ({users.length})
                  </button>
                  <button
                    type="button"
                    onClick={() => setScopeFilter('current')}
                    className={`rounded px-2.5 py-1 font-medium transition-colors ${
                      scopeFilter === 'current'
                        ? 'bg-white text-slate-900 shadow-2xs'
                        : 'text-slate-500 hover:text-slate-800'
                    }`}
                  >
                    当前项目{defaultProjectName ? ` · ${defaultProjectName.slice(0, 6)}` : ''}
                  </button>
                </div>
              ) : (
                <span className="text-xs text-slate-500 tabular-nums">
                  共 {users.length} 人 · {projects.length} 个项目
                </span>
              )}
            </div>

            {/* 按人总览列表 */}
            <div className="min-h-0 flex-1 overflow-y-auto rounded-lg border border-slate-200 bg-white divide-y divide-slate-100">
              {isLoading ? (
                <div className="p-8 text-center text-xs text-slate-500">正在加载人员权限...</div>
              ) : isError ? (
                <div className="p-6 text-xs text-m-danger">
                  读取失败：{extractApiErrorMessage(error, '请稍后重试')}
                </div>
              ) : filteredUsers.length === 0 ? (
                <div className="p-8 text-center text-xs text-slate-500">
                  没有匹配的人员，点击右上角「添加同事」快速分配项目权限。
                </div>
              ) : (
                filteredUsers.map((u) => (
                  <div
                    key={u.userId}
                    className="flex flex-col gap-2.5 px-3.5 py-3 text-xs transition-colors hover:bg-slate-50/70 sm:flex-row sm:items-center sm:justify-between"
                  >
                    <div className="min-w-0 flex-1 space-y-1.5">
                      <div className="flex items-center gap-2.5">
                        {renderAvatar(u.userName || u.userId, u.avatar)}
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="truncate text-sm font-medium text-slate-900">
                              {u.userName || u.userId}
                            </span>
                            {u.isCurrentUser ? (
                              <Badge
                                variant="outline"
                                className="border-transparent bg-m-accent-bg text-xs text-m-accent"
                              >
                                当前账号
                              </Badge>
                            ) : null}
                            {u.isAdmin ? (
                              <Badge
                                variant="outline"
                                className="border-transparent bg-m-primary text-xs text-white"
                              >
                                <ShieldCheck className="mr-1 h-3 w-3" />
                                管理员
                              </Badge>
                            ) : null}
                          </div>
                          <div className="truncate text-xs text-slate-400 tabular-nums">
                            {u.email || `ID: ${u.userId}`}
                          </div>
                        </div>
                      </div>

                      {/* 名下可见项目权限标签 */}
                      <div className="flex flex-wrap items-center gap-1.5 pl-10">
                        {u.isAdmin ? (
                          <span className="text-xs text-slate-500">
                            自动拥有全部 {projects.length} 个项目（含新建项目）完整权限与供应商库维护权
                          </span>
                        ) : u.projectGrants.length === 0 ? (
                          <span className="text-xs text-slate-400">暂无可见项目</span>
                        ) : (
                          u.projectGrants.map((g) => (
                            <span
                              key={g.projectId}
                              title={`${g.projectCode} ${g.projectName}`}
                              className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-xs ${
                                LEVEL_BADGE_CLASS[g.accessLevel]
                              } ${
                                defaultProjectId && g.projectId === defaultProjectId
                                  ? 'ring-1 ring-slate-400/70'
                                  : ''
                              }`}
                            >
                              <span className="font-mono font-semibold">{g.projectCode}</span>
                              <span>·</span>
                              <span>{LEVEL_SHORT_MAP[g.accessLevel]}</span>
                            </span>
                          ))
                        )}
                      </div>
                    </div>

                    <div className="flex shrink-0 items-center justify-end pl-10 sm:pl-0">
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="h-8 bg-white px-2.5 text-xs"
                        disabled={u.isCurrentUser}
                        title={
                          u.isCurrentUser ? '当前登录管理员不可修改自身降级' : '选择可看项目与权限档位'
                        }
                        onClick={() => openEditUser(u)}
                      >
                        <SlidersHorizontal className="mr-1 h-3.5 w-3.5" />
                        {u.isCurrentUser ? '本人' : '配置权限'}
                      </Button>
                    </div>
                  </div>
                ))
              )}
            </div>
          </div>
        ) : (
          /* 添加 / 编辑单个同事：选人 -> 选身份 -> 一次勾多个项目并设档位 */
          <>
            <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4 text-xs">
              {/* Step 1：选择同事（添加态）或展示已选同事 */}
              {editing.mode === 'create' ? (
                <div className="space-y-2">
                  <div className="font-medium text-slate-700">1. 选择本企业内部同事</div>
                  <div className="relative">
                    <Search className="pointer-events-none absolute left-2.5 top-2.5 h-3.5 w-3.5 text-slate-400" />
                    <Input
                      value={searchText}
                      onChange={(e) => {
                        setSearchText(e.target.value);
                        if (editing.userId && e.target.value.trim() !== editing.userName) {
                          setEditing((prev) =>
                            prev ? { ...prev, userId: '', userName: '', avatar: null, email: null } : null,
                          );
                        }
                      }}
                      placeholder="输入同事姓名或邮箱搜索企业通讯录..."
                      className="h-8 bg-white pl-8 text-xs"
                      aria-label="搜索企业内部同事"
                    />
                    {searching ? (
                      <Loader2 className="absolute right-2.5 top-2.5 h-3.5 w-3.5 animate-spin text-slate-400" />
                    ) : null}
                  </div>

                  {editing.userId ? (
                    <div className="flex items-center justify-between rounded-lg border border-m-accent-border bg-m-accent-bg/60 px-3 py-2">
                      <div className="flex min-w-0 items-center gap-2.5">
                        {renderAvatar(editing.userName, editing.avatar)}
                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5">
                            <span className="truncate font-medium text-slate-900">
                              {editing.userName}
                            </span>
                            {userById.has(editing.userId) ? (
                              <Badge variant="outline" className="bg-white text-xs text-slate-600">
                                已带出当前权限
                              </Badge>
                            ) : null}
                          </div>
                          <div className="truncate text-xs text-slate-500 tabular-nums">
                            {editing.email || `ID: ${editing.userId}`}
                          </div>
                        </div>
                      </div>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        className="h-7 px-2 text-xs text-slate-500"
                        onClick={() => {
                          setEditing((prev) =>
                            prev
                              ? { ...prev, userId: '', userName: '', avatar: null, email: null }
                              : null,
                          );
                          setSearchText('');
                          setDebouncedQuery('');
                        }}
                      >
                        重选
                      </Button>
                    </div>
                  ) : debouncedQuery.length > 0 ? (
                    <div className="max-h-40 overflow-auto rounded-lg border border-slate-200 bg-white divide-y divide-slate-100">
                      {searching ? (
                        <div className="px-3 py-3 text-slate-500">正在搜索企业通讯录...</div>
                      ) : candidates.length === 0 ? (
                        <div className="px-3 py-3 text-slate-500">未找到匹配的本企业内部同事</div>
                      ) : (
                        candidates.map((u) => {
                          const existing = userById.get(u.userId);
                          return (
                            <button
                              key={u.userId}
                              type="button"
                              onClick={() => pickSearchCandidate(u)}
                              className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left transition-colors hover:bg-slate-50"
                            >
                              <div className="flex min-w-0 items-center gap-2">
                                {renderAvatar(u.name, u.avatar)}
                                <div className="min-w-0">
                                  <div className="truncate font-medium text-slate-900">{u.name}</div>
                                  <div className="truncate text-xs text-slate-500">
                                    {[u.departmentName, u.email].filter(Boolean).join(' · ') ||
                                      '企业内部成员'}
                                  </div>
                                </div>
                              </div>
                              {existing ? (
                                <Badge variant="outline" className="shrink-0 text-xs text-slate-500">
                                  {existing.isAdmin
                                    ? '已是管理员'
                                    : `已有 ${existing.projectGrants.length} 个项目`}
                                </Badge>
                              ) : null}
                            </button>
                          );
                        })
                      )}
                    </div>
                  ) : null}
                </div>
              ) : (
                <div className="flex items-center gap-2.5 rounded-lg border border-slate-200 bg-slate-50/70 px-3 py-2.5">
                  {renderAvatar(editing.userName || editing.userId, editing.avatar)}
                  <div className="min-w-0">
                    <div className="truncate text-sm font-medium text-slate-900">
                      {editing.userName || editing.userId}
                    </div>
                    <div className="truncate text-xs text-slate-500 tabular-nums">
                      {editing.email || `ID: ${editing.userId}`}
                    </div>
                  </div>
                </div>
              )}

              {/* Step 2：身份二选一 */}
              <div className="space-y-2">
                <div className="font-medium text-slate-700">
                  {editing.mode === 'create' ? '2. 选择系统身份' : '系统身份'}
                </div>
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <button
                    type="button"
                    onClick={() => setIsAdminDraft(false)}
                    className={`flex flex-col items-start gap-1 rounded-lg border p-3 text-left transition-colors ${
                      !isAdminDraft
                        ? 'border-[var(--m-graphite-dark)] bg-slate-50/90 ring-1 ring-[var(--m-graphite-dark)]'
                        : 'border-slate-200 bg-white hover:border-slate-300'
                    }`}
                  >
                    <div className="flex w-full items-center justify-between">
                      <span className="font-semibold text-slate-900">普通成员（按项目勾选）</span>
                      {!isAdminDraft ? (
                        <Check className="h-3.5 w-3.5 text-[var(--m-graphite-dark)]" />
                      ) : null}
                    </div>
                    <span className="text-xs text-slate-500">
                      仅能看到下方勾选的项目，每个项目可单独选操作员或仅查看
                    </span>
                  </button>

                  <button
                    type="button"
                    onClick={() => setIsAdminDraft(true)}
                    className={`flex flex-col items-start gap-1 rounded-lg border p-3 text-left transition-colors ${
                      isAdminDraft
                        ? 'border-[var(--m-graphite-dark)] bg-slate-50/90 ring-1 ring-[var(--m-graphite-dark)]'
                        : 'border-slate-200 bg-white hover:border-slate-300'
                    }`}
                  >
                    <div className="flex w-full items-center justify-between">
                      <span className="inline-flex items-center gap-1 font-semibold text-slate-900">
                        <ShieldCheck className="h-3.5 w-3.5" />
                        系统管理员
                      </span>
                      {isAdminDraft ? (
                        <Check className="h-3.5 w-3.5 text-[var(--m-graphite-dark)]" />
                      ) : null}
                    </div>
                    <span className="text-xs text-slate-500">
                      自动拥有全部项目完整权限、新建/删除项目、维护供应商库与人员管理
                    </span>
                  </button>
                </div>
              </div>

              {/* Step 3：勾选可访问项目并选档位（普通成员时展示） */}
              {!isAdminDraft ? (
                <div className="space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="font-medium text-slate-700">
                      {editing.mode === 'create' ? '3. ' : ''}选择可访问的项目与权限（已选{' '}
                      <span className="tabular-nums font-semibold text-slate-900">
                        {selectedProjectCount}
                      </span>{' '}
                      / {projects.length}）
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="h-7 bg-white px-2 text-xs"
                        onClick={selectAllProjects}
                        disabled={projects.length === 0}
                      >
                        全选全部项目
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        className="h-7 px-2 text-xs text-slate-500"
                        onClick={clearAllProjects}
                        disabled={selectedProjectCount === 0}
                      >
                        清空
                      </Button>
                    </div>
                  </div>

                  {/* 批量档位快捷栏 */}
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200/90 bg-slate-50/70 px-3 py-2">
                    <span className="text-xs text-slate-600">
                      默认 / 批量档位（新勾项目默认套用，也可统一改已选）：
                    </span>
                    <Select
                      value={defaultLevel}
                      onValueChange={(v) => applyLevelToSelected(v as AssignableLevel)}
                    >
                      <SelectTrigger
                        className="!h-7 w-[166px] bg-white text-xs"
                        aria-label="选择默认或批量权限档位"
                      >
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {LEVEL_OPTIONS.map((opt) => (
                          <SelectItem key={opt.value} value={opt.value} className="text-xs">
                            {opt.label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>

                  {projects.length === 0 ? (
                    <div className="rounded-lg border border-dashed border-slate-200 p-6 text-center text-slate-500">
                      当前系统还没有采购项目。
                    </div>
                  ) : (
                    <div className="rounded-lg border border-slate-200 bg-white divide-y divide-slate-100">
                      {projects.map((p) => {
                        const checked = p.id in grantsDraft;
                        const level = grantsDraft[p.id] ?? defaultLevel;
                        const isOwnerLocked = ownerLockedProjects.has(p.id);
                        return (
                          <div
                            key={p.id}
                            className={`flex flex-wrap items-center justify-between gap-2 px-3 py-2.5 transition-colors ${
                              checked ? 'bg-slate-50/60' : 'hover:bg-slate-50/40'
                            }`}
                          >
                            <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-2.5">
                              <Checkbox
                                checked={checked}
                                disabled={isOwnerLocked}
                                onCheckedChange={() => toggleProject(p.id)}
                                aria-label={`授权项目 ${p.code} ${p.name}`}
                              />
                              <div className="min-w-0">
                                <div className="flex items-center gap-1.5">
                                  <span className="font-mono font-semibold text-slate-900">
                                    {p.code}
                                  </span>
                                  <span className="truncate font-medium text-slate-800">
                                    {p.name}
                                  </span>
                                  {isOwnerLocked ? (
                                    <Badge
                                      variant="outline"
                                      className="border-transparent bg-m-accent-bg text-xs text-m-accent"
                                    >
                                      项目负责人
                                    </Badge>
                                  ) : null}
                                </div>
                              </div>
                            </label>

                            {isOwnerLocked ? (
                              <span className="text-xs text-slate-500">完整权限</span>
                            ) : checked ? (
                              <Select
                                value={level}
                                onValueChange={(v) =>
                                  setGrantsDraft((prev) => ({
                                    ...prev,
                                    [p.id]: v as AssignableLevel,
                                  }))
                                }
                              >
                                <SelectTrigger
                                  className={`!h-8 w-[166px] text-xs ${LEVEL_BADGE_CLASS[level]}`}
                                  aria-label={`设置 ${p.code} 权限档位`}
                                >
                                  <SelectValue />
                                </SelectTrigger>
                                <SelectContent>
                                  {LEVEL_OPTIONS.map((opt) => (
                                    <SelectItem
                                      key={opt.value}
                                      value={opt.value}
                                      className="text-xs"
                                    >
                                      {opt.label}
                                    </SelectItem>
                                  ))}
                                </SelectContent>
                              </Select>
                            ) : (
                              <span className="px-2 text-xs text-slate-400">不可见</span>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              ) : (
                <div className="rounded-lg border border-m-accent-border/80 bg-m-accent-bg/50 px-3.5 py-3 text-xs text-m-body">
                  设为系统管理员后，无需单独勾选项目——将自动拥有当前全部 {projects.length}{' '}
                  个项目及未来新建项目的完整权限。
                </div>
              )}
            </div>

            <DialogFooter className="shrink-0 flex-row items-center justify-between gap-2 border-t border-slate-200/90 bg-slate-50/50 px-5 py-3">
              <div>
                {editing.mode === 'edit' && !editing.isCurrentUser ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="h-8 px-2.5 text-xs text-m-danger hover:bg-m-danger-bg hover:text-m-danger"
                    disabled={saveMutation.isPending}
                    onClick={handleRevokeAll}
                  >
                    <Trash2 className="mr-1 h-3.5 w-3.5" />
                    移除全部权限
                  </Button>
                ) : null}
              </div>
              <div className="flex items-center gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="h-8 bg-white text-xs"
                  disabled={saveMutation.isPending}
                  onClick={() => setEditing(null)}
                >
                  取消
                </Button>
                <Button
                  type="button"
                  size="sm"
                  className="h-8 px-4 text-xs"
                  disabled={!canSubmit}
                  onClick={handleSave}
                >
                  {saveMutation.isPending ? (
                    <>
                      <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
                      保存中...
                    </>
                  ) : (
                    '保存权限'
                  )}
                </Button>
              </div>
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
};
