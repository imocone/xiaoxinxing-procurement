import assert from 'node:assert/strict';
import test from 'node:test';
import ExcelJS from 'exceljs';
import {
  CURRENT_CALC_RULE_VERSION,
  evaluateComparisonMatrix,
} from '../../shared/comparison-engine';
import { normalizeLegacyComparisonSnapshot } from '../../shared/quote-coverage';
import { renderComparisonWorkbook } from '../../server/modules/reporting/excel-export.util';
import type { ComparisonColumnView, QuoteLineDto } from '../../shared/api.interface';

const itemA1 = {
  projectItemId: 'item-a1',
  parentId: null,
  itemCode: 'A1',
  itemKind: 'demand' as const,
  name: '球磨机',
  quantityRaw: '1',
  quantityNum: '1',
  unit: '台',
  categoryPath: null,
  packageName: null,
  currentRevisionId: 'rev-a1',
  currentRevisionNo: 1,
};

const mkLine = (verId: string, minor: string, overrides?: Partial<QuoteLineDto>): QuoteLineDto => ({
  id: `ln-${verId}`,
  proposalVersionId: verId,
  lineNo: 1,
  responseType: 'offered',
  pricingRole: 'single_item',
  bundleBreakable: 'unknown',
  includedInQuoteLineId: null,
  supplierItemName: '球磨机',
  supplierSpecText: 'MQY2745',
  quantityRaw: '1',
  quantityNum: '1',
  unit: '台',
  unitPriceDecimal: null,
  supplierLineTotalMinor: minor,
  computedLineTotalMinor: minor,
  hasLineCalcDiff: false,
  sourceDocumentId: null,
  sourcePageRef: null,
  techNote: null,
  deviationNote: null,
  conditionNote: null,
  itemLinks: [
    {
      id: `lk-${verId}`,
      quoteLineId: `ln-${verId}`,
      projectItemId: 'item-a1',
      itemCode: 'A1',
      coverageRole: 'supply_primary',
      offeredQtyRaw: '1',
      offeredQtyNum: '1',
      offeredUnit: '台',
    },
  ],
  ...overrides,
});

const mkCol = (
  verId: string,
  supplierId: string,
  supplierName: string,
  minor: string,
  overrides?: Partial<ComparisonColumnView>,
  lineOverrides?: Partial<QuoteLineDto>,
): ComparisonColumnView => ({
  invitationId: `inv-${supplierId}`,
  supplierId,
  supplierName,
  proposalId: `prop-${supplierId}`,
  proposalCode: 'S1',
  proposalTitle: '标准方案',
  proposalVersionId: verId,
  supplierVersionNo: 1,
  entryRevision: 1,
  hasInternalCorrection: false,
  latestAvailableVersionId: verId,
  hasNewerVersion: false,
  basedOnScopeCorrespondenceId: 'scope-1',
  currency: 'CNY',
  minorUnit: 2,
  taxMode: 'tax_included',
  taxRate: '0.13',
  quoteDate: '2026-12-20',
  validUntil: '2027-12-20',
  isExpired: false,
  coverTotalMinor: minor,
  completeness: {
    hasQuoteDoc: true,
    hasTechAgreementDoc: true,
    missingPurposes: [],
    label: '齐套',
    isComplete: true,
  },
  latestTechVerdict: 'acceptable',
  lines: [mkLine(verId, minor, lineOverrides)],
  scopeItemIdsAtQuoteTime: ['item-a1'],
  currentScopeItemIds: ['item-a1'],
  appendedItemIds: [],
  ...overrides,
});

const baseMeta = {
  scopeRevisionByItemId: { 'item-a1': 'rev-a1' },
  currentScopeItemIds: ['item-a1'],
  appendedItemIds: [],
  commercialConditions: [],
  commercialTerms: { freight: '含', installation: '含' },
};

