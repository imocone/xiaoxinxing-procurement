/* 全仓唯一通用固定取值词表、类型守卫与中文标签（彻底无行业硬编码） */

export const PROJECT_STATUSES = ['active', 'archived', 'cancelled'] as const;
export type ProjectStatus = (typeof PROJECT_STATUSES)[number];
export const isProjectStatus = (v: string): v is ProjectStatus =>
  (PROJECT_STATUSES as readonly string[]).includes(v);
export const PROJECT_STATUS_LABELS: Record<ProjectStatus, string> = {
  active: '进行中',
  archived: '已归档',
  cancelled: '已终止',
};

export const PROJECT_MEMBER_ROLES = ['owner', 'editor', 'viewer'] as const;
export type ProjectMemberRole = (typeof PROJECT_MEMBER_ROLES)[number];
export const isProjectMemberRole = (v: string): v is ProjectMemberRole =>
  (PROJECT_MEMBER_ROLES as readonly string[]).includes(v);
export const PROJECT_MEMBER_ROLE_LABELS: Record<ProjectMemberRole, string> = {
  owner: '项目负责人',
  editor: '协同编辑',
  viewer: '只读查看',
};

export const SUPPLIER_STATUSES = ['active', 'inactive'] as const;
export type SupplierStatus = (typeof SUPPLIER_STATUSES)[number];
export const isSupplierStatus = (v: string): v is SupplierStatus =>
  (SUPPLIER_STATUSES as readonly string[]).includes(v);
export const SUPPLIER_STATUS_LABELS: Record<SupplierStatus, string> = {
  active: '启用',
  inactive: '停用',
};

export const PROJECT_SUPPLIER_STATUSES = ['active', 'excluded'] as const;
export type ProjectSupplierStatus = (typeof PROJECT_SUPPLIER_STATUSES)[number];
export const isProjectSupplierStatus = (v: string): v is ProjectSupplierStatus =>
  (PROJECT_SUPPLIER_STATUSES as readonly string[]).includes(v);
export const PROJECT_SUPPLIER_STATUS_LABELS: Record<ProjectSupplierStatus, string> = {
  active: '跟进中',
  excluded: '整项目已淘汰',
};

export const EVENT_SUPPLIER_STAGES = ['active', 'shortlisted', 'eliminated'] as const;
export type EventSupplierStage = (typeof EVENT_SUPPLIER_STAGES)[number];
export const isEventSupplierStage = (v: string): v is EventSupplierStage =>
  (EVENT_SUPPLIER_STAGES as readonly string[]).includes(v);
export const EVENT_SUPPLIER_STAGE_LABELS: Record<EventSupplierStage, string> = {
  active: '跟进中',
  shortlisted: '入围优选',
  eliminated: '已淘汰',
};

export const ITEM_KINDS = ['demand', 'group'] as const;
export type ItemKind = (typeof ITEM_KINDS)[number];
export const isItemKind = (v: string): v is ItemKind =>
  (ITEM_KINDS as readonly string[]).includes(v);
export const ITEM_KIND_LABELS: Record<ItemKind, string> = {
  demand: '采购目标',
  group: '仅分组，不询价',
};

export const ITEM_ROLES = ['main', 'accessory'] as const;
export type ItemRole = (typeof ITEM_ROLES)[number];
export const isItemRole = (v: string): v is ItemRole =>
  (ITEM_ROLES as readonly string[]).includes(v);
export const ITEM_ROLE_LABELS: Record<ItemRole, string> = {
  main: '主项',
  accessory: '配套',
};

export const ITEM_STATUSES = ['active', 'inactive'] as const;
export type ItemStatus = (typeof ITEM_STATUSES)[number];
export const isItemStatus = (v: string): v is ItemStatus =>
  (ITEM_STATUSES as readonly string[]).includes(v);
export const ITEM_STATUS_LABELS: Record<ItemStatus, string> = {
  active: '有效',
  inactive: '停用',
};

