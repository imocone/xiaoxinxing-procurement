import { test } from 'node:test';
import assert from 'node:assert/strict';
import { summarizeScopedColumn } from '../../shared/quote-coverage';
import type {
  ComparisonCellLineSummary,
  ComparisonColumnView,
  ComparisonMatrixRow,
  QuoteLineDto,
} from '../../shared/api.interface';

function makeLine(partial: Partial<QuoteLineDto> & { id: string }): QuoteLineDto {
  return {
    lineNo: 1,
    supplierItemName: '设备',
    supplierSpecText: null,
    responseType: 'offered',
    pricingRole: 'single_item',
    bundleBreakable: false,
    quantityRaw: '1',
    quantityNum: '1',
    unit: '台',
    unitPriceDecimal: null,
    supplierLineTotalMinor: null,
    deviationLevel: 'normal',
    feeBindingMode: 'independent',
    includedInQuoteLineId: null,
    requiredWithQuoteLineId: null,
    sourceDocumentId: null,
    sourcePageRef: null,
    deviationNote: null,
    conditionNote: null,
    techNote: null,
    itemLinks: [],
    ...partial,
  };
}

function makeCellLine(
  partial: Partial<ComparisonCellLineSummary> & { quoteLineId: string },
): ComparisonCellLineSummary {
  return {
    pricingRole: 'single_item',
    feeBindingMode: 'independent',
    requiredWithQuoteLineId: null,
    deviationLevel: 'normal',
    supplierItemName: '设备',
    specText: null,
    quantityRaw: '1',
    unitPriceDecimal: null,
    lineTotalMinor: null,
    displayText: '',
    ...partial,
  };
}

function makeRow(
  id: string,
  code: string,
  cells: Record<string, ComparisonCellLineSummary[]>,
): ComparisonMatrixRow {
  const cellsByVersionId: ComparisonMatrixRow['cellsByVersionId'] = {};
  for (const [verId, lines] of Object.entries(cells)) {
    cellsByVersionId[verId] = {
      inScopeAtQuoteTime: true,
      inCurrentScope: true,
      isAppended: false,
      requirementChangedSinceScope: false,
      status: lines.length ? 'priced_single' : 'not_quoted_in_scope',
      matchingLineIds: lines.map((l) => l.quoteLineId),
      lines,
      displayText: '',
    };
  }
  return {
    projectItemId: id,
    parentId: null,
    itemCode: code,
    itemKind: 'demand',
    name: code,
    quantityRaw: '1',
    quantityNum: '1',
    unit: '台',
    categoryPath: null,
    packageName: null,
    currentRevisionId: null,
    currentRevisionNo: 1,
    cellsByVersionId,
  };
}

