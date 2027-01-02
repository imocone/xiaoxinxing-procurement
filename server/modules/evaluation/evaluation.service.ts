import { formatVersionTag, formatRevisionBadge } from '@shared/version-format';
import type {Award,AwardChange} from '@shared/api.interface';
import {
  normalizeLegacyComparisonSnapshot,
  offeredItems,
  readExchangeRatesSafely,
  safeReplayLegacyScenarioValid,
} from '@shared/quote-coverage';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  InternalServerErrorException,
  NotFoundException,
} from '@nestjs/common';
import { DRIZZLE_DATABASE, type PostgresJsDatabase } from '@lark-apaas/fullstack-nestjs-core';
import { and, desc, eq, sql } from 'drizzle-orm';
import {
  comparisonScenarios,
  proposalVersions,
  reviewRecords,
  supplierProposals,
} from '@server/database/schema';
import type { RequestActor } from '@server/common/utils/actor.util';
import { mapPgCommandError, toIsoString, toPgUuidArray } from '@server/common/utils/actor.util';
import { unwrapValidation } from '@server/common/utils/dto.util';
import {
  computePayloadHash,
  decimalToMinorBigInt,
  evaluateComparisonMatrix,
  isPlainRecord,
  parseOptionalTrimmedString,
  parseOptionalUuid,
  parsePositiveSafeInt,
  parseRequiredString,
  parseRequiredUuid,
  parseStrictBoolean,
  parseUuidArray,
  validateAwardDecideInput,
  validateClarificationQuestionsInput,
  validateComparisonColumnsInput,
  validateComparisonSelectedLinesInput,
  validateDocumentLinksInput,
  validateExchangeRatesInput,
  type ColumnScopeMeta,
  type TargetItemEvalInput,
} from '@server/domain';
import {
  isClarificationIssueType,
  isClarificationRefRole,
  isClarificationScopeKind,
  isClarificationStatus,
  isComparisonScopeMode,
  isReviewType,
  isReviewVerdict,
  type ClarificationDto,
  type ClarificationRefDto,
  type ClarificationScopeKind,
  type ComparisonColumnInput,
  type ComparisonColumnView,
  type ComparisonEvaluationResponse,
  type ComparisonScenarioDto,
  type ComparisonScenarioSummaryDto,
  type CreateClarificationRequest,
  type CreateReviewRecordRequest,
  type EvaluateComparisonRequest,
  type ExchangeRateEntry,
  type ItemBudgetEstimateDto,
  type PackageCompareTargetsResponse,
  type ProjectItemDto,
  type ProposalVersionDto,
  type ResolveClarificationRequest,
  type ReviewRecordDto,
  type SaveComparisonScenarioRequest,
  type SendClarificationBatchRequest,
  type SupplierProposalDto,
  type UpsertItemBudgetEstimateRequest,
} from '@shared/api.interface';
import {
  AccessGuardService,
  type RawResolvedAccess,
} from '@server/modules/documents-auth/access-guard.service';
import { ItemsService } from '@server/modules/project-requirements/items.service';
import { versionEvidence,type ProofRow } from '@server/modules/responses/quote-evidence';
import { hydrateProposalsFromBundle } from '@server/modules/responses/responses.service';

@Injectable()
export class EvaluationService {
  constructor(
    @Inject(DRIZZLE_DATABASE) private readonly db: PostgresJsDatabase,
    private readonly accessGuard: AccessGuardService,
    private readonly itemsService: ItemsService,
  ) {}

  // ==================== Clarifications ====================

  async awards(projectId:string,actor:RequestActor) {
    const access = await this.accessGuard.assertProjectAccess(projectId,actor);
    if (!access.canViewPrice) return [];
    return await this.db.execute(sql`SELECT a.id,a.invitation_id "invitationId",v.proposal_id "proposalId",a.version_id "versionId",a.event_key "eventKey",
      a.supplier_id "supplierId",s.name supplier,a.entries,a.lock_version "lockVersion",a.commitment,a.released,a.reason,
      a.actor_id actor,a.decided_at "date",a.withdrawn_at withdrawn,a.withdrawn_by "withdrawnBy",r.round_no round,v.supplier_version_no version
      FROM purchase_awards a JOIN suppliers s ON s.id=a.supplier_id JOIN proposal_versions v ON v.id=a.version_id
      JOIN rfq_invitations i ON i.id=a.invitation_id JOIN rfq_rounds r ON r.id=i.round_id
      WHERE a.project_id=${projectId}::uuid ORDER BY a.decided_at DESC`) as unknown as Award[];
  }

  private async prepareVerifiedAwardsCommand(
    projectId: string,
    dto: { changes: AwardChange[]; idempotencyKey: string },
    actor: RequestActor,
  ): Promise<{ commandsJson: string; changes: AwardChange[]; idempotencyKey: string }> {
    await this.accessGuard.assertProjectAccess(projectId, actor, { requirePrice: true, requireWrite: true });
    // 严格校验并规范化全部 UUID 与变更明细：拒绝无连字符/带花括号等非标准格式，确保服务端防线与正式 SQL 消费完全同一份规范化数据
    const validated = unwrapValidation(validateAwardDecideInput(dto));
    // 服务端防线（对齐 0026_review_unit.sql:296-298）：拦截历史库中角色为 single_item 却供货关联多台设备的异常行，杜绝直接调用接口导致双倍入账
    if (validated.lockLineIds.length > 0) {
      const multiSupplyRows = (await this.db.execute(sql`
        SELECT l.id, l.supplier_item_name AS name, count(DISTINCT li.project_item_id)::int AS supply_count
        FROM quote_lines l
        JOIN quote_line_items li ON li.quote_line_id = l.id
        WHERE l.project_id = ${projectId}::uuid
          AND l.id = ANY(${toPgUuidArray(validated.lockLineIds)})
          AND l.pricing_role = 'single_item'
          AND li.coverage_role IN ('supply_primary', 'supply_included')
        GROUP BY l.id, l.supplier_item_name
        HAVING count(DISTINCT li.project_item_id) > 1
        LIMIT 1
      `)) as unknown as Array<{ id: string; name: string; supply_count: number }>;
      if (multiSupplyRows.length > 0) {
        const bad = multiSupplyRows[0];
        throw new BadRequestException(
          `「${bad.name}」角色为单项报价却关联 ${bad.supply_count} 台供货设备，直接锁定会导致重复入账，请先修订为整套报价（bundle_total）或拆分明细行`,
        );
      }
    }
    // 服务端防线：拦截所锁定/替换报价版本中未能归属有效供货主机（悬空无归属或链式绑另一笔费用/无效目标）的必配费用，杜绝绕过前端漏算落账
    if (validated.lockVersionIds.length > 0) {
      const unresolvedFeeRows = (await this.db.execute(sql`
        SELECT f.id, f.supplier_item_name AS name
        FROM quote_lines f
        LEFT JOIN quote_lines h
          ON h.id = f.required_with_quote_line_id
         AND h.proposal_version_id = f.proposal_version_id
         AND h.response_type = 'offered'
         AND (
           h.pricing_role IN ('single_item', 'bundle_total', 'free_of_charge')
           OR (
             h.pricing_role = 'included_in_line'
             AND EXISTS (
               SELECT 1
               FROM quote_lines p
               WHERE p.id = h.included_in_quote_line_id
                 AND p.proposal_version_id = f.proposal_version_id
                 AND p.response_type = 'offered'
                 AND p.pricing_role IN ('single_item', 'bundle_total', 'free_of_charge')
             )
           )
         )
        WHERE f.project_id = ${projectId}::uuid
          AND f.proposal_version_id = ANY(${toPgUuidArray(validated.lockVersionIds)})
          AND f.response_type = 'offered'
          AND f.pricing_role = 'separate_fee'
          AND f.fee_binding_mode = 'mandatory'
          AND (
            (f.required_with_quote_line_id IS NOT NULL AND h.id IS NULL)
            OR (
              f.required_with_quote_line_id IS NULL
              AND NOT EXISTS (
                SELECT 1
                FROM quote_line_items fl
                JOIN quote_line_items hl ON hl.project_item_id = fl.project_item_id
                JOIN quote_lines hl_line ON hl_line.id = hl.quote_line_id
                WHERE fl.quote_line_id = f.id
                  AND hl_line.proposal_version_id = f.proposal_version_id
                  AND hl_line.response_type = 'offered'
                  AND hl.coverage_role IN ('supply_primary', 'supply_included')
                  AND (
                    hl_line.pricing_role IN ('single_item', 'bundle_total', 'free_of_charge')
                    OR (
                      hl_line.pricing_role = 'included_in_line'
                      AND EXISTS (
                        SELECT 1
                        FROM quote_lines hp
                        WHERE hp.id = hl_line.included_in_quote_line_id
                          AND hp.proposal_version_id = f.proposal_version_id
                          AND hp.response_type = 'offered'
                          AND hp.pricing_role IN ('single_item', 'bundle_total', 'free_of_charge')
                      )
                    )
                  )
              )
            )
          )
        LIMIT 1
      `)) as unknown as Array<{ id: string; name: string }>;
      if (unresolvedFeeRows.length > 0) {
        throw new BadRequestException(
          `报价版本存在未能归属有效供货主机的必配费用「${unresolvedFeeRows[0].name}」，正式锁定前须先补齐并核实归属主机`,
        );
      }
    }
    const payload = {
      projectId,
      actorId: actor.userId,
      changes: validated.changes,
      idempotencyKey: validated.idempotencyKey,
    };
    return {
      commandsJson: JSON.stringify({ ...payload, payloadHash: computePayloadHash(payload) }),
      changes: validated.changes as unknown as AwardChange[],
      idempotencyKey: validated.idempotencyKey,
    };
  }

  /** 定标真实资格干跑预演（在回滚子事务中执行完整 v2_cmd_verified_awards 核验，零落库副作用） */
  async previewAwards(
    projectId: string,
    dto: { changes: AwardChange[]; idempotencyKey: string },
    actor: RequestActor,
  ): Promise<{ ok: true; validated: true; changes: AwardChange[] }> {
    const prepared = await this.prepareVerifiedAwardsCommand(projectId, dto, actor);
    try {
      await this.db.execute(
        sql`SELECT v2_cmd_preview_verified_awards(${prepared.commandsJson}::jsonb) AS result`,
      );
      return { ok: true, validated: true, changes: prepared.changes };
    } catch (err) {
      if (err instanceof BadRequestException) throw err;
      return mapPgCommandError(err);
    }
  }

