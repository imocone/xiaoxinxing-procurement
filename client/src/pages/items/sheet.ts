import type { ProjectItemDto, ImportItemPreviewRow, ItemRole, SheetChange, ItemSpecParam } from '@shared/api.interface';
import { isFilledSpecParam, mergeSpecParamsLosslessly } from '@shared/items-merge';
import { classOf, withClass, autoCode, sectionOf, block, isParagraph } from '@shared/requirements-grid';
import { splitSourceNote, joinSourceNote } from './item-helpers';

export const headers = {
  name: '设备名称',
  modelSpec: '规格型号',
  quantityRaw: '数量',
  unit: '单位',
  itemCode: '采购编号',
  categoryPath: '工段',
  kind: '设备分类',
  parentCode: '主项编号',
  power: '单机功率',
  total: '总功率',
  remark: '备注',
};
export type Key = keyof typeof headers;
export const keys = Object.keys(headers) as Key[];
export const gridKeys: Key[] = [
  'itemCode',
  'name',
  'modelSpec',
  'quantityRaw',
  'unit',
  'categoryPath',
  'kind',
  'parentCode',
  'power',
  'total',
  'remark',
];
export const fieldTitle = (k: Key) => headers[k] + (k === 'power' || k === 'total' ? ' (kW)' : '');
export function rowOf(item?: ProjectItemDto, items: ProjectItemDto[] = []) {
  const rev = item?.currentRevision;
  const specs = rev?.specs ?? [];
  const power = (re: RegExp) => specs.find((s) => !s.section && re.test(s.name))?.value ?? '';
  return {
    id: item?.id,
    lock: item?.lockVersion,
    name: rev?.name ?? '',
    itemCode: item?.itemCode ?? '',
    modelSpec: rev?.modelSpec ?? '',
    categoryPath: item?.categoryPath ?? '',
    assemblyGroup: item?.assemblyGroup ?? '',
    itemRole: (item?.itemRole ?? (item?.parentId ? 'accessory' : 'main')) as ItemRole,
    kind: classOf(item?.tags ?? []),
    quantityRaw: rev?.quantityRaw ?? '',
    unit: rev?.unit ?? '',
    parentCode: items.find((i) => i.id === item?.parentId)?.itemCode ?? '',
    itemKind: item?.itemKind ?? 'demand',
    specs,
    remark: splitSourceNote(rev?.sourceNote).remark,
    origin: splitSourceNote(rev?.sourceNote).origin,
    conditions: rev?.operatingConditions ?? '',
    power: power(/^(单机功率|装机功率)$/),
    total: power(/^总功率$/),
    reason: '',
    included: true,
    review: undefined as ImportItemPreviewRow | undefined,
    warning: '',
  };
}
export type Row = ReturnType<typeof rowOf>;
// Cell paste is positional. Attaching changed equipment to an old code requires import review.
export function pasteRows(rows: Row[], start: number, key: Key, incoming: string[][]) {
  const fields = new Map<string, Key | 'conditions' | '参数' | '供货' | 'assemblyGroup'>(keys.map((k) => [headers[k], k]));
  for (const k of ['所属机组', '机组', '所属系统', '机组名称']) fields.set(k, 'assemblyGroup');
  for (const key of ['power', 'total'] as const) {
    fields.set(fieldTitle(key), key);
    fields.set(headers[key] + '（kW）', key);
  }
  for (const k of ['工况', '工况条件']) fields.set(k, 'conditions');
  for (const k of ['参数', '技术要求', '技术参数', '核心技术要求', '技术要求及选型数据', '技术参数与要求'])
    fields.set(k, '参数');
  for (const k of ['供货', '供货范围', '供货范围与报价说明', '供货范围、配套及报价说明'])
    fields.set(k, '供货');
  const header = incoming[0].map((v) => v.trim());
  const headed = header.includes('设备名称');
  const cols = headed
    ? header.map((label) => {
        if (['序号', '层级', '本次变动'].includes(label)) return null;
        const k = fields.get(label);
        if (!k)
          throw Error(
            '未识别表头「' +
              label +
              '」，可用设备名称、采购编号、规格型号、数量、单位、工段、设备分类、主项编号、单机功率、总功率、备注、工况、参数、供货；自定义列请用导入 Excel 核对',
          );
        return k;
      })
    : gridKeys.slice(gridKeys.indexOf(key));
  if (new Set(cols.filter(Boolean)).size !== cols.filter(Boolean).length)
    throw Error('表头重复，请先核对列名');
  const next = rows.slice();
  (headed ? incoming.slice(1) : incoming).forEach((line, j) => {
    if (line.length > cols.length) throw Error('列数超出清单，请核对粘贴起点或带上表头');
    const row = { ...(next[start + j] ?? rowOf()) };
    if (row.review) throw Error('请先确认第 ' + (start + j + 1) + ' 行的设备归属');
    line.forEach((value, c) => {
      const col = cols[c];
      if (!value || !col) return;
      if (col === 'itemCode' && row.id && row.itemCode !== value.trim())
        throw Error('第 ' + (start + j + 1) + ' 行采购编号不一致，请用导入 Excel 按编号更新');
      if (col === '参数' || col === '供货') {
        const at = row.specs.findIndex((s) => sectionOf(s) === col && isParagraph(s));
        row.specs =
          at < 0
            ? [...row.specs, block(col, 'text', value)]
            : row.specs.map((s, n) => (n === at ? { ...s, value } : s));
      } else row[col] = value;
    });
    next[start + j] = row;
  });
  return next;
}
export function mergeImport(r: ImportItemPreviewRow, items: ProjectItemDto[]) {
  const old = items.find((i) => i.itemCode === r.itemCode);
  const row = rowOf(old, items);
  const source = splitSourceNote(r.sourceNote);
  const specs = mergeSpecParamsLosslessly(row.specs, r.specs, r.itemCode, r.modelSpec);
  const power = (re: RegExp) => specs.find((s) => !s.section && re.test(s.name))?.value ?? '';
  return {
    ...row,
    name: r.name,
    itemCode: r.itemCode,
    modelSpec: r.modelSpec || row.modelSpec,
    categoryPath: r.categoryPath || row.categoryPath,
    assemblyGroup: r.assemblyGroup !== undefined ? (r.assemblyGroup ?? '') : row.assemblyGroup,
    itemRole: (r.itemRole ?? (r.parentCode ? 'accessory' : row.itemRole)) as ItemRole,
    kind: r.equipmentClass || row.kind,
    quantityRaw: r.quantityRaw || row.quantityRaw,
    unit: r.unit || row.unit,
    parentCode: r.parentCode || row.parentCode,
    itemKind: old?.itemKind ?? r.itemKind,
    specs,
    remark: source.remark || row.remark,
    origin: row.origin || source.origin,
    conditions: r.operatingConditions || row.conditions,
    power: power(/^(单机功率|装机功率)$/),
    total: power(/^总功率$/),
    reason: old ? 'Excel 导入更新' : '',
  };
}
export function previewRows(rows: ImportItemPreviewRow[], items: ProjectItemDto[]) {
  const repeats = new Set<string>(),
    seen = new Set<string>();
  for (const row of rows) {
    if (seen.has(row.itemCode)) repeats.add(row.itemCode);
    seen.add(row.itemCode);
  }
  return rows.map((r) => {
    const warnings = [...r.errors];
    if (repeats.has(r.itemCode)) warnings.push('文件内同号，请指定归属');
    if (
      items.length &&
      !r.isDuplicate &&
      (r.warnings.some((w) => w.includes('缺少编号')) ||
        items.some((i) => i.currentRevision?.name === r.name))
    )
      warnings.push('请确认是新增还是已有设备');
    let result: Row;
    try {
      result = mergeImport(r, items);
    } catch (e) {
      warnings.push(String(e));
      result = mergeImport(r, []);
    }
    if (warnings.length) return { ...result, included: false, review: r, warning: warnings.join(' · ') };
    return result;
  });
}
export const filledSpec = isFilledSpecParam;
export function metadataOnly(diff: string[]) {
  return (
    diff.length > 0 && diff.every((x) => ['采购编号', '主项编号', '工段', '所属机组', '设备分类', '性质', '角色'].includes(x))
  );
}
export function diffRow(r: Row, b: Row) {
  const diff: string[] = keys.filter((k) => r[k] !== b[k]).map((k) => headers[k]);
  if (r.itemKind !== b.itemKind) diff.push('性质');
  if (r.assemblyGroup !== b.assemblyGroup) diff.push('所属机组');
  if (r.itemRole !== b.itemRole) diff.push('角色');
  if (r.conditions !== b.conditions) diff.push('工况');
  if (
    r.specs !== b.specs &&
    JSON.stringify(r.specs.filter(filledSpec)) !== JSON.stringify(b.specs.filter(filledSpec))
  )
    diff.push('参数或供货');
  return diff;
}
// A partially saved draft can contain only new rows, regardless of its original entry point.
export function sheetView(rows: Row[], bases: ReadonlyMap<string, Row>, filterChanges: boolean) {
  const blank = rowOf();
  const diffs = rows.map((r) => diffRow(r, (r.id && bases.get(r.id)) || blank));
  const editing = rows.some((r) => r.id && !r.review);
  const multiple = rows.length > 1;
  const canFilter = editing && multiple;
  const onlyDiff = canFilter && filterChanges;
  const visible = rows.map((_, i) => i).filter((i) => !onlyDiff || rows[i].review || diffs[i].length);
  const selected = rows.filter((r, i) => r.included && !r.review && diffs[i].length);
  const modified = selected.filter((r) => r.id).length;
  const added = selected.length - modified;
  return {
    diffs,
    editing,
    multiple,
    canFilter,
    onlyDiff,
    visible,
    selectedCount: selected.length,
    summary: editing
      ? [added && '新增 ' + added, modified && '修改 ' + modified].filter(Boolean).join(' · ')
      : multiple
        ? '待新增 ' + added + ' 项'
        : '',
  };
}

