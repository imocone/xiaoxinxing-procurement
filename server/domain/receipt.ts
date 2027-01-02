import { z } from 'zod';
import { verifyVersionSource } from './quote-integrity';
import { BadRequestException } from '@nestjs/common';
import type { PublishProposalVersionRequest } from '@shared/api.interface';
import { validateOriginAndLineGroupIdentity } from './group-identity';
import { multiplyDecimalToMinor } from './money';

const id = z.string().trim().min(1).max(150);
const no = z.number().int().positive();
const text = z.string().trim().min(1).max(16000);
const pins = z
  .array(
    z
      .object({
        documentId: z.string().uuid(),
        page: no,
        clause: z.string().max(300).optional(),
        x: z.number().min(0).max(100).optional(),
        y: z.number().min(0).max(100).optional(),
      })
      .strict(),
  )
  .min(1)
  .max(40);
const schema = z
  .object({
    invitationLock: no,
    documents: z
      .array(
        z.object({
          id: z.string().uuid(),
          sha256: z.string().regex(/^[a-f0-9]{64}$/),
          pages: no.or(z.literal(0)),
          kind: z.enum(['quote','technical','combined','configuration','other']),
        }),
      )
      .min(1),
    origins: z
      .array(
        z
          .object({
            lineNo: no,
            order: no,
            partKind: z.enum(['split','accessory','outside']).optional(),
            costMode: z.enum(['included','additional','optional','unknown']).optional(),
            accessoryParentCode: id.optional(),
            parentLineNo: no.optional(),
            groupCodes: z.array(id).min(2).max(500).optional(),
            groupItemIds: z.array(z.string().uuid()).min(2).max(500).optional(),
            code: id.nullable(),
            originalMinor: z
              .string()
              .regex(/^-?\d+$/)
              .nullable(),
            supplement: z
              .object({
                documentId: z.string().uuid(),
                code: id,
                location: id,
                basis: text,
              })
              .optional(),
            allocation: z.object({ code: id, by: id, basis: text }).optional(),
            difference: z
              .object({
                revisionId: z.string().uuid(),
                requirement: id,
                response: id,
                impact: id,
              })
              .optional(),
            review: z.object({
              code: id, sentRevisionId: z.string().uuid(), currentRevisionId: z.string().uuid(),
              basis: text, distinction: text, pins,
            }).strict().optional(),
            kind: z.enum([
              'reviewed',
              'matched',
              'allocated',
              'fee',
              'extra',
              'previous',
              'zero',
              'reference',
            ]),
            note: text.optional(),
            keepGroupedReason: text.optional(),
          })
          .strict(),
      )
      .min(1),
    fields: z
      .array(
        z
          .object({
            id,
            lineNo: no.or(z.literal(0)),
            group: z.enum(['line', 'params', 'aux', 'supply']),
            quoteSection: z.enum(['commercial','technical']).optional(),
            label: id,
            value: text,
            itemCode: id.optional(),
            pins,
          })
          .strict(),
      )
      .min(0),
    issues: z.array(z.object({
      group: z.enum(['line','params','aux','supply']).optional(),
      fieldId: id.optional(),
      scopeKind: z.enum(['supplier','design_institute','internal_decision']).optional(),
      issueKey: id, kind: z.enum(['deviation','clarify','internal']),
      title: id, requirement: text, response: text, impact: text.optional(), guidance: text.optional(), blocking: z.boolean(),
      lineNos: z.array(no), itemIds: z.array(z.string().uuid()), question: text, pins,
      quoteSection: z.enum(['commercial','technical']).optional(),
      wholeOffer: z.boolean().optional(),
      issueType: z.enum(['missing_technical_agreement']).optional(),
      unitMatch: z.boolean().optional(),
      reopenReason: text.optional(),
    }).strict()).max(1000).optional(),
    suggestions: z.array(
      z
        .object({
          id,
          lineNo: no,
          text,
          pins,
          fieldId: id.optional(),
          summary: text.optional(),
          basis: text.optional(),
          differencePins: pins.optional(),
        })
        .strict(),
    ),
  })
  .strict();

