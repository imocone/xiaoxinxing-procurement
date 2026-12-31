import type { ReviewPin, ReviewSuggestion } from '@shared/review';
import {
  classifyCommercialSlot,
  isMeaningfulTermValue,
  isPureValidityLabel,
  isRemarksCoveredByCommercialFields,
  type CommercialColumnKey,
  type CommercialSemanticSlot,
} from '@shared/quote-terms';
import {
  DEVIATION_LEVEL_LABELS,
  formatTaxLabel,
  REVIEW_VERDICT_LABELS,
  type DerivedCompletenessSummary,
  type DeviationLevel,
  type ListChangeImpactItemDto,
  type QuoteLineDto,
  type ReviewVerdict,
} from '@shared/api.interface';

export { formatTaxLabel, isMeaningfulTermValue, isPureValidityLabel, isRemarksCoveredByCommercialFields };

export function listChangeLabel(impacts: readonly Pick<ListChangeImpactItemDto, 'accepted' | 'requoteSent'>[]) {
  if (impacts.some((it) => !it.accepted && !it.requoteSent)) return '清单有改';
  if (impacts.some((it) => !it.accepted)) return '已让重报';
  return impacts.length ? '已认可' : '';
}

export type StatusTone = 'neutral' | 'positive' | 'pending' | 'danger';

export const STATUS_TONE_BADGE_CLASS: Record<StatusTone, string> = {
  neutral: 'bg-m-canvas text-m-graphite border-transparent',
  positive: 'bg-m-positive-bg text-m-positive border-transparent',
  pending: 'bg-m-pending-bg text-m-pending border-transparent',
  danger: 'bg-m-danger-bg text-m-danger border-transparent',
};

export const STATUS_TONE_DOT_CLASS: Record<StatusTone, string> = {
  neutral: 'bg-m-rule',
  positive: 'bg-m-positive',
  pending: 'bg-m-pending',
  danger: 'bg-m-danger',
};

export const deviationStyle: Record<DeviationLevel, string> = {
  normal: STATUS_TONE_BADGE_CLASS.neutral,
  conforming: STATUS_TONE_BADGE_CLASS.positive,
  minor_deviation: STATUS_TONE_BADGE_CLASS.pending,
  major_deviation: STATUS_TONE_BADGE_CLASS.danger,
  pending_clarify: STATUS_TONE_BADGE_CLASS.pending,
};

export function notePresentation(level: DeviationLevel = 'normal') {
  const label =
    level === 'normal'
      ? '说明'
      : level === 'conforming'
        ? '符合'
        : level === 'pending_clarify'
          ? '待澄清'
          : DEVIATION_LEVEL_LABELS[level];
  return { label, style: deviationStyle[level] };
}

export const termGroups = [
  { title: '报价付款与交付', keys: ['total', 'quoteDate', 'tax', 'payment', 'delivery', 'freight', 'docs'] },
  { title: '售后服务', keys: ['install', 'warranty', 'aftersales', 'spares', 'remarks'] },
];

export type { CommercialColumnKey };

export interface CommercialColumnSpec {
  key: CommercialColumnKey;
  title: string;
}

export const COMMERCIAL_COLUMNS: readonly CommercialColumnSpec[] = [
  { key: 'pricing_delivery', title: '报价付款与交付' },
  { key: 'service_warranty', title: '售后服务' },
];

type CommercialSlot = CommercialSemanticSlot;

export interface CommercialFallbackRow {
  key: string;
  label: string;
  value: string | null;
}

export interface PartitionedCommercialColumn<TField extends { id: string; label: string }> {
  key: CommercialColumnKey;
  title: string;
  fields: TField[];
  fallbackRows: CommercialFallbackRow[];
}

/**
 * 将审标商务摘录与版本表头商务条款合并为唯一的两列视图：
 * 1. 有审标摘录时以摘录为准（带出处、可修订、可原位标偏差），不再重复渲染表头；
 *    仅当表头有实质内容而对应语义槽位在摘录中完全缺失时，补入单条只读行。
 * 2. 无审标摘录（手工录入或冻结快照）时，用版本表头生成同样的两列视图。
 * 3. 纯“报价有效期”摘录若未挂接未办结待办，则隐藏。
 */
