import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { testOriginal } from './request.mjs';

// Synthetic 青峰 fixture, in the disposable project. The actual dev data is never selected.
export async function exerciseVersionLifecycle(sql, projectId, supplierId, itemIds) {
  const [rfq] = await sql`SELECT v2_cmd_create_rfq_and_invite(${JSON.stringify({
    projectId, eventKey: 'VL-' + randomUUID(), title: '补齐四份设备参数', supplierIds: [supplierId],
    initialItems: itemIds.map(projectItemId => ({ projectItemId })), notifyImmediately: true,
  })}::jsonb) AS result`;
  const invitationId = rfq.result.invitationIds[0];
  const [inv] = await sql`SELECT current_scope_correspondence_id AS scope FROM rfq_invitations WHERE id=${invitationId}`;
  const proposals = await sql`INSERT INTO supplier_proposals(project_id,invitation_id,proposal_code,title)
    VALUES (${projectId},${invitationId},'S1','主方案'),(${projectId},${invitationId},'S2','备选方案') RETURNING id`;
  const proposalId = proposals[0].id;
  const actorId = 'u_e2e';
  const lock = async () => (await sql`SELECT lock_version FROM rfq_invitations WHERE id=${invitationId}`)[0].lock_version;
  const command = async (args) => ({
    projectId, invitationId, actorId, expectedLockVersion: await lock(),
    idempotencyKey: randomUUID(), payloadHash: randomUUID(), ...args,
  });
  const record = async args => (await sql`SELECT v2_cmd_record_correspondence(${JSON.stringify(await command({
    direction:'inbound', summary:'来件', ...args,
  }))}::jsonb) r`)[0].r.correspondenceId;
  const clarify = async args => (await sql`SELECT v2_cmd_clarification_action(${JSON.stringify(await command({
    channel:'wechat', summary:'请确认报价', ...args,
  }))}::jsonb) r`)[0].r.id;
  const sha = 'c'.repeat(64);
  const quote = await testOriginal(sql,projectId,supplierId,'原报价单.pdf',['quote'],sha);
  const original = { documentId:quote.documentId,sha256:sha };
  const originalKey = proposalId+':'+sha;
  const originalHash = randomUUID();
  const primary = await record({ eventType:'inbound_files',requestId:inv.scope,documentLinks:[quote] });
  const amount = '1195250000';
  const scope = await sql`SELECT project_item_id,snapshot_item_code FROM scope_items WHERE correspondence_id=${inv.scope} ORDER BY project_item_id`;
  const lines = scope.map((item,i)=>({
    id:'row-'+i, lineNo:i+1, responseType:'offered', pricingRole:'single_item',
    supplierItemName:['C1','C3','W3','W4'][i], supplierLineTotalMinor:'298812500',
    sourceDocumentId:quote.documentId, itemLinks:[{projectItemId:item.project_item_id,coverageRole:'supply_primary'}],
  }));
  const base = {
    projectId, proposalId, actorId, expectedLockVersion:1, expectedPreviousVersionId:null, originalHash,
    publishMode:'new_supplier_version', triggerType:'initial_quote', basedOnScopeCorrespondenceId:inv.scope,
    primaryCorrespondenceId:primary, requestId:inv.scope, currency:'CNY', minorUnit:2, coverTotalMinor:amount,
    idempotencyKey:randomUUID(), payloadHash:randomUUID(), documentLinks:[quote], lines,
    receipt:{
      invitationLock:await lock(),documents:[{id:quote.documentId,sha256:sha,kind:'quote',pages:1}],
      origins:scope.map((item,i)=>({lineNo:i+1,order:i+1,code:item.snapshot_item_code,kind:'matched',originalMinor:'298812500'})),
      fields:[], issues:[{
        issueKey:'vl-carry-open',kind:'clarify',scopeKind:'supplier',group:'params',blocking:true,
        title:'首报缺技术参数待补齐',question:'请补交技术参数',requirement:'须附技术参数',response:'首报未附',impact:'无法核型',
        lineNos:[1],itemIds:[scope[0].project_item_id],pins:[{documentId:quote.documentId,page:1}],
      }], suggestions:[],
    },
  };
  const verified = async (body,preview=false) => (await sql`SELECT v2_cmd_verified_publish(
    ${JSON.stringify(body)}::jsonb,${JSON.stringify({actorId,originalKey})}::jsonb,${preview}) r`)[0].r;
  const checked = async body => (await sql`SELECT v2_cmd_publish_checked(${JSON.stringify(body)}::jsonb) r`)[0].r;
  assert.equal((await verified(base,true)).originalStatus,'unregistered');
  await sql`INSERT INTO command_receipts(project_id,command_type,idempotency_key,payload_hash,response_json)
    VALUES (${projectId},'quote_original',${originalKey},${originalHash},${JSON.stringify({original,actorId})}::jsonb)`;
  const v1 = await verified(base);
  const alternate = await checked({...base,proposalId:proposals[1].id,receipt:undefined,idempotencyKey:randomUUID()});
  const requestId = await clarify({action:'send',newQuestions:['请确认运费']});
  const task = async () => (await sql`SELECT id,lock_version AS "lockVersion",status FROM clarifications
    WHERE invitation_id=${invitationId} AND question='请确认运费'`)[0];
  const waiting = await task();
  assert.equal(waiting.status,'sent');
  const update = {eventType:'supplier_update',targetProposalId:proposalId,basedOnScopeId:inv.scope};
  const tech = [];
  for (const name of ['C1','C3','W3','W4']) tech.push(await testOriginal(sql,projectId,supplierId,name+'.pdf',['tech_agreement']));
  const duplicate = await testOriginal(sql,projectId,supplierId,'重复报价.pdf',['quote'],sha);
  const root = await record({...update,documentLinks:[...tech.slice(0,3),duplicate]});
  const appendix = await record({eventType:'inbound_files',supplementTo:root,documentLinks:[tech[3]]});
  await assert.rejects(record({eventType:'inbound_files',supplementTo:appendix,documentLinks:[quote]}), /主来件/);
  const next = {
    ...base, expectedLockVersion:2,expectedPreviousVersionId:v1.versionId,requestId:null,
    primaryCorrespondenceId:root,triggerType:'supplier_voluntary_revision',recordChangeReason:'doc_supplement',
    recordChangeNote:'补齐 C1/C3/W3/W4 参数，报价不变',idempotencyKey:randomUUID(),payloadHash:randomUUID(),
    documentLinks:[quote,...tech],
    receipt:{...base.receipt,invitationLock:await lock(),documents:[...base.receipt.documents,
      ...await sql`SELECT id,content_sha256 AS sha256,'technical' AS kind,1 AS pages FROM documents
          WHERE id=ANY(${`{${tech.map(d=>d.documentId).join(',')}}`}::uuid[])`],
      fields:[
        ...tech.map((d,i)=>({id:'f'+i,lineNo:i+1,group:'params',label:'功率',value:'90 kW',pins:[{documentId:d.documentId,page:1}]})),
        {id:'fs0',lineNo:1,group:'supply',label:'供货范围',value:'含消泡桶、液压站及电控',pins:[{documentId:tech[0].documentId,page:1}]},
      ],
    },
  };
  await assert.rejects(verified({...next,recordChangeNote:' \t'}),/recordChangeNote/);
  await assert.rejects(verified({...next,expectedPreviousVersionId:null}),/前版/);
  await assert.rejects(verified({...next,originalHash:'changed'},true),/原表已登记/);
  await assert.rejects(checked({...next,proposalId:proposals[1].id,expectedPreviousVersionId:alternate.versionId}),/方案/);
  await assert.rejects(checked({...next,documentLinks:[duplicate],lines:lines.map(x=>({...x,sourceDocumentId:duplicate.documentId}))}),/修正件/);
  await assert.rejects(verified({...next,deliveryTerms:'运费另计'}),/新报价单/);
  const preview = await verified(next,true);
  assert.equal(preview.originalStatus,'registered');
  assert.deepEqual(preview.documentOrigins.map(o=>o.origin),['carried','received','received','received','received']);
  assert.equal(preview.documentOrigins[4].correspondenceId,appendix);
  assert.equal((await sql`SELECT count(*)::int AS n FROM proposal_versions WHERE proposal_id=${proposalId}`)[0].n,1);
  const v2 = await verified(next);
  assert.equal(v2.supplierVersionNo,2);
  assert.equal((await verified(next)).replayed,true);
  await assert.rejects(checked({...next,expectedLockVersion:3,expectedPreviousVersionId:v2.versionId,
    idempotencyKey:randomUUID(),payloadHash:randomUUID()}), /已使用/);
  await assert.rejects(verified({...next,payloadHash:randomUUID()}),/IDEMPOTENCY_CONFLICT/);
  await assert.rejects(sql`INSERT INTO document_links(project_id,document_id,correspondence_id)
    VALUES(${projectId},${quote.documentId},${root})`, /同批补件/);
  assert.deepEqual(await task(),waiting);
  await assert.rejects(sql`UPDATE proposal_versions SET previous_version_id=NULL WHERE id=${v2.versionId}`,/来源不可改写/);
  const [proof] = await sql`SELECT response_json AS evidence FROM command_receipts WHERE project_id=${projectId}
    AND command_type='quote_verified' AND idempotency_key=${v2.versionId}`;
  assert.equal(proof.evidence.previousVersionId,v1.versionId);
  assert.equal(proof.evidence.documentOrigins[0].fromVersionId,v1.versionId);
  assert.equal(proof.evidence.snapshotFields.length,5);
  assert.equal(proof.evidence.recordChangeNote,next.recordChangeNote);
  assert.equal(proof.evidence.triggerType,next.triggerType);
  const [desk] = await sql`SELECT v2_qry_invitation_workspace(${projectId},${actorId},${invitationId}) AS result`;
  assert.equal(desk.result.writable,true);
  const persisted = desk.result.proposalsBundle.versions.find(v=>v.id===v2.versionId);
  assert.equal(persisted.previousVersionId,v1.versionId);
  assert.equal(persisted.requestId,null);
  assert.equal(desk.result.correspondences.find(c=>c.id===appendix).supplementTo,root);
  await sql`UPDATE agreement_reviews SET sheet=sheet || '{"fields":[]}'::jsonb WHERE version_id=${v2.versionId}`;
  const [frozen]=await sql`SELECT response_json->'snapshotFields' AS fields FROM command_receipts
    WHERE project_id=${projectId} AND command_type='quote_verified' AND idempotency_key=${v2.versionId}`;
  assert.deepEqual(frozen.fields,proof.evidence.snapshotFields);
  await assert.rejects(record({eventType:'inbound_files',supplementTo:root,documentLinks:[quote]}),/已发布/);
  const undo = await command({targetCorrespondenceId:root,undoReason:'已发版不可撤销'});
  await assert.rejects(sql`SELECT v2_cmd_undo_supplier_update(${JSON.stringify(undo)}::jsonb)`,/被引用/);
  const revision = await verified({...next,expectedLockVersion:3,expectedPreviousVersionId:v2.versionId,
    publishMode:'internal_revision',triggerType:'initial_quote',baseVersionId:v2.versionId,
    idempotencyKey:randomUUID(),payloadHash:randomUUID(),recordChangeNote:'更正录入笔误',
    receipt:{...next.receipt,invitationLock:await lock()}});
  const [fixed] = await sql`SELECT * FROM proposal_versions WHERE id=${revision.versionId}`;
  assert.equal(fixed.entry_revision,2);
  assert.equal(fixed.previous_version_id,v1.versionId);
  assert.equal(fixed.trigger_type,next.triggerType);
  assert.equal(fixed.request_id,null);
  assert.equal(fixed.primary_correspondence_id,root);
  await clarify({action:'reply',requestId,summary:'微信说明，仍待改价',issues:[waiting]});
  const pending=await task();
  assert.equal(pending.status,'replied_pending_verify');
  const changed=await testOriginal(sql,projectId,supplierId,'运费修订.pdf');
  const second=await clarify({action:'reply',requestId,summary:'补交新报价',issues:[pending],documentIds:[changed.documentId]});
  const v3 = await checked({...next,receipt:undefined,expectedLockVersion:4,expectedPreviousVersionId:revision.versionId,
    triggerType:'clarification_revision',primaryCorrespondenceId:second,requestId,documentLinks:[changed,...tech],
    recordChangeNote:'补充运费条款',deliveryTerms:'含运费',idempotencyKey:randomUUID(),payloadHash:randomUUID(),
    lines:lines.map(x=>({...x,sourceDocumentId:changed.documentId})),answeredClarificationIds:[pending.id]});
  assert.equal(v3.supplierVersionNo,3);
  const [row] = await sql`SELECT request_id,previous_version_id FROM proposal_versions WHERE id=${v3.versionId}`;
  assert.equal(row.request_id,requestId);
  assert.equal(row.previous_version_id,revision.versionId);
  const [replies] = await sql`SELECT count(*)::int AS n FROM correspondence WHERE request_id=${requestId} AND direction='inbound'`;
  assert.equal(replies.n,2);
}
