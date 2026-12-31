import type { DocumentDto } from '@shared/contracts/documents';
import type { ClarificationDto } from '@shared/contracts/evaluation';
import { CLARIFICATION_SCOPE_KIND_LABELS } from '@shared/contracts/enums';
import type { QuoteLineDto, SupplierProposalDto } from '@shared/contracts/responses';
import type { RfqInvitationDto } from '@shared/contracts/sourcing';
import type { ReviewPin, ReviewTask } from '@shared/review';
import { citationName, pinLabel, shortDocLabel } from './review-citations';
import {
  extractTrailingSourceClause,
  parseExplicitPageNumbers,
  sourceLocation,
} from '../../features/documents/source-location';

export const EVALUATION_BASIS_NAME = '性能与需求导向';
export const EVALUATION_BASIS_HINT =
  '按用途、工况、产能、性能和要求数量评审。设计院初选仅供参考。';

export type VerifyDecision = 'satisfied' | 'revise' | 'accepted' | 'mistake';
export type ReplyDecision = 'satisfied' | 'pending';

export interface VerifyDecisionMeta {
  value: VerifyDecision;
  label: string;
  shortLabel: string;
  effect: string;
  placeholder: string;
}

export const VERIFY_DECISIONS: readonly VerifyDecisionMeta[] = [
  {
    value: 'satisfied',
    label: '已核实，符合要求',
    shortLabel: '确认满足',
    effect: '解除该项限制，原报价不变',
    placeholder: '写明核实出处与满足要求的结论…',
  },
  {
    value: 'revise',
    label: '需要厂家补充或改报',
    shortLabel: '退回改报',
    effect: '保留限制，重新进入待发列表继续跟进',
    placeholder: '写明仍不满足处、答非所问要点或需改报内容…',
  },
  {
    value: 'accepted',
    label: '同意按厂家方案执行',
    shortLabel: '接受差异',
    effect: '保留差异记录，注明理由、条件和适用版本',
    placeholder: '写明决定人、接受理由、适用条件和对应版本…',
  },
  {
    value: 'mistake',
    label: '问题登记有误，撤销待办',
    shortLabel: '误报撤回',
    effect: '留痕撤回该条误报并解除对应限制',
    placeholder: '写明核实依据与原件位置，说明为何属于误报…',
  },
];

export const DECISION_LABELS: Record<string, string> = {
  satisfied: '已确认满足',
  revise: '退回改报',
  accepted: '已接受差异',
  mistake: '误报已撤回',
  pending: '待复核',
};

export interface OutboundLetterItem {
  title: string;
  basis: string;
  fact: string;
  request: string;
}

export function isInternalTask(
  task: Pick<ReviewTask, 'scopeKind' | 'context'>,
): boolean {
  return (
    (task.scopeKind !== undefined && task.scopeKind !== 'supplier') ||
    task.context?.kind === 'internal'
  );
}

// The Skill supplies a placement. An explicitly linked field always wins.
// Old manual entries without a field remain accessible in their technical or commercial section.
export function reviewGroup(task:Pick<ReviewTask,'currentField'|'context'|'issueType'>) {
  return task.currentField?.group ?? task.context?.group ??
    (task.issueType === 'technical' ? 'params' : 'supply');
}

export function isClosedTask(task: Pick<ReviewTask, 'status'>): boolean {
  return task.status === 'resolved' || task.status === 'accepted_deviation';
}

export function canSelectForOutbound(
  task: Pick<ReviewTask, 'scopeKind' | 'context' | 'status'>,
): boolean {
  return !isInternalTask(task) && task.status === 'open';
}

export function canVerifyTask(task: Pick<ReviewTask, 'status' | 'scopeKind' | 'context'>): boolean {
  return !isClosedTask(task) && task.status !== 'sent';
}

export function findTaskOutboundCorrespondenceId(
  task: Pick<ReviewTask, 'refs'>,
): string | undefined {
  const refs = task.refs ?? [];
  for (let i = refs.length - 1; i >= 0; i -= 1) {
    const r = refs[i];
    if (r.refRole === 'outbound_correspondence' && r.correspondenceId) {
      return r.correspondenceId;
    }
  }
  return undefined;
}

