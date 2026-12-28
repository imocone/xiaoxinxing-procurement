import { TAX_MODE_LABELS, type TaxMode } from './contracts/enums';

/**
 * 全仓唯一精确十进制、最小货币单位、数量与税率工具核（全程 BigInt / 字符串，绝不经 JS 浮点，前后端与导出共用）
 */
const STRICT_DECIMAL_RE = /^([+-]?)(?:(\d{1,3}(?:,\d{3})+)|(\d+))(?:\.(\d+))?$/;
const PLAIN_DECIMAL_RE = /^([+-]?)(\d+)(?:\.(\d+))?$/;
const PURE_FRACTION_RE = /^[+-]?\d+\.\d+$/;
const INT_STR_RE = /^[+-]?\d+$/;

const pow10BigInt = (exp: number): bigint => {
  let result: bigint = 1n;
  for (let i: number = 0; i < exp; i += 1) {
    result *= 10n;
  }
  return result;
};

const addThousandsCommas = (intPart: string): string =>
  intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ',');

export const formatCurrencyPrefix = (currency: string = 'CNY'): string => {
  const code: string = currency.trim().toUpperCase() || 'CNY';
  return code === 'CNY' ? '¥' : `${code} `;
};

/**
 * 严格解析十进制字符串（仅接受合法 3 位千分位或纯十进制，拒绝 "1,2"、"1 2"、"$" 等畸形文本）。
 * allowCurrencySymbol=true 时允许首部出现单个币种符号（如 "¥12,345.67"、"-¥100"、"¥-100"）。
 */
export const parseStrictDecimal = (
  input: string | null | undefined,
  options?: { allowCurrencySymbol?: boolean },
): string | null => {
  if (input === null || input === undefined) return null;
  let s: string = input.trim();
  if (!s) return null;

  let hasSign: boolean = false;
  let isNegPrefix: boolean = false;
  if (options?.allowCurrencySymbol) {
    if (s.startsWith('-') || s.startsWith('+')) {
      hasSign = true;
      isNegPrefix = s.startsWith('-');
      s = s.slice(1).trim();
    }
    if (/^[¥￥$]/.test(s)) {
      s = s.slice(1).trim();
    }
    if (s.startsWith('-') || s.startsWith('+')) {
      if (hasSign) return null;
      hasSign = true;
      isNegPrefix = s.startsWith('-');
      s = s.slice(1).trim();
    }
  }

  const m: RegExpExecArray | null = STRICT_DECIMAL_RE.exec(s);
  if (!m) return null;
  const matchedSign: string = m[1] || '';
  if (hasSign && matchedSign) return null;
  const isNeg: boolean = isNegPrefix || matchedSign === '-';
  const rawInt: string = (m[2] ?? m[3] ?? '').replace(/,/g, '');
  const intPart: string = rawInt.replace(/^0+(?=\d)/, '') || '0';
  const fracPart: string = m[4] ?? '';
  const allZero: boolean = intPart === '0' && /^0*$/.test(fracPart);
  return `${isNeg && !allZero ? '-' : ''}${intPart}${fracPart ? `.${fracPart}` : ''}`;
};

/**
 * 严格校验正十进制数（非空、合法十进制、严格大于 0；绝不经 JS 浮点，拒绝 "0" / "-1" / "0.000" / "abc"）。
 */
export const isPositiveDecimal = (input: string | null | undefined): boolean => {
  if (typeof input !== 'string') return false;
  const clean: string | null = parseStrictDecimal(input);
  if (clean === null || clean.startsWith('-')) return false;
  return /[1-9]/.test(clean);
};

/**
 * 清洗粘贴金额：合法金额（如 "¥12,345.50"）去除币种符号与合法千分位；
 * 畸形文本（如 "1,2"、"1 2"、"$"）原样返回以便红框校验拦截，绝不静默改写数值。
 */
export const sanitizePastedMoney = (input: string): string => {
  const trimmed: string = input.trim();
  if (!trimmed) return '';
  const parsed: string | null = parseStrictDecimal(trimmed, { allowCurrencySymbol: true });
  return parsed ?? trimmed;
};

/** 清洗数据库 numeric 尾零（如 "2.000000" -> "2"，"89700.000000" -> "89700"，"0.1300" -> "0.13"）；保留模糊文本原文 */
export const normalizeDecimalText = (input: string | null | undefined): string | null => {
  if (input === null || input === undefined) return null;
  const trimmed: string = input.trim();
  if (!trimmed) return null;
  if (!PURE_FRACTION_RE.test(trimmed)) {
    if (/^-0+$/.test(trimmed)) return '0';
    return trimmed;
  }
  const normalized: string = trimmed
    .replace(/\.0+$/, '')
    .replace(/(\.\d*?[1-9])0+$/, '$1');
  if (/^-0(?:\.0+)?$/.test(normalized)) return '0';
  return normalized;
};