export const SPEC_SOURCE_TYPES = [
  'design_original',
  'supplier_original',
  'user_confirmed',
  'ai_suggested',
] as const;
export type SpecSourceType = (typeof SPEC_SOURCE_TYPES)[number];
export const isSpecSourceType = (v: string): v is SpecSourceType =>
  (SPEC_SOURCE_TYPES as readonly string[]).includes(v);
export const SPEC_SOURCE_TYPE_LABELS: Record<SpecSourceType, string> = {
  design_original: '设计原文',
  supplier_original: '供应商原件',
  user_confirmed: '用户确认',
  ai_suggested: '整理建议/待确认',
};

export const PACKAGE_PLAN_STATUSES = ['active', 'archived'] as const;
export type PackagePlanStatus = (typeof PACKAGE_PLAN_STATUSES)[number];
export const isPackagePlanStatus = (v: string): v is PackagePlanStatus =>
  (PACKAGE_PLAN_STATUSES as readonly string[]).includes(v);

export const RFQ_ROUND_STATUSES = ['active', 'closed', 'cancelled'] as const;
export type RfqRoundStatus = (typeof RFQ_ROUND_STATUSES)[number];
export const isRfqRoundStatus = (v: string): v is RfqRoundStatus =>
  (RFQ_ROUND_STATUSES as readonly string[]).includes(v);
export const RFQ_ROUND_STATUS_LABELS: Record<RfqRoundStatus, string> = {
  active: '进行中',
  closed: '已结束',
  cancelled: '已取消',
};

export const INVITATION_STATUSES = [
  'draft',
  'sent_waiting',
  'responded',
  'clarifying',
  'closed',
  'declined',
] as const;
export type InvitationStatus = (typeof INVITATION_STATUSES)[number];
export const isInvitationStatus = (v: string): v is InvitationStatus =>
  (INVITATION_STATUSES as readonly string[]).includes(v);
export const INVITATION_STATUS_LABELS: Record<InvitationStatus, string> = {
  draft: '待发询',
  sent_waiting: '已发待回',
  responded: '已收回复',
  clarifying: '澄清中',
  closed: '已结束',
  declined: '未参与',
};

export const CORRESPONDENCE_DIRECTIONS = ['outbound', 'inbound', 'internal_note'] as const;
export type CorrespondenceDirection = (typeof CORRESPONDENCE_DIRECTIONS)[number];
export const isCorrespondenceDirection = (v: string): v is CorrespondenceDirection =>
  (CORRESPONDENCE_DIRECTIONS as readonly string[]).includes(v);

export const CORRESPONDENCE_EVENT_TYPES = [
  'initial_rfq',
  'scope_change',
  'inbound_files',
  'supplier_update',
  'clarification_out',
  'clarification_in',
  'follow_up',
] as const;
export type CorrespondenceEventType = (typeof CORRESPONDENCE_EVENT_TYPES)[number];
export const isCorrespondenceEventType = (v: string): v is CorrespondenceEventType =>
  (CORRESPONDENCE_EVENT_TYPES as readonly string[]).includes(v);
export const CORRESPONDENCE_EVENT_TYPE_LABELS: Record<CorrespondenceEventType, string> = {
  initial_rfq: '首次发询',
  scope_change: '追加/变更询价范围',
  inbound_files: '收到供应商资料',
  supplier_update: '厂家主动更新',
  clarification_out: '发出澄清问题',
  clarification_in: '收到澄清回复',
  follow_up: '催办/沟通记录',
};

export const CORRESPONDENCE_DELIVERY_STATUSES = [
  'pending_notify',
  'notified',
  'received',
  'cancelled',
] as const;
export type CorrespondenceDeliveryStatus = (typeof CORRESPONDENCE_DELIVERY_STATUSES)[number];
export const isCorrespondenceDeliveryStatus = (v: string): v is CorrespondenceDeliveryStatus =>
  (CORRESPONDENCE_DELIVERY_STATUSES as readonly string[]).includes(v);
export const CORRESPONDENCE_DELIVERY_STATUS_LABELS: Record<CorrespondenceDeliveryStatus, string> = {
  pending_notify: '待实际告知',
  notified: '已实际告知',
  received: '已收件',
  cancelled: '已作废',
};

