import { z } from 'zod';
import type { Infer, McpContext, McpToolResult } from '@lark-apaas/fullstack-nestjs-core';
import type { ProposalVersionDto, SupplierProposalDto } from '@shared/api.interface';
import type { ReviewTask } from '@shared/review';
import type { RequestActor } from '@server/common/utils/actor.util';
import type { OperationStatusItem } from '@server/modules/documents-auth/operation-receipts.service';
import {
  decodeOffsetCursor,
  encodeOffsetCursor,
  extractMcpCaller,
  mapServiceErrorToMcp,
} from '@server/mcp/mcp-context';

// ============================================================
// 9. quote_get
// ============================================================
export const QuoteGetInput = {
  projectId: z.string().uuid().describe('目标采购项目 UUID'),
  invitationId: z.string().uuid().optional().describe('按单个供应商邀请 UUID 过滤'),
  proposalId: z.string().uuid().optional().describe('按报价方案 UUID 过滤'),
  versionId: z.string().uuid().optional().describe('按具体报价版本 UUID 精确查看明细行'),
  latestOnly: z.boolean().default(true).describe('未指定 versionId 时，是否只返回每个方案的最新版'),
  lineOffset: z.number().int().min(0).optional().describe('明细行分页起始偏移量，默认 0（超 100 行大型报价可配合 lineLimit 逐页读取）'),
  lineLimit: z.number().int().min(1).max(100).default(50).describe('每个版本最多返回报价明细行数'),
};

const QuoteLineSummaryOutput = z.object({
  id: z.string(),
  lineNo: z.number().int(),
  responseType: z.string(),
  pricingRole: z.string(),
  supplierItemName: z.string(),
  supplierSpecText: z.string().nullable(),
  quantityRaw: z.string().nullable(),
  quantityNum: z.string().nullable(),
  unit: z.string().nullable(),
  unitPriceDecimal: z.string().nullable().describe('原精度单价；无看价权限成员为 null'),
  supplierLineTotalMinor: z.string().nullable().describe('厂家行合价（最小币种单位整数串）；无看价权为 null'),
  computedLineTotalMinor: z.string().nullable().describe('复算行合价；无看价权为 null'),
  deviationLevel: z.string(),
  techNote: z.string().nullable(),
  sourcePageRef: z.string().nullable(),
  itemCodes: z.array(z.string()).describe('关联的项目设备位号列表'),
});

// 只投影 service 已按看价权水合的字段，不从草稿或往来反推。
export const versionLifecycleSchema = {
  previousVersionId: z.string().nullable(),
  triggerType: z.string().nullable(),
  recordChangeReason: z.string().nullable(),
  recordChangeNote: z.string().nullable(),
  requestId: z.string().nullable(),
  primaryCorrespondenceId: z.string().nullable(),
};

export function versionLifecycle(v: ProposalVersionDto) {
  return {
    previousVersionId: v.previousVersionId ?? null,
    triggerType: v.triggerType ?? null,
    recordChangeReason: v.recordChangeReason ?? null,
    recordChangeNote: v.recordChangeNote ?? null,
    requestId: v.requestId ?? null,
    primaryCorrespondenceId: v.primaryCorrespondenceId ?? null,
  };
}

const QuoteVersionSummaryOutput = z.object({
  ...versionLifecycleSchema,
  proposalId: z.string(),
  proposalCode: z.string(),
  proposalTitle: z.string(),
  invitationId: z.string(),
  versionId: z.string(),
  isLatest: z.boolean(),
  supplierVersionNo: z.number().int(),
  entryRevision: z.number().int(),
  currency: z.string(),
  minorUnit: z.number().int(),
  coverTotalMinor: z.string().nullable().describe('封面总价（最小单位）；无看价权为 null'),
  computedLinesTotalMinor: z.string().nullable().describe('明细合计（最小单位）；无看价权为 null'),
  hasCoverDiff: z.boolean(),
  quoteDate: z.string().nullable(),
  validUntil: z.string().nullable(),
  isExpired: z.boolean(),
  completenessLabel: z.string(),
  hasQuoteDoc: z.boolean(),
  hasTechAgreementDoc: z.boolean(),
  integrityHold: z.string().nullable(),
  totalLines: z.number().int(),
  linesTruncated: z.boolean(),
  nextLineOffset: z.number().int().nullable(),
  lines: z.array(QuoteLineSummaryOutput),
});

