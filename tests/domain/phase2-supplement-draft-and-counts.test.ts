import assert from 'node:assert/strict';
import test from 'node:test';
import type { McpContext } from '@lark-apaas/fullstack-nestjs-core';
import { deriveInquiryState } from '../../shared/inquiry-state';
import { groupListChanges } from '../../client/src/pages/workbench/list-change-actions';
import { buildRoundRailEntries } from '../../client/src/pages/workbench/rail-state';
import {
  buildQuotePreviewSummaryMarkdown,
  compileSimpleVerifiedQuote,
  type QuoteCompilerContext,
} from '../../server/domain/quote-compiler';
import { handleInquiryManage } from '../../server/mcp/handlers/crud.handler';
import {
  handleFollowList,
  handleInquiryWorkspace,
} from '../../server/mcp/handlers/sourcing.handler';
import { handleReviewTasks } from '../../server/mcp/handlers/evaluation.handler';
import type {
  ListChangeImpactItemDto,
  WorkbenchRoundNodeDto,
} from '../../shared/api.interface';

const PID = '11111111-1111-4111-8111-111111111111';
const IID = '22222222-2222-4222-8222-222222222222';
const PRID = '33333333-3333-4333-8333-333333333333';
const DOC_Q = '55555555-5555-4555-8555-555555555501';
const DOC_T = '55555555-5555-4555-8555-555555555502';
const SCOPE_ID = '88888888-8888-4888-8888-888888888888';
const CORR_Q = '99999999-9999-4999-8999-999999999901';
const CORR_T = '99999999-9999-4999-8999-999999999902';
const ITEM_ID = '66666666-6666-4666-8666-666666666601';
const REV_ID = '77777777-7777-4777-8777-777777777701';
const VER_1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
const SHA_Q = 'a'.repeat(64);
const SHA_T = 'b'.repeat(64);

const MCP_CTX: McpContext = {
  user: { userId: 'ou_test_phase2', userName: '采购负责人', env: 'preview' },
};

test('deriveInquiryState: originalStatus=held takes precedence over hasStructuredQuoteForCurrentScope=false', () => {
  const heldWithAttachments = deriveInquiryState({
    status: 'responded',
    hasIssuedScope: true,
    pendingScopeDraftCount: 0,
    hasStructuredQuoteForCurrentScope: false,
    hasAnyHistoricalQuote: true,
    hasInboundAttachments: true,
    originalStatus: 'held',
    missingDocs: [],
    openClarificationCount: 0,
  });
  assert.equal(heldWithAttachments.waitingOnLabel, '原表待核');
  assert.equal(heldWithAttachments.stageLabel, '待核报价');
  assert.equal(heldWithAttachments.needsAction, true);

  const heldWithoutAttachments = deriveInquiryState({
    status: 'responded',
    hasIssuedScope: true,
    pendingScopeDraftCount: 0,
    hasStructuredQuoteForCurrentScope: false,
    hasAnyHistoricalQuote: true,
    hasInboundAttachments: false,
    originalStatus: 'held',
    missingDocs: [],
    openClarificationCount: 0,
  });
  assert.equal(heldWithoutAttachments.waitingOnLabel, '原表待核');
  assert.equal(heldWithoutAttachments.stageLabel, '待核报价');
});

test('groupListChanges: preserves requoteSent items instead of dropping them', () => {
  const impacts: ListChangeImpactItemDto[] = [
    {
      projectItemId: 'item-1',
      itemCode: 'QY-1',
      name: '球磨机',
      changeType: 'modified',
      quotedRevisionId: 'r1',
      quotedRevisionNo: 1,
      currentRevisionId: 'r2',
      currentRevisionNo: 2,
      oldModelSpec: 'A',
      newModelSpec: 'B',
      oldQuantity: '1 台',
      newQuantity: '2 台',
      changeSummary: '数量调整',
      proposalVersionId: VER_1,
      accepted: false,
      requoteSent: true,
    },
    {
      projectItemId: 'item-2',
      itemCode: 'QY-2',
      name: '分级机',
      changeType: 'modified',
      quotedRevisionId: 'r1',
      quotedRevisionNo: 1,
      currentRevisionId: 'r2',
      currentRevisionNo: 2,
      oldModelSpec: 'C',
      newModelSpec: 'D',
      oldQuantity: '1 台',
      newQuantity: '1 台',
      changeSummary: '规格调整',
      proposalVersionId: VER_1,
      accepted: false,
      requoteSent: false,
    },
  ];
  const groups = groupListChanges(impacts, [], []);
  assert.equal(groups.requoteSent.length, 1);
  assert.equal(groups.requoteSent[0].projectItemId, 'item-1');
  assert.equal(groups.pending.length, 1);
  assert.equal(groups.pending[0].projectItemId, 'item-2');
});

