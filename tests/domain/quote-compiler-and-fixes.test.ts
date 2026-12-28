import assert from 'node:assert/strict';
import test from 'node:test';
import type { McpContext } from '@lark-apaas/fullstack-nestjs-core';
import {
  buildQuotePreviewSummaryMarkdown,
  compileSimpleVerifiedQuote,
  type QuoteCompilerContext,
} from '../../server/domain/quote-compiler';
import { validatePublishProposalBodyStructure } from '../../server/domain/dto-validation';
import { verifyCoverage, verifyOriginal } from '../../server/domain/quote-integrity';
import { checkReceipt } from '../../server/domain/receipt';
import {
  isNonSupplyServiceFeeLine,
  summarizeScopedColumn,
} from '../../shared/quote-coverage';
import { diffVersions } from '../../shared/version-diff';
import { reviewContents } from '../../client/src/pages/workbench/review-contents';
import { handleScopeGet } from '../../server/mcp/handlers/sourcing.handler';
import type { ComparisonColumnView, QuoteLineDto } from '../../shared/api.interface';
import type { ReviewSheet } from '../../shared/review';

const PID = '11111111-1111-4111-8111-111111111111';
const IID = '22222222-2222-4222-8222-222222222222';
const PRID = '33333333-3333-4333-8333-333333333333';
const DID = '55555555-5555-4555-8555-555555555555';
const SCOPE_ID = '88888888-8888-4888-8888-888888888888';
const IN_CORR_ID = '99999999-9999-4999-8999-999999999999';
const ITEM_HOST_ID = '66666666-6666-4666-8666-666666666601';
const ITEM_MOTOR_ID = '66666666-6666-4666-8666-666666666602';
const ITEM_GROUP_ID = '66666666-6666-4666-8666-666666666609';
const REV_HOST_ID = '77777777-7777-4777-8777-777777777701';
const REV_MOTOR_ID = '77777777-7777-4777-8777-777777777702';
const REV_GROUP_ID = '77777777-7777-4777-8777-777777777709';
const SHA = 'a'.repeat(64);

function makeCompilerCtx(): QuoteCompilerContext {
  return {
    projectId: PID,
    proposalId: PRID,
    proposalCode: 'S1',
    proposalLockVersion: 1,
    latestVersionId: null,
    supplierName: '南方矿机',
    roundNo: 1,
    invitationId: IID,
    invitationLockVersion: 2,
    basedOnScopeCorrespondenceId: SCOPE_ID,
    correspondence: {
      id: IN_CORR_ID,
      eventType: 'inbound_files',
      requestId: SCOPE_ID,
    },
    scopeItems: [
      {
        projectItemId: ITEM_GROUP_ID,
        frozenCode: 'QY-B',
        currentCode: 'QY-B',
        itemKind: 'group',
        itemRole: 'main',
        status: 'active',
        sentRevisionId: REV_GROUP_ID,
        currentRevisionId: REV_GROUP_ID,
        inquiryQuantity: null,
        snapshotQuantityNum: null,
        snapshotUnit: null,
      },
      {
        projectItemId: ITEM_HOST_ID,
        frozenCode: 'QY-B7',
        currentCode: 'QY-B7',
        itemKind: 'demand',
        itemRole: 'main',
        status: 'active',
        sentRevisionId: REV_HOST_ID,
        currentRevisionId: REV_HOST_ID,
        inquiryQuantity: '2 台', // 覆盖设计数量 1 台，用于验证 inquiry_quantity 优先
        snapshotQuantityNum: '1',
        snapshotUnit: '台',
      },
      {
        projectItemId: ITEM_MOTOR_ID,
        frozenCode: 'QY-B7.01',
        currentCode: 'QY-B7.01',
        itemKind: 'demand',
        itemRole: 'accessory',
        status: 'active',
        sentRevisionId: REV_MOTOR_ID,
        currentRevisionId: REV_MOTOR_ID,
        inquiryQuantity: '2 台',
        snapshotQuantityNum: '2',
        snapshotUnit: '台',
      },
    ],
    documentsById: new Map([
      [DID, { id: DID, fileName: '报价单.xlsx', contentSha256: SHA, pages: 1 }],
    ]),
    previousOriginal: null,
    humanClosedIssuesByKey: new Map([
      [
        'dismissed-old-key',
        { id: 'clar-old-1', status: 'resolved', decision: 'mistake', title: '人工已取消的旧项' },
      ],
    ]),
  };
}

