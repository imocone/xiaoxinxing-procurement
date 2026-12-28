import {exerciseLetters} from './letters.mjs';
import {exercisePhase1cRoleAndRlsMatrix} from './rls-matrix.mjs';
import {exercisePhase1dUploadAndReceipts} from './phase1d-receipts.mjs';
import {exerciseAuditRemediationE2e} from './audit-remediation-e2e.mjs';
// Local test-only Nest application. Only the identity and platform bootstrap are
// substituted. The controllers, services, queries and development PostgreSQL are real.
import { requestAgain, testOriginal } from './request.mjs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { registerHooks, createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { transformSync } from '@swc/core';
import { drizzle } from 'drizzle-orm/postgres-js';
import { Module, Global } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import '../register-aliases.mjs';

const require = createRequire(import.meta.url);
const { DRIZZLE_DATABASE, FileService } = require('@lark-apaas/fullstack-nestjs-core');
const hooks = registerHooks({
  load(url, context, next) {
    if (!url.startsWith('file:') || !url.endsWith('.ts') || url.includes('/node_modules/')) return next(url, context);
    const source = transformSync(readFileSync(fileURLToPath(url), 'utf8'), {
      swcrc: false, configFile: false, module: { type: 'commonjs' },
      jsc: { target: 'es2022', parser: { syntax: 'typescript', decorators: true },
        transform: { legacyDecorator: true, decoratorMetadata: true } },
    }).code;
    return { shortCircuit: true, format: 'commonjs', source };
  },
});
const { DocumentsAuthModule } = require('@server/modules/documents-auth/documents-auth.module');
const { ReportingModule } = require('@server/modules/reporting/reporting.module');
hooks.deregister();