test('buildRoundRailEntries: hides absorbed supplementReceiptIds and historical clarification_out pending rows', () => {
  const round: WorkbenchRoundNodeDto = {
    invitation: {
      id: IID,
      projectId: PID,
      roundId: 'rnd-1',
      eventKey: 'EV-1',
      roundTitle: '首轮',
      roundNo: 1,
      supplierId: 'sup-1',
      supplierCode: 'S01',
      supplierName: '测试厂',
      supplierShortName: '测试厂',
      ownerUserId: null,
      ownerName: null,
      dueDate: null,
      status: 'responded',
      predecessorInvitationId: null,
      copiedFromScopeId: null,
      currentScopeCorrespondenceId: SCOPE_ID,
      currentScopeItemCount: 1,
      pendingDraftCount: 0,
      nextActionNote: null,
      nextActionOwner: null,
      lockVersion: 2,
      createdAt: '2026-12-01T00:00:00Z',
      updatedAt: '2026-12-02T00:00:00Z',
    },
    eventStage: 'active',
    eventStageLockVersion: 1,
    hasNextRound: false,
    docCount: 2,
    openClarificationCount: 0,
    totalClarificationCount: 1,
    hasDraft: false,
    events: [
      {
        id: SCOPE_ID,
        direction: 'outbound',
        eventType: 'initial_rfq',
        deliveryStatus: 'notified',
        occurredAt: '2026-12-01T08:00:00Z',
        createdAt: '2026-12-01T08:00:00Z',
      },
      {
        id: CORR_Q,
        direction: 'inbound',
        eventType: 'inbound_files',
        deliveryStatus: 'received',
        requestId: SCOPE_ID,
        occurredAt: '2026-12-02T08:00:00Z',
        createdAt: '2026-12-02T08:00:00Z',
      },
      {
        id: CORR_T,
        direction: 'inbound',
        eventType: 'inbound_files',
        deliveryStatus: 'received',
        requestId: SCOPE_ID,
        occurredAt: '2026-12-03T08:00:00Z',
        createdAt: '2026-12-03T08:00:00Z',
      },
      {
        id: 'clar-old-1',
        direction: 'outbound',
        eventType: 'clarification_out',
        deliveryStatus: 'notified',
        occurredAt: '2026-12-02T10:00:00Z',
        createdAt: '2026-12-02T10:00:00Z',
        historical: true,
      },
    ],
    versions: [
      {
        proposalId: PRID,
        proposalCode: 'S1',
        proposalTitle: '主方案',
        versionId: VER_1,
        receiptId: CORR_Q,
        supplementReceiptIds: [CORR_T],
        requestId: SCOPE_ID,
        supplierVersionNo: 1,
        entryRevision: 2,
        isLatest: true,
        currency: 'CNY',
        minorUnit: 2,
        headlineTotalMinor: '100000',
        deltaMinorFromPrev: null,
        deltaPercentFromPrev: null,
        docCount: 2,
        quoteDate: '2026-12-02',
        createdAt: '2026-12-03T09:00:00Z',
      },
    ],
    latestHeadlineMinor: '100000',
    latestCurrency: 'CNY',
    latestMinorUnit: 2,
    deltaMinorFromPrevRound: null,
    deltaPercentFromPrevRound: null,
  };

  const entries = buildRoundRailEntries({
    round,
    effectiveKeys: new Set([VER_1]),
    isActiveSentRound: true,
    showPrice: true,
  });
  // Only the v1 version row should appear — neither CORR_T (absorbed supplement) nor clar-old-1 (historical) should show as pending!
  assert.equal(entries.length, 1);
  assert.equal(entries[0].kind, 'version');

  // If user explicitly selects the historical clarification, show it as history (empty status), never 待收件
  const withSelected = buildRoundRailEntries({
    round,
    effectiveKeys: new Set([VER_1]),
    isActiveSentRound: true,
    showPrice: true,
    selectedEventId: 'clar-old-1',
  });
  const histEntry = withSelected.find((e) => e.kind === 'pending' && e.eventId === 'clar-old-1');
  assert.ok(histEntry && histEntry.kind === 'pending');
  assert.equal(histEntry.tone, 'history');
  assert.equal(histEntry.status, '');
});

