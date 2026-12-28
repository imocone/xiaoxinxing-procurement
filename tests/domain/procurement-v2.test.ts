import assert from 'node:assert/strict';
import test from 'node:test';
import { originalQuote } from '../../shared/quote-coverage';
import ExcelJS from 'exceljs';
import {
  decimalToMinorBigInt,
  deriveCompletenessFromPurposes,
  evaluateComparisonMatrix,
  formatMinorToDecimal,
  multiplyDecimalToMinor,
  parseQuantityInput,
  parseStandardExcelBuffer,
} from '../../server/domain';
import { renderComparisonWorkbook } from '../../server/modules/reporting/excel-export.util';
import {
  decimalToMinorString,
  QUOTE_PRICING_ROLES,
  type ComparisonColumnView,
  type QuoteLineDto,
} from '../../shared/api.interface';

test('quantity parsing preserves blank, text "0 台", and ambiguous strings faithfully', () => {
  assert.deepEqual(parseQuantityInput(''), { quantityRaw: null, quantityNum: null, unit: null });
  assert.deepEqual(parseQuantityInput(null), { quantityRaw: null, quantityNum: null, unit: null });
  assert.deepEqual(parseQuantityInput('0 台'), { quantityRaw: '0 台', quantityNum: '0', unit: '台' });
  assert.deepEqual(parseQuantityInput('1组'), { quantityRaw: '1组', quantityNum: '1', unit: '组' });
  assert.deepEqual(parseQuantityInput('2~3台'), { quantityRaw: '2~3台', quantityNum: null, unit: null });
});

test('money math uses strict BigInt precision and never coerces blank/invalid to 0', () => {
  assert.equal(decimalToMinorBigInt('', 2), null);
  assert.equal(decimalToMinorBigInt(null, 2), null);
  assert.throws(() => decimalToMinorBigInt('abc', 2));
  assert.equal(decimalToMinorBigInt('10.075', 2), 1008n);
  assert.equal(multiplyDecimalToMinor('3', '33.335', 2), 10001n);
  assert.equal(formatMinorToDecimal(100000000n, 2), '1000000.00');
});

test('derived completeness handles combined single PDF covering quote + tech_agreement', () => {
  const combined = deriveCompletenessFromPurposes([['quote', 'tech_agreement']]);
  assert.equal(combined.isComplete, true);
  assert.equal(combined.missingPurposes.length, 0);

  const missingTech = deriveCompletenessFromPurposes([['quote']]);
  assert.equal(missingTech.isComplete, false);
  assert.deepEqual(missingTech.missingPurposes, ['tech_agreement']);
});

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
  supplierLineTotalMinor: '100000000',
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
  proposalCode: '方案1',
  proposalTitle: '标准方案',
  proposalVersionId: 'ver-a1',
  supplierVersionNo: 1,
  entryRevision: 1,
  hasInternalCorrection: false,
  latestAvailableVersionId: 'ver-a1',
  hasNewerVersion: false,
  basedOnScopeCorrespondenceId: null,
  currency: 'CNY',
  minorUnit: 2,
  taxMode: 'tax_included',
  taxRate: '0.13',
  quoteDate: '2026-12-08',
  validUntil: '2027-12-08',
  isExpired: false,
  coverTotalMinor: '100000000',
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

