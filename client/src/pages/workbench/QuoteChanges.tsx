import React from 'react';
import type {
  ComparableBaseVersion,
  FieldChange,
  LineDiff,
  TermDiff,
  VersionDiff,
} from '@shared/version-diff';
import type { DocumentDto, QuoteLineDto } from '@shared/api.interface';
import { formatVersionTag } from '@shared/version-format';
import { formatMinorCompactBigInt } from '@shared/money';
import type { ReviewField } from '@shared/review';
import type { LinePricingBreakdown } from './quote-origin';
import { formatUnitPriceDisplay } from '@client/src/utils/format';
import { DiffComparisonTable, type DiffComparisonRow } from './DiffComparisonTable';

export type CompareTab = 'devices' | 'terms' | 'files';
export type CompareDeviceFilter = 'all' | 'price' | 'spec_params' | 'supply_structure' | 'added_removed';

const fieldText = (f: Pick<FieldChange, 'status'>) =>
  f.status === 'added' ? '本版新增' : f.status === 'removed' ? '本版未载明' : '已更新';

export function ChangeSummary({
  diff: d,
  onClick,
}: {
  diff: VersionDiff;
  onClick?: () => void;
}) {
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
  const structureChanged = d.highlights.structureChangedLineIds.length > 0;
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
    d.specChangedCount && `改型 ${d.specChangedCount} 项`,
    d.priceChangedCount && `调价 ${d.priceChangedCount} 项`,
    !d.priceChangedCount && d.qtyDrivenPriceCount && `调量 ${d.qtyDrivenPriceCount} 项`,
    structureChanged && '构成有改',
    addedRows && `${addedRows} 台补参数`,
    !addedRows && d.paramUpdatedCount && `改参数 ${d.paramUpdatedCount} 项`,
    d.lineAddedCount && `新增 ${d.lineAddedCount} 行`,
    d.lineRemovedCount && `未再列 ${d.lineRemovedCount} 行`,
    d.termChangedCount && `条款 ${d.termChangedCount} 项`,
    d.fileChangedCount && `文件 ${d.fileChangedCount} 份`,
  ]
    .filter(Boolean)
    .join(' · ');

  const detail = [
    priceText,
    d.scopeChangedBetweenVersions && '两版发函范围有变化',
    d.specChangedCount && `改型 ${d.specChangedCount} 项`,
    d.priceChangedCount && `调价 ${d.priceChangedCount} 项`,
    d.qtyDrivenPriceCount && `数量带动合价 ${d.qtyDrivenPriceCount} 项`,
    d.pricingStatusChangedCount && `计价状态变化 ${d.pricingStatusChangedCount} 项`,
    structureChanged && `构成变化 ${d.highlights.structureChangedLineIds.length} 项`,
    addedRows && `${addedRows} 台新增参数`,
    d.paramUpdatedCount && `更新参数 ${d.paramUpdatedCount} 项`,
    d.paramRemovedCount && `未载明参数 ${d.paramRemovedCount} 项`,
    d.lineAddedCount && `新增 ${d.lineAddedCount} 行`,
    d.lineRemovedCount && `本版不再提供 ${d.lineRemovedCount} 行`,
    d.commercialChangedCount && `商务条款 ${d.commercialChangedCount} 项`,
    d.technicalTermChangedCount && `技术通用条款 ${d.technicalTermChangedCount} 项`,
    d.documentDiff.received.length &&
      `${d.isDirectPrevious ? '本版新交' : '较该版新增'} ${d.documentDiff.received.length} 份`,
    d.documentDiff.removed.length &&
      `${d.isDirectPrevious ? '本版未沿用' : '本版未附'} ${d.documentDiff.removed.length} 份`,
    provenance,
  ]
    .filter(Boolean)
    .join(' · ');

  const label = `较 ${formatVersionTag(d.previousVersionNo)}：${concise}`;
  if (onClick) {
    return (
      <button
        type="button"
        onClick={onClick}
        className="rounded bg-slate-100 px-2 py-0.5 text-xs text-slate-700 hover:bg-slate-200/80 transition-colors tabular-nums"
        title={detail !== concise ? `较 ${formatVersionTag(d.previousVersionNo)}：${detail}（点击进入对照）` : '点击进入版本对照'}
      >
        {label}
      </button>
    );
  }
  return (
    <span
      className="rounded bg-slate-100 px-2 py-0.5 text-xs text-slate-700 tabular-nums"
      title={detail !== concise ? `较 ${formatVersionTag(d.previousVersionNo)}：${detail}` : undefined}
    >
      {label}
    </span>
  );
}

