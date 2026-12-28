import { PRODUCT_NAME } from '@shared/product';
import React, { lazy, Suspense, useEffect, type ReactNode } from 'react';
import { Navigate, Route, Routes } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { Skeleton } from '@client/src/components/ui/skeleton';
import Layout from '@client/src/components/Layout';
import ProjectsPage from '@client/src/pages/projects';
import NotFound from '@client/src/pages/NotFound/NotFound';
import { getApiErrorStatus } from '@client/src/utils/format';

const OriginalPage = lazy(() => import('./features/documents/OriginalPage'));
const SuppliersPage = lazy(() => import('@client/src/pages/suppliers'));
const OverviewPage = lazy(() => import('@client/src/pages/overview'));
const ItemsPage = lazy(() => import('@client/src/pages/items'));
const WorkbenchPage = lazy(() => import('@client/src/pages/workbench'));

const PageFallback: React.FC = () => (
  <div className="space-y-4 p-6">
    <Skeleton className="h-9 w-64 rounded-lg" />
    <Skeleton className="h-64 w-full rounded-xl" />
  </div>
);

const page = (node: ReactNode) => <Suspense fallback={<PageFallback />}>{node}</Suspense>;

const configuredQueryClients = new WeakSet<object>();

const App: React.FC = () => {
  const queryClient = useQueryClient();

  // 同步设置 TanStack Query v5 标准 SWR 策略（30s 保鲜 + 15min 留存秒开 + 切回窗口自动静默刷新）
  if (!configuredQueryClients.has(queryClient)) {
    configuredQueryClients.add(queryClient);
    queryClient.setDefaultOptions({
      queries: {
        staleTime: 30_000,
        gcTime: 15 * 60_000,
        refetchOnWindowFocus: true,
        retry: (failureCount: number, error: unknown): boolean => {
          const status: number | undefined = getApiErrorStatus(error);
          if (status && status >= 400 && status < 500) return false;
          return failureCount < 1;
        },
      },
      mutations: {
        retry: false,
      },
    });
  }

  // The host writes its workspace title asynchronously after mounting.
  useEffect(() => {
    const syncTitle = () => {
      if (document.title !== PRODUCT_NAME) document.title = PRODUCT_NAME;
    };
    syncTitle();
    const title = document.head.querySelector('title');
    if (!title) return;
    const observer = new MutationObserver(syncTitle);
    observer.observe(title, { childList: true, characterData: true, subtree: true });
    return () => observer.disconnect();
  }, []);

  return (
    <Routes>
      <Route path="original/:id" element={page(<OriginalPage />)} />
      {/* 公司级入口：项目列表 + 供应商库 */}
      <Route element={<Layout />}>
        <Route index element={<ProjectsPage />} />
        <Route path="suppliers" element={page(<SuppliersPage />)} />
      </Route>

      {/* 项目级工作入口（项目概览 / 清单与分包 / 询价 / 比价 / 供应商库，保留项目上下文不跳出） */}
      <Route path="projects/:projectId" element={<Layout />}>
        <Route index element={<Navigate to="overview" replace />} />
        <Route path="overview" element={page(<OverviewPage />)} />
        <Route path="items" element={page(<ItemsPage />)} />
        <Route path="packages" element={<Navigate to="../items" replace />} />
        <Route path="workbench" element={page(<WorkbenchPage />)} />
        <Route path="suppliers" element={page(<SuppliersPage />)} />
      </Route>

      <Route path="*" element={<NotFound />} />
    </Routes>
  );
};

export default App;
