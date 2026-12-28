import type { DocumentPurpose, DocumentScope } from './enums';

export interface DocumentDto {
  hasPagePreview?: boolean;
  id: string;
  projectId: string | null;
  docScope?: DocumentScope;
  validUntil?: string | null;
  supplierId: string | null;
  fileName: string;
  fileExt: string | null;
  fileSize: number | null;
  storageType: 'dataloom' | 'external_url' | 'local_ref';
  bucketId: string | null;
  storagePath: string | null;
  fileUrl: string | null;
  containsPrice: boolean;
  contentSha256?: string | null;
  uploadedBy: string | null;
  uploadedByName: string | null;
  notes: string | null;
  createdAt: string;
  links?: DocumentLinkDto[];
}

export interface StageDocumentChunkRequest {
  projectId: string;
  uploadSessionId: string;
  chunkIndex: number;
  totalChunks: number;
  contentBase64: string;
  expectedSha256?: string;
  containsPrice?: boolean;
}

export interface StageDocumentChunkResponse {
  uploadSessionId: string;
  chunkIndex: number;
  totalChunks: number;
  chunkSha256: string;
  chunkSize: number;
  storagePath: string;
}

export interface UploadDocumentRequest extends Omit<RegisterDocumentRequest, 'storageType' | 'fileUrl' | 'fileSize'> {
  /** 内联受控上传（原始字节上限 10 MiB，兼容平台 15 MB JSON 入口限制）；>10 MiB 大文件可传 uploadSessionId+chunkCount 或 storagePath */
  contentBase64?: string;
  /** 大文件（>10 MiB）已落盘对象存储后的受控核验路径（与 contentBase64 / uploadSessionId 互斥） */
  storagePath?: string;
  bucketId?: string;
  /** 大文件（>10 MiB）通过 stage_chunk 分片暂存后的会话标识与分片总数 */
  uploadSessionId?: string;
  chunkCount?: number;
  expectedSha256?: string;
}

export interface UpsertReviewPreviewRequest {
  sourceSha256: string;
  pageCount: number;
  /** 内联分页 PDF（原始字节上限 10 MiB）；>10 MiB 分页副本可改传 uploadSessionId+chunkCount 或 storagePath 走服务端核验 */
  pdfBase64?: string;
  storagePath?: string;
  bucketId?: string;
  uploadSessionId?: string;
  chunkCount?: number;
}

export interface DocumentLinkDto {
  id: string;
  documentId: string;
  purposes: DocumentPurpose[];
  itemRequirementRevisionId: string | null;
  correspondenceId: string | null;
  proposalVersionId: string | null;
  clarificationId: string | null;
  packageId: string | null;
  projectOnly: boolean;
}

export interface RegisterDocumentRequest {
  projectId?: string | null;
  docScope?: DocumentScope;
  validUntil?: string | null;
  supplierId?: string | null;
  fileName: string;
  fileExt?: string;
  fileSize?: number;
  storageType?: 'dataloom' | 'external_url' | 'local_ref';
  bucketId?: string;
  storagePath?: string;
  fileUrl?: string;
  containsPrice?: boolean;
  contentSha256?: string;
  uploadRequestId?: string;
  notes?: string;
  link?: {
    purposes: DocumentPurpose[];
    itemRequirementRevisionId?: string | null;
    correspondenceId?: string | null;
    proposalVersionId?: string | null;
    clarificationId?: string | null;
    packageId?: string | null;
    projectOnly?: boolean;
  };
}
