import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import ExcelJS from 'exceljs';
import {
  cleanDecimalInput,
  formatCleanAmountNoSymbol,
  formatMinorCompact,
  formatMinorInput,
  formatMinorMoney,
  formatQtyWithUnit,
  formatTaxLabel,
  formatUnitPriceDisplay,
  formatYuanClean,
  formatYuanWanHint,
  isDecimalMoneyInputInvalid,
  sanitizePastedMoney,
} from '../../client/src/utils/format';
import {
  decimalToMinorBigInt,
  decimalToMinorString,
  formatMinorToDecimal,
  multiplyDecimalToMinor,
  normalizeDecimalText,
  parseMinorBigInt,
  parseStrictDecimal,
} from '../../shared/money';
import {
  deriveCompletenessFromPurposes,
  evaluateComparisonMatrix,
  type ColumnScopeMeta,
  type TargetItemEvalInput,
} from '../../server/domain';
import { renderComparisonWorkbook } from '../../server/modules/reporting/excel-export.util';
import type { ComparisonColumnView, QuoteLineDto } from '../../shared/api.interface';

test('normalizeDecimalText 与 cleanDecimalInput 统一清洗数据库 numeric 尾零并保留模糊原文', () => {
  assert.equal(normalizeDecimalText('2.000000'), '2');
  assert.equal(normalizeDecimalText('89700.000000'), '89700');
  assert.equal(normalizeDecimalText('1.500000'), '1.5');
  assert.equal(normalizeDecimalText('0.1300'), '0.13');
  assert.equal(normalizeDecimalText('0.000000'), '0');
  assert.equal(normalizeDecimalText('-0.00'), '0');
  assert.equal(normalizeDecimalText('1用1备'), '1用1备');
  assert.equal(normalizeDecimalText(''), null);
  assert.equal(cleanDecimalInput('89700.000000'), '89700');
  assert.equal(cleanDecimalInput('0.1300'), '0.13');
  assert.equal(cleanDecimalInput(null), '');
});

test('formatQtyWithUnit 与 formatUnitPriceDisplay 绝不输出多余尾零或重复单位', () => {
  assert.equal(formatQtyWithUnit('2.000000', '台'), '2 台');
  assert.equal(formatQtyWithUnit('1.500000', '吨'), '1.5 吨');
  assert.equal(formatQtyWithUnit('0.000000', '套'), '0 套');
  assert.equal(formatQtyWithUnit('475.00', '㎡'), '475 ㎡');
  assert.equal(formatQtyWithUnit('1用1备', '台'), '1用1备 台');
  assert.equal(formatQtyWithUnit('2台', '台'), '2台');
  assert.equal(formatQtyWithUnit(null, '台'), '台');
  assert.equal(formatUnitPriceDisplay('89700.000000'), '89,700');
  assert.equal(formatUnitPriceDisplay('12500.500000'), '12,500.5');
  assert.equal(formatUnitPriceDisplay('+00012.34500'), '12.345');
  assert.equal(formatUnitPriceDisplay('-0.0000'), '0');
  assert.equal(formatUnitPriceDisplay(' '), '—');
});

