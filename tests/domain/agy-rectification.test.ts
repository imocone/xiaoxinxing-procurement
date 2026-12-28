import assert from 'node:assert/strict';
import test from 'node:test';
import ExcelJS from 'exceljs';
import type {
  ComparisonColumnView,
  ProjectItemDto,
  QuoteLineDto,
} from '../../shared/api.interface';
import {
  deriveCompletenessFromPurposes,
  detectWholeOfferIssueLevel,
  effectiveLineDisplayDeviation,
  evaluateComparisonMatrix,
  type ColumnScopeMeta,
  type TargetItemEvalInput,
} from '../../server/domain';
import { renderComparisonWorkbook } from '../../server/modules/reporting/excel-export.util';
import { indexCoverage, canReuseEvaluation, matchesOfferedUnion } from '../../client/src/pages/workbench/coverage';
import { quoteEquipment } from '../../client/src/pages/workbench/equipment-tree';
import {
  applyCostModeToDraft,
  computeDraftHierarchy,
  explainPrice,
  hydrateManualLineRelations,
  insertChildAfterSubtree,
  originHierarchyMeta,
  removeRowsPreservingChildren,
  serializeManualLineRelations,
  type ManualHierarchyRowLike,
} from '../../client/src/pages/workbench/quote-origin';
import {
  docAttachmentStatus,
} from '../../client/src/pages/workbench/quote-presentation';

const makeTarget = (id: string, code: string, name: string): TargetItemEvalInput => ({
  projectItemId: id,
  parentId: null,
  depth: 0,
  itemCode: code,
  itemKind: 'demand',
  name,
  modelSpec: null,
  quantityRaw: '1 台',
  quantityNum: '1',
  unit: '台',
  categoryPath: '主厂房',
  packageName: null,
  currentRevisionId: `rev-${id}`,
  currentRevisionNo: 1,
});

const makeLine = (
  patch: Partial<QuoteLineDto> & {
    id: string;
    proposalVersionId: string;
    lineNo?: number;
  },
): QuoteLineDto => ({
  lineNo: 1,
  responseType: 'offered',
  pricingRole: 'single_item',
  bundleBreakable: 'no',
  includedInQuoteLineId: null,
  supplierItemName: '设备',
  supplierSpecText: 'MODEL-1',
  quantityRaw: '1',
  quantityNum: '1',
  unit: '台',
  unitPriceDecimal: '100000',
  supplierLineTotalMinor: '10000000',
  computedLineTotalMinor: '10000000',
  hasLineCalcDiff: false,
  sourceDocumentId: 'doc-1',
  sourcePageRef: 'P.1',
  techNote: null,
  deviationNote: null,
  deviationLevel: 'normal',
  recordedLevel: 'normal',
  feeBindingMode: 'independent',
  requiredWithQuoteLineId: null,
  conditionNote: null,
  itemLinks: [],
  ...patch,
});

const makeCol = (
  patch: Partial<ComparisonColumnView> & {
    proposalVersionId: string;
    supplierName: string;
  },
): ComparisonColumnView => ({
  currentResponse: true,
  invitationId: `inv-${patch.proposalVersionId}`,
  supplierId: `sup-${patch.proposalVersionId}`,
  proposalId: `prop-${patch.proposalVersionId}`,
  proposalCode: 'S1',
  proposalTitle: '主方案',
  supplierVersionNo: 1,
  entryRevision: 1,
  hasInternalCorrection: false,
  latestAvailableVersionId: patch.proposalVersionId,
  hasNewerVersion: false,
  basedOnScopeCorrespondenceId: 'corr-1',
  currency: 'CNY',
  minorUnit: 2,
  taxMode: 'tax_included',
  taxRate: '0.13',
  quoteDate: '2026-12-12',
  validUntil: '2027-01-31',
  isExpired: false,
  deliveryTerms: '60天',
  commercialTerms: { freight: '含运费', installation: '含指导安装' },
  coverTotalMinor: '10000000',
  computedLinesTotalMinor: '10000000',
  completeness: deriveCompletenessFromPurposes([['quote', 'tech_agreement']]),
  latestTechVerdict: 'acceptable',
  lines: [],
  scopeItemIdsAtQuoteTime: [],
  currentScopeItemIds: [],
  appendedItemIds: [],
  ...patch,
});

