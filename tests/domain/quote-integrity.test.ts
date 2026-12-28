import test from 'node:test';
import assert from 'node:assert/strict';
import {originalRegister,verifyCoverage,verifyManual,attachEvidence} from '../../server/domain/quote-integrity';
import type {PublishProposalVersionRequest as Request, QuoteLineDto} from '../../shared/contracts/responses';
const documentId='d28f8f54-1460-43fb-aef7-f5bf693a17c4';
const row={documentId,order:1,location:'第2页',code:null,quantity:'2',unitPrice:'3',amountMinor:'600'};
const raw={documentId,currency:'CNY',minorUnit:2,sha256:'a'.repeat(64),totalMinor:'600',coverTotalMinor:null,
  segments:[{prefix:'第2页',count:2,zeroCount:1}],rows:[row,{...row,order:2,quantity:null,unitPrice:null,amountMinor:'0'}]};
test('仅合价为零的漏行，伪造封面和同额换页均被拦截',()=>{
  assert.deepEqual(originalRegister(raw),raw);
  for(const patch of [{rows:[row]},{coverTotalMinor:'601'},{rows:[{...row,location:'第3页'},raw.rows[1]]},
    {rows:[{...row,quantity:'1'},raw.rows[1]]}])assert.throws(()=>originalRegister({...raw,...patch}));
});
test('整单质保不代替逐台技术依据',()=>{
  const review=Object.fromEntries(['工况用途','数量用备','性能','供货'].map(k=>[k,{basis:'质保',status:'待澄清',issueKey:'a'}]));
  const dto={checks:[{lineNo:1,review}],receipt:{fields:[],origins:[{lineNo:1}],issues:[{issueKey:'a',wholeOffer:true,quoteSection:'commercial'}]}} as unknown as Request;
  assert.throws(()=>verifyCoverage(dto),/待办/);
});
test('历史原行不连续时保留合报显示，拒绝采用',()=>{
  const lines=[{id:'a'}] as QuoteLineDto[];
  assert.match(attachEvidence(lines,{origins:{a:{code:'A/B',order:2,kind:'extra',originalMinor:'100',groupCodes:['A','B']}}})!,/缺行/);
  assert.deepEqual(lines[0].groupCodes,['A','B']);
});
test('手工核对不能接受未定价关系或循环分项',()=>{
  const dto={manualCheck:{rowCount:1,totalMinor:'600'},lines:[{...row,lineNo:1,responseType:'offered',pricingRole:'single_item',supplierLineTotalMinor:'600'}],documentLinks:[{documentId,purposes:['quote']}]} as unknown as Request;
  verifyManual(dto);
  Object.assign(dto.lines[0],{partKind:'split',parentLineNo:1,costMode:'unknown'});
  assert.throws(()=>verifyManual(dto));
  dto.lines[0].costMode='included';
  assert.throws(()=>verifyManual(dto),/循环/);
});

test('停用项仅在核验过的本次凭据中补足原报行号，禁止重复或另漏一行',()=>{
  const lines=[{id:'a'}] as QuoteLineDto[];
  const origins={a:{code:'A',order:2,kind:'matched' as const,originalMinor:'100'}};
  assert.equal(attachEvidence(lines,{origins,verified:true,withdrawnOrder:1}),undefined);
  assert.match(attachEvidence(lines,{origins,verified:true})!,/缺行/);
  assert.match(attachEvidence(lines,{origins,verified:false,withdrawnOrder:1})!,/缺行/);
  assert.match(attachEvidence(lines,{origins,verified:true,withdrawnOrder:2})!,/重复/);
  assert.match(attachEvidence(lines,{origins:{a:{...origins.a,order:3}},verified:true,withdrawnOrder:1})!,/缺行/);
});

