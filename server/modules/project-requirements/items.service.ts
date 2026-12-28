import { itemProgressSql } from './item-progress';
import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { DRIZZLE_DATABASE, type PostgresJsDatabase } from '@lark-apaas/fullstack-nestjs-core';
import { and, desc, eq, sql } from 'drizzle-orm';
import {
  documentLinks,
  itemRequirementRevisions,
  projectItems,
  projectListVersions,
  projects,
} from '@server/database/schema';
import type { RequestActor } from '@server/common/utils/actor.util';
import {
  compareNaturalItemCode,
  mapPgCommandError,
  toIsoString,
  toPgUuidArray,
} from '@server/common/utils/actor.util';
import { unwrapValidation } from '@server/common/utils/dto.util';
import {
  computePayloadHash,
  hydrateItemRevision,
  isPlainRecord,
  parseOptionalTrimmedString,
  parseOptionalUuid,
  parsePositiveSafeInt,
  parseQuantityInput,
  parseRequiredString,
  parseStandardExcelBuffer,
  parseStringArrayInput,
  validateDocumentLinksInput,
  type RawItemRevisionSource,
} from '@server/domain';
import {
  isItemKind,
  isItemRole,
  isItemStatus,
  type CommitImportItemsRequest,
  type CommitImportItemsResponse,
  type ImportItemsPreviewResponse,
  type ImportVersionDiffImpactedSupplier,
  type ImportVersionDiffSummaryDto,
  type ItemRequirementRevisionDto,
  type ItemSpecParam,
  type ProjectItemDto,
  type ProjectListVersionDto,
  type ProjectListVersionSummary,
  type SaveItemRevisionRequest,
  type SheetChange,
  type UpdateItemMetadataRequest,
} from '@shared/api.interface';
import { withClass } from '@shared/requirements-grid';
import {
  AccessGuardService,
  type ProjectAccessResult,
  type RawResolvedAccess,
} from '@server/modules/documents-auth/access-guard.service';

import { parseTrimmedStringArray } from '@server/domain/document-purposes';

const normalizeTextVal = (v: string | null | undefined): string =>
  (v ?? '').replace(/\r\n?/g, '\n').trim();

const normalizeQtyKey = (numStr: string | null | undefined, rawStr: string | null | undefined): string => {
  const n = (numStr ?? '').trim();
  if (n && !Number.isNaN(Number(n))) return String(Number(n));
  return normalizeTextVal(rawStr);
};

const normalizeSpecsCanonical = (specs: ReadonlyArray<ItemSpecParam> | null | undefined): string => {
  if (!Array.isArray(specs) || specs.length === 0) return '[]';
  const cleaned = specs
    .map((s) => ({
      section: s.section ?? '',
      format: s.format ?? 'field',
      name: normalizeTextVal(s.name),
      value: normalizeTextVal(s.value),
      unit: normalizeTextVal(s.unit),
      note: normalizeTextVal(s.note),
    }))
    .filter((s) => s.name || s.value);
  return JSON.stringify(cleaned);
};

const diffItemDemandContent = (
  oldRev: {
    name: string;
    modelSpec: string | null;
    quantityRaw: string | null;
    quantityNum: string | null;
    unit: string | null;
    specs: ItemSpecParam[];
    operatingConditions: string | null;
  } | null,
  next: {
    name: string;
    modelSpec?: string | null;
    quantityRaw?: string | null;
    quantityNum?: string | null;
    unit?: string | null;
    specs?: ItemSpecParam[];
    operatingConditions?: string | null;
  },
): { changed: boolean; summary: string | null } => {
  if (!oldRev) return { changed: true, summary: '新增设备' };
  const parts: string[] = [];
  if (normalizeTextVal(oldRev.name) !== normalizeTextVal(next.name)) {
    parts.push(`名称「${normalizeTextVal(oldRev.name).replace(/\n/g, ' ')}」→「${normalizeTextVal(next.name).replace(/\n/g, ' ')}」`);
  }
  const oldModel = normalizeTextVal(oldRev.modelSpec);
  const newModel = normalizeTextVal(next.modelSpec);
  if (oldModel !== newModel) {
    parts.push(`规格型号「${oldModel.replace(/\n/g, ' ') || '空'}」→「${newModel.replace(/\n/g, ' ') || '空'}」`);
  }
  const oldQty = normalizeQtyKey(oldRev.quantityNum, oldRev.quantityRaw);
  const newQty = normalizeQtyKey(next.quantityNum, next.quantityRaw);
  const oldUnit = normalizeTextVal(oldRev.unit);
  const newUnit = normalizeTextVal(next.unit);
  if (oldQty !== newQty || oldUnit !== newUnit) {
    parts.push(`数量「${oldQty || '空'}${oldUnit}」→「${newQty || '空'}${newUnit}」`);
  }
  if (normalizeTextVal(oldRev.operatingConditions) !== normalizeTextVal(next.operatingConditions)) {
    parts.push('工况条件更新');
  }
  if (normalizeSpecsCanonical(oldRev.specs) !== normalizeSpecsCanonical(next.specs)) {
    parts.push('技术参数/供货范围更新');
  }
  return {
    changed: parts.length > 0,
    summary: parts.length > 0 ? parts.join('；') : null,
  };
};

@Injectable()
export class ItemsService {
  constructor(
    @Inject(DRIZZLE_DATABASE) private readonly db: PostgresJsDatabase,
    private readonly accessGuard: AccessGuardService,
  ) {}

