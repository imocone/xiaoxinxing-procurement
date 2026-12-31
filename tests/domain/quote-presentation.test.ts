import { pinLabel, pinTitle } from '../../client/src/pages/workbench/review-citations';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { reviewContents, suggestionHeading } from "../../client/src/pages/workbench/review-contents";
import {
  buildUnifiedCommercialColumns,
  deviationStyle,
  formatTaxLabel,
  isPureValidityLabel,
  notePresentation,
  orderedTerms,
  suggestionSources,
  techReviewShortLabel,
  techReviewStatus,
} from '../../client/src/pages/workbench/quote-presentation';

test('待澄清与重大偏离的文案和颜色分开，未评级的说明不推断结论', () => {
  assert.equal(notePresentation('pending_clarify').label, '待澄清');
  assert.match(deviationStyle.pending_clarify, /m-pending/);
  assert.match(deviationStyle.major_deviation, /m-danger/);
  assert.equal(notePresentation().label, '说明');
  assert.equal(notePresentation('minor_deviation').label, '一般偏离');
});

test('单据和比价税率保留小数，未知不推断为零', () => {
  assert.equal(formatTaxLabel('tax_included', '0.1300'), '含税 13%');
  assert.equal(formatTaxLabel('tax_included', '0.0150'), '含税 1.5%');
  assert.equal(formatTaxLabel('tax_included', null), '含税');
  assert.equal(formatTaxLabel('tax_excluded', '0.13'), '不含税 13%');
  assert.equal(formatTaxLabel('unknown', null), '税费待明确');
});

test('两种比价按同一两列维度顺序排列，去掉有效期并保持未知字段可见', () => {
  assert.equal(orderedTerms([{key: 'custom'}])[0].key, 'custom');
  const all = ['total', 'quoteDate', 'tax', 'payment', 'delivery', 'freight', 'docs', 'install', 'warranty', 'aftersales', 'spares', 'remarks'];
  assert.deepEqual(orderedTerms([...all].reverse().map(key => ({key}))).map(row => row.key), all);
  const rows = orderedTerms(['remarks', 'payment', 'warranty', 'freight'].map(key => ({key})));
  assert.deepEqual(rows.map(row => row.group), ['报价付款与交付', '', '售后服务', '']);
});

