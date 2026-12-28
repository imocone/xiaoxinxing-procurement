import { BadRequestException, ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { DRIZZLE_DATABASE, type PostgresJsDatabase } from '@lark-apaas/fullstack-nestjs-core';
import { and, desc, eq, sql } from 'drizzle-orm';
import {
  projects,
  suppliers,
} from '@server/database/schema';
import type { RequestActor } from '@server/common/utils/actor.util';
import { mapPgCommandError, toIsoString } from '@server/common/utils/actor.util';
import { unwrapValidation } from '@server/common/utils/dto.util';
import {
  isPlainRecord,
  parseOptionalTrimmedString,
  parsePositiveSafeInt,
  parseRequiredString,
  parseStringArrayInput,
  validateSupplierContactsInput,
} from '@server/domain';
import {
  isProjectMemberRole,
  isProjectStatus,
  isSupplierStatus,
  type CreateProjectRequest,
  type CreateSupplierRequest,
  type ProjectDto,
  type SupplierContact,
  type SupplierDto,
  type UpdateProjectRequest,
  type UpdateSupplierRequest,
} from '@shared/api.interface';
import { AccessGuardService } from '@server/modules/documents-auth/access-guard.service';

const mapProjectRow = (
  r: typeof projects.$inferSelect,
  extras?: { itemCount?: number; invitationCount?: number },
): ProjectDto => ({
  id: r.id,
  evaluationBasis: r.evaluationBasis === 'performance' ? r.evaluationBasis : undefined,
  fieldAliases:Array.isArray(r.fieldAliases)?r.fieldAliases:[],
  code: r.code,
  name: r.name,
  description: r.description,
  defaultCurrency: r.defaultCurrency,
  status: isProjectStatus(r.status) ? r.status : 'active',
  ownerUserId: r.ownerUserId,
  ownerName: r.ownerName,
  lockVersion: r.lockVersion,
  activeListVersionNo: r.activeListVersionNo ?? 1,
  createdAt: toIsoString(r.createdAt),
  updatedAt: toIsoString(r.updatedAt),
  itemCount: extras?.itemCount,
  invitationCount: extras?.invitationCount,
});

import { parseTrimmedStringArray } from '@server/domain/document-purposes';

const parseContacts = (raw: unknown): SupplierContact[] => {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null)
    .map((x: Record<string, unknown>) => ({
      name: String(x.name ?? ''),
      role: x.role ? String(x.role) : undefined,
      phone: x.phone ? String(x.phone) : undefined,
      wechat: x.wechat ? String(x.wechat) : undefined,
      email: x.email ? String(x.email) : undefined,
    }))
    .filter((c: SupplierContact) => c.name.trim().length > 0);
};

const mapSupplierRow = (r: typeof suppliers.$inferSelect): SupplierDto => ({
  id: r.id,
  code: r.code,
  name: r.name,
  shortName: r.shortName,
  contacts: parseContacts(r.contactsJson),
  capabilities: parseTrimmedStringArray(r.capabilitiesJson),
  notes: r.notes,
  status: isSupplierStatus(r.status) ? r.status : 'active',
  lockVersion: r.lockVersion,
  createdAt: toIsoString(r.createdAt),
  updatedAt: toIsoString(r.updatedAt),
});

@Injectable()
export class ProjectsSuppliersService {
  constructor(
    @Inject(DRIZZLE_DATABASE) private readonly db: PostgresJsDatabase,
    private readonly accessGuard: AccessGuardService,
  ) {}