export const QuoteGetOutput = {
  projectId: z.string(),
  total: z.number().int(),
  truncated: z.boolean(),
  hint: z.string().nullable(),
  versions: z.array(QuoteVersionSummaryOutput),
};

export interface QuoteGetDeps {
  listProposalsByProject(
    projectId: string,
    actor: RequestActor,
    invitationId?: string,
  ): Promise<SupplierProposalDto[]>;
}

export async function handleQuoteGet(
  deps: QuoteGetDeps,
  input: Infer<typeof QuoteGetInput>,
  ctx: McpContext,
): Promise<McpToolResult<typeof QuoteGetOutput>> {
  const caller = extractMcpCaller(ctx);
  try {
    const proposals = await deps.listProposalsByProject(
      input.projectId,
      caller.actor,
      input.invitationId,
    );
    const versions: Array<z.infer<typeof QuoteVersionSummaryOutput>> = [];
    const lineLimit = input.lineLimit ?? 50;
    const lineOffset = input.lineOffset ?? 0;
    const latestOnly = input.latestOnly !== false && !input.versionId;

    for (const p of proposals) {
      if (input.proposalId && p.id !== input.proposalId) continue;
      for (const v of p.versions) {
        const isLatest = p.latestVersionId === v.id;
        if (input.versionId && v.id !== input.versionId) continue;
        if (latestOnly && !isLatest) continue;
        const linesSlice = v.lines.slice(lineOffset, lineOffset + lineLimit);
        const hasMoreLines = lineOffset + linesSlice.length < v.lines.length;
        versions.push({
          ...versionLifecycle(v),
          proposalId: p.id,
          proposalCode: p.proposalCode,
          proposalTitle: p.title,
          invitationId: p.invitationId,
          versionId: v.id,
          isLatest,
          supplierVersionNo: v.supplierVersionNo,
          entryRevision: v.entryRevision,
          currency: v.currency,
          minorUnit: v.minorUnit,
          coverTotalMinor: v.coverTotalMinor,
          computedLinesTotalMinor: v.computedLinesTotalMinor,
          hasCoverDiff: v.hasCoverDiff,
          quoteDate: v.quoteDate ?? null,
          validUntil: v.validUntil ?? null,
          isExpired: Boolean(v.isExpired),
          completenessLabel: v.completeness.label,
          hasQuoteDoc: v.completeness.hasQuoteDoc,
          hasTechAgreementDoc: v.completeness.hasTechAgreementDoc,
          integrityHold: v.integrityHold ?? null,
          totalLines: v.lines.length,
          linesTruncated: hasMoreLines,
          nextLineOffset: hasMoreLines ? lineOffset + linesSlice.length : null,
          lines: linesSlice.map((ln) => ({
            id: ln.id,
            lineNo: ln.lineNo,
            responseType: ln.responseType,
            pricingRole: ln.pricingRole,
            supplierItemName: ln.supplierItemName,
            supplierSpecText: ln.supplierSpecText ?? null,
            quantityRaw: ln.quantityRaw ?? null,
            quantityNum: ln.quantityNum ?? null,
            unit: ln.unit ?? null,
            unitPriceDecimal: ln.unitPriceDecimal ?? null,
            supplierLineTotalMinor: ln.supplierLineTotalMinor ?? null,
            computedLineTotalMinor: ln.computedLineTotalMinor ?? null,
            deviationLevel: ln.deviationLevel,
            techNote: ln.techNote ?? null,
            sourcePageRef: ln.sourcePageRef ?? null,
            itemCodes: (ln.itemLinks ?? [])
              .map((lk) => lk.itemCode ?? '')
              .filter((c) => c.length > 0),
          })),
        });
      }
    }

    const capped = versions.slice(0, 20);
    const truncated = capped.length < versions.length || capped.some((v) => v.linesTruncated);
    return {
      structuredContent: {
        projectId: input.projectId,
        total: versions.length,
        truncated,
        hint: truncated
          ? '结果已截断；版本过多请传 invitationId/proposalId/versionId 缩小范围，单版超行请传 nextLineOffset 翻页读取剩余明细'
          : null,
        versions: capped,
      },
    };
  } catch (err: unknown) {
    mapServiceErrorToMcp(err, '请确认 projectId 有效且当前账号为项目成员');
  }
}

