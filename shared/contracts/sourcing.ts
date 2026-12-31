import type { ItemSpecParam } from './requirements';
import type {
  CorrespondenceDeliveryStatus,
  CorrespondenceDirection,
  CorrespondenceEventType,
  EventSupplierStage,
  InvitationStatus,
  ProjectSupplierStatus,
  ProposalTriggerType,
  RecordChangeReason,
  RfqRoundStatus,
  ScopeChangeKind,
} from './enums';

export interface ProjectSupplierDto {
  id: string;
  projectId: string;
  supplierId: string;
  supplierCode: string;
  supplierName: string;
  supplierShortName: string | null;
  participationStatus: ProjectSupplierStatus;
  statusReason: string | null;
  statusChangedBy: string | null;
  statusChangedAt: string | null;
  ownerUserId: string | null;
  ownerName: string | null;
  notes: string | null;
  sortOrder: number;
  lockVersion: number;
}

export interface RfqEventSupplierDto {
  id: string;
  projectId: string;
  eventKey: string;
  supplierId: string;
  stage: EventSupplierStage;
  eliminatedReason: string | null;
  stageChangedBy: string | null;
  stageChangedAt: string | null;
  notes: string | null;
  lockVersion: number;
}

export interface UpdateProjectSupplierRequest {
  expectedLockVersion?: number;
  participationStatus: ProjectSupplierStatus;
  statusReason?: string | null;
  notes?: string | null;
}

export interface UpdateEventSupplierRequest {
  expectedLockVersion?: number;
  stage: EventSupplierStage;
  eliminatedReason?: string | null;
  notes?: string | null;
}

export interface RfqRoundDto {
  id: string;
  projectId: string;
  eventKey: string;
  title: string;
  roundNo: number;
  sourcePackageId: string | null;
  status: RfqRoundStatus;
  notes: string | null;
  createdAt: string;
}

export interface ScopeItemSnapshotDto {
  id: string;
  correspondenceId: string;
  projectItemId: string;
  parentId?: string | null;
  sortOrder?: number;
  itemCode: string;
  itemKind: 'demand' | 'group';
  itemRole?: import('./enums').ItemRole;
  assemblyGroup?: string | null;
  itemRequirementRevisionId: string;
  revisionNo: number;
  snapshotName: string;
  snapshotModelSpec?: string | null;
  inquiryQuantity?: string | null;
  snapshotQuantityRaw: string | null;
  snapshotQuantityNum: string | null;
  snapshotUnit: string | null;
  snapshotOperatingConditions: string | null;
  snapshotSpecs: ItemSpecParam[];
  sourcePackageId: string | null;
  sourcePackageName: string | null;
  changeKind: ScopeChangeKind;
  hasNewerItemRevision: boolean;
  latestRevisionNo: number;
}

export interface CorrespondenceDto {
  targetProposalId?: string | null;
  basedOnScopeId?: string | null;
  cancelledAt?: string | null;
  cancelledBy?: string | null;
  cancelReason?: string | null;
  requestId?: string | null;
  supplementTo?: string | null;
  id: string;
  projectId: string;
  invitationId: string;
  direction: CorrespondenceDirection;
  eventType: CorrespondenceEventType;
  deliveryStatus: CorrespondenceDeliveryStatus;
  prevScopeCorrespondenceId: string | null;
  pendingScopePayload: PendingScopeDraftPayload | null;
  occurredAt: string | null;
  channel: string | null;
  actorName: string | null;
  summary: string;
  detailNote: string | null;
  createdAt: string;
  documentIds: string[];
  scopeItemCount?: number;
  /** 写操作后邀请的最新锁版本（减少额外查工作区） */
  invitationLockVersion?: number;
}

export interface PendingScopeDraftPayload {
  expectedPrevScopeId: string | null;
  upsertItems: Array<{
    projectItemId: string;
    inquiryQuantity?:string;
    itemRequirementRevisionId?: string | null;
    sourcePackageId?: string | null;
    sourcePackageName?: string | null;
  }>;
  removeItemIds: string[];
  carryClarificationIds?: string[];
}

export interface RfqInvitationDto {
  id: string;
  projectId: string;
  roundId: string;
  eventKey: string;
  roundTitle: string;
  roundNo: number;
  supplierId: string;
  supplierCode: string;
  supplierName: string;
  supplierShortName: string | null;
  ownerUserId: string | null;
  ownerName: string | null;
  dueDate: string | null;
  status: InvitationStatus;
  predecessorInvitationId: string | null;
  copiedFromScopeId: string | null;
  currentScopeCorrespondenceId: string | null;
  currentScopeItemCount: number;
  pendingDraftCount: number;
  nextActionNote: string | null;
  nextActionOwner: string | null;
  lockVersion: number;
  createdAt: string;
  updatedAt: string;
}