  async decide(
    projectId: string,
    dto: { changes: AwardChange[]; idempotencyKey: string },
    actor: RequestActor,
    atomicPreview?: {
      previewToken: string;
      operationType: string;
      payloadHash: string;
      commitIdempotencyKey: string;
    },
  ): Promise<{ ok: true; replayed?: boolean }> {
    const prepared = await this.prepareVerifiedAwardsCommand(projectId, dto, actor);
    try {
      if (atomicPreview) {
        const [row] = (await this.db.execute(sql`
          SELECT v2_cmd_commit_award_with_preview(
            ${JSON.stringify({
              projectId,
              previewToken: atomicPreview.previewToken.trim(),
              operationType: atomicPreview.operationType,
              actorId: actor.userId,
              payloadHash: atomicPreview.payloadHash,
              commitIdempotencyKey: atomicPreview.commitIdempotencyKey.trim(),
            })}::jsonb,
            ${prepared.commandsJson}::jsonb
          ) AS result
        `)) as unknown as Array<{ result?: { replayed?: boolean; alreadyCommitted?: boolean } }>;
        return {
          ok: true,
          replayed: Boolean(row?.result?.alreadyCommitted || row?.result?.replayed),
        };
      }
      const [result] = (await this.db.execute(sql`
        SELECT v2_cmd_verified_awards(${prepared.commandsJson}::jsonb) AS result`)) as unknown as {
        result: { hold?: string };
      }[];
      if (result?.result?.hold) throw new BadRequestException(result.result.hold);
      return { ok: true };
    } catch (err) {
      if (err instanceof BadRequestException) throw err;
      return mapPgCommandError(err);
    }
  }

  async listClarifications(
    projectId: string,
    actor: RequestActor,
    invitationId?: string,
  ): Promise<ClarificationDto[]> {
    const res = await this.db.execute(
      sql`SELECT v2_qry_clarifications_bundle(${projectId}::uuid, ${actor.userId}, ${invitationId ?? null}::uuid) AS result,
        (SELECT jsonb_object_agg(c.id, jsonb_build_object(
          'review', c.review_context ? 'issueKey',
          'codes', c.review_context->'itemCodes',
          'title', c.review_context->>'title',
          'guidance', c.review_context->>'guidance'
        ))
         FROM clarifications c WHERE c.project_id=${projectId}::uuid AND c.review_context IS NOT NULL
          AND (${invitationId??null}::uuid IS NULL OR c.invitation_id=${invitationId??null}::uuid)) AS contexts`,
    );
    const firstRow = (res as unknown as Array<{ result: Record<string, unknown> }>)[0];
    const bundle = firstRow?.result;
    if (!bundle || bundle.notFound) {
      throw new NotFoundException('项目不存在');
    }
    const access = this.accessGuard.assertResolvedAccess(bundle.access as RawResolvedAccess);

    const rawItems = Array.isArray(bundle.items)
      ? (bundle.items as Array<Record<string, unknown>>)
      : [];
    const contexts = (firstRow as {contexts?: Record<string,{review:boolean; codes?:string[]; title?:string|null; guidance?:string|null}>}).contexts;
    return rawItems.map((r): ClarificationDto => {
      const ctx=contexts?.[String(r.id)];
      const skStr: string = String(r.scopeKind ?? 'supplier');
      const itStr: string = String(r.issueType ?? 'technical');
      const stStr: string = String(r.status ?? 'open');
      const rawRefs = Array.isArray(r.refs) ? (r.refs as Array<Record<string, unknown>>) : [];
      return {
        id: String(r.id ?? ''),
        projectId: String(r.projectId ?? projectId),
        reviewTask: ctx?.review === true,
        itemCodes: ctx?.codes ?? [],
        scopeKind: isClarificationScopeKind(skStr) ? skStr : 'supplier',
        invitationId: r.invitationId ? String(r.invitationId) : null,
        supplierName: r.supplierName ? String(r.supplierName) : undefined,
        issueType: isClarificationIssueType(itStr) ? itStr : 'technical',
        title: ctx?.title?.trim() || null,
        guidance: ctx?.guidance?.trim() || null,
        question: String(r.question ?? ''),
        outboundSummary: r.outboundSummary ? String(r.outboundSummary) : null,
        supplierReplySummary: r.supplierReplySummary ? String(r.supplierReplySummary) : null,
        status: isClarificationStatus(stStr) ? stStr : 'open',
        ownerUserId: r.ownerUserId ? String(r.ownerUserId) : null,
        ownerName: r.ownerName ? String(r.ownerName) : null,
        dueDate: r.dueDate ? String(r.dueDate) : null,
        sourceDocumentId: r.sourceDocumentId ? String(r.sourceDocumentId) : null,
        sourcePageRef: r.sourcePageRef ? String(r.sourcePageRef) : null,
        resolutionNote: r.resolutionNote ? String(r.resolutionNote) : null,
        resolvedBy: r.resolvedBy ? String(r.resolvedBy) : null,
        resolvedAt: r.resolvedAt ? toIsoString(r.resolvedAt as string | Date) : null,
        lockVersion: Number(r.lockVersion ?? 1),
        refs: rawRefs.map((rf): ClarificationRefDto => {
          const rrStr: string = String(rf.refRole ?? 'target_item');
          return {
            id: String(rf.id ?? ''),
            refRole: isClarificationRefRole(rrStr) ? rrStr : 'target_item',
            projectItemId: rf.projectItemId ? String(rf.projectItemId) : null,
            proposalVersionId: rf.proposalVersionId ? String(rf.proposalVersionId) : null,
            correspondenceId: rf.correspondenceId ? String(rf.correspondenceId) : null,
          };
        }),
        createdAt: toIsoString(r.createdAt as string | Date | null),
      };
    });
  }

  /** 兼容单条登记接口：支持供应商澄清（走原子命令）以及设计院核对/业主内部待办（走原子命令 + 幂等支持） */
  async createClarification(
    projectId: string,
    dto: CreateClarificationRequest,
    actor: RequestActor,
  ): Promise<ClarificationDto> {
    await this.accessGuard.assertProjectAccess(projectId, actor, { requireWrite: true, requirePrice: true });
    if (!isPlainRecord(dto)) throw new BadRequestException('澄清请求体格式不正确');
    const questionText: string = unwrapValidation(
      parseRequiredString(dto.question, '澄清问题内容不能为空'),
    );
    const invitationId: string | null = unwrapValidation(
      parseOptionalUuid(dto.invitationId, 'invitationId'),
    );
    const outboundSummary: string | null = unwrapValidation(
      parseOptionalTrimmedString(dto.outboundSummary, '外发摘要'),
    );
    const dueDate: string | null = unwrapValidation(
      parseOptionalTrimmedString(dto.dueDate, '截止日期'),
    );
    const sourceDocumentId: string | null = unwrapValidation(
      parseOptionalUuid(dto.sourceDocumentId, 'sourceDocumentId'),
    );
    const sourcePageRef: string | null = unwrapValidation(
      parseOptionalTrimmedString(dto.sourcePageRef, '原件出处页码'),
    );
    const idempotencyKey: string | null = unwrapValidation(
      parseOptionalTrimmedString(dto.idempotencyKey, 'idempotencyKey'),
    );
    if (dto.refs !== undefined && (!Array.isArray(dto.refs) || dto.refs.some((r) => !isPlainRecord(r)))) {
      throw new BadRequestException('refs 必须为对象数组');
    }
    const refs = dto.refs ?? [];

    const scopeKind: ClarificationScopeKind =
      typeof dto.scopeKind === 'string' && isClarificationScopeKind(dto.scopeKind)
        ? dto.scopeKind
        : 'supplier';

    if (scopeKind !== 'supplier' || !invitationId) {
      if (scopeKind === 'supplier' && !invitationId) {
        throw new BadRequestException('供应商澄清必须关联对应的邀请记录');
      }
      const issueType =
        typeof dto.issueType === 'string' && isClarificationIssueType(dto.issueType)
          ? dto.issueType
          : scopeKind === 'design_institute'
            ? 'design_verify'
            : 'owner_decision';
      const targetItemIds: string[] = unwrapValidation(
        parseUuidArray(
          refs
            .filter((rf) => rf.refRole === 'target_item' && Boolean(rf.projectItemId))
            .map((rf) => rf.projectItemId),
          'targetItemIds',
        ),
      );
      const payloadBody = {
        projectId,
        scopeKind,
        invitationId,
        issueType,
        question: questionText,
        outboundSummary,
        ownerUserId: actor.userId,
        ownerName: actor.userName,
        dueDate,
        sourceDocumentId,
        sourcePageRef,
        targetItemIds,
      };
      const fullPayload = {
        ...payloadBody,
        idempotencyKey,
        payloadHash: computePayloadHash(payloadBody),
      };
      try {
        const res = await this.db.execute(
          sql`SELECT v2_cmd_create_internal_clarification(${JSON.stringify(fullPayload)}::jsonb) AS result`,
        );
        const firstRow = (res as unknown as Array<{ result: Record<string, unknown> }>)[0];
        const out = firstRow?.result;
        if (!out || !out.id) {
          throw new InternalServerErrorException('澄清创建命令未返回有效回执');
        }
        const rawRefs = Array.isArray(out.refs) ? (out.refs as Array<Record<string, unknown>>) : [];
        return {
          id: String(out.id),
          projectId: String(out.projectId ?? projectId),
          scopeKind,
          invitationId: out.invitationId ? String(out.invitationId) : null,
          issueType,
          question: String(out.question ?? dto.question.trim()),
          outboundSummary: out.outboundSummary ? String(out.outboundSummary) : null,
          supplierReplySummary: out.supplierReplySummary ? String(out.supplierReplySummary) : null,
          status: 'open',
          ownerUserId: out.ownerUserId ? String(out.ownerUserId) : actor.userId,
          ownerName: out.ownerName ? String(out.ownerName) : actor.userName,
          dueDate: out.dueDate ? String(out.dueDate) : null,
          sourceDocumentId: out.sourceDocumentId ? String(out.sourceDocumentId) : null,
          sourcePageRef: out.sourcePageRef ? String(out.sourcePageRef) : null,
          resolutionNote: out.resolutionNote ? String(out.resolutionNote) : null,
          resolvedBy: out.resolvedBy ? String(out.resolvedBy) : null,
          resolvedAt: out.resolvedAt ? toIsoString(out.resolvedAt as string | Date) : null,
          lockVersion: Number(out.lockVersion ?? 1),
          refs: rawRefs.map((rf) => ({
            id: String(rf.id ?? ''),
            refRole: 'target_item',
            projectItemId: rf.projectItemId ? String(rf.projectItemId) : null,
            proposalVersionId: null,
            correspondenceId: null,
          })),
          createdAt: toIsoString(out.createdAt as string | Date | null),
        };
      } catch (err: unknown) {
        mapPgCommandError(err);
      }
    }

    const raisedVerRef = refs.find((rf) => rf.refRole === 'raised_on_version');
    const targetItemIds: string[] = unwrapValidation(
      parseUuidArray(
        refs
          .filter((rf) => rf.refRole === 'target_item' && Boolean(rf.projectItemId))
          .map((rf) => rf.projectItemId),
        'targetItemIds',
      ),
    );

    const sendNow: boolean = unwrapValidation(parseStrictBoolean(dto.sendNow, false, 'sendNow'));
    const batchRes = await this.sendClarificationBatch(
      projectId,
      {
        invitationId,
        sendNow,
        outboundSummary: outboundSummary ?? undefined,
        dueDate: dueDate ?? undefined,
        raisedOnVersionId: raisedVerRef?.proposalVersionId ?? null,
        questions: [
          {
            issueType: dto.issueType,
            question: questionText,
            sourceDocumentId,
            sourcePageRef,
            targetItemIds,
          },
        ],
      },
      actor,
    );
    return batchRes.clarifications[0];
  }

