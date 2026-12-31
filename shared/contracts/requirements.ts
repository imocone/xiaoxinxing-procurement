import type {
  ItemKind,
  ItemRole,
  ItemStatus,
  PackagePlanStatus,
  ProjectMemberRole,
  ProjectStatus,
  SpecSourceType,
  SupplierStatus,
} from './enums';

export type EvaluationBasis = 'performance';
export interface ProjectDto {
  evaluationBasis?: EvaluationBasis;
  fieldAliases?:import('../requirements-grid').FieldAlias[];
  viewerId?:string;
  myRole?: ProjectMemberRole;
  canWrite?: boolean;
  canViewPrice?: boolean;
  canManageMembers?: boolean;
  canDelete?: boolean;
  id: string;
  code: string;
  name: string;
  description: string | null;
  defaultCurrency: string;
  status: ProjectStatus;
  ownerUserId: string | null;
  ownerName: string | null;
  lockVersion: number;
  activeListVersionNo?: number;
  createdAt: string;
  updatedAt: string;
  itemCount?: number;
  invitationCount?: number;
}

export interface ProjectListVersionSummary {
  addedCount: number;
  modifiedCount: number;
  deactivatedCount: number;
  unchangedCount: number;
  addedCodes?: string[];
  modifiedCodes?: string[];
  deactivatedCodes?: string[];
  activeMainCount?: number;
  activeSubCount?: number;
  activeGroupCount?: number;
}

export interface ProjectListVersionDto {
  id: string;
  projectId: string;
  versionNo: number;
  title: string;
  sourceFileName: string | null;
  summary: ProjectListVersionSummary;
  createdBy: string | null;
  createdByName: string | null;
  createdAt: string;
}

export interface ImportVersionDiffImpactedSupplier {
  supplierId: string;
  supplierName: string;
  invitationId: string;
  affectedCount: number;
  affectedCodes: string[];
}

export interface ImportVersionDiffAwardedImpact {
  itemId: string;
  itemCode: string;
  name: string;
  changeKind: 'modified' | 'deactivated';
  awardedSuppliers: string[];
  awardedTotalQty: string;
  unit: string | null;
}

export interface ImportVersionDiffSummaryDto {
  currentListVersionNo: number;
  nextListVersionNo: number;
  addedCount: number;
  modifiedCount: number;
  deactivatedCount: number;
  unchangedCount: number;
  addedCodes: string[];
  modifiedCodes: string[];
  deactivatedItems: Array<{
    itemId: string;
    itemCode: string;
    name: string;
    modelSpec: string | null;
    quantityRaw: string | null;
    unit: string | null;
  }>;
  impactedSuppliers: ImportVersionDiffImpactedSupplier[];
  unaffectedQuotedCount: number;
  awardedImpactedItems?: ImportVersionDiffAwardedImpact[];
}

export interface CreateProjectRequest {
  evaluationBasis?: EvaluationBasis;
  code: string;
  name: string;
  description?: string;
  defaultCurrency?: string;
}

export interface UpdateProjectRequest {
  fieldAliases?:import('../requirements-grid').FieldAlias[];
  expectedLockVersion?: number;
  name?: string;
  description?: string;
  defaultCurrency?: string;
  status?: ProjectStatus;
}

export interface SupplierContact {
  name: string;
  role?: string;
  phone?: string;
  wechat?: string;
  email?: string;
}

export interface SupplierDto {
  canMaintain?: boolean;
  id: string;
  code: string;
  name: string;
  shortName: string | null;
  contacts: SupplierContact[];
  capabilities: string[];
  notes: string | null;
  status: SupplierStatus;
  lockVersion?: number;
  createdAt: string;
  updatedAt: string;
}

export interface CreateSupplierRequest {
  code: string;
  name: string;
  shortName?: string;
  contacts?: SupplierContact[];
  capabilities?: string[];
  notes?: string;
}

export interface UpdateSupplierRequest {
  expectedLockVersion?: number;
  code?: string;
  name?: string;
  shortName?: string;
  contacts?: SupplierContact[];
  capabilities?: string[];
  notes?: string;
  status?: SupplierStatus;
}

export type RequirementSection = '工况' | '参数' | '供货';

export interface ItemSpecParam {
  section?: RequirementSection;
  format?: 'text' | 'field' | 'table';
  cells?: string[][];
  name: string;
  value: string;
  unit?: string;
  note?: string;
  sourceType: SpecSourceType;
  sourceRef?: string;
}

export interface ItemRequirementRevisionDto {
  id: string;
  projectId: string;
  projectItemId: string;
  revisionNo: number;
  name: string;
  modelSpec?: string | null;
  quantityRaw: string | null;
  quantityNum: string | null;
  unit: string | null;
  specs: ItemSpecParam[];
  operatingConditions: string | null;
  sourceNote: string | null;
  changeReason: string | null;
  createdAt: string;
  documentIds: string[];
}

