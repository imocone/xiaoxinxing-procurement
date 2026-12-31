import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  Logger,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import {
  AuthNPaasService,
  AuthorizationSDK,
  DRIZZLE_DATABASE,
  type PostgresJsDatabase,
} from '@lark-apaas/fullstack-nestjs-core';
import { and, asc, eq, ne, sql } from 'drizzle-orm';
import { projectMembers, projects, supplierMaintainers } from '@server/database/schema';
import { mapPgCommandError, toIsoString, type RequestActor } from '@server/common/utils/actor.util';
import type {
  AccessProjectSummaryDto,
  AddAdminMemberRequest,
  AdminMemberDto,
  CurrentUserAccessDto,
  MemberSearchUserDto,
  ProjectAccessLevel,
  ProjectMemberDto,
  SaveUserAccessRequest,
  UpsertProjectMemberRequest,
  UserAccessDirectoryDto,
  UserAccessOverviewItemDto,
  UserProjectGrantDto,
} from '@shared/api.interface';
import { isProjectMemberRole } from '@shared/api.interface';
import { AccessGuardService } from './access-guard.service';

const ALLOWED_ACCESS_LEVELS = new Set(['operator', 'viewer_with_price', 'viewer_no_price']);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function toProjectAccessLevel(role: string, canViewPrice: boolean): ProjectAccessLevel {
  if (role === 'owner') return 'owner';
  if (role === 'editor') return 'operator';
  return canViewPrice ? 'viewer_with_price' : 'viewer_no_price';
}

function pickI18nName(name: Record<string, string> | undefined | null): string {
  if (!name || typeof name !== 'object') return '';
  return (name.zh_cn || name.en_us || Object.values(name).find((v) => typeof v === 'string' && v.trim()) || '').trim();
}

function pickAvatarUrl(avatar: unknown): string | null {
  if (typeof avatar === 'string') {
    const trimmed = avatar.trim();
    return trimmed || null;
  }
  if (avatar && typeof avatar === 'object') {
    const img = (avatar as { image?: Record<string, string | undefined> }).image;
    if (img && typeof img === 'object') {
      const candidate =
        img.large ||
        img.medium ||
        img.small ||
        Object.values(img).find((v): v is string => typeof v === 'string' && v.trim().length > 0);
      if (candidate?.trim()) return candidate.trim();
    }
  }
  return null;
}

function normalizeAccessLevel(raw: unknown): ProjectAccessLevel {
  if (raw === 'owner' || raw === 'operator' || raw === 'viewer_with_price' || raw === 'viewer_no_price') {
    return raw;
  }
  return 'viewer_no_price';
}

@Injectable()
export class ProjectMembersService {
  private readonly logger = new Logger(ProjectMembersService.name);

  constructor(
    @Inject(DRIZZLE_DATABASE) private readonly db: PostgresJsDatabase,
    private readonly accessGuard: AccessGuardService,
    @Optional() private readonly authnService?: AuthNPaasService,
    @Optional() private readonly authzSDK?: AuthorizationSDK,
  ) {}

  async getCurrentUserAccess(actor: RequestActor): Promise<CurrentUserAccessDto> {
    const res = await this.db.execute(sql`
      SELECT
        (v2_rls_is_admin() OR EXISTS(SELECT 1 FROM supplier_maintainers WHERE user_id = ${actor.userId})) AS is_admin,
        EXISTS(SELECT 1 FROM project_members WHERE user_id = ${actor.userId}) AS has_membership,
        EXISTS(SELECT 1 FROM project_members WHERE user_id = ${actor.userId} AND can_view_price = true) AS has_price_access,
        NOT EXISTS(SELECT 1 FROM projects) AS empty_workspace
    `);
    const row = (res as unknown as Array<{
      is_admin?: boolean;
      has_membership?: boolean;
      has_price_access?: boolean;
      empty_workspace?: boolean;
    }>)[0];
    const isAdmin = actor.isAdminRole === true || row?.is_admin === true;
    const hasAnyProject = isAdmin || row?.has_membership === true;
    const emptyWorkspace = row?.empty_workspace === true;

    return {
      userId: actor.userId,
      userName: actor.userName,
      isAdmin,
      hasAnyProject,
      canCreateProject: isAdmin || emptyWorkspace,
      canMaintainSuppliers: isAdmin,
      canViewSupplierDocs: isAdmin || row?.has_price_access === true,
    };
  }