test('quote-compiler: auto-infers doc_supplement on internal_revision with new correspondence, predicts post_append_rebid, and warns transparently on prior dismissed key', () => {
  const prevOrig = {
    documentId: DOC_Q,
    sha256: SHA_Q,
    currency: 'CNY',
    minorUnit: 2,
    coverTotalMinor: '100000',
    totalMinor: '100000',
    segments: [{ prefix: 'P1', count: 1, zeroCount: 0 }],
    rows: [
      {
        order: 1,
        code: 'QY-1',
        documentId: DOC_Q,
        location: 'P1-1',
        quantity: '1',
        unitPrice: '1000',
        amountMinor: '100000',
        mathRole: 'add' as const,
      },
    ],
  };
  const ctx: QuoteCompilerContext = {
    projectId: PID,
    proposalId: PRID,
    proposalCode: 'S1',
    proposalLockVersion: 2,
    latestVersionId: VER_1,
    supplierName: '江西明远矿机',
    roundNo: 1,
    invitationId: IID,
    invitationLockVersion: 3,
    basedOnScopeCorrespondenceId: SCOPE_ID,
    baseVersionPrimaryCorrespondenceId: CORR_Q,
    correspondence: {
      id: CORR_T,
      eventType: 'inbound_files',
      requestId: SCOPE_ID,
      requestEventType: 'scope_change',
    },
    scopeItems: [
      {
        projectItemId: ITEM_ID,
        frozenCode: 'QY-1',
        currentCode: 'QY-1',
        itemKind: 'demand',
        itemRole: 'main',
        status: 'active',
        sentRevisionId: REV_ID,
        currentRevisionId: REV_ID,
        inquiryQuantity: '1 台',
        snapshotQuantityNum: '1',
        snapshotUnit: '台',
      },
    ],
    documentsById: new Map([
      [DOC_Q, { id: DOC_Q, fileName: '报价.pdf', contentSha256: SHA_Q, pages: 1 }],
      [DOC_T, { id: DOC_T, fileName: '技术协议.pdf', contentSha256: SHA_T, pages: 3 }],
    ]),
    previousOriginal: prevOrig,
    humanClosedIssuesByKey: new Map([
      ['old-mistake', { id: 'c1', status: 'resolved', decision: 'mistake', title: '旧版已标不是问题' }],
    ]),
  };

  const compiled = compileSimpleVerifiedQuote(
    {
      primaryCorrespondenceId: CORR_T,
      publishMode: 'internal_revision',
      recordChangeNote: '补齐技术协议及核心参数，价格不变',
      header: {
        quoteDate: '2026-12-28',
        taxMode: 'tax_included',
        taxRate: '0.13',
        coverTotalMinor: '100000',
      },
      documents: [
        { documentId: DOC_Q, kind: 'quote', purposes: ['quote'] },
        { documentId: DOC_T, kind: 'technical', purposes: ['tech_agreement'] },
      ],
      original: { carryFromPreviousVersion: true },
      lines: [
        {
          lineNo: 1,
          fromOrder: 1,
          supplierItemName: '6-S摇床',
          quantityRaw: '1 台',
          quantityNum: '1',
          unit: '台',
          binding: { kind: 'matched', itemCode: 'QY-1' },
        },
      ],
      fields: [
        {
          id: 'f-1',
          lineNo: 1,
          group: 'params',
          label: '电机功率',
          value: '1.5 kW',
          pins: [{ documentId: DOC_T, page: 2 }],
        },
      ],
      issues: [
        {
          issueKey: 'old-mistake',
          kind: 'clarify',
          scopeKind: 'supplier',
          group: 'params',
          title: '再次提到旧项',
          requirement: '要求 A',
          response: '回复 B',
          impact: '影响 C',
          question: '请确认',
          blocking: false,
          lineNos: [1],
          itemCodes: ['QY-1'],
          pins: [{ documentId: DOC_T, page: 2 }],
        },
      ],
    },
    ctx,
  );

  assert.equal(compiled.dto.publishMode, 'internal_revision');
  assert.equal(compiled.dto.recordChangeReason, 'doc_supplement');
  assert.equal(compiled.dto.triggerType, 'post_append_rebid');

  const md = buildQuotePreviewSummaryMarkdown({
    supplierName: ctx.supplierName,
    roundNo: 1,
    proposalCode: 'S1',
    supplierVersionNo: 2,
    entryRevision: 2,
    dto: compiled.dto,
    stats: compiled.stats,
  });
  assert.match(md, /补技术协议（不升版）/);
  assert.match(md, /与旧版已处理项重号提醒/);
  assert.doesNotMatch(md, /不重新弹出/);
});

