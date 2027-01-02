import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { DRIZZLE_DATABASE, type PostgresJsDatabase } from '@lark-apaas/fullstack-nestjs-core';
import { sql } from 'drizzle-orm';
import type { RequestActor } from '@server/common/utils/actor.util';
import { mapPgCommandError, toIsoString } from '@server/common/utils/actor.util';
import { computePayloadHash } from '@server/domain';
import { AccessGuardService } from './access-guard.service';

export const NON_PRICE_COMMAND_TYPES = new Set<string>([
  'confirm_scope_change',
  'create_rfq_and_invite',
  'open_next_round',
  'create_internal_clarification',
  'requirement_sheet',
  'notice',
]);

export interface OperationPreviewReceipt {
  previewToken: string;
  operationType: string;
  actorId: string;
  payloadHash: string;
  createdAt: string;
  expiresAt: string;
  summary: Record<string, unknown>;
}

export type PreviewVerifyOutcome =
  | {
      status: 'ready';
      previewToken: string;
      payloadHash: string;
      expiresAt: string;
      summary: Record<string, unknown>;
    }
  | {
      status: 'already_committed';
      previewToken: string;
      committedAt: string;
      committedIdempotencyKey: string;
      committedResult: Record<string, unknown> | null;
    };

export interface OperationStatusItem {
  commandType: string;
  idempotencyKey: string;
  status: 'committed' | 'preview_pending' | 'preview_expired';
  payloadHash: string;
  createdAt: string;
  updatedAt: string;
  operationType: string | null;
  expiresAt: string | null;
  committedAt: string | null;
  committedIdempotencyKey: string | null;
  summary: Record<string, unknown> | null;
}

@Injectable()
export class OperationReceiptsService {
  constructor(
    @Inject(DRIZZLE_DATABASE) private readonly db: PostgresJsDatabase,
    private readonly accessGuard: AccessGuardService,
  ) {}

  async createPreview(params: {
    projectId: string;
    operationType: string;
    actor: RequestActor;
    canonicalPayload: unknown;
    summary: Record<string, unknown>;
    requirePrice?: boolean;
    ttlSeconds?: number;
  }): Promise<OperationPreviewReceipt> {
    await this.accessGuard.assertProjectAccess(params.projectId, params.actor, {
      requireWrite: true,
      requirePrice: params.requirePrice ?? true,
    });
    const previewToken = `prv_${randomUUID()}`;
    const payloadHash = computePayloadHash(params.canonicalPayload);
    try {
      const rows = await this.db.execute(
        sql`SELECT v2_cmd_create_operation_preview(${JSON.stringify({
          projectId: params.projectId,
          previewToken,
          operationType: params.operationType,
          actorId: params.actor.userId,
          payloadHash,
          summary: params.summary,
          ttlSeconds: params.ttlSeconds ?? 14400,
        })}::jsonb) AS result`,
      );
      const out = (rows as unknown as Array<{ result: Record<string, unknown> }>)[0]?.result;
      if (!out) throw new BadRequestException('未能创建服务端预演确认凭证');
      return {
        previewToken: String(out.previewToken ?? previewToken),
        operationType: String(out.operationType ?? params.operationType),
        actorId: String(out.actorId ?? params.actor.userId),
        payloadHash: String(out.payloadHash ?? payloadHash),
        createdAt: toIsoString(out.createdAt as string | Date | null),
        expiresAt: toIsoString(out.expiresAt as string | Date | null),
        summary:
          out.summary && typeof out.summary === 'object' && !Array.isArray(out.summary)
            ? (out.summary as Record<string, unknown>)
            : {},
      };
    } catch (err: unknown) {
      mapPgCommandError(err);
    }
  }

  async verifyPreviewForCommit(params: {
    projectId: string;
    previewToken: string;
    operationType: string;
    actor: RequestActor;
    canonicalPayload: unknown;
    commitIdempotencyKey: string;
    requirePrice?: boolean;
  }): Promise<PreviewVerifyOutcome> {
    await this.accessGuard.assertProjectAccess(params.projectId, params.actor, {
      requireWrite: true,
      requirePrice: params.requirePrice ?? true,
    });
    const payloadHash = computePayloadHash(params.canonicalPayload);
    try {
      const rows = await this.db.execute(
        sql`SELECT v2_cmd_verify_operation_preview(${JSON.stringify({
          projectId: params.projectId,
          previewToken: params.previewToken.trim(),
          operationType: params.operationType,
          actorId: params.actor.userId,
          payloadHash,
          commitIdempotencyKey: params.commitIdempotencyKey.trim(),
        })}::jsonb) AS result`,
      );
      const out = (rows as unknown as Array<{ result: Record<string, unknown> }>)[0]?.result;
      if (!out) throw new ConflictException('无法核验预演确认凭证');
      if (out.status === 'already_committed') {
        return {
          status: 'already_committed',
          previewToken: String(out.previewToken ?? params.previewToken),
          committedAt: toIsoString(out.committedAt as string | Date | null),
          committedIdempotencyKey: String(
            out.committedIdempotencyKey ?? params.commitIdempotencyKey,
          ),
          committedResult:
            out.committedResult &&
            typeof out.committedResult === 'object' &&
            !Array.isArray(out.committedResult)
              ? (out.committedResult as Record<string, unknown>)
              : null,
        };
      }
      return {
        status: 'ready',
        previewToken: String(out.previewToken ?? params.previewToken),
        payloadHash: String(out.payloadHash ?? payloadHash),
        expiresAt: toIsoString(out.expiresAt as string | Date | null),
        summary:
          out.summary && typeof out.summary === 'object' && !Array.isArray(out.summary)
            ? (out.summary as Record<string, unknown>)
            : {},
      };
    } catch (err: unknown) {
      mapPgCommandError(err);
    }
  }