// ============================================================
// 10. quote_verify
// ============================================================
export const QuoteVerifyInput = {
  projectId: z.string().uuid().describe('目标采购项目 UUID'),
  invitationId: z.string().uuid().optional().describe('按邀请 UUID 过滤'),
  proposalId: z.string().uuid().optional().describe('按方案 UUID 过滤'),
  versionId: z.string().uuid().optional().describe('按单个报价版本 UUID 精确核验'),
  latestOnly: z.boolean().default(true).describe('未传 versionId 时是否仅核验每个方案最新版'),
};

const VerifiedQuoteVersionOutput = z.object({
  ...versionLifecycleSchema,
  documentOrigins: z.array(z.object({
    documentId: z.string(),
    sha256: z.string().nullable(),
    purposes: z.array(z.string()),
    origin: z.enum(['received', 'carried']),
    correspondenceId: z.string().nullable(),
    fromVersionId: z.string().nullable(),
  })).nullable(),
  proposalId: z.string(),
  versionId: z.string(),
  invitationId: z.string(),
  supplierName: z.string(),
  proposalCode: z.string(),
  supplierVersionNo: z.number().int(),
  entryRevision: z.number().int(),
  isLatest: z.boolean(),
  currency: z.string(),
  minorUnit: z.number().int(),
  quoteDate: z.string().nullable(),
  taxMode: z.string(),
  taxRate: z.string().nullable(),
  deliveryTerms: z.string().nullable(),
  hasCoverDiff: z.boolean(),
  hasLineCalcDiff: z.boolean(),
  roleCounts: z.object({
    singleItem: z.number().int(),
    includedInLine: z.number().int(),
    bundleTotal: z.number().int(),
    separateFee: z.number().int(),
    outside: z.number().int(),
    zeroOrRef: z.number().int(),
  }),
  includedRefsValid: z.boolean(),
  headerWarnings: z.array(z.string()),
  coverTotalMinor: z.string().nullable(),
  computedLinesTotalMinor: z.string().nullable(),
  lineCount: z.number().int(),
  hasQuoteDoc: z.boolean(),
  hasTechAgreementDoc: z.boolean(),
  hasOriginalReceipt: z.boolean().describe('是否已登记原始逐行抄录底稿（quote_original）'),
  hasVerifiedReceipt: z.boolean().describe('是否已通过正式核验回执（quote_verified）'),
  openBlockingIssueCount: z.number().int().describe('未关闭阻断性技术/商务待办数'),
  integrityHold: z.string().nullable(),
  verificationStatus: z.enum([
    'verified',
    'verified_missing_tech',
    'verified_with_open_issues',
    'missing_verified_receipt',
    'missing_quote_doc',
    'integrity_hold',
  ]),
  documents: z.array(
    z.object({
      documentId: z.string(),
      fileName: z.string(),
      containsPrice: z.boolean(),
      contentSha256: z.string().nullable(),
      purposes: z.array(z.string()),
    }),
  ),
});

