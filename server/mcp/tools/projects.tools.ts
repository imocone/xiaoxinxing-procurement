import {
  McpTool,
  McpTools,
  type Infer,
  type McpContext,
  type McpToolResult,
} from '@lark-apaas/fullstack-nestjs-core';
import { AccessGuardService } from '@server/modules/documents-auth/access-guard.service';
import { ProjectsSuppliersService } from '@server/modules/project-requirements/projects-suppliers.service';
import { ReportingService } from '@server/modules/reporting/reporting.service';
import {
  ProjectDeleteInput,
  ProjectDeleteOutput,
  ProjectSaveInput,
  ProjectSaveOutput,
  handleProjectDelete,
  handleProjectSave,
} from '@server/mcp/handlers/crud.handler';
import {
  ProjectOverviewInput,
  ProjectOverviewOutput,
  SearchProjectsInput,
  SearchProjectsOutput,
  handleProjectOverview,
  handleProjectSearch,
} from '@server/mcp/handlers/projects.handler';
import { runMcpTool } from '@server/mcp/tools/mcp-runtime';

@McpTools({ prefix: 'project_' })
export class ProjectsMcpTools {
  constructor(
    private readonly projectsService: ProjectsSuppliersService,
    private readonly reportingService: ReportingService,
    private readonly accessGuard: AccessGuardService,
  ) {}

  @McpTool({
    title: '查询当前身份与可见采购项目',
    description:
      '返回当前登录飞书用户在采购系统中的身份信息、企业供应商维护资格，以及其有权访问的采购项目列表（含各项目的 myRole、canWrite、canViewPrice 权限）。任何采购问答或操作前应先调用此工具确认身份、权限与 projectId；支持按 keyword（编号或名称）和 status 筛选，超出单页用 nextCursor 翻页。失败码：MCP_USER_REQUIRED、INVALID_CURSOR。',
    inputSchema: SearchProjectsInput,
    outputSchema: SearchProjectsOutput,
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  })
  async search(
    input: Infer<typeof SearchProjectsInput>,
    ctx: McpContext,
  ): Promise<McpToolResult<typeof SearchProjectsOutput>> {
    return runMcpTool(() =>
      handleProjectSearch(
        {
          listProjects: (actor) => this.projectsService.listProjects(actor),
          getCallerCapabilities: (actor) => this.accessGuard.getCallerCapabilities(actor),
        },
        input,
        ctx,
      ),
    );
  }

  @McpTool({
    title: '查看采购项目全局进度与分包阻塞总览',
    description:
      '按 projectId 返回项目全局汇总指标（主项/子项设备数、发询厂家、已收来件、已核验与挂起数、未清澄清、逾期数）、各供应商邀请进度及当前卡点责任方，以及分包推进进度。无看价权限成员同样可查看非价格进度与缺件状态，绝不泄露金额。失败码：MCP_USER_REQUIRED、NOT_FOUND。',
    inputSchema: ProjectOverviewInput,
    outputSchema: ProjectOverviewOutput,
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  })
  async overview(
    input: Infer<typeof ProjectOverviewInput>,
    ctx: McpContext,
  ): Promise<McpToolResult<typeof ProjectOverviewOutput>> {
    return runMcpTool(() =>
      handleProjectOverview(
        {
          getProjectOverview: (pid, actor) => this.reportingService.getProjectOverview(pid, actor),
          assertProjectAccess: (pid, actor) => this.accessGuard.assertProjectAccess(pid, actor),
        },
        input,
        ctx,
      ),
    );
  }

  @McpTool({
    title: '新建或修改采购项目基础信息',
    description:
      '不传 projectId 时新建采购项目（必填 code 与 name）；传入 projectId 时修改已有项目名称、说明、默认币种、状态或参数同义字段（必填 expectedLockVersion）。失败码：MCP_USER_REQUIRED、FORBIDDEN、CONFLICT、INVALID_INPUT。',
    inputSchema: ProjectSaveInput,
    outputSchema: ProjectSaveOutput,
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
  })
  async save(
    input: Infer<typeof ProjectSaveInput>,
    ctx: McpContext,
  ): Promise<McpToolResult<typeof ProjectSaveOutput>> {
    return runMcpTool(() =>
      handleProjectSave(
        {
          createProject: (dto, actor) => this.projectsService.createProject(dto, actor),
          updateProject: (pid, dto, actor) => this.projectsService.updateProject(pid, dto, actor),
        },
        input,
        ctx,
      ),
    );
  }

  @McpTool({
    title: '删除采购项目（仅项目负责人）',
    description:
      '删除指定采购项目及其项目内业务记录；严格要求项目 owner 权限，删除前须获人工明确确认。失败码：MCP_USER_REQUIRED、FORBIDDEN、NOT_FOUND。',
    inputSchema: ProjectDeleteInput,
    outputSchema: ProjectDeleteOutput,
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
  })
  async delete(
    input: Infer<typeof ProjectDeleteInput>,
    ctx: McpContext,
  ): Promise<McpToolResult<typeof ProjectDeleteOutput>> {
    return runMcpTool(() =>
      handleProjectDelete(
        {
          deleteProject: (pid, actor) => this.projectsService.deleteProject(pid, actor),
        },
        input,
        ctx,
      ),
    );
  }
}
