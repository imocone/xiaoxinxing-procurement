import { SearchSelect, SearchChoice } from '@client/src/components/SearchChoice';
import React, { useMemo, useRef, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { draftWriter, type Session } from './sheet-drafts';
import { matchesName } from '@client/src/utils/name-search';
import { toast } from 'sonner';
import { extractApiErrorMessage, generateIdempotencyKey } from '@client/src/utils/format';
import { saveSheet } from '@client/src/api/requirements';
import type { ProjectItemDto } from '@shared/api.interface';
import { autoCode, parseGrid, sectionOf, sections } from '@shared/requirements-grid';
import {
  rowOf,
  pasteRows,
  mergeImport,
  headers,
  gridKeys,
  fieldTitle,
  metadataOnly,
  sheetIssues,
  type SheetIssue,
  diffRow,
  changes,
  sheetView,
  type Row,
  type Key,
} from './sheet';
import { RequirementBlocks } from './RequirementBlocks';

export function SheetEditor({
  session,
  items,
  projectId,
  storageKey,
  close,
}: {
  session: Session;
  items: ProjectItemDto[];
  projectId: string;
  storageKey: string;
  close: (affected?: string[]) => void;
}) {
  const [rows, setRows] = useState(session.rows);
  const [index, setIndex] = useState(0);
  const [more, setMore] = useState(session.rows.some((r) => !!r.review));
  const [filterChanges, setOnlyDiff] = useState(false);
  const [filter, setFilter] = useState('');
  const [pinned, setPinned] = useState<number | null>(null);
  const [batchMode, setBatchMode] = useState(false);
  const [targets, setTargets] = useState(new Set<number>());
  const [preview, setPreview] = useState<{
    next: Row[];
    title: string;
    labels: string[];
    batch?: boolean;
  } | null>(null);
  const [errors, setErrors] = useState<SheetIssue[]>([]);
  const [writer] = useState(() =>
    draftWriter(localStorage, storageKey, session, generateIdempotencyKey('window')),
  );
  const [status, setStatus] = useState(session.draftKey ? '草稿已存 · 本机' : '');
  const [conflict, setConflict] = useState(false);
  React.useEffect(() => {
    const sync = () => setConflict(!writer.current() || writer.other());
    sync();
    window.addEventListener('storage', sync);
    return () => window.removeEventListener('storage', sync);
  }, [writer]);
  const [category, setCategory] = useState('');
  const [pending, setPending] = useState(false);
  const client = useQueryClient();
  const before = useRef<Row[][]>([]),
    after = useRef<Row[][]>([]);
  const key = useRef(session.key);
  const grid = useRef<HTMLDivElement>(null);
  const names = useMemo(
    () => Array.from(new Set(items.flatMap((i) => i.currentRevision?.specs.map((s) => s.name) ?? []))),
    [items],
  );
  const bases = useMemo(() => new Map(items.map((i) => [i.id, rowOf(i, items)])), [items]);
  const { diffs, editing, multiple, canFilter, onlyDiff, selectedCount, summary } = sheetView(
    rows,
    bases,
    filterChanges,
  );
  const matches = (i: number) =>
    !filter.trim() ||
    matchesName(filter, rows[i].itemCode, rows[i].name, rows[i].categoryPath, rows[i].parentCode);
  const visible = rows
    .map((_, i) => i)
    .filter((i) => i === pinned || (matches(i) && (!onlyDiff || rows[i].review || diffs[i].length)));
  const showSelection = multiple || !rows[0]?.included;
  const [attrs, setAttrs] = useState(() => new Set(session.rows.length === 1 ? [0] : ([] as number[])));
  const lastEdit = useRef<Element | null>(null);
  const importing = !!session.info;
  const title = importing ? session.title : !editing ? '新增设备' : multiple ? '编辑清单' : '修订设备';
  const unresolved = rows.filter((r) => !!r.review);
  const [opened, setOpened] = useState(
    () => new Set(session.rows.length === 1 ? session.rows.map((_, i) => i) : []),
  );
  const saveable = visible.filter((i) => !rows[i].review);
  const allOpen = visible.length > 0 && visible.every((i) => opened.has(i));
  function expand(i: number) {
    setOpened((old) => new Set(old).add(i));
  }
  const pendingFocus = useRef<{ i: number; k: Key | 'specs' } | null>(
    !session.rows[0]?.id && !session.draftKey && !importing ? { i: 0, k: 'name' } : null,
  );
  React.useLayoutEffect(() => {
    const dest = pendingFocus.current;
    if (!dest) return;
    pendingFocus.current = null;
    focus(dest.i, dest.k);
  });
  function clearFilter() {
    setOnlyDiff(false);
    setFilter('');
    setPinned(null);
  }
  function addRow(k: Key = 'name') {
    commit([...rows, rowOf()]);
    clearFilter();
    setIndex(rows.length);
    if (!more && gridKeys.indexOf(k) >= 6) setAttrs((old) => new Set(old).add(rows.length));
    pendingFocus.current = { i: rows.length, k };
  }
  function remove(i: number) {
    const r = rows[i];
    if (r.id || r.review) return;
    if (r.itemCode && rows.some((x, j) => i !== j && x.parentCode === r.itemCode)) {
      toast.error('请先解除配套设备的主项关联');
      return;
    }
    commit(rows.filter((_, j) => j !== i));
    setPinned(null);
    setIndex(Math.max(0, i - 1));
  }
  function commit(next: Row[], history = true, typing = false) {
    const active = typing ? document.activeElement : null;
    if (history) {
      if (!active || active !== lastEdit.current) before.current = [...before.current.slice(-49), rows];
      after.current = [];
    }
    lastEdit.current = active;
    if (next.length !== rows.length) {
      setTargets(new Set());
      if (next.length < rows.length || !history) {
        setOpened(new Set(next.length === 1 ? [0] : []));
        setAttrs(new Set(next.length === 1 ? [0] : []));
      }
      if (next.length <= 1) setBatchMode(false);
    }
    key.current = generateIdempotencyKey('sheet');
    setRows(next);
    setErrors([]);
    setPreview(null);
    setPending(false);
    if (index >= next.length) setIndex(0);
    try {
      const dirty = writer.write(next, bases, key.current);
      setStatus(dirty ? '草稿已存 · 本机' : '');
    } catch {
      setStatus('未能保存本机草稿，请勿关闭');
    }
  }
  function update(i: number, x: Partial<Row>, typing = false) {
    commit(
      rows.map((r, j) => (i === j ? { ...r, ...x } : r)),
      true,
      typing,
    );
  }
  function undo(forward = false) {
    if (save.isPending || preview) return;
    const next = (forward ? after : before).current.pop();
    if (next) {
      (forward ? before : after).current.push(rows);
      commit(next, false);
      if (next.length !== rows.length) clearFilter();
    }
  }
  function focus(i: number, k: Key | 'specs') {
    const field =
      k === 'specs'
        ? grid.current?.querySelector<HTMLElement>(
            '#sheet-group-' + i + ' .req-block input[placeholder="字段名"]:placeholder-shown',
          )
        : grid.current?.querySelector<HTMLElement>('[data-cell="' + i + '-' + k + '"]');
    field?.focus({ preventScroll: true });
    field?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }
  function jump(issue: SheetIssue) {
    clearFilter();
    if (issue.field === 'specs') expand(issue.index);
    else if (!more && gridKeys.indexOf(issue.field) >= 6) setAttrs((old) => new Set(old).add(issue.index));
    pendingFocus.current = { i: issue.index, k: issue.field };
    setIndex(issue.index);
  }
  function submit() {
    const issues = sheetIssues(rows, items);
    setErrors(issues);
    if (issues.length) {
      jump(issues[0]);
      return;
    }
    if (!writer.current()) {
      commit([...rows], false);
      setConflict(true);
      toast.warning('其他窗口已处理这份草稿，本窗口已另存，请核对后再保存');
      return;
    }
    save.mutate();
  }
  function moveDown(e: React.KeyboardEvent, i: number, k: Key) {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    const cols = gridKeys.slice(0, more || attrs.has(i) ? 11 : 6);
    const at = cols.indexOf(k);
    const line = e.currentTarget as HTMLTextAreaElement;
    if (
      e.key === 'Tab' ||
      ((e.key === 'ArrowLeft' || e.key === 'ArrowRight') &&
        line.selectionStart === line.selectionEnd &&
        (e.key === 'ArrowLeft' ? line.selectionStart === 0 : line.selectionEnd === line.value.length))
    ) {
      const dir = e.shiftKey || e.key === 'ArrowLeft' ? -1 : 1;
      const dest = cols[at + dir];
      if (dest) {
        e.preventDefault();
        focus(i, dest);
        return;
      }
      const other = visible[visible.indexOf(i) + dir];
      if (other != null && !rows[other].review) {
        e.preventDefault();
        focus(other, dir > 0 ? 'itemCode' : more || attrs.has(other) ? 'remark' : 'categoryPath');
      }
      return;
    }
    if (e.shiftKey || !['Enter', 'ArrowUp', 'ArrowDown'].includes(e.key)) return;
    if (e.key !== 'Enter' && line.value.includes('\n')) return;
    e.preventDefault();
    const next =
      e.key === 'ArrowUp'
        ? visible
            .slice(0, visible.indexOf(i))
            .reverse()
            .find((j) => !rows[j].review)
        : visible.find((j) => j > i && !rows[j].review);
    if (next === undefined) {
      if (e.key === 'Enter' && !onlyDiff && !filter) addRow(k);
    } else if (gridKeys.indexOf(k) >= 6 && !more && !attrs.has(next)) {
      pendingFocus.current = { i: next, k };
      setAttrs((old) => new Set(old).add(next));
    } else focus(next, k);
  }
  const rowLabel = (i: number) =>
    '第 ' + (i + 1) + ' 行 · ' + (rows[i]?.itemCode || '新编号') + ' ' + (rows[i]?.name || '');
  function paste(e: React.ClipboardEvent, i: number, k: Key) {
    const text = e.clipboardData.getData('text/plain');
    if (!/[\t\r\n]/.test(text)) return;
    const data = parseGrid(text);
    e.preventDefault();
    const headed = data[0]?.some((x) => x.trim() === headers.name);
    const single = data.length === 1 && data[0].length === 1;
    if (
      single ||
      (!headed &&
        !text.includes('\t') &&
        (k === 'modelSpec' || k === 'remark' || (rows[i].id && k === 'name')))
    ) {
      const el = e.currentTarget as HTMLTextAreaElement;
      const value = single ? data[0][0] : text.replace(/\r\n?/g, '\n').replace(/\n$/, '');
      if (single && !value) return;
      if (single && ['quantityRaw', 'power', 'total'].includes(k)) {
        update(i, { [k]: value });
        return;
      }
      const at = el.selectionStart ?? 0;
      const next = rows[i][k].slice(0, at) + value + rows[i][k].slice(el.selectionEnd ?? 0);
      update(i, { [k]: next });
      requestAnimationFrame(() => el.setSelectionRange(at + value.length, at + value.length));
      return;
    }
    if ((onlyDiff || filter.trim()) && data.length - (headed ? 1 : 0) > 1) {
      toast.error('请先清除筛选再粘贴多行');
      return;
    }
    try {
      const next = pasteRows(rows, i, k, data);
      const changed = next.flatMap((r, j) =>
        r !== rows[j] && diffRow(r, rows[j] ?? rowOf()).length ? [j] : [],
      );
      if (!changed.length) return;
      const labels = changed.map(
        (j) => rowLabel(j) + ' · ' + diffRow(next[j], rows[j] ?? rowOf()).join('、'),
      );
      if (changed.some((j) => rows[j]?.id || (rows[j] && diffs[j].length)) && (headed || data.length > 1)) {
        setPreview({ next, title: '粘贴到 ' + changed.length + ' 行，空格保留原值', labels });
      } else commit(next);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '请核对表头');
    }
  }
  const save = useMutation({
    mutationFn: () => saveSheet(projectId, changes(rows, items), key.current),
    retry: false,
    onSuccess: async (result) => {
      const remaining = rows.filter((r, i) => r.review || (!r.included && diffs[i].length));
      let continued = false;
      if (remaining.length) {
        try {
          writer.write(remaining, bases, generateIdempotencyKey('sheet'));
          continued = true;
        } catch {
          toast.warning('所选设备已保存，本机草稿未能更新，请核对后再提交');
        }
      } else writer.write([], bases, key.current);
      await Promise.all(
        [
          'items',
          'overview',
          'item-revisions',
          'comparison-eval-union',
          'workbench-tree',
          'invitation-workspace',
        ].map((name) => client.invalidateQueries({ queryKey: [name, projectId] })),
      );
      toast.success(
        '已保存 ' +
          result.saved.length +
          ' 项设备' +
          (continued ? '，另有 ' + remaining.length + ' 行留在草稿' : ''),
        { position: 'bottom-left' },
      );
      close(result.affected);
    },
    onError: (err) => toast.error(extractApiErrorMessage(err, '保存失败，草稿仍保留')),
  });
  const categories = [...new Set([...bases.values(), ...rows].map((r) => r.kind).filter(Boolean))].map(
    (value) => ({ value, label: value }),
  );
  const parentOptions = useMemo(() => {
    const edited = new Set(rows.map((r) => r.id));
    const used = new Set([...items.map((r) => r.itemCode), ...rows.map((r) => r.itemCode.trim())]);
    return [
      ...rows.flatMap((r, j) => {
        if (r.review || r.parentCode || (!r.included && !r.id) || (!r.name.trim() && !r.itemCode.trim()))
          return [];
        const code = r.included ? r.itemCode.trim() : items.find((x) => x.id === r.id)?.itemCode;
        if (!code && r.id) return [];
        const value = code || autoCode(used);
        return [
          {
            value,
            label: '第 ' + (j + 1) + ' 行 · ' + r.name + ' · ' + value + (code ? '' : '（自动编号）'),
            row: j,
            auto: !code,
          },
        ];
      }),
      ...items
        .filter((x) => !x.parentId && !edited.has(x.id))
        .map((x) => ({
          value: x.itemCode,
          label: x.itemCode + ' ' + (x.currentRevision?.name ?? ''),
          row: -1,
          auto: false,
        })),
    ];
  }, [items, rows]);
  function cell(i: number, k: Key) {
    const r = rows[i];
    const label = headers[k] + ' 第' + (i + 1) + '行';
    const common = {
      'data-cell': i + '-' + k,
      'aria-invalid': errors.some((x) => x.index === i && x.field === k),
      onFocus: () => {
        setIndex(i);
        setPinned(i);
      },
      onPaste: (e: React.ClipboardEvent) => paste(e, i, k),
      onKeyDown: (e: React.KeyboardEvent) => moveDown(e, i, k),
    };
    if (k === 'kind' || k === 'parentCode') {
      const options = k === 'kind' ? categories : parentOptions.filter((o) => o.row !== i);
      const renamed =
        k === 'parentCode' &&
        r[k] &&
        rows.some(
          (row) =>
            row.included &&
            row.id &&
            !row.parentCode &&
            bases.get(row.id)?.itemCode === r[k] &&
            row.itemCode.trim(),
        );
      const invalid = k === 'parentCode' && r[k] && !renamed && !options.some((o) => o.value === r[k]);
      return (
        <>
          <SearchChoice
            label={label}
            value={r[k]}
            disabled={!!r.review}
            options={options}
            explicitChoice
            input={{ ...common, placeholder: k === 'kind' ? '选择或输入' : '搜主机或填编号' }}
            onPick={(value) => {
              const parent =
                k === 'parentCode' && parentOptions.find((o) => o.value === value && o.auto && o.row !== i);
              if (parent)
                commit(
                  rows.map((x, j) =>
                    j === i ? { ...x, parentCode: value } : j === parent.row ? { ...x, itemCode: value } : x,
                  ),
                );
              else update(i, { [k]: value });
            }}
            onValueChange={(v) => update(i, { [k]: v }, true)}
          />
          {invalid && <span className="sheet-unmatched">未匹配主项</span>}
        </>
      );
    }
    return (
      <textarea
        {...common}
        rows={1}
        value={r[k]}
        disabled={!!r.review}
        aria-label={label}
        placeholder={!r.id ? (k === 'name' ? '必填' : k === 'itemCode' ? '自动编号' : undefined) : undefined}
        onChange={(e) => update(i, { [k]: e.target.value }, true)}
      />
    );
  }
  const picked = saveable.filter((i) => targets.has(i));
  const columns = gridKeys.slice(2, more ? gridKeys.length : 6);
  const colSpan = columns.length + (editing ? 4 : 3);
  function toggleAttrs(i: number) {
    setAttrs((old) => {
      const next = new Set(old);
      if (next.has(i)) next.delete(i);
      else next.add(i);
      return next;
    });
  }
  function resetBatch() {
    setTargets(new Set());
    setBatchMode(false);
    setCategory('');
  }
  return (
    <div
      className="sheet-edit"
      ref={grid}
      onBlurCapture={(e) => {
        lastEdit.current = null;
        const oldRow = e.target.closest('tbody[data-row]');
        const next = e.relatedTarget instanceof Element ? e.relatedTarget.closest('tbody[data-row]') : null;
        if (oldRow && oldRow !== next) setPinned(null);
      }}
      onKeyDown={(e) => {
        if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z') {
          e.preventDefault();
          undo(e.shiftKey);
        }
      }}
    >
      <header>
        <strong>{title}</strong>
        {summary && <span className="sheet-count">{summary}</span>}
        <span role="status">{status}</span>
        <div className="flex-1" />
        <button disabled={save.isPending || !before.current.length} onClick={() => undo()}>
          撤销
        </button>
        <button disabled={save.isPending || !after.current.length} onClick={() => undo(true)}>
          重做
        </button>
        <button disabled={save.isPending} onClick={() => close()}>
          返回清单
        </button>
        {status && (
          <button
            disabled={save.isPending}
            onClick={() => {
              if (!pending) {
                setPending(true);
                return;
              }
              writer.write([], bases, key.current);
              close();
            }}
          >
            {pending ? '确认丢弃' : '丢弃草稿'}
          </button>
        )}
        <button
          className="primary"
          disabled={batchMode || !!preview || !selectedCount || save.isPending}
          onClick={submit}
        >
          {save.isPending ? '保存中…' : importing ? '保存导入' : editing ? '保存清单' : '保存设备'}
        </button>
      </header>
      {conflict && (
        <div className="sheet-message">
          其他窗口有草稿或已处理这份草稿。本窗口的改动单独保留，保存前请核对。
        </div>
      )}
      {!!errors.length && (
        <div className="sheet-message" role="alert">
          {errors.map((x) => (
            <button key={x.index + x.field} onClick={() => jump(x)}>
              {x.message} ›
            </button>
          ))}
        </div>
      )}
      {preview && (
        <section className="sheet-preview" aria-label="核对改动">
          <header>
            <strong>{preview.title}</strong>
            <button onClick={() => setPreview(null)}>取消</button>
            <button
              className="primary"
              onClick={() => {
                commit(preview.next);
                if (preview.batch) resetBatch();
              }}
            >
              确认应用
            </button>
          </header>
          <ul>
            {preview.labels.map((label) => (
              <li key={label}>{label}</li>
            ))}
          </ul>
        </section>
      )}
      <fieldset disabled={save.isPending || !!preview}>
        <div className="sheet-tools" data-multiple={multiple}>
          <button className="sheet-add" onClick={() => addRow()}>
            ＋ 加一行
          </button>
          {multiple && (
            <input
              type="search"
              placeholder="编号 / 名称 / 工段"
              aria-label="查找设备"
              value={filter}
              onChange={(e) => {
                setFilter(e.target.value);
                setPinned(null);
                setTargets(new Set());
              }}
            />
          )}
          <button disabled={!visible.length} onClick={() => setOpened(new Set(allOpen ? [] : visible))}>
            {allOpen ? (multiple ? '收起全部资料' : '收起资料') : multiple ? '展开全部资料' : '展开资料'}
          </button>
          {multiple && (
            <button
              aria-label={more ? '常用列' : '全部列'}
              aria-pressed={more}
              onClick={() => {
                setMore(!more);
                setAttrs(new Set());
              }}
            >
              {more ? '常用列' : '全部列'}
            </button>
          )}
          {canFilter && (
            <label>
              <input
                type="checkbox"
                checked={onlyDiff}
                onChange={(e) => {
                  setOnlyDiff(e.target.checked);
                  setPinned(null);
                  setTargets(new Set());
                }}
              />{' '}
              只看改动
            </label>
          )}
          {multiple && (
            <button aria-pressed={batchMode} onClick={() => (batchMode ? resetBatch() : setBatchMode(true))}>
              {batchMode ? '退出分类' : '批量分类'}
            </button>
          )}
          <span className="sheet-hint">
            {filter || onlyDiff
              ? '显示 ' + visible.length + ' / ' + rows.length + ' 行'
              : '带「设备名称」表头可整表粘贴 · Enter 向下'}
          </span>
        </div>
        {batchMode && (
          <div className="sheet-tools sheet-batch">
            <strong>分类范围 · 已选 {picked.length} 项</strong>
            <SearchChoice
              input={{ placeholder: '设备分类' }}
              label="批量设备分类"
              explicitChoice
              options={categories}
              value={category}
              onValueChange={setCategory}
            />
            <button
              disabled={!picked.length || !category.trim()}
              onClick={() => {
                const next = rows.map((r, i) => (picked.includes(i) ? { ...r, kind: category.trim() } : r));
                setPreview({
                  next,
                  batch: true,
                  title: '将 ' + picked.length + ' 项归为「' + category.trim() + '」',
                  labels: picked.map(
                    (i) =>
                      rowLabel(i) +
                      ' · ' +
                      (rows[i].kind || '未分类') +
                      ' → ' +
                      category.trim() +
                      (!rows[i].included ? '（暂不保存）' : ''),
                  ),
                });
              }}
            >
              核对分类 {picked.length} 项
            </button>
            <span>只选择要改分类的设备，保存范围保持不变</span>
          </div>
        )}
        {!!unresolved.length && (
          <details open className="p-2 bg-m-pending-bg max-h-52 overflow-auto">
            <summary>需核对 {unresolved.length} 行，未确认的行将跳过</summary>
            {rows.map(
              (r, i) =>
                r.review && (
                  <div key={i} className="flex flex-wrap gap-2 py-1 items-center">
                    <span>
                      第 {r.review.rowNo} 行 · {r.itemCode} {r.name} · {r.warning}
                    </span>
                    <SearchSelect
                      aria-label={'核对第' + r.review.rowNo + '行'}
                      className="border bg-white p-1"
                      value=""
                      onValueChange={(next) => {
                        const code = next;
                        if (!code) return;
                        try {
                          if (code === '__new__')
                            update(i, {
                              ...mergeImport(r.review!, []),
                              id: undefined,
                              lock: undefined,
                              itemCode:
                                items.some((x) => x.itemCode === r.itemCode) ||
                                rows.some((x, j) => j !== i && x.itemCode === r.itemCode)
                                  ? ''
                                  : r.itemCode,
                              review: undefined,
                              warning: '',
                            });
                          else update(i, mergeImport({ ...r.review!, itemCode: code }, items));
                        } catch (err) {
                          toast.error(String(err));
                        }
                      }}
                    >
                      <option value="">跳过此行</option>
                      <option value="__new__">确认为新增</option>
                      {items.map((item) => (
                        <option key={item.id} value={item.itemCode}>
                          关联 {item.itemCode} {item.currentRevision?.name}
                        </option>
                      ))}
                    </SearchSelect>
                  </div>
                ),
            )}
          </details>
        )}
        {session.info?.length ? (
          <details>
            <summary>文件说明和提示（{session.info.length}）</summary>
            {session.info.map((v, i) => (
              <div key={i}>{v}</div>
            ))}
          </details>
        ) : null}
        <div className="sheet-grid" data-wide={more}>
          <table>
            <thead>
              <tr>
                <th>
                  {showSelection ? (
                    <>
                      {batchMode ? '分类' : '保存'}{' '}
                      <input
                        aria-label={batchMode ? '勾选全部分类行' : '勾选全部可保存行'}
                        type="checkbox"
                        disabled={!saveable.length}
                        ref={(el) => {
                          if (el) {
                            const n = batchMode
                              ? picked.length
                              : saveable.filter((i) => rows[i].included).length;
                            el.indeterminate = n > 0 && n < saveable.length;
                          }
                        }}
                        checked={
                          saveable.length > 0 &&
                          (batchMode
                            ? picked.length === saveable.length
                            : saveable.every((i) => rows[i].included))
                        }
                        onChange={(e) => {
                          if (batchMode) setTargets(new Set(e.target.checked ? saveable : []));
                          else
                            commit(
                              rows.map((r, i) =>
                                saveable.includes(i) ? { ...r, included: e.target.checked } : r,
                              ),
                            );
                        }}
                      />
                    </>
                  ) : (
                    '序号'
                  )}
                </th>
                <th className="sheet-identity">采购编号 / 设备名称</th>
                {columns.map((k) => (
                  <th key={k}>{fieldTitle(k)}</th>
                ))}
                {editing && <th className="sheet-diff">本次变动</th>}
                <th>属性与技术资料</th>
              </tr>
            </thead>
            {(onlyDiff || filter) && !visible.length && (
              <tbody>
                <tr>
                  <td colSpan={colSpan} className="p-3 text-center">
                    {filter ? '没有匹配的设备' : '暂无改动'}{' '}
                    <button onClick={clearFilter}>显示全部设备</button>
                  </td>
                </tr>
              </tbody>
            )}
            {visible.map((i) => {
              const r = rows[i];
              return (
                <tbody key={i} data-row={i} aria-label={'第' + (i + 1) + '行设备'}>
                  <tr
                    className="sheet-base"
                    data-open={opened.has(i)}
                    data-child={!!r.parentCode}
                    data-current={i === index}
                    onClick={() => setIndex(i)}
                  >
                    <td>
                      <span>{i + 1}</span>{' '}
                      {showSelection && (
                        <input
                          type="checkbox"
                          aria-label={(batchMode ? '分类第' : '保存第') + (i + 1) + '行'}
                          disabled={!!r.review}
                          checked={batchMode ? targets.has(i) : r.included}
                          onChange={() =>
                            batchMode
                              ? setTargets((old) => {
                                  const next = new Set(old);
                                  if (next.has(i)) next.delete(i);
                                  else next.add(i);
                                  return next;
                                })
                              : update(i, { included: !r.included })
                          }
                        />
                      )}
                      {multiple && !r.id && !r.review && (
                        <button
                          className="remove-row"
                          aria-label={'移除第' + (i + 1) + '行'}
                          onClick={() => remove(i)}
                        >
                          移除
                        </button>
                      )}
                    </td>
                    <td
                      className="sheet-identity"
                      data-dirty={
                        !!r.id && (diffs[i].includes(headers.itemCode) || diffs[i].includes(headers.name))
                      }
                    >
                      {cell(i, 'itemCode')}
                      {cell(i, 'name')}
                      {r.parentCode && <span className="sheet-parent">配套 · {r.parentCode}</span>}
                    </td>
                    {columns.map((k) => (
                      <td key={k} data-dirty={!!r.id && !r.review && diffs[i].includes(headers[k])}>
                        {cell(i, k)}
                      </td>
                    ))}
                    {editing && (
                      <td className="sheet-diff">
                        <span>
                          {r.review
                            ? '待核对'
                            : !r.included
                              ? '不保存'
                              : r.id
                                ? diffs[i].join('、') || '无变化'
                                : diffs[i].length
                                  ? '新增'
                                  : '空白'}
                        </span>
                      </td>
                    )}
                    <td>
                      <button
                        className="sheet-attrs"
                        aria-expanded={attrs.has(i)}
                        aria-label={(attrs.has(i) ? '收起' : '展开') + '第' + (i + 1) + '行属性'}
                        onClick={() => toggleAttrs(i)}
                      >
                        属性 {attrs.has(i) ? '⌃' : '⌄'}
                      </button>
                      <button
                        className="sheet-toggle"
                        aria-expanded={opened.has(i)}
                        aria-label={(opened.has(i) ? '收起' : '展开') + '第' + (i + 1) + '行资料'}
                        aria-controls={opened.has(i) ? 'sheet-group-' + i : undefined}
                        onClick={() =>
                          setOpened((prev) => {
                            const next = new Set(prev);
                            if (next.has(i)) next.delete(i);
                            else next.add(i);
                            return next;
                          })
                        }
                      >
                        {sections.map((label) => (
                          <span
                            key={label}
                            data-filled={
                              !!(
                                (label === '工况' && r.conditions.trim()) ||
                                r.specs.some(
                                  (spec) =>
                                    sectionOf(spec) === label &&
                                    (spec.value.trim() || spec.cells?.some((line) => line.some(Boolean))),
                                )
                              )
                            }
                          >
                            {label}
                          </span>
                        ))}
                        {opened.has(i) ? '⌃' : '⌄'}
                      </button>
                    </td>
                  </tr>
                  {(attrs.has(i) || opened.has(i)) && (
                    <tr
                      className="sheet-attached"
                      onFocus={() => {
                        setPinned(i);
                        setIndex(i);
                      }}
                    >
                      <td colSpan={colSpan}>
                        <fieldset disabled={!!r.review}>
                          <div
                            className="sheet-detail"
                            role="group"
                            aria-label={'第' + (i + 1) + '行 ' + r.name}
                            id={'sheet-group-' + i}
                          >
                            {attrs.has(i) && (
                              <>
                                <header>
                                  <strong>
                                    第 {i + 1} 行 · {r.name || '未命名设备'} {r.itemCode}
                                  </strong>
                                  <label className="sheet-kind">
                                    <input
                                      type="checkbox"
                                      checked={r.itemKind === 'group'}
                                      onChange={(e) =>
                                        update(i, { itemKind: e.target.checked ? 'group' : 'demand' })
                                      }
                                    />
                                    仅作分组，本行不询价
                                  </label>
                                  {r.origin && <span>{r.origin}</span>}
                                </header>
                                <div className="sheet-meta">
                                  {!more &&
                                    gridKeys.slice(6).map((k) => (
                                      <label key={k} data-dirty={!!r.id && diffs[i].includes(headers[k])}>
                                        {fieldTitle(k)}
                                        {cell(i, k)}
                                      </label>
                                    ))}
                                </div>
                              </>
                            )}
                            {r.id &&
                              !r.review &&
                              (metadataOnly(diffs[i]) ? (
                                <span>仅修改基础信息，不生成修订记录</span>
                              ) : (
                                diffs[i].length > 0 && (
                                  <label className="sheet-reason">
                                    修订原因
                                    <input
                                      value={r.reason}
                                      onChange={(e) => update(i, { reason: e.target.value }, true)}
                                    />
                                  </label>
                                )
                              ))}
                            {opened.has(i) && (
                              <RequirementBlocks
                                key={i}
                                names={names}
                                specs={r.specs}
                                conditions={r.conditions}
                                onChange={(specs, conditions) =>
                                  update(
                                    i,
                                    { specs, conditions },
                                    document.activeElement?.matches('input, textarea') ?? false,
                                  )
                                }
                              />
                            )}
                          </div>
                        </fieldset>
                      </td>
                    </tr>
                  )}
                </tbody>
              );
            })}
          </table>
          <button type="button" className="sheet-append" onClick={() => addRow()}>
            ＋ 加一行
          </button>
        </div>
      </fieldset>
    </div>
  );
}
