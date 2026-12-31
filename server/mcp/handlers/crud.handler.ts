import { z } from 'zod';
import type { Infer, McpContext, McpToolResult } from '@lark-apaas/fullstack-nestjs-core';
import type {
  CommitImportItemsRequest,
  CommitImportItemsResponse,
  ConfirmScopeChangeRequest,
  CorrespondenceDto,
  CreatePackagePlanRequest,
  CreatePackageRequest,
  CreateProjectRequest,
  CreateProposalRequest,
  CreateRfqAndInviteRequest,
  CreateSupplierRequest,
  ImportItemsPreviewResponse,
  Notice,
  OpenNextRoundRequest,
  PackageDto,
  PackagePlanDto,
  ProjectDto,
  ProjectSupplierDto,
  RfqEventSupplierDto,
  RfqInvitationDto,
  RfqRoundDto,
  SavePendingScopeDraftRequest,
  SupplierDto,
  SupplierProposalDto,
  UpdateEventSupplierRequest,
  UpdateInvitationMetaRequest,
  UpdatePackageItemsRequest,
  UpdateProjectRequest,
  UpdateProjectSupplierRequest,
  UpdateSupplierRequest,
} from '@shared/api.interface';
import type { RequestActor } from '@server/common/utils/actor.util';
import { McpDomainError, extractMcpCaller, mapServiceErrorToMcp } from '@server/mcp/mcp-context';

// ============================================================
// 1. project_save & project_delete（项目维护增改删）
// ============================================================
export const ProjectSaveInput = {
  projectId: z.string().uuid().optional().describe('修改已有项目时传 projectId（同时必填 expectedLockVersion）；新建项目省略'),
  expectedLockVersion: z
    .number()
    .int()
    .min(1)
    .optional()
    .describe('修改已有项目时必填的乐观锁版本号（来自 project_search）'),
  code: z.string().trim().min(1).max(64).optional().describe('项目编号（新建必填，如 HY02）'),
  name: z.string().trim().min(1).max(200).optional().describe('项目名称（新建必填）'),
  description: z.string().trim().max(2000).optional().describe('项目说明'),
  defaultCurrency: z.string().trim().min(3).max(8).optional().describe('默认币种，默认 CNY'),
  status: z.enum(['active', 'archived']).optional().describe('项目状态（修改时可用）'),
  fieldAliases: z
    .array(
      z.object({
        section: z.enum(['工况', '参数', '供货']),
        left: z.string().trim().min(1),
        right: z.string().trim().min(1),
        kind: z.enum(['same', 'different']),
      }),
    )
    .optional()
    .describe('同义参数字段映射（修改项目时可选）'),
};

export const ProjectSaveOutput = {
  mode: z.enum(['created', 'updated']),
  id: z.string(),
  code: z.string(),
  name: z.string(),
  description: z.string().nullable(),
  defaultCurrency: z.string(),
  status: z.string(),
  lockVersion: z.number().int(),
};

export interface ProjectSaveDeps {
  createProject(dto: CreateProjectRequest, actor: RequestActor): Promise<ProjectDto>;
  updateProject(projectId: string, dto: UpdateProjectRequest, actor: RequestActor): Promise<ProjectDto>;
}

export async function handleProjectSave(
  deps: ProjectSaveDeps,
  input: Infer<typeof ProjectSaveInput>,
  ctx: McpContext,
): Promise<McpToolResult<typeof ProjectSaveOutput>> {
  const caller = extractMcpCaller(ctx);
  try {
    if (input.projectId) {
      if (input.expectedLockVersion === undefined) {
        throw new McpDomainError('修改已有项目必须提供 expectedLockVersion（可先调 project_search 获取）', {
          code: 'INVALID_INPUT',
        });
      }
      const updated = await deps.updateProject(
        input.projectId,
        {
          expectedLockVersion: input.expectedLockVersion,
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.description !== undefined ? { description: input.description } : {}),
          ...(input.defaultCurrency !== undefined ? { defaultCurrency: input.defaultCurrency } : {}),
          ...(input.status !== undefined ? { status: input.status } : {}),
          ...(input.fieldAliases !== undefined ? { fieldAliases: input.fieldAliases } : {}),
        },
        caller.actor,
      );
      return {
        structuredContent: {
          mode: 'updated',
          id: updated.id,
          code: updated.code,
          name: updated.name,
          description: updated.description ?? null,
          defaultCurrency: updated.defaultCurrency,
          status: updated.status,
          lockVersion: updated.lockVersion,
        },
      };
    }

    if (!input.code?.trim() || !input.name?.trim()) {
      throw new McpDomainError('新建项目必须提供 code（项目编号）与 name（项目名称）', {
        code: 'INVALID_INPUT',
      });
    }
    const created = await deps.createProject(
      {
        code: input.code,
        name: input.name,
        ...(input.description !== undefined ? { description: input.description } : {}),
        ...(input.defaultCurrency !== undefined ? { defaultCurrency: input.defaultCurrency } : {}),
      },
      caller.actor,
    );
    return {
      structuredContent: {
        mode: 'created',
        id: created.id,
        code: created.code,
        name: created.name,
        description: created.description ?? null,
        defaultCurrency: created.defaultCurrency,
        status: created.status,
        lockVersion: created.lockVersion,
      },
    };
  } catch (err: unknown) {
    mapServiceErrorToMcp(err, '创建或修改项目失败；请检查编号是否重复、权限是否为 editor/owner 及 lockVersion 是否最新');
  }
}

export const ProjectDeleteInput = {
  projectId: z.string().uuid().describe('待删除的采购项目 UUID（仅项目 owner 可执行）'),
};

export const ProjectDeleteOutput = {
  projectId: z.string(),
  deleted: z.boolean(),
};

export interface ProjectDeleteDeps {
  deleteProject(projectId: string, actor: RequestActor): Promise<{ deleted: true }>;
}

export async function handleProjectDelete(
  deps: ProjectDeleteDeps,
  input: Infer<typeof ProjectDeleteInput>,
  ctx: McpContext,
): Promise<McpToolResult<typeof ProjectDeleteOutput>> {
  const caller = extractMcpCaller(ctx);
  try {
    const out = await deps.deleteProject(input.projectId, caller.actor);
    return {
      structuredContent: {
        projectId: input.projectId,
        deleted: Boolean(out.deleted),
      },
    };
  } catch (err: unknown) {
    mapServiceErrorToMcp(err, '删除项目仅限项目 owner 执行，删除前请确认目标项目无误');
  }
}

// ============================================================
// 2. supplier_save & supplier_delete（供应商维护增改删）
// ============================================================
const SupplierContactSchema = z.object({
  name: z.string().trim().min(1).max(80),
  role: z.string().trim().max(80).optional(),
  phone: z.string().trim().max(40).optional(),
  wechat: z.string().trim().max(80).optional(),
  email: z.string().trim().max(120).optional(),
});

