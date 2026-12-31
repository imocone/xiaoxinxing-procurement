import type { AxiosError } from 'axios';
import {
  decimalToMinorString,
  formatCurrencyPrefix,
  formatMinorCompactBigInt,
  formatMinorToDecimal,
  formatQtyWithUnit,
  formatTaxLabel,
  formatYuanWanHintBigInt,
  normalizeDecimalText,
  parseStrictDecimal,
  sanitizePastedMoney,
  tryParseMinorBigInt,
  type DocumentPurpose,
} from '@shared/api.interface';

export { formatCurrencyPrefix, formatQtyWithUnit, formatTaxLabel, sanitizePastedMoney };

export const getApiErrorStatus = (err: unknown): number | undefined => {
  const axiosErr = err as AxiosError | undefined;
  return axiosErr?.response?.status;
};

export const isApiNotFoundError = (err: unknown): boolean => getApiErrorStatus(err) === 404;

export const isApiConflictError = (err: unknown): boolean => getApiErrorStatus(err) === 409;

export const extractApiErrorMessage = (err: unknown, fallback: string = '操作失败'): string => {
  const axiosErr = err as AxiosError<{
    error?: { message?: string; fieldErrors?: Record<string, string[]> };
    message?: string;
  }>;
  const apiMsg: string | undefined = axiosErr?.response?.data?.error?.message;
  if (apiMsg) return apiMsg;
  const fieldErrors = axiosErr?.response?.data?.error?.fieldErrors;
  if (fieldErrors) {
    const firstKey: string | undefined = Object.keys(fieldErrors)[0];
    if (firstKey && fieldErrors[firstKey]?.[0]) {
      return fieldErrors[firstKey][0];
    }
  }
  if (axiosErr?.response?.data?.message) return axiosErr.response.data.message;
  if (err instanceof Error && err.message) return err.message;
  return fallback;
};

/** 最小货币单位整数字符串 → 固定精度带千分位十进制显示（绝不经 JS 浮点；适用合同锁定/Awards 等正式精度场景） */
export const formatMinorMoney = (
  minorStr: string | null | undefined,
  minorUnit: number = 2,
  currency?: string,
): string => {
  if (minorStr === null || minorStr === undefined) return '—';
  const clean: string = minorStr.trim();
  if (!clean) return '—';
  const parsed: bigint | null = tryParseMinorBigInt(clean);
  if (parsed === null) return clean;
  const decimal: string = formatMinorToDecimal(parsed, minorUnit);
  const isNeg: boolean = decimal.startsWith('-');
  const unsigned: string = isNeg ? decimal.slice(1) : decimal;
  const [intPart, fracPart = ''] = unsigned.split('.');
  const intWithCommas: string = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const numText: string = `${isNeg ? '-' : ''}${intWithCommas}${fracPart ? `.${fracPart}` : ''}`;
  return currency ? `${numText} ${currency}` : numText;
};

/** 编辑框回填纯十进制金额（无千分位、无货币符号、无占位符；保留版本原始小数精度） */
export const formatMinorInput = (
  minorStr: string | null | undefined,
  minorUnit: number = 2,
): string => {
  const parsed: bigint | null = tryParseMinorBigInt(minorStr);
  if (parsed === null) return '';
  return formatMinorToDecimal(parsed, minorUnit);
};

/** 简洁无符号金额（去无意义尾零、带千分位、无币种前缀，供比价统计卡等独立标注币种处使用） */
export const formatCleanAmountNoSymbol = (
  minorStr: string | null | undefined,
  minorUnit: number = 2,
): string => {
  if (minorStr === null || minorStr === undefined) return '—';
  const clean: string = minorStr.trim();
  if (!clean) return '—';
  const parsed: bigint | null = tryParseMinorBigInt(clean);
  if (parsed === null) return clean;
  const decimal: string = formatMinorToDecimal(parsed, minorUnit);
  const isNeg: boolean = decimal.startsWith('-');
  const unsigned: string = isNeg ? decimal.slice(1) : decimal;
  const [intPart, fracRaw = ''] = unsigned.split('.');
  const fracPart: string = fracRaw.replace(/0+$/, '');
  const intWithCommas: string = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `${isNeg ? '-' : ''}${intWithCommas}${fracPart ? `.${fracPart}` : ''}`;
};