/** 修复 itemCode 拼接导致 FieldMark 失效：同时支持 fieldId 精确匹配与 label 文本匹配 */
export function FieldMark({ change, field }: { change?: FieldChange; field?: ReviewField }) {
  if (!change) return null;
  if (field) {
    const idMatched = Boolean(change.fieldId && field.id === change.fieldId);
    const labelMatched = field.label.trim() === change.label.trim();
    if (!idMatched && !labelMatched) return null;
    if (change.current != null && field.value.trim() !== change.current.trim()) return null;
  }
  return (
    <span
      className="ml-1 text-xs font-normal text-slate-500"
      title={change.previous ? '原 ' + change.previous : undefined}
    >
      {fieldText(change)}
    </span>
  );
}

/** 平时态单因配置轻标（每行最多 1 个极轻 12px 灰字，纯调价不显示） */
export function QuietLineBadge({ line }: { line?: LineDiff }) {
  if (!line?.quietBadge) return null;
  return (
    <span className="shrink-0 rounded bg-slate-100 px-1.5 py-0 text-xs font-normal text-slate-600">
      {line.quietBadge}
    </span>
  );
}

/** 对比态设备行内的精简提示（不自动炸开长文本，点行展开精工对照表） */
export function CompareLineHint({
  line,
  diff,
  expanded,
}: {
  line?: LineDiff;
  diff: VersionDiff;
  expanded: boolean;
}) {
  if (!line || line.status === 'unchanged') return null;

  const parts: string[] = [];
  if (line.structureConversion) {
    const conv = line.structureConversion;
    const prevSum =
      conv.previousTotalMinor != null
        ? formatMinorCompactBigInt(conv.previousTotalMinor, diff.previousMinorUnit, diff.previousCurrency)
        : null;
    const curSum =
      conv.currentTotalMinor != null
        ? formatMinorCompactBigInt(conv.currentTotalMinor, diff.minorUnit, diff.currency)
        : null;
    parts.push(
      conv.kind === 'split_from_group'
        ? `合报拆分${prevSum && curSum ? `（原合报 ${prevSum} → 现合计 ${curSum}）` : ''}`
        : `分项合报${prevSum && curSum ? `（原分项合计 ${prevSum} → 现合报 ${curSum}）` : ''}`,
    );
  } else if (line.status === 'structure_changed') {
    parts.push('计价构成有变化');
  }

  if (line.pricingChangeKind === 'became_unpriced') {
    parts.push('计价方式有变 · 本版未列价');
  } else if (line.pricingChangeKind === 'became_priced') {
    parts.push('本版开始单列计价');
  }
  if (line.supplyCondition) {
    parts.push('供货条件有改');
  }
  if (line.coverageQty && !line.quantity) {
    parts.push('覆盖数量有改');
  }
  if (line.fields.length > 0 && line.status !== 'added') {
    const allAdded = line.fields.every((f) => f.status === 'added');
    const preview = line.fields
      .slice(0, 3)
      .map((f) => f.label)
      .join('、');
    parts.push(
      `${allAdded ? `补齐参数 ${line.fields.length} 项` : `参数变动 ${line.fields.length} 项`}（${preview}${line.fields.length > 3 ? '等' : ''}）`,
    );
  }

  if (!parts.length) return null;
  const hasExpandableDetails =
    line.fields.length > 0 || Boolean(line.supplyCondition) || Boolean(line.coverageQty);

  return (
    <div className="mt-0.5 text-xs font-normal text-slate-500">
      <span>{parts.join(' · ')}</span>
      {hasExpandableDetails && (
        <span className="ml-1.5 whitespace-nowrap text-blue-700">{expanded ? '收起对照' : '展开对照'}</span>
      )}
    </div>
  );
}