export const SupplierSaveInput = {
  supplierId: z.string().uuid().optional().describe('修改已有供应商时传 supplierId（同时必填 expectedLockVersion）；新建省略'),
  expectedLockVersion: z
    .number()
    .int()
    .min(1)
    .optional()
    .describe('修改已有供应商时必填的乐观锁版本（来自 supplier_search）'),
  code: z.string().trim().min(1).max(64).optional().describe('供应商编号（新建必填，如 SUP-001）'),
  name: z.string().trim().min(1).max(200).optional().describe('供应商全称（新建必填）'),
  shortName: z.string().trim().max(80).optional().describe('供应商简称'),
  contacts: z.array(SupplierContactSchema).max(20).optional().describe('联系人列表'),
  capabilities: z.array(z.string().trim().min(1).max(80)).max(50).optional().describe('主营供货能力标签'),
  notes: z.string().trim().max(2000).optional().describe('供应商备注'),
  status: z.enum(['active', 'inactive']).optional().describe('供应商状态（修改时可用：active 启用 / inactive 停用）'),
};

export const SupplierSaveOutput = {
  mode: z.enum(['created', 'updated']),
  id: z.string(),
  code: z.string(),
  name: z.string(),
  shortName: z.string().nullable(),
  status: z.string(),
  lockVersion: z.number().int().nullable(),
};

export interface SupplierSaveDeps {
  createSupplier(dto: CreateSupplierRequest, actor: RequestActor): Promise<SupplierDto>;
  updateSupplier(supplierId: string, dto: UpdateSupplierRequest, actor: RequestActor): Promise<SupplierDto>;
}

export async function handleSupplierSave(
  deps: SupplierSaveDeps,
  input: Infer<typeof SupplierSaveInput>,
  ctx: McpContext,
): Promise<McpToolResult<typeof SupplierSaveOutput>> {
  const caller = extractMcpCaller(ctx);
  try {
    if (input.supplierId) {
      if (input.expectedLockVersion === undefined) {
        throw new McpDomainError('修改已有供应商必须提供 expectedLockVersion（可先调 supplier_search 获取）', {
          code: 'INVALID_INPUT',
        });
      }
      const updated = await deps.updateSupplier(
        input.supplierId,
        {
          expectedLockVersion: input.expectedLockVersion,
          ...(input.code !== undefined ? { code: input.code } : {}),
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.shortName !== undefined ? { shortName: input.shortName } : {}),
          ...(input.contacts !== undefined ? { contacts: input.contacts } : {}),
          ...(input.capabilities !== undefined ? { capabilities: input.capabilities } : {}),
          ...(input.notes !== undefined ? { notes: input.notes } : {}),
          ...(input.status !== undefined ? { status: input.status } : {}),
        },
        caller.actor,
      );
      return {
        structuredContent: {
          mode: 'updated',
          id: updated.id,
          code: updated.code,
          name: updated.name,
          shortName: updated.shortName ?? null,
          status: updated.status,
          lockVersion: updated.lockVersion ?? null,
        },
      };
    }

    if (!input.code?.trim() || !input.name?.trim()) {
      throw new McpDomainError('新建供应商必须提供 code（编号）与 name（全称）', {
        code: 'INVALID_INPUT',
      });
    }
    const created = await deps.createSupplier(
      {
        code: input.code,
        name: input.name,
        ...(input.shortName !== undefined ? { shortName: input.shortName } : {}),
        ...(input.contacts !== undefined ? { contacts: input.contacts } : {}),
        ...(input.capabilities !== undefined ? { capabilities: input.capabilities } : {}),
        ...(input.notes !== undefined ? { notes: input.notes } : {}),
      },
      caller.actor,
    );
    return {
      structuredContent: {
        mode: 'created',
        id: created.id,
        code: created.code,
        name: created.name,
        shortName: created.shortName ?? null,
        status: created.status,
        lockVersion: created.lockVersion ?? null,
      },
    };
  } catch (err: unknown) {
    mapServiceErrorToMcp(err, '创建或修改供应商需要供应商维护权限，请确认编号未重复且 lockVersion 最新');
  }
}

export const SupplierDeleteInput = {
  supplierId: z.string().uuid().describe('待删除或归档的供应商 UUID（未被项目/报价引用时直接删除，已引用时自动安全归档）'),
};

export const SupplierDeleteOutput = {
  supplierId: z.string(),
  mode: z.enum(['deleted', 'archived']),
};

export interface SupplierDeleteDeps {
  deleteOrArchiveSupplier(
    supplierId: string,
    actor: RequestActor,
  ): Promise<{ mode: 'deleted' | 'archived'; supplierId: string }>;
}

export async function handleSupplierDelete(
  deps: SupplierDeleteDeps,
  input: Infer<typeof SupplierDeleteInput>,
  ctx: McpContext,
): Promise<McpToolResult<typeof SupplierDeleteOutput>> {
  const caller = extractMcpCaller(ctx);
  try {
    const out = await deps.deleteOrArchiveSupplier(input.supplierId, caller.actor);
    return {
      structuredContent: {
        supplierId: out.supplierId,
        mode: out.mode,
      },
    };
  } catch (err: unknown) {
    mapServiceErrorToMcp(err, '删除或归档供应商需要供应商维护权限');
  }
}

// ============================================================
// 3. item_import_batch（批量导入对外标准设备清单 preview/commit）
// ============================================================
const ImportCommitRowSchema = z.object({
  itemCode: z.string().trim().min(1).max(64),
  name: z.string().trim().min(1).max(200),
  modelSpec: z.string().trim().max(400).nullable().optional(),
  parentCode: z.string().trim().max(64).nullable().optional(),
  itemKind: z.enum(['demand', 'group']).optional(),
  itemRole: z.enum(['main', 'accessory']).optional(),
  assemblyGroup: z.string().trim().max(120).nullable().optional(),
  equipmentClass: z.string().trim().max(64).optional(),
  categoryPath: z.string().trim().max(160).nullable().optional(),
  quantityRaw: z.string().trim().max(64).nullable().optional(),
  quantityNum: z.string().trim().max(32).nullable().optional(),
  unit: z.string().trim().max(32).nullable().optional(),
  specs: z.array(z.record(z.string(), z.unknown())).optional(),
  operatingConditions: z.string().trim().max(2000).nullable().optional(),
  sourceNote: z.string().trim().max(2000).nullable().optional(),
  sortOrder: z.number().int().optional(),
});