export const SCOPE_CHANGE_KINDS = ['initial', 'added', 'amended', 'carried'] as const;
export type ScopeChangeKind = (typeof SCOPE_CHANGE_KINDS)[number];
export const isScopeChangeKind = (v: string): v is ScopeChangeKind =>
  (SCOPE_CHANGE_KINDS as readonly string[]).includes(v);
export const SCOPE_CHANGE_KIND_LABELS: Record<ScopeChangeKind, string> = {
  initial: '首次范围',
  added: '后续追加',
  amended: '需求变更',
  carried: '沿用原范围',
};

export const PROPOSAL_STATUSES = ['active', 'superseded', 'withdrawn'] as const;
export type ProposalStatus = (typeof PROPOSAL_STATUSES)[number];
export const isProposalStatus = (v: string): v is ProposalStatus =>
  (PROPOSAL_STATUSES as readonly string[]).includes(v);

export const RECORD_CHANGE_REASONS = [
  'initial_entry',
  'doc_supplement',
  'entry_correction',
] as const;
export type RecordChangeReason = (typeof RECORD_CHANGE_REASONS)[number];
export const isRecordChangeReason = (v: string): v is RecordChangeReason =>
  (RECORD_CHANGE_REASONS as readonly string[]).includes(v);
export const RECORD_CHANGE_REASON_LABELS: Record<RecordChangeReason, string> = {
  initial_entry: '首次收录',
  doc_supplement: '同版资料补齐',
  entry_correction: '内部录入更正',
};

export const PROPOSAL_TRIGGER_TYPES = [
  'initial_quote',
  'post_append_rebid',
  'clarification_revision',
  'supplier_voluntary_revision',
] as const;
export type ProposalTriggerType = (typeof PROPOSAL_TRIGGER_TYPES)[number];
export const isProposalTriggerType = (v: string): v is ProposalTriggerType =>
  (PROPOSAL_TRIGGER_TYPES as readonly string[]).includes(v);
export const PROPOSAL_TRIGGER_TYPE_LABELS: Record<ProposalTriggerType, string> = {
  initial_quote: '首次报价',
  post_append_rebid: '追加后完整重报',
  clarification_revision: '澄清后修订',
  supplier_voluntary_revision: '供应商主动修订',
};

export const TAX_MODES = ['tax_included', 'tax_excluded', 'unknown'] as const;
export type TaxMode = (typeof TAX_MODES)[number];
export const isTaxMode = (v: string): v is TaxMode =>
  (TAX_MODES as readonly string[]).includes(v);
export const TAX_MODE_LABELS: Record<TaxMode, string> = {
  tax_included: '含税',
  tax_excluded: '不含税',
  unknown: '税费待明确',
};

export const QUOTE_RESPONSE_TYPES = ['offered', 'not_offered', 'tech_only'] as const;
export type QuoteResponseType = (typeof QUOTE_RESPONSE_TYPES)[number];
export const isQuoteResponseType = (v: string): v is QuoteResponseType =>
  (QUOTE_RESPONSE_TYPES as readonly string[]).includes(v);
export const QUOTE_RESPONSE_TYPE_LABELS: Record<QuoteResponseType, string> = {
  offered: '响应供货',
  not_offered: '明确不供',
  tech_only: '仅技术资料',
};

export const QUOTE_PRICING_ROLES = [
  'single_item',
  'bundle_total',
  'separate_fee',
  'discount',
  'included_in_line',
  'free_of_charge',
  'info_breakdown',
] as const;
export type QuotePricingRole = (typeof QUOTE_PRICING_ROLES)[number];
export const isQuotePricingRole = (v: string): v is QuotePricingRole =>
  (QUOTE_PRICING_ROLES as readonly string[]).includes(v);
export const QUOTE_PRICING_ROLE_LABELS: Record<QuotePricingRole, string> = {
  single_item: '单项价',
  bundle_total: '成套打包价',
  separate_fee: '独立费用',
  discount: '优惠/折扣',
  included_in_line: '已含于承价行',
  free_of_charge: '明确免费',
  info_breakdown: '构成说明(不另计)',
};

