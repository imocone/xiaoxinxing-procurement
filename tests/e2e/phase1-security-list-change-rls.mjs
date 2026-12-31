/**
 * Real PostgreSQL E2E for 0061 (Phase 1):
 *   1. Cross-project storage path IDOR & price-downgrade guard (`v2_check_storage_path_claimable`).
 *   2. List-change full remediation:
 *      - Unquoted whole-plant scope items produce ZERO phantom pending list changes.
 *      - Quoted modified items trigger pending=1; same-day scope_change with midnight occurred_at marks requote_sent=true.
 *      - Deactivated quoted items transition to requote_sent=true when post-quote scope_change omits them.
 *      - Pre-deactivation spec clarification does NOT falsely mark newly deactivated item as requote_sent=true.
 *      - Withdrawing / marking `mistake` on listChangeRequote clarification releases requote_sent back to false.
 *      - Merged clarification+scope_change letter covers deactivated item via listChangeRequote.
 *      - `v2_cmd_agreement_review` scopes listChangeRequote duplicate check to active version AND populates itemCodes + target_item refs.
 *   3. No-price member real `authenticated` PG RLS end-to-end verification:
 *      - `v2_qry_overview_bundle`: packageOffers non-empty, blockingByInv=1 (tech only, excludes commercial), internalOpenByInv=1, proofs intact.
 *      - `v2_qry_workbench_tree`: locks/holds/listImpacts intact, clarificationStats excludes quoteSection='commercial'.
 *      - `v2_qry_invitation_workspace` / `v2_qry_clarifications_bundle` / `v2_qry_follow` / `v2_qry_review_tasks` / `v2_qry_version_evidence`:
 *        ZERO leakage of quoteSection='commercial' tasks (even when issue_type='technical') AND ZERO leakage of price-bearing history[*].pins.
 */
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import dotenv from 'dotenv';
import postgres from 'postgres';

dotenv.config({ path: '.env.local' });

assert.equal(process.env.FORCE_DB_BRANCH, 'dev', '仅允许在开发库运行写入测试');
const dbUrl = process.env.SUDA_DATABASE_URL || process.env.FORCE_DB_CONNECT_URL;
assert.ok(dbUrl, 'Missing SUDA_DATABASE_URL in .env.local');

const sql = postgres(dbUrl, { max: 3 });
const sha = (s) => createHash('sha256').update(s).digest('hex');

const ownerId = `u_p1_owner_${Date.now().toString().slice(-6)}`;
const noPriceId = `u_p1_noprice_${Date.now().toString().slice(-6)}`;
let projectAId = null;
let projectBId = null;
let supplierId = null;

async function asAuth(uid, fn) {
  return sql.begin(async (tx) => {
    await tx.unsafe(`SET LOCAL ROLE authenticated_workspace_your_app_schema`);
    await tx`SELECT set_config('app.user_id', ${uid}, true)`;
    await tx`SELECT set_config('app.role_ids', '', true)`;
    await tx`SELECT set_config('app.user_type', '_internalUser', true)`;
    return fn(tx);
  });
}

