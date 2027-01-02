import { BadRequestException } from '@nestjs/common';
import { z } from 'zod';
import {parseQuantityInput} from './quantity';
import type { QuoteDocumentOrigin, PublishProposalVersionRequest as Request, QuoteLineDto, QuotePlacement } from '@shared/contracts/responses';
import type { QuoteOrigin } from '@shared/review';
import {
  validateGroupIdentityPair,
  validateOriginAndLineGroupIdentity,
} from './group-identity';
import { decimalToMinorBigInt, multiplyDecimalToMinor } from './money';

const money = z.string().regex(/^-?\d{1,22}$/);
const decimal = z.string().regex(/^-?\d{1,20}(?:\.\d{1,12})?$/);
const register = z.object({
  documentId:z.string().uuid(),sha256:z.string().regex(/^[a-f0-9]{64}$/),
  currency:z.string().regex(/^[A-Z]{3}$/),minorUnit:z.number().int().min(0).max(4),
  coverTotalMinor:money.nullable(),totalMinor:money,
  segments:z.array(z.object({prefix:z.string().trim().min(1),count:z.number().int().positive(),
    zeroCount:z.number().int().nonnegative()}).strict()).min(1),
  rows:z.array(z.object({
    order:z.number().int().positive(),code:z.string().trim().min(1).nullable(),
    documentId:z.string().uuid(),location:z.string().trim().min(1).max(500),
    quantity:decimal.nullable(),unitPrice:decimal.nullable(),amountMinor:money.nullable(),
    mathRole:z.enum(['add','included','subtotal','unpriced']).optional(),
  }).strict()).min(1).max(10000),
}).strict();

function requireFact(ok:unknown,msg:string):asserts ok {
  if(!ok) throw new BadRequestException(msg);
}
const normalize=(s:string|null)=>s?.replace(/\s+/g,'')??null;
function units(s?:string|null) {
  if (s == null) return null;
  const value=decimal.safeParse(s);
  requireFact(value.success,'原报数量或单价格式有误，请核对原件');
  return decimalToMinorBigInt(value.data,12);
}

export function originalRegister(input:unknown){
  const parsed=register.safeParse(input);
  requireFact(parsed.success,'缺少独立原表或原表字段有误，请重新核对原件');
  const x=parsed.data;
  let cursor=0;
  for(const s of x.segments){
    const rows=x.rows.slice(cursor,cursor+s.count);
    requireFact(rows.length===s.count && rows.every(r=>r.location.startsWith(s.prefix))
      && rows.filter(r=>r.amountMinor==='0').length===s.zeroCount,'原件版面行数、位置或零值不符');
    cursor+=s.count;
  }
  requireFact(cursor===x.rows.length,'版面清点与原表行数不符');
  let sum=0n;
  for(const [i,r] of x.rows.entries()){
    const role = r.mathRole ?? 'add';
    requireFact(r.order===i+1,'原表行序应连续，保留空号和零合价');
    if(role !== 'subtotal' && r.quantity!=null && r.unitPrice!=null && r.amountMinor!=null)
      requireFact(multiplyDecimalToMinor(r.quantity,r.unitPrice,x.minorUnit)?.toString()===r.amountMinor,'原表第 '+r.order+' 行量价不符，请核实');
    if(role === 'add' && r.amountMinor!==null) sum+=BigInt(r.amountMinor);
  }
  requireFact(x.rows.some(r=>r.documentId===x.documentId)&&x.rows.some(r=>r.amountMinor!=null)
    &&sum===BigInt(x.totalMinor)&&(x.coverTotalMinor===null||sum===BigInt(x.coverTotalMinor)),
    '原表明细、复算合计或厂家总价不符，请先核实');
  return x;
}

const checkEntry=z.object({
  basis:z.string().trim().min(1).max(4000),
  status:z.enum(['不适用','已核','待澄清','偏差']),
  fieldId:z.string().optional(),issueKey:z.string().optional(),
}).strict();
const audit=z.array(z.object({lineNo:z.number().int().positive(),review:z.object({
  工况用途:checkEntry,数量用备:checkEntry,性能:checkEntry,供货:checkEntry,
}).strict()}).strict()).min(1);

