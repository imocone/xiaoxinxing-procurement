import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Req,
} from '@nestjs/common';
import { NeedLogin } from '@lark-apaas/fullstack-nestjs-core';
import type { Request } from 'express';
import { extractActor } from '@server/common/utils/actor.util';
import type {
  AddAdminMemberRequest,
  SaveUserAccessRequest,
  UpsertProjectMemberRequest,
} from '@shared/api.interface';
import { ProjectMembersService } from './project-members.service';

@Controller('api')
@NeedLogin()
export class ProjectMembersController {
  constructor(private readonly membersService: ProjectMembersService) {}

  @Get('auth/me')
  getMe(@Req() req: Request) {
    return this.membersService.getCurrentUserAccess(extractActor(req));
  }

  @Get('projects/:projectId/members')
  listProjectMembers(
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Req() req: Request,
  ) {
    return this.membersService.listProjectMembers(projectId, extractActor(req));
  }

  @Put('projects/:projectId/members')
  upsertProjectMember(
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Body() body: UpsertProjectMemberRequest,
    @Req() req: Request,
  ) {
    return this.membersService.upsertProjectMember(projectId, body, extractActor(req));
  }

  @Delete('projects/:projectId/members/:userId')
  removeProjectMember(
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Param('userId') userId: string,
    @Req() req: Request,
  ) {
    return this.membersService.removeProjectMember(projectId, userId, extractActor(req));
  }

  @Get('admin/members')
  listAdmins(@Req() req: Request) {
    return this.membersService.listAdminMembers(extractActor(req));
  }

  @Post('admin/members')
  addAdmin(@Body() body: AddAdminMemberRequest, @Req() req: Request) {
    return this.membersService.addAdminMember(body, extractActor(req));
  }

  @Delete('admin/members/:userId')
  removeAdmin(@Param('userId') userId: string, @Req() req: Request) {
    return this.membersService.removeAdminMember(userId, extractActor(req));
  }

  @Get('admin/users')
  listUserAccessDirectory(@Req() req: Request) {
    return this.membersService.listUserAccessDirectory(extractActor(req));
  }

  @Put('admin/users/:userId/access')
  saveUserAccess(
    @Param('userId') userId: string,
    @Body() body: SaveUserAccessRequest,
    @Req() req: Request,
  ) {
    return this.membersService.saveUserAccess(userId, body, extractActor(req));
  }

  @Post('admin/users/search')
  searchUsers(@Body() body: { query?: string }, @Req() req: Request) {
    if (!body || typeof body.query !== 'string') {
      throw new BadRequestException('请输入搜索关键词');
    }
    return this.membersService.searchInternalUsers(body.query, extractActor(req));
  }
}
