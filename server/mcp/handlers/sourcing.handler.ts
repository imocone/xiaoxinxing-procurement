import { z } from 'zod';
import { versionLifecycle, versionLifecycleSchema } from './evaluation.handler';
import type { Infer, McpContext, McpToolResult } from '@lark-apaas/fullstack-nestjs-core';
import {
  deriveInquiryState,
  isInvitationStatus,
  type DocumentDto,
  type Follow,
  type InvitationWorkspaceResponse,
  type ScopeDiffResponse,
  type WorkbenchSupplierNodeDto,
} from '@shared/api.interface';
import type { RequestActor } from '@server/common/utils/actor.util';
import {
  decodeOffsetCursor,
  encodeOffsetCursor,
  extractMcpCaller,
  mapServiceErrorToMcp,
} from '@server/mcp/mcp-context';

// ============================================================
// 5. inquiry_workspace
// ============================================================
export const InquiryWorkspaceInput = {
  projectId: z.string().uuid().describe('目标采购项目 UUID'),
  invitationId: z
    .string()
    .uuid()
    .optional()
    .describe('单厂询价邀请 UUID；省略时返回本项目全部厂家与轮次的询价工作台树，提供时返回该邀请的完整往来、范围、方案与待办摘要'),
  supplierKeyword: z
    .string()
    .trim()
    .max(100)
    .optional()
    .describe('未传 invitationId 时，按供应商名称模糊筛选工作台树'),
  limit: z.number().int().min(1).max(50).default(20).describe('未传 invitationId 时工作台树每页返回厂家数'),
  cursor: z.string().optional().describe('翻页游标，首页省略'),
  correspondenceLimit: z
    .number()
    .int()
    .min(1)
    .max(200)
    .default(30)
    .describe('invitation 模式下最多返回往来条数，超出时 truncated=true 并给出总条数'),
  clarificationLimit: z
    .number()
    .int()
    .min(1)
    .max(200)
    .default(40)
    .describe('invitation 模式下最多返回澄清条数，超出时 truncated=true 并给出总条数'),
  includeHandoffContext: z
    .boolean()
    .default(false)
    .describe(
      '仅 invitation 模式有效：设为 true 时随同返回版本化 v2.5 审定交接包完整工作区协议（detail.handoffWorkspace，自动遵循当前调用人看价权隔离），可直接喂给 Python handoff_package.py 编译与写后回读对账',
    ),
};

const TreeSupplierItemOutput = z.object({
  supplierId: z.string(),
  supplierCode: z.string(),
  supplierName: z.string(),
  participationStatus: z.string(),
  documentCount: z.number().int(),
  rounds: z.array(
    z.object({
      invitationId: z.string(),
      roundId: z.string(),
      eventKey: z.string(),
      roundNo: z.number().int(),
      roundTitle: z.string(),
      status: z.string(),
      dueDate: z.string().nullable(),
      currentScopeCorrespondenceId: z.string().nullable(),
      currentScopeItemCount: z.number().int(),
      openClarificationCount: z.number().int(),
      versionCount: z.number().int(),
      latestVersionId: z.string().nullable(),
      latestVersionsByProposal: z.array(
        z.object({
          proposalId: z.string(),
          proposalCode: z.string(),
          versionId: z.string(),
          supplierVersionNo: z.number().int(),
        }),
      ),
      lockVersion: z.number().int(),
    }),
  ),
});