test('商务条款统一合并为两列唯一视图：消除重复、去掉纯有效期、按需补齐表头实质项', () => {
  assert.equal(isPureValidityLabel('报价有效期'), true);
  assert.equal(isPureValidityLabel('有效期至'), true);
  assert.equal(isPureValidityLabel('交货期与有效期'), false);

  // 1) 有审标摘录时：按两列归类并排序，隐藏无待办的纯有效期，不再重复渲染表头已有字段
  const cols = buildUnifiedCommercialColumns({
    fields: [
      { id: 'f-after', label: '售后响应' },
      { id: 'f-freight', label: '运费与交付' },
      { id: 'f-valid', label: '报价有效期' },
      { id: 'f-warranty', label: '质保期' },
      { id: 'f-pay', label: '付款方式' },
      { id: 'f-service', label: '安装指导' },
      { id: 'f-delivery', label: '交货期' },
      { id: 'f-tax', label: '税率与币种' },
    ],
    taxLabel: '税费待明确',
    paymentTerms: '30%预付',
    deliveryTerms: '90天',
    freight: '含运费',
    installation: '含安装指导',
    warranty: '36个月',
  });
  assert.deepEqual(cols.map((c) => c.title), ['报价付款与交付', '售后服务']);
  assert.deepEqual(
    cols[0].fields.map((f) => f.label),
    ['税率与币种', '付款方式', '交货期', '运费与交付'],
  );
  assert.deepEqual(
    cols[1].fields.map((f) => f.label),
    ['安装指导', '质保期', '售后响应'],
  );
  assert.deepEqual(cols[0].fallbackRows, []);
  assert.deepEqual(cols[1].fallbackRows, []);

  // 2) 若纯有效期条目挂了未办结待办，则保留显示以免隐藏待办；若表头有实质内容而摘录漏缺，仅补该缺失项
  const withBoundValidityAndGap = buildUnifiedCommercialColumns({
    fields: [
      { id: 'f-tax', label: '税率与币种' },
      { id: 'f-valid', label: '报价有效期' },
    ],
    boundTaskFieldIds: new Set(['f-valid']),
    taxLabel: '税费待明确',
    paymentTerms: '30% 预付，70% 发货前付',
    deliveryTerms: '交货期与起算点未写明',
    installation: '未写明',
    warranty: '验收后 12 个月',
  });
  assert.deepEqual(withBoundValidityAndGap[0].fields.map((f) => f.id), ['f-tax', 'f-valid']);
  assert.deepEqual(
    withBoundValidityAndGap[0].fallbackRows.map((r) => r.label),
    ['付款方式'],
  );
  assert.deepEqual(
    withBoundValidityAndGap[1].fallbackRows.map((r) => r.label),
    ['质保期'],
  );

  // 3) 无审标摘录（手工录入 / 冻结快照）时：回退两列表头，不含报价日与有效期
  const fallbackOnly = buildUnifiedCommercialColumns({
    fields: [],
    taxLabel: '含税 13%',
    paymentTerms: '3-6-1',
    deliveryTerms: '60天',
    freight: '含运到场',
    installation: '含指导安装',
    warranty: '12个月',
  });
  assert.deepEqual(
    fallbackOnly[0].fallbackRows.map((r) => r.label),
    ['税费', '付款方式', '交货期', '运费说明'],
  );
  assert.deepEqual(
    fallbackOnly[1].fallbackRows.map((r) => r.label),
    ['安装调试', '质保期'],
  );
});

test('核实出处去掉同页重复链接，区分文件、章节和标点且不改原资料', () => {
  const page = { documentId: 'agreement', page: 4 };
  const clause = { ...page, clause: '四、2' };
  const nextClause = { ...page, clause: '四、3' };
  const first = { ...page, x: 0, y: 0.2 };
  const second = { ...page, x: 0.4, y: 0.2 };
  const quote = { ...page, documentId: 'quote' };
  const pins = [page, clause, first, quote];
  const differencePins = [page, clause, nextClause, second, quote];
  assert.deepEqual(suggestionSources({pins, differencePins}), [clause, first, quote, nextClause, second]);
  assert.deepEqual(pins, [page, clause, first, quote]);
  assert.deepEqual(suggestionSources({pins: [page]}), [page]);
});

test('报价和实时比价共用本版整线条件和本行资料，保留出处与忽略状态', () => {
  const line = { id: 'a', supplierSpecText: 'E96', techNote: '旧摘要', conditionNote: null, deviationNote: '原偏差' };
  const pins = [{ documentId: 'file', page: 3, clause: '二、5' }];
  const result = reviewContents(line, {
    fields: [
      { id: 'common', group: 'line', lineId: '', label: '工况', value: '低泥', pins },
      { id: 'site', group: 'line', lineId: '', quoteSection: 'commercial', label: '交货地点', value: '原件地名', pins },
      { id: 'limit', group: 'line', lineId: '', quoteSection: 'technical', label: '验收', value: '整单保证', pins },
      { id: 'inlet', group: 'params', lineId: 'a', label: '进料', value: '480 mm', pins },
      { id: 'inlet', group: 'params', lineId: 'b', label: '进料', value: '500 mm', pins: [] },
    ],
    suggestions: [{ id: 's', lineId: 'a', text: '核超限块去向', pins }, { id: 's', lineId: 'b', text: '其他', pins }],
    dismissed: ['a:s'],
  });
  assert.deepEqual(result.fields.map(f => f.value), ['低泥', '480 mm']);
  assert.deepEqual(result.fields[1].pins, pins);
  assert.deepEqual(result.suggestions.map(s => [s.text, s.dismissed]), [['核超限块去向', true]]);
  assert.equal(line.techNote, '旧摘要');
});