test('金额数学与格式化边界全覆盖（正号/前导零/负零/空白/外币/负数/JPY/3位精度/大数BigInt）', () => {
  // 历史缺陷全修
  assert.equal(formatMinorMoney('+1', 2), '0.01');
  assert.equal(formatMinorMoney('000012', 2), '0.12');
  assert.equal(formatMinorMoney('-0', 2), '0.00');
  assert.equal(formatMinorMoney(' ', 2), '—');
  assert.equal(formatYuanClean('-0', 2, 'CNY'), '¥0');
  assert.equal(formatYuanClean(' ', 2, 'CNY'), '—');
  assert.equal(formatMinorToDecimal(' ', 2), '');
  assert.equal(formatMinorToDecimal('+1', 2), '0.01');
  assert.equal(formatMinorToDecimal('000012', 2), '0.12');

  // 负数与外币前缀统一
  assert.equal(formatYuanClean('-8550000', 2, 'CNY'), '-¥85,500');
  assert.equal(formatYuanClean('-8550050', 2, 'USD'), '-USD 85,500.5');
  assert.equal(formatYuanClean('12345', 3, 'KWD'), 'KWD 12.345');
  assert.equal(formatYuanClean('12345', 0, 'JPY'), 'JPY 12,345');
  assert.equal(formatMinorMoney('12345', 3, 'KWD'), '12.345 KWD');
  assert.equal(formatMinorMoney('12345', 0, 'JPY'), '12,345 JPY');
  assert.equal(formatMinorInput('12345', 3), '12.345');
  assert.equal(formatMinorInput('12345', 0), '12345');
  assert.equal(formatCleanAmountNoSymbol('8550050', 2), '85,500.5');

  // 纯 BigInt 万元缩写零浮点漂移（实测超过 JS MAX_SAFE_INTEGER 的大数）
  assert.equal(formatMinorCompact('9007199254744999', 2, 'CNY'), '¥9,007,199,254.74万');
  assert.equal(formatMinorCompact('-240000000', 2, 'CNY'), '-¥240万');
  assert.equal(formatMinorCompact('50000', 2, 'USD'), 'USD 500');
  assert.equal(formatMinorCompact('-50000', 2, 'CNY'), '-¥500');
  assert.equal(formatMinorCompact('-0', 2, 'CNY'), '¥0');
  assert.equal(formatYuanWanHint('90071992547449.99'), '≈ 9,007,199,254.74 万元');
  assert.equal(formatYuanWanHint('-125000'), '≈ -12.5 万元');

  // 不安全整数保护 & 畸形数字绝不静默改写（含重复正负号）
  assert.throws(() => parseMinorBigInt(9007199254740993), /UNSAFE_INTEGER_MINOR/);
  assert.throws(() => formatMinorToDecimal(9007199254740993, 2), /UNSAFE_INTEGER_MINOR/);
  assert.equal(parseStrictDecimal('1,2'), null);
  assert.equal(parseStrictDecimal('1 2'), null);
  assert.equal(parseStrictDecimal('++1', { allowCurrencySymbol: true }), null);
  assert.equal(parseStrictDecimal('+-1', { allowCurrencySymbol: true }), null);
  assert.equal(parseStrictDecimal('+¥-100', { allowCurrencySymbol: true }), null);
  assert.equal(parseStrictDecimal('¥++5', { allowCurrencySymbol: true }), null);
  assert.equal(parseStrictDecimal('$', { allowCurrencySymbol: true }), null);
  assert.equal(parseStrictDecimal('¥12,345.67', { allowCurrencySymbol: true }), '12345.67');
  assert.equal(decimalToMinorString('1,2', 2), null);
  assert.equal(decimalToMinorString('1 2', 2), null);
  assert.equal(decimalToMinorString('++1', 2), null);
  assert.equal(decimalToMinorString('+¥-100', 2), null);
  assert.equal(decimalToMinorString('$', 2), null);
  assert.equal(isDecimalMoneyInputInvalid('1,2'), true);
  assert.equal(isDecimalMoneyInputInvalid('1 2'), true);
  assert.equal(isDecimalMoneyInputInvalid('++1'), true);
  assert.equal(isDecimalMoneyInputInvalid('+-1'), true);
  assert.equal(isDecimalMoneyInputInvalid('+¥-100'), true);
  assert.equal(isDecimalMoneyInputInvalid('¥++5'), true);
  assert.equal(isDecimalMoneyInputInvalid('$'), true);
  assert.equal(isDecimalMoneyInputInvalid('¥12,345.67'), false);
  assert.equal(sanitizePastedMoney('¥12,345.50'), '12345.50');
  assert.equal(sanitizePastedMoney('1,2'), '1,2');
  assert.equal(sanitizePastedMoney('1 2'), '1 2');
  assert.equal(sanitizePastedMoney('++1'), '++1');

  // 精确舍入（Half-away-from-zero，支持 0/2/3/4 位与负数）
  assert.equal(decimalToMinorBigInt('12.345', 3), 12345n);
  assert.equal(decimalToMinorBigInt('-0.005', 2), -1n);
  assert.equal(multiplyDecimalToMinor('0.005', '1', 2), 1n);
  assert.equal(multiplyDecimalToMinor('-0.005', '1', 2), -1n);
  assert.equal(multiplyDecimalToMinor('12.345', '2', 3), 24690n);
});

test('跨端税率格式化 100% 一致（纯字符串移位，无浮点误差，保留不含税税率与 0%）', () => {
  assert.equal(formatTaxLabel('tax_included', '0.1300'), '含税 13%');
  assert.equal(formatTaxLabel('tax_included', '0.1234'), '含税 12.34%');
  assert.equal(formatTaxLabel('tax_included', '0.07'), '含税 7%');
  assert.equal(formatTaxLabel('tax_included', '0'), '含税 0%');
  assert.equal(formatTaxLabel('tax_excluded', '0.13'), '不含税 13%');
  assert.equal(formatTaxLabel('tax_included', null), '含税');
  assert.equal(formatTaxLabel('unknown', '0.13'), '税费待明确');
});