/** 仅在对比态展示的价格差额（严守 UI-COLORS.md：深钢蓝/中性灰，禁红绿） */
export function ComparePriceDelta({
  line,
  diff,
  currentPricing,
  previousPricing,
}: {
  line?: LineDiff;
  diff: VersionDiff;
  currentPricing?: LinePricingBreakdown;
  previousPricing?: LinePricingBreakdown;
}) {
  if (!line) return null;

  if (line.status === 'added') {
    return <span className="block text-xs font-normal text-slate-500">本版新增</span>;
  }

  if (line.structureConversion) {
    const conv = line.structureConversion;
    const prevSum =
      conv.previousTotalMinor != null
        ? formatMinorCompactBigInt(conv.previousTotalMinor, diff.previousMinorUnit, diff.previousCurrency)
        : null;
    if (prevSum) {
      return (
        <span className="block text-xs font-normal text-slate-500 tabular-nums">
          {conv.kind === 'split_from_group' ? `原合报 ${prevSum}` : `原分项合计 ${prevSum}`}
        </span>
      );
    }
    return null;
  }

  if (line.pricingChangeKind === 'became_unpriced') {
    const prevText =
      line.price?.previous != null
        ? formatMinorCompactBigInt(line.price.previous, diff.previousMinorUnit, diff.previousCurrency)
        : null;
    return (
      <span className="block text-xs font-normal text-slate-500 tabular-nums">
        {prevText ? `原 ${prevText} · 本版未列价` : '本版未列价'}
      </span>
    );
  }

  if (line.pricingChangeKind === 'became_priced') {
    return <span className="block text-xs font-normal text-slate-500">原未列价</span>;
  }

  // 主机带必选配套时，优先对照含配合计，不把旧主项错贴在新含配合计下
  const hasAddon = Boolean(
    currentPricing?.addonMinor != null && currentPricing?.totalMinor != null,
  );
  if (hasAddon && currentPricing?.totalMinor != null && previousPricing?.totalMinor != null) {
    const prevTotal = previousPricing.totalMinor;
    const curTotal = currentPricing.totalMinor;
    if (prevTotal !== curTotal && diff.currency === diff.previousCurrency && diff.minorUnit === diff.previousMinorUnit) {
      const delta = BigInt(curTotal) - BigInt(prevTotal);
      const sign = delta < 0n ? '−' : '+';
      const absStr = (delta < 0n ? -delta : delta).toString();
      return (
        <div className="mt-0.5 text-xs font-normal tabular-nums">
          <div className="text-slate-500">
            原含配 {formatMinorCompactBigInt(prevTotal, diff.previousMinorUnit, diff.previousCurrency)}
          </div>
          <div className="font-medium text-[var(--m-graphite-dark)]">
            {sign}
            {formatMinorCompactBigInt(absStr, diff.minorUnit, diff.currency)}
          </div>
        </div>
      );
    }
  }

  if (!line.price && !line.unitPrice) return null;

  const prevTotalText =
    line.price && line.price.previous != null
      ? formatMinorCompactBigInt(line.price.previous, diff.previousMinorUnit, diff.previousCurrency)
      : null;

  let deltaText: string | null = null;
  if (line.price?.deltaMinor && line.price.deltaMinor !== '0') {
    const neg = line.price.deltaMinor.startsWith('-');
    const absText = formatMinorCompactBigInt(
      line.price.deltaMinor.replace(/^-/, ''),
      diff.minorUnit,
      diff.currency,
    );
    const pctText =
      line.price.deltaPct != null
        ? ` (${line.price.deltaPct.startsWith('-') ? '' : '+'}${line.price.deltaPct}%)`
        : '';
    deltaText = `${neg ? '−' : '+'}${absText}${pctText}`;
  }

  const showUnitPriceDiff = (() => {
    if (!line.unitPrice) return false;
    if (!prevTotalText) return true;
    // 数量为 1 且未变时，单价与合价完全等价，不重复多印一行“原单价”
    const prevQty = line.previousLineSummary?.quantityText?.trim() ?? '';
    const isSingleUnitUnchanged = !line.quantity && /^1(?:\s+\S+)?$/.test(prevQty);
    return !isSingleUnitUnchanged;
  })();

  return (
    <div className="mt-0.5 text-xs font-normal tabular-nums">
      {prevTotalText && (
        <div className="text-slate-500">
          原 {prevTotalText}
          {line.pricingChangeKind === 'qty_driven_total' ? '（数量变动）' : ''}
        </div>
      )}
      {deltaText && <div className="font-medium text-[var(--m-graphite-dark)]">{deltaText}</div>}
      {showUnitPriceDiff && line.unitPrice && (
        <div className="text-slate-500">
          原单价 {line.unitPrice.previous ? formatUnitPriceDisplay(line.unitPrice.previous) : '未列'}
        </div>
      )}
    </div>
  );
}