  /** 原子发澄清函：一封函可包含多条澄清问题并自动记录发函往来与关联引用 */
  async sendClarificationBatch(
    projectId: string,
    dto: SendClarificationBatchRequest,
    actor: RequestActor,
  ): Promise<{ correspondenceId: string | null; clarifications: ClarificationDto[] }> {
    await this.accessGuard.assertProjectAccess(projectId, actor, { requireWrite: true, requirePrice: true });
    if (!isPlainRecord(dto)) throw new BadRequestException('澄清发函请求体格式不正确');
    const invitationId: string = unwrapValidation(parseRequiredUuid(dto.invitationId, 'invitationId'));
    // 安全默认：未显式传入布尔 true 时绝不误记为“已发出”，传入 null / "false" 等非布尔直接 400 拦截
    const sendNow: boolean = unwrapValidation(parseStrictBoolean(dto.sendNow, false, 'sendNow'));
    const channel: string = unwrapValidation(parseOptionalTrimmedString(dto.channel, '沟通渠道')) ?? 'wechat';
    const dueDate: string | null = unwrapValidation(parseOptionalTrimmedString(dto.dueDate, '截止日期'));
    const outboundSummaryRaw: string | null = unwrapValidation(
      parseOptionalTrimmedString(dto.outboundSummary, '外发摘要'),
    );
    const raisedOnVersionId: string | null = unwrapValidation(
      parseOptionalUuid(dto.raisedOnVersionId, 'raisedOnVersionId'),
    );
    const documentLinks = unwrapValidation(validateDocumentLinksInput(dto.documentLinks));
    const validQuestions = unwrapValidation(validateClarificationQuestionsInput(dto.questions));

    const payload = {
      projectId,
      invitationId,
      sendNow,
      channel,
      ownerUserId: actor.userId,
      ownerName: actor.userName,
      dueDate,
      outboundSummary:
        outboundSummaryRaw || `发出澄清函（共 ${validQuestions.length} 项问题）`,
      raisedOnVersionId,
      documentLinks,
      questions: validQuestions,
    };

    try {
      const res = await this.db.execute(
        sql`SELECT v2_cmd_send_clarification(${JSON.stringify(payload)}::jsonb) AS result`,
      );
      const firstRow = (res as unknown as Array<{ result: Record<string, unknown> }>)[0];
      const out = firstRow?.result;
      if (!out || !Array.isArray(out.clarificationIds)) {
        throw new InternalServerErrorException('澄清发函命令未返回有效回执');
      }
      const createdIds: string[] = out.clarificationIds.map((x: unknown) => String(x));
      const all: ClarificationDto[] = await this.listClarifications(
        projectId,
        actor,
        invitationId,
      );
      return {
        correspondenceId: out.correspondenceId ? String(out.correspondenceId) : null,
        clarifications: all.filter((c) => createdIds.includes(c.id)),
      };
    } catch (err: unknown) {
      mapPgCommandError(err);
    }
  }

  /** 人工核对解决或流转澄清问题（原子乐观锁 + 同邀请严格证据引用） */
  async resolveClarification(
    projectId: string,
    clarificationId: string,
    dto: ResolveClarificationRequest,
    actor: RequestActor,
  ): Promise<{ clarificationId: string; status: string }> {
    await this.accessGuard.assertProjectAccess(projectId, actor, { requireWrite: true, requirePrice: true });
    if (!isPlainRecord(dto)) throw new BadRequestException('澄清处理请求体格式不正确');
    if (typeof dto.status !== 'string' || !isClarificationStatus(dto.status)) {
      throw new BadRequestException('无效的澄清状态');
    }
    const expectedLockVersion = unwrapValidation(
      parsePositiveSafeInt(dto.expectedLockVersion, 'expectedLockVersion'),
    );
    const resolutionNote: string | null = unwrapValidation(
      parseOptionalTrimmedString(dto.resolutionNote, '核对结论'),
    );
    const outboundSummary: string | null = unwrapValidation(
      parseOptionalTrimmedString(dto.outboundSummary, '外发摘要'),
    );
    const supplierReplySummary: string | null = unwrapValidation(
      parseOptionalTrimmedString(dto.supplierReplySummary, '厂家回复摘要'),
    );
    if (dto.refs !== undefined && (!Array.isArray(dto.refs) || dto.refs.some((r) => !isPlainRecord(r)))) {
      throw new BadRequestException('refs 必须为对象数组');
    }
    if ((dto.status === 'resolved' || dto.status === 'accepted_deviation') && !resolutionNote) {
      throw new BadRequestException('关闭澄清问题时请填写核对结论或接受偏离理由');
    }

    const payload = {
      projectId,
      clarificationId,
      expectedLockVersion: expectedLockVersion ?? null,
      status: dto.status,
      outboundSummary,
      supplierReplySummary,
      resolutionNote,
      resolvedBy: actor.userName,
      refs: dto.refs ?? [],
    };

    try {
      const res = await this.db.execute(
        sql`SELECT v2_cmd_resolve_clarification(${JSON.stringify(payload)}::jsonb) AS result`,
      );
      const firstRow = (res as unknown as Array<{ result: Record<string, unknown> }>)[0];
      const out = firstRow?.result;
      if (!out || !out.clarificationId) {
        throw new InternalServerErrorException('澄清状态更新未返回有效回执');
      }
      return {
        clarificationId: String(out.clarificationId),
        status: String(out.status),
      };
    } catch (err: unknown) {
      if (err instanceof BadRequestException) throw err;
      mapPgCommandError(err);
    }
  }

  // ==================== Review Records ====================

  async listReviews(projectId: string, actor: RequestActor): Promise<ReviewRecordDto[]> {
    const access = await this.accessGuard.assertProjectAccess(projectId, actor);
    const rows = await this.db
      .select()
      .from(reviewRecords)
      .where(eq(reviewRecords.projectId, projectId))
      .orderBy(desc(reviewRecords.reviewedAt));

    return rows.map((r: typeof reviewRecords.$inferSelect): ReviewRecordDto => ({
      id: r.id,
      projectId: r.projectId,
      invitationId: r.invitationId,
      proposalVersionId: r.proposalVersionId,
      itemRequirementRevisionId: r.itemRequirementRevisionId,
      reviewType: isReviewType(r.reviewType) ? r.reviewType : 'technical_acceptability',
      verdict: isReviewVerdict(r.verdict) ? r.verdict : 'clarification_needed',
      reviewerUserId: r.reviewerUserId,
      reviewerName: r.reviewerName,
      reviewedAt: toIsoString(r.reviewedAt),
      basisNote: access.canViewPrice ? r.basisNote : null,
    }));
  }

  async createReview(
    projectId: string,
    dto: CreateReviewRecordRequest,
    actor: RequestActor,
  ): Promise<ReviewRecordDto> {
    await this.accessGuard.assertProjectAccess(projectId, actor, { requireWrite: true, requirePrice: true });
    if (!isPlainRecord(dto)) throw new BadRequestException('技术审查请求体格式不正确');
    if (
      typeof dto.reviewType !== 'string' ||
      typeof dto.verdict !== 'string' ||
      !isReviewType(dto.reviewType) ||
      !isReviewVerdict(dto.verdict)
    ) {
      throw new BadRequestException('无效的审查类型或结论');
    }
    const invitationId: string = unwrapValidation(parseRequiredUuid(dto.invitationId, 'invitationId'));
    const proposalVersionId: string = unwrapValidation(
      parseRequiredUuid(dto.proposalVersionId, 'proposalVersionId'),
    );
    const itemRequirementRevisionId: string | null = unwrapValidation(
      parseOptionalUuid(dto.itemRequirementRevisionId, 'itemRequirementRevisionId'),
    );
    const basisNote: string | null = unwrapValidation(
      parseOptionalTrimmedString(dto.basisNote, '审查依据备注'),
    );

    const guardRows = (await this.db.execute(sql`
      SELECT
        v2_check_invitation_writable(${projectId}::uuid, ${invitationId}::uuid, sp.id) AS writable,
        (sp.latest_version_id = pv.id AND sp.status = 'active') AS is_latest_active
      FROM proposal_versions pv
      JOIN supplier_proposals sp ON sp.id = pv.proposal_id AND sp.project_id = pv.project_id
      WHERE pv.id = ${proposalVersionId}::uuid
        AND pv.project_id = ${projectId}::uuid
        AND pv.invitation_id = ${invitationId}::uuid
      LIMIT 1
    `)) as unknown as Array<{ writable?: boolean; is_latest_active?: boolean }>;
    const guard = guardRows[0];
    if (!guard) {
      throw new NotFoundException('报价版本不存在或不属于当前询价邀请');
    }
    if (!guard.writable || !guard.is_latest_active) {
      throw new ConflictException('仅可对当前可写轮次的最新有效报价版本记录技术审查结论');
    }

    try {
      const inserted = await this.db
        .insert(reviewRecords)
        .values({
          projectId,
          invitationId,
          proposalVersionId,
          itemRequirementRevisionId,
          reviewType: dto.reviewType,
          verdict: dto.verdict,
          reviewerUserId: actor.userId,
          reviewerName: actor.userName,
          basisNote,
        })
        .returning();
      const r = inserted[0];
      return {
        id: r.id,
        projectId: r.projectId,
        invitationId: r.invitationId,
        proposalVersionId: r.proposalVersionId,
        itemRequirementRevisionId: r.itemRequirementRevisionId,
        reviewType: dto.reviewType,
        verdict: dto.verdict,
        reviewerUserId: r.reviewerUserId,
        reviewerName: r.reviewerName,
        reviewedAt: toIsoString(r.reviewedAt),
        basisNote: r.basisNote,
      };
    } catch (err: unknown) {
      mapPgCommandError(err);
    }
  }

