import type { ReviewPin, ReviewSuggestion } from '@shared/review';
import {
  DEVIATION_LEVEL_LABELS,
  formatTaxLabel,
  REVIEW_VERDICT_LABELS,
  type DerivedCompletenessSummary,
  type DeviationLevel,
  type QuoteLineDto,
  type ReviewVerdict,
} from '@shared/api.interface';

export { formatTaxLabel };

export type StatusTone = 'neutral' | 'positive' | 'pending' | 'danger';

export const STATUS_TONE_BADGE_CLASS: Record<StatusTone, string> = {
  neutral: 'bg-zinc-100 text-zinc-600 border-zinc-200',
  positive: 'bg-emerald-50 text-emerald-700 border-emerald-200',
  pending: 'bg-amber-50 text-amber-800 border-amber-200',
  danger: 'bg-red-50 text-red-700 border-red-200',
};

export const STATUS_TONE_DOT_CLASS: Record<StatusTone, string> = {
  neutral: 'bg-zinc-300',
  positive: 'bg-emerald-500',
  pending: 'bg-amber-400',
  danger: 'bg-red-600',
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

export type CommercialColumnKey = 'pricing_delivery' | 'service_warranty';

export interface CommercialColumnSpec {
  key: CommercialColumnKey;
  title: string;
}

export const COMMERCIAL_COLUMNS: readonly CommercialColumnSpec[] = [
  { key: 'pricing_delivery', title: '报价付款与交付' },
  { key: 'service_warranty', title: '售后服务' },
];

const PURE_VALIDITY_LABEL_RE = /^(?:报价)?有效期(?:至)?$/;

/** 识别纯“报价有效期”条目（不包含交货期等实质条款） */
export function isPureValidityLabel(label: string | null | undefined): boolean {
  return PURE_VALIDITY_LABEL_RE.test((label ?? '').trim());
}

type CommercialSlot =
  | 'tax'
  | 'payment'
  | 'delivery'
  | 'freight'
  | 'install'
  | 'warranty'
  | 'aftersales'
  | 'spares'
  | 'qual'
  | 'version'
  | 'exclusion'
  | 'other';

function classifyCommercialSlot(label: string): {
  column: CommercialColumnKey;
  slot: CommercialSlot;
  rank: number;
} {
  const s = label.trim();
  if (/税率|含税|税费|币种|开票/.test(s)) {
    return { column: 'pricing_delivery', slot: 'tax', rank: 10 };
  }
  if (/付款|结算|预付|质保金/.test(s)) {
    return { column: 'pricing_delivery', slot: 'payment', rank: 20 };
  }
  if (/交货期|交期|供货周期|交付周期/.test(s)) {
    return { column: 'pricing_delivery', slot: 'delivery', rank: 30 };
  }
  if (/运费|运输|装车|卸货|包装|交付/.test(s)) {
    return { column: 'pricing_delivery', slot: 'freight', rank: 40 };
  }
  if (/安装|调试|培训|指导/.test(s)) {
    return { column: 'service_warranty', slot: 'install', rank: 10 };
  }
  if (/质保|保修|三包/.test(s)) {
    return { column: 'service_warranty', slot: 'warranty', rank: 20 };
  }
  if (/售后|响应|维保|维修/.test(s)) {
    return { column: 'service_warranty', slot: 'aftersales', rank: 30 };
  }
  if (/备件|易损件|锁价/.test(s)) {
    return { column: 'service_warranty', slot: 'spares', rank: 40 };
  }
  if (/明确不含|不含项|服务边界/.test(s)) {
    return { column: 'service_warranty', slot: 'exclusion', rank: 50 };
  }
  if (/主体|资质|授权|盖章/.test(s)) {
    return { column: 'pricing_delivery', slot: 'qual', rank: 50 };
  }
  if (/版本|报价单说明/.test(s)) {
    return { column: 'pricing_delivery', slot: 'version', rank: 60 };
  }
  return { column: 'pricing_delivery', slot: 'other', rank: 70 };
}

const PLACEHOLDER_TERM_RE =
  /^(?:未写明|未注明|未载明|暂未明确|税费待明确|报价单未载明|报价单未写明.*|交货期与起算点未写明|—|-)$/;

export function isMeaningfulTermValue(value: string | null | undefined): boolean {
  const trimmed = (value ?? '').trim();
  if (!trimmed) return false;
  return !PLACEHOLDER_TERM_RE.test(trimmed);
}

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

  for (const item of candidates) {
    if (!hasExtracts) {
      fallbackByCol[item.column].push({
        key: item.key,
        label: item.label,
        value: item.value?.trim() ? item.value.trim() : null,
      });
    } else if (!coveredSlots.has(item.slot) && isMeaningfulTermValue(item.value)) {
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
