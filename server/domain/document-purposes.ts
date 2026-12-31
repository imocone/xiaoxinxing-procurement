import { createHash } from 'node:crypto';
import {
  isDocumentPurpose,
  type DocumentPurpose,
  type RegisterDocumentRequest,
  type UpsertReviewPreviewRequest,
} from '@shared/api.interface';
import { isUuidString } from './uuid-validation';

const SHA256_RE = /^[a-f0-9]{64}$/;
const UPLOAD_SESSION_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
/** 内联 Base64 原始字节上限 10 MiB（Base64 约 13.3 MiB，严格落在 main.ts 15 MB JSON 上限内）；>10 MiB 文件请使用分片暂存或 storagePath 服务端对象回读核验 */
export const MAX_CONTROLLED_UPLOAD_BYTES = 10 * 1024 * 1024;
export const MAX_REVIEW_PREVIEW_PDF_BYTES = 10 * 1024 * 1024;
/** 通过对象存储回读或分片重组核验的大文件上限 100 MiB */
export const MAX_STORAGE_OBJECT_VERIFY_BYTES = 100 * 1024 * 1024;
export const MAX_UPLOAD_CHUNK_COUNT = 20;

export function isValidUploadSessionId(raw: unknown): raw is string {
  return typeof raw === 'string' && UPLOAD_SESSION_ID_RE.test(raw.trim());
}

export function computeBufferSha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export function isSha256Hex(raw: unknown): raw is string {
  return typeof raw === 'string' && SHA256_RE.test(raw.trim().toLowerCase());
}

/**
 * Filter a raw JSONB value into valid DocumentPurpose enum entries (read-side).
 * - Preserves existing order without deduplication or trimming.
 * - Rejects non-string entries (such as nested arrays `[['quote']]`) so read
 *   classification stays aligned with write-side & DB trigger checks.
 * - Never JSON.parse's stringified JSON so legacy malformed data cannot silently
 *   alter historical completeness metrics.
 */
export function filterDocumentPurposes(raw: unknown): DocumentPurpose[] {
  if (!Array.isArray(raw)) return [];
  const valid: DocumentPurpose[] = [];
  for (const item of raw) {
    if (typeof item === 'string' && isDocumentPurpose(item)) {
      valid.push(item);
    }
  }
  return valid;
}

/**
 * Parse a single document link's purpose list (read-side).
 * Falls back to `['other']` when raw is missing, non-array, or has no valid purposes.
 */
export function parseDocumentPurposes(raw: unknown): DocumentPurpose[] {
  const valid = filterDocumentPurposes(raw);
  return valid.length > 0 ? valid : ['other'];
}

/**
 * Parse an aggregated 2D JSONB array of document link purpose lists (e.g. `jsonb_agg(link_purposes_json)`).
 * Skips invalid or empty groups without synthesizing `['other']`.
 */
export function parseDocumentPurposeGroups(raw: unknown): DocumentPurpose[][] {
  if (!Array.isArray(raw)) return [];
  const out: DocumentPurpose[][] = [];
  for (const entry of raw) {
    const valid = filterDocumentPurposes(entry);
    if (valid.length > 0) out.push(valid);
  }
  return out;
}

/**
 * Strict write-side validator for `RegisterDocumentRequest.link.purposes`.
 * Requires a non-empty 1D array where EVERY entry is a valid DocumentPurpose string.
 * Returns `null` when invalid (callers MUST reject with 400, never fallback to `['other']`).
 */
export function validateDocumentPurposesWrite(raw: unknown): DocumentPurpose[] | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const out: DocumentPurpose[] = [];
  for (const item of raw) {
    if (typeof item !== 'string' || !isDocumentPurpose(item)) return null;
    out.push(item);
  }
  return out;
}

/**
 * Parse a raw JSONB array into trimmed non-empty strings (shared by item tags & supplier capabilities).
 */
export function parseTrimmedStringArray(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((x: unknown) => String(x).trim()).filter((s: string) => s.length > 0);
}

function parseOptionalString(
  raw: unknown,
  opts?: { trim?: boolean; lowercase?: boolean; emptyAsNull?: boolean },
): { ok: true; value: string | null } | { ok: false } {
  if (raw === undefined || raw === null) return { ok: true, value: null };
  if (typeof raw !== 'string') return { ok: false };
  let val = opts?.trim ? raw.trim() : raw;
  if (opts?.lowercase) val = val.toLowerCase();
  if (opts?.emptyAsNull && val.length === 0) return { ok: true, value: null };
  return { ok: true, value: val };
}

