import { useMemo } from 'react';
import type {
  ClarificationDto,
  ComparisonColumnView,
  CorrespondenceDto,
  ProposalVersionDto,
  SupplierProposalDto,
  TaxMode,
  PublishProposalVersionRequest,
} from '@shared/api.interface';
import { newestReply } from './exchange';

type LiveSource = {
  kind: 'live';
  proposals: SupplierProposalDto[];
  correspondences: CorrespondenceDto[];
  clarifications?: ClarificationDto[];
  selectedProposalId?: string | null;
  selectedVersionId?: string | null;
  selectedEventId?: string;
  currentScopeId?: string | null;
};
type FrozenSource = { kind: 'frozen'; frozenColumn: ComparisonColumnView };
export type QuoteViewSource = LiveSource | FrozenSource;
export type EpisodeKind =
  | 'initial_rfq'
  | 'scope_change'
  | 'clarification'
  | 'supplier_update'
  | 'oral_only'
  | 'draft';
export type ProcessState =
  | 'waiting_reply'
  | 'partial_reply'
  | 'pending_verify'
  | 'pending_entry'
  | 'published'
  | 'oral_closed'
  | 'cancelled';

export function processStateFor(
  issues: ClarificationDto[],
  replied: boolean,
  hasFiles: boolean,
): ProcessState {
  if (!replied) return 'waiting_reply';
  if (issues.some((c) => c.status === 'sent')) return 'partial_reply';
  if (hasFiles) return 'pending_entry';
  if (issues.some((c) => c.status === 'replied_pending_verify')) return 'pending_verify';
  return 'oral_closed';
}

// 白名单投影。不接收实时版本、往来、评审或当前设备。
function frozenContext({ frozenColumn: c }: FrozenSource) {
  const viewingVersion: ProposalVersionDto = {
    id: c.proposalVersionId,
    projectId: '',
    proposalId: c.proposalId,
    invitationId: c.invitationId,
    supplierVersionNo: c.supplierVersionNo,
    entryRevision: c.entryRevision,
    basedOnScopeCorrespondenceId: c.basedOnScopeCorrespondenceId,
    primaryCorrespondenceId: null,
    requestId: null,
    recordChangeNote: null,
    supplierDocNo: null,
    recordChangeReason: c.entryRevision > 1 ? 'entry_correction' : 'initial_entry',
    triggerType: 'initial_quote',
    createdAt: '',
    notes: null,
    currency: c.currency,
    minorUnit: c.minorUnit,
    coverTotalMinor: c.coverTotalMinor,
    computedLinesTotalMinor: c.computedLinesTotalMinor ?? null,
    hasCoverDiff:
      c.coverTotalMinor != null &&
      c.computedLinesTotalMinor != null &&
      c.coverTotalMinor !== c.computedLinesTotalMinor,
    quoteDate: c.quoteDate,
    validUntil: c.validUntil,
    isExpired: c.isExpired,
    deliveryTerms: c.deliveryTerms ?? null,
    commercialTerms: c.commercialTerms ?? {},
    commercialConditions: c.commercialConditions ?? [],
    taxMode: (c.taxMode || 'unknown') as TaxMode,
    taxRate: c.taxRate,
    completeness: c.completeness,
    integrityHold: c.integrityHold,
    documentLinks: c.documentLinks ?? [],
    lines: c.lines,
  };
  return { kind: 'frozen' as const, viewingVersion, verdict: c.latestTechVerdict };
}

export function receiptBatch(root: CorrespondenceDto | undefined, records: CorrespondenceDto[]) {
  if (!root || root.direction !== 'inbound' || root.deliveryStatus !== 'received' || root.supplementTo)
    return [];
  return [
    root,
    ...records.filter(
      (c) =>
        c.direction === 'inbound' &&
        c.deliveryStatus === 'received' &&
        c.supplementTo === root.id &&
        (c.targetProposalId ?? null) === (root.targetProposalId ?? null),
    ),
  ];
}

