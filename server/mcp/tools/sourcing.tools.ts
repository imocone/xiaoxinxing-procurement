import {
  McpTool,
  McpTools,
  type Infer,
  type McpContext,
  type McpToolResult,
} from '@lark-apaas/fullstack-nestjs-core';
import { ResponsesService } from '@server/modules/responses/responses.service';
import { SourcingService } from '@server/modules/sourcing/sourcing.service';
import {
  InquiryInviteInput,
  InquiryInviteOutput,
  InquiryManageInput,
  InquiryManageOutput,
  InquiryNextRoundInput,
  InquiryNextRoundOutput,
  handleInquiryInvite,
  handleInquiryManage,
  handleInquiryNextRound,
} from '@server/mcp/handlers/crud.handler';
import {
  FollowListInput,
  FollowListOutput,
  InquiryWorkspaceInput,
  InquiryWorkspaceOutput,
  ScopeGetInput,
  ScopeGetOutput,
  handleFollowList,
  handleInquiryWorkspace,
  handleScopeGet,
} from '@server/mcp/handlers/sourcing.handler';
import { runMcpTool } from '@server/mcp/tools/mcp-runtime';

@McpTools({ prefix: 'inquiry_' })
export class InquiryMcpTools {
  constructor(
    private readonly sourcingService: SourcingService,
    private readonly responsesService: ResponsesService,
  ) {}

  @McpTool({
    title: '查看项目询价工作台树或单厂邀请详情',
    description:
      '不传 invitationId 时返回项目全部参与厂家及各轮询价树（含 invitationId、当前发函范围 ID、待办数与最新报价版本）；传入 invitationId 时返回该厂家邀请的完整往来记录、报价版本摘要、锁状态与澄清列表。无看价权限成员自动屏蔽报价金额。失败码：MCP_USER_REQUIRED、NOT_FOUND、INVALID_CURSOR。',
    inputSchema: InquiryWorkspaceInput,
    outputSchema: InquiryWorkspaceOutput,
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  })
  async workspace(
    input: Infer<typeof InquiryWorkspaceInput>,
    ctx: McpContext,
  ): Promise<McpToolResult<typeof InquiryWorkspaceOutput>> {
    return runMcpTool(() =>
      handleInquiryWorkspace(
        {
          getWorkbenchTree: (pid, actor) => this.sourcingService.getWorkbenchTree(pid, actor),
          getInvitationWorkspace: (pid, iid, actor) =>
            this.sourcingService.getInvitationWorkspace(pid, iid, actor),
        },
        input,
        ctx,
      ),
    );
  }

  @McpTool({
    title: '发起首轮询价并邀请供应商',
    description:
      '创建询价轮次并邀请指定供应商（支持传入 sourcePackageId 或 initialItems 冻结发函设备清单、设置渠道与截止日并附带询价函附件），自动建立正常往来时间线与厂家邀请记录。要求 editor/owner 写权限与 idempotencyKey。失败码：MCP_USER_REQUIRED、FORBIDDEN、INVALID_INPUT、CONFLICT。',
    inputSchema: InquiryInviteInput,
    outputSchema: InquiryInviteOutput,
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  })
  async invite(
    input: Infer<typeof InquiryInviteInput>,
    ctx: McpContext,
  ): Promise<McpToolResult<typeof InquiryInviteOutput>> {
    return runMcpTool(() =>
      handleInquiryInvite(
        {
          createRfqAndInvite: (pid, dto, actor) =>
            this.sourcingService.createRfqAndInvite(pid, dto, actor),
        },
        input,
        ctx,
      ),
    );
  }

  @McpTool({
    title: '开启下一轮（第 2 / N 轮）询价',
    description:
      '基于上一轮邀请为指定厂家发起第 2 / N 轮询价，严格继承各厂历史发函范围并支持按需调整设备范围或升级需求修订号，完整保留第 1 轮历史记录。要求 editor/owner 写权限与 idempotencyKey。失败码：MCP_USER_REQUIRED、FORBIDDEN、INVALID_INPUT、CONFLICT。',
    inputSchema: InquiryNextRoundInput,
    outputSchema: InquiryNextRoundOutput,
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  })
  async next_round(
    input: Infer<typeof InquiryNextRoundInput>,
    ctx: McpContext,
  ): Promise<McpToolResult<typeof InquiryNextRoundOutput>> {
    return runMcpTool(() =>
      handleInquiryNextRound(
        {
          openNextRound: (pid, dto, actor) => this.sourcingService.openNextRound(pid, dto, actor),
        },
        input,
        ctx,
      ),
    );
  }