  async listProjects(actor: RequestActor): Promise<ProjectDto[]> {
    const res = await this.db.execute(sql`SELECT v2_qry_projects_list(${actor.userId}) AS result`);
    const firstRow = (res as unknown as Array<{ result: unknown }>)[0];
    const rows: Array<Record<string, unknown>> = Array.isArray(firstRow?.result)
      ? (firstRow.result as Array<Record<string, unknown>>)
      : [];
    return rows.map((r: Record<string, unknown>): ProjectDto => ({
      id: String(r.id ?? ''),
      evaluationBasis: r.evaluationBasis === 'performance' ? r.evaluationBasis : undefined,
      code: String(r.code ?? ''),
      name: String(r.name ?? ''),
      description: r.description ? String(r.description) : null,
      defaultCurrency: String(r.defaultCurrency ?? 'CNY'),
      status: isProjectStatus(String(r.status ?? '')) ? (String(r.status) as ProjectDto['status']) : 'active',
      ownerUserId: String(r.ownerUserId ?? ''),
      ownerName: String(r.ownerName ?? ''),
      lockVersion: Number(r.lockVersion ?? 1),
      createdAt: toIsoString(r.createdAt as string | Date | null),
      updatedAt: toIsoString(r.updatedAt as string | Date | null),
      canDelete: r.canDelete === true,
      myRole: isProjectMemberRole(String(r.myRole ?? '')) ? (String(r.myRole) as ProjectDto['myRole']) : undefined,
      canWrite: r.canWrite === true,
      canViewPrice: r.canViewPrice === true,
      canManageMembers: r.canManageMembers === true,
      activeListVersionNo: r.activeListVersionNo !== undefined ? Number(r.activeListVersionNo) : undefined,
      itemCount: Number(r.itemCount ?? 0),
      invitationCount: Number(r.invitationCount ?? 0),
    }));
  }

  async getProject(projectId: string, actor: RequestActor): Promise<ProjectDto> {
    const access = await this.accessGuard.assertProjectAccess(projectId, actor);
    const [proj] = await this.db.select().from(projects).where(eq(projects.id, projectId)).limit(1);
    if (!proj) throw new NotFoundException('项目不存在');
    return {
      ...mapProjectRow(proj),
      myRole: access.role,
      canWrite: access.canWrite,
      canViewPrice: access.canViewPrice,
      canManageMembers: access.canManageMembers,
      canDelete: access.role === 'owner' || access.isAdmin,
      description: proj.description,
    };
  }

  async createProject(dto: CreateProjectRequest, actor: RequestActor): Promise<ProjectDto> {
    await this.accessGuard.assertCanCreateProject(actor);
    if (!isPlainRecord(dto)) throw new BadRequestException('项目请求体格式不正确');
    if (dto.evaluationBasis !== undefined && dto.evaluationBasis !== 'performance')
      throw new BadRequestException('暂不支持该评审依据');
    const code: string = unwrapValidation(parseRequiredString(dto.code, '项目编号和项目名称不能为空'));
    const name: string = unwrapValidation(parseRequiredString(dto.name, '项目编号和项目名称不能为空'));
    const description: string | null = unwrapValidation(
      parseOptionalTrimmedString(dto.description, '项目说明'),
    );
    const defaultCurrency: string =
      unwrapValidation(parseOptionalTrimmedString(dto.defaultCurrency, '默认币种')) ?? 'CNY';
    try {
      const payload = {
        evaluationBasis: dto.evaluationBasis ?? 'performance',
        code,
        name,
        description,
        defaultCurrency,
        ownerUserId: actor.userId,
        ownerName: actor.userName,
      };
      const res = await this.db.execute(
        sql`SELECT v2_cmd_create_project(${JSON.stringify(payload)}::jsonb) AS result`,
      );
      const firstRow = (res as unknown as Array<{ result: Record<string, unknown> }>)[0];
      const out = firstRow?.result;
      if (!out || !out.id) {
        throw new BadRequestException('项目创建命令未返回有效回执');
      }
      return {
        evaluationBasis: out.evaluationBasis === 'performance' ? out.evaluationBasis : undefined,
        id: String(out.id),
        code: String(out.code ?? ''),
        name: String(out.name ?? ''),
        description: out.description ? String(out.description) : null,
        defaultCurrency: String(out.defaultCurrency ?? 'CNY'),
        status: isProjectStatus(String(out.status ?? '')) ? (String(out.status) as ProjectDto['status']) : 'active',
        ownerUserId: String(out.ownerUserId ?? actor.userId),
        ownerName: String(out.ownerName ?? actor.userName),
        lockVersion: Number(out.lockVersion ?? 1),
        createdAt: toIsoString(out.createdAt as string | Date | null),
        updatedAt: toIsoString(out.updatedAt as string | Date | null),
        itemCount: 0,
        invitationCount: 0,
      };
    } catch (err: unknown) {
      mapPgCommandError(err);
    }
  }