export function verifyCoverage(dto:Request){
  const checks=audit.safeParse(dto.checks), pack=dto.receipt;
  requireFact(checks.success && pack?.issues,'缺少逐行审查和问题清单');
  const originsByLineNo=new Map(pack.origins.map(o=>[o.lineNo,o]));
  const linesByLineNo=new Map((dto.lines ?? []).map(l=>[l.lineNo,l]));
  const remaining=new Set(pack.origins.map(o=>o.lineNo));
  const fields=new Map(pack.fields.map(f=>[f.id,f]));
  const issues=new Map(pack.issues.map(q=>[q.issueKey,q]));
  const hasTechDoc=Boolean(dto.documentLinks?.some(d=>Array.isArray(d.purposes)&&d.purposes.includes('tech_agreement')));
  const wholeTechKeys=new Set(['工况用途','性能','供货']);
  for(const {lineNo,review} of checks.data){
    requireFact(remaining.delete(lineNo),'审查行重复或未对应原报');
    requireFact(Object.values(review).some(v=>v.status!=='不适用'),'须核实实际供货或明确疑问');
    const origin=originsByLineNo.get(lineNo);
    const line=linesByLineNo.get(lineNo);
    const isExemptNonEquipmentRow =
      Boolean(origin && ['fee','reference','zero'].includes(origin.kind)) ||
      Boolean(line && ['separate_fee','discount','info_breakdown'].includes(line.pricingRole));
    if (!isExemptNonEquipmentRow) {
      requireFact(
        review['数量用备'].status !== '不适用',
        '第 ' + lineNo + ' 行实际设备必须逐行核实「数量用备」，不得填「不适用」',
      );
      requireFact(
        ['工况用途', '性能', '供货'].some((k) => review[k as '工况用途' | '性能' | '供货'].status !== '不适用'),
        '第 ' + lineNo + ' 行实际设备不可将「工况用途/性能/供货」全部填「不适用」，缺技术协议时须挂接整单技术待办',
      );
    }
    for(const [key,v] of Object.entries(review)){
      if(v.status==='不适用') continue;
      if(v.status==='已核'){
        if (key === '数量用备' && !v.fieldId) {
          // 缺技术协议的纯报价单可在核实报价表数量/单位后直接标「数量用备=已核」，无须为取 fieldId 强造假技术摘录
          requireFact(
            Boolean(line && (line.quantityNum != null || line.quantityRaw?.trim()) && line.sourceDocumentId && line.sourcePageRef?.trim()),
            '第 ' + lineNo + ' 行数量用备已核缺少报价原行数量或原件出处',
          );
          continue;
        }
        if (isExemptNonEquipmentRow && key === '供货' && !v.fieldId) {
          requireFact(
            Boolean(line && line.sourceDocumentId && line.sourcePageRef?.trim()),
            '第 ' + lineNo + ' 行费用/参考行缺少原件出处',
          );
          continue;
        }
        const f=fields.get(v.fieldId??'');
        requireFact(
          f &&
            (f.lineNo===lineNo || (!hasTechDoc && f.lineNo===0 && wholeTechKeys.has(key) && f.quoteSection!=='commercial')) &&
            f.pins.length &&
            f.value.trim(),
          '已核项缺少对应原文证据',
        );
      }else{
        const q=issues.get(v.issueKey??'');
        requireFact(
          q &&
            (q.wholeOffer
              ? !hasTechDoc && q.quoteSection==='technical' && q.issueType==='missing_technical_agreement' && wholeTechKeys.has(key)
              : q.lineNos.includes(lineNo)) &&
            (v.status!=='偏差'||q.kind==='deviation'),
          '澄清或偏差未进入对应待办',
        );
      }
    }
  }
  requireFact(!remaining.size,'有报价行未审查');
  return checks.data;
}

