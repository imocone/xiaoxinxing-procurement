import assert from 'node:assert/strict';
import test from 'node:test';
import ExcelJS from 'exceljs';
import {
  computeProjectBudgetSummary,
  medianBigInt,
  type Award,
  type ComparisonColumnView,
  type ComparisonEvaluationResponse,
  type ComparisonMatrixRow,
  type Follow,
  type ItemBudgetEstimateDto,
} from '../../shared/api.interface';
import { renderProjectBudgetWorkbook } from '../../server/modules/reporting/budget-excel-export.util';

const makeCol = (
  overrides: Partial<ComparisonColumnView> & {
    supplierId: string;
    supplierName: string;
    proposalVersionId: string;
  },
): ComparisonColumnView => ({
  invitationId: `inv-${overrides.supplierId}`,
  supplierId: overrides.supplierId,
  supplierName: overrides.supplierName,
  proposalId: `prop-${overrides.supplierId}`,
  proposalCode: 'S1',
  proposalTitle: '方案1',
  proposalVersionId: overrides.proposalVersionId,
  supplierVersionNo: 1,
  entryRevision: 1,
  hasInternalCorrection: false,
  latestAvailableVersionId: overrides.proposalVersionId,
  hasNewerVersion: false,
  basedOnScopeCorrespondenceId: null,
  currency: 'CNY',
  minorUnit: 2,
  taxMode: 'included',
  taxRate: '13',
  quoteDate: '2026-12-31',
  validUntil: null,
  isExpired: false,
  coverTotalMinor: null,
  computedLinesTotalMinor: null,
  completeness: {
    status: 'complete',
    label: '资料齐全',
    missingPurposes: [],
  },
  latestTechVerdict: null,
  lines: [],
  scopeItemIdsAtQuoteTime: [],
  currentScopeItemIds: [],
  appendedItemIds: [],
  currentResponse: true,
  ...overrides,
});

const makeRow = (
  overrides: Partial<ComparisonMatrixRow> & {
    projectItemId: string;
    itemCode: string;
    name: string;
  },
): ComparisonMatrixRow => ({
  projectItemId: overrides.projectItemId,
  parentId: null,
  itemCode: overrides.itemCode,
  itemKind: 'demand',
  itemRole: 'main',
  assemblyGroup: null,
  name: overrides.name,
  modelSpec: null,
  quantityRaw: '1',
  quantityNum: '1',
  unit: '台',
  categoryPath: '磨矿分级',
  currentRevisionNo: 1,
  lowestVersionIds: [],
  cellsByVersionId: {},
  ...overrides,
});

test('medianBigInt: 奇数直取、偶数 Half-away-from-zero 舍入且无 BigInt 精度损失', () => {
  assert.equal(medianBigInt([]), null);
  assert.equal(medianBigInt([100n]), 100n);
  assert.equal(medianBigInt([300n, 100n, 200n]), 200n);
  assert.equal(medianBigInt([100n, 101n]), 101n); // (100+101)/2 = 100.5 -> 101
  assert.equal(medianBigInt([9007199254740993n, 9007199254740995n]), 9007199254740994n);
});

