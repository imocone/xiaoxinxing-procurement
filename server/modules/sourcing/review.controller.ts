import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  Post,
  Req,
  Res,
  ParseUUIDPipe,
} from '@nestjs/common';
import { NeedLogin } from '@lark-apaas/fullstack-nestjs-core';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { extractActor } from '@server/common/utils/actor.util';
import {
  validatePlaceReviewIssueInput,
  validateReviewCommandInput,
} from '@server/domain/sourcing-validation';
import { SourcingService } from './sourcing.service';

const uuid = z.string().uuid();

@Controller('api/sourcing/projects/:projectId/review')
@NeedLogin()
export class ReviewController {
  constructor(private readonly service: SourcingService) {}
  @Get('tasks')
  list(@Req() req: Request, @Param('projectId', ParseUUIDPipe) pid: string) {
    return this.service.reviewTasks(pid, extractActor(req));
  }
  @Post('comparison')
  @HttpCode(200)
  comparison(@Req() req: Request, @Param('projectId', ParseUUIDPipe) pid: string, @Body() body: unknown) {
    const ids = z.object({ versionIds: z.array(uuid).min(1) }).safeParse(body);
    if (!ids.success) throw new BadRequestException('请核对报价版本');
    return this.service.comparisonReviews(pid, extractActor(req), [...new Set(ids.data.versionIds)]);
  }
  @Post()
  save(
    @Req() req: Request,
    @Param('projectId', ParseUUIDPipe) pid: string,
    @Body() body: unknown,
  ) {
    return this.service.reviewCommand(pid, extractActor(req), validateReviewCommandInput(body));
  }
  // One-time placement of a legacy Skill issue. No edit to the original finding.
  @Post('issue-group')
  async group(@Req() req: Request, @Param('projectId', ParseUUIDPipe) pid:string, @Body() body:unknown) {
    return this.service.placeReviewIssue(pid, extractActor(req), validatePlaceReviewIssueInput(body));
  }
  @Get('documents/:documentId/pdf')
  async source(
    @Req() req: Request,
    @Param('projectId', ParseUUIDPipe) pid: string,
    @Param('documentId', ParseUUIDPipe) doc: string,
    @Res() res: Response,
  ) {
    const data = await this.service.reviewPdf(pid, extractActor(req), doc);
    res
      .set({
        'Content-Type': 'application/pdf',
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
      })
      .send(data);
  }
}