export function verifyOriginal(dto:Request){
  const x=originalRegister(dto.original), pack=dto.receipt;
  requireFact(pack && !dto.manualCheck,'自动录入须附原表和提炼记录');
  const cut=dto.withdrawnItem;
  if(cut!==undefined){
    const parsed=z.object({order:z.number().int().positive(),code:z.string().trim().min(1),
      baseLineId:z.string().uuid(),amountMinor:money,sha256:z.string().length(64)}).strict().safeParse(cut);
    requireFact(parsed.success && parsed.data.code===cut.code && dto.publishMode==='internal_revision'
      && dto.baseVersionId && dto.recordChangeReason==='entry_correction' && dto.reviewDecision?.trim()
      && dto.recordChangeNote?.trim() && dto.coverTotalMinor===null,'仅可按采购员明确意见更正本版停用项');
    const row=x.rows[cut.order-1];
    requireFact(row && x.rows.length>1 && cut.sha256===x.sha256 && row.documentId===x.documentId
      && (!row.code || normalize(row.code)===cut.code) && row.amountMinor===cut.amountMinor
      && BigInt(cut.amountMinor)>0n && !pack.origins.some(o=>o.order===cut.order)
      && pack.origins.length===x.rows.length-1 && pack.origins.every(o=>['matched','reviewed'].includes(o.kind)),
      '停用项与原件不符或仍计入报价');
    const subtotal=dto.lines.reduce((sum,l)=>{
      if (l.responseType !== 'offered' || ['info_breakdown','included_in_line'].includes(l.pricingRole)) return sum;
      if (l.pricingRole === 'free_of_charge' && l.supplierLineTotalMinor == null) return sum;
      const amount=money.safeParse(l.supplierLineTotalMinor);
      requireFact(amount.success,'更正后第 '+l.lineNo+' 行合价格式有误，请核对原件');
      return sum+BigInt(amount.data);
    },0n);
    requireFact(subtotal+BigInt(cut.amountMinor)===BigInt(x.totalMinor),'本次小计加停用项与原件不符');
  }
  requireFact(x.currency===(dto.currency??'CNY')&&x.minorUnit===(dto.minorUnit??2)
    &&(cut!==undefined||x.coverTotalMinor===(dto.coverTotalMinor??null)),'原报币种、精度或封面总额被改变');
  requireFact(pack.documents.some(d=>d.id===x.documentId&&d.sha256===x.sha256)
    && dto.documentLinks?.some(d=>d.documentId===x.documentId&&d.purposes.includes('quote')),'原表未绑定报价原件');
  verifyCoverage(dto);
  const lines=new Map(dto.lines.map(l=>[l.lineNo,l]));
  const groups=new Map<number,typeof pack.origins>();
  for(const o of pack.origins){
    const row=x.rows[o.order-1];
    const line=lines.get(o.lineNo);
    requireFact(row&&normalize(o.code)===normalize(row.code)&&row.amountMinor===o.originalMinor&&
      row.documentId===line?.sourceDocumentId&&row.location===line?.sourcePageRef,'原表第 '+o.order+' 行编号、金额或文件不符');
    const groupPair = validateOriginAndLineGroupIdentity({
      label: '原表第 ' + o.order + ' 行',
      originKind: o.kind,
      originPartKind: o.partKind,
      originGroupCodes: o.groupCodes,
      originGroupItemIds: o.groupItemIds,
      linePartKind: line?.partKind,
      lineItemLinksLength: line?.itemLinks?.length ?? 0,
      lineGroupCodes: line?.groupCodes,
      lineGroupItemIds: line?.groupItemIds,
    });
    requireFact(groupPair.ok, groupPair.ok ? '' : groupPair.error);
    const g=groups.get(o.order)??[];g.push(o);groups.set(o.order,g);
  }
  for(const row of x.rows){
    if(cut?.order===row.order)continue;
    if((row.mathRole ?? 'add') === 'subtotal') continue;
    const g=groups.get(row.order);
    requireFact(g?.length,'缺原表第 '+row.order+' 行，整份暂停');
    let qty=0n;
    for(const o of g){
      const line=lines.get(o.lineNo)!;
      const rawQty=parseQuantityInput(line.quantityRaw,line.unit).quantityNum;
      const q=units(line.quantityNum);
      requireFact(rawQty===null || units(rawQty)===q,'原报数量文字与数值不符');
      const allowIncludedNullUnit =
        (line.pricingRole === 'included_in_line' || line.pricingRole === 'info_breakdown') &&
        line.unitPriceDecimal === null &&
        ((row.mathRole ?? 'add') === 'included' || row.unitPrice === null || units(row.unitPrice) === 0n);
      requireFact(
        (q===null)===(row.quantity===null) &&
        (allowIncludedNullUnit || units(line.unitPriceDecimal)===units(row.unitPrice)),
        '第 '+row.order+' 行单价或数量空值变化',
      );
      if(g.length>1){
        const first=lines.get(g[0].lineNo)!;
        if (o.kind==='allocated') {
          const link=line.itemLinks[0];
          const raw=link && parseQuantityInput(link.offeredQtyRaw,link.offeredUnit).quantityNum;
          requireFact(link && line.itemLinks.length===1 && units(link.offeredQtyNum??raw)===q &&
            (raw==null || units(raw)===q) && link.offeredUnit===line.unit,
            '原表第 '+row.order+' 行拆分后工位关联数量或单位与报价不符');
        }
        requireFact(line.supplierItemName===first.supplierItemName && line.supplierSpecText===first.supplierSpecText &&
          line.unit===first.unit && q!=null && q>0n && q%1000000000000n===0n && line.quantityNum &&
          line.unitPriceDecimal && multiplyDecimalToMinor(line.quantityNum,line.unitPriceDecimal,x.minorUnit)?.toString()===line.supplierLineTotalMinor,
          '原表第 '+row.order+' 行拆分需同品、同单位、整件，逐项按原单价核算');
      }
      qty+=q??0n;
    }
    requireFact(qty===(units(row.quantity)??0n),'原表第 '+row.order+' 行数量不符');
  }
  for(const o of pack.origins){
    if(o.partKind && ['additional','optional'].includes(o.costMode??''))
      requireFact(o.kind==='fee','单独计费的厂家分项须明确主机和是否必配');
  }
  requireFact(!pack.origins.some(o=>o.costMode==='unknown'),'计价范围未定，请先核实整份报价');
  return x;
}

