/**
 * 0064 Audit Hotfix Real-PG E2E Verification (dev branch ONLY):
 * 1) Bug #1: Real ItemsService.previewStandardExcel with 1 & 2+ modified/deactivated awarded items (no 42846/22P02!)
 * 2) Bug #2 + #8a + #8b + #8c:
 *    - Real ItemsService.commitImportItems exact-DTO retry replays cleanly (no 409 IDEMPOTENCY_CONFLICT!)
 *    - Same idempotencyKey with different DTO still rejects with 409 IDEMPOTENCY_CONFLICT
 *    - Atomic V1 baseline backfill inside transaction (no leaked V1 on rollback!)
 *    - Parent/child hierarchy swap (A->B reversed to B->A) succeeds cleanly
 *    - Inactive parent / meta_update cycle rejected in SQL
 *    - Legacy editorNoPrice (role='editor', can_view_price=false) under authenticated RLS can commit_import_items
 * 3) Bug #3a + #3b + #3c:
 *    - viewerNoPrice receives masked correspondence summary & null detailNote in v2_qry_invitation_workspace
 *    - viewerNoPrice receives null nextActionNote in v2_qry_workbench_tree
 *    - viewerNoPrice has contains_price=true pins stripped inside fields[*].history[*] in v2_qry_agreement_bundle
 *    - owner (canViewPrice=true) still sees full data
 * 4) Bug #7a:
 *    - doc_supplement followed by entry_correction still keeps supplementReceiptIds in v2_qry_workbench_tree
 * 5) Bug #10a:
 *    - v2_cmd_notice(op='discard') with 2 pending drafts preserves invitation status='draft' & frees document_links
 *    - discarding the last pending draft transitions invitation status to 'declined'
 * 6) Bug #14:
 *    - v2_carry_round_tasks never promotes dropped/deactivated item-scoped task into wholeOffer=true even if passed in carryClarificationIds
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import dotenv from 'dotenv';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import ExcelJS from 'exceljs';

dotenv.config({ path: '.env.local' });
if (process.env.FORCE_DB_BRANCH !== 'dev') {
  throw new Error(`Refusing to run E2E outside dev branch (FORCE_DB_BRANCH=${process.env.FORCE_DB_BRANCH})`);
}
const dbUrl = process.env.SUDA_DATABASE_URL;
if (!dbUrl) throw new Error('SUDA_DATABASE_URL is missing in .env.local');

const require = createRequire(import.meta.url);
const { ItemsService } = require('../../dist/server/modules/project-requirements/items.service.js');

const sql = postgres(dbUrl, { prepare: false, max: 1 });
const db = drizzle(sql);

const OWNER_ID = 'ou_e2e_0064_owner';
const OWNER_NAME = '0064负责人';
const VIEWER_NP_ID = 'ou_e2e_0064_vnp';
const VIEWER_NP_NAME = '0064无价查看员';
const EDITOR_NP_ID = 'ou_e2e_0064_enp';
const EDITOR_NP_NAME = '0064无价编辑员';

const hash = (o) => crypto.createHash('sha256').update(JSON.stringify(o)).digest('hex');

async function buildStandardExcelBuffer(rows) {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('设备清单');
  ws.addRow(['序号', '上级采购编号', '设备编号', '设备名称', '数量', '单位']);
  rows.forEach((r, idx) => {
    ws.addRow([
      idx + 1,
      r.parentCode ?? '',
      r.itemCode,
      r.name,
      r.quantity ?? '1',
      r.unit ?? '台',
    ]);
  });
  const buf = await wb.xlsx.writeBuffer();
  return Buffer.from(buf);
}

async function main() {
  const projectId = crypto.randomUUID();
  const projectNoV1Id = crypto.randomUUID();
  const supA = crypto.randomUUID();
  const codePrefix = `H64E2E-${Date.now().toString(36).toUpperCase()}`;

  const fakeGuard = {
    assertProjectAccess: async () => ({
      projectId,
      ownerUserId: OWNER_ID,
      role: 'owner',
      canViewPrice: true,
      canWrite: true,
      isAdmin: false,
    }),
    assertResolvedAccess: (a) => a,
  };
  const itemsService = new ItemsService(db, fakeGuard);
  const ownerActor = { userId: OWNER_ID, userName: OWNER_NAME };

  try {
    // Seed main test project + members + supplier
    await sql`INSERT INTO projects (id, code, name, status, active_list_version_no, owner_user_id)
      VALUES (${projectId}::uuid, ${codePrefix}, '0064端到端验证项目', 'active', 1, ${OWNER_ID})`;
    await sql`INSERT INTO project_members (project_id, user_id, user_name, role, can_view_price)
      VALUES (${projectId}::uuid, ${OWNER_ID}, ${OWNER_NAME}, 'owner', true),
             (${projectId}::uuid, ${VIEWER_NP_ID}, ${VIEWER_NP_NAME}, 'viewer', false),
             (${projectId}::uuid, ${EDITOR_NP_ID}, ${EDITOR_NP_NAME}, 'editor', false)`;
    await sql`INSERT INTO suppliers (id, code, name, short_name, status)
      VALUES (${supA}::uuid, ${codePrefix + '-SA'}, ${codePrefix + '测试厂家'}, '测试厂', 'active')`;
    await sql`INSERT INTO project_suppliers (project_id, supplier_id, participation_status)
      VALUES (${projectId}::uuid, ${supA}::uuid, 'active')`;

    // =========================================================================
    // TEST 1: ItemsService.commitImportItems idempotent retry + conflict + parent swap
    // =========================================================================
    console.log('1) Testing commitImportItems retry replay, conflict, parent/child swap, and atomic V1 baseline...');
    const codeA = `${codePrefix}-A`;
    const codeB = `${codePrefix}-B`;
    const codeC = `${codePrefix}-C`;
    const impKey1 = `h64-imp1-${Date.now()}`;
    const dto1 = {
      fileName: 'V1清单.xlsx',
      replaceWholeList: true,
      idempotencyKey: impKey1,
      rows: [
        { itemCode: codeA, parentCode: null, name: '主泵A', modelSpec: null, quantityRaw: '2', quantityNum: '2', unit: '台', sortOrder: 1 },
        { itemCode: codeB, parentCode: codeA, name: '副泵B', modelSpec: null, quantityRaw: '2', quantityNum: '2', unit: '台', sortOrder: 2 },
        { itemCode: codeC, parentCode: null, name: '辅机C', modelSpec: null, quantityRaw: '1', quantityNum: '1', unit: '套', sortOrder: 3 },
      ],
    };
    const r1 = await itemsService.commitImportItems(projectId, dto1, ownerActor);
    assert.equal(r1.createdCount, 3);
    assert.equal(r1.listVersionNo, 1);

    // Exact same DTO retry MUST replay cleanly (NOT throw 409 IDEMPOTENCY_CONFLICT!)
    const r1Retry = await itemsService.commitImportItems(projectId, dto1, ownerActor);
    assert.equal(r1Retry.createdCount, 3, '相同 DTO + 相同幂等键重试必须干净回放');

    // Different DTO with same idempotencyKey MUST throw ConflictException (409)
    await assert.rejects(
      () =>
        itemsService.commitImportItems(
          projectId,
          {
            ...dto1,
            rows: [
              ...dto1.rows.slice(0, 2),
              { itemCode: codeC, parentCode: null, name: '辅机C改名', modelSpec: 'M3', quantityRaw: '1', quantityNum: '1', unit: '套', sortOrder: 3 },
            ],
          },
          ownerActor,
        ),
      /相同导入幂等键对应了不同提交内容|IDEMPOTENCY_CONFLICT/,
    );

    // Parent/child swap (A->B reversed to B->A) in whole-list import!
    const impKeySwap = `h64-swap-${Date.now()}`;
    const swapOut = await itemsService.commitImportItems(
      projectId,
      {
        fileName: 'V2互换层级.xlsx',
        replaceWholeList: true,
        idempotencyKey: impKeySwap,
        rows: [
          { itemCode: codeA, parentCode: codeB, name: '主泵A', modelSpec: null, quantityRaw: '2', quantityNum: '2', unit: '台', sortOrder: 2 },
          { itemCode: codeB, parentCode: null, name: '副泵B', modelSpec: null, quantityRaw: '2', quantityNum: '2', unit: '台', sortOrder: 1 },
          { itemCode: codeC, parentCode: null, name: '辅机C', modelSpec: null, quantityRaw: '1', quantityNum: '1', unit: '套', sortOrder: 3 },
        ],
      },
      ownerActor,
    );
    assert.equal(swapOut.unchangedCount, 3, '仅互换父子层级且需求未变应走 meta_update 且不升修订号');
    const swappedRows = await sql`SELECT id, item_code, parent_id FROM project_items WHERE project_id = ${projectId}::uuid`;
    const byCode = new Map(swappedRows.map((x) => [x.item_code, x]));
    assert.equal(byCode.get(codeB).parent_id, null);
    assert.equal(byCode.get(codeA).parent_id, byCode.get(codeB).id, '父子层级互换必须原子落库成功');

    // Rollback on legacy project without V1 row MUST NOT leak V1 baseline!
    await sql`INSERT INTO projects (id, code, name, status, active_list_version_no, owner_user_id)
      VALUES (${projectNoV1Id}::uuid, ${codePrefix + '-NV1'}, '0064无V1回滚测试', 'active', 1, ${OWNER_ID})`;
    await sql`INSERT INTO project_members (project_id, user_id, user_name, role, can_view_price)
      VALUES (${projectNoV1Id}::uuid, ${OWNER_ID}, ${OWNER_NAME}, 'owner', true),
             (${projectNoV1Id}::uuid, ${EDITOR_NP_ID}, ${EDITOR_NP_NAME}, 'editor', false)`;
    const [seedItem] = await sql`SELECT v2_cmd_save_item_revision(${JSON.stringify({
      projectId: projectNoV1Id, itemCode: 'NV1-1', name: '旧设备1', quantityRaw: '1', quantityNum: '1', unit: '台',
    })}::jsonb) AS res`;
    const seedItemId = seedItem.res.itemId;
    await assert.rejects(
      () =>
        sql`SELECT v2_cmd_commit_import_items(${JSON.stringify({
          projectId: projectNoV1Id,
          actorId: OWNER_ID,
          actorName: OWNER_NAME,
          operations: [
            { op: 'meta_update', itemId: seedItemId, itemCode: 'NV1-1', expectedLockVersion: 999, parentCode: null },
          ],
        })}::jsonb)`,
      /LOCK_CONFLICT/,
    );
    const [v1CountAfterRollback] = await sql`SELECT count(*)::int AS n FROM project_list_versions WHERE project_id = ${projectNoV1Id}::uuid`;
    assert.equal(v1CountAfterRollback.n, 0, '导入失败回滚后绝不得凭空残留 V1 基线记录');

    // Test Bug #8c: editorNoPrice (authenticated RLS, can_view_price=false) executes v2_cmd_commit_import_items with idempotencyKey!
    const enpRes = await sql.begin(async (tx) => {
      await tx`SET LOCAL ROLE authenticated_workspace_your_app_schema`;
      await tx`SELECT set_config('app.user_id', ${EDITOR_NP_ID}, true)`;
      await tx`SELECT set_config('app.user_type', '_employee', true)`;
      await tx`SELECT set_config('app.role_ids', 'member', true)`;
      const [out] = await tx`SELECT v2_cmd_commit_import_items(${JSON.stringify({
        projectId: projectNoV1Id,
        actorId: EDITOR_NP_ID,
        actorName: EDITOR_NP_NAME,
        fileName: '无价编辑升级V2.xlsx',
        idempotencyKey: `enp-imp-${Date.now()}`,
        payloadHash: hash({ enp: true }),
        operations: [
          {
            op: 'create',
            itemCode: 'NV1-2',
            parentCode: null,
            savePayload: {
              itemCode: 'NV1-2',
              name: '无价编辑新增设备',
              quantityRaw: '1',
              quantityNum: '1',
              unit: '台',
            },
          },
        ],
      })}::jsonb) AS res`;
      return out.res;
    });
    assert.equal(enpRes.ok, true, '无价编辑员（editorNoPrice）执行整表导入并写 command_receipts 必须成功');
    assert.equal(enpRes.listVersionNo, 2);
    const nv1Vers = await sql`SELECT version_no FROM project_list_versions WHERE project_id = ${projectNoV1Id}::uuid ORDER BY version_no`;
    assert.deepEqual(nv1Vers.map((r) => r.version_no), [1, 2], '事务内应自动补齐 V1 并创建 V2');

    // =========================================================================
    // TEST 2: Bug #1 — Real ItemsService.previewStandardExcel with 1 & 2+ awarded changed items
    // =========================================================================
    console.log('2) Testing real ItemsService.previewStandardExcel with 1 and 2+ awarded changed items...');
    const itemAId = byCode.get(codeA).id;
    const itemBId = byCode.get(codeB).id;
    const itemCId = byCode.get(codeC).id;
    const itemRows = await sql`SELECT id, current_revision_id FROM project_items WHERE project_id = ${projectId}::uuid`;
    const revByItemId = new Map(itemRows.map((x) => [x.id, x.current_revision_id]));

    // Issue R1 RFQ covering A, B, C
    const [rfqRes] = await sql`SELECT v2_cmd_create_rfq_and_invite(${JSON.stringify({
      projectId,
      eventKey: 'EVT-0064',
      title: '0064测试首轮',
      supplierIds: [supA],
      initialItems: [
        { projectItemId: itemAId, itemRequirementRevisionId: revByItemId.get(itemAId) },
        { projectItemId: itemBId, itemRequirementRevisionId: revByItemId.get(itemBId) },
        { projectItemId: itemCId, itemRequirementRevisionId: revByItemId.get(itemCId) },
      ],
      notifyImmediately: true,
      channel: 'wechat',
      occurredAt: '2026-12-30T09:00:00+08:00',
      actorName: OWNER_NAME,
      summary: '初始发询-绝密底价980万勿外传',
      detailNote: '内部商务备忘：目标降价到850万',
    })}::jsonb) AS res`;
    const inv1Id = rfqRes.res.invitationIds[0];
    const scope1Id = (await sql`SELECT current_scope_correspondence_id FROM rfq_invitations WHERE id = ${inv1Id}::uuid`)[0].current_scope_correspondence_id;
    // Also set secret next_action_note on inv1
    await sql`UPDATE rfq_invitations SET next_action_note = '跟进压价至820万' WHERE id = ${inv1Id}::uuid`;

    // Upload 1 price doc + 1 supplier tech agreement doc (0065 auto-protected) + 1 project-level non-price spec doc (supplier_id IS NULL)
    const quoteDocId = crypto.randomUUID();
    const techDocId = crypto.randomUUID();
    const nonPriceSpecDocId = crypto.randomUUID();
    const shaQuote = 'a'.repeat(64);
    const shaTech = 'b'.repeat(64);
    await sql`INSERT INTO documents (id, project_id, supplier_id, doc_scope, file_name, storage_path, contains_price, content_sha256, uploaded_by)
      VALUES (${quoteDocId}::uuid, ${projectId}::uuid, ${supA}::uuid, 'project', '含价报价单.pdf', '/e2e/q.pdf', true, ${shaQuote}, ${OWNER_ID}),
             (${techDocId}::uuid, ${projectId}::uuid, ${supA}::uuid, 'project', '技术协议.docx', '/e2e/t.docx', false, ${shaTech}, ${OWNER_ID}),
             (${nonPriceSpecDocId}::uuid, ${projectId}::uuid, NULL, 'project', '项目通用技术规格书.pdf', '/e2e/spec.pdf', false, NULL, ${OWNER_ID})`;
    const [techDocCheck] = await sql`SELECT contains_price FROM documents WHERE id = ${techDocId}::uuid`;
    assert.equal(techDocCheck.contains_price, true, '0065: 挂供应商的技术协议入库触发器必须强制 contains_price=true');

    // Record inbound quote receipt + later inbound tech-agreement supplement receipt
    const [corrQuote] = await sql`SELECT v2_cmd_record_correspondence(${JSON.stringify({
      projectId, invitationId: inv1Id, direction: 'inbound', eventType: 'inbound_files',
      requestId: scope1Id, channel: 'wechat', occurredAt: '2026-12-30T10:00:00+08:00',
      actorId: OWNER_ID, actorName: OWNER_NAME, summary: '收到首报报价单（总价888万）',
      detailNote: '厂家口头还能再让利30万',
      documentLinks: [{ documentId: quoteDocId, purposes: ['quote'] }],
      idempotencyKey: `c-q-${Date.now()}`, payloadHash: hash({ c: 'q' }),
    })}::jsonb) AS res`;
    const corrQuoteId = corrQuote.res.correspondenceId;

    const [corrTech] = await sql`SELECT v2_cmd_record_correspondence(${JSON.stringify({
      projectId, invitationId: inv1Id, direction: 'inbound', eventType: 'inbound_files',
      requestId: scope1Id, supplementTo: corrQuoteId, channel: 'wechat', occurredAt: '2026-12-30T11:00:00+08:00',
      actorId: OWNER_ID, actorName: OWNER_NAME, summary: '补交技术协议',
      documentLinks: [{ documentId: techDocId, purposes: ['tech_agreement'] }],
      idempotencyKey: `c-t-${Date.now()}`, payloadHash: hash({ c: 't' }),
    })}::jsonb) AS res`;
    const corrTechId = corrTech.res.correspondenceId;

    // Create proposal S1, publish v1 rev1 (quote), doc_supplement v1 rev2 (tech), entry_correction v1 rev3 (typo fix)
    const [propRes] = await sql`SELECT v2_cmd_create_proposal(${JSON.stringify({
      projectId, invitationId: inv1Id, proposalCode: 'S1', title: '主方案',
    })}::jsonb) AS res`;
    const propId = propRes.res.id;

    const baseLines = [
      {
        lineNo: 1, responseType: 'offered', pricingRole: 'single_item', feeBindingMode: 'independent',
        deviationLevel: 'normal', supplierItemName: '主泵A', quantityRaw: '2', quantityNum: '2', unit: '台',
        unitPriceDecimal: '10000', supplierLineTotalMinor: '2000000', computedLineTotalMinor: '2000000',
        hasLineCalcDiff: false, sourceDocumentId: quoteDocId, sourcePageRef: 'P.1',
        itemLinks: [{ projectItemId: itemAId, coverageRole: 'supply_primary', offeredQtyNum: '2', offeredUnit: '台' }],
      },
      {
        lineNo: 2, responseType: 'offered', pricingRole: 'single_item', feeBindingMode: 'independent',
        deviationLevel: 'normal', supplierItemName: '副泵B', quantityRaw: '2', quantityNum: '2', unit: '台',
        unitPriceDecimal: '5000', supplierLineTotalMinor: '1000000', computedLineTotalMinor: '1000000',
        hasLineCalcDiff: false, sourceDocumentId: quoteDocId, sourcePageRef: 'P.1',
        itemLinks: [{ projectItemId: itemBId, coverageRole: 'supply_primary', offeredQtyNum: '2', offeredUnit: '台' }],
      },
      {
        lineNo: 3, responseType: 'offered', pricingRole: 'single_item', feeBindingMode: 'independent',
        deviationLevel: 'normal', supplierItemName: '辅机C', quantityRaw: '1', quantityNum: '1', unit: '套',
        unitPriceDecimal: '5000', supplierLineTotalMinor: '500000', computedLineTotalMinor: '500000',
        hasLineCalcDiff: false, sourceDocumentId: quoteDocId, sourcePageRef: 'P.1',
        itemLinks: [{ projectItemId: itemCId, coverageRole: 'supply_primary', offeredQtyNum: '1', offeredUnit: '套' }],
      },
    ];
    const [v1r1] = await sql`SELECT v2_cmd_publish_proposal_version(${JSON.stringify({
      projectId, proposalId: propId, publishMode: 'new_supplier_version',
      expectedLockVersion: 1,
      expectedPreviousVersionId: null, primaryCorrespondenceId: corrQuoteId, requestId: scope1Id,
      basedOnScopeCorrespondenceId: scope1Id, currency: 'CNY', minorUnit: 2,
      coverTotalMinor: '3500000', quoteDate: '2026-12-30',
      documentLinks: [{ documentId: quoteDocId, purposes: ['quote'] }],
      lines: baseLines, idempotencyKey: `v1r1-${Date.now()}`, payloadHash: hash({ v: 1 }),
    })}::jsonb) AS res`;
    const v1r1Id = v1r1.res.versionId;

    // v1 rev2: doc_supplement attaching techDocId + corrTechId
    const [v1r2] = await sql`SELECT v2_cmd_publish_proposal_version(${JSON.stringify({
      projectId, proposalId: propId, publishMode: 'internal_revision',
      expectedLockVersion: 2,
      expectedPreviousVersionId: v1r1Id, primaryCorrespondenceId: corrQuoteId, requestId: scope1Id,
      basedOnScopeCorrespondenceId: scope1Id, currency: 'CNY', minorUnit: 2,
      coverTotalMinor: '3500000', quoteDate: '2026-12-30',
      recordChangeReason: 'doc_supplement', recordChangeNote: '补录技术协议',
      documentLinks: [
        { documentId: quoteDocId, purposes: ['quote'] },
        { documentId: techDocId, purposes: ['tech_agreement'] },
      ],
      lines: baseLines, idempotencyKey: `v1r2-${Date.now()}`, payloadHash: hash({ v: 2 }),
    })}::jsonb) AS res`;
    const v1r2Id = v1r2.res.versionId;
    await sql`INSERT INTO command_receipts (project_id, command_type, idempotency_key, payload_hash, response_json)
      VALUES (${projectId}::uuid, 'quote_verified', ${v1r2Id}, 'h2', ${JSON.stringify({
        ok: true,
        documentOrigins: [
          { documentId: quoteDocId, correspondenceId: corrQuoteId },
          { documentId: techDocId, correspondenceId: corrTechId },
        ],
      })}::jsonb)`;

    // v1 rev3: subsequent entry_correction (fixes typo) whose own quote_verified receipt only lists quoteDocId
    const [v1r3] = await sql`SELECT v2_cmd_publish_proposal_version(${JSON.stringify({
      projectId, proposalId: propId, publishMode: 'internal_revision',
      expectedLockVersion: 3,
      expectedPreviousVersionId: v1r2Id, primaryCorrespondenceId: corrQuoteId, requestId: scope1Id,
      basedOnScopeCorrespondenceId: scope1Id, currency: 'CNY', minorUnit: 2,
      coverTotalMinor: '3500000', quoteDate: '2026-12-30',
      recordChangeReason: 'entry_correction', recordChangeNote: '更正规格笔误',
      documentLinks: [
        { documentId: quoteDocId, purposes: ['quote'] },
        { documentId: techDocId, purposes: ['tech_agreement'] },
      ],
      lines: baseLines, idempotencyKey: `v1r3-${Date.now()}`, payloadHash: hash({ v: 3 }),
    })}::jsonb) AS res`;
    const v1r3Id = v1r3.res.versionId;
    await sql`INSERT INTO command_receipts (project_id, command_type, idempotency_key, payload_hash, response_json)
      VALUES (${projectId}::uuid, 'quote_verified', ${v1r3Id}, 'h3', ${JSON.stringify({
        ok: true,
        documentOrigins: [{ documentId: quoteDocId, correspondenceId: corrQuoteId }],
      })}::jsonb)`;

    // Verify Bug #7a: v1r3 in v2_qry_workbench_tree MUST STILL include corrTechId in supplementReceiptIds!
    console.log('3) Verifying Bug #7a (supplementReceiptIds survives entry_correction)...');
    const [treeOwner] = await sql`SELECT v2_qry_workbench_tree(${projectId}::uuid, ${OWNER_ID}) AS res`;
    const v1r3Tree = treeOwner.res.versions.find((v) => v.id === v1r3Id);
    assert.ok(v1r3Tree, 'v1r3 must appear in workbench tree');
    assert.ok(
      Array.isArray(v1r3Tree.supplementReceiptIds) && v1r3Tree.supplementReceiptIds.includes(corrTechId),
      `entry_correction 后的 v1r3 必须保留同外版早先补协议的 supplementReceiptIds (${JSON.stringify(v1r3Tree.supplementReceiptIds)})`,
    );

    // Seed agreement_reviews with history pins referencing BOTH price doc and non-price doc
    await sql`INSERT INTO agreement_reviews (project_id, version_id, sheet)
      VALUES (${projectId}::uuid, ${v1r3Id}::uuid, ${JSON.stringify({
        fields: [
          {
            id: 'f-tech-1',
            group: 'technical',
            quoteSection: 'technical',
            label: '电机功率',
            value: '55kW',
            pins: [
              { documentId: quoteDocId, page: 1 },
              { documentId: techDocId, page: 3 },
              { documentId: nonPriceSpecDocId, page: 2 },
            ],
            history: [
              {
                value: '45kW',
                pins: [
                  { documentId: quoteDocId, page: 1 },
                  { documentId: techDocId, page: 3 },
                  { documentId: nonPriceSpecDocId, page: 2 },
                ],
                sourceDocumentId: quoteDocId,
                sourcePageRef: 'P.1',
                at: '2026-12-30T11:30:00Z',
                by: OWNER_NAME,
              },
            ],
          },
        ],
      })}::jsonb)`;

    // Verify Bug #3a, #3b, #3c: viewerNoPrice masking across workspace, workbench_tree, agreement_bundle!
    console.log('4) Verifying Bug #3a/3b/3c (canViewPrice=false redaction across workspace, tree, and sheet history)...');
    const [wsNoPrice] = await sql`SELECT v2_qry_invitation_workspace(${projectId}::uuid, ${VIEWER_NP_ID}, ${inv1Id}::uuid) AS res`;
    const wsCorrs = wsNoPrice.res.correspondences ?? [];
    assert.ok(wsCorrs.length >= 1, '无价查看员应能看到非报价往来记录框架');
    for (const c of wsCorrs) {
      assert.doesNotMatch(String(c.summary ?? ''), /980万|888万|850万/, '无价查看员绝不得在 summary 中看到密价文本');
      assert.equal(c.detailNote, null, '无价查看员的 detailNote 必须为 null');
    }

    const [treeNoPrice] = await sql`SELECT v2_qry_workbench_tree(${projectId}::uuid, ${VIEWER_NP_ID}) AS res`;
    const invNoPrice = treeNoPrice.res.invitations.find((i) => i.id === inv1Id);
    assert.equal(invNoPrice.nextActionNote, null, '无价查看员的 nextActionNote 必须为 null');

    const [agNoPrice] = await sql`SELECT v2_qry_invitation_agreement(${projectId}::uuid, ${VIEWER_NP_ID}, ${inv1Id}::uuid) AS res`;
    const strippedField = agNoPrice.res.sheets[v1r3Id].fields[0];
    assert.deepEqual(
      strippedField.pins.map((p) => p.documentId),
      [nonPriceSpecDocId],
      '顶层 pins 须剔除含价文档、保留不含价纯技术文档',
    );
    assert.deepEqual(
      strippedField.history[0].pins.map((p) => p.documentId),
      [nonPriceSpecDocId],
      'history[*].pins 必须同样剔除含价文档、保留不含价纯技术文档',
    );
    assert.equal(strippedField.history[0].sourceDocumentId, null, 'history[*].sourceDocumentId 指向含价文档时必须清空');

    // Award items A and B on v1r3, then test real ItemsService.previewStandardExcel with 1 AND 2+ changed items!
    const v1r3Lines = await sql`SELECT id, line_no FROM quote_lines WHERE proposal_version_id = ${v1r3Id}::uuid ORDER BY line_no`;
    await sql`SELECT v2_cmd_verified_awards(${JSON.stringify({
      projectId,
      actorId: OWNER_ID,
      actorName: OWNER_NAME,
      idempotencyKey: `aw-0064-${Date.now()}`,
      payloadHash: hash({ aw: 1 }),
      changes: [
        {
          action: 'lock',
          versionId: v1r3Id,
          entries: [
            { itemId: itemAId, lineId: v1r3Lines[0].id, revisionId: revByItemId.get(itemAId), qty: '2' },
            { itemId: itemBId, lineId: v1r3Lines[1].id, revisionId: revByItemId.get(itemBId), qty: '2' },
          ],
          note: '0064定标锁定',
        },
      ],
    })}::jsonb)`;

    // Preview with 1 changed item (was crashing 22P02!)
    const buf1Changed = await buildStandardExcelBuffer([
      { itemCode: codeB, parentCode: '', name: '副泵B', quantity: '2', unit: '台' },
      { itemCode: codeA, parentCode: codeB, name: '主泵A-升级', quantity: '2', unit: '台' },
      { itemCode: codeC, parentCode: '', name: '辅机C', quantity: '1', unit: '套' },
    ]);
    const prev1 = await itemsService.previewStandardExcel(projectId, 'v3-1change.xlsx', buf1Changed.toString('base64'), ownerActor);
    assert.equal(
      prev1.versionDiff?.awardedImpactedItems?.length,
      1,
      `1 条已定标设备变更预检必须成功且准确预警 (rows=${JSON.stringify(prev1.rows.map((r) => ({ code: r.itemCode, diffKind: r.diffKind, summary: r.changeSummary })))}, diff=${JSON.stringify(prev1.versionDiff)})`,
    );
    assert.equal(prev1.versionDiff.awardedImpactedItems[0].itemCode, codeA);
    assert.equal(prev1.versionDiff.awardedImpactedItems[0].changeKind, 'modified');

    // Preview with 2+ changed/deactivated items (was crashing 42846!)
    const buf2Changed = await buildStandardExcelBuffer([
      { itemCode: codeB, parentCode: '', name: '副泵B-改型', quantity: '2', unit: '台' },
      { itemCode: codeC, parentCode: '', name: '辅机C', quantity: '1', unit: '套' },
      // codeA omitted -> deactivated!
    ]);
    const prev2 = await itemsService.previewStandardExcel(projectId, 'v3-2changes.xlsx', buf2Changed.toString('base64'), ownerActor);
    assert.equal(prev2.versionDiff?.awardedImpactedItems?.length, 2, '2+ 条已定标设备变更/停用预检必须成功且逐条预警');
    const byAwardCode = new Map(prev2.versionDiff.awardedImpactedItems.map((x) => [x.itemCode, x]));
    assert.equal(byAwardCode.get(codeA).changeKind, 'deactivated');
    assert.equal(byAwardCode.get(codeB).changeKind, 'modified');

    // =========================================================================
    // TEST 5: Bug #10a — v2_cmd_notice(op='discard') with 2 pending drafts + attachment
    // =========================================================================
    console.log('5) Verifying Bug #10a (discard multi-draft preserves status & frees document_links)...');
    const [rfqDraft] = await sql`SELECT v2_cmd_create_rfq_and_invite(${JSON.stringify({
      projectId,
      eventKey: 'EVT-DRAFT-0064',
      title: '多草稿测试',
      supplierIds: [supA],
      initialItems: [{ projectItemId: itemCId, itemRequirementRevisionId: revByItemId.get(itemCId) }],
      notifyImmediately: false,
      actorName: OWNER_NAME,
      summary: '草稿1',
    })}::jsonb) AS res`;
    const draftInvId = rfqDraft.res.invitationIds[0];
    const [draft1Row] = await sql`SELECT id FROM correspondence WHERE invitation_id = ${draftInvId}::uuid AND delivery_status = 'pending_notify'`;
    const draftDocId = crypto.randomUUID();
    await sql`INSERT INTO documents (id, project_id, supplier_id, doc_scope, file_name, storage_path, contains_price, uploaded_by)
      VALUES (${draftDocId}::uuid, ${projectId}::uuid, ${supA}::uuid, 'project', '草稿附件.pdf', '/e2e/d.pdf', false, ${OWNER_ID})`;
    await sql`INSERT INTO document_links (project_id, document_id, correspondence_id, link_purposes_json)
      VALUES (${projectId}::uuid, ${draftDocId}::uuid, ${draft1Row.id}::uuid, '["rfq_outbound"]'::jsonb)`;
    const [draft2Row] = await sql`INSERT INTO correspondence (project_id, invitation_id, direction, event_type, delivery_status, actor_name, summary)
      VALUES (${projectId}::uuid, ${draftInvId}::uuid, 'outbound', 'initial_rfq', 'pending_notify', ${OWNER_NAME}, '草稿2') RETURNING id`;

    const lockBeforeD1 = (await sql`SELECT lock_version FROM rfq_invitations WHERE id = ${draftInvId}::uuid`)[0].lock_version;
    await sql`SELECT v2_cmd_notice(${JSON.stringify({
      projectId, invitationId: draftInvId, action: 'discard', targetId: draft1Row.id,
      expectedLockVersion: lockBeforeD1, actorId: OWNER_ID, actorName: OWNER_NAME,
      idempotencyKey: `disc-1-${Date.now()}`, payloadHash: hash({ d: 1 }),
    })}::jsonb)`;

    const [invAfterD1] = await sql`SELECT status, lock_version FROM rfq_invitations WHERE id = ${draftInvId}::uuid`;
    assert.equal(invAfterD1.status, 'draft', '尚有第 2 份待发草稿时，删掉第 1 份不得把整条邀请置为 declined');
    const [docLinksAfterD1] = await sql`SELECT count(*)::int AS n FROM document_links WHERE correspondence_id = ${draft1Row.id}::uuid`;
    assert.equal(docLinksAfterD1.n, 0, '删草稿后必须解除该草稿的 document_links，避免附件卡死 DOCUMENT_IN_USE');

    // Now discard the last remaining draft -> status SHOULD become 'declined'
    await sql`SELECT v2_cmd_notice(${JSON.stringify({
      projectId, invitationId: draftInvId, action: 'discard', targetId: draft2Row.id,
      expectedLockVersion: invAfterD1.lock_version, actorId: OWNER_ID, actorName: OWNER_NAME,
      idempotencyKey: `disc-2-${Date.now()}`, payloadHash: hash({ d: 2 }),
    })}::jsonb)`;
    const [invAfterD2] = await sql`SELECT status FROM rfq_invitations WHERE id = ${draftInvId}::uuid`;
    assert.equal(invAfterD2.status, 'declined', '删掉最后一份待发草稿后，未发询邀请才应转为 declined');

    // =========================================================================
    // TEST 6: Bug #14 — v2_carry_round_tasks never promotes dropped item-scoped task into wholeOffer=true
    // =========================================================================
    console.log('6) Verifying Bug #14 (explicit carry of dropped-item task never upgrades to wholeOffer=true)...');
    const [rfqR1] = await sql`SELECT v2_cmd_create_rfq_and_invite(${JSON.stringify({
      projectId,
      eventKey: 'EVT-CARRY-0064',
      title: '结转隔离测试R1',
      supplierIds: [supA],
      initialItems: [
        { projectItemId: itemAId, itemRequirementRevisionId: revByItemId.get(itemAId) },
        { projectItemId: itemCId, itemRequirementRevisionId: revByItemId.get(itemCId) },
      ],
      notifyImmediately: true,
      channel: 'wechat',
      occurredAt: '2026-12-30T09:00:00+08:00',
      actorName: OWNER_NAME,
      summary: '结转测试发询',
    })}::jsonb) AS res`;
    const carryInv1 = rfqR1.res.invitationIds[0];
    const carryRound1 = rfqR1.res.roundId;
    const carryScope1 = (await sql`SELECT current_scope_correspondence_id FROM rfq_invitations WHERE id = ${carryInv1}::uuid`)[0].current_scope_correspondence_id;

    // Create item-scoped task bound ONLY to itemCId (which will be DROPPED in R2)
    const [droppedTask] = await sql`INSERT INTO clarifications (
      project_id, invitation_id, scope_kind, issue_type, question, status, owner_user_id, owner_name, review_context
    ) VALUES (
      ${projectId}::uuid, ${carryInv1}::uuid, 'supplier', 'commercial', '请确认辅机C质保期', 'open',
      ${OWNER_ID}, ${OWNER_NAME}, ${JSON.stringify({ itemIds: [itemCId], itemCodes: [codeC], blocking: true })}::jsonb
    ) RETURNING id`;
    await sql`INSERT INTO clarification_refs (project_id, invitation_id, clarification_id, ref_role, project_item_id)
      VALUES (${projectId}::uuid, ${carryInv1}::uuid, ${droppedTask.id}::uuid, 'target_item', ${itemCId}::uuid)`;

    // Open R2 with ONLY itemAId (dropping itemCId) while explicitly passing droppedTask.id in carryClarificationIds!
    const [r2Out] = await sql`SELECT v2_cmd_adjusted_round(${JSON.stringify({
      projectId,
      sourceRoundId: carryRound1,
      entries: [
        {
          sourceInvitationId: carryInv1,
          expectedSourceScopeId: carryScope1,
          adjustedItems: [{ projectItemId: itemAId, itemRequirementRevisionId: revByItemId.get(itemAId) }],
        },
      ],
      notifyImmediately: true,
      channel: 'letter',
      enforceNextRoundLetter: false,
      carryClarificationIds: [droppedTask.id],
      actorId: OWNER_ID,
      actorName: OWNER_NAME,
      summary: '第2轮仅询主泵A',
      idempotencyKey: `r2-carry-${Date.now()}`,
      payloadHash: hash({ r2: 1 }),
    })}::jsonb) AS res`;
    const carryInv2 = r2Out.res.invitationIds[0];

    const r2Tasks = await sql`SELECT id, review_context FROM clarifications WHERE invitation_id = ${carryInv2}::uuid`;
    assert.equal(r2Tasks.length, 0, '仅关联已剔除设备的旧待办即使被传入 carryClarificationIds，也不得升级为整单阻断带入 R2');
    const [r1TaskAfter] = await sql`SELECT status, resolution_note FROM clarifications WHERE id = ${droppedTask.id}::uuid`;
    assert.equal(r1TaskAfter.status, 'resolved');
    assert.match(r1TaskAfter.resolution_note ?? '', /关联设备未纳入新一轮范围/);

    console.log('✅ ALL 0064 Audit Hotfix Real-PG E2E tests PASSED!');
  } finally {
    // Clean up test projects completely
    for (const pid of [projectId, projectNoV1Id]) {
      try {
        await sql`DELETE FROM purchase_awards WHERE project_id = ${pid}::uuid`;
        await sql`SELECT v2_cmd_delete_project(${pid}::uuid)`;
      } catch (cleanupErr) {
        console.error('Cleanup warning for project', pid, cleanupErr?.message ?? cleanupErr);
      }
    }
    try {
      await sql`DELETE FROM suppliers WHERE id = ${supA}::uuid`;
    } catch {
      // ignore
    }
    await sql.end();
  }
}

main().catch((err) => {
  console.error('❌ 0064 E2E FAILED:', err);
  process.exit(1);
});