export function taskKindMeta(
  task: Pick<ReviewTask, 'scopeKind' | 'context' | 'issueType'>,
): { label: string; tone: 'danger' | 'pending' | 'neutral' } {
  if (isInternalTask(task)) {
    const scopeLabel =
      task.scopeKind && task.scopeKind !== 'supplier'
        ? CLARIFICATION_SCOPE_KIND_LABELS[task.scopeKind]
        : '内部核实';
    return { label: scopeLabel, tone: 'neutral' };
  }
  if (task.context?.kind === 'deviation') {
    return {
      label: '偏差',
      tone: task.context.blocking ? 'danger' : 'pending',
    };
  }
  if (task.context?.kind === 'clarify') {
    return { label: '待澄清', tone: 'pending' };
  }
  if (task.issueType === 'scope_gap') {
    return { label: '范围/数量', tone: 'pending' };
  }
  if (task.issueType === 'price_check') {
    return { label: '价格核对', tone: 'pending' };
  }
  return { label: '待澄清', tone: 'neutral' };
}

export function taskStatusMeta(
  task: Pick<ReviewTask, 'status' | 'scopeKind' | 'context'>,
): { label: string; tone: 'pending' | 'positive' | 'neutral' } {
  const internal = isInternalTask(task);
  if (task.status === 'replied_pending_verify') {
    return { label: '待复核', tone: 'pending' };
  }
  if (task.status === 'open') {
    if (task.context?.decision === 'revise') {
      return { label: internal ? '待复核' : '待发（改报）', tone: 'pending' };
    }
    return { label: internal ? '内部待办' : '待发', tone: 'neutral' };
  }
  if (task.status === 'sent') {
    return { label: '等回复', tone: 'pending' };
  }
  if (task.status === 'accepted_deviation') {
    return { label: '已接受差异', tone: 'neutral' };
  }
  const decision = task.context?.decision;
  if (decision && DECISION_LABELS[decision]) {
    return {
      label: DECISION_LABELS[decision],
      tone: decision === 'satisfied' ? 'positive' : 'neutral',
    };
  }
  return { label: '已办结', tone: 'positive' };
}

export function shortItemCode(code: string): string {
  const trimmed = code.trim();
  const parts = trimmed.split('-');
  if (parts.length >= 4) return parts.slice(3).join('-');
  return trimmed;
}

export interface TaskEquipmentAnchor {
  key: string;
  short: string;
  full: string;
  name?: string;
  lineId?: string;
  itemCode?: string;
  clickable: boolean;
}

