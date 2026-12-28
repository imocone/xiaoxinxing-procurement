import React from 'react';
import type { DeviationLevel } from '@shared/api.interface';
import { OneLine } from '../../components/OneLine';
import { notePresentation } from './quote-presentation';

interface ParsedSpecItem { label: string; body: string }
const parseSpecItems = (
  coreTechPoints: string | null | undefined,
): ParsedSpecItem[] => {
  const items: ParsedSpecItem[] = [];
  const raw = (coreTechPoints ?? '').trim();
  if (raw) {
    const segments = raw
      .split(/[｜|\n]+/)
      .map((s: string) => s.trim())
      .filter(Boolean);

    segments.forEach((seg: string, idx: number) => {
      const colonMatch = seg.match(/^([\u4e00-\u9fa5A-Za-z0-9/]{1,8})[:：]\s*(.+)$/);
      if (colonMatch) {
        const rawLabel = colonMatch[1].trim();
        const label = rawLabel === '配置' && idx === 0 ? '参数' : rawLabel;
        const body = colonMatch[2].trim();
        items.push({
          label,
          body,
        });
      } else {
        items.push({
          label: idx === 0 ? '参数' : '配置',
          body: seg,
        });
      }
    });
  }

  return items;
};

export function QuoteNote({ level, text, showFull = false }: { showFull?: boolean; level?: DeviationLevel; text?: string | null }) {
  if (!text && (!level || level === 'normal')) return null;
  const { label, style } = notePresentation(level);
  return (
    <div className="spec-line">
      <strong className={'rounded px-1 ' + style}>{label}</strong>
      {text && (showFull ? <div className="min-w-0 whitespace-pre-wrap wrap-anywhere">{text}</div> : <OneLine text={text} />)}
    </div>
  );
}

// Page/row references are links only when aligned with sourceLocation syntax; clauses like [2.1] or [P0] stay plain text.
function renderRefs(value: string, jump: (ref: string) => void) {
  return value
    .split(
      /(\[(?:(?:报价(?:单|表)?|(?:技术)?协议|(?:技术)?文件)?\s*(?:第\s*[1-9]\d*\s*页|[Pp]\.?\s*[1-9]\d*(?:\s*、\s*[1-9]\d*)*)|(?:报价(?:单|表)?)?\s*(?:[^[\]!！·]+[!！·])?\s*第?\s*[1-9]\d{0,6}\s*行)\])/g,
    )
    .map((part, i) => {
      if (i % 2 === 0) return part;
      const cleanRef = part.replace(/^\[|\]$/g, '').trim();
      return (
        <button
          key={i}
          type="button"
          className="text-[var(--m-accent)] hover:text-[var(--m-accent-hover)] underline underline-offset-2"
          onClick={() => jump(cleanRef)}
          aria-label={'查看原件 ' + cleanRef}
        >
          {part}
        </button>
      );
    });
}

export function StructuredQuoteSpecs({ tech, supply, note, level, onJumpPage, compact, prefix }: {
  tech?: string | null;
  supply?: string | null;
  note?: string | null;
  level?: DeviationLevel;
  onJumpPage: (ref: string) => void;
  compact?: boolean;
  prefix?: string;
}) {
  const items = compact ? [] : parseSpecItems(tech);
  if (!compact && supply) items.push({ label: '供货', body: supply });
  return (
    <div className="spec-lines">
      {prefix && <span className="text-zinc-600">{prefix}</span>}
      {items.map(({label, body}, index) => (
        <div key={index} className="spec-line">
          <span>{label}</span>
          <OneLine text={body} renderText={value => renderRefs(value, onJumpPage)} />
        </div>
      ))}
      <QuoteNote level={level} text={note} />
    </div>
  );
}
