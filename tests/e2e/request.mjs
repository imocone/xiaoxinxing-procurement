import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';

export async function testOriginal(sql, projectId, supplierId, name, purposes = ['quote'], sha = createHash('sha256').update(randomUUID()).digest('hex')) {
  const [doc] = await sql`INSERT INTO documents(project_id,supplier_id,file_name,contains_price,content_sha256,storage_path,file_size)
    VALUES(${projectId},${supplierId},${name},true,${sha},${'procurement/' + projectId + '/' + randomUUID()},1024) RETURNING id`;
  return { documentId: doc.id, purposes };
}

export async function requestAgain(sql, projectId, invitationId, documentLinks = []) {
  const call = async (input) =>
    (
      await sql`select v2_cmd_record_correspondence(${JSON.stringify({
        projectId,
        invitationId,
        ...input,
      })}::jsonb) as r`
    )[0].r.correspondenceId;
  const request = {
    direction: 'outbound',
    eventType: 'follow_up',
    channel: 'phone',
    summary: '电话要求重报',
    idempotencyKey: randomUUID(),
    payloadHash: randomUUID(),
  };
  const inbound = { direction: 'inbound', eventType: 'inbound_files', summary: '重报' };
  await assert.rejects(call(inbound), /我方要求/);
  const memo = await call({ ...request, direction: 'internal_note', idempotencyKey: randomUUID() });
  await assert.rejects(call({ ...inbound, requestId: memo }), /我方要求/);
  const requestId = await call(request);
  assert.equal(await call(request), requestId);
  await assert.rejects(call({ ...inbound, requestId, occurredAt: '2000-01-01' }), /早于/);
  // The stored request time has millisecond precision. Keep this fixture strictly later
  // even on a local connection that finishes several transactions within one millisecond.
  const [timing] = await sql`SELECT occurred_at + interval '1 millisecond' AS reply FROM correspondence WHERE id=${requestId}`;
  const reply = { ...inbound, documentLinks, requestId, occurredAt: timing.reply };
  const primaryCorrespondenceId = await call(reply);
  await assert.rejects(call(reply), /已有回复/);
  return { requestId, primaryCorrespondenceId };
}
