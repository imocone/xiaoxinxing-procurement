import { shortItemCode } from './review-tasks';
import { partChipClass } from './quote-origin';
import { OneLine } from '../../components/OneLine';
import React from 'react';
import { useQuery } from '@tanstack/react-query';
import { Paperclip } from 'lucide-react';
import type {
  ProjectItemDto,
  CorrespondenceDto,
  DocumentDto,
  ProposalVersionDto,
  ScopeDiffResponse,
  ScopeItemSnapshotDto,
  QuoteLineDto,
  ClarificationDto,
  TreeRowGeometry,
} from '@shared/api.interface';
import { computeVisibleTreeGeometry } from '@shared/equipment-tree';

import { getScopeSnapshot } from '@client/src/api/sourcing';
import {
  EquipmentTreeRow,
  EquipmentTitle,
  EquipmentDetails,
  useEquipmentTree,
} from '../items/EquipmentTree';
import './equipment-branch.css';
import type { ReviewSheet } from '@shared/review';
import {
  sentBranches,
  quoteComposition,
  includedFields,
} from './equipment-tree';
import {
  explainPrice,
  originHierarchyMeta,
  type QuoteLineTreeNode,
} from './quote-origin';
import { sentEquipment } from './exchange';
import { formatQtyWithUnit, formatYuanClean } from '@client/src/utils/format';
import { equipmentLines, EquipmentSections } from '../items/EquipmentSections';
import { initialReading } from '../items/technical-summary';
import { extractItemSpecsDisplay } from '../items/item-helpers';
import { eventTitle } from './exchange';
import { exchangeTime } from './exchange-presentation';

export function Letter({
  record,
  docs,
  preview,
  questions,
}: {
  record: CorrespondenceDto;
  docs: DocumentDto[];
  preview: (id: string) => void;
  questions: ClarificationDto[];
}) {
  const linked = questions.filter((q) =>
    q.refs.some((r) => r.correspondenceId === record.id),
  );
  return (
    <section className="space-y-2.5 rounded-xl border border-slate-200 bg-slate-50/40 px-4 py-3 text-xs leading-5 text-slate-700">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <strong className="font-semibold text-slate-900">{eventTitle(record)}</strong>
        <span className="tabular-nums text-slate-500">{exchangeTime(record, true)}</span>
      </div>
      {!(
        record.documentIds.length && record.summary.startsWith('收到厂家原件：')
      ) && <p className="whitespace-pre-wrap break-words">{record.summary}</p>}
      {record.detailNote && (
        <p className="whitespace-pre-wrap break-words text-zinc-600">
          {record.detailNote}
        </p>
      )}
      {linked.map((q) => (
        <p key={q.id} className="whitespace-pre-wrap">
          {q.question}
        </p>
      ))}
      {record.documentIds.map((id) => {
        const doc = docs.find((d) => d.id === id);
        return doc ? (
          <button
            type="button"
            key={id}
            className="mr-2 inline-flex max-w-full items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-left hover:border-slate-300"
            onClick={() => preview(id)}
          >
            <Paperclip size={14} className="shrink-0" />
            <span className="truncate" title={doc.fileName}>{doc.fileName}</span>
            <span className="shrink-0 text-m-accent">预览</span>
          </button>
        ) : (
          <span key={id} className="text-zinc-500">
            附件暂不可用
          </span>
        );
      })}
      {!record.documentIds.length &&
        record.direction === 'outbound' &&
        record.channel !== 'phone' && (
          <p className="text-zinc-500">未关联发出文件</p>
        )}
    </section>
  );
}