export async function checkHttpAccess(sql, projectId, supplierId, invitationId, docId, otherSupplierId) {
  const peer = 'access-' + randomUUID();
  const viewer = 'viewer-' + randomUUID();
  const secret = randomUUID();
  const owner = 'e2e_user';
  const editor = 'u_e2e';
  const url = 'requirements/projects';
  const a = url + '/' + projectId;
  const proposals = 'responses/projects/' + projectId + '/proposals';
  const history = 'sourcing/suppliers/' + supplierId + '/history';
  const workspace = 'sourcing/projects/' + projectId + '/invitations/' + invitationId + '/workspace';
  const compare = 'evaluation/projects/' + projectId + '/comparison/evaluate';
  const payload = { scopeMode: 'selected_union', columns: [], selectedLines: [] };
  let identity;
  let identityExtra = {};
  let requests = 0;
  // 本地内存对象存储桩（严格按 @lark-apaas/file-service FileMeta 契约返回 { filePath, bucketID, metadata }）
  const storageObjects = new Map();
  const fileStorageControl = {
    failNextUpload: false,
    returnEmptyNextUpload: false,
    returnWrongShapeNextUpload: false,
    storageObjects,
  };
  const makeScopedStore = (bucketId) => ({
    upload: async (file, opts = {}) => {
      if (fileStorageControl.failNextUpload) {
        fileStorageControl.failNextUpload = false;
        throw new Error('simulated storage outage');
      }
      if (fileStorageControl.returnEmptyNextUpload) {
        fileStorageControl.returnEmptyNextUpload = false;
        return undefined;
      }
      const fp = opts.filePath || `procurement/mock/${randomUUID()}`;
      const buf = Buffer.isBuffer(file) ? file : Buffer.from(file);
      if (fileStorageControl.returnWrongShapeNextUpload) {
        fileStorageControl.returnWrongShapeNextUpload = false;
        return { bucket_id: bucketId, file_path: fp };
      }
      storageObjects.set(`${bucketId}::${fp}`, buf);
      return {
        id: randomUUID(),
        name: fp.split('/').pop() || 'file',
        bucketID: bucketId,
        filePath: fp,
        metadata: { contentLength: String(buf.length), mimeType: 'application/pdf' },
      };
    },
    download: async (fp) => {
      const buf = storageObjects.get(`${bucketId}::${fp}`);
      if (!buf) throw new Error('object not found: ' + fp);
      return {
        content: new Blob([buf]),
        metadata: {
          bucketID: bucketId,
          filePath: fp,
          metadata: { contentLength: String(buf.length), mimeType: 'application/pdf' },
        },
      };
    },
  });
  const mockFileService = {
    getDefaultBucket: async () => 'test-bucket',
    from: (bucketId) => makeScopedStore(bucketId || 'test-bucket'),
    upload: (file, opts) => makeScopedStore('test-bucket').upload(file, opts),
    download: (fp) => makeScopedStore('test-bucket').download(fp),
  };
  class DatabaseModule {}
  Global()(DatabaseModule);
  Module({
    providers: [
      { provide: DRIZZLE_DATABASE, useValue: drizzle({ client: sql }) },
      { provide: FileService, useValue: mockFileService },
    ],
    exports: [DRIZZLE_DATABASE, FileService],
  })(DatabaseModule);
  class TestModule {}
  Module({ imports: [DatabaseModule, DocumentsAuthModule, ReportingModule] })(TestModule);
  const app = await NestFactory.create(TestModule, { logger: ['error'], abortOnError: false });
  app.use((req, res, next) => {
    if (req.headers.authorization !== secret) return res.sendStatus(403);
    req.userContext = { userId: identity, userName: '测试账号', ...identityExtra };
    next();
  });
  await app.listen(0, '127.0.0.1');
  const root = await app.getUrl();
  const call = async (user, path, status, method = 'GET', body, ctxExtra = {}) => {
    identity = user;
    identityExtra = ctxExtra;
    const res = await fetch(root + '/api/' + path, {
      headers: { authorization: secret, 'Content-Type': 'application/json' },
      method, body: body && JSON.stringify(body),
    });
    const result = await res.json();
    assert.equal(res.status, status, method + ' ' + path + ' ' + (result.message ?? res.status));
    requests++;
    return result;
  };
  const fetchRaw = async (user, path, status = 200) => {
    identity = user;
    const res = await fetch(root + '/api/' + path, {
      headers: { authorization: secret },
      method: 'GET',
    });
    const buf = Buffer.from(await res.arrayBuffer());
    assert.equal(res.status, status, 'GET ' + path + ' ' + res.status);
    requests++;
    return buf;
  };
  let second;
  try {
    const [b] = await sql`SELECT v2_cmd_create_project(${JSON.stringify({ code: peer, name: peer, ownerUserId: peer })}::jsonb) AS res`;
    second = b.res.id;
    await sql`INSERT INTO project_members (project_id,user_id) VALUES (${projectId},${viewer})`;
    await exerciseLetters({call,sql,projectId,editor,viewer,peer,supplierId,docId,root,secret});
    assert.deepEqual((await call(peer, url, 200)).items.map(x => x.id), [second]);
    assert.equal((await call(owner, url, 200)).items.find(x => x.id === projectId).canDelete, true);
    assert.equal((await call(viewer, url, 200)).items.find(x => x.id === projectId).canDelete, false);
    await call('', url, 401);
    // Phase 6: malformed UUID path params return 404 before SQL; optional UUID query params reject bad/repeated with 400; document write rejects malformed fields with 400 (never 500 TypeError).
    await call(owner, url + '/not-a-uuid', 404);
    await call(owner, 'sourcing/projects/not-a-uuid/workbench-tree', 404);
    await call(owner, 'evaluation/projects/' + projectId + '/clarifications?invitationId=bad-id', 400);
    await call(
      owner,
      'evaluation/projects/' + projectId + '/clarifications?invitationId=' + invitationId + '&invitationId=' + invitationId,
      400,
    );
    await call(owner, 'evaluation/projects/' + projectId + '/clarifications?invitationId=', 200);
    await call(owner, 'responses/projects/' + projectId + '/proposals?invitationId=bad-id', 400);
    await call(owner, 'responses/projects/' + projectId + '/proposals?invitationId=', 200);
    await call(owner, 'documents', 400, 'POST', { projectId, fileName: 1 });
    await call(owner, 'documents', 400, 'POST', { projectId, fileName: 'a.pdf', fileExt: 1 });
    await call(owner, 'documents', 400, 'POST', { projectId, fileName: 'a.pdf', supplierId: false });
    await call(owner, 'documents', 400, 'POST', { projectId, fileName: 'a.pdf', link: { purposes: [] } });
    // Phase 7: malformed write DTOs, non-positive exchange rates, non-boolean sendNow return 400 (never 500 TypeError).
    await call(owner, compare, 400, 'POST', {
      scopeMode: 'selected_union',
      columns: [],
      selectedLines: [],
      exchangeRates: [{ fromCurrency: 'USD', toCurrency: 'CNY', rate: '0', rateDate: '2026-12-22' }],
    });
    await call(owner, compare, 400, 'POST', {
      scopeMode: 'selected_union',
      columns: [],
      selectedLines: [],
      exchangeRates: [{ fromCurrency: 'USD', toCurrency: 'CNY', rate: '-1', rateDate: '2026-12-22' }],
    });
    await call(owner, compare, 400, 'POST', { scopeMode: 'selected_union', columns: 'bad', selectedLines: [] });
    await call(owner, 'evaluation/projects/' + projectId + '/clarifications/send-batch', 400, 'POST', {
      invitationId,
      sendNow: 'false',
      questions: [{ issueType: 'technical', question: '测试' }],
    });
    await call(owner, 'evaluation/projects/' + projectId + '/clarifications/send-batch', 400, 'POST', {
      invitationId,
      sendNow: false,
      questions: 'bad',
    });
    await call(owner, 'evaluation/projects/' + projectId + '/clarifications/send-batch', 400, 'POST', {
      invitationId,
      sendNow: false,
      documentLinks: [{ documentId: 'not-a-uuid' }],
      questions: [{ issueType: 'technical', question: '测试' }],
    });
    await call(owner, url, 400, 'POST', { code: 123, name: 'bad' }, { roles: ['admin'] });
    await call(owner, a, 400, 'PATCH', { expectedLockVersion: null, name: 'bad' });
    await call(owner, a + '/items/save-revision', 400, 'POST', { itemCode: 123, name: 'bad' });
    await call(owner, 'sourcing/projects/' + projectId + '/invite', 400, 'POST', { title: 123, supplierIds: [supplierId] });
    await call(owner, 'sourcing/projects/' + projectId + '/invitations/' + invitationId + '/correspondence', 400, 'POST', {
      direction: 'inbound',
      eventType: 'clarification_in',
      summary: 123,
    });
    await call(peer, a, 404);
    await call(owner, url + '/' + second, 404);
    await call(peer, a + '/items', 404);
    const restricted = (await call(viewer, a + '/items', 200)).items;
    assert.ok(restricted.length && restricted.every(item => !('progress' in item)));
    await call(peer, workspace, 404);
    await call(peer, compare, 404, 'POST', payload);
    assert.equal((await call(peer, history, 200)).items.length, 0);
    assert.ok((await call(editor, history, 200)).items.length);
    await call(editor, a, 403, 'DELETE');
    await call(viewer, a, 403, 'PATCH', { name: '禁止修改' });
    await call(editor, a, 200, 'PATCH', { name: '临时权限测试' });
    const viewerCompare = await call(viewer, compare, 201, 'POST', payload);
    assert.equal(viewerCompare.canViewPrice, false);
    assert.equal(viewerCompare.canWrite, false);
    for (const col of viewerCompare.columns ?? []) {
      assert.equal(col.coverTotalMinor, null);
      assert.equal(col.computedLinesTotalMinor, null);
      assert.deepEqual(col.commercialTerms, {});
      for (const ln of col.lines ?? []) {
        assert.equal(ln.unitPriceDecimal, null);
        assert.equal(ln.supplierLineTotalMinor, null);
        assert.equal(ln.computedLineTotalMinor, null);
      }
    }
    for (const row of viewerCompare.targetItems ?? []) {
      assert.deepEqual(row.lowestVersionIds, []);
    }
    await call(viewer, 'reporting/projects/' + projectId + '/comparison/export-excel', 403, 'POST', payload);
    await call(editor, compare, 201, 'POST', payload);
    await call(viewer, 'documents/' + docId, 403);
    await call(peer, 'documents/' + docId, 404);
    await call(owner, 'documents/' + docId, 200);
    assert.ok(!(await call(viewer, 'documents/project/' + projectId, 200)).items.some(d => d.id === docId));
    const ownerProposals = (await call(owner, proposals, 200)).items;
    assert.ok(ownerProposals.some(p => p.versions.some(v => v.coverTotalMinor)));
    if (ownerProposals[0]) {
      const draftPath = proposals + '/' + ownerProposals[0].id + '/draft';
      const publishPath = proposals + '/' + ownerProposals[0].id + '/publish';
      await call(owner, draftPath, 400, 'POST', { draftPayload: { lines: [] } });
      await call(owner, draftPath, 400, 'POST', { expectedLockVersion: 1, draftPayload: { lines: 'bad' } });
      await call(owner, draftPath, 400, 'POST', { expectedLockVersion: 1, draftPayload: { taxRate: 13 } });
      await call(owner, draftPath, 400, 'POST', {
        expectedLockVersion: 1,
        draftPayload: { documentLinks: [{ documentId: '11111111-1111-4111-8111-111111111111' }] },
      });
      await call(owner, draftPath, 400, 'POST', {
        expectedLockVersion: 1,
        draftPayload: { documentLinks: [{ documentId: '11111111-1111-4111-8111-111111111111', purposes: ['invalid_tag'] }] },
      });
      await call(owner, draftPath, 400, 'POST', {
        expectedLockVersion: 1,
        draftPayload: { commercialConditions: [{ ruleType: 'requires_lines', requiredLineIds: 'bad' }] },
      });
      // P2-1: 每条正式发布 400 回归均携带合法 manualCheck + 匹配合价 + 合法附件，并校验命中目标字段错误文案（杜绝提前返回假通过）
      const validPubLine = {
        lineNo: 1,
        responseType: 'offered',
        pricingRole: 'single_item',
        supplierItemName: '主机',
        supplierLineTotalMinor: '100',
        itemLinks: [],
      };
      const validPubBase = {
        manualCheck: { rowCount: 1, totalMinor: '100' },
        documentLinks: [{ documentId: docId, purposes: ['quote'] }],
      };
      assert.match((await call(owner, publishPath, 400, 'POST', { ...validPubBase, lines: [null] })).message, /对象/);
      assert.match((await call(owner, publishPath, 400, 'POST', {
        ...validPubBase,
        lines: [{ ...validPubLine, supplierItemName: 123 }],
      })).message, /supplierItemName/);
      assert.match((await call(owner, publishPath, 400, 'POST', {
        ...validPubBase,
        lines: [validPubLine],
        documentLinks: [{ documentId: 'bad', purposes: ['quote'] }],
      })).message, /documentId/);
      assert.match((await call(owner, publishPath, 400, 'POST', {
        ...validPubBase,
        lines: [{ ...validPubLine, partKind: 'accessory', accessoryParentCode: 123 }],
      })).message, /accessoryParentCode/);
      assert.match((await call(owner, publishPath, 400, 'POST', {
        ...validPubBase,
        lines: [{ ...validPubLine, groupCodes: { length: 2 } }],
      })).message, /groupCodes/);
      assert.match((await call(owner, publishPath, 400, 'POST', {
        ...validPubBase,
        lines: [{ ...validPubLine, sourceDocumentId: 'bad' }],
      })).message, /sourceDocumentId/);
      assert.match((await call(owner, publishPath, 400, 'POST', {
        ...validPubBase,
        lines: [{ ...validPubLine, requiredWithQuoteLineId: 'bad' }],
      })).message, /requiredWithQuoteLineId/);
      assert.match((await call(owner, publishPath, 400, 'POST', {
        ...validPubBase,
        lines: [validPubLine],
        basedOnScopeCorrespondenceId: 'bad',
      })).message, /basedOnScopeCorrespondenceId/);
      assert.match((await call(owner, publishPath, 400, 'POST', {
        ...validPubBase,
        lines: [validPubLine],
        taxRate: 13,
      })).message, /taxRate/);
      assert.match((await call(owner, publishPath, 400, 'POST', {
        ...validPubBase,
        lines: [validPubLine],
        minorUnit: 1.5,
      })).message, /minorUnit/);
      assert.match((await call(owner, publishPath, 400, 'POST', {
        ...validPubBase,
        lines: [{ ...validPubLine, quantityNum: 'abc', unitPriceDecimal: '1', supplierLineTotalMinor: '100' }],
      })).message, /quantityNum/);
      assert.match((await call(owner, publishPath, 400, 'POST', {
        ...validPubBase,
        lines: [validPubLine],
        commercialConditions: [{ ruleType: 'requires_lines', requiredLineIds: 'bad' }],
      })).message, /requiredLineIds/);
      assert.match((await call(owner, publishPath, 400, 'POST', {
        ...validPubBase,
        lines: [validPubLine],
        expectedLockVersion: null,
      })).message, /expectedLockVersion/);
      assert.match((await call(owner, publishPath, 400, 'POST', {
        ...validPubBase,
        lines: [validPubLine],
        basedOnScopeCorrespondenceId: '',
      })).message, /basedOnScopeCorrespondenceId/);
      assert.match((await call(owner, publishPath, 400, 'POST', {
        ...validPubBase,
        lines: [validPubLine],
        clearDraft: 'false',
      })).message, /clearDraft/);
    }
    for (const p of (await call(viewer, proposals, 200)).items) {
      assert.equal(p.draftPayload, null);
      for (const v of p.versions) {
        assert.equal(v.coverTotalMinor, null);
        assert.deepEqual(v.commercialTerms, {});
        assert.deepEqual(v.documentLinks, []);
        assert.ok(v.lines.every(l => l.unitPriceDecimal === null && l.supplierLineTotalMinor === null && l.techNote === null && l.supplierRequirements === null));
      }
    }
    assert.ok(!(await call(viewer, workspace, 200)).proposals.some(p => p.versions.some(v => v.coverTotalMinor)));
    const activity = workspace.replace('/workspace','/correspondence');
    const wd = await call(editor,workspace,200);
    assert.equal(wd.scopeSnapshot.evaluationBasis, 'performance');
    const sent = wd.correspondences.find(c=>c.id===wd.scopeSnapshot.correspondenceId);
    assert.ok(sent);
    const original=await call(editor,'sourcing/projects/'+projectId+'/scope/'+sent.id,200);
    assert.deepEqual(original.items.map(i=>i.projectItemId),wd.scopeSnapshot.items.map(i=>i.projectItemId));
    for (const item of wd.scopeSnapshot.items) {
      assert.ok(Array.isArray(item.snapshotSpecs));
      const sentItem = original.items.find(i => i.itemRequirementRevisionId === item.itemRequirementRevisionId);
      assert.deepEqual(item.snapshotSpecs, sentItem.snapshotSpecs);
      assert.equal(item.parentId ?? null, sentItem.parentId ?? null);
      assert.equal(item.sortOrder, sentItem.sortOrder);
    }
    const phone={direction:'outbound',eventType:'follow_up',channel:'phone',summary:'请厂家核对技术参数',idempotencyKey:randomUUID()};
    const request=await call(editor,activity,201,'POST',phone);
    assert.equal((await call(editor,activity,201,'POST',phone)).id,request.id);
    const reply={direction:'inbound',eventType:'clarification_in',summary:'口头回复',requestId:request.id};
    await call(viewer,activity,403,'POST',reply);
    const receipt=await call(editor,activity,201,'POST',reply);
    assert.equal(receipt.requestId,request.id);
    await call(editor,activity,409,'POST',reply);
    const supplement=await call(editor,activity,201,'POST',{...reply,eventType:'inbound_files',summary:'补交附件',supplementTo:receipt.id,documentLinks:[{documentId:docId,purposes:['quote']}]});
    assert.equal(supplement.supplementTo,receipt.id);
    const tree=await call(editor,'sourcing/projects/'+projectId+'/workbench-tree',200);
    const branch=tree.items.flatMap(n=>n.rounds).find(r=>r.invitation.id===invitationId);
    assert.equal(branch.events.find(e=>e.id===receipt.id).requestId,request.id);
    assert.ok(branch.versions.some(v=>v.requestId===sent.id));
    const w2=await call(editor,workspace,200);
    assert.ok(w2.correspondences.some(c=>c.requestId===request.id && c.documentIds.includes(docId)));
    await call(editor, 'requirements/suppliers/' + supplierId, 403, 'PATCH', { name:'禁止修改' });
    await call(owner, 'requirements/suppliers/' + supplierId, 403, 'DELETE');
    await call(viewer, 'documents', 403, 'POST', { supplierId, docScope:'supplier_qualification', fileName:'拒绝.pdf' });
    await exercisePhase1dUploadAndReceipts({
      call,
      fetchRaw,
      sql,
      projectId,
      supplierId,
      owner,
      editor,
      viewer,
      fileStorageControl,
    });
    await sql`DELETE FROM project_members WHERE project_id=${projectId} AND user_id=${viewer}`;
    await call(viewer, a, 404);
    await call(viewer, 'requirements/suppliers', 403);
    await exercisePhase1cRoleAndRlsMatrix({
      call,
      sql,
      projectId,
      supplierId,
      invitationId,
      docId,
      owner,
      editorWithPrice: editor,
    });
    await exerciseAuditRemediationE2e({
      call,
      sql,
      projectId,
      supplierId,
      owner,
      editor,
      fileStorageControl,
    });
    await verifyQuoteRanking(sql, second, [supplierId, otherSupplierId], async (columns, scopeMode = 'selected_union') =>
      call(peer, 'evaluation/projects/' + second + '/comparison/evaluate', 201, 'POST', { ...payload, columns, scopeMode }),
      async () => (await call(peer, url + '/' + second + '/items', 200)).items,
      (path, body) => call(peer,path,body ? 201 : 200,body ? 'POST' : 'GET',body), (path,body,status=400)=>call(peer,path,status,'POST',body));
    // Round 22/23/24/25 P1-3 实库验证：
    // 1) 实时比价 minorUnit=6 与 0..4 契约一致被 400 拒绝；
    // 2) 非数组 columns/targetItems + 畸形汇率 {} 列表/详情/总览/导出全链路 200 且判失效；
    // 3) 严格 A/B 对照：先验证合法完整快照（supplierVersionNo=1）在列表/详情/总览均判有效，再仅改单个字段 supplierVersionNo="2147483648" 验证列表 SQL 零 int4 溢出且三端统一判失效！
    await call(peer, 'evaluation/projects/' + second + '/comparison/evaluate', 400, 'POST', {
      ...payload,
      minorUnit: 6,
    });
    const baseValidSnapshotObj = {
      calcRuleVersion: 'v2.4',
      scopeMode: 'custom_items',
      columns: [
        {
          proposalId: '11111111-1111-4111-8111-111111111111',
          proposalVersionId: '22222222-2222-4222-8222-222222222222',
          supplierId: '33333333-3333-4333-8333-333333333333',
          invitationId: '44444444-4444-4444-8444-444444444444',
          supplierName: '甲厂',
          proposalTitle: '方案',
          currency: 'CNY',
          minorUnit: 2,
          completeness: { isComplete: true, label: '齐套', hasQuoteDoc: true, hasTechAgreementDoc: true, missingPurposes: [] },
          supplierVersionNo: 1,
          entryRevision: 1,
          scopeItemIdsAtQuoteTime: ['66666666-6666-4666-8666-666666666666'],
          currentScopeItemIds: ['66666666-6666-4666-8666-666666666666'],
          appendedItemIds: [],
          commercialTerms: { freight: '含运费', installation: '含安装' },
          commercialConditions: [],
          lines: [
            {
              id: '55555555-5555-4555-8555-555555555555',
              lineNo: 1,
              responseType: 'offered',
              pricingRole: 'single_item',
              feeBindingMode: 'independent',
              deviationLevel: 'normal',
              supplierItemName: '主机',
              quantityRaw: '1台',
              quantityNum: '1',
              unit: '台',
              supplierLineTotalMinor: '6400000',
              hasLineCalcDiff: false,
              itemLinks: [
                {
                  projectItemId: '66666666-6666-4666-8666-666666666666',
                  itemCode: 'A1',
                  coverageRole: 'supply_primary',
                  offeredQtyRaw: '1',
                  offeredQtyNum: '1',
                  offeredUnit: '台',
                },
              ],
            },
          ],
        },
      ],
      targetItems: [
        {
          projectItemId: '66666666-6666-4666-8666-666666666666',
          itemCode: 'A1',
          name: '主机',
          itemKind: 'demand',
          quantityRaw: '1台',
          quantityNum: '1',
          unit: '台',
          currentRevisionId: '77777777-7777-4777-8777-777777777777',
          currentRevisionNo: 1,
          cellsByVersionId: {
            '22222222-2222-4222-8222-222222222222': {
              inScopeAtQuoteTime: true,
              inCurrentScope: true,
              isAppended: false,
              requirementChangedSinceScope: false,
              status: 'priced_single',
              lineTotalMinor: '6400000',
              comparableMinor: '6400000',
              displayText: '64000.00 CNY',
              lines: [{ quoteLineId: '55555555-5555-4555-8555-555555555555', lineTotalMinor: '6400000' }],
            },
          },
        },
      ],
      extraRows: [],
      combination: {
        status: 'valid',
        isCombinationValid: true,
        comparisonCurrency: 'CNY',
        minorUnit: 2,
        convertedTotalMinor: '6400000',
        totalsByCurrency: [{ currency: 'CNY', minorUnit: 2, totalMinor: '6400000', lineCount: 1 }],
        selectedLineIds: ['55555555-5555-4555-8555-555555555555'],
      },
    };
    const overflowSnapshotObj = JSON.parse(JSON.stringify(baseValidSnapshotObj));
    overflowSnapshotObj.columns[0].supplierVersionNo = '2147483648';

    const [corruptScen] = await sql`
      INSERT INTO comparison_scenarios (project_id, name, scope_mode, comparison_currency, minor_unit, exchange_rates_json, calc_rule_version, is_combination_valid, frozen_snapshot_json)
      VALUES (${second}::uuid, '损坏JSONB实库隔离测试', 'custom_items', 'CNY', 2, '{}'::jsonb, 'v2.4', true, '{"columns":{},"targetItems":{}}'::jsonb)
      RETURNING id
    `;
    const [controlValidScen] = await sql`
      INSERT INTO comparison_scenarios (project_id, name, scope_mode, comparison_currency, minor_unit, exchange_rates_json, calc_rule_version, is_combination_valid, frozen_snapshot_json)
      VALUES (${second}::uuid, '合法对照完整快照', 'custom_items', 'CNY', 2, '[]'::jsonb, 'v2.4', true, ${JSON.stringify(baseValidSnapshotObj)}::jsonb)
      RETURNING id
    `;
    const [overflowScen] = await sql`
      INSERT INTO comparison_scenarios (project_id, name, scope_mode, comparison_currency, minor_unit, exchange_rates_json, calc_rule_version, is_combination_valid, frozen_snapshot_json)
      VALUES (${second}::uuid, '单字段版本号超范围快照', 'custom_items', 'CNY', 2, '[]'::jsonb, 'v2.4', true, ${JSON.stringify(overflowSnapshotObj)}::jsonb)
      RETURNING id
    `;
    const listWithCorrupt = await call(peer, 'evaluation/projects/' + second + '/comparison/scenarios', 200);
    const listedCorrupt = listWithCorrupt.items.find((x) => x.id === corruptScen.id);
    assert.ok(listedCorrupt, '损坏 JSONB 快照须安全出现在列表中而不拖垮 SQL 查询');
    assert.equal(listedCorrupt.isCombinationValid, false);
    assert.equal(listedCorrupt.columnCount, 0);
    assert.deepEqual(listedCorrupt.exchangeRates, []);
    const listedControl = listWithCorrupt.items.find((x) => x.id === controlValidScen.id);
    assert.equal(listedControl?.isCombinationValid, true, '合法完整对照快照在列表中必须判有效');
    const detailControl = await call(peer, 'evaluation/projects/' + second + '/comparison/scenarios/' + controlValidScen.id, 200);
    assert.equal(detailControl.isCombinationValid, true, '合法完整对照快照在详情中必须判有效');
    const listedOverflow = listWithCorrupt.items.find((x) => x.id === overflowScen.id);
    assert.ok(listedOverflow, '仅 supplierVersionNo 超 32 位范围的快照须安全出现在列表中而不引发 PG int4 溢出');
    assert.equal(listedOverflow.isCombinationValid, false, '单字段 supplierVersionNo 超范围在列表中必须判失效');
    const detailOverflow = await call(peer, 'evaluation/projects/' + second + '/comparison/scenarios/' + overflowScen.id, 200);
    assert.equal(detailOverflow.isCombinationValid, false, '单字段 supplierVersionNo 超范围在详情端同样判失效');
    const detailCorrupt = await call(peer, 'evaluation/projects/' + second + '/comparison/scenarios/' + corruptScen.id, 200);
    assert.equal(detailCorrupt.isCombinationValid, false);
    assert.equal(detailCorrupt.frozenSnapshot.columns.length, 0);
    const overviewWithCorrupt = await call(peer, 'reporting/projects/' + second + '/overview', 200);
    assert.equal(overviewWithCorrupt.summary.validComparisonScenarios, 1, '总览须仅计入 1 份合法对照快照，同时扣除损坏 JSONB 与单字段超范围快照');
    identity = peer;
    const corruptXlsxRes = await fetch(root + '/api/reporting/projects/' + second + '/scenarios/' + corruptScen.id + '/export-excel', {
      headers: { authorization: secret },
    });
    assert.equal(corruptXlsxRes.status, 200, '损坏 JSONB 快照冻结 Excel 导出须 200 安全降级');
    assert.ok((await corruptXlsxRes.arrayBuffer()).byteLength > 0);
    requests++;
    await call(peer, url + '/' + second, 200, 'DELETE');
    assert.equal((await sql`SELECT id FROM projects WHERE id=${second}`).length, 0);
    second = null;
    console.log('HTTP access regression passed:', requests, 'requests, two projects, owner/editor/no-price viewer/outsider');
  } finally {
    await app.close();
    if (second) await sql`SELECT v2_cmd_delete_project(${second}::uuid)`;
  }
}

