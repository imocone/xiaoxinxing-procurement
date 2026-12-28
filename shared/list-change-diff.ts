import type { ItemSpecParam } from './contracts/requirements';
import type { ListChangeImpactItemDto } from './contracts/sourcing';

const cleanInline = (value: string | null | undefined): string =>
  (value ?? '').replace(/\s+/g, ' ').trim();

const cleanMultiline = (value: string | null | undefined): string =>
  (value ?? '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .join('\n');

const formatSpecText = (spec: ItemSpecParam): string => {
  const val = cleanMultiline(spec.value);
  const unit = cleanInline(spec.unit);
  if (!val) return '';
  if (!unit) return val;
  if (val.toLowerCase().endsWith(unit.toLowerCase())) return val;
  return `${val} ${unit}`;
};

const extractPowerAndExtraSpecs = (specs: ItemSpecParam[] | null | undefined): {
  powerText: string | null;
  extraSpecs: ItemSpecParam[];
} => {
  const list = specs ?? [];
  let unitPower: string | null = null;
  let totalPower: string | null = null;
  let powerNote: string | null = null;
  const extraSpecs: ItemSpecParam[] = [];

  for (const s of list) {
    const n = s.name.trim();
    const v = s.value.trim();
    if (s.section) {
      extraSpecs.push(s);
      continue;
    }
    if (!v || n === '规格型号') continue;
    if (n === '单机功率' || n === '装机功率') {
      unitPower = formatSpecText({ ...s, unit: s.unit || 'kW' });
    } else if (n === '总功率') {
      totalPower = formatSpecText({ ...s, unit: s.unit || 'kW' });
    } else if (n === '功率说明') {
      powerNote = cleanInline(v) || null;
    } else {
      extraSpecs.push(s);
    }
  }

  let powerText: string | null = null;
  if (unitPower && totalPower && unitPower !== totalPower) {
    powerText = `单机 ${unitPower} · 总 ${totalPower}`;
  } else if (unitPower) {
    powerText = unitPower;
  } else if (totalPower) {
    powerText = `总 ${totalPower}`;
  } else if (powerNote) {
    powerText = powerNote;
  }

  return { powerText, extraSpecs };
};

export interface ListImpactSpecDiffRow {
  label: string;
  oldValue: string | null;
  newValue: string | null;
  changed: boolean;
}

export interface AnalyzedListImpact {
  item: ListChangeImpactItemDto;
  isDeactivated: boolean;
  oldName: string;
  newName: string | null;
  nameChanged: boolean;
  oldModel: string;
  newModel: string;
  modelChanged: boolean;
  oldQty: string;
  newQty: string;
  qtyChanged: boolean;
  oldPower: string | null;
  newPower: string | null;
  powerChanged: boolean;
  oldConditions: string;
  newConditions: string;
  conditionsChanged: boolean;
  changedSpecRows: ListImpactSpecDiffRow[];
  unchangedSpecRows: ListImpactSpecDiffRow[];
  /** 是否属于规格型号、数量、功率或停用等硬指标变化 */
  isCoreChange: boolean;
}

export function analyzeListImpact(item: ListChangeImpactItemDto): AnalyzedListImpact {
  const isDeactivated = item.changeType === 'deactivated';
  const oldName = cleanInline(item.oldName ?? item.name);
  const newName = isDeactivated ? null : cleanInline(item.newName ?? item.name);
  const nameChanged = !isDeactivated && Boolean(oldName && newName && oldName !== newName);

  const oldModel = cleanInline(item.oldModelSpec);
  const newModel = isDeactivated ? '' : cleanInline(item.newModelSpec);
  const modelChanged = !isDeactivated && oldModel !== newModel;

  const oldQty = cleanInline(item.oldQuantity);
  const newQty = isDeactivated ? '' : cleanInline(item.newQuantity);
  const qtyChanged = !isDeactivated && oldQty !== newQty;

  const oldSpecInfo = extractPowerAndExtraSpecs(item.oldSpecs);
  const newSpecInfo = isDeactivated
    ? { powerText: null, extraSpecs: [] as ItemSpecParam[] }
    : extractPowerAndExtraSpecs(item.newSpecs);
  const oldPower = oldSpecInfo.powerText;
  const newPower = newSpecInfo.powerText;
  const powerChanged = !isDeactivated && cleanInline(oldPower) !== cleanInline(newPower);

  const oldConditions = cleanMultiline(item.oldOperatingConditions);
  const newConditions = isDeactivated ? '' : cleanMultiline(item.newOperatingConditions);
  const conditionsChanged = !isDeactivated && oldConditions !== newConditions;

  const oldMap = new Map<string, string>();
  for (const s of oldSpecInfo.extraSpecs) {
    const label = cleanInline(s.name);
    const val = formatSpecText(s);
    if (!label || !val) continue;
    oldMap.set(label, oldMap.has(label) ? `${oldMap.get(label)}\n${val}` : val);
  }
  const newMap = new Map<string, string>();
  for (const s of newSpecInfo.extraSpecs) {
    const label = cleanInline(s.name);
    const val = formatSpecText(s);
    if (!label || !val) continue;
    newMap.set(label, newMap.has(label) ? `${newMap.get(label)}\n${val}` : val);
  }

  const allLabels = Array.from(new Set([...oldMap.keys(), ...newMap.keys()]));
  const changedSpecRows: ListImpactSpecDiffRow[] = [];
  const unchangedSpecRows: ListImpactSpecDiffRow[] = [];
  for (const label of allLabels) {
    const ov = oldMap.get(label) ?? null;
    const nv = isDeactivated ? null : (newMap.get(label) ?? null);
    const changed = isDeactivated ? Boolean(ov) : cleanInline(ov) !== cleanInline(nv);
    const row: ListImpactSpecDiffRow = { label, oldValue: ov, newValue: nv, changed };
    if (changed) changedSpecRows.push(row);
    else unchangedSpecRows.push(row);
  }

  const isCoreChange = isDeactivated || modelChanged || qtyChanged || powerChanged;

  return {
    item,
    isDeactivated,
    oldName,
    newName,
    nameChanged,
    oldModel,
    newModel,
    modelChanged,
    oldQty,
    newQty,
    qtyChanged,
    oldPower,
    newPower,
    powerChanged,
    oldConditions,
    newConditions,
    conditionsChanged,
    changedSpecRows,
    unchangedSpecRows,
    isCoreChange,
  };
}

export function buildListChangeRequoteQuestion(
  impacts: readonly ListChangeImpactItemDto[],
  activeListVersionNo: number,
): string {
  const summaryLines = impacts.map((it, idx) => {
    const a = analyzeListImpact(it);
    const shortName = cleanInline(it.name);
    if (a.isDeactivated) {
      return `${idx + 1}. ${it.itemCode}（${shortName}）：新版清单 V${activeListVersionNo} 已取消停用，请从报价中核减或按新清单对应项调整`;
    }
    const parts: string[] = [];
    if (a.modelChanged) {
      parts.push(`规格型号 ${a.oldModel || '未指定'} → ${a.newModel || '未指定'}`);
    }
    if (a.qtyChanged) {
      parts.push(`数量 ${a.oldQty || '—'} → ${a.newQty || '—'}`);
    }
    if (a.powerChanged) {
      parts.push(`功率 ${a.oldPower || '未指定'} → ${a.newPower || '未指定'}`);
    }
    const detail = parts.join('，') || it.changeSummary;
    return `${idx + 1}. ${it.itemCode}（${shortName}）：${detail}`;
  });
  return `【设备清单升级至 V${activeListVersionNo} 要求重报】我方项目设备清单已更新至 V${activeListVersionNo}，贵司已报设备中有 ${impacts.length} 项发生调整，请按随附最新清单 V${activeListVersionNo} 核实并重新报价：\n${summaryLines.join('\n')}`;
}
