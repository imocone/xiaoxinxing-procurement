import { Module } from '@nestjs/common';
import { EvaluationModule } from '@server/modules/evaluation/evaluation.module';
import { ProjectRequirementsModule } from '@server/modules/project-requirements/project-requirements.module';
import { ResponsesModule } from '@server/modules/responses/responses.module';
import { SourcingModule } from '@server/modules/sourcing/sourcing.module';
import { ReportingController } from './reporting.controller';
import { ReportingService } from './reporting.service';

@Module({
  imports: [ProjectRequirementsModule, SourcingModule, ResponsesModule, EvaluationModule],
  controllers: [ReportingController],
  providers: [ReportingService],
  exports: [ReportingService],
})
export class ReportingModule {}
