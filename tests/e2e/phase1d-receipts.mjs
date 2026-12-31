import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';

/**
 * Phase 1D 实库验证：
 * 1) 受控服务端上传 POST /api/documents/upload（真实字节 SHA-256、默认含价、预期摘要不一致 409、禁止含价降级与摘要篡改）；
 * 2) 受控分页预览写入 POST /api/documents/projects/:projectId/:documentId/review-preview（仅写+看价可写、%PDF- 校验、摘要一致、可读回）；
 * 3) 高风险操作服务端预演回执（防跨人提交、防篡改载荷、断线重放安全恢复、禁复用确认凭证）。
 */
function buildMinimalValidPdf(pageCount) {
  const kids = Array.from({ length: pageCount }, (_, i) => `${i + 3} 0 R`).join(' ');
  const objs = [
    '1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj',
    `2 0 obj<</Type/Pages/Count ${pageCount}/Kids[${kids}]>>endobj`,
    ...Array.from(
      { length: pageCount },
      (_, i) => `${i + 3} 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]>>endobj`,
    ),
  ];
  let out = '%PDF-1.4\n';
  const offsets = [0];
  for (const o of objs) {
    offsets.push(Buffer.byteLength(out, 'ascii'));
    out += o + '\n';
  }
  const xrefPos = Buffer.byteLength(out, 'ascii');
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i < offsets.length; i += 1) {
    out += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  out += `trailer<</Size ${objs.length + 1}/Root 1 0 R>>\nstartxref\n${xrefPos}\n%%EOF\n`;
  return Buffer.from(out, 'ascii');
}

