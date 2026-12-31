import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire, registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import { BadRequestException, ConflictException } from '@nestjs/common';
import { transformSync } from '@swc/core';
import type { Request } from 'express';
import { z } from 'zod';
import { deriveInquiryState, deriveTechReadiness } from '@shared/inquiry-state';
import { verifyManual } from '@server/domain/quote-integrity';
import {
  FollowListOutput,
  InquiryWorkspaceOutput,
  handleFollowList,
  handleInquiryWorkspace,
} from '@server/mcp/handlers/sourcing.handler';
import {
  QuoteGetOutput,
  ReviewTasksOutput,
  handleQuoteGet,
  handleReviewTasks,
} from '@server/mcp/handlers/evaluation.handler';
import {
  CorrespondenceRecordOutput,
  QuotePublishVerifiedOutput,
  handleCorrespondenceRecord,
  handleQuotePublishVerified,
} from '@server/mcp/handlers/writes.handler';
import type { PublishProposalVersionRequest } from '@shared/contracts/responses';

const CTX = { user: { userId: 'u_audit', userName: '采购负责人', env: 'preview' as const } };
const PID = randomUUID();
const IID = randomUUID();
const SID = randomUUID();
const PR1 = randomUUID();
const PR2 = randomUUID();
const V1 = randomUUID();
const V2 = randomUUID();
const V3 = randomUUID();
const DID = randomUUID();

test('两层客观就绪明确区分资料齐全与无阻断待办（非阻断待办保持 noOpenBlockers=true 且 needsAction=true）', () => {
  const ready = deriveTechReadiness({
    hasStructuredQuoteForCurrentScope: true,
    originalStatus: 'verified',
    missingDocs: [],
    openBlockingCount: 0,
  });
  assert.equal(ready.docsReady, true);
  assert.equal(ready.noOpenBlockers, true);
  assert.equal(ready.techReadinessLabel, '资料齐·无阻断');

  const blocked = deriveTechReadiness({
    hasStructuredQuoteForCurrentScope: true,
    originalStatus: 'verified',
    missingDocs: [],
    openBlockingCount: 1,
  });
  assert.equal(blocked.docsReady, true);
  assert.equal(blocked.noOpenBlockers, false);
  assert.equal(blocked.techReadinessLabel, '资料齐全（有阻断待办）');

  const missingDoc = deriveTechReadiness({
    hasStructuredQuoteForCurrentScope: true,
    originalStatus: 'verified',
    missingDocs: ['技术协议'],
    openBlockingCount: 0,
  });
  assert.equal(missingDoc.docsReady, false);
  assert.equal(missingDoc.noOpenBlockers, false);
  assert.equal(missingDoc.techReadinessLabel, '资料待补齐');

  const nonBlockingOpen = deriveInquiryState({
    status: 'responded',
    hasIssuedScope: true,
    pendingScopeDraftCount: 0,
    hasStructuredQuoteForCurrentScope: true,
    missingDocs: [],
    openClarificationCount: 1,
    openBlockingCount: 0,
  });
  assert.equal(nonBlockingOpen.readiness.docsReady, true);
  assert.equal(
    nonBlockingOpen.readiness.noOpenBlockers,
    true,
    '非阻断待办不影响 noOpenBlockers',
  );
  assert.equal(nonBlockingOpen.needsAction, true, '非阻断待办仍需人工跟进（needsAction=true）');

  const blockingOpen = deriveInquiryState({
    status: 'responded',
    hasIssuedScope: true,
    pendingScopeDraftCount: 0,
    hasStructuredQuoteForCurrentScope: true,
    missingDocs: [],
    openClarificationCount: 1,
    openBlockingCount: 1,
  });
  assert.equal(blockingOpen.readiness.docsReady, true);
  assert.equal(blockingOpen.readiness.noOpenBlockers, false);
  assert.equal(blockingOpen.needsAction, true);

  const cleanReady = deriveInquiryState({
    status: 'responded',
    hasIssuedScope: true,
    pendingScopeDraftCount: 0,
    hasStructuredQuoteForCurrentScope: true,
    missingDocs: [],
    openClarificationCount: 0,
    openBlockingCount: 0,
  });
  assert.equal(cleanReady.waitingOn, 'none');
  assert.equal(cleanReady.waitingOnLabel, '已就绪');
  assert.equal(cleanReady.stageLabel, '已报价');
  assert.equal(cleanReady.needsAction, false);
});

