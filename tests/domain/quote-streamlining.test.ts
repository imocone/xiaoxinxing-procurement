import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import {
  compileSimpleVerifiedQuote,
  type QuoteCompilerContext,
} from '../../server/domain/quote-compiler';
import { checkReceipt } from '../../server/domain/receipt';
import { verifyCoverage } from '../../server/domain/quote-integrity';
import { projectQuoteTerms } from '../../shared/quote-terms';
import { validateReviewCommandInput } from '../../server/domain/sourcing-validation';

const DOC_Q = '11111111-1111-4111-8111-111111111111';
const DOC_T = '22222222-2222-4222-8222-222222222222';
const PRJ_ID = '33333333-3333-4333-8333-333333333333';
const PROP_ID = '44444444-4444-4444-8444-444444444444';
const INV_ID = '55555555-5555-4555-8555-555555555555';
const SCOPE_ID = '66666666-6666-4666-8666-666666666666';
const CORR_ID = '77777777-7777-4777-8777-777777777777';
const ITEM_1 = '88888888-8888-4888-8888-888888888888';
const ITEM_2 = '99999999-9999-4999-8999-999999999999';
const REV_1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const REV_2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

function makeCtx(withTechDoc = true): QuoteCompilerContext {
  const docs = new Map([
    [DOC_Q, { id: DOC_Q, fileName: '报价单.pdf', contentSha256: 'a'.repeat(64), pages: 2 }],
  ]);
  if (withTechDoc) {
    docs.set(DOC_T, { id: DOC_T, fileName: '技术协议.pdf', contentSha256: 'b'.repeat(64), pages: 5 });
  }
  return {
    projectId: PRJ_ID,
    proposalId: PROP_ID,
    proposalCode: 'S1',
    proposalLockVersion: 1,
    latestVersionId: null,
    supplierName: '测试厂',
    roundNo: 1,
    invitationId: INV_ID,
    invitationLockVersion: 1,
    basedOnScopeCorrespondenceId: SCOPE_ID,
    correspondence: { id: CORR_ID, eventType: 'inbound_files', requestId: SCOPE_ID },
    scopeItems: [
      {
        projectItemId: ITEM_1,
        frozenCode: 'EQ-1',
        currentCode: 'EQ-1',
        itemKind: 'demand',
        itemRole: 'main',
        status: 'active',
        sentRevisionId: REV_1,
        currentRevisionId: REV_1,
        inquiryQuantity: '1',
        snapshotQuantityNum: '1',
        snapshotUnit: '台',
      },
      {
        projectItemId: ITEM_2,
        frozenCode: 'EQ-2',
        currentCode: 'EQ-2',
        itemKind: 'demand',
        itemRole: 'main',
        status: 'active',
        sentRevisionId: REV_2,
        currentRevisionId: REV_2,
        inquiryQuantity: '2',
        snapshotQuantityNum: '2',
        snapshotUnit: '台',
      },
    ],
    documentsById: docs,
    previousOriginal: null,
    humanClosedIssuesByKey: new Map(),
  };
}

