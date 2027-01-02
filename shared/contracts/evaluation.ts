import type {
  ClarificationIssueType,
  ClarificationRefRole,
  ClarificationScopeKind,
  ClarificationStatus,
  ComparisonScopeMode,
  DeviationLevel,
  DocumentPurpose,
  FeeBindingMode,
  QuotePricingRole,
  ReviewType,
  ReviewVerdict,
} from './enums';
import type {
  CommercialTerms,
  CommercialConditionRule,
  DerivedCompletenessSummary,
  QuoteLineDto,
} from './responses';

export interface ClarificationRefDto {
  id: string;
  refRole: ClarificationRefRole;
  projectItemId: string | null;
  proposalVersionId: string | null;
  correspondenceId: string | null;
}

export interface ClarificationDto {
  reviewTask?: boolean;
  itemCodes?: string[];
  id: string;
  projectId: string;
  scopeKind?: ClarificationScopeKind;
  invitationId: string | null;
  supplierName?: string;
  issueType: ClarificationIssueType;
  /** 面向内部操作者的问题摘要标题（结构化评审待办自带，内部视图优先展示） */
  title?: string | null;
  /** 面向内部操作者的建议处置动作（结构化评审待办自带，与发给厂家的 question 分离） */
  guidance?: string | null;
  question: string;
  outboundSummary: string | null;
  supplierReplySummary: string | null;
  status: ClarificationStatus;
  ownerUserId: string | null;
  ownerName: string | null;
  dueDate: string | null;
  sourceDocumentId: string | null;
  sourcePageRef: string | null;
  resolutionNote: string | null;
  resolvedBy: string | null;
  resolvedAt: string | null;
  lockVersion: number;
  refs: ClarificationRefDto[];
  createdAt: string;
}

export interface CreateClarificationRequest {
  scopeKind?: ClarificationScopeKind;
  invitationId?: string | null;
  sendNow?: boolean;
  issueType: ClarificationIssueType;
  question: string;
  outboundSummary?: string;
  ownerName?: string;
  dueDate?: string;
  sourceDocumentId?: string | null;
  sourcePageRef?: string | null;
  idempotencyKey?: string;
  refs?: Array<{
    refRole: ClarificationRefRole;
    projectItemId?: string | null;
    proposalVersionId?: string | null;
    correspondenceId?: string | null;
  }>;
}

/** 原子发澄清函：一封函可包含多条澄清问题并自动生成 outbound correspondence 与关联引用 */
export interface SendClarificationBatchRequest {
  invitationId: string;
  sendNow?: boolean;
  channel?: string;
  outboundSummary?: string;
  dueDate?: string;
  raisedOnVersionId?: string | null;
  documentLinks?: Array<{ documentId: string; purposes?: DocumentPurpose[] }>;
  questions: Array<{
    issueType: ClarificationIssueType;
    question: string;
    sourceDocumentId?: string | null;
    sourcePageRef?: string | null;
    targetItemIds?: string[];
  }>;
}

export interface ResolveClarificationRequest {
  expectedLockVersion?: number;
  status: ClarificationStatus;
  outboundSummary?: string;
  supplierReplySummary?: string;
  resolutionNote?: string;
  refs?: Array<{
    refRole: ClarificationRefRole;
    projectItemId?: string | null;
    proposalVersionId?: string | null;
    correspondenceId?: string | null;
  }>;
}

export interface ReviewRecordDto {
  id: string;
  projectId: string;
  invitationId: string;
  proposalVersionId: string;
  itemRequirementRevisionId: string | null;
  reviewType: ReviewType;
  verdict: ReviewVerdict;
  reviewerUserId: string | null;
  reviewerName: string | null;
  reviewedAt: string;
  basisNote: string | null;
  /** 纯改价继承自同方案前版技术认可时的来源版本元数据 */
  inheritedFromVersionId?: string | null;
  inheritedFromVersionNo?: number | null;
}

export interface CreateReviewRecordRequest {
  invitationId: string;
  proposalVersionId: string;
  itemRequirementRevisionId?: string | null;
  reviewType: ReviewType;
  verdict: ReviewVerdict;
  basisNote?: string;
}