/** 数量与单位去重拼接：自动清洗尾零，保留 "1用1备" 等模糊原文，前后端与 Excel 导出共用唯一真源 */
export const formatQtyWithUnit = (
  quantityRaw: string | null | undefined,
  unit: string | null | undefined,
): string => {
  const q: string = normalizeDecimalText(quantityRaw) ?? '';
  const u: string = (unit ?? '').trim();
  if (!q) return u || '';
  if (!u) return q;
  if (q === u || q.endsWith(u)) return q;
  return `${q} ${u}`;
};

/** 严格解析最小货币单位整数为 BigInt；空值或纯空白返回 null，不安全 JS number 抛异常 */
export const parseMinorBigInt = (
  val: bigint | string | number | null | undefined,
): bigint | null => {
  if (val === null || val === undefined || val === '') return null;
  if (typeof val === 'bigint') return val;
  if (typeof val === 'number') {
    if (!Number.isSafeInteger(val)) {
      throw new Error(`UNSAFE_INTEGER_MINOR: ${val}`);
    }
    return BigInt(val);
  }
  const trimmed: string = val.trim();
  if (!trimmed) return null;
  if (!INT_STR_RE.test(trimmed)) {
    throw new Error(`INVALID_MINOR: "${val}"`);
  }
  return BigInt(trimmed);
};

/** 宽松解析最小货币单位整数字符串（无效返回 null，供前端展示容错使用） */
export const tryParseMinorBigInt = (
  val: bigint | string | number | null | undefined,
): bigint | null => {
  try {
    return parseMinorBigInt(val);
  } catch {
    return null;
  }
};

/** 将十进制字符串按精确位数（Half-away-from-zero）转为最小货币单位 BigInt；空值返回 null，非法抛错 */
export const decimalToMinorBigInt = (
  input: string | null | undefined,
  minorUnit: number = 2,
  options?: { allowCurrencySymbol?: boolean },
): bigint | null => {
  if (input === null || input === undefined) return null;
  const trimmed: string = input.trim();
  if (!trimmed) return null;

  const clean: string | null = parseStrictDecimal(trimmed, options);
  if (clean === null) {
    throw new Error(`INVALID_DECIMAL: "${input}"`);
  }

  const m: RegExpExecArray | null = PLAIN_DECIMAL_RE.exec(clean);
  if (!m) {
    throw new Error(`INVALID_DECIMAL: "${input}"`);
  }

  const sign: bigint = m[1] === '-' ? -1n : 1n;
  const intPart: string = m[2];
  const fracPart: string = m[3] ?? '';

  if (minorUnit <= 0) {
    const base: bigint = BigInt(intPart);
    const roundUp: bigint = fracPart.length > 0 && Number(fracPart[0]) >= 5 ? 1n : 0n;
    const total: bigint = base + roundUp;
    return total === 0n ? 0n : sign * total;
  }

  const padded: string = fracPart.padEnd(minorUnit + 1, '0');
  const kept: string = padded.slice(0, minorUnit);
  const nextDigit: number = Number(padded[minorUnit] ?? '0');
  const raw: bigint = BigInt(intPart) * pow10BigInt(minorUnit) + BigInt(kept);
  const rounded: bigint = nextDigit >= 5 ? raw + 1n : raw;
  return rounded === 0n ? 0n : sign * rounded;
};

/** 前端兼容入口：十进制金额字符串 → 最小单位整数字符串（非法返回 null，允许首部单个币种符号与合法千分位） */
export const decimalToMinorString = (
  input: string | null | undefined,
  minorUnit: number = 2,
): string | null => {
  if (input === null || input === undefined) return null;
  if (!input.trim()) return null;
  try {
    const val: bigint | null = decimalToMinorBigInt(input, minorUnit, {
      allowCurrencySymbol: true,
    });
    return val === null ? null : val.toString();
  } catch {
    return null;
  }
};