test('inquiry_workspace 树模式返回真实最新版及按方案分组最新版（不误返回 v1）', async () => {
  const res = await handleInquiryWorkspace(
    {
      getWorkbenchTree: async () => [
        {
          projectSupplier: {
            id: randomUUID(),
            projectId: PID,
            supplierId: SID,
            supplierCode: 'S01',
            supplierName: '恒远矿机',
            supplierShortName: '恒远',
            participationStatus: 'active',
            statusReason: null,
            statusChangedBy: null,
            statusChangedAt: null,
            ownerUserId: null,
            ownerName: null,
            notes: null,
            sortOrder: 1,
            lockVersion: 1,
          },
          distinctEventKeys: ['E1'],
          rounds: [
            {
              invitation: {
                id: IID,
                projectId: PID,
                roundId: randomUUID(),
                eventKey: 'E1',
                roundTitle: '首轮',
                roundNo: 1,
                supplierId: SID,
                supplierCode: 'S01',
                supplierName: '恒远矿机',
                supplierShortName: '恒远',
                ownerUserId: null,
                ownerName: null,
                dueDate: null,
                status: 'responded',
                predecessorInvitationId: null,
                copiedFromScopeId: null,
                currentScopeCorrespondenceId: randomUUID(),
                currentScopeItemCount: 2,
                pendingDraftCount: 0,
                nextActionNote: null,
                nextActionOwner: null,
                lockVersion: 3,
                createdAt: '2026-12-20T00:00:00.000Z',
                updatedAt: '2026-12-24T00:00:00.000Z',
              },
              eventStage: 'active',
              eventStageLockVersion: 1,
              hasNextRound: false,
              docCount: 2,
              openClarificationCount: 0,
              totalClarificationCount: 0,
              hasDraft: false,
              versions: [
                {
                  proposalId: PR1,
                  proposalCode: 'S1',
                  proposalTitle: '主方案',
                  versionId: V1,
                  supplierVersionNo: 1,
                  entryRevision: 1,
                  isLatest: false,
                  currency: 'CNY',
                  minorUnit: 2,
                  headlineTotalMinor: '100000',
                  deltaMinorFromPrev: null,
                  deltaPercentFromPrev: null,
                  docCount: 1,
                  quoteDate: null,
                  createdAt: '2026-12-20T00:00:00.000Z',
                },
                {
                  proposalId: PR1,
                  proposalCode: 'S1',
                  proposalTitle: '主方案',
                  versionId: V2,
                  supplierVersionNo: 2,
                  entryRevision: 1,
                  isLatest: true,
                  currency: 'CNY',
                  minorUnit: 2,
                  headlineTotalMinor: '95000',
                  deltaMinorFromPrev: '-5000',
                  deltaPercentFromPrev: -5,
                  docCount: 2,
                  quoteDate: null,
                  createdAt: '2026-12-24T00:00:00.000Z',
                },
                {
                  proposalId: PR2,
                  proposalCode: 'S2',
                  proposalTitle: '备选方案',
                  versionId: V3,
                  supplierVersionNo: 1,
                  entryRevision: 1,
                  isLatest: true,
                  currency: 'CNY',
                  minorUnit: 2,
                  headlineTotalMinor: '110000',
                  deltaMinorFromPrev: null,
                  deltaPercentFromPrev: null,
                  docCount: 1,
                  quoteDate: null,
                  createdAt: '2026-12-24T01:00:00.000Z',
                },
              ],
              latestHeadlineMinor: '95000',
              latestCurrency: 'CNY',
              latestMinorUnit: 2,
              deltaMinorFromPrevRound: null,
              deltaPercentFromPrevRound: null,
            },
          ],
          latestHeadlineMinor: '95000',
          latestCurrency: 'CNY',
          latestMinorUnit: 2,
          totalDocCount: 2,
          openClarificationCount: 0,
          allEventsEliminated: false,
        },
      ],
      getInvitationWorkspace: async () => {
        throw new Error('unused');
      },
    },
    { projectId: PID, limit: 20, correspondenceLimit: 30, clarificationLimit: 40, includeHandoffContext: false },
    CTX,
  );
  const parsed = z.object(InquiryWorkspaceOutput).strict().parse(res.structuredContent);
  const rd = parsed.suppliers[0].rounds[0];
  assert.equal(rd.latestVersionId, V2, '不应误返回按 ASC 排在首位的 v1');
  assert.equal(rd.latestVersionsByProposal.length, 2);
  assert.equal(rd.latestVersionsByProposal.find((p) => p.proposalId === PR1)?.versionId, V2);
  assert.equal(rd.latestVersionsByProposal.find((p) => p.proposalId === PR2)?.versionId, V3);
});

