import { z } from 'zod';
import type { Infer, McpContext, McpToolResult } from '@lark-apaas/fullstack-nestjs-core';
import type {
  ProjectDto,
  ProjectItemDto,
  ProjectOverviewResponse,
  SupplierDto,
} from '@shared/api.interface';
import type { RequestActor } from '@server/common/utils/actor.util';
import type { ProjectAccessResult } from '@server/modules/documents-auth/access-guard.service';
import {
  decodeOffsetCursor,
  encodeOffsetCursor,
  extractMcpCaller,
  mapServiceErrorToMcp,
} from '@server/mcp/mcp-context';

export const SearchProjectsInput = {
  keyword: z
    .string()
    .trim()
    .max(100)
    .optional()
    .describe('按项目编号或项目名称模糊筛选；省略则返回当前用户可见的全部项目'),
  status: z
    .enum(['active', 'archived', 'cancelled'])
    .optional()
    .describe('按项目状态过滤：active 进行中、archived 已归档、cancelled 已取消'),
  limit: z
    .number()
    .int()
    .min(1)
    .max(50)
    .default(20)
    .describe('每页返回项目条数，默认 20，最大 50'),
  cursor: z
    .string()
    .optional()
    .describe('上一页返回的 nextCursor；查询首页时省略'),
};

const CallerIdentityOutput = z.object({
  userId: z.string().describe('当前登录用户的飞书/平台稳定唯一标识'),
  userName: z
    .string()
    .nullable()
    .describe('当前登录用户姓名；网关未下发姓名时为 null，绝不用 userId 冒充'),
  env: z
    .enum(['preview', 'runtime'])
    .nullable()
    .describe('当前运行环境（preview 预览/开发态，runtime 正式运行态，未知时为 null）'),
  canMaintainSuppliers: z
    .boolean()
    .describe('是否具备企业级供应商档案维护权限'),
});

const ProjectSummaryItemOutput = z.object({
  id: z.string().describe('项目 UUID，供后续按项目查询的工具作为 projectId 使用'),
  code: z.string().describe('项目编号，例如 QY01'),
  name: z.string().describe('项目名称'),
  status: z.enum(['active', 'archived', 'cancelled']).describe('项目状态'),
  defaultCurrency: z.string().describe('项目默认币种代码，例如 CNY'),
  evaluationBasis: z
    .enum(['performance'])
    .nullable()
    .describe('项目评审依据；未配置时为 null'),
  ownerUserId: z.string().describe('项目负责人用户 ID'),
  ownerName: z.string().nullable().describe('项目负责人姓名；未记录时为 null'),
  itemCount: z.number().int().describe('项目当前需求设备条目总数'),
  invitationCount: z.number().int().describe('项目已建供应商询价单总数'),
  myRole: z
    .enum(['owner', 'editor', 'viewer'])
    .describe('当前登录用户在本项目中的角色：owner 负责人、editor 可操作、viewer 仅可看'),
  canWrite: z.boolean().describe('当前登录用户在本项目中是否可执行修改操作'),
  canViewPrice: z
    .boolean()
    .describe('当前登录用户在本项目中是否有权查看报价金额与含价原件'),
  canDelete: z.boolean().describe('当前登录用户是否可删除本项目（仅 owner 为 true）'),
  lockVersion: z.number().int().describe('项目乐观锁版本号'),
  updatedAt: z.string().describe('项目最近更新时间（ISO 字符串）'),
});

export const SearchProjectsOutput = {
  caller: CallerIdentityOutput,
  total: z.number().int().describe('满足筛选条件的可见项目总数'),
  truncated: z.boolean().describe('当前页之外是否还有未返回的更多项目'),
  hint: z
    .string()
    .nullable()
    .describe('翻页或缩小检索范围的提示；无须额外提示时为 null'),
  items: z.array(ProjectSummaryItemOutput).describe('当前页可见项目列表'),
  nextCursor: z
    .string()
    .nullable()
    .describe('存在下一页时的分页游标；已到末页时为 null'),
};

export interface ProjectSearchDeps {
  listProjects(actor: RequestActor): Promise<ProjectDto[]>;
  getCallerCapabilities(actor: RequestActor): Promise<{
    canMaintainSuppliers: boolean;
    membershipsByProjectId: Map<string, ProjectAccessResult>;
  }>;
}

