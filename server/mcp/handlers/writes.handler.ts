import { scopeUpdatesSchema } from '@server/domain/sourcing-validation';
import { z } from 'zod';
import type { Infer, McpContext, McpToolResult } from '@lark-apaas/fullstack-nestjs-core';
import type {
  ClarificationAction,
  CorrespondenceDto,
  UndoSupplierUpdateRequest,
  DocumentDto,
  ProjectItemDto,
  PublishProposalVersionRequest,
  RecordCorrespondenceRequest,
  ResolveClarificationRequest,
  SaveItemRevisionRequest,
  StageDocumentChunkRequest,
  StageDocumentChunkResponse,
  UpdateItemMetadataRequest,
  UploadDocumentRequest,
  UpsertReviewPreviewRequest,
} from '@shared/api.interface';
import type { RequestActor } from '@server/common/utils/actor.util';
import { computePayloadHash } from '@server/domain';
import {
  buildQuotePreviewSummaryMarkdown,
  SimpleVerifiedQuoteSchema,
  type CompiledQuoteResult,
  type PreviewPreviousVersionContext,
} from '@server/domain/quote-compiler';
import type { OperationPreviewReceipt } from '@server/modules/documents-auth/operation-receipts.service';
import {
  McpDomainError,
  extractMcpCaller,
  mapServiceErrorToMcp,
} from '@server/mcp/mcp-context';

// ============================================================
// 1. item_save_revision（日常写工具 #1 — 强制版本锁与无损合并）
// ============================================================
export const ItemSaveRevisionInput = {
  projectId: z.string().uuid().describe('目标采购项目 UUID'),
  itemId: z.string().uuid().optional().describe('更新已有设备时传 itemId（同时必填 expectedLockVersion）；新增设备省略'),
  expectedLockVersion: z
    .number()
    .int()
    .min(1)
    .optional()
    .describe('更新已有设备时必填的乐观锁版本号，须与 item_search 返回一致'),
  itemCode: z.string().trim().min(1).max(64).optional().describe('设备位号/编号（新增必填；更新省略则继承原值）'),
  itemKind: z.enum(['demand', 'group']).optional().describe('条目类型：demand 设备需求、group 分组（更新省略则继承原值）'),
  itemRole: z.enum(['main', 'accessory']).optional().describe('设备角色：main 主项、accessory 配套（含组内共用配套）'),
  assemblyGroup: z.string().trim().max(120).nullable().optional().describe('所属机组/系统名称（如 407 锂辉石浮选；传 null 显式清空）'),
  parentId: z.string().uuid().nullable().optional().describe('配套子项所属主项 UUID（更新省略则继承原值；传 null 显式清空）'),
  categoryPath: z.string().trim().max(160).nullable().optional().describe('工段或分类路径（更新省略则继承原值）'),
  tags: z.array(z.string().trim().min(1).max(64)).max(50).optional().describe('设备标签数组（更新省略则继承原值）'),
  sortOrder: z.number().int().optional().describe('排序序号（更新省略则继承原值）'),
  status: z.enum(['active', 'inactive']).optional().describe('条目状态（更新省略则继承原值）'),
  name: z.string().trim().min(1).max(200).optional().describe('设备名称（新增必填；更新省略则继承原值）'),
  modelSpec: z.string().trim().max(400).nullable().optional().describe('型号规格（更新省略则继承原值）'),
  quantityRaw: z.string().trim().max(64).nullable().optional().describe('数量原文，如 2 台（更新省略则继承原值）'),
  quantityNum: z.string().trim().max(32).nullable().optional().describe('标准数值数量，如 2（更新省略则继承原值）'),
  unit: z.string().trim().max(32).nullable().optional().describe('计量单位，如 台、套（更新省略则继承原值）'),
  specs: z
    .array(z.record(z.string(), z.unknown()))
    .optional()
    .describe('结构化设计院技术参数数组（更新省略则自动无损继承原规格；传空数组 [] 表示显式清空）'),
  operatingConditions: z.string().trim().max(2000).nullable().optional().describe('工况与介质要求（更新省略则继承原值）'),
  sourceNote: z.string().trim().max(2000).nullable().optional().describe('设计院来源说明（更新省略则继承原值）'),
  changeReason: z.string().trim().max(500).nullable().optional().describe('本次修订说明'),
  documentLinks: z
    .array(
      z.object({
        documentId: z.string().uuid(),
        purposes: z.array(z.string().trim().min(1)).optional(),
      }),
    )
    .optional()
    .describe('关联需求原件附件（更新省略则自动无损继承原修订附件；传 [] 表示显式清空）'),
  metadataOnly: z
    .boolean()
    .optional()
    .describe('设为 true 时仅更新设备元数据（位号/父项/分类/标签/排序/启停状态），不产生新修订号；必须传 itemId 与 expectedLockVersion'),
  idempotencyKey: z.string().trim().min(1).max(128).describe('本次保存幂等键（新增与更新断线重试均原样复传）'),
};

export const ItemSaveRevisionOutput = {
  projectId: z.string(),
  itemId: z.string(),
  revisionId: z.string().nullable(),
  revisionNo: z.number().int().nullable(),
  replayed: z.boolean().describe('是否命中幂等重放'),
  status: z.string().nullable(),
};

export interface ItemSaveRevisionDeps {
  saveItemRevision(
    projectId: string,
    dto: SaveItemRevisionRequest,
    actor: RequestActor,
  ): Promise<{ itemId: string; revisionId: string; revisionNo: number; replayed: boolean }>;
  updateItemMetadata?(
    projectId: string,
    itemId: string,
    dto: UpdateItemMetadataRequest,
    actor: RequestActor,
  ): Promise<ProjectItemDto>;
}

