import type {
  ProjectItemDto,
  QuoteLineDto,
  ScopeItemSnapshotDto,
} from '@shared/api.interface';
import {
  buildParentChildHierarchy,
  type FlattenedTreeNode,
} from '@shared/equipment-tree';
import type { QuoteOrigin, ReviewTask, ReviewSheet } from '@shared/review';
import {
  buildQuoteLineHierarchy,
  originHierarchyMeta,
  readLineGroupCodes,
  type QuoteLineTreeNode,
} from './quote-origin';

export type Branch<T> = FlattenedTreeNode<T>;

// Sort with the project, but always show the exact revision that was sent.
export function sentBranches(
  items: readonly ScopeItemSnapshotDto[],
  project: readonly ProjectItemDto[],
): Branch<ScopeItemSnapshotDto>[] {
  const parents = new Map(project.map((i) => [i.id, i.parentId]));
  return buildParentChildHierarchy(
    items,
    (item) => item.projectItemId,
    (item) =>
      item.parentId !== undefined
        ? item.parentId
        : (parents.get(item.projectItemId) ?? null),
  ).flat;
}

type Node = QuoteLineTreeNode<QuoteLineDto> & { children: Node[] };
export type QuoteGroup = {
  id: string;
  item?: ProjectItemDto;
  line?: QuoteLineDto;
  assemblyGroup?: string;
  isAssemblyGroup?: boolean;
  children: QuoteGroup[];
  depth: number;
  size: number;
  related?: string[];
  sharedLine?: QuoteLineDto;
  evidence?: QuoteLineDto[];
  subtotal?: string;
};