test('单行重大偏差精准剔除：踢掉昆仑缩容球磨机，但不因恒远整单缺公章误杀正常报价', () => {
  const colXinhai = makeCol({
    supplierId: 'sup-xinhai',
    supplierName: '北方矿冶',
    proposalVersionId: 'ver-xinhai',
    coverTotalMinor: '167400000',
    lines: [
      {
        id: 'ln-xh-1',
        lineNo: 1,
        responseType: 'offered',
        pricingRole: 'single_item',
        feeBindingMode: 'independent',
        requiredWithQuoteLineId: null,
        includedInQuoteLineId: null,
        supplierItemName: '一段球磨机 MQGg2745',
        specText: 'MQGg2745',
        quantityRaw: '1',
        quantityNum: '1',
        unit: '台',
        unitPriceDecimal: '1674000',
        supplierLineTotalMinor: '167400000',
        deviationLevel: 'major_deviation',
        wholeOfferIssueLevel: 'major_deviation',
        ownIssueLevel: 'normal',
        itemLinks: [{ projectItemId: 'item-qmj', coverageRole: 'supply_primary', offeredQuantityNum: '1', offeredUnit: '台' }],
      },
    ],
  });
  const colWeiye = makeCol({
    supplierId: 'sup-weiye',
    supplierName: '华峰矿机',
    proposalVersionId: 'ver-weiye',
    coverTotalMinor: '189000000',
    lines: [
      {
        id: 'ln-wy-1',
        lineNo: 1,
        responseType: 'offered',
        pricingRole: 'single_item',
        feeBindingMode: 'independent',
        requiredWithQuoteLineId: null,
        includedInQuoteLineId: null,
        supplierItemName: '一段球磨机 MQGg2745',
        specText: 'MQGg2745',
        quantityRaw: '1',
        quantityNum: '1',
        unit: '台',
        unitPriceDecimal: '1890000',
        supplierLineTotalMinor: '189000000',
        deviationLevel: 'normal',
        itemLinks: [{ projectItemId: 'item-qmj', coverageRole: 'supply_primary', offeredQuantityNum: '1', offeredUnit: '台' }],
      },
    ],
  });
  const colJiangwu = makeCol({
    supplierId: 'sup-jiangwu',
    supplierName: '昆仑装备',
    proposalVersionId: 'ver-jiangwu',
    coverTotalMinor: '152000000',
    lines: [
      {
        id: 'ln-jw-1',
        lineNo: 1,
        responseType: 'offered',
        pricingRole: 'single_item',
        feeBindingMode: 'independent',
        requiredWithQuoteLineId: null,
        includedInQuoteLineId: null,
        supplierItemName: '一段球磨机 MQg2736',
        specText: 'MQg2736',
        quantityRaw: '1',
        quantityNum: '1',
        unit: '台',
        unitPriceDecimal: '1520000',
        supplierLineTotalMinor: '152000000',
        deviationLevel: 'major_deviation',
        ownIssueLevel: 'major_deviation',
        itemLinks: [{ projectItemId: 'item-qmj', coverageRole: 'supply_primary', offeredQuantityNum: '1', offeredUnit: '台' }],
      },
    ],
  });

  const row = makeRow({
    projectItemId: 'item-qmj',
    itemCode: 'YL-MKFJ-QMJ-202',
    name: '湿式格子型球磨机',
    cellsByVersionId: {
      'ver-xinhai': {
        inScopeAtQuoteTime: true,
        inCurrentScope: true,
        isAppended: false,
        requirementChangedSinceScope: false,
        status: 'priced_single',
        displayText: '¥1,674,000',
        rankAmountMinor: '167400000',
        comparableMinor: '167400000',
        lineTotalMinor: '167400000',
        riskFlags: [{ code: 'WHOLE_OFFER_BLOCKING', severity: 'red', label: '整单缺盖章' }],
      },
      'ver-weiye': {
        inScopeAtQuoteTime: true,
        inCurrentScope: true,
        isAppended: false,
        requirementChangedSinceScope: false,
        status: 'priced_single',
        displayText: '¥1,890,000',
        rankAmountMinor: '189000000',
        comparableMinor: '189000000',
        lineTotalMinor: '189000000',
        riskFlags: [],
      },
      'ver-jiangwu': {
        inScopeAtQuoteTime: true,
        inCurrentScope: true,
        isAppended: false,
        requirementChangedSinceScope: false,
        status: 'priced_single',
        displayText: '¥1,520,000',
        rankAmountMinor: '152000000',
        comparableMinor: '152000000',
        lineTotalMinor: '152000000',
        riskFlags: [{ code: 'LINE_MAJOR_DEVIATION', severity: 'red', label: '缩容降档(2736)' }],
      },
    },
  });

  const evaluation = {
    scopeMode: 'custom_items',
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    calcRuleVersion: 'v2.5',
    evaluatedAt: '2026-12-31T10:00:00Z',
    columns: [colXinhai, colWeiye, colJiangwu],
    targetItems: [row],
    extraRows: [],
    combination: {
      isValid: false,
      coveredDemandItemIds: [],
      missingDemandItemIds: [],
      duplicateDemandItemIds: [],
      currencyTotals: [],
      convertedTotalMinor: null,
      convertedCurrency: 'CNY',
      convertedMinorUnit: 2,
      missingExchangeRateCurrencies: [],
      warnings: [],
    },
    warnings: [],
  } as unknown as ComparisonEvaluationResponse;

  // 默认关：3 家全部参与（最低 152 万、中位 167.4 万、最高 189 万），且标出单行偏差
  const raw = computeProjectBudgetSummary({ evaluation });
  const itemRaw = raw.itemsById['item-qmj'];
  assert.equal(itemRaw.pricedSupplierCount, 3);
  assert.equal(itemRaw.minMinor, '152000000');
  assert.equal(itemRaw.medianMinor, '167400000');
  assert.equal(itemRaw.maxMinor, '189000000');
  assert.equal(itemRaw.hasSingleLineMajorIssue, true);
  assert.equal(raw.totals.counts.singleLineIssue, 1);

  // 打开「剔除单行重大偏差」：仅踢昆仑，恒远（整单缺盖章）完好保留！中位 = (167.4 + 189)/2 = 178.2 万
  const filtered = computeProjectBudgetSummary({
    evaluation,
    options: { excludeSingleLineMajorDeviation: true },
  });
  const itemFilt = filtered.itemsById['item-qmj'];
  assert.equal(itemFilt.pricedSupplierCount, 2);
  assert.equal(itemFilt.excludedOfferCount, 1);
  assert.equal(itemFilt.minMinor, '167400000');
  assert.equal(itemFilt.medianMinor, '178200000');
  assert.equal(itemFilt.maxMinor, '189000000');
});