export const ItemImportBatchInput = {
  projectId: z.string().uuid().describe('目标采购项目 UUID'),
  mode: z
    .enum(['preview', 'commit'])
    .describe('preview：解析对外 9 列标准 Excel（base64Content）并返回清洗预检行；commit：批量提交 rows（或直接传 fileName + base64Content 经服务端预检无错后直提交）入库'),
  fileName: z.string().trim().min(1).max(300).optional().describe('Excel 文件名（mode=preview 必填；mode=commit 省略 rows 时必填）'),
  base64Content: z.string().min(16).optional().describe('Excel 文件 Base64 内容（mode=preview 必填；mode=commit 省略 rows 时可直传，免去大模型重复回抄长 JSON）'),
  rows: z.array(ImportCommitRowSchema).min(1).max(500).optional().describe('mode=commit 时待批量导入的设备行数组（与 fileName+base64Content 二选一；传 rows 时默认 replaceWholeList=false 仅追加/局部更新，避免误停用其余设备）'),
  replaceWholeList: z.boolean().optional().describe('mode=commit 时是否执行整表版本升级（直传 Excel 默认 true：未变项保修订、修改项升修订、缺席旧项软停用并激活新版清单 V(n+1)；传 rows 数组默认 false 仅追加新编码，若显式设 true 且会导致旧项停用须同时传 confirmDeactivateMissing=true）'),
  confirmDeactivateMissing: z.boolean().optional().describe('使用 rows 数组且显式设 replaceWholeList=true 时，若确实要停用未包含在 rows 中的现有活跃设备，必须设为 true 确认'),
  idempotencyKey: z.string().trim().min(1).max(128).optional().describe('mode=commit 时的幂等键'),
};

export const ItemImportBatchOutput = {
  mode: z.enum(['preview', 'commit']),
  projectId: z.string(),
  totalRows: z.number().int().nullable(),
  groupCount: z.number().int().nullable(),
  mainCount: z.number().int().nullable(),
  subCount: z.number().int().nullable(),
  assemblyGroupCount: z.number().int().nullable(),
  validRows: z.number().int().nullable(),
  errorCount: z.number().int().nullable(),
  warningCount: z.number().int().nullable(),
  versionDiff: z.record(z.string(), z.unknown()).nullable(),
  previewRows: z.array(z.record(z.string(), z.unknown())).nullable(),
  createdCount: z.number().int().nullable(),
  modifiedCount: z.number().int().nullable(),
  deactivatedCount: z.number().int().nullable(),
  unchangedCount: z.number().int().nullable(),
  listVersionNo: z.number().int().nullable(),
  skippedCount: z.number().int().nullable(),
  itemIds: z.array(z.string()).nullable(),
};

export interface ItemImportBatchDeps {
  previewStandardExcel(
    projectId: string,
    fileName: string,
    base64Content: string,
    actor: RequestActor,
  ): Promise<ImportItemsPreviewResponse>;
  commitImportItems(
    projectId: string,
    dto: CommitImportItemsRequest,
    actor: RequestActor,
  ): Promise<CommitImportItemsResponse>;
  listProjectItems?: (
    projectId: string,
    actor: RequestActor,
  ) => Promise<Array<{ itemCode: string; status: string }>>;
}

export async function handleItemImportBatch(
  deps: ItemImportBatchDeps,
  input: Infer<typeof ItemImportBatchInput>,
  ctx: McpContext,
): Promise<McpToolResult<typeof ItemImportBatchOutput>> {
  const caller = extractMcpCaller(ctx);
  try {
    if (input.mode === 'preview') {
      if (!input.fileName || !input.base64Content) {
        throw new McpDomainError('mode="preview" 必须提供 fileName 与 base64Content', {
          code: 'INVALID_INPUT',
        });
      }
      const preview = await deps.previewStandardExcel(
        input.projectId,
        input.fileName,
        input.base64Content,
        caller.actor,
      );
      return {
        structuredContent: {
          mode: 'preview',
          projectId: input.projectId,
          totalRows: preview.totalRows,
          groupCount: preview.groupCount ?? 0,
          mainCount: preview.mainCount,
          subCount: preview.subCount,
          assemblyGroupCount: preview.assemblyGroupCount ?? 0,
          validRows: preview.validRows,
          errorCount: preview.errorCount,
          warningCount: preview.warningCount,
          versionDiff: (preview.versionDiff as unknown as Record<string, unknown>) ?? null,
          previewRows: preview.rows as unknown as Array<Record<string, unknown>>,
          createdCount: null,
          modifiedCount: null,
          deactivatedCount: null,
          unchangedCount: null,
          listVersionNo: null,
          skippedCount: null,
          itemIds: null,
        },
      };
    }

    let commitRows: CommitImportItemsRequest['rows'];
    const usingRawRows = Boolean(input.rows && input.rows.length > 0);
    if (usingRawRows && input.rows) {
      commitRows = input.rows.map((r, idx) => ({
        itemCode: r.itemCode,
        name: r.name,
        modelSpec: r.modelSpec ?? null,
        parentCode: r.parentCode ?? null,
        itemKind: r.itemKind ?? 'demand',
        itemRole: r.itemRole,
        assemblyGroup: r.assemblyGroup ?? null,
        equipmentClass: r.equipmentClass,
        categoryPath: r.categoryPath ?? null,
        quantityRaw: r.quantityRaw ?? null,
        quantityNum: r.quantityNum ?? null,
        unit: r.unit ?? null,
        specs: (r.specs ?? []) as unknown as CommitImportItemsRequest['rows'][number]['specs'],
        operatingConditions: r.operatingConditions ?? null,
        sourceNote: r.sourceNote ?? null,
        sortOrder: r.sortOrder ?? (idx + 1) * 10,
      }));
    } else if (input.fileName && input.base64Content) {
      const preview = await deps.previewStandardExcel(
        input.projectId,
        input.fileName,
        input.base64Content,
        caller.actor,
      );
      if (preview.errorCount > 0) {
        throw new McpDomainError(
          `Excel 预检发现 ${preview.errorCount} 条错误，请先调用 mode="preview" 查看并修正后再提交`,
          { code: 'INVALID_INPUT' },
        );
      }
      const valid = preview.rows.filter((r) => !r.errors?.length);
      if (valid.length === 0) {
        throw new McpDomainError('Excel 未解析出任何可导入的有效设备行', { code: 'INVALID_INPUT' });
      }
      commitRows = valid.map((r, idx) => ({
        itemCode: r.itemCode,
        name: r.name,
        modelSpec: r.modelSpec ?? null,
        parentCode: r.parentCode ?? null,
        itemKind: r.itemKind ?? 'demand',
        itemRole: r.itemRole,
        assemblyGroup: r.assemblyGroup ?? null,
        equipmentClass: r.equipmentClass,
        categoryPath: r.categoryPath ?? null,
        quantityRaw: r.quantityRaw ?? null,
        quantityNum: r.quantityNum ?? null,
        unit: r.unit ?? null,
        specs: (r.specs ?? []) as unknown as CommitImportItemsRequest['rows'][number]['specs'],
        operatingConditions: r.operatingConditions ?? null,
        sourceNote: r.sourceNote ?? null,
        sortOrder: (idx + 1) * 10,
      }));
    } else {
      throw new McpDomainError(
        'mode="commit" 必须提供非空 rows 数组，或同时提供 fileName 与 base64Content',
        { code: 'INVALID_INPUT' },
      );
    }

    // 安全防呆：传 raw rows 数组默认仅追加/不整表停用旧项；若显式要求整表替换且会停用现有活跃项，须传 confirmDeactivateMissing=true 确认
    const effectiveReplaceWholeList = usingRawRows
      ? input.replaceWholeList === true
      : input.replaceWholeList ?? true;
    if (usingRawRows && effectiveReplaceWholeList && !input.confirmDeactivateMissing && deps.listProjectItems) {
      const existing = await deps.listProjectItems(input.projectId, caller.actor);
      const batchCodes = new Set(commitRows.map((r) => r.itemCode.trim()));
      const wouldDeactivate = existing.filter(
        (it) => it.status === 'active' && !batchCodes.has(it.itemCode),
      );
      if (wouldDeactivate.length > 0) {
        const sample = wouldDeactivate
          .slice(0, 5)
          .map((x) => x.itemCode)
          .join('、');
        throw new McpDomainError(
          `安全拦截：本次 rows 整表替换会停用项目中未包含的 ${wouldDeactivate.length} 台现有活跃设备（如 ${sample}${wouldDeactivate.length > 5 ? ' 等' : ''}）。如仅局部补充设备请设 replaceWholeList=false；如确需用 rows 整表覆盖，请显式传入 confirmDeactivateMissing=true`,
          { code: 'INVALID_INPUT' },
        );
      }
    }

    const committed = await deps.commitImportItems(
      input.projectId,
      {
        rows: commitRows,
        replaceWholeList: effectiveReplaceWholeList,
        fileName: input.fileName,
        idempotencyKey: input.idempotencyKey,
      },
      caller.actor,
    );
    return {
      structuredContent: {
        mode: 'commit',
        projectId: input.projectId,
        totalRows: null,
        groupCount: null,
        mainCount: null,
        subCount: null,
        assemblyGroupCount: null,
        validRows: null,
        errorCount: null,
        warningCount: null,
        versionDiff: null,
        previewRows: null,
        createdCount: committed.createdCount,
        modifiedCount: committed.modifiedCount ?? 0,
        deactivatedCount: committed.deactivatedCount ?? 0,
        unchangedCount: committed.unchangedCount ?? 0,
        listVersionNo: committed.listVersionNo ?? null,
        skippedCount: committed.skippedCount,
        itemIds: committed.itemIds,
      },
    };
  } catch (err: unknown) {
    mapServiceErrorToMcp(err, '批量导入设备清单需要 editor/owner 写权限，请检查设备位号与行数据格式');
  }
}