export async function handleItemSaveRevision(
  deps: ItemSaveRevisionDeps,
  input: Infer<typeof ItemSaveRevisionInput>,
  ctx: McpContext,
): Promise<McpToolResult<typeof ItemSaveRevisionOutput>> {
  const caller = extractMcpCaller(ctx);
  if (input.metadataOnly) {
    if (!input.itemId || input.expectedLockVersion === undefined) {
      throw new McpDomainError(
        'metadataOnly=true 仅更新设备元数据时必须提供 itemId 与 expectedLockVersion',
        { code: 'INVALID_INPUT' },
      );
    }
    if (!deps.updateItemMetadata) {
      throw new McpDomainError('当前服务未注入 updateItemMetadata 能力', { code: 'INVALID_INPUT' });
    }
    try {
      const updated = await deps.updateItemMetadata(
        input.projectId,
        input.itemId,
        {
          expectedLockVersion: input.expectedLockVersion,
          ...(input.itemCode !== undefined ? { itemCode: input.itemCode } : {}),
          ...(input.parentId !== undefined ? { parentId: input.parentId } : {}),
          ...(input.itemKind !== undefined ? { itemKind: input.itemKind } : {}),
          ...(input.itemRole !== undefined ? { itemRole: input.itemRole } : {}),
          ...(input.assemblyGroup !== undefined ? { assemblyGroup: input.assemblyGroup } : {}),
          ...(input.categoryPath !== undefined ? { categoryPath: input.categoryPath } : {}),
          ...(input.tags !== undefined ? { tags: input.tags } : {}),
          ...(input.sortOrder !== undefined ? { sortOrder: input.sortOrder } : {}),
          ...(input.status !== undefined ? { status: input.status } : {}),
        },
        caller.actor,
      );
      return {
        structuredContent: {
          projectId: input.projectId,
          itemId: updated.id,
          revisionId: updated.currentRevisionId ?? null,
          revisionNo: updated.currentRevision?.revisionNo ?? null,
          replayed: false,
          status: updated.status,
        },
      };
    } catch (err: unknown) {
      mapServiceErrorToMcp(
        err,
        '更新设备元数据需要 editor/owner 写权限；若报锁冲突请先用 item_search 刷新',
      );
    }
  }
  if (input.itemId) {
    if (input.expectedLockVersion === undefined) {
      throw new McpDomainError(
        '更新已有设备修订时必须提供 expectedLockVersion，请先调用 item_search 获取当前 lockVersion',
        { code: 'INVALID_INPUT' },
      );
    }
  } else if (!input.itemCode?.trim() || !input.name?.trim()) {
    throw new McpDomainError('新增设备条目时必须提供 itemCode 与 name', {
      code: 'INVALID_INPUT',
    });
  }
  try {
    // 严格区分未提供字段（undefined）与显式清空字段，仅透传显式提供的字段，保证无损继承原规格/来源/附件
    const dto: Record<string, unknown> = {
      idempotencyKey: input.idempotencyKey,
      ...(input.itemId !== undefined ? { itemId: input.itemId } : {}),
      ...(input.expectedLockVersion !== undefined
        ? { expectedLockVersion: input.expectedLockVersion }
        : {}),
      ...(input.itemCode !== undefined ? { itemCode: input.itemCode } : {}),
      ...(input.itemKind !== undefined ? { itemKind: input.itemKind } : {}),
      ...(input.itemRole !== undefined ? { itemRole: input.itemRole } : {}),
      ...(input.assemblyGroup !== undefined ? { assemblyGroup: input.assemblyGroup } : {}),
      ...(input.parentId !== undefined ? { parentId: input.parentId } : {}),
      ...(input.categoryPath !== undefined ? { categoryPath: input.categoryPath } : {}),
      ...(input.tags !== undefined ? { tags: input.tags } : {}),
      ...(input.sortOrder !== undefined ? { sortOrder: input.sortOrder } : {}),
      ...(input.status !== undefined ? { status: input.status } : {}),
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.modelSpec !== undefined ? { modelSpec: input.modelSpec } : {}),
      ...(input.quantityRaw !== undefined ? { quantityRaw: input.quantityRaw } : {}),
      ...(input.quantityNum !== undefined ? { quantityNum: input.quantityNum } : {}),
      ...(input.unit !== undefined ? { unit: input.unit } : {}),
      ...(input.specs !== undefined ? { specs: input.specs } : {}),
      ...(input.operatingConditions !== undefined
        ? { operatingConditions: input.operatingConditions }
        : {}),
      ...(input.sourceNote !== undefined ? { sourceNote: input.sourceNote } : {}),
      ...(input.changeReason !== undefined ? { changeReason: input.changeReason } : {}),
      ...(input.documentLinks !== undefined ? { documentLinks: input.documentLinks } : {}),
    };
    const out = await deps.saveItemRevision(
      input.projectId,
      dto as unknown as SaveItemRevisionRequest,
      caller.actor,
    );
    return {
      structuredContent: {
        projectId: input.projectId,
        itemId: out.itemId,
        revisionId: out.revisionId,
        revisionNo: out.revisionNo,
        replayed: out.replayed,
        status: input.status ?? null,
      },
    };
  } catch (err: unknown) {
    mapServiceErrorToMcp(
      err,
      '编辑设备清单需要 editor/owner 写权限；更新已有设备须传 expectedLockVersion，若报锁冲突请先用 item_search 刷新或核对已锁数量',
    );
  }
}

// ============================================================
// 2. correspondence_record（日常写工具 #2）
// ============================================================
export const CorrespondenceRecordInput = {
  projectId: z.string().uuid().describe('目标采购项目 UUID'),
  invitationId: z.string().uuid().describe('供应商询价邀请 UUID'),
  action: z.enum(['record', 'undo']).default('record').describe('登记往来，或撤销未发布且未被引用的主动更新'),
  targetProposalId: z.string().uuid().optional().describe('主动更新绑定的方案 UUID'),
  basedOnScopeId: z.string().uuid().optional().describe('主动更新依据的已发范围 UUID'),
  expectedLockVersion: z.number().int().positive().optional().describe('主动更新、同批补件与撤销使用当前邀请锁版本'),
  targetCorrespondenceId: z.string().uuid().optional().describe('撤销的主动更新主来件 UUID'),
  undoReason: z.string().trim().min(1).max(1000).optional().describe('撤销原因，undo 必填'),
  direction: z.enum(['outbound', 'inbound']).optional().describe('往来方向：outbound 我方发出、inbound 厂家回传'),
  eventType: z
    .enum(['inbound_files', 'clarification_out', 'clarification_in', 'follow_up', 'supplier_update']).optional()
    .describe('往来事件类型'),
  channel: z.string().trim().max(40).optional().describe('沟通渠道，如 wechat、email、phone、portal'),
  summary: z.string().trim().min(1).max(1000).optional().describe('登记必填，简洁、清晰的正式工程往来摘要'),
  detailNote: z.string().trim().max(4000).optional().describe('补充详情说明'),
  occurredAt: z.string().trim().max(64).optional().describe('实际发生时间（ISO 字符串）'),
  requestId: z
    .string()
    .uuid()
    .nullish()
    .describe('双边回复对应真实发函 UUID，主动更新及其补件为 null'),
  supplementTo: z.string().uuid().optional().describe('补充附件归属的原收件记录 UUID'),
  documentLinks: z
    .array(
      z.object({
        documentId: z.string().uuid(),
        purposes: z.array(z.string().trim().min(1)).optional(),
      }),
    )
    .optional()
    .describe('关联已登记原件列表'),
  idempotencyKey: z.string().trim().min(1).max(128).describe('本次登记幂等键'),
};

export const CorrespondenceRecordOutput = {
  action: z.enum(['record', 'undo']),
  targetProposalId: z.string().nullable(),
  basedOnScopeId: z.string().nullable(),
  cancelledAt: z.string().nullable(),
  cancelledReason: z.string().nullable(),
  id: z.string(),
  projectId: z.string(),
  invitationId: z.string(),
  direction: z.string(),
  eventType: z.string(),
  deliveryStatus: z.string(),
  summary: z.string(),
  documentIds: z.array(z.string()),
  invitationLockVersion: z.number().int().nullable().describe('本次往来登记后邀请的最新锁版本（可直接供下一步提交使用）'),
  createdAt: z.string(),
};

