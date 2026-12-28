import { Module } from '@nestjs/common';
import { ItemsService } from './items.service';
import { PackagingService } from './packaging.service';
import { ProjectRequirementsController } from './project-requirements.controller';
import { ProjectsSuppliersService } from './projects-suppliers.service';

@Module({
  controllers: [ProjectRequirementsController],
  providers: [ProjectsSuppliersService, ItemsService, PackagingService],
  exports: [ProjectsSuppliersService, ItemsService, PackagingService],
})
export class ProjectRequirementsModule {}