  private async lookupUsersByIds(
    userIds: string[],
    hasAppContext: boolean,
  ): Promise<Map<string, { name: string; avatar: string | null }>> {
    const result = new Map<string, { name: string; avatar: string | null }>();
    const unique = Array.from(new Set(userIds.map((u) => u.trim()).filter((u) => /^\d+$/.test(u))));
    if (!hasAppContext || unique.length === 0 || !this.authnService) return result;
    try {
      const profiles = await this.authnService.listUsersByIds(unique);
      for (let i = 0; i < unique.length; i += 1) {
        const info = profiles[i];
        if (!info) continue;
        const uid = String(info.miaodaUserID || unique[i]);
        const name = pickI18nName(info.name as Record<string, string> | undefined);
        result.set(uid, { name, avatar: pickAvatarUrl(info.avatar) });
      }
    } catch (err) {
      this.logger.warn(`listUsersByIds 补全成员资料降级：${err instanceof Error ? err.message : String(err)}`);
    }
    return result;
  }

  async listProjectMembers(projectId: string, actor: RequestActor): Promise<ProjectMemberDto[]> {
    await this.accessGuard.assertProjectAccess(projectId, actor, { requireOwner: true });
    try {
      const res = await this.db.execute(
        sql`SELECT v2_qry_project_members(${projectId}::uuid) AS members`,
      );
      const rawList = (res as unknown as Array<{ members?: Array<Record<string, unknown>> }>)[0]?.members;
      const rows = Array.isArray(rawList) ? rawList : [];
      const userMap = await this.lookupUsersByIds(
        rows.map((r) => String(r.userId ?? '')),
        Boolean(actor.appId),
      );

      return rows.map((r): ProjectMemberDto => {
        const userId = String(r.userId ?? '');
        const profile = userMap.get(userId);
        const roleStr = String(r.role ?? 'viewer');
        return {
          id: String(r.id ?? ''),
          projectId: String(r.projectId ?? projectId),
          userId,
          userName: profile?.name || String(r.userName ?? userId),
          avatar: profile?.avatar ?? null,
          role: isProjectMemberRole(roleStr) ? roleStr : 'viewer',
          canViewPrice: r.canViewPrice === true,
          accessLevel: normalizeAccessLevel(r.accessLevel),
          createdAt: toIsoString(r.createdAt as string | Date | null),
          updatedAt: toIsoString(r.updatedAt as string | Date | null),
        };
      });
    } catch (err) {
      mapPgCommandError(err);
    }
  }

  private canSyncPlatformRole(actor: RequestActor, userId: string): boolean {
    return Boolean(this.authzSDK && actor.appId && /^\d+$/.test(userId));
  }

  async upsertProjectMember(
    projectId: string,
    dto: UpsertProjectMemberRequest,
    actor: RequestActor,
  ): Promise<ProjectMemberDto> {
    await this.accessGuard.assertSystemAdmin(actor, '仅管理员可添加或修改项目成员');
    const userId = typeof dto?.userId === 'string' ? dto.userId.trim() : '';
    if (!userId || userId === 'anonymous') {
      throw new BadRequestException('请选择有效的内部同事');
    }
    if (!dto?.accessLevel || !ALLOWED_ACCESS_LEVELS.has(dto.accessLevel)) {
      throw new BadRequestException('权限档位仅支持：操作员 / 仅查看(可看价格) / 仅查看(不看价格)');
    }
    const userName = typeof dto.userName === 'string' && dto.userName.trim() ? dto.userName.trim() : undefined;

    // 同步赋予妙搭平台 member 角色，确保获授项目权限的同事能直接打开线上应用
    if (this.canSyncPlatformRole(actor, userId)) {
      try {
        await this.authzSDK!.members.add('member', {
          members: { userList: [{ userID: userId }] },
        });
      } catch (err) {
        this.logger.warn(
          `AuthorizationSDK.members.add('member') 失败：${err instanceof Error ? err.message : String(err)}`,
        );
        throw err;
      }
    }

    try {
      const payload = {
        projectId,
        userId,
        userName: userName ?? null,
        accessLevel: dto.accessLevel,
      };
      const res = await this.db.execute(
        sql`SELECT v2_cmd_upsert_project_member(${JSON.stringify(payload)}::jsonb) AS member`,
      );
      const r = (res as unknown as Array<{ member?: Record<string, unknown> }>)[0]?.member;
      if (!r) throw new BadRequestException('保存项目成员失败');
      const roleStr = String(r.role ?? 'viewer');
      return {
        id: String(r.id ?? ''),
        projectId: String(r.projectId ?? projectId),
        userId: String(r.userId ?? userId),
        userName: String(r.userName ?? userName ?? userId),
        role: isProjectMemberRole(roleStr) ? roleStr : 'viewer',
        canViewPrice: r.canViewPrice === true,
        accessLevel: normalizeAccessLevel(r.accessLevel),
        createdAt: toIsoString(r.createdAt as string | Date | null),
        updatedAt: toIsoString(r.updatedAt as string | Date | null),
      };
    } catch (err) {
      mapPgCommandError(err);
    }
  }

