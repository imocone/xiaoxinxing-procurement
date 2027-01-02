import { formatRecordedVersion } from '@shared/version-format';
import { BadRequestException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { DRIZZLE_DATABASE, type PostgresJsDatabase } from '@lark-apaas/fullstack-nestjs-core';
import { sql } from 'drizzle-orm';
import type { RequestActor } from '@server/common/utils/actor.util';
import { isDateExpired, toIsoString } from '@server/common/utils/actor.util';
import { unwrapValidation } from '@server/common/utils/dto.util';
import {
  deriveCompletenessFromPurposes,
  parseDocumentPurposeGroups,
  parseOptionalTrimmedString,
} from '@server/domain';
import {
  computeProjectBudgetSummary,
  deriveInquiryState,
  formatShanghaiDate,
  isInvitationStatus,
  type ExportBudgetExcelRequest,
  type ExportLiveComparisonExcelRequest,
  type Follow,
  type InvitationProgressRow,
  type PackageScheduleRow,
  type ProjectOverviewResponse,
} from '@shared/api.interface';
import { safeReplayLegacyScenarioValid } from '@shared/quote-coverage';
import {
  AccessGuardService,
  type RawResolvedAccess,
} from '@server/modules/documents-auth/access-guard.service';
import { EvaluationService } from '@server/modules/evaluation/evaluation.service';
import { SourcingService } from '@server/modules/sourcing/sourcing.service';
import {
  renderProjectBudgetWorkbook,
  type BudgetSupplierContactInfo,
} from './budget-excel-export.util';
import { renderComparisonWorkbook } from './excel-export.util';

interface LightVersionHead {
  id: string;
  proposalId: string;
  supplierVersionNo: number;
  entryRevision: number;
  basedOnScopeCorrespondenceId: string | null;
  createdAt: string;
  missingDocs: string[];
}

interface LightProposalRow {
  id: string;
  invitationId: string;
  proposalCode: string;
  status: string;
  latestVersionId: string | null;
  versions: LightVersionHead[];
}

@Injectable()
export class ReportingService {
  constructor(
    @Inject(DRIZZLE_DATABASE) private readonly db: PostgresJsDatabase,
    private readonly accessGuard: AccessGuardService,
    private readonly evaluationService: EvaluationService,
    private readonly sourcingService: SourcingService,
  ) {}

  /** 防假进度项目总控表（单次 PG 聚合读模型：34 SQL → 1 SQL，零冗余报价行加载） */
  async getProjectOverview(
    projectId: string,
    actor: RequestActor,
  ): Promise<ProjectOverviewResponse> {
    const res = await this.db.execute(
      sql`SELECT v2_qry_overview_bundle(${projectId}::uuid, ${actor.userId}) AS result`,
    );
    const firstRow = (
      res as unknown as Array<{
        result: Record<string, unknown>;
      }>
    )[0];
    const bundle = firstRow?.result;
    if (!bundle || bundle.notFound) {
      throw new NotFoundException('项目不存在');
    }
    const access = this.accessGuard.assertResolvedAccess(bundle.access as RawResolvedAccess);
    const listChanges = (bundle.listChanges as Record<string, { pending?: number; sent?: number }> | undefined) ?? {};
    const proofs = (bundle.proofs as Record<string, 'verified' | 'held'> | undefined) ?? {};
    const internalByInv = (bundle.internalOpenByInv as Record<string, number> | undefined) ?? {};
    const lockedByInv = (bundle.lockedByInv as Record<string, boolean> | undefined) ?? {};
    const supersededByInv = (bundle.supersededByInv as Record<string, boolean> | undefined) ?? {};
    const blockingByInv = (bundle.blockingByInv as Record<string, number> | undefined) ?? {};
    const packageOffers = Array.isArray(bundle.packageOffers)
      ? (bundle.packageOffers as [string, string][])
      : [];
    const validScenarios = Array.isArray(bundle.validScenarios)
      ? (bundle.validScenarios as Array<{
          calcRuleVersion?: string | null;
          frozenSnapshot: unknown;
          exchangeRates: unknown;
        }>)
      : [];

    const proj = (bundle.project as Record<string, unknown>) ?? {};
    const demandItemIds: string[] = Array.isArray(bundle.activeDemandItemIds)
      ? (bundle.activeDemandItemIds as unknown[]).map((x) => String(x))
      : [];
    const activeMainDemandItemCount: number =
      bundle.activeMainDemandItemCount !== undefined && bundle.activeMainDemandItemCount !== null
        ? Number(bundle.activeMainDemandItemCount)
        : demandItemIds.length;
    const activeSubDemandItemCount: number =
      bundle.activeSubDemandItemCount !== undefined && bundle.activeSubDemandItemCount !== null
        ? Number(bundle.activeSubDemandItemCount)
        : 0;
    const activeGroupItemCount: number = Number(bundle.activeGroupItemCount ?? 0);
    const rawInvs = Array.isArray(bundle.invitations)
      ? (bundle.invitations as Array<Record<string, unknown>>)
      : [];
    const rawScopeRows = Array.isArray(bundle.activeScopeRows)
      ? (bundle.activeScopeRows as Array<Record<string, unknown>>)
      : [];
    const rawInboundStats = Array.isArray(bundle.inboundStats)
      ? (bundle.inboundStats as Array<Record<string, unknown>>)
      : [];
    const rawProps = Array.isArray(bundle.proposals)
      ? (bundle.proposals as Array<Record<string, unknown>>)
      : [];
    const rawVers = Array.isArray(bundle.versions)
      ? (bundle.versions as Array<Record<string, unknown>>)
      : [];
    const rawOpenClars = Array.isArray(bundle.openClarByInv)
      ? (bundle.openClarByInv as Array<Record<string, unknown>>)
      : [];
    const projectLevelOpenClars: number = Number(bundle.projectLevelOpenClars ?? 0);
    let validScenarioCount: number = Number(bundle.validScenarioCount ?? 0);
    for (const vr of validScenarios) {
      if (
        !safeReplayLegacyScenarioValid(
          vr.frozenSnapshot,
          vr.exchangeRates,
          typeof vr.calcRuleVersion === 'string' ? vr.calcRuleVersion : null,
        )
      ) {
        validScenarioCount = Math.max(0, validScenarioCount - 1);
      }
    }
    const rawPs = Array.isArray(bundle.projectSuppliers)
      ? (bundle.projectSuppliers as Array<Record<string, unknown>>)
      : [];
    const rawEs = Array.isArray(bundle.eventSuppliers)
      ? (bundle.eventSuppliers as Array<Record<string, unknown>>)
      : [];
    const rawPlans = Array.isArray(bundle.plans)
      ? (bundle.plans as Array<Record<string, unknown>>)
      : [];
    const rawPkgs = Array.isArray(bundle.packages)
      ? (bundle.packages as Array<Record<string, unknown>>)
      : [];
    const rawPkgItems = Array.isArray(bundle.packageItems)
      ? (bundle.packageItems as Array<Record<string, unknown>>)
      : [];

    const psStatusBySup: Map<string, string> = new Map(
      rawPs.map((p) => [String(p.supplierId ?? ''), String(p.participationStatus ?? 'active')]),
    );
    const esStageByKey: Map<string, string> = new Map(
      rawEs.map((e) => [
        `${String(e.eventKey ?? '')}::${String(e.supplierId ?? '')}`,
        String(e.stage ?? 'invited'),
      ]),
    );

    const scopeItemSetByCorr: Map<string, Set<string>> = new Map();
    const pkgNamesByCorr: Map<string, Set<string>> = new Map();
    for (const sr of rawScopeRows) {
      const cid: string = String(sr.correspondenceId ?? '');
      const iid: string = String(sr.projectItemId ?? '');
      if (!cid || !iid) continue;
      const sSet = scopeItemSetByCorr.get(cid) ?? new Set<string>();
      sSet.add(iid);
      scopeItemSetByCorr.set(cid, sSet);
      if (sr.sourcePackageName) {
        const pSet = pkgNamesByCorr.get(cid) ?? new Set<string>();
        pSet.add(String(sr.sourcePackageName));
        pkgNamesByCorr.set(cid, pSet);
      }
    }

    const inboundByInv: Map<string, { hasAtt: boolean; latestAt: string | null }> = new Map();
    for (const st of rawInboundStats) {
      const iid: string = String(st.invitationId ?? '');
      if (!iid) continue;
      inboundByInv.set(iid, {
        hasAtt: Boolean(st.hasInboundAttachments),
        latestAt: st.latestInboundAt ? toIsoString(st.latestInboundAt as string | Date) : null,
      });
    }

    const versByProp: Map<string, LightVersionHead[]> = new Map();
    for (const v of rawVers) {
      const propId: string = String(v.proposalId ?? '');
      const verId: string = String(v.id ?? '');
      if (!propId || !verId) continue;
      const completeness = deriveCompletenessFromPurposes(parseDocumentPurposeGroups(v.docPurposes));
      const missingDocs: string[] = completeness.missingPurposes.map((m) =>
        m === 'quote' ? '报价书' : m === 'tech_agreement' ? '技术协议' : m,
      );
      const list = versByProp.get(propId) ?? [];
      list.push({
        id: verId,
        proposalId: propId,
        supplierVersionNo: Number(v.supplierVersionNo ?? 1),
        entryRevision: Number(v.entryRevision ?? 1),
        basedOnScopeCorrespondenceId: v.basedOnScopeCorrespondenceId
          ? String(v.basedOnScopeCorrespondenceId)
          : null,
        createdAt: toIsoString(v.createdAt as string | Date | null),
        missingDocs,
      });
      versByProp.set(propId, list);
    }

    const propsByInv: Map<string, LightProposalRow[]> = new Map();
    for (const p of rawProps) {
      const invId: string = String(p.invitationId ?? '');
      const propId: string = String(p.id ?? '');
      if (!invId || !propId) continue;
      const list = propsByInv.get(invId) ?? [];
      list.push({
        id: propId,
        invitationId: invId,
        proposalCode: String(p.proposalCode ?? ''),
        status: String(p.status ?? 'active'),
        latestVersionId: p.latestVersionId ? String(p.latestVersionId) : null,
        versions: versByProp.get(propId) ?? [],
      });
      propsByInv.set(invId, list);
    }

    const openClarByInv: Map<string, number> = new Map(
      rawOpenClars.map((c) => [String(c.invitationId ?? ''), Number(c.cnt ?? 0)]),
    );

    // The invitation can cover the whole plant. Attribute a response only to
    // packages containing equipment on that specific version.
    const packagesByVersion = new Map<string, Set<string>>();
    for (const [version, pkg] of packageOffers) {
      const ids = packagesByVersion.get(version) ?? new Set<string>();
      ids.add(pkg);
      packagesByVersion.set(version, ids);
    }
    const versionsByInvitation = new Map<string, string[]>();
    const invScopeCorrById: Map<string, string | null> = new Map();

    const invitationRows: InvitationProgressRow[] = rawInvs.map((inv): InvitationProgressRow => {
      const invId: string = String(inv.id ?? '');
      const supplierId: string = String(inv.supplierId ?? '');
      const eventKey: string = String(inv.eventKey ?? '');
      const currentScopeCorrId: string | null = inv.currentScopeCorrespondenceId
        ? String(inv.currentScopeCorrespondenceId)
        : null;
      invScopeCorrById.set(invId, currentScopeCorrId);
      const pendingDraftCount: number = Number(inv.pendingDraftCount ?? 0);
      const statusStr: string = String(inv.status ?? 'draft');
      const status = isInvitationStatus(statusStr) ? statusStr : 'draft';
      const dueDate: string | null =
        inv.dueDate !== null && inv.dueDate !== undefined ? String(inv.dueDate) : null;

      const inbound = inboundByInv.get(invId);
      const hasInboundAttachments: boolean = Boolean(inbound?.hasAtt);
      const latestAttachmentAt: string | null = inbound?.hasAtt ? inbound.latestAt : null;

      const invProps: LightProposalRow[] = propsByInv.get(invId) ?? [];
      const activeProps: LightProposalRow[] = invProps.filter((p) => p.status === 'active');
      const effectiveProps: LightProposalRow[] = activeProps.length > 0 ? activeProps : invProps;

      const proposalHeads: Array<{ prop: LightProposalRow; ver: LightVersionHead }> = [];
      for (const p of effectiveProps) {
        const head = p.versions.find((v) => v.id === p.latestVersionId) ?? p.versions[0];
        if (head) proposalHeads.push({ prop: p, ver: head });
      }
      proposalHeads.sort((a, b) => b.ver.createdAt.localeCompare(a.ver.createdAt));

      const currentScopeHeads = proposalHeads.filter(({ prop, ver }) =>
        prop.status === 'active' && prop.latestVersionId === ver.id,
      );

      const usableHeads = currentScopeHeads.filter(({ ver }) => proofs[ver.id] !== 'held');
      versionsByInvitation.set(invId, usableHeads.map(({ ver }) => ver.id));
      const hasStructuredQuoteForCurrentScope: boolean = usableHeads.length > 0;
      const primaryHead = currentScopeHeads[0] ?? proposalHeads[0];
      const latestVer = primaryHead?.ver;
      const primaryProp = primaryHead?.prop;

      const latestVersionLabel: string | null = latestVer
        ? formatRecordedVersion({ ...latestVer, proposalCode: primaryProp?.proposalCode }, undefined, effectiveProps.length > 1)
        : null;
      const latestVersionMissingDocs: string[] = latestVer ? latestVer.missingDocs : [];
      const latestTechVerdict = null;
      const techVerdictStale = false;
      const approvedProposalLabel: string | null = null;

      const openClarificationCount: number = openClarByInv.get(invId) ?? 0;
      const internalOpen = internalByInv[invId] ?? 0;
      const openBlockingCount: number = blockingByInv[invId] ?? 0;
      const originalStatus = currentScopeHeads.some(h => proofs[h.ver.id] === 'held') ? 'held' as const
        : currentScopeHeads.length && currentScopeHeads.every(h => proofs[h.ver.id] === 'verified') ? 'verified' as const : undefined;
      const isEliminated: boolean =
        psStatusBySup.get(supplierId) === 'excluded' ||
        esStageByKey.get(`${eventKey}::${supplierId}`) === 'eliminated';
      const isLocked: boolean = Boolean(lockedByInv[invId]);
      const isSupersededRound: boolean = Boolean(supersededByInv[invId]);
      const isOverdue: boolean =
        !isEliminated &&
        !isLocked &&
        !isSupersededRound &&
        status !== 'closed' &&
        status !== 'declined' &&
        !hasStructuredQuoteForCurrentScope &&
        isDateExpired(dueDate);

      const unifiedState = deriveInquiryState({
        isEliminated,
        isLocked,
        listChanges: listChanges[invId],
        isSupersededRound,
        status,
        hasIssuedScope: currentScopeCorrId !== null,
        pendingScopeDraftCount: pendingDraftCount,
        hasStructuredQuoteForCurrentScope,
        hasAnyHistoricalQuote: Boolean(latestVer),
        hasInboundAttachments,
        isOverdue,
        dueDate,
        originalStatus,
        missingDocs: latestVersionMissingDocs,
        openClarificationCount,
        openBlockingCount,
        openInternalClarificationCount: internalOpen,
      });
      const waitingOn = unifiedState.waitingOn;
      const waitingOnLabel = unifiedState.waitingOnLabel;
      const currentBlocker = unifiedState.currentBlocker;

      const pkgNames: string[] = currentScopeCorrId
        ? Array.from(pkgNamesByCorr.get(currentScopeCorrId) ?? [])
        : [];

      return {
        invitationId: invId,
        roundId: String(inv.roundId ?? ''),
        eventKey,
        roundTitle: String(inv.roundTitle ?? ''),
        roundNo: Number(inv.roundNo ?? 1),
        supplierId,
        supplierName: String(inv.supplierName ?? ''),
        supplierShortName:
          inv.supplierShortName !== null && inv.supplierShortName !== undefined
            ? String(inv.supplierShortName)
            : null,
        isEliminated,
        status,
        ownerName: inv.ownerName ? String(inv.ownerName) : null,
        dueDate,
        isOverdue,
        scopeItemCount: Number(inv.currentScopeItemCount ?? 0),
        pendingDraftCount,
        hasInboundAttachments,
        latestAttachmentAt,
        hasStructuredQuoteForCurrentScope, originalStatus, internalOpen,
        latestVersionLabel,
        latestVersionMissingDocs,
        latestTechVerdict,
        techVerdictStale,
        docsReady: unifiedState.readiness.docsReady,
        noOpenBlockers: unifiedState.readiness.noOpenBlockers,
        techReadinessLabel: unifiedState.readiness.techReadinessLabel,
        approvedProposalLabel,
        openClarificationCount,
        waitingOn,
        waitingOnLabel,
        currentBlocker,
        nextActionNote: inv.nextActionNote ? String(inv.nextActionNote) : null,
        nextActionOwner: inv.nextActionOwner ? String(inv.nextActionOwner) : null,
        packageNames: pkgNames,
      };
    });

    const urgencyScore = (r: InvitationProgressRow): number => {
      if (r.isEliminated) return 9;
      if (r.isOverdue) return 0;
      if (r.waitingOn !== 'none' && r.openClarificationCount > 0) return 1;
      if (r.waitingOn === 'internal_procurement') return 2;
      if (r.waitingOn === 'supplier') return 3;
      return 4;
    };
    invitationRows.sort((a, b) => urgencyScore(a) - urgencyScore(b));

    const planMap: Map<string, string> = new Map(
      rawPlans.map((p) => [String(p.id ?? ''), String(p.name ?? '')]),
    );
    const pkgItemIdsByPkg: Map<string, Set<string>> = new Map();
    for (const pi of rawPkgItems) {
      const pid: string = String(pi.packageId ?? '');
      const iid: string = String(pi.projectItemId ?? '');
      if (!pid || !iid) continue;
      const s = pkgItemIdsByPkg.get(pid) ?? new Set<string>();
      s.add(iid);
      pkgItemIdsByPkg.set(pid, s);
    }

    const demandIdSet: Set<string> = new Set(demandItemIds);

    const packageSchedule: PackageScheduleRow[] = rawPkgs.map((pkg): PackageScheduleRow => {
      const pkgId: string = String(pkg.id ?? '');
      const planId: string = String(pkg.planId ?? '');
      const pItemIds: Set<string> = pkgItemIdsByPkg.get(pkgId) ?? new Set<string>();
      const demandCount: number = Array.from(pItemIds).filter((id) => demandIdSet.has(id)).length;

      const relatedInvs: InvitationProgressRow[] = invitationRows.filter((row) => {
        if (row.isEliminated) return false;
        const scCorrId = invScopeCorrById.get(row.invitationId);
        if (!scCorrId) return false;
        const scSet = scopeItemSetByCorr.get(scCorrId);
        if (!scSet) return false;
        for (const id of pItemIds) {
          if (scSet.has(id)) return true;
        }
        return false;
      });

      const invitedSups = new Set<string>(relatedInvs.map((r) => r.supplierId));
      const quotedVersions = (r: InvitationProgressRow) =>
        (versionsByInvitation.get(r.invitationId) ?? []).filter(id => packagesByVersion.get(id)?.has(pkgId));
      const quoted = relatedInvs.filter(r => quotedVersions(r).length > 0);
      const relevant = relatedInvs.filter(r => !r.hasStructuredQuoteForCurrentScope || quotedVersions(r).length > 0);
      const attachedSups = new Set(relevant.filter(r => r.hasInboundAttachments).map(r => r.supplierId));
      const quotedSups = new Set(quoted.map(r => r.supplierId));
      const techOkSups = new Set(quoted.filter((r) => Boolean(r.noOpenBlockers)).map((r) => r.supplierId));
      const openClars = relevant.reduce((acc, r) => acc + r.openClarificationCount, 0);
      const overdueCount = relevant.filter(r => r.isOverdue).length;
      const topBlocker = relevant[0]?.currentBlocker ??
        (relatedInvs.length ? '本包暂无报价' : '尚未向任何厂家发询本包条目');

      return {
        packageId: pkgId,
        planId,
        planName: planMap.get(planId) ?? '',
        packageCode: String(pkg.code ?? ''),
        packageName: String(pkg.name ?? ''),
        ownerName: pkg.ownerName ? String(pkg.ownerName) : null,
        targetDueDate: pkg.targetDueDate ? String(pkg.targetDueDate) : null,
        demandItemCount: demandCount,
        invitedSupplierCount: invitedSups.size,
        receivedAttachmentSupplierCount: attachedSups.size,
        quotedCurrentScopeSupplierCount: quotedSups.size,
        techAcceptableSupplierCount: techOkSups.size,
        openClarificationCount: openClars,
        overdueInvitationCount: overdueCount,
        hasValidComparisonScenario: validScenarioCount > 0,
        topBlocker,
      };
    });

    const activeInvitationRows: InvitationProgressRow[] = invitationRows.filter(
      (r) => !r.isEliminated,
    );
    const activeUniqueSupIds = new Set<string>(activeInvitationRows.map((r) => r.supplierId));
    const eliminatedUniqueSupIds = new Set<string>(
      invitationRows
        .filter((r) => r.isEliminated && !activeUniqueSupIds.has(r.supplierId))
        .map((r) => r.supplierId),
    );

    return {
      projectId: String(proj.id ?? projectId),
      projectName: String(proj.name ?? ''),
      projectCode: String(proj.code ?? ''),
      myRole: access.role,
      canWrite: access.canWrite,
      canViewPrice: access.canViewPrice,
      canManageMembers: access.canManageMembers,
      summary: {
        totalDemandItems: demandItemIds.length,
        totalMainDemandItems: activeMainDemandItemCount,
        totalSubDemandItems: activeSubDemandItemCount,
        totalGroupItems: activeGroupItemCount,
        invitedUniqueSuppliers: activeUniqueSupIds.size,
        eliminatedUniqueSuppliers: eliminatedUniqueSupIds.size,
        activeInvitations: activeInvitationRows.filter(
          (r) => r.status !== 'closed' && r.status !== 'declined',
        ).length,
        invitationsWithAttachments: activeInvitationRows.filter((r) => r.hasInboundAttachments)
          .length,
        invitationsQuotedCurrentScope: activeInvitationRows.filter(
          (r) => r.hasStructuredQuoteForCurrentScope,
        ).length,
        verifiedInvitations: activeInvitationRows.filter(r=>r.originalStatus==='verified').length,
        heldInvitations: activeInvitationRows.filter(r=>r.originalStatus==='held').length,
        invitationsTechAcceptable: activeInvitationRows.filter((r) => Boolean(r.noOpenBlockers))
          .length,
        openClarifications:
          activeInvitationRows.reduce((acc, r) => acc + r.openClarificationCount, 0) +
          projectLevelOpenClars,
        overdueInvitations: activeInvitationRows.filter((r) => r.isOverdue).length,
        validComparisonScenarios: validScenarioCount,
      },
      invitations: invitationRows,
      packageSchedule,
    };
  }

  /** 导出已保存冻结快照为 Excel（绝不重查最新数据，保证旧导出永不漂移！） */
  async exportScenarioExcel(
    projectId: string,
    scenarioId: string,
    actor: RequestActor,
  ): Promise<{ fileName: string; buffer: Buffer }> {
    const scenario = await this.evaluationService.getComparisonScenario(
      projectId,
      scenarioId,
      actor,
    );
    const buffer: Buffer = await renderComparisonWorkbook(scenario.name, scenario.frozenSnapshot, {
      savedAt: scenario.createdAt,
      notes: scenario.notes,
      exchangeRates: scenario.exchangeRates,
      calcRuleVersion: scenario.calcRuleVersion,
    });
    const safeName: string = scenario.name.replace(/[^\w\u4e00-\u9fa5-]+/g, '_');
    return {
      fileName: `${safeName}_比价快照.xlsx`,
      buffer,
    };
  }

  /** 直接导出当前实时并排比价表为 Excel（与网页共用同一计算引擎，不强制先冻结快照！） */
  async exportLiveComparisonExcel(
    projectId: string,
    dto: ExportLiveComparisonExcelRequest,
    actor: RequestActor,
  ): Promise<{ fileName: string; buffer: Buffer }> {
    await this.accessGuard.assertProjectAccess(projectId, actor, { requirePrice: true });
    const snapshot = await this.evaluationService.evaluateComparison(projectId, dto, actor);
    const title: string =
      unwrapValidation(parseOptionalTrimmedString(dto.title, '导出标题')) ?? '并排比价表';
    if (
      dto.ledgerScope !== undefined &&
      dto.ledgerScope !== 'full' &&
      dto.ledgerScope !== 'selection'
    ) {
      throw new BadRequestException('无效的 ledgerScope 参数');
    }
    const buffer: Buffer = await renderComparisonWorkbook(title, snapshot, {
      isLive: true,
      exchangeRates: dto.exchangeRates,
      ledgerScope: dto.ledgerScope ?? (dto.scopeMode === 'selected_union' ||
        (dto.scopeMode === 'custom_items' && !dto.customItemIds?.length) ? 'full' : 'selection'),
    });
    const safeName: string = title.replace(/[^\w\u4e00-\u9fa5-]+/g, '_');
    return {
      fileName: `${safeName}_${formatShanghaiDate()}.xlsx`,
      buffer,
    };
  }

  /** 导出项目全景设备预算总表 Excel（Sheet 1 详细矩阵带公式与催办表 + Sheet 2 报集团机组简表，与网页 100% 同口径） */
  async exportProjectBudgetExcel(
    projectId: string,
    dto: ExportBudgetExcelRequest,
    actor: RequestActor,
  ): Promise<{ fileName: string; buffer: Buffer }> {
    await this.accessGuard.assertProjectAccess(projectId, actor, { requirePrice: true });

    const displayUnit: 'wan' | 'yuan' = dto.displayUnit === 'yuan' ? 'yuan' : 'wan';
    const excludeSingleLineMajorDeviation = dto.excludeSingleLineMajorDeviation === true;
    const preferLocked = dto.preferLocked !== false;
    const includeEstimates = dto.includeEstimates !== false;
    const scopeMode = dto.packageId ? 'single_package' : 'custom_items';
    const titleInput = unwrapValidation(parseOptionalTrimmedString(dto.title, '导出标题'));

    // 严控连接池并发 <= 3：分两批拉齐全部权威事实
    const [evaluation, awards, followRaw] = await Promise.all([
      this.evaluationService.evaluateComparison(
        projectId,
        {
          scopeMode,
          packageId: dto.packageId ?? undefined,
          customItemIds: dto.packageId ? undefined : dto.customItemIds,
          columns: dto.columns ?? [],
          selectedLines: [],
          comparisonCurrency: dto.comparisonCurrency ?? 'CNY',
          minorUnit: dto.minorUnit ?? 2,
          exchangeRates: dto.exchangeRates ?? [],
        },
        actor,
      ),
      this.evaluationService.awards(projectId, actor),
      this.sourcingService.follow(actor, projectId),
    ]);

    const [estimates, metaRows] = await Promise.all([
      this.evaluationService.listBudgetEstimates(projectId, actor),
      this.db.execute(sql`
        SELECT
          p.code AS project_code,
          p.name AS project_name,
          COALESCE((
            SELECT jsonb_agg(jsonb_build_object(
              'id', s.id,
              'name', COALESCE(NULLIF(s.short_name, ''), s.name),
              'contacts', s.contacts_json,
              'capabilities', s.capabilities_json
            ))
            FROM (
              SELECT DISTINCT supplier_id FROM rfq_invitations WHERE project_id = ${projectId}::uuid
            ) inv_s
            JOIN suppliers s ON s.id = inv_s.supplier_id
          ), '[]'::jsonb) AS suppliers_json
        FROM projects p
        WHERE p.id = ${projectId}::uuid
        LIMIT 1
      `),
    ]);

    const meta = (
      metaRows as unknown as Array<{
        project_code: string;
        project_name: string;
        suppliers_json: unknown;
      }>
    )[0];
    if (!meta) throw new NotFoundException('项目不存在');

    const supplierContacts = new Map<string, BudgetSupplierContactInfo>();
    const rawSupList = Array.isArray(meta.suppliers_json)
      ? (meta.suppliers_json as Array<Record<string, unknown>>)
      : [];
    for (const sr of rawSupList) {
      const sid = String(sr.id ?? '');
      if (!sid) continue;
      const contactsRaw = Array.isArray(sr.contacts)
        ? (sr.contacts as Array<Record<string, unknown>>)
        : [];
      const contactParts: string[] = [];
      for (const ct of contactsRaw) {
        const cname = ct.name ? String(ct.name).trim() : '';
        const phone = ct.phone ? String(ct.phone).trim() : '';
        const role = ct.role ? String(ct.role).trim() : '';
        const piece = [cname, role ? `(${role})` : '', phone].filter(Boolean).join(' ');
        if (piece) contactParts.push(piece);
      }
      const capsRaw = Array.isArray(sr.capabilities)
        ? (sr.capabilities as unknown[]).map((x) => String(x ?? '').trim()).filter(Boolean)
        : [];
      supplierContacts.set(sid, {
        supplierId: sid,
        name: String(sr.name ?? ''),
        capabilities: capsRaw,
        contactText: contactParts.join(' / ') || '—',
      });
    }

    const followItems: Follow[] = Array.isArray(followRaw) ? (followRaw as Follow[]) : [];
    const selectedSupplierIds =
      dto.columns && dto.columns.length > 0
        ? new Set(evaluation.columns.map((c) => c.supplierId))
        : undefined;

    const summary = computeProjectBudgetSummary({
      evaluation,
      awards,
      followItems,
      estimates,
      exchangeRates: dto.exchangeRates ?? [],
      options: {
        excludeSingleLineMajorDeviation,
        preferLocked,
        includeEstimates,
        selectedSupplierIds,
      },
    });

    const buffer = await renderProjectBudgetWorkbook({
      projectCode: meta.project_code,
      projectName: meta.project_name,
      title: titleInput ?? undefined,
      displayUnit,
      excludeSingleLineMajorDeviation,
      preferLocked,
      includeEstimates,
      evaluation,
      summary,
      supplierContacts,
    });

    const baseName = (titleInput || `${meta.project_name}_设备预算总表`).replace(
      /[^\w\u4e00-\u9fa5-]+/g,
      '_',
    );
    return {
      fileName: `${baseName}_${formatShanghaiDate()}.xlsx`,
      buffer,
    };
  }
}
