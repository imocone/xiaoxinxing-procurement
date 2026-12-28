import assert from 'node:assert/strict';
import test from 'node:test';
import { verifyCoverage, verifyOriginal } from '../../server/domain/quote-integrity';
import { checkReceipt, projectReceiptLineRequirements } from '../../server/domain/receipt';
import {
  validateClarificationActionInput,
  validatePlaceReviewIssueInput,
  validateReviewCommandInput,
} from '../../server/domain/sourcing-validation';
import { isFilledSpecParam, mergeSpecParamsLosslessly } from '../../shared/items-merge';
import type { PublishProposalVersionRequest } from '../../shared/api.interface';

const DOC_ID = '11111111-1111-4111-8111-111111111111';
const ITEM_ID = '22222222-2222-4222-8222-222222222222';
const SCOPE_ID = '33333333-3333-4333-8333-333333333333';
const CORR_ID = '44444444-4444-4444-8444-444444444444';
const SHA = 'a'.repeat(64);

const makePriceOnlyDto = (): PublishProposalVersionRequest => ({
  expectedLockVersion: 1,
  idempotencyKey: 'idem-price-only-1',
  publishMode: 'new_supplier_version',
  triggerType: 'initial_quote',
  basedOnScopeCorrespondenceId: SCOPE_ID,
  primaryCorrespondenceId: CORR_ID,
  currency: 'CNY',
  minorUnit: 2,
  coverTotalMinor: '10000000',
  documentLinks: [{ documentId: DOC_ID, purposes: ['quote'] }],
  original: {
    documentId: DOC_ID,
    sha256: SHA,
    currency: 'CNY',
    minorUnit: 2,
    coverTotalMinor: '10000000',
    totalMinor: '10000000',
    segments: [{ prefix: '报价单第1页', count: 1, zeroCount: 0 }],
    rows: [
      {
        order: 1,
        code: 'QY-01',
        documentId: DOC_ID,
        location: '报价单第1页第1行',
        quantity: '2',
        unitPrice: '50000',
        amountMinor: '10000000',
      },
    ],
  },
  lines: [
    {
      lineNo: 1,
      responseType: 'offered',
      pricingRole: 'single_item',
      supplierItemName: '渣浆泵',
      supplierSpecText: '100ZJ-A42',
      quantityRaw: '2',
      quantityNum: '2',
      unit: '台',
      unitPriceDecimal: '50000',
      supplierLineTotalMinor: '10000000',
      sourceDocumentId: DOC_ID,
      sourcePageRef: '报价单第1页第1行',
      deviationLevel: 'normal',
      itemLinks: [
        {
          projectItemId: ITEM_ID,
          coverageRole: 'supply_primary',
          offeredQtyRaw: '2',
          offeredQtyNum: '2',
          offeredUnit: '台',
        },
      ],
    },
  ],
  receipt: {
    invitationLock: 1,
    documents: [{ id: DOC_ID, sha256: SHA, pages: 1, kind: 'quote' }],
    origins: [
      {
        lineNo: 1,
        order: 1,
        code: 'QY-01',
        kind: 'matched',
        originalMinor: '10000000',
      },
    ],
    // 缺技术协议的纯报价单允许空 fields，绝不强迫造「未写明」假摘录
    fields: [],
    suggestions: [],
    issues: [
      {
        issueKey: 'missing-tech-agreement',
        kind: 'clarify',
        scopeKind: 'supplier',
        wholeOffer: true,
        quoteSection: 'technical',
        issueType: 'missing_technical_agreement',
        title: '尚未提供技术协议及设备技术参数文件',
        requirement: '发函要求随报价提交完整技术协议及选型参数',
        response: '本次仅提供价格表，未附技术协议及详细工况/性能/供货清单',
        impact: '无法完成技术参数与供货范围核对，暂不可定标',
        blocking: true,
        lineNos: [],
        itemIds: [],
        question: '请补充本轮报价对应的技术协议、设备性能参数及完整供货范围清单。',
        pins: [{ documentId: DOC_ID, page: 1 }],
      },
    ],
  },
  checks: [
    {
      lineNo: 1,
      review: {
        工况用途: { status: '待澄清', issueKey: 'missing-tech-agreement', basis: '缺技术协议，工况待补核' },
        数量用备: { status: '已核', basis: '报价表第1页载明 2 台，与发函 2 台一致' },
        性能: { status: '待澄清', issueKey: 'missing-tech-agreement', basis: '缺技术协议，性能参数待补核' },
        供货: { status: '待澄清', issueKey: 'missing-tech-agreement', basis: '缺技术协议，供货边界待补核' },
      },
    },
  ],
});

