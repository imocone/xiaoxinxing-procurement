import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { ReviewTask } from '@shared/review';
import {
  activeTasksForQuoteLine,
  projectTaskForVersion,
  taskBelongsToVersion,
} from '../../client/src/pages/workbench/review-tasks';
import { handleInquiryWorkspace } from '../../server/mcp/handlers/sourcing.handler';

function makeTask(overrides: Partial<ReviewTask> = {}): ReviewTask {
  return {
    id: overrides.id ?? 'task-1',
    projectId: 'proj-1',
    invitationId: 'inv-1',
    supplierId: 'sup-1',
    supplierName: '江西明远矿机',
    roundNo: 1,
    scopeKind: 'supplier',
    issueType: 'technical',
    status: 'open',
    question: '默认问题',
    device: '6-S 摇床',
    lockVersion: 1,
    createdAt: '2026-12-30T08:00:00Z',
    refs: [],
    ...overrides,
  };
}

test('激活版本视图严格只保留本版及未绑定版本的待办，屏蔽旧版 v1 被覆盖待办', () => {
  const activeVersionIds = new Set(['ver-2']);

  const v1OnlyTask = makeTask({
    id: 't-v1-only',
    question: 'v1 浮选机中间箱偏低',
    context: {
      versionId: 'ver-1',
      lineId: 'ln-v1-1',
      lineIds: ['ln-v1-1'],
      kind: 'clarify',
      blocking: true,
      pins: [],
    },
    refs: [{ id: 'r1', refRole: 'raised_on_version', proposalVersionId: 'ver-1' }],
  });

  const v2Task = makeTask({
    id: 't-v2',
    question: 'v2 摇床电机冲突',
    context: {
      versionId: 'ver-2',
      lineId: 'ln-v2-1',
      lineIds: ['ln-v2-1'],
      kind: 'clarify',
      blocking: true,
      pins: [],
    },
    refs: [{ id: 'r2', refRole: 'raised_on_version', proposalVersionId: 'ver-2' }],
  });

  const v1ManualRefOnly = makeTask({
    id: 't-v1-manual',
    question: 'v1 手工新建的旧版澄清',
    refs: [{ id: 'r3', refRole: 'raised_on_version', proposalVersionId: 'ver-1' }],
  });

  const unscopedTask = makeTask({
    id: 't-unscoped',
    question: '跨轮结转未绑定版本的待办',
    refs: [],
  });

  // 查看当前激活版 v2
  assert.equal(taskBelongsToVersion(v1OnlyTask, 'ver-2', { historical: false, activeVersionIds }), false);
  assert.equal(taskBelongsToVersion(v1ManualRefOnly, 'ver-2', { historical: false, activeVersionIds }), false);
  assert.equal(taskBelongsToVersion(v2Task, 'ver-2', { historical: false, activeVersionIds }), true);
  assert.equal(taskBelongsToVersion(unscopedTask, 'ver-2', { historical: false, activeVersionIds }), true);

  // 询价范围视图（versionId=''）：同样只认激活版与未绑定版本
  assert.equal(taskBelongsToVersion(v1OnlyTask, '', { historical: false, activeVersionIds }), false);
  assert.equal(taskBelongsToVersion(v1ManualRefOnly, '', { historical: false, activeVersionIds }), false);
  assert.equal(taskBelongsToVersion(v2Task, '', { historical: false, activeVersionIds }), true);
  assert.equal(taskBelongsToVersion(unscopedTask, '', { historical: false, activeVersionIds }), true);
});