test('按所选设备精确汇总金额，严格区分整单总价与当前所选小计（支持全报、缺报与未报）', () => {
  const verA = 'ver-a';
  const verB = 'ver-b';
  const verC = 'ver-c';

  const rowP2 = makeRow('p2', 'QY-P2', {
    [verA]: [makeCellLine({ quoteLineId: 'a-p2', lineTotalMinor: '39600000' })],
    [verB]: [makeCellLine({ quoteLineId: 'b-p2', lineTotalMinor: '46000000' })],
  });
  const rowP4 = makeRow('p4', 'QY-P4', {
    [verA]: [makeCellLine({ quoteLineId: 'a-p4', lineTotalMinor: '55500000' })],
    [verB]: [makeCellLine({ quoteLineId: 'b-p4', lineTotalMinor: '67000000' })],
  });
  const rowP6 = makeRow('p6', 'QY-P6', {
    [verA]: [makeCellLine({ quoteLineId: 'a-p6', lineTotalMinor: '106000000' })],
  });
  const rowP7 = makeRow('p7', 'QY-P7', {
    [verA]: [makeCellLine({ quoteLineId: 'a-p7', lineTotalMinor: '58850000' })],
    [verC]: [makeCellLine({ quoteLineId: 'c-p7', lineTotalMinor: '49000000' })],
  });

  const allRows = [rowP2, rowP4, rowP6, rowP7];
  const picked3 = [rowP2, rowP4, rowP6];

  const colA: Pick<ComparisonColumnView, 'proposalVersionId' | 'lines' | 'integrityHold'> = {
    proposalVersionId: verA,
    lines: [
      makeLine({ id: 'a-p2', supplierLineTotalMinor: '39600000', itemLinks: [{ projectItemId: 'p2', coverageRole: 'supply_primary' }] }),
      makeLine({ id: 'a-p4', supplierLineTotalMinor: '55500000', itemLinks: [{ projectItemId: 'p4', coverageRole: 'supply_primary' }] }),
      makeLine({ id: 'a-p6', supplierLineTotalMinor: '106000000', itemLinks: [{ projectItemId: 'p6', coverageRole: 'supply_primary' }] }),
      makeLine({ id: 'a-p7', supplierLineTotalMinor: '58850000', itemLinks: [{ projectItemId: 'p7', coverageRole: 'supply_primary' }] }),
    ],
  };
  const colB: Pick<ComparisonColumnView, 'proposalVersionId' | 'lines' | 'integrityHold'> = {
    proposalVersionId: verB,
    lines: [
      makeLine({ id: 'b-p2', supplierLineTotalMinor: '46000000', itemLinks: [{ projectItemId: 'p2', coverageRole: 'supply_primary' }] }),
      makeLine({ id: 'b-p4', supplierLineTotalMinor: '67000000', itemLinks: [{ projectItemId: 'p4', coverageRole: 'supply_primary' }] }),
    ],
  };
  const colC: Pick<ComparisonColumnView, 'proposalVersionId' | 'lines' | 'integrityHold'> = {
    proposalVersionId: verC,
    lines: [
      makeLine({ id: 'c-p7', supplierLineTotalMinor: '49000000', itemLinks: [{ projectItemId: 'p7', coverageRole: 'supply_primary' }] }),
    ],
  };

  // A 厂全报 3/3 = 396,000 + 555,000 + 1,060,000 = 2,011,000（不含未选的 P7）
  const sumA = summarizeScopedColumn(colA, picked3, { allRows });
  assert.equal(sumA.coveredCount, 3);
  assert.equal(sumA.totalCount, 3);
  assert.equal(sumA.amountMinor, '201100000');
  assert.equal(sumA.hasCrossItemBundle, false);
  assert.equal(sumA.hasUnpriced, false);

  // B 厂只报 2/3 = 460,000 + 670,000 = 1,130,000
  const sumB = summarizeScopedColumn(colB, picked3, { allRows });
  assert.equal(sumB.coveredCount, 2);
  assert.equal(sumB.totalCount, 3);
  assert.equal(sumB.amountMinor, '113000000');

  // C 厂未报所选 3 项（尽管整单报了 P7）
  const sumC = summarizeScopedColumn(colC, picked3, { allRows });
  assert.equal(sumC.coveredCount, 0);
  assert.equal(sumC.totalCount, 3);
  assert.equal(sumC.amountMinor, null);
});