test('1) 合报 groupCodes 指向多工位、不可擅拆或排名、只计一次，筛 W3 不带出无关博川 7 行且 Excel 覆盖编号完整', async () => {
  const itemW3 = makeTarget('it-w3', 'QY-WJF-NMJ-W3', '深锥浓缩机');
  const itemA61 = makeTarget('it-a61', 'QY-WJF-NMJ-A6-01', '搅拌槽1');
  const itemA62 = makeTarget('it-a62', 'QY-WJF-NMJ-A6-02', '搅拌槽2');

  // 博川：7 条与其他工位相关的多工位合报（均不含 W3）
  const hengyangLines: QuoteLineDto[] = [
    makeLine({
      id: 'hy-g1',
      proposalVersionId: 'ver-hy',
      lineNo: 1,
      supplierItemName: '搅拌槽合报',
      supplierLineTotalMinor: '8000000',
      unitPriceDecimal: null,
      groupCodes: ['QY-WJF-NMJ-A6-01', 'QY-WJF-NMJ-A6-02'],
      itemLinks: [],
    }),
    ...Array.from({ length: 6 }, (_, i) =>
      makeLine({
        id: `hy-g${i + 2}`,
        proposalVersionId: 'ver-hy',
        lineNo: i + 2,
        supplierItemName: `博川无关合报${i + 2}`,
        supplierLineTotalMinor: '5000000',
        unitPriceDecimal: null,
        groupCodes: [`QY-WJF-NMJ-B${i + 1}`, `QY-WJF-NMJ-B${i + 1}-01`],
        itemLinks: [],
      }),
    ),
  ];

  // 竞品厂：分别单报 A6-01 和 A6-02（用于验证合报绝不参与单台排名）
  const peerCol = makeCol({
    proposalVersionId: 'ver-peer',
    supplierName: '竞品厂',
    coverTotalMinor: '20000000',
    computedLinesTotalMinor: '20000000',
    lines: [
      makeLine({
        id: 'peer-a61',
        proposalVersionId: 'ver-peer',
        lineNo: 1,
        supplierItemName: '搅拌槽1',
        supplierLineTotalMinor: '10000000',
        itemLinks: [
          {
            id: 'lk-p1',
            quoteLineId: 'peer-a61',
            projectItemId: 'it-a61',
            itemCode: 'QY-WJF-NMJ-A6-01',
            coverageRole: 'supply_primary',
            offeredQtyRaw: '1 台',
            offeredQtyNum: '1',
            offeredUnit: '台',
          },
        ],
      }),
      makeLine({
        id: 'peer-a62',
        proposalVersionId: 'ver-peer',
        lineNo: 2,
        supplierItemName: '搅拌槽2',
        supplierLineTotalMinor: '10000000',
        itemLinks: [
          {
            id: 'lk-p2',
            quoteLineId: 'peer-a62',
            projectItemId: 'it-a62',
            itemCode: 'QY-WJF-NMJ-A6-02',
            coverageRole: 'supply_primary',
            offeredQtyRaw: '1 台',
            offeredQtyNum: '1',
            offeredUnit: '台',
          },
        ],
      }),
    ],
  });

  const hyCol = makeCol({
    proposalVersionId: 'ver-hy',
    supplierName: '博川矿机',
    coverTotalMinor: '38000000',
    computedLinesTotalMinor: '38000000',
    lines: hengyangLines,
  });

  const metaAll: ColumnScopeMeta = {
    scopeRevisionByItemId: {
      'it-w3': 'rev-it-w3',
      'it-a61': 'rev-it-a61',
      'it-a62': 'rev-it-a62',
    },
    currentScopeItemIds: ['it-w3', 'it-a61', 'it-a62'],
    appendedItemIds: [],
    commercialConditions: [],
    commercialTerms: { freight: '含运费', installation: '含安装' },
  };

  // A) 查看 A6-01 & A6-02：合报出现在两个工位，不可排名，Sheet 1 合价只计一次，Sheet 2 覆盖编号完整
  const multiRes = evaluateComparisonMatrix({
    scopeMode: 'custom_items',
    targetItems: [itemA61, itemA62],
    columns: [hyCol, peerCol],
    columnMetaByVersionId: { 'ver-hy': metaAll, 'ver-peer': metaAll },
    selectedLines: [{ quoteLineId: 'hy-g1' }],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [],
  });

  const cellA61 = multiRes.targetItems[0].cellsByVersionId['ver-hy'];
  const cellA62 = multiRes.targetItems[1].cellsByVersionId['ver-hy'];
  assert.equal(cellA61.status, 'priced_bundle');
  assert.equal(cellA62.status, 'priced_bundle');
  assert.equal(cellA61.comparableMinor, undefined);
  assert.equal(cellA62.comparableMinor, undefined);
  assert.match(cellA61.exclusionReason ?? '', /合报/);
  assert.equal(multiRes.targetItems[0].lowestVersionIds, undefined);
  // 选中合报只计一次金额（8000000），且未经拆分确认不成立
  assert.equal(multiRes.combination.convertedTotalMinor, '8000000');
  assert.equal(multiRes.combination.isCombinationValid, false);
  // 无关的另外 6 条 B 系列合报不得漏入 extraRows
  assert.equal(multiRes.extraRows.length, 0);

  // 仅选 A6-01（缺少 A6-02）时强阻断不可擅拆
  const partialGroupRes = evaluateComparisonMatrix({
    scopeMode: 'custom_items',
    targetItems: [itemA61],
    columns: [hyCol],
    columnMetaByVersionId: { 'ver-hy': metaAll },
    selectedLines: [{ quoteLineId: 'hy-g1' }],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [],
  });
  assert.equal(partialGroupRes.combination.isCombinationValid, false);
  assert.ok(
    partialGroupRes.combination.warnings.some((w) => w.code === 'UNBREAKABLE_BUNDLE_OUT_OF_SCOPE'),
  );

  // Excel 导出验证：Sheet 1 只计一次 80000（第二行写「合报价见首项」），Sheet 2 覆盖编号完整非空
  const wbMulti = new ExcelJS.Workbook();
  const bufMulti = await renderComparisonWorkbook('合报测试', multiRes, { isLive: true });
  await wbMulti.xlsx.load(bufMulti as unknown as ArrayBuffer);
  const ws1 = wbMulti.getWorksheet('并排比价表')!;
  const ws2 = wbMulti.getWorksheet('报价明细台账')!;
  const ws1Text = JSON.stringify(ws1.getSheetValues());
  assert.match(ws1Text, /合报价见首项/);
  assert.equal(ws1.getCell(5, 6).value, 80000);
  // Row 6 is A6-01's tech/source row ('原件：[P.1]'), so A6-02's price row is Row 7
  assert.equal(ws1.getCell(7, 6).value, '（合报价见首项）');
  const hyLedgerRow = ws2.getRow(2);
  assert.equal(hyLedgerRow.getCell(13).value, 'QY-WJF-NMJ-A6-01、QY-WJF-NMJ-A6-02');
  // B 系列 6 条无关合报不得进入 Sheet 2
  assert.doesNotMatch(JSON.stringify(ws2.getSheetValues()), /博川无关合报/);

  // B) 筛选 W3（仅 W3 在 targetItems）：博川 7 行全部不得出现在 extraRows 和 Excel Sheet 1/2！
  const zfCol = makeCol({
    proposalVersionId: 'ver-zf',
    supplierName: '中科',
    coverTotalMinor: '382600000',
    computedLinesTotalMinor: '382600000',
    lines: [
      makeLine({
        id: 'zf-w3',
        proposalVersionId: 'ver-zf',
        lineNo: 1,
        supplierItemName: 'NXZS-18 深锥浓缩机',
        unitPriceDecimal: '842000',
        supplierLineTotalMinor: '84200000',
        computedLineTotalMinor: '84200000',
        itemLinks: [
          {
            id: 'lk-w3',
            quoteLineId: 'zf-w3',
            projectItemId: 'it-w3',
            itemCode: 'QY-WJF-NMJ-W3',
            coverageRole: 'supply_primary',
            offeredQtyRaw: '1 台',
            offeredQtyNum: '1',
            offeredUnit: '台',
          },
        ],
      }),
    ],
  });

  const w3Only = evaluateComparisonMatrix({
    scopeMode: 'custom_items',
    targetItems: [itemW3],
    columns: [zfCol, hyCol],
    columnMetaByVersionId: { 'ver-zf': metaAll, 'ver-hy': metaAll },
    selectedLines: [],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [],
  });
  assert.equal(w3Only.extraRows.length, 0);
  const wbW3 = new ExcelJS.Workbook();
  const bufW3 = await renderComparisonWorkbook('W3筛选导出', w3Only, { isLive: true });
  await wbW3.xlsx.load(bufW3 as unknown as ArrayBuffer);
  const w3Sheet2Text = JSON.stringify(wbW3.getWorksheet('报价明细台账')!.getSheetValues());
  assert.doesNotMatch(w3Sheet2Text, /博川无关合报|搅拌槽合报/);
  assert.match(w3Sheet2Text, /QY-WJF-NMJ-W3/);

  // 前端 coverage.ts 索引合报覆盖 + 筛选重算判定
  const cov = indexCoverage(multiRes.targetItems, [hyCol, peerCol]);
  const hyVendor = cov.vendors.find((v) => v.name === '博川矿机');
  assert.ok(hyVendor?.items.has('it-a61'));
  assert.ok(hyVendor?.items.has('it-a62'));
  assert.equal(matchesOfferedUnion([hyCol], ['it-a61', 'it-a62']), false);
  assert.equal(canReuseEvaluation([hyCol], [hyCol], ['it-a61'], false), false);
});

