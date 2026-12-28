import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Param,
  Post,
  Req,
  Res,
  ServiceUnavailableException,
} from '@nestjs/common';
import { NeedLogin } from '@lark-apaas/fullstack-nestjs-core';
import type { Request, Response } from 'express';
import type {
  ClarificationAction,
  LetterContent,
  LetterTemplate,
  SavedTemplate,
} from '@shared/api.interface';
import { extractActor } from '@server/common/utils/actor.util';
import { buildLetterDocx, renderLetterPdf } from '@server/domain/letter-export';
import {
  assertLetterUuid,
  validateClarificationActionInput,
  validateLetterContentInput,
  validateSaveLetterTemplatePayload,
} from '@server/domain/sourcing-validation';
import { SourcingService } from './sourcing.service';

@Controller('api/sourcing/projects/:projectId/letters')
@NeedLogin()
export class LettersController {
  constructor(private readonly service: SourcingService) {}
  @Get()
  async list(@Req() req: Request, @Param('projectId') project: string): Promise<SavedTemplate[]> {
    return this.service.listLetters(assertLetterUuid(project), extractActor(req));
  }
  @Post()
  async save(
    @Req() req: Request,
    @Param('projectId') project: string,
    @Body() dto: { template: LetterTemplate & Partial<SavedTemplate>; idempotencyKey: string },
  ): Promise<SavedTemplate> {
    return this.service.letterCommand(
      assertLetterUuid(project),
      extractActor(req),
      validateSaveLetterTemplatePayload(dto),
    );
  }
  @Post('action')
  async action(
    @Req() req: Request,
    @Param('projectId') project: string,
    @Body() dto: ClarificationAction,
  ): Promise<{ id: string }> {
    return this.service.letterCommand(
      assertLetterUuid(project),
      extractActor(req),
      validateClarificationActionInput(dto),
    );
  }
  @Post(':format')
  async download(
    @Req() req: Request,
    @Param('projectId') project: string,
    @Param('format') format: string,
    @Body() body: LetterContent,
    @Res() res: Response,
  ): Promise<void> {
    if (format !== 'docx' && format !== 'pdf') throw new BadRequestException('仅支持 Word 和 PDF');
    await this.service.checkLetterAccess(assertLetterUuid(project), extractActor(req));
    const letter = validateLetterContentInput(body);
    let bytes = await buildLetterDocx(letter);
    if (format === 'pdf') {
      try {
        bytes = await renderLetterPdf(bytes);
      } catch {
        throw new ServiceUnavailableException('当前环境无法转换 PDF，请先下载 Word 文件');
      }
    }
    res.setHeader(
      'Content-Type',
      format === 'pdf'
        ? 'application/pdf'
        : 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    );
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('Content-Disposition', 'attachment; filename="letter.' + format + '"');
    res.send(bytes);
  }
}