  async removeProjectMember(
    projectId: string,
    targetUserId: string,
    actor: RequestActor,
  ): Promise<{ deleted: true; projectId: string; userId: string }> {
    await this.accessGuard.assertSystemAdmin(actor, '仅管理员可移除项目成员');
    const cleanUid = targetUserId.trim();
    if (!cleanUid) throw new BadRequestException('缺少成员标识');
    try {
      await this.db.execute(
        sql`SELECT v2_cmd_remove_project_member(${JSON.stringify({ projectId, userId: cleanUid })}::jsonb) AS result`,
      );
    } catch (err) {
      mapPgCommandError(err);
    }

    // 若该同事已无任何项目权限且不是系统管理员，同步收回平台 member 准入角色
    if (this.canSyncPlatformRole(actor, cleanUid)) {
      try {
        const remainRes = await this.db.execute(sql`
          SELECT
            EXISTS(SELECT 1 FROM project_members WHERE user_id = ${cleanUid}) AS has_proj,
            EXISTS(SELECT 1 FROM supplier_maintainers WHERE user_id = ${cleanUid}) AS is_adm
        `);
        const remain = (remainRes as unknown as Array<{ has_proj?: boolean; is_adm?: boolean }>)[0];
        if (!remain?.has_proj && !remain?.is_adm) {
          await this.authzSDK!.members.remove('member', {
            members: { userList: [{ userID: cleanUid }] },
          });
        }
      } catch (err) {
        this.logger.warn(
          `AuthorizationSDK.members.remove('member') 警告：${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    return { deleted: true, projectId, userId: cleanUid };
  }

  async listAdminMembers(actor: RequestActor): Promise<AdminMemberDto[]> {
    await this.accessGuard.assertSystemAdmin(actor, '仅管理员可查看管理员名单');
    const dbRows = await this.db.select({ userId: supplierMaintainers.userId }).from(supplierMaintainers);
    const idSet = new Set<string>(dbRows.map((r) => r.userId));
    const sdkProfiles = new Map<string, { name: string; avatar: string | null; email: string | null }>();

    if (this.authzSDK && actor.appId) {
      try {
        const sdkRes = await this.authzSDK.members.list('admin', { type: 'User', pageSize: 100 });
        for (const u of sdkRes?.members?.userList ?? []) {
          const uid = String(u.miaodaUserID ?? u.userID ?? '').trim();
          if (!uid) continue;
          idSet.add(uid);
          sdkProfiles.set(uid, {
            name: pickI18nName(u.name as Record<string, string> | undefined),
            avatar: pickAvatarUrl(u.avatar),
            email: u.email ?? null,
          });
        }
      } catch (err) {
        this.logger.warn(`AuthorizationSDK.members.list('admin') 降级读取本地管理员表：${err instanceof Error ? err.message : String(err)}`);
      }
    }

    const ids = Array.from(idSet);
    const contactMap = await this.lookupUsersByIds(ids, Boolean(actor.appId));

    return ids.map((uid): AdminMemberDto => {
      const sdkInfo = sdkProfiles.get(uid);
      const contact = contactMap.get(uid);
      return {
        userId: uid,
        userName: sdkInfo?.name || contact?.name || (uid === actor.userId ? actor.userName : uid),
        avatar: sdkInfo?.avatar ?? contact?.avatar ?? null,
        email: sdkInfo?.email ?? null,
        isCurrentUser: uid === actor.userId,
      };
    });
  }

  async addAdminMember(dto: AddAdminMemberRequest, actor: RequestActor): Promise<AdminMemberDto> {
    await this.accessGuard.assertSystemAdmin(actor, '仅管理员可添加管理员');
    const userId = typeof dto?.userId === 'string' ? dto.userId.trim() : '';
    if (!userId || userId === 'anonymous') {
      throw new BadRequestException('请选择有效的企业内部同事');
    }

    if (this.canSyncPlatformRole(actor, userId)) {
      try {
        await this.authzSDK!.members.add('admin', {
          members: { userList: [{ userID: userId }] },
        });
      } catch (err) {
        this.logger.warn(`AuthorizationSDK.members.add('admin') 失败：${err instanceof Error ? err.message : String(err)}`);
        throw err;
      }
    }

    try {
      await this.db.execute(sql`SELECT v2_cmd_sync_admin_maintainer(${userId}, true) AS result`);
    } catch (err) {
      mapPgCommandError(err);
    }

    const contactMap = await this.lookupUsersByIds([userId], Boolean(actor.appId));
    const contact = contactMap.get(userId);
    return {
      userId,
      userName: dto.userName?.trim() || contact?.name || userId,
      avatar: contact?.avatar ?? null,
      email: null,
      isCurrentUser: userId === actor.userId,
    };
  }

  async removeAdminMember(
    targetUserId: string,
    actor: RequestActor,
  ): Promise<{ deleted: true; userId: string }> {
    await this.accessGuard.assertSystemAdmin(actor, '仅管理员可移除管理员');
    const cleanUid = targetUserId.trim();
    if (!cleanUid) throw new BadRequestException('缺少管理员标识');
    if (cleanUid === actor.userId) {
      throw new BadRequestException('不能移除当前登录的管理员账号');
    }

    try {
      await this.db.execute(sql`SELECT v2_cmd_sync_admin_maintainer(${cleanUid}, false) AS result`);
    } catch (err) {
      mapPgCommandError(err);
    }

    if (this.canSyncPlatformRole(actor, cleanUid)) {
      try {
        // 若被卸任管理员仍归属于某些项目，先确保其保留普通成员准入
        const projRes = await this.db.execute(
          sql`SELECT EXISTS(SELECT 1 FROM project_members WHERE user_id = ${cleanUid}) AS has_proj`,
        );
        const hasProj = (projRes as unknown as Array<{ has_proj?: boolean }>)[0]?.has_proj === true;
        if (hasProj) {
          await this.authzSDK!.members.add('member', {
            members: { userList: [{ userID: cleanUid }] },
          });
        }
        await this.authzSDK!.members.remove('admin', {
          members: { userList: [{ userID: cleanUid }] },
        });
      } catch (err) {
        this.logger.warn(`AuthorizationSDK.members.remove('admin') 警告：${err instanceof Error ? err.message : String(err)}`);
      }
    }

    return { deleted: true, userId: cleanUid };
  }

  /** 以人为中心的全局成员与项目权限总览（仅管理员可查） */
  async listUserAccessDirectory(actor: RequestActor): Promise<UserAccessDirectoryDto> {
    await this.accessGuard.assertSystemAdmin(actor, '仅管理员可查看人员与权限总览');

    const [projectRows, adminRows, memberRows] = await Promise.all([
      this.db
        .select({
          id: projects.id,
          code: projects.code,
          name: projects.name,
          status: projects.status,
        })
        .from(projects)
        .orderBy(asc(projects.code)),
      this.db.select({ userId: supplierMaintainers.userId }).from(supplierMaintainers),
      this.db
        .select({
          projectId: projectMembers.projectId,
          userId: projectMembers.userId,
          userName: projectMembers.userName,
          role: projectMembers.role,
          canViewPrice: projectMembers.canViewPrice,
        })
        .from(projectMembers),
    ]);

    const projectSummaries: AccessProjectSummaryDto[] = projectRows.map((p) => ({
      id: p.id,
      code: p.code,
      name: p.name,
      status: p.status,
    }));
    const projectMap = new Map(projectSummaries.map((p) => [p.id, p]));
    const projectOrder = new Map(projectSummaries.map((p, idx) => [p.id, idx]));

    const adminIds = new Set<string>(adminRows.map((r) => r.userId));
    const sdkProfiles = new Map<string, { name: string; avatar: string | null; email: string | null }>();

    if (this.authzSDK && actor.appId) {
      try {
        const sdkRes = await this.authzSDK.members.list('admin', { type: 'User', pageSize: 100 });
        for (const u of sdkRes?.members?.userList ?? []) {
          const uid = String(u.miaodaUserID ?? u.userID ?? '').trim();
          if (!uid) continue;
          adminIds.add(uid);
          sdkProfiles.set(uid, {
            name: pickI18nName(u.name as Record<string, string> | undefined),
            avatar: pickAvatarUrl(u.avatar),
            email: u.email ?? null,
          });
        }
      } catch (err) {
        this.logger.warn(
          `AuthorizationSDK.members.list('admin') 降级读取本地管理员表：${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    const userIds = new Set<string>(adminIds);
    const dbNames = new Map<string, string>();
    const grantsByUser = new Map<string, UserProjectGrantDto[]>();

    for (const row of memberRows) {
      const proj = projectMap.get(row.projectId);
      if (!proj) continue;
      userIds.add(row.userId);
      if (row.userName?.trim() && row.userName.trim() !== row.userId) {
        dbNames.set(row.userId, row.userName.trim());
      }
      const list = grantsByUser.get(row.userId) ?? [];
      list.push({
        projectId: proj.id,
        projectCode: proj.code,
        projectName: proj.name,
        accessLevel: toProjectAccessLevel(row.role, row.canViewPrice === true),
      });
      grantsByUser.set(row.userId, list);
    }

    const allIds = Array.from(userIds);
    const contactMap = await this.lookupUsersByIds(allIds, Boolean(actor.appId));

    const users: UserAccessOverviewItemDto[] = allIds.map((uid) => {
      const sdkInfo = sdkProfiles.get(uid);
      const contact = contactMap.get(uid);
      const grants = (grantsByUser.get(uid) ?? []).sort(
        (a, b) => (projectOrder.get(a.projectId) ?? 999) - (projectOrder.get(b.projectId) ?? 999),
      );
      return {
        userId: uid,
        userName:
          sdkInfo?.name ||
          contact?.name ||
          dbNames.get(uid) ||
          (uid === actor.userId ? actor.userName : uid),
        avatar: sdkInfo?.avatar ?? contact?.avatar ?? null,
        email: sdkInfo?.email ?? null,
        isAdmin: adminIds.has(uid),
        isCurrentUser: uid === actor.userId,
        projectGrants: grants,
      };
    });

    users.sort((a, b) => {
      if (a.isCurrentUser !== b.isCurrentUser) return a.isCurrentUser ? -1 : 1;
      if (a.isAdmin !== b.isAdmin) return a.isAdmin ? -1 : 1;
      return a.userName.localeCompare(b.userName, 'zh-CN');
    });

    return {
      projects: projectSummaries,
      users,
    };
  }

  /** 按人一次性保存管理员身份及全部勾选项目权限（勾选哪些项目就开通哪些，未勾的自动移除） */
  async saveUserAccess(
    targetUserId: string,
    dto: SaveUserAccessRequest,
    actor: RequestActor,
  ): Promise<{ removed: boolean; user: UserAccessOverviewItemDto | null }> {
    await this.accessGuard.assertSystemAdmin(actor, '仅管理员可修改人员权限');
    const cleanUid = targetUserId.trim();
    if (!cleanUid || cleanUid === 'anonymous') {
      throw new BadRequestException('请选择有效的企业内部同事');
    }
    if (!dto || typeof dto.isAdmin !== 'boolean') {
      throw new BadRequestException('请指定明确的身份类型（管理员或普通成员）');
    }
    if (cleanUid === actor.userId && !dto.isAdmin) {
      throw new BadRequestException('不能取消当前登录账号的管理员权限');
    }

    const rawGrants = Array.isArray(dto.projectGrants) ? dto.projectGrants : [];
    const targetGrantMap = new Map<string, 'operator' | 'viewer_with_price' | 'viewer_no_price'>();
    if (!dto.isAdmin) {
      for (const g of rawGrants) {
        const pid = typeof g?.projectId === 'string' ? g.projectId.trim() : '';
        if (!UUID_RE.test(pid)) {
          throw new BadRequestException('包含无效的项目标识');
        }
        if (!g?.accessLevel || !ALLOWED_ACCESS_LEVELS.has(g.accessLevel)) {
          throw new BadRequestException('权限档位仅支持：操作员 / 仅查看(可看价格) / 仅查看(不看价格)');
        }
        targetGrantMap.set(pid, g.accessLevel);
      }
    }

    const [allProjectRows, existingAdminRows, existingMemberRows] = await Promise.all([
      this.db.select({ id: projects.id }).from(projects),
      this.db
        .select({ userId: supplierMaintainers.userId })
        .from(supplierMaintainers)
        .where(eq(supplierMaintainers.userId, cleanUid)),
      this.db
        .select({
          projectId: projectMembers.projectId,
          role: projectMembers.role,
          canViewPrice: projectMembers.canViewPrice,
        })
        .from(projectMembers)
        .where(eq(projectMembers.userId, cleanUid)),
    ]);

    const validProjectIds = new Set(allProjectRows.map((p) => p.id));
    for (const pid of targetGrantMap.keys()) {
      if (!validProjectIds.has(pid)) {
        throw new BadRequestException('所选项目不存在或已被删除，请刷新后重试');
      }
    }

    let wasPlatformAdmin = false;
    if (this.authzSDK && actor.appId) {
      try {
        const sdkRes = await this.authzSDK.members.list('admin', { type: 'User', pageSize: 100 });
        for (const u of sdkRes?.members?.userList ?? []) {
          const uid = String(u.miaodaUserID ?? u.userID ?? '').trim();
          if (uid === cleanUid) {
            wasPlatformAdmin = true;
            break;
          }
        }
      } catch (err) {
        this.logger.warn(
          `AuthorizationSDK.members.list('admin') 查询降级：${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    const wasLocalAdmin = existingAdminRows.length > 0;
    const wasAdmin = wasLocalAdmin || wasPlatformAdmin;
    const cleanName = typeof dto.userName === 'string' && dto.userName.trim() ? dto.userName.trim() : null;

    if (dto.isAdmin) {
      if (this.canSyncPlatformRole(actor, cleanUid)) {
        try {
          await this.authzSDK!.members.add('admin', {
            members: { userList: [{ userID: cleanUid }] },
          });
        } catch (err) {
          this.logger.warn(
            `AuthorizationSDK.members.add('admin') 失败：${err instanceof Error ? err.message : String(err)}`,
          );
          throw err;
        }
      }
      try {
        await this.db.execute(sql`SELECT v2_cmd_sync_admin_maintainer(${cleanUid}, true) AS result`);
      } catch (err) {
        mapPgCommandError(err);
      }
    } else {
      const existingByProject = new Map(existingMemberRows.map((r) => [r.projectId, r]));

      // 预检 1：禁止通过接口静默跳过对项目负责人的降权请求（UI 对 owner 固定传 operator 维持不变）
      for (const [projectId, accessLevel] of targetGrantMap.entries()) {
        const prev = existingByProject.get(projectId);
        if (prev?.role === 'owner' && accessLevel !== 'operator') {
          throw new ConflictException('项目负责人权限不能直接降级，请先指定其他项目负责人后再调整');
        }
      }

      // 预检 2：在卸任管理员或移除任何项目前，先核验不会触碰“项目最后一位负责人”约束，避免半成品状态
      for (const row of existingMemberRows) {
        if (targetGrantMap.has(row.projectId)) continue;
        if (row.role === 'owner') {
          const otherOwners = await this.db
            .select({ id: projectMembers.id })
            .from(projectMembers)
            .where(
              and(
                eq(projectMembers.projectId, row.projectId),
                eq(projectMembers.role, 'owner'),
                ne(projectMembers.userId, cleanUid),
              ),
            )
            .limit(1);
          if (otherOwners.length === 0) {
            throw new ConflictException('该同事是项目的最后一位负责人，不能直接移除，请先指定其他负责人');
          }
        }
      }

      // 勾选了至少一个项目时，先同步赋予妙搭平台 member 准入角色
      if (targetGrantMap.size > 0 && this.canSyncPlatformRole(actor, cleanUid)) {
        try {
          await this.authzSDK!.members.add('member', {
            members: { userList: [{ userID: cleanUid }] },
          });
        } catch (err) {
          this.logger.warn(
            `AuthorizationSDK.members.add('member') 失败：${err instanceof Error ? err.message : String(err)}`,
          );
          throw err;
        }
      }

      // 1. 若原本是管理员（含仅在飞书平台侧授权的 admin），先卸任管理员
      if (wasLocalAdmin) {
        try {
          await this.db.execute(sql`SELECT v2_cmd_sync_admin_maintainer(${cleanUid}, false) AS result`);
        } catch (err) {
          mapPgCommandError(err);
        }
      }
      if (wasAdmin && this.canSyncPlatformRole(actor, cleanUid)) {
        try {
          await this.authzSDK!.members.remove('admin', {
            members: { userList: [{ userID: cleanUid }] },
          });
        } catch (err) {
          this.logger.warn(
            `AuthorizationSDK.members.remove('admin') 警告：${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }

      // 2. 写入或更新已勾选的项目权限（owner + operator 维持不变，其余档位已由上方预检拦截）
      for (const [projectId, accessLevel] of targetGrantMap.entries()) {
        const prev = existingByProject.get(projectId);
        if (prev?.role === 'owner') continue;
        try {
          const payload = {
            projectId,
            userId: cleanUid,
            userName: cleanName,
            accessLevel,
          };
          await this.db.execute(
            sql`SELECT v2_cmd_upsert_project_member(${JSON.stringify(payload)}::jsonb) AS member`,
          );
        } catch (err) {
          mapPgCommandError(err);
        }
      }

      // 3. 移除未勾选的项目权限
      for (const row of existingMemberRows) {
        if (targetGrantMap.has(row.projectId)) continue;
        try {
          await this.db.execute(
            sql`SELECT v2_cmd_remove_project_member(${JSON.stringify({ projectId: row.projectId, userId: cleanUid })}::jsonb) AS result`,
          );
        } catch (err) {
          mapPgCommandError(err);
        }
      }

      // 4. 若已彻底无任何项目权限且非管理员，同步收回平台 member 角色
      if (targetGrantMap.size === 0 && this.canSyncPlatformRole(actor, cleanUid)) {
        try {
          await this.authzSDK!.members.remove('member', {
            members: { userList: [{ userID: cleanUid }] },
          });
        } catch (err) {
          this.logger.warn(
            `AuthorizationSDK.members.remove('member') 警告：${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    }

    const directory = await this.listUserAccessDirectory(actor);
    const updatedUser = directory.users.find((u) => u.userId === cleanUid) ?? null;
    return {
      removed: updatedUser === null,
      user: updatedUser,
    };
  }

  /** 仅搜索企业内部同事，服务端硬禁用外部联系人（防误拉供应商销售） */
  async searchInternalUsers(query: string, actor: RequestActor): Promise<MemberSearchUserDto[]> {
    await this.accessGuard.assertSystemAdmin(actor, '仅管理员可搜索添加成员');
    const cleanQuery = query.trim();
    if (!cleanQuery) return [];
    if (!this.authzSDK || !actor.appId) {
      throw new ServiceUnavailableException('当前环境未接入企业通讯录搜索服务');
    }

    const res = await this.authzSDK.search.search({
      query: cleanQuery,
      filters: {
        userParam: { commonParam: { searchable: true, pageSize: 20, offset: 0 } },
        departmentParam: { commonParam: { searchable: false } },
        chatParam: { commonParam: { searchable: false } },
      },
      includeExternalUser: false,
      includeExternalGroup: false,
      pageSize: 20,
      page: 1,
    });

    const items = res?.result?.userResult?.items ?? [];
    const seen = new Set<string>();
    const out: MemberSearchUserDto[] = [];
    for (const u of items) {
      if (u.userType === '_externalUser') continue;
      const uid = String(u.miaodaUserID ?? u.userID ?? '').trim();
      if (!uid || seen.has(uid)) continue;
      seen.add(uid);
      out.push({
        userId: uid,
        name: pickI18nName(u.name as Record<string, string> | undefined) || uid,
        avatar: pickAvatarUrl(u.avatar),
        departmentName: pickI18nName(u.department?.name as Record<string, string> | undefined) || null,
        email: u.email ?? null,
      });
    }
    return out;
  }
}