test('2) 中科 W3 统一组价与主机价口径（84.2 + 276 + 22.4 = 382.6 万），不把主机单价与组价混排', async () => {
  const itemW3 = makeTarget('it-w3', 'QY-WJF-NMJ-W3', '深锥浓缩机');
  const host = makeLine({
    id: 'zf-1',
    proposalVersionId: 'ver-zf',
    lineNo: 1,
    supplierItemName: '深锥浓缩机主机',
    supplierSpecText: 'NXZS-18',
    quantityRaw: '1 台',
    quantityNum: '1',
    unit: '台',
    unitPriceDecimal: '842000',
    supplierLineTotalMinor: '84200000',
    computedLineTotalMinor: '84200000',
    itemLinks: [
      {
        id: 'lk-w3',
        quoteLineId: 'zf-1',
        projectItemId: 'it-w3',
        itemCode: 'QY-WJF-NMJ-W3',
        coverageRole: 'supply_primary',
        offeredQtyRaw: '1 台',
        offeredQtyNum: '1',
        offeredUnit: '台',
      },
    ],
  });
  const tank = makeLine({
    id: 'zf-2',
    proposalVersionId: 'ver-zf',
    lineNo: 2,
    pricingRole: 'separate_fee',
    feeBindingMode: 'mandatory',
    requiredWithQuoteLineId: 'zf-1',
    parentLineNo: 1,
    partKind: 'split',
    costMode: 'additional',
    supplierItemName: '钢槽体',
    unitPriceDecimal: '2760000',
    supplierLineTotalMinor: '276000000',
    computedLineTotalMinor: '276000000',
    itemLinks: [],
  });
  const dosing = makeLine({
    id: 'zf-3',
    proposalVersionId: 'ver-zf',
    lineNo: 3,
    pricingRole: 'separate_fee',
    feeBindingMode: 'mandatory',
    requiredWithQuoteLineId: null,
    parentLineNo: 1,
    partKind: 'accessory',
    costMode: 'additional',
    supplierItemName: '絮凝剂制备投加装置',
    unitPriceDecimal: '224000',
    supplierLineTotalMinor: '22400000',
    computedLineTotalMinor: '22400000',
    itemLinks: [],
  });

  const zfCol = makeCol({
    proposalVersionId: 'ver-zf',
    supplierName: '中科',
    coverTotalMinor: '382600000',
    computedLinesTotalMinor: '382600000',
    lines: [host, tank, dosing],
  });

  const meta: ColumnScopeMeta = {
    scopeRevisionByItemId: { 'it-w3': 'rev-it-w3' },
    currentScopeItemIds: ['it-w3'],
    appendedItemIds: [],
    commercialConditions: [],
    commercialTerms: { freight: '含运费', installation: '含安装' },
  };

  const res = evaluateComparisonMatrix({
    scopeMode: 'custom_items',
    targetItems: [itemW3],
    columns: [zfCol],
    columnMetaByVersionId: { 'ver-zf': meta },
    selectedLines: [{ quoteLineId: 'zf-1' }],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [],
  });

  const cell = res.targetItems[0].cellsByVersionId['ver-zf'];
  assert.equal(cell.lines?.[0].lineTotalMinor, '84200000'); // 主机价
  assert.equal(cell.lines?.[0].groupTotalMinor, '382600000'); // 组价
  assert.equal(cell.lineTotalMinor, '382600000');
  assert.equal(cell.comparableMinor, '382600000');
  assert.equal(cell.unitPriceDecimal, null); // 不把主机单价与组价混排
  assert.match(cell.displayText, /组价 3826000\.00 CNY（主机价 842000\.00）/);
  assert.equal(res.extraRows.length, 0);
  // 选中主机自动带入全部必配分列费用（含通过 parentLineNo 绑定的加药装置）
  assert.equal(res.combination.isCombinationValid, true);
  assert.equal(res.combination.convertedTotalMinor, '382600000');

  // quote-origin explainPrice 口径完全一致
  const explained = explainPrice(host, [host, tank, dosing], undefined, String);
  assert.equal(explained.groupTotal, '382600000');

  // Excel Sheet 1 单价格为 '—'（不与组价混排），合价为 3826000，型号格标「组价含必配 · 主机价 + 另计」；Sheet 2 逐行保留原价且覆盖编号均为 W3
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(
    (await renderComparisonWorkbook('中科W3', res, { isLive: true })) as unknown as ArrayBuffer,
  );
  const ws1 = wb.getWorksheet('并排比价表')!;
  assert.match(String(ws1.getCell(5, 3).value), /组价含必配 · 主机价 842000\.00 CNY \+ 另计 2984000\.00 CNY/);
  assert.equal(ws1.getCell(5, 5).value, '—');
  assert.equal(ws1.getCell(5, 6).value, 3826000);
  const ws2 = wb.getWorksheet('报价明细台账')!;
  assert.equal(ws2.rowCount, 4); // 表头 + 3 行明细
  assert.equal(ws2.getRow(2).getCell(11).value, 842000);
  assert.equal(ws2.getRow(3).getCell(11).value, 2760000);
  assert.equal(ws2.getRow(4).getCell(11).value, 224000);
  assert.equal(ws2.getRow(2).getCell(13).value, 'QY-WJF-NMJ-W3');
  assert.equal(ws2.getRow(3).getCell(13).value, 'QY-WJF-NMJ-W3');
  assert.equal(ws2.getRow(4).getCell(13).value, 'QY-WJF-NMJ-W3');

  // 一家带额外厂家配套（partKind=accessory）而另一家不带时，禁止误判「最低价」；仅有厂家分解（partKind=split）仍可正常比价
  const barePeer = makeCol({
    proposalVersionId: 'ver-peer',
    supplierName: '对比厂',
    coverTotalMinor: '98000000',
    computedLinesTotalMinor: '98000000',
    lines: [
      makeLine({
        id: 'peer-1',
        proposalVersionId: 'ver-peer',
        lineNo: 1,
        supplierItemName: '深锥浓缩机',
        quantityRaw: '1 台',
        quantityNum: '1',
        unit: '台',
        unitPriceDecimal: '980000',
        supplierLineTotalMinor: '98000000',
        computedLineTotalMinor: '98000000',
        itemLinks: host.itemLinks,
      }),
    ],
  });
  const mismatch = evaluateComparisonMatrix({
    scopeMode: 'custom_items',
    targetItems: [itemW3],
    columns: [zfCol, barePeer],
    columnMetaByVersionId: { 'ver-zf': meta, 'ver-peer': meta },
    selectedLines: [],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [],
  });
  assert.deepEqual(mismatch.targetItems[0].lowestVersionIds, ['ver-peer']);
  assert.ok(
    mismatch.targetItems[0].cellsByVersionId['ver-peer'].riskFlags?.some(
      (f) => f.code === 'EXTRA_ACCESSORY',
    ),
    'v2.5 口径差异照常排名并带醒目 EXTRA_ACCESSORY 风险牌',
  );
  // 两家各自带不同厂家自定义配套（partKind=accessory）时，也不得默认口径相同并评出最低价
  const peerWithOwnAccessory = makeCol({
    proposalVersionId: 'ver-peer-acc',
    supplierName: '自带配套厂',
    coverTotalMinor: '101000000',
    computedLinesTotalMinor: '101000000',
    lines: [
      makeLine({
        id: 'peer-host',
        proposalVersionId: 'ver-peer-acc',
        lineNo: 1,
        supplierItemName: '深锥浓缩机',
        quantityRaw: '1 台',
        quantityNum: '1',
        unit: '台',
        unitPriceDecimal: '980000',
        supplierLineTotalMinor: '98000000',
        computedLineTotalMinor: '98000000',
        itemLinks: host.itemLinks,
      }),
      makeLine({
        id: 'peer-acc',
        proposalVersionId: 'ver-peer-acc',
        lineNo: 2,
        supplierItemName: '电控柜',
        pricingRole: 'separate_fee',
        feeBindingMode: 'mandatory',
        requiredWithQuoteLineId: 'peer-host',
        parentLineNo: 1,
        partKind: 'accessory',
        costMode: 'additional',
        quantityRaw: '1 台',
        quantityNum: '1',
        unit: '台',
        unitPriceDecimal: '30000',
        supplierLineTotalMinor: '3000000',
        computedLineTotalMinor: '3000000',
        itemLinks: [],
      }),
    ],
  });
  const bothAccessories = evaluateComparisonMatrix({
    scopeMode: 'custom_items',
    targetItems: [itemW3],
    columns: [zfCol, peerWithOwnAccessory],
    columnMetaByVersionId: { 'ver-zf': meta, 'ver-peer-acc': meta },
    selectedLines: [],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [],
  });
  assert.deepEqual(bothAccessories.targetItems[0].lowestVersionIds, ['ver-peer-acc']);
  assert.ok(
    bothAccessories.targetItems[0].cellsByVersionId['ver-peer-acc'].riskFlags?.some(
      (f) => f.code === 'EXTRA_ACCESSORY',
    ),
    'v2.5 各自自带配套照常排名并带醒目 EXTRA_ACCESSORY 风险牌',
  );
  // 去掉 accessory（仅保留 split 钢槽体），两家口径一致，可正常评出最低价
  const splitOnlyCol = { ...zfCol, lines: [host, tank] };
  const comparableSplit = evaluateComparisonMatrix({
    scopeMode: 'custom_items',
    targetItems: [itemW3],
    columns: [splitOnlyCol, barePeer],
    columnMetaByVersionId: { 'ver-zf': meta, 'ver-peer': meta },
    selectedLines: [],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [],
  });
  assert.deepEqual(comparableSplit.targetItems[0].lowestVersionIds, ['ver-peer']);
});

