import type {Notice} from '@shared/api.interface';
import { Body, Controller, Get, Param, Patch, Post, Req } from '@nestjs/common';
import { NeedLogin } from '@lark-apaas/fullstack-nestjs-core';
import type { Request } from 'express';
import { extractActor } from '@server/common/utils/actor.util';
import { ParseUuidNotFoundPipe } from '@server/common/pipes/uuid-param.pipe';
import type {
  AcceptListChangeRequest,
  AcceptListChangeResponse,
  ConfirmScopeChangeRequest,
  CorrespondenceDto,
  CreateRfqAndInviteRequest,
  InvitationWorkspaceResponse,
  OpenNextRoundRequest,
  ProjectSupplierDto,
  RecordCorrespondenceRequest,
  UndoSupplierUpdateRequest,
  RfqEventSupplierDto,
  RfqInvitationDto,
  RfqRoundDto,
  SavePendingScopeDraftRequest,
  ScopeDiffResponse,
  UpdateEventSupplierRequest,
  UpdateInvitationMetaRequest,
  UpdateProjectSupplierRequest,
  WorkbenchSupplierNodeDto,
} from '@shared/api.interface';
import { SourcingService } from './sourcing.service';

@Controller('api/sourcing')
@NeedLogin()
export class SourcingController {
  constructor(private readonly sourcingService: SourcingService) {}

  @Get('follow')
  followAll(@Req() req:Request){return this.sourcingService.follow(extractActor(req))}
  @Get('projects/:projectId/follow')
  follow(@Req() req:Request,@Param('projectId', ParseUuidNotFoundPipe) id:string){return this.sourcingService.follow(extractActor(req),id)}
  @Post('projects/:projectId/notice')
  notice(@Req() req:Request,@Param('projectId', ParseUuidNotFoundPipe) id:string,@Body() dto:Notice){
    return this.sourcingService.notice(id,dto,extractActor(req));
  }

  @Get('suppliers/:supplierId/history')
  async supplierHistory(
    @Req() req: Request,
    @Param('supplierId', ParseUuidNotFoundPipe) supplierId: string,
  ) {
    return { items: await this.sourcingService.listSupplierHistory(supplierId, extractActor(req)) };
  }

  @Get('projects/:projectId/workbench-tree')
  async getWorkbenchTree(
    @Req() req: Request,
    @Param('projectId', ParseUuidNotFoundPipe) projectId: string,
  ): Promise<{ items: WorkbenchSupplierNodeDto[] }> {
    return {
      items: await this.sourcingService.getWorkbenchTree(projectId, extractActor(req)),
    };
  }

  @NeedLogin()
  @Patch('projects/:projectId/project-suppliers/:supplierId')
  async updateProjectSupplier(
    @Req() req: Request,
    @Param('projectId', ParseUuidNotFoundPipe) projectId: string,
    @Param('supplierId', ParseUuidNotFoundPipe) supplierId: string,
    @Body() dto: UpdateProjectSupplierRequest,
  ): Promise<ProjectSupplierDto> {
    return this.sourcingService.updateProjectSupplier(
      projectId,
      supplierId,
      dto,
      extractActor(req),
    );
  }

  @NeedLogin()
  @Patch('projects/:projectId/events/:eventKey/suppliers/:supplierId')
  async updateEventSupplier(
    @Req() req: Request,
    @Param('projectId', ParseUuidNotFoundPipe) projectId: string,
    @Param('eventKey') eventKey: string,
    @Param('supplierId', ParseUuidNotFoundPipe) supplierId: string,
    @Body() dto: UpdateEventSupplierRequest,
  ): Promise<RfqEventSupplierDto> {
    return this.sourcingService.updateEventSupplier(
      projectId,
      eventKey,
      supplierId,
      dto,
      extractActor(req),
    );
  }

  @Get('projects/:projectId/rounds')
  async listRounds(
    @Req() req: Request,
    @Param('projectId', ParseUuidNotFoundPipe) projectId: string,
  ): Promise<{ items: RfqRoundDto[] }> {
    return { items: await this.sourcingService.listRounds(projectId, extractActor(req)) };
  }

  @Get('projects/:projectId/invitations')
  async listInvitations(
    @Req() req: Request,
    @Param('projectId', ParseUuidNotFoundPipe) projectId: string,
  ): Promise<{ items: RfqInvitationDto[] }> {
    return { items: await this.sourcingService.listInvitations(projectId, extractActor(req)) };
  }

  @NeedLogin()
  @Post('projects/:projectId/invite')
  async createRfqAndInvite(
    @Req() req: Request,
    @Param('projectId', ParseUuidNotFoundPipe) projectId: string,
    @Body() dto: CreateRfqAndInviteRequest,
  ) {
    return this.sourcingService.createRfqAndInvite(projectId, dto, extractActor(req));
  }

  @NeedLogin()
  @Post('projects/:projectId/next-round')
  async openNextRound(
    @Req() req: Request,
    @Param('projectId', ParseUuidNotFoundPipe) projectId: string,
    @Body() dto: OpenNextRoundRequest,
  ) {
    return this.sourcingService.openNextRound(projectId, dto, extractActor(req));
  }

