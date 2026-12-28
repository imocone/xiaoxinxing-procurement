import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import type { McpContext } from '@lark-apaas/fullstack-nestjs-core';
import { evaluateComparisonMatrix } from '../../shared/comparison-engine';
import {
  normalizeLegacyComparisonSnapshot,
  offeredItems,
  safeReplayLegacyScenarioValid,
  summarizeScopedColumn,
} from '../../shared/quote-coverage';
import { verifyCoverage, verifyManual, verifyOriginal } from '../../server/domain/quote-integrity';
import { compileSimpleVerifiedQuote } from '../../server/domain/quote-compiler';
import { validatePublishProposalBodyStructure } from '../../server/domain/dto-validation';
import { checkReceipt } from '../../server/domain/receipt';
import {
  indexCoverage,
  matchesOfferedUnion,
  supplierScope,
} from '../../client/src/pages/workbench/coverage';
import {
  buildEditorGroupFromItemIds,
  collectMissingSourceScopeIds,
  collectRetryableSourceScopeIds,
  getEditorScopeBlockingState,
  hydrateManualLineRelations,
  patchPendingGroupRowsAfterScopeLoad,
  reconcileDraftRowsForTargetScope,
  reconcileGroupIdentityForTargetScope,
  resolveEditorGroupMemberIds,
  resolveEditorScopeStatus,
  serializeManualLineRelations,
} from '../../client/src/pages/workbench/quote-origin';
import { validateClarificationActionInput } from '../../server/domain/sourcing-validation';
import { handleItemSearch } from '../../server/mcp/handlers/projects.handler';
import { handleInquiryWorkspace } from '../../server/mcp/handlers/sourcing.handler';
import { handleQuoteVerify } from '../../server/mcp/handlers/evaluation.handler';
import {
  handleClarificationAction,
  handleItemSaveRevision,
  handleQuotePublishVerified,
  unwrapHandoffPublishPayload,
} from '../../server/mcp/handlers/writes.handler';
import { McpDomainError } from '../../server/mcp/mcp-context';
import type {
  ComparisonColumnView,
  ComparisonEvaluationResponse,
  InvitationWorkspaceResponse,
  ProjectItemDto,
  PublishProposalVersionRequest,
  QuoteLineDto,
  SaveItemRevisionRequest,
} from '../../shared/api.interface';

const req = createRequire(import.meta.url);
function loadCompiledService<T>(relDistPath: string, exportName: string): T | null {
  const full = path.resolve(process.cwd(), 'dist', relDistPath);
  if (!existsSync(full)) return null;
  const mod = req(full) as Record<string, T>;
  return mod[exportName] ?? null;
}

const PID = '11111111-1111-4111-8111-111111111111';
const IID = '22222222-2222-4222-8222-222222222222';
const PRID = '33333333-3333-4333-8333-333333333333';
const VID = '44444444-4444-4444-8444-444444444444';
const DID = '55555555-5555-4555-8555-555555555555';
const ITEM_ID = '66666666-6666-4666-8666-666666666666';
const REV_ID = '77777777-7777-4777-8777-777777777777';
const SCOPE_ID = '88888888-8888-4888-8888-888888888888';
const IN_CORR_ID = '99999999-9999-4999-8999-999999999999';
const CLAR_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const SUP_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

const CTX: McpContext = {
  user: { userId: 'ou_audit_tester', userName: '审计测试员', env: 'preview' },
};

const baseItem = {
  projectItemId: ITEM_ID,
  parentId: null,
  itemCode: 'A1',
  itemKind: 'demand' as const,
  name: '球磨机',
  quantityRaw: '1',
  quantityNum: '1',
  unit: '台',
  categoryPath: null,
  packageName: null,
  currentRevisionId: REV_ID,
  currentRevisionNo: 1,
};

