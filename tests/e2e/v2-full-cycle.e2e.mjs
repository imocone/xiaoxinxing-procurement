/**
 * V2 真实 PostgreSQL 全链路铁血验收测试（覆盖 GPT Pro + 阿斯塔 gpt-6.2-astra 双审全部核心红线）：
 * 1. 同厂两包独立锚点与淘汰：一级 project_suppliers 唯一 1 条；淘汰破碎包不影响磨矿包；整项目淘汰再恢复保留破碎包原决定
 * 2. 两厂分时升轮 + 独立历史修订继承 + 幂等重放：A 先升 R2、B 后从 R1 升 R2 共享同一 R2，各自严格继承上次实际收到的修订号（不静默换最新 R2）
 * 3. 版本不可变 + P0 修复验收：已有 v2 时更正 v1 绝不回退 latest_version_id；虚构版本号更正被拒；克隆旧行 ID 不撞主键；嵌套 included_in_line 被拒
 * 4. 澄清原子三步闭环：一函三问 → 厂家回传 → 核验关闭两问，跨邀请非法引用被 PG 复合外键拒绝
 * 5. 冻结快照 selected_union 落库与重放不漂移
 * 6. 含 included_in_line 配套行的项目通过 v2_cmd_delete_project 彻底干净删除（P0 修复）
 */
import { requestAgain, testOriginal } from './request.mjs';
import assert from 'node:assert/strict';
import dotenv from 'dotenv';
import postgres from 'postgres';
import { exercisePostAwardRevision } from './post-award-revision.mjs';
import { exerciseVersionLifecycle } from './version-lifecycle.mjs';
import { checkHttpAccess } from './access-http.mjs';

dotenv.config({ path: '.env.local' });

assert.equal(process.env.FORCE_DB_BRANCH, 'dev', '仅允许在开发库运行写入测试');
const dbUrl = process.env.SUDA_DATABASE_URL || process.env.FORCE_DB_CONNECT_URL;
assert.ok(dbUrl, 'Missing SUDA_DATABASE_URL in .env.local');

const sql = postgres(dbUrl, { max: 1 });
const runId = `E2E-${Date.now().toString(36).toUpperCase()}`;

let projectId = null;
const supplierIds = [];

