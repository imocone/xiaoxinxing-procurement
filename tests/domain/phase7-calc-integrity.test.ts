import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import ExcelJS from 'exceljs';
import {
  computeDeltaPercentOneDecimal,
  convertMinorWithRate,
  evaluateComparisonMatrix,
  extractAwardLockLineIds,
  isPositiveDecimal,
  parseOptionalTrimmedString,
  parsePositiveSafeInt,
  parseRequiredString,
  parseStrictBoolean,
  parseUuidArray,
  readCommercialConditionsSafely,
  resolveQuoteLineScope,
  validateAwardDecideInput,
  validateClarificationQuestionsInput,
  validateComparisonColumnsInput,
  validateComparisonSelectedLinesInput,
  validateDocumentLinksInput,
  validateExchangeRatesInput,
  validatePublishProposalBodyStructure,
  validateSaveProposalDraftInput,
  validateSupplierContactsInput,
} from '../../server/domain';
import { verifyManual } from '../../server/domain/quote-integrity';
import { renderComparisonWorkbook } from '../../server/modules/reporting/excel-export.util';
import {
  formatShanghaiDate,
  formatShanghaiDateTime,
  type ComparisonColumnView,
  type DocumentDto,
  type QuoteLineDto,
} from '../../shared/api.interface';
import {
  buildComparisonMatrixFeeDisplayContext,
  countDistinctSuppliers,
  formatComparisonSupplierSummary,
  hasQuotedOfferForRow,
  normalizeLegacyComparisonSnapshot,
  readExchangeRatesSafely,
  resolveComparisonFeeLineDisplayMode,
  resolveComparisonHostDisplayPricing,
  safeReplayLegacyScenarioValid,
  summarizeScopedColumn,
} from '../../shared/quote-coverage';
import {
  computeAwardChoiceTotalMinor,
  evaluateAwardColumnConditions,
  expandPickedWithMandatoryFees,
  hasUnlockableMandatoryFeeForAward,
} from '../../shared/quote-graph';
import {
  buildEffectiveLiveComparisonRequest,
  hasCollapsedAncestor,
} from '../../client/src/pages/workbench/comparison-helpers';
import {
  normalizeDraftCommercialConditionsForRestore,
  normalizeDraftDocumentLinksForRestore,
  normalizeDraftLinesForRestore,
  preserveCommercialConditionsOnRevision,
} from '../../client/src/pages/workbench/quote-origin';
import {
  extractTrailingSourceClause,
  parseExplicitPageNumbers,
  sourceLabel,
  sourceLocation,
} from '../../client/src/features/documents/source-location';
import { getTaskPins } from '../../client/src/pages/workbench/review-tasks';
import type { ReviewTask } from '../../shared/review';

const makeLine = (overrides: Partial<QuoteLineDto>): QuoteLineDto => ({
  id: 'line-1',
  proposalVersionId: 'ver-1',
  lineNo: 1,
  responseType: 'offered',
  pricingRole: 'single_item',
  bundleBreakable: 'unknown',
  includedInQuoteLineId: null,
  supplierItemName: '设备',
  supplierSpecText: null,
  quantityRaw: '1',
  quantityNum: '1',
  unit: '台',
  unitPriceDecimal: null,
  supplierLineTotalMinor: '6400000',
  computedLineTotalMinor: null,
  hasLineCalcDiff: false,
  sourceDocumentId: null,
  sourcePageRef: null,
  techNote: null,
  deviationNote: null,
  conditionNote: null,
  itemLinks: [],
  ...overrides,
});

const makeCol = (overrides: Partial<ComparisonColumnView>): ComparisonColumnView => ({
  invitationId: 'inv-a',
  supplierId: 'sup-a',
  supplierName: 'A厂',
  proposalId: 'prop-a',
  proposalCode: 'S1',
  proposalTitle: '标准方案',
  proposalVersionId: 'ver-a1',
  supplierVersionNo: 1,
  entryRevision: 1,
  hasInternalCorrection: false,
  latestAvailableVersionId: 'ver-a1',
  hasNewerVersion: false,
  basedOnScopeCorrespondenceId: 'scope-1',
  currency: 'CNY',
  minorUnit: 2,
  taxMode: 'tax_included',
  taxRate: '0.13',
  quoteDate: '2026-12-20',
  validUntil: '2027-12-20',
  isExpired: false,
  coverTotalMinor: '9600000',
  completeness: {
    hasQuoteDoc: true,
    hasTechAgreementDoc: true,
    missingPurposes: [],
    label: '齐套',
    isComplete: true,
  },
  latestTechVerdict: 'acceptable',
  lines: [],
  scopeItemIdsAtQuoteTime: [],
  currentScopeItemIds: [],
  appendedItemIds: [],
  ...overrides,
});

const itemA1 = {
  projectItemId: 'item-a1',
  parentId: null,
  itemCode: 'A1',
  itemKind: 'demand' as const,
  name: '颚式破碎机',
  quantityRaw: '1',
  quantityNum: '1',
  unit: '台',
  categoryPath: null,
  packageName: null,
  currentRevisionId: 'rev-a1',
  currentRevisionNo: 1,
};

const itemB2 = {
  projectItemId: 'item-b2',
  parentId: null,
  itemCode: 'B2',
  itemKind: 'demand' as const,
  name: '振动给料机',
  quantityRaw: '1',
  quantityNum: '1',
  unit: '台',
  categoryPath: null,
  packageName: null,
  currentRevisionId: 'rev-b2',
  currentRevisionNo: 1,
};

test('P0-1: 范围外所选设备不得计入组合总额，且 Excel 汇总与明细台账严格一致', async () => {
  const lineA1 = makeLine({
    id: 'la1',
    proposalVersionId: 'ver-a1',
    lineNo: 1,
    supplierItemName: '颚破A1',
    supplierLineTotalMinor: '6400000', // 64,000 元（范围内）
    itemLinks: [
      {
        id: 'lk1',
        quoteLineId: 'la1',
        projectItemId: 'item-a1',
        itemCode: 'A1',
        coverageRole: 'supply_primary',
        offeredQtyRaw: '1',
        offeredQtyNum: '1',
        offeredUnit: '台',
      },
    ],
  });
  const lineB2 = makeLine({
    id: 'lb2',
    proposalVersionId: 'ver-a1',
    lineNo: 2,
    supplierItemName: '给料机B2',
    supplierLineTotalMinor: '3200000', // 32,000 元（范围外）
    itemLinks: [
      {
        id: 'lk2',
        quoteLineId: 'lb2',
        projectItemId: 'item-b2',
        itemCode: 'B2',
        coverageRole: 'supply_primary',
        offeredQtyRaw: '1',
        offeredQtyNum: '1',
        offeredUnit: '台',
      },
    ],
  });
  const colA = makeCol({ lines: [lineA1, lineB2] });

  const res = evaluateComparisonMatrix({
    scopeMode: 'custom_items',
    targetItems: [itemA1],
    columns: [colA],
    columnMetaByVersionId: {
      'ver-a1': {
        scopeRevisionByItemId: { 'item-a1': 'rev-a1', 'item-b2': 'rev-b2' },
        currentScopeItemIds: ['item-a1', 'item-b2'],
        appendedItemIds: [],
        commercialConditions: [],
        commercialTerms: { freight: '含', installation: '含' },
      },
    },
    selectedLines: [{ quoteLineId: 'la1' }, { quoteLineId: 'lb2' }],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [],
  });

  // 范围外 B2 必须阻断组合成立，且不得把 32,000 元混入组合总额（必须等于 64,000 元）
  assert.equal(res.combination.isCombinationValid, false);
  assert.equal(res.combination.convertedTotalMinor, '6400000');
  assert.ok(
    res.combination.warnings.some((w) => w.code === 'OUT_OF_SCOPE_SELECTION' && w.severity === 'error'),
  );

  // 回读 Excel：Sheet 1 汇总与 Sheet 2 明细金额严格对齐，且标明未成立
  const buf = await renderComparisonWorkbook('筛选测试', res, { isLive: true, ledgerScope: 'selection' });
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buf as unknown as ArrayBuffer);
  const sheet1Text = JSON.stringify(wb.worksheets[0].getSheetValues());
  assert.match(sheet1Text, /采购组合状态：未成立/);
  assert.match(sheet1Text, /已选组合金额：64000\.00 CNY/);
  assert.doesNotMatch(sheet1Text, /已选组合金额：96000/);

  const ledger = wb.worksheets[1];
  assert.equal(ledger.rowCount, 2); // 1 header + 1 row (A1 only)
  assert.equal(ledger.getCell('K2').value, 64000);

  // 模拟网页先勾选 A1+B2 再搜索 A1：网页组合、导出与冻结共用 buildEffectiveLiveComparisonRequest，三者请求严格一致
  const sharedPlan = buildEffectiveLiveComparisonRequest({
    hasClientFilter: true,
    filteredDemandItemIds: ['item-a1'],
    effectiveScopeMode: 'selected_union',
    columns: [{ proposalId: 'prop-a', proposalVersionId: 'ver-a1' }],
    selectedLines: [{ quoteLineId: 'la1' }, { quoteLineId: 'lb2' }],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [],
  });
  assert.equal(sharedPlan.allowed, true);
  assert.equal(sharedPlan.request.scopeMode, 'custom_items');
  assert.deepEqual(sharedPlan.request.customItemIds, ['item-a1']);
  assert.equal(
    buildEffectiveLiveComparisonRequest({
      hasClientFilter: true,
      filteredDemandItemIds: [],
      effectiveScopeMode: 'selected_union',
      columns: [{ proposalId: 'prop-a', proposalVersionId: 'ver-a1' }],
      selectedLines: [{ quoteLineId: 'la1' }],
      comparisonCurrency: 'CNY',
      minorUnit: 2,
      exchangeRates: [],
    }).allowed,
    false,
  );
});

test('P0-2b: 跨范围已含子项与必配费由计算引擎与 Excel 共用 resolveQuoteLineScope，消除台账缺口', async () => {
  // 反例 A：A1 主机（64,000）含 B2（included_in_line），只筛 B2，勾选 A1 主机 -> Sheet 1 与 Sheet 2 均含 64,000
  const hostA1 = makeLine({
    id: 'la1',
    proposalVersionId: 'ver-a1',
    lineNo: 1,
    supplierItemName: 'A1主机(含B2)',
    supplierLineTotalMinor: '6400000',
    itemLinks: [
      { id: 'lk1', quoteLineId: 'la1', projectItemId: 'item-a1', itemCode: 'A1', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' },
    ],
  });
  const childB2 = makeLine({
    id: 'lb2-inc',
    proposalVersionId: 'ver-a1',
    lineNo: 2,
    pricingRole: 'included_in_line',
    includedInQuoteLineId: 'la1',
    supplierItemName: 'B2配套给料机',
    supplierLineTotalMinor: null,
    itemLinks: [
      { id: 'lk2', quoteLineId: 'lb2-inc', projectItemId: 'item-b2', itemCode: 'B2', coverageRole: 'supply_included', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' },
    ],
  });
  const colInc = makeCol({ lines: [hostA1, childB2], coverTotalMinor: '6400000' });
  const resA = evaluateComparisonMatrix({
    scopeMode: 'custom_items',
    targetItems: [itemB2],
    columns: [colInc],
    columnMetaByVersionId: {
      'ver-a1': {
        scopeRevisionByItemId: { 'item-a1': 'rev-a1', 'item-b2': 'rev-b2' },
        currentScopeItemIds: ['item-a1', 'item-b2'],
        appendedItemIds: [],
        commercialConditions: [],
        commercialTerms: { freight: '含', installation: '含' },
      },
    },
    selectedLines: [{ quoteLineId: 'la1' }],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [],
  });
  assert.equal(resA.combination.convertedTotalMinor, '6400000');
  const wbA = new ExcelJS.Workbook();
  await wbA.xlsx.load(
    (await renderComparisonWorkbook('反例A', resA, { isLive: true, ledgerScope: 'selection' })) as unknown as ArrayBuffer,
  );
  const ledgerA = wbA.worksheets[1];
  const amountsA = ledgerA
    .getRows(2, ledgerA.rowCount - 1)!
    .map((r) => Number(r.getCell(11).value || 0));
  assert.equal(amountsA.reduce((a, b) => a + b, 0), 64000);

  // 反例 B：A1 主机（64,000）绑定必配费（6,000，费用另关联范围外 B2），只筛 A1 -> Sheet 1=70,000，Sheet 2=64,000+6,000=70,000
  const hostOnly = makeLine({
    id: 'la1-b',
    proposalVersionId: 'ver-a1',
    lineNo: 1,
    supplierItemName: 'A1主机',
    supplierLineTotalMinor: '6400000',
    itemLinks: [
      { id: 'lk1b', quoteLineId: 'la1-b', projectItemId: 'item-a1', itemCode: 'A1', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' },
    ],
  });
  const boundFee = makeLine({
    id: 'lfee-b',
    proposalVersionId: 'ver-a1',
    lineNo: 2,
    pricingRole: 'separate_fee',
    feeBindingMode: 'mandatory',
    requiredWithQuoteLineId: 'la1-b',
    supplierItemName: '必配安装费',
    supplierLineTotalMinor: '600000',
    itemLinks: [
      { id: 'lkfb', quoteLineId: 'lfee-b', projectItemId: 'item-b2', itemCode: 'B2', coverageRole: 'info_reference', offeredQtyRaw: null, offeredQtyNum: null, offeredUnit: null },
    ],
  });
  const scopeFee = resolveQuoteLineScope(
    boundFee,
    [hostOnly, boundFee],
    new Set(['item-a1']),
    new Set(['A1']),
  );
  assert.equal(scopeFee.hitsScope, true);
  assert.equal(scopeFee.spansScope, true);

  const colFee = makeCol({ lines: [hostOnly, boundFee], coverTotalMinor: '7000000' });
  const resB = evaluateComparisonMatrix({
    scopeMode: 'custom_items',
    targetItems: [itemA1],
    columns: [colFee],
    columnMetaByVersionId: {
      'ver-a1': {
        scopeRevisionByItemId: { 'item-a1': 'rev-a1', 'item-b2': 'rev-b2' },
        currentScopeItemIds: ['item-a1', 'item-b2'],
        appendedItemIds: [],
        commercialConditions: [],
        commercialTerms: { freight: '含', installation: '含' },
      },
    },
    selectedLines: [{ quoteLineId: 'la1-b' }, { quoteLineId: 'lfee-b' }],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [],
  });
  assert.equal(resB.combination.convertedTotalMinor, '7000000');
  const wbB = new ExcelJS.Workbook();
  await wbB.xlsx.load(
    (await renderComparisonWorkbook('反例B', resB, { isLive: true, ledgerScope: 'selection' })) as unknown as ArrayBuffer,
  );
  const ledgerB = wbB.worksheets[1];
  const amountsB = ledgerB
    .getRows(2, ledgerB.rowCount - 1)!
    .map((r) => Number(r.getCell(11).value || 0));
  assert.equal(amountsB.reduce((a, b) => a + b, 0), 70000);

  // 反例 C（Round 2 P0-1）：A1 主机（64,000）含 B2（included_in_line）+ 强制绑定 A1 的安装费（6,000），只筛 B2 -> 范围经主机传递至必配费，组合 70,000 成立且 Excel 两表皆 70,000
  const feeForIncHost = makeLine({
    id: 'lfee-inc',
    proposalVersionId: 'ver-a1',
    lineNo: 3,
    pricingRole: 'separate_fee',
    feeBindingMode: 'mandatory',
    requiredWithQuoteLineId: 'la1',
    supplierItemName: '强制安装费',
    supplierLineTotalMinor: '600000',
    itemLinks: [],
  });
  const colIncFee = makeCol({ lines: [hostA1, childB2, feeForIncHost], coverTotalMinor: '7000000' });
  const resC = evaluateComparisonMatrix({
    scopeMode: 'custom_items',
    targetItems: [itemB2],
    columns: [colIncFee],
    columnMetaByVersionId: {
      'ver-a1': {
        scopeRevisionByItemId: { 'item-a1': 'rev-a1', 'item-b2': 'rev-b2' },
        currentScopeItemIds: ['item-a1', 'item-b2'],
        appendedItemIds: [],
        commercialConditions: [],
        commercialTerms: { freight: '含', installation: '含' },
      },
    },
    selectedLines: [{ quoteLineId: 'la1' }],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [],
  });
  assert.equal(resC.combination.isCombinationValid, true);
  assert.equal(resC.combination.convertedTotalMinor, '7000000');
  const wbC = new ExcelJS.Workbook();
  await wbC.xlsx.load(
    (await renderComparisonWorkbook('反例C', resC, { isLive: true, ledgerScope: 'selection' })) as unknown as ArrayBuffer,
  );
  const ledgerC = wbC.worksheets[1];
  const amountsC = ledgerC
    .getRows(2, ledgerC.rowCount - 1)!
    .map((r) => Number(r.getCell(11).value || 0));
  assert.equal(amountsC.reduce((a, b) => a + b, 0), 70000);

  // 反例 D（Round 2 P0-2）：A1 主机（64,000）下属 included_in_line 对 B2 仅标 partial_component + B2 独立报 32,000，只筛 B2 勾选 A1+B2 -> 绝不可判定 96,000 成立！
  const partialChildB2 = makeLine({
    id: 'lb2-part',
    proposalVersionId: 'ver-a1',
    lineNo: 2,
    pricingRole: 'included_in_line',
    includedInQuoteLineId: 'la1',
    supplierItemName: 'B2部分构成',
    supplierLineTotalMinor: null,
    itemLinks: [
      { id: 'lk2p', quoteLineId: 'lb2-part', projectItemId: 'item-b2', itemCode: 'B2', coverageRole: 'partial_component', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' },
    ],
  });
  const standaloneB2 = makeLine({
    id: 'lb2-own',
    proposalVersionId: 'ver-a1',
    lineNo: 3,
    supplierItemName: 'B2完整单报',
    supplierLineTotalMinor: '3200000',
    itemLinks: [
      { id: 'lk2o', quoteLineId: 'lb2-own', projectItemId: 'item-b2', itemCode: 'B2', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' },
    ],
  });
  const colPartial = makeCol({ lines: [hostA1, partialChildB2, standaloneB2], coverTotalMinor: '9600000' });
  const resD = evaluateComparisonMatrix({
    scopeMode: 'custom_items',
    targetItems: [itemB2],
    columns: [colPartial],
    columnMetaByVersionId: {
      'ver-a1': {
        scopeRevisionByItemId: { 'item-a1': 'rev-a1', 'item-b2': 'rev-b2' },
        currentScopeItemIds: ['item-a1', 'item-b2'],
        appendedItemIds: [],
        commercialConditions: [],
        commercialTerms: { freight: '含', installation: '含' },
      },
    },
    selectedLines: [{ quoteLineId: 'la1' }, { quoteLineId: 'lb2-own' }],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [],
  });
  assert.equal(resD.combination.isCombinationValid, false);
  assert.equal(resD.combination.convertedTotalMinor, '3200000');
  assert.ok(resD.combination.warnings.some((w) => w.code === 'OUT_OF_SCOPE_SELECTION'));

  // 即使范围包含 [A1, B2]，下属 included_in_line 对 B2 标 partial_component 也必须阻断组合成立
  const resDBoth = evaluateComparisonMatrix({
    scopeMode: 'custom_items',
    targetItems: [itemA1, itemB2],
    columns: [colPartial],
    columnMetaByVersionId: {
      'ver-a1': {
        scopeRevisionByItemId: { 'item-a1': 'rev-a1', 'item-b2': 'rev-b2' },
        currentScopeItemIds: ['item-a1', 'item-b2'],
        appendedItemIds: [],
        commercialConditions: [],
        commercialTerms: { freight: '含', installation: '含' },
      },
    },
    selectedLines: [{ quoteLineId: 'la1' }, { quoteLineId: 'lb2-own' }],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [],
  });
  assert.equal(resDBoth.combination.isCombinationValid, false);
  assert.ok(resDBoth.combination.warnings.some((w) => w.code === 'PARTIAL_OR_QTY_MISMATCH'));

  // 反例 E（Round 3 P0-1）：主机 A1 仅为 partial_component，其 included_in_line 子项 B2 为 supply_included，仅筛 B2（及 A1 作为 contextOnly 祖先）均须阻断组合成立！
  const lineA1Partial = makeLine({
    id: 'la1-part',
    proposalVersionId: 'ver-e',
    lineNo: 1,
    supplierItemName: 'A1主机(部分构成)',
    supplierLineTotalMinor: '6400000',
    itemLinks: [
      { id: 'lke1', quoteLineId: 'la1-part', projectItemId: 'item-a1', itemCode: 'A1', coverageRole: 'partial_component', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' },
    ],
  });
  const lineB2IncOnPartial = makeLine({
    id: 'lb2-on-part',
    proposalVersionId: 'ver-e',
    lineNo: 2,
    pricingRole: 'included_in_line',
    includedInQuoteLineId: 'la1-part',
    supplierItemName: 'B2给料机(已含)',
    supplierLineTotalMinor: null,
    itemLinks: [
      { id: 'lke2', quoteLineId: 'lb2-on-part', projectItemId: 'item-b2', itemCode: 'B2', coverageRole: 'supply_included', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' },
    ],
  });
  const feeOnPartial = makeLine({
    id: 'lfee-e',
    proposalVersionId: 'ver-e',
    lineNo: 3,
    pricingRole: 'separate_fee',
    feeBindingMode: 'mandatory',
    requiredWithQuoteLineId: 'la1-part',
    supplierItemName: '必配安装费',
    supplierLineTotalMinor: '600000',
    itemLinks: [
      { id: 'lke3', quoteLineId: 'lfee-e', projectItemId: 'item-a1', itemCode: 'A1', coverageRole: 'info_reference', offeredQtyRaw: null, offeredQtyNum: null, offeredUnit: null },
    ],
  });
  const colE = makeCol({
    proposalVersionId: 'ver-e',
    latestAvailableVersionId: 'ver-e',
    coverTotalMinor: '7000000',
    lines: [lineA1Partial, lineB2IncOnPartial, feeOnPartial],
  });
  const metaE = {
    'ver-e': {
      scopeRevisionByItemId: { 'item-a1': 'rev-a1', 'item-b2': 'rev-b2' },
      currentScopeItemIds: ['item-a1', 'item-b2'],
      appendedItemIds: [],
      commercialConditions: [],
      commercialTerms: { freight: '含', installation: '含' },
    },
  };
  for (const targetList of [[itemB2], [{ ...itemA1, contextOnly: true }, itemB2]]) {
    const resE = evaluateComparisonMatrix({
      scopeMode: 'custom_items',
      targetItems: targetList,
      columns: [colE],
      columnMetaByVersionId: metaE,
      selectedLines: [{ quoteLineId: 'la1-part' }],
      comparisonCurrency: 'CNY',
      minorUnit: 2,
      exchangeRates: [],
    });
    assert.equal(resE.combination.isCombinationValid, false);
    assert.ok(resE.combination.warnings.some((w) => w.code === 'PARTIAL_OR_QTY_MISMATCH'));
  }

  // 反例 F（Round 3 P0-2）：甲厂主机 A1(64,000) 含部分构成 B2，乙厂主机 A1(80,000) 含完整供货 B2 -> 甲厂不可参评且绝不可被评为 A1 最低价！
  const colF1 = makeCol({
    invitationId: 'inv-f1',
    supplierId: 'sup-f1',
    supplierName: '甲厂',
    proposalId: 'prop-f1',
    proposalVersionId: 'ver-f1',
    latestAvailableVersionId: 'ver-f1',
    coverTotalMinor: '6400000',
    lines: [
      makeLine({
        id: 'lf1-a1',
        proposalVersionId: 'ver-f1',
        lineNo: 1,
        supplierItemName: 'A1主机',
        supplierLineTotalMinor: '6400000',
        itemLinks: [{ id: 'lkf1', quoteLineId: 'lf1-a1', projectItemId: 'item-a1', itemCode: 'A1', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }],
      }),
      makeLine({
        id: 'lf1-b2',
        proposalVersionId: 'ver-f1',
        lineNo: 2,
        pricingRole: 'included_in_line',
        includedInQuoteLineId: 'lf1-a1',
        supplierItemName: 'B2部分构成',
        supplierLineTotalMinor: null,
        itemLinks: [{ id: 'lkf2', quoteLineId: 'lf1-b2', projectItemId: 'item-b2', itemCode: 'B2', coverageRole: 'partial_component', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }],
      }),
    ],
  });
  const colF2 = makeCol({
    invitationId: 'inv-f2',
    supplierId: 'sup-f2',
    supplierName: '乙厂',
    proposalId: 'prop-f2',
    proposalVersionId: 'ver-f2',
    latestAvailableVersionId: 'ver-f2',
    coverTotalMinor: '8000000',
    lines: [
      makeLine({
        id: 'lf2-a1',
        proposalVersionId: 'ver-f2',
        lineNo: 1,
        supplierItemName: 'A1主机',
        supplierLineTotalMinor: '8000000',
        itemLinks: [{ id: 'lkf3', quoteLineId: 'lf2-a1', projectItemId: 'item-a1', itemCode: 'A1', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }],
      }),
      makeLine({
        id: 'lf2-b2',
        proposalVersionId: 'ver-f2',
        lineNo: 2,
        pricingRole: 'included_in_line',
        includedInQuoteLineId: 'lf2-a1',
        supplierItemName: 'B2完整供货',
        supplierLineTotalMinor: null,
        itemLinks: [{ id: 'lkf4', quoteLineId: 'lf2-b2', projectItemId: 'item-b2', itemCode: 'B2', coverageRole: 'supply_included', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }],
      }),
    ],
  });
  const resF = evaluateComparisonMatrix({
    scopeMode: 'custom_items',
    targetItems: [itemA1, itemB2],
    columns: [colF1, colF2],
    columnMetaByVersionId: {
      'ver-f1': {
        scopeRevisionByItemId: { 'item-a1': 'rev-a1', 'item-b2': 'rev-b2' },
        currentScopeItemIds: ['item-a1', 'item-b2'],
        appendedItemIds: [],
        commercialConditions: [],
        commercialTerms: { freight: '含', installation: '含' },
      },
      'ver-f2': {
        scopeRevisionByItemId: { 'item-a1': 'rev-a1', 'item-b2': 'rev-b2' },
        currentScopeItemIds: ['item-a1', 'item-b2'],
        appendedItemIds: [],
        commercialConditions: [],
        commercialTerms: { freight: '含', installation: '含' },
      },
    },
    selectedLines: [],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [],
  });
  const rowFA1 = resF.targetItems.find((r) => r.projectItemId === 'item-a1')!;
  assert.equal(rowFA1.cellsByVersionId['ver-f1'].rankAmountMinor, '6400000');
  assert.ok(
    rowFA1.cellsByVersionId['ver-f1'].riskFlags?.some((f) => f.code === 'INCLUDED_CHILD_ISSUE'),
    'v2.5 所含配套未纳入核对时保留排名并挂风险牌与组合/定标阻断',
  );
  assert.ok(
    rowFA1.cellsByVersionId['ver-f1'].awardBlockers?.includes('所含配套仅部分供货，口径待核'),
  );

  // 反例 G（Round 3 P0-3）：通过相同设备 itemLinks 关联的必配费（无 requiredWithQuoteLineId / 无 parentLineNo），仅筛 B2 时范围传递至必配费且组合/Excel 两表均 70,000
  const feeBySharedItem = makeLine({
    id: 'lfee-shared-item',
    proposalVersionId: 'ver-g',
    lineNo: 3,
    pricingRole: 'separate_fee',
    feeBindingMode: 'mandatory',
    requiredWithQuoteLineId: null,
    supplierItemName: '同设备必配安装费',
    supplierLineTotalMinor: '600000',
    itemLinks: [
      { id: 'lkg3', quoteLineId: 'lfee-shared-item', projectItemId: 'item-a1', itemCode: 'A1', coverageRole: 'info_reference', offeredQtyRaw: null, offeredQtyNum: null, offeredUnit: null },
    ],
  });
  const colG = makeCol({
    proposalVersionId: 'ver-g',
    latestAvailableVersionId: 'ver-g',
    coverTotalMinor: '7000000',
    lines: [
      { ...hostA1, proposalVersionId: 'ver-g' },
      { ...childB2, proposalVersionId: 'ver-g' },
      feeBySharedItem,
    ],
  });
  const resG = evaluateComparisonMatrix({
    scopeMode: 'custom_items',
    targetItems: [itemB2],
    columns: [colG],
    columnMetaByVersionId: {
      'ver-g': {
        scopeRevisionByItemId: { 'item-a1': 'rev-a1', 'item-b2': 'rev-b2' },
        currentScopeItemIds: ['item-a1', 'item-b2'],
        appendedItemIds: [],
        commercialConditions: [],
        commercialTerms: { freight: '含', installation: '含' },
      },
    },
    selectedLines: [{ quoteLineId: 'la1' }, { quoteLineId: 'lfee-shared-item' }],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [],
  });
  assert.equal(resG.combination.isCombinationValid, true);
  assert.equal(resG.combination.convertedTotalMinor, '7000000');
  assert.ok(!resG.combination.warnings.some((w) => w.code === 'MISSING_MANDATORY_FEE' || w.code === 'OUT_OF_SCOPE_SELECTION'));
  const wbG = new ExcelJS.Workbook();
  await wbG.xlsx.load(
    (await renderComparisonWorkbook('反例G-同设备关联必配费', resG, { isLive: true, ledgerScope: 'selection' })) as unknown as ArrayBuffer,
  );
  const gSheet1 = wbG.worksheets[0];
  let gSheet1Text = '';
  gSheet1.eachRow((r) => { gSheet1Text += r.values.toString() + '\n'; });
  assert.match(gSheet1Text, /70000/);
  const gSheet2 = wbG.worksheets[1];
  let gSheet2Text = '';
  gSheet2.eachRow((r) => { gSheet2Text += r.values.toString() + '\n'; });
  assert.match(gSheet2Text, /同设备必配安装费/);
  assert.match(gSheet2Text, /64000/);
  assert.match(gSheet2Text, /6000/);

  // 反例 H（Round 4 P0-1）：免费设备（free_of_charge 0元）附带 6,000 必配安装费 -> 绝不可 0 元组合成立！
  const freeA1 = makeLine({
    id: 'la1-free',
    proposalVersionId: 'ver-h',
    lineNo: 1,
    pricingRole: 'free_of_charge',
    supplierItemName: 'A1免费设备',
    supplierLineTotalMinor: '0',
    itemLinks: [
      { id: 'lkh1', quoteLineId: 'la1-free', projectItemId: 'item-a1', itemCode: 'A1', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' },
    ],
  });
  const mandatoryFeeSharedA1 = makeLine({
    id: 'lfee-h-shared',
    proposalVersionId: 'ver-h',
    lineNo: 2,
    pricingRole: 'separate_fee',
    feeBindingMode: 'mandatory',
    requiredWithQuoteLineId: null,
    supplierItemName: '强制安装费',
    supplierLineTotalMinor: '600000',
    itemLinks: [
      { id: 'lkh2', quoteLineId: 'lfee-h-shared', projectItemId: 'item-a1', itemCode: 'A1', coverageRole: 'info_reference', offeredQtyRaw: null, offeredQtyNum: null, offeredUnit: null },
    ],
  });
  const colH = makeCol({
    proposalVersionId: 'ver-h',
    latestAvailableVersionId: 'ver-h',
    coverTotalMinor: '600000',
    lines: [freeA1, mandatoryFeeSharedA1],
  });
  const metaH = {
    'ver-h': {
      scopeRevisionByItemId: { 'item-a1': 'rev-a1' },
      currentScopeItemIds: ['item-a1'],
      appendedItemIds: [],
      commercialConditions: [],
      commercialTerms: { freight: '含', installation: '含' },
    },
  };
  // 只勾免费设备（未勾安装费）-> 必须阻断并报 MISSING_MANDATORY_FEE，绝不 0 元成立
  const resHMissing = evaluateComparisonMatrix({
    scopeMode: 'custom_items',
    targetItems: [itemA1],
    columns: [colH],
    columnMetaByVersionId: metaH,
    selectedLines: [{ quoteLineId: 'la1-free' }],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [],
  });
  assert.equal(resHMissing.combination.isCombinationValid, false);
  assert.ok(resHMissing.combination.warnings.some((w) => w.code === 'MISSING_MANDATORY_FEE'));
  // 同勾免费设备 + 安装费 -> 6,000 成立
  const resHBoth = evaluateComparisonMatrix({
    scopeMode: 'custom_items',
    targetItems: [itemA1],
    columns: [colH],
    columnMetaByVersionId: metaH,
    selectedLines: [{ quoteLineId: 'la1-free' }, { quoteLineId: 'lfee-h-shared' }],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [],
  });
  assert.equal(resHBoth.combination.isCombinationValid, true);
  assert.equal(resHBoth.combination.convertedTotalMinor, '600000');
  // 显式 requiredWithQuoteLineId 且无独立 itemLinks 的必配费 -> 勾免费主机时自动带入 6,000
  const colHAuto = makeCol({
    proposalVersionId: 'ver-h',
    latestAvailableVersionId: 'ver-h',
    coverTotalMinor: '600000',
    lines: [
      freeA1,
      { ...mandatoryFeeSharedA1, id: 'lfee-h-auto', requiredWithQuoteLineId: 'la1-free', itemLinks: [] },
    ],
  });
  const resHAuto = evaluateComparisonMatrix({
    scopeMode: 'custom_items',
    targetItems: [itemA1],
    columns: [colHAuto],
    columnMetaByVersionId: metaH,
    selectedLines: [{ quoteLineId: 'la1-free' }],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [],
  });
  assert.equal(resHAuto.combination.isCombinationValid, true);
  assert.equal(resHAuto.combination.convertedTotalMinor, '600000');

  // 反例 I（Round 4 P0-2）：已含独立设备数量不足（需求2台只含1台）或存在重大偏差，主机绝不可评为最低价！
  const itemB2Qty2 = { ...itemB2, quantityRaw: '2台', quantityNum: '2' };
  const makeVendorWithIncludedB2 = (
    supId: string,
    verId: string,
    hostMinor: string,
    b2Qty: string,
    b2Dev: 'normal' | 'major_deviation' = 'normal',
  ) =>
    makeCol({
      invitationId: `inv-${supId}`,
      supplierId: supId,
      supplierName: supId,
      proposalId: `prop-${supId}`,
      proposalVersionId: verId,
      latestAvailableVersionId: verId,
      coverTotalMinor: hostMinor,
      lines: [
        makeLine({
          id: `l-${verId}-a1`,
          proposalVersionId: verId,
          lineNo: 1,
          supplierItemName: 'A1主机',
          supplierLineTotalMinor: hostMinor,
          itemLinks: [{ id: `lk-${verId}-a1`, quoteLineId: `l-${verId}-a1`, projectItemId: 'item-a1', itemCode: 'A1', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }],
        }),
        makeLine({
          id: `l-${verId}-b2`,
          proposalVersionId: verId,
          lineNo: 2,
          pricingRole: 'included_in_line',
          includedInQuoteLineId: `l-${verId}-a1`,
          supplierItemName: '已含B2',
          quantityRaw: `${b2Qty}台`,
          quantityNum: b2Qty,
          unit: '台',
          deviationLevel: b2Dev,
          supplierLineTotalMinor: null,
          itemLinks: [{ id: `lk-${verId}-b2`, quoteLineId: `l-${verId}-b2`, projectItemId: 'item-b2', itemCode: 'B2', coverageRole: 'supply_included', offeredQtyRaw: b2Qty, offeredQtyNum: b2Qty, offeredUnit: '台' }],
        }),
      ],
    });
  const metaI = {
    'ver-i1': { scopeRevisionByItemId: { 'item-a1': 'rev-a1', 'item-b2': 'rev-b2' }, currentScopeItemIds: ['item-a1', 'item-b2'], appendedItemIds: [], commercialConditions: [], commercialTerms: { freight: '含', installation: '含' } },
    'ver-i2': { scopeRevisionByItemId: { 'item-a1': 'rev-a1', 'item-b2': 'rev-b2' }, currentScopeItemIds: ['item-a1', 'item-b2'], appendedItemIds: [], commercialConditions: [], commercialTerms: { freight: '含', installation: '含' } },
  };
  // 变体 1：甲厂含 B2 仅 1 台，乙厂含 2 台（含 B2 在范围 & 仅筛 A1 两种情况均不得评最低）
  for (const targets of [[itemA1, itemB2Qty2], [itemA1]]) {
    const resIQty = evaluateComparisonMatrix({
      scopeMode: 'custom_items',
      targetItems: targets,
      columns: [
        makeVendorWithIncludedB2('sup-i1', 'ver-i1', '6400000', '1'),
        makeVendorWithIncludedB2('sup-i2', 'ver-i2', '8000000', '2'),
      ],
      columnMetaByVersionId: metaI,
      selectedLines: [],
      comparisonCurrency: 'CNY',
      minorUnit: 2,
      exchangeRates: [],
    });
    const rowIA1 = resIQty.targetItems.find((r) => r.projectItemId === 'item-a1')!;
    assert.ok(
      rowIA1.cellsByVersionId['ver-i1'].riskFlags?.some((f) => f.code === 'INCLUDED_CHILD_ISSUE'),
      'v2.5 所含子项少报时保留排名并挂风险牌与定标阻断',
    );
    assert.ok(rowIA1.cellsByVersionId['ver-i1'].awardBlockers?.some((b) => b.includes('所含配套')));
  }
  // 变体 2：甲厂含 B2 数量满 2 台但有 major_deviation -> v2.5 保留排名并挂风险牌与定标阻断
  const resIDev = evaluateComparisonMatrix({
    scopeMode: 'custom_items',
    targetItems: [itemA1, itemB2Qty2],
    columns: [
      makeVendorWithIncludedB2('sup-i1', 'ver-i1', '6400000', '2', 'major_deviation'),
      makeVendorWithIncludedB2('sup-i2', 'ver-i2', '8000000', '2', 'normal'),
    ],
    columnMetaByVersionId: metaI,
    selectedLines: [],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [],
  });
  const rowIDevA1 = resIDev.targetItems.find((r) => r.projectItemId === 'item-a1')!;
  assert.ok(rowIDevA1.cellsByVersionId['ver-i1'].riskFlags?.some((f) => f.code === 'INCLUDED_CHILD_ISSUE'));
  assert.ok(rowIDevA1.cellsByVersionId['ver-i1'].awardBlockers?.includes('所含配套存在偏差或待澄清'));

  // 反例 J（Round 4 P0-3）：三层已含链 A1 -> B2 -> C3 + A1 必配费 6,000，范围/覆盖/最低价四处统一递归！
  const itemC3 = {
    projectItemId: 'item-c3',
    itemCode: 'C3',
    name: '电控箱',
    itemKind: 'demand' as const,
    parentId: null,
    categoryPath: '碎矿',
    modelSpec: null,
    quantityRaw: '1台',
    quantityNum: '1',
    unit: '台',
    currentRevisionId: 'rev-c3',
    currentRevisionNo: 1,
  };
  const colJValid = makeCol({
    invitationId: 'inv-j1',
    supplierId: 'sup-j1',
    supplierName: '甲厂',
    proposalId: 'prop-j1',
    proposalVersionId: 'ver-j1',
    latestAvailableVersionId: 'ver-j1',
    coverTotalMinor: '7000000',
    lines: [
      makeLine({ id: 'lj-a1', proposalVersionId: 'ver-j1', lineNo: 1, supplierItemName: 'A1主机', supplierLineTotalMinor: '6400000', itemLinks: [{ id: 'lkj1', quoteLineId: 'lj-a1', projectItemId: 'item-a1', itemCode: 'A1', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }] }),
      makeLine({ id: 'lj-b2', proposalVersionId: 'ver-j1', lineNo: 2, pricingRole: 'included_in_line', includedInQuoteLineId: 'lj-a1', supplierItemName: 'B2配套', supplierLineTotalMinor: null, itemLinks: [{ id: 'lkj2', quoteLineId: 'lj-b2', projectItemId: 'item-b2', itemCode: 'B2', coverageRole: 'supply_included', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }] }),
      makeLine({ id: 'lj-c3', proposalVersionId: 'ver-j1', lineNo: 3, pricingRole: 'included_in_line', includedInQuoteLineId: 'lj-b2', supplierItemName: 'C3电控箱', supplierLineTotalMinor: null, itemLinks: [{ id: 'lkj3', quoteLineId: 'lj-c3', projectItemId: 'item-c3', itemCode: 'C3', coverageRole: 'supply_included', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }] }),
      makeLine({ id: 'lj-fee', proposalVersionId: 'ver-j1', lineNo: 4, pricingRole: 'separate_fee', feeBindingMode: 'mandatory', requiredWithQuoteLineId: 'lj-a1', supplierItemName: 'A1必配费', supplierLineTotalMinor: '600000', itemLinks: [] }),
    ],
  });
  const resJValid = evaluateComparisonMatrix({
    scopeMode: 'custom_items',
    targetItems: [itemC3],
    columns: [colJValid],
    columnMetaByVersionId: {
      'ver-j1': { scopeRevisionByItemId: { 'item-a1': 'rev-a1', 'item-b2': 'rev-b2', 'item-c3': 'rev-c3' }, currentScopeItemIds: ['item-a1', 'item-b2', 'item-c3'], appendedItemIds: [], commercialConditions: [], commercialTerms: { freight: '含', installation: '含' } },
    },
    selectedLines: [{ quoteLineId: 'lj-a1' }],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [],
  });
  assert.equal(resJValid.combination.isCombinationValid, true);
  assert.deepEqual(resJValid.combination.missingDemandItemIds, []);
  assert.equal(resJValid.combination.convertedTotalMinor, '7000000');

  // 反例 J-2：第三层 C3 为 partial_component，甲厂另独立报 C3(20,000)，乙厂第三层 C3 完整供货(80,000) -> 甲厂不可评最低，且选 A1+独立C3 必须阻断！
  const colJPartial = makeCol({
    invitationId: 'inv-j1',
    supplierId: 'sup-j1',
    supplierName: '甲厂',
    proposalId: 'prop-j1',
    proposalVersionId: 'ver-j1',
    latestAvailableVersionId: 'ver-j1',
    coverTotalMinor: '8400000',
    lines: [
      makeLine({ id: 'lj-a1', proposalVersionId: 'ver-j1', lineNo: 1, supplierItemName: 'A1主机', supplierLineTotalMinor: '6400000', itemLinks: [{ id: 'lkj1', quoteLineId: 'lj-a1', projectItemId: 'item-a1', itemCode: 'A1', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }] }),
      makeLine({ id: 'lj-b2', proposalVersionId: 'ver-j1', lineNo: 2, pricingRole: 'included_in_line', includedInQuoteLineId: 'lj-a1', supplierItemName: 'B2配套', supplierLineTotalMinor: null, itemLinks: [{ id: 'lkj2', quoteLineId: 'lj-b2', projectItemId: 'item-b2', itemCode: 'B2', coverageRole: 'supply_included', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }] }),
      makeLine({ id: 'lj-c3-p', proposalVersionId: 'ver-j1', lineNo: 3, pricingRole: 'included_in_line', includedInQuoteLineId: 'lj-b2', supplierItemName: 'C3部分构成', supplierLineTotalMinor: null, itemLinks: [{ id: 'lkj3', quoteLineId: 'lj-c3-p', projectItemId: 'item-c3', itemCode: 'C3', coverageRole: 'partial_component', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }] }),
      makeLine({ id: 'lj-c3-own', proposalVersionId: 'ver-j1', lineNo: 4, supplierItemName: 'C3独立补报', supplierLineTotalMinor: '2000000', itemLinks: [{ id: 'lkj4', quoteLineId: 'lj-c3-own', projectItemId: 'item-c3', itemCode: 'C3', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }] }),
    ],
  });
  const colJFullB = makeCol({
    invitationId: 'inv-j2',
    supplierId: 'sup-j2',
    supplierName: '乙厂',
    proposalId: 'prop-j2',
    proposalVersionId: 'ver-j2',
    latestAvailableVersionId: 'ver-j2',
    coverTotalMinor: '8000000',
    lines: [
      makeLine({ id: 'lj2-a1', proposalVersionId: 'ver-j2', lineNo: 1, supplierItemName: 'A1主机', supplierLineTotalMinor: '8000000', itemLinks: [{ id: 'lkj21', quoteLineId: 'lj2-a1', projectItemId: 'item-a1', itemCode: 'A1', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }] }),
      makeLine({ id: 'lj2-b2', proposalVersionId: 'ver-j2', lineNo: 2, pricingRole: 'included_in_line', includedInQuoteLineId: 'lj2-a1', supplierItemName: 'B2配套', supplierLineTotalMinor: null, itemLinks: [{ id: 'lkj22', quoteLineId: 'lj2-b2', projectItemId: 'item-b2', itemCode: 'B2', coverageRole: 'supply_included', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }] }),
      makeLine({ id: 'lj2-c3', proposalVersionId: 'ver-j2', lineNo: 3, pricingRole: 'included_in_line', includedInQuoteLineId: 'lj2-b2', supplierItemName: 'C3完整供货', supplierLineTotalMinor: null, itemLinks: [{ id: 'lkj23', quoteLineId: 'lj2-c3', projectItemId: 'item-c3', itemCode: 'C3', coverageRole: 'supply_included', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }] }),
    ],
  });
  const resJPartial = evaluateComparisonMatrix({
    scopeMode: 'custom_items',
    targetItems: [itemA1, itemB2, itemC3],
    columns: [colJPartial, colJFullB],
    columnMetaByVersionId: {
      'ver-j1': { scopeRevisionByItemId: { 'item-a1': 'rev-a1', 'item-b2': 'rev-b2', 'item-c3': 'rev-c3' }, currentScopeItemIds: ['item-a1', 'item-b2', 'item-c3'], appendedItemIds: [], commercialConditions: [], commercialTerms: { freight: '含', installation: '含' } },
      'ver-j2': { scopeRevisionByItemId: { 'item-a1': 'rev-a1', 'item-b2': 'rev-b2', 'item-c3': 'rev-c3' }, currentScopeItemIds: ['item-a1', 'item-b2', 'item-c3'], appendedItemIds: [], commercialConditions: [], commercialTerms: { freight: '含', installation: '含' } },
    },
    selectedLines: [{ quoteLineId: 'lj-a1' }, { quoteLineId: 'lj-c3-own' }],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [],
  });
  const rowJA1 = resJPartial.targetItems.find((r) => r.projectItemId === 'item-a1')!;
  assert.ok(rowJA1.cellsByVersionId['ver-j1'].riskFlags?.some((f) => f.code === 'INCLUDED_CHILD_ISSUE'));
  assert.ok(rowJA1.cellsByVersionId['ver-j1'].awardBlockers?.includes('所含配套仅部分供货，口径待核'));
  assert.equal(resJPartial.combination.isCombinationValid, false);
  assert.ok(resJPartial.combination.warnings.some((w) => w.code === 'PARTIAL_OR_QTY_MISMATCH'));

  // 反例 K（Round 5 P0-1）：已含子项 B2 附带 6,000 强制安装费 -> 甲厂实际 70,000 绝不可 64,000 击败乙厂 68,000，且漏选必配费必阻断！
  const colK1 = makeCol({
    invitationId: 'inv-k1',
    supplierId: 'sup-k1',
    supplierName: '甲厂',
    proposalId: 'prop-k1',
    proposalVersionId: 'ver-k1',
    latestAvailableVersionId: 'ver-k1',
    coverTotalMinor: '7000000',
    lines: [
      makeLine({ id: 'lk-a1', proposalVersionId: 'ver-k1', lineNo: 1, supplierItemName: 'A1主机', supplierLineTotalMinor: '6400000', itemLinks: [{ id: 'lkk1', quoteLineId: 'lk-a1', projectItemId: 'item-a1', itemCode: 'A1', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }] }),
      makeLine({ id: 'lk-b2', proposalVersionId: 'ver-k1', lineNo: 2, pricingRole: 'included_in_line', includedInQuoteLineId: 'lk-a1', supplierItemName: 'B2配套设备', supplierLineTotalMinor: null, itemLinks: [{ id: 'lkk2', quoteLineId: 'lk-b2', projectItemId: 'item-b2', itemCode: 'B2', coverageRole: 'supply_included', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }] }),
      makeLine({ id: 'lk-fee', proposalVersionId: 'ver-k1', lineNo: 3, pricingRole: 'separate_fee', feeBindingMode: 'mandatory', requiredWithQuoteLineId: null, supplierItemName: 'B2强制安装费', supplierLineTotalMinor: '600000', itemLinks: [{ id: 'lkk3', quoteLineId: 'lk-fee', projectItemId: 'item-b2', itemCode: 'B2', coverageRole: 'info_reference', offeredQtyRaw: null, offeredQtyNum: null, offeredUnit: null }] }),
    ],
  });
  const colK2 = makeCol({
    invitationId: 'inv-k2',
    supplierId: 'sup-k2',
    supplierName: '乙厂',
    proposalId: 'prop-k2',
    proposalVersionId: 'ver-k2',
    latestAvailableVersionId: 'ver-k2',
    coverTotalMinor: '6800000',
    lines: [
      makeLine({ id: 'lk2-a1', proposalVersionId: 'ver-k2', lineNo: 1, supplierItemName: 'A1主机', supplierLineTotalMinor: '6800000', itemLinks: [{ id: 'lkk21', quoteLineId: 'lk2-a1', projectItemId: 'item-a1', itemCode: 'A1', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }] }),
      makeLine({ id: 'lk2-b2', proposalVersionId: 'ver-k2', lineNo: 2, pricingRole: 'included_in_line', includedInQuoteLineId: 'lk2-a1', supplierItemName: 'B2配套设备(含安装)', supplierLineTotalMinor: null, itemLinks: [{ id: 'lkk22', quoteLineId: 'lk2-b2', projectItemId: 'item-b2', itemCode: 'B2', coverageRole: 'supply_included', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }] }),
    ],
  });
  const metaK = {
    'ver-k1': { scopeRevisionByItemId: { 'item-a1': 'rev-a1', 'item-b2': 'rev-b2' }, currentScopeItemIds: ['item-a1', 'item-b2'], appendedItemIds: [], commercialConditions: [], commercialTerms: { freight: '含', installation: '含' } },
    'ver-k2': { scopeRevisionByItemId: { 'item-a1': 'rev-a1', 'item-b2': 'rev-b2' }, currentScopeItemIds: ['item-a1', 'item-b2'], appendedItemIds: [], commercialConditions: [], commercialTerms: { freight: '含', installation: '含' } },
  };
  const resKMissing = evaluateComparisonMatrix({
    scopeMode: 'custom_items',
    targetItems: [itemA1, itemB2],
    columns: [colK1, colK2],
    columnMetaByVersionId: metaK,
    selectedLines: [{ quoteLineId: 'lk-a1' }],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [],
  });
  const rowKA1 = resKMissing.targetItems.find((r) => r.projectItemId === 'item-a1')!;
  assert.equal(rowKA1.cellsByVersionId['ver-k1'].comparableMinor, '7000000');
  assert.equal(rowKA1.cellsByVersionId['ver-k2'].comparableMinor, '6800000');
  assert.deepEqual(rowKA1.lowestVersionIds, ['ver-k2']);
  assert.equal(resKMissing.combination.isCombinationValid, false);
  assert.ok(resKMissing.combination.warnings.some((w) => w.code === 'MISSING_MANDATORY_FEE'));
  // 即使只筛 A1 并同时选甲厂 A1 + B2 强制安装费，安装费继承主机范围，组合 70,000 成立且乙厂仍为最低价
  const resKOnlyA1 = evaluateComparisonMatrix({
    scopeMode: 'custom_items',
    targetItems: [itemA1],
    allProjectItems: [itemA1, itemB2],
    columns: [colK1, colK2],
    columnMetaByVersionId: metaK,
    selectedLines: [{ quoteLineId: 'lk-a1' }, { quoteLineId: 'lk-fee' }],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [],
  });
  assert.equal(resKOnlyA1.combination.isCombinationValid, true);
  assert.equal(resKOnlyA1.combination.convertedTotalMinor, '7000000');
  assert.deepEqual(resKOnlyA1.targetItems[0].lowestVersionIds, ['ver-k2']);

  // 反例 L（Round 5 P0-2）：两家同时少报相同已含数量（需求 2 台均只含 1 台），仅筛 A1 绝不可重新评出最低价！
  const resLBothShort = evaluateComparisonMatrix({
    scopeMode: 'custom_items',
    targetItems: [itemA1],
    allProjectItems: [itemA1, itemB2Qty2],
    columns: [
      makeVendorWithIncludedB2('sup-i1', 'ver-i1', '6400000', '1'),
      makeVendorWithIncludedB2('sup-i2', 'ver-i2', '6800000', '1'),
    ],
    columnMetaByVersionId: metaI,
    selectedLines: [],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [],
  });
  assert.ok(resLBothShort.targetItems[0].cellsByVersionId['ver-i1'].riskFlags?.some((f) => f.code === 'INCLUDED_CHILD_ISSUE'));
  assert.ok(resLBothShort.targetItems[0].cellsByVersionId['ver-i2'].riskFlags?.some((f) => f.code === 'INCLUDED_CHILD_ISSUE'));
  assert.ok(resLBothShort.targetItems[0].cellsByVersionId['ver-i1'].awardBlockers?.includes('所含配套未齐或待核 B2'));
  // 若不传 allProjectItems（无法核对 B2 真实需求），同样挂风险牌并阻断定标
  const resLNoRef = evaluateComparisonMatrix({
    scopeMode: 'custom_items',
    targetItems: [itemA1],
    columns: [
      makeVendorWithIncludedB2('sup-i1', 'ver-i1', '6400000', '1'),
      makeVendorWithIncludedB2('sup-i2', 'ver-i2', '6800000', '1'),
    ],
    columnMetaByVersionId: metaI,
    selectedLines: [],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [],
  });
  assert.ok(resLNoRef.targetItems[0].cellsByVersionId['ver-i1'].awardBlockers?.includes('所含配套未纳入本次核对'));
  // 两家均足额含 2 台且提供完整项目需求参考时，仅筛 A1 正常评出甲厂最低
  const resLBothValid = evaluateComparisonMatrix({
    scopeMode: 'custom_items',
    targetItems: [itemA1],
    allProjectItems: [itemA1, itemB2Qty2],
    columns: [
      makeVendorWithIncludedB2('sup-i1', 'ver-i1', '6400000', '2'),
      makeVendorWithIncludedB2('sup-i2', 'ver-i2', '6800000', '2'),
    ],
    columnMetaByVersionId: metaI,
    selectedLines: [],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [],
  });
  assert.deepEqual(resLBothValid.targetItems[0].lowestVersionIds, ['ver-i1']);

  // 反例 M（Round 5 P0-3）：已含中间层或筛掉的已含子项存在 major_deviation，筛选后组合必须阻断！
  const colM = makeCol({
    invitationId: 'inv-m1',
    supplierId: 'sup-m1',
    supplierName: '甲厂',
    proposalId: 'prop-m1',
    proposalVersionId: 'ver-m1',
    latestAvailableVersionId: 'ver-m1',
    coverTotalMinor: '7000000',
    lines: [
      makeLine({ id: 'lm-a1', proposalVersionId: 'ver-m1', lineNo: 1, supplierItemName: 'A1主机', supplierLineTotalMinor: '6400000', itemLinks: [{ id: 'lkm1', quoteLineId: 'lm-a1', projectItemId: 'item-a1', itemCode: 'A1', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }] }),
      makeLine({ id: 'lm-b2', proposalVersionId: 'ver-m1', lineNo: 2, pricingRole: 'included_in_line', includedInQuoteLineId: 'lm-a1', supplierItemName: 'B2配套(重大偏差)', deviationLevel: 'major_deviation', supplierLineTotalMinor: null, itemLinks: [{ id: 'lkm2', quoteLineId: 'lm-b2', projectItemId: 'item-b2', itemCode: 'B2', coverageRole: 'supply_included', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }] }),
      makeLine({ id: 'lm-c3', proposalVersionId: 'ver-m1', lineNo: 3, pricingRole: 'included_in_line', includedInQuoteLineId: 'lm-b2', supplierItemName: 'C3正常供货', supplierLineTotalMinor: null, itemLinks: [{ id: 'lkm3', quoteLineId: 'lm-c3', projectItemId: 'item-c3', itemCode: 'C3', coverageRole: 'supply_included', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }] }),
      makeLine({ id: 'lm-fee', proposalVersionId: 'ver-m1', lineNo: 4, pricingRole: 'separate_fee', feeBindingMode: 'mandatory', requiredWithQuoteLineId: 'lm-a1', supplierItemName: 'A1必配费', supplierLineTotalMinor: '600000', itemLinks: [] }),
    ],
  });
  const metaM = {
    'ver-m1': { scopeRevisionByItemId: { 'item-a1': 'rev-a1', 'item-b2': 'rev-b2', 'item-c3': 'rev-c3' }, currentScopeItemIds: ['item-a1', 'item-b2', 'item-c3'], appendedItemIds: [], commercialConditions: [], commercialTerms: { freight: '含', installation: '含' } },
  };
  for (const targets of [[itemC3], [itemA1]]) {
    const resM = evaluateComparisonMatrix({
      scopeMode: 'custom_items',
      targetItems: targets,
      allProjectItems: [itemA1, itemB2, itemC3],
      columns: [colM],
      columnMetaByVersionId: metaM,
      selectedLines: [{ quoteLineId: 'lm-a1' }],
      comparisonCurrency: 'CNY',
      minorUnit: 2,
      exchangeRates: [],
    });
    assert.equal(resM.combination.isCombinationValid, false);
    assert.ok(resM.combination.warnings.some((w) => w.code === 'PARTIAL_OR_QTY_MISMATCH'));
  }

  // 反例 N（Round 5 P0-4）：主机下两条不同已含行重复覆盖同一设备 B2 -> 绝不可评为最低价！
  const colN1 = makeCol({
    invitationId: 'inv-n1',
    supplierId: 'sup-n1',
    supplierName: '甲厂',
    proposalId: 'prop-n1',
    proposalVersionId: 'ver-n1',
    latestAvailableVersionId: 'ver-n1',
    coverTotalMinor: '6400000',
    lines: [
      makeLine({ id: 'ln1-a1', proposalVersionId: 'ver-n1', lineNo: 1, supplierItemName: 'A1主机', supplierLineTotalMinor: '6400000', itemLinks: [{ id: 'lkn1', quoteLineId: 'ln1-a1', projectItemId: 'item-a1', itemCode: 'A1', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }] }),
      makeLine({ id: 'ln1-b2a', proposalVersionId: 'ver-n1', lineNo: 2, pricingRole: 'included_in_line', includedInQuoteLineId: 'ln1-a1', supplierItemName: '已含B2-1', supplierLineTotalMinor: null, itemLinks: [{ id: 'lkn2', quoteLineId: 'ln1-b2a', projectItemId: 'item-b2', itemCode: 'B2', coverageRole: 'supply_included', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }] }),
      makeLine({ id: 'ln1-b2b', proposalVersionId: 'ver-n1', lineNo: 3, pricingRole: 'included_in_line', includedInQuoteLineId: 'ln1-a1', supplierItemName: '已含B2-2', supplierLineTotalMinor: null, itemLinks: [{ id: 'lkn3', quoteLineId: 'ln1-b2b', projectItemId: 'item-b2', itemCode: 'B2', coverageRole: 'supply_included', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }] }),
    ],
  });
  const colN2 = makeCol({
    invitationId: 'inv-n2',
    supplierId: 'sup-n2',
    supplierName: '乙厂',
    proposalId: 'prop-n2',
    proposalVersionId: 'ver-n2',
    latestAvailableVersionId: 'ver-n2',
    coverTotalMinor: '6800000',
    lines: [
      makeLine({ id: 'ln2-a1', proposalVersionId: 'ver-n2', lineNo: 1, supplierItemName: 'A1主机', supplierLineTotalMinor: '6800000', itemLinks: [{ id: 'lkn21', quoteLineId: 'ln2-a1', projectItemId: 'item-a1', itemCode: 'A1', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }] }),
      makeLine({ id: 'ln2-b2', proposalVersionId: 'ver-n2', lineNo: 2, pricingRole: 'included_in_line', includedInQuoteLineId: 'ln2-a1', supplierItemName: '已含B2', supplierLineTotalMinor: null, itemLinks: [{ id: 'lkn22', quoteLineId: 'ln2-b2', projectItemId: 'item-b2', itemCode: 'B2', coverageRole: 'supply_included', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }] }),
    ],
  });
  const resN = evaluateComparisonMatrix({
    scopeMode: 'custom_items',
    targetItems: [itemA1, itemB2],
    columns: [colN1, colN2],
    columnMetaByVersionId: {
      'ver-n1': { scopeRevisionByItemId: { 'item-a1': 'rev-a1', 'item-b2': 'rev-b2' }, currentScopeItemIds: ['item-a1', 'item-b2'], appendedItemIds: [], commercialConditions: [], commercialTerms: { freight: '含', installation: '含' } },
      'ver-n2': { scopeRevisionByItemId: { 'item-a1': 'rev-a1', 'item-b2': 'rev-b2' }, currentScopeItemIds: ['item-a1', 'item-b2'], appendedItemIds: [], commercialConditions: [], commercialTerms: { freight: '含', installation: '含' } },
    },
    selectedLines: [],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [],
  });
  const rowNA1 = resN.targetItems.find((r) => r.projectItemId === 'item-a1')!;
  assert.ok(rowNA1.cellsByVersionId['ver-n1'].riskFlags?.some((f) => f.code === 'INCLUDED_CHILD_ISSUE'));
  assert.ok(rowNA1.cellsByVersionId['ver-n1'].awardBlockers?.includes('所含配套重复覆盖同一设备'));
});

test('P0-2: 同厂双方案不评最低价且表头如实显示独立厂家数；引入第二家后正常评最低', async () => {
  const s1 = makeCol({
    invitationId: 'inv-same',
    supplierId: 'sup-same',
    supplierName: '甲厂',
    proposalId: 'prop-s1',
    proposalCode: 'S1',
    proposalTitle: '方案1',
    proposalVersionId: 'ver-s1',
    latestAvailableVersionId: 'ver-s1',
    lines: [
      makeLine({
        id: 'l-s1',
        proposalVersionId: 'ver-s1',
        supplierLineTotalMinor: '6400000',
        itemLinks: [
          { id: 'k1', quoteLineId: 'l-s1', projectItemId: 'item-a1', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' },
        ],
      }),
    ],
  });
  const s2 = makeCol({
    invitationId: 'inv-same',
    supplierId: 'sup-same',
    supplierName: '甲厂',
    proposalId: 'prop-s2',
    proposalCode: 'S2',
    proposalTitle: '方案2',
    proposalVersionId: 'ver-s2',
    latestAvailableVersionId: 'ver-s2',
    lines: [
      makeLine({
        id: 'l-s2',
        proposalVersionId: 'ver-s2',
        supplierLineTotalMinor: '6500000',
        itemLinks: [
          { id: 'k2', quoteLineId: 'l-s2', projectItemId: 'item-a1', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' },
        ],
      }),
    ],
  });
  const other = makeCol({
    invitationId: 'inv-b',
    supplierId: 'sup-b',
    supplierName: '乙厂',
    proposalId: 'prop-b',
    proposalCode: 'S1',
    proposalTitle: '乙厂方案',
    proposalVersionId: 'ver-b1',
    latestAvailableVersionId: 'ver-b1',
    lines: [
      makeLine({
        id: 'l-b1',
        proposalVersionId: 'ver-b1',
        supplierLineTotalMinor: '7000000',
        itemLinks: [
          { id: 'kb', quoteLineId: 'l-b1', projectItemId: 'item-a1', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' },
        ],
      }),
    ],
  });
  const meta = {
    scopeRevisionByItemId: { 'item-a1': 'rev-a1' },
    currentScopeItemIds: ['item-a1'],
    appendedItemIds: [],
    commercialConditions: [],
    commercialTerms: { freight: '含', installation: '含' },
  };

  assert.equal(countDistinctSuppliers([s1, s2]), 1);
  assert.equal(formatComparisonSupplierSummary([s1, s2]), '1 家（2 个方案）');
  assert.equal(formatComparisonSupplierSummary([s1, s2, other]), '2 家（3 个方案）');

  const sameOnly = evaluateComparisonMatrix({
    scopeMode: 'selected_union',
    targetItems: [itemA1],
    columns: [s1, s2],
    columnMetaByVersionId: { 'ver-s1': meta, 'ver-s2': meta },
    selectedLines: [],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [],
  });
  assert.equal(sameOnly.targetItems[0].lowestVersionIds, undefined);

  const wbBuf = await renderComparisonWorkbook('同厂双方案', sameOnly, { isLive: true });
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(wbBuf as unknown as ArrayBuffer);
  assert.match(String(wb.worksheets[0].getCell(2, 1).value), /对比厂家：1 家（2 个方案）/);
  assert.doesNotMatch(JSON.stringify(wb.worksheets[0].getSheetValues()), /\[最低\]|\[共同最低\]/);

  // 加入乙厂后满 2 家独立供应商，甲厂 S1 正常评为最低
  const twoVendors = evaluateComparisonMatrix({
    scopeMode: 'selected_union',
    targetItems: [itemA1],
    columns: [s1, s2, other],
    columnMetaByVersionId: { 'ver-s1': meta, 'ver-s2': meta, 'ver-b1': meta },
    selectedLines: [],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [],
  });
  assert.deepEqual(twoVendors.targetItems[0].lowestVersionIds, ['ver-s1']);
});

test('P0-3: 组合试算与单项参评严格对齐正式锁定规则（整单条件、空捆绑清单、我方拆分整行采用）', () => {
  const mkPair = (extraLineOverrides?: Partial<QuoteLineDto>) => {
    const l1 = makeLine({
      id: 'la1',
      proposalVersionId: 'ver-a1',
      lineNo: 1,
      supplierItemName: 'A1主机',
      supplierLineTotalMinor: '6400000',
      itemLinks: [
        { id: 'k1', quoteLineId: 'la1', projectItemId: 'item-a1', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' },
      ],
      ...extraLineOverrides,
    });
    const l2 = makeLine({
      id: 'la2',
      proposalVersionId: 'ver-a1',
      lineNo: 2,
      supplierItemName: 'B2给料机',
      supplierLineTotalMinor: '3200000',
      itemLinks: [
        { id: 'k2', quoteLineId: 'la2', projectItemId: 'item-b2', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' },
      ],
      ...extraLineOverrides,
    });
    return makeCol({ lines: [l1, l2] });
  };

  // 1) 整单采购条件（targetLineId 为空）：只选 A1 必须拒绝，且单项退出参评
  const resFullPartial = evaluateComparisonMatrix({
    scopeMode: 'custom_items',
    targetItems: [itemA1],
    columns: [mkPair()],
    columnMetaByVersionId: {
      'ver-a1': {
        scopeRevisionByItemId: { 'item-a1': 'rev-a1', 'item-b2': 'rev-b2' },
        currentScopeItemIds: ['item-a1', 'item-b2'],
        appendedItemIds: [],
        commercialConditions: [{ ruleType: 'requires_full_proposal' }],
        commercialTerms: { freight: '含', installation: '含' },
      },
    },
    selectedLines: [{ quoteLineId: 'la1' }],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [],
  });
  assert.equal(resFullPartial.combination.isCombinationValid, false);
  assert.ok(
    resFullPartial.targetItems[0].cellsByVersionId['ver-a1'].riskFlags?.some(
      (f) => f.code === 'COMMERCIAL_CONDITION',
    ),
  );
  assert.ok(
    resFullPartial.targetItems[0].cellsByVersionId['ver-a1'].awardBlockers?.includes('附带采购条件'),
  );

  // 全选两台时，整单采购条件满足，组合成立
  const resFullAll = evaluateComparisonMatrix({
    scopeMode: 'custom_items',
    targetItems: [itemA1, itemB2],
    columns: [mkPair()],
    columnMetaByVersionId: {
      'ver-a1': {
        scopeRevisionByItemId: { 'item-a1': 'rev-a1', 'item-b2': 'rev-b2' },
        currentScopeItemIds: ['item-a1', 'item-b2'],
        appendedItemIds: [],
        commercialConditions: [{ ruleType: 'requires_full_proposal' }],
        commercialTerms: { freight: '含', installation: '含' },
      },
    },
    selectedLines: [{ quoteLineId: 'la1' }, { quoteLineId: 'la2' }],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [],
  });
  assert.equal(resFullAll.combination.isCombinationValid, true);

  // 2) requires_lines 条件清单为空：必须拒绝（行级与整单级皆然）
  for (const targetLineId of [undefined, 'la1']) {
    const resEmptyReqs = evaluateComparisonMatrix({
      scopeMode: 'custom_items',
      targetItems: [itemA1],
      columns: [mkPair()],
      columnMetaByVersionId: {
        'ver-a1': {
          scopeRevisionByItemId: { 'item-a1': 'rev-a1' },
          currentScopeItemIds: ['item-a1'],
          appendedItemIds: [],
          commercialConditions: [{ ruleType: 'requires_lines', targetLineId, requiredLineIds: [] }],
          commercialTerms: { freight: '含', installation: '含' },
        },
      },
      selectedLines: [{ quoteLineId: 'la1' }],
      comparisonCurrency: 'CNY',
      minorUnit: 2,
      exchangeRates: [],
    });
    assert.equal(resEmptyReqs.combination.isCombinationValid, false);
    assert.ok(
      resEmptyReqs.targetItems[0].cellsByVersionId['ver-a1'].riskFlags?.some(
        (f) => f.code === 'COMMERCIAL_CONDITION',
      ),
    );
  }

  // 3) 我方拆分原报行（allocatedByBuyer + 同 sourceRowOrder）：只选其中一行必须拒绝，且不可单项参评
  const splitCol = mkPair({ allocatedByBuyer: true, sourceRowOrder: 3 });
  const resSplitPartial = evaluateComparisonMatrix({
    scopeMode: 'custom_items',
    targetItems: [itemA1],
    columns: [splitCol],
    columnMetaByVersionId: {
      'ver-a1': {
        scopeRevisionByItemId: { 'item-a1': 'rev-a1', 'item-b2': 'rev-b2' },
        currentScopeItemIds: ['item-a1', 'item-b2'],
        appendedItemIds: [],
        commercialConditions: [],
        commercialTerms: { freight: '含', installation: '含' },
      },
    },
    selectedLines: [{ quoteLineId: 'la1' }],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [],
  });
  assert.equal(resSplitPartial.combination.isCombinationValid, false);
  assert.match(resSplitPartial.targetItems[0].cellsByVersionId['ver-a1'].exclusionReason ?? '', /原报整行/);

  // 整行两台全部选中时成立
  const resSplitWhole = evaluateComparisonMatrix({
    scopeMode: 'custom_items',
    targetItems: [itemA1, itemB2],
    columns: [splitCol],
    columnMetaByVersionId: {
      'ver-a1': {
        scopeRevisionByItemId: { 'item-a1': 'rev-a1', 'item-b2': 'rev-b2' },
        currentScopeItemIds: ['item-a1', 'item-b2'],
        appendedItemIds: [],
        commercialConditions: [],
        commercialTerms: { freight: '含', installation: '含' },
      },
    },
    selectedLines: [{ quoteLineId: 'la1' }, { quoteLineId: 'la2' }],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [],
  });
  assert.equal(resSplitWhole.combination.isCombinationValid, true);

  // 4) 必配费自身商务条件与主机绑定必配费正反例：单项参评与组合试算共用评估器
  const colAWithFee = makeCol({
    invitationId: 'inv-afee',
    supplierId: 'sup-a',
    supplierName: 'A厂',
    proposalId: 'prop-afee',
    proposalVersionId: 'ver-afee',
    latestAvailableVersionId: 'ver-afee',
    lines: [
      makeLine({
        id: 'la-host',
        proposalVersionId: 'ver-afee',
        lineNo: 1,
        supplierItemName: 'A主机',
        supplierLineTotalMinor: '6400000',
        itemLinks: [
          { id: 'ka1', quoteLineId: 'la-host', projectItemId: 'item-a1', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' },
        ],
      }),
      makeLine({
        id: 'la-fee',
        proposalVersionId: 'ver-afee',
        lineNo: 2,
        pricingRole: 'separate_fee',
        feeBindingMode: 'mandatory',
        requiredWithQuoteLineId: 'la-host',
        supplierItemName: '必配费',
        supplierLineTotalMinor: '600000',
        itemLinks: [],
      }),
    ],
  });
  const colB = makeCol({
    invitationId: 'inv-b',
    supplierId: 'sup-b',
    supplierName: 'B厂',
    proposalId: 'prop-b',
    proposalVersionId: 'ver-b',
    latestAvailableVersionId: 'ver-b',
    lines: [
      makeLine({
        id: 'lb-host',
        proposalVersionId: 'ver-b',
        lineNo: 1,
        supplierItemName: 'B主机',
        supplierLineTotalMinor: '8000000',
        itemLinks: [
          { id: 'kb1', quoteLineId: 'lb-host', projectItemId: 'item-a1', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' },
        ],
      }),
    ],
  });
  const runFeeCond = (conditions: ComparisonColumnView['commercialConditions']) =>
    evaluateComparisonMatrix({
      scopeMode: 'selected_union',
      targetItems: [itemA1],
      columns: [colAWithFee, colB],
      columnMetaByVersionId: {
        'ver-afee': {
          scopeRevisionByItemId: { 'item-a1': 'rev-a1' },
          currentScopeItemIds: ['item-a1'],
          appendedItemIds: [],
          commercialConditions: conditions ?? [],
          commercialTerms: { freight: '含', installation: '含' },
        },
        'ver-b': {
          scopeRevisionByItemId: { 'item-a1': 'rev-a1' },
          currentScopeItemIds: ['item-a1'],
          appendedItemIds: [],
          commercialConditions: [],
          commercialTerms: { freight: '含', installation: '含' },
        },
      },
      selectedLines: [{ quoteLineId: 'la-host' }],
      comparisonCurrency: 'CNY',
      minorUnit: 2,
      exchangeRates: [],
    });

  // 必配费附 unclear -> v2.5 保留价格排名但挂附带采购条件风险牌，且组合不成立
  const feeUnclear = runFeeCond([{ ruleType: 'unclear', targetLineId: 'la-fee' }]);
  assert.ok(feeUnclear.targetItems[0].cellsByVersionId['ver-afee'].riskFlags?.some((f) => f.code === 'COMMERCIAL_CONDITION'));
  assert.ok(feeUnclear.targetItems[0].cellsByVersionId['ver-afee'].awardBlockers?.includes('附带采购条件'));
  assert.equal(feeUnclear.combination.isCombinationValid, false);

  // 必配费附 requires_lines=[] -> v2.5 保留价格排名但挂附带采购条件风险牌，且组合不成立
  const feeEmptyReq = runFeeCond([{ ruleType: 'requires_lines', targetLineId: 'la-fee', requiredLineIds: [] }]);
  assert.ok(feeEmptyReq.targetItems[0].cellsByVersionId['ver-afee'].riskFlags?.some((f) => f.code === 'COMMERCIAL_CONDITION'));
  assert.equal(feeEmptyReq.combination.isCombinationValid, false);

  // 主机要求同时采购已自动计入的必配费 -> 条件已满足，A 正常评为最低且组合成立（70,000）
  const hostReqFee = runFeeCond([{ ruleType: 'requires_lines', targetLineId: 'la-host', requiredLineIds: ['la-fee'] }]);
  assert.deepEqual(hostReqFee.targetItems[0].lowestVersionIds, ['ver-afee']);
  assert.equal(hostReqFee.combination.isCombinationValid, true);
  assert.equal(hostReqFee.combination.convertedTotalMinor, '7000000');
});

test('P0-4: 非正汇率（0 / -1 / 非数字）全链路拦截，绝不把外币折算成 0 或负数评为最低', () => {
  assert.equal(isPositiveDecimal('7.2'), true);
  assert.equal(isPositiveDecimal('0.0001'), true);
  assert.equal(isPositiveDecimal('0'), false);
  assert.equal(isPositiveDecimal('0.000'), false);
  assert.equal(isPositiveDecimal('-1'), false);
  assert.equal(isPositiveDecimal('-0.5'), false);
  assert.equal(isPositiveDecimal(''), false);
  assert.equal(isPositiveDecimal('abc'), false);

  assert.throws(() => convertMinorWithRate(10000n, 2, '0', 2), /INVALID_EXCHANGE_RATE/);
  assert.throws(() => convertMinorWithRate(10000n, 2, '-1', 2), /INVALID_EXCHANGE_RATE/);

  const usdCol = makeCol({
    invitationId: 'inv-usd',
    supplierId: 'sup-usd',
    supplierName: '进口厂',
    proposalId: 'p-usd',
    proposalVersionId: 'ver-usd',
    latestAvailableVersionId: 'ver-usd',
    currency: 'USD',
    lines: [
      makeLine({
        id: 'l-usd',
        proposalVersionId: 'ver-usd',
        supplierLineTotalMinor: '2000000',
        itemLinks: [
          { id: 'ku', quoteLineId: 'l-usd', projectItemId: 'item-a1', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' },
        ],
      }),
    ],
  });
  const cnyCol = makeCol({
    invitationId: 'inv-cny',
    supplierId: 'sup-cny',
    supplierName: '国产厂',
    proposalId: 'p-cny',
    proposalVersionId: 'ver-cny',
    latestAvailableVersionId: 'ver-cny',
    currency: 'CNY',
    lines: [
      makeLine({
        id: 'l-cny',
        proposalVersionId: 'ver-cny',
        supplierLineTotalMinor: '13000000',
        itemLinks: [
          { id: 'kc', quoteLineId: 'l-cny', projectItemId: 'item-a1', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' },
        ],
      }),
    ],
  });
  const meta = {
    scopeRevisionByItemId: { 'item-a1': 'rev-a1' },
    currentScopeItemIds: ['item-a1'],
    appendedItemIds: [],
    commercialConditions: [],
    commercialTerms: { freight: '含', installation: '含' },
  };

  for (const badRate of ['0', '-1', '-0.01', 'abc']) {
    const res = evaluateComparisonMatrix({
      scopeMode: 'selected_union',
      targetItems: [itemA1],
      columns: [usdCol, cnyCol],
      columnMetaByVersionId: { 'ver-usd': meta, 'ver-cny': meta },
      selectedLines: [{ quoteLineId: 'l-usd' }],
      comparisonCurrency: 'CNY',
      minorUnit: 2,
      exchangeRates: [{ fromCurrency: 'USD', toCurrency: 'CNY', rate: badRate, rateDate: '2026-12-22' }],
    });
    assert.equal(res.targetItems[0].lowestVersionIds, undefined, `bad rate ${badRate} must not rank lowest`);
    assert.equal(res.combination.convertedTotalMinor, null, `bad rate ${badRate} must not convert`);
  }
});

test('P1 写接口纯校验：拒绝畸形类型、非正汇率、非布尔 sendNow 与不合法草稿结构', () => {
  assert.equal(parseRequiredString(123, 'err').ok, false);
  assert.equal(parseRequiredString('  ', 'err').ok, false);
  assert.deepEqual(parseRequiredString(' ok ', 'err'), { ok: true, value: 'ok' });

  assert.equal(parseOptionalTrimmedString(999, 'f').ok, false);
  assert.deepEqual(parseOptionalTrimmedString('  ', 'f'), { ok: true, value: null });

  // sendNow 安全默认 false；null / "false" / 1 均返回 400
  assert.deepEqual(parseStrictBoolean(undefined, false, 'sendNow'), { ok: true, value: false });
  assert.deepEqual(parseStrictBoolean(true, false, 'sendNow'), { ok: true, value: true });
  assert.deepEqual(parseStrictBoolean(false, false, 'sendNow'), { ok: true, value: false });
  assert.equal(parseStrictBoolean(null, false, 'sendNow').ok, false);
  assert.equal(parseStrictBoolean('false', false, 'sendNow').ok, false);
  assert.equal(parseStrictBoolean(1, false, 'sendNow').ok, false);

  // 汇率校验
  assert.equal(validateExchangeRatesInput('bad').ok, false);
  assert.equal(
    validateExchangeRatesInput([{ fromCurrency: 'USD', toCurrency: 'CNY', rate: '0', rateDate: '' }]).ok,
    false,
  );
  assert.equal(
    validateExchangeRatesInput([{ fromCurrency: 'USD', toCurrency: 'CNY', rate: '-1', rateDate: '' }]).ok,
    false,
  );
  assert.equal(
    validateExchangeRatesInput([{ fromCurrency: 'USD', toCurrency: 'CNY', rate: '7.2', rateDate: '2026-12-22' }]).ok,
    true,
  );

  // 比价列 / 澄清问题 / 供应商联系人 / UUID 数组
  assert.equal(validateComparisonColumnsInput('bad').ok, false);
  assert.equal(validateClarificationQuestionsInput('bad').ok, false);
  assert.equal(validateClarificationQuestionsInput([{ question: 123 }]).ok, false);
  assert.equal(validateSupplierContactsInput('bad').ok, false);
  assert.equal(validateSupplierContactsInput([{ name: 123 }]).ok, false);
  assert.equal(parseUuidArray('not-array', 'ids', { required: true }).ok, false);

  // 草稿并发锁与结构校验 + 编辑器恢复闭环测试
  assert.equal(validateSaveProposalDraftInput({ draftPayload: { lines: [] } }).ok, false);
  assert.equal(validateSaveProposalDraftInput({ expectedLockVersion: 0, draftPayload: { lines: [] } }).ok, false);
  assert.equal(validateSaveProposalDraftInput({ expectedLockVersion: 1, draftPayload: { lines: 'bad' } }).ok, false);
  assert.equal(validateSaveProposalDraftInput({ expectedLockVersion: 1, draftPayload: { minorUnit: 5, lines: [] } }).ok, false);
  assert.equal(
    validateSaveProposalDraftInput({
      expectedLockVersion: 1,
      draftPayload: { lines: [{ itemLinks: 'bad' }] },
    }).ok,
    false,
  );
  // 缺少 itemLinks 的草稿通过校验后，编辑器规范化恢复绝不崩溃
  const minimalDraftRes = validateSaveProposalDraftInput({
    expectedLockVersion: 1,
    draftPayload: { lines: [{ lineNo: 1, supplierItemName: '破碎机' }] },
  });
  assert.equal(minimalDraftRes.ok, true);
  const restored = normalizeDraftLinesForRestore(minimalDraftRes.value?.draftPayload);
  assert.equal(restored.length, 1);
  assert.equal(restored[0].supplierItemName, '破碎机');
  assert.deepEqual(restored[0].itemLinks, []);
  assert.equal(validateSaveProposalDraftInput({ expectedLockVersion: 2, draftPayload: null }).ok, true);

  // P1-4: 拒绝数字型 taxRate / quantityNum / unitPriceDecimal，且编辑器恢复对历史异常类型零崩溃
  assert.equal(validateSaveProposalDraftInput({ expectedLockVersion: 1, draftPayload: { taxRate: 13 } }).ok, false);
  assert.equal(
    validateSaveProposalDraftInput({
      expectedLockVersion: 1,
      draftPayload: { lines: [{ supplierItemName: '主机', quantityNum: 1 }] },
    }).ok,
    false,
  );
  assert.equal(
    validateSaveProposalDraftInput({
      expectedLockVersion: 1,
      draftPayload: { lines: [{ supplierItemName: '主机', unitPriceDecimal: 123 }] },
    }).ok,
    false,
  );
  const restoredLegacy = normalizeDraftLinesForRestore({
    lines: [{ lineNo: 1, supplierItemName: '主机', quantityNum: 1, unitPriceDecimal: 123 }],
  });
  assert.equal(restoredLegacy[0].quantityNum, null);
  assert.equal(restoredLegacy[0].unitPriceDecimal, null);

  // P1-5 / P1-6 / P1-7 / P1-8: 显式 null 不得跳过乐观锁；updatePackageItems 缺 itemIds 拒绝；正式发布与 verifyManual 零 TypeError
  assert.equal(parsePositiveSafeInt(undefined, 'expectedLockVersion').ok, true);
  assert.equal(parsePositiveSafeInt(null, 'expectedLockVersion').ok, false);
  assert.equal(parseUuidArray(undefined, 'itemIds', { allowUndefined: false }).ok, false);
  assert.deepEqual(parseUuidArray([], 'itemIds', { allowUndefined: false }), { ok: true, value: [] });
  assert.equal(validateDocumentLinksInput([{ documentId: 'not-a-uuid' }]).ok, false);

  assert.equal(validatePublishProposalBodyStructure({ lines: [null], documentLinks: [] }).ok, false);
  assert.equal(
    validatePublishProposalBodyStructure({
      lines: [{ lineNo: 1, supplierItemName: 123, itemLinks: [] }],
      documentLinks: [],
    }).ok,
    false,
  );
  assert.equal(
    validatePublishProposalBodyStructure({
      lines: [{ lineNo: 1, supplierItemName: '主机', itemLinks: [null] }],
      documentLinks: [],
    }).ok,
    false,
  );
  assert.equal(
    validatePublishProposalBodyStructure({
      lines: [{ lineNo: 1, supplierItemName: '主机', itemLinks: [] }],
      documentLinks: [{ documentId: 'bad', purposes: ['quote'] }],
    }).ok,
    false,
  );

  // 真实触发 verifyManual 的附件校验分支（rowCount=1 且 lines 有 1 条合法行，确保非假通过）
  assert.throws(
    () =>
      verifyManual({
        lines: [
          {
            lineNo: 1,
            responseType: 'offered',
            pricingRole: 'single_item',
            supplierItemName: '主机',
            supplierLineTotalMinor: '100',
            itemLinks: [],
          },
        ],
        manualCheck: { rowCount: 1, totalMinor: '100' },
        documentLinks: [{} as never],
      } as never),
    /正式报价须关联厂家原件/,
  );
  assert.throws(
    () =>
      verifyManual({
        lines: [null as never],
        manualCheck: { rowCount: 1, totalMinor: '100' },
        documentLinks: [{ documentId: 'd28f8f54-1460-43fb-aef7-f5bf693a17c4', purposes: ['quote'] }],
      } as never),
    /请填写合法的报价明细/,
  );

  // P1-1 (Round 4): 附件用途与共享枚举 DOCUMENT_PURPOSES 唯一对齐，绝不丢失 clarification_reply 等合法用途，且写侧拒绝空数组/非法标签
  assert.equal(
    validateSaveProposalDraftInput({
      expectedLockVersion: 1,
      draftPayload: { documentLinks: [{ documentId: '11111111-1111-4111-8111-111111111111' }] },
    }).ok,
    false,
  );
  assert.equal(
    validateSaveProposalDraftInput({
      expectedLockVersion: 1,
      draftPayload: { documentLinks: [{ documentId: '11111111-1111-4111-8111-111111111111', purposes: [] }] },
    }).ok,
    false,
  );
  assert.equal(
    validateSaveProposalDraftInput({
      expectedLockVersion: 1,
      draftPayload: { documentLinks: [{ documentId: '11111111-1111-4111-8111-111111111111', purposes: ['invalid_tag'] }] },
    }).ok,
    false,
  );
  assert.equal(
    validateSaveProposalDraftInput({
      expectedLockVersion: 1,
      draftPayload: {
        documentLinks: [{ documentId: '11111111-1111-4111-8111-111111111111', purposes: ['quote', 'clarification_reply'] }],
      },
    }).ok,
    true,
  );
  const normalizedDraftDocs = normalizeDraftDocumentLinksForRestore([
    { documentId: '11111111-1111-4111-8111-111111111111' },
    {
      documentId: '22222222-2222-4222-8222-222222222222',
      purposes: [
        'quote',
        'tech_agreement',
        'clarification_reply',
        'clarification_letter',
        'requirement_spec',
        'rfq_outbound',
        'other',
        'drawing',
        'commercial_terms',
        'invalid_tag',
        123,
      ],
    },
    null,
  ]);
  assert.deepEqual(normalizedDraftDocs, [
    { documentId: '11111111-1111-4111-8111-111111111111', purposes: [] },
    {
      documentId: '22222222-2222-4222-8222-222222222222',
      purposes: [
        'quote',
        'tech_agreement',
        'clarification_reply',
        'clarification_letter',
        'requirement_spec',
        'rfq_outbound',
        'other',
      ],
    },
  ]);
  assert.equal(normalizedDraftDocs[0].purposes.includes('quote'), false);

  // P1-1 (Round 5): 同一附件重复关联时，写侧拒绝重复 documentId，前端历史恢复合并用途零丢失
  assert.equal(
    validateSaveProposalDraftInput({
      expectedLockVersion: 1,
      draftPayload: {
        documentLinks: [
          { documentId: '11111111-1111-4111-8111-111111111111', purposes: ['quote'] },
          { documentId: '11111111-1111-4111-8111-111111111111', purposes: ['clarification_reply'] },
        ],
      },
    }).ok,
    false,
  );
  assert.deepEqual(
    normalizeDraftDocumentLinksForRestore([
      { documentId: '11111111-1111-4111-8111-111111111111', purposes: ['quote'] },
      { documentId: '11111111-1111-4111-8111-111111111111', purposes: ['clarification_reply', 'quote'] },
    ]),
    [{ documentId: '11111111-1111-4111-8111-111111111111', purposes: ['quote', 'clarification_reply'] }],
  );

  // P1-3 (Round 4): 畸形 commercialConditions 在草稿/发布校验拦截，历史恢复与比价引擎均零 TypeError
  assert.equal(
    validateSaveProposalDraftInput({
      expectedLockVersion: 1,
      draftPayload: {
        commercialConditions: [{ ruleType: 'requires_lines', requiredLineIds: 'bad' }],
      },
    }).ok,
    false,
  );
  const restoredConds = normalizeDraftCommercialConditionsForRestore([
    { ruleType: 'requires_lines', requiredLineIds: 'bad', note: '历史脏数据' },
    { ruleType: 'requires_full_proposal', targetLineId: 'l1' },
    { ruleType: 'unknown_rule' },
    null,
  ]);
  assert.equal(restoredConds.length, 4);
  assert.equal(restoredConds[0].ruleType, 'unclear');
  assert.deepEqual(restoredConds[1], { ruleType: 'requires_full_proposal', targetLineId: 'l1' });
  assert.equal(restoredConds[2].ruleType, 'unclear');
  assert.equal(restoredConds[3].ruleType, 'unclear');
  assert.equal(normalizeDraftCommercialConditionsForRestore({ ruleType: 'unclear' })[0].ruleType, 'unclear');

  // P1-2 (Round 6): 同一 UUID 大小写不同写侧判重拒绝（400），前端历史恢复按小写合并用途零丢失
  assert.equal(
    validateSaveProposalDraftInput({
      expectedLockVersion: 1,
      draftPayload: {
        documentLinks: [
          { documentId: 'abcdefab-1111-4111-8111-111111111111', purposes: ['quote'] },
          { documentId: 'ABCDEFAB-1111-4111-8111-111111111111', purposes: ['clarification_reply'] },
        ],
      },
    }).ok,
    false,
  );
  assert.equal(
    validatePublishProposalBodyStructure({
      lines: [
        {
          lineNo: 1,
          responseType: 'offered',
          pricingRole: 'single_item',
          supplierItemName: '主机',
          supplierLineTotalMinor: '100',
          itemLinks: [],
        },
      ],
      documentLinks: [
        { documentId: 'abcdefab-1111-4111-8111-111111111111', purposes: ['quote'] },
        { documentId: 'ABCDEFAB-1111-4111-8111-111111111111', purposes: ['clarification_reply'] },
      ],
    }).ok,
    false,
  );
  assert.deepEqual(
    normalizeDraftDocumentLinksForRestore([
      { documentId: 'abcdefab-1111-4111-8111-111111111111', purposes: ['quote'] },
      { documentId: 'ABCDEFAB-1111-4111-8111-111111111111', purposes: ['clarification_reply'] },
    ]),
    [{ documentId: 'abcdefab-1111-4111-8111-111111111111', purposes: ['quote', 'clarification_reply'] }],
  );

  // P0-3 / P1-1 (Round 6): readCommercialConditionsSafely 读侧 fail-closed 规整，阻断 ['a', null] / ['a', 42] / 顶层非数组对象
  assert.equal(readCommercialConditionsSafely({ ruleType: 'unclear' })[0].ruleType, 'unclear');
  assert.equal(readCommercialConditionsSafely([null])[0].ruleType, 'unclear');
  assert.equal(
    readCommercialConditionsSafely([{ ruleType: 'requires_lines', requiredLineIds: ['a', null] }])[0].ruleType,
    'unclear',
  );
  assert.equal(
    readCommercialConditionsSafely([{ ruleType: 'requires_lines', requiredLineIds: ['a', 42] }])[0].ruleType,
    'unclear',
  );
  // 即使历史库直接把 requiredLineIds: "bad" 送入比价引擎，也绝不抛 TypeError，而是阻断组合
  const badCondEval = evaluateComparisonMatrix({
    scopeMode: 'custom_items',
    targetItems: [itemA1],
    columns: [
      makeCol({
        lines: [
          makeLine({
            id: 'l-bc',
            supplierLineTotalMinor: '100000',
            itemLinks: [{ id: 'lk-bc', quoteLineId: 'l-bc', projectItemId: 'item-a1', itemCode: 'A1', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }],
          }),
        ],
      }),
    ],
    columnMetaByVersionId: {
      'ver-a1': {
        scopeRevisionByItemId: { 'item-a1': 'rev-a1' },
        currentScopeItemIds: ['item-a1'],
        appendedItemIds: [],
        commercialConditions: [{ ruleType: 'requires_lines', requiredLineIds: 'bad' as never }],
        commercialTerms: { freight: '含', installation: '含' },
      },
    },
    selectedLines: [{ quoteLineId: 'l-bc' }],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [],
  });
  assert.equal(badCondEval.combination.isCombinationValid, false);
  assert.ok(badCondEval.combination.warnings.some((w) => w.code === 'COMMERCIAL_CONDITION_UNMET'));

  // P1-2 (Round 5): 历史脏商务条件（null / targetLineId:13 / ruleType:"bogus"）零 TypeError 且严禁静默放行
  for (const dirtyConditions of [
    [null],
    [{ ruleType: 'unclear', targetLineId: 13 }],
    [{ ruleType: 'bogus' }],
  ]) {
    const dirtyEval = evaluateComparisonMatrix({
      scopeMode: 'custom_items',
      targetItems: [itemA1],
      columns: [
        makeCol({
          lines: [
            makeLine({
              id: 'l-bc',
              supplierLineTotalMinor: '100000',
              itemLinks: [{ id: 'lk-bc', quoteLineId: 'l-bc', projectItemId: 'item-a1', itemCode: 'A1', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }],
            }),
          ],
        }),
      ],
      columnMetaByVersionId: {
        'ver-a1': {
          scopeRevisionByItemId: { 'item-a1': 'rev-a1' },
          currentScopeItemIds: ['item-a1'],
          appendedItemIds: [],
          commercialConditions: dirtyConditions as never,
          commercialTerms: { freight: '含', installation: '含' },
        },
      },
      selectedLines: [{ quoteLineId: 'l-bc' }],
      comparisonCurrency: 'CNY',
      minorUnit: 2,
      exchangeRates: [],
    });
    assert.equal(dirtyEval.combination.isCombinationValid, false);
    assert.ok(dirtyEval.combination.warnings.some((w) => w.code === 'UNCLEAR_COMMERCIAL_CONDITION'));
  }

  // P1-3 (Round 3): 正式发布结构校验与 verifyManual 零 TypeError + 非法 UUID/税率/精度领域拦截
  const validManualLine = {
    id: 'base',
    lineNo: 1,
    responseType: 'offered',
    pricingRole: 'single_item',
    supplierItemName: '主机',
    supplierLineTotalMinor: '100',
    itemLinks: [],
  };
  const validDocLinks = [{ documentId: 'd28f8f54-1460-43fb-aef7-f5bf693a17c4', purposes: ['quote'] }];
  assert.equal(
    validatePublishProposalBodyStructure({
      lines: [
        validManualLine,
        {
          id: 'fee',
          lineNo: 2,
          responseType: 'offered',
          pricingRole: 'separate_fee',
          supplierItemName: '安装费',
          supplierLineTotalMinor: '20',
          requiredWithQuoteLineId: 'base',
          itemLinks: [],
        },
      ],
      documentLinks: validDocLinks,
      minorUnit: 2,
      taxRate: '0.13',
    }).ok,
    true,
  );
  assert.equal(
    validatePublishProposalBodyStructure({
      lines: [{ ...validManualLine, partKind: 'accessory', accessoryParentCode: 123 }],
      documentLinks: validDocLinks,
    }).ok,
    false,
  );
  assert.equal(
    validatePublishProposalBodyStructure({
      lines: [{ ...validManualLine, groupCodes: { length: 2 } }],
      documentLinks: validDocLinks,
    }).ok,
    false,
  );
  assert.equal(
    validatePublishProposalBodyStructure({
      lines: [{ ...validManualLine, sourceDocumentId: 'bad' }],
      documentLinks: validDocLinks,
    }).ok,
    false,
  );
  assert.equal(
    validatePublishProposalBodyStructure({
      lines: [{ ...validManualLine, requiredWithQuoteLineId: 'bad' }],
      documentLinks: validDocLinks,
    }).ok,
    false,
  );
  assert.equal(
    validatePublishProposalBodyStructure({
      lines: [validManualLine],
      documentLinks: validDocLinks,
      basedOnScopeCorrespondenceId: 'bad',
    }).ok,
    false,
  );
  // P1-3 (Round 5): 正式发布拒绝显式 expectedLockVersion: null、空串 UUID 与非布尔 clearDraft
  assert.equal(
    validatePublishProposalBodyStructure({
      lines: [validManualLine],
      documentLinks: validDocLinks,
      expectedLockVersion: null,
    }).ok,
    false,
  );
  assert.equal(
    validatePublishProposalBodyStructure({
      lines: [validManualLine],
      documentLinks: validDocLinks,
      basedOnScopeCorrespondenceId: '',
    }).ok,
    false,
  );
  assert.equal(
    validatePublishProposalBodyStructure({
      lines: [validManualLine],
      documentLinks: validDocLinks,
      clearDraft: 'false',
    }).ok,
    false,
  );
  assert.equal(
    validatePublishProposalBodyStructure({
      lines: [validManualLine],
      documentLinks: validDocLinks,
      taxRate: 13,
    }).ok,
    false,
  );
  assert.equal(
    validatePublishProposalBodyStructure({
      lines: [validManualLine],
      documentLinks: validDocLinks,
      minorUnit: 1.5,
    }).ok,
    false,
  );
  assert.equal(
    validatePublishProposalBodyStructure({
      lines: [{ ...validManualLine, unitPriceDecimal: 'not-a-number' }],
      documentLinks: validDocLinks,
    }).ok,
    false,
  );
  assert.equal(
    validatePublishProposalBodyStructure({
      lines: [{ ...validManualLine, quantityNum: 'abc', unitPriceDecimal: '64000', supplierLineTotalMinor: '6400000' }],
      documentLinks: validDocLinks,
    }).ok,
    false,
  );
  assert.equal(
    validatePublishProposalBodyStructure({
      lines: [{ ...validManualLine, itemLinks: [{ projectItemId: 'd28f8f54-1460-43fb-aef7-f5bf693a17c4', offeredQtyNum: 'abc' }] }],
      documentLinks: validDocLinks,
    }).ok,
    false,
  );
  assert.equal(
    validatePublishProposalBodyStructure({
      lines: [validManualLine],
      documentLinks: validDocLinks,
      commercialConditions: [{ ruleType: 'requires_lines', requiredLineIds: 'bad' }],
    }).ok,
    false,
  );
  // verifyManual 直接调用防御：不抛 TypeError 或原始 Error 500
  assert.throws(
    () =>
      verifyManual({
        lines: [{ ...validManualLine, quantityNum: 'abc', unitPriceDecimal: '64000', supplierLineTotalMinor: '6400000' }],
        manualCheck: { rowCount: 1, totalMinor: '6400000' },
        documentLinks: validDocLinks,
      } as never),
    /原报数量或单价格式有误/,
  );
  assert.throws(
    () =>
      verifyManual({
        lines: [{ ...validManualLine, partKind: 'accessory', accessoryParentCode: 123 as never }],
        manualCheck: { rowCount: 1, totalMinor: '100' },
        documentLinks: validDocLinks,
      } as never),
    /配套指向异常/,
  );
  assert.throws(
    () =>
      verifyManual({
        lines: [{ ...validManualLine, groupCodes: { length: 2 } as never }],
        manualCheck: { rowCount: 1, totalMinor: '100' },
        documentLinks: validDocLinks,
      } as never),
    /合报编号格式有误/,
  );

  // P1-1 (Round 3): 全景已报价厂家数精准统计（排除未填价 / 仅构成说明 / 仅关联独立费用 / 不供 / 仅技术回复；保留免费与已含）
  const panoramaItem = {
    projectItemId: 'item-p1',
    itemCode: 'P1',
    name: '球磨机',
    itemKind: 'demand' as const,
    parentId: null,
    categoryPath: '磨矿',
    modelSpec: null,
    quantityRaw: '1台',
    quantityNum: '1',
    unit: '台',
    currentRevisionId: 'rev-p1',
    currentRevisionNo: 1,
  };
  const makePanoramaCol = (supId: string, verId: string, lines: QuoteLineDto[]) =>
    makeCol({
      invitationId: `inv-${supId}`,
      supplierId: supId,
      supplierName: supId,
      proposalId: `prop-${supId}`,
      proposalVersionId: verId,
      latestAvailableVersionId: verId,
      lines,
    });
  const normalCol = makePanoramaCol('sup-ok', 'ver-ok', [
    makeLine({
      id: 'l-ok',
      proposalVersionId: 'ver-ok',
      supplierLineTotalMinor: '500000',
      itemLinks: [{ id: 'lk-ok', quoteLineId: 'l-ok', projectItemId: 'item-p1', itemCode: 'P1', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }],
    }),
  ]);
  const panoramaCases: Array<{ name: string; col: ComparisonColumnView; expectedCount: number }> = [
    {
      name: '明确不供',
      expectedCount: 1,
      col: makePanoramaCol('sup-b', 'ver-b', [
        makeLine({ id: 'lb', proposalVersionId: 'ver-b', responseType: 'not_offered', supplierLineTotalMinor: null, itemLinks: [{ id: 'lkb', quoteLineId: 'lb', projectItemId: 'item-p1', itemCode: 'P1', coverageRole: 'supply_primary', offeredQtyRaw: null, offeredQtyNum: null, offeredUnit: null }] }),
      ]),
    },
    {
      name: '仅技术回复',
      expectedCount: 1,
      col: makePanoramaCol('sup-b', 'ver-b', [
        makeLine({ id: 'lb', proposalVersionId: 'ver-b', responseType: 'tech_only', supplierLineTotalMinor: null, itemLinks: [{ id: 'lkb', quoteLineId: 'lb', projectItemId: 'item-p1', itemCode: 'P1', coverageRole: 'supply_primary', offeredQtyRaw: null, offeredQtyNum: null, offeredUnit: null }] }),
      ]),
    },
    {
      name: '合价为空/价格未知',
      expectedCount: 1,
      col: makePanoramaCol('sup-b', 'ver-b', [
        makeLine({ id: 'lb', proposalVersionId: 'ver-b', supplierLineTotalMinor: null, computedLineTotalMinor: null, itemLinks: [{ id: 'lkb', quoteLineId: 'lb', projectItemId: 'item-p1', itemCode: 'P1', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }] }),
      ]),
    },
    {
      name: '仅构成说明 info_breakdown',
      expectedCount: 1,
      col: makePanoramaCol('sup-b', 'ver-b', [
        makeLine({ id: 'lb', proposalVersionId: 'ver-b', pricingRole: 'info_breakdown', supplierLineTotalMinor: '100000', itemLinks: [{ id: 'lkb', quoteLineId: 'lb', projectItemId: 'item-p1', itemCode: 'P1', coverageRole: 'info_reference', offeredQtyRaw: null, offeredQtyNum: null, offeredUnit: null }] }),
      ]),
    },
    {
      name: '仅关联独立费用 separate_fee',
      expectedCount: 1,
      col: makePanoramaCol('sup-b', 'ver-b', [
        makeLine({ id: 'lb', proposalVersionId: 'ver-b', pricingRole: 'separate_fee', feeBindingMode: 'independent', supplierLineTotalMinor: '20000', itemLinks: [{ id: 'lkb', quoteLineId: 'lb', projectItemId: 'item-p1', itemCode: 'P1', coverageRole: 'info_reference', offeredQtyRaw: null, offeredQtyNum: null, offeredUnit: null }] }),
      ]),
    },
    {
      name: '普通设备合价 0 元',
      expectedCount: 1,
      col: makePanoramaCol('sup-b', 'ver-b', [
        makeLine({ id: 'lb', proposalVersionId: 'ver-b', supplierLineTotalMinor: '0', itemLinks: [{ id: 'lkb', quoteLineId: 'lb', projectItemId: 'item-p1', itemCode: 'P1', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }] }),
      ]),
    },
    {
      name: '普通设备合价负值',
      expectedCount: 1,
      col: makePanoramaCol('sup-b', 'ver-b', [
        makeLine({ id: 'lb', proposalVersionId: 'ver-b', supplierLineTotalMinor: '-500', itemLinks: [{ id: 'lkb', quoteLineId: 'lb', projectItemId: 'item-p1', itemCode: 'P1', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }] }),
      ]),
    },
    {
      name: '合法免费供货 free_of_charge',
      expectedCount: 2,
      col: makePanoramaCol('sup-b', 'ver-b', [
        makeLine({ id: 'lb', proposalVersionId: 'ver-b', pricingRole: 'free_of_charge', supplierLineTotalMinor: '0', itemLinks: [{ id: 'lkb', quoteLineId: 'lb', projectItemId: 'item-p1', itemCode: 'P1', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }] }),
      ]),
    },
    {
      name: '合法已含供货 included_in_line',
      expectedCount: 2,
      col: makePanoramaCol('sup-b', 'ver-b', [
        makeLine({ id: 'lb', proposalVersionId: 'ver-b', pricingRole: 'included_in_line', supplierLineTotalMinor: null, itemLinks: [{ id: 'lkb', quoteLineId: 'lb', projectItemId: 'item-p1', itemCode: 'P1', coverageRole: 'supply_included', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }] }),
      ]),
    },
  ];
  for (const tc of panoramaCases) {
    const evalRes = evaluateComparisonMatrix({
      scopeMode: 'custom_items',
      targetItems: [panoramaItem],
      columns: [normalCol, tc.col],
      columnMetaByVersionId: {
        'ver-ok': { scopeRevisionByItemId: { 'item-p1': 'rev-p1' }, currentScopeItemIds: ['item-p1'], appendedItemIds: [], commercialConditions: [], commercialTerms: { freight: '含', installation: '含' } },
        'ver-b': { scopeRevisionByItemId: { 'item-p1': 'rev-p1' }, currentScopeItemIds: ['item-p1'], appendedItemIds: [], commercialConditions: [], commercialTerms: { freight: '含', installation: '含' } },
      },
      selectedLines: [],
      comparisonCurrency: 'CNY',
      minorUnit: 2,
      exchangeRates: [],
    });
    const row = evalRes.targetItems[0];
    const count = countDistinctSuppliers(evalRes.columns.filter((c) => hasQuotedOfferForRow(row, c)));
    assert.equal(count, tc.expectedCount, `全景已报价家数不符：${tc.name}`);
  }
});

test('P1/P2 收口：多层祖先折叠、涨跌幅四舍五入、复合出处解析、上海时区日期与零 rose 残留', () => {
  // 多层祖先折叠（折叠爷爷节点 -> 父级和孙级一并隐藏，防环）
  const parentById = new Map<string, string | null>([
    ['grandparent', null],
    ['parent', 'grandparent'],
    ['child', 'parent'],
    ['cycleA', 'cycleB'],
    ['cycleB', 'cycleA'],
  ]);
  const collapsed = new Set(['grandparent']);
  assert.equal(hasCollapsedAncestor('grandparent', parentById, collapsed), false);
  assert.equal(hasCollapsedAncestor('parent', parentById, collapsed), true);
  assert.equal(hasCollapsedAncestor('child', parentById, collapsed), true);
  assert.equal(hasCollapsedAncestor('cycleA', parentById, collapsed), false);

  // 涨跌幅四舍五入（+1.99% -> 2.0%，-1.95% -> -2.0%，+1.94% -> 1.9%）
  assert.equal(computeDeltaPercentOneDecimal(199n, 10000n), 2);
  assert.equal(computeDeltaPercentOneDecimal(-195n, 10000n), -2);
  assert.equal(computeDeltaPercentOneDecimal(194n, 10000n), 1.9);
  assert.equal(computeDeltaPercentOneDecimal(100n, 0n), null);

  // 复合多页与中文多页出处解析
  const quotePdf = {
    id: 'doc-q',
    fileName: '甲_报价单.pdf',
    fileExt: 'pdf',
    links: [{ proposalVersionId: 'v', purposes: ['quote'] }],
  } as unknown as DocumentDto;
  const quoteXlsx = {
    id: 'doc-x',
    fileName: '甲_报价单.xlsx',
    fileExt: 'xlsx',
    links: [{ proposalVersionId: 'v', purposes: ['quote'] }],
  } as unknown as DocumentDto;
  assert.deepEqual(parseExplicitPageNumbers('报价P3，P8'), [3, 8]);
  assert.deepEqual(parseExplicitPageNumbers('报价P3、P8'), [3, 8]);
  assert.deepEqual(parseExplicitPageNumbers('第3、8页'), [3, 8]);
  assert.deepEqual(parseExplicitPageNumbers('第3页、第8页'), [3, 8]);
  assert.deepEqual(parseExplicitPageNumbers('P3，协议P8'), [3]);
  assert.equal(extractTrailingSourceClause('P3，协议P8'), '协议P8');
  assert.deepEqual(sourceLocation(quotePdf, '报价P3，P8').pages, [3, 8]);
  assert.equal(sourceLabel(quotePdf, '报价P3，P8'), '报价 P.3、8');
  assert.deepEqual(sourceLocation(quotePdf, '报价P3、P8').pages, [3, 8]);
  assert.deepEqual(sourceLocation(quotePdf, '第3、8页').pages, [3, 8]);
  assert.deepEqual(sourceLocation(quotePdf, '第3页、第8页').pages, [3, 8]);
  assert.equal(sourceLabel(quotePdf, '第3、8页'), '报价 P.3、8');
  assert.equal(
    sourceLabel(quoteXlsx, '设备一!第5行，说明见第8行'),
    '报价表 第5行（说明见第8行）',
  );

  // getTaskPins：报价P3，P8 生成两页定位且不把 P8 重复写进 clause
  const docsById = new Map<string, DocumentDto>([['doc-q', quotePdf]]);
  const task = {
    id: 't1',
    sourceDocumentId: 'doc-q',
    sourcePageRef: '报价P3，P8',
  } as unknown as ReviewTask;
  const pins = getTaskPins(task, docsById);
  assert.deepEqual(
    pins.map((p) => p.page),
    [3, 8],
  );
  assert.equal(pins[0].clause, undefined);

  // 上海日期与日期时间：UTC 2026-12-21T18:30:00Z = 北京 2026-12-22 02:30
  assert.equal(formatShanghaiDate(new Date('2026-12-21T18:30:00.000Z')), '2026-12-22');
  assert.equal(formatShanghaiDate('2026-12-21T18:30:00.000Z'), '2026-12-22');
  assert.equal(formatShanghaiDateTime('2026-12-21T18:30:00.000Z'), '2026-12-22 02:30');
  assert.equal(formatShanghaiDate(new Date('2026-12-21T15:59:59.000Z')), '2026-12-21');

  // 架构护栏：业务页面零 rose-* 残留色
  const pagesRoot = path.resolve(process.cwd(), 'client/src/pages');
  const walk = (dir: string): string[] =>
    fs.readdirSync(dir, { withFileTypes: true }).flatMap((ent) => {
      const full = path.join(dir, ent.name);
      return ent.isDirectory() ? walk(full) : ent.name.endsWith('.tsx') || ent.name.endsWith('.ts') ? [full] : [];
    });
  for (const file of walk(pagesRoot)) {
    const content = fs.readFileSync(file, 'utf8');
    assert.doesNotMatch(content, /\b(?:bg|text|border|ring)-rose-\d+/, `${file} 不得残留 rose-* 色类`);
  }
});

test('Round 6 闭环：网页小计=组合=Excel 三端一致、筛选不绕过承价单元核验、脏商务条件零放行、已确认单位口径一致与 500×2 性能达标', () => {
  // 1) P0-1: 网页 summarizeScopedColumn 三端金额 100% 一致（不重复计必配费，免费设备不漏必配费）
  const baseMeta = {
    scopeRevisionByItemId: { 'item-a1': 'rev-a1', 'item-b2': 'rev-b2' },
    currentScopeItemIds: ['item-a1', 'item-b2'],
    appendedItemIds: [],
    commercialConditions: [],
    commercialTerms: { freight: '含', installation: '含' },
  };
  // 场景 A: A1(64,000) 含 B2，B2 共享设备关联必配安装费(6,000) -> 网页小计 = 70,000（绝非 76,000！）
  const colR6A = makeCol({
    proposalVersionId: 'ver-r6a',
    latestAvailableVersionId: 'ver-r6a',
    coverTotalMinor: '7000000',
    lines: [
      makeLine({ id: 'r6a-a1', proposalVersionId: 'ver-r6a', lineNo: 1, supplierItemName: 'A1主机', supplierLineTotalMinor: '6400000', itemLinks: [{ id: 'lk1', quoteLineId: 'r6a-a1', projectItemId: 'item-a1', itemCode: 'A1', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }] }),
      makeLine({ id: 'r6a-b2', proposalVersionId: 'ver-r6a', lineNo: 2, pricingRole: 'included_in_line', includedInQuoteLineId: 'r6a-a1', supplierItemName: 'B2配套', supplierLineTotalMinor: null, itemLinks: [{ id: 'lk2', quoteLineId: 'r6a-b2', projectItemId: 'item-b2', itemCode: 'B2', coverageRole: 'supply_included', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }] }),
      makeLine({ id: 'r6a-fee', proposalVersionId: 'ver-r6a', lineNo: 3, pricingRole: 'separate_fee', feeBindingMode: 'mandatory', requiredWithQuoteLineId: null, supplierItemName: 'B2安装费', supplierLineTotalMinor: '600000', itemLinks: [{ id: 'lk3', quoteLineId: 'r6a-fee', projectItemId: 'item-b2', itemCode: 'B2', coverageRole: 'info_reference', offeredQtyRaw: null, offeredQtyNum: null, offeredUnit: null }] }),
    ],
  });
  const evalR6A = evaluateComparisonMatrix({
    scopeMode: 'custom_items',
    targetItems: [itemA1, itemB2],
    columns: [colR6A],
    columnMetaByVersionId: { 'ver-r6a': baseMeta },
    selectedLines: [{ quoteLineId: 'r6a-a1' }, { quoteLineId: 'r6a-fee' }],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [],
  });
  const sumR6A = summarizeScopedColumn(evalR6A.columns[0], evalR6A.targetItems);
  assert.equal(sumR6A.amountMinor, '7000000');
  assert.equal(evalR6A.combination.convertedTotalMinor, '7000000');

  // 场景 B: 必配费显式 requiredWithQuoteLineId 绑定已含 B2（同时有 B2 itemLink）-> 网页小计 = 70,000（绝非 76,000！）
  const colR6B = makeCol({
    proposalVersionId: 'ver-r6b',
    latestAvailableVersionId: 'ver-r6b',
    coverTotalMinor: '7000000',
    lines: [
      makeLine({ id: 'r6b-a1', proposalVersionId: 'ver-r6b', lineNo: 1, supplierItemName: 'A1主机', supplierLineTotalMinor: '6400000', itemLinks: [{ id: 'lk1', quoteLineId: 'r6b-a1', projectItemId: 'item-a1', itemCode: 'A1', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }] }),
      makeLine({ id: 'r6b-b2', proposalVersionId: 'ver-r6b', lineNo: 2, pricingRole: 'included_in_line', includedInQuoteLineId: 'r6b-a1', supplierItemName: 'B2配套', supplierLineTotalMinor: null, itemLinks: [{ id: 'lk2', quoteLineId: 'r6b-b2', projectItemId: 'item-b2', itemCode: 'B2', coverageRole: 'supply_included', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }] }),
      makeLine({ id: 'r6b-fee', proposalVersionId: 'ver-r6b', lineNo: 3, pricingRole: 'separate_fee', feeBindingMode: 'mandatory', requiredWithQuoteLineId: 'r6b-b2', supplierItemName: 'B2显式绑定安装费', supplierLineTotalMinor: '600000', itemLinks: [{ id: 'lk3', quoteLineId: 'r6b-fee', projectItemId: 'item-b2', itemCode: 'B2', coverageRole: 'info_reference', offeredQtyRaw: null, offeredQtyNum: null, offeredUnit: null }] }),
    ],
  });
  const evalR6B = evaluateComparisonMatrix({
    scopeMode: 'custom_items',
    targetItems: [itemA1, itemB2],
    columns: [colR6B],
    columnMetaByVersionId: { 'ver-r6b': baseMeta },
    selectedLines: [{ quoteLineId: 'r6b-a1' }, { quoteLineId: 'r6b-fee' }],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [],
  });
  assert.equal(summarizeScopedColumn(evalR6B.columns[0], evalR6B.targetItems).amountMinor, '7000000');

  // 场景 C: 免费 A1(0) + 显式绑定无独立 itemLinks 的必配费(6,000) -> 网页小计 = 6,000（绝非 0！）
  const colR6C = makeCol({
    proposalVersionId: 'ver-r6c',
    latestAvailableVersionId: 'ver-r6c',
    coverTotalMinor: '600000',
    lines: [
      makeLine({ id: 'r6c-a1', proposalVersionId: 'ver-r6c', lineNo: 1, pricingRole: 'free_of_charge', supplierItemName: 'A1免费设备', supplierLineTotalMinor: '0', itemLinks: [{ id: 'lk1', quoteLineId: 'r6c-a1', projectItemId: 'item-a1', itemCode: 'A1', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }] }),
      makeLine({ id: 'r6c-fee', proposalVersionId: 'ver-r6c', lineNo: 2, pricingRole: 'separate_fee', feeBindingMode: 'mandatory', requiredWithQuoteLineId: 'r6c-a1', supplierItemName: '必配安装费', supplierLineTotalMinor: '600000', itemLinks: [] }),
    ],
  });
  const evalR6C = evaluateComparisonMatrix({
    scopeMode: 'custom_items',
    targetItems: [itemA1],
    columns: [colR6C],
    columnMetaByVersionId: { 'ver-r6c': baseMeta },
    selectedLines: [{ quoteLineId: 'r6c-a1' }],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [],
  });
  assert.equal(summarizeScopedColumn(evalR6C.columns[0], evalR6C.targetItems).amountMinor, '600000');
  assert.equal(evalR6C.combination.convertedTotalMinor, '600000');

  // 2) P0-2: 仅筛 A1 时，承价单元内部完整性（已含 B2 数量不足 / 重复覆盖 / 需求已修订）均阻断组合成立！
  const itemB2Demand2 = { ...itemB2, quantityRaw: '2台', quantityNum: '2' };
  const colShortB2 = makeCol({
    proposalVersionId: 'ver-short',
    latestAvailableVersionId: 'ver-short',
    coverTotalMinor: '6400000',
    lines: [
      makeLine({ id: 's-a1', proposalVersionId: 'ver-short', lineNo: 1, supplierItemName: 'A1主机', supplierLineTotalMinor: '6400000', itemLinks: [{ id: 'lks1', quoteLineId: 's-a1', projectItemId: 'item-a1', itemCode: 'A1', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }] }),
      makeLine({ id: 's-b2', proposalVersionId: 'ver-short', lineNo: 2, pricingRole: 'included_in_line', includedInQuoteLineId: 's-a1', supplierItemName: '已含B2(1台)', quantityRaw: '1台', quantityNum: '1', unit: '台', supplierLineTotalMinor: null, itemLinks: [{ id: 'lks2', quoteLineId: 's-b2', projectItemId: 'item-b2', itemCode: 'B2', coverageRole: 'supply_included', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }] }),
    ],
  });
  const resShortOnlyA1 = evaluateComparisonMatrix({
    scopeMode: 'custom_items',
    targetItems: [itemA1],
    allProjectItems: [itemA1, itemB2Demand2],
    columns: [colShortB2],
    columnMetaByVersionId: { 'ver-short': baseMeta },
    selectedLines: [{ quoteLineId: 's-a1' }],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [],
  });
  assert.equal(resShortOnlyA1.combination.isCombinationValid, false);
  assert.ok(resShortOnlyA1.combination.warnings.some((w) => w.code === 'PARTIAL_OR_QTY_MISMATCH'));

  // 仅筛 A1：两条已含行重复覆盖 B2 -> 组合阻断（DUPLICATE_COVERAGE）
  const colDupB2 = makeCol({
    proposalVersionId: 'ver-dup',
    latestAvailableVersionId: 'ver-dup',
    coverTotalMinor: '6400000',
    lines: [
      makeLine({ id: 'd-a1', proposalVersionId: 'ver-dup', lineNo: 1, supplierItemName: 'A1主机', supplierLineTotalMinor: '6400000', itemLinks: [{ id: 'lkd1', quoteLineId: 'd-a1', projectItemId: 'item-a1', itemCode: 'A1', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }] }),
      makeLine({ id: 'd-b2-1', proposalVersionId: 'ver-dup', lineNo: 2, pricingRole: 'included_in_line', includedInQuoteLineId: 'd-a1', supplierItemName: '已含B2-1', supplierLineTotalMinor: null, itemLinks: [{ id: 'lkd2', quoteLineId: 'd-b2-1', projectItemId: 'item-b2', itemCode: 'B2', coverageRole: 'supply_included', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }] }),
      makeLine({ id: 'd-b2-2', proposalVersionId: 'ver-dup', lineNo: 3, pricingRole: 'included_in_line', includedInQuoteLineId: 'd-a1', supplierItemName: '已含B2-2', supplierLineTotalMinor: null, itemLinks: [{ id: 'lkd3', quoteLineId: 'd-b2-2', projectItemId: 'item-b2', itemCode: 'B2', coverageRole: 'supply_included', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }] }),
    ],
  });
  const resDupOnlyA1 = evaluateComparisonMatrix({
    scopeMode: 'custom_items',
    targetItems: [itemA1],
    allProjectItems: [itemA1, itemB2],
    columns: [colDupB2],
    columnMetaByVersionId: { 'ver-dup': baseMeta },
    selectedLines: [{ quoteLineId: 'd-a1' }],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [],
  });
  assert.equal(resDupOnlyA1.combination.isCombinationValid, false);
  assert.ok(resDupOnlyA1.combination.warnings.some((w) => w.code === 'DUPLICATE_COVERAGE'));

  // 仅筛 A1：已含 B2 需求已修订（scopeRev !== currentRevisionId）-> 组合阻断
  const resRevChangedOnlyA1 = evaluateComparisonMatrix({
    scopeMode: 'custom_items',
    targetItems: [itemA1],
    allProjectItems: [itemA1, { ...itemB2, currentRevisionId: 'rev-b2-new' }],
    columns: [colShortB2],
    columnMetaByVersionId: { 'ver-short': baseMeta },
    selectedLines: [{ quoteLineId: 's-a1' }],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [],
  });
  assert.equal(resRevChangedOnlyA1.combination.isCombinationValid, false);
  assert.ok(resRevChangedOnlyA1.combination.warnings.some((w) => w.code === 'PARTIAL_OR_QTY_MISMATCH'));

  // 3) P0-3: requiredLineIds 含 null/数字 或顶层非数组商务条件 -> 既阻断组合也排除最低价！
  for (const dirtyCond of [
    [{ ruleType: 'requires_lines', requiredLineIds: ['la', null] }],
    [{ ruleType: 'requires_lines', requiredLineIds: ['la', 42] }],
    { ruleType: 'unclear' },
  ]) {
    const colDirtyA = makeCol({
      invitationId: 'inv-da',
      supplierId: 'sup-da',
      supplierName: '甲厂',
      proposalId: 'prop-da',
      proposalVersionId: 'ver-da',
      latestAvailableVersionId: 'ver-da',
      coverTotalMinor: '6400000',
      lines: [
        makeLine({ id: 'la', proposalVersionId: 'ver-da', supplierLineTotalMinor: '6400000', itemLinks: [{ id: 'lkda', quoteLineId: 'la', projectItemId: 'item-a1', itemCode: 'A1', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }] }),
      ],
    });
    const colCleanB = makeCol({
      invitationId: 'inv-db',
      supplierId: 'sup-db',
      supplierName: '乙厂',
      proposalId: 'prop-db',
      proposalVersionId: 'ver-db',
      latestAvailableVersionId: 'ver-db',
      coverTotalMinor: '6800000',
      lines: [
        makeLine({ id: 'lb', proposalVersionId: 'ver-db', supplierLineTotalMinor: '6800000', itemLinks: [{ id: 'lkdb', quoteLineId: 'lb', projectItemId: 'item-a1', itemCode: 'A1', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }] }),
      ],
    });
    const resDirty = evaluateComparisonMatrix({
      scopeMode: 'custom_items',
      targetItems: [itemA1],
      columns: [colDirtyA, colCleanB],
      columnMetaByVersionId: {
        'ver-da': { ...baseMeta, commercialConditions: dirtyCond as never },
        'ver-db': baseMeta,
      },
      selectedLines: [{ quoteLineId: 'la' }],
      comparisonCurrency: 'CNY',
      minorUnit: 2,
      exchangeRates: [],
    });
    assert.equal(resDirty.combination.isCombinationValid, false);
    assert.ok(
      resDirty.targetItems[0].cellsByVersionId['ver-da'].riskFlags?.some(
        (f) => f.code === 'COMMERCIAL_CONDITION',
      ),
    );
    assert.ok(
      resDirty.targetItems[0].cellsByVersionId['ver-da'].awardBlockers?.includes('附带采购条件'),
    );
  }

  // 4) P1-3: 已含子项 confirmedUnit='台'（原报单位'套'）与另一家原报'台'口径一致，正常评最低价
  const colUnitConfirmed = makeCol({
    invitationId: 'inv-u1',
    supplierId: 'sup-u1',
    supplierName: '甲厂',
    proposalId: 'prop-u1',
    proposalVersionId: 'ver-u1',
    latestAvailableVersionId: 'ver-u1',
    coverTotalMinor: '6400000',
    lines: [
      makeLine({ id: 'u1-a1', proposalVersionId: 'ver-u1', lineNo: 1, supplierLineTotalMinor: '6400000', itemLinks: [{ id: 'lku1', quoteLineId: 'u1-a1', projectItemId: 'item-a1', itemCode: 'A1', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }] }),
      makeLine({ id: 'u1-b2', proposalVersionId: 'ver-u1', lineNo: 2, pricingRole: 'included_in_line', includedInQuoteLineId: 'u1-a1', unit: '套', confirmedUnit: '台', quantityRaw: '1套', quantityNum: '1', supplierLineTotalMinor: null, itemLinks: [{ id: 'lku2', quoteLineId: 'u1-b2', projectItemId: 'item-b2', itemCode: 'B2', coverageRole: 'supply_included', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '套' }] }),
    ],
  });
  const colUnitPlain = makeCol({
    invitationId: 'inv-u2',
    supplierId: 'sup-u2',
    supplierName: '乙厂',
    proposalId: 'prop-u2',
    proposalVersionId: 'ver-u2',
    latestAvailableVersionId: 'ver-u2',
    coverTotalMinor: '6800000',
    lines: [
      makeLine({ id: 'u2-a1', proposalVersionId: 'ver-u2', lineNo: 1, supplierLineTotalMinor: '6800000', itemLinks: [{ id: 'lku3', quoteLineId: 'u2-a1', projectItemId: 'item-a1', itemCode: 'A1', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }] }),
      makeLine({ id: 'u2-b2', proposalVersionId: 'ver-u2', lineNo: 2, pricingRole: 'included_in_line', includedInQuoteLineId: 'u2-a1', unit: '台', quantityRaw: '1台', quantityNum: '1', supplierLineTotalMinor: null, itemLinks: [{ id: 'lku4', quoteLineId: 'u2-b2', projectItemId: 'item-b2', itemCode: 'B2', coverageRole: 'supply_included', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }] }),
    ],
  });
  const resUnit = evaluateComparisonMatrix({
    scopeMode: 'custom_items',
    targetItems: [itemA1, itemB2],
    columns: [colUnitConfirmed, colUnitPlain],
    columnMetaByVersionId: { 'ver-u1': baseMeta, 'ver-u2': baseMeta },
    selectedLines: [],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [],
  });
  assert.deepEqual(resUnit.targetItems[0].lowestVersionIds, ['ver-u1']);

  // 5) P1-4: 500 台 × 2 家大规模比价性能回归护栏（O(N) 索引，须远低于 1.5s 交互预算）
  const perfItems = Array.from({ length: 500 }, (_, i) => ({
    projectItemId: `perf-item-${i}`,
    itemCode: `P-${String(i + 1).padStart(3, '0')}`,
    name: `设备${i + 1}`,
    itemKind: 'demand' as const,
    parentId: null,
    categoryPath: '主工艺',
    modelSpec: null,
    quantityRaw: '1台',
    quantityNum: '1',
    unit: '台',
    currentRevisionId: `rev-${i}`,
    currentRevisionNo: 1,
  }));
  const perfScopeRev = Object.fromEntries(perfItems.map((it) => [it.projectItemId, it.currentRevisionId!]));
  const perfScopeIds = perfItems.map((it) => it.projectItemId);
  const makePerfCol = (idx: number, baseMinor: number) =>
    makeCol({
      invitationId: `inv-p-${idx}`,
      supplierId: `sup-p-${idx}`,
      supplierName: `厂家${idx}`,
      proposalId: `prop-p-${idx}`,
      proposalVersionId: `ver-p-${idx}`,
      latestAvailableVersionId: `ver-p-${idx}`,
      lines: perfItems.map((it, i) =>
        makeLine({
          id: `lp-${idx}-${i}`,
          proposalVersionId: `ver-p-${idx}`,
          lineNo: i + 1,
          supplierItemName: it.name,
          supplierLineTotalMinor: String(baseMinor + i * 100),
          itemLinks: [
            {
              id: `lkp-${idx}-${i}`,
              quoteLineId: `lp-${idx}-${i}`,
              projectItemId: it.projectItemId,
              itemCode: it.itemCode,
              coverageRole: 'supply_primary',
              offeredQtyRaw: '1',
              offeredQtyNum: '1',
              offeredUnit: '台',
            },
          ],
        }),
      ),
    });
  const perfStart = performance.now();
  const perfRes = evaluateComparisonMatrix({
    scopeMode: 'selected_union',
    targetItems: perfItems,
    allProjectItems: perfItems,
    columns: [makePerfCol(1, 100000), makePerfCol(2, 120000)],
    columnMetaByVersionId: {
      'ver-p-1': { scopeRevisionByItemId: perfScopeRev, currentScopeItemIds: perfScopeIds, appendedItemIds: [], commercialConditions: [], commercialTerms: { freight: '含', installation: '含' } },
      'ver-p-2': { scopeRevisionByItemId: perfScopeRev, currentScopeItemIds: perfScopeIds, appendedItemIds: [], commercialConditions: [], commercialTerms: { freight: '含', installation: '含' } },
    },
    selectedLines: [],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [],
  });
  const perfElapsedMs = performance.now() - perfStart;
  assert.equal(perfRes.targetItems.length, 500);
  assert.deepEqual(perfRes.targetItems[0].lowestVersionIds, ['ver-p-1']);
  assert.ok(perfElapsedMs < 300, `500×2 比价耗时过长：${perfElapsedMs.toFixed(1)}ms（上限 300ms）`);
});

test('Round 7 闭环：整套必配费、共享费用唯一计费、跨单元重复覆盖、历史条件与失效引用、旧快照兼容、反向确认单位与 2000 深链 O(N) 性能', () => {
  const itemC3 = {
    projectItemId: 'item-c3',
    itemCode: 'C3',
    name: '电控箱',
    itemKind: 'demand' as const,
    parentId: null,
    categoryPath: '碎矿',
    modelSpec: null,
    quantityRaw: '1台',
    quantityNum: '1',
    unit: '台',
    currentRevisionId: 'rev-c3',
    currentRevisionNo: 1,
  };
  const metaABC = {
    scopeRevisionByItemId: { 'item-a1': 'rev-a1', 'item-b2': 'rev-b2', 'item-c3': 'rev-c3' },
    currentScopeItemIds: ['item-a1', 'item-b2', 'item-c3'],
    appendedItemIds: [],
    commercialConditions: [],
    commercialTerms: { freight: '含', installation: '含' },
  };

  // 1) P0-1: 整套报价 bundle_total (64,000) + 显式绑定无 itemLinks 的必配费 (6,000) -> 网页小计 = 70,000 == 组合 = 70,000！
  const colBundle = makeCol({
    proposalVersionId: 'ver-r7-bundle',
    latestAvailableVersionId: 'ver-r7-bundle',
    coverTotalMinor: '7000000',
    lines: [
      makeLine({
        id: 'b-main',
        proposalVersionId: 'ver-r7-bundle',
        lineNo: 1,
        pricingRole: 'bundle_total',
        supplierItemName: 'A1+B2整套',
        supplierLineTotalMinor: '6400000',
        itemLinks: [
          { id: 'lkb1', quoteLineId: 'b-main', projectItemId: 'item-a1', itemCode: 'A1', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' },
          { id: 'lkb2', quoteLineId: 'b-main', projectItemId: 'item-b2', itemCode: 'B2', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' },
        ],
      }),
      makeLine({
        id: 'b-fee',
        proposalVersionId: 'ver-r7-bundle',
        lineNo: 2,
        pricingRole: 'separate_fee',
        feeBindingMode: 'mandatory',
        requiredWithQuoteLineId: 'b-main',
        supplierItemName: '整套必配安装费',
        supplierLineTotalMinor: '600000',
        itemLinks: [],
      }),
    ],
  });
  const evalBundle = evaluateComparisonMatrix({
    scopeMode: 'custom_items',
    targetItems: [itemA1, itemB2],
    columns: [colBundle],
    columnMetaByVersionId: { 'ver-r7-bundle': metaABC },
    selectedLines: [{ quoteLineId: 'b-main' }],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [],
  });
  assert.equal(evalBundle.combination.isCombinationValid, true);
  assert.equal(evalBundle.combination.convertedTotalMinor, '7000000');
  assert.equal(summarizeScopedColumn(evalBundle.columns[0], evalBundle.targetItems).amountMinor, '7000000');

  // 2) P0-2: A1 (64,000) 含对 B2 的 info_reference，B2 (32,000) + B2 必配费 (6,000) -> A1 不抢占 B2 费用，网页小计 = 102,000（绝非 108,000！）
  const colInfoRef = makeCol({
    proposalVersionId: 'ver-r7-ref',
    latestAvailableVersionId: 'ver-r7-ref',
    coverTotalMinor: '10200000',
    lines: [
      makeLine({
        id: 'r-a1',
        proposalVersionId: 'ver-r7-ref',
        lineNo: 1,
        supplierItemName: 'A1主机',
        supplierLineTotalMinor: '6400000',
        itemLinks: [
          { id: 'lkr1', quoteLineId: 'r-a1', projectItemId: 'item-a1', itemCode: 'A1', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' },
          { id: 'lkr2', quoteLineId: 'r-a1', projectItemId: 'item-b2', itemCode: 'B2', coverageRole: 'info_reference', offeredQtyRaw: null, offeredQtyNum: null, offeredUnit: null },
        ],
      }),
      makeLine({
        id: 'r-b2',
        proposalVersionId: 'ver-r7-ref',
        lineNo: 2,
        supplierItemName: 'B2独立设备',
        supplierLineTotalMinor: '3200000',
        itemLinks: [
          { id: 'lkr3', quoteLineId: 'r-b2', projectItemId: 'item-b2', itemCode: 'B2', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' },
        ],
      }),
      makeLine({
        id: 'r-fee',
        proposalVersionId: 'ver-r7-ref',
        lineNo: 3,
        pricingRole: 'separate_fee',
        feeBindingMode: 'mandatory',
        supplierItemName: 'B2必配安装费',
        supplierLineTotalMinor: '600000',
        itemLinks: [
          { id: 'lkr4', quoteLineId: 'r-fee', projectItemId: 'item-b2', itemCode: 'B2', coverageRole: 'info_reference', offeredQtyRaw: null, offeredQtyNum: null, offeredUnit: null },
        ],
      }),
    ],
  });
  const evalInfoRef = evaluateComparisonMatrix({
    scopeMode: 'custom_items',
    targetItems: [itemA1, itemB2],
    columns: [colInfoRef],
    columnMetaByVersionId: { 'ver-r7-ref': metaABC },
    selectedLines: [{ quoteLineId: 'r-a1' }, { quoteLineId: 'r-b2' }, { quoteLineId: 'r-fee' }],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [],
  });
  assert.equal(evalInfoRef.combination.isCombinationValid, true);
  assert.equal(evalInfoRef.combination.convertedTotalMinor, '10200000');
  assert.equal(summarizeScopedColumn(evalInfoRef.columns[0], evalInfoRef.targetItems).amountMinor, '10200000');

  // 3) P0-3 + P0-2 跨承价单元共享费用：A1 (64k 含 B2) + C3 (20k 也含 B2) + B2 安装费 (6k)，仅筛 [A1, C3] -> 组合因跨单元重复购买 B2 阻断，且网页小计为 90,000（绝非 96,000！）
  const colCrossDup = makeCol({
    proposalVersionId: 'ver-r7-xdup',
    latestAvailableVersionId: 'ver-r7-xdup',
    coverTotalMinor: '9000000',
    lines: [
      makeLine({ id: 'x-a1', proposalVersionId: 'ver-r7-xdup', lineNo: 1, supplierItemName: 'A1主机', supplierLineTotalMinor: '6400000', itemLinks: [{ id: 'lkx1', quoteLineId: 'x-a1', projectItemId: 'item-a1', itemCode: 'A1', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }] }),
      makeLine({ id: 'x-b2-1', proposalVersionId: 'ver-r7-xdup', lineNo: 2, pricingRole: 'included_in_line', includedInQuoteLineId: 'x-a1', supplierItemName: 'B2(随A1)', supplierLineTotalMinor: null, itemLinks: [{ id: 'lkx2', quoteLineId: 'x-b2-1', projectItemId: 'item-b2', itemCode: 'B2', coverageRole: 'supply_included', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }] }),
      makeLine({ id: 'x-c3', proposalVersionId: 'ver-r7-xdup', lineNo: 3, supplierItemName: 'C3主机', supplierLineTotalMinor: '2000000', itemLinks: [{ id: 'lkx3', quoteLineId: 'x-c3', projectItemId: 'item-c3', itemCode: 'C3', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }] }),
      makeLine({ id: 'x-b2-2', proposalVersionId: 'ver-r7-xdup', lineNo: 4, pricingRole: 'included_in_line', includedInQuoteLineId: 'x-c3', supplierItemName: 'B2(随C3)', supplierLineTotalMinor: null, itemLinks: [{ id: 'lkx4', quoteLineId: 'x-b2-2', projectItemId: 'item-b2', itemCode: 'B2', coverageRole: 'supply_included', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }] }),
      makeLine({ id: 'x-fee', proposalVersionId: 'ver-r7-xdup', lineNo: 5, pricingRole: 'separate_fee', feeBindingMode: 'mandatory', supplierItemName: 'B2安装费', supplierLineTotalMinor: '600000', itemLinks: [{ id: 'lkx5', quoteLineId: 'x-fee', projectItemId: 'item-b2', itemCode: 'B2', coverageRole: 'info_reference', offeredQtyRaw: null, offeredQtyNum: null, offeredUnit: null }] }),
    ],
  });
  const evalCrossDup = evaluateComparisonMatrix({
    scopeMode: 'custom_items',
    targetItems: [itemA1, itemC3],
    allProjectItems: [itemA1, itemB2, itemC3],
    columns: [colCrossDup],
    columnMetaByVersionId: { 'ver-r7-xdup': metaABC },
    selectedLines: [{ quoteLineId: 'x-a1' }, { quoteLineId: 'x-c3' }, { quoteLineId: 'x-fee' }],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [],
  });
  assert.equal(evalCrossDup.combination.isCombinationValid, false);
  assert.ok(evalCrossDup.combination.warnings.some((w) => w.code === 'DUPLICATE_COVERAGE'));
  assert.equal(summarizeScopedColumn(evalCrossDup.columns[0], evalCrossDup.targetItems).amountMinor, '9000000');

  // 4) P0-4: 失效 targetLineId 绝不静默跳过；报价更正删除关联行绝不洗白原采购条件
  const deadUuid = '99999999-9999-4999-8999-999999999999';
  const colDeadTargetA = makeCol({
    invitationId: 'inv-dt1',
    supplierId: 'sup-dt1',
    supplierName: '甲厂',
    proposalId: 'prop-dt1',
    proposalVersionId: 'ver-dt1',
    latestAvailableVersionId: 'ver-dt1',
    coverTotalMinor: '6400000',
    lines: [makeLine({ id: 'dt-a1', proposalVersionId: 'ver-dt1', supplierLineTotalMinor: '6400000', itemLinks: [{ id: 'lkd1', quoteLineId: 'dt-a1', projectItemId: 'item-a1', itemCode: 'A1', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }] })],
  });
  const colDeadTargetB = makeCol({
    invitationId: 'inv-dt2',
    supplierId: 'sup-dt2',
    supplierName: '乙厂',
    proposalId: 'prop-dt2',
    proposalVersionId: 'ver-dt2',
    latestAvailableVersionId: 'ver-dt2',
    coverTotalMinor: '6800000',
    lines: [makeLine({ id: 'dt-b1', proposalVersionId: 'ver-dt2', supplierLineTotalMinor: '6800000', itemLinks: [{ id: 'lkd2', quoteLineId: 'dt-b1', projectItemId: 'item-a1', itemCode: 'A1', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }] })],
  });
  for (const conds of [
    readCommercialConditionsSafely([{ ruleType: 'requires_lines', targetLineId: deadUuid, requiredLineIds: ['dt-a1', null] }]),
    [{ ruleType: 'unclear' as const, targetLineId: deadUuid }],
  ]) {
    const resDead = evaluateComparisonMatrix({
      scopeMode: 'custom_items',
      targetItems: [itemA1],
      columns: [colDeadTargetA, colDeadTargetB],
      columnMetaByVersionId: {
        'ver-dt1': { ...metaABC, commercialConditions: conds },
        'ver-dt2': metaABC,
      },
      selectedLines: [{ quoteLineId: 'dt-a1' }],
      comparisonCurrency: 'CNY',
      minorUnit: 2,
      exchangeRates: [],
    });
    assert.equal(resDead.combination.isCombinationValid, false);
    assert.ok(
      resDead.targetItems[0].cellsByVersionId['ver-dt1'].riskFlags?.some(
        (f) => f.code === 'COMMERCIAL_CONDITION',
      ),
    );
    assert.ok(
      resDead.targetItems[0].cellsByVersionId['ver-dt1'].awardBlockers?.includes('附带采购条件'),
    );
  }
  // 报价更正删除关联行 -> 降级为 unclear，绝不返回空数组洗白条件！
  const preservedAfterDelete = preserveCommercialConditionsOnRevision(
    [{ ruleType: 'requires_lines', targetLineId: 'dt-a1', requiredLineIds: [deadUuid] }],
    new Set(['dt-a1']),
    new Set(['dt-a1', deadUuid]),
  );
  assert.equal(preservedAfterDelete.length, 1);
  assert.equal(preservedAfterDelete[0].ruleType, 'unclear');
  assert.equal(preservedAfterDelete[0].targetLineId, 'dt-a1');

  // 5) P1-1: 历史快照兼容（无 includedMandatoryFeeLineIds，旧组价仅含 1,000 直接费用，另含 6,000 已含子项费用 -> 保留 71,000，不误吞 6,000！）
  const legacySnapshotCol: Pick<ComparisonColumnView, 'proposalVersionId' | 'lines' | 'integrityHold'> = {
    proposalVersionId: 'ver-legacy',
    lines: [
      makeLine({ id: 'leg-a1', proposalVersionId: 'ver-legacy', lineNo: 1, supplierLineTotalMinor: '6400000', itemLinks: [{ id: 'l1', quoteLineId: 'leg-a1', projectItemId: 'item-a1', itemCode: 'A1', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }] }),
      makeLine({ id: 'leg-direct-fee', proposalVersionId: 'ver-legacy', lineNo: 2, pricingRole: 'separate_fee', feeBindingMode: 'mandatory', requiredWithQuoteLineId: 'leg-a1', supplierLineTotalMinor: '100000', itemLinks: [{ id: 'l2', quoteLineId: 'leg-direct-fee', projectItemId: 'item-a1', itemCode: 'A1', coverageRole: 'info_reference', offeredQtyRaw: null, offeredQtyNum: null, offeredUnit: null }] }),
      makeLine({ id: 'leg-b2', proposalVersionId: 'ver-legacy', lineNo: 3, pricingRole: 'included_in_line', includedInQuoteLineId: 'leg-a1', supplierLineTotalMinor: null, itemLinks: [{ id: 'l3', quoteLineId: 'leg-b2', projectItemId: 'item-b2', itemCode: 'B2', coverageRole: 'supply_included', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }] }),
      makeLine({ id: 'leg-b2-fee', proposalVersionId: 'ver-legacy', lineNo: 4, pricingRole: 'separate_fee', feeBindingMode: 'mandatory', supplierLineTotalMinor: '600000', itemLinks: [{ id: 'l4', quoteLineId: 'leg-b2-fee', projectItemId: 'item-b2', itemCode: 'B2', coverageRole: 'info_reference', offeredQtyRaw: null, offeredQtyNum: null, offeredUnit: null }] }),
    ],
  };
  const legacyRows = [
    {
      ...itemA1,
      cellsByVersionId: {
        'ver-legacy': {
          inScopeAtQuoteTime: true,
          inCurrentScope: true,
          isAppended: false,
          requirementChangedSinceScope: false,
          status: 'priced_single' as const,
          matchingLineIds: ['leg-a1', 'leg-direct-fee'],
          displayText: '组价 65000',
          lines: [
            { quoteLineId: 'leg-a1', pricingRole: 'single_item' as const, feeBindingMode: 'independent' as const, requiredWithQuoteLineId: null, deviationLevel: 'normal' as const, supplierItemName: 'A1', specText: null, quantityRaw: '1', unitPriceDecimal: null, lineTotalMinor: '6400000', groupTotalMinor: '6500000', displayText: '65000' },
            { quoteLineId: 'leg-direct-fee', pricingRole: 'separate_fee' as const, feeBindingMode: 'mandatory' as const, requiredWithQuoteLineId: 'leg-a1', deviationLevel: 'normal' as const, supplierItemName: '直接费', specText: null, quantityRaw: null, unitPriceDecimal: null, lineTotalMinor: '100000', displayText: '1000' },
          ],
        },
      },
    },
    {
      ...itemB2,
      cellsByVersionId: {
        'ver-legacy': {
          inScopeAtQuoteTime: true,
          inCurrentScope: true,
          isAppended: false,
          requirementChangedSinceScope: false,
          status: 'included_in_line' as const,
          matchingLineIds: ['leg-b2', 'leg-b2-fee'],
          displayText: '已含',
          lines: [
            { quoteLineId: 'leg-b2', pricingRole: 'included_in_line' as const, feeBindingMode: 'independent' as const, requiredWithQuoteLineId: null, deviationLevel: 'normal' as const, supplierItemName: 'B2', specText: null, quantityRaw: '1', unitPriceDecimal: null, lineTotalMinor: null, displayText: '已含' },
            { quoteLineId: 'leg-b2-fee', pricingRole: 'separate_fee' as const, feeBindingMode: 'mandatory' as const, requiredWithQuoteLineId: null, deviationLevel: 'normal' as const, supplierItemName: 'B2安装费', specText: null, quantityRaw: null, unitPriceDecimal: null, lineTotalMinor: '600000', displayText: '6000' },
          ],
        },
      },
    },
  ];
  assert.equal(summarizeScopedColumn(legacySnapshotCol, legacyRows).amountMinor, '7100000');

  // 6) P1-3: 反向确认单位冲突（原报'台'，但 confirmedUnit='套'，需求'台'）-> 阻断组合且不评最低价！
  const colBadConfirmed1 = makeCol({
    invitationId: 'inv-cu1',
    supplierId: 'sup-cu1',
    supplierName: '甲厂',
    proposalId: 'prop-cu1',
    proposalVersionId: 'ver-cu1',
    latestAvailableVersionId: 'ver-cu1',
    coverTotalMinor: '6400000',
    lines: [makeLine({ id: 'cu1', proposalVersionId: 'ver-cu1', unit: '台', confirmedUnit: '套', supplierLineTotalMinor: '6400000', itemLinks: [{ id: 'lkcu1', quoteLineId: 'cu1', projectItemId: 'item-a1', itemCode: 'A1', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }] })],
  });
  const colBadConfirmed2 = makeCol({
    invitationId: 'inv-cu2',
    supplierId: 'sup-cu2',
    supplierName: '乙厂',
    proposalId: 'prop-cu2',
    proposalVersionId: 'ver-cu2',
    latestAvailableVersionId: 'ver-cu2',
    coverTotalMinor: '6800000',
    lines: [makeLine({ id: 'cu2', proposalVersionId: 'ver-cu2', unit: '台', confirmedUnit: '套', supplierLineTotalMinor: '6800000', itemLinks: [{ id: 'lkcu2', quoteLineId: 'cu2', projectItemId: 'item-a1', itemCode: 'A1', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }] })],
  });
  const resBadConfirmed = evaluateComparisonMatrix({
    scopeMode: 'custom_items',
    targetItems: [itemA1],
    columns: [colBadConfirmed1, colBadConfirmed2],
    columnMetaByVersionId: { 'ver-cu1': metaABC, 'ver-cu2': metaABC },
    selectedLines: [{ quoteLineId: 'cu1' }],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [],
  });
  assert.equal(resBadConfirmed.combination.isCombinationValid, false);
  assert.equal(resBadConfirmed.targetItems[0].lowestVersionIds, undefined);

  // 7) P2-1: 2,000 层深已含链严格线性 O(N) 性能基准（< 100ms，彻底消除二次复杂度）
  const deepLines: QuoteLineDto[] = [
    makeLine({
      id: 'deep-0',
      proposalVersionId: 'ver-deep',
      lineNo: 1,
      supplierLineTotalMinor: '6400000',
      itemLinks: [{ id: 'lk-d0', quoteLineId: 'deep-0', projectItemId: 'item-a1', itemCode: 'A1', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }],
    }),
  ];
  for (let i = 1; i < 2000; i += 1) {
    deepLines.push(
      makeLine({
        id: `deep-${i}`,
        proposalVersionId: 'ver-deep',
        lineNo: i + 1,
        pricingRole: 'included_in_line',
        includedInQuoteLineId: `deep-${i - 1}`,
        supplierLineTotalMinor: null,
        itemLinks: [],
      }),
    );
  }
  const deepStart = performance.now();
  const deepRes = evaluateComparisonMatrix({
    scopeMode: 'custom_items',
    targetItems: [itemA1],
    columns: [makeCol({ proposalVersionId: 'ver-deep', latestAvailableVersionId: 'ver-deep', lines: deepLines })],
    columnMetaByVersionId: { 'ver-deep': metaABC },
    selectedLines: [],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [],
  });
  const deepElapsedMs = performance.now() - deepStart;
  assert.equal(deepRes.targetItems.length, 1);
  assert.ok(deepElapsedMs < 100, `2000 深链耗时过长：${deepElapsedMs.toFixed(1)}ms（上限 100ms）`);
});

test('Round 8–10 闭环：info_reference 全范围隔离与历史快照去重、Awards 候选/整套/拆量/试算与 0026/0031 全面对齐、2000 层稀疏深链 Excel 导出耗时达标', async () => {
  const itemA1 = {
    projectItemId: 'item-a1',
    parentId: null,
    itemCode: 'A1',
    name: '主机A1',
    itemKind: 'demand' as const,
    categoryPath: '碎矿',
    modelSpec: null,
    quantityRaw: '1台',
    quantityNum: '1',
    unit: '台',
    currentRevisionId: 'rev-a1',
    currentRevisionNo: 1,
  };
  const itemB2 = {
    projectItemId: 'item-b2',
    parentId: null,
    itemCode: 'B2',
    name: '配套B2',
    itemKind: 'demand' as const,
    categoryPath: '碎矿',
    modelSpec: null,
    quantityRaw: '1台',
    quantityNum: '1',
    unit: '台',
    currentRevisionId: 'rev-b2',
    currentRevisionNo: 1,
  };
  const metaAB = {
    scopeRevisionByItemId: { 'item-a1': 'rev-a1', 'item-b2': 'rev-b2' },
    currentScopeItemIds: ['item-a1', 'item-b2'],
    appendedItemIds: [],
    commercialConditions: [],
    commercialTerms: { freight: '含运费', installation: '含安装' },
  };

  // 1) P0: A1 (64,000) 对 B2 仅为 info_reference；B2 (32,000) + B2 必配安装费 (6,000)
  // 仅筛选 B2 时：网页范围小计 = 38,000（绝非 102,000）、组合 = 38,000、Excel Sheet 1/2 = 38,000 且 B2 单元格可参与单项评比
  const colInfoRef = makeCol({
    proposalVersionId: 'ver-r8-ref',
    latestAvailableVersionId: 'ver-r8-ref',
    coverTotalMinor: '10200000',
    lines: [
      makeLine({
        id: 'r8-a1',
        proposalVersionId: 'ver-r8-ref',
        lineNo: 1,
        supplierItemName: 'A1主机',
        supplierLineTotalMinor: '6400000',
        itemLinks: [
          { id: 'lk8-1', quoteLineId: 'r8-a1', projectItemId: 'item-a1', itemCode: 'A1', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' },
          { id: 'lk8-2', quoteLineId: 'r8-a1', projectItemId: 'item-b2', itemCode: 'B2', coverageRole: 'info_reference', offeredQtyRaw: null, offeredQtyNum: null, offeredUnit: null },
        ],
      }),
      makeLine({
        id: 'r8-b2',
        proposalVersionId: 'ver-r8-ref',
        lineNo: 2,
        supplierItemName: 'B2独立设备',
        supplierLineTotalMinor: '3200000',
        itemLinks: [
          { id: 'lk8-3', quoteLineId: 'r8-b2', projectItemId: 'item-b2', itemCode: 'B2', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' },
        ],
      }),
      makeLine({
        id: 'r8-fee',
        proposalVersionId: 'ver-r8-ref',
        lineNo: 3,
        pricingRole: 'separate_fee',
        feeBindingMode: 'mandatory',
        supplierItemName: 'B2必配安装费',
        supplierLineTotalMinor: '600000',
        itemLinks: [
          { id: 'lk8-4', quoteLineId: 'r8-fee', projectItemId: 'item-b2', itemCode: 'B2', coverageRole: 'info_reference', offeredQtyRaw: null, offeredQtyNum: null, offeredUnit: null },
        ],
      }),
    ],
  });

  const evalOnlyB2 = evaluateComparisonMatrix({
    scopeMode: 'custom_items',
    targetItems: [itemB2],
    allProjectItems: [itemA1, itemB2],
    columns: [colInfoRef],
    columnMetaByVersionId: { 'ver-r8-ref': metaAB },
    selectedLines: [{ quoteLineId: 'r8-b2' }, { quoteLineId: 'r8-fee' }],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [],
  });
  const b2Cell = evalOnlyB2.targetItems[0].cellsByVersionId['ver-r8-ref'];
  assert.ok(!b2Cell.matchingLineIds.includes('r8-a1'), 'A1 仅对 B2 作 info_reference，不得混入 B2 单元格匹配行');
  assert.equal(b2Cell.exclusionReason, undefined, 'B2 应可正常参评，不得被参考关联误判为供货范围不明确');
  assert.equal(b2Cell.comparableMinor, '3800000');
  assert.equal(evalOnlyB2.combination.isCombinationValid, true);
  assert.equal(evalOnlyB2.combination.convertedTotalMinor, '3800000');
  assert.equal(summarizeScopedColumn(evalOnlyB2.columns[0], evalOnlyB2.targetItems).amountMinor, '3800000');

  // 真实 Excel 回读校验：Sheet 1 范围小计 = 38,000、已选组合 = 38,000，Sheet 2 不含 A1主机
  const infoRefBuf = await renderComparisonWorkbook('仅筛B2参考关联校验', evalOnlyB2, { isLive: true });
  const infoRefBook = new ExcelJS.Workbook();
  await infoRefBook.xlsx.load(infoRefBuf as unknown as ArrayBuffer);
  const ws1 = infoRefBook.worksheets[0];
  const ws2 = infoRefBook.getWorksheet('报价明细台账')!;
  const ws1Text = JSON.stringify(ws1.getSheetValues());
  const ws2Text = JSON.stringify(ws2.getSheetValues());
  assert.doesNotMatch(ws2Text, /A1主机/);
  assert.match(ws2Text, /B2独立设备/);
  assert.match(ws2Text, /B2必配安装费/);
  assert.match(ws1Text, /范围小计\s*38,?000/);
  assert.match(ws1Text, /已选组合金额：38,?000/);
  assert.doesNotMatch(ws1Text, /范围小计\s*102,?000/);

  // 兜底校验（Round 9 P0-1）：真实 HEAD 历史冻结快照（无 includedMandatoryFeeLineIds，且旧引擎把 r8-fee 直接滚入 groupTotalMinor 甚至错误滚入参考主机 r8-a1）
  const legacyHeadB2Row = structuredClone(evalOnlyB2.targetItems[0]);
  legacyHeadB2Row.cellsByVersionId['ver-r8-ref'].lines = [
    {
      quoteLineId: 'r8-a1',
      pricingRole: 'single_item',
      feeBindingMode: 'independent',
      requiredWithQuoteLineId: null,
      deviationLevel: 'normal',
      supplierItemName: 'A1主机',
      specText: null,
      quantityRaw: '1',
      unitPriceDecimal: '64000',
      lineTotalMinor: '6400000',
      groupTotalMinor: '7000000',
      displayText: '组价 70,000 CNY',
    },
    {
      quoteLineId: 'r8-b2',
      pricingRole: 'single_item',
      feeBindingMode: 'independent',
      requiredWithQuoteLineId: null,
      deviationLevel: 'normal',
      supplierItemName: 'B2独立设备',
      specText: null,
      quantityRaw: '1',
      unitPriceDecimal: '32000',
      lineTotalMinor: '3200000',
      groupTotalMinor: '3800000',
      displayText: '组价 38,000 CNY',
    },
    {
      quoteLineId: 'r8-fee',
      pricingRole: 'separate_fee',
      feeBindingMode: 'mandatory',
      requiredWithQuoteLineId: null,
      deviationLevel: 'normal',
      supplierItemName: 'B2必配安装费',
      specText: null,
      quantityRaw: null,
      unitPriceDecimal: null,
      lineTotalMinor: '600000',
      displayText: '6,000 CNY',
    },
  ];
  assert.equal(
    summarizeScopedColumn(evalOnlyB2.columns[0], [legacyHeadB2Row]).amountMinor,
    '3800000',
    '真实 HEAD 历史快照仅筛 B2 必为 38,000（绝不重复计入必配费到 44,000，也不混入 A1 到 102,000）',
  );
  // 真实 HEAD 历史快照同时看 [A1, B2]（两主机旧 groupTotalMinor 都含 r8-fee）仍去重为 102,000（绝非 108,000）
  const legacyHeadA1Row = {
    ...itemA1,
    cellsByVersionId: {
      'ver-r8-ref': {
        inScopeAtQuoteTime: true,
        inCurrentScope: true,
        isAppended: false,
        requirementChangedSinceScope: false,
        status: 'priced_single' as const,
        matchingLineIds: ['r8-a1'],
        displayText: '组价 70,000 CNY',
        lines: [
          {
            quoteLineId: 'r8-a1',
            pricingRole: 'single_item' as const,
            feeBindingMode: 'independent' as const,
            requiredWithQuoteLineId: null,
            deviationLevel: 'normal' as const,
            supplierItemName: 'A1主机',
            specText: null,
            quantityRaw: '1',
            unitPriceDecimal: '64000',
            lineTotalMinor: '6400000',
            groupTotalMinor: '7000000',
            displayText: '组价 70,000 CNY',
          },
        ],
      },
    },
  };
  assert.equal(
    summarizeScopedColumn(evalOnlyB2.columns[0], [legacyHeadA1Row, legacyHeadB2Row]).amountMinor,
    '10200000',
    '真实 HEAD 历史快照同时选 [A1, B2] 时共享必配费必须去重为 102,000（绝非 108,000）',
  );
  assert.equal(
    summarizeScopedColumn(evalOnlyB2.columns[0], [legacyHeadB2Row, legacyHeadA1Row]).amountMinor,
    '10200000',
    '真实 HEAD 历史快照交换顺序 [B2, A1] 仍为 102,000',
  );
  assert.equal(
    summarizeScopedColumn(evalOnlyB2.columns[0], [legacyHeadA1Row]).amountMinor,
    '6400000',
    'Round 10 P0-1: 真实 HEAD 历史快照仅筛 A1 时必须剥离旧引擎误滚入的 B2 安装费，返回 64,000（绝非 70,000）',
  );
  // Round 11 P0-1: 真实冻结展示入口（normalizeLegacyComparisonSnapshot + 真实 renderComparisonWorkbook 冻结导出）均剥离旧 HEAD 污染组价！
  const frozenOnlyA1Snap = JSON.parse(
    JSON.stringify({
      ...evalOnlyB2,
      targetItems: [legacyHeadA1Row],
      combination: {
        ...evalOnlyB2.combination,
        status: 'not_evaluated',
        isCombinationValid: false,
        convertedTotalMinor: null,
        totalsByCurrency: [],
        selectedLineIds: [],
      },
    }),
  );
  const normalizedFrozenA1 = normalizeLegacyComparisonSnapshot(frozenOnlyA1Snap);
  const normA1Cell = normalizedFrozenA1.targetItems[0].cellsByVersionId['ver-r8-ref'];
  assert.equal(normA1Cell.lines?.[0]?.groupTotalMinor, undefined, '旧 HEAD 误滚入的 groupTotalMinor 必须在归一化展示视图中被剥离');
  assert.equal(normA1Cell.lineTotalMinor, '6400000');
  const frozenA1ExcelBuf = await renderComparisonWorkbook('历史冻结仅筛A1', frozenOnlyA1Snap, { isLive: false });
  const frozenA1Book = new ExcelJS.Workbook();
  await frozenA1Book.xlsx.load(frozenA1ExcelBuf as unknown as ArrayBuffer);
  const frozenWs1 = frozenA1Book.worksheets[0];
  const frozenA1Model = String(frozenWs1.getCell(5, 3).value ?? '');
  assert.doesNotMatch(frozenA1Model, /组价含必配|6000/, '历史冻结 Excel C5 不得残留错误的 6,000 组价提示');
  const frozenA1F5 = frozenWs1.getCell(5, 6).value;
  const frozenA1Num =
    typeof frozenA1F5 === 'number'
      ? frozenA1F5
      : typeof frozenA1F5 === 'object' && frozenA1F5 !== null && 'result' in frozenA1F5
        ? (frozenA1F5 as { result?: unknown }).result
        : frozenA1F5;
  assert.equal(frozenA1Num, 64000, 'Round 11 P0-1: 历史冻结快照导出 Excel F5 必须为 64,000（绝非 70,000）');

  const frozenOnlyB2Snap = JSON.parse(
    JSON.stringify({
      ...evalOnlyB2,
      targetItems: [legacyHeadB2Row],
    }),
  );
  const frozenB2ExcelBuf = await renderComparisonWorkbook('历史冻结仅筛B2', frozenOnlyB2Snap, { isLive: false });
  const frozenB2Book = new ExcelJS.Workbook();
  await frozenB2Book.xlsx.load(frozenB2ExcelBuf as unknown as ArrayBuffer);
  const frozenB2Ws1 = frozenB2Book.worksheets[0];
  assert.doesNotMatch(String(frozenB2Ws1.getCell(5, 3).value ?? ''), /A1主机/);
  assert.equal(frozenB2Ws1.getCell(5, 6).value, 38000, '历史冻结快照仅筛 B2 导出 F5 应为 38,000');
  assert.equal(frozenB2Ws1.getCell(6, 6).value, '（已并入主机组价）', '已并入主机组价的必配费在 Excel Sheet 1 不重复输出数值 6000');

  // 2) Round 9 P1-1: 已含子项增加 info_reference 关联不得破坏 single 数量签名，不得误取消最低价
  const itemC3 = {
    projectItemId: 'item-c3',
    parentId: null,
    itemCode: 'C3',
    name: '参考设备C3',
    itemKind: 'demand' as const,
    categoryPath: '碎矿',
    modelSpec: null,
    quantityRaw: '1台',
    quantityNum: '1',
    unit: '台',
    currentRevisionId: 'rev-c3',
    currentRevisionNo: 1,
  };
  const colRankA = makeCol({
    invitationId: 'inv-rk-a',
    supplierId: 'sup-rk-a',
    supplierName: '甲厂',
    proposalId: 'prop-rk-a',
    proposalVersionId: 'ver-rk-a',
    latestAvailableVersionId: 'ver-rk-a',
    coverTotalMinor: '6400000',
    lines: [
      makeLine({
        id: 'rk-a1',
        proposalVersionId: 'ver-rk-a',
        lineNo: 1,
        supplierItemName: 'A1主机',
        supplierLineTotalMinor: '6400000',
        itemLinks: [{ id: 'lkrka1', quoteLineId: 'rk-a1', projectItemId: 'item-a1', itemCode: 'A1', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }],
      }),
      makeLine({
        id: 'rk-a-b2',
        proposalVersionId: 'ver-rk-a',
        lineNo: 2,
        pricingRole: 'included_in_line',
        includedInQuoteLineId: 'rk-a1',
        supplierItemName: 'B2已含(带C3参考)',
        quantityNum: '1',
        unit: '台',
        supplierLineTotalMinor: null,
        itemLinks: [
          { id: 'lkrka2', quoteLineId: 'rk-a-b2', projectItemId: 'item-b2', itemCode: 'B2', coverageRole: 'supply_included', offeredQtyRaw: null, offeredQtyNum: null, offeredUnit: null },
          { id: 'lkrka3', quoteLineId: 'rk-a-b2', projectItemId: 'item-c3', itemCode: 'C3', coverageRole: 'info_reference', offeredQtyRaw: null, offeredQtyNum: null, offeredUnit: null },
        ],
      }),
    ],
  });
  const colRankB = makeCol({
    invitationId: 'inv-rk-b',
    supplierId: 'sup-rk-b',
    supplierName: '乙厂',
    proposalId: 'prop-rk-b',
    proposalVersionId: 'ver-rk-b',
    latestAvailableVersionId: 'ver-rk-b',
    coverTotalMinor: '6800000',
    lines: [
      makeLine({
        id: 'rk-b1',
        proposalVersionId: 'ver-rk-b',
        lineNo: 1,
        supplierItemName: 'A1主机',
        supplierLineTotalMinor: '6800000',
        itemLinks: [{ id: 'lkrkb1', quoteLineId: 'rk-b1', projectItemId: 'item-a1', itemCode: 'A1', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }],
      }),
      makeLine({
        id: 'rk-b-b2',
        proposalVersionId: 'ver-rk-b',
        lineNo: 2,
        pricingRole: 'included_in_line',
        includedInQuoteLineId: 'rk-b1',
        supplierItemName: 'B2已含',
        quantityNum: '1',
        unit: '台',
        supplierLineTotalMinor: null,
        itemLinks: [
          { id: 'lkrkb2', quoteLineId: 'rk-b-b2', projectItemId: 'item-b2', itemCode: 'B2', coverageRole: 'supply_included', offeredQtyRaw: null, offeredQtyNum: null, offeredUnit: null },
        ],
      }),
    ],
  });
  const resRankInfoRef = evaluateComparisonMatrix({
    scopeMode: 'custom_items',
    targetItems: [itemA1],
    allProjectItems: [itemA1, itemB2, itemC3],
    columns: [colRankA, colRankB],
    columnMetaByVersionId: { 'ver-rk-a': metaAB, 'ver-rk-b': metaAB },
    selectedLines: [],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [],
  });
  assert.deepEqual(
    resRankInfoRef.targetItems[0].lowestVersionIds,
    ['ver-rk-a'],
    '仅给甲厂已含子项加 info_reference 不得取消最低价评选',
  );

  // 3) P1-2 & P1-3: Awards 守卫与正式锁定 SQL（0026/0031）及试算金额完全同构
  const awardsSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'client/src/pages/workbench/Awards.tsx'),
    'utf8',
  );
  assert.match(awardsSrc, /evaluateAwardColumnConditions/);
  assert.match(awardsSrc, /computeAwardChoiceTotalMinor/);
  assert.match(awardsSrc, /hasUnlockableMandatoryFeeForAward/);
  assert.doesNotMatch(awardsSrc, /仅计算选中的设备，不含费用或折扣/);
  assert.match(awardsSrc, /含已选设备及显式绑定必配费/);

  // 3a) 显式绑定必配费（0026/0031 均认可）：与比价引擎双向 100% 同构
  const explicitCondCol = makeCol({
    proposalVersionId: 'ver-r9-explicit',
    latestAvailableVersionId: 'ver-r9-explicit',
    coverTotalMinor: '7000000',
    lines: [
      makeLine({
        id: 'ce-a1',
        proposalVersionId: 'ver-r9-explicit',
        lineNo: 1,
        supplierItemName: 'A1主机',
        supplierLineTotalMinor: '6400000',
        itemLinks: [{ id: 'lkce1', quoteLineId: 'ce-a1', projectItemId: 'item-a1', itemCode: 'A1', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }],
      }),
      makeLine({
        id: 'ce-b2',
        proposalVersionId: 'ver-r9-explicit',
        lineNo: 2,
        pricingRole: 'included_in_line',
        includedInQuoteLineId: 'ce-a1',
        supplierItemName: 'B2已含子项',
        supplierLineTotalMinor: null,
        itemLinks: [{ id: 'lkce2', quoteLineId: 'ce-b2', projectItemId: 'item-b2', itemCode: 'B2', coverageRole: 'supply_included', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }],
      }),
      makeLine({
        id: 'ce-fee',
        proposalVersionId: 'ver-r9-explicit',
        lineNo: 3,
        pricingRole: 'separate_fee',
        feeBindingMode: 'mandatory',
        requiredWithQuoteLineId: 'ce-a1',
        supplierItemName: '显式绑定安装费',
        supplierLineTotalMinor: '600000',
        itemLinks: [],
      }),
    ],
  });
  assert.equal(hasUnlockableMandatoryFeeForAward(explicitCondCol.lines[0], 'item-a1', explicitCondCol.lines), false);
  assert.equal(computeAwardChoiceTotalMinor(explicitCondCol.lines[0], explicitCondCol.lines, 2, '1', '1'), '7000000');

  // 3a) 显式绑定必配费（0026/0031 均认可）：A1 含 B2 必须同选 [A1, B2] 才满足 0026:309-316，单独选 A1 或单独选 B2 均被阻断
  const explicitParityCases: Array<{
    name: string;
    commercialConditions: unknown;
    awardPickIds: string[];
    awardEntries: Array<{ lineId: string; itemId: string }>;
    expectEngineBlocked: boolean;
    expectAwardsBlocked: boolean;
  }> = [
    {
      name: 'A1 已含 B2，B2 附 unclear -> 双向阻断',
      commercialConditions: [{ targetLineId: 'ce-b2', ruleType: 'unclear', note: '子项待定' }],
      awardPickIds: ['ce-a1', 'ce-b2'],
      awardEntries: [{ lineId: 'ce-a1', itemId: 'item-a1' }, { lineId: 'ce-b2', itemId: 'item-b2' }],
      expectEngineBlocked: true,
      expectAwardsBlocked: true,
    },
    {
      name: '条件指向不存在目标行 -> 双向阻断',
      commercialConditions: [{ targetLineId: 'non-existent-line', ruleType: 'standalone' }],
      awardPickIds: ['ce-a1', 'ce-b2'],
      awardEntries: [{ lineId: 'ce-a1', itemId: 'item-a1' }, { lineId: 'ce-b2', itemId: 'item-b2' }],
      expectEngineBlocked: true,
      expectAwardsBlocked: true,
    },
    {
      name: '显式必配费附 unclear -> 双向阻断',
      commercialConditions: [{ targetLineId: 'ce-fee', ruleType: 'unclear', note: '安装费待核' }],
      awardPickIds: ['ce-a1', 'ce-b2'],
      awardEntries: [{ lineId: 'ce-a1', itemId: 'item-a1' }, { lineId: 'ce-b2', itemId: 'item-b2' }],
      expectEngineBlocked: true,
      expectAwardsBlocked: true,
    },
    {
      name: 'A1 要求同时采用已含 B2（仅选 A1）-> 双向阻断',
      commercialConditions: [{ targetLineId: 'ce-a1', ruleType: 'requires_lines', requiredLineIds: ['ce-b2'] }],
      awardPickIds: ['ce-a1'],
      awardEntries: [{ lineId: 'ce-a1', itemId: 'item-a1' }],
      expectEngineBlocked: true,
      expectAwardsBlocked: true,
    },
    {
      name: 'A1 要求同时采用显式绑定必配费（A1+B2 同选）-> 双向成立（且 0026/0031 均认可）',
      commercialConditions: [{ targetLineId: 'ce-a1', ruleType: 'requires_lines', requiredLineIds: ['ce-fee'] }],
      awardPickIds: ['ce-a1', 'ce-b2'],
      awardEntries: [{ lineId: 'ce-a1', itemId: 'item-a1' }, { lineId: 'ce-b2', itemId: 'item-b2' }],
      expectEngineBlocked: false,
      expectAwardsBlocked: false,
    },
    {
      name: 'Round 10 P1-2: A1 含 B2，无商务条件但仅选 A1 -> Awards 对齐 0026:309-313 阻断',
      commercialConditions: [],
      awardPickIds: ['ce-a1'],
      awardEntries: [{ lineId: 'ce-a1', itemId: 'item-a1' }],
      expectEngineBlocked: false,
      expectAwardsBlocked: true,
    },
    {
      name: 'Round 10 P1-2: A1 含 B2，无商务条件但仅选 B2 -> Awards 对齐 0026:314-315 阻断',
      commercialConditions: [],
      awardPickIds: ['ce-b2'],
      awardEntries: [{ lineId: 'ce-b2', itemId: 'item-b2' }],
      expectEngineBlocked: false,
      expectAwardsBlocked: true,
    },
  ];
  for (const tc of explicitParityCases) {
    const colForCase = { ...explicitCondCol, commercialConditions: tc.commercialConditions as ComparisonColumnView['commercialConditions'] };
    const engineRes = evaluateComparisonMatrix({
      scopeMode: 'custom_items',
      targetItems: [itemA1, itemB2],
      columns: [colForCase],
      columnMetaByVersionId: {
        'ver-r9-explicit': {
          ...metaAB,
          commercialConditions: tc.commercialConditions as typeof metaAB.commercialConditions,
        },
      },
      selectedLines: [{ quoteLineId: 'ce-a1' }, { quoteLineId: 'ce-fee' }],
      comparisonCurrency: 'CNY',
      minorUnit: 2,
      exchangeRates: [],
    });
    const awardsRes = evaluateAwardColumnConditions(
      colForCase,
      new Set(tc.awardPickIds),
      undefined,
      tc.awardEntries,
    );
    assert.equal(!engineRes.combination.isCombinationValid, tc.expectEngineBlocked, `比价引擎不符合预期（${tc.name}）`);
    assert.equal(awardsRes.blockingMessages.length > 0, tc.expectAwardsBlocked, `Awards 守卫不符合预期（${tc.name}）`);
  }

  // 3a-2) Round 10 P1-1: 显式绑定到已含子项（requiredWithQuoteLineId = 'sub-b2'）的合法必配费不得把主机 A1 误踢出锁定候选！
  const feeOnChildCol = makeCol({
    proposalVersionId: 'ver-r10-child-fee',
    latestAvailableVersionId: 'ver-r10-child-fee',
    coverTotalMinor: '7000000',
    lines: [
      makeLine({
        id: 'sub-a1',
        proposalVersionId: 'ver-r10-child-fee',
        lineNo: 1,
        supplierItemName: 'A1主机',
        supplierLineTotalMinor: '6400000',
        itemLinks: [{ id: 'lks1', quoteLineId: 'sub-a1', projectItemId: 'item-a1', itemCode: 'A1', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }],
      }),
      makeLine({
        id: 'sub-b2',
        proposalVersionId: 'ver-r10-child-fee',
        lineNo: 2,
        pricingRole: 'included_in_line',
        includedInQuoteLineId: 'sub-a1',
        supplierItemName: 'B2已含子项',
        supplierLineTotalMinor: null,
        itemLinks: [{ id: 'lks2', quoteLineId: 'sub-b2', projectItemId: 'item-b2', itemCode: 'B2', coverageRole: 'supply_included', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }],
      }),
      makeLine({
        id: 'sub-fee',
        proposalVersionId: 'ver-r10-child-fee',
        lineNo: 3,
        pricingRole: 'separate_fee',
        feeBindingMode: 'mandatory',
        requiredWithQuoteLineId: 'sub-b2',
        supplierItemName: '绑定B2子项的显式安装费',
        supplierLineTotalMinor: '600000',
        itemLinks: [],
      }),
    ],
  });
  assert.equal(
    hasUnlockableMandatoryFeeForAward(feeOnChildCol.lines[0], 'item-a1', feeOnChildCol.lines),
    false,
    'Round 10 P1-1: 显式绑定到合法已含子项 B2 的必配费不得把主机 A1 误过滤出锁定候选',
  );
  assert.equal(
    hasUnlockableMandatoryFeeForAward(feeOnChildCol.lines[1], 'item-b2', feeOnChildCol.lines),
    false,
  );
  assert.equal(computeAwardChoiceTotalMinor(feeOnChildCol.lines[0], feeOnChildCol.lines, 2, '1', '1'), '6400000');
  assert.equal(computeAwardChoiceTotalMinor(feeOnChildCol.lines[1], feeOnChildCol.lines, 2, '1', '1'), '600000');
  assert.equal(
    evaluateAwardColumnConditions(
      feeOnChildCol,
      new Set(['sub-a1', 'sub-b2']),
      undefined,
      [{ lineId: 'sub-a1', itemId: 'item-a1' }, { lineId: 'sub-b2', itemId: 'item-b2' }],
    ).blockingMessages.length,
    0,
    'A1 + B2 同选且安装费显式绑定 B2 时，守卫放行且总试算 = 64,000 + 6,000 = 70,000',
  );
  // bundle_total 仅选其中一项设备也必须被 0026:309-313 阻断
  const bundleSplitCol = makeCol({
    proposalVersionId: 'ver-r10-bundle',
    latestAvailableVersionId: 'ver-r10-bundle',
    coverTotalMinor: '9600000',
    lines: [
      makeLine({
        id: 'bd-1',
        proposalVersionId: 'ver-r10-bundle',
        lineNo: 1,
        pricingRole: 'bundle_total',
        supplierItemName: 'A1+B2整套',
        supplierLineTotalMinor: '9600000',
        itemLinks: [
          { id: 'lkbd1', quoteLineId: 'bd-1', projectItemId: 'item-a1', itemCode: 'A1', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' },
          { id: 'lkbd2', quoteLineId: 'bd-1', projectItemId: 'item-b2', itemCode: 'B2', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' },
        ],
      }),
    ],
  });
  assert.ok(
    evaluateAwardColumnConditions(
      bundleSplitCol,
      new Set(['bd-1']),
      undefined,
      [{ lineId: 'bd-1', itemId: 'item-a1' }],
    ).blockingMessages.length > 0,
    '整套报价仅选 A1 不选 B2 必须阻断（对齐 0026:309-313）',
  );
  assert.equal(
    evaluateAwardColumnConditions(
      bundleSplitCol,
      new Set(['bd-1']),
      undefined,
      [{ lineId: 'bd-1', itemId: 'item-a1' }, { lineId: 'bd-1', itemId: 'item-b2' }],
    ).blockingMessages.length,
    0,
  );

  // 3b) 未显式绑定的同设备必配费（0026:281 + 0031:50 正式锁定必拒）：Awards 严禁前端假绿！
  const unboundFeeCol = makeCol({
    proposalVersionId: 'ver-r9-unbound',
    latestAvailableVersionId: 'ver-r9-unbound',
    coverTotalMinor: '7000000',
    commercialConditions: [{ targetLineId: 'cu-a1', ruleType: 'requires_lines', requiredLineIds: ['cu-fee-shared'] }],
    lines: [
      makeLine({
        id: 'cu-a1',
        proposalVersionId: 'ver-r9-unbound',
        lineNo: 1,
        supplierItemName: 'A1主机',
        supplierLineTotalMinor: '6400000',
        itemLinks: [{ id: 'lkcu-1', quoteLineId: 'cu-a1', projectItemId: 'item-a1', itemCode: 'A1', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }],
      }),
      makeLine({
        id: 'cu-fee-shared',
        proposalVersionId: 'ver-r9-unbound',
        lineNo: 2,
        pricingRole: 'separate_fee',
        feeBindingMode: 'mandatory',
        requiredWithQuoteLineId: null,
        supplierItemName: '同设备未显式绑定安装费',
        supplierLineTotalMinor: '600000',
        itemLinks: [{ id: 'lkcu-2', quoteLineId: 'cu-fee-shared', projectItemId: 'item-a1', itemCode: 'A1', coverageRole: 'info_reference', offeredQtyRaw: null, offeredQtyNum: null, offeredUnit: null }],
      }),
    ],
  });
  assert.equal(
    hasUnlockableMandatoryFeeForAward(unboundFeeCol.lines[0], 'item-a1', unboundFeeCol.lines),
    true,
    '未显式绑定 requiredWithQuoteLineId 的同设备必配费必须与 0026:281 对齐禁止直接锁定',
  );
  const unboundGuard = evaluateAwardColumnConditions(unboundFeeCol, new Set(['cu-a1']));
  assert.ok(
    unboundGuard.blockingMessages.length > 0,
    '未显式绑定的同设备必配费绝不能在 Awards 守卫中放行假绿',
  );
  const unboundUnclearCol = {
    ...unboundFeeCol,
    commercialConditions: [{ targetLineId: 'cu-fee-shared', ruleType: 'unclear' as const, note: '费率待核' }],
  };
  const unboundUnclearGuard = evaluateAwardColumnConditions(unboundUnclearCol, new Set(['cu-a1']));
  assert.ok(
    unboundUnclearGuard.blockingMessages.some((m) => m.includes('费率待核')),
    '未显式绑定必配费自身的 unclear 商务条件也必须一并暴露，不得被掩盖',
  );

  // 3c) P1-3: 免费设备（free_of_charge）+ 显式必配费 6,000 元 -> Awards 试算必须返回 6,000 元（对齐 0026:295-304），绝不能早退返回 0！
  const freeWithFeeLines: QuoteLineDto[] = [
    makeLine({
      id: 'fr-host',
      proposalVersionId: 'ver-r9-free',
      lineNo: 1,
      pricingRole: 'free_of_charge',
      supplierItemName: '免费赠送主机',
      supplierLineTotalMinor: '0',
      itemLinks: [{ id: 'lkfr1', quoteLineId: 'fr-host', projectItemId: 'item-a1', itemCode: 'A1', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }],
    }),
    makeLine({
      id: 'fr-fee',
      proposalVersionId: 'ver-r9-free',
      lineNo: 2,
      pricingRole: 'separate_fee',
      feeBindingMode: 'mandatory',
      requiredWithQuoteLineId: 'fr-host',
      supplierItemName: '免费主机显式必配调试费',
      supplierLineTotalMinor: '600000',
      itemLinks: [],
    }),
  ];
  assert.equal(
    computeAwardChoiceTotalMinor(freeWithFeeLines[0], freeWithFeeLines, 2, '1', '1'),
    '600000',
    '免费主机附带 6,000 元显式必配费时，Awards 试算金额必须为 6,000 元（对齐 0026 SQL）',
  );
  assert.equal(
    computeAwardChoiceTotalMinor(freeWithFeeLines[0], [freeWithFeeLines[0]], 2, '1', '1'),
    '0',
    '无必配费的纯免费主机试算金额为 0',
  );
  assert.equal(
    computeAwardChoiceTotalMinor(freeWithFeeLines[0], freeWithFeeLines, 2, '2', '1'),
    null,
    '存在显式必配费时拆量试算返回 null（对齐 0026:291）',
  );
  // Round 10 P1-3: 完整对齐 0026:291-294 全部 6 类禁拆条件
  assert.equal(
    computeAwardChoiceTotalMinor(freeWithFeeLines[0], [freeWithFeeLines[0]], 2, '2', '1'),
    null,
    '免费设备（非 single_item）无必配费也禁止拆量（对齐 0026:292）',
  );
  const splitCondLine = makeLine({
    id: 'sp-cond',
    proposalVersionId: 'ver-r10-split',
    lineNo: 1,
    pricingRole: 'single_item',
    quantityNum: '2',
    unitPriceDecimal: '32000',
    supplierLineTotalMinor: '6400000',
    conditionNote: '整行采购',
  });
  const splitCleanLine = makeLine({
    id: 'sp-clean',
    proposalVersionId: 'ver-r10-split',
    lineNo: 2,
    pricingRole: 'single_item',
    quantityNum: '2',
    unitPriceDecimal: '32000',
    supplierLineTotalMinor: '6400000',
    conditionNote: null,
  });
  const discountPeerLine = makeLine({
    id: 'sp-disc',
    proposalVersionId: 'ver-r10-split',
    lineNo: 3,
    pricingRole: 'discount',
    supplierLineTotalMinor: '-200000',
  });
  assert.equal(
    computeAwardChoiceTotalMinor(splitCondLine, [splitCondLine], 2, '2', '1'),
    null,
    '存在行级 conditionNote 时禁止拆量（对齐 0026:292）',
  );
  assert.equal(
    computeAwardChoiceTotalMinor(splitCleanLine, [splitCleanLine], 2, '2', '1', [{ targetLineId: null, ruleType: 'standalone' }]),
    null,
    '存在整单 commercialConditions 时禁止拆量（对齐 0026:293）',
  );
  assert.equal(
    computeAwardChoiceTotalMinor(splitCleanLine, [splitCleanLine, discountPeerLine], 2, '2', '1'),
    null,
    '存在折扣行时禁止拆量（对齐 0026:293）',
  );
  assert.equal(
    computeAwardChoiceTotalMinor(splitCleanLine, [splitCleanLine], 2, '2', '1'),
    '3200000',
    '满足全部 0026 条件的纯单价 single_item 正常支持拆量试算',
  );
  // Round 11 P1-1: 纯空格 conditionNote（'   '）在数据库 nullif(condition_note, '') 非空，前端拆量必须同步拦截！
  assert.equal(
    computeAwardChoiceTotalMinor({ ...splitCleanLine, conditionNote: '   ' }, [splitCleanLine], 2, '2', '1'),
    null,
    'Round 11 P1-1: 纯空格 conditionNote 必须与 0026:292 nullif(\'\') 一致禁止拆量',
  );

  // Round 11 P0-2: 正式发布校验与 0003 Pass 1 / Pass 1B / Pass 2 顺序严格对齐，拦截指向已含子项或不存在行的 requiredWithQuoteLineId
  const docUuid = 'd28f8f54-1460-43fb-aef7-f5bf693a17c4';
  const itemA1Uuid = '11111111-1111-4111-8111-111111111111';
  const itemB2Uuid = '22222222-2222-4222-8222-222222222222';
  const includedChildUuid = '33333333-3333-4333-8333-333333333333';
  const danglingUuid = '44444444-4444-4444-8444-444444444444';
  const pubHost = {
    id: 'host-1',
    lineNo: 1,
    responseType: 'offered',
    pricingRole: 'single_item',
    supplierItemName: 'A1主机',
    supplierLineTotalMinor: '6400000',
    itemLinks: [{ projectItemId: itemA1Uuid, coverageRole: 'supply_primary', offeredQtyNum: '1', offeredUnit: '台' }],
  };
  const pubSubPlaceholder = {
    id: 'sub-b2',
    lineNo: 2,
    responseType: 'offered',
    pricingRole: 'included_in_line',
    includedInQuoteLineId: 'host-1',
    supplierItemName: 'B2已含子项',
    supplierLineTotalMinor: null,
    itemLinks: [{ projectItemId: itemB2Uuid, coverageRole: 'supply_included', offeredQtyNum: '1', offeredUnit: '台' }],
  };
  const pubSubUuid = { ...pubSubPlaceholder, id: includedChildUuid };
  assert.equal(
    validatePublishProposalBodyStructure({
      lines: [
        pubHost,
        pubSubPlaceholder,
        { id: 'fee-1', lineNo: 3, responseType: 'offered', pricingRole: 'separate_fee', feeBindingMode: 'mandatory', requiredWithQuoteLineId: 'sub-b2', supplierItemName: '安装费', supplierLineTotalMinor: '600000', itemLinks: [] },
      ],
      documentLinks: [{ documentId: docUuid, purposes: ['quote'] }],
    }).ok,
    false,
    'Round 11 P0-2: requiredWithQuoteLineId 指向已含子项占位 ID 必须在发布校验前置拦截',
  );
  assert.equal(
    validatePublishProposalBodyStructure({
      lines: [
        pubHost,
        pubSubUuid,
        { id: 'fee-2', lineNo: 3, responseType: 'offered', pricingRole: 'separate_fee', feeBindingMode: 'mandatory', requiredWithQuoteLineId: includedChildUuid, supplierItemName: '安装费', supplierLineTotalMinor: '600000', itemLinks: [] },
      ],
      documentLinks: [{ documentId: docUuid, purposes: ['quote'] }],
    }).ok,
    false,
    'Round 11 P0-2: requiredWithQuoteLineId 指向已含子项 UUID 必须在发布校验前置拦截（防止 0003 Pass 1B 静默置空丢绑）',
  );
  assert.equal(
    validatePublishProposalBodyStructure({
      lines: [
        pubHost,
        { id: 'fee-3', lineNo: 2, responseType: 'offered', pricingRole: 'separate_fee', feeBindingMode: 'mandatory', requiredWithQuoteLineId: danglingUuid, supplierItemName: '安装费', supplierLineTotalMinor: '600000', itemLinks: [] },
      ],
      documentLinks: [{ documentId: docUuid, purposes: ['quote'] }],
    }).ok,
    false,
    'Round 11 P0-2: requiredWithQuoteLineId 指向不存在于本版 Pass 1 的外部 UUID 必须在发布校验前置拦截',
  );
  assert.throws(
    () =>
      verifyManual({
        manualCheck: { rowCount: 3, totalMinor: '7000000' },
        documentLinks: [{ documentId: docUuid, purposes: ['quote'] }],
        lines: [
          pubHost,
          pubSubUuid,
          { id: 'fee-2', lineNo: 3, responseType: 'offered', pricingRole: 'separate_fee', feeBindingMode: 'mandatory', requiredWithQuoteLineId: includedChildUuid, supplierItemName: '安装费', supplierLineTotalMinor: '600000', itemLinks: [] },
        ],
      } as never),
    /承价主机行/,
  );

  // Round 11 P0-3: single_item 关联多台供货设备在发布校验、verifyManual 与 Awards 候选/守卫全链路拦截（杜绝 0026 按设备双倍入账 192,000），且 Awards 确认预览按 lineId 去重
  const badMultiSingleLine = {
    id: 'bad-single-multi',
    lineNo: 1,
    responseType: 'offered' as const,
    pricingRole: 'single_item' as const,
    supplierItemName: '误标单项的两台设备',
    supplierLineTotalMinor: '9600000',
    itemLinks: [
      { projectItemId: itemA1Uuid, coverageRole: 'supply_primary' as const, offeredQtyNum: '1', offeredUnit: '台' },
      { projectItemId: itemB2Uuid, coverageRole: 'supply_primary' as const, offeredQtyNum: '1', offeredUnit: '台' },
    ],
  };
  assert.equal(
    validatePublishProposalBodyStructure({
      lines: [badMultiSingleLine],
      documentLinks: [{ documentId: docUuid, purposes: ['quote'] }],
    }).ok,
    false,
    'Round 11 P0-3: 发布校验必须拦截关联多台供货设备的 single_item',
  );
  assert.equal(
    validatePublishProposalBodyStructure({
      lines: [{ ...badMultiSingleLine, pricingRole: 'bundle_total' }],
      documentLinks: [{ documentId: docUuid, purposes: ['quote'] }],
    }).ok,
    true,
    '改标为 bundle_total 后正常允许发布',
  );
  assert.throws(
    () =>
      verifyManual({
        manualCheck: { rowCount: 1, totalMinor: '9600000' },
        documentLinks: [{ documentId: docUuid, purposes: ['quote'] }],
        lines: [badMultiSingleLine],
      } as never),
    /多台设备/,
  );
  const legacyMultiSingleCol = makeCol({
    proposalVersionId: 'ver-r11-multi-single',
    latestAvailableVersionId: 'ver-r11-multi-single',
    coverTotalMinor: '9600000',
    lines: [
      makeLine({
        id: 'ms-1',
        proposalVersionId: 'ver-r11-multi-single',
        lineNo: 1,
        pricingRole: 'single_item',
        supplierItemName: '历史误标单项的多设备行',
        supplierLineTotalMinor: '9600000',
        itemLinks: [
          { id: 'lkms1', quoteLineId: 'ms-1', projectItemId: 'item-a1', itemCode: 'A1', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' },
          { id: 'lkms2', quoteLineId: 'ms-1', projectItemId: 'item-b2', itemCode: 'B2', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' },
        ],
      }),
    ],
  });
  assert.equal(
    hasUnlockableMandatoryFeeForAward(legacyMultiSingleCol.lines[0], 'item-a1', legacyMultiSingleCol.lines),
    true,
    'Round 11 P0-3: 历史库中关联多台供货设备的 single_item 必须被移出 Awards 候选，防止 0026 双倍入账',
  );
  assert.ok(
    evaluateAwardColumnConditions(
      legacyMultiSingleCol,
      new Set(['ms-1']),
      undefined,
      [{ lineId: 'ms-1', itemId: 'item-a1' }, { lineId: 'ms-1', itemId: 'item-b2' }],
    ).blockingMessages.some((m) => m.includes('重复入账')),
    'Round 11 P0-3: Awards 守卫必须阻断关联多台供货设备的 single_item',
  );
  assert.match(awardsSrc, /previewSeenLineIds/, 'Awards 确认预览明细必须按 lineId 去重展示整套行金额');

  // 4) 常规稀疏挂接 2,000 层深已含链 Excel 导出（生成阶段 + ExcelJS 回读均验证，消除原 26,170ms O(N³) 退化）
  const deepLines: QuoteLineDto[] = [
    makeLine({
      id: 'exp-deep-0',
      proposalVersionId: 'ver-exp-deep',
      lineNo: 1,
      supplierItemName: '2000层深链主机',
      supplierLineTotalMinor: '6400000',
      itemLinks: [{ id: 'lk-ed0', quoteLineId: 'exp-deep-0', projectItemId: 'item-a1', itemCode: 'A1', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }],
    }),
  ];
  for (let i = 1; i < 2000; i += 1) {
    deepLines.push(
      makeLine({
        id: `exp-deep-${i}`,
        proposalVersionId: 'ver-exp-deep',
        lineNo: i + 1,
        pricingRole: 'included_in_line',
        includedInQuoteLineId: `exp-deep-${i - 1}`,
        supplierItemName: `深链子件-${i}`,
        supplierLineTotalMinor: null,
        itemLinks:
          i === 1999
            ? [{ id: 'lk-ed-last', quoteLineId: `exp-deep-${i}`, projectItemId: 'item-b2', itemCode: 'B2', coverageRole: 'supply_included', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }]
            : [],
      }),
    );
  }
  const deepEval = evaluateComparisonMatrix({
    scopeMode: 'custom_items',
    targetItems: [itemB2],
    allProjectItems: [itemA1, itemB2],
    columns: [makeCol({ proposalVersionId: 'ver-exp-deep', latestAvailableVersionId: 'ver-exp-deep', lines: deepLines })],
    columnMetaByVersionId: { 'ver-exp-deep': metaAB },
    selectedLines: [],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [],
  });
  const exportStart = performance.now();
  const deepExcelBuf = await renderComparisonWorkbook('2000深链导出性能', deepEval, { isLive: true });
  const exportGenMs = performance.now() - exportStart;
  const deepBook = new ExcelJS.Workbook();
  await deepBook.xlsx.load(deepExcelBuf as unknown as ArrayBuffer);
  const exportTotalMs = performance.now() - exportStart;
  assert.ok(
    exportGenMs < 1000 && exportTotalMs < 2000,
    `2000 深链 Excel 导出耗时过长：生成 ${exportGenMs.toFixed(1)}ms / 含回读 ${exportTotalMs.toFixed(1)}ms`,
  );
  const deepLedger = deepBook.getWorksheet('报价明细台账')!;
  assert.equal(deepLedger.rowCount, 2001, `2000 深链导出台账应完整输出 1 表头 + 2000 已含链行，实得 ${deepLedger.rowCount}`);
});

test('Round 12 闭环：Excel Sheet 1 顺序无关必配费去重（含旧快照）、绑定费用自身 ID/唯一性/空白校验与服务端锁定双倍入账防线', async () => {
  const itemA1 = {
    projectItemId: 'item-a1',
    parentId: null,
    itemCode: 'A1',
    name: '主机A1',
    itemKind: 'demand' as const,
    categoryPath: '碎矿',
    modelSpec: null,
    quantityRaw: '1台',
    quantityNum: '1',
    unit: '台',
    currentRevisionId: 'rev-a1',
    currentRevisionNo: 1,
  };
  const itemB2 = {
    projectItemId: 'item-b2',
    parentId: null,
    itemCode: 'B2',
    name: '独立设备B2',
    itemKind: 'demand' as const,
    categoryPath: '碎矿',
    modelSpec: null,
    quantityRaw: '1台',
    quantityNum: '1',
    unit: '台',
    currentRevisionId: 'rev-b2',
    currentRevisionNo: 1,
  };
  const metaAB = {
    scopeRevisionByItemId: { 'item-a1': 'rev-a1', 'item-b2': 'rev-b2' },
    currentScopeItemIds: ['item-a1', 'item-b2'],
    appendedItemIds: [],
    commercialConditions: [],
    commercialTerms: { freight: '含运费', installation: '含安装' },
  };

  // 1) P0-1: A1 (64,000) + B2 (32,000) + 安装费 (6,000, requiredWithQuoteLineId = A1, itemLinks = [B2])
  // 无论排列顺序是 [A1, B2] 还是 [B2, A1]，也无论实时引擎还是旧 HEAD 冻结快照，Excel Sheet 1 数值明细相加均严格为 102,000（绝非 108,000）
  const colOrderCol = makeCol({
    proposalVersionId: 'ver-r12-order',
    latestAvailableVersionId: 'ver-r12-order',
    coverTotalMinor: '10200000',
    lines: [
      makeLine({
        id: 'o-a1',
        proposalVersionId: 'ver-r12-order',
        lineNo: 1,
        supplierItemName: 'A1主机',
        supplierLineTotalMinor: '6400000',
        itemLinks: [{ id: 'lko1', quoteLineId: 'o-a1', projectItemId: 'item-a1', itemCode: 'A1', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }],
      }),
      makeLine({
        id: 'o-b2',
        proposalVersionId: 'ver-r12-order',
        lineNo: 2,
        supplierItemName: 'B2独立设备',
        supplierLineTotalMinor: '3200000',
        itemLinks: [{ id: 'lko2', quoteLineId: 'o-b2', projectItemId: 'item-b2', itemCode: 'B2', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }],
      }),
      makeLine({
        id: 'o-fee',
        proposalVersionId: 'ver-r12-order',
        lineNo: 3,
        pricingRole: 'separate_fee',
        feeBindingMode: 'mandatory',
        requiredWithQuoteLineId: 'o-a1',
        supplierItemName: 'A1显式绑定安装费',
        supplierLineTotalMinor: '600000',
        itemLinks: [{ id: 'lko3', quoteLineId: 'o-fee', projectItemId: 'item-b2', itemCode: 'B2', coverageRole: 'info_reference', offeredQtyRaw: null, offeredQtyNum: null, offeredUnit: null }],
      }),
    ],
  });

  const sumSheet1ItemTotals = async (snap: ReturnType<typeof evaluateComparisonMatrix>, isLive: boolean) => {
    const buf = await renderComparisonWorkbook('顺序去重测试', snap, { isLive });
    const book = new ExcelJS.Workbook();
    await book.xlsx.load(buf as unknown as ArrayBuffer);
    const ws1 = book.worksheets[0];
    let sum = 0;
    for (let r = 5; r <= ws1.rowCount; r += 1) {
      const label = String(ws1.getCell(r, 1).value ?? '');
      if (label.includes('整单报价') || label.includes('报价汇总') || label.includes('采购组合')) break;
      const v = ws1.getCell(r, 6).value;
      const num =
        typeof v === 'number'
          ? v
          : typeof v === 'object' && v !== null && 'result' in v && typeof (v as { result?: unknown }).result === 'number'
            ? (v as { result: number }).result
            : null;
      if (num != null) sum += num;
    }
    return { sum, ws1 };
  };

  const evalAB = evaluateComparisonMatrix({
    scopeMode: 'custom_items',
    targetItems: [itemA1, itemB2],
    columns: [colOrderCol],
    columnMetaByVersionId: { 'ver-r12-order': metaAB },
    selectedLines: [{ quoteLineId: 'o-a1' }, { quoteLineId: 'o-b2' }, { quoteLineId: 'o-fee' }],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [],
  });
  const evalBA = evaluateComparisonMatrix({
    scopeMode: 'custom_items',
    targetItems: [itemB2, itemA1],
    columns: [colOrderCol],
    columnMetaByVersionId: { 'ver-r12-order': metaAB },
    selectedLines: [{ quoteLineId: 'o-a1' }, { quoteLineId: 'o-b2' }, { quoteLineId: 'o-fee' }],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [],
  });
  assert.equal((await sumSheet1ItemTotals(evalAB, true)).sum, 102000, '实时 A1->B2 Sheet 1 合计应为 102,000');
  const liveBA = await sumSheet1ItemTotals(evalBA, true);
  assert.equal(liveBA.sum, 102000, '实时 B2->A1 Sheet 1 合计必须仍为 102,000（绝非 108,000）');
  assert.equal(liveBA.ws1.getCell(6, 6).value, '（已并入主机组价）');

  // 真实旧 HEAD 冻结快照格式（去掉 includedMandatoryFeeLineIds，顺序 B2->A1）同样严格去重为 102,000
  const legacyBA = JSON.parse(JSON.stringify(evalBA)) as ReturnType<typeof evaluateComparisonMatrix>;
  for (const row of legacyBA.targetItems) {
    for (const ln of row.cellsByVersionId['ver-r12-order']?.lines ?? []) {
      delete (ln as { includedMandatoryFeeLineIds?: string[] }).includedMandatoryFeeLineIds;
    }
  }
  assert.equal(
    (await sumSheet1ItemTotals(legacyBA, false)).sum,
    102000,
    '旧 HEAD 冻结快照 B2->A1 Sheet 1 合计必须仍为 102,000（绝非 108,000）',
  );

  // 2) P0-2 & P1-1: 费用行缺自身 id / 空串 id / 重复 id / 纯空白引用 / included_in_line 缺父行，DTO 与 verifyManual 双层拦截
  const docUuid = 'd28f8f54-1460-43fb-aef7-f5bf693a17c4';
  const itemA1Uuid = '11111111-1111-4111-8111-111111111111';
  const hostLine = {
    id: 'host-1',
    lineNo: 1,
    responseType: 'offered',
    pricingRole: 'single_item',
    supplierItemName: '主机',
    supplierLineTotalMinor: '6400000',
    itemLinks: [{ projectItemId: itemA1Uuid, coverageRole: 'supply_primary', offeredQtyNum: '1', offeredUnit: '台' }],
  };
  const badFeePayloads: Array<{ label: string; lines: unknown[]; totalMinor: string }> = [
    {
      label: '绑定费用行缺少自身 id',
      totalMinor: '7000000',
      lines: [
        hostLine,
        { lineNo: 2, responseType: 'offered', pricingRole: 'separate_fee', feeBindingMode: 'mandatory', requiredWithQuoteLineId: 'host-1', supplierItemName: '安装费', supplierLineTotalMinor: '600000', itemLinks: [] },
      ],
    },
    {
      label: '绑定费用行自身 id 为空串',
      totalMinor: '7000000',
      lines: [
        hostLine,
        { id: '', lineNo: 2, responseType: 'offered', pricingRole: 'separate_fee', feeBindingMode: 'mandatory', requiredWithQuoteLineId: 'host-1', supplierItemName: '安装费', supplierLineTotalMinor: '600000', itemLinks: [] },
      ],
    },
    {
      label: '存在重复行 id',
      totalMinor: '7000000',
      lines: [
        hostLine,
        { id: 'host-1', lineNo: 2, responseType: 'offered', pricingRole: 'separate_fee', feeBindingMode: 'independent', supplierItemName: '安装费', supplierLineTotalMinor: '600000', itemLinks: [] },
      ],
    },
    {
      label: 'requiredWithQuoteLineId 为纯空白字符串',
      totalMinor: '7000000',
      lines: [
        hostLine,
        { id: 'fee-ws', lineNo: 2, responseType: 'offered', pricingRole: 'separate_fee', feeBindingMode: 'independent', requiredWithQuoteLineId: '   ', supplierItemName: '安装费', supplierLineTotalMinor: '600000', itemLinks: [] },
      ],
    },
    {
      label: 'included_in_line 缺少 includedInQuoteLineId',
      totalMinor: '6400000',
      lines: [
        hostLine,
        { id: 'inc-no-parent', lineNo: 2, responseType: 'offered', pricingRole: 'included_in_line', supplierItemName: '已含子件', supplierLineTotalMinor: null, itemLinks: [] },
      ],
    },
    {
      label: 'included_in_line 的 includedInQuoteLineId 为纯空白',
      totalMinor: '6400000',
      lines: [
        hostLine,
        { id: 'inc-ws-parent', lineNo: 2, responseType: 'offered', pricingRole: 'included_in_line', includedInQuoteLineId: '   ', supplierItemName: '已含子件', supplierLineTotalMinor: null, itemLinks: [] },
      ],
    },
    {
      label: 'included_in_line 指向不存在的主机',
      totalMinor: '6400000',
      lines: [
        hostLine,
        { id: 'inc-ghost-parent', lineNo: 2, responseType: 'offered', pricingRole: 'included_in_line', includedInQuoteLineId: 'ghost-host', supplierItemName: '已含子件', supplierLineTotalMinor: null, itemLinks: [] },
      ],
    },
  ];
  for (const tc of badFeePayloads) {
    assert.equal(
      validatePublishProposalBodyStructure({
        lines: tc.lines,
        documentLinks: [{ documentId: docUuid, purposes: ['quote'] }],
      }).ok,
      false,
      `DTO 校验必须拦截：${tc.label}`,
    );
    assert.throws(
      () =>
        verifyManual({
          manualCheck: { rowCount: tc.lines.length, totalMinor: tc.totalMinor },
          documentLinks: [{ documentId: docUuid, purposes: ['quote'] }],
          lines: tc.lines,
        } as never),
      `verifyManual 必须同步拦截：${tc.label}`,
    );
  }
  // 校验 responses.service.ts 在任何业务判断与金额计算前统一对枚举与行间引用执行 canonicalLines 规范化
  const responsesSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'server/modules/responses/responses.service.ts'),
    'utf8',
  );
  assert.match(responsesSrc, /const canonicalLines = dto\.lines\.map/);
  assert.match(responsesSrc, /verifyManual\(canonicalDto\)/);
  assert.match(responsesSrc, /const normalizedLines = canonicalLines\.map/);

  // 3) P0-3: 服务端锁定接口双倍入账防线（extractAwardLockLineIds + EvaluationService.decide 护栏）
  const validLineUuid = '55555555-5555-4555-8555-555555555555';
  assert.deepEqual(
    extractAwardLockLineIds([
      { action: 'lock', entries: [{ lineId: validLineUuid.toUpperCase() }, { lineId: validLineUuid }] },
      { action: 'release', entries: [{ lineId: '66666666-6666-4666-8666-666666666666' }] },
      { action: 'replace', entries: [{ lineId: 'not-a-uuid' }] },
    ]),
    [validLineUuid],
  );
  const evalServiceSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'server/modules/evaluation/evaluation.service.ts'),
    'utf8',
  );
  assert.match(evalServiceSrc, /validateAwardDecideInput\(dto\)/);
  assert.match(evalServiceSrc, /HAVING count\(DISTINCT li\.project_item_id\) > 1/);

  // 4) Round 13 P0-1: 免费主机（free_of_charge）+ 6,000 元显式必配费（同时挂 A1），实时与冻结 Excel Sheet 1 F5 均输出数值 6000、F6 标「已并入主机组价」、数值之和为 6000（绝非 0！）
  const colFreeFee = makeCol({
    proposalVersionId: 'ver-r13-free',
    latestAvailableVersionId: 'ver-r13-free',
    coverTotalMinor: '600000',
    lines: [
      makeLine({
        id: 'rf-host',
        proposalVersionId: 'ver-r13-free',
        lineNo: 1,
        pricingRole: 'free_of_charge',
        supplierItemName: '免费主机A1',
        supplierLineTotalMinor: '0',
        itemLinks: [{ id: 'lkrf1', quoteLineId: 'rf-host', projectItemId: 'item-a1', itemCode: 'A1', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }],
      }),
      makeLine({
        id: 'rf-fee',
        proposalVersionId: 'ver-r13-free',
        lineNo: 2,
        pricingRole: 'separate_fee',
        feeBindingMode: 'mandatory',
        requiredWithQuoteLineId: 'rf-host',
        supplierItemName: '免费主机显式安装费',
        supplierLineTotalMinor: '600000',
        itemLinks: [{ id: 'lkrf2', quoteLineId: 'rf-fee', projectItemId: 'item-a1', itemCode: 'A1', coverageRole: 'info_reference', offeredQtyRaw: null, offeredQtyNum: null, offeredUnit: null }],
      }),
    ],
  });
  const evalFreeFee = evaluateComparisonMatrix({
    scopeMode: 'custom_items',
    targetItems: [itemA1],
    columns: [colFreeFee],
    columnMetaByVersionId: { 'ver-r13-free': metaAB },
    selectedLines: [{ quoteLineId: 'rf-host' }, { quoteLineId: 'rf-fee' }],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [],
  });
  assert.equal(evalFreeFee.combination.convertedTotalMinor, '600000');
  assert.equal(summarizeScopedColumn(evalFreeFee.columns[0], evalFreeFee.targetItems).amountMinor, '600000');
  for (const isLive of [true, false]) {
    const freeRes = await sumSheet1ItemTotals(evalFreeFee, isLive);
    assert.equal(freeRes.sum, 6000, `Round 13 P0-1 (${isLive ? '实时' : '冻结'}): 免费主机+显式必配费 Excel Sheet 1 数值之和必为 6000（绝非 0）`);
    assert.equal(freeRes.ws1.getCell(5, 6).value, 6000);
    assert.equal(freeRes.ws1.getCell(6, 6).value, '（已并入主机组价）');
  }

  // 5) Round 13 P0-2: validateAwardDecideInput 严格拦截无连字符与花括号 UUID，并规范化标准/大写 UUID
  const verUuid = '11111111-1111-4111-8111-111111111111';
  const itUuid = '22222222-2222-4222-8222-222222222222';
  const revUuid = '33333333-3333-4333-8333-333333333333';
  const lnUuid = '44444444-4444-4444-8444-444444444444';
  const makeLockDto = (lineId: string) => ({
    idempotencyKey: 'idem-r13',
    changes: [{ action: 'lock', versionId: verUuid, entries: [{ itemId: itUuid, lineId, revisionId: revUuid, qty: '1' }] }],
  });
  const okUpper = validateAwardDecideInput(makeLockDto(lnUuid.toUpperCase()));
  assert.equal(okUpper.ok, true);
  if (okUpper.ok) {
    assert.deepEqual(okUpper.value.lockLineIds, [lnUuid]);
    assert.equal((okUpper.value.changes[0].entries as Array<{ lineId: string }>)[0].lineId, lnUuid);
  }
  assert.equal(validateAwardDecideInput(makeLockDto(lnUuid.replace(/-/g, ''))).ok, false, '无连字符 UUID 必须返回 400');
  assert.equal(validateAwardDecideInput(makeLockDto(`{${lnUuid}}`)).ok, false, '带花括号 UUID 必须返回 400');

  // 6) Round 13 P0-3: 完全无归属的 mandatory 必配费（无主机/父行/设备关联）在发布校验、verifyManual、比价组合、单项参评与 Awards 守卫全链路拦截
  const orphanFeePubLines = [
    hostLine,
    {
      id: 'fee-orphan',
      lineNo: 2,
      responseType: 'offered',
      pricingRole: 'separate_fee',
      feeBindingMode: 'mandatory',
      requiredWithQuoteLineId: '',
      supplierItemName: '悬空安装费',
      supplierLineTotalMinor: '600000',
      itemLinks: [],
    },
  ];
  assert.equal(
    validatePublishProposalBodyStructure({
      lines: orphanFeePubLines,
      documentLinks: [{ documentId: docUuid, purposes: ['quote'] }],
    }).ok,
    false,
    'Round 13 P0-3: DTO 校验必须拦截无归属 mandatory 费用',
  );
  assert.throws(
    () =>
      verifyManual({
        manualCheck: { rowCount: 2, totalMinor: '7000000' },
        documentLinks: [{ documentId: docUuid, purposes: ['quote'] }],
        lines: orphanFeePubLines,
      } as never),
    /无归属/,
  );
  const colOrphanHist = makeCol({
    proposalVersionId: 'ver-r13-orphan',
    latestAvailableVersionId: 'ver-r13-orphan',
    coverTotalMinor: '7000000',
    lines: [
      makeLine({
        id: 'oh-a1',
        proposalVersionId: 'ver-r13-orphan',
        lineNo: 1,
        supplierItemName: '主机A1',
        supplierLineTotalMinor: '6400000',
        itemLinks: [{ id: 'lkoh1', quoteLineId: 'oh-a1', projectItemId: 'item-a1', itemCode: 'A1', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }],
      }),
      makeLine({
        id: 'oh-fee',
        proposalVersionId: 'ver-r13-orphan',
        lineNo: 2,
        pricingRole: 'separate_fee',
        feeBindingMode: 'mandatory',
        requiredWithQuoteLineId: null,
        supplierItemName: '历史悬空安装费',
        supplierLineTotalMinor: '600000',
        itemLinks: [],
      }),
    ],
  });
  const resOrphan = evaluateComparisonMatrix({
    scopeMode: 'custom_items',
    targetItems: [itemA1],
    columns: [colOrphanHist],
    columnMetaByVersionId: { 'ver-r13-orphan': metaAB },
    selectedLines: [{ quoteLineId: 'oh-a1' }],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [],
  });
  assert.equal(resOrphan.combination.isCombinationValid, false, '历史无归属 mandatory 费用未计入时组合不得成立');
  assert.equal(resOrphan.targetItems[0].cellsByVersionId['ver-r13-orphan'].comparableMinor, undefined);
  assert.ok(
    evaluateAwardColumnConditions(colOrphanHist, new Set(['oh-a1']), undefined, [{ lineId: 'oh-a1', itemId: 'item-a1' }]).blockingMessages.length > 0,
    '历史无归属 mandatory 费用必须阻断 Awards 锁定',
  );

  // 7) Round 13 P1-1: 结构化配套带首尾空白引用在 DTO 与 verifyManual 一致放行；商务条件返回规范化 trim 值并由 responses.service.ts 消费
  const paddedAccLines = [
    hostLine,
    {
      id: 'fee-pad',
      lineNo: 2,
      responseType: 'offered',
      pricingRole: 'separate_fee',
      feeBindingMode: 'mandatory',
      parentLineNo: 1,
      partKind: 'accessory',
      costMode: 'additional',
      requiredWithQuoteLineId: ' host-1 ',
      supplierItemName: '带空白引用安装费',
      supplierLineTotalMinor: '600000',
      itemLinks: [],
    },
  ];
  const paddedDtoRes = validatePublishProposalBodyStructure({
    lines: paddedAccLines,
    documentLinks: [{ documentId: docUuid, purposes: ['quote'] }],
    commercialConditions: [
      { targetLineId: ' host-1 ', ruleType: 'requires_lines', requiredLineIds: [' fee-pad '] },
    ],
  });
  assert.equal(paddedDtoRes.ok, true);
  if (paddedDtoRes.ok) {
    assert.equal(paddedDtoRes.value.commercialConditions[0].targetLineId, 'host-1');
    assert.deepEqual(paddedDtoRes.value.commercialConditions[0].requiredLineIds, ['fee-pad']);
  }
  assert.doesNotThrow(() =>
    verifyManual({
      manualCheck: { rowCount: 2, totalMinor: '7000000' },
      documentLinks: [{ documentId: docUuid, purposes: ['quote'] }],
      lines: paddedAccLines,
    } as never),
  );
  assert.match(responsesSrc, /commercialConditions:\s*validatedStructure\.commercialConditions/);

  // 8) Round 14 P0-1: 必配费链式绑定另一笔费用（安装附加费 -> 安装费 -> A1）：发布双层拒绝，历史数据阻断单项参评、组合、最低价与 Awards 锁定
  const feeChainPubLines = [
    hostLine,
    { id: 'fc-1', lineNo: 2, responseType: 'offered', pricingRole: 'separate_fee', feeBindingMode: 'mandatory', requiredWithQuoteLineId: 'host-1', supplierItemName: '安装费', supplierLineTotalMinor: '600000', itemLinks: [] },
    { id: 'fc-2', lineNo: 3, responseType: 'offered', pricingRole: 'separate_fee', feeBindingMode: 'mandatory', requiredWithQuoteLineId: 'fc-1', supplierItemName: '安装附加费', supplierLineTotalMinor: '100000', itemLinks: [] },
  ];
  assert.equal(
    validatePublishProposalBodyStructure({
      lines: feeChainPubLines,
      documentLinks: [{ documentId: docUuid, purposes: ['quote'] }],
    }).ok,
    false,
    'Round 14 P0-1: DTO 必须拒绝必配费绑定另一笔费用',
  );
  assert.throws(
    () =>
      verifyManual({
        manualCheck: { rowCount: 3, totalMinor: '7100000' },
        documentLinks: [{ documentId: docUuid, purposes: ['quote'] }],
        lines: feeChainPubLines,
      } as never),
    /供货承价主机行/,
  );
  const colChainA = makeCol({
    invitationId: 'inv-fc-a',
    supplierId: 'sup-fc-a',
    supplierName: '甲厂(71k含费用链)',
    proposalId: 'prop-fc-a',
    proposalVersionId: 'ver-fc-a',
    latestAvailableVersionId: 'ver-fc-a',
    coverTotalMinor: '7100000',
    lines: [
      makeLine({ id: 'fca-host', proposalVersionId: 'ver-fc-a', lineNo: 1, supplierItemName: 'A1主机', supplierLineTotalMinor: '6400000', itemLinks: [{ id: 'lkfca1', quoteLineId: 'fca-host', projectItemId: 'item-a1', itemCode: 'A1', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }] }),
      makeLine({ id: 'fca-f1', proposalVersionId: 'ver-fc-a', lineNo: 2, pricingRole: 'separate_fee', feeBindingMode: 'mandatory', requiredWithQuoteLineId: 'fca-host', supplierItemName: '安装费', supplierLineTotalMinor: '600000', itemLinks: [] }),
      makeLine({ id: 'fca-f2', proposalVersionId: 'ver-fc-a', lineNo: 3, pricingRole: 'separate_fee', feeBindingMode: 'mandatory', requiredWithQuoteLineId: 'fca-f1', supplierItemName: '安装附加费', supplierLineTotalMinor: '100000', itemLinks: [] }),
    ],
  });
  const colChainB = makeCol({
    invitationId: 'inv-fc-b',
    supplierId: 'sup-fc-b',
    supplierName: '乙厂(70.5k)',
    proposalId: 'prop-fc-b',
    proposalVersionId: 'ver-fc-b',
    latestAvailableVersionId: 'ver-fc-b',
    coverTotalMinor: '7050000',
    lines: [
      makeLine({ id: 'fcb-host', proposalVersionId: 'ver-fc-b', lineNo: 1, supplierItemName: 'A1主机', supplierLineTotalMinor: '7050000', itemLinks: [{ id: 'lkfcb1', quoteLineId: 'fcb-host', projectItemId: 'item-a1', itemCode: 'A1', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }] }),
    ],
  });
  const resChain = evaluateComparisonMatrix({
    scopeMode: 'custom_items',
    targetItems: [itemA1],
    columns: [colChainA, colChainB],
    columnMetaByVersionId: { 'ver-fc-a': metaAB, 'ver-fc-b': metaAB },
    selectedLines: [{ quoteLineId: 'fca-host' }, { quoteLineId: 'fca-f1' }],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [],
  });
  assert.equal(resChain.targetItems[0].cellsByVersionId['ver-fc-a'].comparableMinor, undefined, '含未归属费用链的报价不得参与单项最低价评比');
  assert.equal(resChain.targetItems[0].lowestVersionIds, undefined, '甲厂 71k 绝不可因漏算 1k 附加费而反超乙厂 70.5k 拿到最低价');
  assert.equal(resChain.combination.isCombinationValid, false, '漏算安装附加费时组合不得成立');
  assert.ok(
    evaluateAwardColumnConditions(colChainA, new Set(['fca-host']), undefined, [{ lineId: 'fca-host', itemId: 'item-a1' }]).blockingMessages.length > 0,
    '含费用链的历史报价必须阻断 Awards 锁定',
  );

  // 9) Round 14 P0-2: 整套报价 bundle_total (64k) + 显式绑定无 itemLinks 的必配费 (6k)：实时与旧快照 Excel Sheet 1 数值明细之和均为 70,000（绝非 64,000）
  const colBundleFee = makeCol({
    proposalVersionId: 'ver-r14-bundle',
    latestAvailableVersionId: 'ver-r14-bundle',
    coverTotalMinor: '7000000',
    lines: [
      makeLine({
        id: 'bf-main',
        proposalVersionId: 'ver-r14-bundle',
        lineNo: 1,
        pricingRole: 'bundle_total',
        supplierItemName: 'A1+B2整套',
        supplierLineTotalMinor: '6400000',
        itemLinks: [
          { id: 'lkbf1', quoteLineId: 'bf-main', projectItemId: 'item-a1', itemCode: 'A1', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' },
          { id: 'lkbf2', quoteLineId: 'bf-main', projectItemId: 'item-b2', itemCode: 'B2', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' },
        ],
      }),
      makeLine({
        id: 'bf-fee',
        proposalVersionId: 'ver-r14-bundle',
        lineNo: 2,
        pricingRole: 'separate_fee',
        feeBindingMode: 'mandatory',
        requiredWithQuoteLineId: 'bf-main',
        supplierItemName: '整套显式安装费',
        supplierLineTotalMinor: '600000',
        itemLinks: [],
      }),
    ],
  });
  const evalBundleFee = evaluateComparisonMatrix({
    scopeMode: 'custom_items',
    targetItems: [itemA1, itemB2],
    columns: [colBundleFee],
    columnMetaByVersionId: { 'ver-r14-bundle': metaAB },
    selectedLines: [{ quoteLineId: 'bf-main' }, { quoteLineId: 'bf-fee' }],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [],
  });
  const liveBundleSheet1 = await sumSheet1ItemTotals(evalBundleFee, true);
  assert.equal(liveBundleSheet1.sum, 70000, 'Round 14 P0-2: 实时整套+显式必配费 Sheet 1 数值明细之和必须为 70,000');
  assert.equal(liveBundleSheet1.ws1.getCell(5, 6).value, 70000);
  assert.equal(liveBundleSheet1.ws1.getCell(6, 6).value, '（含于整套价）');
  const legacyBundleSnap = JSON.parse(JSON.stringify(evalBundleFee)) as ReturnType<typeof evaluateComparisonMatrix>;
  for (const row of legacyBundleSnap.targetItems) {
    for (const ln of row.cellsByVersionId['ver-r14-bundle']?.lines ?? []) {
      delete (ln as { includedMandatoryFeeLineIds?: string[] }).includedMandatoryFeeLineIds;
    }
  }
  assert.equal(
    (await sumSheet1ItemTotals(legacyBundleSnap, false)).sum,
    70000,
    'Round 14 P0-2: 旧冻结快照整套+显式必配费 Sheet 1 数值明细之和同样必须为 70,000',
  );

  // 10) Round 14 P0-3: 服务端锁定防线按 lockVersionIds 检查未归属有效供货主机的必配费用（覆盖悬空与费用链）
  assert.equal(okUpper.ok, true);
  if (okUpper.ok) {
    assert.deepEqual(okUpper.value.lockVersionIds, [verUuid]);
  }
  assert.match(evalServiceSrc, /validated\.lockVersionIds\.length > 0/);
  assert.match(evalServiceSrc, /unresolvedFeeRows/);

  // 11) Round 14 P1-1: feeBindingMode 首尾空白统一规范化、非法显式值返回 400，严禁静默降级为 independent
  const paddedModeLines = [
    hostLine,
    { id: 'fm-1', lineNo: 2, responseType: 'offered', pricingRole: 'separate_fee', feeBindingMode: ' mandatory ', requiredWithQuoteLineId: 'host-1', supplierItemName: '安装费', supplierLineTotalMinor: '600000', itemLinks: [] },
  ];
  assert.equal(
    validatePublishProposalBodyStructure({
      lines: paddedModeLines,
      documentLinks: [{ documentId: docUuid, purposes: ['quote'] }],
    }).ok,
    true,
  );
  assert.doesNotThrow(() =>
    verifyManual({
      manualCheck: { rowCount: 2, totalMinor: '7000000' },
      documentLinks: [{ documentId: docUuid, purposes: ['quote'] }],
      lines: paddedModeLines,
    } as never),
  );
  assert.equal(
    validatePublishProposalBodyStructure({
      lines: [
        hostLine,
        { id: 'fm-bad', lineNo: 2, responseType: 'offered', pricingRole: 'separate_fee', feeBindingMode: 'bogus', requiredWithQuoteLineId: 'host-1', supplierItemName: '安装费', supplierLineTotalMinor: '600000', itemLinks: [] },
      ],
      documentLinks: [{ documentId: docUuid, purposes: ['quote'] }],
    }).ok,
    false,
    'Round 14 P1-1: 非法显式 feeBindingMode 必须返回 400，不得静默降级',
  );
  assert.match(responsesSrc, /const trimmedFeeMode = typeof ln\.feeBindingMode === 'string' \? ln\.feeBindingMode\.trim\(\) : ''/);

  // 12) Round 15 P0-1: 多工位合报 groupCodes (64k) + 显式必配安装费 (6k, itemLinks: []) -> 网页小计、实时 Excel、旧快照 Excel 均严格为 70,000（绝非 64,000），且仍不可参与单项最低价
  const colGroupFee = makeCol({
    proposalVersionId: 'ver-r15-group',
    latestAvailableVersionId: 'ver-r15-group',
    coverTotalMinor: '7000000',
    lines: [
      makeLine({
        id: 'gf-host',
        proposalVersionId: 'ver-r15-group',
        lineNo: 1,
        pricingRole: 'single_item',
        supplierItemName: 'A1+B2合报主机',
        supplierLineTotalMinor: '6400000',
        groupCodes: ['A1', 'B2'],
        itemLinks: [],
      }),
      makeLine({
        id: 'gf-fee',
        proposalVersionId: 'ver-r15-group',
        lineNo: 2,
        pricingRole: 'separate_fee',
        feeBindingMode: 'mandatory',
        parentLineNo: 1,
        partKind: 'accessory',
        costMode: 'additional',
        requiredWithQuoteLineId: 'gf-host',
        supplierItemName: '合报显式安装费',
        supplierLineTotalMinor: '600000',
        itemLinks: [],
      }),
    ],
  });
  const evalGroupFee = evaluateComparisonMatrix({
    scopeMode: 'custom_items',
    targetItems: [itemA1, itemB2],
    columns: [colGroupFee],
    columnMetaByVersionId: { 'ver-r15-group': metaAB },
    selectedLines: [],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [],
  });
  assert.equal(evalGroupFee.targetItems[0].cellsByVersionId['ver-r15-group'].comparableMinor, undefined, '合报行仍不得参与单台最低价');
  assert.equal(summarizeScopedColumn(evalGroupFee.columns[0], evalGroupFee.targetItems).amountMinor, '7000000', 'Round 15 P0-1: 网页小计必须为 70,000（含显式必配费）');
  const liveGroupSheet1 = await sumSheet1ItemTotals(evalGroupFee, true);
  assert.equal(liveGroupSheet1.sum, 70000, 'Round 15 P0-1: 实时 Excel Sheet 1 数值明细之和必须为 70,000');
  assert.equal(liveGroupSheet1.ws1.getCell(5, 6).value, 70000);
  assert.equal(liveGroupSheet1.ws1.getCell(6, 6).value, '（合报价见首项）');
  const legacyGroupSnap = JSON.parse(JSON.stringify(evalGroupFee)) as ReturnType<typeof evaluateComparisonMatrix>;
  for (const row of legacyGroupSnap.targetItems) {
    for (const ln of row.cellsByVersionId['ver-r15-group']?.lines ?? []) {
      delete (ln as { includedMandatoryFeeLineIds?: string[] }).includedMandatoryFeeLineIds;
    }
  }
  const normLegacyGroup = normalizeLegacyComparisonSnapshot(legacyGroupSnap);
  assert.equal(summarizeScopedColumn(normLegacyGroup.columns[0], normLegacyGroup.targetItems).amountMinor, '7000000');
  assert.equal((await sumSheet1ItemTotals(legacyGroupSnap, false)).sum, 70000, '旧冻结合报快照 Sheet 1 同样为 70,000');

  // 13) Round 15 P0-2: 真实 HEAD 历史免费主机快照（无 groupTotalMinor、无 includedMandatoryFeeLineIds，安装费无独立 itemLinks）-> 归一化后网页与 Excel 均为 6,000（绝非 0）
  const colFreeNoLink = makeCol({
    proposalVersionId: 'ver-r15-free-legacy',
    latestAvailableVersionId: 'ver-r15-free-legacy',
    coverTotalMinor: '600000',
    lines: [
      makeLine({
        id: 'fl-host',
        proposalVersionId: 'ver-r15-free-legacy',
        lineNo: 1,
        pricingRole: 'free_of_charge',
        supplierItemName: '免费主机A1',
        supplierLineTotalMinor: '0',
        itemLinks: [{ id: 'lkfl1', quoteLineId: 'fl-host', projectItemId: 'item-a1', itemCode: 'A1', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }],
      }),
      makeLine({
        id: 'fl-fee',
        proposalVersionId: 'ver-r15-free-legacy',
        lineNo: 2,
        pricingRole: 'separate_fee',
        feeBindingMode: 'mandatory',
        requiredWithQuoteLineId: 'fl-host',
        supplierItemName: '免费主机显式安装费',
        supplierLineTotalMinor: '600000',
        itemLinks: [],
      }),
    ],
  });
  for (const mode of ['selected_union', 'custom_items'] as const) {
    const baseEval = evaluateComparisonMatrix({
      scopeMode: mode,
      targetItems: [itemA1],
      columns: [colFreeNoLink],
      columnMetaByVersionId: { 'ver-r15-free-legacy': metaAB },
      selectedLines: [{ quoteLineId: 'fl-host' }, { quoteLineId: 'fl-fee' }],
      comparisonCurrency: 'CNY',
      minorUnit: 2,
      exchangeRates: [],
    });
    // 构造真实 HEAD 旧快照：清掉 groupTotalMinor 与 includedMandatoryFeeLineIds，displayText 退回「免费（0）」
    const headFreeSnap = JSON.parse(JSON.stringify(baseEval)) as ReturnType<typeof evaluateComparisonMatrix>;
    const headCell = headFreeSnap.targetItems[0].cellsByVersionId['ver-r15-free-legacy'];
    headCell.displayText = '免费（0）';
    headCell.lineTotalMinor = '0';
    for (const ln of headCell.lines ?? []) {
      delete (ln as { groupTotalMinor?: string }).groupTotalMinor;
      delete (ln as { includedMandatoryFeeLineIds?: string[] }).includedMandatoryFeeLineIds;
      ln.displayText = '免费（0）';
    }
    const normFree = normalizeLegacyComparisonSnapshot(headFreeSnap);
    assert.equal(
      summarizeScopedColumn(normFree.columns[0], normFree.targetItems).amountMinor,
      '600000',
      `Round 15 P0-2 (${mode}): HEAD 历史免费主机快照归一化后网页范围小计必须为 6,000（绝非 0）`,
    );
    const frozenFreeSheet1 = await sumSheet1ItemTotals(headFreeSnap, false);
    assert.equal(frozenFreeSheet1.sum, 6000, `Round 15 P0-2 (${mode}): HEAD 历史免费主机快照 Excel Sheet 1 F5 必须为 6,000（绝非 0）`);
    assert.equal(frozenFreeSheet1.ws1.getCell(5, 6).value, 6000);
  }

  // 14) Round 15 P1-1: responseType / pricingRole 首尾空白在金额计算与核对前完成规范化，不清空合价也不绕过核对
  const paddedRespLines = [
    { ...hostLine, pricingRole: ' single_item ' },
    { id: 'pr-fee', lineNo: 2, responseType: ' offered ', pricingRole: ' separate_fee ', feeBindingMode: ' mandatory ', requiredWithQuoteLineId: 'host-1', supplierItemName: '安装费', supplierLineTotalMinor: '600000', itemLinks: [] },
  ];
  assert.doesNotThrow(
    () =>
      verifyManual({
        manualCheck: { rowCount: 2, totalMinor: '7000000' },
        documentLinks: [{ documentId: docUuid, purposes: ['quote'] }],
        lines: paddedRespLines,
      } as never),
    'Round 15 P1-1: 带空白的 responseType/pricingRole 按正确总价 70,000 须通过核对',
  );
  assert.throws(
    () =>
      verifyManual({
        manualCheck: { rowCount: 2, totalMinor: '6400000' },
        documentLinks: [{ documentId: docUuid, purposes: ['quote'] }],
        lines: paddedRespLines,
      } as never),
    /合计不符/,
    'Round 15 P1-1: 带空白 responseType 的 6,000 费用绝不可被跳过而让 64,000 误过核对',
  );

  // 15) Round 15 P1-2: 手动全选费用链三行（主机+安装费+安装附加费），组合仍必须判不成立，与 Awards 和服务端锁定一致
  const resChainAllSelected = evaluateComparisonMatrix({
    scopeMode: 'custom_items',
    targetItems: [itemA1],
    columns: [colChainA],
    columnMetaByVersionId: { 'ver-fc-a': metaAB },
    selectedLines: [{ quoteLineId: 'fca-host' }, { quoteLineId: 'fca-f1' }, { quoteLineId: 'fca-f2' }],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [],
  });
  assert.equal(
    resChainAllSelected.combination.isCombinationValid,
    false,
    'Round 15 P1-2: 手动全选费用链三行后组合仍必须阻断（结构错误不可靠勾选绕过）',
  );

  // 16) Round 15 P1-3: 服务端锁定预查 SQL 兼容历史显式绑定到合法 included_in_line 子项的必配费，同时继续拦截费用链与悬空费用
  assert.match(evalServiceSrc, /h\.pricing_role = 'included_in_line'/);

  // 17) Round 16 P0-1 + Round 17 P1-1 / P1-3: selected_union 中 A1(64k) + 显式绑 A1 但挂参考项 B2(info_reference) 的必配费(6k)
  // 真实网页仅勾选唯一可见行 A1 即自动带入必配费并 70,000 成立；实时与归一化历史快照 extraRows 均去重清零（网页与 Sheet 1 均绝无 70k+6k 重显/重算）
  const colUnionExtra = makeCol({
    proposalVersionId: 'ver-r16-union',
    latestAvailableVersionId: 'ver-r16-union',
    coverTotalMinor: '7000000',
    lines: [
      makeLine({
        id: 'u16-host',
        proposalVersionId: 'ver-r16-union',
        lineNo: 1,
        supplierItemName: 'A1主机',
        supplierLineTotalMinor: '6400000',
        itemLinks: [{ id: 'lku1', quoteLineId: 'u16-host', projectItemId: 'item-a1', itemCode: 'A1', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }],
      }),
      makeLine({
        id: 'u16-fee',
        proposalVersionId: 'ver-r16-union',
        lineNo: 2,
        pricingRole: 'separate_fee',
        feeBindingMode: 'mandatory',
        requiredWithQuoteLineId: 'u16-host',
        supplierItemName: 'A1显式安装费(参考B2)',
        supplierLineTotalMinor: '600000',
        itemLinks: [{ id: 'lku2', quoteLineId: 'u16-fee', projectItemId: 'item-b2', itemCode: 'B2', coverageRole: 'info_reference', offeredQtyRaw: null, offeredQtyNum: null, offeredUnit: null }],
      }),
    ],
  });
  // Round 17 P1-1: 模拟真实网页操作路径，仅勾选唯一可见行 u16-host，不手工构造隐藏费用 ID
  const evalUnionExtra = evaluateComparisonMatrix({
    scopeMode: 'selected_union',
    targetItems: [itemA1],
    columns: [colUnionExtra],
    columnMetaByVersionId: { 'ver-r16-union': metaAB },
    selectedLines: [{ quoteLineId: 'u16-host' }],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [],
  });
  assert.equal(evalUnionExtra.extraRows.length, 0, 'Round 16 P0-1: 已并入可见主机组价的必配费不得重复落入 extraRows');
  assert.equal(evalUnionExtra.combination.isCombinationValid, true, 'Round 17 P1-1: 仅勾唯一可见主机必须自动带入无独立入口的显式必配费并成立');
  assert.equal(evalUnionExtra.combination.convertedTotalMinor, '7000000', 'Round 17 P1-1: 仅勾主机组合金额必须为 70,000');
  assert.ok(evalUnionExtra.combination.selectedLineIds.includes('u16-fee'));
  const sumSheet1AllNumeric = async (snap: ReturnType<typeof evaluateComparisonMatrix>, isLive: boolean) => {
    const buf = await renderComparisonWorkbook('R16', snap, { isLive });
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(buf as unknown as ArrayBuffer);
    const ws1 = wb.worksheets[0];
    let sum = 0;
    let hasRolledUpText = false;
    for (let r = 5; r <= ws1.rowCount; r += 1) {
      const lbl = String(ws1.getCell(r, 1).value ?? '');
      if (lbl === '整单报价' || lbl === '报价汇总') break;
      const val = ws1.getCell(r, 6).value;
      if (val === '（已并入主机组价）') hasRolledUpText = true;
      const num =
        typeof val === 'number'
          ? val
          : val && typeof val === 'object' && 'result' in val && typeof (val as { result?: unknown }).result === 'number'
            ? (val as { result: number }).result
            : null;
      if (num !== null) sum += num;
    }
    return { sum, hasRolledUpText, ws1 };
  };
  assert.equal((await sumSheet1AllNumeric(evalUnionExtra, true)).sum, 70000, 'Round 16 P0-1: 实时 selected_union Sheet 1 合计必须为 70,000');
  const legacyUnionSnap = JSON.parse(JSON.stringify(evalUnionExtra)) as ReturnType<typeof evaluateComparisonMatrix>;
  legacyUnionSnap.extraRows = [
    {
      rowKey: 'ver-r16-union:u16-fee',
      proposalVersionId: 'ver-r16-union',
      quoteLineId: 'u16-fee',
      supplierName: 'A厂',
      pricingRole: 'separate_fee',
      feeBindingMode: 'mandatory',
      deviationLevel: 'normal',
      supplierItemName: 'A1显式安装费(参考B2)',
      supplierSpecText: null,
      quantityRaw: '1',
      displayText: '独立费用 6,000.00 CNY',
      amountMinor: '600000',
      currency: 'CNY',
      minorUnit: 2,
    },
  ];
  const normLegacyUnion = normalizeLegacyComparisonSnapshot(legacyUnionSnap);
  assert.equal(normLegacyUnion.extraRows.length, 0, 'Round 17 P1-3: 历史快照归一化后必须同步清除已并入主机组价的 extraRows，避免网页明细重复显价 70k+6k');
  const frozenUnionRes = await sumSheet1AllNumeric(legacyUnionSnap, false);
  assert.equal(frozenUnionRes.sum, 70000, 'Round 16 P0-1: 旧冻结快照 extraRows 含已并入费用时 Sheet 1 合计仍为 70,000（绝非 76,000）');

  // 18) Round 16 P0-2: 真实 HEAD 历史 single_item A1(64k) + included_in_line B2 + 必配费(6k, itemLinks:[B2]) 快照（无 groupTotalMinor/无 includedMandatoryFeeLineIds），仅筛 A1 时网页与 Excel 均为 70,000（绝非 64,000）
  const colChildFeeLegacy = makeCol({
    proposalVersionId: 'ver-r16-child-legacy',
    latestAvailableVersionId: 'ver-r16-child-legacy',
    coverTotalMinor: '7000000',
    lines: [
      makeLine({
        id: 'cf-host',
        proposalVersionId: 'ver-r16-child-legacy',
        lineNo: 1,
        supplierItemName: 'A1主机',
        supplierLineTotalMinor: '6400000',
        itemLinks: [{ id: 'lkcf1', quoteLineId: 'cf-host', projectItemId: 'item-a1', itemCode: 'A1', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }],
      }),
      makeLine({
        id: 'cf-child',
        proposalVersionId: 'ver-r16-child-legacy',
        lineNo: 2,
        pricingRole: 'included_in_line',
        includedInQuoteLineId: 'cf-host',
        supplierItemName: '已含子件B2',
        supplierLineTotalMinor: null,
        itemLinks: [{ id: 'lkcf2', quoteLineId: 'cf-child', projectItemId: 'item-b2', itemCode: 'B2', coverageRole: 'supply_included', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }],
      }),
      makeLine({
        id: 'cf-fee',
        proposalVersionId: 'ver-r16-child-legacy',
        lineNo: 3,
        pricingRole: 'separate_fee',
        feeBindingMode: 'mandatory',
        requiredWithQuoteLineId: null,
        supplierItemName: 'B2必配安装费',
        supplierLineTotalMinor: '600000',
        itemLinks: [{ id: 'lkcf3', quoteLineId: 'cf-fee', projectItemId: 'item-b2', itemCode: 'B2', coverageRole: 'info_reference', offeredQtyRaw: null, offeredQtyNum: null, offeredUnit: null }],
      }),
    ],
  });
  const evalChildFeeBase = evaluateComparisonMatrix({
    scopeMode: 'custom_items',
    targetItems: [itemA1],
    columns: [colChildFeeLegacy],
    columnMetaByVersionId: { 'ver-r16-child-legacy': metaAB },
    selectedLines: [{ quoteLineId: 'cf-host' }, { quoteLineId: 'cf-fee' }],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [],
  });
  const headChildFeeSnap = JSON.parse(JSON.stringify(evalChildFeeBase)) as ReturnType<typeof evaluateComparisonMatrix>;
  const headChildCell = headChildFeeSnap.targetItems[0].cellsByVersionId['ver-r16-child-legacy'];
  headChildCell.displayText = '64,000.00 CNY';
  headChildCell.lineTotalMinor = '6400000';
  for (const ln of headChildCell.lines ?? []) {
    delete (ln as { groupTotalMinor?: string }).groupTotalMinor;
    delete (ln as { includedMandatoryFeeLineIds?: string[] }).includedMandatoryFeeLineIds;
    ln.displayText = '64,000.00 CNY';
    ln.lineTotalMinor = '6400000';
  }
  const normChildFee = normalizeLegacyComparisonSnapshot(headChildFeeSnap);
  assert.equal(
    summarizeScopedColumn(normChildFee.columns[0], normChildFee.targetItems).amountMinor,
    '7000000',
    'Round 16 P0-2: HEAD 历史含子件必配费快照归一化后网页范围小计必须为 70,000（绝非 64,000）',
  );
  const frozenChildSheet1 = await sumSheet1ItemTotals(headChildFeeSnap, false);
  assert.equal(frozenChildSheet1.sum, 70000, 'Round 16 P0-2: HEAD 历史含子件必配费快照 Excel Sheet 1 F5 必须为 70,000（绝非 64,000）');
  assert.equal(frozenChildSheet1.ws1.getCell(5, 6).value, 70000);

  // 19) Round 16 P1-1: 禁止发布 included_in_line 指向 separate_fee，且服务端锁定 SQL 共享设备分支必须核验父级为有效供货承价主机
  const incToFeeLines = [
    hostLine,
    { id: 'f-parent', lineNo: 2, responseType: 'offered', pricingRole: 'separate_fee', feeBindingMode: 'independent', supplierItemName: '独立费用', supplierLineTotalMinor: '600000', itemLinks: [] },
    { id: 'c-bad', lineNo: 3, responseType: 'offered', pricingRole: 'included_in_line', includedInQuoteLineId: 'f-parent', supplierItemName: '挂到费用上的子件', supplierLineTotalMinor: null, itemLinks: [] },
  ];
  assert.equal(
    validatePublishProposalBodyStructure({
      lines: incToFeeLines,
      documentLinks: [{ documentId: docUuid, purposes: ['quote'] }],
    }).ok,
    false,
    'Round 16 P1-1: DTO 必须拒绝 included_in_line 指向 separate_fee',
  );
  assert.throws(
    () =>
      verifyManual({
        manualCheck: { rowCount: 3, totalMinor: '7000000' },
        documentLinks: [{ documentId: docUuid, purposes: ['quote'] }],
        lines: incToFeeLines,
      } as never),
    /供货承价主机行/,
  );
  assert.match(evalServiceSrc, /hp\.id = hl_line\.included_in_quote_line_id/);
  assert.match(evalServiceSrc, /hp\.pricing_role IN \('single_item', 'bundle_total', 'free_of_charge'\)/);

  // 20) Round 17 P0-1 & P0-2: 真实 HEAD 历史快照两家竞争（甲 64k+6k=70k vs 乙 68k）+ 漏选必配费误判成立
  // 归一化后必须同步改判最低价为乙厂（68k）、将原组合翻为未成立并保持幂等，且跨币种缺汇率 fail-closed 取消最低价
  const colR17A = makeCol({
    invitationId: 'inv-r17-a',
    supplierId: 'sup-r17-a',
    supplierName: '甲厂',
    proposalId: 'prop-r17-a',
    proposalVersionId: 'ver-r17-a',
    latestAvailableVersionId: 'ver-r17-a',
    coverTotalMinor: '7000000',
    scopeItemIdsAtQuoteTime: ['item-a1', 'item-b2'],
    currentScopeItemIds: ['item-a1', 'item-b2'],
    lines: [
      makeLine({ id: 'r17-a-host', proposalVersionId: 'ver-r17-a', lineNo: 1, supplierItemName: 'A1主机', supplierLineTotalMinor: '6400000', itemLinks: [{ id: 'lkr17a1', quoteLineId: 'r17-a-host', projectItemId: 'item-a1', itemCode: 'A1', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }] }),
      makeLine({ id: 'r17-a-b2', proposalVersionId: 'ver-r17-a', lineNo: 2, pricingRole: 'included_in_line', includedInQuoteLineId: 'r17-a-host', supplierItemName: 'B2配套', supplierLineTotalMinor: null, itemLinks: [{ id: 'lkr17a2', quoteLineId: 'r17-a-b2', projectItemId: 'item-b2', itemCode: 'B2', coverageRole: 'supply_included', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }] }),
      makeLine({ id: 'r17-a-fee', proposalVersionId: 'ver-r17-a', lineNo: 3, pricingRole: 'separate_fee', feeBindingMode: 'mandatory', requiredWithQuoteLineId: null, supplierItemName: 'B2必配安装费', supplierLineTotalMinor: '600000', itemLinks: [{ id: 'lkr17a3', quoteLineId: 'r17-a-fee', projectItemId: 'item-b2', itemCode: 'B2', coverageRole: 'info_reference', offeredQtyRaw: null, offeredQtyNum: null, offeredUnit: null }] }),
    ],
  });
  const colR17B = makeCol({
    invitationId: 'inv-r17-b',
    supplierId: 'sup-r17-b',
    supplierName: '乙厂',
    proposalId: 'prop-r17-b',
    proposalVersionId: 'ver-r17-b',
    latestAvailableVersionId: 'ver-r17-b',
    coverTotalMinor: '6800000',
    scopeItemIdsAtQuoteTime: ['item-a1', 'item-b2'],
    currentScopeItemIds: ['item-a1', 'item-b2'],
    lines: [
      makeLine({ id: 'r17-b-host', proposalVersionId: 'ver-r17-b', lineNo: 1, supplierItemName: 'A1主机', supplierLineTotalMinor: '6800000', itemLinks: [{ id: 'lkr17b1', quoteLineId: 'r17-b-host', projectItemId: 'item-a1', itemCode: 'A1', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }] }),
      makeLine({ id: 'r17-b-b2', proposalVersionId: 'ver-r17-b', lineNo: 2, pricingRole: 'included_in_line', includedInQuoteLineId: 'r17-b-host', supplierItemName: 'B2配套', supplierLineTotalMinor: null, itemLinks: [{ id: 'lkr17b2', quoteLineId: 'r17-b-b2', projectItemId: 'item-b2', itemCode: 'B2', coverageRole: 'supply_included', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }] }),
    ],
  });
  const liveR17 = evaluateComparisonMatrix({
    scopeMode: 'custom_items',
    targetItems: [itemA1],
    allProjectItems: [itemA1, itemB2],
    columns: [colR17A, colR17B],
    columnMetaByVersionId: { 'ver-r17-a': metaAB, 'ver-r17-b': metaAB },
    selectedLines: [{ quoteLineId: 'r17-a-host' }],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [],
  });
  assert.deepEqual(liveR17.targetItems[0].lowestVersionIds, ['ver-r17-b']);
  // Round 18 P1-2: 实时仅筛 A1 且 B2 必配费无独立可见勾选入口时，勾选 A1 主机自动带入 B2 必配费并按 70,000 成立
  assert.equal(liveR17.combination.isCombinationValid, true);
  assert.equal(liveR17.combination.convertedTotalMinor, '7000000');
  assert.ok(liveR17.combination.selectedLineIds.includes('r17-a-fee'));

  // 还原真实 HEAD(c695f7c) 旧冻结快照（v2.3）：甲厂被误记 64k 且标为最低，组合仅选 r17-a-host 却被误标成立
  const headR17Snap = JSON.parse(JSON.stringify(liveR17)) as ReturnType<typeof evaluateComparisonMatrix>;
  headR17Snap.calcRuleVersion = 'v2.3';
  const headR17CellA = headR17Snap.targetItems[0].cellsByVersionId['ver-r17-a'];
  headR17CellA.displayText = '64,000.00 CNY';
  headR17CellA.lineTotalMinor = '6400000';
  headR17CellA.comparableMinor = '6400000';
  delete headR17CellA.rankAmountMinor;
  delete headR17CellA.rank;
  for (const ln of headR17CellA.lines ?? []) {
    delete (ln as { groupTotalMinor?: string }).groupTotalMinor;
    delete (ln as { includedMandatoryFeeLineIds?: string[] }).includedMandatoryFeeLineIds;
    ln.displayText = '64,000.00 CNY';
    ln.lineTotalMinor = '6400000';
  }
  headR17Snap.targetItems[0].lowestVersionIds = ['ver-r17-a'];
  headR17Snap.combination = {
    ...headR17Snap.combination,
    status: 'valid',
    isCombinationValid: true,
    convertedTotalMinor: '6400000',
    selectedLineIds: ['r17-a-host'],
    warnings: [],
  };

  const normR17 = normalizeLegacyComparisonSnapshot(headR17Snap);
  assert.equal(normR17.targetItems[0].cellsByVersionId['ver-r17-a'].comparableMinor, '7000000');
  assert.deepEqual(
    normR17.targetItems[0].lowestVersionIds,
    ['ver-r17-b'],
    'Round 17 P0-1: 历史快照甲厂从 64k 修正为 70k 后，最低价必须同步改判给乙厂 68k，绝不可 70k 击败 68k',
  );
  assert.equal(normR17.combination.isCombinationValid, false, 'Round 17 P0-2: 遗漏 B2 必配安装费的历史组合必须改判未成立');
  assert.equal(normR17.combination.status, 'invalid');
  assert.ok(normR17.combination.warnings.some((w) => w.code === 'MISSING_MANDATORY_FEE'));
  // 幂等性验证：二次调用不得重复追加警告
  const normR17Again = normalizeLegacyComparisonSnapshot(normR17);
  assert.equal(normR17Again.combination.warnings.length, normR17.combination.warnings.length);

  // 真实冻结 Excel 回读验证：甲厂 C5 不含 [最低]，乙厂 H5 含 [最低]，F5=70000，K5=68000，且组合状态为未成立
  const r17Buf = await renderComparisonWorkbook('R17历史快照验证', headR17Snap, { isLive: false });
  const r17Book = new ExcelJS.Workbook();
  await r17Book.xlsx.load(r17Buf as unknown as ArrayBuffer);
  const r17Ws1 = r17Book.worksheets[0];
  assert.doesNotMatch(String(r17Ws1.getCell(5, 3).value ?? ''), /\[最低\]/, 'Round 17 P0-1: Excel 甲厂(70k)绝不可显示 [最低]');
  assert.match(String(r17Ws1.getCell(5, 8).value ?? ''), /\[最低\]/, 'Round 17 P0-1: Excel 乙厂(68k)必须显示 [最低]');
  assert.equal(r17Ws1.getCell(5, 6).value, 70000);
  assert.equal(r17Ws1.getCell(5, 11).value, 68000);
  const r17AllText: string[] = [];
  r17Ws1.eachRow((row) => row.eachCell((c) => r17AllText.push(String(c.value ?? ''))));
  assert.ok(r17AllText.some((t) => t.includes('采购组合状态：未成立')), 'Round 17 P0-2: 冻结 Excel 必须显示采购组合状态：未成立');
  assert.ok(!r17AllText.some((t) => t.includes('采购组合状态：成立')), 'Round 17 P0-2: 冻结 Excel 绝不可同时显示组价 70k 与组合成立');

  // 跨币种历史快照：缺少冻结汇率时 fail-closed 取消最低价且连续重演 3 次深度相等（严格幂等，警告绝不被吞）；传入有效冻结汇率时精确重算
  const fxHeadSnap = JSON.parse(JSON.stringify(headR17Snap)) as ReturnType<typeof evaluateComparisonMatrix>;
  fxHeadSnap.columns[1].currency = 'USD';
  fxHeadSnap.columns[1].lines[0].supplierLineTotalMinor = '1000000'; // 10,000 USD
  const fxCellB = fxHeadSnap.targetItems[0].cellsByVersionId['ver-r17-b'];
  fxCellB.comparableMinor = '1000000'; // 10,000 USD
  delete fxCellB.rankAmountMinor;
  delete fxCellB.rank;
  fxCellB.lineTotalMinor = '1000000';
  fxCellB.displayText = '10000.00 USD';
  if (fxCellB.lines?.[0]) {
    fxCellB.lines[0].lineTotalMinor = '1000000';
    fxCellB.lines[0].displayText = '10000.00 USD';
  }
  const normFxNoRate = normalizeLegacyComparisonSnapshot(fxHeadSnap);
  assert.equal(normFxNoRate.targetItems[0].lowestVersionIds, undefined, 'Round 17 P0-1: 跨币种缺冻结汇率必须取消最低价');
  assert.ok(normFxNoRate.combination.warnings.some((w) => w.code === 'MISSING_EXCHANGE_RATE'));
  const normFxNoRate2 = normalizeLegacyComparisonSnapshot(normFxNoRate);
  const normFxNoRate3 = normalizeLegacyComparisonSnapshot(normFxNoRate2);
  assert.deepEqual(normFxNoRate2, normFxNoRate, 'Round 19 P1-1: 缺汇率二次重演必须深度相等，绝不吞掉 MISSING_EXCHANGE_RATE');
  assert.deepEqual(normFxNoRate3, normFxNoRate, 'Round 19 P1-1: 缺汇率三次重演必须深度相等');
  const normFxWithRate = normalizeLegacyComparisonSnapshot(fxHeadSnap, {
    exchangeRates: [{ fromCurrency: 'USD', toCurrency: 'CNY', rate: '6.8', rateDate: '2026-12-22' }],
  });
  assert.deepEqual(normFxWithRate.targetItems[0].lowestVersionIds, ['ver-r17-b']);

  // 21) Round 17 P1-2: 主机或同组其他必配费缺价时，无 itemLinks 的已知费用绝不消失，且网页小计正确标记 hasUnpriced=true
  const colPartialFee = makeCol({
    proposalVersionId: 'ver-r17-partfee',
    latestAvailableVersionId: 'ver-r17-partfee',
    coverTotalMinor: '7000000',
    lines: [
      makeLine({ id: 'pf-host', proposalVersionId: 'ver-r17-partfee', lineNo: 1, supplierItemName: 'A1主机', supplierLineTotalMinor: '6400000', itemLinks: [{ id: 'lkpf1', quoteLineId: 'pf-host', projectItemId: 'item-a1', itemCode: 'A1', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }] }),
      makeLine({ id: 'pf-install', proposalVersionId: 'ver-r17-partfee', lineNo: 2, pricingRole: 'separate_fee', feeBindingMode: 'mandatory', requiredWithQuoteLineId: 'pf-host', supplierItemName: '显式安装费', supplierLineTotalMinor: '600000', itemLinks: [] }),
      makeLine({ id: 'pf-debug', proposalVersionId: 'ver-r17-partfee', lineNo: 3, pricingRole: 'separate_fee', feeBindingMode: 'mandatory', requiredWithQuoteLineId: 'pf-host', supplierItemName: '显式调试费(未填价)', supplierLineTotalMinor: null, itemLinks: [] }),
    ],
  });
  const evalPartialFee = evaluateComparisonMatrix({
    scopeMode: 'custom_items',
    targetItems: [itemA1],
    columns: [colPartialFee],
    columnMetaByVersionId: { 'ver-r17-partfee': metaAB },
    selectedLines: [],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [],
  });
  assert.equal(evalPartialFee.extraRows.length, 2, 'Round 17 P1-2: 必配费组缺价未能并入主机时，已知 6k 费用与未填价调试费均须保留在 extraRows');
  assert.equal(evalPartialFee.targetItems[0].cellsByVersionId['ver-r17-partfee'].comparableMinor, undefined);
  const sumPartialFee = summarizeScopedColumn(evalPartialFee.columns[0], evalPartialFee.targetItems);
  assert.equal(sumPartialFee.amountMinor, '7000000', 'Round 17 P1-2: 网页小计应保留已知金额 64k + 6k = 70k');
  assert.equal(sumPartialFee.hasUnpriced, true, 'Round 17 P1-2: 同组存在未填价必配费时 hasUnpriced 必须为 true');
  assert.equal(sumPartialFee.pricedCount, 0);
  const partialFeeSheet1 = await sumSheet1AllNumeric(evalPartialFee, true);
  assert.equal(partialFeeSheet1.sum, 70000, 'Round 17 P1-2: Sheet 1 须保留已知 64k + 6k = 70k，绝不漏显安装费');

  // 主机合价为空 + 显式绑定 6k 安装费（无 itemLinks）-> 同样保留已知 6k 且标记 hasUnpriced=true
  const colUnpricedHost = makeCol({
    proposalVersionId: 'ver-r17-unpriced-host',
    latestAvailableVersionId: 'ver-r17-unpriced-host',
    coverTotalMinor: '600000',
    lines: [
      makeLine({ id: 'uh-host', proposalVersionId: 'ver-r17-unpriced-host', lineNo: 1, supplierItemName: 'A1主机(待报价)', supplierLineTotalMinor: null, itemLinks: [{ id: 'lkuh1', quoteLineId: 'uh-host', projectItemId: 'item-a1', itemCode: 'A1', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }] }),
      makeLine({ id: 'uh-install', proposalVersionId: 'ver-r17-unpriced-host', lineNo: 2, pricingRole: 'separate_fee', feeBindingMode: 'mandatory', requiredWithQuoteLineId: 'uh-host', supplierItemName: '已知安装费', supplierLineTotalMinor: '600000', itemLinks: [] }),
    ],
  });
  const evalUnpricedHost = evaluateComparisonMatrix({
    scopeMode: 'custom_items',
    targetItems: [itemA1],
    columns: [colUnpricedHost],
    columnMetaByVersionId: { 'ver-r17-unpriced-host': metaAB },
    selectedLines: [],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [],
  });
  assert.equal(evalUnpricedHost.extraRows.length, 1);
  const sumUnpricedHost = summarizeScopedColumn(evalUnpricedHost.columns[0], evalUnpricedHost.targetItems);
  assert.equal(sumUnpricedHost.amountMinor, '600000');
  assert.equal(sumUnpricedHost.hasUnpriced, true);
  assert.equal((await sumSheet1AllNumeric(evalUnpricedHost, true)).sum, 6000, 'Round 17 P1-2: 主机缺价时 Sheet 1 仍须保留已知安装费 6,000');

  // 22) Round 18 P0-1: 历史快照经由唯一统一引擎重演 -> 拦截范围外行（96k -> 64k 未成立）与跨承价单元重复覆盖 B2（84k 未成立）
  const colR18Scope = makeCol({
    proposalVersionId: 'ver-r18-scope',
    latestAvailableVersionId: 'ver-r18-scope',
    coverTotalMinor: '9600000',
    lines: [
      makeLine({ id: 'r18s-a1', proposalVersionId: 'ver-r18-scope', lineNo: 1, supplierItemName: 'A1主机', supplierLineTotalMinor: '6400000', itemLinks: [{ id: 'lkr18s1', quoteLineId: 'r18s-a1', projectItemId: 'item-a1', itemCode: 'A1', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }] }),
      makeLine({ id: 'r18s-b2', proposalVersionId: 'ver-r18-scope', lineNo: 2, supplierItemName: 'B2独立设备', supplierLineTotalMinor: '3200000', itemLinks: [{ id: 'lkr18s2', quoteLineId: 'r18s-b2', projectItemId: 'item-b2', itemCode: 'B2', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }] }),
    ],
  });
  const baseR18Scope = evaluateComparisonMatrix({
    scopeMode: 'custom_items',
    targetItems: [itemA1],
    columns: [colR18Scope],
    columnMetaByVersionId: { 'ver-r18-scope': metaAB },
    selectedLines: [{ quoteLineId: 'r18s-a1' }, { quoteLineId: 'r18s-b2' }],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [],
  });
  const headR18ScopeSnap = JSON.parse(JSON.stringify(baseR18Scope)) as ReturnType<typeof evaluateComparisonMatrix>;
  headR18ScopeSnap.calcRuleVersion = 'v2.3';
  headR18ScopeSnap.combination = {
    ...headR18ScopeSnap.combination,
    status: 'valid',
    isCombinationValid: true,
    convertedTotalMinor: '9600000',
    selectedLineIds: ['r18s-a1', 'r18s-b2'],
    warnings: [],
  };
  const normR18Scope = normalizeLegacyComparisonSnapshot(headR18ScopeSnap);
  assert.equal(normR18Scope.combination.isCombinationValid, false, 'Round 18 P0-1: 历史快照范围外设备不得成立');
  assert.equal(normR18Scope.combination.convertedTotalMinor, '6400000', 'Round 18 P0-1: 范围外 B2 不得计入 96k');
  assert.ok(normR18Scope.combination.warnings.some((w) => w.code === 'OUT_OF_SCOPE_SELECTION'));
  const r18ScopeBuf = await renderComparisonWorkbook('R18范围外验证', headR18ScopeSnap, { isLive: false });
  const r18ScopeBook = new ExcelJS.Workbook();
  await r18ScopeBook.xlsx.load(r18ScopeBuf as unknown as ArrayBuffer);
  const r18ScopeTexts: string[] = [];
  r18ScopeBook.worksheets[0].eachRow((row) => row.eachCell((c) => r18ScopeTexts.push(String(c.value ?? ''))));
  assert.ok(r18ScopeTexts.some((t) => t.includes('采购组合状态：未成立')));
  assert.ok(r18ScopeTexts.some((t) => t.includes('已选组合金额：64000.00 CNY')));
  assert.ok(!r18ScopeTexts.some((t) => t.includes('已选组合金额：96000')));

  const itemC3 = {
    projectItemId: 'item-c3',
    parentId: null,
    itemCode: 'C3',
    itemKind: 'demand' as const,
    name: '脱水筛',
    modelSpec: null,
    quantityRaw: '1台',
    quantityNum: '1',
    unit: '台',
    categoryPath: '筛分',
    packageName: null,
    currentRevisionId: 'rev-c3',
    currentRevisionNo: 1,
  };
  const colR18Dup = makeCol({
    proposalVersionId: 'ver-r18-dup',
    latestAvailableVersionId: 'ver-r18-dup',
    coverTotalMinor: '8400000',
    lines: [
      makeLine({ id: 'r18d-a1', proposalVersionId: 'ver-r18-dup', lineNo: 1, supplierItemName: 'A1主机', supplierLineTotalMinor: '4400000', itemLinks: [{ id: 'lkr18d1', quoteLineId: 'r18d-a1', projectItemId: 'item-a1', itemCode: 'A1', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }] }),
      makeLine({ id: 'r18d-b2a', proposalVersionId: 'ver-r18-dup', lineNo: 2, pricingRole: 'included_in_line', includedInQuoteLineId: 'r18d-a1', supplierItemName: 'B2(随A1)', supplierLineTotalMinor: null, itemLinks: [{ id: 'lkr18d2', quoteLineId: 'r18d-b2a', projectItemId: 'item-b2', itemCode: 'B2', coverageRole: 'supply_included', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }] }),
      makeLine({ id: 'r18d-c3', proposalVersionId: 'ver-r18-dup', lineNo: 3, supplierItemName: 'C3主机', supplierLineTotalMinor: '4000000', itemLinks: [{ id: 'lkr18d3', quoteLineId: 'r18d-c3', projectItemId: 'item-c3', itemCode: 'C3', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }] }),
      makeLine({ id: 'r18d-b2c', proposalVersionId: 'ver-r18-dup', lineNo: 4, pricingRole: 'included_in_line', includedInQuoteLineId: 'r18d-c3', supplierItemName: 'B2(随C3)', supplierLineTotalMinor: null, itemLinks: [{ id: 'lkr18d4', quoteLineId: 'r18d-b2c', projectItemId: 'item-b2', itemCode: 'B2', coverageRole: 'supply_included', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }] }),
    ],
  });
  const metaABC = {
    scopeRevisionByItemId: { 'item-a1': 'rev-a1', 'item-b2': 'rev-b2', 'item-c3': 'rev-c3' },
    currentScopeItemIds: ['item-a1', 'item-b2', 'item-c3'],
    appendedItemIds: [],
    commercialConditions: [],
    commercialTerms: { freight: '含', installation: '含' },
  };
  const headR18DupSnap = evaluateComparisonMatrix({
    scopeMode: 'custom_items',
    targetItems: [itemA1, itemC3],
    columns: [colR18Dup],
    columnMetaByVersionId: { 'ver-r18-dup': metaABC },
    selectedLines: [{ quoteLineId: 'r18d-a1' }, { quoteLineId: 'r18d-c3' }],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [],
  });
  headR18DupSnap.calcRuleVersion = 'v2.3';
  headR18DupSnap.combination = { ...headR18DupSnap.combination, status: 'valid', isCombinationValid: true, warnings: [] };
  const normR18Dup = normalizeLegacyComparisonSnapshot(headR18DupSnap);
  assert.equal(normR18Dup.combination.isCombinationValid, false, 'Round 18 P0-1: 跨承价单元重复包含范围外 B2 必须阻断历史快照成立');
  assert.ok(normR18Dup.combination.warnings.some((w) => w.code === 'DUPLICATE_COVERAGE'));

  // 23) Round 18 P0-2: 同厂双方案、必配费 major_deviation、已含子项 partial_component/major_deviation 在历史快照全部与实时同源取消最低价/阻断成立
  const colSame1 = makeCol({
    invitationId: 'inv-same',
    supplierId: 'sup-same',
    supplierName: '同厂',
    proposalId: 'prop-same-1',
    proposalVersionId: 'ver-same-1',
    latestAvailableVersionId: 'ver-same-1',
    coverTotalMinor: '6400000',
    lines: [makeLine({ id: 'same-1', proposalVersionId: 'ver-same-1', lineNo: 1, supplierItemName: 'A1方案1', supplierLineTotalMinor: '6400000', itemLinks: [{ id: 'lks1', quoteLineId: 'same-1', projectItemId: 'item-a1', itemCode: 'A1', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }] })],
  });
  const colSame2 = makeCol({
    invitationId: 'inv-same',
    supplierId: 'sup-same',
    supplierName: '同厂',
    proposalId: 'prop-same-2',
    proposalVersionId: 'ver-same-2',
    latestAvailableVersionId: 'ver-same-2',
    coverTotalMinor: '6800000',
    lines: [makeLine({ id: 'same-2', proposalVersionId: 'ver-same-2', lineNo: 1, supplierItemName: 'A1方案2', supplierLineTotalMinor: '6800000', itemLinks: [{ id: 'lks2', quoteLineId: 'same-2', projectItemId: 'item-a1', itemCode: 'A1', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }] })],
  });
  const headSameSnap = evaluateComparisonMatrix({
    scopeMode: 'custom_items',
    targetItems: [itemA1],
    columns: [colSame1, colSame2],
    columnMetaByVersionId: { 'ver-same-1': metaAB, 'ver-same-2': metaAB },
    selectedLines: [],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [],
  });
  headSameSnap.calcRuleVersion = 'v2.3';
  headSameSnap.targetItems[0].lowestVersionIds = ['ver-same-1'];
  assert.equal(normalizeLegacyComparisonSnapshot(headSameSnap).targetItems[0].lowestVersionIds, undefined, 'Round 18 P0-2A: 同厂双方案历史快照必须取消最低价');

  const colDevFeeA = JSON.parse(JSON.stringify(colR17A)) as ComparisonColumnView;
  colDevFeeA.lines[2].deviationLevel = 'major_deviation';
  const headDevFeeSnap = JSON.parse(JSON.stringify(headR17Snap)) as ReturnType<typeof evaluateComparisonMatrix>;
  headDevFeeSnap.columns = [colDevFeeA, colR17B];
  headDevFeeSnap.targetItems[0].lowestVersionIds = ['ver-r17-a'];
  const normDevFee = normalizeLegacyComparisonSnapshot(headDevFeeSnap);
  assert.equal(normDevFee.targetItems[0].cellsByVersionId['ver-r17-a'].comparableMinor, undefined, 'Round 18 P0-2B: 必配费重大偏差必须取消甲厂参评资格');
  assert.equal(normDevFee.targetItems[0].lowestVersionIds, undefined, 'Round 18 P0-2B: 仅剩一家有效供应商不得标最低价');

  const colPartialChildA = JSON.parse(JSON.stringify(colR17A)) as ComparisonColumnView;
  colPartialChildA.lines[1].itemLinks[0].coverageRole = 'partial_component';
  const headPartialChildSnap = JSON.parse(JSON.stringify(headR17Snap)) as ReturnType<typeof evaluateComparisonMatrix>;
  headPartialChildSnap.columns = [colPartialChildA, colR17B];
  headPartialChildSnap.targetItems[0].lowestVersionIds = ['ver-r17-a'];
  headPartialChildSnap.combination = { ...headPartialChildSnap.combination, status: 'valid', isCombinationValid: true, selectedLineIds: ['r17-a-host', 'r17-a-fee'] };
  const normPartialChild = normalizeLegacyComparisonSnapshot(headPartialChildSnap);
  assert.equal(normPartialChild.targetItems[0].lowestVersionIds, undefined, 'Round 18 P0-2C: 已含子项 partial_component 必须取消最低价');
  assert.equal(normPartialChild.combination.isCombinationValid, false, 'Round 18 P0-2C: 已含子项 partial_component 必须阻断组合成立');

  // 24) Round 18 P1-1: 历史多供货 single_item 在实时组合引擎直接阻断，与实时 Excel、历史快照、Awards 和服务端锁定 100% 一致
  const colMultiSingle = makeCol({
    proposalVersionId: 'ver-r18-ms',
    latestAvailableVersionId: 'ver-r18-ms',
    coverTotalMinor: '6400000',
    lines: [
      makeLine({
        id: 'ms-line',
        proposalVersionId: 'ver-r18-ms',
        lineNo: 1,
        pricingRole: 'single_item',
        supplierItemName: 'A1+B2异常单项行',
        supplierLineTotalMinor: '6400000',
        itemLinks: [
          { id: 'lkms1', quoteLineId: 'ms-line', projectItemId: 'item-a1', itemCode: 'A1', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' },
          { id: 'lkms2', quoteLineId: 'ms-line', projectItemId: 'item-b2', itemCode: 'B2', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' },
        ],
      }),
    ],
  });
  const liveMultiSingle = evaluateComparisonMatrix({
    scopeMode: 'custom_items',
    targetItems: [itemA1, itemB2],
    columns: [colMultiSingle],
    columnMetaByVersionId: { 'ver-r18-ms': metaAB },
    selectedLines: [{ quoteLineId: 'ms-line' }],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [],
  });
  assert.equal(liveMultiSingle.combination.isCombinationValid, false, 'Round 18 P1-1: 实时引擎必须直接阻断多供货 single_item 成立');
  assert.ok(liveMultiSingle.combination.warnings.some((w) => w.code === 'COMMERCIAL_CONDITION_UNMET'));

  // 25) Round 18 P1-3: 自定义筛选 A1 下，已知必配费显式绑 A1 但同时关联范围外 B2 且同组另一笔必配费缺价 -> 实时与历史快照 Sheet 1 均保留 70,000（绝非 64,000）
  const colPartialFeeWithRef = makeCol({
    proposalVersionId: 'ver-r18-pfref',
    latestAvailableVersionId: 'ver-r18-pfref',
    coverTotalMinor: '7000000',
    lines: [
      makeLine({ id: 'pfr-host', proposalVersionId: 'ver-r18-pfref', lineNo: 1, supplierItemName: 'A1主机', supplierLineTotalMinor: '6400000', itemLinks: [{ id: 'lkpfr1', quoteLineId: 'pfr-host', projectItemId: 'item-a1', itemCode: 'A1', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }] }),
      makeLine({ id: 'pfr-install', proposalVersionId: 'ver-r18-pfref', lineNo: 2, pricingRole: 'separate_fee', feeBindingMode: 'mandatory', requiredWithQuoteLineId: 'pfr-host', supplierItemName: '安装费(参考B2)', supplierLineTotalMinor: '600000', itemLinks: [{ id: 'lkpfr2', quoteLineId: 'pfr-install', projectItemId: 'item-b2', itemCode: 'B2', coverageRole: 'info_reference', offeredQtyRaw: null, offeredQtyNum: null, offeredUnit: null }] }),
      makeLine({ id: 'pfr-debug', proposalVersionId: 'ver-r18-pfref', lineNo: 3, pricingRole: 'separate_fee', feeBindingMode: 'mandatory', requiredWithQuoteLineId: 'pfr-host', supplierItemName: '调试费(缺价)', supplierLineTotalMinor: null, itemLinks: [] }),
    ],
  });
  const livePfRef = evaluateComparisonMatrix({
    scopeMode: 'custom_items',
    targetItems: [itemA1],
    columns: [colPartialFeeWithRef],
    columnMetaByVersionId: { 'ver-r18-pfref': metaAB },
    selectedLines: [],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [],
  });
  assert.equal(livePfRef.extraRows.length, 2, 'Round 18 P1-3: 自定义范围部分缺价时关联范围外 B2 的已知必配费也须保留在 extraRows');
  assert.equal((await sumSheet1AllNumeric(livePfRef, true)).sum, 70000, 'Round 18 P1-3: 实时 Sheet 1 已知合计必须为 70,000');
  const headPfRefSnap = JSON.parse(JSON.stringify(livePfRef)) as ReturnType<typeof evaluateComparisonMatrix>;
  headPfRefSnap.calcRuleVersion = 'v2.3';
  headPfRefSnap.extraRows = [];
  assert.equal(normalizeLegacyComparisonSnapshot(headPfRefSnap).extraRows.length, 2, 'Round 18 P1-3: 历史快照重演必须补回旧引擎遗漏的已知与缺价必配费');
  assert.equal((await sumSheet1AllNumeric(headPfRefSnap, false)).sum, 70000, 'Round 18 P1-3: 历史快照 Sheet 1 已知合计必须为 70,000');

  // 26) Round 19 P0-1: 旧版快照缺失范围外 referenceItems 时 fail-closed（绝不把缺量的 1/2 B2 判为最低价或成立）；新版 v2.4 带 referenceItems 精确核验数量
  const itemB2Qty2 = { ...itemB2, quantityRaw: '2台', quantityNum: '2' };
  const colShortA = makeCol({
    invitationId: 'inv-r19-sa',
    supplierId: 'sup-r19-sa',
    supplierName: '甲厂(缺量B2)',
    proposalId: 'prop-r19-sa',
    proposalVersionId: 'ver-r19-sa',
    latestAvailableVersionId: 'ver-r19-sa',
    coverTotalMinor: '6400000',
    commercialTerms: { freight: '含', installation: '含' },
    scopeItemIdsAtQuoteTime: ['item-a1', 'item-b2'],
    currentScopeItemIds: ['item-a1', 'item-b2'],
    lines: [
      makeLine({ id: 'sa-a1', proposalVersionId: 'ver-r19-sa', lineNo: 1, supplierItemName: 'A1主机', supplierLineTotalMinor: '6400000', itemLinks: [{ id: 'lksa1', quoteLineId: 'sa-a1', projectItemId: 'item-a1', itemCode: 'A1', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }] }),
      makeLine({ id: 'sa-b2', proposalVersionId: 'ver-r19-sa', lineNo: 2, pricingRole: 'included_in_line', includedInQuoteLineId: 'sa-a1', supplierItemName: 'B2(仅1台)', supplierLineTotalMinor: null, itemLinks: [{ id: 'lksa2', quoteLineId: 'sa-b2', projectItemId: 'item-b2', itemCode: 'B2', coverageRole: 'supply_included', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }] }),
    ],
  });
  const colShortB = makeCol({
    invitationId: 'inv-r19-sb',
    supplierId: 'sup-r19-sb',
    supplierName: '乙厂(缺量B2)',
    proposalId: 'prop-r19-sb',
    proposalVersionId: 'ver-r19-sb',
    latestAvailableVersionId: 'ver-r19-sb',
    coverTotalMinor: '6800000',
    commercialTerms: { freight: '含', installation: '含' },
    scopeItemIdsAtQuoteTime: ['item-a1', 'item-b2'],
    currentScopeItemIds: ['item-a1', 'item-b2'],
    lines: [
      makeLine({ id: 'sb-a1', proposalVersionId: 'ver-r19-sb', lineNo: 1, supplierItemName: 'A1主机', supplierLineTotalMinor: '6800000', itemLinks: [{ id: 'lksb1', quoteLineId: 'sb-a1', projectItemId: 'item-a1', itemCode: 'A1', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }] }),
      makeLine({ id: 'sb-b2', proposalVersionId: 'ver-r19-sb', lineNo: 2, pricingRole: 'included_in_line', includedInQuoteLineId: 'sb-a1', supplierItemName: 'B2(仅1台)', supplierLineTotalMinor: null, itemLinks: [{ id: 'lksb2', quoteLineId: 'sb-b2', projectItemId: 'item-b2', itemCode: 'B2', coverageRole: 'supply_included', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }] }),
    ],
  });
  // 旧 HEAD v2.3 快照（无 referenceItems，且旧引擎误把甲厂 64k 判最低+成立）
  const legacyNoRefSnap = evaluateComparisonMatrix({
    scopeMode: 'custom_items',
    targetItems: [itemA1],
    allProjectItems: [itemA1, itemB2],
    columns: [colShortA, colShortB],
    columnMetaByVersionId: { 'ver-r19-sa': metaAB, 'ver-r19-sb': metaAB },
    selectedLines: [{ quoteLineId: 'sa-a1' }],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [],
  });
  const headShortB2Snap = JSON.parse(JSON.stringify(legacyNoRefSnap)) as ReturnType<typeof evaluateComparisonMatrix>;
  headShortB2Snap.calcRuleVersion = 'v2.3';
  delete headShortB2Snap.referenceItems;
  headShortB2Snap.targetItems[0].lowestVersionIds = ['ver-r19-sa'];
  headShortB2Snap.combination = { ...headShortB2Snap.combination, status: 'valid', isCombinationValid: true, warnings: [] };
  const normShortLegacy = normalizeLegacyComparisonSnapshot(headShortB2Snap);
  assert.equal(normShortLegacy.targetItems[0].lowestVersionIds, undefined, 'Round 19 P0-1: 旧快照缺范围外 B2 依据时必须 fail-closed 取消最低价');
  assert.equal(normShortLegacy.combination.isCombinationValid, false, 'Round 19 P0-1: 旧快照缺范围外 B2 依据时必须阻断组合成立');
  assert.ok(normShortLegacy.combination.warnings.some((w) => w.code === 'PARTIAL_OR_QTY_MISMATCH'));
  const r19ShortBuf = await renderComparisonWorkbook('R19缺依据验证', headShortB2Snap, { isLive: false });
  const r19ShortBook = new ExcelJS.Workbook();
  await r19ShortBook.xlsx.load(r19ShortBuf as unknown as ArrayBuffer);
  assert.doesNotMatch(String(r19ShortBook.worksheets[0].getCell(5, 3).value ?? ''), /\[最低\]/);

  // 新版 v2.4 快照：带 referenceItems（B2 需求 2 台 vs 实供 1 台 -> 拒绝；B2 需求 1 台 -> 完整重演成立且深度一致）
  const v24ShortLive = evaluateComparisonMatrix({
    scopeMode: 'custom_items',
    targetItems: [itemA1],
    allProjectItems: [itemA1, itemB2Qty2],
    columns: [colShortA, colShortB],
    columnMetaByVersionId: { 'ver-r19-sa': metaAB, 'ver-r19-sb': metaAB },
    selectedLines: [{ quoteLineId: 'sa-a1' }],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [],
  });
  assert.equal(v24ShortLive.referenceItems?.length, 1);
  assert.ok(
    v24ShortLive.targetItems[0].cellsByVersionId['ver-r19-sa'].riskFlags?.some(
      (f) => f.code === 'INCLUDED_CHILD_ISSUE',
    ),
  );
  assert.ok(
    v24ShortLive.targetItems[0].cellsByVersionId['ver-r19-sa'].awardBlockers?.includes(
      '所含配套未齐或待核 B2',
    ),
  );
  assert.equal(v24ShortLive.combination.isCombinationValid, false);
  const v24FullLive = legacyNoRefSnap; // B2 需求 1 台，含 referenceItems
  assert.deepEqual(
    JSON.parse(JSON.stringify(normalizeLegacyComparisonSnapshot(JSON.parse(JSON.stringify(v24FullLive))))),
    JSON.parse(JSON.stringify(v24FullLive)),
    'Round 19 P0-1: 新版 v2.4 含 referenceItems 快照重演必须与实时深度完全一致',
  );

  // 27) Round 19 P0-2: 新版 v2.4 全项目（fullProject: true）+ 停用设备配套行 32k，序列化后重演与冻结 Excel 均严格保持 96,000 成立
  const colFullProj = makeCol({
    proposalVersionId: 'ver-r19-fp',
    latestAvailableVersionId: 'ver-r19-fp',
    coverTotalMinor: '9600000',
    scopeItemIdsAtQuoteTime: ['item-a1'],
    currentScopeItemIds: ['item-a1'],
    lines: [
      makeLine({ id: 'fp-a1', proposalVersionId: 'ver-r19-fp', lineNo: 1, supplierItemName: 'A1主机', supplierLineTotalMinor: '6400000', itemLinks: [{ id: 'lkfp1', quoteLineId: 'fp-a1', projectItemId: 'item-a1', itemCode: 'A1', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }] }),
      makeLine({ id: 'fp-acc', proposalVersionId: 'ver-r19-fp', lineNo: 2, supplierItemName: '停用工位B2配套', supplierLineTotalMinor: '3200000', partKind: 'accessory', accessoryParentCode: 'B2', itemLinks: [] }),
    ],
  });
  const liveFullProj = evaluateComparisonMatrix({
    fullProject: true,
    scopeMode: 'custom_items',
    targetItems: [itemA1],
    columns: [colFullProj],
    columnMetaByVersionId: { 'ver-r19-fp': metaAB },
    selectedLines: [{ quoteLineId: 'fp-a1' }, { quoteLineId: 'fp-acc' }],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [],
  });
  assert.equal(liveFullProj.fullProject, true);
  assert.equal(liveFullProj.combination.isCombinationValid, true);
  assert.equal(liveFullProj.combination.convertedTotalMinor, '9600000');
  assert.equal(liveFullProj.extraRows.length, 1);
  const replayedFullProj = normalizeLegacyComparisonSnapshot(JSON.parse(JSON.stringify(liveFullProj)));
  assert.equal(replayedFullProj.combination.isCombinationValid, true, 'Round 19 P0-2: fullProject v2.4 快照重演绝不可退化为未成立');
  assert.equal(replayedFullProj.combination.convertedTotalMinor, '9600000', 'Round 19 P0-2: fullProject v2.4 快照重演金额必须保持 96,000');
  assert.equal(replayedFullProj.extraRows.length, 1);
  const fpBuf = await renderComparisonWorkbook('R19全项目快照', JSON.parse(JSON.stringify(liveFullProj)), { isLive: false });
  const fpBook = new ExcelJS.Workbook();
  await fpBook.xlsx.load(fpBuf as unknown as ArrayBuffer);
  const fpTexts: string[] = [];
  fpBook.worksheets[0].eachRow((row) => row.eachCell((c) => fpTexts.push(String(c.value ?? ''))));
  assert.ok(fpTexts.some((t) => t.includes('采购组合状态：成立')));
  assert.ok(fpTexts.some((t) => t.includes('已选组合金额：96000.00 CNY')));

  // 28) Round 19 P0-3: 实时 Excel 底部「范围小计」统一复用网页 summarizeScopedColumn，杜绝 F5=70,000 与 C6=64,000/— 自相矛盾，且 Sheet 2 不误标「跨范围合报，不计范围小计」
  const liveP03A = evaluateComparisonMatrix({
    scopeMode: 'custom_items',
    targetItems: [itemA1],
    columns: [colUnionExtra],
    columnMetaByVersionId: { 'ver-r16-union': metaAB },
    selectedLines: [{ quoteLineId: 'u16-host' }],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [],
  });
  const p03BufA = await renderComparisonWorkbook('R19范围小计A', liveP03A, { isLive: true, ledgerScope: 'selection' });
  const p03BookA = new ExcelJS.Workbook();
  await p03BookA.xlsx.load(p03BufA as unknown as ArrayBuffer);
  const p03Ws1A = p03BookA.worksheets[0];
  const p03Ws2A = p03BookA.worksheets[1];
  const p03SumRowA = p03Ws1A.getColumn(1).values.indexOf('整单报价') as number;
  assert.equal(p03Ws1A.getCell(5, 6).value, 70000);
  assert.match(p03Ws1A.getCell(p03SumRowA, 3).text, /范围小计 70000\.00 CNY/, 'Round 19 P0-3: 范围小计必须为 70,000（绝非 64,000）');
  const p03Sheet2NoteTextsA: string[] = [];
  p03Ws2A.eachRow((row, idx) => {
    if (idx > 1) p03Sheet2NoteTextsA.push(String(row.getCell(18).value ?? ''));
  });
  assert.ok(!p03Sheet2NoteTextsA.some((t) => t.includes('跨范围合报，不计范围小计')), 'Round 19 P0-3: 显式绑定 A1 的必配费不可被 Sheet 2 误标跨范围合报');

  // 变体 B：A1 包含 B2 + B2 必配安装费，仅筛 A1 -> 范围小计同样为 70,000（绝非 —）
  const p03BufB = await renderComparisonWorkbook('R19范围小计B', liveR17, { isLive: true, ledgerScope: 'selection' });
  const p03BookB = new ExcelJS.Workbook();
  await p03BookB.xlsx.load(p03BufB as unknown as ArrayBuffer);
  const p03Ws1B = p03BookB.worksheets[0];
  const p03SumRowB = p03Ws1B.getColumn(1).values.indexOf('整单报价') as number;
  assert.match(p03Ws1B.getCell(p03SumRowB, 3).text, /范围小计 70000\.00 CNY/, 'Round 19 P0-3: 含子项必配费的 A1 范围小计必须为 70,000（绝非 —）');

  // 29) Round 19 P1-2 & P2-1: 畸形历史汇率（如 `{}`）安全降级零 TypeError；真实服务方法 + 内存数据库替身验证详情/列表/总览一致且零多余 select
  assert.deepEqual(readExchangeRatesSafely({}), []);
  assert.deepEqual(readExchangeRatesSafely(null), []);
  assert.deepEqual(readExchangeRatesSafely([{ fromCurrency: 'USD', toCurrency: 'CNY', rate: '0' }]), []);
  assert.equal(readExchangeRatesSafely([{ fromCurrency: 'usd', toCurrency: 'cny', rate: '7.2' }]).length, 1);

  const validLegacyCnySnap = evaluateComparisonMatrix({
    scopeMode: 'custom_items',
    targetItems: [itemA1],
    columns: [colSame1],
    columnMetaByVersionId: { 'ver-same-1': metaAB },
    selectedLines: [{ quoteLineId: 'same-1' }],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [],
  });
  validLegacyCnySnap.calcRuleVersion = 'v2.3';
  assert.equal(safeReplayLegacyScenarioValid(validLegacyCnySnap, {}), true, 'Round 19 P1-2: 畸形汇率 `{}` 在人民币历史快照上不得抛 TypeError');
  assert.equal(safeReplayLegacyScenarioValid(headR18ScopeSnap, {}), false);

  // 若服务端编译产物已存在（npm run build:prod 后必存在），直接实例化真实 EvaluationService 与 ReportingService 验证服务行为与零冗余 select
  const evalServiceJsPath = path.resolve(process.cwd(), 'dist/server/modules/evaluation/evaluation.service.js');
  const reportServiceJsPath = path.resolve(process.cwd(), 'dist/server/modules/reporting/reporting.service.js');
  if (fs.existsSync(evalServiceJsPath) && fs.existsSync(reportServiceJsPath)) {
    const req = createRequire(import.meta.url);
    const { EvaluationService } = req(evalServiceJsPath) as { EvaluationService: new (...args: unknown[]) => {
      listComparisonScenarios: (projectId: string, actor: unknown) => Promise<Array<{ id: string; isCombinationValid: boolean; exchangeRates: unknown[] }>>;
      getComparisonScenario: (projectId: string, scenarioId: string, actor: unknown) => Promise<{ id: string; isCombinationValid: boolean; exchangeRates: unknown[] }>;
    } };
    const { ReportingService } = req(reportServiceJsPath) as { ReportingService: new (...args: unknown[]) => {
      getProjectOverview: (projectId: string, actor: unknown) => Promise<{ summary: { validComparisonScenarios: number } }>;
    } };

    const mockActor = { userId: 'u-1', userName: 'tester' };
    const mockAccessGuard = {
      assertProjectAccess: async () => ({ canViewPrice: true, canWrite: true }),
      assertResolvedAccess: () => ({ canViewPrice: true, canWrite: true }),
    };
    const mockItemsService = { listProjectItems: async () => [] };

    // 场景 A：混合 1 份新版 v2.4 全项目有效快照 + 1 份旧版 v2.3 畸形汇率 `{}` 有效快照 + 1 份旧版 v2.3 越界失效快照
    const scenV24Id = 'aaaaaaaa-1111-4111-8111-111111111111';
    const scenLegacyOkId = 'bbbbbbbb-2222-4222-8222-222222222222';
    const scenLegacyBadId = 'cccccccc-3333-4333-8333-333333333333';
    const scenRowsById = new Map<string, Record<string, unknown>>([
      [scenV24Id, { id: scenV24Id, projectId: 'p1', name: 'v24全项目', notes: null, scopeMode: 'custom_items', comparisonCurrency: 'CNY', minorUnit: 2, exchangeRatesJson: [], calcRuleVersion: 'v2.4', isCombinationValid: true, frozenSnapshotJson: JSON.parse(JSON.stringify(liveFullProj)), createdAt: new Date() }],
      [scenLegacyOkId, { id: scenLegacyOkId, projectId: 'p1', name: '旧版畸形汇率', notes: null, scopeMode: 'custom_items', comparisonCurrency: 'CNY', minorUnit: 2, exchangeRatesJson: {}, calcRuleVersion: 'v2.3', isCombinationValid: true, frozenSnapshotJson: JSON.parse(JSON.stringify(validLegacyCnySnap)), createdAt: new Date() }],
      [scenLegacyBadId, { id: scenLegacyBadId, projectId: 'p1', name: '旧版越界失效', notes: null, scopeMode: 'custom_items', comparisonCurrency: 'CNY', minorUnit: 2, exchangeRatesJson: {}, calcRuleVersion: 'v2.3', isCombinationValid: true, frozenSnapshotJson: JSON.parse(JSON.stringify(headR18ScopeSnap)), createdAt: new Date() }],
    ]);

    let evalSelectCalls = 0;
    const makeEvalDb = (
      scenariosBundle: Record<string, unknown>[],
      validScenariosPayload: Array<{ id: string; frozenSnapshot: unknown; exchangeRates: unknown }>,
    ) => ({
      execute: async () => [
        {
          result: { access: {}, scenarios: scenariosBundle, latestPropVers: [], currentItemRevs: [] },
          valid_scenarios: validScenariosPayload,
        },
      ],
      select: () => {
        evalSelectCalls += 1;
        throw new Error('listComparisonScenarios 不应产生额外 db.select');
      },
    });

    const evalSvcMix = new EvaluationService(
      makeEvalDb(
        [
          { id: scenV24Id, name: 'v24全项目', scopeMode: 'custom_items', comparisonCurrency: 'CNY', minorUnit: 2, exchangeRates: [], calcRuleVersion: 'v2.4', isCombinationValid: true, columnCount: 1, columnRefs: [], itemRefs: [], createdAt: new Date().toISOString() },
          { id: scenLegacyOkId, name: '旧版畸形汇率', scopeMode: 'custom_items', comparisonCurrency: 'CNY', minorUnit: 2, exchangeRates: {}, calcRuleVersion: 'v2.3', isCombinationValid: true, columnCount: 1, columnRefs: [], itemRefs: [], createdAt: new Date().toISOString() },
          { id: scenLegacyBadId, name: '旧版越界失效', scopeMode: 'custom_items', comparisonCurrency: 'CNY', minorUnit: 2, exchangeRates: {}, calcRuleVersion: 'v2.3', isCombinationValid: true, columnCount: 1, columnRefs: [], itemRefs: [], createdAt: new Date().toISOString() },
        ],
        [
          { id: scenV24Id, frozenSnapshot: JSON.parse(JSON.stringify(liveFullProj)), exchangeRates: [] },
          { id: scenLegacyOkId, frozenSnapshot: JSON.parse(JSON.stringify(validLegacyCnySnap)), exchangeRates: {} },
          { id: scenLegacyBadId, frozenSnapshot: JSON.parse(JSON.stringify(headR18ScopeSnap)), exchangeRates: {} },
        ],
      ),
      mockAccessGuard,
      mockItemsService,
    );
    const listMix = await evalSvcMix.listComparisonScenarios('p1', mockActor);
    assert.equal(listMix.find((s) => s.id === scenV24Id)?.isCombinationValid, true);
    assert.equal(listMix.find((s) => s.id === scenLegacyOkId)?.isCombinationValid, true, 'Round 19 P1-2: 列表遇 `{}` 汇率零崩溃');
    assert.equal(listMix.find((s) => s.id === scenLegacyBadId)?.isCombinationValid, false, 'Round 18 P1-4: 列表必须同步失效旧越界快照');
    assert.equal(evalSelectCalls, 0, 'Round 21 P1-2: 混合版本快照列表全程保持单 SQL，0 次额外 db.select');

    // 详情端验证：v2.4 全项目与列表一致为 true，畸形汇率 `{}` 零崩溃，旧越界快照为 false
    for (const [sid, expectedValid] of [
      [scenV24Id, true],
      [scenLegacyOkId, true],
      [scenLegacyBadId, false],
    ] as const) {
      let detailCallIdx = 0;
      const detailDb = {
        select: () => ({
          from: () => ({
            where: async () => {
              detailCallIdx += 1;
              if (detailCallIdx === 1) return [scenRowsById.get(sid)!];
              return [];
            },
          }),
        }),
      };
      const evalSvcDetail = new EvaluationService(detailDb, mockAccessGuard, mockItemsService);
      const detail = await evalSvcDetail.getComparisonScenario('p1', sid, mockActor);
      assert.equal(detail.isCombinationValid, expectedValid, `详情 ${sid} 有效标记须与列表严格一致`);
      assert.ok(Array.isArray(detail.exchangeRates));
    }

    // 场景 B：纯 v2.4 项目 -> listComparisonScenarios 与 getProjectOverview 均执行 0 次额外 db.select！
    evalSelectCalls = 0;
    const evalSvcV24Only = new EvaluationService(
      makeEvalDb(
        [
          { id: scenV24Id, name: 'v24全项目', scopeMode: 'custom_items', comparisonCurrency: 'CNY', minorUnit: 2, exchangeRates: [], calcRuleVersion: 'v2.4', isCombinationValid: true, columnCount: 1, columnRefs: [], itemRefs: [], createdAt: new Date().toISOString() },
        ],
        [
          { id: scenV24Id, frozenSnapshot: JSON.parse(JSON.stringify(liveFullProj)), exchangeRates: [] },
        ],
      ),
      mockAccessGuard,
      mockItemsService,
    );
    const v24List = await evalSvcV24Only.listComparisonScenarios('p1', mockActor);
    assert.equal(v24List[0].isCombinationValid, true);
    assert.equal(evalSelectCalls, 0, 'Round 19 P2-1: 纯 v2.4 快照列表不得产生额外 db.select');

    let reportSelectCalls = 0;
    const makeReportDb = (validCount: number, validScenarios: Array<{ frozenSnapshot: unknown; exchangeRates: unknown }>) => ({
      execute: async () => [
        {
          result: {
            access: {},
            project: { id: 'p1', name: '测试项目', code: 'P1' },
            activeDemandItemIds: ['item-a1'],
            validScenarioCount: validCount,
          },
          offers: [],
          proofs: {},
          internal: {},
          valid_scenarios: validScenarios,
        },
      ],
      select: () => {
        reportSelectCalls += 1;
        throw new Error('getProjectOverview 不应发起额外 db.select');
      },
    });
    const reportSvcMix = new ReportingService(
      makeReportDb(3, [
        { frozenSnapshot: JSON.parse(JSON.stringify(liveFullProj)), exchangeRates: [] },
        { frozenSnapshot: JSON.parse(JSON.stringify(validLegacyCnySnap)), exchangeRates: {} },
        { frozenSnapshot: JSON.parse(JSON.stringify(headR18ScopeSnap)), exchangeRates: {} },
      ]),
      mockAccessGuard,
      evalSvcMix,
    );
    const overviewMix = await reportSvcMix.getProjectOverview('p1', mockActor);
    assert.equal(overviewMix.summary.validComparisonScenarios, 2, 'Round 19 P1-2/P1-4: 总览扣减 1 份失效旧快照后精确为 2，且遇 `{}` 汇率零崩溃');
    assert.equal(reportSelectCalls, 0, 'Round 19 P2-1: getProjectOverview 全程保持单 SQL，0 次额外 db.select');

    const reportSvcV24 = new ReportingService(
      makeReportDb(1, [{ frozenSnapshot: JSON.parse(JSON.stringify(liveFullProj)), exchangeRates: [] }]),
      mockAccessGuard,
      evalSvcV24Only,
    );
    const overviewV24 = await reportSvcV24.getProjectOverview('p1', mockActor);
    assert.equal(overviewV24.summary.validComparisonScenarios, 1);
    assert.equal(reportSelectCalls, 0, 'Round 19 P2-1: 纯 v2.4 项目总览 0 次额外 db.select');
  }

  // 30) Round 20 P0-1: 旧版快照缺失范围外主机自身或整套行需求依据（反向筛选 B2 / 整套 A1+B2 仅筛 A1）对称 fail-closed 阻断成立
  const itemA1Qty2 = { ...itemA1, quantityRaw: '2台', quantityNum: '2' };
  const colRevHost = makeCol({
    proposalVersionId: 'ver-r20-rev',
    latestAvailableVersionId: 'ver-r20-rev',
    coverTotalMinor: '6400000',
    scopeItemIdsAtQuoteTime: ['item-a1', 'item-b2'],
    currentScopeItemIds: ['item-a1', 'item-b2'],
    lines: [
      makeLine({ id: 'rh-a1', proposalVersionId: 'ver-r20-rev', lineNo: 1, supplierItemName: 'A1主机(仅1台)', supplierLineTotalMinor: '6400000', itemLinks: [{ id: 'lkrh1', quoteLineId: 'rh-a1', projectItemId: 'item-a1', itemCode: 'A1', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }] }),
      makeLine({ id: 'rh-b2', proposalVersionId: 'ver-r20-rev', lineNo: 2, pricingRole: 'included_in_line', includedInQuoteLineId: 'rh-a1', supplierItemName: 'B2配套(足额1台)', supplierLineTotalMinor: null, itemLinks: [{ id: 'lkrh2', quoteLineId: 'rh-b2', projectItemId: 'item-b2', itemCode: 'B2', coverageRole: 'supply_included', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }] }),
    ],
  });
  const liveRevHostShort = evaluateComparisonMatrix({
    scopeMode: 'custom_items',
    targetItems: [itemB2],
    allProjectItems: [itemA1Qty2, itemB2],
    columns: [colRevHost],
    columnMetaByVersionId: { 'ver-r20-rev': metaAB },
    selectedLines: [{ quoteLineId: 'rh-a1' }],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [],
  });
  assert.equal(liveRevHostShort.combination.isCombinationValid, false);
  // 真实 HEAD 旧快照（无 referenceItems，误判 64k 成立）-> 重演与冻结 Excel 均必须阻断成立！
  const headRevHostSnap = JSON.parse(JSON.stringify(liveRevHostShort)) as ReturnType<typeof evaluateComparisonMatrix>;
  headRevHostSnap.calcRuleVersion = 'v2.3';
  delete headRevHostSnap.referenceItems;
  headRevHostSnap.combination = { ...headRevHostSnap.combination, status: 'valid', isCombinationValid: true, warnings: [] };
  const normRevHost = normalizeLegacyComparisonSnapshot(headRevHostSnap);
  assert.equal(normRevHost.combination.isCombinationValid, false, 'Round 20 P0-1A: 旧快照缺范围外承价主机需求依据必须阻断成立');
  assert.ok(normRevHost.combination.warnings.some((w) => w.code === 'PARTIAL_OR_QTY_MISMATCH'));

  // 反例 B：整套报价 bundle_total 覆盖 A1+B2，仅筛 A1 且旧快照无 referenceItems -> 同样阻断成立！
  const colBundleShort = makeCol({
    proposalVersionId: 'ver-r20-bun',
    latestAvailableVersionId: 'ver-r20-bun',
    coverTotalMinor: '6400000',
    scopeItemIdsAtQuoteTime: ['item-a1', 'item-b2'],
    currentScopeItemIds: ['item-a1', 'item-b2'],
    lines: [
      makeLine({
        id: 'rb-bun',
        proposalVersionId: 'ver-r20-bun',
        lineNo: 1,
        pricingRole: 'bundle_total',
        supplierItemName: 'A1+B2整套',
        supplierLineTotalMinor: '6400000',
        itemLinks: [
          { id: 'lkrb1', quoteLineId: 'rb-bun', projectItemId: 'item-a1', itemCode: 'A1', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' },
          { id: 'lkrb2', quoteLineId: 'rb-bun', projectItemId: 'item-b2', itemCode: 'B2', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' },
        ],
      }),
    ],
  });
  const headBundleShortSnap = evaluateComparisonMatrix({
    scopeMode: 'custom_items',
    targetItems: [itemA1],
    allProjectItems: [itemA1, itemB2Qty2],
    columns: [colBundleShort],
    columnMetaByVersionId: { 'ver-r20-bun': metaAB },
    selectedLines: [{ quoteLineId: 'rb-bun' }],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [],
  });
  headBundleShortSnap.calcRuleVersion = 'v2.3';
  delete headBundleShortSnap.referenceItems;
  headBundleShortSnap.combination = { ...headBundleShortSnap.combination, status: 'valid', isCombinationValid: true, warnings: [] };
  assert.equal(
    normalizeLegacyComparisonSnapshot(headBundleShortSnap).combination.isCombinationValid,
    false,
    'Round 20 P0-1B: 整套报价覆盖范围外设备但旧快照缺需求依据必须阻断成立',
  );

  // 31) Round 20 P0-2: 显式绑定 A1 的必配费（同时 info_reference 关联 B2）在仅筛 B2 时绝不污染 B2 范围小计、Sheet 1 与 Sheet 2（全口径 32,000）
  const colCrossFee = makeCol({
    proposalVersionId: 'ver-r20-cf',
    latestAvailableVersionId: 'ver-r20-cf',
    coverTotalMinor: '10200000',
    scopeItemIdsAtQuoteTime: ['item-a1', 'item-b2'],
    currentScopeItemIds: ['item-a1', 'item-b2'],
    lines: [
      makeLine({ id: 'cf20-a1', proposalVersionId: 'ver-r20-cf', lineNo: 1, supplierItemName: 'A1主机', supplierLineTotalMinor: '6400000', itemLinks: [{ id: 'lkcf201', quoteLineId: 'cf20-a1', projectItemId: 'item-a1', itemCode: 'A1', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }] }),
      makeLine({ id: 'cf20-b2', proposalVersionId: 'ver-r20-cf', lineNo: 2, supplierItemName: 'B2主机', supplierLineTotalMinor: '3200000', itemLinks: [{ id: 'lkcf202', quoteLineId: 'cf20-b2', projectItemId: 'item-b2', itemCode: 'B2', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }] }),
      makeLine({ id: 'cf20-fee', proposalVersionId: 'ver-r20-cf', lineNo: 3, pricingRole: 'separate_fee', feeBindingMode: 'mandatory', requiredWithQuoteLineId: 'cf20-a1', supplierItemName: 'A1必配安装费', supplierLineTotalMinor: '600000', itemLinks: [{ id: 'lkcf203', quoteLineId: 'cf20-fee', projectItemId: 'item-b2', itemCode: 'B2', coverageRole: 'info_reference', offeredQtyRaw: null, offeredQtyNum: null, offeredUnit: null }] }),
    ],
  });
  const evalOnlyB2 = evaluateComparisonMatrix({
    scopeMode: 'custom_items',
    targetItems: [itemB2],
    allProjectItems: [itemA1, itemB2],
    columns: [colCrossFee],
    columnMetaByVersionId: { 'ver-r20-cf': metaAB },
    selectedLines: [{ quoteLineId: 'cf20-b2' }],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [],
  });
  assert.equal(evalOnlyB2.combination.isCombinationValid, true);
  assert.equal(evalOnlyB2.combination.convertedTotalMinor, '3200000');
  assert.equal(summarizeScopedColumn(evalOnlyB2.columns[0], evalOnlyB2.targetItems).amountMinor, '3200000', 'Round 20 P0-2: 仅筛 B2 网页范围小计必须为 32,000（绝非 38,000）');
  const onlyB2Buf = await renderComparisonWorkbook('R20仅筛B2', evalOnlyB2, { isLive: true, ledgerScope: 'selection' });
  const onlyB2Book = new ExcelJS.Workbook();
  await onlyB2Book.xlsx.load(onlyB2Buf as unknown as ArrayBuffer);
  const b2Ws1 = onlyB2Book.worksheets[0];
  const b2Ws2 = onlyB2Book.worksheets[1];
  const b2SumRow = b2Ws1.getColumn(1).values.indexOf('整单报价') as number;
  assert.equal(b2Ws1.getCell(5, 6).value, 32000);
  assert.equal(b2Ws1.getCell(6, 6).value, '（随他项主机组价）', 'Round 20 P0-2: 归属 A1 的安装费在仅筛 B2 时 Sheet 1 F6 不得输出 6,000');
  assert.match(b2Ws1.getCell(b2SumRow, 3).text, /范围小计 32000\.00 CNY/, 'Round 20 P0-2: Excel 底部范围小计必须为 32,000（绝非 38,000）');
  let b2LedgerSum = 0;
  b2Ws2.eachRow((row, idx) => {
    if (idx > 1 && typeof row.getCell(11).value === 'number') b2LedgerSum += row.getCell(11).value as number;
  });
  assert.equal(b2LedgerSum, 32000, 'Round 20 P0-2: 仅筛 B2 时 Sheet 2 筛选台账合计必须为 32,000（绝非 38,000）');
  // 对照组：仅筛 A1 -> 70,000；全选 A1+B2 -> 102,000；取消显式绑定后仅筛 B2 -> 38,000
  const evalOnlyA1Cf = evaluateComparisonMatrix({
    scopeMode: 'custom_items',
    targetItems: [itemA1],
    allProjectItems: [itemA1, itemB2],
    columns: [colCrossFee],
    columnMetaByVersionId: { 'ver-r20-cf': metaAB },
    selectedLines: [],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [],
  });
  assert.equal(summarizeScopedColumn(evalOnlyA1Cf.columns[0], evalOnlyA1Cf.targetItems).amountMinor, '7000000');
  const evalBothCf = evaluateComparisonMatrix({
    scopeMode: 'custom_items',
    targetItems: [itemA1, itemB2],
    columns: [colCrossFee],
    columnMetaByVersionId: { 'ver-r20-cf': metaAB },
    selectedLines: [],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [],
  });
  assert.equal(summarizeScopedColumn(evalBothCf.columns[0], evalBothCf.targetItems).amountMinor, '10200000');
  const colUnboundFeeB2 = JSON.parse(JSON.stringify(colCrossFee)) as ComparisonColumnView;
  colUnboundFeeB2.lines[2].requiredWithQuoteLineId = null;
  const evalUnboundB2 = evaluateComparisonMatrix({
    scopeMode: 'custom_items',
    targetItems: [itemB2],
    allProjectItems: [itemA1, itemB2],
    columns: [colUnboundFeeB2],
    columnMetaByVersionId: { 'ver-r20-cf': metaAB },
    selectedLines: [],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [],
  });
  assert.equal(summarizeScopedColumn(evalUnboundB2.columns[0], evalUnboundB2.targetItems).amountMinor, '3800000');

  // 32) Round 20 P1-1: 存量旧版 HEAD 全项目快照（无 fullProject 字段，但原 extraRows 明确保留停用设备配套行）重演保持 96,000 成立，不退化为 64,000
  const legacyHeadFullProj = JSON.parse(JSON.stringify(liveFullProj)) as ReturnType<typeof evaluateComparisonMatrix>;
  legacyHeadFullProj.calcRuleVersion = 'v2.3';
  delete legacyHeadFullProj.fullProject;
  const replayedLegacyFp = normalizeLegacyComparisonSnapshot(legacyHeadFullProj);
  assert.equal(replayedLegacyFp.combination.isCombinationValid, true, 'Round 20 P1-1: 存量全项目旧快照依据 extraRows 证据还原后应保持成立');
  assert.equal(replayedLegacyFp.combination.convertedTotalMinor, '9600000', 'Round 20 P1-1: 存量全项目旧快照绝不可静默砍成 64,000');
  assert.equal(replayedLegacyFp.extraRows.length, 1);

  // 33) Round 20 P1-2: 5 类损坏历史快照（columns:[] / targetItems:[] / lines:[] / lines:[null] / 缺 itemLinks）列表与详情一律判失效且零 TypeError
  const corruptedVariants: Array<{ label: string; snap: unknown }> = [
    { label: 'columns:[]', snap: { ...JSON.parse(JSON.stringify(validLegacyCnySnap)), columns: [] } },
    { label: 'targetItems:[]', snap: { ...JSON.parse(JSON.stringify(validLegacyCnySnap)), targetItems: [] } },
    { label: 'lines:[]', snap: (() => { const s = JSON.parse(JSON.stringify(validLegacyCnySnap)); s.columns[0].lines = []; return s; })() },
    { label: 'lines:[null]', snap: (() => { const s = JSON.parse(JSON.stringify(validLegacyCnySnap)); s.columns[0].lines = [null]; return s; })() },
    { label: 'missing itemLinks', snap: (() => { const s = JSON.parse(JSON.stringify(validLegacyCnySnap)); delete s.columns[0].lines[0].itemLinks; return s; })() },
  ];
  for (const { label, snap } of corruptedVariants) {
    assert.equal(safeReplayLegacyScenarioValid(snap, []), false, `Round 20 P1-2 (${label}): 列表/总览绝不可判为有效`);
    const detailNorm = normalizeLegacyComparisonSnapshot(snap as ReturnType<typeof evaluateComparisonMatrix>);
    assert.equal(detailNorm.combination.isCombinationValid, false, `Round 20 P1-2 (${label}): 详情必须判失效且零 TypeError`);
    assert.equal(detailNorm.combination.status, 'invalid');
  }

  // 34) Round 20 P1-3: 重复提交同一 quoteLineId（整行在前、拆量在后）在 DTO 校验返回 400，直接进计算引擎亦阻断成立（顺序无关）
  const dupId = 'aaaaaaaa-1111-4111-8111-111111111111';
  assert.equal(
    validateComparisonSelectedLinesInput([{ quoteLineId: dupId }, { quoteLineId: dupId, selectedQtyNum: '0.5' }]).ok,
    false,
    'Round 20 P1-3: DTO 校验必须拒绝重复 quoteLineId',
  );
  for (const pair of [
    [{ quoteLineId: 'same-1' }, { quoteLineId: 'same-1', selectedQtyNum: '0.5' }],
    [{ quoteLineId: 'same-1', selectedQtyNum: '0.5' }, { quoteLineId: 'same-1' }],
  ]) {
    const dupEval = evaluateComparisonMatrix({
      scopeMode: 'custom_items',
      targetItems: [itemA1],
      columns: [colSame1],
      columnMetaByVersionId: { 'ver-same-1': metaAB },
      selectedLines: pair,
      comparisonCurrency: 'CNY',
      minorUnit: 2,
      exchangeRates: [],
    });
    assert.equal(dupEval.combination.isCombinationValid, false, 'Round 20 P1-3: 重复提交同一行无论先后顺序均必须阻断成立');
    assert.ok(dupEval.combination.warnings.some((w) => w.code === 'PARTIAL_OR_QTY_MISMATCH'));
  }

  // 35) Round 20 P1-4: 提交全部失效的 quoteLineId 时，冻结重演与冻结 Excel 完整保留 invalid 状态与原始审计告警，不退化为 not_evaluated
  const allInvalidLive = evaluateComparisonMatrix({
    scopeMode: 'custom_items',
    targetItems: [itemA1],
    columns: [colSame1],
    columnMetaByVersionId: { 'ver-same-1': metaAB },
    selectedLines: [{ quoteLineId: '99999999-9999-4999-8999-999999999999' }],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [],
  });
  assert.equal(allInvalidLive.combination.status, 'invalid');
  assert.equal(allInvalidLive.combination.selectedLineIds.length, 0);
  const allInvalidReplayed = normalizeLegacyComparisonSnapshot(JSON.parse(JSON.stringify(allInvalidLive)));
  const allInvalidReplayed2 = normalizeLegacyComparisonSnapshot(allInvalidReplayed);
  assert.equal(allInvalidReplayed.combination.status, 'invalid', 'Round 20 P1-4: 冻结重演不得把 invalid 吞成 not_evaluated');
  assert.equal(allInvalidReplayed.combination.isCombinationValid, false);
  assert.ok(allInvalidReplayed.combination.warnings.some((w) => w.message.includes('失效的报价行')));
  assert.ok(allInvalidReplayed.combination.warnings.some((w) => w.code === 'MISSING_ITEM'));
  assert.deepEqual(allInvalidReplayed2, allInvalidReplayed, 'Round 20 P1-4: 连续重演必须严格幂等');
  const invBuf = await renderComparisonWorkbook('R20全失效选中', JSON.parse(JSON.stringify(allInvalidLive)), { isLive: false });
  const invBook = new ExcelJS.Workbook();
  await invBook.xlsx.load(invBuf as unknown as ArrayBuffer);
  const invTexts: string[] = [];
  invBook.worksheets[0].eachRow((row) => row.eachCell((c) => invTexts.push(String(c.value ?? ''))));
  assert.ok(invTexts.some((t) => t.includes('采购组合状态：未成立')), 'Round 20 P1-4: 冻结 Excel 必须保留「采购组合状态：未成立」结论区');

  // 36) Round 21 P0-1: 仅筛 B2 时保留勾选绑定 A1（同时 info_reference B2）的独立费用（mandatory 与 optional 两种模式）：
  //     必须按所属主机 A1 判定越界（OUT_OF_SCOPE_SELECTION）且绝不计入 6,000（合计恒为 32,000，绝非 38,000 且 optional 不得误判成立）
  for (const feeMode of ['mandatory', 'optional'] as const) {
    const colR21Mode = JSON.parse(JSON.stringify(colCrossFee)) as ComparisonColumnView;
    colR21Mode.lines[2].feeBindingMode = feeMode;
    const evalKeepFee = evaluateComparisonMatrix({
      scopeMode: 'custom_items',
      targetItems: [itemB2],
      allProjectItems: [itemA1, itemB2],
      columns: [colR21Mode],
      columnMetaByVersionId: { 'ver-r20-cf': metaAB },
      selectedLines: [{ quoteLineId: 'cf20-b2' }, { quoteLineId: 'cf20-fee' }],
      comparisonCurrency: 'CNY',
      minorUnit: 2,
      exchangeRates: [],
    });
    assert.equal(
      evalKeepFee.combination.isCombinationValid,
      false,
      `Round 21 P0-1 (${feeMode}): 归属范围外主机 A1 的独立费用保留勾选时绝不可判成立`,
    );
    assert.equal(
      evalKeepFee.combination.convertedTotalMinor,
      '3200000',
      `Round 21 P0-1 (${feeMode}): 越界独立费用绝不可叠加进 38,000，必须精准保持 32,000`,
    );
    assert.ok(
      evalKeepFee.combination.warnings.some((w) => w.code === 'OUT_OF_SCOPE_SELECTION'),
      `Round 21 P0-1 (${feeMode}): 必须产生 OUT_OF_SCOPE_SELECTION 阻断告警`,
    );
  }

  // 37) Round 21 P0-2: parentLineNo=1（无 requiredWithQuoteLineId，且含 info_reference B2）的必配配套费：
  //     全链路（网页范围小计 / Sheet 1 单元格与底部范围小计 / Sheet 2 筛选台账 / 组合试算 / Awards 联动）100% 归属主机 A1
  const colParentFee = makeCol({
    proposalVersionId: 'ver-r21-pf',
    latestAvailableVersionId: 'ver-r21-pf',
    coverTotalMinor: '10200000',
    scopeItemIdsAtQuoteTime: ['item-a1', 'item-b2'],
    currentScopeItemIds: ['item-a1', 'item-b2'],
    lines: [
      makeLine({ id: 'pf21-a1', proposalVersionId: 'ver-r21-pf', lineNo: 1, supplierItemName: 'A1主机', supplierLineTotalMinor: '6400000', itemLinks: [{ id: 'lkpf1', quoteLineId: 'pf21-a1', projectItemId: 'item-a1', itemCode: 'A1', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }] }),
      makeLine({ id: 'pf21-b2', proposalVersionId: 'ver-r21-pf', lineNo: 2, supplierItemName: 'B2主机', supplierLineTotalMinor: '3200000', itemLinks: [{ id: 'lkpf2', quoteLineId: 'pf21-b2', projectItemId: 'item-b2', itemCode: 'B2', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }] }),
      makeLine({
        id: 'pf21-fee',
        proposalVersionId: 'ver-r21-pf',
        lineNo: 3,
        pricingRole: 'separate_fee',
        feeBindingMode: 'mandatory',
        requiredWithQuoteLineId: null,
        parentLineNo: 1,
        partKind: 'accessory',
        costMode: 'additional',
        supplierItemName: 'A1结构化必配安装费',
        supplierLineTotalMinor: '600000',
        itemLinks: [{ id: 'lkpf3', quoteLineId: 'pf21-fee', projectItemId: 'item-b2', itemCode: 'B2', coverageRole: 'info_reference', offeredQtyRaw: null, offeredQtyNum: null, offeredUnit: null }],
      }),
    ],
  });
  // (a) 仅筛 A1 -> 70,000（网页、Sheet 1、Sheet 2、勾选 A1 单独或 A1+fee 均成立 70,000）
  const evalPfA1 = evaluateComparisonMatrix({
    scopeMode: 'custom_items',
    targetItems: [itemA1],
    allProjectItems: [itemA1, itemB2],
    columns: [colParentFee],
    columnMetaByVersionId: { 'ver-r21-pf': metaAB },
    selectedLines: [{ quoteLineId: 'pf21-a1' }],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [],
  });
  assert.equal(evalPfA1.combination.isCombinationValid, true, 'Round 21 P0-2: 仅筛 A1 选主机应自动带出 parentLineNo 必配费并成立');
  assert.equal(evalPfA1.combination.convertedTotalMinor, '7000000');
  assert.equal(summarizeScopedColumn(evalPfA1.columns[0], evalPfA1.targetItems).amountMinor, '7000000');
  const pfA1Buf = await renderComparisonWorkbook('R21父行费仅筛A1', evalPfA1, { isLive: true, ledgerScope: 'selection' });
  const pfA1Book = new ExcelJS.Workbook();
  await pfA1Book.xlsx.load(pfA1Buf as unknown as ArrayBuffer);
  const pfA1Ws1 = pfA1Book.worksheets[0];
  const pfA1Ws2 = pfA1Book.worksheets[1];
  const pfA1SumRow = pfA1Ws1.getColumn(1).values.indexOf('整单报价') as number;
  assert.equal(pfA1Ws1.getCell(5, 6).value, 70000, 'Round 21 P0-2: 仅筛 A1 时 Sheet 1 F5 必须为 70,000');
  assert.match(pfA1Ws1.getCell(pfA1SumRow, 3).text, /范围小计 70000\.00 CNY/);
  let pfA1LedgerSum = 0;
  pfA1Ws2.eachRow((row, idx) => {
    if (idx > 1 && typeof row.getCell(11).value === 'number') pfA1LedgerSum += row.getCell(11).value as number;
  });
  assert.equal(pfA1LedgerSum, 70000, 'Round 21 P0-2: 仅筛 A1 时 Sheet 2 筛选台账必须为 70,000');

  // (b) 仅筛 B2 -> 32,000（绝不混入 A1 必配费；保留勾选时阻断 OUT_OF_SCOPE_SELECTION 且保持 32,000）
  const evalPfB2 = evaluateComparisonMatrix({
    scopeMode: 'custom_items',
    targetItems: [itemB2],
    allProjectItems: [itemA1, itemB2],
    columns: [colParentFee],
    columnMetaByVersionId: { 'ver-r21-pf': metaAB },
    selectedLines: [{ quoteLineId: 'pf21-b2' }],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [],
  });
  assert.equal(evalPfB2.combination.isCombinationValid, true);
  assert.equal(evalPfB2.combination.convertedTotalMinor, '3200000');
  assert.equal(summarizeScopedColumn(evalPfB2.columns[0], evalPfB2.targetItems).amountMinor, '3200000');
  const pfB2Buf = await renderComparisonWorkbook('R21父行费仅筛B2', evalPfB2, { isLive: true, ledgerScope: 'selection' });
  const pfB2Book = new ExcelJS.Workbook();
  await pfB2Book.xlsx.load(pfB2Buf as unknown as ArrayBuffer);
  const pfB2Ws1 = pfB2Book.worksheets[0];
  const pfB2Ws2 = pfB2Book.worksheets[1];
  const pfB2SumRow = pfB2Ws1.getColumn(1).values.indexOf('整单报价') as number;
  assert.equal(pfB2Ws1.getCell(5, 6).value, 32000);
  assert.equal(pfB2Ws1.getCell(6, 6).value, '（随他项主机组价）', 'Round 21 P0-2: 仅筛 B2 时 parentLineNo 归属 A1 的费用必须标「（随他项主机组价）」');
  assert.match(pfB2Ws1.getCell(pfB2SumRow, 3).text, /范围小计 32000\.00 CNY/);
  let pfB2LedgerSum = 0;
  pfB2Ws2.eachRow((row, idx) => {
    if (idx > 1 && typeof row.getCell(11).value === 'number') pfB2LedgerSum += row.getCell(11).value as number;
  });
  assert.equal(pfB2LedgerSum, 32000);
  const evalPfB2KeepFee = evaluateComparisonMatrix({
    scopeMode: 'custom_items',
    targetItems: [itemB2],
    allProjectItems: [itemA1, itemB2],
    columns: [colParentFee],
    columnMetaByVersionId: { 'ver-r21-pf': metaAB },
    selectedLines: [{ quoteLineId: 'pf21-b2' }, { quoteLineId: 'pf21-fee' }],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [],
  });
  assert.equal(evalPfB2KeepFee.combination.isCombinationValid, false);
  assert.equal(evalPfB2KeepFee.combination.convertedTotalMinor, '3200000');
  assert.ok(evalPfB2KeepFee.combination.warnings.some((w) => w.code === 'OUT_OF_SCOPE_SELECTION'));

  // (c) 全选 [A1, B2] 三行同选 -> 102,000 成立，零误报 MISSING_MANDATORY_FEE；Awards 联动一致
  const evalPfAll = evaluateComparisonMatrix({
    scopeMode: 'custom_items',
    targetItems: [itemA1, itemB2],
    allProjectItems: [itemA1, itemB2],
    columns: [colParentFee],
    columnMetaByVersionId: { 'ver-r21-pf': metaAB },
    selectedLines: [{ quoteLineId: 'pf21-a1' }, { quoteLineId: 'pf21-b2' }, { quoteLineId: 'pf21-fee' }],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [],
  });
  assert.equal(evalPfAll.combination.isCombinationValid, true, 'Round 21 P0-2: 全选 A1+B2+parentLineNo 必配费必须成立');
  assert.equal(evalPfAll.combination.convertedTotalMinor, '10200000');
  assert.ok(!evalPfAll.combination.warnings.some((w) => w.code === 'MISSING_MANDATORY_FEE'));
  const expandedA1 = expandPickedWithMandatoryFees(new Set(['pf21-a1']), colParentFee.lines);
  assert.equal(expandedA1.has('pf21-fee'), true, 'Round 21 P0-2: Awards 选 A1 必须联动带出 parentLineNo 必配费');
  const expandedB2 = expandPickedWithMandatoryFees(new Set(['pf21-b2']), colParentFee.lines);
  assert.equal(expandedB2.has('pf21-fee'), false, 'Round 21 P0-2: Awards 选 B2 绝不可误带出归属 A1 的 parentLineNo 必配费');

  // 38) Round 21 P1-1: 损坏快照与底层空行却残留虚假价格/最低价的快照：
  //     重演清空不可信矩阵与最低价，且 renderComparisonWorkbook（冻结导出）与详情服务均零 TypeError、零虚假 64,000 / [最低]
  const emptyLinesStaleMatrix = JSON.parse(JSON.stringify(validLegacyCnySnap)) as ReturnType<typeof evaluateComparisonMatrix>;
  emptyLinesStaleMatrix.columns[0].lines = [];
  emptyLinesStaleMatrix.combination = {
    ...emptyLinesStaleMatrix.combination,
    status: 'invalid',
    isCombinationValid: false,
  };
  emptyLinesStaleMatrix.targetItems[0].lowestVersionIds = [emptyLinesStaleMatrix.columns[0].proposalVersionId];
  const r21CorruptedList: Array<{ label: string; snap: unknown }> = [
    { label: 'lines:[null]', snap: (() => { const s = JSON.parse(JSON.stringify(validLegacyCnySnap)); s.columns[0].lines = [null]; return s; })() },
    { label: 'missing itemLinks', snap: (() => { const s = JSON.parse(JSON.stringify(validLegacyCnySnap)); delete s.columns[0].lines[0].itemLinks; return s; })() },
    { label: 'targetItems:[null]', snap: { ...JSON.parse(JSON.stringify(validLegacyCnySnap)), targetItems: [null] } },
    { label: 'missing combination', snap: { ...JSON.parse(JSON.stringify(validLegacyCnySnap)), combination: null } },
    { label: 'empty lines with stale 64000 & lowest', snap: emptyLinesStaleMatrix },
  ];
  for (const { label, snap } of r21CorruptedList) {
    const cleanSnap = normalizeLegacyComparisonSnapshot(snap as ReturnType<typeof evaluateComparisonMatrix>);
    assert.equal(cleanSnap.combination.status, 'invalid', `Round 21 P1-1 (${label}): 必须判 invalid`);
    assert.equal(cleanSnap.combination.isCombinationValid, false);
    assert.equal(cleanSnap.columns.length, 0, `Round 21 P1-1 (${label}): 必须清空不可信列防止下游崩溃或残留虚假排名`);
    assert.equal(cleanSnap.targetItems.length, 0);
    assert.equal(cleanSnap.combination.convertedTotalMinor, null);
    const corruptXlsx = await renderComparisonWorkbook('损坏快照导出', snap as ReturnType<typeof evaluateComparisonMatrix>, { isLive: false });
    const corruptBook = new ExcelJS.Workbook();
    await corruptBook.xlsx.load(corruptXlsx as unknown as ArrayBuffer);
    const cellTexts: string[] = [];
    corruptBook.worksheets[0].eachRow((row) => row.eachCell((c) => cellTexts.push(String(c.value ?? ''))));
    assert.ok(!cellTexts.some((t) => t.includes('64000') || t.includes('[最低]')), `Round 21 P1-1 (${label}): 冻结 Excel 绝不可残留无依据 64000 或 [最低]`);
    assert.ok(cellTexts.some((t) => t.includes('采购组合状态：未成立')), `Round 21 P1-1 (${label}): 冻结 Excel 必须显式标示组合未成立`);
  }

  // 39) Round 21 P1-2: 损坏的 v2.4 快照（数据库 is_combination_valid = true）在详情、列表与项目总览三端一律判失效且零额外 db.select
  if (fs.existsSync(evalServiceJsPath) && fs.existsSync(reportServiceJsPath)) {
    const req = createRequire(import.meta.url);
    const { EvaluationService } = req(evalServiceJsPath) as { EvaluationService: new (...args: unknown[]) => {
      listComparisonScenarios: (projectId: string, actor: unknown) => Promise<Array<{ id: string; isCombinationValid: boolean }>>;
      getComparisonScenario: (projectId: string, scenarioId: string, actor: unknown) => Promise<{ id: string; isCombinationValid: boolean }>;
    } };
    const { ReportingService } = req(reportServiceJsPath) as { ReportingService: new (...args: unknown[]) => {
      getProjectOverview: (projectId: string, actor: unknown) => Promise<{ summary: { validComparisonScenarios: number } }>;
    } };
    const mockActor = { userId: 'u-1', userName: 'tester' };
    const mockAccessGuard = {
      assertProjectAccess: async () => ({ canViewPrice: true, canWrite: true }),
      assertResolvedAccess: () => ({ canViewPrice: true, canWrite: true }),
    };
    const mockItemsService = { listProjectItems: async () => [] };
    const badV24Id = 'dddddddd-4444-4444-8444-444444444444';
    const badV24Snap = JSON.parse(JSON.stringify(liveFullProj));
    badV24Snap.calcRuleVersion = 'v2.4';
    badV24Snap.columns[0].lines = [null];
    const badV24Row = {
      id: badV24Id,
      projectId: 'p1',
      name: '损坏v24',
      notes: null,
      scopeMode: 'custom_items',
      comparisonCurrency: 'CNY',
      minorUnit: 2,
      exchangeRatesJson: [],
      calcRuleVersion: 'v2.4',
      isCombinationValid: true,
      frozenSnapshotJson: badV24Snap,
      createdAt: new Date(),
    };
    let badDetailIdx = 0;
    const badDetailSvc = new EvaluationService(
      {
        select: () => ({
          from: () => ({
            where: async () => {
              badDetailIdx += 1;
              return badDetailIdx === 1 ? [badV24Row] : [];
            },
          }),
        }),
      },
      mockAccessGuard,
      mockItemsService,
    );
    const badDetail = await badDetailSvc.getComparisonScenario('p1', badV24Id, mockActor);
    assert.equal(badDetail.isCombinationValid, false, 'Round 21 P1-2: 损坏 v2.4 快照详情必须判失效且零 TypeError');

    // 同时验证 targetItems: [null] 经真实详情服务零崩溃
    const nullTargetId = 'eeeeeeee-5555-4555-8555-555555555555';
    const nullTargetRow = { ...badV24Row, id: nullTargetId, frozenSnapshotJson: { ...JSON.parse(JSON.stringify(liveFullProj)), targetItems: [null] } };
    let nullTargetIdx = 0;
    const nullTargetSvc = new EvaluationService(
      {
        select: () => ({
          from: () => ({
            where: async () => {
              nullTargetIdx += 1;
              return nullTargetIdx === 1 ? [nullTargetRow] : [];
            },
          }),
        }),
      },
      mockAccessGuard,
      mockItemsService,
    );
    assert.equal((await nullTargetSvc.getComparisonScenario('p1', nullTargetId, mockActor)).isCombinationValid, false);

    let badListSelects = 0;
    const badListSvc = new EvaluationService(
      {
        execute: async () => [
          {
            result: {
              access: {},
              scenarios: [{ id: badV24Id, name: '损坏v24', scopeMode: 'custom_items', comparisonCurrency: 'CNY', minorUnit: 2, exchangeRates: [], calcRuleVersion: 'v2.4', isCombinationValid: true, columnCount: 1, columnRefs: [], itemRefs: [], createdAt: new Date().toISOString() }],
              latestPropVers: [],
              currentItemRevs: [],
            },
            valid_scenarios: [{ id: badV24Id, frozenSnapshot: badV24Snap, exchangeRates: [] }],
          },
        ],
        select: () => {
          badListSelects += 1;
          throw new Error('listComparisonScenarios 不应发起额外 db.select');
        },
      },
      mockAccessGuard,
      mockItemsService,
    );
    const badList = await badListSvc.listComparisonScenarios('p1', mockActor);
    assert.equal(badList[0].isCombinationValid, false, 'Round 21 P1-2: 损坏 v2.4 快照在列表中必须与详情一致判失效');
    assert.equal(badListSelects, 0);

    let badOverviewSelects = 0;
    const badOverviewSvc = new ReportingService(
      {
        execute: async () => [
          {
            result: { access: {}, project: { id: 'p1', name: '测试', code: 'P1' }, activeDemandItemIds: ['item-a1'], validScenarioCount: 1 },
            offers: [],
            proofs: {},
            internal: {},
            valid_scenarios: [{ frozenSnapshot: badV24Snap, exchangeRates: [] }],
          },
        ],
        select: () => {
          badOverviewSelects += 1;
          throw new Error('getProjectOverview 不应发起额外 db.select');
        },
      },
      mockAccessGuard,
      badListSvc,
    );
    const badOverview = await badOverviewSvc.getProjectOverview('p1', mockActor);
    assert.equal(badOverview.summary.validComparisonScenarios, 0, 'Round 21 P1-2: 损坏 v2.4 快照在总览中必须扣减为 0');
    assert.equal(badOverviewSelects, 0);
  }

  // 40) Round 21 P1-3: 部分有效 + 部分失效 selectedLines（如选中 A1 + 不存在的 UUID，缺 B2）：
  //     即使重演已产生 MISSING_ITEM，仍必须去重保留原始「存在失效的报价行，请重新选择」错误告警，且 3 次连续重演严格幂等
  const partialInvalidLive = evaluateComparisonMatrix({
    scopeMode: 'custom_items',
    targetItems: [itemA1, itemB2],
    columns: [colSame1],
    columnMetaByVersionId: { 'ver-same-1': metaAB },
    selectedLines: [{ quoteLineId: 'same-1' }, { quoteLineId: '99999999-9999-4999-8999-999999999999' }],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [],
  });
  assert.equal(partialInvalidLive.combination.status, 'invalid');
  assert.ok(partialInvalidLive.combination.warnings.some((w) => w.message.includes('失效的报价行')));
  assert.ok(partialInvalidLive.combination.warnings.some((w) => w.code === 'MISSING_ITEM'));
  const piReplay1 = normalizeLegacyComparisonSnapshot(JSON.parse(JSON.stringify(partialInvalidLive)));
  const piReplay2 = normalizeLegacyComparisonSnapshot(piReplay1);
  const piReplay3 = normalizeLegacyComparisonSnapshot(piReplay2);
  assert.equal(piReplay1.combination.status, 'invalid');
  assert.equal(piReplay1.combination.isCombinationValid, false);
  assert.ok(piReplay1.combination.warnings.some((w) => w.message.includes('失效的报价行')), 'Round 21 P1-3: 部分失效选中行重演不得吞掉「存在失效的报价行」原始错误告警');
  assert.ok(piReplay1.combination.warnings.some((w) => w.code === 'MISSING_ITEM'));
  assert.deepEqual(piReplay2, piReplay1, 'Round 21 P1-3: 第 2 次重演必须深度相等');
  assert.deepEqual(piReplay3, piReplay1, 'Round 21 P1-3: 第 3 次重演必须深度相等');

  // 41) Round 22 P0-1: 必配费合价字段缺失（delete）、空字符串（''）或非法字符（'foo'）：
  //     无论是直接进实时引擎还是经冻结快照重演/导出 Excel，绝不可把 70,000 算成 64,000 成立，绝不可在 Sheet 2 输出 0 或抛 INVALID_MINOR
  const colR22FeeBase = makeCol({
    proposalVersionId: 'ver-r22-fee',
    latestAvailableVersionId: 'ver-r22-fee',
    coverTotalMinor: '7000000',
    scopeItemIdsAtQuoteTime: ['item-a1'],
    currentScopeItemIds: ['item-a1'],
    lines: [
      makeLine({ id: 'r22-host', proposalVersionId: 'ver-r22-fee', lineNo: 1, supplierItemName: 'A1主机', supplierLineTotalMinor: '6400000', itemLinks: [{ id: 'lkr22h', quoteLineId: 'r22-host', projectItemId: 'item-a1', itemCode: 'A1', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }] }),
      makeLine({ id: 'r22-fee', proposalVersionId: 'ver-r22-fee', lineNo: 2, pricingRole: 'separate_fee', feeBindingMode: 'mandatory', requiredWithQuoteLineId: 'r22-host', supplierItemName: '必配安装费', supplierLineTotalMinor: '600000', itemLinks: [] }),
    ],
  });
  const validR22Snap = evaluateComparisonMatrix({
    scopeMode: 'custom_items',
    targetItems: [itemA1],
    columns: [colR22FeeBase],
    columnMetaByVersionId: { 'ver-r22-fee': metaAB },
    selectedLines: [{ quoteLineId: 'r22-host' }, { quoteLineId: 'r22-fee' }],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [],
  });
  assert.equal(validR22Snap.combination.isCombinationValid, true);
  assert.equal(validR22Snap.combination.convertedTotalMinor, '7000000');

  for (const mutateMode of ['delete', 'empty', 'garbage'] as const) {
    // (a) 直接进入实时引擎：绝不可把 70,000 错算为 64,000 成立
    const liveMutCol = JSON.parse(JSON.stringify(colR22FeeBase)) as ComparisonColumnView;
    const feeRec = liveMutCol.lines[1] as unknown as Record<string, unknown>;
    if (mutateMode === 'delete') delete feeRec.supplierLineTotalMinor;
    else if (mutateMode === 'empty') feeRec.supplierLineTotalMinor = '';
    else feeRec.supplierLineTotalMinor = 'foo';
    const liveMutRes = evaluateComparisonMatrix({
      scopeMode: 'custom_items',
      targetItems: [itemA1],
      columns: [liveMutCol],
      columnMetaByVersionId: { 'ver-r22-fee': metaAB },
      selectedLines: [{ quoteLineId: 'r22-host' }, { quoteLineId: 'r22-fee' }],
      comparisonCurrency: 'CNY',
      minorUnit: 2,
      exchangeRates: [],
    });
    assert.equal(liveMutRes.combination.isCombinationValid, false, `Round 22 P0-1 live (${mutateMode}): 必配费缺失/畸形合价绝不可判成立`);
    const liveMutXlsx = await renderComparisonWorkbook('实时缺价导出', liveMutRes, { isLive: true });
    const liveMutBook = new ExcelJS.Workbook();
    await liveMutBook.xlsx.load(liveMutXlsx as unknown as ArrayBuffer);
    const ws2Mut = liveMutBook.worksheets[1];
    let feeCellVal: unknown = 'NOT_FOUND';
    ws2Mut.eachRow((row, idx) => {
      if (idx > 1 && String(row.getCell(6).value ?? '').includes('必配安装费')) {
        feeCellVal = row.getCell(11).value;
      }
    });
    assert.equal(feeCellVal, null, `Round 22 P0-1 live (${mutateMode}): Excel Sheet 2 缺失/畸形合价绝不可输出 0`);

    // (b) 冻结快照重演 + 列表复核 + 冻结 Excel 导出：一律判失效且零异常、零 64,000 残留
    const frozenMut = JSON.parse(JSON.stringify(validR22Snap)) as Record<string, unknown>;
    const fLine = ((frozenMut.columns as Array<Record<string, unknown>>)[0].lines as Array<Record<string, unknown>>)[1];
    if (mutateMode === 'delete') delete fLine.supplierLineTotalMinor;
    else if (mutateMode === 'empty') fLine.supplierLineTotalMinor = '';
    else fLine.supplierLineTotalMinor = 'foo';
    assert.equal(safeReplayLegacyScenarioValid(frozenMut, []), false, `Round 22 P0-1 frozen (${mutateMode}): 列表/总览必须判失效`);
    const normMut = normalizeLegacyComparisonSnapshot(frozenMut as unknown as ReturnType<typeof evaluateComparisonMatrix>);
    assert.equal(normMut.combination.isCombinationValid, false);
    assert.equal(normMut.combination.status, 'invalid');
    assert.equal(normMut.combination.convertedTotalMinor, null);
    const frozenMutXlsx = await renderComparisonWorkbook('冻结缺价导出', frozenMut as unknown as ReturnType<typeof evaluateComparisonMatrix>, { isLive: false });
    const frozenMutBook = new ExcelJS.Workbook();
    await frozenMutBook.xlsx.load(frozenMutXlsx as unknown as ArrayBuffer);
    const fTexts: string[] = [];
    frozenMutBook.worksheets[0].eachRow((row) => row.eachCell((c) => fTexts.push(String(c.value ?? ''))));
    assert.ok(!fTexts.some((t) => t.includes('64000') || t.includes('[最低]')));
  }

  // 42) Round 22 P0-2: 损坏的费用绑定枚举（feeBindingMode = 'bogus' 等）绝不可反转最低价厂家（甲 64k+6k vs 乙 68k）
  const colVendorB = makeCol({
    proposalVersionId: 'ver-r22-vb',
    latestAvailableVersionId: 'ver-r22-vb',
    proposalId: 'prop-r22-vb',
    invitationId: 'inv-r22-vb',
    supplierId: 'sup-r22-vb',
    supplierName: '乙厂',
    coverTotalMinor: '6800000',
    scopeItemIdsAtQuoteTime: ['item-a1'],
    currentScopeItemIds: ['item-a1'],
    lines: [
      makeLine({ id: 'r22-vb-host', proposalVersionId: 'ver-r22-vb', lineNo: 1, supplierItemName: 'A1乙厂主机', supplierLineTotalMinor: '6800000', itemLinks: [{ id: 'lkr22b', quoteLineId: 'r22-vb-host', projectItemId: 'item-a1', itemCode: 'A1', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }] }),
    ],
  });
  const normalTwoVendor = evaluateComparisonMatrix({
    scopeMode: 'custom_items',
    targetItems: [itemA1],
    columns: [colR22FeeBase, colVendorB],
    columnMetaByVersionId: { 'ver-r22-fee': metaAB, 'ver-r22-vb': metaAB },
    selectedLines: [{ quoteLineId: 'r22-host' }, { quoteLineId: 'r22-fee' }],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [],
  });
  assert.deepEqual(normalTwoVendor.targetItems[0].lowestVersionIds, ['ver-r22-vb'], '正常基线：乙厂 68,000 低于甲厂 70,000，应为最低');
  for (const [field, badVal] of [
    ['feeBindingMode', 'bogus'],
    ['pricingRole', 'bogus'],
    ['responseType', 'bogus'],
    ['deviationLevel', 'bogus'],
  ] as const) {
    const bogusSnap = JSON.parse(JSON.stringify(normalTwoVendor));
    bogusSnap.columns[0].lines[1][field] = badVal;
    assert.equal(safeReplayLegacyScenarioValid(bogusSnap, []), false, `Round 22 P0-2 (${field}=${badVal}): 列表/总览必须阻断`);
    const replayedBogus = normalizeLegacyComparisonSnapshot(bogusSnap);
    assert.equal(replayedBogus.combination.isCombinationValid, false);
    assert.equal(replayedBogus.targetItems.length, 0, `Round 22 P0-2 (${field}=${badVal}): 损坏枚举绝不可保留或反转最低价排名`);
    const bogusBuf = await renderComparisonWorkbook('损坏枚举导出', bogusSnap, { isLive: false });
    const bogusBook = new ExcelJS.Workbook();
    await bogusBook.xlsx.load(bogusBuf as unknown as ArrayBuffer);
    const bTexts: string[] = [];
    bogusBook.worksheets[0].eachRow((row) => row.eachCell((c) => bTexts.push(String(c.value ?? ''))));
    assert.ok(!bTexts.some((t) => t.includes('[最低]') || t.includes('64000')), `Round 22 P0-2 (${field}=${badVal}): 冻结 Excel 绝不可输出甲厂 [最低] 64000`);
  }

  // 43) Round 22 P1-1: 嵌套损坏快照（extraRows:[null] / referenceItems:[null] / columns:{} / targetItems:{}）详情与冻结导出全链路零崩溃
  const nestedCorruptCases: Array<{ label: string; snap: unknown }> = [
    { label: 'extraRows:[null]', snap: { ...JSON.parse(JSON.stringify(validR22Snap)), extraRows: [null] } },
    { label: 'referenceItems:[null]', snap: { ...JSON.parse(JSON.stringify(validR22Snap)), referenceItems: [null] } },
    { label: 'columns:{}', snap: { ...JSON.parse(JSON.stringify(validR22Snap)), columns: {} } },
    { label: 'targetItems:{}', snap: { ...JSON.parse(JSON.stringify(validR22Snap)), targetItems: {} } },
  ];
  for (const { label, snap } of nestedCorruptCases) {
    assert.equal(safeReplayLegacyScenarioValid(snap, []), false, `Round 22 P1-1 (${label}): 列表/总览判失效`);
    const cleaned = normalizeLegacyComparisonSnapshot(snap as ReturnType<typeof evaluateComparisonMatrix>);
    assert.equal(cleaned.combination.isCombinationValid, false);
    assert.equal(cleaned.combination.status, 'invalid');
    assert.equal(cleaned.columns.length, 0);
    const xlsxBuf = await renderComparisonWorkbook('嵌套损坏导出', snap as ReturnType<typeof evaluateComparisonMatrix>, { isLive: false });
    assert.ok(xlsxBuf.byteLength > 0, `Round 22 P1-1 (${label}): 冻结 Excel 导出零异常`);
  }

  // 44) Round 22 P1-2: 网页（ComparisonPanel / UnifiedComparisonTable）与 Excel Sheet 1 共用唯一费用展示判定器：
  //     显式绑定 A1（requiredWithQuoteLineId 或 parentLineNo）且参考关联 B2 的必配费：
  //     [A1, B2] -> rolled_up_in_scope（已并入主机组价）；仅 [B2] -> bound_host_outside_scope（随他项主机组价）；A1 未填价时保持 normal
  for (const [label, colCase, feeId] of [
    ['requiredWithQuoteLineId', colCrossFee, 'cf20-fee'],
    ['parentLineNo', colParentFee, 'pf21-fee'],
  ] as const) {
    const evalBothDisplay = evaluateComparisonMatrix({
      scopeMode: 'custom_items',
      targetItems: [itemA1, itemB2],
      allProjectItems: [itemA1, itemB2],
      columns: [colCase],
      columnMetaByVersionId: { [colCase.proposalVersionId]: metaAB },
      selectedLines: [],
      comparisonCurrency: 'CNY',
      minorUnit: 2,
      exchangeRates: [],
    });
    const ctxBoth = buildComparisonMatrixFeeDisplayContext(evalBothDisplay.columns[0], evalBothDisplay.targetItems);
    const b2CellBoth = evalBothDisplay.targetItems[1].cellsByVersionId[colCase.proposalVersionId];
    const feeSummaryBoth = b2CellBoth.lines.find((l) => l.quoteLineId === feeId);
    const feeFull = colCase.lines.find((l) => l.id === feeId);
    assert.ok(feeSummaryBoth);
    assert.equal(
      resolveComparisonFeeLineDisplayMode(feeSummaryBoth, feeFull, ctxBoth),
      'rolled_up_in_scope',
      `Round 22 P1-2 (${label}, A1+B2): 网页与 Excel 须统一标为「已并入主机组价」，绝不重复显示 6,000`,
    );

    const evalOnlyB2Display = evaluateComparisonMatrix({
      scopeMode: 'custom_items',
      targetItems: [itemB2],
      allProjectItems: [itemA1, itemB2],
      columns: [colCase],
      columnMetaByVersionId: { [colCase.proposalVersionId]: metaAB },
      selectedLines: [],
      comparisonCurrency: 'CNY',
      minorUnit: 2,
      exchangeRates: [],
    });
    const ctxOnlyB2 = buildComparisonMatrixFeeDisplayContext(evalOnlyB2Display.columns[0], evalOnlyB2Display.targetItems);
    const b2CellOnly = evalOnlyB2Display.targetItems[0].cellsByVersionId[colCase.proposalVersionId];
    const feeSummaryOnly = b2CellOnly.lines.find((l) => l.quoteLineId === feeId);
    assert.ok(feeSummaryOnly);
    assert.equal(
      resolveComparisonFeeLineDisplayMode(feeSummaryOnly, feeFull, ctxOnlyB2),
      'bound_host_outside_scope',
      `Round 22 P1-2 (${label}, 仅 B2): 网页与 Excel 须统一标为「随他项主机组价」，绝不跨设备显示 6,000`,
    );
  }

  // 45) Round 23 P0-1: 删除 separate_fee 的 feeBindingMode 字段（delete feeBindingMode），绝不可反转最低价厂家（甲 64k+6k vs 乙 68k）
  const delFeeModeSnap = JSON.parse(JSON.stringify(normalTwoVendor));
  delete delFeeModeSnap.columns[0].lines[1].feeBindingMode;
  assert.equal(safeReplayLegacyScenarioValid(delFeeModeSnap, []), false, 'Round 23 P0-1: 删除 separate_fee.feeBindingMode 必须在列表/总览判失效');
  const normDelFeeMode = normalizeLegacyComparisonSnapshot(delFeeModeSnap);
  assert.equal(normDelFeeMode.combination.isCombinationValid, false);
  assert.equal(normDelFeeMode.targetItems.length, 0, 'Round 23 P0-1: 删除 feeBindingMode 绝不可让甲厂 64,000 反转成为最低价');

  // 46) Round 23 P0-2: 报价列非法精度 minorUnit = 6（超出数据库 0..4 契约）绝不可把 70,000 元缩小一万倍为 7 元并判成立/最低价
  const badMinorUnitSnap = JSON.parse(JSON.stringify(normalTwoVendor));
  badMinorUnitSnap.columns[0].minorUnit = 6;
  assert.equal(safeReplayLegacyScenarioValid(badMinorUnitSnap, []), false, 'Round 23 P0-2: col.minorUnit = 6 必须在列表/总览判失效');
  const normBadMu = normalizeLegacyComparisonSnapshot(badMinorUnitSnap);
  assert.equal(normBadMu.combination.isCombinationValid, false);
  assert.equal(normBadMu.combination.convertedTotalMinor, null);
  assert.equal(normBadMu.targetItems.length, 0);

  // 47) Round 23 P0-3: 缺失 supplierId（同厂两邀请）绝不可回退 invitationId 伪造“两家不同供应商”并重开最低价评比
  const colSameSupA = makeCol({
    proposalVersionId: 'ver-r23-s1',
    latestAvailableVersionId: 'ver-r23-s1',
    proposalId: 'prop-r23-s1',
    invitationId: 'inv-r23-1',
    supplierId: 'sup-same-r23',
    supplierName: '同厂一',
    coverTotalMinor: '6400000',
    scopeItemIdsAtQuoteTime: ['item-a1'],
    currentScopeItemIds: ['item-a1'],
    lines: [
      makeLine({ id: 'r23-s1', proposalVersionId: 'ver-r23-s1', lineNo: 1, supplierItemName: 'A1甲', supplierLineTotalMinor: '6400000', itemLinks: [{ id: 'lkr23s1', quoteLineId: 'r23-s1', projectItemId: 'item-a1', itemCode: 'A1', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }] }),
    ],
  });
  const colSameSupB = makeCol({
    proposalVersionId: 'ver-r23-s2',
    latestAvailableVersionId: 'ver-r23-s2',
    proposalId: 'prop-r23-s2',
    invitationId: 'inv-r23-2',
    supplierId: 'sup-same-r23',
    supplierName: '同厂二',
    coverTotalMinor: '6800000',
    scopeItemIdsAtQuoteTime: ['item-a1'],
    currentScopeItemIds: ['item-a1'],
    lines: [
      makeLine({ id: 'r23-s2', proposalVersionId: 'ver-r23-s2', lineNo: 1, supplierItemName: 'A1乙', supplierLineTotalMinor: '6800000', itemLinks: [{ id: 'lkr23s2', quoteLineId: 'r23-s2', projectItemId: 'item-a1', itemCode: 'A1', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }] }),
    ],
  });
  const normalSameSup = evaluateComparisonMatrix({
    scopeMode: 'custom_items',
    targetItems: [itemA1],
    columns: [colSameSupA, colSameSupB],
    columnMetaByVersionId: { 'ver-r23-s1': metaAB, 'ver-r23-s2': metaAB },
    selectedLines: [{ quoteLineId: 'r23-s1' }],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [],
  });
  assert.equal(normalSameSup.targetItems[0].lowestVersionIds, undefined);
  const missingSupSnap = JSON.parse(JSON.stringify(normalSameSup));
  delete missingSupSnap.columns[1].supplierId;
  assert.equal(safeReplayLegacyScenarioValid(missingSupSnap, []), false, 'Round 23 P0-3: 缺失 supplierId 冻结快照必须判失效');
  assert.equal(normalizeLegacyComparisonSnapshot(missingSupSnap).targetItems.length, 0);
  // 实时引擎直接防线：即使直接传入缺 supplierId 的两列，也绝不用 invitationId 伪造不同厂家评最低价
  const liveMissingSupColB = JSON.parse(JSON.stringify(colSameSupB));
  liveMissingSupColB.supplierId = '';
  const liveMissingSupEval = evaluateComparisonMatrix({
    scopeMode: 'custom_items',
    targetItems: [itemA1],
    columns: [colSameSupA, liveMissingSupColB],
    columnMetaByVersionId: { 'ver-r23-s1': metaAB, 'ver-r23-s2': metaAB },
    selectedLines: [],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [],
  });
  assert.equal(liveMissingSupEval.targetItems[0].lowestVersionIds, undefined, 'Round 23 P0-3: 实时引擎缺 supplierId 绝不可评最低价');

  // 48) Round 23 P1-1: 正常业务数据 A1+B2 整套 64,000 + 通过 B2 关联的 mandatory 安装费 6,000（无 requiredWithQuoteLineId）：
  //     工作台 UnifiedComparisonTable 与 ComparisonPanel 共用的 resolveComparisonHostDisplayPricing 首次行输出 64,000 + 6,000 = 70,000，
  //     第二行（isRepeatShared=true）绝不重复输出 6,000 与 70,000！
  const colBundleWithB2Fee = makeCol({
    proposalVersionId: 'ver-r23-bun-fee',
    latestAvailableVersionId: 'ver-r23-bun-fee',
    coverTotalMinor: '7000000',
    scopeItemIdsAtQuoteTime: ['item-a1', 'item-b2'],
    currentScopeItemIds: ['item-a1', 'item-b2'],
    lines: [
      makeLine({
        id: 'r23-bun',
        proposalVersionId: 'ver-r23-bun-fee',
        lineNo: 1,
        pricingRole: 'bundle_total',
        supplierItemName: 'A1+B2整套',
        supplierLineTotalMinor: '6400000',
        itemLinks: [
          { id: 'lkr23bf1', quoteLineId: 'r23-bun', projectItemId: 'item-a1', itemCode: 'A1', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' },
          { id: 'lkr23bf2', quoteLineId: 'r23-bun', projectItemId: 'item-b2', itemCode: 'B2', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' },
        ],
      }),
      makeLine({
        id: 'r23-bun-fee',
        proposalVersionId: 'ver-r23-bun-fee',
        lineNo: 2,
        pricingRole: 'separate_fee',
        feeBindingMode: 'mandatory',
        requiredWithQuoteLineId: null,
        supplierItemName: '整套必配安装费',
        supplierLineTotalMinor: '600000',
        itemLinks: [
          { id: 'lkr23bf3', quoteLineId: 'r23-bun-fee', projectItemId: 'item-b2', itemCode: 'B2', coverageRole: 'info_reference', offeredQtyRaw: null, offeredQtyNum: null, offeredUnit: null },
        ],
      }),
    ],
  });
  const evalBunFee = evaluateComparisonMatrix({
    scopeMode: 'custom_items',
    targetItems: [itemA1, itemB2],
    columns: [colBundleWithB2Fee],
    columnMetaByVersionId: { 'ver-r23-bun-fee': metaAB },
    selectedLines: [{ quoteLineId: 'r23-bun' }, { quoteLineId: 'r23-bun-fee' }],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [],
  });
  assert.equal(evalBunFee.combination.isCombinationValid, true);
  assert.equal(evalBunFee.combination.convertedTotalMinor, '7000000');
  const bunA1Summary = evalBunFee.targetItems[0].cellsByVersionId['ver-r23-bun-fee'].lines[0];
  const bunFirstPricing = resolveComparisonHostDisplayPricing(bunA1Summary, colBundleWithB2Fee.lines, { isRepeatShared: false });
  assert.equal(bunFirstPricing.hasRolledMandatoryFees, true, 'Round 23 P1-1: 整套报价首次行必须纳入 B2 关联必配费');
  assert.equal(bunFirstPricing.hostMinor, '6400000');
  assert.equal(bunFirstPricing.addonMinor, '600000');
  assert.equal(bunFirstPricing.totalMinor, '7000000');
  assert.deepEqual(bunFirstPricing.rolledFeeLines.map((f) => f.id), ['r23-bun-fee']);
  const bunRepeatPricing = resolveComparisonHostDisplayPricing(bunA1Summary, colBundleWithB2Fee.lines, { isRepeatShared: true });
  assert.equal(bunRepeatPricing.hasRolledMandatoryFees, false, 'Round 23 P1-1: 整套报价后续重复行绝不可再展示 6,000 与 70,000');
  assert.equal(bunRepeatPricing.rolledFeeLines.length, 0);

  // 49) Round 23 P1-2: 5 类嵌套损坏字段（currentScopeItemIds:{} / appendedItemIds:1 / scopeItemIdsAtQuoteTime:{} / referenceRevisionChangedByVer[ver]:{} / techNote:77）
  //     在详情重演与冻结 Excel 导出均 100% 零异常、判失效
  const r23NestedMutants: Array<{ label: string; mutate: (s: Record<string, unknown>) => void }> = [
    { label: 'currentScopeItemIds:{}', mutate: (s) => { ((s.columns as Array<Record<string, unknown>>)[0]).currentScopeItemIds = {}; } },
    { label: 'appendedItemIds:1', mutate: (s) => { ((s.columns as Array<Record<string, unknown>>)[0]).appendedItemIds = 1; } },
    { label: 'scopeItemIdsAtQuoteTime:{}', mutate: (s) => { ((s.columns as Array<Record<string, unknown>>)[0]).scopeItemIdsAtQuoteTime = {}; } },
    { label: 'referenceRevisionChangedByVer[ver]:{}', mutate: (s) => { s.referenceRevisionChangedByVer = { 'ver-r22-fee': {} }; } },
    { label: 'techNote:77', mutate: (s) => { (((s.columns as Array<Record<string, unknown>>)[0].lines as Array<Record<string, unknown>>)[0]).techNote = 77; } },
  ];
  for (const { label, mutate } of r23NestedMutants) {
    const mut = JSON.parse(JSON.stringify(validR22Snap)) as Record<string, unknown>;
    mutate(mut);
    assert.equal(safeReplayLegacyScenarioValid(mut, []), false, `Round 23 P1-2 (${label}): 列表/总览判失效`);
    const cleaned = normalizeLegacyComparisonSnapshot(mut as unknown as ReturnType<typeof evaluateComparisonMatrix>);
    assert.equal(cleaned.combination.isCombinationValid, false);
    assert.equal(cleaned.combination.status, 'invalid');
    const xlsxBuf = await renderComparisonWorkbook('损坏嵌套导出', mut as unknown as ReturnType<typeof evaluateComparisonMatrix>, { isLive: false });
    assert.ok(xlsxBuf.byteLength > 0, `Round 23 P1-2 (${label}): 冻结 Excel 导出零异常`);
  }

  // 50) Round 24 P0-1: 篡改冻结必配费金额（6,000 -> 100），排名与组合必须共同失效（绝不以 64,100 成立或输出 64100 / [最低]）
  for (const ruleVer of ['v2.3', 'v2.4'] as const) {
    const tamperedFeeSnap = JSON.parse(JSON.stringify(normalTwoVendor));
    tamperedFeeSnap.calcRuleVersion = ruleVer;
    tamperedFeeSnap.columns[0].lines[1].supplierLineTotalMinor = '10000';
    assert.equal(safeReplayLegacyScenarioValid(tamperedFeeSnap, []), false, `Round 24 P0-1 (${ruleVer}): 篡改必配费后列表/总览必须判失效`);
    const repTamperedFee = normalizeLegacyComparisonSnapshot(tamperedFeeSnap);
    assert.equal(repTamperedFee.combination.isCombinationValid, false, `Round 24 P0-1 (${ruleVer}): 篡改必配费后组合绝不可成立`);
    assert.equal(repTamperedFee.combination.convertedTotalMinor, null);
    assert.equal(repTamperedFee.targetItems.length, 0);
    const tfBuf = await renderComparisonWorkbook('篡改费用导出', tamperedFeeSnap, { isLive: false });
    const tfBook = new ExcelJS.Workbook();
    await tfBook.xlsx.load(tfBuf as unknown as ArrayBuffer);
    const tfTexts: string[] = [];
    tfBook.worksheets[0].eachRow((row) => row.eachCell((c) => tfTexts.push(String(c.value ?? ''))));
    assert.ok(!tfTexts.some((t) => t.includes('64100') || t.includes('[最低]')), `Round 24 P0-1 (${ruleVer}): 冻结 Excel 绝不可残留 64100 或 [最低]`);
  }

  // 51) Round 24 P0-2: 合法精度范围内篡改列精度（col.minorUnit: 2 -> 4，把 70,000 变 700）——无论已评估组合还是 not_evaluated，
  //     排名与组合必须共同失效（绝不把甲厂 700 反转成最低价或判成立）
  for (const mode of ['evaluated', 'not_evaluated'] as const) {
    const tamperedUnitSnap = JSON.parse(JSON.stringify(normalTwoVendor));
    if (mode === 'not_evaluated') {
      tamperedUnitSnap.combination = {
        ...tamperedUnitSnap.combination,
        status: 'not_evaluated',
        isCombinationValid: false,
        convertedTotalMinor: null,
        totalsByCurrency: [],
        selectedLineIds: [],
      };
    }
    tamperedUnitSnap.columns[0].minorUnit = 4;
    assert.equal(safeReplayLegacyScenarioValid(tamperedUnitSnap, []), false);
    const repTamperedUnit = normalizeLegacyComparisonSnapshot(tamperedUnitSnap);
    assert.equal(repTamperedUnit.combination.isCombinationValid, false, `Round 24 P0-2 (${mode}): 篡改 minorUnit=4 绝不可判成立`);
    assert.equal(repTamperedUnit.combination.status, 'invalid');
    assert.equal(repTamperedUnit.targetItems.length, 0, `Round 24 P0-2 (${mode}): 篡改 minorUnit=4 绝不可反转最低价`);
    const tuBuf = await renderComparisonWorkbook('篡改精度导出', tamperedUnitSnap, { isLive: false });
    const tuBook = new ExcelJS.Workbook();
    await tuBook.xlsx.load(tuBuf as unknown as ArrayBuffer);
    const tuTexts: string[] = [];
    tuBook.worksheets[0].eachRow((row) => row.eachCell((c) => tuTexts.push(String(c.value ?? ''))));
    assert.ok(!tuTexts.some((t) => t.includes('[最低]') || t === '700'), `Round 24 P0-2 (${mode}): 冻结 Excel 绝不可输出甲厂 700 或 [最低]`);
  }

  // 52) Round 24 P1-1: 同主机两笔必配费（1 笔显式绑定已填价 6,000 + 1 笔同设备关联未填价 null）：
  //     resolveComparisonHostDisplayPricing 整体返回 hasRolledMandatoryFees=false / addonMinor=null / totalMinor=null（绝不拼出 64,000 + 6,000 = 64,000），
  //     显式 6,000 费用展示模式为 normal（绝不误标「已并入主机组价」），范围小计返回已知 70,000 + hasUnpriced=true
  const colPartialUnpricedFees = makeCol({
    proposalVersionId: 'ver-r24-part',
    latestAvailableVersionId: 'ver-r24-part',
    coverTotalMinor: '7000000',
    scopeItemIdsAtQuoteTime: ['item-a1'],
    currentScopeItemIds: ['item-a1'],
    lines: [
      makeLine({ id: 'p24-host', proposalVersionId: 'ver-r24-part', lineNo: 1, supplierItemName: 'A1主机', supplierLineTotalMinor: '6400000', itemLinks: [{ id: 'lkp241', quoteLineId: 'p24-host', projectItemId: 'item-a1', itemCode: 'A1', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }] }),
      makeLine({ id: 'p24-fee-priced', proposalVersionId: 'ver-r24-part', lineNo: 2, pricingRole: 'separate_fee', feeBindingMode: 'mandatory', requiredWithQuoteLineId: 'p24-host', supplierItemName: '已报必配安装费', supplierLineTotalMinor: '600000', itemLinks: [] }),
      makeLine({ id: 'p24-fee-unpriced', proposalVersionId: 'ver-r24-part', lineNo: 3, pricingRole: 'separate_fee', feeBindingMode: 'mandatory', requiredWithQuoteLineId: null, supplierItemName: '待核必配调试费', supplierLineTotalMinor: null, itemLinks: [{ id: 'lkp243', quoteLineId: 'p24-fee-unpriced', projectItemId: 'item-a1', itemCode: 'A1', coverageRole: 'info_reference', offeredQtyRaw: null, offeredQtyNum: null, offeredUnit: null }] }),
    ],
  });
  const evalPartialFees = evaluateComparisonMatrix({
    scopeMode: 'custom_items',
    targetItems: [itemA1],
    columns: [colPartialUnpricedFees],
    columnMetaByVersionId: { 'ver-r24-part': metaAB },
    selectedLines: [],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [],
  });
  const partialHostSummary = evalPartialFees.targetItems[0].cellsByVersionId['ver-r24-part'].lines[0];
  const partialHostDisplay = resolveComparisonHostDisplayPricing(partialHostSummary, colPartialUnpricedFees.lines, { isRepeatShared: false });
  assert.equal(partialHostDisplay.hasRolledMandatoryFees, false, 'Round 24 P1-1: 存在未填价必配费时主机不得滚入局部必配费');
  assert.equal(partialHostDisplay.addonMinor, null);
  assert.equal(partialHostDisplay.totalMinor, null, 'Round 24 P1-1: 未滚入组价时 totalMinor 必须为 null，杜绝 64,000 + 6,000 = 64,000 矛盾');
  const partialFeeCtx = buildComparisonMatrixFeeDisplayContext(evalPartialFees.columns[0], evalPartialFees.targetItems);
  const pricedFeeLine = colPartialUnpricedFees.lines[1];
  assert.equal(
    resolveComparisonFeeLineDisplayMode(
      { quoteLineId: pricedFeeLine.id, pricingRole: pricedFeeLine.pricingRole, requiredWithQuoteLineId: pricedFeeLine.requiredWithQuoteLineId ?? null },
      pricedFeeLine,
      partialFeeCtx,
    ),
    'normal',
    'Round 24 P1-1: 未并入主机组价的已报必配费展示模式必须为 normal（绝不误标「已计入组价」）',
  );
  const partialScoped = summarizeScopedColumn(evalPartialFees.columns[0], evalPartialFees.targetItems);
  assert.equal(partialScoped.amountMinor, '7000000');
  assert.equal(partialScoped.hasUnpriced, true);

  // 53) Round 25 P1 回归防线：真实合法旧版 v2.3 快照因跨版本必配费归属规则演进而出现不同 groupTotalMinor 时，绝不可误判为损坏快照！
  //     (a) Case A: A1 主机 64k + B2 已含子项 + A1 显式必配费 1k + B2 关联必配费 6k -> v2.3 组价 65k，v2.4 组价 71k，组合 71k 成立且保留 2 行矩阵
  const colV23CaseA = makeCol({
    proposalVersionId: 'ver-r25-a',
    latestAvailableVersionId: 'ver-r25-a',
    coverTotalMinor: '7100000',
    scopeItemIdsAtQuoteTime: ['item-a1', 'item-b2'],
    currentScopeItemIds: ['item-a1', 'item-b2'],
    lines: [
      makeLine({ id: 'r25a-host', proposalVersionId: 'ver-r25-a', lineNo: 1, supplierItemName: 'A1主机', supplierLineTotalMinor: '6400000', itemLinks: [{ id: 'lkr25a1', quoteLineId: 'r25a-host', projectItemId: 'item-a1', itemCode: 'A1', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }] }),
      makeLine({ id: 'r25a-inc', proposalVersionId: 'ver-r25-a', lineNo: 2, pricingRole: 'included_in_line', includedInQuoteLineId: 'r25a-host', supplierItemName: 'B2已含', supplierLineTotalMinor: null, itemLinks: [{ id: 'lkr25a2', quoteLineId: 'r25a-inc', projectItemId: 'item-b2', itemCode: 'B2', coverageRole: 'supply_included', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }] }),
      makeLine({ id: 'r25a-fee1', proposalVersionId: 'ver-r25-a', lineNo: 3, pricingRole: 'separate_fee', feeBindingMode: 'mandatory', requiredWithQuoteLineId: 'r25a-host', supplierItemName: 'A1直绑费', supplierLineTotalMinor: '100000', itemLinks: [] }),
      makeLine({ id: 'r25a-fee2', proposalVersionId: 'ver-r25-a', lineNo: 4, pricingRole: 'separate_fee', feeBindingMode: 'mandatory', requiredWithQuoteLineId: null, supplierItemName: 'B2必配费', supplierLineTotalMinor: '600000', itemLinks: [{ id: 'lkr25a4', quoteLineId: 'r25a-fee2', projectItemId: 'item-b2', itemCode: 'B2', coverageRole: 'info_reference', offeredQtyRaw: null, offeredQtyNum: null, offeredUnit: null }] }),
    ],
  });
  const liveCaseA = evaluateComparisonMatrix({
    scopeMode: 'custom_items',
    targetItems: [itemA1, itemB2],
    columns: [colV23CaseA],
    columnMetaByVersionId: { 'ver-r25-a': metaAB },
    selectedLines: [{ quoteLineId: 'r25a-host' }, { quoteLineId: 'r25a-fee1' }, { quoteLineId: 'r25a-fee2' }],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [],
  });
  // 还原真实 v2.3 冻结形态（A1 原 groupTotalMinor = 65,000，组合仍为 71,000 成立）
  const legacyV23CaseA = JSON.parse(JSON.stringify(liveCaseA)) as ReturnType<typeof evaluateComparisonMatrix>;
  legacyV23CaseA.calcRuleVersion = 'v2.3';
  const aCellA = legacyV23CaseA.targetItems[0].cellsByVersionId['ver-r25-a'];
  aCellA.lineTotalMinor = '6500000';
  aCellA.comparableMinor = '6500000';
  aCellA.displayText = '组价 65000.00 CNY（主机价 64000.00）';
  aCellA.lines[0].groupTotalMinor = '6500000';
  delete aCellA.lines[0].includedMandatoryFeeLineIds;
  const repCaseA = normalizeLegacyComparisonSnapshot(legacyV23CaseA);
  assert.equal(repCaseA.combination.isCombinationValid, true, 'Round 25 P1 Case A: 合法旧版 v2.3 多必配费快照重演必须保持成立');
  assert.equal(repCaseA.combination.convertedTotalMinor, '7100000');
  assert.equal(repCaseA.targetItems.length, 2, 'Round 25 P1 Case A: 不得清空 2 行设备矩阵');
  assert.equal(repCaseA.targetItems[0].cellsByVersionId['ver-r25-a'].lines[0].groupTotalMinor, '7100000');
  assert.deepEqual(normalizeLegacyComparisonSnapshot(repCaseA), repCaseA);
  const caseABuf = await renderComparisonWorkbook('R25旧版CaseA', legacyV23CaseA, { isLive: false });
  const caseABook = new ExcelJS.Workbook();
  await caseABook.xlsx.load(caseABuf as unknown as ArrayBuffer);
  const caseATexts: string[] = [];
  caseABook.worksheets[0].eachRow((row) => row.eachCell((c) => caseATexts.push(String(c.value ?? ''))));
  assert.ok(caseATexts.some((t) => t.includes('采购组合状态：成立')));

  //     (b) Case B: A1(64k, 含 B2 info_reference) + A1 直绑费 1k + B2(32k) + B2 必配费 6k，同时对照乙厂 A1=68k：
  //         精确还原真实 c695f7c 旧版输出（A1 因 info_reference 被误排除「多项共价未拆分」且组价 71k、B2 被误排除「供货或计价范围不明确」），
  //         验证重演与冻结 Excel 均恢复甲厂 A1 参评 65,000（击败乙厂 68,000 成为最低价）、B2 参评 38,000、组合 103,000 成立且严格幂等
  const colV23CaseB = makeCol({
    proposalVersionId: 'ver-r25-b',
    latestAvailableVersionId: 'ver-r25-b',
    coverTotalMinor: '10300000',
    scopeItemIdsAtQuoteTime: ['item-a1', 'item-b2'],
    currentScopeItemIds: ['item-a1', 'item-b2'],
    lines: [
      makeLine({
        id: 'r25b-a1',
        proposalVersionId: 'ver-r25-b',
        lineNo: 1,
        supplierItemName: 'A1主机',
        supplierLineTotalMinor: '6400000',
        itemLinks: [
          { id: 'lkr25b1', quoteLineId: 'r25b-a1', projectItemId: 'item-a1', itemCode: 'A1', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' },
          { id: 'lkr25b1r', quoteLineId: 'r25b-a1', projectItemId: 'item-b2', itemCode: 'B2', coverageRole: 'info_reference', offeredQtyRaw: null, offeredQtyNum: null, offeredUnit: null },
        ],
      }),
      makeLine({ id: 'r25b-fee1', proposalVersionId: 'ver-r25-b', lineNo: 2, pricingRole: 'separate_fee', feeBindingMode: 'mandatory', requiredWithQuoteLineId: 'r25b-a1', supplierItemName: 'A1直绑费', supplierLineTotalMinor: '100000', itemLinks: [] }),
      makeLine({ id: 'r25b-b2', proposalVersionId: 'ver-r25-b', lineNo: 3, supplierItemName: 'B2主机', supplierLineTotalMinor: '3200000', itemLinks: [{ id: 'lkr25b3', quoteLineId: 'r25b-b2', projectItemId: 'item-b2', itemCode: 'B2', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }] }),
      makeLine({ id: 'r25b-fee2', proposalVersionId: 'ver-r25-b', lineNo: 4, pricingRole: 'separate_fee', feeBindingMode: 'mandatory', requiredWithQuoteLineId: null, supplierItemName: 'B2必配费', supplierLineTotalMinor: '600000', itemLinks: [{ id: 'lkr25b4', quoteLineId: 'r25b-fee2', projectItemId: 'item-b2', itemCode: 'B2', coverageRole: 'info_reference', offeredQtyRaw: null, offeredQtyNum: null, offeredUnit: null }] }),
    ],
  });
  const liveCaseB = evaluateComparisonMatrix({
    scopeMode: 'custom_items',
    targetItems: [itemA1, itemB2],
    columns: [colV23CaseB, colVendorB],
    columnMetaByVersionId: { 'ver-r25-b': metaAB, 'ver-r22-vb': metaAB },
    selectedLines: [{ quoteLineId: 'r25b-a1' }, { quoteLineId: 'r25b-fee1' }, { quoteLineId: 'r25b-b2' }, { quoteLineId: 'r25b-fee2' }],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [],
  });
  const legacyV23CaseB = JSON.parse(JSON.stringify(liveCaseB)) as ReturnType<typeof evaluateComparisonMatrix>;
  legacyV23CaseB.calcRuleVersion = 'v2.3';
  const aCellB = legacyV23CaseB.targetItems[0].cellsByVersionId['ver-r25-b'];
  aCellB.lineTotalMinor = '7100000';
  delete aCellB.comparableMinor;
  aCellB.exclusionReason = '多项共价未拆分';
  aCellB.displayText = '组价 71000.00 CNY（主机价 64000.00）';
  aCellB.lines[0].groupTotalMinor = '7100000';
  delete aCellB.lines[0].includedMandatoryFeeLineIds;
  delete legacyV23CaseB.targetItems[0].lowestVersionIds;
  const bCellB = legacyV23CaseB.targetItems[1].cellsByVersionId['ver-r25-b'];
  delete bCellB.comparableMinor;
  bCellB.exclusionReason = '供货或计价范围不明确';
  const repCaseB = normalizeLegacyComparisonSnapshot(legacyV23CaseB);
  assert.equal(repCaseB.combination.isCombinationValid, true, 'Round 25/26 P1 Case B: 真实旧版 v2.3 info_reference 剥离后必须保持 103,000 成立');
  assert.equal(repCaseB.combination.convertedTotalMinor, '10300000');
  assert.equal(repCaseB.targetItems.length, 2);
  assert.equal(repCaseB.targetItems[0].cellsByVersionId['ver-r25-b'].comparableMinor, '6500000', 'Round 26 P1 Case B: 真实旧快照 A1 必须恢复参评价 65,000');
  assert.deepEqual(repCaseB.targetItems[0].lowestVersionIds, ['ver-r25-b'], 'Round 26 P1 Case B: 恢复参评后甲厂 65,000 必须击败乙厂 68,000 成为最低价');
  assert.equal(repCaseB.targetItems[1].cellsByVersionId['ver-r25-b'].comparableMinor, '3800000', 'Round 26 P1 Case B: 真实旧快照 B2 必须恢复参评价 38,000');
  assert.deepEqual(normalizeLegacyComparisonSnapshot(repCaseB), repCaseB);
  const caseBBuf = await renderComparisonWorkbook('R26旧版CaseB', legacyV23CaseB, { isLive: false });
  const caseBBook = new ExcelJS.Workbook();
  await caseBBook.xlsx.load(caseBBuf as unknown as ArrayBuffer);
  const caseBWs1 = caseBBook.worksheets[0];
  assert.match(String(caseBWs1.getCell(5, 3).value ?? ''), /\[最低\]/, 'Round 26 P1 Case B: 冻结 Excel 甲厂 A1 必须恢复 [最低]');
  assert.doesNotMatch(String(caseBWs1.getCell(5, 3).value ?? ''), /多项共价未拆分/, 'Round 26 P1 Case B: 冻结 Excel 不得残留旧版误排除理由');
  assert.equal(caseBWs1.getCell(5, 6).value, 65000);
});
