import { OneLine } from '../../components/OneLine';
import {FollowList} from '../workbench/Follow';
import React, { useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Archive, ArchiveRestore, ArrowRight, FolderPlus, Layers, Trash2, UserCog, Users } from 'lucide-react';
import { toast } from 'sonner';
import * as api from '@client/src/api';
import { ProjectMembersDialog } from '@client/src/components/ProjectMembersDialog';
import { Badge } from '@client/src/components/ui/badge';
import { Button } from '@client/src/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@client/src/components/ui/dialog';
import { Input } from '@client/src/components/ui/input';
import { Label } from '@client/src/components/ui/label';
import { Skeleton } from '@client/src/components/ui/skeleton';
import { Textarea } from '@client/src/components/ui/textarea';
import { extractApiErrorMessage, formatDateShort } from '@client/src/utils/format';
import { PROJECT_STATUS_LABELS, type ProjectDto } from '@shared/api.interface';

const ProjectsPage: React.FC = () => {
  const queryClient = useQueryClient();
  const [openCreate, setOpenCreate] = useState<boolean>(false);
  const [deleteTarget, setDeleteTarget] = useState<ProjectDto | null>(null);
  const [membersTarget, setMembersTarget] = useState<ProjectDto | null>(null);
  const [code, setCode] = useState<string>('');
  const [name, setName] = useState<string>('');
  const [description, setDescription] = useState<string>('');
  const [currency, setCurrency] = useState<string>('CNY');

  const { data: me } = useQuery({
    queryKey: ['auth-me'],
    queryFn: api.access.getCurrentUserAccess,
    staleTime: 60_000,
  });

  const { data: projects = [], isLoading, isError, refetch } = useQuery({
    queryKey: ['projects'],
    queryFn: api.requirements.listProjects,
  });

  const canCreateProject = me ? me.canCreateProject : false;
  const hasAnyProject = Boolean(me?.hasAnyProject || projects.length > 0);

  const createMutation = useMutation({
    mutationFn: api.requirements.createProject,
    retry: false,
    onSuccess: () => {
      toast.success('项目创建成功');
      setOpenCreate(false);
      setCode('');
      setName('');
      setDescription('');
      void queryClient.invalidateQueries({ queryKey: ['projects'] });
    },
    onError: (err: unknown) => toast.error(extractApiErrorMessage(err, '创建项目失败')),
  });

  const [showFollow,setShowFollow]=useState(false);
  const [archive,setArchive]=useState<ProjectDto|null>(null);
  const changeStatus=useMutation({
    mutationFn:(p:ProjectDto)=>api.requirements.updateProject(p.id,{expectedLockVersion:p.lockVersion,status:p.status==='archived'?'active':'archived'}),
    retry:false,onSuccess:()=>{setArchive(null);for(const key of ['projects','project','follow'])void queryClient.invalidateQueries({queryKey:[key]})},
    onError:e=>toast.error(extractApiErrorMessage(e,'项目状态未更改'))
  });
  const deleteMutation = useMutation({
    mutationFn: api.requirements.deleteProject,
    retry: false,
    onSuccess: () => {
      toast.success('项目已删除');
      setDeleteTarget(null);
      void queryClient.invalidateQueries({ queryKey: ['projects'] });
    },
    onError: (err: unknown) => toast.error(extractApiErrorMessage(err, '删除项目失败')),
  });

  return (
    <div className="proc-page project-page space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-slate-900">采购项目</h1>
          <p className="mt-0.5 text-xs text-slate-500">
            按项目管理设备清单、分包询价与报价比选，供应商档案跨项目复用。
          </p>
        </div>
        <div className="flex items-center gap-2">
          {hasAnyProject ? (
            <Button size="sm" variant="outline" className="bg-white" aria-expanded={showFollow} onClick={()=>setShowFollow(v=>!v)}>
              {showFollow ? '收起跨项目待办' : '跨项目待办'}
            </Button>
          ) : null}
          {canCreateProject ? (
            <Button size="sm" onClick={() => setOpenCreate(true)}>
              <FolderPlus className="mr-1.5 h-4 w-4" />
              新建采购项目
            </Button>
          ) : null}
        </div>
      </div>
      {showFollow && <div className="project-follow"><FollowList/></div>}
      {isLoading ? (
        <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-3">
          {Array.from({ length: 3 }).map((_, idx: number) => (
            <div key={idx} className="rounded-xl border border-zinc-200 bg-white p-5 space-y-3">
              <div className="flex items-center gap-2">
                <Skeleton className="h-5 w-20" />
                <Skeleton className="h-5 w-14" />
              </div>
              <Skeleton className="h-5 w-2/3" />
              <Skeleton className="h-4 w-full" />
              <div className="flex items-center justify-between border-t border-zinc-100 pt-3">
                <Skeleton className="h-4 w-24" />
                <Skeleton className="h-8 w-24" />
              </div>
            </div>
          ))}
        </div>
      ) : isError ? (
        <div role="alert" className="rounded-lg border p-6">
          项目读取失败，请检查连接或项目权限。
          <Button variant="outline" className="ml-3" onClick={() => void refetch()}>重试</Button>
        </div>
      ) : projects.length === 0 ? (
        canCreateProject ? (
          <div className="rounded-xl border border-dashed border-zinc-300 bg-white p-12 text-center">
            <div className="text-base font-medium text-zinc-800">还没有采购项目</div>
            <p className="mt-1 text-sm text-zinc-500">
              点击右上角「新建采购项目」，导入标准化清单，即可开始分包与邀请询价。
            </p>
            <Button className="mt-4" onClick={() => setOpenCreate(true)}>
              <FolderPlus className="mr-2 h-4 w-4" />
              立即新建第一个项目
            </Button>
          </div>
        ) : (
          <div className="rounded-xl border border-dashed border-zinc-300 bg-white p-12 text-center space-y-2">
            <div className="text-base font-medium text-zinc-800">你尚未加入任何采购项目</div>
            <p className="mx-auto max-w-md text-xs leading-5 text-zinc-500">
              请联系管理员将你加入对应的采购项目并分配权限后，刷新页面即可查看。
            </p>
          </div>
        )
      ) : (
        <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-3">
          {projects.map((p: ProjectDto) => (
            <div
              key={p.id}
              className="flex flex-col justify-between rounded-lg border border-m-border bg-white p-5 shadow-2xs transition-all hover:border-m-rule hover:shadow-sm"
            >
              <div className="space-y-3">
                <div className="space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex min-w-0 flex-wrap items-center gap-2">
                      <span className="rounded border border-slate-200 bg-slate-50 px-2 py-0.5 font-mono text-xs font-medium text-slate-700">
                        {p.code}
                      </span>
                      <Badge variant="secondary" className="bg-m-accent-bg text-xs font-medium text-m-accent">
                        {PROJECT_STATUS_LABELS[p.status]}
                      </Badge>
                      {p.canWrite === false ? (
                        <Badge
                          variant="outline"
                          className={
                            p.canViewPrice === false
                              ? 'border-transparent bg-m-canvas text-xs text-m-graphite'
                              : 'border-slate-200 bg-slate-50 text-xs text-slate-600'
                          }
                        >
                          {p.canViewPrice === false ? '仅查看 · 不含价' : '仅查看'}
                        </Badge>
                      ) : !p.canManageMembers && !me?.isAdmin ? (
                        <Badge variant="outline" className="border-transparent bg-m-positive-bg text-xs text-m-positive">
                          操作员
                        </Badge>
                      ) : null}
                    </div>
                    {(p.canManageMembers || p.canDelete) && (
                      <div className="flex shrink-0 items-center gap-0.5" role="group" aria-label="项目操作">
                        {p.canManageMembers ? (
                          <Button
                            type="button"
                            size="icon"
                            variant="ghost"
                            aria-label="项目成员管理"
                            title="项目成员管理"
                            className="h-8 w-8 text-m-muted hover:bg-m-canvas hover:text-m-ink"
                            onClick={() => setMembersTarget(p)}
                          >
                            <UserCog className="h-4 w-4" />
                          </Button>
                        ) : null}
                        {p.canDelete && p.status !== 'cancelled' && (
                          <Button
                            type="button"
                            size="icon"
                            variant="ghost"
                            aria-label={p.status === 'archived' ? '恢复项目' : '归档项目'}
                            title={p.status === 'archived' ? '恢复项目' : '归档项目'}
                            className="h-8 w-8 text-slate-400 hover:bg-slate-100 hover:text-slate-800"
                            onClick={() => setArchive(p)}
                          >
                            {p.status === 'archived' ? (
                              <ArchiveRestore className="h-4 w-4" />
                            ) : (
                              <Archive className="h-4 w-4" />
                            )}
                          </Button>
                        )}
                        {p.canDelete && (
                          <Button
                            type="button"
                            size="icon"
                            variant="ghost"
                            aria-label="删除项目"
                            title="删除项目"
                            className="h-8 w-8 text-m-hint hover:bg-m-danger-bg hover:text-m-danger"
                            onClick={() => setDeleteTarget(p)}
                          >
                            <Trash2 className="h-4 w-4" />
                          </Button>
                        )}
                      </div>
                    )}
                  </div>
                  <h2 className="text-base font-semibold leading-snug text-slate-900">
                    <Link
                      to={`/projects/${p.id}/overview`}
                      className="block truncate transition-colors hover:text-m-accent"
                      title={p.name}
                    >
                      {p.name}
                    </Link>
                  </h2>
                </div>

                {p.description ? (
                  <div className="text-xs leading-5 text-slate-600"><OneLine text={p.description} /></div>
                ) : null}

                <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-slate-600">
                  <span className="inline-flex items-center gap-1 tabular-nums">
                    <Layers className="h-3.5 w-3.5 text-slate-400" />
                    需求条目：{p.itemCount ?? 0}
                  </span>
                  <span className="inline-flex items-center gap-1 tabular-nums">
                    <Users className="h-3.5 w-3.5 text-slate-400" />
                    询价记录：{p.invitationCount ?? 0}
                  </span>
                  <span className="text-slate-500">币种：{p.defaultCurrency}</span>
                </div>
              </div>

              <div className="mt-4 flex flex-wrap gap-2 items-center justify-between border-t border-slate-100 pt-3">
                <span className="text-xs text-slate-500 tabular-nums">创建于 {formatDateShort(p.createdAt)}</span>
                <div className="flex items-center gap-2">
                  <Button size="sm" variant="outline" asChild>
                    <Link to={`/projects/${p.id}/items`}>清单与分包</Link>
                  </Button>
                  <Button size="sm" asChild>
                    <Link to={`/projects/${p.id}/overview`}>
                      项目概览
                      <ArrowRight className="ml-1 h-3.5 w-3.5" />
                    </Link>
                  </Button>
                </div>
              </div>
            </div>
          ))}
        </div>
      )}

      <Dialog
        open={Boolean(deleteTarget)}
        onOpenChange={(open: boolean) => {
          if (!open) setDeleteTarget(null);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>确认删除项目？</DialogTitle>
          </DialogHeader>
          <div className="py-2 text-sm text-zinc-600">
            确认删除项目「{deleteTarget?.name}」及其下全部条目、询价与报价记录吗？此操作不可撤销。
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setDeleteTarget(null)}>
              取消
            </Button>
            <Button
              variant="destructive"
              disabled={deleteMutation.isPending}
              onClick={() => {
                if (deleteTarget) deleteMutation.mutate(deleteTarget.id);
              }}
            >
              {deleteMutation.isPending ? '删除中...' : '确认删除'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={!!archive} onOpenChange={(open) => { if (!open) setArchive(null); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{archive?.status === 'archived' ? '恢复' : '归档'}项目 · {archive?.name}</DialogTitle>
            <DialogDescription>
              {archive?.status === 'archived'
                ? '恢复后可继续跟进本项目的询价记录。'
                : `本项目的 ${archive?.invitationCount ?? 0} 条询价将移出跨项目待办。归档后仍可查阅，已发询价、采购锁定和订单承诺继续保留。`}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setArchive(null)}>取消</Button>
            <Button disabled={changeStatus.isPending} onClick={() => archive && changeStatus.mutate(archive)}>
              确认{archive?.status === 'archived' ? '恢复' : '归档'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <Dialog open={openCreate} onOpenChange={setOpenCreate}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>新建采购项目</DialogTitle>
          </DialogHeader>
          <div className="space-y-4 py-2">
            <div className="space-y-1.5">
              <Label htmlFor="proj-code">项目编号</Label>
              <Input
                id="proj-code"
                placeholder="例如：GX-2026-V2"
                value={code}
                onChange={(e: React.ChangeEvent<HTMLInputElement>) => setCode(e.target.value)}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="proj-name">项目名称</Label>
              <Input
                id="proj-name"
                placeholder="例如：清源项目设备采购（重设计版）"
                value={name}
                onChange={(e: React.ChangeEvent<HTMLInputElement>) => setName(e.target.value)}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="proj-currency">默认币种</Label>
              <Input
                id="proj-currency"
                placeholder="CNY"
                value={currency}
                onChange={(e: React.ChangeEvent<HTMLInputElement>) => setCurrency(e.target.value)}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="proj-desc">采购背景与说明</Label>
              <Textarea
                id="proj-desc"
                rows={3}
                placeholder="简要记录项目采购范围与背景..."
                value={description}
                onChange={(e: React.ChangeEvent<HTMLTextAreaElement>) =>
                  setDescription(e.target.value)
                }
              />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setOpenCreate(false)}>
              取消
            </Button>
            <Button
              disabled={createMutation.isPending || !code.trim() || !name.trim()}
              onClick={() =>
                createMutation.mutate({
                  code: code.trim(),
                  name: name.trim(),
                  description: description.trim() || undefined,
                  evaluationBasis: 'performance',
                  defaultCurrency: currency.trim() || 'CNY',
                })
              }
            >
              {createMutation.isPending ? '创建中...' : '确认创建'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <ProjectMembersDialog
        projectId={membersTarget?.id ?? null}
        projectName={membersTarget?.name}
        open={Boolean(membersTarget)}
        onOpenChange={(open) => {
          if (!open) setMembersTarget(null);
        }}
      />
    </div>
  );
};

export default ProjectsPage;