export const QuoteVerifyOutput = {
  projectId: z.string(),
  total: z.number().int(),
  truncated: z.boolean(),
  hint: z.string().nullable(),
  items: z.array(VerifiedQuoteVersionOutput),
};

export type VerifiedQuoteVersionRowInput = Omit<
  z.infer<typeof VerifiedQuoteVersionOutput>,
  | 'quoteDate'
  | 'taxMode'
  | 'taxRate'
  | 'deliveryTerms'
  | 'hasCoverDiff'
  | 'hasLineCalcDiff'
  | 'roleCounts'
  | 'includedRefsValid'
  | 'headerWarnings'
> &
  Partial<
    Pick<
      z.infer<typeof VerifiedQuoteVersionOutput>,
      | 'quoteDate'
      | 'taxMode'
      | 'taxRate'
      | 'deliveryTerms'
      | 'hasCoverDiff'
      | 'hasLineCalcDiff'
      | 'roleCounts'
      | 'includedRefsValid'
      | 'headerWarnings'
    >
  >;

export interface QuoteVerifyDeps {
  verifyQuoteVersions(
    projectId: string,
    actor: RequestActor,
    filters?: { invitationId?: string; proposalId?: string; versionId?: string; latestOnly?: boolean },
  ): Promise<Array<VerifiedQuoteVersionRowInput>>;
}

export async function handleQuoteVerify(
  deps: QuoteVerifyDeps,
  input: Infer<typeof QuoteVerifyInput>,
  ctx: McpContext,
): Promise<McpToolResult<typeof QuoteVerifyOutput>> {
  const caller = extractMcpCaller(ctx);
  try {
    const all = await deps.verifyQuoteVersions(input.projectId, caller.actor, {
      invitationId: input.invitationId,
      proposalId: input.proposalId,
      versionId: input.versionId,
      latestOnly: input.latestOnly,
    });
    const normalized = all.map((r) => ({
      ...r,
      quoteDate: r.quoteDate ?? null,
      taxMode: r.taxMode ?? 'unknown',
      taxRate: r.taxRate ?? null,
      deliveryTerms: r.deliveryTerms ?? null,
      hasCoverDiff: r.hasCoverDiff ?? false,
      hasLineCalcDiff: r.hasLineCalcDiff ?? false,
      roleCounts: r.roleCounts ?? {
        singleItem: r.lineCount,
        includedInLine: 0,
        bundleTotal: 0,
        separateFee: 0,
        outside: 0,
        zeroOrRef: 0,
      },
      includedRefsValid: r.includedRefsValid ?? true,
      headerWarnings: r.headerWarnings ?? [],
    }));
    const capped = normalized.slice(0, 40);
    const truncated = capped.length < normalized.length;
    return {
      structuredContent: {
        projectId: input.projectId,
        total: normalized.length,
        truncated,
        hint: truncated
          ? `共 ${normalized.length} 个报价版本，仅显示前 ${capped.length} 个；请传 invitationId 或 versionId 精确核验`
          : null,
        items: capped,
      },
    };
  } catch (err: unknown) {
    mapServiceErrorToMcp(err, '报价核验需要看价权限；如遇 PRICE_ACCESS_DENIED 请联系项目负责人');
  }
}

// ============================================================
// 11. review_tasks
// ============================================================
export const ReviewTasksInput = {
  projectId: z.string().uuid().describe('目标采购项目 UUID'),
  invitationId: z.string().uuid().optional().describe('按单个供应商邀请 UUID 筛选'),
  scopeKind: z
    .enum(['supplier', 'design_institute', 'internal_decision'])
    .optional()
    .describe('按责任归属筛选：supplier 厂家澄清、design_institute 设计院核实、internal_decision 内部决策'),
  status: z
    .enum(['open', 'sent', 'replied_pending_verify', 'resolved', 'accepted_deviation', 'all_open'])
    .optional()
    .describe('按状态过滤；传 all_open 时返回全部未关闭待办（不含 resolved 与 accepted_deviation）'),
  itemCode: z.string().trim().max(64).optional().describe('按涉及设备位号筛选，例如 W3'),
  includeHistorical: z
    .boolean()
    .default(false)
    .optional()
    .describe('传 invitationId 时可设为 true，以一并读取历史旧版本的人工已处理结论（如不是问题 mistake / 接受偏差 accepted_deviation），便于换版复审前先读旧结论'),
  limit: z.number().int().min(1).max(100).default(30).describe('每页返回待办条数'),
  cursor: z.string().optional().describe('翻页游标，首页省略'),
};

