import {
  McpTool,
  McpTools,
  type Infer,
  type McpContext,
  type McpToolResult,
} from '@lark-apaas/fullstack-nestjs-core';
import { OperationReceiptsService } from '@server/modules/documents-auth/operation-receipts.service';
import { EvaluationService } from '@server/modules/evaluation/evaluation.service';
import { ResponsesService } from '@server/modules/responses/responses.service';
import { SourcingService } from '@server/modules/sourcing/sourcing.service';
import {
  ProposalCreateInput,
  ProposalCreateOutput,
  handleProposalCreate,
} from '@server/mcp/handlers/crud.handler';
import {
  OperationStatusInput,
  OperationStatusOutput,
  QuoteGetInput,
  QuoteGetOutput,
  QuoteVerifyInput,
  QuoteVerifyOutput,
  ReviewTasksInput,
  ReviewTasksOutput,
  handleOperationStatus,
  handleQuoteGet,
  handleQuoteVerify,
  handleReviewTasks,
} from '@server/mcp/handlers/evaluation.handler';
import {
  ClarificationActionInput,
  ClarificationActionOutput,
  ClarificationResolveInput,
  ClarificationResolveOutput,
  CorrespondenceRecordInput,
  CorrespondenceRecordOutput,
  QuotePublishVerifiedInput,
  QuotePublishVerifiedOutput,
  QuoteRegisterOriginalInput,
  QuoteRegisterOriginalOutput,
  ReviewNoteSaveInput,
  ReviewNoteSaveOutput,
  handleClarificationAction,
  handleClarificationResolve,
  handleCorrespondenceRecord,
  handleQuotePublishVerified,
  handleQuoteRegisterOriginal,
  handleReviewNoteSave,
} from '@server/mcp/handlers/writes.handler';
import { runMcpTool } from '@server/mcp/tools/mcp-runtime';

@McpTools({ prefix: 'proposal_' })
export class ProposalMcpTools {
  constructor(private readonly responsesService: ResponsesService) {}

  @McpTool({
    title: '为供应商邀请新建报价方案壳子',
    description:
      '在指定供应商询价邀请（invitationId）下创建新的报价方案（首报 v1 尚无方案时调用一次建立 S1 主方案，或按需创建备选平行方案），创建后即可通过 quote_publish_verified 发布核验报价版本（commit 阶段自动原子登记 quote_original）。要求 editor/owner 写权限与看价权。失败码：MCP_USER_REQUIRED、FORBIDDEN、PRICE_ACCESS_DENIED、INVALID_INPUT。',
    inputSchema: ProposalCreateInput,
    outputSchema: ProposalCreateOutput,
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
  })
  async create(
    input: Infer<typeof ProposalCreateInput>,
    ctx: McpContext,
  ): Promise<McpToolResult<typeof ProposalCreateOutput>> {
    return runMcpTool(() =>
      handleProposalCreate(
        {
          createProposal: (pid, dto, actor) =>
            this.responsesService.createProposal(pid, dto, actor),
        },
        input,
        ctx,
      ),
    );
  }
}

@McpTools({ prefix: 'quote_' })
export class QuoteMcpTools {
  constructor(
    private readonly responsesService: ResponsesService,
    private readonly operationReceiptsService: OperationReceiptsService,
  ) {}

  @McpTool({
    title: '查看供应商报价版本与逐行明细',
    description:
      '查询指定项目的供应商报价方案、版本与逐行报价明细（单价、行合价、数量、设备关联位号、资料完整度、偏差等级与原表挂起状态）。支持按 invitationId、proposalId、versionId 过滤；无看价权限成员自动隐藏金额字段并保留技术进度。失败码：MCP_USER_REQUIRED、NOT_FOUND。',
    inputSchema: QuoteGetInput,
    outputSchema: QuoteGetOutput,
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  })
  async get(
    input: Infer<typeof QuoteGetInput>,
    ctx: McpContext,
  ): Promise<McpToolResult<typeof QuoteGetOutput>> {
    return runMcpTool(() =>
      handleQuoteGet(
        {
          listProposalsByProject: (pid, actor, iid) =>
            this.responsesService.listProposalsByProject(pid, actor, iid),
        },
        input,
        ctx,
      ),
    );
  }