test('quote-compiler: host(add 100w) + included child(included 20w) + subtotal compiles deterministically, passes 3-layer checks, and avoids double counting', () => {
  const ctx = makeCompilerCtx();
  const simpleQuote = {
    primaryCorrespondenceId: IN_CORR_ID,
    header: {
      quoteDate: '2026-12-26',
      taxMode: 'tax_included' as const,
      taxRate: '0.13',
      currency: 'CNY',
      minorUnit: 2,
      coverTotalMinor: '100000000',
    },
    documents: [{ documentId: DID, kind: 'combined' as const, purposes: ['quote', 'tech_agreement'] }],
    original: {
      documentId: DID,
      sha256: SHA,
      currency: 'CNY',
      minorUnit: 2,
      coverTotalMinor: '100000000',
      totalMinor: '100000000',
      segments: [{ prefix: '报价表!', count: 3, zeroCount: 0 }],
      rows: [
        {
          order: 1,
          code: 'QY-B7',
          documentId: DID,
          location: '报价表!40',
          quantity: '2',
          unitPrice: '500000',
          amountMinor: '100000000',
          mathRole: 'add' as const,
        },
        {
          order: 2,
          code: 'QY-B7.01',
          documentId: DID,
          location: '报价表!41',
          quantity: '2',
          unitPrice: '100000',
          amountMinor: '20000000',
          mathRole: 'included' as const,
        },
        {
          order: 3,
          code: null,
          documentId: DID,
          location: '报价表!42',
          quantity: null,
          unitPrice: null,
          amountMinor: '100000000',
          mathRole: 'subtotal' as const,
        },
      ],
    },
    lines: [
      {
        lineNo: 1,
        fromOrder: 1,
        supplierItemName: '充气浮选机主机',
        supplierSpecText: 'KYF-16',
        quantityRaw: '2 台',
        quantityNum: '2',
        unit: '台',
        unitPriceDecimal: '500000',
        supplierLineTotalMinor: '100000000',
        binding: { kind: 'matched' as const, itemCode: 'QY-B7' },
      },
      {
        lineNo: 2,
        fromOrder: 2,
        supplierItemName: '配套主电机',
        supplierSpecText: 'Y2-37kW',
        quantityRaw: '2 台',
        quantityNum: '2',
        unit: '台',
        binding: { kind: 'matched' as const, itemCode: 'QY-B7.01', includedInLineNo: 1 },
      },
    ],
    fields: [
      {
        id: 'f-host-1',
        lineNo: 1,
        group: 'params' as const,
        label: '有效容积',
        value: '16 m³',
        itemCode: 'QY-B7',
        pins: [{ documentId: DID, page: 1 }],
      },
      {
        id: 'f-motor-1',
        lineNo: 2,
        group: 'aux' as const,
        label: '电机',
        value: '37kW×2台，380V，IP55',
        itemCode: 'QY-B7.01',
        pins: [{ documentId: DID, page: 1 }],
      },
    ],
    issues: [],
  };

  const c1 = compileSimpleVerifiedQuote(simpleQuote, ctx);
  const c2 = compileSimpleVerifiedQuote(simpleQuote, ctx);

  // 两次编译生成完全一致的确定性行 UUID（确保 preview 与 commit 哈希严格一致）
  assert.deepEqual(
    c1.dto.lines.map((l) => l.id),
    c2.dto.lines.map((l) => l.id),
  );
  assert.equal(c1.dto.lines[1].pricingRole, 'included_in_line');
  assert.equal(c1.dto.lines[1].includedInQuoteLineId, c1.dto.lines[0].id);
  assert.equal(c1.dto.lines[1].supplierLineTotalMinor, null);
  assert.equal(c1.stats.coveredDemandCount, 2);
  assert.equal(c1.stats.scopeDemandCount, 2);

  // 完整通过三层服务端校验（dto-validation + receipt + quote-integrity）
  assert.equal(validatePublishProposalBodyStructure(c1.dto).ok, true);
  checkReceipt(c1.dto);
  verifyOriginal(c1.dto);
  verifyCoverage(c1.dto);

  // 人类确认摘要单可读且包含核心数字
  const md = buildQuotePreviewSummaryMarkdown({
    supplierName: ctx.supplierName,
    roundNo: ctx.roundNo,
    proposalCode: ctx.proposalCode,
    supplierVersionNo: 1,
    entryRevision: 1,
    dto: c1.dto,
    stats: c1.stats,
  });
  assert.match(md, /南方矿机/);
  assert.match(md, /1000000\.00/);
  assert.match(md, /2\/2/);
});