export interface ExchangeRateEntry {
  fromCurrency: string;
  toCurrency: string;
  rate: string;
  rateDate: string;
  basisNote?: string;
}

export interface ComparisonColumnInput {
  proposalId: string;
  proposalVersionId: string;
}

export interface ComparisonSelectionInput {
  quoteLineId: string;
  selectedQtyNum?: string | null;
}

export interface EvaluateComparisonRequest {
  scopeMode: ComparisonScopeMode;
  packagePlanId?: string | null;
  packageId?: string | null;
  customItemIds?: string[];
  columns: ComparisonColumnInput[];
  selectedLines: ComparisonSelectionInput[];
  comparisonCurrency?: string;
  minorUnit?: number;
  exchangeRates?: ExchangeRateEntry[];
}

export interface ExportLiveComparisonExcelRequest extends EvaluateComparisonRequest {
  /** Default vendor view can show only comparable equipment while retaining every source line. */
  ledgerScope?: 'full' | 'selection';
  title?: string;
}

export interface ComparisonWarningItem {
  code:
    | 'MISSING_ITEM'
    | 'DUPLICATE_COVERAGE'
    | 'OUT_OF_SCOPE_SELECTION'
    | 'UNBREAKABLE_BUNDLE_OUT_OF_SCOPE'
    | 'BREAKABLE_WITHOUT_UNIT_PRICE'
    | 'COMMERCIAL_CONDITION_UNMET'
    | 'UNCLEAR_COMMERCIAL_CONDITION'
    | 'MIXED_PROPOSAL_OR_VERSION'
    | 'MISSING_EXCHANGE_RATE'
    | 'UNKNOWN_COST_TERMS'
    | 'EXPIRED_QUOTE'
    | 'REQUIREMENT_CHANGED'
    | 'INCOMPLETE_DOCS'
    | 'PARTIAL_OR_QTY_MISMATCH'
    | 'MISSING_MANDATORY_FEE'
    | 'NEW_VERSION_AVAILABLE';
  severity: 'error' | 'warning' | 'info';
  message: string;
  projectItemIds?: string[];
  quoteLineIds?: string[];
  proposalVersionId?: string;
}

export interface ComparisonColumnView {
  /** 仅实时看价列，归档移除。 */
  triggerType?: import('./enums').ProposalTriggerType;
  recordChangeNote?: string | null;
  integrityHold?: string;
  /** Latest active response, independent of readiness for lowest-price ranking. */
  currentResponse?: boolean;
  invitationId: string;
  eventKey?: string;
  roundId?: string;
  roundNo?: number;
  roundTitle?: string;
  supplierId: string;
  supplierName: string;
  proposalId: string;
  proposalCode: string;
  proposalTitle: string;
  proposalVersionId: string;
  supplierVersionNo: number;
  entryRevision: number;
  hasInternalCorrection: boolean;
  latestAvailableVersionId: string | null;
  hasNewerVersion: boolean;
  basedOnScopeCorrespondenceId: string | null;
  currency: string;
  minorUnit: number;
  taxMode: string;
  taxRate: string | null;
  quoteDate: string | null;
  validUntil: string | null;
  isExpired: boolean;
  deliveryTerms?: string | null;
  commercialTerms?: CommercialTerms;
  commercialConditions?: CommercialConditionRule[];
  coverTotalMinor: string | null;
  computedLinesTotalMinor?: string | null;
  completeness: DerivedCompletenessSummary;
  latestTechVerdict: ReviewVerdict | null;
  documentLinks?: Array<{ documentId: string; fileName: string; purposes: DocumentPurpose[] }>;
  lines: QuoteLineDto[];
  scopeItemIdsAtQuoteTime: string[];
  currentScopeItemIds: string[];
  appendedItemIds: string[];
}