// ============================================================
// 4. package_list & package_manage（分包方案与分包增删改查）
// ============================================================
export const PackageListInput = {
  projectId: z.string().uuid().describe('目标采购项目 UUID'),
};

export const PackageListOutput = {
  projectId: z.string(),
  totalPlans: z.number().int(),
  plans: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      description: z.string().nullable(),
      isDefault: z.boolean(),
      status: z.string(),
      packages: z.array(
        z.object({
          id: z.string(),
          code: z.string(),
          name: z.string(),
          ownerName: z.string().nullable(),
          targetDueDate: z.string().nullable(),
          notes: z.string().nullable(),
          sortOrder: z.number().int(),
          itemIds: z.array(z.string()),
        }),
      ),
    }),
  ),
};

export interface PackageListDeps {
  listPlans(projectId: string, actor: RequestActor): Promise<PackagePlanDto[]>;
}

export async function handlePackageList(
  deps: PackageListDeps,
  input: Infer<typeof PackageListInput>,
  ctx: McpContext,
): Promise<McpToolResult<typeof PackageListOutput>> {
  const caller = extractMcpCaller(ctx);
  try {
    const plans = await deps.listPlans(input.projectId, caller.actor);
    return {
      structuredContent: {
        projectId: input.projectId,
        totalPlans: plans.length,
        plans: plans.map((pl) => ({
          id: pl.id,
          name: pl.name,
          description: pl.description ?? null,
          isDefault: pl.isDefault,
          status: pl.status,
          packages: (pl.packages ?? []).map((pk) => ({
            id: pk.id,
            code: pk.code,
            name: pk.name,
            ownerName: pk.ownerName ?? null,
            targetDueDate: pk.targetDueDate ?? null,
            notes: pk.notes ?? null,
            sortOrder: pk.sortOrder,
            itemIds: pk.itemIds ?? [],
          })),
        })),
      },
    };
  } catch (err: unknown) {
    mapServiceErrorToMcp(err, '请确认 projectId 有效且当前账号为项目成员');
  }
}

export const PackageManageInput = {
  projectId: z.string().uuid().describe('目标采购项目 UUID'),
  action: z
    .enum(['create_plan', 'create_package', 'update_items', 'delete_package'])
    .describe('分包管理动作：create_plan 建分包方案、create_package 建分包、update_items 调整分包设备、delete_package 删除分包'),
  planId: z.string().uuid().optional().describe('create_package 时必填的分包方案 UUID'),
  packageId: z.string().uuid().optional().describe('update_items / delete_package 时必填的分包 UUID'),
  code: z.string().trim().min(1).max(64).optional().describe('create_package 时必填的分包编号（如 PKG-01）'),
  name: z.string().trim().min(1).max(200).optional().describe('create_plan / create_package 时必填的名称'),
  description: z.string().trim().max(1000).optional().describe('create_plan 时的说明'),
  isDefault: z.boolean().optional().describe('create_plan 时是否设为默认方案'),
  ownerName: z.string().trim().max(80).optional().describe('create_package 时的负责人姓名'),
  targetDueDate: z.string().trim().max(32).optional().describe('create_package 时的目标截止日（YYYY-MM-DD）'),
  notes: z.string().trim().max(1000).optional().describe('create_package 时的备注'),
  itemIds: z.array(z.string().uuid()).max(500).optional().describe('create_package / update_items 时的实际设备需求 UUID 列表（仅限 itemKind=demand，不得传入机组归组标题行）'),
};

export const PackageManageOutput = {
  projectId: z.string(),
  action: z.string(),
  id: z.string(),
  code: z.string().nullable(),
  name: z.string().nullable(),
  itemIds: z.array(z.string()).nullable(),
  deleted: z.boolean(),
};

export interface PackageManageDeps {
  createPlan(projectId: string, dto: CreatePackagePlanRequest, actor: RequestActor): Promise<PackagePlanDto>;
  createPackage(projectId: string, dto: CreatePackageRequest, actor: RequestActor): Promise<PackageDto>;
  updatePackageItems(
    projectId: string,
    packageId: string,
    dto: UpdatePackageItemsRequest,
    actor: RequestActor,
  ): Promise<PackageDto>;
  deletePackage(projectId: string, packageId: string, actor: RequestActor): Promise<{ deleted: true }>;
}

