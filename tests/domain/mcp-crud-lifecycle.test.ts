import test from 'node:test';
import assert from 'node:assert/strict';
import { z } from 'zod';
import type { McpContext } from '@lark-apaas/fullstack-nestjs-core';
import { McpDomainError } from '@server/mcp/mcp-context';
import {
  DocumentDeleteOutput,
  InquiryInviteOutput,
  InquiryManageOutput,
  InquiryNextRoundOutput,
  ItemImportBatchOutput,
  PackageManageOutput,
  ProjectDeleteOutput,
  ProjectSaveOutput,
  ProposalCreateOutput,
  SupplierDeleteOutput,
  SupplierSaveOutput,
  handleDocumentDelete,
  handleInquiryInvite,
  handleInquiryManage,
  handleInquiryNextRound,
  handleItemImportBatch,
  handlePackageManage,
  handleProjectDelete,
  handleProjectSave,
  handleProposalCreate,
  handleSupplierDelete,
  handleSupplierSave,
} from '@server/mcp/handlers/crud.handler';
import { handleItemSaveRevision, ItemSaveRevisionOutput } from '@server/mcp/handlers/writes.handler';

const PID = '11111111-1111-4111-8111-111111111111';
const SID = '22222222-2222-4222-8222-222222222222';
const IID = '33333333-3333-4333-8333-333333333333';
const RID = '44444444-4444-4444-8444-444444444444';
const ITEM_ID = '55555555-5555-4555-8555-555555555555';
const PLAN_ID = '66666666-6666-4666-8666-666666666666';
const PKG_ID = '77777777-7777-4777-8777-777777777777';
const DOC_ID = '88888888-8888-4888-8888-888888888888';
const PROP_ID = '99999999-9999-4999-8999-999999999999';

const CTX: McpContext = {
  user: { userId: 'ou_admin_1', userName: '采购负责人', env: 'preview' },
};