test('3) integrityHold 不可比、不可组合，在比较、导出与前端覆盖中醒目显示原因', async () => {
  const item = makeTarget('it-1', 'QY-01', '压滤机');
  const heldReason = '原表 109 行，开发库实存 104 行，缺 2 行共差 48.10 万元';
  const heldCol = makeCol({
    proposalVersionId: 'ver-held',
    supplierName: '博川矿机',
    integrityHold: heldReason,
    lines: [
      makeLine({
        id: 'ln-held',
        proposalVersionId: 'ver-held',
        supplierLineTotalMinor: '9000000',
        unitPriceDecimal: '90000',
        itemLinks: [
          {
            id: 'lk-h',
            quoteLineId: 'ln-held',
            projectItemId: 'it-1',
            itemCode: 'QY-01',
            coverageRole: 'supply_primary',
            offeredQtyRaw: '1 台',
            offeredQtyNum: '1',
            offeredUnit: '台',
          },
        ],
      }),
    ],
  });
  const okCol = makeCol({
    proposalVersionId: 'ver-ok',
    supplierName: '合规厂',
    lines: [
      makeLine({
        id: 'ln-ok',
        proposalVersionId: 'ver-ok',
        supplierLineTotalMinor: '12000000',
        unitPriceDecimal: '120000',
        itemLinks: [
          {
            id: 'lk-o',
            quoteLineId: 'ln-ok',
            projectItemId: 'it-1',
            itemCode: 'QY-01',
            coverageRole: 'supply_primary',
            offeredQtyRaw: '1 台',
            offeredQtyNum: '1',
            offeredUnit: '台',
          },
        ],
      }),
    ],
  });
  const meta: ColumnScopeMeta = {
    scopeRevisionByItemId: { 'it-1': 'rev-it-1' },
    currentScopeItemIds: ['it-1'],
    appendedItemIds: [],
    commercialConditions: [],
    commercialTerms: { freight: '含', installation: '含' },
  };

  const res = evaluateComparisonMatrix({
    scopeMode: 'selected_union',
    targetItems: [item],
    columns: [heldCol, okCol],
    columnMetaByVersionId: { 'ver-held': meta, 'ver-ok': meta },
    selectedLines: [{ quoteLineId: 'ln-held' }],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [],
  });

  const heldCell = res.targetItems[0].cellsByVersionId['ver-held'];
  assert.equal(heldCell.comparableMinor, undefined);
  assert.equal(heldCell.exclusionReason, heldReason);
  assert.equal(res.targetItems[0].lowestVersionIds, undefined);
  assert.equal(res.combination.isCombinationValid, false);
  assert.ok(res.combination.warnings.some((w) => w.severity === 'error' && w.message.includes(heldReason)));

  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(
    (await renderComparisonWorkbook('完整性拦截', res, { isLive: true })) as unknown as ArrayBuffer,
  );
  const ws1Text = JSON.stringify(wb.getWorksheet('并排比价表')!.getSheetValues());
  assert.match(ws1Text, /整单待核·不可比不可锁/);
  assert.match(ws1Text, /原表 109 行/);
  assert.match(ws1Text, /整单完整性核验/);
});