function parseOptionalUuid(
  raw: unknown,
): { ok: true; value: string | null } | { ok: false } {
  if (raw === undefined || raw === null || raw === '') return { ok: true, value: null };
  if (!isUuidString(raw)) return { ok: false };
  return { ok: true, value: raw };
}

export interface ValidatedRegisterDocumentInput {
  docScope: 'project' | 'supplier_qualification';
  projectId: string | null;
  supplierId: string | null;
  fileName: string;
  fileExt: string | null;
  fileSize: number | null;
  storageType: 'dataloom' | 'external_url' | 'local_ref';
  bucketId: string | null;
  storagePath: string | null;
  fileUrl: string | null;
  containsPrice: boolean;
  contentSha256: string | null;
  uploadRequestId: string | null;
  validUntil: string | null;
  notes: string | null;
  link: (NonNullable<RegisterDocumentRequest['link']> & { purposes: DocumentPurpose[] }) | null;
}

export type RegisterDocumentValidationResult =
  | { ok: true; value: ValidatedRegisterDocumentInput; message?: undefined }
  | { ok: false; value?: undefined; message: string };

/**
 * Pure runtime validator for `POST /api/documents` (`registerDocument`).
 * Validates all string fields before `.trim()`, all optional/required UUIDs without
 * truthy-falsy leaks (`false`/`0`), and strict 1D `link.purposes` enum arrays so
 * malformed payloads return deterministic HTTP 400 instead of 500 TypeError or PG 22P02.
 */
