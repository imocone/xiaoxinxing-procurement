import { sourceLocation } from './source-location';
import { ReviewSource } from '../../pages/workbench/ReviewSource';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronLeft,
  ChevronRight,
  Inbox,
  Loader2,
  Plus,
  Send,
  Upload,
} from 'lucide-react';
import { toast } from 'sonner';
import { logger } from '@lark-apaas/client-toolkit/logger';
import { uploadFile } from '@client/src/components/business-ui/api/files/service';
import * as api from '@client/src/api';
import { Button } from '@client/src/components/ui/button';
import { Checkbox } from '@client/src/components/ui/checkbox';
import { SearchChoice } from '@client/src/components/SearchChoice';
import {
  extractApiErrorMessage,
  formatFileSize,
  inferDocumentPurposesFromFileName,
} from '@client/src/utils/format';
import {
  DOCUMENT_PURPOSE_LABELS,
  type DocumentDto,
  type DocumentPurpose,
} from '@shared/api.interface';


interface QuickUploadProps {
  projectId: string;
  supplierId?: string | null;
  defaultPurposes?: DocumentPurpose[];
  onUploaded: (doc: DocumentDto, purposes: DocumentPurpose[]) => void;
  buttonLabel?: string;
}

const SELECTABLE_PURPOSES: DocumentPurpose[] = [
  'quote',
  'tech_agreement',
  'rfq_outbound',
  'clarification_reply',
  'requirement_spec',
  'other',
];