export interface CorrespondenceRecordDeps {
  undoSupplierUpdate(
    projectId: string,
    invitationId: string,
    targetCorrespondenceId: string,
    dto: UndoSupplierUpdateRequest,
    actor: RequestActor,
  ): Promise<CorrespondenceDto>;
  recordCorrespondence(
    projectId: string,
    invitationId: string,
    dto: RecordCorrespondenceRequest,
    actor: RequestActor,
  ): Promise<CorrespondenceDto>;
}

export async function handleCorrespondenceRecord(
  deps: CorrespondenceRecordDeps,
  input: Infer<typeof CorrespondenceRecordInput>,
  ctx: McpContext,
): Promise<McpToolResult<typeof CorrespondenceRecordOutput>> {
  const caller = extractMcpCaller(ctx);
  try {
    const { projectId, invitationId, action = 'record', idempotencyKey, expectedLockVersion,
      targetCorrespondenceId, undoReason, direction, eventType, summary, ...fields } = input;
    let out: CorrespondenceDto;
    if (action === 'undo') {
      if (!targetCorrespondenceId || !expectedLockVersion || !undoReason?.trim()) {
        throw new McpDomainError('撤销须传 targetCorrespondenceId、expectedLockVersion 和 undoReason', { code: 'INVALID_INPUT' });
      }
      out = await deps.undoSupplierUpdate(projectId, invitationId, targetCorrespondenceId,
        { expectedLockVersion, idempotencyKey, undoReason }, caller.actor);
    } else {
      if (!direction || !eventType || !summary?.trim()) {
        throw new McpDomainError('登记须传 direction、eventType 和 summary', { code: 'INVALID_INPUT' });
      }
      out = await deps.recordCorrespondence(projectId, invitationId,
        { ...fields, direction, eventType, summary, expectedLockVersion, idempotencyKey }, caller.actor);
    }
    return {
      structuredContent: {
        action,
        targetProposalId: out.targetProposalId ?? null,
        basedOnScopeId: out.basedOnScopeId ?? null,
        cancelledAt: out.cancelledAt ?? null,
        cancelledReason: out.cancelReason ?? null,
        id: out.id,
        projectId: out.projectId,
        invitationId: out.invitationId,
        direction: out.direction,
        eventType: out.eventType,
        deliveryStatus: out.deliveryStatus,
        summary: out.summary,
        documentIds: out.documentIds ?? [],
        invitationLockVersion:
          typeof out.invitationLockVersion === 'number' ? out.invitationLockVersion : null,
        createdAt: out.createdAt,
      },
    };
  } catch (err: unknown) {
    mapServiceErrorToMcp(err, '登记询价往来需要 editor/owner 写权限与看价权');
  }
}

// ============================================================
// 3. review_note_save（日常写工具 #3）
// ============================================================
export const ReviewNoteSaveInput = {
  projectId: z.string().uuid().describe('目标采购项目 UUID'),
  command: z
    .record(z.string(), z.unknown())
    .describe(
      '评审工作台命令载荷（包含 action、invitationId、versionId、expectedLockVersion、idempotencyKey 等，支持新增带 scopeKind/kind/fieldId 的待办、edit_task 原位编辑未发待办、编辑摘录字段或忽略建议，具体结构与 POST /api/sourcing/projects/:projectId/review 相同）',
    ),
};

export const ReviewNoteSaveOutput = {
  projectId: z.string(),
  id: z.string().describe('本次评审命令保存或创建的目标记录 ID'),
};

export interface ReviewNoteSaveDeps {
  reviewCommand(
    projectId: string,
    actor: RequestActor,
    rawData: Record<string, unknown>,
  ): Promise<{ id: string }>;
}

export async function handleReviewNoteSave(
  deps: ReviewNoteSaveDeps,
  input: Infer<typeof ReviewNoteSaveInput>,
  ctx: McpContext,
): Promise<McpToolResult<typeof ReviewNoteSaveOutput>> {
  const caller = extractMcpCaller(ctx);
  try {
    const out = await deps.reviewCommand(input.projectId, caller.actor, input.command);
    return {
      structuredContent: {
        projectId: input.projectId,
        id: String(out?.id ?? ''),
      },
    };
  } catch (err: unknown) {
    mapServiceErrorToMcp(
      err,
      '保存评审待办或摘录需要 editor/owner 写权限与看价权；若锁版本冲突请刷新 inquiry_workspace',
    );
  }
}

// ============================================================
// 4. clarification_action（日常写工具 #4 — 与领域 validateClarificationActionInput 100% 对齐）
// ============================================================
export const ClarificationActionInput = {
  projectId: z.string().uuid().describe('目标采购项目 UUID'),
  action: z
    .enum(['send', 'reply', 'supplement', 'undo', 'end', 'verify', 'delete'])
    .describe(
      '澄清动作（严格对齐后端领域命令）：send 外发澄清、reply 登记厂家回复、supplement 补充附件、undo 撤销外发、end 结束跟进、verify 核验结案、delete 删除未发草稿',
    ),
  invitationId: z.string().uuid().describe('供应商询价邀请 UUID'),
  requestId: z
    .string()
    .uuid()
    .optional()
    .describe('对应外发往来记录 UUID（reply / supplement / undo / end 动作时传入）'),
  versionId: z
    .string()
    .uuid()
    .optional()
    .describe('多方案并存时为 send 动作中 newQuestions 显式锚定的当前有效报价版本 UUID（可选）'),
  expectedLockVersion: z.number().int().min(1).describe('询价邀请的乐观锁版本号（agreementLockVersion / lockVersion）'),
  idempotencyKey: z.string().trim().min(1).max(120).describe('本次操作幂等键'),
  channel: z
    .enum(['phone', 'wechat', 'letter'])
    .optional()
    .describe('三渠道之一：letter 正式澄清函（须附函件原件）、wechat 微信沟通（要点或附件至少其一）、phone 电话沟通（要点必填、附件选填）'),
  summary: z
    .string()
    .trim()
    .max(32000)
    .optional()
    .describe('外发摘要、沟通要点或核验结论（正式工程书面语；verify 动作必填）'),
  decision: z
    .enum(['satisfied', 'revise', 'accepted', 'mistake', 'pending'])
    .optional()
    .describe(
      '核验结论：reply 仅支持 pending（默认）或 satisfied；verify 必填且须为 satisfied / revise / accepted / mistake 之一',
    ),
  issues: z
    .array(
      z.object({
        id: z.string().uuid().describe('待办 UUID'),
        lockVersion: z.number().int().min(1).describe('该条待办的当前乐观锁版本（来自 review_tasks）'),
      }),
    )
    .max(300)
    .describe('涉及的待办及逐条乐观锁版本列表'),
  documentIds: z.array(z.string().uuid()).max(50).optional().describe('关联已登记附件 UUID 列表'),
  newQuestions: z
    .array(z.string().trim().min(1))
    .max(300)
    .optional()
    .describe('外发时随函新建的补充澄清问题列表'),
  scopeUpdates: scopeUpdatesSchema.optional().describe('仅外发变更时逐项指定本厂已询设备及当前修订，省略数量则保留本厂原询价数量'),
};