  @NeedLogin()
  @Patch('projects/:projectId/invitations/:invitationId')
  async updateInvitation(
    @Req() req: Request,
    @Param('projectId', ParseUuidNotFoundPipe) projectId: string,
    @Param('invitationId', ParseUuidNotFoundPipe) invitationId: string,
    @Body() dto: UpdateInvitationMetaRequest,
  ): Promise<RfqInvitationDto> {
    return this.sourcingService.updateInvitationMeta(
      projectId,
      invitationId,
      dto,
      extractActor(req),
    );
  }

  @Get('projects/:projectId/invitations/:invitationId/correspondence')
  async listCorrespondence(
    @Req() req: Request,
    @Param('projectId', ParseUuidNotFoundPipe) projectId: string,
    @Param('invitationId', ParseUuidNotFoundPipe) invitationId: string,
  ): Promise<{ items: CorrespondenceDto[] }> {
    return {
      items: await this.sourcingService.listCorrespondence(
        projectId,
        invitationId,
        extractActor(req),
      ),
    };
  }

  @NeedLogin()
  @Post('projects/:projectId/invitations/:invitationId/scope-draft')
  async saveScopeDraft(
    @Req() req: Request,
    @Param('projectId', ParseUuidNotFoundPipe) projectId: string,
    @Param('invitationId', ParseUuidNotFoundPipe) invitationId: string,
    @Body() dto: SavePendingScopeDraftRequest,
  ): Promise<CorrespondenceDto> {
    return this.sourcingService.savePendingScopeDraft(
      projectId,
      invitationId,
      dto,
      extractActor(req),
    );
  }

  @NeedLogin()
  @Post('projects/:projectId/invitations/:invitationId/confirm-scope')
  async confirmScope(
    @Req() req: Request,
    @Param('projectId', ParseUuidNotFoundPipe) projectId: string,
    @Param('invitationId', ParseUuidNotFoundPipe) invitationId: string,
    @Body() dto: ConfirmScopeChangeRequest,
  ) {
    return this.sourcingService.confirmScopeChange(
      projectId,
      invitationId,
      dto,
      extractActor(req),
    );
  }

  @NeedLogin()
  @Post('projects/:projectId/invitations/:invitationId/correspondence')
  async recordCorrespondence(
    @Req() req: Request,
    @Param('projectId', ParseUuidNotFoundPipe) projectId: string,
    @Param('invitationId', ParseUuidNotFoundPipe) invitationId: string,
    @Body() dto: RecordCorrespondenceRequest,
  ): Promise<CorrespondenceDto> {
    return this.sourcingService.recordCorrespondence(
      projectId,
      invitationId,
      dto,
      extractActor(req),
    );
  }

  @NeedLogin()
  @Post('projects/:projectId/invitations/:invitationId/correspondence/:correspondenceId/undo')
  async undoSupplierUpdate(
    @Req() req: Request,
    @Param('projectId', ParseUuidNotFoundPipe) projectId: string,
    @Param('invitationId', ParseUuidNotFoundPipe) invitationId: string,
    @Param('correspondenceId', ParseUuidNotFoundPipe) correspondenceId: string,
    @Body() dto: UndoSupplierUpdateRequest,
  ) {
    return this.sourcingService.undoSupplierUpdate(projectId, invitationId, correspondenceId, dto, extractActor(req));
  }

  @NeedLogin()
  @Post('projects/:projectId/invitations/:invitationId/accept-list-change')
  async acceptListChange(
    @Req() req: Request,
    @Param('projectId', ParseUuidNotFoundPipe) projectId: string,
    @Param('invitationId', ParseUuidNotFoundPipe) invitationId: string,
    @Body() dto: AcceptListChangeRequest,
  ): Promise<AcceptListChangeResponse> {
    return this.sourcingService.acceptListChange(
      projectId,
      invitationId,
      dto,
      extractActor(req),
    );
  }

  @NeedLogin()
  @Post('projects/:projectId/invitations/:invitationId/revoke-list-change')
  async revokeListChange(
    @Req() req: Request,
    @Param('projectId', ParseUuidNotFoundPipe) projectId: string,
    @Param('invitationId', ParseUuidNotFoundPipe) invitationId: string,
    @Body() dto: AcceptListChangeRequest,
  ): Promise<AcceptListChangeResponse> {
    return this.sourcingService.revokeListChange(
      projectId,
      invitationId,
      dto,
      extractActor(req),
    );
  }

  @Get('projects/:projectId/invitations/:invitationId/workspace')
  async getInvitationWorkspace(
    @Req() req: Request,
    @Param('projectId', ParseUuidNotFoundPipe) projectId: string,
    @Param('invitationId', ParseUuidNotFoundPipe) invitationId: string,
  ): Promise<InvitationWorkspaceResponse> {
    return this.sourcingService.getInvitationWorkspace(projectId, invitationId, extractActor(req));
  }

  @Get('projects/:projectId/scope/:correspondenceId')
  async getScopeSnapshot(
    @Req() req: Request,
    @Param('projectId', ParseUuidNotFoundPipe) projectId: string,
    @Param('correspondenceId', ParseUuidNotFoundPipe) correspondenceId: string,
  ): Promise<ScopeDiffResponse> {
    return this.sourcingService.getScopeSnapshot(projectId, correspondenceId, extractActor(req));
  }
}
