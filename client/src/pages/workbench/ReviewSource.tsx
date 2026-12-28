/// <reference types="vite/client" />
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { AlertTriangle, FileText, Loader2, RotateCw, X, Download, ExternalLink } from 'lucide-react';
import { logger } from '@lark-apaas/client-toolkit/logger';
import { axiosForBackend } from '@client/src/api/procurement-http';
import { getApiErrorMessage } from '@client/src/lib/api-error';
import { Link } from 'react-router-dom';
import { toast } from 'sonner';
import { originalRoute, type SourceLocation } from '../../features/documents/source-location';
import { WordPreview } from '../../features/documents/WordPreview';
import { SpreadsheetPreview } from '../../features/documents/SpreadsheetPreview';
import { resolveSameOriginStoragePath, toSafeExternalUrl } from '@client/src/utils/format';
import type { DocumentDto } from '@shared/api.interface';
import type { ReviewPin } from '@shared/review';
import type {
  PDFDocumentLoadingTask,
  PDFDocumentProxy,
  PDFPageProxy,
  RenderTask,
} from 'pdfjs-dist';
import './review-source.css';

type PdfJsModule = typeof import('pdfjs-dist');
type DocKind = 'pdf' | 'image' | 'converted_pdf' | 'xlsx' | 'docx' | 'file';
type ScrollIntent = 'pin' | 'top' | 'keep';

const IMAGE_EXTS: Set<string> = new Set<string>([
  'png',
  'jpg',
  'jpeg',
  'webp',
  'gif',
  'bmp',
]);

const MIN_ZOOM: number = 50;
const MAX_ZOOM: number = 400;
const ZOOM_STEP: number = 25;
const QUICK_ZOOM_LEVEL: number = 200;

let pdfJsPromise: Promise<PdfJsModule> | null = null;
let pdfWorkerBlobUrl: string | null = null;

async function loadPdfJs(): Promise<PdfJsModule> {
  if (!pdfJsPromise) {
    pdfJsPromise = Promise.all([
      import('pdfjs-dist'),
      import('./pdf-worker-source'),
    ]).then(([mod, workerMod]: [PdfJsModule, { default: string }]) => {
      if (!pdfWorkerBlobUrl) {
        pdfWorkerBlobUrl = URL.createObjectURL(
          new Blob([workerMod.default], { type: 'text/javascript' }),
        );
      }
      mod.GlobalWorkerOptions.workerSrc = pdfWorkerBlobUrl;
      return mod;
    });
    pdfJsPromise.catch(() => {
      pdfJsPromise = null;
    });
  }
  return pdfJsPromise;
}

function clampZoom(value: number): number {
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, Math.round(value)));
}

function isTransientServerError(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  const status = (err as { response?: { status?: number } }).response?.status;
  return status === undefined || status >= 500 || status === 408 || status === 429;
}

function getDocExt(doc: DocumentDto): string {
  const fromField: string = (doc.fileExt ?? '')
    .trim()
    .replace(/^\./, '')
    .toLowerCase();
  if (fromField) return fromField;
  const name: string = (doc.fileName ?? '').trim();
  const dotIdx: number = name.lastIndexOf('.');
  return dotIdx >= 0 ? name.slice(dotIdx + 1).toLowerCase() : '';
}

function getDocKind(doc: DocumentDto, sameOriginPath: string | null): DocKind {
  const ext: string = getDocExt(doc);
  if (ext === 'pdf') return 'pdf';
  if (IMAGE_EXTS.has(ext)) return 'image';
  if (!ext && (sameOriginPath ?? '').toLowerCase().endsWith('.pdf')) {
    return 'pdf';
  }
  if (ext === 'xlsx') return 'xlsx';
  if (doc.hasPagePreview) return 'converted_pdf';
  return ext === 'docx' ? 'docx' : 'file';
}

function normalizePage(page: number | undefined): number {
  if (typeof page !== 'number' || !Number.isFinite(page) || page < 1) {
    return 1;
  }
  return Math.floor(page);
}

function clampPercent(value: number): number {
  return Math.min(100, Math.max(0, value));
}

function hasValidPinCoords(pin: ReviewPin | undefined): boolean {
  if (!pin) return false;
  return (
    typeof pin.x === 'number' &&
    Number.isFinite(pin.x) &&
    typeof pin.y === 'number' &&
    Number.isFinite(pin.y)
  );
}

function resolveInitialDocId(
  docs: DocumentDto[],
  initial?: ReviewPin,
): string {
  if (
    initial?.documentId &&
    docs.some((d: DocumentDto) => d.id === initial.documentId)
  ) {
    return initial.documentId;
  }
  return initial?.documentId ?? docs[0]?.id ?? '';
}

function isAbortError(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  const obj = err as { name?: string; code?: string };
  return (
    obj.code === 'ERR_CANCELED' ||
    obj.name === 'AbortError' ||
    obj.name === 'CanceledError'
  );
}

async function extractBlobApiError(
  err: unknown,
  fallback: string,
): Promise<string> {
  if (typeof err === 'object' && err !== null) {
    const data: unknown = (err as { response?: { data?: unknown } }).response
      ?.data;
    if (data instanceof Blob && data.size > 0 && data.size < 65536) {
      try {
        const text: string = await data.text();
        const parsed: unknown = JSON.parse(text);
        const msg: string = getApiErrorMessage(
          { response: { data: parsed } },
          '',
        );
        if (msg) return msg;
      } catch {
        // Fallback when error response is not JSON.
      }
    }
  }
  return getApiErrorMessage(err, fallback);
}