export const BUNDLE_BREAKABLE_MODES = ['yes', 'no', 'unknown'] as const;
export type BundleBreakableMode = (typeof BUNDLE_BREAKABLE_MODES)[number];
export const isBundleBreakableMode = (v: string): v is BundleBreakableMode =>
  (BUNDLE_BREAKABLE_MODES as readonly string[]).includes(v);
export const BUNDLE_BREAKABLE_LABELS: Record<BundleBreakableMode, string> = {
  yes: '允许拆供',
  no: '不可拆购',
  unknown: '拆购条件待确认',
};

export const DEVIATION_LEVELS = [
  'normal',
  'conforming',
  'minor_deviation',
  'major_deviation',
  'pending_clarify',
] as const;
export type DeviationLevel = (typeof DEVIATION_LEVELS)[number];
export const isDeviationLevel = (v: string): v is DeviationLevel =>
  (DEVIATION_LEVELS as readonly string[]).includes(v);
export const DEVIATION_LEVEL_LABELS: Record<DeviationLevel, string> = {
  normal: '未标记',
  conforming: '符合要求',
  minor_deviation: '一般偏离',
  major_deviation: '重大偏离',
  pending_clarify: '待澄清核实',
};

export const FEE_BINDING_MODES = ['independent', 'mandatory', 'optional'] as const;
export type FeeBindingMode = (typeof FEE_BINDING_MODES)[number];
export const isFeeBindingMode = (v: string): v is FeeBindingMode =>
  (FEE_BINDING_MODES as readonly string[]).includes(v);
export const FEE_BINDING_MODE_LABELS: Record<FeeBindingMode, string> = {
  independent: '独立项',
  mandatory: '随主机计价',
  optional: '可选加配',
};

export const DOCUMENT_SCOPES = ['project', 'supplier_qualification'] as const;
export type DocumentScope = (typeof DOCUMENT_SCOPES)[number];
export const isDocumentScope = (v: string): v is DocumentScope =>
  (DOCUMENT_SCOPES as readonly string[]).includes(v);

export const CLARIFICATION_SCOPE_KINDS = [
  'supplier',
  'design_institute',
  'internal_decision',
] as const;
export type ClarificationScopeKind = (typeof CLARIFICATION_SCOPE_KINDS)[number];
export const isClarificationScopeKind = (v: string): v is ClarificationScopeKind =>
  (CLARIFICATION_SCOPE_KINDS as readonly string[]).includes(v);
export const CLARIFICATION_SCOPE_KIND_LABELS: Record<ClarificationScopeKind, string> = {
  supplier: '发给供应商',
  design_institute: '设计院核实',
  internal_decision: '甲方内部决策',
};

export const COVERAGE_ROLES = [
  'supply_primary',
  'supply_included',
  'partial_component',
  'info_reference',
] as const;
export type CoverageRole = (typeof COVERAGE_ROLES)[number];
export const isCoverageRole = (v: string): v is CoverageRole =>
  (COVERAGE_ROLES as readonly string[]).includes(v);
export const COVERAGE_ROLE_LABELS: Record<CoverageRole, string> = {
  supply_primary: '主供货覆盖',
  supply_included: '已含配套覆盖',
  partial_component: '部分构成(待核)',
  info_reference: '仅作参考说明',
};

export const COMMERCIAL_CONDITION_RULE_TYPES = [
  'standalone',
  'requires_lines',
  'requires_full_proposal',
  'unclear',
] as const;
export type CommercialConditionRuleType = (typeof COMMERCIAL_CONDITION_RULE_TYPES)[number];
export const isCommercialConditionRuleType = (v: string): v is CommercialConditionRuleType =>
  (COMMERCIAL_CONDITION_RULE_TYPES as readonly string[]).includes(v);
export const COMMERCIAL_CONDITION_LABELS: Record<CommercialConditionRuleType, string> = {
  standalone: '可独立采购生效',
  requires_lines: '需同时选用指定行',
  requires_full_proposal: '需本方案全采才生效',
  unclear: '适用条件待确认',
};