const ReviewTaskSummaryOutput = z.object({
  id: z.string(),
  invitationId: z.string().nullable(),
  supplierName: z.string(),
  roundNo: z.number().int(),
  scopeKind: z.string(),
  issueType: z.string(),
  status: z.string(),
  blocking: z.boolean(),
  wholeOffer: z.boolean(),
  issueKey: z.string().nullable().describe('审标核对清单生成的唯一问题键；非空表示审标待办（须走 verify 核实），null 表示独立待办'),
  taskSource: z.enum(['audit_review', 'standalone']).describe('待办来源：audit_review（审标结构化待办）或 standalone（独立手工待办）'),
  allowedActions: z.array(z.string()).describe('当前状态下可直接调用的合法操作指引，避免 AI 盲猜工具'),
  fieldId: z.string().nullable().describe('若待办挂钩到具体参数摘录行，返回对应 fieldId，否则为 null'),
  title: z.string().nullable(),
  requirement: z.string().nullable().describe('应该是什么样（正确要求/基准短句）'),
  response: z.string().nullable().describe('厂家原件实际原文/事实与页码简述'),
  impact: z.string().nullable().describe('影响说明（可选，无时为 null）'),
  guidance: z.string().nullable().describe('面向内部操作者的建议处置动作，否则为 null'),
  question: z.string(),
  device: z.string(),
  lineIds: z.array(z.string()).describe('关联报价行 UUID 列表（用于跨设备合并编辑）'),
  itemCodes: z.array(z.string()),
  pins: z.array(z.object({
    documentId: z.string(),
    page: z.number().int(),
    clause: z.string().optional(),
  })).describe('原件页码出处列表'),
  outboundSummary: z.string().nullable(),
  supplierReplySummary: z.string().nullable(),
  resolutionNote: z.string().nullable(),
  decision: z.string().nullable(),
  lockVersion: z.number().int(),
  createdAt: z.string(),
});

export const ReviewTasksOutput = {
  projectId: z.string(),
  total: z.number().int(),
  truncated: z.boolean(),
  hint: z.string().nullable(),
  items: z.array(ReviewTaskSummaryOutput),
  nextCursor: z.string().nullable(),
};

export interface ReviewTasksDeps {
  reviewTasks(projectId: string, actor: RequestActor, invitationId?: string | null): Promise<ReviewTask[]>;
}