/** 精确十进制乘法并按 Half-away-from-zero 舍入到最小货币单位 BigInt */
export const multiplyDecimalToMinor = (
  aStr: string | null | undefined,
  bStr: string | null | undefined,
  minorUnit: number = 2,
): bigint | null => {
  if (!aStr?.trim() || !bStr?.trim()) return null;
  const cleanA: string | null = parseStrictDecimal(aStr);
  const cleanB: string | null = parseStrictDecimal(bStr);
  if (cleanA === null || cleanB === null) {
    throw new Error(`INVALID_DECIMAL_PRODUCT: "${aStr}" * "${bStr}"`);
  }
  const ma: RegExpExecArray | null = PLAIN_DECIMAL_RE.exec(cleanA);
  const mb: RegExpExecArray | null = PLAIN_DECIMAL_RE.exec(cleanB);
  if (!ma || !mb) {
    throw new Error(`INVALID_DECIMAL_PRODUCT: "${aStr}" * "${bStr}"`);
  }

  const signA: bigint = ma[1] === '-' ? -1n : 1n;
  const signB: bigint = mb[1] === '-' ? -1n : 1n;
  const sign: bigint = signA * signB;

  const fracA: string = ma[3] ?? '';
  const fracB: string = mb[3] ?? '';
  const scaleTotal: number = fracA.length + fracB.length;

  const intA: bigint = BigInt(ma[2] + fracA);
  const intB: bigint = BigInt(mb[2] + fracB);
  const absProd: bigint = intA * intB;

  if (absProd === 0n) return 0n;

  if (scaleTotal <= minorUnit) {
    return sign * absProd * pow10BigInt(minorUnit - scaleTotal);
  }

  const dropDigits: number = scaleTotal - minorUnit;
  const divisor: bigint = pow10BigInt(dropDigits);
  const quotient: bigint = absProd / divisor;
  const remainder: bigint = absProd % divisor;
  const rounded: bigint = remainder * 2n >= divisor ? quotient + 1n : quotient;
  return rounded === 0n ? 0n : sign * rounded;
};

/** 最小货币单位整数 → 标准纯十进制字符串（绝不经浮点；空白返回空串；消除 -0 / 前导零 / 正号） */
export const formatMinorToDecimal = (
  minor: bigint | string | number | null | undefined,
  minorUnit: number = 2,
): string => {
  const val: bigint | null = parseMinorBigInt(minor);
  if (val === null) return '';
  const isNeg: boolean = val < 0n;
  const absVal: bigint = isNeg ? -val : val;

  if (minorUnit <= 0) {
    return `${isNeg ? '-' : ''}${absVal.toString()}`;
  }

  const str: string = absVal.toString().padStart(minorUnit + 1, '0');
  const intPart: string = str.slice(0, -minorUnit);
  const fracPart: string = str.slice(-minorUnit);
  return `${isNeg ? '-' : ''}${intPart}.${fracPart}`;
};

/** 纯 BigInt 最小货币单位转简短万元展示（如 240000000 -> "¥240万"，负数 "-¥240万"，超 15 位零漂移） */
export const formatMinorCompactBigInt = (
  minor: bigint | string | number | null | undefined,
  minorUnit: number = 2,
  currency: string = 'CNY',
): string => {
  const val: bigint | null = tryParseMinorBigInt(minor);
  if (val === null) return '—';
  const prefix: string = formatCurrencyPrefix(currency);
  if (val === 0n) return `${prefix}0`;

  const isNeg: boolean = val < 0n;
  const absVal: bigint = isNeg ? -val : val;
  const scale: number = Math.max(0, minorUnit);
  const oneWanMinor: bigint = 10_000n * pow10BigInt(scale);
  const signStr: string = isNeg ? '-' : '';

  if (absVal >= oneWanMinor) {
    const numerator: bigint = absVal * 100n;
    const quotient: bigint = numerator / oneWanMinor;
    const remainder: bigint = numerator % oneWanMinor;
    const scaled: bigint = remainder * 2n >= oneWanMinor ? quotient + 1n : quotient;
    const digits: string = scaled.toString().padStart(3, '0');
    const intPart: string = addThousandsCommas(digits.slice(0, -2));
    const fracPart: string = digits.slice(-2).replace(/0+$/, '');
    return `${signStr}${prefix}${intPart}${fracPart ? `.${fracPart}` : ''}万`;
  }

  const decimal: string = formatMinorToDecimal(absVal, scale);
  const [intRaw, fracRaw = ''] = decimal.split('.');
  const fracClean: string = fracRaw.replace(/0+$/, '');
  return `${signStr}${prefix}${addThousandsCommas(intRaw)}${fracClean ? `.${fracClean}` : ''}`;
};