export interface ComparisonCellLineSummary {
  quoteLineId: string;
  pricingRole: QuotePricingRole;
  feeBindingMode: FeeBindingMode;
  requiredWithQuoteLineId: string | null;
  deviationLevel: DeviationLevel;
  supplierItemName: string;
  specText: string | null;
  quantityRaw: string | null;
  quantityNum?: string | null;
  unit?: string | null;
  unitPriceDecimal: string | null;
  lineTotalMinor: string | null;
  /** 同一主机加明确关联的分列费用，只展示，不计入原价合计。 */
  groupTotalMinor?: string;
  /** 服务端已计入该主机组价（groupTotalMinor）的必配费用行 ID，供网页小计去重，杜绝重复计费 */
  includedMandatoryFeeLineIds?: string[];
  displayText: string;
  techNote?: string | null;
  deviationNote?: string | null;
  conditionNote?: string | null;
  sourceDocumentId?: string | null;
  sourcePageRef?: string | null;
}

export interface ComparisonRiskFlag {
  code:
    | 'MISSING_TECH_AGREEMENT'
    | 'INCOMPLETE_DOCS'
    | 'TECH_REVIEW_CLARIFY'
    | 'TECH_REVIEW_FAILED'
    | 'LINE_MAJOR_DEVIATION'
    | 'LINE_MINOR_DEVIATION'
    | 'LINE_PENDING_CLARIFY'
    | 'WHOLE_OFFER_BLOCKING'
    | 'WHOLE_OFFER_PENDING'
    | 'COMMERCIAL_CONDITION'
    | 'SCOPE_MISMATCH'
    | 'EXTRA_ACCESSORY'
    | 'EXPIRED_QUOTE'
    | 'REQUIREMENT_CHANGED'
    | 'OUT_OF_CURRENT_SCOPE'
    | 'SCOPE_UNVERIFIED'
    | 'REQUIRED_CHILD_PENDING'
    | 'INCLUDED_CHILD_ISSUE'
    | 'MANDATORY_FEE_DEVIATION'
    | 'INTEGRITY_HOLD'
    | 'NOT_CURRENT_RESPONSE'
    | 'INACTIVE_ITEM';
  severity: 'red' | 'yellow' | 'info';
  label: string;
}

export interface ComparisonCellDto {
  /** 兼容旧版字段（v2.5 中仅在客观无法参与单项价格排名时填充，等同 priceExclusionReason） */
  exclusionReason?: string;
  /** 原币种可比金额（厂家原报价币种 col.currency / col.minorUnit 最小单位，含归属必配费） */
  comparableMinor?: string;
  /** v2.5 统一比较币种可比金额（comparisonCurrency / minorUnit 最小单位，实际用于单项价格排名与排序） */
  rankAmountMinor?: string;
  /** v2.5 单项价格名次（1 为最低价，同价并列同名次；行内至少 2 家独立供应商参评时产出） */
  rank?: number;
  /** v2.5 仅因客观算不出单台可比价、非当前有效报价、原表隔离或该厂缺汇率而退出单项排名 */
  priceExclusionReason?: string;
  /** v2.5 醒目红/黄/提示风险牌（缺协议、偏差、待澄清、口径差异等照常参与排名并显著提示） */
  riskFlags?: ComparisonRiskFlag[];
  /** v2.5 独立于价格排名的组合成立阻断原因 */
  combinationBlockers?: string[];
  /** v2.5 独立于价格排名的正式定标阻断原因（供定标界面直接消费，禁止依赖排名文案） */
  awardBlockers?: string[];
  /** v2.5 必配子项未齐提示（如「必配项未齐或待核 X」，定标时需填写独立采购依据） */
  missingRequiredChildNote?: string;
  inScopeAtQuoteTime: boolean;
  inCurrentScope: boolean;
  isAppended: boolean;
  requirementChangedSinceScope: boolean;
  status:
    | 'priced_single'
    | 'priced_bundle'
    | 'included_in_line'
    | 'free_of_charge'
    | 'not_offered'
    | 'tech_only'
    | 'unpriced_pending'
    | 'not_quoted_in_scope'
    | 'not_invited';
  matchingLineIds: string[];
  lines?: ComparisonCellLineSummary[];
  worstDeviationLevel?: DeviationLevel;
  displayText: string;
  secondaryDisplayTexts?: string[];
  specText?: string | null;
  unitPriceDecimal?: string | null;
  lineTotalMinor?: string | null;
}