test('inquiry_workspace 树模式同外部版内含更正版 [v1 rev2 isLatest=true, v1 rev1 isLatest=false] 保留 rev2 不被覆盖', async () => {
  const v1Rev2 = randomUUID();
  const v1Rev1 = randomUUID();
  const res = await handleInquiryWorkspace(
    {
      getWorkbenchTree: async () => [
        {
          projectSupplier: {
            id: randomUUID(),
            projectId: PID,
            supplierId: SID,
            supplierCode: 'S01',
            supplierName: '恒远矿机',
            supplierShortName: '恒远',
            participationStatus: 'active',
            statusReason: null,
            statusChangedBy: null,
            statusChangedAt: null,
            ownerUserId: null,
            ownerName: null,
            notes: null,
            sortOrder: 1,
            lockVersion: 1,
          },
          distinctEventKeys: ['E1'],
          rounds: [
            {
              invitation: {
                id: IID,
                projectId: PID,
                roundId: randomUUID(),
                eventKey: 'E1',
                roundTitle: '首轮',
                roundNo: 1,
                supplierId: SID,
                supplierCode: 'S01',
                supplierName: '恒远矿机',
                supplierShortName: '恒远',
                ownerUserId: null,
                ownerName: null,
                dueDate: null,
                status: 'responded',
                predecessorInvitationId: null,
                copiedFromScopeId: null,
                currentScopeCorrespondenceId: randomUUID(),
                currentScopeItemCount: 2,
                pendingDraftCount: 0,
                nextActionNote: null,
                nextActionOwner: null,
                lockVersion: 3,
                createdAt: '2026-12-20T00:00:00.000Z',
                updatedAt: '2026-12-24T00:00:00.000Z',
              },
              eventStage: 'active',
              eventStageLockVersion: 1,
              hasNextRound: false,
              docCount: 2,
              openClarificationCount: 0,
              totalClarificationCount: 0,
              hasDraft: false,
              versions: [
                {
                  proposalId: PR1,
                  proposalCode: 'S1',
                  proposalTitle: '主方案',
                  versionId: v1Rev2,
                  supplierVersionNo: 1,
                  entryRevision: 2,
                  isLatest: true,
                  currency: 'CNY',
                  minorUnit: 2,
                  headlineTotalMinor: '98000',
                  deltaMinorFromPrev: null,
                  deltaPercentFromPrev: null,
                  docCount: 2,
                  quoteDate: null,
                  createdAt: '2026-12-24T02:00:00.000Z',
                },
                {
                  proposalId: PR1,
                  proposalCode: 'S1',
                  proposalTitle: '主方案',
                  versionId: v1Rev1,
                  supplierVersionNo: 1,
                  entryRevision: 1,
                  isLatest: false,
                  currency: 'CNY',
                  minorUnit: 2,
                  headlineTotalMinor: '100000',
                  deltaMinorFromPrev: null,
                  deltaPercentFromPrev: null,
                  docCount: 2,
                  quoteDate: null,
                  createdAt: '2026-12-20T00:00:00.000Z',
                },
              ],
              latestHeadlineMinor: '98000',
              latestCurrency: 'CNY',
              latestMinorUnit: 2,
              deltaMinorFromPrevRound: null,
              deltaPercentFromPrevRound: null,
            },
          ],
          latestHeadlineMinor: '98000',
          latestCurrency: 'CNY',
          latestMinorUnit: 2,
          totalDocCount: 2,
          openClarificationCount: 0,
          allEventsEliminated: false,
        },
      ],
      getInvitationWorkspace: async () => {
        throw new Error('unused');
      },
    },
    { projectId: PID, limit: 20, correspondenceLimit: 30, clarificationLimit: 40, includeHandoffContext: false },
    CTX,
  );
  const parsed = z.object(InquiryWorkspaceOutput).strict().parse(res.structuredContent);
  const rd = parsed.suppliers[0].rounds[0];
  assert.equal(rd.latestVersionId, v1Rev2, 'entryRevision=2 isLatest=true 不得被后续 rev1 覆盖');
  assert.equal(rd.latestVersionsByProposal.length, 1);
  assert.equal(rd.latestVersionsByProposal[0].versionId, v1Rev2);
});