test('MCP CRUD: project / supplier / item import / package / inquiry / proposal / document delete strict contracts', async () => {
  // 1. project_save create & update + project_delete
  const pCreate = await handleProjectSave(
    {
      createProject: async (dto) => ({
        id: PID,
        code: dto.code,
        name: dto.name,
        description: dto.description ?? null,
        defaultCurrency: dto.defaultCurrency ?? 'CNY',
        status: 'active',
        ownerUserId: 'ou_admin_1',
        ownerName: '采购负责人',
        lockVersion: 1,
        createdAt: '2026-12-22T00:00:00Z',
        updatedAt: '2026-12-22T00:00:00Z',
      }),
      updateProject: async () => {
        throw new Error('unused');
      },
    },
    { code: 'TEST01', name: '选厂测试项目', defaultCurrency: 'CNY' },
    CTX,
  );
  assert.equal(z.object(ProjectSaveOutput).strict().parse(pCreate.structuredContent).mode, 'created');

  await assert.rejects(
    () =>
      handleProjectSave(
        { createProject: async () => { throw new Error('unused'); }, updateProject: async () => { throw new Error('unused'); } },
        { projectId: PID, name: '缺少锁版本' },
        CTX,
      ),
    (e: unknown) => e instanceof McpDomainError && e.code === 'INVALID_INPUT',
  );

  const pDel = await handleProjectDelete(
    { deleteProject: async () => ({ deleted: true }) },
    { projectId: PID },
    CTX,
  );
  assert.equal(z.object(ProjectDeleteOutput).strict().parse(pDel.structuredContent).deleted, true);

  // 2. supplier_save & supplier_delete
  const sCreate = await handleSupplierSave(
    {
      createSupplier: async (dto) => ({
        id: SID,
        code: dto.code,
        name: dto.name,
        shortName: dto.shortName ?? null,
        contacts: dto.contacts ?? [],
        capabilities: dto.capabilities ?? [],
        notes: dto.notes ?? null,
        status: 'active',
        lockVersion: 1,
        createdAt: '2026-12-22T00:00:00Z',
        updatedAt: '2026-12-22T00:00:00Z',
      }),
      updateSupplier: async () => {
        throw new Error('unused');
      },
    },
    { code: 'SUP-T1', name: '测试矿机厂', shortName: '测试矿机', contacts: [{ name: '王工', phone: '13800001111' }] },
    CTX,
  );
  assert.equal(z.object(SupplierSaveOutput).strict().parse(sCreate.structuredContent).mode, 'created');

  const sDel = await handleSupplierDelete(
    { deleteOrArchiveSupplier: async (id) => ({ mode: 'archived', supplierId: id }) },
    { supplierId: SID },
    CTX,
  );
  assert.equal(z.object(SupplierDeleteOutput).strict().parse(sDel.structuredContent).mode, 'archived');

  // 3. item_save_revision metadataOnly + item_import_batch commit
  const metaOut = await handleItemSaveRevision(
    {
      saveItemRevision: async () => {
        throw new Error('must route to updateItemMetadata');
      },
      updateItemMetadata: async (_pid, id, dto) => ({
        id,
        projectId: PID,
        parentId: null,
        itemCode: dto.itemCode ?? 'M1',
        itemKind: 'demand',
        categoryPath: '破碎段',
        tags: [],
        sortOrder: 10,
        status: dto.status ?? 'inactive',
        currentRevisionId: null,
        lockVersion: 2,
        currentRevision: null,
        createdAt: '2026-12-22T00:00:00Z',
        updatedAt: '2026-12-22T00:00:00Z',
      }),
    },
    {
      projectId: PID,
      itemId: ITEM_ID,
      expectedLockVersion: 1,
      status: 'inactive',
      metadataOnly: true,
      idempotencyKey: 'meta-1',
    },
    CTX,
  );
  assert.equal(z.object(ItemSaveRevisionOutput).strict().parse(metaOut.structuredContent).status, 'inactive');

  const impOut = await handleItemImportBatch(
    {
      previewStandardExcel: async () => {
        throw new Error('unused');
      },
      commitImportItems: async () => ({ createdCount: 2, skippedCount: 0, itemIds: [ITEM_ID] }),
    },
    {
      projectId: PID,
      mode: 'commit',
      rows: [{ itemCode: 'P1', name: '颚式破碎机', quantityNum: '1', unit: '台' }],
      idempotencyKey: 'imp-1',
    },
    CTX,
  );
  assert.equal(z.object(ItemImportBatchOutput).strict().parse(impOut.structuredContent).createdCount, 2);

  // 4. package_manage create_plan / create_package / update_items / delete_package
  const pkgOut = await handlePackageManage(
    {
      createPlan: async () => ({
        id: PLAN_ID,
        projectId: PID,
        name: '方案A',
        description: null,
        isDefault: true,
        status: 'active',
        packages: [],
      }),
      createPackage: async () => ({
        id: PKG_ID,
        projectId: PID,
        planId: PLAN_ID,
        code: 'PKG-1',
        name: '破碎包',
        ownerUserId: null,
        ownerName: '采购负责人',
        targetDueDate: null,
        notes: null,
        sortOrder: 10,
        itemIds: [ITEM_ID],
      }),
      updatePackageItems: async () => ({
        id: PKG_ID,
        projectId: PID,
        planId: PLAN_ID,
        code: 'PKG-1',
        name: '破碎包',
        ownerUserId: null,
        ownerName: '采购负责人',
        targetDueDate: null,
        notes: null,
        sortOrder: 10,
        itemIds: [ITEM_ID],
      }),
      deletePackage: async () => ({ deleted: true }),
    },
    { projectId: PID, action: 'create_package', planId: PLAN_ID, code: 'PKG-1', name: '破碎包', itemIds: [ITEM_ID] },
    CTX,
  );
  assert.equal(z.object(PackageManageOutput).strict().parse(pkgOut.structuredContent).code, 'PKG-1');

  // 5. inquiry_invite (including includeAllActiveItems + occurredAt passthrough) + inquiry_next_round + inquiry_manage
  let seenInviteDto: Record<string, unknown> | undefined;
  const invOut = await handleInquiryInvite(
    {
      createRfqAndInvite: async (_pid, dto) => {
        seenInviteDto = dto as unknown as Record<string, unknown>;
        return {
          round: {
            id: RID,
            projectId: PID,
            eventKey: 'EVT-1',
            title: '破碎首轮询价',
            roundNo: 1,
            sourcePackageId: PKG_ID,
            status: 'active',
            notes: null,
            createdAt: '2026-12-22T00:00:00Z',
          },
          invitations: [
            {
              id: IID,
              projectId: PID,
              roundId: RID,
              eventKey: 'EVT-1',
              roundTitle: '破碎首轮询价',
              roundNo: 1,
              supplierId: SID,
              supplierCode: 'SUP-T1',
              supplierName: '测试矿机厂',
              supplierShortName: '测试矿机',
              ownerUserId: 'ou_admin_1',
              ownerName: '采购负责人',
              dueDate: '2026-12-30',
              status: 'sent_waiting',
              predecessorInvitationId: null,
              copiedFromScopeId: null,
              currentScopeCorrespondenceId: DOC_ID,
              currentScopeItemCount: 1,
              pendingDraftCount: 0,
              nextActionNote: null,
              nextActionOwner: null,
              lockVersion: 1,
              createdAt: '2026-12-22T00:00:00Z',
              updatedAt: '2026-12-22T00:00:00Z',
            },
          ],
          replayed: false,
        };
      },
    },
    {
      projectId: PID,
      title: '破碎首轮询价',
      supplierIds: [SID],
      includeAllActiveItems: true,
      occurredAt: '2026-12-20T09:00:00+08:00',
      notifyImmediately: true,
      idempotencyKey: 'inv-1',
    },
    CTX,
  );
  assert.equal(z.object(InquiryInviteOutput).strict().parse(invOut.structuredContent).round.roundNo, 1);
  assert.equal(seenInviteDto?.includeAllActiveItems, true);
  assert.equal(seenInviteDto?.occurredAt, '2026-12-20T09:00:00+08:00');

  const r2Out = await handleInquiryNextRound(
    {
      openNextRound: async () => ({
        round: {
          id: RID,
          projectId: PID,
          eventKey: 'EVT-1',
          title: '第 2 轮澄清后重报',
          roundNo: 2,
          sourcePackageId: PKG_ID,
          status: 'active',
          notes: null,
          createdAt: '2026-12-22T00:00:00Z',
        },
        invitations: [],
        replayed: false,
      }),
    },
    {
      projectId: PID,
      sourceRoundId: RID,
      entries: [{ sourceInvitationId: IID }],
      notifyImmediately: true,
      idempotencyKey: 'r2-1',
    },
    CTX,
  );
  assert.equal(z.object(InquiryNextRoundOutput).strict().parse(r2Out.structuredContent).round.roundNo, 2);

  const mngOut = await handleInquiryManage(
    {
      updateInvitationMeta: async () => ({
        id: IID,
        projectId: PID,
        roundId: RID,
        eventKey: 'EVT-1',
        roundTitle: '破碎首轮询价',
        roundNo: 1,
        supplierId: SID,
        supplierCode: 'SUP-T1',
        supplierName: '测试矿机厂',
        supplierShortName: null,
        ownerUserId: null,
        ownerName: '采购负责人',
        dueDate: '2026-12-31',
        status: 'sent',
        predecessorInvitationId: null,
        copiedFromScopeId: null,
        currentScopeCorrespondenceId: null,
        currentScopeItemCount: 1,
        pendingDraftCount: 0,
        nextActionNote: '跟进报价',
        nextActionOwner: '采购负责人',
        lockVersion: 2,
        createdAt: '2026-12-22T00:00:00Z',
        updatedAt: '2026-12-22T00:00:00Z',
      }),
      updateProjectSupplier: async () => { throw new Error('unused'); },
      updateEventSupplier: async () => { throw new Error('unused'); },
      savePendingScopeDraft: async () => { throw new Error('unused'); },
      confirmScopeChange: async () => { throw new Error('unused'); },
      notice: async () => { throw new Error('unused'); },
    },
    { projectId: PID, action: 'update_invitation', invitationId: IID, dueDate: '2026-12-31', expectedLockVersion: 1 },
    CTX,
  );
  assert.equal(z.object(InquiryManageOutput).strict().parse(mngOut.structuredContent).resultId, IID);

  // 6. proposal_create & document_delete
  const propOut = await handleProposalCreate(
    {
      createProposal: async () => ({
        id: PROP_ID,
        projectId: PID,
        invitationId: IID,
        proposalCode: 'A',
        title: '主方案',
        description: null,
        supersedesProposalId: null,
        latestVersionId: null,
        hasDraft: false,
        draftPayload: null,
        status: 'active',
        lockVersion: 1,
        versions: [],
        createdAt: '2026-12-22T00:00:00Z',
      }),
    },
    { projectId: PID, invitationId: IID, title: '主方案' },
    CTX,
  );
  assert.equal(z.object(ProposalCreateOutput).strict().parse(propOut.structuredContent).id, PROP_ID);

  const docDelOut = await handleDocumentDelete(
    { deleteDocument: async (id) => ({ deleted: true, documentId: id }) },
    { documentId: DOC_ID },
    CTX,
  );
  assert.equal(z.object(DocumentDeleteOutput).strict().parse(docDelOut.structuredContent).deleted, true);
});