test('成套机组防“含于主机 + 单列刮板”重复叠加 & 表尾未分摊费用 100% 对平封面总价', () => {
  const colXinhai = makeCol({
    supplierId: 'sup-xh',
    supplierName: '北方矿冶',
    proposalVersionId: 'ver-xh',
    coverTotalMinor: '50000000',
    lines: [
      {
        id: 'xh-host',
        lineNo: 1,
        responseType: 'offered',
        pricingRole: 'single_item',
        feeBindingMode: 'independent',
        requiredWithQuoteLineId: null,
        includedInQuoteLineId: null,
        supplierItemName: '浮选主机',
        specText: 'XCF-16',
        quantityRaw: '2',
        quantityNum: '2',
        unit: '台',
        unitPriceDecimal: '250000',
        supplierLineTotalMinor: '50000000',
        deviationLevel: 'normal',
        itemLinks: [{ projectItemId: 'fx-host', coverageRole: 'supply_primary', offeredQuantityNum: '2', offeredUnit: '台' }],
      },
      {
        id: 'xh-scraper',
        lineNo: 2,
        responseType: 'offered',
        pricingRole: 'included_in_line',
        feeBindingMode: 'independent',
        requiredWithQuoteLineId: null,
        includedInQuoteLineId: 'xh-host',
        supplierItemName: '刮板部件',
        specText: null,
        quantityRaw: '1',
        quantityNum: '1',
        unit: '项',
        unitPriceDecimal: null,
        supplierLineTotalMinor: null,
        deviationLevel: 'normal',
        itemLinks: [{ projectItemId: 'fx-scraper', coverageRole: 'supply_included', offeredQuantityNum: '1', offeredUnit: '项' }],
      },
    ],
  });

  const colWeiye = makeCol({
    supplierId: 'sup-wy',
    supplierName: '华峰矿机',
    proposalVersionId: 'ver-wy',
    coverTotalMinor: '54000000', // 45万主机 + 0.6万刮板 + 8.4万表尾电控 = 54万！
    lines: [
      {
        id: 'wy-host',
        lineNo: 1,
        responseType: 'offered',
        pricingRole: 'single_item',
        feeBindingMode: 'independent',
        requiredWithQuoteLineId: null,
        includedInQuoteLineId: null,
        supplierItemName: '浮选主机',
        specText: 'XCF-16',
        quantityRaw: '2',
        quantityNum: '2',
        unit: '台',
        unitPriceDecimal: '225000',
        supplierLineTotalMinor: '45000000',
        deviationLevel: 'normal',
        itemLinks: [{ projectItemId: 'fx-host', coverageRole: 'supply_primary', offeredQuantityNum: '2', offeredUnit: '台' }],
      },
      {
        id: 'wy-scraper',
        lineNo: 2,
        responseType: 'offered',
        pricingRole: 'single_item',
        feeBindingMode: 'independent',
        requiredWithQuoteLineId: null,
        includedInQuoteLineId: null,
        supplierItemName: '刮板部件',
        specText: null,
        quantityRaw: '1',
        quantityNum: '1',
        unit: '项',
        unitPriceDecimal: '6000',
        supplierLineTotalMinor: '600000',
        deviationLevel: 'normal',
        itemLinks: [{ projectItemId: 'fx-scraper', coverageRole: 'supply_primary', offeredQuantityNum: '1', offeredUnit: '项' }],
      },
      {
        id: 'wy-ctrl',
        lineNo: 3,
        responseType: 'offered',
        pricingRole: 'separate_fee',
        feeBindingMode: 'independent',
        requiredWithQuoteLineId: null,
        includedInQuoteLineId: null,
        supplierItemName: '浮选电控柜',
        specText: null,
        quantityRaw: '1',
        quantityNum: '1',
        unit: '套',
        unitPriceDecimal: '84000',
        supplierLineTotalMinor: '8400000',
        deviationLevel: 'normal',
        itemLinks: [],
      },
    ],
  });

  const rowHost = makeRow({
    projectItemId: 'fx-host',
    itemCode: 'YL-FX-406A',
    name: '浮选机',
    quantityRaw: '2',
    quantityNum: '2',
    categoryPath: '浮选',
    assemblyGroup: '406 浮选机组',
    cellsByVersionId: {
      'ver-xh': {
        inScopeAtQuoteTime: true,
        inCurrentScope: true,
        isAppended: false,
        requirementChangedSinceScope: false,
        status: 'priced_single',
        displayText: '¥500,000',
        rankAmountMinor: '50000000',
        comparableMinor: '50000000',
        lineTotalMinor: '50000000',
        matchingLineIds: ['xh-host'],
        lines: [
          {
            quoteLineId: 'xh-host',
            pricingRole: 'single_item',
            feeBindingMode: 'independent',
            requiredWithQuoteLineId: null,
            deviationLevel: 'normal',
            supplierItemName: '浮选主机',
            specText: 'XCF-16',
            quantityRaw: '2',
            quantityNum: '2',
            unit: '台',
            unitPriceDecimal: '250000',
            lineTotalMinor: '50000000',
            displayText: '¥500,000',
          },
        ],
      },
      'ver-wy': {
        inScopeAtQuoteTime: true,
        inCurrentScope: true,
        isAppended: false,
        requirementChangedSinceScope: false,
        status: 'priced_single',
        displayText: '¥450,000',
        rankAmountMinor: '45000000',
        comparableMinor: '45000000',
        lineTotalMinor: '45000000',
        matchingLineIds: ['wy-host'],
        lines: [
          {
            quoteLineId: 'wy-host',
            pricingRole: 'single_item',
            feeBindingMode: 'independent',
            requiredWithQuoteLineId: null,
            deviationLevel: 'normal',
            supplierItemName: '浮选主机',
            specText: 'XCF-16',
            quantityRaw: '2',
            quantityNum: '2',
            unit: '台',
            unitPriceDecimal: '225000',
            lineTotalMinor: '45000000',
            displayText: '¥450,000',
          },
        ],
      },
    },
  });

  const rowScraper = makeRow({
    projectItemId: 'fx-scraper',
    itemCode: 'YL-FX-406.05',
    name: '刮板部件',
    quantityRaw: '1',
    quantityNum: '1',
    unit: '项',
    categoryPath: '浮选',
    assemblyGroup: '406 浮选机组',
    itemRole: 'accessory',
    cellsByVersionId: {
      'ver-xh': {
        inScopeAtQuoteTime: true,
        inCurrentScope: true,
        isAppended: false,
        requirementChangedSinceScope: false,
        status: 'included_in_line',
        displayText: '含于主机',
        matchingLineIds: ['xh-scraper'],
        lines: [
          {
            quoteLineId: 'xh-scraper',
            pricingRole: 'included_in_line',
            feeBindingMode: 'independent',
            requiredWithQuoteLineId: null,
            deviationLevel: 'normal',
            supplierItemName: '刮板部件',
            specText: null,
            quantityRaw: '1',
            quantityNum: '1',
            unit: '项',
            unitPriceDecimal: null,
            lineTotalMinor: null,
            displayText: '含于主机',
          },
        ],
      },
      'ver-wy': {
        inScopeAtQuoteTime: true,
        inCurrentScope: true,
        isAppended: false,
        requirementChangedSinceScope: false,
        status: 'priced_single',
        displayText: '¥6,000',
        rankAmountMinor: '600000',
        comparableMinor: '600000',
        lineTotalMinor: '600000',
        matchingLineIds: ['wy-scraper'],
        lines: [
          {
            quoteLineId: 'wy-scraper',
            pricingRole: 'single_item',
            feeBindingMode: 'independent',
            requiredWithQuoteLineId: null,
            deviationLevel: 'normal',
            supplierItemName: '刮板部件',
            specText: null,
            quantityRaw: '1',
            quantityNum: '1',
            unit: '项',
            unitPriceDecimal: '6000',
            lineTotalMinor: '600000',
            displayText: '¥6,000',
          },
        ],
      },
    },
  });

  const evaluation = {
    scopeMode: 'custom_items',
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    calcRuleVersion: 'v2.5',
    evaluatedAt: '2026-12-31T10:00:00Z',
    columns: [colXinhai, colWeiye],
    targetItems: [rowHost, rowScraper],
    extraRows: [
      {
        rowKey: 'ver-wy:wy-ctrl',
        proposalVersionId: 'ver-wy',
        quoteLineId: 'wy-ctrl',
        supplierName: '华峰矿机',
        pricingRole: 'separate_fee',
        feeBindingMode: 'independent',
        deviationLevel: 'normal',
        supplierItemName: '浮选电控柜',
        supplierSpecText: null,
        quantityRaw: '1套',
        amountMinor: '8400000',
        displayText: '¥84,000',
        currency: 'CNY',
        minorUnit: 2,
      },
    ],
    combination: {
      isValid: false,
      coveredDemandItemIds: [],
      missingDemandItemIds: [],
      duplicateDemandItemIds: [],
      currencyTotals: [],
      convertedTotalMinor: null,
      convertedCurrency: 'CNY',
      convertedMinorUnit: 2,
      missingExchangeRateCurrencies: [],
      warnings: [],
    },
    warnings: [],
  } as unknown as ComparisonEvaluationResponse;

  const summary = computeProjectBudgetSummary({ evaluation });
  const grp = summary.assemblyGroups['406 浮选机组'];
  assert.equal(grp.completeSupplierCount, 2);
  // 整组两家：华峰 45.6万，恒远 50.0万 -> 最低 45.6万、中位 47.8万、最高 50.0万（绝不是 47.5 + 0.6 = 48.1万！）
  assert.equal(grp.minMinor, '45600000');
  assert.equal(grp.medianMinor, '47800000');
  assert.equal(grp.maxMinor, '50000000');
  assert.equal(summary.totals.budgetMinor, '47800000');

  // 财务勾稽：华峰 表内 45.6万 + 附1表尾 8.4万 === 封面 54.0万！
  const recWy = summary.reconciliations.find((r) => r.supplierId === 'sup-wy')!;
  assert.equal(recWy.tableSubtotalOriginalMinor, '45600000');
  assert.equal(recWy.unallocatedTailOriginalMinor, '8400000');
  assert.equal(recWy.originalCoverMinor, '54000000');
  assert.equal(recWy.tailLines.length, 1);
  assert.equal(summary.totals.tailFeeSupplierCount, 1);
  assert.equal(summary.totals.tailFeeTargetTotalMinor, '8400000');
});

