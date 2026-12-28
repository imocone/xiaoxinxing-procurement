-- 0053_fix_commit_quote_original_rls_select.sql
-- 修复 v2_cmd_commit_quote_with_preview 复用既有报价 PDF（同 proposalId:sha256）升级 v2 时，
-- 对不可变 quote_original 行执行 SELECT ... FOR UPDATE 触发 command_receipts rls_auth_update 过滤，
-- 导致误判 NOT FOUND 并重复 INSERT 撞上 uq_command_receipt 的缺陷。
-- 方案：移除 quote_original 查询上多余的 FOR UPDATE（quote_original 受触发器保护不可更新），
-- 并以 INSERT ... ON CONFLICT DO NOTHING + 回查比对 payload_hash 兼顾并发安全与内容冲突拦截。

CREATE OR REPLACE FUNCTION v2_cmd_commit_quote_with_preview(
  p_preview jsonb,
  p_publish jsonb,
  p_proof jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
AS $$
DECLARE
  v_pid uuid := (p_preview->>'projectId')::uuid;
  v_token text := NULLIF(TRIM(COALESCE(p_preview->>'previewToken', '')), '');
  v_op text := NULLIF(TRIM(COALESCE(p_preview->>'operationType', '')), '');
  v_actor text := NULLIF(TRIM(COALESCE(p_preview->>'actorId', '')), '');
  v_hash text := LOWER(NULLIF(TRIM(COALESCE(p_preview->>'payloadHash', '')), ''));
  v_commit_key text := NULLIF(TRIM(COALESCE(p_preview->>'commitIdempotencyKey', '')), '');
  v_rec command_receipts%ROWTYPE;
  v_rec_id uuid;
  v_exp timestamptz;
  v_orig_key text;
  v_orig_hash text;
  v_existing_orig command_receipts%ROWTYPE;
  v_pub jsonb;
  v_updated_rows integer := 0;
BEGIN
  IF v_pid IS NULL OR v_token IS NULL OR v_op IS NULL OR v_actor IS NULL OR v_hash IS NULL OR v_commit_key IS NULL THEN
    RAISE EXCEPTION 'INVALID_PREVIEW: 缺少预演确认凭证、操作类型或本次提交幂等键';
  END IF;
  IF (p_publish->>'projectId')::uuid IS DISTINCT FROM v_pid OR COALESCE(p_publish->>'actorId', '') <> v_actor THEN
    RAISE EXCEPTION 'FORBIDDEN: 预演凭证与正式发布项目或操作人不一致';
  END IF;

  SELECT * INTO v_rec
  FROM command_receipts
  WHERE project_id = v_pid
    AND command_type = 'operation_preview'
    AND idempotency_key = v_token;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_FOUND: 找不到对应预演确认凭证，请重新执行预演';
  END IF;
  IF COALESCE(v_rec.response_json->>'actorId', '') <> v_actor THEN
    RAISE EXCEPTION 'FORBIDDEN: 预演确认凭证仅限原预演操作人本人提交';
  END IF;
  IF COALESCE(v_rec.response_json->>'operationType', '') <> v_op THEN
    RAISE EXCEPTION 'LOCK_CONFLICT: 预演确认凭证与当前提交操作类型不匹配';
  END IF;
  IF lower(v_rec.payload_hash) <> v_hash THEN
    RAISE EXCEPTION 'LOCK_CONFLICT: 正式提交内容与预演内容不一致，请重新预演后再确认';
  END IF;

  IF NULLIF(COALESCE(v_rec.response_json->>'committedAt', ''), '') IS NOT NULL THEN
    IF COALESCE(v_rec.response_json->>'committedIdempotencyKey', '') = v_commit_key THEN
      RETURN jsonb_build_object(
        'replayed', true,
        'alreadyCommitted', true,
        'previewToken', v_token,
        'committedAt', v_rec.response_json->'committedAt',
        'committedIdempotencyKey', v_commit_key,
        'result', COALESCE(v_rec.response_json->'committedResult', '{}'::jsonb)
      );
    END IF;
    RAISE EXCEPTION 'LOCK_CONFLICT: 该预演确认凭证已被其他提交使用，请重新预演';
  END IF;

  v_rec_id := v_rec.id;
  SELECT * INTO v_rec
  FROM command_receipts
  WHERE id = v_rec_id
  FOR UPDATE;

  IF NOT FOUND THEN
    SELECT * INTO v_rec
    FROM command_receipts
    WHERE project_id = v_pid
      AND command_type = 'operation_preview'
      AND idempotency_key = v_token;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'NOT_FOUND: 找不到对应预演确认凭证，请重新执行预演';
    END IF;
    IF NULLIF(COALESCE(v_rec.response_json->>'committedAt', ''), '') IS NOT NULL THEN
      IF COALESCE(v_rec.response_json->>'committedIdempotencyKey', '') = v_commit_key THEN
        RETURN jsonb_build_object(
          'replayed', true,
          'alreadyCommitted', true,
          'previewToken', v_token,
          'committedAt', v_rec.response_json->'committedAt',
          'committedIdempotencyKey', v_commit_key,
          'result', COALESCE(v_rec.response_json->'committedResult', '{}'::jsonb)
        );
      END IF;
      RAISE EXCEPTION 'LOCK_CONFLICT: 该预演确认凭证已被其他提交使用，请重新预演';
    END IF;
    RAISE EXCEPTION 'FORBIDDEN: 当前身份无权消费该预演确认凭证';
  END IF;

  IF NULLIF(COALESCE(v_rec.response_json->>'committedAt', ''), '') IS NOT NULL THEN
    IF COALESCE(v_rec.response_json->>'committedIdempotencyKey', '') = v_commit_key THEN
      RETURN jsonb_build_object(
        'replayed', true,
        'alreadyCommitted', true,
        'previewToken', v_token,
        'committedAt', v_rec.response_json->'committedAt',
        'committedIdempotencyKey', v_commit_key,
        'result', COALESCE(v_rec.response_json->'committedResult', '{}'::jsonb)
      );
    END IF;
    RAISE EXCEPTION 'LOCK_CONFLICT: 该预演确认凭证已被其他提交使用，请重新预演';
  END IF;

  v_exp := (v_rec.response_json->>'expiresAt')::timestamptz;
  IF v_exp IS NOT NULL AND v_exp < current_timestamp THEN
    RAISE EXCEPTION 'LOCK_CONFLICT: 预演确认凭证已过期，请重新预演';
  END IF;

  -- Atomically register quote_original if autoRegisterOriginal is provided & not yet registered.
  -- Do NOT use FOR UPDATE on immutable quote_original rows (command_receipts UPDATE RLS only permits operation_preview).
  IF p_proof ? 'autoRegisterOriginal' AND jsonb_typeof(p_proof->'autoRegisterOriginal') = 'object' THEN
    v_orig_key := NULLIF(TRIM(COALESCE(p_proof->>'originalKey', '')), '');
    v_orig_hash := NULLIF(TRIM(COALESCE(p_proof#>>'{autoRegisterOriginal,payloadHash}', '')), '');
    IF v_orig_key IS NOT NULL AND v_orig_hash IS NOT NULL THEN
      SELECT * INTO v_existing_orig
      FROM command_receipts
      WHERE project_id = v_pid
        AND command_type = 'quote_original'
        AND idempotency_key = v_orig_key;
      IF NOT FOUND THEN
        INSERT INTO command_receipts(project_id, command_type, idempotency_key, payload_hash, response_json)
        VALUES (
          v_pid,
          'quote_original',
          v_orig_key,
          v_orig_hash,
          jsonb_build_object(
            'original', p_proof->'autoRegisterOriginal'->'original',
            'actorId', v_actor
          )
        )
        ON CONFLICT (project_id, command_type, idempotency_key) DO NOTHING;

        SELECT * INTO v_existing_orig
        FROM command_receipts
        WHERE project_id = v_pid
          AND command_type = 'quote_original'
          AND idempotency_key = v_orig_key;
      END IF;
      IF NOT FOUND OR v_existing_orig.payload_hash IS DISTINCT FROM v_orig_hash THEN
        RAISE EXCEPTION 'LOCK_CONFLICT: 原表已登记且内容冲突，请核对原件底稿';
      END IF;
    END IF;
  END IF;

  v_pub := v2_cmd_verified_publish(p_publish, p_proof, false);
  IF v_pub ? 'unregistered' THEN
    RAISE EXCEPTION 'LOCK_CONFLICT: 报价原表未登记，无法完成正式发布';
  END IF;

  UPDATE command_receipts
  SET response_json = response_json || jsonb_build_object(
    'committedAt', current_timestamp,
    'committedIdempotencyKey', v_commit_key,
    'committedResult', v_pub
  )
  WHERE id = v_rec.id
    AND NULLIF(COALESCE(response_json->>'committedAt', ''), '') IS NULL;
  GET DIAGNOSTICS v_updated_rows = ROW_COUNT;
  IF v_updated_rows <> 1 THEN
    RAISE EXCEPTION 'LOCK_CONFLICT: 预演确认凭证状态已被并发更新，请先核实状态再重试';
  END IF;

  RETURN jsonb_build_object(
    'replayed', COALESCE((v_pub->>'replayed')::boolean, false),
    'alreadyCommitted', false,
    'previewToken', v_token,
    'committedIdempotencyKey', v_commit_key,
    'result', v_pub
  );
END $$;

-- 保持全局待办列表（iid IS NULL）50% 瘦身，同时在单邀请详情（iid IS NOT NULL）保留 review_context->'history'
-- 确保历史版本回读（--allow-non-latest）可完整复原被新版复用的旧版待办上下文。
CREATE OR REPLACE FUNCTION v2_qry_review_tasks(pid uuid, iid uuid)
 RETURNS jsonb
 LANGUAGE sql
 STABLE
AS $function$
 SELECT coalesce(jsonb_agg(jsonb_build_object(
   'id',q.id,'projectId',pid,'invitationId',q.invitation_id,'supplierId',coalesce(i.supplier_id::text,''),'roundNo',coalesce(r.round_no,0),
   'supplierName',coalesce(nullif(s.short_name,''),s.name,'项目独立'),'device',coalesce(l.supplier_spec_text,l.supplier_item_name,''),
   'context',CASE WHEN q.review_context IS NULL THEN NULL WHEN iid IS NULL THEN q.review_context - 'history' ELSE q.review_context END,
   'status',q.status,'question',q.question,'scopeKind',q.scope_kind,
   'issueType',q.issue_type,'lockVersion',q.lock_version,'createdAt',q._created_at,'resolvedAt',q.resolved_at,
   'resolutionNote',q.resolution_note,'outboundSummary',q.outbound_summary,'supplierReplySummary',q.supplier_reply_summary,
   'sourceDocumentId',q.source_document_id,'sourcePageRef',q.source_page_ref,
   'itemCodes',coalesce((select jsonb_agg(distinct pi.item_code)
     from clarification_refs f join project_items pi on pi.id=f.project_item_id and pi.project_id=pid
     where f.clarification_id=q.id and f.ref_role='target_item'),'[]'),
   'refs',coalesce((select jsonb_agg(jsonb_build_object('id',f.id,'refRole',f.ref_role,
     'correspondenceId',f.correspondence_id,'proposalVersionId',f.proposal_version_id,'projectItemId',f.project_item_id))
     from clarification_refs f where f.clarification_id=q.id),'[]')) order by q._created_at desc),'[]')
 FROM clarifications q
 LEFT JOIN rfq_invitations i ON i.id=q.invitation_id
 LEFT JOIN rfq_rounds r ON r.id=i.round_id
 LEFT JOIN suppliers s ON s.id=i.supplier_id
 LEFT JOIN quote_lines l ON l.id=nullif(q.review_context->>'lineId','')::uuid
 WHERE q.project_id=pid AND (iid IS NULL OR q.invitation_id=iid)
$function$;

-- 发函范围快照（v2_qry_invitation_workspace）同步透出 itemRole 与 assemblyGroup，
-- 使工作台「我方询价信息 / 发函范围」与设备清单 100% 统一呈现「共用配套」标牌与机组归属。
CREATE OR REPLACE FUNCTION v2_qry_invitation_workspace(
  p_project_id uuid,
  p_user_id text,
  p_invitation_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
AS $$
DECLARE
  v_access jsonb;
  v_scope_corr_id uuid;
  v_prev_scope_corr_id uuid;
  v_scope_snapshot jsonb := NULL;
BEGIN
  v_access := v2_resolve_project_access(p_project_id, p_user_id);
  IF v_access IS NULL THEN
    RETURN jsonb_build_object('notFound', true);
  END IF;

  SELECT current_scope_correspondence_id
  INTO v_scope_corr_id
  FROM rfq_invitations
  WHERE id = p_invitation_id AND project_id = p_project_id;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('notFound', true, 'reason', 'invitation');
  END IF;

  IF v_scope_corr_id IS NOT NULL THEN
    SELECT prev_scope_correspondence_id
    INTO v_prev_scope_corr_id
    FROM correspondence
    WHERE id = v_scope_corr_id AND project_id = p_project_id;

    v_scope_snapshot := jsonb_build_object(
      'correspondenceId', v_scope_corr_id,
      'evaluationBasis', (SELECT evaluation_basis FROM correspondence
        WHERE id=v_scope_corr_id AND project_id=p_project_id),
      'prevScopeCorrespondenceId', v_prev_scope_corr_id,
      'items', COALESCE((
        SELECT jsonb_agg(
          jsonb_build_object(
            'id', sc.id,
            'correspondenceId', sc.correspondence_id,
            'projectItemId', sc.project_item_id,
            'parentId', pi.parent_id,
            'sortOrder', pi.sort_order,
            'itemCode', COALESCE(sc.snapshot_item_code, pi.item_code, ''),
            'itemKind', COALESCE(pi.item_kind, 'demand'),
            'itemRole', COALESCE(pi.item_role, CASE WHEN pi.parent_id IS NOT NULL THEN 'accessory' ELSE 'main' END),
            'assemblyGroup', pi.assembly_group,
            'itemRequirementRevisionId', sc.item_requirement_revision_id,
            'revisionNo', COALESCE(sr.revision_no, 1),
            'snapshotName', COALESCE(sr.name, ''),
            'snapshotModelSpec', sr.model_spec,
            'inquiryQuantity', sc.inquiry_quantity,
            'snapshotQuantityRaw', sr.quantity_raw,
            'snapshotQuantityNum', sr.quantity_num::text,
            'snapshotUnit', sr.unit,
            'snapshotSpecs', sr.specs_json,
            'snapshotOperatingConditions', sr.operating_conditions,
            'sourcePackageId', sc.source_package_id,
            'sourcePackageName', sc.source_package_name,
            'changeKind', sc.change_kind,
            'hasNewerItemRevision', (pi.current_revision_id IS NOT NULL AND pi.current_revision_id <> sc.item_requirement_revision_id),
            'latestRevisionNo', COALESCE(lr.revision_no, sr.revision_no, 1)
          )
        )
        FROM scope_items sc
        LEFT JOIN project_items pi ON pi.id = sc.project_item_id
        LEFT JOIN item_requirement_revisions sr ON sr.id = sc.item_requirement_revision_id
        LEFT JOIN item_requirement_revisions lr ON lr.id = pi.current_revision_id
        WHERE sc.correspondence_id = v_scope_corr_id AND sc.project_id = p_project_id
      ), '[]'::jsonb),
      'removedItemIds', COALESCE((
        SELECT jsonb_agg(prev_sc.project_item_id)
        FROM scope_items prev_sc
        WHERE v_prev_scope_corr_id IS NOT NULL
          AND prev_sc.correspondence_id = v_prev_scope_corr_id
          AND NOT EXISTS (
            SELECT 1 FROM scope_items cur_sc
            WHERE cur_sc.correspondence_id = v_scope_corr_id
              AND cur_sc.project_item_id = prev_sc.project_item_id
          )
      ), '[]'::jsonb)
    );
  END IF;

  RETURN jsonb_build_object(
    'access', v_access,
    'writable',(v_access->>'role' IN ('owner','editor')) AND (v_access->>'canViewPrice')::boolean
       AND v2_check_invitation_writable(p_project_id,p_invitation_id),
    'proposalsBundle', v2_qry_proposals_bundle(p_project_id, p_user_id, p_invitation_id, NULL),
    'scopeSnapshot', v_scope_snapshot,
    'correspondences', COALESCE((
      SELECT jsonb_agg(
        jsonb_build_object(
          'id', c.id,
          'projectId', c.project_id,
          'invitationId', c.invitation_id,
          'direction', c.direction,
          'eventType', c.event_type,
          'targetProposalId',c.target_proposal_id,'basedOnScopeId',c.based_on_scope_id,
          'requestId',c.request_id,'supplementTo',c.supplement_to,
          'cancelledAt',c.cancelled_at,'cancelledBy',c.cancelled_by,'cancelReason',c.cancel_reason,
          'deliveryStatus', c.delivery_status,
          'prevScopeCorrespondenceId', c.prev_scope_correspondence_id,
          'pendingScopePayload', c.pending_scope_payload_json,
          'occurredAt', c.occurred_at,
          'channel', c.channel,
          'actorName', c.actor_name,
          'summary', c.summary,
          'detailNote', c.detail_note,
          'createdAt', c._created_at,
          'documentIds', COALESCE((
            SELECT jsonb_agg(dl.document_id)
            FROM document_links dl
            WHERE dl.correspondence_id = c.id
          ), '[]'::jsonb),
          'scopeItemCount', (
            SELECT NULLIF(COUNT(*), 0)::int
            FROM scope_items si
            WHERE si.correspondence_id = c.id
          )
        ) ORDER BY c.occurred_at DESC NULLS LAST, c._created_at DESC
      )
      FROM correspondence c
      WHERE c.project_id = p_project_id AND c.invitation_id = p_invitation_id
        AND (c.target_proposal_id IS NULL OR (v_access->>'canViewPrice')::boolean)
    ), '[]'::jsonb),
    'clarifications', COALESCE((
      SELECT jsonb_agg(
        jsonb_build_object(
          'id', cl.id,
          'projectId', cl.project_id,
          'scopeKind', cl.scope_kind,
          'invitationId', cl.invitation_id,
          'supplierName', s.name,
          'issueType', cl.issue_type,
          'question', cl.question,
          'outboundSummary', cl.outbound_summary,
          'supplierReplySummary', cl.supplier_reply_summary,
          'status', cl.status,
          'ownerUserId', cl.owner_user_id,
          'ownerName', cl.owner_name,
          'dueDate', cl.due_date,
          'sourceDocumentId', cl.source_document_id,
          'sourcePageRef', cl.source_page_ref,
          'resolutionNote', cl.resolution_note,
          'resolvedBy', cl.resolved_by,
          'resolvedAt', cl.resolved_at,
          'lockVersion', cl.lock_version,
          'createdAt', cl._created_at,
          'refs', COALESCE((
            SELECT jsonb_agg(
              jsonb_build_object(
                'id', f.id,
                'refRole', f.ref_role,
                'projectItemId', f.project_item_id,
                'proposalVersionId', f.proposal_version_id,
                'correspondenceId', f.correspondence_id
              )
            )
            FROM clarification_refs f
            WHERE f.clarification_id = cl.id
          ), '[]'::jsonb)
        ) ORDER BY cl._created_at DESC
      )
      FROM clarifications cl
      LEFT JOIN rfq_invitations inv ON inv.id = cl.invitation_id
      LEFT JOIN suppliers s ON s.id = inv.supplier_id
      WHERE cl.project_id = p_project_id AND cl.invitation_id = p_invitation_id
    ), '[]'::jsonb),
    'reviews', COALESCE((
      SELECT jsonb_agg(
        jsonb_build_object(
          'id', rv.id,
          'projectId', rv.project_id,
          'invitationId', rv.invitation_id,
          'proposalVersionId', rv.proposal_version_id,
          'itemRequirementRevisionId', rv.item_requirement_revision_id,
          'reviewType', rv.review_type,
          'verdict', rv.verdict,
          'reviewerUserId', rv.reviewer_user_id,
          'reviewerName', rv.reviewer_name,
          'reviewedAt', rv.reviewed_at,
          'basisNote', rv.basis_note
        ) ORDER BY rv.reviewed_at DESC
      )
      FROM review_records rv
      WHERE rv.project_id = p_project_id AND rv.invitation_id = p_invitation_id
    ), '[]'::jsonb)
  );
END;
$$;