function makeSimpleQuote(
  withTechDoc = true,
  opts: { includeEq2Field?: boolean; includeFreightFee?: boolean } = {},
) {
  const { includeEq2Field = true, includeFreightFee = false } = opts;
  const rows = [
    { order: 1, code: 'EQ-1', documentId: DOC_Q, location: '报价第1页', quantity: '1', unitPrice: '10000', amountMinor: '1000000', mathRole: 'add' as const },
    { order: 2, code: 'EQ-2', documentId: DOC_Q, location: '报价第1页', quantity: '2', unitPrice: '10000', amountMinor: '2000000', mathRole: 'add' as const },
  ];
  const lines: Array<Record<string, unknown>> = [
    { lineNo: 1, fromOrder: 1, supplierItemName: '球磨机', quantityRaw: '1台', quantityNum: '1', unit: '台', binding: { kind: 'matched', itemCode: 'EQ-1' } },
    { lineNo: 2, fromOrder: 2, supplierItemName: '浮选机', quantityRaw: '2台', quantityNum: '2', unit: '台', binding: { kind: 'matched', itemCode: 'EQ-2' } },
  ];
  if (includeFreightFee) {
    rows.push({ order: 3, code: 'FEE-1', documentId: DOC_Q, location: '报价第1页', quantity: '1', unitPrice: '500', amountMinor: '50000', mathRole: 'add' as const });
    lines.push({
      lineNo: 3,
      fromOrder: 3,
      supplierItemName: '设备运费',
      quantityRaw: '1项',
      quantityNum: '1',
      unit: '项',
      binding: {
        kind: 'child_fee',
        parentLineNo: 1,
        partKind: 'split',
        costMode: 'additional',
        bindingBasis: '原报价单单列本机运费',
      },
    });
  }
  const coverMinor = includeFreightFee ? '3050000' : '3000000';
  return {
    primaryCorrespondenceId: CORR_ID,
    header: {
      quoteDate: '2026-12-31',
      taxMode: 'tax_included',
      taxRate: '0.13',
      currency: 'CNY',
      minorUnit: 2,
      coverTotalMinor: coverMinor,
      deliveryTerms: '60天运抵现场',
      commercialTerms: { paymentTerms: '30/65/5', warranty: '验收后12个月' },
    },
    documents: withTechDoc
      ? [
          { documentId: DOC_Q, kind: 'quote', purposes: ['quote'], pages: 2 },
          { documentId: DOC_T, kind: 'technical', purposes: ['tech_agreement'], pages: 5 },
        ]
      : [{ documentId: DOC_Q, kind: 'quote', purposes: ['quote'], pages: 2 }],
    original: {
      documentId: DOC_Q,
      sha256: 'a'.repeat(64),
      currency: 'CNY',
      minorUnit: 2,
      coverTotalMinor: coverMinor,
      totalMinor: coverMinor,
      segments: [{ prefix: '报价第1页', count: rows.length, zeroCount: 0 }],
      rows,
    },
    lines,
    fields:
      withTechDoc && includeEq2Field
        ? [
            {
              id: 'f_eq2_cfg',
              lineNo: 2,
              group: 'params' as const,
              label: '型号与功率',
              value: 'KYF-16，37kW/380V',
              pins: [{ documentId: DOC_T, page: 4 }],
            },
          ]
        : [],
    issues: withTechDoc
      ? [
          {
            issueKey: 'eq1_ip23',
            kind: 'deviation',
            scopeKind: 'supplier',
            title: 'EQ-1 主电机防护仅 IP23',
            requirement: '湿区高压电机防护应 ≥IP54',
            response: '技术协议第2页标 IP23',
            question: '请确认升级 IP55 价差。',
            blocking: true,
            group: 'params',
            lineNos: [1],
            itemCodes: ['EQ-1'],
            pins: [{ documentId: DOC_T, page: 2 }],
          },
        ]
      : [],
  };
}

test('quote-compiler：逐台具备摘录/待办且 requirement/response 必填时，纯运费行免技术摘录、省略 impact 零套话通过三层校验', () => {
  const compiled = compileSimpleVerifiedQuote(
    makeSimpleQuote(true, { includeEq2Field: true, includeFreightFee: true }),
    makeCtx(true),
  );
  const iss = compiled.dto.receipt?.issues?.[0];
  assert.equal(iss?.requirement, '湿区高压电机防护应 ≥IP54');
  assert.equal(iss?.response, '技术协议第2页标 IP23');
  assert.equal(iss?.impact, undefined);
  assert.equal(compiled.dto.receipt?.fields.length, 1);
  const terms = projectQuoteTerms(
    {
      deliveryTerms: compiled.dto.deliveryTerms ?? null,
      validUntil: compiled.dto.validUntil ?? null,
      taxMode: compiled.dto.taxMode ?? 'unknown',
      taxRate: compiled.dto.taxRate ?? null,
      currency: compiled.dto.currency ?? 'CNY',
      commercialTerms: compiled.dto.commercialTerms ?? {},
      commercialConditions: compiled.dto.commercialConditions ?? [],
      lines: [],
    },
    [],
  );
  assert.equal(terms.some((t) => t.label === '技术文件'), false);
  assert.doesNotThrow(() => verifyCoverage(compiled.dto));
  assert.doesNotThrow(() => checkReceipt(compiled.dto));
});

