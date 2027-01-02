import { createHash } from 'node:crypto';
import { BadRequestException } from '@nestjs/common';
import { z } from 'zod';
import type {
  DocumentPurpose,
  QuotePricingRole,
  QuoteResponseType,
  TaxMode,
} from '@shared/contracts/enums';
import type {
  CommercialConditionRule,
  CommercialTerms,
  PublishProposalVersionRequest,
} from '@shared/contracts/responses';
import type { OriginalRegister, QuoteOrigin, QuoteReceipt, ReceiptIssue, ReviewPin } from '@shared/review';
import { decimalToMinorBigInt, formatMinorToDecimal, tryParseMinorBigInt } from '@shared/money';
import { areTermValuesEquivalent, projectQuoteTerms } from '@shared/quote-terms';
import { parseQuantityInput } from './quantity';

const moneyStr = z.string().regex(/^-?\d{1,22}$/);
const decimalStr = z.string().regex(/^-?\d{1,20}(?:\.\d{1,12})?$/);

const PinSchema = z.object({
  documentId: z.string().uuid(),
  page: z.number().int().positive(),
  x: z.number().optional(),
  y: z.number().optional(),
  clause: z.string().max(200).optional(),
});

const OriginalRowSchema = z.object({
  order: z.number().int().positive(),
  code: z.string().trim().min(1).nullable(),
  documentId: z.string().uuid(),
  location: z.string().trim().min(1).max(500),
  quantity: decimalStr.nullable(),
  unitPrice: decimalStr.nullable(),
  amountMinor: moneyStr.nullable(),
  mathRole: z.enum(['add', 'included', 'subtotal', 'unpriced']).optional(),
});

const OriginalRegisterSchema = z.object({
  documentId: z.string().uuid(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  currency: z.string().regex(/^[A-Z]{3}$/),
  minorUnit: z.number().int().min(0).max(4),
  coverTotalMinor: moneyStr.nullable(),
  totalMinor: moneyStr,
  segments: z
    .array(
      z.object({
        prefix: z.string().trim().min(1),
        count: z.number().int().positive(),
        zeroCount: z.number().int().nonnegative(),
      }),
    )
    .min(1),
  rows: z.array(OriginalRowSchema).min(1).max(10000),
});

const SimpleLineBindingSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('matched'),
    itemCode: z.string().trim().min(1),
    includedInLineNo: z.number().int().positive().optional(),
    breakdownOnly: z.boolean().optional(),
    note: z.string().max(2000).optional(),
  }),
  z.object({
    kind: z.literal('reviewed'),
    itemCode: z.string().trim().min(1),
    basis: z.string().trim().min(1).max(1000),
    distinction: z.string().trim().min(1).max(1000),
    pins: z.array(PinSchema).min(1),
    includedInLineNo: z.number().int().positive().optional(),
    note: z.string().max(2000).optional(),
  }),
  z.object({
    kind: z.literal('allocated'),
    itemCode: z.string().trim().min(1),
    by: z.string().trim().min(1).max(200),
    basis: z.string().trim().min(1).max(1000),
    note: z.string().max(2000).optional(),
  }),
  z.object({
    kind: z.literal('group'),
    groupCodes: z.array(z.string().trim().min(1)).min(2),
    pricing: z.enum(['bundle_total', 'separate_fee']).default('bundle_total'),
    note: z.string().trim().min(1).max(2000),
    keepGroupedReason: z.string().trim().max(1000).optional(),
  }),
  z.object({
    kind: z.literal('child_fee'),
    parentLineNo: z.number().int().positive(),
    partKind: z.enum(['split', 'accessory']),
    costMode: z.enum(['additional', 'optional', 'included']),
    bindingBasis: z.string().trim().min(1).max(1000),
    note: z.string().max(2000).optional(),
  }),
  z.object({
    kind: z.literal('accessory'),
    parentItemCode: z.string().trim().min(1),
    note: z.string().trim().min(1).max(2000),
  }),
  z.object({
    kind: z.literal('outside'),
    note: z.string().trim().min(1).max(2000),
    historical: z.boolean().optional(),
  }),
  z.object({
    kind: z.enum(['zero', 'reference']),
    itemCode: z.string().trim().min(1),
    note: z.string().trim().min(1).max(2000),
  }),
]);

