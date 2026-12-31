import { BadRequestException, Body, Controller, Delete, Get, Param, Post, Query, Req } from '@nestjs/common';
import { NeedLogin } from '@lark-apaas/fullstack-nestjs-core';
import type { Request } from 'express';
import { extractActor } from '@server/common/utils/actor.util';
import {
  ParseOptionalUuidQueryPipe,
  ParseUuidNotFoundPipe,
} from '@server/common/pipes/uuid-param.pipe';
import { computePayloadHash } from '@server/domain';
import { OperationReceiptsService } from '@server/modules/documents-auth/operation-receipts.service';
import type {
  CreateProposalRequest,
  PublishProposalVersionRequest,
  SaveProposalDraftRequest,
  SupplierProposalDto,
} from '@shared/api.interface';
import { ResponsesService } from './responses.service';

@Controller('api/responses')
@NeedLogin()
export class ResponsesController {
  constructor(
    private readonly responsesService: ResponsesService,
    private readonly operationReceipts: OperationReceiptsService,
  ) {}

  @Get('projects/:projectId/proposals')
  async listProposals(
    @Req() req: Request,
    @Param('projectId', ParseUuidNotFoundPipe) projectId: string,
    @Query('invitationId', ParseOptionalUuidQueryPipe) invitationId?: string,
  ): Promise<{ items: SupplierProposalDto[] }> {
    return {
      items: await this.responsesService.listProposalsByProject(
        projectId,
        extractActor(req),
        invitationId,
      ),
    };
  }

  @NeedLogin()
  @Post('projects/:projectId/proposals')
  async createProposal(
    @Req() req: Request,
    @Param('projectId', ParseUuidNotFoundPipe) projectId: string,
    @Body() dto: CreateProposalRequest,
  ): Promise<SupplierProposalDto> {
    return this.responsesService.createProposal(projectId, dto, extractActor(req));
  }

  @NeedLogin()
  @Delete('projects/:projectId/proposals/:proposalId')
  async deleteEmptyProposal(
    @Req() req: Request,
    @Param('projectId', ParseUuidNotFoundPipe) projectId: string,
    @Param('proposalId', ParseUuidNotFoundPipe) proposalId: string,
  ) {
    return this.responsesService.deleteEmptyProposal(projectId, proposalId, extractActor(req));
  }

  @NeedLogin()
  @Post('projects/:projectId/proposals/:proposalId/original')
  registerOriginal(
    @Req() req: Request,
    @Param('projectId', ParseUuidNotFoundPipe) projectId: string,
    @Param('proposalId', ParseUuidNotFoundPipe) proposalId: string,
    @Body() original: unknown,
  ) {
    return this.responsesService.registerOriginal(projectId, proposalId, original, extractActor(req));
  }

  @NeedLogin()
  @Post('projects/:projectId/proposals/:proposalId/draft')
  async saveDraft(
    @Req() req: Request,
    @Param('projectId', ParseUuidNotFoundPipe) projectId: string,
    @Param('proposalId', ParseUuidNotFoundPipe) proposalId: string,
    @Body() dto: SaveProposalDraftRequest,
  ): Promise<{ lockVersion: number }> {
    return this.responsesService.saveDraft(projectId, proposalId, dto, extractActor(req));
  }

  @NeedLogin()
  @Post('projects/:projectId/proposals/:proposalId/publish')
  async publishVersion(
    @Req() req: Request,
    @Param('projectId', ParseUuidNotFoundPipe) projectId: string,
    @Param('proposalId', ParseUuidNotFoundPipe) proposalId: string,
    @Body() dto: PublishProposalVersionRequest,
  ) {
    const actor = extractActor(req);
    if (!dto?.receipt) {
      return this.responsesService.publishVersion(projectId, proposalId, dto, actor);
    }
    const canonicalPayload: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(dto as unknown as Record<string, unknown>)) {
      if (k === 'previewReceipt' || k === 'previewToken' || k === 'idempotencyKey' || k === 'payloadHash') continue;
      canonicalPayload[k] = v;
    }
    const canonicalEnvelope = { proposalId, payload: canonicalPayload };
    if (dto.previewReceipt === true) {
      const dryRun = await this.responsesService.publishVersion(projectId, proposalId, dto, actor);
      const receipt = await this.operationReceipts.createPreview({
        projectId,
        operationType: 'quote_publish_verified',
        actor,
        canonicalPayload: canonicalEnvelope,
        summary: {
          proposalId,
          supplierVersionNo: dryRun.supplierVersionNo,
          entryRevision: dryRun.entryRevision,
          lineCount: dryRun.lineCount,
          issueTaskCount: dryRun.issueTasks ? Object.keys(dryRun.issueTasks).length : 0,
        },
        requirePrice: true,
      });
      return {
        ...dryRun,
        previewToken: receipt.previewToken,
        payloadHash: receipt.payloadHash,
        expiresAt: receipt.expiresAt,
      };
    }
    const previewToken = typeof dto.previewToken === 'string' ? dto.previewToken.trim() : '';
    const idempotencyKey = typeof dto.idempotencyKey === 'string' ? dto.idempotencyKey.trim() : '';
    if (!previewToken || !idempotencyKey) {
      throw new BadRequestException(
        '正式提交双读报价必须先执行预演并携带 previewToken 与 idempotencyKey',
      );
    }
    return this.responsesService.publishVersion(projectId, proposalId, dto, actor, {
      previewToken,
      operationType: 'quote_publish_verified',
      payloadHash: computePayloadHash(canonicalEnvelope),
      commitIdempotencyKey: idempotencyKey,
    });
  }
}