// SQL checks the actual allocated number after idempotent replay. Legacy requests
// may omit both optimistic predecessor and change note, even when replaying v2.
export function verifyVersionSource(dto: Request) {
  // Older successful writes had no predecessor field. A keyed commit still goes
  // through the complete payload-hash comparison and post-replay SQL checks.
  const legacyShape = dto.publishMode === 'internal_revision'
    ? Boolean(dto.baseVersionId && !dto.receipt)
    : dto.triggerType === 'supplier_voluntary_revision' && Boolean(dto.requestId);
  if (legacyShape && dto.expectedPreviousVersionId === undefined &&
      dto.idempotencyKey?.trim() && dto.previewReceipt !== true) return;
  if (dto.publishMode === 'internal_revision') {
    requireFact(dto.baseVersionId && dto.recordChangeNote?.trim(), '更正需原版和说明');
    return;
  }
  if (dto.triggerType === 'supplier_voluntary_revision') {
    requireFact(dto.primaryCorrespondenceId && dto.basedOnScopeCorrespondenceId &&
      dto.requestId == null && !dto.answeredClarificationIds?.length && dto.expectedPreviousVersionId !== null,
      '厂家主动更新须关联本轮主来件及范围，不能代替澄清回复');
  }
  if (dto.expectedPreviousVersionId || dto.triggerType === 'supplier_voluntary_revision') {
    requireFact(dto.recordChangeNote?.trim(), '请填写本版变更说明 recordChangeNote');
  }
}

