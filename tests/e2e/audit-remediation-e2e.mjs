import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import path from 'node:path';
import postgres from 'postgres';

const req = createRequire(import.meta.url);
function loadQuoteCompiler() {
  return req(path.resolve(process.cwd(), 'dist/server/domain/quote-compiler.js'));
}

/**
 * Astra 终审 7 P0 + 8 P1 真实 PostgreSQL 实库与双连接并发验收：
 * 1. P0-01：v2_cmd_save_item_revision 更新强制 expectedLockVersion + 无损继承原 specs/sourceNote/documentLinks + 新增幂等重放；
 * 2. P0-05：v2_cmd_preview_verified_awards 真实资格干跑拒绝不合格定标；双连接并发 v2_cmd_commit_award_with_preview 严格一次性消费与同键安全重放；
 * 3. P0-06：非 owner 调用 v2_cmd_delete_project 完整回滚零部分删除；双连接并发降级两位共管 owner 严格保留最后一位 owner；
 * 4. P1-03：发函后设备位号改名，v2_cmd_publish_receipt 仍按冻结 scope_items.snapshot_item_code 放行原函编号报价；
 * 5. P1-05：anon_workspace_your_app_schema（即使伪造 app.user_id）在全部 SECURITY DEFINER 辅助函数与建项目命令下严格 fail-closed；
 * 6. P1-06：非 owner 成员不可查询他人 operation_preview；command_receipts 不可覆写历史回执与已消费预演凭证。
 */