test('Excel 导出实物回读：保留微小数/供应商实报单位/精确税率，拒绝将 1,2 改写成 12', async () => {
  const targets: TargetItemEvalInput[] = [
    {
      projectItemId: 'it-1',
      parentId: null,
      depth: 0,
      itemCode: 'A1',
      itemKind: 'demand',
      name: '浮选机',
      modelSpec: null,
      quantityRaw: '2',
      quantityNum: '2',
      unit: '台',
      categoryPath: '主厂房',
      packageName: null,
      currentRevisionId: 'rev-1',
      currentRevisionNo: 1,
    },
    {
      projectItemId: 'it-2',
      parentId: null,
      depth: 0,
      itemCode: 'A2',
      itemKind: 'demand',
      name: '药剂泵',
      modelSpec: null,
      quantityRaw: '1',
      quantityNum: '1',
      unit: '台',
      categoryPath: '主厂房',
      packageName: null,
      currentRevisionId: 'rev-2',
      currentRevisionNo: 1,
    },
    {
      projectItemId: 'it-3',
      parentId: null,
      depth: 0,
      itemCode: 'A3',
      itemKind: 'demand',
      name: '备件包',
      modelSpec: null,
      quantityRaw: '1',
      quantityNum: '1',
      unit: '套',
      categoryPath: '主厂房',
      packageName: null,
      currentRevisionId: 'rev-3',
      currentRevisionNo: 1,
    },
    {
      projectItemId: 'it-4',
      parentId: null,
      depth: 0,
      itemCode: 'A4',
      itemKind: 'demand',
      name: '超长数量件',
      modelSpec: null,
      quantityRaw: '1',
      quantityNum: '1',
      unit: '台',
      categoryPath: '主厂房',
      packageName: null,
      currentRevisionId: 'rev-4',
      currentRevisionNo: 1,
    },
  ];

  const lines: QuoteLineDto[] = [
    {
      id: 'ln-unit',
      proposalVersionId: 'ver-1',
      lineNo: 1,
      responseType: 'offered',
      pricingRole: 'single_item',
      bundleBreakable: 'no',
      supplierItemName: '浮选机',
      supplierSpecText: 'XCF-16',
      quantityRaw: '2.000000',
      quantityNum: '2.000000',
      unit: '组',
      unitPriceDecimal: '1000',
      supplierLineTotalMinor: '2000',
      computedLineTotalMinor: '2000',
      hasLineCalcDiff: false,
      includedInQuoteLineId: null,
      requiredWithQuoteLineId: null,
      feeBindingMode: 'independent',
      sourceDocumentId: null,
      sourcePageRef: null,
      techNote: null,
      deviationLevel: 'normal',
      deviationNote: null,
      conditionNote: null,
      itemLinks: [
        {
          id: 'lk-1',
          quoteLineId: 'ln-unit',
          projectItemId: 'it-1',
          coverageRole: 'supply_primary',
          offeredQtyRaw: '2.000000',
          offeredQtyNum: '2.000000',
          offeredUnit: '组',
        },
      ],
    },
    {
      id: 'ln-tiny',
      proposalVersionId: 'ver-1',
      lineNo: 2,
      responseType: 'offered',
      pricingRole: 'single_item',
      bundleBreakable: 'no',
      supplierItemName: '药剂泵',
      supplierSpecText: 'P-1',
      quantityRaw: '0.000001',
      quantityNum: '0.000001',
      unit: '台',
      unitPriceDecimal: null,
      supplierLineTotalMinor: '100',
      computedLineTotalMinor: null,
      hasLineCalcDiff: false,
      includedInQuoteLineId: null,
      requiredWithQuoteLineId: null,
      feeBindingMode: 'independent',
      sourceDocumentId: null,
      sourcePageRef: null,
      techNote: null,
      deviationLevel: 'normal',
      deviationNote: null,
      conditionNote: null,
      itemLinks: [
        {
          id: 'lk-2',
          quoteLineId: 'ln-tiny',
          projectItemId: 'it-2',
          coverageRole: 'supply_primary',
          offeredQtyRaw: '0.000001',
          offeredQtyNum: '0.000001',
          offeredUnit: '台',
        },
      ],
    },
    {
      id: 'ln-fuzzy',
      proposalVersionId: 'ver-1',
      lineNo: 3,
      responseType: 'offered',
      pricingRole: 'single_item',
      bundleBreakable: 'no',
      supplierItemName: '备件包',
      supplierSpecText: 'SP-1',
      quantityRaw: '1,2',
      quantityNum: null,
      unit: '套',
      unitPriceDecimal: '10',
      supplierLineTotalMinor: '120',
      computedLineTotalMinor: null,
      hasLineCalcDiff: false,
      includedInQuoteLineId: null,
      requiredWithQuoteLineId: null,
      feeBindingMode: 'independent',
      sourceDocumentId: null,
      sourcePageRef: null,
      techNote: null,
      deviationLevel: 'normal',
      deviationNote: null,
      conditionNote: null,
      itemLinks: [
        {
          id: 'lk-3',
          quoteLineId: 'ln-fuzzy',
          projectItemId: 'it-3',
          coverageRole: 'supply_primary',
          offeredQtyRaw: '1,2',
          offeredQtyNum: null,
          offeredUnit: '套',
        },
      ],
    },
    {
      id: 'ln-longqty',
      proposalVersionId: 'ver-1',
      lineNo: 4,
      responseType: 'offered',
      pricingRole: 'single_item',
      bundleBreakable: 'no',
      supplierItemName: '超长数量件',
      supplierSpecText: 'LQ-1',
      quantityRaw: '1234567890.123456',
      quantityNum: '1234567890.123456',
      unit: '组',
      unitPriceDecimal: null,
      supplierLineTotalMinor: '300',
      computedLineTotalMinor: null,
      hasLineCalcDiff: false,
      includedInQuoteLineId: null,
      requiredWithQuoteLineId: null,
      feeBindingMode: 'independent',
      sourceDocumentId: null,
      sourcePageRef: null,
      techNote: null,
      deviationLevel: 'normal',
      deviationNote: null,
      conditionNote: null,
      itemLinks: [
        {
          id: 'lk-4',
          quoteLineId: 'ln-longqty',
          projectItemId: 'it-4',
          coverageRole: 'supply_primary',
          offeredQtyRaw: '1234567890.123456',
          offeredQtyNum: '1234567890.123456',
          offeredUnit: '组',
        },
      ],
    },
  ];

  const col: ComparisonColumnView = {
    currentResponse: true,
    invitationId: 'inv-1',
    supplierId: 'sup-1',
    supplierName: '测试甲厂',
    proposalId: 'prop-1',
    proposalCode: 'S1',
    proposalTitle: '主方案',
    proposalVersionId: 'ver-1',
    supplierVersionNo: 1,
    entryRevision: 1,
    hasInternalCorrection: false,
    latestAvailableVersionId: 'ver-1',
    hasNewerVersion: false,
    basedOnScopeCorrespondenceId: 'corr-1',
    currency: 'JPY',
    minorUnit: 0,
    taxMode: 'tax_excluded',
    taxRate: '0.13',
    quoteDate: '2026-12-21',
    validUntil: null,
    isExpired: false,
    deliveryTerms: '30天',
    commercialTerms: {},
    coverTotalMinor: '2520',
    computedLinesTotalMinor: '2520',
    completeness: deriveCompletenessFromPurposes([['quote', 'tech_agreement']]),
    latestTechVerdict: 'acceptable',
    lines,
    scopeItemIdsAtQuoteTime: ['it-1', 'it-2', 'it-3', 'it-4'],
    currentScopeItemIds: ['it-1', 'it-2', 'it-3', 'it-4'],
    appendedItemIds: [],
  };

  const snapshot = evaluateComparisonMatrix({
    scopeMode: 'selected_union',
    targetItems: targets,
    columns: [col],
    columnMetaByVersionId: {
      'ver-1': {
        scopeRevisionByItemId: {
          'it-1': 'rev-1',
          'it-2': 'rev-2',
          'it-3': 'rev-3',
          'it-4': 'rev-4',
        },
        currentScopeItemIds: ['it-1', 'it-2', 'it-3', 'it-4'],
        appendedItemIds: [],
        commercialConditions: [],
        commercialTerms: {},
      },
    },
    selectedLines: [],
    comparisonCurrency: 'JPY',
    minorUnit: 0,
    exchangeRates: [],
  });

  const buf = await renderComparisonWorkbook('精度与单位核对', snapshot, { isLive: true });
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buf as unknown as ExcelJS.Buffer);

  const wsMatrix = wb.getWorksheet('并排比价表')!;
  // 第 1 行浮选机（行 5）：数量为数字 2 且 numFmt 标出实报单位 "组"，保留乘法公式
  const row1Qty = wsMatrix.getCell('D5');
  const row1Tot = wsMatrix.getCell('F5');
  assert.equal(row1Qty.value, 2);
  assert.equal(row1Qty.numFmt, '#,##0.######" 组"');
  assert.deepEqual(row1Tot.value, { formula: 'ROUND(D5*E5,0)', result: 2000 });

  // 第 2 行药剂泵（行 6）：0.000001 不被 #,##0.## 舍入显示为 0
  const row2Qty = wsMatrix.getCell('D6');
  assert.equal(row2Qty.value, 0.000001);
  assert.equal(row2Qty.numFmt, '#,##0.######');

  // 第 3 行备件包（行 7）：畸形数量 "1,2" 保持原文，绝不变成数字 12 或乘法公式
  const row3Qty = wsMatrix.getCell('D7');
  const row3Tot = wsMatrix.getCell('F7');
  assert.equal(row3Qty.value, '1,2 套');
  assert.equal(row3Tot.value, 120);

  // 第 4 行超 15 位数量件（行 8）：文本单元格直接保留实报单位 "组"
  const row4Qty = wsMatrix.getCell('D8');
  assert.equal(row4Qty.value, '1234567890.123456 组');

  // 税率跨端一致（不含税 13%）
  const allMatrixTexts: string[] = [];
  wsMatrix.eachRow((r) => r.eachCell((c) => { if (typeof c.value === 'string') allMatrixTexts.push(c.value); }));
  assert.ok(allMatrixTexts.some((t) => t.includes('不含税 13%')), '并排比价表必须保留「不含税 13%」');

  // 明细台账保留实报单位且清洗尾零
  const wsLedger = wb.getWorksheet('报价明细台账')!;
  const ledgerQtyValues: string[] = [];
  wsLedger.eachRow((r, idx) => {
    if (idx >= 2) ledgerQtyValues.push(String(r.getCell('I').value ?? ''));
  });
  assert.ok(ledgerQtyValues.includes('2 组'), `台账应含 '2 组'，实际: ${ledgerQtyValues.join(', ')}`);
  assert.ok(ledgerQtyValues.includes('0.000001 台'), `台账应含 '0.000001 台'，实际: ${ledgerQtyValues.join(', ')}`);
  assert.ok(ledgerQtyValues.includes('1,2 套'), `台账应含 '1,2 套'，实际: ${ledgerQtyValues.join(', ')}`);
  assert.ok(ledgerQtyValues.includes('1234567890.123456 组'), `台账应含超长数量实报单位，实际: ${ledgerQtyValues.join(', ')}`);
});