  // ==================== Unified Comparison & Union Mode ====================

  /** 按包比价 1 次 SQL 定位命中版本与同包待回函厂家（替代原前端双瀑布拉全项目报价+总览！） */
  async getPackageCompareTargets(
    projectId: string,
    packageId: string,
    actor: RequestActor,
  ): Promise<PackageCompareTargetsResponse> {
    const res = await this.db.execute(
      sql`SELECT v2_qry_package_compare_targets(${projectId}::uuid, ${actor.userId}, ${packageId}::uuid) AS result`,
    );
    const firstRow = (res as unknown as Array<{ result: Record<string, unknown> }>)[0];
    const bundle = firstRow?.result;
    if (!bundle || bundle.notFound) {
      throw new NotFoundException(bundle?.reason === 'package' ? '采购包不存在' : '项目不存在');
    }
    this.accessGuard.assertResolvedAccess(bundle.access as RawResolvedAccess, {
      requirePrice: true,
    });
    const pkg = (bundle.package as Record<string, unknown>) ?? {};
    const rawCols = Array.isArray(bundle.matchedColumns)
      ? (bundle.matchedColumns as Array<Record<string, unknown>>)
      : [];
    const matchedColumns: ComparisonColumnInput[] = rawCols
      .filter((c) => Boolean(c.proposalId && c.proposalVersionId))
      .map((c) => ({
        proposalId: String(c.proposalId),
        proposalVersionId: String(c.proposalVersionId),
      }));
    const waitingSupplierNames: string[] = Array.isArray(bundle.waitingSupplierNames)
      ? (bundle.waitingSupplierNames as unknown[]).map((x) => String(x))
      : [];

    return {
      packageId: String(pkg.id ?? packageId),
      packageCode: String(pkg.code ?? ''),
      packageName: String(pkg.name ?? ''),
      matchedColumns,
      waitingSupplierNames,
    };
  }

