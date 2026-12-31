/**
 * Phase 3 Real-PG E2E Verification (dev branch only):
 * 1) Round-2 openNextRound / adjusted_round:
 *    - includes origins bundle_total items
 *    - excludes inactive project_items (both default carry & adjustedItems)
 *    - resolves R1 listChangeRequote helper tasks instead of carrying into R2 (while carrying real tasks)
 * 2) Awarding & Clarification precision:
 *    - required-child qty check honors per-supplier scope_items.inquiry_quantity (2台 out of 4台)
 *    - v2_guard_award_response unlocks pre-award non-blocking clarifications (blocking='false')
 *      while keeping NULL / blocking=true blocked
 *    - v2_cmd_clarification_action(op='send', newQuestions) anchors new questions to active version
 *    - post-award v2 revision + replace award seamlessly upgrades v1 award to v2
 * 3) Atomic import (v2_cmd_commit_import_items):
 *    - multi-level parent->child creation + list version bump
 *    - mid-batch lock conflict rolls back ENTIRE batch with zero partial writes
 *    - idempotent replay returns replayed=true cleanly
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import dotenv from 'dotenv';
import postgres from 'postgres';

dotenv.config({ path: '.env.local' });
if (process.env.FORCE_DB_BRANCH !== 'dev') {
  throw new Error(`Refusing to run E2E outside dev branch (FORCE_DB_BRANCH=${process.env.FORCE_DB_BRANCH})`);
}
const dbUrl = process.env.SUDA_DATABASE_URL;
if (!dbUrl) throw new Error('SUDA_DATABASE_URL is missing in .env.local');

const sql = postgres(dbUrl, { prepare: false, max: 1 });
const ACTOR_ID = 'ou_e2e_phase3_actor';
const ACTOR_NAME = 'Phase3验证员';
const hash = (o) => crypto.createHash('sha256').update(JSON.stringify(o)).digest('hex');

async function main() {
  const projectId = crypto.randomUUID();
  const supA = crypto.randomUUID();
  const supB = crypto.randomUUID();
  const codePrefix = `P3E2E-${Date.now().toString(36).toUpperCase()}`;

  try {
    // Seed isolated test project & 2 suppliers
    await sql`INSERT INTO projects (id, code, name, status, active_list_version_no)
      VALUES (${projectId}::uuid, ${codePrefix}, 'Phase3端到端临时验证项目', 'active', 1)`;
    await sql`INSERT INTO project_members (project_id, user_id, user_name, role, can_view_price)
      VALUES (${projectId}::uuid, ${ACTOR_ID}, ${ACTOR_NAME}, 'owner', true)`;
    await sql`INSERT INTO suppliers (id, code, name, short_name, status)
      VALUES (${supA}::uuid, ${codePrefix + '-SA'}, ${codePrefix + '厂家甲'}, '厂家甲', 'active'),
             (${supB}::uuid, ${codePrefix + '-SB'}, ${codePrefix + '厂家乙'}, '厂家乙', 'active')`;
    await sql`INSERT INTO project_suppliers (project_id, supplier_id, participation_status)
      VALUES (${projectId}::uuid, ${supA}::uuid, 'active'),
             (${projectId}::uuid, ${supB}::uuid, 'active')`;

    // =========================================================================
    // TEST 1: Atomic Import (v2_cmd_commit_import_items) + Rollback + Replay
    // =========================================================================
    console.log('1) Testing v2_cmd_commit_import_items atomicity, rollback, and replay...');
    const importIdem = `p3-imp-${Date.now()}`;
    const importOps1 = [
      {
        op: 'create',
        itemCode: `${codePrefix}-MAIN`,
        parentCode: null,
        savePayload: {
          itemCode: `${codePrefix}-MAIN`,
          itemKind: 'demand',
          itemRole: 'main',
          name: '核心主机',
          quantityRaw: '4',
          quantityNum: '4',
          unit: '台',
          sortOrder: 10,
          changeReason: 'V1初始导入',
        },
      },
      {
        op: 'create',
        itemCode: `${codePrefix}-CHILD`,
        parentCode: `${codePrefix}-MAIN`,
        savePayload: {
          itemCode: `${codePrefix}-CHILD`,
          itemKind: 'demand',
          itemRole: 'accessory',
          name: '必配减速机',
          quantityRaw: '4',
          quantityNum: '4',
          unit: '台',
          sortOrder: 20,
          changeReason: 'V1初始导入',
        },
      },
      {
        op: 'create',
        itemCode: `${codePrefix}-BUNDLE-PEER`,
        parentCode: null,
        savePayload: {
          itemCode: `${codePrefix}-BUNDLE-PEER`,
          itemKind: 'demand',
          itemRole: 'main',
          name: '合报联动设备',
          quantityRaw: '2',
          quantityNum: '2',
          unit: '台',
          sortOrder: 30,
          changeReason: 'V1初始导入',
        },
      },
      {
        op: 'create',
        itemCode: `${codePrefix}-RETIRE`,
        parentCode: null,
        savePayload: {
          itemCode: `${codePrefix}-RETIRE`,
          itemKind: 'demand',
          itemRole: 'main',
          name: '即将停用设备',
          quantityRaw: '1',
          quantityNum: '1',
          unit: '台',
          sortOrder: 40,
          changeReason: 'V1初始导入',
        },
      },
    ];
    const imp1Payload = {
      projectId,
      actorId: ACTOR_ID,
      actorName: ACTOR_NAME,
      fileName: 'V1.xlsx',
      replaceWholeList: true,
      duplicateSkipped: 0,
      operations: importOps1,
      idempotencyKey: importIdem,
      payloadHash: hash({ importOps1 }),
    };
    const [impRes1] = await sql`SELECT v2_cmd_commit_import_items(${JSON.stringify(imp1Payload)}::jsonb) AS r`;
    assert.equal(impRes1.r.ok, true);
    assert.equal(impRes1.r.createdCount, 4);
    assert.equal(impRes1.r.listVersionNo, 1);

    // Replay same idempotencyKey -> replayed=true, no duplicate rows
    const [impReplay] = await sql`SELECT v2_cmd_commit_import_items(${JSON.stringify(imp1Payload)}::jsonb) AS r`;
    assert.equal(impReplay.r.replayed, true);
    const [cntAfterReplay] = await sql`SELECT count(*)::int AS c FROM project_items WHERE project_id = ${projectId}::uuid`;
    assert.equal(cntAfterReplay.c, 4);

    // Verify parent->child FK resolved inside single SQL transaction
    const items = await sql`SELECT id, item_code, parent_id, current_revision_id, lock_version FROM project_items WHERE project_id = ${projectId}::uuid ORDER BY sort_order`;
    const byCode = new Map(items.map((x) => [x.item_code, x]));
    const mainItem = byCode.get(`${codePrefix}-MAIN`);
    const childItem = byCode.get(`${codePrefix}-CHILD`);
    const bundlePeer = byCode.get(`${codePrefix}-BUNDLE-PEER`);
    const retireItem = byCode.get(`${codePrefix}-RETIRE`);
    assert.equal(childItem.parent_id, mainItem.id, 'Child must link to parent created in same atomic transaction');

    // Mid-batch lock conflict must roll back ENTIRE batch (op1 create MUST NOT persist!)
    const badBatchPayload = {
      projectId,
      actorId: ACTOR_ID,
      actorName: ACTOR_NAME,
      fileName: 'V2-bad.xlsx',
      replaceWholeList: true,
      duplicateSkipped: 0,
      operations: [
        {
          op: 'create',
          itemCode: `${codePrefix}-SHOULD-ROLLBACK`,
          parentCode: null,
          savePayload: {
            itemCode: `${codePrefix}-SHOULD-ROLLBACK`,
            itemKind: 'demand',
            itemRole: 'main',
            name: '不应落库的幽灵设备',
            quantityRaw: '1',
            quantityNum: '1',
            unit: '台',
            sortOrder: 99,
          },
        },
        {
          op: 'deactivate',
          itemId: retireItem.id,
          itemCode: retireItem.item_code,
          expectedLockVersion: 999, // deliberate stale lock!
        },
      ],
    };
    await assert.rejects(
      () => sql`SELECT v2_cmd_commit_import_items(${JSON.stringify(badBatchPayload)}::jsonb)`,
      /LOCK_CONFLICT/,
    );
    const [ghostCheck] = await sql`SELECT count(*)::int AS c FROM project_items WHERE project_id = ${projectId}::uuid AND item_code = ${codePrefix + '-SHOULD-ROLLBACK'}`;
    assert.equal(ghostCheck.c, 0, 'Atomic rollback must leave 0 ghost items from op1');
    const [projVerCheck] = await sql`SELECT active_list_version_no FROM projects WHERE id = ${projectId}::uuid`;
    assert.equal(projVerCheck.active_list_version_no, 1, 'active_list_version_no must remain 1 after rollback');
    console.log('   PASS: atomic import + rollback + replay verified');

    // =========================================================================
    // TEST 2: Round-2 Carry (origins bundle + inactive filter + listChangeRequote)
    // =========================================================================
    console.log('2) Testing Round-2 origins bundle carry, inactive exclusion, and listChangeRequote resolution...');
    const round1Id = crypto.randomUUID();
    const invA1 = crypto.randomUUID();
    const scopeA1 = crypto.randomUUID();
    const evtKey = `evt-${codePrefix}`;
    await sql`INSERT INTO rfq_rounds (id, project_id, event_key, title, round_no, status)
      VALUES (${round1Id}::uuid, ${projectId}::uuid, ${evtKey}, '第1轮询价', 1, 'active')`;
    await sql`INSERT INTO rfq_event_suppliers (project_id, event_key, supplier_id, stage)
      VALUES (${projectId}::uuid, ${evtKey}, ${supA}::uuid, 'active'),
             (${projectId}::uuid, ${evtKey}, ${supB}::uuid, 'active')`;
    await sql`INSERT INTO rfq_invitations (id, project_id, round_id, supplier_id, owner_user_id, owner_name, status)
      VALUES (${invA1}::uuid, ${projectId}::uuid, ${round1Id}::uuid, ${supA}::uuid, ${ACTOR_ID}, ${ACTOR_NAME}, 'responded')`;
    await sql`INSERT INTO correspondence (id, project_id, invitation_id, direction, event_type, delivery_status, occurred_at, channel, actor_name, summary)
      VALUES (${scopeA1}::uuid, ${projectId}::uuid, ${invA1}::uuid, 'outbound', 'initial_rfq', 'notified', now(), 'letter', ${ACTOR_NAME}, '首轮发询')`;
    await sql`UPDATE rfq_invitations SET current_scope_correspondence_id = ${scopeA1}::uuid WHERE id = ${invA1}::uuid`;

    // Invite supA for MAIN (2台 partial!), CHILD (2台 partial!), BUNDLE-PEER, RETIRE
    for (const [it, qty] of [
      [mainItem, '2台'],
      [childItem, '2台'],
      [bundlePeer, null],
      [retireItem, null],
    ]) {
      await sql`INSERT INTO scope_items (project_id, invitation_id, correspondence_id, project_item_id, item_requirement_revision_id, inquiry_quantity, snapshot_item_code, change_kind)
        VALUES (${projectId}::uuid, ${invA1}::uuid, ${scopeA1}::uuid, ${it.id}::uuid, ${it.current_revision_id}::uuid, ${qty}, ${it.item_code}, 'initial')`;
    }

    // Create Proposal A v1 where BUNDLE-PEER is linked ONLY via agreement_reviews.sheet->'origins' groupItemIds (bundle_total),
    // and RETIRE is directly linked (then retired before R2!)
    const propA = crypto.randomUUID();
    const verA1 = crypto.randomUUID();
    const lineMain = crypto.randomUUID();
    const lineChild = crypto.randomUUID();
    const lineBundle = crypto.randomUUID();
    const lineRetire = crypto.randomUUID();
    const docQuoteA = crypto.randomUUID();
    const docTechA = crypto.randomUUID();
    const docLetterR2 = crypto.randomUUID();

    for (const [did, fn] of [
      [docQuoteA, 'A报价.pdf'],
      [docTechA, 'A技术协议.pdf'],
      [docLetterR2, 'R2询价函.pdf'],
    ]) {
      await sql`INSERT INTO documents (id, project_id, supplier_id, doc_scope, file_name, storage_type, storage_path, file_url, contains_price)
        VALUES (${did}::uuid, ${projectId}::uuid, ${supA}::uuid, 'project', ${fn}, 'dataloom', ${'/p3/' + fn}, ${'/api/files/' + fn}, false)`;
    }

    await sql`INSERT INTO supplier_proposals (id, project_id, invitation_id, proposal_code, title, status)
      VALUES (${propA}::uuid, ${projectId}::uuid, ${invA1}::uuid, 'A', '主方案', 'active')`;
    await sql`INSERT INTO proposal_versions (id, project_id, proposal_id, invitation_id, supplier_version_no, entry_revision, trigger_type, based_on_scope_correspondence_id, currency, minor_unit, tax_mode, cover_total_minor)
      VALUES (${verA1}::uuid, ${projectId}::uuid, ${propA}::uuid, ${invA1}::uuid, 1, 1, 'initial_quote', ${scopeA1}::uuid, 'CNY', 2, 'tax_included', 5000000)`;
    await sql`UPDATE supplier_proposals SET latest_version_id = ${verA1}::uuid WHERE id = ${propA}::uuid`;

    await sql`INSERT INTO document_links (project_id, document_id, proposal_version_id, link_purposes_json)
      VALUES (${projectId}::uuid, ${docQuoteA}::uuid, ${verA1}::uuid, '["quote"]'::jsonb),
             (${projectId}::uuid, ${docTechA}::uuid, ${verA1}::uuid, '["tech_agreement"]'::jsonb)`;

    // Line 1: main (2台), Line 2: child (2台 included_in_line), Line 3: bundle_total (origins-only groupItemIds -> bundlePeer!), Line 4: retire (1台)
    await sql`INSERT INTO quote_lines (id, project_id, proposal_version_id, line_no, response_type, pricing_role, fee_binding_mode, supplier_item_name, quantity_raw, quantity_num, unit, unit_price_decimal, supplier_line_total_minor, computed_line_total_minor)
      VALUES (${lineMain}::uuid, ${projectId}::uuid, ${verA1}::uuid, 1, 'offered', 'single_item', 'independent', '核心主机', '2', 2, '台', 10000, 2000000, 2000000),
             (${lineBundle}::uuid, ${projectId}::uuid, ${verA1}::uuid, 3, 'offered', 'bundle_total', 'independent', '成套合报包', '1', 1, '套', 20000, 2000000, 2000000),
             (${lineRetire}::uuid, ${projectId}::uuid, ${verA1}::uuid, 4, 'offered', 'single_item', 'independent', '旧设备', '1', 1, '台', 10000, 1000000, 1000000)`;
    await sql`INSERT INTO quote_lines (id, project_id, proposal_version_id, line_no, response_type, pricing_role, fee_binding_mode, included_in_quote_line_id, supplier_item_name, quantity_raw, quantity_num, unit)
      VALUES (${lineChild}::uuid, ${projectId}::uuid, ${verA1}::uuid, 2, 'offered', 'included_in_line', 'independent', ${lineMain}::uuid, '配套减速机', '2', 2, '台')`;

    await sql`INSERT INTO quote_line_items (project_id, proposal_version_id, quote_line_id, project_item_id, coverage_role, offered_qty_num, offered_unit)
      VALUES (${projectId}::uuid, ${verA1}::uuid, ${lineMain}::uuid, ${mainItem.id}::uuid, 'supply_primary', 2, '台'),
             (${projectId}::uuid, ${verA1}::uuid, ${lineChild}::uuid, ${childItem.id}::uuid, 'supply_included', 2, '台'),
             (${projectId}::uuid, ${verA1}::uuid, ${lineRetire}::uuid, ${retireItem.id}::uuid, 'supply_primary', 1, '台')`;

    // Store origins-only bundlePeer reference in agreement_reviews.sheet->'origins'
    const originsSheet = {
      origins: {
        [lineBundle]: {
          order: 3,
          groupItemIds: [bundlePeer.id],
          groupCodes: [bundlePeer.item_code],
        },
      },
    };
    await sql`INSERT INTO agreement_reviews (project_id, version_id, sheet)
      VALUES (${projectId}::uuid, ${verA1}::uuid, ${JSON.stringify(originsSheet)}::jsonb)`;
    await sql`INSERT INTO command_receipts (project_id, command_type, idempotency_key, payload_hash, response_json)
      VALUES (${projectId}::uuid, 'quote_verified', ${verA1}, 'verified', '{"ok":true}'::jsonb)`;

    // Test newQuestions anchoring via v2_cmd_clarification_action(op='send', newQuestions) BEFORE R2
    const clarSendIdem = `p3-clar-${Date.now()}`;
    const [invBeforeClar] = await sql`SELECT lock_version FROM rfq_invitations WHERE id = ${invA1}::uuid`;
    const clarPayload = {
      projectId,
      invitationId: invA1,
      expectedLockVersion: invBeforeClar.lock_version,
      action: 'send',
      channel: 'phone',
      summary: '电话确认轴承品牌',
      issues: [],
      newQuestions: ['请明确主轴承品牌'],
      actorId: ACTOR_ID,
      actorName: ACTOR_NAME,
      idempotencyKey: clarSendIdem,
      payloadHash: hash({ clarSendIdem }),
    };
    await sql`SELECT v2_cmd_clarification_action(${JSON.stringify(clarPayload)}::jsonb)`;
    const [anchoredQ] = await sql`
      SELECT c.id, c.review_context, cr.proposal_version_id
      FROM clarifications c
      LEFT JOIN clarification_refs cr ON cr.clarification_id = c.id AND cr.ref_role = 'raised_on_version'
      WHERE c.project_id = ${projectId}::uuid AND c.question = '请明确主轴承品牌'
    `;
    assert.equal(anchoredQ.review_context?.versionId, verA1, 'newQuestions must anchor review_context.versionId to active v1');
    assert.equal(anchoredQ.proposal_version_id, verA1, 'newQuestions must insert raised_on_version ref');
    // Resolve anchoredQ so it doesn't interfere with later award test
    await sql`UPDATE clarifications SET status = 'resolved', resolved_at = now() WHERE id = ${anchoredQ.id}::uuid`;

    // =========================================================================
    // TEST 3: Awarding Precision (per-supplier inquiry_quantity + non-blocking clar + post-award v2 replace)
    // =========================================================================
    console.log('3) Testing required-child inquiry_quantity, non-blocking clarification unlock, and post-award v2 replace...');
    // Add an open non-blocking commercial clarification (blocking = false) -> MUST NOT block award!
    const nonBlockClarId = crypto.randomUUID();
    await sql`INSERT INTO clarifications (id, project_id, invitation_id, scope_kind, issue_type, question, status, review_context)
      VALUES (${nonBlockClarId}::uuid, ${projectId}::uuid, ${invA1}::uuid, 'supplier', 'commercial', '质保期补充说明（非阻断）', 'open',
              ${JSON.stringify({ proposalId: propA, versionId: verA1, blocking: false })}::jsonb)`;

    // Award MAIN (2台) on verA1 -> required child CHILD has plant rev.quantity_num=4, but supA inquiry_quantity='2台' and offered 2台 -> MUST SUCCEED!
    const award1Idem = `p3-aw1-${Date.now()}`;
    const award1Cmd = {
      projectId,
      actorId: ACTOR_ID,
      idempotencyKey: award1Idem,
      payloadHash: hash({ award1Idem }),
      changes: [
        {
          action: 'lock',
          versionId: verA1,
          entries: [
            {
              itemId: mainItem.id,
              revisionId: mainItem.current_revision_id,
              lineId: lineMain,
              qty: '2',
            },
            {
              itemId: childItem.id,
              revisionId: childItem.current_revision_id,
              lineId: lineChild,
              qty: '2',
            },
          ],
        },
      ],
    };
    const [aw1Res] = await sql`SELECT v2_cmd_verified_awards(${JSON.stringify(award1Cmd)}::jsonb) AS r`;
    assert.ok(Array.isArray(aw1Res.r) && aw1Res.r.length === 2, 'Award with per-supplier child inquiry_quantity=2台 & non-blocking clarification must succeed!');

    // Now test that a real blocking commercial clarification (review_context = NULL) STILL blocks awarding!
    const blockClarId = crypto.randomUUID();
    await sql`INSERT INTO clarifications (id, project_id, invitation_id, scope_kind, issue_type, question, status, review_context)
      VALUES (${blockClarId}::uuid, ${projectId}::uuid, ${invA1}::uuid, 'supplier', 'price_check', '价格核对（阻断）', 'open', NULL)`;

    // Create realistic post-award v2 inbound supplier_update correspondence + proposal_version on propA
    const corrV2 = crypto.randomUUID();
    const corrV2Hash = hash({ corrV2 });
    await sql`INSERT INTO correspondence (id, project_id, invitation_id, direction, event_type, delivery_status, occurred_at, channel, actor_name, summary, target_proposal_id, based_on_scope_id, payload_hash)
      VALUES (${corrV2}::uuid, ${projectId}::uuid, ${invA1}::uuid, 'inbound', 'supplier_update', 'received', now(), 'wechat', '厂家甲', '定标后厂家主动优惠调价', ${propA}::uuid, ${scopeA1}::uuid, ${corrV2Hash})`;
    await sql`INSERT INTO command_receipts (project_id, command_type, idempotency_key, payload_hash, response_json)
      VALUES (${projectId}::uuid, 'supplier_update', ${corrV2}, ${corrV2Hash}, '{"ok":true}'::jsonb)`;
    const verA2 = crypto.randomUUID();
    const lineMainV2 = crypto.randomUUID();
    const lineChildV2 = crypto.randomUUID();
    await sql`INSERT INTO proposal_versions (id, project_id, proposal_id, invitation_id, supplier_version_no, entry_revision, trigger_type, primary_correspondence_id, record_change_reason, record_change_note, based_on_scope_correspondence_id, currency, minor_unit, tax_mode, cover_total_minor)
      VALUES (${verA2}::uuid, ${projectId}::uuid, ${propA}::uuid, ${invA1}::uuid, 2, 1, 'supplier_voluntary_revision', ${corrV2}::uuid, 'initial_entry', '定标后厂家优惠调价', ${scopeA1}::uuid, 'CNY', 2, 'tax_included', 1900000)`;
    await sql`UPDATE supplier_proposals SET latest_version_id = ${verA2}::uuid WHERE id = ${propA}::uuid`;
    await sql`INSERT INTO document_links (project_id, document_id, proposal_version_id, link_purposes_json)
      VALUES (${projectId}::uuid, ${docQuoteA}::uuid, ${verA2}::uuid, '["quote"]'::jsonb),
             (${projectId}::uuid, ${docTechA}::uuid, ${verA2}::uuid, '["tech_agreement"]'::jsonb)`;
    await sql`INSERT INTO quote_lines (id, project_id, proposal_version_id, line_no, response_type, pricing_role, fee_binding_mode, supplier_item_name, quantity_raw, quantity_num, unit, unit_price_decimal, supplier_line_total_minor, computed_line_total_minor)
      VALUES (${lineMainV2}::uuid, ${projectId}::uuid, ${verA2}::uuid, 1, 'offered', 'single_item', 'independent', '核心主机V2优惠', '2', 2, '台', 9500, 1900000, 1900000)`;
    await sql`INSERT INTO quote_lines (id, project_id, proposal_version_id, line_no, response_type, pricing_role, fee_binding_mode, included_in_quote_line_id, supplier_item_name, quantity_raw, quantity_num, unit)
      VALUES (${lineChildV2}::uuid, ${projectId}::uuid, ${verA2}::uuid, 2, 'offered', 'included_in_line', 'independent', ${lineMainV2}::uuid, '配套减速机V2', '2', 2, '台')`;
    await sql`INSERT INTO quote_line_items (project_id, proposal_version_id, quote_line_id, project_item_id, coverage_role, offered_qty_num, offered_unit)
      VALUES (${projectId}::uuid, ${verA2}::uuid, ${lineMainV2}::uuid, ${mainItem.id}::uuid, 'supply_primary', 2, '台'),
             (${projectId}::uuid, ${verA2}::uuid, ${lineChildV2}::uuid, ${childItem.id}::uuid, 'supply_included', 2, '台')`;

    const [savedAward1] = await sql`SELECT id, lock_version FROM purchase_awards WHERE project_id = ${projectId}::uuid AND version_id = ${verA1}::uuid AND withdrawn_at IS NULL`;
    const replaceBlockedIdem = `p3-rep-blk-${Date.now()}`;
    await assert.rejects(
      () =>
        sql`SELECT v2_cmd_verified_awards(${JSON.stringify({
          projectId,
          actorId: ACTOR_ID,
          idempotencyKey: replaceBlockedIdem,
          payloadHash: hash({ replaceBlockedIdem }),
          changes: [
            {
              action: 'replace',
              previousId: savedAward1.id,
              expectedLockVersion: savedAward1.lock_version,
              versionId: verA2,
              entries: [
                { itemId: mainItem.id, revisionId: mainItem.current_revision_id, lineId: lineMainV2, qty: '2' },
                { itemId: childItem.id, revisionId: childItem.current_revision_id, lineId: lineChildV2, qty: '2' },
              ],
            },
          ],
        })}::jsonb)`,
      /价格、商务或范围澄清/,
    );

    // Resolve the NULL-context blocking clarification -> replace onto post-award v2 MUST SUCCEED!
    await sql`UPDATE clarifications SET status = 'resolved', resolved_at = now() WHERE id = ${blockClarId}::uuid`;
    const replaceOkIdem = `p3-rep-ok-${Date.now()}`;
    const [repRes] = await sql`SELECT v2_cmd_verified_awards(${JSON.stringify({
      projectId,
      actorId: ACTOR_ID,
      idempotencyKey: replaceOkIdem,
      payloadHash: hash({ replaceOkIdem }),
      changes: [
        {
          action: 'replace',
          previousId: savedAward1.id,
          expectedLockVersion: savedAward1.lock_version,
          versionId: verA2,
          entries: [
            { itemId: mainItem.id, revisionId: mainItem.current_revision_id, lineId: lineMainV2, qty: '2' },
            { itemId: childItem.id, revisionId: childItem.current_revision_id, lineId: lineChildV2, qty: '2' },
          ],
        },
      ],
    })}::jsonb) AS r`;
    assert.equal(repRes.r.length, 2, 'Post-award v2 replace award must succeed');
    const [v2AwardRow] = await sql`SELECT version_id FROM purchase_awards WHERE project_id = ${projectId}::uuid AND withdrawn_at IS NULL`;
    assert.equal(v2AwardRow.version_id, verA2);
    console.log('   PASS: per-supplier child qty, non-blocking clar unlock, and post-award v2 replace verified');

    // =========================================================================
    // Continue TEST 2 on Supplier B for Round-2 carry (clean un-awarded invitation)
    // =========================================================================
    const invB1 = crypto.randomUUID();
    const scopeB1 = crypto.randomUUID();
    const propB = crypto.randomUUID();
    const verB1 = crypto.randomUUID();
    const bLineMain = crypto.randomUUID();
    const bLineBundle = crypto.randomUUID();
    const bLineRetire = crypto.randomUUID();
    await sql`INSERT INTO rfq_invitations (id, project_id, round_id, supplier_id, owner_user_id, owner_name, status)
      VALUES (${invB1}::uuid, ${projectId}::uuid, ${round1Id}::uuid, ${supB}::uuid, ${ACTOR_ID}, ${ACTOR_NAME}, 'responded')`;
    await sql`INSERT INTO correspondence (id, project_id, invitation_id, direction, event_type, delivery_status, occurred_at, channel, actor_name, summary)
      VALUES (${scopeB1}::uuid, ${projectId}::uuid, ${invB1}::uuid, 'outbound', 'initial_rfq', 'notified', now(), 'letter', ${ACTOR_NAME}, '乙首轮')`;
    await sql`UPDATE rfq_invitations SET current_scope_correspondence_id = ${scopeB1}::uuid WHERE id = ${invB1}::uuid`;
    for (const it of [mainItem, bundlePeer, retireItem]) {
      await sql`INSERT INTO scope_items (project_id, invitation_id, correspondence_id, project_item_id, item_requirement_revision_id, snapshot_item_code, change_kind)
        VALUES (${projectId}::uuid, ${invB1}::uuid, ${scopeB1}::uuid, ${it.id}::uuid, ${it.current_revision_id}::uuid, ${it.item_code}, 'initial')`;
    }
    await sql`INSERT INTO supplier_proposals (id, project_id, invitation_id, proposal_code, title, status)
      VALUES (${propB}::uuid, ${projectId}::uuid, ${invB1}::uuid, 'A', '主方案', 'active')`;
    await sql`INSERT INTO proposal_versions (id, project_id, proposal_id, invitation_id, supplier_version_no, entry_revision, trigger_type, based_on_scope_correspondence_id, currency, minor_unit, tax_mode, cover_total_minor)
      VALUES (${verB1}::uuid, ${projectId}::uuid, ${propB}::uuid, ${invB1}::uuid, 1, 1, 'initial_quote', ${scopeB1}::uuid, 'CNY', 2, 'tax_included', 4000000)`;
    await sql`UPDATE supplier_proposals SET latest_version_id = ${verB1}::uuid WHERE id = ${propB}::uuid`;
    await sql`INSERT INTO quote_lines (id, project_id, proposal_version_id, line_no, response_type, pricing_role, fee_binding_mode, supplier_item_name, quantity_raw, quantity_num, unit, unit_price_decimal, supplier_line_total_minor, computed_line_total_minor)
      VALUES (${bLineMain}::uuid, ${projectId}::uuid, ${verB1}::uuid, 1, 'offered', 'single_item', 'independent', '主机', '4', 4, '台', 5000, 2000000, 2000000),
             (${bLineBundle}::uuid, ${projectId}::uuid, ${verB1}::uuid, 2, 'offered', 'bundle_total', 'independent', '合报联动', '1', 1, '套', 15000, 1500000, 1500000),
             (${bLineRetire}::uuid, ${projectId}::uuid, ${verB1}::uuid, 3, 'offered', 'single_item', 'independent', '旧项', '1', 1, '台', 5000, 500000, 500000)`;
    await sql`INSERT INTO quote_line_items (project_id, proposal_version_id, quote_line_id, project_item_id, coverage_role, offered_qty_num, offered_unit)
      VALUES (${projectId}::uuid, ${verB1}::uuid, ${bLineMain}::uuid, ${mainItem.id}::uuid, 'supply_primary', 4, '台'),
             (${projectId}::uuid, ${verB1}::uuid, ${bLineRetire}::uuid, ${retireItem.id}::uuid, 'supply_primary', 1, '台')`;
    // Link bundlePeer ONLY in agreement_reviews.sheet->'origins'
    await sql`INSERT INTO agreement_reviews (project_id, version_id, sheet)
      VALUES (${projectId}::uuid, ${verB1}::uuid,
              ${JSON.stringify({ origins: { [bLineBundle]: { order: 2, groupItemIds: [bundlePeer.id] } } })}::jsonb)`;

    // Seed 2 R1 open clarifications on invB1: one listChangeRequote=true (MUST NOT carry!), one normal technical (MUST carry!)
    const lcTaskId = crypto.randomUUID();
    const realTaskId = crypto.randomUUID();
    await sql`INSERT INTO clarifications (id, project_id, invitation_id, scope_kind, issue_type, question, status, review_context)
      VALUES (${lcTaskId}::uuid, ${projectId}::uuid, ${invB1}::uuid, 'supplier', 'scope_gap', '旧清单重报提醒', 'open',
              ${JSON.stringify({ proposalId: propB, versionId: verB1, listChangeRequote: true, itemIds: [mainItem.id] })}::jsonb),
             (${realTaskId}::uuid, ${projectId}::uuid, ${invB1}::uuid, 'supplier', 'technical', '材质等级需确认', 'open',
              ${JSON.stringify({ proposalId: propB, versionId: verB1, itemIds: [mainItem.id] })}::jsonb)`;

    // Deactivate retireItem BEFORE opening Round 2
    await sql`UPDATE project_items SET status = 'inactive', lock_version = lock_version + 1 WHERE id = ${retireItem.id}::uuid`;

    // First verify v2_cmd_adjusted_round REJECTS adjustedItems containing inactive retireItem!
    const badAdjIdem = `p3-adj-bad-${Date.now()}`;
    await assert.rejects(
      () =>
        sql`SELECT v2_cmd_adjusted_round(${JSON.stringify({
          projectId,
          sourceRoundId: round1Id,
          entries: [
            {
              sourceInvitationId: invB1,
              expectedSourceScopeId: scopeB1,
              adjustedItems: [{ projectItemId: retireItem.id, itemRequirementRevisionId: retireItem.current_revision_id }],
            },
          ],
          notifyImmediately: false,
          channel: 'letter',
          actorId: ACTOR_ID,
          actorName: ACTOR_NAME,
          idempotencyKey: badAdjIdem,
          payloadHash: hash({ badAdjIdem }),
        })}::jsonb)`,
      /已停用|已变化/,
    );

    // Now open Round 2 normally (notifyImmediately=true with formal letter)
    const r2Idem = `p3-r2-${Date.now()}`;
    const [r2Out] = await sql`SELECT v2_cmd_adjusted_round(${JSON.stringify({
      projectId,
      sourceRoundId: round1Id,
      entries: [{ sourceInvitationId: invB1, expectedSourceScopeId: scopeB1 }],
      notifyImmediately: true,
      enforceNextRoundLetter: true,
      channel: 'letter',
      documentLinks: [{ documentId: docLetterR2, purposes: ['rfq_outbound'] }],
      carryClarificationIds: [realTaskId],
      actorId: ACTOR_ID,
      actorName: ACTOR_NAME,
      idempotencyKey: r2Idem,
      payloadHash: hash({ r2Idem }),
    })}::jsonb) AS r`;
    const invB2 = r2Out.r.invitationIds[0];
    assert.ok(invB2, 'Round 2 invitation must be created');

    const r2ScopeItems = await sql`
      SELECT si.project_item_id FROM scope_items si
      JOIN rfq_invitations i ON i.current_scope_correspondence_id = si.correspondence_id
      WHERE i.id = ${invB2}::uuid
    `;
    const r2ItemIds = new Set(r2ScopeItems.map((x) => x.project_item_id));
    assert.ok(r2ItemIds.has(mainItem.id), 'R2 must include direct quoted item');
    assert.ok(r2ItemIds.has(bundlePeer.id), 'R2 must include origins-only bundle_total item');
    assert.ok(!r2ItemIds.has(retireItem.id), 'R2 MUST exclude inactive retired item');

    const r2Clars = await sql`SELECT question, review_context FROM clarifications WHERE invitation_id = ${invB2}::uuid`;
    assert.equal(r2Clars.length, 1, 'R2 should carry ONLY the real technical task, NOT listChangeRequote');
    assert.equal(r2Clars[0].question, '材质等级需确认');

    const [lcOldRow] = await sql`SELECT status, review_context FROM clarifications WHERE id = ${lcTaskId}::uuid`;
    assert.equal(lcOldRow.status, 'resolved', 'R1 listChangeRequote helper task must be resolved upon entering R2');
    assert.equal(lcOldRow.review_context?.decision, 'superseded_by_next_round');
    console.log('   PASS: Round-2 origins bundle carry, inactive exclusion, and listChangeRequote auto-resolve verified');

    console.log('ALL PHASE 3 REAL-PG E2E TESTS PASSED!');
  } finally {
    // Always leave dev DB completely spotless without masking primary test errors
    try {
      await sql`DELETE FROM purchase_awards WHERE project_id = ${projectId}::uuid`;
      await sql`SELECT v2_cmd_delete_project(${projectId}::uuid)`;
    } catch (e) {
      console.error('Project cleanup warning:', e);
    }
    try {
      await sql`DELETE FROM suppliers WHERE id IN (${supA}::uuid, ${supB}::uuid)`;
    } catch (e) {
      console.error('Supplier cleanup warning:', e);
    }
    await sql.end();
  }
}

main().catch((err) => {
  console.error('Phase 3 E2E failed:', err);
  process.exit(1);
});