export interface ComparisonMatrixRow {
  inactive?: boolean;
  projectItemId: string;
  parentId: string | null;
  depth?: number;
  contextOnly?: boolean;
  itemCode: string;
  itemKind: 'demand' | 'group';
  itemRole?: import('./enums').ItemRole;
  assemblyGroup?: string | null;
  name: string;
  modelSpec?: string | null;
  quantityRaw: string | null;
  quantityNum: string | null;
  unit: string | null;
  categoryPath: string | null;
  packageName: string | null;
  currentRevisionId: string | null;
  currentRevisionNo: number;
  /** 本行关联的必配子项 ID（仅非空时输出，供冻结快照完整重演） */
  requiredChildIds?: string[];
  lowestVersionIds?: string[];
  cellsByVersionId: Record<string, ComparisonCellDto>;
}

/** 冻结快照附带的范围外被引用需求摘要（用于重演已含子项的数量/单位/修订完整性核验，轻量仅存实际被引用项） */
export interface ComparisonReferenceItemSnapshot {
  projectItemId: string;
  itemCode: string;
  itemKind: 'demand' | 'group';
  itemRole?: import('./enums').ItemRole;
  assemblyGroup?: string | null;
  name: string;
  quantityRaw: string | null;
  quantityNum: string | null;
  unit: string | null;
  currentRevisionId: string | null;
  currentRevisionNo: number;
  inactive?: boolean;
}

/** 厂家独有自增项 / 独立费用 / 整单折扣（无 projectItemId 绑定，保留原列展示不丢一分钱） */
export interface ComparisonExtraLineRow {
  rowKey: string;
  proposalVersionId: string;
  quoteLineId: string;
  supplierName: string;
  pricingRole: QuoteLineDto['pricingRole'];
  feeBindingMode?: FeeBindingMode;
  deviationLevel?: DeviationLevel;
  supplierItemName: string;
  supplierSpecText: string | null;
  quantityRaw: string | null;
  displayText: string;
  amountMinor: string | null;
  currency: string;
  minorUnit: number;
}

export interface CurrencyTotalBucket {
  currency: string;
  minorUnit: number;
  totalMinor: string;
  lineCount: number;
}

export interface CombinationEvaluationResult {
  status: 'not_evaluated' | 'valid' | 'invalid';
  isCombinationValid: boolean;
  comparisonCurrency: string;
  minorUnit: number;
  convertedTotalMinor: string | null;
  totalsByCurrency: CurrencyTotalBucket[];
  selectedLineIds: string[];
  coveredDemandItemIds: string[];
  missingDemandItemIds: string[];
  duplicateDemandItemIds: string[];
  hasUnknownCostTerms: boolean;
  warnings: ComparisonWarningItem[];
}

export interface ComparisonEvaluationResponse {
  calcRuleVersion: string;
  scopeMode: ComparisonScopeMode;
  canWrite?: boolean;
  canViewPrice?: boolean;
  /** 标记此次计算是否为全项目口径（如 custom_items 且 customItemIds 为空），供冻结快照重演保真 */
  fullProject?: boolean;
  evaluatedAt?: string;
  targetItems: ComparisonMatrixRow[];
  /** 筛选范围外但被本批报价行实际引用的项目需求摘要（仅非空时写入，支撑冻结快照完整重演） */
  referenceItems?: ComparisonReferenceItemSnapshot[];
  /** 各版本在范围外被引用项中发生过需求修订的 projectItemId 列表（仅非空时写入） */
  referenceRevisionChangedByVer?: Record<string, string[]>;
  /** 计算时已被判定为非当前有效报价的版本 ID 列表（仅非空时写入） */
  inactiveVersionIds?: string[];
  /** 各版本发询时记录的单厂拆量询价数量（仅非空时写入，支撑冻结快照完整重演） */
  quotedInquiryQuantitiesByVer?: Record<string, Record<string, string | null>>;
  extraRows: ComparisonExtraLineRow[];
  columns: ComparisonColumnView[];
  combination: CombinationEvaluationResult;
}

