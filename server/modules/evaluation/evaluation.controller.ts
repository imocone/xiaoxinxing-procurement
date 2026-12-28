import type {AwardChange} from '@shared/api.interface';
import { Body, Controller, Get, Param, Patch, Post, Query, Req } from '@nestjs/common';
import { NeedLogin } from '@lark-apaas/fullstack-nestjs-core';
import type { Request } from 'express';
import { extractActor } from '@server/common/utils/actor.util';
import {
  ParseOptionalUuidQueryPipe,
  ParseUuidNotFoundPipe,
} from '@server/common/pipes/uuid-param.pipe';
import type {
  ClarificationDto,
  ComparisonEvaluationResponse,
  ComparisonScenarioDto,
  ComparisonScenarioSummaryDto,
  CreateClarificationRequest,
  CreateReviewRecordRequest,
  EvaluateComparisonRequest,
  PackageCompareTargetsResponse,
  ResolveClarificationRequest,
  ReviewRecordDto,
  SaveComparisonScenarioRequest,
  SendClarificationBatchRequest,
} from '@shared/api.interface';
import { EvaluationService } from './evaluation.service';

@Controller('api/evaluation')
@NeedLogin()
export class EvaluationController {
  constructor(private readonly evaluationService: EvaluationService) {}

  @Get('projects/:projectId/awards')
  awards(
    @Req() req: Request,
    @Param('projectId', ParseUuidNotFoundPipe) projectId: string,
  ) {
    return this.evaluationService.awards(projectId, extractActor(req));
  }

  @Post('projects/:projectId/awards')
  decide(
    @Req() req: Request,
    @Param('projectId', ParseUuidNotFoundPipe) projectId: string,
    @Body() dto: { changes: AwardChange[]; idempotencyKey: string },
  ) {
    return this.evaluationService.decide(projectId, dto, extractActor(req));
  }

  @Get('projects/:projectId/clarifications')
  async listClarifications(
    @Req() req: Request,
    @Param('projectId', ParseUuidNotFoundPipe) projectId: string,
    @Query('invitationId', ParseOptionalUuidQueryPipe) invitationId?: string,
  ): Promise<{ items: ClarificationDto[] }> {
    return {
      items: await this.evaluationService.listClarifications(
        projectId,
        extractActor(req),
        invitationId,
      ),
    };
  }

  @NeedLogin()
  @Post('projects/:projectId/clarifications')
  async createClarification(
    @Req() req: Request,
    @Param('projectId', ParseUuidNotFoundPipe) projectId: string,
    @Body() dto: CreateClarificationRequest,
  ): Promise<ClarificationDto> {
    return this.evaluationService.createClarification(projectId, dto, extractActor(req));
  }

  @NeedLogin()
  @Post('projects/:projectId/clarifications/send-batch')
  async sendClarificationBatch(
    @Req() req: Request,
    @Param('projectId', ParseUuidNotFoundPipe) projectId: string,
    @Body() dto: SendClarificationBatchRequest,
  ) {
    return this.evaluationService.sendClarificationBatch(projectId, dto, extractActor(req));
  }

  @NeedLogin()
  @Patch('projects/:projectId/clarifications/:clarificationId')
  async resolveClarification(
    @Req() req: Request,
    @Param('projectId', ParseUuidNotFoundPipe) projectId: string,
    @Param('clarificationId', ParseUuidNotFoundPipe) clarificationId: string,
    @Body() dto: ResolveClarificationRequest,
  ) {
    return this.evaluationService.resolveClarification(
      projectId,
      clarificationId,
      dto,
      extractActor(req),
    );
  }

  @Get('projects/:projectId/reviews')
  async listReviews(
    @Req() req: Request,
    @Param('projectId', ParseUuidNotFoundPipe) projectId: string,
  ): Promise<{ items: ReviewRecordDto[] }> {
    return { items: await this.evaluationService.listReviews(projectId, extractActor(req)) };
  }

  @NeedLogin()
  @Post('projects/:projectId/reviews')
  async createReview(
    @Req() req: Request,
    @Param('projectId', ParseUuidNotFoundPipe) projectId: string,
    @Body() dto: CreateReviewRecordRequest,
  ): Promise<ReviewRecordDto> {
    return this.evaluationService.createReview(projectId, dto, extractActor(req));
  }

  @Post('projects/:projectId/comparison/evaluate')
  async evaluate(
    @Req() req: Request,
    @Param('projectId', ParseUuidNotFoundPipe) projectId: string,
    @Body() dto: EvaluateComparisonRequest,
  ): Promise<ComparisonEvaluationResponse> {
    return this.evaluationService.evaluateComparison(projectId, dto, extractActor(req));
  }

  @Get('projects/:projectId/packages/:packageId/compare-targets')
  async getPackageCompareTargets(
    @Req() req: Request,
    @Param('projectId', ParseUuidNotFoundPipe) projectId: string,
    @Param('packageId', ParseUuidNotFoundPipe) packageId: string,
  ): Promise<PackageCompareTargetsResponse> {
    return this.evaluationService.getPackageCompareTargets(projectId, packageId, extractActor(req));
  }

  @Get('projects/:projectId/comparison/scenarios')
  async listScenarios(
    @Req() req: Request,
    @Param('projectId', ParseUuidNotFoundPipe) projectId: string,
  ): Promise<{ items: ComparisonScenarioSummaryDto[] }> {
    return {
      items: await this.evaluationService.listComparisonScenarios(projectId, extractActor(req)),
    };
  }

  @Get('projects/:projectId/comparison/scenarios/:scenarioId')
  async getScenario(
    @Req() req: Request,
    @Param('projectId', ParseUuidNotFoundPipe) projectId: string,
    @Param('scenarioId', ParseUuidNotFoundPipe) scenarioId: string,
  ): Promise<ComparisonScenarioDto> {
    return this.evaluationService.getComparisonScenario(
      projectId,
      scenarioId,
      extractActor(req),
    );
  }

  @NeedLogin()
  @Post('projects/:projectId/comparison/scenarios')
  async saveScenario(
    @Req() req: Request,
    @Param('projectId', ParseUuidNotFoundPipe) projectId: string,
    @Body() dto: SaveComparisonScenarioRequest,
  ) {
    return this.evaluationService.saveComparisonScenario(projectId, dto, extractActor(req));
  }
}
