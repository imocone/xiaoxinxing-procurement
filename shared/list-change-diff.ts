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
  const power: string[] = [];
  const extraSpecs: ItemSpecParam[] = [];
  for (const s of list) {
    const n = cleanInline(s.name);
    if (!cleanInline(s.value)) continue;
    if (['单机功率', '装机功率', '总功率', '功率说明', '功率'].includes(n)) {
      const value = n === '功率说明' ? cleanInline(s.value) : formatSpecText({ ...s, unit: s.unit || 'kW' });
      power.push(n === '总功率' ? '总 ' + value : value);
    } else if (s.section || n !== '规格型号') {
      extraSpecs.push(s);
    }
  }
  const powerText = power.join(' · ') || null;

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

  const inquiryChanged = (item.oldInquiryQuantity ?? null) !== (item.newInquiryQuantity ?? null);
  const oldQty = cleanInline(inquiryChanged ? item.oldInquiryQuantity ?? item.oldQuantity : item.oldQuantity);
  const newQty = isDeactivated ? '' : cleanInline(inquiryChanged ? item.newInquiryQuantity ?? item.newQuantity : item.newQuantity);
  const qtyChanged = !isDeactivated && (inquiryChanged || oldQty !== newQty);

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

  const groupSpecs = (specs: ItemSpecParam[]) => {
    const map = new Map<string, string>();
    const counts = new Map<string, number>();
    for (const spec of specs) {
      const name = cleanInline(spec.name);
      const value = formatSpecText(spec);
      if (!name || !value) continue;
      const key = spec.section ? `${spec.section} · ${name}` : name;
      const occurrence = (counts.get(key) ?? 0) + 1;
      counts.set(key, occurrence);
      map.set(occurrence === 1 ? key : `${key}（${occurrence}）`, value);
    }
    return map;
  };
  const oldMap = groupSpecs(oldSpecInfo.extraSpecs);
  const newMap = groupSpecs(newSpecInfo.extraSpecs);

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
