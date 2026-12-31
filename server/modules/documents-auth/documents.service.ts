import {
  BadGatewayException,
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import {
  DRIZZLE_DATABASE,
  FileService,
  type PostgresJsDatabase,
} from '@lark-apaas/fullstack-nestjs-core';
import { and, desc, eq, sql } from 'drizzle-orm';
import { documentLinks, documents } from '@server/database/schema';
import type { RequestActor } from '@server/common/utils/actor.util';
import { mapPgCommandError, toIsoString } from '@server/common/utils/actor.util';
import {
  isDocumentScope,
  type DocumentDto,
  type DocumentLinkDto,
  type RegisterDocumentRequest,
  type StageDocumentChunkRequest,
  type StageDocumentChunkResponse,
  type UploadDocumentRequest,
  type UpsertReviewPreviewRequest,
} from '@shared/api.interface';
import {
  computeBufferSha256,
  decodeAndVerifyUploadBytes,
  isSha256Hex,
  isValidUploadSessionId,
  MAX_STORAGE_OBJECT_VERIFY_BYTES,
  MAX_UPLOAD_CHUNK_COUNT,
  parseDocumentPurposes,
  validateRegisterDocumentInput,
  validateReviewPreviewInput,
  verifyPdfDocumentBytes,
} from '@server/domain/document-purposes';
import { AccessGuardService, type RawResolvedAccess } from './access-guard.service';

const resolveDocumentFileUrl = (
  id: string,
  storageType: 'dataloom' | 'external_url' | 'local_ref',
  storagePath: string | null,
  explicitFileUrl: string | null,
): string | null => {
  const cleanExplicit = explicitFileUrl?.trim() || null;
  if (cleanExplicit) return cleanExplicit;
  if (storageType === 'dataloom' && storagePath?.trim() && id) {
    return `/api/documents/${encodeURIComponent(id)}/content`;
  }
  return null;
};

const inferContentType = (fileExt: string | null, fileName: string): { contentType: string; inline: boolean } => {
  const ext = (fileExt || fileName.split('.').pop() || '').trim().toLowerCase();
  switch (ext) {
    case 'pdf':
      return { contentType: 'application/pdf', inline: true };
    case 'png':
      return { contentType: 'image/png', inline: true };
    case 'jpg':
    case 'jpeg':
      return { contentType: 'image/jpeg', inline: true };
    case 'webp':
      return { contentType: 'image/webp', inline: true };
    case 'gif':
      return { contentType: 'image/gif', inline: true };
    case 'xlsx':
      return {
        contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        inline: false,
      };
    case 'xls':
      return { contentType: 'application/vnd.ms-excel', inline: false };
    case 'docx':
      return {
        contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        inline: false,
      };
    case 'doc':
      return { contentType: 'application/msword', inline: false };
    default:
      return { contentType: 'application/octet-stream', inline: false };
  }
};

const mapRawLink = (lk: Record<string, unknown>): DocumentLinkDto => ({
  id: String(lk.id ?? ''),
  documentId: String(lk.documentId ?? ''),
  purposes: parseDocumentPurposes(lk.purposes),
  itemRequirementRevisionId: lk.itemRequirementRevisionId
    ? String(lk.itemRequirementRevisionId)
    : null,
  correspondenceId: lk.correspondenceId ? String(lk.correspondenceId) : null,
  proposalVersionId: lk.proposalVersionId ? String(lk.proposalVersionId) : null,
  clarificationId: lk.clarificationId ? String(lk.clarificationId) : null,
  packageId: lk.packageId ? String(lk.packageId) : null,
  projectOnly: Boolean(lk.projectOnly),
});

const mapRawDocument = (r: Record<string, unknown>, links: DocumentLinkDto[]): DocumentDto => {
  const id = String(r.id ?? '');
  const scopeStr: string = String(r.docScope ?? 'project');
  const storageStr: string = String(r.storageType ?? 'dataloom');
  const storageType: 'dataloom' | 'external_url' | 'local_ref' =
    storageStr === 'external_url' || storageStr === 'local_ref' ? storageStr : 'dataloom';
  const storagePath = r.storagePath ? String(r.storagePath) : null;
  const rawFileUrl = r.fileUrl ? String(r.fileUrl) : null;
  return {
    id,
    projectId: r.projectId ? String(r.projectId) : null,
    docScope: isDocumentScope(scopeStr) ? scopeStr : 'project',
    validUntil: r.validUntil ? String(r.validUntil) : null,
    supplierId: r.supplierId ? String(r.supplierId) : null,
    fileName: String(r.fileName ?? ''),
    fileExt: r.fileExt ? String(r.fileExt) : null,
    fileSize: r.fileSize !== null && r.fileSize !== undefined ? Number(r.fileSize) : null,
    storageType,
    bucketId: r.bucketId ? String(r.bucketId) : null,
    storagePath,
    fileUrl: resolveDocumentFileUrl(id, storageType, storagePath, rawFileUrl),
    containsPrice: Boolean(r.containsPrice),
    contentSha256: r.contentSha256 ? String(r.contentSha256) : null,
    uploadedBy: String(r.uploadedBy ?? ''),
    uploadedByName: String(r.uploadedByName ?? ''),
    notes: r.notes ? String(r.notes) : null,
    createdAt: toIsoString(r.createdAt as string | Date | null),
    links,
  };
};

const DOC_BYTE_CACHE_MAX_TOTAL = 48 * 1024 * 1024;
const DOC_BYTE_CACHE_MAX_ENTRY = 16 * 1024 * 1024;

@Injectable()
export class DocumentsService {
  // 仅缓存具名内容哈希（content_sha256）的不可变原件字节；每次读取仍先回源 PG 校验最新权限与删除状态
  private readonly docByteCache = new Map<string, Buffer>();
  private docByteCacheSize = 0;

  constructor(
    @Inject(DRIZZLE_DATABASE) private readonly db: PostgresJsDatabase,
    private readonly accessGuard: AccessGuardService,
    @Optional() private readonly fileService?: FileService,
  ) {}

  private evictDocByteCacheByDocId(documentId: string): void {
    const prefix = `${documentId}:`;
    for (const [k, buf] of this.docByteCache) {
      if (k.startsWith(prefix)) {
        this.docByteCache.delete(k);
        this.docByteCacheSize -= buf.length;
      }
    }
  }

  async listByProject(projectId: string, actor: RequestActor): Promise<DocumentDto[]> {
    const res = await this.db.execute(
      sql`SELECT v2_qry_project_documents(${projectId}::uuid, ${actor.userId}) AS result,
          ARRAY(SELECT rp.document_id FROM review_previews rp
            JOIN documents d ON d.project_id=rp.project_id AND d.id=rp.document_id
            WHERE rp.project_id=${projectId}::uuid
              AND (d.content_sha256 IS NULL OR d.content_sha256=rp.source_sha256)) AS previews`,
    );
    const firstRow = (res as unknown as Array<{ result: Record<string, unknown>; previews: string[] }>)[0];
    const bundle = firstRow?.result;
    if (!bundle || bundle.notFound) {
      throw new NotFoundException('项目不存在');
    }
    const access = this.accessGuard.assertResolvedAccess(bundle.access as RawResolvedAccess);

    const rawDocs = Array.isArray(bundle.documents)
      ? (bundle.documents as Array<Record<string, unknown>>)
      : [];
    const rawLinks = Array.isArray(bundle.links)
      ? (bundle.links as Array<Record<string, unknown>>)
      : [];

    const linksByDocId: Map<string, DocumentLinkDto[]> = new Map<string, DocumentLinkDto[]>();
    for (const lk of rawLinks) {
      const mapped = mapRawLink(lk);
      const list = linksByDocId.get(mapped.documentId) ?? [];
      list.push(mapped);
      linksByDocId.set(mapped.documentId, list);
    }

    const previews = new Set(Array.isArray(firstRow.previews) ? firstRow.previews : []);
    return rawDocs
      .filter((d) => access.canViewPrice || (d.containsPrice === false && !d.supplierId))
      .map((d) => {
        const doc = mapRawDocument(
          access.canViewPrice ? d : { ...d, notes: null },
          linksByDocId.get(String(d.id ?? '')) ?? [],
        );
        return previews.has(doc.id) ? { ...doc, hasPagePreview: true } : doc;
      });
  }

  async listSupplierQualifications(supplierId: string, actor: RequestActor): Promise<DocumentDto[]> {
    const { maintain, member, canViewSupplierDocs } =
      await this.accessGuard.getSupplierDocumentAccess(actor);
    if (!member) {
      throw new ForbiddenException('无企业供应商档案权限');
    }
    if (!canViewSupplierDocs) {
      return [];
    }
    const rows = await this.db
      .select()
      .from(documents)
      .where(and(eq(documents.supplierId, supplierId), eq(documents.docScope, 'supplier_qualification')))
      .orderBy(desc(documents.createdAt));

    return rows.map(
      (r: typeof documents.$inferSelect): DocumentDto => {
        const storageType: 'dataloom' | 'external_url' | 'local_ref' =
          r.storageType === 'external_url' || r.storageType === 'local_ref'
            ? r.storageType
            : 'dataloom';
        return {
          id: r.id,
          projectId: r.projectId,
          docScope: 'supplier_qualification',
          validUntil: r.validUntil,
          supplierId: r.supplierId,
          fileName: r.fileName,
          fileExt: r.fileExt,
          fileSize: r.fileSize,
          storageType,
          bucketId: r.bucketId,
          storagePath: r.storagePath,
          fileUrl: resolveDocumentFileUrl(r.id, storageType, r.storagePath, r.fileUrl),
          containsPrice: r.containsPrice,
          contentSha256: r.contentSha256,
          uploadedBy: r.uploadedBy,
          uploadedByName: r.uploadedByName,
          notes: maintain ? r.notes : null,
          createdAt: toIsoString(r.createdAt),
          links: [],
        };
      },
    );
  }

  async getDocumentDetail(documentId: string, actor: RequestActor): Promise<DocumentDto> {
    const rows = await this.db.select().from(documents).where(eq(documents.id, documentId));
    if (rows.length === 0) {
      throw new NotFoundException('原件记录不存在');
    }
    const r = rows[0];
    let showNotes: boolean;
    if (r.projectId) {
      const access = await this.accessGuard.assertProjectAccess(r.projectId, actor, {
        requirePrice: r.containsPrice || Boolean(r.supplierId),
      });
      showNotes = access.canViewPrice;
    } else {
      const { maintain, canViewSupplierDocs } =
        await this.accessGuard.getSupplierDocumentAccess(actor);
      if (!canViewSupplierDocs) {
        throw new ForbiddenException('当前账号无权查看供应商文件');
      }
      showNotes = maintain;
    }

    const linkRows = await this.db
      .select()
      .from(documentLinks)
      .where(eq(documentLinks.documentId, r.id));

    const storageType: 'dataloom' | 'external_url' | 'local_ref' =
      r.storageType === 'external_url' || r.storageType === 'local_ref'
        ? r.storageType
        : 'dataloom';

    return {
      id: r.id,
      projectId: r.projectId,
      docScope: isDocumentScope(r.docScope) ? r.docScope : 'project',
      validUntil: r.validUntil,
      supplierId: r.supplierId,
      fileName: r.fileName,
      fileExt: r.fileExt,
      fileSize: r.fileSize,
      storageType,
      bucketId: r.bucketId,
      storagePath: r.storagePath,
      fileUrl: resolveDocumentFileUrl(r.id, storageType, r.storagePath, r.fileUrl),
      containsPrice: r.containsPrice,
      contentSha256: r.contentSha256,
      uploadedBy: r.uploadedBy,
      uploadedByName: r.uploadedByName,
      notes: showNotes ? r.notes : null,
      createdAt: toIsoString(r.createdAt),
      links: linkRows.map((lk: typeof documentLinks.$inferSelect) => ({
        id: lk.id,
        documentId: lk.documentId,
        purposes: parseDocumentPurposes(lk.linkPurposesJson),
        itemRequirementRevisionId: lk.itemRequirementRevisionId,
        correspondenceId: lk.correspondenceId,
        proposalVersionId: lk.proposalVersionId,
        clarificationId: lk.clarificationId,
        packageId: lk.packageId,
        projectOnly: lk.projectOnly,
      })),
    };
  }

  /** 受控鉴权流式回读原件字节（1 SQL 实时鉴权 + RFC 9111 ETag 条件 304 + 不可变 SHA-256 本机字节缓存） */
  async downloadDocumentContent(
    documentId: string,
    actor: RequestActor,
    ifNoneMatch?: string,
  ): Promise<
    | { notModified: true; etag: string; fileName: string; contentType: string; inline: boolean }
    | {
        notModified: false;
        bytes: Buffer;
        etag: string | null;
        fileName: string;
        contentType: string;
        inline: boolean;
      }
  > {
    const res = await this.db.execute(sql`
      SELECT
        d.id,
        d.project_id AS "projectId",
        d.supplier_id AS "supplierId",
        d.file_name AS "fileName",
        d.file_ext AS "fileExt",
        d.storage_type AS "storageType",
        d.bucket_id AS "bucketId",
        d.storage_path AS "storagePath",
        d.contains_price AS "containsPrice",
        d.content_sha256 AS "contentSha256",
        CASE
          WHEN d.project_id IS NOT NULL THEN v2_resolve_project_access(d.project_id, ${actor.userId})
          ELSE NULL
        END AS "projectAccess"
      FROM documents d
      WHERE d.id = ${documentId}::uuid
      LIMIT 1
    `);
    const rows = res as unknown as Array<{
      id: string;
      projectId: string | null;
      supplierId: string | null;
      fileName: string;
      fileExt: string | null;
      storageType: string;
      bucketId: string | null;
      storagePath: string | null;
      containsPrice: boolean;
      contentSha256: string | null;
      projectAccess: RawResolvedAccess | null;
    }>;
    if (rows.length === 0) {
      throw new NotFoundException('原件记录不存在');
    }
    const r = rows[0];
    if (r.projectId) {
      this.accessGuard.assertResolvedAccess(r.projectAccess, {
        requirePrice: r.containsPrice || Boolean(r.supplierId),
      });
    } else {
      const { canViewSupplierDocs } = await this.accessGuard.getSupplierDocumentAccess(actor);
      if (!canViewSupplierDocs) {
        throw new ForbiddenException('当前账号无权查看供应商文件');
      }
    }
    if (r.storageType !== 'dataloom' || !r.storagePath?.trim()) {
      throw new BadRequestException('该原件未保存在站内对象存储中，无法通过站内接口读取');
    }
    const { contentType, inline } = inferContentType(r.fileExt, r.fileName);
    const sha = r.contentSha256?.trim() || '';
    const etag = sha ? `"${sha}"` : null;
    if (etag && ifNoneMatch) {
      const normalized = ifNoneMatch.split(',').map((t) => t.trim().replace(/^W\//, ''));
      if (normalized.includes(etag) || normalized.includes('*')) {
        return { notModified: true, etag, fileName: r.fileName, contentType, inline };
      }
    }
    const cacheKey = sha ? `${r.id}:${r.bucketId ?? ''}:${r.storagePath}:${sha}` : null;
    if (cacheKey) {
      const hit = this.docByteCache.get(cacheKey);
      if (hit) {
        this.docByteCache.delete(cacheKey);
        this.docByteCache.set(cacheKey, hit);
        return { notModified: false as const, bytes: hit, etag, fileName: r.fileName, contentType, inline };
      }
    }
    const downloaded = await this.downloadVerifiedStorageBytes(r.bucketId, r.storagePath);
    if (cacheKey && downloaded.bytes.length <= DOC_BYTE_CACHE_MAX_ENTRY) {
      this.evictDocByteCacheByDocId(r.id);
      for (const [k, buf] of this.docByteCache) {
        if (this.docByteCacheSize + downloaded.bytes.length <= DOC_BYTE_CACHE_MAX_TOTAL) break;
        this.docByteCache.delete(k);
        this.docByteCacheSize -= buf.length;
      }
      this.docByteCache.set(cacheKey, downloaded.bytes);
      this.docByteCacheSize += downloaded.bytes.length;
    }
    return {
      notModified: false as const,
      bytes: downloaded.bytes,
      etag,
      fileName: r.fileName,
      contentType,
      inline,
    };
  }

  private buildStageChunkPath(
    projectId: string,
    actorUserId: string,
    uploadSessionId: string,
    chunkIndex: number,
  ): string {
    const safeActor = actorUserId.replace(/[^A-Za-z0-9_-]/g, '_') || 'user';
    const part = String(chunkIndex).padStart(4, '0');
    return `_staging/${projectId}/${safeActor}/${uploadSessionId}/part_${part}`;
  }

  /** 分片暂存大文件分块（每片 <=10 MiB，存入调用人隔离的对象存储暂存区，支持多实例无状态部署） */
  async stageDocumentChunk(
    dto: StageDocumentChunkRequest,
    actor: RequestActor,
  ): Promise<StageDocumentChunkResponse> {
    if (!dto || typeof dto !== 'object' || Array.isArray(dto)) {
      throw new BadRequestException('请提供有效的分片上传参数');
    }
    if (!dto.projectId || typeof dto.projectId !== 'string') {
      throw new BadRequestException('分片上传必须指定所属项目 projectId');
    }
    await this.accessGuard.assertProjectAccess(dto.projectId, actor, {
      requireWrite: true,
      requirePrice: dto.containsPrice !== false,
    });
    if (!isValidUploadSessionId(dto.uploadSessionId)) {
      throw new BadRequestException('分片会话标识 uploadSessionId 格式无效（须为 8~64 位字母数字下划线短横线）');
    }
    const totalChunks = dto.totalChunks;
    const chunkIndex = dto.chunkIndex;
    if (
      !Number.isSafeInteger(totalChunks) ||
      totalChunks < 1 ||
      totalChunks > MAX_UPLOAD_CHUNK_COUNT
    ) {
      throw new BadRequestException(`分片总数 totalChunks 必须在 1~${MAX_UPLOAD_CHUNK_COUNT} 之间`);
    }
    if (!Number.isSafeInteger(chunkIndex) || chunkIndex < 0 || chunkIndex >= totalChunks) {
      throw new BadRequestException(`分片序号 chunkIndex 必须在 0~${totalChunks - 1} 之间`);
    }
    if (!this.fileService) {
      throw new ServiceUnavailableException('对象存储服务未配置，分片暂存已 fail-closed 中止');
    }
    const decoded = decodeAndVerifyUploadBytes(dto.contentBase64, dto.expectedSha256);
    if (decoded.ok === false) {
      if (decoded.status === 409) throw new ConflictException(decoded.message);
      throw new BadRequestException(decoded.message);
    }
    const cleanSession = dto.uploadSessionId.trim();
    const objectPath = this.buildStageChunkPath(dto.projectId, actor.userId, cleanSession, chunkIndex);
    let uploaded: unknown;
    try {
      uploaded = await this.fileService.upload(decoded.bytes, {
        filePath: objectPath,
        upsert: true,
      });
    } catch {
      throw new BadGatewayException('对象存储分片写入失败，请重试当前分片');
    }
    const meta = uploaded && typeof uploaded === 'object' && !Array.isArray(uploaded)
      ? (uploaded as Record<string, unknown>)
      : null;
    const rawReturnedPath = typeof meta?.filePath === 'string' ? meta.filePath.trim() : '';
    if (!rawReturnedPath) {
      throw new BadGatewayException('对象存储分片回执缺少有效 filePath');
    }
    const returnedPath = this.assertControlledStoragePath(rawReturnedPath);
    return {
      uploadSessionId: cleanSession,
      chunkIndex,
      totalChunks,
      chunkSha256: decoded.sha256,
      chunkSize: decoded.bytes.length,
      storagePath: returnedPath,
    };
  }

  private async assembleStagedChunks(
    projectId: string,
    actor: RequestActor,
    uploadSessionId: string,
    chunkCount: number,
    expectedSha256?: string | null,
  ): Promise<{ bytes: Buffer; sha256: string; cleanupPaths: string[] }> {
    if (!isValidUploadSessionId(uploadSessionId)) {
      throw new BadRequestException('分片会话标识 uploadSessionId 格式无效');
    }
    if (!Number.isSafeInteger(chunkCount) || chunkCount < 1 || chunkCount > MAX_UPLOAD_CHUNK_COUNT) {
      throw new BadRequestException(`分片总数 chunkCount 必须在 1~${MAX_UPLOAD_CHUNK_COUNT} 之间`);
    }
    const cleanSession = uploadSessionId.trim();
    const parts: Buffer[] = [];
    const cleanupPaths: string[] = [];
    let totalSize = 0;
    for (let i = 0; i < chunkCount; i += 1) {
      const partPath = this.buildStageChunkPath(projectId, actor.userId, cleanSession, i);
      const chunk = await this.downloadVerifiedStorageBytes(null, partPath);
      totalSize += chunk.bytes.length;
      if (totalSize > MAX_STORAGE_OBJECT_VERIFY_BYTES) {
        throw new BadRequestException('分片合并后的原件大小超过 100 MiB 上限');
      }
      parts.push(chunk.bytes);
      cleanupPaths.push(chunk.filePath);
    }
    const bytes = Buffer.concat(parts, totalSize);
    const sha256 = computeBufferSha256(bytes);
    if (expectedSha256 !== undefined && expectedSha256 !== null && expectedSha256 !== '') {
      if (!isSha256Hex(expectedSha256)) {
        throw new BadRequestException('预期摘要 expectedSha256 必须是 64 位十六进制 SHA-256');
      }
      if (expectedSha256.trim().toLowerCase() !== sha256) {
        throw new ConflictException(
          `分片合并原件真实 SHA-256（${sha256}）与申报摘要不一致，拒绝入库`,
        );
      }
    }
    return { bytes, sha256, cleanupPaths };
  }

  private async cleanupStagedChunks(paths: string[]): Promise<void> {
    if (!this.fileService || paths.length === 0) return;
    try {
      await this.fileService.remove(paths);
    } catch {
      // 暂存分片清理失败不影响已落库正式原件
    }
  }

  private assertControlledStoragePath(storagePath: string): string {
    const clean = storagePath.trim();
    if (
      !clean ||
      clean.startsWith('/') ||
      clean.includes('\\') ||
      clean.split('/').some((seg) => seg === '..' || seg === '.')
    ) {
      throw new BadRequestException('对象存储路径 storagePath 非法，不允许绝对路径或目录穿越');
    }
    return clean;
  }

  /**
   * 校验外部传入的 storagePath 归属权（防跨项目 IDOR 读取与 _staging 分片越权）：
   * 1. 绝不允许外部直接登记或回读 _staging/ 暂存路径；
   * 2. 若路径以 procurement/ 开头，第二段必须严格等于目标 projectId（项目文件）或 supplierId（资质文件）；
   * 3. 通过 SECURITY DEFINER 函数核实该路径未被其他项目或对当前人不可见的含价文件占用。
   */
  private async assertStoragePathClaimable(
    storagePath: string,
    target: {
      docScope: 'project' | 'supplier_qualification';
      projectId?: string | null;
      supplierId?: string | null;
      containsPrice: boolean;
    },
    actor: RequestActor,
  ): Promise<string> {
    const clean = this.assertControlledStoragePath(storagePath);
    const segments = clean.split('/');
    const firstSeg = segments[0] ?? '';
    if (firstSeg === '_staging') {
      throw new ForbiddenException('不允许直接引用系统暂存区对象路径');
    }
    if (firstSeg === 'procurement') {
      const ownerSeg = segments[1] ?? '';
      const expectedOwner =
        target.docScope === 'project' ? (target.projectId ?? '') : (target.supplierId ?? '');
      if (!ownerSeg || !expectedOwner || ownerSeg !== expectedOwner) {
        throw new ForbiddenException('不允许跨项目或越权引用其他归属目录的对象存储路径');
      }
    }
    const res = await this.db.execute(
      sql`SELECT v2_check_storage_path_claimable(
        ${clean},
        ${target.docScope},
        ${target.projectId ?? null}::uuid,
        ${target.supplierId ?? null}::uuid,
        ${target.containsPrice},
        ${actor.userId}
      ) AS claimable`,
    );
    const ok = (res as unknown as Array<{ claimable?: boolean }>)[0]?.claimable === true;
    if (!ok) {
      throw new ForbiddenException('该对象存储路径已归属其他项目或受价格保密隔离，禁止越权引用');
    }
    return clean;
  }

  private async downloadVerifiedStorageBytes(
    bucketId: string | null | undefined,
    storagePath: string,
    expectedSha256?: string | null,
  ): Promise<{ bytes: Buffer; sha256: string; bucketId: string; filePath: string }> {
    if (!this.fileService) {
      throw new ServiceUnavailableException('对象存储服务未配置，无法回读并核验存储原件');
    }
    const cleanPath = this.assertControlledStoragePath(storagePath);
    const cleanRequestedBucket = bucketId?.trim() || null;
    let bytes: Buffer;
    let resolvedBucket: string | null = cleanRequestedBucket;
    let resolvedPath: string = cleanPath;
    try {
      const scoped = cleanRequestedBucket
        ? this.fileService.from(cleanRequestedBucket)
        : this.fileService;
      const downloaded = await scoped.download(cleanPath);
      const rawContent = (downloaded as { content?: unknown })?.content;
      const meta = downloaded?.metadata ?? null;
      if (Buffer.isBuffer(rawContent)) {
        bytes = rawContent;
      } else if (rawContent instanceof Uint8Array) {
        bytes = Buffer.from(rawContent);
      } else if (
        rawContent &&
        typeof (rawContent as { arrayBuffer?: () => Promise<ArrayBuffer> }).arrayBuffer ===
          'function'
      ) {
        bytes = Buffer.from(
          await (rawContent as { arrayBuffer: () => Promise<ArrayBuffer> }).arrayBuffer(),
        );
      } else {
        throw new Error('empty storage payload');
      }
      if (meta && typeof meta === 'object') {
        const metaBucket = typeof meta.bucketID === 'string' ? meta.bucketID.trim() : '';
        const metaPath = typeof meta.filePath === 'string' ? meta.filePath.trim() : '';
        if (cleanRequestedBucket && metaBucket && metaBucket !== cleanRequestedBucket) {
          throw new ConflictException(
            `对象存储回读返回的 bucketID（${metaBucket}）与指定桶（${cleanRequestedBucket}）不一致`,
          );
        }
        if (metaPath && metaPath !== cleanPath) {
          throw new ConflictException(
            `对象存储回读返回的 filePath（${metaPath}）与指定路径（${cleanPath}）不一致`,
          );
        }
        if (metaBucket) resolvedBucket = metaBucket;
        if (metaPath) resolvedPath = metaPath;
      }
      if (!resolvedBucket && typeof this.fileService.getDefaultBucket === 'function') {
        try {
          const def = await this.fileService.getDefaultBucket();
          resolvedBucket = typeof def === 'string' && def.trim() ? def.trim() : null;
        } catch {
          resolvedBucket = null;
        }
      }
    } catch (err: unknown) {
      if (
        err instanceof ServiceUnavailableException ||
        err instanceof BadRequestException ||
        err instanceof ConflictException
      ) {
        throw err;
      }
      throw new BadGatewayException(
        '无法从对象存储读取指定原件路径，请确认原件已成功上传且路径有效',
      );
    }
    if (!resolvedBucket) {
      throw new BadGatewayException('无法解析对象存储 bucketID，已中止原件回读核验');
    }
    if (bytes.length === 0) {
      throw new BadRequestException('对象存储中的原件为空字节，拒绝登记');
    }
    if (bytes.length > MAX_STORAGE_OBJECT_VERIFY_BYTES) {
      throw new BadRequestException('对象存储原件超过 100 MiB 核验上限');
    }
    const sha256 = computeBufferSha256(bytes);
    if (expectedSha256 !== undefined && expectedSha256 !== null && expectedSha256 !== '') {
      if (!isSha256Hex(expectedSha256)) {
        throw new BadRequestException('预期摘要 expectedSha256 必须是 64 位十六进制 SHA-256');
      }
      if (expectedSha256.trim().toLowerCase() !== sha256) {
        throw new ConflictException(
          `对象存储原件真实 SHA-256（${sha256}）与申报摘要不一致，拒绝入库`,
        );
      }
    }
    return { bytes, sha256, bucketId: resolvedBucket, filePath: resolvedPath };
  }

  /** 原子登记文件 + 业务关联（禁止未验证原件摘要直接入库；含对象存储路径时由服务端下载核验真实 SHA-256） */
  async registerDocument(
    dto: RegisterDocumentRequest,
    actor: RequestActor,
    internalOpts?: { _shaVerifiedByServer?: boolean },
  ): Promise<DocumentDto> {
    const validated = validateRegisterDocumentInput(dto);
    if (!validated.ok) {
      throw new BadRequestException(validated.message);
    }
    let clean = validated.value;

    if (clean.docScope === 'project') {
      await this.accessGuard.assertProjectAccess(clean.projectId!, actor, {
        requireWrite: true,
        requirePrice: clean.containsPrice,
      });
    } else {
      await this.accessGuard.assertSupplierAccess(actor, true);
    }

    let shaVerifiedByServer = Boolean(internalOpts?._shaVerifiedByServer);
    if (!shaVerifiedByServer && clean.storageType === 'dataloom' && clean.storagePath) {
      const verifiedPath = await this.assertStoragePathClaimable(
        clean.storagePath,
        {
          docScope: clean.docScope,
          projectId: clean.projectId,
          supplierId: clean.supplierId,
          containsPrice: clean.containsPrice,
        },
        actor,
      );
      clean = { ...clean, storagePath: verifiedPath };
    }
    if (clean.contentSha256 && !shaVerifiedByServer) {
      if (clean.storageType !== 'dataloom' || !clean.storagePath) {
        throw new BadRequestException(
          '普通元信息登记不可直接申报已验证原件摘要，请使用受控上传接口 POST /api/documents/upload 或提供对象存储 storagePath 由服务端回读核验',
        );
      }
      const verified = await this.downloadVerifiedStorageBytes(
        clean.bucketId,
        clean.storagePath,
        clean.contentSha256,
      );
      clean = {
        ...clean,
        bucketId: verified.bucketId,
        storagePath: verified.filePath,
        fileSize: verified.bytes.length,
        contentSha256: verified.sha256,
      };
      shaVerifiedByServer = true;
    }

    const payload = {
      ...clean,
      _shaVerifiedByServer: shaVerifiedByServer,
      uploadedBy: actor.userId,
      uploadedByName: actor.userName,
    };

    try {
      const res = await this.db.execute(
        sql`SELECT v2_cmd_register_document(${JSON.stringify(payload)}::jsonb) AS result`,
      );
      const firstRow = (res as unknown as Array<{ result: Record<string, unknown> }>)[0];
      const out = firstRow?.result;
      if (!out || !out.id) {
        throw new BadRequestException('文件登记命令未返回有效回执');
      }
      const rawLinks = Array.isArray(out.links)
        ? (out.links as Array<Record<string, unknown>>)
        : [];
      return mapRawDocument(out, rawLinks.map(mapRawLink));
    } catch (err: unknown) {
      mapPgCommandError(err);
    }
  }

  /**
   * 受控服务端上传并登记原件（P0-04 + P1-07 强保证）：
   * - 模式 A（内联 <=10 MiB）：服务端解码真实字节、计算 SHA-256、上传对象存储（失败立即 fail-closed，绝不降级为无文件元数据记录）；
   * - 模式 B（分片 >10 MiB）：提供 uploadSessionId + chunkCount，服务端从调用人隔离暂存区合并全部字节、核验整文件 SHA-256、写入正式对象并清理暂存分片；
   * - 模式 C（已有对象 >10 MiB）：提供对象存储 storagePath（+ 可选 bucketId），服务端真实下载回读字节并计算 SHA-256 后绑定登记。
   */
  async uploadAndRegisterDocument(
    dto: UploadDocumentRequest,
    actor: RequestActor,
  ): Promise<DocumentDto> {
    if (!dto || typeof dto !== 'object' || Array.isArray(dto)) {
      throw new BadRequestException('请提供有效的文件上传参数');
    }
    const hasInline = typeof dto.contentBase64 === 'string' && dto.contentBase64.trim().length > 0;
    const hasChunkSession =
      typeof dto.uploadSessionId === 'string' && dto.uploadSessionId.trim().length > 0;
    const hasStorageRef = typeof dto.storagePath === 'string' && dto.storagePath.trim().length > 0;
    if (!hasInline && !hasChunkSession && !hasStorageRef) {
      throw new BadRequestException(
        '受控原件上传必须提供 contentBase64（<=10 MiB）、分片会话 uploadSessionId+chunkCount 或对象存储路径 storagePath',
      );
    }

    const docScope = dto.docScope === 'supplier_qualification' ? 'supplier_qualification' : 'project';
    const hasSupplier = typeof dto.supplierId === 'string' && dto.supplierId.trim().length > 0;
    const defaultContainsPrice =
      docScope === 'supplier_qualification' || hasSupplier
        ? true
        : dto.containsPrice !== undefined
          ? dto.containsPrice
          : true;

    const preCheckDto: RegisterDocumentRequest = {
      projectId: dto.projectId,
      docScope,
      validUntil: dto.validUntil,
      supplierId: dto.supplierId,
      fileName: dto.fileName,
      fileExt: dto.fileExt,
      storageType: 'dataloom',
      containsPrice: defaultContainsPrice,
      uploadRequestId: dto.uploadRequestId,
      notes: dto.notes,
      link: dto.link,
    };
    const preValidated = validateRegisterDocumentInput(preCheckDto);
    if (!preValidated.ok) {
      throw new BadRequestException(preValidated.message);
    }
    if (preValidated.value.docScope === 'project') {
      await this.accessGuard.assertProjectAccess(preValidated.value.projectId!, actor, {
        requireWrite: true,
        requirePrice: preValidated.value.containsPrice,
      });
    } else {
      await this.accessGuard.assertSupplierAccess(actor, true);
    }

    if (!this.fileService) {
      throw new ServiceUnavailableException(
        '对象存储服务未配置，受控原件上传已 fail-closed 中止（禁止生成无原件存储的伪登记记录）',
      );
    }

    let finalBucketId: string | undefined;
    let finalStoragePath: string;
    let finalSha256: string;
    let finalSize: number;
    let stagingCleanupPaths: string[] = [];

    if (hasInline || hasChunkSession) {
      let bytesToUpload: Buffer;
      let verifiedSha256: string;
      if (hasInline) {
        const decoded = decodeAndVerifyUploadBytes(dto.contentBase64, dto.expectedSha256);
        if (decoded.ok === false) {
          if (decoded.status === 409) throw new ConflictException(decoded.message);
          throw new BadRequestException(decoded.message);
        }
        bytesToUpload = decoded.bytes;
        verifiedSha256 = decoded.sha256;
      } else {
        if (!preValidated.value.projectId) {
          throw new BadRequestException('分片上传合并必须指定项目 projectId');
        }
        const assembled = await this.assembleStagedChunks(
          preValidated.value.projectId,
          actor,
          dto.uploadSessionId!,
          dto.chunkCount ?? 0,
          dto.expectedSha256,
        );
        bytesToUpload = assembled.bytes;
        verifiedSha256 = assembled.sha256;
        stagingCleanupPaths = assembled.cleanupPaths;
      }
      const safeName = preValidated.value.fileName.replace(/[^\w.\-\u4e00-\u9fa5]/g, '_');
      const prefix = preValidated.value.projectId ?? preValidated.value.supplierId ?? 'common';
      const objectPath = `procurement/${prefix}/${verifiedSha256.slice(0, 12)}_${safeName}`;
      let uploaded: unknown;
      try {
        uploaded = await this.fileService.upload(bytesToUpload, {
          filePath: objectPath,
          upsert: true,
        });
      } catch {
        throw new BadGatewayException(
          '对象存储上传失败，原件未保存成功，已中止登记（请检查对象存储状态后重试）',
        );
      }
      // 严格遵循 @lark-apaas/file-service FileMeta 契约：{ filePath, bucketID }，拒绝空回执或错字段静默回退
      if (!uploaded || typeof uploaded !== 'object' || Array.isArray(uploaded)) {
        throw new BadGatewayException('对象存储上传未返回有效 FileMeta 回执，已中止原件登记');
      }
      const meta = uploaded as Record<string, unknown>;
      const rawReturnedPath = typeof meta.filePath === 'string' ? meta.filePath.trim() : '';
      if (!rawReturnedPath) {
        throw new BadGatewayException('对象存储上传回执缺少有效 filePath，已中止原件登记');
      }
      let returnedPath: string;
      try {
        returnedPath = this.assertControlledStoragePath(rawReturnedPath);
      } catch {
        throw new BadGatewayException('对象存储上传回执返回非法存储路径，已中止原件登记');
      }
      let returnedBucket = typeof meta.bucketID === 'string' ? meta.bucketID.trim() : '';
      if (!returnedBucket && typeof this.fileService.getDefaultBucket === 'function') {
        try {
          const defBucket = await this.fileService.getDefaultBucket();
          if (typeof defBucket === 'string' && defBucket.trim()) {
            returnedBucket = defBucket.trim();
          }
        } catch {
          returnedBucket = '';
        }
      }
      if (!returnedBucket) {
        throw new BadGatewayException(
          '对象存储上传回执缺少有效 bucketID 且无法解析默认桶，已中止原件登记',
        );
      }
      finalBucketId = returnedBucket;
      finalStoragePath = returnedPath;
      finalSha256 = verifiedSha256;
      finalSize = bytesToUpload.length;
    } else {
      const cleanPath = await this.assertStoragePathClaimable(
        dto.storagePath!,
        {
          docScope: preValidated.value.docScope,
          projectId: preValidated.value.projectId,
          supplierId: preValidated.value.supplierId,
          containsPrice: preValidated.value.containsPrice,
        },
        actor,
      );
      const verified = await this.downloadVerifiedStorageBytes(
        dto.bucketId?.trim() || null,
        cleanPath,
        dto.expectedSha256,
      );
      finalBucketId = verified.bucketId;
      finalStoragePath = verified.filePath;
      finalSha256 = verified.sha256;
      finalSize = verified.bytes.length;
    }

    const registered = await this.registerDocument(
      {
        ...preCheckDto,
        fileSize: finalSize,
        bucketId: finalBucketId,
        storagePath: finalStoragePath,
        contentSha256: finalSha256,
      },
      actor,
      { _shaVerifiedByServer: true },
    );
    if (stagingCleanupPaths.length > 0) {
      await this.cleanupStagedChunks(stagingCleanupPaths);
    }
    return registered;
  }

  /** 受控写入原件分页 PDF 预览副本（写+看价权校验 + 真实 PDF 解析与页数一致性校验 + 原件 SHA-256 强一致） */
  async upsertReviewPreview(
    projectId: string,
    documentId: string,
    dto: UpsertReviewPreviewRequest,
    actor: RequestActor,
  ): Promise<{ id: string; documentId: string; sourceSha256: string; pageCount: number }> {
    await this.accessGuard.assertProjectAccess(projectId, actor, {
      requireWrite: true,
      requirePrice: true,
    });
    const validated = validateReviewPreviewInput(dto);
    if (validated.ok === false) {
      throw new BadRequestException(validated.message);
    }
    let pdfBytes: Buffer;
    let pdfBase64: string;
    let stagingCleanupPaths: string[] = [];
    if (validated.value.pdfBytes && validated.value.pdfBase64) {
      pdfBytes = validated.value.pdfBytes;
      pdfBase64 = validated.value.pdfBase64;
    } else if (validated.value.uploadSessionId && validated.value.chunkCount) {
      const assembled = await this.assembleStagedChunks(
        projectId,
        actor,
        validated.value.uploadSessionId,
        validated.value.chunkCount,
      );
      pdfBytes = assembled.bytes;
      pdfBase64 = pdfBytes.toString('base64');
      stagingCleanupPaths = assembled.cleanupPaths;
    } else if (validated.value.storagePath) {
      const cleanPath = await this.assertStoragePathClaimable(
        validated.value.storagePath,
        {
          docScope: 'project',
          projectId,
          supplierId: null,
          containsPrice: true,
        },
        actor,
      );
      const downloaded = await this.downloadVerifiedStorageBytes(
        validated.value.bucketId,
        cleanPath,
      );
      pdfBytes = downloaded.bytes;
      pdfBase64 = pdfBytes.toString('base64');
    } else {
      throw new BadRequestException('分页副本缺少 PDF 字节内容、分片会话或对象存储路径');
    }

    const pdfCheck = await verifyPdfDocumentBytes(pdfBytes, validated.value.pageCount);
    if (pdfCheck.ok === false) {
      throw new BadRequestException(pdfCheck.message);
    }

    try {
      const res = await this.db.execute(
        sql`SELECT v2_cmd_upsert_review_preview(${JSON.stringify({
          projectId,
          documentId,
          sourceSha256: validated.value.sourceSha256,
          pageCount: validated.value.pageCount,
          pdfBase64,
        })}::jsonb) AS result`,
      );
      const out = (res as unknown as Array<{ result: Record<string, unknown> }>)[0]?.result;
      if (!out || !out.id) {
        throw new BadRequestException('分页预览写入未返回有效回执');
      }
      if (stagingCleanupPaths.length > 0) {
        await this.cleanupStagedChunks(stagingCleanupPaths);
      }
      return {
        id: String(out.id),
        documentId: String(out.documentId ?? documentId),
        sourceSha256: String(out.sourceSha256 ?? validated.value.sourceSha256),
        pageCount: Number(out.pageCount ?? validated.value.pageCount),
      };
    } catch (err: unknown) {
      mapPgCommandError(err);
    }
  }

  /** 原子安全删除企业资质证照或未被业务引用的项目文件（行锁内校验引用并删除，无时间差） */
  async deleteDocument(
    documentId: string,
    actor: RequestActor,
  ): Promise<{ deleted: true; documentId: string }> {
    const rows = await this.db
      .select({
        id: documents.id,
        docScope: documents.docScope,
        projectId: documents.projectId,
        supplierId: documents.supplierId,
        containsPrice: documents.containsPrice,
      })
      .from(documents)
      .where(eq(documents.id, documentId));
    if (rows.length === 0) {
      throw new NotFoundException('文件记录不存在');
    }
    const doc = rows[0];
    if (doc.docScope === 'project') {
      if (!doc.projectId) throw new BadRequestException('项目文件缺少所属项目信息');
      await this.accessGuard.assertProjectAccess(doc.projectId, actor, {
        requireWrite: true,
        requirePrice: doc.containsPrice || Boolean(doc.supplierId),
      });
    } else {
      await this.accessGuard.assertSupplierAccess(actor, true);
    }

    try {
      await this.db.execute(
        sql`SELECT v2_cmd_delete_document(${JSON.stringify({ documentId })}::jsonb) AS result`,
      );
      this.evictDocByteCacheByDocId(documentId);
      return { deleted: true, documentId };
    } catch (err: unknown) {
      mapPgCommandError(err);
    }
  }
}
