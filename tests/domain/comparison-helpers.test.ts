import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type {
  ComparisonColumnView,
  ComparisonMatrixRow,
  QuoteLineDto,
} from '../../shared/api.interface';
import { deriveCompletenessFromPurposes } from '../../server/domain';
import type { ReviewTask } from '../../shared/review';
import {
  collectDescendantParts,
  COMPARISON_COMMERCIAL_FIELDS,
  describePanoramaPrice,
  filterOpenVersionTasks,
  getComparisonFieldTaskInfo,
  pickPopupFocusForRisk,
  resolveActiveSnapshotReviews,
  resolveLiveExportScope,
  riskFlagButtonClass,
  summarizeComparisonColumn,
} from '../../client/src/pages/workbench/comparison-helpers';

const makeLine = (
  patch: Partial<QuoteLineDto> & { id: string; lineNo: number; supplierItemName: string },
): QuoteLineDto => ({
  proposalVersionId: 'ver-1',
  responseType: 'offered',
  pricingRole: 'single_item',
  bundleBreakable: 'no',
  includedInQuoteLineId: null,
  supplierSpecText: null,
  quantityRaw: '1',
  quantityNum: '1',
  unit: '台',
  unitPriceDecimal: null,
  supplierLineTotalMinor: '10000',
  computedLineTotalMinor: '10000',
  hasLineCalcDiff: false,
  sourceDocumentId: null,
  sourcePageRef: null,
  techNote: null,
  deviationNote: null,
  conditionNote: null,
  itemLinks: [],
  ...patch,
});

const makeColumn = (lines: QuoteLineDto[]): ComparisonColumnView => ({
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
  currency: 'USD',
  minorUnit: 2,
  taxMode: 'tax_included',
  taxRate: '0.13',
  quoteDate: '2026-12-21',
  validUntil: null,
  isExpired: false,
  deliveryTerms: '60天',
  commercialTerms: { paymentTerms: '30%预付' },
  coverTotalMinor: '10000',
  computedLinesTotalMinor: '10000',
  completeness: deriveCompletenessFromPurposes([['quote', 'tech_agreement']]),
  latestTechVerdict: 'applicable',
  lines,
  scopeItemIdsAtQuoteTime: ['it-1'],
  currentScopeItemIds: ['it-1'],
  appendedItemIds: [],
});

test('collectDescendantParts 统一递归收集多级厂家分解与配套，防环且按原行序', () => {
  const lines: QuoteLineDto[] = [
    makeLine({ id: 'host', lineNo: 1, supplierItemName: '球磨机' }),
    makeLine({ id: 'split-1', lineNo: 2, supplierItemName: '筒体', parentLineNo: 1, partKind: 'split' }),
    makeLine({ id: 'sub-1', lineNo: 3, supplierItemName: '衬板', parentLineNo: 2, partKind: 'split' }),
    makeLine({ id: 'acc-1', lineNo: 4, supplierItemName: '主电机', parentLineNo: 1, partKind: 'accessory' }),
  ];
  const parts = collectDescendantParts(lines, undefined, 'host');
  assert.deepEqual(
    parts.map((p) => [p.line.id, p.depth]),
    [
      ['split-1', 1],
      ['sub-1', 2],
      ['acc-1', 1],
    ],
  );
  assert.deepEqual(collectDescendantParts(lines, undefined, 'missing'), []);
});

test('summarizeComparisonColumn 明细与全景共用口径：识别原表填零参考价且不伪造金额', () => {
  const zeroLine = makeLine({
    id: 'ln-zero',
    lineNo: 1,
    supplierItemName: '搅拌槽',
    supplierLineTotalMinor: '0',
    computedLineTotalMinor: '0',
    itemLinks: [{ id: 'lk-1', quoteLineId: 'ln-zero', projectItemId: 'it-1', coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }],
  });
  const col = makeColumn([zeroLine]);
  const row: ComparisonMatrixRow = {
    projectItemId: 'it-1',
    parentId: null,
    itemCode: 'A1',
    itemKind: 'demand',
    name: '搅拌槽',
    quantityRaw: '1',
    quantityNum: '1',
    unit: '台',
    categoryPath: null,
    packageName: null,
    currentRevisionId: null,
    currentRevisionNo: 1,
    cellsByVersionId: {
      'ver-1': {
        inScopeAtQuoteTime: true,
        inCurrentScope: true,
        isAppended: false,
        requirementChangedSinceScope: false,
        status: 'priced_single',
        matchingLineIds: ['ln-zero'],
        displayText: '0',
        lineTotalMinor: '0',
        lines: [
          {
            quoteLineId: 'ln-zero',
            pricingRole: 'single_item',
            feeBindingMode: 'independent',
            requiredWithQuoteLineId: null,
            deviationLevel: 'normal',
            supplierItemName: '搅拌槽',
            specText: null,
            quantityRaw: '1',
            unitPriceDecimal: null,
            lineTotalMinor: '0',
            displayText: '0',
          },
        ],
      },
    },
  };
  const sum = summarizeComparisonColumn(col, [row], [row], {
    'ln-zero': { order: 1, code: 'A1', originalMinor: '0', kind: 'zero' },
  });
  assert.equal(sum.hasUnpriced, true);
  assert.equal(sum.amountMinor, null);
});