export type SheetIssue = { index: number; field: Key | 'specs'; message: string };
export function sheetIssues(rows: Row[], items: ProjectItemDto[]): SheetIssue[] {
  const issues: SheetIssue[] = [];
  const existing = new Map(items.map((x) => [x.id, x]));
  const assigned = new Map(items.map((x) => [x.itemCode, x.id]));
  const main = new Set(items.filter((x) => !x.parentId).map((x) => x.itemCode));
  for (const r of rows) {
    if (!r.included || r.review) continue;
    if (r.id && r.parentCode) main.delete(existing.get(r.id)?.itemCode ?? '');
    if (!r.parentCode && r.itemCode.trim()) main.add(r.itemCode.trim());
  }
  const seen = new Set<string>();
  rows.forEach((r, index) => {
    if (!r.included || r.review) return;
    const item = r.id ? existing.get(r.id) : undefined;
    const code = r.itemCode.trim();
    const add = (field: SheetIssue['field'], message: string) =>
      issues.push({
        index,
        field,
        message: '第 ' + (index + 1) + ' 行 · ' + (code || r.name || '新增设备') + ' · ' + message,
      });
    if (!diffRow(r, rowOf(item, items)).length && (!r.id || item)) return;
    if (!r.name.trim()) add('name', '请补齐设备名称');
    if (r.id && (!item || r.lock !== item.lockVersion)) add('itemCode', '版本已更新，请重新核对');
    if (r.id && !code) add('itemCode', '已有设备不可清空采购编号');
    if (code && (seen.has(code) || (assigned.has(code) && assigned.get(code) !== r.id)))
      add('itemCode', '采购编号重复');
    if (code) seen.add(code);
    const parent = r.parentCode.trim();
    if (parent && (parent === code || !main.has(parent)))
      add('parentCode', '请选择有效主项，同批新主机需一并保存');
    if (parent && r.id && items.some((x) => x.parentId === r.id))
      add('parentCode', '本设备已有配套，请先调整配套归属');
    if (r.specs.some((s) => filledSpec(s) && s.format === 'field' && !s.name.trim()))
      add('specs', '请填写自定义字段名');
  });
  return issues;
}
export function changes(rows: Row[], items: ProjectItemDto[]): SheetChange[] {
  const [issue] = sheetIssues(rows, items);
  if (issue) throw Error(issue.message);
  const used = new Set([...items.map((i) => i.itemCode), ...rows.map((r) => r.itemCode.trim())]);
  const current = new Map(items.map((i) => [i.id, i]));
  const out: SheetChange[] = [];
  for (const r of rows) {
    if (!r.included) continue;
    if (r.review) throw Error(r.itemCode + ' 须先确认归属或取消勾选');
    const item = r.id ? current.get(r.id) : undefined;
    const base = rowOf(item, items);
    const diff = diffRow(r, base);
    if (!diff.length) continue;
    let specs: ItemSpecParam[] = r.specs.filter(
      (s) =>
        filledSpec(s) ||
        !!item?.currentRevision?.specs.some((old) => old.name === s.name && !filledSpec(old)),
    );
    for (const key of ['power', 'total'] as const) {
      if (r[key] === base[key]) continue;
      const name = headers[key];
      const idx = specs.findIndex(
        (s) => !s.section && (s.name === name || (key === 'power' && s.name === '装机功率')),
      );
      if (!r[key].trim()) {
        specs = specs.filter((_, j) => j !== idx);
        continue;
      }
      const value = r[key].trim().replace(/\s*kW$/i, '');
      if (idx >= 0) specs = specs.map((s, i) => (i === idx ? { ...s, value } : s));
      else
        specs = [
          ...specs,
          { name, value, unit: /^[\d+. ]+$/.test(value) ? 'kW' : undefined, sourceType: 'user_confirmed' },
        ];
    }
    const parent = rows.find((x) => x.included && x.id && current.get(x.id)?.itemCode === r.parentCode);
    out.push({
      itemId: r.id,
      expectedLockVersion: r.lock,
      itemCode: r.itemCode.trim() || autoCode(used),
      name: r.name,
      metadataOnly: !!item && metadataOnly(diff),
      parentCode: parent?.itemCode.trim() || r.parentCode.trim() || null,
      modelSpec: r.modelSpec || null,
      categoryPath: r.categoryPath || null,
      assemblyGroup: r.assemblyGroup.trim() || null,
      itemRole: r.parentCode.trim() ? 'accessory' : r.itemRole,
      itemKind: r.itemKind,
      quantityRaw: r.quantityRaw || null,
      unit: r.unit || null,
      tags: withClass(item?.tags ?? [], r.kind),
      status: item?.status ?? 'active',
      sortOrder: item?.sortOrder ?? Math.max(0, ...items.map((i) => i.sortOrder)) + out.length + 1,
      specs,
      operatingConditions: r.conditions || null,
      sourceNote:
        item && r.remark === base.remark
          ? item.currentRevision?.sourceNote
          : joinSourceNote(r.remark, r.origin),
      changeReason: item && !metadataOnly(diff) ? r.reason.trim() || '保存清单' : null,
    });
  }
  return out;
}