export async function exerciseAuditRemediationE2e({
  call,
  sql,
  projectId,
  supplierId,
  owner,
  editor,
  fileStorageControl,
}) {
  const dbUrl = process.env.SUDA_DATABASE_URL || process.env.FORCE_DB_CONNECT_URL;
  assert.ok(dbUrl, 'Missing SUDA_DATABASE_URL for dual-connection concurrency test');
  const poolA = postgres(dbUrl, { max: 1 });
  const poolB = postgres(dbUrl, { max: 1 });
  let isoProjectId = null;

  try {
    // 0. P1-D: pg_proc 全量核查 workspace_your_app_schema 存在、SECURITY DEFINER 总数 > 0 且 100% 均将 pg_temp 置尾
    const [secDefSummary] = await sql`
      SELECT
        EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'workspace_your_app_schema') AS schema_exists,
        (
          SELECT COUNT(*)::int
          FROM pg_proc p
          JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE n.nspname = 'workspace_your_app_schema'
            AND p.prosecdef = true
        ) AS total_secdef
    `;
    assert.equal(secDefSummary?.schema_exists, true, 'P1-D: 目标 schema workspace_your_app_schema 必须存在');
    assert.ok(
      Number(secDefSummary?.total_secdef ?? 0) >= 20,
      `P1-D: SECURITY DEFINER 函数总数异常（${secDefSummary?.total_secdef}），防止环境配置错导致空结果误过`,
    );
    const badSecDef = await sql`
      SELECT p.proname, p.proconfig
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'workspace_your_app_schema'
        AND p.prosecdef = true
        AND NOT EXISTS (
          SELECT 1 FROM unnest(COALESCE(p.proconfig, ARRAY[]::text[])) cfg
          WHERE cfg = 'search_path=workspace_your_app_schema, pg_catalog, pg_temp'
        )
    `;
    assert.equal(
      badSecDef.length,
      0,
      `P1-D: 所有 SECURITY DEFINER 函数必须显式设置 pg_temp 置尾 search_path，发现遗漏：${JSON.stringify(badSecDef)}`,
    );

    // ----------------------------------------------------------
    // 1. P1-05: anon_workspace_your_app_schema 严格 fail-closed 验证
    // ----------------------------------------------------------
    await sql.begin(async (tx) => {
      await tx.unsafe('SET LOCAL ROLE anon_workspace_your_app_schema');
      await tx`SELECT set_config('app.user_id', ${owner}, true)`;
      const [check] = await tx`
        SELECT
          v2_rls_is_trusted_service_caller() AS trusted,
          v2_rls_uid() AS uid,
          v2_rls_is_member(${projectId}::uuid) AS is_member,
          v2_internal_project_proposal_meta(${projectId}::uuid) AS prop_meta,
          v2_internal_project_version_completeness(${projectId}::uuid) AS ver_comp,
          v2_rls_can_create_project() AS can_create
      `;
      assert.equal(check.trusted, false, 'anon 绝不可被视为受信服务角色');
      assert.equal(check.uid, null, 'anon 即使设 app.user_id 也必须归空');
      assert.equal(check.is_member, false);
      assert.deepEqual(check.prop_meta, [], 'anon 不可读取项目方案元数据');
      assert.deepEqual(check.ver_comp, [], 'anon 不可读取项目版本完整度');
      assert.equal(check.can_create, false);

      await assert.rejects(
        () =>
          tx.savepoint((sp) =>
            sp`SELECT v2_cmd_create_project(${JSON.stringify({
              code: 'ANON-DENY-' + randomUUID().slice(0, 6),
              name: '匿名建项目应被拒',
              ownerUserId: owner,
            })}::jsonb)`,
          ),
        /FORBIDDEN/,
      );
    });

    // ----------------------------------------------------------
    // 2. 隔离测试项目（供 P0-01 / P0-06 / P1-03 / P1-06 / P0-05 并发验证）
    // ----------------------------------------------------------
    const isoCode = 'AUDIT-' + randomUUID().slice(0, 8);
    const ownerA = 'audit-own-a-' + randomUUID();
    const ownerB = 'audit-own-b-' + randomUUID();
    const peerEditor = 'audit-ed-' + randomUUID();
    const [createdIso] = await sql`
      SELECT v2_cmd_create_project(${JSON.stringify({
        code: isoCode,
        name: '审计整改实库隔离项目 ' + isoCode,
        ownerUserId: ownerA,
        ownerName: '负责人甲',
      })}::jsonb) AS res
    `;
    isoProjectId = createdIso.res.id;
    await sql`
      INSERT INTO project_members (project_id, user_id, user_name, role, can_view_price)
      VALUES
        (${isoProjectId}, ${ownerB}, '负责人乙', 'owner', true),
        (${isoProjectId}, ${peerEditor}, '编辑员丙', 'editor', true)
    `;

    // ----------------------------------------------------------
    // 3. P0-01: 新增设备幂等重放 + 更新强制 expectedLockVersion + 无损继承原 specs/sourceNote/documentLinks
    // ----------------------------------------------------------
    const [reqDoc] = await sql`
      SELECT v2_cmd_register_document(${JSON.stringify({
        projectId: isoProjectId,
        docScope: 'project',
        fileName: '设计院技术规格书.pdf',
        containsPrice: false,
        uploadedBy: ownerA,
        uploadedByName: '负责人甲',
        uploadRequestId: 'audit-reqdoc-' + randomUUID(),
      })}::jsonb) AS res
    `;
    const createIdem = 'create-item-' + randomUUID();
    const createPayload = {
      projectId: isoProjectId,
      itemCode: 'P1-ORIG',
      name: '渣浆泵',
      itemKind: 'demand',
      quantityRaw: '2 台',
      quantityNum: '2',
      unit: '台',
      specs: [{ name: '流量', value: '120', unit: 'm3/h' }],
      operatingConditions: '矿浆浓度 35%',
      sourceNote: '设计院2026-12版设备表第1行',
      documentLinks: [{ documentId: reqDoc.res.id, purposes: ['requirement_spec'] }],
      idempotencyKey: createIdem,
      payloadHash: createHash('sha256').update(createIdem).digest('hex'),
    };
    const [itemCreate1] = await sql`SELECT v2_cmd_save_item_revision(${JSON.stringify(createPayload)}::jsonb) AS res`;
    const [itemCreate2] = await sql`SELECT v2_cmd_save_item_revision(${JSON.stringify(createPayload)}::jsonb) AS res`;
    assert.equal(itemCreate2.res.replayed, true, '新增设备同幂等键断线重试必须安全重放');
    assert.equal(itemCreate2.res.itemId, itemCreate1.res.itemId, '新增重试不得产生重复设备');

    // 更新省略 expectedLockVersion -> 必须拒绝
    await assert.rejects(
      () =>
        sql`SELECT v2_cmd_save_item_revision(${JSON.stringify({
          projectId: isoProjectId,
          itemId: itemCreate1.res.itemId,
          quantityRaw: '3',
          quantityNum: '3',
        })}::jsonb)`,
      /expectedLockVersion/,
    );

    // 仅更新数量（省略 specs / sourceNote / documentLinks / operatingConditions）-> 全部无损继承！
    const [itemUpd] = await sql`
      SELECT v2_cmd_save_item_revision(${JSON.stringify({
        projectId: isoProjectId,
        itemId: itemCreate1.res.itemId,
        expectedLockVersion: 1,
        quantityRaw: '3',
        quantityNum: '3',
        changeReason: '调整台数为 3 台',
      })}::jsonb) AS res
    `;
    assert.equal(itemUpd.res.revisionNo, 2);
    const [rev2] = await sql`
      SELECT name, quantity_num, unit, specs_json, operating_conditions, source_note
      FROM item_requirement_revisions
      WHERE id = ${itemUpd.res.revisionId}::uuid
    `;
    assert.equal(rev2.name, '渣浆泵');
    assert.equal(Number(rev2.quantity_num), 3);
    assert.equal(rev2.unit, '台');
    assert.deepEqual(rev2.specs_json, [{ name: '流量', value: '120', unit: 'm3/h' }], 'specs 必须无损继承');
    assert.equal(rev2.operating_conditions, '矿浆浓度 35%', 'operating_conditions 必须无损继承');
    assert.equal(rev2.source_note, '设计院2026-12版设备表第1行', 'source_note 必须无损继承');
    const rev2Links = await sql`
      SELECT document_id FROM document_links WHERE item_requirement_revision_id = ${itemUpd.res.revisionId}::uuid
    `;
    assert.deepEqual(
      rev2Links.map((r) => r.document_id),
      [reqDoc.res.id],
      '原修订附件必须无损继承',
    );

    // ----------------------------------------------------------
    // 4. P0-06: 非 owner 删项目完整回滚 + 双连接并发降级两位共管 owner
    // ----------------------------------------------------------
    await assert.rejects(async () => {
      await sql.begin(async (tx) => {
        await tx.unsafe('SET LOCAL ROLE authenticated_workspace_your_app_schema');
        await tx`SELECT set_config('app.user_id', ${peerEditor}, true)`;
        await tx`SELECT v2_cmd_delete_project(${isoProjectId}::uuid)`;
      });
    }, /FORBIDDEN/);
    const [stillAlive] = await sql`
      SELECT
        (SELECT count(*)::int FROM projects WHERE id = ${isoProjectId}) AS p_cnt,
        (SELECT count(*)::int FROM project_items WHERE project_id = ${isoProjectId}) AS i_cnt,
        (SELECT count(*)::int FROM documents WHERE project_id = ${isoProjectId}) AS d_cnt
    `;
    assert.equal(stillAlive.p_cnt, 1, '非 owner 删项目被拒后项目主记录必须完好');
    assert.equal(stillAlive.i_cnt, 1, '非 owner 删项目被拒后业务子表必须零丢失');
    assert.equal(stillAlive.d_cnt, 1, '非 owner 删项目被拒后文档记录必须零丢失');

    // 双连接并发降级 ownerA 与 ownerB -> 必须恰好 1 成功、1 触发 LOCK_CONFLICT 保护最后一位 owner！
    const demoteResults = await Promise.allSettled([
      poolA.begin(async (tx) => {
        await tx`UPDATE project_members SET role = 'editor' WHERE project_id = ${isoProjectId} AND user_id = ${ownerA}`;
      }),
      poolB.begin(async (tx) => {
        await tx`UPDATE project_members SET role = 'editor' WHERE project_id = ${isoProjectId} AND user_id = ${ownerB}`;
      }),
    ]);
    const okDemotes = demoteResults.filter((r) => r.status === 'fulfilled');
    const failDemotes = demoteResults.filter((r) => r.status === 'rejected');
    assert.equal(okDemotes.length, 1, '双连接并发降级两位 owner 时只允许 1 个成功');
    assert.equal(failDemotes.length, 1, '另一并发连接必须被最后负责人保护拦截');
    assert.match(String(failDemotes[0].reason?.message ?? ''), /至少保留一名负责人/);
    const ownersLeft = await sql`
      SELECT user_id FROM project_members WHERE project_id = ${isoProjectId} AND role = 'owner'
    `;
    assert.equal(ownersLeft.length, 1, '并发降级后项目必须严格剩余 1 名 owner');
    const survivingOwner = ownersLeft[0].user_id;

    // ----------------------------------------------------------
    // 5. P1-03: 发函后设备改名 P1-ORIG -> P1-RENAMED，厂家按原函编号 P1-ORIG 报价可正常通过 v2_cmd_publish_receipt
    // ----------------------------------------------------------
    const [rfq] = await sql`
      SELECT v2_cmd_create_rfq_and_invite(${JSON.stringify({
        projectId: isoProjectId,
        eventKey: 'EV-RENAME',
        title: '改号兼容性验证',
        roundNo: 1,
        supplierIds: [supplierId],
        initialItems: [{ projectItemId: itemCreate1.res.itemId }],
        notifyImmediately: true,
        ownerName: '负责人',
        idempotencyKey: 'rfq-rename-' + randomUUID(),
        payloadHash: 'rfq-rename',
      })}::jsonb) AS res
    `;
    const invId = rfq.res.invitationIds[0];
    const [invRow] = await sql`
      SELECT id, current_scope_correspondence_id AS scope_id, lock_version
      FROM rfq_invitations WHERE id = ${invId}::uuid
    `;
    const [propRow] = await sql`
      INSERT INTO supplier_proposals (project_id, invitation_id, proposal_code, title)
      VALUES (${isoProjectId}, ${invId}, 'S1', '原函编号报价方案')
      RETURNING id
    `;
    // 改名 P1-ORIG -> P1-RENAMED（发生在发函之后！）
    await sql`
      SELECT v2_cmd_save_item_revision(${JSON.stringify({
        projectId: isoProjectId,
        itemId: itemCreate1.res.itemId,
        expectedLockVersion: 2,
        itemCode: 'P1-RENAMED',
        changeReason: '设计院重编设备位号',
      })}::jsonb)
    `;
    const quoteBytes = Buffer.from('original quote pdf content for P1-ORIG', 'utf8');
    const quoteSha = createHash('sha256').update(quoteBytes).digest('hex');
    const quotePath = `procurement/${isoProjectId}/${quoteSha.slice(0, 12)}_quote.pdf`;
    if (fileStorageControl) {
      fileStorageControl.storageObjects.set(`test-bucket::${quotePath}`, quoteBytes);
    }
    const [quoteDoc] = await sql`
      SELECT v2_cmd_register_document(${JSON.stringify({
        projectId: isoProjectId,
        supplierId,
        docScope: 'project',
        fileName: '原函报价单.pdf',
        fileExt: 'pdf',
        fileSize: quoteBytes.length,
        storageType: 'dataloom',
        bucketId: 'test-bucket',
        storagePath: quotePath,
        containsPrice: true,
        contentSha256: quoteSha,
        _shaVerifiedByServer: true,
        uploadedBy: survivingOwner,
        uploadedByName: '负责人',
        uploadRequestId: 'audit-qdoc-' + randomUUID(),
      })}::jsonb) AS res
    `;
    const [inCorr] = await sql`
      SELECT v2_cmd_record_correspondence(${JSON.stringify({
        projectId: isoProjectId,
        invitationId: invId,
        requestId: invRow.scope_id,
        direction: 'inbound',
        eventType: 'inbound_files',
        channel: 'wechat',
        summary: '收到厂家按原函编号 P1-ORIG 报价单',
        documentLinks: [{ documentId: quoteDoc.res.id, purposes: ['quote'] }],
      })}::jsonb) AS res
    `;
    const origObj = {
      documentId: quoteDoc.res.id,
      sha256: quoteSha,
      currency: 'CNY',
      minorUnit: 2,
      coverTotalMinor: '900000',
      totalMinor: '900000',
      segments: [{ prefix: '报价单第1页', count: 1, zeroCount: 0 }],
      rows: [
        {
          order: 1,
          code: 'P1-ORIG',
          documentId: quoteDoc.res.id,
          location: '报价单第1页第1行',
          quantity: '3',
          unitPrice: '3000',
          amountMinor: '900000',
        },
      ],
    };
    const origHash = createHash('sha256').update(JSON.stringify(origObj)).digest('hex');
    await sql`
      INSERT INTO command_receipts (project_id, command_type, idempotency_key, payload_hash, response_json)
      VALUES (${isoProjectId}, 'quote_original', ${propRow.id + ':' + quoteSha}, ${origHash}, ${JSON.stringify({ original: origObj })}::jsonb)
    `;
    const [pubRenamed] = await sql`
      SELECT v2_cmd_publish_receipt(${JSON.stringify({
        projectId: isoProjectId,
        proposalId: propRow.id,
        actorId: survivingOwner,
        actorName: '负责人',
        expectedLockVersion: 1,
        publishMode: 'new_supplier_version',
        triggerType: 'initial_quote',
        basedOnScopeCorrespondenceId: invRow.scope_id,
        requestId: invRow.scope_id,
        primaryCorrespondenceId: inCorr.res.correspondenceId,
        currency: 'CNY',
        minorUnit: 2,
        coverTotalMinor: '900000',
        taxMode: 'tax_included',
        commercialTerms: {},
        commercialConditions: [],
        idempotencyKey: 'pub-rename-' + randomUUID(),
        payloadHash: 'pub-rename-hash',
        originalHash: origHash,
        documentLinks: [{ documentId: quoteDoc.res.id, purposes: ['quote'] }],
        lines: [
          {
            lineNo: 1,
            responseType: 'offered',
            pricingRole: 'single_item',
            supplierItemName: '渣浆泵',
            quantityRaw: '3',
            quantityNum: '3',
            unit: '台',
            unitPriceDecimal: '3000',
            supplierLineTotalMinor: '900000',
            computedLineTotalMinor: '900000',
            sourceDocumentId: quoteDoc.res.id,
            sourcePageRef: '报价单第1页第1行',
            deviationLevel: 'normal',
            itemLinks: [
              {
                projectItemId: itemCreate1.res.itemId,
                coverageRole: 'supply_primary',
                offeredQtyRaw: '3',
                offeredQtyNum: '3',
                offeredUnit: '台',
              },
            ],
          },
        ],
        receipt: {
          invitationLock: invRow.lock_version,
          documents: [{ id: quoteDoc.res.id, sha256: quoteSha, pages: 1, kind: 'quote' }],
          origins: [{ lineNo: 1, order: 1, code: 'P1-ORIG', kind: 'matched', originalMinor: '900000' }],
          fields: [],
          suggestions: [],
          issues: [
            {
              issueKey: 'missing-tech',
              kind: 'clarify',
              scopeKind: 'supplier',
              wholeOffer: true,
              quoteSection: 'technical',
              issueType: 'missing_technical_agreement',
              title: '缺技术协议',
              requirement: '需补技术协议',
              response: '未附技术协议',
              impact: '暂不可定标',
              blocking: true,
              lineNos: [],
              itemIds: [],
              question: '请补充本轮报价对应的技术协议。',
              pins: [{ documentId: quoteDoc.res.id, page: 1 }],
            },
          ],
        },
      })}::jsonb, false) AS res
    `;
    assert.ok(pubRenamed.res.versionId, '发函后设备改名时，厂家按冻结原函编号 P1-ORIG 报价必须通过核验');

    // ----------------------------------------------------------
    // 6. P1-06 + P0-05: 预演凭证隔离、审计回执不可覆写、定标真实资格预演拦截与双连接并发原子提交
    // ----------------------------------------------------------
    const prvTok = 'prv_' + randomUUID();
    const prvHash = createHash('sha256').update('{"changes":[{"action":"lock"}]}').digest('hex');
    await sql`
      SELECT v2_cmd_create_operation_preview(${JSON.stringify({
        projectId: isoProjectId,
        previewToken: prvTok,
        operationType: 'award_decide',
        actorId: survivingOwner,
        payloadHash: prvHash,
        summary: { changeCount: 1 },
        ttlSeconds: 600,
      })}::jsonb)
    `;
    // 非 owner 的看价编辑员在 authenticated RLS 下不可查看到他人 operation_preview
    await sql.begin(async (tx) => {
      await tx.unsafe('SET LOCAL ROLE authenticated_workspace_your_app_schema');
      await tx`SELECT set_config('app.user_id', ${peerEditor}, true)`;
      const leaked = await tx`
        SELECT id FROM command_receipts
        WHERE project_id = ${isoProjectId}
          AND command_type = 'operation_preview'
          AND idempotency_key = ${prvTok}
      `;
      assert.equal(leaked.length, 0, '其他看价成员绝不可读取他人预演凭证');
    });

    // 历史非预演审计回执（quote_original）严禁 UPDATE 覆盖
    await assert.rejects(
      () =>
        sql`
          UPDATE command_receipts
          SET response_json = '{"tampered":true}'::jsonb
          WHERE project_id = ${isoProjectId} AND command_type = 'quote_original'
        `,
      /不可修改或覆盖/,
    );

    // P0-05：v2_cmd_preview_verified_awards 面对缺技术协议/未核验报价必须真拦截（绝不空发 previewToken）
    const [qLine] = await sql`
      SELECT id FROM quote_lines WHERE proposal_version_id = ${pubRenamed.res.versionId}::uuid LIMIT 1
    `;
    const badAwardCmd = {
      projectId: isoProjectId,
      actorId: survivingOwner,
      idempotencyKey: 'aw-bad-' + randomUUID(),
      payloadHash: prvHash,
      changes: [
        {
          action: 'lock',
          versionId: pubRenamed.res.versionId,
          entries: [
            {
              itemId: itemCreate1.res.itemId,
              lineId: qLine.id,
              revisionId: itemUpd.res.revisionId,
              qty: '3',
            },
          ],
        },
      ],
    };
    await assert.rejects(
      () => sql`SELECT v2_cmd_preview_verified_awards(${JSON.stringify(badAwardCmd)}::jsonb)`,
      /原表未核完整|技术审查|技术协议|LOCK_CONFLICT/,
    );

    // 准备一个完全合资格的报价版本，实测双连接并发 v2_cmd_commit_award_with_preview 严格一次性消费
    await sql`
      INSERT INTO command_receipts (project_id, command_type, idempotency_key, payload_hash, response_json)
      VALUES (${isoProjectId}, 'quote_verified', ${pubRenamed.res.versionId}, 'verified-hash', '{"ok":true}'::jsonb)
    `;
    await sql`
      INSERT INTO document_links (project_id, document_id, link_purposes_json, proposal_version_id)
      VALUES (${isoProjectId}, ${quoteDoc.res.id}, '["tech_agreement"]'::jsonb, ${pubRenamed.res.versionId}::uuid)
    `;
    await sql`
      UPDATE clarifications
      SET status = 'resolved',
          review_context = COALESCE(review_context, '{}'::jsonb) || '{"decision":"satisfied"}'::jsonb
      WHERE project_id = ${isoProjectId}
    `;
    await sql`
      INSERT INTO review_records (project_id, invitation_id, proposal_version_id, review_type, verdict)
      VALUES (${isoProjectId}, ${invId}, ${pubRenamed.res.versionId}, 'technical_acceptability', 'acceptable')
    `;
    // 刷新 item revisionId 使 scope_items 匹配当前版本（scope_items 存的是发函时的 rev2）
    const [sentScopeItem] = await sql`
      SELECT item_requirement_revision_id FROM scope_items
      WHERE correspondence_id = ${invRow.scope_id} AND project_item_id = ${itemCreate1.res.itemId}
    `;
    await sql`
      UPDATE project_items SET current_revision_id = ${sentScopeItem.item_requirement_revision_id}
      WHERE id = ${itemCreate1.res.itemId}
    `;
    const goodChanges = [
      {
        action: 'lock',
        versionId: pubRenamed.res.versionId,
        entries: [
          {
            itemId: itemCreate1.res.itemId,
            lineId: qLine.id,
            revisionId: sentScopeItem.item_requirement_revision_id,
            qty: '3',
          },
        ],
      },
    ];
    const goodPreviewHash = createHash('sha256').update(JSON.stringify({ changes: goodChanges })).digest('hex');
    const raceToken = 'prv_race_' + randomUUID();
    await sql`
      SELECT v2_cmd_create_operation_preview(${JSON.stringify({
        projectId: isoProjectId,
        previewToken: raceToken,
        operationType: 'award_decide',
        actorId: survivingOwner,
        payloadHash: goodPreviewHash,
        summary: { changeCount: 1 },
        ttlSeconds: 600,
      })}::jsonb)
    `;

    // 干跑预演先通过且零写入 purchase_awards
    const [dryAward] = await sql`
      SELECT v2_cmd_preview_verified_awards(${JSON.stringify({
        projectId: isoProjectId,
        actorId: survivingOwner,
        idempotencyKey: 'preview-dry-' + randomUUID(),
        payloadHash: goodPreviewHash,
        changes: goodChanges,
      })}::jsonb) AS res
    `;
    assert.equal(dryAward.res.validated, true);
    const awardsBefore = await sql`SELECT id FROM purchase_awards WHERE project_id = ${isoProjectId}`;
    assert.equal(awardsBefore.length, 0, '干跑预演必须完整回滚，零落库');

    // 双连接在真实 authenticated_workspace_your_app_schema RLS 身份下并发消费同一 raceToken（异幂等键）-> 严格 1 成功 1 拒绝！
    const key1 = 'race-commit-1-' + randomUUID();
    const key2 = 'race-commit-2-' + randomUUID();
    const runCommitAsAuth = (pool, actorId, commitKey) =>
      pool.begin(async (tx) => {
        await tx.unsafe('SET LOCAL ROLE authenticated_workspace_your_app_schema');
        await tx`SELECT set_config('app.user_id', ${actorId}, true)`;
        const [row] = await tx`
          SELECT v2_cmd_commit_award_with_preview(
            ${JSON.stringify({
              projectId: isoProjectId,
              previewToken: raceToken,
              operationType: 'award_decide',
              actorId,
              payloadHash: goodPreviewHash,
              commitIdempotencyKey: commitKey,
            })}::jsonb,
            ${JSON.stringify({
              projectId: isoProjectId,
              actorId,
              idempotencyKey: commitKey,
              payloadHash: goodPreviewHash,
              changes: goodChanges,
            })}::jsonb
          ) AS res
        `;
        return row;
      });
    const raceOutcome = await Promise.allSettled([
      runCommitAsAuth(poolA, survivingOwner, key1),
      runCommitAsAuth(poolB, survivingOwner, key2),
    ]);
    const raceOk = raceOutcome.filter((r) => r.status === 'fulfilled');
    const raceFail = raceOutcome.filter((r) => r.status === 'rejected');
    assert.equal(raceOk.length, 1, 'authenticated RLS 下双连接并发消费同一 previewToken（异幂等键）只能有 1 个成功');
    assert.equal(raceFail.length, 1, 'authenticated RLS 下并发竞争失败方必须被一次性消费约束拒绝');
    assert.match(String(raceFail[0].reason?.message ?? ''), /已被其他提交使用/);

    // P0-A1: 真实 authenticated RLS 下拿胜出的 commitKey 重放（模拟断线重试）-> 必须不被 UPDATE RLS 隐藏，返回 alreadyCommitted=true！
    const winnerKey = raceOutcome[0].status === 'fulfilled' ? key1 : key2;
    const replayedRace = await runCommitAsAuth(poolA, survivingOwner, winnerKey);
    assert.equal(
      replayedRace.res.alreadyCommitted,
      true,
      'P0-A1: authenticated RLS 下断线同键重放必须安全返回原已提交结果（不被 UPDATE RLS 过滤）',
    );
    // 同样验证 v2_cmd_verify_operation_preview 在 authenticated RLS 下对已消费凭证返回 already_committed
    await sql.begin(async (tx) => {
      await tx.unsafe('SET LOCAL ROLE authenticated_workspace_your_app_schema');
      await tx`SELECT set_config('app.user_id', ${survivingOwner}, true)`;
      const [verRow] = await tx`
        SELECT v2_cmd_verify_operation_preview(${JSON.stringify({
          projectId: isoProjectId,
          previewToken: raceToken,
          operationType: 'award_decide',
          actorId: survivingOwner,
          payloadHash: goodPreviewHash,
          commitIdempotencyKey: winnerKey,
        })}::jsonb) AS res
      `;
      assert.equal(verRow.res.status, 'already_committed');
    });

    // 已消费预演凭证与未消费预演核心字段严禁篡改
    await assert.rejects(
      () =>
        sql`
          UPDATE command_receipts
          SET response_json = response_json || '{"tampered":true}'::jsonb
          WHERE project_id = ${isoProjectId}
            AND command_type = 'operation_preview'
            AND idempotency_key = ${raceToken}
        `,
      /不可再次修改/,
    );
    await assert.rejects(
      () =>
        sql`
          UPDATE command_receipts
          SET response_json = jsonb_set(response_json, '{expiresAt}', '"2099-01-01T00:00:00Z"'::jsonb)
          WHERE project_id = ${isoProjectId}
            AND command_type = 'operation_preview'
            AND idempotency_key = ${prvTok}
        `,
      /不可篡改/,
    );

    // ----------------------------------------------------------
    // 7. P0-A1(报价) + P0-A2(原表登记幂等): 真实 authenticated RLS 下报价提交同键重放/异键拒绝 + 原表重复登记不撞不可变触发器
    // ----------------------------------------------------------
    const [authRound] = await sql`
      SELECT v2_cmd_create_rfq_and_invite(${JSON.stringify({
        projectId: isoProjectId,
        eventKey: 'EVT-AUTH-Q-' + Date.now(),
        title: 'authenticated报价重放轮',
        roundNo: 1,
        initialItems: [{ projectItemId: itemCreate1.res.itemId }],
        supplierIds: [supplierId],
        ownerName: '审计负责人',
        notifyImmediately: true,
        idempotencyKey: 'rfq-auth-q-' + randomUUID(),
        payloadHash: 'rfq-auth-q',
      })}::jsonb) AS res
    `;
    const authInvId = authRound.res.invitationIds[0];
    const [authInvRow] = await sql`
      SELECT lock_version, current_scope_correspondence_id AS scope_id FROM rfq_invitations WHERE id = ${authInvId}::uuid
    `;
    const authInCorr = await call(
      survivingOwner,
      `sourcing/projects/${isoProjectId}/invitations/${authInvId}/correspondence`,
      201,
      'POST',
      {
        direction: 'inbound',
        eventType: 'inbound_files',
        requestId: authInvRow.scope_id,
        summary: 'authenticated 重放来件',
        documentLinks: [{ documentId: quoteDoc.res.id, purposes: ['quote', 'tech_agreement'] }],
      },
    );
    const [propRow2] = await sql`
      INSERT INTO supplier_proposals (project_id, invitation_id, proposal_code, title)
      VALUES (${isoProjectId}, ${authInvId}, 'P2-AUTH', 'authenticated重放方案')
      RETURNING id
    `;
    const quoteOrigPayload = {
      documentId: quoteDoc.res.id,
      sha256: quoteSha,
      currency: 'CNY',
      minorUnit: 2,
      coverTotalMinor: '900000',
      totalMinor: '900000',
      segments: [{ prefix: '报价单第1页', count: 1, zeroCount: 0 }],
      rows: [
        {
          order: 1,
          documentId: quoteDoc.res.id,
          location: '报价单第1页第1行',
          code: 'P1-RENAMED',
          quantity: '3',
          unitPrice: '3000',
          amountMinor: '900000',
        },
      ],
    };
    // 并发双请求同时调用 registerOriginal -> 两条均成功且绝不触发不可变触发器报错，库中只存 1 条 quote_original 回执！
    const [regA, regB] = await Promise.all([
      call(
        survivingOwner,
        `responses/projects/${isoProjectId}/proposals/${propRow2.id}/original`,
        201,
        'POST',
        quoteOrigPayload,
      ),
      call(
        survivingOwner,
        `responses/projects/${isoProjectId}/proposals/${propRow2.id}/original`,
        201,
        'POST',
        quoteOrigPayload,
      ),
    ]);
    assert.equal(regA.registered, true);
    assert.equal(regB.registered, true);
    const regThird = await call(
      survivingOwner,
      `responses/projects/${isoProjectId}/proposals/${propRow2.id}/original`,
      201,
      'POST',
      quoteOrigPayload,
    );
    assert.equal(regThird.registered, true);
    assert.equal(regThird.replayed, true, 'P0-A2: 原表登记重复提交必须走只读重放，不触发不可变触发器');
    const origRowsCount = await sql`
      SELECT count(*)::int AS n FROM command_receipts
      WHERE project_id = ${isoProjectId}
        AND command_type = 'quote_original'
        AND idempotency_key = ${propRow2.id + ':' + quoteSha}
    `;
    assert.equal(origRowsCount[0].n, 1, 'P0-A2: 并发原表登记仅落库 1 条不可变底稿');
    // 篡改原表行量价（保持算术合法但与已登记底稿哈希不同）再次登记同一原件 -> 409 Conflict
    await call(
      survivingOwner,
      `responses/projects/${isoProjectId}/proposals/${propRow2.id}/original`,
      409,
      'POST',
      {
        ...quoteOrigPayload,
        totalMinor: '1200000',
        coverTotalMinor: '1200000',
        rows: [{ ...quoteOrigPayload.rows[0], quantity: '4', unitPrice: '3000', amountMinor: '1200000' }],
      },
    );

    // P0-A1(报价提交): 在真实 authenticated_workspace_your_app_schema RLS 身份下通过 v2_cmd_commit_quote_with_preview 首次提交 -> 同键断线重放 -> 异键拒绝！
    const [regOrigRec] = await sql`
      SELECT payload_hash FROM command_receipts
      WHERE project_id = ${isoProjectId}
        AND command_type = 'quote_original'
        AND idempotency_key = ${propRow2.id + ':' + quoteSha}
    `;
    assert.ok(regOrigRec?.payload_hash);
    const qPrvTok = 'prv_quote_auth_' + randomUUID();
    const qPrvHash = createHash('sha256').update('quote-auth-commit-payload').digest('hex');
    const qCommitKey = 'q-commit-' + randomUUID();
    const quotePublishPayload = {
      projectId: isoProjectId,
      proposalId: propRow2.id,
      actorId: survivingOwner,
      actorName: '负责人',
      expectedLockVersion: 1,
      publishMode: 'new_supplier_version',
      triggerType: 'initial_quote',
      basedOnScopeCorrespondenceId: authInvRow.scope_id,
      requestId: authInvRow.scope_id,
      primaryCorrespondenceId: authInCorr.id,
      currency: 'CNY',
      minorUnit: 2,
      coverTotalMinor: '900000',
      taxMode: 'tax_included',
      commercialTerms: {},
      commercialConditions: [],
      idempotencyKey: qCommitKey,
      payloadHash: qPrvHash,
      originalHash: regOrigRec.payload_hash,
      documentLinks: [{ documentId: quoteDoc.res.id, purposes: ['quote', 'tech_agreement'] }],
      receipt: {
        invitationLock: authInvRow.lock_version,
        documents: [{ id: quoteDoc.res.id, sha256: quoteSha, pages: 1, kind: 'combined' }],
        origins: [{ lineNo: 1, order: 1, code: 'P1-RENAMED', kind: 'matched', originalMinor: '900000' }],
        fields: [
          {
            id: 'f-auth-1',
            lineNo: 1,
            group: 'params',
            label: '流量',
            value: '100 m3/h',
            pins: [{ documentId: quoteDoc.res.id, page: 1 }],
          },
        ],
        suggestions: [],
        issues: [],
      },
      lines: [
        {
          lineNo: 1,
          responseType: 'offered',
          pricingRole: 'single_item',
          supplierItemName: '渣浆泵',
          quantityRaw: '3',
          quantityNum: '3',
          unit: '台',
          unitPriceDecimal: '3000',
          supplierLineTotalMinor: '900000',
          computedLineTotalMinor: '900000',
          sourceDocumentId: quoteDoc.res.id,
          sourcePageRef: '报价单第1页第1行',
          deviationLevel: 'normal',
          itemLinks: [
            {
              projectItemId: itemCreate1.res.itemId,
              coverageRole: 'supply_primary',
              offeredQtyRaw: '3',
              offeredQtyNum: '3',
              offeredUnit: '台',
            },
          ],
        },
      ],
    };
    const quoteProofPayload = {
      actorId: survivingOwner,
      originalKey: propRow2.id + ':' + quoteSha,
      manualCheck: { rowCount: 1, totalMinor: '900000' },
    };
    await sql.begin(async (tx) => {
      await tx.unsafe('SET LOCAL ROLE authenticated_workspace_your_app_schema');
      await tx`SELECT set_config('app.user_id', ${survivingOwner}, true)`;
      await tx`
        SELECT v2_cmd_create_operation_preview(${JSON.stringify({
          projectId: isoProjectId,
          previewToken: qPrvTok,
          operationType: 'quote_publish_verified',
          actorId: survivingOwner,
          payloadHash: qPrvHash,
          summary: { lineCount: 1 },
          ttlSeconds: 600,
        })}::jsonb)
      `;
    });
    const runQuoteCommitAsAuth = (pool, commitKey) =>
      pool.begin(async (tx) => {
        await tx.unsafe('SET LOCAL ROLE authenticated_workspace_your_app_schema');
        await tx`SELECT set_config('app.user_id', ${survivingOwner}, true)`;
        const [r] = await tx`
          SELECT v2_cmd_commit_quote_with_preview(
            ${JSON.stringify({
              projectId: isoProjectId,
              previewToken: qPrvTok,
              operationType: 'quote_publish_verified',
              actorId: survivingOwner,
              payloadHash: qPrvHash,
              commitIdempotencyKey: commitKey,
            })}::jsonb,
            ${JSON.stringify({ ...quotePublishPayload, idempotencyKey: commitKey })}::jsonb,
            ${JSON.stringify(quoteProofPayload)}::jsonb
          ) AS res
        `;
        return r;
      });
    // 1) 双连接（poolA + poolB）在真实 authenticated RLS 下拿同一 qPrvTok + 异幂等键并发竞争 -> 严格 1 成功 1 拒绝！
    const qCommitKeyOther = 'q-commit-other-' + randomUUID();
    const qRaceOutcome = await Promise.allSettled([
      runQuoteCommitAsAuth(poolA, qCommitKey),
      runQuoteCommitAsAuth(poolB, qCommitKeyOther),
    ]);
    const qRaceOk = qRaceOutcome.filter((r) => r.status === 'fulfilled');
    const qRaceFail = qRaceOutcome.filter((r) => r.status === 'rejected');
    assert.equal(qRaceOk.length, 1, 'P0-A1: authenticated RLS 下报价双连接异键竞争只能有 1 个成功');
    assert.equal(qRaceFail.length, 1, 'P0-A1: authenticated RLS 下报价双连接竞争失败方必须被拒绝');
    assert.match(String(qRaceFail[0].reason?.message ?? ''), /已被其他提交使用/);
    const qWinKey = qRaceOutcome[0].status === 'fulfilled' ? qCommitKey : qCommitKeyOther;
    const qWinVerId = qRaceOk[0].value.res.result?.versionId;
    assert.ok(qWinVerId);
    // 2) 同 previewToken + 同胜出 commitKey 双连接并发断线重放（authenticated RLS 下！）-> 均返回 alreadyCommitted=true + 原 versionId
    const [qReplayA, qReplayB] = await Promise.all([
      runQuoteCommitAsAuth(poolA, qWinKey),
      runQuoteCommitAsAuth(poolB, qWinKey),
    ]);
    assert.equal(qReplayA.res.alreadyCommitted, true, 'P0-A1: authenticated RLS 下报价同键重放必须返回原结果');
    assert.equal(qReplayB.res.alreadyCommitted, true);
    assert.equal(qReplayA.res.result?.versionId, qWinVerId);
    assert.equal(qReplayB.res.result?.versionId, qWinVerId);

    // 3) 未消费凭证的首次同键双连接并发提交（authenticated RLS 下！）-> 严格 1 次首次提交 + 1 次幂等重放，同返唯一 versionId
    const qPrvTokFirst = 'prv_quote_first_' + randomUUID();
    const qCommitKeyFirst = 'q-commit-first-' + randomUUID();
    const qPrvHashFirst = createHash('sha256').update('quote-auth-first-same-key-' + qCommitKeyFirst).digest('hex');
    const [propLockRow] = await sql`
      SELECT p.lock_version AS prop_lock, i.lock_version AS inv_lock
      FROM supplier_proposals p
      JOIN rfq_invitations i ON i.id = p.invitation_id
      WHERE p.id = ${propRow2.id}::uuid
    `;
    assert.ok(propLockRow?.prop_lock && propLockRow?.inv_lock, '应能查询到最新方案与询价版本锁');
    const quotePublishFirstPayload = {
      ...quotePublishPayload,
      expectedLockVersion: Number(propLockRow.prop_lock),
      publishMode: 'internal_revision',
      baseVersionId: qWinVerId,
      recordChangeReason: 'entry_correction',
      recordChangeNote: 'R4未消费凭证首次同键双连接并发测试',
      triggerType: 'initial_quote',
      payloadHash: qPrvHashFirst,
      receipt: {
        ...quotePublishPayload.receipt,
        invitationLock: Number(propLockRow.inv_lock),
      },
    };
    await sql.begin(async (tx) => {
      await tx.unsafe('SET LOCAL ROLE authenticated_workspace_your_app_schema');
      await tx`SELECT set_config('app.user_id', ${survivingOwner}, true)`;
      await tx`
        SELECT v2_cmd_create_operation_preview(${JSON.stringify({
          projectId: isoProjectId,
          previewToken: qPrvTokFirst,
          operationType: 'quote_publish_verified',
          actorId: survivingOwner,
          payloadHash: qPrvHashFirst,
          summary: { lineCount: 1 },
          ttlSeconds: 600,
        })}::jsonb)
      `;
    });
    const runFirstSameKeyAsAuth = (pool) =>
      pool.begin(async (tx) => {
        await tx.unsafe('SET LOCAL ROLE authenticated_workspace_your_app_schema');
        await tx`SELECT set_config('app.user_id', ${survivingOwner}, true)`;
        const [r] = await tx`
          SELECT v2_cmd_commit_quote_with_preview(
            ${JSON.stringify({
              projectId: isoProjectId,
              previewToken: qPrvTokFirst,
              operationType: 'quote_publish_verified',
              actorId: survivingOwner,
              payloadHash: qPrvHashFirst,
              commitIdempotencyKey: qCommitKeyFirst,
            })}::jsonb,
            ${JSON.stringify({ ...quotePublishFirstPayload, idempotencyKey: qCommitKeyFirst })}::jsonb,
            ${JSON.stringify(quoteProofPayload)}::jsonb
          ) AS res
        `;
        return r;
      });
    const [qFirstA, qFirstB] = await Promise.all([
      runFirstSameKeyAsAuth(poolA),
      runFirstSameKeyAsAuth(poolB),
    ]);
    const firstCommittedFlags = [Boolean(qFirstA.res.alreadyCommitted), Boolean(qFirstB.res.alreadyCommitted)].sort();
    assert.deepEqual(
      firstCommittedFlags,
      [false, true],
      'P0-A1: 未消费凭证同键双连接首次并发提交必须严格 1 次首次落库 + 1 次幂等重放',
    );
    assert.ok(qFirstA.res.result?.versionId);
    assert.equal(qFirstA.res.result?.versionId, qFirstB.res.result?.versionId);

    // ----------------------------------------------------------
    // 8. P0-C: 无看价编辑员（can_view_price=false）在 authenticated RLS 下无损修订含价附件设备
    // ----------------------------------------------------------
    const noPriceEditor = 'audit-np-ed-' + randomUUID();
    await sql`
      INSERT INTO project_members (project_id, user_id, role, can_view_price)
      VALUES (${isoProjectId}, ${noPriceEditor}, 'editor', false)
    `;
    // 先由 owner 建一条挂有含价原件附件 + quantityRaw='2 台，1 用 1 备' 的设备
    const [pricedItemCreate] = await sql`
      SELECT v2_cmd_save_item_revision(${JSON.stringify({
        projectId: isoProjectId,
        itemCode: 'P0C-NP-01',
        itemKind: 'demand',
        name: '压滤机',
        quantityRaw: '2 台，1 用 1 备',
        quantityNum: '2',
        unit: '台',
        specs: [{ key: '过滤面积', value: '120', unit: 'm2' }],
        documentLinks: [{ documentId: quoteDoc.res.id, purposes: ['requirement_spec'] }],
      })}::jsonb) AS res
    `;
    // 无看价编辑员在真实 authenticated RLS 下仅改 modelSpec（不传 quantityRaw、不传 documentLinks）-> 必须成功且保留原含价附件和 quantityRaw！
    let npRevId;
    await sql.begin(async (tx) => {
      await tx.unsafe('SET LOCAL ROLE authenticated_workspace_your_app_schema');
      await tx`SELECT set_config('app.user_id', ${noPriceEditor}, true)`;
      const [npUpd] = await tx`
        SELECT v2_cmd_save_item_revision(${JSON.stringify({
          projectId: isoProjectId,
          itemId: pricedItemCreate.res.itemId,
          expectedLockVersion: 1,
          modelSpec: 'XMY120/1250',
          quantityNum: '2',
        })}::jsonb) AS res
      `;
      npRevId = npUpd.res.revisionId;
    });
    const [npRevRow] = await sql`
      SELECT quantity_raw, model_spec, specs_json FROM item_requirement_revisions WHERE id = ${npRevId}::uuid
    `;
    assert.equal(npRevRow.quantity_raw, '2 台，1 用 1 备', 'P0-C: 仅传 quantityNum 不得覆盖清空 quantityRaw');
    assert.equal(npRevRow.model_spec, 'XMY120/1250');
    assert.deepEqual(npRevRow.specs_json, [{ key: '过滤面积', value: '120', unit: 'm2' }]);
    const npInheritedLinks = await sql`
      SELECT document_id FROM document_links WHERE item_requirement_revision_id = ${npRevId}::uuid
    `;
    assert.equal(npInheritedLinks.length, 1, 'P0-C: 无看价编辑员无损修订后必须完整保留原有含价附件');
    assert.equal(npInheritedLinks[0].document_id, quoteDoc.res.id);

    // P0-C(网页批量 items/sheet): 无看价编辑员在真实 authenticated RLS 下通过 v2_cmd_requirement_sheet 修改含价附件设备数量 -> 必须成功且保留含价附件、且仍不可读价！
    await sql.begin(async (tx) => {
      await tx.unsafe('SET LOCAL ROLE authenticated_workspace_your_app_schema');
      await tx`SELECT set_config('app.user_id', ${noPriceEditor}, true)`;
      const [sheetRes] = await tx`
        SELECT v2_cmd_requirement_sheet(${JSON.stringify({
          projectId: isoProjectId,
          idempotencyKey: 'sheet-np-' + randomUUID(),
          payloadHash: 'sheet-np-hash',
          rows: [
            {
              itemId: pricedItemCreate.res.itemId,
              expectedLockVersion: 2,
              itemCode: 'P0C-NP-01',
              itemKind: 'demand',
              name: '压滤机',
              modelSpec: 'XMY120/1250',
              quantityRaw: '3 台，2 用 1 备',
              quantityNum: '3',
              unit: '台',
              specs: [{ key: '过滤面积', value: '120', unit: 'm2' }],
              tags: [],
              sortOrder: 0,
              status: 'active',
            },
          ],
        })}::jsonb) AS res
      `;
      assert.equal(sheetRes.res.saved.length, 1, 'P0-C: 网页批量 v2_cmd_requirement_sheet 对无看价编辑员修订含价附件设备必须成功');
      // 无看价编辑员在 RLS 下仍不可读取该含价原件
      const leakedDocs = await tx`
        SELECT id FROM documents WHERE project_id = ${isoProjectId} AND id = ${quoteDoc.res.id}::uuid
      `;
      assert.equal(leakedDocs.length, 0, 'P0-C: 继承含价附件绝不向无看价编辑员泄露原件可读权');
    });
    const [afterSheetItem] = await sql`
      SELECT current_revision_id FROM project_items WHERE id = ${pricedItemCreate.res.itemId}::uuid
    `;
    const sheetInheritedLinks = await sql`
      SELECT document_id FROM document_links WHERE item_requirement_revision_id = ${afterSheetItem.current_revision_id}::uuid
    `;
    assert.equal(sheetInheritedLinks.length, 1, 'P0-C: 网页批量保存后新修订必须保留原有含价附件');
    assert.equal(sheetInheritedLinks[0].document_id, quoteDoc.res.id);
    // 同理验证 HTTP POST requirements/projects/:pid/items/sheet 对无看价编辑员返回 201 且继续保留含价附件
    const httpSheet = await call(
      noPriceEditor,
      `requirements/projects/${isoProjectId}/items/sheet`,
      201,
      'POST',
      {
        idempotencyKey: 'http-sheet-np-' + randomUUID(),
        rows: [
          {
            itemId: pricedItemCreate.res.itemId,
            expectedLockVersion: 3,
            itemCode: 'P0C-NP-01',
            itemKind: 'demand',
            name: '压滤机',
            modelSpec: 'XMY120/1250',
            quantityRaw: '4 台，3 用 1 备',
            quantityNum: '4',
            unit: '台',
            specs: [{ key: '过滤面积', value: '120', unit: 'm2' }],
          },
        ],
      },
    );
    assert.equal(httpSheet.saved.length, 1);
    const [afterHttpSheetItem] = await sql`
      SELECT current_revision_id FROM project_items WHERE id = ${pricedItemCreate.res.itemId}::uuid
    `;
    const httpSheetLinks = await sql`
      SELECT document_id FROM document_links WHERE item_requirement_revision_id = ${afterHttpSheetItem.current_revision_id}::uuid
    `;
    assert.equal(httpSheetLinks.length, 1);
    assert.equal(httpSheetLinks[0].document_id, quoteDoc.res.id);
    // 反向验证：v2_internal_copy_item_revision_doc_links 禁止跨版本（非紧邻 rev1 -> rev4）或重复复制附件
    await assert.rejects(
      () =>
        sql`SELECT v2_internal_copy_item_revision_doc_links(${isoProjectId}::uuid, ${pricedItemCreate.res.revisionId}::uuid, ${afterHttpSheetItem.current_revision_id}::uuid)`,
      /紧邻上一修订|禁止重复继承/,
    );

    // ----------------------------------------------------------
    // 9. P0-D: 多工位合报（groupCodes）发布绑定稳定 UUID -> 改号 + 旧号复用新设备 -> 比价仍命中原设备且不串新设备
    // ----------------------------------------------------------
    const [bItem1] = await sql`
      SELECT v2_cmd_save_item_revision(${JSON.stringify({
        projectId: isoProjectId,
        itemCode: 'BND-A1',
        itemKind: 'demand',
        name: '合报主泵A1',
        quantityRaw: '1 台',
        quantityNum: '1',
        unit: '台',
      })}::jsonb) AS res
    `;
    const [bItem2] = await sql`
      SELECT v2_cmd_save_item_revision(${JSON.stringify({
        projectId: isoProjectId,
        itemCode: 'BND-A2',
        itemKind: 'demand',
        name: '合报副泵A2',
        quantityRaw: '1 台',
        quantityNum: '1',
        unit: '台',
      })}::jsonb) AS res
    `;
    const [bndRound] = await sql`
      SELECT v2_cmd_create_rfq_and_invite(${JSON.stringify({
        projectId: isoProjectId,
        eventKey: 'EVT-BND-' + Date.now(),
        title: '合报改号验证轮',
        roundNo: 1,
        initialItems: [
          { projectItemId: bItem1.res.itemId },
          { projectItemId: bItem2.res.itemId },
        ],
        supplierIds: [supplierId],
        ownerName: '审计负责人',
        notifyImmediately: true,
        idempotencyKey: 'rfq-bnd-' + randomUUID(),
        payloadHash: 'rfq-bnd',
      })}::jsonb) AS res
    `;
    const bndInvId = bndRound.res.invitationIds[0];
    const [bndInv] = await sql`
      SELECT current_scope_correspondence_id AS scope_id FROM rfq_invitations WHERE id = ${bndInvId}::uuid
    `;
    const bndInCorr = await call(
      survivingOwner,
      `sourcing/projects/${isoProjectId}/invitations/${bndInvId}/correspondence`,
      201,
      'POST',
      {
        direction: 'inbound',
        eventType: 'inbound_files',
        requestId: bndInv.scope_id,
        summary: '合报报价单',
        documentLinks: [{ documentId: quoteDoc.res.id, purposes: ['quote', 'tech_agreement'] }],
      },
    );
    const [bndProp] = await sql`
      INSERT INTO supplier_proposals (project_id, invitation_id, proposal_code, title)
      VALUES (${isoProjectId}, ${bndInvId}, 'BND-P1', '合报验证方案')
      RETURNING id
    `;
    // 走服务端唯一真源 compileSimpleVerifiedQuote -> HTTP registerOriginal -> HTTP publishVersion(with receipt) 发布多工位合报！
    const bndWsBefore = await call(
      survivingOwner,
      `sourcing/projects/${isoProjectId}/invitations/${bndInvId}/workspace`,
      200,
    );
    const { compileSimpleVerifiedQuote } = loadQuoteCompiler();
    const bndOrig = {
      documentId: quoteDoc.res.id,
      sha256: quoteSha,
      currency: 'CNY',
      minorUnit: 2,
      coverTotalMinor: '5000000',
      totalMinor: '5000000',
      segments: [{ prefix: '合报第1页', count: 1, zeroCount: 0 }],
      rows: [
        {
          order: 1,
          code: 'BND-A1/BND-A2',
          documentId: quoteDoc.res.id,
          location: '合报第1页第1行',
          quantity: '2',
          unitPrice: '25000',
          amountMinor: '5000000',
          mathRole: 'add',
        },
      ],
    };
    const bndCompiled = compileSimpleVerifiedQuote(
      {
        primaryCorrespondenceId: bndInCorr.id,
        header: {
          quoteDate: '2026-12-26',
          taxMode: 'tax_included',
          taxRate: '0.13',
          currency: 'CNY',
          minorUnit: 2,
          coverTotalMinor: '5000000',
        },
        documents: [{ documentId: quoteDoc.res.id, kind: 'combined', purposes: ['quote', 'tech_agreement'] }],
        original: bndOrig,
        lines: [
          {
            lineNo: 1,
            fromOrder: 1,
            supplierItemName: 'A1/A2 合报泵组',
            quantityRaw: '2 台',
            quantityNum: '2',
            unit: '台',
            unitPriceDecimal: '25000',
            supplierLineTotalMinor: '5000000',
            binding: {
              kind: 'group',
              groupCodes: ['BND-A1', 'BND-A2'],
              pricing: 'bundle_total',
              note: '两工位整套合报',
              keepGroupedReason: '两工位整套共用泵组不可拆单',
            },
          },
        ],
        fields: [
          {
            id: 'f-bnd-1',
            lineNo: 1,
            group: 'params',
            label: '泵组参数',
            value: 'Q=100 m3/h',
            pins: [{ documentId: quoteDoc.res.id, page: 1 }],
          },
        ],
        issues: [],
      },
      {
        projectId: isoProjectId,
        proposalId: bndProp.id,
        proposalCode: 'BND-P1',
        proposalLockVersion: 1,
        latestVersionId: null,
        supplierName: '合报测试厂',
        roundNo: 1,
        invitationId: bndInvId,
        invitationLockVersion: bndWsBefore.agreement.lockVersion,
        basedOnScopeCorrespondenceId: bndInv.scope_id,
        correspondence: { id: bndInCorr.id, eventType: 'inbound_files', requestId: bndInv.scope_id },
        scopeItems: (bndWsBefore.scopeSnapshot?.items ?? []).map((it) => ({
          projectItemId: it.projectItemId,
          frozenCode: it.itemCode,
          currentCode: it.itemCode,
          itemKind: it.itemKind ?? 'demand',
          itemRole: it.itemRole ?? 'main',
          status: 'active',
          sentRevisionId: it.itemRequirementRevisionId,
          currentRevisionId: it.itemRequirementRevisionId,
          inquiryQuantity: it.snapshotQuantityRaw ?? null,
          snapshotQuantityNum: it.snapshotQuantityNum ?? null,
          snapshotUnit: it.snapshotUnit ?? null,
        })),
        documentsById: new Map([
          [quoteDoc.res.id, { id: quoteDoc.res.id, fileName: '合报报价单.pdf', contentSha256: quoteSha, pages: 1 }],
        ]),
        previousOriginal: null,
        humanClosedIssuesByKey: new Map(),
      },
    );
    assert.deepEqual(bndCompiled.dto.receipt.origins[0].groupItemIds, [bItem1.res.itemId, bItem2.res.itemId]);

    await call(
      survivingOwner,
      `responses/projects/${isoProjectId}/proposals/${bndProp.id}/original`,
      201,
      'POST',
      bndCompiled.dto.original,
    );
    const bndPrev = await call(
      survivingOwner,
      `responses/projects/${isoProjectId}/proposals/${bndProp.id}/publish`,
      201,
      'POST',
      { ...bndCompiled.dto, previewReceipt: true },
    );
    assert.ok(bndPrev.previewToken, 'HTTP preview must return previewToken before commit');
    const bndPub = await call(
      survivingOwner,
      `responses/projects/${isoProjectId}/proposals/${bndProp.id}/publish`,
      201,
      'POST',
      { ...bndCompiled.dto, previewReceipt: false, previewToken: bndPrev.previewToken },
    );
    assert.ok(bndPub.versionId);

    // 真实 PG 回读：确认 groupCodes 与 groupItemIds 均已持久化落库且改号前比价命中
    const bndWsAfter = await call(
      survivingOwner,
      `sourcing/projects/${isoProjectId}/invitations/${bndInvId}/workspace`,
      200,
    );
    const persistedLine = bndWsAfter.proposals
      .flatMap((p) => p.versions)
      .find((v) => v.id === bndPub.versionId)?.lines?.[0];
    assert.ok(persistedLine, 'P0-D: 专业合报版本与明细行必须成功落库');
    assert.deepEqual(persistedLine.groupCodes, ['BND-A1', 'BND-A2']);
    assert.deepEqual(persistedLine.groupItemIds, [bItem1.res.itemId, bItem2.res.itemId]);

    // 改号 BND-A1 -> BND-P1，并新建另一台设备复用旧号 BND-A1！
    await sql`
      SELECT v2_cmd_save_item_revision(${JSON.stringify({
        projectId: isoProjectId,
        itemId: bItem1.res.itemId,
        expectedLockVersion: 1,
        itemCode: 'BND-P1',
      })}::jsonb)
    `;
    const [reusedItem] = await sql`
      SELECT v2_cmd_save_item_revision(${JSON.stringify({
        projectId: isoProjectId,
        itemCode: 'BND-A1',
        itemKind: 'demand',
        name: '新建复用旧号设备',
        quantityRaw: '1 台',
        quantityNum: '1',
        unit: '台',
      })}::jsonb) AS res
    `;
    // 反向拦截：尝试提交把同一设备的旧号 BND-A1 与现号 BND-P1 混作“两工位合报” -> 400 拒绝！
    const [bndPropDup] = await sql`
      INSERT INTO supplier_proposals (project_id, invitation_id, proposal_code, title)
      VALUES (${isoProjectId}, ${bndInvId}, 'BND-DUP', '重复UUID反例')
      RETURNING id
    `;
    await call(
      survivingOwner,
      `responses/projects/${isoProjectId}/proposals/${bndPropDup.id}/publish`,
      400,
      'POST',
      {
        expectedLockVersion: 1,
        publishMode: 'new_supplier_version',
        triggerType: 'initial_quote',
        basedOnScopeCorrespondenceId: bndInv.scope_id,
        requestId: bndInv.scope_id,
        primaryCorrespondenceId: bndInCorr.id,
        currency: 'CNY',
        minorUnit: 2,
        coverTotalMinor: '5000000',
        idempotencyKey: 'pub-bnd-dup-' + randomUUID(),
        manualCheck: { rowCount: 1, totalMinor: '5000000' },
        documentLinks: [{ documentId: quoteDoc.res.id, purposes: ['quote', 'tech_agreement'] }],
        lines: [
          {
            id: 'ln-bnd-dup',
            lineNo: 1,
            responseType: 'offered',
            pricingRole: 'single_item',
            supplierItemName: '同设备重复映射合报',
            quantityRaw: '1 套',
            quantityNum: '1',
            unit: '套',
            supplierLineTotalMinor: '5000000',
            groupCodes: ['BND-A1', 'BND-P1'],
            itemLinks: [],
          },
        ],
      },
    );

    // R4 P0-D 反例一真实 HTTP 拦截：普通单机行私带孤立 groupItemIds -> 400 拒绝！
    await call(
      survivingOwner,
      `responses/projects/${isoProjectId}/proposals/${bndPropDup.id}/publish`,
      400,
      'POST',
      {
        expectedLockVersion: 1,
        publishMode: 'new_supplier_version',
        triggerType: 'initial_quote',
        basedOnScopeCorrespondenceId: bndInv.scope_id,
        requestId: bndInv.scope_id,
        primaryCorrespondenceId: bndInCorr.id,
        currency: 'CNY',
        minorUnit: 2,
        coverTotalMinor: '5000000',
        idempotencyKey: 'pub-bnd-orphan-gids-' + randomUUID(),
        manualCheck: { rowCount: 1, totalMinor: '5000000' },
        documentLinks: [{ documentId: quoteDoc.res.id, purposes: ['quote', 'tech_agreement'] }],
        lines: [
          {
            id: 'ln-bnd-orphan',
            lineNo: 1,
            responseType: 'offered',
            pricingRole: 'single_item',
            supplierItemName: '普通单机私带孤立合报UUID',
            quantityRaw: '1 台',
            quantityNum: '1',
            unit: '台',
            supplierLineTotalMinor: '5000000',
            groupItemIds: [bItem2.res.itemId, reusedItem.res.itemId],
            itemLinks: [{ projectItemId: bItem1.res.itemId, coverageRole: 'supply_primary' }],
          },
        ],
      },
    );

    // 调真实 HTTP 比价接口验证：改号后的 BND-P1 仍精确命中合报（50,000），而复用旧号 BND-A1 的新设备绝不串入该合报！
    const bndMatrix = await call(
      survivingOwner,
      `evaluation/projects/${isoProjectId}/comparison/evaluate`,
      201,
      'POST',
      {
        scopeMode: 'custom_items',
        customItemIds: [bItem1.res.itemId, bItem2.res.itemId, reusedItem.res.itemId],
        columns: [{ proposalId: bndProp.id, proposalVersionId: bndPub.versionId }],
        selectedLines: [],
        comparisonCurrency: 'CNY',
        minorUnit: 2,
      },
    );
    const rowRenamed = bndMatrix.targetItems.find((r) => r.projectItemId === bItem1.res.itemId);
    const rowReused = bndMatrix.targetItems.find((r) => r.projectItemId === reusedItem.res.itemId);
    assert.ok(rowRenamed, '改号后原设备 BND-P1 应在比价矩阵中');
    assert.equal(rowRenamed.itemCode, 'BND-P1');
    assert.equal(
      rowRenamed.cellsByVersionId[bndPub.versionId]?.lineTotalMinor,
      '5000000',
      'P0-D: 设备由 BND-A1 改号为 BND-P1 后，多工位合报仍必须准确命中原设备',
    );
    assert.equal(
      rowReused.cellsByVersionId[bndPub.versionId]?.matchingLineIds?.length ?? 0,
      0,
      'P0-D: 新建设备复用旧号 BND-A1 时，历史合报绝不可串设备匹配到新设备',
    );

    console.log('Audit remediation E2E passed: 100% pg_proc SECURITY DEFINER, anon fail-closed, lossless item revision + web items/sheet non-price attachment inheritance, dual-conn last-owner/quote/award/original races under authenticated RLS, non-owner delete rollback, and full Python+PG professional groupCodes/groupItemIds handoff readback');
  } finally {
    await poolA.end();
    await poolB.end();
    if (isoProjectId) {
      await sql`SELECT v2_cmd_delete_project(${isoProjectId}::uuid)`;
    }
  }
}