test('已锁定优先 + 未报项预估价占位 + 已询未报/逾期/淘汰精准识别 + 实报入库自动让位', async () => {
  const colA = makeCol({
    supplierId: 'sup-a',
    supplierName: '宏远重工',
    proposalVersionId: 'ver-a',
    coverTotalMinor: '10000000',
    lines: [],
  });
  const colB = makeCol({
    supplierId: 'sup-b',
    supplierName: '圣浦重工',
    proposalVersionId: 'ver-b',
    coverTotalMinor: '14000000',
    lines: [],
  });

  const rowLocked = makeRow({
    projectItemId: 'item-1',
    itemCode: 'P1',
    name: '给料机',
    categoryPath: '破碎',
    cellsByVersionId: {
      'ver-a': {
        inScopeAtQuoteTime: true,
        inCurrentScope: true,
        isAppended: false,
        requirementChangedSinceScope: false,
        status: 'priced_single',
        displayText: '¥100,000',
        rankAmountMinor: '10000000',
        lineTotalMinor: '10000000',
      },
      'ver-b': {
        inScopeAtQuoteTime: true,
        inCurrentScope: true,
        isAppended: false,
        requirementChangedSinceScope: false,
        status: 'priced_single',
        displayText: '¥140,000',
        rankAmountMinor: '14000000',
        lineTotalMinor: '14000000',
      },
    },
  });
  const rowWaiting = makeRow({
    projectItemId: 'item-2',
    itemCode: 'GFJ-411',
    name: '离心鼓风机',
    categoryPath: '浮选',
    cellsByVersionId: {},
  });
  const rowUninvited = makeRow({
    projectItemId: 'item-3',
    itemCode: 'ZNX-P8',
    name: '智能分选机',
    categoryPath: '破碎',
    cellsByVersionId: {},
  });

  const evaluation = {
    scopeMode: 'custom_items',
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    calcRuleVersion: 'v2.5',
    evaluatedAt: '2026-12-31T10:00:00Z',
    columns: [colA, colB],
    targetItems: [rowLocked, rowWaiting, rowUninvited],
    extraRows: [],
    combination: {
      isValid: false,
      coveredDemandItemIds: [],
      missingDemandItemIds: [],
      duplicateDemandItemIds: [],
      currencyTotals: [],
      convertedTotalMinor: null,
      convertedCurrency: 'CNY',
      convertedMinorUnit: 2,
      missingExchangeRateCurrencies: [],
      warnings: [],
    },
    warnings: [],
  } as unknown as ComparisonEvaluationResponse;

  const awards: Award[] = [
    {
      id: 'aw-1',
      invitationId: 'inv-sup-a',
      versionId: 'ver-a',
      eventKey: 'evt-1',
      supplierId: 'sup-a',
      supplier: '宏远重工',
      lockVersion: 1,
      commitment: null,
      released: null,
      reason: null,
      actor: 'u1',
      date: '2026-12-31T08:00:00Z',
      withdrawn: null,
      withdrawnBy: null,
      round: 1,
      version: 1,
      entries: [
        {
          itemId: 'item-1',
          lineId: 'ln-a1',
          revisionId: 'rev-1',
          qty: '1',
          code: 'P1',
          unit: '台',
          amount: '10000000',
          minorUnit: 2,
          currency: 'CNY',
        },
      ],
    },
  ];

  const followItems: Follow[] = [
    {
      invitationId: 'inv-sj',
      projectId: 'p1',
      project: '云岭',
      supplierId: 'sup-sj',
      supplier: '双翼风机',
      eliminated: false,
      scopeId: 'sc-1',
      eventKey: 'ev-fan',
      roundId: 'r-1',
      round: 1,
      title: '首轮',
      status: 'sent_waiting',
      lockVersion: 1,
      due: '2026-12-30',
      locked: false,
      newer: false,
      sent: { 'item-2': 'rev-2' },
      ever: ['item-2'],
      drafts: [],
      quantities: {},
      quoteDraft: false,
      open: [],
      versions: [],
    },
    {
      invitationId: 'inv-zg',
      projectId: 'p1',
      project: '云岭',
      supplierId: 'sup-zg',
      supplier: '长风风机',
      eliminated: true,
      scopeId: 'sc-2',
      eventKey: 'ev-fan',
      roundId: 'r-1',
      round: 1,
      title: '首轮',
      status: 'sent_waiting',
      lockVersion: 1,
      due: '2026-12-30',
      locked: false,
      newer: false,
      sent: { 'item-2': 'rev-2' },
      ever: ['item-2'],
      drafts: [],
      quantities: {},
      quoteDraft: false,
      open: [],
      versions: [],
    },
  ];

  const estimates: ItemBudgetEstimateDto[] = [
    {
      id: 'est-1',
      projectId: 'p1',
      projectItemId: 'item-1',
      estimateMinor: '11000000',
      currency: 'CNY',
      minorUnit: 2,
      note: '原估11万',
      updatedBy: 'u1',
      updatedAt: '2026-12-31T08:00:00Z',
    },
    {
      id: 'est-2',
      projectId: 'p1',
      projectItemId: 'item-2',
      estimateMinor: '52000000',
      currency: 'CNY',
      minorUnit: 2,
      note: '鼓风机市场估价 26万×2',
      updatedBy: 'u1',
      updatedAt: '2026-12-31T08:00:00Z',
    },
  ];

  // 模式 1：默认（锁定优先 + 含估价）
  const s1 = computeProjectBudgetSummary({
    evaluation,
    awards,
    followItems,
    estimates,
    options: { todayShanghai: '2026-12-31' },
  });
  assert.equal(s1.itemsById['item-1'].coverageStatus, 'locked');
  assert.equal(s1.itemsById['item-1'].budgetSource, 'locked');
  assert.equal(s1.itemsById['item-1'].budgetMinor, '10000000'); // 用锁定价 10万（不是市场中位 12万，也不是估价 11万）
  assert.equal(s1.itemsById['item-1'].estimateVarianceMinor, '1000000'); // 市场中位12万 - 原估11万 = +1万
  assert.equal(s1.itemsById['item-1'].isHighSpread, true); // (14-10)/10 = 40% >= 30%

  assert.equal(s1.itemsById['item-2'].coverageStatus, 'invited_waiting');
  assert.equal(s1.itemsById['item-2'].hasOverdueWaiting, true);
  assert.equal(s1.itemsById['item-2'].waitingSuppliers.length, 1);
  assert.equal(s1.itemsById['item-2'].waitingSuppliers[0].supplierName, '双翼风机');
  assert.equal(s1.itemsById['item-2'].eliminatedSuppliers.length, 1);
  assert.equal(s1.itemsById['item-2'].eliminatedSuppliers[0].supplierName, '长风风机');
  assert.equal(s1.itemsById['item-2'].budgetSource, 'estimate');
  assert.equal(s1.itemsById['item-2'].budgetMinor, '52000000');

  assert.equal(s1.itemsById['item-3'].coverageStatus, 'uninvited');
  assert.equal(s1.itemsById['item-3'].budgetMinor, null);

  // 总盘子：锁定 10万 + 鼓风机估价 52万 = 62万；市场中位仅 12万；缺口 1 项（item-3）
  assert.equal(s1.totals.budgetMinor, '62000000');
  assert.equal(s1.totals.marketMedianMinor, '12000000');
  assert.equal(s1.totals.estimateAmountMinor, '52000000');
  assert.equal(s1.totals.lockedAmountMinor, '10000000');
  assert.equal(s1.totals.counts.unpricedGap, 1);

  // 模式 2：切到「纯市场 + 仅实报」
  const s2 = computeProjectBudgetSummary({
    evaluation,
    awards,
    followItems,
    estimates,
    options: { preferLocked: false, includeEstimates: false, todayShanghai: '2026-12-31' },
  });
  assert.equal(s2.itemsById['item-1'].budgetSource, 'median');
  assert.equal(s2.itemsById['item-1'].budgetMinor, '12000000');
  assert.equal(s2.itemsById['item-2'].budgetSource, 'none');
  assert.equal(s2.itemsById['item-2'].budgetMinor, null);
  assert.equal(s2.totals.budgetMinor, '12000000');
  assert.equal(s2.totals.counts.unpricedGap, 2);

  // 验证双页预算 Excel 真实渲染与 ExcelJS 回读公式校验
  const buf = await renderProjectBudgetWorkbook({
    projectCode: 'YL01',
    projectName: '云岭示范选厂',
    displayUnit: 'wan',
    excludeSingleLineMajorDeviation: false,
    preferLocked: true,
    includeEstimates: true,
    evaluation,
    summary: s1,
    supplierContacts: new Map([
      [
        'sup-sj',
        {
          supplierId: 'sup-sj',
          name: '双翼风机',
          capabilities: ['离心鼓风机'],
          contactText: '张伟 13800138000',
        },
      ],
    ]),
  });
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buf as unknown as ArrayBuffer);
  assert.equal(wb.worksheets.length, 2);
  assert.equal(wb.worksheets[0].name, '设备报价预算明细');
  assert.equal(wb.worksheets[1].name, '项目预算汇总简表');
  const ws2 = wb.worksheets[1];
  // 第 5 行引用 Sheet 1 的预算参考列
  const refFormula = ws2.getCell('G5').value as { formula?: string };
  assert.match(refFormula?.formula ?? '', /设备报价预算明细/);
  const sumFormula = ws2.getCell('G8').value as { formula?: string };
  assert.match(sumFormula?.formula ?? '', /=SUM\(G5:G7\)/);
});