/** 对比态设备行展开时的单机参数与供货对照表 */
export function LineDetailDiffPanel({
  line,
  diff,
  docs,
  onPreviewDoc,
}: {
  line: LineDiff;
  diff: VersionDiff;
  docs?: readonly DocumentDto[];
  onPreviewDoc?: (id: string) => void;
}) {
  // 整台设备为本版新增时，上版无此设备，直接查看下方本版参数卡片即可，不再重复铺一整张“未载明 → 本版值”对照表
  if (line.status === 'added') return null;

  const rows: DiffComparisonRow[] = [];

  if (line.supplyCondition) {
    rows.push({
      key: 'supply-condition',
      label: '供货与备注',
      badge: !line.supplyCondition.previous
        ? '新增'
        : !line.supplyCondition.current
          ? '未载明'
          : '已改',
      previous: line.supplyCondition.previous,
      current: line.supplyCondition.current,
      status: !line.supplyCondition.previous
        ? 'added'
        : !line.supplyCondition.current
          ? 'removed'
          : 'updated',
    });
  }

  if (line.coverageQty) {
    rows.push({
      key: 'coverage-qty',
      label: '覆盖数量',
      badge: '已改',
      previous: line.coverageQty.previous,
      current: line.coverageQty.current,
      status: !line.coverageQty.previous
        ? 'added'
        : !line.coverageQty.current
          ? 'removed'
          : 'updated',
    });
  }

  const docById = new Map((docs ?? []).map((d) => [d.id, d]));
  const renderPin = (pins?: FieldChange['currentPins']) => {
    const first = pins?.[0];
    if (!first) return null;
    const doc = docById.get(first.documentId);
    const label = doc ? `${doc.fileName.slice(0, 12)} P.${first.page}` : `P.${first.page}`;
    if (onPreviewDoc) {
      return (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onPreviewDoc(first.documentId);
          }}
          className="text-xs text-blue-700 hover:underline"
          title={doc ? `${doc.fileName} 第 ${first.page} 页` : undefined}
        >
          {label}
        </button>
      );
    }
    return <span className="text-xs text-slate-400">{label}</span>;
  };

  for (const f of line.fields) {
    rows.push({
      key: f.key,
      label: f.displayLabel || f.label,
      badge: f.status === 'added' ? '新增' : f.status === 'removed' ? '未载明' : '已改',
      previous: f.previous,
      current: f.current,
      status: f.status,
      previousMeta: renderPin(f.previousPins),
      currentMeta: renderPin(f.currentPins),
    });
  }

  if (!rows.length) return null;

  return (
    <div className="mb-2.5">
      <DiffComparisonTable
        itemHeader="参数 / 供货"
        previousHeader={`${formatVersionTag(diff.previousVersionNo)} 原载`}
        currentHeader={diff.currentSnapshot ? '本版发布值' : '本版工作摘录'}
        rows={rows}
      />
    </div>
  );
}

function formatBaseOptionLabel(opt: ComparableBaseVersion): string {
  const tag = formatVersionTag(opt.supplierVersionNo);
  const role = opt.isDirectPrevious ? '上一版' : opt.supplierVersionNo === 1 ? '首报' : '更早版本';
  const datePart = opt.quoteDate ? ` · ${opt.quoteDate}` : '';
  return `${tag} ${role}${datePart}`;
}

