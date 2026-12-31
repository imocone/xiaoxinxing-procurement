import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { attachEvidence, type VersionEvidence } from '@server/domain/quote-integrity';
import type { QuoteLineDto } from '@shared/contracts/responses';

const mig0061 = fs.readFileSync(
  path.resolve(process.cwd(), 'database/migrations/0061_phase1_security_list_change_and_no_price.sql'),
  'utf8',
);

const body = (name: string): string => {
  const start = mig0061.indexOf(`CREATE OR REPLACE FUNCTION ${name}(`);
  assert.ok(start >= 0, `0061 缺少函数 ${name}`);
  const next = mig0061.indexOf('CREATE OR REPLACE FUNCTION ', start + 10);
  return next > 0 ? mig0061.slice(start, next) : mig0061.slice(start);
};

test('0061 无 DO 匿名块且安全隔离全部 8 处读模型与跨项目存储校验', () => {
  assert.doesNotMatch(mig0061, /\bDO\s+\$\$/i);

  const claimGuard = body('v2_check_storage_path_claimable');
  assert.match(claimGuard, /SECURITY DEFINER/);
  assert.match(claimGuard, /d\.project_id IS DISTINCT FROM p_project_id/);
  assert.match(claimGuard, /d\.contains_price = true/);

  const visFn = body('v2_clarification_visible_to_viewer');
  assert.match(visFn, /quoteSection.*<>.*'commercial'/);

  const stripFn = body('v2_internal_strip_review_context_prices');
  assert.match(stripFn, /h\.val->'pins'/);
  assert.match(stripFn, /hpd\.contains_price = false/);

  for (const fn of [
    'v2_qry_proposals_bundle',
    'v2_qry_version_evidence',
    'v2_qry_invitation_workspace',
    'v2_qry_workbench_tree',
    'v2_qry_overview_bundle',
    'v2_qry_follow',
    'v2_qry_review_tasks',
    'v2_qry_clarifications_bundle',
  ]) {
    assert.match(body(fn), /v2_clarification_visible_to_viewer\(/, `${fn} 必须使用统一无价澄清过滤`);
  }

  assert.match(body('v2_qry_review_tasks'), /v2_internal_strip_review_context_prices\(/);
  assert.match(body('v2_qry_version_evidence'), /'integrityHold'/);
  assert.match(body('v2_qry_overview_bundle'), /'packageOffers'/);
  assert.match(body('v2_qry_workbench_tree'), /'locks'/);
  assert.match(body('v2_qry_workbench_tree'), /'holds'/);
  assert.match(body('v2_qry_workbench_tree'), /'listImpacts'/);
});

test('0061 清单变更仅认实报设备，修复停用项/合并发函/撤回死锁/旧轮淘汰与并入澄清隔离', () => {
  const lc = body('v2_internal_list_change_rows');
  assert.doesNotMatch(lc, /NULL::uuid/i, '不得再为未报设备生成 version_id=NULL 幽灵变更行');
  assert.match(lc, /NOT v2_has_newer_issued_round\(inv\.id\)/);
  assert.match(lc, /inv\.status NOT IN \('closed', 'declined'\)/);
  assert.match(lc, /participation_status, 'active'\) <> 'excluded'/);
  assert.match(lc, /es\.stage, 'invited'\) <> 'eliminated'/);
  assert.match(lc, /pi\.status = 'inactive'[\s\S]*?c\.event_type = 'scope_change'[\s\S]*?cur_si\.id IS NULL/);
  assert.match(lc, /c\.event_type IN \('clarification_out', 'scope_change'\)/);
  assert.match(lc, /GREATEST\(rev\._created_at, pi\._updated_at\)/);
  assert.match(lc, /NOT LIKE '已撤回%'/);
  assert.match(lc, /NOT LIKE '手动结束%'/);
  assert.match(lc, /<> 'mistake'/);
  assert.doesNotMatch(lc, /coalesce\(c\.occurred_at,c\._created_at\)>=rev\._created_at/);

  const agr = body('v2_cmd_agreement_review');
  assert.match(agr, /v2_clarification_is_active_version\(pid, iid, c\.id, c\.review_context\)/);
  assert.match(agr, /ELSIF cardinality\(ctx_item_ids\) > 0 THEN/);
});

test('attachEvidence 在无价视角（origins 脱敏为空）下仍保留合报/配套结构与挂起拦截', () => {
  const lines: QuoteLineDto[] = [
    {
      id: 'line-1',
      proposalVersionId: 'ver-1',
      lineNo: 1,
      responseType: 'offered',
      pricingRole: 'bundle_total',
      bundleBreakable: false,
      includedInQuoteLineId: null,
      supplierItemName: '浮选机组',
      supplierSpecText: 'KYF-16',
      quantityRaw: '2 台',
      quantityNum: '2',
      unit: '台',
      unitPriceDecimal: null,
      supplierLineTotalMinor: null,
      computedLineTotalMinor: null,
      sourceDocumentId: null,
      sourcePageRef: null,
      techNote: null,
      supplierRequirements: null,
      deviationNote: null,
      conditionNote: null,
      deviationLevel: 'normal',
      feeBindingMode: 'auto',
      requiredWithQuoteLineId: null,
      itemLinks: [],
    },
  ];

  const noPriceProof: VersionEvidence = {
    verified: false,
    integrityHold: '历史录入未核完整原表，暂停比价和锁定',
    origins: undefined,
    placement: {
      '1': {
        groupCodes: ['EQ-1', 'EQ-2'],
        groupItemIds: ['item-1', 'item-2'],
        partKind: 'split',
      },
    },
    issues: [{ whole: false, level: 'major_deviation', lineIds: ['line-1'] }],
  };

  const holdMsg = attachEvidence(lines, noPriceProof);
  assert.equal(holdMsg, '历史录入未核完整原表，暂停比价和锁定');
  assert.deepEqual(lines[0].groupCodes, ['EQ-1', 'EQ-2']);
  assert.deepEqual(lines[0].groupItemIds, ['item-1', 'item-2']);
  assert.equal(lines[0].partKind, 'split');
  assert.equal(lines[0].ownIssueLevel, 'major_deviation');
});

test('DocumentsService 与 ProjectMembersService 具备跨项目路径校验及平台管理员同步摘除守卫', () => {
  const docsSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'server/modules/documents-auth/documents.service.ts'),
    'utf8',
  );
  assert.match(docsSrc, /firstSeg === '_staging'/);
  assert.match(docsSrc, /firstSeg === 'procurement'/);
  assert.match(docsSrc, /v2_check_storage_path_claimable\(/);

  const membersSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'server/modules/documents-auth/project-members.service.ts'),
    'utf8',
  );
  assert.match(membersSrc, /wasPlatformAdmin/);
  assert.match(membersSrc, /prev\?\.role === 'owner' && accessLevel !== 'operator'/);
  assert.match(membersSrc, /wasAdmin && this\.canSyncPlatformRole/);

  const sourcingSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'server/modules/sourcing/sourcing.service.ts'),
    'utf8',
  );
  assert.doesNotMatch(sourcingSrc, /FROM purchase_awards|FROM agreement_reviews|FROM quote_lines/i);
  assert.match(sourcingSrc, /v2_qry_existing_field_labels\(/);
});