export function getTaskEquipmentAnchors(
  task: Pick<ReviewTask, 'context' | 'device' | 'roundNo' | 'itemCodes' | 'invitationId'>,
  lines?: ReadonlyArray<Pick<QuoteLineDto, 'id' | 'supplierItemName' | 'supplierSpecText' | 'itemLinks'>>,
): TaskEquipmentAnchor[] {
  if (task.context?.wholeOffer) {
    const sec =
      task.context.quoteSection === 'commercial'
        ? '整单 · 商务'
        : task.context.quoteSection === 'technical'
          ? '整单 · 技术'
          : '整单';
    return [
      {
        key: 'whole',
        short: sec,
        full: sec,
        clickable: Boolean(task.invitationId),
      },
    ];
  }

  const lineMap = new Map((lines ?? []).map((l) => [l.id, l]));
  const lineByCode = new Map<string, Pick<QuoteLineDto, 'id' | 'supplierItemName' | 'supplierSpecText' | 'itemLinks'>>();
  const nameByCode = new Map<string, string>();
  for (const l of lines ?? []) {
    for (const lk of l.itemLinks) {
      if (lk.itemCode) {
        if (!lineByCode.has(lk.itemCode)) lineByCode.set(lk.itemCode, l);
        if (!nameByCode.has(lk.itemCode)) {
          nameByCode.set(lk.itemCode, l.supplierItemName || l.supplierSpecText || '');
        }
      }
    }
  }

  const rawCodes = [
    ...(task.context?.itemCodes ?? []),
    ...(task.itemCodes ?? []),
  ]
    .map((c) => c.trim())
    .filter(Boolean);
  const uniqueCodes = Array.from(new Set(rawCodes));
  const taskLineIds = getTaskLineIds(task);

  if (uniqueCodes.length > 0) {
    return uniqueCodes.map((code, idx) => {
      const matchedLine =
        lineByCode.get(code) ??
        (taskLineIds.length === 1 ? lineMap.get(taskLineIds[0]) : undefined);
      const short = shortItemCode(code);
      const name = nameByCode.get(code) || (uniqueCodes.length === 1 ? task.device?.trim() : undefined);
      return {
        key: `code:${code}:${idx}`,
        short,
        full: name ? `${code} ${name}` : code,
        name: name && name !== code && name !== short ? name : undefined,
        lineId: matchedLine?.id ?? (uniqueCodes.length === 1 ? taskLineIds[0] : undefined),
        itemCode: code,
        clickable: Boolean(task.invitationId),
      };
    });
  }

  if (taskLineIds.length > 0) {
    return taskLineIds.map((lid, idx) => {
      const ln = lineMap.get(lid);
      const code = ln?.itemLinks?.[0]?.itemCode;
      const label = code
        ? shortItemCode(code)
        : ln?.supplierItemName || ln?.supplierSpecText || task.device?.trim() || `报价行 ${idx + 1}`;
      const full = code
        ? `${code} ${ln?.supplierItemName || ''}`.trim()
        : ln?.supplierItemName || task.device?.trim() || label;
      return {
        key: `line:${lid}`,
        short: label,
        full,
        name: code && ln?.supplierItemName ? ln.supplierItemName : undefined,
        lineId: lid,
        itemCode: code,
        clickable: Boolean(task.invitationId),
      };
    });
  }

  const dev = task.device?.trim();
  if (dev) {
    return [
      {
        key: `dev:${dev}`,
        short: dev,
        full: dev,
        clickable: Boolean(task.invitationId),
      },
    ];
  }

  return [
    {
      key: 'unanchored',
      short: task.invitationId ? '整单' : '不关联设备',
      full: task.invitationId ? `第 ${task.roundNo || 1} 轮（未关联具体设备）` : '项目独立待办（未关联设备）',
      clickable: Boolean(task.invitationId),
    },
  ];
}

export function taskScopeDisplay(
  task: Pick<ReviewTask, 'context' | 'device' | 'roundNo' | 'itemCodes' | 'invitationId'>,
): { short: string; full: string } {
  if (task.context?.wholeOffer) {
    return { short: '整单', full: '整单范围' };
  }
  const codes = Array.from(
    new Set(
      [...(task.context?.itemCodes ?? []), ...(task.itemCodes ?? [])]
        .map((c: string) => c.trim())
        .filter((c: string) => c.length > 0),
    ),
  );
  if (codes.length > 0) {
    const shortList = codes.map(shortItemCode);
    const short =
      shortList.length <= 3
        ? shortList.join('、')
        : `${shortList.slice(0, 2).join('、')} 等${shortList.length}项`;
    return { short, full: codes.join('、') };
  }
  const dev = task.device?.trim();
  if (dev) {
    return { short: dev, full: dev };
  }
  if (!task.invitationId) {
    return { short: '独立待办', full: '项目独立待办' };
  }
  return { short: '本轮', full: `第 ${task.roundNo} 轮` };
}

export function taskTitleText(
  task: Pick<ReviewTask, 'context' | 'question'> & { title?: string | null },
): string {
  return task.context?.title?.trim() || task.title?.trim() || task.question;
}

function stripInternalPrefix(raw: string): string {
  return raw
    .trim()
    .replace(/^【(?:甲方内部|我方内部核实|我方核实|设计院核实|内部核实)】\s*/, '')
    .trim();
}

/**
 * 构造面向内部操作者（采购员/工程师）的问题说明与处置建议。
 * 严格与发给供应商的对外话术（task.question）隔离：
 * - 结构化评审待办绝不在内部界面展示“请书面提供……”类对外喊话，只呈现差距/影响与建议处置；
 * - 仅对无结构化上下文的手工旧待办回退显示去前缀后的原文。
 */
