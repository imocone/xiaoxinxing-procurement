-- 0048: Batch 3 Workflow Streamlining (forward-only, no DO $$ blocks)
-- 1. Remove phone-vs-WeChat double standard: any outbound follow_up (explicit requirement) can anchor a supplier revision,
--    regardless of whether the channel was phone, wechat, email, or letter; internal_note chasers never anchor revisions.
-- 2. Return updated invitationLockVersion directly from v2_cmd_record_correspondence (saves a round-trip without losing concurrency checks).
-- 3. Fold atomic quote_original registration into v2_cmd_commit_quote_with_preview when autoRegisterOriginal is provided on commit.

-- ============================================================
-- 1) v2_cmd_record_correspondence: channel-neutral outbound follow_up + return invitationLockVersion
-- ============================================================
CREATE OR REPLACE FUNCTION v2_cmd_record_correspondence(p_payload jsonb)
RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER
AS $$
DECLARE
  v_project_id uuid := (p_payload->>'projectId')::uuid;
  v_inv_id uuid := (p_payload->>'invitationId')::uuid;
  v_direction varchar(16) := p_payload->>'direction';
  v_event_type varchar(32) := p_payload->>'eventType';
  v_delivery_status varchar(24) := COALESCE(
    NULLIF(p_payload->>'deliveryStatus', ''),
    CASE WHEN (p_payload->>'direction') = 'inbound' THEN 'received' ELSE 'notified' END
  );
  v_corr_id uuid := gen_random_uuid();
  req correspondence%ROWTYPE;
  inv rfq_invitations%ROWTYPE;
  parent correspondence%ROWTYPE;
  sid uuid := (p_payload->>'targetProposalId')::uuid;
  basis uuid := (p_payload->>'basedOnScopeId')::uuid;
  parent_id uuid := (p_payload->>'supplementTo')::uuid;
  at_time timestamptz(3) := COALESCE(NULLIF(p_payload->>'occurredAt', '')::timestamptz, clock_timestamp());
  idem text := NULLIF(btrim(p_payload->>'idempotencyKey'), '');
  actor text := NULLIF(btrim(p_payload->>'actorId'), '');
  is_update boolean;
  docs jsonb := COALESCE(p_payload->'documentLinks', '[]');
  v_doc jsonb;
  v_clar_id uuid;
  prior correspondence%ROWTYPE;
  v_final_lock integer;