test('follow_list onlyOpenActions 排除历史轮/已锁定/已结束/已淘汰，且包含报价暂存草稿', async () => {
  const scopeId = randomUUID();
  const baseRow = {
    projectId: PID,
    project: '测试项目',
    supplierId: SID,
    supplier: '甲厂',
    eliminated: false,
    scopeId,
    eventKey: 'E1',
    roundId: randomUUID(),
    round: 1,
    title: '首轮',
    status: 'responded' as const,
    lockVersion: 1,
    due: null,
    locked: false,
    newer: false,
    quantities: {},
    quoteDraft: false,
    sent: {},
    ever: [],
    drafts: [],
    open: [],
    versions: [{ id: V1, version: 1, scopeId, files: true, items: ['it1'] }],
    recent: null,
  };
  const rows = [
    { ...baseRow, invitationId: 'hist', newer: true, status: 'sent_waiting' as const },
    { ...baseRow, invitationId: 'locked', locked: true, status: 'sent_waiting' as const },
    { ...baseRow, invitationId: 'closed', status: 'closed' as const },
    { ...baseRow, invitationId: 'eliminated-sup', eliminated: true, status: 'sent_waiting' as const },
    { ...baseRow, invitationId: 'quote-draft', quoteDraft: true },
    { ...baseRow, invitationId: 'winner', locked: true, listChanges: { pending: 1 } },
    { ...baseRow, invitationId: 'sent', locked: true, listChanges: { sent: 1 } },
    { ...baseRow, invitationId: 'loser', scopeId: randomUUID(), listChanges: {} },
    { ...baseRow, invitationId: 'history', newer: true, listChanges: { pending: 1 } },
  ];
  const res = await handleFollowList(
    {
      follow: async () => rows,
    },
    { projectId: PID, onlyOpenActions: true, limit: 25 },
    CTX,
  );
  const parsed = z.object(FollowListOutput).strict().parse(res.structuredContent);
  assert.deepEqual(
    parsed.items.map((x) => x.invitationId),
    ['quote-draft', 'winner', 'sent'],
  );
  assert.equal(parsed.items[0].quoteDraft, true);
  assert.equal(parsed.items[0].stageLabel, '待核报价');
  assert.equal(parsed.items[1].stageLabel, '清单有改');
  assert.equal(parsed.items[1].listChangeCount, 1);
  assert.equal(parsed.items[2].stageLabel, '已让重报');
  assert.equal(parsed.items[2].requoteSentCount, 1);

  const allRes = await handleFollowList(
    { follow: async () => rows },
    { projectId: PID, onlyOpenActions: false, limit: 25 },
    CTX,
  );
  const parsedAll = z.object(FollowListOutput).strict().parse(allRes.structuredContent);
  assert.equal(
    parsedAll.items.find((x) => x.invitationId === 'eliminated-sup')?.stageLabel,
    '已淘汰',
  );
});

