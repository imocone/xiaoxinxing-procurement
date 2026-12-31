import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { testOriginal } from './request.mjs';

/**
 * Phase 1C 铁血验证：6 类真实角色（outsider / viewer无价 / viewer有价 / editor无价 / editor有价 / owner）
 * HTTP 业务鉴权矩阵 + 真实 PostgreSQL `authenticated_workspace_your_app_schema` SQL 级 RLS 矩阵
 * + 无看价 editor 防业务完整性失明（已锁数量保护、锁定询价识别、修订附件保留、概览完整度无泄价）。
 */
export async function exercisePhase1cRoleAndRlsMatrix({
  call,
  sql,
  projectId,
  supplierId,
  invitationId,
  docId,
  owner,
  editorWithPrice,
}) {
  const outsider = 'p1c-out-' + randomUUID();
  const adminUser = 'p1c-adm-' + randomUUID();
  const externalUser = 'p1c-ext-' + randomUUID();
  const viewerNoPrice = 'p1c-vnp-' + randomUUID();
  const viewerWithPrice = 'p1c-vp-' + randomUUID();
  const editorNoPrice = 'p1c-enp-' + randomUUID();
  const createdProjectIds = [];
  let createdAwardId = null;
  let createdLetterId = null;
  let createdReqDocId = null;
  let createdItemId = null;
  let createdPreviewDocId = null;
  let createdNonPricePreviewDocId = null;
  let createdSupplierTechPreviewDocId = null;
  let createdSupplierQualDocId = null;
  let createdTechDocId = null;
  let createdRoundId = null;
  let createdRlsInvId = null;
  let createdProposalId = null;

  const url = 'requirements/projects';
  const projUrl = `${url}/${projectId}`;
  const compareUrl = `evaluation/projects/${projectId}/comparison/evaluate`;
  const emptyCompare = { scopeMode: 'selected_union', columns: [], selectedLines: [] };

  // 辅助函数：在真实 authenticated_workspace_your_app_schema 角色会话下执行 SQL 断言（自动回滚副作用或仅只读）
  const asAuth = async (uid, fn, { rollback = true, roleIds = '', userType = '_employee' } = {}) => {
    const sentinel = Symbol('ROLLBACK_OK');
    let captured;
    try {
      await sql.begin(async (tx) => {
        await tx.unsafe(`SET LOCAL ROLE authenticated_workspace_your_app_schema`);
        if (uid !== null) {
          await tx`SELECT set_config('app.user_id', ${uid}, true)`;
        } else {
          await tx`SELECT set_config('app.user_id', '', true)`;
        }
        await tx`SELECT set_config('app.role_ids', ${roleIds}, true)`;
        await tx`SELECT set_config('app.user_type', ${userType}, true)`;
        captured = await fn(tx);
        if (rollback) {
          throw sentinel;
        }
      });
    } catch (err) {
      if (err !== sentinel) throw err;
    }
    return captured;
  };

  try {
    // 1. 准备 4 身份体系 + 全局管理员 + 外部联系人测试账号
    await sql`
      INSERT INTO supplier_maintainers (user_id) VALUES (${adminUser})
      ON CONFLICT DO NOTHING
    `;
    await sql`
      INSERT INTO project_members (project_id, user_id, user_name, role, can_view_price)
      VALUES
        (${projectId}, ${viewerNoPrice}, '只看无价', 'viewer', false),
        (${projectId}, ${viewerWithPrice}, '只看有价', 'viewer', true),
        (${projectId}, ${editorNoPrice}, '操作无价', 'editor', false)
    `;

    // 主来件、补件和撤销原因均属于看价边界。挂在主测试项目，随项目删除验证 0042 的外键顺序。
    const [active] = await sql`SELECT i.lock_version,i.current_scope_correspondence_id AS scope,sp.id
      FROM rfq_invitations i JOIN supplier_proposals sp ON sp.invitation_id=i.id
      WHERE i.id=${invitationId} AND sp.latest_version_id IS NOT NULL AND sp.status='active' LIMIT 1`;
    const activity = `sourcing/projects/${projectId}/invitations/${invitationId}/correspondence`;
    const registration = {
      direction:'inbound', eventType:'supplier_update', summary:'仅可见成员 · 调价 159 万',
      targetProposalId:active.id, basedOnScopeId:active.scope, expectedLockVersion:active.lock_version,
      idempotencyKey:randomUUID(), documentLinks:[await testOriginal(sql,projectId,supplierId,'主动更新.pdf')],
    };
    await call(editorNoPrice,activity,403,'POST',registration);
    const root = await call(owner,activity,201,'POST',registration);
    assert.equal(root.requestId,null);
    assert.equal(root.targetProposalId,active.id);
    assert.equal((await call(owner,activity,201,'POST',registration)).id,root.id);
    const appendix = await call(editorWithPrice,activity,201,'POST',{
      direction:'inbound',eventType:'inbound_files',summary:'同批第二份',supplementTo:root.id,
      expectedLockVersion:active.lock_version+1,idempotencyKey:randomUUID(),
      documentLinks:[await testOriginal(sql,projectId,supplierId,'补交.pdf',['tech_agreement'])],
    });
    const undo = {idempotencyKey:randomUUID(),undoReason:'错登 159 万',expectedLockVersion:active.lock_version+2};
    const undoUrl = activity+'/'+root.id+'/undo';
    await call(editorNoPrice,undoUrl,403,'POST',undo);
    await call(editorWithPrice,undoUrl,403,'POST',undo);
    await call(owner,undoUrl,409,'POST',{...undo,expectedLockVersion:active.lock_version});
    for (const uid of [viewerNoPrice,editorNoPrice]) {
      await asAuth(uid,async tx=>{
        assert.equal((await tx`SELECT id FROM correspondence WHERE id IN (${root.id},${appendix.id})`).length,0);
        assert.equal((await tx`SELECT id FROM command_receipts WHERE project_id=${projectId}
          AND command_type='supplier_update' AND idempotency_key IN (${root.id},${appendix.id})`).length,0);
      });
      for (const route of [activity,activity.replace('/correspondence','/workspace'),`sourcing/projects/${projectId}/workbench-tree`]) {
        const response=JSON.stringify(await call(uid,route,200));
        assert.ok(!response.includes(root.id) && !response.includes(appendix.id) && !response.includes('159 万'));
      }
    }
    const [draft] = await sql`SELECT lock_version FROM supplier_proposals WHERE id=${active.id}`;
    const [saved] = await sql`SELECT v2_cmd_save_quote_draft(${projectId},${active.id},${draft.lock_version},
      ${JSON.stringify({primaryCorrespondenceId:root.id})}::jsonb) AS lock`;
    await call(owner,undoUrl,409,'POST',undo);
    await sql`SELECT v2_cmd_save_quote_draft(${projectId},${active.id},${saved.lock},null)`;
    assert.equal((await call(owner,undoUrl,201,'POST',undo)).affected,2);
    assert.equal((await call(owner,undoUrl,201,'POST',undo)).replayed,true);
    const after=await call(owner,activity.replace('/correspondence','/workspace'),200);
    assert.ok(!after.correspondences.some(c=>c.id===root.id || c.id===appendix.id));
    assert.equal(after.cancelledCorrespondences.filter(c=>c.cancelReason===undo.undoReason && c.cancelledAt && c.cancelledBy===owner).length,2);
    assert.ok(!JSON.stringify(await call(editorNoPrice,activity.replace('/correspondence','/workspace'),200)).includes('159 万'));

    // 准备一个独立的测试设备项、非含价修订附件、含价中标记录、发函模板与含摘要原件，供防失明与逐动作 RLS 验证
    const [itemRes] = await sql`
      SELECT v2_cmd_save_item_revision(${JSON.stringify({
        projectId,
        itemCode: 'P1C-RLS-01',
        itemKind: 'demand',
        name: 'RLS防失明测试泵',
        quantityRaw: '3 台',
        quantityNum: '3',
        unit: '台',
        sortOrder: 99,
        idempotencyKey: 'p1c-item-' + randomUUID(),
        payloadHash: 'p1c-item-hash',
      })}::jsonb) AS res
    `;
    createdItemId = itemRes.res.itemId;
    const createdRevId = itemRes.res.revisionId;

    const [reqDoc] = await sql`
      SELECT v2_cmd_register_document(${JSON.stringify({
        projectId,
        docScope: 'project',
        fileName: 'P1C_技术规格书_不含价.pdf',
        containsPrice: false,
        uploadedBy: owner,
        uploadedByName: 'owner',
        uploadRequestId: randomUUID(),
        link: { itemRequirementRevisionId: createdRevId, purposes: ['requirement_spec'] },
      })}::jsonb) AS res
    `;
    createdReqDocId = reqDoc.res.id;

    // 建一场完全独立的 Phase 1C 询价/报价（无未清澄清、含报价+技术协议原件），用于稳定插入真实 purchase_awards 记录验证防失明
    const rlsEventKey = 'P1C-RLS-' + randomUUID().slice(0, 6);
    const [rlsRfq] = await sql`
      SELECT v2_cmd_create_rfq_and_invite(${JSON.stringify({
        projectId,
        eventKey: rlsEventKey,
        title: 'Phase1C RLS防失明专项询价',
        roundNo: 1,
        supplierIds: [supplierId],
        initialItems: [{ projectItemId: createdItemId }],
        notifyImmediately: true,
        ownerName: 'owner',
        idempotencyKey: 'p1c-rfq-' + randomUUID(),
        payloadHash: 'p1c-rfq-hash',
      })}::jsonb) AS res
    `;
    createdRoundId = rlsRfq.res.roundId;
    createdRlsInvId = rlsRfq.res.invitationIds[0];
    const [rlsInv] = await sql`
      SELECT id, supplier_id, current_scope_correspondence_id AS scope
      FROM rfq_invitations WHERE id = ${createdRlsInvId}
    `;
    const [rlsProp] = await sql`
      INSERT INTO supplier_proposals (project_id, invitation_id, proposal_code, title)
      VALUES (${projectId}, ${createdRlsInvId}, 'P1C', 'RLS防失明报价')
      RETURNING id
    `;
    createdProposalId = rlsProp.id;

    const [techDoc] = await sql`
      SELECT v2_cmd_register_document(${JSON.stringify({
        projectId,
        supplierId,
        docScope: 'project',
        fileName: 'P1C_报价及技术协议.pdf',
        containsPrice: true,
        uploadedBy: owner,
        uploadedByName: 'owner',
        uploadRequestId: randomUUID(),
      })}::jsonb) AS res
    `;
    createdTechDocId = techDoc.res.id;

    const [rlsPub] = await sql`
      SELECT v2_cmd_publish_proposal_version(${JSON.stringify({
        projectId,
        proposalId: createdProposalId,
        expectedLockVersion: 1,
        publishMode: 'new_supplier_version',
        triggerType: 'initial_quote',
        basedOnScopeCorrespondenceId: rlsInv.scope,
        currency: 'CNY',
        minorUnit: 2,
        idempotencyKey: 'p1c-pub-' + randomUUID(),
        payloadHash: 'p1c-pub-hash',
        documentLinks: [{ documentId: createdTechDocId, purposes: ['quote', 'tech_agreement'] }],
        lines: [{
          lineNo: 1,
          responseType: 'offered',
          pricingRole: 'single_item',
          supplierItemName: 'RLS防失明测试泵',
          quantityRaw: '3 台',
          quantityNum: '3',
          unit: '台',
          unitPriceDecimal: '100',
          supplierLineTotalMinor: '30000',
          itemLinks: [{ projectItemId: createdItemId, coverageRole: 'supply_primary', offeredQtyNum: '3', offeredUnit: '台' }],
        }],
      })}::jsonb) AS res
    `;
    const rlsVersionId = rlsPub.res.versionId;
    const [rlsLine] = await sql`SELECT id FROM quote_lines WHERE proposal_version_id = ${rlsVersionId} LIMIT 1`;

    const [awardRow] = await sql`
      INSERT INTO purchase_awards (project_id, supplier_id, event_key, invitation_id, version_id, entries, actor_id)
      VALUES (
        ${projectId},
        ${supplierId},
        ${rlsEventKey},
        ${createdRlsInvId},
        ${rlsVersionId},
        ${JSON.stringify([{ itemId: createdItemId, lineId: rlsLine.id, revisionId: createdRevId, qty: '2', amountMinor: '20000' }])}::jsonb,
        ${owner}
      )
      RETURNING id
    `;
    createdAwardId = awardRow.id;
    // 0059: 定标后允许向选定供应商继续发变更函与追加新版本，但已定标历史报价版本仍严格禁止篡改
    const [writableAfterAward] = await sql`SELECT v2_check_invitation_writable(${projectId},${createdRlsInvId},${createdProposalId}) AS allowed`;
    assert.equal(writableAfterAward.allowed, true);
    await assert.rejects(
      sql`UPDATE proposal_versions SET request_id = request_id WHERE id = ${rlsVersionId}`,
      /该询价已锁定/,
    );

    const [letterRow] = await sql`
      INSERT INTO letter_templates (project_id, name, kind, content, updated_by)
      VALUES (${projectId}, ${'P1C模板-' + randomUUID().slice(0, 6)}, 'inquiry', '{"subject":"测试"}'::jsonb, ${owner})
      RETURNING id
    `;
    createdLetterId = letterRow.id;

    const previewSha = 'b'.repeat(64);
    const [previewDoc] = await sql`
      SELECT v2_cmd_register_document(${JSON.stringify({
        projectId,
        supplierId,
        docScope: 'project',
        fileName: 'P1C_报价预览原件.pdf',
        containsPrice: true,
        uploadedBy: owner,
        uploadedByName: 'owner',
        uploadRequestId: randomUUID(),
      })}::jsonb) AS res
    `;
    createdPreviewDocId = previewDoc.res.id;
    await sql`UPDATE documents SET content_sha256 = ${previewSha} WHERE id = ${createdPreviewDocId}`;

    const nonPricePreviewSha = 'd'.repeat(64);
    const [nonPricePreviewDoc] = await sql`
      SELECT v2_cmd_register_document(${JSON.stringify({
        projectId,
        supplierId: null,
        docScope: 'project',
        fileName: 'P1C_项目通用技术规格书预览.docx',
        containsPrice: false,
        uploadedBy: owner,
        uploadedByName: 'owner',
        uploadRequestId: randomUUID(),
      })}::jsonb) AS res
    `;
    createdNonPricePreviewDocId = nonPricePreviewDoc.res.id;
    assert.equal(nonPricePreviewDoc.res.containsPrice, false, '我方项目通用规格书保持无价可见');
    await sql`UPDATE documents SET content_sha256 = ${nonPricePreviewSha} WHERE id = ${createdNonPricePreviewDocId}`;
    await sql`
      INSERT INTO review_previews (project_id, document_id, source_sha256, page_count, pdf_base64)
      VALUES (${projectId}, ${createdNonPricePreviewDocId}, ${nonPricePreviewSha}, 1, 'JVBERi0xLjQKJSBub24tcHJpY2U=')
    `;

    // 0065: 供应商技术协议 + 企业资质证照均自动强制 contains_price=true，对无看价权成员全链路隐藏
    const supTechPreviewSha = 'e'.repeat(64);
    const [supTechPreviewDoc] = await sql`
      SELECT v2_cmd_register_document(${JSON.stringify({
        projectId,
        supplierId,
        docScope: 'project',
        fileName: 'P1C_厂家技术协议.docx',
        containsPrice: false,
        uploadedBy: owner,
        uploadedByName: 'owner',
        uploadRequestId: randomUUID(),
      })}::jsonb) AS res
    `;
    createdSupplierTechPreviewDocId = supTechPreviewDoc.res.id;
    assert.equal(supTechPreviewDoc.res.containsPrice, true, '0065: 挂供应商的技术协议必须强制 contains_price=true');
    await sql`UPDATE documents SET content_sha256 = ${supTechPreviewSha} WHERE id = ${createdSupplierTechPreviewDocId}`;
    await sql`
      INSERT INTO review_previews (project_id, document_id, source_sha256, page_count, pdf_base64)
      VALUES (${projectId}, ${createdSupplierTechPreviewDocId}, ${supTechPreviewSha}, 1, 'JVBERi0xLjQKJSBzdXAtdGVjaA==')
    `;

    const [supQualDoc] = await sql`
      SELECT v2_cmd_register_document(${JSON.stringify({
        projectId: null,
        supplierId,
        docScope: 'supplier_qualification',
        fileName: 'P1C_厂家营业执照.pdf',
        containsPrice: false,
        uploadedBy: adminUser,
        uploadedByName: '管理员',
        uploadRequestId: randomUUID(),
      })}::jsonb) AS res
    `;
    createdSupplierQualDocId = supQualDoc.res.id;
    assert.equal(supQualDoc.res.containsPrice, true, '0065: 企业资质证照必须强制 contains_price=true');

    // ============================================================
    // A. HTTP 层四身份 + 管理员 + 外部联系人矩阵验证
    // ============================================================
    // 0) externalUser（飞书外部联系人）: 即使带任何角色也必须被硬拒绝(403)
    await call(externalUser, 'auth/me', 403, 'GET', undefined, { userType: '_externalUser', roles: ['admin'] });
    await call(externalUser, url, 403, 'GET', undefined, { userType: '_externalUser' });

    // 1) outsider: 不可建项目(403)、不可看项目(404)、不可看供应商(403)、/auth/me 准确报告无项目
    const outsiderMe = await call(outsider, 'auth/me', 200);
    assert.equal(outsiderMe.isAdmin, false);
    assert.equal(outsiderMe.hasAnyProject, false);
    assert.equal(outsiderMe.canCreateProject, false);
    await call(outsider, url, 403, 'POST', { code: 'OUT-1', name: '越权项目' });
    await call(outsider, projUrl, 404);
    await call(outsider, 'requirements/suppliers', 403);

    // 2) viewer 无价: 可看项目/非含价文件/纯技术对比(201且0泄价)/非含价Word预览，严禁建改项目/导出Excel/含价原件(403)
    const vnpProj = await call(viewerNoPrice, projUrl, 200);
    assert.equal(vnpProj.canWrite, false);
    assert.equal(vnpProj.canViewPrice, false);
    await call(viewerNoPrice, url, 403, 'POST', { code: 'VNP-1', name: '只读建项应拒绝' });
    await call(viewerNoPrice, projUrl, 403, 'PATCH', { name: '只读禁改' });
    const vnpCmp = await call(viewerNoPrice, compareUrl, 201, 'POST', emptyCompare);
    assert.equal(vnpCmp.canViewPrice, false);
    assert.equal(vnpCmp.canWrite, false);
    for (const c of vnpCmp.columns ?? []) {
      assert.equal(c.coverTotalMinor, null);
      assert.equal(c.computedLinesTotalMinor, null);
      assert.deepEqual(c.commercialTerms, {});
    }
    await call(viewerNoPrice, `reporting/projects/${projectId}/comparison/export-excel`, 403, 'POST', emptyCompare);
    await call(viewerNoPrice, `documents/${docId}`, 403);
    await call(viewerNoPrice, `documents/${createdReqDocId}`, 200);
    await call(viewerNoPrice, `documents/${createdSupplierTechPreviewDocId}`, 403);
    await call(viewerNoPrice, `documents/${createdSupplierQualDocId}`, 403);
    const vnpQuals = await call(viewerNoPrice, `documents/suppliers/${supplierId}/qualifications`, 200);
    assert.deepEqual(vnpQuals.items, [], '0065: 无看价权成员查供应商资质列表必须返回空');
    const vnpMe = await call(viewerNoPrice, 'auth/me', 200);
    assert.equal(vnpMe.canViewSupplierDocs, false);
    await call(viewerNoPrice, `sourcing/projects/${projectId}/review/documents/${createdPreviewDocId}/pdf`, 403);
    await call(viewerNoPrice, `sourcing/projects/${projectId}/review/documents/${createdSupplierTechPreviewDocId}/pdf`, 403);
    await call(viewerNoPrice, `projects/${projectId}/members`, 403);

    // 3) viewer 有价: 可看含价原件/供应商技术协议/企业资质/比价/报价金额，但严禁建改删项目与管成员(403)
    const vpProj = await call(viewerWithPrice, projUrl, 200);
    assert.equal(vpProj.canWrite, false);
    assert.equal(vpProj.canViewPrice, true);
    const vpMe = await call(viewerWithPrice, 'auth/me', 200);
    assert.equal(vpMe.canViewSupplierDocs, true);
    await call(viewerWithPrice, `documents/${docId}`, 200);
    await call(viewerWithPrice, `documents/${createdSupplierTechPreviewDocId}`, 200);
    await call(viewerWithPrice, `documents/${createdSupplierQualDocId}`, 200);
    const vpQuals = await call(viewerWithPrice, `documents/suppliers/${supplierId}/qualifications`, 200);
    assert.ok(vpQuals.items.some((d) => d.id === createdSupplierQualDocId), '0065: 有看价权只读成员应能查看企业资质');
    await call(viewerWithPrice, `documents/${createdSupplierQualDocId}`, 403, 'DELETE');
    const vpCmp = await call(viewerWithPrice, compareUrl, 201, 'POST', emptyCompare);
    assert.equal(vpCmp.canViewPrice, true);
    assert.equal(vpCmp.canWrite, false);
    await call(viewerWithPrice, url, 403, 'POST', { code: 'VP-1', name: '有价只读建项应拒绝' });
    await call(viewerWithPrice, projUrl, 403, 'PATCH', { name: '有价只读禁改' });
    await call(viewerWithPrice, projUrl, 403, 'DELETE');
    await call(viewerWithPrice, `projects/${projectId}/members`, 403);

    // 4) 非管理员 editor: 不可新建项目(403)、不可管成员(403)、不可删项目(403)
    await call(editorNoPrice, url, 403, 'POST', { code: 'ENP-1', name: '非管理员禁建项' });
    await call(editorNoPrice, `documents/${docId}`, 403);
    await call(editorNoPrice, projUrl, 403, 'DELETE');
    await call(editorWithPrice, url, 403, 'POST', { code: 'EP-1', name: '操作员禁建项' });
    await call(editorWithPrice, `documents/${docId}`, 200);
    await call(editorWithPrice, compareUrl, 201, 'POST', emptyCompare);
    await call(editorWithPrice, projUrl, 403, 'DELETE');
    await call(editorWithPrice, `projects/${projectId}/members`, 403);

    // 5) 全局管理员（未显式加入 project_members 也能穿透全部项目 + 建项 + 成员增改删）
    const admMe = await call(adminUser, 'auth/me', 200);
    assert.equal(admMe.isAdmin, true);
    assert.equal(admMe.canCreateProject, true);
    const admProj = await call(adminUser, projUrl, 200);
    assert.equal(admProj.canWrite, true);
    assert.equal(admProj.canViewPrice, true);
    assert.equal(admProj.canManageMembers, true);
    const adminNewProj = await call(adminUser, url, 201, 'POST', {
      code: 'ADM-' + randomUUID().slice(0, 6),
      name: '管理员新建项目',
    });
    createdProjectIds.push(adminNewProj.id);
    assert.equal(adminNewProj.ownerUserId, adminUser);
    const [newOwnerMember] = await sql`
      SELECT role, can_view_price FROM project_members
      WHERE project_id = ${adminNewProj.id} AND user_id = ${adminUser}
    `;
    assert.equal(newOwnerMember?.role, 'owner');
    assert.equal(newOwnerMember?.can_view_price, true);
    // 管理员为项目添加成员、调整档位、移除成员闭环
    const addedMember = await call(adminUser, `projects/${adminNewProj.id}/members`, 200, 'PUT', {
      userId: outsider,
      userName: '新来同事',
      accessLevel: 'viewer_no_price',
    });
    assert.equal(addedMember.role, 'viewer');
    assert.equal(addedMember.canViewPrice, false);
    assert.equal(addedMember.accessLevel, 'viewer_no_price');
    const promotedMember = await call(adminUser, `projects/${adminNewProj.id}/members`, 200, 'PUT', {
      userId: outsider,
      userName: '新来同事',
      accessLevel: 'operator',
    });
    assert.equal(promotedMember.role, 'editor');
    assert.equal(promotedMember.canViewPrice, true);
    assert.equal(promotedMember.accessLevel, 'operator');
    await call(adminUser, `projects/${adminNewProj.id}/members/${outsider}`, 200, 'DELETE');

    // 6) owner: 全权，但不能移除或降级最后一位 owner
    await assert.rejects(
      () => sql`UPDATE project_members SET role = 'editor' WHERE project_id = ${adminNewProj.id} AND user_id = ${adminUser}`,
      /最后一位负责人/,
    );
    await assert.rejects(
      () => sql`DELETE FROM project_members WHERE project_id = ${adminNewProj.id} AND user_id = ${adminUser}`,
      /最后一位负责人/,
    );

    // ============================================================
    // B. 真实 PostgreSQL `authenticated_workspace_your_app_schema` RLS 矩阵
    // ============================================================
    // B1) 匿名 / 空 app.user_id：零可见，禁止调用 v2_cmd_create_project 与内部防失明函数探测
    await asAuth(null, async (tx) => {
      const projs = await tx`SELECT id FROM projects WHERE id = ${projectId}`;
      assert.equal(projs.length, 0, '匿名 authenticated 不得读取任何项目');
      const qty = await tx`SELECT v2_internal_awarded_item_qty(${projectId}::uuid, ${createdItemId}::uuid) AS q`;
      assert.equal(qty[0].q, null, '匿名不得通过内部函数探测中标数量');
      const locked = await tx`SELECT v2_is_inquiry_locked(${createdRlsInvId}::uuid) AS l`;
      assert.equal(locked[0].l, false, '匿名不得探测锁定状态');
      await assert.rejects(
        () => tx.savepoint((sp) => sp`SELECT v2_cmd_create_project(${JSON.stringify({ code: 'ANON', name: 'ANON', ownerUserId: owner })}::jsonb)`),
        /FORBIDDEN/,
      );
    });

    // B2) outsider：零可见 + 禁建项 + 禁探测
    await asAuth(outsider, async (tx) => {
      assert.equal((await tx`SELECT id FROM projects WHERE id = ${projectId}`).length, 0);
      assert.equal((await tx`SELECT id FROM project_items WHERE project_id = ${projectId}`).length, 0);
      assert.equal((await tx`SELECT id FROM proposal_versions WHERE project_id = ${projectId}`).length, 0);
      assert.equal((await tx`SELECT id FROM purchase_awards WHERE project_id = ${projectId}`).length, 0);
      assert.equal((await tx`SELECT v2_internal_awarded_item_qty(${projectId}::uuid, ${createdItemId}::uuid) AS q`)[0].q, null);
      await assert.rejects(
        () => tx.savepoint((sp) => sp`SELECT v2_cmd_create_project(${JSON.stringify({ code: 'OUT-SQL', name: 'OUT', ownerUserId: outsider })}::jsonb)`),
        /FORBIDDEN/,
      );
    });

    // B3) viewer 无价：可读项目与非含价文档，绝不可读价格表/含价原件/含价凭据，但概览完整度仍有效；禁写删
    await asAuth(viewerNoPrice, async (tx) => {
      assert.equal((await tx`SELECT id FROM projects WHERE id = ${projectId}`).length, 1);
      assert.equal((await tx`SELECT id FROM documents WHERE id = ${createdReqDocId}`).length, 1);
      assert.equal((await tx`SELECT id FROM documents WHERE id = ${docId}`).length, 0, '无价 viewer SQL 层不得见含价原件');
      assert.equal((await tx`SELECT id FROM documents WHERE id = ${createdSupplierTechPreviewDocId}`).length, 0, '0065: 无价 viewer SQL 层不得见供应商技术协议');
      assert.equal((await tx`SELECT id FROM documents WHERE id = ${createdSupplierQualDocId}`).length, 0, '0065: 无价 viewer SQL 层不得见供应商企业资质');
      assert.equal((await tx`SELECT id FROM supplier_proposals WHERE project_id = ${projectId}`).length, 0);
      assert.equal((await tx`SELECT id FROM proposal_versions WHERE project_id = ${projectId}`).length, 0);
      assert.equal((await tx`SELECT id FROM quote_lines WHERE project_id = ${projectId}`).length, 0);
      assert.equal((await tx`SELECT id FROM purchase_awards WHERE project_id = ${projectId}`).length, 0);
      assert.equal((await tx`SELECT id FROM letter_templates WHERE project_id = ${projectId}`).length, 0);
      assert.equal((await tx`SELECT id FROM agreement_reviews WHERE project_id = ${projectId}`).length, 0);
      assert.equal((await tx`SELECT id FROM review_previews WHERE document_id = ${createdPreviewDocId}`).length, 0, '含价文档预览不得直读');
      assert.equal((await tx`SELECT id FROM review_previews WHERE document_id = ${createdSupplierTechPreviewDocId}`).length, 0, '0065: 供应商技术协议分页预览不得直读');
      assert.equal((await tx`SELECT id FROM review_previews WHERE document_id = ${createdNonPricePreviewDocId}`).length, 1, '我方项目通用规格书预览允许直读');
      assert.equal(
        (await tx`SELECT id FROM command_receipts WHERE project_id = ${projectId} AND command_type IN ('publish_proposal_version','quote_verified','award')`).length,
        0,
        '无价 viewer 不得读取含价命令凭据',
      );
      // 防资料完整度失明：无价 viewer 调 v2_qry_overview_bundle 仍能拿到版本 docPurposes、锁定与分包覆盖且不漏金额
      const [ov] = await tx`SELECT v2_qry_overview_bundle(${projectId}::uuid, ${viewerNoPrice}) AS res`;
      assert.ok(Array.isArray(ov.res.versions) && ov.res.versions.length > 0, '无价 viewer 概览应获知版本完整度元数据');
      assert.ok(ov.res.versions.every((v) => !('coverTotalMinor' in v)), '概览完整度绝不可含金额字段');
      assert.equal(ov.res.lockedByInv?.[createdRlsInvId], true, '真 RLS 下无价 viewer 概览须识别已锁定状态');
      assert.deepEqual(ov.res.validScenarios, [], '真 RLS 下无价 viewer 概览不得拿到比价快照');
      // 防工作台左栏失明：真 RLS 下无价 viewer 调 v2_qry_workbench_tree 仍能拿到 locks 且零金额泄露
      const [wb] = await tx`SELECT v2_qry_workbench_tree(${projectId}::uuid, ${viewerNoPrice}) AS res`;
      assert.equal(wb.res.locks?.[createdRlsInvId], true, '真 RLS 下无价 viewer 左栏须识别已锁定状态');
      assert.ok(wb.res.versions.every((v) => v.coverTotalMinor === null && v.linesSum === null), '无价左栏绝不可含金额');
      // 防跨项目存储路径越权：其他项目 ID 尝试认领本项目含价文件路径必须被拒
      const [docPathRow] = await tx`SELECT storage_path FROM documents WHERE id = ${createdReqDocId}`;
      if (docPathRow?.storage_path) {
        const [crossClaim] = await tx`
          SELECT v2_check_storage_path_claimable(${docPathRow.storage_path}, 'project', ${randomUUID()}::uuid, NULL::uuid, false, ${viewerNoPrice}) AS ok
        `;
        assert.equal(crossClaim.ok, false, '真 RLS 下跨项目认领已有 storage_path 必须被拒');
      }
      const updProj = await tx`UPDATE projects SET name = '篡改' WHERE id = ${projectId} RETURNING id`;
      assert.equal(updProj.length, 0, '无价 viewer 绝不可在 SQL 层修改项目');
      await assert.rejects(
        () => tx.savepoint((sp) => sp`SELECT v2_cmd_create_project(${JSON.stringify({ code: 'VNP-SQL', name: 'VNP', ownerUserId: viewerNoPrice })}::jsonb)`),
        /FORBIDDEN/,
      );
    });

    // B3.5) 外部联系人 SQL 层 RLS 零可见（即使伪造 admin role_ids 也被 v2_rls_uid 拒绝）
    await asAuth(adminUser, async (extTx) => {
      assert.equal(
        (await extTx`SELECT id FROM projects WHERE id = ${projectId}`).length,
        0,
        '外部联系人即使带 admin role_ids 也不得读任何项目',
      );
    }, { roleIds: 'admin', userType: '_externalUser' });

    // B4) viewer 有价：可读价格表、供应商技术协议/资质与定标/模板，但严禁 DELETE purchase_awards / letter_templates / supplier_qualification，严禁自提权 project_members！
    await asAuth(viewerWithPrice, async (tx) => {
      assert.ok((await tx`SELECT id FROM proposal_versions WHERE project_id = ${projectId}`).length > 0);
      assert.equal((await tx`SELECT id FROM documents WHERE id = ${createdSupplierTechPreviewDocId}`).length, 1, '0065: 有价 viewer SQL 层可见供应商技术协议');
      assert.equal((await tx`SELECT id FROM documents WHERE id = ${createdSupplierQualDocId}`).length, 1, '0065: 有价 viewer SQL 层可见供应商企业资质');
      const delQual = await tx`DELETE FROM documents WHERE id = ${createdSupplierQualDocId} RETURNING id`;
      assert.equal(delQual.length, 0, '0065: 非管理员有价 viewer 绝不可删除企业资质');
      assert.ok((await tx`SELECT id FROM purchase_awards WHERE id = ${createdAwardId}`).length === 1);
      assert.ok((await tx`SELECT id FROM letter_templates WHERE id = ${createdLetterId}`).length === 1);
      const delAward = await tx`DELETE FROM purchase_awards WHERE id = ${createdAwardId} RETURNING id`;
      assert.equal(delAward.length, 0, '修复 0010 漏洞：有价 viewer 绝不可删除 purchase_awards');
      const delLetter = await tx`DELETE FROM letter_templates WHERE id = ${createdLetterId} RETURNING id`;
      assert.equal(delLetter.length, 0, '修复 0020 漏洞：有价 viewer 绝不可删除 letter_templates');
      const esc = await tx`UPDATE project_members SET role = 'owner' WHERE project_id = ${projectId} AND user_id = ${viewerWithPrice} RETURNING id`;
      assert.equal(esc.length, 0, 'viewer 绝不可越权将自己提权为 owner');
      await assert.rejects(
        () => tx.savepoint((sp) => sp`SELECT v2_cmd_create_project(${JSON.stringify({ code: 'VP-SQL', name: 'VP', ownerUserId: viewerWithPrice })}::jsonb)`),
        /FORBIDDEN/,
      );
    });

    // B5) editor 无价（核心防失明测试！）：
    //   1) SQL 层严禁看到 purchase_awards / proposal_versions；
    //   2) 但 v2_is_inquiry_locked 仍返回 true；
    //   3) 尝试通过 v2_cmd_requirement_sheet 把已锁 2 台的 P1C-RLS-01 改成 1 台必须被 v2_guard_award_quantity 拦下！
    //   4) 合法把 P1C-RLS-01 改成 4 台后，新修订必须完整保留原技术规格书附件关联（不丢附件）！
    //   5) 通过 v2_cmd_create_project 原子建项并成为首位 owner！
    await asAuth(editorNoPrice, async (tx) => {
      assert.equal((await tx`SELECT id FROM purchase_awards WHERE id = ${createdAwardId}`).length, 0, '无价 editor 不得直读 purchase_awards');
      assert.equal((await tx`SELECT id FROM proposal_versions WHERE project_id = ${projectId}`).length, 0, '无价 editor 不得直读 proposal_versions');
      const [lockCheck] = await tx`SELECT v2_is_inquiry_locked(${createdRlsInvId}::uuid) AS locked`;
      assert.equal(lockCheck.locked, true, '防失明：无价 editor 调 v2_is_inquiry_locked 须识别锁定状态');

      const [curItem] = await tx`SELECT id, lock_version FROM project_items WHERE id = ${createdItemId}`;
      // 试图把已锁 2 台减成 1 台 -> 必须触发 LOCK_CONFLICT
      await assert.rejects(
        () => tx.savepoint((sp) => sp`
          SELECT v2_cmd_requirement_sheet(${JSON.stringify({
            projectId,
            idempotencyKey: 'enp-shrink-' + randomUUID(),
            payloadHash: 'shrink-hash',
            rows: [{
              itemId: createdItemId,
              expectedLockVersion: curItem.lock_version,
              itemCode: 'P1C-RLS-01',
              itemKind: 'demand',
              name: 'RLS防失明测试泵',
              quantityRaw: '1 台',
              quantityNum: '1',
              unit: '台',
            }],
          })}::jsonb)
        `),
        /已锁/,
        '防失明：无价 editor 缩减已锁设备数量必须被 v2_guard_award_quantity 拦截',
      );

      // 合法改为 4 台（>= 已锁 2 台）-> 必须成功，且新修订保留原附件关联！
      await tx`
        SELECT v2_cmd_requirement_sheet(${JSON.stringify({
          projectId,
          idempotencyKey: 'enp-grow-' + randomUUID(),
          payloadHash: 'grow-hash',
          rows: [{
            itemId: createdItemId,
            expectedLockVersion: curItem.lock_version,
            itemCode: 'P1C-RLS-01',
            itemKind: 'demand',
            name: 'RLS防失明测试泵（扩容）',
            quantityRaw: '4 台',
            quantityNum: '4',
            unit: '台',
          }],
        })}::jsonb)
      `;
      const [updatedItem] = await tx`SELECT current_revision_id FROM project_items WHERE id = ${createdItemId}`;
      assert.notEqual(updatedItem.current_revision_id, createdRevId);
      const copiedLinks = await tx`
        SELECT document_id FROM document_links
        WHERE project_id = ${projectId} AND item_requirement_revision_id = ${updatedItem.current_revision_id}
      `;
      assert.deepEqual(
        copiedLinks.map((x) => x.document_id),
        [createdReqDocId],
        '防失明：无价 editor 修改设备修订时必须保留原附件关联',
      );

      // 非管理员 editor 在 SQL 层禁止建项目
      await assert.rejects(
        () => tx.savepoint((sp) => sp`
          SELECT v2_cmd_create_project(${JSON.stringify({
            code: 'ENP-SQL-' + randomUUID().slice(0, 6),
            name: 'SQL层非管理员建项应拦截',
            ownerUserId: editorNoPrice,
            ownerName: '操作无价',
          })}::jsonb)
        `),
        /FORBIDDEN/,
      );
    });

    // B5.5) 全局管理员在 SQL 层可通过 app.role_ids='admin' 或 supplier_maintainers 穿透读取并原子建项
    await asAuth(adminUser, async (tx) => {
      assert.equal((await tx`SELECT id FROM projects WHERE id = ${projectId}`).length, 1);
      assert.ok((await tx`SELECT id FROM proposal_versions WHERE project_id = ${projectId}`).length > 0);
      const [sqlCreated] = await tx`
        SELECT v2_cmd_create_project(${JSON.stringify({
          code: 'ADM-SQL-' + randomUUID().slice(0, 6),
          name: '管理员SQL原子建项测试',
          ownerUserId: adminUser,
          ownerName: '管理员',
        })}::jsonb) AS res
      `;
      assert.equal(sqlCreated.res.ownerUserId, adminUser);
      const [selfMem] = await tx`
        SELECT role, can_view_price FROM project_members
        WHERE project_id = ${sqlCreated.res.id}::uuid AND user_id = ${adminUser}
      `;
      assert.equal(selfMem?.role, 'owner');
      assert.equal(selfMem?.can_view_price, true);
    }, { roleIds: 'admin' });

    // B6) editor 有价：受控写 review_previews（摘要一致放行，摘要篡改拦截）+ 禁止改 project_members
    await asAuth(editorWithPrice, async (tx) => {
      await assert.rejects(
        () => tx.savepoint((sp) => sp`
          SELECT v2_cmd_upsert_review_preview(${JSON.stringify({
            projectId,
            documentId: createdPreviewDocId,
            sourceSha256: 'c'.repeat(64),
            pageCount: 2,
            pdfBase64: 'JVBERi0xLjQKJSB0ZXN0IHBkZg==',
          })}::jsonb)
        `),
        /摘要.*不一致/,
      );
      const [savedPrev] = await tx`
        SELECT v2_cmd_upsert_review_preview(${JSON.stringify({
          projectId,
          documentId: createdPreviewDocId,
          sourceSha256: previewSha,
          pageCount: 2,
          pdfBase64: 'JVBERi0xLjQKJSB0ZXN0IHBkZg==',
        })}::jsonb) AS res
      `;
      assert.equal(savedPrev.res.pageCount, 2);
      const esc = await tx`
        UPDATE project_members SET role = 'owner'
        WHERE project_id = ${projectId} AND user_id = ${editorWithPrice}
        RETURNING id
      `;
      assert.equal(esc.length, 0, 'editor 绝不可在 SQL 层越权提权为 owner');
    });

    console.log('Phase 1C 6-role HTTP + real PostgreSQL RLS matrix passed (outsider/viewer-np/viewer-p/editor-np/editor-p/owner + anti-blindness)');
  } finally {
    if (createdAwardId) await sql`DELETE FROM purchase_awards WHERE id = ${createdAwardId}`;
    if (createdProposalId) {
      await sql`UPDATE supplier_proposals SET latest_version_id = NULL WHERE id = ${createdProposalId}`;
      await sql`DELETE FROM document_links WHERE proposal_version_id IN (SELECT id FROM proposal_versions WHERE proposal_id = ${createdProposalId})`;
      await sql`DELETE FROM quote_line_items WHERE proposal_version_id IN (SELECT id FROM proposal_versions WHERE proposal_id = ${createdProposalId})`;
      await sql`DELETE FROM quote_lines WHERE proposal_version_id IN (SELECT id FROM proposal_versions WHERE proposal_id = ${createdProposalId})`;
      await sql`DELETE FROM proposal_versions WHERE proposal_id = ${createdProposalId}`;
      await sql`DELETE FROM supplier_proposals WHERE id = ${createdProposalId}`;
    }
    if (createdRlsInvId) {
      await sql`UPDATE rfq_invitations SET current_scope_correspondence_id = NULL WHERE id = ${createdRlsInvId}`;
      await sql`DELETE FROM scope_items WHERE correspondence_id IN (SELECT id FROM correspondence WHERE invitation_id = ${createdRlsInvId})`;
      await sql`DELETE FROM correspondence WHERE invitation_id = ${createdRlsInvId}`;
      await sql`DELETE FROM rfq_invitations WHERE id = ${createdRlsInvId}`;
    }
    if (createdRoundId) {
      const [rd] = await sql`SELECT event_key FROM rfq_rounds WHERE id = ${createdRoundId}`;
      if (rd) await sql`DELETE FROM rfq_event_suppliers WHERE project_id = ${projectId} AND event_key = ${rd.event_key}`;
      await sql`DELETE FROM rfq_rounds WHERE id = ${createdRoundId}`;
    }
    if (createdTechDocId) {
      await sql`DELETE FROM document_links WHERE document_id = ${createdTechDocId}`;
      await sql`DELETE FROM documents WHERE id = ${createdTechDocId}`;
    }
    if (createdLetterId) await sql`DELETE FROM letter_templates WHERE id = ${createdLetterId}`;
    if (createdSupplierQualDocId) {
      await sql`DELETE FROM documents WHERE id = ${createdSupplierQualDocId}`;
    }
    if (createdSupplierTechPreviewDocId) {
      await sql`DELETE FROM review_previews WHERE document_id = ${createdSupplierTechPreviewDocId}`;
      await sql`DELETE FROM documents WHERE id = ${createdSupplierTechPreviewDocId}`;
    }
    if (createdNonPricePreviewDocId) {
      await sql`DELETE FROM review_previews WHERE document_id = ${createdNonPricePreviewDocId}`;
      await sql`DELETE FROM documents WHERE id = ${createdNonPricePreviewDocId}`;
    }
    if (createdPreviewDocId) {
      await sql`DELETE FROM review_previews WHERE document_id = ${createdPreviewDocId}`;
      await sql`DELETE FROM documents WHERE id = ${createdPreviewDocId}`;
    }
    if (createdReqDocId) {
      await sql`DELETE FROM document_links WHERE document_id = ${createdReqDocId}`;
      await sql`DELETE FROM documents WHERE id = ${createdReqDocId}`;
    }
    if (createdItemId) {
      await sql`UPDATE project_items SET current_revision_id = NULL WHERE id = ${createdItemId}`;
      await sql`DELETE FROM item_requirement_revisions WHERE project_item_id = ${createdItemId}`;
      await sql`DELETE FROM project_items WHERE id = ${createdItemId}`;
    }
    await sql`DELETE FROM supplier_maintainers WHERE user_id = ${adminUser}`;
    await sql`
      DELETE FROM project_members
      WHERE project_id = ${projectId}
        AND user_id IN (${viewerNoPrice}, ${viewerWithPrice}, ${editorNoPrice}, ${adminUser})
    `;
    for (const pid of createdProjectIds) {
      await sql`SELECT v2_cmd_delete_project(${pid}::uuid)`;
    }
  }
}
