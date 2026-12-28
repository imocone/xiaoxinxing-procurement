import { requestAgain, testOriginal } from './request.mjs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import postgres from 'postgres';
import dotenv from 'dotenv';
dotenv.config({ path: '.env.local' });
assert.equal(process.env.FORCE_DB_BRANCH, 'dev');
const db = postgres(process.env.SUDA_DATABASE_URL || process.env.FORCE_DB_CONNECT_URL, { max: 3 });
const key = 'CHECK-' + Date.now();
let projectId;
const suppliers = [];
const sheet = async (rows, idempotencyKey = randomUUID()) =>
  (
    await db`select v2_cmd_requirement_sheet(${JSON.stringify({ projectId, idempotencyKey, payloadHash: key, rows })}::jsonb) res`
  )[0].res;
const decide = async (changes, idempotencyKey = randomUUID()) =>
  (
    await db`select v2_cmd_verified_awards(${JSON.stringify({ projectId, changes, idempotencyKey, payloadHash: key, actorId: 'tester' })}::jsonb) res`
  )[0].res;
try {
  projectId = (
    await db`insert into projects(code,name,owner_user_id) values(${key},${key},'tester') returning id`
  )[0].id;
  await db`insert into project_members(project_id,user_id,role,can_view_price) values(${projectId},'tester','owner',true)`;
  const row = {
    itemCode: '001',
    name: '空调',
    unit: '台',
    quantityRaw: '2',
    quantityNum: '2',
    specs: [
      { name: '温度', value: '15～25', unit: '°C', sourceRef: 'A!C3', sourceType: 'design_original' },
      {
        name: '工况',
        section: '工况',
        format: 'table',
        cells: [
          ['去向', '甲', '乙'],
          ['水量', '', '零'],
        ],
        value: '去向\t甲\t乙\n水量\t\t零',
        sourceType: 'user_confirmed',
      },
    ],
  };
  const first = await sheet([row, { ...row, itemCode: '001-1', parentCode: '001' }], key);
  assert.deepEqual(
    (await sheet([row, { ...row, itemCode: '001-1', parentCode: '001' }], key)).saved,
    first.saved,
  );
  const itemId = first.saved[0];
  await assert.rejects(
    sheet([
      { ...row, itemCode: '002' },
      { ...row, itemId, expectedLockVersion: 7 },
    ]),
    /LOCK_CONFLICT/,
  );
  assert.equal((await db`select id from project_items where project_id=${projectId}`).length, 2);
  const [read] =
    await db`select i.current_revision_id id,r.specs_json from project_items i join item_requirement_revisions r on r.id=i.current_revision_id where i.id=${itemId}`;
  assert.deepEqual(read.specs_json, row.specs);
  const choices = [];
  for (let i = 0; i < 3; i++) {
    const [{ id: supplierId }] =
      await db`insert into suppliers(code,name) values(${key + i},${key + i}) returning id`;
    suppliers.push(supplierId);
    const [{ res }] =
      await db`select v2_cmd_create_rfq_and_invite(${JSON.stringify({ projectId, eventKey: key, title: key, supplierIds: [supplierId], initialItems: [{ projectItemId: itemId }], notifyImmediately: false })}::jsonb) res`;
    const invitationId = res.invitationIds[0];
    const [draft] = await db`select * from correspondence where invitation_id=${invitationId}`;
    assert.equal(draft.delivery_status, 'pending_notify');
    await assert.rejects(db`select v2_cmd_record_correspondence(${JSON.stringify({projectId,invitationId,direction:'inbound',eventType:'inbound_files',requestId:draft.id,summary:'未发'})}::jsonb)`, /我方要求/);
    const [{ r }] =
      await db`select v2_cmd_issue_scope(${JSON.stringify({ projectId, invitationId, draftCorrespondenceId: draft.id, expectedLockVersion: 1, ...draft.pending_scope_payload_json, upsertItems: [{ projectItemId: itemId, inquiryQuantity: '1' }] })}::jsonb) r`;
    const [{ id: proposalId }] =
      await db`insert into supplier_proposals(project_id,invitation_id,proposal_code,title) values(${projectId},${invitationId},'1','报价') returning id`;
    const [{ id: documentId }] =
      await db`insert into documents(project_id,supplier_id,file_name) values(${projectId},${supplierId},'测试.pdf') returning id`;
    const publish = async (data) =>
      (await db`select v2_cmd_publish_checked(${JSON.stringify(data)}::jsonb) v`)[0].v;
    const firstQuote = {
      projectId,
      proposalId,
      expectedLockVersion: 1,
      publishMode: 'new_supplier_version',
      triggerType: 'initial_quote',
      basedOnScopeCorrespondenceId: r.correspondenceId,
      lines: [
        {
          id: 'line',
          lineNo: 1,
          responseType: 'offered',
          pricingRole: 'single_item',
          supplierItemName: '空调',
          quantityNum: '2',
          unit: '台',
          unitPriceDecimal: '1.235',
          supplierLineTotalMinor: '247',
          itemLinks: [{ projectItemId: itemId, coverageRole: 'supply_primary' }],
        },
      ],
      documentLinks: [{ documentId, purposes: ['quote', 'tech_agreement'] }],
    };
    let v = await publish(firstQuote);
    const [follow] = await db`select v2_qry_follow('tester',${projectId}) f`;
    assert.equal(follow.f.find((f) => f.invitationId === invitationId).quantities[itemId], '1');
    if (!choices.length) {
      const v2 = { ...firstQuote, expectedLockVersion: 2, triggerType: 'clarification_revision', recordChangeNote:'厂家修订' };
      await assert.rejects(publish(v2), /新的我方要求/);
      const quote = await testOriginal(db,projectId,supplierId,'V2.pdf');
      const fresh = quote.documentId;
      const pair = await requestAgain(db, projectId, invitationId, [quote]);
      await assert.rejects(publish({...v2,...pair}), /修正件/);
      await assert.rejects(
        publish({
          ...v2, ...pair,
          lines: [{ ...firstQuote.lines[0], supplierSpecText: '调整型号' }],
          documentLinks: [
            { documentId: fresh, purposes: ['quote'] },
            { documentId, purposes: ['tech_agreement'] },
          ],
        }),
        /新技术协议/,
      );
      const files = [{ documentId: fresh, purposes: ['quote'] }, { documentId, purposes: ['tech_agreement'] }];
      await assert.rejects(publish({...v2, documentLinks:files}),/新的我方要求/);
      v = await publish({
        ...v2, ...pair,
        documentLinks: [
          { documentId: fresh, purposes: ['quote'] },
          { documentId, purposes: ['tech_agreement'] },
        ],
      });
      assert.equal(v.supplierVersionNo, 2);
      const tech = await testOriginal(db,projectId,supplierId,'V3-tech.pdf',['tech_agreement']);
      const freshTech = tech.documentId;
      const nextPair = await requestAgain(db,projectId,invitationId,[tech]);
      await assert.rejects(
        publish({
          ...v2, ...nextPair,
          expectedLockVersion: 3,
          lines: [{ ...firstQuote.lines[0], supplierLineTotalMinor: '500' }],
          documentLinks: [
            { documentId: fresh, purposes: ['quote'] },
            { documentId: freshTech, purposes: ['tech_agreement'] },
          ],
        }),
        /新报价单/,
      );
      await assert.rejects(publish({...v2, ...pair, expectedLockVersion:3, documentLinks:[
        {documentId:fresh,purposes:['quote']},{documentId:freshTech,purposes:['tech_agreement']}
      ]}),/新的我方要求/);
      v = await publish({
        ...v2, ...nextPair,
        expectedLockVersion: 3,
        documentLinks: [
          { documentId: fresh, purposes: ['quote'] },
          { documentId: freshTech, purposes: ['tech_agreement'] },
        ],
      });
      assert.equal(v.supplierVersionNo, 3);
    }
    const [{ id: lineId }] = await db`select id from quote_lines where proposal_version_id=${v.versionId}`;
    choices.push({
      action: 'lock',
      versionId: v.versionId,
      entries: [{ itemId, lineId, revisionId: read.id, qty: '1' }],
    });
  }
  const [entry] =
    await db`select i.id,i.lock_version from proposal_versions v join rfq_invitations i on i.id=v.invitation_id where v.id=${choices[0].versionId}`;
  const [{ c }] =
    await db`select v2_cmd_send_clarification(${JSON.stringify({ projectId, invitationId: entry.id, raisedOnVersionId: choices[0].versionId, sendNow: false, questions: [{ question: '确认价格', issueType: 'price_check', targetItemIds: [itemId] }] })}::jsonb) c`;
  const question = {
    projectId,
    invitationId: entry.id,
    targetId: c.clarificationIds[0],
    expectedLockVersion: entry.lock_version,
    targetLock: 1,
    action: 'issueQuestion',
    idempotencyKey: randomUUID(),
    payloadHash: key,
  };
  await db`select v2_cmd_notice(${JSON.stringify(question)}::jsonb)`;
  await assert.rejects(decide([choices[0]]), /价格、商务/);
  await db`select v2_cmd_notice(${JSON.stringify({ ...question, actorId: 'tester', action: 'clarification', note: '撤回本次价格核对', targetLock: 2, idempotencyKey: randomUUID() })}::jsonb)`;
  // Even when the task is closed, accepting a difference does not prove compliance.
  const [{id:issueId}] = await db`insert into clarifications(project_id, invitation_id, scope_kind, question, status, review_context)
    select project_id, invitation_id, 'internal_decision', '数量', 'accepted_deviation',
      jsonb_build_object('proposalId',proposal_id,'versionId',id,'lineIds',jsonb_build_array(${choices[0].entries[0].lineId}::uuid),
        'kind','deviation','blocking',true,'decision','accepted') from proposal_versions where id=${choices[0].versionId}
    returning id`;
  await assert.rejects(decide([choices[0]]), /有效报价行/);
  await db`update clarifications set status='resolved',review_context=review_context||'{"decision":"mistake"}'::jsonb where id=${issueId}`;
  await db`update clarifications set status='open',review_context=(review_context-'decision')||'{"issueKey":"only-line"}'::jsonb where id=${issueId}`;
  const [proposal] = await db`select proposal_id from proposal_versions where id=${choices[0].versionId}`;
  const freshAttempt = {projectId,proposalId:proposal.proposal_id,actorId:'tester',idempotencyKey:randomUUID()};
  await assert.rejects(db`select v2_cmd_verified_publish(${JSON.stringify(freshAttempt)}::jsonb,'{"actorId":"tester"}'::jsonb,false)`, /仅关联旧报价行/);
  await db`update clarifications set status='resolved',review_context=review_context||'{"decision":"mistake"}'::jsonb where id=${issueId}`;
  await assert.rejects(decide([choices[0]]), /必配项/);
  const basis = '本轮仅采购主机，配套另购，厂家已确认可独立供应';
  for (const choice of choices) choice.entries[0].independentBasis = basis;
  const fullQty = {...choices[0],entries:[{...choices[0].entries[0],qty:'2'}]};
  for (const rule of [{ruleType:'unclear'},{ruleType:'requires_lines',requiredLineIds:[randomUUID()]}]) {
    await db`update proposal_versions set commercial_conditions_json=${JSON.stringify([rule])}::jsonb where id=${choices[0].versionId}`;
    await assert.rejects(decide([fullQty]), /整单采购/);
  }
  await db`update proposal_versions set commercial_conditions_json='[]'::jsonb where id=${choices[0].versionId}`;
  const [one] = await decide([choices[0]], key);
  const [stored] = await db`select entries from purchase_awards where project_id=${projectId} and version_id=${choices[0].versionId}`;
  assert.equal(stored.entries[0].independentBasis, basis);
  assert.equal(one.amount, '124');
  const editLocked = () => db`update clarifications set question=question where id=${question.targetId}`;
  await assert.rejects(editLocked(), /该询价已锁定/);
  await assert.rejects(db`update proposal_versions set request_id=request_id where id=${choices[0].versionId}`, /该询价已锁定/);
  assert.deepEqual((await decide([choices[0]], key))[0], one);
  const races = await Promise.allSettled(choices.slice(1).map((c) => decide([c])));
  assert.equal(races.filter((r) => r.status === 'fulfilled').length, 1);
  const denied = choices[races.findIndex((r) => r.status === 'rejected') + 1];
  await assert.rejects(decide([denied]), /合计锁定/);
  await assert.rejects(sheet([{ ...row, itemId, expectedLockVersion: 1, quantityNum: '1' }]), /已锁/);
  const [{ id: previousId }] =
    await db`select id from purchase_awards where project_id=${projectId} and version_id=${choices[0].versionId}`;
  await decide([{ action: 'commit', previousId, expectedLockVersion: 1, note: '已确认' }]);
  const release = { action: 'release', previousId, expectedLockVersion: 2 };
  await assert.rejects(decide([release]), /对外确认/);
  await decide([{ ...release, released: '已解除' }], key + 'release');
  await decide([{ ...release, released: '已解除' }], key + 'release');
  await assert.rejects(decide([release]), /已变化/);
  await editLocked();
  await decide([denied]);
  assert.equal(
    (await db`select id from purchase_awards where project_id=${projectId} and withdrawn_at is null`).length,
    2,
  );
  const [cur] = await db`select i.* from rfq_invitations i where i.id=${entry.id}`;
  const reopen = {
    projectId,
    sourceRoundId: cur.round_id,
    notifyImmediately: true,
    idempotencyKey: key + 'round',
    payloadHash: key,
    entries: [
      {
        sourceInvitationId: cur.id,
        expectedSourceScopeId: cur.current_scope_correspondence_id,
        expectedQuoteVersionIds: [choices[0].versionId],
        adjustedItems: [
          { projectItemId: itemId, itemRequirementRevisionId: read.id, inquiryQuantity: '1.5' },
        ],
      },
    ],
  };
  const issue = async (p) => (await db`select v2_cmd_adjusted_round(${JSON.stringify(p)}::jsonb) o`)[0].o;
  await assert.rejects(
    issue({
      ...reopen,
      entries: [
        {
          ...reopen.entries[0],
          adjustedItems: [{ projectItemId: itemId, itemRequirementRevisionId: randomUUID() }],
        },
      ],
    }),
    /变化/,
  );
  const next = await issue(reopen);
  assert.equal(next.roundNo, 2);
  assert.equal((await issue(reopen)).replayed, true);
  const [active] = await db`select v2_qry_follow('tester',${projectId}) f`;
  assert.equal(active.f.find((f) => f.invitationId === next.invitationIds[0]).quantities[itemId], '1.5');
  assert.equal(active.f.find((f) => f.invitationId === cur.id).newer, true);
  console.log(
    'Sheet rollback, table preservation, sent draft, atomic allocation race, commitment, release and replay passed',
  );
} finally {
  try {
    if (projectId) await db`delete from purchase_awards where project_id=${projectId}`;
    if (projectId) await db`select v2_cmd_delete_project(${projectId}::uuid)`;
    for (const id of suppliers) await db`delete from suppliers where id=${id}`;
  } finally {
    await db.end();
  }
}