export function ReviewSource(props: {
  projectId: string;
  docs: DocumentDto[];
  initial?: ReviewPin;
  onPick?: (pin: ReviewPin) => void;
  inline?: boolean;
  hideChooser?: boolean;
  location?: SourceLocation;
  onClose?: () => void;
}): React.ReactElement | null {
  const { projectId, docs, initial, onPick, onClose = () => {}, inline } = props;
  const [downloading, setDownloading] = useState(false);
  const [selectedSheet, setSelectedSheet] = useState<string>();


  const [activeDocId, setActiveDocId] = useState<string>(() =>
    resolveInitialDocId(docs, initial),
  );
  const [page, setPage] = useState<number>(() => normalizePage(initial?.page));
  const [zoom, setZoom] = useState<number>(100);
  const [stageWidth, setStageWidth] = useState<number>(0);
  const [pageRatio, setPageRatio] = useState<number>(0.75);
  const [reloadNonce, setReloadNonce] = useState<number>(0);

  const [docLoading, setDocLoading] = useState<boolean>(false);
  const [docError, setDocError] = useState<string>('');
  const [pdfProxy, setPdfProxy] = useState<PDFDocumentProxy | null>(null);
  const [imageUrl, setImageUrl] = useState<string>('');
  const [totalPages, setTotalPages] = useState<number>(0);

  const [pageRendering, setPageRendering] = useState<boolean>(false);
  const [pageReady, setPageReady] = useState<boolean>(false);
  const [pageError, setPageError] = useState<string>('');
  const [isPanning, setIsPanning] = useState<boolean>(false);
  const [stageScrollable, setStageScrollable] = useState<boolean>(false);

  const shellRef = useRef<HTMLDivElement | null>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const [stageEl, setStageEl] = useState<HTMLDivElement | null>(null);
  const handleStageRef = useCallback((node: HTMLDivElement | null) => {
    stageRef.current = node;
    setStageEl(node);
  }, []);
  const backdropPointerDownRef = useRef<boolean>(false);
  const sheetRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const dotRef = useRef<HTMLSpanElement | null>(null);
  const activeNavRef = useRef<HTMLButtonElement | null>(null);
  const scrollIntentRef = useRef<ScrollIntent>('pin');
  const renderedPageRef = useRef<{
    pdf: PDFDocumentProxy;
    page: number;
  } | null>(null);
  const panStateRef = useRef<{
    pointerId: number;
    x: number;
    y: number;
    left: number;
    top: number;
    moved: boolean;
  } | null>(null);
  const didDragRef = useRef<boolean>(false);
  const zoomAnchorRef = useRef<{
    relX: number;
    relY: number;
    viewportX: number;
    viewportY: number;
  } | null>(null);
  const pinchStateRef = useRef<{
    dist: number;
    startZoom: number;
  } | null>(null);
  const zoomRef = useRef<number>(zoom);
  zoomRef.current = zoom;

  const initialKey: string = initial
    ? `${initial.documentId}:${initial.page}:${initial.x ?? ''}:${initial.y ?? ''}:${initial.clause ?? ''}`
    : '';
  const prevInitialKeyRef = useRef<string>(initialKey);

  // Sync active document and initial jump page if initial changes while mounted.
  useEffect(() => {
    if (prevInitialKeyRef.current === initialKey) return;
    prevInitialKeyRef.current = initialKey;
    const nextDocId: string = resolveInitialDocId(docs, initial);
    setActiveDocId(nextDocId);
    setPage(normalizePage(initial?.page));
    setZoom(100);
    scrollIntentRef.current = 'pin';
  }, [initialKey, docs, initial]);

  // Recover selection when docs list updates.
  useEffect(() => {
    if (docs.length === 0) {
      if (activeDocId !== '') setActiveDocId('');
      return;
    }
    if (!docs.some((d: DocumentDto) => d.id === activeDocId)) {
      const nextId: string = resolveInitialDocId(docs, initial);
      setActiveDocId(nextId);
      setPage(
        initial?.documentId === nextId ? normalizePage(initial.page) : 1,
      );
      scrollIntentRef.current = 'pin';
    }
  }, [docs, activeDocId, initial]);

  const activeDoc: DocumentDto | null = useMemo(
    () => docs.find((d: DocumentDto) => d.id === activeDocId) ?? null,
    [docs, activeDocId],
  );

  const sameOriginPath: string | null = useMemo(() => {
    if (!activeDoc) return null;
    return (
      resolveSameOriginStoragePath(activeDoc.fileUrl) ??
      resolveSameOriginStoragePath(activeDoc.storagePath)
    );
  }, [activeDoc]);

  const activeDocKind: DocKind | null = useMemo(() => {
    if (!activeDoc) return null;
    return getDocKind(activeDoc, sameOriginPath);
  }, [activeDoc, sameOriginPath]);
  const native = activeDocKind === 'xlsx' || activeDocKind === 'docx' || activeDocKind === 'file';
  const location = activeDocId === (initial?.documentId ?? docs[0]?.id) ? props.location : undefined;
  const external = activeDoc?.storageType === 'external_url' ? toSafeExternalUrl(activeDoc.fileUrl) : '';
  async function download() {
    if (!activeDoc || !sameOriginPath || downloading) return;
    setDownloading(true);
    try {
      const { data } = await axiosForBackend<Blob>({url: sameOriginPath, method: 'GET', responseType: 'blob'});
      if (!data.size || /text\/html|application\/json/i.test(data.type)) throw Error('无法获取原件');
      const a = document.createElement('a');
      a.href = URL.createObjectURL(data);
      a.download = activeDoc.fileName;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 30000);
    } catch (error) {
      toast.error(await extractBlobApiError(error, '原件下载失败，请重试'));
    } finally { setDownloading(false); }
  }

  // Load document blob (same-origin storage for PDF/image, converted PDF endpoint for Office files).
  useEffect(() => {
    if (!activeDoc || !activeDocKind || native || external) {
      setDocLoading(false);
      setDocError('');
      setPdfProxy(null);
      setImageUrl('');
      setTotalPages(0);
      setPageRendering(false);
      setPageReady(false);
      setPageError('');
      renderedPageRef.current = null;
      return;
    }

    let cancelled: boolean = false;
    const controller: AbortController = new AbortController();
    let loadingTask: PDFDocumentLoadingTask | null = null;
    let openedPdf: PDFDocumentProxy | null = null;
    let createdObjectUrl: string = '';

    setDocLoading(true);
    setDocError('');
    setPdfProxy(null);
    setImageUrl('');
    setTotalPages(0);
    setPageRendering(false);
    setPageReady(false);
    setPageError('');
    renderedPageRef.current = null;

    const loadDocument = async (): Promise<void> => {
      try {
        let requestUrl: string = '';
        let acceptHeader: string = 'application/pdf,application/octet-stream,*/*';

        if (activeDocKind === 'pdf' || activeDocKind === 'image') {
          if (!sameOriginPath) {
            setDocError('当前原件缺少可用的站内文件地址，暂无法预览。');
            setDocLoading(false);
            return;
          }
          requestUrl = sameOriginPath;
          if (activeDocKind === 'image') {
            acceptHeader = 'image/*,application/octet-stream,*/*';
          }
        } else {
          requestUrl = `/api/sourcing/projects/${encodeURIComponent(
            projectId,
          )}/review/documents/${encodeURIComponent(activeDoc.id)}/pdf`;
        }

        if (activeDocKind !== 'image') void loadPdfJs().catch(() => undefined);
        const fetchBlob = () =>
          axiosForBackend<Blob>({
            url: requestUrl,
            method: 'GET',
            responseType: 'blob',
            signal: controller.signal,
            headers: { Accept: acceptHeader },
          });
        let res;
        try {
          res = await fetchBlob();
        } catch (firstErr: unknown) {
          if (
            cancelled ||
            controller.signal.aborted ||
            isAbortError(firstErr) ||
            !isTransientServerError(firstErr)
          ) {
            throw firstErr;
          }
          await new Promise((resolve) => window.setTimeout(resolve, 400));
          if (cancelled || controller.signal.aborted) return;
          res = await fetchBlob();
        }
        if (cancelled) return;

        const contentType: string = String(
          res.headers?.['content-type'] ?? '',
        ).toLowerCase();
        const blob: Blob = res.data;
        if (contentType.includes('text/html') || !blob || blob.size < 16) {
          throw new Error('未能获取到有效的原件内容，请稍后重试。');
        }

        if (activeDocKind === 'image') {
          createdObjectUrl = window.URL.createObjectURL(blob);
          if (cancelled) {
            window.URL.revokeObjectURL(createdObjectUrl);
            createdObjectUrl = '';
            return;
          }
          setImageUrl(createdObjectUrl);
          setTotalPages(1);
          setPage(1);
          setDocLoading(false);
          return;
        }

        const buffer: ArrayBuffer = await blob.arrayBuffer();
        if (cancelled) return;

        const pdfjs: PdfJsModule = await loadPdfJs();
        if (cancelled) return;

        loadingTask = pdfjs.getDocument({
          data: new Uint8Array(buffer),
          isEvalSupported: false,
        });
        openedPdf = await loadingTask.promise;
        if (cancelled) {
          void openedPdf.destroy().catch(() => {});
          openedPdf = null;
          return;
        }

        if (openedPdf.numPages < 1) {
          void openedPdf.destroy().catch(() => {});
          openedPdf = null;
          throw new Error('该原件不包含可显示的页面。');
        }

        const count: number = openedPdf.numPages;
        setPdfProxy(openedPdf);
        setTotalPages(count);
        setPage((prev: number) => Math.max(1, Math.min(count, prev)));
        setDocLoading(false);
      } catch (err: unknown) {
        if (cancelled || controller.signal.aborted || isAbortError(err)) {
          return;
        }
        logger.error('原件预览加载失败', err);
        const fallback: string =
          activeDocKind === 'converted_pdf'
            ? '文档固定版式转换失败，暂无法预览。'
            : '原件加载失败，请稍后重试。';
        const message: string = await extractBlobApiError(err, fallback);
        if (!cancelled) {
          setDocError(message);
          setDocLoading(false);
          setPageReady(false);
        }
      }
    };

    void loadDocument();

    return () => {
      cancelled = true;
      controller.abort();
      if (loadingTask) {
        void loadingTask.destroy().catch(() => {});
      }
      if (openedPdf) {
        void openedPdf.destroy().catch(() => {});
      }
      if (createdObjectUrl) {
        window.URL.revokeObjectURL(createdObjectUrl);
      }
    };
  }, [projectId, activeDoc?.id, activeDocKind, sameOriginPath, reloadNonce, native, external]);

  // Track stage inner width so 100% = clean fit-to-stage width for both portrait & landscape pages.
  useEffect(() => {
    if (!stageEl) return;
    const measure = () => {
      const w = Math.round(stageEl.clientWidth);
      if (w > 0) setStageWidth((prev) => (prev === w ? prev : w));
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(stageEl);
    return () => ro.disconnect();
  }, [stageEl]);

  const fitWidth: number = useMemo(() => {
    const pad = inline ? 16 : 40;
    const available = Math.max(240, (stageWidth || (inline ? 540 : 1120)) - pad);
    return pageRatio > 1.05 ? available : Math.min(available, 960);
  }, [stageWidth, inline, pageRatio]);

  const displayWidth: number = useMemo(
    () => Math.max(200, Math.round(fitWidth * (zoom / 100))),
    [fitWidth, zoom],
  );

  // Debounce high-DPI re-render while wheel/pinch zooming so CSS scaling stays 60fps.
  const [renderTargetWidth, setRenderTargetWidth] = useState<number>(displayWidth);
  useEffect(() => {
    const timer = window.setTimeout(() => {
      setRenderTargetWidth((prev) => (Math.abs(prev - displayWidth) > 24 ? displayWidth : prev));
    }, 140);
    return () => window.clearTimeout(timer);
  }, [displayWidth]);

  // Render current PDF page onto an offscreen canvas, then blit to display canvas.
  useEffect(() => {
    if (!pdfProxy) return;

    const targetPage: number = Math.max(1, Math.min(pdfProxy.numPages, page));
    const isSameRenderedPage: boolean =
      renderedPageRef.current?.pdf === pdfProxy &&
      renderedPageRef.current?.page === targetPage;

    if (!isSameRenderedPage) {
      setPageReady(false);
    }
    setPageRendering(true);
    setPageError('');

    let cancelled: boolean = false;
    let pdfPage: PDFPageProxy | null = null;
    let renderTask: RenderTask | null = null;

    const renderPage = async (): Promise<void> => {
      try {
        pdfPage = await pdfProxy.getPage(targetPage);
        if (cancelled) return;

        const baseViewport = pdfPage.getViewport({ scale: 1 });
        const ratio = baseViewport.width / Math.max(1, baseViewport.height);
        setPageRatio((prev) => (Math.abs(prev - ratio) > 0.02 ? ratio : prev));

        const dpr = typeof window !== 'undefined' ? Math.min(window.devicePixelRatio || 1, 2) : 1;
        const desiredW = Math.min(4096, Math.max(1400, Math.round(renderTargetWidth * dpr)));
        const maxH = 5600;
        const rawScale: number = Math.min(
          desiredW / Math.max(1, baseViewport.width),
          maxH / Math.max(1, baseViewport.height),
        );
        const renderScale: number = Math.max(0.5, rawScale);
        const viewport = pdfPage.getViewport({ scale: renderScale });

        const offscreen: HTMLCanvasElement = document.createElement('canvas');
        offscreen.width = Math.max(1, Math.floor(viewport.width));
        offscreen.height = Math.max(1, Math.floor(viewport.height));

        renderTask = pdfPage.render({
          canvas: offscreen,
          viewport,
        });
        await renderTask.promise;

        if (cancelled) {
          offscreen.width = 0;
          offscreen.height = 0;
          return;
        }

        const displayCanvas: HTMLCanvasElement | null = canvasRef.current;
        if (displayCanvas) {
          displayCanvas.width = offscreen.width;
          displayCanvas.height = offscreen.height;
          const ctx: CanvasRenderingContext2D | null =
            displayCanvas.getContext('2d');
          if (ctx) {
            ctx.drawImage(offscreen, 0, 0);
          }
        }

        offscreen.width = 0;
        offscreen.height = 0;
        renderedPageRef.current = { pdf: pdfProxy, page: targetPage };
        setPageRendering(false);
        setPageReady(true);
      } catch (err: unknown) {
        const errName: string =
          typeof err === 'object' && err !== null
            ? String((err as { name?: string }).name ?? '')
            : '';
        if (cancelled || errName === 'RenderingCancelledException') {
          return;
        }
        logger.error('原件页面渲染失败', err);
        setPageError('当前页渲染失败，请重试或切换其他页面。');
        setPageRendering(false);
        setPageReady(false);
      } finally {
        if (pdfPage) {
          try {
            pdfPage.cleanup();
          } catch {
            // Ignore cleanup errors on destroyed page.
          }
        }
      }
    };

    void renderPage();

    return () => {
      cancelled = true;
      if (renderTask) {
        try {
          renderTask.cancel();
        } catch {
          // Ignore already completed render tasks.
        }
      }
    };
  }, [pdfProxy, page, renderTargetWidth]);

  const showPin: boolean = Boolean(
    initial &&
      activeDoc &&
      initial.documentId === activeDoc.id &&
      normalizePage(initial.page) === page &&
      hasValidPinCoords(initial),
  );

  const pinX: number =
    showPin && initial?.x !== undefined ? clampPercent(initial.x) : 0;
  const pinY: number =
    showPin && initial?.y !== undefined ? clampPercent(initial.y) : 0;

  // Scroll pin into center or reset stage scrollTop once page is ready.
  useEffect(() => {
    if (!pageReady) return;
    if (showPin && scrollIntentRef.current === 'pin') {
      const rafId: number = window.requestAnimationFrame(() => {
        dotRef.current?.scrollIntoView({
          block: 'center',
          inline: 'center',
        });
      });
      scrollIntentRef.current = 'keep';
      return () => window.cancelAnimationFrame(rafId);
    }
    if (scrollIntentRef.current === 'top') {
      if (stageRef.current) {
        stageRef.current.scrollTop = 0;
        stageRef.current.scrollLeft = 0;
      }
      scrollIntentRef.current = 'keep';
    }
    return undefined;
  }, [pageReady, showPin, page, activeDocId]);

  // Keep viewport locked on cursor / center point immediately after zoom changes.
  useLayoutEffect(() => {
    const stage = stageRef.current;
    const sheet = sheetRef.current;
    if (stage) {
      const scrollable =
        stage.scrollWidth > stage.clientWidth + 2 ||
        stage.scrollHeight > stage.clientHeight + 2;
      setStageScrollable((prev) => (prev === scrollable ? prev : scrollable));
    }
    const anchor = zoomAnchorRef.current;
    if (!anchor || !stage || !sheet) return;
    zoomAnchorRef.current = null;
    const stageRect = stage.getBoundingClientRect();
    const sheetRect = sheet.getBoundingClientRect();
    const sheetContentLeft = sheetRect.left - stageRect.left + stage.scrollLeft;
    const sheetContentTop = sheetRect.top - stageRect.top + stage.scrollTop;
    const targetLeft = sheetContentLeft + anchor.relX * sheetRect.width - anchor.viewportX;
    const targetTop = sheetContentTop + anchor.relY * sheetRect.height - anchor.viewportY;
    stage.scrollLeft = Math.max(0, targetLeft);
    stage.scrollTop = Math.max(0, targetTop);
  }, [zoom, displayWidth, pageReady]);

  // Keep active page nav button visible in the page rail.
  useEffect(() => {
    activeNavRef.current?.scrollIntoView({
      block: 'nearest',
      inline: 'nearest',
    });
  }, [page, totalPages]);

  const hasError: boolean = Boolean(docError || pageError);
  const isBusy: boolean = docLoading || (pageRendering && !pageReady);
  const canPick: boolean = Boolean(
    onPick && activeDoc && !hasError && !isBusy && pageReady && totalPages > 0,
  );
  const canPan: boolean = Boolean(
    pageReady && !hasError && !native && !external && (zoom > 100 || stageScrollable),
  );

  const applyZoom = useCallback((nextRaw: number, clientX?: number, clientY?: number): void => {
    const next = clampZoom(nextRaw);
    if (next === zoomRef.current) return;
    const stage = stageRef.current;
    const sheet = sheetRef.current;
    if (stage && sheet) {
      const stageRect = stage.getBoundingClientRect();
      const sheetRect = sheet.getBoundingClientRect();
      if (sheetRect.width > 0 && sheetRect.height > 0) {
        const vx =
          clientX !== undefined ? clientX - stageRect.left : stageRect.width / 2;
        const vy =
          clientY !== undefined ? clientY - stageRect.top : stageRect.height / 2;
        const cx = stageRect.left + vx;
        const cy = stageRect.top + vy;
        zoomAnchorRef.current = {
          relX: (cx - sheetRect.left) / sheetRect.width,
          relY: (cy - sheetRect.top) / sheetRect.height,
          viewportX: vx,
          viewportY: vy,
        };
      }
    }
    scrollIntentRef.current = 'keep';
    setZoom(next);
  }, []);

  const goToPage = useCallback(
    (nextPage: number): void => {
      if (totalPages < 1) return;
      const clamped: number = Math.max(1, Math.min(totalPages, nextPage));
      if (clamped === page && !pageError) return;
      const isInitialPinPage: boolean = Boolean(
        initial &&
          activeDoc &&
          initial.documentId === activeDoc.id &&
          normalizePage(initial.page) === clamped &&
          hasValidPinCoords(initial),
      );
      scrollIntentRef.current = isInitialPinPage ? 'pin' : 'top';
      setPageError('');
      setPage(clamped);
    },
    [totalPages, page, pageError, initial, activeDoc],
  );

  const handleSelectDoc = (nextDocId: string): void => {
    if (!nextDocId || nextDocId === activeDocId) return;
    const isInitialPin: boolean = Boolean(
      initial &&
        initial.documentId === nextDocId &&
        hasValidPinCoords(initial),
    );
    setActiveDocId(nextDocId);
    setSelectedSheet(undefined);
    setPage(initial?.documentId === nextDocId ? initial.page : 1);
    setZoom(100);
    setPageError('');
    scrollIntentRef.current = isInitialPin ? 'pin' : 'top';
  };

  const handleZoomIn = useCallback((): void => {
    applyZoom(zoomRef.current + ZOOM_STEP);
  }, [applyZoom]);

  const handleZoomOut = useCallback((): void => {
    applyZoom(zoomRef.current - ZOOM_STEP);
  }, [applyZoom]);

  const handleToggleQuickZoom = useCallback((): void => {
    applyZoom(zoomRef.current === 100 ? QUICK_ZOOM_LEVEL : 100);
  }, [applyZoom]);

  // Ctrl/Cmd + wheel (and macOS trackpad pinch) + 2-finger touchscreen pinch zoom anchored at pointer.
  useEffect(() => {
    if (!stageEl || native || external) return;
    const onWheel = (e: WheelEvent): void => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      const clampedDelta = Math.max(-120, Math.min(120, e.deltaY));
      const factor = Math.exp(-clampedDelta * 0.0045);
      applyZoom(zoomRef.current * factor, e.clientX, e.clientY);
    };
    const touchDist = (t: TouchList): number =>
      Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);
    const onTouchStart = (e: TouchEvent): void => {
      if (e.touches.length === 2) {
        pinchStateRef.current = {
          dist: Math.max(10, touchDist(e.touches)),
          startZoom: zoomRef.current,
        };
      }
    };
    const onTouchMove = (e: TouchEvent): void => {
      const pinch = pinchStateRef.current;
      if (!pinch || e.touches.length !== 2) return;
      e.preventDefault();
      const ratio = touchDist(e.touches) / pinch.dist;
      const cx = (e.touches[0].clientX + e.touches[1].clientX) / 2;
      const cy = (e.touches[0].clientY + e.touches[1].clientY) / 2;
      applyZoom(pinch.startZoom * ratio, cx, cy);
    };
    const onTouchEnd = (e: TouchEvent): void => {
      if (e.touches.length < 2) pinchStateRef.current = null;
    };
    stageEl.addEventListener('wheel', onWheel, { passive: false });
    stageEl.addEventListener('touchstart', onTouchStart, { passive: true });
    stageEl.addEventListener('touchmove', onTouchMove, { passive: false });
    stageEl.addEventListener('touchend', onTouchEnd, { passive: true });
    stageEl.addEventListener('touchcancel', onTouchEnd, { passive: true });
    return () => {
      stageEl.removeEventListener('wheel', onWheel);
      stageEl.removeEventListener('touchstart', onTouchStart);
      stageEl.removeEventListener('touchmove', onTouchMove);
      stageEl.removeEventListener('touchend', onTouchEnd);
      stageEl.removeEventListener('touchcancel', onTouchEnd);
    };
  }, [stageEl, native, external, applyZoom]);

  // Radix owns Escape so a nested source closes before the quote.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent): void => {
      const target = e.target as HTMLElement | null;
      if (target?.closest('select,input,textarea,[contenteditable=true]') || e.ctrlKey || e.metaKey ||
          (inline && !shellRef.current?.contains(target))) return;
      if (e.key === 'ArrowLeft' && page > 1) {
        e.preventDefault();
        goToPage(page - 1);
      } else if (e.key === 'ArrowRight' && page < totalPages) {
        e.preventDefault();
        goToPage(page + 1);
      } else if (e.key === '+' || e.key === '=') {
        e.preventDefault();
        handleZoomIn();
      } else if (e.key === '-') {
        e.preventDefault();
        handleZoomOut();
      } else if (e.key === '0') {
        e.preventDefault();
        applyZoom(100);
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [
    page,
    totalPages,
    inline,
    goToPage,
    handleZoomIn,
    handleZoomOut,
    applyZoom,
  ]);

  const handleStagePointerDown = (e: React.PointerEvent<HTMLDivElement>): void => {
    // Let touch screens use native smooth 1-finger panning + 2-finger pinch.
    if (e.pointerType === 'touch' || e.button !== 0 || !canPan) return;
    const stage: HTMLDivElement | null = stageRef.current;
    if (!stage) return;
    // Defer setPointerCapture until pointer actually moves (>5px) so clicks & dblclick stay on target.
    panStateRef.current = {
      pointerId: e.pointerId,
      x: e.clientX,
      y: e.clientY,
      left: stage.scrollLeft,
      top: stage.scrollTop,
      moved: false,
    };
    didDragRef.current = false;
  };

  const handleStagePointerMove = (e: React.PointerEvent<HTMLDivElement>): void => {
    const pan = panStateRef.current;
    const stage: HTMLDivElement | null = stageRef.current;
    if (!pan || !stage || pan.pointerId !== e.pointerId) return;
    const dx = e.clientX - pan.x;
    const dy = e.clientY - pan.y;
    if (!pan.moved && Math.hypot(dx, dy) > 5) {
      pan.moved = true;
      didDragRef.current = true;
      setIsPanning(true);
      try {
        stage.setPointerCapture(e.pointerId);
      } catch {
        // Ignore synthetic events without active pointer id.
      }
    }
    if (pan.moved) {
      stage.scrollLeft = pan.left - dx;
      stage.scrollTop = pan.top - dy;
    }
  };

  const endStagePan = (e: React.PointerEvent<HTMLDivElement>): void => {
    const pan = panStateRef.current;
    if (!pan || pan.pointerId !== e.pointerId) return;
    const stage: HTMLDivElement | null = stageRef.current;
    if (stage) {
      try {
        if (stage.hasPointerCapture(e.pointerId)) {
          stage.releasePointerCapture(e.pointerId);
        }
      } catch {
        // Ignore release errors.
      }
    }
    panStateRef.current = null;
    setIsPanning(false);
  };

  const handleSheetClick = (e: React.MouseEvent<HTMLDivElement>): void => {
    if (didDragRef.current) {
      didDragRef.current = false;
      return;
    }
    if (!canPick || !onPick || !activeDoc) return;
    const mediaEl: HTMLElement | null = pdfProxy
      ? canvasRef.current
      : imgRef.current;
    if (!mediaEl) return;
    const rect: DOMRect = mediaEl.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const rawX: number = ((e.clientX - rect.left) / rect.width) * 100;
    const rawY: number = ((e.clientY - rect.top) / rect.height) * 100;
    const x: number = Math.round(clampPercent(rawX) * 100) / 100;
    const y: number = Math.round(clampPercent(rawY) * 100) / 100;
    onPick({
      documentId: activeDoc.id,
      page,
      x,
      y,
    });
  };

  const handleSheetDoubleClick = (e: React.MouseEvent<HTMLDivElement>): void => {
    e.stopPropagation();
    if (canPick || !pageReady || hasError) return;
    applyZoom(zoomRef.current === 100 ? QUICK_ZOOM_LEVEL : 100, e.clientX, e.clientY);
  };

  const handlePickPage = (): void => {
    if (!canPick || !onPick || !activeDoc) return;
    onPick({
      documentId: activeDoc.id,
      page,
    });
  };

  const sheetWidthStyle: React.CSSProperties = useMemo(
    () => ({
      width: `${displayWidth}px`,
    }),
    [displayWidth],
  );

  const initialPinPageOnCurrentDoc: number | null =
    initial &&
    activeDoc &&
    initial.documentId === activeDoc.id &&
    totalPages > 0 && initial.page <= totalPages
      ? normalizePage(initial.page)
      : null;

  const pageNumbers: number[] = useMemo(
    () =>
      Array.from({ length: totalPages }, (_: unknown, idx: number) => idx + 1),
    [totalPages],
  );

  const contextHintText: string = useMemo(() => {
    if (!activeDoc) return '暂无可预览原件';
    if (docError || pageError) {
      return `原件加载异常 · ${activeDoc.fileName}`;
    }
    if (onPick) {
      const clausePrefix: string = initial?.clause
        ? `（${initial.clause}）`
        : '';
      return `点击原件记录问题位置${clausePrefix} · ${activeDoc.fileName}`;
    }
    if (location?.reference) return [location.reference, !location.row && !location.page && '仅定位到文件', activeDoc.fileName].filter(Boolean).join(' · ');
    if (initial?.clause && initial.documentId === activeDoc.id) {
      return `${initial.clause} · ${activeDoc.fileName}`;
    }
    return activeDoc.fileName;
  }, [activeDoc, docError, pageError, onPick, initial, location]);

  const pageIndicatorText: string = docLoading
    ? '读取中…'
    : totalPages > 0
      ? `第 ${page} / ${totalPages} 页`
      : '—';

  if (typeof document === 'undefined') return null;

  const shell = (
      <div className="rs-shell" ref={shellRef} tabIndex={-1}>
        <div className="rs-toolbar">
          <div className="rs-title-block">
            {props.hideChooser ? null : docs.length > 0 ? (
              <select
                className="rs-doc-select"
                aria-label="切换原件"
                title={activeDoc?.fileName ?? ''}
                value={activeDoc?.id ?? ''}
                onChange={(e: React.ChangeEvent<HTMLSelectElement>) =>
                  handleSelectDoc(e.target.value)
                }
              >
                {docs.map((doc: DocumentDto) => (
                  <option key={doc.id} value={doc.id}>
                    {doc.fileName}
                  </option>
                ))}
              </select>
            ) : (
              <span className="rs-doc-title">原件预览</span>
            )}
            {!native && <span className="rs-page-indicator">{pageIndicatorText}</span>}
          </div>

          <div className="rs-controls">
            {onPick ? (
              <>
                <button
                  type="button"
                  className="rs-btn-subtle"
                  disabled={!canPick}
                  onClick={handlePickPage}
                >
                  引用本页
                </button>
              </>
            ) : null}

            {!native && !external && <>
            <button
              type="button"
              className="rs-btn-subtle"
              disabled={docLoading || totalPages <= 1 || page <= 1}
              onClick={() => goToPage(page - 1)}
            >
              ← 上一页
            </button>
            <button
              type="button"
              className="rs-btn-subtle"
              disabled={docLoading || totalPages <= 1 || page >= totalPages}
              onClick={() => goToPage(page + 1)}
            >
              下一页 →
            </button>

            <span className="rs-divider" aria-hidden="true" />

            <button
              type="button"
              className="rs-btn-subtle"
              title="缩小 (-)"
              aria-label="缩小"
              disabled={!pageReady || zoom <= MIN_ZOOM}
              onClick={handleZoomOut}
            >
              −
            </button>
            <input
              type="range"
              className="rs-zoom-slider"
              aria-label="缩放比例"
              title="拖动滑块连续缩放 (50%–400%)"
              min={MIN_ZOOM}
              max={MAX_ZOOM}
              step={5}
              value={zoom}
              disabled={!pageReady}
              onChange={(e: React.ChangeEvent<HTMLInputElement>) =>
                applyZoom(Number(e.target.value))
              }
            />
            <button
              type="button"
              className="rs-zoom-label"
              title={zoom === 100 ? '当前适应宽度 · 点击放大至 200%' : '点击恢复 100% 适应宽度 (0)'}
              aria-label={`当前缩放 ${zoom}%`}
              disabled={!pageReady}
              onClick={handleToggleQuickZoom}
            >
              {`${zoom}%`}
            </button>
            <button
              type="button"
              className="rs-btn-subtle"
              title="放大 (+)"
              aria-label="放大"
              disabled={!pageReady || zoom >= MAX_ZOOM}
              onClick={handleZoomIn}
            >
              +
            </button>
            <button
              type="button"
              className="rs-btn-subtle"
              disabled={!pageReady}
              onClick={handleToggleQuickZoom}
            >
              {zoom === 100 ? '放大 200%' : '适屏'}
            </button>

            </>}
            {activeDoc && <>
              {sameOriginPath && <button type="button" className="rs-btn-subtle" title="下载原件" aria-label="下载原件"
                onClick={() => void download()} disabled={downloading}><Download size={15} /></button>}
              {external ? <a href={external} target="_blank" rel="noreferrer" className="rs-btn-subtle">打开外部原件</a> :
                <Link to={originalRoute(activeDoc, {
                  ...location, page: !native && !external ? page : undefined,
                  sheet: selectedSheet ?? location?.sheet,
                  row: selectedSheet && selectedSheet !== location?.sheet ? undefined : location?.row,
                }, initial)} className="rs-btn-subtle" target="_blank" rel="noopener noreferrer"
                  title="新窗口打开" aria-label="新窗口打开"><ExternalLink size={15} /></Link>}
            </>}
            {!inline && <button className="rs-btn-subtle" type="button" title="关闭 (Esc)" aria-label="关闭原件" onClick={onClose}>
              <X size={17} />
            </button>}
          </div>
        </div>

        <div className="rs-context-strip">
          <span className="rs-context-text" title={contextHintText}>
            {contextHintText}
          </span>
          <div className="rs-context-meta">
            {!native && !external && !hasError && totalPages > 0 && !docLoading ? (
              <span className="rs-context-hint">
                捏合 / Ctrl+滚轮缩放 · 拖拽平移 · 双击放大
              </span>
            ) : null}
            {docLoading ? (
              <span className="rs-context-muted">
                {activeDocKind === 'converted_pdf'
                  ? '正在生成固定版式…'
                  : '正在读取原件…'}
              </span>
            ) : pageRendering && !pageReady ? (
              <span className="rs-context-muted">正在渲染第 {page} 页…</span>
            ) : initial && initial.documentId === activeDoc?.id && totalPages && initial.page > totalPages ? (
              <span role="alert">引用页超出文件范围</span>
            ) : location?.pages && location.pages.length > 1 ? (
              location.pages.map(p => <button key={p} className="rs-cited-btn" disabled={p > totalPages}
                type="button" onClick={() => goToPage(p)}>P.{p}</button>)
            ) : initialPinPageOnCurrentDoc !== null ? (
              <>
                <span className="rs-context-muted">定位页：</span>
                <button
                  type="button"
                  className={`rs-cited-btn${
                    initialPinPageOnCurrentDoc === page ? ' is-current' : ''
                  }`}
                  onClick={() => goToPage(initialPinPageOnCurrentDoc)}
                >
                  P.{initialPinPageOnCurrentDoc}
                </button>
              </>
            ) : null}
          </div>
        </div>

        <div className="rs-body">
          {totalPages > 0 && !docError ? (
            <nav className="rs-page-rail" aria-label="原件页码">
              {pageNumbers.map((p: number) => {
                const isCurrent: boolean = p === page;
                const hasCite: boolean = initialPinPageOnCurrentDoc === p;
                return (
                  <button
                    key={p}
                    ref={isCurrent ? activeNavRef : null}
                    type="button"
                    className={`rs-page-nav-item${isCurrent ? ' is-current' : ''}`}
                    aria-current={isCurrent ? 'page' : undefined}
                    onClick={() => goToPage(p)}
                  >
                    <span>P.{p}</span>
                    {hasCite ? (
                      <i className="rs-page-cite-dot" title="定位页" />
                    ) : null}
                  </button>
                );
              })}
            </nav>
          ) : null}

          <div
            ref={handleStageRef}
            className={`rs-stage${canPan ? ' can-pan' : ''}${
              isPanning ? ' is-panning' : ''
            }`}
            onPointerDown={handleStagePointerDown}
            onPointerMove={handleStagePointerMove}
            onPointerUp={endStagePan}
            onPointerCancel={endStagePan}
          >
            {!activeDoc ? (
              <div className="rs-state-card">
                <FileText className="rs-state-icon" aria-hidden="true" />
                <div className="rs-state-title">当前没有可预览的原件</div>
                <div className="rs-state-desc">
                  请先上传或关联厂家原件文件，再打开原件核对与标注位置。
                </div>
              </div>
            ) : external ? <p>请在新窗口打开外部原件。</p>
              : native && sameOriginPath && activeDocKind === 'xlsx' ? (
                <SpreadsheetPreview key={activeDoc.id} path={sameOriginPath} row={location?.row} sheetName={location?.sheet} onSheet={setSelectedSheet} />
              ) : native && sameOriginPath && activeDocKind === 'docx' ? (
                <>
                  {initial?.documentId === activeDoc.id && (
                    <p className="px-3 py-2 text-xs text-zinc-600">原件未分页，已打开全文，请按内容核对第 {initial.page} 页。</p>
                  )}
                  <WordPreview key={activeDoc.id} path={sameOriginPath} />
                </>
              ) : native ? <p>{sameOriginPath ? '该格式暂不支持在线预览，请下载原件。' : '原件缺少可用文件地址。'}</p>
              : docLoading ? (
              <div className="rs-state-card" role="status">
                <Loader2
                  className="rs-state-icon rs-spin"
                  aria-hidden="true"
                />
                <div className="rs-state-title">{activeDoc.fileName}</div>
                <div className="rs-state-desc">
                  {activeDocKind === 'converted_pdf'
                    ? '正在获取固定版式 PDF，请稍候…'
                    : '正在加载原件内容，请稍候…'}
                </div>
              </div>
            ) : docError ? (
              <div className="rs-state-card is-error" role="alert">
                <AlertTriangle className="rs-state-icon" aria-hidden="true" />
                <div className="rs-state-title">{activeDoc.fileName}</div>
                <div className="rs-state-desc">{docError}</div>
                <button
                  type="button"
                  className="rs-btn-subtle"
                  onClick={() => setReloadNonce((n: number) => n + 1)}
                >
                  <RotateCw size={13} aria-hidden="true" />
                  重新加载
                </button>
              </div>
            ) : pageError ? (
              <div className="rs-state-card is-error" role="alert">
                <AlertTriangle className="rs-state-icon" aria-hidden="true" />
                <div className="rs-state-title">
                  {activeDoc.fileName} · 第 {page} 页
                </div>
                <div className="rs-state-desc">{pageError}</div>
                <button
                  type="button"
                  className="rs-btn-subtle"
                  onClick={() => setReloadNonce((n: number) => n + 1)}
                >
                  <RotateCw size={13} aria-hidden="true" />
                  重新加载
                </button>
              </div>
            ) : (
              <div
                ref={sheetRef}
                className={`rs-page-sheet${canPick ? ' rs-marking' : ''}${
                  !pageReady ? ' is-loading-page' : ''
                }`}
                style={sheetWidthStyle}
                onClick={handleSheetClick}
                onDoubleClick={handleSheetDoubleClick}
              >
                {showPin && pageReady ? (
                  <span
                    ref={dotRef}
                    className="rs-source-dot"
                    title="问题位置"
                    style={{ left: `${pinX}%`, top: `${pinY}%` }}
                  />
                ) : null}

                {!pageReady ? (
                  <div className="rs-page-loading-overlay" role="status">
                    <Loader2
                      className="rs-state-icon rs-spin"
                      aria-hidden="true"
                    />
                    <span>正在渲染第 {page} 页…</span>
                  </div>
                ) : null}

                {pdfProxy ? (
                  <canvas
                    ref={canvasRef}
                    className={`rs-page-canvas${!pageReady ? ' is-hidden' : ''}`}
                    aria-label={`${activeDoc.fileName} 第 ${page} 页`}
                  />
                ) : imageUrl ? (
                  <img
                    ref={imgRef}
                    src={imageUrl}
                    alt={`${activeDoc.fileName} 第 1 页`}
                    className={`rs-page-image${!pageReady ? ' is-hidden' : ''}`}
                    onLoad={(e: React.SyntheticEvent<HTMLImageElement>) => {
                      if (
                        e.currentTarget.naturalWidth > 0 &&
                        e.currentTarget.naturalHeight > 0
                      ) {
                        const r =
                          e.currentTarget.naturalWidth /
                          Math.max(1, e.currentTarget.naturalHeight);
                        setPageRatio(r);
                        setPageError('');
                        setPageReady(true);
                      } else {
                        setPageError('图片尺寸无效，无法预览或标注。');
                        setPageReady(false);
                      }
                    }}
                    onError={() => {
                      setPageError('图片解码失败，无法预览或标注。');
                      setPageReady(false);
                    }}
                  />
                ) : null}
              </div>
            )}
          </div>
        </div>
      </div>
  );
  if (inline) return <div className="rs-inline">{shell}</div>;
  return (
    <Dialog.Root open onOpenChange={(open) => { if (!open) onClose(); }}>
      <Dialog.Portal>
        {/* Radix associates the top scroll lock with this dialog's content. */}
        <Dialog.Overlay className="fixed inset-0 z-[119]" />
    <Dialog.Content
      data-slot="dialog-content"
      className="rs-backdrop"
      aria-describedby={undefined}
      onOpenAutoFocus={(e) => {
        e.preventDefault();
        openerRef.current = document.activeElement as HTMLElement | null;
        shellRef.current?.focus({ preventScroll: true });
      }}
      onCloseAutoFocus={(e) => {
        e.preventDefault();
        if (openerRef.current?.isConnected) openerRef.current.focus({ preventScroll: true });
      }}
      onPointerDown={(e: React.PointerEvent<HTMLDivElement>) => {
        backdropPointerDownRef.current = e.target === e.currentTarget;
      }}
      onClick={(e: React.MouseEvent<HTMLDivElement>) => {
        if (backdropPointerDownRef.current && e.target === e.currentTarget) {
          onClose();
        }
        backdropPointerDownRef.current = false;
      }}
    >
      <Dialog.Title className="sr-only">原件预览</Dialog.Title>
      {shell}
    </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