BEGIN
  SELECT * INTO inv FROM rfq_invitations WHERE id = v_inv_id AND project_id = v_project_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND: invitation not found'; END IF;
  IF NOT (v2_rls_is_trusted_service_caller() OR v2_rls_can_write_price(v_project_id)) THEN
    RAISE EXCEPTION 'FORBIDDEN: 需要看价和写入权限'; END IF;

  SELECT * INTO prior FROM correspondence WHERE invitation_id = v_inv_id AND idempotency_key = idem;
  IF FOUND THEN
    IF prior.payload_hash IS DISTINCT FROM p_payload->>'payloadHash'
       OR (prior.target_proposal_id IS NOT NULL AND NOT EXISTS(SELECT FROM command_receipts
         WHERE project_id = v_project_id AND command_type = 'supplier_update' AND idempotency_key = prior.id::text
           AND response_json->>'actorId' = actor AND (v2_rls_is_trusted_service_caller() OR actor = v2_rls_uid())))
    THEN RAISE EXCEPTION 'IDEMPOTENCY_CONFLICT'; END IF;
    RETURN jsonb_build_object(
      'ok', true,
      'correspondenceId', prior.id,
      'invitationLockVersion', inv.lock_version,
      'replayed', true
    );
  END IF;

  IF parent_id IS NOT NULL THEN
    SELECT * INTO parent FROM correspondence WHERE id = parent_id AND invitation_id = v_inv_id
      AND direction = 'inbound' AND delivery_status = 'received' AND supplement_to IS NULL;
    IF NOT FOUND OR v_event_type IS DISTINCT FROM 'inbound_files' OR jsonb_array_length(docs) = 0 OR parent_id = v_corr_id
       OR at_time < COALESCE(parent.occurred_at, parent._created_at) THEN
      RAISE EXCEPTION 'LOCK_CONFLICT: 请选择有效主来件并核对补件时间与文件'; END IF;
  END IF;

  is_update := v_event_type = 'supplier_update' OR COALESCE(parent.event_type = 'supplier_update', false);
  IF is_update THEN
    IF parent_id IS NOT NULL THEN
      IF (sid IS NOT NULL AND sid <> parent.target_proposal_id) OR (basis IS NOT NULL AND basis <> parent.based_on_scope_id)
        OR EXISTS (SELECT FROM proposal_versions WHERE primary_correspondence_id = parent_id) THEN
        RAISE EXCEPTION 'LOCK_CONFLICT: 主动更新已发布或方案与范围不符'; END IF;
      sid := parent.target_proposal_id;
      basis := parent.based_on_scope_id;
    END IF;
    IF actor IS NULL OR (NOT v2_rls_is_trusted_service_caller() AND actor IS DISTINCT FROM v2_rls_uid())
       OR NOT EXISTS(SELECT FROM project_members WHERE project_id = v_project_id AND user_id = actor
         AND role IN ('owner', 'editor') AND can_view_price)
      THEN RAISE EXCEPTION 'FORBIDDEN: 登记身份不符'; END IF;
    IF v_direction IS DISTINCT FROM 'inbound' OR v_delivery_status IS DISTINCT FROM 'received'
       OR p_payload->>'requestId' IS NOT NULL OR jsonb_array_length(COALESCE(p_payload->'answeredClarificationIds', '[]')) <> 0
       OR sid IS NULL OR basis IS NULL OR inv.current_scope_correspondence_id IS DISTINCT FROM basis
       OR inv.lock_version IS DISTINCT FROM (p_payload->>'expectedLockVersion')::integer
       OR idem IS NULL OR NULLIF(btrim(p_payload->>'payloadHash'), '') IS NULL
       OR COALESCE(p_payload->>'summary', '') !~ '[^[:space:]]' OR jsonb_array_length(docs) = 0
       OR NOT EXISTS (SELECT FROM correspondence WHERE invitation_id = v_inv_id AND id = basis
          AND direction = 'outbound' AND delivery_status = 'notified' AND event_type IN ('initial_rfq', 'scope_change')
          AND COALESCE(occurred_at, _created_at) <= at_time) THEN
      RAISE EXCEPTION 'LOCK_CONFLICT: 主动更新须有当前方案、范围、锁、摘要和原件，不能关联我方要求'; END IF;
    PERFORM 1 FROM supplier_proposals WHERE id = sid AND invitation_id = v_inv_id AND latest_version_id IS NOT NULL FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'LOCK_CONFLICT: 本方案尚无首报或不属于本轮'; END IF;
  ELSIF sid IS NOT NULL OR basis IS NOT NULL OR v_event_type IS NULL
     OR (v_direction = 'inbound') IS DISTINCT FROM (v_event_type IN ('inbound_files', 'clarification_in'))
     OR v_event_type NOT IN ('inbound_files', 'clarification_in', 'follow_up', 'clarification_out')
     OR (v_direction = 'inbound') IS DISTINCT FROM (v_delivery_status = 'received') THEN
    RAISE EXCEPTION 'LOCK_CONFLICT: 请核对往来方向和类型';
  END IF;

  IF NOT v2_check_invitation_writable(v_project_id, v_inv_id, sid) THEN
    RAISE EXCEPTION 'LOCK_CONFLICT: 当前轮次或方案不可写'; END IF;

  IF v_direction = 'inbound' AND NOT is_update THEN
    -- Channel-neutral: any notified outbound explicit request (initial_rfq / scope_change / clarification_out / outbound follow_up)
    -- is a valid anchor, while internal_note chasers are never valid anchors.
    SELECT * INTO req FROM correspondence WHERE id = (p_payload->>'requestId')::uuid AND invitation_id = v_inv_id
      AND direction = 'outbound' AND delivery_status = 'notified'
      AND event_type IN ('initial_rfq', 'scope_change', 'clarification_out', 'follow_up');
    IF NOT FOUND OR NOT EXISTS (SELECT 1 FROM correspondence c WHERE c.invitation_id = v_inv_id
      AND c.direction = 'outbound' AND c.delivery_status = 'notified' AND c.event_type IN ('initial_rfq', 'scope_change')
      AND COALESCE(c.occurred_at, c._created_at) <= COALESCE(req.occurred_at, req._created_at)) THEN
      RAISE EXCEPTION 'LOCK_CONFLICT: 请先登记本轮已发询价和对应的我方要求';
    END IF;
    IF COALESCE(req.occurred_at, req._created_at) > at_time THEN
      RAISE EXCEPTION 'LOCK_CONFLICT: 回复时间早于我方要求';
    END IF;
    IF parent_id IS NOT NULL THEN
      IF parent.request_id IS DISTINCT FROM req.id AND NOT EXISTS (
        SELECT FROM proposal_versions WHERE primary_correspondence_id = parent.id AND request_id = req.id
      ) THEN RAISE EXCEPTION 'LOCK_CONFLICT: 补件与我方要求不符'; END IF;
    ELSIF req.event_type <> 'clarification_out' AND (
      EXISTS (SELECT FROM correspondence c WHERE c.request_id = req.id AND c.direction = 'inbound'
        AND c.delivery_status = 'received' AND (c.event_type <> 'clarification_in' OR v_event_type <> 'inbound_files'))
      OR EXISTS (SELECT FROM proposal_versions v WHERE v.invitation_id = v_inv_id AND v.request_id = req.id)
    ) THEN RAISE EXCEPTION 'LOCK_CONFLICT: 此要求已有回复，补件请选择原回复'; END IF;
    IF EXISTS (SELECT 1 FROM jsonb_array_elements_text(COALESCE(p_payload->'answeredClarificationIds', '[]')) x
      WHERE NOT EXISTS (SELECT 1 FROM clarification_refs r JOIN clarifications q ON q.id = r.clarification_id
        WHERE r.clarification_id = x::uuid AND r.correspondence_id = req.id AND r.ref_role = 'outbound_correspondence'
          AND q.status IN ('sent', 'replied_pending_verify') AND q.scope_kind = 'supplier')) THEN
      RAISE EXCEPTION 'LOCK_CONFLICT: 澄清答复与我方要求不符';
    END IF;
  END IF;

  INSERT INTO correspondence (
    id, project_id, invitation_id, direction, event_type, delivery_status,
    target_proposal_id, based_on_scope_id, request_id, supplement_to, idempotency_key, payload_hash, occurred_at, channel, actor_name, summary, detail_note
  ) VALUES (
    v_corr_id, v_project_id, v_inv_id, v_direction, v_event_type, v_delivery_status,
    sid, basis, req.id, parent_id, idem, p_payload->>'payloadHash',
    at_time,
    COALESCE(NULLIF(p_payload->>'channel', ''), 'wechat'),
    NULLIF(p_payload->>'actorName', ''),
    p_payload->>'summary',
    NULLIF(p_payload->>'detailNote', '')
  );

  IF p_payload ? 'documentLinks' AND jsonb_typeof(p_payload->'documentLinks') = 'array' THEN
    FOR v_doc IN SELECT * FROM jsonb_array_elements(p_payload->'documentLinks') LOOP
      PERFORM 1 FROM documents d WHERE d.project_id = v_project_id AND d.id = (v_doc->>'documentId')::uuid
        AND d.doc_scope = 'project' AND (d.supplier_id IS NULL OR d.supplier_id = inv.supplier_id)
        AND (NOT is_update OR (d.contains_price AND d.content_sha256 ~ '^[a-f0-9]{64}$'
          AND d.file_size > 0 AND NULLIF(btrim(d.storage_path), '') IS NOT NULL)) FOR SHARE;
      IF NOT FOUND OR EXISTS (SELECT FROM document_links WHERE correspondence_id = v_corr_id
         AND document_id = (v_doc->>'documentId')::uuid) THEN
        RAISE EXCEPTION 'LOCK_CONFLICT: 附件重复、原件未受保护或厂家不一致'; END IF;
      INSERT INTO document_links (project_id, document_id, link_purposes_json, correspondence_id)
      VALUES (
        v_project_id,
        (v_doc->>'documentId')::uuid,
        COALESCE(v_doc->'purposes', '["other"]'::jsonb),
        v_corr_id
      );
    END LOOP;
  END IF;

  IF v_direction = 'inbound' AND p_payload ? 'answeredClarificationIds' AND jsonb_typeof(p_payload->'answeredClarificationIds') = 'array' THEN
    FOR v_clar_id IN SELECT elem::uuid FROM jsonb_array_elements_text(p_payload->'answeredClarificationIds') AS elem LOOP
      UPDATE clarifications
      SET status = CASE WHEN status IN ('open', 'sent') THEN 'replied_pending_verify' ELSE status END,
          supplier_reply_summary = COALESCE(NULLIF(p_payload->>'summary', ''), supplier_reply_summary),
          lock_version = lock_version + 1
      WHERE id = v_clar_id AND invitation_id = v_inv_id AND project_id = v_project_id;

      IF FOUND THEN
        INSERT INTO clarification_refs (project_id, invitation_id, clarification_id, ref_role, correspondence_id)
        VALUES (v_project_id, v_inv_id, v_clar_id, 'inbound_correspondence', v_corr_id)
        ON CONFLICT DO NOTHING;
      END IF;
    END LOOP;
  END IF;

  v_final_lock := inv.lock_version;
  IF is_update THEN
    UPDATE rfq_invitations SET lock_version = lock_version + 1 WHERE id = v_inv_id RETURNING lock_version INTO v_final_lock;
    INSERT INTO command_receipts(project_id, command_type, idempotency_key, payload_hash, response_json)
      VALUES(v_project_id, 'supplier_update', v_corr_id::text, p_payload->>'payloadHash',
        jsonb_build_object('correspondenceId', v_corr_id, 'actorId', actor, 'registrationKey', idem));
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'correspondenceId', v_corr_id,
    'invitationLockVersion', v_final_lock
  );
