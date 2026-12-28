import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ReviewTask } from '../../shared/review';
import { activeTasksForQuoteLine, buildOutboundCopyText, buildOutboundLetterItems,
  canSelectForOutbound, sortTasksForWorkbench } from '../../client/src/pages/workbench/review-tasks';
import { buildQuoteLineHierarchy } from '../../client/src/pages/workbench/quote-origin';
import type { QuoteLineDto } from '../../shared/api.interface';

const task = (kind:string): ReviewTask => ({
  id:kind, status:'open', question:kind, scopeKind:kind==='internal'?'internal_decision':'supplier',
  context:{kind, versionId:'v',lineIds:['a','b'],itemIds:['c'],itemCodes:['A3','A4'],blocking:true},refs:[],
} as unknown as ReviewTask);

test('一个跨行问题只算一次，原报价行和受影响设备都能定位，另一版隔离',()=>{
  const t=task('clarify');
  for(const id of ['a','b','third']){
    const l={id,itemLinks:id==='third'?[{projectItemId:'c'}]:[]} as QuoteLineDto;
    assert.equal(activeTasksForQuoteLine([t,t],'v',l).length,1);
    assert.equal(activeTasksForQuoteLine([t],'v2',l).length,0);
  }
});

test('同组偏差优先，内部问题不能勾选、复制或带入函件',()=>{
  const tasks=['clarify','internal','deviation'].map(task);
  assert.equal(sortTasksForWorkbench(tasks)[0].id,'deviation');
  const other = {...task('clarify'), id:'other', context:{...tasks[0].context!,itemIds:['d']}};
  assert.deepEqual(sortTasksForWorkbench([other,tasks[0],tasks[2]]).map(t=>t.id),['deviation','clarify','other']);
  assert.equal(canSelectForOutbound(tasks[1]),false);
  assert.doesNotMatch(buildOutboundCopyText(tasks,{supplierName:'A',roundNo:1}),/internal/);
  assert.deepEqual(buildOutboundLetterItems(tasks,{}).map(x=>x.request),['clarify','deviation']);
});

test('厂家在配套下继续分解，范围外单列，原报行序保留',()=>{
  const lines=['a','b','c','d'].map((id,i)=>({id,lineNo:i+1}) as QuoteLineDto);
  const common={kind:'fee' as const,order:1,code:null,originalMinor:'100'};
  const tree=buildQuoteLineHierarchy(lines,{
    b:{...common,partKind:'accessory',parentLineNo:1},
    c:{...common,partKind:'split',parentLineNo:2},
    d:{...common,partKind:'outside',kind:'extra'},
  });
  assert.equal(tree.roots.length,1);
  assert.equal(tree.outside.length,1);
  assert.deepEqual(tree.ancestorsByLineId.get('c'),['a','b']);
});

import { quoteEquipment } from '../../client/src/pages/workbench/equipment-tree';
import { hydrateManualLineRelations, serializeManualLineRelations, explainPrice, originHierarchyMeta } from '../../client/src/pages/workbench/quote-origin';
test('历史未归属配套可回看，新配套挂在工位下不占需求，草稿往返保留',()=>{
  const lines = ['x','y'].map((id,i)=>({id,lineNo:i+1,itemLinks:[],partKind:'accessory',
    pricingRole:'single_item',responseType:'offered',supplierLineTotalMinor:'500',
    accessoryParentCode:i?'A3':undefined})) as unknown as QuoteLineDto[];
  const tree=quoteEquipment(lines,[{id:'a',itemCode:'A3',itemKind:'demand'}] as Parameters<typeof quoteEquipment>[1],undefined,[]);
  assert.equal(tree.originals.length,0);
  assert.equal(tree.roots.find(n=>n.item?.id==='a')?.children[0]?.line?.id,'y');
  assert.equal(tree.roots.filter(n=>n.line?.id==='x').length,1);
  assert.equal(originHierarchyMeta(undefined,lines[0]).partLabel,'配套待归属');
  assert.equal(originHierarchyMeta(undefined,lines[1]).partLabel,'厂家配套');
  assert.equal(explainPrice(lines[0],lines,undefined,String).unresolved,false);
  const hydrated=hydrateManualLineRelations(lines,['x','y']);
  const result=serializeManualLineRelations(hydrated.map((r,i)=>({...r,localKey:lines[i].id,
    simpleKind:'single_item' as const,feeBindingMode:'independent' as const})));
  assert.deepEqual(result.relations.map(r=>[r.partKind,r.accessoryParentCode]),[['accessory',undefined],['accessory','A3']]);
});