export async function handlePackageManage(
  deps: PackageManageDeps,
  input: Infer<typeof PackageManageInput>,
  ctx: McpContext,
): Promise<McpToolResult<typeof PackageManageOutput>> {
  const caller = extractMcpCaller(ctx);
  try {
    if (input.action === 'create_plan') {
      if (!input.name?.trim()) {
        throw new McpDomainError('create_plan 必须提供 name（方案名称）', { code: 'INVALID_INPUT' });
      }
      const pl = await deps.createPlan(
        input.projectId,
        { name: input.name, description: input.description, isDefault: input.isDefault },
        caller.actor,
      );
      return {
        structuredContent: {
          projectId: input.projectId,
          action: input.action,
          id: pl.id,
          code: null,
          name: pl.name,
          itemIds: null,
          deleted: false,
        },
      };
    }

    if (input.action === 'create_package') {
      if (!input.planId || !input.code?.trim() || !input.name?.trim()) {
        throw new McpDomainError('create_package 必须提供 planId、code 与 name', {
          code: 'INVALID_INPUT',
        });
      }
      const pk = await deps.createPackage(
        input.projectId,
        {
          planId: input.planId,
          code: input.code,
          name: input.name,
          ownerName: input.ownerName,
          targetDueDate: input.targetDueDate,
          notes: input.notes,
          itemIds: input.itemIds,
        },
        caller.actor,
      );
      return {
        structuredContent: {
          projectId: input.projectId,
          action: input.action,
          id: pk.id,
          code: pk.code,
          name: pk.name,
          itemIds: pk.itemIds ?? [],
          deleted: false,
        },
      };
    }

    if (input.action === 'update_items') {
      if (!input.packageId || !input.itemIds) {
        throw new McpDomainError('update_items 必须提供 packageId 与 itemIds', {
          code: 'INVALID_INPUT',
        });
      }
      const pk = await deps.updatePackageItems(
        input.projectId,
        input.packageId,
        { itemIds: input.itemIds },
        caller.actor,
      );
      return {
        structuredContent: {
          projectId: input.projectId,
          action: input.action,
          id: pk.id,
          code: pk.code,
          name: pk.name,
          itemIds: pk.itemIds ?? [],
          deleted: false,
        },
      };
    }

    if (!input.packageId) {
      throw new McpDomainError('delete_package 必须提供 packageId', { code: 'INVALID_INPUT' });
    }
    const del = await deps.deletePackage(input.projectId, input.packageId, caller.actor);
    return {
      structuredContent: {
        projectId: input.projectId,
        action: input.action,
        id: input.packageId,
        code: null,
        name: null,
        itemIds: null,
        deleted: Boolean(del.deleted),
      },
    };
  } catch (err: unknown) {
    mapServiceErrorToMcp(err, '分包维护需要 editor/owner 写权限，请检查 planId / packageId / itemIds 是否有效');
  }
}

// ============================================================
// 5. document_delete（删除未锁定的误传原件）
// ============================================================
export const DocumentDeleteInput = {
  documentId: z.string().uuid().describe('待删除的文档原件 UUID（已挂载于锁定报价或往来的原件将被安全拒绝）'),
};

export const DocumentDeleteOutput = {
  documentId: z.string(),
  deleted: z.boolean(),
};

export interface DocumentDeleteDeps {
  deleteDocument(documentId: string, actor: RequestActor): Promise<{ deleted: true; documentId: string }>;
}

export async function handleDocumentDelete(
  deps: DocumentDeleteDeps,
  input: Infer<typeof DocumentDeleteInput>,
  ctx: McpContext,
): Promise<McpToolResult<typeof DocumentDeleteOutput>> {
  const caller = extractMcpCaller(ctx);
  try {
    const out = await deps.deleteDocument(input.documentId, caller.actor);
    return {
      structuredContent: {
        documentId: out.documentId,
        deleted: Boolean(out.deleted),
      },
    };
  } catch (err: unknown) {
    mapServiceErrorToMcp(err, '删除原件需要写权限（含价原件需同时具备看价权），已被正式引用的文件不可直接删除');
  }
}

// ============================================================
// 6. inquiry_invite & inquiry_next_round & inquiry_manage（建询邀请、开新轮次、发函范围与状态维护）
// ============================================================
const ScopeItemInputSchema = z.object({
  projectItemId: z.string().uuid(),
  inquiryQuantity: z.string().trim().max(64).optional(),
  itemRequirementRevisionId: z.string().uuid().nullable().optional(),
  sourcePackageId: z.string().uuid().nullable().optional(),
  sourcePackageName: z.string().trim().max(120).nullable().optional(),
});

const DocLinkInputSchema = z.object({
  documentId: z.string().uuid(),
  purposes: z
    .array(z.string().trim().min(1))
    .optional()
    .describe('可选文件用途枚举（quote_sheet/tech_agreement/qualification/clarification_letter 等；外发询价函与标准设备清单附件请省略此字段）'),
});

const RoundSummarySchema = z.object({
  id: z.string(),
  eventKey: z.string(),
  title: z.string(),
  roundNo: z.number().int(),
  status: z.string(),
});

const InvitationSummarySchema = z.object({
  id: z.string(),
  roundId: z.string(),
  roundNo: z.number().int(),
  supplierId: z.string(),
  supplierName: z.string(),
  status: z.string(),
  currentScopeCorrespondenceId: z.string().nullable(),
  currentScopeItemCount: z.number().int(),
  lockVersion: z.number().int(),
});

export const InquiryInviteInput = {
  projectId: z.string().uuid().describe('目标采购项目 UUID'),
  title: z.string().trim().min(1).max(200).describe('询价轮次标题（如“破碎磨矿首轮询价”）'),
  supplierIds: z.array(z.string().uuid()).min(1).max(100).describe('拟邀请的供应商 UUID 列表'),
  eventKey: z.string().trim().max(80).optional().describe('可选询价事件键（省略自动生成）'),
  roundNo: z.number().int().min(1).max(20).optional().describe('轮次号，默认 1'),
  sourcePackageId: z.string().uuid().nullable().optional().describe('来源分包 UUID（可选）'),
  includeAllActiveItems: z
    .boolean()
    .optional()
    .describe('设为 true 且省略 initialItems 时，服务端自动带入本项目全部启用态设备需求（demand）当前修订，适合整厂发包'),
  initialItems: z
    .array(ScopeItemInputSchema)
    .max(500)
    .optional()
    .describe('发函包含的设备清单列表（省略时可传 includeAllActiveItems=true 带入全厂启用设备，或传入目标设备 UUID）'),
  notifyImmediately: z.boolean().default(true).describe('是否立即冻结发函范围并记录发函往来，默认 true'),
  occurredAt: z
    .string()
    .trim()
    .max(64)
    .optional()
    .describe('实际发出时间（ISO 时间戳字符串，省略默认当前时间；补录历史发询时必填真实发函时间）'),
  channel: z.string().trim().max(40).optional().describe('发函渠道，默认 wechat（支持 wechat/email/letter/phone）'),
  dueDate: z.string().trim().max(32).optional().describe('报价截止日期（YYYY-MM-DD）'),
  ownerName: z.string().trim().max(80).optional().describe('采购跟进负责人姓名'),
  summary: z.string().trim().max(1000).optional().describe('发函摘要'),
  detailNote: z.string().trim().max(2000).optional().describe('补充说明'),
  documentLinks: z.array(DocLinkInputSchema).max(50).optional().describe('随函附带的询价函/清单附件'),
  idempotencyKey: z.string().trim().min(1).max(128).describe('本次发询幂等键'),
};

