import {
  McpTool,
  McpTools,
  type Infer,
  type McpContext,
  type McpToolResult,
} from '@lark-apaas/fullstack-nestjs-core';
import { DocumentsService } from '@server/modules/documents-auth/documents.service';
import { ItemsService } from '@server/modules/project-requirements/items.service';
import { PackagingService } from '@server/modules/project-requirements/packaging.service';
import { ProjectsSuppliersService } from '@server/modules/project-requirements/projects-suppliers.service';
import {
  DocumentDeleteInput,
  DocumentDeleteOutput,
  ItemImportBatchInput,
  ItemImportBatchOutput,
  PackageListInput,
  PackageListOutput,
  PackageManageInput,
  PackageManageOutput,
  SupplierDeleteInput,
  SupplierDeleteOutput,
  SupplierSaveInput,
  SupplierSaveOutput,
  handleDocumentDelete,
  handleItemImportBatch,
  handlePackageList,
  handlePackageManage,
  handleSupplierDelete,
  handleSupplierSave,
} from '@server/mcp/handlers/crud.handler';
import {
  ItemSearchInput,
  ItemSearchOutput,
  SupplierSearchInput,
  SupplierSearchOutput,
  handleItemSearch,
  handleSupplierSearch,
} from '@server/mcp/handlers/projects.handler';
import {
  DocumentListInput,
  DocumentListOutput,
  handleDocumentList,
} from '@server/mcp/handlers/sourcing.handler';
import {
  DocumentUploadControlledInput,
  DocumentUploadControlledOutput,
  ItemSaveRevisionInput,
  ItemSaveRevisionOutput,
  handleDocumentUploadControlled,
  handleItemSaveRevision,
} from '@server/mcp/handlers/writes.handler';
import { runMcpTool } from '@server/mcp/tools/mcp-runtime';

@McpTools({ prefix: 'supplier_' })
export class SupplierMcpTools {
  constructor(private readonly projectsSuppliersService: ProjectsSuppliersService) {}

  @McpTool({
    title: '检索企业供应商档案库',
    description:
      '按编号、全称、简称或主营能力关键词检索当前用户可见的企业供应商档案及首要联系人信息，支持 status 过滤和 cursor 翻页。失败码：MCP_USER_REQUIRED、FORBIDDEN、INVALID_CURSOR。',
    inputSchema: SupplierSearchInput,
    outputSchema: SupplierSearchOutput,
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  })
  async search(
    input: Infer<typeof SupplierSearchInput>,
    ctx: McpContext,
  ): Promise<McpToolResult<typeof SupplierSearchOutput>> {
    return runMcpTool(() =>
      handleSupplierSearch(
        { listSuppliers: (actor) => this.projectsSuppliersService.listSuppliers(actor) },
        input,
        ctx,
      ),
    );
  }

  @McpTool({
    title: '新建或维护企业供应商档案',
    description:
      '不传 supplierId 时新建企业供应商（必填 code、name）；传入 supplierId 时更新编号、名称、简称、联系人、供货能力、备注或状态（必填 expectedLockVersion）。需要企业供应商维护权限。失败码：MCP_USER_REQUIRED、FORBIDDEN、CONFLICT、INVALID_INPUT。',
    inputSchema: SupplierSaveInput,
    outputSchema: SupplierSaveOutput,
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
  })
  async save(
    input: Infer<typeof SupplierSaveInput>,
    ctx: McpContext,
  ): Promise<McpToolResult<typeof SupplierSaveOutput>> {
    return runMcpTool(() =>
      handleSupplierSave(
        {
          createSupplier: (dto, actor) => this.projectsSuppliersService.createSupplier(dto, actor),
          updateSupplier: (sid, dto, actor) =>
            this.projectsSuppliersService.updateSupplier(sid, dto, actor),
        },
        input,
        ctx,
      ),
    );
  }

  @McpTool({
    title: '删除或归档供应商档案',
    description:
      '删除未被项目/报价/文件引用的供应商；若已有历史引用则自动安全转为 archived 归档状态。需要企业供应商维护权限。失败码：MCP_USER_REQUIRED、FORBIDDEN、NOT_FOUND。',
    inputSchema: SupplierDeleteInput,
    outputSchema: SupplierDeleteOutput,
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
  })
  async delete(
    input: Infer<typeof SupplierDeleteInput>,
    ctx: McpContext,
  ): Promise<McpToolResult<typeof SupplierDeleteOutput>> {
    return runMcpTool(() =>
      handleSupplierDelete(
        {
          deleteOrArchiveSupplier: (sid, actor) =>
            this.projectsSuppliersService.deleteOrArchiveSupplier(sid, actor),
        },
        input,
        ctx,
      ),
    );
  }
}