test('架构护栏：禁止页面私有拼接金额正则与在 quote-price.css 外定义 .quote-price/.quote-unit/.price-details 样式', () => {
  const root = path.resolve(process.cwd());
  const workbenchDir = path.join(root, 'client/src/pages/workbench');
  for (const file of fs.readdirSync(workbenchDir)) {
    if (!file.endsWith('.tsx') && !file.endsWith('.ts')) continue;
    const text = fs.readFileSync(path.join(workbenchDir, file), 'utf8');
    assert.ok(
      !/formatMinorMoney\([^)]*\)\.replace\(\/\\\.0\+\$\//.test(text),
      `${file} 禁止手写 formatMinorMoney(...).replace(/\\.0+$/); 请统一使用 formatYuanClean / formatCleanAmountNoSymbol`,
    );
    assert.ok(
      !/formatMinorMoney\([^)]*\)\.replace\(\/,\/g/.test(text),
      `${file} 禁止手写 formatMinorMoney(...).replace(/,/g, ''); 请统一使用 formatMinorInput`,
    );
  }

  const forbiddenPriceCss = [
    'client/src/components/procurement.css',
    'client/src/pages/workbench/equipment-branch.css',
    'client/src/pages/workbench/review-citation.css',
    'client/src/pages/items/equipment-list.css',
    'client/src/pages/items/equipment-tree.css',
  ];
  for (const rel of forbiddenPriceCss) {
    const css = fs.readFileSync(path.join(root, rel), 'utf8');
    assert.ok(
      !/(?:^|[\s,}])\.quote-price(?:\s*\{|\s+\.|\s*>|\s+button)/.test(css),
      `${rel} 禁止覆写 .quote-price 内部样式；必须统一归口到 client/src/pages/workbench/quote-price.css`,
    );
    assert.ok(
      !/(?:^|[\s,}])\.quote-unit\b/.test(css),
      `${rel} 禁止覆写 .quote-unit 样式；必须统一归口到 client/src/pages/workbench/quote-price.css`,
    );
    assert.ok(
      !/(?:^|[\s,}])\.price-details\b/.test(css),
      `${rel} 禁止覆写 .price-details 样式；必须统一归口到 client/src/pages/workbench/quote-price.css`,
    );
  }
});