export function taskOperatorSummary(
  task: Pick<ReviewTask, 'context' | 'question' | 'scopeKind'> & { guidance?: string | null },
  headline?: string,
): { detail: string; guidance: string } {
  const normHead = (headline ?? taskIssueText(task)).replace(/\s+/g, '');
  const ctx = task.context;
  const guidance = stripInternalPrefix(ctx?.guidance ?? task.guidance ?? '');

  if (hasStructuredContext(task)) {
    const impact = stripInternalPrefix(ctx?.impact ?? '');
    const req = stripInternalPrefix(ctx?.requirement ?? '');
    const resp = stripInternalPrefix(ctx?.response ?? '');
    let detail = '';
    if (impact && impact.replace(/\s+/g, '') !== normHead) {
      detail = impact;
    } else if (req && resp) {
      detail = `我方要求：${req}；原报情况：${resp}`;
    } else if (resp && resp.replace(/\s+/g, '') !== normHead) {
      detail = resp;
    } else if (req && req.replace(/\s+/g, '') !== normHead) {
      detail = `我方要求：${req}`;
    }
    if (
      guidance &&
      detail &&
      (guidance.replace(/\s+/g, '') === detail.replace(/\s+/g, '') ||
        guidance.includes(detail))
    ) {
      detail = '';
    }
    return { detail, guidance };
  }

  const q = stripInternalPrefix(task.question ?? '');
  return {
    detail: q && q.replace(/\s+/g, '') !== normHead ? q : '',
    guidance,
  };
}

export interface TaskInlineDetails {
  requirement?: string;
  response?: string;
  impact?: string;
  guidance?: string;
  fallbackDetail?: string;
}

/**
 * 报价单行内展开时的简洁结构化详情：直接展示我方要求、厂家原报、影响与建议处置，
 * 避免用户为看核心对比再去跳转右侧待办栏。
 */
export function taskInlineDetails(
  task: Pick<ReviewTask, 'context' | 'question' | 'scopeKind'> & { guidance?: string | null },
  headline?: string,
): TaskInlineDetails {
  const normHead = (headline ?? taskIssueText(task)).replace(/\s+/g, '');
  const ctx = task.context;
  const guidance = stripInternalPrefix(ctx?.guidance ?? task.guidance ?? '');

  if (hasStructuredContext(task)) {
    const requirement = stripInternalPrefix(ctx?.requirement ?? '');
    const response = stripInternalPrefix(ctx?.response ?? '');
    const rawImpact = stripInternalPrefix(ctx?.impact ?? '');
    const impact =
      rawImpact &&
      rawImpact.replace(/\s+/g, '') !== normHead &&
      (!guidance ||
        (guidance.replace(/\s+/g, '') !== rawImpact.replace(/\s+/g, '') &&
          !guidance.includes(rawImpact)))
        ? rawImpact
        : '';
    return {
      ...(requirement ? { requirement } : {}),
      ...(response ? { response } : {}),
      ...(impact ? { impact } : {}),
      ...(guidance ? { guidance } : {}),
    };
  }

  const { detail } = taskOperatorSummary(task, headline);
  return {
    ...(detail ? { fallbackDetail: detail } : {}),
    ...(guidance ? { guidance } : {}),
  };
}

