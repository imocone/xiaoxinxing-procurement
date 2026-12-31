import type { CommercialConditionRule, CommercialTerms, ProposalVersionDto } from './contracts/responses';
import { COMMERCIAL_CONDITION_LABELS } from './contracts/enums';
import { formatTaxLabel } from './money';
import type { ReviewField, ReviewPin } from './review';

/**
 * 安全的工程文本归一化：
 * - 折叠全角空格与连续空白，统一全角 ASCII 字母/数字/常规标点为半角；
 * - 严禁使用全量 NFKC，避免把工程上下标（10² vs 102、m³ vs m3、½ vs 1/2）误判相等。
 */
export function normEngineeringText(value?: string | null): string {
  if (!value) return '';
  let out = '';
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code === 0x3000) {
      out += ' ';
    } else if (code >= 0xff01 && code <= 0xff5e) {
      out += String.fromCharCode(code - 0xfee0);
    } else {
      out += value[i];
    }
  }
  return out.trim().replace(/\s+/g, ' ');
}

/** 仅用于短标签/键匹配的轻度归一化（去掉常见中英冒号与多余空格） */
export function normTermLabel(label?: string | null): string {
  return normEngineeringText(label).replace(/[:：]+$/g, '').trim();
}

/**
 * 纯占位词精准匹配：
 * 严禁使用 `报价单未写明.*` 这类前缀通配，避免把「报价单未写明税率，明确不含运费」当成空值吞掉。
 */
const PURE_PLACEHOLDER_TERM_RE =
  /^(?:未写明|未注明|未载明|暂未明确|暂未注明|税费待明确|报价单未载明|报价单未写明|交货期未注明|交货期未写明|交货期与起算点未写明|未提供|无说明|—|-|--|\/)$/;

export function isMeaningfulTermValue(value: string | null | undefined): boolean {
  const trimmed = normEngineeringText(value);
  if (!trimmed) return false;
  return !PURE_PLACEHOLDER_TERM_RE.test(trimmed);
}

const PURE_VALIDITY_LABEL_RE = /^(?:报价)?有效期(?:至)?$/;

/** 识别纯“报价有效期”条目（不包含交货期等实质条款） */
export function isPureValidityLabel(label: string | null | undefined): boolean {
  return PURE_VALIDITY_LABEL_RE.test(normTermLabel(label));
}

export type CommercialColumnKey = 'pricing_delivery' | 'service_warranty';

export type CommercialSemanticSlot =
  | 'tax'
  | 'currency'
  | 'tax_currency'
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
  | 'special'
  | 'remarks'
  | 'other';

export interface CommercialSlotInfo {
  column: CommercialColumnKey;
  slot: CommercialSemanticSlot;
  rank: number;
}

/**
 * 商务字段语义分槽：
 * - 将 `tax` 与 `currency` 明确区分，避免仅有「币种」摘录时静默吞掉表头税率变化；
 * - 同时被 `quote-presentation.ts`（日常卡片两列排布）与 `version-diff.ts`（跨版去重投影）共同复用。
 */
