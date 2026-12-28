import { APP_FILTER } from '@nestjs/core';
import { Module } from '@nestjs/common';
import { PlatformModule } from '@lark-apaas/fullstack-nestjs-core';

import { GlobalExceptionFilter } from './common/filters/exception.filter';
import { DocumentsAuthModule } from './modules/documents-auth/documents-auth.module';
import { ProjectRequirementsModule } from './modules/project-requirements/project-requirements.module';
import { SourcingModule } from './modules/sourcing/sourcing.module';
import { ResponsesModule } from './modules/responses/responses.module';
import { EvaluationModule } from './modules/evaluation/evaluation.module';
import { ReportingModule } from './modules/reporting/reporting.module';
import { ProcurementMcpModule } from './mcp/mcp.module';
import { ViewModule } from './modules/view/view.module';

@Module({
  imports: [
    PlatformModule.forRoot({
      mcp: {
        serverName: 'procurement-workbench',
        instructions:
          '选矿厂设备采购工作台，提供 13 个只读查询工具和 19 个受控写入工具，覆盖项目与供应商档案维护、标准设备清单导入与修订、分包方案、首轮与多轮发询、受控原件上传、结构化报价预览与发布、待办核实与三通道澄清闭环；比价分析与正式定标仅限采购负责人在网页工作台人工决策，MCP 不提供比价或定标工具。所有能力按当前登录飞书用户的项目角色（viewer 仅可看、editor/owner 可操作）和看价权严格隔离。先调用 project_search 确认身份权限与 projectId；执行报价正式发布前必须先以强类型 quote 调用 quote_publish_verified(mode=preview) 获取服务端 previewToken 与 previewSummaryMarkdown，原样展示给人工明确确认后再原样 commit；发起新一轮正式报价须传 channel=letter 并附实发询价函附件或先设 notifyImmediately=false 存草稿；网络超时先用 operation_status 核实回执。',
      },
    }),
    // ====== @route-section: business-modules START ======
    DocumentsAuthModule,
    ProjectRequirementsModule,
    SourcingModule,
    ResponsesModule,
    EvaluationModule,
    ReportingModule,
    ProcurementMcpModule,
    // ====== @route-section: business-modules END ======

    // ⚠️ @route-order: last (fallback SPA route)
    ViewModule,
  ],
  providers: [
    {
      provide: APP_FILTER,
      useClass: GlobalExceptionFilter,
    },
  ],
})
export class AppModule {}