try {
  // 1. 建临时项目与测试厂家 A/B（绝不碰用户真实项目！）
  const [proj] = await sql`
    INSERT INTO projects (code, name, description, owner_user_id, owner_name)
    VALUES (${runId}, ${'V2铁血验收项目 ' + runId}, '自动化双审验收', 'e2e_user', 'E2E验收员')
    RETURNING id
  `;
  projectId = proj.id;
  await sql`INSERT INTO project_members (project_id,user_id,role,can_view_price)
    VALUES (${projectId},'e2e_user','owner',true), (${projectId},'u_e2e','editor',true)`;

  const [supA] = await sql`
    INSERT INTO suppliers (code, name, short_name)
    VALUES (${runId + '-A'}, ${'测试厂家A_' + runId}, 'A厂')
    RETURNING id
  `;
  const [supB] = await sql`
    INSERT INTO suppliers (code, name, short_name)
    VALUES (${runId + '-B'}, ${'测试厂家B_' + runId}, 'B厂')
    RETURNING id
  `;
  supplierIds.push(supA.id, supB.id);

  // 2. 建 8 条项目设备需求条目
  const itemIds = [];
  const itemR1Ids = [];
  for (let i = 1; i <= 8; i += 1) {
    const payload = {
      projectId,
      itemCode: `EQ-0${i}`,
      itemKind: 'demand',
      name: `测试设备_${i}`,
      quantityRaw: i === 6 ? '0 台' : `${i}`,
      quantityNum: i === 6 ? '0' : `${i}`,
      unit: '台',
      sortOrder: i,
      idempotencyKey: `item-${i}`,
      payloadHash: `hash-${i}`,
    };
    const [r] = await sql`SELECT v2_cmd_save_item_revision(${JSON.stringify(payload)}::jsonb) AS res`;
    assert.equal(r.res.ok, true);
    itemIds.push(r.res.itemId);
    itemR1Ids.push(r.res.revisionId);
  }

  // 3. 场景 1：原子建两场询价（EV-CRUSH 给 A/B 发 1-5，EV-GRIND 给 A 发 6-8）
  const [rCrush] = await sql`
    SELECT v2_cmd_create_rfq_and_invite(${JSON.stringify({
      projectId,
      eventKey: 'EV-CRUSH',
      title: '破碎包询价',
      roundNo: 1,
      supplierIds: [supA.id, supB.id],
      initialItems: itemIds.slice(0, 5).map((id) => ({ projectItemId: id })),
      notifyImmediately: true,
      ownerName: '采购负责人',
      idempotencyKey: 'create-crush-1',
      payloadHash: 'h-crush-1',
    })}::jsonb) AS res
  `;
  assert.equal(rCrush.res.ok, true);
  assert.equal(rCrush.res.replayed, false);
  assert.equal(rCrush.res.invitationIds.length, 2);

  // 幂等重放验证
  const [rCrushReplay] = await sql`
    SELECT v2_cmd_create_rfq_and_invite(${JSON.stringify({
      projectId,
      eventKey: 'EV-CRUSH',
      title: '破碎包询价',
      roundNo: 1,
      supplierIds: [supA.id, supB.id],
      initialItems: itemIds.slice(0, 5).map((id) => ({ projectItemId: id })),
      notifyImmediately: true,
      ownerName: '采购负责人',
      idempotencyKey: 'create-crush-1',
      payloadHash: 'h-crush-1',
    })}::jsonb) AS res
  `;
  assert.equal(rCrushReplay.res.replayed, true);
  assert.equal(rCrushReplay.res.roundId, rCrush.res.roundId);

  const [rGrind] = await sql`
    SELECT v2_cmd_create_rfq_and_invite(${JSON.stringify({
      projectId,
      eventKey: 'EV-GRIND',
      title: '磨矿包询价',
      roundNo: 1,
      supplierIds: [supA.id],
      initialItems: itemIds.slice(5, 8).map((id) => ({ projectItemId: id })),
      notifyImmediately: true,
      ownerName: '采购负责人',
      idempotencyKey: 'create-grind-1',
      payloadHash: 'h-grind-1',
    })}::jsonb) AS res
  `;
  assert.equal(rGrind.res.ok, true);

  // 验证一级 project_suppliers 对 A 严格只有 1 条！
  const psRowsA = await sql`SELECT * FROM project_suppliers WHERE project_id = ${projectId} AND supplier_id = ${supA.id}`;
  assert.equal(psRowsA.length, 1, 'Same supplier across 2 packages must have exactly ONE Level-1 project_suppliers row');

  // 淘汰 A 的破碎包，验证磨矿包仍为 active；整项目淘汰 A 再恢复，破碎包淘汰决定依然保留！
  await sql`
    UPDATE rfq_event_suppliers SET stage = 'eliminated', eliminated_reason = '破碎超预算'
    WHERE project_id = ${projectId} AND event_key = 'EV-CRUSH' AND supplier_id = ${supA.id}
  `;
  const [grindStage] = await sql`
    SELECT stage FROM rfq_event_suppliers WHERE project_id = ${projectId} AND event_key = 'EV-GRIND' AND supplier_id = ${supA.id}
  `;
  assert.equal(grindStage.stage, 'active', 'Eliminating crush event must NOT affect grind event');

  await sql`
    UPDATE project_suppliers SET participation_status = 'excluded', status_reason = '整项目暂停'
    WHERE project_id = ${projectId} AND supplier_id = ${supA.id}
  `;
  await sql`
    UPDATE project_suppliers SET participation_status = 'active', status_reason = '恢复参与'
    WHERE project_id = ${projectId} AND supplier_id = ${supA.id}
  `;
  const [crushStageAfterRestore] = await sql`
    SELECT stage FROM rfq_event_suppliers WHERE project_id = ${projectId} AND event_key = 'EV-CRUSH' AND supplier_id = ${supA.id}
  `;
  assert.equal(crushStageAfterRestore.stage, 'eliminated', 'Restoring project participation must preserve crush elimination');
  // 恢复破碎包用于后续升轮验收
  await sql`
    UPDATE rfq_event_suppliers SET stage = 'active'
    WHERE project_id = ${projectId} AND event_key = 'EV-CRUSH' AND supplier_id = ${supA.id}
  `;

  // 4. 场景 2：第 3 项升 R2 不通知；给 A 追加 6-8；然后 A 先升 R2、B 后升 R2 -> 共享同一 R2 且严格保留各自原修订！
  const [item3R2] = await sql`
    SELECT v2_cmd_save_item_revision(${JSON.stringify({
      projectId,
      itemId: itemIds[2],
      expectedLockVersion: 1,
      name: '测试设备_3_设计院改90kW',
      quantityRaw: '3',
      quantityNum: '3',
      unit: '台',
      changeReason: '设计院改功率',
    })}::jsonb) AS res
  `;
  assert.equal(item3R2.res.revisionNo, 2);

  const crushInvs = await sql`
    SELECT id, supplier_id, current_scope_correspondence_id, lock_version
    FROM rfq_invitations
    WHERE round_id = ${rCrush.res.roundId}
  `;
  const invA = crushInvs.find((x) => x.supplier_id === supA.id);
  const invB = crushInvs.find((x) => x.supplier_id === supB.id);

  // 给 A 单独追加 6-8
  const [appendA] = await sql`
    SELECT v2_cmd_confirm_scope_change(${JSON.stringify({
      projectId,
      invitationId: invA.id,
      expectedLockVersion: invA.lock_version,
      expectedPrevScopeId: invA.current_scope_correspondence_id,
      upsertItems: itemIds.slice(5, 8).map((id) => ({ projectItemId: id })),
      summary: '单给A追加6-8',
      idempotencyKey: 'append-A-68',
      payloadHash: 'h-append-A-68',
    })}::jsonb) AS res
  `;
  assert.equal(appendA.res.scopeItemCount, 8);

  // 幂等重放范围确认必须返回完整 scopeItemCount=8（而非 0！）
  const [appendAReplay] = await sql`
    SELECT v2_cmd_confirm_scope_change(${JSON.stringify({
      projectId,
      invitationId: invA.id,
      expectedLockVersion: invA.lock_version,
      expectedPrevScopeId: invA.current_scope_correspondence_id,
      upsertItems: itemIds.slice(5, 8).map((id) => ({ projectItemId: id })),
      summary: '单给A追加6-8',
      idempotencyKey: 'append-A-68',
      payloadHash: 'h-append-A-68',
    })}::jsonb) AS res
  `;
  assert.equal(appendAReplay.res.replayed, true);
  assert.equal(appendAReplay.res.scopeItemCount, 8);

  // 第一轮发函，第一轮内分次回复。原子澄清闭环（一函三问 → 只核验关闭两问 + 跨邀请引用拦截）
  const [clarBatch] = await sql`
    SELECT v2_cmd_send_clarification(${JSON.stringify({
      projectId,
      invitationId: invA.id,
      sendNow: true,
      ownerName: '采购负责人',
      outboundSummary: '第1次技术商务澄清函（3项问题）',
      questions: [
        { issueType: 'technical', question: '1. 封面项目名称套版错误请更正' },
        { issueType: 'technical', question: '2. 给料机电机功率未标明' },
        { issueType: 'commercial', question: '3. 是否包含现场电控柜与变频器' },
      ],
    })}::jsonb) AS res
  `;
  assert.equal(clarBatch.res.clarificationIds.length, 3);
  assert.ok(clarBatch.res.correspondenceId, 'sendNow=true must atomically create outbound correspondence');

  // 5. 场景 3：P0 版本指针修复 + 配套行防套娃 + 克隆行 ID 不撞主键
  const [propA] = await sql`
    INSERT INTO supplier_proposals (project_id, invitation_id, proposal_code, title)
    VALUES (${projectId}, ${invA.id}, '方案1', '主报价方案')
    RETURNING id, lock_version
  `;

  // 发布 v1（含 1 条主承价行 + 1 条 included_in_line 配套子行，检验删除与防套娃）
  const [pubV1] = await sql`
    SELECT v2_cmd_publish_proposal_version(${JSON.stringify({
      projectId,
      proposalId: propA.id,
      expectedLockVersion: 1,
      publishMode: 'new_supplier_version',
      triggerType: 'initial_quote',
      basedOnScopeCorrespondenceId: appendA.res.correspondenceId,
      currency: 'CNY',
      minorUnit: 2,
      coverTotalMinor: '240000000',
      lines: [
        {
          id: 'client-carrier-1',
          lineNo: 1,
          responseType: 'offered',
          pricingRole: 'bundle_total',
          bundleBreakable: 'no',
          supplierItemName: '破碎成套包',
          supplierLineTotalMinor: '240000000',
          itemLinks: itemIds.slice(0, 5).map((id) => ({ projectItemId: id, coverageRole: 'supply_primary' })),
        },
        {
          id: 'client-inc-1',
          lineNo: 2,
          responseType: 'offered',
          pricingRole: 'included_in_line',
          includedInQuoteLineId: 'client-carrier-1',
          supplierItemName: '随主机配套电控柜',
          itemLinks: [{ projectItemId: itemIds[5], coverageRole: 'supply_included' }],
        },
      ],
      idempotencyKey: 'pub-v1',
      payloadHash: 'h-v1',
    })}::jsonb) AS res
  `;
  assert.equal(pubV1.res.supplierVersionNo, 1);
  assert.equal(pubV1.res.lineCount, 2);

  // 检验嵌套 included_in_line 指向另一条 included_in_line 必须被拒！
  let nestedRejected = false;
  try {
    await sql`
      SELECT v2_cmd_publish_proposal_version(${JSON.stringify({
        projectId,
        proposalId: propA.id,
        expectedLockVersion: 2,
        basedOnScopeCorrespondenceId: appendA.res.correspondenceId,
        ...await requestAgain(sql, projectId, invA.id),
      publishMode: 'new_supplier_version',
        triggerType: 'clarification_revision', recordChangeNote: '修订报价',
        lines: [
          { id: 'c1', lineNo: 1, responseType: 'offered', pricingRole: 'single_item', supplierItemName: '主行', supplierLineTotalMinor: '100', itemLinks: [] },
          { id: 'i1', lineNo: 2, responseType: 'offered', pricingRole: 'included_in_line', includedInQuoteLineId: 'c1', supplierItemName: '含1', itemLinks: [] },
          { id: 'i2', lineNo: 3, responseType: 'offered', pricingRole: 'included_in_line', includedInQuoteLineId: 'i1', supplierItemName: '含套含', itemLinks: [] },
        ],
      })}::jsonb) AS res
    `;
  } catch (e) {
    nestedRejected = String(e.message).includes('INVALID_INCLUDED_TARGET');
  }
  assert.equal(nestedRejected, true, 'Nested included_in_line chain must be rejected');

  // 发布正式 v2（235 万）
  const replacement = await testOriginal(sql, projectId, supA.id, '第2版报价.pdf');
  const [pubV2] = await sql`
    SELECT v2_cmd_publish_proposal_version(${JSON.stringify({
      projectId,
      proposalId: propA.id,
      expectedLockVersion: 2,
      ...await requestAgain(sql, projectId, invA.id, [replacement]),
      documentLinks: [replacement],
      publishMode: 'new_supplier_version',
      triggerType: 'clarification_revision', recordChangeNote: '修订报价',
      basedOnScopeCorrespondenceId: appendA.res.correspondenceId,
      currency: 'CNY',
      minorUnit: 2,
      coverTotalMinor: '235000000',
      lines: [
        {
          id: 'client-carrier-1', // 故意复用旧客户端 ID，验证后端自动重生成全新 UUID 不撞主键！
          lineNo: 1,
          responseType: 'offered',
          pricingRole: 'bundle_total',
          bundleBreakable: 'no',
          supplierItemName: '破碎成套包(降价新版)',
          supplierLineTotalMinor: '235000000',
          itemLinks: itemIds.slice(0, 5).map((id) => ({ projectItemId: id, coverageRole: 'supply_primary' })),
        },
      ],
      idempotencyKey: 'pub-v2',
      payloadHash: 'h-v2',
    })}::jsonb) AS res
  `;
  assert.equal(pubV2.res.supplierVersionNo, 2);

  // 关键 P0 验收：现在已有 v2，回头对历史 v1 做内部更正 -> latest_version_id 绝不能回退到 v1！
  const [corrV1] = await sql`
    SELECT v2_cmd_publish_proposal_version(${JSON.stringify({
      projectId,
      proposalId: propA.id,
      expectedLockVersion: 3,
      publishMode: 'internal_revision',
      baseVersionId: pubV1.res.versionId,
      recordChangeReason: 'entry_correction',
      recordChangeNote: '更正历史v1笔误',
      triggerType: 'initial_quote',
      basedOnScopeCorrespondenceId: appendA.res.correspondenceId,
      currency: 'CNY',
      minorUnit: 2,
      coverTotalMinor: '239000000',
      lines: [
        { lineNo: 1, responseType: 'offered', pricingRole: 'bundle_total', bundleBreakable: 'no', supplierItemName: '破碎成套包', supplierLineTotalMinor: '239000000', itemLinks: [] },
      ],
    })}::jsonb) AS res
  `;
  assert.equal(corrV1.res.supplierVersionNo, 1);
  assert.equal(corrV1.res.entryRevision, 2);

  const [propAfterV1Fix] = await sql`SELECT latest_version_id FROM supplier_proposals WHERE id = ${propA.id}`;
  assert.equal(propAfterV1Fix.latest_version_id, pubV2.res.versionId, 'CRITICAL P0: correcting historical v1 MUST NOT roll back latest_version_id from v2 to v1!');

  // 检验虚构不存在的版本号做内部更正必须被拒
  let phantomRejected = false;
  try {
    await sql`
      SELECT v2_cmd_publish_proposal_version(${JSON.stringify({
        projectId,
        proposalId: propA.id,
        expectedLockVersion: 4,
        publishMode: 'internal_revision',
        targetSupplierVersionNo: 99,
        triggerType: 'initial_quote',
        lines: [],
      })}::jsonb) AS res
    `;
  } catch (e) {
    phantomRejected = String(e.message).includes('NO_BASE_VERSION');
  }
  assert.equal(phantomRejected, true, 'Phantom targetSupplierVersionNo must be rejected');

  // 登记厂家回复关联前两问
  await sql`
    SELECT v2_cmd_record_correspondence(${JSON.stringify({
      projectId,
      invitationId: invA.id,
      direction: 'inbound',
      eventType: 'clarification_in', requestId: clarBatch.res.correspondenceId,
      summary: '厂家回传澄清答复（已答前两项）',
      answeredClarificationIds: clarBatch.res.clarificationIds.slice(0, 2),
    })}::jsonb) AS res
  `;
  // 人工核验关闭前两问，留第三问继续跟进
  for (const cid of clarBatch.res.clarificationIds.slice(0, 2)) {
    await sql`
      SELECT v2_cmd_resolve_clarification(${JSON.stringify({
        projectId,
        clarificationId: cid,
        status: 'resolved',
        resolutionNote: '已在 v2 核对修正',
        resolvedBy: '采购负责人',
        refs: [{ refRole: 'verified_by_version', proposalVersionId: pubV2.res.versionId }],
      })}::jsonb) AS res
    `;
  }
  const clarStatuses = await sql`
    SELECT status FROM clarifications
    WHERE id = ANY(${`{${clarBatch.res.clarificationIds.join(',')}}`}::uuid[])
    ORDER BY _created_at ASC
  `;
  assert.equal(clarStatuses.filter((c) => c.status === 'resolved').length, 2);
  assert.equal(clarStatuses.filter((c) => c.status === 'sent').length, 1);

  // 验证跨邀请非法引用（把 B 的邀请往来挂到 A 的澄清上）被 PostgreSQL 复合外键拦死！
  let crossInvBlocked = false;
  try {
    await sql`
      INSERT INTO clarification_refs (project_id, invitation_id, clarification_id, ref_role, correspondence_id)
      VALUES (${projectId}, ${invA.id}, ${clarBatch.res.clarificationIds[2]}, 'inbound_correspondence', ${invB.current_scope_correspondence_id})
    `;
  } catch (e) {
    crossInvBlocked = e.code === '23503';
  }
  assert.equal(crossInvBlocked, true, 'Cross-invitation clarification_refs must be blocked by composite FK');

  // 7. 场景 5：selected_union 冻结快照落库验证
  const [snapRes] = await sql`
    SELECT v2_cmd_save_comparison_snapshot(${JSON.stringify({
      projectId,
      name: '并集比价验证快照',
      scopeMode: 'selected_union',
      comparisonCurrency: 'CNY',
      minorUnit: 2,
      isCombinationValid: false,
      frozenSnapshot: { calcRuleVersion: 'v2.1', scopeMode: 'selected_union', targetItems: [], extraRows: [], columns: [], combination: { status: 'not_evaluated', isCombinationValid: false, comparisonCurrency: 'CNY', minorUnit: 2, convertedTotalMinor: null, totalsByCurrency: [], selectedLineIds: [], coveredDemandItemIds: [], missingDemandItemIds: [], duplicateDemandItemIds: [], hasUnknownCostTerms: false, warnings: [] } },
      idempotencyKey: 'snap-union-1',
      payloadHash: 'h-snap-union-1',
    })}::jsonb) AS res
  `;
  assert.equal(snapRes.res.ok, true);

  // 8. 场景 7：原子建包 + 原子改包（撞冲突绝不清空原包、绝不产生孤儿空包！）
  const [planRow] = await sql`
    INSERT INTO package_plans (project_id, name, is_default)
    VALUES (${projectId}, 'E2E原子分包方案', true)
    RETURNING id
  `;
  const [pkg1Res] = await sql`
    SELECT v2_cmd_create_package(${JSON.stringify({
      projectId,
      planId: planRow.id,
      code: 'PKG-A',
      name: '一包',
      itemIds: itemIds.slice(0, 3),
    })}::jsonb) AS res
  `;
  assert.equal(pkg1Res.res.ok, true);
  assert.equal(pkg1Res.res.itemIds.length, 3);

  const [pkg2Res] = await sql`
    SELECT v2_cmd_create_package(${JSON.stringify({
      projectId,
      planId: planRow.id,
      code: 'PKG-B',
      name: '二包',
      itemIds: itemIds.slice(3, 5),
    })}::jsonb) AS res
  `;
  assert.equal(pkg2Res.res.ok, true);

  // 试图建第三包并抢占一包条目 -> 必须报错且绝不留下 PKG-C 孤儿空包！
  let createConflictBlocked = false;
  try {
    await sql`
      SELECT v2_cmd_create_package(${JSON.stringify({
        projectId,
        planId: planRow.id,
        code: 'PKG-C',
        name: '冲突包',
        itemIds: [itemIds[0]],
      })}::jsonb) AS res
    `;
  } catch (e) {
    createConflictBlocked = String(e.message).includes('PACKAGE_ITEM_CONFLICT');
  }
  assert.equal(createConflictBlocked, true, 'v2_cmd_create_package must reject conflicting items');
  const orphanPkgC = await sql`SELECT id FROM packages WHERE plan_id = ${planRow.id} AND code = 'PKG-C'`;
  assert.equal(orphanPkgC.length, 0, 'Conflicting create_package must NOT leave orphan empty package');

  // 试图更新二包把一包的 itemIds[0] 抢过来 -> 必须报错且二包原 2 条目必须 100% 完好不清空！
  let updateConflictBlocked = false;
  try {
    await sql`
      SELECT v2_cmd_update_package_items(${JSON.stringify({
        projectId,
        packageId: pkg2Res.res.id,
        itemIds: [itemIds[0], itemIds[3]],
      })}::jsonb) AS res
    `;
  } catch (e) {
    updateConflictBlocked = String(e.message).includes('PACKAGE_ITEM_CONFLICT');
  }
  assert.equal(updateConflictBlocked, true, 'v2_cmd_update_package_items must reject conflicting items');
  const pkg2ItemsAfterConflict = await sql`
    SELECT project_item_id FROM package_items WHERE package_id = ${pkg2Res.res.id}
  `;
  assert.equal(
    pkg2ItemsAfterConflict.length,
    2,
    'CRITICAL: conflicting update_package_items MUST preserve all original package items without wiping!',
  );

  // 9. 场景 8：供应商企业资质证照唯一幂等索引验证
  const [supC] = await sql`
    INSERT INTO suppliers (code, name, short_name)
    VALUES (${runId + '-C'}, ${'测试资质厂_' + runId}, 'C厂')
    RETURNING id
  `;
  supplierIds.push(supC.id);
  const [qualDoc] = await sql`
    INSERT INTO documents (project_id, supplier_id, doc_scope, file_name, storage_type, upload_request_id)
    VALUES (NULL, ${supC.id}, 'supplier_qualification', '营业执照.pdf', 'dataloom', 'idem-qual-1')
    RETURNING id
  `;
  let dupQualBlocked = false;
  try {
    await sql`
      INSERT INTO documents (project_id, supplier_id, doc_scope, file_name, storage_type, upload_request_id)
      VALUES (NULL, ${supC.id}, 'supplier_qualification', '营业执照.pdf', 'dataloom', 'idem-qual-1')
    `;
  } catch (e) {
    dupQualBlocked = e.code === '23505';
  }
  assert.equal(dupQualBlocked, true, 'Duplicate supplier_qualification upload_request_id must be blocked by unique index');
  await sql`DELETE FROM documents WHERE id = ${qualDoc.id}`;

  // 10. 场景 9：Round-1 原子写命令验证（create_project / register_document 补关联+强标含价 / create_proposal 替代 / internal_clarification 幂等 / delete_document 防删引用 / delete_or_archive_supplier）
  const [atomicProjRes] = await sql`
    SELECT v2_cmd_create_project(${JSON.stringify({
      code: runId + '-ATOMIC-P',
      name: '原子建项测试',
      defaultCurrency: 'CNY',
      ownerUserId: 'u_e2e_owner',
      ownerName: 'E2E负责人',
    })}::jsonb) AS res
  `;
  const atomicProjId = atomicProjRes.res.id;
  assert.ok(atomicProjId, 'v2_cmd_create_project must return project id');
  const atomicMembers = await sql`
    SELECT role, can_view_price FROM project_members WHERE project_id = ${atomicProjId} AND user_id = 'u_e2e_owner'
  `;
  assert.equal(atomicMembers.length, 1, 'v2_cmd_create_project must atomically create owner member');
  assert.equal(atomicMembers[0].role, 'owner');
  await sql`SELECT v2_cmd_delete_project(${atomicProjId}::uuid)`;

  // v2_cmd_register_document:
  // 1) 我方项目通用文件先登记无 link，再用同一 uploadRequestId 带 quote link 重试 -> 必须自动补齐 link 且强制 contains_price=true！
  const [regDoc1] = await sql`
    SELECT v2_cmd_register_document(${JSON.stringify({
      docScope: 'project',
      projectId,
      supplierId: null,
      fileName: '报价单_无标记测试.pdf',
      fileExt: 'pdf',
      containsPrice: false,
      uploadRequestId: 'idem-doc-heal-1',
      uploadedBy: 'u_e2e',
      uploadedByName: 'E2E',
    })}::jsonb) AS res
  `;
  assert.equal(regDoc1.res.containsPrice, false);
  assert.equal(regDoc1.res.links.length, 0);
  const [regDoc2] = await sql`
    SELECT v2_cmd_register_document(${JSON.stringify({
      docScope: 'project',
      projectId,
      supplierId: null,
      fileName: '报价单_无标记测试.pdf',
      fileExt: 'pdf',
      containsPrice: false,
      uploadRequestId: 'idem-doc-heal-1',
      uploadedBy: 'u_e2e',
      uploadedByName: 'E2E',
      link: { purposes: ['quote'], projectOnly: true },
    })}::jsonb) AS res
  `;
  assert.equal(regDoc2.res.id, regDoc1.res.id, 'Same uploadRequestId must replay same document id');
  assert.equal(regDoc2.res.containsPrice, true, 'Quote-linked document MUST enforce containsPrice=true');
  assert.equal(regDoc2.res.links.length, 1, 'Retry with link MUST heal missing document_links');

  // 2) 0065: 任何挂供应商名下的文件（如厂家技术协议）即使传 containsPrice=false 也强制落库为 contains_price=true
  const [regSupDoc] = await sql`
    SELECT v2_cmd_register_document(${JSON.stringify({
      docScope: 'project',
      projectId,
      supplierId: supA.id,
      fileName: '厂家技术协议_自动受保护.pdf',
      fileExt: 'pdf',
      containsPrice: false,
      uploadRequestId: 'idem-sup-doc-0065',
      uploadedBy: 'u_e2e',
      uploadedByName: 'E2E',
    })}::jsonb) AS res
  `;
  assert.equal(regSupDoc.res.containsPrice, true, '0065: Supplier-bound document MUST force containsPrice=true');
  await sql`DELETE FROM documents WHERE id = ${regSupDoc.res.id}`;

  await checkHttpAccess(sql, projectId, supA.id, invA.id, regDoc2.res.id, supB.id);

  // 被 document_links 引用的文档调用 v2_cmd_delete_document 必须报 DOCUMENT_IN_USE
  let docInUseBlocked = false;
  try {
    await sql`SELECT v2_cmd_delete_document(${JSON.stringify({ documentId: regDoc1.res.id })}::jsonb)`;
  } catch (e) {
    docInUseBlocked = String(e.message).includes('DOCUMENT_IN_USE');
  }
  assert.equal(docInUseBlocked, true, 'v2_cmd_delete_document must block referenced project documents');
  await sql`DELETE FROM document_links WHERE document_id = ${regDoc1.res.id}`;
  const [delDocRes] = await sql`
    SELECT v2_cmd_delete_document(${JSON.stringify({ documentId: regDoc1.res.id })}::jsonb) AS res
  `;
  assert.equal(delDocRes.res.deleted, true, 'v2_cmd_delete_document must delete unreferenced document');

  // v2_cmd_create_proposal: 原子创建新方案并替代旧方案
  const [propNew1] = await sql`
    SELECT v2_cmd_create_proposal(${JSON.stringify({
      projectId,
      invitationId: invA.id,
      title: '备选方案S2',
    })}::jsonb) AS res
  `;
  const [propNew2] = await sql`
    SELECT v2_cmd_create_proposal(${JSON.stringify({
      projectId,
      invitationId: invA.id,
      title: '替代方案S3',
      supersedesProposalId: propNew1.res.id,
    })}::jsonb) AS res
  `;
  const [supersededCheck] = await sql`SELECT status FROM supplier_proposals WHERE id = ${propNew1.res.id}`;
  assert.equal(supersededCheck.status, 'superseded', 'v2_cmd_create_proposal must atomically supersede old proposal');
  assert.notEqual(propNew1.res.proposalCode, propNew2.res.proposalCode, 'Auto proposal codes must not collide');

  // v2_cmd_create_internal_clarification: 原子插澄清 + refs + 幂等重放
  const [intClar1] = await sql`
    SELECT v2_cmd_create_internal_clarification(${JSON.stringify({
      projectId,
      scopeKind: 'design_institute',
      issueType: 'design_verify',
      question: '请确认电机电压等级',
      ownerUserId: 'u_e2e',
      ownerName: 'E2E',
      targetItemIds: [itemIds[0], itemIds[1]],
      idempotencyKey: 'idem-int-clar-1',
      payloadHash: 'hash-int-clar-1',
    })}::jsonb) AS res
  `;
  assert.equal(intClar1.res.refs.length, 2, 'Internal clarification must atomically insert target_item refs');
  const [intClar2] = await sql`
    SELECT v2_cmd_create_internal_clarification(${JSON.stringify({
      projectId,
      scopeKind: 'design_institute',
      issueType: 'design_verify',
      question: '请确认电机电压等级',
      ownerUserId: 'u_e2e',
      ownerName: 'E2E',
      targetItemIds: [itemIds[0], itemIds[1]],
      idempotencyKey: 'idem-int-clar-1',
      payloadHash: 'hash-int-clar-1',
    })}::jsonb) AS res
  `;
  assert.equal(intClar2.res.id, intClar1.res.id, 'Internal clarification must replay idempotently');
  assert.equal(intClar2.res.replayed, true);

  // v2_cmd_delete_or_archive_supplier: 有资质的供应商归档为 inactive，无引用的直接删除
  const [qual2] = await sql`
    INSERT INTO documents (project_id, supplier_id, doc_scope, file_name, storage_type)
    VALUES (NULL, ${supC.id}, 'supplier_qualification', '体系认证.pdf', 'dataloom')
    RETURNING id
  `;
  const [archSup] = await sql`
    SELECT v2_cmd_delete_or_archive_supplier(${JSON.stringify({ supplierId: supC.id })}::jsonb) AS res
  `;
  assert.equal(archSup.res.mode, 'archived', 'Referenced supplier must archive atomically');
  const [supCRow] = await sql`SELECT status FROM suppliers WHERE id = ${supC.id}`;
  assert.equal(supCRow.status, 'inactive', 'Archived supplier status must be inactive');
  await sql`DELETE FROM documents WHERE id = ${qual2.id}`;
  const [delSup] = await sql`
    SELECT v2_cmd_delete_or_archive_supplier(${JSON.stringify({ supplierId: supC.id })}::jsonb) AS res
  `;
  assert.equal(delSup.res.mode, 'deleted', 'Unreferenced supplier must hard-delete atomically');
  supplierIds.splice(supplierIds.indexOf(supC.id), 1);

  // A 先升第 2 轮（不勾升级 item3，因此 A 的 R2 必须保持 item3 = R1！）
  const [r2A] = await sql`
    SELECT v2_cmd_open_next_round(${JSON.stringify({
      projectId,
      sourceRoundId: rCrush.res.roundId,
      entries: [{ sourceInvitationId: invA.id, expectedSourceScopeId: appendA.res.correspondenceId }],
      notifyImmediately: true,
      idempotencyKey: 'next-r2-A',
      payloadHash: 'h-r2-A',
    })}::jsonb) AS res
  `;
  assert.equal(r2A.res.roundNo, 2);

  // B 稍后也从 R1 升第 2 轮 -> 必须共享同一个 R2 roundId（绝不跳 R3！）
  const [r2B] = await sql`
    SELECT v2_cmd_open_next_round(${JSON.stringify({
      projectId,
      sourceRoundId: rCrush.res.roundId,
      entries: [{ sourceInvitationId: invB.id, expectedSourceScopeId: invB.current_scope_correspondence_id }],
      notifyImmediately: true,
      idempotencyKey: 'next-r2-B',
      payloadHash: 'h-r2-B',
    })}::jsonb) AS res
  `;
  assert.equal(r2B.res.roundNo, 2, 'B advancing later from R1 must enter R2, NOT R3');
  assert.equal(r2B.res.roundId, r2A.res.roundId, 'A and B advancing at different times must share the same R2 round');

  // 核对 A 的 R2 按最新报价继承 5 项且第 3 项仍是 R1；B 的 R2 继承 5 项！
  const [invAR2] = await sql`SELECT current_scope_correspondence_id FROM rfq_invitations WHERE id = ${r2A.res.invitationIds[0]}`;
  const [invBR2] = await sql`SELECT current_scope_correspondence_id FROM rfq_invitations WHERE id = ${r2B.res.invitationIds[0]}`;
  const scopeAR2 = await sql`SELECT project_item_id, item_requirement_revision_id FROM scope_items WHERE correspondence_id = ${invAR2.current_scope_correspondence_id}`;
  const scopeBR2 = await sql`SELECT project_item_id FROM scope_items WHERE correspondence_id = ${invBR2.current_scope_correspondence_id}`;
  assert.equal(scopeAR2.length, 5);
  assert.equal(scopeBR2.length, 5);
  const item3InAR2 = scopeAR2.find((s) => s.project_item_id === itemIds[2]);
  assert.equal(item3InAR2.item_requirement_revision_id, itemR1Ids[2], 'R2 must preserve R1 revision unless explicitly upgraded!');

  await assert.rejects(sql`SELECT v2_cmd_send_clarification(${JSON.stringify({
    projectId,invitationId:invA.id,sendNow:true,raisedOnVersionId:pubV1.res.versionId,
    questions:[{issueType:'technical',question:'旧轮不得再发'}]
  })}::jsonb)`,/过时的询价/);
  const [history] = await sql`SELECT v2_check_invitation_writable(${projectId},${invA.id},${propA.id}) AS writable`;
  assert.equal(history.writable, false);
  await assert.rejects(sql`SELECT v2_cmd_save_quote_draft(${projectId},${propA.id},4,'{}'::jsonb)`, /不可写/);
  await assert.rejects(sql`SELECT v2_cmd_record_correspondence(${JSON.stringify({
    projectId, invitationId:invA.id, direction:'outbound',eventType:'follow_up',summary:'旧轮不可写',
  })}::jsonb)`, /不可写/);

  // 11. 场景 10：Round-1 单次往返聚合读模型全量核验（overview / workbench_tree / workspace / evaluation / package_compare_targets / scenarios_summary）
  const [ovQry] = await sql`SELECT v2_qry_overview_bundle(${projectId}::uuid, 'u_e2e') AS res`;
  assert.equal(ovQry.res.project.id, projectId);
  assert.ok(ovQry.res.invitations.length >= 2, 'v2_qry_overview_bundle must return invitations');

  const [treeQry] = await sql`SELECT v2_qry_workbench_tree(${projectId}::uuid, 'u_e2e') AS res`;
  assert.ok(treeQry.res.invitations.length >= 2, 'v2_qry_workbench_tree must return invitations');

  const [wsQry] = await sql`SELECT v2_qry_invitation_workspace(${projectId}::uuid, 'u_e2e', ${invA.id}::uuid) AS res`;
  assert.ok(wsQry.res.proposalsBundle.proposals.length >= 1, 'v2_qry_invitation_workspace must return proposals');
  assert.ok(wsQry.res.scopeSnapshot !== null, 'v2_qry_invitation_workspace must include scopeSnapshot');

  const [evalQry] = await sql`
    SELECT v2_qry_evaluation_bundle(
      ${projectId}::uuid,
      'u_e2e',
      ${`{${pubV1.res.versionId}}`}::uuid[],
      'selected_union',
      NULL::uuid,
      NULL::uuid
    ) AS res
  `;
  assert.equal(evalQry.res.proposalsBundle.versions.length, 1, 'v2_qry_evaluation_bundle must load ONLY requested versions');

  const [pkgTargetQry] = await sql`
    SELECT v2_qry_package_compare_targets(${projectId}::uuid, 'u_e2e', ${pkg1Res.res.id}::uuid) AS res
  `;
  assert.equal(pkgTargetQry.res.package.id, pkg1Res.res.id);
  assert.ok(Array.isArray(pkgTargetQry.res.matchedColumns), 'v2_qry_package_compare_targets must return matchedColumns');

  const [scnSummaryQry] = await sql`SELECT v2_qry_scenarios_summary(${projectId}::uuid, 'u_e2e') AS res`;
  assert.ok(Array.isArray(scnSummaryQry.res.scenarios), 'v2_qry_scenarios_summary must return lightweight scenario summaries');

  await exerciseVersionLifecycle(sql,projectId,supA.id,itemIds.slice(0,4));
  await exercisePostAwardRevision(sql);
  console.log('ALL 10 AUDIT-HARDENED + ROUND-1 PERF/ATOMICITY E2E ASSERTIONS PASSED!');
} finally {
  // 8. 场景 6：测试含 included_in_line 配套行的项目通过 v2_cmd_delete_project 干净删除！
  if (projectId) {
    const [delRes] = await sql`SELECT v2_cmd_delete_project(${projectId}::uuid) AS res`;
    assert.equal(delRes.res.ok, true, 'v2_cmd_delete_project must cleanly delete projects with included_in_line rows');
  }
  if (supplierIds.length > 0) {
    await sql`DELETE FROM suppliers WHERE id = ANY(${`{${supplierIds.join(',')}}`}::uuid[])`;
  }
  await sql.end();
}
