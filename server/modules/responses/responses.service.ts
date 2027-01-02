import { attachEvidence, originalRegister, verifyManual, verifyOriginal } from '@server/domain/quote-integrity';
import { versionEvidence,type ProofRow } from './quote-evidence';
import {
  assertNoSplittableUnallocatedGroups,
  checkReceipt,
  projectReceiptLineRequirements,
} from '@server/domain/receipt';
import {
  compileSimpleVerifiedQuote,
  type CompiledQuoteResult,
  type PreviewPreviousVersionContext,
  type QuoteCompilerScopeItem,
} from '@server/domain/quote-compiler';
import type { OriginalRegister } from '@shared/review';
import { parseSpecs } from '@server/domain/item-specs';
import { supplierFields } from '@shared/supplier-requirements';
import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  InternalServerErrorException,
  NotFoundException,
} from '@nestjs/common';
import { DRIZZLE_DATABASE, type PostgresJsDatabase } from '@lark-apaas/fullstack-nestjs-core';
import { sql } from 'drizzle-orm';
import type { RequestActor } from '@server/common/utils/actor.util';
import { isDateExpired, mapPgCommandError, toIsoString } from '@server/common/utils/actor.util';
import { unwrapValidation } from '@server/common/utils/dto.util';
import {
  computePayloadHash,
  deriveCompletenessFromPurposes,
  isPlainRecord,
  multiplyDecimalToMinor,
  parseMinorBigInt,
  parseOptionalTrimmedString,
  parseOptionalUuid,
  parseQuantityInput,
  parseRequiredUuid,
  readCommercialConditionsSafely,
  validatePublishProposalBodyStructure,
  validateSaveProposalDraftInput,
} from '@server/domain';
import {
  isBundleBreakableMode,
  isCoverageRole,
  isDeviationLevel,
  isFeeBindingMode,
  isProposalStatus,
  isProposalTriggerType,
  normalizeDecimalText,
  isQuotePricingRole,
  isQuoteResponseType,
  isRecordChangeReason,
  isTaxMode,
  type CommercialConditionRule,
  type CommercialTerms,
  type CreateProposalRequest,
  type DocumentPurpose,
  type ProposalVersionDto,
  type QuoteDocumentOrigin,
  type PublishProposalVersionRequest,
  type QuoteLineDto,
  type QuoteLineItemCoverageDto,
  type SaveProposalDraftRequest,
  type SupplierProposalDto,
} from '@shared/api.interface';
import {
  AccessGuardService,
  type RawResolvedAccess,
} from '@server/modules/documents-auth/access-guard.service';
import { parseDocumentPurposes } from '@server/domain/document-purposes';

function readSupplierRequirements(raw: unknown) {
  const data = raw as { conditions?: string; specs?: unknown };
  return { conditions: String(data.conditions ?? ''), specs: parseSpecs(data.specs) };
}

/** 纯函数：将 v2_qry_proposals_bundle 返回的 JSONB 装配为标准 SupplierProposalDto[]（供报价/工作区/比价共用） */
export const hydrateProposalsFromBundle = (
  bundle: Record<string, unknown>,
  canViewPrice: boolean,
  evidence?:ProofRow["evidence"],
): SupplierProposalDto[] => {
  const propRows = Array.isArray(bundle.proposals)
    ? (bundle.proposals as Array<Record<string, unknown>>)
    : [];
  if (propRows.length === 0) return [];

  const verRows = Array.isArray(bundle.versions)
    ? (bundle.versions as Array<Record<string, unknown>>)
    : [];
  const lineRows = Array.isArray(bundle.lines)
    ? (bundle.lines as Array<Record<string, unknown>>)
    : [];
  const qliRows = Array.isArray(bundle.lineItems)
    ? (bundle.lineItems as Array<Record<string, unknown>>)
    : [];
  const docLinkRows = Array.isArray(bundle.docLinks)
    ? (bundle.docLinks as Array<Record<string, unknown>>)
    : [];

  const qliByLine: Map<string, QuoteLineItemCoverageDto[]> = new Map();
  for (const qli of qliRows) {
    const lineId: string = String(qli.quoteLineId ?? '');
    if (!lineId) continue;
    const roleStr: string = String(qli.coverageRole ?? 'supply_primary');
    const list: QuoteLineItemCoverageDto[] = qliByLine.get(lineId) ?? [];
    list.push({
      id: String(qli.id ?? ''),
      quoteLineId: lineId,
      projectItemId: String(qli.projectItemId ?? ''),
      itemCode: qli.itemCode ? String(qli.itemCode) : undefined,
      coverageRole: isCoverageRole(roleStr) ? roleStr : 'supply_primary',
      offeredQtyRaw:
        qli.offeredQtyRaw !== null && qli.offeredQtyRaw !== undefined
          ? normalizeDecimalText(String(qli.offeredQtyRaw))
          : normalizeDecimalText(qli.offeredQtyNum !== null && qli.offeredQtyNum !== undefined ? String(qli.offeredQtyNum) : null),
      offeredQtyNum: normalizeDecimalText(
        qli.offeredQtyNum !== null && qli.offeredQtyNum !== undefined ? String(qli.offeredQtyNum) : null,
      ),
      offeredUnit: qli.offeredUnit !== null && qli.offeredUnit !== undefined ? String(qli.offeredUnit) : null,
    });
    qliByLine.set(lineId, list);
  }

  const linesByVer: Map<string, QuoteLineDto[]> = new Map();
  for (const ln of lineRows) {
    const verId: string = String(ln.proposalVersionId ?? '');
    const id: string = String(ln.id ?? '');
    if (!verId || !id) continue;
    const supMinor: string | null =
      canViewPrice && ln.supplierLineTotalMinor !== null && ln.supplierLineTotalMinor !== undefined
        ? String(ln.supplierLineTotalMinor)
        : null;
    const compMinor: string | null =
      canViewPrice && ln.computedLineTotalMinor !== null && ln.computedLineTotalMinor !== undefined
        ? String(ln.computedLineTotalMinor)
        : null;
    const rtStr: string = String(ln.responseType ?? 'offered');
    const prStr: string = String(ln.pricingRole ?? 'single_item');
    const brStr: string = String(ln.bundleBreakable ?? 'unknown');
    const dlStr: string = String(ln.deviationLevel ?? 'normal');
    const fbStr: string = String(ln.feeBindingMode ?? 'independent');
    const list: QuoteLineDto[] = linesByVer.get(verId) ?? [];
    list.push({
      id,
      proposalVersionId: verId,
      lineNo: Number(ln.lineNo ?? 0),
      responseType: isQuoteResponseType(rtStr) ? rtStr : 'offered',
      pricingRole: isQuotePricingRole(prStr) ? prStr : 'single_item',
      bundleBreakable: isBundleBreakableMode(brStr) ? brStr : 'unknown',
      includedInQuoteLineId: ln.includedInQuoteLineId ? String(ln.includedInQuoteLineId) : null,
      supplierItemName: String(ln.supplierItemName ?? ''),
      supplierSpecText: ln.supplierSpecText !== null && ln.supplierSpecText !== undefined ? String(ln.supplierSpecText) : null,
      quantityRaw:
        ln.quantityRaw !== null && ln.quantityRaw !== undefined
          ? normalizeDecimalText(String(ln.quantityRaw))
          : normalizeDecimalText(ln.quantityNum !== null && ln.quantityNum !== undefined ? String(ln.quantityNum) : null),
      quantityNum: normalizeDecimalText(
        ln.quantityNum !== null && ln.quantityNum !== undefined ? String(ln.quantityNum) : null,
      ),
      unit: ln.unit !== null && ln.unit !== undefined ? String(ln.unit) : null,
      unitPriceDecimal:
        canViewPrice && ln.unitPriceDecimal !== null && ln.unitPriceDecimal !== undefined
          ? normalizeDecimalText(String(ln.unitPriceDecimal))
          : null,
      supplierLineTotalMinor: supMinor,
      computedLineTotalMinor: compMinor,
      hasLineCalcDiff: Boolean(supMinor !== null && compMinor !== null && supMinor !== compMinor),
      sourceDocumentId: ln.sourceDocumentId ? String(ln.sourceDocumentId) : null,
      sourcePageRef: ln.sourcePageRef !== null && ln.sourcePageRef !== undefined ? String(ln.sourcePageRef) : null,
      supplierRequirements: canViewPrice && ln.supplierRequirements
        ? readSupplierRequirements(ln.supplierRequirements) : null,
      techNote: ln.techNote !== null && ln.techNote !== undefined ? String(ln.techNote) : null,
      deviationNote: ln.deviationNote !== null && ln.deviationNote !== undefined ? String(ln.deviationNote) : null,
      conditionNote: ln.conditionNote !== null && ln.conditionNote !== undefined ? String(ln.conditionNote) : null,
      deviationLevel: isDeviationLevel(dlStr) ? dlStr : 'normal',
      confirmedUnit: ln.confirmedUnit ? String(ln.confirmedUnit) : undefined,
      recordedLevel: isDeviationLevel(String(ln.recordedLevel)) ? ln.recordedLevel as QuoteLineDto['deviationLevel'] : undefined,
      feeBindingMode: isFeeBindingMode(fbStr) ? fbStr : 'independent',
      requiredWithQuoteLineId: ln.requiredWithQuoteLineId ? String(ln.requiredWithQuoteLineId) : null,
      itemLinks: qliByLine.get(id) ?? [],
    });
    linesByVer.set(verId, list);
  }

  // 完整度基于真实已挂载原件用途计算（不因无看价权把“已收含价报价书”误报成“缺件”），但对外返回列表严格按看价权过滤含价文件！
  const allPurposesByVer: Map<string, DocumentPurpose[][]> = new Map();
  const visibleDocsByVer: Map<
    string,
    Array<{ documentId: string; fileName: string; purposes: DocumentPurpose[] }>
  > = new Map();
  for (const dl of docLinkRows) {
    const verId: string = String(dl.proposalVersionId ?? '');
    if (!verId) continue;
    const purposes: DocumentPurpose[] = parseDocumentPurposes(dl.purposes);
    const pList = allPurposesByVer.get(verId) ?? [];
    pList.push(purposes);
    allPurposesByVer.set(verId, pList);

    const containsPrice: boolean = Boolean(dl.containsPrice);
    if (!canViewPrice && (containsPrice || purposes.includes('quote') || !dl.documentId)) continue;
    const vList = visibleDocsByVer.get(verId) ?? [];
    vList.push({
      documentId: String(dl.documentId ?? ''),
      fileName: String(dl.fileName ?? '原件'),
      purposes,
    });
    visibleDocsByVer.set(verId, vList);
  }

  const versByProp: Map<string, ProposalVersionDto[]> = new Map();
  for (const v of verRows) {
    const verId: string = String(v.id ?? '');
    const propId: string = String(v.proposalId ?? '');
    if (!verId || !propId) continue;
    const vLines: QuoteLineDto[] = linesByVer.get(verId) ?? [];
    const vDocs = visibleDocsByVer.get(verId) ?? [];
    const completeness = deriveCompletenessFromPurposes(allPurposesByVer.get(verId) ?? []);

    let linesSum: bigint = 0n;
    let hasAnyPricedLine: boolean = false;
    for (const ln of vLines) {
      if (
        ln.responseType === 'offered' &&
        ln.pricingRole !== 'info_breakdown' &&
        ln.pricingRole !== 'included_in_line' &&
        ln.supplierLineTotalMinor !== null
      ) {
        linesSum += BigInt(ln.supplierLineTotalMinor);
        hasAnyPricedLine = true;
      }
    }

    const coverMinorStr: string | null =
      canViewPrice && v.coverTotalMinor !== null && v.coverTotalMinor !== undefined
        ? String(v.coverTotalMinor)
        : null;
    const computedLinesStr: string | null =
      canViewPrice && hasAnyPricedLine ? linesSum.toString() : null;
    const rcrStr: string = String(v.recordChangeReason ?? 'initial_entry');
    const trigStr: string = String(v.triggerType ?? 'initial_quote');
    const taxStr: string = String(v.taxMode ?? 'unknown');
    const validUntil: string | null =
      v.validUntil !== null && v.validUntil !== undefined ? String(v.validUntil) : null;

    const list: ProposalVersionDto[] = versByProp.get(propId) ?? [];
    list.push({
      id: verId,
      projectId: String(v.projectId ?? ''),
      invitationId: String(v.invitationId ?? ''),
      proposalId: propId,
      supplierVersionNo: Number(v.supplierVersionNo ?? 1),
      entryRevision: Number(v.entryRevision ?? 1),
      recordChangeReason: isRecordChangeReason(rcrStr) ? rcrStr : 'initial_entry',
      recordChangeNote:
        canViewPrice && v.recordChangeNote !== null && v.recordChangeNote !== undefined
          ? String(v.recordChangeNote)
          : null,
      supplierDocNo:
        canViewPrice && v.supplierDocNo !== null && v.supplierDocNo !== undefined ? String(v.supplierDocNo) : null,
      triggerType:
        canViewPrice && isProposalTriggerType(trigStr) ? trigStr : 'initial_quote',
      basedOnScopeCorrespondenceId: v.basedOnScopeCorrespondenceId
        ? String(v.basedOnScopeCorrespondenceId)
        : null,
      requestId: canViewPrice && v.requestId ? String(v.requestId) : null,
      previousVersionId: canViewPrice && v.previousVersionId ? String(v.previousVersionId) : null,
      snapshotFields:
        canViewPrice && Array.isArray(evidence?.[verId]?.snapshotFields)
          ? evidence[verId].snapshotFields
          : undefined,
      documentOrigins: canViewPrice ? evidence?.[verId]?.documentOrigins ?? undefined : undefined,
      primaryCorrespondenceId:
        canViewPrice && v.primaryCorrespondenceId
          ? String(v.primaryCorrespondenceId)
          : null,
      quoteDate: v.quoteDate !== null && v.quoteDate !== undefined ? String(v.quoteDate) : null,
      validUntil,
      isExpired: isDateExpired(validUntil),
      deliveryTerms:
        canViewPrice && v.deliveryTerms !== null && v.deliveryTerms !== undefined ? String(v.deliveryTerms) : null,
      currency: String(v.currency ?? 'CNY'),
      minorUnit: Number(v.minorUnit ?? 2),
      coverTotalMinor: coverMinorStr,
      computedLinesTotalMinor: computedLinesStr,
      hasCoverDiff: Boolean(
        coverMinorStr !== null && computedLinesStr !== null && coverMinorStr !== computedLinesStr,
      ),
      taxMode: isTaxMode(taxStr) ? taxStr : 'unknown',
      taxRate:
        canViewPrice && v.taxRate !== null && v.taxRate !== undefined
          ? normalizeDecimalText(String(v.taxRate))
          : null,
      commercialTerms: canViewPrice ? (v.commercialTermsJson as CommercialTerms) ?? {} : {},
      commercialConditions: canViewPrice
        ? readCommercialConditionsSafely(v.commercialConditionsJson)
        : [],
      notes: canViewPrice && v.notes !== null && v.notes !== undefined ? String(v.notes) : null,
      completeness,
      documentLinks: vDocs,
      lines: vLines,
      integrityHold: attachEvidence(vLines, evidence?.[verId]),
      createdAt: toIsoString(v.createdAt as string | Date | null),
    });
    versByProp.set(propId, list);
  }

  return propRows.map((p: Record<string, unknown>): SupplierProposalDto => {
    const id: string = String(p.id ?? '');
    const stStr: string = String(p.status ?? 'active');
    return {
      id,
      projectId: String(p.projectId ?? ''),
      invitationId: String(p.invitationId ?? ''),
      proposalCode: String(p.proposalCode ?? ''),
      title: String(p.title ?? '报价方案'),
      description: p.description !== null && p.description !== undefined ? String(p.description) : null,
      supersedesProposalId: p.supersedesProposalId ? String(p.supersedesProposalId) : null,
      latestVersionId: p.latestVersionId ? String(p.latestVersionId) : null,
      hasDraft: Boolean(p.hasDraft),
      draftPayload: canViewPrice
        ? ((p.draftPayload as PublishProposalVersionRequest | null) ?? null)
        : null,
      status: isProposalStatus(stStr) ? stStr : 'active',
      lockVersion: Number(p.lockVersion ?? 1),
      versions: versByProp.get(id) ?? [],
      createdAt: toIsoString(p.createdAt as string | Date | null),
    };
  });
};

