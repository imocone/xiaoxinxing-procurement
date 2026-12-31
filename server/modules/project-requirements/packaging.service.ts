import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  InternalServerErrorException,
  NotFoundException,
} from '@nestjs/common';
import { DRIZZLE_DATABASE, type PostgresJsDatabase } from '@lark-apaas/fullstack-nestjs-core';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { packagePlans, packages, projectItems, rfqRounds, scopeItems } from '@server/database/schema';
import type { RequestActor } from '@server/common/utils/actor.util';
import { mapPgCommandError } from '@server/common/utils/actor.util';
import { unwrapValidation } from '@server/common/utils/dto.util';
import {
  isPlainRecord,
  parseOptionalTrimmedString,
  parseRequiredString,
  parseRequiredUuid,
  parseStrictBoolean,
  parseUuidArray,
} from '@server/domain';
import {
  isPackagePlanStatus,
  type CreatePackagePlanRequest,
  type CreatePackageRequest,
  type PackageDto,
  type PackagePlanDto,
  type UpdatePackageItemsRequest,
} from '@shared/api.interface';
import {
  AccessGuardService,
  type RawResolvedAccess,
} from '@server/modules/documents-auth/access-guard.service';

@Injectable()
export class PackagingService {
  constructor(
    @Inject(DRIZZLE_DATABASE) private readonly db: PostgresJsDatabase,
    private readonly accessGuard: AccessGuardService,
  ) {}

  async listPlans(projectId: string, actor: RequestActor): Promise<PackagePlanDto[]> {
    const res = await this.db.execute(
      sql`SELECT v2_qry_package_plans(${projectId}::uuid, ${actor.userId}) AS result`,
    );
    const firstRow = (res as unknown as Array<{ result: Record<string, unknown> }>)[0];
    const bundle = firstRow?.result;
    if (!bundle || bundle.notFound) {
      throw new NotFoundException('项目不存在');
    }
    const access = this.accessGuard.assertResolvedAccess(bundle.access as RawResolvedAccess);

    const plans = Array.isArray(bundle.plans)
      ? (bundle.plans as Array<Record<string, unknown>>)
      : [];
    const pkgRows = Array.isArray(bundle.packages)
      ? (bundle.packages as Array<Record<string, unknown>>)
      : [];
    const pkgItemRows = Array.isArray(bundle.packageItems)
      ? (bundle.packageItems as Array<Record<string, unknown>>)
      : [];

    const itemIdsByPkg: Map<string, string[]> = new Map<string, string[]>();
    for (const pi of pkgItemRows) {
      const pkgId: string = String(pi.packageId ?? '');
      const itemId: string = String(pi.projectItemId ?? '');
      if (!pkgId || !itemId) continue;
      const list: string[] = itemIdsByPkg.get(pkgId) ?? [];
      list.push(itemId);
      itemIdsByPkg.set(pkgId, list);
    }

    const pkgsByPlan: Map<string, PackageDto[]> = new Map<string, PackageDto[]>();
    for (const p of pkgRows) {
      const id: string = String(p.id ?? '');
      const planId: string = String(p.planId ?? '');
      const list: PackageDto[] = pkgsByPlan.get(planId) ?? [];
      list.push({
        id,
        projectId: String(p.projectId ?? projectId),
        planId,
        code: String(p.code ?? ''),
        name: String(p.name ?? ''),
        ownerUserId: p.ownerUserId ? String(p.ownerUserId) : null,
        ownerName: p.ownerName ? String(p.ownerName) : null,
        targetDueDate: p.targetDueDate ? String(p.targetDueDate) : null,
        notes: access.canViewPrice && p.notes ? String(p.notes) : null,
        sortOrder: Number(p.sortOrder ?? 0),
        itemIds: itemIdsByPkg.get(id) ?? [],
      });
      pkgsByPlan.set(planId, list);
    }

    return plans.map((pl: Record<string, unknown>): PackagePlanDto => {
      const id: string = String(pl.id ?? '');
      const statusStr: string = String(pl.status ?? 'active');
      return {
        id,
        projectId: String(pl.projectId ?? projectId),
        name: String(pl.name ?? ''),
        description: access.canViewPrice && pl.description ? String(pl.description) : null,
        isDefault: Boolean(pl.isDefault),
        status: isPackagePlanStatus(statusStr) ? statusStr : 'active',
        packages: pkgsByPlan.get(id) ?? [],
      };
    });
  }