  @McpTool({
    title: '维护邀请状态、参与厂家、发函范围草稿/确认、询价通知与清除报价草稿',
    description:
      '统一维护询价日常状态与范围变更：update_invitation 改负责人/截止日/状态/下一步备注、update_project_supplier 改项目内厂家参与状态、update_event_supplier 改事件内厂家阶段、save_scope_draft 保存待告知范围草稿、confirm_scope 确认发出范围变更、notice 执行询价通知动作、clear_quote_draft 清除卡住的服务端报价暂存草稿。要求 editor/owner 写权限。失败码：MCP_USER_REQUIRED、FORBIDDEN、CONFLICT、INVALID_INPUT。',
    inputSchema: InquiryManageInput,
    outputSchema: InquiryManageOutput,
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
  })
  async manage(
    input: Infer<typeof InquiryManageInput>,
    ctx: McpContext,
  ): Promise<McpToolResult<typeof InquiryManageOutput>> {
    return runMcpTool(() =>
      handleInquiryManage(
        {
          updateInvitationMeta: (pid, iid, dto, actor) =>
            this.sourcingService.updateInvitationMeta(pid, iid, dto, actor),
          updateProjectSupplier: (pid, sid, dto, actor) =>
            this.sourcingService.updateProjectSupplier(pid, sid, dto, actor),
          updateEventSupplier: (pid, ek, sid, dto, actor) =>
            this.sourcingService.updateEventSupplier(pid, ek, sid, dto, actor),
          savePendingScopeDraft: (pid, iid, dto, actor) =>
            this.sourcingService.savePendingScopeDraft(pid, iid, dto, actor),
          confirmScopeChange: (pid, iid, dto, actor) =>
            this.sourcingService.confirmScopeChange(pid, iid, dto, actor),
          notice: (pid, dto, actor) => this.sourcingService.notice(pid, dto, actor),
          clearQuoteDraft: (pid, propId, expectedLockVersion, actor) =>
            this.responsesService.saveDraft(
              pid,
              propId,
              { expectedLockVersion, draftPayload: null },
              actor,
            ),
        },
        input,
        ctx,
      ),
    );
  }
}

@McpTools({ prefix: 'scope_' })
export class ScopeMcpTools {
  constructor(private readonly sourcingService: SourcingService) {}

  @McpTool({
    title: '查看历史发函冻结设备范围快照',
    description:
      '按 correspondenceId 读取某次发函或变更通知时冻结的设备清单快照（保留发函当时的设备位号、名称、型号、数量、单位与工况，并提示设备是否有更新修订），支持 cursor 翻页。失败码：MCP_USER_REQUIRED、NOT_FOUND、INVALID_CURSOR。',
    inputSchema: ScopeGetInput,
    outputSchema: ScopeGetOutput,
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  })
  async get(
    input: Infer<typeof ScopeGetInput>,
    ctx: McpContext,
  ): Promise<McpToolResult<typeof ScopeGetOutput>> {
    return runMcpTool(() =>
      handleScopeGet(
        {
          getScopeSnapshot: (pid, cid, actor) =>
            this.sourcingService.getScopeSnapshot(pid, cid, actor),
          getExistingFieldLabelsByItemId: (pid, actor) =>
            this.sourcingService.getExistingFieldLabelsByItemId(pid, actor),
        },
        input,
        ctx,
      ),
    );
  }
}

@McpTools({ prefix: 'follow_' })
export class FollowMcpTools {
  constructor(private readonly sourcingService: SourcingService) {}

  @McpTool({
    title: '查询询价跟进待处理清单',
    description:
      '返回指定项目全部询价邀请的跟进状态（是否等待报价、是否有待发变更草稿或报价暂存草稿、是否已被更高轮次替代、未清澄清数及最近往来），可设 onlyOpenActions=true 仅看当前活跃轮次中待推进项。失败码：MCP_USER_REQUIRED、NOT_FOUND、INVALID_CURSOR。',
    inputSchema: FollowListInput,
    outputSchema: FollowListOutput,
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  })
  async list(
    input: Infer<typeof FollowListInput>,
    ctx: McpContext,
  ): Promise<McpToolResult<typeof FollowListOutput>> {
    return runMcpTool(() =>
      handleFollowList(
        { follow: (pid, actor) => this.sourcingService.follow(actor, pid) },
        input,
        ctx,
      ),
    );
  }
}