import {
  outboundBatch,
  canVerifyTask,
  findTaskOutboundCorrespondenceId,
  getTaskPins,
} from '../../client/src/pages/workbench/review-tasks';
import { validateReviewCommandInput } from '../../server/domain/sourcing-validation';
test('同厂同轮合函，问题去重，内部、已发、已答不重复带入，待发可直核、已发锁定',()=>{
  const t={...task('clarify'),invitationId:'a',roundNo:1,supplierId:'v',projectId:'p'};
  const closed={...t,status:'resolved' as const,id:'old'};
  const replied={...t,status:'replied_pending_verify' as const,id:'got'};
  const pending={...t,status:'sent' as const,id:'sent',refs:[{id:'r1',refRole:'outbound_correspondence' as const,correspondenceId:'corr-out-1'}]};
  const list=[t,task('internal'),t,closed,replied,pending];
  assert.deepEqual(outboundBatch(list),[t]);
  assert.equal(buildOutboundLetterItems(list,{notes:{[t.id]:'新问法'}})[0].request,'新问法');
  assert.equal(canVerifyTask(t),true);
  assert.equal(canVerifyTask(pending),false);
  assert.equal(canVerifyTask(replied),true);
  assert.equal(canVerifyTask(closed),false);
  assert.equal(canVerifyTask(task('internal')),true);
  assert.equal(findTaskOutboundCorrespondenceId(pending),'corr-out-1');
  for(const patch of [{invitationId:'b'},{supplierId:'other'},{roundNo:2},{projectId:'q'}])
    assert.deepEqual(buildOutboundLetterItems([t,{...t,id:'x',...patch}],{}),[]);
  const a={documentId:'quote',page:5};
  assert.equal(getTaskPins({...t,context:{...t.context!,pins:[a,a,{...a,page:7},{...a,documentId:'tech',page:32}]}}).length,3);
  const edited = validateReviewCommandInput({
    action: 'edit_task',
    invitationId: '11111111-1111-4111-8111-111111111111',
    versionId: '',
    lineId: '',
    expectedLockVersion: 2,
    idempotencyKey: 'edit-1',
    taskId: '22222222-2222-4222-8222-222222222222',
    expectedTaskLockVersion: 1,
    question: '更新后的偏差说明',
    scopeKind: 'supplier',
    kind: 'deviation',
    blocking: true,
  });
  assert.equal(edited.action, 'edit_task');
  const created = validateReviewCommandInput({
    action: 'task',
    invitationId: '11111111-1111-4111-8111-111111111111',
    versionId: '33333333-3333-4333-8333-333333333333',
    lineId: '44444444-4444-4444-8444-444444444444',
    expectedLockVersion: 2,
    idempotencyKey: 'task-1',
    scopeKind: 'supplier',
    question: '溢流固含未达标',
    context: {
      versionId: '33333333-3333-4333-8333-333333333333',
      lineId: '44444444-4444-4444-8444-444444444444',
      group: 'params',
      kind: 'deviation',
      blocking: true,
      fieldId: 'w3-overflow',
      pins: [],
    },
  });
  assert.equal(created.action, 'task');
});

import { taskIssueText } from '../../client/src/pages/workbench/review-tasks';

test('设备问题给出实际疑点，保留可疑单位和不确定性，不把未单列说成缺供',()=>{
  const render=(title:string,response:string)=>taskIssueText({context:{title,response},question:'核对'} as ReviewTask);
  assert.equal(render('装球量的计量单位待确认','技术文件标最大48 kg、推荐46 kg'),'装球量标为最大48 kg、推荐46 kg，单位待核');
  assert.equal(render('气源是否已含','报价列离合器，未单列气源'),'报价列离合器，未单列气源，是否含价？');
  assert.equal(render('进料上限少20 mm','协议写480 mm'),'进料上限少20 mm');
  assert.equal(render('单独采购时的价格适用性','两项合报'),'单独采购时，原单价是否适用？');
});