export async function handleProjectSearch(
  deps: ProjectSearchDeps,
  input: Infer<typeof SearchProjectsInput>,
  ctx: McpContext,
): Promise<McpToolResult<typeof SearchProjectsOutput>> {
  const caller = extractMcpCaller(ctx);
  const offset = decodeOffsetCursor(input.cursor);

  try {
    const [allProjects, capabilities] = await Promise.all([
      deps.listProjects(caller.actor),
      deps.getCallerCapabilities(caller.actor),
    ]);

    const kw = input.keyword?.trim().toLowerCase() ?? '';
    const filtered = allProjects.filter((p) => {
      if (input.status && p.status !== input.status) return false;
      if (kw) {
        const hitCode = p.code.toLowerCase().includes(kw);
        const hitName = p.name.toLowerCase().includes(kw);
        if (!hitCode && !hitName) return false;
      }
      return true;
    });

    const limit = input.limit ?? 20;
    const slice = filtered.slice(offset, offset + limit);
    const hasMore = offset + slice.length < filtered.length;
    const nextCursor = hasMore ? encodeOffsetCursor(offset + slice.length) : null;

    const items = slice.map((p): z.infer<typeof ProjectSummaryItemOutput> => {
      const access = capabilities.membershipsByProjectId.get(p.id);
      const myRole = access?.role ?? (p.canDelete ? 'owner' : 'viewer');
      return {
        id: p.id,
        code: p.code,
        name: p.name,
        status: p.status,
        defaultCurrency: p.defaultCurrency,
        evaluationBasis: p.evaluationBasis === 'performance' ? 'performance' : null,
        ownerUserId: p.ownerUserId,
        ownerName: p.ownerName?.trim() || null,
        itemCount: p.itemCount ?? 0,
        invitationCount: p.invitationCount ?? 0,
        myRole,
        canWrite: access?.canWrite ?? (myRole === 'owner' || myRole === 'editor'),
        canViewPrice: access?.canViewPrice ?? false,
        canDelete: p.canDelete === true,
        lockVersion: p.lockVersion,
        updatedAt: p.updatedAt,
      };
    });

    const hint = hasMore
      ? `共匹配 ${filtered.length} 个项目，本页返回 ${items.length} 个；请传 cursor=${nextCursor} 获取下一页或补充 keyword 缩小范围`
      : filtered.length === 0
        ? '当前账号名下暂无匹配的可访问采购项目；如需访问既有项目请联系项目负责人添加成员权限'
        : null;

    return {
      structuredContent: {
        caller: {
          userId: caller.userId,
          userName: caller.userName,
          env: caller.env,
          canMaintainSuppliers: capabilities.canMaintainSuppliers,
        },
        total: filtered.length,
        truncated: hasMore,
        hint,
        items,
        nextCursor,
      },
    };
  } catch (err: unknown) {
    mapServiceErrorToMcp(err, '请先确认账号已登录且已加入目标采购项目');
  }
}

// ============================================================
// 2. project_overview
// ============================================================
export const ProjectOverviewInput = {
  projectId: z.string().uuid().describe('目标采购项目 UUID，可先调用 project_search 获取'),
  includeEliminated: z
    .boolean()
    .default(false)
    .describe('是否包含已淘汰厂家的邀请进度行，默认 false'),
  invitationLimit: z
    .number()
    .int()
    .min(1)
    .max(50)
    .default(30)
    .describe('单次最多返回的供应商邀请进度条数，默认 30，最大 50'),
};

const OverviewInvitationOutput = z.object({
  invitationId: z.string().describe('供应商询价邀请 UUID'),
  eventKey: z.string().describe('询价事项标识'),
  roundNo: z.number().int().describe('询价轮次号'),
  roundTitle: z.string().describe('本轮询价标题'),
  supplierId: z.string().describe('供应商 UUID'),
  supplierName: z.string().describe('供应商名称'),
  status: z.string().describe('邀请状态'),
  isEliminated: z.boolean().describe('是否已淘汰'),
  scopeItemCount: z.number().int().describe('当前发函设备数'),
  hasInboundAttachments: z.boolean().describe('是否已收到厂家来件'),
  hasStructuredQuoteForCurrentScope: z.boolean().describe('当前范围是否已有结构化报价'),
  originalStatus: z.enum(['verified', 'held']).nullable().describe('原表核验状态（verified 已核、held 挂起）'),
  latestVersionLabel: z.string().nullable().describe('最新报价版本标签'),
  latestVersionMissingDocs: z.array(z.string()).describe('最新报价缺失原件清单（例如 技术协议）'),
  openClarificationCount: z.number().int().describe('未关闭澄清/待办数量'),
  waitingOn: z.enum(['supplier', 'internal_procurement', 'internal_tech', 'none']).describe('当前卡点责任方'),
  waitingOnLabel: z.string().describe('当前卡点责任方中文说明'),
  currentBlocker: z.string().describe('当前主要阻塞说明'),
  dueDate: z.string().nullable().describe('报价截止日期'),
  isOverdue: z.boolean().describe('是否已逾期'),
});