export interface SaveComparisonScenarioRequest extends EvaluateComparisonRequest {
  name: string;
  notes?: string;
  idempotencyKey?: string;
}

export interface ComparisonScenarioDto {
  id: string;
  projectId: string;
  name: string;
  notes: string | null;
  scopeMode: ComparisonScopeMode;
  comparisonCurrency: string;
  minorUnit: number;
  exchangeRates: ExchangeRateEntry[];
  calcRuleVersion: string;
  isCombinationValid: boolean;
  frozenSnapshot: ComparisonEvaluationResponse;
  hasStaleNotice: boolean;
  staleReasons: string[];
  createdAt: string;
}

/** 轻量历史快照列表项（不含冻结大矩阵 JSON，点开某条再按需拉取完整快照） */
export interface ComparisonScenarioSummaryDto {
  id: string;
  projectId: string;
  name: string;
  notes: string | null;
  scopeMode: ComparisonScopeMode;
  comparisonCurrency: string;
  minorUnit: number;
  exchangeRates: ExchangeRateEntry[];
  calcRuleVersion: string;
  isCombinationValid: boolean;
  columnCount: number;
  hasStaleNotice: boolean;
  staleReasons: string[];
  createdAt: string;
}

/** 按包比价轻量化定位回执（1 次 SQL 返回本包命中版本与待回函厂家） */
export interface PackageCompareTargetsResponse {
  packageId: string;
  packageCode: string;
  packageName: string;
  matchedColumns: ComparisonColumnInput[];
  waitingSupplierNames: string[];
}

export interface AwardEntry {itemId:string;lineId:string;revisionId:string;qty:string;independentBasis?:string}
export interface AwardChange {
  action:'lock'|'replace'|'release'|'commit';
  previousId?:string;
  expectedLockVersion?:number;
  versionId?:string;
  entries?:AwardEntry[];
  note?:string;
  released?:string;
}
export interface Award {
  id:string; invitationId:string; proposalId?:string; versionId:string; eventKey:string; supplierId:string; supplier:string;
  lockVersion:number; commitment:string|null; released:string|null; reason:string|null;
  actor:string; date:string; withdrawn:string|null; withdrawnBy:string|null; round:number; version:number;
  entries:Array<AwardEntry & {code:string;unit:string;amount:string;minorUnit:number;currency:string}>;
}

/** 项目设备内部参考估价占位（独立权限隔离，绝不混作供应商实报） */
export interface ItemBudgetEstimateDto {
  id: string;
  projectId: string;
  projectItemId: string;
  estimateMinor: string;
  currency: string;
  minorUnit: number;
  note: string | null;
  updatedBy: string | null;
  updatedAt: string;
}

export interface UpsertItemBudgetEstimateRequest {
  /** 十进制金额原文（以 currency 为单位，如 "520000" 或 "520000.00"） */
  estimateDecimal: string;
  currency?: string;
  minorUnit?: number;
  note?: string | null;
}

export interface ExportBudgetExcelRequest {
  title?: string;
  comparisonCurrency?: string;
  minorUnit?: number;
  exchangeRates?: ExchangeRateEntry[];
  /** 可选筛选后的设备范围（省略时导出项目全部活跃设备） */
  customItemIds?: string[];
  /** 可选分包范围 */
  packageId?: string | null;
  /** 可选指定列（省略时使用项目全部当前有效报价） */
  columns?: ComparisonColumnInput[];
  /** 是否剔除单行重大偏差/过期/旧清单报价 */
  excludeSingleLineMajorDeviation?: boolean;
  /** 预算参考列与总盘子是否优先采用已锁定价格 */
  preferLocked?: boolean;
  /** 未报价设备是否计入内部参考估价占位 */
  includeEstimates?: boolean;
  /** 金额展示单位：wan=万元，yuan=元 */
  displayUnit?: 'wan' | 'yuan';
}
