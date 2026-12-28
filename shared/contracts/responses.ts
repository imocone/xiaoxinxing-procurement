import type { ItemSpecParam } from './requirements';
import type {
  BundleBreakableMode,
  CommercialConditionRuleType,
  CoverageRole,
  DeviationLevel,
  DocumentPurpose,
  FeeBindingMode,
  ProposalStatus,
  ProposalTriggerType,
  QuotePricingRole,
  QuoteResponseType,
  RecordChangeReason,
  TaxMode,
} from './enums';

export interface CommercialTerms {
  freight?: string;
  installation?: string;
  paymentTerms?: string;
  warranty?: string;
  remarks?: string;
}

export interface CommercialConditionRule {
  ruleType: CommercialConditionRuleType;
  targetLineId?: string | null;
  requiredLineIds?: string[];
  note?: string;
}

export interface QuoteLineItemCoverageDto {
  id: string;
  quoteLineId: string;
  projectItemId: string;
  itemCode?: string;
  coverageRole: CoverageRole;
  offeredQtyRaw: string | null;
  offeredQtyNum: string | null;
  offeredUnit: string | null;
}

export interface SupplierRequirements {
  conditions: string;
  specs: ItemSpecParam[];
}

export interface QuotePlacement {
  groupCodes?: string[];
  groupItemIds?: string[];
  accessoryParentCode?: string;
  parentLineNo?: number;
  partKind?: 'split' | 'accessory' | 'outside';
  costMode?: 'included' | 'additional' | 'optional' | 'unknown';
}
export interface QuoteLineDto extends QuotePlacement {
  sourceRowOrder?: number;
  allocatedByBuyer?: boolean;
  id: string;
  proposalVersionId: string;
  lineNo: number;
  responseType: QuoteResponseType;
  pricingRole: QuotePricingRole;
  bundleBreakable: BundleBreakableMode;
  includedInQuoteLineId: string | null;
  supplierItemName: string;
  supplierSpecText: string | null;
  quantityRaw: string | null;
  quantityNum: string | null;
  unit: string | null;
  unitPriceDecimal: string | null;
  supplierLineTotalMinor: string | null;
  computedLineTotalMinor: string | null;
  hasLineCalcDiff: boolean;
  sourceDocumentId: string | null;
  sourcePageRef: string | null;
  supplierRequirements?: SupplierRequirements | null;
  techNote: string | null;
  recordedLevel?: DeviationLevel;
  wholeOfferIssueLevel?: DeviationLevel|null;
  ownIssueLevel?: DeviationLevel|null;
  confirmedUnit?: string;
  deviationNote: string | null;
  deviationLevel?: DeviationLevel;
  feeBindingMode?: FeeBindingMode;
  requiredWithQuoteLineId?: string | null;
  conditionNote: string | null;
  itemLinks: QuoteLineItemCoverageDto[];
}

export interface DerivedCompletenessSummary {
  hasQuoteDoc: boolean;
  hasTechAgreementDoc: boolean;
  missingPurposes: DocumentPurpose[];
  label: string;
  isComplete: boolean;
}

export interface QuoteDocumentOrigin {
  documentId: string;
  sha256: string | null;
  purposes: DocumentPurpose[];
  origin: 'received' | 'carried';
  correspondenceId: string | null;
  fromVersionId: string | null;
}

export interface ProposalVersionDto {
  previousVersionId?: string | null;
  documentOrigins?: QuoteDocumentOrigin[];
  /** 仅单厂看价视图。空数组表示发布时没有摘录，不能回退到后续人工编辑。 */
  snapshotFields?: import('../review').ReviewField[];
  integrityHold?: string;
  id: string;
  projectId: string;
  invitationId: string;
  proposalId: string;
  supplierVersionNo: number;
  entryRevision: number;
  recordChangeReason: RecordChangeReason;
  recordChangeNote: string | null;
  supplierDocNo: string | null;
  triggerType: ProposalTriggerType;
  basedOnScopeCorrespondenceId: string | null;
  requestId?: string | null;
  primaryCorrespondenceId: string | null;
  quoteDate: string | null;
  validUntil: string | null;
  isExpired: boolean;
  deliveryTerms: string | null;
  currency: string;
  minorUnit: number;
  coverTotalMinor: string | null;
  computedLinesTotalMinor: string | null;
  hasCoverDiff: boolean;
  taxMode: TaxMode;
  taxRate: string | null;
  commercialTerms: CommercialTerms;
  commercialConditions: CommercialConditionRule[];
  acceptedItemRevisions?: Record<string, string>;
  notes: string | null;
  completeness: DerivedCompletenessSummary;
  documentLinks: Array<{ documentId: string; fileName: string; purposes: DocumentPurpose[] }>;
  lines: QuoteLineDto[];
  createdAt: string;
}