test('quote-compiler：即使附带技术协议，实报设备漏提参数且无待办也必须被 verifyCoverage 与 checkReceipt 硬拦截（整单摘录或普通整单待办均不可偷渡放行）', () => {
  const baseMissing = makeSimpleQuote(true, { includeEq2Field: false });
  const compiled = compileSimpleVerifiedQuote(baseMissing, makeCtx(true));
  assert.throws(() => verifyCoverage(compiled.dto), /第 2 行实际设备不可将「工况用途\/性能\/供货」全部填「不适用」/);
  assert.throws(() => checkReceipt(compiled.dto), /缺技术或供货摘录，且未登记对应技术待办/);

  // 即使附带了 lineNo=0 的整单技术摘录与普通整单技术待办，也绝不能替漏提参数的第 2 台设备蒙混过关
  const sneaky = makeSimpleQuote(true, { includeEq2Field: false });
  sneaky.fields = [
    {
      id: 'f_whole_env',
      lineNo: 0,
      group: 'line' as const,
      quoteSection: 'technical' as const,
      label: '整单工况说明',
      value: '海拔<500m，三相380V',
      pins: [{ documentId: DOC_T, page: 1 }],
    },
  ] as unknown as typeof sneaky.fields;
  sneaky.issues.push({
    issueKey: 'whole_perf_test',
    kind: 'clarify',
    scopeKind: 'supplier',
    title: '协议缺连续带料性能考核条款',
    requirement: '正式技术协议应明确带料性能考核办法',
    response: '协议全文未写性能考核办法',
    question: '请补充现场带料性能考核条款。',
    blocking: false,
    wholeOffer: true,
    quoteSection: 'technical',
    lineNos: [],
    itemCodes: [],
    pins: [{ documentId: DOC_T, page: 1 }],
  } as unknown as (typeof sneaky.issues)[number]);
  const sneakyCompiled = compileSimpleVerifiedQuote(sneaky, makeCtx(true));
  assert.throws(() => verifyCoverage(sneakyCompiled.dto), /第 2 行实际设备不可将「工况用途\/性能\/供货」全部填「不适用」/);
  assert.throws(() => checkReceipt(sneakyCompiled.dto), /缺技术或供货摘录，且未登记对应技术待办/);

  // 底层 checkReceipt 也必须硬拦缺少 response 或 requirement 的待办（不因绕过 compiler 而放空）
  const okCompiled = compileSimpleVerifiedQuote(makeSimpleQuote(true), makeCtx(true));
  const emptyRespDto = structuredClone(okCompiled.dto);
  delete (emptyRespDto.receipt!.issues![0] as Record<string, unknown>).response;
  assert.throws(() => checkReceipt(emptyRespDto), /issues\.0\.response/);
  const emptyReqDto = structuredClone(okCompiled.dto);
  delete (emptyReqDto.receipt!.issues![0] as Record<string, unknown>).requirement;
  assert.throws(() => checkReceipt(emptyReqDto), /issues\.0\.requirement/);
});

test('quote-compiler：无技术协议且无整单技术待办时仍被 verifyCoverage 严格拦截（保留 P1-02 底线）', () => {
  const compiled = compileSimpleVerifiedQuote(makeSimpleQuote(false), makeCtx(false));
  assert.equal(compiled.dto.receipt?.fields.length, 0);
  assert.throws(() => verifyCoverage(compiled.dto), /工况用途\/性能\/供货/);
});

test('receipt.ts：报错信息携带具体 issueKey 与 fieldId/documentId 定位后缀', () => {
  const compiled = compileSimpleVerifiedQuote(makeSimpleQuote(true), makeCtx(true));
  const badFieldDto = structuredClone(compiled.dto);
  badFieldDto.receipt!.issues![0].fieldId = 'ghost_field_42';
  assert.throws(() => checkReceipt(badFieldDto), /eq1_ip23.*ghost_field_42/);

  const badDocDto = structuredClone(compiled.dto);
  badDocDto.documentLinks = [{ documentId: DOC_Q, purposes: ['quote'] }, { documentId: DOC_T, purposes: ['other'] }];
  assert.throws(() => checkReceipt(badDocDto), new RegExp(DOC_T));
});

