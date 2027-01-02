/* 纯正 M 样式项目设备预算总表 Excel 导出器（Sheet 1 详细预算矩阵带公式与催办表 + Sheet 2 报集团机组简表，与网页全景预算 100% 同源同数） */
import ExcelJS from 'exceljs';
import {
  formatMinorToDecimal,
  formatQtyWithUnit,
  formatShanghaiDateTime,
  tryParseMinorBigInt,
  type BudgetAssemblyGroupSummary,
  type BudgetColumnReconciliation,
  type BudgetItemSummary,
  type ComparisonColumnView,
  type ComparisonEvaluationResponse,
  type ProjectBudgetSummary,
} from '@shared/api.interface';

export interface BudgetSupplierContactInfo {
  supplierId: string;
  name: string;
  capabilities: string[];
  contactText: string;
}

export interface RenderProjectBudgetWorkbookOptions {
  projectCode: string;
  projectName: string;
  title?: string;
  displayUnit: 'wan' | 'yuan';
  excludeSingleLineMajorDeviation: boolean;
  preferLocked: boolean;
  includeEstimates: boolean;
  evaluation: ComparisonEvaluationResponse;
  summary: ProjectBudgetSummary;
  supplierContacts: ReadonlyMap<string, BudgetSupplierContactInfo>;
}

const FONT_NAME = 'PingFang SC';
const C_TITLE = 'FF1A1A1A';
const C_TEXT = 'FF2D2D2D';
const C_STRONG = 'FF2C2C2C';
const C_MUTED = 'FF737373';
const C_LINE_DARK = 'FF4A4A4A';
const C_LINE_LIGHT = 'FFE2E2E2';
const C_LINE_MID = 'FFCCCCCC';
const C_RED_BG = 'FFFDF2F2';
const C_RED_TXT = 'FF9B2C2C';
const C_WARN_BG = 'FFFAF6EC';
const C_WARN_TXT = 'FF8A5A00';
const C_POS_BG = 'FFEBF5EE';
const C_POS_TXT = 'FF1E6B3A';
const C_HDR_BG = 'FFF2F2F2';
const C_ZEBRA = 'FFF8F8F8';
const C_WHITE = 'FFFFFFFF';
const C_TOT_BG = 'FFEFEFEF';
const C_SUB_BG = 'FFF5F5F5';
const C_AG_BG = 'FFEDEDEC';

const BORDER_HDR: Partial<ExcelJS.Borders> = {
  top: { style: 'medium', color: { argb: C_LINE_DARK } },
  bottom: { style: 'thin', color: { argb: C_LINE_DARK } },
};
const BORDER_ROW: Partial<ExcelJS.Borders> = {
  bottom: { style: 'thin', color: { argb: C_LINE_LIGHT } },
};
const BORDER_SUB: Partial<ExcelJS.Borders> = {
  top: { style: 'thin', color: { argb: C_LINE_MID } },
  bottom: { style: 'thin', color: { argb: C_LINE_MID } },
};
const BORDER_TOT: Partial<ExcelJS.Borders> = {
  top: { style: 'thin', color: { argb: C_LINE_DARK } },
  bottom: { style: 'double', color: { argb: C_LINE_DARK } },
};

const fill = (argb: string): ExcelJS.FillPattern => ({
  type: 'pattern',
  pattern: 'solid',
  fgColor: { argb },
});

const font = (opts?: {
  size?: number;
  bold?: boolean;
  italic?: boolean;
  color?: string;
}): Partial<ExcelJS.Font> => ({
  name: FONT_NAME,
  size: opts?.size ?? 9.5,
  bold: opts?.bold ?? false,
  italic: opts?.italic ?? false,
  color: { argb: opts?.color ?? C_TEXT },
});

