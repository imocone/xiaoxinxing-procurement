import { BadRequestException } from '@nestjs/common';
import { z } from 'zod';
import type {
  ClarificationAction,
  LetterContent,
  LetterTemplate,
  SavedTemplate,
} from '@shared/api.interface';
import { isUuidString } from './uuid-validation';

const cleanText = (v: unknown, limit = 8000): string => {
  if (v == null) return '';
  if (typeof v !== 'string' || v.length > limit) {
    throw new BadRequestException('请核对填写内容和长度');
  }
  return v.trim();
};

const requiredText = (v: unknown, label: string, limit = 8000): string => {
  const value = cleanText(v, limit);
  if (!value) throw new BadRequestException('请填写' + label);
  return value;
};

export const assertLetterUuid = (v: unknown): string => {
  if (!isUuidString(v)) throw new BadRequestException('请重新选择所属记录');
  return v;
};

const assertPositiveLockVersion = (v: unknown): number => {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 1) {
    throw new BadRequestException('请刷新后重试');
  }
  return v;
};

export function validateLetterTemplateInput(t: LetterTemplate, editing: boolean): LetterTemplate {
  if (!t || !['inquiry', 'clarification', 'other'].includes(t.kind)) {
    throw new BadRequestException('请选择函件类型');
  }
  return {
    kind: t.kind,
    name: editing ? requiredText(t.name, '模板名称', 120) : cleanText(t.name, 120),
    title: requiredText(t.title, '标题', 300),
    intro: cleanText(t.intro, 16000),
    body: cleanText(t.body, 16000),
    closing: cleanText(t.closing, 16000),
    issuer: cleanText(t.issuer, 300),
  };
}

export function validateSaveLetterTemplatePayload(dto: {
  template: LetterTemplate & Partial<SavedTemplate>;
  idempotencyKey: string;
}): { template: LetterTemplate & Partial<SavedTemplate>; idempotencyKey: string } {
  const t = dto?.template;
  const normalized: LetterTemplate & Partial<SavedTemplate> = {
    ...validateLetterTemplateInput(t, true),
    ...(t?.id ? { id: assertLetterUuid(t.id), lockVersion: assertPositiveLockVersion(t.lockVersion) } : {}),
  };
  return {
    template: normalized,
    idempotencyKey: requiredText(dto?.idempotencyKey, '操作标识', 120),
  };
}

export function validateLetterContentInput(c: LetterContent): LetterContent {
  const base = validateLetterTemplateInput(c, false);
  if (!Array.isArray(c.items) || c.items.length > 300) {
    throw new BadRequestException('单份函件最多支持 300 条');
  }
  return {
    ...base,
    project: cleanText(c.project, 500),
    reference: cleanText(c.reference, 2000),
    supplier: cleanText(c.supplier, 500),
    date: cleanText(c.date, 80),
    items: c.items.map((row) => ({
      title: cleanText(row?.title, 500),
      basis: cleanText(row?.basis),
      fact: cleanText(row?.fact),
      request: cleanText(row?.request),
    })),
  };
}

export const scopeUpdatesSchema = z.array(z.object({
  projectItemId: z.string().uuid(),
  itemRequirementRevisionId: z.string().uuid(),
  inquiryQuantity: z.string().trim().min(1).optional(),
}).strict()).refine((rows) => new Set(rows.map((r) => r.projectItemId.toLowerCase())).size === rows.length);