const baseMeta = {
  scopeRevisionByItemId: { [ITEM_ID]: REV_ID },
  currentScopeItemIds: [ITEM_ID],
  appendedItemIds: [],
  commercialConditions: [],
  commercialTerms: {},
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
  sourceDocumentId: DID,
  sourcePageRef: '报价单第1页第1行',
  techNote: null,
  deviationNote: null,
  conditionNote: null,
  deviationLevel: 'normal',
  itemLinks: [
    {
      id: `lk-${verId}`,
      quoteLineId: `ln-${verId}`,
      projectItemId: ITEM_ID,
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
  proposalCode: 'A',
  proposalTitle: '标准方案',
  proposalVersionId: verId,
  supplierVersionNo: 1,
  entryRevision: 1,
  hasInternalCorrection: false,
  latestAvailableVersionId: verId,
  hasNewerVersion: false,
  basedOnScopeCorrespondenceId: SCOPE_ID,
  currency: 'CNY',
  minorUnit: 2,
  taxMode: 'tax_included',
  taxRate: '0.13',
  quoteDate: '2026-12-20',
  validUntil: '2027-12-20',
  isExpired: false,
  coverTotalMinor: minor,
  computedLinesTotalMinor: minor,
  completeness: {
    hasQuoteDoc: true,
    hasTechAgreementDoc: true,
    missingPurposes: [],
    label: '齐套',
    isComplete: true,
  },
  latestTechVerdict: 'acceptable',
  lines: [mkLine(verId, minor, lineOverrides)],
  scopeItemIdsAtQuoteTime: [ITEM_ID],
  currentScopeItemIds: [ITEM_ID],
  appendedItemIds: [],
  ...overrides,
});

test('P0-02：v2.5 rankAmountMinor 写入统一比较币种折算值（101 USD @ 7 -> 70700），全行外币缺汇率不误排', () => {
  const colCny = mkCol('ver-cny', 'sup-a', '人民币厂', '10000', { currency: 'CNY' });
  const colUsd = mkCol('ver-usd', 'sup-b', '美元厂', '10100', { currency: 'USD' });

  const mixed = evaluateComparisonMatrix({
    scopeMode: 'custom_items',
    targetItems: [baseItem],
    columns: [colCny, colUsd],
    columnMetaByVersionId: { 'ver-cny': baseMeta, 'ver-usd': baseMeta },
    selectedLines: [],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [{ fromCurrency: 'USD', toCurrency: 'CNY', rate: '7', rateDate: '2026-12-22' }],
  });
  const row = mixed.targetItems[0];
  assert.deepEqual(row.lowestVersionIds, ['ver-cny']);
  assert.equal(row.cellsByVersionId['ver-cny'].rank, 1);
  assert.equal(row.cellsByVersionId['ver-cny'].rankAmountMinor, '10000');
  assert.equal(row.cellsByVersionId['ver-usd'].rank, 2);
  assert.equal(row.cellsByVersionId['ver-usd'].comparableMinor, '10100', '原币可比金额保持 10100 USD');
  assert.equal(row.cellsByVersionId['ver-usd'].rankAmountMinor, '70700', '统一比较币种金额必须为 70700 CNY');

  // 冻结后重演两次保持严格一致，绝不把 70700 当作原币金额误触发组价矛盾
  const rep1 = normalizeLegacyComparisonSnapshot(JSON.parse(JSON.stringify(mixed)), {
    exchangeRates: [{ fromCurrency: 'USD', toCurrency: 'CNY', rate: '7', rateDate: '2026-12-22' }],
  });
  const rep2 = normalizeLegacyComparisonSnapshot(JSON.parse(JSON.stringify(rep1)), {
    exchangeRates: [{ fromCurrency: 'USD', toCurrency: 'CNY', rate: '7', rateDate: '2026-12-22' }],
  });
  assert.deepEqual(rep2, rep1);
  assert.equal(rep1.targetItems[0].cellsByVersionId['ver-usd'].rankAmountMinor, '70700');

  // 全部厂家均报 USD、比较币种为 CNY、缺少 USD->CNY 汇率 -> 严禁产生最低价或名次
  const colUsd1 = mkCol('ver-u1', 'sup-1', '美元甲厂', '10000', { currency: 'USD' });
  const colUsd2 = mkCol('ver-u2', 'sup-2', '美元乙厂', '12000', { currency: 'USD' });
  const allUsdNoRate = evaluateComparisonMatrix({
    scopeMode: 'custom_items',
    targetItems: [baseItem],
    columns: [colUsd1, colUsd2],
    columnMetaByVersionId: { 'ver-u1': baseMeta, 'ver-u2': baseMeta },
    selectedLines: [],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [],
  });
  const usdRow = allUsdNoRate.targetItems[0];
  assert.equal(usdRow.lowestVersionIds, undefined);
  assert.equal(usdRow.cellsByVersionId['ver-u1'].rank, undefined);
  assert.equal(usdRow.cellsByVersionId['ver-u1'].rankAmountMinor, undefined);
  // P1-C: 缺汇率时保留厂家原币可比金额 comparableMinor，仅清除统一币种 rankAmountMinor 并退出排名
  assert.equal(usdRow.cellsByVersionId['ver-u1'].comparableMinor, '10000');
  assert.equal(usdRow.cellsByVersionId['ver-u1'].priceExclusionReason, '缺少 USD → CNY 汇率');
  assert.ok(allUsdNoRate.combination.warnings.some((w) => w.code === 'MISSING_EXCHANGE_RATE'));
});

test('P0-03：v2.4 冻结快照含 currentResponse=false 回放零漂移；缺失 calcRuleVersion 必须 fail-closed（除非有可信库表回退）', () => {
  const colA = mkCol('ver-a', 'sup-a', '历史低价厂', '800000', { currentResponse: false });
  const colB = mkCol('ver-b', 'sup-b', '历史高价厂', '950000', { currentResponse: true });
  const v24Frozen: ComparisonEvaluationResponse = {
    calcRuleVersion: 'v2.4',
    scopeMode: 'custom_items',
    fullProject: true,
    columns: [colA, colB],
    targetItems: [
      {
        ...baseItem,
        lowestVersionIds: ['ver-a'],
        cellsByVersionId: {
          'ver-a': {
            comparableMinor: '800000',
            inScopeAtQuoteTime: true,
            inCurrentScope: true,
            isAppended: false,
            requirementChangedSinceScope: false,
            status: 'priced_single',
            matchingLineIds: ['ln-ver-a'],
            lines: [
              {
                quoteLineId: 'ln-ver-a',
                pricingRole: 'single_item',
                feeBindingMode: 'independent',
                requiredWithQuoteLineId: null,
                deviationLevel: 'normal',
                supplierItemName: '球磨机',
                specText: 'MQY2745',
                quantityRaw: '1',
                quantityNum: '1',
                unit: '台',
                unitPriceDecimal: null,
                lineTotalMinor: '800000',
                displayText: '8,000.00 CNY',
              },
            ],
            displayText: '8,000.00 CNY',
            lineTotalMinor: '800000',
          },
          'ver-b': {
            comparableMinor: '950000',
            inScopeAtQuoteTime: true,
            inCurrentScope: true,
            isAppended: false,
            requirementChangedSinceScope: false,
            status: 'priced_single',
            matchingLineIds: ['ln-ver-b'],
            lines: [
              {
                quoteLineId: 'ln-ver-b',
                pricingRole: 'single_item',
                feeBindingMode: 'independent',
                requiredWithQuoteLineId: null,
                deviationLevel: 'normal',
                supplierItemName: '球磨机',
                specText: 'MQY2745',
                quantityRaw: '1',
                quantityNum: '1',
                unit: '台',
                unitPriceDecimal: null,
                lineTotalMinor: '950000',
                displayText: '9,500.00 CNY',
              },
            ],
            displayText: '9,500.00 CNY',
            lineTotalMinor: '950000',
          },
        },
      },
    ],
    extraRows: [],
    combination: {
      status: 'valid',
      isCombinationValid: true,
      comparisonCurrency: 'CNY',
      minorUnit: 2,
      convertedTotalMinor: '800000',
      totalsByCurrency: [{ currency: 'CNY', minorUnit: 2, totalMinor: '800000' }],
      selectedLineIds: ['ln-ver-a'],
      warnings: [],
    },
  };

  // v2.4 快照回放：保留原最低价 ver-a 与有效组合，绝不因 currentResponse=false 漂移失效
  const replayed = normalizeLegacyComparisonSnapshot(JSON.parse(JSON.stringify(v24Frozen)));
  assert.equal(replayed.calcRuleVersion, 'v2.4');
  assert.deepEqual(replayed.targetItems[0].lowestVersionIds, ['ver-a']);
  assert.equal(replayed.combination.isCombinationValid, true);
  assert.equal(safeReplayLegacyScenarioValid(v24Frozen, []), true);

  // 缺失 calcRuleVersion 且无回退 -> fail-closed 停止自动重算
  const missingVer = JSON.parse(JSON.stringify(v24Frozen));
  delete missingVer.calcRuleVersion;
  const degraded = normalizeLegacyComparisonSnapshot(missingVer);
  assert.equal(degraded.combination.isCombinationValid, false);
  assert.equal(degraded.targetItems.length, 0);
  assert.equal(safeReplayLegacyScenarioValid(missingVer, []), false);

  // 从可信数据库列 fallbackCalcRuleVersion 恢复 -> 准确回到 v2.4
  const recovered = normalizeLegacyComparisonSnapshot(missingVer, {
    fallbackCalcRuleVersion: 'v2.4',
  });
  assert.equal(recovered.calcRuleVersion, 'v2.4');
  assert.equal(recovered.combination.isCombinationValid, true);
  assert.deepEqual(recovered.targetItems[0].lowestVersionIds, ['ver-a']);
});

test('P1-04：多工位合报（groupCodes）与整套包干（bundle_total）重大偏差同样产出 riskFlags 与 awardBlockers', () => {
  const colGroup = mkCol(
    'ver-grp',
    'sup-g',
    '多工位合报厂',
    '5000000',
    {},
    { groupCodes: ['A1', 'A2'], deviationLevel: 'major_deviation', deviationNote: '主电机偏小' },
  );
  const colBundle = mkCol(
    'ver-bnd',
    'sup-b',
    '整套包干厂',
    '4800000',
    {},
    { pricingRole: 'bundle_total', deviationLevel: 'major_deviation', deviationNote: '缺少润滑站' },
  );
  const res = evaluateComparisonMatrix({
    scopeMode: 'custom_items',
    targetItems: [baseItem],
    columns: [colGroup, colBundle],
    columnMetaByVersionId: { 'ver-grp': baseMeta, 'ver-bnd': baseMeta },
    selectedLines: [],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [],
  });
  const cGrp = res.targetItems[0].cellsByVersionId['ver-grp'];
  assert.equal(cGrp.rankAmountMinor, undefined);
  assert.equal(cGrp.priceExclusionReason, '多工位合报，不可拆价排名');
  assert.ok(cGrp.riskFlags?.some((f) => f.code === 'LINE_MAJOR_DEVIATION' && f.severity === 'red'));
  assert.ok(cGrp.awardBlockers?.includes('已记录偏差'));
  assert.ok(cGrp.combinationBlockers?.includes('已记录偏差'));

  const cBnd = res.targetItems[0].cellsByVersionId['ver-bnd'];
  assert.equal(cBnd.rankAmountMinor, undefined);
  assert.ok(cBnd.riskFlags?.some((f) => f.code === 'LINE_MAJOR_DEVIATION' && f.severity === 'red'));
  assert.ok(cBnd.awardBlockers?.includes('已记录偏差'));
});

test('P1-02：缺技术协议纯报价零待办、技术三栏全不适用会被 checkReceipt 与 verifyCoverage 双重拦截', () => {
  const sha = 'a'.repeat(64);
  const badPriceOnly: PublishProposalVersionRequest = {
    expectedLockVersion: 1,
    idempotencyKey: 'idem-zero-issues',
    publishMode: 'new_supplier_version',
    triggerType: 'initial_quote',
    basedOnScopeCorrespondenceId: SCOPE_ID,
    primaryCorrespondenceId: IN_CORR_ID,
    currency: 'CNY',
    minorUnit: 2,
    coverTotalMinor: '1000000',
    documentLinks: [{ documentId: DID, purposes: ['quote'] }],
    original: {
      documentId: DID,
      sha256: sha,
      currency: 'CNY',
      minorUnit: 2,
      coverTotalMinor: '1000000',
      totalMinor: '1000000',
      segments: [{ prefix: '报价单第1页', count: 1, zeroCount: 0 }],
      rows: [
        {
          order: 1,
          code: 'A1',
          documentId: DID,
          location: '报价单第1页第1行',
          quantity: '1',
          unitPrice: '10000',
          amountMinor: '1000000',
        },
      ],
    },
    lines: [
      {
        lineNo: 1,
        responseType: 'offered',
        pricingRole: 'single_item',
        supplierItemName: '球磨机',
        quantityRaw: '1',
        quantityNum: '1',
        unit: '台',
        unitPriceDecimal: '10000',
        supplierLineTotalMinor: '1000000',
        sourceDocumentId: DID,
        sourcePageRef: '报价单第1页第1行',
        deviationLevel: 'normal',
        itemLinks: [{ projectItemId: ITEM_ID, coverageRole: 'supply_primary', offeredQtyRaw: '1', offeredQtyNum: '1', offeredUnit: '台' }],
      },
    ],
    receipt: {
      invitationLock: 1,
      documents: [{ id: DID, sha256: sha, pages: 1, kind: 'quote' }],
      origins: [{ lineNo: 1, order: 1, code: 'A1', kind: 'matched', originalMinor: '1000000' }],
      fields: [],
      suggestions: [],
      issues: [],
    },
    checks: [
      {
        lineNo: 1,
        review: {
          工况用途: { status: '不适用', basis: '纯报价未写' },
          数量用备: { status: '已核', basis: '报价表第1页载明 1 台' },
          性能: { status: '不适用', basis: '纯报价未写' },
          供货: { status: '不适用', basis: '纯报价未写' },
        },
      },
    ],
  };

  assert.throws(() => checkReceipt(badPriceOnly), /技术待办/);
  assert.throws(() => verifyCoverage(badPriceOnly), /工况用途\/性能\/供货/);
});

test('P0-01：MCP item_save_revision 更新强校验 expectedLockVersion，且 ItemsService 仅下传显式字段保证无损继承', async () => {
  await assert.rejects(
    () =>
      handleItemSaveRevision(
        { saveItemRevision: async () => ({ itemId: ITEM_ID, revisionId: REV_ID, revisionNo: 2, replayed: false }) },
        { projectId: PID, itemId: ITEM_ID, quantityRaw: '3', idempotencyKey: 'upd-no-lock' },
        CTX,
      ),
    (err: unknown) => err instanceof McpDomainError && err.code === 'INVALID_INPUT',
  );

  // 验证 MCP handler 仅透传显式提供的字段
  let capturedDto: SaveItemRevisionRequest | null = null;
  await handleItemSaveRevision(
    {
      saveItemRevision: async (_pid, dto) => {
        capturedDto = dto;
        return { itemId: ITEM_ID, revisionId: REV_ID, revisionNo: 2, replayed: false };
      },
    },
    {
      projectId: PID,
      itemId: ITEM_ID,
      expectedLockVersion: 1,
      quantityRaw: '3 台',
      changeReason: '调整台数',
      idempotencyKey: 'upd-lossless-0',
    },
    CTX,
  );
  assert.ok(capturedDto);
  assert.equal('specs' in (capturedDto as unknown as Record<string, unknown>), false);
  assert.equal('sourceNote' in (capturedDto as unknown as Record<string, unknown>), false);
  assert.equal('documentLinks' in (capturedDto as unknown as Record<string, unknown>), false);

  // 若服务端编译产物已存在（npm run build:prod 后必存在），直接实例化真实 ItemsService 验证 SQL 载荷不注入 specs: [] / sourceNote: null / documentLinks: []
  const ItemsServiceCtor = loadCompiledService<
    new (db: unknown, guard: unknown) => {
      saveItemRevision(
        pid: string,
        dto: SaveItemRevisionRequest,
        actor: { userId: string; userName: string },
      ): Promise<{ itemId: string; revisionId: string; revisionNo: number; replayed: boolean }>;
    }
  >('server/modules/project-requirements/items.service.js', 'ItemsService');
  if (ItemsServiceCtor) {
    let capturedSqlPayload: Record<string, unknown> | null = null;
    const fakeDb = {
      execute: async (query: { queryChunks?: unknown[] }) => {
        const jsonChunk = (query.queryChunks ?? []).find(
          (c) => typeof c === 'string' && c.startsWith('{"projectId"'),
        ) as string | undefined;
        if (jsonChunk) capturedSqlPayload = JSON.parse(jsonChunk) as Record<string, unknown>;
        return [{ result: { itemId: ITEM_ID, revisionId: REV_ID, revisionNo: 2, replayed: false } }];
      },
    };
    const fakeGuard = { assertProjectAccess: async () => ({ role: 'editor', canWrite: true, canViewPrice: true }) };
    const itemsSvc = new ItemsServiceCtor(fakeDb, fakeGuard);

    await handleItemSaveRevision(
      { saveItemRevision: (pid, dto, actor) => itemsSvc.saveItemRevision(pid, dto, actor) },
      {
        projectId: PID,
        itemId: ITEM_ID,
        expectedLockVersion: 1,
        quantityRaw: '3 台',
        changeReason: '调整台数',
        idempotencyKey: 'upd-lossless-1',
      },
      CTX,
    );
    assert.ok(capturedSqlPayload);
    assert.equal(capturedSqlPayload!.expectedLockVersion, 1);
    assert.equal(capturedSqlPayload!.quantityNum, '3');
    assert.equal(capturedSqlPayload!.unit, '台');
    assert.equal('specs' in capturedSqlPayload!, false, '未传 specs 时绝不覆写为 []');
    assert.equal('sourceNote' in capturedSqlPayload!, false, '未传 sourceNote 时绝不覆写为 null');
    assert.equal('documentLinks' in capturedSqlPayload!, false, '未传 documentLinks 时绝不覆写为 []');
    assert.equal('tags' in capturedSqlPayload!, false, '未传 tags 时绝不覆写为 []');
    assert.equal('status' in capturedSqlPayload!, false, '未传 status 时绝不覆写');
    assert.equal('itemKind' in capturedSqlPayload!, false, '未传 itemKind 时绝不覆写');
  }
});

test('P0-04：DocumentsService 对象存储失败或未配置一律 fail-closed，普通登记拒绝未核验 contentSha256', async () => {
  const DocumentsServiceCtor = loadCompiledService<
    new (db: unknown, guard: unknown, fileSvc?: unknown) => {
      uploadAndRegisterDocument(dto: unknown, actor: { userId: string; userName: string }): Promise<unknown>;
      registerDocument(dto: unknown, actor: { userId: string; userName: string }): Promise<unknown>;
    }
  >('server/modules/documents-auth/documents.service.js', 'DocumentsService');
  assert.ok(DocumentsServiceCtor, 'dist/server/modules/documents-auth/documents.service.js must exist after build:prod');
  const fakeDb = {
    execute: async () => {
      throw new Error('must NOT write DB on storage failure');
    },
  };
  const fakeGuard = { assertProjectAccess: async () => ({ role: 'editor', canWrite: true, canViewPrice: true }) };
  const actor = { userId: 'u1', userName: '测试' };

  const svcNoStorage = new DocumentsServiceCtor(fakeDb, fakeGuard, undefined);
  await assert.rejects(
    () =>
      svcNoStorage.uploadAndRegisterDocument(
        {
          projectId: PID,
          fileName: '报价单.pdf',
          contentBase64: Buffer.from('hello').toString('base64'),
        },
        actor,
      ),
    /对象存储服务未配置/,
  );

  const failingStorage = {
    upload: async () => {
      throw new Error('TOS 503');
    },
  };
  const svcFailing = new DocumentsServiceCtor(fakeDb, fakeGuard, failingStorage);
  await assert.rejects(
    () =>
      svcFailing.uploadAndRegisterDocument(
        {
          projectId: PID,
          fileName: '报价单.pdf',
          contentBase64: Buffer.from('hello').toString('base64'),
        },
        actor,
      ),
    /对象存储上传失败/,
  );

  await assert.rejects(
    () =>
      svcFailing.registerDocument(
        {
          projectId: PID,
          fileName: '元信息伪造摘要.pdf',
          contentSha256: 'a'.repeat(64),
        },
        actor,
      ),
    /普通元信息登记不可直接申报已验证原件摘要/,
  );
});

test('P1-01：clarification_action MCP 工具与真实 validateClarificationActionInput 四类动作全兼容', async () => {
  const actions = [
    {
      action: 'send' as const,
      channel: 'letter' as const,
      summary: '发函澄清 A1 电机功率',
      issues: [{ id: CLAR_ID, lockVersion: 1 }],
      documentIds: [DID],
    },
    {
      action: 'reply' as const,
      requestId: IN_CORR_ID,
      channel: 'phone' as const,
      summary: '电话回复同意按 90 kW 配置',
      issues: [{ id: CLAR_ID, lockVersion: 2 }],
    },
    {
      action: 'verify' as const,
      decision: 'satisfied' as const,
      summary: '已核对书面确认函，满足设计要求',
      issues: [{ id: CLAR_ID, lockVersion: 3 }],
    },
    {
      action: 'delete' as const,
      issues: [{ id: CLAR_ID, lockVersion: 1 }],
    },
  ];
  for (const [idx, spec] of actions.entries()) {
    let validatedAction: unknown;
    await handleClarificationAction(
      {
        letterCommand: async (_pid, _actor, rawData) => {
          validatedAction = validateClarificationActionInput(rawData);
          return { id: CLAR_ID };
        },
      },
      {
        projectId: PID,
        invitationId: IID,
        expectedLockVersion: 1,
        idempotencyKey: `clar-act-${idx}`,
        ...spec,
      },
      CTX,
    );
    assert.ok(validatedAction);
  }
});

test('P1-08：inquiry_workspace 诚实报告截断', async () => {
  const manyCorrs = Array.from({ length: 5 }, (_, i) => ({
    id: `00000000-0000-4000-8000-00000000000${i + 1}`,
    projectId: PID,
    invitationId: IID,
    direction: 'inbound' as const,
    eventType: 'inbound_files' as const,
    deliveryStatus: 'received' as const,
    channel: 'wechat',
    summary: `往来 ${i + 1}`,
    detailNote: null,
    occurredAt: '2026-12-22T00:00:00.000Z',
    actorName: '张采',
    documentIds: [],
    createdAt: '2026-12-22T00:00:00.000Z',
  }));
  const wsRes = await handleInquiryWorkspace(
    {
      getWorkbenchTree: async () => [],
      getInvitationWorkspace: async () => ({
        locked: false,
        proposals: [],
        correspondences: manyCorrs,
        scopeSnapshot: null,
        clarifications: [],
        reviews: [],
      }),
    },
    {
      projectId: PID,
      invitationId: IID,
      limit: 20,
      correspondenceLimit: 2,
      clarificationLimit: 40,
      includeHandoffContext: false,
    },
    CTX,
  );
  assert.equal(wsRes.structuredContent.truncated, true);
  assert.equal(wsRes.structuredContent.detail?.correspondenceTotal, 5);
  assert.equal(wsRes.structuredContent.detail?.correspondences.length, 2);
});

test('P0-07 服务端单一真源闭环：TS MCP(inquiry_workspace/item_search) -> compileSimpleVerifiedQuote -> TS MCP(quote_publish_verified) -> TS MCP(quote_verify)', async () => {
  const sha = 'a'.repeat(64);
  const preWorkspace: InvitationWorkspaceResponse = {
    locked: false,
    agreement: { lockVersion: 1, writable: true, tasks: [], sheets: {}, previews: [] },
    scopeSnapshot: {
      correspondenceId: SCOPE_ID,
      prevScopeCorrespondenceId: null,
      evaluationBasis: 'performance',
      items: [
        {
          id: '12121212-1212-4121-8121-121212121212',
          correspondenceId: SCOPE_ID,
          projectItemId: ITEM_ID,
          itemCode: 'A1',
          itemKind: 'demand',
          itemRequirementRevisionId: REV_ID,
          revisionNo: 1,
          snapshotName: '球磨机',
          snapshotModelSpec: 'MQY2745',
          snapshotQuantityRaw: '1',
          snapshotQuantityNum: '1',
          snapshotUnit: '台',
          snapshotOperatingConditions: null,
          sourcePackageId: null,
          sourcePackageName: null,
          changeKind: 'initial',
          hasNewerItemRevision: false,
          latestRevisionNo: 1,
        },
      ],
      removedItemIds: [],
    },
    proposals: [
      {
        id: PRID,
        projectId: PID,
        invitationId: IID,
        proposalCode: 'A',
        title: '标准方案',
        status: 'active',
        latestVersionId: null,
        lockVersion: 1,
        draftPayload: null,
        versions: [],
        createdAt: '2026-12-22T08:00:00.000Z',
        updatedAt: '2026-12-22T08:00:00.000Z',
      },
    ],
    correspondences: [
      {
        id: SCOPE_ID,
        projectId: PID,
        invitationId: IID,
        direction: 'outbound',
        eventType: 'initial_rfq',
        deliveryStatus: 'notified',
        channel: 'email',
        summary: '发函询价',
        detailNote: null,
        occurredAt: '2026-12-20T08:00:00.000Z',
        actorName: '采购负责人',
        documentIds: [],
        createdAt: '2026-12-20T08:00:00.000Z',
      },
      {
        id: IN_CORR_ID,
        projectId: PID,
        invitationId: IID,
        direction: 'inbound',
        eventType: 'inbound_files',
        deliveryStatus: 'received',
        channel: 'wechat',
        summary: '收到厂家报价原件',
        detailNote: null,
        occurredAt: '2026-12-21T08:00:00.000Z',
        actorName: '采购负责人',
        requestId: SCOPE_ID,
        documentIds: [DID],
        createdAt: '2026-12-21T08:00:00.000Z',
      },
    ],
    clarifications: [],
    reviews: [],
  };

  const projectItems: ProjectItemDto[] = [
    {
      id: ITEM_ID,
      projectId: PID,
      parentId: null,
      itemCode: 'A1',
      itemKind: 'demand',
      categoryPath: '磨矿',
      tags: [],
      sortOrder: 1,
      status: 'active',
      lockVersion: 1,
      currentRevisionId: REV_ID,
      currentRevision: {
        id: REV_ID,
        projectItemId: ITEM_ID,
        revisionNo: 1,
        name: '球磨机',
        modelSpec: 'MQY2745',
        quantityRaw: '1',
        quantityNum: '1',
        unit: '台',
        specs: [],
        operatingConditions: null,
        sourceNote: null,
        changeReason: null,
        documentIds: [],
        createdAt: '2026-12-20T08:00:00.000Z',
      },
      createdAt: '2026-12-20T08:00:00.000Z',
      updatedAt: '2026-12-20T08:00:00.000Z',
    },
  ];

  // 1) 真实调用 TS MCP inquiry_workspace(includeHandoffContext=true) & item_search
  const mcpPreWs = await handleInquiryWorkspace(
    {
      getWorkbenchTree: async () => [],
      getInvitationWorkspace: async () => preWorkspace,
    },
    {
      projectId: PID,
      invitationId: IID,
      limit: 20,
      correspondenceLimit: 30,
      clarificationLimit: 40,
      includeHandoffContext: true,
    },
    CTX,
  );
  const mcpItems = await handleItemSearch(
    { listItems: async () => projectItems },
    { projectId: PID, onlyUnquoted: false, limit: 50 },
    CTX,
  );

  // 2) 使用服务端单一真源 compileSimpleVerifiedQuote 直接编译精简强类型 quote
  const simpleQuote = {
    primaryCorrespondenceId: IN_CORR_ID,
    header: {
      quoteDate: '2026-12-21',
      taxMode: 'tax_included' as const,
      taxRate: '0.13',
      currency: 'CNY',
      minorUnit: 2,
      coverTotalMinor: '1000000',
    },
    documents: [{ documentId: DID, kind: 'quote' as const, purposes: ['quote'] }],
    original: {
      documentId: DID,
      sha256: sha,
      currency: 'CNY',
      minorUnit: 2,
      coverTotalMinor: '1000000',
      totalMinor: '1000000',
      segments: [{ prefix: '报价单第1页', count: 1, zeroCount: 0 }],
      rows: [
        {
          order: 1,
          code: 'A1',
          documentId: DID,
          location: '报价单第1页第1行',
          quantity: '1',
          unitPrice: '10000',
          amountMinor: '1000000',
          mathRole: 'add' as const,
        },
      ],
    },
    lines: [
      {
        lineNo: 1,
        fromOrder: 1,
        supplierItemName: '球磨机',
        supplierSpecText: 'MQY2745',
        quantityRaw: '1',
        quantityNum: '1',
        unit: '台',
        unitPriceDecimal: '10000',
        supplierLineTotalMinor: '1000000',
        binding: { kind: 'matched' as const, itemCode: 'A1' },
      },
    ],
    fields: [],
    issues: [
      {
        issueKey: 'missing-tech-agreement',
        kind: 'clarify' as const,
        scopeKind: 'supplier' as const,
        wholeOffer: true,
        quoteSection: 'technical' as const,
        issueType: 'missing_technical_agreement' as const,
        title: '尚未提供技术协议',
        requirement: '随报价附技术协议',
        response: '仅提供价格表',
        impact: '暂不可定标',
        blocking: true,
        lineNos: [],
        itemCodes: [],
        question: '请补充本轮报价对应的技术协议与供货清单。',
        pins: [{ documentId: DID, page: 1 }],
      },
    ],
  };

  assert.equal(mcpPreWs.structuredContent.mode, 'invitation');
  assert.equal(mcpItems.structuredContent.total, 1);

  const compilerCtx = {
    projectId: PID,
    proposalId: PRID,
    proposalCode: 'A',
    proposalLockVersion: 1,
    latestVersionId: null,
    supplierName: '测试厂',
    roundNo: 1,
    invitationId: IID,
    invitationLockVersion: 1,
    basedOnScopeCorrespondenceId: SCOPE_ID,
    correspondence: { id: IN_CORR_ID, eventType: 'inbound_files', requestId: SCOPE_ID },
    scopeItems: [
      {
        projectItemId: ITEM_ID,
        frozenCode: 'A1',
        currentCode: 'A1',
        itemKind: 'demand',
        itemRole: 'main',
        status: 'active',
        sentRevisionId: REV_ID,
        currentRevisionId: REV_ID,
        inquiryQuantity: '1 台',
        snapshotQuantityNum: '1',
        snapshotUnit: '台',
      },
    ],
    documentsById: new Map([[DID, { id: DID, fileName: '报价单.pdf', contentSha256: sha, pages: 1 }]]),
    previousOriginal: null,
    humanClosedIssuesByKey: new Map(),
  };

  const compiled = compileSimpleVerifiedQuote(simpleQuote, compilerCtx);

  // 3) 兼容校验 unwrapHandoffPublishPayload 严拒错误 schemaVersion 或错项目/错方案
  const legacyWrapper = {
    schemaVersion: 'v2.5',
    projectId: PID,
    proposalId: PRID,
    payload: compiled.dto,
  };
  assert.throws(
    () =>
      unwrapHandoffPublishPayload(
        { ...legacyWrapper, schemaVersion: 'v1.0' },
        { projectId: PID, proposalId: PRID },
      ),
    /schemaVersion/,
  );
  assert.throws(
    () =>
      unwrapHandoffPublishPayload(legacyWrapper, {
        projectId: '00000000-0000-4000-8000-000000000099',
        proposalId: PRID,
      }),
    /projectId/,
  );

  // 4) 把强类型 quote 直接送进真实 TS MCP quote_publish_verified (preview)
  let publishedDto: PublishProposalVersionRequest | null = null;
  const prevOut = await handleQuotePublishVerified(
    {
      compileSimpleQuoteForMcp: async () => ({
        compiled,
        supplierName: compilerCtx.supplierName,
        roundNo: compilerCtx.roundNo,
        proposalCode: compilerCtx.proposalCode,
        documentNames: new Map([[DID, '报价单.pdf']]),
      }),
      publishVersion: async (_pid, _prop, dto) => {
        publishedDto = dto;
        checkReceipt(dto);
        verifyOriginal(dto);
        verifyCoverage(dto);
        return {
          preview: true,
          versionId: '',
          supplierVersionNo: 1,
          entryRevision: 1,
          lineCount: dto.lines.length,
          replayed: false,
          issueTasks: { 'missing-tech-agreement': CLAR_ID },
        };
      },
      createPreview: async (p) => ({
        previewToken: 'prv_cross_1',
        operationType: p.operationType,
        actorId: p.actor.userId,
        payloadHash: 'f'.repeat(64),
        createdAt: '2026-12-22T09:00:00.000Z',
        expiresAt: '2026-12-22T09:30:00.000Z',
        summary: p.summary,
      }),
    },
    {
      projectId: PID,
      proposalId: PRID,
      mode: 'preview',
      quote: simpleQuote,
    },
    CTX,
  );
  assert.equal(prevOut.structuredContent.previewToken, 'prv_cross_1');
  assert.ok(prevOut.structuredContent.previewSummaryMarkdown?.includes('测试厂'));
  assert.ok(publishedDto);

  // 5) 模拟提交后状态，验证 TS MCP inquiry_workspace(includeHandoffContext=true) & quote_verify 写后回读
  const storedLineId = 'abababab-abab-4aba-8aba-abababababab';
  const storedLine: QuoteLineDto = {
    id: storedLineId,
    proposalVersionId: VID,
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
    unitPriceDecimal: '10000',
    supplierLineTotalMinor: '1000000',
    computedLineTotalMinor: '1000000',
    hasLineCalcDiff: false,
    sourceDocumentId: DID,
    sourcePageRef: '报价单第1页第1行',
    techNote: null,
    deviationNote: null,
    conditionNote: null,
    deviationLevel: 'normal',
    itemLinks: [
      {
        id: 'cdcdcdcd-cdcd-4cdc-8cdc-cdcdcdcdcdcd',
        quoteLineId: storedLineId,
        projectItemId: ITEM_ID,
        itemCode: 'A1',
        coverageRole: 'supply_primary',
        offeredQtyRaw: '1',
        offeredQtyNum: '1',
        offeredUnit: '台',
      },
    ],
  };
  const lifecycle = {
    triggerType: 'initial_quote' as const,
    recordChangeReason: 'initial_entry' as const,
    recordChangeNote: null,
    previousVersionId: null,
    requestId: SCOPE_ID,
    primaryCorrespondenceId: IN_CORR_ID,
    documentOrigins: [{
      documentId: DID, sha256: sha, purposes: ['quote' as const], origin: 'received' as const,
      correspondenceId: IN_CORR_ID, fromVersionId: null,
    }],
  };
  const postWorkspace: InvitationWorkspaceResponse = {
    ...preWorkspace,
    agreement: {
      lockVersion: 2,
      writable: true,
      previews: [],
      tasks: [
        {
          id: CLAR_ID,
          invitationId: IID,
          scopeKind: 'supplier',
          issueType: 'technical',
          status: 'open',
          question: '请补充本轮报价对应的技术协议与供货清单。',
          device: '',
          lockVersion: 1,
          createdAt: '2026-12-22T09:05:00.000Z',
          refs: [],
          context: {
            proposalId: PRID,
            versionId: VID,
            issueKey: 'missing-tech-agreement',
            kind: 'clarify',
            scopeKind: 'supplier',
            wholeOffer: true,
            quoteSection: 'technical',
            issueType: 'missing_technical_agreement',
            title: '尚未提供技术协议',
            requirement: '随报价附技术协议',
            response: '仅提供价格表',
            impact: '暂不可定标',
            blocking: true,
            itemIds: [],
            itemCodes: [],
            lineIds: [],
            pins: [{ documentId: DID, page: 1 }],
          },
        },
      ],
      sheets: {
        [VID]: {
          origins: {
            [storedLineId]: { order: 1, code: 'A1', kind: 'matched', originalMinor: '1000000' },
          },
          fields: [],
          suggestions: [],
          issueTasks: { 'missing-tech-agreement': CLAR_ID },
          mode: 'performance',
        } as never,
      },
    },
    proposals: [
      {
        ...preWorkspace.proposals[0],
        latestVersionId: VID,
        lockVersion: 2,
        versions: [
          {
            id: VID,
            projectId: PID,
            proposalId: PRID,
            invitationId: IID,
            supplierVersionNo: 1,
            entryRevision: 1,
            ...lifecycle,
            basedOnScopeCorrespondenceId: SCOPE_ID,
            currency: 'CNY',
            minorUnit: 2,
            coverTotalMinor: '1000000',
            computedLinesTotalMinor: '1000000',
            taxMode: 'tax_included',
            taxRate: '0.13',
            quoteDate: '2026-12-21',
            validUntil: null,
            isExpired: false,
            deliveryTerms: null,
            commercialTerms: {},
            commercialConditions: [],
            notes: null,
            completeness: {
              hasQuoteDoc: true,
              hasTechAgreementDoc: false,
              missingPurposes: ['tech_agreement'],
              label: '缺技术协议',
              isComplete: false,
            },
            documentLinks: [{ documentId: DID, purposes: ['quote'] }],
            lines: [storedLine],
            createdAt: '2026-12-22T09:05:00.000Z',
          },
        ],
      },
    ],
  };

  const mcpPostWs = await handleInquiryWorkspace(
    {
      getWorkbenchTree: async () => [],
      getInvitationWorkspace: async () => postWorkspace,
    },
    {
      projectId: PID,
      invitationId: IID,
      limit: 20,
      correspondenceLimit: 30,
      clarificationLimit: 40,
      includeHandoffContext: true,
    },
    CTX,
  );
  assert.ok(mcpPostWs.structuredContent.detail?.handoffWorkspace);

  const mcpPostVerify = await handleQuoteVerify(
    {
      verifyQuoteVersions: async () => [
        {
          ...lifecycle,
          proposalId: PRID,
          versionId: VID,
          invitationId: IID,
          supplierName: '测试厂',
          proposalCode: 'A',
          supplierVersionNo: 1,
          entryRevision: 1,
          isLatest: true,
          currency: 'CNY',
          minorUnit: 2,
          coverTotalMinor: '1000000',
          computedLinesTotalMinor: '1000000',
          lineCount: 1,
          hasQuoteDoc: true,
          hasTechAgreementDoc: false,
          hasOriginalReceipt: true,
          hasVerifiedReceipt: true,
          openBlockingIssueCount: 1,
          integrityHold: null,
          verificationStatus: 'verified_missing_tech',
          documents: [
            {
              documentId: DID,
              fileName: '报价单.pdf',
              containsPrice: true,
              contentSha256: sha,
              purposes: ['quote'],
            },
          ],
        },
      ],
    },
    { projectId: PID, versionId: VID, latestOnly: false },
    CTX,
  );
  assert.equal(mcpPostVerify.structuredContent.items[0].verificationStatus, 'verified_missing_tech');
});

test('R2 P0-B：DocumentsService 严格读取 SDK FileMeta { filePath, bucketID }，拒绝 undefined / 错字段回执与路径穿越', async () => {
  const DocumentsServiceCtor = loadCompiledService<new (...args: unknown[]) => {
    uploadAndRegisterDocument: (dto: unknown, actor: unknown) => Promise<unknown>;
  }>('server/modules/documents-auth/documents.service.js', 'DocumentsService');
  assert.ok(DocumentsServiceCtor, 'dist/server/modules/documents-auth/documents.service.js must be compiled');

  const sampleBytes = Buffer.from('hello-quote-original', 'utf8');
  const sampleB64 = sampleBytes.toString('base64');
  let capturedSqlPayload: Record<string, unknown> | null = null;
  const mockDb = {
    execute: async (query: { queryChunks?: unknown[] }) => {
      const strChunk = (query.queryChunks ?? []).find((c) => typeof c === 'string' && c.includes('"fileName"')) as
        | string
        | undefined;
      if (strChunk) capturedSqlPayload = JSON.parse(strChunk);
      return [
        {
          result: {
            id: DID,
            projectId: PID,
            docScope: 'project',
            fileName: '报价.pdf',
            storageType: 'dataloom',
            bucketId: capturedSqlPayload?.bucketId ?? 'B1',
            storagePath: capturedSqlPayload?.storagePath ?? 'actual/file.pdf',
            containsPrice: true,
            contentSha256: capturedSqlPayload?.contentSha256 ?? 'a'.repeat(64),
            fileSize: sampleBytes.length,
            links: [],
          },
        },
      ];
    },
  };
  const mockGuard = { assertProjectAccess: async () => ({ role: 'owner', canViewPrice: true }) };

  // 1) 真实 SDK FileMeta { bucketID: 'B1', filePath: 'actual/file.pdf' } -> 原样进入登记参数！
  const okSvc = new DocumentsServiceCtor(mockDb, mockGuard, {
    upload: async () => ({ bucketID: 'B1', filePath: 'actual/file.pdf' }),
  });
  await okSvc.uploadAndRegisterDocument(
    { projectId: PID, fileName: '报价.pdf', contentBase64: sampleB64 },
    { userId: 'u1', userName: '测试' },
  );
  assert.equal(capturedSqlPayload?.bucketId, 'B1');
  assert.equal(capturedSqlPayload?.storagePath, 'actual/file.pdf');

  // 2) upload 返回 undefined -> fail-closed 502（绝不拼接本地路径入库）
  const emptySvc = new DocumentsServiceCtor(mockDb, mockGuard, {
    upload: async () => undefined,
  });
  await assert.rejects(
    () =>
      emptySvc.uploadAndRegisterDocument(
        { projectId: PID, fileName: '报价.pdf', contentBase64: sampleB64 },
        { userId: 'u1', userName: '测试' },
      ),
    /FileMeta/,
  );

  // 3) upload 返回错误 snake_case { bucket_id, file_path } -> fail-closed 502
  const wrongShapeSvc = new DocumentsServiceCtor(mockDb, mockGuard, {
    upload: async () => ({ bucket_id: 'B1', file_path: 'wrong/file.pdf' }),
  });
  await assert.rejects(
    () =>
      wrongShapeSvc.uploadAndRegisterDocument(
        { projectId: PID, fileName: '报价.pdf', contentBase64: sampleB64 },
        { userId: 'u1', userName: '测试' },
      ),
    /filePath/,
  );

  // 4) storagePath 含目录穿越 .. -> 400 拒绝；SDK 回执返回非法 filePath（如 ../bad.pdf）-> 502 拒绝
  await assert.rejects(
    () =>
      okSvc.uploadAndRegisterDocument(
        { projectId: PID, fileName: '报价.pdf', storagePath: '../secret/escape.pdf' },
        { userId: 'u1', userName: '测试' },
      ),
    /目录穿越/,
  );
  const badReturnedPathSvc = new DocumentsServiceCtor(mockDb, mockGuard, {
    upload: async () => ({ bucketID: 'B1', filePath: '../escaped/file.pdf' }),
  });
  await assert.rejects(
    () =>
      badReturnedPathSvc.uploadAndRegisterDocument(
        { projectId: PID, fileName: '报价.pdf', contentBase64: sampleB64 },
        { userId: 'u1', userName: '测试' },
      ),
    /非法存储路径/,
  );
});

test('R2 P0-C：ItemsService 仅传 quantityNum 更新时绝不下发 quantityRaw:null 静默覆盖原数量文本', async () => {
  const ItemsServiceCtor = loadCompiledService<new (...args: unknown[]) => {
    saveItemRevision: (projectId: string, dto: unknown, actor: unknown) => Promise<unknown>;
  }>('server/modules/project-requirements/items.service.js', 'ItemsService');
  assert.ok(ItemsServiceCtor, 'dist/server/modules/project-requirements/items.service.js must be compiled');

  let captured: Record<string, unknown> | null = null;
  const mockDb = {
    execute: async (query: { queryChunks?: unknown[] }) => {
      const jsonArg = (query.queryChunks ?? []).find((c) => typeof c === 'string' && c.includes('"expectedLockVersion"')) as
        | string
        | undefined;
      if (jsonArg) captured = JSON.parse(jsonArg);
      return [{ result: { ok: true, replayed: false, itemId: ITEM_ID, revisionId: REV_ID, revisionNo: 2 } }];
    },
  };
  const svc = new ItemsServiceCtor(mockDb, { assertProjectAccess: async () => ({ role: 'editor', canViewPrice: false }) });
  await svc.saveItemRevision(
    PID,
    { itemId: ITEM_ID, expectedLockVersion: 1, quantityNum: '2' },
    { userId: 'u1', userName: '编辑' },
  );
  assert.ok(captured, '应生成 SQL 载荷');
  assert.equal('quantityRaw' in captured, false, '仅传 quantityNum 时禁止下发 quantityRaw:null');
  assert.equal(captured.quantityNum, '2');
});

test('R2 P0-D：合报绑定稳定 groupItemIds 后，设备改号 A1->P1 仍保留合报，且新设备复用旧号 A1 不串设备', () => {
  const itemA1Id = '10000000-0000-4000-8000-000000000001';
  const itemA2Id = '10000000-0000-4000-8000-000000000002';
  const itemReusedA1Id = '10000000-0000-4000-8000-000000000003';
  const bundleLine: QuoteLineDto = {
    id: 'ln-bnd',
    proposalVersionId: 'ver-bnd',
    lineNo: 1,
    responseType: 'offered',
    pricingRole: 'single_item',
    bundleBreakable: 'unknown',
    includedInQuoteLineId: null,
    supplierItemName: 'A1/A2 合报泵组',
    supplierSpecText: null,
    quantityRaw: '1 套',
    quantityNum: '1',
    unit: '套',
    unitPriceDecimal: null,
    supplierLineTotalMinor: '5000000',
    hasLineCalcDiff: false,
    deviationLevel: 'normal',
    deviationNote: null,
    techNote: null,
    conditionNote: null,
    sourceDocumentId: DID,
    sourcePageRef: '第1页',
    groupCodes: ['A1', 'A2'],
    groupItemIds: [itemA1Id, itemA2Id],
    itemLinks: [],
  };
  const col: ComparisonColumnView = {
    proposalId: PRID,
    proposalVersionId: 'ver-bnd',
    supplierId: SUP_ID,
    supplierName: '合报厂家',
    proposalTitle: '方案1',
    supplierVersionNo: 1,
    entryRevision: 1,
    currency: 'CNY',
    minorUnit: 2,
    taxMode: 'tax_included',
    taxRate: '13',
    coverTotalMinor: '5000000',
    computedLinesTotalMinor: '5000000',
    basedOnScopeCorrespondenceId: SCOPE_ID,
    currentResponse: true,
    completeness: { hasQuoteDoc: true, hasTechAgreementDoc: true, label: '报价+技术协议' },
    lines: [bundleLine],
    documentLinks: [],
  };
  // offeredItems 必须返回稳定的 itemA1Id, itemA2Id（绝不返回复用 A1 的 itemReusedA1Id）
  const offered = offeredItems([bundleLine], new Map([['A1', itemReusedA1Id], ['A2', itemA2Id]]));
  assert.equal(offered.has(itemA1Id), true);
  assert.equal(offered.has(itemA2Id), true);
  assert.equal(offered.has(itemReusedA1Id), false);

  const res = evaluateComparisonMatrix({
    scopeMode: 'custom_items',
    targetItems: [
      { ...baseItem, projectItemId: itemA1Id, itemCode: 'P1', name: '原A1已改号P1', currentRevisionId: 'r1' },
      { ...baseItem, projectItemId: itemA2Id, itemCode: 'A2', name: '原A2', currentRevisionId: 'r2' },
      { ...baseItem, projectItemId: itemReusedA1Id, itemCode: 'A1', name: '新设备复用旧号A1', currentRevisionId: 'r3' },
    ],
    columns: [col],
    columnMetaByVersionId: {
      'ver-bnd': {
        scopeRevisionByItemId: { [itemA1Id]: 'r1', [itemA2Id]: 'r2' },
        currentScopeItemIds: [itemA1Id, itemA2Id],
        appendedItemIds: [],
        commercialConditions: [],
        commercialTerms: {},
      },
    },
    selectedLines: [],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [],
  });

  const rowP1 = res.targetItems.find((r) => r.projectItemId === itemA1Id)!;
  const rowReused = res.targetItems.find((r) => r.projectItemId === itemReusedA1Id)!;
  assert.equal(rowP1.cellsByVersionId['ver-bnd'].lineTotalMinor, '5000000');
  assert.match(rowP1.cellsByVersionId['ver-bnd'].displayText, /合报/);
  assert.equal(rowReused.cellsByVersionId['ver-bnd'].matchingLineIds.length, 0);
  assert.equal(rowReused.cellsByVersionId['ver-bnd'].status, 'not_invited');

  // R4 P0-D 反例二：网页 indexCoverage / supplierScope / matchesOfferedUnion 必须与后端引擎完全一致（[1, 1, 0]，绝不按旧号 A1 串入新设备）
  const cov = indexCoverage(res.targetItems, res.columns);
  assert.deepEqual(
    [
      cov.count.get(itemA1Id) ?? 0,
      cov.count.get(itemA2Id) ?? 0,
      cov.count.get(itemReusedA1Id) ?? 0,
    ],
    [1, 1, 0],
    '网页覆盖统计在改号及旧号复用后必须严格为 [1, 1, 0]',
  );
  const unionScope = supplierScope(res.targetItems, cov.vendors, 'union');
  assert.deepEqual(
    unionScope.rows.map((r) => r.projectItemId),
    [itemA1Id, itemA2Id],
    '网页报价并集筛选必须排除复用旧号的新设备',
  );
  assert.equal(
    matchesOfferedUnion(res.columns, [itemA1Id, itemA2Id], res.targetItems),
    true,
    '改号后带 groupItemIds 的合报行仍应命中 matchesOfferedUnion',
  );
});

test('R4 P0-D 反例一：普通单机行携带孤立 groupItemIds、重复 UUID 或数量不匹配，在结构校验/收据校验/原表核对/手工核对全链路一律拒绝', () => {
  const itemA = '10000000-0000-4000-8000-000000000011';
  const itemB = '10000000-0000-4000-8000-000000000012';
  const itemC = '10000000-0000-4000-8000-000000000013';
  const sha = 'a'.repeat(64);
  const baseVerifiedDto: PublishProposalVersionRequest = {
    expectedLockVersion: 1,
    idempotencyKey: 'r4-p0d-single-1',
    publishMode: 'new_supplier_version',
    triggerType: 'initial_quote',
    basedOnScopeCorrespondenceId: SCOPE_ID,
    primaryCorrespondenceId: IN_CORR_ID,
    currency: 'CNY',
    minorUnit: 2,
    coverTotalMinor: '100000',
    documentLinks: [{ documentId: DID, purposes: ['quote', 'tech_agreement'] }],
    original: {
      documentId: DID,
      sha256: sha,
      currency: 'CNY',
      minorUnit: 2,
      coverTotalMinor: '100000',
      totalMinor: '100000',
      segments: [{ prefix: '第1页', count: 1, zeroCount: 0 }],
      rows: [
        {
          order: 1,
          code: 'EQ-01',
          documentId: DID,
          location: '第1页第1行',
          quantity: '1',
          unitPrice: '1000',
          amountMinor: '100000',
        },
      ],
    },
    lines: [
      {
        id: 'ln-1',
        lineNo: 1,
        responseType: 'offered',
        pricingRole: 'single_item',
        supplierItemName: '标准渣浆泵',
        quantityRaw: '1 台',
        quantityNum: '1',
        unit: '台',
        unitPriceDecimal: '1000',
        supplierLineTotalMinor: '100000',
        sourceDocumentId: DID,
        sourcePageRef: '第1页第1行',
        deviationLevel: 'normal',
        itemLinks: [{ projectItemId: itemA, coverageRole: 'supply_primary' }],
      },
    ],
    receipt: {
      invitationLock: 1,
      documents: [{ id: DID, sha256: sha, pages: 2, kind: 'combined' }],
      origins: [
        {
          lineNo: 1,
          order: 1,
          code: 'EQ-01',
          kind: 'matched',
          originalMinor: '100000',
        },
      ],
      fields: [
        {
          id: 'f-1',
          lineNo: 1,
          group: 'params',
          label: '流量',
          value: '100m3/h',
          pins: [{ documentId: DID, page: 1 }],
        },
      ],
      issues: [],
      suggestions: [],
    },
    checks: [
      {
        lineNo: 1,
        review: {
          工况用途: { status: '不适用', basis: '标准泵' },
          数量用备: { status: '已核', basis: '1台' },
          性能: { status: '已核', basis: '已核流量', fieldId: 'f-1' },
          供货: { status: '不适用', basis: '整机' },
        },
      },
    ],
  };

  // 基线正常单机报价 -> 全部通过
  assert.equal(validatePublishProposalBodyStructure(baseVerifiedDto).ok, true);
  checkReceipt(baseVerifiedDto);
  verifyOriginal(baseVerifiedDto);

  // 1) 反例一核心：普通 matched 单机行私带孤立 groupItemIds（无 groupCodes）-> 三层校验全拒！
  const orphanOriginDto: PublishProposalVersionRequest = {
    ...baseVerifiedDto,
    receipt: {
      ...baseVerifiedDto.receipt!,
      origins: [{ ...baseVerifiedDto.receipt!.origins[0], groupItemIds: [itemB, itemC] }],
    },
  };
  assert.equal(validatePublishProposalBodyStructure(orphanOriginDto).ok, false);
  assert.throws(() => checkReceipt(orphanOriginDto), /groupItemIds|合报/);
  assert.throws(() => verifyOriginal(orphanOriginDto), /groupItemIds|合报/);

  // 2) 报价行 lines[0] 私带孤立 groupItemIds -> 三层校验全拒！
  const orphanLineDto: PublishProposalVersionRequest = {
    ...baseVerifiedDto,
    lines: [{ ...baseVerifiedDto.lines[0], groupItemIds: [itemB, itemC] }],
  };
  assert.equal(validatePublishProposalBodyStructure(orphanLineDto).ok, false);
  assert.throws(() => checkReceipt(orphanLineDto), /groupItemIds|合报/);
  assert.throws(() => verifyOriginal(orphanLineDto), /groupItemIds|合报/);

  // 3) 合法合报行但携带重复 UUID [itemA, itemA] -> 三层校验全拒！
  const dupGroupDto: PublishProposalVersionRequest = {
    ...baseVerifiedDto,
    original: {
      ...baseVerifiedDto.original!,
      rows: [{ ...baseVerifiedDto.original!.rows[0], code: 'EQ-01/EQ-02' }],
    },
    lines: [
      {
        ...baseVerifiedDto.lines[0],
        itemLinks: [],
        groupCodes: ['EQ-01', 'EQ-02'],
        groupItemIds: [itemA, itemA],
      },
    ],
    receipt: {
      ...baseVerifiedDto.receipt!,
      origins: [
        {
          lineNo: 1,
          order: 1,
          code: 'EQ-01/EQ-02',
          kind: 'extra',
          originalMinor: '100000',
          note: '两工位合报',
          groupCodes: ['EQ-01', 'EQ-02'],
          groupItemIds: [itemA, itemA],
        },
      ],
    },
  };
  assert.equal(validatePublishProposalBodyStructure(dupGroupDto).ok, false);
  assert.throws(() => checkReceipt(dupGroupDto), /去重|一致/);
  assert.throws(() => verifyOriginal(dupGroupDto), /去重|一致/);

  // 4) 合法合报行但 groupCodes(2) 与 groupItemIds(3) 数量不一致 -> 三层校验全拒！
  const mismatchLenDto: PublishProposalVersionRequest = {
    ...dupGroupDto,
    lines: [{ ...dupGroupDto.lines[0], groupItemIds: [itemA, itemB, itemC] }],
    receipt: {
      ...dupGroupDto.receipt!,
      origins: [{ ...dupGroupDto.receipt!.origins[0], groupItemIds: [itemA, itemB, itemC] }],
    },
  };
  assert.equal(validatePublishProposalBodyStructure(mismatchLenDto).ok, false);
  assert.throws(() => checkReceipt(mismatchLenDto), /一致/);
  assert.throws(() => verifyOriginal(mismatchLenDto), /一致/);

  // 5) 手工录入路径（verifyManual）普通单机行携带孤立 groupItemIds -> 拒绝！
  const manualOrphanDto: PublishProposalVersionRequest = {
    expectedLockVersion: 1,
    idempotencyKey: 'r4-manual-orphan',
    publishMode: 'new_supplier_version',
    triggerType: 'initial_quote',
    basedOnScopeCorrespondenceId: SCOPE_ID,
    primaryCorrespondenceId: IN_CORR_ID,
    currency: 'CNY',
    minorUnit: 2,
    coverTotalMinor: '100000',
    manualCheck: { rowCount: 1, totalMinor: '100000' },
    documentLinks: [{ documentId: DID, purposes: ['quote'] }],
    lines: [{ ...baseVerifiedDto.lines[0], groupItemIds: [itemB, itemC] }],
  };
  assert.equal(validatePublishProposalBodyStructure(manualOrphanDto).ok, false);
  assert.throws(() => verifyManual(manualOrphanDto), /groupItemIds|合报/);

  // 6) R5 P1-01：合报行 lines[0].groupItemIds 与 origins[0].groupItemIds 顺序相反 -> 三层校验（含独立 verifyOriginal）全部拒绝！
  const reversedOrderDto: PublishProposalVersionRequest = {
    ...dupGroupDto,
    lines: [{ ...dupGroupDto.lines[0], groupItemIds: [itemB, itemA] }],
    receipt: {
      ...dupGroupDto.receipt!,
      origins: [{ ...dupGroupDto.receipt!.origins[0], groupItemIds: [itemA, itemB] }],
    },
  };
  assert.equal(validatePublishProposalBodyStructure(reversedOrderDto).ok, false);
  assert.throws(() => checkReceipt(reversedOrderDto), /groupItemIds|顺序|一致/);
  assert.throws(() => verifyOriginal(reversedOrderDto), /groupItemIds|顺序|一致/);
});

test('R5 P0-01 & P2-02：改号与旧号复用后，编辑器回填→模式切换→序列化→ResponsesService 保存全程保真 UUID 且范围小计绝不按空 itemLinks 放行错位行', async () => {
  const idA = '10000000-0000-4000-8000-000000000101';
  const idB = '10000000-0000-4000-8000-000000000102';
  const idC = '10000000-0000-4000-8000-000000000103';
  const idOut = '10000000-0000-4000-8000-000000000104';
  // Astra 复现场景：甲(冻结A1→现P1)、乙(冻结B2→现B2)、丙(冻结C3→现A1)、外项(未发函X9)
  const scopeItems = [
    { projectItemId: idA, itemCode: 'A1' },
    { projectItemId: idB, itemCode: 'B2' },
    { projectItemId: idC, itemCode: 'C3' },
  ];
  const projectItems = [
    { id: idA, itemCode: 'P1' },
    { id: idB, itemCode: 'B2' },
    { id: idC, itemCode: 'A1' },
    { id: idOut, itemCode: 'X9' },
  ];

  // 1) 采购员选「丙 + 乙」切换为多工位合报 -> 必须产出冻结编号 ['C3', 'B2'] + 稳定 UUID [idC, idB]
  const builtCB = buildEditorGroupFromItemIds([idC, idB], scopeItems, projectItems);
  assert.equal(builtCB.ok, true);
  assert.deepEqual(builtCB.groupCodes, ['C3', 'B2']);
  assert.deepEqual(builtCB.groupItemIds, [idC, idB]);

  // 2) 未发函设备严禁并入多工位合报
  const builtOut = buildEditorGroupFromItemIds([idOut, idB], scopeItems, projectItems);
  assert.equal(builtOut.ok, false);

  // 3) 序列化完整保留 groupCodes + groupItemIds，并校验真实编译后的 ResponsesService.publishVersion 最终落库归属为 [idC, idB]（绝非 [idA, idB]）
  const serCB = serializeManualLineRelations([
    {
      localKey: 'k1',
      sourceLineId: 'ln-cb',
      groupCodes: builtCB.groupCodes,
      groupItemIds: builtCB.groupItemIds,
      simpleKind: 'single_item',
      feeBindingMode: 'independent',
    },
  ]);
  assert.equal(serCB.error, undefined);
  assert.deepEqual(serCB.relations[0].groupCodes, ['C3', 'B2']);
  assert.deepEqual(serCB.relations[0].groupItemIds, [idC, idB]);

  const ResponsesServiceCtor = loadCompiledService<
    new (...args: unknown[]) => {
      publishVersion: (
        projectId: string,
        proposalId: string,
        dto: PublishProposalVersionRequest,
        actor: { userId: string; userName: string },
      ) => Promise<unknown>;
    }
  >('server/modules/responses/responses.service.js', 'ResponsesService');
  assert.ok(ResponsesServiceCtor, 'dist/server/modules/responses/responses.service.js must be compiled');

  let capturedFullPayload: Record<string, unknown> | null = null;
  let execIdx = 0;
  const collectChunkStrings = (node: unknown, out: string[]): void => {
    if (typeof node === 'string') {
      out.push(node);
      return;
    }
    if (Array.isArray(node)) {
      for (const item of node) collectChunkStrings(item, out);
      return;
    }
    if (node && typeof node === 'object') {
      const rec = node as Record<string, unknown>;
      if (Array.isArray(rec.value)) collectChunkStrings(rec.value, out);
      if (Array.isArray(rec.queryChunks)) collectChunkStrings(rec.queryChunks, out);
    }
  };
  const mockDb = {
    execute: async (query: unknown) => {
      execIdx += 1;
      const parts: string[] = [];
      collectChunkStrings(query, parts);
      if (execIdx === 1) {
        return [
          { project_item_id: idA, frozen_code: 'A1', current_code: 'P1' },
          { project_item_id: idB, frozen_code: 'B2', current_code: 'B2' },
          { project_item_id: idC, frozen_code: 'C3', current_code: 'A1' },
        ];
      }
      for (const c of parts) {
        if (c.includes('"placement"')) {
          try {
            const parsed = JSON.parse(c) as Record<string, unknown>;
            if (parsed && typeof parsed === 'object' && 'placement' in parsed) {
              capturedFullPayload = parsed;
            }
          } catch {
            // ignore non-JSON chunks
          }
        }
      }
      return [{ result: { ok: true, versionId: VID, supplierVersionNo: 1, entryRevision: 1 } }];
    },
  };
  const svc = new ResponsesServiceCtor(mockDb, {
    assertProjectAccess: async () => ({ role: 'owner', canViewPrice: true }),
  });

  await svc.publishVersion(
    PID,
    PRID,
    {
      expectedLockVersion: 1,
      idempotencyKey: 'r5-editor-cb-publish',
      publishMode: 'new_supplier_version',
      triggerType: 'initial_quote',
      basedOnScopeCorrespondenceId: SCOPE_ID,
      requestId: SCOPE_ID,
      primaryCorrespondenceId: IN_CORR_ID,
      currency: 'CNY',
      minorUnit: 2,
      coverTotalMinor: '5000000',
      manualCheck: { rowCount: 1, totalMinor: '5000000' },
      documentLinks: [{ documentId: DID, purposes: ['quote'] }],
      lines: [
        {
          id: 'ln-cb',
          lineNo: 1,
          responseType: 'offered',
          pricingRole: 'single_item',
          supplierItemName: '丙乙合报机组',
          quantityRaw: '1 套',
          quantityNum: '1',
          unit: '套',
          supplierLineTotalMinor: '5000000',
          groupCodes: serCB.relations[0].groupCodes,
          groupItemIds: serCB.relations[0].groupItemIds,
          itemLinks: [],
        },
      ],
    },
    { userId: 'u1', userName: '采购员' },
  );
  assert.ok(capturedFullPayload, 'ResponsesService 必须生成包含 placement 的正式发布载荷');
  const placement1 = (
    (capturedFullPayload as { placement?: Record<string, { groupCodes?: string[]; groupItemIds?: string[] }> })
      .placement ?? {}
  )['1'];
  assert.deepEqual(placement1?.groupCodes, ['C3', 'B2']);
  assert.deepEqual(placement1?.groupItemIds, [idC, idB], '最终落库合报归属必须严格为 [丙, 乙]，绝不漂移为 [甲, 乙]');

  // 4) 反向路径：打开原「甲 + 乙」合报（含已落库 UUID 与无 UUID 历史快照两种形态），切回成套再切回合报 -> 始终锁定 [甲, 乙]！
  const hydratedWithIds = hydrateManualLineRelations(
    [
      {
        id: 'ln-ab',
        lineNo: 1,
        responseType: 'offered',
        pricingRole: 'single_item',
        supplierItemName: '甲乙原合报',
        groupCodes: ['A1', 'B2'],
        groupItemIds: [idA, idB],
        itemLinks: [],
      },
    ],
    ['k-ab'],
    undefined,
    scopeItems,
  );
  assert.deepEqual(hydratedWithIds[0].groupItemIds, [idA, idB]);
  assert.deepEqual(resolveEditorGroupMemberIds(hydratedWithIds[0], scopeItems), [idA, idB]);

  const hydratedLegacy = hydrateManualLineRelations(
    [
      {
        id: 'ln-ab-legacy',
        lineNo: 1,
        responseType: 'offered',
        pricingRole: 'single_item',
        supplierItemName: '甲乙历史合报',
        groupCodes: ['A1', 'B2'],
        itemLinks: [],
      },
    ],
    ['k-ab-legacy'],
    undefined,
    scopeItems,
  );
  assert.deepEqual(
    hydratedLegacy[0].groupItemIds,
    [idA, idB],
    '无 groupItemIds 的历史合报回填必须按冻结发函快照解析为 [甲, 乙]，绝不按当前号 A1 误认作丙',
  );
  const reGroupedAB = buildEditorGroupFromItemIds(hydratedLegacy[0].groupItemIds, scopeItems, projectItems);
  assert.equal(reGroupedAB.ok, true);
  assert.deepEqual(reGroupedAB.groupCodes, ['A1', 'B2']);
  assert.deepEqual(reGroupedAB.groupItemIds, [idA, idB]);

  // 4b) R6 P0 跨发函快照换版（S1: 甲A1/乙B2/丙C3 -> S2: 甲P1/乙B2/丙A1 -> S3: 移出甲，仅乙B2/丙A1）：
  const scopeS1 = [
    { projectItemId: idA, itemCode: 'A1' },
    { projectItemId: idB, itemCode: 'B2' },
    { projectItemId: idC, itemCode: 'C3' },
  ];
  const scopeS2 = [
    { projectItemId: idA, itemCode: 'P1' },
    { projectItemId: idB, itemCode: 'B2' },
    { projectItemId: idC, itemCode: 'A1' },
  ];
  const scopeS3RemovedA = [
    { projectItemId: idB, itemCode: 'B2' },
    { projectItemId: idC, itemCode: 'A1' },
  ];

  // (i) 旧报价已有 [甲, 乙] UUID，跨快照沿用到 S2 -> 必须保持 [甲, 乙] 并重生成 S2 编号 ['P1', 'B2']，且真实 ResponsesService(S2) 成功落库 [甲, 乙]！
  const crossWithUuid = hydrateManualLineRelations(
    [
      {
        id: 'ln-ab-v1',
        lineNo: 1,
        responseType: 'offered',
        pricingRole: 'single_item',
        supplierItemName: '甲乙旧版合报',
        groupCodes: ['A1', 'B2'],
        groupItemIds: [idA, idB],
        itemLinks: [],
      },
    ],
    ['k-cross-1'],
    undefined,
    {
      sourceScopeId: 'scope-s1',
      sourceScopeItems: scopeS1,
      targetScopeId: 'scope-s2',
      targetScopeItems: scopeS2,
    },
  );
  assert.equal(crossWithUuid[0].groupReconfirmReason, null);
  assert.deepEqual(crossWithUuid[0].groupItemIds, [idA, idB]);
  assert.deepEqual(crossWithUuid[0].groupCodes, ['P1', 'B2']);
  const serCrossS2 = serializeManualLineRelations(
    [
      {
        localKey: 'k-cross-1',
        sourceLineId: 'ln-ab-v1',
        groupCodes: crossWithUuid[0].groupCodes,
        groupItemIds: crossWithUuid[0].groupItemIds,
        groupReconfirmReason: crossWithUuid[0].groupReconfirmReason,
        simpleKind: 'single_item',
        feeBindingMode: 'independent',
      },
    ],
    scopeS2,
  );
  assert.equal(serCrossS2.error, undefined);
  assert.deepEqual(serCrossS2.relations[0].groupCodes, ['P1', 'B2']);
  assert.deepEqual(serCrossS2.relations[0].groupItemIds, [idA, idB]);

  let capturedCrossPayload: Record<string, unknown> | null = null;
  let crossExecIdx = 0;
  const mockDbS2 = {
    execute: async (query: unknown) => {
      crossExecIdx += 1;
      const parts: string[] = [];
      collectChunkStrings(query, parts);
      if (crossExecIdx === 1) {
        return [
          { project_item_id: idA, frozen_code: 'P1', current_code: 'P1' },
          { project_item_id: idB, frozen_code: 'B2', current_code: 'B2' },
          { project_item_id: idC, frozen_code: 'A1', current_code: 'A1' },
        ];
      }
      for (const c of parts) {
        if (c.includes('"placement"')) {
          try {
            const parsed = JSON.parse(c) as Record<string, unknown>;
            if (parsed && typeof parsed === 'object' && 'placement' in parsed) {
              capturedCrossPayload = parsed;
            }
          } catch {
            // ignore non-JSON chunks
          }
        }
      }
      return [{ result: { ok: true, versionId: VID, supplierVersionNo: 2, entryRevision: 1 } }];
    },
  };
  const svcS2 = new ResponsesServiceCtor(mockDbS2, {
    assertProjectAccess: async () => ({ role: 'owner', canViewPrice: true }),
  });
  await svcS2.publishVersion(
    PID,
    PRID,
    {
      expectedLockVersion: 2,
      idempotencyKey: 'r6-cross-scope-s2-publish',
      publishMode: 'new_supplier_version',
      triggerType: 'clarification_revision',
      basedOnScopeCorrespondenceId: SCOPE_ID,
      requestId: SCOPE_ID,
      primaryCorrespondenceId: IN_CORR_ID,
      currency: 'CNY',
      minorUnit: 2,
      coverTotalMinor: '5000000',
      manualCheck: { rowCount: 1, totalMinor: '5000000' },
      documentLinks: [{ documentId: DID, purposes: ['quote'] }],
      lines: [
        {
          id: 'ln-ab-v1',
          lineNo: 1,
          responseType: 'offered',
          pricingRole: 'single_item',
          supplierItemName: '甲乙换版合报',
          quantityRaw: '1 套',
          quantityNum: '1',
          unit: '套',
          supplierLineTotalMinor: '5000000',
          groupCodes: serCrossS2.relations[0].groupCodes,
          groupItemIds: serCrossS2.relations[0].groupItemIds,
          itemLinks: [],
        },
      ],
    },
    { userId: 'u1', userName: '采购员' },
  );
  const crossPlacement = (
    (capturedCrossPayload as { placement?: Record<string, { groupCodes?: string[]; groupItemIds?: string[] }> })
      ?.placement ?? {}
  )['1'];
  assert.deepEqual(crossPlacement?.groupCodes, ['P1', 'B2']);
  assert.deepEqual(crossPlacement?.groupItemIds, [idA, idB], '跨快照换版后落库设备身份必须严格保持 [甲, 乙]');

  // (ii) 历史无 UUID 合报跨快照沿用到 S2：有原快照 S1 -> 正确还原 [甲, 乙] 并投影为 S2 ['P1', 'B2']；缺失原快照 S1 -> fail-closed 拒绝自动猜成 [丙, 乙]！
  const crossLegacyWithS1 = hydrateManualLineRelations(
    [
      {
        id: 'ln-leg-v1',
        lineNo: 1,
        responseType: 'offered',
        pricingRole: 'single_item',
        supplierItemName: '历史无UUID合报',
        groupCodes: ['A1', 'B2'],
        itemLinks: [],
      },
    ],
    ['k-leg-1'],
    undefined,
    {
      sourceScopeId: 'scope-s1',
      sourceScopeItems: scopeS1,
      targetScopeId: 'scope-s2',
      targetScopeItems: scopeS2,
    },
  );
  assert.equal(crossLegacyWithS1[0].groupReconfirmReason, null);
  assert.deepEqual(crossLegacyWithS1[0].groupItemIds, [idA, idB]);
  assert.deepEqual(crossLegacyWithS1[0].groupCodes, ['P1', 'B2']);

  const crossLegacyMissingS1 = hydrateManualLineRelations(
    [
      {
        id: 'ln-leg-v1',
        lineNo: 1,
        responseType: 'offered',
        pricingRole: 'single_item',
        supplierItemName: '历史无UUID且缺原快照',
        groupCodes: ['A1', 'B2'],
        itemLinks: [],
      },
    ],
    ['k-leg-2'],
    undefined,
    {
      sourceScopeId: 'scope-s1',
      sourceScopeItems: null,
      targetScopeId: 'scope-s2',
      targetScopeItems: scopeS2,
    },
  );
  assert.ok(crossLegacyMissingS1[0].groupReconfirmReason, '缺失原快照时历史无 UUID 合报必须 fail-closed 要求重选');
  assert.deepEqual(crossLegacyMissingS1[0].groupItemIds, []);
  assert.deepEqual(crossLegacyMissingS1[0].groupCodes, []);
  const serMissingS1 = serializeManualLineRelations(
    [
      {
        localKey: 'k-leg-2',
        groupCodes: crossLegacyMissingS1[0].groupCodes,
        groupItemIds: crossLegacyMissingS1[0].groupItemIds,
        groupReconfirmReason: crossLegacyMissingS1[0].groupReconfirmReason,
        simpleKind: 'single_item',
        feeBindingMode: 'independent',
      },
    ],
    scopeS2,
  );
  assert.ok(serMissingS1.error, '未重新确认的待重选合报必须阻止提交');

  // (iii) 新发函 S3 移出甲（丙复用 A1）-> 旧甲乙合报必须 fail-closed，绝不自动映射到丙！
  const crossRemovedA = hydrateManualLineRelations(
    [
      {
        id: 'ln-ab-v1',
        lineNo: 1,
        responseType: 'offered',
        pricingRole: 'single_item',
        supplierItemName: '甲乙合报遇删项',
        groupCodes: ['A1', 'B2'],
        groupItemIds: [idA, idB],
        itemLinks: [],
      },
    ],
    ['k-rem-1'],
    undefined,
    {
      sourceScopeId: 'scope-s1',
      sourceScopeItems: scopeS1,
      targetScopeId: 'scope-s3',
      targetScopeItems: scopeS3RemovedA,
    },
  );
  assert.ok(crossRemovedA[0].groupReconfirmReason, '新发函删掉甲后必须 fail-closed，绝不可映射到复用 A1 的丙');
  assert.deepEqual(crossRemovedA[0].groupItemIds, []);

  // (iv) 本地草稿恢复（reconcileDraftRowsForTargetScope）从 S1 恢复到 S2：带 UUID 自动切为 S2 编号 ['P1','B2']，无 UUID fail-closed！
  const reconciledDraft = reconcileDraftRowsForTargetScope(
    [
      { groupCodes: ['A1', 'B2'], groupItemIds: [idA, idB], groupReconfirmReason: null },
      { groupCodes: ['A1', 'B2'], groupItemIds: [], groupReconfirmReason: null },
    ],
    {
      sourceScopeId: 'scope-s1',
      sourceScopeItems: null,
      targetScopeId: 'scope-s2',
      targetScopeItems: scopeS2,
    },
  );
  assert.deepEqual(reconciledDraft[0].groupCodes, ['P1', 'B2']);
  assert.deepEqual(reconciledDraft[0].groupItemIds, [idA, idB]);
  assert.equal(reconciledDraft[0].groupReconfirmReason, null);
  assert.ok(reconciledDraft[1].groupReconfirmReason);
  assert.deepEqual(reconciledDraft[1].groupItemIds, []);

  // (v) 内部更正（sourceScopeId === targetScopeId === S1）：始终绑定原发函 S1！
  const internalRevS1 = hydrateManualLineRelations(
    [
      {
        id: 'ln-ab-v1',
        lineNo: 1,
        responseType: 'offered',
        pricingRole: 'single_item',
        supplierItemName: '甲乙内部更正',
        groupCodes: ['A1', 'B2'],
        itemLinks: [],
      },
    ],
    ['k-int-1'],
    undefined,
    {
      sourceScopeId: 'scope-s1',
      sourceScopeItems: scopeS1,
      targetScopeId: 'scope-s1',
      targetScopeItems: scopeS1,
    },
  );
  assert.equal(internalRevS1[0].groupReconfirmReason, null);
  assert.deepEqual(internalRevS1[0].groupCodes, ['A1', 'B2']);
  assert.deepEqual(internalRevS1[0].groupItemIds, [idA, idB]);

  // 4c) R6 P1 服务端直编合报实测：compileSimpleVerifiedQuote 编译专业合报 -> TS 三层校验全部通过；
  // 并且 Astra 反例（line 有正确 groupItemIds 但缺 groupCodes）TS 校验直接拦截！
  const r6Sha = 'b'.repeat(64);
  const compiledGroup = compileSimpleVerifiedQuote(
    {
      primaryCorrespondenceId: IN_CORR_ID,
      header: {
        quoteDate: '2026-12-22',
        taxMode: 'tax_included',
        taxRate: '0.13',
        currency: 'CNY',
        minorUnit: 2,
        coverTotalMinor: '20000000',
      },
      documents: [{ documentId: DID, kind: 'combined', purposes: ['quote', 'tech_agreement'] }],
      original: {
        documentId: DID,
        sha256: r6Sha,
        currency: 'CNY',
        minorUnit: 2,
        coverTotalMinor: '20000000',
        totalMinor: '20000000',
        segments: [{ prefix: '报价第1页', count: 1, zeroCount: 0 }],
        rows: [
          {
            order: 1,
            code: 'A1/B2',
            documentId: DID,
            location: '报价第1页第1行',
            quantity: '1',
            unitPrice: '200000',
            amountMinor: '20000000',
            mathRole: 'add',
          },
        ],
      },
      lines: [
        {
          lineNo: 1,
          fromOrder: 1,
          supplierItemName: '两工位合报泵组',
          supplierSpecText: 'P-200',
          quantityRaw: '1套',
          quantityNum: '1',
          unit: '套',
          unitPriceDecimal: '200000',
          supplierLineTotalMinor: '20000000',
          binding: {
            kind: 'group',
            groupCodes: ['A1', 'B2'],
            pricing: 'bundle_total',
            note: 'R6两工位合报',
          },
        },
      ],
      fields: [
        {
          id: 'f-r6-1',
          lineNo: 1,
          group: 'params',
          label: '处理能力',
          value: '100 m3/h',
          pins: [{ documentId: DID, page: 1 }],
        },
      ],
      issues: [],
    },
    {
      projectId: PID,
      proposalId: PRID,
      proposalCode: 'S1',
      proposalLockVersion: 1,
      latestVersionId: null,
      supplierName: 'R6测试厂',
      roundNo: 1,
      invitationId: IID,
      invitationLockVersion: 1,
      basedOnScopeCorrespondenceId: SCOPE_ID,
      correspondence: { id: IN_CORR_ID, eventType: 'inbound_files', requestId: SCOPE_ID },
      scopeItems: [
        {
          projectItemId: idA,
          frozenCode: 'A1',
          currentCode: 'A1',
          itemKind: 'demand',
          itemRole: 'main',
          status: 'active',
          sentRevisionId: REV_ID,
          currentRevisionId: REV_ID,
          inquiryQuantity: '1 台',
          snapshotQuantityNum: '1',
          snapshotUnit: '台',
        },
        {
          projectItemId: idB,
          frozenCode: 'B2',
          currentCode: 'B2',
          itemKind: 'demand',
          itemRole: 'main',
          status: 'active',
          sentRevisionId: REV_ID,
          currentRevisionId: REV_ID,
          inquiryQuantity: '1 台',
          snapshotQuantityNum: '1',
          snapshotUnit: '台',
        },
      ],
      documentsById: new Map([[DID, { id: DID, fileName: '合报.pdf', contentSha256: r6Sha, pages: 1 }]]),
      previousOriginal: null,
      humanClosedIssuesByKey: new Map(),
    },
  );
  assert.equal(
    validatePublishProposalBodyStructure(compiledGroup.dto).ok,
    true,
    'R6 P1: 服务端编译的专业合报载荷必须 100% 通过 TS validatePublishProposalBodyStructure',
  );
  checkReceipt(compiledGroup.dto);
  verifyOriginal(compiledGroup.dto);
  assert.deepEqual(compiledGroup.dto.lines[0].groupItemIds, [idA, idB]);
  const brokenMissingCodes = structuredClone(compiledGroup.dto);
  delete brokenMissingCodes.lines[0].groupCodes;
  assert.equal(
    validatePublishProposalBodyStructure(brokenMissingCodes).ok,
    false,
    'R6 P1: 必须直接拒绝有 groupItemIds 但缺 groupCodes 的报价行',
  );

  // 5) P2-02 范围小计：即使单元格误挂了一个 itemLinks=[] 但 groupItemIds=[idA, idB] 的合报行到复用旧号的新设备 idC 上，computeScopedQuoteSummary 也不得把 idC 计入已覆盖/小计！
  const abLine: QuoteLineDto = {
    id: 'ln-ab-sum',
    proposalVersionId: 'ver-ab-sum',
    lineNo: 1,
    responseType: 'offered',
    pricingRole: 'single_item',
    bundleBreakable: 'unknown',
    includedInQuoteLineId: null,
    supplierItemName: '甲乙合报',
    supplierSpecText: null,
    quantityRaw: '1 套',
    quantityNum: '1',
    unit: '套',
    unitPriceDecimal: null,
    supplierLineTotalMinor: '5000000',
    hasLineCalcDiff: false,
    deviationLevel: 'normal',
    deviationNote: null,
    techNote: null,
    conditionNote: null,
    sourceDocumentId: DID,
    sourcePageRef: '第1页',
    groupCodes: ['A1', 'B2'],
    groupItemIds: [idA, idB],
    itemLinks: [],
  };
  const colAb: ComparisonColumnView = {
    proposalId: PRID,
    proposalVersionId: 'ver-ab-sum',
    supplierId: SUP_ID,
    supplierName: '合报厂',
    proposalTitle: '方案1',
    supplierVersionNo: 1,
    entryRevision: 1,
    currency: 'CNY',
    minorUnit: 2,
    taxMode: 'tax_included',
    taxRate: '13',
    coverTotalMinor: '5000000',
    computedLinesTotalMinor: '5000000',
    basedOnScopeCorrespondenceId: SCOPE_ID,
    currentResponse: true,
    completeness: { hasQuoteDoc: true, hasTechAgreementDoc: true, label: '报价+技术协议' },
    lines: [abLine],
    documentLinks: [],
  };
  const fakeLeakedRowC = {
    projectItemId: idC,
    itemCode: 'A1',
    name: '丙（复用旧号A1）',
    itemKind: 'demand' as const,
    currentRevisionId: 'r-c',
    currentRevisionNo: 1,
    modelSpec: null,
    quantityRaw: '1',
    quantityNum: '1',
    unit: '台',
    sortOrder: 3,
    cellsByVersionId: {
      'ver-ab-sum': {
        status: 'quoted' as const,
        inScopeAtQuoteTime: true,
        inCurrentScope: true,
        matchingLineIds: ['ln-ab-sum'],
        displayText: '误挂测试',
        lines: [
          {
            quoteLineId: 'ln-ab-sum',
            lineNo: 1,
            supplierItemName: '甲乙合报',
            responseType: 'offered' as const,
            pricingRole: 'single_item' as const,
            bundleBreakable: 'unknown' as const,
            supplierLineTotalMinor: '5000000',
            deviationLevel: 'normal' as const,
          },
        ],
      },
    },
  };
  const summaryC = summarizeScopedColumn(colAb, [fakeLeakedRowC]);
  assert.equal(summaryC.coveredCount, 0, 'P2-02: lineSuppliesRow 必须先核对 groupItemIds，绝不对 itemLinks=[] 提前放行');
  assert.equal(summaryC.amountMinor, null);
});

test('R7 P1-01/02/03 & R9 P0-01：草稿含待重选合报拒绝静默清空、异步加载无损回填、内部更正隔离及无UUID跨快照失败后刷新终验', async () => {
  const idA = '10000000-0000-4000-8000-000000000201';
  const idB = '10000000-0000-4000-8000-000000000202';
  const idC = '10000000-0000-4000-8000-000000000203';
  const idD = '10000000-0000-4000-8000-000000000204';
  const scopeS1 = [
    { projectItemId: idA, itemCode: 'A1' },
    { projectItemId: idB, itemCode: 'B2' },
    { projectItemId: idC, itemCode: 'C3' },
    { projectItemId: idD, itemCode: 'D4' },
  ];
  const scopeS2 = [
    { projectItemId: idB, itemCode: 'B2' },
    { projectItemId: idC, itemCode: 'A1' },
    { projectItemId: idD, itemCode: 'D4' },
  ];

  // 1) P1-01：两行草稿（第1行合法丙丁合报 + 第2行因甲移出范围而待重选）-> serializeManualLineRelations 必须返回明确 error，
  //    且调用方（saveDraft / buildPublishPayload）抛错拦截，绝不把第1行合报或父子关系静默清空落库！
  const mixedDraftRows = [
    {
      localKey: 'k1',
      sourceLineId: 'ln-cd',
      groupCodes: ['A1', 'D4'],
      groupItemIds: [idC, idD],
      groupReconfirmReason: null,
      simpleKind: 'single_item' as const,
      feeBindingMode: 'independent' as const,
    },
    {
      localKey: 'k2',
      sourceLineId: 'ln-ab',
      groupCodes: [] as string[],
      groupItemIds: [] as string[],
      groupReconfirmReason: '原合报包含已移出本轮发函范围的设备，请点击「关联」重新确认本轮合报设备',
      simpleKind: 'single_item' as const,
      feeBindingMode: 'independent' as const,
    },
  ];
  const mixedRes = serializeManualLineRelations(mixedDraftRows, scopeS2, {
    requireTargetScope: true,
  });
  assert.ok(mixedRes.error, 'P1-01: 存在待重选合报行时必须返回阻断错误供草稿保存和发布前置拦截');
  assert.match(mixedRes.error!, /第 2 行/);

  // 2) P1-02：异步快照延迟返回期间用户已修改金额 888 与行2手工改选 -> patchPendingGroupRowsAfterScopeLoad 仅无损回填未手工改选的待重选行，绝不覆盖用户输入！
  const userEditedRows = [
    {
      localKey: 'k-pending',
      supplierItemName: '历史合报行',
      totalYuanText: '888',
      groupCodes: [] as string[],
      groupItemIds: [] as string[],
      groupReconfirmReason: '目标发函冻结范围尚未加载完成，暂不可跳过范围校验，请稍候或重试加载',
    },
    {
      localKey: 'k-manual',
      supplierItemName: '用户已手工重选的合报行',
      totalYuanText: '666',
      groupCodes: ['A1', 'D4'],
      groupItemIds: [idC, idD],
      groupReconfirmReason: null,
    },
  ];
  const patched = patchPendingGroupRowsAfterScopeLoad(
    userEditedRows,
    {
      'k-pending': { groupCodes: ['C3', 'B2'], groupItemIds: [] },
      'k-manual': { groupCodes: ['A1', 'B2'], groupItemIds: [idA, idB] },
    },
    {
      sourceScopeId: 'scope-s1',
      sourceScopeItems: scopeS1,
      targetScopeId: 'scope-s1',
      targetScopeItems: scopeS1,
    },
  );
  assert.equal(patched[0].totalYuanText, '888', 'P1-02: 用户刚修改的报价金额绝不可被异步快照覆盖回旧值');
  assert.deepEqual(patched[0].groupItemIds, [idC, idB], 'P1-02: 待回填的历史合报行必须按 S1 准确恢复 [丙, 乙]');
  assert.deepEqual(patched[0].groupCodes, ['C3', 'B2']);
  assert.equal(patched[0].groupReconfirmReason, null);
  assert.equal(patched[1].totalYuanText, '666');
  assert.deepEqual(patched[1].groupItemIds, [idC, idD], 'P1-02: 用户已手动重选的行绝不可被异步回调覆盖');

  // 3) P1-03：内部更正绑定 S1 而工作区当前为 S2 时，S1 加载中或加载失败绝不静默回退到 S2！
  const loadingStatus = resolveEditorScopeStatus({
    editMode: 'internal_revision',
    editBaseVersionScopeId: 'scope-s1',
    currentWorkspaceScopeId: 'scope-s2',
    currentWorkspaceScopeItems: scopeS2,
    cachedScopesById: { 'scope-s1': { status: 'loading' } },
  });
  assert.equal(loadingStatus.status, 'loading');
  assert.deepEqual(loadingStatus.items, [], 'P1-03: S1 加载中绝不可回退到 S2');

  const errorStatus = resolveEditorScopeStatus({
    editMode: 'internal_revision',
    editBaseVersionScopeId: 'scope-s1',
    currentWorkspaceScopeId: 'scope-s2',
    currentWorkspaceScopeItems: scopeS2,
    cachedScopesById: { 'scope-s1': { status: 'error', error: '503' } },
  });
  assert.equal(errorStatus.status, 'error');
  assert.deepEqual(errorStatus.items, [], 'P1-03: S1 加载失败绝不可回退到 S2');

  const readyStatus = resolveEditorScopeStatus({
    editMode: 'internal_revision',
    editBaseVersionScopeId: 'scope-s1',
    currentWorkspaceScopeId: 'scope-s2',
    currentWorkspaceScopeItems: scopeS2,
    cachedScopesById: { 'scope-s1': { status: 'ready', items: scopeS1 } },
  });
  assert.equal(readyStatus.status, 'ready');
  assert.deepEqual(readyStatus.items, scopeS1);

  // 目标快照 ID 明确存在但目标列表为空 -> reconcile 与 serialize 均 fail-closed，绝不跳过目标范围核验！
  const emptyTargetReconcile = reconcileGroupIdentityForTargetScope(['C3', 'B2'], [idC, idB], {
    sourceScopeId: 'scope-s1',
    sourceScopeItems: null,
    targetScopeId: 'scope-s1',
    targetScopeItems: [],
  });
  assert.ok(emptyTargetReconcile.reconfirmReason, 'P1-03: 目标快照未就绪时必须 fail-closed');
  assert.deepEqual(emptyTargetReconcile.groupItemIds, []);

  const emptyTargetSerialize = serializeManualLineRelations(
    [
      {
        localKey: 'k-empty-target',
        groupCodes: ['C3', 'B2'],
        groupItemIds: [idC, idB],
        groupReconfirmReason: null,
        simpleKind: 'single_item',
        feeBindingMode: 'independent',
      },
    ],
    [],
    { requireTargetScope: true },
  );
  assert.ok(emptyTargetSerialize.error, 'P1-03: requireTargetScope=true 且目标快照为空时必须拒绝保存/提交');

  // 4) R8 P1-04 完整组合回归：人工改选丙丁 [C3,D4] 金额 888 -> 自动保存 -> 刷新但 S1 尚未加载（清空界面归属并持久化 pendingRawGroup）->
  //    自动保存把清空后的行写回本地草稿 -> S1 加载失败 -> 再次刷新（内存 ref 已清空）-> S1 加载成功 -> 必须完整还原丙丁与金额 888 并通过序列化！
  const manualDraftRow = {
    localKey: 'k-reload',
    sourceLineId: 'ln-cd-reload',
    totalYuanText: '888',
    groupCodes: ['C3', 'D4'],
    groupItemIds: [idC, idD],
    groupReconfirmReason: null as string | null,
    pendingRawGroup: null as { groupCodes: string[]; groupItemIds: string[]; sourceScopeId?: string | null } | null,
    simpleKind: 'single_item' as const,
    feeBindingMode: 'independent' as const,
  };
  // 首次刷新（S1 尚未加载）-> 清空展示归属，但把恢复依据持久化到 pendingRawGroup
  const afterReload1 = reconcileDraftRowsForTargetScope([manualDraftRow], {
    sourceScopeId: 'scope-s1',
    sourceScopeItems: null,
    targetScopeId: 'scope-s1',
    targetScopeItems: null,
  });
  assert.deepEqual(afterReload1[0].groupCodes, []);
  assert.deepEqual(afterReload1[0].groupItemIds, []);
  assert.ok(afterReload1[0].groupReconfirmReason);
  assert.deepEqual(afterReload1[0].pendingRawGroup?.groupItemIds, [idC, idD]);

  // 模拟自动保存到 localStorage（JSON 往返），S1 请求失败，随后再次刷新页面（组件内存 ref 全空）
  const savedAfterFailure = JSON.parse(JSON.stringify(afterReload1)) as typeof afterReload1;
  const afterReload2 = reconcileDraftRowsForTargetScope(savedAfterFailure, {
    sourceScopeId: 'scope-s1',
    sourceScopeItems: null,
    targetScopeId: 'scope-s1',
    targetScopeItems: null,
  });
  assert.deepEqual(
    afterReload2[0].pendingRawGroup?.groupItemIds,
    [idC, idD],
    'R8 P1-04: 连续刷新且 S1 失败后，行内 pendingRawGroup 恢复依据绝不可丢失',
  );

  // 第二次刷新后 S1 终于异步加载成功（即使外部 pendingRawGroupsByKey 为空，也必须从行内 pendingRawGroup 无损还原！）
  const restoredAfterS1Ready = patchPendingGroupRowsAfterScopeLoad(afterReload2, {}, {
    sourceScopeId: 'scope-s1',
    sourceScopeItems: scopeS1,
    targetScopeId: 'scope-s1',
    targetScopeItems: scopeS1,
  });
  assert.equal(restoredAfterS1Ready[0].totalYuanText, '888');
  assert.deepEqual(restoredAfterS1Ready[0].groupCodes, ['C3', 'D4']);
  assert.deepEqual(restoredAfterS1Ready[0].groupItemIds, [idC, idD]);
  assert.equal(restoredAfterS1Ready[0].groupReconfirmReason, null);
  assert.equal(restoredAfterS1Ready[0].pendingRawGroup, null);
  const serRestored = serializeManualLineRelations(restoredAfterS1Ready, scopeS1, {
    requireTargetScope: true,
  });
  assert.equal(serRestored.error, undefined);
  assert.deepEqual(serRestored.relations[0].groupCodes, ['C3', 'D4']);
  assert.deepEqual(serRestored.relations[0].groupItemIds, [idC, idD]);

  // 5) R8 P2-01：空快照（ready + items=[]）但存在合报行 -> getEditorScopeBlockingState 必须返回明确阻断提示与 canRetry=true；无合报行则不阻断
  const emptyReadyStatus = resolveEditorScopeStatus({
    editMode: 'internal_revision',
    editBaseVersionScopeId: 'scope-s1',
    currentWorkspaceScopeId: 'scope-s2',
    currentWorkspaceScopeItems: scopeS2,
    cachedScopesById: { 'scope-s1': { status: 'ready', items: [] } },
  });
  assert.equal(emptyReadyStatus.status, 'ready');
  const blockWithGroups = getEditorScopeBlockingState(emptyReadyStatus, true);
  assert.ok(blockWithGroups.reason, 'R8 P2-01: 空快照遇到合报行必须给出明确阻断提示');
  assert.equal(blockWithGroups.canRetry, true, 'R8 P2-01: 空快照遇到合报行必须提供重试入口');
  const blockWithoutGroups = getEditorScopeBlockingState(emptyReadyStatus, false);
  assert.equal(blockWithoutGroups.reason, null);

  // 6) R9 P0-01 完整跨快照失败后刷新回归：
  //    历史无 UUID 合报（S1 甲=A1, 乙=B2）-> 跨至 S2（甲=P1, 乙=B2, 丙=A1, 丁=D4）-> S1 请求 503 失败 -> 自动保存 ->
  //    刷新页面（外层仅持有 S2 快照）-> 绝不可将 S2 误当作 S1 解析成 [丙, 乙]！必须保持阻断并识别需重拉 S1 ->
  //    随后 S1 重试成功 -> 精确恢复 [甲, 乙] 并投影为 S2 编号 ['P1', 'B2'] -> 真实编译 ResponsesService(S2) 最终 placement 严格为 [甲, 乙]！
  const scopeS2WithRenamedA = [
    { projectItemId: idA, itemCode: 'P1' },
    { projectItemId: idB, itemCode: 'B2' },
    { projectItemId: idC, itemCode: 'A1' },
    { projectItemId: idD, itemCode: 'D4' },
  ];
  const initialCrossHydrate = hydrateManualLineRelations(
    [
      {
        id: 'ln-r9-legacy',
        lineNo: 1,
        responseType: 'offered',
        pricingRole: 'single_item',
        supplierItemName: '甲乙历史合报',
        groupCodes: ['A1', 'B2'],
        itemLinks: [],
      },
    ],
    ['k-r9'],
    undefined,
    {
      sourceScopeId: 'scope-s1',
      targetScopeId: 'scope-s2',
      scopesById: { 'scope-s2': scopeS2WithRenamedA }, // S1 尚未加载 / 503 失败
    },
  );
  assert.ok(initialCrossHydrate[0].groupReconfirmReason, 'R9 P0: S1 未加载时必须 fail-closed');
  assert.deepEqual(initialCrossHydrate[0].pendingRawGroup, {
    groupCodes: ['A1', 'B2'],
    groupItemIds: [],
    sourceScopeId: 'scope-s1',
  });

  // 模拟自动保存到 localStorage（顶层 targetScopeCorrespondenceId='scope-s2'）并刷新页面：
  const savedCrossRows = JSON.parse(
    JSON.stringify([
      {
        localKey: 'k-r9',
        sourceLineId: 'ln-r9-legacy',
        totalYuanText: '888',
        groupCodes: initialCrossHydrate[0].groupCodes,
        groupItemIds: initialCrossHydrate[0].groupItemIds,
        groupReconfirmReason: initialCrossHydrate[0].groupReconfirmReason,
        pendingRawGroup: initialCrossHydrate[0].pendingRawGroup,
        simpleKind: 'single_item' as const,
        feeBindingMode: 'independent' as const,
      },
    ]),
  );

  // 即使调用方同时以 scopesById:{S2} 或旧式外层 sourceScopeId='scope-s2' + sourceScopeItems=S2 恢复，也绝不可错配把 A1 解成丙！
  const afterCrossReload = reconcileDraftRowsForTargetScope(savedCrossRows, {
    sourceScopeId: 'scope-s2',
    sourceScopeItems: scopeS2WithRenamedA,
    targetScopeId: 'scope-s2',
    targetScopeItems: scopeS2WithRenamedA,
    scopesById: { 'scope-s2': scopeS2WithRenamedA },
  });
  assert.ok(afterCrossReload[0].groupReconfirmReason, 'R9 P0: 刷新后 S1 仍未加载必须继续阻断，绝不误认丙乙');
  assert.deepEqual(afterCrossReload[0].groupItemIds, [], 'R9 P0: 绝不可把 S2 的丙(A1) 误配给 S1 的甲(A1)');
  assert.deepEqual(
    collectMissingSourceScopeIds(afterCrossReload, { 'scope-s2': scopeS2WithRenamedA }),
    ['scope-s1'],
    'R9 P0: 刷新后必须自动识别并重拉缺失的来源快照 S1',
  );
  // 同样核验不传 scopesById 的旧式调用路径也绝不将外层 S2 透传给行内 S1！
  const afterCrossReloadNoMap = reconcileDraftRowsForTargetScope(savedCrossRows, {
    sourceScopeId: 'scope-s2',
    sourceScopeItems: scopeS2WithRenamedA,
    targetScopeId: 'scope-s2',
    targetScopeItems: scopeS2WithRenamedA,
  });
  assert.ok(afterCrossReloadNoMap[0].groupReconfirmReason);
  assert.deepEqual(afterCrossReloadNoMap[0].groupItemIds, []);

  // S1 重试加载成功 -> patchPendingGroupRowsAfterScopeLoad 通过 scopesById:{S1, S2} 精准还原 [甲, 乙] -> S2 编号 ['P1', 'B2']！
  const recoveredCross = patchPendingGroupRowsAfterScopeLoad(afterCrossReload, {}, {
    sourceScopeId: 'scope-s2',
    targetScopeId: 'scope-s2',
    scopesById: { 'scope-s1': scopeS1, 'scope-s2': scopeS2WithRenamedA },
  });
  assert.equal(recoveredCross[0].groupReconfirmReason, null);
  assert.equal(recoveredCross[0].pendingRawGroup, null);
  assert.equal(recoveredCross[0].totalYuanText, '888');
  assert.deepEqual(recoveredCross[0].groupCodes, ['P1', 'B2']);
  assert.deepEqual(recoveredCross[0].groupItemIds, [idA, idB], 'R9 P0: S1 恢复后必须准确归属 [甲, 乙]，绝非 [丙, 乙]');

  const serRecoveredCross = serializeManualLineRelations(recoveredCross, scopeS2WithRenamedA, {
    requireTargetScope: true,
  });
  assert.equal(serRecoveredCross.error, undefined);
  assert.deepEqual(serRecoveredCross.relations[0].groupCodes, ['P1', 'B2']);
  assert.deepEqual(serRecoveredCross.relations[0].groupItemIds, [idA, idB]);

  // 直接喂给已编译的 ResponsesService.publishVersion（目标库快照 S2）验证最终 placement 归属严格为 [甲, 乙]（绝非 [丙, 乙]）！
  const ResponsesServiceCtor = loadCompiledService<
    new (...args: unknown[]) => {
      publishVersion: (
        projectId: string,
        proposalId: string,
        dto: PublishProposalVersionRequest,
        actor: { userId: string; userName: string },
      ) => Promise<unknown>;
    }
  >('server/modules/responses/responses.service.js', 'ResponsesService');
  assert.ok(ResponsesServiceCtor, 'dist/server/modules/responses/responses.service.js must be compiled');
  let capturedR9Payload: Record<string, unknown> | null = null;
  let r9ExecIdx = 0;
  const collectR9Strings = (node: unknown, out: string[]): void => {
    if (typeof node === 'string') {
      out.push(node);
      return;
    }
    if (Array.isArray(node)) {
      for (const item of node) collectR9Strings(item, out);
      return;
    }
    if (node && typeof node === 'object') {
      const rec = node as Record<string, unknown>;
      if (Array.isArray(rec.value)) collectR9Strings(rec.value, out);
      if (Array.isArray(rec.queryChunks)) collectR9Strings(rec.queryChunks, out);
    }
  };
  const mockDbR9 = {
    execute: async (query: unknown) => {
      r9ExecIdx += 1;
      const parts: string[] = [];
      collectR9Strings(query, parts);
      if (r9ExecIdx === 1) {
        return [
          { project_item_id: idA, frozen_code: 'P1', current_code: 'P1' },
          { project_item_id: idB, frozen_code: 'B2', current_code: 'B2' },
          { project_item_id: idC, frozen_code: 'A1', current_code: 'A1' },
          { project_item_id: idD, frozen_code: 'D4', current_code: 'D4' },
        ];
      }
      for (const c of parts) {
        if (c.includes('"placement"')) {
          try {
            const parsed = JSON.parse(c) as Record<string, unknown>;
            if (parsed && typeof parsed === 'object' && 'placement' in parsed) {
              capturedR9Payload = parsed;
            }
          } catch {
            // ignore non-JSON chunks
          }
        }
      }
      return [{ result: { ok: true, versionId: VID, supplierVersionNo: 2, entryRevision: 1 } }];
    },
  };
  const svcR9 = new ResponsesServiceCtor(mockDbR9, {
    assertProjectAccess: async () => ({ role: 'owner', canViewPrice: true }),
  });
  await svcR9.publishVersion(
    PID,
    PRID,
    {
      expectedLockVersion: 2,
      idempotencyKey: 'r9-p0-cross-reload-publish',
      publishMode: 'new_supplier_version',
      triggerType: 'clarification_revision',
      basedOnScopeCorrespondenceId: SCOPE_ID,
      requestId: SCOPE_ID,
      primaryCorrespondenceId: IN_CORR_ID,
      currency: 'CNY',
      minorUnit: 2,
      coverTotalMinor: '88800',
      manualCheck: { rowCount: 1, totalMinor: '88800' },
      documentLinks: [{ documentId: DID, purposes: ['quote'] }],
      lines: [
        {
          id: 'ln-r9-legacy',
          lineNo: 1,
          responseType: 'offered',
          pricingRole: 'single_item',
          supplierItemName: '甲乙历史合报',
          quantityRaw: '1 套',
          quantityNum: '1',
          unit: '套',
          supplierLineTotalMinor: '88800',
          groupCodes: serRecoveredCross.relations[0].groupCodes,
          groupItemIds: serRecoveredCross.relations[0].groupItemIds,
          itemLinks: [],
        },
      ],
    },
    { userId: 'u1', userName: '采购员' },
  );
  const r9Placement1 = (
    (capturedR9Payload as { placement?: Record<string, { groupCodes?: string[]; groupItemIds?: string[] }> })
      ?.placement ?? {}
  )['1'];
  assert.deepEqual(r9Placement1?.groupCodes, ['P1', 'B2']);
  assert.deepEqual(
    r9Placement1?.groupItemIds,
    [idA, idB],
    'R9 P0: 最终后端 placement 必须严格归属 [甲, 乙]，绝不可串给 [丙, 乙]',
  );

  // 7) R9 P2-01：当前工作区快照（targetScopeId === currentWorkspaceScopeId）最初为空 -> 重试刷新拿到非空 S2 -> 自动回填并恢复序列化！
  const emptyCurrentDraft = reconcileDraftRowsForTargetScope(
    [
      {
        localKey: 'k-cur-empty',
        totalYuanText: '777',
        groupCodes: ['P1', 'B2'],
        groupItemIds: [idA, idB],
        groupReconfirmReason: null as string | null,
        pendingRawGroup: null as { groupCodes: string[]; groupItemIds: string[]; sourceScopeId?: string | null } | null,
        simpleKind: 'single_item' as const,
        feeBindingMode: 'independent' as const,
      },
    ],
    {
      sourceScopeId: 'scope-s2',
      targetScopeId: 'scope-s2',
      scopesById: {},
    },
  );
  assert.ok(emptyCurrentDraft[0].groupReconfirmReason);
  assert.deepEqual(emptyCurrentDraft[0].pendingRawGroup?.groupItemIds, [idA, idB]);
  const refetchedCurrent = patchPendingGroupRowsAfterScopeLoad(emptyCurrentDraft, {}, {
    sourceScopeId: 'scope-s2',
    targetScopeId: 'scope-s2',
    scopesById: { 'scope-s2': scopeS2WithRenamedA },
  });
  assert.equal(refetchedCurrent[0].groupReconfirmReason, null);
  assert.equal(refetchedCurrent[0].totalYuanText, '777');
  assert.deepEqual(refetchedCurrent[0].groupCodes, ['P1', 'B2']);
  assert.deepEqual(refetchedCurrent[0].groupItemIds, [idA, idB]);

  // 8) R10 P0-01 旧版 637ef2f 真实草稿格式（无 targetScopeCorrespondenceId、无 groupItemIds、仅 groupCodes:['A1','B2']）
  //    + 多来源快照乱序返回（S1 / S3）：未知来源行必须始终阻断，绝不可在自动回填、连续刷新或异步乱序返回时继承目标 S2 或他行 S1/S3！
  const scopeS3 = [
    { projectItemId: idD, itemCode: 'A1' },
    { projectItemId: idB, itemCode: 'B2' },
  ];
  const old637DraftRows = [
    {
      localKey: 'k-old-unknown',
      totalYuanText: '500',
      groupCodes: ['A1', 'B2'],
      groupItemIds: [] as string[],
      groupReconfirmReason: null as string | null,
      pendingRawGroup: null as { groupCodes: string[]; groupItemIds: string[]; sourceScopeId?: string | null } | null,
      simpleKind: 'single_item' as const,
      feeBindingMode: 'independent' as const,
    },
  ];
  // 首次恢复（saved.targetScopeCorrespondenceId 不存在 -> sourceScopeId=null，目标 S2 已就绪）
  const firstRestoreUnknown = reconcileDraftRowsForTargetScope(old637DraftRows, {
    sourceScopeId: null,
    targetScopeId: 'scope-s2',
    scopesById: { 'scope-s2': scopeS2WithRenamedA },
  });
  assert.ok(firstRestoreUnknown[0].groupReconfirmReason, 'R10 P0: 未知来源旧草稿首次恢复必须阻断');
  assert.deepEqual(firstRestoreUnknown[0].groupItemIds, []);
  assert.equal(firstRestoreUnknown[0].pendingRawGroup?.sourceScopeId, null);

  // 自动回填 useEffect 执行（即便外层故意传 sourceScopeId='scope-s2'，也绝不可把未知来源行认领成 S2 的丙乙！）
  const afterEffectUnknown = patchPendingGroupRowsAfterScopeLoad(firstRestoreUnknown, {}, {
    sourceScopeId: 'scope-s2',
    targetScopeId: 'scope-s2',
    scopesById: { 'scope-s2': scopeS2WithRenamedA },
  });
  assert.ok(afterEffectUnknown[0].groupReconfirmReason, 'R10 P0: 自动回填绝不可清除未知来源行的阻断标记');
  assert.deepEqual(afterEffectUnknown[0].groupItemIds, [], 'R10 P0: 未知来源行绝不可被错配为丙乙');

  // 连续刷新（JSON 往返后再用外层 sourceScopeId='scope-s2' 恢复）-> 依然严格阻断！
  const savedUnknownJson = JSON.parse(JSON.stringify(afterEffectUnknown)) as typeof afterEffectUnknown;
  const secondRestoreUnknown = reconcileDraftRowsForTargetScope(savedUnknownJson, {
    sourceScopeId: 'scope-s2',
    targetScopeId: 'scope-s2',
    scopesById: { 'scope-s2': scopeS2WithRenamedA },
  });
  assert.ok(secondRestoreUnknown[0].groupReconfirmReason, 'R10 P0: 二次刷新后未知来源行仍必须保持阻断');
  assert.deepEqual(secondRestoreUnknown[0].groupItemIds, []);

  // 多来源快照乱序返回：行1来源 S1，行2来源 S3，行3来源 null -> S1 先返回或 S3 先返回都绝不可影响来源 null 的行3！
  const multiRows = [
    {
      localKey: 'm-s1',
      groupCodes: [] as string[],
      groupItemIds: [] as string[],
      groupReconfirmReason: 'wait',
      pendingRawGroup: { groupCodes: ['A1', 'B2'], groupItemIds: [] as string[], sourceScopeId: 'scope-s1' },
    },
    {
      localKey: 'm-s3',
      groupCodes: [] as string[],
      groupItemIds: [] as string[],
      groupReconfirmReason: 'wait',
      pendingRawGroup: { groupCodes: ['A1', 'B2'], groupItemIds: [] as string[], sourceScopeId: 'scope-s3' },
    },
    {
      localKey: 'm-null',
      groupCodes: [] as string[],
      groupItemIds: [] as string[],
      groupReconfirmReason: 'wait',
      pendingRawGroup: { groupCodes: ['A1', 'B2'], groupItemIds: [] as string[], sourceScopeId: null },
    },
  ];
  // 顺序 A：S1 先返回
  const afterS1First = patchPendingGroupRowsAfterScopeLoad(multiRows, {}, {
    sourceScopeId: 'scope-s1',
    targetScopeId: 'scope-s2',
    scopesById: { 'scope-s1': scopeS1, 'scope-s2': scopeS2WithRenamedA },
  });
  assert.deepEqual(afterS1First[0].groupItemIds, [idA, idB]);
  assert.deepEqual(afterS1First[1].groupItemIds, []);
  assert.deepEqual(afterS1First[2].groupItemIds, [], 'R10 P0: S1 先返回时未知来源行绝不可错认甲乙');
  assert.ok(afterS1First[2].groupReconfirmReason);

  // 顺序 B：S3 先返回
  const afterS3First = patchPendingGroupRowsAfterScopeLoad(multiRows, {}, {
    sourceScopeId: 'scope-s3',
    targetScopeId: 'scope-s2',
    scopesById: { 'scope-s3': scopeS3, 'scope-s2': scopeS2WithRenamedA },
  });
  assert.deepEqual(afterS3First[0].groupItemIds, []);
  assert.deepEqual(afterS3First[1].groupItemIds, [idD, idB]);
  assert.deepEqual(afterS3First[2].groupItemIds, [], 'R10 P0: S3 先返回时未知来源行绝不可错认丁乙');
  assert.ok(afterS3First[2].groupReconfirmReason);

  // 用户人工重新选择后：清除待重选与旧恢复记录，序列化通过！
  const manualFixedUnknown = [
    {
      ...secondRestoreUnknown[0],
      groupCodes: ['P1', 'B2'],
      groupItemIds: [idA, idB],
      groupReconfirmReason: null,
      pendingRawGroup: null,
    },
  ];
  const serManualFixed = serializeManualLineRelations(manualFixedUnknown, scopeS2WithRenamedA, {
    requireTargetScope: true,
  });
  assert.equal(serManualFixed.error, undefined);
  assert.deepEqual(serManualFixed.relations[0].groupItemIds, [idA, idB]);

  // 9) R10 P2：历史来源快照 S1 返回空数组（ready + items=[]）时，collectRetryableSourceScopeIds 必须将其纳入可重试列表！
  const retryableEmptySrc = collectRetryableSourceScopeIds(
    afterCrossReload,
    { 'scope-s2': scopeS2WithRenamedA },
    { 'scope-s1': { status: 'ready', items: [] } },
  );
  assert.deepEqual(
    retryableEmptySrc,
    ['scope-s1'],
    'R10 P2: 历史来源快照返回 ready+空数组时必须纳入可重试列表',
  );
});

test('R2 P1-B：tech_only 保留完整风险牌与阻断原因（网页 v2.5 比价内核）', () => {
  const baseCol = mkCol('ver-tech', 'sup-tech', '纯技术响应厂', '0', {
    hasTechDoc: false,
  });
  const techOnlyCol: ComparisonColumnView = {
    ...baseCol,
    completeness: { hasQuoteDoc: true, hasTechAgreementDoc: false, label: '仅报价单（缺技术协议）' },
    lines: [
      mkLine('ver-tech', '0', {
        responseType: 'tech_only',
        deviationLevel: 'major_deviation',
        supplierLineTotalMinor: null,
        computedLineTotalMinor: null,
      }),
    ],
  };
  const techRes = evaluateComparisonMatrix({
    scopeMode: 'custom_items',
    targetItems: [baseItem],
    columns: [techOnlyCol],
    columnMetaByVersionId: { 'ver-tech': baseMeta },
    selectedLines: [],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [],
  });
  const techCell = techRes.targetItems[0].cellsByVersionId['ver-tech'];
  assert.equal(techCell.status, 'tech_only');
  assert.equal(techCell.rank, undefined);
  assert.ok(techCell.riskFlags?.some((f) => f.code === 'MISSING_TECH_AGREEMENT'), 'tech_only 必须保留缺协议风险牌');
  assert.ok(techCell.riskFlags?.some((f) => f.code === 'LINE_MAJOR_DEVIATION'), 'tech_only 必须保留重大偏差风险牌');
  assert.ok((techCell.awardBlockers?.length ?? 0) > 0, 'tech_only 必须产出 awardBlockers');
});

test('R2 P1-I：quote_verify 逐版本严格核对本版 quote_verified.originalKey，v2 不得跨版本继承 v1 的原表登记状态', async () => {
  const ResponsesServiceCtor = loadCompiledService<new (...args: unknown[]) => {
    verifyQuoteVersions: (projectId: string, actor: unknown, filters?: unknown) => Promise<Array<{
      versionId: string;
      hasOriginalReceipt: boolean;
      verificationStatus: string;
    }>>;
    listProposalsByProject: (...args: unknown[]) => Promise<unknown[]>;
  }>('server/modules/responses/responses.service.js', 'ResponsesService');
  assert.ok(ResponsesServiceCtor, 'dist/server/modules/responses/responses.service.js must be compiled');

  const v1Id = '44444444-4444-4444-8444-444444444401';
  const v2Id = '44444444-4444-4444-8444-444444444402';
  const doc1Id = '55555555-5555-4555-8555-555555555501';
  const doc2Id = '55555555-5555-4555-8555-555555555502';
  const sha1 = '1'.repeat(64);
  const sha2 = '2'.repeat(64);

  let callIdx = 0;
  const mockDb = {
    execute: async () => {
      callIdx += 1;
      if (callIdx === 1) return [{ invitation_id: IID, supplier_name: '测试厂' }];
      if (callIdx === 2) {
        return [
          {
            command_type: 'quote_original',
            idempotency_key: `${PRID}:${sha1}`,
            response_json: { original: { documentId: doc1Id, sha256: sha1 } },
          },
          {
            command_type: 'quote_verified',
            idempotency_key: v1Id,
            response_json: { originalKey: `${PRID}:${sha1}` },
          },
          {
            command_type: 'quote_verified',
            idempotency_key: v2Id,
            // v2 指向尚未登记原表的 sha2
            response_json: { originalKey: `${PRID}:${sha2}` },
          },
        ];
      }
      if (callIdx === 3) {
        return [
          { version_id: v1Id, document_id: doc1Id, file_name: 'v1.pdf', contains_price: true, content_sha256: sha1, purposes: ['quote', 'tech_agreement'] },
          { version_id: v2Id, document_id: doc2Id, file_name: 'v2.pdf', contains_price: true, content_sha256: sha2, purposes: ['quote', 'tech_agreement'] },
        ];
      }
      return [];
    },
  };
  const svc = new ResponsesServiceCtor(mockDb, { assertProjectAccess: async () => ({ role: 'owner', canViewPrice: true }) });
  svc.listProposalsByProject = async () => [
    {
      id: PRID,
      invitationId: IID,
      proposalCode: 'P1',
      latestVersionId: v2Id,
      versions: [
        {
          id: v1Id,
          supplierVersionNo: 1,
          entryRevision: 1,
          currency: 'CNY',
          minorUnit: 2,
          coverTotalMinor: '10000',
          computedLinesTotalMinor: '10000',
          lines: [],
          completeness: { hasQuoteDoc: true, hasTechAgreementDoc: true },
        },
        {
          id: v2Id,
          supplierVersionNo: 2,
          entryRevision: 1,
          currency: 'CNY',
          minorUnit: 2,
          coverTotalMinor: '9500',
          computedLinesTotalMinor: '9500',
          lines: [],
          completeness: { hasQuoteDoc: true, hasTechAgreementDoc: true },
        },
      ],
    },
  ];

  const rows = await svc.verifyQuoteVersions(PID, { userId: 'u1', userName: '测试' }, { latestOnly: false });
  const r1 = rows.find((r) => r.versionId === v1Id)!;
  const r2 = rows.find((r) => r.versionId === v2Id)!;
  assert.equal(r1.hasOriginalReceipt, true, 'v1 匹配本版 quote_original 与原件 SHA-256');
  assert.equal(r1.verificationStatus, 'verified');
  assert.equal(r2.hasOriginalReceipt, false, 'v2 不得跨版本继承 v1 的原表登记状态');
  assert.equal(r2.verificationStatus, 'missing_verified_receipt');
});
