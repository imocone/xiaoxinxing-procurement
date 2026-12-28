import React from 'react';
import type { FieldChange, LineDiff, VersionDiff } from '@shared/version-diff';
import { formatVersionTag } from '@shared/version-format';
import { formatMinorCompactBigInt } from '@shared/money';
import type { ReviewField } from '@shared/review';

export function ChangeSummary({ diff: d }: { diff: VersionDiff }) {
  const delta = d.totalDeltaMinor;
  const addedRows = Object.values(d.lineDiffsById).filter((row) =>
    row.fields.some((field) => field.status === 'added'),
  ).length;
  const priceText =
    delta === null
      ? '总价不可比'
      : delta === '0'
        ? '总价不变'
        : (delta.startsWith('-') ? '−' : '+') +
          formatMinorCompactBigInt(delta.replace(/^-/, ''), d.minorUnit, d.currency);
  const structureChanged =
    !d.priceChangedCount &&
    d.changedLineIds.some((id) => d.lineDiffsById[id].status === 'structure_changed');
  const provenance =
    d.baselineSource !== 'snapshotFields'
      ? d.previousSnapshot
        ? '本版用工作摘录'
        : d.currentSnapshot
          ? '前版用工作摘录'
          : '两版均用工作摘录'
      : null;
  const concise = [
    priceText,
    structureChanged && '明细构成变化',
    d.priceChangedCount && `调价 ${d.priceChangedCount} 项`,
    addedRows && `${addedRows} 台补参数`,
    !addedRows && d.paramUpdatedCount && `更新参数 ${d.paramUpdatedCount} 项`,
    !addedRows && !d.paramUpdatedCount && d.paramRemovedCount && `未载明参数 ${d.paramRemovedCount} 项`,
    d.lineAddedCount && `新增 ${d.lineAddedCount} 行`,
    d.lineRemovedCount && `删减 ${d.lineRemovedCount} 行`,
    d.commercialChangedCount && `条款 ${d.commercialChangedCount} 项`,
    d.documentDiff.received.length && `新交 ${d.documentDiff.received.length} 份`,
    d.documentDiff.removed.length && `移除 ${d.documentDiff.removed.length} 份`,
  ]
    .filter(Boolean)
    .join(' · ');
  const detail = [
    priceText,
    structureChanged && '明细构成有变化',
    d.priceChangedCount && `调价 ${d.priceChangedCount} 项`,
    addedRows && `${addedRows} 台新增参数`,
    d.paramUpdatedCount && `更新参数 ${d.paramUpdatedCount} 项`,
    d.paramRemovedCount && `未载明参数 ${d.paramRemovedCount} 项`,
    d.lineAddedCount && `新增 ${d.lineAddedCount} 行`,
    d.lineRemovedCount && `删减 ${d.lineRemovedCount} 行`,
    d.commercialChangedCount && `条款变化 ${d.commercialChangedCount} 项`,
    d.documentDiff.received.length && `新交 ${d.documentDiff.received.length} 份`,
    d.documentDiff.removed.length && `移除 ${d.documentDiff.removed.length} 份`,
    provenance,
  ]
    .filter(Boolean)
    .join(' · ');
  return (
    <span
      className="rounded bg-slate-100 px-2 py-0.5 text-xs text-slate-700"
      title={detail !== concise ? `较 ${formatVersionTag(d.previousVersionNo)}：${detail}` : undefined}
    >
      较 {formatVersionTag(d.previousVersionNo)}：{concise}
    </span>
  );
}

const fieldText = (f: FieldChange) =>
  f.status === 'added' ? '本版新增' : f.status === 'removed' ? '本版未载明' : '已更新';
export function FieldMark({ change, field }: { change?: FieldChange; field?: ReviewField }) {
  if (!change || (field && (field.value.trim() !== change.current || field.label !== change.label)))
    return null;
  return (
    <span
      className="ml-1 text-xs font-normal text-slate-600"
      title={change.previous ? '原 ' + change.previous : undefined}
    >
      {fieldText(change)}
    </span>
  );
}