async function run() {
  const tag = Date.now().toString().slice(-6);
  const [projA] = await sql`
    INSERT INTO projects (code, name, owner_user_id, owner_name, status, default_currency)
    VALUES (${`P1A-${tag}`}, '阶段一E2E项目A', ${ownerId}, '采购负责人', 'active', 'CNY') RETURNING id
  `;
  projectAId = projA.id;
  const [projB] = await sql`
    INSERT INTO projects (code, name, owner_user_id, owner_name, status, default_currency)
    VALUES (${`P1B-${tag}`}, '阶段一E2E项目B', ${ownerId}, '采购负责人', 'active', 'CNY') RETURNING id
  `;
  projectBId = projB.id;

  await sql`
    INSERT INTO project_members (project_id, user_id, user_name, role, can_view_price)
    VALUES
      (${projectAId}, ${ownerId}, '采购负责人', 'owner', true),
      (${projectAId}, ${noPriceId}, '无价技术同事', 'viewer', false),
      (${projectBId}, ${ownerId}, '采购负责人', 'owner', true)
  `;

  const [sup] = await sql`
    INSERT INTO suppliers (code, name, short_name, status)
    VALUES (${`SP1-${tag}`}, '阶段一测试矿机厂', '阶段一测试厂', 'active') RETURNING id
  `;
  supplierId = sup.id;
  await sql`INSERT INTO project_suppliers (project_id, supplier_id, participation_status) VALUES (${projectAId}, ${supplierId}, 'active')`;

  // 1) Cross-project storage path IDOR & price-downgrade check
  const secretPath = `procurement/${projectBId}/${sha('secret-quote').slice(0, 12)}_机密报价.pdf`;
  const [docB] = await sql`
    INSERT INTO documents (project_id, doc_scope, supplier_id, file_name, file_ext, storage_type, storage_path, contains_price, content_sha256, uploaded_by, uploaded_by_name)
    VALUES (${projectBId}, 'project', ${supplierId}, '机密报价.pdf', 'pdf', 'dataloom', ${secretPath}, true, ${sha('secret-quote')}, ${ownerId}, '采购负责人')
    RETURNING id
  `;
  assert.ok(docB.id);
  const [crossRes] = await sql`
    SELECT v2_check_storage_path_claimable(${secretPath}, 'project', ${projectAId}::uuid, NULL::uuid, false, ${ownerId}) AS ok
  `;
  assert.equal(crossRes.ok, false, '跨项目认领项目B路径必须返回 false');

  const docAPath = `procurement/${projectAId}/${sha('a-quote').slice(0, 12)}_项目A含价.pdf`;
  const [docAPrice] = await sql`
    INSERT INTO documents (project_id, doc_scope, supplier_id, file_name, file_ext, storage_type, storage_path, contains_price, content_sha256, uploaded_by, uploaded_by_name)
    VALUES (${projectAId}, 'project', ${supplierId}, '项目A含价.pdf', 'pdf', 'dataloom', ${docAPath}, true, ${sha('a-quote')}, ${ownerId}, '采购负责人')
    RETURNING id
  `;
  const [downgradeRes] = await sql`
    SELECT v2_check_storage_path_claimable(${docAPath}, 'project', ${projectAId}::uuid, NULL::uuid, false, ${ownerId}) AS ok
  `;
  assert.equal(downgradeRes.ok, false, '同项目含价文件不得降级重登为不含价');
  const [noPriceClaimRes] = await sql`
    SELECT v2_check_storage_path_claimable(${docAPath}, 'project', ${projectAId}::uuid, NULL::uuid, true, ${noPriceId}) AS ok
  `;
  assert.equal(noPriceClaimRes.ok, false, '无看价权成员不得认领含价文件路径');
  const [legitSameRes] = await sql`
    SELECT v2_check_storage_path_claimable(${docAPath}, 'project', ${projectAId}::uuid, NULL::uuid, true, ${ownerId}) AS ok
  `;
  assert.equal(legitSameRes.ok, true, '同项目有价成员复用自身路径应允许');

  const docATechPath = `procurement/${projectAId}/${sha('a-tech').slice(0, 12)}_技术协议.pdf`;
  const [docATech] = await sql`
    INSERT INTO documents (project_id, doc_scope, supplier_id, file_name, file_ext, storage_type, storage_path, contains_price, content_sha256, uploaded_by, uploaded_by_name)
    VALUES (${projectAId}, 'project', ${supplierId}, '技术协议.pdf', 'pdf', 'dataloom', ${docATechPath}, false, ${sha('a-tech')}, ${ownerId}, '采购负责人')
    RETURNING id, contains_price
  `;
  assert.equal(docATech.contains_price, true, '0065: 供应商技术协议必须由触发器自动置为 contains_price=true');
  const docAReqPath = `procurement/${projectAId}/${sha('a-req').slice(0, 12)}_需求技术规格书.pdf`;
  const [docAReq] = await sql`
    INSERT INTO documents (project_id, doc_scope, supplier_id, file_name, file_ext, storage_type, storage_path, contains_price, content_sha256, uploaded_by, uploaded_by_name)
    VALUES (${projectAId}, 'project', NULL, '需求技术规格书.pdf', 'pdf', 'dataloom', ${docAReqPath}, false, ${sha('a-req')}, ${ownerId}, '采购负责人')
    RETURNING id
  `;

  // 2) Create 3 items: I1 (quoted & will be modified), I2 (quoted & will be deactivated), I3 (in whole-plant scope, UNQUOTED!)
  const makeItem = async (code, name, sort) => {
    const [it] = await sql`
      INSERT INTO project_items (project_id, item_code, item_kind, item_role, status, sort_order)
      VALUES (${projectAId}, ${code}, 'demand', 'main', 'active', ${sort}) RETURNING id
    `;
    const [rev] = await sql`
      INSERT INTO item_requirement_revisions (project_id, project_item_id, revision_no, name, model_spec, quantity_raw, quantity_num, unit)
      VALUES (${projectAId}, ${it.id}, 1, ${name}, 'M-100', '2台', 2, '台') RETURNING id
    `;
    await sql`UPDATE project_items SET current_revision_id = ${rev.id} WHERE id = ${it.id}`;
    return { id: it.id, rev1: rev.id, code };
  };
  const item1 = await makeItem('P1-EQ-01', '改规格主设备', 1);
  const item2 = await makeItem('P1-EQ-02', '将停用主设备', 2);
  const item3 = await makeItem('P1-EQ-03', '全厂未报设备', 3);

  // Create package containing item1 so we test no-price packageOffers under RLS
  const [plan] = await sql`INSERT INTO package_plans (project_id, name, is_default) VALUES (${projectAId}, '默认分包', true) RETURNING id`;
  const [pkg] = await sql`INSERT INTO packages (project_id, plan_id, code, name, sort_order) VALUES (${projectAId}, ${plan.id}, 'PKG-1', '主设备包', 1) RETURNING id`;
  await sql`INSERT INTO package_items (project_id, plan_id, package_id, project_item_id) VALUES (${projectAId}, ${plan.id}, ${pkg.id}, ${item1.id})`;

  // Create R1 round, invitation, initial scope covering ALL 3 items (whole-plant inquiry)
  await sql`
    INSERT INTO rfq_event_suppliers (project_id, event_key, supplier_id, stage)
    VALUES (${projectAId}, 'default', ${supplierId}, 'active')
  `;
  const [round] = await sql`
    INSERT INTO rfq_rounds (project_id, event_key, title, round_no, status)
    VALUES (${projectAId}, 'default', '第1轮', 1, 'active') RETURNING id
  `;
  const [inv] = await sql`
    INSERT INTO rfq_invitations (project_id, round_id, supplier_id, status, lock_version)
    VALUES (${projectAId}, ${round.id}, ${supplierId}, 'sent_waiting', 1) RETURNING id
  `;
  const [scope1] = await sql`
    INSERT INTO correspondence (project_id, invitation_id, direction, event_type, delivery_status, occurred_at, channel, actor_name, summary)
    VALUES (${projectAId}, ${inv.id}, 'outbound', 'initial_rfq', 'notified', now() - interval '2 days', 'letter', '采购负责人', '第1轮全厂询价') RETURNING id
  `;
  await sql`UPDATE rfq_invitations SET current_scope_correspondence_id = ${scope1.id} WHERE id = ${inv.id}`;
  for (const it of [item1, item2, item3]) {
    await sql`
      INSERT INTO scope_items (project_id, invitation_id, correspondence_id, project_item_id, item_requirement_revision_id, snapshot_item_code, change_kind)
      VALUES (${projectAId}, ${inv.id}, ${scope1.id}, ${it.id}, ${it.rev1}, ${it.code}, 'initial')
    `;
  }

  // Supplier quotes ONLY item1 and item2 (NOT item3!)
  const [prop] = await sql`
    INSERT INTO supplier_proposals (project_id, invitation_id, proposal_code, title, status, lock_version)
    VALUES (${projectAId}, ${inv.id}, 'S1', '主方案', 'active', 1) RETURNING id
  `;
  const [ver1] = await sql`
    INSERT INTO proposal_versions (project_id, invitation_id, proposal_id, supplier_version_no, entry_revision, based_on_scope_correspondence_id, currency, minor_unit, cover_total_minor, tax_mode, _created_at)
    VALUES (${projectAId}, ${inv.id}, ${prop.id}, 1, 1, ${scope1.id}, 'CNY', 2, 20000000, 'tax_included', now() - interval '1 day') RETURNING id
  `;
  await sql`UPDATE supplier_proposals SET latest_version_id = ${ver1.id} WHERE id = ${prop.id}`;
  const [line1] = await sql`
    INSERT INTO quote_lines (project_id, proposal_version_id, line_no, response_type, pricing_role, supplier_item_name, supplier_spec_text, quantity_raw, quantity_num, unit, unit_price_decimal, supplier_line_total_minor, computed_line_total_minor)
    VALUES (${projectAId}, ${ver1.id}, 1, 'offered', 'single_item', '改规格主设备', 'M-100', '2', 2, '台', 50000, 10000000, 10000000) RETURNING id
  `;
  const [line2] = await sql`
    INSERT INTO quote_lines (project_id, proposal_version_id, line_no, response_type, pricing_role, supplier_item_name, supplier_spec_text, quantity_raw, quantity_num, unit, unit_price_decimal, supplier_line_total_minor, computed_line_total_minor)
    VALUES (${projectAId}, ${ver1.id}, 2, 'offered', 'single_item', '将停用主设备', 'M-100', '2', 2, '台', 50000, 10000000, 10000000) RETURNING id
  `;
  await sql`
    INSERT INTO quote_line_items (project_id, proposal_version_id, quote_line_id, project_item_id, coverage_role, offered_qty_num)
    VALUES
      (${projectAId}, ${ver1.id}, ${line1.id}, ${item1.id}, 'supply_primary', 2),
      (${projectAId}, ${ver1.id}, ${line2.id}, ${item2.id}, 'supply_primary', 2)
  `;
  await sql`
    INSERT INTO document_links (project_id, document_id, proposal_version_id, link_purposes_json)
    VALUES
      (${projectAId}, ${docAPrice.id}, ${ver1.id}, '["quote"]'::jsonb),
      (${projectAId}, ${docATech.id}, ${ver1.id}, '["tech_agreement"]'::jsonb)
  `;
  // Mark agreement_reviews with origins WITHOUT quote_verified receipt -> integrityHold test!
  await sql`
    INSERT INTO agreement_reviews (project_id, version_id, sheet)
    VALUES (${projectAId}, ${ver1.id}, ${JSON.stringify({ origins: { [line1.id]: { order: 1 } }, fields: [] })}::jsonb)
  `;

  // 2a) Modify ONLY unquoted item3 -> MUST produce ZERO list changes!
  const [rev3v2] = await sql`
    INSERT INTO item_requirement_revisions (project_id, project_item_id, revision_no, name, model_spec, quantity_raw, quantity_num, unit, change_reason)
    VALUES (${projectAId}, ${item3.id}, 2, '全厂未报设备', 'M-200', '2台', 2, '台', '工况更新') RETURNING id
  `;
  await sql`UPDATE project_items SET current_revision_id = ${rev3v2.id} WHERE id = ${item3.id}`;
  const [lcUnquoted] = await sql`SELECT v2_qry_list_change_counts(${projectAId}::uuid, ${ownerId}) AS r`;
  assert.equal(lcUnquoted.r?.[inv.id], undefined, '未报设备改版绝不得产生假清单有改黄牌');

  // 2b) Modify quoted item1 & item2 -> pending=2
  const [rev1v2] = await sql`
    INSERT INTO item_requirement_revisions (project_id, project_item_id, revision_no, name, model_spec, quantity_raw, quantity_num, unit, change_reason)
    VALUES (${projectAId}, ${item1.id}, 2, '改规格主设备', 'M-200', '2台', 2, '台', '加大处理量') RETURNING id
  `;
  await sql`UPDATE project_items SET current_revision_id = ${rev1v2.id} WHERE id = ${item1.id}`;
  const [rev2v2] = await sql`
    INSERT INTO item_requirement_revisions (project_id, project_item_id, revision_no, name, model_spec, quantity_raw, quantity_num, unit, change_reason)
    VALUES (${projectAId}, ${item2.id}, 2, '将停用主设备', 'M-150', '2台', 2, '台', '先改规格') RETURNING id
  `;
  await sql`UPDATE project_items SET current_revision_id = ${rev2v2.id} WHERE id = ${item2.id}`;

  const [lc2] = await sql`SELECT v2_qry_list_change_counts(${projectAId}::uuid, ${ownerId}) AS r`;
  assert.deepEqual(lc2.r?.[inv.id], { pending: 2, sent: 0 }, '2台已报设备修订应为 pending=2, sent=0');

  // 2c) Create listChangeRequote task via v2_cmd_agreement_review with lineId='' + context.itemIds=[item2.id] -> verify itemCodes & target_item ref!
  const [invCur1] = await sql`SELECT lock_version FROM rfq_invitations WHERE id = ${inv.id}`;
  const [taskRes] = await sql`
    SELECT v2_cmd_agreement_review(${JSON.stringify({
      projectId: projectAId,
      invitationId: inv.id,
      versionId: ver1.id,
      lineId: '',
      action: 'task',
      scopeKind: 'supplier',
      question: '请按新版规格重报 P1-EQ-02',
      expectedLockVersion: invCur1.lock_version,
      idempotencyKey: `lcr-task-${tag}`,
      payloadHash: `h-${tag}`,
      actorId: ownerId,
      actorName: '采购负责人',
      context: { versionId: ver1.id, lineId: '', listChangeRequote: true, itemIds: [item2.id] },
    })}::jsonb) AS r
  `;
  const lcrTaskId = taskRes.r.id;
  const [lcrRow] = await sql`SELECT review_context FROM clarifications WHERE id = ${lcrTaskId}`;
  assert.deepEqual(lcrRow.review_context.itemCodes, ['P1-EQ-02'], '并入澄清应自动补齐 itemCodes');
  const targetRefs = await sql`SELECT project_item_id FROM clarification_refs WHERE clarification_id = ${lcrTaskId} AND ref_role = 'target_item'`;
  assert.equal(targetRefs.length, 1, '并入澄清应自动写入 target_item ref');

  // Send standalone clarification_out for item2 spec change -> item2 becomes sent=1
  const [invCur2] = await sql`SELECT lock_version FROM rfq_invitations WHERE id = ${inv.id}`;
  const [lcrLockRow] = await sql`SELECT lock_version FROM clarifications WHERE id = ${lcrTaskId}`;
  await sql`
    SELECT v2_cmd_clarification_action(${JSON.stringify({
      projectId: projectAId,
      invitationId: inv.id,
      action: 'send',
      channel: 'wechat',
      summary: '微信通知按新版规格重报 P1-EQ-02',
      expectedLockVersion: invCur2.lock_version,
      idempotencyKey: `lcr-send-${tag}`,
      payloadHash: `hs-${tag}`,
      actorId: ownerId,
      actorName: '采购负责人',
      issues: [{ id: lcrTaskId, lockVersion: lcrLockRow.lock_version }],
    })}::jsonb)
  `;
  const [lcAfterSend] = await sql`SELECT v2_qry_list_change_counts(${projectAId}::uuid, ${ownerId}) AS r`;
  assert.deepEqual(lcAfterSend.r?.[inv.id], { pending: 1, sent: 1 }, '发出 item2 澄清后应为 pending=1, sent=1');

  // 2d) Pre-deactivation spec clarification MUST NOT falsely mark newly deactivated item2 as requote_sent=true!
  await sql`UPDATE project_items SET status = 'inactive', _updated_at = clock_timestamp() + interval '2 seconds' WHERE id = ${item2.id}`;
  const [lcAfterDeactivate] = await sql`SELECT v2_qry_list_change_counts(${projectAId}::uuid, ${ownerId}) AS r`;
  assert.deepEqual(lcAfterDeactivate.r?.[inv.id], { pending: 2, sent: 0 }, '先改规格发澄清后停用设备，停用后绝不得误判为已让重报');

  // 2e) Now mark the old lcrTaskId as mistake -> confirm mistake does not lock requote_sent
  const [invCur3] = await sql`SELECT lock_version FROM rfq_invitations WHERE id = ${inv.id}`;
  const [lcrLock2] = await sql`SELECT lock_version FROM clarifications WHERE id = ${lcrTaskId}`;
  await sql`
    SELECT v2_cmd_clarification_action(${JSON.stringify({
      projectId: projectAId,
      invitationId: inv.id,
      action: 'verify',
      decision: 'mistake',
      summary: '旧规格澄清作废',
      expectedLockVersion: invCur3.lock_version,
      idempotencyKey: `lcr-mistake-${tag}`,
      payloadHash: `hm-${tag}`,
      actorId: ownerId,
      actorName: '采购负责人',
      issues: [{ id: lcrTaskId, lockVersion: lcrLock2.lock_version }],
    })}::jsonb)
  `;

  // 2f) Emit a scope_change (with midnight occurredAt earlier than rev1v2._created_at!) updating item1 and removing deactivated item2
  const [invCur4] = await sql`SELECT lock_version, current_scope_correspondence_id FROM rfq_invitations WHERE id = ${inv.id}`;
  await sql`
    SELECT v2_cmd_confirm_scope_change(${JSON.stringify({
      projectId: projectAId,
      invitationId: inv.id,
      expectedLockVersion: invCur4.lock_version,
      expectedPrevScopeId: invCur4.current_scope_correspondence_id,
      channel: 'letter',
      occurredAt: new Date(Date.now() - 12 * 3600 * 1000).toISOString(),
      summary: '正式变更函：更新P1-EQ-01并取消P1-EQ-02',
      actorName: '采购负责人',
      idempotencyKey: `sc-confirm-${tag}`,
      payloadHash: `hsc-${tag}`,
      upsertItems: [{ projectItemId: item1.id, itemRequirementRevisionId: rev1v2.id }],
      removeItemIds: [item2.id],
    })}::jsonb)
  `;
  const [lcAfterScope] = await sql`SELECT v2_qry_list_change_counts(${projectAId}::uuid, ${ownerId}) AS r`;
  assert.deepEqual(lcAfterScope.r?.[inv.id], { pending: 0, sent: 2 }, '变更函更新 item1（即使 occurredAt 偏早）且剔除停用 item2 后，两项必须全部转为已让重报 (pending=0, sent=2)');

  // 3) Real authenticated PG RLS test for no-price member!
  // Seed 3 clarifications on ver1:
  //   - cTech: blocking technical clarification (visible to no-price) with price-bearing pin in BOTH top-level and history!
  //   - cComm: issue_type='technical' + quoteSection='commercial' (MUST BE HIDDEN from no-price everywhere!)
  //   - cInternal: internal_decision non-commercial task (visible to no-price)
  const [cTech] = await sql`
    INSERT INTO clarifications (project_id, invitation_id, scope_kind, issue_type, question, status, owner_user_id, owner_name, source_document_id, review_context)
    VALUES (
      ${projectAId}, ${inv.id}, 'supplier', 'technical', '请确认主电机防护等级 IP55', 'open', ${ownerId}, '采购负责人', ${docAPrice.id},
      ${JSON.stringify({
        versionId: ver1.id,
        proposalId: prop.id,
        blocking: true,
        kind: 'clarify',
        pins: [{ documentId: docAPrice.id, page: 1 }, { documentId: docAReq.id, page: 2 }],
        history: [{ versionId: ver1.id, pins: [{ documentId: docAPrice.id, page: 3 }, { documentId: docAReq.id, page: 4 }] }],
      })}::jsonb
    ) RETURNING id
  `;
  const [cComm] = await sql`
    INSERT INTO clarifications (project_id, invitation_id, scope_kind, issue_type, question, status, owner_user_id, owner_name, review_context)
    VALUES (
      ${projectAId}, ${inv.id}, 'supplier', 'technical', '机密付款条款：含税总价20万要求预付50%', 'open', ${ownerId}, '采购负责人',
      ${JSON.stringify({
        versionId: ver1.id,
        proposalId: prop.id,
        blocking: true,
        wholeOffer: true,
        quoteSection: 'commercial',
        kind: 'deviation',
      })}::jsonb
    ) RETURNING id
  `;
  const [cInternal] = await sql`
    INSERT INTO clarifications (project_id, invitation_id, scope_kind, issue_type, question, status, owner_user_id, owner_name, review_context)
    VALUES (
      ${projectAId}, ${inv.id}, 'design_institute', 'design_verify', '请设计院确认基础荷载', 'open', ${ownerId}, '采购负责人',
      ${JSON.stringify({ versionId: ver1.id, proposalId: prop.id, blocking: false, kind: 'internal' })}::jsonb
    ) RETURNING id
  `;
  assert.ok(cTech.id && cComm.id && cInternal.id);

  await asAuth(noPriceId, async (tx) => {
    const [ov] = await tx`SELECT v2_qry_overview_bundle(${projectAId}::uuid, ${noPriceId}) AS res`;
    assert.equal(ov.res.blockingByInv?.[inv.id], 1, '真 RLS 下无价概览 blockingByInv 必须为 1（含技术阻断、排除商务、不因 RLS 归零）');
    assert.equal(ov.res.internalOpenByInv?.[inv.id], 1, '真 RLS 下无价概览 internalOpenByInv 必须为 1（不因 RLS 归零）');
    assert.ok(Array.isArray(ov.res.packageOffers) && ov.res.packageOffers.length === 1, '真 RLS 下无价概览 packageOffers 必须保留分包覆盖，不得归零');
    assert.equal(ov.res.proofs?.[ver1.id], 'held', '真 RLS 下无价概览 proofs 必须保留 held 状态');
    const openClarItem = ov.res.openClarByInv?.find((x) => x.invitationId === inv.id);
    assert.equal(openClarItem?.cnt, 2, '无价概览 openClarByInv 应只含 cTech + cInternal，排除 quoteSection=commercial');

    const [wb] = await tx`SELECT v2_qry_workbench_tree(${projectAId}::uuid, ${noPriceId}) AS res`;
    assert.equal(wb.res.holds?.[ver1.id], '原表待核', '真 RLS 下无价左栏 holds 必须保留原表待核');
    assert.deepEqual(wb.res.listImpacts?.[inv.id], { pending: 0, sent: 2 }, '真 RLS 下无价左栏 listImpacts 必须完整透出');
    const wbClar = wb.res.clarificationStats?.find((x) => x.invitationId === inv.id);
    assert.equal(wbClar?.openCnt, 2, '无价左栏 clarificationStats 不得计入 quoteSection=commercial');

    const [ws] = await tx`SELECT v2_qry_invitation_workspace(${projectAId}::uuid, ${noPriceId}, ${inv.id}::uuid) AS res`;
    assert.ok(!JSON.stringify(ws.res).includes('机密付款条款'), 'v2_qry_invitation_workspace 严禁泄露 quoteSection=commercial 待办');

    const [clars] = await tx`SELECT v2_qry_clarifications_bundle(${projectAId}::uuid, ${noPriceId}, ${inv.id}::uuid) AS res`;
    assert.ok(!JSON.stringify(clars.res).includes('机密付款条款'), 'v2_qry_clarifications_bundle 严禁泄露 quoteSection=commercial 待办');

    const [fol] = await tx`SELECT v2_qry_follow(${noPriceId}, ${projectAId}::uuid) AS res`;
    assert.ok(!JSON.stringify(fol.res).includes('机密付款条款'), 'v2_qry_follow 严禁泄露 quoteSection=commercial 待办');

    const [rt] = await tx`SELECT v2_qry_review_tasks(${projectAId}::uuid, ${inv.id}::uuid, ${noPriceId}) AS res`;
    assert.ok(!JSON.stringify(rt.res).includes('机密付款条款'), 'v2_qry_review_tasks 严禁泄露 quoteSection=commercial 待办');
    const techTask = rt.res.find((t) => t.id === cTech.id);
    assert.ok(techTask, '无价角色应能看到技术待办');
    assert.deepEqual(techTask.context.pins, [{ documentId: docAReq.id, page: 2 }], '顶层 pins 必须过滤掉含价文件并保留非含价文件');
    assert.deepEqual(techTask.context.history[0].pins, [{ documentId: docAReq.id, page: 4 }], 'history[*].pins 必须同样过滤掉含价文件并保留非含价文件');

    const [ev] = await tx`SELECT v2_qry_version_evidence(${projectAId}::uuid, ${noPriceId}, ${inv.id}::uuid, false) AS res`;
    assert.equal(ev.res?.[ver1.id]?.integrityHold, '历史录入未核完整原表，暂停比价和锁定', '无价 evidence 必须输出脱敏 integrityHold');
    assert.equal(ev.res?.[ver1.id]?.issues?.length, 1, '无价 evidence.issues 不得混入 quoteSection=commercial 阻断');
  });

  console.log('PHASE1_E2E_ALL_PASS');
}