@Injectable()
export class ResponsesService {
  constructor(
    @Inject(DRIZZLE_DATABASE) private readonly db: PostgresJsDatabase,
    private readonly accessGuard: AccessGuardService,
  ) {}

  async listProposalsByProject(
    projectId: string,
    actor: RequestActor,
    invitationId?: string,
  ): Promise<SupplierProposalDto[]> {
    const res = await this.db.execute(
      sql`SELECT ${versionEvidence(projectId, actor.userId, invitationId)} AS evidence, v2_qry_proposals_bundle(${projectId}::uuid, ${actor.userId}, ${invitationId ?? null}::uuid, NULL::uuid[]) AS result`,
    );
    const firstRow = (res as unknown as Array<{ result: Record<string, unknown> }>)[0];
    const bundle = firstRow?.result;
    if (!bundle || bundle.notFound) {
      throw new NotFoundException('项目不存在');
    }
    const access = this.accessGuard.assertResolvedAccess(bundle.access as RawResolvedAccess);
    return hydrateProposalsFromBundle(bundle, access.canViewPrice,(firstRow as ProofRow).evidence);
  }

  /** 只读解析唯一活跃报价方案（绝不静默建方案）：0 个或 >1 个活跃方案时明确拦截 */
  async resolveActiveProposal(
    projectId: string,
    invitationId: string,
    actor: RequestActor,
  ): Promise<SupplierProposalDto> {
    await this.accessGuard.assertProjectAccess(projectId, actor, { requireWrite: true, requirePrice: true });
    const existing = await this.listProposalsByProject(projectId, actor, invitationId);
    const active = existing.filter((p) => p.status === 'active');
    if (active.length === 1) {
      return active[0];
    }
    if (active.length === 0) {
      throw new ConflictException(
        '该询价邀请尚无报价方案，首报请先调用 proposal_create 建立 S1 主报价方案',
      );
    }
    const list = active.map((p) => `${p.proposalCode}(${p.id})`).join('、');
    throw new ConflictException(
      `该邀请存在多个并行活跃报价方案（${list}），请显式传入 proposalId 指定目标方案`,
    );
  }

  /** 无方案时自动创建 S1 主报价方案；仅 1 个活跃方案直接复用；多个活跃方案时明确拦截避免串方案覆盖 */
  async resolveOrCreateDefaultProposal(
    projectId: string,
    invitationId: string,
    actor: RequestActor,
  ): Promise<SupplierProposalDto> {
    await this.accessGuard.assertProjectAccess(projectId, actor, { requireWrite: true, requirePrice: true });
    const existing = await this.listProposalsByProject(projectId, actor, invitationId);
    const active = existing.filter((p) => p.status === 'active');
    if (active.length === 1) {
      return active[0];
    }
    if (active.length > 1) {
      const list = active.map((p) => `${p.proposalCode}(${p.id})`).join('、');
      throw new ConflictException(
        `该邀请存在多个并行活跃报价方案（${list}），请显式传入 proposalId 指定目标方案`,
      );
    }
    return this.createProposal(
      projectId,
      {
        invitationId,
        proposalCode: 'S1',
        title: '主报价方案',
      },
      actor,
    );
  }

