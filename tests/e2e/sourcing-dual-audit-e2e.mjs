/**
 * 双审整改专项真实 PostgreSQL 端到端验收（覆盖全部核心采购场景 + 0049 审计闭环）：
 * 1. 4 台需求只询 2 台 -> 追加设备 -> 升第 2 轮（继承与 adjustedItems）-> 询价数量全程保真为 2 台
 * 2. 内部阻断待办仅改文字 -> blocking 保持 true，不静默解除定标拦截
 * 3. 跨轮待办结转与范围过滤 -> R1 阻断与非阻断手工待办均随 R2 结转、已回复待核实待办保留回复摘要与状态、R2 剔除设备的旧待办按未纳入新轮归档、R1 计数清零不留僵尸
 * 4. 取消未发 R2 草稿后可正常重开 R2 + v2_cmd_notice(clarification) 撤回澄清不崩溃，且撤回通知被拒绝作为来件/新版报价的我方要求锚点
 * 5. 堵死第 2 轮发函后门（roundNo>1 禁走首询；v2_cmd_open_next_round 与草稿转正开启 enforceNextRoundLetter 时 SQL 层均拒缺函；有函转正成功且重试幂等回放）
 * 6. 零技审直通定标与阻断校验 -> 0 条 review_records 情况下，未决阻断待办仍拦截 v2_cmd_verified_awards，解除阻断后即使留有非阻断待办亦可顺畅定标
 * 7. 取消电话/微信双标（outbound 微信明确要求可锚定新版报价）+ correspondence_record 返回新锁 + commit 同事务自动原子登记原表 + v2_qry_follow 精确返回 eliminated 与每条待办 blocking
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import dotenv from 'dotenv';
import postgres from 'postgres';
import { testOriginal } from './request.mjs';

dotenv.config({ path: '.env.local' });

assert.equal(process.env.FORCE_DB_BRANCH, 'dev', '仅允许在开发库运行写入测试');
const dbUrl = process.env.SUDA_DATABASE_URL || process.env.FORCE_DB_CONNECT_URL;
assert.ok(dbUrl, 'Missing SUDA_DATABASE_URL in .env.local');

const sql = postgres(dbUrl, { max: 1 });
const runId = `AUDIT-${Date.now().toString(36).toUpperCase()}`;

let projectId = null;
const supplierIds = [];

try {
  // Setup disposable project, owner member, 2 suppliers (active + eliminated), and 2 demand items (Pump A qty=4, Pump B qty=2)
  const [proj] = await sql`
    INSERT INTO projects (code, name, description, owner_user_id, owner_name)
    VALUES (${runId}, ${'双审验收项目 ' + runId}, '自动化真库验收', 'u_audit', '采购负责人')
    RETURNING id
  `;
  projectId = proj.id;
  await sql`
    INSERT INTO project_members (project_id, user_id, role, can_view_price)
    VALUES (${projectId}, 'u_audit', 'owner', true)
  `;
  const [sup] = await sql`
    INSERT INTO suppliers (code, name, short_name)
    VALUES (${runId + '-S1'}, ${'验收泵厂_' + runId}, '验收厂')
    RETURNING id
  `;
  const supplierId = sup.id;
  supplierIds.push(supplierId);

  const [elimSup] = await sql`
    INSERT INTO suppliers (code, name, short_name)
    VALUES (${runId + '-S2'}, ${'淘汰泵厂_' + runId}, '淘汰厂')
    RETURNING id
  `;
  const elimSupplierId = elimSup.id;
  supplierIds.push(elimSupplierId);

  const [itemA] = await sql`
    SELECT v2_cmd_save_item_revision(${JSON.stringify({
      projectId, itemCode: 'P-01', itemKind: 'demand', name: '渣浆泵A',
      quantityRaw: '4', quantityNum: '4', unit: '台', sortOrder: 1,
      idempotencyKey: 'it-a', payloadHash: 'h-a',
    })}::jsonb) AS res
  `;
  const [itemB] = await sql`
    SELECT v2_cmd_save_item_revision(${JSON.stringify({
      projectId, itemCode: 'P-02', itemKind: 'demand', name: '备用泵B',
      quantityRaw: '2', quantityNum: '2', unit: '台', sortOrder: 2,
      idempotencyKey: 'it-b', payloadHash: 'h-b',
    })}::jsonb) AS res
  `;
  const itemAId = itemA.res.itemId;
  const itemARevId = itemA.res.revisionId;
  const itemBId = itemB.res.itemId;

  // =========================================================================
  // Case 5a: roundNo > 1 rejected on v2_cmd_create_rfq_and_invite
  // =========================================================================
  await assert.rejects(
    sql`SELECT v2_cmd_create_rfq_and_invite(${JSON.stringify({
      projectId, eventKey: 'EV-1', title: '非法直建R2', roundNo: 2,
      supplierIds: [supplierId], initialItems: [{ projectItemId: itemAId }],
      notifyImmediately: true, idempotencyKey: 'bad-r2', payloadHash: 'h-bad-r2',
    })}::jsonb)`,
    /推进下一轮/,
  );

  // =========================================================================
  // Case 1: Design 4 pumps, inquire 2 pumps -> append B -> still 2 pumps!
  // =========================================================================
  const [rfq1] = await sql`
    SELECT v2_cmd_create_rfq_and_invite(${JSON.stringify({
      projectId, eventKey: 'EV-1', title: '泵类首轮', roundNo: 1,
      supplierIds: [supplierId, elimSupplierId],
      initialItems: [{ projectItemId: itemAId, inquiryQuantity: '2' }],
      notifyImmediately: true, ownerUserId: 'u_audit', ownerName: '采购负责人',
      occurredAt: '2026-12-01T08:00:00+08:00',
      idempotencyKey: 'rfq-r1', payloadHash: 'h-r1',
    })}::jsonb) AS res
  `;
  const roundR1 = rfq1.res.roundId;
  const r1Invs = await sql`
    SELECT id, supplier_id FROM rfq_invitations WHERE round_id = ${roundR1}
  `;
  const invR1 = r1Invs.find((r) => r.supplier_id === supplierId).id;
  const invElimR1 = r1Invs.find((r) => r.supplier_id === elimSupplierId).id;
  assert.ok(invR1 && invElimR1);

  // Mark second supplier eliminated in EV-1 for v2_qry_follow verification
  await sql`
    UPDATE rfq_event_suppliers
    SET stage = 'eliminated'
    WHERE project_id = ${projectId} AND event_key = 'EV-1' AND supplier_id = ${elimSupplierId}
  `;

  const [invRow1] = await sql`SELECT current_scope_correspondence_id AS scope, lock_version FROM rfq_invitations WHERE id = ${invR1}`;
  const [siInitial] = await sql`SELECT inquiry_quantity FROM scope_items WHERE correspondence_id = ${invRow1.scope} AND project_item_id = ${itemAId}`;
  assert.equal(siInitial.inquiry_quantity, '2', '首询应冻结询价数量 2 台');

  // Append itemB without touching itemA
  const [appendRes] = await sql`
    SELECT v2_cmd_issue_scope(${JSON.stringify({
      projectId, invitationId: invR1, expectedLockVersion: invRow1.lock_version,
      expectedPrevScopeId: invRow1.scope,
      upsertItems: [{ projectItemId: itemBId }], removeItemIds: [],
      occurredAt: '2026-12-02T08:00:00+08:00',
      channel: 'wechat', actorId: 'u_audit', actorName: '采购负责人', summary: '追加备用泵B',
      idempotencyKey: 'append-b', payloadHash: 'h-append-b',
    })}::jsonb) AS res
  `;
  const scopeAfterAppend = appendRes.res.correspondenceId;
  const [siCarried] = await sql`SELECT inquiry_quantity FROM scope_items WHERE correspondence_id = ${scopeAfterAppend} AND project_item_id = ${itemAId}`;
  assert.equal(siCarried.inquiry_quantity, '2', '追加 B 后，A 的询价数量仍须为 2 台（绝不回退 4 台）');

  // Create S1 proposal + upload quote & tech docs + publish V1 via atomic preview->commit with autoRegisterOriginal!
  const [propRes] = await sql`
    SELECT v2_cmd_create_proposal(${JSON.stringify({
      projectId, invitationId: invR1, proposalCode: 'S1', title: '主方案',
    })}::jsonb) AS res
  `;
  const prop1Id = propRes.res.id;
  const shaQuote1 = '1'.repeat(64);
  const shaTech1 = '2'.repeat(64);
  const quoteDoc1 = await testOriginal(sql, projectId, supplierId, '首轮报价单.pdf', ['quote'], shaQuote1);
  const techDoc1 = await testOriginal(sql, projectId, supplierId, '首轮技术协议.pdf', ['tech_agreement'], shaTech1);

  const [inb1] = await sql`
    SELECT v2_cmd_record_correspondence(${JSON.stringify({
      projectId, invitationId: invR1, direction: 'inbound', eventType: 'inbound_files',
      requestId: scopeAfterAppend, channel: 'wechat', occurredAt: '2026-12-03T10:00:00+08:00',
      actorId: 'u_audit', actorName: '采购负责人', summary: '收到首轮报价及技术协议',
      documentLinks: [quoteDoc1, techDoc1], idempotencyKey: 'inb-1', payloadHash: 'h-inb-1',
    })}::jsonb) AS res
  `;
  assert.ok(inb1.res.invitationLockVersion >= 1, 'correspondence_record 须直接返回 invitationLockVersion');

  const getLock = async (iid) => (await sql`SELECT lock_version FROM rfq_invitations WHERE id = ${iid}`)[0].lock_version;

  // =========================================================================
  // Case 7b: Commit quote with autoRegisterOriginal in ONE atomic transaction
  // =========================================================================
  const orig1 = {
    documentId: quoteDoc1.documentId, sha256: shaQuote1, currency: 'CNY', minorUnit: 2,
    coverTotalMinor: '20000000', totalMinor: '20000000',
    segments: [{ prefix: '第1页', count: 1, zeroCount: 0 }],
    rows: [{ order: 1, code: 'P-01', documentId: quoteDoc1.documentId, location: '第1页', quantity: '2', unitPrice: '100000', amountMinor: '20000000' }],
  };
  const origHash1 = 'orig-hash-1';
  const prevTok1 = 'prv_audit_' + randomUUID().slice(0, 8);
  const prevHash1 = 'a'.repeat(64);
  await sql`
    INSERT INTO command_receipts(project_id, command_type, idempotency_key, payload_hash, response_json)
    VALUES (${projectId}, 'operation_preview', ${prevTok1}, ${prevHash1}, ${JSON.stringify({
      actorId: 'u_audit', operationType: 'quote_publish_verified', expiresAt: new Date(Date.now() + 600000).toISOString(),
    })}::jsonb)
  `;
  const pubV1Payload = {
    projectId, proposalId: prop1Id, actorId: 'u_audit', actorName: '采购负责人',
    expectedLockVersion: 1, expectedPreviousVersionId: null, originalHash: origHash1,
    publishMode: 'new_supplier_version', triggerType: 'initial_quote',
    basedOnScopeCorrespondenceId: scopeAfterAppend, primaryCorrespondenceId: inb1.res.correspondenceId,
    requestId: scopeAfterAppend, currency: 'CNY', minorUnit: 2, coverTotalMinor: '20000000',
    idempotencyKey: 'commit-v1', payloadHash: 'h-v1',
    documentLinks: [quoteDoc1, techDoc1],
    lines: [{
      id: 'ln-a-1', lineNo: 1, responseType: 'offered', pricingRole: 'single_item',
      supplierItemName: '渣浆泵A', supplierSpecText: 'ZJ-100', quantityRaw: '2', quantityNum: '2', unit: '台',
      unitPriceDecimal: '100000', supplierLineTotalMinor: '20000000', sourceDocumentId: quoteDoc1.documentId,
      techNote: '碳化硅叶轮', conditionNote: '含底座',
      itemLinks: [{ projectItemId: itemAId, coverageRole: 'supply_primary', offeredQtyRaw: '2', offeredQtyNum: '2', offeredUnit: '台' }],
    }],
    receipt: {
      invitationLock: await getLock(invR1),
      documents: [
        { id: quoteDoc1.documentId, sha256: shaQuote1, kind: 'quote', pages: 1 },
        { id: techDoc1.documentId, sha256: shaTech1, kind: 'technical', pages: 1 },
      ],
      origins: [{ lineNo: 1, order: 1, code: 'P-01', kind: 'matched', originalMinor: '20000000' }],
      fields: [], issues: [], suggestions: [],
    },
  };
  const [commitV1] = await sql`
    SELECT v2_cmd_commit_quote_with_preview(
      ${JSON.stringify({ projectId, previewToken: prevTok1, operationType: 'quote_publish_verified', actorId: 'u_audit', payloadHash: prevHash1, commitIdempotencyKey: 'commit-v1' })}::jsonb,
      ${JSON.stringify(pubV1Payload)}::jsonb,
      ${JSON.stringify({ actorId: 'u_audit', originalKey: prop1Id + ':' + shaQuote1, autoRegisterOriginal: { original: orig1, payloadHash: origHash1 } })}::jsonb
    ) AS res
  `;
  const v1Id = commitV1.res.result.versionId;
  assert.ok(v1Id, 'commit 须单事务自动登记原表并落库 V1');
  const [origCheck] = await sql`SELECT id FROM command_receipts WHERE project_id = ${projectId} AND command_type = 'quote_original' AND idempotency_key = ${prop1Id + ':' + shaQuote1}`;
  assert.ok(origCheck, '原表底稿 quote_original 须已在同事务自动登记');

  // =========================================================================
  // Case 7a: Outbound WeChat explicit follow_up (NOT phone!) anchors V2 revision
  // =========================================================================
  const [wxReq] = await sql`
    SELECT v2_cmd_record_correspondence(${JSON.stringify({
      projectId, invitationId: invR1, direction: 'outbound', eventType: 'follow_up',
      channel: 'wechat', occurredAt: '2026-12-04T09:00:00+08:00',
      actorId: 'u_audit', actorName: '采购负责人', summary: '微信请厂家针对渣浆泵A降价重报',
      idempotencyKey: 'wx-req-1', payloadHash: 'h-wx-req-1',
    })}::jsonb) AS res
  `;
  const shaQuote2 = '3'.repeat(64);
  const quoteDoc2 = await testOriginal(sql, projectId, supplierId, '降价报价单V2.pdf', ['quote'], shaQuote2);
  const [inb2] = await sql`
    SELECT v2_cmd_record_correspondence(${JSON.stringify({
      projectId, invitationId: invR1, direction: 'inbound', eventType: 'inbound_files',
      requestId: wxReq.res.correspondenceId, channel: 'wechat', occurredAt: '2026-12-04T15:00:00+08:00',
      actorId: 'u_audit', actorName: '采购负责人', summary: '微信收到降价后 V2 报价单',
      documentLinks: [quoteDoc2], idempotencyKey: 'inb-2', payloadHash: 'h-inb-2',
    })}::jsonb) AS res
  `;
  const [pubV2] = await sql`
    SELECT v2_cmd_publish_checked(${JSON.stringify({
      projectId, proposalId: prop1Id, actorId: 'u_audit', actorName: '采购负责人',
      expectedLockVersion: 2, expectedPreviousVersionId: v1Id,
      publishMode: 'new_supplier_version', triggerType: 'clarification_revision',
      recordChangeReason: 'initial_entry', recordChangeNote: '微信降价至 18 万，技术协议未变',
      basedOnScopeCorrespondenceId: scopeAfterAppend, primaryCorrespondenceId: inb2.res.correspondenceId,
      requestId: wxReq.res.correspondenceId, currency: 'CNY', minorUnit: 2, coverTotalMinor: '18000000',
      idempotencyKey: 'pub-v2', payloadHash: 'h-v2',
      documentLinks: [quoteDoc2, techDoc1],
      lines: [{
        id: 'ln-a-2', lineNo: 1, responseType: 'offered', pricingRole: 'single_item',
        supplierItemName: '渣浆泵A', supplierSpecText: 'ZJ-100', quantityRaw: '2', quantityNum: '2', unit: '台',
        unitPriceDecimal: '90000', supplierLineTotalMinor: '18000000', sourceDocumentId: quoteDoc2.documentId,
        techNote: '碳化硅叶轮', conditionNote: '含底座',
        itemLinks: [{ projectItemId: itemAId, coverageRole: 'supply_primary', offeredQtyRaw: '2', offeredQtyNum: '2', offeredUnit: '台' }],
      }],
    })}::jsonb) AS res
  `;
  const v2Id = pubV2.res.versionId;
  assert.ok(v2Id, '微信明确要求的跟进往来须可作为新版报价锚点');

  // =========================================================================
  // Case 2: Internal blocking task wording edit MUST preserve blocking=true!
  // =========================================================================
  const [ln2] = await sql`SELECT id FROM quote_lines WHERE proposal_version_id = ${v2Id} LIMIT 1`;
  const [createTask] = await sql`
    SELECT v2_cmd_agreement_review(${JSON.stringify({
      projectId, invitationId: invR1, versionId: v2Id, lineId: ln2.id,
      action: 'task', scopeKind: 'internal_decision', question: '需核实套/台单位换算',
      context: { versionId: v2Id, lineId: ln2.id, blocking: true, kind: 'internal', pins: [] },
      expectedLockVersion: await getLock(invR1), actorId: 'u_audit', actorName: '采购负责人',
      idempotencyKey: 'mk-int-block', payloadHash: 'h-mk-int',
    })}::jsonb) AS res
  `;
  const intTaskId = createTask.res.id;
  const [taskBefore] = await sql`SELECT lock_version, review_context FROM clarifications WHERE id = ${intTaskId}`;
  assert.equal(taskBefore.review_context.blocking, true, '新建内部阻断待办须保留 blocking=true');

  // Edit wording ONLY (no blocking key sent) -> blocking MUST stay true!
  await sql`
    SELECT v2_cmd_agreement_review(${JSON.stringify({
      projectId, invitationId: invR1, versionId: v2Id,
      action: 'edit_task', taskId: intTaskId, expectedTaskLockVersion: taskBefore.lock_version,
      scopeKind: 'internal_decision', kind: 'internal', question: '需内部核实厂家套与设计台换算关系',
      expectedLockVersion: await getLock(invR1), actorId: 'u_audit', actorName: '采购负责人',
      idempotencyKey: 'ed-int-block', payloadHash: 'h-ed-int',
    })}::jsonb)
  `;
  const [taskAfter] = await sql`SELECT review_context FROM clarifications WHERE id = ${intTaskId}`;
  assert.equal(taskAfter.review_context.blocking, true, '仅修改文字绝不得静默解除内部阻断');
  const [lvlBlocked] = await sql`SELECT v2_review_level(l) AS lvl FROM quote_lines l WHERE id = ${ln2.id}`;
  assert.notEqual(lvlBlocked.lvl, 'normal', '被内部阻断待办挂钩的报价行仍须受阻断保护');

  // =========================================================================
  // Prepare 3 additional R1 tasks for carry-over + v2_qry_follow assertions:
  //   1) nonBlockTaskId: R1 non-blocking manual task on Pump A -> MUST carry into R2
  //   2) droppedItemTaskId: R1 task on Pump B (dropped in R2) -> MUST archive with dropped-item note
  //   3) repliedTaskId: R1 replied_pending_verify task on Pump A -> MUST preserve status & supplier_reply_summary in R2
  // =========================================================================
  const [createNonBlock] = await sql`
    SELECT v2_cmd_agreement_review(${JSON.stringify({
      projectId, invitationId: invR1, versionId: v2Id, lineId: ln2.id,
      action: 'task', scopeKind: 'supplier', question: '非阻断：请确认泵体防腐涂层颜色',
      context: { versionId: v2Id, lineId: ln2.id, blocking: false, kind: 'clarify', pins: [] },
      expectedLockVersion: await getLock(invR1), actorId: 'u_audit', actorName: '采购负责人',
      idempotencyKey: 'mk-nonblock-a', payloadHash: 'h-mk-nonblock-a',
    })}::jsonb) AS res
  `;
  const nonBlockTaskId = createNonBlock.res.id;

  const [createDropped] = await sql`
    SELECT v2_cmd_send_clarification(${JSON.stringify({
      projectId, invitationId: invR1, raisedOnVersionId: v2Id, sendNow: false,
      questions: [{ question: '备用泵B出口法兰标准确认', issueType: 'technical', targetItemIds: [itemBId] }],
      idempotencyKey: 'mk-dropped-b', payloadHash: 'h-mk-dropped-b',
    })}::jsonb) AS res
  `;
  const droppedItemTaskId = createDropped.res.clarificationIds[0];

  const [sendReplied] = await sql`
    SELECT v2_cmd_send_clarification(${JSON.stringify({
      projectId, invitationId: invR1, raisedOnVersionId: v2Id, sendNow: true,
      channel: 'wechat',
      actorName: '采购负责人', summary: '澄清泵A叶轮材质牌号',
      questions: [{ question: '请书面确认叶轮合金牌号', issueType: 'technical', targetItemIds: [itemAId] }],
      idempotencyKey: 'mk-replied-a', payloadHash: 'h-mk-replied-a',
    })}::jsonb) AS res
  `;
  const repliedTaskId = sendReplied.res.clarificationIds[0];
  const expectedReplySummary = '厂家微信回复：叶轮材质为 Cr26 高铬合金，附材质单';
  await sql`
    SELECT v2_cmd_record_correspondence(${JSON.stringify({
      projectId, invitationId: invR1, direction: 'inbound', eventType: 'clarification_in',
      requestId: sendReplied.res.correspondenceId, channel: 'wechat',
      actorId: 'u_audit', actorName: '采购负责人',
      summary: expectedReplySummary,
      answeredClarificationIds: [repliedTaskId],
      idempotencyKey: 'reply-clar-a', payloadHash: 'h-reply-clar-a',
    })}::jsonb)
  `;
  const [repliedCheck] = await sql`SELECT status, supplier_reply_summary FROM clarifications WHERE id = ${repliedTaskId}`;
  assert.equal(repliedCheck.status, 'replied_pending_verify');
  assert.equal(repliedCheck.supplier_reply_summary, expectedReplySummary);

  // =========================================================================
  // Case 8c: v2_qry_follow marks eliminated supplier eliminated=true & returns blocking per open task
  // =========================================================================
  const [followQry] = await sql`SELECT v2_qry_follow('u_audit', ${projectId}::uuid) AS rows`;
  const elimFollow = followQry.rows.find((r) => r.supplierId === elimSupplierId);
  const activeFollow = followQry.rows.find((r) => r.invitationId === invR1);
  assert.ok(elimFollow, 'v2_qry_follow 须返回已淘汰厂家记录');
  assert.equal(elimFollow.eliminated, true, '已淘汰厂家必须标记 eliminated=true');
  assert.equal(activeFollow.eliminated, false, '在询厂家必须标记 eliminated=false');
  const openById = new Map(activeFollow.open.map((t) => [t.id, t]));
  assert.equal(openById.get(intTaskId)?.blocking, true, 'v2_qry_follow open[] 须如实返回阻断待办 blocking=true');
  assert.equal(openById.get(nonBlockTaskId)?.blocking, false, 'v2_qry_follow open[] 须如实返回非阻断待办 blocking=false');
  assert.equal(openById.get(droppedItemTaskId)?.blocking, false);
  assert.equal(openById.get(repliedTaskId)?.blocking, false);
  assert.equal(openById.get(repliedTaskId)?.status, 'replied_pending_verify');

  // =========================================================================
  // Case 4b + 8a: v2_cmd_notice(action='clarification') succeeds AND is REJECTED as an anchor
  //               for both v2_cmd_record_correspondence and v2_cmd_publish_checked!
  // =========================================================================
  await sql`
    SELECT v2_cmd_clarification_action(${JSON.stringify({
      projectId, invitationId: invR1, action: 'send', channel: 'wechat',
      summary: '临时问询交付周期', newQuestions: ['请确认交付周期'],
      expectedLockVersion: await getLock(invR1), actorId: 'u_audit', actorName: '采购负责人',
      idempotencyKey: 'send-tmp-q', payloadHash: 'h-send-tmp',
    })}::jsonb) AS res
  `;
  const [tmpQ] = await sql`SELECT id, lock_version FROM clarifications WHERE invitation_id = ${invR1} AND question = '请确认交付周期'`;
  const [wdClar] = await sql`
    SELECT v2_cmd_notice(${JSON.stringify({
      projectId, invitationId: invR1, action: 'clarification',
      targetId: tmpQ.id, targetLock: tmpQ.lock_version,
      note: '经核实合同已有明确交期，撤回该澄清',
      expectedLockVersion: await getLock(invR1), actorId: 'u_audit', actorName: '采购负责人',
      idempotencyKey: 'wd-clar-1', payloadHash: 'h-wd-clar-1',
    })}::jsonb) AS res
  `;
  assert.equal(wdClar.res.ok, true);
  assert.ok(wdClar.res.id, 'v2_cmd_notice(clarification) 须正常返回通知往来 ID 且写入 invitation_id');

  // 8a-1: v2_cmd_record_correspondence MUST reject withdrawn clarification notice as requestId anchor!
  const shaQuoteBad = '8'.repeat(64);
  const quoteDocBad = await testOriginal(sql, projectId, supplierId, '错锚撤回通知报价.pdf', ['quote'], shaQuoteBad);
  await assert.rejects(
    sql`SELECT v2_cmd_record_correspondence(${JSON.stringify({
      projectId, invitationId: invR1, direction: 'inbound', eventType: 'inbound_files',
      requestId: wdClar.res.id, channel: 'wechat',
      actorId: 'u_audit', actorName: '采购负责人', summary: '试图挂靠撤回澄清通知的来件',
      documentLinks: [quoteDocBad], idempotencyKey: 'inb-bad-anchor', payloadHash: 'h-inb-bad-anchor',
    })}::jsonb)`,
    /我方要求/,
  );

  // 8a-2: v2_cmd_publish_checked (v2_check_response_request trigger) MUST ALSO reject withdrawn clarification notice!
  const [syntheticLegacyInb] = await sql`
    INSERT INTO correspondence (
      project_id, invitation_id, direction, event_type, delivery_status,
      request_id, occurred_at, channel, actor_name, summary
    ) VALUES (
      ${projectId}, ${invR1}, 'inbound', 'inbound_files', 'received',
      ${wdClar.res.id}, clock_timestamp() + interval '1 minute', 'wechat', '采购负责人', '模拟历史错锚撤回通知的来件'
    ) RETURNING id
  `;
  try {
    await assert.rejects(
      sql`SELECT v2_cmd_publish_checked(${JSON.stringify({
        projectId, proposalId: prop1Id, actorId: 'u_audit', actorName: '采购负责人',
        expectedLockVersion: 3, expectedPreviousVersionId: v2Id,
        publishMode: 'new_supplier_version', triggerType: 'clarification_revision',
        recordChangeReason: 'initial_entry', recordChangeNote: '试图锚定撤回澄清通知发布 V3',
        basedOnScopeCorrespondenceId: scopeAfterAppend, primaryCorrespondenceId: syntheticLegacyInb.id,
        requestId: wdClar.res.id, currency: 'CNY', minorUnit: 2, coverTotalMinor: '17500000',
        idempotencyKey: 'pub-bad-anchor', payloadHash: 'h-pub-bad-anchor',
        documentLinks: [quoteDocBad, techDoc1],
        lines: [{
          id: 'ln-bad', lineNo: 1, responseType: 'offered', pricingRole: 'single_item',
          supplierItemName: '渣浆泵A', supplierSpecText: 'ZJ-100', quantityRaw: '2', quantityNum: '2', unit: '台',
          unitPriceDecimal: '87500', supplierLineTotalMinor: '17500000', sourceDocumentId: quoteDocBad.documentId,
          itemLinks: [{ projectItemId: itemAId, coverageRole: 'supply_primary', offeredQtyRaw: '2', offeredQtyNum: '2', offeredUnit: '台' }],
        }],
      })}::jsonb)`,
      /请核对新的我方要求/,
    );
  } finally {
    await sql`DELETE FROM correspondence WHERE id = ${syntheticLegacyInb.id}`;
  }

  // =========================================================================
  // Case 8d: v2_cmd_open_next_round with notifyImmediately=true & enforceNextRoundLetter=true
  //          MUST reject non-letter channel or missing letter attachment inside SQL!
  // =========================================================================
  await assert.rejects(
    sql`SELECT v2_cmd_open_next_round(${JSON.stringify({
      projectId, sourceRoundId: roundR1,
      entries: [{ sourceInvitationId: invR1, expectedSourceScopeId: scopeAfterAppend }],
      notifyImmediately: true, enforceNextRoundLetter: true, channel: 'wechat',
      actorId: 'u_audit', actorName: '采购负责人',
      idempotencyKey: 'open-r2-bad-ch', payloadHash: 'h-r2-bad-ch',
    })}::jsonb)`,
    /正式书面发函/,
  );
  await assert.rejects(
    sql`SELECT v2_cmd_open_next_round(${JSON.stringify({
      projectId, sourceRoundId: roundR1,
      entries: [{ sourceInvitationId: invR1, expectedSourceScopeId: scopeAfterAppend }],
      notifyImmediately: true, enforceNextRoundLetter: true, channel: 'letter',
      actorId: 'u_audit', actorName: '采购负责人',
      idempotencyKey: 'open-r2-no-file', payloadHash: 'h-r2-no-file',
    })}::jsonb)`,
    /实发询价函附件/,
  );

  // =========================================================================
  // Case 4a: Open R2 draft -> discard -> re-open R2 cleanly (Pump A kept, Pump B dropped!)
  // =========================================================================
  const [r2Draft1] = await sql`
    SELECT v2_cmd_open_next_round(${JSON.stringify({
      projectId, sourceRoundId: roundR1,
      entries: [{ sourceInvitationId: invR1, expectedSourceScopeId: scopeAfterAppend }],
      notifyImmediately: false, channel: 'letter', actorId: 'u_audit', actorName: '采购负责人',
      idempotencyKey: 'open-r2-draft-1', payloadHash: 'h-r2d1',
    })}::jsonb) AS res
  `;
  const invR2First = r2Draft1.res.invitationIds[0];
  const [r2DraftCorr1] = await sql`SELECT id FROM correspondence WHERE invitation_id = ${invR2First} AND delivery_status = 'pending_notify'`;
  await sql`
    SELECT v2_cmd_notice(${JSON.stringify({
      projectId, invitationId: invR2First, action: 'discard',
      targetId: r2DraftCorr1.id, expectedLockVersion: await getLock(invR2First),
      actorId: 'u_audit', actorName: '采购负责人', idempotencyKey: 'discard-r2-1', payloadHash: 'h-disc-1',
    })}::jsonb)
  `;
  // Re-open R2 after discard with ONLY Pump A (dropping Pump B to test dropped-item archiving!)
  const [r2Draft2] = await sql`
    SELECT v2_cmd_adjusted_round(${JSON.stringify({
      projectId, sourceRoundId: roundR1,
      entries: [{
        sourceInvitationId: invR1, expectedSourceScopeId: scopeAfterAppend,
        adjustedItems: [{ projectItemId: itemAId }],
      }],
      notifyImmediately: false, channel: 'letter', actorId: 'u_audit', actorName: '采购负责人',
      idempotencyKey: 'open-r2-draft-2', payloadHash: 'h-r2d2',
    })}::jsonb) AS res
  `;
  const invR2 = r2Draft2.res.invitationIds[0];
  assert.equal(invR2, invR2First, '取消未发 R2 草稿后重开应安全复用该轮次空壳');
  const [r2DraftCorr2] = await sql`SELECT id, pending_scope_payload_json FROM correspondence WHERE invitation_id = ${invR2} AND delivery_status = 'pending_notify'`;

  // =========================================================================
  // Case 5b + Case 1 (R2 qty) + Case 3 & 8b (R1->R2 task carrying, dropped-item archiving, replied_pending_verify!)
  // =========================================================================
  await assert.rejects(
    sql`SELECT v2_cmd_confirm_scope_change(${JSON.stringify({
      projectId, invitationId: invR2, draftCorrespondenceId: r2DraftCorr2.id,
      expectedLockVersion: await getLock(invR2), channel: 'wechat',
      enforceNextRoundLetter: true, actorId: 'u_audit', actorName: '采购负责人',
      idempotencyKey: 'r2-confirm-bad', payloadHash: 'h-r2-bad',
    })}::jsonb)`,
    /正式书面发函/,
  );
  await assert.rejects(
    sql`SELECT v2_cmd_confirm_scope_change(${JSON.stringify({
      projectId, invitationId: invR2, draftCorrespondenceId: r2DraftCorr2.id,
      expectedLockVersion: await getLock(invR2), channel: 'letter',
      enforceNextRoundLetter: true, actorId: 'u_audit', actorName: '采购负责人',
      idempotencyKey: 'r2-confirm-nofile', payloadHash: 'h-r2-nofile',
    })}::jsonb)`,
    /实发询价函附件/,
  );

  // Confirm R2 draft WITH formal letter attachment + deterministic caller payloadHash!
  const r2Letter = await testOriginal(sql, projectId, supplierId, '第2轮询价函.pdf', ['rfq_outbound'], '5'.repeat(64));
  const r2ConfirmPayload = {
    projectId, invitationId: invR2, draftCorrespondenceId: r2DraftCorr2.id,
    expectedLockVersion: await getLock(invR2), channel: 'letter',
    occurredAt: '2026-12-06T09:00:00+08:00',
    documentLinks: [r2Letter], enforceNextRoundLetter: true,
    actorId: 'u_audit', actorName: '采购负责人',
    idempotencyKey: 'r2-confirm-ok', payloadHash: 'h-r2-ok-stable',
  };
  const [r2Confirmed] = await sql`SELECT v2_cmd_confirm_scope_change(${JSON.stringify(r2ConfirmPayload)}::jsonb) AS res`;
  assert.equal(r2Confirmed.res.replayed, false);
  const r2ScopeId = r2Confirmed.res.correspondenceId;

  // Retry after pending_scope_payload_json was cleared MUST replay cleanly!
  const [r2Replay] = await sql`SELECT v2_cmd_confirm_scope_change(${JSON.stringify(r2ConfirmPayload)}::jsonb) AS res`;
  assert.equal(r2Replay.res.replayed, true, '草稿确认后网络重试必须干净幂等回放');

  // Verify Case 1 on R2: Pump A inquiry_quantity is STILL 2 (NOT 4), and Pump B is NOT in R2 scope!
  const r2ScopeRows = await sql`SELECT project_item_id, inquiry_quantity FROM scope_items WHERE correspondence_id = ${r2ScopeId}`;
  assert.equal(r2ScopeRows.length, 1);
  assert.equal(r2ScopeRows[0].project_item_id, itemAId);
  assert.equal(r2ScopeRows[0].inquiry_quantity, '2', '升第 2 轮（含 adjustedItems）后 A 的询价数量仍须保持 2 台');

  // Verify Case 3 & 8b:
  // 1) R1 open task count is 0 (no zombie!)
  const [r1OpenCnt] = await sql`SELECT count(*)::int AS n FROM clarifications WHERE invitation_id = ${invR1} AND status NOT IN ('resolved', 'accepted_deviation')`;
  assert.equal(r1OpenCnt.n, 0, '进入第 2 轮后，第 1 轮旧待办应已归档结转，不留僵尸计数');

  // 2) Dropped Pump B task on R1 was archived with the dropped-item note and NOT carried into R2
  const [droppedR1] = await sql`SELECT status, resolution_note, review_context FROM clarifications WHERE id = ${droppedItemTaskId}`;
  assert.equal(droppedR1.status, 'resolved');
  assert.match(droppedR1.resolution_note ?? '', /关联设备未纳入新一轮范围/);
  assert.equal(droppedR1.review_context.decision, 'superseded_by_next_round');

  // 3) Pump A non-blocking task on R1 was CARRIED (NOT closed as "未纳入新一轮范围")
  const [nonBlockR1] = await sql`SELECT status, resolution_note, review_context FROM clarifications WHERE id = ${nonBlockTaskId}`;
  assert.equal(nonBlockR1.status, 'resolved');
  assert.equal(nonBlockR1.review_context.decision, 'carried_to_next_round');
  assert.doesNotMatch(nonBlockR1.resolution_note ?? '', /未纳入新一轮范围/);

  // 4) R2 carried tasks: blocking task + non-blocking task + replied_pending_verify task (3 total, dropped item excluded)
  const r2Carried = await sql`
    SELECT id, status, supplier_reply_summary, review_context
    FROM clarifications
    WHERE invitation_id = ${invR2} AND status NOT IN ('resolved', 'accepted_deviation')
  `;
  assert.equal(r2Carried.length, 3, 'R2 应结转 Pump A 全部 3 条未决待办（阻断 + 非阻断 + 已回复待核实），不结转被剔除的 Pump B 待办');
  const r2ByOrigin = new Map(r2Carried.map((row) => [row.review_context?.carriedFromClarificationId, row]));

  const r2BlockingTask = r2ByOrigin.get(intTaskId);
  assert.ok(r2BlockingTask, 'R1 阻断待办须结转到 R2');
  assert.equal(r2BlockingTask.review_context.blocking, true);

  const r2NonBlockTask = r2ByOrigin.get(nonBlockTaskId);
  assert.ok(r2NonBlockTask, 'R1 Pump A 非阻断手工待办须结转到 R2');
  assert.equal(r2NonBlockTask.status, 'open');
  assert.equal(r2NonBlockTask.review_context.blocking, false);

  const r2RepliedTask = r2ByOrigin.get(repliedTaskId);
  assert.ok(r2RepliedTask, 'R1 已回复待核实待办须结转到 R2');
  assert.equal(r2RepliedTask.status, 'replied_pending_verify', '已回复待核实待办结转后必须保留 replied_pending_verify 状态');
  assert.equal(
    r2RepliedTask.supplier_reply_summary,
    expectedReplySummary,
    '已回复待核实待办结转后必须完整保留 supplier_reply_summary',
  );
  assert.equal(r2ByOrigin.get(droppedItemTaskId), undefined, '被剔除设备的旧待办不得结转入 R2');

  // =========================================================================
  // Case 6 (New): No-Tech-Review Award & Blocker Verification
  //   - Publish verified R2 V1 quote with ZERO review_records rows
  //   - Verify unresolved blocking task REJECTS v2_cmd_verified_awards
  //   - Resolve ONLY blocking task (keep non-blocking tasks open & 0 review_records)
  //   - Verify v2_cmd_verified_awards SUCCEEDS cleanly!
  // =========================================================================
  const [propR2] = await sql`
    SELECT v2_cmd_create_proposal(${JSON.stringify({
      projectId, invitationId: invR2, proposalCode: 'S1', title: 'R2主方案',
    })}::jsonb) AS res
  `;
  const propR2Id = propR2.res.id;
  const shaR2Quote = '6'.repeat(64);
  const r2QuoteDoc = await testOriginal(sql, projectId, supplierId, 'R2降价报价单.pdf', ['quote'], shaR2Quote);
  const [r2Inb] = await sql`
    SELECT v2_cmd_record_correspondence(${JSON.stringify({
      projectId, invitationId: invR2, direction: 'inbound', eventType: 'inbound_files',
      requestId: r2ScopeId, channel: 'wechat', occurredAt: '2026-12-07T10:00:00+08:00',
      actorId: 'u_audit', actorName: '采购负责人', summary: '收到 R2 首报',
      documentLinks: [r2QuoteDoc, techDoc1], idempotencyKey: 'r2-inb-1', payloadHash: 'h-r2-inb-1',
    })}::jsonb) AS res
  `;
  const origR2 = {
    documentId: r2QuoteDoc.documentId, sha256: shaR2Quote, currency: 'CNY', minorUnit: 2,
    coverTotalMinor: '16000000', totalMinor: '16000000',
    segments: [{ prefix: '第1页', count: 1, zeroCount: 0 }],
    rows: [{ order: 1, code: 'P-01', documentId: r2QuoteDoc.documentId, location: '第1页', quantity: '2', unitPrice: '80000', amountMinor: '16000000' }],
  };
  const origHashR2 = 'orig-hash-r2';
  const prevTokR2 = 'prv_r2_' + randomUUID().slice(0, 8);
  const prevHashR2 = 'b'.repeat(64);
  await sql`
    INSERT INTO command_receipts(project_id, command_type, idempotency_key, payload_hash, response_json)
    VALUES (${projectId}, 'operation_preview', ${prevTokR2}, ${prevHashR2}, ${JSON.stringify({
      actorId: 'u_audit', operationType: 'quote_publish_verified', expiresAt: new Date(Date.now() + 600000).toISOString(),
    })}::jsonb)
  `;
  const r2PubPayload = {
    projectId, proposalId: propR2Id, actorId: 'u_audit', actorName: '采购负责人',
    expectedLockVersion: 1, expectedPreviousVersionId: null, originalHash: origHashR2,
    publishMode: 'new_supplier_version', triggerType: 'initial_quote',
    basedOnScopeCorrespondenceId: r2ScopeId, primaryCorrespondenceId: r2Inb.res.correspondenceId,
    requestId: r2ScopeId, currency: 'CNY', minorUnit: 2, coverTotalMinor: '16000000',
    idempotencyKey: 'r2-v1', payloadHash: 'h-r2-v1',
    documentLinks: [r2QuoteDoc, techDoc1],
    lines: [{
      id: 'r2-ln-a', lineNo: 1, responseType: 'offered', pricingRole: 'single_item',
      supplierItemName: '渣浆泵A', supplierSpecText: 'ZJ-100', quantityRaw: '2', quantityNum: '2', unit: '台',
      unitPriceDecimal: '80000', supplierLineTotalMinor: '16000000', sourceDocumentId: r2QuoteDoc.documentId,
      itemLinks: [{ projectItemId: itemAId, coverageRole: 'supply_primary', offeredQtyRaw: '2', offeredQtyNum: '2', offeredUnit: '台' }],
    }],
    receipt: {
      invitationLock: await getLock(invR2),
      documents: [
        { id: r2QuoteDoc.documentId, sha256: shaR2Quote, kind: 'quote', pages: 1 },
        { id: techDoc1.documentId, sha256: shaTech1, kind: 'technical', pages: 1 },
      ],
      origins: [{ lineNo: 1, order: 1, code: 'P-01', kind: 'matched', originalMinor: '16000000' }],
      fields: [], issues: [], suggestions: [],
    },
  };
  const [r2Commit] = await sql`
    SELECT v2_cmd_commit_quote_with_preview(
      ${JSON.stringify({ projectId, previewToken: prevTokR2, operationType: 'quote_publish_verified', actorId: 'u_audit', payloadHash: prevHashR2, commitIdempotencyKey: 'r2-v1' })}::jsonb,
      ${JSON.stringify(r2PubPayload)}::jsonb,
      ${JSON.stringify({ actorId: 'u_audit', originalKey: propR2Id + ':' + shaR2Quote, autoRegisterOriginal: { original: origR2, payloadHash: origHashR2 } })}::jsonb
    ) AS res
  `;
  const r2V1Id = r2Commit.res.result.versionId;
  assert.ok(r2V1Id);

  const [revCountBefore] = await sql`SELECT count(*)::int AS n FROM review_records WHERE project_id = ${projectId}`;
  assert.equal(revCountBefore.n, 0, '全程必须保持 0 条 review_records 技审结论记录');

  const [r2Line] = await sql`SELECT id, v2_review_level(quote_lines) AS lvl FROM quote_lines WHERE proposal_version_id = ${r2V1Id}`;
  assert.notEqual(r2Line.lvl, 'normal', 'R2 仅降价未解决结转的阻断待办，报价行仍必须处于阻断态');

  const awardCmd = {
    projectId, actorId: 'u_audit', idempotencyKey: 'award-r2-blocked', payloadHash: 'h-award-r2-blocked',
    changes: [{
      action: 'lock',
      versionId: r2V1Id,
      entries: [{ itemId: itemAId, lineId: r2Line.id, revisionId: itemARevId, qty: '2' }],
    }],
  };
  await assert.rejects(
    sql`SELECT v2_cmd_verified_awards(${JSON.stringify(awardCmd)}::jsonb)`,
    /未找到对应有效报价行/,
    '存在未决阻断待办时 v2_cmd_verified_awards 仍必须拦截定标',
  );

  // Resolve ONLY the blocking task; keep the two non-blocking technical tasks open & ZERO review_records rows!
  await sql`
    UPDATE clarifications
    SET status = 'resolved',
        resolved_at = CURRENT_TIMESTAMP,
        resolved_by = 'u_audit',
        resolution_note = '内部核实套/台单位换算无误，解除阻断',
        review_context = review_context || '{"decision":"satisfied"}'::jsonb,
        lock_version = lock_version + 1
    WHERE id = ${r2BlockingTask.id}
  `;
  const [r2LineCleared] = await sql`SELECT v2_review_level(quote_lines) AS lvl FROM quote_lines WHERE id = ${r2Line.id}`;
  assert.equal(r2LineCleared.lvl, 'normal', '解除阻断待办后报价行应恢复 normal（非阻断待办不阻断定标）');

  const [awardOk] = await sql`
    SELECT v2_cmd_verified_awards(${JSON.stringify({
      ...awardCmd,
      idempotencyKey: 'award-r2-ok',
      payloadHash: 'h-award-r2-ok',
    })}::jsonb) AS res
  `;
  assert.equal(Array.isArray(awardOk.res), true, '零 review_records 且无阻断待办时，已核验报价应顺畅完成定标锁定');
  assert.equal(awardOk.res[0].amount, '16000000');

  const [revCountAfter] = await sql`SELECT count(*)::int AS n FROM review_records WHERE project_id = ${projectId}`;
  assert.equal(revCountAfter.n, 0, '定标完成时仍为 0 条 review_records');

  // =========================================================================
  // Case 8 (0051): 清单外另报项原单入库（v1 含 Pump B + 旧工艺已取消 J2/J4）->
  // 发出澄清 -> 登记回复 -> 厂家扣除后发 v2 -> 不死锁、自动办结原待澄清、保留 v1
  // =========================================================================
  const oolSupId = randomUUID();
  supplierIds.push(oolSupId);
  await sql`
    INSERT INTO suppliers (id, code, name, short_name)
    VALUES (${oolSupId}, ${'SUP-OOL-' + runId}, ${'清单外测试厂 ' + runId}, ${'外项厂'})
  `;
  await sql`
    INSERT INTO project_suppliers (project_id, supplier_id, participation_status)
    VALUES (${projectId}, ${oolSupId}, 'active')
  `;
  const [oolRfq] = await sql`
    SELECT v2_cmd_create_rfq_and_invite(${JSON.stringify({
      projectId, eventKey: 'EV-OOL', title: '清单外测试询价', roundNo: 1,
      supplierIds: [oolSupId],
      initialItems: [{ projectItemId: itemAId, inquiryQuantity: '2' }],
      notifyImmediately: true, ownerUserId: 'u_audit', ownerName: '采购负责人',
      occurredAt: '2026-12-01T08:00:00+08:00',
      idempotencyKey: 'ool-rfq-r1', payloadHash: 'h-ool-rfq-r1',
    })}::jsonb) AS res
  `;
  const [oolInvRow] = await sql`
    SELECT id, current_scope_correspondence_id FROM rfq_invitations WHERE round_id = ${oolRfq.res.roundId} AND supplier_id = ${oolSupId}
  `;
  const oolInvId = oolInvRow.id;
  const oolScopeId = oolInvRow.current_scope_correspondence_id;
  const [oolProp] = await sql`
    INSERT INTO supplier_proposals (project_id, invitation_id, proposal_code, title, status)
    VALUES (${projectId}, ${oolInvId}, 'S1', '主方案', 'active')
    RETURNING id
  `;
  const oolPropId = oolProp.id;
  const oolDoc1Id = randomUUID();
  const oolSha1 = '4'.repeat(64);
  await sql`
    INSERT INTO documents (id, project_id, supplier_id, doc_scope, file_name, file_ext, storage_path, file_size, content_sha256, contains_price)
    VALUES (${oolDoc1Id}, ${projectId}, ${oolSupId}, 'project', 'ool-v1.pdf', 'pdf', '/test/ool-v1.pdf', 1200, ${oolSha1}, true)
  `;
  const [oolIn1] = await sql`
    SELECT v2_cmd_record_correspondence(${JSON.stringify({
      projectId, invitationId: oolInvId, requestId: oolScopeId, direction: 'inbound',
      eventType: 'inbound_files', channel: 'wechat', summary: '收到含旧工艺 J2/J4 首报 679.30 万',
      occurredAt: new Date(Date.now() + 60_000).toISOString(),
      documentLinks: [{ documentId: oolDoc1Id, purposes: ['quote', 'tech_agreement'] }],
      idempotencyKey: 'ool-in-1', payloadHash: 'h-ool-in-1',
    })}::jsonb) AS res
  `;
  const oolOrig1 = {
    documentId: oolDoc1Id, sha256: oolSha1, currency: 'CNY', minorUnit: 2,
    coverTotalMinor: '30500000', totalMinor: '30500000',
    segments: [{ prefix: '第1页', count: 2, zeroCount: 0 }],
    rows: [
      { documentId: oolDoc1Id, order: 1, location: '第1页第1行', code: 'P-01', quantity: '2', unitPrice: '100000', amountMinor: '20000000' },
      { documentId: oolDoc1Id, order: 2, location: '第1页第2行', code: 'QY-JKTS-YLJ-J2/J4', quantity: '3', unitPrice: '35000', amountMinor: '10500000' },
    ],
  };
  await sql`
    INSERT INTO command_receipts (project_id, command_type, idempotency_key, payload_hash, response_json)
    VALUES (${projectId}, 'quote_original', ${oolPropId + ':' + oolSha1}, 'h-ool-orig-1', ${JSON.stringify({ original: oolOrig1 })}::jsonb)
  `;
  const oolV1Payload = {
    projectId, proposalId: oolPropId, actorId: 'u_audit', actorName: '采购负责人',
    expectedLockVersion: 1, idempotencyKey: 'ool-pub-v1', payloadHash: 'h-ool-pub-v1',
    originalHash: 'h-ool-orig-1', publishMode: 'new_supplier_version',
    primaryCorrespondenceId: oolIn1.res.correspondenceId, requestId: oolScopeId,
    basedOnScopeCorrespondenceId: oolScopeId, currency: 'CNY', minorUnit: 2,
    coverTotalMinor: '30500000',
    documentLinks: [{ documentId: oolDoc1Id, purposes: ['quote', 'tech_agreement'] }],
    lines: [
      {
        lineNo: 1, sourceDocumentId: oolDoc1Id, sourcePageRef: '第1页第1行',
        supplierItemName: '渣浆泵 A', supplierSpecText: 'ZGB-100', responseType: 'offered',
        pricingRole: 'single_item', quantityRaw: '2', quantityNum: '2', unit: '台',
        unitPriceDecimal: '100000', supplierLineTotalMinor: '20000000', deviationLevel: 'normal',
        itemLinks: [{ projectItemId: itemAId, coverageRole: 'supply_primary', offeredQtyRaw: '2', offeredQtyNum: '2', offeredUnit: '台' }],
      },
      {
        lineNo: 2, sourceDocumentId: oolDoc1Id, sourcePageRef: '第1页第2行',
        supplierItemName: '搅拌槽（双叶轮）', supplierSpecText: 'XB2000×2000', responseType: 'offered',
        pricingRole: 'single_item', quantityRaw: '3', quantityNum: '3', unit: '台',
        unitPriceDecimal: '35000', supplierLineTotalMinor: '10500000', deviationLevel: 'normal',
        itemLinks: [],
      },
    ],
    receipt: {
      invitationLock: await getLock(oolInvId),
      documents: [{ id: oolDoc1Id, sha256: oolSha1, kind: 'combined', pages: 1 }],
      origins: [
        { lineNo: 1, order: 1, code: 'P-01', kind: 'matched', originalMinor: '20000000' },
        { lineNo: 2, order: 2, code: 'QY-JKTS-YLJ-J2/J4', kind: 'previous', partKind: 'outside', originalMinor: '10500000', note: '旧工艺已取消双叶轮搅拌槽，待厂家核减' },
      ],
      fields: [{ id: 'f-p1', lineNo: 1, group: 'supply', label: '供货', value: '含主机', pins: [{ documentId: oolDoc1Id, page: 1 }] }],
      suggestions: [],
      issues: [{
        issueKey: 'ool-j2j4', kind: 'clarify', scopeKind: 'supplier', group: 'supply',
        title: '原报含旧工艺已取消搅拌槽 J2/J4，待核减重报',
        question: '请扣除已取消的双叶轮搅拌槽 10.50 万元并重报新版。',
        requirement: '现行清单已取消双叶轮搅拌槽', response: '原报第 2 行列 J2/J4 共 10.50 万',
        impact: '不参与单机比价，须核减', blocking: true, lineNos: [2], itemIds: [],
        pins: [{ documentId: oolDoc1Id, page: 1 }],
      }],
    },
  };
  const [oolV1Res] = await sql`
    SELECT v2_cmd_verified_publish(
      ${JSON.stringify(oolV1Payload)}::jsonb,
      ${JSON.stringify({ actorId: 'u_audit', originalKey: oolPropId + ':' + oolSha1 })}::jsonb,
      false
    ) AS res
  `;
  const oolV1Id = oolV1Res.res.versionId;
  const oolClarId = oolV1Res.res.issueTasks['ool-j2j4'];
  assert.ok(oolV1Id && oolClarId, 'v1 清单外另报项应成功入库并生成行级待澄清');

  // Verify Pump A itself is NOT blocked by the out-of-list row's line-only clarification
  const [pumpALineV1] = await sql`SELECT v2_review_level(quote_lines) AS lvl FROM quote_lines WHERE proposal_version_id = ${oolV1Id} AND line_no = 1`;
  assert.equal(pumpALineV1.lvl, 'normal', '正常设备行不应被清单外另报项待澄清误伤阻断');

  // Send clarification -> receive deducted v2 reply -> publish v2 without old issueKey
  const [oolClarOut] = await sql`
    SELECT v2_cmd_clarification_action(${JSON.stringify({
      projectId, invitationId: oolInvId, action: 'send', channel: 'wechat',
      summary: '请扣除 J2/J4 并重报新版', actorId: 'u_audit', actorName: '采购负责人',
      expectedLockVersion: await getLock(oolInvId), idempotencyKey: 'ool-clar-send', payloadHash: 'h-ool-clar-send',
      issues: [{ id: oolClarId, lockVersion: 1 }],
    })}::jsonb) AS res
  `;
  const oolClarOutId = oolClarOut.res.id;
  const oolDoc2Id = randomUUID();
  const oolSha2 = '5'.repeat(64);
  await sql`
    INSERT INTO documents (id, project_id, supplier_id, doc_scope, file_name, file_ext, storage_path, file_size, content_sha256, contains_price)
    VALUES (${oolDoc2Id}, ${projectId}, ${oolSupId}, 'project', 'ool-v2.pdf', 'pdf', '/test/ool-v2.pdf', 1100, ${oolSha2}, true)
  `;
  const [oolIn2] = await sql`
    SELECT v2_cmd_record_correspondence(${JSON.stringify({
      projectId, invitationId: oolInvId, requestId: oolClarOutId, direction: 'inbound',
      eventType: 'inbound_files', channel: 'wechat', summary: '厂家已扣除 J2/J4 重发新版 20.00 万',
      occurredAt: new Date(Date.now() + 120_000).toISOString(),
      answeredClarificationIds: [oolClarId],
      documentLinks: [{ documentId: oolDoc2Id, purposes: ['quote', 'tech_agreement'] }],
      idempotencyKey: 'ool-in-2', payloadHash: 'h-ool-in-2',
    })}::jsonb) AS res
  `;
  const oolOrig2 = {
    documentId: oolDoc2Id, sha256: oolSha2, currency: 'CNY', minorUnit: 2,
    coverTotalMinor: '20000000', totalMinor: '20000000',
    segments: [{ prefix: '第1页', count: 1, zeroCount: 0 }],
    rows: [{ documentId: oolDoc2Id, order: 1, location: '第1页第1行', code: 'P-01', quantity: '2', unitPrice: '100000', amountMinor: '20000000' }],
  };
  await sql`
    INSERT INTO command_receipts (project_id, command_type, idempotency_key, payload_hash, response_json)
    VALUES (${projectId}, 'quote_original', ${oolPropId + ':' + oolSha2}, 'h-ool-orig-2', ${JSON.stringify({ original: oolOrig2 })}::jsonb)
  `;
  const oolV2Payload = {
    projectId, proposalId: oolPropId, actorId: 'u_audit', actorName: '采购负责人',
    expectedLockVersion: 2, expectedPreviousVersionId: oolV1Id,
    recordChangeNote: '厂家扣除旧工艺 J2/J4 后重报新版',
    idempotencyKey: 'ool-pub-v2', payloadHash: 'h-ool-pub-v2',
    originalHash: 'h-ool-orig-2', publishMode: 'new_supplier_version',
    triggerType: 'clarification_revision',
    primaryCorrespondenceId: oolIn2.res.correspondenceId, requestId: oolClarOutId,
    basedOnScopeCorrespondenceId: oolScopeId, answeredClarificationIds: [oolClarId],
    currency: 'CNY', minorUnit: 2, coverTotalMinor: '20000000',
    documentLinks: [{ documentId: oolDoc2Id, purposes: ['quote', 'tech_agreement'] }],
    lines: [{
      lineNo: 1, sourceDocumentId: oolDoc2Id, sourcePageRef: '第1页第1行',
      supplierItemName: '渣浆泵 A', supplierSpecText: 'ZGB-100', responseType: 'offered',
      pricingRole: 'single_item', quantityRaw: '2', quantityNum: '2', unit: '台',
      unitPriceDecimal: '100000', supplierLineTotalMinor: '20000000', deviationLevel: 'normal',
      itemLinks: [{ projectItemId: itemAId, coverageRole: 'supply_primary', offeredQtyRaw: '2', offeredQtyNum: '2', offeredUnit: '台' }],
    }],
    receipt: {
      invitationLock: await getLock(oolInvId),
      documents: [{ id: oolDoc2Id, sha256: oolSha2, kind: 'combined', pages: 1 }],
      origins: [{ lineNo: 1, order: 1, code: 'P-01', kind: 'matched', originalMinor: '20000000' }],
      fields: [{ id: 'f-p1-v2', lineNo: 1, group: 'supply', label: '供货', value: '含主机', pins: [{ documentId: oolDoc2Id, page: 1 }] }],
      suggestions: [], issues: [],
    },
  };
  const [oolV2Res] = await sql`
    SELECT v2_cmd_verified_publish(
      ${JSON.stringify(oolV2Payload)}::jsonb,
      ${JSON.stringify({ actorId: 'u_audit', originalKey: oolPropId + ':' + oolSha2 })}::jsonb,
      false
    ) AS res
  `;
  const oolV2Id = oolV2Res.res.versionId;
  assert.ok(oolV2Id && oolV2Id !== oolV1Id, 'v2 核减清单外另报项后应顺利入库、不触发旧行死锁');
  const [oolClarAfter] = await sql`SELECT status, review_context->>'decision' AS decision FROM clarifications WHERE id = ${oolClarId}`;
  assert.equal(oolClarAfter.status, 'resolved', 'v2 入库后原清单外待澄清应自动办结');
  assert.equal(oolClarAfter.decision, 'satisfied');
  const [oolPropAfter] = await sql`SELECT latest_version_id FROM supplier_proposals WHERE id = ${oolPropId}`;
  assert.equal(oolPropAfter.latest_version_id, oolV2Id);
  const oolVers = await sql`SELECT id FROM proposal_versions WHERE proposal_id = ${oolPropId}`;
  assert.equal(oolVers.length, 2, '历史 v1 与新版 v2 必须同时保留');

  console.log('ALL DUAL-AUDIT, 0049 & 0051 OUT-OF-LIST REAL-PG SOURCING ACCEPTANCE CASES PASSED!');
} finally {
  try {
    if (projectId) await sql`DELETE FROM purchase_awards WHERE project_id = ${projectId}`;
    if (projectId) await sql`SELECT v2_cmd_delete_project(${projectId}::uuid)`;
    for (const sid of supplierIds) await sql`DELETE FROM suppliers WHERE id = ${sid}`;
  } finally {
    await sql.end();
  }
}