test('MCP handlers: clear_quote_draft, review_tasks includeHistorical, follow_list held/attachments, and inquiry_workspace listChangeRequote exclusion', async () => {
  // 1) inquiry_manage(action='clear_quote_draft')
  let clearedArgs: unknown = null;
  const clearRes = await handleInquiryManage(
    {
      updateInvitationMeta: async () => { throw new Error('unused'); },
      updateProjectSupplier: async () => { throw new Error('unused'); },
      updateEventSupplier: async () => { throw new Error('unused'); },
      savePendingScopeDraft: async () => { throw new Error('unused'); },
      confirmScopeChange: async () => { throw new Error('unused'); },
      notice: async () => { throw new Error('unused'); },
      clearQuoteDraft: async (pid, propId, lock) => {
        clearedArgs = { pid, propId, lock };
        return { lockVersion: lock + 1 };
      },
    },
    {
      projectId: PID,
      action: 'clear_quote_draft',
      proposalId: PRID,
      expectedLockVersion: 4,
    },
    MCP_CTX,
  );
  assert.deepEqual(clearedArgs, { pid: PID, propId: PRID, lock: 4 });
  assert.equal(clearRes.structuredContent.detail.cleared, true);
  assert.equal(clearRes.structuredContent.detail.lockVersion, 5);

  // 2) review_tasks includeHistorical passthrough
  const seenIids: Array<string | null | undefined> = [];
  await handleReviewTasks(
    {
      reviewTasks: async (_pid, _actor, iid) => {
        seenIids.push(iid);
        return [];
      },
    },
    { projectId: PID, invitationId: IID, includeHistorical: false, limit: 30 },
    MCP_CTX,
  );
  await handleReviewTasks(
    {
      reviewTasks: async (_pid, _actor, iid) => {
        seenIids.push(iid);
        return [];
      },
    },
    { projectId: PID, invitationId: IID, includeHistorical: true, limit: 30 },
    MCP_CTX,
  );
  assert.deepEqual(seenIids, [null, IID]);

  // 3) follow_list passes originalStatus=held and hasInboundAttachments
  const followRes = await handleFollowList(
    {
      follow: async () => [
        {
          projectId: PID,
          project: '测试项目',
          supplierId: 'sup-1',
          supplier: '待核厂',
          invitationId: IID,
          scopeId: SCOPE_ID,
          eventKey: 'EV1',
          roundId: 'r1',
          round: 1,
          title: '首轮',
          status: 'responded',
          lockVersion: 1,
          due: null,
          locked: false,
          newer: false,
          sent: {},
          ever: [],
          drafts: [],
          quantities: {},
          quoteDraft: false,
          hasInboundAttachments: true,
          open: [],
          versions: [{ id: VER_1, scopeId: SCOPE_ID, version: 1, files: true, items: [], integrityHold: true }],
        },
      ],
    },
    { projectId: PID, onlyOpenActions: true, limit: 25 },
    MCP_CTX,
  );
  assert.equal(followRes.structuredContent.items.length, 1);
  assert.equal(followRes.structuredContent.items[0].stageLabel, '待核报价');

  // 4) inquiry_workspace excludes listChangeRequote from openClarificationCount
  const wsRes = await handleInquiryWorkspace(
    {
      getWorkbenchTree: async () => [],
      getInvitationWorkspace: async () => ({
        writable: true,
        canWrite: true,
        canViewPrice: true,
        locked: false,
        proposals: [{ id: PRID, status: 'active', latestVersionId: VER_1, proposalCode: 'S1', title: 'S1', lockVersion: 1, versions: [] } as never],
        correspondences: [],
        clarifications: [
          { id: 'c-real', scopeKind: 'supplier', issueType: 'technical', status: 'open', question: '真技术问题', lockVersion: 1, refs: [] } as never,
          { id: 'c-lcr', scopeKind: 'supplier', issueType: 'scope_gap', status: 'open', question: '清单重报', lockVersion: 1, refs: [] } as never,
        ],
        agreement: {
          lockVersion: 2,
          writable: true,
          previews: [],
          sheets: {},
          tasks: [
            { id: 'c-real', context: { versionId: VER_1 } } as never,
            { id: 'c-lcr', context: { versionId: VER_1, listChangeRequote: true } } as never,
          ],
        } as never,
        scopeSnapshot: null,
        reviews: [],
      }),
    },
    { projectId: PID, invitationId: IID },
    MCP_CTX,
  );
  assert.equal(wsRes.structuredContent.detail?.openClarificationCount, 1);
  assert.equal(wsRes.structuredContent.detail?.clarificationTotal, 1);
});