function check(ok: unknown, detail: string): asserts ok {
  if (!ok) throw new BadRequestException(detail);
}

function isStandaloneOutOfListOrigin(o: {
  kind: string;
  partKind?: string;
  costMode?: string;
  parentLineNo?: number;
  groupCodes?: string[];
  accessoryParentCode?: string;
}): boolean {
  return (
    (o.kind === 'extra' || o.kind === 'previous') &&
    !o.parentLineNo &&
    !o.groupCodes?.length &&
    !o.accessoryParentCode &&
    (!o.partKind || o.partKind === 'outside') &&
    !o.costMode
  );
}

/** A supplier row may fund several allocation lines. Validate the original, not just the cover. */
export function checkReceipt(dto: PublishProposalVersionRequest) {
  const parsed = schema.safeParse(dto.receipt);
  if (!parsed.success)
    throw new BadRequestException(
      '提炼清单格式错误 ' + parsed.error.issues[0].path.join('.'),
    );
  const r = parsed.data;
  check(
    dto.expectedLockVersion &&
      dto.idempotencyKey?.trim() &&
      dto.primaryCorrespondenceId &&
      dto.basedOnScopeCorrespondenceId,
    '缺版本锁、重试标识或询价来件',
  );
  verifyVersionSource(dto);
  const docs = new Map(r.documents.map((d) => [d.id, d.pages]));
  const links = dto.documentLinks ?? [];
  check(
    docs.size === r.documents.length &&
      links.length === docs.size &&
      new Set(links.map((x) => x.documentId)).size === docs.size &&
      links.every((d) => docs.has(d.documentId)),
    `原件清单与挂接文件不一致（receipt=${r.documents.length}，documentLinks=${links.length}）`,
  );
  check(
    Array.isArray(dto.lines) &&
      dto.lines.every(
        (l) => Array.isArray(l.itemLinks) && l.supplierItemName?.trim(),
      ),
    '缺报价行、名称或对应信息',
  );
  for(const d of r.documents){
    const purposes=links.find(x=>x.documentId===d.id)?.purposes??[];
    check(purposes.includes('tech_agreement')===(d.kind==='technical'||d.kind==='combined') &&
      (!purposes.includes('quote')||['quote','combined','configuration'].includes(d.kind)),
      `请区分配置、报价和技术协议，核实文件用途（documentId=${d.id}，kind=${d.kind}，purposes=${purposes.join(',')}）`);
  }
  const lines = new Map(dto.lines.map((l) => [l.lineNo, l]));
  check(
    lines.size === dto.lines.length &&
      r.origins.length === lines.size &&
      new Set(r.origins.map((o) => o.lineNo)).size === lines.size,
    '缺原行或行号重复',
  );
  if (r.issues !== undefined) check(dto.lines.every(l => !l.deviationLevel ||
    l.deviationLevel === 'normal' || l.deviationLevel === 'conforming'),
    '请在问题中记录偏差或待澄清事项，避免办结后仍被旧行标记限制');
  const keys = new Set<string>();
  const fieldsById = new Map(r.fields.map((f) => [f.id, f]));
  for (const issue of r.issues ?? []) {
    check(!keys.has(issue.issueKey), '同一问题请合并依据');
    check(
      issue.wholeOffer
        ? !issue.group && Boolean(issue.quoteSection)
        : !issue.quoteSection && Boolean(issue.group),
      issue.wholeOffer
        ? '整单问题须注明商务或技术栏目且不得挂设备栏目'
        : '设备问题须注明工况、参数、配套或供货栏目且不得挂整单栏目',
    );
    if (issue.fieldId) {
      const targetField = fieldsById.get(issue.fieldId);
      check(
        issue.wholeOffer
          ? Boolean(
              targetField &&
                targetField.lineNo === 0 &&
                targetField.quoteSection === issue.quoteSection,
            )
          : Boolean(
              targetField &&
                !targetField.quoteSection &&
                (targetField.lineNo === 0 || issue.lineNos.includes(targetField.lineNo)),
            ),
        `问题关联字段 fieldId 不存在或归属栏目/设备不匹配（issueKey=${issue.issueKey}，fieldId=${issue.fieldId}）`,
      );
    }
    if (issue.scopeKind) {
      check(
        issue.scopeKind === 'supplier' ? issue.kind !== 'internal' : true,
        '发往供应商的问题类型不能为 internal',
      );
    }
    keys.add(issue.issueKey);
    check(issue.lineNos.every(n => lines.has(n)) &&
      new Set(issue.lineNos).size === issue.lineNos.length &&
      new Set(issue.itemIds).size === issue.itemIds.length &&
      (issue.wholeOffer ? !issue.itemIds.length : issue.itemIds.length + issue.lineNos.length > 0),
      `问题范围或行号错误（issueKey=${issue.issueKey}，lineNos=${issue.lineNos.join(',')}）`);
    if (issue.unitMatch) {
      const linked = issue.lineNos.map(n => lines.get(n)?.itemLinks);
      check(issue.blocking && issue.kind === 'internal' && !issue.wholeOffer &&
        linked.length > 0 && linked.length === issue.itemIds.length &&
        linked.every(a => a?.length === 1 && issue.itemIds.includes(a[0].projectItemId)) &&
        new Set(linked.map(a=>a?.[0].projectItemId)).size === linked.length, '单位确认只能逐项对应同一批实报设备');
    }
    check(issue.pins.every(p => p.page <= (docs.get(p.documentId) ?? 0)), `问题原件不属于本版或页码越界（issueKey=${issue.issueKey}）`);
  }
  const hasAnyProjectMatch =
    dto.lines.some(
      (l) =>
        l.itemLinks.length > 0 ||
        (l.groupItemIds?.length ?? 0) > 0 ||
        (l.groupCodes?.length ?? 0) > 0,
    ) ||
    r.origins.some(
      (o) =>
        ['matched', 'reviewed', 'allocated', 'zero', 'reference'].includes(o.kind) ||
        Boolean(o.groupCodes?.length) ||
        Boolean(o.accessoryParentCode) ||
        o.partKind === 'accessory',
    );
  check(
    hasAnyProjectMatch,
    '原报第 1 项为未对应主项，整份未对应任何本项目发函设备，暂不录入，请报告采购员',
  );
  const parents = new Map(r.origins.map(o => [o.lineNo,o.parentLineNo]));
  for (const o of r.origins) {
    const shared = o.groupCodes;
    const unlinked = o.kind === 'extra' || o.kind === 'previous';
    const lineForOrigin = lines.get(o.lineNo);
    const groupPair = validateOriginAndLineGroupIdentity({
      label: `第 ${o.lineNo} 行`,
      originKind: o.kind,
      originPartKind: o.partKind,
      originGroupCodes: o.groupCodes,
      originGroupItemIds: o.groupItemIds,
      linePartKind: lineForOrigin?.partKind,
      lineItemLinksLength: lineForOrigin?.itemLinks.length ?? 0,
      lineGroupCodes: lineForOrigin?.groupCodes,
      lineGroupItemIds: lineForOrigin?.groupItemIds,
    });
    check(groupPair.ok, groupPair.ok ? '' : groupPair.error);
    if (shared) {
      check(
        unlinked &&
          !o.partKind &&
          o.note &&
          (!o.code || /[/／、,，]/.test(o.code)) &&
          new Set(shared).size === shared.length,
        '合报须核实原件及各采购编号',
      );
    }
    // A separately priced accessory can refer to an unpriced equipment header.
    // This is a display reference only, never equipment coverage or a new demand.
    const accessory = o.kind==='extra' && o.partKind==='accessory' && !o.parentLineNo;
    check(!o.accessoryParentCode || accessory, '请核对配套指向');
    const standaloneOutOfList = isStandaloneOutOfListOrigin(o);
    if (o.partKind === 'outside') {
      check(standaloneOutOfList, '清单外另报标记仅用于无归属的清单外独立行');
    }
    if (unlinked && !o.parentLineNo && !shared && !accessory) {
      const hasSupplierIssue = (r.issues ?? []).some(
        (iss) =>
          !iss.wholeOffer &&
          iss.lineNos.includes(o.lineNo) &&
          (iss.scopeKind ?? 'supplier') === 'supplier' &&
          (iss.kind === 'clarify' || iss.kind === 'deviation'),
      );
      check(
        standaloneOutOfList &&
          Boolean(o.note?.trim()) &&
          lineForOrigin &&
          !lineForOrigin.itemLinks.length &&
          !lineForOrigin.requiredWithQuoteLineId &&
          !lineForOrigin.includedInQuoteLineId &&
          lineForOrigin.responseType === 'offered' &&
          ['single_item', 'free_of_charge'].includes(lineForOrigin.pricingRole) &&
          hasSupplierIssue,
        '原报第 ' + o.order + ' 项为清单外未对应主项，必须写明原因并在问题清单中为该行登记发往厂家的待澄清事项',
      );
      continue;
    }
    if (accessory) {
      const line=lines.get(o.lineNo);
      check(o.accessoryParentCode, '配套须指向已核对的发函工位');
      check(o.note?.trim() && !o.costMode && !shared && line && !line.itemLinks.length &&
        !line.requiredWithQuoteLineId && !line.includedInQuoteLineId &&
        (line.feeBindingMode??'independent')==='independent','独立配套须说明原件依据且不得另占需求或绑定费用');
      continue;
    }
    if (!o.partKind) check(!o.parentLineNo && !o.costMode,'请注明厂家明细来源');
    else {
      check(o.costMode && !!o.parentLineNo, '请核对明细归属和计费方式');
      const seen = new Set<number>([o.lineNo]);
      let n=o.parentLineNo;
      let root=n;
      while (n) {
        root=n;
        check(lines.has(n) && !seen.has(n),'厂家明细缺上级或存在循环');
        seen.add(n);
        n=parents.get(n);
      }
      const l=lines.get(o.lineNo);
      if (o.kind==='fee') check(['additional','optional'].includes(o.costMode) && root &&
        lines.get(root)?.id === l?.requiredWithQuoteLineId,'计价主机与明细归属不符');
      if (o.costMode==='included') check(l?.supplierLineTotalMinor==null || l.supplierLineTotalMinor==='0' ||
        l.pricingRole==='info_breakdown','已含明细不得重复计价');
    }
  }
  const fields = new Set<string>();
  for (const f of [...r.fields, ...r.suggestions]) {
    check(
      lines.has(f.lineNo) || (!f.lineNo && 'group' in f && f.group === 'line'),
      '摘录或建议对应设备不存在',
    );
    if ('quoteSection' in f && f.quoteSection) check(!f.lineNo && f.group==='line','整单摘录不能挂设备');
    check(!fields.has(f.id), '摘录或建议 ID 重复');
    fields.add(f.id);
    const refs = [
      ...f.pins,
      ...('differencePins' in f ? (f.differencePins ?? []) : []),
    ];
    check(
      refs.every(
        (p) =>
          p.page <= (docs.get(p.documentId) ?? 0) &&
          (p.x == null) === (p.y == null),
      ),
      '引用文件或页码无效',
    );
    if ('fieldId' in f && f.fieldId)
      check(
        r.fields.some(
          (x) =>
            x.id === f.fieldId && (x.lineNo === f.lineNo || x.lineNo === 0),
        ),
        '建议关联字段错误',
      );
  }
  const covered = new Set<string>();
  const groups = new Map<
    number,
    { sum: bigint; amount: string | null; doc: string; code: string | null }
  >();
  for (const o of r.origins) {
    const l = lines.get(o.lineNo);
    const prefix = '第 ' + o.lineNo + ' 行';
    check(
      l?.sourceDocumentId &&
        docs.has(l.sourceDocumentId) &&
        l.sourcePageRef?.trim(),
      prefix + '缺原报位置',
    );
    const pages = l.sourcePageRef.match(/第([\d、,， ]+)页/)?.[1];
    if (pages)
      check(
        pages
          .split(/[、,，]/)
          .every(
            (p) =>
              Number(p) > 0 &&
              Number(p) <= Number(docs.get(l.sourceDocumentId)),
          ),
        prefix + '报价页码越界',
      );
    check(o.kind === 'matched' || o.note, prefix + '须说明原报与处理依据');
    const review = o.review;
    check(
      o.kind === 'reviewed'
        ? !!review
        : !review || o.kind === 'zero' || o.kind === 'reference',
      prefix + '我方核对依据不符',
    );
    if (review) {
      check(!o.supplement && !/[/／、,，]/.test(o.code ?? '') &&
        (r.issues !== undefined || l.deviationLevel === 'pending_clarify') &&
        review.basis !== review.distinction &&
        o.note?.includes(review.basis) && o.note.includes(review.distinction) &&
        review.pins.some(p => p.documentId === l.sourceDocumentId) &&
        review.pins.every(p => p.page <= (docs.get(p.documentId) ?? 0)),
        prefix + '我方核对需单一对应、原报依据及版本说明');
    }
    const extra = o.kind === 'previous' || o.kind === 'extra';
    if (o.supplement)
      check(
        !o.code &&
          o.supplement.documentId !== l.sourceDocumentId &&
          docs.has(o.supplement.documentId),
        prefix + '补件编号缺少独立依据',
      );
    check(
      o.kind === 'allocated' ? !!o.allocation : !o.allocation ||
        (o.kind==='extra' && o.partKind==='accessory' && o.accessoryParentCode===o.allocation.code),
      prefix + '拆分需确认人和依据',
    );
    if (['matched', 'reviewed', 'allocated', 'zero', 'reference'].includes(o.kind)) {
      check(
        (o.code || o.supplement || o.allocation || review) && l.itemLinks.length === 1,
        prefix + '缺采购编号或一行误挂多个设备',
      );
      if (o.kind === 'matched' || o.kind === 'reviewed' || o.kind === 'allocated') {
        const isSingleOrIncluded =
          l.responseType === 'offered' &&
          ((l.pricingRole === 'single_item' && l.itemLinks[0].coverageRole === 'supply_primary') ||
            (l.pricingRole === 'included_in_line' &&
              ['supply_included', 'supply_primary'].includes(l.itemLinks[0].coverageRole) &&
              Boolean(l.includedInQuoteLineId) &&
              (l.supplierLineTotalMinor == null || l.supplierLineTotalMinor === '0') &&
              dto.lines.some(
                (h) =>
                  h.id === l.includedInQuoteLineId &&
                  h.id !== l.id &&
                  h.responseType === 'offered' &&
                  ['single_item', 'bundle_total', 'free_of_charge'].includes(h.pricingRole),
              )));
        const isInfoBreakdown =
          (o.kind === 'matched' || o.kind === 'reviewed') &&
          l.responseType === 'tech_only' &&
          l.pricingRole === 'info_breakdown' &&
          l.itemLinks[0].coverageRole === 'info_reference' &&
          l.supplierLineTotalMinor == null;
        check(isSingleOrIncluded || isInfoBreakdown, prefix + '供货身份错误');
      } else {
        check(
          l.responseType === 'tech_only' &&
            l.itemLinks[0].coverageRole === 'info_reference',
          prefix + '仅供参考的行不能计价',
        );
      }
    }
    if (
      (o.kind === 'matched' || o.kind === 'reviewed' || o.kind === 'allocated') &&
      l.pricingRole !== 'info_breakdown'
    ) {
      const key = l.itemLinks[0].projectItemId;
      check(!covered.has(key), prefix + '设备重复计价，请核对补件和分列收费');
      covered.add(key);
    }
    if (o.originalMinor === '0' && !l.unitPriceDecimal && l.pricingRole !== 'included_in_line')
      check(o.kind === 'zero', prefix + '原表仅填零，不能推断免费');
    if (l.deviationLevel === 'major_deviation') {
      const d = o.difference;
      check(
        o.kind === 'matched' &&
          d &&
          [d.requirement, d.response, d.impact].every((t) =>
            l.deviationNote?.includes(t),
          ),
        prefix + '请分别说明发函要求、原报和影响',
      );
    }
    if (extra)
      check(
        l.responseType === 'offered' &&
          (['single_item', 'free_of_charge'].includes(l.pricingRole) ||
            (o.kind === 'extra' &&
              Boolean(o.groupCodes?.length) &&
              ['bundle_total', 'separate_fee'].includes(l.pricingRole))) &&
          !l.itemLinks.length &&
          (l.deviationLevel === 'pending_clarify' || (r.issues !== undefined && l.deviationLevel === 'normal')),
        prefix + '待确认归属不能占设备价或判降档',
      );
    if (o.kind === 'zero')
      check(
        o.originalMinor === '0' &&
          o.code &&
          l.responseType === 'tech_only' &&
          l.pricingRole === 'info_breakdown' &&
          l.itemLinks.length === 1 &&
          l.itemLinks[0].coverageRole === 'info_reference' &&
          !l.unitPriceDecimal &&
          l.supplierLineTotalMinor == null,
        prefix + '原表填零须按编号保留，仅作参考',
      );
    if (l.deviationLevel === 'major_deviation')
      check(
        l.deviationNote?.trim() &&
          l.itemLinks.length &&
          (r.issues ? r.issues.some(i => i.kind === 'deviation' && i.lineNos.includes(l.lineNo)) : r.suggestions.some((s) => s.lineNo === l.lineNo)),
        prefix + '重大偏离缺少对照依据',
      );
    if (o.kind === 'fee' || l.feeBindingMode === 'mandatory')
      check(
        o.kind === 'fee' &&
          !l.itemLinks.length &&
          l.responseType === 'offered' &&
          l.pricingRole === 'separate_fee' &&
          l.feeBindingMode === (o.costMode==='optional'?'optional':'mandatory') &&
          l.requiredWithQuoteLineId &&
          dto.lines.some(
            (h) =>
              h.id === l.requiredWithQuoteLineId &&
              h.sourceDocumentId === l.sourceDocumentId &&
              h.responseType === 'offered' &&
              (h.itemLinks.length ||
                r.origins.some(
                  (parent) =>
                    parent.lineNo === h.lineNo && parent.kind === 'extra',
                )) &&
              ['single_item', 'bundle_total'].includes(h.pricingRole),
          ),
        prefix + '配套费用未关联主机',
      );
    const hasTechDoc = links.some((x) => x.purposes.includes('tech_agreement'));
    for (const iss of r.issues ?? []) {
      if (iss.issueType === 'missing_technical_agreement') {
        check(
          Boolean(iss.wholeOffer) && iss.quoteSection === 'technical',
          '缺技术协议结构化标识 issueType="missing_technical_agreement" 必须挂在整单技术待办上',
        );
      }
    }
    const hasMissingTechDocIssue = (r.issues ?? []).some(
      (i) =>
        i.wholeOffer &&
        i.quoteSection === 'technical' &&
        i.issueType === 'missing_technical_agreement',
    );
    const lineHasField = r.fields.some((f) => f.lineNo === l.lineNo && f.value.trim().length > 0);
    const lineHasIssue = (r.issues ?? []).some(
      (i) => !i.wholeOffer && i.lineNos.includes(l.lineNo),
    );
    if (!hasTechDoc) {
      check(
        hasMissingTechDocIssue,
        '缺少技术协议原件时，必须登记一条整单技术待办并标记 issueType="missing_technical_agreement"（无关技术待办不可替代）',
      );
    }
    const isExemptNonEquipmentRow =
      ['fee', 'reference', 'zero'].includes(o.kind) ||
      ['separate_fee', 'discount', 'info_breakdown'].includes(l.pricingRole);
    check(
      isExemptNonEquipmentRow || lineHasField || lineHasIssue || (!hasTechDoc && hasMissingTechDocIssue),
      prefix + '缺技术或供货摘录，且未登记对应技术待办',
    );
    const group = groups.get(o.order) ?? {
      sum: 0n,
      amount: o.originalMinor,
      doc: l.sourceDocumentId,
      code: o.code,
    };
    check(
      group.amount === o.originalMinor &&
        group.doc === l.sourceDocumentId &&
        group.code === o.code,
      prefix + '同一原报行的编号、金额或文件不一致',
    );
    if (
      l.responseType === 'offered' &&
      !['included_in_line', 'info_breakdown'].includes(l.pricingRole)
    ) {
      check(
        o.originalMinor !== null &&
          /^-?\d+$/.test(l.supplierLineTotalMinor ?? ''),
        prefix + '缺原报合价',
      );
      group.sum += BigInt(l.supplierLineTotalMinor!);
    }
    groups.set(o.order, group);
  }
  for (const [n, g] of groups) {
    const members = r.origins.filter((o) => o.order === n);
    if (members.length > 1)
      check(
        members.every((o) => o.allocation && !o.supplement &&
          o.allocation.by===members[0].allocation?.by && o.allocation.basis===members[0].allocation?.basis) &&
          new Set(members.map(o=>o.allocation?.code)).size===members.length,
        '同一原行不得未经确认拆分',
      );
    else
      check(!members[0].allocation, '单行不得以分摊名义更换编号');
    const allNonAdding = members.every((o) => {
      const ml = lines.get(o.lineNo);
      return ml && ['included_in_line', 'info_breakdown'].includes(ml.pricingRole);
    });
    if (!allNonAdding) {
      check(g.sum === BigInt(g.amount ?? 0), '原单第 ' + n + ' 项拆分金额不符');
    }
  }
  return r;
}

