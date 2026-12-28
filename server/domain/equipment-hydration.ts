import {
  isItemKind,
  isItemRole,
  isScopeChangeKind,
  normalizeDecimalText,
  type ItemRequirementRevisionDto,
  type ScopeItemSnapshotDto,
} from '../../shared/api.interface';
import { parseSpecs } from './item-specs';
import { parseQuantityInput } from './quantity';

const toIso = (val: unknown): string => {
  if (!val) return '';
  if (val instanceof Date) return val.toISOString();
  return String(val);
};

export interface RawItemRevisionSource {
  id: unknown;
  projectId: unknown;
  projectItemId: unknown;
  revisionNo: unknown;
  name: unknown;
  modelSpec?: unknown;
  quantityRaw?: unknown;
  quantityNum?: unknown;
  unit?: unknown;
  specsJson?: unknown;
  operatingConditions?: unknown;
  sourceNote?: unknown;
  changeReason?: unknown;
  createdAt?: unknown;
}

/** 唯一设备需求修订 DTO 装配入口（listProjectItems / listItemRevisions / updateItemMetadata 共用） */
export const hydrateItemRevision = (
  r: RawItemRevisionSource,
  documentIds: string[],
): ItemRequirementRevisionDto => {
  const rawQtyStr =
    r.quantityRaw !== null && r.quantityRaw !== undefined ? String(r.quantityRaw) : null;
  const numQtyStr =
    r.quantityNum !== null && r.quantityNum !== undefined ? String(r.quantityNum) : null;
  return {
    id: String(r.id ?? ''),
    projectId: String(r.projectId ?? ''),
    projectItemId: String(r.projectItemId ?? ''),
    revisionNo: Number(r.revisionNo ?? 1),
    name: String(r.name ?? ''),
    modelSpec: r.modelSpec !== null && r.modelSpec !== undefined ? String(r.modelSpec) : null,
    quantityRaw: normalizeDecimalText(rawQtyStr) ?? normalizeDecimalText(numQtyStr),
    quantityNum: normalizeDecimalText(numQtyStr),
    unit: r.unit !== null && r.unit !== undefined ? String(r.unit) : null,
    specs: parseSpecs(r.specsJson),
    operatingConditions:
      r.operatingConditions !== null && r.operatingConditions !== undefined
        ? String(r.operatingConditions)
        : null,
    sourceNote: r.sourceNote !== null && r.sourceNote !== undefined ? String(r.sourceNote) : null,
    changeReason:
      r.changeReason !== null && r.changeReason !== undefined ? String(r.changeReason) : null,
    createdAt: toIso(r.createdAt),
    documentIds,
  };
};

export interface RawScopeSnapshotSource {
  id: unknown;
  correspondenceId: unknown;
  projectItemId: unknown;
  parentId?: unknown;
  sortOrder?: unknown;
  itemCode: unknown;
  itemKind?: unknown;
  itemRole?: unknown;
  assemblyGroup?: unknown;
  itemRequirementRevisionId: unknown;
  revisionNo?: unknown;
  snapshotName?: unknown;
  snapshotModelSpec?: unknown;
  inquiryQuantity?: string | null;
  snapshotQuantityRaw?: unknown;
  snapshotQuantityNum?: unknown;
  snapshotUnit?: unknown;
  snapshotSpecsRaw?: unknown;
  snapshotOperatingConditions?: unknown;
  sourcePackageId?: unknown;
  sourcePackageName?: unknown;
  changeKind?: unknown;
  hasNewerItemRevision?: unknown;
  latestRevisionNo?: unknown;
}

