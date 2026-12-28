import React, { useState } from 'react';
import type { DocumentDto } from '@shared/api.interface';
import { Input } from '@client/src/components/ui/input';
import { matchesName } from '@client/src/utils/name-search';

export function QuoteFiles({
  groups,
  onPreview,
  searchable = true,
}: {
  groups: { name: string; docs: DocumentDto[] }[];
  onPreview: (id: string) => void;
  searchable?: boolean;
}) {
  const [query, setQuery] = useState('');
  const visible = groups
    .map((g) => ({
      ...g,
      docs: g.docs.filter((d) => matchesName(query, d.fileName)),
    }))
    .filter((g) => g.docs.length);
  return (
    <div className="max-w-4xl space-y-4 text-xs">
      {searchable && groups.length > 0 && (
        <Input
          className="h-7 max-w-sm bg-slate-50/60 text-xs"
          placeholder="搜文件名或拼音首字母"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
      )}
      {!visible.length && (
        <p className="text-slate-500">{query ? '没有匹配的文件' : '暂无可查看的文件'}</p>
      )}
      {visible.map(({ name, docs }) => (
        <section key={name} className="space-y-1.5">
          <h3 className="font-semibold text-slate-800">
            {name}（{docs.length} 份）
          </h3>
          <div className="divide-y divide-slate-100 overflow-hidden rounded-xl border border-slate-200">
            {docs.map((d) => (
              <button
                key={d.id}
                type="button"
                title={d.fileName}
                onClick={() => onPreview(d.id)}
                className="flex w-full items-center gap-2 px-3.5 py-2 text-left hover:bg-slate-50"
              >
                {d.fileExt && (
                  <span className="shrink-0 rounded bg-slate-100 px-1.5 uppercase text-slate-600">
                    {d.fileExt}
                  </span>
                )}
                <span className="min-w-0 truncate text-slate-800">{d.fileName}</span>
                <span className="ml-auto shrink-0 text-blue-700">预览 / 下载</span>
              </button>
            ))}
          </div>
        </section>
      ))}
    </div>
  );
}
