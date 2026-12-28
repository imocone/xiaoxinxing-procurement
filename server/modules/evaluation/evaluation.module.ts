import { Module } from '@nestjs/common';
import { ProjectRequirementsModule } from '@server/modules/project-requirements/project-requirements.module';
import { ResponsesModule } from '@server/modules/responses/responses.module';
import { EvaluationController } from './evaluation.controller';
import { EvaluationService } from './evaluation.service';

@Module({
  imports: [ProjectRequirementsModule, ResponsesModule],
  controllers: [EvaluationController],
  providers: [EvaluationService],
  exports: [EvaluationService],
})
export class EvaluationModule {}
