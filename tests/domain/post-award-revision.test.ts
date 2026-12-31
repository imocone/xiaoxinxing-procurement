import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { validateListChangeInput } from '@server/domain/sourcing-validation';
import { analyzeListImpact } from '@shared/list-change-diff';
import { ClarificationActionInput, handleClarificationAction } from '@server/mcp/handlers/writes.handler';
import { z } from 'zod';

const version = '11111111-1111-4111-8111-111111111111';
const item = '22222222-2222-4222-8222-222222222222';
const revision = '33333333-3333-4333-8333-333333333333';
const command = { proposalVersionId: version, idempotencyKey: 'ack-1' };

test('认可和撤销必须明列设备，旧版非空 itemIds 兼容，拒绝漏项、重项和混用', () => {
  for (const invalid of [
    {}, { items: [] }, { itemIds: [] }, { itemIds: [item, item] },
    { items: [{ projectItemId: item }], itemIds: [item] },
    { items: [{ projectItemId: item, expectedRevisionId: 'outdated' }] },
    { items: [{ projectItemId: item }], idempotencyKey: '   ' },
    { items: [{ projectItemId: item }], expectedLockVersion: 0 },
  ]) assert.throws(() => validateListChangeInput({ ...command, ...invalid }));
  assert.deepEqual(validateListChangeInput({ ...command, itemIds: [item] }).items, [{ projectItemId: item }]);
  for (const expectedRevisionId of [revision, 'inactive_acknowledged']) {
    const dto = { ...command, items: [{ projectItemId: item, expectedRevisionId }], expectedLockVersion: 3, note: '原报适用' };
    assert.deepEqual(validateListChangeInput(dto), dto);
  }
});

test('MCP 从工具入参到澄清命令保留逐项范围，忽略旧全量同步开关', async () => {
  const scopeUpdates = [{ projectItemId: item, itemRequirementRevisionId: revision, inquiryQuantity: '3 台' }];
  const input = z.object(ClarificationActionInput).parse({
    projectId: version, invitationId: item, action: 'send', expectedLockVersion: 1, channel: 'wechat',
    summary: '改一台', idempotencyKey: 'send-1', issues: [], scopeUpdates, syncActiveListScope: true,
  });
  let called = false;
  await handleClarificationAction({
    letterCommand: async (_project, _actor, payload) => {
      called = true;
      assert.deepEqual(payload.scopeUpdates, scopeUpdates);
      assert.equal('syncActiveListScope' in payload, false);
      return { id: revision };
    },
  }, input, { user: { userId: 'buyer', userName: '采购员', env: 'preview' } });
  assert.equal(called, true);
});

test('带 section 的功率正常识别，同名参数按栏目和出现次序独立比较', () => {
  const oldSpecs = [
    { section: '参数', name: '单机功率', value: '7.5', sourceType: 'design_institute' },
    { section: '工况', name: '压力', value: '1', sourceType: 'design_institute' },
    { section: '参数', name: '压力', value: '2', sourceType: 'design_institute' },
    { section: '参数', name: '压力', value: '3', sourceType: 'design_institute' },
  ] as const;
  const result = analyzeListImpact({
    projectItemId: item, itemCode: 'P1', name: '泵', changeType: 'modified',
    quotedRevisionId: 'old', currentRevisionId: revision, quotedRevisionNo: 1, currentRevisionNo: 2,
    oldModelSpec: null, newModelSpec: null, oldQuantity: '10 台', newQuantity: '10 台',
    oldInquiryQuantity: '3 台', newInquiryQuantity: '4 台', changeSummary: '更新',
    oldSpecs: [...oldSpecs],
    newSpecs: [{ ...oldSpecs[0], value: '11' }, oldSpecs[1], oldSpecs[2], { ...oldSpecs[3], value: '4' }],
  });
  assert.equal(result.powerChanged, true);
  assert.equal(result.newPower, '11 kW');
  assert.equal(result.qtyChanged, true);
  assert.deepEqual(result.changedSpecRows.map((row) => row.label), ['参数 · 压力（2）']);
  assert.deepEqual(result.unchangedSpecRows.map((row) => row.label), ['工况 · 压力', '参数 · 压力']);
});

// 迁移源码契约，真实触发器和事务回滚仍由独立的 dev PostgreSQL 验收。
const sql = readFileSync('database/migrations/0059_list_change_and_post_award_revision.sql', 'utf8');
function body(name: string) {
  const start = sql.indexOf('CREATE OR REPLACE FUNCTION ' + name + '(');
  assert.notEqual(start, -1, name);
  return sql.slice(start, sql.indexOf('$$;', start));
}

