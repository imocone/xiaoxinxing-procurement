export type ReviewPin = {
  documentId: string;
  page: number;
  x?: number;
  y?: number;
  clause?: string;
};
export type QuoteSection = 'commercial' | 'technical';
export type ReviewField = {
  quoteSection?: QuoteSection;
  id: string;
  lineId: string;
  /** 可选：在多设备合报行或“已含在主机内无独立报价行”场景下，将参数精准归属到具体需求设备位号 */
  itemCode?: string;
  group: 'line' | 'params' | 'aux' | 'supply';
  label: string;
  value: string;
  pins: ReviewPin[];
  custom?: boolean;
  history?: Array<{ value: string; pins: ReviewPin[]; at: string; by: string }>;
};
export type ReviewSuggestion = {
  summary?: string;
  basis?: string;
  differencePins?: ReviewPin[];
  id: string;
  lineId: string;
  text: string;
  pins: ReviewPin[];
  fieldId?: string;
  dismissed?: boolean;
};
export type ReceiptIssue = {
  quoteSection?: QuoteSection;
  group?: ReviewField['group'];
  fieldId?: string;
  scopeKind?: 'supplier' | 'design_institute' | 'internal_decision';
  issueKey: string;
  kind: 'deviation' | 'clarify' | 'internal';
  title: string;
  requirement: string;
  response: string;
  impact?: string;
  /** 面向内部采购/技术人员的处置建议（如“要求厂家补充某参数”），与发给供应商的 question 分离 */
  guidance?: string;
  blocking: boolean;
  lineNos: number[];
  itemIds: string[];
  question: string;
  pins: ReviewPin[];
  wholeOffer?: boolean;
  issueType?: 'missing_technical_agreement';
  unitMatch?: boolean;
  /** 仅当新版原件该条款发生实质恶化、确需推翻历史人工“误报取消/已接受差异”重开待办时显式填写原因 */
  reopenReason?: string;
};
export type ReviewContextHistoryEntry = Partial<Omit<ReceiptIssue, 'lineNos' | 'pins' | 'question'>> & {
  lineIds?: string[];
  itemCodes?: string[];
  decision?: string;
  versionId?: string;
  lineId?: string;
  fieldId?: string;
  pins?: ReviewPin[];
  question?: string;
  status?: string;
};
export type ReviewContext = Partial<Omit<ReceiptIssue,'lineNos'|'pins'|'question'>> & {
  lineIds?: string[];
  itemCodes?: string[];
  decision?: string;
  versionId: string;
  lineId?: string;
  fieldId?: string;
  original?: string;
  pins: ReviewPin[];
  suggestionId?: string;
  listChangeRequote?: boolean;
  history?: ReviewContextHistoryEntry[];
};
export type QuoteOrigin = {
  groupCodes?: string[];
  groupItemIds?: string[];
  /** Legacy evidence shown beside the source position, never a supply link. */
  evidenceCode?: string;
  partKind?: 'split'|'accessory'|'outside';
  accessoryParentCode?: string;
  parentLineNo?: number;
  costMode?: 'included'|'additional'|'optional'|'unknown';
  order: number;
  code: string | null;
  review?: {code: string; sentRevisionId: string; currentRevisionId: string; basis: string; distinction: string; pins: ReviewPin[]};
  kind: 'reviewed' | 'matched' | 'allocated' | 'fee' | 'extra' | 'previous' | 'zero' | 'reference';
  originalMinor: string | null;
  supplement?: { documentId: string; code: string; location: string; basis: string };
  allocation?: { code: string; by: string; basis: string };
  difference?: {revisionId: string; requirement: string; response: string; impact: string};
  note?: string;
  keepGroupedReason?: string;
};

export type OriginalRegister = {
  documentId: string;
  sha256: string;
  currency: string;
  minorUnit: number;
  coverTotalMinor: string | null;
  segments: Array<{prefix:string;count:number;zeroCount:number}>;
  rows: Array<{ order:number; code: string | null; documentId:string; location:string;
    quantity:string|null; unitPrice:string|null; amountMinor:string|null;
    mathRole?: 'add' | 'included' | 'subtotal' | 'unpriced' }>;
  totalMinor: string;
};
export type QuoteReceipt = {
  issues?: ReceiptIssue[];
  invitationLock: number;
  documents: Array<{ id: string; sha256: string; pages: number; kind?: 'quote'|'technical'|'combined'|'configuration'|'other' }>;
  origins: Array<QuoteOrigin & { lineNo: number }>;
  fields: Array<Pick<ReviewField,'id'|'label'|'group'|'value'|'pins'|'quoteSection'|'itemCode'> & { lineNo: number }>;
  suggestions: Array<Pick<ReviewSuggestion,'id'|'text'|'fieldId'|'summary'|'basis'|'pins'|'differencePins'> & { lineNo: number }>;
};

export type ReviewSheet = {
  origins?: Record<string, QuoteOrigin>;
  dismissed?: string[];
  fields: ReviewField[];
  suggestions: ReviewSuggestion[];
};

import type { ClarificationDto } from './contracts/evaluation';
import type { ClarificationAction } from './contracts/letters';
export type ReviewTask = ClarificationDto & {
  context?: ReviewContext;
  currentField?: ReviewField;
  supplierName: string;
  device: string;
  supplierId: string;
  roundNo: number;
};
export type ReviewCreateOptions = {
  scopeKind?: 'supplier' | 'design_institute' | 'internal_decision';
  kind?: 'deviation' | 'clarify' | 'internal';
  blocking?: boolean;
  lineIds?: string[];
  itemIds?: string[];
  wholeOffer?: boolean;
  listChangeRequote?: boolean;
};
export type ReviewDeskApi = {
  scopeKey: string;
  title: string;
  disabled: boolean;
  busy: boolean;
  open: boolean;
  setOpen: (v: boolean) => void;
  tasks: ReviewTask[];
  allTasks: ReviewTask[];
  onAll: (active: boolean) => void;
  docs: import('./contracts/documents').DocumentDto[];
  exchanges: import('./contracts/sourcing').CorrespondenceDto[];
  seed?: { field?: ReviewField; suggestion?: ReviewSuggestion; lineId?: string; stamp: number };
  onCreate: (
    question: string,
    pins: ReviewPin[],
    field?: ReviewField,
    suggestionId?: string,
    options?: ReviewCreateOptions,
  ) => Promise<void>;
  onAction: (
    action: Omit<
      ClarificationAction,
      'invitationId' | 'expectedLockVersion' | 'idempotencyKey'
    >,
    files: File[],
  ) => Promise<void>;
  onView: (pin: ReviewPin) => void;
  onPick: (
    initial: ReviewPin | undefined,
    accept: (pin: ReviewPin) => void,
  ) => void;
  onJump: (task: ReviewTask, revDocId?: string, focusLineId?: string, focusItemCode?: string) => void;
};

/** Read-only working notes for the live table, never part of a priced snapshot. */
export type ComparisonReviews = Record<string, ReviewSheet>;