/** 单行紧凑版本对比控制带 + 重点快捷定位 */
export function VersionCompareBar({
  currentVersionNo,
  diff,
  activeTab,
  onTabChange,
  onChangeBaseVersion,
  onExit,
  onJumpToLine,
  onJumpToRemoved,
}: {
  currentVersionNo: number;
  diff: VersionDiff;
  activeTab: CompareTab;
  onTabChange: (tab: CompareTab) => void;
  onChangeBaseVersion: (baseVersionId: string) => void;
  onExit: () => void;
  onJumpToLine: (lineId: string) => void;
  onJumpToRemoved: () => void;
}) {
  const [specIdx, setSpecIdx] = React.useState(0);
  const currentTag = formatVersionTag(currentVersionNo);
  const prevTag = formatVersionTag(diff.previousVersionNo);
  const delta = diff.totalDeltaMinor;
  const totalDeltaText =
    delta === null
      ? '总价不可比'
      : delta === '0'
        ? '总价不变'
        : `${delta.startsWith('-') ? '−' : '+'}${formatMinorCompactBigInt(
            delta.replace(/^-/, ''),
            diff.minorUnit,
            diff.currency,
          )}${diff.totalDeltaPct ? ` (${diff.totalDeltaPct.startsWith('-') ? '' : '+'}${diff.totalDeltaPct}%)` : ''}`;

  const tabs: Array<{ id: CompareTab; label: string; count: number }> = [
    { id: 'devices', label: '设备变化', count: diff.deviceChangedCount },
    { id: 'terms', label: '条款变化', count: diff.termChangedCount },
    { id: 'files', label: '文件变化', count: diff.fileChangedCount },
  ];

  const topPrice = diff.highlights.topPriceImpacts[0];
  const hasHighlights =
    activeTab === 'devices' &&
    (Boolean(topPrice) ||
      diff.highlights.specChangedLineIds.length > 0 ||
      diff.highlights.supplyChangedLineIds.length > 0 ||
      diff.highlights.removedCount > 0);

  return (
    <div className="quote-compare-bar rounded-lg border border-slate-200 bg-slate-50/90 px-3 py-2 space-y-1.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <span className="font-semibold text-slate-900">厂家报价变化</span>
          {diff.comparableBaseVersions.length > 1 ? (
            <span className="inline-flex items-center gap-1.5 text-slate-600">
              <span>{currentTag} 对比</span>
              <select
                aria-label="选择对比的历史基准版本"
                value={diff.previousVersionId}
                onChange={(e) => onChangeBaseVersion(e.target.value)}
                className="quote-compare-select h-7 rounded-md border border-slate-200 bg-white px-2 text-xs font-medium text-slate-900 focus:border-blue-600 focus:outline-none"
              >
                {diff.comparableBaseVersions.map((opt) => (
                  <option key={opt.id} value={opt.id}>
                    {formatBaseOptionLabel(opt)}
                  </option>
                ))}
              </select>
            </span>
          ) : (
            <span className="text-slate-600 tabular-nums">
              {prevTag} → {currentTag}
            </span>
          )}
          <span className="font-medium text-[var(--m-graphite-dark)] tabular-nums">
            {totalDeltaText}
          </span>
          {diff.scopeChangedBetweenVersions && (
            <span
              className="rounded bg-slate-200/80 px-1.5 py-0.5 text-xs text-slate-700"
              title="两版报价所依据的发函清单范围不同，金额与增删变化请结合清单变更一并核对"
            >
              两版发函范围有变化
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div
            role="tablist"
            aria-label="版本差异分类"
            className="inline-flex items-center rounded-md border border-slate-200 bg-slate-100/80 p-0.5"
          >
            {tabs.map((tab) => {
              const active = activeTab === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => onTabChange(tab.id)}
                  className={`quote-compare-tab rounded px-2.5 text-xs font-medium tabular-nums transition-colors ${
                    active
                      ? 'bg-white text-slate-900 shadow-xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  {tab.label} {tab.count}
                </button>
              );
            })}
          </div>
          <button
            type="button"
            onClick={onExit}
            className="quote-compare-exit px-1.5 text-xs text-slate-500 hover:text-slate-900"
          >
            退出对比
          </button>
        </div>
      </div>

      {hasHighlights && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-slate-200/70 pt-1.5 text-xs text-slate-600 tabular-nums">
          <span className="text-slate-400">重点定位：</span>
          {topPrice && (
            <button
              type="button"
              onClick={() => onJumpToLine(topPrice.lineId)}
              className="text-blue-700 hover:underline"
              title="定位到可比金额变动最大的设备"
            >
              金额变动最大 {topPrice.label}{' '}
              {topPrice.deltaMinor.startsWith('-') ? '−' : '+'}
              {formatMinorCompactBigInt(
                topPrice.deltaMinor.replace(/^-/, ''),
                diff.minorUnit,
                diff.currency,
              )}
              {topPrice.specChanged ? '（含改型）' : ''}
            </button>
          )}
          {diff.highlights.specChangedLineIds.length > 0 && (
            <button
              type="button"
              onClick={() => {
                const ids = diff.highlights.specChangedLineIds;
                const target = ids[specIdx % ids.length];
                setSpecIdx((n) => n + 1);
                onJumpToLine(target);
              }}
              className="text-blue-700 hover:underline"
              title="点击依次定位改型设备"
            >
              改型 {diff.highlights.specChangedLineIds.length} 项
            </button>
          )}
          {diff.highlights.supplyChangedLineIds.length > 0 && (
            <button
              type="button"
              onClick={() => onJumpToLine(diff.highlights.supplyChangedLineIds[0])}
              className="text-blue-700 hover:underline"
            >
              供货范围变化 {diff.highlights.supplyChangedLineIds.length} 项
            </button>
          )}
          {diff.highlights.removedCount > 0 && (
            <button
              type="button"
              onClick={onJumpToRemoved}
              className="text-blue-700 hover:underline"
            >
              本版未再列 {diff.highlights.removedCount} 项
            </button>
          )}
        </div>
      )}
    </div>
  );
}

/** 对比态「条款变化」分栏面板（商务 + 技术通用分节，使用精工三列对照表） */
export function TermDiffPanel({
  currentVersionNo,
  diff,
  docs,
  onPreviewDoc,
}: {
  currentVersionNo: number;
  diff: VersionDiff;
  docs?: readonly DocumentDto[];
  onPreviewDoc?: (id: string) => void;
}) {
  const prevTag = formatVersionTag(diff.previousVersionNo);
  const curTag = formatVersionTag(currentVersionNo);
  const docById = new Map((docs ?? []).map((d) => [d.id, d]));

  const renderPin = (pins?: TermDiff['currentPins']) => {
    const first = pins?.[0];
    if (!first) return null;
    const doc = docById.get(first.documentId);
    const label = doc ? `P.${first.page}` : `P.${first.page}`;
    if (onPreviewDoc) {
      return (
        <button
          type="button"
          onClick={() => onPreviewDoc(first.documentId)}
          className="text-xs text-blue-700 hover:underline"
          title={doc ? `${doc.fileName} 第 ${first.page} 页` : undefined}
        >
          {label}
        </button>
      );
    }
    return <span className="text-xs text-slate-400">{label}</span>;
  };

  const toRows = (list: readonly TermDiff[]): DiffComparisonRow[] =>
    list.map((t) => {
      const notes: React.ReactNode[] = [];
      if (t.conflict) {
        notes.push(
          <span key="conflict" className="text-amber-800">
            表头与摘录不一致：表头写「{t.conflict.headerValue}」，摘录写「{t.conflict.extractValue}」
          </span>,
        );
      }
      if (t.hasWorkingDrift && t.workingValue) {
        notes.push(
          <span key="drift" className="text-slate-600">
            当前工作摘录已人工修订为：{t.workingValue}
          </span>,
        );
      }
      if (t.status === 'removed') {
        notes.push(
          <span key="removed" className="text-slate-500">
            {prevTag} 有载明、{curTag} 未写明（请核实是否沿用、变更或漏录）
          </span>,
        );
      }
      return {
        key: t.key,
        label: t.label,
        badge: t.status === 'added' ? '新增' : t.status === 'removed' ? '未载明' : '已改',
        previous: t.previous,
        current: t.current,
        status: t.status,
        previousMeta: renderPin(t.previousPins),
        currentMeta: renderPin(t.currentPins),
        note: notes.length ? <div className="space-y-0.5">{notes}</div> : undefined,
      };
    });

  if (!diff.allTermDiffs.length) {
    return (
      <div className="rounded-lg border border-slate-200 bg-white px-4 py-6 text-center text-xs text-slate-500">
        {curTag} 与 {prevTag} 的商务及技术通用条款实质一致，无变化项。
      </div>
    );
  }

  return (
    <div className="space-y-3">
      {diff.commercialDiffs.length > 0 && (
        <section className="space-y-1.5">
          <h4 className="px-0.5 text-xs font-semibold text-slate-700">
            商务条款变化（{diff.commercialDiffs.length}）
          </h4>
          <DiffComparisonTable
            itemHeader="商务条款"
            previousHeader={`${prevTag} 原载`}
            currentHeader={`${curTag} 本版`}
            rows={toRows(diff.commercialDiffs)}
          />
        </section>
      )}
      {diff.technicalTermDiffs.length > 0 && (
        <section className="space-y-1.5">
          <h4 className="px-0.5 text-xs font-semibold text-slate-700">
            技术协议通用条款与整线条件变化（{diff.technicalTermDiffs.length}）
          </h4>
          <DiffComparisonTable
            itemHeader="技术条款"
            previousHeader={`${prevTag} 原载`}
            currentHeader={`${curTag} 本版`}
            rows={toRows(diff.technicalTermDiffs)}
          />
        </section>
      )}
    </div>
  );
}

/** 对比态「文件变化」分栏面板（严格区分相邻新交 vs 跨版新增） */
export function FileDiffPanel({
  diff,
  onPreviewDoc,
}: {
  diff: VersionDiff;
  onPreviewDoc: (id: string) => void;
}) {
  const prevTag = formatVersionTag(diff.previousVersionNo);
  const receivedHeading = diff.isDirectPrevious
    ? `本版新交（${diff.documentDiff.received.length} 份）`
    : `较 ${prevTag} 新增（${diff.documentDiff.received.length} 份）`;
  const removedHeading = diff.isDirectPrevious
    ? `本版未沿用（${diff.documentDiff.removed.length} 份）`
    : `${prevTag} 有、本版未附（${diff.documentDiff.removed.length} 份）`;
  const carriedText = diff.isDirectPrevious
    ? `另有 ${diff.documentDiff.carried.length} 份沿用 ${prevTag} 原件（未变）`
    : `另有 ${diff.documentDiff.carried.length} 份两版共有原件`;

  if (!diff.documentDiff.received.length && !diff.documentDiff.removed.length) {
    return (
      <div className="rounded-lg border border-slate-200 bg-white px-4 py-6 text-center text-xs text-slate-500">
        与 {prevTag} 挂接的有效原件完全一致（共 {diff.documentDiff.carried.length} 份）。
      </div>
    );
  }

  return (
    <div className="rounded-lg border border-slate-200 bg-white p-3.5 text-xs space-y-3">
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        <div className="space-y-1.5">
          <div className="font-semibold text-slate-900">{receivedHeading}</div>
          {diff.documentDiff.received.length > 0 ? (
            <ul className="space-y-1">
              {diff.documentDiff.received.map((doc) => (
                <li key={doc.documentId} className="flex items-start gap-1.5">
                  <span className="text-slate-400 font-semibold">+</span>
                  <button
                    type="button"
                    onClick={() => onPreviewDoc(doc.documentId)}
                    className="text-left break-all text-blue-700 hover:underline"
                  >
                    {doc.fileName}
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <div className="text-slate-400">无</div>
          )}
        </div>
        <div className="space-y-1.5">
          <div className="font-semibold text-slate-600">{removedHeading}</div>
          {diff.documentDiff.removed.length > 0 ? (
            <ul className="space-y-1 text-slate-500">
              {diff.documentDiff.removed.map((doc) => (
                <li key={doc.documentId} className="flex items-start gap-1.5">
                  <span className="text-slate-400">−</span>
                  <span className="break-all line-through decoration-slate-300">
                    {doc.fileName}
                  </span>
                </li>
              ))}
            </ul>
          ) : (
            <div className="text-slate-400">无</div>
          )}
        </div>
      </div>
      {diff.documentDiff.carried.length > 0 && (
        <div className="border-t border-slate-100 pt-2 text-slate-500">
          {carriedText}
        </div>
      )}
    </div>
  );
}

/** 平时态商务/技术卡片底部的防减配极简折叠行（只在存在「本版未载明」条款时显示） */
export function UnmentionedTermsFooter({
  items,
  previousVersionNo,
}: {
  items: readonly TermDiff[];
  previousVersionNo: number;
}) {
  const [open, setOpen] = React.useState(false);
  if (!items.length) return null;
  const prevTag = formatVersionTag(previousVersionNo);

  return (
    <div className="mt-2.5 border-t border-slate-200 pt-2 text-xs text-slate-600">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="flex flex-wrap items-center gap-1.5 text-left text-slate-500 hover:text-slate-900"
      >
        <span>{open ? '▾' : '▸'}</span>
        <span>
          本版未载明（{items.length} 项：{items.map((it) => it.label).join('、')}）
        </span>
      </button>
      {open && (
        <div className="mt-2 space-y-1.5 pl-3 border-l-2 border-slate-200">
          {items.map((it) => (
            <div key={it.key} className="grid grid-cols-1 sm:grid-cols-[96px_minmax(0,1fr)] gap-x-3 gap-y-0.5 leading-5">
              <span className="font-medium text-slate-600">{it.label}</span>
              <div className="min-w-0 break-words text-slate-500">
                <span>{it.previous}</span>
                <span className="ml-1.5 text-slate-400">
                  （{prevTag} 原载，本版未写明）
                </span>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export function RemovedLines({
  diff,
  onlyChanged,
  searchTerm = '',
  sectionId,
}: {
  diff: VersionDiff;
  onlyChanged: boolean;
  searchTerm?: string;
  sectionId?: string;
}) {
  const [expanded, setExpanded] = React.useState<boolean>();
  const q = searchTerm.trim().toLowerCase();
  const visibleLines: QuoteLineDto[] = q
    ? diff.removedLines.filter((l) => {
        const meta = diff.removedLineMetaById[l.id];
        const haystack = (meta?.searchText ?? `${l.supplierItemName} ${l.supplierSpecText ?? ''}`).toLowerCase();
        return haystack.includes(q);
      })
    : diff.removedLines;

  if (!visibleLines.length) return null;
  const open = expanded ?? (onlyChanged || Boolean(q));

  return (
    <div id={sectionId} className="border-t border-slate-200 px-3 py-2 text-xs text-slate-600">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setExpanded(!open)}
        className="flex items-center gap-1.5 font-medium text-slate-600 hover:text-slate-900"
      >
        <span>{open ? '▾' : '▸'}</span>
        <span>本版不再提供 ({visibleLines.length})</span>
      </button>
      {open && (
        <ul className="mt-1.5 divide-y divide-slate-100 border-t border-slate-100">
          {visibleLines.map((l) => {
            const parentLabel = diff.removedLineMetaById[l.id]?.previousParentLabel;
            return (
              <li key={l.id} className="flex flex-wrap justify-between gap-2 py-1.5">
                <span className="min-w-0 break-words">
                  <span className="text-slate-500 line-through decoration-slate-300">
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
                  {parentLabel && (
                    <span className="ml-2 text-slate-400">原属 {parentLabel}</span>
                  )}
                </span>
                <span className="shrink-0 font-mono tabular-nums text-slate-500">
                  原{' '}
                  {l.supplierLineTotalMinor != null
                    ? formatMinorCompactBigInt(
                        l.supplierLineTotalMinor,
                        diff.previousMinorUnit,
                        diff.previousCurrency,
                      )
                    : '未列价'}
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
