import type {Follow,Notice,LetterTemplate,SavedTemplate,ClarificationAction} from '@shared/api.interface';
import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  InternalServerErrorException,
  NotFoundException,
} from '@nestjs/common';
import { DRIZZLE_DATABASE, type PostgresJsDatabase } from '@lark-apaas/fullstack-nestjs-core';
import { and, asc, desc, eq, sql } from 'drizzle-orm';
import {
  correspondence,
  letterTemplates,
  itemRequirementRevisions,
  packageItems,
  packages,
  projectItems,
  projectMembers,
  projectSuppliers,
  projects,
  rfqEventSuppliers,
  rfqInvitations,
  rfqRounds,
  scopeItems,
  suppliers,
} from '@server/database/schema';
import type { RequestActor } from '@server/common/utils/actor.util';
import {
  compareNaturalItemCode,
  mapPgCommandError,
  toIsoString,
  toPgUuidArray,
} from '@server/common/utils/actor.util';
import { unwrapValidation } from '@server/common/utils/dto.util';
import {
  computeDeltaPercentOneDecimal,
  computePayloadHash,
  hydrateScopeItemSnapshot,
  isPlainRecord,
  parseOptionalTrimmedString,
  parseOptionalUuid,
  parsePositiveSafeInt,
  parseRequiredString,
  parseRequiredUuid,
  parseStrictBoolean,
  parseUuidArray,
  scaleMinorBigInt,
  sortScopeSnapshots,
  validateDocumentLinksInput,
  validateUpdateIdentity,
} from '@server/domain';
import {
  validateClarificationActionInput,
  validatePlaceReviewIssueInput,
  validateReviewCommandInput,
  validateSaveLetterTemplatePayload,
} from '@server/domain/sourcing-validation';
import {
  isClarificationIssueType,
  isClarificationRefRole,
  isClarificationScopeKind,
  isClarificationStatus,
  isCorrespondenceDeliveryStatus,
  isCorrespondenceDirection,
  isCorrespondenceEventType,
  isEventSupplierStage,
  isInvitationStatus,
  isProjectSupplierStatus,
  isProposalTriggerType,
  isRecordChangeReason,
  isReviewType,
  isReviewVerdict,
  isRfqRoundStatus,
  type AcceptListChangeRequest,
  type AcceptListChangeResponse,
  type ClarificationDto,
  type ClarificationRefDto,
  type ConfirmScopeChangeRequest,
  type CorrespondenceDto,
  type CreateRfqAndInviteRequest,
  type EventSupplierStage,
  type InvitationWorkspaceResponse,
  type ListChangeImpactItemDto,
  type OpenNextRoundEntryInput,
  type OpenNextRoundRequest,
  type PendingScopeDraftPayload,
  type ProjectSupplierDto,
  type RecordCorrespondenceRequest,
  type UndoSupplierUpdateRequest,
  type ReviewRecordDto,
  type RfqEventSupplierDto,
  type RfqInvitationDto,
  type RfqRoundDto,
  type SavePendingScopeDraftRequest,
  type ScopeDiffResponse,
  type ScopeItemSnapshotDto,
  type UpdateEventSupplierRequest,
  type UpdateInvitationMetaRequest,
  type UpdateProjectSupplierRequest,
  type WorkbenchRoundNodeDto,
  type WorkbenchSupplierNodeDto,
  type WorkbenchVersionLeafDto,
} from '@shared/api.interface';
import {
  AccessGuardService,
  type RawResolvedAccess,
} from '@server/modules/documents-auth/access-guard.service';
import { versionEvidence,type ProofRow } from '@server/modules/responses/quote-evidence';
import { hydrateProposalsFromBundle } from '@server/modules/responses/responses.service';

const SYSTEM_NOTICE_SUMMARIES = new Set(['撤回澄清', '停询通知', '撤回本轮询价']);

const computeDelta = (
  curMinorStr: string | null,
  curCurrency: string,
  curMinorUnit: number,
  prevMinorStr: string | null,
  prevCurrency: string,
  prevMinorUnit: number,
): { deltaMinor: string | null; deltaPercent: number | null } => {
  if (!curMinorStr || !prevMinorStr || curCurrency !== prevCurrency) {
    return { deltaMinor: null, deltaPercent: null };
  }
  const targetUnit: number = Math.max(curMinorUnit, prevMinorUnit);
  const curVal: bigint = scaleMinorBigInt(BigInt(curMinorStr), curMinorUnit, targetUnit);
  const prevVal: bigint = scaleMinorBigInt(BigInt(prevMinorStr), prevMinorUnit, targetUnit);
  if (prevVal === 0n) return { deltaMinor: (curVal - prevVal).toString(), deltaPercent: null };
  const diff: bigint = curVal - prevVal;
  // Basis-point precision percentage rounded half-away-from-zero to 1 decimal place
  const pct: number | null = computeDeltaPercentOneDecimal(diff, prevVal);
  return { deltaMinor: diff.toString(), deltaPercent: pct };
};

@Injectable()
export class SourcingService {
  constructor(
    @Inject(DRIZZLE_DATABASE) private readonly db: PostgresJsDatabase,
    private readonly accessGuard: AccessGuardService,
  ) {}

  // Keep the working extracts out of immutable quotations, exports and frozen scenarios.
  async comparisonReviews(pid: string, actor: RequestActor, versionIds: string[]) {
    const rows = await this.db.execute(sql`
      SELECT v2_qry_comparison_reviews(${pid}::uuid, ${actor.userId}, ${toPgUuidArray(versionIds)}::uuid[]) AS result
    `);
    const bundle = (rows as unknown as Array<{ result?: Record<string, unknown> }>)[0]?.result;
    if (!bundle || bundle.notFound) {
      throw new NotFoundException('项目不存在');
    }
    this.accessGuard.assertResolvedAccess(bundle.access as RawResolvedAccess);
    return (bundle.sheets ?? {}) as import('@shared/review').ComparisonReviews;
  }

  async reviewTasks(pid: string, actor: RequestActor) {
    const rows = await this.db.execute(sql`
      SELECT v2_resolve_project_access(${pid}::uuid, ${actor.userId}) AS access,
        v2_qry_review_tasks(${pid}::uuid, null, ${actor.userId}) AS tasks
    `);
    const [row] = rows as unknown as {
      access: RawResolvedAccess;
      tasks: import('@shared/review').ReviewTask[];
    }[];
    this.accessGuard.assertResolvedAccess(row?.access);
    return row.tasks ?? [];
  }

  // Cache only immutable renderings, never access decisions. Recheck the project, file
  // and content-addressed rendering identity on every open, including after replacement.
  private readonly pageCache = new Map<string,{versionKey:string; bytes:Buffer}>();
  private pageCacheSize=0;
  async reviewPdf(pid:string,actor:RequestActor,doc:string) {
    const cached=this.pageCache.get(doc);
    const rows=await this.db.execute(sql`
      SELECT member.access,
        d.contains_price AS contains_price,
        CASE WHEN rp.id IS NULL THEN null ELSE (rp.id::text || ':' || rp.source_sha256 || ':' || md5(rp.pdf_base64)) END AS version_key,
        CASE WHEN rp.id IS NOT NULL AND (rp.id::text || ':' || rp.source_sha256 || ':' || md5(rp.pdf_base64))=${cached?.versionKey??null} THEN null
          ELSE rp.pdf_base64 END AS pdf
      FROM (SELECT v2_resolve_project_access(${pid}::uuid,${actor.userId}) AS access OFFSET 0) member
      LEFT JOIN documents d ON d.id=${doc}::uuid AND d.project_id=${pid}::uuid
      LEFT JOIN review_previews rp ON rp.document_id=d.id AND rp.project_id=d.project_id
        AND (member.access->>'canViewPrice'='true' OR NOT d.contains_price)
        AND d.content_sha256 IS NOT NULL AND d.content_sha256=rp.source_sha256`);
    const row=(rows as unknown as {access:RawResolvedAccess;contains_price:boolean|null;version_key:string|null;pdf:string|null}[])[0];
    this.accessGuard.assertResolvedAccess(row?.access,{requirePrice: row?.contains_price === true});
    if(!row?.version_key){
      const stale = this.pageCache.get(doc);
      if (stale) {
        this.pageCacheSize -= stale.bytes.length;
        this.pageCache.delete(doc);
      }
      throw new NotFoundException('该文件尚未生成分页预览');
    }
    if(cached?.versionKey===row.version_key)return cached.bytes;
    if(!row.pdf)throw new NotFoundException('请重新打开分页预览');
    const bytes=Buffer.from(row.pdf,'base64');
    const limit=24*1024*1024;
    if(bytes.length<=limit){
      this.pageCacheSize-=this.pageCache.get(doc)?.bytes.length??0;
      this.pageCache.delete(doc);
      for(const [key,entry] of this.pageCache){
        if(this.pageCacheSize+bytes.length<=limit)break;
        this.pageCache.delete(key);
        this.pageCacheSize-=entry.bytes.length;
      }
      this.pageCache.set(doc,{versionKey:row.version_key,bytes});
      this.pageCacheSize+=bytes.length;
    }
    return bytes;
  }

  async placeReviewIssue(projectId:string,actor:RequestActor,rawInput:{
    invitationId:string; versionId:string; issueId:string; expectedLockVersion:number;
    group?:import('@shared/review').ReviewField['group']; quoteSection?:import('@shared/review').QuoteSection; idempotencyKey:string;
  }) {
    await this.accessGuard.assertProjectAccess(projectId,actor,{requirePrice:true,requireWrite:true});
    const input = validatePlaceReviewIssueInput(rawInput);
    const key=input.quoteSection?'quoteSection':'group';
    const placement=input.quoteSection??input.group;
    if (!placement || (input.group && input.quoteSection)) throw new ConflictException('栏目无效');
    const stamp=computePayloadHash({...input,projectId,actorId:actor.userId});
    const target=sql`project_id=${projectId}::uuid AND invitation_id=${input.invitationId}::uuid
      AND id=${input.issueId}::uuid AND review_context->>'versionId'=${input.versionId}`;
    const rows=await this.db.execute(sql`
      UPDATE clarifications SET
        review_context=review_context || jsonb_build_object(${key}::text,${placement}::text,'placementHash',${stamp}::text),
        lock_version=lock_version+1
      WHERE ${target} AND lock_version=${input.expectedLockVersion} AND status='open'
        AND review_context ? 'issueKey' AND coalesce(review_context->>'wholeOffer','false')=${input.quoteSection?'true':'false'}
        AND NOT (review_context ? 'group') AND NOT (review_context ? 'quoteSection')
        AND v2_check_invitation_writable(project_id,invitation_id,(review_context->>'proposalId')::uuid)
      RETURNING id
    `).catch((err:unknown)=>mapPgCommandError(err instanceof Error && err.cause ? err.cause : err));
    const [placed]=rows as unknown as {id:string}[];
    if(placed) return placed;
    const replay=await this.db.execute(sql`
      SELECT id FROM clarifications WHERE ${target} AND review_context->>'placementHash'=${stamp}
    `);
    const [result]=replay as unknown as {id:string}[];
    if(!result) throw new ConflictException('待办已归类、已变更或询价已锁定，请重新核对');
    return result;
  }

  async reviewCommand(projectId:string,actor:RequestActor,rawData:Record<string,unknown>) {
    await this.accessGuard.assertProjectAccess(projectId,actor,{requirePrice:true,requireWrite:true});
    const data = validateReviewCommandInput(rawData);
    const payload=JSON.stringify({...data,projectId,actorId:actor.userId,actorName:actor.userName,
      payloadHash:computePayloadHash({...data,actorId:actor.userId})});
    try {
      const rows=await this.db.execute(sql`SELECT v2_cmd_agreement_review(${payload}::jsonb) AS result`);
      return (rows as unknown as {result:{id:string}}[])[0].result;
    } catch(err){return mapPgCommandError(err instanceof Error && err.cause ? err.cause:err)}
  }

  async checkLetterAccess(projectId:string,actor:RequestActor) {
    return this.accessGuard.assertProjectAccess(projectId,actor,{requirePrice:true});
  }

  async listLetters(projectId:string,actor:RequestActor):Promise<SavedTemplate[]> {
    await this.checkLetterAccess(projectId,actor);
    const templates=await this.db.select().from(letterTemplates).where(eq(letterTemplates.projectId,projectId))
      .orderBy(desc(letterTemplates.updatedAt));
    return templates.map(t=>({...t.content as LetterTemplate,id:t.id,lockVersion:t.lockVersion}));
  }

  async letterCommand(projectId:string,actor:RequestActor, data:ClarificationAction):Promise<{id:string}>;
  async letterCommand(projectId:string,actor:RequestActor, data:{template:LetterTemplate;idempotencyKey:string}):Promise<SavedTemplate>;
  async letterCommand(projectId:string,actor:RequestActor,
    rawData:ClarificationAction|{template:LetterTemplate;idempotencyKey:string}):Promise<SavedTemplate|{id:string}> {
    await this.accessGuard.assertProjectAccess(projectId,actor,{requirePrice:true,requireWrite:true});
    const data =
      'template' in rawData
        ? validateSaveLetterTemplatePayload(rawData)
        : validateClarificationActionInput(rawData);
    const payload=JSON.stringify({...data,projectId,actorId:actor.userId,actorName:actor.userName,
      payloadHash:computePayloadHash({...data,actorId:actor.userId})});
    try{
      const rows=await this.db.execute('template' in data
        ?sql`SELECT v2_cmd_save_letter(${payload}::jsonb) AS result`
        :data.action==='delete' ? sql`SELECT v2_cmd_delete_unissued_task(${payload}::jsonb) AS result`
        :sql`SELECT v2_cmd_clarification_action(${payload}::jsonb) AS result`);
      return (rows as unknown as {result:SavedTemplate|{id:string}}[])[0].result;
    }catch(err){
      return mapPgCommandError(err instanceof Error && err.cause ? err.cause:err);
    }
  }