  hydrateItemsFromBundle(bundle: Record<string, unknown>): ProjectItemDto[] {
    const rawItems = Array.isArray(bundle.items)
      ? (bundle.items as Array<Record<string, unknown>>)
      : [];
    const rawRevs = Array.isArray(bundle.revisions)
      ? (bundle.revisions as Array<Record<string, unknown>>)
      : [];
    const rawDocLinks = Array.isArray(bundle.docLinks)
      ? (bundle.docLinks as Array<Record<string, unknown>>)
      : [];

    const docIdsByRev: Map<string, string[]> = new Map<string, string[]>();
    for (const lk of rawDocLinks) {
      const revId: string = String(lk.revisionId ?? '');
      const docId: string = String(lk.documentId ?? '');
      if (!revId || !docId) continue;
      const list: string[] = docIdsByRev.get(revId) ?? [];
      list.push(docId);
      docIdsByRev.set(revId, list);
    }

    const revMap: Map<string, ItemRequirementRevisionDto> = new Map<
      string,
      ItemRequirementRevisionDto
    >();
    for (const r of rawRevs) {
      const id: string = String(r.id ?? '');
      if (!id) continue;
      revMap.set(
        id,
        hydrateItemRevision(r as unknown as RawItemRevisionSource, docIdsByRev.get(id) ?? []),
      );
    }

    return rawItems
      .map((i: Record<string, unknown>): ProjectItemDto => {
        const curRevId: string | null =
          i.currentRevisionId !== null && i.currentRevisionId !== undefined
            ? String(i.currentRevisionId)
            : null;
        const kindStr: string = String(i.itemKind ?? 'demand');
        const statusStr: string = String(i.status ?? 'active');
        const parentIdVal: string | null =
          i.parentId !== null && i.parentId !== undefined ? String(i.parentId) : null;
        const roleStr: string = String(i.itemRole ?? (parentIdVal ? 'accessory' : 'main'));
        return {
          id: String(i.id ?? ''),
          projectId: String(i.projectId ?? ''),
          parentId: parentIdVal,
          itemCode: String(i.itemCode ?? ''),
          itemKind: isItemKind(kindStr) ? kindStr : 'demand',
          itemRole: isItemRole(roleStr) ? roleStr : parentIdVal ? 'accessory' : 'main',
          assemblyGroup:
            i.assemblyGroup !== null && i.assemblyGroup !== undefined
              ? String(i.assemblyGroup)
              : null,
          categoryPath:
            i.categoryPath !== null && i.categoryPath !== undefined ? String(i.categoryPath) : null,
          tags: parseTrimmedStringArray(i.tagsJson),
          sortOrder: Number(i.sortOrder ?? 0),
          status: isItemStatus(statusStr) ? statusStr : 'active',
          currentRevisionId: curRevId,
          lockVersion: Number(i.lockVersion ?? 1),
          currentRevision: curRevId ? revMap.get(curRevId) ?? null : null,
          createdAt: toIsoString(i.createdAt as string | Date | null),
          updatedAt: toIsoString(i.updatedAt as string | Date | null),
        };
      })
      .sort((a: ProjectItemDto, b: ProjectItemDto) => {
        const orderA: number = a.sortOrder > 0 ? a.sortOrder : Number.MAX_SAFE_INTEGER;
        const orderB: number = b.sortOrder > 0 ? b.sortOrder : Number.MAX_SAFE_INTEGER;
        if (orderA !== orderB) return orderA - orderB;
        return compareNaturalItemCode(a.itemCode, b.itemCode);
      });
  }

  async listProjectItems(projectId: string, actor: RequestActor): Promise<ProjectItemDto[]> {
    const res = await this.db.execute(
      sql`SELECT * FROM (WITH base AS MATERIALIZED (SELECT v2_qry_project_items(${projectId}::uuid, ${actor.userId}) AS result)
        SELECT result, CASE WHEN result#>>'{access,canViewPrice}'='true'
          THEN (${itemProgressSql(projectId)}) END AS progress FROM base) AS project_data`,
    );
    const firstRow = (res as unknown as Array<{
      result: Record<string, unknown>;
      progress: Record<string, ProjectItemDto['progress']> | null;
    }>)[0];
    const bundle = firstRow?.result;
    if (!bundle || bundle.notFound) {
      throw new NotFoundException('项目不存在');
    }
    const access = this.accessGuard.assertResolvedAccess(bundle.access as RawResolvedAccess);
    if (!access.canViewPrice) return this.hydrateItemsFromBundle({ ...bundle, docLinks: [] });
    return this.hydrateItemsFromBundle(bundle).map((item) => ({
      ...item,
      progress: firstRow.progress?.[item.id] ?? { sent: 0, quoted: 0, pending: false, locked: false, history: false },
    }));
  }

  async listItemRevisions(
    projectId: string,
    itemId: string,
    actor: RequestActor,
  ): Promise<ItemRequirementRevisionDto[]> {
    const access = await this.accessGuard.assertProjectAccess(projectId, actor);
    const revs = await this.db
      .select()
      .from(itemRequirementRevisions)
      .where(
        and(
          eq(itemRequirementRevisions.projectId, projectId),
          eq(itemRequirementRevisions.projectItemId, itemId),
        ),
      )
      .orderBy(desc(itemRequirementRevisions.revisionNo));

    const revIds: string[] = revs.map((r: typeof itemRequirementRevisions.$inferSelect) => r.id);
    const docLinkRows =
      access.canViewPrice && revIds.length > 0
        ? await this.db
            .select()
            .from(documentLinks)
            .where(sql`${documentLinks.itemRequirementRevisionId} = ANY(${toPgUuidArray(revIds)}::uuid[])`)
        : [];

    const docIdsByRev: Map<string, string[]> = new Map<string, string[]>();
    for (const lk of docLinkRows) {
      if (!lk.itemRequirementRevisionId) continue;
      const list: string[] = docIdsByRev.get(lk.itemRequirementRevisionId) ?? [];
      list.push(lk.documentId);
      docIdsByRev.set(lk.itemRequirementRevisionId, list);
    }

    return revs.map(
      (r: typeof itemRequirementRevisions.$inferSelect): ItemRequirementRevisionDto =>
        hydrateItemRevision(r, docIdsByRev.get(r.id) ?? []),
    );
  }