test('多工位合报（groupCodes）全选只计一次，部分勾选标记跨项合报且不拆价', () => {
  const ver = 'ver-bundle';
  const sharedCell = makeCellLine({
    quoteLineId: 'ln-shared',
    pricingRole: 'bundle_total',
    lineTotalMinor: '26400000',
  });
  const row1 = makeRow('i1', 'QY-A2-01', { [ver]: [sharedCell] });
  const row2 = makeRow('i2', 'QY-A2-02', { [ver]: [sharedCell] });
  const row3 = makeRow('i3', 'QY-A2-03', { [ver]: [sharedCell] });
  const allRows = [row1, row2, row3];

  const col: Pick<ComparisonColumnView, 'proposalVersionId' | 'lines' | 'integrityHold'> = {
    proposalVersionId: ver,
    lines: [
      makeLine({
        id: 'ln-shared',
        pricingRole: 'bundle_total',
        supplierLineTotalMinor: '26400000',
        groupCodes: ['QY-A2-01', 'QY-A2-02', 'QY-A2-03'],
        itemLinks: [
          { projectItemId: 'i1', coverageRole: 'supply_primary' },
          { projectItemId: 'i2', coverageRole: 'supply_primary' },
          { projectItemId: 'i3', coverageRole: 'supply_primary' },
        ],
      }),
    ],
  };

  // 全选 3 个工位：只计一次 264,000，无跨项合报提示
  const full = summarizeScopedColumn(col, [row1, row2, row3], { allRows });
  assert.equal(full.coveredCount, 3);
  assert.equal(full.amountMinor, '26400000');
  assert.equal(full.hasCrossItemBundle, false);
  assert.deepEqual(full.extraBundledCodes, []);

  // 只选 1 个工位：计一次原合报价，并明确标记含未选的 QY-A2-02 / QY-A2-03
  const partial = summarizeScopedColumn(col, [row1], { allRows });
  assert.equal(partial.coveredCount, 1);
  assert.equal(partial.amountMinor, '26400000');
  assert.equal(partial.hasCrossItemBundle, true);
  assert.deepEqual(partial.extraBundledCodes, ['QY-A2-02', 'QY-A2-03']);
});

test('主机组价（groupTotalMinor）与必配绑定费用不重计，原表待核与零价待核不伪造金额', () => {
  const ver = 'ver-group';
  const rowW3 = makeRow('w3', 'QY-W3', {
    [ver]: [
      makeCellLine({
        quoteLineId: 'host-w3',
        lineTotalMinor: '276000000',
        groupTotalMinor: '382600000',
      }),
      makeCellLine({
        quoteLineId: 'fee-w3',
        pricingRole: 'separate_fee',
        feeBindingMode: 'mandatory',
        requiredWithQuoteLineId: 'host-w3',
        lineTotalMinor: '93800000',
      }),
    ],
  });
  const rowZero = makeRow('z1', 'QY-Z1', {
    [ver]: [makeCellLine({ quoteLineId: 'ln-zero', lineTotalMinor: '0' })],
  });

  const col: Pick<ComparisonColumnView, 'proposalVersionId' | 'lines' | 'integrityHold'> = {
    proposalVersionId: ver,
    lines: [
      makeLine({ id: 'host-w3', supplierLineTotalMinor: '276000000', itemLinks: [{ projectItemId: 'w3', coverageRole: 'supply_primary' }] }),
      makeLine({ id: 'fee-w3', pricingRole: 'separate_fee', feeBindingMode: 'mandatory', requiredWithQuoteLineId: 'host-w3', supplierLineTotalMinor: '93800000' }),
      makeLine({ id: 'ln-zero', supplierLineTotalMinor: '0', itemLinks: [{ projectItemId: 'z1', coverageRole: 'supply_primary' }] }),
    ],
  };

  // 组价直接按 382.6 万计，同时保留主项 276 万 + 另计 106.6 万的清晰拆分，绝不重计
  const resW3 = summarizeScopedColumn(col, [rowW3]);
  assert.equal(resW3.coveredCount, 1);
  assert.equal(resW3.amountMinor, '382600000');
  assert.equal(resW3.hostAmountMinor, '276000000');
  assert.equal(resW3.addonAmountMinor, '106600000');
  assert.equal(resW3.hasUnpriced, false);

  // 原表填 0 待核行标记 hasUnpriced，不伪装成已核价 0 元
  const resZero = summarizeScopedColumn(col, [rowZero], { zeroLineIds: new Set(['ln-zero']) });
  assert.equal(resZero.hasUnpriced, true);
  assert.equal(resZero.amountMinor, null);

  // integrityHold 报价整单暂不汇总
  const resHold = summarizeScopedColumn(
    { ...col, integrityHold: '原报价缺行' },
    [rowW3],
  );
  assert.equal(resHold.hold, true);
  assert.equal(resHold.amountMinor, null);
});