export const ClarificationActionOutput = {
  projectId: z.string(),
  action: z.string(),
  id: z.string().describe('后端命令返回的往来或待办记录 ID'),
};

export interface ClarificationActionDeps {
  letterCommand(
    projectId: string,
    actor: RequestActor,
    rawData: ClarificationAction,
  ): Promise<{ id: string }>;
}

export async function handleClarificationAction(
  deps: ClarificationActionDeps,
  input: Infer<typeof ClarificationActionInput>,
  ctx: McpContext,
): Promise<McpToolResult<typeof ClarificationActionOutput>> {
  const caller = extractMcpCaller(ctx);
  try {
    const payload: ClarificationAction = {
      action: input.action,
      invitationId: input.invitationId,
      ...(input.requestId !== undefined ? { requestId: input.requestId } : {}),
      ...(input.versionId !== undefined ? { versionId: input.versionId } : {}),
      expectedLockVersion: input.expectedLockVersion,
      idempotencyKey: input.idempotencyKey,
      ...(input.channel !== undefined ? { channel: input.channel } : {}),
      summary: input.summary ?? '',
      ...(input.decision !== undefined ? { decision: input.decision } : {}),
      issues: input.issues.map((q) => ({ id: q.id, lockVersion: q.lockVersion })),
      ...(input.documentIds !== undefined ? { documentIds: input.documentIds } : {}),
      ...(input.newQuestions !== undefined ? { newQuestions: input.newQuestions } : {}),
      ...(input.scopeUpdates ? { scopeUpdates: input.scopeUpdates } : {}),
    };
    const out = await deps.letterCommand(input.projectId, caller.actor, payload);
    return {
      structuredContent: {
        projectId: input.projectId,
        action: input.action,
        id: String(out?.id ?? ''),
      },
    };
  } catch (err: unknown) {
    mapServiceErrorToMcp(
      err,
      '执行澄清动作需要 editor/owner 写权限与看价权；请按 send/reply/supplement/undo/end/verify/delete 与 letter/wechat/phone 及逐条 issues[].lockVersion 提交',
    );
  }
}

// ============================================================
// 5. clarification_resolve（日常写工具 #5 — 独立/设计院/内部待办闭环）
// ============================================================
export const ClarificationResolveInput = {
  projectId: z.string().uuid().describe('目标采购项目 UUID'),
  clarificationId: z.string().uuid().describe('目标澄清待办 UUID'),
  expectedLockVersion: z.number().int().min(1).describe('待办乐观锁版本（可从 review_tasks 获取）'),
  status: z
    .enum(['open', 'sent', 'replied_pending_verify', 'resolved', 'accepted_deviation'])
    .describe('更新后的状态'),
  outboundSummary: z.string().trim().max(2000).optional().describe('外发内容摘要'),
  supplierReplySummary: z.string().trim().max(2000).optional().describe('厂家或设计院回复摘要'),
  resolutionNote: z.string().trim().max(2000).optional().describe('核验结论或接受差异限制说明'),
};

export const ClarificationResolveOutput = {
  projectId: z.string(),
  clarificationId: z.string(),
  status: z.string(),
};

export interface ClarificationResolveDeps {
  resolveClarification(
    projectId: string,
    clarificationId: string,
    dto: ResolveClarificationRequest,
    actor: RequestActor,
  ): Promise<{ clarificationId: string; status: string }>;
}

export async function handleClarificationResolve(
  deps: ClarificationResolveDeps,
  input: Infer<typeof ClarificationResolveInput>,
  ctx: McpContext,
): Promise<McpToolResult<typeof ClarificationResolveOutput>> {
  const caller = extractMcpCaller(ctx);
  try {
    const out = await deps.resolveClarification(
      input.projectId,
      input.clarificationId,
      {
        expectedLockVersion: input.expectedLockVersion,
        status: input.status,
        outboundSummary: input.outboundSummary,
        supplierReplySummary: input.supplierReplySummary,
        resolutionNote: input.resolutionNote,
      },
      caller.actor,
    );
    return {
      structuredContent: {
        projectId: input.projectId,
        clarificationId: out.clarificationId,
        status: out.status,
      },
    };
  } catch (err: unknown) {
    mapServiceErrorToMcp(
      err,
      '更新待办状态需要 editor/owner 写权限与看价权；若锁冲突请先用 review_tasks 刷新 lockVersion',
    );
  }
}

// ============================================================
// 6. document_upload_controlled（专业入库工具 #1 — 受控原件上传与分页 PDF 写入）
// ============================================================
export const DocumentUploadControlledInput = {
  kind: z
    .enum(['original', 'review_preview', 'stage_chunk'])
    .describe('上传类型：original 受控原件上传（服务端算真实 SHA-256）、review_preview 原件分页 PDF 预览写入、stage_chunk 大文件（>10 MiB）分片暂存'),
  projectId: z.string().uuid().describe('目标采购项目 UUID'),
  supplierId: z.string().uuid().optional().describe('original 模式下关联的供应商 UUID'),
  documentId: z.string().uuid().optional().describe('review_preview 模式下目标原件 UUID'),
  fileName: z.string().trim().min(1).max(300).optional().describe('original 模式下的原件文件名'),
  fileExt: z.string().trim().max(32).optional().describe('original 模式下的扩展名（如 pdf/xlsx/docx）'),
  containsPrice: z
    .boolean()
    .optional()
    .describe('original/stage_chunk 模式是否受价格权限保护；凡挂到供应商名下（传 supplierId）的文件一律强制为 true，省略时项目级受控上传默认 true'),
  expectedSha256: z
    .string()
    .trim()
    .optional()
    .describe('original/stage_chunk 模式下预期 64 位 SHA-256，与真实字节不符将硬拒绝'),
  uploadRequestId: z.string().trim().max(128).optional().describe('original 模式上传幂等键'),
  contentBase64: z
    .string()
    .min(1)
    .optional()
    .describe('original 或 stage_chunk 模式的内联 Base64 字节（单次上限 10 MiB；>10 MiB 文件请先用 stage_chunk 分片再传 uploadSessionId+chunkCount）'),
  storagePath: z
    .string()
    .trim()
    .min(1)
    .max(1000)
    .optional()
    .describe('>10 MiB 大文件上传对象存储后的路径（服务端将真实下载回读字节并校验 SHA-256）'),
  bucketId: z.string().trim().max(160).optional().describe('对象存储桶 ID（与 storagePath 配合，可选）'),
  uploadSessionId: z
    .string()
    .trim()
    .min(8)
    .max(64)
    .optional()
    .describe('大文件分片上传会话 ID（8~64 位字母数字下划线短横线；stage_chunk 必填，original/review_preview 合并分片时必填）'),
  chunkIndex: z.number().int().min(0).max(19).optional().describe('stage_chunk 模式下的当前分片序号（从 0 开始）'),
  totalChunks: z.number().int().min(1).max(20).optional().describe('stage_chunk 模式下的分片总片数（1~20）'),
  chunkCount: z.number().int().min(1).max(20).optional().describe('original/review_preview 合并分片时的总片数（与 uploadSessionId 配合）'),
  sourceSha256: z.string().trim().optional().describe('review_preview 模式的原件 64 位 SHA-256'),
  pageCount: z.number().int().min(1).max(5000).optional().describe('review_preview 模式的分页总页数（服务端会真实解析 PDF 核验页数一致）'),
  pdfBase64: z
    .string()
    .min(16)
    .optional()
    .describe('review_preview 模式的内联 Base64 PDF 字节（原始字节上限 10 MiB；更大 PDF 可改传 uploadSessionId+chunkCount 或 storagePath）'),
  notes: z.string().trim().max(1000).optional().describe('备注'),
};

