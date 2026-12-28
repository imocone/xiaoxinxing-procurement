import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  buildOutboundCopyText,
  getTaskEquipmentAnchors,
  taskIssueText,
} from '../../client/src/pages/workbench/review-tasks';
import type { ReviewTask } from '../../shared/review';

const ROOT = path.resolve(import.meta.dirname, '../..');

function makeTask(partial: Partial<ReviewTask>): ReviewTask {
  return {
    id: 'task-1',
    projectId: 'proj-1',
    invitationId: 'inv-1',
    supplierId: 'sup-1',
    supplierName: '中科分离',
    roundNo: 1,
    device: '',
    scopeKind: 'supplier',
    issueType: 'technical',
    question: '请确认溢流固含保证值',
    outboundSummary: null,
    supplierReplySummary: null,
    status: 'open',
    ownerUserId: null,
    ownerName: null,
    dueDate: null,
    sourceDocumentId: null,
    sourcePageRef: null,
    resolutionNote: null,
    resolvedBy: null,
    resolvedAt: null,
    lockVersion: 1,
    refs: [],
    createdAt: '2026-12-22T00:00:00.000Z',
    ...partial,
  };
}

test('getTaskEquipmentAnchors extracts clickable per-equipment anchors and whole-offer/unanchored states', () => {
  const multi = makeTask({
    context: {
      versionId: 'v1',
      pins: [],
      itemCodes: ['QY-LHF-FXJ-A3', 'QY-LHF-FXJ-A4-03'],
      lineIds: ['line-a3', 'line-a4'],
    },
  });
  const lines = [
    {
      id: 'line-a3',
      supplierItemName: '浮选机',
      supplierSpecText: 'XCF-16',
      itemLinks: [{ itemCode: 'QY-LHF-FXJ-A3' }] as never,
    },
    {
      id: 'line-a4',
      supplierItemName: '刮板装置',
      supplierSpecText: '16m³',
      itemLinks: [{ itemCode: 'QY-LHF-FXJ-A4-03' }] as never,
    },
  ];
  const anchors = getTaskEquipmentAnchors(multi, lines);
  assert.equal(anchors.length, 2);
  assert.equal(anchors[0].short, 'A3');
  assert.equal(anchors[0].lineId, 'line-a3');
  assert.equal(anchors[0].clickable, true);
  assert.equal(anchors[1].short, 'A4-03');
  assert.equal(anchors[1].lineId, 'line-a4');

  const whole = makeTask({
    context: {
      versionId: 'v1',
      pins: [],
      wholeOffer: true,
      quoteSection: 'commercial',
    },
  });
  const wholeAnchors = getTaskEquipmentAnchors(whole, lines);
  assert.equal(wholeAnchors.length, 1);
  assert.equal(wholeAnchors[0].short, '整单 · 商务');
  assert.equal(wholeAnchors[0].clickable, true);

  const standalone = makeTask({
    invitationId: null,
    scopeKind: 'design_institute',
    context: undefined,
  });
  const standaloneAnchors = getTaskEquipmentAnchors(standalone);
  assert.equal(standaloneAnchors.length, 1);
  assert.equal(standaloneAnchors[0].short, '不关联设备');
  assert.equal(standaloneAnchors[0].clickable, false);
});

test('taskIssueText keeps authored title verbatim and buildOutboundCopyText produces clean human-readable WeChat copy', () => {
  const task = makeTask({
    context: {
      versionId: 'v1',
      pins: [],
      title: '要求溢流固含＜200 ppm，协议只写浊度≤300 ppm',
      response: '第23项写溢流水浊度≤300 ppm',
      itemCodes: ['QY-WKCL-NMJ-W3'],
    },
    question: '修订协议 P.5 只写了浊度≤300 ppm，请确认 W3 溢流固含能否保证＜200 ppm？',
  });
  assert.equal(taskIssueText(task), '要求溢流固含＜200 ppm，协议只写浊度≤300 ppm');

  const formalConflict = makeTask({
    context: {
      versionId: 'v1',
      pins: [],
      title: 'C1 计量单位与需求清单不一致（报价按套、清单按台）',
      response: '原报价按主机 1 套列报，钢槽体及支腿另行列项',
    },
    question: '【我方内部核实】原报价按“1套”主机列报。',
  });
  assert.equal(
    taskIssueText(formalConflict),
    'C1 计量单位与需求清单不一致（报价按套、清单按台）',
  );

  const copy = buildOutboundCopyText([task], { supplierName: '中科分离', roundNo: 1 });
  assert.match(copy, /您好，关于中科分离本轮报价/);
  assert.match(copy, /1\. 【W3】修订协议 P\.5 只写了浊度≤300 ppm/);
  assert.doesNotMatch(copy, /第 1 轮澄清事项，共/);
});

