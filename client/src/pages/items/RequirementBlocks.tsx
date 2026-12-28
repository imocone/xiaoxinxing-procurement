import { SearchChoice } from '@client/src/components/SearchChoice';
import React from 'react';
import {
  REQUIREMENT_SECTION_LABELS,
  type ItemSpecParam,
  type RequirementSection,
} from '@shared/api.interface';
import {
  asTable,
  block,
  describe,
  isParagraph,
  parseGrid,
  pasteAt,
  pastedBlocks,
  sectionOf,
  sections,
} from '@shared/requirements-grid';

export function RequirementRead({ entries, search = '' }: { entries: ItemSpecParam[]; search?: string }) {
  function highlight(value?: string | null) {
    if (!search || !value) return value;
    const start = value.toLowerCase().indexOf(search);
    return start < 0 ? (
      value
    ) : (
      <>
        {value.slice(0, start)}
        <mark>{value.slice(start, start + search.length)}</mark>
        {value.slice(start + search.length)}
      </>
    );
  }
  return (
    <div className="req-read">
      {entries.map((s, i) =>
        s.cells?.length ? (
          <div key={i} className="overflow-auto">
            <strong>{highlight(s.name)}</strong>
            <table>
              <tbody>
                {s.cells.map((row, r) => (
                  <tr key={r}>
                    {row.map((c, j) => (
                      <td key={j}>{highlight(c)}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
            {s.unit} {s.note}
          </div>
        ) : isParagraph(s) ? (
          <div key={i} className="whitespace-pre-wrap">
            {highlight(describe(s))}
          </div>
        ) : (
          <span key={i} className="eq-property">
            <span>{highlight(s.name)}</span>
            <strong>
              {highlight(s.value)} {highlight(s.unit)}
            </strong>
            {s.note && <span>{highlight(s.note)}</span>}
          </span>
        ),
      )}
    </div>
  );
}

export function RequirementBlocks({
  specs,
  conditions,
  onChange,
  names,
  labels,
}: {
  labels?: Record<RequirementSection, string>;
  specs: ItemSpecParam[];
  conditions: string;
  names: string[];
  onChange: (s: ItemSpecParam[], conditions: string) => void;
}) {
  const update = (i: number, ...next: ItemSpecParam[]) =>
    onChange([...specs.slice(0, i), ...next, ...specs.slice(i + 1)], conditions);
  const patch = (i: number, change: Partial<ItemSpecParam>) => update(i, { ...specs[i], ...change });
  const add = (...rows: ItemSpecParam[]) => onChange([...specs, ...rows], conditions);
  function paste(e: React.ClipboardEvent, section: RequirementSection, idx?: number) {
    const raw = e.clipboardData.getData('text/plain');
    if (!raw.includes('\t')) return;
    e.preventDefault();
    const blocks = pastedBlocks(section, parseGrid(raw));
    if (idx != null && !specs[idx].value && !specs[idx].name.trim()) update(idx, ...blocks);
    else add(...blocks);
  }
  return (
    <div className="req-edit">
      {sections.map((section) => {
        const entries = specs.map((s, i) => ({ s, i })).filter(({ s }) => sectionOf(s) === section);
        return (
          <section key={section}>
            <header>
              <strong>
                {labels?.[section] ?? REQUIREMENT_SECTION_LABELS[section]}
              </strong>
              <button onClick={() => add(block(section, 'text'))}>＋ 文字</button>
              <button onClick={() => add(block(section, 'field'))}>＋ 字段</button>
              <button
                onClick={() =>
                  add(
                    asTable(section, [
                      ['', '', ''],
                      ['', '', ''],
                    ]),
                  )
                }
              >
                ＋ 表格
              </button>
            </header>
            {section === '工况' && (
              <textarea
                aria-label="工况原文"
                rows={conditions ? 3 : 1}
                placeholder="输入工况，或从 Excel 粘贴"
                value={conditions}
                onChange={(e) => onChange(specs, e.target.value)}
                onPaste={(e) => paste(e, section)}
              />
            )}
            {(section !== '工况' && !entries.length
              ? [{ s: block(section, 'text'), i: specs.length }]
              : entries
            ).map(({ s, i }) => {
              const placeholderRow = i === specs.length;
              const cells = s.cells;
              const set = (grid: string[][]) => update(i, asTable(section, grid, s));
              const input = (key: 'name' | 'unit' | 'note' | 'value', placeholder: string) =>
                key === 'name' ? (
                  <SearchChoice
                    input={{ placeholder, onPaste: (e) => paste(e, section, i) }}
                    label={section + placeholder}
                    options={names.filter(Boolean).map((value) => ({ value, label: value }))}
                    value={s.name}
                    onValueChange={(value) => patch(i, { name: value })}
                  />
                ) : (
                  <input
                    aria-label={section + placeholder}
                    value={s[key] ?? ''}
                    placeholder={placeholder}
                    onChange={(e) => patch(i, { [key]: e.target.value })}
                    onPaste={(e) => paste(e, section, placeholderRow ? undefined : i)}
                  />
                );
              return (
                <div key={i} className="req-block" data-spec={i}>
                  {cells?.length ? (
                    <div className="min-w-0 flex-1">
                      <div className="flex gap-1">
                        {input('name', '表名')}
                        <button onClick={() => set([...cells, cells[0].map(() => '')])}>＋ 行</button>
                        <button onClick={() => set(cells.map((row) => [...row, '']))}>＋ 列</button>
                      </div>
                      <div className="overflow-auto">
                        <table>
                          <thead>
                            <tr>
                              {cells[0].map((_, c) => (
                                <th key={c}>
                                  <details className="sheet-column-menu">
                                    <summary aria-label={'第 ' + (c + 1) + ' 列操作'}>第 {c + 1} 列</summary>
                                    <button
                                      disabled={cells[0].length === 1}
                                      onClick={(e) => {
                                        e.currentTarget.closest('details')?.removeAttribute('open');
                                        set(cells.map((row) => row.filter((_, j) => j !== c)));
                                      }}
                                    >
                                      删除第 {c + 1} 列
                                    </button>
                                  </details>
                                </th>
                              ))}
                              <th />
                            </tr>
                          </thead>
                          <tbody>
                            {cells.map((row, r) => (
                              <tr key={r}>
                                {row.map((value, c) => (
                                  <td key={c}>
                                    <textarea
                                      aria-label={section + '表第' + (r + 1) + '行第' + (c + 1) + '列'}
                                      rows={Math.max(1, value.split('\n').length)}
                                      value={value}
                                      onChange={(e) => set(pasteAt(cells, [[e.target.value]], r, c))}
                                      onPaste={(e) => {
                                        const raw = e.clipboardData.getData('text/plain');
                                        if (/[\t\n]/.test(raw)) {
                                          e.preventDefault();
                                          set(pasteAt(cells, parseGrid(raw), r, c));
                                        }
                                      }}
                                      onKeyDown={(e) => {
                                        if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                                          e.preventDefault();
                                          const table = e.currentTarget.closest('table');
                                          if (r === cells.length - 1) set([...cells, row.map(() => '')]);
                                          requestAnimationFrame(() =>
                                            table?.tBodies[0].rows[r + 1]?.cells[c]
                                              .querySelector('textarea')
                                              ?.focus(),
                                          );
                                        }
                                      }}
                                    />
                                  </td>
                                ))}
                                <td>
                                  <button
                                    disabled={cells.length === 1}
                                    onClick={() => set(cells.filter((_, j) => j !== r))}
                                  >
                                    删行
                                  </button>
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    </div>
                  ) : isParagraph(s) ? (
                    <div className="flex-1">
                      <textarea
                        aria-label={section + (placeholderRow ? '原文' : '文字')}
                        value={s.value}
                        rows={placeholderRow ? 1 : Math.min(7, Math.max(2, s.value.split('\n').length))}
                        placeholder="输入文字，或粘贴表格"
                        onChange={(e) => update(i, { ...s, value: e.target.value })}
                        onPaste={(e) => paste(e, section, placeholderRow ? undefined : i)}
                      />
                      {(s.note || s.unit) && (
                        <div className="flex">
                          {input('unit', '单位')}
                          {input('note', '说明')}
                        </div>
                      )}
                    </div>
                  ) : (
                    <div className="req-field">
                      {input('name', '字段名')}
                      {input('value', '内容')}
                      {input('unit', '单位')}
                      {input('note', '说明')}
                    </div>
                  )}
                  {!placeholderRow && (
                    <button aria-label={'删除' + section + '第' + (i + 1) + '块'} onClick={() => update(i)}>
                      ×
                    </button>
                  )}
                </div>
              );
            })}
          </section>
        );
      })}
    </div>
  );
}