function SentEquipment({
  item,
  index,
  tree,
  count,
  geometry,
  isSharedAccessory = false,
  isDeactivated = false,
  accessoryNames,
  response,
}: {
  item: ScopeItemSnapshotDto;
  index: number;
  tree: ReturnType<typeof useEquipmentTree>;
  count: number;
  geometry: TreeRowGeometry;
  isSharedAccessory?: boolean;
  isDeactivated?: boolean;
  accessoryNames?: string[];
  response?: React.ReactNode;
}) {
  const [reading, setReading] = React.useState(() =>
    initialReading('完整资料', []),
  );
  const id = React.useId();
  const key = item.projectItemId;
  const open = tree.expanded.has(key);
  const lines = equipmentLines(
    item.snapshotSpecs,
    item.snapshotOperatingConditions,
  );
  const toggle = lines.length || count ? () => tree.toggle(key) : undefined;
  const [title, ...usage] = item.snapshotName.split(/\r?\n/);
  const power =
    extractItemSpecsDisplay(item.snapshotSpecs).powerSummary ||
    item.snapshotSpecs?.find((s) => !s.section && s.name === '功率说明')?.value;
  const code = item.itemCode;
  return (
    <EquipmentTreeRow
      code={item.itemCode}
      controls={id}
      count={count}
      geometry={geometry}
      open={open}
      toggle={toggle}
      className={
        geometry.depth >= 2
          ? 'bg-slate-100/75'
          : geometry.depth === 1
            ? 'bg-slate-50/75'
            : undefined
      }
    >
      <td className="font-mono text-xs text-zinc-500">{index + 1}</td>
      <td className={`eq-number ${isDeactivated ? 'text-slate-400 line-through' : ''}`}>
        {code}
      </td>
      <td className="eq-identity">
        <div className="eq-code-inline">
          <span className={`eq-code ${isDeactivated ? 'text-slate-400 line-through' : ''}`}>
            {code}
          </span>
        </div>
        <EquipmentTitle>
          <span className={`eq-name ${isDeactivated ? 'text-slate-400 line-through' : ''}`}>
            {title}
            {usage.length > 0 && (
              <span className="eq-duty">{usage.join(' ')}</span>
            )}
          </span>
          {isDeactivated ? (
            <span
              title="现行设备清单已取消此项"
              className="shrink-0 rounded border border-m-danger-border bg-m-danger-bg px-1.5 py-0 text-xs font-medium text-m-danger"
            >
              清单已取消
            </span>
          ) : item.hasNewerItemRevision ? (
            <span
              title={`发函时为 R${item.revisionNo}，现行清单已更新至 R${item.latestRevisionNo}`}
              className="shrink-0 rounded border border-m-pending-border bg-m-pending-bg px-1.5 py-0 text-xs font-medium text-m-pending"
            >
              清单已变更
            </span>
          ) : null}
          {isSharedAccessory && (
            <span className="rounded bg-zinc-200/80 px-1.5 py-0 text-xs font-normal text-zinc-600">
              共用配套
            </span>
          )}
          {!!accessoryNames?.length && <span className={partChipClass('accessory')}
            title={'含厂家配套 · '+accessoryNames.join('、')}>含厂家配套</span>}
        </EquipmentTitle>
        {response && item.snapshotModelSpec && (
          <div className="text-xs text-zinc-500">{item.snapshotModelSpec}</div>
        )}
      </td>
      {!response && (
        <td className="eq-model">{item.snapshotModelSpec || '—'}</td>
      )}
      <td className="eq-amount">
        <strong>
          {formatQtyWithUnit(
            item.snapshotQuantityRaw ?? item.snapshotQuantityNum,
            item.snapshotUnit,
          ) || '待补'}
        </strong>
        {power && <span className="eq-power">{power}</span>}
      </td>
      {response && <td className="scope-response">{response}</td>}
      {!!lines.length && open && (
        <EquipmentDetails
          compact={tree.compact.has(key)}
          onText={(show) => tree.text(key, show)}
        >
          <EquipmentSections
            showFull
            code={item.itemCode}
            visible={lines}
            reading={reading}
            changeOpen={setReading}
          />
        </EquipmentDetails>
      )}
    </EquipmentTreeRow>
  );
}