/** 将元字符串转为「≈ xx.xx 万元」可读提示（全程 BigInt，不参与存储计算） */
export const formatYuanWanHint = (yuanText: string): string => formatYuanWanHintBigInt(yuanText);

/** 最小货币单位转简短万元展示（全程 BigInt，例如 240000000 -> "¥240万"，小于 1 万显示简洁原金额） */
export const formatMinorCompact = (
  minorStr: string | null | undefined,
  minorUnit: number = 2,
  currency: string = 'CNY',
): string => formatMinorCompactBigInt(minorStr, minorUnit, currency);

/** 自然编号排序（QY-107 < QY-108 < QY-204 < QY-603 < QY-603-01） */
export const compareNaturalCode = (a: string, b: string): number => {
  const pa: string[] = (a || '').split(/(\d+)/);
  const pb: string[] = (b || '').split(/(\d+)/);
  const len: number = Math.max(pa.length, pb.length);
  for (let i: number = 0; i < len; i += 1) {
    const sa: string = pa[i] ?? '';
    const sb: string = pb[i] ?? '';
    if (sa === sb) continue;
    const isNumA: boolean = /^\d+$/.test(sa);
    const isNumB: boolean = /^\d+$/.test(sb);
    if (isNumA && isNumB) {
      const diff: number = Number(sa) - Number(sb);
      if (diff !== 0) return diff;
      if (sa.length !== sb.length) return sa.length - sb.length;
      continue;
    }
    const cmp: number = sa.localeCompare(sb, 'zh-CN');
    if (cmp !== 0) return cmp;
  }
  return 0;
};

/** 清洗输入框用的纯十进制尾零（不加千分位，如 "89700.000000" -> "89700"，"0.1300" -> "0.13"） */
export const cleanDecimalInput = (val: string | null | undefined): string =>
  normalizeDecimalText(val) ?? '';

/** 清洗数据库 numeric 单价（如 "320000.000000" -> "320,000"，"12500.500000" -> "12,500.5"；保留有效小数位不舍入） */
export const formatUnitPriceDisplay = (val: string | null | undefined): string => {
  if (val === null || val === undefined) return '—';
  const trimmed: string = val.trim();
  if (!trimmed) return '—';
  const clean: string | null = parseStrictDecimal(trimmed);
  if (clean === null) return trimmed;
  const isNeg: boolean = clean.startsWith('-');
  const unsigned: string = isNeg ? clean.slice(1) : clean;
  const [intRaw, fracRaw = ''] = unsigned.split('.');
  const intWithCommas: string = intRaw.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const trimmedFrac: string = fracRaw.replace(/0+$/, '');
  return `${isNeg ? '-' : ''}${intWithCommas}${trimmedFrac ? `.${trimmedFrac}` : ''}`;
};

/** 面向日常报价与比价的简洁金额格式（如 8550000 -> "¥85,500"，-8550000 -> "-¥85,500"，USD -> "USD 85,500"） */
export const formatYuanClean = (
  minorStr: string | null | undefined,
  minorUnit: number = 2,
  currency: string = 'CNY',
): string => {
  if (minorStr === null || minorStr === undefined) return '—';
  const trimmed: string = minorStr.trim();
  if (!trimmed) return '—';
  const parsed: bigint | null = tryParseMinorBigInt(trimmed);
  if (parsed === null) return trimmed;
  const amount: string = formatCleanAmountNoSymbol(parsed.toString(), minorUnit);
  const prefix: string = formatCurrencyPrefix(currency);
  if (amount.startsWith('-')) {
    return `-${prefix}${amount.slice(1)}`;
  }
  return `${prefix}${amount}`;
};

export const CURRENCY_OPTIONS: Array<{ code: string; label: string; minorUnit: number }> = [
  { code: 'CNY', label: '人民币 (CNY)', minorUnit: 2 },
  { code: 'USD', label: '美元 (USD)', minorUnit: 2 },
  { code: 'EUR', label: '欧元 (EUR)', minorUnit: 2 },
  { code: 'JPY', label: '日元 (JPY)', minorUnit: 0 },
  { code: 'HKD', label: '港币 (HKD)', minorUnit: 2 },
  { code: 'AUD', label: '澳元 (AUD)', minorUnit: 2 },
];