export interface SupplierProposalDto {
  id: string;
  projectId: string;
  invitationId: string;
  proposalCode: string;
  title: string;
  description: string | null;
  supersedesProposalId: string | null;
  latestVersionId: string | null;
  hasDraft: boolean;
  draftPayload: PublishProposalVersionRequest | null;
  status: ProposalStatus;
  lockVersion: number;
  versions: ProposalVersionDto[];
  createdAt: string;
}

export interface CreateProposalRequest {
  invitationId: string;
  proposalCode?: string;
  title: string;
  description?: string;
  supersedesProposalId?: string | null;
}

export interface QuoteLineInput extends QuotePlacement {
  id?: string;
  lineNo: number;
  responseType: QuoteResponseType;
  pricingRole: QuotePricingRole;
  bundleBreakable?: BundleBreakableMode;
  includedInQuoteLineId?: string | null;
  supplierItemName: string;
  supplierSpecText?: string | null;
  quantityRaw?: string | null;
  quantityNum?: string | null;
  unit?: string | null;
  unitPriceDecimal?: string | null;
  supplierLineTotalMinor?: string | null;
  sourceDocumentId?: string | null;
  sourcePageRef?: string | null;
  supplierRequirements?: SupplierRequirements | null;
  techNote?: string | null;
  deviationNote?: string | null;
  deviationLevel?: DeviationLevel;
  feeBindingMode?: FeeBindingMode;
  requiredWithQuoteLineId?: string | null;
  conditionNote?: string | null;
  itemLinks: Array<{
    projectItemId: string;
    coverageRole: CoverageRole;
    offeredQtyRaw?: string | null;
    offeredQtyNum?: string | null;
    offeredUnit?: string | null;
  }>;
}

export interface PublishProposalVersionRequest {
  original?: import('../review').OriginalRegister;
  manualCheck?: { rowCount: number; totalMinor: string };
  reviewDecision?: string;
  /** Explicit internal correction only. Keep this withdrawn row in the immutable original. */
  withdrawnItem?: { order:number; code:string; baseLineId:string; amountMinor:string; sha256:string };
  checks?: Array<{lineNo:number;review:Record<'工况用途'|'数量用备'|'性能'|'供货',{
    basis:string;status:'不适用'|'已核'|'待澄清'|'偏差';fieldId?:string;issueKey?:string
  }>}>;

  receipt?: import('../review').QuoteReceipt;
  previewReceipt?: boolean;
  /** 通过 HTTP 提交双读提炼包时，需携带前置预演返回的 previewToken */
  previewToken?: string;
  expectedPreviousVersionId?: string | null;
  expectedInvitationLockVersion?: number;
  expectedLockVersion?: number;
  publishMode: 'new_supplier_version' | 'internal_revision';
  baseVersionId?: string | null;
  targetSupplierVersionNo?: number;
  recordChangeReason?: RecordChangeReason;
  recordChangeNote?: string;
  supplierDocNo?: string;
  triggerType: ProposalTriggerType;
  basedOnScopeCorrespondenceId?: string | null;
  requestId?: string | null;
  primaryCorrespondenceId?: string | null;
  quoteDate?: string;
  validUntil?: string;
  deliveryTerms?: string;
  currency?: string;
  minorUnit?: number;
  coverTotalMinor?: string | null;
  taxMode?: TaxMode;
  taxRate?: string | null;
  commercialTerms?: CommercialTerms;
  commercialConditions?: CommercialConditionRule[];
  notes?: string;
  lines: QuoteLineInput[];
  documentLinks?: Array<{ documentId: string; purposes: DocumentPurpose[] }>;
  answeredClarificationIds?: string[];
  clearDraft?: boolean;
  idempotencyKey?: string;
}

export interface SaveProposalDraftRequest {
  expectedLockVersion: number;
  draftPayload: PublishProposalVersionRequest | null;
}