import {checkReceipt} from '../../server/domain/receipt';
test('主项不能通过建待办绕过拦截，配套可独立列价、指向主项但不占需求',()=>{
  const pins=[{documentId,page:2}];
  const q={issueKey:'pending',title:'增列',question:'请确认工位',kind:'clarify',group:'supply',blocking:true,
    lineNos:[1],itemIds:[],pins,requirement:'共用件一次',response:'未填编号',impact:'费用未核'};
  const l={lineNo:1,sourceDocumentId:documentId,sourcePageRef:'第2页',supplierItemName:'增列项',pricingRole:'single_item',
    responseType:'offered',itemLinks:[],deviationLevel:'normal',supplierLineTotalMinor:'600'};
  const pack={invitationLock:1,documents:[{id:documentId,pages:2,sha256:raw.sha256,kind:'combined'}],
    origins:[{lineNo:1,order:1,kind:'extra',originalMinor:'600',code:null,note:'无号增列，待核对'}],
    fields:[{id:'one',lineNo:1,group:'supply',label:'增列',value:'未填编号',pins}],suggestions:[],issues:[q]};
  const dto={receipt:pack,lines:[l],documentLinks:[{documentId,purposes:['quote','tech_agreement']}],expectedLockVersion:1,
    idempotencyKey:'case',primaryCorrespondenceId:'in',basedOnScopeCorrespondenceId:'scope',
    checks:[{lineNo:1,review:{供货:{status:'待澄清',issueKey:'pending'}}}]} as unknown as Request;
  assert.throws(()=>checkReceipt(dto),/未对应主项/);
  const origin=dto.receipt!.origins[0];
  origin.partKind='accessory';
  dto.receipt!.issues=[];
  assert.throws(()=>checkReceipt(dto),/配套须指向/);
  origin.accessoryParentCode='A3';
  assert.equal(checkReceipt(dto).origins[0].accessoryParentCode,'A3');
  const forced=structuredClone(dto);
  forced.lines[0].itemLinks=[{projectItemId:documentId,coverageRole:'supply_primary'}];
  assert.throws(()=>checkReceipt(forced));
});