test('Phase 1B P0-03：缺技术协议纯报价单允许空 fields 且整单技术待办覆盖三栏，实际设备行强制逐行核实数量用备', () => {
  const dto = makePriceOnlyDto();
  const receipt = checkReceipt(dto);
  assert.equal(receipt.fields.length, 0);
  const orig = verifyOriginal(dto);
  assert.equal(orig.totalMinor, '10000000');

  // 实际设备行把「数量用备」写成不适用 -> 必须被硬拦截！
  const badNaQty = structuredClone(dto);
  badNaQty.checks![0].review['数量用备'] = { status: '不适用', basis: '跳过核对' };
  assert.throws(() => verifyCoverage(badNaQty), /数量用备/);

  // 纯费用行允许「数量用备」填不适用（前提是四栏不全为不适用）
  const feeDto = structuredClone(dto);
  feeDto.lines[0].id = '55555555-5555-4555-8555-555555555555';
  feeDto.original!.segments[0].count = 2;
  feeDto.original!.rows.push({
    order: 2,
    code: null,
    documentId: DOC_ID,
    location: '报价单第1页第2行',
    quantity: '1',
    unitPrice: '5000',
    amountMinor: '500000',
  });
  feeDto.original!.coverTotalMinor = '10500000';
  feeDto.original!.totalMinor = '10500000';
  feeDto.coverTotalMinor = '10500000';
  feeDto.lines.push({
    lineNo: 2,
    responseType: 'offered',
    pricingRole: 'separate_fee',
    feeBindingMode: 'mandatory',
    requiredWithQuoteLineId: '55555555-5555-4555-8555-555555555555',
    supplierItemName: '运费',
    quantityRaw: '1',
    quantityNum: '1',
    unit: '项',
    unitPriceDecimal: '5000',
    supplierLineTotalMinor: '500000',
    sourceDocumentId: DOC_ID,
    sourcePageRef: '报价单第1页第2行',
    deviationLevel: 'normal',
    itemLinks: [],
  });
  feeDto.receipt!.origins.push({
    lineNo: 2,
    order: 2,
    code: null,
    kind: 'fee',
    originalMinor: '500000',
  });
  feeDto.checks!.push({
    lineNo: 2,
    review: {
      工况用途: { status: '不适用', basis: '纯运费行' },
      数量用备: { status: '不适用', basis: '纯运费行按项计价' },
      性能: { status: '不适用', basis: '纯运费行' },
      供货: { status: '待澄清', issueKey: 'missing-tech-agreement', basis: '待确认卸货责任边界' },
    },
  });
  assert.doesNotThrow(() => verifyCoverage(feeDto));
});

