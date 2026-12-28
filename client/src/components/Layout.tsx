import { PRODUCT_NAME } from '@shared/product';
import './procurement.css';
import React, { useState } from 'react';
import { Link, Outlet, useLocation, useParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertCircle,
  ArrowLeft,
  ArrowLeftRight,
  Building2,
  Compass,
  ShieldCheck,
  Users,
} from 'lucide-react';
import * as api from '@client/src/api';
import { getProjectReviewTasks } from '@client/src/api/sourcing';
import { AdminMembersDialog } from '@client/src/components/AdminMembersDialog';
import { ProjectMembersDialog } from '@client/src/components/ProjectMembersDialog';
import { Button } from '@client/src/components/ui/button';
import { getCurrencyMinorUnit, isApiNotFoundError } from '@client/src/utils/format';
import {
  ProjectTaskDeskProvider,
  ProjectTaskNavButton,
} from '@client/src/pages/workbench/ProjectTaskDeskContext';

const Layout: React.FC = () => {
  const { projectId } = useParams<{ projectId?: string }>();
  const location = useLocation();
  const queryClient = useQueryClient();
  const [adminDialogOpen, setAdminDialogOpen] = useState(false);
  const [projectMembersOpen, setProjectMembersOpen] = useState(false);

  const { data: me } = useQuery({
    queryKey: ['auth-me'],
    queryFn: api.access.getCurrentUserAccess,
    staleTime: 60_000,
  });

  const {
    data: project,
    isError: projectError,
    error: projectErr,
  } = useQuery({
    queryKey: ['project', projectId],
    queryFn: () => api.requirements.getProject(projectId as string),
    enabled: Boolean(projectId),
  });

  const prefetchOverview = () => {
    if (!projectId) return;
    void import('@client/src/pages/overview');
    void queryClient.prefetchQuery({
      queryKey: ['overview', projectId],
      queryFn: () => api.reporting.getProjectOverview(projectId),
    });
  };
  const prefetchItems = () => {
    if (!projectId) return;
    void import('@client/src/pages/items');
    void queryClient.prefetchQuery({
      queryKey: ['items', projectId],
      queryFn: () => api.requirements.listProjectItems(projectId),
    });
    void queryClient.prefetchQuery({
      queryKey: ['package-plans', projectId],
      queryFn: () => api.requirements.listPackagePlans(projectId),
    });
  };
  const prefetchSourcing = () => {
    if (!projectId) return;
    void import('@client/src/pages/workbench');
    void queryClient.prefetchQuery({
      queryKey: ['workbench-tree', projectId],
      queryFn: () => api.sourcing.getWorkbenchTree(projectId),
    });
    void queryClient.prefetchQuery({
      queryKey: ['items', projectId],
      queryFn: () => api.requirements.listProjectItems(projectId),
    });
    void queryClient.prefetchQuery({
      queryKey: ['documents', projectId],
      queryFn: () => api.documents.listDocuments(projectId),
    });
  };
  const prefetchComparison = () => {
    if (!projectId || !project) return;
    void import('@client/src/pages/workbench');
    const currency = project.defaultCurrency || 'CNY';
    void queryClient.prefetchQuery({
      queryKey: ['comparison-eval-union', projectId, 'project-coverage', currency],
      queryFn: () =>
        api.evaluation.evaluateComparison(projectId, {
          scopeMode: 'custom_items',
          columns: [],
          selectedLines: [],
          comparisonCurrency: currency,
          minorUnit: getCurrencyMinorUnit(currency),
        }),
    });
    void queryClient.prefetchQuery({
      queryKey: ['review-tasks', projectId, 'global'],
      queryFn: () => getProjectReviewTasks(projectId),
    });
  };

  const projectErrStatus = (projectErr as { response?: { status?: number } } | null)?.response?.status;
  const projectForbidden: boolean = Boolean(projectId && projectError && projectErrStatus === 403);
  const projectNotFound: boolean = Boolean(
    projectId && projectError && isApiNotFoundError(projectErr),
  );
  const canViewProjectPrice = project?.canViewPrice !== false;
  const isReadOnlyProject = project?.canWrite === false;
  const canManageProjectMembers = project?.canManageMembers === true || me?.isAdmin === true;
  const showGlobalSuppliersNav = !me || me.isAdmin || me.hasAnyProject;

  const isActive = (targetPath: string): boolean => {
    if (targetPath === '/') return location.pathname === '/';
    return location.pathname.startsWith(targetPath);
  };

  const isWorkbench: boolean = location.pathname.includes('/workbench');
  const workbenchTabParam = new URLSearchParams(location.search).get('tab');
  const isComparisonRoute: boolean =
    isWorkbench &&
    (workbenchTabParam === 'comparison' ||
      Boolean(new URLSearchParams(location.search).get('packageId')));
  const isSourcingRoute: boolean = isWorkbench && !isComparisonRoute;
  const isFixedPanelPage: boolean =
    isWorkbench ||
    location.pathname.includes('/items') ||
    location.pathname.includes('/suppliers');
  const containerMaxWidth: string = isWorkbench ? 'max-w-none' : 'max-w-[1440px]';
  const headerHeightClass: string = isWorkbench ? 'h-11' : 'h-14';

  const navLinkClass = (active: boolean): string =>
    `relative flex ${headerHeightClass} shrink-0 items-center gap-1.5 whitespace-nowrap px-2 md:px-2.5 lg:px-3 text-[13px] font-medium transition-colors ${
      active
        ? 'text-[var(--m-graphite-dark)] font-semibold after:absolute after:inset-x-2 after:bottom-0 after:h-[2.5px] after:rounded-t-full after:bg-[var(--m-graphite-dark)]'
        : 'text-slate-500 hover:text-slate-900'
    }`;

  return (
    <ProjectTaskDeskProvider>
    <div className="proc-app min-h-screen bg-[var(--m-canvas)] text-[var(--m-ink)] flex flex-col">
      <header className="no-print sticky top-0 z-30 border-b border-slate-200/90 bg-white/95 backdrop-blur">
        <div
          className={`mx-auto flex ${headerHeightClass} ${containerMaxWidth} items-center justify-between gap-2 sm:gap-3 ${isWorkbench ? 'px-2.5 sm:px-3' : 'px-3 sm:px-5 lg:px-6'}`}
        >
          <div className="flex min-w-0 flex-1 items-center gap-2 sm:gap-3">
            <Link
              to="/"
              title={`${PRODUCT_NAME} · 返回项目列表`}
              aria-label={`${PRODUCT_NAME}，返回项目列表`}
              className="flex shrink-0 items-center gap-2 whitespace-nowrap font-semibold text-slate-900 transition-opacity hover:opacity-85"
            >
              <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md bg-[var(--m-graphite-dark)] text-white shadow-2xs">
                <Compass className="h-4 w-4" />
              </div>
              {!projectId ? (
                <span className="hidden text-sm tracking-tight sm:inline">{PRODUCT_NAME}</span>
              ) : null}
            </Link>

            {project ? (
              <Link
                to="/"
                title={`${project.code} · ${project.name}（点击切换项目）`}
                aria-label={`当前项目 ${project.code} ${project.name}，点击切换项目`}
                className="group inline-flex h-8 min-w-0 max-w-[180px] items-center gap-1.5 rounded-md border border-slate-200/90 bg-slate-50/80 px-2.5 text-xs text-slate-700 transition-colors hover:border-blue-200 hover:bg-blue-50/70 hover:text-[var(--m-graphite-dark)] sm:max-w-[240px] lg:max-w-[300px]"
              >
                <span className="shrink-0 font-mono font-semibold text-[var(--m-graphite-dark)]">
                  {project.code}
                </span>
                <span className="hidden min-w-0 truncate font-medium text-slate-800 group-hover:text-[var(--m-graphite-dark)] sm:inline">
                  {project.name}
                </span>
                <ArrowLeftRight
                  className="h-3 w-3 shrink-0 text-slate-400 transition-colors group-hover:text-[var(--m-accent)]"
                  aria-hidden="true"
                />
              </Link>
            ) : projectId ? (
              <Link
                to="/"
                title="返回项目列表"
                aria-label="返回项目列表"
                className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-slate-200 bg-white text-slate-600 transition-colors hover:border-blue-200 hover:bg-blue-50 hover:text-[var(--m-accent)]"
              >
                <ArrowLeft className="h-3.5 w-3.5" />
              </Link>
            ) : null}

            <span className="hidden h-4 w-px bg-slate-200 sm:inline-block" aria-hidden="true" />

            {projectId ? (
              <nav className="flex min-w-0 items-center gap-0.5 overflow-x-auto sm:gap-1" aria-label="项目主导航">
                <Link
                  to={`/projects/${projectId}/overview`}
                  onPointerEnter={prefetchOverview}
                  onFocus={prefetchOverview}
                  className={navLinkClass(isActive(`/projects/${projectId}/overview`))}
                >
                  概览
                </Link>
                <Link
                  to={`/projects/${projectId}/items`}
                  onPointerEnter={prefetchItems}
                  onFocus={prefetchItems}
                  className={navLinkClass(isActive(`/projects/${projectId}/items`))}
                >
                  清单
                </Link>
                <Link
                  to={`/projects/${projectId}/workbench`}
                  onPointerEnter={prefetchSourcing}
                  onFocus={prefetchSourcing}
                  className={navLinkClass(isSourcingRoute)}
                >
                  询价
                </Link>
                <Link
                  to={`/projects/${projectId}/workbench?tab=comparison`}
                  onPointerEnter={prefetchComparison}
                  onFocus={prefetchComparison}
                  className={navLinkClass(isComparisonRoute)}
                >
                  {canViewProjectPrice ? '比价' : '对比'}
                </Link>
              </nav>
            ) : (
              <nav className="flex min-w-0 items-center gap-1 overflow-x-auto" aria-label="全局导航">
                <Link
                  to="/"
                  className={navLinkClass(isActive('/'))}
                >
                  采购项目
                </Link>
                {showGlobalSuppliersNav ? (
                  <Link
                    to="/suppliers"
                    className={navLinkClass(isActive('/suppliers'))}
                  >
                    供应商库
                  </Link>
                ) : null}
              </nav>
            )}
          </div>

          {projectId ? (
            <div className="flex shrink-0 items-center gap-1.5 pl-1" role="group" aria-label="全局工具">
              {isReadOnlyProject ? (
                <span
                  title={canViewProjectPrice ? '仅查看（含价格）' : '仅查看（不含价格）'}
                  className={`hidden sm:inline-flex h-7 items-center rounded-md border px-2 text-xs font-medium ${
                    canViewProjectPrice
                      ? 'border-slate-200 bg-slate-50 text-slate-600'
                      : 'border-amber-200 bg-amber-50 text-amber-800'
                  }`}
                >
                  {canViewProjectPrice ? '只读' : '只读 · 不含价'}
                </span>
              ) : null}
              <ProjectTaskNavButton />
              {canManageProjectMembers && project ? (
                <button
                  type="button"
                  title="人员与权限管理"
                  aria-label="人员与权限管理"
                  onClick={() => setProjectMembersOpen(true)}
                  className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-slate-200 bg-white text-slate-600 transition-colors hover:border-blue-200 hover:bg-blue-50/70 hover:text-[var(--m-graphite-dark)]"
                >
                  <Users className="h-4 w-4 shrink-0" aria-hidden="true" />
                </button>
              ) : null}
              <Link
                to={`/projects/${projectId}/suppliers`}
                title="公司级供应商库（保留当前项目上下文）"
                aria-label="公司级供应商库"
                className={`inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md border transition-colors ${
                  isActive(`/projects/${projectId}/suppliers`)
                    ? 'border-[var(--m-graphite-dark)] bg-[var(--m-graphite-dark)] text-white'
                    : 'border-slate-200 bg-white text-slate-600 hover:border-blue-200 hover:bg-blue-50/70 hover:text-[var(--m-graphite-dark)]'
                }`}
              >
                <Building2 className="h-4 w-4 shrink-0" aria-hidden="true" />
              </Link>
            </div>
          ) : me?.isAdmin ? (
            <div className="flex shrink-0 items-center gap-1.5 pl-1" role="group" aria-label="人员与权限">
              <button
                type="button"
                title="人员与权限管理"
                aria-label="人员权限"
                onClick={() => setAdminDialogOpen(true)}
                className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-md border border-slate-200 bg-white px-2.5 text-xs font-medium text-slate-700 transition-colors hover:border-blue-200 hover:bg-blue-50/70 hover:text-[var(--m-graphite-dark)]"
              >
                <ShieldCheck className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span>人员权限</span>
              </button>
            </div>
          ) : null}
        </div>
      </header>

      <main
        className={`mx-auto w-full ${containerMaxWidth} flex-1 ${
          isWorkbench
            ? 'px-2 py-1.5 sm:px-3'
            : `px-4 pt-4 sm:px-6 ${isFixedPanelPage ? 'pb-3' : 'pb-14'}`
        }`}
      >
        {projectForbidden ? (
          <div className="mx-auto mt-12 max-w-lg rounded-xl border border-zinc-200 bg-white p-8 text-center shadow-xs space-y-4">
            <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-full bg-amber-50 text-amber-700">
              <AlertCircle className="h-6 w-6" />
            </div>
            <div className="space-y-1.5">
              <h1 className="text-base font-semibold text-zinc-900">暂无此项目的访问权限</h1>
              <p className="text-xs leading-relaxed text-zinc-500">
                你当前尚未加入该采购项目，请联系管理员在对应项目中为你开通权限。
              </p>
            </div>
            <div className="pt-1">
              <Button asChild size="sm">
                <Link to="/">
                  <ArrowLeft className="mr-1.5 h-4 w-4" />
                  返回我的采购项目
                </Link>
              </Button>
            </div>
          </div>
        ) : projectNotFound ? (
          <div className="mx-auto mt-12 max-w-lg rounded-xl border border-zinc-200 bg-white p-8 text-center shadow-xs space-y-4">
            <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-full bg-zinc-100 text-zinc-600">
              <AlertCircle className="h-6 w-6" />
            </div>
            <div className="space-y-1.5">
              <h1 className="text-base font-semibold text-zinc-900">该项目不存在或已被删除</h1>
              <p className="text-xs leading-relaxed text-zinc-500">
                当前地址对应的项目已失效（例如旧书签或已清理的临时测试项目），您的其他真实采购项目数据不受影响。
              </p>
            </div>
            <div className="pt-1">
              <Button asChild size="sm">
                <Link to="/">
                  <ArrowLeft className="mr-1.5 h-4 w-4" />
                  返回采购项目列表
                </Link>
              </Button>
            </div>
          </div>
        ) : (
          <Outlet />
        )}
      </main>
      {me?.isAdmin ? (
        <AdminMembersDialog open={adminDialogOpen} onOpenChange={setAdminDialogOpen} />
      ) : null}
      {projectId && canManageProjectMembers ? (
        <ProjectMembersDialog
          projectId={projectId}
          projectName={project?.name}
          open={projectMembersOpen}
          onOpenChange={setProjectMembersOpen}
        />
      ) : null}
    </div>
    </ProjectTaskDeskProvider>
  );
};

export default Layout;
