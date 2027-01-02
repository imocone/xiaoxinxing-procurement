import test from 'node:test';
import { sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { versionEvidence } from '../../server/modules/responses/quote-evidence';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { diffVersions, listComparableBaseVersions, withChangeAnchors } from '../../shared/version-diff';
import {
  isMeaningfulTermValue,
  isRemarksCoveredByCommercialFields,
  normEngineeringText,
} from '../../shared/quote-terms';
import { buildQuotePreviewSummaryMarkdown } from '../../server/domain/quote-compiler';
import { formatRecordedVersion, versionSourceHint } from '../../shared/version-format';
import type {
  ProposalVersionDto as Version,
  QuoteLineDto as Line,
  ProjectItemDto,
} from '../../shared/api.interface';
import type { ReviewField } from '../../shared/review';
import { quoteEquipment } from '../../client/src/pages/workbench/equipment-tree';

function row(
  id: string,
  code: string,
  lineNo: number,
  amount = '10000',
  overrides: Partial<Line> = {},
): Line {
  return {
    id,
    lineNo,
    pricingRole: 'single_item',
    responseType: 'offered',
    supplierItemName: code,
    supplierSpecText: 'A',
    supplierLineTotalMinor: amount,
    quantityNum: '1',
    unit: '台',
    unitPriceDecimal: null,
    itemLinks: code ? [{ projectItemId: code, itemCode: code, coverageRole: 'supply_primary' }] : [],
    ...overrides,
  } as Line;
}
function ver(no: number, lines: Line[], overrides: Partial<Version> = {}): Version {
  return {
    id: 'v' + no,
    proposalId: 'S1',
    projectId: 'P',
    invitationId: 'I',
    supplierVersionNo: no,
    entryRevision: 1,
    previousVersionId: no > 1 ? 'v' + (no - 1) : null,
    coverTotalMinor: '1195250000',
    currency: 'CNY',
    minorUnit: 2,
    taxMode: 'tax_included',
    taxRate: '0.13',
    commercialTerms: {},
    commercialConditions: [],
    documentLinks: [],
    snapshotFields: [],
    lines,
    ...overrides,
  } as Version;
}
function extract(lineId: string, value: string, label = '装机功率', doc?: string): ReviewField {
  return {
    id: lineId + label,
    lineId,
    label,
    value,
    group: 'params',
    pins: doc ? [{ documentId: doc, page: 1 }] : [],
  };
}
const source = (a: Version, b: Version) => ({
  kind: 'live' as const,
  canViewPrice: true,
  versions: [b, a],
  currentVersion: b,
});
function compare(a: Version, b: Version) {
  const result = diffVersions(source(a, b));
  assert.ok(result);
  return result;
}
const link = (documentId: string): Version['documentLinks'][number] => ({
  documentId,
  fileName: documentId + '.pdf',
  purposes: [documentId === 'quote' ? 'quote' : 'tech_agreement'],
});

test('恒远主动补四份参数，原单 1195.25 万不变，筛选沿真实设备树保留主机并排除无关行', () => {
  const codes = ['C1', 'C3', 'W3', 'W4'];
  const all = ['host', ...codes, 'other'];
  const a = ver(
    1,
    all.map((id, i) => row('old-' + id, id, i + 1)),
    { documentLinks: [link('quote')] },
  );
  const b = ver(
    2,
    all.map((id, i) => row(id, id, i + 1)),
    {
      triggerType: 'supplier_voluntary_revision',
      documentLinks: [link('quote'), ...codes.map(link)],
      documentOrigins: ['quote', ...codes].map((documentId) => ({
        documentId,
        origin: documentId === 'quote' ? 'carried' : 'received',
        fromVersionId: documentId === 'quote' ? 'v1' : null,
        sha256: null,
        correspondenceId: null,
        purposes: link(documentId).purposes,
      })),
      snapshotFields: codes.map((id) => extract(id, '22 kW', '装机功率', id)),
    },
  );
  const d = compare(a, b);
  assert.equal(d.previousVersionId, a.id);
  assert.equal(d.previousVersionNo, 1);
  assert.equal(d.totalDeltaMinor, '0');
  assert.equal(d.priceChangedCount, 0);
  assert.equal(d.paramAddedCount, 4);
  assert.deepEqual(d.changedLineIds, codes);
  assert.equal(d.totalChangeCount, 4);
  assert.deepEqual(d.removedLines, []);
  assert.deepEqual(d.documentDiff.carried, [link('quote')]);
  assert.deepEqual(d.documentDiff.received, codes.map(link));
  assert.deepEqual(d.lineDiffsById.C1.receivedDocumentIds, ['C1']);
  const items = all.map(
    (id) =>
      ({
        id,
        itemCode: id,
        parentId: codes.includes(id) ? 'host' : null,
        itemKind: 'demand',
      }) as ProjectItemDto,
  );
  const { ancestorsByLineId } = quoteEquipment(b.lines, items, undefined, []);
  assert.deepEqual(withChangeAnchors(d.changedLineIds, ancestorsByLineId), new Set(['host', ...codes]));
});

test('总价、行价精确到分，数量和规格独立变化，新增、删减、移除原件不丢信息', () => {
  const old = row('removed', 'X', 2);
  const a = ver(1, [row('a', 'A', 1, '20000'), old], { documentLinks: [link('old')] });
  const b = ver(
    2,
    [row('b', 'A', 2, '15000', { quantityNum: '3', supplierSpecText: 'B' }), row('new', 'Y', 1)],
    { coverTotalMinor: '1168000000' },
  );
  const d = compare(a, b);
  assert.equal(d.totalDeltaMinor, '-27250000');
  assert.equal(d.totalDeltaPct, '-2.28');
  assert.equal(d.priceChangedCount, 1);
  assert.equal(d.lineAddedCount, 1);
  assert.equal(d.lineRemovedCount, 1);
  assert.deepEqual(d.removedLines, [old]);
  assert.deepEqual(d.documentDiff.removed, [link('old')]);
  assert.equal(d.lineDiffsById.new.status, 'added');
  assert.deepEqual(d.lineDiffsById.b.price, {
    previous: '20000',
    current: '15000',
    deltaMinor: '-5000',
    deltaPct: '-25.00',
  });
  assert.equal(d.lineDiffsById.b.quantity?.previous, '1 台');
  assert.equal(d.lineDiffsById.b.spec?.current, 'A · B');
  const zero = compare(ver(1, [row('a', 'A', 1, '0')], { coverTotalMinor: '0' }), b);
  assert.equal(zero.totalDeltaPct, null);
  assert.equal(zero.lineDiffsById.b.price?.deltaPct, null);
  assert.equal(compare(a, { ...b, currency: 'USD' }).totalDeltaMinor, null);
  assert.equal(
    compare(
      { ...a, coverTotalMinor: '90071992547409930' },
      { ...b, coverTotalMinor: '90071992547409931' },
    ).totalDeltaMinor,
    '1',
  );
});

test('仅供应商重排行号、合报集合和费用行本地外键变化，不能产生调价或商务变化', () => {
  const lines = (s: string, n: number) => [
    row(s + 'A', 'A', n, '100'),
    row(s + 'B', 'B', 4 - n, '0', {
      itemLinks: [{ projectItemId: 'B', coverageRole: 'info_reference' }] as Line['itemLinks'],
    }),
    row(s + 'G', '', 4, '300', { groupItemIds: n === 1 ? ['C', 'D'] : ['D', 'C'] }),
    row(s + 'F', '', 2, '400', {
      parentLineNo: n,
      partKind: 'split',
      pricingRole: 'separate_fee',
      supplierItemName: n === 1 ? '零件 Ａ' : '零件 A',
    }),
    row(s + 'child', '', 5, '500', {
      partKind: 'accessory',
      accessoryParentCode: 'A',
      supplierItemName: '电机',
    }),
  ];
  const rules = (s: string): Version['commercialConditions'] => [
    { ruleType: 'requires_lines', targetLineId: s + 'G', requiredLineIds: [s + 'A'] },
  ];
  const d = compare(
    ver(1, lines('x', 1), { commercialConditions: rules('x') }),
    ver(2, lines('y', 3).reverse(), { commercialConditions: rules('y') }),
  );
  assert.equal(d.totalChangeCount, 0);
  assert.equal(d.priceChangedCount, 0);
  assert.deepEqual(d.removedLines, []);
  for (const id of ['A', 'B', 'G', 'F', 'child'])
    assert.equal(d.lineDiffsById['y' + id].previousLineId, 'x' + id);
});

test('同设备、同组合报、同名子项和无归属费用歧义均不按行号或金额猜测', () => {
  const lines = (s: string) => [
    row(s + 'A', 'A', 1),
    row(s + 'AA', 'A', 2),
    row(s + 'G', '', 3, '1', { groupItemIds: ['D', 'C'] }),
    row(s + 'GG', '', 4, '2', { groupItemIds: ['C', 'D'] }),
    row(s + 'H', 'H', 5),
    ...[6, 7].map((n) =>
      row(s + n, '', n, String(n), { supplierItemName: '电机', partKind: 'accessory', parentLineNo: 5 }),
    ),
    row(s + 'fee', '', 8, '30', { pricingRole: 'separate_fee' }),
  ];
  const d = compare(ver(1, lines('x')), ver(2, lines('y').reverse()));
  assert.equal(d.priceChangedCount, 0);
  assert.equal(d.lineRemovedCount, 0);
  assert.equal(d.changedLineIds.length, 7);
  for (const id of d.changedLineIds) {
    assert.equal(d.lineDiffsById[id].status, 'structure_changed');
    assert.equal(d.lineDiffsById[id].previousLineId, undefined);
  }
});

test('不可变发布摘录优先，空快照也是发布事实，历史资料明确回退并标注来源', () => {
  const a = ver(1, [row('a', 'A', 1)], {
    snapshotFields: [extract('a', '22'), extract('a', '45', '高度')],
  });
  const b = ver(2, [row('b', 'A', 1)], { snapshotFields: [extract('b', '30')] });
  const sheets = { v1: { fields: [extract('a', '30')] }, v2: { fields: [extract('b', '30')] } };
  const d = diffVersions({ ...source(a, b), sheets })!;
  assert.equal(d.baselineSource, 'snapshotFields');
  assert.equal(d.paramUpdatedCount, 1);
  assert.equal(d.paramRemovedCount, 1);
  assert.equal(d.fieldDiffsById['b装机功率'].previous, '22');
  assert.equal(d.lineDiffsById.b.fields[1].status, 'removed');
  assert.equal(diffVersions({ ...source({ ...a, snapshotFields: [] }, b), sheets })!.paramAddedCount, 1);
  const old = { ...a, snapshotFields: undefined };
  assert.equal(diffVersions({ ...source(old, b), sheets })!.baselineSource, 'mixed');
  const legacy = diffVersions({ ...source(old, { ...b, snapshotFields: undefined }), sheets })!;
  assert.equal(legacy.baselineSource, 'agreement');
  assert.equal(legacy.totalChangeCount, 0);
});

test('整单摘录、商务条款与权限隔离，拒绝跨方案、跨邀请、无指针、冻结及无价对比', () => {
  const a = ver(1, []);
  const b = ver(2, [], {
    deliveryTerms: '30天',
    taxMode: 'tax_excluded',
    validUntil: '2027-01-01',
    commercialTerms: { paymentTerms: '预付30%' },
    commercialConditions: [{ ruleType: 'requires_full_proposal' }],
    snapshotFields: [{ ...extract('', '含试车', '服务范围'), quoteSection: 'commercial' }],
  });
  const d = compare(a, b);
  assert.equal(d.commercialChangedCount, 6);
  assert.equal(d.fieldDiffsById['服务范围'].status, 'added');
  assert.equal(d.paramAddedCount, 0);
  assert.equal(diffVersions({ kind: 'frozen' }), null);
  assert.equal(diffVersions({ ...source(a, b), canViewPrice: false }), null);
  for (const prev of [
    { ...a, proposalId: 'S2' },
    { ...a, invitationId: 'other' },
    { ...a, id: 'stale' },
  ])
    assert.equal(diffVersions(source(prev, b)), null);
  assert.equal(diffVersions(source(a, { ...b, previousVersionId: null })), null);
});

test('比价、定标和导出统一外部版本号，更正与来源独立展示且冻结无来源提示', () => {
  const col = {
    supplierVersionNo: 2,
    entryRevision: 2,
    proposalCode: 'S2',
    triggerType: 'supplier_voluntary_revision' as const,
    recordChangeNote: '补充参数',
  };
  assert.equal(formatRecordedVersion(col, 1), 'R1·v2 · 录入更正 #2');
  assert.equal(formatRecordedVersion(col, undefined, true), 'S2 · v2 · 录入更正 #2');
  assert.equal(versionSourceHint(col), '主动更新 · 录入更正 #2 · 补充参数');
  assert.equal(versionSourceHint(col, true), undefined);
  assert.equal(
    versionSourceHint({ ...col, triggerType: 'clarification_revision', entryRevision: 1 }),
    '澄清回复 · 补充参数',
  );
  for (const path of [
    'client/src/pages/workbench/PanoramaBudgetView.tsx',
    'client/src/pages/workbench/Awards.tsx',
    'client/src/pages/workbench/UnifiedComparisonTable.tsx',
    'server/modules/reporting/excel-export.util.ts',
    'server/modules/reporting/reporting.service.ts',
  ]) {
    const code = readFileSync(path, 'utf8');
    assert.match(code, /from '@shared\/version-format'/);
    assert.doesNotMatch(
      code,
      /·更|[Vv]\$\{[^}]*supplierVersionNo|[Vv]\{a\.version\}|\.\$\{col\.entryRevision\}/,
    );
  }
});

test('单厂工作区复用同一访问判断，普通列表与比价的 SQL 不读发布摘录', () => {
  const dialect = new PgDialect();
  for (const query of [versionEvidence('p', 'u'), versionEvidence('p', 'u', 'i')]) {
    const built = dialect.sqlToQuery(query);
    assert.match(built.sql, /v2_qry_version_evidence\(/);
    assert.equal(built.params[built.params.length - 1], false);
  }
  const withSnapshot = dialect.sqlToQuery(versionEvidence('p', 'u', 'i', true));
  assert.match(withSnapshot.sql, /v2_qry_version_evidence\(/);
  assert.equal(withSnapshot.params[withSnapshot.params.length - 1], true);
});

test('子项换规格且无稳定身份时不猜涨跌或删减，纯文件和纯商务也可单独筛选', () => {
  const lines = (spec: string, amount: string) => [
    row('h', 'H', 1),
    row('l', '', 2, amount, {
      parentLineNo: 1,
      partKind: 'accessory',
      supplierItemName: '配件',
      supplierSpecText: spec,
    }),
  ];
  const replaced = compare(ver(1, lines('A', '10')), ver(2, lines('B', '20')));
  assert.equal(replaced.lineDiffsById.l.status, 'structure_changed');
  assert.equal(replaced.priceChangedCount, 0);
  assert.equal(replaced.lineRemovedCount, 0);
  const docOnly = compare(ver(1, []), ver(2, [], { documentLinks: [link('supplement')] }));
  assert.equal(docOnly.totalChangeCount, 1);
  assert.deepEqual(docOnly.changedLineIds, []);
  const termsOnly = compare(ver(1, []), ver(2, [], { deliveryTerms: '20天' }));
  assert.equal(termsOnly.totalChangeCount, 1);
  assert.equal(termsOnly.commercialDiffs[0].label, '交货期');
});

test('挂在多槽合组父编号下的未变配套附件（如浮选机组刮板）不误判为明细构成变化', () => {
  const build = (prefix: string, scraperPrice = '15000', c1Doc?: string) => [
    row(prefix + 'a3-1', 'QY-LHF-FXJ-A3-01', 1, '100000'),
    row(prefix + 'a3-2', 'QY-LHF-FXJ-A3-02', 2, '100000'),
    row(prefix + 'a3-acc', '', 3, scraperPrice, {
      partKind: 'accessory',
      accessoryParentCode: 'QY-LHF-FXJ-A3',
      supplierItemName: '刮板装置（A3 扫选Ⅰ增列）',
      supplierSpecText: 'XCF/KYF16',
    }),
    row(prefix + 'c1', 'QY-WJF-NMJ-C1', 4, '680000', {
      sourceDocumentId: c1Doc ?? 'quote',
    }),
  ];
  const unchangedAcc = compare(
    ver(1, build('old-'), { documentLinks: [link('quote')] }),
    ver(2, build('new-', '15000', 'c1'), {
      documentLinks: [link('quote'), link('c1')],
      snapshotFields: [extract('new-c1', 'NZY-15G', '规格', 'c1')],
    }),
  );
  assert.equal(unchangedAcc.lineDiffsById['new-a3-acc'].status, 'unchanged');
  assert.deepEqual(unchangedAcc.changedLineIds, ['new-c1']);

  const repricedAcc = compare(
    ver(1, build('old-', '15000')),
    ver(2, build('new-', '18000')),
  );
  assert.equal(repricedAcc.lineDiffsById['new-a3-acc'].status, 'modified');
  assert.equal(repricedAcc.lineDiffsById['new-a3-acc'].price?.deltaMinor, '3000');
  assert.deepEqual(repricedAcc.changedLineIds, ['new-a3-acc']);
});

test('清单外另报项在 v2 核减删除后进入 removedLines 并精确统计删减数', () => {
  const extra = row('ool-1', '', 2, '105000', {
    itemLinks: [],
    partKind: 'outside',
    supplierItemName: '搅拌槽（双叶轮）',
    supplierSpecText: 'XB2000×2000',
  });
  const d = compare(
    ver(1, [row('m-old', 'M2', 1, '3170000'), extra], { coverTotalMinor: '3275000' }),
    ver(2, [row('m-new', 'M2', 1, '3170000')], { coverTotalMinor: '3170000' }),
  );
  assert.equal(d.lineRemovedCount, 1);
  assert.deepEqual(d.removedLines, [extra]);
  assert.equal(d.totalDeltaMinor, '-105000');
});

test('条款两源合一：双源同步改动不重复计次、手工转AI同值零变化、冲突明示且不因币种吞税率', () => {
  // 1) 表头与摘录同时从 30% 改为 40% -> 仅 1 项商务变化
  const a = ver(1, [], {
    commercialTerms: { paymentTerms: '预付30%，发货前付清' },
    snapshotFields: [
      { ...extract('', '预付30%，发货前付清', '付款方式'), quoteSection: 'commercial' },
    ],
  });
  const b = ver(2, [], {
    commercialTerms: { paymentTerms: '预付40%，发货前付清' },
    snapshotFields: [
      { ...extract('', '预付40%，发货前付清', '付款方式'), quoteSection: 'commercial' },
    ],
  });
  const d1 = compare(a, b);
  assert.equal(d1.commercialChangedCount, 1);
  assert.equal(d1.commercialDiffs[0].label, '付款方式');

  // 2) 手工版只有表头 30%，AI 新版补录同样 30% 摘录 -> 实质变化 0 项
  const manualV1 = ver(1, [], {
    commercialTerms: { paymentTerms: '预付30%' },
    snapshotFields: [],
  });
  const aiV2 = ver(2, [], {
    commercialTerms: { paymentTerms: '预付30%' },
    snapshotFields: [{ ...extract('', '预付30%', '付款方式'), quoteSection: 'commercial' }],
  });
  assert.equal(compare(manualV1, aiV2).commercialChangedCount, 0);

  // 3) 同版表头 40% vs 摘录 30% -> 保留 conflict 明示不一致
  const conflictV2 = ver(2, [], {
    commercialTerms: { paymentTerms: '预付40%' },
    snapshotFields: [{ ...extract('', '预付30%', '付款方式'), quoteSection: 'commercial' }],
  });
  const dConflict = compare(manualV1, conflictV2);
  assert.equal(dConflict.commercialChangedCount, 1);
  assert.ok(dConflict.commercialDiffs[0].conflict);
  assert.equal(dConflict.commercialDiffs[0].conflict?.headerValue, '预付40%');
  assert.equal(dConflict.commercialDiffs[0].conflict?.extractValue, '预付30%');

  // 4) 仅有「币种」摘录时，表头税率变化绝不被吞掉
  const taxOld = ver(1, [], {
    taxRate: '0.13',
    snapshotFields: [{ ...extract('', '人民币', '币种'), quoteSection: 'commercial' }],
  });
  const taxNew = ver(2, [], {
    taxRate: '0.09',
    snapshotFields: [{ ...extract('', '人民币', '币种'), quoteSection: 'commercial' }],
  });
  const dTax = compare(taxOld, taxNew);
  assert.ok(dTax.commercialDiffs.some((t) => t.key === 'comm:tax'));

  // 5) 商务备注已被特殊条款/明确不含覆盖时不重复；未覆盖内容仍保留
  const commFields = [
    { label: '特殊条款', value: '浮选机槽体衬胶3 mm、机芯刷棕刚玉3 mm；充气与液位采用电动控制' },
    { label: '明确不含', value: '浓密机不含钢支腿' },
  ];
  assert.equal(
    isRemarksCoveredByCommercialFields(
      '备注1：浮选机槽体衬胶3mm，机芯刷棕刚玉3mm，充气及液位为电动控制；备注2：浓密机不含钢支腿。',
      commFields,
    ),
    true,
  );
  assert.equal(
    isRemarksCoveredByCommercialFields('额外赠送备件一套；浓密机不含钢支腿', commFields),
    false,
  );
});

test('技术通用条款与整线工况脱离 commercialDiffs，人工修订工作摘录保留历史发布差异并标出漂移', () => {
  const a = ver(1, [], {
    commercialTerms: { paymentTerms: '预付20%' },
    snapshotFields: [
      { ...extract('', '预付20%', '付款方式'), quoteSection: 'commercial' },
      { ...extract('', '船舶漆按 JB/T5000.12', '表面涂装'), quoteSection: 'technical' },
      { ...extract('', '海拔 500 m', '海拔条件'), group: 'line' },
    ],
  });
  const b = ver(2, [], {
    commercialTerms: { paymentTerms: '预付30%' },
    snapshotFields: [{ ...extract('', '预付30%', '付款方式'), quoteSection: 'commercial' }],
  });
  const sheets = {
    v2: {
      fields: [{ ...extract('', '预付40%', '付款方式'), quoteSection: 'commercial' }],
    },
  };
  const d = diffVersions({ ...source(a, b), sheets })!;
  assert.equal(d.commercialDiffs.length, 1);
  assert.equal(d.commercialDiffs[0].current, '预付30%');
  assert.equal(d.commercialDiffs[0].hasWorkingDrift, true);
  assert.equal(d.commercialDiffs[0].workingValue, '预付40%');
  assert.equal(d.technicalTermDiffs.length, 2);
  assert.deepEqual(
    d.technicalTermDiffs.map((t) => t.label).sort(),
    ['海拔条件', '表面涂装'],
  );
});

test('换整单 PDF 不污染 57 台未变设备，且精确区分数量驱动合价、留白计价、供货条件与合报拆行', () => {
  // 1) 换 PDF 内容不变 -> 设备变化 0 行
  const unchangedLinesOld = Array.from({ length: 10 }, (_, i) =>
    row(`o-${i}`, `EQ-${i}`, i + 1, '10000', { sourceDocumentId: 'pdf-v1' }),
  );
  const unchangedLinesNew = Array.from({ length: 10 }, (_, i) =>
    row(`n-${i}`, `EQ-${i}`, i + 1, '10000', { sourceDocumentId: 'pdf-v2' }),
  );
  const pdfOnly = compare(
    ver(1, unchangedLinesOld, { documentLinks: [link('pdf-v1')] }),
    ver(2, unchangedLinesNew, { documentLinks: [link('pdf-v2')] }),
  );
  assert.equal(pdfOnly.deviceChangedCount, 0);
  assert.deepEqual(pdfOnly.changedLineIds, []);
  assert.equal(pdfOnly.fileChangedCount, 2);

  // 2) 单价不变数量翻倍 -> qty_driven_total，不误算纯调价；刮板变留白 -> became_unpriced；供货条件与覆盖数量变动必检出
  const a = ver(1, [
    row('a-qty', 'A1', 1, '10000', { quantityNum: '1', unitPriceDecimal: '100' }),
    row('a-blank', 'A2', 2, '8000'),
    row('a-sup', 'A3', 3, '50000', {
      conditionNote: '含钢支腿',
      itemLinks: [
        {
          id: 'lk1',
          quoteLineId: 'a-sup',
          projectItemId: 'A3',
          itemCode: 'A3',
          coverageRole: 'supply_primary',
          offeredQtyRaw: '1台',
          offeredQtyNum: '1',
          offeredUnit: '台',
        },
      ],
    }),
    row('a-grp', '', 4, '100000', { groupItemIds: ['G1', 'G2'], supplierItemName: '浮选合报组' }),
  ]);
  const b = ver(2, [
    row('b-qty', 'A1', 1, '20000', { quantityNum: '2', unitPriceDecimal: '100' }),
    row('b-blank', 'A2', 2, null as unknown as string, { responseType: 'tech_only' }),
    row('b-sup', 'A3', 3, '50000', {
      conditionNote: '不含钢支腿',
      itemLinks: [
        {
          id: 'lk2',
          quoteLineId: 'b-sup',
          projectItemId: 'A3',
          itemCode: 'A3',
          coverageRole: 'supply_primary',
          offeredQtyRaw: '2台',
          offeredQtyNum: '2',
          offeredUnit: '台',
        },
      ],
    }),
    row('b-g1', 'G1', 4, '60000'),
    row('b-g2', 'G2', 5, '40000'),
  ]);
  const d = compare(a, b);
  assert.equal(d.lineDiffsById['b-qty'].pricingChangeKind, 'qty_driven_total');
  assert.equal(d.priceChangedCount, 0);
  assert.equal(d.qtyDrivenPriceCount, 1);
  assert.equal(d.lineDiffsById['b-qty'].quietBadge, '数量有改');

  assert.equal(d.lineDiffsById['b-blank'].pricingChangeKind, 'became_unpriced');
  assert.equal(d.pricingStatusChangedCount, 1);

  assert.ok(d.lineDiffsById['b-sup'].supplyCondition);
  assert.ok(d.lineDiffsById['b-sup'].coverageQty);
  assert.equal(d.lineDiffsById['b-sup'].quietBadge, '供货有改');

  assert.equal(d.lineDiffsById['b-g1'].structureConversion?.kind, 'split_from_group');
  assert.equal(d.lineDiffsById['b-g1'].structureConversion?.previousTotalMinor, '100000');
  assert.equal(d.lineDiffsById['b-g1'].structureConversion?.currentTotalMinor, '100000');
  assert.equal(d.lineRemovedCount, 0);
  assert.equal(d.lineAddedCount, 0);
});

test('跨版本沿真实链切换对比（v3 vs v1）：文件按集合差计算、标记范围变动、FieldMark 保留原标签且保护上下标', () => {
  const v1 = ver(1, [row('l1', 'P2', 1, '73600000', { supplierSpecText: 'XHC106' })], {
    basedOnScopeCorrespondenceId: 'scope-v1',
    documentLinks: [link('doc-q1'), link('doc-common')],
    snapshotFields: [],
  });
  const v2 = ver(2, [row('l2', 'P2', 1, '73600000', { supplierSpecText: 'XHC106' })], {
    previousVersionId: 'v1',
    basedOnScopeCorrespondenceId: 'scope-v1',
    documentLinks: [link('doc-q1'), link('doc-common'), link('doc-v2-param')],
    snapshotFields: [
      { ...extract('l2', '110 kW', '电机', 'doc-v2-param'), itemCode: 'P2' },
    ],
  });
  const v3 = ver(3, [row('l3', 'P2', 1, '54500000', { supplierSpecText: 'XHC96' })], {
    previousVersionId: 'v2',
    basedOnScopeCorrespondenceId: 'scope-v2',
    documentLinks: [link('doc-q3'), link('doc-common'), link('doc-v2-param')],
    documentOrigins: [
      { documentId: 'doc-q3', origin: 'received', fromVersionId: null, sha256: null, correspondenceId: null, purposes: ['quote'] },
      { documentId: 'doc-common', origin: 'carried', fromVersionId: 'v2', sha256: null, correspondenceId: null, purposes: ['tech_agreement'] },
      { documentId: 'doc-v2-param', origin: 'carried', fromVersionId: 'v2', sha256: null, correspondenceId: null, purposes: ['tech_agreement'] },
    ],
    snapshotFields: [
      { ...extract('l3', '90 kW', '电机', 'doc-v2-param'), itemCode: 'P2' },
    ],
  });

  const chain = listComparableBaseVersions(v3, [v3, v2, v1]);
  assert.deepEqual(
    chain.map((c) => c.id),
    ['v2', 'v1'],
  );

  // 切到 v3 对比 v1（首报）：v2 补交的 doc-v2-param 必须算作相对 v1 的新增，不能沿用 v3 的 carried
  const dVsV1 = diffVersions({
    kind: 'live',
    canViewPrice: true,
    versions: [v3, v2, v1],
    currentVersion: v3,
    baseVersionId: 'v1',
  })!;
  assert.equal(dVsV1.previousVersionNo, 1);
  assert.equal(dVsV1.isDirectPrevious, false);
  assert.equal(dVsV1.scopeChangedBetweenVersions, true);
  assert.deepEqual(
    dVsV1.documentDiff.received.map((d) => d.documentId).sort(),
    ['doc-q3', 'doc-v2-param'],
  );
  assert.deepEqual(
    dVsV1.documentDiff.carried.map((d) => d.documentId),
    ['doc-common'],
  );
  // 带 itemCode 的字段仍保留原 label 以防 FieldMark 匹配失效（单设备行同位号不重复加 [P2] 前缀）
  assert.equal(dVsV1.lineDiffsById.l3.fields[0].label, '电机');
  assert.equal(dVsV1.lineDiffsById.l3.fields[0].displayLabel, '电机');
  assert.equal(dVsV1.lineDiffsById.l3.quietBadge, '改型');
  assert.ok(dVsV1.lineDiffsById.l3.previousSearchText?.includes('XHC106'));

  // 单设备行：v1 未填 itemCode 与 v2 补填本行 itemCode 同值时必须归并配对（防海川重工 M3 14 条假参数变动）
  const sameParamDifferentItemCode = compare(
    ver(1, [row('m3-1', 'QY-MKFJ-XLQ-M3', 1, '160000')], {
      snapshotFields: [extract('m3-1', '磨矿闭路分级 41.67t/h', '设计工况')],
    }),
    ver(2, [row('m3-2', 'QY-MKFJ-XLQ-M3', 1, '106000')], {
      snapshotFields: [
        { ...extract('m3-2', '磨矿闭路分级 41.67t/h', '设计工况'), itemCode: 'QY-MKFJ-XLQ-M3' },
      ],
    }),
  );
  assert.equal(sameParamDifferentItemCode.lineDiffsById['m3-2'].fields.length, 0);
  assert.equal(sameParamDifferentItemCode.paramAddedCount, 0);
  assert.equal(sameParamDifferentItemCode.paramRemovedCount, 0);

  // 自动从 fields 投影回写到 conditionNote/techNote/supplierRequirements 时，绝不重复产出 supplyCondition 大段文字
  const projectedFromFields = compare(
    ver(1, [row('c1-old', 'C1', 1, '680000')], { snapshotFields: [] }),
    ver(
      2,
      [
        row('c1-new', 'C1', 1, '680000', {
          conditionNote: '供货范围：含消泡桶、液压站等17项；未列支承钢支腿',
          techNote: '电机 5.5 kW，Y-132S-4',
          supplierRequirements: {
            conditions: '',
            specs: [{ name: '电机', value: '5.5 kW', sourceType: 'supplier' } as never],
          },
        }),
      ],
      {
        snapshotFields: [
          extract('c1-new', '5.5 kW，Y-132S-4', '电机'),
          {
            ...extract('c1-new', '含消泡桶、液压站等17项；未列支承钢支腿', '供货范围'),
            group: 'supply',
          },
        ],
      },
    ),
  );
  assert.equal(projectedFromFields.lineDiffsById['c1-new'].supplyCondition, undefined);
  assert.equal(projectedFromFields.lineDiffsById['c1-new'].fields.length, 2);

  // 纯调价平时态 quietBadge 为 null
  const purePrice = compare(
    ver(1, [row('p1', 'P4', 1, '63500000', { supplierSpecText: 'XHCS420' })]),
    ver(2, [row('p2', 'P4', 1, '62000000', { supplierSpecText: 'XHCS420' })]),
  );
  assert.equal(purePrice.lineDiffsById.p2.quietBadge, null);

  // NFKC 与占位词防误伤回归
  assert.notEqual(normEngineeringText('10²'), normEngineeringText('102'));
  assert.notEqual(normEngineeringText('15 m³'), normEngineeringText('15 m3'));
  assert.equal(normEngineeringText('零件 Ａ'), normEngineeringText('零件 A'));
  assert.equal(isMeaningfulTermValue('报价单未写明税率，明确不含运费'), true);
  assert.equal(isMeaningfulTermValue('报价单未写明'), false);
});

test('重复键旧行全消失不再静默吞删减，预演核对单准确提示上版变化与表头摘录冲突', () => {
  const dupGone = compare(
    ver(1, [row('x1', 'A', 1, '100'), row('x2', 'A', 2, '200')]),
    ver(2, []),
  );
  assert.equal(dupGone.lineRemovedCount, 2);

  const md = buildQuotePreviewSummaryMarkdown({
    supplierName: '北方矿冶',
    roundNo: 1,
    proposalCode: 'S1',
    supplierVersionNo: 3,
    entryRevision: 1,
    dto: {
      publishMode: 'new_supplier_version',
      triggerType: 'post_append_rebid',
      currency: 'CNY',
      minorUnit: 2,
      coverTotalMinor: '1175960000',
      taxMode: 'tax_included',
      taxRate: null,
      commercialTerms: { paymentTerms: '预付40%' },
      lines: [],
      receipt: {
        invitationLock: 1,
        documents: [],
        origins: [],
        fields: [
          {
            id: 'f-pay',
            lineNo: 0,
            group: 'line',
            quoteSection: 'commercial',
            label: '付款方式',
            value: '预付30%',
            pins: [{ documentId: 'd1', page: 1 }],
          },
        ],
        suggestions: [],
        issues: [],
      },
    },
    previousVersion: {
      supplierVersionNo: 2,
      deliveryTerms: null,
      validUntil: null,
      taxMode: 'tax_included',
      taxRate: null,
      currency: 'CNY',
      minorUnit: 2,
      coverTotalMinor: '1195250000',
      computedLinesTotalMinor: '1195250000',
      commercialTerms: { paymentTerms: '预付30%' },
      commercialConditions: [],
      snapshotFields: [
        { ...extract('', '预付30%', '付款方式'), quoteSection: 'commercial' },
        { ...extract('', '船舶漆涂装', '表面涂装'), quoteSection: 'technical' },
      ],
    },
  });
  assert.match(md, /表头与摘录一致性提醒/);
  assert.match(md, /与上一版（v2）核对/);
  assert.match(md, /表面涂装/);
});
