import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  filterDocumentPurposes,
  parseDocumentPurposeGroups,
  parseDocumentPurposes,
  parseTrimmedStringArray,
  validateDocumentPurposesWrite,
  validateRegisterDocumentInput,
} from '../../server/domain/document-purposes';
import {
  isUuidString,
  parseOptionalUuidQuery,
} from '../../server/domain/uuid-validation';
import { deriveCompletenessFromPurposes } from '../../server/domain/money';
import { assertNoSplittableUnallocatedGroups } from '../../server/domain/receipt';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const VALID_UUID = 'ad451f89-7787-4d76-a7dc-d27cea8a66d6';
const VALID_UUID_2 = '01955A10-1234-7ABC-9DEF-0123456789AB';

test('document purpose read parsers preserve legacy semantics while blocking nested-array coercion', () => {
  // Single link read-side (`documents.service` & `responses.service`)
  assert.deepEqual(parseDocumentPurposes(null), ['other']);
  assert.deepEqual(parseDocumentPurposes(undefined), ['other']);
  assert.deepEqual(parseDocumentPurposes([]), ['other']);
  assert.deepEqual(parseDocumentPurposes(['unknown']), ['other']);
  // Never JSON.parse stringified JSON (protects historical completeness).
  assert.deepEqual(parseDocumentPurposes('["quote"]'), ['other']);
  // Mixed valid + invalid preserves valid entries and order without dedupe/trim.
  assert.deepEqual(parseDocumentPurposes(['quote', 'bad', 'tech_agreement', 'quote']), [
    'quote',
    'tech_agreement',
    'quote',
  ]);
  assert.deepEqual(parseDocumentPurposes([' quote ']), ['other']);
  // Reject nested-array coercion (`String(['quote']) === 'quote'`) so read aligns with DB trigger & write side.
  assert.deepEqual(filterDocumentPurposes([['quote'], { toString: () => 'quote' }]), []);
  assert.deepEqual(parseDocumentPurposes([['quote']]), ['other']);

  // 2D grouped read-side (`reporting.service`): skips invalid/empty groups without padding `['other']`.
  assert.deepEqual(parseDocumentPurposeGroups(null), []);
  assert.deepEqual(parseDocumentPurposeGroups([]), []);
  assert.deepEqual(parseDocumentPurposeGroups('["quote"]'), []);
  assert.deepEqual(
    parseDocumentPurposeGroups([
      ['quote', 'tech_agreement'],
      ['invalid_only'],
      'not-array',
      [],
      [['quote']],
      ['clarification_reply', 'bogus'],
    ]),
    [['quote', 'tech_agreement'], ['clarification_reply']],
  );

  // Single file with both quote & tech_agreement yields identical completeness across responses & reporting.
  const combined = parseDocumentPurposes(['quote', 'tech_agreement']);
  const grouped = parseDocumentPurposeGroups([['quote', 'tech_agreement']]);
  assert.deepEqual(
    deriveCompletenessFromPurposes([combined]),
    deriveCompletenessFromPurposes(grouped),
  );
});