  @McpTool({
    title: '只读核验报价原件摘要与入库凭据完整性',
    description:
      '核验指定报价版本（或项目各方案最新版）是否齐备原件 SHA-256、quote_original 原表底稿登记、quote_verified 核验回执、报价书/技术协议完整度、integrityHold 与未清阻断待办数。严格要求看价权限。失败码：MCP_USER_REQUIRED、NOT_FOUND、PRICE_ACCESS_DENIED。',
    inputSchema: QuoteVerifyInput,
    outputSchema: QuoteVerifyOutput,
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  })
  async verify(
    input: Infer<typeof QuoteVerifyInput>,
    ctx: McpContext,
  ): Promise<McpToolResult<typeof QuoteVerifyOutput>> {
    return runMcpTool(() =>
      handleQuoteVerify(
        {
          verifyQuoteVersions: (pid, actor, filters) =>
            this.responsesService.verifyQuoteVersions(pid, actor, filters),
        },
        input,
        ctx,
      ),
    );
  }

  @McpTool({
    title: '登记报价原始逐行抄录底稿（quote_original）',
    description:
      '将离线算术核验（一步算账 direct 或双件交叉核对）通过的原始报价逐行抄录底稿绑定至已登记含价原件的 SHA-256 与方案，作为正式报价发布前置凭据。要求 editor/owner 写权限与看价权。失败码：MCP_USER_REQUIRED、FORBIDDEN、PRICE_ACCESS_DENIED、CONFLICT、INVALID_INPUT。',
    inputSchema: QuoteRegisterOriginalInput,
    outputSchema: QuoteRegisterOriginalOutput,
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  })
  async register_original(
    input: Infer<typeof QuoteRegisterOriginalInput>,
    ctx: McpContext,
  ): Promise<McpToolResult<typeof QuoteRegisterOriginalOutput>> {
    return runMcpTool(() =>
      handleQuoteRegisterOriginal(
        {
          registerOriginal: (pid, propId, orig, actor) =>
            this.responsesService.registerOriginal(pid, propId, orig, actor),
        },
        input,
        ctx,
      ),
    );
  }

  @McpTool({
    title: '消费「审定交接包」执行预演并正式发布核验报价版本',
    description:
      '专业报价入库两阶段工具：首报（v1，0 方案）须先调用一次 proposal_create 建立 S1 主方案；后续换版（v2+，仅 1 个活跃 S1）可省略 proposalId 仅传 invitationId 只读复用 S1，多平行方案时报错提示显式指定。先以 mode="preview" 运行零写库 SQL 回滚预演并签发 previewToken，向人工汇报获确认后，原样传 previewToken 与 idempotencyKey 执行 mode="commit" 单事务原子完成原件底稿 quote_original 登记（若未登记）、报价版本发布、核验凭据与待办清单落库。含清单外另报项（如旧版取消项）时只要至少 1 行命中本项目设备即可原单入库（标 partKind="outside"、itemLinks=[] 并强制绑定该行待澄清）；厂家核减重发新版时可自动结案原待澄清。主动更新用 supplier_voluntary_revision、requestId=null 和 expectedPreviousVersionId；新版及更正须填 recordChangeNote。失败码：MCP_USER_REQUIRED、FORBIDDEN、PRICE_ACCESS_DENIED、PREVIEW_REQUIRED、CONFLICT、INVALID_INPUT。',
    inputSchema: QuotePublishVerifiedInput,
    outputSchema: QuotePublishVerifiedOutput,
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
  })
  async publish_verified(
    input: Infer<typeof QuotePublishVerifiedInput>,
    ctx: McpContext,
  ): Promise<McpToolResult<typeof QuotePublishVerifiedOutput>> {
    return runMcpTool(() =>
      handleQuotePublishVerified(
        {
          resolveActiveProposal: (pid, iid, actor) =>
            this.responsesService.resolveActiveProposal(pid, iid, actor),
          compileSimpleQuoteForMcp: (pid, propId, quoteInput, actor) =>
            this.responsesService.compileSimpleQuoteForMcp(pid, propId, quoteInput, actor),
          publishVersion: (pid, propId, dto, actor, atomicPreview) =>
            this.responsesService.publishVersion(pid, propId, dto, actor, atomicPreview),
          createPreview: (params) => this.operationReceiptsService.createPreview(params),
        },
        input,
        ctx,
      ),
    );
  }
}

