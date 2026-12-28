import type { ReviewField, ReviewSheet, ReviewSuggestion } from '@shared/review';
import type { QuoteLineDto } from '@shared/api.interface';
import { supplierData, supplierFields } from '@shared/supplier-requirements';

type ReviewLine = Pick<QuoteLineDto, 'id' | 'supplierSpecText' | 'techNote' | 'conditionNote' | 'deviationNote' | 'supplierRequirements'>;

// Legacy line notes are retained verbatim. A row number or section number is never a PDF page.
export function reviewContents(
  line: ReviewLine,
  sheet?: ReviewSheet,
  targetItemCode?: string,
) {
  const normTarget = targetItemCode?.trim() || '';
  const stored = (sheet?.fields ?? []).filter((f) => {
    if (f.quoteSection) return false;
    const fItem = f.itemCode?.trim() || '';
    if (normTarget) {
      if (fItem) {
        // 显式标注了具体需求设备位号的参数，精准归位到该设备（即使该设备“已含在主机内无独立报价行”，也允许从同单主机行命中）
        return fItem === normTarget;
      }
      return !f.lineId || f.lineId === line.id;
    }
    return !f.lineId || f.lineId === line.id;
  });
  const notes = supplierFields(supplierData(line));
  const fields: ReviewField[] = [];
  const hasStructuredSheet = Boolean(
    sheet?.origins && Object.keys(sheet.origins).length > 0,
  );
  if (
    !hasStructuredSheet &&
    !stored.some(
      (f) => f.lineId === line.id && !f.custom && !f.id.startsWith('legacy-'),
    )
  ) {
    const legacy = (
      id: string,
      group: ReviewField['group'],
      label: string,
      value?: string | null,
    ) => {
      const trimmed = value?.trim();
      if (!trimmed) return;
      fields.push({
        id: 'legacy-' + id,
        lineId: line.id,
        group,
        label,
        value: trimmed,
        pins: [],
      });
    };
    legacy('model', 'params', '厂家型号', line.supplierSpecText);
    legacy('tech', 'params', '技术参数', notes.techNote);
    legacy('supply', 'supply', '供货范围', notes.conditionNote);
  }
  for (const f of stored) {
    const idx = fields.findIndex((o) => o.id === f.id);
    if (idx < 0) fields.push(f);
    else fields[idx] = f;
  }
  const suggestions = (sheet?.suggestions ?? []).filter(
    (s) => s.lineId === line.id,
  );
  if (!suggestions.length && line.deviationNote?.trim())
    suggestions.push({
      id: 'deviation',
      text: line.deviationNote,
      lineId: line.id,
      pins: [],
    });
  return {
    fields,
    suggestions: suggestions.map((s) => ({
      ...s,
      dismissed:
        s.dismissed || sheet?.dismissed?.includes(line.id + ':' + s.id),
    })),
  };
}

// Use the field explicitly linked to the suggestion. Never infer a technical category from free text.
export function suggestionHeading(item: ReviewSuggestion, fields: ReviewField[], position: number) {
  const field = fields.find(f => f.id === item.fieldId);
  const summary = item.summary?.trim();
  const subject = summary?.split(/[，,。；;]/, 1)[0].trim();
  const shortLabel = subject && subject.length <= 8 && subject !== item.text.trim() ? subject : undefined;
  const label = field?.label || shortLabel || '问题 ' + String(position).padStart(2, '0');
  const heading = summary && !item.text.trimStart().startsWith(summary)
    ? (label === subject ? summary.slice(label.length).replace(/^[，,。；;]\s*/, '') : summary) || undefined
    : undefined;
  return { label, heading };
}