  /** 原子创建条目或提交新需求修订（严格消除双重真实来源，支持幂等与父子无环校验） */
  async saveItemRevision(
    projectId: string,
    dto: SaveItemRevisionRequest,
    actor: RequestActor,
    verifiedAccess?: ProjectAccessResult,
  ): Promise<{ itemId: string; revisionId: string; revisionNo: number; replayed: boolean }> {
    if (!verifiedAccess) {
      await this.accessGuard.assertProjectAccess(projectId, actor, { requireWrite: true });
    }
    if (!isPlainRecord(dto)) throw new BadRequestException('设备修订请求体格式不正确');

    const itemId: string | null = unwrapValidation(parseOptionalUuid(dto.itemId, 'itemId'));
    const isUpdate = itemId !== null;
    const itemCode: string | null =
      !isUpdate || dto.itemCode !== undefined
        ? unwrapValidation(parseRequiredString(dto.itemCode, '采购编号和条目名称不能为空'))
        : null;
    const name: string | null =
      !isUpdate || dto.name !== undefined
        ? unwrapValidation(parseRequiredString(dto.name, '采购编号和条目名称不能为空'))
        : null;
    const parentId: string | null = unwrapValidation(parseOptionalUuid(dto.parentId, 'parentId'));
    const expectedLockVersion = unwrapValidation(
      parsePositiveSafeInt(dto.expectedLockVersion, 'expectedLockVersion'),
    );
    if (isUpdate && expectedLockVersion === null) {
      throw new BadRequestException('更新已有设备修订必须提供 expectedLockVersion');
    }
    const modelSpec: string | null = unwrapValidation(
      parseOptionalTrimmedString(dto.modelSpec, '规格型号'),
    );
    const rawQtyStr: string | null = unwrapValidation(
      parseOptionalTrimmedString(dto.quantityRaw, '数量'),
    );
    const qtyNumInput: string | null | undefined =
      dto.quantityNum !== undefined
        ? unwrapValidation(parseOptionalTrimmedString(dto.quantityNum, '数量数值'))
        : undefined;
    const unitInput: string | null | undefined =
      dto.unit !== undefined
        ? unwrapValidation(parseOptionalTrimmedString(dto.unit, '单位'))
        : undefined;
    const categoryPath: string | null = unwrapValidation(
      parseOptionalTrimmedString(dto.categoryPath, '归属流程'),
    );
    const assemblyGroup: string | null = unwrapValidation(
      parseOptionalTrimmedString(dto.assemblyGroup, '所属机组'),
    );
    if (assemblyGroup && assemblyGroup.length > 120) {
      throw new BadRequestException('所属机组名称长度不能超过 120 个字符');
    }
    if (dto.itemRole !== undefined && (typeof dto.itemRole !== 'string' || !isItemRole(dto.itemRole))) {
      throw new BadRequestException('无效的设备角色 itemRole');
    }
    const operatingConditions: string | null = unwrapValidation(
      parseOptionalTrimmedString(dto.operatingConditions, '工况说明'),
    );
    const sourceNote: string | null = unwrapValidation(
      parseOptionalTrimmedString(dto.sourceNote, '来源说明'),
    );
    const changeReason: string | null = unwrapValidation(
      parseOptionalTrimmedString(dto.changeReason, '修订说明'),
    );
    const idempotencyKey: string | null = unwrapValidation(
      parseOptionalTrimmedString(dto.idempotencyKey, 'idempotencyKey'),
    );
    const tags = dto.tags !== undefined ? (unwrapValidation(parseStringArrayInput(dto.tags, '标签')) ?? []) : undefined;
    if (dto.specs !== undefined && (!Array.isArray(dto.specs) || dto.specs.some((s) => !isPlainRecord(s)))) {
      throw new BadRequestException('技术参数 specs 必须为对象数组');
    }
    const documentLinks =
      dto.documentLinks !== undefined
        ? unwrapValidation(validateDocumentLinksInput(dto.documentLinks))
        : undefined;
    if (dto.itemKind !== undefined && (typeof dto.itemKind !== 'string' || !isItemKind(dto.itemKind))) {
      throw new BadRequestException('无效的条目类型 itemKind');
    }
    if (dto.status !== undefined && (typeof dto.status !== 'string' || !isItemStatus(dto.status))) {
      throw new BadRequestException('无效的条目状态 status');
    }

    const hasQtyOrUnitPatch =
      dto.quantityRaw !== undefined || dto.quantityNum !== undefined || dto.unit !== undefined;
    const parsedQty = parseQuantityInput(rawQtyStr, unitInput);
    const qtyNumFinal: string | null =
      qtyNumInput !== undefined ? qtyNumInput : parsedQty.quantityNum;
    const unitFinal: string | null = unitInput !== undefined ? unitInput : parsedQty.unit;
    let cleanQtyRaw: string | null = parsedQty.quantityRaw;
    if (
      unitFinal &&
      cleanQtyRaw &&
      qtyNumFinal !== null &&
      cleanQtyRaw.endsWith(unitFinal) &&
      cleanQtyRaw !== qtyNumFinal
    ) {
      cleanQtyRaw = qtyNumFinal;
    }

    // P0-01 无损修订：更新已有设备时仅下传显式提供的字段（undefined 不落入 JSONB），
    // 由 PG v2_cmd_save_item_revision 在 FOR UPDATE 锁内自动继承原 specs/sourceNote/documentLinks/tags/status 等全部资料；
    // 显式传 null 或 [] 才会清空对应字段。
    const payloadBody: Record<string, unknown> = isUpdate
      ? {
          projectId,
          itemId,
          expectedLockVersion,
          ...(dto.parentId !== undefined ? { parentId } : {}),
          ...(itemCode !== null ? { itemCode } : {}),
          ...(dto.itemKind !== undefined ? { itemKind: dto.itemKind } : {}),
          ...(dto.itemRole !== undefined ? { itemRole: dto.itemRole } : {}),
          ...(dto.assemblyGroup !== undefined ? { assemblyGroup } : {}),
          ...(dto.categoryPath !== undefined ? { categoryPath } : {}),
          ...(tags !== undefined ? { tags } : {}),
          ...(typeof dto.sortOrder === 'number' && Number.isFinite(dto.sortOrder)
            ? { sortOrder: dto.sortOrder }
            : {}),
          ...(dto.status !== undefined ? { status: dto.status } : {}),
          ...(name !== null ? { name } : {}),
          ...(dto.modelSpec !== undefined ? { modelSpec } : {}),
          ...(hasQtyOrUnitPatch
            ? {
                ...(dto.quantityRaw !== undefined ? { quantityRaw: cleanQtyRaw } : {}),
                ...(dto.quantityNum !== undefined ||
                (dto.quantityRaw !== undefined && parsedQty.quantityNum !== null)
                  ? { quantityNum: qtyNumFinal }
                  : {}),
                ...(dto.unit !== undefined || (dto.quantityRaw !== undefined && parsedQty.unit !== null)
                  ? { unit: unitFinal }
                  : {}),
              }
            : {}),
          ...(dto.specs !== undefined ? { specs: dto.specs } : {}),
          ...(dto.operatingConditions !== undefined ? { operatingConditions } : {}),
          ...(dto.sourceNote !== undefined ? { sourceNote } : {}),
          ...(dto.changeReason !== undefined ? { changeReason } : {}),
          ...(documentLinks !== undefined ? { documentLinks } : {}),
        }
      : {
          projectId,
          itemId: null,
          parentId,
          itemCode,
          itemKind: dto.itemKind ?? 'demand',
          itemRole: dto.itemRole ?? (parentId ? 'accessory' : 'main'),
          assemblyGroup,
          categoryPath,
          tags: tags ?? [],
          sortOrder:
            typeof dto.sortOrder === 'number' && Number.isFinite(dto.sortOrder) ? dto.sortOrder : 0,
          status: dto.status ?? 'active',
          expectedLockVersion: null,
          name,
          modelSpec,
          quantityRaw: cleanQtyRaw,
          quantityNum: qtyNumFinal,
          unit: unitFinal,
          specs: dto.specs ?? [],
          operatingConditions,
          sourceNote,
          changeReason,
          documentLinks: documentLinks ?? [],
        };
    const payloadHash: string = computePayloadHash(payloadBody);
    const fullPayload = {
      ...payloadBody,
      idempotencyKey,
      payloadHash,
    };

    try {
      const res = await this.db.execute(
        sql`SELECT v2_cmd_save_item_revision(${JSON.stringify(fullPayload)}::jsonb) AS result`,
      );
      const firstRow = (res as unknown as Array<{ result: Record<string, unknown> }>)[0];
      const out = firstRow?.result;
      return {
        itemId: String(out?.itemId ?? ''),
        revisionId: String(out?.revisionId ?? ''),
        revisionNo: Number(out?.revisionNo ?? 1),
        replayed: Boolean(out?.replayed),
      };
    } catch (err: unknown) {
      mapPgCommandError(err);
    }
  }