const OverviewPackageOutput = z.object({
  packageId: z.string().describe('分包 UUID'),
  packageCode: z.string().describe('分包编号'),
  packageName: z.string().describe('分包名称'),
  demandItemCount: z.number().int().describe('分包需求设备数'),
  invitedSupplierCount: z.number().int().describe('已发询厂家数'),
  quotedCurrentScopeSupplierCount: z.number().int().describe('当前范围已报价厂家数'),
  openClarificationCount: z.number().int().describe('分包未关闭澄清数'),
  topBlocker: z.string().describe('分包当前首要阻塞项'),
});

export const ProjectOverviewOutput = {
  projectId: z.string().describe('项目 UUID'),
  projectCode: z.string().describe('项目编号'),
  projectName: z.string().describe('项目名称'),
  myAccess: z.object({
    role: z.enum(['owner', 'editor', 'viewer']).describe('当前用户在本项目角色'),
    canWrite: z.boolean().describe('是否具备修改权限'),
    canViewPrice: z.boolean().describe('是否具备报价与含价文件查看权限'),
  }),
  summary: z.object({
    totalDemandItems: z.number().int().describe('活跃需求设备总数'),
    totalMainDemandItems: z.number().int().describe('主项设备数'),
    totalSubDemandItems: z.number().int().describe('配套子项设备数'),
    totalGroupItems: z.number().int().describe('一级机组/分组归组条目数'),
    invitedUniqueSuppliers: z.number().int().describe('已发询去重厂家数'),
    activeInvitations: z.number().int().describe('活跃邀请单数'),
    invitationsWithAttachments: z.number().int().describe('已收来件邀请数'),
    invitationsQuotedCurrentScope: z.number().int().describe('当前范围已结构化报价邀请数'),
    verifiedInvitations: z.number().int().describe('已通过原表核验的邀请数'),
    heldInvitations: z.number().int().describe('存在原表挂起风险的邀请数'),
    openClarifications: z.number().int().describe('项目未关闭澄清/待办总数'),
    overdueInvitations: z.number().int().describe('已逾期未交标邀请数'),
    validComparisonScenarios: z.number().int().describe('有效冻结比价方案数'),
  }),
  invitationsTotal: z.number().int().describe('满足筛选条件的邀请总条数'),
  truncated: z.boolean().describe('邀请列表是否因 invitationLimit 被截断'),
  hint: z.string().nullable().describe('下一步排查或钻取建议'),
  invitations: z.array(OverviewInvitationOutput).describe('供应商询价进度摘要列表'),
  packageSchedule: z.array(OverviewPackageOutput).describe('分包推进进度列表'),
};

export interface ProjectOverviewDeps {
  getProjectOverview(projectId: string, actor: RequestActor): Promise<ProjectOverviewResponse>;
  assertProjectAccess(projectId: string, actor: RequestActor): Promise<ProjectAccessResult>;
}