test('describePanoramaPrice 统一全景格展示：区分合报价/整套价/主项+另计/单价及外币前缀', () => {
  const col = makeColumn([
    makeLine({ id: 'ln-group', lineNo: 1, supplierItemName: '合报项', groupCodes: ['A1', 'A2'] }),
  ]);
  const baseRow = (cell: ComparisonMatrixRow['cellsByVersionId'][string]): ComparisonMatrixRow => ({
    projectItemId: 'it-1',
    parentId: null,
    itemCode: 'A1',
    itemKind: 'demand',
    name: '设备',
    quantityRaw: '1',
    quantityNum: '1',
    unit: '台',
    categoryPath: null,
    packageName: null,
    currentRevisionId: null,
    currentRevisionNo: 1,
    cellsByVersionId: { 'ver-1': cell },
  });

  const bundleRow = baseRow({
    inScopeAtQuoteTime: true,
    inCurrentScope: true,
    isAppended: false,
    requirementChangedSinceScope: false,
    status: 'priced_bundle',
    matchingLineIds: ['ln-group'],
    displayText: '合报',
  });
  assert.equal(describePanoramaPrice(bundleRow, col).text, '合报价');

  const splitAddonRow = baseRow({
    inScopeAtQuoteTime: true,
    inCurrentScope: true,
    isAppended: false,
    requirementChangedSinceScope: false,
    status: 'priced_single',
    matchingLineIds: ['ln-1'],
    lineTotalMinor: '100000',
    displayText: '1000',
    lines: [
      {
        quoteLineId: 'ln-1',
        pricingRole: 'single_item',
        feeBindingMode: 'independent',
        requiredWithQuoteLineId: null,
        deviationLevel: 'normal',
        supplierItemName: '主机',
        specText: null,
        quantityRaw: '1',
        unitPriceDecimal: null,
        lineTotalMinor: '100000',
        groupTotalMinor: '125000',
        displayText: '1000',
      },
    ],
  });
  const addonDisplay = describePanoramaPrice(splitAddonRow, col);
  assert.equal(addonDisplay.text, '主 USD 1,000');
  assert.equal(addonDisplay.subtext, '+另 USD 250');
  assert.ok(addonDisplay.titleDetail?.includes('合计 USD 1,250'));

  const unitOnlyRow = baseRow({
    inScopeAtQuoteTime: true,
    inCurrentScope: true,
    isAppended: false,
    requirementChangedSinceScope: false,
    status: 'unpriced_pending',
    matchingLineIds: ['ln-u'],
    unitPriceDecimal: '500.000000',
    displayText: '单价 500',
  });
  assert.equal(describePanoramaPrice(unitOnlyRow, col).text, 'USD 500/单');

  // 商务条款字典共享验证（已移除人工技术审查结论行，仅保留资料挂接与商务条款）
  const taxField = COMPARISON_COMMERCIAL_FIELDS.find((f) => f.key === 'tax');
  assert.equal(taxField?.read(col), '含税 13%');
  const docsField = COMPARISON_COMMERCIAL_FIELDS.find((f) => f.key === 'docs');
  assert.equal(docsField?.read(col), '已附报价及技术资料，内容另核');
  assert.equal(
    COMPARISON_COMMERCIAL_FIELDS.find((f) => f.key === 'techReview'),
    undefined,
    '比价商务条款字典不再包含技术审查结论行',
  );
});