test('v2.5 P0-01：缺协议、重大偏差、待澄清一律参加排名并挂醒目风险牌，同价并列同名次，且 Excel 与引擎一致', async () => {
  assert.equal(CURRENT_CALC_RULE_VERSION, 'v2.5');
  const colA = mkCol(
    'ver-a',
    'sup-a',
    '缺协议低价厂',
    '8000000',
    {
      completeness: {
        hasQuoteDoc: true,
        hasTechAgreementDoc: false,
        missingPurposes: ['tech_agreement'],
        label: '缺技术协议',
        isComplete: false,
      },
    },
  );
  const colB = mkCol(
    'ver-b',
    'sup-b',
    '重大偏差并列低价厂',
    '8000000',
    {},
    { deviationLevel: 'major_deviation', deviationNote: '主电机功率偏小' },
  );
  const colC = mkCol('ver-c', 'sup-c', '齐套合规厂', '9500000');

  const res = evaluateComparisonMatrix({
    scopeMode: 'custom_items',
    targetItems: [itemA1],
    columns: [colA, colB, colC],
    columnMetaByVersionId: { 'ver-a': baseMeta, 'ver-b': baseMeta, 'ver-c': baseMeta },
    selectedLines: [{ quoteLineId: 'ln-ver-a' }],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [],
  });

  const row = res.targetItems[0];
  // A 与 B 同为 80,000 元并列第 1 名，C 95,000 元排第 3 名
  assert.deepEqual(row.lowestVersionIds, ['ver-a', 'ver-b']);
  assert.equal(row.cellsByVersionId['ver-a'].rank, 1);
  assert.equal(row.cellsByVersionId['ver-b'].rank, 1);
  assert.equal(row.cellsByVersionId['ver-c'].rank, 3);
  assert.equal(row.cellsByVersionId['ver-a'].rankAmountMinor, '8000000');
  assert.ok(
    row.cellsByVersionId['ver-a'].riskFlags?.some(
      (f) => f.code === 'MISSING_TECH_AGREEMENT' && f.severity === 'yellow',
    ),
  );
  assert.ok(
    row.cellsByVersionId['ver-b'].riskFlags?.some(
      (f) => f.code === 'LINE_MAJOR_DEVIATION' && f.severity === 'red',
    ),
  );
  // 选中缺协议的 A 厂做组合试算 -> 组合仍不成立且有独立定标阻断
  assert.equal(res.combination.isCombinationValid, false);
  assert.ok(row.cellsByVersionId['ver-a'].awardBlockers?.includes('缺技术协议'));
  assert.ok(row.cellsByVersionId['ver-b'].awardBlockers?.includes('已记录偏差'));

  // 校验 Excel 渲染一致性：A/B 带 [最低]，A 带 [风险:缺技术协议]，C 带 [第3名]
  const buf = await renderComparisonWorkbook('v25全量排名测试', res, { isLive: true });
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buf as unknown as ArrayBuffer);
  const ws1 = wb.worksheets[0];
  const rowText = JSON.stringify(ws1.getRow(5).values);
  assert.match(rowText, /\[风险:缺技术协议\]/);
  assert.match(rowText, /\[最低\]/);
  assert.match(rowText, /\[第3名\]/);
});

