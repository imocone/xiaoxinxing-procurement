import { distinguishCitations, pinLabel } from '../../client/src/pages/workbench/review-citations';
import test from 'node:test';
import assert from 'node:assert/strict';
import { sourceLocation, sourceLabel, originalRoute, parseExplicitPageNumber } from '../../client/src/features/documents/source-location';
import {
  buildOutboundLetterItems,
  getTaskLegacySource,
  getTaskPins,
  mergeReviewPin,
} from '../../client/src/pages/workbench/review-tasks';
import type { DocumentDto } from '../../shared/contracts/documents';
import type { ReviewTask } from '../../shared/review';

const pdf = {fileName:'甲_03_方案与报价.pdf', fileExt:'pdf'};
const excel = {fileName:'乙_03_报价单.xlsx', fileExt:'xlsx'};
test('价格出处按文件类型解释，保留多文件和多页原文', () => {
  assert.equal(sourceLabel(pdf, '报价第9页'), '报价 P.9');
  assert.equal(sourceLabel(excel, '报价第4行'), '报价表 第4行');
  assert.equal(sourceLocation(excel, '报价第5行，协议2.1、2.2.3–5、2.3').row, 5);
  const ref = '报价P1、9，协议三、四.2';
  assert.deepEqual(sourceLocation(pdf, ref), {reference:ref,page:1,pages:[1,9]});
  assert.deepEqual(sourceLocation(excel, 'Sheet1!第4行'), {reference:'Sheet1!第4行',row:4,sheet:'Sheet1'});
  for (const unlocated of ['第4行', '协议第4页', '协议三、四.2', '报价P2.1', '第0页']) {
    assert.equal(sourceLocation(pdf, unlocated).page, undefined);
  }
  assert.equal(sourceLocation(excel, '报价第9页').row, undefined);
});
test('新页通过文件身份与坐标回查，不暴露存储链接，不串用其他页的标记', () => {
  const doc = { ...pdf, id:'d',projectId:'p',fileUrl:'/storage/private' } as DocumentDto;
  const pin = {documentId:'d',page:9,x:40,y:20};
  assert.equal(originalRoute(doc,{page:9},pin), '/original/d?project=p&page=9&x=40&y=20');
  assert.equal(originalRoute(doc,{page:8},pin), '/original/d?project=p&page=8');
  assert.equal(originalRoute(doc,{row:4,sheet:'Sheet1'}), '/original/d?project=p&row=4&sheet=Sheet1');
});

test('同版同类文件带短号，换厂家不混号，短号不参与页码判断', () => {
  const files = [
    { ...pdf, id:'a', supplierId:'s1' },
    { ...pdf, id:'b', supplierId:'s1', fileName:'甲_05_报价单.pdf' },
    { ...pdf, id:'c', supplierId:'s2' },
  ] as DocumentDto[];
  const labels = distinguishCitations(files).map(doc => sourceLabel(doc,'报价第9页'));
  assert.deepEqual(labels, ['报价03 P.9','报价05 P.9','报价 P.9']);
  assert.equal(sourceLabel(files[0], '报价第9页'), '报价 P.9');
});

test('同名同编号的 PDF 和 DOC 用格式区分，保留 PDF 的页码', () => {
  const files = distinguishCitations([
    { ...pdf, id:'1', supplierId:'s' },
    { ...pdf, id:'2', supplierId:'s', fileName:'甲_03_方案与报价.doc', fileExt:'doc' },
  ] as DocumentDto[]);
  assert.equal(sourceLabel(files[0], '报价第9页'), '报价 PDF P.9');
  assert.equal(sourceLabel(files[1]), '报价 DOC');
});

test('Word 引用保留来源页码，分页副本由项目文件清单判断', () => {
  const doc = { id:'d', projectId:'p', fileName:'报价.docx', fileExt:'docx' } as DocumentDto;
  const route = originalRoute(doc,{page:2},{documentId:'d',page:2});
  assert.equal(route, '/original/d?project=p&page=2');
});

test('多份设备技术附件保留原文件子编号，修订号不随排序变化', () => {
  const names = ['_04-13_浓密机', '_04-02_浮选机', '_04-01_浮选机', '_04_技术协议', '_04_技术协议(R1_修订1_20261218)'];
  const files = names.map((name, i) => ({
    id: String(i), supplierId: 's', fileName: '甲' + name + '.doc',
    links: [{proposalVersionId:'v',purposes:['tech_agreement']}],
  })) as DocumentDto[];
  const label = (docs: DocumentDto[]) => distinguishCitations(docs).map(doc => pinLabel({documentId: doc.id, page: 2}, doc));
  assert.deepEqual(label(files), ['协议04-13 P.2','协议04-02 P.2','协议04-01 P.2','协议04 P.2','协议修订1 P.2']);
  assert.deepEqual(label([...files].reverse()).reverse(), label(files));
});

