import {exerciseReview} from './review.mjs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
export async function exerciseLetters({
  call,
  sql,
  projectId,
  editor,
  viewer,
  peer,
  supplierId,
  docId,
  root,
  secret,
}) {
  const url = 'sourcing/projects/' + projectId + '/letters';
  const template = {
    kind: 'clarification',
    name: '技术澄清',
    title: '设备澄清函',
    issuer: '测试采购方',
    intro: '请按附件回复',
    body: '通用正文',
    closing: '请书面确认',
    supplier: '不应保存',
  };
  const save = { template, idempotencyKey: randomUUID() };
  await call(peer, url, 404);
  await call(viewer, url, 403, 'POST', save);
  const saved = await call(editor, url, 201, 'POST', save);
  assert.equal(saved.lockVersion, 1);
  assert.equal(saved.supplier, undefined);
  assert.equal(saved.body, template.body);
  assert.deepEqual(await call(editor, url, 201, 'POST', save), saved);
  const edit = { template: { ...saved, intro: '更新措辞' }, idempotencyKey: randomUUID() };
  assert.equal((await call(editor, url, 201, 'POST', edit)).lockVersion, 2);
  await call(editor, url, 409, 'POST', { ...edit, idempotencyKey: randomUUID() });
  const list = await call(editor, url, 200);
  assert.equal(list.filter((x) => x.id === saved.id && x.intro === '更新措辞').length, 1);
  const copy = await fetch(root + '/api/' + url + '/docx', {
    method: 'POST',
    headers: { authorization: secret, 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...template, items: [{ request: '报价范围' }] }),
  });
  assert.equal(copy.status, 201);
  assert.equal(
    Buffer.from(await copy.arrayBuffer())
      .subarray(0, 2)
      .toString(),
    'PK',
  );
  const [inv] = await sql`SELECT i.id FROM rfq_invitations i JOIN rfq_rounds r ON r.id=i.round_id
    WHERE i.project_id=${projectId} AND i.supplier_id=${supplierId} AND i.current_scope_correspondence_id IS NOT NULL
    ORDER BY r.round_no DESC LIMIT 1`;
  const iid = inv.id;
  const fresh = async () =>
    (await sql`SELECT lock_version FROM rfq_invitations WHERE id=${iid}`)[0].lock_version;
  const run = async (action, data, status = 201) =>
    call(editor, url + '/action', status, 'POST', {
      invitationId: iid,
      action,
      channel: 'phone',
      issues: [],
      summary: '电话核对',
      expectedLockVersion: await fresh(),
      idempotencyKey: randomUUID(),
      ...data,
    });
  const [original] = await sql`INSERT INTO documents (project_id,supplier_id,file_name,storage_path,contains_price)
    VALUES(${projectId},${supplierId},'技术协议.pdf','temporary/review.pdf',true) RETURNING id`;
  await exerciseReview({sql,call,editor,viewer,peer,projectId,invitationId:iid,documentId:original.id});
  const qs = ['通过量', '控制柜', '盖章协议'];
  const issue = await sql`INSERT INTO clarifications(project_id,invitation_id,issue_type,question,status)
    VALUES(${projectId},${iid},'technical',${qs[0]},'open') RETURNING id,lock_version AS "lockVersion"`;
  await run('send', { issues: issue, channel: 'letter' }, 400);
  await run('send', { issues: issue, channel: 'wechat', summary: '' }, 400);
  await run('send', { issues: issue, channel: 'phone', summary: '' }, 400);
  await run('send', { issues: issue, channel: 'wechat', documentIds: [docId] }, 400);
  await run('send', { issues: issue, channel: 'letter', documentIds: [docId] }, 400);
  const [pdf, png] = await sql`INSERT INTO documents (project_id,supplier_id,file_name,storage_path) VALUES
    (${projectId},${supplierId},'回复.pdf','temporary/letter.pdf'),(${projectId},${supplierId},'截图.png','temporary/screen.png') RETURNING id`;
  // 0033: Phone strictly requires non-empty summary even when attachments are provided.
  await run('send', { issues: issue, channel: 'phone', summary: '', documentIds: [png.id] }, 400);
  // 0032/0033: WeChat allows optional attachment AND PDF documents; verify both no-attachment and PDF attachment succeed then undo cleanly.
  const wxTextOnly = await run('send', { issues: issue, channel: 'wechat', summary: '微信文字先确认过机量' });
  await run('undo', { requestId: wxTextOnly.id });
  const wxWithPdf = await run('send', {
    issues: [{ ...issue[0], lockVersion: issue[0].lockVersion + 2 }],
    channel: 'wechat',
    summary: '',
    documentIds: [pdf.id],
  });
  await run('undo', { requestId: wxWithPdf.id });
  const freshIssue = await sql`SELECT id,lock_version AS "lockVersion" FROM clarifications WHERE id=${issue[0].id}`;
  const payload = {
    issues: freshIssue,
    newQuestions: qs.slice(1),
    documentIds: [png.id],
    expectedLockVersion: await fresh(),
    idempotencyKey: randomUUID(),
  };
  const send = await run('send', payload);
  assert.deepEqual(await run('send', payload), send);
  const requestId = send.id;
  const ws = 'sourcing/projects/' + projectId + '/invitations/' + iid + '/workspace';
  const initial = await call(editor, ws, 200);
  assert.equal(initial.locked, false);
  assert.equal(
    initial.clarifications.filter((q) => q.refs.some((r) => r.correspondenceId === requestId)).length,
    3,
  );
  assert.equal(initial.correspondences.find((c) => c.id === requestId).channel, 'phone');
  const read =
    async () => sql`SELECT q.id,q.lock_version AS "lockVersion",q.status,q.resolution_note FROM clarifications q
    JOIN clarification_refs f ON f.clarification_id=q.id WHERE f.correspondence_id=${requestId} ORDER BY q.id`;
  const rows = await read();
  assert.equal(rows.length, 3);
  assert.ok(rows.every((q) => q.status === 'sent'));
  await run('reply', { requestId, issues: rows, expectedLockVersion: payload.expectedLockVersion }, 409);
  const rDefault = await run('reply', { requestId, issues: rows.slice(0, 2) });
  assert.equal((await read()).filter((q) => q.status === 'replied_pending_verify').length, 2);
  await run('undo', { requestId: rDefault.id });
  const r1 = await run('reply', { requestId, decision: 'satisfied', issues: (await read()).slice(0, 2) });
  assert.equal((await read()).filter((q) => q.status === 'resolved').length, 2);
  await run('undo', { requestId: r1.id });
  assert.ok((await read()).every((q) => q.status === 'sent'));
  const waiting = await read();
  const pending = await run('reply', { requestId, decision: 'pending', issues: [waiting[0]] });
  const partial = await read();
  assert.equal(partial[0].status, 'replied_pending_verify');
  assert.equal(partial[1].status, 'sent');
  await run('undo', { requestId: pending.id });
  const review = await read();
  await run('reply', { requestId, decision: 'pending', issues: [review[0]] });
  await run('verify', { decision: 'revise', issues: [(await read())[0]], summary: '还需补报' });
  assert.equal((await read())[0].status,'open');
  const retry = await run('send', { issues: [(await read())[0]] });
  await run('reply', { requestId: retry.id, decision: 'pending', issues: [(await read())[0]] });
  await run('verify', { decision: 'satisfied', issues: [(await read())[0]], summary: '核对实供清单，确认满足' });
  assert.equal((await read())[0].status,'resolved');
  const again = await read();
  // The first question was resolved through the revised response.
  await run('reply', { requestId, issues: [again[0]] }, 409);
  await run('reply', { requestId, decision: 'satisfied', issues: [again[1]], channel: 'letter', documentIds: [pdf.id] });
  await run('end', { issues: [again[2]], summary: '' }, 400);
  await run('end', { issues: [again[2]], summary: '范围取消' });
  assert.ok((await read()).every((q) => q.status === 'resolved'));
  const proof = await run('supplement', {
    requestId,
    issues: await read(),
    channel: 'wechat',
    documentIds: [png.id],
  });
  const after = await call(editor, ws, 200);
  const correction = after.correspondences.find((c) => c.id === proof.id);
  assert.equal(correction.requestId, requestId);
  assert.deepEqual(correction.documentIds, [png.id]);
  assert.equal(
    after.correspondences.filter((c) => c.direction === 'inbound' && c.requestId === requestId).length,
    2,
  );
  const tree = await call(editor, 'sourcing/projects/' + projectId + '/workbench-tree', 200);
  const branch = tree.items.flatMap((node) => node.rounds).find((r) => r.invitation.id === iid);
  assert.equal(branch.locked, false);
  assert.ok(branch.events.every((e) => e.id !== proof.id));
  assert.ok((await read()).every((q) => q.status === 'resolved'));
  await run('undo', { requestId }, 409);
  const sent = await run('send', { newQuestions: ['误登记'] });
  await run('undo', { requestId: sent.id });
  assert.equal((await sql`select id from correspondence where id=${sent.id}`).length, 0);
}
