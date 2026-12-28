import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { z } from 'zod';
import type { McpContext } from '@lark-apaas/fullstack-nestjs-core';
import { McpDomainError } from '@server/mcp/mcp-context';
import {
  ItemSearchOutput,
  ProjectOverviewOutput,
  SearchProjectsOutput,
  SupplierSearchOutput,
  handleItemSearch,
  handleProjectOverview,
  handleProjectSearch,
  handleSupplierSearch,
} from '@server/mcp/handlers/projects.handler';
import {
  DocumentListOutput,
  FollowListOutput,
  InquiryWorkspaceOutput,
  ScopeGetOutput,
  handleDocumentList,
  handleFollowList,
  handleInquiryWorkspace,
  handleScopeGet,
} from '@server/mcp/handlers/sourcing.handler';
import {
  OperationStatusOutput,
  QuoteGetOutput,
  QuoteVerifyOutput,
  ReviewTasksOutput,
  handleOperationStatus,
  handleQuoteGet,
  handleQuoteVerify,
  handleReviewTasks,
} from '@server/mcp/handlers/evaluation.handler';
import {
  PackageListOutput,
  handlePackageList,
} from '@server/mcp/handlers/crud.handler';

const PID = '11111111-1111-4111-8111-111111111111';
const IID = '22222222-2222-4222-8222-222222222222';
const CID = '33333333-3333-4333-8333-333333333333';
const SID = '44444444-4444-4444-8444-444444444444';
const PRID = '55555555-5555-4555-8555-555555555555';
const VID = '66666666-6666-4666-8666-666666666666';
const DID = '77777777-7777-4777-8777-777777777777';

const CTX: McpContext = {
  user: { userId: 'ou_test_01', userName: '张明', env: 'preview' },
};

