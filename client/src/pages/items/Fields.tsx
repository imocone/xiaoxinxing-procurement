import { SearchSelect } from '@client/src/components/SearchChoice';
import React, { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import {
  type FieldAlias,
  classOf,
  fieldNames,
  scalarValue,
  sectionOf,
  sections,
  isParagraph,
} from '@shared/requirements-grid';
import type { ProjectDto, ProjectItemDto } from '@shared/api.interface';
import { updateProject } from '@client/src/api/requirements';
import { Dialog, DialogContent, DialogTitle } from '@client/src/components/ui/dialog';
import { extractApiErrorMessage } from '@client/src/utils/format';

export function Fields({
  items,
  project,
  close,
  select,
}: {
  items: ProjectItemDto[];
  project: ProjectDto;
  close: () => void;
  select: (ids: string[]) => void;
}) {
  const groups = [...new Set(items.map((i) => classOf(i.tags)).filter(Boolean))];
  const [kind, setKind] = useState(groups[0] ?? '');
  const [section, sectionChange] = useState<FieldAlias['section']>('参数');
  const [name, setName] = useState('');
  const [other, choose] = useState('');
  const [unit, units] = useState('');
  const [min, lower] = useState(''),
    [max, upper] = useState('');
  const pairs = project.fieldAliases ?? [];
  const q = useQueryClient();
  const save = useMutation({
    mutationFn: (fieldAliases: FieldAlias[]) =>
      updateProject(project.id, { expectedLockVersion: project.lockVersion, fieldAliases }),
    onSuccess: async () => {
      await q.invalidateQueries({ queryKey: ['project', project.id] });
      choose('');
      toast.success('已更新本项目字段叫法');
    },
    onError: (e) => toast.error(extractApiErrorMessage(e, '保存失败')),
  });
  const fields = items
    .filter((i) => kind && classOf(i.tags) === kind && i.status === 'active')
    .flatMap((i) =>
      (i.currentRevision?.specs ?? [])
        .filter((s) => sectionOf(s) === section && !isParagraph(s) && !s.cells)
        .map((s) => ({ i, s })),
    );
  const terms = [...new Set(fields.map((x) => x.s.name))];
  const hits = fields.filter(({ s }) => fieldNames(s, kind, pairs).has(name));
  const options = [...new Set(hits.flatMap((x) => (x.s.unit ? [x.s.unit] : [])))];
  const filtered = hits.filter(({ s }) => {
    const n = scalarValue(s, unit);
    return (!min && !max) || (n != null && (!min || n >= Number(min)) && (!max || n <= Number(max)));
  });
  const clear = () => {
    setName('');
    choose('');
    units('');
    lower('');
    upper('');
  };
  return (
    <Dialog open onOpenChange={close}>
      <DialogContent className="max-h-[85vh] overflow-auto sm:max-w-3xl text-sm [&_select]:border [&_select]:p-2 [&_input]:border [&_input]:p-2 [&_button]:text-zinc-600 [&_button:hover]:text-zinc-950 [&_button:hover]:underline">
        <DialogTitle>按字段查设备</DialogTitle>
        <p>只在本项目同一设备分类、同一栏内合并叫法。原名、原值和来源保留。</p>
        {!groups.length ? (
          <p>请先在编辑清单中填写设备分类，同一类可批量填写。</p>
        ) : (
          <>
            <div className="flex flex-wrap gap-2">
              <SearchSelect
                aria-label="分类"
                value={kind}
                onValueChange={(next) => {
                  setKind(next);
                  clear();
                }}
              >
                {groups.map((c) => (
                  <option key={c}>{c}</option>
                ))}
              </SearchSelect>
              <SearchSelect
                aria-label="技术栏"
                value={section}
                onValueChange={(next) => {
                  sectionChange(next as FieldAlias['section']);
                  clear();
                }}
              >
                {sections.map((c) => (
                  <option key={c}>{c}</option>
                ))}
              </SearchSelect>
              <SearchSelect
                aria-label="字段名"
                value={name}
                onValueChange={(next) => {
                  clear();
                  setName(next);
                }}
              >
                <option value="">选择字段</option>
                {terms.map((c) => (
                  <option key={c}>{c}</option>
                ))}
              </SearchSelect>
              <SearchSelect aria-label="同义字段" value={other} onValueChange={(next) => choose(next)}>
                <option value="">其他叫法</option>
                {terms
                  .filter((c) => c !== name)
                  .map((c) => (
                    <option key={c}>{c}</option>
                  ))}
              </SearchSelect>
              <button
                disabled={!name || !other || save.isPending}
                onClick={() => save.mutate([...pairs, { left: name, right: other, section, kind }])}
              >
                视为同一项
              </button>
            </div>
            {pairs
              .filter((a) => a.kind === kind && a.section === section)
              .map((a) => (
                <div key={JSON.stringify(a)}>
                  {a.left} ＝ {a.right}　
                  <button disabled={save.isPending} onClick={() => save.mutate(pairs.filter((p) => p !== a))}>
                    撤销合并
                  </button>
                </div>
              ))}
            {!fields.length ? (
              <p>这个分类在本栏还没有自定义字段。</p>
            ) : (
              name && (
                <>
                  <div className="flex flex-wrap items-center gap-2">
                    <SearchSelect
                      aria-label="比较单位"
                      value={unit}
                      onValueChange={(next) => {
                        units(next);
                        lower('');
                        upper('');
                      }}
                    >
                      <option value="">全部原值</option>
                      {options.map((u) => (
                        <option key={u}>{u}</option>
                      ))}
                    </SearchSelect>
                    <input
                      type="number"
                      className="w-28"
                      disabled={!unit}
                      placeholder="最小值"
                      value={min}
                      onChange={(e) => lower(e.target.value)}
                    />
                    <input
                      type="number"
                      className="w-28"
                      disabled={!unit}
                      placeholder="最大值"
                      value={max}
                      onChange={(e) => upper(e.target.value)}
                    />
                    <button
                      disabled={!filtered.length}
                      onClick={() => {
                        select(filtered.map((x) => x.i.id));
                        close();
                      }}
                    >
                      勾选匹配设备
                    </button>
                  </div>
                  {unit && (
                    <p>
                      {hits.filter(({ s }) => scalarValue(s, unit) === null).length}{' '}
                      项单位不同、含附加说明或非确定数值，不参与数值筛选。
                    </p>
                  )}
                  <table className="text-left [&_td]:py-2">
                    <thead>
                      <tr>
                        <th>设备</th>
                        <th>原字段</th>
                        <th>{name}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {filtered.map(({ i, s }, k) => (
                        <tr key={k}>
                          <td>
                            {i.itemCode} {i.currentRevision?.name}
                          </td>
                          <td>{s.name}</td>
                          <td>
                            {s.value} {s.unit} {s.note}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </>
              )
            )}
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