  async follow(actor: RequestActor, projectId?: string) {
    if (projectId) {
      const rows = await this.db.execute(sql`
        SELECT v2_resolve_project_access(${projectId}::uuid, ${actor.userId}) AS access,
          v2_qry_follow(${actor.userId}, ${projectId}::uuid) AS result
      `);
      const [row] = rows as unknown as Array<{ access: RawResolvedAccess; result: Follow[] }>;
      this.accessGuard.assertResolvedAccess(row?.access);
      return row?.result ?? [];
    }
    const rows = await this.db.execute(sql`SELECT v2_qry_follow(${actor.userId}, null::uuid) AS result`);
    return (rows as unknown as Array<{ result: Follow[] }>)[0]?.result ?? [];
  }
  async notice(projectId:string,dto:Notice,actor:RequestActor){
    await this.accessGuard.assertProjectAccess(projectId,actor,{requireWrite:true,requirePrice:true});
    const p={...dto,projectId,actorId:actor.userId,actorName:actor.userName,payloadHash:computePayloadHash(dto)};
    try{
      const rows=await this.db.execute(sql`SELECT v2_cmd_notice(${JSON.stringify(p)}::jsonb) AS result`);
      const out=(rows as unknown as Array<{result?:{ok?:boolean;id?:string|null}}>)[0]?.result;
      return {ok:Boolean(out?.ok ?? true), id:out?.id ?? null};
    }catch(err){return mapPgCommandError(err)}
  }

  async acceptListChange(
    projectId: string,
    invitationId: string,
    dto: AcceptListChangeRequest,
    actor: RequestActor,
  ): Promise<AcceptListChangeResponse> {
    await this.accessGuard.assertProjectAccess(projectId, actor, {
      requirePrice: true,
      requireWrite: true,
    });
    if (!isPlainRecord(dto)) {
      throw new BadRequestException('保持现报请求体格式不正确');
    }
    const proposalVersionId = unwrapValidation(
      parseRequiredUuid(dto.proposalVersionId, 'proposalVersionId'),
    );
    const idempotencyKey = unwrapValidation(
      parseRequiredString(dto.idempotencyKey, '操作标识 idempotencyKey 不能为空'),
    );
    const itemIds =
      dto.itemIds !== undefined
        ? unwrapValidation(parseUuidArray(dto.itemIds, 'itemIds'))
        : undefined;
    const note = unwrapValidation(parseOptionalTrimmedString(dto.note, '说明'));
    const body = {
      projectId,
      invitationId,
      proposalVersionId,
      ...(itemIds && itemIds.length > 0 ? { itemIds } : {}),
      ...(note ? { note } : {}),
      actorId: actor.userId,
      actorName: actor.userName,
    };
    const payload = {
      ...body,
      idempotencyKey,
      payloadHash: computePayloadHash(body),
    };
    try {
      const rows = await this.db.execute(
        sql`SELECT v2_cmd_accept_list_change(${JSON.stringify(payload)}::jsonb) AS result`,
      );
      const out = (rows as unknown as Array<{ result: AcceptListChangeResponse }>)[0]?.result;
      if (!out || !out.ok) {
        throw new InternalServerErrorException('保持现报命令未返回有效回执');
      }
      return out;
    } catch (err: unknown) {
      return mapPgCommandError(err instanceof Error && err.cause ? err.cause : err);
    }
  }

  async listRounds(projectId: string, actor: RequestActor): Promise<RfqRoundDto[]> {
    const access = await this.accessGuard.assertProjectAccess(projectId, actor);
    const rows = await this.db
      .select()
      .from(rfqRounds)
      .where(eq(rfqRounds.projectId, projectId))
      .orderBy(desc(rfqRounds.createdAt));

    return rows.map(
      (r: typeof rfqRounds.$inferSelect): RfqRoundDto => ({
        id: r.id,
        projectId: r.projectId,
        eventKey: r.eventKey,
        title: r.title,
        roundNo: r.roundNo,
        sourcePackageId: r.sourcePackageId,
        status: isRfqRoundStatus(r.status) ? r.status : 'active',
        notes: access.canViewPrice ? r.notes : null,
        createdAt: toIsoString(r.createdAt),
      }),
    );
  }

  async listInvitations(projectId: string, actor: RequestActor): Promise<RfqInvitationDto[]> {
    const access = await this.accessGuard.assertProjectAccess(projectId, actor);

    const invs = await this.db
      .select()
      .from(rfqInvitations)
      .where(eq(rfqInvitations.projectId, projectId))
      .orderBy(desc(rfqInvitations.createdAt));

    if (invs.length === 0) return [];

    const roundRows = await this.db
      .select()
      .from(rfqRounds)
      .where(eq(rfqRounds.projectId, projectId));
    const roundMap: Map<string, typeof rfqRounds.$inferSelect> = new Map(
      roundRows.map((r) => [r.id, r]),
    );

    const supIds: string[] = Array.from(new Set(invs.map((i) => i.supplierId)));
    const supRows = await this.db
      .select()
      .from(suppliers)
      .where(sql`${suppliers.id} = ANY(${toPgUuidArray(supIds)}::uuid[])`);
    const supMap: Map<string, typeof suppliers.$inferSelect> = new Map(
      supRows.map((s) => [s.id, s]),
    );

    const currentScopeCorrIds: string[] = invs
      .map((i) => i.currentScopeCorrespondenceId)
      .filter((id: string | null): id is string => Boolean(id));

    const scopeCounts: Map<string, number> = new Map<string, number>();
    if (currentScopeCorrIds.length > 0) {
      const scRows = await this.db
        .select({ correspondenceId: scopeItems.correspondenceId })
        .from(scopeItems)
        .where(
          sql`${scopeItems.correspondenceId} = ANY(${toPgUuidArray(currentScopeCorrIds)}::uuid[])`,
        );
      for (const sr of scRows) {
        scopeCounts.set(sr.correspondenceId, (scopeCounts.get(sr.correspondenceId) ?? 0) + 1);
      }
    }

    const pendingRows = await this.db
      .select({ invitationId: correspondence.invitationId })
      .from(correspondence)
      .where(
        and(
          eq(correspondence.projectId, projectId),
          eq(correspondence.deliveryStatus, 'pending_notify'),
        ),
      );
    const pendingCounts: Map<string, number> = new Map<string, number>();
    for (const pr of pendingRows) {
      pendingCounts.set(pr.invitationId, (pendingCounts.get(pr.invitationId) ?? 0) + 1);
    }

    return invs.map((inv: typeof rfqInvitations.$inferSelect): RfqInvitationDto => {
      const round = roundMap.get(inv.roundId);
      const sup = supMap.get(inv.supplierId);
      return {
        id: inv.id,
        projectId: inv.projectId,
        roundId: inv.roundId,
        eventKey: round?.eventKey ?? '',
        roundTitle: round?.title ?? '',
        roundNo: round?.roundNo ?? 1,
        supplierId: inv.supplierId,
        supplierCode: sup?.code ?? '',
        supplierName: sup?.name ?? '',
        supplierShortName: sup?.shortName ?? null,
        ownerUserId: inv.ownerUserId,
        ownerName: inv.ownerName,
        dueDate: inv.dueDate,
        status: isInvitationStatus(inv.status) ? inv.status : 'draft',
        predecessorInvitationId: inv.predecessorInvitationId,
        copiedFromScopeId: inv.copiedFromScopeId,
        currentScopeCorrespondenceId: inv.currentScopeCorrespondenceId,
        currentScopeItemCount: inv.currentScopeCorrespondenceId
          ? scopeCounts.get(inv.currentScopeCorrespondenceId) ?? 0
          : 0,
        pendingDraftCount: pendingCounts.get(inv.id) ?? 0,
        nextActionNote: access.canViewPrice ? inv.nextActionNote : null,
        nextActionOwner: inv.nextActionOwner,
        lockVersion: inv.lockVersion,
        createdAt: toIsoString(inv.createdAt),
        updatedAt: toIsoString(inv.updatedAt),
      };
    });
  }