export function buildUnifiedCommercialColumns<TField extends { id: string; label: string }>(params: {
  fields: readonly TField[];
  boundTaskFieldIds?: ReadonlySet<string>;
  taxLabel: string;
  paymentTerms?: string | null;
  deliveryTerms?: string | null;
  freight?: string | null;
  installation?: string | null;
  warranty?: string | null;
}): PartitionedCommercialColumn<TField>[] {
  const bound = params.boundTaskFieldIds ?? new Set<string>();
  const visibleFields = params.fields.filter(
    (f) => !isPureValidityLabel(f.label) || bound.has(f.id),
  );
  const hasExtracts = visibleFields.length > 0;

  const buckets: Record<
    CommercialColumnKey,
    Array<{ field: TField; rank: number; index: number }>
  > = {
    pricing_delivery: [],
    service_warranty: [],
  };
  const coveredSlots = new Set<CommercialSlot>();

  visibleFields.forEach((field, index) => {
    const info = classifyCommercialSlot(field.label);
    coveredSlots.add(info.slot);
    buckets[info.column].push({ field, rank: info.rank, index });
  });

  const sortBucket = (list: Array<{ field: TField; rank: number; index: number }>) =>
    list.sort((a, b) => a.rank - b.rank || a.index - b.index).map((item) => item.field);

  const fallbackByCol: Record<CommercialColumnKey, CommercialFallbackRow[]> = {
    pricing_delivery: [],
    service_warranty: [],
  };

  const candidates: Array<{
    column: CommercialColumnKey;
    slot: CommercialSlot;
    key: string;
    label: string;
    value: string | null | undefined;
  }> = [
    { column: 'pricing_delivery', slot: 'tax', key: 'tax', label: '税费', value: params.taxLabel },
    {
      column: 'pricing_delivery',
      slot: 'payment',
      key: 'payment',
      label: '付款方式',
      value: params.paymentTerms,
    },
    {
      column: 'pricing_delivery',
      slot: 'delivery',
      key: 'delivery',
      label: '交货期',
      value: params.deliveryTerms,
    },
    {
      column: 'pricing_delivery',
      slot: 'freight',
      key: 'freight',
      label: '运费说明',
      value: params.freight,
    },
    {
      column: 'service_warranty',
      slot: 'install',
      key: 'install',
      label: '安装调试',
      value: params.installation,
    },
    {
      column: 'service_warranty',
      slot: 'warranty',
      key: 'warranty',
      label: '质保期',
      value: params.warranty,
    },
  ];

  const isSlotCovered = (slot: CommercialSlot) => {
    if (slot === 'tax') return coveredSlots.has('tax') || coveredSlots.has('tax_currency');
    return coveredSlots.has(slot);
  };

  for (const item of candidates) {
    if (!hasExtracts) {
      fallbackByCol[item.column].push({
        key: item.key,
        label: item.label,
        value: item.value?.trim() ? item.value.trim() : null,
      });
    } else if (!isSlotCovered(item.slot) && isMeaningfulTermValue(item.value)) {
      fallbackByCol[item.column].push({
        key: item.key,
        label: item.label,
        value: item.value!.trim(),
      });
    }
  }

  return COMMERCIAL_COLUMNS.map((col) => ({
    key: col.key,
    title: col.title,
    fields: sortBucket(buckets[col.key]),
    fallbackRows: fallbackByCol[col.key],
  }));
}

export function orderedTerms<T extends { key: string }>(rows: T[]) {
  const ordered = termGroups.flatMap(group =>
    group.keys.flatMap(key => rows.filter(row => row.key === key))
      .map((row, index) => ({ ...row, group: index === 0 ? group.title : '' })),
  );
  // A new field must remain visible even before it has a group.
  const known = new Set(termGroups.flatMap(group => group.keys));
  return [...ordered, ...rows.filter(row => !known.has(row.key)).map(row => ({ ...row, group: '' }))];
}

