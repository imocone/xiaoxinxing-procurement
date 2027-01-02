import { Body, Controller, Get, Param, Post, Req, Res } from '@nestjs/common';
import { NeedLogin } from '@lark-apaas/fullstack-nestjs-core';
import type { Request, Response } from 'express';
import { extractActor } from '@server/common/utils/actor.util';
import { ParseUuidNotFoundPipe } from '@server/common/pipes/uuid-param.pipe';
import type {
  ExportBudgetExcelRequest,
  ExportLiveComparisonExcelRequest,
  ProjectOverviewResponse,
} from '@shared/api.interface';
import { ReportingService } from './reporting.service';

@Controller('api/reporting')
@NeedLogin()
export class ReportingController {
  constructor(private readonly reportingService: ReportingService) {}

  @Get('projects/:projectId/overview')
  async getOverview(
    @Req() req: Request,
    @Param('projectId', ParseUuidNotFoundPipe) projectId: string,
  ): Promise<ProjectOverviewResponse> {
    return this.reportingService.getProjectOverview(projectId, extractActor(req));
  }

  @Get('projects/:projectId/scenarios/:scenarioId/export-excel')
  async exportScenarioExcel(
    @Req() req: Request,
    @Res() res: Response,
    @Param('projectId', ParseUuidNotFoundPipe) projectId: string,
    @Param('scenarioId', ParseUuidNotFoundPipe) scenarioId: string,
  ): Promise<void> {
    const { fileName, buffer } = await this.reportingService.exportScenarioExcel(
      projectId,
      scenarioId,
      extractActor(req),
    );
    const encoded: string = encodeURIComponent(fileName);
    res.setHeader(
      'Content-Type',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    );
    res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encoded}`);
    res.send(buffer);
  }

  @Post('projects/:projectId/comparison/export-excel')
  async exportLiveComparisonExcel(
    @Req() req: Request,
    @Res() res: Response,
    @Param('projectId', ParseUuidNotFoundPipe) projectId: string,
    @Body() dto: ExportLiveComparisonExcelRequest,
  ): Promise<void> {
    const { fileName, buffer } = await this.reportingService.exportLiveComparisonExcel(
      projectId,
      dto,
      extractActor(req),
    );
    const encoded: string = encodeURIComponent(fileName);
    res.setHeader(
      'Content-Type',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    );
    res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encoded}`);
    res.send(buffer);
  }

  @Post('projects/:projectId/budget/export-excel')
  async exportProjectBudgetExcel(
    @Req() req: Request,
    @Res() res: Response,
    @Param('projectId', ParseUuidNotFoundPipe) projectId: string,
    @Body() dto: ExportBudgetExcelRequest,
  ): Promise<void> {
    const { fileName, buffer } = await this.reportingService.exportProjectBudgetExcel(
      projectId,
      dto,
      extractActor(req),
    );
    const encoded: string = encodeURIComponent(fileName);
    res.setHeader(
      'Content-Type',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    );
    res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encoded}`);
    res.send(buffer);
  }
}
