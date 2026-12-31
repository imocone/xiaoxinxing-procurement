import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import {
  evaluateComparisonMatrix,
  parseInquiryQuantityScaledBigInt,
  type ColumnScopeMeta,
  type TargetItemEvalInput,
} from '@shared/comparison-engine';
import { latestScope } from '@shared/quote-coverage';
import type { ComparisonColumnView, QuoteLineDto, SupplierProposalDto } from '@shared/api.interface';
import { taskInlineDetails } from '../../client/src/pages/workbench/review-tasks';
import { handleItemImportBatch } from '@server/mcp/handlers/crud.handler';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const requireFromHere = createRequire(import.meta.url);
const REPO_ROOT = path.resolve(__dirname, '../..');
const readRepo = (rel: string) => fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');

function loadCompiledPackagingService():
  | (new (db: unknown, guard: unknown) => {
      deletePackage(
        projectId: string,
        packageId: string,
        actor: { userId: string; userName: string },
      ): Promise<{ deleted: true }>;
    })
  | null {
  const p = path.join(REPO_ROOT, 'dist/server/modules/project-requirements/packaging.service.js');
  if (!fs.existsSync(p)) return null;
  const mod = requireFromHere(p) as Record<string, unknown>;
  return (mod.PackagingService as never) ?? null;
}

function makeLine(overrides: Partial<QuoteLineDto>): QuoteLineDto {
  return {
    id: overrides.id ?? 'line-1',
    proposalVersionId: overrides.proposalVersionId ?? 'ver-1',
    lineNo: overrides.lineNo ?? 1,
    responseType: overrides.responseType ?? 'offered',
    pricingRole: overrides.pricingRole ?? 'single_item',
    feeBindingMode: overrides.feeBindingMode ?? 'independent',
    supplierItemName: overrides.supplierItemName ?? '球磨机',
    supplierSpecText: overrides.supplierSpecText ?? null,
    quantityRaw: overrides.quantityRaw ?? '2',
    quantityNum: overrides.quantityNum ?? '2',
    unit: overrides.unit ?? '台',
    unitPriceDecimal: overrides.unitPriceDecimal ?? '10000',
    supplierLineTotalMinor: overrides.supplierLineTotalMinor ?? '2000000',
    computedLineTotalMinor: overrides.computedLineTotalMinor ?? '2000000',
    hasLineCalcDiff: overrides.hasLineCalcDiff ?? false,
    includedInQuoteLineId: overrides.includedInQuoteLineId ?? null,
    requiredWithQuoteLineId: overrides.requiredWithQuoteLineId ?? null,
    deviationLevel: overrides.deviationLevel ?? 'conforming',
    deviationNote: overrides.deviationNote ?? null,
    conditionNote: overrides.conditionNote ?? null,
    sourceDocumentId: overrides.sourceDocumentId ?? null,
    sourcePageRef: overrides.sourcePageRef ?? null,
    itemLinks: overrides.itemLinks ?? [],
    ...overrides,
  };
}

function makeColumn(lines: QuoteLineDto[], overrides: Partial<ComparisonColumnView> = {}): ComparisonColumnView {
  return {
    currentResponse: true,
    invitationId: 'inv-1',
    eventKey: 'evt-1',
    roundId: 'rnd-1',
    roundNo: 1,
    roundTitle: '第1轮',
    supplierId: 'sup-1',
    supplierName: '厂家A',
    proposalId: 'prop-1',
    proposalCode: 'A',
    proposalTitle: '主方案',
    proposalVersionId: 'ver-1',
    supplierVersionNo: 1,
    entryRevision: 1,
    hasInternalCorrection: false,
    latestAvailableVersionId: 'ver-1',
    hasNewerVersion: false,
    basedOnScopeCorrespondenceId: 'corr-1',
    currency: 'CNY',
    minorUnit: 2,
    taxMode: 'tax_included',
    taxRate: '13%',
    quoteDate: '2026-04-01',
    validUntil: '2026-12-31',
    isExpired: false,
    deliveryTerms: null,
    commercialTerms: {},
    commercialConditions: [],
    coverTotalMinor: '2000000',
    computedLinesTotalMinor: '2000000',
    completeness: {
      hasQuoteDoc: true,
      hasTechAgreementDoc: true,
      isComplete: true,
      label: '资料齐全',
    },
    latestTechVerdict: null,
    documentLinks: [],
    lines,
    scopeItemIdsAtQuoteTime: ['item-main', 'item-child'],
    currentScopeItemIds: ['item-main', 'item-child'],
    appendedItemIds: [],
    ...overrides,
  };
}