export function verifyManual(dto:Request){
  verifyVersionSource(dto);
  requireFact(
    Array.isArray(dto?.lines) &&
      dto.lines.every((l) => Boolean(l) && typeof l === 'object' && !Array.isArray(l)),
    '请填写合法的报价明细',
  );
  const c=dto.manualCheck;
  requireFact(dto.withdrawnItem===undefined&&!dto.original&&!dto.receipt&&!dto.reviewDecision&&!dto.checks&&c&&Number.isSafeInteger(c.rowCount)
    &&c.rowCount>0&&money.safeParse(c.totalMinor).success,
    '请按原件独立核对原表行数（>=1）和总额，未核清先存草稿');
  requireFact(
    Array.isArray(dto.documentLinks) &&
      dto.documentLinks.some((d) => Boolean(d) && typeof d === 'object' && Array.isArray(d.purposes) && d.purposes.includes('quote')),
    '正式报价须关联厂家原件',
  );
  const lines=new Map(dto.lines.map(l=>[l.lineNo,l]));
  const allSeenIds=new Set<string>();
  const pass1SupplyHostIds=new Set<string>();
  const SUPPLY_HOST_ROLES=new Set(['single_item','bundle_total','free_of_charge']);
  const VALID_FEE_MODES=new Set(['independent','mandatory','optional']);
  for (const l of dto.lines) {
    if (!l || typeof l.id !== 'string') continue;
    const tid = l.id.trim();
    requireFact(!(l.id.length > 0 && !tid), '报价明细行 id 不可为空白字符串');
    if (!tid) continue;
    requireFact(!allSeenIds.has(tid), '报价明细行 id 不可重复');
    allSeenIds.add(tid);
    const role = typeof l.pricingRole === 'string' ? l.pricingRole.trim() : '';
    const resp = typeof l.responseType === 'string' ? l.responseType.trim() : '';
    if (resp === 'offered' && SUPPLY_HOST_ROLES.has(role)) pass1SupplyHostIds.add(tid);
  }
  let sum=0n;
  for(const [i,l] of dto.lines.entries()){
    requireFact(Boolean(l) && (l.itemLinks === undefined || Array.isArray(l.itemLinks)),'报价行结构异常');
    requireFact(lines.size===dto.lines.length && lines.has(i+1),'明细行序不完整');
    const ownId = typeof l.id === 'string' ? l.id.trim() : '';
    const lineRole = typeof l.pricingRole === 'string' ? l.pricingRole.trim() : '';
    const lineResp = typeof l.responseType === 'string' ? l.responseType.trim() : '';
    const feeMode = typeof l.feeBindingMode === 'string' ? l.feeBindingMode.trim() : undefined;
    if (l.feeBindingMode !== undefined && l.feeBindingMode !== null) {
      requireFact(typeof l.feeBindingMode === 'string' && VALID_FEE_MODES.has(feeMode!), '费用绑定方式 feeBindingMode 不合法');
    }
    if (lineRole === 'single_item' && Array.isArray(l.itemLinks)) {
      const supplyIds = new Set(
        l.itemLinks
          .filter((lk) => !lk.coverageRole || lk.coverageRole === 'supply_primary' || lk.coverageRole === 'supply_included')
          .map((lk) => lk.projectItemId),
      );
      requireFact(supplyIds.size <= 1, '单项报价行不可同时供货关联多台设备，请改用整套报价或拆分明细行');
    }
    if (typeof l.requiredWithQuoteLineId === 'string') {
      const reqId = l.requiredWithQuoteLineId.trim();
      requireFact(!(l.requiredWithQuoteLineId.length > 0 && !reqId), '必配费绑定目标不可为空白字符串');
      if (reqId) {
        requireFact(ownId.length > 0, '设置必配费绑定目标的报价行必须提供非空自身 id');
        requireFact(
          lineRole !== 'included_in_line' && reqId !== ownId && pass1SupplyHostIds.has(reqId),
          '必配费绑定目标须为本版有效供货承价主机行，不可指向费用行、已含子项或不存在的行',
        );
      }
    }
    if (typeof l.includedInQuoteLineId === 'string') {
      const incId = l.includedInQuoteLineId.trim();
      requireFact(!(l.includedInQuoteLineId.length > 0 && !incId), '已含归属主机行不可为空白字符串');
      if (incId) {
        requireFact(incId !== ownId && pass1SupplyHostIds.has(incId), '已含子项须指向本版有效供货承价主机行');
      }
    }
    if (lineRole === 'included_in_line') {
      const incId = typeof l.includedInQuoteLineId === 'string' ? l.includedInQuoteLineId.trim() : '';
      requireFact(incId.length > 0 && incId !== ownId && pass1SupplyHostIds.has(incId), '已含子项必须指定本版有效供货承价主机行');
    }
    if (
      lineResp === 'offered' &&
      lineRole === 'separate_fee' &&
      feeMode === 'mandatory' &&
      !(typeof l.requiredWithQuoteLineId === 'string' && l.requiredWithQuoteLineId.trim()) &&
      l.parentLineNo == null &&
      !(l.itemLinks?.length) &&
      !(l.groupCodes?.length)
    ) {
      requireFact(false, '必配费用必须指定归属主机、上级行或关联设备，不可无归属悬空');
    }
    const manualGroupRes = validateGroupIdentityPair({
      label: `第 ${l.lineNo} 行`,
      groupCodes: l.groupCodes,
      groupItemIds: l.groupItemIds,
      partKind: l.partKind,
      itemLinksLength: l.itemLinks?.length ?? 0,
    });
    requireFact(manualGroupRes.ok, manualGroupRes.ok ? '' : manualGroupRes.error);
    if(l.groupCodes?.length)requireFact(!l.partKind&&!(l.itemLinks?.length)&&l.groupCodes.length>=2&&
      new Set(l.groupCodes).size===l.groupCodes.length&&lineRole==='single_item'&&lineResp==='offered',
      '合报须选择多个不同的发函编号，合计只保留一次');
    if (l.accessoryParentCode !== undefined && l.accessoryParentCode !== null) {
      requireFact(typeof l.accessoryParentCode === 'string', '配套指向异常');
    }
    const accessory=l.partKind==='accessory' && l.parentLineNo==null;
    requireFact(!l.accessoryParentCode || (accessory && l.accessoryParentCode.trim()),'配套指向异常');
    if(accessory){
      requireFact(typeof l.accessoryParentCode === 'string' && l.accessoryParentCode.trim(),'配套须指向发函工位');
      requireFact(!l.costMode && !l.groupCodes?.length && !(l.itemLinks?.length) &&
        !l.requiredWithQuoteLineId && !l.includedInQuoteLineId && (feeMode??'independent')==='independent' &&
        lineRole==='single_item' && lineResp==='offered','配套不能另占需求或重复计费');
    } else if (l.partKind === 'outside') {
      requireFact(
        !l.parentLineNo &&
          !l.costMode &&
          !l.groupCodes?.length &&
          !(l.itemLinks?.length) &&
          !l.requiredWithQuoteLineId &&
          !l.includedInQuoteLineId &&
          !l.accessoryParentCode,
        '清单外另报项不得关联需求、上级行、合报或费用绑定',
      );
    } else if (l.partKind||l.parentLineNo!=null||l.costMode){
      requireFact(['split','accessory'].includes(l.partKind??'')&&l.parentLineNo&&
        ['included','additional','optional'].includes(l.costMode??''),'厂家分项须明确来源、上级和计价');
      const seen=new Set([l.lineNo]);let host=l;
      while(host.parentLineNo!=null){
        const next=lines.get(host.parentLineNo);
        requireFact(next&&!seen.has(next.lineNo),'上级缺失或循环关联');
        seen.add(next.lineNo);host=next;
      }
      if(l.costMode==='included') requireFact(['included_in_line','info_breakdown'].includes(lineRole),'已含明细不可重复计价');
      else requireFact(lineRole==='separate_fee'&&Boolean(host.id?.trim())&&(l.requiredWithQuoteLineId?.trim()??'')===host.id!.trim()&&
       feeMode===(l.costMode==='additional'?'mandatory':'optional'),'另列费用须关联所属主机及计价方式');
    }
    if(lineResp!=='offered'||['included_in_line','info_breakdown'].includes(lineRole))continue;
    const a=lineRole==='free_of_charge'?'0':l.supplierLineTotalMinor;
    requireFact(a!=null&&money.safeParse(a).success,'缺少原报合价');
    const qty=l.quantityNum??parseQuantityInput(l.quantityRaw,l.unit).quantityNum;
    if(qty&&l.unitPriceDecimal){
      requireFact(decimal.safeParse(qty).success&&decimal.safeParse(l.unitPriceDecimal).success,'原报数量或单价格式有误，请核对原件');
      requireFact(multiplyDecimalToMinor(qty,l.unitPriceDecimal,dto.minorUnit??2)===BigInt(a),'原报量价不符');
    }
    sum+=BigInt(a);
  }
  requireFact(sum===BigInt(c.totalMinor)&&(dto.coverTotalMinor==null||dto.coverTotalMinor===c.totalMinor),'明细与原件合计不符，请先核实');
}