test('0059 禁用隐式扩围，合并发函复用单厂继承，撤销检查快照和后续引用', () => {
  const compile = readFileSync('server/modules/responses/responses.service.ts', 'utf8').split('async compileSimpleQuoteForMcp(')[1].split('\n  async ')[0];
  assert.doesNotMatch(compile, /v2_(?:internal_sync|cmd_)|\b(?:UPDATE|INSERT|DELETE)\b|dryRun/);
  assert.doesNotMatch(sql, /\bDO\s+\$\$|DROP TABLE|(?:PERFORM|SELECT|:=)\s+v2_internal_sync_invitation_scope_to_active_list/i);
  const action = body('v2_cmd_clarification_action');
  assert.doesNotMatch(action + body('v2_cmd_record_correspondence'), /syncActiveListScope|should_sync_scope/);
  assert.match(action, /si\.correspondence_id=inv\.current_scope_correspondence_id/);
  assert.match(action, /v2_cmd_confirm_scope_change\(jsonb_build_object/);
  assert.match(action, /based_on_scope_correspondence_id=rid/);
  assert.match(action, /SET current_scope_correspondence_id=src.prev_scope_correspondence_id/);
  assert.match(body('v2_cmd_confirm_scope_change'), /ELSE inquiry_quantity/);
});

test('0059 定标历史禁止原地写入，允许新增版本和受控认可，不以范围指针作整单否决', () => {
  const guard = body('v2_guard_locked_exchange');
  assert.match(guard, /NEW\.supplier_version_no>1/);
  assert.match(guard, /OLD\._created_at<=a\.decided_at/);
  assert.match(guard, /v2\.list_change_receipt/);
  assert.match(guard, /LOCK_CONFLICT: 该询价已锁定，请先解锁/);
  assert.match(sql, /guard_locked BEFORE INSERT OR UPDATE OR DELETE ON correspondence/);
  assert.doesNotMatch(body('v2_check_invitation_writable'), /NOT v2_is_inquiry_locked/);
  assert.match(body('v2_check_publication_documents'), /'carried'.*prev.id::text.*tech_agreement/);
  assert.doesNotMatch(body('v2_cmd_awards'), /inv.current_scope_correspondence_id\s*=\s*pv.based_on_scope_correspondence_id/);
  for (const fn of ['v2_cmd_awards', 'v2_cmd_verified_awards']) assert.match(body(fn), /v2_item_awardable/);
  assert.match(body('v2_cmd_awards'), /requires_full_proposal/);
  assert.match(body('v2_cmd_awards'), /groupItemIds/);
  assert.match(body('v2_cmd_awards'), /jsonb_array_elements\(result\) chosen/);
  assert.match(body('v2_cmd_publish_receipt'), /old\._created_at<=a\.decided_at/);
  assert.match(body('v2_cmd_publish_receipt'), /'previousIssueId', old\.id/);
});

test('0059 认可校验有效供货、修订及定标引用，角标与比价复用分版、分厂投影', () => {
  const write = body('v2_internal_change_acceptance');
  assert.match(write, /v2_version_supply_items\(pid,vid\)/);
  const supply = body('v2_version_supply_items');
  assert.match(supply, /l\.response_type='offered'/);
  assert.match(supply, /groupItemIds/);
  assert.match(supply, /'supply_primary','supply_included'/);
  assert.match(write, /expectedRevisionId' IS DISTINCT FROM target/);
  assert.match(write, /e->>'revisionId'=prior/);
  assert.match(write, /'fromRevisionId'.*'targetRevisionId'/);
  assert.match(body('v2_item_award_totals'), /sum\(\(e->>'qty'\)::numeric\).*array_agg\(DISTINCT a.supplier_id\)/);
  assert.match(body('v2_internal_list_change_rows'), /a.total>=rev.quantity_num AND NOT \(i.supplier_id=ANY\(a.suppliers\)\)/);
  assert.match(body('v2_internal_list_change_rows'), /delivery_status='notified'/);
  for (const fn of ['v2_qry_list_change_counts', 'v2_qry_evaluation_bundle', 'v2_qry_list_change_impacts']) {
    assert.match(body(fn), /v2_internal_list_change_rows/);
  }
  assert.doesNotMatch(body('v2_qry_list_change_counts'), /amount|minor|price|note|actor/i);
  for (const fn of ['v2_qry_workbench_tree', 'v2_qry_overview_bundle', 'v2_qry_follow']) {
    assert.match(body(fn), /listChangeRequote' IS DISTINCT FROM 'true'/);
  }
});