  async evaluateComparison(
    projectId: string,
    dto: EvaluateComparisonRequest,
    actor: RequestActor,
  ): Promise<ComparisonEvaluationResponse> {
    if (!isPlainRecord(dto)) throw new BadRequestException('比价计算请求体格式不正确');
    if (typeof dto.scopeMode !== 'string' || !isComparisonScopeMode(dto.scopeMode)) {
      throw new BadRequestException('无效的比价范围模式 scopeMode');
    }
    const validatedColumns = unwrapValidation(validateComparisonColumnsInput(dto.columns));
    const validatedSelectedLines = unwrapValidation(
      validateComparisonSelectedLinesInput(dto.selectedLines),
    );
    const validatedExchangeRates = unwrapValidation(
      validateExchangeRatesInput(dto.exchangeRates),
    );
    const validatedCustomItemIds = unwrapValidation(
      parseUuidArray(dto.customItemIds, 'customItemIds'),
    );
    const packageId: string | null = unwrapValidation(parseOptionalUuid(dto.packageId, 'packageId'));
    const packagePlanId: string | null = unwrapValidation(
      parseOptionalUuid(dto.packagePlanId, 'packagePlanId'),
    );
    if (dto.scopeMode === 'single_package' && !packageId) {
      throw new BadRequestException('scopeMode="single_package" 时必须提供 packageId，禁止扩大为全项目比价');
    }
    if (dto.scopeMode === 'package_plan' && !packagePlanId) {
      throw new BadRequestException('scopeMode="package_plan" 时必须提供 packagePlanId，禁止扩大为全项目比价');
    }
    if (packageId && dto.scopeMode !== 'single_package') {
      throw new BadRequestException('传入 packageId 时 scopeMode 必须为 "single_package"');
    }
    if (packagePlanId && dto.scopeMode !== 'package_plan') {
      throw new BadRequestException('传入 packagePlanId 时 scopeMode 必须为 "package_plan"');
    }
    const comparisonCurrency: string =
      (unwrapValidation(parseOptionalTrimmedString(dto.comparisonCurrency, '基准币种')) ?? 'CNY').toUpperCase();
    let minorUnit: number = 2;
    if (dto.minorUnit !== undefined && dto.minorUnit !== null) {
      if (
        typeof dto.minorUnit !== 'number' ||
        !Number.isSafeInteger(dto.minorUnit) ||
        dto.minorUnit < 0 ||
        dto.minorUnit > 4
      ) {
        throw new BadRequestException('minorUnit 必须为 0–4 的整数');
      }
      minorUnit = dto.minorUnit;
    }

    const reqVersionIds: string[] =
      validatedColumns.length > 0
        ? Array.from(new Set(validatedColumns.map((c) => c.proposalVersionId)))
        : [];
    const versionIdsParam: string | null =
      reqVersionIds.length > 0 ? toPgUuidArray(reqVersionIds) : null;

    const res = await this.db.execute(
      sql`SELECT ${versionEvidence(projectId, actor.userId)} AS evidence, v2_qry_evaluation_bundle(
        ${projectId}::uuid,
        ${actor.userId},
        ${versionIdsParam}::uuid[],
        ${dto.scopeMode},
        ${packageId}::uuid,
        ${packagePlanId}::uuid
      ) AS result`,
    );
    const firstRow = (res as unknown as Array<{ result: Record<string, unknown> }>)[0];
    const bundle = firstRow?.result;
    if (!bundle || bundle.notFound) {
      throw new NotFoundException('项目不存在');
    }
    const access = this.accessGuard.assertResolvedAccess(bundle.access as RawResolvedAccess);

    const allItems: ProjectItemDto[] = this.itemsService.hydrateItemsFromBundle(
      (bundle.itemsBundle as Record<string, unknown>) ?? {},
    );
    const itemById: Map<string, ProjectItemDto> = new Map(
      allItems.map((i: ProjectItemDto) => [i.id, i]),
    );

    const proposals: SupplierProposalDto[] = hydrateProposalsFromBundle(
      (bundle.proposalsBundle as Record<string, unknown>) ?? {},
      access.canViewPrice,
      (firstRow as ProofRow).evidence,
    );

    const rawInvs = Array.isArray(bundle.invitations)
      ? (bundle.invitations as Array<Record<string, unknown>>)
      : [];
    const invMetaMap: Map<
      string,
      {
        eligible: boolean;
        roundId: string;
        eventKey: string;
        roundNo: number;
        roundTitle: string;
        supplierId: string;
        supplierName: string;
        supplierShortName: string | null;
        currentScopeCorrespondenceId: string | null;
      }
    > = new Map(
      rawInvs.map((i) => [
        String(i.id ?? ''),
        {
          eligible: i.eligible === true,
          roundId: String(i.roundId ?? ''),
          eventKey: String(i.eventKey ?? ''),
          roundNo: Number(i.roundNo ?? 1),
          roundTitle: String(i.roundTitle ?? ''),
          supplierId: String(i.supplierId ?? ''),
          supplierName: String(i.supplierName ?? ''),
          supplierShortName: i.supplierShortName ? String(i.supplierShortName) : null,
          currentScopeCorrespondenceId: i.currentScopeCorrespondenceId
            ? String(i.currentScopeCorrespondenceId)
            : null,
        },
      ]),
    );

    // 1) 先确定本次要比较的列（显式传了 columns 时严格校验，不静默跳过错误配对！）
    const selectedPairs: Array<{ proposal: SupplierProposalDto; version: ProposalVersionDto }> = [];
    const requestedCols =
      validatedColumns.length > 0
        ? validatedColumns
        : dto.scopeMode === 'selected_union'
          ? []
          : proposals
              .filter((p: SupplierProposalDto) => p.status === 'active' && Boolean(p.latestVersionId))
              .map((p: SupplierProposalDto) => ({
                proposalId: p.id,
                proposalVersionId: p.latestVersionId as string,
              }));

    const seenVerIds: Set<string> = new Set();
    for (const reqCol of requestedCols) {
      if (seenVerIds.has(reqCol.proposalVersionId)) continue;
      const prop = proposals.find((p: SupplierProposalDto) => p.id === reqCol.proposalId);
      if (!prop) {
        throw new BadRequestException(`指定的供应商方案不存在：${reqCol.proposalId}`);
      }
      const ver = prop.versions.find((v: ProposalVersionDto) => v.id === reqCol.proposalVersionId);
      if (!ver) {
        throw new BadRequestException(`指定的报价版本不存在于该方案下：${reqCol.proposalVersionId}`);
      }
      seenVerIds.add(ver.id);
      selectedPairs.push({ proposal: prop, version: ver });
    }

    // 2) 从单次聚合包装配已加载的发询范围快照
    const rawScopes = Array.isArray(bundle.scopeItems)
      ? (bundle.scopeItems as Array<Record<string, unknown>>)
      : [];
    const scopeByCorr: Map<
      string,
      Array<{
        correspondenceId: string;
        projectItemId: string;
        itemRequirementRevisionId: string;
        inquiryQuantity: string | null;
        snapshotItemCode: string | null;
        sourcePackageName: string | null;
        changeKind: string;
      }>
    > = new Map();
    for (const sc of rawScopes) {
      const cid: string = String(sc.correspondenceId ?? '');
      if (!cid) continue;
      const list = scopeByCorr.get(cid) ?? [];
      list.push({
        correspondenceId: cid,
        projectItemId: String(sc.projectItemId ?? ''),
        itemRequirementRevisionId: String(sc.itemRequirementRevisionId ?? ''),
        inquiryQuantity: sc.inquiryQuantity == null ? null : String(sc.inquiryQuantity),
        snapshotItemCode: sc.snapshotItemCode ? String(sc.snapshotItemCode).trim() : null,
        sourcePackageName: sc.sourcePackageName ? String(sc.sourcePackageName) : null,
        changeKind: String(sc.changeKind ?? 'initial'),
      });
      scopeByCorr.set(cid, list);
    }

    // P0-D: 为历史已发布的合报行（仅有 groupCodes 尚未落库 groupItemIds）按本版发函冻结快照补齐稳定设备 UUID，
    // 确保设备改号后合报仍精准命中原设备、绝不消失也不因旧号复用串设备。
    const fallbackByCurrentCode = new Map(allItems.map((i) => [i.itemCode.trim(), i.id]));
    for (const { version } of selectedPairs) {
      const atQuoteScopes = version.basedOnScopeCorrespondenceId
        ? (scopeByCorr.get(version.basedOnScopeCorrespondenceId) ?? [])
        : [];
      const frozenCodeToId = new Map<string, string>();
      for (const sc of atQuoteScopes) {
        const fc = sc.snapshotItemCode?.trim();
        if (fc && !frozenCodeToId.has(fc)) {
          frozenCodeToId.set(fc, sc.projectItemId);
        }
      }
      for (const ln of version.lines) {
        if (ln.groupCodes?.length && !(ln.groupItemIds?.length)) {
          const resolvedIds: string[] = [];
          const seen = new Set<string>();
          for (const rawCode of ln.groupCodes) {
            const c = rawCode.trim();
            const resolved = frozenCodeToId.get(c) ?? fallbackByCurrentCode.get(c);
            if (resolved && !seen.has(resolved)) {
              seen.add(resolved);
              resolvedIds.push(resolved);
            }
          }
          if (resolvedIds.length > 0) {
            ln.groupItemIds = resolvedIds;
          }
        }
      }
    }

    // 3) 确定目标比较条目集合（支持核心 selected_union 并集模式 + 自动补齐祖先定位行！）
    const pkgNameByItemId: Map<string, string> = new Map<string, string>();
    const businessItemIds: Set<string> = new Set<string>();

    if (dto.scopeMode === 'selected_union') {
      for (const { version } of selectedPairs) {
        const atQuoteScopes = version.basedOnScopeCorrespondenceId
          ? (scopeByCorr.get(version.basedOnScopeCorrespondenceId) ?? [])
          : [];
        const scopeCodeMap = new Map(fallbackByCurrentCode);
        for (const sc of atQuoteScopes) {
          if (sc.sourcePackageName && !pkgNameByItemId.has(sc.projectItemId)) {
            pkgNameByItemId.set(sc.projectItemId, sc.sourcePackageName);
          }
          if (sc.snapshotItemCode) {
            scopeCodeMap.set(sc.snapshotItemCode, sc.projectItemId);
          }
        }
        for (const id of offeredItems(version.lines, scopeCodeMap, access.canViewPrice ? 'priced' : 'technical')) businessItemIds.add(id);
      }
    } else if (dto.scopeMode === 'single_package' && packageId) {
      const rawPkgs = Array.isArray(bundle.packages)
        ? (bundle.packages as Array<Record<string, unknown>>)
        : [];
      const rawPkgItems = Array.isArray(bundle.packageItems)
        ? (bundle.packageItems as Array<Record<string, unknown>>)
        : [];
      const pkgName: string = rawPkgs[0]?.name ? String(rawPkgs[0].name) : '';
      for (const x of rawPkgItems) {
        const iid: string = String(x.projectItemId ?? '');
        if (!iid) continue;
        const item = itemById.get(iid);
        if (!item || item.status !== 'active') continue;
        businessItemIds.add(iid);
        pkgNameByItemId.set(iid, pkgName);
      }
    } else if (dto.scopeMode === 'package_plan' && packagePlanId) {
      const rawPkgs = Array.isArray(bundle.packages)
        ? (bundle.packages as Array<Record<string, unknown>>)
        : [];
      const rawPkgItems = Array.isArray(bundle.packageItems)
        ? (bundle.packageItems as Array<Record<string, unknown>>)
        : [];
      const pkgMap: Map<string, string> = new Map(
        rawPkgs.map((p) => [String(p.id ?? ''), String(p.name ?? '')]),
      );
      for (const pi of rawPkgItems) {
        const iid: string = String(pi.projectItemId ?? '');
        const pid: string = String(pi.packageId ?? '');
        if (!iid) continue;
        const item = itemById.get(iid);
        if (!item || item.status !== 'active') continue;
        businessItemIds.add(iid);
        pkgNameByItemId.set(iid, pkgMap.get(pid) ?? '');
      }
    } else if (validatedCustomItemIds.length > 0) {
      for (const id of validatedCustomItemIds) {
        const item = itemById.get(id);
        if (item && item.status === 'active') businessItemIds.add(id);
      }
    } else {
      for (const item of allItems) {
        if (item.status === 'active') businessItemIds.add(item.id);
      }
      // The project quote browser also needs original lines for retired items.
      if (!validatedColumns.length) {
        for (const { version } of selectedPairs) {
          for (const id of offeredItems(version.lines, undefined, access.canViewPrice ? 'priced' : 'technical')) businessItemIds.add(id);
        }
      }
    }

    // 向上补齐祖先节点仅作树形定位（contextOnly = true），绝不顺带拉入兄弟项、绝不计入组合分母！
    const contextAncestorIds: Set<string> = new Set<string>();
    for (const id of Array.from(businessItemIds)) {
      let cursor: ProjectItemDto | undefined = itemById.get(id);
      const visited: Set<string> = new Set([id]);
      while (cursor?.parentId) {
        const pid: string = cursor.parentId;
        if (visited.has(pid)) break;
        visited.add(pid);
        if (!businessItemIds.has(pid)) {
          contextAncestorIds.add(pid);
        }
        cursor = itemById.get(pid);
      }
    }

    const includeSet: Set<string> = new Set<string>([
      ...Array.from(businessItemIds),
      ...Array.from(contextAncestorIds),
    ]);

    const childrenByParent: Map<string | null, ProjectItemDto[]> = new Map();
    for (const item of allItems) {
      if (!includeSet.has(item.id)) continue;
      if (dto.scopeMode !== 'selected_union' && item.status !== 'active' && !businessItemIds.has(item.id)) {
        continue;
      }
      const pKey: string | null = item.parentId && includeSet.has(item.parentId) ? item.parentId : null;
      const list = childrenByParent.get(pKey) ?? [];
      list.push(item);
      childrenByParent.set(pKey, list);
    }

    const requiredChildren = new Map<string, string[]>();
    for (const item of allItems) {
      if (!item.parentId || item.status !== 'active') continue;
      if (itemById.get(item.parentId)?.itemKind !== 'demand') continue;
      const ids = requiredChildren.get(item.parentId) ?? [];
      ids.push(item.id);
      requiredChildren.set(item.parentId, ids);
    }
    const toEvalInput = (item: ProjectItemDto, depth: number): TargetItemEvalInput => ({
      projectItemId: item.id,
      parentId: item.parentId,
      depth,
      inactive: item.status !== 'active',
      requiredChildIds: requiredChildren.get(item.id),
      contextOnly: contextAncestorIds.has(item.id) && !businessItemIds.has(item.id),
      itemCode: item.itemCode,
      itemKind: item.itemKind,
      itemRole: item.itemRole ?? (item.parentId ? 'accessory' : 'main'),
      assemblyGroup: item.assemblyGroup ?? null,
      name: item.currentRevision?.name ?? '(未命名)',
      modelSpec: item.currentRevision?.modelSpec ?? null,
      quantityRaw: item.currentRevision?.quantityRaw ?? null,
      quantityNum: item.currentRevision?.quantityNum ?? null,
      unit: item.currentRevision?.unit ?? null,
      categoryPath: item.categoryPath,
      packageName: pkgNameByItemId.get(item.id) ?? null,
      currentRevisionId: item.currentRevisionId,
      currentRevisionNo: item.currentRevision?.revisionNo ?? 1,
    });
    const orderedTargetItems: TargetItemEvalInput[] = [];
    const visitTree = (parentId: string | null, depth: number): void => {
      const list = childrenByParent.get(parentId) ?? [];
      for (const item of list) {
        orderedTargetItems.push(toEvalInput(item, depth));
        visitTree(item.id, depth + 1);
      }
    };
    visitTree(null, 0);
    const allProjectItems: TargetItemEvalInput[] = allItems.map((item) => toEvalInput(item, 0));

    // 4) 组装各列完整视图（含轮次、商务条款、交货期、关联原件）
    const changesByVersion = new Map<string, NonNullable<ColumnScopeMeta['listChanges']>>();
    for (const change of Array.isArray(bundle.listChanges) ? bundle.listChanges : []) {
      if (!isPlainRecord(change) || !change.proposalVersionId || !change.projectItemId) continue;
      const versionId = String(change.proposalVersionId);
      const changes = changesByVersion.get(versionId) ?? {};
      changes[String(change.projectItemId)] = {
        accepted: change.accepted === true,
        suppressed: change.suppressed === true,
        requoteSent: change.requoteSent === true,
      };
      changesByVersion.set(versionId, changes);
    }

    const columns: ComparisonColumnView[] = [];
    const columnMetaByVersionId: Record<string, ColumnScopeMeta> = {};

    for (const { proposal, version } of selectedPairs) {
      const invMeta = invMetaMap.get(proposal.invitationId);
      const atQuoteScopes = version.basedOnScopeCorrespondenceId
        ? scopeByCorr.get(version.basedOnScopeCorrespondenceId) ?? []
        : [];
      const currentScopes = invMeta?.currentScopeCorrespondenceId
        ? scopeByCorr.get(invMeta.currentScopeCorrespondenceId) ?? []
        : [];

      const scopeRevisionByItemId: Record<string, string> = {};
      for (const sc of atQuoteScopes) {
        scopeRevisionByItemId[sc.projectItemId] = sc.itemRequirementRevisionId;
      }
      const atQuoteItemSet: Set<string> = new Set(atQuoteScopes.map((sc) => sc.projectItemId));
      const currentScopeItemIds: string[] = currentScopes.map((sc) => sc.projectItemId);
      const appendedItemIds: string[] = currentScopes
        .filter((sc) => sc.changeKind === 'added' || !atQuoteItemSet.has(sc.projectItemId))
        .map((sc) => sc.projectItemId);

      const latestVerId: string | null = proposal.latestVersionId;
      const hasNewerVersion: boolean = Boolean(latestVerId && latestVerId !== version.id);
      const hasInternalCorrection: boolean = version.entryRevision > 1;

      columns.push({
        integrityHold: version.integrityHold,
        currentResponse: Boolean(!version.integrityHold && invMeta?.eligible && proposal.status === 'active' && latestVerId === version.id),
        invitationId: proposal.invitationId,
        eventKey: invMeta?.eventKey ?? '',
        roundId: invMeta?.roundId ?? '',
        roundNo: invMeta?.roundNo ?? 1,
        roundTitle: invMeta?.roundTitle ?? '',
        supplierId: invMeta?.supplierId ?? '',
        supplierName: invMeta?.supplierShortName || invMeta?.supplierName || '未知供应商',
        proposalId: proposal.id,
        proposalCode: proposal.proposalCode,
        proposalTitle: proposal.title,
        proposalVersionId: version.id,
        supplierVersionNo: version.supplierVersionNo,
        entryRevision: version.entryRevision,
        triggerType: version.triggerType,
        recordChangeNote: version.recordChangeNote,
        hasInternalCorrection,
        latestAvailableVersionId: latestVerId,
        hasNewerVersion,
        basedOnScopeCorrespondenceId: version.basedOnScopeCorrespondenceId,
        currency: version.currency,
        minorUnit: version.minorUnit,
        taxMode: version.taxMode,
        taxRate: version.taxRate,
        quoteDate: version.quoteDate,
        validUntil: version.validUntil,
        isExpired: version.isExpired,
        deliveryTerms: version.deliveryTerms,
        commercialTerms: version.commercialTerms,
        commercialConditions: version.commercialConditions,
        coverTotalMinor: version.coverTotalMinor,
        computedLinesTotalMinor: version.computedLinesTotalMinor,
        completeness: version.completeness,
        latestTechVerdict: null,
        documentLinks: version.documentLinks,
        lines: version.lines,
        scopeItemIdsAtQuoteTime: atQuoteScopes.map((sc) => sc.projectItemId),
        currentScopeItemIds,
        appendedItemIds,
      });

      columnMetaByVersionId[version.id] = {
        inactive: !!version.integrityHold || !invMeta?.eligible || proposal.status !== 'active' || !latestVerId,
        scopeRevisionByItemId,
        listChanges: changesByVersion.get(version.id),
        quotedInquiryQuantities: Object.fromEntries(atQuoteScopes.map((sc) => [sc.projectItemId, sc.inquiryQuantity])),
        currentInquiryQuantities: Object.fromEntries(currentScopes.map((sc) => [sc.projectItemId, sc.inquiryQuantity])),
        currentScopeRevisions: Object.fromEntries(currentScopes.map((sc) => [sc.projectItemId, sc.itemRequirementRevisionId])),
        currentScopeItemIds,
        appendedItemIds,
        commercialConditions: version.commercialConditions,
        commercialTerms: version.commercialTerms,
      };
    }

    const evaluated = evaluateComparisonMatrix({
      fullProject: dto.scopeMode === 'custom_items' && !validatedCustomItemIds.length,
      scopeMode: dto.scopeMode,
      targetItems: orderedTargetItems,
      allProjectItems,
      columns,
      columnMetaByVersionId,
      selectedLines: validatedSelectedLines,
      comparisonCurrency,
      minorUnit,
      exchangeRates: validatedExchangeRates,
    });

    if (access.canViewPrice) {
      return {
        ...evaluated,
        canWrite: access.canWrite,
        canViewPrice: true,
      };
    }

    const maskCellDisplayText = (
      status: ComparisonEvaluationResponse['targetItems'][number]['cellsByVersionId'][string]['status'],
      specText: string | null | undefined,
      firstLineName: string | undefined,
      fallback: string,
    ): string => {
      if (status === 'not_offered' || status === 'not_quoted_in_scope' || status === 'not_invited') {
        return fallback;
      }
      if (status === 'included_in_line') return '含入主项';
      if (status === 'free_of_charge') return '免费配套';
      if (status === 'priced_bundle') return specText || firstLineName || '整套合报';
      return specText || firstLineName || '已投报';
    };

    return {
      ...evaluated,
      canWrite: false,
      canViewPrice: false,
      columns: evaluated.columns.map((col) => ({
        ...col,
        coverTotalMinor: null,
        computedLinesTotalMinor: null,
        deliveryTerms: null,
        taxMode: 'unknown',
        taxRate: null,
        commercialTerms: undefined,
        commercialConditions: undefined,
      })),
      targetItems: evaluated.targetItems.map((row) => ({
        ...row,
        lowestVersionIds: [],
        cellsByVersionId: Object.fromEntries(
          Object.entries(row.cellsByVersionId).map(([vid, cell]) => {
            const safeLines = cell.lines?.map((ln) => ({
              ...ln,
              unitPriceDecimal: null,
              lineTotalMinor: null,
              groupTotalMinor: undefined,
              displayText: [
                ln.supplierItemName,
                ln.specText,
                ln.quantityRaw ? `${ln.quantityRaw}${ln.unit ?? ''}` : null,
              ]
                .filter(Boolean)
                .join(' · '),
            }));
            return [
              vid,
              {
                ...cell,
                comparableMinor: undefined,
                rankAmountMinor: undefined,
                rank: undefined,
                unitPriceDecimal: null,
                lineTotalMinor: null,
                displayText: maskCellDisplayText(
                  cell.status,
                  cell.specText,
                  safeLines?.[0]?.supplierItemName,
                  cell.displayText,
                ),
                secondaryDisplayTexts: undefined,
                riskFlags: cell.riskFlags?.filter((rf) => rf.code !== 'COMMERCIAL_CONDITION'),
                lines: safeLines,
              },
            ];
          }),
        ),
      })),
      extraRows: evaluated.extraRows.map((er) => ({
        ...er,
        amountMinor: null,
        displayText: [er.supplierItemName, er.supplierSpecText, er.quantityRaw]
          .filter(Boolean)
          .join(' · '),
      })),
      combination: {
        ...evaluated.combination,
        status: 'not_evaluated',
        isCombinationValid: false,
        convertedTotalMinor: null,
        totalsByCurrency: [],
        warnings: [],
      },
    };
  }