export async function handleReviewTasks(
  deps: ReviewTasksDeps,
  input: Infer<typeof ReviewTasksInput>,
  ctx: McpContext,
): Promise<McpToolResult<typeof ReviewTasksOutput>> {
  const caller = extractMcpCaller(ctx);
  const offset = decodeOffsetCursor(input.cursor);
  try {
    const all = await deps.reviewTasks(
      input.projectId,
      caller.actor,
      input.includeHistorical && input.invitationId ? input.invitationId : null,
    );
    const codeFilter = input.itemCode?.trim().toLowerCase() ?? '';
    const filtered = all.filter((t) => {
      if (input.invitationId && t.invitationId !== input.invitationId) return false;
      if (input.scopeKind && t.scopeKind !== input.scopeKind) return false;
      if (input.status === 'all_open') {
        if (t.status === 'resolved' || t.status === 'accepted_deviation') return false;
      } else if (input.status && t.status !== input.status) {
        return false;
      }
      if (codeFilter) {
        const codes = Array.from(
          new Set([...(t.context?.itemCodes ?? []), ...(t.itemCodes ?? [])]),
        ).map((c) => c.toLowerCase());
        const devHit = (t.device ?? '').toLowerCase().includes(codeFilter);
        if (!codes.includes(codeFilter) && !devHit) return false;
      }
      return true;
    });

    const limit = input.limit ?? 30;
    const slice = filtered.slice(offset, offset + limit);
    const hasMore = offset + slice.length < filtered.length;
    const nextCursor = hasMore ? encodeOffsetCursor(offset + slice.length) : null;

    return {
      structuredContent: {
        projectId: input.projectId,
        total: filtered.length,
        truncated: hasMore,
        hint: hasMore
          ? `共匹配 ${filtered.length} 条待办，本页返回 ${slice.length} 条；请传 cursor=${nextCursor} 翻页或按 invitationId/scopeKind/status 筛选`
          : null,
        items: slice.map((t) => {
          const issueKey = t.context?.issueKey ?? null;
          const taskSource: 'audit_review' | 'standalone' = issueKey ? 'audit_review' : 'standalone';
          const closed = t.status === 'resolved' || t.status === 'accepted_deviation';
          const allowedActions: string[] = [];
          if (!closed) {
            if (taskSource === 'standalone') {
              allowedActions.push('clarification_resolve');
            }
            allowedActions.push('clarification_action(verify)');
            if (taskSource === 'standalone') {
              allowedActions.push('clarification_action(end)');
            }
            if (t.status === 'open') {
              allowedActions.push('review_note_save(edit_task)');
              if (t.scopeKind === 'supplier') {
                allowedActions.push('clarification_action(send)');
              }
              if (taskSource === 'standalone' && t.lockVersion === 1) {
                allowedActions.push('clarification_action(delete)');
              }
            } else if (t.status === 'sent' && t.scopeKind === 'supplier') {
              allowedActions.push('clarification_action(reply)');
            }
          }
          return {
            id: t.id,
            invitationId: t.invitationId ?? null,
            supplierName: t.supplierName ?? '',
            roundNo: Number(t.roundNo ?? 1),
            scopeKind: t.scopeKind,
            issueType: t.issueType,
            status: t.status,
            blocking: Boolean(t.context?.blocking),
            wholeOffer: Boolean(t.context?.wholeOffer),
            issueKey,
            taskSource,
            allowedActions,
            fieldId: t.context?.fieldId ?? null,
            title: t.context?.title ?? null,
            requirement: t.context?.requirement ?? null,
            response: t.context?.response ?? null,
            impact: t.context?.impact ?? null,
            guidance: t.context?.guidance ?? null,
            question: t.question,
            device: t.device ?? '',
            lineIds: Array.from(
              new Set([
                ...(t.context?.lineId ? [t.context.lineId] : []),
                ...(Array.isArray(t.context?.lineIds) ? t.context.lineIds : []),
              ]),
            ),
            itemCodes: Array.from(
              new Set([
                ...(Array.isArray(t.context?.itemCodes) ? t.context.itemCodes : []),
                ...(Array.isArray(t.itemCodes) ? t.itemCodes : []),
              ]),
            ),
            pins: Array.isArray(t.context?.pins)
              ? t.context.pins
                  .filter((p): p is { documentId: string; page: number; clause?: string } =>
                    Boolean(p && typeof p.documentId === 'string' && typeof p.page === 'number'),
                  )
                  .map((p) => ({
                    documentId: p.documentId,
                    page: p.page,
                    ...(typeof p.clause === 'string' && p.clause ? { clause: p.clause } : {}),
                  }))
              : [],
            outboundSummary: t.outboundSummary ?? null,
            supplierReplySummary: t.supplierReplySummary ?? null,
            resolutionNote: t.resolutionNote ?? null,
            decision: t.context?.decision ?? null,
            lockVersion: t.lockVersion,
            createdAt: t.createdAt,
          };
        }),
        nextCursor,
      },
    };
  } catch (err: unknown) {
    mapServiceErrorToMcp(err, '评审待办查询需要看价权限；如遇 PRICE_ACCESS_DENIED 请联系项目负责人');
  }
}