test('退出单项排名的真实报价（如他行未归属必配费或单位措辞差异）仍计入覆盖与预算，绝不误判红色未报价', () => {
  const colZn = makeCol({
    supplierId: 'sup-zn',
    supplierName: '天山矿机',
    proposalVersionId: 'ver-zn',
    coverTotalMinor: '8970000',
    lines: [],
  });
  const colXh = makeCol({
    supplierId: 'sup-xh',
    supplierName: '北方矿冶',
    proposalVersionId: 'ver-xh',
    coverTotalMinor: '8500000',
    lines: [],
  });
  const row = makeRow({
    projectItemId: 'item-a2a',
    itemCode: 'QY-LHF-FXJ-A2A',
    name: '充气机械搅拌式浮选机',
    categoryPath: '硫化物浮选',
    cellsByVersionId: {
      'ver-zn': {
        inScopeAtQuoteTime: true,
        inCurrentScope: true,
        isAppended: false,
        requirementChangedSinceScope: false,
        status: 'priced_single',
        displayText: '¥89,700',
        // 模拟 comparison-engine 因他行未归属必配费退出单行排名而未写 rankAmountMinor，但保留了 lineTotalMinor
        lineTotalMinor: '8970000',
        priceExclusionReason: '存在未能归属有效主机的必配费用待核',
      },
      'ver-xh': {
        inScopeAtQuoteTime: true,
        inCurrentScope: true,
        isAppended: false,
        requirementChangedSinceScope: false,
        status: 'priced_single',
        displayText: '¥85,000',
        lineTotalMinor: '8500000',
        riskFlags: [{ code: 'REQUIREMENT_CHANGED', severity: 'yellow', label: '已让重报' }],
      },
    },
  });

  const evaluation = {
    scopeMode: 'custom_items',
    calcRuleVersion: 'v2.5',
    evaluatedAt: '2026-12-31T10:00:00Z',
    columns: [colZn, colXh],
    targetItems: [row],
    extraRows: [],
    combination: {
      status: 'not_evaluated',
      isCombinationValid: false,
      comparisonCurrency: 'CNY',
      minorUnit: 2,
      convertedTotalMinor: null,
      totalsByCurrency: [],
      selectedLineIds: [],
      coveredDemandItemIds: [],
      missingDemandItemIds: [],
      duplicateDemandItemIds: [],
      hasUnknownCostTerms: false,
      warnings: [],
    },
  } as unknown as ComparisonEvaluationResponse;

  const summary = computeProjectBudgetSummary({
    evaluation,
    options: { excludeSingleLineMajorDeviation: true },
  });
  const it = summary.itemsById['item-a2a'];
  assert.equal(it.coverageStatus, 'multi_quoted');
  assert.equal(it.pricedSupplierCount, 2);
  assert.equal(it.minMinor, '8500000');
  assert.equal(it.maxMinor, '8970000');
  assert.equal(it.medianMinor, '8735000');
  // 清单已让重报不应被「剔除有大问题的报价」开关误杀
  assert.equal(it.excludedOfferCount, 0);
  assert.equal(it.hasSingleLineMajorIssue, false);
});