test('没有协议时保留报价原文和手工补充，不制造空未写明行，不把行号或条款推断成文件页码', () => {
  const result = reviewContents({
    id: 'a', supplierSpecText: 'E96', techNote: '进料 480 mm [协四.2]', conditionNote: '含柜', deviationNote: '复核',
  }, {
    fields: [{ id: 'added', group: 'aux', lineId: 'a', label: '轴承', value: 'SKF', pins: [], custom: true }],
    suggestions: [],
  });
  assert.deepEqual(result.fields.map(f => f.value), ['E96', '进料 480 mm [协四.2]', '含柜', 'SKF']);
  assert.deepEqual(result.fields.flatMap(f => f.pins), []);
  assert.equal(result.suggestions[0].text, '复核');

  // v2.5 结构化回执中无独立技术摘录的子项，绝不伪造可编辑的 legacy 未写明行
  const structuredEmpty = reviewContents(
    { id: 'foam', supplierSpecText: 'XCF/KYF-16', techNote: null, conditionNote: null, deviationNote: null },
    { origins: { foam: { order: 7, code: 'A7', kind: 'matched', originalMinor: '10000' } }, fields: [], suggestions: [] },
  );
  assert.deepEqual(structuredEmpty.fields, []);
});

test('formatOfferTitle 自动去重名称与规格型号，不重复印两次', () => {
  assert.equal(formatOfferTitle('8-FX250水力旋流器组', '8-FX250水力旋流器组'), '8-FX250水力旋流器组');
  assert.equal(formatOfferTitle('浮选机 XCF-16', 'XCF-16'), '浮选机 XCF-16');
  assert.equal(formatOfferTitle('水力旋流器组', '8-FX250水力旋流器组'), '8-FX250水力旋流器组');
  assert.equal(formatOfferTitle('水力旋流器组', '8-FX250'), '水力旋流器组 8-FX250');
  assert.equal(formatOfferTitle('电控柜', null), '电控柜');
});

test('taskOperatorSummary 在内部评审视图隐藏对外澄清话术，仅展示差距影响与处置建议', () => {
  const res = taskOperatorSummary({
    scopeKind: 'supplier',
    question: '请书面提供进口风压与风量参数，以便校核充气管网压损余量。',
    context: {
      versionId: 'v1',
      pins: [],
      title: '未提供 XCF/KYF-16 所需进口风压与单槽充气量',
      requirement: '全厂 C5 气悬浮风机出口升压 30 kPa',
      response: '报价文件未提供进口风压与单槽充气量',
      impact: '无法校核充气管网压损余量',
      guidance: '要求厂家补充最小进口风压与单槽充气量，核对是否匹配全厂 30 kPa 风机',
    },
  });
  assert.equal(res.detail, '无法校核充气管网压损余量');
  assert.equal(res.guidance, '要求厂家补充最小进口风压与单槽充气量，核对是否匹配全厂 30 kPa 风机');
  assert.doesNotMatch(res.detail + res.guidance, /请书面提供/);
});

test('出处随文标明文件和页码，保留条款与标点，未知文件不猜成技术协议', () => {
  const pin = { documentId: 'abc', page: 3, clause: '二、5' };
  const doc = {fileName: '甲厂_技术协议.docx'};
  assert.equal(pinLabel(pin, doc), '协议 P.3');
  assert.equal(pinLabel(pin, {fileName:'乙厂_报价表.xlsx'}), '报价 P.3');
  assert.equal(pinLabel(pin), '原件 P.3');
  assert.equal(pinTitle(pin, doc), '查看 甲厂_技术协议.docx 第 3 页 · 二、5');
  assert.equal(pinLabel({...pin, x:0, y:0}, doc, {clause:true}), '协议 P.3 二、5 · 定位');
});