export const InquiryInviteOutput = {
  projectId: z.string(),
  round: RoundSummarySchema,
  invitations: z.array(InvitationSummarySchema),
  replayed: z.boolean(),
};

export interface InquiryInviteDeps {
  createRfqAndInvite(
    projectId: string,
    dto: CreateRfqAndInviteRequest,
    actor: RequestActor,
  ): Promise<{ round: RfqRoundDto; invitations: RfqInvitationDto[]; replayed: boolean }>;
}

export async function handleInquiryInvite(
  deps: InquiryInviteDeps,
  input: Infer<typeof InquiryInviteInput>,
  ctx: McpContext,
): Promise<McpToolResult<typeof InquiryInviteOutput>> {
  const caller = extractMcpCaller(ctx);
  try {
    const out = await deps.createRfqAndInvite(
      input.projectId,
      {
        title: input.title,
        supplierIds: input.supplierIds,
        eventKey: input.eventKey,
        roundNo: input.roundNo,
        sourcePackageId: input.sourcePackageId,
        includeAllActiveItems: input.includeAllActiveItems,
        initialItems: input.initialItems,
        notifyImmediately: input.notifyImmediately,
        occurredAt: input.occurredAt,
        channel: input.channel,
        dueDate: input.dueDate,
        ownerName: input.ownerName,
        summary: input.summary,
        detailNote: input.detailNote,
        documentLinks: input.documentLinks,
        idempotencyKey: input.idempotencyKey,
      },
      caller.actor,
    );
    return {
      structuredContent: {
        projectId: input.projectId,
        round: {
          id: out.round.id,
          eventKey: out.round.eventKey,
          title: out.round.title,
          roundNo: out.round.roundNo,
          status: out.round.status,
        },
        invitations: out.invitations.map((inv) => ({
          id: inv.id,
          roundId: inv.roundId,
          roundNo: inv.roundNo,
          supplierId: inv.supplierId,
          supplierName: inv.supplierName,
          status: inv.status,
          currentScopeCorrespondenceId: inv.currentScopeCorrespondenceId ?? null,
          currentScopeItemCount: inv.currentScopeItemCount,
          lockVersion: inv.lockVersion,
        })),
        replayed: out.replayed,
      },
    };
  } catch (err: unknown) {
    mapServiceErrorToMcp(err, '发起询价邀请需要 editor/owner 写权限，请检查供应商与设备 UUID 是否有效');
  }
}

export const InquiryNextRoundInput = {
  projectId: z.string().uuid().describe('目标采购项目 UUID'),
  sourceRoundId: z.string().uuid().optional().describe('来源轮次 UUID（推荐与 entries 配合精确升轮）'),
  entries: z
    .array(
      z.object({
        sourceInvitationId: z.string().uuid().describe('上一轮该厂家的邀请 UUID'),
        expectedSourceScopeId: z.string().uuid().nullable().optional(),
        expectedQuoteVersionIds: z.array(z.string().uuid()).optional(),
        upgradeRevisionItemIds: z
          .array(z.string().uuid())
          .optional()
          .describe('需要同步升级到最新设备修订号的设备 UUID 列表'),
        adjustedItems: z
          .array(ScopeItemInputSchema)
          .optional()
          .describe('本轮调整后的发函设备列表（可选，支持增删设备并保留或升级各设备需求修订号）'),
      }),
    )
    .max(100)
    .optional()
    .describe('逐厂升轮配置（精确继承历史发函范围）'),
  eventKey: z.string().trim().max(80).optional().describe('兼容方式：按 eventKey + supplierIds 升轮'),
  supplierIds: z.array(z.string().uuid()).max(100).optional().describe('兼容方式：配合 eventKey 指定升轮厂家'),
  title: z.string().trim().max(200).optional().describe('新一轮标题（如“第 2 轮澄清后重新报价”）'),
  notifyImmediately: z
    .boolean()
    .default(false)
    .describe('是否立即冻结发函范围并正式发出，默认 false（先存待发草稿供人工把关；传 true 须配合 channel="letter" 与实发函件附件）'),
  channel: z
    .string()
    .trim()
    .max(40)
    .optional()
    .describe('发函渠道，默认 letter；正式发出（notifyImmediately=true）强制为 letter'),
  dueDate: z.string().trim().max(32).optional().describe('新轮次截止日期（YYYY-MM-DD）'),
  occurredAt: z.string().trim().max(64).optional().describe('实际发出时间（ISO 字符串）'),
  summary: z.string().trim().max(1000).optional().describe('新轮次发函摘要'),
  notes: z.string().trim().max(2000).optional().describe('备注'),
  carryClarificationIds: z
    .array(z.string().uuid())
    .max(200)
    .optional()
    .describe('随新一轮询价函一并发送的上一轮未决待办 UUID 列表（可选）'),
  documentLinks: z
    .array(DocLinkInputSchema)
    .max(50)
    .optional()
    .describe('随函附件（notifyImmediately=true 正式发出时必传实发询价函附件）'),
  idempotencyKey: z.string().trim().min(1).max(128).describe('本次开新轮幂等键'),
};

export const InquiryNextRoundOutput = InquiryInviteOutput;

export interface InquiryNextRoundDeps {
  openNextRound(
    projectId: string,
    dto: OpenNextRoundRequest,
    actor: RequestActor,
  ): Promise<{ round: RfqRoundDto; invitations: RfqInvitationDto[]; replayed: boolean }>;
}

export async function handleInquiryNextRound(
  deps: InquiryNextRoundDeps,
  input: Infer<typeof InquiryNextRoundInput>,
  ctx: McpContext,
): Promise<McpToolResult<typeof InquiryNextRoundOutput>> {
  const caller = extractMcpCaller(ctx);
  try {
    const out = await deps.openNextRound(
      input.projectId,
      {
        sourceRoundId: input.sourceRoundId,
        entries: input.entries,
        eventKey: input.eventKey,
        supplierIds: input.supplierIds,
        title: input.title,
        notifyImmediately: input.notifyImmediately,
        channel: input.channel,
        dueDate: input.dueDate,
        occurredAt: input.occurredAt,
        summary: input.summary,
        notes: input.notes,
        carryClarificationIds: input.carryClarificationIds,
        documentLinks: input.documentLinks,
        idempotencyKey: input.idempotencyKey,
      },
      caller.actor,
    );
    return {
      structuredContent: {
        projectId: input.projectId,
        round: {
          id: out.round.id,
          eventKey: out.round.eventKey,
          title: out.round.title,
          roundNo: out.round.roundNo,
          status: out.round.status,
        },
        invitations: out.invitations.map((inv) => ({
          id: inv.id,
          roundId: inv.roundId,
          roundNo: inv.roundNo,
          supplierId: inv.supplierId,
          supplierName: inv.supplierName,
          status: inv.status,
          currentScopeCorrespondenceId: inv.currentScopeCorrespondenceId ?? null,
          currentScopeItemCount: inv.currentScopeItemCount,
          lockVersion: inv.lockVersion,
        })),
        replayed: out.replayed,
      },
    };
  } catch (err: unknown) {
    mapServiceErrorToMcp(err, '开启新一轮询价需要 editor/owner 写权限，请检查来源邀请或轮次参数是否有效');
  }
}

