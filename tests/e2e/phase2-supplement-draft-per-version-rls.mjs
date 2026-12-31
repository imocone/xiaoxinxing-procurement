/**
 * Real-PostgreSQL E2E acceptance test for Phase 2 (0062):
 *  1) Inbound-only supDocCounts: outbound inquiry letters (with supplier_id) do NOT count as "收1件 · 待录价",
 *     while genuine inbound received files & unlinked price files DO count.
 *  2) Honest fresh-quote v2 without tech agreement + supplement tech agreement in-place (v2 stays v2, NOT v3!):
 *     - v1 has [quote1, tech1], a human-dismissed (`mistake`) issue K1, a line-only blocking fee issue K_fee, and a manual task.
 *     - scope_change -> receive quote2 only (no tech agreement) -> publish v2:
 *       * Succeeds cleanly (NOT blocked by had_tech OR by v1's old line-only K_fee!)
 *       * Option A: v1's K1 stays untouched (`resolved`/`mistake`), v2's K1 creates a clean independent `open` row on v2!
 *       * Awarding v2 is STILL blocked until tech agreement is supplemented!
 *     - Save server draft -> verify publish blocks while draft exists -> clear server draft via save_quote_draft(null) -> succeeds!
 *     - Add manual task M2 on v2 (rev 1) -> receive corr_tech2 with tech2.pdf -> supplement via internal_revision + doc_supplement:
 *       * Changing price during doc_supplement REJECTS!
 *       * Unchanged price SUCCEEDS with supplierVersionNo=2 (STILL v2!), entryRevision=2!
 *       * missing_technical_agreement auto-resolves!
 *       * Manual task M2 migrates intact to v2 (rev 2)!
 *       * workbench_tree.versions[*].supplementReceiptIds includes corr_tech2!
 *       * Awarding v2 (rev 2) now SUCCEEDS after clearing blocking tasks!
 *  3) Historical read-only locks across all 4 clarification write commands:
 *     - v2_cmd_clarification_action, v2_cmd_agreement_review(edit_task), v2_cmd_notice, v2_cmd_resolve_clarification
 *       ALL reject mutating historical v1 tasks/letters!
 *     - workbench_tree marks v1's clarification_out with historical=true!
 *  4) Unified active-todo counts across overview_bundle, workbench_tree, review_tasks(global), clarifications_bundle(global).
 */
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import dotenv from 'dotenv';
import postgres from 'postgres';

dotenv.config({ path: '.env.local' });

assert.equal(process.env.FORCE_DB_BRANCH, 'dev', '仅允许在开发库运行写入测试');
const dbUrl = process.env.SUDA_DATABASE_URL || process.env.FORCE_DB_CONNECT_URL;
assert.ok(dbUrl, 'Missing SUDA_DATABASE_URL in .env.local');
const sql = postgres(dbUrl, { prepare: false, max: 3 });

const sha = (s) => createHash('sha256').update(s).digest('hex');

let projectId = null;
const supplierIds = [];