export function validateRegisterDocumentInput(dto: unknown): RegisterDocumentValidationResult {
  if (!dto || typeof dto !== 'object' || Array.isArray(dto)) {
    return { ok: false, message: '请提供有效的文件登记信息' };
  }
  const rec = dto as Record<string, unknown>;
  if (
    rec.docScope !== undefined &&
    rec.docScope !== null &&
    rec.docScope !== 'project' &&
    rec.docScope !== 'supplier_qualification'
  ) {
    return { ok: false, message: '文件归属范围枚举无效' };
  }
  const docScope: 'project' | 'supplier_qualification' =
    rec.docScope === 'supplier_qualification' ? 'supplier_qualification' : 'project';

  let validatedLink: ValidatedRegisterDocumentInput['link'] = null;
  if (rec.link !== undefined && rec.link !== null) {
    if (typeof rec.link !== 'object' || Array.isArray(rec.link)) {
      return { ok: false, message: '文件关联参数格式无效' };
    }
    const rawLink = rec.link as Record<string, unknown>;
    const validatedPurposes = validateDocumentPurposesWrite(rawLink.purposes);
    if (!validatedPurposes) {
      return { ok: false, message: '请提供有效的文件业务用途列表' };
    }
    const itemReqRevId = parseOptionalUuid(rawLink.itemRequirementRevisionId);
    const corrId = parseOptionalUuid(rawLink.correspondenceId);
    const propVerId = parseOptionalUuid(rawLink.proposalVersionId);
    const clarId = parseOptionalUuid(rawLink.clarificationId);
    const pkgId = parseOptionalUuid(rawLink.packageId);
    if (!itemReqRevId.ok || !corrId.ok || !propVerId.ok || !clarId.ok || !pkgId.ok) {
      return { ok: false, message: '文件关联业务标识格式无效' };
    }
    if (
      rawLink.projectOnly !== undefined &&
      rawLink.projectOnly !== null &&
      typeof rawLink.projectOnly !== 'boolean'
    ) {
      return { ok: false, message: '文件关联标记类型无效' };
    }
    validatedLink = {
      purposes: validatedPurposes,
      itemRequirementRevisionId: itemReqRevId.value,
      correspondenceId: corrId.value,
      proposalVersionId: propVerId.value,
      clarificationId: clarId.value,
      packageId: pkgId.value,
      projectOnly: typeof rawLink.projectOnly === 'boolean' ? rawLink.projectOnly : undefined,
    };
  }

  const projectIdRes = parseOptionalUuid(rec.projectId);
  const supplierIdRes = parseOptionalUuid(rec.supplierId);
  if (!projectIdRes.ok) return { ok: false, message: '所属项目标识格式无效' };
  if (!supplierIdRes.ok) return { ok: false, message: '关联供应商标识格式无效' };

  if (docScope === 'project') {
    if (!projectIdRes.value) return { ok: false, message: '项目文件必须指定所属项目' };
  } else {
    if (!supplierIdRes.value || projectIdRes.value || validatedLink) {
      return { ok: false, message: '企业资质只能绑定供应商' };
    }
  }

  if (typeof rec.fileName !== 'string' || !rec.fileName.trim()) {
    return { ok: false, message: '文件名不能为空' };
  }

  const fileExt = parseOptionalString(rec.fileExt, { trim: true, lowercase: true });
  const uploadRequestId = parseOptionalString(rec.uploadRequestId, { trim: true });
  const validUntil = parseOptionalString(rec.validUntil, { trim: true, emptyAsNull: true });
  const bucketId = parseOptionalString(rec.bucketId);
  const storagePath = parseOptionalString(rec.storagePath);
  const fileUrl = parseOptionalString(rec.fileUrl);
  const contentSha256 = parseOptionalString(rec.contentSha256, {
    trim: true,
    lowercase: true,
    emptyAsNull: true,
  });
  const notes = parseOptionalString(rec.notes);
  if (
    !fileExt.ok ||
    !uploadRequestId.ok ||
    !validUntil.ok ||
    !bucketId.ok ||
    !storagePath.ok ||
    !fileUrl.ok ||
    !contentSha256.ok ||
    !notes.ok
  ) {
    return { ok: false, message: '文件元信息字段类型无效' };
  }
  if (contentSha256.value !== null && !SHA256_RE.test(contentSha256.value)) {
    return { ok: false, message: '文件内容摘要必须是 64 位十六进制 SHA-256' };
  }

  let fileSize: number | null = null;
  if (rec.fileSize !== undefined && rec.fileSize !== null) {
    if (
      typeof rec.fileSize !== 'number' ||
      !Number.isSafeInteger(rec.fileSize) ||
      rec.fileSize < 0
    ) {
      return { ok: false, message: '文件大小格式无效' };
    }
    fileSize = rec.fileSize;
  }

  if (
    rec.storageType !== undefined &&
    rec.storageType !== null &&
    rec.storageType !== 'dataloom' &&
    rec.storageType !== 'external_url' &&
    rec.storageType !== 'local_ref'
  ) {
    return { ok: false, message: '文件存储类型枚举无效' };
  }
  const storageType: 'dataloom' | 'external_url' | 'local_ref' =
    rec.storageType === 'external_url' || rec.storageType === 'local_ref'
      ? rec.storageType
      : 'dataloom';

  if (
    rec.containsPrice !== undefined &&
    rec.containsPrice !== null &&
    typeof rec.containsPrice !== 'boolean'
  ) {
    return { ok: false, message: '含价标记类型无效' };
  }
  const hasQuotePurpose: boolean = Boolean(
    validatedLink?.purposes.includes('quote') || validatedLink?.proposalVersionId,
  );
  const isSupplierDoc: boolean =
    docScope === 'supplier_qualification' || supplierIdRes.value !== null;
  const containsPrice: boolean =
    hasQuotePurpose ||
    isSupplierDoc ||
    (typeof rec.containsPrice === 'boolean' ? rec.containsPrice : false);

  return {
    ok: true,
    value: {
      docScope,
      projectId: docScope === 'project' ? projectIdRes.value : null,
      supplierId: supplierIdRes.value,
      fileName: rec.fileName.trim(),
      fileExt: fileExt.value,
      fileSize,
      storageType,
      bucketId: bucketId.value,
      storagePath: storagePath.value,
      fileUrl: fileUrl.value,
      containsPrice,
      contentSha256: contentSha256.value,
      uploadRequestId: uploadRequestId.value,
      validUntil: validUntil.value,
      notes: notes.value,
      link: validatedLink,
    },
  };
}

export type ReviewPreviewValidationResult =
  | {
      ok: true;
      value: {
        sourceSha256: string;
        pageCount: number;
        pdfBase64?: string;
        pdfBytes?: Buffer;
        storagePath?: string;
        bucketId?: string;
        uploadSessionId?: string;
        chunkCount?: number;
      };
      message?: undefined;
    }
  | { ok: false; value?: undefined; message: string };