@McpTools({ prefix: 'review_' })
export class ReviewMcpTools {
  constructor(private readonly sourcingService: SourcingService) {}

  @McpTool({
    title: '查询项目技术与商务澄清待办清单',
    description:
      '列出指定项目的全部技术/商务评审待办与澄清事项（含责任归属 scopeKind：厂家/设计院/内部决策、阻断标记、关联设备位号、外发与回复摘要、锁版本），支持按 invitationId、scopeKind、status（含 all_open）、itemCode 筛选及 cursor 翻页。严格要求看价权限。失败码：MCP_USER_REQUIRED、NOT_FOUND、PRICE_ACCESS_DENIED、INVALID_CURSOR。',
    inputSchema: ReviewTasksInput,
    outputSchema: ReviewTasksOutput,
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  })
  async tasks(
    input: Infer<typeof ReviewTasksInput>,
    ctx: McpContext,
  ): Promise<McpToolResult<typeof ReviewTasksOutput>> {
    return runMcpTool(() =>
      handleReviewTasks(
        {
          reviewTasks: (pid, actor, iid) =>
            this.sourcingService.reviewTasks(pid, actor, iid),
        },
        input,
        ctx,
      ),
    );
  }

  @McpTool({
    title: '新建或更新技术/商务评审待办与摘录',
    description:
      '在指定报价版本上创建带明确责任归属（scopeKind：supplier/design_institute/internal_decision）的评审待办、维护原件摘录字段或忽略建议，采用正式工程书面语。要求 editor/owner 写权限与看价权。失败码：MCP_USER_REQUIRED、FORBIDDEN、PRICE_ACCESS_DENIED、CONFLICT、INVALID_INPUT。',
    inputSchema: ReviewNoteSaveInput,
    outputSchema: ReviewNoteSaveOutput,
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  })
  async note_save(
    input: Infer<typeof ReviewNoteSaveInput>,
    ctx: McpContext,
  ): Promise<McpToolResult<typeof ReviewNoteSaveOutput>> {
    return runMcpTool(() =>
      handleReviewNoteSave(
        { reviewCommand: (pid, actor, data) => this.sourcingService.reviewCommand(pid, actor, data) },
        input,
        ctx,
      ),
    );
  }
}

@McpTools({ prefix: 'operation_' })
export class OperationMcpTools {
  constructor(private readonly operationReceiptsService: OperationReceiptsService) {}

  @McpTool({
    title: '查询写操作幂等回执与预演确认状态（断线恢复）',
    description:
      '按 previewToken 或 (commandType, idempotencyKey) 查询服务端操作回执状态（committed 已落库、preview_pending 待确认、preview_expired 已过期），用于写操作网络超时或断线后安全核实是否已提交、杜绝重复写入。无看价权限成员仅可查询非价格类命令回执。失败码：MCP_USER_REQUIRED、NOT_FOUND、PRICE_ACCESS_DENIED。',
    inputSchema: OperationStatusInput,
    outputSchema: OperationStatusOutput,
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  })
  async status(
    input: Infer<typeof OperationStatusInput>,
    ctx: McpContext,
  ): Promise<McpToolResult<typeof OperationStatusOutput>> {
    return runMcpTool(() =>
      handleOperationStatus(
        {
          queryOperationStatus: (params) =>
            this.operationReceiptsService.queryOperationStatus(params),
        },
        input,
        ctx,
      ),
    );
  }
}

@McpTools({ prefix: 'correspondence_' })
export class CorrespondenceMcpTools {
  constructor(private readonly sourcingService: SourcingService) {}