export const SimpleVerifiedQuoteSchema = z.object({
  invitationId: z.string().uuid().optional(),
  primaryCorrespondenceId: z.string().uuid().describe('本次主来件往来 UUID（补技术协议不升版时传新收到的技术协议来件 UUID）'),
  publishMode: z.enum(['new_supplier_version', 'internal_revision']).default('new_supplier_version'),
  recordChangeReason: z.enum(['entry_correction', 'doc_supplement']).optional(),
  baseVersionId: z.string().uuid().optional(),
  recordChangeNote: z.string().trim().max(1000).optional(),
  header: z.object({
    quoteDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().describe('原件落款日期 YYYY-MM-DD，无落款显式传 null'),
    taxMode: z.enum(['tax_included', 'tax_excluded', 'unknown']).describe('含税口径'),
    taxRate: decimalStr.nullable().describe('税率小数如 "0.13"，未注明传 null'),
    currency: z.string().regex(/^[A-Z]{3}$/).default('CNY'),
    minorUnit: z.number().int().min(0).max(4).default(2),
    coverTotalMinor: moneyStr.nullable().describe('原件封面明示总额（分），未印传 null'),
    deliveryTerms: z.string().max(500).nullable().optional(),
    supplierDocNo: z.string().max(200).nullable().optional(),
    commercialTerms: z
      .object({
        freight: z.string().optional(),
        installation: z.string().optional(),
        paymentTerms: z.string().optional(),
        warranty: z.string().optional(),
        remarks: z.string().optional(),
      })
      .optional()
      .describe('表头 6 项商务底牌（含 taxRate/deliveryTerms）；已写明就如实填入此处，严禁在 fields 重复抄写'),
    commercialConditions: z.array(z.record(z.string(), z.unknown())).optional(),
    answeredClarificationIds: z.array(z.string().uuid()).optional(),
    notes: z.string().max(4000).nullable().optional(),
  }),
  documents: z
    .array(
      z.object({
        documentId: z.string().uuid(),
        kind: z.enum(['quote', 'technical', 'combined', 'configuration', 'other']),
        purposes: z.array(z.string().trim().min(1)).min(1),
        pages: z.number().int().positive().optional(),
      }),
    )
    .min(1),
  original: z.union([
    OriginalRegisterSchema,
    z.object({ carryFromPreviousVersion: z.literal(true) }),
  ]),
  lines: z
    .array(
      z.object({
        lineNo: z.number().int().positive(),
        fromOrder: z.number().int().positive().describe('对应原表 original.rows 中的 order 行序'),
        supplierItemName: z.string().trim().min(1).max(300),
        supplierSpecText: z.string().trim().max(1000).nullable().optional(),
        quantityRaw: z.string().trim().max(120).nullable().optional(),
        quantityNum: decimalStr.nullable().optional(),
        unit: z.string().trim().max(60).nullable().optional(),
        unitPriceDecimal: decimalStr.nullable().optional(),
        supplierLineTotalMinor: moneyStr.nullable().optional(),
        binding: SimpleLineBindingSchema,
      }),
    )
    .min(1),
  fields: z
    .array(
      z.object({
        id: z.string().trim().min(1).max(120),
        lineNo: z.number().int().min(0),
        group: z.enum(['line', 'params', 'aux', 'supply']),
        label: z.string().trim().min(1).max(120),
        value: z.string().trim().min(1).max(2000),
        pins: z.array(PinSchema).min(1),
        quoteSection: z.enum(['commercial', 'technical']).optional(),
        itemCode: z.string().trim().min(1).max(120).optional(),
      }),
    )
    .default([])
    .describe('仅提单机核心规格、材质、品牌档次与值钱配套含不含边界，严禁重复抄写表头商务项或逐行凑数'),
  issues: z
    .array(
      z.object({
        issueKey: z.string().trim().min(1).max(160),
        kind: z.enum(['deviation', 'clarify', 'internal']),
        scopeKind: z.enum(['supplier', 'design_institute', 'internal_decision']).optional(),
        title: z.string().trim().min(1).max(300),
        requirement: z.string().trim().min(1).max(2000).describe('必填：应该是什么样（正确要求/基准短句，如“湿区电机防护≥IP54”或“封面与盖章页报价日期应一致”），让查看人一眼明白正确标准'),
        response: z.string().trim().min(1).max(2000).describe('必填：厂家来件实际原文/事实与页码简述（如“协议P3标IP23”或“报价单质保期栏留空”），严禁填“请贵司/请确认”等对外问句'),
        impact: z.string().trim().min(1).max(2000).optional().describe('可选：影响说明短句（不凑废话，不需要时省略留空）'),
        guidance: z.string().trim().max(1000).optional(),
        question: z.string().trim().min(1).max(4000),
        blocking: z.boolean(),
        lineNos: z.array(z.number().int().positive()).default([]),
        itemCodes: z.array(z.string().trim().min(1)).default([]),
        pins: z.array(PinSchema).min(1),
        group: z.enum(['line', 'params', 'aux', 'supply']).optional(),
        fieldId: z.string().trim().min(1).max(120).optional(),
        quoteSection: z.enum(['commercial', 'technical']).optional(),
        wholeOffer: z.boolean().optional(),
        issueType: z.literal('missing_technical_agreement').optional(),
        unitMatch: z.boolean().optional(),
        reopenReason: z.string().trim().max(500).optional(),
      }),
    )
    .default([])
    .describe('仅针对底牌空缺/值钱边界不明、自家前后矛盾或明显写错、硬工况/数量硬伤建待办；已写明条件零待办，常规每家 2～6 条'),
});

export type SimpleVerifiedQuoteInput = z.infer<typeof SimpleVerifiedQuoteSchema>;

export interface QuoteCompilerScopeItem {
  projectItemId: string;
  frozenCode: string;
  currentCode: string;
  itemKind: string;
  itemRole: string;
  status: string;
  sentRevisionId: string;
  currentRevisionId: string;
  inquiryQuantity: string | null;
  snapshotQuantityNum: string | null;
  snapshotUnit: string | null;
}

export interface QuoteCompilerDocMeta {
  id: string;
  fileName: string;
  contentSha256: string;
  pages: number;
  previewPages?: number | null;
}

export interface QuoteCompilerContext {
  projectId: string;
  proposalId: string;
  proposalCode: string;
  proposalLockVersion: number;
  latestVersionId: string | null;
  supplierName: string;
  roundNo: number;
  invitationId: string;
  invitationLockVersion: number;
  basedOnScopeCorrespondenceId: string;
  baseVersionPrimaryCorrespondenceId?: string | null;
  correspondence: {
    id: string;
    eventType: string;
    requestId: string | null;
    requestEventType?: string | null;
  };
  scopeItems: QuoteCompilerScopeItem[];
  documentsById: Map<string, QuoteCompilerDocMeta>;
  previousOriginal: OriginalRegister | null;
  humanClosedIssuesByKey: Map<string, { id: string; status: string; decision: string | null; title: string }>;
  hasManualEditsOnBaseVersion?: boolean;
}

export interface CompiledQuoteResult {
  dto: PublishProposalVersionRequest;
  stats: {
    scopeDemandCount: number;
    coveredDemandCount: number;
    singleItemCount: number;
    includedInLineCount: number;
    allocatedCount: number;
    bundleGroupCount: number;
    separateFeeCount: number;
    outsideLines: Array<{ lineNo: number; name: string; amountMinor: string | null }>;
    zeroOrRefCount: number;
    preservedHumanDismissedKeys: string[];
  };
}

function normCode(s: string | null | undefined): string {
  return (s ?? '').replace(/\s+/g, '').trim();
}

function normUnit(u: string | null | undefined): string {
  return (u ?? '').replace(/\s+/g, '').trim();
}

function resolveAuthoritativeScopeQty(it: QuoteCompilerScopeItem): { qtyNum: string | null; unit: string | null } {
  if (it.inquiryQuantity && it.inquiryQuantity.trim()) {
    const parsed = parseQuantityInput(it.inquiryQuantity, it.snapshotUnit);
    if (parsed.quantityNum) {
      return { qtyNum: parsed.quantityNum, unit: parsed.unit ?? it.snapshotUnit };
    }
  }
  return { qtyNum: it.snapshotQuantityNum, unit: it.snapshotUnit };
}