/** 唯一发函范围快照 DTO 装配入口（getInvitationWorkspace 与 getScopeSnapshot 共用，消除双份漂移） */
export const hydrateScopeItemSnapshot = (
  src: RawScopeSnapshotSource,
): ScopeItemSnapshotDto => {
  const kindStr: string = String(src.itemKind ?? 'demand');
  const parentIdVal: string | null =
    src.parentId !== null && src.parentId !== undefined && String(src.parentId) !== ''
      ? String(src.parentId)
      : null;
  const roleStr: string = String(src.itemRole ?? (parentIdVal ? 'accessory' : 'main'));
  const chgStr: string = String(src.changeKind ?? 'initial');
  const inquiryQty: string | null =
    src.inquiryQuantity !== null && src.inquiryQuantity !== undefined && src.inquiryQuantity !== ''
      ? String(src.inquiryQuantity)
      : null;
  const rawQty: string | null =
    src.snapshotQuantityRaw !== null && src.snapshotQuantityRaw !== undefined
      ? String(src.snapshotQuantityRaw)
      : null;
  const numQty: string | null =
    src.snapshotQuantityNum !== null && src.snapshotQuantityNum !== undefined
      ? String(src.snapshotQuantityNum)
      : null;
  const sortOrderNum: number = Number(src.sortOrder ?? 0);
  return {
    id: String(src.id ?? ''),
    correspondenceId: String(src.correspondenceId ?? ''),
    projectItemId: String(src.projectItemId ?? ''),
    parentId: parentIdVal,
    sortOrder: Number.isFinite(sortOrderNum) ? sortOrderNum : 0,
    itemCode: String(src.itemCode ?? ''),
    itemKind: isItemKind(kindStr) ? kindStr : 'demand',
    itemRole: isItemRole(roleStr) ? roleStr : parentIdVal ? 'accessory' : 'main',
    assemblyGroup:
      src.assemblyGroup !== null && src.assemblyGroup !== undefined && String(src.assemblyGroup).trim() !== ''
        ? String(src.assemblyGroup).trim()
        : null,
    itemRequirementRevisionId: String(src.itemRequirementRevisionId ?? ''),
    revisionNo: Number(src.revisionNo ?? 1),
    snapshotName: String(src.snapshotName ?? ''),
    snapshotModelSpec:
      src.snapshotModelSpec !== null && src.snapshotModelSpec !== undefined
        ? String(src.snapshotModelSpec)
        : null,
    inquiryQuantity: inquiryQty,
    snapshotQuantityRaw:
      normalizeDecimalText(inquiryQty ?? rawQty) ?? normalizeDecimalText(numQty),
    snapshotQuantityNum: inquiryQty
      ? normalizeDecimalText(parseQuantityInput(inquiryQty).quantityNum)
      : normalizeDecimalText(numQty),
    snapshotUnit:
      src.snapshotUnit !== null && src.snapshotUnit !== undefined
        ? String(src.snapshotUnit)
        : null,
    snapshotSpecs: parseSpecs(src.snapshotSpecsRaw),
    snapshotOperatingConditions:
      src.snapshotOperatingConditions !== null && src.snapshotOperatingConditions !== undefined
        ? String(src.snapshotOperatingConditions)
        : null,
    sourcePackageId:
      src.sourcePackageId !== null && src.sourcePackageId !== undefined
        ? String(src.sourcePackageId)
        : null,
    sourcePackageName:
      src.sourcePackageName !== null && src.sourcePackageName !== undefined
        ? String(src.sourcePackageName)
        : null,
    changeKind: isScopeChangeKind(chgStr) ? chgStr : 'initial',
    hasNewerItemRevision: Boolean(src.hasNewerItemRevision),
    latestRevisionNo: Number(src.latestRevisionNo ?? 1),
  };
};

/** 统一发函快照排序（遵循设备清单 sortOrder 优先 + 自然编号兜底） */
export const sortScopeSnapshots = (
  items: ScopeItemSnapshotDto[],
  compareCode: (a: string, b: string) => number,
): ScopeItemSnapshotDto[] =>
  items.sort((a: ScopeItemSnapshotDto, b: ScopeItemSnapshotDto) => {
    const orderA: number = (a.sortOrder ?? 0) > 0 ? (a.sortOrder as number) : Number.MAX_SAFE_INTEGER;
    const orderB: number = (b.sortOrder ?? 0) > 0 ? (b.sortOrder as number) : Number.MAX_SAFE_INTEGER;
    if (orderA !== orderB) return orderA - orderB;
    return compareCode(a.itemCode, b.itemCode);
  });