const SingleInvitationDetailOutput = z.object({
  invitationId: z.string(),
  locked: z.boolean().describe('是否因已定标而锁定'),
  agreementLockVersion: z.number().int().nullable().describe('评审清单锁版本（无看价权为 null）'),
  scopeCorrespondenceId: z.string().nullable().describe('当前有效发函范围对应往来 ID'),
  scopeItemCount: z.number().int().describe('当前有效发函范围包含设备数'),
  proposals: z.array(
    z.object({
      proposalId: z.string(),
      proposalCode: z.string(),
      title: z.string(),
      status: z.string(),
      latestVersionId: z.string().nullable(),
      lockVersion: z.number().int(),
      versions: z.array(
        z.object({
          ...versionLifecycleSchema,
          versionId: z.string(),
          supplierVersionNo: z.number().int(),
          entryRevision: z.number().int(),
          currency: z.string(),
          minorUnit: z.number().int(),
          coverTotalMinor: z.string().nullable(),
          computedLinesTotalMinor: z.string().nullable(),
          lineCount: z.number().int(),
          completenessLabel: z.string(),
          hasQuoteDoc: z.boolean(),
          hasTechAgreementDoc: z.boolean(),
          integrityHold: z.string().nullable(),
          createdAt: z.string(),
        }),
      ),
    }),
  ),
  correspondenceTotal: z.number().int().describe('该邀请实际往来总条数'),
  correspondences: z.array(
    z.object({
      id: z.string(),
      requestId: z.string().nullable(),
      supplementTo: z.string().nullable(),
      targetProposalId: z.string().nullable(),
      basedOnScopeId: z.string().nullable(),
      cancelledAt: z.string().nullable(),
      cancelledReason: z.string().nullable(),
      direction: z.string(),
      eventType: z.string(),
      deliveryStatus: z.string(),
      channel: z.string().nullable(),
      summary: z.string(),
      occurredAt: z.string().nullable(),
      documentIds: z.array(z.string()),
    }),
  ),
  openClarificationCount: z.number().int(),
  clarificationTotal: z.number().int().describe('该邀请实际澄清总条数'),
  clarifications: z.array(
    z.object({
      id: z.string(),
      scopeKind: z.string(),
      issueType: z.string(),
      status: z.string(),
      question: z.string(),
      lockVersion: z.number().int(),
    }),
  ),
  handoffWorkspace: z
    .record(z.string(), z.unknown())
    .nullable()
    .describe('仅 includeHandoffContext=true 时返回的 v2.5 完整交接工作区协议对象（可直接供 Python 编译与对账）'),
});

export const InquiryWorkspaceOutput = {
  mode: z.enum(['tree', 'invitation']).describe('返回模式：tree 项目询价树、invitation 单厂邀请详情'),
  projectId: z.string(),
  total: z.number().int().describe('tree 模式下匹配厂家总数，invitation 模式下为 1'),
  truncated: z.boolean(),
  hint: z.string().nullable(),
  suppliers: z.array(TreeSupplierItemOutput).describe('tree 模式下的厂家询价树'),
  detail: SingleInvitationDetailOutput.nullable().describe('invitation 模式下的单厂邀请详情'),
  nextCursor: z.string().nullable(),
};

export interface InquiryWorkspaceDeps {
  getWorkbenchTree(projectId: string, actor: RequestActor): Promise<WorkbenchSupplierNodeDto[]>;
  getInvitationWorkspace(
    projectId: string,
    invitationId: string,
    actor: RequestActor,
  ): Promise<InvitationWorkspaceResponse>;
}

function isPreferredTreeVersion(
  candidate: { isLatest: boolean; supplierVersionNo: number; entryRevision: number },
  current: { isLatest: boolean; supplierVersionNo: number; entryRevision: number },
): boolean {
  if (candidate.isLatest !== current.isLatest) {
    return candidate.isLatest;
  }
  if (candidate.supplierVersionNo !== current.supplierVersionNo) {
    return candidate.supplierVersionNo > current.supplierVersionNo;
  }
  return candidate.entryRevision > current.entryRevision;
}