  /** 原子创建报价方案 + 标记替代旧方案（行锁序列化编号分配，绝不并发撞号或留双活跃方案） */
  async createProposal(
    projectId: string,
    dto: CreateProposalRequest,
    actor: RequestActor,
  ): Promise<SupplierProposalDto> {
    await this.accessGuard.assertProjectAccess(projectId, actor, { requireWrite: true, requirePrice: true });
    if (!isPlainRecord(dto)) throw new BadRequestException('创建报价方案请求体格式不正确');
    const invitationId: string = unwrapValidation(parseRequiredUuid(dto.invitationId, 'invitationId'));
    const proposalCode: string = unwrapValidation(
      parseOptionalTrimmedString(dto.proposalCode, '方案编码'),
    ) ?? '';
    const title: string = unwrapValidation(parseOptionalTrimmedString(dto.title, '方案标题')) ?? '';
    const description: string | null = unwrapValidation(
      parseOptionalTrimmedString(dto.description, '方案说明'),
    );
    const supersedesProposalId: string | null = unwrapValidation(
      parseOptionalUuid(dto.supersedesProposalId, 'supersedesProposalId'),
    );

    const payload = {
      projectId,
      invitationId,
      proposalCode,
      title,
      description,
      supersedesProposalId,
    };

    try {
      const res = await this.db.execute(
        sql`SELECT v2_cmd_create_proposal(${JSON.stringify(payload)}::jsonb) AS result`,
      );
      const firstRow = (res as unknown as Array<{ result: Record<string, unknown> }>)[0];
      const out = firstRow?.result;
      if (!out || !out.id) {
        throw new InternalServerErrorException('创建报价方案命令未返回有效回执');
      }
      return {
        id: String(out.id),
        projectId: String(out.projectId ?? projectId),
        invitationId: String(out.invitationId ?? dto.invitationId),
        proposalCode: String(out.proposalCode ?? ''),
        title: String(out.title ?? ''),
        description: out.description ? String(out.description) : null,
        supersedesProposalId: out.supersedesProposalId ? String(out.supersedesProposalId) : null,
        latestVersionId: null,
        hasDraft: false,
        draftPayload: null,
        status: 'active',
        lockVersion: Number(out.lockVersion ?? 1),
        versions: [],
        createdAt: toIsoString(out.createdAt as string | Date | null),
      };
    } catch (err: unknown) {
      mapPgCommandError(err);
    }
  }

  /** 安全删除 0 版本、0 草稿、无引用的空报价方案 */
  async deleteEmptyProposal(
    projectId: string,
    proposalId: string,
    actor: RequestActor,
  ): Promise<{ deleted: true; projectId: string; proposalId: string; proposalCode: string; title: string }> {
    await this.accessGuard.assertProjectAccess(projectId, actor, { requireWrite: true, requirePrice: true });
    const payload = {
      projectId,
      proposalId,
      actorId: actor.userId,
    };
    try {
      const res = await this.db.execute(
        sql`SELECT v2_cmd_delete_empty_proposal(${JSON.stringify(payload)}::jsonb) AS result`,
      );
      const out = (res as unknown as Array<{ result?: Record<string, unknown> }>)[0]?.result;
      if (!out || out.deleted !== true) {
        throw new InternalServerErrorException('删除空报价方案未返回有效回执');
      }
      return {
        deleted: true,
        projectId: String(out.projectId ?? projectId),
        proposalId: String(out.proposalId ?? proposalId),
        proposalCode: String(out.proposalCode ?? ''),
        title: String(out.title ?? ''),
      };
    } catch (err: unknown) {
      mapPgCommandError(err);
    }
  }

  /** 草稿续录（隔离在 supplier_proposals.draft_payload_json，带乐观锁，绝不污染已发布正式版本！） */
  async saveDraft(
    projectId: string,
    proposalId: string,
    dto: SaveProposalDraftRequest,
    actor: RequestActor,
  ): Promise<{ lockVersion: number }> {
    await this.accessGuard.assertProjectAccess(projectId, actor, {
      requireWrite: true,
      requirePrice: true,
    });
    const validated = unwrapValidation(validateSaveProposalDraftInput(dto));

    try {
      const result = await this.db.execute(sql`SELECT v2_cmd_save_quote_draft(
        ${projectId}::uuid, ${proposalId}::uuid, ${validated.expectedLockVersion}::int,
        ${JSON.stringify(validated.draftPayload)}::jsonb) AS lock_version`);
      return { lockVersion: Number(result[0].lock_version) };
    } catch (err: unknown) {
      mapPgCommandError(err);
    }
  }

  /** 原子整版发布（支持新供应商正式版 v1→v2 与 内部记录修订 录入1→录入2，单函数真事务） */
  // One immutable transcription for the same original and proposal, before processing its lines.
  async registerOriginal(projectId:string,proposalId:string,input:unknown,actor:RequestActor){
    await this.accessGuard.assertProjectAccess(projectId,actor,{requireWrite:true,requirePrice:true});
    const original=originalRegister(input);
    const key=proposalId+':'+original.sha256;
    const hash=computePayloadHash(original);
    // P0-A2: 纯插入冲突即跳过，避免触发 command_receipts 不可变触发器与 UPDATE RLS；冲突时只读回查核对原表哈希实现无副作用幂等重放
    const inserted=await this.db.execute(sql`INSERT INTO command_receipts(project_id,command_type,idempotency_key,payload_hash,response_json)
      SELECT s.project_id,'quote_original',${key},${hash},${JSON.stringify({original,actorId:actor.userId})}::jsonb
      FROM supplier_proposals s JOIN rfq_invitations i ON i.id=s.invitation_id
      JOIN documents d ON d.project_id=s.project_id AND d.id=${original.documentId}::uuid
      WHERE s.project_id=${projectId}::uuid AND s.id=${proposalId}::uuid AND d.content_sha256=${original.sha256} AND d.contains_price
        AND (d.supplier_id IS NULL OR d.supplier_id=i.supplier_id)
        AND EXISTS(SELECT FROM document_links l LEFT JOIN correspondence c ON l.correspondence_id=c.id
          WHERE l.document_id=d.id AND (l.proposal_version_id=s.latest_version_id OR
            (c.invitation_id=i.id AND c.direction='inbound' AND c.delivery_status='received'
              AND (c.target_proposal_id IS NULL OR c.target_proposal_id=s.id))))
        AND v2_check_invitation_writable(s.project_id,i.id,s.id)
      ON CONFLICT(project_id,command_type,idempotency_key) DO NOTHING RETURNING id`);
    if(inserted.length) return {registered:true,rows:original.rows.length};
    const existing=(await this.db.execute(sql`SELECT cr.payload_hash
      FROM command_receipts cr
      JOIN supplier_proposals s ON s.project_id=cr.project_id AND s.id=${proposalId}::uuid
      JOIN rfq_invitations i ON i.id=s.invitation_id
      JOIN documents d ON d.project_id=s.project_id AND d.id=${original.documentId}::uuid
      WHERE cr.project_id=${projectId}::uuid AND cr.command_type='quote_original' AND cr.idempotency_key=${key}
        AND d.content_sha256=${original.sha256} AND d.contains_price
        AND (d.supplier_id IS NULL OR d.supplier_id=i.supplier_id)
        AND EXISTS(SELECT FROM document_links l LEFT JOIN correspondence c ON l.correspondence_id=c.id
          WHERE l.document_id=d.id AND (l.proposal_version_id=s.latest_version_id OR
            (c.invitation_id=i.id AND c.direction='inbound' AND c.delivery_status='received'
              AND (c.target_proposal_id IS NULL OR c.target_proposal_id=s.id))))
      LIMIT 1`)) as unknown as Array<{payload_hash:string}>;
    if(existing.length && existing[0].payload_hash===hash){
      return {registered:true,rows:original.rows.length,replayed:true};
    }
    throw new ConflictException('原表与已登记底稿或来件不一致，暂停录入');
  }