test('Phase 1B 领域一致：设备问题强制 group、显式 design_institute 责任方、服务端规格自动投影标记 supplier_original', () => {
  const dto = makePriceOnlyDto();
  // 设备问题缺 group -> 必须拦截
  const missingGroup = structuredClone(dto);
  missingGroup.receipt!.issues!.push({
    issueKey: 'dev-no-group',
    kind: 'clarify',
    title: '缺少叶轮材质说明',
    requirement: '发函要求 Cr26 高铬合金',
    response: '未写明叶轮材质',
    impact: '耐磨寿命待核',
    blocking: true,
    lineNos: [1],
    itemIds: [ITEM_ID],
    question: '请明确过流件叶轮材质牌号。',
    pins: [{ documentId: DOC_ID, page: 1 }],
  });
  assert.throws(() => checkReceipt(missingGroup), /设备问题须注明/);

  // 加上 group 与 scopeKind='design_institute' -> 合法通过（不再靠【设计院核实】前缀路由）
  missingGroup.receipt!.issues![1].group = 'params';
  missingGroup.receipt!.issues![1].scopeKind = 'design_institute';
  missingGroup.receipt!.issues![1].kind = 'internal';
  assert.doesNotThrow(() => checkReceipt(missingGroup));

  // 服务端规格投影：空串 techNote='' 不阻断自动投影，且来源标记为 supplier_original（绝不冒充 user_confirmed）
  const projDto = structuredClone(dto);
  projDto.lines[0].techNote = '';
  projDto.lines[0].conditionNote = '   ';
  projDto.receipt!.fields = [
    {
      id: 'f-cond',
      lineNo: 1,
      group: 'line',
      label: '设计工况',
      value: '海拔 800m，介质为铅锌尾矿浆',
      pins: [{ documentId: DOC_ID, page: 1, clause: '表1' }],
    },
    {
      id: 'f-power',
      lineNo: 1,
      group: 'params',
      label: '配带电机功率',
      value: '90 kW',
      pins: [{ documentId: DOC_ID, page: 1 }],
    },
    {
      id: 'f-supply',
      lineNo: 1,
      group: 'supply',
      label: '底座及联轴器',
      value: '含公共底座及弹性柱销联轴器',
      pins: [{ documentId: DOC_ID, page: 1 }],
    },
  ];
  const projected = projectReceiptLineRequirements(projDto);
  const sr = projected[0].supplierRequirements;
  assert.ok(sr);
  assert.equal(sr.conditions, '海拔 800m，介质为铅锌尾矿浆');
  assert.equal(sr.specs.length, 2);
  assert.equal(sr.specs[0].sourceType, 'supplier_original');
  assert.equal(sr.specs[0].section, '参数');
  assert.equal(sr.specs[0].sourceRef, 'P1');
  assert.equal(sr.specs[1].sourceType, 'supplier_original');
  assert.equal(sr.specs[1].section, '供货');
});

test('Phase 1B 校验下沉与共享无损合并：sourcing-validation 与 items-merge 规则完整', () => {
  // reply 缺失 decision 默认 pending
  const normalizedReply = validateClarificationActionInput({
    action: 'reply',
    invitationId: DOC_ID,
    requestId: CORR_ID,
    expectedLockVersion: 1,
    idempotencyKey: 'k-1',
    channel: 'phone',
    summary: '电话确认叶轮材质为 Cr26',
    issues: [{ id: ITEM_ID, lockVersion: 1 }],
  });
  assert.equal(normalizedReply.decision, 'pending');

  // 整单待办不能挂设备
  assert.throws(
    () =>
      validateReviewCommandInput({
        action: 'task',
        invitationId: DOC_ID,
        versionId: SCOPE_ID,
        lineId: ITEM_ID,
        expectedLockVersion: 1,
        idempotencyKey: 'k-2',
        question: '请确认整单税率',
        context: {
          versionId: SCOPE_ID,
          lineId: ITEM_ID,
          wholeOffer: true,
          quoteSection: 'commercial',
          pins: [{ documentId: DOC_ID, page: 1 }],
        },
      }),
    /整单问题不能挂设备/,
  );

  // placeReviewIssue group 与 quoteSection 互斥
  assert.throws(
    () =>
      validatePlaceReviewIssueInput({
        invitationId: DOC_ID,
        versionId: SCOPE_ID,
        issueId: ITEM_ID,
        expectedLockVersion: 1,
        idempotencyKey: 'k-3',
        group: 'params',
        quoteSection: 'technical',
      }),
    /归属和栏目/,
  );

  // items-merge 保护多列表格与已有 sourceRef/sourceType
  const merged = mergeSpecParamsLosslessly(
    [{ name: '处理量', value: '50 t/h', sourceType: 'design_original', sourceRef: 'Sheet1!R2C3' }],
    [{ name: '处理量', value: '60 t/h', sourceType: 'ai_suggested', unit: 't/h' }],
    'QY-01',
  );
  assert.equal(merged[0].value, '60 t/h');
  assert.equal(merged[0].sourceType, 'design_original');
  assert.equal(merged[0].sourceRef, 'Sheet1!R2C3');
  assert.equal(isFilledSpecParam(merged[0]), true);

  assert.throws(
    () =>
      mergeSpecParamsLosslessly(
        [{ name: '分级曲线', value: '', cells: [['粒级', '产率'], ['-200目', '80%']], sourceType: 'design_original' }],
        [{ name: '分级曲线', value: '80%', sourceType: 'design_original' }],
        'QY-01',
      ),
    /多列表格/,
  );
});