// 固定进入编辑器时的真实来件和前版。重载草稿或查询刷新都不能替换它们。
export type ReceiptBinding = {
  id: string;
  invitationLock: number;
  scopeId: string | null;
  previousId: string | null;
};
export function manualVersionSource(
  mode: PublishProposalVersionRequest['publishMode'],
  base: ProposalVersionDto | null,
  binding: ReceiptBinding | undefined,
  receipt: CorrespondenceDto | undefined,
  action: CorrespondenceDto | undefined,
  currentScopeId: string | null,
  answeredIds: string[],
) {
  const correction = mode === 'internal_revision';
  if (correction && !base) throw Error('录入更正须指定原版');
  const voluntary = !correction && receipt?.eventType === 'supplier_update';
  if (
    !correction &&
    binding &&
    (!receipt ||
      receipt.id !== binding.id ||
      receipt.supplementTo ||
      receipt.deliveryStatus !== 'received' ||
      receipt.direction !== 'inbound' ||
      binding.previousId !== (base?.id ?? null) ||
      currentScopeId !== binding.scopeId)
  ) {
    throw Error('关联来件、范围或前版已失效，请重新核对');
  }
  if (
    !correction &&
    binding &&
    !voluntary &&
    (!receipt?.requestId || receipt.requestId !== action?.id)
  ) {
    throw Error('来件与所选我方要求不符');
  }
  if (
    voluntary &&
    (!binding ||
      !base ||
      receipt.targetProposalId !== base.proposalId ||
      !receipt.basedOnScopeId ||
      receipt.basedOnScopeId !== binding.scopeId ||
      receipt.requestId)
  ) {
    throw Error('主动更新与方案、范围或前版不符');
  }
  const triggerType: ProposalVersionDto['triggerType'] = correction
    ? base!.triggerType
    : voluntary
      ? 'supplier_voluntary_revision'
      : !base
        ? 'initial_quote'
        : action?.eventType === 'scope_change'
          ? 'post_append_rebid'
          : 'clarification_revision';
  return {
    expectedPreviousVersionId: base?.id ?? null,
    expectedInvitationLockVersion: binding?.invitationLock,
    basedOnScopeCorrespondenceId: correction
      ? base?.basedOnScopeCorrespondenceId
      : (binding?.scopeId ?? currentScopeId),
    primaryCorrespondenceId: correction ? base?.primaryCorrespondenceId : receipt?.id,
    requestId: correction ? base?.requestId : voluntary ? null : (receipt?.requestId ?? action?.id),
    triggerType,
    answeredClarificationIds: voluntary || correction ? [] : answeredIds,
  };
}