  /** 原子冻结保存比价与采购组合快照（请求意图独立哈希，重放严格返回已落库历史快照！） */
  async saveComparisonScenario(
    projectId: string,
    dto: SaveComparisonScenarioRequest,
    actor: RequestActor,
  ): Promise<{ scenarioId: string; replayed: boolean; snapshot: ComparisonEvaluationResponse }> {
    await this.accessGuard.assertProjectAccess(projectId, actor, {
      requireWrite: true,
      requirePrice: true,
    });
    if (!isPlainRecord(dto)) throw new BadRequestException('冻结快照请求体格式不正确');
    const scenarioName: string = unwrapValidation(
      parseRequiredString(dto.name, '比较方案名称不能为空'),
    );
    const scenarioNotes: string | null = unwrapValidation(
      parseOptionalTrimmedString(dto.notes, '方案备注'),
    );
    const idempotencyKey: string | null = unwrapValidation(
      parseOptionalTrimmedString(dto.idempotencyKey, 'idempotencyKey'),
    );

    const validatedExchangeRates = unwrapValidation(
      validateExchangeRatesInput(dto.exchangeRates),
    );
    const snapshot: ComparisonEvaluationResponse = await this.evaluateComparison(
      projectId,
      dto,
      actor,
    );
    // 冻结的展示数据仅保留归档所需事实，剥离实时过程说明。
    snapshot.columns = snapshot.columns.map(({ triggerType: _source, recordChangeNote: _note, ...column }) => column);
    const normalizedCurrency: string = snapshot.combination.comparisonCurrency;
    const normalizedMinorUnit: number = snapshot.combination.minorUnit;

    // P1 修复：幂等哈希仅覆盖用户保存意图（不含易变的时间戳/过期态），避免网络超时重试误报 409！
    const intentHash: string = computePayloadHash({
      projectId,
      name: scenarioName,
      notes: scenarioNotes,
      scopeMode: dto.scopeMode,
      packagePlanId: dto.packagePlanId ?? null,
      packageId: dto.packageId ?? null,
      customItemIds: dto.customItemIds ?? [],
      columns: dto.columns ?? [],
      selectedLines: dto.selectedLines ?? [],
      comparisonCurrency: normalizedCurrency,
      minorUnit: normalizedMinorUnit,
      exchangeRates: validatedExchangeRates,
    });

    const fullPayload = {
      projectId,
      name: scenarioName,
      notes: scenarioNotes,
      scopeMode: dto.scopeMode,
      comparisonCurrency: normalizedCurrency,
      minorUnit: normalizedMinorUnit,
      exchangeRates: validatedExchangeRates,
      calcRuleVersion: snapshot.calcRuleVersion,
      isCombinationValid: snapshot.combination.isCombinationValid,
      frozenSnapshot: snapshot,
      idempotencyKey,
      payloadHash: intentHash,
    };

    try {
      const res = await this.db.execute(
        sql`SELECT v2_cmd_save_comparison_snapshot(${JSON.stringify(fullPayload)}::jsonb) AS result`,
      );
      const firstRow = (res as unknown as Array<{ result: Record<string, unknown> }>)[0];
      const out = firstRow?.result;
      if (!out || !out.scenarioId) {
        throw new InternalServerErrorException('冻结快照保存命令未返回有效回执');
      }
      const scenarioId: string = String(out.scenarioId);
      const replayed: boolean = Boolean(out.replayed);

      // P1 修复：若为重放，从数据库直接读取原冻结快照返回，绝不用新算内存对象冒充历史！
      if (replayed) {
        const persisted = await this.getComparisonScenario(projectId, scenarioId, actor);
        return { scenarioId, replayed: true, snapshot: persisted.frozenSnapshot };
      }
      return { scenarioId, replayed: false, snapshot };
    } catch (err: unknown) {
      mapPgCommandError(err);
    }
  }

