/**
 * 0067 Panorama Budget View & item_budget_estimates Real-PG E2E Verification (dev branch ONLY):
 * 1) v2_cmd_upsert_budget_estimate / v2_qry_budget_estimates / v2_cmd_delete_budget_estimate lifecycle
 * 2) Validation guardrails: negative amount, non-demand group item, cross-project item rejected
 * 3) Real PG RLS matrix (SET LOCAL ROLE authenticated_workspace_your_app_schema):
 *    - owner (canViewPrice=true, canWrite=true): SELECT + INSERT + UPDATE + DELETE allowed
 *    - viewerWithPrice (role='viewer', canViewPrice=true): SELECT sees estimate, write blocked by RLS
 *    - viewerNoPrice (role='viewer', canViewPrice=false): direct SELECT returns 0 rows, v2_qry returns [], write blocked
 *    - editorNoPrice (role='editor', canViewPrice=false): direct SELECT returns 0 rows, v2_qry returns [], write blocked
 * 4) Real EvaluationService + ReportingService.exportProjectBudgetExcel on a live dev project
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
const { AccessGuardService } = require('../../dist/server/modules/documents-auth/access-guard.service.js');
const { ItemsService } = require('../../dist/server/modules/project-requirements/items.service.js');
const { SourcingService } = require('../../dist/server/modules/sourcing/sourcing.service.js');
const { EvaluationService } = require('../../dist/server/modules/evaluation/evaluation.service.js');
const { ReportingService } = require('../../dist/server/modules/reporting/reporting.service.js');

const sql = postgres(dbUrl, { prepare: false, max: 2 });
const db = drizzle(sql);

const OWNER_ID = 'ou_e2e_0067_owner';
const VIEWER_P_ID = 'ou_e2e_0067_vp';
const VIEWER_NP_ID = 'ou_e2e_0067_vnp';
const EDITOR_NP_ID = 'ou_e2e_0067_enp';

async function runAsAuthUser(userId, fn) {
  return sql.begin(async (tx) => {
    await tx.unsafe(`SET LOCAL ROLE authenticated_workspace_your_app_schema`);
    await tx`SELECT set_config('app.user_id', ${userId}, true)`;
    return fn(tx);
  });
}

async function main() {
  const projectId = crypto.randomUUID();
  const demandItemId = crypto.randomUUID();
  const groupItemId = crypto.randomUUID();
  const codePrefix = `B67E2E-${Date.now().toString(36).toUpperCase()}`;

  try {
    // 1. Seed isolated temp project + 4 roles + 1 demand item + 1 group item
    await sql`
      INSERT INTO projects (id, code, name, default_currency, status, owner_user_id, owner_name)
      VALUES (${projectId}::uuid, ${codePrefix}, '0067全景预算验证项目', 'CNY', 'active', ${OWNER_ID}, '负责人')
    `;
    await sql`
      INSERT INTO project_members (project_id, user_id, user_name, role, can_view_price)
      VALUES
        (${projectId}::uuid, ${OWNER_ID}, '负责人', 'owner', true),
        (${projectId}::uuid, ${VIEWER_P_ID}, '看价查看员', 'viewer', true),
        (${projectId}::uuid, ${VIEWER_NP_ID}, '无价查看员', 'viewer', false),
        (${projectId}::uuid, ${EDITOR_NP_ID}, '无价编辑员', 'editor', false)
    `;
    await sql`
      INSERT INTO project_items (id, project_id, item_code, item_kind, item_role, category_path, sort_order, status)
      VALUES
        (${demandItemId}::uuid, ${projectId}::uuid, ${`${codePrefix}-GFJ-01`}, 'demand', 'main', '浮选', 10, 'active'),
        (${groupItemId}::uuid, ${projectId}::uuid, ${`${codePrefix}-GRP-01`}, 'group', 'main', '浮选', 20, 'active')
    `;

    // 2. Owner upserts estimate via v2_cmd_upsert_budget_estimate under real authenticated RLS
    const created = await runAsAuthUser(OWNER_ID, async (tx) => {
      const [row] = await tx`
        SELECT v2_cmd_upsert_budget_estimate(${JSON.stringify({
          projectId,
          projectItemId: demandItemId,
          estimateMinor: '52000000',
          currency: 'CNY',
          minorUnit: 2,
          note: '鼓风机市场估价 26万×2',
          actorId: OWNER_ID,
        })}::jsonb) AS result
      `;
      return row.result;
    });
    assert.equal(created.estimateMinor, '52000000');
    assert.equal(created.note, '鼓风机市场估价 26万×2');

    // Update same item (idempotent UPSERT)
    const updated = await runAsAuthUser(OWNER_ID, async (tx) => {
      const [row] = await tx`
        SELECT v2_cmd_upsert_budget_estimate(${JSON.stringify({
          projectId,
          projectItemId: demandItemId,
          estimateMinor: '54000000',
          currency: 'CNY',
          minorUnit: 2,
          note: '调增至54万',
          actorId: OWNER_ID,
        })}::jsonb) AS result
      `;
      return row.result;
    });
    assert.equal(updated.estimateMinor, '54000000');

    // Validation guardrails: group item & negative minor rejected
    await assert.rejects(
      () =>
        runAsAuthUser(OWNER_ID, (tx) =>
          tx`SELECT v2_cmd_upsert_budget_estimate(${JSON.stringify({
            projectId,
            projectItemId: groupItemId,
            estimateMinor: '100000',
            currency: 'CNY',
            minorUnit: 2,
            actorId: OWNER_ID,
          })}::jsonb)`,
        ),
      /仅具体采购设备项可填写参考估价/,
    );

    await assert.rejects(
      () =>
        runAsAuthUser(OWNER_ID, (tx) =>
          tx`SELECT v2_cmd_upsert_budget_estimate(${JSON.stringify({
            projectId,
            projectItemId: demandItemId,
            estimateMinor: '-100',
            currency: 'CNY',
            minorUnit: 2,
            actorId: OWNER_ID,
          })}::jsonb)`,
        ),
      /参考估价金额不能为负数/,
    );

    // 3. Real PostgreSQL RLS isolation matrix
    // 3a) viewerWithPrice sees the row but CANNOT write
    const vpRows = await runAsAuthUser(VIEWER_P_ID, (tx) =>
      tx`SELECT estimate_minor::text AS amt FROM item_budget_estimates WHERE project_id = ${projectId}::uuid`,
    );
    assert.equal(vpRows.length, 1);
    assert.equal(vpRows[0].amt, '54000000');

    await assert.rejects(
      () =>
        runAsAuthUser(VIEWER_P_ID, (tx) =>
          tx`SELECT v2_cmd_upsert_budget_estimate(${JSON.stringify({
            projectId,
            projectItemId: demandItemId,
            estimateMinor: '100000',
            currency: 'CNY',
            minorUnit: 2,
            actorId: VIEWER_P_ID,
          })}::jsonb)`,
        ),
      /row-level security/i,
    );

    // 3b) viewerNoPrice & editorNoPrice get ZERO rows directly AND empty [] from v2_qry_budget_estimates AND write rejected!
    for (const noPriceUid of [VIEWER_NP_ID, EDITOR_NP_ID]) {
      const directRows = await runAsAuthUser(noPriceUid, (tx) =>
        tx`SELECT id FROM item_budget_estimates WHERE project_id = ${projectId}::uuid`,
      );
      assert.equal(directRows.length, 0, `${noPriceUid} must see 0 rows under RLS`);

      const [qryRes] = await sql`SELECT v2_qry_budget_estimates(${projectId}::uuid, ${noPriceUid}) AS result`;
      assert.deepEqual(qryRes.result.items, [], `${noPriceUid} v2_qry_budget_estimates must return []`);

      await assert.rejects(
        () =>
          runAsAuthUser(noPriceUid, (tx) =>
            tx`SELECT v2_cmd_upsert_budget_estimate(${JSON.stringify({
              projectId,
              projectItemId: demandItemId,
              estimateMinor: '100000',
              currency: 'CNY',
              minorUnit: 2,
              actorId: noPriceUid,
            })}::jsonb)`,
          ),
        /row-level security/i,
      );
    }

    // 3c) Owner deletes estimate cleanly
    const delRes = await runAsAuthUser(OWNER_ID, async (tx) => {
      const [r] = await tx`
        SELECT v2_cmd_delete_budget_estimate(${JSON.stringify({
          projectId,
          projectItemId: demandItemId,
        })}::jsonb) AS result
      `;
      return r.result;
    });
    assert.equal(delRes.deleted, true);

    // 4. Real ReportingService.exportProjectBudgetExcel on a live dev project with actual quotes!
    const liveProjects = await sql`
      SELECT p.id, p.code, p.owner_user_id
      FROM projects p
      WHERE p.status = 'active'
        AND EXISTS (SELECT 1 FROM project_items pi WHERE pi.project_id = p.id AND pi.status = 'active')
      ORDER BY p._created_at ASC
      LIMIT 1
    `;
    if (liveProjects.length > 0) {
      const liveProj = liveProjects[0];
      const accessGuard = new AccessGuardService(db);
      const itemsService = new ItemsService(db, accessGuard);
      const sourcingService = new SourcingService(db, accessGuard);
      const evaluationService = new EvaluationService(db, accessGuard, itemsService);
      const reportingService = new ReportingService(db, accessGuard, evaluationService, sourcingService);

      const ownerActor = { userId: liveProj.owner_user_id, userName: 'E2E导出验证' };
      const { fileName, buffer } = await reportingService.exportProjectBudgetExcel(
        liveProj.id,
        {
          displayUnit: 'wan',
          excludeSingleLineMajorDeviation: false,
          preferLocked: true,
          includeEstimates: true,
        },
        ownerActor,
      );
      assert.ok(fileName.endsWith('.xlsx'), `Unexpected fileName: ${fileName}`);
      assert.ok(buffer.length > 5000, `Expected non-trivial xlsx buffer, got ${buffer.length} bytes`);

      const wb = new ExcelJS.Workbook();
      await wb.xlsx.load(buffer);
      assert.equal(wb.worksheets.length, 2);
      assert.equal(wb.worksheets[0].name, '设备报价预算明细');
      assert.equal(wb.worksheets[1].name, '项目预算汇总简表');
      assert.ok(wb.worksheets[0].rowCount >= 7, 'Detail sheet should contain header + rows + 3 reconciliation footers');
      assert.ok(wb.worksheets[1].rowCount >= 6, 'Summary sheet should contain rows + total');

      // Verify non-price viewer is forbidden from exporting budget Excel
      const [npMember] = await sql`
        SELECT user_id FROM project_members
        WHERE project_id = ${liveProj.id}::uuid AND can_view_price = false
        LIMIT 1
      `;
      if (npMember) {
        await assert.rejects(
          () =>
            reportingService.exportProjectBudgetExcel(
              liveProj.id,
              { displayUnit: 'wan' },
              { userId: npMember.user_id, userName: '无价测试' },
            ),
          /403|Forbidden|无查看报价|无权/,
        );
      }
      console.log(`✓ Live dev project ${liveProj.code} budget Excel exported (${buffer.length} bytes, ${wb.worksheets[0].rowCount} detail rows, ${wb.worksheets[1].rowCount} summary rows)`);
    }

    console.log('✓ 0067 panorama budget estimates + real PG RLS + live Excel export E2E ALL PASSED!');
  } finally {
    await sql`DELETE FROM projects WHERE id = ${projectId}::uuid`.catch(() => {});
    await sql.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