/** 同步结构核验：校验 %PDF- 头、%%EOF 结尾与页面/交叉引用结构 */
export function hasBasicPdfStructure(pdfBytes: Buffer): string | null {
  if (pdfBytes.length < 16 || pdfBytes.subarray(0, 5).toString('ascii') !== '%PDF-') {
    return '分页副本必须是有效的 PDF 文件（缺少 %PDF- 文件头）';
  }
  const latin1 = pdfBytes.toString('latin1');
  if (!latin1.includes('%%EOF')) {
    return '分页副本 PDF 结构不完整（缺少 %%EOF 尾标记）';
  }
  if (!/\/Type\s*\/Pages?\b/.test(latin1) && !latin1.includes('startxref')) {
    return '分页副本 PDF 缺少有效页面或交叉引用结构';
  }
  return null;
}

type PdfJsModule = {
  getDocument: (src: {
    data: Uint8Array;
    isEvalSupported?: boolean;
    disableFontFace?: boolean;
    verbosity?: number;
  }) => {
    promise: Promise<{ numPages: number; destroy: () => Promise<void> }>;
  };
};

let cachedPdfJs: Promise<PdfJsModule> | null = null;
async function loadPdfJs(): Promise<PdfJsModule> {
  if (!cachedPdfJs) {
    // 静态依赖锚点：确保云端 prune-smart.js (@vercel/nft) 保留 pdfjs-dist 整个包
    if (typeof require === 'function') {
      require.resolve('pdfjs-dist/package.json');
    }
    // 保留原生动态 import，防止 CommonJS 编译将 ESM-only 的 pdf.mjs 改写为 require()
    const dynamicImport = new Function('specifier', 'return import(specifier)') as (
      specifier: string,
    ) => Promise<PdfJsModule>;
    cachedPdfJs = dynamicImport('pdfjs-dist/legacy/build/pdf.mjs');
  }
  return cachedPdfJs;
}

/** 服务端真实解析 PDF 字节，核验可解析性与真实页数是否等于申报 pageCount */
export async function verifyPdfDocumentBytes(
  pdfBytes: Buffer,
  expectedPageCount: number,
): Promise<{ ok: true; actualPageCount: number } | { ok: false; message: string }> {
  const basicErr = hasBasicPdfStructure(pdfBytes);
  if (basicErr) return { ok: false, message: basicErr };
  try {
    const pdfjs = await loadPdfJs();
    const doc = await pdfjs.getDocument({
      data: new Uint8Array(pdfBytes),
      isEvalSupported: false,
      disableFontFace: true,
      verbosity: 0,
    }).promise;
    const actualPageCount = doc.numPages;
    await doc.destroy();
    if (!Number.isSafeInteger(actualPageCount) || actualPageCount <= 0) {
      return { ok: false, message: '分页副本 PDF 未包含可渲染页面' };
    }
    if (actualPageCount !== expectedPageCount) {
      return {
        ok: false,
        message: `分页副本申报页数（${expectedPageCount}）与 PDF 实际解析页数（${actualPageCount}）不一致`,
      };
    }
    return { ok: true, actualPageCount };
  } catch {
    return { ok: false, message: '分页副本 PDF 无法被服务端正常解析，请确认文件完整未损坏' };
  }
}

