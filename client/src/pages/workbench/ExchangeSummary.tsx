import React from 'react';
import { formatRevisionBadge, formatVersionTag } from '@shared/version-format';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@client/src/components/ui/dropdown-menu';
import { Popover, PopoverContent, PopoverTrigger } from '@client/src/components/ui/popover';
import { exchangeMeta } from './exchange-presentation';
import type { LiveQuoteContext } from './useQuoteContext';

export function ExchangeSummary({
  context,
  canViewPrice,
}: {
  context: LiveQuoteContext;
  canViewPrice: boolean;
}) {
  const meta = exchangeMeta(context, canViewPrice);
  if (!meta) return null;
  const { title, time, note } = meta;
  return (
    <div className="flex shrink-0 items-center gap-2 overflow-hidden whitespace-nowrap border-b border-slate-100 bg-slate-50/80 px-4 py-1.5 text-xs text-slate-600">
      <span className="shrink-0 font-medium text-slate-800">{title}</span>
      {time && (
        <>
          <span className="shrink-0 text-slate-300">·</span>
          <span className="shrink-0 tabular-nums">{time}</span>
        </>
      )}
      {note && (
        <>
          <span className="shrink-0 text-slate-300">·</span>
          <Popover>
            <PopoverTrigger asChild>
              <button
                type="button"
                title={note}
                className="min-w-0 truncate text-left hover:text-slate-900 hover:underline"
              >
                {note.length <= 42
                  ? note
                  : (note.match(/^.{6,40}?[，。；（(]/)?.[0].slice(0, -1).trimEnd() ||
                      note.slice(0, 38).trimEnd() + '…') + ' ▾'}
              </button>
            </PopoverTrigger>
            <PopoverContent
              align="start"
              className="max-h-64 overflow-y-auto break-words p-3 text-xs leading-5"
            >
              {note}
            </PopoverContent>
          </Popover>
        </>
      )}
    </div>
  );
}

export function RevisionHistory({
  context: c,
  onVersion,
}: {
  context: LiveQuoteContext;
  onVersion: (id: string) => void;
}) {
  const version = c.viewingVersion;
  if (!version || version.entryRevision <= 1) return null;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          title={formatRevisionBadge(version.entryRevision)}
          className="shrink-0 text-xs text-slate-400 hover:text-slate-700 hover:underline"
        >
          更正记录
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="max-w-sm">
        {c.entryRevisions.map((r) => (
          <DropdownMenuItem
            key={r.id}
            className="break-words text-xs"
            onSelect={() => onVersion(r.id)}
          >
            {formatRevisionBadge(r.entryRevision)} · {r.createdAt.slice(0, 10)} ·{' '}
            {r.recordChangeNote || '查看该次录入'}
          </DropdownMenuItem>
        ))}
        {c.externalVersion && (
          <DropdownMenuItem className="text-xs" onSelect={() => onVersion(c.externalVersion!.id)}>
            查看 {formatVersionTag(c.externalVersion)} 首次录入
          </DropdownMenuItem>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