test('OperationReceiptsService.createPreview 默认有效期延长至 4 小时，responses.service 前置直指文件名报错', () => {
  const opsSrc = readFileSync(
    resolve(process.cwd(), 'server/modules/documents-auth/operation-receipts.service.ts'),
    'utf-8',
  );
  assert.match(opsSrc, /ttlSeconds:\s*params\.ttlSeconds\s*\?\?\s*14400/);

  const respSrc = readFileSync(
    resolve(process.cwd(), 'server/modules/responses/responses.service.ts'),
    'utf-8',
  );
  assert.match(respSrc, /尚未上传分页 PDF 预览（review_preview）/);
  assert.match(respSrc, /未开启含价保护（containsPrice=true）/);
  assert.match(respSrc, /归属供应商与当前询价厂家不匹配/);
});

test('quote-compiler：issues[].requirement 与 response 均必填且拦截对外提问话术，内部 guidance 禁止写“请贵司”', () => {
  const missingReq = makeSimpleQuote(true);
  delete (missingReq.issues[0] as Record<string, unknown>).requirement;
  assert.throws(() => compileSimpleVerifiedQuote(missingReq, makeCtx(true)));

  const missingResp = makeSimpleQuote(true);
  delete (missingResp.issues[0] as Record<string, unknown>).response;
  assert.throws(() => compileSimpleVerifiedQuote(missingResp, makeCtx(true)));

  const withBadResp = makeSimpleQuote(true);
  withBadResp.issues[0] = {
    ...withBadResp.issues[0],
    response: '请贵司确认升级 IP55 价差。',
  };
  assert.throws(() => compileSimpleVerifiedQuote(withBadResp, makeCtx(true)), /eq1_ip23.*response/);

  const withPrefixResp = makeSimpleQuote(true);
  withPrefixResp.issues[0] = {
    ...withPrefixResp.issues[0],
    response: '请确认型号及交期。',
  };
  assert.throws(() => compileSimpleVerifiedQuote(withPrefixResp, makeCtx(true)), /eq1_ip23.*response/);

  const withBadGuidance = makeSimpleQuote(true);
  withBadGuidance.issues[0] = {
    ...withBadGuidance.issues[0],
    guidance: '请贵司补齐电机参数',
  } as (typeof withBadGuidance.issues)[number];
  assert.throws(() => compileSimpleVerifiedQuote(withBadGuidance, makeCtx(true)), /eq1_ip23.*guidance/);

  const withFactResp = makeSimpleQuote(true);
  withFactResp.issues[0] = {
    ...withFactResp.issues[0],
    response: '协议第3页标 IP23',
    guidance: '要求厂家核实升级差价',
  } as (typeof withFactResp.issues)[number];
  const compiled = compileSimpleVerifiedQuote(withFactResp, makeCtx(true));
  assert.equal(compiled.dto.receipt?.issues?.[0]?.response, '协议第3页标 IP23');
});

test('sourcing-validation：edit_task 支持结构化更新 title/requirement/response/impact(置空删除)/lineIds/pins 且拦截问句串台', () => {
  const valid = validateReviewCommandInput({
    action: 'edit_task',
    invitationId: INV_ID,
    versionId: '',
    lineId: '',
    taskId: ITEM_1,
    expectedLockVersion: 1,
    expectedTaskLockVersion: 2,
    idempotencyKey: 'edit-struct-1',
    title: 'M2 电机防护不达标',
    requirement: '湿区高压电机防护应 ≥IP54',
    response: '协议第3页标 IP23',
    impact: null,
    question: '请确认 M2 主电机升级至 IP54/IP55 的型号及价差。',
    lineIds: [ITEM_1, ITEM_2],
    pins: [{ documentId: DOC_T, page: 3 }],
    blocking: true,
  });
  assert.equal(valid.action, 'edit_task');
  if (valid.action === 'edit_task') {
    assert.equal(valid.title, 'M2 电机防护不达标');
    assert.equal(valid.requirement, '湿区高压电机防护应 ≥IP54');
    assert.equal(valid.impact, null);
    assert.deepEqual(valid.lineIds, [ITEM_1, ITEM_2]);
  }

  assert.throws(
    () =>
      validateReviewCommandInput({
        action: 'edit_task',
        invitationId: INV_ID,
        versionId: '',
        lineId: '',
        taskId: ITEM_1,
        expectedLockVersion: 1,
        expectedTaskLockVersion: 2,
        idempotencyKey: 'edit-struct-bad',
        response: '请贵司确认升级价差。',
        question: '请贵司确认升级价差。',
      }),
    /厂家原报情况只能填写原件事实简述/,
  );
});