export function detectWholeOfferIssueLevel(
  lines: readonly QuoteLineDto[] | undefined,
): DeviationLevel | null {
  if (lines?.[0]?.wholeOfferIssueLevel !== undefined) return lines[0].wholeOfferIssueLevel;
  if (!lines || lines.length < 2) return null;
  const allElevated = lines.every(
    (l: QuoteLineDto) =>
      l.deviationLevel === 'pending_clarify' || l.deviationLevel === 'major_deviation',
  );
  if (!allElevated) return null;
  const hasUniformInherited = lines.some(
    (l: QuoteLineDto) =>
      (l.recordedLevel === 'normal' || l.recordedLevel === 'conforming') &&
      !l.deviationNote?.trim(),
  );
  if (!hasUniformInherited) return null;
  return lines.every((l: QuoteLineDto) => l.deviationLevel === 'major_deviation')
    ? 'major_deviation'
    : 'pending_clarify';
}

export function effectiveLineDisplayDeviation(
  line: QuoteLineDto,
  wholeLevel: DeviationLevel | null,
): DeviationLevel {
  const lv: DeviationLevel = line.deviationLevel ?? 'normal';
  if (!wholeLevel) return lv;
  if (line.ownIssueLevel !== undefined) return line.ownIssueLevel ?? line.recordedLevel ?? 'normal';
  if (line.deviationNote?.trim()) return lv;
  if (
    line.recordedLevel &&
    line.recordedLevel !== 'normal' &&
    line.recordedLevel !== 'conforming'
  ) {
    return lv;
  }
  if (wholeLevel === 'pending_clarify' && lv === 'major_deviation') return lv;
  return line.recordedLevel ?? 'normal';
}

// Keep document attachment status neutral even when all files are attached;
// green is reserved for verified technical acceptability.
export function docAttachmentStatus(completeness: DerivedCompletenessSummary): {
  label: string;
  complete: boolean;
} {
  const complete = completeness.missingPurposes.length === 0 && completeness.isComplete;
  return {
    label: `资料：${completeness.label}`,
    complete,
  };
}

export function techReviewStatus(
  verdict: ReviewVerdict | null | undefined,
  stale: boolean = false,
): {
  label: string;
  tone: StatusTone;
} {
  if (verdict === 'acceptable' || verdict === 'applicable') {
    return { label: `技术：${REVIEW_VERDICT_LABELS[verdict]}`, tone: 'positive' };
  }
  if (verdict === 'rejected' || verdict === 'rebid_required') {
    return { label: `技术：${REVIEW_VERDICT_LABELS[verdict]}`, tone: 'danger' };
  }
  if (verdict === 'clarification_needed') {
    return { label: `技术：${REVIEW_VERDICT_LABELS[verdict]}`, tone: 'pending' };
  }
  if (stale) {
    return { label: '技术：新版待重审', tone: 'pending' };
  }
  return { label: '技术：待审查', tone: 'neutral' };
}

/** 直接按正式技审结论映射紧凑短文案（绝不由 tone 颜色反推，确保五种结论各自语义准确） */
export function techReviewShortLabel(
  verdict: ReviewVerdict | null | undefined,
  stale: boolean = false,
): string {
  if (verdict === 'acceptable') return '技审通过';
  if (verdict === 'applicable') return '变更适用';
  if (verdict === 'clarification_needed') return '需澄清';
  if (verdict === 'rejected') return '不通过';
  if (verdict === 'rebid_required') return '需重报';
  if (stale) return '待重审';
  return '待审';
}

// A reference to a whole page is redundant when a more specific link is available.
export function suggestionSources(item: Pick<ReviewSuggestion, 'pins' | 'differencePins'>) {
  const pins = [...item.pins, ...(item.differencePins ?? [])];
  const specific = (p: ReviewPin) => !!p.clause?.trim() || (Number.isFinite(p.x) && Number.isFinite(p.y));
  return pins.filter((pin, index) => !pins.some((other, i) =>
    other.documentId === pin.documentId && other.page === pin.page && (
      (!specific(pin) && specific(other)) ||
      (i < index && (pin.clause ?? '') === (other.clause ?? '') && pin.x === other.x && pin.y === other.y)
    )
  ));
}
