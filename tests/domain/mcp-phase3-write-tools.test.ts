import test from 'node:test';
import assert from 'node:assert/strict';
import { ForbiddenException, ConflictException } from '@nestjs/common';
import { z } from 'zod';
import type { McpContext } from '@lark-apaas/fullstack-nestjs-core';
import { McpDomainError } from '@server/mcp/mcp-context';
import {
  ClarificationActionOutput,
  ClarificationResolveOutput,
  CorrespondenceRecordInput,
  CorrespondenceRecordOutput,
  DocumentUploadControlledOutput,
  ItemSaveRevisionOutput,
  QuotePublishVerifiedOutput,
  QuoteRegisterOriginalOutput,
  ReviewNoteSaveOutput,
  handleClarificationAction,
  handleClarificationResolve,
  handleCorrespondenceRecord,
  handleDocumentUploadControlled,
  handleItemSaveRevision,
  handleQuotePublishVerified,
  handleQuoteRegisterOriginal,
  handleReviewNoteSave,
  unwrapHandoffPublishPayload,
} from '@server/mcp/handlers/writes.handler';

const PID = '11111111-1111-4111-8111-111111111111';
const IID = '22222222-2222-4222-8222-222222222222';
const CID = '33333333-3333-4333-8333-333333333333';
const PRID = '44444444-4444-4444-8444-444444444444';
const VID = '55555555-5555-4555-8555-555555555555';
const DID = '66666666-6666-4666-8666-666666666666';

const EDITOR_CTX: McpContext = {
  user: { userId: 'ou_editor_1', userName: '张采', env: 'preview' },
};

test('Phase 3: daily write MCP tools enforce strict outputSchema and viewer FORBIDDEN mapping', async () => {
  const itemRes = await handleItemSaveRevision(
    {
      saveItemRevision: async () => ({
        itemId: CID,
        revisionId: VID,
        revisionNo: 2,
        replayed: false,
      }),
    },
    {
      projectId: PID,
      itemCode: 'W3',
      itemKind: 'demand',
      name: '圆锥破碎机',
      idempotencyKey: 'item-k1',
    },
    EDITOR_CTX,
  );
  z.object(ItemSaveRevisionOutput).strict().parse(itemRes.structuredContent);

  await assert.rejects(
    () =>
      handleItemSaveRevision(
        {
          saveItemRevision: async () => {
            throw new ForbiddenException('只读成员无权修改项目内容');
          },
        },
        {
          projectId: PID,
          itemCode: 'W3',
          itemKind: 'demand',
          name: '禁止修改',
          idempotencyKey: 'item-k2',
        },
        EDITOR_CTX,
      ),
    (err: unknown) => err instanceof McpDomainError && err.code === 'FORBIDDEN',
  );

  const corrRes = await handleCorrespondenceRecord(
    {
      undoSupplierUpdate: async () => assert.fail(),
      recordCorrespondence: async () => ({
        id: CID,
        projectId: PID,
        invitationId: IID,
        direction: 'outbound',
        eventType: 'follow_up',
        deliveryStatus: 'notified',
        channel: 'phone',
        summary: '电话确认 W3 电机功率与交货期',
        detailNote: null,
        occurredAt: '2026-12-22T09:00:00.000Z',
        actorName: '张采',
        documentIds: [],
        createdAt: '2026-12-22T09:00:00.000Z',
      }),
    },
    {
      projectId: PID,
      invitationId: IID,
      action: 'record',
      direction: 'outbound',
      eventType: 'follow_up',
      channel: 'phone',
      summary: '电话确认 W3 电机功率与交货期',
      idempotencyKey: 'corr-1',
    },
    EDITOR_CTX,
  );
  z.object(CorrespondenceRecordOutput).strict().parse(corrRes.structuredContent);

  const noteRes = await handleReviewNoteSave(
    { reviewCommand: async () => ({ id: CID }) },
    { projectId: PID, command: { action: 'addIssue', invitationId: IID } },
    EDITOR_CTX,
  );
  z.object(ReviewNoteSaveOutput).strict().parse(noteRes.structuredContent);

  const clarAct = await handleClarificationAction(
    { letterCommand: async () => ({ id: CID }) },
    {
      projectId: PID,
      action: 'send',
      invitationId: IID,
      expectedLockVersion: 1,
      idempotencyKey: 'clar-1',
      channel: 'phone',
      summary: '电话核实 W3 过流件材质与交期',
      issues: [{ id: CID, lockVersion: 1 }],
    },
    EDITOR_CTX,
  );
  z.object(ClarificationActionOutput).strict().parse(clarAct.structuredContent);

  const clarRes = await handleClarificationResolve(
    { resolveClarification: async () => ({ clarificationId: CID, status: 'resolved' }) },
    {
      projectId: PID,
      clarificationId: CID,
      expectedLockVersion: 1,
      status: 'resolved',
      resolutionNote: '设计院书面确认满足工况要求',
    },
    EDITOR_CTX,
  );
  z.object(ClarificationResolveOutput).strict().parse(clarRes.structuredContent);
});