function deterministicLineUuid(proposalId: string, correspondenceId: string, lineNo: number): string {
  const hex = createHash('sha256')
    .update(`miaoda-quote-line:${proposalId}:${correspondenceId}:${lineNo}`)
    .digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/**
 * 服务端唯一报价直编器：将 AI 提交的简明审定事实编译为底层 PublishProposalVersionRequest，
 * 同时完成发函数量/单位硬核对、非计价机组行拦截、自动 UUID 映射、人工已取消防复活标记与底层 checks 合成。
 */
export function compileSimpleVerifiedQuote(
  rawInput: unknown,
  ctx: QuoteCompilerContext,
): CompiledQuoteResult {
  const parsed = SimpleVerifiedQuoteSchema.safeParse(rawInput);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    throw new BadRequestException(
      `报价审定数据格式有误（${first?.path.join('.') || 'root'}）：${first?.message ?? '请检查字段'}`,
    );
  }
  const input = parsed.data;

  // 1. 解析原表（支持补件沿用前版原表）
  let original: OriginalRegister;
  if ('carryFromPreviousVersion' in input.original) {
    if (!ctx.previousOriginal) {
      throw new BadRequestException('当前方案尚无前版原表底稿，不能使用 carryFromPreviousVersion');
    }
    original = ctx.previousOriginal;
  } else {
    original = {
      documentId: input.original.documentId,
      sha256: input.original.sha256,
      currency: input.original.currency,
      minorUnit: input.original.minorUnit,
      coverTotalMinor: input.original.coverTotalMinor ?? null,
      totalMinor: input.original.totalMinor,
      segments: input.original.segments,
      rows: input.original.rows.map((r) => ({
        order: r.order,
        code: r.code ?? null,
        documentId: r.documentId,
        location: r.location,
        quantity: r.quantity ?? null,
        unitPrice: r.unitPrice ?? null,
        amountMinor: r.amountMinor ?? null,
        ...(r.mathRole ? { mathRole: r.mathRole } : {}),
      })),
    };
  }
  const origRowByOrder = new Map(original.rows.map((r) => [r.order, r]));

  // 2. 索引本轮发函范围设备
  const byCode = new Map<string, QuoteCompilerScopeItem>();
  const demandItems: QuoteCompilerScopeItem[] = [];
  for (const si of ctx.scopeItems) {
    const fc = normCode(si.frozenCode);
    const cc = normCode(si.currentCode);
    if (fc) byCode.set(fc, si);
    if (cc && !byCode.has(cc)) byCode.set(cc, si);
    if (si.itemKind !== 'group') demandItems.push(si);
  }

  const resolveDemandItem = (code: string, contextLabel: string): QuoteCompilerScopeItem => {
    const clean = normCode(code);
    const found = byCode.get(clean);
    if (!found) {
      throw new BadRequestException(`${contextLabel}：编号 ${code} 不在本轮发函清单中`);
    }
    if (found.itemKind === 'group') {
      throw new BadRequestException(
        `${contextLabel}：编号 ${code} 为非计价「机组」标题行，严禁直接绑定报价或配套`,
      );
    }
    return found;
  };

  // 3. 核验原件清单并自动补齐数据库真值 sha256 & pages
  const maxRefPageByDoc = new Map<string, number>();
  const recordPinPage = (docId: string, page: number) => {
    if (!Number.isFinite(page) || page <= 0) return;
    const prev = maxRefPageByDoc.get(docId) ?? 0;
    if (page > prev) maxRefPageByDoc.set(docId, page);
  };
  for (const row of original.rows) {
    const m = row.location.match(/第([\d、,， ]+)页/);
    if (m?.[1]) {
      for (const tok of m[1].split(/[、,， ]+/)) {
        const n = Number(tok);
        if (Number.isInteger(n) && n > 0) recordPinPage(row.documentId, n);
      }
    }
  }
  for (const ln of input.lines) {
    if (ln.binding.kind === 'reviewed') {
      for (const p of ln.binding.pins) recordPinPage(p.documentId, p.page);
    }
  }
  for (const f of input.fields) {
    for (const p of f.pins) recordPinPage(p.documentId, p.page);
  }
  for (const iss of input.issues) {
    for (const p of iss.pins) recordPinPage(p.documentId, p.page);
  }

  const receiptDocs: QuoteReceipt['documents'] = [];
  const docLinks: PublishProposalVersionRequest['documentLinks'] = [];
  for (const d of input.documents) {
    const meta = ctx.documentsById.get(d.documentId);
    if (!meta) {
      throw new BadRequestException(`原件 ${d.documentId} 不存在或未完成受控上传`);
    }
    let resolvedPages: number;
    if (meta.previewPages != null && meta.previewPages > 0) {
      if (d.pages !== undefined && d.pages !== meta.previewPages) {
        throw new BadRequestException(
          `原件 ${meta.fileName} 申报页数（${d.pages}）与系统预览页数（${meta.previewPages}）不一致`,
        );
      }
      resolvedPages = meta.previewPages;
    } else if (d.pages !== undefined) {
      resolvedPages = d.pages;
    } else {
      resolvedPages = Math.max(meta.pages || 1, maxRefPageByDoc.get(meta.id) ?? 1);
    }
    receiptDocs.push({
      id: meta.id,
      sha256: meta.contentSha256,
      pages: resolvedPages,
      kind: d.kind,
    });
    docLinks.push({
      documentId: meta.id,
      purposes: d.purposes as DocumentPurpose[],
    });
  }

  // 4. 预分配行 UUID（供 includedInLineNo / parentLineNo 指向）
  const lineUuidByNo = new Map<number, string>();
  const lineInputByNo = new Map<number, (typeof input.lines)[number]>();
  for (const ln of input.lines) {
    if (lineUuidByNo.has(ln.lineNo)) {
      throw new BadRequestException(`报价行号 lineNo=${ln.lineNo} 重复`);
    }
    lineUuidByNo.set(ln.lineNo, deterministicLineUuid(ctx.proposalId, ctx.correspondence.id, ln.lineNo));
    lineInputByNo.set(ln.lineNo, ln);
  }

  // 5. 编译 lines 与 receipt.origins
  const compiledLines: PublishProposalVersionRequest['lines'] = [];
  const compiledOrigins: QuoteReceipt['origins'] = [];
  const coveredDemandIds = new Set<string>();
  const offeredByItemId = new Map<
    string,
    { qtyScaled: bigint; hasQty: boolean; units: Set<string>; lineNos: number[] }
  >();

  let singleItemCount = 0;
  let includedInLineCount = 0;
  let allocatedCount = 0;
  let bundleGroupCount = 0;
  let separateFeeCount = 0;
  let zeroOrRefCount = 0;
  const outsideLines: Array<{ lineNo: number; name: string; amountMinor: string | null }> = [];

  for (const ln of input.lines) {
    const origRow = origRowByOrder.get(ln.fromOrder);
    if (!origRow) {
      throw new BadRequestException(`第 ${ln.lineNo} 行引用的原表行序 fromOrder=${ln.fromOrder} 不存在`);
    }
    const lineId = lineUuidByNo.get(ln.lineNo)!;
    const b = ln.binding;
    const qtyNum = ln.quantityNum ?? origRow.quantity ?? null;
    const qtyRaw = ln.quantityRaw ?? (qtyNum && ln.unit ? `${qtyNum}${ln.unit}` : qtyNum);

    let responseType: QuoteResponseType = 'offered';
    let pricingRole: QuotePricingRole = 'single_item';
    let includedInQuoteLineId: string | null = null;
    let requiredWithQuoteLineId: string | null = null;
    let feeBindingMode: 'independent' | 'mandatory' | 'optional' = 'independent';
    let itemLinks: PublishProposalVersionRequest['lines'][number]['itemLinks'] = [];
    let groupCodes: string[] | undefined;
    let groupItemIds: string[] | undefined;
    let accessoryParentCode: string | undefined;
    let parentLineNo: number | undefined;
    let partKind: 'split' | 'accessory' | 'outside' | undefined;
    let costMode: 'included' | 'additional' | 'optional' | 'unknown' | undefined;
    let unitPriceDecimal = ln.unitPriceDecimal !== undefined ? ln.unitPriceDecimal : origRow.unitPrice;
    let supplierLineTotalMinor =
      ln.supplierLineTotalMinor !== undefined ? ln.supplierLineTotalMinor : origRow.amountMinor;

    const originBase: QuoteOrigin & { lineNo: number } = {
      lineNo: ln.lineNo,
      order: origRow.order,
      code: origRow.code,
      kind: 'matched',
      originalMinor: origRow.amountMinor,
    };

    if (b.kind === 'matched' || b.kind === 'reviewed' || b.kind === 'allocated') {
      const target = resolveDemandItem(b.itemCode, `第 ${ln.lineNo} 行`);
      if (b.kind === 'matched' || b.kind === 'reviewed') {
        if (b.includedInLineNo) {
          const hostId = lineUuidByNo.get(b.includedInLineNo);
          if (!hostId || b.includedInLineNo === ln.lineNo) {
            throw new BadRequestException(`第 ${ln.lineNo} 行已含承价主机行号 includedInLineNo=${b.includedInLineNo} 无效`);
          }
          pricingRole = 'included_in_line';
          includedInQuoteLineId = hostId;
          unitPriceDecimal = null;
          supplierLineTotalMinor = null;
          includedInLineCount += 1;
          itemLinks = [
            {
              projectItemId: target.projectItemId,
              coverageRole: 'supply_included',
              offeredQtyRaw: qtyRaw,
              offeredQtyNum: qtyNum,
              offeredUnit: ln.unit ?? null,
            },
          ];
          coveredDemandIds.add(target.projectItemId);
        } else if (b.kind === 'matched' && b.breakdownOnly) {
          responseType = 'tech_only';
          pricingRole = 'info_breakdown';
          unitPriceDecimal = null;
          supplierLineTotalMinor = null;
          zeroOrRefCount += 1;
          itemLinks = [
            {
              projectItemId: target.projectItemId,
              coverageRole: 'info_reference',
              offeredQtyRaw: qtyRaw,
              offeredQtyNum: qtyNum,
              offeredUnit: ln.unit ?? null,
            },
          ];
        } else {
          singleItemCount += 1;
          itemLinks = [
            {
              projectItemId: target.projectItemId,
              coverageRole: 'supply_primary',
              offeredQtyRaw: qtyRaw,
              offeredQtyNum: qtyNum,
              offeredUnit: ln.unit ?? null,
            },
          ];
          coveredDemandIds.add(target.projectItemId);
        }
      } else {
        allocatedCount += 1;
        itemLinks = [
          {
            projectItemId: target.projectItemId,
            coverageRole: 'supply_primary',
            offeredQtyRaw: qtyRaw,
            offeredQtyNum: qtyNum,
            offeredUnit: ln.unit ?? null,
          },
        ];
        coveredDemandIds.add(target.projectItemId);
      }

      originBase.kind = b.kind;
      if (b.kind === 'reviewed') {
        originBase.review = {
          code: target.frozenCode || target.currentCode,
          sentRevisionId: target.sentRevisionId,
          currentRevisionId: target.currentRevisionId,
          basis: b.basis,
          distinction: b.distinction,
          pins: b.pins as ReviewPin[],
        };
        originBase.note = b.note?.trim() || `${b.basis}；${b.distinction}`;
      } else if (b.kind === 'allocated') {
        originBase.allocation = {
          code: target.frozenCode || target.currentCode,
          by: b.by,
          basis: b.basis,
        };
        originBase.note = b.note?.trim() || `${b.by}：${b.basis}`;
      } else if (b.note?.trim()) {
        originBase.note = b.note.trim();
      }

      if (pricingRole !== 'info_breakdown') {
        const rec = offeredByItemId.get(target.projectItemId) ?? {
          qtyScaled: 0n,
          hasQty: false,
          units: new Set<string>(),
          lineNos: [],
        };
        if (qtyNum) {
          const sc = decimalToMinorBigInt(qtyNum, 6);
          if (sc != null) {
            rec.qtyScaled += sc;
            rec.hasQty = true;
          }
        }
        if (ln.unit?.trim()) rec.units.add(normUnit(ln.unit));
        rec.lineNos.push(ln.lineNo);
        offeredByItemId.set(target.projectItemId, rec);
      }
    } else if (b.kind === 'group') {
      const resolvedTargets = b.groupCodes.map((c) => resolveDemandItem(c, `第 ${ln.lineNo} 行合报`));
      groupCodes = resolvedTargets.map((t) => t.frozenCode || t.currentCode);
      groupItemIds = resolvedTargets.map((t) => t.projectItemId);
      originBase.kind = 'extra';
      originBase.groupCodes = groupCodes;
      originBase.groupItemIds = groupItemIds;
      originBase.note = b.note;
      if (b.keepGroupedReason) originBase.keepGroupedReason = b.keepGroupedReason;
      if (b.pricing === 'separate_fee') {
        pricingRole = 'separate_fee';
        separateFeeCount += 1;
      } else {
        pricingRole = 'bundle_total';
        bundleGroupCount += 1;
        for (const t of resolvedTargets) coveredDemandIds.add(t.projectItemId);
      }
    } else if (b.kind === 'child_fee') {
      const parentId = lineUuidByNo.get(b.parentLineNo);
      if (!parentId || b.parentLineNo === ln.lineNo) {
        throw new BadRequestException(`第 ${ln.lineNo} 行上级行号 parentLineNo=${b.parentLineNo} 无效`);
      }
      parentLineNo = b.parentLineNo;
      partKind = b.partKind;
      costMode = b.costMode;
      originBase.parentLineNo = parentLineNo;
      originBase.partKind = partKind;
      originBase.costMode = costMode;
      originBase.note = b.note?.trim() || b.bindingBasis;
      if (b.costMode === 'included') {
        originBase.kind = 'reference';
        responseType = 'tech_only';
        pricingRole = 'info_breakdown';
        unitPriceDecimal = null;
        supplierLineTotalMinor = null;
        zeroOrRefCount += 1;
      } else {
        originBase.kind = 'fee';
        pricingRole = 'separate_fee';
        feeBindingMode = b.costMode === 'optional' ? 'optional' : 'mandatory';
        requiredWithQuoteLineId = parentId;
        separateFeeCount += 1;
      }
    } else if (b.kind === 'accessory') {
      const parentItem = resolveDemandItem(b.parentItemCode, `第 ${ln.lineNo} 行独立配套`);
      accessoryParentCode = parentItem.frozenCode || parentItem.currentCode;
      partKind = 'accessory';
      originBase.kind = 'extra';
      originBase.partKind = 'accessory';
      originBase.accessoryParentCode = accessoryParentCode;
      originBase.note = b.note;
      singleItemCount += 1;
    } else if (b.kind === 'outside') {
      partKind = 'outside';
      originBase.kind = b.historical ? 'previous' : 'extra';
      originBase.partKind = 'outside';
      originBase.note = b.note;
      outsideLines.push({
        lineNo: ln.lineNo,
        name: ln.supplierItemName,
        amountMinor: supplierLineTotalMinor ?? null,
      });
    } else {
      const target = resolveDemandItem(b.itemCode, `第 ${ln.lineNo} 行`);
      originBase.kind = b.kind;
      originBase.note = b.note;
      responseType = 'tech_only';
      pricingRole = 'info_breakdown';
      unitPriceDecimal = null;
      supplierLineTotalMinor = null;
      zeroOrRefCount += 1;
      itemLinks = [
        {
          projectItemId: target.projectItemId,
          coverageRole: 'info_reference',
          offeredQtyRaw: qtyRaw,
          offeredQtyNum: qtyNum,
          offeredUnit: ln.unit ?? null,
        },
      ];
    }

    compiledLines.push({
      id: lineId,
      lineNo: ln.lineNo,
      responseType,
      pricingRole,
      bundleBreakable: 'unknown',
      includedInQuoteLineId,
      supplierItemName: ln.supplierItemName,
      supplierSpecText: ln.supplierSpecText ?? null,
      quantityRaw: qtyRaw,
      quantityNum: qtyNum,
      unit: ln.unit ?? null,
      unitPriceDecimal,
      supplierLineTotalMinor,
      sourceDocumentId: origRow.documentId,
      sourcePageRef: origRow.location,
      techNote: null,
      deviationLevel: 'normal',
      deviationNote: null,
      feeBindingMode,
      requiredWithQuoteLineId,
      conditionNote: null,
      itemLinks,
      ...(groupCodes ? { groupCodes, groupItemIds } : {}),
      ...(accessoryParentCode ? { accessoryParentCode } : {}),
      ...(parentLineNo ? { parentLineNo } : {}),
      ...(partKind ? { partKind } : {}),
      ...(costMode ? { costMode } : {}),
    });
    compiledOrigins.push(originBase);
  }

  // 6. 编译 issues（itemCodes → itemIds，requirement 必填正确基准、response 必填原件事实并拦截对外问句，impact 按需省略不造套话，记录人工已取消防复活情况）
  const preservedHumanDismissedKeys: string[] = [];
  const compiledIssues: ReceiptIssue[] = input.issues.map((iss) => {
    const reqText = iss.requirement.trim();
    const respText = iss.response.trim();
    if (
      respText === iss.question.trim() ||
      /^(?:请贵司|请书面|请确认|请提供|请补充|请明确|请核实)/.test(respText)
    ) {
      throw new BadRequestException(
        `待办 ${iss.issueKey} 的 response（厂家来件情况）只能填写原件事实简述，严禁填入对外提问话术`,
      );
    }
    const guidanceText = iss.guidance?.trim() ?? '';
    if (guidanceText && /请贵司/.test(guidanceText)) {
      throw new BadRequestException(
        `待办 ${iss.issueKey} 的 guidance 为内部处置建议，请用第三人称表述，勿写“请贵司”`,
      );
    }
    const itemIds = iss.itemCodes.map((c) => resolveDemandItem(c, `待办 ${iss.issueKey}`).projectItemId);
    const humanClosed = ctx.humanClosedIssuesByKey.get(iss.issueKey);
    if (humanClosed && !iss.reopenReason?.trim()) {
      preservedHumanDismissedKeys.push(iss.issueKey);
    }
    const isWholeOffer = Boolean(iss.wholeOffer);
    return {
      issueKey: iss.issueKey,
      kind: iss.kind,
      ...(iss.scopeKind ? { scopeKind: iss.scopeKind } : {}),
      title: iss.title,
      requirement: reqText,
      response: respText,
      ...(iss.impact?.trim() ? { impact: iss.impact.trim() } : {}),
      ...(iss.guidance ? { guidance: iss.guidance } : {}),
      question: iss.question,
      blocking: iss.blocking,
      lineNos: iss.lineNos,
      itemIds,
      pins: iss.pins as ReviewPin[],
      ...(!isWholeOffer && iss.group ? { group: iss.group } : {}),
      ...(iss.fieldId ? { fieldId: iss.fieldId } : {}),
      ...(isWholeOffer
        ? { quoteSection: iss.quoteSection ?? 'commercial', wholeOffer: true }
        : iss.quoteSection
          ? { quoteSection: iss.quoteSection }
          : {}),
      ...(iss.issueType ? { issueType: iss.issueType } : {}),
      ...(iss.unitMatch ? { unitMatch: iss.unitMatch } : {}),
      ...(iss.reopenReason ? { reopenReason: iss.reopenReason } : {}),
    };
  });

  // 7. 实报数量/单位 vs 当轮权威发函数量硬核对（迁入服务端替代原 scope_review.py）
  for (const [itemId, offered] of offeredByItemId.entries()) {
    const scopeItem = ctx.scopeItems.find((s) => s.projectItemId === itemId);
    if (!scopeItem) continue;
    const auth = resolveAuthoritativeScopeQty(scopeItem);
    const reqScaled = auth.qtyNum ? decimalToMinorBigInt(auth.qtyNum, 6) : null;
    const qtyMismatch = reqScaled != null && offered.hasQty && offered.qtyScaled !== reqScaled;
    const reqUnit = normUnit(auth.unit);
    const unitMismatch =
      Boolean(reqUnit) &&
      offered.units.size > 0 &&
      [...offered.units].some((u) => u !== reqUnit);
    if (qtyMismatch || unitMismatch) {
      const coveredByIssue = compiledIssues.some(
        (iss) =>
          iss.itemIds.includes(itemId) ||
          offered.lineNos.some((n) => iss.lineNos.includes(n)) ||
          (unitMismatch && !qtyMismatch && Boolean(iss.unitMatch)),
      );
      if (!coveredByIssue) {
        const code = scopeItem.frozenCode || scopeItem.currentCode;
        throw new BadRequestException(
          `设备 ${code} 实报数量/单位与本轮发函要求（${auth.qtyNum ?? ''}${auth.unit ?? ''}）不一致，必须在问题清单中登记对应偏差或待澄清`,
        );
      }
    }
  }

  // 8. 自动合成底层兼容 checks（免去 AI 手写 4×N 八股对象；保持 compiledFields 纯净，实报设备逐行必有带页码摘录或待办，仅费用/参考行豁免；无技术协议保持 P1-02 拦截）
  const compiledFields = input.fields.map((f) => ({
    id: f.id,
    lineNo: f.lineNo,
    group: f.lineNo === 0 ? ('line' as const) : f.group,
    label: f.label,
    value: f.value,
    pins: f.pins as ReviewPin[],
    ...(f.quoteSection ? { quoteSection: f.quoteSection } : {}),
    ...(f.itemCode ? { itemCode: f.itemCode } : {}),
  }));
  const hasTechDoc = docLinks.some((d) => d.purposes.includes('tech_agreement'));
  const missingTechDocIssue = compiledIssues.find(
    (i) => i.wholeOffer && i.quoteSection === 'technical' && i.issueType === 'missing_technical_agreement',
  );
  const checks: NonNullable<PublishProposalVersionRequest['checks']> = compiledLines.map((ln) => {
    const orig = compiledOrigins.find((o) => o.lineNo === ln.lineNo)!;
    const isExempt =
      ['fee', 'reference', 'zero'].includes(orig.kind) ||
      ['separate_fee', 'discount', 'info_breakdown'].includes(ln.pricingRole);
    const lineFields = input.fields.filter((f) => f.lineNo === ln.lineNo);
    const lineIssues = compiledIssues.filter((i) => !i.wholeOffer && i.lineNos.includes(ln.lineNo));
    const pickEntry = (
      colName: '工况用途' | '数量用备' | '性能' | '供货',
      groupPref: Array<'line' | 'params' | 'aux' | 'supply'>,
    ) => {
      const matchedIss = lineIssues.find((i) => i.group && groupPref.includes(i.group)) ?? lineIssues[0];
      const matchedFld = lineFields.find((f) => groupPref.includes(f.group)) ?? lineFields[0];
      if (colName === '数量用备') {
        if (isExempt) {
          return { status: '不适用' as const, basis: '非独立设备主行，不适用单机数量用备校验' };
        }
        const qtyIss = lineIssues.find(
          (i) =>
            i.kind === 'deviation' &&
            /(数量|台数|用备|少报|多报)/.test(`${i.title}${i.requirement ?? ''}${i.response ?? ''}`),
        );
        if (qtyIss) {
          return { status: '偏差' as const, issueKey: qtyIss.issueKey, basis: qtyIss.title };
        }
        if (ln.quantityNum || ln.quantityRaw?.trim()) {
          return {
            status: '已核' as const,
            ...(matchedFld ? { fieldId: matchedFld.id } : {}),
            basis: `已按原件 ${ln.sourcePageRef ?? ''} 核对实报数量与单位`,
          };
        }
        if (matchedIss) {
          return {
            status: matchedIss.kind === 'deviation' ? ('偏差' as const) : ('待澄清' as const),
            issueKey: matchedIss.issueKey,
            basis: matchedIss.title,
          };
        }
        return { status: '已核' as const, basis: '已核对本行数量信息' };
      }
      if (matchedFld) {
        return {
          status: '已核' as const,
          fieldId: matchedFld.id,
          basis: `已摘录 ${matchedFld.label}`,
        };
      }
      if (matchedIss) {
        return {
          status: matchedIss.kind === 'deviation' ? ('偏差' as const) : ('待澄清' as const),
          issueKey: matchedIss.issueKey,
          basis: matchedIss.title,
        };
      }
      if (!hasTechDoc && missingTechDocIssue) {
        return {
          status: missingTechDocIssue.kind === 'deviation' ? ('偏差' as const) : ('待澄清' as const),
          issueKey: missingTechDocIssue.issueKey,
          basis: missingTechDocIssue.title,
        };
      }
      if (isExempt && colName === '供货') {
        return {
          status: '已核' as const,
          basis: '已按原件核对纯费用/参考行',
        };
      }
      return { status: '不适用' as const, basis: '本行未涉及该栏内容' };
    };
    return {
      lineNo: ln.lineNo,
      review: {
        工况用途: pickEntry('工况用途', ['line']),
        数量用备: pickEntry('数量用备', ['line', 'params']),
        性能: pickEntry('性能', ['params', 'aux']),
        供货: pickEntry('供货', ['supply', 'aux']),
      },
    };
  });

  // 9. 推导触发类型、变更原因与锁版本
  const isInternal = input.publishMode === 'internal_revision';
  const resolvedInternalReason: 'entry_correction' | 'doc_supplement' =
    input.recordChangeReason ??
    (ctx.baseVersionPrimaryCorrespondenceId &&
    ctx.correspondence.id !== ctx.baseVersionPrimaryCorrespondenceId
      ? 'doc_supplement'
      : 'entry_correction');
  const triggerType: PublishProposalVersionRequest['triggerType'] =
    ctx.correspondence.eventType === 'supplier_update'
      ? 'supplier_voluntary_revision'
      : ctx.latestVersionId && ctx.correspondence.requestEventType === 'scope_change'
        ? 'post_append_rebid'
        : ctx.correspondence.requestId && ctx.latestVersionId
          ? 'clarification_revision'
          : 'initial_quote';

  if ((ctx.latestVersionId || isInternal) && !input.recordChangeNote?.trim()) {
    throw new BadRequestException('发布新版报价或内部更正/补技术协议时，必须填写本版变更说明 recordChangeNote');
  }

  const defaultIdempotencyKey = `quote-${createHash('sha256')
    .update(`${ctx.proposalId}:${ctx.correspondence.id}:${original.sha256}:${compiledLines.length}:${input.publishMode}`)
    .digest('hex')
    .slice(0, 20)}`;

  const dto: PublishProposalVersionRequest = {
    expectedLockVersion: ctx.proposalLockVersion,
    idempotencyKey: defaultIdempotencyKey,
    publishMode: input.publishMode,
    ...(isInternal
      ? {
          baseVersionId: input.baseVersionId ?? ctx.latestVersionId ?? undefined,
          recordChangeReason: resolvedInternalReason,
        }
      : {
          expectedPreviousVersionId: ctx.latestVersionId,
          recordChangeReason: (ctx.latestVersionId ? 'doc_supplement' : 'initial_entry') as 'doc_supplement' | 'initial_entry',
        }),
    recordChangeNote: input.recordChangeNote ?? null,
    triggerType,
    primaryCorrespondenceId: ctx.correspondence.id,
    basedOnScopeCorrespondenceId: ctx.basedOnScopeCorrespondenceId,
    requestId: ctx.correspondence.eventType === 'supplier_update' ? null : ctx.correspondence.requestId,
    quoteDate: input.header.quoteDate,
    validUntil: null,
    deliveryTerms: input.header.deliveryTerms ?? null,
    supplierDocNo: input.header.supplierDocNo ?? null,
    currency: input.header.currency,
    minorUnit: input.header.minorUnit,
    coverTotalMinor: input.header.coverTotalMinor,
    taxMode: input.header.taxMode as TaxMode,
    taxRate: input.header.taxRate,
    commercialTerms: (input.header.commercialTerms ?? {}) as CommercialTerms,
    commercialConditions: (input.header.commercialConditions ?? []) as unknown as CommercialConditionRule[],
    answeredClarificationIds: input.header.answeredClarificationIds,
    notes: input.header.notes ?? null,
    documentLinks: docLinks,
    lines: compiledLines,
    original,
    checks,
    receipt: {
      invitationLock: ctx.invitationLockVersion,
      documents: receiptDocs,
      origins: compiledOrigins,
      fields: compiledFields,
      suggestions: [],
      issues: compiledIssues,
    },
  };

  return {
    dto,
    stats: {
      scopeDemandCount: demandItems.length,
      coveredDemandCount: coveredDemandIds.size,
      singleItemCount,
      includedInLineCount,
      allocatedCount,
      bundleGroupCount,
      separateFeeCount,
      outsideLines,
      zeroOrRefCount,
      preservedHumanDismissedKeys,
    },
  };
}