export function LineMark({ line, snapshot }: { line?: LineDiff; snapshot?: boolean }) {
  if (!line || line.status === 'unchanged') return null;
  const labels = [
    line.status === 'added' && '本版新增',
    line.status === 'structure_changed' && '明细构成有变化',
    line.spec && '名称或规格更新',
    line.quantity && '数量或单位更新',
    line.fields.length && `参数变化 ${line.fields.length} 项`,
    line.receivedDocumentIds.length && '本版新交原件',
  ]
    .filter(Boolean)
    .join(' · ');
  if (!labels) return null;
  const valueLabel = snapshot ? '，发布值 ' : '，工作摘录 ';
  const info = [
    line.spec && '原 ' + (line.spec.previous || '未载明'),
    line.quantity && '原 ' + (line.quantity.previous || '未载明'),
    ...line.fields.map(
      (f) =>
        f.label +
        ' · ' +
        fieldText(f) +
        (f.previous ? '，原 ' + f.previous : '') +
        (f.current ? valueLabel + f.current : ''),
    ),
  ].filter(Boolean);
  if (!info.length) return <span className="text-xs font-normal text-slate-600">{labels}</span>;
  return (
    <details className="min-w-0 text-xs font-normal text-slate-600">
      <summary className="cursor-pointer">{labels}</summary>
      {info.map((text, i) => (
        <div className="whitespace-normal break-words" key={i}>
          {text}
        </div>
      ))}
    </details>
  );
}

export function OldPrice({ line, diff }: { line?: LineDiff; diff: VersionDiff }) {
  if (!line?.price && !line?.unitPrice) return null;
  return (
    <span className="block text-xs font-normal text-slate-500">
      {line.price
        ? '原 ' +
          (line.price.previous == null
            ? '未列合价'
            : formatMinorCompactBigInt(
                line.price.previous,
                diff.previousMinorUnit,
                diff.previousCurrency,
              ))
        : '原单价 ' + (line.unitPrice?.previous ?? '未列')}
    </span>
  );
}

export function TermChanges({ diff }: { diff: VersionDiff }) {
  return (
    <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-slate-600">
      {diff.commercialDiffs.map((f) => (
        <span key={f.key}>
          {f.label} · {fieldText(f)}
          {f.previous && '，原 ' + f.previous}
          {f.current && (f.fieldId && !diff.currentSnapshot ? '，工作摘录 ' : '，本版 ') + f.current}
        </span>
      ))}
    </div>
  );
}

export function RemovedLines({ diff, onlyChanged }: { diff: VersionDiff; onlyChanged: boolean }) {
  const [expanded, setExpanded] = React.useState<boolean>();
  if (!diff.removedLines.length) return null;
  const open = expanded ?? onlyChanged;
  return (
    <div className="border-t border-slate-200 px-3 py-2 text-xs text-slate-600">
      <button type="button" aria-expanded={open} onClick={() => setExpanded(!open)}>
        {open ? '收起' : '展开'} · 本版不再提供 ({diff.removedLines.length})
      </button>
      {open && (
        <ul className="mt-1 divide-y divide-slate-100">
          {diff.removedLines.map((l) => (
            <li key={l.id} className="flex justify-between gap-2 py-1">
              <span>
                {[
                  l.itemLinks
                    .map((i) => i.itemCode)
                    .filter(Boolean)
                    .join('、'),
                  l.supplierItemName,
                  l.supplierSpecText,
                  [l.quantityRaw ?? l.quantityNum, l.unit].join(''),
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </span>
              <span className="shrink-0 tabular-nums">
                原{' '}
                {formatMinorCompactBigInt(
                  l.supplierLineTotalMinor,
                  diff.previousMinorUnit,
                  diff.previousCurrency,
                )}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