export function classifyCommercialSlot(label: string): CommercialSlotInfo {
  const s = normTermLabel(label);
  const hasTax = /税率|含税|税费|开票|发票|增值税/.test(s);
  const hasCurrency = /币种|货币/.test(s);
  if (hasTax && hasCurrency) {
    return { column: 'pricing_delivery', slot: 'tax_currency', rank: 10 };
  }
  if (hasTax) {
    return { column: 'pricing_delivery', slot: 'tax', rank: 10 };
  }
  if (hasCurrency) {
    return { column: 'pricing_delivery', slot: 'currency', rank: 12 };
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
  if (/特殊条款|商务备注|其他条款/.test(s)) {
    return { column: 'pricing_delivery', slot: 'special', rank: 65 };
  }
  return { column: 'pricing_delivery', slot: 'other', rank: 70 };
}

export type QuoteTermSection = 'commercial' | 'technical' | 'shared_conditions';

export function resolveWholeFieldSection(field: Pick<ReviewField, 'quoteSection'>): QuoteTermSection {
  if (field.quoteSection === 'commercial') return 'commercial';
  if (field.quoteSection === 'technical') return 'technical';
  return 'shared_conditions';
}

function compactCompareString(value: string): string {
  return normEngineeringText(value)
    .replace(/[，,。.;；:：、（）()【】\[\]「」"'“”‘’·\s]/g, '')
    .toLowerCase();
}

function stripFunctionWords(text: string): string {
  return compactCompareString(text).replace(/[的为与及和采用采用为是并]/g, '');
}

function bigramCoverage(needle: string, haystack: string): number {
  if (needle.length < 2) return haystack.includes(needle) ? 1 : 0;
  let total = 0;
  let hit = 0;
  for (let i = 0; i < needle.length - 1; i++) {
    total += 1;
    if (haystack.includes(needle.slice(i, i + 2))) hit += 1;
  }
  return total > 0 ? hit / total : 0;
}

const PURE_VALIDITY_SENTENCE_RE = /^(?:报价)?有效期(?:为)?\s*\d+\s*(?:天|日|个月|周)(?:内)?$/;

/**
 * 检查 `commercialTerms.remarks` 的实质条款片段是否已经被整单商务摘录完整覆盖。
 * 若已完整覆盖，卡片底部与版本对比均不再重复输出 `商务备注`。
 */
export function isRemarksCoveredByCommercialFields(
  remarks: string | null | undefined,
  commercialFields: readonly Pick<ReviewField, 'label' | 'value'>[],
): boolean {
  if (!isMeaningfulTermValue(remarks) || commercialFields.length === 0) return false;
  const rawCorpus = compactCompareString(commercialFields.map((f) => `${f.label} ${f.value}`).join(' '));
  const cleanCorpus = stripFunctionWords(rawCorpus);
  if (!cleanCorpus) return false;
  const segments = normEngineeringText(remarks)
    .split(/[;；。\n]+/)
    .map((seg) => seg.replace(/^(?:备注\s*\d*\s*[:：]?|说明\s*\d*\s*[:：]?)/, '').trim())
    .filter((seg) => isMeaningfulTermValue(seg) && !PURE_VALIDITY_SENTENCE_RE.test(seg));
  if (segments.length === 0) return false;

  for (const seg of segments) {
    const subParts = seg
      .split(/[，,、]+/)
      .map((p) => p.trim())
      .filter((p) => compactCompareString(p).length >= 3);
    const parts = subParts.length > 0 ? subParts : [seg];
    for (const part of parts) {
      const compact = compactCompareString(part);
      if (rawCorpus.includes(compact)) continue;
      // 所有数字必须 100% 命中
      const nums = compact.match(/\d+(?:\.\d+)?/g) ?? [];
      if (nums.some((n) => !rawCorpus.includes(n))) return false;
      // 显式否定词若出现也必须存在于语料中
      if (/(?:不含|不包|除外|无)/.test(compact) && !/(?:不含|不包|除外|无)/.test(rawCorpus)) {
        return false;
      }
      const stripped = stripFunctionWords(part);
      if (stripped.length >= 2 && bigramCoverage(stripped, cleanCorpus) < 0.7) {
        return false;
      }
    }
  }
  return true;
}

/**
 * 提取数值百分比、关键时长和显式正反极性词，用于判定表头与摘录是否在同一槽位发生实质冲突。
 * 宁可保守提示冲突，也不静默吞掉真实修改。
 */
function extractNumbers(text: string): string[] {
  return [...new Set(normEngineeringText(text).match(/\d+(?:\.\d+)?%?/g) ?? [])].sort();
}

function hasNegationConflict(a: string, b: string): boolean {
  const neg = /(?:不含|不包|不包括|不承担|未含|除外|无质保金|不提供)/;
  const pos = /(?:^|[^不未无])(?:含运费|包运费|含税|含安装|含调试|包含|承担运费)/;
  const na = neg.test(a);
  const nb = neg.test(b);
  if (na !== nb && (pos.test(a) || pos.test(b))) return true;
  if (/含税/.test(a) && /不含税/.test(b)) return true;
  if (/不含税/.test(a) && /含税/.test(b)) return true;
  return false;
}

function detectHeaderExtractConflict(
  slot: 'tax' | 'currency' | 'payment' | 'delivery' | 'freight' | 'install' | 'warranty',
  headerValue: string,
  extractValue: string,
): boolean {
  const h = normEngineeringText(headerValue);
  const e = normEngineeringText(extractValue);
  if (!isMeaningfulTermValue(h) || !isMeaningfulTermValue(e)) return false;
  if (compactCompareString(h) === compactCompareString(e)) return false;

  if (slot === 'currency') {
    const cnyLike = (s: string) => /CNY|RMB|人民币/i.test(s);
    const usdLike = (s: string) => /USD|美元/i.test(s);
    const eurLike = (s: string) => /EUR|欧元/i.test(s);
    if (cnyLike(h) && cnyLike(e)) return false;
    if (usdLike(h) && usdLike(e)) return false;
    if (eurLike(h) && eurLike(e)) return false;
    return true;
  }

  if (slot === 'tax') {
    if ((/不含税/.test(h) && /含税/.test(e) && !/不含税/.test(e)) || (/不含税/.test(e) && /含税/.test(h) && !/不含税/.test(h))) {
      return true;
    }
    const hRates = h.match(/\d+(?:\.\d+)?%/g) ?? [];
    const eRates = e.match(/\d+(?:\.\d+)?%/g) ?? [];
    if (hRates.length > 0 && eRates.length > 0 && hRates.join(',') !== eRates.join(',')) {
      return true;
    }
    if (hRates.length > 0 && eRates.length === 0) {
      return true;
    }
    return false;
  }

  if (hasNegationConflict(h, e)) return true;

  if (slot === 'payment' || slot === 'warranty' || slot === 'delivery') {
    const hn = extractNumbers(h);
    const en = extractNumbers(e);
    if (hn.length > 0 && en.length > 0) {
      const missingFromExtract = hn.filter((n) => !en.includes(n));
      if (missingFromExtract.length > 0) return true;
    }
  }

  return false;
}

export interface TermSourceConflict {
  headerLabel: string;
  headerValue: string;
  extractValue: string;
}

export interface CanonicalQuoteTerm {
  key: string;
  section: QuoteTermSection;
  slot?: CommercialSemanticSlot | 'conditions';
  label: string;
  values: string[];
  displayValue: string;
  sourceKind: 'header' | 'extract' | 'condition' | 'mixed';
  fieldIds: string[];
  pins: ReviewPin[];
  conflict?: TermSourceConflict;
  /** 仅用于展示排序 */
  rank: number;
}

function serializeCommercialConditions(
  version: Pick<ProposalVersionDto, 'lines' | 'commercialConditions'>,
  canonicalLineId: (id: string) => string,
): { signature: string; values: string[] } {
  const names = new Map(version.lines.map((l) => [l.id, l.supplierItemName]));
  const rules = (version.commercialConditions ?? []).map((r: CommercialConditionRule) => {
    const ids = r.requiredLineIds ?? [];
    const label = COMMERCIAL_CONDITION_LABELS[r.ruleType];
    const sig = JSON.stringify([
      r.ruleType,
      r.targetLineId ? canonicalLineId(r.targetLineId) : '',
      normEngineeringText(r.note),
      ...ids.map(canonicalLineId).sort(),
    ]);
    const text = [
      r.targetLineId && names.get(r.targetLineId),
      label,
      ...ids.map((id) => names.get(id)),
      r.note,
    ]
      .filter(Boolean)
      .join(' · ');
    return { sig, text };
  });
  rules.sort((a, b) => a.sig.localeCompare(b.sig));
  return {
    signature: JSON.stringify(rules.map((r) => r.sig)),
    values: rules.map((r) => r.text).filter(Boolean),
  };
}

const STANDARD_HEADER_SLOTS: ReadonlyArray<{
  slot: 'tax' | 'currency' | 'payment' | 'delivery' | 'freight' | 'install' | 'warranty';
  key: string;
  label: string;
  rank: number;
  read: (v: Pick<ProposalVersionDto, 'deliveryTerms' | 'taxMode' | 'taxRate' | 'currency' | 'commercialTerms'>) => string | null;
  coveredBy: ReadonlyArray<CommercialSemanticSlot>;
}> = [
  {
    slot: 'tax',
    key: 'comm:tax',
    label: '税费',
    rank: 10,
    read: (v) => {
      const label = formatTaxLabel(v.taxMode, v.taxRate);
      return label === '税费待明确' ? null : label;
    },
    coveredBy: ['tax', 'tax_currency'],
  },
  {
    slot: 'currency',
    key: 'comm:currency',
    label: '币种',
    rank: 12,
    read: (v) => (v.currency ? v.currency.trim() : null),
    coveredBy: ['currency', 'tax_currency'],
  },
  {
    slot: 'payment',
    key: 'comm:payment',
    label: '付款方式',
    rank: 20,
    read: (v) => v.commercialTerms?.paymentTerms ?? null,
    coveredBy: ['payment'],
  },
  {
    slot: 'delivery',
    key: 'comm:delivery',
    label: '交货期',
    rank: 30,
    read: (v) => v.deliveryTerms ?? null,
    coveredBy: ['delivery'],
  },
  {
    slot: 'freight',
    key: 'comm:freight',
    label: '运费说明',
    rank: 40,
    read: (v) => v.commercialTerms?.freight ?? null,
    coveredBy: ['freight'],
  },
  {
    slot: 'install',
    key: 'comm:install',
    label: '安装调试',
    rank: 50,
    read: (v) => v.commercialTerms?.installation ?? null,
    coveredBy: ['install'],
  },
  {
    slot: 'warranty',
    key: 'comm:warranty',
    label: '质保期',
    rank: 60,
    read: (v) => v.commercialTerms?.warranty ?? null,
    coveredBy: ['warranty'],
  },
];

export type ProjectQuoteTermsOptions = {
  /** 是否保留未挂待办的纯“报价有效期”条目（默认 false，与卡片展示口径一致） */
  includePureValidity?: boolean;
  /** 将行 ID 映射到跨版规范 ID（用于 commercialConditions 签名对齐） */
  canonicalLineId?: (id: string) => string;
  /** 当版本币种与对比基准相同时是否省略常规 CNY 币种表头（避免手工版与摘录版在默认 CNY 上产生伪新增） */
  defaultCurrency?: string;
};

/**
 * 将单个报价版本的表头、商务规则与整单摘录（lineId === ''）投影成唯一规范条款集合。
 * 同一语义槽位在表头和摘录间自动对齐，避免重复计次；若同版两处实质冲突则显式标记 conflict。
 */
export function projectQuoteTerms(
  version: Pick<
    ProposalVersionDto,
    'deliveryTerms' | 'validUntil' | 'taxMode' | 'taxRate' | 'currency' | 'commercialTerms' | 'commercialConditions' | 'lines'
  >,
  wholeFields: readonly ReviewField[],
  options: ProjectQuoteTermsOptions = {},
): CanonicalQuoteTerm[] {
  const canonicalLineId = options.canonicalLineId ?? ((id: string) => id);
  const includePureValidity = options.includePureValidity ?? false;
  const result = new Map<string, CanonicalQuoteTerm>();
  const commercialBySlot = new Map<CommercialSemanticSlot, CanonicalQuoteTerm>();
  const commercialExtractFields: ReviewField[] = [];

  // 1. 先处理整单摘录，严格按 quoteSection 归属（商务 / 技术通用 / 整线工况）
  for (const field of wholeFields) {
    if (field.lineId) continue;
    const section = resolveWholeFieldSection(field);
    if (section === 'commercial' && !includePureValidity && isPureValidityLabel(field.label)) {
      continue;
    }
    const cleanVal = normEngineeringText(field.value);
    if (!isMeaningfulTermValue(cleanVal)) continue;

    let key: string;
    let slot: CommercialSemanticSlot | undefined;
    let rank = 100;
    const cleanLabel = normTermLabel(field.label) || field.label.trim();

    if (section === 'commercial') {
      commercialExtractFields.push(field);
      const info = classifyCommercialSlot(cleanLabel);
      slot = info.slot;
      rank = info.rank;
      const standardSlots: readonly CommercialSemanticSlot[] = [
        'tax',
        'currency',
        'tax_currency',
        'payment',
        'delivery',
        'freight',
        'install',
        'warranty',
      ];
      key = standardSlots.includes(info.slot)
        ? `comm:${info.slot === 'tax_currency' ? 'tax' : info.slot}`
        : `comm:label:${cleanLabel}`;
    } else if (section === 'technical') {
      key = `tech:${cleanLabel}`;
      rank = 200;
    } else {
      key = `shared:${field.group}:${cleanLabel}`;
      rank = 300;
    }

    const existing = result.get(key);
    if (existing) {
      if (!existing.values.some((v) => normEngineeringText(v) === cleanVal)) {
        existing.values.push(cleanVal);
        existing.displayValue = existing.values.join('；');
      }
      existing.fieldIds.push(field.id);
      existing.pins.push(...(field.pins ?? []));
    } else {
      const entry: CanonicalQuoteTerm = {
        key,
        section,
        slot,
        label: cleanLabel,
        values: [cleanVal],
        displayValue: cleanVal,
        sourceKind: 'extract',
        fieldIds: [field.id],
        pins: [...(field.pins ?? [])],
        rank,
      };
      result.set(key, entry);
      if (section === 'commercial' && slot && !commercialBySlot.has(slot)) {
        commercialBySlot.set(slot, entry);
      }
    }
  }

  // 2. 将表头标准字段对齐到同一语义键：无摘录时补齐，有摘录时核验一致性并保留冲突
  for (const spec of STANDARD_HEADER_SLOTS) {
    const rawHeaderVal = spec.read(version);
    const headerVal = normEngineeringText(rawHeaderVal);
    if (!isMeaningfulTermValue(headerVal)) continue;

    // 常规默认币种（如两版都是默认 CNY 且无币种摘录）仍记录在 `comm:currency`，两端同值时 diff 自然为 0
    const coveringSlot = spec.coveredBy.find((s) => commercialBySlot.has(s));
    const coveringTerm = coveringSlot ? commercialBySlot.get(coveringSlot) : undefined;

    if (coveringTerm) {
      if (detectHeaderExtractConflict(spec.slot, headerVal, coveringTerm.displayValue)) {
        coveringTerm.conflict = {
          headerLabel: spec.label,
          headerValue: headerVal,
          extractValue: coveringTerm.displayValue,
        };
        coveringTerm.sourceKind = 'mixed';
      }
      continue;
    }

    // 特殊防呆：若本版仅有「币种」摘录而没有「税率」摘录，表头税率仍独立入表，绝不吞掉税率变化
    if (!result.has(spec.key)) {
      result.set(spec.key, {
        key: spec.key,
        section: 'commercial',
        slot: spec.slot,
        label: spec.label,
        values: [headerVal],
        displayValue: headerVal,
        sourceKind: 'header',
        fieldIds: [],
        pins: [],
        rank: spec.rank,
      });
    }
  }

  // 3. 报价有效期（两版均为空时不产生噪音；仅当实际填写了有效日期时参与比对）
  if (isMeaningfulTermValue(version.validUntil)) {
    const vVal = normEngineeringText(version.validUntil);
    result.set('comm:valid', {
      key: 'comm:valid',
      section: 'commercial',
      label: '有效期',
      values: [vVal],
      displayValue: vVal,
      sourceKind: 'header',
      fieldIds: [],
      pins: [],
      rank: 62,
    });
  }

  // 4. 商务备注（若已被整单商务摘录覆盖则去重，避免重复输出）
  const remarks = normEngineeringText(version.commercialTerms?.remarks);
  if (
    isMeaningfulTermValue(remarks) &&
    !isRemarksCoveredByCommercialFields(remarks, commercialExtractFields)
  ) {
    result.set('comm:remarks', {
      key: 'comm:remarks',
      section: 'commercial',
      slot: 'remarks',
      label: '商务备注',
      values: [remarks],
      displayValue: remarks,
      sourceKind: 'header',
      fieldIds: [],
      pins: [],
      rank: 80,
    });
  }

  // 5. 结构化商务约束规则（commercialConditions）
  const cond = serializeCommercialConditions(version, canonicalLineId);
  if (cond.values.length > 0) {
    result.set('comm:conditions', {
      key: 'comm:conditions',
      section: 'commercial',
      slot: 'conditions',
      label: '商务条件',
      values: cond.values,
      displayValue: cond.values.join('；'),
      sourceKind: 'condition',
      fieldIds: [],
      pins: [],
      rank: 90,
    });
  }

  return [...result.values()].sort((a, b) => a.rank - b.rank || a.label.localeCompare(b.label, 'zh-CN'));
}

export function serializeCanonicalConditionsSignature(
  version: Pick<ProposalVersionDto, 'lines' | 'commercialConditions'>,
  canonicalLineId: (id: string) => string,
): string {
  return serializeCommercialConditions(version, canonicalLineId).signature;
}

/**
 * 比较两条同槽位规范条款是否仅存在无实质意义的标点/空格差异。
 * 保守原则：仅当移除空格和分隔标点后完全一致才视为等价，任何数字、汉字、上下标或词序差异均保留为变更。
 */
export function areTermValuesEquivalent(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const na = a.map((v) => normEngineeringText(v)).sort();
  const nb = b.map((v) => normEngineeringText(v)).sort();
  if (na.every((v, i) => v === nb[i])) return true;
  const ca = a.map((v) => compactCompareString(v)).sort();
  const cb = b.map((v) => compactCompareString(v)).sort();
  return ca.every((v, i) => v === cb[i]);
}