test('清单外另报项：至少命中 1 项本项目设备且绑定厂家待澄清可原单入库；缺待澄清则拦截',()=>{
  const itemA='11111111-1111-4111-8111-111111111111';
  const pins=[{documentId,page:2}];
  const base=(withIssue:boolean):Request=>({
    receipt:{
      invitationLock:1,
      documents:[{id:documentId,pages:2,sha256:raw.sha256,kind:'combined'}],
      origins:[
        {lineNo:1,order:1,kind:'matched',originalMinor:'1000',code:'A1'},
        {lineNo:2,order:2,kind:'previous',partKind:'outside',originalMinor:'600',code:'J2/J4',note:'旧工艺已取消双叶轮搅拌槽，待厂家核减'},
      ],
      fields:[{id:'f1',lineNo:1,group:'supply',label:'供货',value:'含主机',pins}],
      suggestions:[],
      issues:withIssue?[{
        issueKey:'out-of-list-j2j4',title:'原报含旧工艺已取消搅拌槽，待核减重报',
        question:'请扣除旧工艺搅拌槽 6 元并重报新版。',kind:'clarify',scopeKind:'supplier',
        group:'supply',blocking:true,lineNos:[2],itemIds:[],pins,
        requirement:'现行清单已取消双叶轮搅拌槽',response:'原报第2行仍列 J2/J4',impact:'不参与单机比价，须扣除后形成新版',
      }]:[],
    },
    lines:[
      {lineNo:1,sourceDocumentId:documentId,sourcePageRef:'第2页',supplierItemName:'主设备',pricingRole:'single_item',
        responseType:'offered',quantityRaw:'1',quantityNum:'1',unit:'台',unitPriceDecimal:'10',itemLinks:[{projectItemId:itemA,coverageRole:'supply_primary'}],deviationLevel:'normal',supplierLineTotalMinor:'1000'},
      {lineNo:2,sourceDocumentId:documentId,sourcePageRef:'第2页',supplierItemName:'搅拌槽（双叶轮）',pricingRole:'single_item',
        responseType:'offered',quantityRaw:'1',quantityNum:'1',unit:'台',unitPriceDecimal:'6',itemLinks:[],deviationLevel:'normal',supplierLineTotalMinor:'600'},
    ],
    coverTotalMinor:'1600',
    documentLinks:[{documentId,purposes:['quote','tech_agreement']}],
    expectedLockVersion:1,idempotencyKey:'case-ool',primaryCorrespondenceId:'in',basedOnScopeCorrespondenceId:'scope',
    checks:[
      {lineNo:1,review:{
        工况用途:{status:'已核',fieldId:'f1',basis:'已核'},
        数量用备:{status:'已核',fieldId:'f1',basis:'已核'},
        性能:{status:'已核',fieldId:'f1',basis:'已核'},
        供货:{status:'已核',fieldId:'f1',basis:'已核'},
      }},
      {lineNo:2,review:{
        工况用途:{status:'待澄清',issueKey:'out-of-list-j2j4',basis:'清单外旧项'},
        数量用备:{status:'待澄清',issueKey:'out-of-list-j2j4',basis:'待核减'},
        性能:{status:'不适用',basis:'旧项不参评'},
        供货:{status:'待澄清',issueKey:'out-of-list-j2j4',basis:'待扣除'},
      }},
    ],
    original:{
      ...raw,totalMinor:'1600',coverTotalMinor:'1600',
      segments:[{prefix:'第2页',count:2,zeroCount:0}],
      rows:[
        {documentId,order:1,location:'第2页',code:'A1',quantity:'1',unitPrice:'10',amountMinor:'1000'},
        {documentId,order:2,location:'第2页',code:'J2/J4',quantity:'1',unitPrice:'6',amountMinor:'600'},
      ],
    },
  }) as unknown as Request;
  assert.throws(()=>checkReceipt(base(false)),/未对应主项/);
  const okDto=base(true);
  assert.equal(checkReceipt(okDto).origins[1].partKind,'outside');
  verifyOriginal(okDto);
  const attachedLines=[{id:'l1',lineNo:1,itemLinks:[{projectItemId:itemA}]},{id:'l2',lineNo:2,itemLinks:[]}] as QuoteLineDto[];
  assert.equal(attachEvidence(attachedLines,{
    verified:true,
    origins:{
      l1:{order:1,kind:'matched',code:'A1',originalMinor:'1000'},
      l2:{order:2,kind:'previous',partKind:'outside',code:'J2/J4',originalMinor:'600'},
    },
  }),undefined);
  assert.equal(attachedLines[1].partKind,'outside');
});

test('无号跨工位合报允许使用 groupCodes，但原表已有单一编号时禁止借 groupCodes 隐藏',()=>{
  const pins=[{documentId,page:2}];
  const base=(code:string|null):Request=>({
    receipt:{invitationLock:1,documents:[{id:documentId,pages:2,sha256:raw.sha256,kind:'combined'}],
      origins:[{lineNo:1,order:1,kind:'extra',originalMinor:'600',code,note:'电控柜跨工位合报，待拆价',groupCodes:['A1','A2']}],
      fields:[{id:'f1',lineNo:1,group:'supply',label:'电控柜',value:'整套合报',pins}],suggestions:[],issues:[]},
    lines:[{lineNo:1,sourceDocumentId:documentId,sourcePageRef:'第2页',supplierItemName:'电控柜',pricingRole:'single_item',
      responseType:'offered',itemLinks:[],deviationLevel:'normal',supplierLineTotalMinor:'600'}],
    documentLinks:[{documentId,purposes:['quote','tech_agreement']}],expectedLockVersion:1,
    idempotencyKey:'case-group',primaryCorrespondenceId:'in',basedOnScopeCorrespondenceId:'scope',
    checks:[{lineNo:1,review:{供货:{status:'已核',fieldId:'f1'}}}]
  }) as unknown as Request;
  assert.deepEqual(checkReceipt(base(null)).origins[0].groupCodes,['A1','A2']);
  assert.deepEqual(checkReceipt(base('A1/A2')).origins[0].groupCodes,['A1','A2']);
  assert.throws(()=>checkReceipt(base('A1')),/合报须核实原件及各采购编号/);
});