  async updateProject(
    projectId: string,
    dto: UpdateProjectRequest,
    actor: RequestActor,
  ): Promise<ProjectDto> {
    const access = await this.accessGuard.assertProjectAccess(projectId, actor, { requireWrite: true });
    if (!isPlainRecord(dto)) throw new BadRequestException('项目更新请求体格式不正确');
    const expectedLockVersion = unwrapValidation(
      parsePositiveSafeInt(dto.expectedLockVersion, 'expectedLockVersion'),
    );
    const nextName = unwrapValidation(parseOptionalTrimmedString(dto.name, '项目名称'));
    const nextDescription =
      dto.description !== undefined
        ? unwrapValidation(parseOptionalTrimmedString(dto.description, '项目说明'))
        : undefined;
    const nextCurrency = unwrapValidation(parseOptionalTrimmedString(dto.defaultCurrency, '默认币种'));
    const nextStatus =
      dto.status !== undefined
        ? typeof dto.status === 'string' && isProjectStatus(dto.status)
          ? dto.status
          : null
        : undefined;
    if (nextStatus === null) {
      throw new BadRequestException('无效的项目状态');
    }
    const rows = await this.db.select().from(projects).where(eq(projects.id, projectId));
    if (rows.length === 0) throw new NotFoundException('项目不存在');
    const cur = rows[0];
    if (expectedLockVersion !== undefined && cur.lockVersion !== expectedLockVersion) {
      throw new ConflictException('项目信息已被他人修改，请刷新后重试');
    }

    if(dto.fieldAliases!==undefined&&(!Array.isArray(dto.fieldAliases)||dto.fieldAliases.some(a=>!a||!['工况','参数','供货'].includes(a.section)||![a.left,a.right,a.kind].every(k=>typeof k==='string'&&k.trim())||a.left===a.right)))throw new BadRequestException('请核对同义字段');
    try {
      const updated = await this.db
        .update(projects)
        .set({
          name: nextName || cur.name,
          description: nextDescription !== undefined ? nextDescription : cur.description,
          defaultCurrency: nextCurrency || cur.defaultCurrency,
          fieldAliases:dto.fieldAliases??cur.fieldAliases,
          status: nextStatus ?? cur.status,
          lockVersion: cur.lockVersion + 1,
        })
        .where(and(eq(projects.id, projectId), eq(projects.lockVersion, cur.lockVersion)))
        .returning();

      if (updated.length === 0) {
        throw new ConflictException('项目信息已被他人修改，请刷新后重试');
      }
      return { ...mapProjectRow(updated[0]), description: access.canViewPrice ? updated[0].description : null };
    } catch (err: unknown) {
      mapPgCommandError(err);
    }
  }

  async deleteProject(projectId: string, actor: RequestActor): Promise<{ deleted: true }> {
    await this.accessGuard.assertProjectAccess(projectId, actor, { requireOwner: true });
    try {
      const deleted = await this.db.execute(sql`
        SELECT v2_cmd_delete_project(${projectId}::uuid) AS result`);
      if (!deleted.length) throw new NotFoundException('项目不存在或权限已变更');
      return { deleted: true };
    } catch (err: unknown) {
      mapPgCommandError(err);
    }
  }

  async listSuppliers(actor: RequestActor): Promise<SupplierDto[]> {
    const canMaintain = await this.accessGuard.assertSupplierAccess(actor);
    const rows = await this.db.select().from(suppliers).orderBy(desc(suppliers.createdAt));
    return rows.map((r: typeof suppliers.$inferSelect) => ({ ...mapSupplierRow(r), canMaintain, notes: canMaintain ? r.notes : null }));
  }

  async createSupplier(dto: CreateSupplierRequest, actor: RequestActor): Promise<SupplierDto> {
    await this.accessGuard.assertSupplierAccess(actor, true);
    if (!isPlainRecord(dto)) throw new BadRequestException('供应商请求体格式不正确');
    const code: string = unwrapValidation(parseRequiredString(dto.code, '供应商编号与名称不能为空'));
    const name: string = unwrapValidation(parseRequiredString(dto.name, '供应商编号与名称不能为空'));
    const shortName: string | null = unwrapValidation(
      parseOptionalTrimmedString(dto.shortName, '供应商简称'),
    );
    const notes: string | null = unwrapValidation(parseOptionalTrimmedString(dto.notes, '供应商备注'));
    const contacts = unwrapValidation(validateSupplierContactsInput(dto.contacts)) ?? [];
    const capabilities = unwrapValidation(parseStringArrayInput(dto.capabilities, '供货能力')) ?? [];
    try {
      const inserted = await this.db
        .insert(suppliers)
        .values({
          code,
          name,
          shortName,
          contactsJson: contacts,
          capabilitiesJson: capabilities,
          notes,
        })
        .returning();
      return mapSupplierRow(inserted[0]);
    } catch (err: unknown) {
      mapPgCommandError(err);
    }
  }