export const QuickDocumentUploader: React.FC<QuickUploadProps> = ({
  projectId,
  supplierId,
  defaultPurposes = ['quote'],
  onUploaded,
  buttonLabel = '把厂家的 PDF / Excel / 图片直接拖到这里，或点击选择文件',
}) => {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [autoInferByName, setAutoInferByName] = useState<boolean>(true);
  const [selectedPurposes, setSelectedPurposes] = useState<DocumentPurpose[]>(defaultPurposes);
  const [uploading, setUploading] = useState<boolean>(false);
  const [dragging, setDragging] = useState<boolean>(false);

  const togglePurpose = (p: DocumentPurpose): void => {
    setSelectedPurposes((prev: DocumentPurpose[]) => {
      if (prev.includes(p)) {
        const next: DocumentPurpose[] = prev.filter((x: DocumentPurpose) => x !== p);
        return next.length > 0 ? next : [p];
      }
      return [...prev, p];
    });
  };

  const handleFiles = async (files: FileList | File[]): Promise<void> => {
    const arr: File[] = Array.from(files);
    if (arr.length === 0) return;
    setUploading(true);
    try {
      for (const file of arr) {
        const up = await uploadFile(file);
        const dotIdx: number = file.name.lastIndexOf('.');
        const ext: string = dotIdx >= 0 ? file.name.slice(dotIdx + 1).toLowerCase() : '';
        const finalPurposes: DocumentPurpose[] = autoInferByName
          ? inferDocumentPurposesFromFileName(file.name)
          : selectedPurposes;
        const doc: DocumentDto = await api.documents.registerDocument({
          projectId,
          supplierId: supplierId ?? null,
          fileName: file.name,
          fileExt: ext || undefined,
          fileSize: file.size,
          storageType: 'dataloom',
          bucketId: up.bucketId,
          storagePath: up.filePath,
          fileUrl: up.url,
          containsPrice: Boolean(supplierId) || finalPurposes.includes('quote'),
          uploadRequestId: `up-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        });
        onUploaded(doc, finalPurposes);
      }
      toast.success(`已上传并登记 ${arr.length} 份原件`);
    } catch (err: unknown) {
      logger.error('原件上传失败', err);
      toast.error(extractApiErrorMessage(err, '原件上传失败'));
    } finally {
      setUploading(false);
    }
  };

  return (
    <div className="space-y-2.5 rounded-lg border border-dashed border-zinc-300 bg-zinc-50/70 p-3">
      <div
        onDragOver={(e: React.DragEvent) => {
          e.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(e: React.DragEvent) => {
          e.preventDefault();
          setDragging(false);
          if (e.dataTransfer.files?.length) {
            void handleFiles(e.dataTransfer.files);
          }
        }}
        className={`flex items-center justify-between gap-3 rounded-md border px-3.5 py-3 text-xs transition-colors ${
          dragging ? 'border-zinc-900 bg-zinc-100' : 'border-zinc-200 bg-white'
        }`}
      >
        <div className="flex items-center gap-2.5 text-zinc-600">
          {uploading ? (
            <Loader2 className="h-4 w-4 shrink-0 animate-spin text-zinc-700" />
          ) : (
            <Upload className="h-4 w-4 shrink-0 text-zinc-500" />
          )}
          <span>{uploading ? '正在安全上传至云端...' : buttonLabel}</span>
        </div>
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={uploading}
          onClick={() => inputRef.current?.click()}
        >
          选择文件
        </Button>
        <input
          ref={inputRef}
          type="file"
          multiple
          accept=".pdf,.xlsx,.xls,.doc,.docx,.png,.jpg,.jpeg,.webp"
          className="hidden"
          onChange={(e: React.ChangeEvent<HTMLInputElement>) => {
            if (e.target.files?.length) {
              void handleFiles(e.target.files);
              e.target.value = '';
            }
          }}
        />
      </div>

      <div className="space-y-1.5 text-xs text-zinc-600">
        <label className="flex cursor-pointer items-center gap-2">
          <Checkbox
            checked={autoInferByName}
            onCheckedChange={(v: boolean | 'indeterminate') => setAutoInferByName(v === true)}
          />
          <span className="font-medium text-zinc-700">
            按文件名自动识别用途（含「报价」标报价书，含「技术/协议/方案」标技术协议）
          </span>
        </label>

        {!autoInferByName ? (
          <div className="flex flex-wrap items-center gap-3 pl-6 pt-1">
            {SELECTABLE_PURPOSES.map((p: DocumentPurpose) => (
              <label key={p} className="flex cursor-pointer items-center gap-1.5">
                <Checkbox
                  checked={selectedPurposes.includes(p)}
                  onCheckedChange={() => togglePurpose(p)}
                />
                <span>{DOCUMENT_PURPOSE_LABELS[p]}</span>
              </label>
            ))}
          </div>
        ) : null}
      </div>
    </div>
  );
};

/** 在没有手动指定文件时，优先自动定位含「报价」的 PDF，让用户一打开就能直接看价 */
const pickPreferredDocId = (docs: DocumentDto[]): string => {
  if (docs.length === 0) return '';
  const quotePdf: DocumentDto | undefined = docs.find(
    (d: DocumentDto) =>
      (d.fileExt ?? '').toLowerCase() === 'pdf' &&
      /报价|quote|price|商务/i.test(d.fileName),
  );
  if (quotePdf) return quotePdf.id;
  const anyPricePdf: DocumentDto | undefined = docs.find(
    (d: DocumentDto) => (d.fileExt ?? '').toLowerCase() === 'pdf' && d.containsPrice,
  );
  if (anyPricePdf) return anyPricePdf.id;
  const anyPdf: DocumentDto | undefined = docs.find(
    (d: DocumentDto) => (d.fileExt ?? '').toLowerCase() === 'pdf',
  );
  return anyPdf?.id ?? docs[0].id;
};

interface DualViewerProps {
  outboundDocs: DocumentDto[];
  inboundDocs: DocumentDto[];
  activeDocId?: string | null;
  reference?: string | null;
  onQuickUploadClick?: () => void;
  className?: string;
}

export const DualSourceViewer: React.FC<DualViewerProps> = ({
  outboundDocs,
  inboundDocs,
  activeDocId, reference,
  onQuickUploadClick,
  className = '',
}) => {
  const [channel, setChannel] = useState<'inbound' | 'outbound'>(() => {
    if (activeDocId) {
      if (outboundDocs.some((d: DocumentDto) => d.id === activeDocId)) return 'outbound';
      if (inboundDocs.some((d: DocumentDto) => d.id === activeDocId)) return 'inbound';
    }
    if (inboundDocs.length === 0 && outboundDocs.length > 0) return 'outbound';
    return 'inbound';
  });
  const [selectedId, setSelectedId] = useState<string>(activeDocId ?? '');
  // 当外部显式点选某份原件时，自动切换到对应通道和文件
  useEffect(() => {
    if (!activeDocId) return;
    if (outboundDocs.some((d: DocumentDto) => d.id === activeDocId)) {
      setChannel('outbound');
      setSelectedId(activeDocId);
    } else if (inboundDocs.some((d: DocumentDto) => d.id === activeDocId)) {
      setChannel('inbound');
      setSelectedId(activeDocId);
    }
  }, [activeDocId, outboundDocs, inboundDocs]);

  // 切换供应商导致文件列表变化时，若原选中 ID 不在新列表里，智能重选默认报价书
  const currentList: DocumentDto[] = channel === 'inbound' ? inboundDocs : outboundDocs;

  const activeIndex: number = useMemo(() => {
    if (currentList.length === 0) return -1;
    if (selectedId) {
      const idx: number = currentList.findIndex((d: DocumentDto) => d.id === selectedId);
      if (idx >= 0) return idx;
    }
    const preferredId: string = pickPreferredDocId(currentList);
    const prefIdx: number = currentList.findIndex((d: DocumentDto) => d.id === preferredId);
    return prefIdx >= 0 ? prefIdx : 0;
  }, [currentList, selectedId]);

  const activeDoc: DocumentDto | null = activeIndex >= 0 ? currentList[activeIndex] : null;

  const location = activeDoc && activeDoc.id === activeDocId ? sourceLocation(activeDoc, reference) : undefined;
  const stepFile = (delta: number): void => {
    if (currentList.length <= 1 || activeIndex < 0) return;
    const nextIdx: number = (activeIndex + delta + currentList.length) % currentList.length;
    setSelectedId(currentList[nextIdx].id);
  };

  return (
    <div
      className={`flex h-full min-h-0 min-w-0 flex-col overflow-hidden rounded-xl border border-zinc-200 bg-white shadow-xs ${className}`}
    >
      {/* 顶部栏：来件/发件切换 + 上传入口（严格单行不换行） */}
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-zinc-200 bg-white px-2.5 py-2">
        <div className="inline-flex shrink-0 items-center rounded-lg bg-zinc-100 p-0.5 text-xs">
          <button
            type="button"
            onClick={() => {
              setChannel('inbound');
              setSelectedId('');
            }}
            className={`inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-md px-2 py-1 transition-colors ${
              channel === 'inbound'
                ? 'bg-white font-medium text-zinc-950 shadow-2xs'
                : 'text-zinc-500 hover:text-zinc-900'
            }`}
          >
            <Inbox className="h-3.5 w-3.5 shrink-0" />
            <span>厂家来件</span>
            <span className="font-mono text-xs text-zinc-500">{inboundDocs.length}</span>
          </button>
          <button
            type="button"
            onClick={() => {
              setChannel('outbound');
              setSelectedId('');
            }}
            className={`inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-md px-2 py-1 transition-colors ${
              channel === 'outbound'
                ? 'bg-white font-medium text-zinc-950 shadow-2xs'
                : 'text-zinc-500 hover:text-zinc-900'
            }`}
          >
            <Send className="h-3.5 w-3.5 shrink-0" />
            <span>我方发件</span>
            <span className="font-mono text-xs text-zinc-500">{outboundDocs.length}</span>
          </button>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {onQuickUploadClick ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-7 shrink-0 whitespace-nowrap px-2 text-xs"
              onClick={onQuickUploadClick}
            >
              <Plus className="mr-1 h-3.5 w-3.5" />
              传原件
            </Button>
          ) : null}
        </div>
      </div>
      {/* 文件切换工具条：严格 min-w-0 截断文件名，翻页箭头永远不溢出 */}
      {currentList.length > 0 && activeDoc ? (
        <div className="flex min-w-0 shrink-0 items-center gap-1.5 border-b border-zinc-100 bg-zinc-50/80 px-2.5 py-2">
          <div className="min-w-0 flex-1">
            <SearchChoice label="选择文件" className="h-8 w-full bg-white text-xs" value={activeDoc.id}
              onValueChange={setSelectedId}
              options={currentList.map((doc: DocumentDto, idx:number)=>({
                value:doc.id,label:(idx+1)+'. '+doc.fileName+(doc.fileSize?' ('+formatFileSize(doc.fileSize)+')':'')
              }))} />
          </div>

          {currentList.length > 1 ? (
            <div className="flex shrink-0 items-center gap-1">
              <Button
                type="button"
                size="icon"
                variant="outline"
                className="h-8 w-7 bg-white"
                aria-label="上一份文件"
                onClick={() => stepFile(-1)}
              >
                <ChevronLeft className="h-4 w-4" />
              </Button>
              <span className="min-w-[32px] text-center font-mono text-xs text-zinc-500">
                {activeIndex + 1}/{currentList.length}
              </span>
              <Button
                type="button"
                size="icon"
                variant="outline"
                className="h-8 w-7 bg-white"
                aria-label="下一份文件"
                onClick={() => stepFile(1)}
              >
                <ChevronRight className="h-4 w-4" />
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}

      <div className="min-h-0 flex-1">
        {activeDoc ? <ReviewSource key={activeDoc.id} inline hideChooser location={location}
          initial={location?.page ? {documentId:activeDoc.id,page:location.page} : undefined}
          projectId={activeDoc.projectId ?? ''} docs={[activeDoc]} /> :
          <p className="p-5 text-center text-xs text-zinc-500">{channel === 'inbound' ? '暂无厂家来件' : '暂无我方发件'}</p>}
      </div>
    </div>
  );
};