export async function exercisePhase1dUploadAndReceipts({
  call,
  fetchRaw,
  sql,
  projectId,
  supplierId,
  owner,
  editor,
  viewer,
  fileStorageControl,
}) {
  const samplePdf = buildMinimalValidPdf(2);
  const sampleB64 = samplePdf.toString('base64');
  const sampleSha = createHash('sha256').update(samplePdf).digest('hex');
  const uploadReqId = 'p1d-up-' + randomUUID();
  let uploadedDocId = null;
  let storageRefDocId = null;
  let previewToken = null;

  try {
    // 1. 受控上传：对象存储故障必须 fail-closed 502（绝不生成无存储路径的伪登记记录）
    if (fileStorageControl) {
      const failReqId = 'p1d-fail-' + randomUUID();
      fileStorageControl.failNextUpload = true;
      await call(editor, 'documents/upload', 502, 'POST', {
        projectId,
        supplierId,
        fileName: 'P1D_存储故障.pdf',
        contentBase64: sampleB64,
        expectedSha256: sampleSha,
        uploadRequestId: failReqId,
      });
      const failedRows = await sql`
        SELECT id FROM documents WHERE project_id = ${projectId} AND upload_request_id = ${failReqId}
      `;
      assert.equal(failedRows.length, 0, '对象存储上传失败时禁止产生元数据记录');

      // P0-B: 对象存储返回 undefined 或错误 snake_case 字段回执时也必须 fail-closed 502（绝不拼接路径入库）
      const emptyReqId = 'p1d-empty-' + randomUUID();
      fileStorageControl.returnEmptyNextUpload = true;
      await call(editor, 'documents/upload', 502, 'POST', {
        projectId,
        supplierId,
        fileName: 'P1D_空回执.pdf',
        contentBase64: sampleB64,
        expectedSha256: sampleSha,
        uploadRequestId: emptyReqId,
      });
      assert.equal(
        (await sql`SELECT id FROM documents WHERE project_id = ${projectId} AND upload_request_id = ${emptyReqId}`).length,
        0,
        '空 FileMeta 回执禁止入库',
      );
      const wrongReqId = 'p1d-wrong-' + randomUUID();
      fileStorageControl.returnWrongShapeNextUpload = true;
      await call(editor, 'documents/upload', 502, 'POST', {
        projectId,
        supplierId,
        fileName: 'P1D_错字段回执.pdf',
        contentBase64: sampleB64,
        expectedSha256: sampleSha,
        uploadRequestId: wrongReqId,
      });
      assert.equal(
        (await sql`SELECT id FROM documents WHERE project_id = ${projectId} AND upload_request_id = ${wrongReqId}`).length,
        0,
        '错误字段 FileMeta 回执禁止入库',
      );

      // 普通 POST /api/documents 不可跳过存储核验直接申报 contentSha256
      await call(editor, 'documents', 400, 'POST', {
        projectId,
        supplierId,
        fileName: 'P1D_伪造摘要.pdf',
        contentSha256: sampleSha,
        uploadRequestId: 'p1d-fake-sha-' + randomUUID(),
      });
    }

    // 预期摘要错误 -> 409；非法 Base64 -> 400；只读 viewer -> 403
    await call(editor, 'documents/upload', 409, 'POST', {
      projectId,
      supplierId,
      fileName: 'P1D_报价原件.pdf',
      contentBase64: sampleB64,
      expectedSha256: 'f'.repeat(64),
      uploadRequestId: uploadReqId,
    });
    await call(editor, 'documents/upload', 400, 'POST', {
      projectId,
      supplierId,
      fileName: 'P1D_报价原件.pdf',
      contentBase64: '!!!invalid!!!',
      uploadRequestId: uploadReqId,
    });
    await call(viewer, 'documents/upload', 403, 'POST', {
      projectId,
      supplierId,
      fileName: 'P1D_只读拒绝.pdf',
      contentBase64: sampleB64,
      uploadRequestId: 'p1d-viewer-' + randomUUID(),
    });

    // 正常受控上传：未显式传 containsPrice 时项目级上传默认 containsPrice=true，并落盘真实 storagePath + SHA-256
    const uploaded = await call(editor, 'documents/upload', 201, 'POST', {
      projectId,
      supplierId,
      fileName: 'P1D_报价原件.pdf',
      fileExt: 'pdf',
      contentBase64: sampleB64,
      expectedSha256: sampleSha,
      uploadRequestId: uploadReqId,
    });
    uploadedDocId = uploaded.id;
    assert.equal(uploaded.containsPrice, true, '受控项目原件默认必须标记含价');
    assert.equal(uploaded.contentSha256, sampleSha, '服务端必须返回真实计算的 SHA-256');
    assert.equal(uploaded.fileSize, samplePdf.length);
    assert.equal(uploaded.bucketId, 'test-bucket', '必须读取 FileMeta.bucketID');
    assert.ok(uploaded.storagePath, '受控上传必须绑定真实对象存储路径');

    // 大文件 storagePath 服务端回读核验模式
    if (fileStorageControl) {
      const largePath = `procurement/${projectId}/large_${randomUUID()}.pdf`;
      fileStorageControl.storageObjects.set(`test-bucket::${largePath}`, samplePdf);
      const verifiedLarge = await call(editor, 'documents/upload', 201, 'POST', {
        projectId,
        supplierId,
        fileName: 'P1D_大文件原件.pdf',
        fileExt: 'pdf',
        bucketId: 'test-bucket',
        storagePath: largePath,
        expectedSha256: sampleSha,
        uploadRequestId: 'p1d-large-' + randomUUID(),
      });
      storageRefDocId = verifiedLarge.id;
      assert.equal(verifiedLarge.contentSha256, sampleSha);
      assert.equal(verifiedLarge.storagePath, largePath);
      assert.equal(verifiedLarge.fileSize, samplePdf.length);
    }

    // 0065: 供应商文件传 containsPrice=false 不会降级，永远维持 containsPrice=true
    const replayedSup = await call(editor, 'documents', 201, 'POST', {
      projectId,
      supplierId,
      fileName: 'P1D_报价原件.pdf',
      containsPrice: false,
      uploadRequestId: uploadReqId,
    });
    assert.equal(replayedSup.id, uploadedDocId);
    assert.equal(replayedSup.containsPrice, true, '0065: 挂供应商文件绝不可降级为 containsPrice=false');

    // 我方项目通用文件（无 supplierId）若已标含价，禁止通过重复 uploadRequestId 降级为 false（409）
    const projPriceReqId = 'p1d-proj-price-' + randomUUID();
    const projPriceDoc = await call(editor, 'documents', 201, 'POST', {
      projectId,
      fileName: 'P1D_项目内部概算.pdf',
      containsPrice: true,
      uploadRequestId: projPriceReqId,
    });
    try {
      await call(editor, 'documents', 409, 'POST', {
        projectId,
        fileName: 'P1D_项目内部概算.pdf',
        containsPrice: false,
        uploadRequestId: projPriceReqId,
      });
    } finally {
      await sql`DELETE FROM documents WHERE id = ${projPriceDoc.id}`;
    }
    // 底层触发器也禁止直接降级、篡改 content_sha256 或篡改 storage_path / file_size
    await assert.rejects(
      () => sql`UPDATE documents SET contains_price = false WHERE id = ${uploadedDocId}`,
      /禁止降级/,
    );
    await assert.rejects(
      () => sql`UPDATE documents SET content_sha256 = ${'0'.repeat(64)} WHERE id = ${uploadedDocId}`,
      /不可篡改/,
    );
    await assert.rejects(
      () => sql`UPDATE documents SET storage_path = 'tampered/path.pdf' WHERE id = ${uploadedDocId}`,
      /不可篡改/,
    );

    // 2. 受控写入 review_previews（真实 pdfjs-dist 解析 + 页数一致强校验）
    const previewPath = `documents/projects/${projectId}/${uploadedDocId}/review-preview`;
    await call(viewer, previewPath, 403, 'POST', {
      sourceSha256: sampleSha,
      pageCount: 2,
      pdfBase64: sampleB64,
    });
    await call(editor, previewPath, 400, 'POST', {
      sourceSha256: sampleSha,
      pageCount: 1,
      pdfBase64: Buffer.from('PLAIN TEXT NOT PDF').toString('base64'),
    });
    // 假 PDF 头桩（无真实页面对象）必须被 400 拒绝
    await call(editor, previewPath, 400, 'POST', {
      sourceSha256: sampleSha,
      pageCount: 1,
      pdfBase64: Buffer.from('%PDF-1.4\n%fake\n%%EOF\n', 'utf8').toString('base64'),
    });
    // 页数与真实 PDF 页数（2 页）不符 -> 400 拒绝
    await call(editor, previewPath, 400, 'POST', {
      sourceSha256: sampleSha,
      pageCount: 5,
      pdfBase64: sampleB64,
    });
    await call(editor, previewPath, 409, 'POST', {
      sourceSha256: 'e'.repeat(64),
      pageCount: 2,
      pdfBase64: sampleB64,
    });
    const savedPreview = await call(editor, previewPath, 201, 'POST', {
      sourceSha256: sampleSha,
      pageCount: 2,
      pdfBase64: sampleB64,
    });
    assert.equal(savedPreview.documentId, uploadedDocId);
    assert.equal(savedPreview.sourceSha256, sampleSha);
    assert.equal(savedPreview.pageCount, 2);

    // P1-G: 1) 原件无 content_sha256 时禁止写入分页预览副本（409）；2) 覆盖同一 document_id 的分页 PDF 后读缓存立即失效返回新字节
    const noShaDoc = await call(editor, 'documents', 201, 'POST', {
      projectId,
      supplierId,
      fileName: 'P1D_无摘要文档.pdf',
      containsPrice: true,
      uploadRequestId: 'p1d-nosha-' + randomUUID(),
    });
    try {
      await call(editor, `documents/projects/${projectId}/${noShaDoc.id}/review-preview`, 409, 'POST', {
        sourceSha256: sampleSha,
        pageCount: 2,
        pdfBase64: sampleB64,
      });
    } finally {
      await sql`DELETE FROM documents WHERE id = ${noShaDoc.id}`;
    }

    // 触发 reviewPdf 缓存加载 -> 替换为不同内容的 3 页真 PDF -> 同一 rp.id 下读回必须立即拿到新 3 页 PDF 字节！
    const pdfRoute = `sourcing/projects/${projectId}/review/documents/${uploadedDocId}/pdf`;
    if (fetchRaw) {
      const firstBytes = await fetchRaw(editor, pdfRoute, 200);
      assert.equal(Buffer.compare(firstBytes, samplePdf), 0, '首次读取 reviewPdf 应返回 2 页原 PDF 字节');
    }
    const updatedPdf = buildMinimalValidPdf(3);
    const updatedPreview = await call(editor, previewPath, 201, 'POST', {
      sourceSha256: sampleSha,
      pageCount: 3,
      pdfBase64: updatedPdf.toString('base64'),
    });
    assert.equal(updatedPreview.id, savedPreview.id, 'ON CONFLICT 更新保留同一 review_previews.id');
    assert.equal(updatedPreview.pageCount, 3);
    if (fetchRaw) {
      const secondBytes = await fetchRaw(editor, pdfRoute, 200);
      assert.equal(
        Buffer.compare(secondBytes, updatedPdf),
        0,
        'P1-G: 覆盖更新同一 review_previews.id 的 PDF 后，reviewPdf 缓存必须按内容摘要失效并返回最新 3 页字节',
      );
    }

    // 3. 服务端高风险预演回执与真人工确认强绑定 + 断线重放恢复
    previewToken = 'prv_' + randomUUID();
    const payloadHash = createHash('sha256').update('{"action":"lock","amount":"10000"}').digest('hex');
    const commitKey = 'commit-' + randomUUID();

    const [createdPrev] = await sql`
      SELECT v2_cmd_create_operation_preview(${JSON.stringify({
        projectId,
        previewToken,
        operationType: 'award_decide',
        actorId: editor,
        payloadHash,
        summary: { changeCount: 1, currency: 'CNY' },
        ttlSeconds: 600,
      })}::jsonb) AS res
    `;
    assert.equal(createdPrev.res.previewToken, previewToken);
    assert.equal(createdPrev.res.payloadHash, payloadHash);

    // 跨人提交必须被拦截（FORBIDDEN）
    await assert.rejects(
      () => sql`
        SELECT v2_cmd_verify_operation_preview(${JSON.stringify({
          projectId,
          previewToken,
          operationType: 'award_decide',
          actorId: owner,
          payloadHash,
          commitIdempotencyKey: commitKey,
        })}::jsonb)
      `,
      /FORBIDDEN/,
    );

    // 篡改提交载荷摘要必须被拦截（LOCK_CONFLICT）
    await assert.rejects(
      () => sql`
        SELECT v2_cmd_verify_operation_preview(${JSON.stringify({
          projectId,
          previewToken,
          operationType: 'award_decide',
          actorId: editor,
          payloadHash: '1'.repeat(64),
          commitIdempotencyKey: commitKey,
        })}::jsonb)
      `,
      /不一致/,
    );

    // 原人原载荷核验通过 -> ready
    const [ready] = await sql`
      SELECT v2_cmd_verify_operation_preview(${JSON.stringify({
        projectId,
        previewToken,
        operationType: 'award_decide',
        actorId: editor,
        payloadHash,
        commitIdempotencyKey: commitKey,
      })}::jsonb) AS res
    `;
    assert.equal(ready.res.status, 'ready');

    // 标记提交成功
    await sql`
      SELECT v2_cmd_mark_operation_preview_committed(${JSON.stringify({
        projectId,
        previewToken,
        commitIdempotencyKey: commitKey,
        committedResult: { awardIds: ['mock-award-1'], totalMinor: '10000' },
      })}::jsonb)
    `;

    // 断线重试（相同 commitIdempotencyKey）-> 安全返回 already_committed + 原结果
    const [replayed] = await sql`
      SELECT v2_cmd_verify_operation_preview(${JSON.stringify({
        projectId,
        previewToken,
        operationType: 'award_decide',
        actorId: editor,
        payloadHash,
        commitIdempotencyKey: commitKey,
      })}::jsonb) AS res
    `;
    assert.equal(replayed.res.status, 'already_committed');
    assert.deepEqual(replayed.res.committedResult, { awardIds: ['mock-award-1'], totalMinor: '10000' });

    // 拿同一 previewToken 换新 commitIdempotencyKey 二次提交 -> 拦截
    await assert.rejects(
      () => sql`
        SELECT v2_cmd_verify_operation_preview(${JSON.stringify({
          projectId,
          previewToken,
          operationType: 'award_decide',
          actorId: editor,
          payloadHash,
          commitIdempotencyKey: 'commit-second-' + randomUUID(),
        })}::jsonb)
      `,
      /已被其他提交使用/,
    );

    console.log('Phase 1D controlled upload SHA-256, review_previews, and preview-to-commit receipt tests passed');
  } finally {
    if (previewToken) {
      await sql`
        DELETE FROM command_receipts
        WHERE project_id = ${projectId}
          AND command_type = 'operation_preview'
          AND idempotency_key = ${previewToken}
      `;
    }
    if (uploadedDocId) {
      await sql`DELETE FROM review_previews WHERE document_id = ${uploadedDocId}`;
      await sql`DELETE FROM document_links WHERE document_id = ${uploadedDocId}`;
      await sql`DELETE FROM documents WHERE id = ${uploadedDocId}`;
    }
    if (storageRefDocId) {
      await sql`DELETE FROM document_links WHERE document_id = ${storageRefDocId}`;
      await sql`DELETE FROM documents WHERE id = ${storageRefDocId}`;
    }
  }
}