// Keep clear authored titles verbatim; only clarify legacy vague titles when response is concise.
export function taskIssueText(task: Pick<ReviewTask, 'context' | 'question'>): string {
  const title = taskTitleText(task);
  const evidence = task.context?.response?.trim().replace(/。$/, '');
  if (!evidence || evidence.length > 48 || /[。\n]/.test(evidence)) return title;
  if (/单位待(确认|核实)$/.test(title) && /\d/.test(evidence) && !/\d/.test(title)) {
    return title.replace(/(的)?(计量)?单位待(确认|核实)$/, '') + '标为' + evidence.replace(/^技术文件标(?:为)?/, '') + '，单位待核';
  }
  if (/是否已含$/.test(title) && /未单列/.test(evidence) && /报价/.test(evidence)) {
    return evidence + '，是否含价？';
  }
  if (
    /冲突|矛盾|不一致|两个值/.test(title) &&
    !/[（(：:\d]/.test(title) &&
    title.length < 16 &&
    /[，、；]/.test(evidence)
  ) {
    const [a, b] = evidence.split('，');
    if (/^总表[^，]*型，分项(标题)?[^，]*型(，易损件表列[^，]+)?$/.test(evidence)) {
      return a.replace('总表', '总表写') + '，' + b.replace(/分项(标题)?/, '分项表写');
    }
    const subject = title.replace(/(不一致|写了两个值)$/, '');
    return subject !== title && subject && !evidence.includes(subject) && subject.length + evidence.length <= 44
      ? subject + '，' + evidence : evidence;
  }
  if (/价格适用性$/.test(title)) return title.replace(/的?价格适用性$/, '，原单价是否适用？');
  return title;
}

export function taskNextStepText(
  task: Pick<ReviewTask, 'status' | 'scopeKind' | 'context' | 'resolutionNote'>,
): string {
  if (isClosedTask(task)) {
    return task.resolutionNote?.trim() || taskStatusMeta(task).label;
  }
  if (isInternalTask(task)) {
    return '内部核实后留结论（禁外发）';
  }
  if (task.status === 'replied_pending_verify') {
    return '已收到回复，请核实并留结论';
  }
  if (task.status === 'sent') {
    return '等厂家答复，收件后可当场确认或转待复核';
  }
  if (task.context?.decision === 'revise') {
    return '需继续追问或要求改报，勾选后合发';
  }
  return '在本轮澄清函中勾选，和其他问题一并发给厂家';
}

export function hasStructuredContext(task: Pick<ReviewTask, 'context'>): boolean {
  const ctx = task.context;
  if (!ctx) return false;
  return Boolean(
    ctx.title?.trim() ||
      ctx.requirement?.trim() ||
      ctx.response?.trim() ||
      ctx.impact?.trim() ||
      ctx.blocking !== undefined ||
      ctx.wholeOffer ||
      (ctx.itemCodes && ctx.itemCodes.length > 0),
  );
}

export interface LegacyTaskSourceRef {
  documentId: string;
  label: string;
  reference?: string;
}

export function getTaskPins(
  task: Pick<ReviewTask, 'context' | 'sourceDocumentId' | 'sourcePageRef'>,
  docsById?: ReadonlyMap<string, Pick<DocumentDto, 'fileName' | 'fileExt' | 'links'>>,
): ReviewPin[] {
  if (task.context?.pins && task.context.pins.length > 0) {
    return [
      ...new Map(
        task.context.pins.map((p) => [
          JSON.stringify([p.documentId, p.page, p.x, p.y, p.clause?.trim()]),
          p,
        ]),
      ).values(),
    ];
  }
  if (task.sourceDocumentId) {
    const doc = docsById?.get(task.sourceDocumentId);
    const loc = doc ? sourceLocation(doc, task.sourcePageRef) : undefined;
    const explicitPages = doc
      ? loc?.pages ?? (loc?.page !== undefined ? [loc.page] : [])
      : parseExplicitPageNumbers(task.sourcePageRef);
    if (explicitPages.length > 0) {
      const extraClause = extractTrailingSourceClause(task.sourcePageRef, doc);
      return explicitPages.map((page, idx) => ({
        documentId: task.sourceDocumentId!,
        page,
        ...(idx === 0 && extraClause ? { clause: extraClause } : {}),
      }));
    }
  }
  return [];
}

/** 仅用于无显式页码的旧待办来源（如 Excel 工作表行号、复合条款引用或整份文件），完整保留原文且绝不编造虚假页码 */
export function getTaskLegacySource(
  task: Pick<ReviewTask, 'context' | 'sourceDocumentId' | 'sourcePageRef'>,
  docsById?: ReadonlyMap<string, Pick<DocumentDto, 'fileName' | 'fileExt' | 'links'>>,
): LegacyTaskSourceRef | null {
  if (getTaskPins(task, docsById).length > 0) return null;
  if (!task.sourceDocumentId) return null;
  const doc = docsById?.get(task.sourceDocumentId);
  const reference = task.sourcePageRef?.trim() || undefined;
  if (!doc) {
    return { documentId: task.sourceDocumentId, label: reference || '原件', reference };
  }
  const name = citationName(doc);
  const base = shortDocLabel(doc);
  if (!reference) {
    return { documentId: task.sourceDocumentId, label: name };
  }
  const label = reference.startsWith(base)
    ? name + reference.slice(base.length)
    : `${name} · ${reference}`;
  return { documentId: task.sourceDocumentId, label, reference };
}

/** 合并同页精确定位：仅替换纯整页引用（无条款且无坐标），绝不误删同页已有条款定位 */
export function mergeReviewPin(list: readonly ReviewPin[], next: ReviewPin): ReviewPin[] {
  const isSpecific =
    Boolean(next.clause?.trim()) || (Number.isFinite(next.x) && Number.isFinite(next.y));
  const filtered = isSpecific
    ? list.filter((p: ReviewPin) => {
        if (p.documentId !== next.documentId || p.page !== next.page) return true;
        const pHasCoord = Number.isFinite(p.x) && Number.isFinite(p.y);
        const pHasClause = Boolean(p.clause?.trim());
        return pHasCoord || pHasClause;
      })
    : [...list];
  const exists = filtered.some(
    (p: ReviewPin) =>
      p.documentId === next.documentId &&
      p.page === next.page &&
      p.x === next.x &&
      p.y === next.y &&
      (p.clause?.trim() ?? '') === (next.clause?.trim() ?? ''),
  );
  if (exists) return filtered;
  return [...filtered, next];
}

export function getTaskLineIds(task: Pick<ReviewTask, 'context'>): string[] {
  const out = new Set<string>();
  if (task.context?.lineId) out.add(task.context.lineId);
  for (const id of task.context?.lineIds ?? []) {
    if (id) out.add(id);
  }
  return Array.from(out);
}

function raisedOnVersionIds(task: Pick<ReviewTask, 'refs'>): string[] {
  return (task.refs ?? [])
    .filter((r) => r.refRole === 'raised_on_version' && Boolean(r.proposalVersionId))
    .map((r) => r.proposalVersionId as string);
}

/**
 * Determine whether a task belongs to the viewed version (or active versions in scope view).
 * - Active version view (`!historical` + `versionId`): strictly shows tasks belonging to this active version
 *   or unscoped invitation-level tasks (no version anchor). Superseded tasks from older versions are excluded.
 * - Historical version view (`historical` + `versionId`): shows all deviations/clarifications that existed
 *   on that historical version (either anchored directly to it or recorded via `raised_on_version`), read-only.
 * - Scope view (`!versionId`): shows only active-version or unscoped tasks.
 */
export function taskBelongsToVersion(
  task: Pick<ReviewTask, 'context' | 'refs'>,
  versionId: string,
  opts: { historical: boolean; activeVersionIds?: ReadonlySet<string> },
): boolean {
  const ctxVersionId = task.context?.versionId?.trim() || '';
  const refVerIds = raisedOnVersionIds(task);

  if (!versionId) {
    if (ctxVersionId) {
      return opts.activeVersionIds ? opts.activeVersionIds.has(ctxVersionId) : true;
    }
    if (refVerIds.length > 0 && opts.activeVersionIds) {
      return refVerIds.some((id) => opts.activeVersionIds!.has(id));
    }
    return true;
  }

  if (opts.historical) {
    if (ctxVersionId === versionId) return true;
    if (refVerIds.includes(versionId)) return true;
    return false;
  }

  // Active version view
  if (ctxVersionId) {
    return ctxVersionId === versionId;
  }
  if (refVerIds.length > 0) {
    return refVerIds.includes(versionId);
  }
  return true;
}

/**
 * When inspecting a historical version (`historical === true`), restore the version-specific
 * context/question/status snapshot from `context.history` if the task was later carried into a newer version.
 */
export function projectTaskForVersion(
  task: ReviewTask,
  versionId: string,
  historical: boolean,
): ReviewTask {
  if (!historical || !versionId || !task.context || task.context.versionId === versionId) {
    return task;
  }
  const hist = task.context.history;
  if (!Array.isArray(hist) || hist.length === 0) return task;
  for (let i = hist.length - 1; i >= 0; i -= 1) {
    const snap = hist[i];
    if (snap && snap.versionId === versionId) {
      const { question: snapQ, status: snapStatus, ...snapCtx } = snap;
      const validStatus =
        snapStatus === 'open' ||
        snapStatus === 'sent' ||
        snapStatus === 'replied_pending_verify' ||
        snapStatus === 'resolved' ||
        snapStatus === 'accepted_deviation'
          ? snapStatus
          : task.status;
      return {
        ...task,
        question: snapQ?.trim() ? snapQ : task.question,
        status: validStatus,
        context: {
          ...task.context,
          ...snapCtx,
          versionId,
          pins: snapCtx.pins ?? task.context.pins,
        },
      };
    }
  }
  return task;
}

export function taskMatchesQuoteLine(
  task: ReviewTask,
  versionId: string,
  line: Pick<QuoteLineDto, 'id' | 'itemLinks'>,
): boolean {
  const ctx = task.context;
  if (ctx?.wholeOffer) return false;
  if (ctx) {
    if (ctx.versionId && versionId && ctx.versionId !== versionId) return false;
    const lineIds = getTaskLineIds(task);
    if (lineIds.includes(line.id)) return true;
    if (ctx.itemIds && ctx.itemIds.length > 0) {
      return line.itemLinks.some((lk) => ctx.itemIds?.includes(lk.projectItemId));
    }
    return false;
  }
  return task.refs.some(
    (r) =>
      r.refRole === 'target_item' &&
      r.projectItemId &&
      line.itemLinks.some((lk) => lk.projectItemId === r.projectItemId),
  );
}

export function activeTasksForQuoteLine(
  tasks: readonly ReviewTask[],
  versionId: string,
  line: Pick<QuoteLineDto, 'id' | 'itemLinks'>,
): ReviewTask[] {
  const seen = new Set<string>();
  const matched: ReviewTask[] = [];
  for (const t of tasks) {
    if (isClosedTask(t) || seen.has(t.id)) continue;
    if (taskMatchesQuoteLine(t, versionId, line)) {
      seen.add(t.id);
      matched.push(t);
    }
  }
  return sortTasksForWorkbench(matched);
}

const statusOrder = (task: ReviewTask): number => {
  if (task.status === 'replied_pending_verify') return 0;
  if (task.status === 'open') return 1;
  if (task.status === 'sent') return 2;
  return 3;
};

export function sortTasksForWorkbench(tasks: readonly ReviewTask[]): ReviewTask[] {
  // Keep independently answerable questions for the same equipment together.
  const scope = (task: ReviewTask) => task.context?.itemIds?.length
    ? JSON.stringify([task.invitationId, task.context.versionId, task.context.itemIds])
    : task.id;
  const withDeviation = new Set(tasks.filter(t => t.context?.kind === 'deviation' && !isClosedTask(t)).map(scope));
  return [...tasks].sort((a: ReviewTask, b: ReviewTask) => {
    const sa = statusOrder(a);
    const sb = statusOrder(b);
    if (sa !== sb) return sa - sb;
    const ba = a.context?.blocking ? 0 : 1;
    const bb = b.context?.blocking ? 0 : 1;
    if (ba !== bb) return ba - bb;
    const groupPriority = Number(withDeviation.has(scope(b))) - Number(withDeviation.has(scope(a)));
    if (groupPriority) return groupPriority;
    if (withDeviation.has(scope(a)) && scope(a) !== scope(b)) {
      return taskScopeDisplay(a).full.localeCompare(taskScopeDisplay(b).full, 'zh-CN', { numeric: true })
        || scope(a).localeCompare(scope(b));
    }
    const priority = Number(b.context?.kind === 'deviation') - Number(a.context?.kind === 'deviation');
    if (priority) return priority;
    const ta = Date.parse(a.createdAt) || 0;
    const tb = Date.parse(b.createdAt) || 0;
    return tb - ta || taskScopeDisplay(a).full.localeCompare(taskScopeDisplay(b).full, 'zh-CN', { numeric: true })
      || taskTitleText(a).localeCompare(taskTitleText(b), 'zh-CN');
  });
}

/**
 * Merge agreement review tasks with workspace clarifications (deduplicated by task id).
 * Ensures internal tasks (`design_institute` / `internal_decision`) and legacy tasks
 * are always visible in the unified single entry point even across backend rollout stages.
 */
export function mergeWorkspaceTasks(
  agreementTasks: readonly ReviewTask[],
  clarifications: readonly ClarificationDto[],
  invitation: RfqInvitationDto,
  proposals: readonly SupplierProposalDto[],
): ReviewTask[] {
  const clarById = new Map<string, ClarificationDto>();
  for (const c of clarifications) {
    clarById.set(c.id, c);
  }

  const lineNameByItemId = new Map<string, string>();
  for (const p of proposals) {
    for (const v of p.versions) {
      for (const ln of v.lines) {
        for (const lk of ln.itemLinks) {
          if (!lineNameByItemId.has(lk.projectItemId)) {
            lineNameByItemId.set(
              lk.projectItemId,
              lk.itemCode || ln.supplierSpecText || ln.supplierItemName,
            );
          }
        }
      }
    }
  }

  const supplierName = invitation.supplierShortName || invitation.supplierName;
  const seen = new Set<string>();
  const merged: ReviewTask[] = [];

  for (const task of agreementTasks) {
    if (seen.has(task.id)) continue;
    seen.add(task.id);
    const clar = clarById.get(task.id);
    merged.push({
      ...task,
      scopeKind: task.scopeKind ?? clar?.scopeKind,
      ownerName: task.ownerName ?? clar?.ownerName ?? null,
      dueDate: task.dueDate ?? clar?.dueDate ?? null,
    });
  }

  for (const c of clarifications) {
    if (seen.has(c.id)) continue;
    seen.add(c.id);
    const itemRef = c.refs.find((r) => r.refRole === 'target_item' && r.projectItemId);
    const device = itemRef?.projectItemId
      ? (lineNameByItemId.get(itemRef.projectItemId) ?? '')
      : '';
    merged.push({
      ...c,
      supplierName: c.supplierName || supplierName,
      supplierId: invitation.supplierId,
      roundNo: invitation.roundNo,
      device,
    });
  }

  return merged;
}

/**
 * Build supplier-safe outbound text for copying to WeChat/email/phone.
 * Strictly strips any internal tasks (`scopeKind !== 'supplier'` or `context.kind === 'internal'`).
 */
export function outboundBatch(tasks: readonly ReviewTask[]): ReviewTask[] {
  const open = tasks.filter(canSelectForOutbound);
  const first = open[0];
  if (!first) return [];
  // Never silently redirect another supplier's question into this letter.
  if (open.some(t => t.projectId !== first.projectId || t.invitationId !== first.invitationId ||
      t.supplierId !== first.supplierId || t.roundNo !== first.roundNo)) return [];
  return [...new Map(open.map(t => [t.id,t])).values()];
}

export function buildOutboundCopyText(
  tasks: readonly ReviewTask[],
  opts: {
    supplierName: string;
    roundNo: number;
    notes?: Record<string, string>;
  },
): string {
  const safe = outboundBatch(tasks);
  if (safe.length === 0) return '';
  const header = `您好，关于${opts.supplierName}本轮报价，有 ${safe.length} 个问题请协助确认：`;
  const body = safe.map((t: ReviewTask, idx: number) => {
    const scope = taskScopeDisplay(t).short;
    const questionText = (opts.notes?.[t.id] ?? t.question).trim();
    const prefix = scope && scope !== '本轮' && scope !== '独立待办' && !questionText.startsWith(scope)
      ? `【${scope}】`
      : '';
    return `${idx + 1}. ${prefix}${questionText}`;
  });
  return [header, ...body].join('\n');
}

/**
 * Build supplier-safe structured items for LetterStudio Word/PDF export.
 * Strictly excludes internal tasks and internal analysis.
 */
export function buildOutboundLetterItems(
  tasks: readonly ReviewTask[],
  opts: {
    notes?: Record<string, string>;
    docsById?: ReadonlyMap<string, DocumentDto>;
  },
): OutboundLetterItem[] {
  const safe = outboundBatch(tasks);
  return safe.map((t: ReviewTask, idx: number) => {
    const scope = taskScopeDisplay(t).full;
    const baseTitle = t.context?.title?.trim() || `澄清事项 ${idx + 1}`;
    const title =
      scope && scope !== `第 ${t.roundNo} 轮` && !baseTitle.includes(scope)
        ? `${scope} · ${baseTitle}`
        : baseTitle;
    const basis = t.context?.requirement?.trim() ?? '';
    const pins = getTaskPins(t, opts.docsById);
    const pinTexts = opts.docsById
      ? pins.map((p: ReviewPin) =>
          pinLabel(p, opts.docsById?.get(p.documentId), { clause: true }),
        )
      : [];
    const legacy = pinTexts.length === 0 ? getTaskLegacySource(t, opts.docsById) : null;
    if (legacy) {
      pinTexts.push(legacy.label);
    }
    const factParts = [
      t.context?.response?.trim() ?? '',
      pinTexts.length > 0 ? `原件出处：${pinTexts.join('、')}` : '',
    ].filter((s: string) => s.length > 0);
    const request = (opts.notes?.[t.id] ?? t.question).trim();
    return {
      title,
      basis,
      fact: factParts.join('\n'),
      request,
    };
  });
}