test('quote-compiler: blocks binding to itemKind=group header and enforces inquiry_quantity over snapshotQuantityNum', () => {
  const ctx = makeCompilerCtx();
  const baseOriginal = {
    documentId: DID,
    sha256: SHA,
    currency: 'CNY',
    minorUnit: 2,
    coverTotalMinor: '50000000',
    totalMinor: '50000000',
    segments: [{ prefix: '报价表!', count: 1, zeroCount: 0 }],
    rows: [
      {
        order: 1,
        code: 'QY-B',
        documentId: DID,
        location: '报价表!1',
        quantity: '1',
        unitPrice: '500000',
        amountMinor: '50000000',
        mathRole: 'add' as const,
      },
    ],
  };

  // 1) 拦截绑定非计价机组标题行 QY-B
  assert.throws(
    () =>
      compileSimpleVerifiedQuote(
        {
          primaryCorrespondenceId: IN_CORR_ID,
          header: { quoteDate: '2026-12-26', taxMode: 'tax_included', taxRate: '0.13', coverTotalMinor: '50000000' },
          documents: [{ documentId: DID, kind: 'combined', purposes: ['quote', 'tech_agreement'] }],
          original: baseOriginal,
          lines: [
            {
              lineNo: 1,
              fromOrder: 1,
              supplierItemName: '浮选机组标题',
              quantityRaw: '1 组',
              quantityNum: '1',
              unit: '组',
              binding: { kind: 'matched', itemCode: 'QY-B' },
            },
          ],
        },
        ctx,
      ),
    /非计价「机组」标题行/,
  );

  // 2) QY-B7 发函数量 inquiryQuantity="2 台"（大于设计量 1 台），只报 1 台且未挂阻断数量偏差时必须拦截
  assert.throws(
    () =>
      compileSimpleVerifiedQuote(
        {
          primaryCorrespondenceId: IN_CORR_ID,
          header: { quoteDate: '2026-12-26', taxMode: 'tax_included', taxRate: '0.13', coverTotalMinor: '50000000' },
          documents: [{ documentId: DID, kind: 'combined', purposes: ['quote', 'tech_agreement'] }],
          original: {
            ...baseOriginal,
            rows: [{ ...baseOriginal.rows[0], code: 'QY-B7' }],
          },
          lines: [
            {
              lineNo: 1,
              fromOrder: 1,
              supplierItemName: '浮选机',
              quantityRaw: '1 台',
              quantityNum: '1',
              unit: '台',
              binding: { kind: 'matched', itemCode: 'QY-B7' },
            },
          ],
        },
        ctx,
      ),
    /数量/,
  );
});

