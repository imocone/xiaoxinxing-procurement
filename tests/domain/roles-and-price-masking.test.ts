import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { createRequire, registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import { transformSync } from '@swc/core';
import { extractActor } from '@server/common/utils/actor.util';

function loadNestModule<T>(specifier: string): T {
  const req = createRequire(import.meta.url);
  const hooks = registerHooks({
    load(url, context, next) {
      if (!url.startsWith('file:') || !url.endsWith('.ts') || url.includes('/node_modules/')) {
        return next(url, context);
      }
      const source = transformSync(readFileSync(fileURLToPath(url), 'utf8'), {
        swcrc: false,
        configFile: false,
        module: { type: 'commonjs' },
        jsc: {
          target: 'es2022',
          parser: { syntax: 'typescript', decorators: true },
          transform: { legacyDecorator: true, decoratorMetadata: true },
        },
      }).code;
      return { shortCircuit: true, format: 'commonjs', source };
    },
  });
  try {
    return req(specifier) as T;
  } finally {
    hooks.deregister();
  }
}

test('0058 权限迁移合规：严禁 DO $$，含外部联系人硬拒、管理员双识别与字段级脱敏函数', () => {
  const sql = readFileSync('database/migrations/0058_roles_and_price_masking.sql', 'utf8');
  const sqlNoComments = sql.replace(/--[^\n]*/g, '');
  assert.doesNotMatch(sqlNoComments, /\bDO\s+\$\$/i, '迁移禁止使用 DO $$ 匿名块');
  assert.match(sql, /_externalUser/, 'SQL 层必须拦截飞书外部联系人');
  assert.match(sql, /FUNCTION v2_rls_is_admin\(/, '必须定义全局管理员识别函数');
  assert.match(sql, /FUNCTION v2_internal_strip_sheet_prices\(/, '必须定义摘录商务/价格脱敏函数');
  assert.match(sql, /FUNCTION v2_qry_project_members\(/, '必须提供项目成员只读查询函数');
  assert.match(sql, /FUNCTION v2_cmd_upsert_project_member\(/, '必须提供管理员成员配置命令');
  assert.match(sql, /FUNCTION v2_cmd_remove_project_member\(/, '必须提供管理员移除成员命令');
  assert.match(sql, /FUNCTION v2_cmd_sync_admin_maintainer\(/, '必须提供管理员表同步命令');
});

test('extractActor 硬拦截飞书外部联系人并正确识别 admin 平台角色', () => {
  assert.throws(
    () =>
      extractActor({
        userContext: { userId: 'ext-1', userType: '_externalUser', roles: ['admin'] },
      }),
    /外部联系人/,
  );

  const adminActor = extractActor({
    userContext: { userId: '1000000000000001', userType: '_employee', roles: ['member', 'admin'] },
  });
  assert.equal(adminActor.userId, '1000000000000001');
  assert.equal(adminActor.isAdminRole, true);
  assert.deepEqual(adminActor.roles, ['member', 'admin']);

  const memberActor = extractActor({
    userContext: { userId: '999999', userType: '_employee', roles: ['member'] },
  });
  assert.equal(memberActor.isAdminRole, false);
});

test('MCP 工具集严禁暴露任何角色、成员或管理员变更入口', () => {
  const toolDir = 'server/mcp/tools';
  const files = readdirSync(toolDir).filter((f) => f.endsWith('.ts'));
  assert.ok(files.length >= 4);
  for (const file of files) {
    const content = readFileSync(`${toolDir}/${file}`, 'utf8');
    assert.doesNotMatch(
      content,
      /upsertProjectMember|removeProjectMember|addAdminMember|removeAdminMember|project_members|v2_cmd_upsert_project_member|v2_cmd_sync_admin_maintainer/,
      `MCP 工具文件 ${file} 不得暴露角色/成员写操作`,
    );
  }
});

test('ProjectMembersService 在云端上下文自动联动妙搭 member/admin 平台准入角色', async () => {
  const { ProjectMembersService } = loadNestModule<{
    ProjectMembersService: new (...args: unknown[]) => {
      upsertProjectMember: (...args: unknown[]) => Promise<unknown>;
      removeProjectMember: (...args: unknown[]) => Promise<unknown>;
      removeAdminMember: (...args: unknown[]) => Promise<unknown>;
    };
  }>('@server/modules/documents-auth/project-members.service');
  const sdkCalls: Array<{ op: string; role: string; userId: string }> = [];
  let remainingProject = false;
  const mockDb = {
    execute: async () => [
      {
        member: {
          id: 'm1',
          projectId: 'p1',
          userId: '1883183311819999',
          userName: '张三',
          role: 'viewer',
          canViewPrice: false,
          accessLevel: 'viewer_no_price',
          createdAt: '2026-12-27T00:00:00.000Z',
          updatedAt: '2026-12-27T00:00:00.000Z',
        },
        has_proj: remainingProject,
        is_adm: false,
      },
    ],
  };
  const mockAccessGuard = {
    assertSystemAdmin: async () => undefined,
    assertProjectAccess: async () => undefined,
  };
  const mockAuthz = {
    members: {
      add: async (role: string, params: { members: { userList: Array<{ userID: string }> } }) => {
        sdkCalls.push({ op: 'add', role, userId: params.members.userList[0].userID });
      },
      remove: async (role: string, params: { members: { userList: Array<{ userID: string }> } }) => {
        sdkCalls.push({ op: 'remove', role, userId: params.members.userList[0].userID });
      },
    },
  };

  const svc = new ProjectMembersService(
    mockDb as never,
    mockAccessGuard as never,
    undefined,
    mockAuthz as never,
  );
  const cloudAdmin = { userId: '1000000000000001', userName: '采购负责人', isAdminRole: true, appId: 'app_your_miaoda_app_id' };

  // 1. 加项目成员 → 自动同步加入平台 member 角色
  await svc.upsertProjectMember('p1', { userId: '1883183311819999', userName: '张三', accessLevel: 'viewer_no_price' }, cloudAdmin);
  assert.deepEqual(sdkCalls, [{ op: 'add', role: 'member', userId: '1883183311819999' }]);

  // 2. 仍在其他项目时移除当前项目 → 不回收 member 角色
  sdkCalls.length = 0;
  remainingProject = true;
  await svc.removeProjectMember('p1', '1883183311819999', cloudAdmin);
  assert.deepEqual(sdkCalls, []);

  // 3. 已无任何项目权限时移除 → 自动回收平台 member 准入
  remainingProject = false;
  await svc.removeProjectMember('p1', '1883183311819999', cloudAdmin);
  assert.deepEqual(sdkCalls, [{ op: 'remove', role: 'member', userId: '1883183311819999' }]);

  // 4. 卸任管理员但仍有项目归属 → 先确保 member 再移除 admin
  sdkCalls.length = 0;
  remainingProject = true;
  await svc.removeAdminMember('1883183311819999', cloudAdmin);
  assert.deepEqual(sdkCalls, [
    { op: 'add', role: 'member', userId: '1883183311819999' },
    { op: 'remove', role: 'admin', userId: '1883183311819999' },
  ]);

  // 5. 本地无 appId 或非数字测试 ID 时不误调平台 SDK
  sdkCalls.length = 0;
  await svc.upsertProjectMember('p1', { userId: 'test_user_a', accessLevel: 'operator' }, cloudAdmin);
  await svc.upsertProjectMember('p1', { userId: '1883183311819999', accessLevel: 'operator' }, { userId: '1000000000000001', userName: '采购负责人', isAdminRole: true });
  assert.deepEqual(sdkCalls, []);
});

test('ProjectMembersService.saveUserAccess 支持按人一次性勾选/增删多项目与管理员切换并联动平台角色', async () => {
  const { ProjectMembersService } = loadNestModule<{
    ProjectMembersService: new (...args: unknown[]) => {
      saveUserAccess: (...args: unknown[]) => Promise<{ removed: boolean; user: unknown }>;
    };
  }>('@server/modules/documents-auth/project-members.service');

  const p1 = '11111111-1111-4111-8111-111111111111';
  const p2 = '22222222-2222-4222-8222-222222222222';
  const targetUid = '1885797461433481';
  const adminUid = '1000000000000001';

  const sdkCalls: Array<{ op: string; role: string; userId: string }> = [];
  const sqlOps: string[] = [];
  let currentAdminIds = [adminUid];
  let currentMembers: Array<{ projectId: string; userId: string; userName: string; role: string; canViewPrice: boolean }> = [
    { projectId: p1, userId: targetUid, userName: '林建华', role: 'viewer', canViewPrice: true },
  ];

  let selectCallIdx = 0;
  const makeSelectChain = (rows: unknown[], filteredRows?: unknown[]) => {
    let usedWhere = false;
    const chain = {
      from: () => chain,
      where: () => {
        usedWhere = true;
        return chain;
      },
      orderBy: () => chain,
      then: (resolve: (val: unknown) => void) =>
        resolve(usedWhere && filteredRows ? filteredRows : rows),
    };
    return chain;
  };
  const projectRows = [
    { id: p1, code: 'QY01', name: '清源', status: 'active' },
    { id: p2, code: 'YL01', name: '云岭', status: 'active' },
  ];
  const mockDb = {
    select: () => {
      // 每次 saveUserAccess 先查 3 次（projects, supplier_maintainers(where targetUid), project_members(where targetUid)），
      // 结束后 listUserAccessDirectory 再查 3 次（projects, supplier_maintainers, project_members）
      const slot = selectCallIdx % 3;
      selectCallIdx += 1;
      if (slot === 0) return makeSelectChain(projectRows);
      if (slot === 1) {
        return makeSelectChain(
          currentAdminIds.map((u) => ({ userId: u })),
          currentAdminIds.filter((u) => u === targetUid).map((u) => ({ userId: u })),
        );
      }
      return makeSelectChain(
        currentMembers,
        currentMembers.filter((m) => m.userId === targetUid),
      );
    },
    execute: async (query: { queryChunks?: unknown[] }) => {
      const chunks = Array.isArray(query?.queryChunks) ? query.queryChunks : [];
      const sqlText = chunks
        .map((c) => (c && typeof c === 'object' && 'value' in c ? String((c as { value?: unknown }).value) : ''))
        .join('');
      const stringArgs = chunks.filter((c): c is string => typeof c === 'string');
      if (sqlText.includes('v2_cmd_upsert_project_member')) {
        sqlOps.push('upsert');
        const payload = JSON.parse(stringArgs[0] || '{}') as { projectId?: string; accessLevel?: string };
        if (payload.projectId && payload.accessLevel) {
          currentMembers = currentMembers.filter(
            (r) => !(r.projectId === payload.projectId && r.userId === targetUid),
          );
          currentMembers.push({
            projectId: payload.projectId,
            userId: targetUid,
            userName: '林建华',
            role: payload.accessLevel === 'operator' ? 'editor' : 'viewer',
            canViewPrice: payload.accessLevel !== 'viewer_no_price',
          });
        }
      } else if (sqlText.includes('v2_cmd_remove_project_member')) {
        sqlOps.push('remove');
        const payload = JSON.parse(stringArgs[0] || '{}') as { projectId?: string };
        if (payload.projectId) {
          currentMembers = currentMembers.filter(
            (r) => !(r.projectId === payload.projectId && r.userId === targetUid),
          );
        }
      } else if (sqlText.includes('v2_cmd_sync_admin_maintainer')) {
        sqlOps.push('sync_admin');
      }
      return [];
    },
  };
  const mockAccessGuard = { assertSystemAdmin: async () => undefined };
  const mockAuthz = {
    members: {
      list: async () => ({ members: { userList: [] } }),
      add: async (role: string, params: { members: { userList: Array<{ userID: string }> } }) => {
        sdkCalls.push({ op: 'add', role, userId: params.members.userList[0].userID });
      },
      remove: async (role: string, params: { members: { userList: Array<{ userID: string }> } }) => {
        sdkCalls.push({ op: 'remove', role, userId: params.members.userList[0].userID });
      },
    },
  };

  const svc = new ProjectMembersService(
    mockDb as never,
    mockAccessGuard as never,
    undefined,
    mockAuthz as never,
  );
  const cloudAdmin = { userId: adminUid, userName: '采购负责人', isAdminRole: true, appId: 'app_your_miaoda_app_id' };

  // 1. 一次给林建华勾选 QY01(可看价) + YL01(不看价)
  const r1 = await svc.saveUserAccess(
    targetUid,
    {
      userName: '林建华',
      isAdmin: false,
      projectGrants: [
        { projectId: p1, accessLevel: 'viewer_with_price' },
        { projectId: p2, accessLevel: 'viewer_no_price' },
      ],
    },
    cloudAdmin,
  );
  assert.equal(r1.removed, false);
  assert.deepEqual(sdkCalls, [{ op: 'add', role: 'member', userId: targetUid }]);
  assert.equal((r1.user as { projectGrants: unknown[] }).projectGrants.length, 2);

  // 2. 取消勾选 QY01、只保留 YL01
  sdkCalls.length = 0;
  sqlOps.length = 0;
  const r2 = await svc.saveUserAccess(
    targetUid,
    {
      userName: '林建华',
      isAdmin: false,
      projectGrants: [{ projectId: p2, accessLevel: 'operator' }],
    },
    cloudAdmin,
  );
  assert.equal(r2.removed, false);
  assert.ok(sqlOps.includes('upsert') && sqlOps.includes('remove'));
  assert.equal((r2.user as { projectGrants: Array<{ projectId: string; accessLevel: string }> }).projectGrants.length, 1);
  assert.equal((r2.user as { projectGrants: Array<{ projectId: string; accessLevel: string }> }).projectGrants[0].accessLevel, 'operator');

  // 3. 禁止当前登录管理员取消自身管理员身份
  await assert.rejects(
    () => svc.saveUserAccess(adminUid, { isAdmin: false, projectGrants: [] }, cloudAdmin),
    /不能取消当前登录账号的管理员权限/,
  );

  // 4. 取消勾选全部项目 → 彻底移出并回收平台 member 角色
  sdkCalls.length = 0;
  const r3 = await svc.saveUserAccess(targetUid, { isAdmin: false, projectGrants: [] }, cloudAdmin);
  assert.equal(r3.removed, true);
  assert.deepEqual(sdkCalls, [{ op: 'remove', role: 'member', userId: targetUid }]);
});