test('4) 资料挂接仅呈现原件齐套事实（绝不冒充技术已满足），且导出 Excel 不再含技术审查结论行', async () => {
  const fullDocs = deriveCompletenessFromPurposes([['quote', 'tech_agreement']]);
  const docStatus = docAttachmentStatus(fullDocs);
  assert.equal(docStatus.complete, true);
  assert.equal(docStatus.label, '资料：已附报价及技术资料，内容另核');
  assert.doesNotMatch(docStatus.label, /技术已满足/);

  const item = makeTarget('it-1', 'P1', '渣浆泵');
  const col = makeCol({
    proposalVersionId: 'ver-unreviewed',
    supplierName: '未审查厂',
    latestTechVerdict: null,
    lines: [
      makeLine({
        id: 'ln-1',
        proposalVersionId: 'ver-unreviewed',
        itemLinks: [
          {
            id: 'lk-1',
            quoteLineId: 'ln-1',
            projectItemId: 'it-1',
            itemCode: 'P1',
            coverageRole: 'supply_primary',
            offeredQtyRaw: '1 台',
            offeredQtyNum: '1',
            offeredUnit: '台',
          },
        ],
      }),
    ],
  });
  const res = evaluateComparisonMatrix({
    scopeMode: 'selected_union',
    targetItems: [item],
    columns: [col],
    columnMetaByVersionId: {},
    selectedLines: [],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [],
  });
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(
    (await renderComparisonWorkbook('资料与技术分离', res, { isLive: true })) as unknown as ArrayBuffer,
  );
  const ws1Text = JSON.stringify(wb.getWorksheet('并排比价表')!.getSheetValues());
  assert.match(ws1Text, /资料挂接/);
  assert.match(ws1Text, /已附报价及技术资料，内容另核/);
  assert.doesNotMatch(ws1Text, /资料挂接与有效期/);
  assert.doesNotMatch(ws1Text, /技术审查结论/);
  assert.doesNotMatch(ws1Text, /技术已满足/);
});

