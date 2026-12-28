import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CURRENT_CALC_RULE_VERSION,
  evaluateComparisonMatrix,
} from '../../shared/comparison-engine';
import {
  normalizeLegacyComparisonSnapshot,
  safeReplayLegacyScenarioValid,
} from '../../shared/quote-coverage';
import type {
  ComparisonColumnView,
  ComparisonEvaluationResponse,
  QuoteLineDto,
} from '../../shared/api.interface';

const makeLine = (overrides: Partial<QuoteLineDto>): QuoteLineDto => ({
  id: 'line-1',
  proposalVersionId: 'ver-a',
  lineNo: 1,
  responseType: 'offered',
  pricingRole: 'single_item',
  bundleBreakable: 'unknown',
  includedInQuoteLineId: null,
  supplierItemName: '颚式破碎机',
  supplierSpecText: 'PE600x900',
  quantityRaw: '1',
  quantityNum: '1',
  unit: '台',
  unitPriceDecimal: '100000',
  supplierLineTotalMinor: '10000000',
  computedLineTotalMinor: '10000000',
  hasLineCalcDiff: false,
  sourceDocumentId: null,
  sourcePageRef: null,
  techNote: null,
  deviationNote: null,
  conditionNote: null,
  itemLinks: [
    {
      id: 'lk-1',
      quoteLineId: 'line-1',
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

const makeCol = (overrides: Partial<ComparisonColumnView>): ComparisonColumnView => ({
  invitationId: 'inv-a',
  supplierId: 'sup-a',
  supplierName: 'A厂',
  proposalId: 'prop-a',
  proposalCode: 'S1',
  proposalTitle: '标准方案',
  proposalVersionId: 'ver-a',
  supplierVersionNo: 1,
  entryRevision: 1,
  hasInternalCorrection: false,
  latestAvailableVersionId: 'ver-a',
  hasNewerVersion: false,
  basedOnScopeCorrespondenceId: 'scope-1',
  currency: 'CNY',
  minorUnit: 2,
  taxMode: 'tax_included',
  taxRate: '0.13',
  quoteDate: '2026-12-20',
  validUntil: '2027-12-20',
  isExpired: false,
  coverTotalMinor: '10000000',
  completeness: {
    hasQuoteDoc: true,
    hasTechAgreementDoc: true,
    missingPurposes: [],
    label: '齐套',
    isComplete: true,
  },
  latestTechVerdict: 'acceptable',
  lines: [],
  scopeItemIdsAtQuoteTime: ['item-a1'],
  currentScopeItemIds: ['item-a1'],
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

/**
 * Phase 1A 冻结基线：在升级至 v2.5 之前固化真实 v2.4 与 v2.3 历史冻结快照样本。
 * 无论未来引擎如何演进，历史冻结快照都必须忠实保留原口径的排除结论与篡改检测能力。
 */
test('Phase 1A 历史冻结基线：v2.4 冻结快照中因缺协议被排除的低价厂，在升级后回放不得被静默改写为最低价', () => {
  const colA = makeCol({
    invitationId: 'inv-a',
    supplierId: 'sup-a',
    supplierName: '低价缺协议厂',
    proposalId: 'prop-a',
    proposalVersionId: 'ver-a',
    coverTotalMinor: '8000000',
    completeness: {
      hasQuoteDoc: true,
      hasTechAgreementDoc: false,
      missingPurposes: ['tech_agreement'],
      label: '缺技术协议',
      isComplete: false,
    },
    lines: [
      makeLine({
        id: 'line-a',
        proposalVersionId: 'ver-a',
        supplierLineTotalMinor: '8000000',
        unitPriceDecimal: '80000',
        computedLineTotalMinor: '8000000',
        itemLinks: [
          {
            id: 'lk-a',
            quoteLineId: 'line-a',
            projectItemId: 'item-a1',
            itemCode: 'A1',
            coverageRole: 'supply_primary',
            offeredQtyRaw: '1',
            offeredQtyNum: '1',
            offeredUnit: '台',
          },
        ],
      }),
    ],
  });

  const colB = makeCol({
    invitationId: 'inv-b',
    supplierId: 'sup-b',
    supplierName: '齐套合规B厂',
    proposalId: 'prop-b',
    proposalVersionId: 'ver-b',
    coverTotalMinor: '10000000',
    lines: [
      makeLine({
        id: 'line-b',
        proposalVersionId: 'ver-b',
        supplierLineTotalMinor: '10000000',
        unitPriceDecimal: '100000',
        computedLineTotalMinor: '10000000',
        itemLinks: [
          {
            id: 'lk-b',
            quoteLineId: 'line-b',
            projectItemId: 'item-a1',
            itemCode: 'A1',
            coverageRole: 'supply_primary',
            offeredQtyRaw: '1',
            offeredQtyNum: '1',
            offeredUnit: '台',
          },
        ],
      }),
    ],
  });

  const colC = makeCol({
    invitationId: 'inv-c',
    supplierId: 'sup-c',
    supplierName: '齐套合规C厂',
    proposalId: 'prop-c',
    proposalVersionId: 'ver-c',
    coverTotalMinor: '12000000',
    lines: [
      makeLine({
        id: 'line-c',
        proposalVersionId: 'ver-c',
        supplierLineTotalMinor: '12000000',
        unitPriceDecimal: '120000',
        computedLineTotalMinor: '12000000',
        itemLinks: [
          {
            id: 'lk-c',
            quoteLineId: 'line-c',
            projectItemId: 'item-a1',
            itemCode: 'A1',
            coverageRole: 'supply_primary',
            offeredQtyRaw: '1',
            offeredQtyNum: '1',
            offeredUnit: '台',
          },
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

  // 先生成标准完整结构的快照对象，再固定为历史 v2.4 冻结快照（当时 A 厂因缺技术协议被排除，B/C 两家齐套参评且 B 厂最低）
  const baseLive = evaluateComparisonMatrix({
    scopeMode: 'custom_items',
    targetItems: [itemA1],
    columns: [colA, colB, colC],
    columnMetaByVersionId: {
      'ver-a': meta,
      'ver-b': meta,
      'ver-c': meta,
    },
    selectedLines: [{ quoteLineId: 'line-b' }],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [],
  });

  const v24Frozen: ComparisonEvaluationResponse = JSON.parse(JSON.stringify(baseLive));
  v24Frozen.calcRuleVersion = 'v2.4';
  v24Frozen.targetItems[0].lowestVersionIds = ['ver-b'];
  v24Frozen.targetItems[0].cellsByVersionId['ver-a'] = {
    ...v24Frozen.targetItems[0].cellsByVersionId['ver-a'],
    comparableMinor: undefined,
    exclusionReason: '未附齐报价单与技术协议',
  };
  v24Frozen.targetItems[0].cellsByVersionId['ver-b'] = {
    ...v24Frozen.targetItems[0].cellsByVersionId['ver-b'],
    comparableMinor: '10000000',
    exclusionReason: undefined,
  };
  v24Frozen.targetItems[0].cellsByVersionId['ver-c'] = {
    ...v24Frozen.targetItems[0].cellsByVersionId['ver-c'],
    comparableMinor: '12000000',
    exclusionReason: undefined,
  };

  const replayed = normalizeLegacyComparisonSnapshot(JSON.parse(JSON.stringify(v24Frozen)));
  assert.equal(replayed.targetItems.length, 1);
  const row = replayed.targetItems[0];
  assert.equal(row.cellsByVersionId['ver-a']?.comparableMinor, undefined);
  assert.equal(row.cellsByVersionId['ver-a']?.exclusionReason, '未附齐报价单与技术协议');
  assert.deepEqual(row.lowestVersionIds, ['ver-b']);
  assert.equal(row.cellsByVersionId['ver-b']?.comparableMinor, '10000000');
  assert.equal(row.cellsByVersionId['ver-c']?.comparableMinor, '12000000');
  assert.equal(replayed.combination.isCombinationValid, true);
  assert.equal(safeReplayLegacyScenarioValid(v24Frozen, []), true);
});

test('Phase 1A 历史冻结基线：v2.4 快照组价被篡改时不得误判为 v2.3 合法迁移而放行', () => {
  // 主机挂 item-a1 (supply_primary) + item-b2 (info_reference)，另有一条挂在 item-b2 上的必配费：
  // - v2.3 历史口径因未过滤 info_reference 会把该 600,000 误算入主机组价（7,100,000）
  // - v2.4 起已剥离 info_reference，真实组价严格为 6,500,000
  const host = makeLine({
    id: 'line-host',
    proposalVersionId: 'ver-a',
    lineNo: 1,
    supplierLineTotalMinor: '6500000',
    unitPriceDecimal: '65000',
    computedLineTotalMinor: '6500000',
    itemLinks: [
      {
        id: 'lk-host-a1',
        quoteLineId: 'line-host',
        projectItemId: 'item-a1',
        itemCode: 'A1',
        coverageRole: 'supply_primary',
        offeredQtyRaw: '1',
        offeredQtyNum: '1',
        offeredUnit: '台',
      },
      {
        id: 'lk-host-b2-ref',
        quoteLineId: 'line-host',
        projectItemId: 'item-b2',
        itemCode: 'B2',
        coverageRole: 'info_reference',
        offeredQtyRaw: null,
        offeredQtyNum: null,
        offeredUnit: null,
      },
    ],
  });
  const feeOnA1 = makeLine({
    id: 'line-fee-a1',
    proposalVersionId: 'ver-a',
    lineNo: 2,
    pricingRole: 'separate_fee',
    feeBindingMode: 'mandatory',
    requiredWithQuoteLineId: 'line-host',
    supplierItemName: 'A1必配安装费',
    supplierLineTotalMinor: '100000',
    unitPriceDecimal: '1000',
    computedLineTotalMinor: '100000',
    itemLinks: [
      {
        id: 'lk-fee-a1',
        quoteLineId: 'line-fee-a1',
        projectItemId: 'item-a1',
        itemCode: 'A1',
        coverageRole: 'supply_primary',
        offeredQtyRaw: '1',
        offeredQtyNum: '1',
        offeredUnit: '项',
      },
    ],
  });
  const otherHost = makeLine({
    id: 'line-host-b2',
    proposalVersionId: 'ver-a',
    lineNo: 3,
    supplierItemName: '给料机B2',
    supplierLineTotalMinor: '2000000',
    unitPriceDecimal: '20000',
    computedLineTotalMinor: '2000000',
    itemLinks: [
      {
        id: 'lk-b2',
        quoteLineId: 'line-host-b2',
        projectItemId: 'item-b2',
        itemCode: 'B2',
        coverageRole: 'supply_primary',
        offeredQtyRaw: '1',
        offeredQtyNum: '1',
        offeredUnit: '台',
      },
    ],
  });
  const feeOnB2 = makeLine({
    id: 'line-fee-b2',
    proposalVersionId: 'ver-a',
    lineNo: 4,
    pricingRole: 'separate_fee',
    feeBindingMode: 'mandatory',
    supplierItemName: 'B2必配安装费',
    supplierLineTotalMinor: '600000',
    unitPriceDecimal: '6000',
    computedLineTotalMinor: '600000',
    itemLinks: [
      {
        id: 'lk-fee-b2',
        quoteLineId: 'line-fee-b2',
        projectItemId: 'item-b2',
        itemCode: 'B2',
        coverageRole: 'supply_primary',
        offeredQtyRaw: '1',
        offeredQtyNum: '1',
        offeredUnit: '项',
      },
    ],
  });

  const colA = makeCol({
    coverTotalMinor: '9200000',
    lines: [host, feeOnA1, otherHost, feeOnB2],
    scopeItemIdsAtQuoteTime: ['item-a1', 'item-b2'],
    currentScopeItemIds: ['item-a1', 'item-b2'],
  });

  const live = evaluateComparisonMatrix({
    scopeMode: 'custom_items',
    targetItems: [itemA1],
    columns: [colA],
    columnMetaByVersionId: {
      'ver-a': {
        scopeRevisionByItemId: { 'item-a1': 'rev-a1', 'item-b2': 'rev-b2' },
        currentScopeItemIds: ['item-a1', 'item-b2'],
        appendedItemIds: [],
        commercialConditions: [],
        commercialTerms: { freight: '含', installation: '含' },
      },
    },
    selectedLines: [{ quoteLineId: 'line-host' }, { quoteLineId: 'line-fee-a1' }],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [],
  });
  assert.ok(['v2.4', 'v2.5'].includes(CURRENT_CALC_RULE_VERSION));
  assert.equal(live.targetItems[0].cellsByVersionId['ver-a']?.comparableMinor, '6600000');

  // 伪造一份 v2.4 快照把原冻结组价改成 7,200,000（恰好等于 v2.3 误计 B2 info_reference 必配费时的数值）
  const tamperedV24: ComparisonEvaluationResponse = JSON.parse(JSON.stringify(live));
  tamperedV24.calcRuleVersion = 'v2.4';
  tamperedV24.targetItems[0].cellsByVersionId['ver-a'].comparableMinor = '7200000';
  tamperedV24.targetItems[0].cellsByVersionId['ver-a'].lines[0].groupTotalMinor = '7200000';

  const replayedTamperedV24 = normalizeLegacyComparisonSnapshot(
    JSON.parse(JSON.stringify(tamperedV24)),
  );
  assert.equal(
    replayedTamperedV24.combination.isCombinationValid,
    false,
    'v2.4 快照不得享受 v2.3 info_reference 宽容迁移，必须触发损坏降级',
  );
  assert.equal(
    replayedTamperedV24.targetItems[0]?.cellsByVersionId['ver-a']?.comparableMinor,
    undefined,
    'v2.4 快照组价篡改后不得保留可比价',
  );
  assert.equal(
    safeReplayLegacyScenarioValid(tamperedV24, []),
    false,
    'v2.4 组价矛盾快照必须被判定组合失效',
  );

  // 对照：同一组数若确系历史 v2.3 快照，则属于合法跨版本剥离 info_reference
  const genuineV23: ComparisonEvaluationResponse = JSON.parse(JSON.stringify(tamperedV24));
  genuineV23.calcRuleVersion = 'v2.3';
  const replayedGenuineV23 = normalizeLegacyComparisonSnapshot(
    JSON.parse(JSON.stringify(genuineV23)),
  );
  assert.equal(replayedGenuineV23.targetItems.length, 1);
  assert.equal(
    replayedGenuineV23.targetItems[0].cellsByVersionId['ver-a']?.comparableMinor,
    '6600000',
    '真实 v2.3 快照应保留跨版本 info_reference 剥离兼容性',
  );
});