test('comparison engine deduplicates by quoteLineId, detects duplicate coverage and unmet full-proposal discount', () => {
  const targetItems = [
    {
      projectItemId: 'i1',
      parentId: null,
      itemCode: '01',
      itemKind: 'demand' as const,
      name: '条目1',
      quantityRaw: '1',
      quantityNum: '1',
      unit: '台',
      categoryPath: null,
      packageName: '包1',
      currentRevisionId: 'r1',
      currentRevisionNo: 1,
    },
    {
      projectItemId: 'i2',
      parentId: null,
      itemCode: '02',
      itemKind: 'demand' as const,
      name: '条目2',
      quantityRaw: '1',
      quantityNum: '1',
      unit: '台',
      categoryPath: null,
      packageName: '包1',
      currentRevisionId: 'r2',
      currentRevisionNo: 1,
    },
    {
      projectItemId: 'i3',
      parentId: null,
      itemCode: '03',
      itemKind: 'demand' as const,
      name: '条目3',
      quantityRaw: '1',
      quantityNum: '1',
      unit: '台',
      categoryPath: null,
      packageName: '包2',
      currentRevisionId: 'r3',
      currentRevisionNo: 1,
    },
  ];

  // Counterexample 1: Two distinct lines both 100万 (must sum to 200万, NOT SUM(DISTINCT) = 100万) AND overlap on i2 -> invalid combination!
  const lineA = makeLine({
    id: 'la',
    proposalVersionId: 'ver-a1',
    pricingRole: 'bundle_total',
    bundleBreakable: 'no',
    supplierItemName: 'A整套(1-2)',
    supplierLineTotalMinor: '100000000',
    itemLinks: [
      { id: 'c1', quoteLineId: 'la', projectItemId: 'i1', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' },
      { id: 'c2', quoteLineId: 'la', projectItemId: 'i2', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' },
    ],
  });
  const lineB = makeLine({
    id: 'lb',
    proposalVersionId: 'ver-b1',
    pricingRole: 'bundle_total',
    bundleBreakable: 'no',
    supplierItemName: 'B整套(2-3)',
    supplierLineTotalMinor: '100000000',
    itemLinks: [
      { id: 'c3', quoteLineId: 'lb', projectItemId: 'i2', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' },
      { id: 'c4', quoteLineId: 'lb', projectItemId: 'i3', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' },
    ],
  });

  const colA = makeCol({ invitationId: 'inv-a', supplierId: 'sa', supplierName: 'A厂', proposalId: 'pa', proposalVersionId: 'ver-a1', lines: [lineA] });
  const colB = makeCol({ invitationId: 'inv-b', supplierId: 'sb', supplierName: 'B厂', proposalId: 'pb', proposalVersionId: 'ver-b1', lines: [lineB] });

  const resOverlap = evaluateComparisonMatrix({
    scopeMode: 'custom_items',
    targetItems,
    columns: [colA, colB],
    columnMetaByVersionId: {
      'ver-a1': { scopeRevisionByItemId: {}, currentScopeItemIds: ['i1', 'i2'], appendedItemIds: [], commercialConditions: [], commercialTerms: { freight: '含', installation: '含' } },
      'ver-b1': { scopeRevisionByItemId: {}, currentScopeItemIds: ['i2', 'i3'], appendedItemIds: [], commercialConditions: [], commercialTerms: { freight: '含', installation: '含' } },
    },
    selectedLines: [{ quoteLineId: 'la' }, { quoteLineId: 'lb' }],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [],
  });

  assert.equal(resOverlap.combination.convertedTotalMinor, '200000000');
  assert.deepEqual(resOverlap.combination.duplicateDemandItemIds, ['i2']);
  assert.equal(resOverlap.combination.isCombinationValid, false);

  // Counterexample 2: Full-proposal discount cannot subsidize partial selection
  const lineA1 = makeLine({
    id: 'la1',
    proposalVersionId: 'ver-a2',
    supplierItemName: '单项1',
    supplierLineTotalMinor: '20000000',
    itemLinks: [{ id: 'x1', quoteLineId: 'la1', projectItemId: 'i1', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }],
  });
  const lineA2 = makeLine({
    id: 'la2',
    proposalVersionId: 'ver-a2',
    lineNo: 2,
    supplierItemName: '单项2',
    supplierLineTotalMinor: '80000000',
    itemLinks: [{ id: 'x2', quoteLineId: 'la2', projectItemId: 'i2', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }],
  });
  const lineDisc = makeLine({
    id: 'ldisc',
    proposalVersionId: 'ver-a2',
    lineNo: 3,
    pricingRole: 'discount',
    supplierItemName: '整单全采优惠',
    supplierLineTotalMinor: '-10000000',
    itemLinks: [],
  });

  const colADisc = makeCol({
    invitationId: 'inv-a',
    proposalId: 'pa',
    proposalVersionId: 'ver-a2',
    lines: [lineA1, lineA2, lineDisc],
  });

  const resPartialDisc = evaluateComparisonMatrix({
    scopeMode: 'custom_items',
    targetItems: targetItems.slice(0, 2),
    columns: [colADisc],
    columnMetaByVersionId: {
      'ver-a2': {
        scopeRevisionByItemId: {},
        currentScopeItemIds: ['i1', 'i2'],
        appendedItemIds: [],
        commercialConditions: [{ ruleType: 'requires_full_proposal', targetLineId: 'ldisc' }],
        commercialTerms: { freight: '含', installation: '含' },
      },
    },
    selectedLines: [{ quoteLineId: 'la1' }, { quoteLineId: 'ldisc' }],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [],
  });

  // Discount must NOT be applied when only lineA1 is selected!
  assert.equal(resPartialDisc.combination.convertedTotalMinor, '20000000');
  assert.equal(resPartialDisc.combination.isCombinationValid, false);
  assert.ok(resPartialDisc.combination.warnings.some((w) => w.code === 'COMMERCIAL_CONDITION_UNMET'));
});

test('excel parser isolates merged footer notes, respects main/sub levels with hyphenated codes, and captures extra spec columns', async () => {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('测试清单');
  ws.addRow(['项目采购设备清单']);
  ws.mergeCells('A1:G1');
  ws.addRow(['采购编号', '层级', '归属流程', '设备名称', '规格型号', '数量', '单机功率(kW)']);
  ws.addRow(['QY-A-01', '主项', '系统A', '主机甲', 'M100', '2 套', 25]);
  ws.addRow(['QY-A-01-01', '配套', '系统A', '配套件1', null, null, null]);
  ws.addRow(['QY-A-01-02', '配套', '系统A', '配套件2', 'S2', '0 台', null]);
  ws.addRow([]);
  ws.addRow(['清单说明']);
  ws.mergeCells('A7:G7');
  ws.addRow(['报价口径', '选报主项默认包含所列配套']);
  ws.mergeCells('B8:G8');

  const buf = Buffer.from(await wb.xlsx.writeBuffer());
  const parsed = await parseStandardExcelBuffer('sample.xlsx', buf, []);

  assert.equal(parsed.totalRows, 3);
  assert.equal(parsed.mainCount, 1);
  assert.equal(parsed.subCount, 2);
  assert.equal(parsed.footerNotes.length, 2);
  assert.deepEqual(parsed.capturedSpecColumns, ['规格型号', '单机功率(kW)']);
  assert.equal(parsed.rows[0].parentCode, null);
  assert.equal(parsed.rows[1].parentCode, 'QY-A-01');
  assert.equal(parsed.rows[1].quantityRaw, null);
  assert.equal(parsed.rows[2].parentCode, 'QY-A-01');
  assert.equal(parsed.rows[2].quantityRaw, '0 台');
  assert.equal(parsed.rows[2].quantityNum, '0');
});

test('excel parser recognizes 上级采购编号 before 采购编号 and blocks internal ledger workbooks', async () => {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('带上级编号清单');
  ws.addRow(['采购编号', '层级', '上级采购编号', '设备名称', '数量']);
  ws.addRow(['ABC-1', '主项', null, '主机', '1 台']);
  ws.addRow(['ABC-1-01', '配套', 'ABC-1', '电机', '1 台']);
  const parsed = await parseStandardExcelBuffer('parent.xlsx', Buffer.from(await wb.xlsx.writeBuffer()), []);
  assert.equal(parsed.errorCount, 0);
  assert.equal(parsed.rows[0].itemCode, 'ABC-1');
  assert.equal(parsed.rows[0].parentCode, null);
  assert.equal(parsed.rows[1].itemCode, 'ABC-1-01');
  assert.equal(parsed.rows[1].parentCode, 'ABC-1');

  const internalWb = new ExcelJS.Workbook();
  const internalWs = internalWb.addWorksheet('01_设备总台账');
  internalWs.addRow(['采购编号', '设备名称', '已报价厂家名单', '同厂整套最低价(元)']);
  internalWs.addRow(['ABC-1', '主机', '测试厂家', 100000]);
  const internalBuf = Buffer.from(await internalWb.xlsx.writeBuffer());
  await assert.rejects(
    () => parseStandardExcelBuffer('ledger.xlsx', internalBuf, []),
    /内部采购台账汇总列/,
  );
});

test('P0 fixes: quantity shortfall blocks validity, mixed minorUnit adds 1.00 + 1 = 2.00, pure display has no MISSING_ITEM, contextOnly excluded & extraRows preserved', () => {
  // 1) Quantity shortfall: 10 台 needed, supplier only offers 1 台 -> MUST NOT be valid!
  const item10 = {
    projectItemId: 'q10',
    parentId: 'parent-ctx',
    depth: 1,
    contextOnly: false,
    itemCode: 'EQ-10',
    itemKind: 'demand' as const,
    name: '渣浆泵',
    quantityRaw: '10 台',
    quantityNum: '10',
    unit: '台',
    categoryPath: null,
    packageName: null,
    currentRevisionId: 'rev-10',
    currentRevisionNo: 1,
  };
  const parentCtx = {
    projectItemId: 'parent-ctx',
    parentId: null,
    depth: 0,
    contextOnly: true,
    itemCode: 'SYS-01',
    itemKind: 'demand' as const,
    name: '泵送系统（父级定位）',
    quantityRaw: '1 套',
    quantityNum: '1',
    unit: '套',
    categoryPath: null,
    packageName: null,
    currentRevisionId: 'rev-p',
    currentRevisionNo: 1,
  };

  const lineShort = makeLine({
    id: 'l-short',
    proposalVersionId: 'v-short',
    supplierItemName: '渣浆泵',
    quantityRaw: '1 台',
    quantityNum: '1',
    supplierLineTotalMinor: '100',
    itemLinks: [
      {
        id: 'lk-s',
        quoteLineId: 'l-short',
        projectItemId: 'q10',
        coverageRole: 'supply_primary',
        offeredQtyRaw: '1 台',
        offeredQtyNum: '1',
        offeredUnit: '台',
      },
    ],
  });
  const extraFee = makeLine({
    id: 'l-fee',
    proposalVersionId: 'v-short',
    lineNo: 2,
    pricingRole: 'separate_fee',
    supplierItemName: '现场指导安装费',
    supplierLineTotalMinor: '50000',
    itemLinks: [],
  });

  const colShort = makeCol({
    proposalVersionId: 'v-short',
    minorUnit: 2,
    lines: [lineShort, extraFee],
  });

  // Pure display mode (selectedLines = []): status = not_evaluated, ZERO MISSING_ITEM errors, extraRows preserved!
  const pureRes = evaluateComparisonMatrix({
    scopeMode: 'selected_union',
    targetItems: [parentCtx, item10],
    columns: [colShort],
    columnMetaByVersionId: {
      'v-short': {
        scopeRevisionByItemId: { q10: 'rev-10' },
        currentScopeItemIds: ['q10'],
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
  assert.equal(pureRes.combination.status, 'not_evaluated');
  assert.equal(pureRes.combination.missingDemandItemIds.length, 0);
  assert.ok(!pureRes.combination.warnings.some((w) => w.code === 'MISSING_ITEM'));
  assert.equal(pureRes.extraRows.length, 1);
  assert.equal(pureRes.extraRows[0].supplierItemName, '现场指导安装费');

  // Selecting short-qty line: MUST fail with PARTIAL_OR_QTY_MISMATCH (and parentCtx must NOT appear as missing!)
  const shortRes = evaluateComparisonMatrix({
    scopeMode: 'selected_union',
    targetItems: [parentCtx, item10],
    columns: [colShort],
    columnMetaByVersionId: {
      'v-short': {
        scopeRevisionByItemId: { q10: 'rev-10' },
        currentScopeItemIds: ['q10'],
        appendedItemIds: [],
        commercialConditions: [],
        commercialTerms: { freight: '含', installation: '含' },
      },
    },
    selectedLines: [{ quoteLineId: 'l-short' }],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [],
  });
  assert.equal(shortRes.combination.isCombinationValid, false);
  assert.equal(shortRes.combination.status, 'invalid');
  assert.deepEqual(shortRes.combination.missingDemandItemIds, []);
  assert.ok(shortRes.combination.warnings.some((w) => w.code === 'PARTIAL_OR_QTY_MISMATCH'));

  // 2) Mixed minorUnit same currency: 1.00 CNY (100, minorUnit=2) + 1 CNY (1, minorUnit=0) = 200 (2.00 CNY), NEVER 101!
  const itemA = { ...item10, projectItemId: 'ia', parentId: null, quantityRaw: '1', quantityNum: '1' };
  const itemB = { ...item10, projectItemId: 'ib', parentId: null, itemCode: 'EQ-11', quantityRaw: '1', quantityNum: '1' };
  const lMinor2 = makeLine({
    id: 'lm2',
    proposalVersionId: 'vm2',
    supplierLineTotalMinor: '100',
    itemLinks: [{ id: 'k1', quoteLineId: 'lm2', projectItemId: 'ia', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }],
  });
  const lMinor0 = makeLine({
    id: 'lm0',
    proposalVersionId: 'vm0',
    supplierLineTotalMinor: '1',
    itemLinks: [{ id: 'k2', quoteLineId: 'lm0', projectItemId: 'ib', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }],
  });
  const colM2 = makeCol({ invitationId: 'i-m2', proposalId: 'p-m2', proposalVersionId: 'vm2', currency: 'CNY', minorUnit: 2, lines: [lMinor2] });
  const colM0 = makeCol({ invitationId: 'i-m0', proposalId: 'p-m0', proposalVersionId: 'vm0', currency: 'CNY', minorUnit: 0, lines: [lMinor0] });

  const sumRes = evaluateComparisonMatrix({
    scopeMode: 'selected_union',
    targetItems: [itemA, itemB],
    columns: [colM2, colM0],
    columnMetaByVersionId: {
      vm2: { scopeRevisionByItemId: { ia: 'rev-10' }, currentScopeItemIds: ['ia'], appendedItemIds: [], commercialConditions: [], commercialTerms: { freight: '含', installation: '含' } },
      vm0: { scopeRevisionByItemId: { ib: 'rev-10' }, currentScopeItemIds: ['ib'], appendedItemIds: [], commercialConditions: [], commercialTerms: { freight: '含', installation: '含' } },
    },
    selectedLines: [{ quoteLineId: 'lm2' }, { quoteLineId: 'lm0' }],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [],
  });
  assert.equal(sumRes.combination.isCombinationValid, true);
  assert.equal(sumRes.combination.convertedTotalMinor, '200');
  assert.equal(sumRes.combination.totalsByCurrency[0].totalMinor, '200');
  assert.equal(sumRes.combination.totalsByCurrency[0].minorUnit, 2);
});

test('Excel deep cleaning: deduplicates unit, extracts modelSpec, normalizes symbols, strips .0, skips repeated headers & flags duplicates', async () => {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('选厂设备清单');
  ws.addRow(['采购编号', '层级', '归属流程', '设备名称', '规格型号', '数量', '单位']);
  ws.addRow(['  QY-MFXK-201  ', '主项', '磨矿车间', ' 溢流型球磨机 ', 'Φ2700*4500', '1 台', '台']);
  ws.addRow(['QY-MFXK-202', '主项', '磨矿车间', '水力旋流器', 'FX350-GX', '2.0', '台']);
  // Repeated mid-table header row (must be skipped cleanly!)
  ws.addRow(['采购编号', '层级', '归属流程', '设备名称', '规格型号', '数量', '单位']);
  ws.addRow(['QY-MFXK-203', '主项', '磨矿车间', '浮选机', 'XCF-16', '4', '槽']);

  const buf = Buffer.from(await wb.xlsx.writeBuffer());
  const parsed = await parseStandardExcelBuffer('dirty.xlsx', buf, ['QY-MFXK-203']);

  assert.equal(parsed.totalRows, 3);
  assert.equal(parsed.newCount, 2);
  assert.equal(parsed.duplicateCount, 1);
  assert.equal(parsed.rows[0].itemCode, 'QY-MFXK-201');
  assert.equal(parsed.rows[0].name, '溢流型球磨机');
  assert.equal(parsed.rows[0].modelSpec, 'φ2700×4500');
  assert.equal(parsed.rows[0].quantityRaw, '1');
  assert.equal(parsed.rows[0].unit, '台');
  assert.equal(parsed.rows[1].quantityRaw, '2');
  assert.equal(parsed.rows[2].isDuplicate, true);
  assert.ok((parsed.cleanedCount ?? 0) >= 2);
  assert.ok((parsed.cleaningHighlights?.length ?? 0) > 0);
});

test('Comparison engine: separate_fee never triggers false DUPLICATE_COVERAGE, mandatory fee blocks if omitted, per-item comparison includes mandatory charges', () => {
  const itemHost = {
    projectItemId: 'host-1',
    parentId: null,
    depth: 0,
    contextOnly: false,
    itemCode: 'QY-221',
    itemKind: 'demand' as const,
    name: '搅拌磨',
    modelSpec: 'JM-500',
    quantityRaw: '1',
    quantityNum: '1',
    unit: '台',
    categoryPath: null,
    packageName: null,
    currentRevisionId: 'r-h1',
    currentRevisionNo: 1,
  };
  const itemOnlyB = {
    projectItemId: 'extra-2',
    parentId: null,
    depth: 0,
    contextOnly: false,
    itemCode: 'QY-222',
    itemKind: 'demand' as const,
    name: '给料泵',
    modelSpec: '100ZJ',
    quantityRaw: '1',
    quantityNum: '1',
    unit: '台',
    categoryPath: null,
    packageName: null,
    currentRevisionId: 'r-h2',
    currentRevisionNo: 1,
  };

  // Vendor A: Host 158万 + mandatory separate installation fee 14.22万 (both linked to host-1!)
  const aHost = makeLine({
    id: 'a-host',
    proposalVersionId: 'ver-a',
    lineNo: 1,
    pricingRole: 'single_item',
    supplierItemName: '搅拌磨主机',
    supplierLineTotalMinor: '158000000',
    itemLinks: [
      { id: 'lk1', quoteLineId: 'a-host', projectItemId: 'host-1', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' },
    ],
  });
  const aInstall = makeLine({
    id: 'a-install',
    proposalVersionId: 'ver-a',
    lineNo: 2,
    pricingRole: 'separate_fee',
    feeBindingMode: 'mandatory',
    requiredWithQuoteLineId: 'a-host',
    supplierItemName: '安装调试指导费',
    supplierLineTotalMinor: '14220000',
    itemLinks: [
      { id: 'lk2', quoteLineId: 'a-install', projectItemId: 'host-1', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '项' },
    ],
  });

  // Vendor B: Host 165万 + extra pump 10万
  const bHost = makeLine({
    id: 'b-host',
    proposalVersionId: 'ver-b',
    lineNo: 1,
    pricingRole: 'single_item',
    supplierItemName: '搅拌磨主机',
    supplierLineTotalMinor: '165000000',
    itemLinks: [
      { id: 'lk3', quoteLineId: 'b-host', projectItemId: 'host-1', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' },
    ],
  });
  const bPump = makeLine({
    id: 'b-pump',
    proposalVersionId: 'ver-b',
    lineNo: 2,
    pricingRole: 'single_item',
    supplierItemName: '给料泵',
    supplierLineTotalMinor: '10000000',
    itemLinks: [
      { id: 'lk4', quoteLineId: 'b-pump', projectItemId: 'extra-2', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' },
    ],
  });

  const colA = makeCol({ invitationId: 'inv-a', supplierId: 'sa', supplierName: '天衡', proposalId: 'pa', proposalVersionId: 'ver-a', lines: [aHost, aInstall] });
  const colB = makeCol({ invitationId: 'inv-b', supplierId: 'sb', supplierName: '示范重机乙', proposalId: 'pb', proposalVersionId: 'ver-b', lines: [bHost, bPump] });
  const meta = {
    'ver-a': { scopeRevisionByItemId: { 'host-1': 'r-h1' }, currentScopeItemIds: ['host-1'], appendedItemIds: [], commercialConditions: [], commercialTerms: { freight: '含', installation: '另计' } },
    'ver-b': { scopeRevisionByItemId: { 'host-1': 'r-h1', 'extra-2': 'r-h2' }, currentScopeItemIds: ['host-1', 'extra-2'], appendedItemIds: [], commercialConditions: [], commercialTerms: { freight: '含', installation: '含' } },
  };

  // Case 1: Select a-host + b-pump WITHOUT mandatory a-install -> MUST block with MISSING_MANDATORY_FEE!
  const missingFeeRes = evaluateComparisonMatrix({
    scopeMode: 'selected_union',
    targetItems: [itemHost, itemOnlyB],
    columns: [colA, colB],
    columnMetaByVersionId: meta,
    selectedLines: [{ quoteLineId: 'a-host' }, { quoteLineId: 'b-pump' }],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [],
  });
  assert.equal(missingFeeRes.combination.isCombinationValid, false);
  assert.ok(missingFeeRes.combination.warnings.some((w) => w.code === 'MISSING_MANDATORY_FEE'));

  // Check cell.lines has BOTH lines, lowestVersionIds highlights ver-b (165万 all-in < 158万+14.22万必配=172.22万!), including mandatory fees.
  const hostCellA = missingFeeRes.targetItems[0].cellsByVersionId['ver-a'];
  assert.equal(hostCellA.lines?.length, 2);
  assert.deepEqual(missingFeeRes.targetItems[0].lowestVersionIds, ['ver-b']);
  assert.equal(hostCellA.comparableMinor, '172220000');
  assert.equal(hostCellA.lines?.find(line => line.quoteLineId === 'a-host')?.groupTotalMinor, '172220000');
  assert.equal(missingFeeRes.targetItems[0].cellsByVersionId['ver-b'].comparableMinor, '165000000');

  // Case 2: Select a-host + a-install + b-pump -> NO false DUPLICATE_COVERAGE, combination VALID, total = 158 + 14.22 + 10 = 182.22万!
  const validWithFeeRes = evaluateComparisonMatrix({
    scopeMode: 'selected_union',
    targetItems: [itemHost, itemOnlyB],
    columns: [colA, colB],
    columnMetaByVersionId: meta,
    selectedLines: [{ quoteLineId: 'a-host' }, { quoteLineId: 'a-install' }, { quoteLineId: 'b-pump' }],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [],
  });
  assert.equal(validWithFeeRes.combination.isCombinationValid, true);
  assert.deepEqual(validWithFeeRes.combination.duplicateDemandItemIds, []);
  assert.equal(validWithFeeRes.combination.convertedTotalMinor, '182220000');
});

test('per-item comparison blocks cross-currency lowest without rate, ranks accurately with rate, and excludes major_deviation', () => {
  const item1 = {
    projectItemId: 'it-1',
    parentId: null,
    itemCode: 'EQ-01',
    itemKind: 'demand' as const,
    name: '核心主机',
    quantityRaw: '1 台',
    quantityNum: '1',
    unit: '台',
    categoryPath: null,
    packageName: null,
    currentRevisionId: 'rev-1',
    currentRevisionNo: 1,
  };
  const item2 = {
    projectItemId: 'it-2',
    parentId: null,
    itemCode: 'EQ-02',
    itemKind: 'demand' as const,
    name: '低配偏离辅机',
    quantityRaw: '1 台',
    quantityNum: '1',
    unit: '台',
    categoryPath: null,
    packageName: null,
    currentRevisionId: 'rev-2',
    currentRevisionNo: 1,
  };

  // A 厂报 20,000 USD（约 144,000 CNY），B 厂报 130,000 CNY；第 2 项 B 厂有 major_deviation 不能参评！
  const colUsd = makeCol({
    invitationId: 'inv-usd',
    supplierId: 'sup-usd',
    supplierName: '进口厂',
    proposalId: 'prop-usd',
    proposalVersionId: 'ver-usd',
    currency: 'USD',
    minorUnit: 2,
    lines: [
      makeLine({
        id: 'usd-1',
        proposalVersionId: 'ver-usd',
        lineNo: 1,
        supplierLineTotalMinor: '2000000', // 20,000 USD
        itemLinks: [{ id: 'u1', quoteLineId: 'usd-1', projectItemId: 'it-1', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }],
      }),
      makeLine({
        id: 'usd-2',
        proposalVersionId: 'ver-usd',
        lineNo: 2,
        supplierLineTotalMinor: '500000', // 5,000 USD
        itemLinks: [{ id: 'u2', quoteLineId: 'usd-2', projectItemId: 'it-2', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }],
      }),
    ],
  });
  const colCny = makeCol({
    invitationId: 'inv-cny',
    supplierId: 'sup-cny',
    supplierName: '国产厂',
    proposalId: 'prop-cny',
    proposalVersionId: 'ver-cny',
    currency: 'CNY',
    minorUnit: 2,
    lines: [
      makeLine({
        id: 'cny-1',
        proposalVersionId: 'ver-cny',
        lineNo: 1,
        supplierLineTotalMinor: '13000000', // 130,000 CNY
        itemLinks: [{ id: 'c1', quoteLineId: 'cny-1', projectItemId: 'it-1', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }],
      }),
      makeLine({
        id: 'cny-2',
        proposalVersionId: 'ver-cny',
        lineNo: 2,
        deviationLevel: 'major_deviation',
        supplierLineTotalMinor: '1000000', // 10,000 CNY（重大偏离）
        itemLinks: [{ id: 'c2', quoteLineId: 'cny-2', projectItemId: 'it-2', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }],
      }),
    ],
  });
  const meta = {
    'ver-usd': { scopeRevisionByItemId: { 'it-1': 'rev-1', 'it-2': 'rev-2' }, currentScopeItemIds: ['it-1', 'it-2'], appendedItemIds: [], commercialConditions: [], commercialTerms: {} },
    'ver-cny': { scopeRevisionByItemId: { 'it-1': 'rev-1', 'it-2': 'rev-2' }, currentScopeItemIds: ['it-1', 'it-2'], appendedItemIds: [], commercialConditions: [], commercialTerms: {} },
  };

  // Case A: 无汇率 -> 不得把 20,000 USD 误标成比 130,000 CNY 更低！且 item2 被 major_deviation 排除
  const noRateRes = evaluateComparisonMatrix({
    scopeMode: 'selected_union',
    targetItems: [item1, item2],
    columns: [colUsd, colCny],
    columnMetaByVersionId: meta,
    selectedLines: [],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [],
  });
  assert.equal(noRateRes.targetItems[0].lowestVersionIds, undefined);

  // Case B: 填汇率 1 USD = 7.2 CNY -> 20,000 USD = 144,000 CNY > 130,000 CNY，国产厂正确标为单项最低！
  // v2.5：item2 虽有重大偏差但价格有效，同样参加排名并以红牌与定标阻断提示
  const withRateRes = evaluateComparisonMatrix({
    scopeMode: 'selected_union',
    targetItems: [item1, item2],
    columns: [colUsd, colCny],
    columnMetaByVersionId: meta,
    selectedLines: [],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [{ fromCurrency: 'USD', toCurrency: 'CNY', rate: '7.2', rateDate: '2026-12-09' }],
  });
  assert.deepEqual(withRateRes.targetItems[0].lowestVersionIds, ['ver-cny']);
  assert.deepEqual(withRateRes.targetItems[1].lowestVersionIds, ['ver-cny']);
  assert.ok(
    withRateRes.targetItems[1].cellsByVersionId['ver-cny'].riskFlags?.some(
      (f) => f.code === 'LINE_MAJOR_DEVIATION' && f.severity === 'red',
    ),
  );
  assert.ok(withRateRes.targetItems[1].cellsByVersionId['ver-cny'].awardBlockers?.includes('已记录偏差'));
  assert.equal(withRateRes.columns[0].coverTotalMinor, colUsd.coverTotalMinor);
});

test('10) 前后端金额取整严格一致（Half-away-from-zero）：1.239 -> 124 分，绝不截断为 123', () => {
  const cases: Array<[string, number, string]> = [
    ['1.239', 2, '124'],
    ['1.235', 2, '124'],
    ['1.234', 2, '123'],
    ['-1.235', 2, '-124'],
    ['1000000.50', 2, '100000050'],
    ['1.6', 0, '2'],
    ['1.4', 0, '1'],
    ['0.005', 2, '1'],
  ];
  for (const [raw, unit, expected] of cases) {
    const fe: string | null = decimalToMinorString(raw, unit);
    const be: bigint | null = decimalToMinorBigInt(raw, unit);
    assert.equal(fe, expected, `frontend decimalToMinorString(${raw}, ${unit})`);
    assert.equal(be?.toString(), expected, `backend decimalToMinorBigInt(${raw}, ${unit})`);
    assert.equal(fe, be?.toString(), `parity mismatch for ${raw}`);
  }
  // 前端额外支持货币符号与空白清洗
  assert.equal(decimalToMinorString('¥12,345.678', 2), '1234568');
  assert.equal(decimalToMinorString('', 2), null);
  assert.equal(QUOTE_PRICING_ROLES.includes('included_in_line'), true);
  assert.equal(QUOTE_PRICING_ROLES.includes('info_breakdown'), true);
});

test('11) M 样式 Excel 导出严格对齐四小列（品牌型号/数量/单价/合价）、石墨灰表头、技术底行与精确公式', async () => {
  const item1 = {
    projectItemId: 'it-m1',
    parentId: null,
    depth: 0,
    itemCode: 'QY-PSYX-ZDJ-101',
    itemKind: 'demand' as const,
    name: '振动给料机',
    modelSpec: 'HPF1040',
    quantityRaw: '2',
    quantityNum: '2',
    unit: '台',
    categoryPath: '破碎筛分及智能抛废',
    packageName: '破碎筛分包',
    currentRevisionId: 'rev-m1',
    currentRevisionNo: 1,
  };
  const colA = makeCol({
    invitationId: 'inv-a',
    supplierId: 'sup-a',
    supplierName: '东海重工',
    proposalId: 'prop-a',
    proposalVersionId: 'ver-a',
    roundNo: 1,
    supplierVersionNo: 2,
    entryRevision: 2,
    currency: 'CNY',
    minorUnit: 2,
    taxMode: 'tax_included',
    taxRate: '0.13',
    lines: [
      makeLine({
        id: 'ln-a1',
        proposalVersionId: 'ver-a',
        lineNo: 1,
        supplierItemName: '东海重工 GZG1150 棒条振动给料机',
        supplierSpecText: 'GZG1150',
        quantityRaw: '2',
        quantityNum: '2',
        unit: '台',
        unitPriceDecimal: '70000',
        supplierLineTotalMinor: '14000000',
        techNote: '变频电机 22kW，SKF 轴承',
        deviationNote: '电机品牌待澄清',
        sourcePageRef: '报价单P3',
        itemLinks: [
          {
            id: 'lk-a1',
            quoteLineId: 'ln-a1',
            projectItemId: 'it-m1',
            coverageRole: 'supply_primary',
            offeredQtyRaw: '2',
            offeredQtyNum: '2',
            offeredUnit: '台',
          },
        ],
      }),
    ],
  });
  const colB = makeCol({
    invitationId: 'inv-b',
    supplierId: 'sup-b',
    supplierName: '华辰重工',
    proposalId: 'prop-b',
    proposalVersionId: 'ver-b',
    currency: 'CNY',
    minorUnit: 2,
    taxMode: 'tax_included',
    taxRate: '0.13',
    lines: [
      makeLine({
        id: 'ln-b1',
        proposalVersionId: 'ver-b',
        lineNo: 1,
        supplierItemName: '华辰重工 ZSW380×96',
        supplierSpecText: 'ZSW380×96',
        quantityRaw: '2',
        quantityNum: '2',
        unit: '台',
        unitPriceDecimal: '42750',
        supplierLineTotalMinor: '8550000',
        techNote: '含变频控制柜',
        itemLinks: [
          {
            id: 'lk-b1',
            quoteLineId: 'ln-b1',
            projectItemId: 'it-m1',
            coverageRole: 'supply_primary',
            offeredQtyRaw: '2',
            offeredQtyNum: '2',
            offeredUnit: '台',
          },
        ],
      }),
    ],
  });

  const matrix = evaluateComparisonMatrix({
    scopeMode: 'selected_union',
    targetItems: [item1],
    columns: [colA, colB],
    columnMetaByVersionId: {
      'ver-a': {
        scopeRevisionByItemId: { 'it-m1': 'rev-m1' },
        currentScopeItemIds: ['it-m1'],
        appendedItemIds: [],
        commercialConditions: [],
        commercialTerms: { freight: '含运费至现场', paymentTerms: '30/60/10' },
      },
      'ver-b': {
        scopeRevisionByItemId: { 'it-m1': 'rev-m1' },
        currentScopeItemIds: ['it-m1'],
        appendedItemIds: [],
        commercialConditions: [],
        commercialTerms: { freight: '不含运费', paymentTerms: '30/65/5' },
      },
    },
    selectedLines: [],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [],
  });

  // 1) cell line summary carries techNote / deviationNote / sourcePageRef
  const cellLineA = matrix.targetItems[0].cellsByVersionId['ver-a'].lines?.[0];
  assert.equal(cellLineA?.techNote, '变频电机 22kW，SKF 轴承');
  assert.equal(cellLineA?.deviationNote, '电机品牌待澄清');
  assert.equal(cellLineA?.sourcePageRef, '报价单P3');

  // 2) Render M-style Excel and verify structure, colors & formulas
  const buf: Buffer = await renderComparisonWorkbook('清源矿业_破碎筛分_并排比价表', matrix, {
    isLive: true,
  });
  const wb: ExcelJS.Workbook = new ExcelJS.Workbook();
  await wb.xlsx.load(buf as unknown as ArrayBuffer);
  assert.equal(wb.worksheets.length, 2);
  const ws = wb.getWorksheet('并排比价表');
  assert.ok(ws, 'Sheet 1 并排比价表 must exist');
  assert.match(ws.getCell(3, 3).text, /R1·v2 · 录入更正 #2/);
  assert.equal(wb.getWorksheet('报价明细台账')?.getCell(2, 4).text, 'v2 · 录入更正 #2');
  assert.equal(ws.getCell(3, 1).value, '我方清单基准');
  assert.equal((ws.getCell(3, 1).fill as ExcelJS.FillPattern).fgColor?.argb, 'FF595959');
  assert.equal(ws.getCell(4, 3).value, '厂家品牌型号');
  assert.equal(ws.getCell(4, 4).value, '数量');
  assert.equal(ws.getCell(4, 5).value, '含税单价(元)');
  assert.equal(ws.getCell(4, 6).value, '含税合价(元)');
  // Row 5 price row formula for Vendor A (2 * 70000 = 140000)
  const totA = ws.getCell(5, 6).value as { formula?: string; result?: number };
  assert.equal(totA.formula, 'ROUND(D5*E5,2)');
  assert.equal(totA.result, 140000);
  // Row 6 tech summary row (#F8F8F8)
  assert.ok(String(ws.getCell(6, 3).value).includes('SKF 轴承'));
  assert.ok(String(ws.getCell(6, 3).value).includes('报价单P3'));
  // The supplier's stated total must survive even when the visible row adds up differently.
  assert.equal(ws.getCell(7, 1).value, '整单报价');
  assert.equal(ws.getCell(7, 6).value, Number(colA.coverTotalMinor) / 100);
  assert.equal(ws.getCell(7, 6).formula, undefined);
  assert.equal(ws.getCell(7, 6).border?.bottom?.style, 'double');
});

const pump = {
  projectItemId: 'pump', itemCode: 'P1', itemKind: 'demand' as const,
  parentId: null, name: '泵', quantityRaw: '2', quantityNum: '2', unit: '台',
  categoryPath: null, packageName: null, currentRevisionId: 'r1', currentRevisionNo: 1,
};
const pumpColumn = (id: string, amount: string): ComparisonColumnView => makeCol({
  invitationId: id, supplierId: id, supplierName: id, proposalId: id, proposalVersionId: id,
  latestAvailableVersionId: id, basedOnScopeCorrespondenceId: 'scope',
  lines: [makeLine({
    id, proposalVersionId: id, quantityNum: '2', quantityRaw: '2', supplierLineTotalMinor: amount,
    itemLinks: [{ id, quoteLineId: id, projectItemId: 'pump', coverageRole: 'supply_primary',
      offeredQtyRaw: '2', offeredQtyNum: '2', offeredUnit: '台' }],
  })],
});
const comparePumps = (a: ComparisonColumnView, third = false) => {
  const meta = { scopeRevisionByItemId: { pump: 'r1' }, currentScopeItemIds: ['pump'],
    appendedItemIds: [], commercialConditions: [], commercialTerms: { freight: '含', installation: '含' } };
  return evaluateComparisonMatrix({
    scopeMode: 'selected_union', targetItems: [pump],
    columns: [a, pumpColumn('B', '16000000'), ...(third ? [pumpColumn('C', '17000000')] : [])],
    columnMetaByVersionId: { A: meta, B: meta, C: meta }, selectedLines: [{ quoteLineId: 'A' }],
    comparisonCurrency: 'CNY', minorUnit: 2, exchangeRates: [],
  });
};

test('v2.5 价格排名与组合解耦：客观无法折算单价退出排名，缺协议/偏差/过期照常排名并挂风险牌且阻断组合', () => {
  const normal = comparePumps(pumpColumn('A', '10000000'));
  assert.equal(normal.combination.isCombinationValid, true);
  assert.deepEqual(normal.targetItems[0].lowestVersionIds, ['A']);
  assert.equal(normal.targetItems[0].cellsByVersionId.A.rank, 1);
  assert.equal(normal.targetItems[0].cellsByVersionId.B.rank, 2);

  // 1) 客观不可算单价/非当前有效 -> 退出价格排名，且组合不成立
  const objectiveExclusionCases: Record<string, (col: ComparisonColumnView, line: QuoteLineDto) => void> = {
    少报: (_, l) => { l.itemLinks[0].offeredQtyNum = '1'; },
    行数量不符: (_, l) => { l.quantityNum = '3'; },
    数量为零: (_, l) => { l.itemLinks[0].offeredQtyNum = '0'; },
    无数量: (_, l) => { l.quantityNum = null; l.itemLinks[0].offeredQtyNum = null; },
    单位不符: (_, l) => { l.unit = '套'; },
    无单位: (_, l) => { l.unit = null; l.itemLinks[0].offeredUnit = null; },
    仅报部件: (_, l) => { l.itemLinks[0].coverageRole = 'partial_component'; },
    旧版本: (c) => { c.hasNewerVersion = true; },
    未明确免费却填零: (_, l) => { l.supplierLineTotalMinor = '0'; },
    算价差异: (_, l) => { l.hasLineCalcDiff = true; },
  };
  for (const [name, change] of Object.entries(objectiveExclusionCases)) {
    const a = pumpColumn('A', '10000000');
    change(a, a.lines[0]);
    const result = comparePumps(a);
    assert.ok(result.targetItems[0].cellsByVersionId.A.priceExclusionReason, name);
    assert.ok(result.targetItems[0].cellsByVersionId.A.exclusionReason, name);
    assert.equal(result.targetItems[0].lowestVersionIds, undefined, name);
    assert.equal(result.combination.isCombinationValid, false, name);
    assert.deepEqual(comparePumps(a, true).targetItems[0].lowestVersionIds, ['B'], name);
  }

  // 2) 缺协议/缺报价原件/过期/技术评审问题/偏差/待澄清 -> v2.5 照常参与价格排名 + 醒目风险牌 + 组合仍阻断
  const riskFlagCases: Record<string, (col: ComparisonColumnView, line: QuoteLineDto) => void> = {
    缺协议: (c) => { c.completeness = deriveCompletenessFromPurposes([['quote']]); },
    缺报价原件: (c) => { c.completeness = deriveCompletenessFromPurposes([['tech_agreement']]); },
    过期: (c) => { c.isExpired = true; },
    技术拒绝: (c) => { c.latestTechVerdict = 'rejected'; },
    待澄清: (_, l) => { l.deviationLevel = 'pending_clarify'; },
    重大偏离: (_, l) => { l.deviationLevel = 'major_deviation'; },
  };
  for (const [name, change] of Object.entries(riskFlagCases)) {
    const a = pumpColumn('A', '10000000');
    change(a, a.lines[0]);
    const result = comparePumps(a);
    const cellA = result.targetItems[0].cellsByVersionId.A;
    assert.equal(cellA.priceExclusionReason, undefined, name);
    assert.equal(cellA.rankAmountMinor, '10000000', name);
    assert.equal(cellA.rank, 1, name);
    assert.deepEqual(result.targetItems[0].lowestVersionIds, ['A'], name);
    assert.ok((cellA.riskFlags?.length ?? 0) > 0, `${name} 必须输出风险牌`);
    assert.ok((cellA.awardBlockers?.length ?? 0) > 0, `${name} 必须输出独立定标阻断`);
    assert.equal(result.combination.isCombinationValid, false, `${name} 不得通过组合校验`);
  }
});

test('没有单独挂设备的必配费按关联主机计一次，缺价时拒绝参评', () => {
  const a = pumpColumn('A', '10000000');
  const fee = makeLine({ id: 'fee', proposalVersionId: 'A', pricingRole: 'separate_fee',
    feeBindingMode: 'mandatory', requiredWithQuoteLineId: 'A', itemLinks: [], supplierLineTotalMinor: '7000000' });
  a.lines.push(fee);
  const result = comparePumps(a);
  assert.deepEqual(result.targetItems[0].lowestVersionIds, ['B']);
  assert.equal(result.targetItems[0].cellsByVersionId.A.comparableMinor, '17000000');
  assert.equal(result.combination.isCombinationValid, true);
  assert.equal(result.combination.convertedTotalMinor,'17000000');
  assert.deepEqual(result.combination.selectedLineIds,['A','fee']);
  fee.supplierLineTotalMinor = null;
  assert.equal(comparePumps(a).combination.isCombinationValid,false);
  assert.equal(comparePumps(a).targetItems[0].lowestVersionIds, undefined);
});

test('缺少下级必配件或需求已经修订，主机退出最低价', () => {
  const a = pumpColumn('A', '10000000');
  const b = pumpColumn('B', '16000000');
  const meta = { scopeRevisionByItemId: { pump: 'r1', motor: 'r1', drive: 'r1' },
    currentScopeItemIds: ['pump', 'motor', 'drive'], appendedItemIds: [], commercialConditions: [], commercialTerms: {} };
  const motor = { ...pump, parentId: 'pump', projectItemId: 'motor', itemCode: 'M' };
  const drive = { ...pump, parentId: 'motor', projectItemId: 'drive', itemCode: 'D' };
  for (const v of [a, b]) {
    for (const id of ['motor', 'drive']) {
      const line = structuredClone(v.lines[0]);
      line.id += id;
      line.itemLinks[0].projectItemId = id;
      line.itemLinks[0].quoteLineId = line.id;
      v.lines.push(line);
    }
  }
  const evaluate = () => evaluateComparisonMatrix({
    scopeMode: 'selected_union', targetItems: [pump, motor, drive], columns: [a, b],
    columnMetaByVersionId: { A: meta, B: meta }, selectedLines: [], comparisonCurrency: 'CNY',
    minorUnit: 2, exchangeRates: [],
  });
  assert.deepEqual(evaluate().targetItems[0].lowestVersionIds, ['A']);
  meta.scopeRevisionByItemId.drive = 'obsolete';
  const obsoleteRes = evaluate();
  assert.deepEqual(obsoleteRes.targetItems[0].lowestVersionIds, ['A']);
  assert.ok(
    obsoleteRes.targetItems[0].cellsByVersionId.A.riskFlags?.some(
      (f) => f.code === 'REQUIRED_CHILD_PENDING',
    ),
  );
  meta.scopeRevisionByItemId.drive = 'r1';
  a.lines.pop();
  assert.match(evaluate().targetItems[0].cellsByVersionId.A.missingRequiredChildNote ?? '', /必配项/);
});

test('主机单价不与含电机的整机价混排，两家都含电机时可以比价且不重复计价', () => {
  const a = pumpColumn('A', '10000000');
  const b = pumpColumn('B', '16000000');
  const motor = { ...pump, parentId: 'pump', projectItemId: 'motor', itemCode: 'M' };
  const meta = { scopeRevisionByItemId: { pump: 'r1', motor: 'r1' }, currentScopeItemIds: ['pump', 'motor'],
    appendedItemIds: [], commercialConditions: [], commercialTerms: {} };
  for (const col of [a, b]) {
    const line = structuredClone(col.lines[0]);
    line.id += '-motor';
    line.itemLinks[0].projectItemId = 'motor';
    line.itemLinks[0].quoteLineId = line.id;
    col.lines.push(line);
  }
  const includeMotor = (col: ComparisonColumnView) => {
    const line = col.lines[1];
    line.pricingRole = 'included_in_line';
    line.includedInQuoteLineId = col.lines[0].id;
    line.itemLinks[0].coverageRole = 'supply_included';
    line.supplierLineTotalMinor = null;
  };
  const evaluate = () => evaluateComparisonMatrix({
    scopeMode: 'selected_union', targetItems: [pump, motor], columns: [a, b],
    columnMetaByVersionId: { A: meta, B: meta }, selectedLines: [], comparisonCurrency: 'CNY',
    minorUnit: 2, exchangeRates: [],
  });
  includeMotor(b);
  const mixed = evaluate();
  assert.deepEqual(mixed.targetItems[0].lowestVersionIds, ['A']);
  assert.ok(
    mixed.targetItems[0].cellsByVersionId.A.riskFlags?.some((f) => f.code === 'SCOPE_MISMATCH'),
    'v2.5 含配套范围不同照常排名并挂醒目 SCOPE_MISMATCH 风险牌',
  );
  includeMotor(a);
  const same = evaluate();
  assert.deepEqual(same.targetItems[0].lowestVersionIds, ['A']);
  assert.equal(same.targetItems[0].cellsByVersionId.A.comparableMinor, '10000000');
  assert.equal(Boolean(same.targetItems[0].cellsByVersionId.A.riskFlags?.some((f) => f.code === 'SCOPE_MISMATCH')), false);
});

test('缺数量的低报价在 Excel 标明原因，原始金额保留且没有最低标签', async () => {
  const a = pumpColumn('A', '10000000');
  a.lines[0].itemLinks[0].offeredQtyNum = '1';
  const matrix = comparePumps(a);
  const output = await renderComparisonWorkbook('单项核验', matrix, { isLive: true });
  const book = new ExcelJS.Workbook();
  await book.xlsx.load(output as unknown as ArrayBuffer);
  const content = JSON.stringify(book.worksheets[0].getSheetValues());
  assert.match(content, /数量缺失或不符 · 暂不评最低价/);
  assert.doesNotMatch(content, /\[最低\]|\[共同最低\]/);
  assert.match(content, /100000/);
});

test('自选设备导出只含选中设备，跨范围的整套报价不算作单台合计', async () => {
  const a = pumpColumn('A', '10000000');
  const other = { ...a.lines[0].itemLinks[0], id: 'fan-link', projectItemId: 'fan' };
  a.lines.push({ ...a.lines[0], id: 'fan-line', supplierItemName: '本次未选风机',
    itemLinks: [{ ...other, quoteLineId: 'fan-line' }] });
  const matrix = comparePumps(a);
  matrix.scopeMode = 'custom_items';
  assert.equal(originalQuote(matrix.columns[0]).amount, a.coverTotalMinor);
  const book = new ExcelJS.Workbook();
  const exportData = await renderComparisonWorkbook('选中设备', matrix, { isLive: true });
  await book.xlsx.load(exportData as unknown as ArrayBuffer);
  const ledger = book.getWorksheet('报价明细台账')!;
  assert.equal(ledger.rowCount, 3);
  assert.doesNotMatch(JSON.stringify(ledger.getSheetValues()), /本次未选风机/);
  a.lines[0].pricingRole='bundle_total';
  a.lines[0].itemLinks.push(other);
  assert.equal(comparePumps(a).targetItems[0].cellsByVersionId.A.comparableMinor, undefined);
});

test('并集保留只关联未供设备的费用，不能据此增加设备覆盖', () => {
  const line = makeLine({id:'fee', proposalVersionId:'v', pricingRole:'separate_fee',
    supplierLineTotalMinor:'3500', itemLinks:[{id:'lk', quoteLineId:'fee', projectItemId:'x',
      coverageRole:'info_reference',offeredQtyNum:null,offeredQtyRaw:null,offeredUnit:null}]});
  const result = evaluateComparisonMatrix({
    scopeMode:'selected_union', targetItems:[], columns:[makeCol({ proposalVersionId:'v',lines:[line] })],
    columnMetaByVersionId:{}, selectedLines:[],comparisonCurrency:'CNY',minorUnit:2,exchangeRates:[]
  });
  assert.equal(result.extraRows[0].amountMinor,'3500');
  assert.equal(result.targetItems.length,0);
  assert.equal(originalQuote(result.columns[0]).amount, result.columns[0].coverTotalMinor);
});

test('原单报五项，关联四项或只筛选一项时，网页和 Excel 都保留五项原价', async () => {
  const col = pumpColumn('A', '17000');
  col.coverTotalMinor = '55000';
  col.computedLinesTotalMinor = '55000';
  for (const [i, price] of ['12000','11000','10000','5000'].entries()) {
    col.lines.push(makeLine({
      id: 'line' + i, proposalVersionId: 'A', lineNo: i + 2,
      pricingRole: i === 3 ? 'separate_fee' : 'single_item',
      supplierItemName: '报价明细' + i, supplierLineTotalMinor: price,
      itemLinks: i === 3 ? [] : [{ ...col.lines[0].itemLinks[0], quoteLineId: 'line' + i, projectItemId: 'device' + i }],
    }));
  }
  const snapshot = comparePumps(col);
  snapshot.scopeMode = 'custom_items';
  snapshot.combination.selectedLineIds = [];
  const result = snapshot.columns[0];
  assert.deepEqual(originalQuote(result), { count: 5, amount: '55000', label: '原单总价' });
  assert.ok(!('scopeEquipmentTotalMinor' in result));
  assert.ok(!('commonComparableSummary' in snapshot));
  const book = new ExcelJS.Workbook();
  await book.xlsx.load(await renderComparisonWorkbook('整单', snapshot, { isLive: true }) as unknown as ArrayBuffer);
  const sheet = book.worksheets[0];
  const total = sheet.getColumn(1).values.indexOf('整单报价') as number;
  assert.ok(total > 5);
  assert.equal(sheet.getCell(total, 6).value, 550);
  assert.match(sheet.getCell(total, 3).text, /明细 5 条/);
  const full = new ExcelJS.Workbook();
  await full.xlsx.load(await renderComparisonWorkbook('整单', snapshot, { isLive: true, ledgerScope: 'full' }) as unknown as ArrayBuffer);
  // One header, five lines from A and one from B. The filtered view retains both pumps and the common fee.
  assert.equal(full.worksheets[1].rowCount, 7);
  assert.equal(book.worksheets[1].rowCount, 4);
  assert.match(sheet.getCell(total, 3).text, /范围小计 170(?:\.00)? CNY/);
  assert.match(book.worksheets[1].getCell('R3').text, /未分配到设备/);
  assert.doesNotMatch(JSON.stringify(sheet.getSheetValues()), /清单设备小计|共同可比小计/);
});

test('默认台账保留并排设备之外的四笔配套和三条无价资料，明确筛选不混入', async () => {
  const col = pumpColumn('A','17000');
  ['800000','800000','300000','300000',null,null,null].forEach((amount,i) => {
    col.lines.push(makeLine({
      id:'extra'+i, lineNo:i+2, proposalVersionId:'A', supplierLineTotalMinor:amount, itemLinks:[],
      ...(amount ? {partKind:'accessory' as const, accessoryParentCode:i%2 ? 'A3':'B5'}
        : {pricingRole:'info_breakdown' as const, groupCodes:['C4-02','C4-03']}),
    }));
  });
  const snapshot = comparePumps(col);
  snapshot.scopeMode = 'custom_items';
  for (const ledgerScope of ['full','selection'] as const) {
    const book = new ExcelJS.Workbook();
    await book.xlsx.load(await renderComparisonWorkbook('台账',snapshot,{isLive:true,ledgerScope}) as unknown as ArrayBuffer);
    const sheet = book.worksheets[1];
    const extra = sheet.getRows(2,sheet.rowCount - 1)!.filter(r => r.getCell(18).text.includes('未进入'));
    assert.equal(extra.length,ledgerScope === 'full' ? 7 : 0);
    assert.equal(extra.reduce((s,r)=>s + Number(r.getCell(11).value),0), ledgerScope === 'full' ? 22000 : 0);
  }
});

test('原单零元、未列总价、缺价和技术说明各按原始记录显示', () => {
  const a = pumpColumn('A','17000');
  a.coverTotalMinor = '0';
  a.computedLinesTotalMinor = '17000';
  assert.equal(originalQuote(a).amount, '0');
  a.coverTotalMinor = null;
  a.lines.push(makeLine({ responseType:'tech_only',supplierLineTotalMinor:null }));
  assert.deepEqual(originalQuote(a), { count:1, amount:'17000', label:'明细合计' });
  a.lines.push(makeLine({ responseType:'offered',supplierLineTotalMinor:null }));
  assert.deepEqual(originalQuote(a), { count:2, amount:null, label:'未列总价' });
});

test('Excel 比价表和明细台账保留超过 15 位的报价，三位小数币种显示到最小单位', async () => {
  const a = pumpColumn('A', '9007199254740993');
  a.lines[0].unitPriceDecimal = '45035996273704.965';
  a.coverTotalMinor = '9007199254740993';
  const matrix = comparePumps(a);
  matrix.columns[1].minorUnit = 3;
  const book = new ExcelJS.Workbook();
  await book.xlsx.load(await renderComparisonWorkbook('精度', matrix, { isLive: true }) as unknown as ArrayBuffer);
  const [sheet, ledger] = book.worksheets;
  assert.equal(sheet.getCell('F5').value, '90071992547409.93');
  assert.equal(sheet.getCell('E5').value, '45035996273704.965');
  assert.match(sheet.getCell('K5').numFmt, /0\.000/);
  assert.equal(ledger.getCell('J2').value, '45035996273704.965');
  assert.equal(ledger.getCell('K2').value, '90071992547409.93');
});

test('待核主机保留原价、展示分列组价，v2.5 用组价参评并标待澄清风险牌、阻断组合，缺必配费则退出组价', () => {
  const a = pumpColumn('A','30000000');
  a.lines[0].deviationLevel = 'pending_clarify';
  const fee = makeLine({id:'fee',proposalVersionId:'A',pricingRole:'separate_fee',feeBindingMode:'mandatory',
    requiredWithQuoteLineId:'A',itemLinks:[],supplierLineTotalMinor:'37800000'});
  a.lines.push(fee);
  const evalA = () => comparePumps(a);
  const cell = () => evalA().targetItems[0].cellsByVersionId.A;
  assert.equal(cell().lines?.[0].groupTotalMinor,'67800000');
  assert.equal(cell().lineTotalMinor,'67800000');
  assert.equal(cell().lines?.[0].lineTotalMinor,'30000000');
  assert.equal(cell().rankAmountMinor,'67800000');
  assert.ok(cell().riskFlags?.some((f) => f.code === 'LINE_PENDING_CLARIFY'));
  assert.equal(evalA().combination.isCombinationValid,false);
  fee.supplierLineTotalMinor = null;
  assert.equal(cell().lines?.[0].groupTotalMinor,undefined);
  assert.equal(cell().rankAmountMinor,undefined);
  assert.equal(cell().priceExclusionReason,'必配费用待核');
});

test('excel-import rejects multi-sheet local internal ledger workbooks before parsing', async () => {
  const wb = new ExcelJS.Workbook();
  wb.addWorksheet('01_设备总台账').addRow(['采购编号', '设备名称']);
  wb.addWorksheet('02_询价与商务').addRow(['询函号', '供应商简称']);
  const buf = Buffer.from(await wb.xlsx.writeBuffer());
  await assert.rejects(
    () => parseStandardExcelBuffer('某项目_采购台账与比价总表.xlsx', buf, []),
    /检测到本地内部采购台账工作簿/,
  );
});