  /** 仅修改显示编号、分类、排序、父子组织或停用状态等元信息（不产生需求修订，不触发技术失效，带乐观锁与防环校验！） */
  async updateItemMetadata(
    projectId: string,
    itemId: string,
    dto: UpdateItemMetadataRequest,
    actor: RequestActor,
  ): Promise<ProjectItemDto> {
    await this.accessGuard.assertProjectAccess(projectId, actor, { requireWrite: true });
    if (!isPlainRecord(dto)) throw new BadRequestException('条目元信息请求体格式不正确');
    const expectedLockVersion = unwrapValidation(
      parsePositiveSafeInt(dto.expectedLockVersion, 'expectedLockVersion'),
    );
    const nextItemCode = unwrapValidation(parseOptionalTrimmedString(dto.itemCode, '采购编号'));
    const nextParentId =
      dto.parentId !== undefined
        ? unwrapValidation(parseOptionalUuid(dto.parentId, 'parentId'))
        : undefined;
    const nextCategoryPath =
      dto.categoryPath !== undefined
        ? unwrapValidation(parseOptionalTrimmedString(dto.categoryPath, '归属流程'))
        : undefined;
    const nextAssemblyGroup =
      dto.assemblyGroup !== undefined
        ? unwrapValidation(parseOptionalTrimmedString(dto.assemblyGroup, '所属机组'))
        : undefined;
    if (nextAssemblyGroup && nextAssemblyGroup.length > 120) {
      throw new BadRequestException('所属机组名称长度不能超过 120 个字符');
    }
    let nextItemRole: string | undefined;
    if (dto.itemRole !== undefined) {
      if (typeof dto.itemRole !== 'string' || !isItemRole(dto.itemRole)) {
        throw new BadRequestException('无效的设备角色 itemRole');
      }
      nextItemRole = dto.itemRole;
    }
    const nextTags = unwrapValidation(parseStringArrayInput(dto.tags, '标签'));
    let nextItemKind: string | undefined;
    if (dto.itemKind !== undefined) {
      if (typeof dto.itemKind !== 'string' || !isItemKind(dto.itemKind)) {
        throw new BadRequestException('无效的条目类型 itemKind');
      }
      nextItemKind = dto.itemKind;
    }
    let nextStatus: string | undefined;
    if (dto.status !== undefined) {
      if (typeof dto.status !== 'string' || !isItemStatus(dto.status)) {
        throw new BadRequestException('无效的条目状态 status');
      }
      nextStatus = dto.status;
    }
    let nextSortOrder: number | undefined;
    if (dto.sortOrder !== undefined) {
      if (typeof dto.sortOrder !== 'number' || !Number.isSafeInteger(dto.sortOrder)) {
        throw new BadRequestException('无效的排序号 sortOrder');
      }
      nextSortOrder = dto.sortOrder;
    }

    const rows = await this.db
      .select()
      .from(projectItems)
      .where(and(eq(projectItems.id, itemId), eq(projectItems.projectId, projectId)));
    if (rows.length === 0) throw new NotFoundException('项目条目不存在');
    const cur = rows[0];

    if (expectedLockVersion !== undefined && cur.lockVersion !== expectedLockVersion) {
      throw new ConflictException('项目条目已被他人修改，请刷新后重试');
    }

    // 校验 parentId 同项目归属与父子无环
    if (nextParentId !== undefined && nextParentId !== null) {
      if (nextParentId === itemId) {
        throw new BadRequestException('不能将设备设为自身的子项');
      }
      const allProjectItems = await this.db
        .select({ id: projectItems.id, parentId: projectItems.parentId })
        .from(projectItems)
        .where(eq(projectItems.projectId, projectId));
      const parentById: Map<string, string | null> = new Map<string, string | null>(
        allProjectItems.map((row) => [row.id, row.parentId]),
      );
      if (!parentById.has(nextParentId)) {
        throw new BadRequestException('所选父级条目不属于当前项目');
      }
      let cursor: string | null = nextParentId;
      let depth: number = 0;
      while (cursor !== null && depth < 64) {
        if (cursor === itemId) {
          throw new BadRequestException('父子层级形成循环引用，请重新选择所属主项');
        }
        cursor = parentById.get(cursor) ?? null;
        depth += 1;
      }
    }

    try {
      const updated = await this.db
        .update(projectItems)
        .set({
          itemCode: nextItemCode || cur.itemCode,
          parentId: nextParentId !== undefined ? nextParentId : cur.parentId,
          itemKind: nextItemKind ?? cur.itemKind,
          itemRole:
            nextItemRole ??
            (nextParentId !== undefined && nextParentId !== null ? 'accessory' : cur.itemRole),
          assemblyGroup: nextAssemblyGroup !== undefined ? nextAssemblyGroup : cur.assemblyGroup,
          categoryPath: nextCategoryPath !== undefined ? nextCategoryPath : cur.categoryPath,
          tagsJson: nextTags !== undefined ? nextTags : cur.tagsJson,
          sortOrder: nextSortOrder !== undefined ? nextSortOrder : cur.sortOrder,
          status: nextStatus ?? cur.status,
          lockVersion: cur.lockVersion + 1,
        })
        .where(
          and(
            eq(projectItems.id, itemId),
            eq(projectItems.projectId, projectId),
            eq(projectItems.lockVersion, cur.lockVersion),
          ),
        )
        .returning();

      if (updated.length === 0) {
        throw new ConflictException('项目条目已被他人修改，请刷新后重试');
      }

      const row = updated[0];
      let currentRevision: ItemRequirementRevisionDto | null = null;
      if (row.currentRevisionId) {
        const revRows = await this.db
          .select()
          .from(itemRequirementRevisions)
          .where(eq(itemRequirementRevisions.id, row.currentRevisionId));
        if (revRows[0]) {
          const r = revRows[0];
          const links = await this.db
            .select({ documentId: documentLinks.documentId })
            .from(documentLinks)
            .where(eq(documentLinks.itemRequirementRevisionId, r.id));
          currentRevision = hydrateItemRevision(
            r,
            links.map((l) => l.documentId),
          );
        }
      }

      return {
        id: row.id,
        projectId: row.projectId,
        parentId: row.parentId,
        itemCode: row.itemCode,
        itemKind: isItemKind(row.itemKind) ? row.itemKind : 'demand',
        itemRole: isItemRole(row.itemRole) ? row.itemRole : row.parentId ? 'accessory' : 'main',
        assemblyGroup: row.assemblyGroup ?? null,
        categoryPath: row.categoryPath,
        tags: parseTrimmedStringArray(row.tagsJson),
        sortOrder: row.sortOrder,
        status: isItemStatus(row.status) ? row.status : 'active',
        currentRevisionId: row.currentRevisionId,
        lockVersion: row.lockVersion,
        currentRevision,
        createdAt: toIsoString(row.createdAt),
        updatedAt: toIsoString(row.updatedAt),
      };
    } catch (err: unknown) {
      mapPgCommandError(err);
    }
  }

