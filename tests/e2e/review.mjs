import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
export async function exerciseReview({
  sql,
  call,
  editor,
  viewer,
  peer,
  projectId,
  invitationId,
  documentId,
}) {
  const base = 'sourcing/projects/' + projectId;
  const path = base + '/review';
  const ws = base + '/invitations/' + invitationId + '/workspace';
  const [proposal] =
    await sql`INSERT INTO supplier_proposals(project_id,invitation_id,proposal_code,title)
 VALUES(${projectId},${invitationId},'review_test','协议核实') RETURNING id`;
  const [version] =
    await sql`INSERT INTO proposal_versions(project_id,invitation_id,proposal_id,supplier_version_no,based_on_scope_correspondence_id)
 VALUES(${projectId},${invitationId},${proposal.id},1,(SELECT current_scope_correspondence_id FROM rfq_invitations WHERE id=${invitationId})) RETURNING id`;
  const [line] =
    await sql`INSERT INTO quote_lines(project_id,proposal_version_id,line_no,response_type,pricing_role,supplier_item_name)
 VALUES(${projectId},${version.id},1,'tech_only','single_item','破碎机') RETURNING id`;
  await sql`UPDATE supplier_proposals SET latest_version_id=${version.id} WHERE id=${proposal.id}`;
  await sql`INSERT INTO document_links(project_id,document_id,proposal_version_id,link_purposes_json)
 VALUES(${projectId},${documentId},${version.id},'["tech_agreement"]')`;
  const get = async () => (await call(editor, ws, 200)).agreement;
  const pins = [
    { documentId, page: 3, x: 33.3, y: 45.7 },
    { documentId, page: 5, clause: '供货范围' },
  ];
  const ctx = { versionId: version.id, lineId: line.id };
  const initial = {
    invitationId,
    ...ctx,
    action: 'task',
    question: '配套电机是否含价？',
    context: { ...ctx, pins, suggestionId: 'check', fieldId: 'motor' },
    expectedLockVersion: (await get()).lockVersion,
    idempotencyKey: randomUUID(),
  };
  await call(peer, path + '/tasks', 404);
  const preview = path + '/documents/' + documentId + '/pdf';
  await call(peer, preview, 404);
  await call(viewer, preview, 403);
  await call(editor, preview, 404);
  const listed = async () => (await call(editor, 'documents/project/' + projectId, 200)).items.find(d => d.id === documentId);
  assert.ok(!(await listed()).hasPagePreview);
  await sql`INSERT INTO review_previews(project_id,document_id,source_sha256,page_count,pdf_base64)
    SELECT project_id,id,coalesce(content_sha256,repeat('a',64)),1,'JVBERi0=' FROM documents WHERE id=${documentId}`;
  assert.equal((await listed()).hasPagePreview, true);
  assert.ok((await get()).previews.includes(documentId));
  await sql`DELETE FROM review_previews WHERE project_id=${projectId} AND document_id=${documentId}`;
  await call(viewer, path, 403, 'POST', initial);
  await call(editor, path, 400, 'POST', {
    ...initial,
    context: { ...initial.context, pins: [{ ...pins[0], x: 201 }] },
  });
  const made = await call(editor, path, 201, 'POST', initial);
  assert.deepEqual(await call(editor, path, 201, 'POST', initial), made);
  assert.deepEqual(
    (await get()).tasks.find((t) => t.id === made.id).context.pins,
    pins,
  );
  assert.equal(
    (await call(editor, path + '/tasks', 200)).filter((t) => t.id === made.id)
      .length,
    1,
  );
  const send = async (data, status = 201) =>
    call(editor, path, status, 'POST', {
      ...ctx,
      invitationId,
      expectedLockVersion: (await get()).lockVersion,
      idempotencyKey: randomUUID(),
      ...data,
    });
  await send(
    { action: 'task', question: initial.question, context: initial.context },
    409,
  );
  const field = {
    id: 'motor',
    lineId: line.id,
    group: 'aux',
    label: '主电机',
    value: '未写明',
    pins,
  };
  await send({ action: 'save', field });
  await send({
    action: 'save',
    field: { ...field, value: '90 kW', history: [] },
  });
  const saved = (await get()).sheets[version.id].fields[0];
  assert.equal(saved.history.length, 1);
  assert.deepEqual(saved.history[0].pins, pins);
  assert.equal(saved.value, '90 kW');
  const batch = (user, status, ids = [version.id]) =>
    call(user, path + '/comparison', status, 'POST', { versionIds: ids });
  await batch(peer, 404);
  const viewerComparison = await batch(viewer, 200);
  assert.deepEqual(Object.keys(viewerComparison), [version.id]);
  assert.equal(viewerComparison[version.id].fields[0].value, '90 kW');
  assert.deepEqual(viewerComparison[version.id].fields[0].pins, [], '含价文档出处 pin 必须对无价成员剥离');
  await batch(editor, 400, ['invalid']);
  assert.deepEqual(await batch(editor, 200, [randomUUID()]), {});
  const comparison = await batch(editor, 200, [version.id, version.id, randomUUID()]);
  assert.deepEqual(Object.keys(comparison), [version.id]);
  assert.deepEqual(comparison[version.id].fields, [{ ...field, value: '90 kW' }]);
  await send({ action: 'dismiss', suggestionId: 'other' });
  assert.deepEqual((await get()).sheets[version.id].dismissed, [
    line.id + ':other',
  ]);
  await send({ action: 'dismiss', suggestionId: 'other' });
  assert.deepEqual((await get()).sheets[version.id].dismissed, []);
  await send({
    action: 'save',
    field: { ...field, id: 'legacy-tech', value: '测试更正' },
  });
  assert.equal(
    (await get()).sheets[version.id].fields[1].history[0].value,
    '未写明',
  );
  const additions = [
    ['line', '环境温度', '10～30 °C'],
    ['params', '装机功率', '90 kW'],
    ['aux', '轴承', '供方配套'],
    ['supply', '安装服务', '指导安装'],
  ].map(([group, label, value]) => ({
    id: randomUUID(), lineId: group === 'line' ? '' : line.id, group, label, value, custom: true, pins,
  }));
  additions.push({ ...additions[0], id: randomUUID(), lineId: line.id, label: '单机入料条件' },
    { ...additions[0], id: randomUUID(), quoteSection: 'commercial', label: '交货地点', value: '按本轮询价' });
  await send({action:'save',field:{...additions.at(-1),lineId:line.id}},400);
  for (const added of additions) await send({ action: 'save', lineId: added.lineId, field: added });
  const updated = await batch(editor, 200);
  assert.deepEqual(updated[version.id].fields.filter(f => f.custom), additions);
  const act = async (action, requestId) => {
    const { tasks, lockVersion } = await get();
    const task = tasks.find((t) => t.id === made.id);
    return call(editor, base + '/letters/action', 201, 'POST', {
      invitationId,
      expectedLockVersion: lockVersion,
      action,
      requestId,
      idempotencyKey: randomUUID(),
      channel: 'phone',
      summary: '电机确认',
      issues:
        action === 'undo'
          ? []
          : [{ id: task.id, lockVersion: task.lockVersion }],
    });
  };
  const typo=await send({action:'task',question:'345',context:{...ctx,pins}});
  const before=await get();
  const remove={invitationId,expectedLockVersion:before.lockVersion,action:'delete',summary:'误记',
    idempotencyKey:randomUUID(), issues:[{id:typo.id,lockVersion:before.tasks.find(t=>t.id===typo.id).lockVersion}]};
  const removePath=base+'/letters/action';
  await call(editor,removePath,409,'POST',{...remove,expectedLockVersion:before.lockVersion+1});
  const deleted=await call(editor,removePath,201,'POST',remove);
  assert.deepEqual(await call(editor,removePath,201,'POST',remove),deleted);
  assert.ok(!(await get()).tasks.some(t=>t.id===typo.id));
  const sent = await act('send');
  const after=await get();
  await call(editor,removePath,409,'POST',{...remove,idempotencyKey:randomUUID(),expectedLockVersion:after.lockVersion,
    issues:[{id:made.id,lockVersion:after.tasks.find(t=>t.id===made.id).lockVersion}]});
  const received = await act('reply', sent.id);
  const status = async () =>
    (await get()).tasks.find((t) => t.id === made.id).status;
  assert.equal(await status(), 'replied_pending_verify');
  await act('undo', received.id);
  assert.equal(await status(), 'sent');
  await act('undo', sent.id);
  assert.equal(await status(), 'open');
}