  @McpTool({
    title: '登记供应商询价沟通往来与来件记录',
    description:
      '登记厂家主动更新用 eventType=supplier_update，撤销未引用主动更新用 action=undo。记录与指定厂家的发函跟进、微信/电话/邮件沟通或收件附件（需传 idempotencyKey 防重），文案使用简洁清晰的正式工程书面语。要求 editor/owner 写权限与看价权。失败码：MCP_USER_REQUIRED、FORBIDDEN、PRICE_ACCESS_DENIED、CONFLICT、INVALID_INPUT。',
    inputSchema: CorrespondenceRecordInput,
    outputSchema: CorrespondenceRecordOutput,
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  })
  async record(
    input: Infer<typeof CorrespondenceRecordInput>,
    ctx: McpContext,
  ): Promise<McpToolResult<typeof CorrespondenceRecordOutput>> {
    return runMcpTool(() =>
      handleCorrespondenceRecord(
        {
          undoSupplierUpdate: async (pid, iid, target, dto, actor) => {
            const result = await this.sourcingService.undoSupplierUpdate(pid, iid, target, dto, actor);
            const workspace = await this.sourcingService.getInvitationWorkspace(pid, iid, actor);
            const cancelled = workspace.cancelledCorrespondences?.find((c) => c.id === result.correspondenceId);
            if (!cancelled) throw new Error('撤销已提交，请用原幂等键重试核对撤销记录');
            return cancelled;
          },
          recordCorrespondence: (pid, iid, dto, actor) =>
            this.sourcingService.recordCorrespondence(pid, iid, dto, actor),
        },
        input,
        ctx,
      ),
    );
  }
}

@McpTools({ prefix: 'clarification_' })
export class ClarificationMcpTools {
  constructor(
    private readonly sourcingService: SourcingService,
    private readonly evaluationService: EvaluationService,
  ) {}

  @McpTool({
    title: '执行三渠道澄清发函、厂家回传登记与核验结案',
    description:
      '统一执行厂家澄清生命周期动作（send 外发 / reply 登记回复 / supplement 补充附件 / undo 撤销外发 / end 结束跟进 / verify 核验结案 / delete 删除未发草稿）：letter 须附函件原件、wechat 要点或附件至少其一、phone 要点必填附件选填；须传逐条 issues[].lockVersion；reply 未传 decision 时服务端默认进 pending（待核验）。要求 editor/owner 写权限与看价权。失败码：MCP_USER_REQUIRED、FORBIDDEN、PRICE_ACCESS_DENIED、CONFLICT、INVALID_INPUT。',
    inputSchema: ClarificationActionInput,
    outputSchema: ClarificationActionOutput,
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  })
  async action(
    input: Infer<typeof ClarificationActionInput>,
    ctx: McpContext,
  ): Promise<McpToolResult<typeof ClarificationActionOutput>> {
    return runMcpTool(() =>
      handleClarificationAction(
        {
          letterCommand: (pid, actor, data) => this.sourcingService.letterCommand(pid, actor, data),
        },
        input,
        ctx,
      ),
    );
  }

  @McpTool({
    title: '闭环更新设计院核实或内部决策类独立待办',
    description:
      '按 clarificationId 与 expectedLockVersion 更新独立待办或澄清事项状态及核验结论（区分“已满足关闭”与“已接受差异并保留限制说明”）。要求 editor/owner 写权限与看价权。失败码：MCP_USER_REQUIRED、FORBIDDEN、PRICE_ACCESS_DENIED、NOT_FOUND、CONFLICT。',
    inputSchema: ClarificationResolveInput,
    outputSchema: ClarificationResolveOutput,
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  })
  async resolve(
    input: Infer<typeof ClarificationResolveInput>,
    ctx: McpContext,
  ): Promise<McpToolResult<typeof ClarificationResolveOutput>> {
    return runMcpTool(() =>
      handleClarificationResolve(
        {
          resolveClarification: (pid, cid, dto, actor) =>
            this.evaluationService.resolveClarification(pid, cid, dto, actor),
        },
        input,
        ctx,
      ),
    );
  }
}
