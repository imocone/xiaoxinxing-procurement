import { formatRecordedVersion } from '@shared/version-format';
import { PRODUCT_NAME } from '@shared/product';
/* 纯正 M 样式并排比价 Excel 渲染器（石墨灰纸张印刷美学 × 4 小列带公式，与网页比价表 100% 同构同口径） */
import {
  buildComparisonMatrixFeeDisplayContext,
  formatComparisonSupplierSummary,
  formatOfferTitle,
  getVisibleCellRiskFlags,
  normalizeLegacyComparisonSnapshot,
  originalQuote,
  quoteRowLabel,
  rankingNote,
  resolveComparisonFeeLineDisplayMode,
  summarizeScopedColumn,
  type ComparisonMatrixFeeDisplayContext,
} from '@shared/quote-coverage';
import ExcelJS from 'exceljs';
import {
  buildVersionLineGraph,
  detectWholeOfferIssueLevel,
  effectiveLineDisplayDeviation,
  formatMinorToDecimal,
  getColumnIntegrityHold,
  getLineContractMeta,
  getLineGroupCodes,
  multiplyDecimalToMinor,
  resolveLineAnchorRoot,
  resolveQuoteLineScope,
  resolveMandatoryGroupTotal,
  tryParseMinorBigInt,
} from '@server/domain';
import {
  DEVIATION_LEVEL_LABELS,
  FEE_BINDING_MODE_LABELS,
  formatQtyWithUnit,
  formatShanghaiDateTime,
  formatTaxLabel,
  parseStrictDecimal,
  type ComparisonCellLineSummary,
  type ComparisonColumnView,
  type ComparisonEvaluationResponse,
  type ComparisonMatrixRow,
  type DeviationLevel,
  type ExchangeRateEntry,
  type QuoteLineDto,
} from '@shared/api.interface';

const FONT_NAME = 'PingFang SC';
const GRAPHITE_HEADER_BG = 'FF595959';
const SUB_HEADER_BG = 'FFF2F2F2';
const TECH_BG = 'FFF8F8F8';
const LEVEL1_BG = 'FFF5F7FA';
const LEVEL2_BG = 'FFEBEEF3';
const GROUP_BG = 'FFF4F4F5';
const SUM_BG = 'FFF2F2F2';
const WARN_BG = 'FFFEF3C7';
const BORDER_DARK = 'FF595959';
const BORDER_MID = 'FFD0D0D0';
const BORDER_LIGHT = 'FFE6E6E6';
const TEXT_DARK = 'FF1A1A1A';
const TEXT_BODY = 'FF333333';
const TEXT_MUTED = 'FF595959';
const TEXT_EMERALD = 'FF047857';
const TEXT_AMBER = 'FFB45309';
const TEXT_ROSE = 'FFBE123C';

const VENDOR_LETTERS: readonly string[] = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J'];

const cleanText = (val: string | null | undefined): string => {
  if (!val) return '';
  return val.replace(/⚠️|🔴|🟡|🟢|✅|❌|🚫/g, '').trim();
};

