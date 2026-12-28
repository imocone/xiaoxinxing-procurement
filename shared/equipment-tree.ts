import type { RequirementSection } from './contracts/requirements';
import type { ReviewField } from './review';

export type ReviewFieldGroup = ReviewField['group'];

/** 唯一技术资料分组全称映射（设备清单编辑/详情抽屉/比价详情弹窗共用） */
export const REQUIREMENT_SECTION_LABELS: Record<RequirementSection, string> = {
  工况: '工况条件',
  参数: '技术参数与要求',
  供货: '供货范围与报价说明',
};

/** 唯一厂家评审分组短标签映射（报价单/比价摘录共用） */
export const REVIEW_GROUP_LABELS: Record<ReviewFieldGroup, string> = {
  line: '工况',
  params: '参数',
  aux: '配套',
  supply: '供货',
};

/** 报价单展开时的标准分组展示顺序 */
export const REVIEW_GROUP_ORDER: readonly ReviewFieldGroup[] = ['line', 'params', 'aux', 'supply'];

/** 比价单元格摘录时的标准分组展示顺序 */
export const REVIEW_EXTRACT_ORDER: readonly ReviewFieldGroup[] = ['params', 'aux', 'supply', 'line'];

/** 单行树形连线几何参数（所有设备清单/询价单/询价范围/报价单唯一计算口径） */
export interface TreeRowGeometry {
  depth: number;
  isChild: boolean;
  isLast: boolean;
  continuations: number[];
}

/**
 * 根据当前可见先序节点列表的深度序列，精确计算每一行的连线几何：
 * - `isChild`: 是否为子项（depth > 0）
 * - `isLast`: 是否为同父级可见兄弟中的最后一项
 * - `continuations`: 需要穿过当前行向下延伸的祖先层级列表（0..depth-2）
 */
export function computeVisibleTreeGeometry<T>(
  rows: readonly T[],
  getDepth: (row: T) => number,
): TreeRowGeometry[] {
  const depths = rows.map(getDepth);
  return depths.map((depth, i) => {
    let isLast = true;
    for (let j = i + 1; j < depths.length; j += 1) {
      if (depths[j] < depth) break;
      if (depths[j] === depth) {
        isLast = false;
        break;
      }
    }
    const continuations: number[] = [];
    for (let level = 0; level < depth - 1; level += 1) {
      for (let j = i + 1; j < depths.length; j += 1) {
        if (depths[j] <= level) break;
        if (depths[j] === level + 1) {
          continuations.push(level);
          break;
        }
      }
    }
    return {
      depth,
      isChild: depth > 0,
      isLast,
      continuations,
    };
  });
}

export interface FlattenedTreeNode<T> {
  row: T;
  depth: number;
  ancestors: string[];
  size: number;
}

/**
 * 通用父子设备树构建纯函数（带循环引用防护，缺失父项的孤儿子项自动挂根不丢失）。
 */
export function buildParentChildHierarchy<T>(
  items: readonly T[],
  getId: (item: T) => string,
  getParentId: (item: T) => string | null | undefined,
): {
  roots: T[];
  childrenByParentId: Map<string, T[]>;
  flat: FlattenedTreeNode<T>[];
} {
  const byId = new Map<string, T>();
  for (const item of items) {
    byId.set(getId(item), item);
  }
  const childrenByParentId = new Map<string, T[]>();
  const roots: T[] = [];

  for (const item of items) {
    const id = getId(item);
    const parentId = getParentId(item);
    if (!parentId || parentId === id || !byId.has(parentId)) {
      roots.push(item);
    } else {
      const list = childrenByParentId.get(parentId) ?? [];
      list.push(item);
      childrenByParentId.set(parentId, list);
    }
  }

  const flat: FlattenedTreeNode<T>[] = [];
  const seen = new Set<string>();
  const visit = (row: T, ancestors: string[]): void => {
    const id = getId(row);
    if (seen.has(id)) return;
    seen.add(id);
    const entry: FlattenedTreeNode<T> = {
      row,
      ancestors,
      depth: ancestors.length,
      size: 0,
    };
    const start = flat.length;
    flat.push(entry);
    for (const child of childrenByParentId.get(id) ?? []) {
      visit(child, [...ancestors, id]);
    }
    entry.size = flat.length - start - 1;
  };

  for (const row of roots) visit(row, []);
  // 防环兜底：若有成环孤岛节点未被访问，按原序作为根节点输出，永不吞行
  for (const row of items) visit(row, []);

  return { roots, childrenByParentId, flat };
}