import {verifyOriginal} from '../../server/domain/quote-integrity';
test('同价多工位配套须有不同的上级，逐项量价守恒，总价相同也不能挪价',()=>{
  const pins=[{documentId,page:2}];
  const dto={
    receipt:{invitationLock:1,documents:[{id:documentId,pages:2,sha256:raw.sha256,kind:'combined'}],
      fields:[],issues:[],origins:[],suggestions:[]},lines:[],documentLinks:[{documentId,purposes:['quote','tech_agreement']}],
    expectedLockVersion:1,idempotencyKey:'test-split',primaryCorrespondenceId:'in',basedOnScopeCorrespondenceId:'scope',
    checks:[],original:{...raw,segments:[{prefix:'第2页',count:1,zeroCount:0}],rows:[row]}
  } as unknown as Request;
  for(const lineNo of [1,2]){
    const code='B'+lineNo;
    dto.lines.push({lineNo,sourceDocumentId:documentId,sourcePageRef:'第2页',supplierItemName:'箱体',unit:'个',quantityNum:'1',quantityRaw:'1',
      pricingRole:'single_item',responseType:'offered',itemLinks:[],unitPriceDecimal:'3',deviationLevel:'normal',supplierLineTotalMinor:'300'} as Request['lines'][number]);
    dto.receipt!.origins.push({lineNo,order:1,kind:'extra',originalMinor:'600',code:null,note:'两工位同价',partKind:'accessory',accessoryParentCode:code,
      allocation:{code,by:'我方',basis:'同价各一'}});
    dto.receipt!.fields.push({id:code,lineNo,group:'supply',label:'原报',value:'箱体两件',pins});
    dto.checks!.push({lineNo,review:Object.fromEntries(['工况用途','数量用备','性能','供货'].map(k=>[k,{basis:'同一原报',status:'已核',fieldId:code}]))} as NonNullable<Request['checks']>[number]);
  }
  checkReceipt(dto); verifyOriginal(dto);
  const wrongLink=structuredClone(dto);
  const origin=wrongLink.receipt!.origins[0];
  origin.kind='allocated';
  delete origin.partKind;
  delete origin.accessoryParentCode;
  wrongLink.lines[0].itemLinks=[{projectItemId:documentId,coverageRole:'supply_primary',offeredUnit:'个',offeredQtyNum:'2',offeredQtyRaw:'2'}];
  assert.throws(()=>verifyOriginal(wrongLink),/关联数量/);
  wrongLink.lines[0].itemLinks[0].offeredQtyNum='1';
  assert.throws(()=>verifyOriginal(wrongLink),/关联数量/);
  wrongLink.lines[0].itemLinks[0].offeredQtyRaw='1';
  verifyOriginal(wrongLink);
  dto.lines[0].supplierLineTotalMinor='299';dto.lines[1].supplierLineTotalMinor='301';
  assert.throws(()=>verifyOriginal(dto),/原单价/);
  const second=dto.receipt!.origins[1];
  second.allocation!.code=second.accessoryParentCode='B1';
  assert.throws(()=>checkReceipt(dto),/拆分/);
});