describe('Phase 3 + UI Polish 回归验证', () => {
  it('UI 优化 1：行内偏差/待澄清展开直接展示结构化我方要求/厂家原报/影响/建议处置，且跳转按钮更名为待办', () => {
    const details = taskInlineDetails(
      {
        scopeKind: 'supplier',
        question: '请确认耐磨件与触摸屏品牌型号',
        context: {
          title: '核心耐磨件及触摸屏材质/品牌未锁定',
          requirement: '棒条及衬板须注明材质热处理，触摸屏唯一品牌型号',
          response: '报价仅写常规耐磨件，触摸屏写施耐德或同档次',
          impact: '核心耐磨件、铜套摩擦副及上位触摸屏存在降配替换风险',
          guidance: '建议要求厂家补全材质热处理并唯一锁定触摸屏型号',
        },
      },
      '核心耐磨件及触摸屏材质/品牌未锁定',
    );
    assert.equal(details.requirement, '棒条及衬板须注明材质热处理，触摸屏唯一品牌型号');
    assert.equal(details.response, '报价仅写常规耐磨件，触摸屏写施耐德或同档次');
    assert.equal(details.impact, '核心耐磨件、铜套摩擦副及上位触摸屏存在降配替换风险');
    assert.equal(details.guidance, '建议要求厂家补全材质热处理并唯一锁定触摸屏型号');

    // 当影响与标题重复时自动去重，不啰嗦
    const deduped = taskInlineDetails(
      {
        scopeKind: 'supplier',
        question: '核实电机功率',
        context: {
          title: '电机功率偏小',
          requirement: '要求 30kW',
          response: '原报 22kW',
          impact: '电机功率偏小',
          guidance: '要求厂家按 30kW 重新核算',
        },
      },
      '电机功率偏小',
    );
    assert.equal(deduped.impact, undefined);
    assert.equal(deduped.requirement, '要求 30kW');
    assert.equal(deduped.response, '原报 22kW');

    const ctrlSrc = readRepo('client/src/pages/workbench/InlineDeviationControls.tsx');
    assert.match(ctrlSrc, /我方要求：/);
    assert.match(ctrlSrc, /厂家原报：/);
    assert.match(ctrlSrc, /影响：/);
    assert.match(ctrlSrc, /建议处置：/);
    assert.match(ctrlSrc, />\s*待办\s*<\/button>/);
    assert.doesNotMatch(ctrlSrc, />\s*详情\s*<\/button>/);
  });

  it('UI 优化 2：已认可的清单变更对照默认收起成中性单行，支持展开对照与撤销', () => {
    const src = readRepo('client/src/pages/workbench/QuoteListChanges.tsx');
    assert.match(src, /expandedAcceptedIds/);
    assert.match(src, /isCollapsed\s*=\s*isAccepted\s*&&\s*!expandedAcceptedIds\.has/);
    assert.match(src, /展开对照/);
    assert.match(src, /收起对照/);
    assert.match(src, /border-slate-200 bg-slate-50\/80/);
  });

  it('第二轮承接：latestScope 支持 groupCodes 映射，前端过滤停用设备与 listChangeRequote', () => {
    const proposals: SupplierProposalDto[] = [
      {
        id: 'prop-1',
        projectId: 'p1',
        invitationId: 'inv-1',
        proposalCode: 'A',
        title: '主方案',
        status: 'active',
        latestVersionId: 'ver-1',
        versions: [
          {
            id: 'ver-1',
            proposalId: 'prop-1',
            invitationId: 'inv-1',
            supplierVersionNo: 1,
            entryRevision: 1,
            triggerType: 'initial_quote',
            basedOnScopeCorrespondenceId: 'corr-1',
            currency: 'CNY',
            minorUnit: 2,
            taxMode: 'tax_included',
            taxRate: '13%',
            quoteDate: '2026-04-01',
            validUntil: null,
            isExpired: false,
            deliveryTerms: null,
            commercialTerms: {},
            commercialConditions: [],
            coverTotalMinor: '5000000',
            computedLinesTotalMinor: '5000000',
            completeness: { hasQuoteDoc: true, hasTechAgreementDoc: true, isComplete: true, label: '齐' },
            documentLinks: [],
            lines: [
              makeLine({
                id: 'bundle-1',
                pricingRole: 'bundle_total',
                groupCodes: ['EQ-101', 'EQ-102'],
                supplierLineTotalMinor: '5000000',
                itemLinks: [],
              }),
            ],
          } as never,
        ],
      } as never,
    ];
    const codeMap = new Map([
      ['EQ-101', 'id-101'],
      ['EQ-102', 'id-102'],
    ]);
    const scoped = latestScope(proposals, codeMap);
    assert.deepEqual([...scoped.ids].sort(), ['id-101', 'id-102']);
  });

  it('单厂询价数量解析 + 必配子项按单厂 inquiryQuantity 核对 + 实时组合排除停用项 + 合报停用关联项阻断', () => {
    assert.equal(parseInquiryQuantityScaledBigInt('2'), 2_000_000n);
    assert.equal(parseInquiryQuantityScaledBigInt('2台'), 2_000_000n);
    assert.equal(parseInquiryQuantityScaledBigInt('2.5 套'), 2_500_000n);
    assert.equal(parseInquiryQuantityScaledBigInt('2用1备'), null);
    assert.equal(parseInquiryQuantityScaledBigInt('2-3台'), null);
    assert.equal(parseInquiryQuantityScaledBigInt('0台'), null);
    assert.equal(parseInquiryQuantityScaledBigInt(null), null);

    // 场景 A：全厂需要 4 台，但只向厂家 A 询了 2 台主机 + 2 台必配子项；厂家 A 按 2 台报价，不该误报 missingRequiredChildNote
    // 同时场景中包含 1 台已停用设备 item-retired，实时比价的组合分母（missingDemandItemIds）不应要求覆盖已停用项
    const targetItems: TargetItemEvalInput[] = [
      {
        projectItemId: 'item-main',
        parentId: null,
        depth: 0,
        requiredChildIds: ['item-child'],
        itemCode: 'EQ-100',
        itemKind: 'demand',
        name: '球磨机主机',
        quantityNum: '4',
        unit: '台',
        currentRevisionId: 'rev-main',
        currentRevisionNo: 1,
      },
      {
        projectItemId: 'item-child',
        parentId: 'item-main',
        depth: 1,
        itemCode: 'EQ-100.1',
        itemKind: 'demand',
        name: '配套减速机',
        quantityNum: '4',
        unit: '台',
        currentRevisionId: 'rev-child',
        currentRevisionNo: 1,
      },
      {
        projectItemId: 'item-retired',
        parentId: null,
        depth: 0,
        inactive: true,
        itemCode: 'EQ-999',
        itemKind: 'demand',
        name: '已停用旧设备',
        quantityNum: '1',
        unit: '台',
        currentRevisionId: 'rev-ret',
        currentRevisionNo: 1,
      },
    ];
    const col = makeColumn([
      makeLine({
        id: 'l-main',
        quantityNum: '2',
        supplierLineTotalMinor: '2000000',
        itemLinks: [{ projectItemId: 'item-main', coverageRole: 'supply_primary', offeredQtyNum: '2', offeredUnit: '台' }],
      }),
      makeLine({
        id: 'l-child',
        pricingRole: 'included_in_line',
        includedInQuoteLineId: 'l-main',
        quantityNum: '2',
        unitPriceDecimal: null,
        supplierLineTotalMinor: null,
        computedLineTotalMinor: null,
        itemLinks: [{ projectItemId: 'item-child', coverageRole: 'supply_included', offeredQtyNum: '2', offeredUnit: '台' }],
      }),
    ]);
    const meta: ColumnScopeMeta = {
      scopeRevisionByItemId: {
        'item-main': 'rev-main',
        'item-child': 'rev-child',
      },
      quotedInquiryQuantities: {
        'item-main': '2台',
        'item-child': '2台',
      },
      currentInquiryQuantities: {
        'item-main': '2台',
        'item-child': '2台',
      },
      currentScopeRevisions: {
        'item-main': 'rev-main',
        'item-child': 'rev-child',
      },
      currentScopeItemIds: ['item-main', 'item-child'],
      appendedItemIds: [],
      commercialConditions: [],
      commercialTerms: {},
    };
    const res = evaluateComparisonMatrix({
      scopeMode: 'selected_union',
      targetItems,
      allProjectItems: targetItems,
      columns: [col],
      columnMetaByVersionId: { 'ver-1': meta },
      selectedLines: [{ proposalVersionId: 'ver-1', quoteLineId: 'l-main' }],
      comparisonCurrency: 'CNY',
      minorUnit: 2,
      exchangeRates: [],
    });
    const mainRow = res.targetItems.find((r) => r.projectItemId === 'item-main');
    assert.equal(mainRow?.cellsByVersionId['ver-1']?.missingRequiredChildNote, undefined);
    assert.ok(!res.combination.missingDemandItemIds.includes('item-retired'));

    // 场景 B：bundle_total 关联设备已停用时，awardBlockers / combinationBlockers 必须阻断
    const bundleCol = makeColumn([
      makeLine({
        id: 'l-bundle',
        pricingRole: 'bundle_total',
        groupItemIds: ['item-main', 'item-retired'],
        supplierLineTotalMinor: '3000000',
        itemLinks: [
          { projectItemId: 'item-main', coverageRole: 'supply_primary', offeredQtyNum: '4', offeredUnit: '台' },
        ],
      }),
    ]);
    const resBundle = evaluateComparisonMatrix({
      scopeMode: 'selected_union',
      targetItems,
      allProjectItems: targetItems,
      columns: [bundleCol],
      columnMetaByVersionId: { 'ver-1': meta },
      selectedLines: [],
      comparisonCurrency: 'CNY',
      minorUnit: 2,
      exchangeRates: [],
    });
    const bundleMainCell = resBundle.targetItems.find((r) => r.projectItemId === 'item-main')
      ?.cellsByVersionId['ver-1'];
    assert.ok(
      bundleMainCell?.awardBlockers?.some((b) => b.includes('合报关联设备已停用 EQ-999')),
      `期望命中停用合报阻断，实际: ${JSON.stringify(bundleMainCell?.awardBlockers)}`,
    );
  });

  it('MCP item_import_batch partial rows 防误停用保护：默认不整表替换，显式替换未确认拦截，确认后放行', async () => {
    const existing = [
      { itemCode: 'EQ-01', status: 'active' },
      { itemCode: 'EQ-02', status: 'active' },
      { itemCode: 'EQ-03', status: 'active' },
    ];
    let lastReplaceFlag: boolean | undefined;
    const deps = {
      previewStandardExcel: async () => {
        throw new Error('unused');
      },
      listProjectItems: async () => existing,
      commitImportItems: async (_pid: string, dto: { replaceWholeList?: boolean }) => {
        lastReplaceFlag = dto.replaceWholeList;
        return { createdCount: 1, skippedCount: 0, itemIds: ['new-1'] };
      },
    };
    const ctx = { user: { userId: 'u1', userName: '采购负责人', env: 'preview' } } as never;

    // 1) 传 raw rows 且未传 replaceWholeList -> 默认 false（绝不误停用其余 3 项）
    await handleItemImportBatch(
      deps,
      {
        projectId: '11111111-1111-4111-8111-111111111111',
        mode: 'commit',
        rows: [{ itemCode: 'EQ-04', name: '新增泵' }],
      },
      ctx,
    );
    assert.equal(lastReplaceFlag, false);

    // 2) 传 raw rows + replaceWholeList=true 但未 confirmDeactivateMissing -> 安全拦截
    await assert.rejects(
      () =>
        handleItemImportBatch(
          deps,
          {
            projectId: '11111111-1111-4111-8111-111111111111',
            mode: 'commit',
            replaceWholeList: true,
            rows: [{ itemCode: 'EQ-01', name: '保留泵' }],
          },
          ctx,
        ),
      /安全拦截：本次 rows 整表替换会停用项目中未包含的 2 台现有活跃设备/,
    );

    // 3) 显式传 confirmDeactivateMissing=true -> 放行
    await handleItemImportBatch(
      deps,
      {
        projectId: '11111111-1111-4111-8111-111111111111',
        mode: 'commit',
        replaceWholeList: true,
        confirmDeactivateMissing: true,
        rows: [{ itemCode: 'EQ-01', name: '保留泵' }],
      },
      ctx,
    );
    assert.equal(lastReplaceFlag, true);
  });

  it('PackagingService.deletePackage 引用保护：被询价轮次或发询范围引用时拒绝删除', async () => {
    const PackagingServiceCtor = loadCompiledPackagingService();
    assert.ok(PackagingServiceCtor, 'dist/server/.../packaging.service.js 必须已编译存在');
    const fakeGuard = { assertProjectAccess: async () => ({ canWrite: true, canViewPrice: true }) };
    const makeDb = (roundHits: unknown[], scopeHits: unknown[], deletedRows: unknown[] = [{ id: 'pkg-1' }]) => {
      let selectCall = 0;
      return {
        select: () => ({
          from: () => ({
            where: () => ({
              limit: async () => {
                selectCall += 1;
                return selectCall === 1 ? roundHits : scopeHits;
              },
            }),
          }),
        }),
        delete: () => ({
          where: () => ({
            returning: async () => deletedRows,
          }),
        }),
      };
    };

    const svcRound = new PackagingServiceCtor(makeDb([{ id: 'r1', title: '磨矿包第一轮' }], []), fakeGuard);
    await assert.rejects(
      () => svcRound.deletePackage('p1', 'pkg-1', { userId: 'u1', userName: '采购负责人' }),
      /已被询价轮次「磨矿包第一轮」引用，无法删除/,
    );

    const svcScope = new PackagingServiceCtor(makeDb([], [{ id: 'si-1' }]), fakeGuard);
    await assert.rejects(
      () => svcScope.deletePackage('p1', 'pkg-1', { userId: 'u1', userName: '采购负责人' }),
      /已被历史发询范围记录引用，无法删除/,
    );

    const svcMissing = new PackagingServiceCtor(makeDb([], [], []), fakeGuard);
    await assert.rejects(
      () => svcMissing.deletePackage('p1', 'pkg-missing', { userId: 'u1', userName: '采购负责人' }),
      /找不到要删除的采购包/,
    );

    const svcClean = new PackagingServiceCtor(makeDb([], [], [{ id: 'pkg-1' }]), fakeGuard);
    const out = await svcClean.deletePackage('p1', 'pkg-1', { userId: 'u1', userName: '采购负责人' });
    assert.deepEqual(out, { deleted: true });
  });

  it('0063 SQL 迁移与前端定标/调整锁定契约检查（无 DO $$、全部 8 函数齐全）', () => {
    const sql0063 = readRepo('database/migrations/0063_phase3_round2_awards_and_atomic_import.sql');
    const sqlNoComments = sql0063.replace(/--[^\n]*/g, '');
    assert.doesNotMatch(sqlNoComments, /\bDO\s+\$\$/i);
    for (const fn of [
      'v2_parse_inquiry_quantity_num',
      'v2_cmd_open_next_round',
      'v2_cmd_adjusted_round',
      'v2_carry_round_tasks',
      'v2_cmd_verified_awards',
      'v2_guard_award_response',
      'v2_cmd_clarification_action',
      'v2_cmd_commit_import_items',
    ]) {
      assert.match(sql0063, new RegExp(`CREATE OR REPLACE FUNCTION ${fn}\\b`));
    }
    const awardsSrc = readRepo('client/src/pages/workbench/Awards.tsx');
    assert.match(awardsSrc, /blockedBundleNotes/);
    assert.match(awardsSrc, /postAwardNewerCol/);
    assert.match(awardsSrc, /调整锁定（改用/);
  });
});
