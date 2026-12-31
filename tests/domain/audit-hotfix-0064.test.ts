import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ExcelJS from 'exceljs';
import { z } from 'zod';
import {
  evaluateComparisonMatrix,
  type ColumnScopeMeta,
  type TargetItemEvalInput,
} from '../../shared/comparison-engine';
import { normalizeLegacyComparisonSnapshot } from '../../shared/quote-coverage';
import type { ComparisonColumnView, QuoteLineDto } from '../../shared/api.interface';
import { renderComparisonWorkbook } from '../../server/modules/reporting/excel-export.util';
import { validateClarificationActionInput } from '../../server/domain/sourcing-validation';
import {
  handleScopeGet,
  ScopeGetOutput,
  handleFollowList,
} from '../../server/mcp/handlers/sourcing.handler';
import { handleReviewTasks } from '../../server/mcp/handlers/evaluation.handler';
import {
  InquiryNextRoundInput,
  handleInquiryNextRound,
  handleInquiryManage,
} from '../../server/mcp/handlers/crud.handler';
import { handleClarificationAction } from '../../server/mcp/handlers/writes.handler';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../..');
const readRepo = (rel: string) => readFileSync(path.join(ROOT, rel), 'utf8');

const PID = '11111111-1111-4111-8111-111111111111';
const IID = '22222222-2222-4222-8222-222222222222';
const VID = '33333333-3333-4333-8333-333333333333';
const CID = '44444444-4444-4444-8444-444444444444';
const RID = '55555555-5555-4555-8555-555555555555';
const QID = '66666666-6666-4666-8666-666666666666';

const MCP_CTX = {
  user: {
    userId: 'u-audit',
    userName: '采购负责人',
    env: 'preview',
  },
} as never;

const makeLine = (overrides: Partial<QuoteLineDto>): QuoteLineDto => ({
  id: 'line-1',
  lineNo: 1,
  responseType: 'offered',
  pricingRole: 'single_item',
  feeBindingMode: 'independent',
  deviationLevel: 'normal',
  supplierItemName: '测试设备',
  supplierSpecText: null,
  quantityRaw: '2台',
  quantityNum: '2',
  unit: '台',
  unitPriceDecimal: '10000',
  supplierLineTotalMinor: '2000000',
  computedLineTotalMinor: '2000000',
  hasLineCalcDiff: false,
  techNote: null,
  deviationNote: null,
  conditionNote: null,
  sourceDocumentId: 'doc-1',
  sourcePageRef: 'P.1',
  requiredWithQuoteLineId: null,
  includedInQuoteLineId: null,
  itemLinks: [],
  ...overrides,
});

const makeColumn = (overrides: Partial<ComparisonColumnView> = {}): ComparisonColumnView => ({
  proposalVersionId: 'ver-1',
  proposalId: 'prop-1',
  invitationId: 'inv-1',
  supplierId: 'sup-1',
  supplierName: '甲厂',
  proposalCode: 'S1',
  proposalTitle: '主方案',
  roundNo: 1,
  supplierVersionNo: 1,
  entryRevision: 1,
  currency: 'CNY',
  minorUnit: 2,
  coverTotalMinor: '2000000',
  computedLinesTotalMinor: '2000000',
  hasCoverDiff: false,
  hasLineCalcDiff: false,
  quoteDate: '2026-12-30',
  validUntil: null,
  isExpired: false,
  currentResponse: true,
  hasNewerVersion: false,
  completeness: {
    isComplete: true,
    hasQuoteDoc: true,
    hasTechAgreementDoc: true,
    missingItems: [],
    label: '资料齐全',
  },
  latestTechVerdict: null,
  scopeItemIdsAtQuoteTime: ['item-main'],
  currentScopeItemIds: ['item-main'],
  appendedItemIds: [],
  commercialConditions: [],
  commercialTerms: {},
  lines: [],
  ...overrides,
});