test('validateDocumentPurposesWrite & validateRegisterDocumentInput reject malformed inputs with 400 (zero TypeError)', () => {
  assert.deepEqual(validateDocumentPurposesWrite(['quote']), ['quote']);
  assert.deepEqual(validateDocumentPurposesWrite(['quote', 'tech_agreement']), [
    'quote',
    'tech_agreement',
  ]);
  assert.equal(validateDocumentPurposesWrite(undefined), null);
  assert.equal(validateDocumentPurposesWrite(null), null);
  assert.equal(validateDocumentPurposesWrite([]), null);
  assert.equal(validateDocumentPurposesWrite('quote'), null);
  assert.equal(validateDocumentPurposesWrite(['quote', 'invalid']), null);
  assert.equal(validateDocumentPurposesWrite([['quote']]), null);
  assert.equal(validateDocumentPurposesWrite([' quote ']), null);

  // Valid project document without link
  const okProject = validateRegisterDocumentInput({
    projectId: VALID_UUID,
    fileName: '  报报价单.pdf  ',
    fileExt: ' PDF ',
    uploadRequestId: ' req-1 ',
    validUntil: '  ',
  });
  assert.equal(okProject.ok, true);
  if (okProject.ok) {
    assert.equal(okProject.value.fileName, '报报价单.pdf');
    assert.equal(okProject.value.fileExt, 'pdf');
    assert.equal(okProject.value.uploadRequestId, 'req-1');
    assert.equal(okProject.value.validUntil, null);
    assert.equal(okProject.value.containsPrice, false);
  }

  // Valid project document with quote purpose forces containsPrice=true
  const okQuote = validateRegisterDocumentInput({
    projectId: VALID_UUID,
    supplierId: VALID_UUID_2,
    fileName: 'quote.pdf',
    containsPrice: false,
    link: { purposes: ['quote'], correspondenceId: VALID_UUID },
  });
  assert.equal(okQuote.ok, true);
  if (okQuote.ok) {
    assert.equal(okQuote.value.containsPrice, true);
    assert.equal(okQuote.value.link?.correspondenceId, VALID_UUID);
  }

  // Valid supplier qualification forces containsPrice=true
  const okQual = validateRegisterDocumentInput({
    docScope: 'supplier_qualification',
    supplierId: VALID_UUID,
    fileName: 'ISO9001.pdf',
  });
  assert.equal(okQual.ok, true);
  if (okQual.ok) {
    assert.equal(okQual.value.containsPrice, true);
  }

  // Non-string fields, non-integer/overflow fileSize, and invalid boolean/enum values MUST fail cleanly with 400!
  for (const badField of [
    { fileName: 1 },
    { fileName: 'ok.pdf', fileExt: 1 },
    { fileName: 'ok.pdf', uploadRequestId: 1 },
    { fileName: 'ok.pdf', validUntil: 1 },
    { fileName: 'ok.pdf', notes: 123 },
    { fileName: 'ok.pdf', fileSize: -1 },
    { fileName: 'ok.pdf', fileSize: 1.5 },
    { fileName: 'ok.pdf', fileSize: 1e20 },
    { fileName: 'ok.pdf', containsPrice: 'false' },
    { fileName: 'ok.pdf', storageType: 'bad' },
    { fileName: 'ok.pdf', docScope: 'bad' },
    { fileName: 'ok.pdf', link: { purposes: ['other'], projectOnly: 'false' } },
  ]) {
    const res = validateRegisterDocumentInput({ projectId: VALID_UUID, ...badField });
    assert.equal(res.ok, false, `Expected failure for ${JSON.stringify(badField)}`);
  }

  // Falsy non-empty optional UUID values (`false`, `0`) & invalid link UUIDs MUST be rejected!
  for (const badUuid of [
    { projectId: VALID_UUID, supplierId: false, fileName: 'a.pdf' },
    { projectId: VALID_UUID, supplierId: 0, fileName: 'a.pdf' },
    { projectId: VALID_UUID, supplierId: 'not-uuid', fileName: 'a.pdf' },
    { projectId: 'not-uuid', fileName: 'a.pdf' },
    {
      projectId: VALID_UUID,
      fileName: 'a.pdf',
      link: { purposes: ['quote'], correspondenceId: 'bad-id' },
    },
    { projectId: VALID_UUID, fileName: 'a.pdf', link: {} },
    { projectId: VALID_UUID, fileName: 'a.pdf', link: [] },
    { projectId: VALID_UUID, fileName: 'a.pdf', link: { purposes: ['quote', 1] } },
    { projectId: VALID_UUID, fileName: 'a.pdf', link: { purposes: [] } },
  ]) {
    const res = validateRegisterDocumentInput(badUuid);
    assert.equal(res.ok, false, `Expected UUID/link failure for ${JSON.stringify(badUuid)}`);
  }
});

test('parseTrimmedStringArray matches legacy parseTags & parseStringArray semantics', () => {
  assert.deepEqual(parseTrimmedStringArray(null), []);
  assert.deepEqual(parseTrimmedStringArray('["a"]'), []);
  assert.deepEqual(parseTrimmedStringArray(['  碎矿 ', '', '   ', '浮选', '碎矿']), [
    '碎矿',
    '浮选',
    '碎矿',
  ]);
});