  /** 通用标准化 Excel 模板解析预检（调用纯领域解析器：支持合并表尾隔离、主子层级、任意技术参数列） */
  async saveSheet(projectId:string, dto:{rows:SheetChange[];idempotencyKey:string}, actor:RequestActor) {
    await this.accessGuard.assertProjectAccess(projectId, actor, {requireWrite:true});
    if (!dto.idempotencyKey || !Array.isArray(dto.rows) || !dto.rows.length)
      throw new BadRequestException('没有可保存的改动');
    const codes=new Set<string>();
    const rows=dto.rows.map(row=>{
      const itemCode=row.itemCode?.trim();
      if (!itemCode || !row.name?.trim() || codes.has(itemCode) || (row.itemId && !row.expectedLockVersion))
        throw new BadRequestException('检查采购编号、名称及编辑版本，重复编号 '+itemCode);
      codes.add(itemCode);
      const qty=parseQuantityInput(row.quantityRaw,row.unit);
      return {...row, ...qty, quantityRaw:qty.quantityNum??qty.quantityRaw, itemCode, name:row.name.trim()};
    });
    const p={projectId,rows,idempotencyKey:dto.idempotencyKey,payloadHash:computePayloadHash({projectId,rows})};
    try {
      const data=await this.db.execute(sql`SELECT v2_cmd_requirement_sheet(${JSON.stringify(p)}::jsonb) AS result`);
      return (data as unknown as Array<{result:{saved:string[];affected:string[]}}>)[0].result;
    } catch(err) { return mapPgCommandError(err); }
  }

  async listProjectListVersions(
    projectId: string,
    actor: RequestActor,
  ): Promise<{ activeListVersionNo: number; items: ProjectListVersionDto[] }> {
    await this.accessGuard.assertProjectAccess(projectId, actor);
    const [proj] = await this.db
      .select({ activeListVersionNo: projects.activeListVersionNo })
      .from(projects)
      .where(eq(projects.id, projectId))
      .limit(1);
    const rows = await this.db
      .select()
      .from(projectListVersions)
      .where(eq(projectListVersions.projectId, projectId))
      .orderBy(desc(projectListVersions.versionNo));
    return {
      activeListVersionNo: proj?.activeListVersionNo ?? 1,
      items: rows.map((r): ProjectListVersionDto => {
        const s = (isPlainRecord(r.summaryJson) ? r.summaryJson : {}) as Partial<ProjectListVersionSummary>;
        return {
          id: r.id,
          projectId: r.projectId,
          versionNo: r.versionNo,
          title: r.title,
          sourceFileName: r.sourceFileName ?? null,
          summary: {
            addedCount: Number(s.addedCount ?? 0),
            modifiedCount: Number(s.modifiedCount ?? 0),
            deactivatedCount: Number(s.deactivatedCount ?? 0),
            unchangedCount: Number(s.unchangedCount ?? 0),
            addedCodes: Array.isArray(s.addedCodes) ? s.addedCodes.map(String) : undefined,
            modifiedCodes: Array.isArray(s.modifiedCodes) ? s.modifiedCodes.map(String) : undefined,
            deactivatedCodes: Array.isArray(s.deactivatedCodes) ? s.deactivatedCodes.map(String) : undefined,
            activeMainCount: s.activeMainCount != null ? Number(s.activeMainCount) : undefined,
            activeSubCount: s.activeSubCount != null ? Number(s.activeSubCount) : undefined,
            activeGroupCount: s.activeGroupCount != null ? Number(s.activeGroupCount) : undefined,
          },
          createdBy: r.createdBy ?? null,
          createdByName: r.createdByName ?? null,
          createdAt: toIsoString(r.createdAt),
        };
      }),
    };
  }