export const getCurrencyMinorUnit = (currency: string | null | undefined): number => {
  const code: string = (currency ?? 'CNY').trim().toUpperCase();
  const hit = CURRENCY_OPTIONS.find((c) => c.code === code);
  return hit ? hit.minorUnit : 2;
};

export const isDecimalMoneyInputInvalid = (raw: string): boolean => {
  const trimmed: string = raw.trim();
  if (!trimmed) return false;
  return parseStrictDecimal(trimmed, { allowCurrencySymbol: true }) === null;
};

export const generateIdempotencyKey = (prefix: string): string => {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}-${crypto.randomUUID()}`;
  }
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
};

/** 将用户输入的十进制元字符串转为最小单位整数字符串（复用 shared/money 唯一实现，与后端严格一致） */
export const decimalInputToMinorString = (
  input: string,
  minorUnit: number = 2,
): string | null => decimalToMinorString(input, minorUnit);

export const formatDateShort = (iso: string | null | undefined): string => {
  if (!iso) return '—';
  return iso.slice(0, 10);
};

export const formatFileSize = (bytes: number | null | undefined): string => {
  if (!bytes || bytes <= 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
};

/**
 * 统一解析站内同源安全存储路径（兼容妙搭 /spark/app/<appId>/runtime/... → /__runtime__/...）：
 * - 使用 URL 解析校验严格同源 origin，防止协议相对地址泄露 CSRF/凭证；
 * - 仅允许站内已知存储前缀（/__runtime__、/api/、/storage/、/uploads/）。
 */
export const resolveSameOriginStoragePath = (
  fileUrl: string | null | undefined,
): string | null => {
  if (!fileUrl) return null;
  const raw: string = fileUrl.trim();
  if (!raw || raw.startsWith('//') || /^https?:/i.test(raw)) return null;
  const sparkRuntimeMatch: RegExpMatchArray | null = raw.match(
    /^\/(?:spark\/)?app\/[^/]+\/runtime(\/.*)$/,
  );
  const normalized: string = sparkRuntimeMatch ? `/__runtime__${sparkRuntimeMatch[1]}` : raw;
  if (!normalized.startsWith('/') || normalized.startsWith('//')) return null;
  try {
    const baseOrigin: string =
      typeof window !== 'undefined' && window.location?.origin
        ? window.location.origin
        : 'http://localhost';
    const parsed: URL = new URL(normalized, baseOrigin);
    if (parsed.origin !== baseOrigin) return null;
    if (!/^\/(__runtime__|api|storage|uploads)(\/|$)/i.test(parsed.pathname)) {
      return null;
    }
    return `${parsed.pathname}${parsed.search}`;
  } catch {
    return null;
  }
};

/** 仅允许安全外部链接（http/https）或站内相对路径 */
export const toSafeExternalUrl = (url: string | null | undefined): string => {
  if (!url) return '';
  const raw: string = url.trim();
  if (!raw) return '';
  if (raw.startsWith('/') && !raw.startsWith('//')) return raw;
  try {
    const parsed: URL = new URL(raw);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.toString();
    }
    return '';
  } catch {
    return '';
  }
};

/** 根据文件名智能识别原件用途，减少采购员批量上传时手工勾选 */
export const inferDocumentPurposesFromFileName = (fileName: string): DocumentPurpose[] => {
  const lower: string = fileName.toLowerCase();
  const purposes: DocumentPurpose[] = [];
  if (/报价|价格|商务|quote|quotation|price|commercial|bid/.test(lower)) {
    purposes.push('quote');
  }
  if (/技术|协议|方案|参数|规格|配置|图纸|选型|tech|spec|proposal|drawing/.test(lower)) {
    purposes.push('tech_agreement');
  }
  if (/澄清|回复|答疑|clarif/.test(lower)) {
    purposes.push('clarification_reply');
  }
  if (/询价|rfq|发包|清单/.test(lower) && purposes.length === 0) {
    purposes.push('rfq_outbound');
  }
  return purposes.length > 0 ? purposes : ['other'];
};