test('工作台简化护栏：移除人工技审弹窗、第二比价快照页、LetterStudio 与界面黑话', () => {
  const root = path.resolve(process.cwd());
  for (const removed of [
    'client/src/pages/workbench/QuoteTechVerdictPopover.tsx',
    'client/src/pages/workbench/ComparisonPanel.tsx',
    'client/src/pages/workbench/LetterStudio.tsx',
    'client/src/pages/workbench/LetterStudioHost.tsx',
  ]) {
    assert.equal(fs.existsSync(path.join(root, removed)), false, `${removed} 应已物理删除`);
  }
  const mountedFiles = [
    'client/src/pages/overview/index.tsx',
    'client/src/pages/workbench/index.tsx',
    'client/src/pages/workbench/QuoteSheetWorkspace.tsx',
    'client/src/pages/workbench/QuoteRead.tsx',
    'client/src/pages/workbench/UnifiedComparisonTable.tsx',
    'client/src/pages/workbench/QuoteMatrix.tsx',
    'client/src/pages/workbench/Awards.tsx',
    'client/src/pages/workbench/ClarificationModal.tsx',
    'client/src/pages/workbench/ReviewDesk.tsx',
    'client/src/pages/workbench/useAgreement.tsx',
    'client/src/pages/workbench/NextRoundModal.tsx',
  ];
  for (const rel of mountedFiles) {
    const src = fs.readFileSync(path.join(root, rel), 'utf8');
    assert.doesNotMatch(src, /QuoteTechVerdictPopover/, `${rel} 不得引用 QuoteTechVerdictPopover`);
    assert.doesNotMatch(src, /<LetterStudioHost\b/, `${rel} 不得挂载 LetterStudioHost`);
    assert.doesNotMatch(src, /技术审查结论/, `${rel} 不得渲染技术审查结论`);
    assert.doesNotMatch(src, /组合试算与快照/, `${rel} 不得保留组合试算与快照入口`);
  }
  for (const rel of [
    'client/src/pages/overview/index.tsx',
    'client/src/pages/projects/index.tsx',
  ]) {
    const src = fs.readFileSync(path.join(root, rel), 'utf8');
    assert.doesNotMatch(src, /评审依据|原表核验/, `${rel} 不得暴露晦涩黑话（评审依据/原表核验）`);
  }
  const matrixSrc = fs.readFileSync(
    path.join(root, 'client/src/pages/workbench/QuoteMatrix.tsx'),
    'utf8',
  );
  assert.doesNotMatch(matrixSrc, /调整询价/, 'QuoteMatrix.tsx 不得残留已下线的调整询价入口');
  const tableSrc = fs.readFileSync(
    path.join(root, 'client/src/pages/workbench/UnifiedComparisonTable.tsx'),
    'utf8',
  );
  assert.match(tableSrc, /MISSING_TECH_AGREEMENT/, 'UnifiedComparisonTable.tsx 应在单元格层过滤列级缺技术协议徽章');
  assert.match(tableSrc, /WHOLE_OFFER_BLOCKING/, 'UnifiedComparisonTable.tsx 应在单元格层过滤列级整单徽章');

  // 0050 + 业内最佳实践护栏（SWR + keepPreviousData + 无死按钮 + 无残留 staleTime: 0）
  const appSrc = fs.readFileSync(path.join(root, 'client/src/app.tsx'), 'utf8');
  assert.match(appSrc, /staleTime:\s*30_000/, 'app.tsx 应采用标准 30s SWR 保鲜窗口');
  assert.match(appSrc, /gcTime:\s*15\s*\*\s*60_000/, 'app.tsx 应保留 15 分钟内存缓存供 0ms 回访');
  assert.match(appSrc, /refetchOnWindowFocus:\s*true/, 'app.tsx 应开启窗口聚焦静默刷新以同步外部 AI/MCP 写入');
  assert.match(
    appSrc,
    /if\s*\(!configuredQueryClients\.has\(queryClient\)\)[\s\S]*?setDefaultOptions/,
    'app.tsx 应在首屏子组件挂载前同步设置 QueryClient 默认项，不可退回 useEffect',
  );
  assert.doesNotMatch(
    matrixSrc,
    /comparison-eval-union[\s\S]{0,400}staleTime:\s*0/,
    'QuoteMatrix.tsx 不得将 comparison-eval-union 硬编码为 staleTime: 0',
  );
  const awardsSrc = fs.readFileSync(
    path.join(root, 'client/src/pages/workbench/Awards.tsx'),
    'utf8',
  );
  assert.doesNotMatch(awardsSrc, /按试算组合重询/, 'Awards.tsx 不得残留已下线的重询废按钮');
  const itemsSrc = fs.readFileSync(path.join(root, 'client/src/pages/items/index.tsx'), 'utf8');
  assert.doesNotMatch(itemsSrc, /staleTime:\s*0/, 'items/index.tsx 不得强行禁用 SWR 缓存');
  const mig0050Path = path.join(root, 'database/migrations/0050_query_performance_optimization.sql');
  assert.equal(fs.existsSync(mig0050Path), true, '0050_query_performance_optimization.sql 必须存在');
  const mig0050Sql = fs.readFileSync(mig0050Path, 'utf8');
  assert.doesNotMatch(mig0050Sql, /\bDO\s+\$\$/i, '0050 迁移禁止使用 DO $$ 匿名块');

  // 厂家多报项无黄底横幅护栏
  const originSrc = fs.readFileSync(
    path.join(root, 'client/src/pages/workbench/quote-origin.ts'),
    'utf8',
  );
  const quoteReadSrc = fs.readFileSync(
    path.join(root, 'client/src/pages/workbench/QuoteRead.tsx'),
    'utf8',
  );
  assert.match(originSrc, /outside:\s*'厂家多报'/, 'quote-origin.ts 应将 outside 标签统一为厂家多报');
  assert.doesNotMatch(quoteReadSrc, /eq-ool-banner|清单外另报/, 'QuoteRead.tsx 不得残留黄底横幅或清单外另报文案');
  assert.doesNotMatch(tableSrc, /清单外另报/, 'UnifiedComparisonTable.tsx 不得残留清单外另报旧文案');
});

