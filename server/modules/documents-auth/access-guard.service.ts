import { ForbiddenException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { DRIZZLE_DATABASE, type PostgresJsDatabase } from '@lark-apaas/fullstack-nestjs-core';
import { and, eq, sql } from 'drizzle-orm';
import { projectMembers, projects, supplierMaintainers } from '@server/database/schema';
import { toPgUuidArray, type RequestActor } from '@server/common/utils/actor.util';
import type { ProjectMemberRole } from '@shared/api.interface';
import { isProjectMemberRole } from '@shared/api.interface';

export interface ProjectAccessResult {
  projectId: string;
  role: ProjectMemberRole;
  canWrite: boolean;
  canViewPrice: boolean;
  isAdmin: boolean;
  canManageMembers: boolean;
}

export interface RawResolvedAccess {
  projectId?: string;
  ownerUserId?: string;
  role?: string;
  canViewPrice?: boolean;
  isAdmin?: boolean;
}

/**
 * 统一对象级授权闸门（单条 SQL 支持全局管理员穿透与项目内四身份隔离）
 */
@Injectable()
export class AccessGuardService {
  constructor(@Inject(DRIZZLE_DATABASE) private readonly db: PostgresJsDatabase) {}

  async isSystemAdmin(actor: RequestActor): Promise<boolean> {
    if (actor.isAdminRole === true) return true;
    const result = await this.db.execute(sql`
      SELECT (
        v2_rls_is_admin()
        OR EXISTS(SELECT 1 FROM supplier_maintainers WHERE user_id = ${actor.userId})
      ) AS is_admin
    `);
    const row = (result as unknown as Array<{ is_admin?: boolean }>)[0];
    return row?.is_admin === true;
  }

  async assertSystemAdmin(actor: RequestActor, message = '仅管理员可执行此操作'): Promise<void> {
    if (await this.isSystemAdmin(actor)) return;
    throw new ForbiddenException(message);
  }

  assertResolvedAccess(
    raw: RawResolvedAccess | null | undefined,
    opts?: { requireOwner?: boolean; requireWrite?: boolean; requirePrice?: boolean; notFoundMessage?: string },
  ): ProjectAccessResult {
    if (!raw || !raw.projectId) {
      throw new NotFoundException(opts?.notFoundMessage ?? '项目不存在');
    }

    if (!raw.role || !isProjectMemberRole(raw.role)) {
      throw new ForbiddenException('未获得项目成员权限');
    }
    const isAdmin = raw.isAdmin === true;
    const role: ProjectMemberRole = isAdmin ? 'owner' : raw.role;
    if (opts?.requireOwner && role !== 'owner' && !isAdmin) {
      throw new ForbiddenException('仅管理员或项目负责人可执行此操作');
    }
    const canViewPrice = isAdmin || raw.canViewPrice === true;
    const canWrite: boolean = isAdmin || role === 'owner' || role === 'editor';

    if (opts?.requireWrite && !canWrite) {
      throw new ForbiddenException('当前账号仅有只读权限，无法执行修改操作');
    }
    if (opts?.requirePrice && !canViewPrice) {
      throw new ForbiddenException('当前账号无权查看本项目报价金额或含价原件');
    }

    return {
      projectId: raw.projectId,
      role,
      canWrite,
      canViewPrice,
      isAdmin,
      canManageMembers: isAdmin,
    };
  }

  async assertProjectAccess(
    projectId: string,
    actor: RequestActor,
    opts?: { requireOwner?: boolean; requireWrite?: boolean; requirePrice?: boolean },
  ): Promise<ProjectAccessResult> {
    const res = await this.db.execute(
      sql`SELECT v2_resolve_project_access(${projectId}::uuid, ${actor.userId}) AS access`,
    );
    const raw = (res as unknown as Array<{ access?: RawResolvedAccess | null }>)[0]?.access;
    if (!raw) {
      throw new NotFoundException('项目不存在');
    }
    return this.assertResolvedAccess(raw, opts);
  }

  // 企业公共供应商档案：管理员可维护，任意项目成员可只读查询。
  async assertSupplierAccess(actor: RequestActor, write = false): Promise<boolean> {
    const result = await this.db.execute(sql`
      SELECT (
               v2_rls_is_admin()
               OR EXISTS(SELECT 1 FROM supplier_maintainers WHERE user_id = ${actor.userId})
             ) AS maintain,
             EXISTS(SELECT 1 FROM project_members WHERE user_id = ${actor.userId}) AS member
    `);
    const rights = (result as unknown as Array<{ maintain?: boolean; member?: boolean }>)[0];
    const isAdmin = actor.isAdminRole === true || rights?.maintain === true;
    if (isAdmin) return true;
    if (write || rights?.member !== true) throw new ForbiddenException('无企业供应商档案权限');
    return false;
  }

  /**
   * 供应商级文件（企业资质证照等）：
   * - 维护（上传/删除）：仅管理员或供应商维护员；
   * - 查看：管理员或在任意项目中具备看价权（can_view_price=true）的成员；
   * - 仅无看价权成员：不可查看任何供应商文件。
   */
  async getSupplierDocumentAccess(actor: RequestActor): Promise<{
    maintain: boolean;
    member: boolean;
    canViewSupplierDocs: boolean;
  }> {
    const result = await this.db.execute(sql`
      SELECT (
               v2_rls_is_admin()
               OR EXISTS(SELECT 1 FROM supplier_maintainers WHERE user_id = ${actor.userId})
             ) AS maintain,
             EXISTS(SELECT 1 FROM project_members WHERE user_id = ${actor.userId}) AS member,
             EXISTS(
               SELECT 1 FROM project_members
               WHERE user_id = ${actor.userId} AND can_view_price = true
             ) AS has_price_access
    `);
    const rights = (result as unknown as Array<{
      maintain?: boolean;
      member?: boolean;
      has_price_access?: boolean;
    }>)[0];
    const maintain = actor.isAdminRole === true || rights?.maintain === true;
    const member = maintain || rights?.member === true;
    const canViewSupplierDocs = maintain || rights?.has_price_access === true;
    return { maintain, member, canViewSupplierDocs };
  }

  /** 封堵非管理员建项目：仅管理员或首个空工作区冷启动允许新建项目 */
  async assertCanCreateProject(actor: RequestActor): Promise<void> {
    if (actor.isAdminRole === true) return;
    const result = await this.db.execute(sql`
      SELECT (
               v2_rls_is_admin()
               OR EXISTS(SELECT 1 FROM supplier_maintainers WHERE user_id = ${actor.userId})
             ) AS is_admin,
             EXISTS(SELECT 1 FROM projects) AS has_projects
    `);
    const rights = (result as unknown as Array<{ is_admin?: boolean; has_projects?: boolean }>)[0];
    if (rights?.is_admin === true || rights?.has_projects === false) {
      return;
    }
    throw new ForbiddenException('仅管理员可新建采购项目');
  }

  /** 批量单句 SQL 过滤当前用户有权访问的项目集合（管理员自动穿透全部存在项目） */
  async filterAccessibleProjectIds(projectIds: string[], actor: RequestActor): Promise<Set<string>> {
    const uniqueIds: string[] = Array.from(new Set(projectIds));
    if (uniqueIds.length === 0) return new Set<string>();

    if (await this.isSystemAdmin(actor)) {
      const allRows = await this.db
        .select({ projectId: projects.id })
        .from(projects)
        .where(sql`${projects.id} = ANY(${toPgUuidArray(uniqueIds)}::uuid[])`);
      return new Set<string>(allRows.map((r) => r.projectId));
    }

    const rows = await this.db
      .select({ projectId: projects.id })
      .from(projects)
      .innerJoin(
        projectMembers,
        and(eq(projectMembers.projectId, projects.id), eq(projectMembers.userId, actor.userId)),
      )
      .where(sql`${projects.id} = ANY(${toPgUuidArray(uniqueIds)}::uuid[])`);

    return new Set<string>(rows.map((r) => r.projectId));
  }

  /** 读取当前用户在全部可见项目中的权限及管理员资格（供 MCP 与 /api/auth/me 复用） */
  async getCallerCapabilities(actor: RequestActor): Promise<{
    isAdmin: boolean;
    canMaintainSuppliers: boolean;
    membershipsByProjectId: Map<string, ProjectAccessResult>;
  }> {
    const isAdmin = await this.isSystemAdmin(actor);
    if (isAdmin) {
      const allProjects = await this.db.select({ id: projects.id }).from(projects);
      const membershipsByProjectId = new Map<string, ProjectAccessResult>();
      for (const p of allProjects) {
        membershipsByProjectId.set(p.id, {
          projectId: p.id,
          role: 'owner',
          canWrite: true,
          canViewPrice: true,
          isAdmin: true,
          canManageMembers: true,
        });
      }
      return { isAdmin: true, canMaintainSuppliers: true, membershipsByProjectId };
    }

    const [maintainerRows, memberRows] = await Promise.all([
      this.db
        .select({ userId: supplierMaintainers.userId })
        .from(supplierMaintainers)
        .where(eq(supplierMaintainers.userId, actor.userId))
        .limit(1),
      this.db
        .select({
          projectId: projectMembers.projectId,
          role: projectMembers.role,
          canViewPrice: projectMembers.canViewPrice,
        })
        .from(projectMembers)
        .where(eq(projectMembers.userId, actor.userId)),
    ]);

    const membershipsByProjectId = new Map<string, ProjectAccessResult>();
    for (const row of memberRows) {
      if (!isProjectMemberRole(row.role)) continue;
      membershipsByProjectId.set(row.projectId, {
        projectId: row.projectId,
        role: row.role,
        canWrite: row.role === 'owner' || row.role === 'editor',
        canViewPrice: row.canViewPrice === true,
        isAdmin: false,
        canManageMembers: false,
      });
    }

    const canMaintain = maintainerRows.length > 0;
    return {
      isAdmin: canMaintain,
      canMaintainSuppliers: canMaintain,
      membershipsByProjectId,
    };
  }
}