  private async decorateScenarios(
    projectId: string,
    rows: Array<typeof comparisonScenarios.$inferSelect>,
    actor: RequestActor,
  ): Promise<ComparisonScenarioDto[]> {
    if (rows.length === 0) return [];

    const propRows = await this.db
      .select({ id: supplierProposals.id, latestVersionId: supplierProposals.latestVersionId })
      .from(supplierProposals)
      .where(eq(supplierProposals.projectId, projectId));
    const latestVerByProp: Map<string, string | null> = new Map(
      propRows.map((p) => [p.id, p.latestVersionId]),
    );

    const verRows = await this.db
      .select({
        id: proposalVersions.id,
        supplierVersionNo: proposalVersions.supplierVersionNo,
        entryRevision: proposalVersions.entryRevision,
      })
      .from(proposalVersions)
      .where(eq(proposalVersions.projectId, projectId));
    const verInfoMap: Map<string, { vNo: number; eRev: number }> = new Map(
      verRows.map((v) => [v.id, { vNo: v.supplierVersionNo, eRev: v.entryRevision }]),
    );

    const curItems: ProjectItemDto[] = await this.itemsService.listProjectItems(projectId, actor);
    const curRevByItem: Map<string, string | null> = new Map(
      curItems.map((i: ProjectItemDto) => [i.id, i.currentRevisionId]),
    );

    return rows.map((r: typeof comparisonScenarios.$inferSelect): ComparisonScenarioDto => {
      const scenarioRates = readExchangeRatesSafely(r.exchangeRatesJson);
      const rawSnap = normalizeLegacyComparisonSnapshot(
        r.frozenSnapshotJson as ComparisonEvaluationResponse,
        { exchangeRates: scenarioRates, fallbackCalcRuleVersion: r.calcRuleVersion },
      );
      const snap: ComparisonEvaluationResponse = {
        ...rawSnap,
        extraRows: rawSnap.extraRows ?? [],
        combination: {
          ...rawSnap.combination,
          status:
            rawSnap.combination.status ??
            (rawSnap.combination.selectedLineIds.length === 0
              ? 'not_evaluated'
              : rawSnap.combination.isCombinationValid
                ? 'valid'
                : 'invalid'),
        },
      };
      const staleReasons: string[] = [];

      for (const col of snap.columns ?? []) {
        const latestId = latestVerByProp.get(col.proposalId);
        if (latestId && latestId !== col.proposalVersionId) {
          const latestMeta = verInfoMap.get(latestId);
          if (latestMeta && latestMeta.vNo === col.supplierVersionNo) {
            staleReasons.push(
              `${col.supplierName} ${formatVersionTag(col)} 存在内部记录修订（${formatRevisionBadge(latestMeta.eRev)}）`,
            );
          } else {
            staleReasons.push(`${col.supplierName}（${col.proposalTitle}）已收到更新正式版本`);
          }
        }
      }

      let changedItemCount: number = 0;
      for (const row of snap.targetItems ?? []) {
        if (row.contextOnly) continue;
        const nowRev = curRevByItem.get(row.projectItemId);
        if (nowRev && row.currentRevisionId && nowRev !== row.currentRevisionId) {
          changedItemCount += 1;
        }
      }
      if (changedItemCount > 0) {
        staleReasons.push(`有 ${changedItemCount} 项需求在保存快照后发生了参数或数量修订`);
      }

      return {
        id: r.id,
        projectId: r.projectId,
        name: r.name,
        notes: r.notes,
        scopeMode: isComparisonScopeMode(r.scopeMode) ? r.scopeMode : 'selected_union',
        comparisonCurrency: r.comparisonCurrency,
        minorUnit: r.minorUnit,
        exchangeRates: scenarioRates,
        calcRuleVersion: r.calcRuleVersion,
        isCombinationValid: snap.combination.isCombinationValid,
        frozenSnapshot: snap,
        hasStaleNotice: staleReasons.length > 0,
        staleReasons,
        createdAt: toIsoString(r.createdAt),
      };
    });
  }

  /** 轻量历史快照列表（单次类型安全 SQL，防止损坏 JSONB 拖垮列表，并同步校验全部标为有效快照，0 次额外查库） */
  async listComparisonScenarios(
    projectId: string,
    actor: RequestActor,
  ): Promise<ComparisonScenarioSummaryDto[]> {
    const res = await this.db.execute(
      sql`SELECT
        CASE
          WHEN perm.not_found THEN jsonb_build_object('notFound', true)
          WHEN perm.forbidden_price THEN jsonb_build_object('access', perm.acc, 'forbiddenPrice', true)
          ELSE jsonb_build_object(
            'access', perm.acc,
            'scenarios', COALESCE((
              SELECT jsonb_agg(
                jsonb_build_object(
                  'id', cs.id,
                  'projectId', cs.project_id,
                  'name', cs.name,
                  'notes', cs.notes,
                  'scopeMode', cs.scope_mode,
                  'comparisonCurrency', cs.comparison_currency,
                  'minorUnit', cs.minor_unit,
                  'exchangeRates', cs.exchange_rates_json,
                  'calcRuleVersion', cs.calc_rule_version,
                  'isCombinationValid', cs.is_combination_valid,
                  'columnCount', CASE
                    WHEN jsonb_typeof(cs.frozen_snapshot_json) = 'object'
                      AND jsonb_typeof(cs.frozen_snapshot_json->'columns') = 'array'
                    THEN jsonb_array_length(cs.frozen_snapshot_json->'columns')
                    ELSE 0
                  END,
                  'columnRefs', COALESCE((
                    SELECT jsonb_agg(
                      jsonb_build_object(
                        'proposalId', c.col->>'proposalId',
                        'proposalVersionId', c.col->>'proposalVersionId',
                        'supplierName', c.col->>'supplierName',
                        'proposalTitle', c.col->>'proposalTitle',
                        'supplierVersionNo', CASE WHEN (c.col->>'supplierVersionNo') ~ '^[0-9]{1,9}$' THEN (c.col->>'supplierVersionNo')::int ELSE NULL END,
                        'entryRevision', CASE WHEN (c.col->>'entryRevision') ~ '^[0-9]{1,9}$' THEN (c.col->>'entryRevision')::int ELSE NULL END
                      )
                    )
                    FROM jsonb_array_elements(
                      CASE
                        WHEN jsonb_typeof(cs.frozen_snapshot_json) = 'object'
                          AND jsonb_typeof(cs.frozen_snapshot_json->'columns') = 'array'
                        THEN cs.frozen_snapshot_json->'columns'
                        ELSE '[]'::jsonb
                      END
                    ) AS c(col)
                    WHERE jsonb_typeof(c.col) = 'object'
                  ), '[]'::jsonb),
                  'itemRefs', COALESCE((
                    SELECT jsonb_agg(
                      jsonb_build_object(
                        'projectItemId', i.it->>'projectItemId',
                        'currentRevisionId', i.it->>'currentRevisionId'
                      )
                    )
                    FROM jsonb_array_elements(
                      CASE
                        WHEN jsonb_typeof(cs.frozen_snapshot_json) = 'object'
                          AND jsonb_typeof(cs.frozen_snapshot_json->'targetItems') = 'array'
                        THEN cs.frozen_snapshot_json->'targetItems'
                        ELSE '[]'::jsonb
                      END
                    ) AS i(it)
                    WHERE jsonb_typeof(i.it) = 'object'
                      AND COALESCE(i.it->>'contextOnly', 'false') <> 'true'
                  ), '[]'::jsonb),
                  'createdAt', cs._created_at
                ) ORDER BY cs._created_at DESC
              )
              FROM comparison_scenarios cs
              WHERE cs.project_id = ${projectId}::uuid
            ), '[]'::jsonb),
            'latestPropVers', COALESCE((
              SELECT jsonb_agg(
                jsonb_build_object(
                  'proposalId', sp.id,
                  'latestVersionId', sp.latest_version_id,
                  'supplierVersionNo', pv.supplier_version_no,
                  'entryRevision', pv.entry_revision
                )
              )
              FROM supplier_proposals sp
              LEFT JOIN proposal_versions pv ON pv.id = sp.latest_version_id
              WHERE sp.project_id = ${projectId}::uuid
            ), '[]'::jsonb),
            'currentItemRevs', COALESCE((
              SELECT jsonb_agg(jsonb_build_object('itemId', id, 'currentRevisionId', current_revision_id))
              FROM project_items
              WHERE project_id = ${projectId}::uuid
            ), '[]'::jsonb)
          )
        END AS result,
        CASE
          WHEN perm.allowed THEN COALESCE((
            SELECT jsonb_agg(jsonb_build_object(
              'id', cs.id,
              'calcRuleVersion', cs.calc_rule_version,
              'frozenSnapshot', cs.frozen_snapshot_json,
              'exchangeRates', cs.exchange_rates_json
            ))
            FROM comparison_scenarios cs
            WHERE cs.project_id = ${projectId}::uuid
              AND cs.is_combination_valid = true
          ), '[]'::jsonb)
          ELSE '[]'::jsonb
        END AS valid_scenarios
      FROM (
        SELECT
          access_ctx.acc,
          (access_ctx.acc IS NULL) AS not_found,
          (access_ctx.acc IS NOT NULL AND NOT COALESCE((access_ctx.acc->>'canViewPrice')::boolean, false)) AS forbidden_price,
          (access_ctx.acc IS NOT NULL AND COALESCE((access_ctx.acc->>'canViewPrice')::boolean, false)) AS allowed
        FROM (
          SELECT v2_resolve_project_access(${projectId}::uuid, ${actor.userId}) AS acc
        ) access_ctx
      ) perm`,
    );
    const firstRow = (
      res as unknown as Array<{
        result: Record<string, unknown>;
        valid_scenarios?: Array<{
          id: string;
          calcRuleVersion?: string | null;
          frozenSnapshot: unknown;
          exchangeRates: unknown;
        }> | null;
      }>
    )[0];
    const bundle = firstRow?.result;
    if (!bundle || bundle.notFound) {
      throw new NotFoundException('项目不存在');
    }
    if (bundle.forbiddenPrice) {
      return [];
    }
    const access = this.accessGuard.assertResolvedAccess(bundle.access as RawResolvedAccess);
    if (!access.canViewPrice) return [];

    const rawScenarios = Array.isArray(bundle.scenarios)
      ? (bundle.scenarios as Array<Record<string, unknown>>)
      : [];
    const rawLatestPropVers = Array.isArray(bundle.latestPropVers)
      ? (bundle.latestPropVers as Array<Record<string, unknown>>)
      : [];
    const rawCurItemRevs = Array.isArray(bundle.currentItemRevs)
      ? (bundle.currentItemRevs as Array<Record<string, unknown>>)
      : [];

    const latestByProp: Map<string, { latestVersionId: string | null; vNo: number; eRev: number }> =
      new Map(
        rawLatestPropVers.map((p) => [
          String(p.proposalId ?? ''),
          {
            latestVersionId: p.latestVersionId ? String(p.latestVersionId) : null,
            vNo: Number(p.supplierVersionNo ?? 1),
            eRev: Number(p.entryRevision ?? 1),
          },
        ]),
      );
    const curRevByItem: Map<string, string | null> = new Map(
      rawCurItemRevs.map((i) => [
        String(i.itemId ?? ''),
        i.currentRevisionId ? String(i.currentRevisionId) : null,
      ]),
    );

    // 统一在单次 SQL 内对所有库中标为有效的快照（含旧版与新版潜在损坏快照）做只读口径与结构复核，
    // 确保列表、详情与项目总览三端有效结论 100% 一致，且 0 次额外 db.select
    const replayedValidById = new Map<string, boolean>();
    const validScenariosToVerify = Array.isArray(firstRow?.valid_scenarios)
      ? firstRow.valid_scenarios
      : [];
    for (const vs of validScenariosToVerify) {
      const sid = String(vs?.id ?? '');
      if (!sid) continue;
      replayedValidById.set(
        sid,
        safeReplayLegacyScenarioValid(
          vs.frozenSnapshot,
          vs.exchangeRates,
          typeof vs.calcRuleVersion === 'string' ? vs.calcRuleVersion : null,
        ),
      );
    }

    return rawScenarios.map((r): ComparisonScenarioSummaryDto => {
      const staleReasons: string[] = [];
      const colRefs = Array.isArray(r.columnRefs)
        ? (r.columnRefs as Array<Record<string, unknown>>)
        : [];
      for (const col of colRefs) {
        const propId: string = String(col.proposalId ?? '');
        const verId: string = String(col.proposalVersionId ?? '');
        const latest = latestByProp.get(propId);
        if (latest?.latestVersionId && latest.latestVersionId !== verId) {
          const supName: string = String(col.supplierName ?? '');
          const propTitle: string = String(col.proposalTitle ?? '');
          const colVNo: number = Number(col.supplierVersionNo ?? 1);
          if (latest.vNo === colVNo) {
            staleReasons.push(
              `${supName} ${formatVersionTag(colVNo)} 存在内部记录修订（${formatRevisionBadge(latest.eRev)}）`,
            );
          } else {
            staleReasons.push(`${supName}（${propTitle}）已收到更新正式版本`);
          }
        }
      }

      let changedItemCount: number = 0;
      const itemRefs = Array.isArray(r.itemRefs)
        ? (r.itemRefs as Array<Record<string, unknown>>)
        : [];
      for (const it of itemRefs) {
        const iid: string = String(it.projectItemId ?? '');
        const snapRev: string = String(it.currentRevisionId ?? '');
        const nowRev = curRevByItem.get(iid);
        if (nowRev && snapRev && nowRev !== snapRev) {
          changedItemCount += 1;
        }
      }
      if (changedItemCount > 0) {
        staleReasons.push(`有 ${changedItemCount} 项需求在保存快照后发生了参数或数量修订`);
      }

      const modeStr: string = String(r.scopeMode ?? 'selected_union');
      const scenarioId: string = String(r.id ?? '');
      return {
        id: scenarioId,
        projectId: String(r.projectId ?? projectId),
        name: String(r.name ?? ''),
        notes: r.notes ? String(r.notes) : null,
        scopeMode: isComparisonScopeMode(modeStr) ? modeStr : 'selected_union',
        comparisonCurrency: String(r.comparisonCurrency ?? 'CNY'),
        minorUnit: Number(r.minorUnit ?? 2),
        exchangeRates: readExchangeRatesSafely(r.exchangeRates),
        calcRuleVersion: String(r.calcRuleVersion ?? 'v2'),
        isCombinationValid: replayedValidById.has(scenarioId)
          ? replayedValidById.get(scenarioId)!
          : Boolean(r.isCombinationValid),
        columnCount: Number(r.columnCount ?? colRefs.length),
        hasStaleNotice: staleReasons.length > 0,
        staleReasons,
        createdAt: toIsoString(r.createdAt as string | Date | null),
      };
    });
  }