test('高风险护栏：筛选零行禁止导出全项目，冻结快照严格隔离实时摘录缓存', () => {
  const blocked = resolveLiveExportScope({
    hasClientFilter: true,
    filteredDemandItemIds: [],
    effectiveScopeMode: 'selected_union',
  });
  assert.equal(blocked.allowed, false);

  const allowedFiltered = resolveLiveExportScope({
    hasClientFilter: true,
    filteredDemandItemIds: ['it-1'],
    effectiveScopeMode: 'single_package',
    effectivePackageId: 'pkg-1',
  });
  assert.deepEqual(allowedFiltered, {
    allowed: true,
    scopeMode: 'custom_items',
    customItemIds: ['it-1'],
    packageId: undefined,
  });

  const liveCache = { 'ver-1': { fields: [], suggestions: [] } };
  assert.equal(resolveActiveSnapshotReviews({ id: 'scn-1' }, liveCache), undefined);
  assert.equal(resolveActiveSnapshotReviews(null, liveCache), liveCache);
});

test('CSS 护栏：.comparison-zoom 归口 comparison-toolbar.css，打印列宽不被屏幕规则覆写', () => {
  const root = path.resolve(process.cwd());
  const procCss = fs.readFileSync(path.join(root, 'client/src/components/procurement.css'), 'utf8');
  assert.ok(!/\.comparison-zoom\b/.test(procCss), 'procurement.css 不得重复定义 .comparison-zoom');

  const extractCss = fs.readFileSync(
    path.join(root, 'client/src/pages/workbench/comparison-extract.css'),
    'utf8',
  );
  const coarseMatches = extractCss.match(/@media\s*\(\s*pointer:\s*coarse\s*\)/g) ?? [];
  assert.equal(coarseMatches.length, 1, 'comparison-extract.css 仅保留一处 pointer: coarse 规则');

  const toolbarCss = fs.readFileSync(
    path.join(root, 'client/src/pages/workbench/comparison-toolbar.css'),
    'utf8',
  );
  assert.ok(
    /@media\s+screen\s*\{[\s\S]*?table\.m-zoom-canvas:not\(\[data-sheet='true'\]\)/.test(toolbarCss),
    '屏幕列宽 !important 规则必须包在 @media screen 内，避免打印时压过 @media print',
  );
});

test('比价表技术资料参数变色与红黄风险标签精准弹窗定位规则', () => {
  const mkTask = (patch: Partial<ReviewTask> & { id: string }): ReviewTask => ({
    id: patch.id,
    projectId: 'p1',
    invitationId: 'inv-1',
    supplierId: 'sup-1',
    supplierName: '测试厂家',
    roundNo: 1,
    issueType: 'technical',
    scopeKind: patch.scopeKind ?? 'supplier',
    question: patch.question ?? '待确认问题',
    status: patch.status ?? 'open',
    lockVersion: 1,
    createdAt: '2026-12-23T00:00:00Z',
    refs: patch.refs ?? [],
    context: patch.context,
  });

  const tasks: ReviewTask[] = [
    mkTask({
      id: 't-dev',
      question: '排矿口不满足要求',
      context: {
        versionId: 'ver-1',
        lineId: 'ln-1',
        lineIds: ['ln-1'],
        fieldId: 'f-gap',
        kind: 'deviation',
        blocking: true,
        title: '排矿口偏大',
      },
    }),
    mkTask({
      id: 't-clarify',
      question: '请补充电机防护等级',
      context: {
        versionId: 'ver-1',
        lineId: 'ln-1',
        lineIds: ['ln-1'],
        fieldId: 'f-motor',
        kind: 'clarify',
        blocking: false,
        title: '缺电机防护等级',
      },
    }),
    mkTask({
      id: 't-internal',
      scopeKind: 'design_institute',
      question: '请设计院复核基础荷载',
      context: {
        versionId: 'ver-1',
        lineId: 'ln-1',
        lineIds: ['ln-1'],
        fieldId: 'f-weight',
        kind: 'internal',
        blocking: false,
      },
    }),
    mkTask({
      id: 't-closed',
      status: 'resolved',
      context: {
        versionId: 'ver-1',
        lineId: 'ln-1',
        lineIds: ['ln-1'],
        fieldId: 'f-closed',
        kind: 'deviation',
      },
    }),
    mkTask({
      id: 't-whole-comm',
      question: '发货前预付比例偏高',
      context: {
        versionId: 'ver-1',
        wholeOffer: true,
        quoteSection: 'commercial',
        fieldId: 'f-comm-pay',
        kind: 'deviation',
        blocking: true,
      },
    }),
    mkTask({
      id: 't-whole-tech',
      question: '未附技术协议',
      context: {
        versionId: 'ver-1',
        wholeOffer: true,
        quoteSection: 'technical',
        kind: 'clarify',
        blocking: true,
      },
    }),
  ];

  const verTasks = filterOpenVersionTasks(tasks, 'ver-1', 'inv-1');
  assert.equal(verTasks.length, 5, '已关闭待办不参与比价表变色');

  // 1) 参数行按语义变色：deviation -> danger，clarify -> pending，internal -> internal，closed -> null
  assert.equal(getComparisonFieldTaskInfo(verTasks, 'ln-1', 'f-gap')?.tone, 'danger');
  assert.equal(getComparisonFieldTaskInfo(verTasks, 'ln-1', 'f-motor')?.tone, 'pending');
  assert.equal(getComparisonFieldTaskInfo(verTasks, 'ln-1', 'f-weight')?.tone, 'internal');
  assert.equal(getComparisonFieldTaskInfo(verTasks, 'ln-1', 'f-closed'), null);

  // 2) 设备风险标签定位到当前版本对应行 + 最匹配偏差 fieldId 与 taskId
  assert.deepEqual(
    pickPopupFocusForRisk(verTasks, { lineId: 'ln-1', flagCode: 'LINE_MAJOR_DEVIATION' }),
    { focusLineId: 'ln-1', focusFieldId: 'f-gap', focusTaskId: 't-dev' },
  );
  assert.deepEqual(
    pickPopupFocusForRisk(verTasks, { lineId: 'ln-1', flagCode: 'LINE_PENDING_CLARIFY' }),
    { focusLineId: 'ln-1', focusFieldId: 'f-motor', focusTaskId: 't-clarify' },
  );

  // 3) 整单红黄标签定位到对应商务/技术抽屉、字段及未挂字段 taskId（供自动展开）
  assert.deepEqual(
    pickPopupFocusForRisk(verTasks, { flagCode: 'WHOLE_OFFER_BLOCKING' }),
    { focusQuoteSection: 'commercial', focusFieldId: 'f-comm-pay', focusTaskId: 't-whole-comm' },
  );
  assert.deepEqual(
    pickPopupFocusForRisk(verTasks, { flagCode: 'MISSING_TECH_AGREEMENT' }),
    { focusQuoteSection: 'technical', focusFieldId: undefined, focusTaskId: 't-whole-tech' },
  );
  assert.deepEqual(
    pickPopupFocusForRisk(verTasks, { headerKind: 'whole_deviation' }),
    { focusQuoteSection: 'commercial', focusFieldId: 'f-comm-pay', focusTaskId: 't-whole-comm' },
  );
  assert.deepEqual(
    pickPopupFocusForRisk(verTasks, { headerKind: 'tech_review' }),
    { focusQuoteSection: 'technical', focusFieldId: undefined, focusTaskId: 't-whole-tech' },
  );
  assert.match(riskFlagButtonClass('red'), /text-m-danger/);
  assert.match(riskFlagButtonClass('yellow'), /text-m-pending/);
});
