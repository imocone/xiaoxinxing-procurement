import type { ItemSpecParam, RequirementSection } from './contracts/requirements';

export const sections: RequirementSection[] = ['工况', '参数', '供货'];
export const classOf = (tags: string[]) => tags.find((t) => t.startsWith('分类：'))?.slice(3) || '';
export const withClass = (tags: string[], name: string) => [
  ...tags.filter((t) => !t.startsWith('分类：')),
  ...(name.trim() ? ['分类：' + name.trim()] : []),
];
export function sectionOf(s: ItemSpecParam): RequirementSection | null {
  if (s.section) return s.section;
  if (/^(规格型号|单机功率|装机功率|总功率|功率说明)$/.test(s.name)) return null;
  return /^供货/.test(s.name) ? '供货' : /^工况/.test(s.name) ? '工况' : '参数';
}
export function isParagraph(s: ItemSpecParam) {
  return s.format ? s.format === 'text' : /^(核心技术要求|技术要求|供货范围|工况说明)/.test(s.name);
}
export function describe(s: ItemSpecParam) {
  return [isParagraph(s) ? '' : s.name, s.value, s.unit, s.note].filter(Boolean).join(' ');
}
export function block(
  section: RequirementSection,
  format: 'text' | 'field' | 'table',
  value = '',
): ItemSpecParam {
  return {
    section,
    format,
    name:
      format === 'field'
        ? ''
        : section === '参数'
          ? '技术要求'
          : section === '供货'
            ? '供货范围'
            : '工况说明',
    value,
    sourceType: 'user_confirmed',
  };
}

// Excel quotes multiline cells, doubles literal quotes and keeps trailing empty columns.
export function parseGrid(input: string): string[][] {
  const raw = input.replace(/\r\n?/g, '\n').replace(/\n$/, '');
  const rows: string[][] = [[]];
  let cell = '',
    quoted = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === '"' && quoted && raw[i + 1] === '"') {
      cell += '"';
      i++;
    } else if (ch === '"' && quoted && (i === raw.length - 1 || /[\t\n]/.test(raw[i + 1]))) quoted = false;
    else if (ch === '"' && !quoted && !cell && /"(?:\t|\n|$)/.test(raw.slice(i + 1))) quoted = true;
    else if (!quoted && (ch === '\t' || ch === '\n')) {
      rows[rows.length - 1].push(cell);
      cell = '';
      if (ch === '\n') rows.push([]);
    } else cell += ch;
  }
  rows[rows.length - 1].push(cell);
  return rows;
}
export function pasteAt(old: string[][], incoming: string[][], r = 0, c = 0) {
  const w = Math.max(1, ...old.map((row) => row.length), ...incoming.map((row) => row.length + c));
  return Array.from({ length: Math.max(old.length, r + incoming.length) }, (_, i) =>
    Array.from({ length: w }, (_, j) => incoming[i - r]?.[j - c] ?? old[i]?.[j] ?? ''),
  );
}
export function asTable(section: RequirementSection, cells: string[][], old?: ItemSpecParam): ItemSpecParam {
  return {
    ...(old ?? block(section, 'table')),
    section,
    format: 'table',
    cells,
    value: cells.map((row) => row.join('\t')).join('\n'),
  };
}
export function pastedBlocks(section: RequirementSection, rows: string[][]) {
  if (rows.every((row) => row.length === 2 && row[0].trim())) {
    return rows.map(([name, value]) => ({ ...block(section, 'field', value), name }));
  }
  return [asTable(section, pasteAt([], rows))];
}
export function autoCode(used: Set<string>, start = 1) {
  let n = start;
  while (used.has('EQ-' + String(n).padStart(4, '0'))) n++;
  const code = 'EQ-' + String(n).padStart(4, '0');
  used.add(code);
  return code;
}

export type FieldAlias = { kind: string; section: RequirementSection; left: string; right: string };
export function fieldNames(spec: ItemSpecParam, kind: string, aliases: FieldAlias[]) {
  const matches = new Set([spec.name]);
  if (!kind || isParagraph(spec) || spec.cells) return matches;
  const pairs = aliases.filter((p) => p.kind === kind && p.section === sectionOf(spec));
  for (let size = 0; size !== matches.size; ) {
    size = matches.size;
    for (const a of pairs)
      if (matches.has(a.left) || matches.has(a.right)) {
        matches.add(a.left);
        matches.add(a.right);
      }
  }
  return matches;
}
export function scalarValue(s: ItemSpecParam, unit: string) {
  if (!unit || s.unit !== unit || !/^[-+]?\d+(?:\.\d+)?$/.test(s.value.trim()) || s.note || s.cells)
    return null;
  const n = Number(s.value);
  return Number.isFinite(n) ? n : null;
}