/** 轻量 3 级工作台左树节点（不一次性加载整项目全部报价行，越用越快） */
export interface WorkbenchVersionLeafDto {
  previousVersionId?: string | null;
  triggerType?: ProposalTriggerType;
  recordChangeReason?: RecordChangeReason;
  recordChangeNote?: string | null;
  requestId?: string | null;
  receiptId?: string | null;
  proposalId: string;
  proposalCode?: string;
  proposalTitle: string;
  versionId: string;
  supplierVersionNo: number;
  entryRevision: number;
  isLatest: boolean;
  lineCount?: number;
  currency: string;
  minorUnit: number;
  integrityHold?: string;
  headlineTotalMinor: string | null;
  deltaMinorFromPrev: string | null;
  deltaPercentFromPrev: number | null;
  docCount: number;
  supplementReceiptIds?: string[];
  quoteDate: string | null;
  createdAt: string;
}

export type ExchangeIndex = Pick<CorrespondenceDto, 'id'|'eventType'|'channel'|'deliveryStatus'|'direction'|'occurredAt'|'createdAt'|'supplementTo'|'requestId'|'targetProposalId'|'basedOnScopeId'> & {
  summary?: string | null;
  historical?: boolean;
};

export interface WorkbenchRoundNodeDto {
  writable?: boolean;
  locked?: boolean;
  events?: ExchangeIndex[];
  invitation: RfqInvitationDto;
  eventStage: EventSupplierStage;
  eventStageLockVersion: number;
  hasNextRound: boolean;
  docCount: number;
  openClarificationCount: number;
  totalClarificationCount: number;
  listChangeImpactCount?: number;
  listChangeSentCount?: number;
  hasDraft: boolean;
  versions: WorkbenchVersionLeafDto[];
  latestIntegrityHold?: string;
  latestHeadlineMinor: string | null;
  latestCurrency: string;
  latestMinorUnit: number;
  deltaMinorFromPrevRound: string | null;
  deltaPercentFromPrevRound: number | null;
}

export interface WorkbenchSupplierNodeDto {
  projectSupplier: ProjectSupplierDto;
  distinctEventKeys: string[];
  rounds: WorkbenchRoundNodeDto[];
  latestIntegrityHold?: string;
  latestHeadlineMinor: string | null;
  latestCurrency: string;
  latestMinorUnit: number;
  totalDocCount: number;
  openClarificationCount: number;
  listChangeImpactCount?: number;
  listChangeSentCount?: number;
  allEventsEliminated: boolean;
}

export interface ListChangeImpactItemDto {
  projectItemId: string;
  itemCode: string;
  name: string;
  oldName?: string | null;
  newName?: string | null;
  changeType: 'modified' | 'deactivated';
  quotedRevisionId: string | null;
  quotedRevisionNo: number | null;
  currentRevisionId: string | null;
  currentRevisionNo: number | null;
  oldModelSpec: string | null;
  newModelSpec: string | null;
  oldQuantity: string | null;
  newQuantity: string | null;
  oldOperatingConditions?: string | null;
  newOperatingConditions?: string | null;
  oldSpecs?: ItemSpecParam[];
  newSpecs?: ItemSpecParam[];
  changeSummary: string;
  proposalVersionId?: string | null;
  accepted?: boolean;
  acceptedRevisionId?: string | null;
  acceptedAt?: string | null;
  acceptedBy?: string | null;
  awardedToThisSupplier?: boolean;
  oldInquiryQuantity?: string | null;
  newInquiryQuantity?: string | null;
  requoteSent?: boolean;
}

export interface AcceptListChangeRequest {
  proposalVersionId: string;
  items?: Array<{ projectItemId: string; expectedRevisionId?: string }>;
  itemIds?: string[];
  expectedLockVersion?: number;
  note?: string;
  idempotencyKey: string;
}

export type ExplicitListChangeRequest = Omit<AcceptListChangeRequest, 'items' | 'itemIds'> & {
  items: Array<{ projectItemId: string; expectedRevisionId: string }>;
};

export type RevokeListChangeRequest = ExplicitListChangeRequest;

export interface AcceptListChangeResponse {
  ok: true;
  replayed?: boolean;
  proposalVersionId: string;
  acceptedCount: number;
  revokedCount?: number;
  acceptedItemRevisions: Record<string, string>;
}

export interface CreateRfqAndInviteRequest {
  eventKey?: string;
  title: string;
  roundNo?: number;
  sourcePackageId?: string | null;
  supplierIds: string[];
  /** 为 true 且未传 initialItems 时，服务端自动带入本项目全部启用态设备需求（demand）当前修订 */
  includeAllActiveItems?: boolean;
  initialItems?: Array<{
    projectItemId: string;
    inquiryQuantity?: string;
    itemRequirementRevisionId?: string | null;
    sourcePackageId?: string | null;
    sourcePackageName?: string | null;
  }>;
  notifyImmediately?: boolean;
  /** 实际发出时间（ISO 时间戳字符串），用于准确记录历史或补录的真实发函日期 */
  occurredAt?: string;
  channel?: string;
  dueDate?: string;
  ownerName?: string;
  summary?: string;
  detailNote?: string;
  documentLinks?: Array<{ documentId: string; purposes?: string[] }>;
  idempotencyKey?: string;
}