test('review_tasks 显式返回 taskSource/issueKey/allowedActions，AI 不再盲猜工具', async () => {
  const res = await handleReviewTasks(
    {
      reviewTasks: async () => [
        {
          id: 't-audit',
          projectId: PID,
          invitationId: IID,
          supplierId: SID,
          supplierName: '甲厂',
          roundNo: 1,
          device: 'W3',
          scopeKind: 'design_institute',
          issueType: 'design_verify',
          question: '审标发现单位不一致',
          outboundSummary: null,
          supplierReplySummary: null,
          status: 'open',
          ownerUserId: null,
          ownerName: null,
          dueDate: null,
          sourceDocumentId: null,
          sourcePageRef: null,
          resolutionNote: null,
          resolvedBy: null,
          resolvedAt: null,
          lockVersion: 1,
          refs: [],
          createdAt: '2026-12-24T00:00:00.000Z',
          context: { issueKey: 'unit-w3', blocking: true, versionId: V1, pins: [] },
        },
        {
          id: 't-standalone',
          projectId: PID,
          invitationId: IID,
          supplierId: SID,
          supplierName: '甲厂',
          roundNo: 1,
          device: '',
          scopeKind: 'design_institute',
          issueType: 'design_verify',
          question: '设计院独立核实电机电压',
          outboundSummary: null,
          supplierReplySummary: null,
          status: 'open',
          ownerUserId: null,
          ownerName: null,
          dueDate: null,
          sourceDocumentId: null,
          sourcePageRef: null,
          resolutionNote: null,
          resolvedBy: null,
          resolvedAt: null,
          lockVersion: 1,
          refs: [],
          createdAt: '2026-12-24T00:00:00.000Z',
        },
      ],
    },
    { projectId: PID, limit: 20 },
    CTX,
  );
  const parsed = z.object(ReviewTasksOutput).strict().parse(res.structuredContent);
  const auditTask = parsed.items.find((x) => x.id === 't-audit')!;
  const standaloneTask = parsed.items.find((x) => x.id === 't-standalone')!;
  assert.equal(auditTask.taskSource, 'audit_review');
  assert.equal(auditTask.issueKey, 'unit-w3');
  assert.ok(auditTask.allowedActions.includes('clarification_action(verify)'));
  assert.ok(auditTask.allowedActions.includes('review_note_save(edit_task)'));
  assert.ok(!auditTask.allowedActions.includes('clarification_resolve'));
  assert.ok(!auditTask.allowedActions.some((a) => a.includes('review_task_action')));
  assert.equal(standaloneTask.taskSource, 'standalone');
  assert.ok(standaloneTask.allowedActions.includes('clarification_resolve'));
  assert.ok(standaloneTask.allowedActions.includes('review_note_save(edit_task)'));
  assert.ok(!standaloneTask.allowedActions.some((a) => a.includes('review_task_action')));
});