test('Phase 3: professional intake & award tools enforce Preview-to-Commit binding and disconnect recovery', async () => {
  // document_upload_controlled (both modes)
  const upOrig = await handleDocumentUploadControlled(
    {
      uploadAndRegisterDocument: async () => ({
        id: DID,
        projectId: PID,
        supplierId: null,
        fileName: '报价单.pdf',
        fileExt: 'pdf',
        fileSize: 512,
        storageType: 'dataloom',
        bucketId: null,
        storagePath: null,
        fileUrl: null,
        containsPrice: true,
        contentSha256: 'a'.repeat(64),
        uploadedBy: 'ou_editor_1',
        uploadedByName: '张采',
        notes: null,
        createdAt: '2026-12-22T09:00:00.000Z',
      }),
      upsertReviewPreview: async () => {
        throw new Error('unused');
      },
    },
    {
      kind: 'original',
      projectId: PID,
      fileName: '报价单.pdf',
      contentBase64: Buffer.from('%PDF-1.4\n').toString('base64'),
    },
    EDITOR_CTX,
  );
  z.object(DocumentUploadControlledOutput).strict().parse(upOrig.structuredContent);

  const upPrev = await handleDocumentUploadControlled(
    {
      uploadAndRegisterDocument: async () => {
        throw new Error('unused');
      },
      upsertReviewPreview: async () => ({
        id: CID,
        documentId: DID,
        sourceSha256: 'a'.repeat(64),
        pageCount: 3,
      }),
    },
    {
      kind: 'review_preview',
      projectId: PID,
      documentId: DID,
      sourceSha256: 'a'.repeat(64),
      pageCount: 3,
      pdfBase64: Buffer.from('%PDF-1.4\n%sample\n%%EOF').toString('base64'),
    },
    EDITOR_CTX,
  );
  z.object(DocumentUploadControlledOutput).strict().parse(upPrev.structuredContent);

  // document_upload_controlled (stage_chunk -> chunked original commit for >10 MiB files)
  const stagedChunk = await handleDocumentUploadControlled(
    {
      uploadAndRegisterDocument: async () => {
        throw new Error('unused');
      },
      upsertReviewPreview: async () => {
        throw new Error('unused');
      },
      stageDocumentChunk: async (dto) => ({
        uploadSessionId: dto.uploadSessionId,
        chunkIndex: dto.chunkIndex,
        totalChunks: dto.totalChunks,
        chunkSha256: 'c'.repeat(64),
        chunkSize: 1024,
        storagePath: `_staging/${PID}/ou_editor_1/${dto.uploadSessionId}/part_0000`,
      }),
    },
    {
      kind: 'stage_chunk',
      projectId: PID,
      uploadSessionId: 'chk_session_01',
      chunkIndex: 0,
      totalChunks: 2,
      contentBase64: Buffer.from('chunk-bytes').toString('base64'),
    },
    EDITOR_CTX,
  );
  const parsedStage = z.object(DocumentUploadControlledOutput).strict().parse(stagedChunk.structuredContent);
  assert.equal(parsedStage.kind, 'stage_chunk');
  assert.equal(parsedStage.uploadSessionId, 'chk_session_01');
  assert.equal(parsedStage.chunkIndex, 0);
  assert.equal(parsedStage.totalChunks, 2);

  let seenChunkArgs: { uploadSessionId?: string; chunkCount?: number } | undefined;
  const upChunked = await handleDocumentUploadControlled(
    {
      uploadAndRegisterDocument: async (dto) => {
        seenChunkArgs = { uploadSessionId: dto.uploadSessionId, chunkCount: dto.chunkCount };
        return {
          id: DID,
          projectId: PID,
          supplierId: null,
          fileName: '大型选型方案.pdf',
          fileExt: 'pdf',
          fileSize: 12 * 1024 * 1024,
          storageType: 'dataloom',
          bucketId: 'b1',
          storagePath: `procurement/${PID}/abc_大型选型方案.pdf`,
          fileUrl: `/api/documents/${DID}/content`,
          containsPrice: true,
          contentSha256: 'd'.repeat(64),
          uploadedBy: 'ou_editor_1',
          uploadedByName: '张采',
          notes: null,
          createdAt: '2026-12-23T09:00:00.000Z',
        };
      },
      upsertReviewPreview: async () => {
        throw new Error('unused');
      },
    },
    {
      kind: 'original',
      projectId: PID,
      fileName: '大型选型方案.pdf',
      uploadSessionId: 'chk_session_01',
      chunkCount: 2,
      expectedSha256: 'd'.repeat(64),
    },
    EDITOR_CTX,
  );
  const parsedChunked = z.object(DocumentUploadControlledOutput).strict().parse(upChunked.structuredContent);
  assert.equal(parsedChunked.documentId, DID);
  assert.equal(parsedChunked.uploadSessionId, 'chk_session_01');
  assert.equal(parsedChunked.totalChunks, 2);
  assert.deepEqual(seenChunkArgs, { uploadSessionId: 'chk_session_01', chunkCount: 2 });

  // quote_register_original
  const origRes = await handleQuoteRegisterOriginal(
    { registerOriginal: async () => ({ registered: true, rows: 12 }) },
    { projectId: PID, proposalId: PRID, original: { documentId: DID, sha256: 'a'.repeat(64) } },
    EDITOR_CTX,
  );
  z.object(QuoteRegisterOriginalOutput).strict().parse(origRes.structuredContent);

  // unwrapHandoffPublishPayload supports v2.5 unified package without leaking volatile keys into hash
  const unwrapped = unwrapHandoffPublishPayload({
    schemaVersion: 'v2.5',
    original: { documentId: DID, sha256: 'a'.repeat(64) },
    payload: {
      currency: 'CNY',
      lines: [],
      previewReceipt: true,
      idempotencyKey: 'volatile-key',
    },
  });
  assert.equal((unwrapped.canonicalForHash as Record<string, unknown>).currency, 'CNY');
  assert.equal('previewReceipt' in unwrapped.canonicalForHash, false);
  assert.equal('idempotencyKey' in unwrapped.canonicalForHash, false);
  assert.ok(unwrapped.canonicalForHash.original);

  // quote_publish_verified: commit without previewToken rejected with PREVIEW_REQUIRED
  await assert.rejects(
    () =>
      handleQuotePublishVerified(
        {
          publishVersion: async () => {
            throw new Error('should not execute');
          },
          createPreview: async () => {
            throw new Error('should not execute');
          },
        },
        {
          projectId: PID,
          proposalId: PRID,
          mode: 'commit',
          handoffPackage: { currency: 'CNY', lines: [] },
        },
        EDITOR_CTX,
      ),
    (err: unknown) => err instanceof McpDomainError && err.code === 'PREVIEW_REQUIRED',
  );

  // quote_publish_verified: preview -> atomic commit -> atomic disconnect recovery replay
  const lifecycle = {
    expectedPreviousVersionId: IID, triggerType: 'supplier_voluntary_revision',
    recordChangeReason: 'doc_supplement', recordChangeNote: '补齐参数',
    requestId: null, publishMode: 'new_supplier_version', baseVersionId: null,
    documentLinks: [{ documentId: DID, purposes: ['quote'] }, { documentId: CID, purposes: ['tech_agreement'] }],
  };
  let seenAtomicPreview: Record<string, unknown> | undefined;
  const qPrev = await handleQuotePublishVerified(
    {
      publishVersion: async (_pid, _prop, dto) => {
        assert.equal(dto.previewReceipt, true);
        assert.deepEqual(dto, { ...lifecycle, previewReceipt: true, lines: [], currency: 'CNY' });
        return {
          preview: true,
          originalStatus: 'registered',
          documentOrigins: [{ origin: 'received' }, { origin: 'carried' }],
          versionId: '',
          supplierVersionNo: 2,
          entryRevision: 1,
          lineCount: 4,
          replayed: false,
          issueTasks: { 'missing-tech': CID },
        };
      },
      createPreview: async () => ({
        previewToken: 'prv_test_1',
        operationType: 'quote_publish_verified',
        actorId: 'ou_editor_1',
        payloadHash: 'b'.repeat(64),
        createdAt: '2026-12-22T09:00:00.000Z',
        expiresAt: '2026-12-22T09:30:00.000Z',
        summary: { lineCount: 4 },
      }),
    },
    {
      projectId: PID,
      proposalId: PRID,
      mode: 'preview',
      handoffPackage: { schemaVersion: 'v2.5', projectId: PID, proposalId: PRID, payload: { ...lifecycle, currency: 'CNY', lines: [] } },
    },
    EDITOR_CTX,
  );
  const parsedQPrev = z.object(QuotePublishVerifiedOutput).strict().parse(qPrev.structuredContent);
  assert.equal(parsedQPrev.previewToken, 'prv_test_1');
  assert.equal(parsedQPrev.issueTaskCount, 1);
  assert.equal(parsedQPrev.originalStatus, 'registered');
  assert.equal(parsedQPrev.carriedDocCount, 1);
  assert.equal(parsedQPrev.receivedDocCount, 1);
  assert.equal(parsedQPrev.previousVersionId, IID);
  assert.equal(parsedQPrev.recordChangeNote, lifecycle.recordChangeNote);

  const qCommit = await handleQuotePublishVerified(
    {
      publishVersion: async (_pid, _prop, dto, _actor, atomicPreview) => {
        assert.equal(dto.previewReceipt, false);
        assert.equal(dto.idempotencyKey, 'commit-q1');
        assert.deepEqual(dto, { ...lifecycle, previewReceipt: false, idempotencyKey: 'commit-q1', lines: [], currency: 'CNY' });
        seenAtomicPreview = atomicPreview as unknown as Record<string, unknown>;
        return {
          versionId: VID,
          supplierVersionNo: 2,
          entryRevision: 1,
          lineCount: 4,
          replayed: false,
          issueTasks: { 'missing-tech': CID },
        };
      },
      createPreview: async () => {
        throw new Error('unused');
      },
    },
    {
      projectId: PID,
      proposalId: PRID,
      mode: 'commit',
      previewToken: 'prv_test_1',
      idempotencyKey: 'commit-q1',
      handoffPackage: { schemaVersion: 'v2.5', projectId: PID, proposalId: PRID, payload: { ...lifecycle, currency: 'CNY', lines: [] } },
    },
    EDITOR_CTX,
  );
  const parsedQCommit = z.object(QuotePublishVerifiedOutput).strict().parse(qCommit.structuredContent);
  assert.equal(parsedQCommit.versionId, VID);
  assert.equal(seenAtomicPreview?.previewToken, 'prv_test_1');
  assert.equal(seenAtomicPreview?.commitIdempotencyKey, 'commit-q1');

  // Disconnect recovery replay returned atomically from publishVersion(atomicPreview)
  const qReplay = await handleQuotePublishVerified(
    {
      publishVersion: async () => ({
        versionId: VID,
        supplierVersionNo: 2,
        entryRevision: 1,
        lineCount: 4,
        replayed: true,
        issueTasks: { 'missing-tech': CID },
      }),
      createPreview: async () => {
        throw new Error('unused');
      },
    },
    {
      projectId: PID,
      proposalId: PRID,
      mode: 'commit',
      previewToken: 'prv_test_1',
      idempotencyKey: 'commit-q1',
      handoffPackage: { schemaVersion: 'v2.5', projectId: PID, proposalId: PRID, payload: { ...lifecycle, currency: 'CNY', lines: [] } },
    },
    EDITOR_CTX,
  );
  assert.equal(qReplay.structuredContent.replayed, true);
  assert.equal(qReplay.structuredContent.versionId, VID);
});