const formatQtyNumFmt = (unit: string | null | undefined, demandUnit: string | null | undefined): string => {
  const offered: string = (unit ?? '').trim();
  const demand: string = (demandUnit ?? '').trim();
  if (offered && offered !== demand) {
    const safeUnit: string = offered.replace(/"/g, '');
    return `#,##0.######" ${safeUnit}"`;
  }
  return '#,##0.######';
};

// Excel 仅可靠保存 15 位有效数字。矩阵、整单和明细台账共用同一转换。
const excelDecimal = (decimal: string): number | string => {
  const digits = decimal.replace(/[^0-9]/g, '').replace(/^0+/, '');
  if (digits.length > 15) return decimal;
  const value = Number(decimal);
  return Number.isFinite(value) && (value !== 0 || !digits) ? value : decimal;
};

const moneyFormat = (unit: number) => '#,##0' + (unit ? '.' + '0'.repeat(unit) : '');

const estimateHeight = (
  text: string,
  colChars: number,
  lineHeight: number,
  minHeight: number,
): number => {
  if (!text) return minHeight;
  const rawLines: string[] = text.split('\n');
  let totalLines: number = 0;
  for (const line of rawLines) {
    let visualLen: number = 0;
    for (const ch of line) {
      visualLen += ch.charCodeAt(0) > 255 ? 2 : 1.05;
    }
    totalLines += Math.max(1, Math.ceil(visualLen / Math.max(12, colChars)));
  }
  return Math.max(minHeight, totalLines * lineHeight + 10);
};

interface ResolvedLineMeta {
  summary: ComparisonCellLineSummary;
  fullLine: QuoteLineDto | undefined;
}

const buildTechSummaryText = (resolvedLines: ResolvedLineMeta[]): string => {
  const parts: string[] = [];
  resolvedLines.forEach(({ summary, fullLine }, idx: number) => {
    const techNote: string = cleanText(summary.techNote ?? fullLine?.techNote);
    const devNote: string = cleanText(summary.deviationNote ?? fullLine?.deviationNote);
    const condNote: string = cleanText(summary.conditionNote ?? fullLine?.conditionNote);
    const pageRef: string = cleanText(summary.sourcePageRef ?? fullLine?.sourcePageRef);
    const lineChunks: string[] = [];
    if (techNote) lineChunks.push(`① 参数：${techNote}`);
    if (devNote) lineChunks.push(`② 偏差：${devNote}`);
    if (condNote) lineChunks.push(`③ 附注：${condNote}`);
    if (pageRef) lineChunks.push(`原件：[${pageRef}]`);
    if (lineChunks.length > 0) {
      const prefix: string = resolvedLines.length > 1 ? `[${idx + 1}] ` : '';
      parts.push(`${prefix}${lineChunks.join(' ｜ ')}`);
    }
  });
  return parts.join('\n');
};

const accessoryLabel = (l?: QuoteLineDto) =>
  l?.partKind !== 'accessory' ? '' : l.parentLineNo ? '厂家配套' :
    l.accessoryParentCode ? l.accessoryParentCode + ' · 配套' : '配套待归属';

const PART_KIND_TEXT: Record<'split' | 'accessory' | 'outside', string> = {
  split: '厂家分解',
  accessory: '厂家配套',
  outside: '厂家多报',
};

const COST_MODE_TEXT: Record<'included' | 'additional' | 'optional' | 'unknown', string> = {
  included: '已含',
  additional: '另计',
  optional: '可选',
  unknown: '计费待确认',
};

const buildModelCellText = (
  summary: ComparisonCellLineSummary,
  isChosen: boolean,
  isLowestFirst: boolean,
  isAppended: boolean,
  reqChanged: boolean,
  levelShown: boolean,
  fullLine?: QuoteLineDto,
): string => {
  const tags: string[] = [];
  const lineMeta = getLineContractMeta(fullLine);
  if (isChosen) tags.push('[已选]');
  if (isLowestFirst) tags.push('[最低]');
  if (lineMeta.groupCodes.length > 0) {
    tags.push(`[合报 ${lineMeta.groupCodes.join('、')}]`);
  } else if (summary.pricingRole === 'bundle_total') {
    tags.push('[整套打包]');
  }
  if (lineMeta.partKind) tags.push(`[${PART_KIND_TEXT[lineMeta.partKind]}]`);
  if (lineMeta.costMode) tags.push(`[${COST_MODE_TEXT[lineMeta.costMode]}]`);
  if (summary.pricingRole === 'separate_fee' && !lineMeta.costMode) {
    tags.push(
      summary.feeBindingMode === 'mandatory'
        ? '[随主机计价]'
        : `[${FEE_BINDING_MODE_LABELS[summary.feeBindingMode]}]`,
    );
  }
  if (summary.pricingRole === 'included_in_line' && !lineMeta.costMode) tags.push('[已含]');
  if (summary.pricingRole === 'info_breakdown') tags.push('[仅参考]');
  if (!levelShown && summary.deviationLevel !== 'normal' && summary.deviationLevel !== 'conforming') {
    tags.push(`[${DEVIATION_LEVEL_LABELS[summary.deviationLevel]}]`);
  }
  if (isAppended) tags.push('(追加)');
  if (reqChanged) tags.push('(清单有改)');

  const body: string = formatOfferTitle(
    summary.supplierItemName,
    summary.specText,
    summary.displayText,
  );
  return tags.length > 0 ? `${body} ${tags.join(' ')}` : body;
};

export const renderComparisonWorkbook = async (
  title: string,
  rawSnapshot: ComparisonEvaluationResponse,
  meta?: {
    savedAt?: string;
    notes?: string | null;
    isLive?: boolean;
    ledgerScope?: 'full' | 'selection';
    exchangeRates?: readonly ExchangeRateEntry[];
    calcRuleVersion?: string | null;
  },
): Promise<Buffer> => {
  const snapshot: ComparisonEvaluationResponse = meta?.isLive
    ? rawSnapshot
    : normalizeLegacyComparisonSnapshot(rawSnapshot, {
        exchangeRates: meta?.exchangeRates,
        fallbackCalcRuleVersion: meta?.calcRuleVersion,
      });
  const wb: ExcelJS.Workbook = new ExcelJS.Workbook();
  wb.creator = PRODUCT_NAME + ' V2';
  wb.created = new Date();

  const safeSheetName: string = '并排比价表';
  const ws: ExcelJS.Worksheet = wb.addWorksheet(safeSheetName, {
    views: [{ state: 'frozen', xSplit: 1, ySplit: 4 }],
    properties: {
      outlineLevelRow: 1,
      outlineProperties: {
        summaryBelow: false,
        summaryRight: false,
      },
    },
    pageSetup: {
      paperSize: 9, // A4
      orientation: 'landscape',
      fitToPage: true,
      fitToWidth: 1,
      fitToHeight: 0,
      printTitlesRow: '1:4',
      margins: {
        left: 0.35,
        right: 0.35,
        top: 0.45,
        bottom: 0.45,
        header: 0.2,
        footer: 0.2,
      },
    },
  });

  const cols: ComparisonColumnView[] = snapshot.columns ?? [];
  const slotCount: number = Math.max(cols.length, 1);

  // Col 1: 我方清单基准；每家供应商占 5 列（1 窄白空隙列 + 4 数据子列：厂家品牌型号 / 数量 / 单价 / 合价）
  const colWidths: number[] = [26];
  for (let i: number = 0; i < slotCount; i += 1) {
    colWidths.push(1.8, 28, 8.5, 13, 14.5);
  }
  ws.columns = colWidths.map((width: number) => ({ width }));
  const lastCol: number = colWidths.length;

  const lineLookupByVer: Map<string, Map<string, QuoteLineDto>> = new Map();
  for (const col of cols) {
    const m: Map<string, QuoteLineDto> = new Map();
    for (const ln of col.lines ?? []) {
      m.set(ln.id, ln);
    }
    lineLookupByVer.set(col.proposalVersionId, m);
  }

  // Row 1: 主标题
  ws.mergeCells(1, 1, 1, lastCol);
  const titleCell = ws.getCell(1, 1);
  titleCell.value = title;
  titleCell.font = { name: FONT_NAME, size: 14, bold: true, color: { argb: TEXT_DARK } };
  titleCell.alignment = { vertical: 'middle', horizontal: 'left' };
  ws.getRow(1).height = 28;

  // Row 2: 口径、币种与时间戳
  ws.mergeCells(2, 1, 2, lastCol);
  const subCell = ws.getCell(2, 1);
  const stampText: string = meta?.savedAt
    ? `冻结于 ${formatShanghaiDateTime(meta.savedAt)}`
    : `制表时间：${formatShanghaiDateTime(snapshot.evaluatedAt)}`;
  const currencyLabel: string =
    cols.length > 0 && new Set(cols.map((c) => c.currency)).size === 1
      ? cols[0].currency
      : snapshot.combination.comparisonCurrency;
  subCell.value = `基准币种：${currencyLabel} ｜ 对比厂家：${formatComparisonSupplierSummary(cols)} ｜ 口径 ${snapshot.calcRuleVersion} ｜ ${stampText}`;
  subCell.font = { name: FONT_NAME, size: 9, color: { argb: TEXT_MUTED } };
  subCell.alignment = { vertical: 'middle', horizontal: 'left' };
  ws.getRow(2).height = 18;

  // Row 3 & Row 4: 石墨灰表头 + 浅灰 4 小列次表头
  ws.mergeCells(3, 1, 4, 1);
  const baseHeader = ws.getCell(3, 1);
  baseHeader.value = '我方清单基准';
  baseHeader.font = { name: FONT_NAME, size: 10, bold: true, color: { argb: 'FFFFFFFF' } };
  baseHeader.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: GRAPHITE_HEADER_BG } };
  baseHeader.alignment = { vertical: 'middle', horizontal: 'center' };
  ws.getRow(3).height = 26;
  ws.getRow(4).height = 22;

  for (let idx: number = 0; idx < slotCount; idx += 1) {
    const col: ComparisonColumnView | undefined = cols[idx];
    const startCol: number = 2 + idx * 5 + 1;
    const endCol: number = startCol + 3;
    const letter: string = VENDOR_LETTERS[idx] ?? String(idx + 1);

    ws.mergeCells(3, startCol, 3, endCol);
    const vCell = ws.getCell(3, startCol);
    if (col) {
      const verTag = formatRecordedVersion(col, col.roundNo);
      const propTag: string =
        col.proposalCode && col.proposalCode !== 'S1' ? ` [${col.proposalCode}]` : '';
      const hold: string | undefined = getColumnIntegrityHold(col);
      const wholeLevel: DeviationLevel | null = detectWholeOfferIssueLevel(col);
      const statusTag: string = hold
        ? '【整单待核·不可比不可锁】'
        : wholeLevel
          ? `（整单${wholeLevel === 'major_deviation' ? '受限' : '待澄清'}）`
          : '';
      vCell.value = `供应商${letter}：${col.supplierName}${propTag}（${verTag} · ${col.currency}）${statusTag}`;
    } else {
      vCell.value = `供应商${letter}：（待补充）`;
    }
    vCell.font = { name: FONT_NAME, size: 10, bold: true, color: { argb: 'FFFFFFFF' } };
    vCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: GRAPHITE_HEADER_BG } };
    vCell.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };

    const isTaxInc: boolean = col?.taxMode === 'tax_included';
    const curTag: string = col?.currency === 'CNY' || !col ? '元' : col.currency;
    const subLabels: string[] = [
      '厂家品牌型号',
      '数量',
      `${isTaxInc ? '含税单价' : '单价'}(${curTag})`,
      `${isTaxInc ? '含税合价' : '合价'}(${curTag})`,
    ];
    subLabels.forEach((lbl: string, sIdx: number) => {
      const c = ws.getCell(4, startCol + sIdx);
      c.value = lbl;
      c.font = { name: FONT_NAME, size: 9, bold: true, color: { argb: TEXT_DARK } };
      c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: SUB_HEADER_BG } };
      c.alignment = {
        vertical: 'middle',
        horizontal: sIdx >= 2 ? 'right' : sIdx === 1 ? 'center' : 'left',
        indent: sIdx === 0 ? 1 : 0,
      };
      c.border = {
        top: { style: 'thin', color: { argb: BORDER_MID } },
        bottom: { style: 'medium', color: { argb: BORDER_DARK } },
      };
    });
  }

  // 设备明细行
  const selectedSet: Set<string> = new Set<string>(snapshot.combination.selectedLineIds);
  let curRow: number = 5;
  const countedLineIdsByCol: Map<string, Set<string>> = new Map();
  // 顺序无关预扫描：与网页 ComparisonPanel / UnifiedComparisonTable 共用唯一费用归属展示上下文
  const graphByCol: Map<string, ReturnType<typeof buildVersionLineGraph>> = new Map();
  const feeDisplayCtxByCol: Map<string, ComparisonMatrixFeeDisplayContext> = new Map();
  for (const col of cols) {
    countedLineIdsByCol.set(col.proposalVersionId, new Set<string>());
    const colGraph = buildVersionLineGraph(col.lines ?? []);
    graphByCol.set(col.proposalVersionId, colGraph);
    feeDisplayCtxByCol.set(
      col.proposalVersionId,
      buildComparisonMatrixFeeDisplayContext(col, snapshot.targetItems as ComparisonMatrixRow[], colGraph),
    );
  }

  // 预扫描所属机组映射：让导出的比价 Excel 与网页端 100% 同口径展示「机组整组总价 + 齐套率 + 整组最低」及三级缩进
  const allTargetRows = snapshot.targetItems as ComparisonMatrixRow[];
  const assemblyMembersMap = new Map<string, ComparisonMatrixRow[]>();
  const assemblyGroupItemMap = new Map<string, ComparisonMatrixRow>();
  for (const r of allTargetRows) {
    const ag = (r.assemblyGroup ?? '').trim();
    if (!ag) continue;
    if (r.itemKind === 'group') {
      if (!assemblyGroupItemMap.has(ag)) assemblyGroupItemMap.set(ag, r);
    } else if (!r.contextOnly && !r.inactive) {
      const list = assemblyMembersMap.get(ag) ?? [];
      list.push(r);
      assemblyMembersMap.set(ag, list);
    }
  }
  const renderedAssemblyGroups = new Set<string>();

  const renderAssemblyGroupSummaryRow = (agName: string, groupMetaRow?: ComparisonMatrixRow) => {
    const members = assemblyMembersMap.get(agName) ?? [];
    if (members.length === 0) return;
    renderedAssemblyGroups.add(agName);

    const mainCnt = members.filter(
      (m) => (m.itemRole ?? (m.parentId ? 'accessory' : 'main')) === 'main',
    ).length;
    const accCnt = members.length - mainCnt;

    const sumByVer = new Map<string, ReturnType<typeof summarizeScopedColumn>>();
    const candidates: Array<{ verId: string; supplierId: string; amount: bigint; currency: string }> = [];
    for (const col of cols) {
      const s = summarizeScopedColumn(col, members, { allRows: allTargetRows });
      sumByVer.set(col.proposalVersionId, s);
      if (
        !s.hold &&
        s.coveredCount === s.totalCount &&
        s.quantityShortCount === 0 &&
        s.totalCount > 0 &&
        s.amountMinor != null
      ) {
        try {
          const amt = BigInt(s.amountMinor);
          if (amt > 0n) {
            candidates.push({
              verId: col.proposalVersionId,
              supplierId: col.supplierId?.trim() ?? '',
              amount: amt,
              currency: col.currency,
            });
          }
        } catch {
          // ignore
        }
      }
    }
    const currencies = new Set(candidates.map((c) => c.currency));
    const hasMissingSupplierId = candidates.some((c) => !c.supplierId);
    const distinctSuppliers = new Set(candidates.map((c) => c.supplierId));
    const lowestIds = new Set<string>();
    if (!hasMissingSupplierId && distinctSuppliers.size >= 2 && currencies.size === 1) {
      let minAmt = candidates[0].amount;
      for (const c of candidates) {
        if (c.amount < minAmt) minAmt = c.amount;
      }
      for (const c of candidates) {
        if (c.amount === minAmt) lowestIds.add(c.verId);
      }
    }

    const grpRow: ExcelJS.Row = ws.getRow(curRow);
    grpRow.height = 28;
    const lblCell = grpRow.getCell(1);
    const codePrefix = groupMetaRow?.itemCode ? `${groupMetaRow.itemCode}  ` : '';
    lblCell.value = `${codePrefix}[机组] ${agName}（${mainCnt} 主项${accCnt > 0 ? ` · ${accCnt} 配套` : ''}）`;
    lblCell.font = { name: FONT_NAME, size: 10, bold: true, color: { argb: TEXT_DARK } };
    lblCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFFFFF' } };
    lblCell.alignment = { vertical: 'middle', horizontal: 'left', wrapText: true, indent: 1 };
    lblCell.border = {
      top: { style: 'thin', color: { argb: BORDER_DARK } },
      bottom: { style: 'thin', color: { argb: BORDER_MID } },
      right: { style: 'thin', color: { argb: BORDER_MID } },
    };

    for (let idx: number = 0; idx < slotCount; idx += 1) {
      const col: ComparisonColumnView | undefined = cols[idx];
      const startCol: number = 2 + idx * 5 + 1;
      ws.mergeCells(curRow, startCol, curRow, startCol + 1);
      const statusCell = grpRow.getCell(startCol);
      const labelCell = grpRow.getCell(startCol + 2);
      const totCell = grpRow.getCell(startCol + 3);
      for (let c = startCol; c <= startCol + 3; c += 1) {
        const cell = grpRow.getCell(c);
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFFFFF' } };
        cell.border = {
          top: { style: 'thin', color: { argb: BORDER_DARK } },
          bottom: { style: 'thin', color: { argb: BORDER_MID } },
        };
      }
      if (!col) {
        statusCell.value = '—';
        statusCell.alignment = { vertical: 'middle', horizontal: 'center' };
        statusCell.font = { name: FONT_NAME, size: 8.5, color: { argb: TEXT_MUTED } };
        continue;
      }
      const agSum = sumByVer.get(col.proposalVersionId);
      if (!agSum || agSum.coveredCount === 0) {
        statusCell.value = '—';
        statusCell.alignment = { vertical: 'middle', horizontal: 'center' };
        statusCell.font = { name: FONT_NAME, size: 8.5, color: { argb: TEXT_MUTED } };
        continue;
      }
      const isLowest = lowestIds.has(col.proposalVersionId);
      const fullCovered = agSum.coveredCount === agSum.totalCount && agSum.quantityShortCount === 0;
      const badge = isLowest ? (lowestIds.size > 1 ? ' [并列最低]' : ' [整组最低]') : '';
      const crossNote = agSum.hasCrossItemBundle ? '（含跨组合报）' : '';
      statusCell.value = fullCovered
        ? `整组齐套 (${agSum.coveredCount}/${agSum.totalCount})${badge}${crossNote}`
        : agSum.coveredCount === agSum.totalCount && agSum.quantityShortCount > 0
          ? `数量不符 ${agSum.quantityShortCount} 项 (${agSum.coveredCount}/${agSum.totalCount})${crossNote}`
          : `缺 ${agSum.totalCount - agSum.coveredCount} 项 (${agSum.coveredCount}/${agSum.totalCount})${crossNote}`;
      statusCell.font = {
        name: FONT_NAME,
        size: 8.8,
        bold: isLowest || !fullCovered,
        color: { argb: isLowest ? TEXT_EMERALD : fullCovered ? TEXT_MUTED : TEXT_AMBER },
      };
      statusCell.alignment = { vertical: 'middle', horizontal: 'left', indent: 1 };

      labelCell.value = '整组合计';
      labelCell.font = { name: FONT_NAME, size: 8.5, color: { argb: TEXT_MUTED } };
      labelCell.alignment = { vertical: 'middle', horizontal: 'right' };

      if (agSum.hold) {
        totCell.value = '原表待核';
        totCell.font = { name: FONT_NAME, size: 8.8, bold: true, color: { argb: TEXT_ROSE } };
      } else if (agSum.amountMinor != null) {
        totCell.value = excelDecimal(formatMinorToDecimal(agSum.amountMinor, col.minorUnit));
        totCell.numFmt = moneyFormat(col.minorUnit);
        totCell.font = {
          name: FONT_NAME,
          size: 9.8,
          bold: true,
          color: { argb: isLowest ? TEXT_EMERALD : TEXT_DARK },
        };
      } else {
        totCell.value = '待核价';
        totCell.font = { name: FONT_NAME, size: 8.8, bold: true, color: { argb: TEXT_AMBER } };
      }
      totCell.alignment = { vertical: 'middle', horizontal: 'right' };
    }
    curRow += 1;
  };

  for (const item of allTargetRows) {
    const agName: string = (item.assemblyGroup ?? '').trim();
    const isGroupLike: boolean = item.itemKind === 'group' || Boolean(item.contextOnly);

    if (isGroupLike) {
      if (agName && item.itemKind === 'group' && assemblyMembersMap.has(agName)) {
        if (!renderedAssemblyGroups.has(agName)) {
          renderAssemblyGroupSummaryRow(agName, item);
        }
        continue;
      }
      const depth: number = item.depth ?? (item.parentId ? 1 : 0);
      const grpRow: ExcelJS.Row = ws.getRow(curRow);
      grpRow.height = 22;
      const indent: string = depth > 0 ? `${'  '.repeat(depth)}└ ` : '';
      const suffix: string = item.contextOnly ? ' [父级定位]' : ' [分组]';
      const lblCell = grpRow.getCell(1);
      lblCell.value = `${indent}${item.itemCode}  ${item.name}${suffix}`;
      lblCell.font = { name: FONT_NAME, size: 9.5, bold: true, color: { argb: TEXT_MUTED } };
      lblCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: GROUP_BG } };
      lblCell.alignment = { vertical: 'middle', horizontal: 'left', indent: 1 };
      lblCell.border = {
        bottom: { style: 'thin', color: { argb: BORDER_MID } },
        right: { style: 'thin', color: { argb: BORDER_MID } },
      };

      for (let idx: number = 0; idx < slotCount; idx += 1) {
        const startCol: number = 2 + idx * 5 + 1;
        ws.mergeCells(curRow, startCol, curRow, startCol + 3);
        const c = grpRow.getCell(startCol);
        c.value = '';
        c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: GROUP_BG } };
        c.border = { bottom: { style: 'thin', color: { argb: BORDER_MID } } };
      }
      curRow += 1;
      continue;
    }

    if (agName && !renderedAssemblyGroups.has(agName)) {
      renderAssemblyGroupSummaryRow(agName, assemblyGroupItemMap.get(agName));
    }

    const baseDepth: number = item.depth ?? (item.parentId ? 1 : 0);
    const visualDepth: number = agName ? (item.parentId ? 2 : 1) : baseDepth;
    const isSub: boolean = baseDepth > 0 || Boolean(item.parentId);
    const isSharedAcc: boolean = Boolean(agName) && !isSub && item.itemRole === 'accessory';
    const rowTintBg: string | null =
      visualDepth >= 2 ? LEVEL2_BG : visualDepth === 1 ? (agName ? LEVEL1_BG : TECH_BG) : null;

    // 决定本条目需要几行价格行 + 是否附带浅灰技术参数行
    let maxLineCount: number = 1;
    let hasAnyTechText: boolean = false;
    const techTextByColIdx: Map<number, string> = new Map();

    cols.forEach((col: ComparisonColumnView, idx: number) => {
      const cell = item.cellsByVersionId[col.proposalVersionId];
      const cellLines: ComparisonCellLineSummary[] = cell?.lines ?? [];
      if (cellLines.length > maxLineCount) maxLineCount = cellLines.length;
      if (!isSub && cellLines.length > 0) {
        const lineMap = lineLookupByVer.get(col.proposalVersionId);
        const resolved: ResolvedLineMeta[] = cellLines.map((s) => ({
          summary: s,
          fullLine: lineMap?.get(s.quoteLineId),
        }));
        const tText: string = buildTechSummaryText(resolved);
        if (tText) {
          hasAnyTechText = true;
          techTextByColIdx.set(idx, tText);
        }
      }
    });

    const blockStartRow: number = curRow;
    const blockEndRow: number = curRow + maxLineCount - 1 + (hasAnyTechText ? 1 : 0);
    if (blockEndRow > blockStartRow) {
      ws.mergeCells(blockStartRow, 1, blockEndRow, 1);
    }

    const eqCell = ws.getCell(blockStartRow, 1);
    const qtyText: string = formatQtyWithUnit(item.quantityRaw, item.unit);
    if (isSub) {
      const prefix = visualDepth >= 2 ? '    └ ' : '  └ ';
      eqCell.value = `${prefix}${item.name}${item.modelSpec ? ` ${item.modelSpec}` : ''}${qtyText ? `（${qtyText}）` : ''}`;
      eqCell.font = { name: FONT_NAME, size: 8.5, color: { argb: TEXT_MUTED } };
      eqCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: rowTintBg ?? TECH_BG } };
      eqCell.alignment = {
        vertical: 'middle',
        horizontal: 'left',
        wrapText: true,
        indent: visualDepth >= 2 ? 3 : 1,
      };
    } else if (isSharedAcc) {
      eqCell.value = `  · ${item.itemCode} [共用配套]\n  ${item.name}${qtyText ? `（${qtyText}）` : ''}`;
      eqCell.font = { name: FONT_NAME, size: 8.6, color: { argb: TEXT_MUTED } };
      eqCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: LEVEL1_BG } };
      eqCell.alignment = { vertical: 'middle', horizontal: 'left', wrapText: true, indent: 2 };
    } else {
      const eqLines: string[] = [
        item.itemCode,
        `${item.name}${item.modelSpec ? ` ${item.modelSpec}` : ''}`,
      ];
      if (qtyText) eqLines.push(qtyText);
      eqCell.value = eqLines.join('\n');
      eqCell.font = { name: FONT_NAME, size: agName ? 8.8 : 9, bold: true, color: { argb: TEXT_DARK } };
      if (rowTintBg) {
        eqCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: rowTintBg } };
      }
      eqCell.alignment = {
        vertical: 'top',
        horizontal: 'left',
        wrapText: true,
        indent: agName ? 2 : 1,
      };
    }
    eqCell.border = {
      bottom: { style: 'thin', color: { argb: isSub ? BORDER_LIGHT : BORDER_MID } },
      right: { style: 'thin', color: { argb: BORDER_MID } },
    };

    const lowestSet: Set<string> = new Set(item.lowestVersionIds ?? []);

    for (let lineIdx: number = 0; lineIdx < maxLineCount; lineIdx += 1) {
      const priceRowIdx: number = blockStartRow + lineIdx;
      let maxPriceHeight: number = isSub ? 21 : 25;

      for (let idx: number = 0; idx < slotCount; idx += 1) {
        const col: ComparisonColumnView | undefined = cols[idx];
        const startCol: number = 2 + idx * 5 + 1;
        const modelCell = ws.getCell(priceRowIdx, startCol);
        const qtyCell = ws.getCell(priceRowIdx, startCol + 1);
        const upCell = ws.getCell(priceRowIdx, startCol + 2);
        const totCell = ws.getCell(priceRowIdx, startCol + 3);

        const isLastPriceRowOfBlock: boolean = lineIdx === maxLineCount - 1 && !hasAnyTechText;

        if (rowTintBg) {
          for (let c: number = startCol; c <= startCol + 3; c += 1) {
            ws.getCell(priceRowIdx, c).fill = {
              type: 'pattern',
              pattern: 'solid',
              fgColor: { argb: rowTintBg },
            };
          }
        }

        if (!col) continue;
        const cell = item.cellsByVersionId[col.proposalVersionId];
        const cellLines: ComparisonCellLineSummary[] = cell?.lines ?? [];

        if (!cell || cellLines.length === 0) {
          if (lineIdx === 0) {
            ws.mergeCells(blockStartRow, startCol, blockEndRow, startCol + 3);
            const emptyCell = ws.getCell(blockStartRow, startCol);
            emptyCell.value = cell?.displayText ?? '—';
            emptyCell.font = {
              name: FONT_NAME,
              size: isSub ? 8.5 : 9,
              color: {
                argb:
                  cell?.status === 'not_quoted_in_scope'
                    ? TEXT_AMBER
                    : cell?.status === 'not_offered'
                      ? TEXT_ROSE
                      : TEXT_MUTED,
              },
            };
            emptyCell.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
            emptyCell.border = {
              bottom: { style: 'thin', color: { argb: isSub ? BORDER_LIGHT : BORDER_MID } },
            };
          }
          continue;
        }

        const ln: ComparisonCellLineSummary | undefined = cellLines[lineIdx];
        if (!ln) {
          if (isLastPriceRowOfBlock) {
            for (let c: number = startCol; c <= startCol + 3; c += 1) {
              ws.getCell(priceRowIdx, c).border = {
                bottom: { style: 'thin', color: { argb: isSub ? BORDER_LIGHT : BORDER_MID } },
              };
            }
          }
          continue;
        }

        const fullLine = lineLookupByVer.get(col.proposalVersionId)?.get(ln.quoteLineId);
        const groupCodes: string[] = getLineGroupCodes(fullLine);
        const isGroupLine: boolean = groupCodes.length > 0;
        const isChosen: boolean = selectedSet.has(ln.quoteLineId);
        // 机组内部明细不打容易误导的单行 [最低] 标，由上方机组汇总行按整组齐套总价统一评定 [整组最低]
        const isLowestFirst: boolean = !agName && lineIdx === 0 && lowestSet.has(col.proposalVersionId);
        const countedSet: Set<string> = countedLineIdsByCol.get(col.proposalVersionId) as Set<string>;
        const feeDisplayCtx = feeDisplayCtxByCol.get(col.proposalVersionId);
        const alreadyCountedElsewhere: boolean = countedSet.has(ln.quoteLineId);
        const feeDisplayMode = feeDisplayCtx
          ? resolveComparisonFeeLineDisplayMode(ln, fullLine, feeDisplayCtx, alreadyCountedElsewhere)
          : 'normal';
        const rolledUpIntoHostGroup: boolean = feeDisplayMode === 'rolled_up_in_scope';
        const boundHostOutsideSheet1: boolean = feeDisplayMode === 'bound_host_outside_scope';

        const hostMinorBig = tryParseMinorBigInt(ln.lineTotalMinor);
        const groupMinorBig = tryParseMinorBigInt(ln.groupTotalMinor);
        const lineMapForCol = lineLookupByVer.get(col.proposalVersionId);
        const hostRollsUpFees =
          !alreadyCountedElsewhere &&
          Boolean(ln.includedMandatoryFeeLineIds?.length) &&
          (ln.pricingRole === 'single_item' ||
            ln.pricingRole === 'bundle_total' ||
            ln.pricingRole === 'free_of_charge');
        let rolledAddonFeeMinor = 0n;
        if (hostRollsUpFees && ln.groupTotalMinor == null) {
          for (const fid of ln.includedMandatoryFeeLineIds ?? []) {
            if (countedSet.has(fid)) continue;
            const fm = tryParseMinorBigInt(lineMapForCol?.get(fid)?.supplierLineTotalMinor);
            if (fm !== null) rolledAddonFeeMinor += fm;
          }
        }
        const addonSuffix =
          hostMinorBig !== null && groupMinorBig !== null && groupMinorBig > hostMinorBig
            ? ` + 另计 ${formatMinorToDecimal((groupMinorBig - hostMinorBig).toString(), col.minorUnit)} ${col.currency}`
            : '';
        const feeLabel =
          ln.groupTotalMinor != null
            ? `[组价含必配 · 主机价 ${ln.lineTotalMinor == null ? '待核' : formatMinorToDecimal(ln.lineTotalMinor, col.minorUnit)} ${col.currency}${addonSuffix}] `
            : rolledAddonFeeMinor > 0n && hostMinorBig !== null
              ? `[${isGroupLine ? '合报含必配' : '整套含必配'} · ${isGroupLine ? '合报价' : '整套价'} ${formatMinorToDecimal(hostMinorBig, col.minorUnit)} ${col.currency} + 另计 ${formatMinorToDecimal(rolledAddonFeeMinor, col.minorUnit)} ${col.currency}] `
              : '';
        const rank = lineIdx === 0 ? rankingNote(cell.priceExclusionReason ?? cell.exclusionReason, ln.deviationLevel) : null;
        const cellRiskFlags = lineIdx === 0 ? getVisibleCellRiskFlags(cell, ln.deviationLevel) : [];
        const rankPosLabel = lineIdx === 0 && cell.rank && cell.rank > 1 ? `[第${cell.rank}名] ` : '';
        const riskLabel = cellRiskFlags.length > 0 ? `[风险:${cellRiskFlags.map((f) => f.label).join('/')}] ` : '';
        const reason = rank ? `[${rank.text}] ` : '';
        const modelText: string = feeLabel + rankPosLabel + riskLabel + reason + buildModelCellText(
          ln,
          isChosen,
          isLowestFirst,
          cell.isAppended,
          lineIdx === 0 && cell.requirementChangedSinceScope && !cellRiskFlags.some((f) => f.code === 'REQUIREMENT_CHANGED'),
          !!rank?.sameLevel,
          fullLine,
        );
        modelCell.value = modelText;
        modelCell.font = {
          name: FONT_NAME,
          size: isSub ? 8.5 : 9.2,
          bold: !isSub || isChosen,
          color: { argb: isChosen ? TEXT_EMERALD : isSub ? TEXT_BODY : TEXT_DARK },
        };
        modelCell.alignment = { vertical: 'middle', horizontal: 'left', wrapText: true, indent: 1 };
        maxPriceHeight = Math.max(
          maxPriceHeight,
          estimateHeight(modelText, 25, isSub ? 12 : 13.5, isSub ? 21 : 25),
        );

        const rawQtyDecimal: string | null = parseStrictDecimal(
          ln.quantityNum ?? fullLine?.quantityNum ?? ln.quantityRaw,
        );
        const qtyNumVal = rawQtyDecimal !== null ? excelDecimal(rawQtyDecimal) : null;
        const offeredUnit: string | null = ln.unit ?? fullLine?.unit ?? null;
        if (typeof qtyNumVal === 'number') {
          qtyCell.value = qtyNumVal;
          qtyCell.numFmt = formatQtyNumFmt(offeredUnit, item.unit);
        } else {
          qtyCell.value = formatQtyWithUnit(rawQtyDecimal ?? ln.quantityRaw, offeredUnit);
        }
        qtyCell.font = { name: FONT_NAME, size: isSub ? 8.5 : 9, color: { argb: TEXT_BODY } };
        qtyCell.alignment = { vertical: 'middle', horizontal: 'center' };

        const upDecimal: string | null =
          ln.groupTotalMinor != null || rolledAddonFeeMinor > 0n || feeDisplayMode !== 'normal'
            ? null
            : parseStrictDecimal(ln.unitPriceDecimal);
        const upNumVal = upDecimal !== null ? excelDecimal(upDecimal) : null;
        if (upNumVal !== null) {
          upCell.value = upNumVal;
          upCell.numFmt = '#,##0.###############';
        } else {
          upCell.value = '—';
        }
        upCell.font = { name: FONT_NAME, size: isSub ? 8.5 : 9, color: { argb: TEXT_BODY } };
        upCell.alignment = { vertical: 'middle', horizontal: 'right' };

        let lineMinor: bigint | null = tryParseMinorBigInt(ln.groupTotalMinor ?? ln.lineTotalMinor);
        const effectiveHostMinor: bigint | null =
          ln.pricingRole === 'free_of_charge' ? 0n : hostMinorBig;
        if (hostRollsUpFees && effectiveHostMinor !== null) {
          // 统一按主机/合报/整套/免费自身原价 + 尚未计入 countedSet 的必配费原子叠加，四类承价形态走同一口径
          let adjustedMinor = effectiveHostMinor;
          let allResolved = true;
          for (const fid of ln.includedMandatoryFeeLineIds ?? []) {
            if (countedSet.has(fid)) continue;
            const feeMinor = tryParseMinorBigInt(lineMapForCol?.get(fid)?.supplierLineTotalMinor);
            if (feeMinor === null) {
              allResolved = false;
              break;
            }
            adjustedMinor += feeMinor;
          }
          if (allResolved) {
            lineMinor = adjustedMinor;
          }
        }
        const countsInSum: boolean =
          !alreadyCountedElsewhere &&
          !rolledUpIntoHostGroup &&
          !boundHostOutsideSheet1 &&
          lineMinor !== null &&
          (ln.pricingRole === 'single_item' ||
            ln.pricingRole === 'bundle_total' ||
            (ln.pricingRole === 'free_of_charge' &&
              (ln.groupTotalMinor != null || Boolean(ln.includedMandatoryFeeLineIds?.length))) ||
            ln.pricingRole === 'separate_fee' ||
            ln.pricingRole === 'discount');

        if (alreadyCountedElsewhere && (ln.pricingRole === 'bundle_total' || isGroupLine)) {
          totCell.value = isGroupLine ? '（合报价见首项）' : '（含于整套价）';
          totCell.font = { name: FONT_NAME, size: 8.5, italic: true, color: { argb: TEXT_MUTED } };
          totCell.alignment = { vertical: 'middle', horizontal: 'right' };
        } else if ((alreadyCountedElsewhere || rolledUpIntoHostGroup) && ln.pricingRole === 'separate_fee') {
          totCell.value = '（已并入主机组价）';
          totCell.font = { name: FONT_NAME, size: 8.5, italic: true, color: { argb: TEXT_MUTED } };
          totCell.alignment = { vertical: 'middle', horizontal: 'right' };
        } else if (boundHostOutsideSheet1 && ln.pricingRole === 'separate_fee') {
          totCell.value = '（随他项主机组价）';
          totCell.font = { name: FONT_NAME, size: 8.5, italic: true, color: { argb: TEXT_MUTED } };
          totCell.alignment = { vertical: 'middle', horizontal: 'right' };
        } else if (lineMinor !== null && countsInSum) {
          countedSet.add(ln.quoteLineId);
          if (hostRollsUpFees) {
            for (const fid of ln.includedMandatoryFeeLineIds ?? []) {
              countedSet.add(fid);
            }
          }
          const exactDecimalStr: string = formatMinorToDecimal(lineMinor, col.minorUnit);
          const exactValue = excelDecimal(exactDecimalStr);

          let useFormula: boolean = false;
          if (!isGroupLine && ln.groupTotalMinor == null && rawQtyDecimal !== null && upDecimal !== null && lineMinor > 0n) {
            try {
              const prodMinor: bigint | null = multiplyDecimalToMinor(
                rawQtyDecimal,
                upDecimal,
                col.minorUnit,
              );
              if (prodMinor !== null && prodMinor === lineMinor) {
                useFormula = true;
              }
            } catch {
              useFormula = false;
            }
          }

          if (useFormula && typeof exactValue === 'number' &&
              typeof qtyNumVal === 'number' && typeof upNumVal === 'number') {
            const qtyColLetter: string = ws.getColumn(startCol + 1).letter;
            const upColLetter: string = ws.getColumn(startCol + 2).letter;
            totCell.value = {
              formula: `ROUND(${qtyColLetter}${priceRowIdx}*${upColLetter}${priceRowIdx},${col.minorUnit})`,
              result: exactValue,
            };
          } else {
            totCell.value = exactValue;
          }
          totCell.numFmt = moneyFormat(col.minorUnit);
          totCell.font = {
            name: FONT_NAME,
            size: isSub ? 8.8 : 9.5,
            bold: !isSub || isLowestFirst,
            color: { argb: isLowestFirst ? TEXT_EMERALD : isSub ? TEXT_BODY : TEXT_DARK },
          };
          totCell.alignment = { vertical: 'middle', horizontal: 'right' };
        } else {
          totCell.value = ln.displayText;
          totCell.font = { name: FONT_NAME, size: 8.5, color: { argb: TEXT_MUTED } };
          totCell.alignment = { vertical: 'middle', horizontal: 'right' };
        }

        if (isLastPriceRowOfBlock) {
          for (let c: number = startCol; c <= startCol + 3; c += 1) {
            ws.getCell(priceRowIdx, c).border = {
              bottom: { style: 'thin', color: { argb: isSub ? BORDER_LIGHT : BORDER_MID } },
            };
          }
        }
      }

      const rowObj: ExcelJS.Row = ws.getRow(priceRowIdx);
      rowObj.height = maxPriceHeight;
      if (visualDepth > 0) {
        rowObj.outlineLevel = visualDepth;
      }
    }

    // 主设备技术参数与偏差底行（#F8F8F8，与网页同款）
    if (hasAnyTechText) {
      const techRowIdx: number = blockStartRow + maxLineCount;
      let maxTechHeight: number = 24;
      for (let idx: number = 0; idx < slotCount; idx += 1) {
        const col: ComparisonColumnView | undefined = cols[idx];
        if (!col) continue;
        const cell = item.cellsByVersionId[col.proposalVersionId];
        if (!cell || (cell.lines?.length ?? 0) === 0) continue; // already merged over blockEndRow
        const startCol: number = 2 + idx * 5 + 1;
        ws.mergeCells(techRowIdx, startCol, techRowIdx, startCol + 3);
        const tCell = ws.getCell(techRowIdx, startCol);
        const tText: string = techTextByColIdx.get(idx) ?? '';
        tCell.value = tText;
        tCell.font = { name: FONT_NAME, size: 8.2, color: { argb: TEXT_MUTED } };
        tCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: TECH_BG } };
        tCell.alignment = { vertical: 'top', horizontal: 'left', wrapText: true, indent: 1 };
        tCell.border = { bottom: { style: 'thin', color: { argb: BORDER_MID } } };
        if (tText) {
          maxTechHeight = Math.max(maxTechHeight, estimateHeight(tText, 54, 12.2, 24));
        }
      }
      ws.getRow(techRowIdx).height = maxTechHeight;
    }

    curRow = blockEndRow + 1;
  }

  // 独立费用 / 折扣 / 厂家清单外另报项（沿用同一 4 小列轨道）
  const extraRows = snapshot.extraRows ?? [];
  if (extraRows.length > 0) {
    const isOutOfListExtra = (ex: (typeof extraRows)[number], extraLine: QuoteLineDto | undefined) =>
      extraLine?.partKind === 'outside' ||
      (!extraLine?.itemLinks?.length &&
        !extraLine?.requiredWithQuoteLineId &&
        !extraLine?.groupCodes?.length &&
        !extraLine?.accessoryParentCode &&
        ['single_item', 'bundle_total', 'free_of_charge'].includes(extraLine?.pricingRole ?? ex.pricingRole));
    const extraFlags = extraRows.map((ex) =>
      isOutOfListExtra(ex, lineLookupByVer.get(ex.proposalVersionId)?.get(ex.quoteLineId)),
    );
    curRow += 1;
    ws.mergeCells(curRow, 1, curRow, lastCol);
    const exTitle = ws.getCell(curRow, 1);
    exTitle.value = '报价明细';
    exTitle.font = { name: FONT_NAME, size: 10, bold: true, color: { argb: TEXT_DARK } };
    exTitle.alignment = { vertical: 'middle', horizontal: 'left' };
    exTitle.border = { bottom: { style: 'medium', color: { argb: BORDER_DARK } } };
    ws.getRow(curRow).height = 23;
    curRow += 1;

    for (const [exIdx, ex] of extraRows.entries()) {
      const row: ExcelJS.Row = ws.getRow(curRow);
      row.height = 22;
      const lbl = row.getCell(1);
      const extraLine = lineLookupByVer.get(ex.proposalVersionId)?.get(ex.quoteLineId);
      const placement = accessoryLabel(extraLine);
      const outsideTag = extraFlags[exIdx] && placement !== '厂家多报' ? '厂家多报' : '';
      const suffix = [placement, outsideTag].filter(Boolean).join(' · ');
      lbl.value = `${ex.supplierItemName}${suffix ? ' · ' + suffix : ''}\n（${ex.supplierName}）`;
      lbl.font = { name: FONT_NAME, size: 8.8, color: { argb: TEXT_DARK } };
      lbl.alignment = { vertical: 'middle', horizontal: 'left', wrapText: true, indent: 1 };
      lbl.border = {
        bottom: { style: 'thin', color: { argb: BORDER_LIGHT } },
        right: { style: 'thin', color: { argb: BORDER_MID } },
      };

      for (let idx: number = 0; idx < slotCount; idx += 1) {
        const col: ComparisonColumnView | undefined = cols[idx];
        const startCol: number = 2 + idx * 5 + 1;
        if (col && col.proposalVersionId === ex.proposalVersionId) {
          const mCell = row.getCell(startCol);
          const qCell = row.getCell(startCol + 1);
          const uCell = row.getCell(startCol + 2);
          const tCell = row.getCell(startCol + 3);
          mCell.value = formatOfferTitle(ex.supplierItemName, ex.supplierSpecText);
          mCell.font = { name: FONT_NAME, size: 8.8, color: { argb: TEXT_DARK } };
          mCell.alignment = { vertical: 'middle', horizontal: 'left', wrapText: true, indent: 1 };
          qCell.value = formatQtyWithUnit(
            extraLine?.quantityRaw ?? extraLine?.quantityNum ?? ex.quantityRaw,
            extraLine?.unit ?? null,
          );
          qCell.font = { name: FONT_NAME, size: 8.5, color: { argb: TEXT_BODY } };
          qCell.alignment = { vertical: 'middle', horizontal: 'center' };
          const exFeeCtx = feeDisplayCtxByCol.get(col.proposalVersionId);
          const exFeeMode = exFeeCtx
            ? resolveComparisonFeeLineDisplayMode(
                {
                  quoteLineId: ex.quoteLineId,
                  pricingRole: extraLine?.pricingRole ?? ex.pricingRole,
                  requiredWithQuoteLineId: extraLine?.requiredWithQuoteLineId ?? null,
                },
                extraLine,
                exFeeCtx,
                Boolean(countedLineIdsByCol.get(col.proposalVersionId)?.has(ex.quoteLineId)),
              )
            : 'normal';
          const price = exFeeMode !== 'normal' ? null : parseStrictDecimal(extraLine?.unitPriceDecimal);
          uCell.value = price === null ? '' : excelDecimal(price);
          uCell.numFmt = '#,##0.###############';
          if (exFeeMode === 'rolled_up_in_scope') {
            tCell.value = '（已并入主机组价）';
            tCell.font = { name: FONT_NAME, size: 8.5, italic: true, color: { argb: TEXT_MUTED } };
          } else if (exFeeMode === 'bound_host_outside_scope') {
            tCell.value = '（随他项主机组价）';
            tCell.font = { name: FONT_NAME, size: 8.5, italic: true, color: { argb: TEXT_MUTED } };
          } else if (ex.amountMinor !== null) {
            countedLineIdsByCol.get(col.proposalVersionId)?.add(ex.quoteLineId);
            tCell.value = excelDecimal(formatMinorToDecimal(ex.amountMinor, ex.minorUnit));
            tCell.numFmt = moneyFormat(ex.minorUnit);
            tCell.font = { name: FONT_NAME, size: 9, bold: true, color: { argb: TEXT_DARK } };
          } else {
            tCell.value = ex.displayText;
            tCell.font = { name: FONT_NAME, size: 9, bold: true, color: { argb: TEXT_DARK } };
          }
          tCell.alignment = { vertical: 'middle', horizontal: 'right' };
          for (let c: number = startCol; c <= startCol + 3; c += 1) {
            row.getCell(c).border = { bottom: { style: 'thin', color: { argb: BORDER_LIGHT } } };
          }
        } else {
          ws.mergeCells(curRow, startCol, curRow, startCol + 3);
          const eCell = row.getCell(startCol);
          eCell.value = '—';
          eCell.font = { name: FONT_NAME, size: 8.5, color: { argb: BORDER_MID } };
          eCell.alignment = { vertical: 'middle', horizontal: 'center' };
          eCell.border = { bottom: { style: 'thin', color: { argb: BORDER_LIGHT } } };
        }
      }
      curRow += 1;
    }
  }

  // 合计行（#F2F2F2 + 经典财务双底线）
  const sumRowIdx: number = curRow;
  const sumLabelCell = ws.getCell(sumRowIdx, 1);
  sumLabelCell.value = cols.some(c=>getColumnIntegrityHold(c)) ? '报价汇总' : '整单报价';
  sumLabelCell.font = { name: FONT_NAME, size: 9.5, bold: true, color: { argb: TEXT_DARK } };
  sumLabelCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: SUM_BG } };
  sumLabelCell.alignment = { vertical: 'middle', horizontal: 'left', indent: 1 };
  sumLabelCell.border = {
    top: { style: 'thin', color: { argb: BORDER_DARK } },
    bottom: { style: 'double', color: { argb: BORDER_DARK } },
  };

  for (let idx: number = 0; idx < slotCount; idx += 1) {
    const col: ComparisonColumnView | undefined = cols[idx];
    const startCol: number = 2 + idx * 5 + 1;
    const totalCol: number = startCol + 3;

    ws.mergeCells(sumRowIdx, startCol, sumRowIdx, startCol + 2);
    const noteCell = ws.getCell(sumRowIdx, startCol);
    const hold: string | undefined = col ? getColumnIntegrityHold(col) : undefined;
    if (col) {
      const quote = originalQuote(col);
      const taxText = formatTaxLabel(col.taxMode, col.taxRate);
      noteCell.value = hold
        ? `【整单待核·不可比不可锁：${hold}】${quote.label} · ${quoteRowLabel(col)} · ${taxText}`
        : `${quote.label} · ${quoteRowLabel(col)} · ${taxText}`;
    } else {
      noteCell.value = '';
    }
    noteCell.font = {
      name: FONT_NAME,
      size: 8.5,
      bold: Boolean(hold),
      color: { argb: hold ? TEXT_ROSE : TEXT_MUTED },
    };
    noteCell.fill = {
      type: 'pattern',
      pattern: 'solid',
      fgColor: { argb: hold ? WARN_BG : SUM_BG },
    };
    noteCell.alignment = { vertical: 'middle', horizontal: 'right', wrapText: true };
    noteCell.border = {
      top: { style: 'thin', color: { argb: BORDER_DARK } },
      bottom: { style: 'double', color: { argb: BORDER_DARK } },
    };

    const valCell = ws.getCell(sumRowIdx, totalCol);
    if (col) {
      // Keep the original amount fixed even when Excel recalculates a filtered sheet.
      const { amount } = originalQuote(col);
      const decimal = amount == null ? null : formatMinorToDecimal(amount, col.minorUnit);
      valCell.value = decimal == null ? '—' : excelDecimal(decimal);
      valCell.numFmt = moneyFormat(col.minorUnit);
    }
    valCell.font = { name: FONT_NAME, size: 10.5, bold: true, color: { argb: TEXT_DARK } };
    valCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: SUM_BG } };
    valCell.alignment = { vertical: 'middle', horizontal: 'right' };
    valCell.border = {
      top: { style: 'thin', color: { argb: BORDER_DARK } },
      bottom: { style: 'double', color: { argb: BORDER_DARK } },
    };
  }
  ws.getRow(sumRowIdx).height = 28;
  curRow += 1;

  // 底部商务条款并排对比区（同一套对齐轨道）
  if (cols.length > 0) {
    curRow += 1;
    ws.mergeCells(curRow, 1, curRow, lastCol);
    const bizTitle = ws.getCell(curRow, 1);
    bizTitle.value = '商务与交付条款对比';
    bizTitle.font = { name: FONT_NAME, size: 11, bold: true, color: { argb: TEXT_DARK } };
    bizTitle.alignment = { vertical: 'middle', horizontal: 'left' };
    bizTitle.border = { bottom: { style: 'medium', color: { argb: BORDER_DARK } } };
    ws.getRow(curRow).height = 24;
    curRow += 1;

    const bizDefs: Array<{ label: string; getter: (c: ComparisonColumnView) => string }> = [
      ...(cols.some((c) => Boolean(getColumnIntegrityHold(c)))
        ? [
            {
              label: '整单完整性核验',
              getter: (c: ComparisonColumnView) => {
                const holdMsg = getColumnIntegrityHold(c);
                return holdMsg ? `不可比·不可锁：${holdMsg}` : '已通过完整性核验';
              },
            },
          ]
        : []),
      { label: '含税与税率', getter: (c) => formatTaxLabel(c.taxMode, c.taxRate) },
      { label: '运费说明', getter: (c) => c.commercialTerms?.freight || '未写明' },
      { label: '安装调试', getter: (c) => c.commercialTerms?.installation || '未写明' },
      { label: '交货期/交付条件', getter: (c) => c.deliveryTerms || '未写明' },
      { label: '付款方式', getter: (c) => c.commercialTerms?.paymentTerms || '未写明' },
      { label: '质保与售后', getter: (c) => c.commercialTerms?.warranty || '未写明' },
      {
        label: '资料挂接',
        getter: (c) => c.completeness.label,
      },
    ];
    if (cols.some((c) => Boolean(c.commercialTerms?.remarks?.trim()))) {
      bizDefs.push({ label: '商务备注', getter: (c) => c.commercialTerms?.remarks || '—' });
    }

    for (const def of bizDefs) {
      const lblCell = ws.getCell(curRow, 1);
      lblCell.value = def.label;
      lblCell.font = { name: FONT_NAME, size: 9, bold: true, color: { argb: TEXT_DARK } };
      lblCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: SUB_HEADER_BG } };
      lblCell.alignment = { vertical: 'top', horizontal: 'left', wrapText: true, indent: 1 };
      lblCell.border = {
        bottom: { style: 'thin', color: { argb: BORDER_LIGHT } },
        right: { style: 'thin', color: { argb: BORDER_MID } },
      };

      let rowH: number = 24;
      for (let idx: number = 0; idx < slotCount; idx += 1) {
        const col: ComparisonColumnView | undefined = cols[idx];
        const startCol: number = 2 + idx * 5 + 1;
        ws.mergeCells(curRow, startCol, curRow, startCol + 3);
        const cell = ws.getCell(curRow, startCol);
        if (col) {
          const text: string = def.getter(col);
          cell.value = text;
          cell.font = { name: FONT_NAME, size: 8.8, color: { argb: TEXT_BODY } };
          cell.alignment = { vertical: 'top', horizontal: 'left', wrapText: true, indent: 1 };
          rowH = Math.max(rowH, estimateHeight(text, 54, 13, 24));
        }
        cell.border = { bottom: { style: 'thin', color: { argb: BORDER_LIGHT } } };
      }
      ws.getRow(curRow).height = rowH;
      curRow += 1;
    }
  }

  // 采购组合测算结论
  if (snapshot.combination.status !== 'not_evaluated') {
    curRow += 1;
    const sumRow: ExcelJS.Row = ws.getRow(curRow);
    sumRow.height = 26;
    const statusCell = sumRow.getCell(1);
    statusCell.value = snapshot.combination.isCombinationValid
      ? '采购组合状态：成立'
      : '采购组合状态：未成立';
    statusCell.font = {
      name: FONT_NAME,
      size: 10,
      bold: true,
      color: { argb: snapshot.combination.isCombinationValid ? TEXT_EMERALD : TEXT_AMBER },
    };

    if (lastCol > 2) {
      ws.mergeCells(curRow, 3, curRow, lastCol);
      const totalText: string =
        snapshot.combination.convertedTotalMinor !== null
          ? `${formatMinorToDecimal(snapshot.combination.convertedTotalMinor, snapshot.combination.minorUnit)} ${snapshot.combination.comparisonCurrency}${snapshot.combination.hasUnknownCostTerms ? '（含待明确费用）' : ''}`
          : snapshot.combination.totalsByCurrency
              .map((b) => `${formatMinorToDecimal(b.totalMinor, b.minorUnit)} ${b.currency}`)
              .join(' + ') || '未勾选报价行';
      sumRow.getCell(3).value = `已选组合金额：${totalText}`;
      sumRow.getCell(3).font = { name: FONT_NAME, size: 10.5, bold: true, color: { argb: TEXT_DARK } };
    }
    curRow += 1;
  }

  // 提示与核对事项
  if (snapshot.combination.warnings.length > 0) {
    curRow += 1;
    ws.getCell(curRow, 1).value = '提示与核对事项：';
    ws.getCell(curRow, 1).font = { name: FONT_NAME, size: 9.5, bold: true, color: { argb: TEXT_DARK } };
    curRow += 1;

    for (const w of snapshot.combination.warnings) {
      ws.mergeCells(curRow, 1, curRow, lastCol);
      const c = ws.getCell(curRow, 1);
      c.value = `[${w.severity.toUpperCase()}] ${w.message}`;
      c.font = { name: FONT_NAME, size: 8.8, color: { argb: 'FF92400E' } };
      c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: WARN_BG } };
      ws.getRow(curRow).height = 20;
      curRow += 1;
    }
  }

  // Sheet 2: 可计算报价明细台账（纯数值列方便财务在 Excel 里直接拉 SUM / 透视）
  const wsLines: ExcelJS.Worksheet = wb.addWorksheet('报价明细台账');
  wsLines.addRow([
    '供应商',
    '轮次',
    '方案',
    '版本',
    '行号',
    '报价项名称',
    '厂家型号/规格',
    '响应/角色',
    '数量',
    '单价',
    '行合价(数值)',
    '币种',
    '覆盖项目编号',
    '技术参数/备注',
    '技术偏差',
    '原件页码',
    '原报行序',
    '明细范围说明',
  ]);
  const hdr = wsLines.getRow(1);
  hdr.font = { name: FONT_NAME, size: 10, bold: true, color: { argb: 'FFFFFFFF' } };
  hdr.eachCell((cell) => {
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: GRAPHITE_HEADER_BG } };
  });

  // A filtered live export must not silently append other equipment to its ledger.
  // Unallocated commercial charges remain visible. Historical workbooks keep the original ledger.
  const scopeDemandRows = snapshot.targetItems.filter(
    (row: ComparisonMatrixRow) => !row.contextOnly && !row.inactive && row.itemKind === 'demand',
  );
  const scopeIds = new Set<string>(scopeDemandRows.map((row) => row.projectItemId));
  const scopeCodes = new Set<string>(
    scopeDemandRows.map((row) => row.itemCode?.trim()).filter((c): c is string => Boolean(c)),
  );
  const codeByItemId = new Map<string, string>(
    snapshot.targetItems.map((row) => [row.projectItemId, row.itemCode]),
  );
  const isFilteredLive = !!meta?.isLive && (meta.ledgerScope
    ? meta.ledgerScope === 'selection' : snapshot.scopeMode !== 'selected_union');
  if (meta?.isLive) subCell.value += isFilteredLive
    ? ' ｜ 明细按筛选范围列示，原单金额仅供对照'
    : ' ｜ 明细含所选厂家的完整报价，含未参加设备比价的行';

  for (const [columnIndex, col] of cols.entries()) {
    const firstLedgerRow = wsLines.rowCount + 1;
    const colLines: QuoteLineDto[] = col.lines ?? [];
    const colGraph = buildVersionLineGraph(colLines);
    const wholeLevel: DeviationLevel | null = detectWholeOfferIssueLevel(col);
    const hold: string | undefined = getColumnIntegrityHold(col);
    const scopedSummary = isFilteredLive
      ? summarizeScopedColumn(col, scopeDemandRows, { allRows: snapshot.targetItems })
      : null;

    for (const ln of colLines) {
      const lineMeta = getLineContractMeta(ln);
      const ownGroupCodes: string[] = getLineGroupCodes(ln);
      const rootHost: QuoteLineDto | undefined = resolveLineAnchorRoot(ln, colLines, colGraph);
      const { anchored, hitsScope, spansScope, resolvedCodes } = resolveQuoteLineScope(
        ln,
        colLines,
        scopeIds,
        scopeCodes,
        codeByItemId,
        colGraph,
      );
      if (isFilteredLive && !hitsScope && (anchored || !['separate_fee','discount'].includes(ln.pricingRole))) continue;
      const rolledIntoScopedHost = Boolean(
        feeDisplayCtxByCol.get(col.proposalVersionId)?.rolledUpFeeIds.has(ln.id),
      );
      const isHostWithOutsideIncluded =
        hitsScope &&
        spansScope &&
        ownGroupCodes.length === 0 &&
        ln.pricingRole !== 'bundle_total' &&
        (colGraph.descendantsByHostId.get(ln.id)?.length ?? 0) > 0;
      const scopeNote = !anchored
        ? '未分配到设备'
        : !hitsScope
          ? '未进入并排设备对照'
          : rolledIntoScopedHost
            ? '已并入当前范围主机组价'
            : isHostWithOutsideIncluded
              ? '含范围外已含配套'
              : spansScope
                ? '跨范围合报'
                : '';
      const ledgerScopeText =
        !isFilteredLive || !scopeNote
          ? scopeNote
          : !anchored || !hitsScope
            ? scopeNote + '，不计范围小计'
            : scopeNote;

      const parsedLineMinor = tryParseMinorBigInt(ln.supplierLineTotalMinor);
      const lineAmount =
        parsedLineMinor !== null
          ? excelDecimal(formatMinorToDecimal(parsedLineMinor, col.minorUnit))
          : null;
      const roleExtras: string[] = [];
      if (ownGroupCodes.length > 0) roleExtras.push(`合报${ownGroupCodes.length}项`);
      if (lineMeta.partKind) roleExtras.push(accessoryLabel(ln) || PART_KIND_TEXT[lineMeta.partKind]);
      if (lineMeta.costMode) roleExtras.push(COST_MODE_TEXT[lineMeta.costMode]);
      const roleDisplay: string =
        roleExtras.length > 0
          ? `${ln.responseType}/${ln.pricingRole}（${roleExtras.join('·')}）`
          : `${ln.responseType}/${ln.pricingRole}`;

      const hostGroupTotal: string | undefined = resolveMandatoryGroupTotal(ln, colLines, colGraph);
      const techRemarks: string[] = [];
      if (typeof ln.conditionNote === 'string' && ln.conditionNote.trim()) {
        techRemarks.push(ln.conditionNote.trim());
      }
      if (typeof ln.techNote === 'string' && ln.techNote.trim()) {
        techRemarks.push(ln.techNote.trim());
      }
      if (hostGroupTotal != null) {
        techRemarks.push(
          `主机价（含必配组价 ${formatMinorToDecimal(hostGroupTotal, col.minorUnit)} ${col.currency}）`,
        );
      } else if (
        ln.pricingRole === 'separate_fee' &&
        ln.feeBindingMode === 'mandatory' &&
        rootHost
      ) {
        techRemarks.push(`随第 ${rootHost.lineNo} 行计入组价`);
      }

      const displayDev: DeviationLevel = effectiveLineDisplayDeviation(ln, wholeLevel);
      const devLabel: string =
        displayDev === 'pending_clarify'
          ? '待澄清'
          : displayDev === 'major_deviation'
            ? '偏差'
            : displayDev === 'minor_deviation'
              ? '一般偏离'
              : '';
      const devParts: string[] = [devLabel, ln.deviationNote ?? ''].filter(Boolean);
      if (hold) devParts.push(`整单待核：${hold}`);

      const row = wsLines.addRow([
        col.supplierName,
        col.roundNo ? `第${col.roundNo}轮` : '第1轮',
        col.proposalTitle,
        formatRecordedVersion(col),
        ln.lineNo,
        ln.supplierItemName,
        ln.supplierSpecText ?? '',
        roleDisplay,
        formatQtyWithUnit(ln.quantityRaw ?? ln.quantityNum, ln.unit),
        ln.unitPriceDecimal ? excelDecimal(ln.unitPriceDecimal) : null,
        lineAmount,
        col.currency,
        resolvedCodes.join('、'),
        techRemarks.join(' ｜ '),
        devParts.join(' · '),
        ln.sourcePageRef ?? '',
        ln.sourceRowOrder ?? null,
        ledgerScopeText,
      ]);
      row.getCell(11).numFmt = moneyFormat(col.minorUnit);
      row.font = { name: FONT_NAME, size: 9 };
    }
    // The comparison grid may omit a host. A complete ledger may never lose its source lines.
    if (meta?.isLive && !isFilteredLive) {
      const missing = wsLines.rowCount !== firstLedgerRow - 1 + colLines.length ||
        colLines.some((line, i) => {
          const row = wsLines.getRow(firstLedgerRow + i);
          const parsedExpected = tryParseMinorBigInt(line.supplierLineTotalMinor);
          const expected = parsedExpected === null ? null
            : excelDecimal(formatMinorToDecimal(parsedExpected, col.minorUnit));
          return row.getCell(5).value !== line.lineNo || row.getCell(11).value !== expected;
        });
      if (missing) throw new Error(col.supplierName + '明细行号或金额与报价版本不符，已停止导出');
    }
    if (isFilteredLive && scopedSummary) {
      const note = ws.getCell(sumRowIdx, 3 + columnIndex * 5);
      const scopedAmountStr =
        scopedSummary.amountMinor !== null
          ? `${formatMinorToDecimal(scopedSummary.amountMinor, col.minorUnit)} ${col.currency}`
          : null;
      const amount = scopedSummary.hold
        ? '待核'
        : scopedSummary.hasUnpriced
          ? scopedAmountStr
            ? `有缺价（已知 ${scopedAmountStr}）`
            : '有缺价'
          : scopedAmountStr ?? '—';
      const bundleSuffix = scopedSummary.hasCrossItemBundle
        ? `（含跨范围合报${scopedSummary.extraBundledCodes.length > 0 ? `：${scopedSummary.extraBundledCodes.join('、')}` : ''}）`
        : '（不含跨范围合报、未分配项）';
      note.value = note.text + '\n范围小计 ' + amount + bundleSuffix;
      ws.getRow(sumRowIdx).height = 52;
    }
  }
  wsLines.columns.forEach((c) => {
    c.width = 16;
  });

  wsLines.getColumn(4).width = 26;
  wsLines.getColumn(13).width = 32;
  wsLines.getColumn(18).width = 34;
  wsLines.views = [{ state: 'frozen', ySplit: 1 }];
  wsLines.autoFilter = 'A1:R' + wsLines.rowCount;
  const arrayBuffer: ArrayBuffer = await wb.xlsx.writeBuffer();
  return Buffer.from(arrayBuffer);
};