test('quote_get 支持 lineOffset 分页读取超 100 行大型报价明细', async () => {
  const lines = Array.from({ length: 120 }, (_, i) => ({
    id: `ln-${i + 1}`,
    proposalVersionId: V1,
    lineNo: i + 1,
    responseType: 'offered' as const,
    pricingRole: 'single_item' as const,
    bundleBreakable: 'unknown' as const,
    includedInQuoteLineId: null,
    supplierItemName: `设备-${i + 1}`,
    supplierSpecText: null,
    quantityRaw: '1',
    quantityNum: '1',
    unit: '台',
    unitPriceDecimal: '100',
    supplierLineTotalMinor: '10000',
    computedLineTotalMinor: '10000',
    hasLineCalcDiff: false,
    sourceDocumentId: null,
    sourcePageRef: null,
    techNote: null,
    deviationNote: null,
    conditionNote: null,
    deviationLevel: 'normal' as const,
    feeBindingMode: 'independent' as const,
    requiredWithQuoteLineId: null,
    itemLinks: [],
  }));
  const deps = {
    listProposalsByProject: async () => [
      {
        id: PR1,
        projectId: PID,
        invitationId: IID,
        proposalCode: 'S1',
        title: '主方案',
        description: null,
        supersedesProposalId: null,
        latestVersionId: V1,
        hasDraft: false,
        draftPayload: null,
        status: 'active' as const,
        lockVersion: 1,
        createdAt: '2026-12-24T00:00:00.000Z',
        versions: [
          {
            id: V1,
            projectId: PID,
            invitationId: IID,
            proposalId: PR1,
            supplierVersionNo: 1,
            entryRevision: 1,
            recordChangeReason: 'initial_quote' as const,
            recordChangeNote: null,
            supplierDocNo: null,
            triggerType: 'initial_quote' as const,
            basedOnScopeCorrespondenceId: null,
            primaryCorrespondenceId: null,
            quoteDate: null,
            validUntil: null,
            isExpired: false,
            deliveryTerms: null,
            currency: 'CNY',
            minorUnit: 2,
            coverTotalMinor: '1200000',
            computedLinesTotalMinor: '1200000',
            hasCoverDiff: false,
            taxMode: 'tax_included' as const,
            taxRate: '0.13',
            commercialTerms: {},
            commercialConditions: [],
            notes: null,
            completeness: {
              hasQuoteDoc: true,
              hasTechAgreementDoc: true,
              missingDocs: [],
              label: '资料齐全',
            },
            lines,
            documentLinks: [],
            createdAt: '2026-12-24T00:00:00.000Z',
          },
        ],
      },
    ],
  };
  const page1 = z
    .object(QuoteGetOutput)
    .strict()
    .parse((await handleQuoteGet(deps, { projectId: PID, versionId: V1, latestOnly: true, lineOffset: 0, lineLimit: 100 }, CTX)).structuredContent);
  assert.equal(page1.versions[0].lines.length, 100);
  assert.equal(page1.versions[0].linesTruncated, true);
  assert.equal(page1.versions[0].nextLineOffset, 100);

  const page2 = z
    .object(QuoteGetOutput)
    .strict()
    .parse((await handleQuoteGet(deps, { projectId: PID, versionId: V1, latestOnly: true, lineOffset: 100, lineLimit: 100 }, CTX)).structuredContent);
  assert.equal(page2.versions[0].lines.length, 20);
  assert.equal(page2.versions[0].lines[0].lineNo, 101);
  assert.equal(page2.versions[0].linesTruncated, false);
  assert.equal(page2.versions[0].nextLineOffset, null);
});