export interface OpenNextRoundEntryInput {
  adjustedItems?:ConfirmScopeChangeRequest['upsertItems'];
  sourceInvitationId: string;
  expectedSourceScopeId?: string | null;
  expectedQuoteVersionIds?: string[];
  upgradeRevisionItemIds?: string[];
}

export interface OpenNextRoundRequest {
  occurredAt?:string;
  /** 新版严谨参数：指定来源轮与逐厂来源邀请，严格继承各自历史范围并共享目标轮号 */
  sourceRoundId?: string;
  entries?: OpenNextRoundEntryInput[];
  /** 兼容旧参数：按 eventKey + supplierIds 推进（服务端自动解析各厂来源轮） */
  eventKey?: string;
  supplierIds?: string[];
  title?: string;
  notifyImmediately?: boolean;
  channel?: string;
  dueDate?: string;
  summary?: string;
  notes?: string;
  carryClarificationIds?: string[];
  documentLinks?: Array<{ documentId: string; purposes?: string[] }>;
  idempotencyKey?: string;
}

export interface SavePendingScopeDraftRequest {
  expectedPrevScopeId?: string | null;
  upsertItems: Array<{
    projectItemId: string;
    inquiryQuantity?: string;
    itemRequirementRevisionId?: string | null;
    sourcePackageId?: string | null;
    sourcePackageName?: string | null;
  }>;
  removeItemIds?: string[];
  carryClarificationIds?: string[];
  summary: string;
  detailNote?: string;
  channel?: string;
}

export interface ConfirmScopeChangeRequest {
  expectedLockVersion?: number;
  expectedPrevScopeId?: string | null;
  draftCorrespondenceId?: string | null;
  upsertItems?: Array<{
    projectItemId: string;
    inquiryQuantity?:string;
    itemRequirementRevisionId?: string | null;
    sourcePackageId?: string | null;
    sourcePackageName?: string | null;
  }>;
  removeItemIds?: string[];
  carryClarificationIds?: string[];
  occurredAt?: string;
  channel?: string;
  actorName?: string;
  summary?: string;
  detailNote?: string;
  dueDate?: string;
  documentLinks?: Array<{ documentId: string; purposes?: string[] }>;
  idempotencyKey?: string;
}

export interface UndoSupplierUpdateRequest {
  expectedLockVersion: number;
  idempotencyKey: string;
  undoReason: string;
}

export interface RecordCorrespondenceRequest {
  expectedLockVersion?: number;
  targetProposalId?: string;
  basedOnScopeId?: string;
  requestId?: string | null;
  supplementTo?: string;
  idempotencyKey?: string;
  direction: CorrespondenceDirection;
  eventType: 'supplier_update' | 'inbound_files' | 'clarification_out' | 'clarification_in' | 'follow_up';
  deliveryStatus?: 'notified' | 'received';
  occurredAt?: string;
  channel?: string;
  actorName?: string;
  summary: string;
  detailNote?: string;
  documentLinks?: Array<{ documentId: string; purposes?: string[] }>;
  answeredClarificationIds?: string[];
}

export interface UpdateInvitationMetaRequest {
  expectedLockVersion?: number;
  ownerName?: string;
  dueDate?: string | null;
  status?: InvitationStatus;
  nextActionNote?: string | null;
  nextActionOwner?: string | null;
}

export interface ScopeDiffResponse {
  evaluationBasis?: import('./requirements').EvaluationBasis | null;
  correspondenceId: string;
  prevScopeCorrespondenceId: string | null;
  items: ScopeItemSnapshotDto[];
  removedItemIds: string[];
}

export interface Follow {
  listChanges?: { pending?: number; sent?: number };
  roundId:string;recent?:{date:string|null;text:string}|null;
  hasInboundAttachments?:boolean;
  invitationId:string;projectId:string;project:string;supplierId:string;supplier:string;
  eliminated?:boolean;
  scopeId:string|null;eventKey:string;round:number;title:string;status:InvitationStatus;
  lockVersion:number;due:string|null;locked:boolean;newer:boolean;sent:Record<string,string>;ever:string[];
  drafts:{id:string;note?:string;label:string;payload:PendingScopeDraftPayload}[];
  quantities:Record<string,string>;quoteDraft:boolean;
  open:{id:string;scope:string;status:string;title?:string|null;guidance?:string|null;question:string;lock:number;due:string|null;blocking?:boolean}[];
  versions:{id:string;scopeId:string;version:number;files:boolean;items:string[];integrityHold?:boolean}[];
}
export interface Notice {
  invitationId:string;expectedLockVersion:number;idempotencyKey:string;
  action:'issueQuestion'|'stop'|'withdraw'|'clarification'|'discard';targetId?:string;targetLock?:number;note?:string;occurredAt?:string;
}