export const DOCUMENT_PURPOSES = [
  'rfq_outbound',
  'requirement_spec',
  'quote',
  'tech_agreement',
  'clarification_letter',
  'clarification_reply',
  'other',
] as const;
export type DocumentPurpose = (typeof DOCUMENT_PURPOSES)[number];
export const isDocumentPurpose = (v: string): v is DocumentPurpose =>
  (DOCUMENT_PURPOSES as readonly string[]).includes(v);
export const DOCUMENT_PURPOSE_LABELS: Record<DocumentPurpose, string> = {
  rfq_outbound: '我方询价函/清单',
  requirement_spec: '需求技术规格/图纸',
  quote: '供应商报价书',
  tech_agreement: '技术协议/方案书',
  clarification_letter: '我方澄清函',
  clarification_reply: '供应商澄清回复',
  other: '其他资料',
};

export const CLARIFICATION_ISSUE_TYPES = [
  'technical',
  'commercial',
  'scope_gap',
  'price_check',
  'design_verify',
  'owner_decision',
] as const;
export type ClarificationIssueType = (typeof CLARIFICATION_ISSUE_TYPES)[number];
export const isClarificationIssueType = (v: string): v is ClarificationIssueType =>
  (CLARIFICATION_ISSUE_TYPES as readonly string[]).includes(v);
export const CLARIFICATION_ISSUE_TYPE_LABELS: Record<ClarificationIssueType, string> = {
  technical: '技术澄清',
  commercial: '商务条款',
  scope_gap: '范围漏项/数量差异',
  price_check: '价格核对',
  design_verify: '设计院核实',
  owner_decision: '甲方内部决策',
};

export const CLARIFICATION_STATUSES = [
  'open',
  'sent',
  'replied_pending_verify',
  'resolved',
  'accepted_deviation',
] as const;
export type ClarificationStatus = (typeof CLARIFICATION_STATUSES)[number];
export const isClarificationStatus = (v: string): v is ClarificationStatus =>
  (CLARIFICATION_STATUSES as readonly string[]).includes(v);
export const CLARIFICATION_STATUS_LABELS: Record<ClarificationStatus, string> = {
  open: '待发出',
  sent: '已发待复',
  replied_pending_verify: '已复待核',
  resolved: '已核对解决',
  accepted_deviation: '接受偏离关闭',
};

export const CLARIFICATION_REF_ROLES = [
  'target_item',
  'raised_on_version',
  'replied_by_version',
  'outbound_correspondence',
  'inbound_correspondence',
  'verified_by_version',
] as const;
export type ClarificationRefRole = (typeof CLARIFICATION_REF_ROLES)[number];
export const isClarificationRefRole = (v: string): v is ClarificationRefRole =>
  (CLARIFICATION_REF_ROLES as readonly string[]).includes(v);

export const REVIEW_TYPES = [
  'technical_acceptability',
  'requirement_applicability',
  'completeness_override',
] as const;
export type ReviewType = (typeof REVIEW_TYPES)[number];
export const isReviewType = (v: string): v is ReviewType =>
  (REVIEW_TYPES as readonly string[]).includes(v);

export const REVIEW_VERDICTS = [
  'acceptable',
  'clarification_needed',
  'rejected',
  'applicable',
  'rebid_required',
] as const;
export type ReviewVerdict = (typeof REVIEW_VERDICTS)[number];
export const isReviewVerdict = (v: string): v is ReviewVerdict =>
  (REVIEW_VERDICTS as readonly string[]).includes(v);
export const REVIEW_VERDICT_LABELS: Record<ReviewVerdict, string> = {
  acceptable: '技术可接受',
  clarification_needed: '需澄清确认',
  rejected: '不可接受',
  applicable: '变更后仍适用',
  rebid_required: '需重报',
};

export const COMPARISON_SCOPE_MODES = [
  'selected_union',
  'package_plan',
  'single_package',
  'custom_items',
] as const;
export type ComparisonScopeMode = (typeof COMPARISON_SCOPE_MODES)[number];
export const isComparisonScopeMode = (v: string): v is ComparisonScopeMode =>
  (COMPARISON_SCOPE_MODES as readonly string[]).includes(v);