test('旧待办出处与带方括号引用绝不把条款号、行号或空白编造为页码，也不漏掉同页多定位', () => {
  const techPdf = { id: 'd-tech', fileName: '甲_技术协议.pdf', fileExt: 'pdf', links: [{ proposalVersionId: 'v', purposes: ['tech_agreement'] }] } as unknown as DocumentDto;
  const quoteXlsx = { id: 'd-xlsx', fileName: '甲_报价单.xlsx', fileExt: 'xlsx', links: [{ proposalVersionId: 'v', purposes: ['quote'] }] } as unknown as DocumentDto;
  const docsById = new Map<string, DocumentDto>([['d-tech', techPdf], ['d-xlsx', quoteXlsx]]);

  // 带方括号显式页码可正确定位；条款号 [2.1] 绝不猜成第 2 页
  assert.equal(sourceLocation(techPdf, '[协议P3]').page, 3);
  assert.equal(sourceLocation(techPdf, '[2.1]').page, undefined);
  assert.equal(parseExplicitPageNumber('[协议P3]'), 3);
  assert.equal(parseExplicitPageNumber('协议2.1'), undefined);
  assert.equal(parseExplicitPageNumber('报价第5行'), undefined);
  assert.equal(parseExplicitPageNumber('Sheet1!第4行'), undefined);
  assert.equal(parseExplicitPageNumber('   '), undefined);

  const baseTask = {
    id: 't1',
    projectId: 'p1',
    invitationId: 'i1',
    supplierId: 's1',
    supplierName: '甲厂',
    roundNo: 1,
    scopeKind: 'supplier',
    issueType: 'technical',
    question: '请确认电机品牌',
    status: 'open',
    lockVersion: 1,
    refs: [],
  } as unknown as ReviewTask;

  // 条款号 / Excel 工作表行号 / 复合引用 / 空白均不得生成虚假 P.N，且完整保留工作表名与后续协议条款
  for (const [docId, ref, expectedLabel] of [
    ['d-tech', '协议2.1', '协议2.1'],
    ['d-xlsx', '报价第5行', '报价第5行'],
    ['d-xlsx', 'Sheet1!第4行', '报价 · Sheet1!第4行'],
    ['d-xlsx', 'Sheet2!第4行', '报价 · Sheet2!第4行'],
    ['d-xlsx', '报价第5行，协议2.1、2.2.3–5、2.3', '报价第5行，协议2.1、2.2.3–5、2.3'],
    ['d-tech', ' ', '协议'],
  ] as const) {
    const t = { ...baseTask, sourceDocumentId: docId, sourcePageRef: ref };
    assert.deepEqual(getTaskPins(t, docsById), []);
    assert.equal(getTaskLegacySource(t, docsById)?.label, expectedLabel);
    const items = buildOutboundLetterItems([t], { docsById });
    assert.ok(!/P\.\d+/.test(items[0].fact), `${ref} 不得生成虚假页码，实际: ${items[0].fact}`);
    assert.ok(items[0].fact.includes(expectedLabel), `${ref} 应保留完整出处 ${expectedLabel}，实际: ${items[0].fact}`);
  }

  // 显式页码仍正常产出 pin 且不重复拼接自身；复合引用仅保留后续条款
  const explicitTask = { ...baseTask, sourceDocumentId: 'd-tech', sourcePageRef: '协议 P.3' };
  const explicitPins = getTaskPins(explicitTask, docsById);
  assert.equal(explicitPins[0]?.page, 3);
  assert.equal(explicitPins[0]?.clause, undefined);
  const explicitLetter = buildOutboundLetterItems([explicitTask], { docsById });
  assert.equal(explicitLetter[0].fact, '原件出处：协议 P.3');

  const explicitWithClause = { ...baseTask, sourceDocumentId: 'd-tech', sourcePageRef: '协议 P.3，二、5' };
  assert.equal(getTaskPins(explicitWithClause, docsById)[0]?.clause, '二、5');

  // 多页出处保留全部显式页码（不丢第 9 页）且兼容带空格工作表与无“第”字行号
  const quotePdf = { id: 'd-qpdf', fileName: '甲_报价单.pdf', fileExt: 'pdf', links: [{ proposalVersionId: 'v', purposes: ['quote'] }] } as unknown as DocumentDto;
  const docsWithQuote = new Map<string, DocumentDto>([...docsById, ['d-qpdf', quotePdf]]);
  const multiPageTask = { ...baseTask, sourceDocumentId: 'd-qpdf', sourcePageRef: '报价P1、9，协议三、四.2' };
  const multiPagePins = getTaskPins(multiPageTask, docsWithQuote);
  assert.deepEqual(multiPagePins.map((p) => p.page), [1, 9]);
  assert.equal(multiPagePins[0]?.clause, '协议三、四.2');
  const multiPageLetter = buildOutboundLetterItems([multiPageTask], { docsById: docsWithQuote });
  assert.ok(multiPageLetter[0].fact.includes('P.1') && multiPageLetter[0].fact.includes('P.9'));
  assert.deepEqual(sourceLocation(quoteXlsx, '[Sheet 1!第4行]'), { reference: '[Sheet 1!第4行]', row: 4, sheet: 'Sheet 1' });
  assert.deepEqual(sourceLocation(quoteXlsx, '[Sheet1!4行]'), { reference: '[Sheet1!4行]', row: 4, sheet: 'Sheet1' });

  // 同页不同条款与坐标定位：读取与 mergeReviewPin 新增均不误删已有条款定位
  const clausePins = [
    { documentId: 'd-tech', page: 4, clause: '二、1' },
    { documentId: 'd-tech', page: 4, clause: '二、2' },
  ];
  const mergedWithCoord = mergeReviewPin(clausePins, { documentId: 'd-tech', page: 4, x: 20, y: 30 });
  assert.equal(mergedWithCoord.length, 3);
  // 纯整页引用在新增坐标定位时被升级替换，重复同一条款不重复追加
  const replacedBare = mergeReviewPin(
    [{ documentId: 'd-tech', page: 4 }],
    { documentId: 'd-tech', page: 4, x: 20, y: 30 },
  );
  assert.deepEqual(replacedBare, [{ documentId: 'd-tech', page: 4, x: 20, y: 30 }]);
  assert.equal(mergeReviewPin(clausePins, { documentId: 'd-tech', page: 4, clause: '二、1' }).length, 2);
});