// Only verified codes can anchor a price. A question can mention unrelated equipment.
export function quoteEquipment(
  lines: QuoteLineDto[],
  project: ProjectItemDto[],
  origins: Record<string, QuoteOrigin> | undefined,
  _tasks: ReviewTask[],
  missing: ScopeItemSnapshotDto[] = [],
) {
  const index = new Map(project.map((item, i) => [item.id, i]));
  const items = new Map(project.map((item) => [item.id, item]));
  const { source, meta } = quoteComposition(lines, origins);
  const groups = new Map<string, QuoteGroup>();
  const roots: QuoteGroup[] = [];
  const building = new Set<string>();
  const ensure = (item: ProjectItemDto): QuoteGroup => {
    const cached = groups.get(item.id);
    if (cached) return cached;
    const node: QuoteGroup = {
      id: 'item-' + item.id,
      item,
      children: [],
      depth: 0,
      size: 0,
    };
    groups.set(item.id, node);
    building.add(item.id);
    const parent = item.parentId && items.get(item.parentId);
    if (parent && parent.itemKind === 'demand' && !building.has(parent.id)) {
      const host = ensure(parent);
      host.children.push(node);
    } else roots.push(node);
    building.delete(item.id);
    return node;
  };
  const convert = (node: Node): QuoteGroup => ({
    id: node.line.id,
    line: node.line,
    children: node.children.map(convert),
    depth: 0,
    size: 0,
  });
  const independent: QuoteGroup[] = [];
  for (const node of source.roots) {
    const line = node.line;
    const target =
      line.itemLinks.length === 1
        ? items.get(line.itemLinks[0].projectItemId)
        : undefined;
    if (target) {
      const group = ensure(target);
      if (group.line) group.children.push(convert(node));
      else {
        group.line = line;
        group.id = line.id;
        group.children.push(...node.children.map(convert));
      }
    } else independent.push(convert(node));
  }
  const byCode = new Map(project.map((item) => [item.itemCode, item]));
  const originals: QuoteGroup[] = [];
  for (const node of [
    ...independent,
    ...source.outside.map(({ line }) =>
      convert({ line, children: [], depth: 0, descendantCount: 0 }),
    ),
  ]) {
    const line = node.line!;
    const origin = meta[line.id];
    if (origin?.partKind === 'accessory' && !origin.parentLineNo) {
      const owner = origin.accessoryParentCode && byCode.get(origin.accessoryParentCode);
      if (owner) ensure(owner).children.push(node);
      else roots.push(node);
      continue;
    }
    const position = origin?.evidenceCode && byCode.get(origin.evidenceCode);
    if (position) {
      // The old document contains a charge here. This does not approve it.
      (ensure(position).evidence ??= []).push(line);
      continue;
    }
    const groupIds = line.groupItemIds?.length ? line.groupItemIds : origin?.groupItemIds;
    const targets = line.itemLinks.length
      ? line.itemLinks.map((link) => items.get(link.projectItemId))
      : groupIds?.length
        ? groupIds.map((gid) => items.get(gid))
        : (origin?.groupCodes ?? []).map((code) => byCode.get(code));
    if (!targets.length || targets.some((t) => !t)) {
      if (
        origin &&
        (origin.kind === 'previous' ||
          origin.kind === 'extra' ||
          origin.partKind === 'outside')
      )
        originals.push(node);
      else roots.push(node);
      continue;
    }
    const verified = [...new Set(targets as ProjectItemDto[])].sort(
      (a, b) => index.get(a.id)! - index.get(b.id)!,
    );
    const related = verified.map((t) => t.itemCode);
    verified.forEach((item, i) => {
      const parent = ensure(item);
      const entry: QuoteGroup =
        i === 0
          ? node
          : {
              id: 'ref-' + item.id + '-' + line.id,
              sharedLine: line,
              depth: 0,
              size: 0,
              children: [],
            };
      entry.related = related;
      if (!parent.line && !parent.sharedLine && !parent.children.length) {
        Object.assign(parent, entry);
      } else parent.children.push(entry);
    });
  }
  for (const row of missing) {
    const item = items.get(row.projectItemId);
    if (item && item.itemKind !== 'group') ensure(item);
  }

  // 若项目清单中定义了成套机组（assemblyGroup），将同机组的已报价/待报主项与共用配套归到顶级机组节点下
  const groupItemByAssembly = new Map<string, ProjectItemDto>();
  for (const pi of project) {
    const ag = (pi.assemblyGroup ?? '').trim();
    if (ag && pi.itemKind === 'group' && !groupItemByAssembly.has(ag)) {
      groupItemByAssembly.set(ag, pi);
    }
  }
  const hasAnyAssembly = roots.some((r) => Boolean(r.item?.assemblyGroup?.trim()));
  if (hasAnyAssembly) {
    const wrapped: QuoteGroup[] = [];
    const agNodes = new Map<string, QuoteGroup>();
    for (const root of roots) {
      const ag = (root.item?.assemblyGroup ?? '').trim();
      if (!ag) {
        wrapped.push(root);
        continue;
      }
      let agNode = agNodes.get(ag);
      if (!agNode) {
        agNode = {
          id: 'ag-' + ag,
          item: groupItemByAssembly.get(ag),
          assemblyGroup: ag,
          isAssemblyGroup: true,
          children: [],
          depth: 0,
          size: 0,
        };
        agNodes.set(ag, agNode);
        wrapped.push(agNode);
      }
      agNode.children.push(root);
    }
    roots.length = 0;
    roots.push(...wrapped);
  }

  const ancestorsByLineId = new Map<string, string[]>();
  const childrenCountByLineId = new Map<string, number>();
  const rank = (n: QuoteGroup): number => {
    if (n.item) {
      const i = index.get(n.item.id);
      if (i !== undefined) return i;
    }
    if (n.isAssemblyGroup && n.children.length > 0) {
      return Math.min(...n.children.map(rank));
    }
    return Infinity;
  };
  const computeAssemblySubtotal = (agNode: QuoteGroup): string | undefined => {
    const uniqueLines = new Map<string, QuoteLineDto>();
    const collect = (n: QuoteGroup) => {
      const ln = n.line ?? n.sharedLine;
      if (ln) uniqueLines.set(ln.id, ln);
      for (const c of n.children) collect(c);
    };
    for (const c of agNode.children) collect(c);
    let sum = 0n;
    let pricedCount = 0;
    for (const ln of uniqueLines.values()) {
      if (
        ln.responseType !== 'offered' ||
        ln.pricingRole === 'included_in_line' ||
        ln.pricingRole === 'free_of_charge' ||
        ln.pricingRole === 'info_breakdown' ||
        (ln.pricingRole === 'separate_fee' && ln.feeBindingMode === 'optional')
      ) {
        continue;
      }
      if (ln.supplierLineTotalMinor == null) return undefined;
      try {
        sum += BigInt(ln.supplierLineTotalMinor);
        pricedCount += 1;
      } catch {
        return undefined;
      }
    }
    return pricedCount > 0 ? sum.toString() : undefined;
  };
  const finish = (nodes: QuoteGroup[], ancestors: string[]): number => {
    nodes.sort((a, b) => rank(a) - rank(b));
    let count = 0;
    for (const node of nodes) {
      node.depth = ancestors.length;
      ancestorsByLineId.set(node.id, ancestors);
      node.size = finish(node.children, [...ancestors, node.id]);
      if (node.isAssemblyGroup) {
        node.subtotal = computeAssemblySubtotal(node);
      } else if (
        !node.line &&
        !node.sharedLine &&
        node.children.length &&
        node.children.every(
          (c) =>
            c.line?.responseType === 'offered' &&
            c.line.pricingRole === 'single_item' &&
            c.line.supplierLineTotalMinor != null &&
            !c.related &&
            !c.children.length &&
            !c.evidence,
        )
      ) {
        node.subtotal = node.children
          .reduce((sum, c) => sum + BigInt(c.line!.supplierLineTotalMinor!), 0n)
          .toString();
      }
      for (const l of node.evidence ?? [])
        ancestorsByLineId.set(l.id, [...ancestors, node.id]);
      childrenCountByLineId.set(node.id, node.size);
      count += 1 + node.size;
    }
    return count;
  };
  finish(roots, []);
  finish(originals, []);
  return { roots, originals, meta, childrenCountByLineId, ancestorsByLineId };
}

