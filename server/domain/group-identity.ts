import { isUuidString } from './uuid-validation';

export interface GroupIdentityValidationInput {
  label: string;
  groupCodes: unknown;
  groupItemIds: unknown;
  partKind?: unknown;
  itemLinksLength?: number;
  originKind?: string;
}

export type GroupIdentityValidationResult =
  | {
      ok: true;
      groupCodes?: string[];
      groupItemIds?: string[];
      error?: undefined;
    }
  | {
      ok: false;
      error: string;
      groupCodes?: undefined;
      groupItemIds?: undefined;
    };

/**
 * 统一校验单条原行或报价行的多工位合报身份（groupCodes 与 groupItemIds 双向契约）：
 * - groupItemIds 绝对不可脱离 groupCodes 单独出现；
 * - 出现 groupCodes 时必须 >= 2 项、<= 500 项、非空且去重，且不可与 partKind/itemLinks 并存；
 * - 出现 groupItemIds 时必须全部为标准 UUID、去重且与 groupCodes 数量严格一致。
 */
export function validateGroupIdentityPair(
  input: GroupIdentityValidationInput,
): GroupIdentityValidationResult {
  const { label, groupCodes, groupItemIds, partKind, itemLinksLength = 0, originKind } = input;

  let normCodes: string[] | undefined;
  if (groupCodes !== undefined && groupCodes !== null) {
    if (!Array.isArray(groupCodes)) {
      return { ok: false, error: `${label}合报编号格式有误：groupCodes 必须为非空文本数组` };
    }
    if (groupCodes.length > 0) {
      if (groupCodes.length < 2 || groupCodes.length > 500) {
        return { ok: false, error: `${label}合报编号（groupCodes）须包含 2 至 500 项` };
      }
      const trimmed: string[] = [];
      for (const raw of groupCodes) {
        if (typeof raw !== 'string' || !raw.trim()) {
          return { ok: false, error: `${label}合报编号格式有误：groupCodes 必须为非空文本数组` };
        }
        trimmed.push(raw.trim());
      }
      if (new Set(trimmed).size !== trimmed.length) {
        return { ok: false, error: `${label}合报编号（groupCodes）不可重复` };
      }
      if (originKind !== undefined && originKind !== 'extra' && originKind !== 'previous') {
        return { ok: false, error: `${label}普通单机行不得携带合报身份` };
      }
      if (Boolean(partKind) || itemLinksLength > 0) {
        return { ok: false, error: `${label}合报行不得同时挂接设备关联或子项归属` };
      }
      normCodes = trimmed;
    }
  }

  let normIds: string[] | undefined;
  if (groupItemIds !== undefined && groupItemIds !== null) {
    if (!Array.isArray(groupItemIds) || groupItemIds.length < 2 || groupItemIds.length > 500) {
      return { ok: false, error: `${label} groupItemIds 必须为不少于 2 项的 UUID 数组` };
    }
    if (!normCodes) {
      return {
        ok: false,
        error: `${label}合报设备标识（groupItemIds）必须与合报编号（groupCodes）成对出现，普通单机行不得携带合报身份`,
      };
    }
    const trimmedIds: string[] = [];
    for (const rawId of groupItemIds) {
      if (typeof rawId !== 'string' || !isUuidString(rawId.trim())) {
        return { ok: false, error: `${label} groupItemIds 元素必须为合法 UUID` };
      }
      trimmedIds.push(rawId.trim());
    }
    if (
      trimmedIds.length !== normCodes.length ||
      new Set(trimmedIds).size !== trimmedIds.length
    ) {
      return {
        ok: false,
        error: `${label}合报设备标识（groupItemIds）必须去重且与合报编号数量一致`,
      };
    }
    normIds = trimmedIds;
  }

  return {
    ok: true,
    ...(normCodes ? { groupCodes: normCodes } : {}),
    ...(normIds ? { groupItemIds: normIds } : {}),
  };
}

/**
 * 校验提炼原行（receipt.origins[i]）与对应报价行（lines[i]）的合报身份严格一致：
 * - 各自先通过 validateGroupIdentityPair；
 * - 若任意一侧提供 groupCodes/groupItemIds，另一侧不得出现顺序颠倒、内容不同或孤立携带。
 */
export function validateOriginAndLineGroupIdentity(params: {
  label: string;
  originKind: string;
  originPartKind?: unknown;
  originGroupCodes: unknown;
  originGroupItemIds: unknown;
  linePartKind?: unknown;
  lineItemLinksLength: number;
  lineGroupCodes: unknown;
  lineGroupItemIds: unknown;
}): { ok: true; error?: undefined } | { ok: false; error: string } {
  const originRes = validateGroupIdentityPair({
    label: `${params.label}提炼原行`,
    originKind: params.originKind,
    partKind: params.originPartKind,
    itemLinksLength: params.originGroupCodes ? params.lineItemLinksLength : 0,
    groupCodes: params.originGroupCodes,
    groupItemIds: params.originGroupItemIds,
  });
  if (!originRes.ok) return originRes;

  const lineRes = validateGroupIdentityPair({
    label: `${params.label}报价行`,
    partKind: params.linePartKind,
    itemLinksLength: params.lineItemLinksLength,
    groupCodes: params.lineGroupCodes,
    groupItemIds: params.lineGroupItemIds,
  });
  if (!lineRes.ok) return lineRes;

  if (lineRes.groupCodes) {
    if (
      !originRes.groupCodes ||
      lineRes.groupCodes.length !== originRes.groupCodes.length ||
      lineRes.groupCodes.some((c, idx) => c !== originRes.groupCodes![idx])
    ) {
      return { ok: false, error: `${params.label}报价行 groupCodes 必须与原行合报编号严格一致` };
    }
  }
  if (lineRes.groupItemIds) {
    if (
      !originRes.groupCodes ||
      lineRes.groupItemIds.length !== originRes.groupCodes.length ||
      (originRes.groupItemIds &&
        lineRes.groupItemIds.some((id, idx) => id !== originRes.groupItemIds![idx]))
    ) {
      return {
        ok: false,
        error: `${params.label}报价行 groupItemIds 必须与原行合报设备标识顺序及内容完全一致`,
      };
    }
  }

  return { ok: true };
}