  /**
   * 轻量级 3 级工作台左树（单次 PG 聚合查询：20 SQL → 1 SQL！）
   */
  async getWorkbenchTree(
    projectId: string,
    actor: RequestActor,
  ): Promise<WorkbenchSupplierNodeDto[]> {
    const res = await this.db.execute(
      sql`SELECT
        (SELECT jsonb_object_agg(e.invitation_id,e.entries) FROM (
          SELECT invitation_id,jsonb_agg(jsonb_build_object('id',id,'direction',direction,'channel',channel,
          'eventType',event_type,'deliveryStatus',delivery_status,'occurredAt',occurred_at,
          'targetProposalId',target_proposal_id,'basedOnScopeId',based_on_scope_id,
          'summary',summary,
          'createdAt',_created_at,'supplementTo',supplement_to,'requestId',request_id) ORDER BY _created_at) entries
          FROM correspondence WHERE project_id=${projectId}::uuid AND delivery_status IN ('notified','received')
          -- A supplementary note belongs to the existing request, never a new exchange.
          AND NOT (direction='internal_note' AND event_type='follow_up' AND request_id IS NOT NULL)
          GROUP BY invitation_id) e) AS events,
        (SELECT jsonb_object_agg(i.id,true) FROM rfq_invitations i
          JOIN rfq_rounds r ON i.round_id=r.id
          JOIN purchase_awards a ON a.project_id=i.project_id AND a.event_key=r.event_key
            AND a.supplier_id=i.supplier_id AND a.withdrawn_at IS NULL
          WHERE i.project_id=${projectId}::uuid) AS locks,
        (SELECT jsonb_object_agg(a.version_id,'原表待核'::text)
          FROM agreement_reviews a WHERE a.project_id=${projectId}::uuid AND a.sheet ? 'origins'
          AND NOT EXISTS(SELECT 1 FROM command_receipts r WHERE r.project_id=a.project_id
            AND r.command_type='quote_verified' AND r.idempotency_key=a.version_id::text)) AS holds,
        (SELECT jsonb_object_agg(q.proposal_version_id, true)
          FROM (
            SELECT proposal_version_id
            FROM quote_lines
            WHERE project_id=${projectId}::uuid
              AND response_type='offered'
              AND pricing_role NOT IN ('info_breakdown','included_in_line')
              AND supplier_line_total_minor IS NULL
            GROUP BY proposal_version_id
          ) q) AS incomplete,
        (SELECT jsonb_object_agg(imp.invitation_id, imp.cnt)
          FROM (
            SELECT
              sp.invitation_id,
              COUNT(DISTINCT pi.id)::int AS cnt
            FROM supplier_proposals sp
            JOIN proposal_versions pv ON pv.id = sp.latest_version_id
            JOIN quote_lines ql ON ql.proposal_version_id = pv.id AND ql.response_type = 'offered'
            JOIN quote_line_items qli ON qli.quote_line_id = ql.id AND qli.coverage_role IN ('supply_primary', 'supply_included')
            JOIN project_items pi ON pi.id = qli.project_item_id AND pi.project_id = sp.project_id
            LEFT JOIN scope_items si
              ON si.correspondence_id = pv.based_on_scope_correspondence_id
             AND si.project_item_id = pi.id
            WHERE sp.project_id = ${projectId}::uuid
              AND sp.status = 'active'
              AND (
                (pi.status = 'inactive' AND COALESCE(pv.accepted_item_revisions_json ->> pi.id::text, '') <> 'inactive_acknowledged')
                OR (
                  pi.status = 'active'
                  AND pi.current_revision_id IS NOT NULL
                  AND si.item_requirement_revision_id IS DISTINCT FROM pi.current_revision_id
                  AND COALESCE(pv.accepted_item_revisions_json ->> pi.id::text, '') IS DISTINCT FROM pi.current_revision_id::text
                )
              )
              AND NOT EXISTS (
                SELECT 1
                FROM clarifications cl
                WHERE cl.project_id = sp.project_id
                  AND cl.invitation_id = sp.invitation_id
                  AND cl.status IN ('sent', 'replied_pending_verify')
                  AND (COALESCE(cl.review_context->>'listChangeRequote', 'false') = 'true' OR cl.issue_type = 'scope_gap')
              )
              AND NOT EXISTS (
                SELECT 1
                FROM rfq_invitations inv
                JOIN correspondence sc ON sc.id = inv.current_scope_correspondence_id
                WHERE inv.id = sp.invitation_id
                  AND inv.project_id = sp.project_id
                  AND sc.event_type = 'scope_change'
                  AND sc.delivery_status = 'notified'
                  AND sc.id IS DISTINCT FROM pv.based_on_scope_correspondence_id
                  AND COALESCE(sc.summary, '') NOT LIKE '%同步至当前激活设备清单 V%'
              )
            GROUP BY sp.invitation_id
          ) imp) AS list_impacts,
        v2_qry_workbench_tree(${projectId}::uuid, ${actor.userId}) AS result`,
    );
    const [index] = res as unknown as {
      holds?: Record<string, string>;
      incomplete?: Record<string, boolean>;
      locks?: Record<string, boolean>;
      events?: Record<string, WorkbenchRoundNodeDto['events']>;
      list_impacts?: Record<string, number>;
    }[];
    const firstRow = (res as unknown as Array<{ result: Record<string, unknown> }>)[0];
    const bundle = firstRow?.result;
    if (!bundle || bundle.notFound) {
      throw new NotFoundException('项目不存在');
    }
    const access = this.accessGuard.assertResolvedAccess(bundle.access as RawResolvedAccess);

    const rawPs = Array.isArray(bundle.projectSuppliers)
      ? (bundle.projectSuppliers as Array<Record<string, unknown>>)
      : [];
    if (rawPs.length === 0) return [];

    const rawEs = Array.isArray(bundle.eventSuppliers)
      ? (bundle.eventSuppliers as Array<Record<string, unknown>>)
      : [];
    const rawInvs = Array.isArray(bundle.invitations)
      ? (bundle.invitations as Array<Record<string, unknown>>)
      : [];
    const rawProps = Array.isArray(bundle.proposals)
      ? (bundle.proposals as Array<Record<string, unknown>>)
      : [];
    const rawVers = Array.isArray(bundle.versions)
      ? (bundle.versions as Array<Record<string, unknown>>)
      : [];
    const rawSupDocs = Array.isArray(bundle.supDocCounts)
      ? (bundle.supDocCounts as Array<Record<string, unknown>>)
      : [];
    const rawInvDocs = Array.isArray(bundle.invInboundDocCounts)
      ? (bundle.invInboundDocCounts as Array<Record<string, unknown>>)
      : [];
    const rawClars = Array.isArray(bundle.clarificationStats)
      ? (bundle.clarificationStats as Array<Record<string, unknown>>)
      : [];

    const esMap: Map<string, { stage: string; lockVersion: number }> = new Map(
      rawEs.map((e) => [
        `${String(e.eventKey ?? '')}::${String(e.supplierId ?? '')}`,
        { stage: String(e.stage ?? 'active'), lockVersion: Number(e.lockVersion ?? 1) },
      ]),
    );

    const writableIds = new Set(rawInvs.filter((i) => i.writable === true).map((i) => String(i.id)));
    const invitations: RfqInvitationDto[] = rawInvs.map((inv): RfqInvitationDto => {
      const statusStr: string = String(inv.status ?? 'draft');
      return {
        id: String(inv.id ?? ''),
        projectId: String(inv.projectId ?? projectId),
        roundId: String(inv.roundId ?? ''),
        eventKey: String(inv.eventKey ?? ''),
        roundTitle: String(inv.roundTitle ?? ''),
        roundNo: Number(inv.roundNo ?? 1),
        supplierId: String(inv.supplierId ?? ''),
        supplierCode: String(inv.supplierCode ?? ''),
        supplierName: String(inv.supplierName ?? ''),
        supplierShortName: inv.supplierShortName ? String(inv.supplierShortName) : null,
        ownerUserId: inv.ownerUserId ? String(inv.ownerUserId) : null,
        ownerName: inv.ownerName ? String(inv.ownerName) : null,
        dueDate: inv.dueDate ? String(inv.dueDate) : null,
        status: isInvitationStatus(statusStr) ? statusStr : 'draft',
        predecessorInvitationId: inv.predecessorInvitationId
          ? String(inv.predecessorInvitationId)
          : null,
        copiedFromScopeId: inv.copiedFromScopeId ? String(inv.copiedFromScopeId) : null,
        currentScopeCorrespondenceId: inv.currentScopeCorrespondenceId
          ? String(inv.currentScopeCorrespondenceId)
          : null,
        currentScopeItemCount: Number(inv.currentScopeItemCount ?? 0),
        pendingDraftCount: Number(inv.pendingDraftCount ?? 0),
        nextActionNote: access.canViewPrice && inv.nextActionNote ? String(inv.nextActionNote) : null,
        nextActionOwner: inv.nextActionOwner ? String(inv.nextActionOwner) : null,
        lockVersion: Number(inv.lockVersion ?? 1),
        createdAt: toIsoString(inv.createdAt as string | Date | null),
        updatedAt: toIsoString(inv.updatedAt as string | Date | null),
      };
    });

    const hasSuccessorSet: Set<string> = new Set<string>();
    for (const inv of invitations) {
      // Discarded unissued drafts (status='declined' with no notified scope) must NOT block re-opening the next round
      if (inv.predecessorInvitationId && !(inv.status === 'declined' && !inv.currentScopeCorrespondenceId)) {
        hasSuccessorSet.add(inv.predecessorInvitationId);
      }
    }

    const propMap: Map<
      string,
      { proposalCode: string; title: string; latestVersionId: string | null; hasDraft: boolean }
    > = new Map();
    const hasDraftByInv: Map<string, boolean> = new Map();
    for (const p of rawProps) {
      const id: string = String(p.id ?? '');
      const invId: string = String(p.invitationId ?? '');
      const hasDraft: boolean = Boolean(p.hasDraft);
      propMap.set(id, {
        proposalCode: String(p.proposalCode ?? 'S1'),
        title: access.canViewPrice ? String(p.title ?? '主方案') : '报价方案',
        latestVersionId: p.latestVersionId ? String(p.latestVersionId) : null,
        hasDraft,
      });
      if (hasDraft && invId) hasDraftByInv.set(invId, true);
    }

    const supDocCountMap: Map<string, number> = new Map(
      rawSupDocs.map((d) => [String(d.supplierId ?? ''), Number(d.cnt ?? 0)]),
    );
    const invDocCountMap: Map<string, number> = new Map(
      rawInvDocs.map((d) => [String(d.invitationId ?? ''), Number(d.cnt ?? 0)]),
    );
    const openClarByInv: Map<string, number> = new Map();
    const totalClarByInv: Map<string, number> = new Map();
    for (const c of rawClars) {
      const invId: string = String(c.invitationId ?? '');
      if (!invId) continue;
      openClarByInv.set(invId, Number(c.openCnt ?? 0));
      totalClarByInv.set(invId, Number(c.totalCnt ?? 0));
    }

    const versionsByInv: Map<string, WorkbenchVersionLeafDto[]> = new Map();
    const seenPropSupVer: Set<string> = new Set();
    for (const v of rawVers) {
      const propId: string = String(v.proposalId ?? '');
      const supVerNo: number = Number(v.supplierVersionNo ?? 1);
      const key: string = `${propId}::${supVerNo}`;
      if (seenPropSupVer.has(key)) continue;
      seenPropSupVer.add(key);

      const propInfo = propMap.get(propId);
      const verId: string = String(v.id ?? '');
      const invId: string = String(v.invitationId ?? '');
      const coverStr: string | null =
        v.coverTotalMinor !== null && v.coverTotalMinor !== undefined
          ? String(v.coverTotalMinor)
          : null;
      const linesSumStr: string | null =
        v.linesSum !== null && v.linesSum !== undefined ? String(v.linesSum) : null;
      const isIncomplete: boolean = Boolean(index.incomplete?.[verId]);
      const rawHeadline: string | null = access.canViewPrice
        ? coverStr ?? (isIncomplete ? null : linesSumStr)
        : null;

      const list: WorkbenchVersionLeafDto[] = versionsByInv.get(invId) ?? [];
      list.push({
        proposalId: propId,
        proposalCode: propInfo?.proposalCode ?? 'S1',
        proposalTitle: propInfo?.title ?? '主方案',
        versionId: verId,
        requestId: access.canViewPrice && v.requestId ? String(v.requestId) : null,
        receiptId: access.canViewPrice && v.receiptId ? String(v.receiptId) : null,
        previousVersionId: access.canViewPrice && v.previousVersionId ? String(v.previousVersionId) : null,
        triggerType: access.canViewPrice && typeof v.triggerType === 'string' && isProposalTriggerType(v.triggerType)
          ? v.triggerType : undefined,
        recordChangeReason: access.canViewPrice && typeof v.recordChangeReason === 'string' && isRecordChangeReason(v.recordChangeReason)
          ? v.recordChangeReason : undefined,
        recordChangeNote: access.canViewPrice && v.recordChangeNote ? String(v.recordChangeNote) : null,
        supplierVersionNo: supVerNo,
        entryRevision: Number(v.entryRevision ?? 1),
        isLatest: propInfo?.latestVersionId === verId,
        currency: String(v.currency ?? 'CNY'),
        minorUnit: Number(v.minorUnit ?? 2),
        integrityHold:index.holds?.[verId],
        headlineTotalMinor: rawHeadline,
        deltaMinorFromPrev: null,
        deltaPercentFromPrev: null,
        docCount: Number(v.docCount ?? 0),
        lineCount: Number(v.lineCount ?? 0),
        quoteDate: v.quoteDate ? String(v.quoteDate) : null,
        createdAt: toIsoString(v.createdAt as string | Date | null),
      });
      versionsByInv.set(invId, list);
    }

    for (const list of versionsByInv.values()) {
      const prevByProp: Map<string, WorkbenchVersionLeafDto> = new Map();
      for (const leaf of list) {
        const prev = prevByProp.get(leaf.proposalId);
        if (prev && !prev.integrityHold && !leaf.integrityHold) {
          const d = computeDelta(
            leaf.headlineTotalMinor,
            leaf.currency,
            leaf.minorUnit,
            prev.headlineTotalMinor,
            prev.currency,
            prev.minorUnit,
          );
          leaf.deltaMinorFromPrev = d.deltaMinor;
          leaf.deltaPercentFromPrev = d.deltaPercent;
        }
        prevByProp.set(leaf.proposalId, leaf);
      }
    }

    const invsBySup: Map<string, RfqInvitationDto[]> = new Map();
    for (const inv of invitations) {
      const list = invsBySup.get(inv.supplierId) ?? [];
      list.push(inv);
      invsBySup.set(inv.supplierId, list);
    }

    const nodes: WorkbenchSupplierNodeDto[] = rawPs.map((ps): WorkbenchSupplierNodeDto => {
      const supId: string = String(ps.supplierId ?? '');
      const supInvs: RfqInvitationDto[] = (invsBySup.get(supId) ?? []).sort((a, b) => {
        if (a.eventKey !== b.eventKey) return a.eventKey.localeCompare(b.eventKey);
        return a.roundNo - b.roundNo;
      });
      const distinctEventKeys: string[] = Array.from(new Set(supInvs.map((i) => i.eventKey)));

      const roundNodes: WorkbenchRoundNodeDto[] = [];
      const latestRoundPriceByInvId: Map<
        string,
        { minor: string | null; currency: string; minorUnit: number }
      > = new Map();

      for (const inv of supInvs) {
        const es = esMap.get(`${inv.eventKey}::${supId}`);
        const stage: EventSupplierStage =
          es && isEventSupplierStage(es.stage) ? es.stage : 'active';
        const vers: WorkbenchVersionLeafDto[] = versionsByInv.get(inv.id) ?? [];
        const latestLeaf: WorkbenchVersionLeafDto | undefined =
          vers.find((v) => v.isLatest) ?? vers[vers.length - 1];

        const latestMinor: string | null = latestLeaf?.headlineTotalMinor ?? null;
        const latestCurrency: string = latestLeaf?.currency ?? 'CNY';
        const latestMinorUnit: number = latestLeaf?.minorUnit ?? 2;
        latestRoundPriceByInvId.set(inv.id, {
          minor: latestMinor,
          currency: latestCurrency,
          minorUnit: latestMinorUnit,
        });

        let deltaMinorFromPrevRound: string | null = null;
        let deltaPercentFromPrevRound: number | null = null;
        if (inv.predecessorInvitationId) {
          const prevInfo = latestRoundPriceByInvId.get(inv.predecessorInvitationId);
          if (prevInfo) {
            const d = computeDelta(
              latestMinor,
              latestCurrency,
              latestMinorUnit,
              prevInfo.minor,
              prevInfo.currency,
              prevInfo.minorUnit,
            );
            deltaMinorFromPrevRound = d.deltaMinor;
            deltaPercentFromPrevRound = d.deltaPercent;
          }
        }

        // Supplier-wide files include cancelled batches and unrelated qualifications.
        const invDocCount = invDocCountMap.get(inv.id) ?? 0;

        roundNodes.push({
          locked: Boolean(index.locks?.[inv.id]),
          writable: access.canWrite && access.canViewPrice && writableIds.has(inv.id),
          events: (index.events?.[inv.id] ?? [])
            .filter((c) => access.canViewPrice || (!c.targetProposalId && c.eventType !== 'supplier_update'))
            .map((c) =>
              access.canViewPrice
                ? c
                : {
                    ...c,
                    summary: c.summary && SYSTEM_NOTICE_SUMMARIES.has(c.summary) ? c.summary : undefined,
                  },
            ),
          invitation: inv,
          eventStage: stage,
          eventStageLockVersion: es?.lockVersion ?? 1,
          hasNextRound: hasSuccessorSet.has(inv.id),
          docCount: invDocCount,
          openClarificationCount: openClarByInv.get(inv.id) ?? 0,
          totalClarificationCount: totalClarByInv.get(inv.id) ?? 0,
          listChangeImpactCount: access.canViewPrice ? Number(index.list_impacts?.[inv.id] ?? 0) : 0,
          hasDraft: hasDraftByInv.get(inv.id) ?? false,
          versions: vers,
          latestIntegrityHold:latestLeaf?.integrityHold,
          latestHeadlineMinor: latestMinor,
          latestCurrency,
          latestMinorUnit,
          deltaMinorFromPrevRound,
          deltaPercentFromPrevRound,
        });
      }

      const activeLatestRound = [...roundNodes]
        .reverse()
        .find((r) => r.versions.length > 0);
      const totalOpenClar: number = roundNodes.reduce((s, r) => s + r.openClarificationCount, 0);
      const totalListImpact: number = roundNodes.reduce((s, r) => s + (r.listChangeImpactCount ?? 0), 0);
      const allEventsEliminated: boolean =
        distinctEventKeys.length > 0 &&
        distinctEventKeys.every((ek: string) => {
          const es = esMap.get(`${ek}::${supId}`);
          return es?.stage === 'eliminated';
        });

      const partStatusStr: string = String(ps.participationStatus ?? 'active');
      const psDto: ProjectSupplierDto = {
        id: String(ps.id ?? ''),
        projectId: String(ps.projectId ?? projectId),
        supplierId: supId,
        supplierCode: String(ps.supplierCode ?? ''),
        supplierName: String(ps.supplierName ?? ''),
        supplierShortName: ps.supplierShortName ? String(ps.supplierShortName) : null,
        participationStatus: isProjectSupplierStatus(partStatusStr) ? partStatusStr : 'active',
        statusReason: access.canViewPrice && ps.statusReason ? String(ps.statusReason) : null,
        statusChangedBy: ps.statusChangedBy ? String(ps.statusChangedBy) : null,
        statusChangedAt: ps.statusChangedAt ? toIsoString(ps.statusChangedAt as string | Date) : null,
        ownerUserId: ps.ownerUserId ? String(ps.ownerUserId) : null,
        ownerName: ps.ownerName ? String(ps.ownerName) : null,
        notes: access.canViewPrice && ps.notes ? String(ps.notes) : null,
        sortOrder: Number(ps.sortOrder ?? 0),
        lockVersion: Number(ps.lockVersion ?? 1),
      };

      return {
        projectSupplier: psDto,
        distinctEventKeys,
        rounds: roundNodes,
        latestIntegrityHold:activeLatestRound?.latestIntegrityHold,
        latestHeadlineMinor: activeLatestRound?.latestHeadlineMinor ?? null,
        latestCurrency: activeLatestRound?.latestCurrency ?? 'CNY',
        latestMinorUnit: activeLatestRound?.latestMinorUnit ?? 2,
        totalDocCount: supDocCountMap.get(supId) ?? 0,
        openClarificationCount: totalOpenClar,
        listChangeImpactCount: totalListImpact,
        allEventsEliminated,
      };
    });

    nodes.sort((a, b) => {
      const aGrey: number =
        a.projectSupplier.participationStatus === 'excluded' || a.allEventsEliminated ? 1 : 0;
      const bGrey: number =
        b.projectSupplier.participationStatus === 'excluded' || b.allEventsEliminated ? 1 : 0;
      if (aGrey !== bGrey) return aGrey - bGrey;
      return a.projectSupplier.sortOrder - b.projectSupplier.sortOrder;
    });

    return nodes;
  }

