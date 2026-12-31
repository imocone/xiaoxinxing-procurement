import React from 'react';

export interface DiffComparisonRow {
  key: string;
  label: string;
  badge?: string | null;
  previous: string | null;
  current: string | null;
  status: 'added' | 'updated' | 'removed' | 'unchanged';
  /** 附注（如工作摘录已手工修订、表头与摘录表述不一致等） */
  note?: React.ReactNode;
  previousMeta?: React.ReactNode;
  currentMeta?: React.ReactNode;
}

const SHORT_STRIKE_LIMIT = 20;

function isShortSingleLine(text: string | null | undefined): boolean {
  if (!text) return false;
  return !text.includes('\n') && text.trim().length <= SHORT_STRIKE_LIMIT;
}

/**
 * 确定性公共前后缀分段：
 * 对长文本不做整段删除线，而是仅对真正变化的中间片段加粗，保持共同部分安静易读。
 */
function splitDiffSegments(prev: string, cur: string): {
  prefix: string;
  prevMid: string;
  curMid: string;
  suffix: string;
} {
  let start = 0;
  const minLen = Math.min(prev.length, cur.length);
  while (start < minLen && prev[start] === cur[start]) start++;

  let endPrev = prev.length;
  let endCur = cur.length;
  while (endPrev > start && endCur > start && prev[endPrev - 1] === cur[endCur - 1]) {
    endPrev--;
    endCur--;
  }

  return {
    prefix: prev.slice(0, start),
    prevMid: prev.slice(start, endPrev),
    curMid: cur.slice(start, endCur),
    suffix: prev.slice(endPrev),
  };
}

function renderPreviousValue(row: DiffComparisonRow): React.ReactNode {
  if (!row.previous) {
    return <span className="text-slate-400">未载明</span>;
  }
  if (row.status === 'unchanged') {
    return <span className="text-slate-500">{row.previous}</span>;
  }
  if (row.status === 'removed') {
    return (
      <span
        className={
          isShortSingleLine(row.previous)
            ? 'text-slate-400 line-through decoration-slate-400'
            : 'text-slate-500'
        }
      >
        {row.previous}
      </span>
    );
  }
  if (row.current && isShortSingleLine(row.previous) && isShortSingleLine(row.current)) {
    return <span className="text-slate-400 line-through decoration-slate-400">{row.previous}</span>;
  }
  if (row.current) {
    const seg = splitDiffSegments(row.previous, row.current);
    if (seg.prefix || seg.suffix) {
      return (
        <span className="text-slate-500">
          {seg.prefix}
      {seg.prevMid && (
        <span className="text-slate-400 line-through decoration-slate-400">
          {seg.prevMid}
        </span>
      )}
          {seg.suffix}
        </span>
      );
    }
  }
  return <span className="text-slate-500">{row.previous}</span>;
}

function renderCurrentValue(row: DiffComparisonRow): React.ReactNode {
  if (!row.current) {
    return <span className="text-slate-500">本版未载明</span>;
  }
  if (row.status === 'unchanged') {
    return <span className="text-slate-700">{row.current}</span>;
  }
  if (row.status === 'added') {
    return <span className="font-medium text-slate-900">{row.current}</span>;
  }
  if (row.previous && isShortSingleLine(row.previous) && isShortSingleLine(row.current)) {
    return <span className="font-semibold text-slate-950">{row.current}</span>;
  }
  if (row.previous) {
    const seg = splitDiffSegments(row.previous, row.current);
    if (seg.prefix || seg.suffix) {
      return (
        <span className="text-slate-800">
          {seg.prefix}
          {seg.curMid && <strong className="font-semibold text-slate-950">{seg.curMid}</strong>}
          {seg.suffix}
        </span>
      );
    }
  }
  return <span className="font-medium text-slate-950">{row.current}</span>;
}

/**
 * 精工深钢蓝三列印刷对照表（与「我方清单变更对照」视觉语言同源）：
 * - 宽屏：项目 | 原载 | → | 本版
 * - 窄屏：自动堆叠并补足「原载：」「本版：」明确前缀，杜绝无标签孤儿行
 * - 严守 docs/UI-COLORS.md：全灰阶 + 深钢蓝，绝不用红绿评价版本变化
 */
export function DiffComparisonTable({
  itemHeader = '项目',
  previousHeader,
  currentHeader,
  rows,
  emptyText = '与基准版一致，无实质变化',
}: {
  itemHeader?: string;
  previousHeader: string;
  currentHeader: string;
  rows: readonly DiffComparisonRow[];
  emptyText?: string;
}) {
  if (!rows.length) {
    return (
      <div className="px-3 py-4 text-center text-xs text-slate-500">
        {emptyText}
      </div>
    );
  }

  return (
    <div className="@container overflow-hidden rounded-md border border-slate-200 bg-white text-xs leading-5">
      <div className="hidden @md:grid @md:grid-cols-[116px_minmax(0,1fr)_20px_minmax(0,1fr)] items-center gap-x-2.5 border-b border-slate-200 bg-slate-50 px-3 py-1.5 text-xs font-medium text-slate-500">
        <span>{itemHeader}</span>
        <span>{previousHeader}</span>
        <span aria-hidden="true" className="text-center text-slate-400">→</span>
        <span className="text-slate-900">{currentHeader}</span>
      </div>
      <div className="divide-y divide-slate-100">
        {rows.map((row) => (
          <div
            key={row.key}
            className="grid grid-cols-1 @md:grid-cols-[116px_minmax(0,1fr)_20px_minmax(0,1fr)] items-start gap-x-2.5 gap-y-1 px-3 py-2"
          >
            <div className="flex flex-wrap items-center gap-1.5 text-slate-600">
              <span className="font-medium text-slate-800">{row.label}</span>
              {row.badge && (
                <span className="rounded bg-slate-100 px-1.5 py-0 text-xs font-normal text-slate-600">
                  {row.badge}
                </span>
              )}
            </div>
            <div className="min-w-0 whitespace-pre-wrap break-words tabular-nums">
              <span className="@md:hidden mr-1 text-slate-400">{previousHeader}：</span>
              {renderPreviousValue(row)}
              {row.previousMeta && <span className="ml-1.5">{row.previousMeta}</span>}
            </div>
            <div aria-hidden="true" className="hidden @md:block text-center text-slate-400 select-none">
              →
            </div>
            <div className="min-w-0 whitespace-pre-wrap break-words tabular-nums">
              <span className="@md:hidden mr-1 font-medium text-slate-600">{currentHeader}：</span>
              {renderCurrentValue(row)}
              {row.currentMeta && <span className="ml-1.5">{row.currentMeta}</span>}
              {row.note && (
                <div className="mt-1 text-xs text-slate-500">
                  {row.note}
                </div>
              )}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