test('quote-coverage: freight/service separate_fee group line yields 0 covered items & quantityShortCount blocks full-set', () => {
  const freightLine: QuoteLineDto = {
    id: 'ln-freight',
    proposalVersionId: 'ver-1',
    lineNo: 1,
    responseType: 'offered',
    pricingRole: 'separate_fee',
    bundleBreakable: 'unknown',
    includedInQuoteLineId: null,
    supplierItemName: '国内运输及保险费',
    supplierSpecText: null,
    quantityRaw: '1 项',
    quantityNum: '1',
    unit: '项',
    unitPriceDecimal: '50000',
    supplierLineTotalMinor: '5000000',
    hasLineCalcDiff: false,
    deviationLevel: 'normal',
    deviationNote: null,
    techNote: null,
    conditionNote: null,
    sourceDocumentId: DID,
    sourcePageRef: 'P.1',
    groupCodes: ['QY-B7', 'QY-B7.01'],
    groupItemIds: [ITEM_HOST_ID, ITEM_MOTOR_ID],
    itemLinks: [],
  };
  assert.equal(isNonSupplyServiceFeeLine(freightLine), true);

  const colOnlyFreight = {
    proposalId: PRID,
    proposalVersionId: 'ver-1',
    supplierName: '仅报运费厂',
    lines: [freightLine],
    currency: 'CNY',
    minorUnit: 2,
  } as unknown as ComparisonColumnView;

  const rows = [
    {
      projectItemId: ITEM_HOST_ID,
      itemCode: 'QY-B7',
      itemName: '浮选机',
      quantityNum: '2',
      cellsByVersionId: {
        'ver-1': {
          lines: [
            {
              quoteLineId: 'ln-freight',
              pricingRole: 'separate_fee',
              lineTotalMinor: '5000000',
            },
          ],
        },
      },
    },
    {
      projectItemId: ITEM_MOTOR_ID,
      itemCode: 'QY-B7.01',
      itemName: '主电机',
      quantityNum: '2',
      cellsByVersionId: {
        'ver-1': {
          lines: [
            {
              quoteLineId: 'ln-freight',
              pricingRole: 'separate_fee',
              lineTotalMinor: '5000000',
            },
          ],
        },
      },
    },
  ] as unknown as Parameters<typeof summarizeScopedColumn>[1];

  const freightSummary = summarizeScopedColumn(colOnlyFreight, rows);
  assert.equal(freightSummary.coveredCount, 0, '纯运费组行绝不可计入设备覆盖数');
  assert.equal(freightSummary.amountMinor, null, '零设备覆盖时不应把孤立运费当成有效报价');

  // 数量不足时 quantityShortCount > 0，阻止齐套判定
  const shortHostLine: QuoteLineDto = {
    ...freightLine,
    id: 'ln-short-host',
    pricingRole: 'single_item',
    supplierItemName: '浮选机',
    quantityRaw: '1 台',
    quantityNum: '1',
    unit: '台',
    groupCodes: undefined,
    groupItemIds: undefined,
    itemLinks: [
      {
        id: 'lk-1',
        quoteLineId: 'ln-short-host',
        projectItemId: ITEM_HOST_ID,
        itemCode: 'QY-B7',
        coverageRole: 'supply_primary',
        offeredQtyRaw: '1 台',
        offeredQtyNum: '1',
        offeredUnit: '台',
      },
    ],
  };
  const shortRows = [
    {
      projectItemId: ITEM_HOST_ID,
      itemCode: 'QY-B7',
      itemName: '浮选机',
      quantityNum: '2',
      cellsByVersionId: {
        'ver-short': {
          lines: [
            {
              quoteLineId: 'ln-short-host',
              pricingRole: 'single_item',
              lineTotalMinor: '5000000',
            },
          ],
        },
      },
    },
  ] as unknown as Parameters<typeof summarizeScopedColumn>[1];

  const shortSummary = summarizeScopedColumn(
    {
      proposalId: PRID,
      proposalVersionId: 'ver-short',
      supplierName: '少报台数厂',
      lines: [shortHostLine],
      currency: 'CNY',
      minorUnit: 2,
    } as unknown as ComparisonColumnView,
    shortRows,
  );
  assert.equal(shortSummary.coveredCount, 1);
  assert.equal(shortSummary.quantityShortCount, 1, '报 1 台 vs 需求 2 台必须计入 quantityShortCount');
});

