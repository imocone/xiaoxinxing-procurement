import type { SupplierRequirements } from './contracts/responses';
import type { ItemSpecParam } from './contracts/requirements';
import { block, describe, parseGrid, pastedBlocks, sectionOf } from './requirements-grid';

type Line = {
  supplierRequirements?: SupplierRequirements | null;
  techNote?: string | null;
  conditionNote?: string | null;
};

export function fromNote(section: '供货' | '参数', text?: string | null): ItemSpecParam[] {
  if (!text) return [];
  return text.includes('\t') ? pastedBlocks(section, parseGrid(text)) : [block(section, 'text', text)];
}

// Legacy notes stay byte-for-byte intact until the supplier material is edited.
export function supplierData(line: Line): SupplierRequirements {
  return (
    line.supplierRequirements ?? {
      conditions: '',
      specs: [...fromNote('参数', line.techNote), ...fromNote('供货', line.conditionNote)],
    }
  );
}

// Readable projections keep comparison, technical review and Excel compatible.
export function supplierFields(data: SupplierRequirements) {
  const parts = (section: string) =>
    data.specs
      .filter((s) => sectionOf(s) === section)
      .map((s) =>
        s.cells
          ? [s.name, s.cells.map((row) => row.join('\t')).join('\n'), s.unit, s.note]
              .filter(Boolean)
              .join('\n')
          : describe(s),
      )
      .filter((v) => v.trim());
  const operating = [data.conditions, ...parts('工况')].filter((v) => v.trim()).join('\n');
  return {
    supplierRequirements: data,
    techNote: [operating ? '工况：' + operating : '', ...parts('参数')].filter(Boolean).join('\n'),
    conditionNote: parts('供货').join('\n') || null,
  };
}

export function changeParameters(line: Line, parameters: ItemSpecParam[], append = false) {
  const data = supplierData(line);
  const keep = data.specs.filter((s) => append || sectionOf(s) !== '参数');
  return supplierFields({ ...data, specs: [...keep, ...parameters] });
}
