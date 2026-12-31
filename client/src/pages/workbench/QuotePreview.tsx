import { resolveQuoteContext } from './useQuoteContext';
import { QuoteRead, QuoteTab } from './QuoteRead';
import { QuoteFiles } from './QuoteFiles';
import { DualSourceViewer } from '@client/src/features/documents/DocumentUploaderAndViewer';
import { formatProposalVersion, REVIEW_VERDICT_LABELS } from '@shared/api.interface';
import React, { useState } from 'react';
import { Dialog, DialogContent, DialogTitle } from '@client/src/components/ui/dialog';

import type {
  ComparisonColumnView,
  ComparisonMatrixRow,
  DocumentDto,
  ProjectItemDto,
  RfqInvitationDto,
  WorkbenchSupplierNodeDto,
} from '@shared/api.interface';
import { comparisonFocus, treeFocus, isHistoricalRound } from './exchange';
import { QuoteSheetWorkspace } from './QuoteSheetWorkspace';

export type PreviewSource = {
  column: ComparisonColumnView;
  docId?: string | null;
  ref?: string | null;
  focusLineId?: string;
  focusFieldId?: string;
  focusTaskId?: string;
  focusQuoteSection?: 'commercial' | 'technical';
  focusListChange?: boolean;
  focusStamp?: number;
  exclusion?: string;
  original?: boolean;
  pinned?: boolean;
  frozen?: boolean;
  frozenTargetItems?: ComparisonMatrixRow[];
};

type WorkspaceProps = React.ComponentProps<typeof QuoteSheetWorkspace>;
export type QuoteActions = (
  invitation: WorkspaceProps['invitation'],
) => Pick<
  WorkspaceProps,
  | 'projectName'
  | 'defaultCurrency'
  | 'onReviewJump'
  | 'onStartComparison'
  | 'onAdjust'
  | 'onLock'
  | 'onMatch'
>;