  async previewStandardExcel(
    projectId: string,
    fileName: string,
    base64Content: string,
    actor: RequestActor,
  ): Promise<ImportItemsPreviewResponse> {
    await this.accessGuard.assertProjectAccess(projectId, actor, { requireWrite: true });

    const existingItems = await this.listProjectItems(projectId, actor);
    const existingByCode = new Map<string, ProjectItemDto>(
      existingItems.map((x) => [x.itemCode, x]),
    );
    const existingCodes: string[] = existingItems.map((x) => x.itemCode);

    const buffer: Buffer = Buffer.from(base64Content, 'base64');
    let parsed: ImportItemsPreviewResponse;
    try {
      parsed = await parseStandardExcelBuffer(fileName, buffer, existingCodes);
    } catch (err: unknown) {
      throw new BadRequestException(err instanceof Error ? err.message : '解析 Excel 失败');
    }

    if (existingItems.length === 0) {
      parsed.rows = parsed.rows.map((r) => ({ ...r, diffKind: 'added', changeSummary: null }));
      return parsed;
    }

    const [proj] = await this.db
      .select({ activeListVersionNo: projects.activeListVersionNo })
      .from(projects)
      .where(eq(projects.id, projectId))
      .limit(1);
    const curVerNo = proj?.activeListVersionNo ?? 1;

    const incomingCodeSet = new Set<string>();
    const addedCodes: string[] = [];
    const modifiedCodes: string[] = [];
    let unchangedCount = 0;
    const changedItemIdSet = new Set<string>();

    parsed.rows = parsed.rows.map((row) => {
      incomingCodeSet.add(row.itemCode);
      const old = existingByCode.get(row.itemCode);
      if (!old) {
        addedCodes.push(row.itemCode);
        return { ...row, diffKind: 'added', changeSummary: '新增设备' };
      }
      const diff = diffItemDemandContent(
        old.currentRevision
          ? {
              name: old.currentRevision.name,
              modelSpec: old.currentRevision.modelSpec ?? null,
              quantityRaw: old.currentRevision.quantityRaw,
              quantityNum: old.currentRevision.quantityNum,
              unit: old.currentRevision.unit,
              specs: old.currentRevision.specs,
              operatingConditions: old.currentRevision.operatingConditions,
            }
          : null,
        row,
      );
      if (diff.changed || old.status === 'inactive') {
        modifiedCodes.push(row.itemCode);
        changedItemIdSet.add(old.id);
        return {
          ...row,
          diffKind: 'modified',
          changeSummary:
            old.status === 'inactive'
              ? `重新启用${diff.summary ? `；${diff.summary}` : ''}`
              : diff.summary,
        };
      }
      unchangedCount += 1;
      return { ...row, diffKind: 'unchanged', changeSummary: null };
    });

    const deactivatedItems: ImportVersionDiffSummaryDto['deactivatedItems'] = [];
    for (const old of existingItems) {
      if (old.status === 'active' && !incomingCodeSet.has(old.itemCode)) {
        changedItemIdSet.add(old.id);
        deactivatedItems.push({
          itemId: old.id,
          itemCode: old.itemCode,
          name: old.currentRevision?.name ?? old.itemCode,
          modelSpec: old.currentRevision?.modelSpec ?? null,
          quantityRaw: old.currentRevision?.quantityRaw ?? null,
          unit: old.currentRevision?.unit ?? null,
        });
      }
    }

    // 预判受影响的已报价供应商（仅扫描各邀请最新有效报价的供货行）
    const quotedRows = (await this.db.execute(sql`
      SELECT
        i.id AS invitation_id,
        i.supplier_id,
        COALESCE(NULLIF(TRIM(s.short_name), ''), s.name) AS supplier_name,
        array_agg(DISTINCT qli.project_item_id::text) FILTER (WHERE qli.project_item_id IS NOT NULL) AS quoted_item_ids,
        array_agg(DISTINCT pi.item_code) FILTER (WHERE pi.item_code IS NOT NULL) AS quoted_codes
      FROM rfq_invitations i
      JOIN suppliers s ON s.id = i.supplier_id
      JOIN supplier_proposals sp ON sp.invitation_id = i.id AND sp.status = 'active' AND sp.latest_version_id IS NOT NULL
      JOIN proposal_versions pv ON pv.id = sp.latest_version_id
      LEFT JOIN quote_lines ql ON ql.proposal_version_id = pv.id AND ql.response_type = 'offered'
      LEFT JOIN quote_line_items qli ON qli.quote_line_id = ql.id AND qli.coverage_role IN ('supply_primary', 'supply_included')
      LEFT JOIN project_items pi ON pi.id = qli.project_item_id
      WHERE i.project_id = ${projectId}::uuid
        AND i.status NOT IN ('declined', 'closed')
      GROUP BY i.id, i.supplier_id, s.short_name, s.name
    `)) as unknown as Array<{
      invitation_id: string;
      supplier_id: string;
      supplier_name: string;
      quoted_item_ids: string[] | null;
      quoted_codes: string[] | null;
    }>;

    const itemCodeById = new Map<string, string>(existingItems.map((x) => [x.id, x.itemCode]));
    const impactedSuppliers: ImportVersionDiffImpactedSupplier[] = [];
    let unaffectedQuotedCount = 0;

    for (const qr of quotedRows) {
      const qIds = Array.isArray(qr.quoted_item_ids) ? qr.quoted_item_ids : [];
      if (qIds.length === 0) continue;
      const hitCodes = qIds
        .filter((id) => changedItemIdSet.has(id))
        .map((id) => itemCodeById.get(id) ?? id);
      if (hitCodes.length > 0) {
        impactedSuppliers.push({
          supplierId: qr.supplier_id,
          supplierName: qr.supplier_name,
          invitationId: qr.invitation_id,
          affectedCount: hitCodes.length,
          affectedCodes: hitCodes.sort(compareNaturalItemCode),
        });
      } else {
        unaffectedQuotedCount += 1;
      }
    }

    parsed.versionDiff = {
      currentListVersionNo: curVerNo,
      nextListVersionNo:
        addedCodes.length + modifiedCodes.length + deactivatedItems.length > 0
          ? curVerNo + 1
          : curVerNo,
      addedCount: addedCodes.length,
      modifiedCount: modifiedCodes.length,
      deactivatedCount: deactivatedItems.length,
      unchangedCount,
      addedCodes,
      modifiedCodes,
      deactivatedItems,
      impactedSuppliers,
      unaffectedQuotedCount,
    };

    return parsed;
  }