export async function handleInquiryWorkspace(
  deps: InquiryWorkspaceDeps,
  input: Infer<typeof InquiryWorkspaceInput>,
  ctx: McpContext,
): Promise<McpToolResult<typeof InquiryWorkspaceOutput>> {
  const caller = extractMcpCaller(ctx);
  try {
    if (input.invitationId) {
      const ws = await deps.getInvitationWorkspace(
        input.projectId,
        input.invitationId,
        caller.actor,
      );
      const activeVersionIds = new Set(
        ws.proposals
          .filter((p) => p.status === 'active' && Boolean(p.latestVersionId))
          .map((p) => p.latestVersionId as string),
      );
      const taskById = new Map((ws.agreement?.tasks ?? []).map((t) => [t.id, t] as const));
      const activeClars = ws.clarifications.filter((c) => {
        const taskCtx = taskById.get(c.id)?.context;
        if (taskCtx?.listChangeRequote) return false;
        const ctxVerId = taskCtx?.versionId?.trim() || '';
        if (ctxVerId) return activeVersionIds.has(ctxVerId);
        const raisedVerIds = (c.refs ?? [])
          .filter((r) => r.refRole === 'raised_on_version' && Boolean(r.proposalVersionId))
          .map((r) => r.proposalVersionId as string);
        if (raisedVerIds.length > 0) {
          return raisedVerIds.some((vid) => activeVersionIds.has(vid));
        }
        return true;
      });
      const openClars = activeClars.filter(
        (c) => c.status !== 'resolved' && c.status !== 'accepted_deviation',
      );
      const corrLimit = input.correspondenceLimit ?? 30;
      const clarLimit = input.clarificationLimit ?? 40;
      const correspondenceFields = (c: InvitationWorkspaceResponse['correspondences'][number]) => ({
        requestId: c.requestId ?? null,
        supplementTo: c.supplementTo ?? null,
        targetProposalId: c.targetProposalId ?? null,
        basedOnScopeId: c.basedOnScopeId ?? null,
        cancelledAt: c.cancelledAt ?? null,
        cancelledReason: c.cancelReason ?? null,
      });
      const corrSlice = ws.correspondences.slice(0, corrLimit);
      const clarSlice = activeClars.slice(0, clarLimit);
      const isTruncated =
        ws.correspondences.length > corrSlice.length ||
        activeClars.length > clarSlice.length;
      const hints: string[] = [];
      if (ws.scopeSnapshot) {
        hints.push(
          `当前发函范围包含 ${ws.scopeSnapshot.items.length} 项设备，可用 scope_get 查看逐项冻结规格`,
        );
      }
      if (isTruncated) {
        hints.push(
          `往来 ${corrSlice.length}/${ws.correspondences.length} 条、澄清 ${clarSlice.length}/${activeClars.length} 条已截断；可调大 correspondenceLimit/clarificationLimit 或设 includeHandoffContext=true 获取完整协议`,
        );
      }
      return {
        structuredContent: {
          mode: 'invitation',
          projectId: input.projectId,
          total: 1,
          truncated: isTruncated,
          hint: hints.length > 0 ? hints.join('；') : null,
          suppliers: [],
          detail: {
            invitationId: input.invitationId,
            locked: Boolean(ws.locked),
            agreementLockVersion: ws.agreement?.lockVersion ?? null,
            scopeCorrespondenceId: ws.scopeSnapshot?.correspondenceId ?? null,
            scopeItemCount: ws.scopeSnapshot?.items.length ?? 0,
            proposals: ws.proposals.map((p) => ({
              proposalId: p.id,
              proposalCode: p.proposalCode,
              title: p.title,
              status: p.status,
              latestVersionId: p.latestVersionId ?? null,
              lockVersion: p.lockVersion,
              versions: p.versions.map((v) => ({
                ...versionLifecycle(v),
                versionId: v.id,
                supplierVersionNo: v.supplierVersionNo,
                entryRevision: v.entryRevision,
                currency: v.currency,
                minorUnit: v.minorUnit,
                coverTotalMinor: v.coverTotalMinor,
                computedLinesTotalMinor: v.computedLinesTotalMinor,
                lineCount: v.lines.length,
                completenessLabel: v.completeness.label,
                hasQuoteDoc: v.completeness.hasQuoteDoc,
                hasTechAgreementDoc: v.completeness.hasTechAgreementDoc,
                integrityHold: v.integrityHold ?? null,
                createdAt: v.createdAt,
              })),
            })),
            correspondenceTotal: ws.correspondences.length,
            correspondences: corrSlice.map((c) => ({
              id: c.id,
              ...correspondenceFields(c),
              direction: c.direction,
              eventType: c.eventType,
              deliveryStatus: c.deliveryStatus,
              channel: c.channel ?? null,
              summary: c.summary,
              occurredAt: c.occurredAt ?? null,
              documentIds: c.documentIds ?? [],
            })),
            openClarificationCount: openClars.length,
            clarificationTotal: activeClars.length,
            clarifications: clarSlice.map((c) => ({
              id: c.id,
              scopeKind: c.scopeKind,
              issueType: c.issueType,
              status: c.status,
              question: c.question,
              lockVersion: c.lockVersion,
            })),
            handoffWorkspace: input.includeHandoffContext
              ? ({
                  protocolVersion: 'v2.5',
                  invitationId: input.invitationId,
                  locked: Boolean(ws.locked),
                  agreement: ws.agreement ?? null,
                  proposals: ws.proposals,
                  writable: ws.writable,
                  correspondences: ws.correspondences.map((c) => ({ ...c, ...correspondenceFields(c) })),
                  cancelledCorrespondences: (ws.cancelledCorrespondences ?? []).map((c) => ({ ...c, ...correspondenceFields(c) })),
                  scopeSnapshot: ws.scopeSnapshot,
                  scopeSnapshotsById: ws.scopeSnapshotsById ?? {},
                  clarifications: ws.clarifications,
                } as Record<string, unknown>)
              : null,
          },
          nextCursor: null,
        },
      };
    }

    const offset = decodeOffsetCursor(input.cursor);
    const tree = await deps.getWorkbenchTree(input.projectId, caller.actor);
    const kw = input.supplierKeyword?.trim().toLowerCase() ?? '';
    const filtered = kw
      ? tree.filter((node) =>
          [
            node.projectSupplier.supplierCode,
            node.projectSupplier.supplierName,
            node.projectSupplier.supplierShortName ?? '',
          ]
            .join(' ')
            .toLowerCase()
            .includes(kw),
        )
      : tree;
    const limit = input.limit ?? 20;
    const slice = filtered.slice(offset, offset + limit);
    const hasMore = offset + slice.length < filtered.length;
    const nextCursor = hasMore ? encodeOffsetCursor(offset + slice.length) : null;

    return {
      structuredContent: {
        mode: 'tree',
        projectId: input.projectId,
        total: filtered.length,
        truncated: hasMore,
        hint: hasMore
          ? `共 ${filtered.length} 家厂家，本页返回 ${slice.length} 家；可传 cursor=${nextCursor} 翻页或传 invitationId 查看单厂详情`
          : '可传具体 invitationId 再次调用 inquiry_workspace 查看该厂家完整往来、范围和报价版本',
        suppliers: slice.map((node) => ({
          supplierId: node.projectSupplier.supplierId,
          supplierCode: node.projectSupplier.supplierCode,
          supplierName:
            node.projectSupplier.supplierShortName || node.projectSupplier.supplierName,
          participationStatus: node.projectSupplier.participationStatus,
          documentCount: node.totalDocCount,
          rounds: node.rounds.map((r) => {
            type TrackedTreeVersion = {
              proposalId: string;
              proposalCode: string;
              versionId: string;
              supplierVersionNo: number;
              entryRevision: number;
              isLatest: boolean;
            };
            const latestByProp = new Map<string, TrackedTreeVersion>();
            let overallLatest: TrackedTreeVersion | null = null;
            for (const v of r.versions) {
              const entry: TrackedTreeVersion = {
                proposalId: v.proposalId,
                proposalCode: v.proposalCode ?? 'S1',
                versionId: v.versionId,
                supplierVersionNo: v.supplierVersionNo,
                entryRevision: Number(v.entryRevision ?? 0),
                isLatest: Boolean(v.isLatest),
              };
              const prev = latestByProp.get(v.proposalId);
              if (!prev || isPreferredTreeVersion(entry, prev)) {
                latestByProp.set(v.proposalId, entry);
              }
              if (!overallLatest || isPreferredTreeVersion(entry, overallLatest)) {
                overallLatest = entry;
              }
            }
            return {
              invitationId: r.invitation.id,
              roundId: r.invitation.roundId,
              eventKey: r.invitation.eventKey ?? '',
              roundNo: r.invitation.roundNo ?? 1,
              roundTitle: r.invitation.roundTitle ?? '',
              status: r.invitation.status,
              dueDate: r.invitation.dueDate ?? null,
              currentScopeCorrespondenceId: r.invitation.currentScopeCorrespondenceId ?? null,
              currentScopeItemCount: r.invitation.currentScopeItemCount ?? 0,
              openClarificationCount: r.openClarificationCount,
              versionCount: r.versions.length,
              latestVersionId: overallLatest?.versionId ?? null,
              latestVersionsByProposal: Array.from(latestByProp.values()).map(
                ({ proposalId, proposalCode, versionId, supplierVersionNo }) => ({
                  proposalId,
                  proposalCode,
                  versionId,
                  supplierVersionNo,
                }),
              ),
              lockVersion: r.invitation.lockVersion,
            };
          }),
        })),
        detail: null,
        nextCursor,
      },
    };
  } catch (err: unknown) {
    mapServiceErrorToMcp(err, '请确认 projectId 与 invitationId 有效且当前账号为项目成员');
  }
}