function colLetter(index1Based: number): string {
  let n = index1Based;
  let out = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

function estimateRowHeight(texts: readonly string[], widths: readonly number[], minH = 20): number {
  let maxLines = 1;
  for (let i = 0; i < texts.length; i += 1) {
    const txt = texts[i] || '';
    const w = Math.max(8, widths[i] || 16);
    const paras = txt.split('\n');
    let lines = 0;
    for (const p of paras) {
      let visual = 0;
      for (const ch of p) {
        visual += ch.charCodeAt(0) > 255 ? 2 : 1.05;
      }
      lines += Math.max(1, Math.ceil(visual / w));
    }
    if (lines > maxLines) maxLines = lines;
  }
  return Math.max(minH, maxLines * 13.5 + 7);
}

/** 将 minor BigInt 精确转为万元或元数值（用于 Excel 参与公式运算） */
function minorToExcelValue(
  minorStr: string | null | undefined,
  minorUnit: number,
  displayUnit: 'wan' | 'yuan',
): number | null {
  const big = tryParseMinorBigInt(minorStr);
  if (big === null) return null;
  if (displayUnit === 'wan') {
    const shift = minorUnit + 4;
    const scale = 10n ** BigInt(shift);
    // 保留到 0.01 万元（即 100 元）精度，Half-away-from-zero 舍入
    const scaled2 = (big * 100n + (big >= 0n ? scale / 2n : -(scale / 2n))) / scale;
    const num = Number(scaled2) / 100;
    return Number.isFinite(num) ? num : null;
  }
  const decStr = formatMinorToDecimal(big, minorUnit);
  const num = Number(decStr);
  return Number.isFinite(num) ? num : null;
}

function coverageStatusLabel(item: BudgetItemSummary): string {
  if (item.coverageStatus === 'locked') {
    return item.lockedSuppliers.length > 0 ? `已定标(${item.lockedSuppliers[0]})` : '已定标';
  }
  if (item.includedInHostOnly) return '含于主机';
  if (item.coverageStatus === 'multi_quoted') return `已报 ${item.coveredSupplierCount} 家`;
  if (item.coverageStatus === 'single_quoted') return '独报 1 家';
  if (item.budgetSource === 'estimate') return '预估占位';
  if (item.coverageStatus === 'invited_waiting') {
    return item.hasOverdueWaiting
      ? `已询${item.waitingSuppliers.length}·逾期未报`
      : `已询${item.waitingSuppliers.length}·待回`;
  }
  return '未发询';
}

function buildItemRemark(item: BudgetItemSummary): string {
  const parts: string[] = [];
  if (item.coverageStatus === 'locked') {
    parts.push(`已锁定：${item.lockedSuppliers.join('、')}`);
  }
  if (item.budgetSource === 'estimate' && item.estimate) {
    parts.push(`内部预估占位${item.estimate.note ? `（${item.estimate.note}）` : ''}`);
  } else if (item.estimate && item.medianMinor !== null) {
    parts.push(`原预估${item.estimate.note ? `：${item.estimate.note}` : ''}`);
  }
  if (item.singleLineIssueNotes.length > 0) {
    parts.push(`单行偏差：${item.singleLineIssueNotes.join('；')}`);
  }
  if (item.isHighSpread && item.spreadPct !== null) {
    parts.push(`高低价差 +${item.spreadPct}%（${item.minSupplierName ?? ''} vs ${item.maxSupplierName ?? ''}）`);
  }
  if (item.bundleSupplierNames.length > 0) {
    parts.push(`合报不可拆：${item.bundleSupplierNames.join('、')}`);
  }
  if (item.includedInHostOnly) {
    parts.push(`含于主机：${item.includedSupplierNames.join('、')}`);
  }
  if (item.coverageStatus === 'invited_waiting') {
    const waitList = item.waitingSuppliers
      .map((w) => `${w.supplierName}${w.dueDate ? `(约${w.dueDate.slice(5)})` : ''}`)
      .join('、');
    parts.push(`待回函：${waitList}`);
  } else if (item.coverageStatus === 'uninvited') {
    parts.push('尚未发询');
  }
  if (item.eliminatedSuppliers.length > 0 && item.coveredSupplierCount === 0) {
    parts.push(`已淘汰：${item.eliminatedSuppliers.map((e) => e.supplierName).join('、')}`);
  }
  return parts.join('｜');
}

interface VendorColumnSpec {
  supplierId: string;
  supplierName: string;
  columns: ComparisonColumnView[];
  reconciliation: BudgetColumnReconciliation | null;
}

export async function renderProjectBudgetWorkbook(
  opts: RenderProjectBudgetWorkbookOptions,
): Promise<Buffer> {
  const {
    projectCode,
    projectName,
    displayUnit,
    excludeSingleLineMajorDeviation,
    preferLocked,
    includeEstimates,
    evaluation,
    summary,
    supplierContacts,
  } = opts;

  const wb = new ExcelJS.Workbook();
  wb.creator = '采购全流程管理系统';
  wb.created = new Date();
  const unitLabel = displayUnit === 'wan' ? '万元' : '元';
  const numFmt = displayUnit === 'wan' ? '#,##0.00' : summary.minorUnit > 0 ? `#,##0.${'0'.repeat(summary.minorUnit)}` : '#,##0';
  const diffFmt = displayUnit === 'wan' ? '+#,##0.00;-0.00;0.00' : '+#,##0;-0;0';
  const asOfText = formatShanghaiDateTime(new Date());

  // 聚合按供应商唯一列（同厂一列）
  const activeCols = evaluation.columns.filter(
    (c) => c.currentResponse !== false && !c.integrityHold,
  );
  const recByVer = new Map(summary.reconciliations.map((r) => [r.proposalVersionId, r]));
  const vendorCols: VendorColumnSpec[] = [];
  const vendorMap = new Map<string, VendorColumnSpec>();
  for (const col of activeCols) {
    const existing = vendorMap.get(col.supplierId);
    if (existing) {
      existing.columns.push(col);
    } else {
      const spec: VendorColumnSpec = {
        supplierId: col.supplierId,
        supplierName: col.supplierName,
        columns: [col],
        reconciliation: recByVer.get(col.proposalVersionId) ?? null,
      };
      vendorMap.set(col.supplierId, spec);
      vendorCols.push(spec);
    }
  }

  const hasAnyEstimate = summary.orderedItems.some((it) => it.estimate !== null);

  // ==================== Sheet 1: 设备报价预算明细 ====================
  const ws1 = wb.addWorksheet('设备报价预算明细', {
    views: [{ state: 'frozen', xSplit: 4, ySplit: 3, showGridLines: false }],
  });

  const cSupStart = 8;
  const cSupEnd = cSupStart + vendorCols.length - 1;
  const cEst = hasAnyEstimate ? cSupEnd + 1 : -1;
  const cMin = hasAnyEstimate ? cEst + 1 : cSupEnd + 1;
  const cBudget = cMin + 1;
  const cMax = cBudget + 1;
  const cDiff = cMax + 1;
  const cRmk = cDiff + 1;
  const maxCol = cRmk;

  const titleText = opts.title?.trim() || `${projectName}（${projectCode}）— 设备报价预算明细表`;
  ws1.mergeCells(1, 1, 1, maxCol);
  const tCell = ws1.getCell(1, 1);
  tCell.value = titleText;
  tCell.font = font({ size: 14, bold: true, color: C_TITLE });
  tCell.alignment = { horizontal: 'left', vertical: 'middle' };
  ws1.getRow(1).height = 26;

  const policyParts = [
    `截至 ${asOfText}`,
    `金额单位：${unitLabel}（${summary.currency}）`,
    preferLocked ? '口径：已定标按锁定价，未定标按市场中位' : '口径：纯市场中位价',
    excludeSingleLineMajorDeviation ? '已剔除单行重大偏差/过期/旧清单报价' : '全量有效报价参算',
    includeEstimates ? '未报项已计入内部参考估价占位' : '仅计真实报价（不含预估）',
  ];
  ws1.mergeCells(2, 1, 2, maxCol);
  const subCell = ws1.getCell(2, 1);
  subCell.value = policyParts.join(' ｜ ');
  subCell.font = font({ size: 8.8, color: C_MUTED });
  subCell.alignment = { horizontal: 'left', vertical: 'middle' };
  ws1.getRow(2).height = 18;

  // 表头第 3 行
  const headers: string[] = ['序号', '工段', '采购编号', '设备名称', '初选规格', '数量', '覆盖状态'];
  for (const vc of vendorCols) {
    headers.push(vc.supplierName);
  }
  if (hasAnyEstimate) headers.push(`内部预估\n(${unitLabel})`);
  headers.push(
    `最低价\n(${unitLabel})`,
    `${preferLocked ? '预算参考' : '市场中位'}\n(${unitLabel})`,
    `最高价\n(${unitLabel})`,
    `最高-参考\n差额(${unitLabel})`,
    '偏差 / 口径与缺口说明',
  );
  ws1.getRow(3).height = 28;
  headers.forEach((h, i) => {
    const c = ws1.getCell(3, i + 1);
    c.value = h;
    c.font = font({ size: 9, bold: true, color: C_STRONG });
    c.fill = fill(C_HDR_BG);
    c.border = BORDER_HDR;
    c.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
  });

  // 按顺序写入设备行，并记录机组汇总行和独立设备行号（用于精确汇总且防主配重算）
  const renderedAg = new Set<string>();
  const summaryUnitSheet1Rows: Array<{
    sheet1Row: number;
    code: string;
    categoryPath: string;
    name: string;
    qtyText: string;
    unitText: string;
    remark: string;
    isGroup: boolean;
  }> = [];
  const demandRowNums: number[] = [];
  const groupSummaryRowNums: number[] = [];

  let curRow = 4;
  let seq = 0;

  const supRange = (rn: number): string =>
    vendorCols.length > 0 ? `${colLetter(cSupStart)}${rn}:${colLetter(cSupEnd)}${rn}` : '';

  const writeAssemblyGroupRow = (agName: string, ag: BudgetAssemblyGroupSummary): void => {
    const rn = curRow++;
    groupSummaryRowNums.push(rn);
    const groupRowDto = evaluation.targetItems.find(
      (r) => r.itemKind === 'group' && (r.assemblyGroup ?? '').trim() === agName,
    );
    const agCode = groupRowDto?.itemCode ?? agName;
    const baseName = groupRowDto?.name ? groupRowDto.name.replace(/\r?\n/g, ' - ') : agName;
    const statusText =
      ag.budgetSource === 'locked'
        ? '整组已定标'
        : ag.completeSupplierCount > 0
          ? `整组 ${ag.completeSupplierCount} 家齐套`
          : `部分覆盖 ${ag.coveredMemberCount}/${ag.memberCount}`;
    const rmkText = ag.isPartialGroup
      ? '无厂家完整齐套，暂按成员覆盖累加'
      : '按同厂整组实报合计计算区间，避免主配重复叠加';

    ws1.getRow(rn).height = 23;
    const baseVals = [
      '组',
      ag.categoryPath,
      agCode,
      `${baseName}（成套机组汇总）`,
      '成套',
      `${ag.memberCount}项`,
      statusText,
    ];
    baseVals.forEach((v, i) => {
      const c = ws1.getCell(rn, i + 1);
      c.value = v;
      c.fill = fill(C_AG_BG);
      c.border = BORDER_SUB;
      c.font = font({ size: 9, bold: i === 2 || i === 3 || i === 6, color: C_TITLE });
      c.alignment = {
        horizontal: i === 0 || i === 5 || i === 6 ? 'center' : 'left',
        vertical: 'middle',
        wrapText: true,
      };
    });

    vendorCols.forEach((vc, vi) => {
      const ci = cSupStart + vi;
      const val = minorToExcelValue(ag.perVendorAmountMinor[vc.supplierId], summary.minorUnit, displayUnit);
      const c = ws1.getCell(rn, ci);
      c.value = val;
      c.fill = fill(C_AG_BG);
      c.border = BORDER_SUB;
      c.font = font({ size: 9, bold: true, color: C_STRONG });
      c.numFmt = numFmt;
      c.alignment = { horizontal: 'right', vertical: 'middle' };
    });

    if (hasAnyEstimate) {
      const ce = ws1.getCell(rn, cEst);
      ce.value = null;
      ce.fill = fill(C_AG_BG);
      ce.border = BORDER_SUB;
    }

    const minVal = minorToExcelValue(ag.minMinor, summary.minorUnit, displayUnit);
    const budVal = minorToExcelValue(ag.budgetMinor, summary.minorUnit, displayUnit);
    const maxVal = minorToExcelValue(ag.maxMinor, summary.minorUnit, displayUnit);

    const cMinCell = ws1.getCell(rn, cMin);
    cMinCell.value = minVal;
    cMinCell.fill = fill(C_AG_BG);
    cMinCell.border = BORDER_SUB;
    cMinCell.font = font({ size: 9, bold: true, color: C_POS_TXT });
    cMinCell.numFmt = numFmt;
    cMinCell.alignment = { horizontal: 'right', vertical: 'middle' };

    const cBudCell = ws1.getCell(rn, cBudget);
    cBudCell.value = budVal;
    cBudCell.fill = fill(C_AG_BG);
    cBudCell.border = BORDER_SUB;
    cBudCell.font = font({ size: 9.5, bold: true, color: C_TITLE });
    cBudCell.numFmt = numFmt;
    cBudCell.alignment = { horizontal: 'right', vertical: 'middle' };

    const cMaxCell = ws1.getCell(rn, cMax);
    cMaxCell.value = maxVal;
    cMaxCell.fill = fill(C_AG_BG);
    cMaxCell.border = BORDER_SUB;
    cMaxCell.font = font({ size: 9, bold: true, color: C_STRONG });
    cMaxCell.numFmt = numFmt;
    cMaxCell.alignment = { horizontal: 'right', vertical: 'middle' };

    const cDifCell = ws1.getCell(rn, cDiff);
    const budL = colLetter(cBudget);
    const maxL = colLetter(cMax);
    cDifCell.value =
      budVal !== null && maxVal !== null
        ? { formula: `=IF(OR(${budL}${rn}="",${maxL}${rn}=""),"",${maxL}${rn}-${budL}${rn})`, result: maxVal - budVal }
        : null;
    cDifCell.fill = fill(C_AG_BG);
    cDifCell.border = BORDER_SUB;
    cDifCell.font = font({ size: 9, bold: true, color: C_MUTED });
    cDifCell.numFmt = diffFmt;
    cDifCell.alignment = { horizontal: 'right', vertical: 'middle' };

    const cRmkCell = ws1.getCell(rn, cRmk);
    cRmkCell.value = rmkText;
    cRmkCell.fill = fill(C_AG_BG);
    cRmkCell.border = BORDER_SUB;
    cRmkCell.font = font({ size: 8.5, italic: true, color: C_MUTED });
    cRmkCell.alignment = { horizontal: 'left', vertical: 'middle', wrapText: true };

    summaryUnitSheet1Rows.push({
      sheet1Row: rn,
      code: agCode,
      categoryPath: ag.categoryPath,
      name: `${baseName}（成套含配套件）`,
      qtyText: groupRowDto?.quantityRaw || '1',
      unitText: groupRowDto?.unit || '组',
      remark: statusText,
      isGroup: true,
    });
  };

  for (const item of summary.orderedItems) {
    if (item.assemblyGroup && !renderedAg.has(item.assemblyGroup)) {
      renderedAg.add(item.assemblyGroup);
      const ag = summary.assemblyGroups[item.assemblyGroup];
      if (ag) writeAssemblyGroupRow(item.assemblyGroup, ag);
    }

    seq += 1;
    const rn = curRow++;
    demandRowNums.push(rn);
    const isUnquotedRed =
      (item.coverageStatus === 'uninvited' || item.coverageStatus === 'invited_waiting') &&
      item.budgetSource === 'none';
    const isEstimateWarn = item.budgetSource === 'estimate';
    const isLockedPos = item.coverageStatus === 'locked';
    const rowBg = isUnquotedRed
      ? C_RED_BG
      : isEstimateWarn
        ? C_WARN_BG
        : isLockedPos
          ? C_POS_BG
          : seq % 2 === 0
            ? C_ZEBRA
            : C_WHITE;

    const cleanName = item.name.replace(/\r?\n/g, ' - ').trim();
    const specText = (item.modelSpec ?? '').replace(/\r?\n/g, ' ').trim() || '—';
    const qtyDisplay = formatQtyWithUnit(item.quantityRaw, item.unit) || '—';
    const statusText = coverageStatusLabel(item);
    const rmkText = buildItemRemark(item);

    ws1.getRow(rn).height = estimateRowHeight([cleanName, specText, rmkText], [22, 16, 40], 20);

    const baseVals = [
      seq,
      item.categoryPath,
      item.itemCode,
      item.assemblyGroup ? `  · ${cleanName}` : cleanName,
      specText,
      qtyDisplay,
      statusText,
    ];
    baseVals.forEach((v, i) => {
      const c = ws1.getCell(rn, i + 1);
      c.value = v;
      c.fill = fill(rowBg);
      c.border = BORDER_ROW;
      const txtColor = isUnquotedRed
        ? C_RED_TXT
        : isEstimateWarn && i === 6
          ? C_WARN_TXT
          : isLockedPos && i === 6
            ? C_POS_TXT
            : item.itemRole === 'accessory'
              ? C_MUTED
              : C_TEXT;
      c.font = font({ size: 9, bold: (i === 2 || i === 6) && (isUnquotedRed || isLockedPos), color: txtColor });
      c.alignment = {
        horizontal: i === 0 || i === 5 || i === 6 ? 'center' : 'left',
        vertical: 'middle',
        wrapText: true,
      };
    });

    // 各供应商单元格
    const offerBySup = new Map(item.offers.map((o) => [o.supplierId, o]));
    const incSet = new Set(item.includedSupplierNames);
    const bunSet = new Set(item.bundleSupplierNames);

    let numericVendorCount = 0;
    vendorCols.forEach((vc, vi) => {
      const ci = cSupStart + vi;
      const c = ws1.getCell(rn, ci);
      c.fill = fill(rowBg);
      c.border = BORDER_ROW;
      const offer = offerBySup.get(vc.supplierId);
      if (offer) {
        const val = minorToExcelValue(offer.amountMinor, summary.minorUnit, displayUnit);
        if (offer.excludedByToggle) {
          c.value = val !== null ? `已剔(${val.toFixed(2)})` : '偏差已剔';
          c.font = font({ size: 8, italic: true, color: C_WARN_TXT });
          c.alignment = { horizontal: 'center', vertical: 'middle' };
        } else {
          c.value = val;
          c.numFmt = numFmt;
          c.font = font({
            size: 9,
            color: offer.singleLineRiskLabels.length > 0 ? C_WARN_TXT : C_TEXT,
          });
          c.alignment = { horizontal: 'right', vertical: 'middle' };
          if (val !== null) numericVendorCount += 1;
        }
      } else if (incSet.has(vc.supplierName)) {
        c.value = '含于主机';
        c.font = font({ size: 8, italic: true, color: C_MUTED });
        c.alignment = { horizontal: 'center', vertical: 'middle' };
      } else if (bunSet.has(vc.supplierName)) {
        c.value = '合报价';
        c.font = font({ size: 8, italic: true, color: C_MUTED });
        c.alignment = { horizontal: 'center', vertical: 'middle' };
      } else {
        c.value = null;
      }
    });

    // 内部参考估价列（可选）
    const estVal = item.estimate && !item.estimate.missingRate
      ? minorToExcelValue(item.estimate.estimateMinor, summary.minorUnit, displayUnit)
      : null;
    if (hasAnyEstimate) {
      const ce = ws1.getCell(rn, cEst);
      ce.value = estVal;
      ce.fill = fill(rowBg);
      ce.border = BORDER_ROW;
      ce.font = font({ size: 9, italic: true, color: C_WARN_TXT });
      ce.numFmt = numFmt;
      ce.alignment = { horizontal: 'right', vertical: 'middle' };
    }

    const rng = supRange(rn);
    const minVal = minorToExcelValue(item.minMinor, summary.minorUnit, displayUnit);
    const budVal = minorToExcelValue(item.budgetMinor, summary.minorUnit, displayUnit);
    const maxVal = minorToExcelValue(item.maxMinor, summary.minorUnit, displayUnit);

    const cMinCell = ws1.getCell(rn, cMin);
    cMinCell.value =
      rng && numericVendorCount > 0
        ? { formula: `=IF(COUNT(${rng})=0,"",MIN(${rng}))`, result: minVal ?? undefined }
        : minVal;
    cMinCell.fill = fill(rowBg);
    cMinCell.border = BORDER_ROW;
    cMinCell.font = font({ size: 9, color: C_POS_TXT });
    cMinCell.numFmt = numFmt;
    cMinCell.alignment = { horizontal: 'right', vertical: 'middle' };

    const cBudCell = ws1.getCell(rn, cBudget);
    if (item.budgetSource === 'locked' && budVal !== null) {
      cBudCell.value = budVal;
    } else if ((item.budgetSource === 'median' || item.budgetSource === 'single') && rng && numericVendorCount > 0) {
      cBudCell.value = { formula: `=IF(COUNT(${rng})=0,"",MEDIAN(${rng}))`, result: budVal ?? undefined };
    } else if (item.budgetSource === 'estimate' && hasAnyEstimate && estVal !== null) {
      cBudCell.value = { formula: `=${colLetter(cEst)}${rn}`, result: estVal };
    } else {
      cBudCell.value = budVal;
    }
    cBudCell.fill = fill(isUnquotedRed || isEstimateWarn || isLockedPos ? rowBg : C_SUB_BG);
    cBudCell.border = BORDER_ROW;
    cBudCell.font = font({ size: 9.5, bold: true, color: isLockedPos ? C_POS_TXT : C_TITLE });
    cBudCell.numFmt = numFmt;
    cBudCell.alignment = { horizontal: 'right', vertical: 'middle' };

    const cMaxCell = ws1.getCell(rn, cMax);
    cMaxCell.value =
      rng && numericVendorCount > 0
        ? { formula: `=IF(COUNT(${rng})=0,"",MAX(${rng}))`, result: maxVal ?? undefined }
        : maxVal;
    cMaxCell.fill = fill(rowBg);
    cMaxCell.border = BORDER_ROW;
    cMaxCell.font = font({
      size: 9,
      bold: item.isHighSpread,
      color: item.isHighSpread ? C_WARN_TXT : C_MUTED,
    });
    cMaxCell.numFmt = numFmt;
    cMaxCell.alignment = { horizontal: 'right', vertical: 'middle' };

    const budL = colLetter(cBudget);
    const maxL = colLetter(cMax);
    const cDifCell = ws1.getCell(rn, cDiff);
    cDifCell.value =
      budVal !== null && maxVal !== null && numericVendorCount >= 2
        ? {
            formula: `=IF(OR(${budL}${rn}="",${maxL}${rn}=""),"",${maxL}${rn}-${budL}${rn})`,
            result: maxVal - budVal,
          }
        : null;
    cDifCell.fill = fill(item.isHighSpread ? C_WARN_BG : rowBg);
    cDifCell.border = BORDER_ROW;
    cDifCell.font = font({
      size: 9,
      bold: item.isHighSpread,
      color: item.isHighSpread ? C_WARN_TXT : C_MUTED,
    });
    cDifCell.numFmt = diffFmt;
    cDifCell.alignment = { horizontal: 'right', vertical: 'middle' };

    const cRmkCell = ws1.getCell(rn, cRmk);
    cRmkCell.value = rmkText;
    cRmkCell.fill = fill(rowBg);
    cRmkCell.border = BORDER_ROW;
    cRmkCell.font = font({
      size: 8.5,
      color: isUnquotedRed ? C_RED_TXT : item.isHighSpread ? C_WARN_TXT : C_MUTED,
    });
    cRmkCell.alignment = { horizontal: 'left', vertical: 'middle', wrapText: true };

    if (!item.assemblyGroup) {
      summaryUnitSheet1Rows.push({
        sheet1Row: rn,
        code: item.itemCode,
        categoryPath: item.categoryPath,
        name: cleanName,
        qtyText: item.quantityRaw || '1',
        unitText: item.unit || '',
        remark: statusText,
        isGroup: false,
      });
    }
  }

  // ==================== 底部 3 行财务勾稽 ====================
  const rTot = curRow++;
  const rTail = curRow++;
  const rCover = curRow++;

  ws1.mergeCells(rTot, 1, rTot, 7);
  ws1.getCell(rTot, 1).value = `全表设备预算盘子合计（共 ${summary.totals.counts.total} 项，其中 ${summary.totals.counts.unpricedGap} 项缺价未计入；按机组整组去重汇总，与简表一致）`;
  ws1.getCell(rTot, 1).font = font({ size: 9.8, bold: true, color: C_TITLE });
  ws1.getCell(rTot, 1).alignment = { horizontal: 'left', vertical: 'middle', wrapText: true };
  ws1.getRow(rTot).height = 30;

  ws1.mergeCells(rTail, 1, rTail, 7);
  ws1.getCell(rTail, 1).value = '附1：供应商表尾未关联整包费 / 筛外或偏差未入表项（不计入上行预算合计）';
  ws1.getCell(rTail, 1).font = font({ size: 8.5, italic: true, color: C_MUTED });
  ws1.getCell(rTail, 1).alignment = { horizontal: 'left', vertical: 'middle' };
  ws1.getRow(rTail).height = 32;

  ws1.mergeCells(rCover, 1, rCover, 7);
  ws1.getCell(rCover, 1).value = '附2：各供应商原始报价单封面全价核对（= 上表分项合计 + 附1）';
  ws1.getCell(rCover, 1).font = font({ size: 8.8, bold: true, color: C_STRONG });
  ws1.getCell(rCover, 1).alignment = { horizontal: 'left', vertical: 'middle' };
  ws1.getRow(rCover).height = 26;

  for (let ci = 1; ci <= maxCol; ci += 1) {
    ws1.getCell(rTot, ci).fill = fill(C_TOT_BG);
    ws1.getCell(rTot, ci).border = BORDER_TOT;
    ws1.getCell(rTail, ci).fill = fill(C_SUB_BG);
    ws1.getCell(rTail, ci).border = BORDER_SUB;
    ws1.getCell(rCover, ci).fill = fill(C_HDR_BG);
    ws1.getCell(rCover, ci).border = BORDER_TOT;
  }

  // 构建不重复的统计行引用（机组行 + 非机组设备行）
  const unitRowsFormula = (ci: number): string => {
    if (summaryUnitSheet1Rows.length === 0) return '0';
    const L = colLetter(ci);
    // 将连续行合并成区间以保持公式简洁
    const sorted = summaryUnitSheet1Rows.map((x) => x.sheet1Row).sort((a, b) => a - b);
    const ranges: string[] = [];
    let s = sorted[0];
    let e = sorted[0];
    for (let i = 1; i < sorted.length; i += 1) {
      if (sorted[i] === e + 1) {
        e = sorted[i];
      } else {
        ranges.push(s === e ? `${L}${s}` : `${L}${s}:${L}${e}`);
        s = sorted[i];
        e = sorted[i];
      }
    }
    ranges.push(s === e ? `${L}${s}` : `${L}${s}:${L}${e}`);
    return `SUM(${ranges.join(',')})`;
  };

  const demandOnlyFormula = (ci: number): string => {
    if (demandRowNums.length === 0) return '0';
    const L = colLetter(ci);
    const sorted = [...demandRowNums].sort((a, b) => a - b);
    const ranges: string[] = [];
    let s = sorted[0];
    let e = sorted[0];
    for (let i = 1; i < sorted.length; i += 1) {
      if (sorted[i] === e + 1) {
        e = sorted[i];
      } else {
        ranges.push(s === e ? `${L}${s}` : `${L}${s}:${L}${e}`);
        s = sorted[i];
        e = sorted[i];
      }
    }
    ranges.push(s === e ? `${L}${s}` : `${L}${s}:${L}${e}`);
    return `SUM(${ranges.join(',')})`;
  };

  const tailSummaryParts: string[] = [];
  vendorCols.forEach((vc, vi) => {
    const ci = cSupStart + vi;
    const L = colLetter(ci);
    const rec = vc.reconciliation;
    const subVal = minorToExcelValue(
      rec?.tableSubtotalTargetMinor ?? rec?.tableSubtotalOriginalMinor,
      summary.minorUnit,
      displayUnit,
    );
    const tailVal = minorToExcelValue(
      rec?.unallocatedTailTargetMinor ?? rec?.unallocatedTailOriginalMinor,
      summary.minorUnit,
      displayUnit,
    );
    const coverVal = minorToExcelValue(
      rec?.originalCoverMinor,
      rec?.minorUnit ?? summary.minorUnit,
      displayUnit,
    );

    const cT = ws1.getCell(rTot, ci);
    cT.value = { formula: `=${demandOnlyFormula(ci)}`, result: subVal ?? undefined };
    cT.font = font({ size: 9, bold: true, color: C_STRONG });
    cT.numFmt = numFmt;
    cT.alignment = { horizontal: 'right', vertical: 'middle' };

    const cTail = ws1.getCell(rTail, ci);
    cTail.value = tailVal && Math.abs(tailVal) >= 0.005 ? tailVal : null;
    cTail.font = font({ size: 8.5, italic: true, color: C_MUTED });
    cTail.numFmt = numFmt;
    cTail.alignment = { horizontal: 'right', vertical: 'middle' };

    const cCov = ws1.getCell(rCover, ci);
    cCov.value = {
      formula: `=${L}${rTot}+IF(ISNUMBER(${L}${rTail}),${L}${rTail},0)`,
      result: coverVal ?? undefined,
    };
    cCov.font = font({ size: 8.8, bold: true, color: C_STRONG });
    cCov.numFmt = numFmt;
    cCov.alignment = { horizontal: 'right', vertical: 'middle' };

    if (tailVal && Math.abs(tailVal) >= 0.005) {
      const sampleNames = (rec?.tailLines ?? [])
        .slice(0, 3)
        .map((x) => x.supplierItemName)
        .join('/');
      tailSummaryParts.push(
        `${vc.supplierName}${tailVal.toFixed(2)}${unitLabel}${sampleNames ? `(${sampleNames})` : ''}`,
      );
    }
  });

  if (hasAnyEstimate) {
    const cEstTot = ws1.getCell(rTot, cEst);
    const estSumVal = minorToExcelValue(summary.totals.estimateAmountMinor, summary.minorUnit, displayUnit);
    cEstTot.value = { formula: `=${demandOnlyFormula(cEst)}`, result: estSumVal ?? undefined };
    cEstTot.font = font({ size: 9, bold: true, color: C_WARN_TXT });
    cEstTot.numFmt = numFmt;
    cEstTot.alignment = { horizontal: 'right', vertical: 'middle' };
  }

  const totMinVal = minorToExcelValue(summary.totals.minMinor, summary.minorUnit, displayUnit);
  const totBudVal = minorToExcelValue(summary.totals.budgetMinor, summary.minorUnit, displayUnit);
  const totMaxVal = minorToExcelValue(summary.totals.maxMinor, summary.minorUnit, displayUnit);

  for (const [ci, val, clr] of [
    [cMin, totMinVal, C_POS_TXT],
    [cBudget, totBudVal, C_TITLE],
    [cMax, totMaxVal, C_STRONG],
  ] as const) {
    const c = ws1.getCell(rTot, ci);
    c.value = { formula: `=${unitRowsFormula(ci)}`, result: val ?? undefined };
    c.font = font({ size: ci === cBudget ? 10 : 9.2, bold: true, color: clr });
    c.numFmt = numFmt;
    c.alignment = { horizontal: 'right', vertical: 'middle' };
  }
  const cTotDif = ws1.getCell(rTot, cDiff);
  cTotDif.value =
    totBudVal !== null && totMaxVal !== null
      ? {
          formula: `=${colLetter(cMax)}${rTot}-${colLetter(cBudget)}${rTot}`,
          result: totMaxVal - totBudVal,
        }
      : null;
  cTotDif.font = font({ size: 9, bold: true, color: C_MUTED });
  cTotDif.numFmt = diffFmt;
  cTotDif.alignment = { horizontal: 'right', vertical: 'middle' };

  ws1.getCell(rTot, cRmk).value =
    `覆盖统计：已定标 ${summary.totals.counts.locked} · 多家报 ${summary.totals.counts.multiQuoted} · 独报 ${summary.totals.counts.singleQuoted} · 已询未报 ${summary.totals.counts.invitedWaiting} · 未发询 ${summary.totals.counts.uninvited}${summary.totals.counts.estimated > 0 ? ` · 预估占位 ${summary.totals.counts.estimated}` : ''}`;
  ws1.getCell(rTot, cRmk).font = font({ size: 8.5, bold: true, color: C_STRONG });
  ws1.getCell(rTot, cRmk).alignment = { horizontal: 'left', vertical: 'middle', wrapText: true };

  ws1.getCell(rTail, cRmk).value =
    tailSummaryParts.length > 0
      ? tailSummaryParts.join('；')
      : '各厂家均无表尾未分摊整包费用';
  ws1.getCell(rTail, cRmk).font = font({ size: 8.2, italic: true, color: C_MUTED });
  ws1.getCell(rTail, cRmk).alignment = { horizontal: 'left', vertical: 'middle', wrapText: true };

  ws1.getCell(rCover, cRmk).value = '每列此行用于核对供应商报价单原始封面总价（含所有分项与表尾费）';
  ws1.getCell(rCover, cRmk).font = font({ size: 8.2, bold: true, color: C_STRONG });
  ws1.getCell(rCover, cRmk).alignment = { horizontal: 'left', vertical: 'middle', wrapText: true };

  // ==================== 底部附表：未回复 / 异常 / 已淘汰供应商催办一览 ====================
  if (summary.supplierActions.length > 0) {
    ws1.getRow(rCover).addPageBreak();
    const rActTitle = rCover + 2;
    ws1.mergeCells(rActTitle, 1, rActTitle, maxCol);
    ws1.getCell(rActTitle, 1).value = '未回复 / 待重报 / 有偏差待核 / 待澄清与已淘汰供应商一览';
    ws1.getCell(rActTitle, 1).font = font({ size: 11, bold: true, color: C_TITLE });
    ws1.getRow(rActTitle).height = 22;

    const rActHdr = rActTitle + 1;
    ws1.getRow(rActHdr).height = 22;
    const actCols: Array<[number, number, string]> = [
      [1, 1, '序号'],
      [2, 3, '当前状态'],
      [4, 4, '供应商'],
      [5, 7, '主营 / 涉及设备位号'],
      [8, Math.min(9, maxCol), '最新动态日'],
      [Math.min(10, maxCol), Math.min(11, maxCol), '约定回函日'],
      [Math.min(12, maxCol), maxCol, '联系人及电话'],
    ];
    // 兼容极少列项目（maxCol < 12 时自动平铺不越界）
    if (maxCol >= 12) {
      for (const [c1, c2, lbl] of actCols) {
        if (c2 > c1) ws1.mergeCells(rActHdr, c1, rActHdr, c2);
        const c = ws1.getCell(rActHdr, c1);
        c.value = lbl;
        c.font = font({ size: 9, bold: true, color: C_STRONG });
        c.alignment = { horizontal: 'center', vertical: 'middle' };
        for (let cc = c1; cc <= c2; cc += 1) {
          ws1.getCell(rActHdr, cc).fill = fill(C_HDR_BG);
          ws1.getCell(rActHdr, cc).border = BORDER_HDR;
        }
      }
      summary.supplierActions.forEach((act, idx) => {
        const rr = rActHdr + 1 + idx;
        const contactInfo = supplierContacts.get(act.supplierId);
        const capText = [
          contactInfo?.capabilities?.slice(0, 3).join('、'),
          act.affectedItemCodes.length > 0 ? `位号：${act.affectedItemCodes.join('、')}` : '',
        ]
          .filter(Boolean)
          .join('｜') || '—';
        const contactText = contactInfo?.contactText || '—';
        const bg =
          act.statusCategory === 'overdue'
            ? C_RED_BG
            : act.statusCategory === 'requote' || act.statusCategory === 'deviation'
              ? C_WARN_BG
              : act.statusCategory === 'eliminated'
                ? C_SUB_BG
                : idx % 2 === 1
                  ? C_ZEBRA
                  : C_WHITE;
        const stColor =
          act.statusCategory === 'overdue'
            ? C_RED_TXT
            : act.statusCategory === 'requote' || act.statusCategory === 'deviation'
              ? C_WARN_TXT
              : act.statusCategory === 'eliminated'
                ? C_MUTED
                : C_TEXT;

        ws1.getRow(rr).height = estimateRowHeight([act.statusText, capText, contactText], [18, 28, 24], 22);
        const rowData: Array<[number, number, string | number, 'center' | 'left']> = [
          [1, 1, idx + 1, 'center'],
          [2, 3, act.statusText, 'center'],
          [4, 4, act.supplierName, 'left'],
          [5, 7, capText, 'left'],
          [8, 9, act.recentDate || '—', 'center'],
          [10, 11, act.dueDate || '—', 'center'],
          [12, maxCol, contactText, 'left'],
        ];
        for (const [c1, c2, val, align] of rowData) {
          if (c2 > c1) ws1.mergeCells(rr, c1, rr, c2);
          const c = ws1.getCell(rr, c1);
          c.value = val;
          c.font = font({
            size: 9,
            bold: (c1 === 2 || c1 === 4) && act.priority <= 2,
            italic: act.statusCategory === 'eliminated',
            color: c1 === 2 ? stColor : act.statusCategory === 'eliminated' ? C_MUTED : C_TEXT,
          });
          c.alignment = { horizontal: align, vertical: 'middle', wrapText: true };
          for (let cc = c1; cc <= c2; cc += 1) {
            ws1.getCell(rr, cc).fill = fill(bg);
            ws1.getCell(rr, cc).border = BORDER_ROW;
          }
        }
      });
    }
  }

  // 列宽与打印设置（横向适应 1 页宽）
  const widths: Record<number, number> = {
    1: 5.5,
    2: 12,
    3: 18,
    4: 24,
    5: 17,
    6: 7,
    7: 13,
  };
  vendorCols.forEach((_vc, i) => {
    widths[cSupStart + i] = 11.5;
  });
  if (hasAnyEstimate) widths[cEst] = 11.5;
  widths[cMin] = 11.5;
  widths[cBudget] = 12;
  widths[cMax] = 11.5;
  widths[cDiff] = 11.5;
  widths[cRmk] = 42;
  for (const [k, w] of Object.entries(widths)) {
    ws1.getColumn(Number(k)).width = w;
  }
  ws1.pageSetup = {
    paperSize: 9, // A4
    orientation: 'landscape',
    fitToPage: true,
    fitToWidth: 1,
    fitToHeight: 0,
    printTitlesRow: '1:3',
    margins: { left: 0.35, right: 0.35, top: 0.45, bottom: 0.45, header: 0.25, footer: 0.25 },
  };
  ws1.headerFooter = { oddFooter: '&C&"PingFang SC"&8&KAAAAAA - &P / &N -' };

  // ==================== Sheet 2: 项目预算汇总简表（报集团打印版） ====================
  const ws2 = wb.addWorksheet('项目预算汇总简表', {
    views: [{ state: 'frozen', ySplit: 4, showGridLines: false }],
  });

  ws2.mergeCells('A1:H1');
  ws2.getCell('A1').value = `${projectName} — 设备采购预算表`;
  ws2.getCell('A1').font = font({ size: 14, bold: true, color: C_TITLE });
  ws2.getCell('A1').alignment = { horizontal: 'center', vertical: 'middle' };
  ws2.getRow(1).height = 26;

  ws2.mergeCells('A2:H2');
  ws2.getCell('A2').value = `金额单位：${unitLabel}（${summary.currency}）｜编制时间：${asOfText}｜口径：${preferLocked ? '已定标优先锁定价，其余按中位' : '市场中位价'}${includeEstimates ? '（未报项含参考预估）' : '（仅真实报价）'}`;
  ws2.getCell('A2').font = font({ size: 8.8, color: C_MUTED });
  ws2.getCell('A2').alignment = { horizontal: 'center', vertical: 'middle' };
  ws2.getRow(2).height = 16;
  ws2.getRow(3).height = 5;

  const s2Hdrs = ['序号', '采购编号', '工段', '设备 / 成套机组名称', '数量', '单位', `预算参考（${unitLabel}）`, '状态说明'];
  ws2.getRow(4).height = 23;
  s2Hdrs.forEach((h, i) => {
    const c = ws2.getCell(4, i + 1);
    c.value = h;
    c.font = font({ size: 9.5, bold: true, color: C_STRONG });
    c.fill = fill(C_HDR_BG);
    c.border = BORDER_HDR;
    c.alignment = { horizontal: 'center', vertical: 'middle' };
  });

  const s2Start = 5;
  const s1BudLetter = colLetter(cBudget);
  summaryUnitSheet1Rows.forEach((u, idx) => {
    const rn = s2Start + idx;
    const bg = idx % 2 === 1 ? C_ZEBRA : C_WHITE;
    ws2.getRow(rn).height = estimateRowHeight([u.name, u.remark], [36, 16], 20);
    const vals: Array<string | number> = [
      idx + 1,
      u.code,
      u.categoryPath,
      u.name,
      u.qtyText,
      u.unitText,
      '',
      u.remark,
    ];
    vals.forEach((v, ci) => {
      const c = ws2.getCell(rn, ci + 1);
      c.fill = fill(bg);
      c.border = BORDER_ROW;
      c.font = font({ size: 9.2, bold: u.isGroup && ci === 3, color: C_TEXT });
      if (ci === 6) {
        c.value = { formula: `='设备报价预算明细'!${s1BudLetter}${u.sheet1Row}` };
        c.numFmt = numFmt;
        c.alignment = { horizontal: 'right', vertical: 'middle' };
      } else {
        c.value = v;
        c.alignment = {
          horizontal: ci === 0 || ci === 4 || ci === 5 || ci === 7 ? 'center' : 'left',
          vertical: 'middle',
          wrapText: true,
        };
      }
    });
  });

  const s2End = s2Start + summaryUnitSheet1Rows.length - 1;
  const s2Tot = s2End + 1;
  ws2.getRow(s2Tot).height = 25;
  ws2.mergeCells(s2Tot, 1, s2Tot, 6);
  ws2.getCell(s2Tot, 1).value = '合计';
  ws2.getCell(s2Tot, 1).font = font({ size: 10.5, bold: true, color: C_TITLE });
  ws2.getCell(s2Tot, 1).alignment = { horizontal: 'center', vertical: 'middle' };
  for (let ci = 1; ci <= 8; ci += 1) {
    ws2.getCell(s2Tot, ci).fill = fill(C_TOT_BG);
    ws2.getCell(s2Tot, ci).border = BORDER_TOT;
  }
  const s2SumCell = ws2.getCell(s2Tot, 7);
  s2SumCell.value =
    summaryUnitSheet1Rows.length > 0
      ? { formula: `=SUM(G${s2Start}:G${s2End})`, result: totBudVal ?? undefined }
      : 0;
  s2SumCell.font = font({ size: 10.5, bold: true, color: C_TITLE });
  s2SumCell.numFmt = numFmt;
  s2SumCell.alignment = { horizontal: 'right', vertical: 'middle' };
  ws2.getCell(s2Tot, 8).value =
    summary.totals.counts.unpricedGap > 0
      ? `尚缺 ${summary.totals.counts.unpricedGap} 项未报`
      : '全表已覆盖';
  ws2.getCell(s2Tot, 8).font = font({ size: 8.8, color: C_MUTED });
  ws2.getCell(s2Tot, 8).alignment = { horizontal: 'center', vertical: 'middle' };

  const s2Note = s2Tot + 2;
  ws2.mergeCells(s2Note, 1, s2Note, 8);
  const tailNote =
    summary.totals.tailFeeSupplierCount > 0
      ? `另注：有 ${summary.totals.tailFeeSupplierCount} 家供应商在报价单表尾单列了未分摊整包费用（详见「设备报价预算明细」表底附1与附2核对）。`
      : '说明：本汇总表与「设备报价预算明细」全公式联动，随明细重算自动更新。';
  ws2.getCell(s2Note, 1).value = tailNote;
  ws2.getCell(s2Note, 1).font = font({ size: 8, color: C_MUTED });
  ws2.getCell(s2Note, 1).alignment = { horizontal: 'left', vertical: 'middle', wrapText: true };
  ws2.getRow(s2Note).height = 24;

  const s2Widths: Record<number, number> = { 1: 6, 2: 18, 3: 13, 4: 42, 5: 7, 6: 6, 7: 16, 8: 15 };
  for (const [k, w] of Object.entries(s2Widths)) {
    ws2.getColumn(Number(k)).width = w;
  }
  ws2.pageSetup = {
    paperSize: 9,
    orientation: 'portrait',
    fitToPage: true,
    fitToWidth: 1,
    fitToHeight: summaryUnitSheet1Rows.length <= 48 ? 1 : 0,
    printTitlesRow: '1:4',
    margins: { left: 0.4, right: 0.4, top: 0.45, bottom: 0.45, header: 0.25, footer: 0.25 },
  };
  ws2.headerFooter = { oddFooter: '&C&"PingFang SC"&8&KAAAAAA - &P / &N -' };

  const arr = await wb.xlsx.writeBuffer();
  return Buffer.from(arr);
}
