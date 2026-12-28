import type { InvitationStatus, ReviewVerdict } from './enums';
import type { InquiryWaitingOn } from '../inquiry-state';
import type { CorrespondenceDto, ScopeDiffResponse } from './sourcing';
import type { SupplierProposalDto } from './responses';
import type { ClarificationDto, ReviewRecordDto } from './evaluation';

export interface InvitationProgressRow {
  invitationId: string;
  roundId: string;
  eventKey: string;
  roundTitle: string;
  roundNo: number;
  supplierId: string;
  supplierName: string;
  supplierShortName: string | null;
  isEliminated?: boolean;
  status: InvitationStatus;
  ownerName: string | null;
  dueDate: string | null;
  isOverdue: boolean;
  scopeItemCount: number;
  pendingDraftCount: number;
  /** 四项独立进度（绝不压成一个含糊的“已报价”） */
  hasInboundAttachments: boolean;
  latestAttachmentAt: string | null;
  hasStructuredQuoteForCurrentScope: boolean;
  originalStatus?: 'verified' | 'held';
  internalOpen?: number;
  latestVersionLabel: string | null;
  latestVersionMissingDocs: string[];
  latestTechVerdict: ReviewVerdict | null;
  techVerdictStale: boolean;
  /** 两层客观就绪状态（资料齐全 / 无阻断待办） */
  docsReady?: boolean;
  noOpenBlockers?: boolean;
  techReadinessLabel?: string;
  approvedProposalLabel?: string | null;
  openClarificationCount: number;
  /** 当前等谁与卡点 */
  waitingOn: InquiryWaitingOn;
  waitingOnLabel: string;
  currentBlocker: string;
  nextActionNote: string | null;
  nextActionOwner: string | null;
  packageNames: string[];
}

export interface PackageScheduleRow {
  packageId: string;
  planId: string;
  planName: string;
  packageCode: string;
  packageName: string;
  ownerName: string | null;
  targetDueDate: string | null;
  demandItemCount: number;
  invitedSupplierCount: number;
  receivedAttachmentSupplierCount: number;
  quotedCurrentScopeSupplierCount: number;
  techAcceptableSupplierCount: number;
  openClarificationCount: number;
  overdueInvitationCount: number;
  hasValidComparisonScenario: boolean;
  topBlocker: string;
}

export interface ProjectOverviewResponse {
  projectId: string;
  projectName: string;
  projectCode: string;
  myRole?: import('./enums').ProjectMemberRole;
  canWrite?: boolean;
  canViewPrice?: boolean;
  canManageMembers?: boolean;
  summary: {
    totalDemandItems: number;
    totalMainDemandItems?: number;
    totalSubDemandItems?: number;
    totalGroupItems: number;
    invitedUniqueSuppliers: number;
    eliminatedUniqueSuppliers?: number;
    activeInvitations: number;
    invitationsWithAttachments: number;
    invitationsQuotedCurrentScope: number;
    verifiedInvitations: number;
    heldInvitations: number;
    invitationsTechAcceptable: number;
    openClarifications: number;
    overdueInvitations: number;
    validComparisonScenarios: number;
  };
  invitations: InvitationProgressRow[];
  packageSchedule: PackageScheduleRow[];
}

/** 单厂家邀请工作区一次打包返回（替代原 5 个并发接口 / ~30 条 SQL） */
export interface InvitationWorkspaceResponse {
  writable?: boolean;
  canWrite?: boolean;
  canViewPrice?: boolean;
  cancelledCorrespondences?: CorrespondenceDto[];
  agreement?: {
    lockVersion:number;
    writable:boolean;
    tasks:import('../review').ReviewTask[];
    sheets:Record<string,import('../review').ReviewSheet>;
    previews:string[];
  };
  locked?: boolean;
  proposals: SupplierProposalDto[];
  correspondences: CorrespondenceDto[];
  scopeSnapshot: ScopeDiffResponse | null;
  scopeSnapshotsById?: Record<
    string,
    {
      correspondenceId: string;
      items: Array<{
        projectItemId: string;
        itemRequirementRevisionId: string;
        itemCode: string;
        inquiryQuantity: string | null;
      }>;
    }
  >;
  clarifications: ClarificationDto[];
  reviews: ReviewRecordDto[];
  activeListVersionNo?: number;
  listChangeImpacts?: import('./sourcing').ListChangeImpactItemDto[];
}
