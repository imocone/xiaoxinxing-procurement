/* 设备清单展示与无损编辑纯工具函数（单向依赖，零循环引用） */
import type { ItemSpecParam, ProjectItemDto } from '@shared/api.interface';

export interface ParsedSourceNote {
  /** 设计院真实备注内容（不含末尾「来源：xxx.xlsx」溯源标签） */
  remark: string;
  /** 原始文件溯源文本（如 02_清源矿业_设备采购清单_85项.xlsx (第4行)） */
  origin: string;
}

/** 拆分 sourceNote 中的「真实备注」与「文件来源溯源」，便于列表突出显示备注且编辑时无损保留溯源 */
export const splitSourceNote = (raw: string | null | undefined): ParsedSourceNote => {
  const text: string = (raw ?? '').trim();
  if (!text) return { remark: '', origin: '' };

  const sepMatch: RegExpMatchArray | null = text.match(/^([\s\S]*?)\s*[｜|]\s*来源[:：]\s*(.+)$/);
  if (sepMatch) {
    return {
      remark: sepMatch[1].trim(),
      origin: sepMatch[2].trim(),
    };
  }
  const originOnlyMatch: RegExpMatchArray | null = text.match(/^来源[:：]\s*(.+)$/);
  if (originOnlyMatch) {
    return {
      remark: '',
      origin: originOnlyMatch[1].trim(),
    };
  }
  return { remark: text, origin: '' };
};

/** 合并编辑后的备注与原溯源文本（确保保存时无损保留 Excel 行号溯源） */
export const joinSourceNote = (remark: string, origin: string): string | null => {
  const r: string = remark.trim();
  const o: string = origin.trim();
  if (r && o) return `${r}｜来源：${o}`;
  if (r) return r;
  if (o) return `来源：${o}`;
  return null;
};

export interface ExtractedPowerAndSpecs {
  unitPowerText: string | null;
  totalPowerText: string | null;
  powerSummary: string | null;
  extraSpecs: ItemSpecParam[];
}

const formatSpecValueWithUnit = (spec: ItemSpecParam): string => {
  const val: string = spec.value.trim();
  const unit: string = (spec.unit ?? '').trim();
  if (!val) return '';
  if (!unit) return val;
  if (val.toLowerCase().endsWith(unit.toLowerCase())) return val;
  return `${val} ${unit}`;
};

/** 从结构化 specs 数组中提取带单位的单机功率、总功率与其他技术参数，绝不把「22 kW」截成裸数字「22」 */
export const extractItemSpecsDisplay = (
  specs: ItemSpecParam[] | null | undefined,
): ExtractedPowerAndSpecs => {
  const list: ItemSpecParam[] = specs ?? [];
  let unitPowerText: string | null = null;
  let totalPowerText: string | null = null;
  const extraSpecs: ItemSpecParam[] = [];

  for (const s of list) {
    const n: string = s.name.trim();
    const v: string = s.value.trim();
    if (s.section) { extraSpecs.push(s); continue; }
    if (!v || n === '规格型号') continue;
    if (n === '单机功率' || n === '装机功率') {
      unitPowerText = formatSpecValueWithUnit({ ...s, unit: s.unit || 'kW' });
    } else if (n === '总功率') {
      totalPowerText = formatSpecValueWithUnit({ ...s, unit: s.unit || 'kW' });
    } else {
      extraSpecs.push(s);
    }
  }

  let powerSummary: string | null = null;
  if (unitPowerText && totalPowerText && unitPowerText !== totalPowerText) {
    powerSummary = `单机 ${unitPowerText} · 总 ${totalPowerText}`;
  } else if (unitPowerText) {
    powerSummary = unitPowerText;
  } else if (totalPowerText) {
    powerSummary = `总 ${totalPowerText}`;
  }

  return { unitPowerText, totalPowerText, powerSummary, extraSpecs };
};

/** 为当前勾选的一批设备自动推算顺口的分包名称 */
export const suggestPackageName = (
  selectedItems: ProjectItemDto[],
  existingCount: number,
): string => {
  if (selectedItems.length === 0) return '';
  const mains: ProjectItemDto[] = selectedItems.filter((i) => !i.parentId);
  const basis: ProjectItemDto[] = mains.length > 0 ? mains : selectedItems;
  const cats: string[] = Array.from(
    new Set(basis.map((i) => (i.categoryPath ?? '').trim()).filter(Boolean)),
  );
  const seq: string = String(existingCount + 1).padStart(2, '0');
  if (basis.length === 1) {
    return `${basis[0].currentRevision?.name || basis[0].itemCode}专包`;
  }
  if (cats.length === 1) {
    return `${cats[0]}分包`;
  }
  return `采购分包 ${seq}`;
};

/** 生成规范顺排包编号（PKG-01, PKG-02...），避开当前方案已有包号 */
export const generateNextPackageCode = (existingCodes: string[]): string => {
  const used: Set<string> = new Set(existingCodes.map((c) => c.trim().toUpperCase()));
  let seq: number = existingCodes.length + 1;
  while (used.has(`PKG-${String(seq).padStart(2, '0')}`)) {
    seq += 1;
  }
  return `PKG-${String(seq).padStart(2, '0')}`;
};
