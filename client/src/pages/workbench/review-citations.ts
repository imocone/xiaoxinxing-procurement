import type { DocumentDto } from '@shared/api.interface';
import type { ReviewPin } from '@shared/review';

type Source = Pick<DocumentDto, 'fileName' | 'links'> & { citationSuffix?: string };

// Display-only suffixes for ambiguous filenames within one supplier's quotation.
export function distinguishCitations(docs: DocumentDto[]) {
  const groups = new Map<string, DocumentDto[]>();
  const suffixes = new Map<string, string>();
  for (const doc of docs) {
    const versions = doc.links?.flatMap(link => link.proposalVersionId ? [link.proposalVersionId] : []) ?? [];
    for (const version of new Set(versions.length ? versions : [doc.supplierId])) {
      if (!version) continue;
      const key = version + ':' + shortDocLabel(doc);
      const group = groups.get(key) ?? [];
      group.push(doc);
      groups.set(key, group);
    }
  }
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const numbers = group.map(d => d.fileName.match(/_(\d{2,3}(?:-\d{1,3})?)_/)?.[1]);
    const formats = group.map(doc => (doc.fileExt || doc.fileName.match(/\.(\w+)$/)?.[1] || '').replace(/^\./, '').toUpperCase());
    const numbered = numbers.every(Boolean) && new Set(numbers).size === group.length;
    const distinctFormats = formats.every(Boolean) && new Set(formats).size === group.length;
    group.forEach((doc, index) => {
      const suffix = numbered ? numbers[index]! : distinctFormats ? ' ' + formats[index] : '·' + (index + 1);
      suffixes.set(doc.id, suffix);
    });
  }
  return docs.map(doc => suffixes.has(doc.id) ? { ...doc, citationSuffix: suffixes.get(doc.id) } : doc);
}

export function citationName(doc?: Source) {
  return shortDocLabel(doc) + (doc?.citationSuffix ?? '');
}

export function shortDocLabel(doc?: Source): string {
  if (!doc) return '原件';
  const name = doc.fileName.replace(/\.[^.]+$/, '');
  const purposes = doc.links?.flatMap(link => link.purposes) ?? [];
  const revision = name.match(/修订(?:版)?(\d+)(?=[_）)\s]|$)/);
  if (revision && /协议/.test(name)) return '协议修订' + revision[1];
  if (/修订件|修订版|更正件/.test(name)) return '修订件';
  if (/技术协议/.test(name)) return '协议';
  if (/报价单|报价表/.test(name)) return '报价';
  if (purposes.includes('clarification_reply')) return '澄清回复';
  if (purposes.includes('clarification_letter')) return '澄清函';
  if (purposes.includes('rfq_outbound')) return '询价';
  if (purposes.includes('requirement_spec')) return '规格书';
  if (purposes.includes('tech_agreement') && /协议/.test(name)) return '协议';
  if (purposes.includes('quote') || /报价|quote|price/i.test(name)) return '报价';
  if (purposes.includes('tech_agreement') || /协议/.test(name)) return '协议';
  return (name.length > 8 ? name.slice(0, 8) + '…' : name) || '原件';
}

const marked = (pin: ReviewPin) => Number.isFinite(pin.x) && Number.isFinite(pin.y);

export function pinLabel(pin: ReviewPin, doc?: Source, options?: { revision?: boolean; clause?: boolean }) {
  const source = options?.revision ? '修订件' : citationName(doc);
  const clause = options?.clause && pin.clause?.trim() ? ' ' + pin.clause.trim() : '';
  return source + ' P.' + pin.page + clause + (marked(pin) ? ' · 定位' : '');
}

export function pinTitle(pin: ReviewPin, doc?: Source) {
  const clause = pin.clause ? ' · ' + pin.clause : '';
  return '查看 ' + (doc?.fileName ?? '原件') + ' 第 ' + pin.page + ' 页' + clause + (marked(pin) ? ' · 已标点' : '');
}
