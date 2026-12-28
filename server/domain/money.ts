/* 纯精确十进制与最小货币单位整数计算核（复用 shared/money.ts 唯一实现，绝不经 JS 浮点，空值绝不转 0） */
import {
  convertMinorWithRate,
  decimalToMinorBigInt as sharedDecimalToMinorBigInt,
  formatMinorToDecimal,
  isPositiveDecimal,
  multiplyDecimalToMinor,
  parseMinorBigInt,
  parseQuantityScaledBigInt,
  scaleMinorBigInt,
  tryParseMinorBigInt,
  type DerivedCompletenessSummary,
  type DocumentPurpose,
} from '@shared/api.interface';

export {
  convertMinorWithRate,
  formatMinorToDecimal,
  isPositiveDecimal,
  multiplyDecimalToMinor,
  parseMinorBigInt,
  parseQuantityScaledBigInt,
  scaleMinorBigInt,
  tryParseMinorBigInt,
};

/** 将十进制字符串按精确位数（Half-away-from-zero）转为最小货币单位 BigInt；空值返回 null */
export const decimalToMinorBigInt = (
  input: string | null | undefined,
  minorUnit: number = 2,
): bigint | null => sharedDecimalToMinorBigInt(input, minorUnit);

/** 涨跌幅百分比（精确 BigInt 四舍五入保留 1 位小数，Half-away-from-zero，避免 1.99% 被截断为 1.9%） */
export const computeDeltaPercentOneDecimal = (diff: bigint, prevVal: bigint): number | null => {
  if (prevVal === 0n) return null;
  const absPrev: bigint = prevVal < 0n ? -prevVal : prevVal;
  const isNeg: boolean = (diff < 0n) !== (prevVal < 0n);
  const absNum: bigint = (diff < 0n ? -diff : diff) * 1000n;
  const quotient: bigint = absNum / absPrev;
  const remainder: bigint = absNum % absPrev;
  const rounded: bigint = remainder * 2n >= absPrev ? quotient + 1n : quotient;
  if (rounded === 0n) return 0;
  return Number(isNeg ? -rounded : rounded) / 10;
};

/** 根据本版全部原件关联用途推导齐套状态（一份文件可含多用途，绝不靠文件数量硬猜） */
export const deriveCompletenessFromPurposes = (
  purposeGroups: DocumentPurpose[][],
): DerivedCompletenessSummary => {
  const allPurposes: Set<DocumentPurpose> = new Set<DocumentPurpose>();
  for (const group of purposeGroups) {
    for (const p of group) {
      allPurposes.add(p);
    }
  }

  const hasQuoteDoc: boolean = allPurposes.has('quote');
  const hasTechAgreementDoc: boolean = allPurposes.has('tech_agreement');
  const missingPurposes: DocumentPurpose[] = [];
  if (!hasQuoteDoc) missingPurposes.push('quote');
  if (!hasTechAgreementDoc) missingPurposes.push('tech_agreement');

  if (hasQuoteDoc && hasTechAgreementDoc) {
    return {
      hasQuoteDoc,
      hasTechAgreementDoc,
      missingPurposes,
      label: '已附报价及技术资料，内容另核',
      isComplete: true,
    };
  }
  if (hasQuoteDoc && !hasTechAgreementDoc) {
    return {
      hasQuoteDoc,
      hasTechAgreementDoc,
      missingPurposes,
      label: '缺技术协议',
      isComplete: false,
    };
  }
  if (!hasQuoteDoc && hasTechAgreementDoc) {
    return {
      hasQuoteDoc,
      hasTechAgreementDoc,
      missingPurposes,
      label: '缺报价书',
      isComplete: false,
    };
  }
  return {
    hasQuoteDoc,
    hasTechAgreementDoc,
    missingPurposes,
    label: '待补齐原件',
    isComplete: false,
  };
};
