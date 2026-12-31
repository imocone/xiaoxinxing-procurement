import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { testOriginal } from './request.mjs';

// Use separate transactions so that the award time really divides old and new records.
export async function exercisePostAwardRevision(sql) {
  assert.equal(process.env.FORCE_DB_BRANCH, 'dev');
  const key = 'R59-' + randomUUID().slice(0, 12);
  const actorId = 'u_e2e';
  const [project] = await sql`INSERT INTO projects(code,name,owner_user_id)
    VALUES (${key},${key},${actorId}) RETURNING id`;
  const projectId = project.id;
  const suppliers = [];
  const command = (data) => JSON.stringify({
    projectId, actorId, idempotencyKey: randomUUID(), payloadHash: randomUUID(), ...data,
  });
  const sheet = async (rows) =>
    (await sql`SELECT v2_cmd_requirement_sheet(${command({ rows })}::jsonb) r`)[0].r.saved;
  const revision = async (id) => (await sql`SELECT current_revision_id AS rev, lock_version AS lock
    FROM project_items WHERE project_id=${projectId} AND id=${id}`)[0];
  const state = async (invitationId) => (await sql`SELECT current_scope_correspondence_id AS scope, lock_version AS lock
    FROM rfq_invitations WHERE project_id=${projectId} AND id=${invitationId}`)[0];
  const invitationCommand = async (invitationId, data) =>
    command({ invitationId, expectedLockVersion: (await state(invitationId)).lock, ...data });
  const snapshot = async (scope) => Array.from(await sql`SELECT project_item_id AS id,
    item_requirement_revision_id AS rev, inquiry_quantity AS qty
    FROM scope_items WHERE project_id=${projectId} AND correspondence_id=${scope} ORDER BY project_item_id`);
  const impacts = async (iid, uid = actorId) => (await sql`SELECT v2_qry_list_change_impacts(${projectId},${uid},${iid}) r`)[0].r;
  const counts = async (uid = actorId) =>
    (await sql`SELECT v2_qry_list_change_counts(${projectId},${uid}) r`)[0].r;
  const send = async (iid, data) =>
    (await sql`SELECT v2_cmd_clarification_action(${await invitationCommand(iid, {
      action: 'send', channel: 'wechat', issues: [], ...data,
    })}::jsonb) r`)[0].r.id;
  const receive = async (iid, data) =>
    (await sql`SELECT v2_cmd_record_correspondence(${await invitationCommand(iid, {
      direction: 'inbound', channel: 'wechat', summary: '收到厂家文件', ...data,
    })}::jsonb) r`)[0].r.correspondenceId;
  const publish = async (data) =>
    (await sql`SELECT v2_cmd_verified_publish(${command(data)}::jsonb, ${JSON.stringify({ actorId })}::jsonb, false) r`)[0].r;
  const row = (n) => ({ itemCode: 'EQ-' + n, itemKind: 'demand', name: '设备' + n,
    quantityNum: n === 1 ? '2' : '1', quantityRaw: n === 1 ? '2' : '1', unit: '台', modelSpec: '原规格', specs: [] });
  async function upgrade(id, number) {
    const before = await revision(id);
    await sheet([{ ...row(number), itemId: id, expectedLockVersion: before.lock, modelSpec: '新规格', changeReason: '调整规格' }]);
    const after = await revision(id);
    assert.notEqual(after.rev, before.rev);
    return { projectItemId: id, itemRequirementRevisionId: after.rev };
  }

  async function offer(code, ids) {
    const [{ id: supplierId }] = await sql`INSERT INTO suppliers(code,name)
      VALUES(${key + code},${key + code}) RETURNING id`;
    suppliers.push(supplierId);
    const [{ r }] = await sql`SELECT v2_cmd_create_rfq_and_invite(${command({
      eventKey: key, title: key, supplierIds: [supplierId], notifyImmediately: true,
      initialItems: ids.map((projectItemId) => ({ projectItemId, inquiryQuantity: '1 台' })),
    })}::jsonb) r`;
    const iid = r.invitationIds[0];
    const { scope } = await state(iid);
    const [{ id: proposalId }] = await sql`INSERT INTO supplier_proposals(project_id,invitation_id,proposal_code,title)
      VALUES(${projectId},${iid},'S1','主方案') RETURNING id`;
    const quote = await testOriginal(sql, projectId, supplierId, '首报.pdf');
    const tech = await testOriginal(sql, projectId, supplierId, '原协议.pdf', ['tech_agreement']);
    const documentLinks = [quote, tech];
    const primaryCorrespondenceId = await receive(iid, { eventType: 'inbound_files', requestId: scope, documentLinks });
    const lines = ids.map((projectItemId, index) => ({
      id: 'line-' + index, lineNo: index + 1, supplierItemName: '设备-' + index,
      responseType: 'offered', pricingRole: 'single_item', unit: '台', quantityNum: '1',
      unitPriceDecimal: '100', supplierLineTotalMinor: '10000',
      itemLinks: [{ projectItemId, coverageRole: 'supply_primary' }],
    }));
    const base = { proposalId, publishMode: 'new_supplier_version', currency: 'CNY', minorUnit: 2, lines };
    const v1 = await publish({ ...base, expectedLockVersion: 1, triggerType: 'initial_quote',
      requestId: scope, basedOnScopeCorrespondenceId: scope, primaryCorrespondenceId, documentLinks });
    assert.equal(v1.supplierVersionNo, 1);
    return { iid, supplierId, scope, base, tech, vid: v1.versionId };
  }

  try {
    const viewer = key + '-tech';
    await sql`INSERT INTO project_members(project_id,user_id,role,can_view_price)
      VALUES(${projectId},${actorId},'owner',true),(${projectId},${viewer},'viewer',false)`;
    const ids = await sheet(Array.from({ length: 21 }, (_, i) => row(i + 1)));
    const [changed, winner] = ids;
    const a = await offer('A', ids.slice(0, 20));
    const b = await offer('B', [winner]);
    const original = await snapshot(a.scope);
    assert.equal(original.length, 20);
    assert.ok(original.every((it) => it.qty === '1 台' && it.id !== ids[20]));
    const first = await upgrade(changed, 1);

    // Ordinary questions and voluntary supplier files have no scope side effects.
    const question = await send(a.iid, { summary: '请确认交期', newQuestions: ['交期几天？'] });
    assert.equal((await state(a.iid)).scope, a.scope);
    const voluntary = await testOriginal(sql, projectId, a.supplierId, '主动补件.pdf');
    await receive(a.iid, { eventType: 'supplier_update', targetProposalId: a.base.proposalId,
      basedOnScopeId: a.scope, documentLinks: [voluntary] });
    assert.equal((await state(a.iid)).scope, a.scope);
    assert.deepEqual(await snapshot(a.scope), original);
    assert.deepEqual((await impacts(a.iid)).map((it) => [it.projectItemId, it.requoteSent]), [[changed, false]]);

    const ack = (expectedRevisionId) => invitationCommand(a.iid, {
      proposalVersionId: a.vid, items: [{ projectItemId: changed, expectedRevisionId }], note: '核实规格',
    });
    const old = original.find((it) => it.id === changed).rev;
    const stale = await ack(old);
    await assert.rejects(sql`SELECT v2_cmd_accept_list_change(${stale}::jsonb)`, /设备修订/);
    const current = await ack(first.itemRequirementRevisionId);
    await sql`SELECT v2_cmd_accept_list_change(${current}::jsonb)`;
    const [accepted] = await impacts(a.iid);
    assert.equal(accepted.accepted, true);
    assert.equal(accepted.acceptedRevisionId, first.itemRequirementRevisionId);
    assert.equal(accepted.acceptedBy, actorId);
    assert.ok(accepted.acceptedAt);
    const [technical] = await impacts(a.iid, viewer);
    assert.equal(technical.acceptedBy, null);
    assert.equal(technical.newModelSpec, '新规格');
    assert.equal(technical.oldModelSpec, '原规格');
    assert.equal(technical.proposalVersionId, a.vid);
    assert.equal((await counts())[a.iid], undefined);
    const staleRevoke = await ack(old);
    await assert.rejects(sql`SELECT v2_cmd_revoke_list_change_accept(${staleRevoke}::jsonb)`, /认可状态/);
    await sql`SELECT v2_cmd_revoke_list_change_accept(${await ack(first.itemRequirementRevisionId)}::jsonb)`;
    assert.equal((await impacts(a.iid))[0].accepted, false);
    assert.deepEqual((await counts(viewer))[a.iid], { pending: 1, sent: 0 });

    await assert.rejects(send(a.iid, { summary: '范围外', scopeUpdates: [
      { projectItemId: ids[20], itemRequirementRevisionId: (await revision(ids[20])).rev },
    ] }), /本厂已询设备/);
    const updated = await send(a.iid, { summary: '请按新规格重报第一项', scopeUpdates: [first] });
    assert.equal((await state(a.iid)).scope, updated);
    assert.deepEqual(await snapshot(updated), original.map((it) =>
      it.id === changed ? { ...it, rev: first.itemRequirementRevisionId } : it));
    assert.deepEqual(await snapshot(a.scope), original);
    assert.deepEqual((await counts())[a.iid], { pending: 0, sent: 1 });
    const [{ bundle }] = await sql`SELECT v2_qry_evaluation_bundle(${projectId},${actorId},
      ARRAY[${a.vid}::uuid], 'selected_union',NULL,NULL) bundle`;
    assert.equal(bundle.invitations[0].eligible, true);
    assert.equal(bundle.proposalsBundle.versions[0].id, a.vid);
    assert.deepEqual(bundle.listChanges.map((it) => [it.projectItemId, it.requoteSent]), [[changed, true]]);
    assert.equal(bundle.scopeItems.filter((it) => it.correspondenceId === updated && it.inquiryQuantity === '1 台').length, 20);
    const available = await sql`SELECT pi.id,pi.current_revision_id AS rev,l.id AS line,
        v2_item_awardable(pv,pi.id,pi.current_revision_id) AS eligible
      FROM proposal_versions pv JOIN quote_lines l ON l.proposal_version_id=pv.id
      JOIN quote_line_items li ON li.quote_line_id=l.id JOIN project_items pi ON pi.id=li.project_item_id
      WHERE pv.project_id=${projectId} AND pv.id=${a.vid}`;
    assert.deepEqual(available.filter((x) => !x.eligible).map((x) => x.id), [changed]);
    const entries = available.filter((x) => x.eligible).map((x) =>
      ({ itemId: x.id, revisionId: x.rev, lineId: x.line, qty: '1' }));
    assert.equal(entries.length, 19);
    const [{ awarded }] = await sql`SELECT v2_cmd_verified_awards(${command({
      changes: [{ action: 'lock', versionId: a.vid, entries }],
    })}::jsonb) awarded`;
    assert.equal(awarded.length, 19);

    // Both suppliers quoted EQ-2. Only A won. Existing V1 stays immutable when A reports V2.
    const next = await upgrade(winner, 2);
    assert.deepEqual(await impacts(b.iid), []);
    assert.equal((await counts())[b.iid], undefined);
    assert.equal((await counts(viewer))[b.iid], undefined);
    const hit = (await impacts(a.iid)).find((it) => it.projectItemId === winner);
    assert.equal(hit.awardedToThisSupplier, true);
    assert.equal(hit.requoteSent, false);
    assert.equal(hit.proposalVersionId, a.vid);
    const [{ desk }] = await sql`SELECT v2_qry_invitation_agreement(${projectId},${actorId},${a.iid}) desk`;
    assert.equal(desk.writable, true);
    const [{ task }] = await sql`SELECT v2_cmd_agreement_review(${await invitationCommand(a.iid, {
      action: 'task', versionId: a.vid, lineId: '', question: '第二项请调价并确认沿用前版技术协议', scopeKind: 'supplier',
      context: { versionId: a.vid, lineId: '', itemIds: [winner], listChangeRequote: true, pins: [] },
    })}::jsonb) task`;
    const [pending] = await sql`SELECT id, lock_version AS "lockVersion" FROM clarifications
      WHERE project_id=${projectId} AND id=${task.id} AND status='open'`;
    assert.equal(pending.id, task.id);
    assert.equal((await impacts(a.iid)).find((it) => it.projectItemId === winner).requoteSent, false);
    const requestId = await send(a.iid, { summary: '第二项按新要求调整价格', scopeUpdates: [next], issues: [pending] });
    assert.equal((await state(a.iid)).scope, requestId);
    assert.deepEqual((await counts())[a.iid], { pending: 0, sent: 2 });
    const fresh = await testOriginal(sql, projectId, a.supplierId, '调整报价.pdf');
    const primaryCorrespondenceId = await receive(a.iid, {
      eventType: 'inbound_files', requestId, answeredClarificationIds: [task.id], documentLinks: [fresh],
    });
    const [{ lock_version }] = await sql`SELECT lock_version FROM supplier_proposals WHERE id=${a.base.proposalId}`;
    const v2 = await publish({ ...a.base, expectedLockVersion: lock_version, expectedPreviousVersionId: a.vid,
      triggerType: 'post_append_rebid', requestId, primaryCorrespondenceId, basedOnScopeCorrespondenceId: requestId,
      recordChangeNote: '按新清单调价，厂家确认沿用原协议', documentLinks: [fresh, a.tech],
      lines: a.base.lines.map((line) => line.itemLinks[0].projectItemId === winner
        ? { ...line, unitPriceDecimal: '110', supplierLineTotalMinor: '11000' } : line) });
    assert.equal(v2.supplierVersionNo, 2);
    const [latest] = await sql`SELECT pv.id,pv.previous_version_id FROM supplier_proposals sp
      JOIN proposal_versions pv ON pv.id=sp.latest_version_id WHERE sp.id=${a.base.proposalId}`;
    assert.equal(latest.id, v2.versionId);
    assert.equal(latest.previous_version_id, a.vid);
    assert.deepEqual(await impacts(a.iid), []);
    assert.deepEqual(await impacts(b.iid), []);
    await assert.rejects(sql`UPDATE proposal_versions SET request_id=request_id WHERE id=${a.vid}`, /该询价已锁定/);
    await assert.rejects(sql`UPDATE correspondence SET summary=summary WHERE id=${question}`, /该询价已锁定/);
    const [{ id: oldQuestion }] = await sql`SELECT q.id FROM clarifications q JOIN clarification_refs f
      ON f.clarification_id=q.id WHERE f.correspondence_id=${question} AND q.invitation_id=${a.iid}`;
    await assert.rejects(sql`UPDATE clarifications SET question=question WHERE id=${oldQuestion}`, /该询价已锁定/);
    console.log('0059 单厂范围、认可撤销、19 项独立选定、落选屏蔽与定标后换版通过');
  } finally {
    const [{ result }] = await sql`SELECT v2_cmd_delete_project(${projectId}) result`;
    assert.equal(result.ok, true);
    for (const id of suppliers) await sql`DELETE FROM suppliers WHERE id=${id}`;
  }
}