test('v2.5 P0-01：单厂外币缺汇率仅退出该外币列，绝不连累其余正常人民币厂家排名，且多次重演严格幂等', () => {
  const colCny1 = mkCol('ver-cny1', 'sup-1', '甲厂CNY', '9000000');
  const colCny2 = mkCol('ver-cny2', 'sup-2', '乙厂CNY', '10500000');
  const colUsd = mkCol('ver-usd', 'sup-3', '丙厂USD', '1000000', { currency: 'USD' });

  const res = evaluateComparisonMatrix({
    scopeMode: 'custom_items',
    targetItems: [itemA1],
    columns: [colCny1, colCny2, colUsd],
    columnMetaByVersionId: {
      'ver-cny1': baseMeta,
      'ver-cny2': baseMeta,
      'ver-usd': baseMeta,
    },
    selectedLines: [],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [],
  });

  const row = res.targetItems[0];
  assert.deepEqual(row.lowestVersionIds, ['ver-cny1']);
  assert.equal(row.cellsByVersionId['ver-cny1'].rank, 1);
  assert.equal(row.cellsByVersionId['ver-cny2'].rank, 2);
  assert.equal(row.cellsByVersionId['ver-usd'].rank, undefined);
  assert.equal(row.cellsByVersionId['ver-usd'].rankAmountMinor, undefined);
  assert.equal(row.cellsByVersionId['ver-usd'].priceExclusionReason, '缺少 USD → CNY 汇率');
  assert.equal(row.cellsByVersionId['ver-usd'].lineTotalMinor, '1000000');
  assert.ok(res.combination.warnings.some((w) => w.code === 'MISSING_EXCHANGE_RATE'));

  // 冻结后连续重演两次严格幂等，且补汇率后 USD 立刻参与并击败甲厂（10,000*7.0=70,000 < 90,000）
  const rep1 = normalizeLegacyComparisonSnapshot(JSON.parse(JSON.stringify(res)));
  const rep2 = normalizeLegacyComparisonSnapshot(JSON.parse(JSON.stringify(rep1)));
  assert.deepEqual(rep2, rep1);
  assert.deepEqual(rep1.targetItems[0].lowestVersionIds, ['ver-cny1']);

  const repWithFx = normalizeLegacyComparisonSnapshot(JSON.parse(JSON.stringify(res)), {
    exchangeRates: [{ fromCurrency: 'USD', toCurrency: 'CNY', rate: '7.0', rateDate: '2026-12-22' }],
  });
  assert.deepEqual(repWithFx.targetItems[0].lowestVersionIds, ['ver-usd']);
  assert.equal(repWithFx.targetItems[0].cellsByVersionId['ver-usd'].rank, 1);
  assert.equal(repWithFx.targetItems[0].cellsByVersionId['ver-cny1'].rank, 2);
  assert.equal(repWithFx.targetItems[0].cellsByVersionId['ver-cny2'].rank, 3);
});

test('v2.5 P0-01/P0-02：currentResponse=false 退出排名；未知 calcRuleVersion 快照一律 fail-closed 降级', () => {
  const colSuperseded = mkCol('ver-old', 'sup-1', '被替代旧响应', '7000000', {
    currentResponse: false,
  });
  const colB = mkCol('ver-b', 'sup-2', '乙厂', '9000000', { currentResponse: true });
  const colC = mkCol('ver-c', 'sup-3', '丙厂', '10000000', { currentResponse: true });

  const res = evaluateComparisonMatrix({
    scopeMode: 'custom_items',
    targetItems: [itemA1],
    columns: [colSuperseded, colB, colC],
    columnMetaByVersionId: {
      'ver-old': baseMeta,
      'ver-b': baseMeta,
      'ver-c': baseMeta,
    },
    selectedLines: [],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [],
  });
  assert.equal(res.targetItems[0].cellsByVersionId['ver-old'].priceExclusionReason, '非当前有效报价');
  assert.deepEqual(res.targetItems[0].lowestVersionIds, ['ver-b']);
  assert.equal(res.targetItems[0].cellsByVersionId['ver-b'].rank, 1);
  assert.equal(res.targetItems[0].cellsByVersionId['ver-c'].rank, 2);

  // 未知口径版本号不得被套用现行规则
  const unknownVerSnap = JSON.parse(JSON.stringify(res));
  unknownVerSnap.calcRuleVersion = 'v9.9-unknown';
  const degraded = normalizeLegacyComparisonSnapshot(unknownVerSnap);
  assert.equal(degraded.combination.isCombinationValid, false);
  assert.equal(degraded.targetItems.length, 0);
});