// ============================================================
// 6. scope_get
// ============================================================
export const ScopeGetInput = {
  projectId: z.string().uuid().describe('目标采购项目 UUID'),
  correspondenceId: z
    .string()
    .uuid()
    .describe('发函范围往来记录 UUID（可从 inquiry_workspace 的 currentScopeCorrespondenceId 获取）'),
  limit: z.number().int().min(1).max(100).default(50).describe('每页返回冻结范围设备条数'),
  cursor: z.string().optional().describe('翻页游标，首页省略'),
};

const ScopeItemOutput = z.object({
  id: z.string(),
  projectItemId: z.string(),
  itemCode: z.string().describe('发函时冻结的设备位号/编号'),
  itemKind: z.string(),
  itemRole: z.enum(['main', 'accessory']).describe('设备角色（main 主项 / accessory 配套，含组内共用配套）'),
  assemblyGroup: z.string().nullable().describe('所属成套机组名称（无机组时为 null）'),
  itemRequirementRevisionId: z.string(),
  revisionNo: z.number().int(),
  snapshotName: z.string(),
  snapshotModelSpec: z.string().nullable(),
  inquiryQuantity: z
    .string()
    .nullable()
    .describe('发询时针对本厂单独指定的拆量询价数量（未单独拆量时为 null，按 snapshotQuantityNum 计）'),
  snapshotQuantityRaw: z.string().nullable(),
  snapshotQuantityNum: z.string().nullable(),
  snapshotUnit: z.string().nullable(),
  snapshotOperatingConditions: z.string().nullable(),
  snapshotSpecs: z.array(
    z.object({
      name: z.string(),
      value: z.string(),
      unit: z.string().nullable().optional(),
      section: z.string().optional(),
      sourceType: z.string().optional(),
    }),
  ),
  existingFieldLabels: z
    .object({
      params: z.array(z.string()),
      aux: z.array(z.string()),
      supply: z.array(z.string()),
      line: z.array(z.string()),
    })
    .nullable(),
  sourcePackageName: z.string().nullable(),
  hasNewerItemRevision: z.boolean(),
  latestRevisionNo: z.number().int(),
});