  async publishVersion(
    projectId: string,
    proposalId: string,
    dto: PublishProposalVersionRequest,
    actor: RequestActor,
    atomicPreview?: {
      previewToken: string;
      operationType: string;
      payloadHash: string;
      commitIdempotencyKey: string;
    },
  ): Promise<{
    preview?: boolean;
    originalStatus?: 'registered' | 'unregistered';
    documentOrigins?: QuoteDocumentOrigin[];
    issueTasks?: Record<string,string>;
    versionId: string;
    supplierVersionNo: number;
    entryRevision: number;
    lineCount: number;
    replayed: boolean;
  }> {
    await this.accessGuard.assertProjectAccess(projectId, actor, {
      requireWrite: true,
      requirePrice: true,
    });

    const validatedStructure = unwrapValidation(validatePublishProposalBodyStructure(dto));
    if (dto.receipt && typeof dto.previewReceipt !== 'boolean') {
      throw new BadRequestException('请明确指定预演或正式提交');
    }
    if (dto.previewReceipt !== undefined && (!dto.receipt || typeof dto.previewReceipt !== 'boolean')) {
      throw new BadRequestException('预演必须附提炼清单');
    }

    // 在任何业务判断、金额计算与人工核对之前统一规范化整份明细行枚举与引用，彻底消除“先算后 trim”造成的金额清空或规则绕过
    const canonicalLines = dto.lines.map((ln) => {
      const trimmedResponseType = ln.responseType.trim() as typeof ln.responseType;
      const trimmedPricingRole = ln.pricingRole.trim() as typeof ln.pricingRole;
      const trimmedDevLevel = typeof ln.deviationLevel === 'string' ? ln.deviationLevel.trim() : '';
      const trimmedFeeMode = typeof ln.feeBindingMode === 'string' ? ln.feeBindingMode.trim() : '';
      return {
        ...ln,
        id: typeof ln.id === 'string' ? ln.id.trim() || undefined : ln.id,
        responseType: trimmedResponseType,
        pricingRole: trimmedPricingRole,
        deviationLevel: (trimmedDevLevel && isDeviationLevel(trimmedDevLevel)
          ? trimmedDevLevel
          : 'normal') as typeof ln.deviationLevel,
        feeBindingMode: (trimmedFeeMode && isFeeBindingMode(trimmedFeeMode)
          ? trimmedFeeMode
          : 'independent') as typeof ln.feeBindingMode,
        includedInQuoteLineId:
          typeof ln.includedInQuoteLineId === 'string'
            ? ln.includedInQuoteLineId.trim() || null
            : ln.includedInQuoteLineId ?? null,
        requiredWithQuoteLineId:
          typeof ln.requiredWithQuoteLineId === 'string'
            ? ln.requiredWithQuoteLineId.trim() || null
            : ln.requiredWithQuoteLineId ?? null,
        itemLinks: (ln.itemLinks ?? []).map((lk) => ({
          ...lk,
          coverageRole: (typeof lk.coverageRole === 'string'
            ? lk.coverageRole.trim()
            : lk.coverageRole) as typeof lk.coverageRole,
        })),
      };
    });
    const canonicalDto: PublishProposalVersionRequest = {
      ...dto,
      lines: canonicalLines,
      commercialConditions: validatedStructure.commercialConditions,
      documentLinks: validatedStructure.documentLinks.map((d) => ({
        documentId: d.documentId,
        purposes: d.purposes ?? [],
      })),
    };

    const receipt = canonicalDto.receipt ? checkReceipt(canonicalDto) : undefined;
    const original = receipt ? verifyOriginal(canonicalDto) : undefined;
    if (!receipt) verifyManual(canonicalDto);
    if (receipt) {
      canonicalLines.splice(
        0,
        canonicalLines.length,
        ...projectReceiptLineRequirements({ ...canonicalDto, lines: canonicalLines }),
      );
    }
    const minorUnit: number = canonicalDto.minorUnit ?? 2;
    if (minorUnit < 0 || minorUnit > 4) {
      throw new BadRequestException('minorUnit 必须在 0 到 4 之间');
    }

    // 规范化每一行的数量、原精度单价与复算行合价（严格保留 NULL 绝不补 0）
    const normalizedLines = canonicalLines.map((ln) => {
      const structured = ln.supplierRequirements
        ? supplierFields(readSupplierRequirements(ln.supplierRequirements)) : null;
      if (ln.responseType === 'offered' &&
          ['single_item','bundle_total','included_in_line','free_of_charge'].includes(ln.pricingRole)
          && !ln.itemLinks?.length && !(!receipt&&(ln.groupCodes?.length||ln.parentLineNo||ln.partKind==='accessory')) && !receipt?.origins.some(o =>
            o.lineNo===ln.lineNo && (o.kind==='extra'||o.kind==='previous'))) {
        throw new BadRequestException('第 ' + ln.lineNo + ' 行须先关联项目设备');
      }
      const parsedQty = parseQuantityInput(ln.quantityRaw, ln.unit);
      const qtyNum: string | null =
        ln.quantityNum !== undefined ? normalizeDecimalText(ln.quantityNum) : parsedQty.quantityNum;
      const qtyRaw: string | null = parsedQty.quantityRaw ?? normalizeDecimalText(qtyNum);
      const unitVal: string | null = ln.unit !== undefined ? ln.unit : parsedQty.unit;

      let supMinor: string | null = null;
      if (ln.responseType === 'offered' && ln.pricingRole !== 'included_in_line') {
        if (ln.pricingRole === 'free_of_charge') {
          supMinor = '0';
        } else if (ln.supplierLineTotalMinor !== null && ln.supplierLineTotalMinor !== undefined && ln.supplierLineTotalMinor !== '') {
          const parsed: bigint | null = parseMinorBigInt(ln.supplierLineTotalMinor);
          supMinor = parsed !== null ? parsed.toString() : null;
        }
      }

      let computedMinor: string | null = null;
      if (
        ln.responseType === 'offered' &&
        ln.pricingRole !== 'included_in_line' &&
        qtyNum &&
        ln.unitPriceDecimal
      ) {
        const prod: bigint | null = multiplyDecimalToMinor(qtyNum, ln.unitPriceDecimal, minorUnit);
        computedMinor = prod !== null ? prod.toString() : null;
      }

      return {
        id: ln.id ?? null,
        lineNo: ln.lineNo,
        responseType: ln.responseType,
        pricingRole: ln.pricingRole,
        bundleBreakable: ln.bundleBreakable ?? 'unknown',
        includedInQuoteLineId: ln.includedInQuoteLineId ?? null,
        supplierItemName: ln.supplierItemName.trim(),
        supplierSpecText: ln.supplierSpecText ?? null,
        quantityRaw: qtyRaw,
        quantityNum: qtyNum,
        unit: unitVal,
        unitPriceDecimal:
          ln.responseType === 'offered' && ln.pricingRole !== 'included_in_line'
            ? ln.unitPriceDecimal ?? null
            : null,
        supplierLineTotalMinor: supMinor,
        computedLineTotalMinor: computedMinor,
        sourceDocumentId: ln.sourceDocumentId ?? null,
        sourcePageRef: ln.sourcePageRef?.trim() || null,
        ...(structured ? { supplierRequirements: structured.supplierRequirements } : {}),
        techNote: structured ? structured.techNote || null : ln.techNote ?? null,
        deviationNote: ln.deviationNote ?? null,
        conditionNote: (structured ? structured.conditionNote : ln.conditionNote)?.trim() || null,
        deviationLevel: ln.deviationLevel ?? 'normal',
        feeBindingMode: ln.feeBindingMode ?? 'independent',
        requiredWithQuoteLineId: ln.requiredWithQuoteLineId ?? null,
        itemLinks: (ln.itemLinks ?? []).map((lk) => {
          const parsedCovQty = parseQuantityInput(lk.offeredQtyRaw, lk.offeredUnit);
          const offeredNum: string | null =
            lk.offeredQtyNum !== undefined ? normalizeDecimalText(lk.offeredQtyNum) : parsedCovQty.quantityNum;
          return {
            projectItemId: lk.projectItemId,
            coverageRole: lk.coverageRole,
            offeredQtyRaw: parsedCovQty.quantityRaw ?? normalizeDecimalText(offeredNum),
            offeredQtyNum: offeredNum,
            offeredUnit: lk.offeredUnit !== undefined ? lk.offeredUnit : parsedCovQty.unit,
          };
        }),
      };
    });

    const coverMinor: string | null =
      dto.coverTotalMinor !== null && dto.coverTotalMinor !== undefined && dto.coverTotalMinor !== ''
        ? parseMinorBigInt(dto.coverTotalMinor)?.toString() ?? null
        : null;

    const groupCodes = [
      ...new Set(
        (receipt?.origins ?? dto.lines).flatMap((o) => [
          ...(o.accessoryParentCode ? [o.accessoryParentCode] : []),
          ...(o.groupCodes ?? []),
        ]),
      ),
    ];
    const effectiveScope =
      dto.publishMode === 'internal_revision'
        ? sql`(SELECT based_on_scope_correspondence_id FROM proposal_versions
            WHERE project_id=${projectId}::uuid AND proposal_id=${proposalId}::uuid AND id=${validatedStructure.baseVersionId}::uuid)`
        : sql`${validatedStructure.basedOnScopeCorrespondenceId}::uuid`;

    // 隐患 1 根治：无条件按本轮发函快照加载权威发函数量（s.inquiry_quantity 优先，回退 r.quantity_num），
    // 与 equipment-hydration.ts 唯一真源完全一致
    const groupCodeToItemId = new Map<string, string>();
    const scopeQuantityByItemId = new Map<string, string | null>();
    if (groupCodes.length > 0 || Boolean(receipt)) {
      const scopeCodeRows = (await this.db.execute(sql`
        SELECT s.project_item_id,
               COALESCE(NULLIF(TRIM(s.snapshot_item_code), ''), i.item_code) AS frozen_code,
               i.item_code AS current_code,
               s.inquiry_quantity AS inquiry_quantity,
               r.quantity_num AS snapshot_quantity_num,
               r.unit AS snapshot_unit
        FROM scope_items s
        JOIN project_items i ON i.id = s.project_item_id
        LEFT JOIN item_requirement_revisions r ON r.id = s.item_requirement_revision_id
        WHERE s.correspondence_id = ${effectiveScope}
          AND i.project_id = ${projectId}::uuid
      `)) as unknown as Array<{
        project_item_id: string;
        frozen_code: string;
        current_code: string;
        inquiry_quantity: string | null;
        snapshot_quantity_num: string | null;
        snapshot_unit: string | null;
      }>;
      const byFrozen = new Map<string, string>();
      const byCurrent = new Map<string, string>();
      for (const r of scopeCodeRows) {
        const fc = String(r.frozen_code ?? '').trim();
        const cc = String(r.current_code ?? '').trim();
        if (fc && !byFrozen.has(fc)) byFrozen.set(fc, r.project_item_id);
        if (cc && !byCurrent.has(cc)) byCurrent.set(cc, r.project_item_id);
        const rawInq =
          typeof r.inquiry_quantity === 'string'
            ? r.inquiry_quantity
            : r.inquiry_quantity != null
              ? String(r.inquiry_quantity)
              : null;
        const parsedInq = rawInq?.trim()
          ? parseQuantityInput(rawInq, r.snapshot_unit).quantityNum
          : null;
        scopeQuantityByItemId.set(
          r.project_item_id,
          parsedInq ?? r.snapshot_quantity_num ?? null,
        );
      }
      for (const code of groupCodes) {
        const clean = code.trim();
        const resolvedId = byFrozen.get(clean) ?? byCurrent.get(clean);
        if (!resolvedId) {
          throw new BadRequestException('配套或合报编号不在本轮发函清单中，请核对原件');
        }
        groupCodeToItemId.set(clean, resolvedId);
      }
    }
    const resolveGroupItemIds = (codes?: string[], submittedIds?: string[]): string[] | undefined => {
      if (!codes?.length) return undefined;
      const ids: string[] = [];
      const seen = new Set<string>();
      for (const c of codes) {
        const id = groupCodeToItemId.get(c.trim());
        if (!id) {
          throw new BadRequestException('配套或合报编号不在本轮发函清单中，请核对原件');
        }
        if (seen.has(id)) {
          throw new BadRequestException('合报各编号必须对应不同的本轮发函设备，禁止将同一设备重复映射到合报中');
        }
        seen.add(id);
        ids.push(id);
      }
      if (ids.length < 2) {
        throw new BadRequestException('合报必须对应至少两个不同的本轮发函设备');
      }
      if (submittedIds !== undefined) {
        if (
          submittedIds.length !== ids.length ||
          submittedIds.some((sid, idx) => sid.trim() !== ids[idx])
        ) {
          throw new BadRequestException('合报提交的 groupItemIds 与本轮发函冻结设备映射不一致');
        }
      }
      return ids;
    };
    const enrichedReceipt = receipt
      ? {
          ...receipt,
          origins: receipt.origins.map((o) => {
            if (!o.groupCodes?.length) {
              if (o.groupItemIds !== undefined) {
                throw new BadRequestException('非合报原行禁止携带合报设备标识（groupItemIds）');
              }
              return o;
            }
            return { ...o, groupItemIds: resolveGroupItemIds(o.groupCodes, o.groupItemIds) };
          }),
        }
      : undefined;
    if (enrichedReceipt) {
      assertNoSplittableUnallocatedGroups({
        origins: enrichedReceipt.origins,
        lines: normalizedLines.map((ln) => ({
          lineNo: ln.lineNo,
          supplierItemName: ln.supplierItemName,
          quantityNum: ln.quantityNum,
          unitPriceDecimal: ln.unitPriceDecimal,
          supplierLineTotalMinor: ln.supplierLineTotalMinor,
          itemLinks: ln.itemLinks,
        })),
        scopeQuantityByItemId,
        minorUnit,
      });
    }
    for (const ln of canonicalLines) {
      if (!ln.groupCodes?.length && ln.groupItemIds !== undefined && ln.groupItemIds !== null) {
        throw new BadRequestException('非合报报价行禁止携带合报设备标识（groupItemIds）');
      }
    }

    const payloadBody = {
      projectId,
      proposalId,
      expectedLockVersion: validatedStructure.expectedLockVersion,
      // Keep legacy payload hashes byte-compatible. Explicit null means “expect first version”.
      ...(validatedStructure.expectedPreviousVersionId !== undefined
        ? { expectedPreviousVersionId: validatedStructure.expectedPreviousVersionId } : {}),
      ...(validatedStructure.expectedInvitationLockVersion !== undefined
        ? { expectedInvitationLockVersion: validatedStructure.expectedInvitationLockVersion } : {}),
      publishMode: dto.publishMode,
      baseVersionId: validatedStructure.baseVersionId,
      targetSupplierVersionNo: dto.targetSupplierVersionNo ?? null,
      recordChangeReason: dto.recordChangeReason ?? null,
      recordChangeNote: dto.recordChangeNote ?? null,
      supplierDocNo: dto.supplierDocNo ?? null,
      triggerType: dto.triggerType,
      basedOnScopeCorrespondenceId: validatedStructure.basedOnScopeCorrespondenceId,
      requestId: validatedStructure.requestId,
      primaryCorrespondenceId: validatedStructure.primaryCorrespondenceId,
      quoteDate: dto.quoteDate ?? null,
      validUntil: dto.validUntil ?? null,
      deliveryTerms: dto.deliveryTerms ?? null,
      currency: dto.currency ?? 'CNY',
      minorUnit,
      coverTotalMinor: coverMinor,
      taxMode: dto.taxMode ?? 'unknown',
      taxRate: dto.taxRate ?? null,
      commercialTerms: dto.commercialTerms ?? {},
      commercialConditions: validatedStructure.commercialConditions,
      notes: dto.notes ?? null,
      ...(enrichedReceipt ? { receipt: enrichedReceipt, checks: dto.checks } : {}),
      ...(dto.withdrawnItem ? {withdrawnItem:dto.withdrawnItem} : {}),
      originalHash:original?computePayloadHash(original):null,decision:dto.reviewDecision??null,
      manualCheck:dto.manualCheck??null,
      placement: Object.fromEntries(canonicalLines.filter(l=>l.partKind||l.groupCodes?.length).map(l=>[l.lineNo,
        {
          partKind: l.partKind,
          accessoryParentCode: l.accessoryParentCode,
          parentLineNo: l.parentLineNo,
          costMode: l.costMode,
          groupCodes: l.groupCodes,
          ...(l.groupCodes?.length ? { groupItemIds: resolveGroupItemIds(l.groupCodes, l.groupItemIds) } : {}),
        }])),
      lines: normalizedLines,
      documentLinks: validatedStructure.documentLinks,
      answeredClarificationIds: dto.answeredClarificationIds ?? [],
      clearDraft: validatedStructure.clearDraft,
    };

    const payloadHash: string = computePayloadHash(payloadBody);
    const fullPayload = {
      actorId: actor.userId, actorName: actor.userName,
      ...payloadBody,
      idempotencyKey: dto.idempotencyKey ?? null,
      payloadHash,
    };

    try {
      const validated = sql`SELECT CASE WHEN EXISTS (
          SELECT 1 FROM jsonb_array_elements_text(${JSON.stringify(groupCodes)}::jsonb) AS g(code)
          WHERE NOT EXISTS (
            SELECT 1 FROM scope_items s JOIN project_items i ON i.id=s.project_item_id
            WHERE s.correspondence_id=${effectiveScope}
              AND i.project_id=${projectId}::uuid
              AND (COALESCE(NULLIF(TRIM(s.snapshot_item_code), ''), i.item_code)=g.code OR i.item_code=g.code)
          )
        ) THEN '{"invalidCodes":true}'::jsonb`;
      // The previous row must itself reference the now-inactive item in the same sent scope.
      // A missing code in a PDF cannot authorize an arbitrary omission.
      const cut=dto.withdrawnItem;
      const guard = cut ? sql`WHEN NOT EXISTS (
        SELECT 1 FROM project_items i
        JOIN scope_items si ON si.project_item_id=i.id
        JOIN quote_line_items li ON li.project_item_id=i.id
        JOIN quote_lines l ON l.id=li.quote_line_id
        JOIN agreement_reviews a ON a.version_id=l.proposal_version_id
        WHERE i.project_id=${projectId}::uuid AND i.status='inactive' AND i.item_code=${cut.code}
          AND si.correspondence_id=${effectiveScope}
          AND l.proposal_version_id=${dto.baseVersionId}::uuid AND l.id=${cut.baseLineId}::uuid
          AND l.source_document_id=${original?.documentId}::uuid AND l.supplier_line_total_minor=${cut.amountMinor}::bigint
          AND a.sheet->'origins'->(l.id::text)->>'order'=${String(cut.order)}
          AND NOT EXISTS(SELECT 1 FROM quote_line_items other WHERE other.quote_line_id=l.id AND other.project_item_id<>i.id)
          AND NOT EXISTS(SELECT 1 FROM jsonb_array_elements(${JSON.stringify(normalizedLines)}::jsonb) line
            CROSS JOIN LATERAL jsonb_array_elements(line->'itemLinks') lk
            WHERE lk->>'projectItemId'=i.id::text)
        FOR SHARE OF i
      ) THEN '{"invalidWithdrawal":true}'::jsonb` : sql``;
      const proof: Record<string, unknown> = {
        actorId: actor.userId,
        withdrawnItem: cut,
        originalKey: original ? proposalId + ':' + original.sha256 : null,
        checks: dto.checks,
        manualCheck: dto.manualCheck,
        decision: dto.reviewDecision,
        placement: payloadBody.placement,
        ...(atomicPreview && dto.previewReceipt !== true && original
          ? {
              autoRegisterOriginal: {
                original,
                payloadHash: computePayloadHash(original),
              },
            }
          : {}),
      };
      // Miaoda public connections require a top-level SELECT. When atomicPreview is supplied,
      // preview verification, quote publication, and preview consumption execute atomically in one PG function.
      const res = atomicPreview && dto.previewReceipt !== true
        ? await this.db.execute(sql`${validated} ${guard} ELSE v2_cmd_commit_quote_with_preview(
            ${JSON.stringify({
              projectId,
              previewToken: atomicPreview.previewToken.trim(),
              operationType: atomicPreview.operationType,
              actorId: actor.userId,
              payloadHash: atomicPreview.payloadHash,
              commitIdempotencyKey: atomicPreview.commitIdempotencyKey.trim(),
            })}::jsonb,
            ${JSON.stringify(fullPayload)}::jsonb,
            ${JSON.stringify(proof)}::jsonb) END AS result`)
        : await this.db.execute(sql`${validated} ${guard} ELSE v2_cmd_verified_publish(
            ${JSON.stringify(fullPayload)}::jsonb, ${JSON.stringify(proof)}::jsonb,
            ${dto.previewReceipt === true}::boolean) END AS result`);
      const firstRow = (res as unknown as Array<{ result: Record<string, unknown> }>)[0];
      const rawOut = firstRow?.result;
      if (rawOut?.invalidWithdrawal) throw new BadRequestException('停用项与本版原件、已发范围或当前清单不符');
      if (rawOut?.unregistered) throw new BadRequestException('请用完整原表及提炼记录提交，不得转为普通手录');
      if (rawOut?.invalidCodes) throw new BadRequestException("配套或合报编号不在本轮发函清单中，请核对原件");
      const out =
        atomicPreview &&
        dto.previewReceipt !== true &&
        rawOut?.result &&
        typeof rawOut.result === 'object' &&
        !Array.isArray(rawOut.result)
          ? (rawOut.result as Record<string, unknown>)
          : rawOut;
      if (out?.preview === true && dto.previewReceipt) {
        return {
          issueTasks: out.issueTasks as Record<string,string> | undefined,
          preview: true,
          originalStatus: out.originalStatus === 'registered' ? 'registered' : 'unregistered',
          documentOrigins: out.documentOrigins as QuoteDocumentOrigin[] | undefined,
          versionId: '',
          supplierVersionNo: Number(out.supplierVersionNo),
          entryRevision: Number(out.entryRevision),
          lineCount: Number(out.lineCount),
          replayed: false,
        };
      }
      if (!out || !out.versionId) {
        throw new InternalServerErrorException('数据库版本发布命令未返回有效回执');
      }
      return {
        issueTasks: out.issueTasks as Record<string,string> | undefined,
        versionId: String(out.versionId),
        supplierVersionNo: Number(out.supplierVersionNo),
        entryRevision: Number(out.entryRevision),
        lineCount: Number(out.lineCount),
        replayed: Boolean(rawOut?.alreadyCommitted || rawOut?.replayed || out.replayed),
      };
    } catch (err: unknown) {
      if (err instanceof BadRequestException) throw err;
      mapPgCommandError(err);
    }
  }

