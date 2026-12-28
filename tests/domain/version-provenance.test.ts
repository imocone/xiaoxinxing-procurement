import test from 'node:test';
import { sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { versionEvidence } from '../../server/modules/responses/quote-evidence';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { diffVersions, withChangeAnchors } from '../../shared/version-diff';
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
    coverTotalMinor: '1340500000',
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

test('青峰主动补四份参数，原单 1340.50 万不变，筛选沿真实设备树保留主机并排除无关行', () => {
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
    { coverTotalMinor: '1313250000' },
  );
  const d = compare(a, b);
  assert.equal(d.totalDeltaMinor, '-27250000');
  assert.equal(d.totalDeltaPct, '-2.03');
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
    'client/src/pages/workbench/QuoteMatrix.tsx',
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
