/**
 * Real PostgreSQL E2E for 0060:
 *   1. Active-version-only task visibility when a proposal updates v1 -> v2 (e.g. flotation -> shakers).
 *   2. Historical v1 read-only preservation (v1 tasks & v1 review_level stay intact when switched back).
 *   3. Award guard & v2_review_level on v2 are NEVER blocked by superseded v1 open/blocking tasks.
 *   4. Controlled empty proposal deletion (`v2_cmd_delete_empty_proposal`): deletes 0-version shell, refuses non-empty.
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

const actorId = 'u_active_ver_e2e';
const actorName = '活跃版本测试员';
let projectId = null;
let supplierId = null;

async function run() {
  // 1. Create isolated test project, supplier, 2 items (ItemA=浮选机, ItemB=摇床), and invitation
  const code = `AVT-${Date.now().toString().slice(-6)}`;
  const [proj] = await sql`
    INSERT INTO projects (code, name, owner_user_id, owner_name, status, default_currency)
    VALUES (${code}, '激活版本待办隔离E2E', ${actorId}, ${actorName}, 'active', 'CNY')
    RETURNING id
  `;
  projectId = proj.id;

  await sql`
    INSERT INTO project_members (project_id, user_id, user_name, role, can_view_price)
    VALUES (${projectId}, ${actorId}, ${actorName}, 'owner', true)
  `;

  const [sup] = await sql`
    INSERT INTO suppliers (code, name, short_name, status)
    VALUES (${`SUP-${Date.now().toString().slice(-6)}`}, '测试换版设备有限公司', '测试换版厂', 'active')
    RETURNING id
  `;
  supplierId = sup.id;

  await sql`
    INSERT INTO project_suppliers (project_id, supplier_id, participation_status)
    VALUES (${projectId}, ${supplierId}, 'active')
  `;

  const [itemA] = await sql`
    INSERT INTO project_items (project_id, item_code, item_kind, item_role, status, sort_order)
    VALUES (${projectId}, 'T-FXJ-01', 'demand', 'main', 'active', 1) RETURNING id
  `;
  const [revA] = await sql`
    INSERT INTO item_requirement_revisions (project_id, project_item_id, revision_no, name, model_spec, quantity_raw, quantity_num, unit)
    VALUES (${projectId}, ${itemA.id}, 1, '浮选机', 'XCF-16', '2台', 2, '台') RETURNING id
  `;
  await sql`UPDATE project_items SET current_revision_id = ${revA.id} WHERE id = ${itemA.id}`;

  const [itemB] = await sql`
    INSERT INTO project_items (project_id, item_code, item_kind, item_role, status, sort_order)
    VALUES (${projectId}, 'T-YC-01', 'demand', 'main', 'active', 2) RETURNING id
  `;
  const [revB] = await sql`
    INSERT INTO item_requirement_revisions (project_id, project_item_id, revision_no, name, model_spec, quantity_raw, quantity_num, unit)
    VALUES (${projectId}, ${itemB.id}, 1, '6-S摇床', '6-S', '4台', 4, '台') RETURNING id
  `;
  await sql`UPDATE project_items SET current_revision_id = ${revB.id} WHERE id = ${itemB.id}`;

  const eventKey = `evt-avt-${Date.now()}`;
  await sql`
    INSERT INTO rfq_event_suppliers (project_id, event_key, supplier_id, stage)
    VALUES (${projectId}, ${eventKey}, ${supplierId}, 'active')
  `;
  const [round] = await sql`
    INSERT INTO rfq_rounds (project_id, event_key, round_no, title, status)
    VALUES (${projectId}, ${eventKey}, 1, '首轮询价', 'active') RETURNING id
  `;
  const [inv] = await sql`
    INSERT INTO rfq_invitations (project_id, round_id, supplier_id, status, owner_user_id, owner_name)
    VALUES (${projectId}, ${round.id}, ${supplierId}, 'sent_waiting', ${actorId}, ${actorName}) RETURNING id, lock_version
  `;
  const invId = inv.id;

  const [scopeCorr] = await sql`
    INSERT INTO correspondence (project_id, invitation_id, direction, event_type, delivery_status, channel, summary)
    VALUES (${projectId}, ${invId}, 'outbound', 'initial_rfq', 'notified', 'letter', '首轮发询') RETURNING id
  `;
  await sql`
    INSERT INTO scope_items (project_id, invitation_id, correspondence_id, project_item_id, item_requirement_revision_id, snapshot_item_code, inquiry_quantity, change_kind)
    VALUES
      (${projectId}, ${invId}, ${scopeCorr.id}, ${itemA.id}, ${revA.id}, 'T-FXJ-01', '2', 'initial'),
      (${projectId}, ${invId}, ${scopeCorr.id}, ${itemB.id}, ${revB.id}, 'T-YC-01', '4', 'initial')
  `;
  await sql`UPDATE rfq_invitations SET current_scope_correspondence_id = ${scopeCorr.id} WHERE id = ${invId}`;

  // Upload docs for v1 & v2
  const shaQ1 = sha('q1-pdf');
  const shaT1 = sha('t1-pdf');
  const shaQ2 = sha('q2-pdf');
  const shaT2 = sha('t2-pdf');
  const [docQ1] = await sql`
    INSERT INTO documents (project_id, supplier_id, file_name, file_ext, contains_price, content_sha256, file_size, storage_path)
    VALUES (${projectId}, ${supplierId}, 'v1_quote.pdf', 'pdf', true, ${shaQ1}, 1024, 'test/v1_quote.pdf') RETURNING id
  `;
  const [docT1] = await sql`
    INSERT INTO documents (project_id, supplier_id, file_name, file_ext, contains_price, content_sha256, file_size, storage_path)
    VALUES (${projectId}, ${supplierId}, 'v1_tech.pdf', 'pdf', true, ${shaT1}, 1024, 'test/v1_tech.pdf') RETURNING id
  `;
  const [docQ2] = await sql`
    INSERT INTO documents (project_id, supplier_id, file_name, file_ext, contains_price, content_sha256, file_size, storage_path)
    VALUES (${projectId}, ${supplierId}, 'v2_quote.pdf', 'pdf', true, ${shaQ2}, 1024, 'test/v2_quote.pdf') RETURNING id
  `;
  const [docT2] = await sql`
    INSERT INTO documents (project_id, supplier_id, file_name, file_ext, contains_price, content_sha256, file_size, storage_path)
    VALUES (${projectId}, ${supplierId}, 'v2_tech.pdf', 'pdf', true, ${shaT2}, 1024, 'test/v2_tech.pdf') RETURNING id
  `;

  // Create S1 and an empty S2 shell
  const [pS1] = await sql`
    SELECT v2_cmd_create_proposal(${JSON.stringify({ projectId, invitationId: invId, proposalCode: 'S1', title: '主方案' })}::jsonb) AS res
  `;
  const propS1Id = pS1.res.id;

  const [pS2] = await sql`
    SELECT v2_cmd_create_proposal(${JSON.stringify({ projectId, invitationId: invId, proposalCode: 'S2', title: '误建空方案' })}::jsonb) AS res
  `;
  const propS2Id = pS2.res.id;

  // Test empty proposal deletion BEFORE publishing anything to S2 -> MUST succeed
  const [delS2] = await sql`
    SELECT v2_cmd_delete_empty_proposal(${JSON.stringify({ projectId, proposalId: propS2Id, actorId })}::jsonb) AS res
  `;
  assert.equal(delS2.res.deleted, true, '空方案 S2 应被安全删除');
  const remS2 = await sql`SELECT id FROM supplier_proposals WHERE id = ${propS2Id}`;
  assert.equal(remS2.length, 0, '删除后数据库中不应再存在空方案 S2');

  // Inbound correspondence for v1 (ItemA: 浮选机)
  const [inCorr1] = await sql`
    INSERT INTO correspondence (project_id, invitation_id, direction, event_type, delivery_status, channel, request_id, summary)
    VALUES (${projectId}, ${invId}, 'inbound', 'inbound_files', 'received', 'wechat', ${scopeCorr.id}, '收到 v1 浮选机报价') RETURNING id
  `;
  await sql`
    INSERT INTO document_links (project_id, document_id, correspondence_id, link_purposes_json)
    VALUES
      (${projectId}, ${docQ1.id}, ${inCorr1.id}, '["quote"]'::jsonb),
      (${projectId}, ${docT1.id}, ${inCorr1.id}, '["tech_agreement"]'::jsonb)
  `;

  const getLock = async () => (await sql`SELECT lock_version FROM rfq_invitations WHERE id = ${invId}`)[0].lock_version;

  // Publish S1 v1 (ItemA 浮选机) with 2 blocking + 1 non-blocking open tasks (plus 1 manual commercial task)
  const origV1 = {
    documentId: docQ1.id, sha256: shaQ1, currency: 'CNY', minorUnit: 2,
    coverTotalMinor: '20000000', totalMinor: '20000000',
    segments: [{ prefix: '第1页', count: 1, zeroCount: 0 }],
    rows: [{ order: 1, code: 'T-FXJ-01', documentId: docQ1.id, location: '第1页 第1行', quantity: '2', unitPrice: '100000', amountMinor: '20000000', mathRole: 'add' }],
  };
  const v1Payload = {
    projectId, proposalId: propS1Id, actorId, actorName,
    expectedLockVersion: 1, idempotencyKey: 'avt-v1', payloadHash: 'h-avt-v1', publishMode: 'new_supplier_version',
    expectedPreviousVersionId: null, recordChangeReason: 'initial_entry', triggerType: 'initial_quote',
    primaryCorrespondenceId: inCorr1.id, basedOnScopeCorrespondenceId: scopeCorr.id, requestId: scopeCorr.id,
    quoteDate: '2026-12-21', currency: 'CNY', minorUnit: 2, coverTotalMinor: '20000000',
    taxMode: 'tax_included', taxRate: '0.13', commercialTerms: {}, commercialConditions: [],
    documentLinks: [
      { documentId: docQ1.id, purposes: ['quote'] },
      { documentId: docT1.id, purposes: ['tech_agreement'] },
    ],
    original: origV1,
    originalHash: sha(JSON.stringify(origV1)),
    lines: [{
      id: randomUUID(), lineNo: 1, responseType: 'offered', pricingRole: 'single_item',
      supplierItemName: '浮选机', supplierSpecText: 'XCF-16', quantityRaw: '2台', quantityNum: '2', unit: '台',
      unitPriceDecimal: '100000', supplierLineTotalMinor: '20000000', sourceDocumentId: docQ1.id, sourcePageRef: '第1页 第1行',
      itemLinks: [{ projectItemId: itemA.id, coverageRole: 'supply_primary', offeredQtyRaw: '2台', offeredQtyNum: '2', offeredUnit: '台' }],
    }],
    receipt: {
      invitationLock: await getLock(),
      documents: [
        { id: docQ1.id, sha256: shaQ1, kind: 'quote', pages: 1 },
        { id: docT1.id, sha256: shaT1, kind: 'technical', pages: 1 },
      ],
      origins: [{ lineNo: 1, order: 1, code: 'T-FXJ-01', kind: 'matched', originalMinor: '20000000' }],
      fields: [],
      suggestions: [],
      issues: [
        {
          issueKey: 'v1-fxj-block', kind: 'deviation', scopeKind: 'supplier',
          title: 'v1 浮选机材质降配阻断', requirement: '耐磨衬胶', response: '普通钢板', impact: '磨损快',
          question: '请确认浮选机槽体内衬', blocking: true, lineNos: [1], itemIds: [itemA.id],
          pins: [{ documentId: docT1.id, page: 1 }],
        },
        {
          issueKey: 'v1-whole-block', kind: 'clarify', scopeKind: 'supplier', wholeOffer: true, quoteSection: 'commercial',
          title: 'v1 整单付款失衡阻断', requirement: '分期付款', response: '发货前付100%', impact: '资金风险',
          question: '请调整 v1 付款节点', blocking: true, lineNos: [], itemIds: [],
          pins: [{ documentId: docQ1.id, page: 1 }],
        },
        {
          issueKey: 'v1-fxj-minor', kind: 'clarify', scopeKind: 'supplier',
          title: 'v1 浮选机油漆颜色确认', requirement: '注明漆色', response: '未写明', impact: '轻微',
          question: '请确认浮选机漆色', blocking: false, lineNos: [1], itemIds: [itemA.id],
          pins: [{ documentId: docT1.id, page: 1 }],
        },
      ],
    },
  };
  const prevTok1 = `prv_${randomUUID()}`;
  const prevHash1 = sha(JSON.stringify(v1Payload));
  await sql`
    INSERT INTO command_receipts (project_id, command_type, idempotency_key, payload_hash, response_json)
    VALUES (${projectId}, 'operation_preview', ${prevTok1}, ${prevHash1}, ${JSON.stringify({
      actorId, operationType: 'quote_publish_verified', expiresAt: new Date(Date.now() + 600000).toISOString(),
    })}::jsonb)
  `;
  const [c1] = await sql`
    SELECT v2_cmd_commit_quote_with_preview(
      ${JSON.stringify({ projectId, previewToken: prevTok1, operationType: 'quote_publish_verified', actorId, payloadHash: prevHash1, commitIdempotencyKey: 'avt-v1' })}::jsonb,
      ${JSON.stringify(v1Payload)}::jsonb,
      ${JSON.stringify({ actorId, originalKey: `${propS1Id}:${shaQ1}`, autoRegisterOriginal: { original: origV1, payloadHash: sha(JSON.stringify(origV1)) } })}::jsonb
    ) AS res
  `;
  const v1Id = c1.res.result.versionId;
  assert.ok(v1Id);

  // Add a manual commercial clarification on v1 via v2_cmd_send_clarification (no review_context, only raised_on_version ref)
  await sql`
    SELECT v2_cmd_send_clarification(${JSON.stringify({
      projectId, invitationId: invId, raisedOnVersionId: v1Id, sendNow: false,
      questions: [{ question: 'v1 手工商务核对', issueType: 'commercial' }],
    })}::jsonb)
  `;

  // Verify deleting non-empty S1 MUST FAIL with CONFLICT
  await assert.rejects(
    sql`SELECT v2_cmd_delete_empty_proposal(${JSON.stringify({ projectId, proposalId: propS1Id, actorId })}::jsonb)`,
    /已存在报价版本/,
    '有版本的 S1 方案绝不可被删除',
  );

  // Outbound scope_change correspondence (just like QY01 Mingyuan: after v1 flotation, we changed scope to shakers)
  const [scopeCorr2] = await sql`
    INSERT INTO correspondence (project_id, invitation_id, direction, event_type, delivery_status, channel, prev_scope_correspondence_id, summary, occurred_at)
    VALUES (${projectId}, ${invId}, 'outbound', 'scope_change', 'notified', 'letter', ${scopeCorr.id}, '变更询价范围至 6-S 摇床', NOW() + interval '1 minute') RETURNING id
  `;
  await sql`
    INSERT INTO scope_items (project_id, invitation_id, correspondence_id, project_item_id, item_requirement_revision_id, snapshot_item_code, inquiry_quantity, change_kind)
    VALUES
      (${projectId}, ${invId}, ${scopeCorr2.id}, ${itemA.id}, ${revA.id}, 'T-FXJ-01', '2', 'carried'),
      (${projectId}, ${invId}, ${scopeCorr2.id}, ${itemB.id}, ${revB.id}, 'T-YC-01', '4', 'added')
  `;
  await sql`UPDATE rfq_invitations SET current_scope_correspondence_id = ${scopeCorr2.id} WHERE id = ${invId}`;

  // Now publish S1 v2 (ItemB 摇床 ONLY, completely replacing v1's flotation quote!)
  const [inCorr2] = await sql`
    INSERT INTO correspondence (project_id, invitation_id, direction, event_type, delivery_status, channel, request_id, summary, occurred_at)
    VALUES (${projectId}, ${invId}, 'inbound', 'inbound_files', 'received', 'wechat', ${scopeCorr2.id}, '收到 v2 摇床报价', NOW() + interval '2 minutes') RETURNING id
  `;
  await sql`
    INSERT INTO document_links (project_id, document_id, correspondence_id, link_purposes_json)
    VALUES
      (${projectId}, ${docQ2.id}, ${inCorr2.id}, '["quote"]'::jsonb),
      (${projectId}, ${docT2.id}, ${inCorr2.id}, '["tech_agreement"]'::jsonb)
  `;

  const propLock2 = (await sql`SELECT lock_version FROM supplier_proposals WHERE id = ${propS1Id}`)[0].lock_version;
  const origV2 = {
    documentId: docQ2.id, sha256: shaQ2, currency: 'CNY', minorUnit: 2,
    coverTotalMinor: '8000000', totalMinor: '8000000',
    segments: [{ prefix: '第1页', count: 1, zeroCount: 0 }],
    rows: [{ order: 1, code: 'T-YC-01', documentId: docQ2.id, location: '第1页 第1行', quantity: '4', unitPrice: '20000', amountMinor: '8000000', mathRole: 'add' }],
  };
  const v2LineId = randomUUID();
  const v2Payload = {
    projectId, proposalId: propS1Id, actorId, actorName,
    expectedLockVersion: propLock2, idempotencyKey: 'avt-v2', payloadHash: 'h-avt-v2', publishMode: 'new_supplier_version',
    expectedPreviousVersionId: v1Id, recordChangeReason: 'doc_supplement', recordChangeNote: '换报摇床 4 台',
    triggerType: 'post_append_rebid',
    primaryCorrespondenceId: inCorr2.id, basedOnScopeCorrespondenceId: scopeCorr2.id, requestId: scopeCorr2.id,
    quoteDate: '2026-12-29', currency: 'CNY', minorUnit: 2, coverTotalMinor: '8000000',
    taxMode: 'tax_included', taxRate: '0.13', commercialTerms: {}, commercialConditions: [],
    documentLinks: [
      { documentId: docQ2.id, purposes: ['quote'] },
      { documentId: docT2.id, purposes: ['tech_agreement'] },
    ],
    original: origV2,
    originalHash: sha(JSON.stringify(origV2)),
    lines: [{
      id: v2LineId, lineNo: 1, responseType: 'offered', pricingRole: 'single_item',
      supplierItemName: '6-S摇床', supplierSpecText: '6-S', quantityRaw: '4台', quantityNum: '4', unit: '台',
      unitPriceDecimal: '20000', supplierLineTotalMinor: '8000000', sourceDocumentId: docQ2.id, sourcePageRef: '第1页 第1行',
      itemLinks: [{ projectItemId: itemB.id, coverageRole: 'supply_primary', offeredQtyRaw: '4台', offeredQtyNum: '4', offeredUnit: '台' }],
    }],
    receipt: {
      invitationLock: await getLock(),
      documents: [
        { id: docQ2.id, sha256: shaQ2, kind: 'quote', pages: 1 },
        { id: docT2.id, sha256: shaT2, kind: 'technical', pages: 1 },
      ],
      origins: [{ lineNo: 1, order: 1, code: 'T-YC-01', kind: 'matched', originalMinor: '8000000' }],
      fields: [],
      suggestions: [],
      issues: [
        {
          issueKey: 'v2-yc-minor', kind: 'clarify', scopeKind: 'supplier',
          title: 'v2 摇床备件单价确认', requirement: '列备件单价', response: '未列', impact: '轻微',
          question: '请补报易损件参考单价', blocking: false, lineNos: [1], itemIds: [itemB.id],
          pins: [{ documentId: docT2.id, page: 1 }],
        },
      ],
    },
  };
  const prevTok2 = `prv_${randomUUID()}`;
  const prevHash2 = sha(JSON.stringify(v2Payload));
  await sql`
    INSERT INTO command_receipts (project_id, command_type, idempotency_key, payload_hash, response_json)
    VALUES (${projectId}, 'operation_preview', ${prevTok2}, ${prevHash2}, ${JSON.stringify({
      actorId, operationType: 'quote_publish_verified', expiresAt: new Date(Date.now() + 600000).toISOString(),
    })}::jsonb)
  `;
  const [c2] = await sql`
    SELECT v2_cmd_commit_quote_with_preview(
      ${JSON.stringify({ projectId, previewToken: prevTok2, operationType: 'quote_publish_verified', actorId, payloadHash: prevHash2, commitIdempotencyKey: 'avt-v2' })}::jsonb,
      ${JSON.stringify(v2Payload)}::jsonb,
      ${JSON.stringify({ actorId, originalKey: `${propS1Id}:${shaQ2}`, autoRegisterOriginal: { original: origV2, payloadHash: sha(JSON.stringify(origV2)) } })}::jsonb
    ) AS res
  `;
  const v2Id = c2.res.result.versionId;
  assert.ok(v2Id);

  // =========================================================================
  // ASSERTIONS: Active views see ONLY v2's 1 task (0 from v1); Historical v1 intact!
  // =========================================================================

  // A. Global review_tasks (MCP review_tasks & Web "全部待办") -> ONLY 1 task (v2-yc-minor)
  const [globalTasks] = await sql`SELECT v2_qry_review_tasks(${projectId}::uuid, NULL, ${actorId}) AS res`;
  assert.equal(globalTasks.res.length, 1, `全局/MCP 待办只应返回激活版 v2 的 1 条，实得 ${globalTasks.res.length}`);
  assert.equal(globalTasks.res[0].context.issueKey, 'v2-yc-minor');

  // B. Workbench tree openCnt -> ONLY 1
  const [tree] = await sql`SELECT v2_qry_workbench_tree(${projectId}::uuid, ${actorId}) AS res`;
  const stat = tree.res.clarificationStats.find((s) => s.invitationId === invId);
  assert.equal(stat.openCnt, 1, `左栏未结待办数必须为 1，实得 ${stat.openCnt}`);

  // C. Overview openClarByInv -> ONLY 1
  const [ov] = await sql`SELECT v2_qry_overview_bundle(${projectId}::uuid, ${actorId}) AS res`;
  const ovStat = ov.res.openClarByInv.find((s) => s.invitationId === invId);
  assert.equal(ovStat.cnt, 1, `项目总览待办数必须为 1，实得 ${ovStat.cnt}`);

  // D. Follow list open clarifications -> ONLY 1
  const [fl] = await sql`SELECT v2_qry_follow(${actorId}, ${projectId}::uuid) AS res`;
  assert.equal(fl.res[0].open.length, 1, `跟进列表活跃待办必须为 1，实得 ${fl.res[0].open.length}`);

  // E. Overview clarifications bundle -> ONLY 1
  const [cb] = await sql`SELECT v2_qry_clarifications_bundle(${projectId}::uuid, ${actorId}, NULL) AS res`;
  assert.equal(cb.res.items.length, 1, `总览澄清页签只应返回激活版 1 条，实得 ${cb.res.items.length}`);

  // F. v2_review_level & proposals bundle: v2 line is 'normal' (NOT polluted by v1 blockers!), while historical v1 line is STILL 'major_deviation'!
  const [v2LineRow] = await sql`SELECT id, v2_review_level(quote_lines) AS lvl FROM quote_lines WHERE proposal_version_id = ${v2Id}`;
  assert.equal(v2LineRow.lvl, 'normal', '激活版 v2 摇床行绝不能被 v1 浮选/整单旧阻断污染');

  const [v1LineRow] = await sql`SELECT id, v2_review_level(quote_lines) AS lvl FROM quote_lines WHERE proposal_version_id = ${v1Id}`;
  assert.equal(v1LineRow.lvl, 'major_deviation', '历史版 v1 切回查看时仍须保留原有偏差等级');

  // G. Single invitation agreement preserves BOTH v1 & v2 tasks so historical v1 view can inspect its 4 tasks read-only
  const [ag] = await sql`SELECT v2_qry_invitation_agreement(${projectId}::uuid, ${actorId}, ${invId}::uuid) AS res`;
  assert.equal(ag.res.tasks.length, 5, '单厂历史完整记录仍保留 v1(4条)+v2(1条)=5条供切换回看');

  // H. Awarding v2 MUST SUCCEED even though v1 still has open blocking & commercial tasks!
  const [awardRes] = await sql`
    SELECT v2_cmd_verified_awards(${JSON.stringify({
      projectId, actorId, idempotencyKey: 'avt-award-v2', payloadHash: 'h-avt-award-v2',
      changes: [{
        action: 'lock',
        versionId: v2Id,
        entries: [{ itemId: itemB.id, lineId: v2LineRow.id, revisionId: revB.id, qty: '4' }],
      }],
    })}::jsonb) AS res
  `;
  assert.equal(Array.isArray(awardRes.res), true, 'v1 旧商业/阻断待办绝不能阻拦 v2 定标');
  assert.equal(awardRes.res[0].amount, '8000000');

  console.log('PASS: 0060 active-version-only tasks, historical v1 readback, award unblocking, and empty proposal cleanup!');
}

run()
  .catch((err) => {
    console.error('FAIL:', err);
    process.exitCode = 1;
  })
  .finally(async () => {
    if (projectId) {
      try {
        await sql`DELETE FROM purchase_awards WHERE project_id = ${projectId}`;
        await sql`SELECT v2_cmd_delete_project(${projectId}::uuid)`;
      } catch (e) {
        console.error('Cleanup failed:', e);
      }
    }
    if (supplierId) {
      try {
        await sql`DELETE FROM suppliers WHERE id = ${supplierId}`;
      } catch (e) {
        console.error('Supplier cleanup failed:', e);
      }
    }
    await sql.end();
  });
