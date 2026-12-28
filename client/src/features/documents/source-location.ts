import type { DocumentDto } from '@shared/api.interface';
import type { ReviewPin } from '@shared/review';
import { citationName, shortDocLabel } from '../../pages/workbench/review-citations';

export interface SourceLocation {
  page?: number;
  row?: number;
  sheet?: string;
  reference?: string;
  pages?: number[];
}

type SourceDoc = Pick<DocumentDto, 'fileName' | 'fileExt' | 'links'>;
export const extension = (doc: SourceDoc) => (doc.fileExt || doc.fileName.split('.').pop() || '').replace(/^\./, '').toLowerCase();

const EXPLICIT_PAGE_RE =
  /^(报价(?:单|表)?|(?:技术)?协议|(?:技术)?文件)?\s*(?:(第\s*[1-9]\d*(?:\s*、\s*[1-9]\d*)*\s*页(?:\s*、\s*第\s*[1-9]\d*(?:\s*、\s*[1-9]\d*)*\s*页)*)|([Pp]\.?\s*[1-9]\d*(?:\s*、\s*(?:[Pp]\.?\s*)?[1-9]\d*)*))$/;

const stripBrackets = (s: string): string => s.replace(/^[\s[【]+|[\s\]】]+$/g, '').trim();

const normalizeDocPrefix = (prefix: string | undefined): string => {
  if (!prefix) return '';
  if (prefix.includes('报价')) return '报价';
  if (prefix.includes('协议')) return '协议';
  if (prefix.includes('文件')) return '文件';
  return prefix;
};

const parsePageSegments = (
  raw: string | null | undefined,
  expectedShortLabel?: string,
): { pages: number[]; extraParts: string[] } => {
  const reference = raw?.trim();
  if (!reference) return { pages: [], extraParts: [] };
  const rawSegments = reference.split(/[，,；;]/).map((s) => s.trim()).filter(Boolean);
  if (rawSegments.length === 0) return { pages: [], extraParts: [] };

  const first = stripBrackets(rawSegments[0]);
  const firstMatch = first.match(EXPLICIT_PAGE_RE);
  if (!firstMatch) return { pages: [], extraParts: rawSegments };
  if (expectedShortLabel && firstMatch[1] && !firstMatch[1].includes(expectedShortLabel)) {
    return { pages: [], extraParts: rawSegments };
  }

  const basePrefix = normalizeDocPrefix(firstMatch[1]);
  const pages: number[] = [];
  const pushNumbers = (group: string) => {
    for (const m of group.matchAll(/[1-9]\d*/g)) {
      const n = Number(m[0]);
      if (Number.isSafeInteger(n) && n > 0 && !pages.includes(n)) {
        pages.push(n);
      }
    }
  };
  pushNumbers(firstMatch[2] || firstMatch[3]);

  const extraParts: string[] = [];
  let stillCollectingSameDocPages = true;
  for (let i = 1; i < rawSegments.length; i += 1) {
    const segRaw = rawSegments[i];
    const segClean = stripBrackets(segRaw);
    const segMatch = stillCollectingSameDocPages ? segClean.match(EXPLICIT_PAGE_RE) : null;
    if (segMatch) {
      const segPrefix = normalizeDocPrefix(segMatch[1]);
      // 若无文档上下文：仅在续段无前缀或首续两段前缀明确一致时合并，绝不把 "P3，协议P8" 误归同一文件
      const matchesDoc = expectedShortLabel
        ? !segMatch[1] || segMatch[1].includes(expectedShortLabel)
        : !segPrefix || (Boolean(basePrefix) && segPrefix === basePrefix);
      if (matchesDoc) {
        pushNumbers(segMatch[2] || segMatch[3]);
        continue;
      }
    }
    stillCollectingSameDocPages = false;
    extraParts.push(segRaw);
  }
  return { pages, extraParts };
};

/** 仅解析显式页码引用列表（如 "协议 P.3"、"报价P1、9"、"报价P3，P8"、"第3、8页"、"[协议P3]"），绝不把条款号（2.1）或表格行号（第5行）猜成页码 */
export function parseExplicitPageNumbers(raw?: string | null): number[] {
  return parsePageSegments(raw).pages;
}

export function parseExplicitPageNumber(raw?: string | null): number | undefined {
  return parseExplicitPageNumbers(raw)[0];
}

/** 提取页码引用之后不属于页码列表的补充条款/说明文本 */
export function extractTrailingSourceClause(
  raw?: string | null,
  doc?: SourceDoc,
): string | undefined {
  const { pages, extraParts } = parsePageSegments(raw, doc ? shortDocLabel(doc) : undefined);
  if (pages.length === 0 || extraParts.length === 0) return undefined;
  return extraParts.join('，');
}

// Only parse an explicit location for this file. Never reinterpret another document's clause or row as a page.
export function sourceLocation(doc: SourceDoc, raw?: string | null): SourceLocation {
  const reference = raw?.trim() || undefined;
  if (!reference) return {};
  const first = stripBrackets(reference.split(/[，,；;]/)[0] ?? '');
  const ext = extension(doc);
  if (/^(xlsx?|xlsm)$/.test(ext)) {
    const row = first.match(/^(?:报价(?:单|表)?)?\s*(?:(.+?)[!！·])?\s*第?\s*([1-9]\d{0,6})\s*行$/);
    return row ? { reference, row: Number(row[2]), sheet: row[1]?.trim() } : { reference };
  }
  if (ext !== 'pdf' && ext !== 'docx') return { reference };
  const { pages } = parsePageSegments(reference, shortDocLabel(doc));
  if (pages.length === 0) return { reference };
  return { reference, page: pages[0], pages };
}

export function sourceLabel(doc: SourceDoc, ref?: string | null) {
  const { row, pages, reference } = sourceLocation(doc, ref);
  const name = citationName(doc);
  const base = shortDocLabel(doc);
  if (row) {
    const extra = reference
      ? reference
          .split(/[，,；;]/)
          .slice(1)
          .map((s) => s.trim())
          .filter(Boolean)
          .join('，')
      : '';
    const baseRowLabel =
      (base === '报价' ? '报价表' + name.slice(base.length) : name) + ' 第' + row + '行';
    return extra ? `${baseRowLabel}（${extra}）` : baseRowLabel;
  }
  if (pages?.length) return name + ' P.' + pages.join('、');
  if (!reference) return name;
  return reference.startsWith(base) ? name + reference.slice(base.length) : name + ' · ' + reference;
}

export function originalRoute(doc: DocumentDto, loc: SourceLocation = {}, pin?: ReviewPin) {
  const params = new URLSearchParams();
  if (doc.projectId) params.set('project', doc.projectId);
  else if (doc.supplierId) params.set('supplier', doc.supplierId);
  if (loc.page) params.set('page', String(loc.page));
  if (loc.row) params.set('row', String(loc.row));
  if (loc.sheet) params.set('sheet', loc.sheet);
  if (pin?.page === loc.page && pin?.documentId === doc.id && pin.x != null && pin.y != null) {
    params.set('x', String(pin.x));
    params.set('y', String(pin.y));
  }
  return '/original/' + encodeURIComponent(doc.id) + '?' + params.toString();
}