// Check both acceptance and rejection through the same SQL-to-HTTP path. A blanket
// denial, missing scopes, or a broken document mapper must not pass this test.
async function verifyQuoteRanking(sql, projectId, supplierIds, compare, loadItems, http, reject) {
  async function checkProgress(pump, fan, pending = false) {
    const data = await loadItems();
    for (const [code, count] of [['PUMP',pump],['FAN',fan]]) {
      const p = data.find(x=>x.itemCode===code).progress;
      assert.equal(p.quoted,count);
      assert.equal(p.pending,pending && code==='PUMP');
      assert.equal(p.sent,2);
    }
  }
  const itemIds = [];
  for (const itemCode of ['PUMP', 'FAN']) {
    const [item] = await sql`SELECT v2_cmd_save_item_revision(${JSON.stringify({
      projectId, itemCode, name: itemCode, itemKind: 'demand', quantityRaw: '2',
      quantityNum: '2', unit: '台', idempotencyKey: itemCode, payloadHash: itemCode,
    })}::jsonb) AS data`;
    itemIds.push(item.data.itemId);
  }
  await sql`SELECT v2_cmd_create_rfq_and_invite(${JSON.stringify({
    projectId, eventKey: 'TEST', title: '测试', roundNo: 1, supplierIds,
    initialItems: itemIds.map(projectItemId => ({ projectItemId })), notifyImmediately: true,
    ownerName: '测试', idempotencyKey: 'invite', payloadHash: 'invite',
  })}::jsonb)`;
  const columns = [];
  for (const [idx, supplierId] of supplierIds.entries()) {
    const [inv] = await sql`SELECT id, current_scope_correspondence_id AS scope
      FROM rfq_invitations WHERE supplier_id=${supplierId} AND project_id=${projectId}`;
    const [prop] = await sql`INSERT INTO supplier_proposals(project_id,invitation_id,proposal_code,title)
      VALUES (${projectId},${inv.id},'A','报价') RETURNING id`;
    const [doc] = await sql`SELECT v2_cmd_register_document(${JSON.stringify({
      projectId, supplierId, docScope:'project', fileName:'测试报价及协议.pdf',
      containsPrice:false, uploadedBy:'e2e', uploadedByName:'e2e', uploadRequestId: randomUUID(),
    })}::jsonb) AS data`;
    const publish = 'responses/projects/'+projectId+'/proposals/'+prop.id+'/publish';
    const material = {conditions:'海拔 500 m',specs:[
      {name:'电机',value:'90',unit:'kW',section:'参数',format:'field',sourceType:'user_confirmed'},
      {name:'选型表',value:'规格\t数量\nA\t3',section:'参数',format:'table',cells:[['规格','数量'],['A','3']],sourceType:'user_confirmed'},
      {name:'供货范围',value:'含工具',section:'供货',format:'text',sourceType:'user_confirmed'}
    ]};
    const body = {
      requestId: inv.scope,
      projectId, proposalId:prop.id, expectedLockVersion:1, publishMode:'new_supplier_version',
      triggerType:'initial_quote', basedOnScopeCorrespondenceId:inv.scope,
      currency:'CNY', minorUnit:2, idempotencyKey:'quote-'+supplierId, payloadHash:'quote-'+supplierId,
      documentLinks:[{documentId:doc.data.id, purposes:['quote','tech_agreement']}],
      lines:itemIds.map((projectItemId, i) => {
        const qty = idx === 0 && i === 1 ? '1' : '2';
        return { id:'l'+i, lineNo:i+1, supplierRequirements:i ? undefined : material, responseType:'offered', pricingRole:'single_item',
          supplierItemName:'设备', quantityNum:qty, quantityRaw:qty, unit:'台',
          supplierLineTotalMinor:idx === 0 ? '10000000' : '16000000',
          itemLinks:[{projectItemId, coverageRole:'supply_primary',offeredQtyNum:qty, offeredUnit:'台'}] };
      }),
    };
    await reject(publish,body);
    body.manualCheck={rowCount:itemIds.length,totalMinor:String(BigInt(itemIds.length)*(idx===0?10000000n:16000000n))};
    if(idx===1){
      const documentId=doc.data.id,sha256='a'.repeat(64);
      await sql`UPDATE documents SET content_sha256=${sha256},contains_price=true,storage_path=${'procurement/' + projectId + '/e2e_quote.pdf'},file_size=1024 WHERE id=${documentId}`;
      const api='sourcing/projects/'+projectId+'/invitations/'+inv.id;
      const incoming=await http(api+'/correspondence',{direction:'inbound',eventType:'inbound_files',
        requestId:inv.scope,summary:'测试原件',documentLinks:body.documentLinks});
      const desk=await http(api+'/workspace');
      body.primaryCorrespondenceId=incoming.id;
      body.original={documentId,sha256,segments:[{prefix:'第1页',count:2,zeroCount:0}],currency:'CNY',minorUnit:2,coverTotalMinor:null,totalMinor:body.manualCheck.totalMinor,
        rows:body.lines.map((l,i)=>({order:i+1,documentId,location:'第1页',code:['PUMP','FAN'][i],
        quantity:l.quantityNum,unitPrice:'80000',amountMinor:l.supplierLineTotalMinor}))};
      delete body.manualCheck;
      body.lines.forEach(l=>Object.assign(l,{sourceDocumentId:documentId,sourcePageRef:'第1页',unitPriceDecimal:'80000',deviationLevel:'normal'}));
      body.receipt={invitationLock:desk.agreement.lockVersion,documents:[{id:documentId,sha256,pages:1,kind:'combined'}],
        origins:body.original.rows.map(r=>({order:r.order,code:r.code,originalMinor:r.amountMinor,lineNo:r.order,kind:'matched'})),
        fields:body.lines.map(l=>({id:'f'+l.lineNo,lineNo:l.lineNo,group:'params',label:'参数',value:'2 台，含工具，海拔 500 m，90 kW',pins:[{documentId,page:1}]})),
        issues:[{issueKey:'fixture-duty',kind:'clarify',group:'params',lineNos:[1],itemIds:[itemIds[0]],
          title:'性能待核',question:'请确认实供性能。',requirement:'明确工况',response:'厂家待复核',impact:'影响采用',
          blocking:true,pins:[{documentId,page:1}]}],suggestions:[]};
      body.checks=body.lines.map(l=>({lineNo:l.lineNo,review:Object.fromEntries(['工况用途','数量用备','性能','供货'].map(k=>[k,{basis:k+'依报价表核实',status:'已核',fieldId:'f'+l.lineNo}]))}));
      body.previewReceipt=true;
      body.receipt.documents[0].kind='configuration';
      await reject(publish,body);
      body.receipt.documents[0].kind='combined';
      const proofCount=async ()=>(await sql`SELECT count(*)::int AS n FROM command_receipts
        WHERE project_id=${projectId} AND command_type='quote_verified'`)[0].n;
      const beforePreview=await proofCount();
      const unregistered=await http(publish,body);
      assert.equal(unregistered.preview,true);
      assert.equal(unregistered.originalStatus,'unregistered');
      assert.equal(await proofCount(),beforePreview,'预演不得遗留正式核验凭据');
      assert.equal((await sql`SELECT * FROM command_receipts WHERE project_id=${projectId} AND command_type='quote_original'`).length,0);
      body.previewReceipt=false;
      await reject(publish,body);
      const originalPath=publish.replace('/publish','/original');
      assert.equal((await http(originalPath,body.original)).registered,true);
      assert.equal((await http(originalPath,body.original)).replayed,true);
      const previewRes = await http(publish,{...body,previewReceipt:true});
      assert.equal(previewRes.originalStatus,'registered');
      assert.ok(previewRes.previewToken, 'HTTP preview must mint previewToken');
      await reject(publish,{...body,checks:body.checks.slice(1)});
      // Missing previewToken on receipt commit must be rejected cleanly
      await reject(publish,{...body,previewReceipt:false});
      body.previewToken = previewRes.previewToken;
    }
    const ver = {data:await http(publish,body)};
    assert.ok(ver.data.versionId && !ver.data.replayed, '两家报价须独立发布');
    assert.equal((await http(publish,body)).replayed,true);
    const workspace = await http('sourcing/projects/'+projectId+'/invitations/'+inv.id+'/workspace');
    const first = workspace.proposals[0].versions[0].lines.find(l=>l.lineNo===1);
    assert.ok(!workspace.proposals[0].versions[0].integrityHold);
    assert.deepEqual(first.supplierRequirements,material);
    assert.match(first.techNote,/海拔 500 m[\s\S]*电机 90 kW[\s\S]*A\t3/);
    assert.equal(first.conditionNote,'含工具');
    assert.equal((await sql`SELECT contains_price FROM documents WHERE id=${doc.data.id}`)[0].contains_price, true);
    if(idx===1){
      const vid=ver.data.versionId;
      // v2.5: A verified price with an open technical issue stays rankable with risk flags, while formal award remains blocked.
      const issue=ver.data.issueTasks['fixture-duty'];
      assert.ok(issue);
      assert.equal(first.deviationLevel,'pending_clarify');
      const pending=await compare([{proposalId:prop.id,proposalVersionId:vid}]);
      const pendingCell=pending.targetItems.find(it=>it.projectItemId===itemIds[0]).cellsByVersionId[vid];
      assert.equal(pendingCell.priceExclusionReason,undefined);
      assert.ok(pendingCell.rankAmountMinor);
      assert.ok(pendingCell.riskFlags?.some(f=>f.code==='LINE_PENDING_CLARIFY'));
      assert.ok(pendingCell.awardBlockers?.includes('待澄清'));
      const blocked=await reject('evaluation/projects/'+projectId+'/awards',{idempotencyKey:randomUUID(),changes:[{action:'lock',versionId:vid,
        entries:[{itemId:itemIds[0],lineId:first.id,revisionId:workspace.scopeSnapshot.items.find(it=>it.projectItemId===itemIds[0]).itemRequirementRevisionId,qty:'2'}]}]},409);
      assert.match(blocked.message,/未找到对应有效报价行/);
      // Resolve the synthetic question on this isolated fixture for the ranking tests below.
      await sql`UPDATE clarifications SET status='resolved',review_context=review_context || '{"decision":"satisfied"}'::jsonb
        WHERE project_id=${projectId} AND id=${issue} AND review_context->>'issueKey'='fixture-duty'`;
      // Simulate historical evidence on fixtures only, then restore proof for ranking.
      const [proof]=await sql`DELETE FROM command_receipts WHERE project_id=${projectId} AND command_type='quote_verified'
        AND idempotency_key=${vid} RETURNING payload_hash,response_json`;
      const held=await compare([{proposalId:prop.id,proposalVersionId:vid}]);
      assert.match(held.columns[0].integrityHold,/原表/);
      await reject('evaluation/projects/'+projectId+'/awards',{idempotencyKey:randomUUID(),changes:[{action:'lock',versionId:vid,
        entries:[{itemId:itemIds[0],lineId:first.id,revisionId:workspace.scopeSnapshot.items.find(it=>it.projectItemId===itemIds[0]).itemRequirementRevisionId,qty:'2'}]}]});
      await sql`INSERT INTO command_receipts(project_id,command_type,idempotency_key,payload_hash,response_json)
        VALUES(${projectId},'quote_verified',${vid},${proof.payload_hash},${JSON.stringify(proof.response_json)}::jsonb)`;
    }
    columns.push({proposalId:prop.id,proposalVersionId:ver.data.versionId});
  }
  await checkProgress(2,2);
  const full = await compare([], 'custom_items');
  assert.equal(full.columns.filter(c=>c.currentResponse).length,2);
  const result = await compare(columns);
  const winner = columns[0].proposalVersionId;
  const pump = result.targetItems.find(r => r.itemCode === 'PUMP');
  const fan = result.targetItems.find(r => r.itemCode === 'FAN');
  assert.deepEqual(pump.lowestVersionIds, [winner], pump.cellsByVersionId[winner].exclusionReason);
  assert.equal(fan.lowestVersionIds, undefined);
  assert.match(fan.cellsByVersionId[winner].exclusionReason, /数量/);
  assert.equal(pump.cellsByVersionId[winner].comparableMinor, '10000000');
  assert.ok(!('commonComparableSummary' in result));
  // Full-list invitation, then a smaller replacement. Neither an old quote nor
  // the original invitation should backfill the supplier's current coverage.
  const req = await sql`SELECT id,round_id,current_scope_correspondence_id AS scope
    FROM rfq_invitations WHERE project_id=${projectId} AND supplier_id=${supplierIds[1]}`;
  const source = req[0];
  const replacement = await testOriginal(sql,projectId,supplierIds[1],'替换报价.pdf',['quote','tech_agreement']);
  const [v2] = await sql`SELECT v2_cmd_publish_proposal_version(${JSON.stringify({
    ...await requestAgain(sql, projectId, source.id, [replacement]), recordChangeNote:'缩减范围',
    documentLinks:[replacement], projectId, proposalId:columns[1].proposalId,expectedLockVersion:2,publishMode:'new_supplier_version',
    triggerType:'clarification_revision',basedOnScopeCorrespondenceId:source.scope,
    currency:'CNY',minorUnit:2,idempotencyKey:'replace',payloadHash:'replace',
    lines:[{id:'replacement',lineNo:1,responseType:'offered',pricingRole:'single_item',
      supplierItemName:'设备',quantityNum:'2',quantityRaw:'2',unit:'台',supplierLineTotalMinor:'123456',
      itemLinks:[{projectItemId:itemIds[0],coverageRole:'supply_primary'}]}],
  })}::jsonb) AS data`;
  const latest = await compare([{...columns[1],proposalVersionId:v2.data.versionId}]);
  assert.equal(latest.columns[0].lines[0].supplierLineTotalMinor,'123456');
  assert.ok(!('scopeEquipmentTotalMinor' in latest.columns[0]));
  assert.deepEqual(latest.targetItems.map(r=>r.itemCode),['PUMP']);
  assert.equal((await compare([columns[1]])).targetItems.length,2);
  await checkProgress(2,1);
  const [plan] = await sql`INSERT INTO package_plans(project_id,name,is_default)
    VALUES (${projectId},'整单自选',true) RETURNING id`;
  for (const [index,code] of ['PUMP','FAN'].entries()) {
    await sql`SELECT v2_cmd_create_package(${JSON.stringify({
      projectId, planId:plan.id, code, name:code, itemIds:[itemIds[index]],
    })}::jsonb)`;
  }
  const overview = await http('reporting/projects/'+projectId+'/overview');
  const packages = overview.packageSchedule.filter(p=>p.planId===plan.id);
  assert.equal(packages.length,2);
  for (const pkg of packages) {
    assert.equal(pkg.invitedSupplierCount,2);
    assert.equal(pkg.quotedCurrentScopeSupplierCount,pkg.packageCode==='PUMP'?2:1,'整单自选须按实报归包');
  }
  const advance = ids => sql`SELECT v2_cmd_open_next_round(${JSON.stringify({
    projectId,sourceRoundId:source.round_id,entries:[{sourceInvitationId:source.id,
      expectedSourceScopeId:source.scope,expectedQuoteVersionIds:ids}],
    notifyImmediately:false,idempotencyKey:'latest',payloadHash:'latest',
  })}::jsonb) AS data`;
  await assert.rejects(()=>advance([columns[1].proposalVersionId]),/SCOPE_CHAIN_CONFLICT/);
  const [draft] = await advance([v2.data.versionId]);
  const [pending] = await sql`SELECT pending_scope_payload_json AS scope FROM correspondence
    WHERE invitation_id=${draft.data.invitationIds[0]} AND delivery_status='pending_notify'`;
  await checkProgress(2,1,true);
  assert.deepEqual(pending.scope.upsertItems.map(i=>i.projectItemId),[itemIds[0]]);
  assert.equal((await compare([], 'custom_items')).columns.filter(c=>c.currentResponse).length,2);
  assert.equal((await sql`SELECT id FROM scope_items WHERE correspondence_id=${source.scope}`).length,2);
  // Verify the real manual hierarchy API after all ranking and replacement checks.
  const [manual]=await sql`SELECT * FROM supplier_proposals WHERE id=${columns[0].proposalId}`;
  const [incoming]=await sql`SELECT current_scope_correspondence_id AS scope FROM rfq_invitations WHERE id=${manual.invitation_id}`;
  const [doc]=await sql`SELECT v2_cmd_register_document(${JSON.stringify({
    projectId,supplierId:supplierIds[0],docScope:'project',fileName:'分层报价及技术方案.pdf',
    containsPrice:true,uploadedBy:'e2e',uploadedByName:'e2e',uploadRequestId:randomUUID()
  })}::jsonb) AS data`;
  const endpoint='responses/projects/'+projectId+'/proposals/'+manual.id+'/publish';
  await sql`UPDATE documents SET content_sha256=${'b'.repeat(64)},storage_path=${'procurement/'+projectId+'/new.pdf'},file_size=1024 WHERE id=${doc.data.id}`;
  const offer={...await requestAgain(sql,projectId,manual.invitation_id,[{documentId:doc.data.id,purposes:['quote','tech_agreement']}]),
    recordChangeNote:'更新合报主机与配套',expectedLockVersion:manual.lock_version,
    publishMode:'new_supplier_version',triggerType:'clarification_revision',basedOnScopeCorrespondenceId:incoming.scope,
    manualCheck:{rowCount:3,totalMinor:'1100'},documentLinks:[{documentId:doc.data.id,purposes:['quote','tech_agreement']}],
    idempotencyKey:randomUUID(),lines:[
      {id:'base',lineNo:1,responseType:'offered',pricingRole:'single_item',supplierItemName:'合报主机',
        supplierLineTotalMinor:'1000',quantityRaw:'2',unitPriceDecimal:'5',itemLinks:[],groupCodes:['PUMP','FAN']},
      {id:'add',lineNo:2,responseType:'offered',pricingRole:'separate_fee',supplierItemName:'配套',
        supplierLineTotalMinor:'100',feeBindingMode:'mandatory',parentLineNo:1,partKind:'accessory',
        requiredWithQuoteLineId:'base',costMode:'additional',itemLinks:[]},
      {id:'sub',lineNo:3,responseType:'offered',pricingRole:'included_in_line',supplierItemName:'分解',
        parentLineNo:2,partKind:'split',costMode:'included',includedInQuoteLineId:'base',itemLinks:[]}]};
  await reject(endpoint,{...offer,lines:offer.lines.map((l,i)=>i?l:{...l,groupCodes:['PUMP','UNKNOWN']})});
  await reject(endpoint,{...offer,lines:offer.lines.map((l,i)=>i?l:{...l,quantityRaw:'4'})});
  const published=await http(endpoint,offer);
  const reply=await http('sourcing/projects/'+projectId+'/invitations/'+manual.invitation_id+'/workspace');
  const v=reply.proposals.find(p=>p.id===manual.id).versions.find(v=>v.id===published.versionId);
  const [host,fee,sub]=v.lines.sort((a,b)=>a.lineNo-b.lineNo);
  assert.deepEqual(host.groupCodes,['PUMP','FAN']);
  assert.equal(fee.requiredWithQuoteLineId,host.id);
  assert.equal(sub.includedInQuoteLineId,host.id);
  assert.equal(sub.parentLineNo,2);
  assert.equal(v.computedLinesTotalMinor,'1100');
  await sql`UPDATE project_suppliers SET participation_status='excluded'
    WHERE project_id=${projectId} AND supplier_id=${supplierIds[0]}`;
  const remaining = await loadItems();
  assert.deepEqual(remaining.map(i=>i.progress.quoted).sort(), [0,1]);
  const excluded = await compare(columns);
  assert.ok(excluded.targetItems.every(row => !row.lowestVersionIds));
  assert.equal(excluded.columns.length, columns.length);
}