export function validateClarificationActionInput(c: ClarificationAction): ClarificationAction {
  if (
    !c ||
    !['send', 'reply', 'supplement', 'undo', 'end', 'verify', 'delete'].includes(c.action) ||
    (c.decision !== undefined &&
      !['satisfied', 'revise', 'accepted', 'mistake', 'pending'].includes(c.decision)) ||
    (c.action === 'verify' && (!c.decision || c.decision === 'pending' || !c.summary?.trim())) ||
    (c.action === 'reply' && c.decision !== undefined && !['satisfied', 'pending'].includes(c.decision)) ||
    (c.decision !== undefined && !['reply', 'verify'].includes(c.action)) ||
    !Array.isArray(c.issues) ||
    c.issues.length > 300 ||
    (c.documentIds != null && (!Array.isArray(c.documentIds) || c.documentIds.length > 50)) ||
    (c.newQuestions != null && (!Array.isArray(c.newQuestions) || c.newQuestions.length > 300)) ||
    (c.channel != null && !['phone', 'wechat', 'letter'].includes(c.channel))
  ) {
    throw new BadRequestException('请核对澄清登记内容');
  }
  const updates = scopeUpdatesSchema.optional().safeParse(c.scopeUpdates);
  if (!updates.success || (updates.data && c.action !== 'send')) {
    throw new BadRequestException('请在发函时逐项指定不重复的设备、需求修订和有效询价数量');
  }
  const versionId = c.versionId ? assertLetterUuid(c.versionId) : undefined;
  if (versionId && c.action !== 'send') {
    throw new BadRequestException('仅在发起澄清时可指定关联报价版本');
  }
  return {
    action: c.action,
    decision: c.action === 'reply' && c.decision === undefined ? 'pending' : c.decision,
    invitationId: assertLetterUuid(c.invitationId),
    requestId: c.requestId ? assertLetterUuid(c.requestId) : undefined,
    ...(versionId ? { versionId } : {}),
    expectedLockVersion: assertPositiveLockVersion(c.expectedLockVersion),
    idempotencyKey: requiredText(c.idempotencyKey, '操作标识', 120),
    channel: c.channel,
    summary: cleanText(c.summary, 32000),
    issues: c.issues.map((q) => ({
      id: assertLetterUuid(q?.id),
      lockVersion: assertPositiveLockVersion(q?.lockVersion),
    })),
    documentIds: (c.documentIds ?? []).map(assertLetterUuid),
    newQuestions: (c.newQuestions ?? []).map((q) => requiredText(q, '澄清问题')),
    ...(updates.data?.length ? { scopeUpdates: updates.data } : {}),
  };
}

const uuidSchema = z.string().uuid();
const optionalIdSchema = z.union([uuidSchema, z.literal('')]);
const identSchema = z.string().trim().min(1).max(150);
const listChangeItems = z.array(z.object({
  projectItemId: uuidSchema,
  expectedRevisionId: z.union([uuidSchema, z.literal('inactive_acknowledged')]).optional(),
}).strict()).min(1);

export function validateListChangeInput(input: unknown) {
  const parsed = z.object({
    proposalVersionId: uuidSchema,
    items: listChangeItems.optional(),
    itemIds: z.array(uuidSchema).min(1).optional(),
    expectedLockVersion: z.number().int().positive().optional(),
    note: z.string().trim().nullish(),
    idempotencyKey: z.string().trim().min(1).max(128),
  }).safeParse(input);
  if (!parsed.success || Boolean(parsed.data.items) === Boolean(parsed.data.itemIds)) {
    throw new BadRequestException('请指定报价版本、操作标识和非空设备列表');
  }
  const { itemIds, items, ...body } = parsed.data;
  const targets = items ?? (itemIds ?? []).map((projectItemId) => ({ projectItemId }));
  if (new Set(targets.map((t) => t.projectItemId.toLowerCase())).size !== targets.length) {
    throw new BadRequestException('设备重复');
  }
  return { ...body, items: targets };
}

const coordinateSchema = z.number().min(0).max(100).optional();
const reviewPinsSchema = z
  .array(
    z
      .object({
        documentId: uuidSchema,
        page: z.number().int().positive().max(100000),
        x: coordinateSchema,
        y: coordinateSchema,
        clause: z.string().max(300).optional(),
      })
      .refine((pin) => (pin.x == null) === (pin.y == null)),
  )
  .max(40);

const reviewBaseSchema = z.object({
  invitationId: uuidSchema,
  versionId: optionalIdSchema,
  lineId: optionalIdSchema,
  expectedLockVersion: z.number().int().positive(),
  idempotencyKey: identSchema,
});