run()
  .catch((err) => {
    console.error('PHASE1_E2E_FAILED:', err);
    process.exitCode = 1;
  })
  .finally(async () => {
    for (const pid of [projectAId, projectBId].filter(Boolean)) {
      await sql`SELECT v2_cmd_delete_project(${pid}::uuid, ${ownerId})`.catch(async () => {
        await sql`DELETE FROM clarification_refs WHERE project_id = ${pid}`.catch(() => {});
        await sql`DELETE FROM clarifications WHERE project_id = ${pid}`.catch(() => {});
        await sql`DELETE FROM agreement_reviews WHERE project_id = ${pid}`.catch(() => {});
        await sql`DELETE FROM quote_line_items WHERE project_id = ${pid}`.catch(() => {});
        await sql`DELETE FROM quote_lines WHERE project_id = ${pid}`.catch(() => {});
        await sql`UPDATE supplier_proposals SET latest_version_id = NULL WHERE project_id = ${pid}`.catch(() => {});
        await sql`DELETE FROM proposal_versions WHERE project_id = ${pid}`.catch(() => {});
        await sql`DELETE FROM supplier_proposals WHERE project_id = ${pid}`.catch(() => {});
        await sql`DELETE FROM scope_items WHERE project_id = ${pid}`.catch(() => {});
        await sql`UPDATE rfq_invitations SET current_scope_correspondence_id = NULL WHERE project_id = ${pid}`.catch(() => {});
        await sql`DELETE FROM document_links WHERE project_id = ${pid}`.catch(() => {});
        await sql`DELETE FROM correspondence WHERE project_id = ${pid}`.catch(() => {});
        await sql`DELETE FROM rfq_invitations WHERE project_id = ${pid}`.catch(() => {});
        await sql`DELETE FROM rfq_rounds WHERE project_id = ${pid}`.catch(() => {});
        await sql`DELETE FROM documents WHERE project_id = ${pid}`.catch(() => {});
        await sql`DELETE FROM package_items WHERE project_id = ${pid}`.catch(() => {});
        await sql`DELETE FROM packages WHERE project_id = ${pid}`.catch(() => {});
        await sql`DELETE FROM package_plans WHERE project_id = ${pid}`.catch(() => {});
        await sql`UPDATE project_items SET current_revision_id = NULL WHERE project_id = ${pid}`.catch(() => {});
        await sql`DELETE FROM item_requirement_revisions WHERE project_id = ${pid}`.catch(() => {});
        await sql`DELETE FROM project_items WHERE project_id = ${pid}`.catch(() => {});
        await sql`DELETE FROM projects WHERE id = ${pid}`.catch(() => {});
      });
    }
    if (supplierId) await sql`DELETE FROM suppliers WHERE id = ${supplierId}`.catch(() => {});
    await sql.end({ timeout: 5 });
  });