test('20 项改 1 项只挡本项，S1、S2 认可互不影响，选满后落选厂无变更标签，Excel 回读一致', async () => {
  const targets = Array.from({ length: 20 }, (_, index) => ({
    ...itemA1, projectItemId: 'item-' + index, itemCode: 'P' + index, currentRevisionId: 'r2',
  }));
  const ids = targets.map((item) => item.projectItemId);
  const columns = ['s1', 's2', 'other', 'waiting'].map((id) => {
    const lines = targets.map((item, index) => {
      const line = mkLine(id, '10000');
      const lineId = id + '-' + index;
      return { ...line, id: lineId, lineNo: index + 1, itemLinks: [{
        ...line.itemLinks[0], id: 'link-' + lineId, quoteLineId: lineId,
        projectItemId: item.projectItemId, itemCode: item.itemCode,
      }] };
    });
    return mkCol(id, id.startsWith('s') ? 'winner' : id, id, '200000', {
      lines, proposalId: id, currentResponse: true, currentScopeItemIds: ids, scopeItemIdsAtQuoteTime: ids,
    });
  });
  const common = {
    ...baseMeta, currentScopeItemIds: ids,
    scopeRevisionByItemId: Object.fromEntries(ids.map((id, i) => [id, i ? 'r2' : 'r1'])),
  };
  const res = evaluateComparisonMatrix({
    scopeMode: 'custom_items', targetItems: targets, columns,
    columnMetaByVersionId: {
      s1: { ...common, listChanges: { 'item-0': { accepted: true } } },
      s2: { ...common, listChanges: { 'item-0': { requoteSent: true } } },
      other: { ...common, listChanges: { 'item-0': { suppressed: true, requoteSent: true } } },
      waiting: common,
    },
    selectedLines: [], comparisonCurrency: 'CNY', minorUnit: 2, exchangeRates: [],
  });
  const cells = res.targetItems[0].cellsByVersionId;
  assert.equal(cells.s1.requirementChangedSinceScope, false);
  assert.equal(cells.other.requirementChangedSinceScope, false);
  assert.equal(cells.other.riskFlags?.some(f => f.code === 'REQUIREMENT_CHANGED') ?? false, false);
  assert.equal(cells.s2.riskFlags?.find(f => f.code === 'REQUIREMENT_CHANGED')?.label, '已让重报');
  assert.equal(cells.waiting.riskFlags?.find(f => f.code === 'REQUIREMENT_CHANGED')?.label, '清单有改');
  assert.ok(cells.s2.awardBlockers?.length);
  assert.equal(res.targetItems.filter(r => !r.cellsByVersionId.s2.awardBlockers?.length).length, 19);
  assert.ok(res.targetItems.every(r => r.cellsByVersionId.s2.rankAmountMinor === '10000'));
  const technical = evaluateComparisonMatrix({
    scopeMode: 'custom_items', targetItems: targets,
    columns: columns.slice(1, 2).map((column) => ({
      ...column, coverTotalMinor: null, computedLinesTotalMinor: null,
      lines: column.lines.map((line) => ({
        ...line, unitPriceDecimal: null, supplierLineTotalMinor: null, computedLineTotalMinor: null,
      })),
    })),
    columnMetaByVersionId: { s2: { ...common, listChanges: { 'item-0': { requoteSent: true } } } },
    selectedLines: [], comparisonCurrency: 'CNY', minorUnit: 2, exchangeRates: [],
  });
  const masked = technical.targetItems[0].cellsByVersionId.s2;
  assert.equal(masked.riskFlags?.find((flag) => flag.code === 'REQUIREMENT_CHANGED')?.label, '已让重报');
  assert.ok(masked.lines?.length);
  assert.ok(masked.rankAmountMinor == null);
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(await renderComparisonWorkbook('变更验证', res, { isLive: true }));
  const text = JSON.stringify(workbook.worksheets[0].getSheetValues());
  assert.equal(text.match(/已让重报/g)?.length, 1);
  assert.equal(text.match(/清单有改/g)?.length, 1);
});

test('单厂只改询价数量也逐项标记并阻止组合，认可后恢复，原报价总额保持不变', () => {
  const evaluate = (accepted: boolean) => evaluateComparisonMatrix({
    scopeMode: 'custom_items', targetItems: [itemA1],
    columns: [mkCol('v', 'supplier', '甲厂', '10000')],
    columnMetaByVersionId: { v: {
      ...baseMeta, quotedInquiryQuantities: { 'item-a1': '1' }, currentInquiryQuantities: { 'item-a1': '2' },
      listChanges: { 'item-a1': { accepted } },
    } },
    selectedLines: [{ quoteLineId: 'ln-v' }], comparisonCurrency: 'CNY', minorUnit: 2, exchangeRates: [],
  });
  const pending = evaluate(false);
  assert.equal(pending.targetItems[0].cellsByVersionId.v.requirementChangedSinceScope, true);
  assert.equal(pending.combination.isCombinationValid, false);
  const accepted = evaluate(true);
  assert.equal(accepted.targetItems[0].cellsByVersionId.v.requirementChangedSinceScope, false);
  assert.equal(accepted.combination.isCombinationValid, true);
  assert.equal(accepted.columns[0].coverTotalMinor, '10000');
});
