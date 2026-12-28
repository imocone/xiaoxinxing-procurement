/* 纯数量文本解析（严格保留原文，仅无歧义时提取数值与单位；空白绝不转0或1） */

export interface ParsedQuantityResult {
  quantityRaw: string | null;
  quantityNum: string | null;
  unit: string | null;
}

const SIMPLE_QTY_RE = /^([+-]?\d+(?:\.\d+)?)\s*([a-zA-Z\u4e00-\u9fa5%²³]{1,16})?$/;

export const parseQuantityInput = (
  rawInput: string | number | null | undefined,
  explicitUnit?: string | null,
): ParsedQuantityResult => {
  const cleanUnit: string | null = explicitUnit?.trim() ? explicitUnit.trim() : null;

  if (rawInput === null || rawInput === undefined) {
    return { quantityRaw: null, quantityNum: null, unit: cleanUnit };
  }

  if (typeof rawInput === 'number') {
    if (!Number.isFinite(rawInput)) {
      return { quantityRaw: null, quantityNum: null, unit: cleanUnit };
    }
    const numStr: string = String(rawInput);
    return { quantityRaw: numStr, quantityNum: numStr, unit: cleanUnit };
  }

  const trimmed: string = rawInput.trim();
  if (!trimmed) {
    return { quantityRaw: null, quantityNum: null, unit: cleanUnit };
  }

  const match: RegExpExecArray | null = SIMPLE_QTY_RE.exec(trimmed);
  if (match) {
    const parsedNum: string = match[1];
    const inlineUnit: string | null = match[2] ? match[2].trim() : null;
    return {
      quantityRaw: trimmed,
      quantityNum: parsedNum,
      unit: cleanUnit ?? inlineUnit,
    };
  }

  // 模糊表达式（如 "2~3台"、"按需"、"1用1备"）保留原文，绝不擅自猜测数值
  return {
    quantityRaw: trimmed,
    quantityNum: null,
    unit: cleanUnit,
  };
};