  /** P2 优化：按 project_id + id 直接查询单条冻结快照，不再捞全项目快照列表 */
  async getComparisonScenario(
    projectId: string,
    scenarioId: string,
    actor: RequestActor,
  ): Promise<ComparisonScenarioDto> {
    await this.accessGuard.assertProjectAccess(projectId, actor, { requirePrice: true });
    const rows = await this.db
      .select()
      .from(comparisonScenarios)
      .where(
        and(eq(comparisonScenarios.projectId, projectId), eq(comparisonScenarios.id, scenarioId)),
      );
    if (rows.length === 0) throw new NotFoundException('比价快照不存在');
    const decorated = await this.decorateScenarios(projectId, rows, actor);
    return decorated[0];
  }

  // ==================== Budget Estimates (内部参考估价占位，独立权限隔离) ====================

  async listBudgetEstimates(
    projectId: string,
    actor: RequestActor,
  ): Promise<ItemBudgetEstimateDto[]> {
    const res = await this.db.execute(
      sql`SELECT v2_qry_budget_estimates(${projectId}::uuid, ${actor.userId}) AS result`,
    );
    const firstRow = (res as unknown as Array<{ result: Record<string, unknown> }>)[0];
    const bundle = firstRow?.result;
    if (!bundle || bundle.notFound) {
      throw new NotFoundException('项目不存在');
    }
    const access = this.accessGuard.assertResolvedAccess(bundle.access as RawResolvedAccess);
    if (!access.canViewPrice) return [];
    const rawItems = Array.isArray(bundle.items)
      ? (bundle.items as Array<Record<string, unknown>>)
      : [];
    return rawItems.map((row) => ({
      id: String(row.id ?? ''),
      projectId: String(row.projectId ?? projectId),
      projectItemId: String(row.projectItemId ?? ''),
      estimateMinor: String(row.estimateMinor ?? '0'),
      currency: String(row.currency ?? 'CNY'),
      minorUnit: Number(row.minorUnit ?? 2),
      note: row.note ? String(row.note) : null,
      updatedBy: row.updatedBy ? String(row.updatedBy) : null,
      updatedAt: toIsoString(row.updatedAt as string | Date | null),
    }));
  }

  async upsertBudgetEstimate(
    projectId: string,
    itemId: string,
    dto: UpsertItemBudgetEstimateRequest,
    actor: RequestActor,
  ): Promise<ItemBudgetEstimateDto> {
    await this.accessGuard.assertProjectAccess(projectId, actor, {
      requirePrice: true,
      requireWrite: true,
    });
    if (!isPlainRecord(dto)) {
      throw new BadRequestException('参考估价请求体格式不正确');
    }
    const currencyRaw =
      unwrapValidation(parseOptionalTrimmedString(dto.currency, '币种')) ?? 'CNY';
    const currency = currencyRaw.toUpperCase();
    if (!/^[A-Z]{2,12}$/.test(currency)) {
      throw new BadRequestException('币种格式不正确（示例：CNY、USD）');
    }
    let minorUnit = 2;
    if (dto.minorUnit !== undefined && dto.minorUnit !== null) {
      if (
        typeof dto.minorUnit !== 'number' ||
        !Number.isSafeInteger(dto.minorUnit) ||
        dto.minorUnit < 0 ||
        dto.minorUnit > 4
      ) {
        throw new BadRequestException('币种小数位必须为 0 到 4 的整数');
      }
      minorUnit = dto.minorUnit;
    }
    const decimalText = unwrapValidation(parseRequiredString(dto.estimateDecimal, '参考估价金额'));
    let estimateMinor: bigint;
    try {
      estimateMinor = decimalToMinorBigInt(decimalText, minorUnit);
    } catch {
      throw new BadRequestException('参考估价金额格式不正确，请输入有效数字');
    }
    if (estimateMinor < 0n) {
      throw new BadRequestException('参考估价金额不能为负数');
    }
    const note = unwrapValidation(parseOptionalTrimmedString(dto.note, '估价说明'));
    if (note && note.length > 500) {
      throw new BadRequestException('估价说明不能超过 500 字');
    }

    try {
      const res = await this.db.execute(
        sql`SELECT v2_cmd_upsert_budget_estimate(${JSON.stringify({
          projectId,
          projectItemId: itemId,
          estimateMinor: estimateMinor.toString(),
          currency,
          minorUnit,
          note: note ?? null,
          actorId: actor.userId,
        })}::jsonb) AS result`,
      );
      const row = (res as unknown as Array<{ result: Record<string, unknown> }>)[0]?.result ?? {};
      return {
        id: String(row.id ?? ''),
        projectId: String(row.projectId ?? projectId),
        projectItemId: String(row.projectItemId ?? itemId),
        estimateMinor: String(row.estimateMinor ?? estimateMinor.toString()),
        currency: String(row.currency ?? currency),
        minorUnit: Number(row.minorUnit ?? minorUnit),
        note: row.note ? String(row.note) : null,
        updatedBy: row.updatedBy ? String(row.updatedBy) : actor.userId,
        updatedAt: toIsoString(row.updatedAt as string | Date | null),
      };
    } catch (err) {
      return mapPgCommandError(err);
    }
  }

  async deleteBudgetEstimate(
    projectId: string,
    itemId: string,
    actor: RequestActor,
  ): Promise<{ deleted: boolean }> {
    await this.accessGuard.assertProjectAccess(projectId, actor, {
      requirePrice: true,
      requireWrite: true,
    });
    try {
      const res = await this.db.execute(
        sql`SELECT v2_cmd_delete_budget_estimate(${JSON.stringify({
          projectId,
          projectItemId: itemId,
        })}::jsonb) AS result`,
      );
      const row = (res as unknown as Array<{ result: Record<string, unknown> }>)[0]?.result ?? {};
      return { deleted: Boolean(row.deleted) };
    } catch (err) {
      return mapPgCommandError(err);
    }
  }
}
