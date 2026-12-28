import type { QueryClient } from '@tanstack/react-query';

const PROJECT_QUERY_KEYS = [
  'project',
  'overview',
  'items',
  'package-plans',
  'documents',
  'workbench-tree',
  'invitation-workspace',
  'comparison-eval-union',
  'comparison-reviews',
  'review-tasks',
  'clarifications-all',
  'clarifications',
  'awards',
] as const;

/**
 * Centralized project-scoped cache invalidation (TanStack Query v5 best practice).
 * Ensures every write immediately marks all dependent views stale so SWR stays accurate.
 */
export async function invalidateProjectQueries(
  queryClient: QueryClient,
  projectId: string | undefined,
): Promise<void> {
  if (!projectId) return;
  await Promise.all([
    ...PROJECT_QUERY_KEYS.map((key) =>
      queryClient.invalidateQueries({ queryKey: [key, projectId] }),
    ),
    queryClient.invalidateQueries({ queryKey: ['follow'] }),
  ]);
}