function liveContext(source: LiveSource) {
  const { proposals, selectedVersionId, selectedProposalId, selectedEventId } = source;
  const selected = source.correspondences.find((c) => c.id === selectedEventId);
  const records = source.correspondences.filter((c) => c.deliveryStatus !== 'cancelled');
  const byId = (id?: string | null) => (id ? records.find((c) => c.id === id) : undefined);
  const cancelled = selected?.deliveryStatus === 'cancelled';
  const focus = selectedVersionId ? undefined : byId(selected?.supplementTo ?? selectedEventId);
  const candidate =
    focus?.direction === 'inbound' ? focus : newestReply(records, focus?.requestId ?? focus?.id);
  const wrongTarget = !!(
    candidate?.targetProposalId &&
    selectedProposalId &&
    candidate.targetProposalId !== selectedProposalId
  );
  const boundId = candidate?.targetProposalId ?? selectedProposalId;
  const options = wrongTarget ? [] : proposals.filter((p) => !boundId || p.id === boundId);
  const owners = options.filter((p) =>
    p.versions.some((v) =>
      selectedVersionId
        ? v.id === selectedVersionId
        : candidate && v.primaryCorrespondenceId === candidate.id,
    ),
  );
  const proposal =
    owners.length === 1
      ? owners[0]
      : selectedVersionId
        ? null
        : options.length === 1 || (!selectedEventId && !boundId)
          ? (options[0] ?? null)
          : null;
  const latestVersion = proposal?.versions.find((v) => v.id === proposal.latestVersionId) ?? null;
  const viewingVersion =
    (selectedVersionId
      ? proposal?.versions.find((v) => v.id === selectedVersionId)
      : selectedEventId
        ? candidate &&
          proposal?.versions
            .filter((v) => v.primaryCorrespondenceId === candidate.id)
            .sort((a, b) => b.entryRevision - a.entryRevision)[0]
        : latestVersion) ?? null;
  const previousVersion =
    proposal?.versions.find((v) => v.id === viewingVersion?.previousVersionId) ?? null;
  const primaryCorrespondence = viewingVersion
    ? byId(viewingVersion.primaryCorrespondenceId)
    : candidate;
  const voluntary =
    primaryCorrespondence?.eventType === 'supplier_update' ||
    viewingVersion?.triggerType === 'supplier_voluntary_revision';
  const scopeId =
    viewingVersion?.basedOnScopeCorrespondenceId ??
    primaryCorrespondence?.basedOnScopeId ??
    (focus?.eventType === 'initial_rfq' || focus?.eventType === 'scope_change'
      ? focus.id
      : source.currentScopeId);
  const outboundRequest =
    voluntary || cancelled
      ? null
      : (byId(
          viewingVersion?.requestId ??
            primaryCorrespondence?.requestId ??
            (focus?.direction === 'outbound' ? focus.id : focus?.requestId) ??
            (viewingVersion || !selectedEventId ? scopeId : null),
        ) ?? null);
  const batch = receiptBatch(primaryCorrespondence, records);
  const supplements = batch.slice(1);
  const receivedIds = new Set(batch.flatMap((c) => c.documentIds ?? []));
  const origins = viewingVersion?.documentOrigins?.length ? viewingVersion.documentOrigins : undefined;
  const originIds = (origin: 'received' | 'carried') =>
    origins?.filter((d) => d.origin === origin).map((d) => d.documentId);
  const receivedDocs =
    originIds('received') ??
    [...receivedIds].filter(
      (id) => !viewingVersion || viewingVersion.documentLinks.some((d) => d.documentId === id),
    );
  const carriedDocs =
    originIds('carried') ??
    (viewingVersion?.documentLinks ?? [])
      .filter(
        (link) =>
          !receivedIds.has(link.documentId) &&
          previousVersion?.documentLinks.some((old) => old.documentId === link.documentId),
      )
      .map((d) => d.documentId);
  const issues = (source.clarifications ?? []).filter(
    (c) =>
      outboundRequest &&
      c.refs.some(
        (r) => r.refRole === 'outbound_correspondence' && r.correspondenceId === outboundRequest.id,
      ),
  );
  const clarification = outboundRequest?.eventType === 'clarification_out';
  const oral = !viewingVersion && !!primaryCorrespondence && !voluntary && !receivedDocs.length;
  const episodeKind: EpisodeKind = voluntary
    ? 'supplier_update'
    : oral
      ? 'oral_only'
      : clarification
        ? 'clarification'
        : outboundRequest?.eventType === 'scope_change'
          ? 'scope_change'
          : outboundRequest
            ? 'initial_rfq'
            : 'draft';
  const processState: ProcessState = cancelled
    ? 'cancelled'
    : viewingVersion && clarification && issues.some((i) => i.status === 'sent')
      ? 'partial_reply'
      : viewingVersion && clarification && issues.some((i) => i.status === 'replied_pending_verify')
        ? 'pending_verify'
        : viewingVersion
          ? 'published'
          : processStateFor(issues, !!primaryCorrespondence, !!receivedDocs.length || voluntary);
  const sameNumber = (proposal?.versions ?? []).filter(
    (v) => v.supplierVersionNo === viewingVersion?.supplierVersionNo,
  );
  const externalVersion = sameNumber.find((v) => v.entryRevision === 1);
  const entryRevisions = sameNumber
    .filter((v) => v.entryRevision > 1)
    .sort((a, b) => b.entryRevision - a.entryRevision);
  const unavailable = !!(
    wrongTarget ||
    (selectedVersionId && !viewingVersion) ||
    (boundId && !proposal) ||
    (selectedEventId && !focus && !cancelled)
  );
  return {
    kind: 'live' as const,
    proposal,
    viewingVersion,
    latestVersion,
    previousVersion,
    primaryCorrespondence,
    supplements,
    outboundRequest,
    episodeKind,
    processState,
    entryRevisions,
    externalVersion,
    receivedDocs,
    carriedDocs,
    scopeId,
    issues,
    unavailable,
    options,
  };
}
export type LiveQuoteContext = ReturnType<typeof liveContext>;
export function resolveQuoteContext(source: FrozenSource): ReturnType<typeof frozenContext>;
export function resolveQuoteContext(source: LiveSource): LiveQuoteContext;
export function resolveQuoteContext(
  source: QuoteViewSource,
): LiveQuoteContext | ReturnType<typeof frozenContext>;
export function resolveQuoteContext(source: QuoteViewSource) {
  return source.kind === 'frozen' ? frozenContext(source) : liveContext(source);
}

export function useQuoteContext(source: LiveSource) {
  return useMemo(
    () => liveContext(source),
    [
      source.proposals,
      source.correspondences,
      source.clarifications,
      source.selectedEventId,
      source.selectedVersionId,
      source.selectedProposalId,
      source.currentScopeId,
    ],
  );
}
