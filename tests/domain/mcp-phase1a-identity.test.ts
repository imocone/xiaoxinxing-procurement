import assert from 'node:assert/strict';
import test from 'node:test';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import type { McpContext } from '@lark-apaas/fullstack-nestjs-core';
import { z } from 'zod';
import {
  McpDomainError,
  decodeOffsetCursor,
  encodeOffsetCursor,
  extractMcpCaller,
  mapServiceErrorToMcp,
} from '../../server/mcp/mcp-context';
import {
  SearchProjectsOutput,
  handleProjectSearch,
} from '../../server/mcp/handlers/projects.handler';
import type { ProjectDto } from '../../shared/api.interface';
import type { ProjectAccessResult } from '../../server/modules/documents-auth/access-guard.service';

const makeMcpContext = (user: McpContext['user']): McpContext => ({
  user,
  request: {} as McpContext['request'],
  signal: new AbortController().signal,
  requestId: 'req-1',
  extra: {} as McpContext['extra'],
});

const StrictSearchProjectsOutput = z.object(SearchProjectsOutput).strict();

test('Phase 1A 身份解析：有效 userId + userName、角色透传与外部联系人硬拒均符合 0058 契约', () => {
  const full = extractMcpCaller(
    makeMcpContext({
      userId: 'u_alice',
      userName: '张工',
      env: 'runtime',
      roles: ['member', 'admin'],
      appId: 'app_your_miaoda_app_id',
    }),
  );
  assert.equal(full.userId, 'u_alice');
  assert.equal(full.userName, '张工');
  assert.equal(full.env, 'runtime');
  assert.deepEqual(full.actor, {
    userId: 'u_alice',
    userName: '张工',
    roles: ['member', 'admin'],
    isAdminRole: true,
    appId: 'app_your_miaoda_app_id',
  });

  assert.throws(
    () =>
      extractMcpCaller(
        makeMcpContext({ userId: 'u_ext', userType: '_externalUser', roles: ['admin'] }),
      ),
    (err: unknown) => err instanceof McpDomainError && err.code === 'FORBIDDEN',
  );

  const noName = extractMcpCaller(
    makeMcpContext({ userId: 'u_bob', env: 'preview' }),
  );
  assert.equal(noName.userId, 'u_bob');
  assert.equal(noName.userName, null);
  assert.equal(noName.actor.userId, 'u_bob');
  assert.equal(noName.actor.userName, '');
  assert.notEqual(noName.actor.userName, 'u_bob');

  const fallbackEn = extractMcpCaller(
    makeMcpContext({ userId: 'u_carol', userName: '   ', userNameEn: 'Carol Wu' }),
  );
  assert.equal(fallbackEn.userName, 'Carol Wu');
});

test('Phase 1A 身份守卫：缺失或 anonymous userId 抛 MCP_USER_REQUIRED 且不调用业务服务', async () => {
  let serviceCalls = 0;
  const deps = {
    listProjects: async () => {
      serviceCalls += 1;
      return [];
    },
    getCallerCapabilities: async () => {
      serviceCalls += 1;
      return { canMaintainSuppliers: false, membershipsByProjectId: new Map() };
    },
  };

  for (const badUser of [{}, { userId: '' }, { userId: '   ' }, { userId: 'anonymous' }]) {
    await assert.rejects(
      () => handleProjectSearch(deps, { limit: 20 }, makeMcpContext(badUser)),
      (err: unknown) => err instanceof McpDomainError && err.code === 'MCP_USER_REQUIRED',
    );
  }
  assert.equal(serviceCalls, 0);
});