test('correspondence_record 返回新锁版本，quote_publish_verified 省略 proposalId 自动解析 S1', async () => {
  const corrRes = await handleCorrespondenceRecord(
    {
      undoSupplierUpdate: async () => {
        throw new Error('unused');
      },
      recordCorrespondence: async () => ({
        id: randomUUID(),
        projectId: PID,
        invitationId: IID,
        direction: 'inbound',
        eventType: 'supplier_update',
        deliveryStatus: 'received',
        prevScopeCorrespondenceId: null,
        pendingScopePayload: null,
        occurredAt: '2026-12-24T00:00:00.000Z',
        channel: 'wechat',
        actorName: '采购负责人',
        summary: '补交技术协议',
        detailNote: null,
        createdAt: '2026-12-24T00:00:00.000Z',
        documentIds: [DID],
        invitationLockVersion: 7,
      }),
    },
    {
      projectId: PID,
      invitationId: IID,
      action: 'record',
      direction: 'inbound',
      eventType: 'supplier_update',
      summary: '补交技术协议',
      idempotencyKey: 'corr-lock-1',
    },
    CTX,
  );
  const parsedCorr = z.object(CorrespondenceRecordOutput).strict().parse(corrRes.structuredContent);
  assert.equal(parsedCorr.invitationLockVersion, 7);

  let resolvedProposal = '';
  let readOnlyCalled = 0;
  let writeCreateCalled = 0;
  const pubRes = await handleQuotePublishVerified(
    {
      resolveActiveProposal: async () => {
        readOnlyCalled += 1;
        return { id: PR1 };
      },
      resolveOrCreateDefaultProposal: async () => {
        writeCreateCalled += 1;
        throw new Error('preview 模式严禁调用隐式建方案的写路径');
      },
      publishVersion: async (_pid, propId) => {
        resolvedProposal = propId;
        return {
          preview: true,
          originalStatus: 'unregistered',
          versionId: '',
          supplierVersionNo: 1,
          entryRevision: 1,
          lineCount: 2,
          replayed: false,
        };
      },
      createPreview: async () => ({
        previewToken: 'prv_auto_s1',
        payloadHash: 'a'.repeat(64),
        expiresAt: '2026-12-25T01:00:00.000Z',
        operationType: 'quote_publish_verified',
      }),
    },
    {
      projectId: PID,
      invitationId: IID,
      mode: 'preview',
      handoffPackage: { lines: [], currency: 'CNY' },
    },
    CTX,
  );
  const parsedPub = z.object(QuotePublishVerifiedOutput).strict().parse(pubRes.structuredContent);
  assert.equal(readOnlyCalled, 1, '省略 proposalId 时必须走只读 resolveActiveProposal');
  assert.equal(writeCreateCalled, 0, 'preview 模式绝不得触发 resolveOrCreateDefaultProposal 写库');
  assert.equal(resolvedProposal, PR1);
  assert.equal(parsedPub.proposalId, PR1);

  // 首报无方案时，只读 resolveActiveProposal 报错并提示先调用 proposal_create
  await assert.rejects(
    handleQuotePublishVerified(
      {
        resolveActiveProposal: async () => {
          throw new ConflictException('该询价邀请尚无报价方案，首报请先调用 proposal_create 建立 S1 主报价方案');
        },
        publishVersion: async () => {
          throw new Error('不应进入 publishVersion');
        },
        createPreview: async () => {
          throw new Error('不应进入 createPreview');
        },
      },
      {
        projectId: PID,
        invitationId: IID,
        mode: 'preview',
        handoffPackage: { lines: [], currency: 'CNY' },
      },
      CTX,
    ),
    /proposal_create/,
  );
});

function loadNestControllerSources() {
  return registerHooks({
    load(url, context, next) {
      if (!url.startsWith('file:') || !url.endsWith('.ts') || url.includes('/node_modules/')) {
        return next(url, context);
      }
      const source = transformSync(readFileSync(fileURLToPath(url), 'utf8'), {
        swcrc: false,
        configFile: false,
        module: { type: 'commonjs' },
        jsc: {
          target: 'es2022',
          parser: { syntax: 'typescript', decorators: true },
          transform: { legacyDecorator: true, decoratorMetadata: true },
        },
      }).code;
      return { shortCircuit: true, format: 'commonjs', source };
    },
  });
}

