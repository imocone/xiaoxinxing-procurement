import { isSpecSourceType, type ItemSpecParam } from '@shared/api.interface';

export const parseSpecs = (raw: unknown): ItemSpecParam[] => {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null)
    .map((x: Record<string, unknown>): ItemSpecParam => {
      const srcStr: string = String(x.sourceType ?? 'design_original');
      return {
        section: x.section === '工况' || x.section === '参数' || x.section === '供货' ? x.section : undefined,
        format: x.format === 'text' || x.format === 'field' || x.format === 'table' ? x.format : undefined,
        cells: Array.isArray(x.cells)
          ? x.cells.filter(Array.isArray).map((row) => row.map(String))
          : undefined,
        name: String(x.name ?? ''),
        value: String(x.value ?? ''),
        unit: x.unit ? String(x.unit) : undefined,
        note: x.note ? String(x.note) : undefined,
        sourceType: isSpecSourceType(srcStr) ? srcStr : 'design_original',
        sourceRef: x.sourceRef ? String(x.sourceRef) : undefined,
      };
    })
    .filter((s: ItemSpecParam) => s.name.trim().length > 0 || s.value.trim().length > 0);
};