export const ScopeGetOutput = {
  projectId: z.string(),
  correspondenceId: z.string(),
  prevScopeCorrespondenceId: z.string().nullable(),
  evaluationBasis: z.string().nullable(),
  total: z.number().int(),
  truncated: z.boolean(),
  hint: z.string().nullable(),
  items: z.array(ScopeItemOutput),
  removedItemIds: z.array(z.string()),
  nextCursor: z.string().nullable(),
};

export interface ScopeGetDeps {
  getScopeSnapshot(
    projectId: string,
    correspondenceId: string,
    actor: RequestActor,
  ): Promise<ScopeDiffResponse>;
  getExistingFieldLabelsByItemId?(
    projectId: string,
    actor: RequestActor,
  ): Promise<Map<string, { params: string[]; aux: string[]; supply: string[]; line: string[] }>>;
}

export async function handleScopeGet(
  deps: ScopeGetDeps,
  input: Infer<typeof ScopeGetInput>,
  ctx: McpContext,
): Promise<McpToolResult<typeof ScopeGetOutput>> {
  const caller = extractMcpCaller(ctx);
  const offset = decodeOffsetCursor(input.cursor);
  try {
    const snap = await deps.getScopeSnapshot(
      input.projectId,
      input.correspondenceId,
      caller.actor,
    );
    const labelMap = deps.getExistingFieldLabelsByItemId
      ? await deps.getExistingFieldLabelsByItemId(input.projectId, caller.actor)
      : new Map<string, { params: string[]; aux: string[]; supply: string[]; line: string[] }>();
    const limit = input.limit ?? 50;
    const slice = snap.items.slice(offset, offset + limit);
    const hasMore = offset + slice.length < snap.items.length;
    const nextCursor = hasMore ? encodeOffsetCursor(offset + slice.length) : null;

    return {
      structuredContent: {
        projectId: input.projectId,
        correspondenceId: snap.correspondenceId,
        prevScopeCorrespondenceId: snap.prevScopeCorrespondenceId ?? null,
        evaluationBasis: snap.evaluationBasis ?? null,
        total: snap.items.length,
        truncated: hasMore,
        hint: hasMore
          ? `该发函范围共 ${snap.items.length} 项设备，本页返回 ${slice.length} 项；请传 cursor=${nextCursor} 翻页`
          : null,
        items: slice.map((it) => ({
          id: it.id,
          projectItemId: it.projectItemId,
          itemCode: it.itemCode,
          itemKind: it.itemKind,
          itemRole: it.itemRole === 'accessory' ? 'accessory' : 'main',
          assemblyGroup: it.assemblyGroup ?? null,
          itemRequirementRevisionId: it.itemRequirementRevisionId,
          revisionNo: it.revisionNo,
          snapshotName: it.snapshotName,
          snapshotModelSpec: it.snapshotModelSpec ?? null,
          inquiryQuantity: it.inquiryQuantity ?? null,
          snapshotQuantityRaw: it.snapshotQuantityRaw ?? null,
          snapshotQuantityNum: it.snapshotQuantityNum ?? null,
          snapshotUnit: it.snapshotUnit ?? null,
          snapshotOperatingConditions: it.snapshotOperatingConditions ?? null,
          snapshotSpecs: (it.snapshotSpecs ?? []).map((sp) => ({
            name: sp.name,
            value: sp.value,
            ...(sp.unit !== undefined ? { unit: sp.unit } : {}),
            ...(sp.section !== undefined ? { section: sp.section } : {}),
            ...(sp.sourceType !== undefined ? { sourceType: sp.sourceType } : {}),
          })),
          existingFieldLabels: labelMap.get(it.projectItemId) ?? null,
          sourcePackageName: it.sourcePackageName ?? null,
          hasNewerItemRevision: Boolean(it.hasNewerItemRevision),
          latestRevisionNo: it.latestRevisionNo,
        })),
        removedItemIds: snap.removedItemIds ?? [],
        nextCursor,
      },
    };
  } catch (err: unknown) {
    mapServiceErrorToMcp(err, '请确认 correspondenceId 为该项目的有效发函范围往来记录');
  }
}