export const InquiryManageInput = {
  projectId: z.string().uuid().describe('目标采购项目 UUID'),
  action: z
    .enum([
      'update_invitation',
      'update_project_supplier',
      'update_event_supplier',
      'save_scope_draft',
      'confirm_scope',
      'notice',
      'clear_quote_draft',
    ])
    .describe(
      '询价日常维护动作：update_invitation 改邀请元信息、update_project_supplier 改项目厂家状态、update_event_supplier 改询价事件厂家阶段、save_scope_draft 存范围变更草稿、confirm_scope 确认发函范围变更、notice 执行询价通知动作、clear_quote_draft 清除卡住的服务端报价暂存草稿',
    ),
  invitationId: z.string().uuid().optional().describe('目标邀请 UUID（update_invitation / save_scope_draft / confirm_scope / notice 必填）'),
  proposalId: z.string().uuid().optional().describe('目标报价方案 UUID（clear_quote_draft 必填）'),
  supplierId: z.string().uuid().optional().describe('目标供应商 UUID（update_project_supplier / update_event_supplier 必填）'),
  eventKey: z.string().trim().max(80).optional().describe('询价事件键（update_event_supplier 必填）'),
  expectedLockVersion: z.number().int().min(1).optional().describe('对应记录的乐观锁版本'),
  idempotencyKey: z.string().trim().max(128).optional().describe('幂等键（confirm_scope / notice 时使用）'),
  // update_invitation fields
  ownerName: z.string().trim().max(80).optional(),
  dueDate: z.string().trim().max(32).nullable().optional(),
  status: z
    .enum(['draft', 'sent_waiting', 'responded', 'clarifying', 'declined', 'closed'])
    .optional(),
  nextActionNote: z.string().trim().max(500).nullable().optional(),
  nextActionOwner: z.string().trim().max(80).nullable().optional(),
  // update_project_supplier / update_event_supplier fields
  participationStatus: z.enum(['active', 'excluded']).optional(),
  statusReason: z.string().trim().max(500).nullable().optional(),
  stage: z.enum(['active', 'shortlisted', 'eliminated']).optional(),
  eliminatedReason: z.string().trim().max(500).nullable().optional(),
  notes: z.string().trim().max(1000).nullable().optional(),
  // scope draft / confirm_scope fields
  expectedPrevScopeId: z.string().uuid().nullable().optional(),
  draftCorrespondenceId: z.string().uuid().nullable().optional(),
  upsertItems: z.array(ScopeItemInputSchema).max(500).optional(),
  removeItemIds: z.array(z.string().uuid()).max(500).optional(),
  channel: z.string().trim().max(40).optional(),
  summary: z.string().trim().max(1000).optional(),
  detailNote: z.string().trim().max(2000).optional(),
  occurredAt: z.string().trim().max(64).optional(),
  carryClarificationIds: z
    .array(z.string().uuid())
    .max(200)
    .optional()
    .describe('草稿转正/确认发函时一并带入本轮的上一轮待办 UUID 列表（仅 confirm_scope 有效）'),
  documentLinks: z.array(DocLinkInputSchema).max(50).optional(),
  // notice fields
  noticeAction: z.enum(['issueQuestion', 'stop', 'withdraw', 'clarification', 'discard']).optional(),
  targetId: z.string().uuid().optional(),
  targetLock: z.number().int().min(1).optional(),
  note: z.string().trim().max(1000).optional(),
};

export const InquiryManageOutput = {
  projectId: z.string(),
  action: z.string(),
  resultId: z.string().nullable(),
  detail: z.record(z.string(), z.unknown()),
};

export interface InquiryManageDeps {
  updateInvitationMeta(
    projectId: string,
    invitationId: string,
    dto: UpdateInvitationMetaRequest,
    actor: RequestActor,
  ): Promise<RfqInvitationDto>;
  updateProjectSupplier(
    projectId: string,
    supplierId: string,
    dto: UpdateProjectSupplierRequest,
    actor: RequestActor,
  ): Promise<ProjectSupplierDto>;
  updateEventSupplier(
    projectId: string,
    eventKey: string,
    supplierId: string,
    dto: UpdateEventSupplierRequest,
    actor: RequestActor,
  ): Promise<RfqEventSupplierDto>;
  savePendingScopeDraft(
    projectId: string,
    invitationId: string,
    dto: SavePendingScopeDraftRequest,
    actor: RequestActor,
  ): Promise<CorrespondenceDto>;
  confirmScopeChange(
    projectId: string,
    invitationId: string,
    dto: ConfirmScopeChangeRequest,
    actor: RequestActor,
  ): Promise<unknown>;
  notice(projectId: string, dto: Notice, actor: RequestActor): Promise<unknown>;
  clearQuoteDraft?(
    projectId: string,
    proposalId: string,
    expectedLockVersion: number,
    actor: RequestActor,
  ): Promise<{ lockVersion: number }>;
}