@McpTools({ prefix: 'item_' })
export class ItemMcpTools {
  constructor(private readonly itemsService: ItemsService) {}

  @McpTool({
    title: '查询项目设备需求清单与修订进度',
    description:
      '查询指定项目的设备需求条目（位号、名称、型号规格、数量、单位、工况、当前修订号与采购发询/报价进度），支持 keyword、itemKind、status、onlyUnquoted 筛选与 cursor 翻页。无看价权限成员不返回 progress 字段。失败码：MCP_USER_REQUIRED、NOT_FOUND、INVALID_CURSOR。',
    inputSchema: ItemSearchInput,
    outputSchema: ItemSearchOutput,
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  })
  async search(
    input: Infer<typeof ItemSearchInput>,
    ctx: McpContext,
  ): Promise<McpToolResult<typeof ItemSearchOutput>> {
    return runMcpTool(() =>
      handleItemSearch(
        { listItems: (pid, actor) => this.itemsService.listProjectItems(pid, actor) },
        input,
        ctx,
      ),
    );
  }

  @McpTool({
    title: '新增、修订或停启用项目设备需求条目',
    description:
      '新增设备、保存已有设备的最新需求修订，或通过 metadataOnly=true 仅调整位号/父项/分组/排序/启停状态（不涨修订号）。要求 editor/owner 写权限，更新已有设备须传 expectedLockVersion 与 idempotencyKey。失败码：MCP_USER_REQUIRED、FORBIDDEN、NOT_FOUND、CONFLICT、INVALID_INPUT。',
    inputSchema: ItemSaveRevisionInput,
    outputSchema: ItemSaveRevisionOutput,
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  })
  async save_revision(
    input: Infer<typeof ItemSaveRevisionInput>,
    ctx: McpContext,
  ): Promise<McpToolResult<typeof ItemSaveRevisionOutput>> {
    return runMcpTool(() =>
      handleItemSaveRevision(
        {
          saveItemRevision: (pid, dto, actor) =>
            this.itemsService.saveItemRevision(pid, dto, actor),
          updateItemMetadata: (pid, iid, dto, actor) =>
            this.itemsService.updateItemMetadata(pid, iid, dto, actor),
        },
        input,
        ctx,
      ),
    );
  }

  @McpTool({
    title: '批量导入对外标准设备清单（Excel 预检与批量提交）',
    description:
      'mode="preview" 解析标准 9 列对外设备清单 Excel（传 fileName 与 base64Content）并返回清洗预检行；mode="commit" 将确认后的设备行数组 rows 批量写入项目设备清单（自动维护主项/子项层级与幂等去重）。要求 editor/owner 写权限。失败码：MCP_USER_REQUIRED、FORBIDDEN、INVALID_INPUT。',
    inputSchema: ItemImportBatchInput,
    outputSchema: ItemImportBatchOutput,
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  })
  async import_batch(
    input: Infer<typeof ItemImportBatchInput>,
    ctx: McpContext,
  ): Promise<McpToolResult<typeof ItemImportBatchOutput>> {
    return runMcpTool(() =>
      handleItemImportBatch(
        {
          previewStandardExcel: (pid, fn, b64, actor) =>
            this.itemsService.previewStandardExcel(pid, fn, b64, actor),
          commitImportItems: (pid, dto, actor) =>
            this.itemsService.commitImportItems(pid, dto, actor),
          listProjectItems: (pid, actor) =>
            this.itemsService.listProjectItems(pid, actor),
        },
        input,
        ctx,
      ),
    );
  }
}

@McpTools({ prefix: 'package_' })
export class PackageMcpTools {
  constructor(private readonly packagingService: PackagingService) {}

  @McpTool({
    title: '查询项目分包方案与各分包设备列表',
    description:
      '返回指定项目的全部分包方案（package plans）以及每个分包的编号、名称、负责人、截止日期和包含的设备 UUID 列表。失败码：MCP_USER_REQUIRED、NOT_FOUND。',
    inputSchema: PackageListInput,
    outputSchema: PackageListOutput,
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  })
  async list(
    input: Infer<typeof PackageListInput>,
    ctx: McpContext,
  ): Promise<McpToolResult<typeof PackageListOutput>> {
    return runMcpTool(() =>
      handlePackageList(
        { listPlans: (pid, actor) => this.packagingService.listPlans(pid, actor) },
        input,
        ctx,
      ),
    );
  }

