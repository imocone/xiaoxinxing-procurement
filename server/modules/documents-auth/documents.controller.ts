import { Body, Controller, Delete, Get, Param, Post, Req, Res } from '@nestjs/common';
import { NeedLogin } from '@lark-apaas/fullstack-nestjs-core';
import type { Request, Response } from 'express';
import { extractActor } from '@server/common/utils/actor.util';
import { ParseUuidNotFoundPipe } from '@server/common/pipes/uuid-param.pipe';
import type {
  DocumentDto,
  RegisterDocumentRequest,
  StageDocumentChunkRequest,
  StageDocumentChunkResponse,
  UploadDocumentRequest,
  UpsertReviewPreviewRequest,
} from '@shared/api.interface';
import { DocumentsService } from './documents.service';

@Controller('api/documents')
@NeedLogin()
export class DocumentsController {
  constructor(private readonly documentsService: DocumentsService) {}

  @Get('project/:projectId')
  async listByProject(
    @Req() req: Request,
    @Param('projectId', ParseUuidNotFoundPipe) projectId: string,
  ): Promise<{ items: DocumentDto[] }> {
    const items: DocumentDto[] = await this.documentsService.listByProject(
      projectId,
      extractActor(req),
    );
    return { items };
  }

  @Get('suppliers/:supplierId/qualifications')
  async listSupplierQualifications(
    @Req() req: Request,
    @Param('supplierId', ParseUuidNotFoundPipe) supplierId: string,
  ): Promise<{ items: DocumentDto[] }> {
    const items: DocumentDto[] =
      await this.documentsService.listSupplierQualifications(supplierId, extractActor(req));
    return { items };
  }

  @Get(':documentId/content')
  async downloadContent(
    @Req() req: Request,
    @Param('documentId', ParseUuidNotFoundPipe) documentId: string,
    @Res() res: Response,
  ): Promise<void> {
    const rawIfNoneMatch = req.headers['if-none-match'];
    const ifNoneMatch = typeof rawIfNoneMatch === 'string' ? rawIfNoneMatch : undefined;
    const file = await this.documentsService.downloadDocumentContent(
      documentId,
      extractActor(req),
      ifNoneMatch,
    );
    const encodedName = encodeURIComponent(file.fileName).replace(/'/g, '%27');
    const disp = file.inline ? 'inline' : 'attachment';
    const headers: Record<string, string> = {
      'Content-Type': file.contentType,
      'Content-Disposition': `${disp}; filename*=UTF-8''${encodedName}`,
      'Cache-Control': file.etag ? 'private, max-age=0, must-revalidate' : 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
    };
    if (file.etag) headers.ETag = file.etag;
    if (!('bytes' in file)) {
      res.set(headers).status(304).end();
      return;
    }
    res.set(headers).send(file.bytes);
  }

  @Get(':documentId')
  async getDetail(
    @Req() req: Request,
    @Param('documentId', ParseUuidNotFoundPipe) documentId: string,
  ): Promise<DocumentDto> {
    return this.documentsService.getDocumentDetail(documentId, extractActor(req));
  }

  @Post()
  async register(
    @Req() req: Request,
    @Body() dto: RegisterDocumentRequest,
  ): Promise<DocumentDto> {
    return this.documentsService.registerDocument(dto, extractActor(req));
  }

  @Post('upload')
  async uploadAndRegister(
    @Req() req: Request,
    @Body() dto: UploadDocumentRequest,
  ): Promise<DocumentDto> {
    return this.documentsService.uploadAndRegisterDocument(dto, extractActor(req));
  }

  @Post('upload/chunk')
  async stageChunk(
    @Req() req: Request,
    @Body() dto: StageDocumentChunkRequest,
  ): Promise<StageDocumentChunkResponse> {
    return this.documentsService.stageDocumentChunk(dto, extractActor(req));
  }

  @Post('projects/:projectId/:documentId/review-preview')
  async upsertReviewPreview(
    @Req() req: Request,
    @Param('projectId', ParseUuidNotFoundPipe) projectId: string,
    @Param('documentId', ParseUuidNotFoundPipe) documentId: string,
    @Body() dto: UpsertReviewPreviewRequest,
  ): Promise<{ id: string; documentId: string; sourceSha256: string; pageCount: number }> {
    return this.documentsService.upsertReviewPreview(projectId, documentId, dto, extractActor(req));
  }

  @Delete(':documentId')
  async remove(
    @Req() req: Request,
    @Param('documentId', ParseUuidNotFoundPipe) documentId: string,
  ): Promise<{ deleted: true; documentId: string }> {
    return this.documentsService.deleteDocument(documentId, extractActor(req));
  }
}