export function includedFields(sheet: ReviewSheet | undefined, id: string) {
  return (
    sheet?.fields.filter(
      (f) =>
        f.lineId === id &&
        f.group === 'supply' &&
        /^(厂家分解|厂家配套) · /.test(f.label),
    ) ?? []
  );
}

export function quoteComposition(
  lines: readonly QuoteLineDto[],
  origins?: Record<string, QuoteOrigin>,
) {
  const byId = new Map(lines.map((line) => [line.id, line]));
  const meta: Record<string, QuoteOrigin> = { ...origins };
  for (const l of lines) {
    const direct = originHierarchyMeta(meta[l.id], l);
    const groupCodes = readLineGroupCodes(l, meta[l.id]);
    if (
      groupCodes.length > 0 ||
      direct.parentLineNo !== undefined ||
      direct.partKind !== undefined ||
      direct.costMode !== undefined
    ) {
      meta[l.id] = {
        order: l.lineNo,
        kind: groupCodes.length > 0 ? 'extra' : l.pricingRole === 'separate_fee' ? 'fee' : 'matched',
        code: groupCodes.length > 0 ? groupCodes.join('/') : null,
        originalMinor: l.supplierLineTotalMinor,
        ...meta[l.id],
        ...(groupCodes.length > 0 ? { groupCodes } : {}),
        ...(direct.parentLineNo !== undefined ? { parentLineNo: direct.parentLineNo } : {}),
        ...(l.accessoryParentCode ? { accessoryParentCode: l.accessoryParentCode } : {}),
        ...(direct.partKind !== undefined ? { partKind: direct.partKind } : {}),
        ...(direct.costMode !== undefined ? { costMode: direct.costMode } : {}),
      };
    }
    const parent = byId.get(
      l.requiredWithQuoteLineId || l.includedInQuoteLineId || '',
    );
    if (
      !parent ||
      meta[l.id]?.parentLineNo ||
      meta[l.id]?.partKind === 'outside'
    )
      continue;
    meta[l.id] = {
      order: l.lineNo,
      kind: 'fee',
      code: null,
      originalMinor: l.supplierLineTotalMinor,
      ...meta[l.id],
      parentLineNo: parent.lineNo,
      partKind: meta[l.id]?.partKind ?? 'split',
      costMode:
        meta[l.id]?.costMode ??
        (l.includedInQuoteLineId
          ? 'included'
          : l.feeBindingMode === 'optional'
            ? 'optional'
            : 'additional'),
    };
  }
  const source = buildQuoteLineHierarchy(
    [...lines].sort((a, b) => a.lineNo - b.lineNo),
    meta,
  );
  return { source, meta };
}