  @McpTool({
    title: '维护项目分包方案与分包（增改删）',
    description:
      '支持 action="create_plan" 新建分包方案、action="create_package" 新建分包并指定设备列表、action="update_items" 调整分包内设备、action="delete_package" 删除分包。要求 editor/owner 写权限。失败码：MCP_USER_REQUIRED、FORBIDDEN、NOT_FOUND、INVALID_INPUT。',
    inputSchema: PackageManageInput,
    outputSchema: PackageManageOutput,
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
  })
  async manage(
    input: Infer<typeof PackageManageInput>,
    ctx: McpContext,
  ): Promise<McpToolResult<typeof PackageManageOutput>> {
    return runMcpTool(() =>
      handlePackageManage(
        {
          createPlan: (pid, dto, actor) => this.packagingService.createPlan(pid, dto, actor),
          createPackage: (pid, dto, actor) => this.packagingService.createPackage(pid, dto, actor),
          updatePackageItems: (pid, pkId, dto, actor) =>
            this.packagingService.updatePackageItems(pid, pkId, dto, actor),
          deletePackage: (pid, pkId, actor) =>
            this.packagingService.deletePackage(pid, pkId, actor),
        },
        input,
        ctx,
      ),
    );
  }
}

@McpTools({ prefix: 'document_' })
export class DocumentMcpTools {
  constructor(private readonly documentsService: DocumentsService) {}

  @McpTool({
    title: '查询项目原件与附件清单',
    description:
      '列出指定项目中当前用户有权查看的文件原件及用途关联、SHA-256 摘要、是否含价和分页预览状态；支持按 supplierId、purpose（如 quote/tech_agreement）和文件名 keyword 过滤。无看价权限成员自动隔离含价原件。失败码：MCP_USER_REQUIRED、NOT_FOUND、INVALID_CURSOR。',
    inputSchema: DocumentListInput,
    outputSchema: DocumentListOutput,
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  })
  async list(
    input: Infer<typeof DocumentListInput>,
    ctx: McpContext,
  ): Promise<McpToolResult<typeof DocumentListOutput>> {
    return runMcpTool(() =>
      handleDocumentList(
        { listByProject: (pid, actor) => this.documentsService.listByProject(pid, actor) },
        input,
        ctx,
      ),
    );
  }

  @McpTool({
    title: '受控上传原件（含大文件分片）、核验 SHA-256 或写入分页预览 PDF',
    description:
      'kind="original" 支持内联 contentBase64（<=10 MiB）、大文件分片会话 uploadSessionId+chunkCount（先用 kind="stage_chunk" 逐片上传，最大支持 100 MiB）或对象存储路径 storagePath，服务端算真 SHA-256 并强制校验落盘；kind="review_preview" 真实解析 PDF 核验页数与原件摘要强一致后写入 review_previews。严格要求 editor/owner 写权限与看价权。失败码：MCP_USER_REQUIRED、FORBIDDEN、PRICE_ACCESS_DENIED、CONFLICT、INVALID_INPUT。',
    inputSchema: DocumentUploadControlledInput,
    outputSchema: DocumentUploadControlledOutput,
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  })
  async upload_controlled(
    input: Infer<typeof DocumentUploadControlledInput>,
    ctx: McpContext,
  ): Promise<McpToolResult<typeof DocumentUploadControlledOutput>> {
    return runMcpTool(() =>
      handleDocumentUploadControlled(
        {
          uploadAndRegisterDocument: (dto, actor) =>
            this.documentsService.uploadAndRegisterDocument(dto, actor),
          upsertReviewPreview: (pid, did, dto, actor) =>
            this.documentsService.upsertReviewPreview(pid, did, dto, actor),
          stageDocumentChunk: (dto, actor) =>
            this.documentsService.stageDocumentChunk(dto, actor),
        },
        input,
        ctx,
      ),
    );
  }

  @McpTool({
    title: '删除未锁定引用的误传原件',
    description:
      '删除指定文档原件（已被报价版本或往来正式引用的文件受底层保护不可误删）。要求对应写权限与看价权。失败码：MCP_USER_REQUIRED、FORBIDDEN、NOT_FOUND、CONFLICT。',
    inputSchema: DocumentDeleteInput,
    outputSchema: DocumentDeleteOutput,
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
  })
  async delete(
    input: Infer<typeof DocumentDeleteInput>,
    ctx: McpContext,
  ): Promise<McpToolResult<typeof DocumentDeleteOutput>> {
    return runMcpTool(() =>
      handleDocumentDelete(
        { deleteDocument: (did, actor) => this.documentsService.deleteDocument(did, actor) },
        input,
        ctx,
      ),
    );
  }
}
