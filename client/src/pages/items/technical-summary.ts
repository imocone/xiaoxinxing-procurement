import type { ItemSpecParam, RequirementSection } from '@shared/api.interface';
import { describe, isParagraph } from '@shared/requirements-grid';

export const readingModes = ['精简清单', '技术摘要', '完整资料', '只看工况', '只看参数', '只看供货'] as const;
export type ReadingMode = (typeof readingModes)[number];

export interface EquipmentReading {
  shown: boolean;
  full: RequirementSection[];
}

export function initialReading(mode: ReadingMode, matches: RequirementSection[]): EquipmentReading {
  const focus = mode.startsWith('只看') ? (mode.slice(2) as RequirementSection) : null;
  return {
    shown: mode !== '精简清单' || matches.length > 0,
    full:
      mode === '完整资料' ? ['工况', '参数', '供货'] : [...new Set(focus ? [focus, ...matches] : matches)],
  };
}

export function toggleReading(reading: EquipmentReading, section?: RequirementSection): EquipmentReading {
  if (!section) return { ...reading, shown: !reading.shown };
  const full = reading.full.includes(section)
    ? reading.full.filter((x) => x !== section)
    : [...reading.full, section];
  return { shown: true, full };
}

// Preserve a complete original line. Never cut a number, qualify a value, or flatten table rows.
export function technicalSummary(entries: ItemSpecParam[]) {
  const entry = entries[0];
  if (!entry) return { text: '', more: false };
  if (entry.cells?.length) {
    const columns = Math.max(...entry.cells.map((row) => row.length));
    return { text: entry.name + ' · ' + entry.cells.length + ' 行 × ' + columns + ' 列', more: true };
  }
  if (!isParagraph(entry)) {
    const fields: ItemSpecParam[] = [];
    for (const item of entries) {
      if (fields.length === 3 || isParagraph(item) || item.cells) break;
      fields.push(item);
    }
    return { text: fields.map(describe).join('　·　'), more: fields.length !== entries.length };
  }
  const raw = describe(entry).trim();
  const first = raw.split(/\r?\n/, 1)[0];
  const text = first.length > 54 ? (first.match(/^.{1,53}?。/u)?.[0] ?? first) : first;
  return { text, more: entries.length > 1 || text !== raw };
}

// Prefer a complete supplier parameter group. Without a boundary, CSS handles
// the visual cut so the stored text, numbers and units are never rewritten.
export function singleLineExcerpt(text: string, overflow: boolean, more = false) {
  const first = text.split(/\r?\n/, 1)[0];
  const boundary = overflow ? first.search(/[｜|]/u) : -1;
  const preview = boundary > 0 ? first.slice(0, boundary).trimEnd() : first;
  return more || preview !== text ? preview + '…' : preview;
}