  async updateSupplier(supplierId: string, dto: UpdateSupplierRequest, actor: RequestActor): Promise<SupplierDto> {
    await this.accessGuard.assertSupplierAccess(actor, true);
    if (!isPlainRecord(dto)) throw new BadRequestException('供应商更新请求体格式不正确');
    const expectedLockVersion = unwrapValidation(
      parsePositiveSafeInt(dto.expectedLockVersion, 'expectedLockVersion'),
    );
    const nextCode = unwrapValidation(parseOptionalTrimmedString(dto.code, '供应商编号'));
    const nextName = unwrapValidation(parseOptionalTrimmedString(dto.name, '供应商名称'));
    const nextShortName =
      dto.shortName !== undefined
        ? unwrapValidation(parseOptionalTrimmedString(dto.shortName, '供应商简称'))
        : undefined;
    const nextNotes =
      dto.notes !== undefined
        ? unwrapValidation(parseOptionalTrimmedString(dto.notes, '供应商备注'))
        : undefined;
    const nextContacts = unwrapValidation(validateSupplierContactsInput(dto.contacts));
    const nextCapabilities = unwrapValidation(parseStringArrayInput(dto.capabilities, '供货能力'));
    const nextStatus =
      dto.status !== undefined
        ? typeof dto.status === 'string' && isSupplierStatus(dto.status)
          ? dto.status
          : null
        : undefined;
    if (nextStatus === null) {
      throw new BadRequestException('无效的供应商状态');
    }
    const rows = await this.db.select().from(suppliers).where(eq(suppliers.id, supplierId));
    if (rows.length === 0) throw new NotFoundException('供应商不存在');
    const cur = rows[0];
    if (expectedLockVersion !== undefined && cur.lockVersion !== expectedLockVersion) {
      throw new ConflictException('供应商资料已被他人修改，请刷新后重试');
    }
    try {
      const updated = await this.db
        .update(suppliers)
        .set({
          code: nextCode || cur.code,
          name: nextName || cur.name,
          shortName: nextShortName !== undefined ? nextShortName : cur.shortName,
          contactsJson: nextContacts !== undefined ? nextContacts : cur.contactsJson,
          capabilitiesJson: nextCapabilities !== undefined ? nextCapabilities : cur.capabilitiesJson,
          notes: nextNotes !== undefined ? nextNotes : cur.notes,
          status: nextStatus ?? cur.status,
          lockVersion: cur.lockVersion + 1,
        })
        .where(and(eq(suppliers.id, supplierId), eq(suppliers.lockVersion, cur.lockVersion)))
        .returning();
      if (updated.length === 0) {
        throw new ConflictException('供应商资料已被他人修改，请刷新后重试');
      }
      return mapSupplierRow(updated[0]);
    } catch (err: unknown) {
      mapPgCommandError(err);
    }
  }

  /** 原子删除或归档供应商（行锁内校验 project_suppliers/rfq_invitations/documents 引用，消除检查与删改时间差） */
  async deleteOrArchiveSupplier(
    supplierId: string, actor: RequestActor,
  ): Promise<{ mode: 'deleted' | 'archived'; supplierId: string }> {
    await this.accessGuard.assertSupplierAccess(actor, true);
    try {
      const res = await this.db.execute(
        sql`SELECT v2_cmd_delete_or_archive_supplier(${JSON.stringify({ supplierId })}::jsonb) AS result`,
      );
      const firstRow = (res as unknown as Array<{ result: Record<string, unknown> }>)[0];
      const out = firstRow?.result;
      const mode: 'deleted' | 'archived' = out?.mode === 'archived' ? 'archived' : 'deleted';
      return { mode, supplierId };
    } catch (err: unknown) {
      mapPgCommandError(err);
    }
  }
}