  /** 只读核验指定报价版本或项目当前报价版本的原件摘要、底稿登记、核验凭据、资料完整度与未清阻断待办 */
  async verifyQuoteVersions(
    projectId: string,
    actor: RequestActor,
    filters?: { invitationId?: string; proposalId?: string; versionId?: string; latestOnly?: boolean },
  ) {
    await this.accessGuard.assertProjectAccess(projectId, actor, { requirePrice: true });
    const proposals = await this.listProposalsByProject(projectId, actor, filters?.invitationId);
    const invRows = (await this.db.execute(sql`
      SELECT i.id AS invitation_id, COALESCE(NULLIF(s.short_name, ''), s.name, '') AS supplier_name
      FROM rfq_invitations i
      LEFT JOIN suppliers s ON s.id = i.supplier_id
      WHERE i.project_id = ${projectId}::uuid
    `)) as unknown as Array<{ invitation_id: string; supplier_name: string }>;
    const supplierByInv = new Map(invRows.map((r) => [r.invitation_id, r.supplier_name]));

    const receiptRows = (await this.db.execute(sql`
      SELECT command_type, idempotency_key, response_json
      FROM command_receipts
      WHERE project_id = ${projectId}::uuid
        AND command_type IN ('quote_original', 'quote_verified')
    `)) as unknown as Array<{
      command_type: string;
      idempotency_key: string;
      response_json: Record<string, unknown> | null;
    }>;
    const verifiedReceiptByVerId = new Map<string, Record<string, unknown>>();
    const originalReceiptByKey = new Map<string, Record<string, unknown>>();
    for (const r of receiptRows) {
      const payloadObj =
        r.response_json && typeof r.response_json === 'object' && !Array.isArray(r.response_json)
          ? r.response_json
          : {};
      if (r.command_type === 'quote_verified') {
        verifiedReceiptByVerId.set(r.idempotency_key, payloadObj);
      } else if (r.command_type === 'quote_original') {
        originalReceiptByKey.set(r.idempotency_key, payloadObj);
      }
    }

    const docRows = (await this.db.execute(sql`
      SELECT dl.proposal_version_id AS version_id, d.id AS document_id, d.file_name, d.contains_price, d.content_sha256, dl.link_purposes_json AS purposes
      FROM document_links dl
      JOIN documents d ON d.id = dl.document_id
      WHERE dl.project_id = ${projectId}::uuid
        AND dl.proposal_version_id IS NOT NULL
    `)) as unknown as Array<{
      version_id: string;
      document_id: string;
      file_name: string;
      contains_price: boolean;
      content_sha256: string | null;
      purposes: unknown;
    }>;
    const docsByVer = new Map<
      string,
      Array<{
        documentId: string;
        fileName: string;
        containsPrice: boolean;
        contentSha256: string | null;
        purposes: string[];
      }>
    >();
    for (const d of docRows) {
      const list = docsByVer.get(d.version_id) ?? [];
      list.push({
        documentId: d.document_id,
        fileName: d.file_name,
        containsPrice: Boolean(d.contains_price),
        contentSha256: d.content_sha256 ?? null,
        purposes: parseDocumentPurposes(d.purposes),
      });
      docsByVer.set(d.version_id, list);
    }

    const openIssueRows = (await this.db.execute(sql`
      SELECT invitation_id::text AS invitation_id,
             COALESCE(review_context->>'versionId', '') AS version_id,
             COALESCE(review_context->>'proposalId', '') AS proposal_id,
             (COALESCE(review_context->>'wholeOffer', 'false') = 'true') AS whole_offer,
             CASE WHEN jsonb_typeof(review_context->'itemIds') = 'array' THEN review_context->'itemIds' ELSE '[]'::jsonb END AS item_ids,
             CASE WHEN jsonb_typeof(review_context->'lineIds') = 'array' THEN review_context->'lineIds' ELSE '[]'::jsonb END AS line_ids,
             COALESCE(review_context->>'lineId', '') AS line_id
      FROM clarifications
      WHERE project_id = ${projectId}::uuid
        AND status NOT IN ('resolved', 'accepted_deviation')
        AND COALESCE(review_context->>'blocking', 'false') = 'true'
        AND review_context->>'listChangeRequote' IS DISTINCT FROM 'true'
    `)) as unknown as Array<{
      invitation_id: string;
      version_id: string;
      proposal_id: string;
      whole_offer: boolean;
      item_ids: unknown;
      line_ids: unknown;
      line_id: string;
    }>;

    type OpenBlocker = {
      invitationId: string;
      versionId: string;
      proposalId: string;
      wholeOffer: boolean;
      itemIds: string[];
      lineIds: string[];
      unscoped: boolean;
    };
    const openBlockers: OpenBlocker[] = openIssueRows.map((r) => {
      const itemIds = Array.isArray(r.item_ids) ? r.item_ids.map((x) => String(x)) : [];
      const lineIds = Array.isArray(r.line_ids) ? r.line_ids.map((x) => String(x)) : [];
      if (r.line_id && !lineIds.includes(r.line_id)) lineIds.push(r.line_id);
      return {
        invitationId: String(r.invitation_id ?? ''),
        versionId: String(r.version_id ?? ''),
        proposalId: String(r.proposal_id ?? ''),
        wholeOffer: Boolean(r.whole_offer),
        itemIds,
        lineIds,
        unscoped: !r.whole_offer && itemIds.length === 0 && lineIds.length === 0,
      };
    });

    const latestOnly = filters?.latestOnly !== false && !filters?.versionId;
    const results: Array<{
      previousVersionId: string | null;
      triggerType: string;
      recordChangeReason: string;
      recordChangeNote: string | null;
      requestId: string | null;
      primaryCorrespondenceId: string | null;
      documentOrigins: QuoteDocumentOrigin[] | null;
      proposalId: string;
      versionId: string;
      invitationId: string;
      supplierName: string;
      proposalCode: string;
      supplierVersionNo: number;
      entryRevision: number;
      isLatest: boolean;
      currency: string;
      minorUnit: number;
      quoteDate: string | null;
      taxMode: string;
      taxRate: string | null;
      deliveryTerms: string | null;
      hasCoverDiff: boolean;
      hasLineCalcDiff: boolean;
      roleCounts: {
        singleItem: number;
        includedInLine: number;
        bundleTotal: number;
        separateFee: number;
        outside: number;
        zeroOrRef: number;
      };
      includedRefsValid: boolean;
      headerWarnings: string[];
      coverTotalMinor: string | null;
      computedLinesTotalMinor: string | null;
      lineCount: number;
      hasQuoteDoc: boolean;
      hasTechAgreementDoc: boolean;
      documents: Array<{
        documentId: string;
        fileName: string;
        containsPrice: boolean;
        contentSha256: string | null;
        purposes: string[];
      }>;
      hasOriginalReceipt: boolean;
      hasVerifiedReceipt: boolean;
      openBlockingIssueCount: number;
      integrityHold: string | null;
      verificationStatus:
        | 'verified'
        | 'verified_missing_tech'
        | 'verified_with_open_issues'
        | 'missing_verified_receipt'
        | 'missing_quote_doc'
        | 'integrity_hold';
    }> = [];

    for (const p of proposals) {
      if (filters?.proposalId && p.id !== filters.proposalId) continue;
      for (const v of p.versions) {
        const isLatest = p.latestVersionId === v.id;
        if (filters?.versionId && v.id !== filters.versionId) continue;
        if (latestOnly && !isLatest) continue;
        const docs = docsByVer.get(v.id) ?? [];
        const hasQuoteDoc = v.completeness.hasQuoteDoc;
        const hasTechAgreementDoc = v.completeness.hasTechAgreementDoc;
        // P1-I: 逐版本严格核对本版 quote_verified 回执绑定的 originalKey 及其原件 ID/SHA-256，绝不按方案 ID 跨版本宽松继承
        const verifiedRec = verifiedReceiptByVerId.get(v.id);
        const hasVerifiedReceipt = Boolean(verifiedRec);
        const boundOriginalKey =
          typeof verifiedRec?.originalKey === 'string' && verifiedRec.originalKey.trim()
            ? verifiedRec.originalKey.trim()
            : null;
        let hasOriginalReceipt = false;
        if (boundOriginalKey) {
          const origRec = originalReceiptByKey.get(boundOriginalKey);
          const origData =
            origRec && typeof origRec.original === 'object' && origRec.original !== null
              ? (origRec.original as Record<string, unknown>)
              : null;
          const origDocId = typeof origData?.documentId === 'string' ? origData.documentId : '';
          const origSha =
            typeof origData?.sha256 === 'string' ? origData.sha256.trim().toLowerCase() : '';
          if (
            origDocId &&
            origSha &&
            boundOriginalKey === `${p.id}:${origSha}` &&
            docs.some(
              (d) =>
                d.documentId === origDocId &&
                d.containsPrice &&
                (d.contentSha256 ?? '').trim().toLowerCase() === origSha,
            )
          ) {
            hasOriginalReceipt = true;
          }
        } else if (hasVerifiedReceipt) {
          // 兼容历史仅人工复核（无 originalKey）且无独立双读原表场景：hasOriginalReceipt 明确保持 false
          hasOriginalReceipt = false;
        }
        // Align with v2_review_level (0060): each version owns its own blockers;
        // latest active version only inherits unscoped invitation-level carried blockers (versionId === '').
        const versionLineIds = new Set(v.lines.map((ln) => ln.id));
        const versionItemIds = new Set(
          v.lines.flatMap((ln) => (ln.itemLinks ?? []).map((il) => il.projectItemId)),
        );
        let openBlockingIssueCount = 0;
        for (const b of openBlockers) {
          if (b.invitationId !== p.invitationId) continue;
          const matchesProposal = b.proposalId === p.id || b.proposalId === '';
          if (!matchesProposal) continue;
          if (b.versionId === v.id) {
            openBlockingIssueCount += 1;
            continue;
          }
          if (!isLatest || b.versionId !== '') continue;
          // Latest version inheriting unscoped invitation-level carried blocker (versionId === '')
          const scopeApplies =
            b.wholeOffer ||
            b.unscoped ||
            b.lineIds.some((lid) => versionLineIds.has(lid)) ||
            b.itemIds.some((iid) => versionItemIds.has(iid));
          if (scopeApplies) openBlockingIssueCount += 1;
        }
        const integrityHold = v.integrityHold ?? null;
        let verificationStatus:
          | 'verified'
          | 'verified_missing_tech'
          | 'verified_with_open_issues'
          | 'missing_verified_receipt'
          | 'missing_quote_doc'
          | 'integrity_hold' = 'verified';
        if (integrityHold) verificationStatus = 'integrity_hold';
        else if (!hasQuoteDoc) verificationStatus = 'missing_quote_doc';
        else if (!hasVerifiedReceipt || (boundOriginalKey && !hasOriginalReceipt)) {
          verificationStatus = 'missing_verified_receipt';
        } else if (!hasTechAgreementDoc) verificationStatus = 'verified_missing_tech';
        else if (openBlockingIssueCount > 0) verificationStatus = 'verified_with_open_issues';

        const lineById = new Map(v.lines.map((ln) => [ln.id, ln]));
        const roleCounts = {
          singleItem: 0,
          includedInLine: 0,
          bundleTotal: 0,
          separateFee: 0,
          outside: 0,
          zeroOrRef: 0,
        };
        let includedRefsValid = true;
        let hasLineCalcDiff = false;
        for (const ln of v.lines) {
          if (ln.hasLineCalcDiff) hasLineCalcDiff = true;
          if (ln.partKind === 'outside') roleCounts.outside += 1;
          else if (ln.pricingRole === 'included_in_line') {
            roleCounts.includedInLine += 1;
            const host = ln.includedInQuoteLineId ? lineById.get(ln.includedInQuoteLineId) : undefined;
            if (
              !host ||
              host.id === ln.id ||
              host.responseType !== 'offered' ||
              !['single_item', 'bundle_total', 'free_of_charge'].includes(host.pricingRole)
            ) {
              includedRefsValid = false;
            }
          } else if (ln.pricingRole === 'bundle_total') roleCounts.bundleTotal += 1;
          else if (ln.pricingRole === 'separate_fee') {
            roleCounts.separateFee += 1;
            if (ln.feeBindingMode === 'mandatory' && ln.requiredWithQuoteLineId) {
              const host = lineById.get(ln.requiredWithQuoteLineId);
              if (!host || host.responseType !== 'offered') includedRefsValid = false;
            }
          } else if (ln.responseType === 'tech_only' || ln.pricingRole === 'info_breakdown') {
            roleCounts.zeroOrRef += 1;
          } else {
            roleCounts.singleItem += 1;
          }
        }
        const headerWarnings: string[] = [];
        if (!v.quoteDate) headerWarnings.push('原件报价落款日期为空（quoteDate=null）');
        if (v.taxMode === 'unknown') headerWarnings.push('含税口径未明确（taxMode=unknown）');
        if ((v.taxMode === 'tax_included' || v.taxMode === 'tax_excluded') && !v.taxRate) {
          headerWarnings.push('已标含税/未税但未填写具体税率');
        }
        if (v.hasCoverDiff) headerWarnings.push('封面总额与明细复算合计存在差额');
        if (hasLineCalcDiff) headerWarnings.push('存在单行数量×单价与原报合价不一致');
        if (!includedRefsValid) headerWarnings.push('存在已含或必配费用指向无效主机行');

        results.push({
          previousVersionId: v.previousVersionId ?? null,
          triggerType: v.triggerType,
          recordChangeReason: v.recordChangeReason,
          recordChangeNote: v.recordChangeNote ?? null,
          requestId: v.requestId ?? null,
          primaryCorrespondenceId: v.primaryCorrespondenceId ?? null,
          documentOrigins: v.documentOrigins ?? null,
          proposalId: p.id,
          versionId: v.id,
          invitationId: p.invitationId,
          supplierName: supplierByInv.get(p.invitationId) ?? '',
          proposalCode: p.proposalCode,
          supplierVersionNo: v.supplierVersionNo,
          entryRevision: v.entryRevision,
          isLatest,
          currency: v.currency,
          minorUnit: v.minorUnit,
          quoteDate: v.quoteDate ?? null,
          taxMode: v.taxMode,
          taxRate: v.taxRate ?? null,
          deliveryTerms: v.deliveryTerms ?? null,
          hasCoverDiff: Boolean(v.hasCoverDiff),
          hasLineCalcDiff,
          roleCounts,
          includedRefsValid,
          headerWarnings,
          coverTotalMinor: v.coverTotalMinor,
          computedLinesTotalMinor: v.computedLinesTotalMinor,
          lineCount: v.lines.length,
          hasQuoteDoc,
          hasTechAgreementDoc,
          documents: docs,
          hasOriginalReceipt,
          hasVerifiedReceipt,
          openBlockingIssueCount,
          integrityHold,
          verificationStatus,
        });
      }
    }
    return results;
  }