test('correspondence_record 默认登记单边来件，撤销仅带目标、邀请锁、原因和幂等键', async () => {
  const shape = z.object(CorrespondenceRecordInput);
  const common = { projectId: PID, invitationId: IID, idempotencyKey: 'receive-1', expectedLockVersion: 3 };
  const input = shape.parse({ ...common, eventType: 'supplier_update', direction: 'inbound', summary: '补齐参数',
    targetProposalId: PRID, basedOnScopeId: VID, requestId: null,
    documentLinks: [{ documentId: DID, purposes: ['tech_agreement'] }] });
  const row = { ...input, id: CID, direction: 'inbound' as const, eventType: 'supplier_update' as const,
    summary: '补齐参数', createdAt: '2026-12-24T00:00:00Z', actorName: '采购', channel: 'email',
    detailNote: null, occurredAt: null, documentIds: [DID] };
  const res = await handleCorrespondenceRecord({
    recordCorrespondence: async (pid, iid, dto) => {
      assert.equal(pid, PID);
      assert.equal(iid, IID);
      assert.deepEqual({ ...dto, projectId: pid, invitationId: iid, action: 'record' }, input);
      return { ...row, deliveryStatus: 'received' };
    },
    undoSupplierUpdate: async () => assert.fail(),
  }, input, EDITOR_CTX);
  const recorded = z.object(CorrespondenceRecordOutput).strict().parse(res.structuredContent);
  assert.equal(recorded.targetProposalId, PRID);
  assert.equal(recorded.basedOnScopeId, VID);
  assert.equal(recorded.cancelledAt, null);
  assert.equal(recorded.action, 'record');
  const undo = shape.parse({ ...common, idempotencyKey: 'undo-1', action: 'undo', targetCorrespondenceId: CID,
    expectedLockVersion: 4, undoReason: '登记有误' });
  const cancelled = await handleCorrespondenceRecord({
    recordCorrespondence: async () => assert.fail(),
    undoSupplierUpdate: async (pid, iid, target, dto, actor) => {
      assert.deepEqual([pid, iid, target, actor.userId], [PID, IID, CID, 'ou_editor_1']);
      assert.deepEqual(dto, { idempotencyKey: 'undo-1', expectedLockVersion: 4, undoReason: '登记有误' });
      return { ...row, deliveryStatus: 'cancelled', cancelReason: dto.undoReason, cancelledAt: '2026-12-24T01:00:00Z' };
    },
  }, undo, EDITOR_CTX);
  const out = z.object(CorrespondenceRecordOutput).strict().parse(cancelled.structuredContent);
  assert.equal(out.cancelledReason, '登记有误');
  assert.equal(out.cancelledAt, '2026-12-24T01:00:00Z');
  assert.equal(out.action, 'undo');
  for (const invalid of [common, { ...undo, undoReason: undefined }, { ...undo, expectedLockVersion: undefined },
    { ...undo, targetCorrespondenceId: undefined }]) {
    await assert.rejects(handleCorrespondenceRecord({
      recordCorrespondence: async () => assert.fail(), undoSupplierUpdate: async () => assert.fail(),
    }, shape.parse(invalid), EDITOR_CTX), (e: unknown) => e instanceof McpDomainError && e.code === 'INVALID_INPUT');
  }
});