test('P1-A: 缺技术协议改用结构化 issueType="missing_technical_agreement" 把关，无关整单技术待办（含“参数表”字样）不可冒充', () => {
  const pins = [{ documentId, page: 2 }];
  const makeDto = (issues: unknown[]): Request =>
    ({
      receipt: {
        invitationLock: 1,
        documents: [{ id: documentId, pages: 2, sha256: raw.sha256, kind: 'quote' }],
        origins: [{ lineNo: 1, order: 1, kind: 'matched', originalMinor: '600', code: 'EQ-01' }],
        fields: [{ id: 'f1', lineNo: 1, group: 'params', label: '处理能力', value: '10 t/h', pins }],
        suggestions: [],
        issues,
      },
      lines: [
        {
          lineNo: 1,
          sourceDocumentId: documentId,
          sourcePageRef: '第2页',
          supplierItemName: '渣浆泵',
          pricingRole: 'single_item',
          responseType: 'offered',
          itemLinks: [{ projectItemId: documentId, coverageRole: 'supply_primary', offeredQtyNum: '2', offeredUnit: '台' }],
          deviationLevel: 'normal',
          supplierLineTotalMinor: '600',
        },
      ],
      documentLinks: [{ documentId, purposes: ['quote'] }],
      expectedLockVersion: 1,
      idempotencyKey: 'case-missing-tech-with-field',
      primaryCorrespondenceId: 'in',
      basedOnScopeCorrespondenceId: 'scope',
      checks: [
        {
          lineNo: 1,
          review: {
            工况用途: { status: '不适用', basis: '纯报价未载' },
            数量用备: { status: '已核', basis: '2台' },
            性能: { status: '已核', basis: '10 t/h', fieldId: 'f1' },
            供货: { status: '不适用', basis: '纯报价未载' },
          },
        },
      ],
    }) as unknown as Request;

  // 1) 有真实摘录但零待办 -> 拒绝
  assert.throws(() => checkReceipt(makeDto([])), /missing_technical_agreement/);
  // 2) Astra 反例：带“参数表”字样的无关整单技术待办（无 issueType）-> 严禁冒充放行！
  assert.throws(
    () =>
      checkReceipt(
        makeDto([
          {
            issueKey: 'oil',
            kind: 'clarify',
            wholeOffer: true,
            quoteSection: 'technical',
            lineNos: [],
            itemIds: [],
            blocking: true,
            title: '参数表油品牌号',
            requirement: '明确牌号',
            response: '未写',
            question: '请确认参数表所列润滑油牌号。',
            impact: '影响维护',
            pins,
          },
        ]),
      ),
    /missing_technical_agreement/,
  );
  // 3) 非法把 issueType="missing_technical_agreement" 挂在商务待办上 -> 拒绝
  assert.throws(
    () =>
      checkReceipt(
        makeDto([
          {
            issueKey: 'bad-section',
            kind: 'clarify',
            wholeOffer: true,
            quoteSection: 'commercial',
            issueType: 'missing_technical_agreement',
            lineNos: [],
            itemIds: [],
            blocking: true,
            title: '商务挂错标识',
            requirement: '需附协议',
            response: '未附',
            question: '请补齐',
            impact: '影响评审',
            pins,
          },
        ]),
      ),
    /整单技术待办/,
  );
  // 4) 登记带结构化 issueType="missing_technical_agreement" 的整单技术待办 -> 标题文案自由表达亦可放行
  const ok = checkReceipt(
    makeDto([
      {
        issueKey: 'missing-tech-agreement',
        kind: 'clarify',
        wholeOffer: true,
        quoteSection: 'technical',
        issueType: 'missing_technical_agreement',
        lineNos: [],
        itemIds: [],
        blocking: true,
        title: '厂家本轮仅报商务价，待补充正式附件',
        requirement: '需附完整技术说明',
        response: '仅附报价表',
        question: '请尽快补充本轮完整技术说明以便核对',
        impact: '影响性能与供货复核',
        pins,
      },
    ]),
  );
  assert.equal(ok.issues.length, 1);
  assert.equal(ok.issues[0].issueType, 'missing_technical_agreement');
});