// ============================================================
// 7. follow_list
// ============================================================
export const FollowListInput = {
  projectId: z.string().uuid().describe('目标采购项目 UUID'),
  onlyOpenActions: z
    .boolean()
    .default(false)
    .describe('是否仅返回当前活跃轮次中存在待办/待发/待核报价/待补件/等报价的跟进项（已选定厂家有清单变化时仍提醒，排除历史轮、已关闭/未参与）'),
  limit: z.number().int().min(1).max(50).default(25).describe('每页返回跟进条数'),
  cursor: z.string().optional().describe('翻页游标，首页省略'),
};

const FollowItemOutput = z.object({
  invitationId: z.string(),
  roundId: z.string(),
  eventKey: z.string(),
  round: z.number().int(),
  title: z.string(),
  supplierId: z.string(),
  supplier: z.string(),
  status: z.string(),
  locked: z.boolean(),
  listChangeCount: z.number(),
  requoteSentCount: z.number(),
  newer: z.boolean().describe('是否已被已发出的更高轮次替代（true 表示历史轮次）'),
  quoteDraft: z.boolean().describe('是否存在尚未发布的报价暂存草稿'),
  stageLabel: z.string().describe('统一状态真源给出的当前跟进阶段标签'),
  due: z.string().nullable(),
  pendingDraftCount: z.number().int(),
  openClarificationCount: z.number().int(),
  versionCount: z.number().int(),
  recentText: z.string().nullable(),
  recentDate: z.string().nullable(),
  lockVersion: z.number().int(),
});

export const FollowListOutput = {
  projectId: z.string(),
  total: z.number().int(),
  truncated: z.boolean(),
  hint: z.string().nullable(),
  items: z.array(FollowItemOutput),
  nextCursor: z.string().nullable(),
};

export interface FollowListDeps {
  follow(projectId: string, actor: RequestActor): Promise<Follow[]>;
}