test('核实按已关联的字段列出，无字段不猜，重复标题不再重排', () => {
  const item = {id:'s', lineId:'a', text:'供货边界需确认，控制柜是否含在总价里？', pins:[]};
  assert.deepEqual(suggestionHeading({...item, summary:'质保期限不同，文件间需确认'}, [], 2),
    {label:'质保期限不同', heading:'文件间需确认'});
  const field = {id:'f',lineId:'a',label:'控制柜',group:'supply' as const,value:'含',pins:[]};
  assert.equal(suggestionHeading(item, [], 4).label, '问题 04');
  assert.deepEqual(suggestionHeading({...item,summary:'供货边界',fieldId:'f'}, [field], 1),
    {label:'控制柜',heading:undefined});
  assert.deepEqual(suggestionHeading({...item,summary:'范围差异'}, [], 2),{label:'范围差异',heading:undefined});
  assert.equal(suggestionHeading({...item,summary:'报价与供货范围表说法不一致'}, [], 2).heading, '报价与供货范围表说法不一致');
});

test('单台工况不在其他设备显示，整线工况共享，报价级条款单列', () => {
  const fields = [
    {id:'only-a',group:'line' as const,lineId:'a',label:'给料',value:'湿料',pins:[]},
    {id:'shared',group:'line' as const,lineId:'',label:'海拔',value:'500 m',pins:[]},
    {id:'terms',group:'line' as const,lineId:'',label:'交付',value:'按合同',pins:[],quoteSection:'commercial' as const},
  ];
  const shown = (id:string)=>reviewContents({id,supplierSpecText:null,techNote:null,conditionNote:null,deviationNote:null},{fields,suggestions:[]}).fields.filter(f=>f.group==='line').map(f=>f.id);
  assert.deepEqual(shown('a'),['only-a','shared']);
  assert.deepEqual(shown('b'),['shared']);
});

import { formatOfferTitle, rankingNote } from '../../shared/quote-coverage';
import { taskOperatorSummary } from '../../client/src/pages/workbench/review-tasks';

test('比价只解释单项最低价资格，重复状态合并，不吞并其他偏差', () => {
  assert.equal(rankingNote(undefined,'normal'), null);
  assert.deepEqual(rankingNote('待澄清','pending_clarify'),{text:'待澄清 · 暂不评最低价',sameLevel:true});
  assert.deepEqual(rankingNote('已记录偏差','major_deviation'),{text:'重大偏差 · 暂不评最低价',sameLevel:true});
  assert.deepEqual(rankingNote('整单待澄清','major_deviation'),{text:'整单待澄清 · 暂不评最低价',sameLevel:false});
  assert.equal(rankingNote('数量缺失或不符','normal')?.text,'数量缺失或不符 · 暂不评最低价');
});

test('五种正式技审结论、新版待重审与未审查均按结论直接映射短文案与色调', () => {
  assert.deepEqual(techReviewStatus('acceptable'), { label: '技术：技术可接受', tone: 'positive' });
  assert.equal(techReviewShortLabel('acceptable'), '技审通过');
  assert.deepEqual(techReviewStatus('applicable'), { label: '技术：变更后仍适用', tone: 'positive' });
  assert.equal(techReviewShortLabel('applicable'), '变更适用');
  assert.deepEqual(techReviewStatus('clarification_needed'), { label: '技术：需澄清确认', tone: 'pending' });
  assert.equal(techReviewShortLabel('clarification_needed'), '需澄清');
  assert.deepEqual(techReviewStatus('rejected'), { label: '技术：不可接受', tone: 'danger' });
  assert.equal(techReviewShortLabel('rejected'), '不通过');
  assert.deepEqual(techReviewStatus('rebid_required'), { label: '技术：需重报', tone: 'danger' });
  assert.equal(techReviewShortLabel('rebid_required'), '需重报');
  assert.deepEqual(techReviewStatus(null, true), { label: '技术：新版待重审', tone: 'pending' });
  assert.equal(techReviewShortLabel(null, true), '待重审');
  assert.deepEqual(techReviewStatus(null, false), { label: '技术：待审查', tone: 'neutral' });
  assert.equal(techReviewShortLabel(null, false), '待审');
});