describe('0064 复审止血清理版：比价、导出、快照重放、校验与 MCP 回归锁定', () => {
  it('拆量询价（总需 4 台、只给甲厂询 2 台并实报 2 台）：不参整量排名，但绝不误贴数量不符定标/组合阻断，且冻结快照重放保持有效', async () => {
    const targetItems: TargetItemEvalInput[] = [
      {
        projectItemId: 'item-grp',
        parentId: null,
        depth: 0,
        itemCode: 'G-100',
        itemKind: 'group',
        assemblyGroup: '浮选机组',
        name: '浮选机组',
        quantityRaw: null,
        quantityNum: null,
        unit: null,
        categoryPath: '浮选',
        packageName: '浮选包',
        currentRevisionId: 'rev-grp',
        currentRevisionNo: 1,
      },
      {
        projectItemId: 'item-main',
        parentId: null,
        depth: 0,
        itemCode: 'EQ-100',
        itemKind: 'demand',
        itemRole: 'main',
        assemblyGroup: '浮选机组',
        name: '主力浮选机',
        quantityRaw: '4台',
        quantityNum: '4',
        unit: '台',
        categoryPath: '浮选',
        packageName: '浮选包',
        currentRevisionId: 'rev-main',
        currentRevisionNo: 1,
      },
      {
        projectItemId: 'item-acc',
        parentId: null,
        depth: 0,
        itemCode: 'EQ-101',
        itemKind: 'demand',
        itemRole: 'accessory',
        assemblyGroup: '浮选机组',
        name: '共用刮板',
        quantityRaw: '1套',
        quantityNum: '1',
        unit: '套',
        categoryPath: '浮选',
        packageName: '浮选包',
        currentRevisionId: 'rev-acc',
        currentRevisionNo: 1,
      },
    ];
    const colA = makeColumn({
      proposalVersionId: 'ver-a',
      supplierId: 'sup-a',
      supplierName: '甲厂',
      scopeItemIdsAtQuoteTime: ['item-main', 'item-acc'],
      currentScopeItemIds: ['item-main', 'item-acc'],
      lines: [
        makeLine({
          id: 'la-main',
          quantityRaw: '2台',
          quantityNum: '2',
          unit: '台',
          supplierLineTotalMinor: '2000000',
          itemLinks: [
            { projectItemId: 'item-main', coverageRole: 'supply_primary', offeredQtyNum: '2', offeredUnit: '台' },
          ],
        }),
        makeLine({
          id: 'la-acc',
          lineNo: 2,
          quantityRaw: '1套',
          quantityNum: '1',
          unit: '套',
          supplierLineTotalMinor: '500000',
          itemLinks: [
            { projectItemId: 'item-acc', coverageRole: 'supply_primary', offeredQtyNum: '1', offeredUnit: '套' },
          ],
        }),
      ],
    });
    const colB = makeColumn({
      proposalVersionId: 'ver-b',
      proposalId: 'prop-b',
      invitationId: 'inv-b',
      supplierId: 'sup-b',
      supplierName: '乙厂',
      scopeItemIdsAtQuoteTime: ['item-main'],
      currentScopeItemIds: ['item-main'],
      lines: [
        makeLine({
          id: 'lb-main',
          quantityRaw: '2台',
          quantityNum: '2',
          unit: '台',
          supplierLineTotalMinor: '2200000',
          itemLinks: [
            { projectItemId: 'item-main', coverageRole: 'supply_primary', offeredQtyNum: '2', offeredUnit: '台' },
          ],
        }),
      ],
    });
    const metaA: ColumnScopeMeta = {
      scopeRevisionByItemId: { 'item-main': 'rev-main', 'item-acc': 'rev-acc' },
      quotedInquiryQuantities: { 'item-main': '2台' },
      currentInquiryQuantities: { 'item-main': '2台' },
      currentScopeRevisions: { 'item-main': 'rev-main', 'item-acc': 'rev-acc' },
      currentScopeItemIds: ['item-main', 'item-acc'],
      appendedItemIds: [],
      commercialConditions: [],
      commercialTerms: {},
    };
    const metaB: ColumnScopeMeta = {
      scopeRevisionByItemId: { 'item-main': 'rev-main' },
      quotedInquiryQuantities: { 'item-main': '2台' },
      currentInquiryQuantities: { 'item-main': '2台' },
      currentScopeRevisions: { 'item-main': 'rev-main' },
      currentScopeItemIds: ['item-main'],
      appendedItemIds: [],
      commercialConditions: [],
      commercialTerms: {},
    };

    const live = evaluateComparisonMatrix({
      scopeMode: 'selected_union',
      targetItems,
      allProjectItems: targetItems,
      columns: [colA, colB],
      columnMetaByVersionId: { 'ver-a': metaA, 'ver-b': metaB },
      selectedLines: [
        { proposalVersionId: 'ver-a', quoteLineId: 'la-main' },
        { proposalVersionId: 'ver-a', quoteLineId: 'la-acc' },
      ],
      comparisonCurrency: 'CNY',
      minorUnit: 2,
      exchangeRates: [],
    });

    const mainCellA = live.targetItems.find((r) => r.projectItemId === 'item-main')?.cellsByVersionId['ver-a'];
    assert.equal(mainCellA?.comparableMinor, undefined, '拆量报价不得误参全厂 4 台口径单项总价排名');
    assert.match(mainCellA?.exclusionReason ?? '', /拆量/);
    assert.equal(mainCellA?.awardBlockers, undefined, '精准满足单厂拆量询价不得误贴数量不符 awardBlockers');
    assert.equal(mainCellA?.combinationBlockers, undefined, '精准满足单厂拆量询价不得误贴 combinationBlockers');
    assert.equal(live.combination.isCombinationValid, true, '精准满足单厂拆量询价 2 台 + 共用刮板的组合应合法成立');
    assert.deepEqual(live.quotedInquiryQuantitiesByVer, {
      'ver-a': { 'item-main': '2台' },
      'ver-b': { 'item-main': '2台' },
    });

    // 冻结快照重放：必须完整保留 assemblyGroup、itemRole、quotedInquiryQuantities 且组合继续成立
    const replayed = normalizeLegacyComparisonSnapshot(structuredClone(live));
    assert.equal(replayed.combination.isCombinationValid, true, '冻结快照重放后拆量合法组合不得反转失效');
    const replayedMain = replayed.targetItems.find((r) => r.projectItemId === 'item-main');
    const replayedAcc = replayed.targetItems.find((r) => r.projectItemId === 'item-acc');
    assert.equal(replayedMain?.assemblyGroup, '浮选机组', '冻结重放必须保留 assemblyGroup');
    assert.equal(replayedAcc?.itemRole, 'accessory', '冻结重放必须保留 itemRole');
    assert.equal(replayedMain?.cellsByVersionId['ver-a']?.requirementChangedSinceScope, false);
    // 重放后的冻结快照导出 Excel 仍须保留 [机组] 汇总行
    const replayedWb = new ExcelJS.Workbook();
    await replayedWb.xlsx.load(await renderComparisonWorkbook('冻结快照重放验证', replayed, { isLive: false }));
    assert.match(
      JSON.stringify(replayedWb.worksheets[0].getSheetValues()),
      /\[机组\] 浮选机组/,
      '冻结快照重放导出 Excel 必须保留 [机组] 汇总行',
    );

    // 真实数量不足（只给询 2 台，实际仅报 1 台）仍须阻断
    const shortCol = makeColumn({
      proposalVersionId: 'ver-short',
      supplierId: 'sup-s',
      supplierName: '丙厂',
      lines: [
        makeLine({
          id: 'ls-main',
          quantityRaw: '1台',
          quantityNum: '1',
          unit: '台',
          supplierLineTotalMinor: '1000000',
          itemLinks: [
            { projectItemId: 'item-main', coverageRole: 'supply_primary', offeredQtyNum: '1', offeredUnit: '台' },
          ],
        }),
      ],
    });
    const shortRes = evaluateComparisonMatrix({
      scopeMode: 'custom_items',
      targetItems: [targetItems[1]],
      allProjectItems: [targetItems[1]],
      columns: [shortCol],
      columnMetaByVersionId: { 'ver-short': metaB },
      selectedLines: [],
      comparisonCurrency: 'CNY',
      minorUnit: 2,
      exchangeRates: [],
    });
    assert.ok(
      shortRes.targetItems[0].cellsByVersionId['ver-short']?.awardBlockers?.includes('数量缺失或不符'),
      '未满足单厂询价数量的真正少报仍须产出数量缺失或不符阻断',
    );
  });

  it('比价 Excel 导出：停用设备不计入机组缺项；单家独报或同厂双方案绝不误贴 [整组最低]，双厂完整覆盖才贴', async () => {
    const targets: TargetItemEvalInput[] = [
      {
        projectItemId: 'i-main',
        parentId: null,
        depth: 0,
        itemCode: 'EQ-01',
        itemKind: 'demand',
        itemRole: 'main',
        assemblyGroup: '磨矿机组',
        name: '球磨机',
        quantityRaw: '1台',
        quantityNum: '1',
        unit: '台',
        categoryPath: '磨矿',
        packageName: '磨矿包',
        currentRevisionId: 'r-1',
        currentRevisionNo: 1,
      },
      {
        projectItemId: 'i-dead',
        parentId: null,
        depth: 0,
        inactive: true,
        itemCode: 'EQ-99',
        itemKind: 'demand',
        itemRole: 'accessory',
        assemblyGroup: '磨矿机组',
        name: '已停用旧给矿机',
        quantityRaw: '1台',
        quantityNum: '1',
        unit: '台',
        categoryPath: '磨矿',
        packageName: '磨矿包',
        currentRevisionId: 'r-dead',
        currentRevisionNo: 1,
      },
    ];
    const mkScope = (): ColumnScopeMeta => ({
      scopeRevisionByItemId: { 'i-main': 'r-1' },
      currentScopeRevisions: { 'i-main': 'r-1' },
      currentScopeItemIds: ['i-main'],
      appendedItemIds: [],
      commercialConditions: [],
      commercialTerms: {},
    });
    const colA1 = makeColumn({
      proposalVersionId: 'va1',
      proposalId: 'pa1',
      supplierId: 'sup-a',
      supplierName: '甲厂',
      proposalCode: 'S1',
      scopeItemIdsAtQuoteTime: ['i-main'],
      currentScopeItemIds: ['i-main'],
      lines: [
        makeLine({
          id: 'l-a1',
          quantityRaw: '1台',
          quantityNum: '1',
          supplierLineTotalMinor: '1000000',
          itemLinks: [{ projectItemId: 'i-main', coverageRole: 'supply_primary', offeredQtyNum: '1', offeredUnit: '台' }],
        }),
      ],
    });
    const colA2 = makeColumn({
      proposalVersionId: 'va2',
      proposalId: 'pa2',
      supplierId: 'sup-a',
      supplierName: '甲厂',
      proposalCode: 'S2',
      scopeItemIdsAtQuoteTime: ['i-main'],
      currentScopeItemIds: ['i-main'],
      lines: [
        makeLine({
          id: 'l-a2',
          quantityRaw: '1台',
          quantityNum: '1',
          supplierLineTotalMinor: '1200000',
          itemLinks: [{ projectItemId: 'i-main', coverageRole: 'supply_primary', offeredQtyNum: '1', offeredUnit: '台' }],
        }),
      ],
    });
    const colB1 = makeColumn({
      proposalVersionId: 'vb1',
      proposalId: 'pb1',
      invitationId: 'inv-b',
      supplierId: 'sup-b',
      supplierName: '乙厂',
      proposalCode: 'S1',
      scopeItemIdsAtQuoteTime: ['i-main'],
      currentScopeItemIds: ['i-main'],
      lines: [
        makeLine({
          id: 'l-b1',
          quantityRaw: '1台',
          quantityNum: '1',
          supplierLineTotalMinor: '1100000',
          itemLinks: [{ projectItemId: 'i-main', coverageRole: 'supply_primary', offeredQtyNum: '1', offeredUnit: '台' }],
        }),
      ],
    });

    // 仅甲厂 2 份方案（同 supplierId）：不得贴 [整组最低]，且停用项不得显示缺项
    const singleSupRes = evaluateComparisonMatrix({
      scopeMode: 'custom_items',
      targetItems: targets,
      allProjectItems: targets,
      columns: [colA1, colA2],
      columnMetaByVersionId: { va1: mkScope(), va2: mkScope() },
      selectedLines: [],
      comparisonCurrency: 'CNY',
      minorUnit: 2,
      exchangeRates: [],
    });
    const wb1 = new ExcelJS.Workbook();
    await wb1.xlsx.load(await renderComparisonWorkbook('单厂验证', singleSupRes, { isLive: true }));
    const text1 = JSON.stringify(wb1.worksheets[0].getSheetValues());
    assert.match(text1, /\[机组\] 磨矿机组（1 主项）/, '停用设备不得计入机组有效成员数');
    assert.doesNotMatch(text1, /整组最低/, '同一厂家多方案不得误贴 [整组最低]');
    assert.doesNotMatch(text1, /缺\s*1\s*项/, '停用设备不得导致机组显示缺 1 项');

    // 甲乙两厂对比（2 家不同 supplierId）：必须正确贴出 [整组最低]
    const twoSupRes = evaluateComparisonMatrix({
      scopeMode: 'custom_items',
      targetItems: targets,
      allProjectItems: targets,
      columns: [colA1, colB1],
      columnMetaByVersionId: { va1: mkScope(), vb1: mkScope() },
      selectedLines: [],
      comparisonCurrency: 'CNY',
      minorUnit: 2,
      exchangeRates: [],
    });
    const wb2 = new ExcelJS.Workbook();
    await wb2.xlsx.load(await renderComparisonWorkbook('双厂验证', twoSupRes, { isLive: true }));
    const text2 = JSON.stringify(wb2.worksheets[0].getSheetValues());
    assert.match(text2, /整组最低/, '两家不同厂家均报齐同币种机组时必须标出 [整组最低]');
  });

  it('ClarificationAction.versionId 校验与 MCP 透传（多方案精确锚定）', async () => {
    const validated = validateClarificationActionInput({
      action: 'send',
      invitationId: IID,
      versionId: VID,
      expectedLockVersion: 1,
      idempotencyKey: 'clar-ver-1',
      channel: 'wechat',
      summary: '核实电机型号',
      issues: [],
      newQuestions: ['请确认电机防护等级'],
    });
    assert.equal(validated.versionId, VID);

    assert.throws(
      () =>
        validateClarificationActionInput({
          action: 'reply',
          invitationId: IID,
          requestId: CID,
          versionId: VID,
          expectedLockVersion: 1,
          idempotencyKey: 'clar-ver-bad',
          channel: 'wechat',
          summary: '已回复',
          issues: [],
        }),
      /仅在发起澄清时可指定关联报价版本/,
    );

    let capturedPayload: { versionId?: string } | undefined;
    await handleClarificationAction(
      {
        letterCommand: async (_pid, _actor, data) => {
          capturedPayload = data;
          return { id: CID };
        },
      },
      {
        projectId: PID,
        action: 'send',
        invitationId: IID,
        versionId: VID,
        expectedLockVersion: 1,
        idempotencyKey: 'mcp-clar-1',
        channel: 'wechat',
        summary: '核实方案 B 材质',
        issues: [],
        newQuestions: ['请确认方案 B 耐磨件牌号'],
      },
      MCP_CTX,
    );
    assert.equal(capturedPayload?.versionId, VID);
  });

  it('MCP 通道 3 处补齐：scope_get 含 inquiryQuantity、review_tasks 合并顶层 itemCodes、inquiry_next_round 默认草稿+carryClarificationIds', async () => {
    // 1) scope_get exposes inquiryQuantity
    const scopeOut = await handleScopeGet(
      {
        getScopeSnapshot: async () => ({
          correspondenceId: CID,
          prevScopeCorrespondenceId: null,
          evaluationBasis: null,
          items: [
            {
              id: 'si-1',
              correspondenceId: CID,
              projectItemId: 'item-1',
              parentId: null,
              sortOrder: 1,
              itemCode: 'EQ-01',
              itemKind: 'demand',
              itemRole: 'main',
              assemblyGroup: null,
              itemRequirementRevisionId: 'rev-1',
              revisionNo: 1,
              snapshotName: '渣浆泵',
              snapshotModelSpec: '100ZGB',
              inquiryQuantity: '2台',
              snapshotQuantityRaw: '4台',
              snapshotQuantityNum: '4',
              snapshotUnit: '台',
              snapshotSpecs: [],
              snapshotOperatingConditions: null,
              sourcePackageId: null,
              sourcePackageName: null,
              changeKind: 'added',
              hasNewerItemRevision: false,
              latestRevisionNo: 1,
            },
          ],
          removedItemIds: [],
        }),
      },
      { projectId: PID, correspondenceId: CID, limit: 50 },
      MCP_CTX,
    );
    const parsedScope = z.object(ScopeGetOutput).strict().parse(scopeOut.structuredContent);
    assert.equal(parsedScope.items[0].inquiryQuantity, '2台');

    // 2) review_tasks merges top-level itemCodes for standalone tasks
    const tasksOut = await handleReviewTasks(
      {
        reviewTasks: async () => [
          {
            id: QID,
            invitationId: IID,
            supplierName: '甲厂',
            roundNo: 1,
            scopeKind: 'supplier',
            issueType: 'technical',
            status: 'open',
            question: '手工独立待办测试',
            device: '',
            itemCodes: ['YL-PS-101'],
            context: null,
            refs: [],
            lockVersion: 1,
            createdAt: '2026-12-30T00:00:00Z',
          } as never,
        ],
      },
      { projectId: PID, itemCode: 'yl-ps-101', limit: 30 },
      MCP_CTX,
    );
    assert.equal(tasksOut.structuredContent.total, 1);
    assert.deepEqual(tasksOut.structuredContent.items[0].itemCodes, ['YL-PS-101']);

    // 3) inquiry_next_round defaults notifyImmediately to false & forwards carryClarificationIds
    const defaultParsed = z.object(InquiryNextRoundInput).parse({
      projectId: PID,
      sourceRoundId: RID,
      entries: [{ sourceInvitationId: IID }],
      idempotencyKey: 'nr-default-1',
    });
    assert.equal(defaultParsed.notifyImmediately, false, 'inquiry_next_round 必须默认先存草稿（false）');

    let seenNextRoundCarry: string[] | undefined;
    await handleInquiryNextRound(
      {
        openNextRound: async (_pid, dto) => {
          seenNextRoundCarry = dto.carryClarificationIds;
          return {
            round: {
              id: RID,
              projectId: PID,
              eventKey: 'EVT-1',
              title: 'R2',
              roundNo: 2,
              sourcePackageId: null,
              status: 'active',
              notes: null,
              createdAt: '2026-12-30T00:00:00Z',
            },
            invitations: [],
            replayed: false,
          };
        },
      },
      {
        projectId: PID,
        sourceRoundId: RID,
        entries: [{ sourceInvitationId: IID }],
        notifyImmediately: false,
        carryClarificationIds: [QID],
        idempotencyKey: 'nr-carry-1',
      },
      MCP_CTX,
    );
    assert.deepEqual(seenNextRoundCarry, [QID]);

    let seenConfirmCarry: string[] | undefined;
    await handleInquiryManage(
      {
        updateInvitationMeta: async () => { throw new Error('unused'); },
        updateProjectSupplier: async () => { throw new Error('unused'); },
        updateEventSupplier: async () => { throw new Error('unused'); },
        savePendingScopeDraft: async () => { throw new Error('unused'); },
        confirmScopeChange: async (_pid, _iid, dto) => {
          seenConfirmCarry = dto.carryClarificationIds;
          return { correspondenceId: CID, eventType: 'initial_rfq', scopeItemCount: 1, replayed: false };
        },
        notice: async () => { throw new Error('unused'); },
      },
      {
        projectId: PID,
        action: 'confirm_scope',
        invitationId: IID,
        carryClarificationIds: [QID],
        idempotencyKey: 'cf-carry-1',
      },
      MCP_CTX,
    );
    assert.deepEqual(seenConfirmCarry, [QID]);

    // 4) follow_list runs cleanly with Shanghai timezone formatting
    const followOut = await handleFollowList(
      { follow: async () => [] },
      { projectId: PID, onlyOpenActions: false, limit: 25 },
      MCP_CTX,
    );
    assert.equal(followOut.structuredContent.total, 0);
  });

  it('0064 迁移合规性与前端关键修复源码契约检查', () => {
    const sql0064 = readRepo('database/migrations/0064_audit_hotfix_security_import_export_and_awards.sql');
    const sqlNoComments = sql0064.replace(/--[^\n]*/g, '');
    assert.doesNotMatch(sqlNoComments, /\bDO\s+\$\$/i, '0064 严禁使用 DO $$');
    for (const fn of [
      'v2_internal_strip_sheet_prices',
      'v2_qry_invitation_workspace',
      'v2_qry_workbench_tree',
      'v2_cmd_notice',
      'v2_carry_round_tasks',
      'v2_cmd_commit_import_items',
    ]) {
      assert.match(sql0064, new RegExp(`CREATE OR REPLACE FUNCTION ${fn}\\b`));
    }
    assert.match(sql0064, /commit_import_items/);
    assert.match(sql0064, /CREATE POLICY rls_auth_select ON command_receipts/);
    assert.match(sql0064, /CREATE POLICY rls_auth_insert ON command_receipts/);

    const awardsSrc = readRepo('client/src/pages/workbench/Awards.tsx');
    assert.match(awardsSrc, /allItems\?: ProjectItemDto\[\]/);
    assert.match(awardsSrc, /原锁定已对外确认，须填写实际解除或更正结果/);
    assert.match(awardsSrc, /c\.proposalId === a\.proposalId/);

    const clarSrc = readRepo('client/src/pages/workbench/ClarificationModal.tsx');
    assert.match(clarSrc, /resyncLockOnUpdateRef/);
    assert.match(clarSrc, /versionId: mode === 'send' && viewingVersionId/);

    const wbSrc = readRepo('client/src/pages/workbench/index.tsx');
    assert.match(wbSrc, /correctInvIds/);
    assert.match(wbSrc, /liveSourceScopeId/);

    const deskSrc = readRepo('client/src/pages/workbench/ProjectTaskDeskContext.tsx');
    assert.match(deskSrc, /projectAccessFallback/);

    const followSrc = readRepo('client/src/pages/workbench/Follow.tsx');
    assert.doesNotMatch(followSrc, /new Date\(\)\.toISOString\(\)\.slice\(0,\s*10\)/);
  });
});
