import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_CONTROLLED_UPLOAD_BYTES,
  computeBufferSha256,
  decodeAndVerifyUploadBytes,
  validateRegisterDocumentInput,
  validateReviewPreviewInput,
  verifyPdfDocumentBytes,
} from '@server/domain/document-purposes';

function buildMinimalValidPdf(pageCount: number): Buffer {
  const kids = Array.from({ length: pageCount }, (_, i) => `${i + 3} 0 R`).join(' ');
  const objs = [
    `1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj`,
    `2 0 obj<</Type/Pages/Count ${pageCount}/Kids[${kids}]>>endobj`,
    ...Array.from(
      { length: pageCount },
      (_, i) => `${i + 3} 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]>>endobj`,
    ),
  ];
  let out = '%PDF-1.4\n';
  const offsets: number[] = [0];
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

const SAMPLE_PDF_BYTES = buildMinimalValidPdf(2);
const SAMPLE_PDF_B64 = SAMPLE_PDF_BYTES.toString('base64');
const SAMPLE_PDF_SHA = computeBufferSha256(SAMPLE_PDF_BYTES);

test('Phase 1D: decodeAndVerifyUploadBytes computes real SHA-256, enforces 10 MiB inline cap, and rejects mismatch', () => {
  assert.equal(MAX_CONTROLLED_UPLOAD_BYTES, 10 * 1024 * 1024);
  const ok = decodeAndVerifyUploadBytes(SAMPLE_PDF_B64, SAMPLE_PDF_SHA.toUpperCase());
  assert.equal(ok.ok, true);
  if (ok.ok) {
    assert.equal(ok.sha256, SAMPLE_PDF_SHA);
    assert.equal(ok.bytes.length, SAMPLE_PDF_BYTES.length);
  }

  const oversize = decodeAndVerifyUploadBytes(Buffer.alloc(10 * 1024 * 1024 + 1, 65).toString('base64'));
  assert.equal(oversize.ok, false);
  if (!oversize.ok) assert.match(oversize.message, /10 MiB/);

  const mismatch = decodeAndVerifyUploadBytes(SAMPLE_PDF_B64, 'a'.repeat(64));
  assert.equal(mismatch.ok, false);
  if (!mismatch.ok) {
    assert.equal(mismatch.status, 409);
    assert.match(mismatch.message, /SHA-256/);
  }

  const badSha = decodeAndVerifyUploadBytes(SAMPLE_PDF_B64, 'not-a-sha');
  assert.equal(badSha.ok, false);
  if (!badSha.ok) assert.equal(badSha.status, 400);

  const badB64 = decodeAndVerifyUploadBytes('***not-base64***');
  assert.equal(badB64.ok, false);
  if (!badB64.ok) assert.equal(badB64.status, 400);

  const empty = decodeAndVerifyUploadBytes('');
  assert.equal(empty.ok, false);
});

test('Phase 1D: validateReviewPreviewInput & verifyPdfDocumentBytes parse real PDF and reject fake stubs or wrong pageCount', async () => {
  const valid = validateReviewPreviewInput({
    sourceSha256: SAMPLE_PDF_SHA.toUpperCase(),
    pageCount: 2,
    pdfBase64: SAMPLE_PDF_B64,
  });
  assert.equal(valid.ok, true);
  if (valid.ok) {
    assert.equal(valid.value.sourceSha256, SAMPLE_PDF_SHA);
    assert.equal(valid.value.pageCount, 2);
    const parsedOk = await verifyPdfDocumentBytes(valid.value.pdfBytes!, 2);
    assert.equal(parsedOk.ok, true);
    const parsedMismatch = await verifyPdfDocumentBytes(valid.value.pdfBytes!, 3);
    assert.equal(parsedMismatch.ok, false);
    if (!parsedMismatch.ok) assert.match(parsedMismatch.message, /实际解析页数/);
  }

  // Storage-ref mode for >10 MiB PDFs
  const storageRef = validateReviewPreviewInput({
    sourceSha256: SAMPLE_PDF_SHA,
    pageCount: 2,
    storagePath: 'procurement/p1/preview.pdf',
  });
  assert.equal(storageRef.ok, true);

  // Chunked staging session mode for >10 MiB PDFs
  const chunkRef = validateReviewPreviewInput({
    sourceSha256: SAMPLE_PDF_SHA,
    pageCount: 2,
    uploadSessionId: 'chk_preview_01',
    chunkCount: 2,
  });
  assert.equal(chunkRef.ok, true);

  const badChunkRef = validateReviewPreviewInput({
    sourceSha256: SAMPLE_PDF_SHA,
    pageCount: 2,
    uploadSessionId: '../escape',
    chunkCount: 2,
  });
  assert.equal(badChunkRef.ok, false);

  // Fake stub with %PDF- header + %%EOF but no real PDF structure MUST be rejected!
  const fakeStubBytes = Buffer.from('%PDF-1.4\n%fake\n%%EOF\n', 'utf8');
  const fakeStub = validateReviewPreviewInput({
    sourceSha256: SAMPLE_PDF_SHA,
    pageCount: 1,
    pdfBase64: fakeStubBytes.toString('base64'),
  });
  assert.equal(fakeStub.ok, false);
  const fakeParsed = await verifyPdfDocumentBytes(fakeStubBytes, 1);
  assert.equal(fakeParsed.ok, false);

  const notPdf = validateReviewPreviewInput({
    sourceSha256: SAMPLE_PDF_SHA,
    pageCount: 1,
    pdfBase64: Buffer.from('NOT A PDF FILE CONTENT AT ALL').toString('base64'),
  });
  assert.equal(notPdf.ok, false);
  if (!notPdf.ok) assert.match(notPdf.message, /%PDF-/);

  const zeroPages = validateReviewPreviewInput({
    sourceSha256: SAMPLE_PDF_SHA,
    pageCount: 0,
    pdfBase64: SAMPLE_PDF_B64,
  });
  assert.equal(zeroPages.ok, false);

  const badSha = validateReviewPreviewInput({
    sourceSha256: '12345',
    pageCount: 1,
    pdfBase64: SAMPLE_PDF_B64,
  });
  assert.equal(badSha.ok, false);
});

test('Phase 1D: validateRegisterDocumentInput normalizes and validates 64-hex contentSha256', () => {
  const projectId = '11111111-1111-4111-8111-111111111111';
  const good = validateRegisterDocumentInput({
    projectId,
    fileName: '报价单.pdf',
    contentSha256: SAMPLE_PDF_SHA.toUpperCase(),
  });
  assert.equal(good.ok, true);
  if (good.ok) assert.equal(good.value.contentSha256, SAMPLE_PDF_SHA);

  const bad = validateRegisterDocumentInput({
    projectId,
    fileName: '报价单.pdf',
    contentSha256: 'xyz-invalid-sha',
  });
  assert.equal(bad.ok, false);
  if (!bad.ok) assert.match(bad.message, /SHA-256/);
});