export function validateReviewPreviewInput(dto: unknown): ReviewPreviewValidationResult {
  if (!dto || typeof dto !== 'object' || Array.isArray(dto)) {
    return { ok: false, message: '请提供有效的分页副本上传参数' };
  }
  const rec = dto as Record<string, unknown>;
  if (!isSha256Hex(rec.sourceSha256)) {
    return { ok: false, message: '原件摘要 sourceSha256 必须是 64 位十六进制 SHA-256' };
  }
  if (
    typeof rec.pageCount !== 'number' ||
    !Number.isSafeInteger(rec.pageCount) ||
    rec.pageCount <= 0 ||
    rec.pageCount > 5000
  ) {
    return { ok: false, message: '分页副本页数 pageCount 必须是正整数' };
  }
  const hasBase64 = typeof rec.pdfBase64 === 'string' && rec.pdfBase64.trim().length > 0;
  const hasStoragePath = typeof rec.storagePath === 'string' && rec.storagePath.trim().length > 0;
  const hasChunkSession =
    typeof rec.uploadSessionId === 'string' && rec.uploadSessionId.trim().length > 0;
  if (!hasBase64 && !hasStoragePath && !hasChunkSession) {
    return {
      ok: false,
      message: '分页副本必须提供 pdfBase64、对象存储路径 storagePath 或分片会话 uploadSessionId',
    };
  }
  if (hasChunkSession && !hasBase64 && !hasStoragePath) {
    const cleanSession = (rec.uploadSessionId as string).trim();
    if (!isValidUploadSessionId(cleanSession)) {
      return { ok: false, message: '分片会话标识 uploadSessionId 格式无效（须为 8~64 位字母数字下划线短横线）' };
    }
    const chunkCount = rec.chunkCount;
    if (
      typeof chunkCount !== 'number' ||
      !Number.isSafeInteger(chunkCount) ||
      chunkCount < 1 ||
      chunkCount > MAX_UPLOAD_CHUNK_COUNT
    ) {
      return {
        ok: false,
        message: `分片总数 chunkCount 必须为 1~${MAX_UPLOAD_CHUNK_COUNT} 之间的正整数`,
      };
    }
    return {
      ok: true,
      value: {
        sourceSha256: rec.sourceSha256.trim().toLowerCase(),
        pageCount: rec.pageCount,
        uploadSessionId: cleanSession,
        chunkCount,
      },
    };
  }
  if (hasStoragePath && !hasBase64) {
    const storagePath = (rec.storagePath as string).trim();
    if (storagePath.length > 1000) {
      return { ok: false, message: '对象存储路径 storagePath 超出长度上限' };
    }
    const bucketId =
      typeof rec.bucketId === 'string' && rec.bucketId.trim().length > 0
        ? rec.bucketId.trim()
        : undefined;
    return {
      ok: true,
      value: {
        sourceSha256: rec.sourceSha256.trim().toLowerCase(),
        pageCount: rec.pageCount,
        storagePath,
        bucketId,
      },
    };
  }
  if (typeof rec.pdfBase64 !== 'string' || rec.pdfBase64.trim().length < 16) {
    return { ok: false, message: '分页副本 pdfBase64 内容不能为空' };
  }
  const cleaned = rec.pdfBase64.replace(/\s+/g, '');
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(cleaned) || cleaned.length % 4 !== 0) {
    return { ok: false, message: '分页副本 pdfBase64 编码格式无效' };
  }
  const pdfBytes = Buffer.from(cleaned, 'base64');
  if (pdfBytes.length > MAX_REVIEW_PREVIEW_PDF_BYTES) {
    return {
      ok: false,
      message: '内联分页副本 PDF 超过 10 MiB 上限，请先上传对象存储后改传 storagePath 核验',
    };
  }
  const structureErr = hasBasicPdfStructure(pdfBytes);
  if (structureErr) {
    return { ok: false, message: structureErr };
  }
  return {
    ok: true,
    value: {
      sourceSha256: rec.sourceSha256.trim().toLowerCase(),
      pageCount: rec.pageCount,
      pdfBase64: cleaned,
      pdfBytes,
    },
  };
}

export type UploadBytesVerificationResult =
  | { ok: true; bytes: Buffer; sha256: string; status?: undefined; message?: undefined }
  | { ok: false; bytes?: undefined; sha256?: undefined; status: 400 | 409; message: string };

export function decodeAndVerifyUploadBytes(
  contentBase64: unknown,
  expectedSha256?: unknown,
): UploadBytesVerificationResult {
  if (typeof contentBase64 !== 'string' || contentBase64.trim().length === 0) {
    return { ok: false, status: 400, message: '上传文件内容 contentBase64 不能为空' };
  }
  const cleaned = contentBase64.replace(/\s+/g, '');
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(cleaned) || cleaned.length % 4 !== 0) {
    return { ok: false, status: 400, message: '上传文件内容 Base64 编码格式无效' };
  }
  const bytes = Buffer.from(cleaned, 'base64');
  if (bytes.length === 0) {
    return { ok: false, status: 400, message: '上传文件内容不能为空字节' };
  }
  if (bytes.length > MAX_CONTROLLED_UPLOAD_BYTES) {
    return {
      ok: false,
      status: 400,
      message: '受控内联上传文件超过 10 MiB 上限（适配平台 15 MB 入口限制），大文件请先上传对象存储后传 storagePath 核验',
    };
  }
  const sha256 = computeBufferSha256(bytes);
  if (expectedSha256 !== undefined && expectedSha256 !== null && expectedSha256 !== '') {
    if (!isSha256Hex(expectedSha256)) {
      return { ok: false, status: 400, message: '预期摘要 expectedSha256 必须是 64 位十六进制 SHA-256' };
    }
    if (expectedSha256.trim().toLowerCase() !== sha256) {
      return {
        ok: false,
        status: 409,
        message: `文件内容真实 SHA-256（${sha256}）与申报摘要不一致，拒绝入库`,
      };
    }
  }
  return { ok: true, bytes, sha256 };
}