test('itemCode field attribution isolates bundled specs in reviewContents and detects swapped specs in diffVersions', () => {
  const sheet: ReviewSheet = {
    origins: {},
    fields: [
      {
        id: 'f1',
        lineId: 'ln-bundle',
        group: 'params',
        label: '功率',
        value: '37 kW',
        itemCode: 'QY-B7',
        pins: [{ documentId: DID, page: 1 }],
      },
      {
        id: 'f2',
        lineId: 'ln-bundle',
        group: 'params',
        label: '功率',
        value: '15 kW',
        itemCode: 'QY-B7.01',
        pins: [{ documentId: DID, page: 1 }],
      },
      {
        id: 'f3',
        lineId: 'ln-bundle',
        group: 'supply',
        label: '共用说明',
        value: '整套含联轴器',
        pins: [{ documentId: DID, page: 1 }],
      },
    ],
    suggestions: [],
    issueTasks: {},
  };

  const lineBase: QuoteLineDto = {
    id: 'ln-bundle',
    proposalVersionId: 'v1',
    lineNo: 1,
    responseType: 'offered',
    pricingRole: 'bundle_total',
    bundleBreakable: 'unknown',
    includedInQuoteLineId: null,
    supplierItemName: '浮选机及电机合报',
    supplierSpecText: 'KYF-16',
    quantityRaw: '1 套',
    quantityNum: '1',
    unit: '套',
    unitPriceDecimal: '1000000',
    supplierLineTotalMinor: '100000000',
    hasLineCalcDiff: false,
    deviationLevel: 'normal',
    deviationNote: null,
    techNote: null,
    conditionNote: null,
    sourceDocumentId: DID,
    sourcePageRef: 'P.1',
    groupCodes: ['QY-B7', 'QY-B7.01'],
    groupItemIds: [ITEM_HOST_ID, ITEM_MOTOR_ID],
    itemLinks: [],
  };

  const b7View = reviewContents(lineBase, sheet, 'QY-B7');
  assert.deepEqual(
    b7View.fields.map((x) => `${x.label}:${x.value}`),
    ['功率:37 kW', '共用说明:整套含联轴器'],
  );

  const b701View = reviewContents(lineBase, sheet, 'QY-B7.01');
  assert.deepEqual(
    b701View.fields.map((x) => `${x.label}:${x.value}`),
    ['功率:15 kW', '共用说明:整套含联轴器'],
  );

  // 两台设备把功率互换（37kW <-> 15kW），version-diff 必须因为 itemCode 参与 key 而检出变化
  const swappedSheet: ReviewSheet = {
    ...sheet,
    fields: [
      { ...sheet.fields[0], value: '15 kW' },
      { ...sheet.fields[1], value: '37 kW' },
      sheet.fields[2],
    ],
  };
  const v1Ver = {
    id: 'v1',
    projectId: PID,
    proposalId: PRID,
    invitationId: IID,
    supplierVersionNo: 1,
    entryRevision: 1,
    previousVersionId: null,
    currency: 'CNY',
    minorUnit: 2,
    commercialTerms: {},
    commercialConditions: [],
    lines: [lineBase],
    documentLinks: [],
  };
  const v2Ver = {
    ...v1Ver,
    id: 'v2',
    supplierVersionNo: 2,
    previousVersionId: 'v1',
    lines: [{ ...lineBase, proposalVersionId: 'v2' }],
  };
  const diff = diffVersions({
    kind: 'live',
    canViewPrice: true,
    currentVersion: v2Ver as never,
    versions: [v1Ver as never, v2Ver as never],
    sheets: { v1: sheet, v2: swappedSheet },
  });
  assert.ok(diff, 'diffVersions 必须返回有效版本差异对象');
  assert.equal(diff.changedLineIds.length, 1);
  assert.equal(diff.lineDiffsById['ln-bundle']?.fields.length, 2, '互换两台设备的同名参数必须全部检出变更');
});

test('scope_get exposes snapshotSpecs and read-only deduplicated existingFieldLabels without leaking values', async () => {
  const ctx: McpContext = {
    user: { userId: 'ou_test_01', userName: '采购负责人', env: 'preview' },
  };

  const res = await handleScopeGet(
    {
      getScopeSnapshot: async () => ({
        correspondenceId: SCOPE_ID,
        prevScopeCorrespondenceId: null,
        evaluationBasis: 'performance',
        items: [
          {
            id: 'sc-1',
            correspondenceId: SCOPE_ID,
            projectItemId: ITEM_HOST_ID,
            itemCode: 'QY-B7',
            itemKind: 'demand',
            itemRole: 'main',
            assemblyGroup: 'QY-B',
            itemRequirementRevisionId: REV_HOST_ID,
            revisionNo: 1,
            snapshotName: '浮选机',
            snapshotModelSpec: 'KYF-16',
            snapshotQuantityRaw: '2 台',
            snapshotQuantityNum: '2',
            snapshotUnit: '台',
            snapshotOperatingConditions: '矿浆浓度 30%',
            snapshotSpecs: [{ name: '有效容积', value: '16', unit: 'm³', sourceType: 'design' }],
            sourcePackageId: null,
            sourcePackageName: null,
            changeKind: 'initial',
            hasNewerItemRevision: false,
            latestRevisionNo: 1,
          },
        ],
        removedItemIds: [],
      }),
      getExistingFieldLabelsByItemId: async () =>
        new Map([[ITEM_HOST_ID, { params: ['处理能力'], aux: ['电机', '轴承'], supply: [], line: [] }]]),
    },
    { projectId: PID, correspondenceId: SCOPE_ID, limit: 50 },
    ctx,
  );

  assert.equal(res.structuredContent.items.length, 1);
  assert.deepEqual(res.structuredContent.items[0].snapshotSpecs, [
    { name: '有效容积', value: '16', unit: 'm³', sourceType: 'design' },
  ]);
  assert.deepEqual(res.structuredContent.items[0].existingFieldLabels, {
    params: ['处理能力'],
    aux: ['电机', '轴承'],
    supply: [],
    line: [],
  });
});