export const DocumentUploadControlledOutput = {
  kind: z.enum(['original', 'review_preview', 'stage_chunk']),
  documentId: z.string().nullable(),
  contentSha256: z.string().nullable(),
  containsPrice: z.boolean().nullable(),
  fileSize: z.number().int().nullable(),
  storagePath: z.string().nullable(),
  previewId: z.string().nullable(),
  pageCount: z.number().int().nullable(),
  uploadSessionId: z.string().nullable(),
  chunkIndex: z.number().int().nullable(),
  totalChunks: z.number().int().nullable(),
};

export interface DocumentUploadControlledDeps {
  uploadAndRegisterDocument(dto: UploadDocumentRequest, actor: RequestActor): Promise<DocumentDto>;
  upsertReviewPreview(
    projectId: string,
    documentId: string,
    dto: UpsertReviewPreviewRequest,
    actor: RequestActor,
  ): Promise<{ id: string; documentId: string; sourceSha256: string; pageCount: number }>;
  stageDocumentChunk?(
    dto: StageDocumentChunkRequest,
    actor: RequestActor,
  ): Promise<StageDocumentChunkResponse>;
}

export async function handleDocumentUploadControlled(
  deps: DocumentUploadControlledDeps,
  input: Infer<typeof DocumentUploadControlledInput>,
  ctx: McpContext,
): Promise<McpToolResult<typeof DocumentUploadControlledOutput>> {
  const caller = extractMcpCaller(ctx);
  try {
    if (input.kind === 'stage_chunk') {
      if (
        !input.uploadSessionId ||
        input.chunkIndex === undefined ||
        input.totalChunks === undefined ||
        !input.contentBase64
      ) {
        throw new McpDomainError(
          'stage_chunk 模式必须提供 uploadSessionId、chunkIndex、totalChunks 与 contentBase64',
          { code: 'INVALID_INPUT' },
        );
      }
      if (!deps.stageDocumentChunk) {
        throw new McpDomainError('当前服务未注入分片暂存能力', { code: 'INVALID_INPUT' });
      }
      const staged = await deps.stageDocumentChunk(
        {
          projectId: input.projectId,
          uploadSessionId: input.uploadSessionId,
          chunkIndex: input.chunkIndex,
          totalChunks: input.totalChunks,
          contentBase64: input.contentBase64,
          expectedSha256: input.expectedSha256,
          containsPrice: input.containsPrice,
        },
        caller.actor,
      );
      return {
        structuredContent: {
          kind: 'stage_chunk',
          documentId: null,
          contentSha256: staged.chunkSha256,
          containsPrice: input.containsPrice ?? true,
          fileSize: staged.chunkSize,
          storagePath: staged.storagePath,
          previewId: null,
          pageCount: null,
          uploadSessionId: staged.uploadSessionId,
          chunkIndex: staged.chunkIndex,
          totalChunks: staged.totalChunks,
        },
      };
    }

    if (input.kind === 'review_preview') {
      const hasChunkRef = Boolean(input.uploadSessionId && input.chunkCount);
      if (
        !input.documentId ||
        !input.sourceSha256 ||
        !input.pageCount ||
        (!input.pdfBase64 && !input.storagePath && !hasChunkRef)
      ) {
        throw new McpDomainError(
          'review_preview 模式必须提供 documentId、sourceSha256、pageCount 与 pdfBase64（或 uploadSessionId+chunkCount / storagePath）',
          { code: 'INVALID_INPUT' },
        );
      }
      const saved = await deps.upsertReviewPreview(
        input.projectId,
        input.documentId,
        {
          sourceSha256: input.sourceSha256,
          pageCount: input.pageCount,
          ...(input.pdfBase64 ? { pdfBase64: input.pdfBase64 } : {}),
          ...(input.storagePath ? { storagePath: input.storagePath } : {}),
          ...(input.bucketId ? { bucketId: input.bucketId } : {}),
          ...(input.uploadSessionId ? { uploadSessionId: input.uploadSessionId } : {}),
          ...(input.chunkCount !== undefined ? { chunkCount: input.chunkCount } : {}),
        },
        caller.actor,
      );
      return {
        structuredContent: {
          kind: 'review_preview',
          documentId: saved.documentId,
          contentSha256: saved.sourceSha256,
          containsPrice: null,
          fileSize: null,
          storagePath: input.storagePath ?? null,
          previewId: saved.id,
          pageCount: saved.pageCount,
          uploadSessionId: input.uploadSessionId ?? null,
          chunkIndex: null,
          totalChunks: input.chunkCount ?? null,
        },
      };
    }

    const hasChunkRef = Boolean(input.uploadSessionId && input.chunkCount);
    if (!input.fileName || (!input.contentBase64 && !input.storagePath && !hasChunkRef)) {
      throw new McpDomainError(
        'original 模式必须提供 fileName 与 contentBase64（或 uploadSessionId+chunkCount / storagePath）',
        { code: 'INVALID_INPUT' },
      );
    }
    const doc = await deps.uploadAndRegisterDocument(
      {
        projectId: input.projectId,
        docScope: 'project',
        supplierId: input.supplierId,
        fileName: input.fileName,
        fileExt: input.fileExt,
        containsPrice: input.supplierId ? true : input.containsPrice,
        expectedSha256: input.expectedSha256,
        uploadRequestId: input.uploadRequestId,
        ...(input.contentBase64 ? { contentBase64: input.contentBase64 } : {}),
        ...(input.storagePath ? { storagePath: input.storagePath } : {}),
        ...(input.bucketId ? { bucketId: input.bucketId } : {}),
        ...(input.uploadSessionId ? { uploadSessionId: input.uploadSessionId } : {}),
        ...(input.chunkCount !== undefined ? { chunkCount: input.chunkCount } : {}),
        notes: input.notes,
      },
      caller.actor,
    );
    return {
      structuredContent: {
        kind: 'original',
        documentId: doc.id,
        contentSha256: doc.contentSha256 ?? null,
        containsPrice: doc.containsPrice,
        fileSize: doc.fileSize ?? null,
        storagePath: doc.storagePath ?? null,
        previewId: null,
        pageCount: null,
        uploadSessionId: input.uploadSessionId ?? null,
        chunkIndex: null,
        totalChunks: input.chunkCount ?? null,
      },
    };
  } catch (err: unknown) {
    mapServiceErrorToMcp(
      err,
      '受控上传原件与分页副本需要 editor/owner 写权限与看价权，且对象存储须落盘成功、内容摘要与真实字节及 PDF 页数完全一致',
    );
  }
}