  /** 单厂家邀请工作区一次打包返回（1 HTTP + 1 SQL 替代原 5 并发接口 / ~30 SQL） */
  async getInvitationWorkspace(
    projectId: string,
    invitationId: string,
    actor: RequestActor,
  ): Promise<InvitationWorkspaceResponse> {
    const res = await this.db.execute(
      sql`SELECT
        ${versionEvidence(projectId, actor.userId, invitationId, true)} AS evidence,
        (SELECT COALESCE(jsonb_object_agg(sc_by_corr.correspondence_id::text, jsonb_build_object(
            'correspondenceId', sc_by_corr.correspondence_id,
            'items', sc_by_corr.items
          )), '{}'::jsonb)
         FROM (
           SELECT
             c.id AS correspondence_id,
             COALESCE(
               jsonb_agg(
                 jsonb_build_object(
                   'projectItemId', si.project_item_id,
                   'itemRequirementRevisionId', si.item_requirement_revision_id,
                   'itemCode', COALESCE(NULLIF(TRIM(si.snapshot_item_code), ''), pi.item_code, ''),
                   'inquiryQuantity', si.inquiry_quantity
                 )
                 ORDER BY COALESCE(si.snapshot_sort_order, pi.sort_order, 0), COALESCE(NULLIF(TRIM(si.snapshot_item_code), ''), pi.item_code, '')
               ) FILTER (WHERE si.id IS NOT NULL),
               '[]'::jsonb
             ) AS items
           FROM correspondence c
           LEFT JOIN scope_items si ON si.correspondence_id = c.id AND si.project_id = c.project_id
           LEFT JOIN project_items pi ON pi.id = si.project_item_id AND pi.project_id = c.project_id
           WHERE c.project_id = ${projectId}::uuid
             AND c.invitation_id = ${invitationId}::uuid
             AND c.direction = 'outbound'
             AND c.delivery_status = 'notified'
             AND c.event_type IN ('initial_rfq', 'scope_change')
           GROUP BY c.id
         ) sc_by_corr) AS scope_snapshots_by_id,
        v2_qry_invitation_agreement(${projectId}::uuid, ${actor.userId}, ${invitationId}::uuid) AS agreement,
        v2_is_inquiry_locked(${invitationId}::uuid) AS locked,
        (SELECT COALESCE(p.active_list_version_no, 1) FROM projects p WHERE p.id = ${projectId}::uuid) AS active_list_version_no,
        v2_qry_list_change_impacts(${projectId}::uuid, ${actor.userId}, ${invitationId}::uuid) AS list_change_impacts,
        ws.result
      FROM (
        SELECT v2_qry_invitation_workspace(${projectId}::uuid, ${actor.userId}, ${invitationId}::uuid) AS result
      ) ws`,
    );
    const firstRow = (res as unknown as Array<{ result: Record<string, unknown> }>)[0];
    const bundle = firstRow?.result;
    if (!bundle || bundle.notFound) {
      throw new NotFoundException(
        bundle?.reason === 'invitation' ? '邀请记录不存在' : '项目不存在',
      );
    }
    const access = this.accessGuard.assertResolvedAccess(bundle.access as RawResolvedAccess);

    const proposals = hydrateProposalsFromBundle(
      (bundle.proposalsBundle as Record<string, unknown>) ?? {},
      access.canViewPrice,
      (firstRow as ProofRow).evidence,
    );

    const rawCorrs = Array.isArray(bundle.correspondences)
      ? (bundle.correspondences as Array<Record<string, unknown>>)
      : [];
    const correspondences: CorrespondenceDto[] = rawCorrs
      .filter((c) => access.canViewPrice || (!c.targetProposalId && c.eventType !== 'supplier_update'))
      .map((c): CorrespondenceDto => {
      const dirStr: string = String(c.direction ?? 'outbound');
      const evtStr: string = String(c.eventType ?? 'follow_up');
      const delStr: string = String(c.deliveryStatus ?? 'notified');
      return {
        id: String(c.id ?? ''),
        projectId: String(c.projectId ?? projectId),
        invitationId: String(c.invitationId ?? invitationId),
        requestId: c.requestId ? String(c.requestId) : null,
        supplementTo: c.supplementTo ? String(c.supplementTo) : null,
        targetProposalId: c.targetProposalId ? String(c.targetProposalId) : null,
        basedOnScopeId: c.basedOnScopeId ? String(c.basedOnScopeId) : null,
        cancelledAt: c.cancelledAt ? toIsoString(c.cancelledAt as string | Date) : null,
        cancelledBy: access.canViewPrice && c.cancelledBy ? String(c.cancelledBy) : null,
        cancelReason: access.canViewPrice && c.cancelReason ? String(c.cancelReason) : null,
        direction: isCorrespondenceDirection(dirStr) ? dirStr : 'outbound',
        eventType: isCorrespondenceEventType(evtStr) ? evtStr : 'follow_up',
        deliveryStatus: isCorrespondenceDeliveryStatus(delStr) ? delStr : 'notified',
        prevScopeCorrespondenceId: c.prevScopeCorrespondenceId
          ? String(c.prevScopeCorrespondenceId)
          : null,
        pendingScopePayload: access.canViewPrice ? (c.pendingScopePayload as PendingScopeDraftPayload | null) ?? null : null,
        occurredAt: c.occurredAt ? toIsoString(c.occurredAt as string | Date) : null,
        channel: c.channel ? String(c.channel) : null,
        actorName: String(c.actorName ?? ''),
        summary: String(c.summary ?? ''),
        detailNote: c.detailNote ? String(c.detailNote) : null,
        createdAt: toIsoString(c.createdAt as string | Date | null),
        documentIds: Array.isArray(c.documentIds)
          ? (c.documentIds as unknown[]).map((x) => String(x))
          : [],
        scopeItemCount:
          c.scopeItemCount !== null && c.scopeItemCount !== undefined
            ? Number(c.scopeItemCount)
            : undefined,
      };
    });

    let scopeSnapshot: ScopeDiffResponse | null = null;
    if (bundle.scopeSnapshot && typeof bundle.scopeSnapshot === 'object') {
      const rawSnap = bundle.scopeSnapshot as Record<string, unknown>;
      const rawItems = Array.isArray(rawSnap.items)
        ? (rawSnap.items as Array<Record<string, unknown>>)
        : [];
      const items: ScopeItemSnapshotDto[] = sortScopeSnapshots(
        rawItems.map((sc): ScopeItemSnapshotDto => {
          return hydrateScopeItemSnapshot({
            id: sc.id,
            correspondenceId: sc.correspondenceId,
            projectItemId: sc.projectItemId,
            parentId: sc.parentId ?? null,
            sortOrder: sc.sortOrder ?? 0,
            itemCode: sc.itemCode,
            itemKind: sc.itemKind,
            itemRole: sc.itemRole,
            assemblyGroup: sc.assemblyGroup,
            itemRequirementRevisionId: sc.itemRequirementRevisionId,
            revisionNo: sc.revisionNo,
            snapshotName: sc.snapshotName,
            snapshotModelSpec: sc.snapshotModelSpec,
            inquiryQuantity:
              typeof sc.inquiryQuantity === 'string'
                ? sc.inquiryQuantity
                : sc.inquiryQuantity != null
                  ? String(sc.inquiryQuantity)
                  : null,
            snapshotQuantityRaw: sc.snapshotQuantityRaw,
            snapshotQuantityNum: sc.snapshotQuantityNum,
            snapshotUnit: sc.snapshotUnit,
            snapshotSpecsRaw: sc.snapshotSpecs,
            snapshotOperatingConditions: sc.snapshotOperatingConditions,
            sourcePackageId: sc.sourcePackageId,
            sourcePackageName: sc.sourcePackageName,
            changeKind: sc.changeKind,
            hasNewerItemRevision: sc.hasNewerItemRevision,
            latestRevisionNo: sc.latestRevisionNo,
          });
        }),
        compareNaturalItemCode,
      );

      scopeSnapshot = {
        evaluationBasis: rawSnap.evaluationBasis === 'performance' ? 'performance' : null,
        correspondenceId: String(rawSnap.correspondenceId ?? ''),
        prevScopeCorrespondenceId: rawSnap.prevScopeCorrespondenceId
          ? String(rawSnap.prevScopeCorrespondenceId)
          : null,
        items,
        removedItemIds: Array.isArray(rawSnap.removedItemIds)
          ? (rawSnap.removedItemIds as unknown[]).map((x) => String(x))
          : [],
      };
    }

    const rawClars = Array.isArray(bundle.clarifications)
      ? (bundle.clarifications as Array<Record<string, unknown>>)
      : [];
    const clarificationsList: ClarificationDto[] = rawClars.map((cl): ClarificationDto => {
      const skStr: string = String(cl.scopeKind ?? 'supplier');
      const itStr: string = String(cl.issueType ?? 'technical');
      const stStr: string = String(cl.status ?? 'open');
      const rawRefs = Array.isArray(cl.refs)
        ? (cl.refs as Array<Record<string, unknown>>)
        : [];
      const refs: ClarificationRefDto[] = rawRefs.map((rf) => {
        const rrStr: string = String(rf.refRole ?? 'target_item');
        return {
          id: String(rf.id ?? ''),
          refRole: isClarificationRefRole(rrStr) ? rrStr : 'target_item',
          projectItemId: rf.projectItemId ? String(rf.projectItemId) : null,
          proposalVersionId: rf.proposalVersionId ? String(rf.proposalVersionId) : null,
          correspondenceId: rf.correspondenceId ? String(rf.correspondenceId) : null,
        };
      });
      return {
        id: String(cl.id ?? ''),
        projectId: String(cl.projectId ?? projectId),
        scopeKind: isClarificationScopeKind(skStr) ? skStr : 'supplier',
        invitationId: cl.invitationId ? String(cl.invitationId) : null,
        supplierName: cl.supplierName ? String(cl.supplierName) : undefined,
        issueType: isClarificationIssueType(itStr) ? itStr : 'technical',
        question: String(cl.question ?? ''),
        outboundSummary: cl.outboundSummary ? String(cl.outboundSummary) : null,
        supplierReplySummary: cl.supplierReplySummary ? String(cl.supplierReplySummary) : null,
        status: isClarificationStatus(stStr) ? stStr : 'open',
        ownerUserId: cl.ownerUserId ? String(cl.ownerUserId) : null,
        ownerName: cl.ownerName ? String(cl.ownerName) : null,
        dueDate: cl.dueDate ? String(cl.dueDate) : null,
        sourceDocumentId: cl.sourceDocumentId ? String(cl.sourceDocumentId) : null,
        sourcePageRef: cl.sourcePageRef ? String(cl.sourcePageRef) : null,
        resolutionNote: cl.resolutionNote ? String(cl.resolutionNote) : null,
        resolvedBy: cl.resolvedBy ? String(cl.resolvedBy) : null,
        resolvedAt: cl.resolvedAt ? toIsoString(cl.resolvedAt as string | Date) : null,
        lockVersion: Number(cl.lockVersion ?? 1),
        refs,
        createdAt: toIsoString(cl.createdAt as string | Date | null),
      };
    });

    // Items created together have matching timestamps. Updates must not move a checkbox to a different row.
    clarificationsList.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id));

    const rawReviews = Array.isArray(bundle.reviews)
      ? (bundle.reviews as Array<Record<string, unknown>>)
      : [];
    const reviews: ReviewRecordDto[] = rawReviews.map((rv): ReviewRecordDto => {
      const rtStr: string = String(rv.reviewType ?? 'technical_acceptability');
      const vdStr: string = String(rv.verdict ?? 'clarification_needed');
      return {
        id: String(rv.id ?? ''),
        projectId: String(rv.projectId ?? projectId),
        invitationId: String(rv.invitationId ?? invitationId),
        proposalVersionId: String(rv.proposalVersionId ?? ''),
        itemRequirementRevisionId: rv.itemRequirementRevisionId
          ? String(rv.itemRequirementRevisionId)
          : null,
        reviewType: isReviewType(rtStr) ? rtStr : 'technical_acceptability',
        verdict: isReviewVerdict(vdStr) ? vdStr : 'clarification_needed',
        reviewerUserId: String(rv.reviewerUserId ?? ''),
        reviewerName: String(rv.reviewerName ?? ''),
        reviewedAt: toIsoString(rv.reviewedAt as string | Date | null),
        basisNote: access.canViewPrice && rv.basisNote ? String(rv.basisNote) : null,
      };
    });

    type ScopeSnapshotCompact = NonNullable<InvitationWorkspaceResponse['scopeSnapshotsById']>[string];
    const rawScopeSnapshotsById = (
      res as unknown as Array<{ scope_snapshots_by_id?: Record<string, ScopeSnapshotCompact> | null }>
    )[0]?.scope_snapshots_by_id;
    const scopeSnapshotsById: Record<string, ScopeSnapshotCompact> = {};
    if (rawScopeSnapshotsById && typeof rawScopeSnapshotsById === 'object') {
      for (const [corrId, snap] of Object.entries(rawScopeSnapshotsById)) {
        if (!snap || typeof snap !== 'object') continue;
        scopeSnapshotsById[corrId] = {
          correspondenceId: String(snap.correspondenceId ?? corrId),
          items: Array.isArray(snap.items)
            ? snap.items.map((it) => ({
                projectItemId: String(it.projectItemId ?? ''),
                itemRequirementRevisionId: String(it.itemRequirementRevisionId ?? ''),
                itemCode: String(it.itemCode ?? ''),
                inquiryQuantity:
                  it.inquiryQuantity !== null && it.inquiryQuantity !== undefined
                    ? String(it.inquiryQuantity)
                    : null,
              }))
            : [],
        };
      }
    } else if (scopeSnapshot?.correspondenceId) {
      scopeSnapshotsById[scopeSnapshot.correspondenceId] = {
        correspondenceId: scopeSnapshot.correspondenceId,
        items: scopeSnapshot.items.map((it) => ({
          projectItemId: it.projectItemId,
          itemRequirementRevisionId: it.itemRequirementRevisionId,
          itemCode: it.itemCode,
          inquiryQuantity: it.inquiryQuantity ?? null,
        })),
      };
    }

    return {
      proposals,
      writable: bundle.writable === true && access.canWrite && access.canViewPrice,
      canWrite: access.canWrite,
      canViewPrice: access.canViewPrice,
      correspondences: correspondences.filter((c) => c.deliveryStatus !== 'cancelled'),
      cancelledCorrespondences: access.canViewPrice ? correspondences.filter((c) => c.deliveryStatus === 'cancelled') : [],
      scopeSnapshot,
      scopeSnapshotsById,
      locked: Boolean((res as unknown as {locked:boolean}[])[0]?.locked),
      agreement: (() => {
        const {agreement}=(res as unknown as {agreement?: NonNullable<InvitationWorkspaceResponse['agreement']> | null}[])[0];
        return agreement ? {...agreement, writable: agreement.writable && access.canWrite && access.canViewPrice} : undefined;
      })(),
      clarifications: clarificationsList,
      reviews,
      activeListVersionNo: Number(
        (res as unknown as Array<{ active_list_version_no?: number }>)[0]?.active_list_version_no ?? 1,
      ),
      listChangeImpacts: (((res as unknown as Array<{ list_change_impacts?: ListChangeImpactItemDto[] }>)[0]
        ?.list_change_impacts ?? []) as ListChangeImpactItemDto[]),
    };
  }

  /** 更新 Level-1 整项目供应商参与状态（整项目淘汰变灰 / 恢复） */
  async updateProjectSupplier(
    projectId: string,
    supplierId: string,
    dto: UpdateProjectSupplierRequest,
    actor: RequestActor,
  ): Promise<ProjectSupplierDto> {
    await this.accessGuard.assertProjectAccess(projectId, actor, { requireWrite: true, requirePrice: true });
    if (!isProjectSupplierStatus(dto.participationStatus)) {
      throw new BadRequestException('无效的项目参与状态');
    }

    const conditions = [
      eq(projectSuppliers.projectId, projectId),
      eq(projectSuppliers.supplierId, supplierId),
    ];
    if (dto.expectedLockVersion !== undefined) {
      conditions.push(eq(projectSuppliers.lockVersion, dto.expectedLockVersion));
    }

    const updated = await this.db
      .update(projectSuppliers)
      .set({
        participationStatus: dto.participationStatus,
        statusReason: dto.statusReason !== undefined ? dto.statusReason : undefined,
        notes: dto.notes !== undefined ? dto.notes : undefined,
        statusChangedBy: actor.userName,
        statusChangedAt: new Date(),
        lockVersion: sql`${projectSuppliers.lockVersion} + 1`,
      })
      .where(and(...conditions))
      .returning();

    if (updated.length === 0) {
      throw new ConflictException('项目供应商记录不存在或已被他人修改，请刷新重试');
    }
    const ps = updated[0];
    const supRows = await this.db.select().from(suppliers).where(eq(suppliers.id, supplierId));
    const sup = supRows[0];

    return {
      id: ps.id,
      projectId: ps.projectId,
      supplierId: ps.supplierId,
      supplierCode: sup?.code ?? '',
      supplierName: sup?.name ?? '',
      supplierShortName: sup?.shortName ?? null,
      participationStatus: isProjectSupplierStatus(ps.participationStatus)
        ? ps.participationStatus
        : 'active',
      statusReason: ps.statusReason,
      statusChangedBy: ps.statusChangedBy,
      statusChangedAt: ps.statusChangedAt ? toIsoString(ps.statusChangedAt) : null,
      ownerUserId: ps.ownerUserId,
      ownerName: ps.ownerName,
      notes: ps.notes,
      sortOrder: ps.sortOrder,
      lockVersion: ps.lockVersion,
    };
  }

  /** 更新单询价事项/包级淘汰与入围状态（同厂两包互不误伤！） */
  async updateEventSupplier(
    projectId: string,
    eventKey: string,
    supplierId: string,
    dto: UpdateEventSupplierRequest,
    actor: RequestActor,
  ): Promise<RfqEventSupplierDto> {
    await this.accessGuard.assertProjectAccess(projectId, actor, { requireWrite: true, requirePrice: true });
    if (!isEventSupplierStage(dto.stage)) {
      throw new BadRequestException('无效的询价事项状态');
    }

    const conditions = [
      eq(rfqEventSuppliers.projectId, projectId),
      eq(rfqEventSuppliers.eventKey, eventKey),
      eq(rfqEventSuppliers.supplierId, supplierId),
    ];
    if (dto.expectedLockVersion !== undefined) {
      conditions.push(eq(rfqEventSuppliers.lockVersion, dto.expectedLockVersion));
    }

    const updated = await this.db
      .update(rfqEventSuppliers)
      .set({
        stage: dto.stage,
        eliminatedReason: dto.eliminatedReason !== undefined ? dto.eliminatedReason : undefined,
        notes: dto.notes !== undefined ? dto.notes : undefined,
        stageChangedBy: actor.userName,
        stageChangedAt: new Date(),
        lockVersion: sql`${rfqEventSuppliers.lockVersion} + 1`,
      })
      .where(and(...conditions))
      .returning();

    if (updated.length === 0) {
      throw new ConflictException('询价事项供应商状态不存在或已被他人修改，请刷新重试');
    }
    const es = updated[0];
    return {
      id: es.id,
      projectId: es.projectId,
      eventKey: es.eventKey,
      supplierId: es.supplierId,
      stage: isEventSupplierStage(es.stage) ? es.stage : 'active',
      eliminatedReason: es.eliminatedReason,
      stageChangedBy: es.stageChangedBy,
      stageChangedAt: es.stageChangedAt ? toIsoString(es.stageChangedAt) : null,
      notes: es.notes,
      lockVersion: es.lockVersion,
    };
  }

  /** 原子建询与邀标（单事务建锚点 + 轮次 + 邀请 + 范围 + 附件，绝不留半批脏数据！） */
  async createRfqAndInvite(
    projectId: string,
    dto: CreateRfqAndInviteRequest,
    actor: RequestActor,
  ): Promise<{ round: RfqRoundDto; invitations: RfqInvitationDto[]; replayed: boolean }> {
    await this.accessGuard.assertProjectAccess(projectId, actor, { requireWrite: true, requirePrice: true });
    if (!isPlainRecord(dto)) throw new BadRequestException('新建询价请求体格式不正确');
    const title: string = unwrapValidation(parseRequiredString(dto.title, '询价事项标题不能为空'));
    const uniqueSupIds: string[] = unwrapValidation(
      parseUuidArray(dto.supplierIds, '供应商列表', { required: true }),
    );
    const explicitEventKey: string | null = unwrapValidation(
      parseOptionalTrimmedString(dto.eventKey, 'eventKey'),
    );
    const roundNo: number = unwrapValidation(parsePositiveSafeInt(dto.roundNo, '轮次')) ?? 1;
    if (roundNo > 1) {
      throw new BadRequestException('发起第 2 轮及后续轮次请使用「推进下一轮」(openNextRound)，以保留轮次继承关系与正式发函约束');
    }
    const sourcePackageId: string | null = unwrapValidation(
      parseOptionalUuid(dto.sourcePackageId, 'sourcePackageId'),
    );
    const notifyImmediately: boolean = unwrapValidation(
      parseStrictBoolean(dto.notifyImmediately, true, 'notifyImmediately'),
    );
    const includeAllActiveItems: boolean = unwrapValidation(
      parseStrictBoolean(dto.includeAllActiveItems, false, 'includeAllActiveItems'),
    );
    const occurredAt: string | null = unwrapValidation(
      parseOptionalTrimmedString(dto.occurredAt, '发函时间'),
    );
    if (occurredAt && Number.isNaN(Date.parse(occurredAt))) {
      throw new BadRequestException('发函时间 occurredAt 格式无效，请传 ISO 时间字符串');
    }
    const channel: string =
      unwrapValidation(parseOptionalTrimmedString(dto.channel, '渠道')) ?? 'wechat';
    const dueDate: string | null = unwrapValidation(parseOptionalTrimmedString(dto.dueDate, '截止日期'));
    const ownerName: string =
      unwrapValidation(parseOptionalTrimmedString(dto.ownerName, '负责人')) ?? actor.userName;
    const summary: string | null = unwrapValidation(parseOptionalTrimmedString(dto.summary, '摘要'));
    const detailNote: string | null = unwrapValidation(
      parseOptionalTrimmedString(dto.detailNote, '详情说明'),
    );
    const idempotencyKey: string | null = unwrapValidation(
      parseOptionalTrimmedString(dto.idempotencyKey, 'idempotencyKey'),
    );
    if (
      dto.initialItems !== undefined &&
      (!Array.isArray(dto.initialItems) || dto.initialItems.some((x) => !isPlainRecord(x)))
    ) {
      throw new BadRequestException('initialItems 必须为对象数组');
    }
    let resolvedInitialItems = dto.initialItems ?? [];
    if (resolvedInitialItems.length === 0 && includeAllActiveItems) {
      const activeDemandRows = await this.db
        .select({
          id: projectItems.id,
          currentRevisionId: projectItems.currentRevisionId,
        })
        .from(projectItems)
        .where(
          and(
            eq(projectItems.projectId, projectId),
            eq(projectItems.status, 'active'),
            eq(projectItems.itemKind, 'demand'),
          ),
        )
        .orderBy(asc(projectItems.sortOrder), asc(projectItems.createdAt));
      resolvedInitialItems = activeDemandRows
        .filter((row) => Boolean(row.currentRevisionId))
        .map((row) => ({
          projectItemId: row.id,
          itemRequirementRevisionId: row.currentRevisionId,
        }));
      if (resolvedInitialItems.length === 0) {
        throw new BadRequestException('该项目当前没有可发询的启用设备需求，请先导入设备清单');
      }
    } else if (resolvedInitialItems.length === 0 && sourcePackageId) {
      const pkgRows = await this.db
        .select({
          pkgName: packages.name,
          itemId: projectItems.id,
          currentRevisionId: projectItems.currentRevisionId,
        })
        .from(packageItems)
        .innerJoin(
          packages,
          and(eq(packages.id, packageItems.packageId), eq(packages.projectId, projectId)),
        )
        .innerJoin(
          projectItems,
          and(
            eq(projectItems.id, packageItems.projectItemId),
            eq(projectItems.projectId, projectId),
            eq(projectItems.status, 'active'),
            eq(projectItems.itemKind, 'demand'),
          ),
        )
        .where(
          and(
            eq(packageItems.projectId, projectId),
            eq(packageItems.packageId, sourcePackageId),
          ),
        )
        .orderBy(asc(packageItems.sortOrder), asc(projectItems.sortOrder));
      resolvedInitialItems = pkgRows
        .filter((row) => Boolean(row.currentRevisionId))
        .map((row) => ({
          projectItemId: row.itemId,
          itemRequirementRevisionId: row.currentRevisionId,
          sourcePackageId,
          sourcePackageName: row.pkgName,
        }));
      if (resolvedInitialItems.length === 0) {
        throw new BadRequestException('所选分包内没有可发询的启用设备需求，请核对分包配置');
      }
    } else if (resolvedInitialItems.length === 0 && notifyImmediately) {
      throw new BadRequestException('立即发询必须提供 initialItems、sourcePackageId 或设置 includeAllActiveItems=true');
    }
    const documentLinks = unwrapValidation(validateDocumentLinksInput(dto.documentLinks));

    const eventKey: string = explicitEventKey || `evt-${Date.now().toString(36)}`;

    // 仅把调用方显式传入的 eventKey 计入幂等摘要，避免服务端时间戳导致重试被误判为 IDEMPOTENCY_CONFLICT！
    const hashPayload = {
      projectId,
      eventKey: explicitEventKey,
      title,
      roundNo,
      sourcePackageId,
      supplierIds: uniqueSupIds,
      initialItems: resolvedInitialItems,
      notifyImmediately,
      occurredAt,
      channel,
      dueDate,
      ownerUserId: actor.userId,
      ownerName,
      summary,
      detailNote,
      documentLinks,
    };
    const payloadHash: string = computePayloadHash(hashPayload);
    const fullPayload = {
      ...hashPayload,
      eventKey,
      idempotencyKey,
      payloadHash,
    };

    try {
      const res = await this.db.execute(
        sql`SELECT v2_cmd_create_rfq_and_invite(${JSON.stringify(fullPayload)}::jsonb) AS result`,
      );
      const firstRow = (res as unknown as Array<{ result: Record<string, unknown> }>)[0];
      const out = firstRow?.result;
      if (!out || !out.roundId) {
        throw new InternalServerErrorException('数据库原子建询命令未返回有效回执');
      }
      const roundId: string = String(out.roundId);
      const invIds: string[] = Array.isArray(out.invitationIds)
        ? out.invitationIds.map((x: unknown) => String(x))
        : [];

      const roundRows = await this.db
        .select()
        .from(rfqRounds)
        .where(and(eq(rfqRounds.id, roundId), eq(rfqRounds.projectId, projectId)));
      if (roundRows.length === 0) {
        throw new InternalServerErrorException('新建轮次查询失败');
      }
      const r = roundRows[0];
      const allInvs: RfqInvitationDto[] = await this.listInvitations(projectId, actor);
      const createdInvs: RfqInvitationDto[] = allInvs.filter((x) => invIds.includes(x.id));

      return {
        round: {
          id: r.id,
          projectId: r.projectId,
          eventKey: r.eventKey,
          title: r.title,
          roundNo: r.roundNo,
          sourcePackageId: r.sourcePackageId,
          status: isRfqRoundStatus(r.status) ? r.status : 'active',
          notes: r.notes,
          createdAt: toIsoString(r.createdAt),
        },
        invitations: createdInvs,
        replayed: Boolean(out.replayed),
      };
    } catch (err: unknown) {
      mapPgCommandError(err);
    }
  }

  /**
   * 原子发起下一轮（单厂或批量多厂）：
   * - 按 sourceRound.round_no + 1 复用或创建目标轮（A 先升 R2、B 后从 R1 升，共享同一个 R2！）
   * - 逐厂严格继承各自上次实际告知的累计范围与原修订号（显式传 upgradeRevisionItemIds 才升级！）
   */
  async openNextRound(
    projectId: string,
    dto: OpenNextRoundRequest,
    actor: RequestActor,
  ): Promise<{ round: RfqRoundDto; invitations: RfqInvitationDto[]; replayed: boolean }> {
    await this.accessGuard.assertProjectAccess(projectId, actor, { requireWrite: true, requirePrice: true });
    if (!isPlainRecord(dto)) throw new BadRequestException('推进下一轮请求体格式不正确');

    let sourceRoundId: string | undefined =
      unwrapValidation(parseOptionalUuid(dto.sourceRoundId, 'sourceRoundId')) ?? undefined;
    if (dto.entries !== undefined && (!Array.isArray(dto.entries) || dto.entries.some((e) => !isPlainRecord(e)))) {
      throw new BadRequestException('entries 必须为对象数组');
    }
    let entries: OpenNextRoundEntryInput[] = Array.isArray(dto.entries)
      ? (dto.entries as OpenNextRoundEntryInput[])
      : [];
    const eventKeyOpt = unwrapValidation(parseOptionalTrimmedString(dto.eventKey, 'eventKey'));
    const legacySupplierIds = unwrapValidation(parseUuidArray(dto.supplierIds, 'supplierIds'));
    const nextTitle = unwrapValidation(parseOptionalTrimmedString(dto.title, '轮次标题'));
    const notifyImmediately = unwrapValidation(
      parseStrictBoolean(dto.notifyImmediately, false, 'notifyImmediately'),
    );
    const nextDueDate = unwrapValidation(parseOptionalTrimmedString(dto.dueDate, '截止日期'));
    const nextChannel = unwrapValidation(parseOptionalTrimmedString(dto.channel, '渠道')) ?? 'letter';
    const nextSummary = unwrapValidation(parseOptionalTrimmedString(dto.summary, '摘要'));
    const nextNotes = unwrapValidation(parseOptionalTrimmedString(dto.notes, '备注'));
    const nextIdemKey = unwrapValidation(parseOptionalTrimmedString(dto.idempotencyKey, 'idempotencyKey'));
    const nextDocumentLinks = unwrapValidation(validateDocumentLinksInput(dto.documentLinks));
    const carryClarificationIds: string[] = unwrapValidation(
      parseUuidArray(dto.carryClarificationIds, 'carryClarificationIds'),
    );

    if (notifyImmediately) {
      if (nextChannel !== 'letter') {
        throw new BadRequestException('发起新一轮报价必须使用正式书面发函');
      }
      if (nextDocumentLinks.length === 0) {
        throw new BadRequestException('新一轮报价正式发出前必须上传实发询价函附件，或先保存为待发草稿');
      }
    }

    // 兼容旧调用方式（传 eventKey + supplierIds 时自动反查来源邀请）
    if ((!sourceRoundId || entries.length === 0) && eventKeyOpt && legacySupplierIds.length) {
      const allInvs: RfqInvitationDto[] = await this.listInvitations(projectId, actor);
      const matchedBySup: RfqInvitationDto[] = [];
      for (const sid of legacySupplierIds) {
        const latestForSup = allInvs
          .filter((i) => i.eventKey === eventKeyOpt && i.supplierId === sid)
          .sort((a, b) => b.roundNo - a.roundNo)[0];
        if (!latestForSup) {
          throw new BadRequestException(`供应商 ${sid} 在该询价事项下没有上一轮记录`);
        }
        matchedBySup.push(latestForSup);
      }
      const distinctRoundIds = new Set(matchedBySup.map((i) => i.roundId));
      if (distinctRoundIds.size !== 1) {
        throw new BadRequestException('批量升轮的所有供应商必须处于同一个来源轮次');
      }
      sourceRoundId = matchedBySup[0].roundId;
      entries = matchedBySup.map((i) => ({
        sourceInvitationId: i.id,
        expectedSourceScopeId: i.currentScopeCorrespondenceId,
      }));
    }

    if (!sourceRoundId || entries.length === 0) {
      throw new BadRequestException('请指定来源轮次及至少一家要推进下一轮的供应商邀请');
    }

    const payloadBody = {
      projectId,
      sourceRoundId,
      entries: entries.map((e) => ({
        sourceInvitationId: unwrapValidation(
          parseRequiredUuid(e.sourceInvitationId, 'sourceInvitationId'),
        ),
        expectedSourceScopeId: unwrapValidation(
          parseOptionalUuid(e.expectedSourceScopeId, 'expectedSourceScopeId'),
        ),
        expectedQuoteVersionIds: e.expectedQuoteVersionIds,
        adjustedItems:e.adjustedItems,
        upgradeRevisionItemIds: e.upgradeRevisionItemIds ?? [],
      })),
      title: nextTitle,
      notifyImmediately,
      occurredAt:dto.occurredAt,
      dueDate: nextDueDate,
      channel: nextChannel,
      actorId: actor.userId,
      actorName: actor.userName,
      summary: nextSummary,
      notes: nextNotes,
      carryClarificationIds,
      documentLinks: nextDocumentLinks,
      enforceNextRoundLetter: true,
    };
    const payloadHash: string = computePayloadHash(payloadBody);
    const fullPayload = {
      ...payloadBody,
      idempotencyKey: nextIdemKey,
      payloadHash,
    };

    try {
      const res = await this.db.execute(
        sql`SELECT v2_cmd_adjusted_round(${JSON.stringify(fullPayload)}::jsonb) AS result`,
      );
      const firstRow = (res as unknown as Array<{ result: Record<string, unknown> }>)[0];
      const out = firstRow?.result;
      if (!out || !out.roundId) {
        throw new InternalServerErrorException('数据库原子升轮命令未返回有效回执');
      }
      const roundId: string = String(out.roundId);
      const invIds: string[] = Array.isArray(out.invitationIds)
        ? out.invitationIds.map((x: unknown) => String(x))
        : [];

      const roundRows = await this.db
        .select()
        .from(rfqRounds)
        .where(and(eq(rfqRounds.id, roundId), eq(rfqRounds.projectId, projectId)));
      if (roundRows.length === 0) {
        throw new InternalServerErrorException('目标轮次查询失败');
      }
      const r = roundRows[0];
      const allInvs: RfqInvitationDto[] = await this.listInvitations(projectId, actor);
      const createdInvs: RfqInvitationDto[] = allInvs.filter((x) => invIds.includes(x.id));

      return {
        round: {
          id: r.id,
          projectId: r.projectId,
          eventKey: r.eventKey,
          title: r.title,
          roundNo: r.roundNo,
          sourcePackageId: r.sourcePackageId,
          status: isRfqRoundStatus(r.status) ? r.status : 'active',
          notes: r.notes,
          createdAt: toIsoString(r.createdAt),
        },
        invitations: createdInvs,
        replayed: Boolean(out.replayed),
      };
    } catch (err: unknown) {
      mapPgCommandError(err);
    }
  }

  /** 保存“待实际告知”的追加/变更草稿（建草稿时即固定 itemRequirementRevisionId） */
  async savePendingScopeDraft(
    projectId: string,
    invitationId: string,
    dto: SavePendingScopeDraftRequest,
    actor: RequestActor,
  ): Promise<CorrespondenceDto> {
    await this.accessGuard.assertProjectAccess(projectId, actor, { requireWrite: true, requirePrice: true });
    if (!isPlainRecord(dto)) throw new BadRequestException('范围草稿请求体格式不正确');
    if (
      dto.upsertItems !== undefined &&
      (!Array.isArray(dto.upsertItems) || dto.upsertItems.some((u) => !isPlainRecord(u)))
    ) {
      throw new BadRequestException('upsertItems 必须为对象数组');
    }
    const upsertItems = dto.upsertItems ?? [];
    const itemIds: string[] = upsertItems.map((x) =>
      unwrapValidation(parseRequiredUuid(x.projectItemId, 'upsertItems[].projectItemId')),
    );
    const removeItemIds: string[] = unwrapValidation(parseUuidArray(dto.removeItemIds, 'removeItemIds'));
    const expectedPrevScopeId =
      dto.expectedPrevScopeId !== undefined
        ? unwrapValidation(parseOptionalUuid(dto.expectedPrevScopeId, 'expectedPrevScopeId'))
        : undefined;
    const channel: string =
      unwrapValidation(parseOptionalTrimmedString(dto.channel, '渠道')) ?? 'wechat';
    const summary: string =
      unwrapValidation(parseOptionalTrimmedString(dto.summary, '摘要')) ?? '待告知范围草稿';
    const detailNote: string | null = unwrapValidation(
      parseOptionalTrimmedString(dto.detailNote, '详情说明'),
    );

    const invRows = await this.db
      .select()
      .from(rfqInvitations)
      .where(and(eq(rfqInvitations.id, invitationId), eq(rfqInvitations.projectId, projectId)));
    if (invRows.length === 0) throw new NotFoundException('邀请记录不存在');
    const inv = invRows[0];
    const writableRows = (await this.db.execute(
      sql`SELECT v2_check_invitation_writable(${projectId}::uuid, ${invitationId}::uuid) AS writable`,
    )) as unknown as Array<{ writable?: boolean }>;
    if (!writableRows[0]?.writable) {
      throw new ConflictException('当前询价不可修改（已锁定、已关闭、已淘汰或已有后续轮次）');
    }

    // Freeze missing revisionIds at draft creation time so later edits don't silently mutate draft intent
    const revByItem: Map<string, string> = new Map();
    if (itemIds.length > 0) {
      const piRows = await this.db
        .select({ id: projectItems.id, currentRevisionId: projectItems.currentRevisionId })
        .from(projectItems)
        .where(
          and(
            eq(projectItems.projectId, projectId),
            sql`${projectItems.id} = ANY(${toPgUuidArray(itemIds)}::uuid[])`,
          ),
        );
      for (const pi of piRows) {
        if (pi.currentRevisionId) revByItem.set(pi.id, pi.currentRevisionId);
      }
    }

    const payload: PendingScopeDraftPayload = {
      expectedPrevScopeId:
        expectedPrevScopeId !== undefined
          ? expectedPrevScopeId
          : inv.currentScopeCorrespondenceId,
      upsertItems: upsertItems.map((u, idx) => ({
        ...u,
        projectItemId: itemIds[idx],
        itemRequirementRevisionId: u.itemRequirementRevisionId ?? revByItem.get(itemIds[idx]) ?? null,
      })),
      removeItemIds,
    };

    const eventType: 'initial_rfq' | 'scope_change' =
      inv.currentScopeCorrespondenceId === null ? 'initial_rfq' : 'scope_change';

    try {
      const inserted = await this.db
        .insert(correspondence)
        .values({
          projectId,
          invitationId,
          direction: 'outbound',
          eventType,
          deliveryStatus: 'pending_notify',
          prevScopeCorrespondenceId: payload.expectedPrevScopeId,
          pendingScopePayloadJson: payload,
          channel,
          actorName: actor.userName,
          summary,
          detailNote,
        })
        .returning();

      const c = inserted[0];
      return {
        id: c.id,
        projectId: c.projectId,
        invitationId: c.invitationId,
        direction: 'outbound',
        eventType,
        deliveryStatus: 'pending_notify',
        prevScopeCorrespondenceId: c.prevScopeCorrespondenceId,
        pendingScopePayload: payload,
        occurredAt: c.occurredAt ? toIsoString(c.occurredAt) : null,
        channel: c.channel,
        actorName: c.actorName,
        summary: c.summary,
        detailNote: c.detailNote,
        createdAt: toIsoString(c.createdAt),
        documentIds: [],
      };
    } catch (err: unknown) {
      mapPgCommandError(err);
    }
  }

  /** 原子确认已实际告知并冻结该供应商独立累计范围（严格继承历史修订 + 完整幂等回执） */
  async confirmScopeChange(
    projectId: string,
    invitationId: string,
    dto: ConfirmScopeChangeRequest,
    actor: RequestActor,
  ): Promise<{
    correspondenceId: string;
    eventType: string;
    scopeItemCount: number;
    replayed: boolean;
  }> {
    await this.accessGuard.assertProjectAccess(projectId, actor, { requireWrite: true, requirePrice: true });

    const upsertItems = dto.upsertItems ?? [];
    const removeItemIds = dto.removeItemIds ?? [];
    const expectedPrevScopeId = dto.expectedPrevScopeId;
    const carryClarificationIds: string[] = unwrapValidation(
      parseUuidArray(dto.carryClarificationIds, 'carryClarificationIds'),
    );
    const documentLinks = unwrapValidation(validateDocumentLinksInput(dto.documentLinks));

    // Hash ONLY deterministic caller inputs so network retries after commit (which clears draft payload)
    // compute the exact same payloadHash and replay cleanly from command_receipts!
    const payloadBody: Record<string, unknown> = {
      projectId,
      invitationId,
      expectedLockVersion: dto.expectedLockVersion ?? null,
      draftCorrespondenceId: dto.draftCorrespondenceId ?? null,
      upsertItems,
      removeItemIds,
      carryClarificationIds: carryClarificationIds.length > 0 ? carryClarificationIds : undefined,
      occurredAt: dto.occurredAt ?? null,
      channel: dto.channel ?? null,
      actorId: actor.userId,
      actorName: dto.actorName ?? actor.userName,
      summary: dto.summary ?? null,
      detailNote: dto.detailNote ?? null,
      dueDate: dto.dueDate ?? null,
      documentLinks,
      enforceNextRoundLetter: true,
    };
    if (expectedPrevScopeId !== undefined) {
      payloadBody.expectedPrevScopeId = expectedPrevScopeId;
    }

    const payloadHash: string = computePayloadHash(payloadBody);
    const fullPayload = {
      ...payloadBody,
      idempotencyKey: dto.idempotencyKey ?? null,
      payloadHash,
    };

    try {
      const res = await this.db.execute(
        sql`SELECT v2_cmd_issue_scope(${JSON.stringify(fullPayload)}::jsonb) AS result`,
      );
      const firstRow = (res as unknown as Array<{ result: Record<string, unknown> }>)[0];
      const out = firstRow?.result;
      if (!out || !out.correspondenceId) {
        throw new InternalServerErrorException('数据库范围确认命令未返回有效回执');
      }
      return {
        correspondenceId: String(out.correspondenceId),
        eventType: String(out.eventType),
        scopeItemCount: Number(out.scopeItemCount),
        replayed: Boolean(out.replayed),
      };
    } catch (err: unknown) {
      mapPgCommandError(err);
    }
  }

  /** 原子登记收件/催办/澄清往来（往来 + 附件 + 关联澄清回复单事务落库） */
  async recordCorrespondence(
    projectId: string,
    invitationId: string,
    dto: RecordCorrespondenceRequest,
    actor: RequestActor,
  ): Promise<CorrespondenceDto> {
    await this.accessGuard.assertProjectAccess(projectId, actor, { requireWrite: true, requirePrice: true });
    if (!isPlainRecord(dto)) throw new BadRequestException('往来记录请求体格式不正确');
    const identity = unwrapValidation(validateUpdateIdentity(dto));
    const summary: string = unwrapValidation(parseRequiredString(dto.summary, '往来摘要不能为空'));
    const detailNote: string | null = unwrapValidation(
      parseOptionalTrimmedString(dto.detailNote, '详情说明'),
    );
    const requestId: string | null = unwrapValidation(parseOptionalUuid(dto.requestId, 'requestId'));
    const supplementTo: string | null = unwrapValidation(
      parseOptionalUuid(dto.supplementTo, 'supplementTo'),
    );
    const idempotencyKey: string | null = unwrapValidation(
      parseOptionalTrimmedString(dto.idempotencyKey, 'idempotencyKey'),
    );
    const channel: string =
      unwrapValidation(parseOptionalTrimmedString(dto.channel, '沟通渠道')) ?? 'wechat';
    const actorName: string =
      unwrapValidation(parseOptionalTrimmedString(dto.actorName, '记录人')) ?? actor.userName;
    const occurredAt: string | null = unwrapValidation(
      parseOptionalTrimmedString(dto.occurredAt, '发生时间'),
    );
    const documentLinks = unwrapValidation(validateDocumentLinksInput(dto.documentLinks));
    const answeredClarificationIds: string[] = unwrapValidation(
      parseUuidArray(dto.answeredClarificationIds, 'answeredClarificationIds'),
    );

    const payload = {
      projectId,
      invitationId,
      ...identity,
      requestId,
      supplementTo,
      idempotencyKey,
      actorId: actor.userId,
      payloadHash: computePayloadHash(identity.targetProposalId || (supplementTo && !requestId)
        ? { dto, actorId: actor.userId, projectId, invitationId } : dto),
      direction: dto.direction,
      eventType: dto.eventType,
      deliveryStatus:
        dto.deliveryStatus ?? (dto.direction === 'inbound' ? 'received' : 'notified'),
      occurredAt,
      channel,
      actorName,
      summary,
      detailNote,
      documentLinks,
      answeredClarificationIds,
    };

    try {
      const res = await this.db.execute(
        sql`SELECT v2_cmd_record_correspondence(${JSON.stringify(payload)}::jsonb) AS result`,
      );
      const firstRow = (res as unknown as Array<{ result: Record<string, unknown> }>)[0];
      const out = firstRow?.result;
      if (!out || !out.correspondenceId) {
        throw new InternalServerErrorException('登记往来命令未返回有效回执');
      }
      const corrId: string = String(out.correspondenceId);
      const [found] = await this.readCorrespondence(projectId, invitationId, true, corrId);
      if (!found) throw new InternalServerErrorException('新登记往来读取失败');
      const lockVer = Number(out.invitationLockVersion);
      return Number.isFinite(lockVer) && lockVer > 0
        ? { ...found, invitationLockVersion: lockVer }
        : found;
    } catch (err: unknown) {
      mapPgCommandError(err);
    }
  }

  async undoSupplierUpdate(
    projectId: string, invitationId: string, targetCorrespondenceId: string,
    dto: UndoSupplierUpdateRequest, actor: RequestActor,
  ): Promise<{ correspondenceId: string; affected: number; replayed: boolean }> {
    await this.accessGuard.assertProjectAccess(projectId, actor, { requireWrite: true, requirePrice: true });
    if (!isPlainRecord(dto)) throw new BadRequestException('撤销请求格式不正确');
    const input = {
      projectId, invitationId, targetCorrespondenceId, actorId: actor.userId,
      expectedLockVersion: unwrapValidation(parsePositiveSafeInt(dto.expectedLockVersion, 'expectedLockVersion', { required: true })),
      idempotencyKey: unwrapValidation(parseRequiredString(dto.idempotencyKey, '请提供幂等键')),
      undoReason: unwrapValidation(parseRequiredString(dto.undoReason, '请填写撤销原因')),
    };
    const payload = { ...input, payloadHash: computePayloadHash(input) };
    try {
      const rows = await this.db.execute(sql`SELECT v2_cmd_undo_supplier_update(${JSON.stringify(payload)}::jsonb) AS result`);
      const result = rows[0]?.result as Record<string, unknown> | undefined;
      if (!result?.ok) throw new InternalServerErrorException('撤销主动更新未返回回执');
      return { correspondenceId: targetCorrespondenceId, affected: Number(result.affected), replayed: result.replayed === true };
    } catch (err: unknown) {
      mapPgCommandError(err);
    }
  }

  async listCorrespondence(
    projectId: string,
    invitationId: string,
    actor: RequestActor,
  ): Promise<CorrespondenceDto[]> {
    const access = await this.accessGuard.assertProjectAccess(projectId, actor);

    return this.readCorrespondence(projectId, invitationId, access.canViewPrice);
  }

  private async readCorrespondence(projectId:string, invitationId:string, canViewPrice:boolean, id?:string): Promise<CorrespondenceDto[]> {
    const rows = await this.db.select({
      record:correspondence,
      documents:sql<unknown>`coalesce((select jsonb_agg(dl.document_id) from document_links dl where dl.correspondence_id="correspondence"."id"),'[]'::jsonb)`,
      count:sql<number>`(select count(*)::int from scope_items si where si.correspondence_id="correspondence"."id")`
    }).from(correspondence)
      .where(and(eq(correspondence.projectId,projectId),eq(correspondence.invitationId,invitationId),id ? eq(correspondence.id, id) : sql`${correspondence.deliveryStatus} <> 'cancelled'`,
        canViewPrice ? undefined : sql`${correspondence.targetProposalId} IS NULL`))
      .orderBy(desc(correspondence.occurredAt),desc(correspondence.createdAt));

    return rows.map(({record:c,documents,count}): CorrespondenceDto => {
      let parsedDocs: string[] = [];
      if (canViewPrice) {
        if (Array.isArray(documents)) {
          parsedDocs = documents.map((x) => String(x));
        } else if (typeof documents === 'string' && documents.trim().startsWith('[')) {
          try {
            const arr: unknown = JSON.parse(documents);
            if (Array.isArray(arr)) parsedDocs = arr.map((x) => String(x));
          } catch {
            parsedDocs = [];
          }
        }
      }
      return {
        id: c.id,requestId:c.requestId,supplementTo:c.supplementTo,
        targetProposalId: c.targetProposalId, basedOnScopeId: c.basedOnScopeId,
        cancelledAt: c.cancelledAt ? toIsoString(c.cancelledAt) : null,
        cancelledBy: canViewPrice ? c.cancelledBy : null, cancelReason: canViewPrice ? c.cancelReason : null,
        projectId: c.projectId,
        invitationId: c.invitationId,
        direction: isCorrespondenceDirection(c.direction) ? c.direction : 'outbound',
        eventType: isCorrespondenceEventType(c.eventType) ? c.eventType : 'follow_up',
        deliveryStatus: isCorrespondenceDeliveryStatus(c.deliveryStatus)
          ? c.deliveryStatus
          : 'notified',
        prevScopeCorrespondenceId: c.prevScopeCorrespondenceId,
        pendingScopePayload: canViewPrice ? (c.pendingScopePayloadJson as PendingScopeDraftPayload | null) ?? null : null,
        occurredAt: c.occurredAt ? toIsoString(c.occurredAt) : null,
        channel: c.channel,
        actorName: c.actorName,
        summary: canViewPrice ? c.summary : '往来记录',
        detailNote: canViewPrice ? c.detailNote : null,
        createdAt: toIsoString(c.createdAt),
        documentIds: parsedDocs,
        scopeItemCount: Number(count ?? 0),
      };
    });
  }

  /** 查看某个已实际告知时间点的累计范围快照，并与上一次快照做增删对照 */
  async getScopeSnapshot(
    projectId: string,
    correspondenceId: string,
    actor: RequestActor,
  ): Promise<ScopeDiffResponse> {
    await this.accessGuard.assertProjectAccess(projectId, actor);

    const history = await this.db.select({
      prev:correspondence.prevScopeCorrespondenceId,sc:scopeItems,pi:projectItems,snapRev:itemRequirementRevisions,
      latest:sql<number>`(select revision_no from item_requirement_revisions where id=${projectItems.currentRevisionId})`,
    }).from(correspondence)
      .leftJoin(scopeItems,and(eq(scopeItems.correspondenceId,correspondence.id),eq(scopeItems.projectId,projectId)))
      .leftJoin(projectItems,eq(projectItems.id,scopeItems.projectItemId))
      .leftJoin(itemRequirementRevisions,eq(itemRequirementRevisions.id,scopeItems.itemRequirementRevisionId))
      .where(and(eq(correspondence.id,correspondenceId),eq(correspondence.projectId,projectId)));
    if (!history.length) throw new NotFoundException('范围记录不存在');
    const prevScopeCorrespondenceId=history[0].prev;
    const currentIds=new Set(history.map(h=>h.sc?.projectItemId));
    const removedItemIds=prevScopeCorrespondenceId ? (await this.db.select({id:scopeItems.projectItemId})
      .from(scopeItems).where(and(eq(scopeItems.correspondenceId,prevScopeCorrespondenceId),eq(scopeItems.projectId,projectId))))
      .filter(r=>!currentIds.has(r.id)).map(r=>r.id) : [];
    const items: ScopeItemSnapshotDto[] = sortScopeSnapshots(
      history.flatMap(({ sc, pi, snapRev, latest }): ScopeItemSnapshotDto[] => {
        if (!sc) return [];
        return [
          hydrateScopeItemSnapshot({
            id: sc.id,
            correspondenceId: sc.correspondenceId,
            projectItemId: sc.projectItemId,
            parentId: sc.snapshotItemCode != null ? (sc.snapshotParentId ?? null) : (pi?.parentId ?? null),
            sortOrder: sc.snapshotSortOrder ?? pi?.sortOrder ?? 0,
            itemCode: sc.snapshotItemCode ?? pi?.itemCode ?? '',
            itemKind: pi?.itemKind ?? 'demand',
            itemRole: pi?.itemRole ?? (pi?.parentId ? 'accessory' : 'main'),
            assemblyGroup: pi?.assemblyGroup ?? null,
            itemRequirementRevisionId: sc.itemRequirementRevisionId,
            revisionNo: snapRev?.revisionNo ?? 1,
            snapshotName: snapRev?.name ?? '',
            snapshotModelSpec: snapRev?.modelSpec ?? null,
            inquiryQuantity:
              typeof sc.inquiryQuantity === 'string'
                ? sc.inquiryQuantity
                : sc.inquiryQuantity != null
                  ? String(sc.inquiryQuantity)
                  : null,
            snapshotQuantityRaw: snapRev?.quantityRaw ?? null,
            snapshotQuantityNum: snapRev?.quantityNum ?? null,
            snapshotUnit: snapRev?.unit ?? null,
            snapshotSpecsRaw: snapRev?.specsJson,
            snapshotOperatingConditions: snapRev?.operatingConditions ?? null,
            sourcePackageId: sc.sourcePackageId,
            sourcePackageName: sc.sourcePackageName,
            changeKind: sc.changeKind,
            hasNewerItemRevision: Boolean(
              pi?.currentRevisionId && pi.currentRevisionId !== sc.itemRequirementRevisionId,
            ),
            latestRevisionNo: latest ?? snapRev?.revisionNo ?? 1,
          }),
        ];
      }),
      compareNaturalItemCode,
    );

    return {
      correspondenceId,
      prevScopeCorrespondenceId,
      items,
      removedItemIds,
    };
  }

  /**
   * 仅按设备位号聚合本项目已发布最新报价版本中使用过的纯参数标签名（不含任何其他厂家值或价格），
   * 供审标阶段参考防同义词分裂，严格隔离看价与单厂客观性。
   */
  async getExistingFieldLabelsByItemId(
    projectId: string,
    actor: RequestActor,
  ): Promise<Map<string, { params: string[]; aux: string[]; supply: string[]; line: string[] }>> {
    await this.accessGuard.assertProjectAccess(projectId, actor);
    const rows = (await this.db.execute(sql`
      SELECT qli.project_item_id,
             ar.sheet->'fields' AS fields_json,
             ql.id::text AS line_id,
             pi.item_code
      FROM supplier_proposals sp
      JOIN proposal_versions pv ON pv.id = sp.latest_version_id
      JOIN agreement_reviews ar ON ar.version_id = pv.id AND ar.project_id = sp.project_id
      JOIN quote_lines ql ON ql.proposal_version_id = pv.id AND ql.project_id = sp.project_id
      JOIN quote_line_items qli ON qli.quote_line_id = ql.id
      JOIN project_items pi ON pi.id = qli.project_item_id
      WHERE sp.project_id = ${projectId}::uuid
        AND sp.status = 'active'
    `)) as unknown as Array<{
      project_item_id: string;
      fields_json: unknown;
      line_id: string;
      item_code: string;
    }>;
    const result = new Map<
      string,
      { params: Set<string>; aux: Set<string>; supply: Set<string>; line: Set<string> }
    >();
    for (const r of rows) {
      if (!Array.isArray(r.fields_json)) continue;
      let bucket = result.get(r.project_item_id);
      for (const rawField of r.fields_json) {
        if (!rawField || typeof rawField !== 'object') continue;
        const f = rawField as Record<string, unknown>;
        if (f.quoteSection) continue;
        const fLineId = typeof f.lineId === 'string' ? f.lineId : '';
        const fItemCode = typeof f.itemCode === 'string' ? f.itemCode.trim() : '';
        const matches = fItemCode ? fItemCode === r.item_code : fLineId === r.line_id;
        if (!matches) continue;
        const grp = typeof f.group === 'string' ? f.group : '';
        const lbl = typeof f.label === 'string' ? f.label.trim() : '';
        if (!lbl || !['params', 'aux', 'supply', 'line'].includes(grp)) continue;
        if (!bucket) {
          bucket = { params: new Set(), aux: new Set(), supply: new Set(), line: new Set() };
          result.set(r.project_item_id, bucket);
        }
        bucket[grp as 'params' | 'aux' | 'supply' | 'line'].add(lbl);
      }
    }
    const out = new Map<
      string,
      { params: string[]; aux: string[]; supply: string[]; line: string[] }
    >();
    for (const [itemId, b] of result.entries()) {
      out.set(itemId, {
        params: [...b.params],
        aux: [...b.aux],
        supply: [...b.supply],
        line: [...b.line],
      });
    }
    return out;
  }

  /** P1 修复：严格乐观锁局部 PATCH，数据库侧 lock_version + 1，绝不并发覆盖或倒退版本号 */
  async updateInvitationMeta(
    projectId: string,
    invitationId: string,
    dto: UpdateInvitationMetaRequest,
    actor: RequestActor,
  ): Promise<RfqInvitationDto> {
    await this.accessGuard.assertProjectAccess(projectId, actor, { requireWrite: true, requirePrice: true });
    const writableRows = (await this.db.execute(
      sql`SELECT v2_check_invitation_writable(${projectId}::uuid, ${invitationId}::uuid) AS writable`,
    )) as unknown as Array<{ writable?: boolean }>;
    if (!writableRows[0]?.writable) {
      throw new ConflictException('当前询价不可修改（已锁定、已关闭、已淘汰或已有后续轮次）');
    }

    const patch: Record<string, unknown> = {
      lockVersion: sql`${rfqInvitations.lockVersion} + 1`,
    };
    if (dto.ownerName !== undefined) patch.ownerName = dto.ownerName;
    if (dto.dueDate !== undefined) patch.dueDate = dto.dueDate;
    if (dto.status !== undefined) {
      if (!isInvitationStatus(dto.status)) throw new BadRequestException('无效的邀请状态');
      patch.status = dto.status;
    }
    if (dto.nextActionNote !== undefined) patch.nextActionNote = dto.nextActionNote;
    if (dto.nextActionOwner !== undefined) patch.nextActionOwner = dto.nextActionOwner;

    const conditions = [
      eq(rfqInvitations.id, invitationId),
      eq(rfqInvitations.projectId, projectId),
    ];
    if (dto.expectedLockVersion !== undefined) {
      conditions.push(eq(rfqInvitations.lockVersion, dto.expectedLockVersion));
    }

    const updated = await this.db
      .update(rfqInvitations)
      .set(patch)
      .where(and(...conditions))
      .returning();

    if (updated.length === 0) {
      throw new ConflictException('邀请记录不存在或已被他人修改，请刷新后重试');
    }

    const inv = updated[0];
    const detailRows = await this.db
      .select({
        eventKey: rfqRounds.eventKey,
        roundTitle: rfqRounds.title,
        roundNo: rfqRounds.roundNo,
        supplierCode: suppliers.code,
        supplierName: suppliers.name,
        supplierShortName: suppliers.shortName,
        scopeCount: sql<number>`(SELECT COUNT(*)::int FROM scope_items si WHERE si.correspondence_id = ${inv.currentScopeCorrespondenceId})`,
        pendingCount: sql<number>`(SELECT COUNT(*)::int FROM correspondence c WHERE c.invitation_id = ${inv.id} AND c.delivery_status = 'pending_notify')`,
      })
      .from(rfqInvitations)
      .leftJoin(rfqRounds, eq(rfqRounds.id, rfqInvitations.roundId))
      .leftJoin(suppliers, eq(suppliers.id, rfqInvitations.supplierId))
      .where(eq(rfqInvitations.id, inv.id))
      .limit(1);
    const meta = detailRows[0];

    return {
      id: inv.id,
      projectId: inv.projectId,
      roundId: inv.roundId,
      eventKey: meta?.eventKey ?? '',
      roundTitle: meta?.roundTitle ?? '',
      roundNo: meta?.roundNo ?? 1,
      supplierId: inv.supplierId,
      supplierCode: meta?.supplierCode ?? '',
      supplierName: meta?.supplierName ?? '',
      supplierShortName: meta?.supplierShortName ?? null,
      ownerUserId: inv.ownerUserId,
      ownerName: inv.ownerName,
      dueDate: inv.dueDate,
      status: isInvitationStatus(inv.status) ? inv.status : 'draft',
      predecessorInvitationId: inv.predecessorInvitationId,
      copiedFromScopeId: inv.copiedFromScopeId,
      currentScopeCorrespondenceId: inv.currentScopeCorrespondenceId,
      currentScopeItemCount: inv.currentScopeCorrespondenceId ? Number(meta?.scopeCount ?? 0) : 0,
      pendingDraftCount: Number(meta?.pendingCount ?? 0),
      nextActionNote: inv.nextActionNote,
      nextActionOwner: inv.nextActionOwner,
      lockVersion: inv.lockVersion,
      createdAt: toIsoString(inv.createdAt),
      updatedAt: toIsoString(inv.updatedAt),
    };
  }

  /** 单句 SQL 关联过滤当前用户有权访问的供应商跨项目历史（彻底消灭 2*N 鉴权循环！） */
  async listSupplierHistory(
    supplierId: string,
    actor: RequestActor,
  ): Promise<
    Array<{
      invitationId: string;
      projectId: string;
      roundTitle: string;
      roundNo: number;
      status: string;
      dueDate: string | null;
      updatedAt: string;
    }>
  > {
    const isAdmin = await this.accessGuard.isSystemAdmin(actor);
    const rows = isAdmin
      ? await this.db
          .select({
            invitationId: rfqInvitations.id,
            projectId: rfqInvitations.projectId,
            roundTitle: rfqRounds.title,
            roundNo: rfqRounds.roundNo,
            status: rfqInvitations.status,
            dueDate: rfqInvitations.dueDate,
            updatedAt: rfqInvitations.updatedAt,
          })
          .from(rfqInvitations)
          .innerJoin(projects, eq(projects.id, rfqInvitations.projectId))
          .leftJoin(rfqRounds, eq(rfqRounds.id, rfqInvitations.roundId))
          .where(eq(rfqInvitations.supplierId, supplierId))
          .orderBy(desc(rfqInvitations.updatedAt))
      : await this.db
          .select({
            invitationId: rfqInvitations.id,
            projectId: rfqInvitations.projectId,
            roundTitle: rfqRounds.title,
            roundNo: rfqRounds.roundNo,
            status: rfqInvitations.status,
            dueDate: rfqInvitations.dueDate,
            updatedAt: rfqInvitations.updatedAt,
          })
          .from(rfqInvitations)
          .innerJoin(projects, eq(projects.id, rfqInvitations.projectId))
          .leftJoin(rfqRounds, eq(rfqRounds.id, rfqInvitations.roundId))
          .innerJoin(
            projectMembers,
            and(eq(projectMembers.projectId, projects.id), eq(projectMembers.userId, actor.userId)),
          )
          .where(eq(rfqInvitations.supplierId, supplierId))
          .orderBy(desc(rfqInvitations.updatedAt));

    return rows.map((r) => ({
      invitationId: r.invitationId,
      projectId: r.projectId,
      roundTitle: r.roundTitle ?? '',
      roundNo: r.roundNo ?? 1,
      status: r.status,
      dueDate: r.dueDate,
      updatedAt: toIsoString(r.updatedAt),
    }));
  }
}