export async function handleProjectOverview(
  deps: ProjectOverviewDeps,
  input: Infer<typeof ProjectOverviewInput>,
  ctx: McpContext,
): Promise<McpToolResult<typeof ProjectOverviewOutput>> {
  const caller = extractMcpCaller(ctx);
  try {
    const [overview, access] = await Promise.all([
      deps.getProjectOverview(input.projectId, caller.actor),
      deps.assertProjectAccess(input.projectId, caller.actor),
    ]);
    const filteredInvs = overview.invitations.filter(
      (inv) => input.includeEliminated || !inv.isEliminated,
    );
    const limit = input.invitationLimit ?? 30;
    const sliced = filteredInvs.slice(0, limit);
    const truncated = sliced.length < filteredInvs.length;

    return {
      structuredContent: {
        projectId: overview.projectId,
        projectCode: overview.projectCode,
        projectName: overview.projectName,
        myAccess: {
          role: access.role,
          canWrite: access.canWrite,
          canViewPrice: access.canViewPrice,
        },
        summary: {
          totalDemandItems: overview.summary.totalDemandItems,
          totalMainDemandItems: overview.summary.totalMainDemandItems ?? overview.summary.totalDemandItems,
          totalSubDemandItems: overview.summary.totalSubDemandItems ?? 0,
          totalGroupItems: overview.summary.totalGroupItems ?? 0,
          invitedUniqueSuppliers: overview.summary.invitedUniqueSuppliers,
          activeInvitations: overview.summary.activeInvitations,
          invitationsWithAttachments: overview.summary.invitationsWithAttachments,
          invitationsQuotedCurrentScope: overview.summary.invitationsQuotedCurrentScope,
          verifiedInvitations: overview.summary.verifiedInvitations,
          heldInvitations: overview.summary.heldInvitations,
          openClarifications: overview.summary.openClarifications,
          overdueInvitations: overview.summary.overdueInvitations,
          validComparisonScenarios: overview.summary.validComparisonScenarios,
        },
        invitationsTotal: filteredInvs.length,
        truncated,
        hint: truncated
          ? `共 ${filteredInvs.length} 条邀请，本页仅返回前 ${sliced.length} 条；可调大 invitationLimit 或调用 inquiry_workspace 查看单厂详情`
          : null,
        invitations: sliced.map((inv) => ({
          invitationId: inv.invitationId,
          eventKey: inv.eventKey,
          roundNo: inv.roundNo,
          roundTitle: inv.roundTitle,
          supplierId: inv.supplierId,
          supplierName: inv.supplierShortName || inv.supplierName,
          status: inv.status,
          isEliminated: Boolean(inv.isEliminated),
          scopeItemCount: inv.scopeItemCount,
          hasInboundAttachments: inv.hasInboundAttachments,
          hasStructuredQuoteForCurrentScope: inv.hasStructuredQuoteForCurrentScope,
          originalStatus: inv.originalStatus ?? null,
          latestVersionLabel: inv.latestVersionLabel,
          latestVersionMissingDocs: inv.latestVersionMissingDocs,
          openClarificationCount: inv.openClarificationCount,
          waitingOn: inv.waitingOn,
          waitingOnLabel: inv.waitingOnLabel,
          currentBlocker: inv.currentBlocker,
          dueDate: inv.dueDate,
          isOverdue: inv.isOverdue,
        })),
        packageSchedule: overview.packageSchedule.map((p) => ({
          packageId: p.packageId,
          packageCode: p.packageCode,
          packageName: p.packageName,
          demandItemCount: p.demandItemCount,
          invitedSupplierCount: p.invitedSupplierCount,
          quotedCurrentScopeSupplierCount: p.quotedCurrentScopeSupplierCount,
          openClarificationCount: p.openClarificationCount,
          topBlocker: p.topBlocker,
        })),
      },
    };
  } catch (err: unknown) {
    mapServiceErrorToMcp(err, '请确认 projectId 有效且当前账号为该项目成员');
  }
}

// ============================================================
// 3. supplier_search
// ============================================================
export const SupplierSearchInput = {
  keyword: z
    .string()
    .trim()
    .max(100)
    .optional()
    .describe('按供应商编号、全称、简称或主营能力关键词模糊筛选'),
  status: z
    .enum(['active', 'inactive'])
    .optional()
    .describe('按供应商档案状态过滤：active 启用、inactive 停用'),
  limit: z.number().int().min(1).max(50).default(20).describe('每页返回条数，默认 20，最大 50'),
  cursor: z.string().optional().describe('翻页游标，首页省略'),
};

const SupplierSummaryOutput = z.object({
  id: z.string().describe('供应商 UUID'),
  code: z.string().describe('供应商编号'),
  name: z.string().describe('供应商全称'),
  shortName: z.string().nullable().describe('供应商简称'),
  status: z.enum(['active', 'inactive']).describe('档案状态'),
  capabilities: z.array(z.string()).describe('主营设备能力标签'),
  contactCount: z.number().int().describe('登记联系人数量'),
  primaryContact: z
    .object({
      name: z.string(),
      role: z.string().nullable(),
      phone: z.string().nullable(),
      email: z.string().nullable(),
    })
    .nullable()
    .describe('首要联系人摘要'),
  lockVersion: z.number().int().describe('乐观锁版本号'),
});

export const SupplierSearchOutput = {
  total: z.number().int().describe('满足条件的供应商总数'),
  truncated: z.boolean().describe('是否还有未返回的下一页数据'),
  hint: z.string().nullable().describe('翻页或检索建议'),
  items: z.array(SupplierSummaryOutput).describe('当前页供应商列表'),
  nextCursor: z.string().nullable().describe('下一页分页游标'),
};