test('5) 整单问题只归整单提示，不误显为多行独立技术偏差；同时保留真实单行偏差与阻断安全性', async () => {
  const item1 = makeTarget('it-1', 'A1', '球磨机');
  const item2 = makeTarget('it-2', 'A2', '浮选机');
  const item3 = makeTarget('it-3', 'A3', '分级机');

  // 模拟 DB v2_review_level：存在整单 blocking 待澄清，导致 3 行 deviationLevel 均被提升，
  // 其中仅第 2 行有真实单行偏差（deviationNote 非空且为 major_deviation），第 1、3 行本身无单行偏差。
  const col = makeCol({
    proposalVersionId: 'ver-whole',
    supplierName: '整单待澄清厂',
    coverTotalMinor: '30000000',
    computedLinesTotalMinor: '30000000',
    lines: [
      makeLine({
        id: 'ln-1',
        proposalVersionId: 'ver-whole',
        lineNo: 1,
        deviationLevel: 'pending_clarify',
        recordedLevel: 'normal',
        deviationNote: null,
        itemLinks: [
          {
            id: 'lk-1',
            quoteLineId: 'ln-1',
            projectItemId: 'it-1',
            itemCode: 'A1',
            coverageRole: 'supply_primary',
            offeredQtyRaw: '1 台',
            offeredQtyNum: '1',
            offeredUnit: '台',
          },
        ],
      }),
      makeLine({
        id: 'ln-2',
        proposalVersionId: 'ver-whole',
        lineNo: 2,
        deviationLevel: 'major_deviation',
        recordedLevel: 'normal',
        deviationNote: '少报 1 台备用机',
        itemLinks: [
          {
            id: 'lk-2',
            quoteLineId: 'ln-2',
            projectItemId: 'it-2',
            itemCode: 'A2',
            coverageRole: 'supply_primary',
            offeredQtyRaw: '1 台',
            offeredQtyNum: '1',
            offeredUnit: '台',
          },
        ],
      }),
      makeLine({
        id: 'ln-3',
        proposalVersionId: 'ver-whole',
        lineNo: 3,
        deviationLevel: 'pending_clarify',
        recordedLevel: 'conforming',
        deviationNote: null,
        itemLinks: [
          {
            id: 'lk-3',
            quoteLineId: 'ln-3',
            projectItemId: 'it-3',
            itemCode: 'A3',
            coverageRole: 'supply_primary',
            offeredQtyRaw: '1 台',
            offeredQtyNum: '1',
            offeredUnit: '台',
          },
        ],
      }),
    ],
  });

  const wholeLevel = detectWholeOfferIssueLevel(col);
  assert.equal(wholeLevel, 'pending_clarify');
  assert.equal(effectiveLineDisplayDeviation(col.lines[0], wholeLevel), 'normal');
  assert.equal(effectiveLineDisplayDeviation(col.lines[1], wholeLevel), 'major_deviation');
  assert.equal(effectiveLineDisplayDeviation(col.lines[2], wholeLevel), 'conforming');

  const meta: ColumnScopeMeta = {
    scopeRevisionByItemId: { 'it-1': 'rev-it-1', 'it-2': 'rev-it-2', 'it-3': 'rev-it-3' },
    currentScopeItemIds: ['it-1', 'it-2', 'it-3'],
    appendedItemIds: [],
    commercialConditions: [],
    commercialTerms: { freight: '含', installation: '含' },
  };
  const res = evaluateComparisonMatrix({
    scopeMode: 'selected_union',
    targetItems: [item1, item2, item3],
    columns: [col],
    columnMetaByVersionId: { 'ver-whole': meta },
    selectedLines: [],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [],
  });

  // 第 1、3 行不被误显为独立偏差；v2.5 下保留价格参评能力，以整单风险牌与组合/定标阻断提示
  const c1 = res.targetItems[0].cellsByVersionId['ver-whole'];
  const c2 = res.targetItems[1].cellsByVersionId['ver-whole'];
  const c3 = res.targetItems[2].cellsByVersionId['ver-whole'];
  assert.equal(c1.lines?.[0].deviationLevel, 'normal');
  assert.equal(c1.rankAmountMinor, '10000000');
  assert.ok(c1.riskFlags?.some((f) => f.code === 'WHOLE_OFFER_PENDING'));
  assert.ok(c1.combinationBlockers?.includes('整单待澄清'));
  assert.equal(c2.lines?.[0].deviationLevel, 'major_deviation');
  assert.ok(c2.riskFlags?.some((f) => f.code === 'LINE_MAJOR_DEVIATION'));
  assert.equal(c3.lines?.[0].deviationLevel, 'conforming');
  assert.ok(c3.riskFlags?.some((f) => f.code === 'WHOLE_OFFER_PENDING'));

  // Excel Sheet 2 只在第 2 行标偏差，第 1、3 行技术偏差列为空
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(
    (await renderComparisonWorkbook('整单隔离', res, { isLive: true })) as unknown as ArrayBuffer,
  );
  const ws2 = wb.getWorksheet('报价明细台账')!;
  assert.equal(ws2.getRow(2).getCell(15).value, '');
  assert.match(String(ws2.getRow(3).getCell(15).value), /偏差 · 少报 1 台备用机/);
  assert.equal(ws2.getRow(4).getCell(15).value, '');
});