END;
$$;

-- ============================================================
-- 2) v2_check_response_request: channel-neutral outbound follow_up anchor
-- ============================================================
CREATE OR REPLACE FUNCTION v2_check_response_request() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER AS $$
DECLARE
  inv rfq_invitations%ROWTYPE;
  prev proposal_versions%ROWTYPE;
  receipt correspondence%ROWTYPE;
  req correspondence%ROWTYPE;
  basis correspondence%ROWTYPE;
  received_at timestamptz;
  prior_time timestamptz;
BEGIN
  SELECT * INTO STRICT inv FROM rfq_invitations WHERE id = NEW.invitation_id AND project_id = NEW.project_id FOR UPDATE;
  PERFORM 1 FROM supplier_proposals WHERE id = NEW.proposal_id AND invitation_id = inv.id FOR UPDATE;
  IF NOT FOUND OR NOT v2_check_invitation_writable(NEW.project_id, inv.id, NEW.proposal_id) THEN
    RAISE EXCEPTION 'LOCK_CONFLICT: 当前轮次或方案不可写'; END IF;
  IF (NEW.supplier_version_no > 1 OR NEW.entry_revision > 1) AND
    COALESCE(NEW.record_change_note, '') !~ '[^[:space:]]' THEN
    RAISE EXCEPTION 'LOCK_CONFLICT: 新版及内部更正须填写变更说明 recordChangeNote'; END IF;

  IF NEW.entry_revision > 1 THEN
    SELECT * INTO STRICT prev FROM proposal_versions WHERE proposal_id = NEW.proposal_id
      AND supplier_version_no = NEW.supplier_version_no AND entry_revision = 1;
    NEW.request_id := prev.request_id;
    NEW.primary_correspondence_id := prev.primary_correspondence_id;
    NEW.based_on_scope_correspondence_id := prev.based_on_scope_correspondence_id;
    NEW.trigger_type := prev.trigger_type;
    NEW.previous_version_id := prev.previous_version_id;
    NEW.record_change_reason := 'entry_correction';
    RETURN NEW;
  END IF;

  SELECT * INTO prev FROM proposal_versions WHERE proposal_id = NEW.proposal_id
    ORDER BY supplier_version_no DESC, entry_revision DESC LIMIT 1;
  IF NEW.supplier_version_no <> COALESCE(prev.supplier_version_no, 0) + 1 OR NEW.record_change_reason = 'entry_correction'
     OR NOT EXISTS(SELECT FROM supplier_proposals WHERE id = NEW.proposal_id AND latest_version_id IS NOT DISTINCT FROM prev.id)
    THEN RAISE EXCEPTION 'LOCK_CONFLICT: 对外版本序号或来源不符'; END IF;
  NEW.previous_version_id := prev.id;
  SELECT * INTO basis FROM correspondence WHERE id = NEW.based_on_scope_correspondence_id
    AND invitation_id = inv.id AND direction = 'outbound' AND delivery_status = 'notified'
    AND event_type IN ('initial_rfq', 'scope_change');
  IF NOT FOUND OR basis.id IS DISTINCT FROM inv.current_scope_correspondence_id THEN
    RAISE EXCEPTION 'LOCK_CONFLICT: 请核对已发询价范围'; END IF;
  IF NEW.primary_correspondence_id IS NOT NULL THEN
    SELECT * INTO receipt FROM correspondence WHERE id = NEW.primary_correspondence_id AND invitation_id = inv.id
      AND direction = 'inbound' AND delivery_status = 'received' AND supplement_to IS NULL FOR UPDATE;
    IF NOT FOUND OR EXISTS (SELECT FROM proposal_versions WHERE proposal_id = NEW.proposal_id
         AND primary_correspondence_id = receipt.id AND entry_revision = 1) THEN
      RAISE EXCEPTION 'LOCK_CONFLICT: 主来件已失效或已使用，请核对新的我方要求或厂家来件'; END IF;
  ELSIF prev.id IS NOT NULL OR (NEW.request_id IS NOT NULL AND NEW.request_id <> basis.id) THEN
    RAISE EXCEPTION 'LOCK_CONFLICT: 厂家重报须关联新的我方要求及回复或主动更新';
  END IF;
  received_at := COALESCE(receipt.occurred_at, receipt._created_at, clock_timestamp());
  IF receipt.event_type = 'supplier_update' THEN
    IF prev.id IS NULL OR NEW.request_id IS NOT NULL OR receipt.request_id IS NOT NULL
       OR NOT EXISTS (SELECT FROM command_receipts r WHERE r.project_id = NEW.project_id AND r.command_type = 'supplier_update'
         AND r.idempotency_key = receipt.id::text AND r.payload_hash = receipt.payload_hash)
       OR receipt.target_proposal_id IS DISTINCT FROM NEW.proposal_id OR receipt.based_on_scope_id IS DISTINCT FROM basis.id
       OR NEW.trigger_type <> 'supplier_voluntary_revision' OR received_at < COALESCE(basis.occurred_at, basis._created_at)
      THEN RAISE EXCEPTION 'LOCK_CONFLICT: 主动更新的前版、方案、范围或来源不符'; END IF;
  ELSE
    IF NEW.trigger_type = 'supplier_voluntary_revision' OR (receipt.id IS NOT NULL AND
         (receipt.request_id IS NULL OR receipt.event_type NOT IN ('inbound_files', 'clarification_in')))
      OR (NEW.request_id IS NOT NULL AND NEW.request_id IS DISTINCT FROM COALESCE(receipt.request_id, basis.id))
      THEN RAISE EXCEPTION 'LOCK_CONFLICT: 来件与我方要求不符'; END IF;
    NEW.request_id := COALESCE(receipt.request_id, basis.id);
    -- Channel-neutral: any notified outbound explicit request (including wechat/phone outbound follow_up) anchors revisions
    SELECT * INTO req FROM correspondence WHERE id = NEW.request_id AND invitation_id = inv.id
      AND direction = 'outbound' AND delivery_status = 'notified'
      AND event_type IN ('initial_rfq', 'scope_change', 'clarification_out', 'follow_up');
    IF NOT FOUND OR COALESCE(req.occurred_at, req._created_at) > received_at
      OR COALESCE(basis.occurred_at, basis._created_at) > COALESCE(req.occurred_at, req._created_at)
      OR (req.event_type IN ('initial_rfq', 'scope_change') AND req.id <> basis.id)
      OR (req.event_type <> 'clarification_out' AND EXISTS (SELECT FROM proposal_versions v
        WHERE v.proposal_id = NEW.proposal_id AND v.request_id = req.id AND v.entry_revision = 1))
      THEN RAISE EXCEPTION 'LOCK_CONFLICT: 请核对新的我方要求、范围或回复时间'; END IF;
    NEW.trigger_type := CASE WHEN prev.id IS NULL THEN 'initial_quote'
      WHEN req.event_type = 'scope_change' THEN 'post_append_rebid' ELSE 'clarification_revision' END;
  END IF;
  IF prev.id IS NOT NULL THEN
    SELECT COALESCE(c.occurred_at, c._created_at, v._created_at) INTO prior_time
      FROM proposal_versions v LEFT JOIN correspondence c ON c.id = v.primary_correspondence_id
      WHERE v.proposal_id = NEW.proposal_id AND v.supplier_version_no = prev.supplier_version_no AND v.entry_revision = 1;
    IF received_at < prior_time THEN RAISE EXCEPTION 'LOCK_CONFLICT: 本次回复早于上一外部版本来件'; END IF;
  END IF;
  RETURN NEW;
END $$;

-- ============================================================
-- 3) v2_cmd_commit_quote_with_preview: fold atomic quote_original registration into commit
-- ============================================================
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

  -- Atomically register quote_original if autoRegisterOriginal is provided & not yet registered
  IF p_proof ? 'autoRegisterOriginal' AND jsonb_typeof(p_proof->'autoRegisterOriginal') = 'object' THEN
    v_orig_key := NULLIF(TRIM(COALESCE(p_proof->>'originalKey', '')), '');
    v_orig_hash := NULLIF(TRIM(COALESCE(p_proof#>>'{autoRegisterOriginal,payloadHash}', '')), '');
    IF v_orig_key IS NOT NULL AND v_orig_hash IS NOT NULL THEN
      SELECT * INTO v_existing_orig
      FROM command_receipts
      WHERE project_id = v_pid
        AND command_type = 'quote_original'
        AND idempotency_key = v_orig_key
      FOR UPDATE;
      IF FOUND THEN
        IF v_existing_orig.payload_hash IS DISTINCT FROM v_orig_hash THEN
          RAISE EXCEPTION 'LOCK_CONFLICT: 原表已登记且内容冲突，请核对原件底稿';
        END IF;
      ELSE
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
        );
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