export async function handleFollowList(
  deps: FollowListDeps,
  input: Infer<typeof FollowListInput>,
  ctx: McpContext,
): Promise<McpToolResult<typeof FollowListOutput>> {
  const caller = extractMcpCaller(ctx);
  const offset = decodeOffsetCursor(input.cursor);
  try {
    const all = await deps.follow(input.projectId, caller.actor);
    const today = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Shanghai',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date());
    const enriched = all.map((f) => {
      const hasHeldVersion = (f.versions ?? []).some((v) => Boolean(v.integrityHold));
      const currentScopeVersions = (f.versions ?? []).filter((v) => !v.integrityHold);
      const missingDocs = currentScopeVersions.some((v) => !v.files) ? ['报价/技术原件'] : [];
      const openList = f.open ?? [];
      const internalOpen = openList.filter((q) => q.scope !== 'supplier').length;
      const isOverdue = Boolean(
        !f.eliminated &&
          !f.locked &&
          !f.newer &&
          f.status !== 'closed' &&
          f.status !== 'declined' &&
          currentScopeVersions.length === 0 &&
          f.due &&
          /^\d{4}-\d{2}-\d{2}/.test(f.due) &&
          f.due.slice(0, 10) < today,
      );
      const unified = deriveInquiryState({
        isEliminated: Boolean(f.eliminated),
        isLocked: Boolean(f.locked),
        listChanges: f.listChanges,
        isSupersededRound: Boolean(f.newer),
        status: isInvitationStatus(f.status) ? f.status : 'draft',
        hasIssuedScope: Boolean(f.scopeId),
        pendingScopeDraftCount: f.drafts?.length ?? 0,
        hasQuoteDraft: Boolean(f.quoteDraft),
        hasStructuredQuoteForCurrentScope: currentScopeVersions.length > 0,
        hasAnyHistoricalQuote: (f.versions?.length ?? 0) > 0,
        hasInboundAttachments: Boolean(f.hasInboundAttachments),
        isOverdue,
        originalStatus: hasHeldVersion ? 'held' : undefined,
        dueDate: f.due ?? null,
        missingDocs,
        openClarificationCount: openList.length,
        openBlockingCount: openList.filter((q) => Boolean(q.blocking)).length,
        openInternalClarificationCount: internalOpen,
        hasRepliedPendingVerify: openList.some((q) => q.status === 'replied_pending_verify'),
        hasUnissuedSupplierClarification: openList.some(
          (q) => q.scope === 'supplier' && q.status === 'open',
        ),
      });
      return { f, unified };
    });
    const filtered = input.onlyOpenActions
      ? enriched.filter(({ unified }) => unified.needsAction)
      : enriched;
    const limit = input.limit ?? 25;
    const slice = filtered.slice(offset, offset + limit);
    const hasMore = offset + slice.length < filtered.length;
    const nextCursor = hasMore ? encodeOffsetCursor(offset + slice.length) : null;

    return {
      structuredContent: {
        projectId: input.projectId,
        total: filtered.length,
        truncated: hasMore,
        hint: hasMore ? `共 ${filtered.length} 条跟进项，请传 cursor=${nextCursor} 翻页` : null,
        items: slice.map(({ f, unified }) => ({
          invitationId: f.invitationId,
          roundId: f.roundId,
          eventKey: f.eventKey,
          round: f.round,
          title: f.title,
          supplierId: f.supplierId,
          supplier: f.supplier,
          status: f.status,
          locked: f.locked,
          listChangeCount: f.listChanges?.pending ?? 0,
          requoteSentCount: f.listChanges?.sent ?? 0,
          newer: f.newer,
          quoteDraft: Boolean(f.quoteDraft),
          stageLabel: unified.stageLabel,
          due: f.due ?? null,
          pendingDraftCount: f.drafts?.length ?? 0,
          openClarificationCount: f.open?.length ?? 0,
          versionCount: f.versions?.length ?? 0,
          recentText: f.recent?.text ?? null,
          recentDate: f.recent?.date ?? null,
          lockVersion: f.lockVersion,
        })),
        nextCursor,
      },
    };
  } catch (err: unknown) {
    mapServiceErrorToMcp(err, '请确认 projectId 有效且当前账号为项目成员');
  }
}