test('Task Desk redesign guardrails: global top-bar trigger, docked/floating toggle, 3-channel rules, and equipment jump stay-open', () => {
  const layoutSrc = fs.readFileSync(path.join(ROOT, 'client/src/components/Layout.tsx'), 'utf8');
  assert.match(layoutSrc, /ProjectTaskDeskProvider/);
  assert.match(layoutSrc, /ProjectTaskNavButton/);

  const ctxSrc = fs.readFileSync(
    path.join(ROOT, 'client/src/pages/workbench/ProjectTaskDeskContext.tsx'),
    'utf8',
  );
  assert.match(ctxSrc, /rd-nav-trigger/);
  assert.doesNotMatch(ctxSrc, /rd-edge-fab/);
  assert.match(ctxSrc, /clampFloatRect/);

  const deskSrc = fs.readFileSync(
    path.join(ROOT, 'client/src/pages/workbench/ReviewDesk.tsx'),
    'utf8',
  );
  assert.match(deskSrc, /toggleDisplayMode/);
  assert.match(deskSrc, /电话沟通/);
  assert.match(deskSrc, /微信沟通/);
  assert.match(deskSrc, /正式澄清函/);
  assert.match(deskSrc, /rd-resize-handle/);
  assert.match(deskSrc, /rd-line-picker/);
  assert.match(deskSrc, /if \(typeof document === 'undefined' \|\| !open\) return null;/);
  assert.doesNotMatch(deskSrc, /微信仅支持上传图片截图/);
  assert.doesNotMatch(deskSrc, /合并为一封澄清函/);

  const deskCss = fs.readFileSync(
    path.join(ROOT, 'client/src/pages/workbench/review-desk.css'),
    'utf8',
  );
  assert.match(deskCss, /\.rd-desk:not\(:has\(\.rd-floater\)\)/);

  const modalSrc = fs.readFileSync(
    path.join(ROOT, 'client/src/pages/workbench/ClarificationModal.tsx'),
    'utf8',
  );
  assert.doesNotMatch(modalSrc, /微信澄清请先粘贴或上传聊天截图/);

  const sqlSrc = fs.readFileSync(
    path.join(ROOT, 'database/migrations/0033_clarification_channel_and_reply_guard.sql'),
    'utf8',
  );
  assert.match(sqlSrc, /mode='letter' AND doc_count=0/);
  assert.match(sqlSrc, /mode='phone' AND msg IS NULL/);
  assert.match(sqlSrc, /mode='wechat' AND msg IS NULL AND doc_count=0/);
  assert.match(sqlSrc, /reply_decision text:=coalesce\(nullif\(trim\(p->>'decision'\),''\),'pending'\)/);
  assert.doesNotMatch(sqlSrc, /mode<>'wechat'/);

  const panelSrc = fs.readFileSync(
    path.join(ROOT, 'client/src/pages/workbench/SupplierTasksPanel.tsx'),
    'utf8',
  );
  assert.match(panelSrc, /review-cards\.css/);
  assert.match(panelSrc, /rc-issue-toggle/);
  assert.match(panelSrc, /InlineTaskActionStrip/);
  assert.doesNotMatch(panelSrc, /supplier-tasks\.css/);
  assert.doesNotMatch(panelSrc, /<strong>偏差<\/strong>/);
  assert.equal(
    fs.existsSync(path.join(ROOT, 'client/src/pages/workbench/supplier-tasks.css')),
    false,
    '不得重建第二套独立偏差样式 supplier-tasks.css，全站偏差行唯一归口 review-cards.css',
  );

  assert.match(ctxSrc, /api\.evaluation\.resolveClarification/);
});