  /** 提交已预览核对的标准化条目（支持整表版本升级 V1→V2：未变项保修订号、修改项升修订、新增项建项、缺席旧项软停用） */
  async commitImportItems(
    projectId: string,
    dto: CommitImportItemsRequest,
    actor: RequestActor,
  ): Promise<CommitImportItemsResponse> {
    const access = await this.accessGuard.assertProjectAccess(projectId, actor, {
      requireWrite: true,
    });

    const replaceWholeList = dto.replaceWholeList !== false;
    const existingItems = await this.listProjectItems(projectId, actor);
    const existingByCode = new Map<string, ProjectItemDto>(
      existingItems.map((x) => [x.itemCode, x]),
    );
    const codeToId: Map<string, string> = new Map<string, string>(
      existingItems.map((x) => [x.itemCode, x.id]),
    );

    const dedupedRows: CommitImportItemsRequest['rows'] = [];
    const batchCodeSet: Set<string> = new Set<string>();
    let duplicateSkipped = 0;
    for (const row of dto.rows) {
      const code = row.itemCode.trim();
      if (!code || batchCodeSet.has(code)) {
        duplicateSkipped += 1;
        continue;
      }
      batchCodeSet.add(code);
      dedupedRows.push({ ...row, itemCode: code });
    }

    // 写入前严格校验所有父级编码存在且无循环，绝不静默把找不到父项的子设备变成顶级项！
    const parentByCode: Map<string, string | null> = new Map<string, string | null>();
    const missingParents: string[] = [];
    for (const row of dedupedRows) {
      const pCode: string | null = row.parentCode?.trim() || null;
      parentByCode.set(row.itemCode, pCode);
      if (pCode && !codeToId.has(pCode) && !batchCodeSet.has(pCode)) {
        missingParents.push(`${row.itemCode} -> ${pCode}`);
      }
    }
    if (missingParents.length > 0) {
      throw new BadRequestException(
        `以下导入条目的上级编号不存在，请检查表格父子层级后重试：${missingParents.slice(0, 5).join('、')}`,
      );
    }
    for (const row of dedupedRows) {
      const visited: Set<string> = new Set<string>([row.itemCode]);
      let cursor: string | null = parentByCode.get(row.itemCode) ?? null;
      while (cursor && batchCodeSet.has(cursor)) {
        if (visited.has(cursor)) {
          throw new BadRequestException(`导入清单中存在父子循环引用（涉及编号：${cursor}），请修正后重试`);
        }
        visited.add(cursor);
        cursor = parentByCode.get(cursor) ?? null;
      }
    }

    const [proj] = await this.db
      .select({ activeListVersionNo: projects.activeListVersionNo })
      .from(projects)
      .where(eq(projects.id, projectId))
      .limit(1);
    const prevListVerNo = proj?.activeListVersionNo ?? (existingItems.length > 0 ? 1 : 0);

    // 若原项目已有条目且尚无 V1 基线记录，先自动补齐 V1 历史记录
    if (existingItems.length > 0) {
      const existingVers = await this.db
        .select({ versionNo: projectListVersions.versionNo })
        .from(projectListVersions)
        .where(eq(projectListVersions.projectId, projectId))
        .limit(1);
      if (existingVers.length === 0) {
        const activeOld = existingItems.filter((x) => x.status === 'active');
        await this.db.insert(projectListVersions).values({
          projectId,
          versionNo: 1,
          title: '清单 V1',
          sourceFileName: '初始基线清单',
          summaryJson: {
            addedCount: activeOld.length,
            modifiedCount: 0,
            deactivatedCount: 0,
            unchangedCount: 0,
            activeMainCount: activeOld.filter((x) => x.itemKind !== 'group' && (x.itemRole ?? (x.parentId ? 'accessory' : 'main')) === 'main').length,
            activeSubCount: activeOld.filter((x) => x.itemKind !== 'group' && (x.itemRole ?? (x.parentId ? 'accessory' : 'main')) !== 'main').length,
            activeGroupCount: activeOld.filter((x) => x.itemKind === 'group').length,
          },
          createdBy: actor.userId,
          createdByName: actor.userName,
        }).onConflictDoNothing();
      }
    }

    let createdCount = 0;
    let modifiedCount = 0;
    let unchangedCount = 0;
    let deactivatedCount = 0;
    const touchedIds: string[] = [];
    const addedCodes: string[] = [];
    const modifiedCodes: string[] = [];
    const deactivatedCodes: string[] = [];

    const nextVerLabel = prevListVerNo > 0 ? `清单 V${prevListVerNo + 1} 整表换版` : '标准化清单导入';

    const processRow = async (row: CommitImportItemsRequest['rows'][number]): Promise<void> => {
      const pCode: string | null = row.parentCode?.trim() || null;
      const parentId: string | null = pCode ? codeToId.get(pCode) ?? null : null;
      const existing = existingByCode.get(row.itemCode);

      if (!existing) {
        const saved = await this.saveItemRevision(
          projectId,
          {
            parentId,
            itemCode: row.itemCode,
            itemKind: row.itemKind ?? 'demand',
            itemRole: row.itemRole ?? (parentId ? 'accessory' : 'main'),
            assemblyGroup: row.assemblyGroup ?? null,
            categoryPath: row.categoryPath ?? null,
            ...(row.equipmentClass?.trim() ? { tags: withClass([], row.equipmentClass) } : {}),
            sortOrder: row.sortOrder,
            name: row.name,
            modelSpec: row.modelSpec ?? null,
            quantityRaw: row.quantityRaw ?? null,
            quantityNum: row.quantityNum ?? null,
            unit: row.unit ?? null,
            specs: row.specs ?? [],
            operatingConditions: row.operatingConditions ?? null,
            sourceNote: row.sourceNote ?? null,
            changeReason: nextVerLabel,
            idempotencyKey: dto.idempotencyKey
              ? `${dto.idempotencyKey}:${row.itemCode}`
              : undefined,
          },
          actor,
          access,
        );
        codeToId.set(row.itemCode, saved.itemId);
        touchedIds.push(saved.itemId);
        addedCodes.push(row.itemCode);
        createdCount += 1;
        return;
      }

      if (!replaceWholeList) {
        unchangedCount += 1;
        return;
      }

      const diff = diffItemDemandContent(
        existing.currentRevision
          ? {
              name: existing.currentRevision.name,
              modelSpec: existing.currentRevision.modelSpec ?? null,
              quantityRaw: existing.currentRevision.quantityRaw,
              quantityNum: existing.currentRevision.quantityNum,
              unit: existing.currentRevision.unit,
              specs: existing.currentRevision.specs,
              operatingConditions: existing.currentRevision.operatingConditions,
            }
          : null,
        row,
      );

      if (diff.changed || existing.status === 'inactive') {
        const saved = await this.saveItemRevision(
          projectId,
          {
            itemId: existing.id,
            expectedLockVersion: existing.lockVersion,
            parentId,
            itemCode: row.itemCode,
            itemKind: row.itemKind ?? existing.itemKind,
            itemRole: row.itemRole ?? (parentId ? 'accessory' : 'main'),
            assemblyGroup: row.assemblyGroup ?? null,
            categoryPath: row.categoryPath ?? null,
            tags: row.equipmentClass?.trim()
              ? withClass(existing.tags, row.equipmentClass)
              : existing.tags,
            sortOrder: row.sortOrder,
            status: 'active',
            name: row.name,
            modelSpec: row.modelSpec ?? null,
            quantityRaw: row.quantityRaw ?? null,
            quantityNum: row.quantityNum ?? null,
            unit: row.unit ?? null,
            specs: row.specs ?? [],
            operatingConditions: row.operatingConditions ?? null,
            sourceNote: row.sourceNote ?? null,
            changeReason: `${nextVerLabel}${diff.summary ? `：${diff.summary}` : ''}`.slice(0, 500),
            idempotencyKey: dto.idempotencyKey
              ? `${dto.idempotencyKey}:${row.itemCode}`
              : undefined,
          },
          actor,
          access,
        );
        touchedIds.push(saved.itemId);
        modifiedCodes.push(row.itemCode);
        modifiedCount += 1;
      } else {
        // 需求实质未变：仅同步元信息（排序/机组/分类/父子/标签），严禁升级 current_revision_id！
        const nextRole = row.itemRole ?? (parentId ? 'accessory' : 'main');
        const nextKind = row.itemKind ?? existing.itemKind;
        const nextTags = row.equipmentClass?.trim()
          ? withClass(existing.tags, row.equipmentClass)
          : existing.tags;
        const metaChanged =
          existing.parentId !== parentId ||
          existing.itemKind !== nextKind ||
          (existing.itemRole ?? 'main') !== nextRole ||
          (existing.assemblyGroup ?? null) !== (row.assemblyGroup ?? null) ||
          (existing.categoryPath ?? null) !== (row.categoryPath ?? null) ||
          existing.sortOrder !== row.sortOrder ||
          JSON.stringify(existing.tags) !== JSON.stringify(nextTags);

        if (metaChanged) {
          await this.updateItemMetadata(
            projectId,
            existing.id,
            {
              expectedLockVersion: existing.lockVersion,
              parentId,
              itemKind: nextKind,
              itemRole: nextRole,
              assemblyGroup: row.assemblyGroup ?? null,
              categoryPath: row.categoryPath ?? null,
              tags: nextTags,
              sortOrder: row.sortOrder,
            },
            actor,
          );
        }
        unchangedCount += 1;
      }
    };

    const runBatch = async (
      batchRows: CommitImportItemsRequest['rows'],
    ): Promise<void> => {
      const CONCURRENCY: number = 3;
      for (let i: number = 0; i < batchRows.length; i += CONCURRENCY) {
        const slice = batchRows.slice(i, i + CONCURRENCY);
        await Promise.all(slice.map((row) => processRow(row)));
      }
    };

    let remaining = dedupedRows;
    while (remaining.length > 0) {
      const ready = remaining.filter((row) => {
        const pCode = row.parentCode?.trim();
        return !pCode || codeToId.has(pCode);
      });
      const deferred = remaining.filter((row) => {
        const pCode = row.parentCode?.trim();
        return Boolean(pCode) && !codeToId.has(pCode as string);
      });
      if (ready.length === 0) {
        throw new BadRequestException(
          `仍有 ${deferred.length} 条设备无法解析父级归属，已中止导入`,
        );
      }
      await runBatch(ready);
      remaining = deferred;
    }

    // 整表换版模式：将不在本次新表中的旧活跃设备软停用（绝不物理删除，保留全部历史报价）
    if (replaceWholeList && existingItems.length > 0) {
      for (const old of existingItems) {
        if (old.status === 'active' && !batchCodeSet.has(old.itemCode)) {
          await this.db
            .update(projectItems)
            .set({
              status: 'inactive',
              lockVersion: sql`${projectItems.lockVersion} + 1`,
            })
            .where(and(eq(projectItems.id, old.id), eq(projectItems.projectId, projectId)));
          deactivatedCount += 1;
          deactivatedCodes.push(old.itemCode);
        }
      }
    }

    let finalListVersionNo = prevListVerNo || 1;
    const hasEffectiveChange = createdCount > 0 || modifiedCount > 0 || deactivatedCount > 0;
    if (hasEffectiveChange) {
      finalListVersionNo = existingItems.length === 0 ? 1 : Math.max(prevListVerNo, 1) + 1;
      const latestItems = await this.listProjectItems(projectId, actor);
      const activeLatest = latestItems.filter((x) => x.status === 'active');
      await this.db
        .insert(projectListVersions)
        .values({
          projectId,
          versionNo: finalListVersionNo,
          title: `清单 V${finalListVersionNo}`,
          sourceFileName: dto.fileName?.trim() || null,
          summaryJson: {
            addedCount: createdCount,
            modifiedCount,
            deactivatedCount,
            unchangedCount,
            addedCodes,
            modifiedCodes,
            deactivatedCodes,
            activeMainCount: activeLatest.filter((x) => x.itemKind !== 'group' && (x.itemRole ?? (x.parentId ? 'accessory' : 'main')) === 'main').length,
            activeSubCount: activeLatest.filter((x) => x.itemKind !== 'group' && (x.itemRole ?? (x.parentId ? 'accessory' : 'main')) !== 'main').length,
            activeGroupCount: activeLatest.filter((x) => x.itemKind === 'group').length,
          },
          createdBy: actor.userId,
          createdByName: actor.userName,
        })
        .onConflictDoNothing();

      await this.db
        .update(projects)
        .set({ activeListVersionNo: finalListVersionNo })
        .where(eq(projects.id, projectId));
    }

    return {
      createdCount,
      skippedCount: unchangedCount + duplicateSkipped,
      modifiedCount,
      deactivatedCount,
      unchangedCount,
      listVersionNo: finalListVersionNo,
      itemIds: touchedIds,
    };
  }
}
