import type { ItemSpecParam } from './api.interface';
import { sectionOf } from './requirements-grid';

/**
 * 网页端设备清单与服务端/MCP 批量导入共用的无损规格参数合并函数：
 * - 同分组同名规格按顺序配对更新，保护历史多列表格不被单值静默覆盖
 * - 保留已有 sourceRef 与 sourceType，不丢失审计溯源
 */
export function mergeSpecParamsLosslessly(
  existingSpecs: readonly ItemSpecParam[],
  incomingSpecs: readonly ItemSpecParam[],
  itemCode: string,
  incomingModelSpec?: string | null,
): ItemSpecParam[] {
  const specs = existingSpecs.slice();
  const used = new Set<number>();
  for (const incoming of incomingSpecs) {
    if (
      !incoming.section &&
      incoming.name === '规格型号' &&
      incomingModelSpec &&
      !specs.some((s) => s.name === incoming.name)
    ) {
      continue;
    }
    const i = specs.findIndex(
      (s, j) => s.name === incoming.name && sectionOf(s) === sectionOf(incoming) && !used.has(j),
    );
    if (i < 0) {
      specs.push(incoming);
      used.add(specs.length - 1);
    } else {
      used.add(i);
      const prev = specs[i];
      if (
        prev.value !== incoming.value ||
        (incoming.unit && incoming.unit !== prev.unit) ||
        (incoming.note && incoming.note !== prev.note)
      ) {
        if (prev.cells && !incoming.cells) {
          throw new Error(`${itemCode} 的 ${prev.name} 为多列表格，请在清单中单独修改`);
        }
        specs[i] = {
          ...prev,
          ...incoming,
          sourceRef: prev.sourceRef ?? incoming.sourceRef,
          sourceType: prev.sourceType,
          unit: incoming.unit || prev.unit,
          note: incoming.note || prev.note,
        };
      }
    }
  }
  return specs;
}

export function isFilledSpecParam(s: ItemSpecParam): boolean {
  return Boolean(
    s.value.trim() ||
      s.note?.trim() ||
      s.unit?.trim() ||
      s.cells?.some((row) => row.some((v) => v.trim())) ||
      ((!s.format || s.format === 'field') && s.name.trim()),
  );
}