// ============================================================
// 12. operation_status
// ============================================================
export const OperationStatusInput = {
  projectId: z.string().uuid().describe('目标采购项目 UUID'),
  previewToken: z
    .string()
    .trim()
    .max(128)
    .optional()
    .describe('高风险写操作返回的预演确认凭证（prv_...）；传入时精确查询该预演是否已过期或已提交'),
  commandType: z
    .string()
    .trim()
    .max(64)
    .optional()
    .describe('按命令类型查询历史回执，例如 requirement_sheet、clarify、award、quote_verified'),
  idempotencyKey: z
    .string()
    .trim()
    .max(128)
    .optional()
    .describe('按提交幂等键精确查询是否已落库（用于网络超时/断线恢复防重）'),
  limit: z.number().int().min(1).max(50).default(10).describe('最多返回回执条数'),
};

const OperationReceiptOutput = z.object({
  commandType: z.string(),
  idempotencyKey: z.string(),
  status: z.enum(['committed', 'preview_pending', 'preview_expired']),
  payloadHash: z.string(),
  operationType: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  expiresAt: z.string().nullable(),
  committedAt: z.string().nullable(),
  committedIdempotencyKey: z.string().nullable(),
  summaryJson: z.string().nullable().describe('回执摘要 JSON 字符串'),
});

export const OperationStatusOutput = {
  projectId: z.string(),
  found: z.boolean().describe('是否命中对应操作回执（断线恢复时据此判断是否已成功落库）'),
  total: z.number().int(),
  truncated: z.boolean(),
  hint: z.string().nullable(),
  items: z.array(OperationReceiptOutput),
};

export interface OperationStatusDeps {
  queryOperationStatus(params: {
    projectId: string;
    actor: RequestActor;
    commandType?: string;
    idempotencyKey?: string;
    previewToken?: string;
    limit?: number;
  }): Promise<{ found: boolean; items: OperationStatusItem[] }>;
}

export async function handleOperationStatus(
  deps: OperationStatusDeps,
  input: Infer<typeof OperationStatusInput>,
  ctx: McpContext,
): Promise<McpToolResult<typeof OperationStatusOutput>> {
  const caller = extractMcpCaller(ctx);
  try {
    const res = await deps.queryOperationStatus({
      projectId: input.projectId,
      actor: caller.actor,
      commandType: input.commandType,
      idempotencyKey: input.idempotencyKey,
      previewToken: input.previewToken,
      limit: input.limit ?? 10,
    });
    return {
      structuredContent: {
        projectId: input.projectId,
        found: res.found,
        total: res.items.length,
        truncated: false,
        hint: res.found
          ? null
          : '未在操作回执与业务表中查到该幂等键记录；如确认非查询条件或看价权限过滤所致，可保留原幂等键谨慎核实后重试',
        items: res.items.map((it) => ({
          commandType: it.commandType,
          idempotencyKey: it.idempotencyKey,
          status: it.status,
          payloadHash: it.payloadHash,
          operationType: it.operationType,
          createdAt: it.createdAt,
          updatedAt: it.updatedAt,
          expiresAt: it.expiresAt,
          committedAt: it.committedAt,
          committedIdempotencyKey: it.committedIdempotencyKey,
          summaryJson: it.summary ? JSON.stringify(it.summary) : null,
        })),
      },
    };
  } catch (err: unknown) {
    mapServiceErrorToMcp(err, '请确认 projectId 有效且具备对应查看权限');
  }
}