  async markPreviewCommitted(params: {
    projectId: string;
    previewToken: string;
    commitIdempotencyKey: string;
    committedResult: Record<string, unknown>;
  }): Promise<void> {
    await this.db.execute(
      sql`SELECT v2_cmd_mark_operation_preview_committed(${JSON.stringify({
        projectId: params.projectId,
        previewToken: params.previewToken.trim(),
        commitIdempotencyKey: params.commitIdempotencyKey.trim(),
        committedResult: params.committedResult,
      })}::jsonb)`,
    );
  }

  async queryOperationStatus(params: {
    projectId: string;
    actor: RequestActor;
    commandType?: string;
    idempotencyKey?: string;
    previewToken?: string;
    limit?: number;
  }): Promise<{
    found: boolean;
    items: OperationStatusItem[];
  }> {
    const access = await this.accessGuard.assertProjectAccess(params.projectId, params.actor);
    const effectiveCommandType = params.previewToken
      ? 'operation_preview'
      : params.commandType?.trim() || undefined;
    const effectiveKey = params.previewToken?.trim() || params.idempotencyKey?.trim() || undefined;

    if (
      !access.canViewPrice &&
      effectiveCommandType &&
      !NON_PRICE_COMMAND_TYPES.has(effectiveCommandType)
    ) {
      throw new ForbiddenException('当前账号无报价查看权限，不能查询含价操作回执');
    }

    const lim = Math.min(Math.max(params.limit ?? 20, 1), 50);
    const rows = (await this.db.execute(sql`
      SELECT command_type, idempotency_key, payload_hash, response_json, _created_at, _updated_at
      FROM command_receipts
      WHERE project_id = ${params.projectId}::uuid
        AND (
          (${effectiveCommandType ?? null}::text IS NULL AND ${effectiveKey ?? null}::text IS NULL)
          OR (
            (${effectiveCommandType ?? null}::text IS NULL OR command_type = ${effectiveCommandType ?? null}::text
              OR (${effectiveCommandType ?? null}::text = 'quote_verified' AND command_type IN ('publish_proposal_version', 'operation_preview')))
            AND (
              ${effectiveKey ?? null}::text IS NULL
              OR idempotency_key = ${effectiveKey ?? null}::text
              OR response_json->>'committedIdempotencyKey' = ${effectiveKey ?? null}::text
              OR response_json->>'registrationKey' = ${effectiveKey ?? null}::text
            )
          )
        )
      ORDER BY _created_at DESC
      LIMIT ${lim}
    `)) as unknown as Array<{
      command_type: string;
      idempotency_key: string;
      payload_hash: string;
      response_json: Record<string, unknown> | null;
      _created_at: Date | string;
      _updated_at: Date | string;
    }>;

    // 补查不写 command_receipts 的真实业务表（correspondence / proposal_versions / item_requirement_revisions / documents），
    // 彻底消除把已落库来件或修订误报为“尚未落库”的断线重查漏洞
    if (!params.previewToken && effectiveKey) {
      const bizRows = (await this.db.execute(sql`
        SELECT 'correspondence'::text AS command_type,
               c.idempotency_key::text AS idempotency_key,
               ''::text AS payload_hash,
               jsonb_build_object('correspondenceId', c.id, 'eventType', c.event_type, 'direction', c.direction) AS response_json,
               c._created_at, c._updated_at
        FROM correspondence c
        WHERE c.project_id = ${params.projectId}::uuid AND c.idempotency_key = ${effectiveKey}
        UNION ALL
        SELECT 'publish_proposal_version'::text AS command_type,
               v.idempotency_key::text AS idempotency_key,
               ''::text AS payload_hash,
               jsonb_build_object('versionId', v.id, 'supplierVersionNo', v.supplier_version_no, 'entryRevision', v.entry_revision) AS response_json,
               v._created_at, v._updated_at
        FROM proposal_versions v
        WHERE v.project_id = ${params.projectId}::uuid AND v.idempotency_key = ${effectiveKey}
        UNION ALL
        SELECT 'item_save_revision'::text AS command_type,
               r.idempotency_key::text AS idempotency_key,
               ''::text AS payload_hash,
               jsonb_build_object('revisionId', r.id, 'projectItemId', r.project_item_id, 'revisionNo', r.revision_no) AS response_json,
               r._created_at, r._updated_at
        FROM item_requirement_revisions r
        WHERE r.project_id = ${params.projectId}::uuid AND r.idempotency_key = ${effectiveKey}
        UNION ALL
        SELECT 'document_upload'::text AS command_type,
               d.upload_request_id::text AS idempotency_key,
               COALESCE(d.content_sha256, '')::text AS payload_hash,
               jsonb_build_object('documentId', d.id, 'fileName', d.file_name, 'containsPrice', d.contains_price, 'supplierId', d.supplier_id) AS response_json,
               d._created_at, d._updated_at
        FROM documents d
        WHERE d.project_id = ${params.projectId}::uuid AND d.upload_request_id = ${effectiveKey}
        LIMIT ${lim}
      `)) as unknown as typeof rows;
      const seenKeys = new Set(rows.map((r) => `${r.command_type}:${r.idempotency_key}`));
      for (const br of bizRows) {
        if (
          effectiveCommandType &&
          effectiveCommandType !== 'quote_verified' &&
          br.command_type !== effectiveCommandType
        ) {
          continue;
        }
        if (br.command_type === 'document_upload' && !access.canViewPrice) {
          const containsPrice = Boolean(br.response_json?.containsPrice);
          const hasSupplier = Boolean(br.response_json?.supplierId);
          if (containsPrice || hasSupplier) continue;
        }
        const k = `${br.command_type}:${br.idempotency_key}`;
        if (!seenKeys.has(k)) {
          seenKeys.add(k);
          rows.push(br);
        }
      }
    }

    const visibleRows = rows.filter((r) => {
      const nonPriceBiz =
        NON_PRICE_COMMAND_TYPES.has(r.command_type) ||
        r.command_type === 'item_save_revision' ||
        r.command_type === 'document_upload' ||
        r.command_type === 'correspondence';
      if (!access.canViewPrice && !nonPriceBiz) {
        return false;
      }
      if (r.command_type === 'operation_preview') {
        const resp =
          r.response_json && typeof r.response_json === 'object' && !Array.isArray(r.response_json)
            ? r.response_json
            : null;
        const previewActor = typeof resp?.actorId === 'string' ? resp.actorId : '';
        return access.role === 'owner' || previewActor === params.actor.userId;
      }
      return true;
    });

    const nowMs = Date.now();
    const items: OperationStatusItem[] = visibleRows.map((r) => {
      const resp =
        r.response_json && typeof r.response_json === 'object' && !Array.isArray(r.response_json)
          ? r.response_json
          : null;
      if (r.command_type === 'operation_preview') {
        const committedAt =
          typeof resp?.committedAt === 'string' && resp.committedAt.trim()
            ? resp.committedAt
            : null;
        const expiresAt =
          typeof resp?.expiresAt === 'string' && resp.expiresAt.trim() ? resp.expiresAt : null;
        const isExpired =
          !committedAt && expiresAt !== null && Number.isFinite(Date.parse(expiresAt))
            ? Date.parse(expiresAt) < nowMs
            : false;
        return {
          commandType: r.command_type,
          idempotencyKey: r.idempotency_key,
          status: committedAt ? 'committed' : isExpired ? 'preview_expired' : 'preview_pending',
          payloadHash: r.payload_hash,
          createdAt: toIsoString(r._created_at),
          updatedAt: toIsoString(r._updated_at),
          operationType: typeof resp?.operationType === 'string' ? resp.operationType : null,
          expiresAt,
          committedAt,
          committedIdempotencyKey:
            typeof resp?.committedIdempotencyKey === 'string'
              ? resp.committedIdempotencyKey
              : null,
          summary:
            resp?.summary && typeof resp.summary === 'object' && !Array.isArray(resp.summary)
              ? (resp.summary as Record<string, unknown>)
              : null,
        };
      }
      // 普通业务回执仅透出结构化关键字段，避免将整包大 JSON 串直出或泄露无关内部字段
      const structuredSummary: Record<string, unknown> | null = resp
        ? Object.fromEntries(
            Object.entries(resp).filter(([k]) =>
              [
                'ok',
                'versionId',
                'supplierVersionNo',
                'entryRevision',
                'lineCount',
                'awardIds',
                'correspondenceId',
                'clarificationIds',
                'issueTasks',
                'saved',
                'affected',
                'originalKey',
              ].includes(k),
            ),
          )
        : null;
      return {
        commandType: r.command_type,
        idempotencyKey: r.idempotency_key,
        status: 'committed',
        payloadHash: r.payload_hash,
        createdAt: toIsoString(r._created_at),
        updatedAt: toIsoString(r._updated_at),
        operationType: r.command_type,
        expiresAt: null,
        committedAt: toIsoString(r._created_at),
        committedIdempotencyKey: r.idempotency_key,
        summary: structuredSummary && Object.keys(structuredSummary).length > 0 ? structuredSummary : null,
      };
    });

    if (params.previewToken && items.length === 0) {
      const existsForAnotherActor = rows.some((r) => r.command_type === 'operation_preview');
      if (existsForAnotherActor) {
        throw new ForbiddenException('预演确认凭证仅限原预演操作人或项目负责人查询');
      }
      throw new NotFoundException('未找到对应预演确认凭证');
    }

    return {
      found: items.length > 0,
      items,
    };
  }
}
