import type { QuoteLineDto } from './contracts/responses';
import { productMinor, remaining } from './award-math';

export type QuoteLinePartKind = 'split' | 'accessory';
export type QuoteLineCostMode = 'included' | 'additional' | 'optional' | 'unknown';

export interface QuoteLineWithContract extends QuoteLineDto {
  groupCodes?: string[];
  groupItemIds?: string[];
  parentLineNo?: number;
  partKind?: QuoteLinePartKind;
  costMode?: QuoteLineCostMode;
}

export const getLineGroupCodes = (line: QuoteLineDto | undefined): string[] => {
  if (!line) return [];
  const raw = (line as QuoteLineWithContract).groupCodes;
  if (!Array.isArray(raw) || raw.length === 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const code of raw) {
    const trimmed: string = String(code ?? '').trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
};

export const getLineGroupItemIds = (line: QuoteLineDto | undefined): string[] => {
  if (!line) return [];
  const raw = (line as QuoteLineWithContract).groupItemIds;
  if (!Array.isArray(raw) || raw.length === 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const id of raw) {
    const trimmed: string = String(id ?? '').trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
};

export const getLineContractMeta = (
  line: QuoteLineDto | undefined,
): {
  groupCodes: string[];
  parentLineNo?: number;
  partKind?: QuoteLinePartKind;
  costMode?: QuoteLineCostMode;
} => {
  if (!line) return { groupCodes: [] };
  const ext = line as QuoteLineWithContract;
  return {
    groupCodes: getLineGroupCodes(line),
    parentLineNo:
      typeof ext.parentLineNo === 'number' && Number.isInteger(ext.parentLineNo) && ext.parentLineNo > 0
        ? ext.parentLineNo
        : undefined,
    partKind: ext.partKind === 'split' || ext.partKind === 'accessory' ? ext.partKind : undefined,
    costMode:
      ext.costMode === 'included' ||
      ext.costMode === 'additional' ||
      ext.costMode === 'optional' ||
      ext.costMode === 'unknown'
        ? ext.costMode
        : undefined,
  };
};

export const isSupplyCoverageRole = (role: QuoteLineDto['pricingRole']): boolean =>
  role === 'single_item' ||
  role === 'bundle_total' ||
  role === 'free_of_charge' ||
  role === 'included_in_line';

export const isMandatoryFeeHostRole = (role: QuoteLineDto['pricingRole']): boolean =>
  role === 'single_item' || role === 'bundle_total' || role === 'free_of_charge';

const hasDirectAnchor = (ln: QuoteLineDto): boolean =>
  ln.itemLinks.length > 0 || getLineGroupCodes(ln).length > 0 || getLineGroupItemIds(ln).length > 0;

export interface SubtreeSupplySummary {
  itemIds: readonly string[];
  directItemCodes: readonly string[];
  itemIdsMissingDirectCode: readonly string[];
  groupCodes: readonly string[];
  groupItemIds: readonly string[];
}

const EMPTY_SUBTREE_SUPPLY: SubtreeSupplySummary = {
  itemIds: [],
  directItemCodes: [],
  itemIdsMissingDirectCode: [],
  groupCodes: [],
  groupItemIds: [],
};

const isSummaryEmpty = (s: SubtreeSupplySummary): boolean =>
  s.itemIds.length === 0 &&
  s.directItemCodes.length === 0 &&
  s.itemIdsMissingDirectCode.length === 0 &&
  s.groupCodes.length === 0 &&
  s.groupItemIds.length === 0;

const extractOwnSupplySummary = (ln: QuoteLineDto): SubtreeSupplySummary => {
  const itemIds: string[] = [];
  const directItemCodes: string[] = [];
  const itemIdsMissingDirectCode: string[] = [];
  const seenIds = new Set<string>();
  const seenCodes = new Set<string>();
  const seenMissing = new Set<string>();
  for (const lk of ln.itemLinks) {
    if (lk.coverageRole !== 'supply_primary' && lk.coverageRole !== 'supply_included') {
      continue;
    }
    if (!seenIds.has(lk.projectItemId)) {
      seenIds.add(lk.projectItemId);
      itemIds.push(lk.projectItemId);
    }
    const directCode = lk.itemCode?.trim() ?? '';
    if (directCode) {
      if (!seenCodes.has(directCode)) {
        seenCodes.add(directCode);
        directItemCodes.push(directCode);
      }
    } else if (!seenMissing.has(lk.projectItemId)) {
      seenMissing.add(lk.projectItemId);
      itemIdsMissingDirectCode.push(lk.projectItemId);
    }
  }
  const groupCodes = getLineGroupCodes(ln);
  const groupItemIds = getLineGroupItemIds(ln);
  if (
    itemIds.length === 0 &&
    directItemCodes.length === 0 &&
    itemIdsMissingDirectCode.length === 0 &&
    groupCodes.length === 0 &&
    groupItemIds.length === 0
  ) {
    return EMPTY_SUBTREE_SUPPLY;
  }
  return { itemIds, directItemCodes, itemIdsMissingDirectCode, groupCodes, groupItemIds };
};

const mergeSupplySummaries = (parts: readonly SubtreeSupplySummary[]): SubtreeSupplySummary => {
  let singleNonEmpty: SubtreeSupplySummary | null = null;
  let nonEmptyCount = 0;
  for (const p of parts) {
    if (isSummaryEmpty(p)) continue;
    nonEmptyCount += 1;
    singleNonEmpty = p;
  }
  if (nonEmptyCount === 0) return EMPTY_SUBTREE_SUPPLY;
  if (nonEmptyCount === 1) return singleNonEmpty!;

  const idSet = new Set<string>();
  const codeSet = new Set<string>();
  const missingSet = new Set<string>();
  const groupSet = new Set<string>();
  const groupIdSet = new Set<string>();
  for (const p of parts) {
    if (isSummaryEmpty(p)) continue;
    for (const id of p.itemIds) idSet.add(id);
    for (const code of p.directItemCodes) codeSet.add(code);
    for (const id of p.itemIdsMissingDirectCode) missingSet.add(id);
    for (const code of p.groupCodes) groupSet.add(code);
    for (const gid of p.groupItemIds) groupIdSet.add(gid);
  }
  return {
    itemIds: Array.from(idSet),
    directItemCodes: Array.from(codeSet),
    itemIdsMissingDirectCode: Array.from(missingSet),
    groupCodes: Array.from(groupSet),
    groupItemIds: Array.from(groupIdSet),
  };
};

/** 单个报价版本的 O(N) 预计算关系图：供比价引擎、Excel 导出与 Awards 锁定守卫三处共用 */
export interface VersionLineGraph {
  byId: Map<string, QuoteLineDto>;
  byLineNo: Map<number, QuoteLineDto>;
  includedChildrenByParentId: Map<string, QuoteLineDto[]>;
  descendantsByHostId: Map<string, QuoteLineDto[]>;
  carrierRootByLineId: Map<string, QuoteLineDto | undefined>;
  anchorRootByLineId: Map<string, QuoteLineDto | undefined>;
  resolveAnchorRoot: (line: QuoteLineDto) => QuoteLineDto | undefined;
  /** 统一解析独立费用（separate_fee）的显式绑定承价主机（requiredWithQuoteLineId > parentLineNo，不被参考 itemLinks 截断） */
  resolveExplicitFeeHost: (line: QuoteLineDto) => QuoteLineDto | undefined;
  getSubtreeSupplySummary: (lineId: string) => SubtreeSupplySummary;
  mandatoryFeeLines: QuoteLineDto[];
  mandatoryFeesByHostId: Map<string, QuoteLineDto[]>;
  hostsByMandatoryFeeId: Map<string, QuoteLineDto[]>;
  linesByItemId: Map<string, QuoteLineDto[]>;
  linesByGroupItemId: Map<string, QuoteLineDto[]>;
  linesByGroupCode: Map<string, QuoteLineDto[]>;
}

export const buildVersionLineGraph = (lines: readonly QuoteLineDto[]): VersionLineGraph => {
  const byId = new Map<string, QuoteLineDto>();
  const byLineNo = new Map<number, QuoteLineDto>();
  const includedChildrenByParentId = new Map<string, QuoteLineDto[]>();
  const mandatoryFeeLines: QuoteLineDto[] = [];
  const linesByItemId = new Map<string, QuoteLineDto[]>();
  const linesByGroupItemId = new Map<string, QuoteLineDto[]>();
  const linesByGroupCode = new Map<string, QuoteLineDto[]>();

  for (const ln of lines) {
    byId.set(ln.id, ln);
    byLineNo.set(ln.lineNo, ln);
    if (
      ln.responseType === 'offered' &&
      ln.pricingRole === 'included_in_line' &&
      ln.includedInQuoteLineId
    ) {
      const children = includedChildrenByParentId.get(ln.includedInQuoteLineId) ?? [];
      children.push(ln);
      includedChildrenByParentId.set(ln.includedInQuoteLineId, children);
    }
    if (ln.pricingRole === 'separate_fee' && ln.feeBindingMode === 'mandatory') {
      mandatoryFeeLines.push(ln);
    }
    const isSupplyOfferLine = ln.responseType === 'offered' && isSupplyCoverageRole(ln.pricingRole);
    const seenItemIds = new Set<string>();
    for (const lk of ln.itemLinks) {
      // 供货承价行上仅作参考说明（info_reference）的关联绝不能把该主机匹配到参考设备的单元格或范围小计中
      if (isSupplyOfferLine && lk.coverageRole === 'info_reference') continue;
      if (!seenItemIds.has(lk.projectItemId)) {
        seenItemIds.add(lk.projectItemId);
        const list = linesByItemId.get(lk.projectItemId) ?? [];
        list.push(ln);
        linesByItemId.set(lk.projectItemId, list);
      }
    }
    const groupIds = getLineGroupItemIds(ln);
    if (groupIds.length > 0) {
      // P0-D: 已有稳定发函设备 UUID 绑定的合报行严格按 UUID 建索引，绝不按字符串编号索引，杜绝改号后失踪或旧号复用串设备
      for (const gid of groupIds) {
        const list = linesByGroupItemId.get(gid) ?? [];
        list.push(ln);
        linesByGroupItemId.set(gid, list);
      }
    } else {
      for (const code of getLineGroupCodes(ln)) {
        const clean = code.trim();
        if (!clean) continue;
        const list = linesByGroupCode.get(clean) ?? [];
        list.push(ln);
        linesByGroupCode.set(clean, list);
      }
    }
  }

  // 路径压缩缓存承价主机根：即使 2,000 层深链也严格保持 O(N) 时间与空间
  const carrierRootByLineId = new Map<string, QuoteLineDto | undefined>();
  const resolveCarrierRootLinear = (start: QuoteLineDto): QuoteLineDto | undefined => {
    if (carrierRootByLineId.has(start.id)) return carrierRootByLineId.get(start.id);
    if (start.pricingRole !== 'included_in_line') {
      carrierRootByLineId.set(start.id, start);
      return start;
    }
    const path: QuoteLineDto[] = [];
    const visiting = new Set<string>();
    let cur: QuoteLineDto | undefined = start;
    let resolved: QuoteLineDto | undefined;
    while (cur) {
      if (carrierRootByLineId.has(cur.id)) {
        resolved = carrierRootByLineId.get(cur.id);
        break;
      }
      if (cur.pricingRole !== 'included_in_line') {
        resolved = cur;
        carrierRootByLineId.set(cur.id, cur);
        break;
      }
      if (cur.responseType !== 'offered' || visiting.has(cur.id)) {
        resolved = undefined;
        break;
      }
      visiting.add(cur.id);
      path.push(cur);
      cur = cur.includedInQuoteLineId ? byId.get(cur.includedInQuoteLineId) : undefined;
    }
    for (const node of path) {
      carrierRootByLineId.set(node.id, resolved);
    }
    return resolved;
  };
  for (const ln of lines) {
    resolveCarrierRootLinear(ln);
  }

  // 每个 included_in_line 节点最多归属 1 个承价主机，全表总元素数 ≤ N
  const descendantsByHostId = new Map<string, QuoteLineDto[]>();
  for (const ln of lines) {
    if (ln.pricingRole !== 'included_in_line' || ln.responseType !== 'offered') continue;
    const root = carrierRootByLineId.get(ln.id);
    if (!root || root.id === ln.id) continue;
    const list = descendantsByHostId.get(root.id) ?? [];
    list.push(ln);
    descendantsByHostId.set(root.id, list);
  }

  // 路径压缩锚点主机解析：与 resolveLineAnchorRoot 完全同构且严格 O(N)
  const anchorRootByLineId = new Map<string, QuoteLineDto | undefined>();
  const resolveAnchorRoot = (start: QuoteLineDto): QuoteLineDto | undefined => {
    if (hasDirectAnchor(start)) return undefined;
    if (anchorRootByLineId.has(start.id)) return anchorRootByLineId.get(start.id);
    const path: QuoteLineDto[] = [start];
    const visiting = new Set<string>([start.id]);
    let cur: QuoteLineDto = start;
    while (true) {
      const parentNo = getLineContractMeta(cur).parentLineNo;
      const parent: QuoteLineDto | undefined =
        (cur.requiredWithQuoteLineId ? byId.get(cur.requiredWithQuoteLineId) : undefined) ??
        (cur.includedInQuoteLineId ? byId.get(cur.includedInQuoteLineId) : undefined) ??
        (parentNo !== undefined ? byLineNo.get(parentNo) : undefined);
      if (!parent) {
        for (const node of path) {
          anchorRootByLineId.set(node.id, cur.id !== node.id ? cur : undefined);
        }
        return anchorRootByLineId.get(start.id);
      }
      if (visiting.has(parent.id)) {
        return cur.id !== start.id ? cur : undefined;
      }
      if (hasDirectAnchor(parent)) {
        for (const node of path) {
          anchorRootByLineId.set(node.id, parent);
        }
        return parent;
      }
      if (anchorRootByLineId.has(parent.id)) {
        const resolved = anchorRootByLineId.get(parent.id) ?? parent;
        for (const node of path) {
          anchorRootByLineId.set(node.id, resolved);
        }
        return resolved;
      }
      visiting.add(parent.id);
      path.push(parent);
      cur = parent;
    }
  };

  // 统一显式费用主机解析（唯一真源）：requiredWithQuoteLineId > parentLineNo 沿父行链防环溯源，绝不被自身 info_reference itemLinks 截断
  const explicitFeeHostByLineId = new Map<string, QuoteLineDto | undefined>();
  const resolveExplicitFeeHost = (start: QuoteLineDto): QuoteLineDto | undefined => {
    if (explicitFeeHostByLineId.has(start.id)) return explicitFeeHostByLineId.get(start.id);
    let resolved: QuoteLineDto | undefined;
    if (start.requiredWithQuoteLineId) {
      const direct = byId.get(start.requiredWithQuoteLineId);
      resolved = direct ? (carrierRootByLineId.get(direct.id) ?? direct) : undefined;
    } else if (getLineContractMeta(start).parentLineNo !== undefined) {
      const seenNos = new Set<number>([start.lineNo]);
      let cur: QuoteLineDto | undefined = start;
      let lastParent: QuoteLineDto | undefined;
      while (cur) {
        const pNo = getLineContractMeta(cur).parentLineNo;
        if (pNo === undefined || seenNos.has(pNo)) break;
        seenNos.add(pNo);
        const next = byLineNo.get(pNo);
        if (!next) break;
        lastParent = next;
        cur = next;
      }
      resolved = lastParent ? (carrierRootByLineId.get(lastParent.id) ?? lastParent) : undefined;
    }
    explicitFeeHostByLineId.set(start.id, resolved);
    return resolved;
  };

  // 迭代后序 DP + 单子链引用复用：计算任意报价行（含中间 included_in_line 节点）及其全部已含后代的供货范围摘要，严格 O(N) 且零栈溢出
  const subtreeSupplyCache = new Map<string, SubtreeSupplySummary>();
  const getSubtreeSupplySummary = (startId: string): SubtreeSupplySummary => {
    const cached = subtreeSupplyCache.get(startId);
    if (cached) return cached;

    const stack: Array<{ id: string; expanded: boolean }> = [{ id: startId, expanded: false }];
    const onStack = new Set<string>();
    let cycleHit = false;

    while (stack.length > 0) {
      const frame = stack.pop()!;
      if (!frame.expanded) {
        if (subtreeSupplyCache.has(frame.id)) continue;
        onStack.add(frame.id);
        stack.push({ id: frame.id, expanded: true });
        const kids = includedChildrenByParentId.get(frame.id);
        if (kids) {
          for (let i = kids.length - 1; i >= 0; i -= 1) {
            const child = kids[i];
            if (onStack.has(child.id)) {
              cycleHit = true;
              continue;
            }
            if (!subtreeSupplyCache.has(child.id)) {
              stack.push({ id: child.id, expanded: false });
            }
          }
        }
      } else {
        onStack.delete(frame.id);
        if (subtreeSupplyCache.has(frame.id) || cycleHit) continue;
        const ln = byId.get(frame.id);
        const own = ln ? extractOwnSupplySummary(ln) : EMPTY_SUBTREE_SUPPLY;
        const kids = includedChildrenByParentId.get(frame.id);
        if (!kids || kids.length === 0) {
          subtreeSupplyCache.set(frame.id, own);
        } else if (own === EMPTY_SUBTREE_SUPPLY && kids.length === 1) {
          subtreeSupplyCache.set(frame.id, subtreeSupplyCache.get(kids[0].id) ?? EMPTY_SUBTREE_SUPPLY);
        } else {
          const parts: SubtreeSupplySummary[] = [own];
          for (const child of kids) {
            parts.push(subtreeSupplyCache.get(child.id) ?? EMPTY_SUBTREE_SUPPLY);
          }
          subtreeSupplyCache.set(frame.id, mergeSupplySummaries(parts));
        }
      }
    }

    if (!cycleHit) {
      return subtreeSupplyCache.get(startId) ?? EMPTY_SUBTREE_SUPPLY;
    }

    // 存在异常闭环时退化为仅沿 includedChildrenByParentId 的防环 BFS（不扫全表，不污染缓存）
    const seen = new Set<string>([startId]);
    const queue: string[] = [startId];
    const parts: SubtreeSupplySummary[] = [];
    while (queue.length > 0) {
      const curId = queue.shift()!;
      const ln = byId.get(curId);
      if (ln) parts.push(extractOwnSupplySummary(ln));
      for (const child of includedChildrenByParentId.get(curId) ?? []) {
        if (!seen.has(child.id)) {
          seen.add(child.id);
          queue.push(child.id);
        }
      }
    }
    return mergeSupplySummaries(parts);
  };

  // 预建全部必配费 <-> 承价主机双向索引（仅匹配主机及已含后代的真实供货关联，绝不让 info_reference 劫持必配费）
  const mandatoryFeesByHostId = new Map<string, QuoteLineDto[]>();
  const hostsByMandatoryFeeId = new Map<string, QuoteLineDto[]>();
  if (mandatoryFeeLines.length > 0) {
    const carrierHostsByItemId = new Map<string, QuoteLineDto[]>();
    const carrierHostByMemberId = new Map<string, QuoteLineDto[]>();
    for (const host of lines) {
      if (host.responseType !== 'offered' || !isMandatoryFeeHostRole(host.pricingRole)) continue;
      const members = [host, ...(descendantsByHostId.get(host.id) ?? [])];
      const addedItems = new Set<string>();
      for (const m of members) {
        const mHosts = carrierHostByMemberId.get(m.id) ?? [];
        if (!mHosts.includes(host)) {
          mHosts.push(host);
          carrierHostByMemberId.set(m.id, mHosts);
        }
        for (const lk of m.itemLinks) {
          if (lk.coverageRole !== 'supply_primary' && lk.coverageRole !== 'supply_included') {
            continue;
          }
          if (!addedItems.has(lk.projectItemId)) {
            addedItems.add(lk.projectItemId);
            const hList = carrierHostsByItemId.get(lk.projectItemId) ?? [];
            hList.push(host);
            carrierHostsByItemId.set(lk.projectItemId, hList);
          }
        }
      }
    }

    const linkFeeToHost = (host: QuoteLineDto, fee: QuoteLineDto) => {
      if (host.id === fee.id) return;
      const feeList = mandatoryFeesByHostId.get(host.id) ?? [];
      if (!feeList.some((f) => f.id === fee.id)) {
        feeList.push(fee);
        mandatoryFeesByHostId.set(host.id, feeList);
      }
      const hostList = hostsByMandatoryFeeId.get(fee.id) ?? [];
      if (!hostList.some((h) => h.id === host.id)) {
        hostList.push(host);
        hostsByMandatoryFeeId.set(fee.id, hostList);
      }
    };

    for (const fee of mandatoryFeeLines) {
      if (fee.requiredWithQuoteLineId) {
        for (const host of carrierHostByMemberId.get(fee.requiredWithQuoteLineId) ?? []) {
          linkFeeToHost(host, fee);
        }
      } else if (getLineContractMeta(fee).parentLineNo !== undefined) {
        const explicitHost = resolveExplicitFeeHost(fee);
        if (explicitHost) {
          for (const host of carrierHostByMemberId.get(explicitHost.id) ?? []) {
            linkFeeToHost(host, fee);
          }
        }
      } else {
        for (const lk of fee.itemLinks) {
          for (const host of carrierHostsByItemId.get(lk.projectItemId) ?? []) {
            linkFeeToHost(host, fee);
          }
        }
      }
    }
  }

  return {
    byId,
    byLineNo,
    includedChildrenByParentId,
    descendantsByHostId,
    carrierRootByLineId,
    anchorRootByLineId,
    resolveAnchorRoot,
    resolveExplicitFeeHost,
    getSubtreeSupplySummary,
    mandatoryFeeLines,
    mandatoryFeesByHostId,
    hostsByMandatoryFeeId,
    linesByItemId,
    linesByGroupItemId,
    linesByGroupCode,
  };
};

/** 独立费用显式绑定承价主机解析（requiredWithQuoteLineId > parentLineNo，无视参考 itemLinks） */
export const resolveExplicitFeeHost = (
  line: QuoteLineDto,
  colLines: readonly QuoteLineDto[],
  graph?: VersionLineGraph,
): QuoteLineDto | undefined => {
  if (graph) return graph.resolveExplicitFeeHost(line);
  return buildVersionLineGraph(colLines).resolveExplicitFeeHost(line);
};

export const resolveLineAnchorRoot = (
  line: QuoteLineDto,
  allLines: readonly QuoteLineDto[],
  graph?: VersionLineGraph,
): QuoteLineDto | undefined => {
  if (graph) return graph.resolveAnchorRoot(line);
  if (hasDirectAnchor(line)) return undefined;
  const byId = new Map<string, QuoteLineDto>();
  const byLineNo = new Map<number, QuoteLineDto>();
  for (const ln of allLines) {
    byId.set(ln.id, ln);
    byLineNo.set(ln.lineNo, ln);
  }
  const visited = new Set<string>([line.id]);
  let cur: QuoteLineDto = line;
  while (true) {
    const ext = getLineContractMeta(cur);
    const parent: QuoteLineDto | undefined =
      (cur.requiredWithQuoteLineId ? byId.get(cur.requiredWithQuoteLineId) : undefined) ??
      (cur.includedInQuoteLineId ? byId.get(cur.includedInQuoteLineId) : undefined) ??
      (ext.parentLineNo !== undefined ? byLineNo.get(ext.parentLineNo) : undefined);
    if (!parent || visited.has(parent.id)) break;
    visited.add(parent.id);
    cur = parent;
    if (hasDirectAnchor(cur)) {
      return cur;
    }
  }
  return cur.id !== line.id ? cur : undefined;
};

/** 沿 includedInQuoteLineId 防环回溯最终承价主机行，供多层已含链统一核验承价状态 */
export const resolveIncludedCarrierRoot = (
  line: QuoteLineDto,
  colLines: readonly QuoteLineDto[],
  byIdOverride?: ReadonlyMap<string, QuoteLineDto>,
): QuoteLineDto | undefined => {
  const byId = byIdOverride ?? new Map<string, QuoteLineDto>(colLines.map((l) => [l.id, l]));
  const visited = new Set<string>([line.id]);
  let cur: QuoteLineDto | undefined = line;
  while (cur && cur.pricingRole === 'included_in_line') {
    const parentId = cur.includedInQuoteLineId;
    if (!parentId || visited.has(parentId)) return undefined;
    visited.add(parentId);
    cur = byId.get(parentId);
  }
  return cur;
};

/** 递归收集某个承价行/中间已含行的全部 included_in_line 后代（优先走 O(1)/O(subtree) 关系图） */
export const collectIncludedDescendantLines = (
  host: QuoteLineDto,
  colLines: readonly QuoteLineDto[],
  graph?: VersionLineGraph,
): QuoteLineDto[] => {
  if (graph && host.pricingRole !== 'included_in_line') {
    return graph.descendantsByHostId.get(host.id) ?? [];
  }
  const visited = new Set<string>([host.id]);
  const queue: QuoteLineDto[] = [host];
  const descendants: QuoteLineDto[] = [];
  while (queue.length > 0) {
    const current = queue.shift()!;
    const candidates = graph
      ? (graph.includedChildrenByParentId.get(current.id) ?? [])
      : colLines;
    for (const child of candidates) {
      if (
        !visited.has(child.id) &&
        child.pricingRole === 'included_in_line' &&
        child.includedInQuoteLineId === current.id &&
        child.responseType === 'offered'
      ) {
        visited.add(child.id);
        descendants.push(child);
        queue.push(child);
      }
    }
  }
  return descendants;
};

export interface CommercialConditionColumnContext {
  supplierName: string;
  lines: readonly QuoteLineDto[];
  commercialConditions?: unknown;
}

export interface CommercialConditionIssue {
  code: 'UNCLEAR_COMMERCIAL_CONDITION' | 'COMMERCIAL_CONDITION_UNMET';
  severity: 'error' | 'warning';
  blocksCombination: boolean;
  skipsDiscountLineId?: string;
  quoteLineIds?: string[];
  message: string;
}

/**
 * 展开所选承价行自带的全部必配费行 ID（覆盖 requiredWithQuoteLineId / parentLineNo / 同设备供货 itemLinks 三种绑定模式，含已含后代上的必配费）。
 * 不把 included_in_line 后代塞进 chosenLineIds，确保 targetLineId 通过承价主机回溯生效，而 requires_lines 与比价引擎/正式锁定 SQL 口径 100% 严格一致。
 */
export const expandPickedWithMandatoryFees = (
  basePickedIds: ReadonlySet<string>,
  lines: readonly QuoteLineDto[],
  graph?: VersionLineGraph,
): Set<string> => {
  const g = graph ?? buildVersionLineGraph(lines);
  const expanded = new Set<string>(basePickedIds);
  for (const id of basePickedIds) {
    const ln = g.byId.get(id);
    if (!ln) continue;
    for (const fee of g.mandatoryFeesByHostId.get(id) ?? []) {
      expanded.add(fee.id);
    }
    // 兼容 Awards 直接勾选 included_in_line 行的场景：一并展开直接挂在该已含行上的必配费
    if (ln.pricingRole === 'included_in_line') {
      for (const fee of g.mandatoryFeeLines) {
        if (expanded.has(fee.id)) continue;
        if (fee.requiredWithQuoteLineId === ln.id) {
          expanded.add(fee.id);
          continue;
        }
        const parentNo = getLineContractMeta(fee).parentLineNo;
        if (parentNo !== undefined) {
          if (g.resolveExplicitFeeHost(fee)?.id === ln.id) {
            expanded.add(fee.id);
          }
          continue;
        }
        if (
          !fee.requiredWithQuoteLineId &&
          fee.itemLinks.some((flk) =>
            ln.itemLinks.some(
              (llk) =>
                llk.projectItemId === flk.projectItemId &&
                (llk.coverageRole === 'supply_primary' || llk.coverageRole === 'supply_included'),
            ),
          )
        ) {
          expanded.add(fee.id);
        }
      }
    }
  }
  return expanded;
};

/**
 * 全仓唯一商务条件评估器：供比价引擎（assessCell / 组合试算）与正式锁定守卫（Awards.tsx）共用同一套代码，彻底消除两处口径漂移。
 */
export const evaluateCommercialConditionRules = (
  rules: unknown,
  chosenLineIds: ReadonlySet<string>,
  column: CommercialConditionColumnContext,
  graph?: VersionLineGraph,
): CommercialConditionIssue[] => {
  const issues: CommercialConditionIssue[] = [];
  if (rules === undefined || rules === null) return issues;
  if (!Array.isArray(rules)) {
    issues.push({
      code: 'UNCLEAR_COMMERCIAL_CONDITION',
      severity: 'error',
      blocksCombination: true,
      message: `${column.supplierName} 存在格式异常的商务条件结构，请核实后再采用`,
    });
    return issues;
  }
  const lineById = graph
    ? graph.byId
    : new Map<string, QuoteLineDto>(column.lines.map((l) => [l.id, l]));
  const allOfferedCarrierIds: string[] = column.lines
    .filter(
      (ln: QuoteLineDto) =>
        ln.responseType === 'offered' &&
        (ln.pricingRole === 'single_item' || ln.pricingRole === 'bundle_total'),
    )
    .map((ln: QuoteLineDto) => ln.id);

  for (const rawRule of rules) {
    if (!rawRule || typeof rawRule !== 'object' || Array.isArray(rawRule)) {
      issues.push({
        code: 'UNCLEAR_COMMERCIAL_CONDITION',
        severity: 'error',
        blocksCombination: true,
        message: `${column.supplierName} 存在格式异常的商务条件记录，请核实后再采用`,
      });
      continue;
    }
    const rule = rawRule as Record<string, unknown>;
    const rawTargetId = rule.targetLineId;
    if (rawTargetId !== undefined && rawTargetId !== null && typeof rawTargetId !== 'string') {
      issues.push({
        code: 'UNCLEAR_COMMERCIAL_CONDITION',
        severity: 'error',
        blocksCombination: true,
        message: `${column.supplierName} 存在异常目标行商务条件，请核实后再采用`,
      });
      continue;
    }
    const targetId = typeof rawTargetId === 'string' ? rawTargetId.trim() : '';
    const targetLine = targetId ? lineById.get(targetId) : undefined;
    // 指向已不存在报价行的失效 targetLineId 绝不可静默跳过，必须保留为待核阻断项
    if (targetId && !targetLine) {
      issues.push({
        code: 'UNCLEAR_COMMERCIAL_CONDITION',
        severity: 'error',
        blocksCombination: true,
        message: `${column.supplierName} 存在指向失效报价行的历史商务条件，请核实后再采用`,
      });
      continue;
    }
    const targetCarrierId = targetLine
      ? ((graph
          ? graph.carrierRootByLineId.get(targetLine.id)
          : resolveIncludedCarrierRoot(targetLine, column.lines, lineById))?.id ?? targetLine.id)
      : '';
    if (
      targetId &&
      !chosenLineIds.has(targetId) &&
      !(targetCarrierId && chosenLineIds.has(targetCarrierId))
    ) {
      continue;
    }
    const isDiscountLine = targetLine?.pricingRole === 'discount';
    const subjectLabel = targetLine
      ? `「${targetLine.supplierItemName}」`
      : `${column.supplierName} 的整单`;
    const noteText =
      typeof rule.note === 'string' && rule.note.trim() ? `（${rule.note.trim()}）` : '';

    if (rule.ruleType === 'standalone') {
      continue;
    } else if (rule.ruleType === 'unclear') {
      issues.push({
        code: 'UNCLEAR_COMMERCIAL_CONDITION',
        severity: isDiscountLine ? 'warning' : 'error',
        blocksCombination: !isDiscountLine,
        skipsDiscountLineId: isDiscountLine ? targetLine!.id : undefined,
        quoteLineIds: targetLine ? [targetLine.id] : undefined,
        message: isDiscountLine
          ? `${subjectLabel}适用条件不明确${noteText}，不计入确定优惠`
          : `${subjectLabel}采购条件不明确${noteText}，组合不成立`,
      });
    } else if (rule.ruleType === 'requires_lines') {
      const hasMalformedRequiredList =
        !Array.isArray(rule.requiredLineIds) ||
        rule.requiredLineIds.length === 0 ||
        rule.requiredLineIds.some((rid) => typeof rid !== 'string' || !rid.trim());
      const reqs: string[] = Array.isArray(rule.requiredLineIds)
        ? rule.requiredLineIds
            .filter((rid): rid is string => typeof rid === 'string' && Boolean(rid.trim()))
            .map((rid) => rid.trim())
        : [];
      if (hasMalformedRequiredList || reqs.some((rid: string) => !chosenLineIds.has(rid))) {
        issues.push({
          code: 'COMMERCIAL_CONDITION_UNMET',
          severity: 'error',
          blocksCombination: true,
          skipsDiscountLineId: isDiscountLine ? targetLine!.id : undefined,
          quoteLineIds: targetLine ? [targetLine.id, ...reqs] : reqs,
          message: hasMalformedRequiredList
            ? `${subjectLabel}附带关联行采购条件但关联报价行记录异常，组合不成立`
            : `${subjectLabel}须同时选用指定关联报价行，否则组合不成立`,
        });
      }
    } else if (rule.ruleType === 'requires_full_proposal') {
      if (allOfferedCarrierIds.some((cid: string) => !chosenLineIds.has(cid))) {
        issues.push({
          code: 'COMMERCIAL_CONDITION_UNMET',
          severity: 'error',
          blocksCombination: true,
          skipsDiscountLineId: isDiscountLine ? targetLine!.id : undefined,
          quoteLineIds: targetLine ? [targetLine.id] : undefined,
          message: targetLine
            ? `${subjectLabel}仅在本方案全部供货内容均采购时生效，局部采购不可套用`
            : `${column.supplierName} 要求整单采购，局部采购组合不成立`,
        });
      }
    } else {
      issues.push({
        code: 'UNCLEAR_COMMERCIAL_CONDITION',
        severity: 'error',
        blocksCombination: true,
        quoteLineIds: targetLine ? [targetLine.id] : undefined,
        message: `${subjectLabel}存在无法识别的商务条件类型${noteText}，组合不成立`,
      });
    }
  }
  return issues;
};

/** 校验所选集合是否完整包含所有同原报行（sourceRowOrder）的我方拆分行（O(N)） */
export const findPartialBuyerSplitLineIds = (
  chosenLineIds: ReadonlySet<string>,
  column: CommercialConditionColumnContext,
): string[] => {
  const chosenSplitLines = column.lines.filter(
    (l: QuoteLineDto) =>
      l.allocatedByBuyer && l.sourceRowOrder !== undefined && chosenLineIds.has(l.id),
  );
  if (chosenSplitLines.length === 0) return [];
  const hasUnchosenByOrder = new Map<number, boolean>();
  for (const other of column.lines) {
    if (other.sourceRowOrder !== undefined && !chosenLineIds.has(other.id)) {
      hasUnchosenByOrder.set(other.sourceRowOrder, true);
    }
  }
  return chosenSplitLines
    .filter((l: QuoteLineDto) => hasUnchosenByOrder.get(l.sourceRowOrder!) === true)
    .map((l: QuoteLineDto) => l.id);
};

/**
 * 计算 Awards 正式锁定单条候选报价的试算金额（严格对齐 0026_review_unit.sql:291-305）：
 * - 拆量（qty !== offered）严格对齐 0026:291-294 全部 6 条禁拆条件：
 *   有显式必配费、无单价、非 single_item（如 free_of_charge/included_in_line/bundle_total）、
 *   存在行级 conditionNote、存在整单 commercialConditions、或本版含 discount 行，一律返回 null
 * - free_of_charge / included_in_line 基数为 0，但仍须累加显式绑定在该行上的必配费用
 */
export const computeAwardChoiceTotalMinor = (
  line: QuoteLineDto,
  allLines: readonly QuoteLineDto[],
  minorUnit: number,
  offeredQty: string,
  selectedQty: string,
  commercialConditions?: unknown,
): string | null => {
  try {
    const isFullQty =
      remaining(offeredQty, [selectedQty]) === '0' &&
      remaining(selectedQty, [offeredQty]) === '0';
    const explicitMandatoryFees = allLines.filter(
      (f) =>
        f.requiredWithQuoteLineId === line.id &&
        f.pricingRole === 'separate_fee' &&
        f.feeBindingMode === 'mandatory',
    );
    if (!isFullQty) {
      const hasCommercialConditions =
        commercialConditions !== undefined &&
        commercialConditions !== null &&
        (!Array.isArray(commercialConditions) || commercialConditions.length > 0);
      const hasDiscountLine = allLines.some((l) => l.pricingRole === 'discount');
      if (
        explicitMandatoryFees.length > 0 ||
        !line.unitPriceDecimal ||
        line.pricingRole !== 'single_item' ||
        (typeof line.conditionNote === 'string' && line.conditionNote.length > 0) ||
        hasCommercialConditions ||
        hasDiscountLine
      ) {
        return null;
      }
    }

    let baseMinor: bigint;
    if (line.pricingRole === 'free_of_charge' || line.pricingRole === 'included_in_line') {
      baseMinor = 0n;
    } else if (isFullQty && line.supplierLineTotalMinor != null) {
      baseMinor = BigInt(line.supplierLineTotalMinor);
    } else if (line.unitPriceDecimal && line.pricingRole === 'single_item') {
      baseMinor = BigInt(productMinor(line.unitPriceDecimal, selectedQty, minorUnit));
    } else {
      return null;
    }

    let totalMinor = baseMinor;
    for (const fee of explicitMandatoryFees) {
      if (fee.responseType !== 'offered' || fee.supplierLineTotalMinor == null) {
        return null;
      }
      const feeVal = BigInt(fee.supplierLineTotalMinor);
      if (feeVal < 0n) return null;
      totalMinor += feeVal;
    }
    return totalMinor < 0n ? null : totalMinor.toString();
  } catch {
    return null;
  }
};

const isHealthyMandatoryFeeForAward = (fee: QuoteLineDto): boolean =>
  fee.responseType === 'offered' &&
  fee.supplierLineTotalMinor != null &&
  BigInt(fee.supplierLineTotalMinor) >= 0n &&
  !fee.hasLineCalcDiff &&
  (!fee.deviationLevel || ['normal', 'conforming'].includes(fee.deviationLevel));

/** 校验是否存在角色为 single_item 却同时供货关联多台设备的异常行（0026:298 仅对 bundle_total 重复去重，single_item 多设备直接锁定会导致重复入账） */
export const isMultiSupplySingleItemLine = (line: QuoteLineDto): boolean => {
  if (line.pricingRole !== 'single_item') return false;
  const supplyItemIds = new Set<string>();
  for (const lk of line.itemLinks) {
    if (lk.coverageRole === 'supply_primary' || lk.coverageRole === 'supply_included') {
      supplyItemIds.add(lk.projectItemId);
    }
  }
  return supplyItemIds.size > 1;
};

/**
 * 识别所有未能归属到有效承价主机（single_item / bundle_total / free_of_charge）的必配费用：
 * 统一覆盖完全悬空无归属、必配费链式绑另一笔费用、绑到已失效/不供/说明行、或仅挂接无主机供货设备等全部异常场景。
 */
export const getUnresolvedMandatoryFees = (
  lines: readonly QuoteLineDto[],
  graph?: VersionLineGraph,
): QuoteLineDto[] => {
  const g = graph ?? buildVersionLineGraph(lines);
  const unresolved: QuoteLineDto[] = [];
  for (const fee of g.mandatoryFeeLines) {
    if (fee.responseType !== 'offered') continue;
    if ((g.hostsByMandatoryFeeId.get(fee.id)?.length ?? 0) === 0) {
      unresolved.push(fee);
    }
  }
  return unresolved;
};

/** 识别完全无归属的必配费用（保留向后兼容导出） */
export const isOrphanMandatoryFee = (fee: QuoteLineDto): boolean =>
  fee.responseType === 'offered' &&
  fee.pricingRole === 'separate_fee' &&
  fee.feeBindingMode === 'mandatory' &&
  !fee.requiredWithQuoteLineId?.trim() &&
  getLineContractMeta(fee).parentLineNo === undefined &&
  fee.itemLinks.length === 0 &&
  getLineGroupCodes(fee).length === 0;

/**
 * 判断候选报价行是否存在正式锁定 SQL（0026_review_unit.sql:277-283、295-307）不允许直接锁定的必配费或角色异常问题：
 * - 拦截角色为 single_item 却供货关联多台设备的异常行（防止 0026 按每设备重复计入整行合价导致双倍入账）
 * - 允许显式绑定在本行（requiredWithQuoteLineId === line.id）或其合法 included_in_line 后代上的健康必配费（不误伤主机候选）
 * - 拦截未显式绑定（requiredWithQuoteLineId 为空，仅靠 itemLinks 或 parentLineNo 关联）或状态/金额异常的必配费
 */
export const hasUnlockableMandatoryFeeForAward = (
  line: QuoteLineDto,
  itemId: string,
  allLines: readonly QuoteLineDto[],
  graph?: VersionLineGraph,
): boolean => {
  if (isMultiSupplySingleItemLine(line)) {
    return true;
  }
  const g = graph ?? buildVersionLineGraph(allLines);
  const validExplicitTargetIds = new Set<string>([
    line.id,
    ...(g.descendantsByHostId.get(line.id) ?? []).map((d) => d.id),
  ]);
  const relevantFees =
    line.pricingRole === 'included_in_line'
      ? g.mandatoryFeeLines.filter((fee) => fee.requiredWithQuoteLineId === line.id)
      : (g.mandatoryFeesByHostId.get(line.id) ?? []);
  for (const fee of relevantFees) {
    if (
      !fee.requiredWithQuoteLineId ||
      !validExplicitTargetIds.has(fee.requiredWithQuoteLineId) ||
      !isHealthyMandatoryFeeForAward(fee)
    ) {
      return true;
    }
  }
  return allLines.some(
    (fee) =>
      fee.pricingRole === 'separate_fee' &&
      fee.feeBindingMode === 'mandatory' &&
      !fee.requiredWithQuoteLineId &&
      fee.itemLinks.some((fl) => fl.projectItemId === itemId),
  );
};

export interface AwardPickedEntryRef {
  lineId: string;
  itemId: string;
}

/**
 * Awards 正式锁定守卫入口（严格同时对齐比价引擎与 0026/0031 正式锁定 SQL）：
 * - 对齐 0026:309-316：校验整套行（bundle_total）与主从 included_in_line 已含配套完整性，禁止单独采用主机或单独采用已含子项
 * - 对齐 0031:48-51：sqlPicked 仅展开 0031 SQL 认可的显式绑定必配费（requiredWithQuoteLineId ∈ basePickedIds），避免前端假绿
 * - 对齐 0026:277-283：若所选承价单元附带未显式绑定必配费，明确阻断并一并透出其自身商务条件
 */
export const evaluateAwardColumnConditions = (
  column: CommercialConditionColumnContext,
  basePickedIds: ReadonlySet<string>,
  graph?: VersionLineGraph,
  pickedEntries?: ReadonlyArray<AwardPickedEntryRef>,
): {
  effectivePicked: Set<string>;
  issues: CommercialConditionIssue[];
  blockingMessages: string[];
} => {
  if (basePickedIds.size === 0) {
    return { effectivePicked: new Set(), issues: [], blockingMessages: [] };
  }
  const g = graph ?? buildVersionLineGraph(column.lines);
  const blockingSet = new Set<string>();

  // 0) 对齐 0026_review_unit.sql:309-316：整套或已含配套不可单独采用
  const pickedPairs = pickedEntries
    ? new Set<string>(pickedEntries.map((e) => `${e.lineId}:${e.itemId}`))
    : null;
  let hasBundleOrIncludedSplitViolation = false;
  for (const pickedId of basePickedIds) {
    const ln = g.byId.get(pickedId);
    if (!ln) continue;
    if (isMultiSupplySingleItemLine(ln)) {
      blockingSet.add(
        `「${ln.supplierItemName}」角色为单项报价却关联多台供货设备，直接锁定会导致重复入账，请先修订为整套报价（bundle_total）或拆分明细行`,
      );
    }
    // 子项被选但父行未选（0026:314-315）
    if (ln.includedInQuoteLineId && !basePickedIds.has(ln.includedInQuoteLineId)) {
      hasBundleOrIncludedSplitViolation = true;
      break;
    }
    // 所选行及其所有 included_in_line 后代的全部供货设备关联均须完整纳入本次锁定（0026:309-313）
    const unitMembers = [ln, ...(g.descendantsByHostId.get(ln.id) ?? [])];
    for (const member of unitMembers) {
      for (const lk of member.itemLinks) {
        if (lk.coverageRole !== 'supply_primary' && lk.coverageRole !== 'supply_included') {
          continue;
        }
        const covered = pickedPairs
          ? pickedPairs.has(`${member.id}:${lk.projectItemId}`)
          : basePickedIds.has(member.id);
        if (!covered) {
          hasBundleOrIncludedSplitViolation = true;
          break;
        }
      }
      if (hasBundleOrIncludedSplitViolation) break;
    }
    if (hasBundleOrIncludedSplitViolation) break;
  }
  if (hasBundleOrIncludedSplitViolation) {
    blockingSet.add(`${column.supplierName} 的整套或已含配套须同时选用，不可单独采用`);
  }

  // 1) 与 0031_procurement_integrity.sql:48-51 完全一致：仅显式 requiredWithQuoteLineId 绑定的必配费会被正式锁定自动并入 picked
  const sqlPicked = new Set<string>(basePickedIds);
  for (const fee of g.mandatoryFeeLines) {
    if (fee.requiredWithQuoteLineId && basePickedIds.has(fee.requiredWithQuoteLineId)) {
      sqlPicked.add(fee.id);
    }
  }

  // 2) 检测所选承价单元是否存在未显式绑定（0026_review_unit.sql:281 必拒）或目标子项尚未选中的必配费
  const fullExpanded = expandPickedWithMandatoryFees(basePickedIds, column.lines, g);
  const unboundMandatoryFees: QuoteLineDto[] = [];
  for (const id of fullExpanded) {
    if (!sqlPicked.has(id)) {
      const fee = g.byId.get(id);
      if (fee) unboundMandatoryFees.push(fee);
    }
  }

  const issues = evaluateCommercialConditionRules(
    column.commercialConditions,
    sqlPicked,
    column,
    g,
  );
  for (const fee of unboundMandatoryFees) {
    // 若该费用已显式绑定至本承价单元内的某个已含子项、只是子项尚未勾选，上方整套/已含提示已覆盖，不再误报为「未显式绑定」
    if (!fee.requiredWithQuoteLineId) {
      blockingSet.add(
        `「${fee.supplierItemName}」为必配费用但未显式绑定至所选承价主机，正式锁定前须先补齐绑定关系`,
      );
    } else {
      blockingSet.add(
        `「${fee.supplierItemName}」绑定的关联配套行尚未同时选中，请一并勾选后再锁定`,
      );
    }
  }
  for (const issue of issues) {
    if (issue.blocksCombination) blockingSet.add(issue.message);
  }
  // 同时检查挂在未并入 sqlPicked 的必配费自身上的商务条件，防止其 unclear / 限制被掩盖
  if (unboundMandatoryFees.length > 0) {
    const unboundIds = new Set(unboundMandatoryFees.map((f) => f.id));
    const extraIssues = evaluateCommercialConditionRules(
      column.commercialConditions,
      fullExpanded,
      column,
      g,
    );
    for (const issue of extraIssues) {
      if (
        issue.blocksCombination &&
        issue.quoteLineIds?.some((id) => unboundIds.has(id))
      ) {
        blockingSet.add(issue.message);
      }
    }
  }
  if (findPartialBuyerSplitLineIds(sqlPicked, column).length > 0) {
    blockingSet.add(
      `${column.supplierName} 的我方拆分报价行须按原报整行采用，不可单独采购其中部分设备`,
    );
  }
  for (const fee of getUnresolvedMandatoryFees(column.lines, g)) {
    blockingSet.add(
      `${column.supplierName} 存在未能归属有效供货主机的必配费用「${fee.supplierItemName}」，正式锁定前须先明确其归属主机`,
    );
  }
  return {
    effectivePicked: sqlPicked,
    issues,
    blockingMessages: Array.from(blockingSet),
  };
};