  /**
   * MCP 服务端单表直编：从数据库读取实时锁版本、发函范围、原件真值及人工已取消待办，
   * 直接把简明审定事实 `quote` 编译为底层 PublishProposalVersionRequest。
   */
  async compileSimpleQuoteForMcp(
    projectId: string,
    proposalId: string,
    quoteInput: unknown,
    actor: RequestActor,
  ): Promise<{
    compiled: CompiledQuoteResult;
    supplierName: string;
    roundNo: number;
    proposalCode: string;
    documentNames: Map<string, string>;
    previousVersionForPreview: PreviewPreviousVersionContext | null;
  }> {
    await this.accessGuard.assertProjectAccess(projectId, actor, {
      requireWrite: true,
      requirePrice: true,
    });
    const metaRows = (await this.db.execute(sql`
      SELECT sp.id AS proposal_id,
             sp.proposal_code,
             sp.lock_version AS proposal_lock_version,
             sp.latest_version_id,
             i.id AS invitation_id,
             i.supplier_id,
             i.lock_version AS invitation_lock_version,
             i.current_scope_correspondence_id,
             r.round_no,
             COALESCE(NULLIF(TRIM(s.short_name), ''), s.name) AS supplier_name
      FROM supplier_proposals sp
      JOIN rfq_invitations i ON i.id = sp.invitation_id
      JOIN rfq_rounds r ON r.id = i.round_id
      JOIN suppliers s ON s.id = i.supplier_id
      WHERE sp.project_id = ${projectId}::uuid AND sp.id = ${proposalId}::uuid
    `)) as unknown as Array<{
      proposal_id: string;
      proposal_code: string;
      proposal_lock_version: number;
      latest_version_id: string | null;
      invitation_id: string;
      supplier_id: string;
      invitation_lock_version: number;
      current_scope_correspondence_id: string | null;
      round_no: number;
      supplier_name: string;
    }>;
    const meta = metaRows[0];
    if (!meta) throw new NotFoundException('报价方案不存在');
    if (!meta.current_scope_correspondence_id) {
      throw new BadRequestException('当前邀请尚未固化发函范围，无法录入报价');
    }
    const rawObj = isPlainRecord(quoteInput) ? quoteInput : {};
    const primaryCorrId = unwrapValidation(
      parseRequiredUuid(rawObj.primaryCorrespondenceId, 'primaryCorrespondenceId'),
    );
    const corrRows = (await this.db.execute(sql`
      SELECT c.id, c.event_type, c.request_id, c.based_on_scope_id,
             req.event_type AS request_event_type
      FROM correspondence c
      LEFT JOIN correspondence req ON req.id = c.request_id
      WHERE c.project_id = ${projectId}::uuid
        AND c.invitation_id = ${meta.invitation_id}::uuid
        AND c.id = ${primaryCorrId}::uuid
    `)) as unknown as Array<{
      id: string;
      event_type: string;
      request_id: string | null;
      based_on_scope_id: string | null;
      request_event_type: string | null;
    }>;
    const corr = corrRows[0];
    if (!corr) throw new BadRequestException('找不到对应的厂家来件记录');

    const isInternalRevision = rawObj.publishMode === 'internal_revision';
    const baseVerIdForLookup =
      typeof rawObj.baseVersionId === 'string' && /^[0-9a-f-]{36}$/i.test(rawObj.baseVersionId)
        ? rawObj.baseVersionId
        : meta.latest_version_id;
    let baseVerScopeId: string | null = null;
    let baseVerPrimaryCorrId: string | null = null;
    let previousVersionForPreview: PreviewPreviousVersionContext | null = null;
    if (baseVerIdForLookup) {
      const baseVerRows = (await this.db.execute(sql`
        SELECT v.based_on_scope_correspondence_id,
               v.primary_correspondence_id,
               v.supplier_version_no,
               v.delivery_terms,
               v.valid_until,
               v.tax_mode,
               v.tax_rate,
               v.currency,
               v.minor_unit,
               v.cover_total_minor,
               v.commercial_terms_json,
               v.commercial_conditions_json,
               r.response_json->'snapshotFields' AS snapshot_fields_json
        FROM proposal_versions v
        LEFT JOIN command_receipts r
          ON r.project_id = v.project_id
         AND r.command_type = 'quote_verified'
         AND r.idempotency_key = v.id::text
        WHERE v.project_id = ${projectId}::uuid
          AND v.proposal_id = ${proposalId}::uuid
          AND v.id = ${baseVerIdForLookup}::uuid
        LIMIT 1
      `)) as unknown as Array<{
        based_on_scope_correspondence_id: string | null;
        primary_correspondence_id: string | null;
        supplier_version_no: number | null;
        delivery_terms: string | null;
        valid_until: string | null;
        tax_mode: string | null;
        tax_rate: string | null;
        currency: string | null;
        minor_unit: number | null;
        cover_total_minor: string | null;
        commercial_terms_json: unknown;
        commercial_conditions_json: unknown;
        snapshot_fields_json: unknown;
      }>;
      const bRow = baseVerRows[0];
      baseVerScopeId = bRow?.based_on_scope_correspondence_id ?? null;
      baseVerPrimaryCorrId = bRow?.primary_correspondence_id ?? null;
      if (bRow && !isInternalRevision) {
        const taxStr = String(bRow.tax_mode ?? 'unknown');
        previousVersionForPreview = {
          supplierVersionNo: Number(bRow.supplier_version_no ?? 1),
          deliveryTerms: bRow.delivery_terms ?? null,
          validUntil: bRow.valid_until ?? null,
          taxMode: isTaxMode(taxStr) ? taxStr : 'unknown',
          taxRate: bRow.tax_rate != null ? normalizeDecimalText(String(bRow.tax_rate)) : null,
          currency: String(bRow.currency ?? 'CNY'),
          minorUnit: Number(bRow.minor_unit ?? 2),
          coverTotalMinor: bRow.cover_total_minor != null ? String(bRow.cover_total_minor) : null,
          computedLinesTotalMinor: null,
          commercialTerms: isPlainRecord(bRow.commercial_terms_json)
            ? (bRow.commercial_terms_json as CommercialTerms)
            : {},
          commercialConditions: readCommercialConditionsSafely(bRow.commercial_conditions_json),
          snapshotFields: Array.isArray(bRow.snapshot_fields_json)
            ? (bRow.snapshot_fields_json as import('@shared/review').ReviewField[])
            : [],
        };
      }
    }

    // 内部修订/补技术协议严格沿用基准版本的发函范围，避免中途清单变更导致范围快照不匹配；
    // 正式新版读取真实来件与已发范围。
    const basedOnScopeId =
      (isInternalRevision ? baseVerScopeId : null) ??
      corr.based_on_scope_id ??
      meta.current_scope_correspondence_id;

    const scopeRows = (await this.db.execute(sql`
      SELECT s.project_item_id,
             COALESCE(NULLIF(TRIM(s.snapshot_item_code), ''), i.item_code) AS frozen_code,
             i.item_code AS current_code,
             i.item_kind,
             COALESCE(i.item_role, CASE WHEN i.parent_id IS NOT NULL THEN 'accessory' ELSE 'main' END) AS item_role,
             i.status,
             s.item_requirement_revision_id AS sent_revision_id,
             i.current_revision_id,
             s.inquiry_quantity,
             r.quantity_num AS snapshot_quantity_num,
             r.unit AS snapshot_unit
      FROM scope_items s
      JOIN project_items i ON i.id = s.project_item_id
      LEFT JOIN item_requirement_revisions r ON r.id = s.item_requirement_revision_id
      WHERE s.project_id = ${projectId}::uuid AND s.correspondence_id = ${basedOnScopeId}::uuid
    `)) as unknown as Array<{
      project_item_id: string;
      frozen_code: string;
      current_code: string;
      item_kind: string;
      item_role: string;
      status: string;
      sent_revision_id: string;
      current_revision_id: string;
      inquiry_quantity: string | null;
      snapshot_quantity_num: string | null;
      snapshot_unit: string | null;
    }>;
    const scopeItems: QuoteCompilerScopeItem[] = scopeRows.map((r) => ({
      projectItemId: r.project_item_id,
      frozenCode: String(r.frozen_code ?? '').trim(),
      currentCode: String(r.current_code ?? '').trim(),
      itemKind: String(r.item_kind ?? 'demand'),
      itemRole: String(r.item_role ?? 'main'),
      status: String(r.status ?? 'active'),
      sentRevisionId: r.sent_revision_id,
      currentRevisionId: r.current_revision_id,
      inquiryQuantity:
        typeof r.inquiry_quantity === 'string'
          ? r.inquiry_quantity
          : r.inquiry_quantity != null
            ? String(r.inquiry_quantity)
            : null,
      snapshotQuantityNum: r.snapshot_quantity_num ?? null,
      snapshotUnit: r.snapshot_unit ?? null,
    }));

    const docIds = Array.isArray(rawObj.documents)
      ? rawObj.documents
          .map((d) => (isPlainRecord(d) && typeof d.documentId === 'string' ? d.documentId : ''))
          .filter((id) => /^[0-9a-f-]{36}$/i.test(id))
      : [];
    const documentsById = new Map<
      string,
      { id: string; fileName: string; contentSha256: string; pages: number; previewPages: number | null }
    >();
    const documentNames = new Map<string, string>();
    if (docIds.length > 0) {
      const docRows = (await this.db.execute(sql`
        SELECT d.id, d.file_name, d.content_sha256, d.file_ext,
               d.contains_price, d.supplier_id, d.storage_path, d.file_size,
               rp.page_count AS preview_pages
        FROM documents d
        LEFT JOIN review_previews rp ON rp.document_id = d.id AND rp.source_sha256 = d.content_sha256
        WHERE d.project_id = ${projectId}::uuid
          AND d.id = ANY(ARRAY[${sql.join(docIds.map((id) => sql`${id}::uuid`), sql`, `)}])
      `)) as unknown as Array<{
        id: string;
        file_name: string;
        content_sha256: string | null;
        file_ext: string | null;
        contains_price: boolean | null;
        supplier_id: string | null;
        storage_path: string | null;
        file_size: number | string | null;
        preview_pages: number | null;
      }>;
      const foundDocIds = new Set<string>();
      for (const dr of docRows) {
        foundDocIds.add(dr.id);
        if (!dr.storage_path || !String(dr.storage_path).trim() || !dr.file_size || Number(dr.file_size) <= 0) {
          throw new BadRequestException(`原件「${dr.file_name}」尚未完成对象存储落盘，请重新上传`);
        }
        if (dr.contains_price !== true) {
          throw new BadRequestException(`原件「${dr.file_name}」未开启含价保护（containsPrice=true），无法用于报价发布`);
        }
        if (dr.supplier_id && dr.supplier_id !== meta.supplier_id) {
          throw new BadRequestException(`原件「${dr.file_name}」归属供应商与当前询价厂家不匹配`);
        }
        const extLower = (String(dr.file_ext ?? '').trim() || String(dr.file_name ?? '').split('.').pop() || '')
          .replace(/^\./, '')
          .toLowerCase();
        const previewPages = dr.preview_pages != null ? Number(dr.preview_pages) : null;
        if ((extLower === 'doc' || extLower === 'docx') && !(previewPages && previewPages > 0)) {
          throw new BadRequestException(`Word 原件「${dr.file_name}」尚未上传分页 PDF 预览（review_preview）`);
        }
        if (!dr.content_sha256) continue;
        const pages = previewPages && previewPages > 0 ? previewPages : 1;
        documentsById.set(dr.id, {
          id: dr.id,
          fileName: dr.file_name,
          contentSha256: dr.content_sha256,
          pages,
          previewPages,
        });
        documentNames.set(dr.id, dr.file_name);
      }
      for (const requestedId of docIds) {
        if (!foundDocIds.has(requestedId)) {
          throw new BadRequestException(`原件 documentId=${requestedId} 在本项目中不存在或未登记`);
        }
      }
    }

    let previousOriginal: OriginalRegister | null = null;
    if (baseVerIdForLookup) {
      const boundOrigRows = (await this.db.execute(sql`
        SELECT orig.response_json->'original' AS orig
        FROM command_receipts ver
        JOIN command_receipts orig
          ON orig.project_id = ver.project_id
         AND orig.command_type = 'quote_original'
         AND orig.idempotency_key = ver.response_json->>'originalKey'
        WHERE ver.project_id = ${projectId}::uuid
          AND ver.command_type = 'quote_verified'
          AND ver.idempotency_key = ${baseVerIdForLookup}
        LIMIT 1
      `)) as unknown as Array<{ orig: OriginalRegister | null }>;
      previousOriginal = boundOrigRows[0]?.orig ?? null;
      if (!previousOriginal) {
        const origRecRows = (await this.db.execute(sql`
          SELECT cr.response_json->'original' AS orig
          FROM command_receipts cr
          WHERE cr.project_id = ${projectId}::uuid
            AND cr.command_type = 'quote_original'
            AND cr.idempotency_key LIKE ${`${proposalId}:%`}
          ORDER BY cr._created_at DESC
          LIMIT 1
        `)) as unknown as Array<{ orig: OriginalRegister | null }>;
        previousOriginal = origRecRows[0]?.orig ?? null;
      }
    }

    const closedIssueRows = (await this.db.execute(sql`
      SELECT id, status, review_context->>'issueKey' AS issue_key,
             review_context->>'decision' AS decision,
             COALESCE(review_context->>'title', question) AS title
      FROM clarifications
      WHERE project_id = ${projectId}::uuid
        AND invitation_id = ${meta.invitation_id}::uuid
        AND (review_context->>'proposalId' = ${proposalId} OR NULLIF(review_context->>'proposalId', '') IS NULL)
        AND review_context ? 'issueKey'
        AND (status = 'accepted_deviation' OR (status = 'resolved' AND review_context->>'decision' = 'mistake'))
    `)) as unknown as Array<{
      id: string;
      status: string;
      issue_key: string;
      decision: string | null;
      title: string;
    }>;
    const humanClosedIssuesByKey = new Map<
      string,
      { id: string; status: string; decision: string | null; title: string }
    >();
    for (const r of closedIssueRows) {
      if (r.issue_key) {
        humanClosedIssuesByKey.set(r.issue_key, {
          id: r.id,
          status: r.status,
          decision: r.decision,
          title: r.title,
        });
      }
    }

    const compiled = compileSimpleVerifiedQuote(quoteInput, {
      projectId,
      proposalId,
      proposalCode: meta.proposal_code,
      proposalLockVersion: Number(meta.proposal_lock_version),
      latestVersionId: meta.latest_version_id,
      supplierName: meta.supplier_name,
      roundNo: Number(meta.round_no),
      invitationId: meta.invitation_id,
      invitationLockVersion: Number(meta.invitation_lock_version),
      basedOnScopeCorrespondenceId: basedOnScopeId,
      baseVersionPrimaryCorrespondenceId: baseVerPrimaryCorrId,
      correspondence: {
        id: corr.id,
        eventType: corr.event_type,
        requestId: corr.request_id,
        requestEventType: corr.request_event_type,
      },
      scopeItems,
      documentsById,
      previousOriginal,
      humanClosedIssuesByKey,
    });

    return {
      compiled,
      supplierName: meta.supplier_name,
      roundNo: Number(meta.round_no),
      proposalCode: meta.proposal_code,
      documentNames,
      previousVersionForPreview,
    };
  }
}