test('Phase 2: all 13 read-only MCP handlers satisfy strict outputSchema contracts and error mapping', async () => {
  // 1. project_search
  const pSearch = await handleProjectSearch(
    {
      listProjects: async () => [],
      getCallerCapabilities: async () => ({
        canMaintainSuppliers: true,
        membershipsByProjectId: new Map(),
      }),
    },
    { limit: 10 },
    CTX,
  );
  z.object(SearchProjectsOutput).strict().parse(pSearch.structuredContent);

  // 2. project_overview
  const pOv = await handleProjectOverview(
    {
      getProjectOverview: async () => ({
        projectId: PID,
        projectCode: 'QY01',
        projectName: '测试选厂',
        summary: {
          totalDemandItems: 10,
          totalMainDemandItems: 8,
          totalSubDemandItems: 2,
          totalGroupItems: 1,
          invitedUniqueSuppliers: 3,
          activeInvitations: 3,
          invitationsWithAttachments: 2,
          invitationsQuotedCurrentScope: 2,
          verifiedInvitations: 1,
          heldInvitations: 0,
          invitationsTechAcceptable: 1,
          openClarifications: 4,
          overdueInvitations: 0,
          validComparisonScenarios: 1,
        },
        invitations: [
          {
            invitationId: IID,
            roundId: CID,
            eventKey: 'EV-1',
            roundTitle: '一轮',
            roundNo: 1,
            supplierId: SID,
            supplierName: '甲厂全称',
            supplierShortName: '甲厂',
            status: 'responded',
            ownerName: '张明',
            dueDate: '2026-12-30',
            isOverdue: false,
            scopeItemCount: 5,
            pendingDraftCount: 0,
            hasInboundAttachments: true,
            latestAttachmentAt: '2026-12-20T00:00:00.000Z',
            hasStructuredQuoteForCurrentScope: true,
            originalStatus: 'verified',
            latestVersionLabel: 'v1',
            latestVersionMissingDocs: ['技术协议'],
            latestTechVerdict: null,
            techVerdictStale: false,
            openClarificationCount: 1,
            waitingOn: 'supplier',
            waitingOnLabel: '等厂家回复',
            currentBlocker: '缺技术协议',
            nextActionNote: null,
            nextActionOwner: null,
            packageNames: ['破碎包'],
          },
        ],
        packageSchedule: [
          {
            packageId: CID,
            planId: CID,
            planName: '默认',
            packageCode: 'P1',
            packageName: '破碎包',
            ownerName: '张明',
            targetDueDate: null,
            demandItemCount: 5,
            invitedSupplierCount: 2,
            receivedAttachmentSupplierCount: 1,
            quotedCurrentScopeSupplierCount: 1,
            techAcceptableSupplierCount: 0,
            openClarificationCount: 1,
            overdueInvitationCount: 0,
            hasValidComparisonScenario: false,
            topBlocker: '缺技术协议',
          },
        ],
      }),
      assertProjectAccess: async () => ({
        role: 'owner',
        canWrite: true,
        canViewPrice: true,
      }),
    },
    { projectId: PID, includeEliminated: false, invitationLimit: 20 },
    CTX,
  );
  const parsedOv = z.object(ProjectOverviewOutput).strict().parse(pOv.structuredContent);
  assert.equal(parsedOv.invitations[0].latestVersionMissingDocs[0], '技术协议');
  assert.equal(parsedOv.summary.totalGroupItems, 1);

  // 3. supplier_search
  const supRes = await handleSupplierSearch(
    {
      listSuppliers: async () => [
        {
          id: SID,
          code: 'SUP-01',
          name: '中科矿机有限公司',
          shortName: '中科',
          contacts: [{ name: '张工', role: '技术', phone: '13800000000' }],
          capabilities: ['破碎机'],
          notes: null,
          status: 'active',
          lockVersion: 1,
          createdAt: '2026-12-01T00:00:00.000Z',
          updatedAt: '2026-12-01T00:00:00.000Z',
        },
      ],
    },
    { keyword: '中科', limit: 10 },
    CTX,
  );
  z.object(SupplierSearchOutput).strict().parse(supRes.structuredContent);

  // 4. item_search
  const itemRes = await handleItemSearch(
    {
      listItems: async () => [
        {
          id: CID,
          projectId: PID,
          itemCode: 'W3',
          itemKind: 'demand',
          parentId: null,
          categoryPath: '破碎工段',
          tags: ['主机'],
          sortOrder: 1,
          status: 'active',
          currentRevisionId: VID,
          lockVersion: 2,
          createdAt: '2026-12-01T00:00:00.000Z',
          currentRevision: {
            id: VID,
            projectItemId: CID,
            revisionNo: 1,
            name: '圆锥破碎机',
            modelSpec: 'HP300',
            quantityRaw: '2 台',
            quantityNum: '2',
            unit: '台',
            operatingConditions: '硬岩',
            specs: [{ name: '功率', value: '220', unit: 'kW', section: '参数' }],
            notes: null,
            changeReason: null,
            createdAt: '2026-12-01T00:00:00.000Z',
          },
          progress: { sent: 3, quoted: 2, pending: false },
        },
      ],
    },
    { projectId: PID, keyword: 'W3', onlyUnquoted: false, limit: 20 },
    CTX,
  );
  z.object(ItemSearchOutput).strict().parse(itemRes.structuredContent);

  // 5. inquiry_workspace (tree & single invitation)
  const wsTree = await handleInquiryWorkspace(
    {
      getWorkbenchTree: async () => [],
      getInvitationWorkspace: async () => {
        throw new NotFoundException('不存在');
      },
    },
    { projectId: PID, limit: 10, correspondenceLimit: 30, clarificationLimit: 40, includeHandoffContext: false },
    CTX,
  );
  z.object(InquiryWorkspaceOutput).strict().parse(wsTree.structuredContent);

  // 6. scope_get
  const scRes = await handleScopeGet(
    {
      getScopeSnapshot: async () => ({
        correspondenceId: CID,
        prevScopeCorrespondenceId: null,
        evaluationBasis: 'performance',
        items: [
          {
            id: VID,
            correspondenceId: CID,
            projectItemId: CID,
            itemCode: 'W3',
            itemKind: 'demand',
            itemRole: 'main',
            assemblyGroup: '破碎成套机组',
            itemRequirementRevisionId: VID,
            revisionNo: 1,
            snapshotName: '圆锥破碎机',
            snapshotModelSpec: 'HP300',
            snapshotQuantityRaw: '2 台',
            snapshotQuantityNum: '2',
            snapshotUnit: '台',
            snapshotOperatingConditions: null,
            sourcePackageId: null,
            sourcePackageName: '破碎包',
            changeKind: 'initial',
            hasNewerItemRevision: false,
            latestRevisionNo: 1,
          },
        ],
        removedItemIds: [],
      }),
    },
    { projectId: PID, correspondenceId: CID, limit: 20 },
    CTX,
  );
  const parsedSc = z.object(ScopeGetOutput).strict().parse(scRes.structuredContent);
  assert.equal(parsedSc.items[0].itemRole, 'main');
  assert.equal(parsedSc.items[0].assemblyGroup, '破碎成套机组');

  // 7. follow_list
  const flRes = await handleFollowList(
    { follow: async () => [] },
    { projectId: PID, onlyOpenActions: false, limit: 20 },
    CTX,
  );
  z.object(FollowListOutput).strict().parse(flRes.structuredContent);

  // 8. document_list
  const docRes = await handleDocumentList(
    {
      listByProject: async () => [
        {
          id: CID,
          projectId: PID,
          supplierId: SID,
          fileName: '报价单.pdf',
          fileExt: 'pdf',
          fileSize: 1024,
          storageType: 'dataloom',
          bucketId: null,
          storagePath: null,
          fileUrl: null,
          containsPrice: true,
          contentSha256: 'a'.repeat(64),
          hasPagePreview: true,
          uploadedBy: 'ou_test_01',
          uploadedByName: '张明',
          notes: null,
          createdAt: '2026-12-20T00:00:00.000Z',
          links: [
            {
              id: VID,
              documentId: CID,
              purposes: ['quote'],
              itemRequirementRevisionId: null,
              correspondenceId: null,
              proposalVersionId: VID,
              clarificationId: null,
              packageId: null,
              projectOnly: false,
            },
          ],
        },
      ],
    },
    { projectId: PID, purpose: 'quote', limit: 20 },
    CTX,
  );
  z.object(DocumentListOutput).strict().parse(docRes.structuredContent);

  // 9. quote_get
  const qGet = await handleQuoteGet(
    { listProposalsByProject: async () => [] },
    { projectId: PID, latestOnly: true, lineLimit: 20 },
    CTX,
  );
  z.object(QuoteGetOutput).strict().parse(qGet.structuredContent);

  // 10. quote_verify (including PRICE_ACCESS_DENIED mapping)
  const qVer = await handleQuoteVerify(
    {
      verifyQuoteVersions: async () => [
        {
          proposalId: PRID,
          versionId: VID,
          invitationId: IID,
          previousVersionId: CID,
          primaryCorrespondenceId: SID,
          requestId: null,
          triggerType: 'supplier_voluntary_revision',
          recordChangeReason: 'doc_supplement',
          recordChangeNote: '补齐参数',
          documentOrigins: [{ documentId: DID, sha256: 'a'.repeat(64), purposes: ['quote'],
            origin: 'carried', correspondenceId: null, fromVersionId: CID }],
          supplierName: '中科',
          proposalCode: 'A',
          supplierVersionNo: 1,
          entryRevision: 1,
          isLatest: true,
          currency: 'CNY',
          minorUnit: 2,
          coverTotalMinor: '100000',
          computedLinesTotalMinor: '100000',
          lineCount: 1,
          hasQuoteDoc: true,
          hasTechAgreementDoc: false,
          hasOriginalReceipt: true,
          hasVerifiedReceipt: true,
          openBlockingIssueCount: 1,
          integrityHold: null,
          verificationStatus: 'verified_missing_tech',
          documents: [],
        },
      ],
    },
    { projectId: PID, latestOnly: true },
    CTX,
  );
  const verified = z.object(QuoteVerifyOutput).strict().parse(qVer.structuredContent).items[0];
  assert.equal(verified.documentOrigins?.[0].fromVersionId, verified.previousVersionId);
  assert.equal(verified.recordChangeNote, '补齐参数');
  assert.equal(verified.triggerType, 'supplier_voluntary_revision');

  await assert.rejects(
    () =>
      handleQuoteVerify(
        {
          verifyQuoteVersions: async () => {
            throw new ForbiddenException('当前账号无报价金额查看权限');
          },
        },
        { projectId: PID, latestOnly: true },
        CTX,
      ),
    (err: unknown) => err instanceof McpDomainError && err.code === 'PRICE_ACCESS_DENIED',
  );

  // 11. review_tasks
  const rtRes = await handleReviewTasks(
    {
      reviewTasks: async () => [
        {
          id: CID,
          projectId: PID,
          invitationId: IID,
          supplierId: SID,
          supplierName: '中科',
          roundNo: 1,
          device: 'W3 浓缩机',
          scopeKind: 'supplier',
          issueType: 'technical',
          question: '请确认 W3 溢流固含保证值。',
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
          createdAt: '2026-12-22T00:00:00.000Z',
          context: {
            versionId: VID,
            fieldId: 'f_w3_perf',
            title: 'W3 未明确溢流固含保证值',
            guidance: '要求厂家按实际工况书面补充溢流固含保证指标',
            blocking: true,
            wholeOffer: false,
            itemCodes: ['QY-WKCL-NMJ-W3'],
            pins: [],
          },
        },
      ],
    },
    { projectId: PID, status: 'all_open', limit: 20 },
    CTX,
  );
  const parsedRt = z.object(ReviewTasksOutput).strict().parse(rtRes.structuredContent);
  assert.equal(parsedRt.items[0].fieldId, 'f_w3_perf');
  assert.equal(parsedRt.items[0].guidance, '要求厂家按实际工况书面补充溢流固含保证指标');

  // 12. package_list (new readonly tool; comparison_evaluate intentionally removed from MCP)
  const pkgRes = await handlePackageList(
    {
      listPlans: async () => [
        {
          id: CID,
          projectId: PID,
          name: '默认分包方案',
          description: null,
          isDefault: true,
          status: 'active',
          packages: [
            {
              id: DID,
              projectId: PID,
              planId: CID,
              code: 'PKG-01',
              name: '破碎包',
              ownerUserId: null,
              ownerName: '采购负责人',
              targetDueDate: '2026-12-30',
              notes: null,
              sortOrder: 10,
              itemIds: [IID],
            },
          ],
        },
      ],
    },
    { projectId: PID },
    CTX,
  );
  const parsedPkg = z.object(PackageListOutput).strict().parse(pkgRes.structuredContent);
  assert.equal(parsedPkg.totalPlans, 1);
  assert.equal(parsedPkg.plans[0].packages[0].code, 'PKG-01');

  // 13. operation_status
  const opRes = await handleOperationStatus(
    {
      queryOperationStatus: async () => ({ found: false, items: [] }),
    },
    { projectId: PID, idempotencyKey: 'missing-key', limit: 10 },
    CTX,
  );
  z.object(OperationStatusOutput).strict().parse(opRes.structuredContent);
});

test('Phase 2: both consolidated embedded MCP skills exist with matching YAML frontmatter and zero comparison-award skill', () => {
  const expected = [
    'procurement-workbench',
    'quotation-lifecycle',
  ];
  const root = path.resolve(process.cwd(), 'server/mcp/skills');
  for (const dir of expected) {
    const raw = fs.readFileSync(path.join(root, dir, 'SKILL.md'), 'utf8');
    assert.match(raw, new RegExp(`^---\\nname: ${dir}\\ndescription: .+\\n---`, 'm'));
  }
  for (const removed of [
    'procurement-overview',
    'requirements-inquiry',
    'quotation-receipt',
    'clarification-review',
    'comparison-award',
  ]) {
    assert.equal(fs.existsSync(path.join(root, removed)), false, `${removed} 应已移除`);
  }
});
