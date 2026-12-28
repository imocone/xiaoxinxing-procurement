import assert from 'node:assert/strict';
import test from 'node:test';
import { clarificationRetry } from '../../client/src/pages/workbench/clarification-retry';

test('澄清失败原样重试复用请求，修改正文、附件、版本或撤销对象分别提交', async () => {
  let seq = 0;
  const submit = clarificationRetry(() => String(++seq));
  const base = { action: 'undo' as const, requestId: 'a', invitationId: 'i',
    expectedLockVersion: 2, issues: [], summary: '误收件撤销' };
  const keys: string[] = [];
  for (const patch of [{}, {}, {requestId:'b'}, {summary:'更正'}, {documentIds:['doc']}, {expectedLockVersion:3}]) {
    await assert.rejects(submit({...base,...patch}, async request => {
      keys.push(request.idempotencyKey);
      throw Error('未收到响应');
    }));
  }
  assert.deepEqual(keys, ['1','1','2','3','4','5']);
  assert.equal(await submit(base, async r => r.idempotencyKey), '1');
  assert.equal(await submit(base, async r => r.idempotencyKey), '6');
});