/** 纯 BigInt 将元字符串转为「≈ xx.xx 万元」可读防呆提示（零浮点漂移，不参与存储计算） */
export const formatYuanWanHintBigInt = (yuanText: string): string => {
  const clean: string | null = parseStrictDecimal(yuanText, { allowCurrencySymbol: true });
  if (!clean) return '';
  const m: RegExpExecArray | null = PLAIN_DECIMAL_RE.exec(clean);
  if (!m) return '';
  const isNeg: boolean = m[1] === '-';
  const intPart: string = m[2];
  const fracPart: string = m[3] ?? '';
  const scale: number = fracPart.length;
  const absScaled: bigint = BigInt(intPart + fracPart);
  const oneWanScaled: bigint = 10_000n * pow10BigInt(scale);
  if (absScaled < oneWanScaled) return '';

  const numerator: bigint = absScaled * 100n;
  const quotient: bigint = numerator / oneWanScaled;
  const remainder: bigint = numerator % oneWanScaled;
  const scaled: bigint = remainder * 2n >= oneWanScaled ? quotient + 1n : quotient;
  const digits: string = scaled.toString().padStart(3, '0');
  const wanInt: string = addThousandsCommas(digits.slice(0, -2));
  const wanFrac: string = digits.slice(-2).replace(/0+$/, '');
  return `≈ ${isNeg ? '-' : ''}${wanInt}${wanFrac ? `.${wanFrac}` : ''} 万元`;
};

/** 跨端唯一含税口径与税率文案格式化（纯十进制字符串移位，网页与 Excel 导出 100% 一致） */
export const formatTaxLabel = (mode: string, rate?: string | null): string => {
  const base: string = TAX_MODE_LABELS[mode as TaxMode] ?? '税费待明确';
  if (mode === 'unknown') return base;
  const clean: string | null = parseStrictDecimal(rate);
  if (!clean) return base;
  const m: RegExpExecArray | null = PLAIN_DECIMAL_RE.exec(clean);
  if (!m) return base;
  const isNeg: boolean = m[1] === '-';
  const intPart: string = m[2];
  const fracPart: string = m[3] ?? '';
  const paddedFrac: string = fracPart.padEnd(2, '0');
  const pctInt: string = (intPart + paddedFrac.slice(0, 2)).replace(/^0+(?=\d)/, '') || '0';
  const pctFrac: string = paddedFrac.slice(2).replace(/0+$/, '');
  const isZero: boolean = pctInt === '0' && !pctFrac;
  return `${base} ${isNeg && !isZero ? '-' : ''}${pctInt}${pctFrac ? `.${pctFrac}` : ''}%`;
};

/** 在同币种不同小数精度之间做精确 BigInt 缩放（如 minorUnit 0 -> 2 时 ×100；降精度用 Half-away-from-zero） */
export const scaleMinorBigInt = (
  amountMinor: bigint,
  fromMinorUnit: number,
  toMinorUnit: number,
): bigint => {
  if (fromMinorUnit === toMinorUnit) return amountMinor;
  if (toMinorUnit > fromMinorUnit) {
    return amountMinor * pow10BigInt(toMinorUnit - fromMinorUnit);
  }
  const dropDigits: number = fromMinorUnit - toMinorUnit;
  const divisor: bigint = pow10BigInt(dropDigits);
  const isNeg: boolean = amountMinor < 0n;
  const absVal: bigint = isNeg ? -amountMinor : amountMinor;
  const quotient: bigint = absVal / divisor;
  const remainder: bigint = absVal % divisor;
  const rounded: bigint = remainder * 2n >= divisor ? quotient + 1n : quotient;
  return rounded === 0n ? 0n : isNeg ? -rounded : rounded;
};

/** 精确汇率换算（fromMinor -> toMinor；汇率必须严格大于 0） */
export const convertMinorWithRate = (
  amountMinor: bigint,
  fromMinorUnit: number,
  rateStr: string,
  toMinorUnit: number,
): bigint => {
  if (!isPositiveDecimal(rateStr)) {
    throw new Error(`INVALID_EXCHANGE_RATE: "${rateStr}"`);
  }
  const fromDecimal: string = formatMinorToDecimal(amountMinor, fromMinorUnit);
  const converted: bigint | null = multiplyDecimalToMinor(fromDecimal, rateStr, toMinorUnit);
  if (converted === null) {
    throw new Error(`INVALID_EXCHANGE_RATE: "${rateStr}"`);
  }
  return converted;
};

/** 将十进制数量字符串精确转为固定 6 位小数缩放整数（绝不经 JS 浮点） */
export const parseQuantityScaledBigInt = (val: string | null | undefined): bigint | null => {
  const clean: string | null = parseStrictDecimal(val);
  if (clean === null) return null;
  const m: RegExpExecArray | null = PLAIN_DECIMAL_RE.exec(clean);
  if (!m) return null;
  const sign: bigint = m[1] === '-' ? -1n : 1n;
  const intPart: string = m[2];
  const fracPart: string = (m[3] ?? '').padEnd(6, '0').slice(0, 6);
  const total: bigint = BigInt(intPart) * 1_000_000n + BigInt(fracPart);
  return total === 0n ? 0n : sign * total;
};