export const reviewCommandSchema = z.discriminatedUnion('action', [
  reviewBaseSchema.extend({
    action: z.literal('task'),
    scopeKind: z.enum(['supplier', 'design_institute', 'internal_decision']).optional(),
    question: z.string().trim().min(1).max(8000),
    context: z.object({
      lineId: optionalIdSchema,
      lineIds: z.array(uuidSchema).max(100).optional(),
      versionId: optionalIdSchema,
      group: z.enum(['line', 'params', 'aux', 'supply']).optional(),
      kind: z.enum(['deviation', 'clarify', 'internal']).optional(),
      wholeOffer: z.literal(true).optional(),
      listChangeRequote: z.boolean().optional(),
      itemIds: z.array(uuidSchema).min(1).optional(),
      quoteSection: z.enum(['commercial', 'technical']).optional(),
      blocking: z.boolean().optional(),
      fieldId: identSchema.optional(),
      original: z.string().max(16000).optional(),
      suggestionId: identSchema.optional(),
      pins: reviewPinsSchema,
    }),
  }),
  reviewBaseSchema.extend({
    action: z.literal('edit_task'),
    taskId: uuidSchema,
    expectedTaskLockVersion: z.number().int().positive(),
    question: z.string().trim().min(1).max(8000),
    title: z.string().trim().min(1).max(300).optional(),
    requirement: z.string().trim().min(1).max(2000).optional(),
    response: z.string().trim().min(1).max(2000).optional(),
    impact: z.string().trim().max(2000).nullable().optional(),
    guidance: z.string().trim().max(1000).nullable().optional(),
    lineIds: z.array(uuidSchema).min(1).max(100).optional(),
    pins: reviewPinsSchema.min(1).optional(),
    scopeKind: z.enum(['supplier', 'design_institute', 'internal_decision']).optional(),
    kind: z.enum(['deviation', 'clarify', 'internal']).optional(),
    blocking: z.boolean().optional(),
  }),
  reviewBaseSchema.extend({ action: z.literal('dismiss'), suggestionId: identSchema }),
  reviewBaseSchema.extend({
    action: z.literal('save'),
    field: z.object({
      id: identSchema,
      group: z.enum(['line', 'params', 'aux', 'supply']),
      lineId: optionalIdSchema,
      quoteSection: z.enum(['commercial', 'technical']).optional(),
      label: identSchema,
      value: z.string().trim().min(1).max(16000),
      custom: z.boolean().optional(),
      pins: reviewPinsSchema,
    }),
  }),
]);

export type ValidatedReviewCommand = z.infer<typeof reviewCommandSchema>;

export function validateReviewCommandInput(body: unknown): ValidatedReviewCommand {
  const parsed = reviewCommandSchema.safeParse(body);
  if (!parsed.success) {
    throw new BadRequestException('请检查摘录内容、设备、原件及页码');
  }
  if (parsed.data.action === 'task' && parsed.data.context.itemIds) {
    const { context, lineId, scopeKind, versionId } = parsed.data;
    if (!context.listChangeRequote || scopeKind !== 'supplier' || !versionId || versionId !== context.versionId ||
        context.wholeOffer || context.lineIds?.length || lineId || context.lineId ||
        new Set(context.itemIds).size !== context.itemIds.length) {
      throw new BadRequestException('清单重报须按同一报价版本逐项指定设备');
    }
  }
  if (
    parsed.data.action === 'task' &&
    (parsed.data.context.wholeOffer || parsed.data.context.quoteSection) &&
    (parsed.data.lineId ||
      (parsed.data.context.lineIds && parsed.data.context.lineIds.length > 0) ||
      !parsed.data.context.wholeOffer ||
      parsed.data.context.group)
  ) {
    throw new BadRequestException('整单问题不能挂设备');
  }
  if (
    parsed.data.action === 'save' &&
    parsed.data.field.quoteSection &&
    (parsed.data.field.group !== 'line' || parsed.data.lineId || parsed.data.field.lineId)
  ) {
    throw new BadRequestException('整单摘录不能挂设备');
  }
  if (parsed.data.action === 'edit_task') {
    const resp = parsed.data.response?.trim();
    if (
      resp &&
      (resp === parsed.data.question.trim() ||
        /^(?:请贵司|请书面|请确认|请提供|请补充|请明确|请核实)/.test(resp))
    ) {
      throw new BadRequestException('厂家原报情况只能填写原件事实简述，不能填入对外提问话术');
    }
    const guid = parsed.data.guidance?.trim();
    if (guid && /请贵司/.test(guid)) {
      throw new BadRequestException('内部处置建议请用第三人称表述，勿写“请贵司”');
    }
  }
  return parsed.data;
}

const placeReviewIssueSchema = reviewBaseSchema
  .extend({
    versionId: uuidSchema,
    issueId: uuidSchema,
    group: z.enum(['line', 'params', 'aux', 'supply']).optional(),
    quoteSection: z.enum(['commercial', 'technical']).optional(),
  })
  .omit({ lineId: true })
  .strict();

export type ValidatedPlaceReviewIssue = z.infer<typeof placeReviewIssueSchema>;

export function validatePlaceReviewIssueInput(body: unknown): ValidatedPlaceReviewIssue {
  const input = placeReviewIssueSchema.safeParse(body);
  if (!input.success || Boolean(input.data.group) === Boolean(input.data.quoteSection)) {
    throw new BadRequestException('请核对待办归属和栏目');
  }
  return input.data;
}