function LivePreview({
  source,
  items,
  projectDocs,
  projectId,
  viewer,
  canWrite = true,
  canViewPrice = true,
  treeNodes,
  actions,
  docsLoading,
  docsError,
  onOpenFullPage,
  close,
}: {
  source: PreviewSource;
  items: ProjectItemDto[];
  projectDocs: DocumentDto[];
  projectId: string;
  viewer: string;
  canWrite?: boolean;
  canViewPrice?: boolean;
  treeNodes: WorkbenchSupplierNodeDto[];
  actions: QuoteActions;
  docsLoading?: boolean;
  docsError?: boolean;
  onOpenFullPage?: (invitationId: string, supplierId: string, versionId: string | null) => void;
  close: () => void;
}) {
  const { column, pinned = false } = source;
  const original = Boolean(source.docId || source.ref || source.original);
  // Resolve on open. A refetch must not swap the round under a reader.
  const resolved = comparisonFocus(treeNodes, column, { pinned, original });
  const [target] = useState(resolved);
  const [host, setHost] = useState<HTMLDivElement | null>(null);
  const [selection, setSelection] = useState<{ versionId?: string | null; eventId?: string }>({
    versionId: target?.versionId,
  });
  const round = treeNodes
    .find((node) => node.projectSupplier.supplierId === column.supplierId)
    ?.rounds.find((r) => r.invitation.id === target?.invitation.id);
  const focus = round && selection.eventId ? treeFocus(round, selection) : undefined;
  const { versionId = null, eventId } = focus ?? selection;
  const readOnly = !resolved || resolved.readOnly || resolved.invitation.id !== target?.invitation.id;
  const fromColumn = versionId === column.proposalVersionId;

  const effectiveInvitation = round?.invitation ?? target?.invitation;
  const error = target?.error || resolved?.error;

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogContent
        ref={setHost}
        showCloseButton={!target || !!error}
        className="flex h-[96dvh] w-[97vw] max-w-[97vw] flex-col gap-0 overflow-hidden p-0"
      >
        <DialogTitle className="sr-only">{column.supplierName} · 询价记录</DialogTitle>
        {error ? (
          <p className="p-6 text-sm">{error}</p>
        ) : !target || !effectiveInvitation ? (
          <p className="p-6 text-sm">找不到该厂家的对应询价，请刷新比价表。</p>
        ) : (
          <QuoteSheetWorkspace
            projectId={projectId}
            viewer={viewer}
            canWrite={canWrite}
            canViewPrice={canViewPrice}
            {...actions(effectiveInvitation)}
            invitation={effectiveInvitation}
            selectedVersionId={versionId}
            selectedEventId={eventId}
            initialSubView={focus?.initialSubView}
            historicalRound={round && isHistoricalRound(treeNodes, round)}
            onSelectVersion={(id) => setSelection({ versionId: id })}
            onSelectEvent={(id) => setSelection({ eventId: id })}
            onReceived={(id) => {
              if (id) setSelection({ eventId: id });
            }}
            projectItems={items}
            projectDocs={projectDocs}
            popup={{
              readOnly,
              host,
              close,
              onOpenFullPage: onOpenFullPage
                ? () => {
                    close();
                    onOpenFullPage(effectiveInvitation.id, effectiveInvitation.supplierId, versionId);
                  }
                : undefined,
              docsLoading,
              docsError,
              focusLineId: fromColumn ? source.focusLineId : undefined,
              focusFieldId: fromColumn ? source.focusFieldId : undefined,
              focusTaskId: fromColumn ? source.focusTaskId : undefined,
              focusQuoteSection: fromColumn ? source.focusQuoteSection : undefined,
              focusListChange: fromColumn ? source.focusListChange : undefined,
              focusStamp: fromColumn ? source.focusStamp : undefined,
              exclusion: fromColumn ? source.exclusion : undefined,
              original: original && fromColumn,
              docId: source.docId,
              pageRef: source.ref,
            }}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}

type PreviewProps = React.ComponentProps<typeof LivePreview>;

export function QuotePreview(props: PreviewProps) {
  const { source, projectDocs, projectId, close, docsError, docsLoading, canViewPrice = true } = props;
  const key = source.column.proposalVersionId + ':' + source.focusStamp;
  return source.frozen ? (
    <FrozenPreview key={key} {...{ source, projectDocs, projectId, close, docsError, docsLoading, canViewPrice }} />
  ) : (
    <LivePreview key={key} {...props} />
  );
}

function FrozenPreview({
  source,
  projectDocs,
  projectId,
  close,
  docsError,
  docsLoading,
  canViewPrice = true,
}: Pick<PreviewProps, 'source' | 'projectDocs' | 'projectId' | 'close' | 'docsError' | 'docsLoading' | 'canViewPrice'>) {
  const column = source.column;
  const { viewingVersion, verdict } = resolveQuoteContext({ kind: 'frozen', frozenColumn: column });
  const items = (source.frozenTargetItems ?? []).map(
    (row, idx): ProjectItemDto => ({
      id: row.projectItemId,
      projectId,
      parentId: row.parentId,
      itemCode: row.itemCode,
      itemKind: row.itemKind,
      categoryPath: row.categoryPath,
      tags: [],
      sortOrder: idx,
      status: row.inactive ? 'inactive' : 'active',
      currentRevisionId: row.currentRevisionId,
      lockVersion: 1,
      createdAt: '',
      updatedAt: '',
      currentRevision: {
        id: row.currentRevisionId ?? `frozen-rev-${row.projectItemId}`,
        projectId,
        projectItemId: row.projectItemId,
        revisionNo: row.currentRevisionNo,
        name: row.name,
        modelSpec: row.modelSpec ?? null,
        quantityRaw: row.quantityRaw,
        quantityNum: row.quantityNum,
        unit: row.unit,
        specs: [],
        operatingConditions: null,
        sourceNote: null,
        changeReason: null,
        createdAt: '',
        documentIds: [],
      },
    }),
  );
  const names = new Map(viewingVersion.documentLinks.map((d) => [d.documentId, d.fileName]));
  const ids = new Set([
    ...names.keys(),
    ...viewingVersion.lines.map((l) => l.sourceDocumentId).filter(Boolean),
  ]);
  // 文件服务只负责定位快照白名单内的原件。禁止带入实时名称、预览标记、备注和往来关系。
  const docs = projectDocs
    .filter((d) => d.projectId === projectId && ids.has(d.id) && d.docScope !== 'supplier_qualification')
    .map((d) => ({
      id: d.id,
      projectId,
      supplierId: column.supplierId,
      storageType: d.storageType,
      bucketId: d.bucketId,
      storagePath: d.storagePath,
      fileUrl: d.fileUrl,
      fileExt: d.fileExt,
      fileSize: d.fileSize,
      containsPrice: true,
      fileName: names.get(d.id) ?? '归档原件',
      notes: null,
      links: [],
      hasPagePreview: false,
      createdAt: '',
      uploadedBy: null,
      uploadedByName: null,
    }));
  const [doc, setDoc] = useState(
    source.docId ??
      (source.original || source.ref
        ? viewingVersion.documentLinks.find((d) => d.purposes.includes('quote'))?.documentId
        : null),
  );
  const [showFiles, setShowFiles] = useState(Boolean(doc || source.original || source.ref));
  const available = docs.some((d) => d.id === doc);
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogContent className="flex h-[96dvh] w-[97vw] max-w-[97vw] flex-col gap-0 overflow-hidden p-0">
        <DialogTitle className="flex flex-wrap items-center gap-3 border-b px-4 py-3 pr-12 text-sm">
          {column.supplierName} · {formatProposalVersion(column, true)}
          <span className="text-xs font-normal text-slate-600">
            冻结快照 · 只读 {verdict && REVIEW_VERDICT_LABELS[verdict]}
          </span>
        </DialogTitle>
        {source.exclusion && <p className="px-4 py-2 text-xs text-amber-800">{source.exclusion}</p>}
        <div className="flex shrink-0 items-center gap-5 border-b border-slate-200 px-4">
          <QuoteTab label="报价单" active={!showFiles} onClick={() => setShowFiles(false)} />
          <QuoteTab label="文件" count={docs.length} active={showFiles} onClick={() => {setShowFiles(true); setDoc(null);}} />
          {showFiles && doc && <button type="button" className="ml-auto text-xs text-blue-700" onClick={() => setDoc(null)}>返回归档文件</button>}
        </div>
        {showFiles && doc && available ? (
          <DualSourceViewer
            outboundDocs={[]}
            inboundDocs={docs}
            activeDocId={doc}
            reference={doc === source.docId ? source.ref : undefined}
            className="min-h-0 flex-1"
          />
        ) : (
          <div className="min-h-0 flex-1 overflow-auto p-3">
            {showFiles && (doc || docsError || docsLoading) && (
              <p className="text-sm">{docsLoading ? '原件加载中…' : '归档原件不可用'}</p>
            )}
            {showFiles ? (
              !docsLoading && <QuoteFiles groups={[{name: '归档原件', docs}]} onPreview={setDoc} />
            ) : <QuoteRead
              canViewPrice={canViewPrice}
              viewingVersion={viewingVersion}
              projectItems={items}
              sources={docs}
              focusLineId={source.focusLineId}
              setFilePreview={(id) => {setDoc(id); setShowFiles(true);}}
            />}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