test('UUID validation helpers enforce standard UUID format and harden optional query params', () => {
  assert.equal(isUuidString(VALID_UUID), true);
  assert.equal(isUuidString('00000000-0000-0000-0000-000000000000'), true);
  assert.equal(isUuidString(VALID_UUID_2), true);
  assert.equal(isUuidString('EV-CRUSH'), false);
  assert.equal(isUuidString('not-a-uuid'), false);
  assert.equal(isUuidString(`${VALID_UUID} `), false);
  assert.equal(isUuidString(null), false);

  assert.deepEqual(parseOptionalUuidQuery(undefined), { ok: true, value: undefined });
  assert.deepEqual(parseOptionalUuidQuery(null), { ok: true, value: undefined });
  assert.deepEqual(parseOptionalUuidQuery(''), { ok: true, value: undefined });
  assert.deepEqual(parseOptionalUuidQuery(VALID_UUID), { ok: true, value: VALID_UUID });
  assert.deepEqual(parseOptionalUuidQuery('bad-id'), { ok: false });
  assert.deepEqual(parseOptionalUuidQuery([VALID_UUID, VALID_UUID]), { ok: false });

  // Verify NestJS pipe implementations delegate to these helpers with 404 / 400 exceptions.
  const pipeSrc = fs.readFileSync(
    path.join(ROOT, 'server/common/pipes/uuid-param.pipe.ts'),
    'utf8',
  );
  assert.match(pipeSrc, /class ParseUuidNotFoundPipe[\s\S]*?throw new NotFoundException/);
  assert.match(pipeSrc, /class ParseOptionalUuidQueryPipe[\s\S]*?throw new BadRequestException/);
});