test('切回历史旧版 v1 回看时，可完整还原 v1 独有待办及跨版延续待办的 v1 历史快照', () => {
  const activeVersionIds = new Set(['ver-2']);

  const v1OnlyTask = makeTask({
    id: 't-v1-only',
    question: 'v1 浮选机缺技术协议',
    context: {
      versionId: 'ver-1',
      lineId: 'ln-v1-1',
      lineIds: ['ln-v1-1'],
      kind: 'clarify',
      blocking: true,
      pins: [],
    },
    refs: [{ id: 'r1', refRole: 'raised_on_version', proposalVersionId: 'ver-1' }],
  });

  // 同一 issueKey 在 v2 被沿用升级，但 v1 快照留在 history 且 refs 留有 raised_on_version=ver-1
  const carriedTask = makeTask({
    id: 't-carried',
    status: 'resolved',
    question: 'v2 新版问题文案',
    context: {
      versionId: 'ver-2',
      lineId: 'ln-v2-1',
      lineIds: ['ln-v2-1'],
      kind: 'deviation',
      blocking: false,
      pins: [{ documentId: 'doc-v2', page: 2 }],
      history: [
        {
          versionId: 'ver-1',
          lineId: 'ln-v1-1',
          lineIds: ['ln-v1-1'],
          kind: 'deviation',
          blocking: true,
          pins: [{ documentId: 'doc-v1', page: 1 }],
          question: 'v1 原始问题文案',
          status: 'open',
        },
      ],
    },
    refs: [
      { id: 'r-old', refRole: 'raised_on_version', proposalVersionId: 'ver-1' },
      { id: 'r-new', refRole: 'raised_on_version', proposalVersionId: 'ver-2' },
    ],
  });

  const v2OnlyTask = makeTask({
    id: 't-v2-only',
    question: '仅 v2 新增的问题',
    context: { versionId: 'ver-2', lineId: 'ln-v2-1', lineIds: ['ln-v2-1'], pins: [] },
    refs: [{ id: 'r2', refRole: 'raised_on_version', proposalVersionId: 'ver-2' }],
  });

  // 切回历史 v1
  assert.equal(taskBelongsToVersion(v1OnlyTask, 'ver-1', { historical: true, activeVersionIds }), true);
  assert.equal(taskBelongsToVersion(carriedTask, 'ver-1', { historical: true, activeVersionIds }), true);
  assert.equal(taskBelongsToVersion(v2OnlyTask, 'ver-1', { historical: true, activeVersionIds }), false);

  // 历史快照投影：恢复 v1 时的 lineId、question、status 与 blocking
  const projected = projectTaskForVersion(carriedTask, 'ver-1', true);
  assert.equal(projected.question, 'v1 原始问题文案');
  assert.equal(projected.status, 'open');
  assert.equal(projected.context?.versionId, 'ver-1');
  assert.equal(projected.context?.lineId, 'ln-v1-1');
  assert.equal(projected.context?.blocking, true);

  // 投影后在 v1 的报价行上准确命中
  const matched = activeTasksForQuoteLine([v1OnlyTask, projected], 'ver-1', {
    id: 'ln-v1-1',
    itemLinks: [],
  });
  assert.deepEqual(
    matched.map((t) => t.id).sort(),
    ['t-carried', 't-v1-only'],
  );
});