export async function makeWorkbook(
  items: ProjectItemDto[],
  all: ProjectItemDto[],
  external = false,
  letter = '',
) {
  const ExcelJS = (await import('exceljs')).default;
  const wb = new ExcelJS.Workbook();
  const sheet = wb.addWorksheet('设备清单', { views: [{ state: 'frozen', ySplit: 1, xSplit: 1 }] });
  const basic = keys.filter((k) => k !== 'remark' && k !== 'power' && k !== 'total');
  const structure = external ? null : wb.addWorksheet('字段映射', { state: 'veryHidden' });
  structure?.addRow(['清单字段 v1', '列名', '名称', '单位', '区域', '格式', '说明', '原始值', '单元格']);
  if (letter) wb.addWorksheet('询价说明').addRow([letter]);
  const cols = new Set<string>();
  const values = items.map((item) => {
    const row = rowOf(item, all);
    const extra = new Map<string, string>();
    for (const s of row.specs) {
      const heading = (s.section ? s.section + ' · ' : '') + s.name + (s.unit ? '（' + s.unit + '）' : '');
      let k = heading;
      let i = 1;
      while (
        extra.has(k) ||
        (Object.values(headers).includes(k) && !['单机功率', '总功率'].includes(k)) ||
        k === '工况' ||
        k === '层级'
      )
        k = heading + ' #' + ++i;
      cols.add(k);
      extra.set(k, s.value);
      if (s.note) {
        cols.add(k + ' · 说明');
        extra.set(k + ' · 说明', s.note);
      }
      const cells = s.cells ? JSON.stringify(s.cells) : '';
      if (cells.length > 32767 || s.value.length > 32767)
        throw Error(row.itemCode + ' 表格超出 Excel 单格上限，请拆分后导出');
      structure?.addRow([
        row.itemCode,
        k,
        s.name,
        s.unit ?? '',
        s.section ?? '',
        s.format ?? '',
        s.note ?? '',
        s.value,
        cells,
      ]);
    }
    return { row, extra };
  });
  const hasAssemblyGroup = values.some(({ row }) => Boolean(row.assemblyGroup));
  const title = [
    ...basic.map((k) => headers[k]),
    ...(hasAssemblyGroup ? ['所属机组'] : []),
    '层级',
    '工况',
    ...cols,
    ...(external ? [] : ['备注']),
  ];
  sheet.columns = title.map((header, i) => ({
    header,
    width: i === 2 || i === 3 ? 10 : i < basic.length ? 21 : 42,
  }));
  for (const { row, extra } of values) {
    sheet.addRow([
      ...basic.map((k) => row[k]),
      ...(hasAssemblyGroup ? [row.assemblyGroup] : []),
      row.itemKind === 'group'
        ? row.assemblyGroup
          ? '机组'
          : '目录'
        : row.parentCode
          ? '子项'
          : row.itemRole === 'accessory'
            ? '共用配套'
            : '主项',
      row.conditions,
      ...Array.from(cols, (k) => extra.get(k) || ''),
      ...(external ? [] : [row.remark]),
    ]);
    for (const s of row.specs.filter((s) => s.cells)) {
      const grid = wb.getWorksheet('多列表格') ?? wb.addWorksheet('多列表格');
      grid.addRow([row.itemCode, sectionOf(s), s.name]);
      for (const line of s.cells ?? []) grid.addRow(line);
      grid.addRow([]);
    }
  }
  sheet.eachRow((row, i) => {
    row.alignment = { vertical: 'top', wrapText: true };
    if (i === 1) {
      row.font = { bold: true, color: { argb: 'FFFFFFFF' } };
      row.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF34465F' } };
    }
  });
  return wb;
}
export async function exportSheet(
  items: ProjectItemDto[],
  all: ProjectItemDto[],
  external = false,
  letter = '',
) {
  const wb = await makeWorkbook(items, all, external, letter);
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([await wb.xlsx.writeBuffer()]));
  a.download = external ? '询价设备清单.xlsx' : '设备清单.xlsx';
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