export interface SupplierSearchDeps {
  listSuppliers(actor: RequestActor): Promise<SupplierDto[]>;
}

export async function handleSupplierSearch(
  deps: SupplierSearchDeps,
  input: Infer<typeof SupplierSearchInput>,
  ctx: McpContext,
): Promise<McpToolResult<typeof SupplierSearchOutput>> {
  const caller = extractMcpCaller(ctx);
  const offset = decodeOffsetCursor(input.cursor);
  try {
    const all = await deps.listSuppliers(caller.actor);
    const kw = input.keyword?.trim().toLowerCase() ?? '';
    const filtered = all.filter((s) => {
      if (input.status && s.status !== input.status) return false;
      if (kw) {
        const hay = [s.code, s.name, s.shortName ?? '', ...(s.capabilities ?? [])]
          .join(' ')
          .toLowerCase();
        if (!hay.includes(kw)) return false;
      }
      return true;
    });
    const limit = input.limit ?? 20;
    const slice = filtered.slice(offset, offset + limit);
    const hasMore = offset + slice.length < filtered.length;
    const nextCursor = hasMore ? encodeOffsetCursor(offset + slice.length) : null;

    return {
      structuredContent: {
        total: filtered.length,
        truncated: hasMore,
        hint: hasMore
          ? `共匹配 ${filtered.length} 家供应商，本页返回 ${slice.length} 家；请传 cursor=${nextCursor} 翻页或补充 keyword`
          : null,
        items: slice.map((s) => {
          const first = s.contacts?.[0];
          return {
            id: s.id,
            code: s.code,
            name: s.name,
            shortName: s.shortName ?? null,
            status: s.status === 'inactive' ? 'inactive' : 'active',
            capabilities: s.capabilities ?? [],
            contactCount: s.contacts?.length ?? 0,
            primaryContact: first
              ? {
                  name: first.name,
                  role: first.role ?? null,
                  phone: first.phone ?? null,
                  email: first.email ?? null,
                }
              : null,
            lockVersion: s.lockVersion,
          };
        }),
        nextCursor,
      },
    };
  } catch (err: unknown) {
    mapServiceErrorToMcp(err, '请确认当前账号已加入至少一个项目或具备企业供应商维护权限');
  }
}

// ============================================================
// 4. item_search
// ============================================================
export const ItemSearchInput = {
  projectId: z.string().uuid().describe('目标采购项目 UUID'),
  keyword: z
    .string()
    .trim()
    .max(100)
    .optional()
    .describe('按设备位号/编号（如 W3、101）、设备名称、型号规格或分类路径模糊匹配'),
  itemKind: z
    .enum(['demand', 'group'])
    .optional()
    .describe('按条目类型过滤：demand 真实需求设备、group 分组标题'),
  status: z
    .enum(['active', 'inactive'])
    .optional()
    .describe('按条目状态过滤：active 启用、inactive 停用；默认返回全部'),
  onlyUnquoted: z
    .boolean()
    .default(false)
    .describe('是否仅筛选尚无当前有效报价的活跃设备项（仅看价成员生效）'),
  limit: z.number().int().min(1).max(100).default(30).describe('每页返回条数，默认 30，最大 100'),
  cursor: z.string().optional().describe('翻页游标，首页省略'),
};

const ProjectItemSummaryOutput = z.object({
  id: z.string().describe('项目设备条目 UUID'),
  itemCode: z.string().describe('设备位号/编号'),
  itemKind: z.enum(['demand', 'group']).describe('条目类型'),
  itemRole: z.enum(['main', 'accessory']).describe('设备角色（main 主项 / accessory 配套）'),
  assemblyGroup: z.string().nullable().describe('所属机组/系统名称'),
  status: z.enum(['active', 'inactive']).describe('条目状态'),
  parentId: z.string().nullable().describe('所属主项 UUID（主项为 null）'),
  categoryPath: z.string().nullable().describe('分类或工段路径'),
  name: z.string().describe('当前需求修订的设备名称'),
  modelSpec: z.string().nullable().describe('型号规格'),
  quantityRaw: z.string().nullable().describe('数量原文'),
  quantityNum: z.string().nullable().describe('标准数值数量'),
  unit: z.string().nullable().describe('计量单位'),
  operatingConditions: z.string().nullable().describe('工况与介质要求'),
  currentRevisionId: z.string().nullable().describe('当前有效需求修订 UUID'),
  revisionNo: z.number().int().describe('当前需求修订版本号'),
  specCount: z.number().int().describe('结构化技术参数条数'),
  progress: z
    .object({
      sent: z.number().int(),
      quoted: z.number().int(),
      pending: z.boolean(),
      awardedQty: z.string().nullable(),
    })
    .nullable()
    .describe('采购推进进度；无看价权限成员为 null'),
  lockVersion: z.number().int().describe('乐观锁版本号'),
});