test('按所选设备精准区分分解/配套标签，parentLineNo 必配不重计且选配费不混入必配小计', () => {
  const ver = 'ver-scoped-label';
  const rowC1 = makeRow('c1', 'QY-C1', {
    [ver]: [
      makeCellLine({
        quoteLineId: 'host-c1',
        lineTotalMinor: '30000000',
        groupTotalMinor: '67800000',
      }),
      makeCellLine({
        quoteLineId: 'fee-c1-split',
        pricingRole: 'separate_fee',
        feeBindingMode: 'mandatory',
        requiredWithQuoteLineId: null,
        lineTotalMinor: '37800000',
      }),
      makeCellLine({
        quoteLineId: 'fee-c1-opt',
        pricingRole: 'separate_fee',
        feeBindingMode: 'optional',
        requiredWithQuoteLineId: null,
        lineTotalMinor: '5000000',
      }),
    ],
  });
  const rowW3 = makeRow('w3', 'QY-W3', {
    [ver]: [
      makeCellLine({
        quoteLineId: 'host-w3',
        lineTotalMinor: '84200000',
        groupTotalMinor: '382600000',
      }),
    ],
  });

  const col: Pick<ComparisonColumnView, 'proposalVersionId' | 'lines' | 'integrityHold'> = {
    proposalVersionId: ver,
    lines: [
      makeLine({
        id: 'host-c1',
        lineNo: 1,
        supplierLineTotalMinor: '30000000',
        itemLinks: [{ projectItemId: 'c1', coverageRole: 'supply_primary' }],
      }),
      makeLine({
        id: 'fee-c1-split',
        lineNo: 2,
        pricingRole: 'separate_fee',
        feeBindingMode: 'mandatory',
        requiredWithQuoteLineId: null,
        parentLineNo: 1,
        partKind: 'split',
        supplierLineTotalMinor: '37800000',
      }),
      makeLine({
        id: 'fee-c1-opt',
        lineNo: 3,
        pricingRole: 'separate_fee',
        feeBindingMode: 'optional',
        requiredWithQuoteLineId: null,
        parentLineNo: 1,
        partKind: 'accessory',
        supplierLineTotalMinor: '5000000',
      }),
      makeLine({
        id: 'host-w3',
        lineNo: 4,
        supplierLineTotalMinor: '84200000',
        itemLinks: [{ projectItemId: 'w3', coverageRole: 'supply_primary' }],
      }),
      makeLine({
        id: 'fee-w3-split',
        lineNo: 5,
        pricingRole: 'separate_fee',
        feeBindingMode: 'mandatory',
        requiredWithQuoteLineId: 'host-w3',
        parentLineNo: 4,
        partKind: 'split',
        supplierLineTotalMinor: '276000000',
      }),
      makeLine({
        id: 'fee-w3-acc',
        lineNo: 6,
        pricingRole: 'separate_fee',
        feeBindingMode: 'mandatory',
        requiredWithQuoteLineId: null,
        parentLineNo: 4,
        partKind: 'accessory',
        supplierLineTotalMinor: '22400000',
      }),
    ],
  };

  // 只选 C1：仅含「分解」，parentLineNo 必配不重计、optional 不混入
  const onlyC1 = summarizeScopedColumn(col, [rowC1]);
  assert.equal(onlyC1.amountMinor, '67800000');
  assert.equal(onlyC1.hostAmountMinor, '30000000');
  assert.equal(onlyC1.addonAmountMinor, '37800000');
  assert.equal(onlyC1.addonLabel, '分解');

  // 选 C1 + W3：同时含分解与配套 → 「分解/配套」
  const both = summarizeScopedColumn(col, [rowC1, rowW3]);
  assert.equal(both.amountMinor, '450400000');
  assert.equal(both.hostAmountMinor, '114200000');
  assert.equal(both.addonAmountMinor, '336200000');
  assert.equal(both.addonLabel, '分解/配套');
});