test('Phase 1A project_search：严格校验输出结构、角色/看价权限透传、分页与过滤', async () => {
  const sampleProjects: ProjectDto[] = [
    {
      id: '11111111-1111-4111-8111-111111111111',
      code: 'QY01',
      name: '清源矿业选矿厂设备采购',
      description: '含价备注不应进入列表',
      defaultCurrency: 'CNY',
      evaluationBasis: 'performance',
      status: 'active',
      ownerUserId: 'u_owner',
      ownerName: '采购负责人',
      lockVersion: 3,
      createdAt: '2026-12-10T00:00:00.000Z',
      updatedAt: '2026-12-22T08:00:00.000Z',
      canDelete: false,
      itemCount: 77,
      invitationCount: 12,
    },
    {
      id: '22222222-2222-4222-8222-222222222222',
      code: 'YL01',
      name: '云岭矿区选厂项目',
      description: null,
      defaultCurrency: 'CNY',
      status: 'archived',
      ownerUserId: 'u_owner',
      ownerName: '',
      lockVersion: 1,
      createdAt: '2026-11-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
      canDelete: false,
      itemCount: 30,
      invitationCount: 5,
    },
  ];

  const memberships = new Map<string, ProjectAccessResult>([
    [
      '11111111-1111-4111-8111-111111111111',
      {
        projectId: '11111111-1111-4111-8111-111111111111',
        role: 'viewer',
        canWrite: false,
        canViewPrice: false,
      },
    ],
    [
      '22222222-2222-4222-8222-222222222222',
      {
        projectId: '22222222-2222-4222-8222-222222222222',
        role: 'editor',
        canWrite: true,
        canViewPrice: true,
      },
    ],
  ]);

  const deps = {
    listProjects: async () => sampleProjects,
    getCallerCapabilities: async () => ({
      canMaintainSuppliers: false,
      membershipsByProjectId: memberships,
    }),
  };

  // 无 userName 的真实只看无价用户，分页 limit=1
  const page1 = await handleProjectSearch(
    deps,
    { limit: 1 },
    makeMcpContext({ userId: 'u_viewer_noprice', env: 'preview' }),
  );
  const parsed1 = StrictSearchProjectsOutput.parse(page1.structuredContent);
  assert.equal(parsed1.caller.userId, 'u_viewer_noprice');
  assert.equal(parsed1.caller.userName, null);
  assert.equal(parsed1.caller.canMaintainSuppliers, false);
  assert.equal(parsed1.total, 2);
  assert.equal(parsed1.truncated, true);
  assert.ok(parsed1.nextCursor);
  assert.equal(parsed1.items.length, 1);
  assert.equal(parsed1.items[0].code, 'QY01');
  assert.equal(parsed1.items[0].myRole, 'viewer');
  assert.equal(parsed1.items[0].canWrite, false);
  assert.equal(parsed1.items[0].canViewPrice, false);
  assert.equal(parsed1.items[0].canDelete, false);

  // 翻到第二页
  const page2 = await handleProjectSearch(
    deps,
    { limit: 1, cursor: parsed1.nextCursor! },
    makeMcpContext({ userId: 'u_viewer_noprice', env: 'preview' }),
  );
  const parsed2 = StrictSearchProjectsOutput.parse(page2.structuredContent);
  assert.equal(parsed2.truncated, false);
  assert.equal(parsed2.nextCursor, null);
  assert.equal(parsed2.items.length, 1);
  assert.equal(parsed2.items[0].code, 'YL01');
  assert.equal(parsed2.items[0].ownerName, null);
  assert.equal(parsed2.items[0].myRole, 'editor');
  assert.equal(parsed2.items[0].canWrite, true);
  assert.equal(parsed2.items[0].canViewPrice, true);

  // 关键字 + 状态过滤
  const filtered = await handleProjectSearch(
    deps,
    { keyword: '清源', status: 'active', limit: 20 },
    makeMcpContext({ userId: 'u_viewer_noprice' }),
  );
  assert.equal(filtered.structuredContent.total, 1);
  assert.equal(filtered.structuredContent.items[0].code, 'QY01');

  // 非成员可见项目为空，绝不泄漏其他项目
  const outsider = await handleProjectSearch(
    {
      listProjects: async () => [],
      getCallerCapabilities: async () => ({
        canMaintainSuppliers: false,
        membershipsByProjectId: new Map(),
      }),
    },
    { limit: 20 },
    makeMcpContext({ userId: 'u_outsider', userName: '非成员' }),
  );
  assert.equal(outsider.structuredContent.total, 0);
  assert.deepEqual(outsider.structuredContent.items, []);

  // 非法 cursor 抛 INVALID_CURSOR
  await assert.rejects(
    () =>
      handleProjectSearch(
        deps,
        { limit: 20, cursor: 'not-valid-cursor' },
        makeMcpContext({ userId: 'u_viewer_noprice' }),
      ),
    (err: unknown) => err instanceof McpDomainError && err.code === 'INVALID_CURSOR',
  );
  assert.equal(decodeOffsetCursor(encodeOffsetCursor(15)), 15);
});

test('Phase 1A 错误映射：业务异常映射为带引导的 McpDomainError，未知错误透传不泄露细节', () => {
  assert.throws(
    () => mapServiceErrorToMcp(new NotFoundException('项目不存在'), '请先用 project_search 重查'),
    (err: unknown) =>
      err instanceof McpDomainError && err.code === 'NOT_FOUND' && err.message.includes('project_search'),
  );
  assert.throws(
    () => mapServiceErrorToMcp(new ForbiddenException('当前账号无权查看本项目报价金额或含价原件')),
    (err: unknown) => err instanceof McpDomainError && err.code === 'PRICE_ACCESS_DENIED',
  );
  assert.throws(
    () => mapServiceErrorToMcp(new ForbiddenException('当前账号仅有只读权限，无法执行修改操作')),
    (err: unknown) => err instanceof McpDomainError && err.code === 'FORBIDDEN',
  );
  assert.throws(
    () => mapServiceErrorToMcp(new BadRequestException('参数不合法')),
    (err: unknown) => err instanceof McpDomainError && err.code === 'INVALID_INPUT',
  );
  assert.throws(
    () => mapServiceErrorToMcp(new ConflictException('版本冲突')),
    (err: unknown) => err instanceof McpDomainError && err.code === 'CONFLICT',
  );
  const rawErr = new Error('pg connection reset');
  assert.throws(
    () => mapServiceErrorToMcp(rawErr),
    (err: unknown) => err === rawErr,
  );
});