/**
 * 服务端规格自动投影（收口原 Python numbered_receipt.project_line_requirements）：
 * 当报价行未显式提供 supplierRequirements 且 techNote/conditionNote 均为空白时，
 * 自动从 receipt.fields 投影出结构化 supplierRequirements，来源严格标记为 supplier_original（绝不冒充 user_confirmed）。
 */
export function projectReceiptLineRequirements<
  T extends PublishProposalVersionRequest['lines'][number],
>(dto: Omit<PublishProposalVersionRequest, 'lines'> & { lines: T[] }): T[] {
  const fields = dto.receipt?.fields;
  if (!fields?.length) return dto.lines;
  const byLineNo = new Map<number, typeof fields>();
  for (const f of fields) {
    if (f.quoteSection) continue;
    const arr = byLineNo.get(f.lineNo) ?? [];
    arr.push(f);
    byLineNo.set(f.lineNo, arr);
  }
  return dto.lines.map((ln): T => {
    const hasExplicitReq = ln.supplierRequirements != null;
    const hasExplicitTech = Boolean(ln.techNote?.trim());
    const hasExplicitCond = Boolean(ln.conditionNote?.trim());
    if (hasExplicitReq || hasExplicitTech || hasExplicitCond) return ln;
    const entries = byLineNo.get(ln.lineNo);
    if (!entries?.length) return ln;
    const condParts: string[] = [];
    const specs: Array<{
      section: '参数' | '供货';
      format: 'field';
      name: string;
      value: string;
      sourceType: 'supplier_original';
      sourceRef?: string;
    }> = [];
    for (const f of entries) {
      const val = f.value.trim();
      const lbl = f.label.trim();
      if (!val) continue;
      const refs: string[] = [];
      for (const p of f.pins ?? []) {
        const ref = p.clause ? `P${p.page} ${p.clause}` : `P${p.page}`;
        if (!refs.includes(ref)) refs.push(ref);
      }
      const sourceRef = refs.join('；');
      if (f.group === 'line') {
        condParts.push(lbl === '' || lbl === '设计工况' ? val : `${lbl}：${val}`);
      } else {
        specs.push({
          section: f.group === 'supply' ? '供货' : '参数',
          format: 'field',
          name: lbl,
          value: val,
          sourceType: 'supplier_original',
          ...(sourceRef ? { sourceRef } : {}),
        });
      }
    }
    if (!condParts.length && !specs.length) return ln;
    return {
      ...ln,
      supplierRequirements: {
        conditions: condParts.join('；'),
        specs,
      },
    };
  });
}