test('ResponsesController.publishVersion 携带 receipt 且 previewReceipt=undefined 时无凭证一律拒绝，持凭证强制走 atomicPreview', async () => {
  const hooks = loadNestControllerSources();
  try {
    const { ResponsesController } = createRequire(import.meta.url)(
      '@server/modules/responses/responses.controller',
    );
    let publishCalls = 0;
    let capturedAtomicPreview: Record<string, unknown> | undefined;
    let createPreviewCalls = 0;
    const mockResponsesService = {
      publishVersion: async (
        _pid: string,
        _propId: string,
        _dto: PublishProposalVersionRequest,
        _actor: unknown,
        atomicPreview?: Record<string, unknown>,
      ) => {
        publishCalls += 1;
        capturedAtomicPreview = atomicPreview;
        return {
          versionId: V1,
          supplierVersionNo: 1,
          entryRevision: 1,
          lineCount: 1,
          replayed: false,
        };
      },
    };
    const mockOperationReceipts = {
      createPreview: async () => {
        createPreviewCalls += 1;
        return {
          previewToken: 'prv_ctrl_1',
          payloadHash: 'b'.repeat(64),
          expiresAt: '2027-01-01T00:00:00.000Z',
          operationType: 'quote_publish_verified',
        };
      },
    };
    const ctrl = new ResponsesController(mockResponsesService, mockOperationReceipts);
    const req = {
      userContext: { userId: 'u_audit', userName: '采购负责人' },
    } as unknown as Request;
    const baseReceiptDto = {
      currency: 'CNY',
      lines: [],
      receipt: {
        invitationLock: 1,
        documents: [],
        origins: [],
        fields: [],
        issues: [],
        suggestions: [],
      },
    } as unknown as PublishProposalVersionRequest;

    // 1) previewReceipt: undefined 且无 previewToken/idempotencyKey -> 必须抛出 BadRequestException，绝不绕过直接写库！
    await assert.rejects(
      () => ctrl.publishVersion(req, PID, PR1, { ...baseReceiptDto, previewReceipt: undefined }),
      (err: unknown) => err instanceof BadRequestException && /previewToken/.test(err.message),
    );
    assert.equal(publishCalls, 0, '缺失预演凭证时不得调用 responsesService.publishVersion');

    // 2) previewReceipt: false 且缺少 idempotencyKey -> 同样必须抛出 BadRequestException
    await assert.rejects(
      () =>
        ctrl.publishVersion(req, PID, PR1, {
          ...baseReceiptDto,
          previewReceipt: false,
          previewToken: 'prv_only',
        }),
      (err: unknown) => err instanceof BadRequestException && /idempotencyKey/.test(err.message),
    );
    assert.equal(publishCalls, 0);

    // 3) previewReceipt: undefined 但同时提供 previewToken & idempotencyKey -> 必须带 atomicPreview 调用 publishVersion
    await ctrl.publishVersion(req, PID, PR1, {
      ...baseReceiptDto,
      previewReceipt: undefined,
      previewToken: 'prv_valid_1',
      idempotencyKey: 'idem_valid_1',
    });
    assert.equal(publishCalls, 1);
    assert.equal(capturedAtomicPreview?.previewToken, 'prv_valid_1');
    assert.equal(capturedAtomicPreview?.commitIdempotencyKey, 'idem_valid_1');
    assert.equal(capturedAtomicPreview?.operationType, 'quote_publish_verified');
    assert.match(String(capturedAtomicPreview?.payloadHash ?? ''), /^[a-f0-9]{64}$/);

    // 4) previewReceipt: true -> 走 dry-run + createPreview
    const prevOut = await ctrl.publishVersion(req, PID, PR1, {
      ...baseReceiptDto,
      previewReceipt: true,
    });
    assert.equal(createPreviewCalls, 1);
    assert.equal(prevOut.previewToken, 'prv_ctrl_1');
  } finally {
    hooks.deregister();
  }
});

test('手录核对允许原表 1 行展开为多条系统明细，但仍严格拦截总价不符', () => {
  const dto = {
    manualCheck: { rowCount: 1, totalMinor: '80000000' },
    documentLinks: [{ documentId: DID, purposes: ['quote'] }],
    lines: [
      {
        id: 'host-1',
        lineNo: 1,
        responseType: 'offered',
        pricingRole: 'bundle_total',
        supplierItemName: '浮选机整套',
        supplierLineTotalMinor: '80000000',
        itemLinks: [{ projectItemId: randomUUID(), coverageRole: 'supply_primary' }],
      },
      {
        id: 'sub-1',
        lineNo: 2,
        responseType: 'offered',
        pricingRole: 'included_in_line',
        includedInQuoteLineId: 'host-1',
        supplierItemName: '配套电机',
        itemLinks: [{ projectItemId: randomUUID(), coverageRole: 'supply_included' }],
      },
    ],
  } as unknown as PublishProposalVersionRequest;
  verifyManual(dto);
  assert.throws(
    () => verifyManual({ ...dto, manualCheck: { rowCount: 1, totalMinor: '79000000' } }),
    /合计不符/,
  );
  assert.throws(
    () => verifyManual({ ...dto, manualCheck: { rowCount: 0, totalMinor: '80000000' } }),
    /原表行数/,
  );
});
