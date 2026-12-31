import React from 'react';
import { Link } from 'react-router-dom';
import {
  Popover,
  PopoverTrigger,
  PopoverContent,
} from '@client/src/components/ui/popover';
import {
  Ban,
  ChevronDown,
  Eye,
  History,
  MoreHorizontal,
  Pencil,
  RotateCcw,
} from 'lucide-react';
import { Checkbox } from '@client/src/components/ui/checkbox';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@client/src/components/ui/dropdown-menu';
import { formatQtyWithUnit } from '@client/src/utils/format';
import {
  ITEM_KIND_LABELS,
  type PackageDto,
  type ProjectItemDto,
  type TreeRowGeometry,
} from '@shared/api.interface';
import { classOf } from '@shared/requirements-grid';
import {
  initialReading,
  type EquipmentReading,
  type ReadingMode,
} from './technical-summary';
import {
  EquipmentTreeRow,
  EquipmentTitle,
  EquipmentDetails,
} from './EquipmentTree';
import { equipmentLines, EquipmentSections } from './EquipmentSections';
import { extractItemSpecsDisplay, splitSourceNote } from './item-helpers';

interface RowProps {
  open?: EquipmentReading;
  mode: ReadingMode;
  search: string;
  changeOpen: (state: EquipmentReading) => void;
  item: ProjectItemDto;
  parent?: ProjectItemDto;
  siblings?: ProjectItemDto[];
  components?: ProjectItemDto[];
  expanded: boolean;
  geometry: TreeRowGeometry;
  checked: boolean;
  flat: boolean;
  pkg?: PackageDto;
  showPackages: boolean;
  busy: boolean;
  select: (shift: boolean) => void;
  toggleChildren: () => void;
  filterPackage: (id: string) => void;
  view: () => void;
  edit: () => void;
  history: () => void;
  changeStatus: () => void;
  canWrite?: boolean;
  canViewPrice?: boolean;
}