  async createPlan(
    projectId: string,
    dto: CreatePackagePlanRequest,
    actor: RequestActor,
  ): Promise<PackagePlanDto> {
    await this.accessGuard.assertProjectAccess(projectId, actor, { requireWrite: true });
    if (!isPlainRecord(dto)) throw new BadRequestException('分包方案请求体格式不正确');
    const name: string = unwrapValidation(parseRequiredString(dto.name, '分包方案名称不能为空'));
    const description: string | null = unwrapValidation(
      parseOptionalTrimmedString(dto.description, '方案说明'),
    );
    const isDefault: boolean = unwrapValidation(parseStrictBoolean(dto.isDefault, false, 'isDefault'));
    try {
      const inserted = await this.db
        .insert(packagePlans)
        .values({
          projectId,
          name,
          description,
          isDefault,
        })
        .returning();
      const pl = inserted[0];
      return {
        id: pl.id,
        projectId: pl.projectId,
        name: pl.name,
        description: pl.description,
        isDefault: pl.isDefault,
        status: 'active',
        packages: [],
      };
    } catch (err: unknown) {
      mapPgCommandError(err);
    }
  }

  async createPackage(
    projectId: string,
    dto: CreatePackageRequest,
    actor: RequestActor,
  ): Promise<PackageDto> {
    await this.accessGuard.assertProjectAccess(projectId, actor, { requireWrite: true });
    if (!isPlainRecord(dto)) throw new BadRequestException('采购包请求体格式不正确');
    const planId: string = unwrapValidation(parseRequiredUuid(dto.planId, 'planId'));
    const code: string = unwrapValidation(parseRequiredString(dto.code, '采购包编号与名称不能为空'));
    const name: string = unwrapValidation(parseRequiredString(dto.name, '采购包编号与名称不能为空'));
    const ownerName: string =
      unwrapValidation(parseOptionalTrimmedString(dto.ownerName, '负责人')) ?? actor.userName;
    const targetDueDate: string | null = unwrapValidation(
      parseOptionalTrimmedString(dto.targetDueDate, '计划截止日'),
    );
    const notes: string | null = unwrapValidation(parseOptionalTrimmedString(dto.notes, '备注'));
    const itemIds: string[] = unwrapValidation(parseUuidArray(dto.itemIds, 'itemIds'));
    await this.assertNoGroupItemsInPackage(projectId, itemIds);
    const payload = {
      projectId,
      planId,
      code,
      name,
      ownerUserId: actor.userId,
      ownerName,
      targetDueDate,
      notes,
      itemIds,
    };

    try {
      const res = await this.db.execute(
        sql`SELECT v2_cmd_create_package(${JSON.stringify(payload)}::jsonb) AS result`,
      );
      const firstRow = (res as unknown as Array<{ result: Record<string, unknown> }>)[0];
      const out = firstRow?.result;
      if (!out || !out.id) {
        throw new InternalServerErrorException('数据库建包命令未返回有效回执');
      }
      return {
        id: String(out.id),
        projectId: String(out.projectId),
        planId: String(out.planId),
        code: String(out.code),
        name: String(out.name),
        ownerUserId: out.ownerUserId ? String(out.ownerUserId) : null,
        ownerName: out.ownerName ? String(out.ownerName) : null,
        targetDueDate: out.targetDueDate ? String(out.targetDueDate) : null,
        notes: out.notes ? String(out.notes) : null,
        sortOrder: Number(out.sortOrder ?? 0),
        itemIds: Array.isArray(out.itemIds) ? out.itemIds.map((x: unknown) => String(x)) : [],
      };
    } catch (err: unknown) {
      mapPgCommandError(err);
    }
  }