type IssueScope={whole?:boolean;level:'major_deviation'|'pending_clarify';lineIds?:string[];itemIds?:string[]};
export type VersionEvidence = {
  snapshotFields?: import('@shared/review').ReviewField[];
  documentOrigins?: QuoteDocumentOrigin[];
  withdrawnOrder?: number;
  issues?: IssueScope[] | null;
  origins?: Record<string, QuoteOrigin>;
  verified?: boolean;
  integrityHold?: string | null;
  placement?: Record<string, QuotePlacement>;
};
export function attachEvidence(lines:QuoteLineDto[],proof?:VersionEvidence){
  const orders=new Set<number>();
  const level=(arr:IssueScope[])=>arr.some(q=>q.level==='major_deviation')?'major_deviation':arr.length?'pending_clarify':null;
  const issues=proof?.issues??[];
  const whole=level(issues.filter(q=>q.whole));
  for(const line of lines){
    line.wholeOfferIssueLevel=whole;
    line.ownIssueLevel=level(issues.filter(q=>!q.whole && (q.lineIds?.includes(line.id) ||
      q.itemIds?.some(id=>line.itemLinks.some(l=>l.projectItemId===id)))));
    const o=proof?.origins?.[line.id];
    if(o) {
      orders.add(o.order);
      line.sourceRowOrder=o.order;
      if(o.kind==='allocated') line.allocatedByBuyer=true;
    }
    const p=o??proof?.placement?.[line.lineNo];
    if(!p) continue;
    if(p.groupCodes)line.groupCodes=p.groupCodes;
    if(p.groupItemIds)line.groupItemIds=p.groupItemIds;
    if(p.partKind && p.partKind!=='outside'){
      line.partKind=p.partKind;line.accessoryParentCode=p.accessoryParentCode;line.parentLineNo=p.parentLineNo;line.costMode=p.costMode;
    } else if (
      !line.itemLinks?.length &&
      !p.groupCodes?.length &&
      !p.parentLineNo &&
      !p.accessoryParentCode &&
      (p.partKind === 'outside' || ('kind' in p && (p.kind === 'extra' || p.kind === 'previous')))
    ) {
      line.partKind = 'outside';
    }
  }
  if(proof?.verified && proof.withdrawnOrder){
    if(orders.has(proof.withdrawnOrder))return '停用项重复计价，暂停比价和锁定';
    orders.add(proof.withdrawnOrder);
  }
  if(orders.size&&(!orders.has(1)||Math.max(...orders)!==orders.size))return '原报价缺行，暂停比价和锁定';
  if(!proof?.verified && proof?.origins)return '历史录入未核完整原表，暂停比价和锁定';
  if(proof?.integrityHold)return proof.integrityHold;
  return undefined;
}