test('issues[].fieldId 强校验：合法挂钩放行，悬空或跨栏错链拒绝', () => {
  const pins = [{ documentId, page: 1 }];
  const makeDto = (issues: unknown[]) =>
    ({
      currency: 'CNY',
      minorUnit: 2,
      coverTotalMinor: '10000',
      expectedLockVersion: 1,
      idempotencyKey: 'case-issue-field-id',
      primaryCorrespondenceId: 'in',
      basedOnScopeCorrespondenceId: 'scope',
      documentLinks: [{ documentId, purposes: ['quote', 'tech_agreement'] }],
      lines: [
        {
          lineNo: 1,
          supplierItemName: '浮选机',
          responseType: 'offered',
          pricingRole: 'single_item',
          sourceDocumentId: documentId,
          sourcePageRef: '第1页',
          quantityRaw: '1',
          quantityNum: '1',
          unit: '台',
          supplierLineTotalMinor: '10000',
          deviationLevel: 'normal',
          itemLinks: [
            { projectItemId: documentId, coverageRole: 'supply_primary', offeredQtyNum: '1', offeredUnit: '台' },
          ],
        },
      ],
      receipt: {
        invitationLock: 1,
        documents: [{ id: documentId, kind: 'combined', sha256: raw.sha256, pages: 2 }],
        origins: [{ lineNo: 1, order: 1, code: 'A1', kind: 'matched', originalMinor: '10000' }],
        fields: [
          { id: 'f-comm-pay', lineNo: 0, group: 'line', quoteSection: 'commercial', label: '付款方式', value: '预付95%', pins },
          { id: 'f-motor', lineNo: 1, group: 'aux', label: '电机', value: '37 kW', pins },
        ],
        suggestions: [],
        issues,
      },
      checks: [
        {
          lineNo: 1,
          review: {
            工况用途: { status: '已核', basis: '原件载明', fieldId: 'f-motor' },
            数量用备: { status: '已核', basis: '1台', fieldId: 'f-motor' },
            性能: { status: '已核', basis: '原件载明', fieldId: 'f-motor' },
            供货: { status: '已核', basis: '原件载明', fieldId: 'f-motor' },
          },
        },
      ],
    }) as unknown as Request;

  // 1) 合法整单商务 + 合法设备字段挂钩 -> 放行
  const ok = checkReceipt(
    makeDto([
      {
        issueKey: 'comm-pay',
        wholeOffer: true,
        quoteSection: 'commercial',
        fieldId: 'f-comm-pay',
        kind: 'deviation',
        lineNos: [],
        itemIds: [],
        blocking: false,
        title: '发货前付款比例偏高',
        requirement: '留验收款',
        response: '95%',
        question: '请调整付款比例',
        impact: '资金约束弱',
        pins,
      },
      {
        issueKey: 'dev-motor',
        group: 'aux',
        fieldId: 'f-motor',
        kind: 'clarify',
        lineNos: [1],
        itemIds: [documentId],
        blocking: true,
        title: '缺电机防护等级',
        requirement: 'IP55',
        response: '未写',
        question: '请补充防护等级',
        impact: '影响防护',
        pins,
      },
    ]),
  );
  assert.equal(ok.issues.length, 2);

  // 2) 悬空 fieldId -> 拒绝
  assert.throws(
    () =>
      checkReceipt(
        makeDto([
          {
            issueKey: 'dangling',
            group: 'aux',
            fieldId: 'f-not-exist',
            kind: 'clarify',
            lineNos: [1],
            itemIds: [documentId],
            blocking: true,
            title: '悬空引用',
            requirement: 'IP55',
            response: '未写',
            question: '请补充',
            impact: '影响',
            pins,
          },
        ]),
      ),
    /fieldId/,
  );

  // 3) 整单技术待办跨栏引用商务字段 -> 拒绝
  assert.throws(
    () =>
      checkReceipt(
        makeDto([
          {
            issueKey: 'wrong-section',
            wholeOffer: true,
            quoteSection: 'technical',
            fieldId: 'f-comm-pay',
            kind: 'clarify',
            lineNos: [],
            itemIds: [],
            blocking: false,
            title: '跨栏错链',
            requirement: '技术要求',
            response: '引用错字段',
            question: '请核实',
            impact: '错位',
            pins,
          },
        ]),
      ),
    /fieldId/,
  );
});