function parsePositiveIntText(raw: string | number | null | undefined): number | null {
  if (raw === null || raw === undefined) return null;
  const s = String(raw).trim();
  if (!/^\d+(?:\.0+)?$/.test(s)) return null;
  const n = Number(s.split('.')[0]);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

/**
 * 后端防漏拆硬护栏（与 Python `detect_splittable_group` 逐条件同源）：
 * 当某条单行跨工位合报（groupCodes）已有明确单价、且实报数量与所覆盖未占满工位的发函需求台数之和精确一致、
 * 按单价复算金额严格守恒时，拦截整行合报并要求拆分为 allocated 参与单台比价；
 * 若已覆盖主机上的配套（如液位自控）、打包 1 套、按面积计价、数量不等或显式填写 keepGroupedReason，则放行。
 */
export function assertNoSplittableUnallocatedGroups(params: {
  origins: ReadonlyArray<{
    lineNo: number;
    order: number;
    kind: string;
    groupCodes?: string[];
    groupItemIds?: string[];
    keepGroupedReason?: string;
  }>;
  lines: ReadonlyArray<{
    lineNo: number;
    supplierItemName?: string | null;
    quantityNum?: string | null;
    unitPriceDecimal?: string | null;
    supplierLineTotalMinor?: string | null;
    itemLinks?: ReadonlyArray<{ projectItemId: string; coverageRole?: string }>;
  }>;
  scopeQuantityByItemId: ReadonlyMap<string, string | null>;
  minorUnit: number;
}): void {
  const { origins, lines, scopeQuantityByItemId, minorUnit } = params;
  const lineByNo = new Map(lines.map((l) => [l.lineNo, l]));
  const orderCount = new Map<number, number>();
  const coveredPrimaryIds = new Set<string>();

  for (const o of origins) {
    orderCount.set(o.order, (orderCount.get(o.order) ?? 0) + 1);
    if (o.kind === 'matched' || o.kind === 'reviewed' || o.kind === 'allocated') {
      const ln = lineByNo.get(o.lineNo);
      for (const lk of ln?.itemLinks ?? []) {
        if (!lk.coverageRole || lk.coverageRole === 'supply_primary') {
          coveredPrimaryIds.add(lk.projectItemId);
        }
      }
    }
  }

  for (const o of origins) {
    if ((orderCount.get(o.order) ?? 0) !== 1) continue;
    if (!o.groupCodes?.length || o.groupCodes.length < 2) continue;
    if (!o.groupItemIds?.length || o.groupItemIds.length !== o.groupCodes.length) continue;
    if (o.keepGroupedReason?.trim()) continue;

    const ln = lineByNo.get(o.lineNo);
    if (!ln || ln.unitPriceDecimal == null || ln.supplierLineTotalMinor == null) continue;
    const unitPriceStr = String(ln.unitPriceDecimal).trim();
    if (!unitPriceStr || unitPriceStr.startsWith('-')) continue;
    const lineQty = parsePositiveIntText(ln.quantityNum);
    if (lineQty === null) continue;

    // 任一工位已被主行覆盖，或任一工位缺正整数发函需求数量 -> 不可作为主设备拆分，放行
    let scopeQtySum = 0;
    const perItemQtys: number[] = [];
    let splittable = true;
    for (const itemId of o.groupItemIds) {
      if (coveredPrimaryIds.has(itemId)) {
        splittable = false;
        break;
      }
      const q = parsePositiveIntText(scopeQuantityByItemId.get(itemId));
      if (q === null) {
        splittable = false;
        break;
      }
      perItemQtys.push(q);
      scopeQtySum += q;
    }
    if (!splittable || scopeQtySum !== lineQty) continue;

    // 逐工位按原单价复算并校验金额精确守恒
    let amountSum = 0n;
    for (const q of perItemQtys) {
      const partMinor = multiplyDecimalToMinor(String(q), unitPriceStr, minorUnit);
      if (partMinor === null) {
        splittable = false;
        break;
      }
      amountSum += partMinor;
    }
    if (!splittable) continue;
    if (amountSum !== BigInt(ln.supplierLineTotalMinor)) continue;

    throw new BadRequestException(
      `原报第 ${o.order} 项（${ln.supplierItemName || '未填名称'}，数量 ${lineQty}、单价 ${unitPriceStr}）` +
        `已有明确单价且数量与发函工位 ${o.groupCodes.join('、')} 的需求台数之和精确一致，` +
        `必须按发函工位拆分为 ${o.groupCodes.length} 行 allocated 参与单台比价（注明不推定厂家同意单买），` +
        '不得整行保留为合报；若确属非主机本体不可拆分，请填写 keepGroupedReason 说明依据',
    );
  }
}