export async function handleInquiryManage(
  deps: InquiryManageDeps,
  input: Infer<typeof InquiryManageInput>,
  ctx: McpContext,
): Promise<McpToolResult<typeof InquiryManageOutput>> {
  const caller = extractMcpCaller(ctx);
  try {
    if (input.action === 'update_invitation') {
      if (!input.invitationId) {
        throw new McpDomainError('update_invitation 必须提供 invitationId', { code: 'INVALID_INPUT' });
      }
      const out = await deps.updateInvitationMeta(
        input.projectId,
        input.invitationId,
        {
          expectedLockVersion: input.expectedLockVersion,
          ownerName: input.ownerName,
          dueDate: input.dueDate,
          status: input.status,
          nextActionNote: input.nextActionNote,
          nextActionOwner: input.nextActionOwner,
        },
        caller.actor,
      );
      return {
        structuredContent: {
          projectId: input.projectId,
          action: input.action,
          resultId: out.id,
          detail: { id: out.id, status: out.status, lockVersion: out.lockVersion, dueDate: out.dueDate },
        },
      };
    }

    if (input.action === 'update_project_supplier') {
      if (!input.supplierId || !input.participationStatus) {
        throw new McpDomainError('update_project_supplier 必须提供 supplierId 与 participationStatus', {
          code: 'INVALID_INPUT',
        });
      }
      const out = await deps.updateProjectSupplier(
        input.projectId,
        input.supplierId,
        {
          expectedLockVersion: input.expectedLockVersion,
          participationStatus: input.participationStatus,
          statusReason: input.statusReason,
          notes: input.notes,
        },
        caller.actor,
      );
      return {
        structuredContent: {
          projectId: input.projectId,
          action: input.action,
          resultId: out.id,
          detail: {
            id: out.id,
            supplierId: out.supplierId,
            participationStatus: out.participationStatus,
            lockVersion: out.lockVersion,
          },
        },
      };
    }

    if (input.action === 'update_event_supplier') {
      if (!input.eventKey || !input.supplierId || !input.stage) {
        throw new McpDomainError('update_event_supplier 必须提供 eventKey、supplierId 与 stage', {
          code: 'INVALID_INPUT',
        });
      }
      const out = await deps.updateEventSupplier(
        input.projectId,
        input.eventKey,
        input.supplierId,
        {
          expectedLockVersion: input.expectedLockVersion,
          stage: input.stage,
          eliminatedReason: input.eliminatedReason,
          notes: input.notes,
        },
        caller.actor,
      );
      return {
        structuredContent: {
          projectId: input.projectId,
          action: input.action,
          resultId: out.id,
          detail: {
            id: out.id,
            eventKey: out.eventKey,
            supplierId: out.supplierId,
            stage: out.stage,
            lockVersion: out.lockVersion,
          },
        },
      };
    }

    if (input.action === 'save_scope_draft') {
      if (!input.invitationId || !input.summary) {
        throw new McpDomainError('save_scope_draft 必须提供 invitationId 与 summary', {
          code: 'INVALID_INPUT',
        });
      }
      const out = await deps.savePendingScopeDraft(
        input.projectId,
        input.invitationId,
        {
          expectedPrevScopeId: input.expectedPrevScopeId,
          upsertItems: input.upsertItems ?? [],
          removeItemIds: input.removeItemIds,
          summary: input.summary,
          detailNote: input.detailNote,
          channel: input.channel,
        },
        caller.actor,
      );
      return {
        structuredContent: {
          projectId: input.projectId,
          action: input.action,
          resultId: out.id,
          detail: { id: out.id, deliveryStatus: out.deliveryStatus, summary: out.summary },
        },
      };
    }

    if (input.action === 'confirm_scope') {
      if (!input.invitationId) {
        throw new McpDomainError('confirm_scope 必须提供 invitationId', { code: 'INVALID_INPUT' });
      }
      const out = (await deps.confirmScopeChange(
        input.projectId,
        input.invitationId,
        {
          expectedLockVersion: input.expectedLockVersion,
          expectedPrevScopeId: input.expectedPrevScopeId,
          draftCorrespondenceId: input.draftCorrespondenceId,
          upsertItems: input.upsertItems,
          removeItemIds: input.removeItemIds,
          occurredAt: input.occurredAt,
          channel: input.channel,
          summary: input.summary,
          detailNote: input.detailNote,
          dueDate: input.dueDate ?? undefined,
          carryClarificationIds: input.carryClarificationIds,
          documentLinks: input.documentLinks,
          idempotencyKey: input.idempotencyKey,
        },
        caller.actor,
      )) as Record<string, unknown>;
      const cid =
        typeof out?.correspondenceId === 'string'
          ? out.correspondenceId
          : typeof out?.id === 'string'
            ? out.id
            : null;
      return {
        structuredContent: {
          projectId: input.projectId,
          action: input.action,
          resultId: cid,
          detail: out ?? {},
        },
      };
    }

    if (input.action === 'clear_quote_draft') {
      if (!input.proposalId || input.expectedLockVersion === undefined) {
        throw new McpDomainError(
          'clear_quote_draft 必须提供 proposalId 与 expectedLockVersion',
          { code: 'INVALID_INPUT' },
        );
      }
      if (!deps.clearQuoteDraft) {
        throw new McpDomainError('当前服务端未注册 clearQuoteDraft 依赖', {
          code: 'INVALID_INPUT',
        });
      }
      const out = await deps.clearQuoteDraft(
        input.projectId,
        input.proposalId,
        input.expectedLockVersion,
        caller.actor,
      );
      return {
        structuredContent: {
          projectId: input.projectId,
          action: input.action,
          resultId: input.proposalId,
          detail: {
            proposalId: input.proposalId,
            lockVersion: out.lockVersion,
            cleared: true,
          },
        },
      };
    }

    if (!input.invitationId || !input.noticeAction || input.expectedLockVersion === undefined || !input.idempotencyKey) {
      throw new McpDomainError(
        'notice 动作必须提供 invitationId、noticeAction、expectedLockVersion 与 idempotencyKey',
        { code: 'INVALID_INPUT' },
      );
    }
    const out = (await deps.notice(
      input.projectId,
      {
        invitationId: input.invitationId,
        expectedLockVersion: input.expectedLockVersion,
        idempotencyKey: input.idempotencyKey,
        action: input.noticeAction,
        targetId: input.targetId,
        targetLock: input.targetLock,
        note: input.note,
        occurredAt: input.occurredAt,
      },
      caller.actor,
    )) as Record<string, unknown>;
    return {
      structuredContent: {
        projectId: input.projectId,
        action: input.action,
        resultId: typeof out?.id === 'string' ? out.id : null,
        detail: out ?? {},
      },
    };
  } catch (err: unknown) {
    mapServiceErrorToMcp(err, '询价维护需要 editor/owner 写权限，若锁冲突请先调 inquiry_workspace 刷新 lockVersion');
  }
}

// ============================================================
// 7. proposal_create（为某邀请新建报价方案壳子）
// ============================================================
export const ProposalCreateInput = {
  projectId: z.string().uuid().describe('目标采购项目 UUID'),
  invitationId: z.string().uuid().describe('所属供应商询价邀请 UUID'),
  title: z.string().trim().min(1).max(200).describe('报价方案名称（如“主方案”或“国产配置方案”）'),
  proposalCode: z.string().trim().max(64).optional().describe('可选方案编码（如 P1、ALT-A）'),
  description: z.string().trim().max(1000).optional().describe('方案说明'),
  supersedesProposalId: z.string().uuid().nullable().optional().describe('替代的旧方案 UUID（可选）'),
};

export const ProposalCreateOutput = {
  id: z.string(),
  projectId: z.string(),
  invitationId: z.string(),
  proposalCode: z.string(),
  title: z.string(),
  status: z.string(),
  lockVersion: z.number().int(),
};

export interface ProposalCreateDeps {
  createProposal(
    projectId: string,
    dto: CreateProposalRequest,
    actor: RequestActor,
  ): Promise<SupplierProposalDto>;
}

export async function handleProposalCreate(
  deps: ProposalCreateDeps,
  input: Infer<typeof ProposalCreateInput>,
  ctx: McpContext,
): Promise<McpToolResult<typeof ProposalCreateOutput>> {
  const caller = extractMcpCaller(ctx);
  try {
    const out = await deps.createProposal(
      input.projectId,
      {
        invitationId: input.invitationId,
        title: input.title,
        proposalCode: input.proposalCode,
        description: input.description,
        supersedesProposalId: input.supersedesProposalId,
      },
      caller.actor,
    );
    return {
      structuredContent: {
        id: out.id,
        projectId: out.projectId,
        invitationId: out.invitationId,
        proposalCode: out.proposalCode,
        title: out.title,
        status: out.status,
        lockVersion: out.lockVersion,
      },
    };
  } catch (err: unknown) {
    mapServiceErrorToMcp(err, '创建报价方案需要 editor/owner 写权限与看价权，请确认 invitationId 有效');
  }
}
