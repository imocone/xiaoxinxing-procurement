import { Global, Module } from '@nestjs/common';
import { AccessGuardService } from './access-guard.service';
import { DocumentsController } from './documents.controller';
import { DocumentsService } from './documents.service';
import { OperationReceiptsService } from './operation-receipts.service';
import { ProjectMembersController } from './project-members.controller';
import { ProjectMembersService } from './project-members.service';

@Global()
@Module({
  controllers: [DocumentsController, ProjectMembersController],
  providers: [AccessGuardService, DocumentsService, OperationReceiptsService, ProjectMembersService],
  exports: [AccessGuardService, DocumentsService, OperationReceiptsService, ProjectMembersService],
})
export class DocumentsAuthModule {}