  /** 调整包内条目（PL/pgSQL 原子校验+替换，先查冲突再删再插，失败完整回滚且绝不追改历史范围） */
  async updatePackageItems(
    projectId: string,
    packageId: string,
    dto: UpdatePackageItemsRequest,
    actor: RequestActor,
  ): Promise<PackageDto> {
    await this.accessGuard.assertProjectAccess(projectId, actor, { requireWrite: true });
    if (!isPlainRecord(dto)) throw new BadRequestException('更新采购包条目请求体格式不正确');
    const uniqueIds: string[] = unwrapValidation(
      parseUuidArray(dto.itemIds, 'itemIds', { allowUndefined: false }),
    );
    await this.assertNoGroupItemsInPackage(projectId, uniqueIds);
    const payload = {
      projectId,
      packageId,
      itemIds: uniqueIds,
    };

    try {
      const res = await this.db.execute(
        sql`SELECT v2_cmd_update_package_items(${JSON.stringify(payload)}::jsonb) AS result`,
      );
      const firstRow = (res as unknown as Array<{ result: Record<string, unknown> }>)[0];
      const out = firstRow?.result;
      if (!out || !out.id) {
        throw new InternalServerErrorException('数据库更新采购包条目命令未返回有效回执');
      }
      return {
        id: String(out.id),
        projectId: String(out.projectId),
        planId: String(out.planId),
        code: String(out.code),
        name: String(out.name),
        ownerUserId: out.ownerUserId ? String(out.ownerUserId) : null,
        ownerName: out.ownerName ? String(out.ownerName) : null,
        targetDueDate: out.targetDueDate ? String(out.targetDueDate) : null,
        notes: out.notes ? String(out.notes) : null,
        sortOrder: Number(out.sortOrder ?? 0),
        itemIds: Array.isArray(out.itemIds) ? out.itemIds.map((x: unknown) => String(x)) : [],
      };
    } catch (err: unknown) {
      mapPgCommandError(err);
    }
  }

  private async assertNoGroupItemsInPackage(projectId: string, itemIds: string[]): Promise<void> {
    if (!itemIds.length) return;
    const grpRows = await this.db
      .select({ itemCode: projectItems.itemCode })
      .from(projectItems)
      .where(
        and(
          eq(projectItems.projectId, projectId),
          inArray(projectItems.id, itemIds),
          eq(projectItems.itemKind, 'group'),
        ),
      )
      .limit(1);
    if (grpRows.length > 0) {
      throw new BadRequestException(
        `「${grpRows[0].itemCode}」为机组归组标题行，无需加入分包；请选择其下方的实际设备与配套条目`,
      );
    }
  }

  async deletePackage(
    projectId: string,
    packageId: string,
    actor: RequestActor,
  ): Promise<{ deleted: true }> {
    await this.accessGuard.assertProjectAccess(projectId, actor, { requireWrite: true });
    const [usedByRound] = await this.db
      .select({ id: rfqRounds.id, title: rfqRounds.title })
      .from(rfqRounds)
      .where(and(eq(rfqRounds.projectId, projectId), eq(rfqRounds.sourcePackageId, packageId)))
      .limit(1);
    if (usedByRound) {
      throw new ConflictException(
        `该采购包已被询价轮次「${usedByRound.title}」引用，无法删除；如需调整请新建分包方案`,
      );
    }
    const [usedByScope] = await this.db
      .select({ id: scopeItems.id })
      .from(scopeItems)
      .where(and(eq(scopeItems.projectId, projectId), eq(scopeItems.sourcePackageId, packageId)))
      .limit(1);
    if (usedByScope) {
      throw new ConflictException(
        '该采购包已被历史发询范围记录引用，无法删除；如需调整请新建分包方案',
      );
    }
    try {
      const deleted = await this.db
        .delete(packages)
        .where(and(eq(packages.id, packageId), eq(packages.projectId, projectId)))
        .returning({ id: packages.id });
      if (deleted.length === 0) {
        throw new NotFoundException('找不到要删除的采购包，可能已被删除');
      }
      return { deleted: true };
    } catch (err: unknown) {
      if (err instanceof NotFoundException) throw err;
      return mapPgCommandError(err);
    }
  }
}