test('Phase 6 controller & service guardrails: 92 UUID path params protected, exact 1 eventKey excluded, zero duplicate parsers', () => {
  const controllerFiles = [
    'server/modules/sourcing/sourcing.controller.ts',
    'server/modules/project-requirements/project-requirements.controller.ts',
    'server/modules/evaluation/evaluation.controller.ts',
    'server/modules/responses/responses.controller.ts',
    'server/modules/documents-auth/documents.controller.ts',
    'server/modules/reporting/reporting.controller.ts',
  ];
  const uuidParamNames = new Set([
    'projectId',
    'supplierId',
    'invitationId',
    'correspondenceId',
    'itemId',
    'packageId',
    'clarificationId',
    'scenarioId',
    'proposalId',
    'documentId',
  ]);

  let validatedUuidParamCount = 0;
  let eventKeyCount = 0;
  for (const relPath of controllerFiles) {
    const src = fs.readFileSync(path.join(ROOT, relPath), 'utf8');
    const paramMatches = [...src.matchAll(/@Param\(\s*'([^']+)'(?:\s*,\s*([^)]+))?\)/g)];
    for (const match of paramMatches) {
      const paramName = match[1];
      const pipeArg = (match[2] ?? '').trim();
      if (uuidParamNames.has(paramName)) {
        assert.equal(
          pipeArg,
          'ParseUuidNotFoundPipe',
          `${relPath}: @Param('${paramName}') must use ParseUuidNotFoundPipe`,
        );
        validatedUuidParamCount += 1;
      } else {
        assert.equal(
          paramName,
          'eventKey',
          `${relPath}: unexpected non-UUID @Param('${paramName}')`,
        );
        assert.equal(
          pipeArg,
          '',
          `${relPath}: @Param('eventKey') is a business string and MUST NOT use a UUID pipe`,
        );
        eventKeyCount += 1;
      }
    }
  }
  assert.equal(validatedUuidParamCount, 92, 'All 92 UUID path params across 6 controllers must be piped');
  assert.equal(eventKeyCount, 1, 'Exactly 1 business-string @Param("eventKey") must remain unpiped');

  // Optional invitationId query params must use ParseOptionalUuidQueryPipe.
  for (const relPath of [
    'server/modules/evaluation/evaluation.controller.ts',
    'server/modules/responses/responses.controller.ts',
  ]) {
    const src = fs.readFileSync(path.join(ROOT, relPath), 'utf8');
    assert.match(src, /@Query\('invitationId',\s*ParseOptionalUuidQueryPipe\)/);
  }

  // LettersController shares assertLetterUuid (backed by isUuidString in sourcing-validation.ts) while preserving its 400 contract & :format enum check.
  const lettersSrc = fs.readFileSync(
    path.join(ROOT, 'server/modules/sourcing/letters.controller.ts'),
    'utf8',
  );
  const sourcingValidationSrc = fs.readFileSync(
    path.join(ROOT, 'server/domain/sourcing-validation.ts'),
    'utf8',
  );
  assert.match(lettersSrc, /assertLetterUuid/);
  assert.match(sourcingValidationSrc, /isUuidString/);
  assert.match(lettersSrc, /format !== 'docx' && format !== 'pdf'/);

  // Zero duplicated local parsers in services.
  const serviceChecks = [
    { file: 'server/modules/documents-auth/documents.service.ts', forbidden: /\bconst parsePurposes\b/ },
    { file: 'server/modules/responses/responses.service.ts', forbidden: /\bconst parsePurposes\b/ },
    { file: 'server/modules/reporting/reporting.service.ts', forbidden: /\bconst parseDocPurposesList\b/ },
    { file: 'server/modules/project-requirements/items.service.ts', forbidden: /\bconst parseTags\b/ },
    {
      file: 'server/modules/project-requirements/projects-suppliers.service.ts',
      forbidden: /\bconst parseStringArray\b/,
    },
  ];
  for (const { file, forbidden } of serviceChecks) {
    const src = fs.readFileSync(path.join(ROOT, file), 'utf8');
    assert.doesNotMatch(src, forbidden, `${file} must use shared server/domain/document-purposes.ts`);
  }
});

test('Phase 6 CSS cross-file contracts: dead rules removed, icon-only toolbar buttons safe, ReviewDesk & tree aligned', () => {
  const procCss = fs.readFileSync(path.join(ROOT, 'client/src/components/procurement.css'), 'utf8');
  const treeCss = fs.readFileSync(
    path.join(ROOT, 'client/src/pages/items/equipment-tree.css'),
    'utf8',
  );
  const branchCss = fs.readFileSync(
    path.join(ROOT, 'client/src/pages/workbench/equipment-branch.css'),
    'utf8',
  );
  const deskCss = fs.readFileSync(
    path.join(ROOT, 'client/src/pages/workbench/review-desk.css'),
    'utf8',
  );

  // Verified dead rules removed, and icon-only buttons in .work-bar never stripped of SVG.
  assert.doesNotMatch(procCss, /\.work-rail-toggle\b/);
  assert.doesNotMatch(procCss, /\.work-back\b/);
  assert.doesNotMatch(procCss, /@container\s*\(\s*max-width:\s*254px\s*\)/);
  assert.doesNotMatch(procCss, /\.work-bar:not\(\.work-bar-comparison\)\s+button\s+svg/);
  assert.doesNotMatch(procCss, /\.work-tab-seg\b/);

  // Cross-file ReviewDesk docking contract (860px / 1199px) aligned between procurement.css and review-desk.css.
  assert.match(procCss, /@media\s*\(\s*min-width:\s*860px\s*\)\s*and\s*\(\s*max-width:\s*1199px\s*\)/);
  assert.match(deskCss, /@media\s+screen\s+and\s*\(\s*min-width:\s*860px\s*\)\s*and\s*\(\s*max-width:\s*1199px\s*\)/);

  // Cross-file equipment tree container contract (610px / 960px) aligned across all 3 stylesheets.
  assert.match(procCss, /@container\s*\(\s*width\s*<\s*610px\s*\)/);
  assert.match(procCss, /@container\s*\(\s*width\s*>\s*960px\s*\)/);
  assert.match(treeCss, /610px/);
  assert.match(treeCss, /960px/);
  assert.match(branchCss, /610px/);
  assert.match(branchCss, /960px/);

  // Consolidated single @media (pointer: coarse) block placed after @container (max-width: 780px)
  // so tablet .quote-head .pane-controls button keeps 40x40px hit area.
  const coarseMatches = procCss.match(/@media\s*\(\s*pointer:\s*coarse\s*\)/g) ?? [];
  assert.equal(coarseMatches.length, 1, 'procurement.css should consolidate pointer: coarse into 1 block');
  assert.match(procCss, /\.quote-head\s+\.pane-controls\s+button\s*\{\s*width:\s*40px;\s*height:\s*40px;/);
  assert.ok(
    procCss.lastIndexOf('@media (pointer: coarse)') > procCss.lastIndexOf('@container (max-width: 780px)'),
    'pointer: coarse must appear after @container (max-width: 780px) so touch buttons stay 40px',
  );
});

test('assertNoSplittableUnallocatedGroups: 后端防漏拆把关与 Python Skill 同源（拦可拆合报、不误杀自控/打包/多报项）', () => {
  const idA5 = '11111111-1111-4111-8111-111111111101';
  const idB8 = '11111111-1111-4111-8111-111111111102';
  const idB9 = '11111111-1111-4111-8111-111111111103';
  const scopeQty = new Map<string, string | null>([
    [idA5, '1'],
    [idB8, '1'],
    [idB9, '1'],
  ]);

  // 1) 3 台 XCF-8 有明确单价且数量与 A5/B8/B9 发函需求之和（1+1+1=3）精确一致 -> 必须拦截
  assert.throws(
    () =>
      assertNoSplittableUnallocatedGroups({
        origins: [
          {
            lineNo: 1,
            order: 1,
            kind: 'extra',
            groupCodes: ['QY-LHF-FXJ-A5', 'QY-WCF-FXJ-B8', 'QY-WCF-FXJ-B9'],
            groupItemIds: [idA5, idB8, idB9],
          },
        ],
        lines: [
          {
            lineNo: 1,
            supplierItemName: '浮选机',
            quantityNum: '3',
            unitPriceDecimal: '57600',
            supplierLineTotalMinor: '17280000',
            itemLinks: [],
          },
        ],
        scopeQuantityByItemId: scopeQty,
        minorUnit: 2,
      }),
    /必须按发函工位拆分为 3 行 allocated/,
  );

  // 2) 当 A5/B8/B9 已被主行覆盖后，同 3 工位的 3 套液位自控 groupCodes 必须放行（零误杀）
  assert.doesNotThrow(() =>
    assertNoSplittableUnallocatedGroups({
      origins: [
        { lineNo: 1, order: 1, kind: 'allocated' },
        { lineNo: 2, order: 1, kind: 'allocated' },
        { lineNo: 3, order: 1, kind: 'allocated' },
        {
          lineNo: 4,
          order: 2,
          kind: 'extra',
          groupCodes: ['QY-LHF-FXJ-A5', 'QY-WCF-FXJ-B8', 'QY-WCF-FXJ-B9'],
          groupItemIds: [idA5, idB8, idB9],
        },
      ],
      lines: [
        { lineNo: 1, supplierItemName: '浮选机', quantityNum: '1', unitPriceDecimal: '57600', supplierLineTotalMinor: '5760000', itemLinks: [{ projectItemId: idA5, coverageRole: 'supply_primary' }] },
        { lineNo: 2, supplierItemName: '浮选机', quantityNum: '1', unitPriceDecimal: '57600', supplierLineTotalMinor: '5760000', itemLinks: [{ projectItemId: idB8, coverageRole: 'supply_primary' }] },
        { lineNo: 3, supplierItemName: '浮选机', quantityNum: '1', unitPriceDecimal: '57600', supplierLineTotalMinor: '5760000', itemLinks: [{ projectItemId: idB9, coverageRole: 'supply_primary' }] },
        { lineNo: 4, supplierItemName: '液位自动控制系统', quantityNum: '3', unitPriceDecimal: '48000', supplierLineTotalMinor: '14400000', itemLinks: [] },
      ],
      scopeQuantityByItemId: scopeQty,
      minorUnit: 2,
    }),
  );

  // 3) 打包 1 套（泡沫槽/电控柜）或数量不等（多报 1 个尾矿箱）-> 必须放行
  assert.doesNotThrow(() =>
    assertNoSplittableUnallocatedGroups({
      origins: [
        { lineNo: 1, order: 1, kind: 'extra', groupCodes: ['QY-LHF-FXJ-A5', 'QY-WCF-FXJ-B8'], groupItemIds: [idA5, idB8] },
        { lineNo: 2, order: 2, kind: 'extra', groupCodes: ['QY-LHF-FXJ-A5', 'QY-WCF-FXJ-B8'], groupItemIds: [idA5, idB8] },
      ],
      lines: [
        { lineNo: 1, supplierItemName: '泡沫槽', quantityNum: '1', unitPriceDecimal: '7300', supplierLineTotalMinor: '730000', itemLinks: [] },
        { lineNo: 2, supplierItemName: '尾矿箱', quantityNum: '3', unitPriceDecimal: '17800', supplierLineTotalMinor: '5340000', itemLinks: [] },
      ],
      scopeQuantityByItemId: scopeQty,
      minorUnit: 2,
    }),
  );

  // 4) 纯配套厂单报非主机本体，显式填 keepGroupedReason -> 必须放行
  assert.doesNotThrow(() =>
    assertNoSplittableUnallocatedGroups({
      origins: [
        {
          lineNo: 1,
          order: 1,
          kind: 'extra',
          groupCodes: ['QY-LHF-FXJ-A5', 'QY-WCF-FXJ-B8', 'QY-WCF-FXJ-B9'],
          groupItemIds: [idA5, idB8, idB9],
          keepGroupedReason: '非浮选机主机本体，不可按主设备拆分',
        },
      ],
      lines: [
        { lineNo: 1, supplierItemName: '液位自动控制系统', quantityNum: '3', unitPriceDecimal: '48000', supplierLineTotalMinor: '14400000', itemLinks: [] },
      ],
      scopeQuantityByItemId: scopeQty,
      minorUnit: 2,
    }),
  );
});