test('6) 手录厂家分解/配套层级、绑定主机、计价归属与多工位合报往返无损，无 origins 也能构树', () => {
  const host: ManualHierarchyRowLike = {
    localKey: 'k1',
    sourceLineId: 'srv-host',
    parentLineKey: null,
    partKind: null,
    costMode: null,
    groupCodes: [],
    simpleKind: 'single_item',
    feeBindingMode: 'independent',
  };
  const splitChild: ManualHierarchyRowLike = {
    localKey: 'k2',
    sourceLineId: null,
    parentLineKey: 'k1',
    partKind: 'split',
    ...applyCostModeToDraft('additional', 'single_item'),
    groupCodes: [],
  };
  const nestedSub: ManualHierarchyRowLike = {
    localKey: 'k3',
    sourceLineId: null,
    parentLineKey: 'k2',
    partKind: 'accessory',
    ...applyCostModeToDraft('included', 'included_in_line'),
    groupCodes: [],
  };
  const grouped: ManualHierarchyRowLike = {
    localKey: 'k4',
    sourceLineId: null,
    parentLineKey: null,
    partKind: null,
    costMode: null,
    groupCodes: ['QY-A6-01', 'QY-A6-02'],
    simpleKind: 'single_item',
    feeBindingMode: 'independent',
  };

  // 子项插入在子树末尾、深度与祖先计算正确
  const rows = insertChildAfterSubtree(
    insertChildAfterSubtree([host, grouped], 'k1', splitChild),
    'k2',
    nestedSub,
  );
  assert.deepEqual(
    rows.map((r) => r.localKey),
    ['k1', 'k2', 'k3', 'k4'],
  );
  const h = computeDraftHierarchy(rows);
  assert.equal(h.depthByKey.get('k1'), 0);
  assert.equal(h.depthByKey.get('k2'), 1);
  assert.equal(h.depthByKey.get('k3'), 2);
  assert.equal(h.rootKeyByKey.get('k3'), 'k1');

  // 序列化：输出 parentLineNo / partKind / costMode / groupCodes，并自动同步宿主绑定
  const serialized = serializeManualLineRelations(rows);
  assert.equal(serialized.error, undefined);
  assert.equal(serialized.relations[1].parentLineNo, 1);
  assert.equal(serialized.relations[1].partKind, 'split');
  assert.equal(serialized.relations[1].costMode, 'additional');
  assert.equal(serialized.relations[1].requiredWithQuoteLineId, 'srv-host');
  assert.equal(serialized.relations[2].parentLineNo, 2);
  assert.equal(serialized.relations[2].partKind, 'accessory');
  assert.equal(serialized.relations[2].costMode, 'included');
  assert.equal(serialized.relations[2].includedInQuoteLineId, 'srv-host');
  assert.deepEqual(serialized.relations[3].groupCodes, ['QY-A6-01', 'QY-A6-02']);

  // 删除中间父行 k2：k3 自动上挂到 k1，不产生悬空 parentLineKey
  const afterDelete = removeRowsPreservingChildren(rows, new Set(['k2']));
  assert.equal(afterDelete.find((r) => r.localKey === 'k3')?.parentLineKey, 'k1');

  // 循环归属拦截
  const cyclic = serializeManualLineRelations([
    { ...host, parentLineKey: 'k2', partKind: 'split', costMode: 'included' },
    splitChild,
  ]);
  assert.match(cyclic.error ?? '', /循环/);

  // 无 ReviewSheet origins 时，直接凭 QuoteLineDto 新字段就能回填编辑区并构建报价树！
  const manualDtoLines: QuoteLineDto[] = [
    makeLine({
      id: 'm1',
      proposalVersionId: 'v-manual',
      lineNo: 1,
      supplierItemName: 'W3 主机',
      supplierLineTotalMinor: '84200000',
      itemLinks: [
        {
          id: 'lk-m1',
          quoteLineId: 'm1',
          projectItemId: 'it-w3',
          itemCode: 'QY-W3',
          coverageRole: 'supply_primary',
          offeredQtyRaw: '1 台',
          offeredQtyNum: '1',
          offeredUnit: '台',
        },
      ],
    }),
    makeLine({
      id: 'm2',
      proposalVersionId: 'v-manual',
      lineNo: 2,
      pricingRole: 'separate_fee',
      feeBindingMode: 'mandatory',
      parentLineNo: 1,
      partKind: 'split',
      costMode: 'additional',
      supplierItemName: '钢槽体',
      supplierLineTotalMinor: '276000000',
      itemLinks: [],
    }),
    makeLine({
      id: 'm3',
      proposalVersionId: 'v-manual',
      lineNo: 3,
      pricingRole: 'included_in_line',
      parentLineNo: 2,
      partKind: 'accessory',
      costMode: 'included',
      supplierItemName: '桥架扶手',
      supplierLineTotalMinor: null,
      itemLinks: [],
    }),
    makeLine({
      id: 'm4',
      proposalVersionId: 'v-manual',
      lineNo: 4,
      supplierItemName: '搅拌槽合报',
      supplierLineTotalMinor: '8000000',
      groupCodes: ['QY-A6-01', 'QY-A6-02'],
      itemLinks: [],
    }),
  ];

  const hydrated = hydrateManualLineRelations(manualDtoLines, ['a1', 'a2', 'a3', 'a4']);
  assert.equal(hydrated[1].parentLineKey, 'a1');
  assert.equal(hydrated[1].partKind, 'split');
  assert.equal(hydrated[1].costMode, 'additional');
  assert.equal(hydrated[2].parentLineKey, 'a2');
  assert.equal(hydrated[2].partKind, 'accessory');
  assert.equal(hydrated[2].costMode, 'included');
  assert.deepEqual(hydrated[3].groupCodes, ['QY-A6-01', 'QY-A6-02']);

  assert.equal(originHierarchyMeta(undefined, manualDtoLines[2]).partLabel, '厂家配套');
  assert.equal(originHierarchyMeta(undefined, manualDtoLines[2]).costLabel, '已含');

  const projectItems = [
    { id: 'it-w3', parentId: null, itemCode: 'QY-W3', itemKind: 'demand' },
    { id: 'it-a61', parentId: null, itemCode: 'QY-A6-01', itemKind: 'demand' },
    { id: 'it-a62', parentId: null, itemCode: 'QY-A6-02', itemKind: 'demand' },
  ] as ProjectItemDto[];
  const tree = quoteEquipment(manualDtoLines, projectItems, undefined, []);
  assert.deepEqual(tree.ancestorsByLineId.get('m3'), ['m1', 'm2']);
  assert.equal(tree.roots.find((r) => r.item?.id === 'it-a61')?.line?.id, 'm4');
  assert.equal(tree.roots.find((r) => r.item?.id === 'it-a62')?.sharedLine?.id, 'm4');
});