// ============================================================
// 7. quote_register_original（专业入库工具 #2 — 不可变原始抄录底稿登记）
// ============================================================
export const QuoteRegisterOriginalInput = {
  projectId: z.string().uuid().describe('目标采购项目 UUID'),
  proposalId: z.string().uuid().describe('供应商报价方案 UUID'),
  original: z
    .record(z.string(), z.unknown())
    .describe(
      '离线算术核验（一步算账 direct 或双件交叉核对）通过的原始逐行抄录对象（含 documentId、sha256、currency、minorUnit、segments、rows、totalMinor；可直接取统一「审定交接包」的 original 字段）',
    ),
};

export const QuoteRegisterOriginalOutput = {
  projectId: z.string(),
  proposalId: z.string(),
  registered: z.boolean(),
  rowCount: z.number().int(),
};

export interface QuoteRegisterOriginalDeps {
  registerOriginal(
    projectId: string,
    proposalId: string,
    input: unknown,
    actor: RequestActor,
  ): Promise<{ registered: boolean; rows: number }>;
}

export async function handleQuoteRegisterOriginal(
  deps: QuoteRegisterOriginalDeps,
  input: Infer<typeof QuoteRegisterOriginalInput>,
  ctx: McpContext,
): Promise<McpToolResult<typeof QuoteRegisterOriginalOutput>> {
  const caller = extractMcpCaller(ctx);
  try {
    const out = await deps.registerOriginal(
      input.projectId,
      input.proposalId,
      input.original,
      caller.actor,
    );
    return {
      structuredContent: {
        projectId: input.projectId,
        proposalId: input.proposalId,
        registered: out.registered,
        rowCount: out.rows,
      },
    };
  } catch (err: unknown) {
    mapServiceErrorToMcp(
      err,
      '登记原始底稿前须先确保含价原件已以真实 SHA-256 挂载到该邀请的来件往来，且具备写权限与看价权',
    );
  }
}

// ============================================================
// 8. quote_publish_verified（专业入库工具 #3 — 消费统一「审定交接包」的预演/提交双阶段报价发布）
// ============================================================
export const QuotePublishVerifiedInput = {
  projectId: z.string().uuid().describe('目标采购项目 UUID'),
  proposalId: z
    .string()
    .uuid()
    .optional()
    .describe('供应商报价方案 UUID；首报（v1，尚无方案）须先调用一次 proposal_create 建立 S1 主方案并传入；后续换版（v2+，仅 1 个活跃主方案 S1）可省略并传 invitationId 只读复用，多平行方案须显式指定'),
  invitationId: z
    .string()
    .uuid()
    .optional()
    .describe('当后续换版（v2+）省略 proposalId 时用于定位邀请并只读复用唯一活跃主方案 S1（绝不隐式建方案）'),
  mode: z
    .enum(['preview', 'commit'])
    .describe('执行阶段：preview 运行零写库回滚预演并签发 previewToken；commit 在人工确认后携原 previewToken 与一致载荷落库（若原件底稿 quote_original 尚未登记将在同事务内自动原子登记）'),
  previewToken: z
    .string()
    .trim()
    .optional()
    .describe('mode=commit 时必填，来自 preview 阶段服务端签发的确认凭证（prv_...）'),
  idempotencyKey: z
    .string()
    .trim()
    .min(1)
    .max(128)
    .optional()
    .describe('mode=commit 时的提交幂等键（断线超时可先查 operation_status 或原样重放）'),
  quote: SimpleVerifiedQuoteSchema.optional().describe(
    '【推荐主轨】简明强类型审定报价事实对象（由服务端自动补齐锁版本、发函设备映射、数量/单位硬核对、底层 checks 合成并直接生成人话预演核对单；与旧版 handoffPackage 二选一）',
  ),
  handoffPackage: z
    .record(z.string(), z.unknown())
    .optional()
    .describe(
      '兼容旧版：统一「审定交接包」或完整 PublishProposalVersionRequest 对象（新流程请优先使用强类型 quote 字段）',
    ),
};

export const QuotePublishVerifiedOutput = {
  previousVersionId: z.string().nullable(),
  triggerType: z.string().nullable(),
  recordChangeNote: z.string().nullable(),
  originalStatus: z.enum(['registered', 'unregistered']).nullable(),
  receivedDocCount: z.number().int().nullable(),
  carriedDocCount: z.number().int().nullable(),
  mode: z.enum(['preview', 'commit']),
  projectId: z.string(),
  proposalId: z.string(),
  previewToken: z.string().nullable().describe('preview 阶段签发的服务端确认凭证，供 commit 阶段强绑定提交'),
  payloadHash: z.string().nullable(),
  expiresAt: z.string().nullable(),
  versionId: z.string().nullable(),
  supplierVersionNo: z.number().int(),
  entryRevision: z.number().int(),
  lineCount: z.number().int(),
  replayed: z.boolean(),
  issueTaskCount: z.number().int(),
  previewSummaryMarkdown: z
    .string()
    .nullable()
    .describe('preview 阶段服务端确定性生成的人话核对单，供直接原样呈报采购员确认'),
  hint: z.string().nullable(),
};