export function EquipmentRow({
  open,
  mode,
  changeOpen,
  search,
  item,
  parent,
  siblings,
  components = [],
  expanded,
  geometry,
  checked,
  flat,
  pkg,
  showPackages,
  busy,
  select,
  toggleChildren,
  filterPackage,
  view,
  edit,
  history,
  changeStatus,
  canWrite = true,
  canViewPrice = true,
}: RowProps) {
  const child = Boolean(item.parentId);
  const childCount = components.length;
  const uid = React.useId();
  const rev = item.currentRevision;
  const name = rev?.name || '未命名设备';
  const inactive = item.status === 'inactive';
  const specs = extractItemSpecsDisplay(rev?.specs);
  const power =
    specs.powerSummary ||
    rev?.specs.find((s) => !s.section && s.name === '功率说明')?.value;
  const remark = splitSourceNote(rev?.sourceNote).remark;
  const lines = equipmentLines(rev?.specs, rev?.operatingConditions);
  const focus = mode.startsWith('只看') ? mode.slice(2) : null;
  const hits = search
    ? lines
        .filter(({ entries }) =>
          entries.some((e) =>
            [e.value, e.name, e.note, e.unit].some((v) =>
              v?.toLowerCase().includes(search),
            ),
          ),
        )
        .map((l) => l.label)
    : [];
  // Keep the family legible in summary mode. Search matches and full-text mode still open.
  const reading = open ?? initialReading(child && mode === '技术摘要' ? '精简清单' : mode, hits);
  const visible = lines.filter(
    ({ label }) => !focus || focus === label || hits.includes(label),
  );
  const detailed = visible.filter((x) => x.preview?.more);
  const allOpen =
    reading.shown && detailed.every((x) => reading.full.includes(x.label));
  const rowOpen = childCount > 0 ? expanded : reading.shown;
  const toggle =
    visible.length || childCount
      ? () => {
          if (childCount) toggleChildren();
          changeOpen({ ...reading, shown: !rowOpen });
        }
      : undefined;
  const [title, ...usage] = name.split(/\r?\n/);
  const kind = classOf(item.tags);
  const code = item.itemCode;
  const codeButton = (
    <button
      type="button"
      className="eq-code"
      onClick={view}
      title="查看设备详情"
    >
      {search && code.toLowerCase().includes(search) ? (
        <mark>{code}</mark>
      ) : (
        code
      )}
    </button>
  );
  const qty = formatQtyWithUnit(rev?.quantityRaw, rev?.unit) || '待补';
  const model = rev?.modelSpec;
  const packageLabel = pkg ? (
    <button
      type="button"
      className="eq-package"
      title={pkg.code + ' ' + pkg.name}
      onClick={() => filterPackage(pkg.id)}
    >
      {pkg.code} {pkg.name}
    </button>
  ) : (
    <span className="text-xs text-zinc-500">未入包</span>
  );
  return (
    <EquipmentTreeRow
      id={'eq-' + item.id}
      controls={uid}
      code={code}
      count={childCount}
      open={rowOpen}
      toggle={toggle}
      geometry={geometry}
      data-selected={checked}
      data-inactive={inactive}
      data-depth={geometry.depth}
      data-item-role={item.itemRole ?? (item.parentId ? 'accessory' : 'main')}
    >
      <td className="eq-pick" onClick={(e) => select(e.shiftKey)}>
        <Checkbox
          checked={checked}
          aria-label={(child ? '选择配套子项 ' : '选择 ') + code}
          onCheckedChange={() => undefined}
        />
      </td>
      <td className="eq-number">{codeButton}</td>
      <td className="eq-identity">
        <div className="eq-name-block">
          <div className="min-w-0">
            <div className="eq-code-inline">{codeButton}</div>
            <EquipmentTitle hint={componentSummary(components)}>
              <span className="eq-name">
                {title}
                {usage.length > 0 && (
                  <span className="eq-duty">{usage.join(' ')}</span>
                )}
                {inactive ? ' · 已停用' : ''}
                {item.itemKind === 'group'
                  ? ' · ' + ITEM_KIND_LABELS.group
                  : ''}
              </span>
            </EquipmentTitle>
            {child && parent && siblings && (
              <button
                className="eq-parent"
                title={'返回主项 ' + parent.itemCode}
                onClick={() => {
                  const target = document.getElementById('eq-' + parent.id);
                  target?.scrollIntoView({ block: 'start' });
                  target
                    ?.querySelector<HTMLButtonElement>('.eq-fold')
                    ?.focus({ preventScroll: true });
                }}
              >
                {parent.itemCode} ·{' '}
                <span className="whitespace-nowrap">
                  配套 {siblings.findIndex((i) => i.id === item.id) + 1}/
                  {siblings.length}
                </span>
              </button>
            )}
            {!child && item.itemRole === 'accessory' && (
              <span className="eq-meta">组内共用配套 </span>
            )}
            {kind && <span className="eq-meta">{kind} </span>}
            {flat && item.categoryPath && (
              <div className="eq-meta">{item.categoryPath}</div>
            )}
            {showPackages && (
              <div className="eq-package-inline">{packageLabel}</div>
            )}
            {model && <span className="eq-model-inline">{model}</span>}
          </div>
        </div>
      </td>
      <td className="eq-model">{model || '—'}</td>
      <td className="eq-amount">
        <strong>{qty}</strong>
        {power && <span className="eq-power eq-power-inline">{power}</span>}
      </td>
      <td className="eq-watts">
        {power ? (
          power.includes(' · ') ? (
            <span className="inline-flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
              {power.split(' · ').map((part, idx) => (
                <span key={idx} className={idx > 0 ? 'whitespace-nowrap text-slate-500' : 'whitespace-nowrap'}>
                  {part}
                </span>
              ))}
            </span>
          ) : (
            power
          )
        ) : (
          '—'
        )}
      </td>
      <td className="eq-remark" data-empty={!remark}>
        {remark}
      </td>
      {showPackages && <td className="eq-package-col">{packageLabel}</td>}
      <td className="eq-progress">
        <Progress item={item} components={components} canWrite={canWrite} canViewPrice={canViewPrice} />
      </td>
      <td className="eq-actions">
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              aria-label={'设备操作 ' + code}
              className="eq-icon"
            >
              <MoreHorizontal size={17} />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-48">
            <DropdownMenuLabel className="text-xs text-zinc-500">
              第 {rev?.revisionNo ?? 1} 版
            </DropdownMenuLabel>
            <DropdownMenuItem onSelect={view}>
              <Eye />
              查看详情
            </DropdownMenuItem>
            {!!detailed.length && (
              <DropdownMenuItem
                onSelect={() => {
                  if (childCount && !expanded) toggleChildren();
                  changeOpen({
                    shown: true,
                    full:
                      allOpen && rowOpen ? [] : detailed.map((x) => x.label),
                  });
                }}
              >
                {allOpen && rowOpen ? '本台恢复摘要' : '本台查看全文'}
              </DropdownMenuItem>
            )}
            <DropdownMenuSeparator />
            {canWrite ? (
              <DropdownMenuItem onSelect={edit}>
                <Pencil />
                编辑或修订
              </DropdownMenuItem>
            ) : null}
            <DropdownMenuItem onSelect={history}>
              <History />
              修订历史
            </DropdownMenuItem>
            {canWrite && !child && (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  disabled={busy}
                  onSelect={changeStatus}
                  className={inactive ? '' : 'text-m-danger'}
                >
                  {inactive ? (
                    <>
                      <RotateCcw />
                      恢复启用
                    </>
                  ) : (
                    <>
                      <Ban />
                      停用设备
                    </>
                  )}
                </DropdownMenuItem>
              </>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      </td>
      {!!visible.length && rowOpen && (
        <EquipmentDetails
          compact={!reading.shown}
          onText={(show) => changeOpen({ ...reading, shown: show })}
        >
          <EquipmentSections
            code={code}
            visible={visible}
            reading={reading}
            changeOpen={changeOpen}
            search={search}
          />
        </EquipmentDetails>
      )}
    </EquipmentTreeRow>
  );
}

function componentSummary(items: ProjectItemDto[]) {
  const counts = new Map<string, number>();
  for (const item of items) {
    const name = item.currentRevision?.name.split('\n')[0] || item.itemCode;
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return Array.from(counts, ([name, n]) =>
    counts.size > 1 && n > 1 ? name + '（' + n + ' 项）' : name,
  ).join('、');
}

function Progress({
  item,
  components,
  canWrite = true,
  canViewPrice = true,
}: {
  item: ProjectItemDto;
  components: ProjectItemDto[];
  canWrite?: boolean;
  canViewPrice?: boolean;
}) {
  const covered = components.filter((c) => c.progress?.quoted).length;
  const p = item.progress;
  if (
    item.itemKind === 'group' &&
    !p?.history &&
    !p?.pending &&
    !p?.sent &&
    !p?.quoted &&
    !p?.locked
  )
    return (
      <span className="eq-unavailable">
        {components.length
          ? '配套 ' + covered + '/' + components.length + ' 已报'
          : '仅分组'}
      </span>
    );
  if (!p)
    return (
      <span className="eq-unavailable" title="无可查看的进度">
        —
      </span>
    );
  const url = '/projects/' + item.projectId + '/workbench?';
  const status = p.locked
    ? '有锁定'
    : p.quoted
      ? p.quoted + ' 家报价'
      : p.sent
        ? '已询 ' + p.sent + ' 家'
        : p.pending
          ? '待发询'
          : p.history
            ? '历史询价'
            : '未发询';
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type="button"
          className="eq-status"
          data-tone={
            p.locked || p.quoted
              ? 'received'
              : p.sent || p.pending
                ? 'waiting'
                : 'idle'
          }
          aria-label={item.itemCode + ' · ' + status + '，查看询价和报价'}
        >
          <span>
            {status}
            {covered > 0 && (
              <small className="block">
                配套 {covered}/{components.length} 已报
              </small>
            )}
          </span>
          <ChevronDown size={14} />
        </button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-72 p-3 text-sm">
        <div className="font-semibold">{item.itemCode}</div>
        <div className="text-sm text-zinc-600 mt-1">
          {item.currentRevision?.name}
        </div>
        <div className="my-3 flex justify-between bg-zinc-50 rounded p-2">
          <span>
            当前发询 <b>{p.sent}</b> 家
          </span>
          <span>
            本项报价 <b>{p.quoted}</b> 家
          </span>
        </div>
        {p.pending && <p className="text-xs mb-2">本项有待发草稿</p>}
        {p.locked && (
          <p className="text-xs mb-2">本项有锁定记录，数量以锁定明细为准</p>
        )}
        <div className="grid gap-1 text-zinc-800">
          <Link
            className="rounded p-2 hover:bg-zinc-50"
            to={url + 'tab=comparison&items=' + item.id}
          >
            {canViewPrice ? '查看本项比价 →' : '查看本项对比 →'}
          </Link>
          {!!components.length && (
            <Link
              className="rounded p-2 hover:bg-zinc-50"
              to={
                url +
                'tab=comparison&items=' +
                [item, ...components].map((c) => c.id).join(',')
              }
            >
              主项与配套一起{canViewPrice ? '比价' : '对比'} · {covered}/{components.length} 配套有报 →
            </Link>
          )}
          <Link
            className="rounded p-2 hover:bg-zinc-50"
            to={url + 'track=' + item.id}
          >
            询价记录与跟进 →
          </Link>
          {canWrite && item.status === 'active' && item.itemKind === 'demand' && (
            <Link
              className="rounded p-2 hover:bg-zinc-50"
              to={url + 'invite=1&items=' + item.id}
            >
              发起询价 →
            </Link>
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}