export const ItemSearchOutput = {
  projectId: z.string().describe('项目 UUID'),
  total: z.number().int().describe('满足筛选条件的设备条目总数'),
  truncated: z.boolean().describe('是否还有下一页未返回'),
  hint: z.string().nullable().describe('翻页或缩小筛选范围提示'),
  items: z.array(ProjectItemSummaryOutput).describe('当前页设备清单列表'),
  nextCursor: z.string().nullable().describe('下一页分页游标'),
};

export interface ItemSearchDeps {
  listItems(projectId: string, actor: RequestActor): Promise<ProjectItemDto[]>;
}

export async function handleItemSearch(
  deps: ItemSearchDeps,
  input: Infer<typeof ItemSearchInput>,
  ctx: McpContext,
): Promise<McpToolResult<typeof ItemSearchOutput>> {
  const caller = extractMcpCaller(ctx);
  const offset = decodeOffsetCursor(input.cursor);
  try {
    const all = await deps.listItems(input.projectId, caller.actor);
    const kw = input.keyword?.trim().toLowerCase() ?? '';
    const filtered = all.filter((it) => {
      if (input.itemKind && it.itemKind !== input.itemKind) return false;
      if (input.status && it.status !== input.status) return false;
      if (input.onlyUnquoted) {
        if (it.status !== 'active' || it.itemKind !== 'demand') return false;
        if (it.progress && it.progress.quoted > 0) return false;
      }
      if (kw) {
        const rev = it.currentRevision;
        const hay = [
          it.itemCode,
          it.assemblyGroup ?? '',
          it.categoryPath ?? '',
          rev?.name ?? '',
          rev?.modelSpec ?? '',
          ...(it.tags ?? []),
        ]
          .join(' ')
          .toLowerCase();
        if (!hay.includes(kw)) return false;
      }
      return true;
    });
    const limit = input.limit ?? 30;
    const slice = filtered.slice(offset, offset + limit);
    const hasMore = offset + slice.length < filtered.length;
    const nextCursor = hasMore ? encodeOffsetCursor(offset + slice.length) : null;

    return {
      structuredContent: {
        projectId: input.projectId,
        total: filtered.length,
        truncated: hasMore,
        hint: hasMore
          ? `共匹配 ${filtered.length} 条设备，本页返回 ${slice.length} 条；请传 cursor=${nextCursor} 翻页或按 keyword 精准筛选`
          : null,
        items: slice.map((it) => {
          const rev = it.currentRevision;
          const prog = it.progress as
            | { sent?: number; quoted?: number; pending?: boolean; awardedQty?: string | null }
            | undefined;
          return {
            id: it.id,
            itemCode: it.itemCode,
            itemKind: it.itemKind === 'group' ? 'group' : 'demand',
            itemRole: it.itemRole === 'accessory' ? 'accessory' : 'main',
            assemblyGroup: it.assemblyGroup ?? null,
            status: it.status === 'inactive' ? 'inactive' : 'active',
            parentId: it.parentId ?? null,
            categoryPath: it.categoryPath ?? null,
            name: rev?.name ?? '',
            modelSpec: rev?.modelSpec ?? null,
            quantityRaw: rev?.quantityRaw ?? null,
            quantityNum: rev?.quantityNum ?? null,
            unit: rev?.unit ?? null,
            operatingConditions: rev?.operatingConditions ?? null,
            currentRevisionId: it.currentRevisionId ?? null,
            revisionNo: rev?.revisionNo ?? 1,
            specCount: Array.isArray(rev?.specs) ? rev.specs.length : 0,
            progress: prog
              ? {
                  sent: Number(prog.sent ?? 0),
                  quoted: Number(prog.quoted ?? 0),
                  pending: Boolean(prog.pending),
                  awardedQty: prog.awardedQty ?? null,
                }
              : null,
            lockVersion: it.lockVersion,
          };
        }),
        nextCursor,
      },
    };
  } catch (err: unknown) {
    mapServiceErrorToMcp(err, '请确认 projectId 有效且当前账号为该项目成员');
  }
}