export function ScopeComparison({
  projectId,
  scopeId,
  current,
  version,
  loading,
  projectItems,
  sheet,
  equipmentOnly = false,
  canViewPrice = true,
}: {
  projectItems: ProjectItemDto[];
  sheet?: ReviewSheet;
  equipmentOnly?: boolean;
  canViewPrice?: boolean;
  projectId: string;
  scopeId?: string | null;
  current?: ScopeDiffResponse;
  version?: ProposalVersionDto | null;
  loading: boolean;
}) {
  const normal = useEquipmentTree();
  const searching = useEquipmentTree();
  const [queryText, setQueryText] = React.useState('');
  const [filter, setFilter] = React.useState<'all' | 'answered' | 'waiting'>(
    'all',
  );
  const filtering = !!queryText.trim() || filter !== 'all';
  const tree = filtering ? searching : normal;
  const historical = Boolean(scopeId && scopeId !== current?.correspondenceId);
  const query = useQuery({
    queryKey: ['scope', projectId, scopeId],
    queryFn: () => getScopeSnapshot(projectId, scopeId!),
    enabled: historical && !loading,
  });
  if (loading || query.isLoading)
    return (
      <p role="status" className="py-3 text-sm text-zinc-600">
        读取发函范围…
      </p>
    );
  if (historical && query.isError)
    return (
      <button
        type="button"
        className="rounded-md border px-3 py-2 text-sm"
        onClick={() => void query.refetch()}
      >
        历史范围未读到，重试
      </button>
    );
  const snapshot = historical ? query.data : current;
  if (!scopeId || !snapshot || snapshot.correspondenceId !== scopeId)
    return <p className="text-xs text-zinc-500">尚无可核对的已发范围</p>;
  const items = sentEquipment(snapshot.items, projectItems);
  const lines = version?.lines ?? [];
  const branches = sentBranches(items, projectItems);
  const ids = new Set(items.map((i) => i.projectItemId));
  const { source, meta } = quoteComposition(lines, sheet?.origins);
  const accessories = new Map<string, QuoteLineTreeNode<QuoteLineDto>[]>();
  const accessoryNames = new Map<string, string[]>();
  for (const node of source.roots) {
    const {line} = node;
    const origin = meta[line.id];
    const code = origin?.accessoryParentCode;
    if (origin?.partKind === 'accessory' && code && !origin.parentLineNo) {
      accessories.set(code, [...(accessories.get(code) ?? []), node]);
      accessoryNames.set(code, [...(accessoryNames.get(code) ?? []), line.supplierItemName]);
    }
    const names = [
      ...node.children.filter(n=>meta[n.line.id]?.partKind==='accessory').map(n=>n.line.supplierItemName),
      ...includedFields(sheet,line.id).filter(f=>f.label.startsWith('厂家配套 · ')).map(f=>f.label.slice(7)),
    ];
    if (names.length && line.itemLinks.length === 1) {
      const parent = line.itemLinks[0].itemCode;
      if(parent) accessoryNames.set(parent,[...(accessoryNames.get(parent) ?? []), ...names]);
    }
  }
  const groupFor = (itemId: string, code: string) =>
    lines.filter((l) => {
      const gids = l.groupItemIds?.length ? l.groupItemIds : meta[l.id]?.groupItemIds;
      if (gids?.length) return gids.includes(itemId);
      return meta[l.id]?.groupCodes?.includes(code) ?? false;
    });
  const covered = new Set([
    ...lines.flatMap((l) => l.itemLinks.map((k) => k.projectItemId)),
    ...items
      .filter((i) => groupFor(i.projectItemId, i.itemCode).length)
      .map((i) => i.projectItemId),
  ]);
  const billedChildren = new Set(
    branches
      .filter((b) => covered.has(b.row.projectItemId))
      .flatMap((b) => b.ancestors),
  );
  const answered = items.filter((i) => covered.has(i.projectItemId)).length;
  const queryTerm = queryText.trim().toLowerCase();
  const matches = branches.filter(
    ({ row: i }) =>
      (!queryTerm ||
        [i.itemCode, i.snapshotName, i.snapshotModelSpec]
          .join(' ')
          .toLowerCase()
          .includes(queryTerm)) &&
      (filter === 'all' ||
        (filter === 'answered') === covered.has(i.projectItemId)),
  );
  const keep = new Set(
    matches.flatMap((b) => [b.row.projectItemId, ...b.ancestors]),
  );
  const parents = branches
    .filter((b) => b.size && keep.has(b.row.projectItemId))
    .map((b) => b.row.projectItemId);
  const allExpanded =
    parents.length > 0 && parents.every((id) => tree.expanded.has(id));
  const visible = branches.filter(
    (b) =>
      keep.has(b.row.projectItemId) &&
      b.ancestors.every((id) => tree.expanded.has(id)),
  );
  const projectById = new Map(projectItems.map((pi) => [pi.id, pi]));
  const groupItemByAssembly = new Map<string, ProjectItemDto>();
  for (const pi of projectItems) {
    const ag = (pi.assemblyGroup ?? '').trim();
    if (ag && pi.itemKind === 'group' && !groupItemByAssembly.has(ag)) {
      groupItemByAssembly.set(ag, pi);
    }
  }
  const assemblyOf = (row: ScopeItemSnapshotDto) =>
    (row.assemblyGroup ?? projectById.get(row.projectItemId)?.assemblyGroup ?? '').trim();
  const roleOf = (row: ScopeItemSnapshotDto) =>
    row.itemRole ?? projectById.get(row.projectItemId)?.itemRole ?? (row.parentId ? 'accessory' : 'main');
  const assemblyStats = new Map<string, { total: number; answered: number }>();
  for (const it of items) {
    const ag = assemblyOf(it);
    if (!ag) continue;
    const prev = assemblyStats.get(ag) ?? { total: 0, answered: 0 };
    prev.total += 1;
    if (covered.has(it.projectItemId)) prev.answered += 1;
    assemblyStats.set(ag, prev);
  }
  const geometries = computeVisibleTreeGeometry(
    visible,
    (b) => b.depth + (assemblyOf(b.row) ? 1 : 0),
  );
  const rows = (render?: (item: ScopeItemSnapshotDto) => React.ReactNode) => {
    const shownAgHeaders = new Set<string>();
    const out: React.ReactNode[] = [];
    visible.forEach((b, i) => {
      const ag = assemblyOf(b.row);
      if (ag && !shownAgHeaders.has(ag)) {
        shownAgHeaders.add(ag);
        const grpDto = groupItemByAssembly.get(ag);
        const st = assemblyStats.get(ag);
        out.push(
          <tr
            key={`scope-ag-${ag}`}
            className="bg-white border-y border-slate-200"
            style={{ display: 'flex', alignItems: 'center', gap: '8px', padding: '7px 12px' }}
          >
            <td colSpan={5} style={{ display: 'flex', alignItems: 'center', gap: '8px', padding: 0, flexWrap: 'wrap' }}>
              {grpDto?.itemCode && (
                <span className="font-mono text-xs font-bold text-slate-700">{grpDto.itemCode}</span>
              )}
              <span className="rounded border border-slate-300 bg-slate-100 px-1.5 py-0 text-xs font-semibold text-slate-800">
                机组
              </span>
              <strong className="text-xs font-bold text-slate-950">{ag}</strong>
              {st && (
                <span className="text-xs text-slate-500 tabular-nums">
                  {equipmentOnly
                    ? `共 ${st.total} 项`
                    : `已对应 ${st.answered}/${st.total} 项`}
                </span>
              )}
            </td>
          </tr>,
        );
      }
      const isSharedAcc = Boolean(ag) && !b.row.parentId && roleOf(b.row) === 'accessory';
      const isDeactivated = projectById.get(b.row.projectItemId)?.status === 'inactive';
      out.push(
        <SentEquipment
          key={b.row.id}
          item={b.row}
          index={branches.indexOf(b)}
          tree={tree}
          count={
            branches.filter(
              (c) =>
                c.ancestors.at(-1) === b.row.projectItemId &&
                keep.has(c.row.projectItemId),
            ).length
          }
          geometry={geometries[i]}
          isSharedAccessory={isSharedAcc}
          isDeactivated={isDeactivated}
          accessoryNames={render && accessoryNames.get(b.row.itemCode)}
          response={render?.(b.row)}
        />,
      );
    });
    return out;
  };
  const changeFilter = (text: string, mode: typeof filter) => {
    setQueryText(text);
    setFilter(mode);
    searching.reset(
      branches.filter((b) => b.size).map((b) => b.row.projectItemId),
    );
  };
  const toolbar = (
    <div className="eq-tree-tools">
      <strong className="eq-tree-count">
        {equipmentOnly ? '设备清单' : historical ? '历史发函' : '本轮询价'}{' '}
        {items.length} 项{equipmentOnly && historical ? ' · 历史发函' : ''}
      </strong>
      {!equipmentOnly &&
        (['all', 'answered', 'waiting'] as const).map((k) => (
          <button
            type="button"
            key={k}
            aria-pressed={filter === k}
            onClick={() => changeFilter(queryText, k)}
          >
            {k === 'all'
              ? '全部'
              : k === 'answered'
                ? '已对应 ' + answered
                : '未对应 ' + (items.length - answered)}
          </button>
        ))}
      <input
        type="search"
        aria-label="查找询价设备"
        placeholder="查编号、设备或规格"
        value={queryText}
        onChange={(e) => changeFilter(e.target.value, filter)}
      />
      {parents.length > 0 && (
        <button
          type="button"
          onClick={() => tree.reset(allExpanded ? [] : parents)}
        >
          {allExpanded ? '收起子项' : '只看子项'}
        </button>
      )}
    </div>
  );
  if (equipmentOnly)
    return (
      <section className="sent-equipment" aria-label="发函设备清单">
        {toolbar}
        <div className="overflow-x-auto rounded-xl border border-zinc-200 bg-white">
          <table
            className="supplier-quote-table sent-list"
            aria-label="发函设备与技术资料"
          >
            <thead>
              <tr>
                <th>#</th>
                <th className="eq-number">采购编号</th>
                <th>
                  <span className="eq-code-inline">采购编号 / </span>设备名称
                </th>
                <th>初选规格</th>
                <th>数量 / 功率</th>
              </tr>
            </thead>
            <tbody>{rows()}</tbody>
          </table>
          {!visible.length && <p className="p-3 text-xs">没有匹配的设备</p>}
        </div>
      </section>
    );
  const hosts = new Set(
    lines
      .filter((l) => l.itemLinks.some((k) => ids.has(k.projectItemId)))
      .map((l) => l.id),
  );
  const roots = new Map(source.roots.map((n) => [n.line.id, n]));
  const price = (l: QuoteLineDto) =>
    l.responseType === 'not_offered'
      ? '明确不供'
      : l.responseType === 'tech_only'
        ? '仅技术'
        : !canViewPrice
          ? ''
          : l.pricingRole === 'included_in_line'
            ? '已含'
            : l.pricingRole === 'free_of_charge'
              ? '赠送'
              : l.supplierLineTotalMinor != null && version
                ? formatYuanClean(
                    l.supplierLineTotalMinor,
                    version.minorUnit,
                    version.currency,
                  )
                : '未列合价';
  const nested = (node: QuoteLineTreeNode<QuoteLineDto>): React.ReactNode => {
    const l = node.line;
    const kind = originHierarchyMeta(meta[l.id], l);
    const subNodes = node.children.filter((n) => !hosts.has(n.line.id));
    const priceText = price(l);
    return (
      <div key={l.id} className="eq-inline-branch">
        <div>
          {l.supplierItemName}{' '}
          {kind.partLabel && <span className={partChipClass(kind.partKind)}>{kind.partLabel}</span>}
          <span className="ml-2 tabular-nums">
            {formatQtyWithUnit(l.quantityRaw ?? l.quantityNum, l.unit)}
            {priceText ? ` · ${priceText}` : ''}
            {canViewPrice && kind.costLabel ? ` ${kind.costLabel}` : ''}
          </span>
        </div>
        {subNodes.length > 0 && <div className="eq-inline-tree">{subNodes.map(nested)}</div>}
      </div>
    );
  };
  const response = (l: QuoteLineDto, itemId: string) => {
    const links = l.itemLinks.filter((k) => ids.has(k.projectItemId));
    const first = links[0];
    const children =
      roots.get(l.id)?.children.filter((n) => !hosts.has(n.line.id)) ?? [];
    const fields = includedFields(sheet, l.id);
    const count = children.length + fields.length;
    const group = canViewPrice
      ? explainPrice(l, lines, meta[l.id], (n) =>
          formatYuanClean(n, version!.minorUnit, version!.currency),
        )
      : { groupTotal: null };
    const primary = first?.projectItemId === itemId;
    const rightSummary = !primary
      ? '合报见 ' + first?.itemCode
      : canViewPrice && group.groupTotal != null
        ? '组价 ' +
          formatYuanClean(
            group.groupTotal,
            version!.minorUnit,
            version!.currency,
          )
        : price(l);
    return (
      <div key={l.id} className="space-y-1">
        <div className="flex flex-wrap justify-between gap-1">
          <strong>
            {l.supplierItemName} ·{' '}
            {formatQtyWithUnit(l.quantityRaw ?? l.quantityNum, l.unit)}
          </strong>
          {rightSummary ? <span className="tabular-nums">{rightSummary}</span> : null}
        </div>
        {l.supplierSpecText && <OneLine text={l.supplierSpecText} />}
        {primary && links.length > 1 && (
          <div>合报 · {links.map((k) => k.itemCode).join('、')}</div>
        )}
        {primary && count > 0 && (
          <details>
            <summary className="cursor-pointer py-1">
              {canViewPrice ? '报价组成' : '设备组成'} · {count} 项明细
            </summary>
            {canViewPrice && group.groupTotal != null && <div>主机价 {price(l)}</div>}
            <div className="eq-inline-tree">
              {children.map(nested)}
              {fields.map((f) => (
                <div key={f.id} className="eq-inline-branch">
                  {f.label.split(' · ').slice(1).join(' · ')}{' '}
                  <span
                    className={partChipClass(
                      f.label.startsWith('厂家配套') ? 'accessory' : 'split',
                    )}
                  >
                    {f.label.split(' · ')[0]}
                  </span>{' '}
                  {f.value}
                </div>
              ))}
            </div>
          </details>
        )}
      </div>
    );
  };
  return (
    <section className="eq-tree-scope text-xs">
      {toolbar}
      <div className="overflow-x-auto rounded-lg border">
        <table
          className="supplier-quote-table scope-list"
          aria-label="发函设备与厂家响应"
        >
          <thead>
            <tr>
              <th>#</th>
              <th className="eq-number">采购编号</th>
              <th>
                <span className="eq-code-inline">采购编号 / </span>我方询价
              </th>
              <th>数量 / 功率</th>
              <th>厂家响应 {canViewPrice && version ? '· ' + version.currency : ''}</th>
            </tr>
          </thead>
          <tbody>
            {rows((i) => {
              const matched = lines.filter((l) =>
                l.itemLinks.some((k) => k.projectItemId === i.projectItemId),
              );
              const grouped = groupFor(i.projectItemId, i.itemCode);
              const notes = lines.filter(
                (l) => meta[l.id]?.evidenceCode === i.itemCode,
              );
              return (
                <>
                  {matched.map((l) => response(l, i.projectItemId))}
                  {accessories.has(i.itemCode) && (
                    <details className="text-xs text-zinc-600">
                      <summary className="cursor-pointer py-1">{accessories.get(i.itemCode)?.map(n=>n.line.supplierItemName).join('、')}</summary>
                      <div className="eq-inline-tree">{accessories.get(i.itemCode)?.map(nested)}</div>
                    </details>
                  )}
                  {grouped.map((l) => (
                    <div key={l.id}>
                      {l.supplierItemName} ·{' '}
                      {meta[l.id].groupCodes?.map(shortItemCode).join('、')}{' '}
                      合报
                      {(() => {
                        const firstGroupId =
                          l.groupItemIds?.[0] ?? meta[l.id]?.groupItemIds?.[0];
                        return firstGroupId
                          ? firstGroupId === i.projectItemId
                          : meta[l.id].groupCodes?.[0] === i.itemCode;
                      })() && (
                        <>
                          {' '}
                          · 共 {formatQtyWithUnit(l.quantityRaw ?? l.quantityNum, l.unit)}
                          {price(l) ? ` · ${price(l)}` : ''}
                        </>
                      )}
                    </div>
                  ))}
                  {!matched.length && !grouped.length && (
                    <span className="text-zinc-500">
                      {billedChildren.has(i.projectItemId)
                        ? canViewPrice
                          ? '按子项报价'
                          : '按子项对应'
                        : canViewPrice
                          ? '未单独报价'
                          : '未单独对应'}
                    </span>
                  )}
                  {notes.map((l) => (
                    <div key={l.id}>{meta[l.id].note}</div>
                  ))}
                </>
              );
            })}
            {source.roots.filter(n=>meta[n.line.id]?.partKind==='accessory' && !meta[n.line.id]?.accessoryParentCode).map(n=>(
              <tr key={n.line.id}><td colSpan={4}>{n.line.supplierSpecText} · {formatQtyWithUnit(n.line.quantityRaw ?? n.line.quantityNum, n.line.unit)}</td><td>{nested(n)}</td></tr>
            ))}
          </tbody>
        </table>
        {!visible.length && <p className="p-3">没有匹配的设备</p>}
      </div>
    </section>
  );
}