export interface PreviewPreviousVersionContext {
  supplierVersionNo: number;
  deliveryTerms: string | null;
  validUntil: string | null;
  taxMode: TaxMode;
  taxRate: string | null;
  currency: string;
  minorUnit: number;
  coverTotalMinor: string | null;
  computedLinesTotalMinor: string | null;
  commercialTerms: CommercialTerms;
  commercialConditions: CommercialConditionRule[];
  snapshotFields: import('@shared/review').ReviewField[];
}

/** 生成服务端确定性“人话预演核对单”，供采购员直接过目确认后再正式落库 */
export function buildQuotePreviewSummaryMarkdown(params: {
  supplierName: string;
  roundNo: number;
  proposalCode: string;
  supplierVersionNo: number;
  entryRevision: number;
  dto: PublishProposalVersionRequest;
  stats?: CompiledQuoteResult['stats'];
  originalStatus?: 'registered' | 'unregistered' | null;
  receivedDocCount?: number | null;
  carriedDocCount?: number | null;
  documentNames?: Map<string, string>;
  previousVersion?: PreviewPreviousVersionContext | null;
}): string {
  const { dto, stats } = params;
  const minorUnit = dto.minorUnit ?? 2;
  const currency = dto.currency ?? 'CNY';
  const fmtMoney = (m: string | null | undefined) =>
    m != null && /^-?\d+$/.test(m) ? `${formatMinorToDecimal(m, minorUnit)} ${currency}` : '未注明';
  const origTotal = dto.original?.totalMinor ?? null;
  const coverTotal = dto.coverTotalMinor ?? dto.original?.coverTotalMinor ?? null;
  const taxText =
    dto.taxMode === 'tax_included'
      ? `含税${dto.taxRate ? `（${(Number(dto.taxRate) * 100).toFixed(0)}%）` : '（税率未注明）'}`
      : dto.taxMode === 'tax_excluded'
        ? `不含税${dto.taxRate ? `（税率 ${(Number(dto.taxRate) * 100).toFixed(0)}%）` : ''}`
        : '⚠️ 含税口径待明确';
  const dateText = dto.quoteDate ? dto.quoteDate : '⚠️ 原件未注明落款日期';

  const issues = dto.receipt?.issues ?? [];
  const supplierIssues = issues.filter((i) => (i.scopeKind ?? (i.kind === 'internal' ? 'internal_decision' : 'supplier')) === 'supplier');
  const designIssues = issues.filter((i) => i.scopeKind === 'design_institute');
  const internalIssues = issues.filter((i) => i.scopeKind === 'internal_decision' || (!i.scopeKind && i.kind === 'internal'));
  const blockingCount = issues.filter((i) => i.blocking).length;

  const docLinks = Array.isArray(dto.documentLinks) ? dto.documentLinks : [];
  const dtoLines = Array.isArray(dto.lines) ? dto.lines : [];
  const isSupplementInPlace =
    dto.publishMode === 'internal_revision' && dto.recordChangeReason === 'doc_supplement';
  const versionTitleSuffix = isSupplementInPlace
    ? `第 ${params.supplierVersionNo} 版·补技术协议（不升版）`
    : `拟发第 ${params.supplierVersionNo} 版${params.entryRevision > 1 ? `·修订 ${params.entryRevision}` : ''}`;
  const linesOut: string[] = [
    `### 报价入库预演核对单｜${params.supplierName || '供应商'}（第 ${params.roundNo} 轮 · ${params.proposalCode} ${versionTitleSuffix}）`,
    '',
    `- **原单与账面核对**：明细复算合计 **${fmtMoney(origTotal)}** ｜ 封面明示总额 **${fmtMoney(coverTotal)}** ｜ 原表登记状态：${params.originalStatus === 'registered' ? '沿用已登记原表' : '确认提交时自动登记'}`,
    `- **关键商务头**：报价日期 **${dateText}** ｜ 税费口径 **${taxText}**${dto.recordChangeNote ? ` ｜ 变更说明：${dto.recordChangeNote}` : ''}`,
    `- **原件挂接**：新交 **${params.receivedDocCount ?? docLinks.length} 份**，沿用前版 **${params.carriedDocCount ?? 0} 份**（${docLinks.some((d) => Array.isArray(d.purposes) && d.purposes.includes('tech_agreement')) ? '含技术协议' : '⚠️ 暂缺技术协议'}）`,
  ];

  if (stats) {
    linesOut.push(
      `- **供货与行去向账本**：本轮发函 ${stats.scopeDemandCount} 项，本次覆盖 **${stats.coveredDemandCount}/${stats.scopeDemandCount} 项**（独立单价 ${stats.singleItemCount} 行、已含在主机里 ${stats.includedInLineCount} 行、按单价拆分 ${stats.allocatedCount} 行、跨设备合报 ${stats.bundleGroupCount} 组、附加费用 ${stats.separateFeeCount} 行、清单外另报 ${stats.outsideLines.length} 行、填零/参考 ${stats.zeroOrRefCount} 行）`,
    );
    if (stats.outsideLines.length > 0) {
      const outsideDesc = stats.outsideLines
        .map((o) => `第 ${o.lineNo} 行「${o.name}」（${fmtMoney(o.amountMinor)}）`)
        .join('；');
      linesOut.push(`- **清单外另报隔离单列**：${outsideDesc}`);
    }
    if (stats.preservedHumanDismissedKeys.length > 0) {
      linesOut.push(
        `- **⚠️ 与旧版已处理项重号提醒**：有 ${stats.preservedHumanDismissedKeys.length} 条问题与旧版人工已标「不是问题」或「接受偏差」的条目编号相同（提交后将在新版作为独立待办新建，如新版未恶化建议移除后再提交）。`,
      );
    }
  } else {
    linesOut.push(`- **录入明细**：共 **${dtoLines.length} 行**报价明细，提取参数 **${dto.receipt?.fields?.length ?? 0} 条**`);
  }

  const currentWholeFields: import('@shared/review').ReviewField[] = (dto.receipt?.fields ?? [])
    .filter((f) => f.lineNo === 0)
    .map((f) => ({
      id: f.id,
      lineId: '',
      group: f.group,
      label: f.label,
      value: f.value,
      pins: f.pins,
      ...(f.quoteSection ? { quoteSection: f.quoteSection } : {}),
      ...(f.itemCode ? { itemCode: f.itemCode } : {}),
    }));
  const currentProjectedTerms = projectQuoteTerms(
    {
      deliveryTerms: dto.deliveryTerms ?? null,
      validUntil: dto.validUntil ?? null,
      taxMode: dto.taxMode ?? 'unknown',
      taxRate: dto.taxRate ?? null,
      currency,
      commercialTerms: dto.commercialTerms ?? {},
      commercialConditions: dto.commercialConditions ?? [],
      lines: [],
    },
    currentWholeFields,
  );
  const conflicts = currentProjectedTerms.filter((t) => Boolean(t.conflict));
  if (conflicts.length > 0) {
    const desc = conflicts
      .map(
        (c) =>
          `${c.label}（表头「${c.conflict!.headerValue}」vs 摘录「${c.conflict!.extractValue}」）`,
      )
      .join('；');
    linesOut.push(`- **⚠️ 表头与摘录一致性提醒**：${desc}`);
  }
  if (params.previousVersion) {
    const prev = params.previousVersion;
    const prevProjectedTerms = projectQuoteTerms(
      {
        deliveryTerms: prev.deliveryTerms,
        validUntil: prev.validUntil,
        taxMode: prev.taxMode,
        taxRate: prev.taxRate,
        currency: prev.currency,
        commercialTerms: prev.commercialTerms ?? {},
        commercialConditions: prev.commercialConditions ?? [],
        lines: [],
      },
      prev.snapshotFields.filter((f) => !f.lineId),
    );
    const prevMap = new Map(prevProjectedTerms.map((t) => [t.key, t]));
    const curMap = new Map(currentProjectedTerms.map((t) => [t.key, t]));
    let addedTermCount = 0;
    let updatedTermCount = 0;
    const removedLabels: string[] = [];
    for (const k of new Set([...prevMap.keys(), ...curMap.keys()])) {
      const a = prevMap.get(k);
      const b = curMap.get(k);
      if (k === 'comm:currency' && prev.currency === currency && (!a || !b)) continue;
      if (!a && b) addedTermCount += 1;
      else if (a && !b) removedLabels.push(a.label);
      else if (a && b && !areTermValuesEquivalent(a.values, b.values)) updatedTermCount += 1;
    }
    const prevAmt = tryParseMinorBigInt(prev.coverTotalMinor ?? prev.computedLinesTotalMinor);
    const curAmt = tryParseMinorBigInt(coverTotal ?? origTotal);
    const totalDeltaDesc =
      prev.currency === currency && prev.minorUnit === minorUnit && prevAmt != null && curAmt != null
        ? curAmt === prevAmt
          ? '总价不变'
          : `总价 ${curAmt > prevAmt ? '+' : '−'}${formatMinorToDecimal((curAmt > prevAmt ? curAmt - prevAmt : prevAmt - curAmt).toString(), minorUnit)} ${currency}`
        : '总价不可直减';
    const termSummaryParts = [
      addedTermCount > 0 ? `新增 ${addedTermCount} 项` : null,
      updatedTermCount > 0 ? `改动 ${updatedTermCount} 项` : null,
      removedLabels.length > 0 ? `本版未载明 ${removedLabels.length} 项（${removedLabels.slice(0, 4).join('、')}）` : null,
    ].filter(Boolean);
    linesOut.push(
      `- **与上一版（v${prev.supplierVersionNo}）核对**：${totalDeltaDesc} ｜ 整单条款${termSummaryParts.length > 0 ? `：${termSummaryParts.join('、')}` : '无实质变化'}`,
    );
  }

  linesOut.push(
    `- **待办问题清单**：共 **${issues.length} 条**（发给厂家 ${supplierIssues.length} 条 · 问设计院 ${designIssues.length} 条 · 内部拍板 ${internalIssues.length} 条；其中阻断级 ${blockingCount} 条）`,
  );
  if (issues.length > 0) {
    const previewItems = issues.slice(0, 12);
    for (const iss of previewItems) {
      const who =
        iss.scopeKind === 'design_institute'
          ? '设计院'
          : iss.scopeKind === 'internal_decision' || (!iss.scopeKind && iss.kind === 'internal')
            ? '内部'
            : '厂家';
      linesOut.push(`  - [${who}${iss.blocking ? '·阻断' : ''}] ${iss.title}`);
    }
    if (issues.length > previewItems.length) {
      linesOut.push(`  - …其余 ${issues.length - previewItems.length} 条待办入库后可在网页工作台逐条查看与划掉`);
    }
  }

  return linesOut.join('\n');
}
