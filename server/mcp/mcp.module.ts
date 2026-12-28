import { Module } from '@nestjs/common';
import { EvaluationModule } from '@server/modules/evaluation/evaluation.module';
import { ProjectRequirementsModule } from '@server/modules/project-requirements/project-requirements.module';
import { ReportingModule } from '@server/modules/reporting/reporting.module';
import { ResponsesModule } from '@server/modules/responses/responses.module';
import { SourcingModule } from '@server/modules/sourcing/sourcing.module';
import {
  DocumentMcpTools,
  ItemMcpTools,
  PackageMcpTools,
  SupplierMcpTools,
} from './tools/catalog.tools';
import { ProjectsMcpTools } from './tools/projects.tools';
import {
  ClarificationMcpTools,
  CorrespondenceMcpTools,
  OperationMcpTools,
  ProposalMcpTools,
  QuoteMcpTools,
  ReviewMcpTools,
} from './tools/quotes-evaluation.tools';
import {
  FollowMcpTools,
  InquiryMcpTools,
  ScopeMcpTools,
} from './tools/sourcing.tools';

@Module({
  imports: [
    ProjectRequirementsModule,
    SourcingModule,
    ResponsesModule,
    EvaluationModule,
    ReportingModule,
  ],
  providers: [
    ProjectsMcpTools,
    SupplierMcpTools,
    ItemMcpTools,
    PackageMcpTools,
    DocumentMcpTools,
    InquiryMcpTools,
    ScopeMcpTools,
    FollowMcpTools,
    ProposalMcpTools,
    QuoteMcpTools,
    ReviewMcpTools,
    OperationMcpTools,
    CorrespondenceMcpTools,
    ClarificationMcpTools,
  ],
})
export class ProcurementMcpModule {}
