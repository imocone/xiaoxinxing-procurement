import test from 'node:test';
import { z } from 'zod';
import { handleQuoteGet, QuoteGetOutput } from '@server/mcp/handlers/evaluation.handler';
import { handleInquiryWorkspace, InquiryWorkspaceOutput } from '@server/mcp/handlers/sourcing.handler';
import assert from 'node:assert/strict';
import { createRequire, registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import { transformSync } from '@swc/core';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { validateDocumentLinksInput, validatePublishProposalBodyStructure, validateUpdateIdentity } from '../../server/domain/dto-validation';
import { originalRegister, verifyVersionSource, verifyManual, verifyOriginal } from '../../server/domain/quote-integrity';
import { checkReceipt } from '../../server/domain/receipt';
import { isCorrespondenceEventType } from '../../shared/contracts/enums';
import type { PublishProposalVersionRequest } from '../../shared/contracts/responses';

const proposal = randomUUID();
const basis = randomUUID();
const primary = randomUUID();
const predecessor = randomUUID();
const documentId = randomUUID();
const documentLinks = [{ documentId, purposes: ['tech_agreement'] }];
const update = {
  eventType:'supplier_update',direction:'inbound',expectedLockVersion:3,targetProposalId:proposal,
  basedOnScopeId:basis,summary:'补交技术参数',documentLinks,idempotencyKey:randomUUID(),
};

test('厂家主动更新须明确方案和范围，用邀请锁登记，不能伪装成要求回复或二级补件',()=>{
  assert.ok(isCorrespondenceEventType(update.eventType));
  assert.deepEqual(validateUpdateIdentity(update).value,{targetProposalId:proposal,basedOnScopeId:basis,expectedLockVersion:3});
  for(const invalid of [
    {direction:'outbound'},{deliveryStatus:'cancelled'},{requestId:basis},{targetProposalId:''},
    {targetProposalId:null},{basedOnScopeId:'bad'},{basedOnScopeId:undefined},{summary:'\t'},
    {answeredClarificationIds:[randomUUID()]},{documentLinks:[]},{documentLinks:null},{idempotencyKey:' '},
    {expectedLockVersion:undefined},{expectedLockVersion:'3'},{expectedLockVersion:0},{supplementTo:primary},
    {eventType:'follow_up'},
  ]) assert.equal(validateUpdateIdentity({...update,...invalid}).ok,false,JSON.stringify(invalid));
  assert.equal(validateDocumentLinksInput([...documentLinks,...documentLinks]).ok,false);
  const supplement={...update,eventType:'inbound_files',supplementTo:primary,targetProposalId:undefined,basedOnScopeId:undefined};
  assert.equal(validateUpdateIdentity(supplement).ok,true);
  assert.equal(validateUpdateIdentity({...supplement,expectedLockVersion:null}).ok,false);
  assert.equal(validateUpdateIdentity({...supplement,requestId:basis,expectedLockVersion:undefined}).ok,true);
});

test('前版未传保留旧请求结构，显式 null 仅期望首报，非法并发字段不能降级为省略',()=>{
  const parse=(patch:object)=>validatePublishProposalBodyStructure({lines:[],...patch});
  const legacy=parse({});
  assert.ok(legacy.ok);
  assert.ok(!('expectedPreviousVersionId' in legacy.value) && !('expectedInvitationLockVersion' in legacy.value));
  assert.equal(parse({expectedPreviousVersionId:null}).value?.expectedPreviousVersionId,null);
  assert.equal(parse({expectedPreviousVersionId:predecessor.toUpperCase()}).value?.expectedPreviousVersionId,predecessor);
  assert.equal(parse({expectedInvitationLockVersion:5}).value?.expectedInvitationLockVersion,5);
  for(const value of ['',123,{},'   ','invalid']) assert.equal(parse({expectedPreviousVersionId:value}).ok,false);
  for(const value of [0,-1,'2',null,Infinity,0.2]) assert.equal(parse({expectedInvitationLockVersion:value}).ok,false);
});

test('手录与核对清单共用变更说明和来源规则，历史未声明前版的重放留给 SQL 判定',()=>{
  const dto = {publishMode:'new_supplier_version',triggerType:'supplier_voluntary_revision',requestId:null,
    primaryCorrespondenceId:primary,basedOnScopeCorrespondenceId:basis,expectedPreviousVersionId:predecessor,
    recordChangeNote:'补齐参数',lines:[]} as PublishProposalVersionRequest;
  verifyVersionSource(dto);
  assert.throws(()=>verifyManual({...dto,recordChangeNote:'  '}),/recordChangeNote/);
  for(const patch of [{requestId:basis},{primaryCorrespondenceId:null},{expectedPreviousVersionId:null},
    {answeredClarificationIds:[randomUUID()]}]) assert.throws(()=>verifyVersionSource({...dto,...patch}),/主动更新/);
  assert.throws(()=>verifyVersionSource({...dto,triggerType:'initial_quote',recordChangeNote:undefined}),/recordChangeNote/);
  verifyVersionSource({...dto,triggerType:'clarification_revision',expectedPreviousVersionId:undefined,recordChangeNote:undefined});
  const fix={...dto,publishMode:'internal_revision' as const,baseVersionId:predecessor};
  verifyVersionSource(fix);
  assert.throws(()=>verifyVersionSource({...fix,recordChangeNote:'\n'}),/说明/);
});

test('青峰沿用独立原表，四份技术文件各自绑定参数。换 SHA、混用报价用途或空说明均被拒绝',()=>{
  const ids=['C1','C3','W3','W4'];
  const quoteId=randomUUID();
  const rows=ids.map((code,i)=>({order:i+1,code,documentId:quoteId,location:'第1页',quantity:'1',unitPrice:'2988125',amountMinor:'298812500'}));
  const quote={documentId:quoteId,sha256:'a'.repeat(64),currency:'CNY',minorUnit:2,totalMinor:'1195250000',coverTotalMinor:'1195250000',
    segments:[{prefix:'第1页',count:4,zeroCount:0}],rows};
  const tech=ids.map((_,i)=>({id:randomUUID(),sha256:String(i+1).repeat(64),kind:'technical',pages:1}));
  const dto={
    original:quote,expectedLockVersion:2,idempotencyKey:'vendor-a-v2',publishMode:'new_supplier_version',
    triggerType:'supplier_voluntary_revision',primaryCorrespondenceId:primary,basedOnScopeCorrespondenceId:basis,
    expectedPreviousVersionId:predecessor,recordChangeNote:'主动补齐参数',coverTotalMinor:quote.totalMinor,
    documentLinks:[{documentId:quoteId,purposes:['quote']},...tech.map(d=>({documentId:d.id,purposes:['tech_agreement']}))],
    lines:rows.map(r=>({lineNo:r.order,supplierItemName:r.code,sourceDocumentId:quoteId,sourcePageRef:r.location,
      supplierLineTotalMinor:r.amountMinor,quantityNum:r.quantity,unitPriceDecimal:r.unitPrice,pricingRole:'single_item',
      responseType:'offered',itemLinks:[{projectItemId:randomUUID(),coverageRole:'supply_primary'}]})),
    receipt:{invitationLock:4,documents:[{id:quoteId,sha256:quote.sha256,kind:'quote',pages:1},...tech],
      origins:rows.map(r=>({kind:'matched',lineNo:r.order,order:r.order,originalMinor:r.amountMinor,code:r.code})),
      fields:tech.map((d,i)=>({id:'f'+i,lineNo:i+1,group:'params',label:'电机功率',value:'90 kW',pins:[{documentId:d.id,page:1}]})),
      issues:[],suggestions:[]},
    checks:rows.map((r,i)=>({lineNo:r.order,review:Object.fromEntries(['工况用途','数量用备','性能','供货']
      .map(k=>[k,{basis:k+'已核实',status:'已核',fieldId:'f'+i}]))})),
  } as unknown as PublishProposalVersionRequest;
  assert.equal(checkReceipt(dto).fields.length,4);
  assert.deepEqual(verifyOriginal(dto),originalRegister(quote));
  assert.throws(()=>checkReceipt({...dto,recordChangeNote:'\t'}),/recordChangeNote/);
  const wrong=structuredClone(dto);
  wrong.receipt!.documents[0].sha256='f'.repeat(64);
  assert.throws(()=>verifyOriginal(wrong),/原表未绑定/);
  wrong.receipt!.documents[1].kind='quote';
  assert.throws(()=>checkReceipt(wrong),/文件用途/);
});

// Source contract only. The PG assertions live in tests/e2e/version-lifecycle.mjs.
test('0042 保持前向迁移、同方案前版与回执顺序，历史重放先于变更说明校验',()=>{
  const sql=readFileSync('database/migrations/0042_version_lifecycle.sql','utf8');
  assert.doesNotMatch(sql,/\bDO\s+\$\$|ALTER TABLE quote_lines/i);
  assert.match(sql,/FOREIGN KEY \(previous_version_id, proposal_id\)/);
  assert.match(sql,/UNIQUE INDEX uq_supplier_update_publication[\s\S]*?WHERE entry_revision=1/);
  assert.match(sql,/NEW\.previous_version_id:=prev\.previous_version_id/);
  assert.match(sql,/received_at<prior_time/);
  assert.match(sql,/lower\(old.content_sha256\)=lower\(d.content_sha256\) AND dl.link_purposes_json \? purpose/);
  assert.match(sql,/AS RESTRICTIVE FOR SELECT[\s\S]*?target_proposal_id IS NULL OR v2_rls_can_view_price/);
  assert.ok(sql.indexOf('DELETE FROM correspondence WHERE project_id')<sql.indexOf('DELETE FROM supplier_proposals WHERE project_id'));
  const core=sql.slice(sql.indexOf('FUNCTION v2_cmd_publish_proposal_version('));
  assert.match(core,/RETURN v_receipt.response_json[\s\S]*?v_sup_ver_no>1[\s\S]*?recordChangeNote/);
});

// Load current decorated Nest sources in memory, independent of any previous dist build.
test('正式水合与 MCP 读工具按看价权限隔离主动更新来源',async ()=>{
  const hooks = loadNestSources();
  try {
    const {hydrateProposalsFromBundle}=createRequire(import.meta.url)('@server/modules/responses/responses.service');
    const rows={proposals:[{id:proposal,latestVersionId:'v2'}],versions:[{
      id:'v2',proposalId:proposal,supplierVersionNo:2,requestId:null,primaryCorrespondenceId:primary,
      basedOnScopeCorrespondenceId:basis,previousVersionId:predecessor,recordChangeNote:'敏感变更',
      triggerType:'supplier_voluntary_revision',coverTotalMinor:'1195250000',
    }]};
    const evidence={v2:{snapshotFields:[{id:'f',lineId:'',group:'line',label:'付款',value:'敏感摘录',pins:[]}],documentOrigins:[{documentId,origin:'carried',fromVersionId:predecessor}]}};
    const version=hydrateProposalsFromBundle(rows,true,evidence)[0].versions[0];
    assert.equal(version.requestId,null);
    assert.equal(version.previousVersionId,predecessor);
    assert.equal(version.primaryCorrespondenceId,primary);
    assert.deepEqual(version.documentOrigins,evidence.v2.documentOrigins);
    assert.deepEqual(version.snapshotFields,evidence.v2.snapshotFields);
    assert.equal(hydrateProposalsFromBundle(rows,false,evidence)[0].versions[0].snapshotFields,undefined);
    assert.equal(version.recordChangeNote,'敏感变更');
    const { SourcingService } = createRequire(import.meta.url)('@server/modules/sourcing/sourcing.service');
    const ctx = { user: { userId: 'editor', userName: '采购', env: 'preview' as const } };
    for (const canViewPrice of [true, false]) {
      const proposals = hydrateProposalsFromBundle(rows, canViewPrice, evidence);
      const root = { id: primary, direction: 'inbound', eventType: 'supplier_update',
        deliveryStatus: 'received', summary: '敏感变更', targetProposalId: proposal, basedOnScopeId: basis };
      const sourcing = new SourcingService({
        execute: async () => [{ evidence, result: { proposalsBundle: rows, correspondences: [
          root, { ...root, id: 'extra', eventType: 'inbound_files', supplementTo: primary },
          { ...root, id: 'cancelled', deliveryStatus: 'cancelled', cancelReason: '撤销原因' },
        ] } }],
      }, { assertResolvedAccess: () => ({ canViewPrice }) });
      const quote = await handleQuoteGet({listProposalsByProject: async () => proposals},
        { projectId: proposal, latestOnly: true, lineLimit: 10 }, ctx);
      const ws = await handleInquiryWorkspace({getWorkbenchTree: async () => [], getInvitationWorkspace: sourcing.getInvitationWorkspace.bind(sourcing)},
        {projectId: proposal, invitationId: basis, limit: 5, correspondenceLimit: 10, clarificationLimit: 10, includeHandoffContext: true}, ctx);
      const detail = z.object(InquiryWorkspaceOutput).parse(ws.structuredContent).detail!;
      const summary = z.object(QuoteGetOutput).parse(quote.structuredContent).versions[0];
      for (const v of [summary, detail.proposals[0].versions[0]]) {
        assert.equal(v.requestId, null);
        assert.equal(v.previousVersionId, canViewPrice ? predecessor : null);
        assert.equal(v.primaryCorrespondenceId, canViewPrice ? primary : null);
        assert.equal(v.recordChangeNote, canViewPrice ? '敏感变更' : null);
      }
      if (canViewPrice) {
        assert.equal(detail.correspondences[0].targetProposalId, proposal);
        assert.equal(detail.correspondences[0].basedOnScopeId, basis);
        assert.equal(detail.correspondences[0].cancelledReason, null);
        assert.deepEqual(detail.handoffWorkspace?.proposals, proposals);
        assert.equal(detail.correspondences[1].supplementTo, primary);
        assert.equal(detail.correspondenceTotal, 2);
        assert.match(JSON.stringify(detail.handoffWorkspace?.cancelledCorrespondences), /"cancelledReason":"撤销原因"/);
      } else {
        assert.equal(detail.correspondenceTotal, 0);
        assert.deepEqual(detail.handoffWorkspace?.cancelledCorrespondences, []);
        const serialized = JSON.stringify([detail, summary]);
        for (const secret of ['敏感变更','supplier_voluntary_revision','1195250000',primary,predecessor,documentId])
          assert.equal(serialized.includes(secret), false, secret);
      }
    }
    const redacted=JSON.stringify(hydrateProposalsFromBundle(rows,false,evidence));
    for(const secret of ['敏感摘录','敏感变更','supplier_voluntary_revision','1195250000',primary,predecessor,documentId])
      assert.equal(redacted.includes(secret),false,secret);
  } finally {
    hooks.deregister();
  }
});


function loadNestSources() {
  return registerHooks({
    load(url,context,next) {
      if (!url.startsWith('file:') || !url.endsWith('.ts') || url.includes('/node_modules/')) return next(url,context);
      const source=transformSync(readFileSync(fileURLToPath(url),'utf8'),{
        swcrc:false, configFile:false, module:{type:'commonjs'},
        jsc:{target:'es2022',parser:{syntax:'typescript',decorators:true},
          transform:{legacyDecorator:true,decoratorMetadata:true}},
      }).code;
      return {shortCircuit:true,format:'commonjs',source};
    },
  });
}

test('原生 MCP 模块精确注册 32 个互不重名的工具', () => {
  const hooks = loadNestSources();
  try {
    const { ProcurementMcpModule } = createRequire(import.meta.url)('@server/mcp/mcp.module');
    const providers = Reflect.getMetadata('providers', ProcurementMcpModule);
    const names: string[] = [];
    for (const provider of providers) {
      const opts = Reflect.getMetadata('mcp:tools', provider);
      if (!opts) continue;
      for (const method of Object.getOwnPropertyNames(provider.prototype)) {
        const meta = Reflect.getMetadata('mcp:tool', provider.prototype[method]);
        if (meta) names.push((opts.prefix ?? '') + (meta.name ?? method));
      }
    }
    assert.equal(names.length, 32);
    assert.equal(new Set(names).size, 32);
    for (const name of ['correspondence_record', 'quote_publish_verified', 'quote_get', 'quote_verify', 'inquiry_workspace'])
      assert.ok(names.includes(name), name);
  } finally {
    hooks.deregister();
  }
});