// ============================================================
// 8. document_list
// ============================================================
export const DocumentListInput = {
  projectId: z.string().uuid().describe('目标采购项目 UUID'),
  supplierId: z.string().uuid().optional().describe('按关联供应商 UUID 筛选'),
  purpose: z
    .string()
    .trim()
    .max(40)
    .optional()
    .describe('按业务用途标签过滤，例如 quote、tech_agreement、requirement_spec、clarification'),
  keyword: z.string().trim().max(100).optional().describe('按文件名模糊匹配'),
  limit: z.number().int().min(1).max(50).default(25).describe('每页返回文件数'),
  cursor: z.string().optional().describe('翻页游标，首页省略'),
};

const DocumentSummaryOutput = z.object({
  id: z.string().describe('原件 UUID'),
  supplierId: z.string().nullable(),
  fileName: z.string(),
  fileExt: z.string().nullable(),
  fileSize: z.number().int().nullable(),
  containsPrice: z.boolean().describe('是否含价敏感文件'),
  contentSha256: z.string().nullable().describe('服务端登记的文件内容 SHA-256 摘要'),
  hasPagePreview: z.boolean().describe('是否已生成可定位的 PDF 分页预览副本'),
  purposes: z.array(z.string()).describe('文件关联的全部业务用途去重集合'),
  proposalVersionIds: z.array(z.string()).describe('关联的报价版本 UUID 列表'),
  correspondenceIds: z.array(z.string()).describe('关联的往来记录 UUID 列表'),
  uploadedByName: z.string().nullable(),
  createdAt: z.string(),
});

export const DocumentListOutput = {
  projectId: z.string(),
  total: z.number().int(),
  truncated: z.boolean(),
  hint: z.string().nullable(),
  items: z.array(DocumentSummaryOutput),
  nextCursor: z.string().nullable(),
};

export interface DocumentListDeps {
  listByProject(projectId: string, actor: RequestActor): Promise<DocumentDto[]>;
}

export async function handleDocumentList(
  deps: DocumentListDeps,
  input: Infer<typeof DocumentListInput>,
  ctx: McpContext,
): Promise<McpToolResult<typeof DocumentListOutput>> {
  const caller = extractMcpCaller(ctx);
  const offset = decodeOffsetCursor(input.cursor);
  try {
    const all = await deps.listByProject(input.projectId, caller.actor);
    const kw = input.keyword?.trim().toLowerCase() ?? '';
    const purp = input.purpose?.trim().toLowerCase() ?? '';
    const filtered = all.filter((d) => {
      if (input.supplierId && d.supplierId !== input.supplierId) return false;
      if (kw && !d.fileName.toLowerCase().includes(kw)) return false;
      if (purp) {
        const allP = (d.links ?? []).flatMap((l) => l.purposes ?? []);
        if (!allP.some((p) => p.toLowerCase() === purp)) return false;
      }
      return true;
    });
    const limit = input.limit ?? 25;
    const slice = filtered.slice(offset, offset + limit);
    const hasMore = offset + slice.length < filtered.length;
    const nextCursor = hasMore ? encodeOffsetCursor(offset + slice.length) : null;

    return {
      structuredContent: {
        projectId: input.projectId,
        total: filtered.length,
        truncated: hasMore,
        hint: hasMore
          ? `共 ${filtered.length} 份可见原件，本页返回 ${slice.length} 份；请传 cursor=${nextCursor} 翻页（注：无看价权限成员不会看到含价原件）`
          : null,
        items: slice.map((d) => {
          const links = d.links ?? [];
          const purposes = Array.from(new Set(links.flatMap((l) => l.purposes ?? [])));
          const proposalVersionIds = Array.from(
            new Set(links.map((l) => l.proposalVersionId).filter((x): x is string => Boolean(x))),
          );
          const correspondenceIds = Array.from(
            new Set(links.map((l) => l.correspondenceId).filter((x): x is string => Boolean(x))),
          );
          return {
            id: d.id,
            supplierId: d.supplierId ?? null,
            fileName: d.fileName,
            fileExt: d.fileExt ?? null,
            fileSize: d.fileSize ?? null,
            containsPrice: d.containsPrice,
            contentSha256: d.contentSha256 ?? null,
            hasPagePreview: Boolean(d.hasPagePreview),
            purposes,
            proposalVersionIds,
            correspondenceIds,
            uploadedByName: d.uploadedByName?.trim() || null,
            createdAt: d.createdAt,
          };
        }),
        nextCursor,
      },
    };
  } catch (err: unknown) {
    mapServiceErrorToMcp(err, '请确认 projectId 有效且当前账号为项目成员');
  }
}