export interface QuotePublishVerifiedDeps {
  resolveActiveProposal?(
    projectId: string,
    invitationId: string,
    actor: RequestActor,
  ): Promise<{ id: string }>;
  resolveOrCreateDefaultProposal?(
    projectId: string,
    invitationId: string,
    actor: RequestActor,
  ): Promise<{ id: string }>;
  compileSimpleQuoteForMcp?(
    projectId: string,
    proposalId: string,
    quoteInput: unknown,
    actor: RequestActor,
  ): Promise<{
    compiled: CompiledQuoteResult;
    supplierName: string;
    roundNo: number;
    proposalCode: string;
    documentNames: Map<string, string>;
    previousVersionForPreview?: PreviewPreviousVersionContext | null;
  }>;
  publishVersion(
    projectId: string,
    proposalId: string,
    dto: PublishProposalVersionRequest,
    actor: RequestActor,
    atomicPreview?: {
      previewToken: string;
      operationType: string;
      payloadHash: string;
      commitIdempotencyKey: string;
    },
  ): Promise<{
    preview?: boolean;
    originalStatus?: 'registered' | 'unregistered';
    documentOrigins?: { origin: 'received' | 'carried' }[];
    issueTasks?: Record<string, string>;
    versionId: string;
    supplierVersionNo: number;
    entryRevision: number;
    lineCount: number;
    replayed: boolean;
  }>;
  createPreview(params: {
    projectId: string;
    operationType: string;
    actor: RequestActor;
    canonicalPayload: unknown;
    summary: Record<string, unknown>;
    requirePrice?: boolean;
    ttlSeconds?: number;
  }): Promise<OperationPreviewReceipt>;
}

export const HANDOFF_PACKAGE_SCHEMA_VERSION = 'v2.5';

/** 从统一「审定交接包」或直接 PublishProposalVersionRequest 规范提取发布载荷，并强制校验版本、外层项目/方案身份与原表一致性 */
export function unwrapHandoffPublishPayload(
  raw: Record<string, unknown>,
  expectedContext?: { projectId?: string; proposalId?: string },
): { dtoBase: PublishProposalVersionRequest; canonicalForHash: Record<string, unknown> } {
  const isWrappedPackage =
    (raw.payload && typeof raw.payload === 'object' && !Array.isArray(raw.payload)) ||
    raw.schemaVersion !== undefined;
  if (isWrappedPackage) {
    if (raw.schemaVersion !== HANDOFF_PACKAGE_SCHEMA_VERSION) {
      throw new McpDomainError(
        `审定交接包 schemaVersion 无效（须为 "${HANDOFF_PACKAGE_SCHEMA_VERSION}"），拒绝入库`,
        { code: 'INVALID_INPUT' },
      );
    }
    if (!raw.payload || typeof raw.payload !== 'object' || Array.isArray(raw.payload)) {
      throw new McpDomainError('审定交接包缺少 payload 对象', { code: 'INVALID_INPUT' });
    }
    if (
      expectedContext?.projectId &&
      raw.projectId !== undefined &&
      raw.projectId !== expectedContext.projectId
    ) {
      throw new McpDomainError('审定交接包外层 projectId 与当前目标项目不一致，拒绝跨项目提交', {
        code: 'INVALID_INPUT',
      });
    }
    if (
      expectedContext?.proposalId &&
      raw.proposalId !== undefined &&
      raw.proposalId !== expectedContext.proposalId
    ) {
      throw new McpDomainError('审定交接包外层 proposalId 与当前目标报价方案不一致，拒绝串方案提交', {
        code: 'INVALID_INPUT',
      });
    }
  }
  const inner = isWrappedPackage ? (raw.payload as Record<string, unknown>) : raw;
  if (
    expectedContext?.projectId &&
    inner.projectId !== undefined &&
    inner.projectId !== expectedContext.projectId
  ) {
    throw new McpDomainError('发布载荷中的 projectId 与目标项目不一致', {
      code: 'INVALID_INPUT',
    });
  }
  if (
    expectedContext?.proposalId &&
    inner.proposalId !== undefined &&
    inner.proposalId !== expectedContext.proposalId
  ) {
    throw new McpDomainError('发布载荷中的 proposalId 与目标报价方案不一致', {
      code: 'INVALID_INPUT',
    });
  }
  if (isWrappedPackage && raw.original !== undefined && inner.original !== undefined) {
    if (computePayloadHash(raw.original) !== computePayloadHash(inner.original)) {
      throw new McpDomainError('审定交接包外层 original 与 payload.original 内容不一致，拒绝提交', {
        code: 'INVALID_INPUT',
      });
    }
  }
  const merged: Record<string, unknown> = {
    ...inner,
    ...(isWrappedPackage && raw.original && !inner.original ? { original: raw.original } : {}),
  };
  const canonicalForHash: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(merged)) {
    if (k === 'previewReceipt' || k === 'idempotencyKey' || k === 'payloadHash') continue;
    canonicalForHash[k] = v;
  }
  return {
    dtoBase: merged as unknown as PublishProposalVersionRequest,
    canonicalForHash,
  };
}