async function run() {
  const runId = randomUUID().slice(0, 8);
  const actorId = `u_p2_${runId}`;
  const actorName = '采购员P2';

  const [proj] = await sql`
    INSERT INTO projects (code, name, status)
    VALUES (${'P2-' + runId}, ${'Phase2实库验收-' + runId}, 'active')
    RETURNING id
  `;
  projectId = proj.id;

  await sql`
    INSERT INTO project_members (project_id, user_id, user_name, role, can_view_price)
    VALUES (${projectId}, ${actorId}, ${actorName}, 'owner', true)
  `;

  // Create 3 suppliers: SupA (main lifecycle), SupB (outbound-only -> must be 0 supDocCount), SupC (eliminated / closed todo filter)
  const mkSup = async (suffix, name) => {
    const [s] = await sql`
      INSERT INTO suppliers (code, name, short_name)
      VALUES (${'P2S-' + suffix + '-' + runId}, ${name}, ${name})
      RETURNING id
    `;
    supplierIds.push(s.id);
    await sql`
      INSERT INTO project_suppliers (project_id, supplier_id, participation_status)
      VALUES (${projectId}, ${s.id}, 'active')
    `;
    return s.id;
  };
  const supA = await mkSup('A', '主测摇床厂');
  const supB = await mkSup('B', '未回函凯瑞厂');
  const supC = await mkSup('C', '淘汰对照厂');

  // Create 2 demand items (Item1 浮选机, Item2 摇床)
  const mkItem = async (code, name, qty) => {
    const [it] = await sql`
      INSERT INTO project_items (project_id, item_code, item_kind, item_role, status, sort_order)
      VALUES (${projectId}, ${code}, 'demand', 'main', 'active', 1)
      RETURNING id
    `;
    const [rev] = await sql`
      INSERT INTO item_requirement_revisions (project_id, project_item_id, revision_no, name, quantity_raw, quantity_num, unit)
      VALUES (${projectId}, ${it.id}, 1, ${name}, ${qty + '台'}, ${qty}, '台')
      RETURNING id
    `;
    await sql`UPDATE project_items SET current_revision_id = ${rev.id} WHERE id = ${it.id}`;
    return { id: it.id, revId: rev.id, code };
  };
  const item1 = await mkItem('P2-FXJ', '浮选机', '2');
  const item2 = await mkItem('P2-YC', '6-S摇床', '4');

  // =========================================================================
  // 1) Test outbound-only inquiry letter NOT counted in supDocCounts (凯瑞环保 bug)
  // =========================================================================
  const [rfqB] = await sql`
    SELECT v2_cmd_create_rfq_and_invite(${JSON.stringify({
      projectId, eventKey: 'EV-B', title: '凯瑞询价', supplierIds: [supB],
      initialItems: [{ projectItemId: item1.id, inquiryQuantity: '2' }],
      notifyImmediately: true, ownerUserId: actorId, ownerName: actorName,
      idempotencyKey: `rfq-b-${runId}`, payloadHash: `h-rfq-b-${runId}`,
    })}::jsonb) AS res
  `;
  const invB = rfqB.res.invitationIds[0];
  const [scopeB] = await sql`SELECT current_scope_correspondence_id AS id FROM rfq_invitations WHERE id = ${invB}`;

  // Upload outbound RFQ PDF with supplier_id = supB and link to outbound initial_rfq correspondence
  const [outDocB] = await sql`
    INSERT INTO documents (project_id, supplier_id, doc_scope, file_name, file_ext, storage_path, file_size, content_sha256, contains_price)
    VALUES (${projectId}, ${supB}, 'project', '设备采购询价函_未回函凯瑞厂.pdf', 'pdf', ${'procurement/' + projectId + '/rfq-b.pdf'}, 5000, ${sha('rfq-b-' + runId)}, false)
    RETURNING id
  `;
  await sql`
    INSERT INTO document_links (project_id, document_id, correspondence_id, link_purposes_json)
    VALUES (${projectId}, ${outDocB.id}, ${scopeB.id}, '["rfq_outbound"]'::jsonb)
  `;

  const [treeBefore] = await sql`SELECT v2_qry_workbench_tree(${projectId}::uuid, ${actorId}) AS res`;
  const supBDocEntry = treeBefore.res.supDocCounts.find((x) => x.supplierId === supB);
  assert.equal(supBDocEntry, undefined, '仅有我方发出询价函时 supDocCounts 必须为 0（绝不误显 收1件·待录价）');

  // Now upload an unlinked contains_price=true supplier quote for supB -> MUST count as 1
  const [unlinkedPriceB] = await sql`
    INSERT INTO documents (project_id, supplier_id, doc_scope, file_name, file_ext, storage_path, file_size, content_sha256, contains_price)
    VALUES (${projectId}, ${supB}, 'project', '凯瑞待整理报价.pdf', 'pdf', ${'procurement/' + projectId + '/quote-b.pdf'}, 6000, ${sha('quote-b-' + runId)}, true)
    RETURNING id
  `;
  const [treeAfterUnlinked] = await sql`SELECT v2_qry_workbench_tree(${projectId}::uuid, ${actorId}) AS res`;
  const supBDocEntry2 = treeAfterUnlinked.res.supDocCounts.find((x) => x.supplierId === supB);
  assert.equal(supBDocEntry2?.cnt, 1, '未关联往来的含价厂家报价单仍应计入 supDocCounts');
  await sql`DELETE FROM documents WHERE id = ${unlinkedPriceB.id}`;

  // =========================================================================
  // 2) Full lifecycle on SupA: v1 -> v2 (fresh quote, NO tech agreement yet)
  //    -> server draft clear -> supplement tech agreement IN-PLACE (v2 stays v2!)
  // =========================================================================
  const [rfqA] = await sql`
    SELECT v2_cmd_create_rfq_and_invite(${JSON.stringify({
      projectId, eventKey: 'EV-A', title: '主测询价', supplierIds: [supA, supC],
      initialItems: [{ projectItemId: item1.id, inquiryQuantity: '2' }],
      notifyImmediately: true, ownerUserId: actorId, ownerName: actorName,
      occurredAt: new Date(Date.now() - 600_000).toISOString(),
      idempotencyKey: `rfq-a-${runId}`, payloadHash: `h-rfq-a-${runId}`,
    })}::jsonb) AS res
  `;
  const invRows = await sql`SELECT id, supplier_id, current_scope_correspondence_id AS scope FROM rfq_invitations WHERE round_id = ${rfqA.res.roundId}`;
  const invA = invRows.find((r) => r.supplier_id === supA).id;
  const scopeA1 = invRows.find((r) => r.supplier_id === supA).scope;
  const invC = invRows.find((r) => r.supplier_id === supC).id;

  const getLock = async (iid) => (await sql`SELECT lock_version FROM rfq_invitations WHERE id = ${iid}`)[0].lock_version;
  const getPropLock = async (pidProp) => (await sql`SELECT lock_version FROM supplier_proposals WHERE id = ${pidProp}`)[0].lock_version;

  const [propA] = await sql`
    INSERT INTO supplier_proposals (project_id, invitation_id, proposal_code, title, status)
    VALUES (${projectId}, ${invA}, 'S1', '主方案', 'active')
    RETURNING id
  `;
  const propAId = propA.id;

  const mkDoc = async (name, seed) => {
    const h = sha(seed + runId);
    const [d] = await sql`
      INSERT INTO documents (project_id, supplier_id, doc_scope, file_name, file_ext, storage_path, file_size, content_sha256, contains_price)
      VALUES (${projectId}, ${supA}, 'project', ${name}, 'pdf', ${'procurement/' + projectId + '/' + h.slice(0, 12) + '.pdf'}, 2048, ${h}, true)
      RETURNING id, content_sha256 AS sha256
    `;
    return d;
  };
  const docQ1 = await mkDoc('v1报价.pdf', 'q1');
  const docT1 = await mkDoc('v1协议.pdf', 't1');
  const docQ2 = await mkDoc('v2摇床报价.pdf', 'q2');
  const docT2 = await mkDoc('v2摇床补交技术协议.pdf', 't2');

  // Record v1 inbound correspondence
  const [in1] = await sql`
    SELECT v2_cmd_record_correspondence(${JSON.stringify({
      projectId, invitationId: invA, requestId: scopeA1, direction: 'inbound',
      eventType: 'inbound_files', channel: 'wechat', summary: '收到 v1 浮选机报价及协议',
      occurredAt: new Date(Date.now() - 480_000).toISOString(),
      documentLinks: [
        { documentId: docQ1.id, purposes: ['quote'] },
        { documentId: docT1.id, purposes: ['tech_agreement'] },
      ],
      idempotencyKey: `in1-${runId}`, payloadHash: `h-in1-${runId}`,
    })}::jsonb) AS res
  `;

  // Register v1 original & publish v1 (with K1 + blocking line-only fee K_fee)
  const orig1 = {
    documentId: docQ1.id, sha256: docQ1.sha256, currency: 'CNY', minorUnit: 2,
    coverTotalMinor: '21000000', totalMinor: '21000000',
    segments: [{ prefix: 'P1', count: 2, zeroCount: 0 }],
    rows: [
      { order: 1, code: 'P2-FXJ', documentId: docQ1.id, location: 'P1-1', quantity: '2', unitPrice: '100000', amountMinor: '20000000' },
      { order: 2, code: null, documentId: docQ1.id, location: 'P1-2', quantity: '1', unitPrice: '10000', amountMinor: '1000000' },
    ],
  };
  await sql`
    INSERT INTO command_receipts (project_id, command_type, idempotency_key, payload_hash, response_json)
    VALUES (${projectId}, 'quote_original', ${propAId + ':' + docQ1.sha256}, ${'oh1-' + runId}, ${JSON.stringify({ original: orig1 })}::jsonb)
  `;
  const v1Payload = {
    projectId, proposalId: propAId, actorId, actorName,
    expectedLockVersion: await getPropLock(propAId),
    idempotencyKey: `pub-v1-${runId}`, payloadHash: `h-pub-v1-${runId}`,
    originalHash: `oh1-${runId}`, publishMode: 'new_supplier_version',
    primaryCorrespondenceId: in1.res.correspondenceId, requestId: scopeA1,
    basedOnScopeCorrespondenceId: scopeA1, currency: 'CNY', minorUnit: 2, coverTotalMinor: '21000000',
    documentLinks: [
      { documentId: docQ1.id, purposes: ['quote'] },
      { documentId: docT1.id, purposes: ['tech_agreement'] },
    ],
    lines: [
      {
        lineNo: 1, sourceDocumentId: docQ1.id, sourcePageRef: 'P1-1',
        supplierItemName: '浮选机', supplierSpecText: 'SF-8', responseType: 'offered',
        pricingRole: 'single_item', quantityRaw: '2台', quantityNum: '2', unit: '台',
        unitPriceDecimal: '100000', supplierLineTotalMinor: '20000000', deviationLevel: 'normal',
        itemLinks: [{ projectItemId: item1.id, coverageRole: 'supply_primary', offeredQtyRaw: '2台', offeredQtyNum: '2', offeredUnit: '台' }],
      },
      {
        lineNo: 2, sourceDocumentId: docQ1.id, sourcePageRef: 'P1-2',
        supplierItemName: '调试指导费', supplierSpecText: null, responseType: 'offered',
        pricingRole: 'separate_fee', quantityRaw: '1项', quantityNum: '1', unit: '项',
        unitPriceDecimal: '10000', supplierLineTotalMinor: '1000000', deviationLevel: 'normal',
        itemLinks: [],
      },
    ],
    receipt: {
      invitationLock: await getLock(invA),
      documents: [
        { id: docQ1.id, sha256: docQ1.sha256, kind: 'quote', pages: 1 },
        { id: docT1.id, sha256: docT1.sha256, kind: 'technical', pages: 1 },
      ],
      origins: [
        { lineNo: 1, order: 1, code: 'P2-FXJ', kind: 'matched', originalMinor: '20000000' },
        { lineNo: 2, order: 2, code: null, kind: 'fee', originalMinor: '1000000' },
      ],
      fields: [{ id: 'f-v1', lineNo: 1, group: 'params', label: '电机功率', value: '15kW', pins: [{ documentId: docT1.id, page: 1 }] }],
      suggestions: [],
      issues: [
        {
          issueKey: 'k-shared', kind: 'clarify', scopeKind: 'supplier', group: 'params',
          title: 'v1 参数确认', requirement: '明确材质', response: '未明', impact: '待确认',
          question: '请确认 v1 材质', blocking: false, lineNos: [1], itemIds: [item1.id],
          pins: [{ documentId: docT1.id, page: 1 }],
        },
        {
          issueKey: 'k-v1-fee-blocker', kind: 'clarify', scopeKind: 'supplier', group: 'supply',
          title: 'v1 单独计费行阻断', requirement: '明确调试人天', response: '未写明', impact: '费用不闭口',
          question: '请明确 v1 调试指导费包含人天', blocking: true, lineNos: [2], itemIds: [],
          pins: [{ documentId: docQ1.id, page: 1 }],
        },
      ],
    },
  };
  const [v1Res] = await sql`
    SELECT v2_cmd_verified_publish(
      ${JSON.stringify(v1Payload)}::jsonb,
      ${JSON.stringify({ actorId, originalKey: propAId + ':' + docQ1.sha256 })}::jsonb,
      false
    ) AS res
  `;
  const v1Id = v1Res.res.versionId;
  const v1KSharedId = v1Res.res.issueTasks['k-shared'];
  const v1KFeeId = v1Res.res.issueTasks['k-v1-fee-blocker'];
  assert.ok(v1Id && v1KSharedId && v1KFeeId);

  // Mark v1's k-shared as 'mistake' ("不是问题") by human
  await sql`
    SELECT v2_cmd_clarification_action(${JSON.stringify({
      projectId, invitationId: invA, action: 'verify', decision: 'mistake',
      summary: '人工确认无问题', actorId, actorName,
      expectedLockVersion: await getLock(invA),
      idempotencyKey: `v1-mistake-${runId}`, payloadHash: `h-v1-mistake-${runId}`,
      issues: [{ id: v1KSharedId, lockVersion: 1 }],
    })}::jsonb)
  `;

  // Send a clarification letter on v1 (v1KFeeId) + create a manual standalone task on v1 (for historical lock testing!)
  const [v1ClarOut] = await sql`
    SELECT v2_cmd_clarification_action(${JSON.stringify({
      projectId, invitationId: invA, action: 'send', channel: 'wechat',
      summary: 'v1 费用澄清', actorId, actorName,
      expectedLockVersion: await getLock(invA),
      idempotencyKey: `v1-send-${runId}`, payloadHash: `h-v1-send-${runId}`,
      issues: [{ id: v1KFeeId, lockVersion: 1 }],
    })}::jsonb) AS res
  `;
  const v1ClarOutId = v1ClarOut.res.id;

  const [v1ManualOpen] = await sql`
    SELECT v2_cmd_agreement_review(${JSON.stringify({
      projectId, invitationId: invA, versionId: v1Id, action: 'task',
      scopeKind: 'supplier', question: 'v1 手工补充待办',
      actorId, actorName, expectedLockVersion: await getLock(invA),
      idempotencyKey: `v1-man-${runId}`, payloadHash: `h-v1-man-${runId}`,
      context: { versionId: v1Id, wholeOffer: true, quoteSection: 'technical', blocking: false, kind: 'clarify' },
    })}::jsonb) AS res
  `;
  const v1ManualOpenId = v1ManualOpen.res.id;

  // Scope change from Item1 -> Item2 (6-S摇床)
  const [sc2] = await sql`
    SELECT v2_cmd_confirm_scope_change(${JSON.stringify({
      projectId, invitationId: invA,
      expectedLockVersion: await getLock(invA),
      expectedPrevScopeId: scopeA1,
      upsertItems: [{ projectItemId: item2.id, itemRequirementRevisionId: item2.revId, inquiryQuantity: '4' }],
      removeItemIds: [item1.id],
      channel: 'letter', summary: '变更询价范围为 6-S 摇床',
      occurredAt: new Date(Date.now() - 300_000).toISOString(),
      idempotencyKey: `sc2-${runId}`, payloadHash: `h-sc2-${runId}`,
    })}::jsonb) AS res
  `;
  const scopeA2 = sc2.res.correspondenceId;

  // Receive v2 quote ONLY (NO tech_agreement yet!)
  const [in2] = await sql`
    SELECT v2_cmd_record_correspondence(${JSON.stringify({
      projectId, invitationId: invA, requestId: scopeA2, direction: 'inbound',
      eventType: 'inbound_files', channel: 'wechat', summary: '收到 v2 摇床报价单（技术协议后补）',
      occurredAt: new Date(Date.now() - 240_000).toISOString(),
      documentLinks: [{ documentId: docQ2.id, purposes: ['quote'] }],
      idempotencyKey: `in2-${runId}`, payloadHash: `h-in2-${runId}`,
    })}::jsonb) AS res
  `;
  const orig2 = {
    documentId: docQ2.id, sha256: docQ2.sha256, currency: 'CNY', minorUnit: 2,
    coverTotalMinor: '16696000', totalMinor: '16696000',
    segments: [{ prefix: 'P1', count: 1, zeroCount: 0 }],
    rows: [{ order: 1, code: 'P2-YC', documentId: docQ2.id, location: 'P1-1', quantity: '4', unitPrice: '41740', amountMinor: '16696000' }],
  };
  await sql`
    INSERT INTO command_receipts (project_id, command_type, idempotency_key, payload_hash, response_json)
    VALUES (${projectId}, 'quote_original', ${propAId + ':' + docQ2.sha256}, ${'oh2-' + runId}, ${JSON.stringify({ original: orig2 })}::jsonb)
  `;

  // Save a server draft on propA -> confirm publish blocks -> clear server draft -> publish v2!
  const lockBeforeDraft = await getPropLock(propAId);
  const [draftLock] = await sql`
    SELECT v2_cmd_save_quote_draft(${projectId}::uuid, ${propAId}::uuid, ${lockBeforeDraft}::int, ${JSON.stringify({ publishMode: 'new_supplier_version' })}::jsonb) AS lv
  `;
  assert.equal(draftLock.lv, lockBeforeDraft + 1);

  const v2PayloadBase = {
    projectId, proposalId: propAId, actorId, actorName,
    expectedLockVersion: draftLock.lv,
    expectedPreviousVersionId: v1Id,
    recordChangeReason: 'doc_supplement',
    recordChangeNote: '换报 6-S 摇床 4 台（暂缺技术协议）',
    triggerType: 'post_append_rebid',
    idempotencyKey: `pub-v2-${runId}`, payloadHash: `h-pub-v2-${runId}`,
    originalHash: `oh2-${runId}`, publishMode: 'new_supplier_version',
    primaryCorrespondenceId: in2.res.correspondenceId, requestId: scopeA2,
    basedOnScopeCorrespondenceId: scopeA2, currency: 'CNY', minorUnit: 2, coverTotalMinor: '16696000',
    documentLinks: [{ documentId: docQ2.id, purposes: ['quote'] }],
    lines: [{
      lineNo: 1, sourceDocumentId: docQ2.id, sourcePageRef: 'P1-1',
      supplierItemName: '6-S摇床', supplierSpecText: '6-S', responseType: 'offered',
      pricingRole: 'single_item', quantityRaw: '4台', quantityNum: '4', unit: '台',
      unitPriceDecimal: '41740', supplierLineTotalMinor: '16696000', deviationLevel: 'normal',
      itemLinks: [{ projectItemId: item2.id, coverageRole: 'supply_primary', offeredQtyRaw: '4台', offeredQtyNum: '4', offeredUnit: '台' }],
    }],
    receipt: {
      invitationLock: await getLock(invA),
      documents: [{ id: docQ2.id, sha256: docQ2.sha256, kind: 'quote', pages: 1 }],
      origins: [{ lineNo: 1, order: 1, code: 'P2-YC', kind: 'matched', originalMinor: '16696000' }],
      fields: [],
      suggestions: [],
      issues: [
        {
          issueKey: 'v2-missing-tech', kind: 'clarify', scopeKind: 'supplier',
          wholeOffer: true, quoteSection: 'technical', issueType: 'missing_technical_agreement',
          title: 'v2 暂缺摇床技术协议', requirement: '须提交完整技术协议', response: '仅交报价单', impact: '暂不可定标',
          question: '请补充 6-S 摇床技术协议', blocking: true, lineNos: [], itemIds: [],
          pins: [{ documentId: docQ2.id, page: 1 }],
        },
        {
          issueKey: 'k-shared', kind: 'clarify', scopeKind: 'supplier', group: 'params',
          title: 'v2 新版独立提出的同名键问题', requirement: '摇床床面材质', response: '未写明', impact: '需确认',
          question: '请确认 6-S 摇床床面材质', blocking: false, lineNos: [1], itemIds: [item2.id],
          pins: [{ documentId: docQ2.id, page: 1 }],
        },
      ],
    },
  };

  // Publishing while server draft exists MUST reject
  await assert.rejects(
    sql`SELECT v2_cmd_verified_publish(${JSON.stringify(v2PayloadBase)}::jsonb, ${JSON.stringify({ actorId, originalKey: propAId + ':' + docQ2.sha256 })}::jsonb, false)`,
    /草稿/,
  );

  // Clear server draft via save_quote_draft(..., null)
  const [clearedLock] = await sql`
    SELECT v2_cmd_save_quote_draft(${projectId}::uuid, ${propAId}::uuid, ${draftLock.lv}::int, 'null'::jsonb) AS lv
  `;
  assert.equal(clearedLock.lv, draftLock.lv + 1);

  // Now publish v2 (fresh quote ONLY, NO tech_agreement, AND v1 had open line-only fee blocker K_fee + mistake k-shared!)
  const v2Payload = { ...v2PayloadBase, expectedLockVersion: clearedLock.lv };
  const [v2Res] = await sql`
    SELECT v2_cmd_verified_publish(
      ${JSON.stringify(v2Payload)}::jsonb,
      ${JSON.stringify({ actorId, originalKey: propAId + ':' + docQ2.sha256 })}::jsonb,
      false
    ) AS res
  `;
  const v2Rev1Id = v2Res.res.versionId;
  const v2MissingTechId = v2Res.res.issueTasks['v2-missing-tech'];
  const v2KSharedId = v2Res.res.issueTasks['k-shared'];
  assert.equal(v2Res.res.supplierVersionNo, 2, '应正式发布为 v2');
  assert.equal(v2Res.res.entryRevision, 1);

  // Option A checks: v2 created a BRAND NEW independent row for k-shared, and v1's k-shared is untouched!
  assert.notEqual(v2KSharedId, v1KSharedId, 'Option A：v2 不得复用或改写 v1 的待办行');
  const [v1KRow] = await sql`SELECT status, review_context->>'decision' AS decision, review_context->>'versionId' AS vid FROM clarifications WHERE id = ${v1KSharedId}`;
  assert.equal(v1KRow.status, 'resolved');
  assert.equal(v1KRow.decision, 'mistake');
  assert.equal(v1KRow.vid, v1Id);
  const [v2KRow] = await sql`SELECT status, review_context->>'versionId' AS vid FROM clarifications WHERE id = ${v2KSharedId}`;
  assert.equal(v2KRow.status, 'open');
  assert.equal(v2KRow.vid, v2Rev1Id);

  // Awarding v2 BEFORE tech agreement is supplemented MUST be blocked (by blocking missing-tech task and/or award tech_agreement guard)!
  const [v2LineRev1] = await sql`SELECT id FROM quote_lines WHERE proposal_version_id = ${v2Rev1Id}`;
  await assert.rejects(
    sql`SELECT v2_cmd_verified_awards(${JSON.stringify({
      projectId, actorId, idempotencyKey: `award-no-tech-${runId}`, payloadHash: `h-award-no-tech-${runId}`,
      changes: [{ action: 'lock', versionId: v2Rev1Id, entries: [{ itemId: item2.id, lineId: v2LineRev1.id, revisionId: item2.revId, qty: '4' }] }],
    })}::jsonb)`,
    /未找到对应有效报价行|技术协议/,
  );

  // Add a manual task M2 on v2 (rev 1) to verify it migrates intact onto v2 (rev 2)!
  const [v2ManualTask] = await sql`
    SELECT v2_cmd_agreement_review(${JSON.stringify({
      projectId, invitationId: invA, versionId: v2Rev1Id, lineId: v2LineRev1.id,
      action: 'task', scopeKind: 'internal_decision', question: 'v2 人工核实基础预埋件',
      actorId, actorName, expectedLockVersion: await getLock(invA),
      idempotencyKey: `v2-man-${runId}`, payloadHash: `h-v2-man-${runId}`,
      context: { versionId: v2Rev1Id, lineId: v2LineRev1.id, blocking: false, kind: 'internal' },
    })}::jsonb) AS res
  `;
  const v2ManualTaskId = v2ManualTask.res.id;

  // =========================================================================
  // 3) Historical read-only locks on all 4 write commands + workbench_tree flag
  // =========================================================================
  await assert.rejects(
    sql`SELECT v2_cmd_clarification_action(${JSON.stringify({
      projectId, invitationId: invA, action: 'reply', requestId: v1ClarOutId, channel: 'wechat',
      summary: '试图答复历史 v1 澄清', actorId, actorName,
      expectedLockVersion: await getLock(invA), idempotencyKey: `hist-reply-${runId}`, payloadHash: `h-hist-reply-${runId}`,
      issues: [{ id: v1KFeeId, lockVersion: 2 }],
    })}::jsonb)`,
    /历史版本/,
  );
  await assert.rejects(
    sql`SELECT v2_cmd_agreement_review(${JSON.stringify({
      projectId, invitationId: invA, versionId: null, action: 'edit_task',
      taskId: v1ManualOpenId, expectedTaskLockVersion: 1, question: '试图改写历史 v1 待办',
      actorId, actorName, expectedLockVersion: await getLock(invA),
      idempotencyKey: `hist-edit-${runId}`, payloadHash: `h-hist-edit-${runId}`,
    })}::jsonb)`,
    /历史版本/,
  );
  await assert.rejects(
    sql`SELECT v2_cmd_notice(${JSON.stringify({
      projectId, invitationId: invA, action: 'issueQuestion',
      targetId: v1ManualOpenId, targetLock: 1,
      expectedLockVersion: await getLock(invA),
      idempotencyKey: `hist-notice-${runId}`, payloadHash: `h-hist-notice-${runId}`,
    })}::jsonb)`,
    /历史版本/,
  );
  await assert.rejects(
    sql`SELECT v2_cmd_resolve_clarification(${JSON.stringify({
      projectId, clarificationId: v1ManualOpenId, expectedLockVersion: 1,
      status: 'resolved', resolutionNote: '试图办结历史 v1 待办', resolvedBy: actorId,
    })}::jsonb)`,
    /历史版本/,
  );

  const [treeWithHist] = await sql`SELECT v2_qry_workbench_tree(${projectId}::uuid, ${actorId}) AS res`;
  const v1ClarEvent = (treeWithHist.res.events[invA] ?? []).find((e) => e.id === v1ClarOutId);
  assert.equal(v1ClarEvent?.historical, true, 'v1 的澄清外发记录在 workbench_tree 中应标记 historical=true');

  // =========================================================================
  // 4) Supplement tech agreement DIRECTLY into v2 (NO version bump: v2 stays v2!)
  // =========================================================================
  const [inTech2] = await sql`
    SELECT v2_cmd_record_correspondence(${JSON.stringify({
      projectId, invitationId: invA, direction: 'inbound',
      eventType: 'supplier_update', targetProposalId: propAId, basedOnScopeId: scopeA2,
      expectedLockVersion: await getLock(invA), actorId, actorName,
      channel: 'wechat', summary: '补交 6-S 摇床技术协议',
      occurredAt: new Date(Date.now() - 120_000).toISOString(),
      documentLinks: [{ documentId: docT2.id, purposes: ['tech_agreement'] }],
      idempotencyKey: `in-tech2-${runId}`, payloadHash: `h-in-tech2-${runId}`,
    })}::jsonb) AS res
  `;
  const corrTech2Id = inTech2.res.correspondenceId;

  const supplementPayload = {
    projectId, proposalId: propAId, actorId, actorName,
    expectedLockVersion: await getPropLock(propAId),
    publishMode: 'internal_revision',
    baseVersionId: v2Rev1Id,
    recordChangeReason: 'doc_supplement',
    recordChangeNote: '补齐 6-S 摇床技术协议及参数，价格不变',
    triggerType: 'post_append_rebid',
    idempotencyKey: `supp-v2-${runId}`, payloadHash: `h-supp-v2-${runId}`,
    originalHash: `oh2-${runId}`,
    primaryCorrespondenceId: corrTech2Id,
    requestId: scopeA2,
    basedOnScopeCorrespondenceId: scopeA2,
    currency: 'CNY', minorUnit: 2, coverTotalMinor: '16696000',
    documentLinks: [
      { documentId: docQ2.id, purposes: ['quote'] },
      { documentId: docT2.id, purposes: ['tech_agreement'] },
    ],
    lines: [{
      lineNo: 1, sourceDocumentId: docQ2.id, sourcePageRef: 'P1-1',
      supplierItemName: '6-S摇床', supplierSpecText: '6-S 刻槽玻璃钢床面', responseType: 'offered',
      pricingRole: 'single_item', quantityRaw: '4台', quantityNum: '4', unit: '台',
      unitPriceDecimal: '41740', supplierLineTotalMinor: '16696000', deviationLevel: 'normal',
      itemLinks: [{ projectItemId: item2.id, coverageRole: 'supply_primary', offeredQtyRaw: '4台', offeredQtyNum: '4', offeredUnit: '台' }],
    }],
    receipt: {
      invitationLock: await getLock(invA),
      documents: [
        { id: docQ2.id, sha256: docQ2.sha256, kind: 'quote', pages: 1 },
        { id: docT2.id, sha256: docT2.sha256, kind: 'technical', pages: 1 },
      ],
      origins: [{ lineNo: 1, order: 1, code: 'P2-YC', kind: 'matched', originalMinor: '16696000' }],
      fields: [{ id: 'f-yc-1', lineNo: 1, group: 'params', label: '电机功率', value: '1.5kW', pins: [{ documentId: docT2.id, page: 1 }] }],
      suggestions: [],
      issues: [],
    },
  };

  // Trying to change price during doc_supplement MUST reject!
  await assert.rejects(
    sql`SELECT v2_cmd_verified_publish(${JSON.stringify({
      ...supplementPayload,
      idempotencyKey: `supp-bad-price-${runId}`,
      payloadHash: `h-supp-bad-price-${runId}`,
      deliveryTerms: '不含运费（改条款）',
    })}::jsonb, ${JSON.stringify({ actorId, originalKey: propAId + ':' + docQ2.sha256 })}::jsonb, false)`,
    /不允许改动报价金额/,
  );

  // Valid doc_supplement MUST succeed as v2 (supplierVersionNo=2, entryRevision=2)!
  const [suppRes] = await sql`
    SELECT v2_cmd_verified_publish(
      ${JSON.stringify(supplementPayload)}::jsonb,
      ${JSON.stringify({ actorId, originalKey: propAId + ':' + docQ2.sha256 })}::jsonb,
      false
    ) AS res
  `;
  const v2Rev2Id = suppRes.res.versionId;
  assert.equal(suppRes.res.supplierVersionNo, 2, '补技术协议必须保持 v2，绝不升成 v3');
  assert.equal(suppRes.res.entryRevision, 2);

  const [v2Rev2Row] = await sql`SELECT record_change_reason, primary_correspondence_id FROM proposal_versions WHERE id = ${v2Rev2Id}`;
  assert.equal(v2Rev2Row.record_change_reason, 'doc_supplement');
  assert.equal(v2Rev2Row.primary_correspondence_id, in2.res.correspondenceId, 'v2 主来件仍锚定原报价来件');

  // Verify missing_technical_agreement was auto-resolved!
  const [missAfter] = await sql`SELECT status, review_context->>'decision' AS decision FROM clarifications WHERE id = ${v2MissingTechId}`;
  assert.equal(missAfter.status, 'resolved', '补齐技术协议后，缺技术协议待办应自动关闭');
  assert.equal(missAfter.decision, 'satisfied');

  // Verify manual task M2 migrated to v2 (rev 2) with remapped lineId!
  const [v2LineRev2] = await sql`SELECT id FROM quote_lines WHERE proposal_version_id = ${v2Rev2Id}`;
  const [manAfter] = await sql`SELECT review_context->>'versionId' AS vid, review_context->>'lineId' AS lid FROM clarifications WHERE id = ${v2ManualTaskId}`;
  assert.equal(manAfter.vid, v2Rev2Id, 'v2 手工待办必须完整迁移到 v2 rev2');
  assert.equal(manAfter.lid, v2LineRev2.id, 'v2 手工待办关联行 ID 必须自动重映射到新行 UUID');

  // Verify workbench_tree lists corrTech2Id in supplementReceiptIds!
  const [treeAfterSupp] = await sql`SELECT v2_qry_workbench_tree(${projectId}::uuid, ${actorId}) AS res`;
  const v2TreeLeaf = treeAfterSupp.res.versions.find((v) => v.id === v2Rev2Id);
  assert.ok(v2TreeLeaf.supplementReceiptIds.includes(corrTech2Id), '补协议来件应记录在 supplementReceiptIds 供左栏消重');

  // Now awarding v2 (rev 2) MUST SUCCEED cleanly!
  const [awardOk] = await sql`
    SELECT v2_cmd_verified_awards(${JSON.stringify({
      projectId, actorId, idempotencyKey: `award-v2-ok-${runId}`, payloadHash: `h-award-v2-ok-${runId}`,
      changes: [{ action: 'lock', versionId: v2Rev2Id, entries: [{ itemId: item2.id, lineId: v2LineRev2.id, revisionId: item2.revId, qty: '4' }] }],
    })}::jsonb) AS res
  `;
  assert.equal(Array.isArray(awardOk.res), true);
  assert.equal(awardOk.res[0].amount, '16696000');

  // =========================================================================
  // 5) Unified active-todo count parity across ALL 4 global surfaces
  // =========================================================================
  // Exclude supC and create an open task on invC (must NOT be counted!),
  // create a listChangeRequote task on invB (must NOT be counted!),
  // and create 1 project-level task (invitation_id IS NULL -> MUST be counted!).
  await sql`UPDATE project_suppliers SET participation_status = 'excluded' WHERE project_id = ${projectId} AND supplier_id = ${supC}`;
  await sql`
    INSERT INTO clarifications (project_id, invitation_id, scope_kind, issue_type, question, status, review_context)
    VALUES
      (${projectId}, ${invC}, 'supplier', 'technical', '淘汰厂未结待办', 'open', '{}'::jsonb),
      (${projectId}, ${invB}, 'supplier', 'scope_gap', '清单变更重报辅助任务', 'open', '{"listChangeRequote":true}'::jsonb),
      (${projectId}, NULL, 'internal_decision', 'owner_decision', '项目级内部拍板待办', 'open', '{}'::jsonb)
  `;

  // Active open todos expected:
  //   - invA (v2 rev2): 2 open tasks (v2KSharedId + v2ManualTaskId; v2MissingTechId was resolved; v1's tasks are historical)
  //   - invB: 0 (listChangeRequote excluded)
  //   - invC: 0 (excluded supplier)
  //   - project-level: 1
  //   TOTAL = 3
  const [ov] = await sql`SELECT v2_qry_overview_bundle(${projectId}::uuid, ${actorId}) AS res`;
  const ovInvSum = (ov.res.openClarByInv ?? []).reduce((s, r) => s + Number(r.cnt), 0);
  const ovTotal = ovInvSum + Number(ov.res.projectLevelOpenClars ?? 0);

  const [tr] = await sql`SELECT v2_qry_workbench_tree(${projectId}::uuid, ${actorId}) AS res`;
  const trInvSum = (tr.res.clarificationStats ?? []).reduce((s, r) => s + Number(r.openCnt), 0);

  const [rt] = await sql`SELECT v2_qry_review_tasks(${projectId}::uuid, NULL, ${actorId}) AS res`;
  const rtOpen = (rt.res ?? []).filter((t) => t.status !== 'resolved' && t.status !== 'accepted_deviation').length;

  const [cb] = await sql`SELECT v2_qry_clarifications_bundle(${projectId}::uuid, ${actorId}, NULL) AS res`;
  const cbOpen = (cb.res.items ?? []).filter((t) => t.status !== 'resolved' && t.status !== 'accepted_deviation').length;

  assert.equal(ovInvSum, 2, `overview 活跃邀请待办应为 2，实得 ${ovInvSum}`);
  assert.equal(trInvSum, 2, `workbench_tree 活跃邀请待办应为 2，实得 ${trInvSum}`);
  assert.equal(ovTotal, 3, `overview 项目总待办应为 3，实得 ${ovTotal}`);
  assert.equal(rtOpen, 3, `review_tasks 全局未结待办应为 3，实得 ${rtOpen}`);
  assert.equal(cbOpen, 3, `clarifications_bundle 全局未结待办应为 3，实得 ${cbOpen}`);

  // Also verify v2_qry_follow exposes hasInboundAttachments accurately
  const [fl] = await sql`SELECT v2_qry_follow(${actorId}, ${projectId}::uuid) AS res`;
  const flA = fl.res.find((r) => r.invitationId === invA);
  const flB = fl.res.find((r) => r.invitationId === invB);
  assert.equal(flA.hasInboundAttachments, true);
  assert.equal(flB.hasInboundAttachments, false);

  console.log('ALL PHASE 2 (0062) REAL-PG ACCEPTANCE TESTS PASSED!');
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
        console.error('Project cleanup failed:', e);
      }
    }
    for (const sid of supplierIds) {
      try {
        await sql`DELETE FROM suppliers WHERE id = ${sid}`;
      } catch (e) {
        console.error('Supplier cleanup failed:', e);
      }
    }
    await sql.end();
  });