export interface ProjectItemDto {
  progress?: { sent: number; quoted: number; pending: boolean; locked: boolean; history: boolean };
  id: string;
  projectId: string;
  parentId: string | null;
  itemCode: string;
  itemKind: ItemKind;
  itemRole?: ItemRole;
  assemblyGroup?: string | null;
  categoryPath: string | null;
  tags: string[];
  sortOrder: number;
  status: ItemStatus;
  currentRevisionId: string | null;
  lockVersion: number;
  currentRevision: ItemRequirementRevisionDto | null;
  createdAt: string;
  updatedAt: string;
}

export interface SaveItemRevisionRequest {
  itemId?: string;
  parentId?: string | null;
  itemCode: string;
  itemKind?: ItemKind;
  itemRole?: ItemRole;
  assemblyGroup?: string | null;
  categoryPath?: string | null;
  tags?: string[];
  sortOrder?: number;
  status?: ItemStatus;
  expectedLockVersion?: number;
  name: string;
  modelSpec?: string | null;
  quantityRaw?: string | null;
  quantityNum?: string | null;
  unit?: string | null;
  specs?: ItemSpecParam[];
  operatingConditions?: string | null;
  sourceNote?: string | null;
  changeReason?: string | null;
  documentLinks?: Array<{ documentId: string; purposes?: string[] }>;
  idempotencyKey?: string;
}

export interface UpdateItemMetadataRequest {
  itemCode?: string;
  parentId?: string | null;
  itemKind?: ItemKind;
  itemRole?: ItemRole;
  assemblyGroup?: string | null;
  categoryPath?: string | null;
  tags?: string[];
  sortOrder?: number;
  status?: ItemStatus;
  expectedLockVersion?: number;
}

export interface SheetChange extends SaveItemRevisionRequest {
  metadataOnly?: boolean;
  parentCode?: string | null;
}

export interface ImportItemPreviewRow {
  equipmentClass?: string;
  rowNo: number;
  itemCode: string;
  name: string;
  modelSpec?: string | null;
  parentCode: string | null;
  itemKind: ItemKind;
  itemRole?: ItemRole;
  assemblyGroup?: string | null;
  categoryPath: string | null;
  quantityRaw: string | null;
  quantityNum: string | null;
  unit: string | null;
  specs: ItemSpecParam[];
  operatingConditions: string | null;
  sourceNote: string | null;
  isDuplicate?: boolean;
  diffKind?: 'added' | 'modified' | 'unchanged';
  changeSummary?: string | null;
  cleaningNotes?: string[];
  warnings: string[];
  errors: string[];
}

export interface ImportItemsPreviewResponse {
  fileName: string;
  sheetName: string;
  contractVersion?: string;
  assemblyGroupCount?: number;
  groupCount?: number;
  totalRows: number;
  mainCount: number;
  subCount: number;
  validRows: number;
  newCount?: number;
  duplicateCount?: number;
  cleanedCount?: number;
  cleaningHighlights?: string[];
  errorCount: number;
  warningCount: number;
  capturedSpecColumns: string[];
  footerNotes: string[];
  versionDiff?: ImportVersionDiffSummaryDto;
  rows: ImportItemPreviewRow[];
}

export interface CommitImportItemsRequest {
  rows: Array<{
    itemCode: string;
    name: string;
    modelSpec?: string | null;
    parentCode?: string | null;
    itemKind?: ItemKind;
    itemRole?: ItemRole;
    assemblyGroup?: string | null;
    equipmentClass?: string;
    categoryPath?: string | null;
    quantityRaw?: string | null;
    quantityNum?: string | null;
    unit?: string | null;
    specs?: ItemSpecParam[];
    operatingConditions?: string | null;
    sourceNote?: string | null;
    sortOrder: number;
  }>;
  replaceWholeList?: boolean;
  fileName?: string;
  idempotencyKey?: string;
}

export interface CommitImportItemsResponse {
  createdCount: number;
  skippedCount: number;
  modifiedCount?: number;
  deactivatedCount?: number;
  unchangedCount?: number;
  listVersionNo?: number;
  itemIds: string[];
}

export interface PackageItemDto {
  id: string;
  packageId: string;
  projectItemId: string;
  sortOrder: number;
}

export interface PackageDto {
  id: string;
  projectId: string;
  planId: string;
  code: string;
  name: string;
  ownerUserId: string | null;
  ownerName: string | null;
  targetDueDate: string | null;
  notes: string | null;
  sortOrder: number;
  itemIds: string[];
}

export interface PackagePlanDto {
  id: string;
  projectId: string;
  name: string;
  description: string | null;
  isDefault: boolean;
  status: PackagePlanStatus;
  packages: PackageDto[];
}

export interface CreatePackagePlanRequest {
  name: string;
  description?: string;
  isDefault?: boolean;
}

export interface CreatePackageRequest {
  planId: string;
  code: string;
  name: string;
  ownerName?: string;
  targetDueDate?: string;
  notes?: string;
  itemIds?: string[];
}

export interface UpdatePackageItemsRequest {
  itemIds: string[];
}