export async function handleQuotePublishVerified(
  deps: QuotePublishVerifiedDeps,
  input: Infer<typeof QuotePublishVerifiedInput>,
  ctx: McpContext,
): Promise<McpToolResult<typeof QuotePublishVerifiedOutput>> {
  const caller = extractMcpCaller(ctx);
  if (!input.quote && !input.handoffPackage) {
    throw new McpDomainError('必须提供 quote（推荐强类型审定对象）或 handoffPackage 之一', {
      code: 'INVALID_INPUT',
    });
  }
  let targetProposalId = input.proposalId;
  if (!targetProposalId) {
    const rawPkg = input.handoffPackage;
    const inferredInvId =
      input.invitationId ??
      input.quote?.invitationId ??
      (typeof rawPkg?.invitationId === 'string' ? rawPkg.invitationId : undefined);
    const inferredPropId =
      typeof rawPkg?.proposalId === 'string'
        ? rawPkg.proposalId
        : rawPkg?.payload &&
            typeof rawPkg.payload === 'object' &&
            typeof (rawPkg.payload as Record<string, unknown>).proposalId === 'string'
          ? String((rawPkg.payload as Record<string, unknown>).proposalId)
          : undefined;
    const resolveProposal = deps.resolveActiveProposal
      ? deps.resolveActiveProposal.bind(deps)
      : deps.resolveOrCreateDefaultProposal?.bind(deps);
    if (inferredPropId) {
      targetProposalId = inferredPropId;
    } else if (inferredInvId && resolveProposal) {
      try {
        const prop = await resolveProposal(
          input.projectId,
          inferredInvId,
          caller.actor,
        );
        targetProposalId = prop.id;
      } catch (err: unknown) {
        mapServiceErrorToMcp(
          err,
          '未定位到唯一活跃报价方案：首报（v1，尚无方案）请先调用 proposal_create 建立 S1 主方案；多平行方案请显式传入 proposalId',
        );
      }
    } else {
      throw new McpDomainError(
        '必须传入 proposalId（首报请先调用 proposal_create 建立 S1 主方案），或后续换版传入 invitationId 自动复用唯一活跃方案 S1',
        { code: 'INVALID_INPUT' },
      );
    }
  }
  let dtoBase: PublishProposalVersionRequest;
  let canonicalForHash: Record<string, unknown>;
  let compiledMeta:
    | {
        stats: CompiledQuoteResult['stats'];
        supplierName: string;
        roundNo: number;
        proposalCode: string;
        documentNames: Map<string, string>;
        previousVersionForPreview?: PreviewPreviousVersionContext | null;
      }
    | undefined;

  if (input.quote) {
    if (!deps.compileSimpleQuoteForMcp) {
      throw new McpDomainError('当前服务端未注册 quote 直编依赖', { code: 'INVALID_INPUT' });
    }
    try {
      const res = await deps.compileSimpleQuoteForMcp(
        input.projectId,
        targetProposalId,
        input.quote,
        caller.actor,
      );
      dtoBase = res.compiled.dto;
      const cleanForHash: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(dtoBase as unknown as Record<string, unknown>)) {
        if (k === 'previewReceipt' || k === 'idempotencyKey' || k === 'payloadHash') continue;
        cleanForHash[k] = v;
      }
      canonicalForHash = cleanForHash;
      compiledMeta = {
        stats: res.compiled.stats,
        supplierName: res.supplierName,
        roundNo: res.roundNo,
        proposalCode: res.proposalCode,
        documentNames: res.documentNames,
        previousVersionForPreview: res.previousVersionForPreview ?? null,
      };
    } catch (err: unknown) {
      mapServiceErrorToMcp(err, '报价审定数据校验失败，请核对设备编号、发函数量与原件摘录');
    }
  } else {
    const unwrapped = unwrapHandoffPublishPayload(input.handoffPackage!, {
      projectId: input.projectId,
      proposalId: targetProposalId,
    });
    dtoBase = unwrapped.dtoBase;
    canonicalForHash = unwrapped.canonicalForHash;
  }
  const canonicalEnvelope = { proposalId: targetProposalId, payload: canonicalForHash };
  const lifecycle = (result: Awaited<ReturnType<QuotePublishVerifiedDeps['publishVersion']>>) => ({
    // 更正的基准记录不是该对外版的前版，不能用它冒充 previousVersionId。
    previousVersionId: dtoBase.publishMode === 'internal_revision' ? null : dtoBase.expectedPreviousVersionId ?? null,
    triggerType: dtoBase.triggerType ?? null,
    recordChangeNote: dtoBase.recordChangeNote ?? null,
    originalStatus: result.originalStatus ?? null,
    receivedDocCount: result.documentOrigins?.filter((d) => d.origin === 'received').length ?? null,
    carriedDocCount: result.documentOrigins?.filter((d) => d.origin === 'carried').length ?? null,
  });

  try {
    if (input.mode === 'preview') {
      const dryRun = await deps.publishVersion(
        input.projectId,
        targetProposalId,
        {
          ...dtoBase,
          previewReceipt: true,
        },
        caller.actor,
      );
      const issueCount = dryRun.issueTasks ? Object.keys(dryRun.issueTasks).length : 0;
      const receipt = await deps.createPreview({
        projectId: input.projectId,
        operationType: 'quote_publish_verified',
        actor: caller.actor,
        canonicalPayload: canonicalEnvelope,
        summary: {
          proposalId: targetProposalId,
          supplierVersionNo: dryRun.supplierVersionNo,
          entryRevision: dryRun.entryRevision,
          lineCount: dryRun.lineCount,
          issueTaskCount: issueCount,
        },
        requirePrice: true,
      });
      const lc = lifecycle(dryRun);
      const previewSummaryMarkdown = buildQuotePreviewSummaryMarkdown({
        supplierName: compiledMeta?.supplierName ?? '供应商',
        roundNo: compiledMeta?.roundNo ?? 1,
        proposalCode: compiledMeta?.proposalCode ?? 'S1',
        supplierVersionNo: dryRun.supplierVersionNo,
        entryRevision: dryRun.entryRevision,
        dto: dtoBase,
        stats: compiledMeta?.stats,
        originalStatus: lc.originalStatus,
        receivedDocCount: lc.receivedDocCount,
        carriedDocCount: lc.carriedDocCount,
        documentNames: compiledMeta?.documentNames,
        previousVersion: compiledMeta?.previousVersionForPreview ?? null,
      });
      return {
        structuredContent: {
          ...lc,
          mode: 'preview',
          projectId: input.projectId,
          proposalId: targetProposalId,
          previewToken: receipt.previewToken,
          payloadHash: receipt.payloadHash,
          expiresAt: receipt.expiresAt,
          versionId: null,
          supplierVersionNo: dryRun.supplierVersionNo,
          entryRevision: dryRun.entryRevision,
          lineCount: dryRun.lineCount,
          replayed: false,
          issueTaskCount: issueCount,
          previewSummaryMarkdown,
          hint: '预演已通过并回滚，未写入正式数据；请将 previewSummaryMarkdown 原样呈报采购员确认后，原样携 previewToken 与 idempotencyKey 执行 mode="commit"',
        },
      };
    }

    // commit 阶段：单事务原子锁凭证 → 自动登记原表(若未登记) → 核验本人/摘要/有效期 → 发布报价 → 消费凭证
    if (!input.previewToken?.trim() || !input.idempotencyKey?.trim()) {
      throw new McpDomainError(
        '正式发布报价（mode="commit"）必须先执行预演并传入 previewToken 与 idempotencyKey',
        { code: 'PREVIEW_REQUIRED' },
      );
    }
    const payloadHash = computePayloadHash(canonicalEnvelope);
    const committed = await deps.publishVersion(
      input.projectId,
      targetProposalId,
      {
        ...dtoBase,
        previewReceipt: false,
        idempotencyKey: input.idempotencyKey,
      },
      caller.actor,
      {
        previewToken: input.previewToken,
        operationType: 'quote_publish_verified',
        payloadHash,
        commitIdempotencyKey: input.idempotencyKey,
      },
    );
    const issueCount = committed.issueTasks ? Object.keys(committed.issueTasks).length : 0;
    return {
      structuredContent: {
        ...lifecycle(committed),
        mode: 'commit',
        projectId: input.projectId,
        proposalId: targetProposalId,
        previewToken: input.previewToken,
        payloadHash,
        expiresAt: null,
        versionId: committed.versionId,
        supplierVersionNo: committed.supplierVersionNo,
        entryRevision: committed.entryRevision,
        lineCount: committed.lineCount,
        replayed: committed.replayed,
        issueTaskCount: issueCount,
        previewSummaryMarkdown: null,
        hint: committed.replayed
          ? '已命中原提交回执（断线安全恢复），未重复创建版本'
          : '报价版本、原件底稿、核验凭据与预演消费已单事务原子落库，建议调用 quote_verify 做写后回读确认',
      },
    };
  } catch (err: unknown) {
    mapServiceErrorToMcp(
      err,
      '正式发布报价请按 preview -> 人工确认 -> commit 两步原子提交（commit 阶段自动原子登记原件底稿）；若遇网络超时请先调用 operation_status 查回执',
    );
  }
}