test('MCP inquiry_workspace 单厂详情与项目总览 internal/blocking 子查询均严格过滤已覆盖旧版待办', async () => {
  const pid = '11111111-1111-4111-8111-111111111111';
  const iid = '22222222-2222-4222-8222-222222222222';
  const propId = '33333333-3333-4333-8333-333333333333';
  const v1Id = '44444444-4444-4444-8444-444444444444';
  const v2Id = '55555555-5555-4555-8555-555555555555';

  const res = await handleInquiryWorkspace(
    {
      getWorkbenchTree: async () => [],
      getInvitationWorkspace: async () =>
        ({
          locked: false,
          proposals: [
            {
              id: propId,
              projectId: pid,
              invitationId: iid,
              proposalCode: 'S1',
              title: '主方案',
              status: 'active',
              latestVersionId: v2Id,
              hasDraft: false,
              draftPayload: null,
              lockVersion: 2,
              createdAt: '2026-12-30T00:00:00Z',
              versions: [],
            },
          ],
          correspondences: [],
          scopeSnapshot: null,
          reviews: [],
          agreement: {
            lockVersion: 2,
            writable: true,
            sheets: {},
            previews: [],
            tasks: [
              makeTask({
                id: 'c-v1-ctx',
                projectId: pid,
                invitationId: iid,
                question: 'v1 浮选机旧待办',
                context: { versionId: v1Id, blocking: true, pins: [] },
              }),
              makeTask({
                id: 'c-v2-ctx',
                projectId: pid,
                invitationId: iid,
                question: 'v2 摇床当前待办',
                context: { versionId: v2Id, blocking: false, pins: [] },
              }),
            ],
          },
          clarifications: [
            {
              id: 'c-v1-ctx',
              projectId: pid,
              scopeKind: 'supplier',
              invitationId: iid,
              issueType: 'technical',
              question: 'v1 浮选机旧待办',
              status: 'open',
              lockVersion: 1,
              refs: [{ id: 'r1', refRole: 'raised_on_version', proposalVersionId: v1Id, projectItemId: null, correspondenceId: null }],
              createdAt: '2026-12-20T00:00:00Z',
            },
            {
              id: 'c-v1-manual',
              projectId: pid,
              scopeKind: 'supplier',
              invitationId: iid,
              issueType: 'commercial',
              question: 'v1 手工商务旧澄清',
              status: 'open',
              lockVersion: 1,
              refs: [{ id: 'r2', refRole: 'raised_on_version', proposalVersionId: v1Id, projectItemId: null, correspondenceId: null }],
              createdAt: '2026-12-20T01:00:00Z',
            },
            {
              id: 'c-v2-ctx',
              projectId: pid,
              scopeKind: 'supplier',
              invitationId: iid,
              issueType: 'technical',
              question: 'v2 摇床当前待办',
              status: 'open',
              lockVersion: 1,
              refs: [{ id: 'r3', refRole: 'raised_on_version', proposalVersionId: v2Id, projectItemId: null, correspondenceId: null }],
              createdAt: '2026-12-29T00:00:00Z',
            },
            {
              id: 'c-unscoped',
              projectId: pid,
              scopeKind: 'supplier',
              invitationId: iid,
              issueType: 'commercial',
              question: '跨轮结转未绑定版本待办',
              status: 'open',
              lockVersion: 1,
              refs: [],
              createdAt: '2026-12-29T01:00:00Z',
            },
          ],
        }) as unknown as Parameters<typeof handleInquiryWorkspace>[0]['getInvitationWorkspace'] extends (...a: never[]) => Promise<infer R> ? R : never,
    },
    {
      projectId: pid,
      invitationId: iid,
      limit: 20,
      correspondenceLimit: 30,
      clarificationLimit: 40,
      includeHandoffContext: false,
    },
    { user: { userId: 'u-1', name: '采购负责人' } } as Parameters<typeof handleInquiryWorkspace>[2],
  );

  assert.equal(res.structuredContent.detail?.openClarificationCount, 2);
  assert.equal(res.structuredContent.detail?.clarificationTotal, 2);
  assert.deepEqual(
    res.structuredContent.detail?.clarifications.map((c) => c.id),
    ['c-v2-ctx', 'c-unscoped'],
  );

  // Guard: ReportingService.getProjectOverview delegates internal/blocking to SECURITY DEFINER v2_qry_overview_bundle
  // (preventing RLS zeroing for no-price members), and 0061 v2_qry_overview_bundle calls v2_clarification_is_active_version for both.
  const reportingSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'server/modules/reporting/reporting.service.ts'),
    'utf8',
  );
  assert.doesNotMatch(
    reportingSrc,
    /FROM\s+agreement_reviews|FROM\s+quote_lines|FROM\s+clarifications/i,
    'ReportingService.getProjectOverview 不得在 SECURITY DEFINER 之外直查含价或澄清表',
  );
  const mig0061 = fs.readFileSync(
    path.resolve(process.cwd(), 'database/migrations/0061_phase1_security_list_change_and_no_price.sql'),
    'utf8',
  );
  const overviewStart = mig0061.indexOf('CREATE OR REPLACE FUNCTION v2_qry_overview_bundle(');
  const overviewEnd = mig0061.indexOf('CREATE OR REPLACE FUNCTION v2_qry_follow(');
  const overviewSql = mig0061.slice(overviewStart, overviewEnd);
  const activeMatches = overviewSql.match(/v2_clarification_is_active_version\(/g) ?? [];
  assert.ok(
    activeMatches.length >= 3,
    `0061 v2_qry_overview_bundle 的 internalOpenByInv/blockingByInv/openClarByInv 均必须调用 v2_clarification_is_active_version，实得 ${activeMatches.length} 处`,
  );
  const visMatches = overviewSql.match(/v2_clarification_visible_to_viewer\(/g) ?? [];
  assert.ok(
    visMatches.length >= 4,
    `0061 v2_qry_overview_bundle 全部澄清统计均必须调用 v2_clarification_visible_to_viewer，实得 ${visMatches.length} 处`,
  );
});
