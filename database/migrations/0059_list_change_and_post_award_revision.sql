-- 0059 单厂发函、逐设备变更与定标后的追加版本。沿用现有快照、定标和命令回执。
-- 禁用 0057 入口，旧调用也不能把整个项目写成单厂范围。
DROP FUNCTION IF EXISTS v2_internal_sync_invitation_scope_to_active_list(uuid, uuid, timestamptz, text);

CREATE OR REPLACE FUNCTION v2_check_invitation_writable(
  p_project_id uuid, p_invitation_id uuid, p_proposal_id uuid DEFAULT NULL
) RETURNS boolean LANGUAGE sql STABLE SECURITY INVOKER AS $$
  SELECT (v2_rls_is_trusted_service_caller() OR v2_rls_can_write_price(p_project_id))
  AND EXISTS (
    SELECT 1 FROM rfq_invitations i
    JOIN projects pr ON pr.id = i.project_id AND pr.status = 'active'
    JOIN rfq_rounds r ON r.id = i.round_id AND r.status = 'active'
    JOIN project_suppliers ps ON ps.project_id = i.project_id AND ps.supplier_id = i.supplier_id
    JOIN rfq_event_suppliers es ON es.project_id = i.project_id AND es.supplier_id = i.supplier_id AND es.event_key = r.event_key
    WHERE i.project_id = p_project_id AND i.id = p_invitation_id
      AND i.status NOT IN ('closed', 'declined')
      AND ps.participation_status = 'active'
      AND es.stage <> 'eliminated'
      AND NOT v2_has_newer_issued_round(i.id)
      AND (p_proposal_id IS NULL OR EXISTS (
        SELECT 1 FROM supplier_proposals s
        WHERE s.id = p_proposal_id AND s.invitation_id = i.id AND s.status = 'active'
      ))
  )
$$;

-- 已定标仍可在原询价沿已发链向前走，不能借此另开一轮或回退范围。
CREATE OR REPLACE FUNCTION v2_guard_issued_scope() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER AS $$
BEGIN
 IF NEW.current_scope_correspondence_id IS NULL THEN RETURN NEW; END IF;
 IF TG_OP='UPDATE' AND OLD.current_scope_correspondence_id IS NOT NULL AND EXISTS (
    SELECT FROM correspondence c WHERE c.id=NEW.current_scope_correspondence_id
    AND c.invitation_id=OLD.id AND c.prev_scope_correspondence_id=OLD.current_scope_correspondence_id
    AND c.delivery_status='notified' AND c.event_type='scope_change' AND c.direction='outbound'
 ) THEN RETURN NEW; END IF;
 IF EXISTS(SELECT 1 FROM purchase_awards a JOIN rfq_rounds r ON r.project_id=a.project_id AND r.event_key=a.event_key
    WHERE r.id=NEW.round_id AND a.supplier_id=NEW.supplier_id AND a.withdrawn_at IS NULL)
 THEN RAISE EXCEPTION 'LOCK_CONFLICT: 该询价已锁定，请先解锁'; END IF;
 RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION v2_guard_locked_exchange()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER AS $$
DECLARE
 iid uuid;
 doc record;
 allowed boolean := false;
BEGIN
 -- UPDATE/DELETE 必须按旧归属查锁，不能通过把外键改到别家逃逸。
 IF TG_TABLE_NAME='document_links' THEN
   IF TG_OP='INSERT' THEN doc:=NEW; ELSE doc:=OLD; END IF;
   SELECT coalesce(c.invitation_id,v.invitation_id,q.invitation_id) INTO iid
   FROM (SELECT 1) t LEFT JOIN correspondence c ON c.id=doc.correspondence_id
   LEFT JOIN proposal_versions v ON v.id=doc.proposal_version_id
   LEFT JOIN clarifications q ON q.id=doc.clarification_id;
 ELSIF TG_TABLE_NAME='rfq_invitations' THEN iid:=OLD.id;
 ELSIF TG_OP='INSERT' THEN iid:=NEW.invitation_id;
 ELSE iid:=OLD.invitation_id;
 END IF;
 IF iid IS NOT NULL THEN
   PERFORM 1 FROM rfq_invitations WHERE id=iid FOR UPDATE;
 END IF;
 IF iid IS NULL OR NOT v2_is_inquiry_locked(iid) THEN
   IF TG_OP='DELETE' THEN RETURN OLD; END IF;
   RETURN NEW;
 END IF;

 IF TG_OP='INSERT' THEN
   IF TG_TABLE_NAME='proposal_versions' THEN
     allowed:=NEW.entry_revision=1 AND NEW.supplier_version_no>1
       AND coalesce(NEW.accepted_item_revisions_json,'{}')='{}';
   ELSIF TG_TABLE_NAME='correspondence' THEN
     allowed:=NEW.event_type IN ('scope_change','clarification_out','inbound_files','clarification_in','supplier_update','follow_up');
   ELSIF TG_TABLE_NAME='clarifications' THEN allowed:=true;
   ELSIF TG_TABLE_NAME='document_links' THEN
     allowed:=NOT EXISTS(SELECT FROM purchase_awards a WHERE a.invitation_id=iid AND a.withdrawn_at IS NULL
       AND (a.version_id=NEW.proposal_version_id
         OR EXISTS(SELECT FROM correspondence c WHERE c.id=NEW.correspondence_id AND c._created_at<=a.decided_at::timestamptz(3))
         OR EXISTS(SELECT FROM clarifications q WHERE q.id=NEW.clarification_id AND q._created_at<=a.decided_at::timestamptz(3))));
   END IF;
 ELSIF TG_OP='UPDATE' THEN
   IF TG_TABLE_NAME='proposal_versions' THEN
     -- 唯一可改的已发布字段须与本事务中刚写入的受控命令回执逐值相符。
     allowed:=NEW.accepted_item_revisions_json IS DISTINCT FROM OLD.accepted_item_revisions_json
       AND (to_jsonb(NEW)-'accepted_item_revisions_json')=(to_jsonb(OLD)-'accepted_item_revisions_json')
       AND EXISTS (SELECT FROM command_receipts r WHERE r.project_id=OLD.project_id
         AND r.command_type IN ('accept_list_change','revoke_list_change_accept')
         AND r.id::text=current_setting('v2.list_change_receipt',true)
         AND r._created_at=current_timestamp::timestamptz(3)
         AND r.response_json->>'proposalVersionId'=OLD.id::text
         AND r.response_json->'acceptedItemRevisions'=NEW.accepted_item_revisions_json);
     -- 新版插入后、推进 latest_version_id 前，发布命令需回填新行 UUID。
     IF allowed IS NOT TRUE AND OLD._created_at=current_timestamp::timestamptz(3) THEN
       allowed:=(to_jsonb(NEW)-'commercial_conditions_json')=(to_jsonb(OLD)-'commercial_conditions_json')
         AND EXISTS(SELECT FROM supplier_proposals sp WHERE sp.id=OLD.proposal_id AND sp.latest_version_id=OLD.previous_version_id)
         AND NOT EXISTS(SELECT FROM purchase_awards a WHERE a.version_id=OLD.id);
     END IF;
   ELSIF TG_TABLE_NAME='clarifications' THEN
     allowed:=NEW.invitation_id=OLD.invitation_id AND NEW.id=OLD.id AND NOT EXISTS (
       SELECT FROM purchase_awards a WHERE a.invitation_id=iid AND a.withdrawn_at IS NULL
       AND OLD._created_at<=a.decided_at::timestamptz(3));
   ELSIF TG_TABLE_NAME='rfq_invitations' THEN
     allowed:=NEW.lock_version=OLD.lock_version+1 AND NEW.current_scope_correspondence_id IS NOT NULL
       AND NEW.status IN ('responded','sent_waiting','clarifying')
       AND (to_jsonb(NEW)-ARRAY['lock_version','current_scope_correspondence_id','status','due_date'])
         =(to_jsonb(OLD)-ARRAY['lock_version','current_scope_correspondence_id','status','due_date']);
   ELSIF TG_TABLE_NAME='supplier_proposals' THEN
     allowed:=(to_jsonb(NEW)-ARRAY['lock_version','latest_version_id','draft_payload_json'])
         =(to_jsonb(OLD)-ARRAY['lock_version','latest_version_id','draft_payload_json'])
       AND NEW.lock_version BETWEEN OLD.lock_version AND OLD.lock_version+1
       AND (NEW.latest_version_id IS NOT DISTINCT FROM OLD.latest_version_id OR EXISTS (
         SELECT FROM proposal_versions pv WHERE pv.id=NEW.latest_version_id AND pv.proposal_id=OLD.id
           AND pv.previous_version_id=OLD.latest_version_id AND pv.entry_revision=1));
   ELSIF TG_TABLE_NAME='correspondence' THEN
     -- 仅允许将未发的范围草稿正式发出，已发/已收的往来永不就地改写。
     allowed:=OLD.delivery_status='pending_notify' AND NEW.delivery_status='notified'
       AND OLD.event_type='scope_change' AND NEW.event_type='scope_change'
       AND OLD.id=NEW.id AND NEW.invitation_id=iid AND NEW.direction='outbound'
       AND NEW.id::text=current_setting('v2.confirm_scope_draft',true);
   END IF;
 END IF;
 IF allowed IS NOT TRUE THEN RAISE EXCEPTION 'LOCK_CONFLICT: 该询价已锁定，请先解锁'; END IF;
 RETURN NEW;
END $$;

CREATE OR REPLACE TRIGGER guard_locked BEFORE INSERT OR UPDATE OR DELETE ON correspondence
 FOR EACH ROW EXECUTE FUNCTION v2_guard_locked_exchange();
CREATE OR REPLACE TRIGGER guard_locked BEFORE INSERT OR UPDATE OR DELETE ON clarifications
 FOR EACH ROW EXECUTE FUNCTION v2_guard_locked_exchange();
CREATE OR REPLACE TRIGGER guard_locked BEFORE INSERT OR UPDATE OR DELETE ON proposal_versions
 FOR EACH ROW EXECUTE FUNCTION v2_guard_locked_exchange();
CREATE OR REPLACE TRIGGER guard_locked BEFORE INSERT OR UPDATE OR DELETE ON document_links
 FOR EACH ROW EXECUTE FUNCTION v2_guard_locked_exchange();

CREATE OR REPLACE FUNCTION v2_cmd_record_correspondence(p_payload jsonb)
RETURNS jsonb
LANGUAGE plpgsql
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
       OR (NOT v2_rls_is_admin_uid(actor) AND NOT EXISTS(
         SELECT FROM project_members WHERE project_id = v_project_id AND user_id = actor
           AND role IN ('owner', 'editor') AND can_view_price))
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
    SELECT * INTO req FROM correspondence WHERE id = (p_payload->>'requestId')::uuid AND invitation_id = v_inv_id
      AND direction = 'outbound' AND delivery_status = 'notified'
      AND event_type IN ('initial_rfq', 'scope_change', 'clarification_out', 'follow_up')
      AND NOT (event_type = 'follow_up' AND TRIM(COALESCE(summary, '')) IN ('撤回澄清', '停询通知', '撤回本轮询价'));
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

CREATE OR REPLACE FUNCTION v2_cmd_confirm_scope_change(p_payload jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
AS $$
DECLARE
  v_project_id uuid := (p_payload->>'projectId')::uuid;
  v_inv_id uuid := (p_payload->>'invitationId')::uuid;
  v_expected_lock int := NULLIF(p_payload->>'expectedLockVersion', '')::int;
  v_has_expected_prev boolean := (p_payload ? 'expectedPrevScopeId');
  v_expected_prev uuid := NULLIF(p_payload->>'expectedPrevScopeId', '')::uuid;
  v_draft_id uuid := NULLIF(p_payload->>'draftCorrespondenceId', '')::uuid;
  v_idem_key varchar(128) := NULLIF(p_payload->>'idempotencyKey', '');
  v_payload_hash varchar(64) := COALESCE(NULLIF(p_payload->>'payloadHash', ''), '');
  v_enforce_next_letter boolean := COALESCE((p_payload->>'enforceNextRoundLetter')::boolean, false);
  v_receipt record;
  v_inv record;
  v_round_no int := 1;
  v_draft_row correspondence%ROWTYPE;
  v_existing record;
  v_corr_id uuid;
  v_event_type varchar(32);
  v_was_unissued boolean;
  v_effective_channel text;
  v_effective_summary text;
  v_effective_upsert jsonb;
  v_effective_remove jsonb;
  v_carry_json jsonb;
  v_carry_ids uuid[];
  v_removed_ids uuid[];
  v_entry jsonb;
  v_item_id uuid;
  v_rev_id uuid;
  v_pkg_id uuid;
  v_pkg_name varchar(160);
  v_doc jsonb;
  v_doc_count int := 0;
  v_final_count int;
  v_resp jsonb;
BEGIN
  SELECT * INTO v_inv
  FROM rfq_invitations
  WHERE id = v_inv_id AND project_id = v_project_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_FOUND: invitation not found';
  END IF;

  IF v_idem_key IS NOT NULL THEN
    SELECT payload_hash, response_json INTO v_receipt
    FROM command_receipts
    WHERE project_id = v_project_id AND command_type = 'confirm_scope_change' AND idempotency_key = v_idem_key;
    IF FOUND THEN
      IF v_payload_hash <> '' AND v_receipt.payload_hash <> '' AND v_receipt.payload_hash <> v_payload_hash THEN
        RAISE EXCEPTION 'IDEMPOTENCY_CONFLICT: same idempotencyKey with different payload';
      END IF;
      IF NOT EXISTS(SELECT FROM correspondence WHERE invitation_id=v_inv_id AND id=(v_receipt.response_json->>'correspondenceId')::uuid)
        THEN RAISE EXCEPTION 'LOCK_CONFLICT: 该范围变更已撤销'; END IF;
      RETURN v_receipt.response_json || jsonb_build_object('replayed', true);
    END IF;

    SELECT id, event_type, payload_hash INTO v_existing
    FROM correspondence
    WHERE invitation_id = v_inv_id AND idempotency_key = v_idem_key;
    IF FOUND THEN
      IF v_payload_hash <> '' AND v_existing.payload_hash IS NOT NULL AND v_existing.payload_hash <> v_payload_hash THEN
        RAISE EXCEPTION 'IDEMPOTENCY_CONFLICT: same idempotencyKey with different payload';
      END IF;
      SELECT COUNT(*) INTO v_final_count FROM scope_items WHERE correspondence_id = v_existing.id;
      RETURN jsonb_build_object(
        'ok', true, 'replayed', true, 'correspondenceId', v_existing.id,
        'eventType', v_existing.event_type, 'scopeItemCount', v_final_count
      );
    END IF;
  END IF;

  IF NOT v2_check_invitation_writable(v_project_id, v_inv_id) THEN
    RAISE EXCEPTION 'LOCK_CONFLICT: 当前询价不可修改（已关闭、已淘汰或已有后续轮次）';
  END IF;

  IF v_expected_lock IS NOT NULL AND v_inv.lock_version <> v_expected_lock THEN
    RAISE EXCEPTION 'LOCK_CONFLICT: invitation lock_version mismatch';
  END IF;

  SELECT round_no INTO v_round_no FROM rfq_rounds WHERE id = v_inv.round_id;
  v_was_unissued := (v_inv.current_scope_correspondence_id IS NULL);
  v_effective_upsert := COALESCE(p_payload->'upsertItems', '[]'::jsonb);
  v_effective_remove := COALESCE(p_payload->'removeItemIds', '[]'::jsonb);
  v_carry_json := p_payload->'carryClarificationIds';

  IF v_draft_id IS NOT NULL THEN
    SELECT * INTO v_draft_row
    FROM correspondence
    WHERE id = v_draft_id
      AND invitation_id = v_inv_id
      AND project_id = v_project_id
      AND delivery_status = 'pending_notify'
    FOR UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'DRAFT_NOT_FOUND: pending scope draft not found or already confirmed';
    END IF;

    IF jsonb_typeof(v_effective_upsert) = 'array' AND jsonb_array_length(v_effective_upsert) = 0
       AND jsonb_typeof(v_effective_remove) = 'array' AND jsonb_array_length(v_effective_remove) = 0
       AND v_draft_row.pending_scope_payload_json IS NOT NULL THEN
      v_effective_upsert := COALESCE(v_draft_row.pending_scope_payload_json->'upsertItems', '[]'::jsonb);
      v_effective_remove := COALESCE(v_draft_row.pending_scope_payload_json->'removeItemIds', '[]'::jsonb);
      IF NOT v_has_expected_prev AND v_draft_row.pending_scope_payload_json ? 'expectedPrevScopeId' THEN
        v_has_expected_prev := true;
        v_expected_prev := NULLIF(v_draft_row.pending_scope_payload_json->>'expectedPrevScopeId', '')::uuid;
      END IF;
    END IF;

    IF v_carry_json IS NULL AND v_draft_row.pending_scope_payload_json ? 'carryClarificationIds' THEN
      v_carry_json := v_draft_row.pending_scope_payload_json->'carryClarificationIds';
    END IF;
  END IF;

  IF v_has_expected_prev
     AND (v_inv.current_scope_correspondence_id IS DISTINCT FROM v_expected_prev) THEN
    RAISE EXCEPTION 'SCOPE_CHAIN_CONFLICT: invitation current scope changed concurrently';
  END IF;

  v_effective_channel := COALESCE(NULLIF(p_payload->>'channel', ''), v_draft_row.channel, 'wechat');

  -- Enforce formal letter rule for R2+ first issuance when invoked through service/MCP/UI
  IF v_enforce_next_letter AND v_was_unissued AND (COALESCE(v_round_no, 1) >= 2 OR v_inv.predecessor_invitation_id IS NOT NULL) THEN
    IF v_effective_channel <> 'letter' THEN
      RAISE EXCEPTION 'INVALID_CHANNEL: 第 % 轮询价正式发出必须使用正式书面发函（channel=letter）', COALESCE(v_round_no, 2);
    END IF;
    v_doc_count := CASE
      WHEN p_payload ? 'documentLinks' AND jsonb_typeof(p_payload->'documentLinks') = 'array'
        THEN jsonb_array_length(p_payload->'documentLinks')
      ELSE 0
    END;
    IF v_draft_id IS NOT NULL THEN
      v_doc_count := v_doc_count + (
        SELECT COUNT(*)::int FROM document_links
        WHERE project_id = v_project_id AND correspondence_id = v_draft_id
      );
    END IF;
    IF v_doc_count = 0 THEN
      RAISE EXCEPTION 'INVALID_ATTACHMENT: 第 % 轮询价正式发出前必须上传实发询价函附件', COALESCE(v_round_no, 2);
    END IF;
  END IF;

  v_event_type := CASE WHEN v_was_unissued THEN 'initial_rfq' ELSE 'scope_change' END;

  IF v_draft_id IS NOT NULL THEN
    v_effective_summary := COALESCE(NULLIF(p_payload->>'summary', ''), v_draft_row.summary);
    PERFORM set_config('v2.confirm_scope_draft',v_draft_id::text,true);
    UPDATE correspondence
    SET
      event_type = v_event_type,
      delivery_status = 'notified',
      prev_scope_correspondence_id = v_inv.current_scope_correspondence_id,
      occurred_at = COALESCE(NULLIF(p_payload->>'occurredAt', '')::timestamptz, CURRENT_TIMESTAMP),
      channel = v_effective_channel,
      actor_name = COALESCE(NULLIF(p_payload->>'actorName', ''), actor_name),
      summary = v_effective_summary,
      detail_note = COALESCE(NULLIF(p_payload->>'detailNote', ''), detail_note),
      pending_scope_payload_json = NULL,
      idempotency_key = v_idem_key,
      payload_hash = NULLIF(v_payload_hash, '')
    WHERE id = v_draft_id
    RETURNING id INTO v_corr_id;
    PERFORM set_config('v2.confirm_scope_draft','',true);
  ELSE
    v_corr_id := gen_random_uuid();
    v_effective_summary := COALESCE(
      NULLIF(p_payload->>'summary', ''),
      CASE WHEN v_event_type = 'initial_rfq' THEN '首次发询' ELSE '追加/变更询价范围' END
    );
    INSERT INTO correspondence (
      id, project_id, invitation_id, direction, event_type, delivery_status,
      prev_scope_correspondence_id, occurred_at, channel, actor_name,
      summary, detail_note, idempotency_key, payload_hash
    ) VALUES (
      v_corr_id, v_project_id, v_inv_id, 'outbound', v_event_type, 'notified',
      v_inv.current_scope_correspondence_id,
      COALESCE(NULLIF(p_payload->>'occurredAt', '')::timestamptz, CURRENT_TIMESTAMP),
      v_effective_channel,
      NULLIF(p_payload->>'actorName', ''),
      v_effective_summary,
      NULLIF(p_payload->>'detailNote', ''),
      v_idem_key, NULLIF(v_payload_hash, '')
    );
  END IF;

  SELECT COALESCE(array_agg(elem::uuid), ARRAY[]::uuid[]) INTO v_removed_ids
  FROM jsonb_array_elements_text(
    CASE WHEN jsonb_typeof(v_effective_remove) = 'array' THEN v_effective_remove ELSE '[]'::jsonb END
  ) AS elem;

  -- Step A: STRICTLY carry forward previous notified scope items, historical revisions,
  -- custom inquiry_quantity, and frozen snapshot item codes/tree placement!
  IF v_inv.current_scope_correspondence_id IS NOT NULL THEN
    INSERT INTO scope_items (
      project_id, invitation_id, correspondence_id, project_item_id,
      item_requirement_revision_id, source_package_id, source_package_name,
      inquiry_quantity, snapshot_item_code, snapshot_parent_id, snapshot_sort_order, change_kind
    )
    SELECT
      v_project_id, v_inv_id, v_corr_id, si.project_item_id,
      si.item_requirement_revision_id, si.source_package_id, si.source_package_name,
      si.inquiry_quantity, si.snapshot_item_code, si.snapshot_parent_id, si.snapshot_sort_order, 'carried'
    FROM scope_items si
    WHERE si.correspondence_id = v_inv.current_scope_correspondence_id
      AND NOT (si.project_item_id = ANY(v_removed_ids));
  END IF;

  -- Step B: Apply explicitly added or amended items while preserving inquiry_quantity
  IF jsonb_typeof(v_effective_upsert) = 'array' THEN
    FOR v_entry IN SELECT * FROM jsonb_array_elements(v_effective_upsert) LOOP
      v_item_id := (v_entry->>'projectItemId')::uuid;
      v_rev_id := NULLIF(v_entry->>'itemRequirementRevisionId', '')::uuid;
      IF v_rev_id IS NULL THEN
        SELECT current_revision_id INTO v_rev_id
        FROM project_items
        WHERE id = v_item_id AND project_id = v_project_id;
      END IF;
      IF v_rev_id IS NULL THEN
        RAISE EXCEPTION 'MISSING_REVISION: project item % has no requirement revision', v_item_id;
      END IF;

      v_pkg_id := NULLIF(v_entry->>'sourcePackageId', '')::uuid;
      v_pkg_name := NULLIF(v_entry->>'sourcePackageName', '');
      IF v_pkg_id IS NOT NULL AND v_pkg_name IS NULL THEN
        SELECT name INTO v_pkg_name FROM packages WHERE id = v_pkg_id AND project_id = v_project_id;
      END IF;

      UPDATE scope_items
      SET
        item_requirement_revision_id = v_rev_id,
        source_package_id = COALESCE(v_pkg_id, source_package_id),
        source_package_name = COALESCE(v_pkg_name, source_package_name),
        inquiry_quantity = CASE
          WHEN v_entry ? 'inquiryQuantity' THEN NULLIF(TRIM(v_entry->>'inquiryQuantity'), '')
          ELSE inquiry_quantity
        END,
        change_kind = 'amended'
      WHERE correspondence_id = v_corr_id AND project_item_id = v_item_id;

      IF NOT FOUND THEN
        INSERT INTO scope_items (
          project_id, invitation_id, correspondence_id, project_item_id,
          item_requirement_revision_id, source_package_id, source_package_name,
          inquiry_quantity, change_kind
        ) VALUES (
          v_project_id, v_inv_id, v_corr_id, v_item_id,
          v_rev_id, v_pkg_id, v_pkg_name,
          NULLIF(TRIM(v_entry->>'inquiryQuantity'), ''),
          CASE WHEN v_event_type = 'initial_rfq' THEN 'initial' ELSE 'added' END
        );
      END IF;
    END LOOP;
  END IF;

  SELECT COUNT(*) INTO v_final_count FROM scope_items WHERE correspondence_id = v_corr_id;
  IF v_final_count = 0 THEN
    RAISE EXCEPTION 'EMPTY_SCOPE: confirmed scope must contain at least one item';
  END IF;

  IF p_payload ? 'documentLinks' AND jsonb_typeof(p_payload->'documentLinks') = 'array' THEN
    FOR v_doc IN SELECT * FROM jsonb_array_elements(p_payload->'documentLinks') LOOP
      INSERT INTO document_links (project_id, document_id, link_purposes_json, correspondence_id)
      VALUES (
        v_project_id,
        (v_doc->>'documentId')::uuid,
        COALESCE(v_doc->'purposes', '["rfq_outbound"]'::jsonb),
        v_corr_id
      );
    END LOOP;
  END IF;

  UPDATE rfq_invitations
  SET
    current_scope_correspondence_id = v_corr_id,
    status = CASE WHEN p_payload->>'mergedClarification'='true' AND NOT v_was_unissued THEN status WHEN status IN ('draft', 'responded') THEN 'sent_waiting' ELSE status END,
    due_date = COALESCE(NULLIF(p_payload->>'dueDate', ''), due_date),
    lock_version = lock_version + 1
  WHERE id = v_inv_id AND project_id = v_project_id;

  -- If this was the first formal issuance of an R2+ successor invitation, carry unresolved R1 tasks & blockers forward!
  IF v_was_unissued AND v_inv.predecessor_invitation_id IS NOT NULL THEN
    SELECT COALESCE(array_agg(elem::uuid), ARRAY[]::uuid[]) INTO v_carry_ids
    FROM jsonb_array_elements_text(
      CASE WHEN jsonb_typeof(v_carry_json) = 'array' THEN v_carry_json ELSE '[]'::jsonb END
    ) AS elem
    WHERE NULLIF(TRIM(elem), '') IS NOT NULL;

    PERFORM v2_carry_round_tasks(
      v_project_id,
      v_inv.predecessor_invitation_id,
      v_inv_id,
      v_corr_id,
      v_carry_ids,
      NULLIF(p_payload->>'actorId', ''),
      COALESCE(NULLIF(p_payload->>'actorName', ''), v_inv.owner_name),
      v_effective_summary
    );
  END IF;

  v_resp := jsonb_build_object(
    'ok', true, 'replayed', false, 'correspondenceId', v_corr_id,
    'eventType', v_event_type, 'scopeItemCount', v_final_count
  );

  IF v_idem_key IS NOT NULL THEN
    INSERT INTO command_receipts (project_id, command_type, idempotency_key, payload_hash, response_json)
    VALUES (v_project_id, 'confirm_scope_change', v_idem_key, v_payload_hash, v_resp);
  END IF;

  RETURN v_resp;
END;
$$;

CREATE OR REPLACE FUNCTION v2_cmd_clarification_action(p jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER AS $$
DECLARE
 pid uuid:=(p->>'projectId')::uuid;
 iid uuid:=(p->>'invitationId')::uuid;
 rid uuid:=(p->>'requestId')::uuid;
 cid uuid:=gen_random_uuid();
 op text:=p->>'action';
 mode text:=nullif(trim(p->>'channel'),'');
 msg text:=nullif(trim(p->>'summary'),'');
 reply_decision text:=coalesce(nullif(trim(p->>'decision'),''),'pending');
 idem text:=p->>'idempotencyKey';
 inv rfq_invitations%ROWTYPE;
 prev command_receipts%ROWTYPE;
 src correspondence%ROWTYPE;
 issue clarifications%ROWTYPE;
 ids uuid[]:='{}';
 followup_ids uuid[]:='{}';
 x jsonb;
 docid uuid;
 doc_count int;
 verify_docs jsonb:=coalesce(p->'documentIds','[]'::jsonb);
 decision_entry jsonb;
 updates jsonb:=p->'scopeUpdates';
 scope_result jsonb;
 result jsonb;
BEGIN
 SELECT * INTO inv FROM rfq_invitations WHERE id=iid AND project_id=pid FOR UPDATE;
 IF NOT FOUND OR nullif(trim(idem),'') IS NULL THEN RAISE EXCEPTION 'NOT_FOUND: 找不到询价'; END IF;
 SELECT * INTO prev FROM command_receipts WHERE project_id=pid AND command_type='clarify' AND idempotency_key=idem;
 IF FOUND THEN
   IF prev.payload_hash IS DISTINCT FROM p->>'payloadHash' THEN RAISE EXCEPTION 'IDEMPOTENCY_CONFLICT'; END IF;
   IF prev.response_json ? 'scopeUpdates' AND NOT EXISTS (
     SELECT FROM correspondence WHERE id=(prev.response_json->>'id')::uuid AND invitation_id=iid)
     THEN RAISE EXCEPTION 'LOCK_CONFLICT: 该变更函已撤销'; END IF;
   RETURN prev.response_json;
 END IF;
 IF NOT v2_check_invitation_writable(pid,iid) OR inv.lock_version IS DISTINCT FROM (p->>'expectedLockVersion')::int THEN
   RAISE EXCEPTION 'LOCK_CONFLICT: 询价已变更或锁定，请刷新';
 END IF;
 IF op IS NULL OR op NOT IN ('send','reply','end','undo','supplement','verify') THEN RAISE EXCEPTION 'INVALID_ACTION: 操作类型错误'; END IF;
 IF updates IS NOT NULL AND (op<>'send' OR jsonb_typeof(updates)<>'array') THEN
   RAISE EXCEPTION 'INVALID_ACTION: 仅实发时可指定范围更新数组';
 END IF;
 IF op IN ('reply','undo','supplement') THEN
   SELECT * INTO src FROM correspondence WHERE id=rid AND project_id=pid AND invitation_id=iid FOR UPDATE;
   IF NOT FOUND OR src.delivery_status NOT IN ('notified','received') OR
      (op<>'undo' AND (src.direction<>'outbound' OR (src.event_type<>'clarification_out' AND NOT (src.event_type='scope_change' AND EXISTS (
        SELECT FROM command_receipts cr WHERE cr.project_id=pid AND cr.command_type='clarify'
          AND cr.response_json->>'id'=src.id::text AND cr.response_json ? 'scopeUpdates'))))) THEN
      RAISE EXCEPTION 'LOCK_CONFLICT: 请重新选择原澄清';
   END IF;
 END IF;
 IF op='undo' THEN
   IF src.event_type NOT IN ('clarification_in','clarification_out','scope_change')
     OR NOT EXISTS(SELECT 1 FROM command_receipts WHERE project_id=pid AND command_type='clarify'
       AND idempotency_key=src.idempotency_key AND response_json->>'id'=rid::text)
     OR EXISTS(SELECT 1 FROM correspondence WHERE (request_id=rid OR supplement_to=rid)
       AND (src.direction='inbound' OR event_type<>'follow_up' OR direction='inbound'))
     OR EXISTS(SELECT 1 FROM proposal_versions WHERE primary_correspondence_id=rid OR request_id=rid OR based_on_scope_correspondence_id=rid)
     OR EXISTS(SELECT 1 FROM supplier_proposals WHERE invitation_id=iid AND draft_payload_json::text LIKE '%'||rid::text||'%')
     OR EXISTS(SELECT 1 FROM document_links dl JOIN document_links later ON later.document_id=dl.document_id
        WHERE dl.correspondence_id=rid AND later.id<>dl.id AND later.proposal_version_id IS NOT NULL)
     THEN RAISE EXCEPTION 'LOCK_CONFLICT: 这条记录已有后续引用或不支持撤销，请更正原记录'; END IF;

   IF src.event_type='scope_change' THEN
     IF inv.current_scope_correspondence_id IS DISTINCT FROM rid OR src.prev_scope_correspondence_id IS NULL
        OR EXISTS(SELECT FROM command_receipts cr WHERE cr.project_id=pid
          AND cr.command_type IN ('accept_list_change','revoke_list_change_accept')
          AND cr.response_json->>'scopeId'=rid::text)
        OR EXISTS(SELECT FROM correspondence WHERE prev_scope_correspondence_id=rid OR based_on_scope_id=rid
             OR (invitation_id=iid AND pending_scope_payload_json::text LIKE '%'||rid::text||'%'))
        OR NOT EXISTS(SELECT FROM command_receipts WHERE project_id=pid AND command_type='clarify'
          AND idempotency_key=src.idempotency_key AND response_json ? 'scopeUpdates')
       THEN RAISE EXCEPTION 'LOCK_CONFLICT: 已发范围有后续使用或已变化'; END IF;
     UPDATE rfq_invitations SET current_scope_correspondence_id=src.prev_scope_correspondence_id
       WHERE id=iid;
   END IF;
   IF src.direction='outbound' THEN
     SELECT coalesce(array_agg(id), '{}'::uuid[]) INTO followup_ids
       FROM correspondence
       WHERE project_id=pid AND invitation_id=iid AND (request_id=rid OR supplement_to=rid)
         AND event_type='follow_up' AND direction<>'inbound';
     IF cardinality(followup_ids)>0 AND EXISTS(
       SELECT 1 FROM document_links dl JOIN document_links later ON later.document_id=dl.document_id
       WHERE dl.correspondence_id=ANY(followup_ids) AND later.id<>dl.id AND later.proposal_version_id IS NOT NULL
     ) THEN
       RAISE EXCEPTION 'LOCK_CONFLICT: 补充附件已被报价版本引用，不支持撤销';
     END IF;
   END IF;

   FOR issue IN SELECT q.* FROM clarifications q JOIN clarification_refs f ON f.clarification_id=q.id
     WHERE f.correspondence_id=rid ORDER BY q.id FOR UPDATE OF q LOOP
     IF (src.direction='inbound' AND EXISTS(SELECT FROM clarification_refs f
         WHERE f.clarification_id=issue.id AND f.ref_role='inbound_correspondence' AND f.correspondence_id<>rid))
       OR (src.direction='inbound' AND (issue.status<>'replied_pending_verify' AND (issue.status<>'resolved' OR issue.resolved_at IS DISTINCT FROM src.occurred_at)))
       OR (src.direction='outbound' AND issue.status<>'sent')
       OR EXISTS(SELECT 1 FROM clarification_refs f WHERE f.clarification_id=issue.id AND f.id IS NOT NULL
           AND f.correspondence_id<>rid AND NOT (f.correspondence_id = ANY(followup_ids)) AND f._created_at>src._created_at)
     THEN RAISE EXCEPTION 'LOCK_CONFLICT: 原待办已有后续处理'; END IF;
     UPDATE clarifications SET status=CASE WHEN src.direction='inbound' THEN 'sent' ELSE 'open' END,
       resolved_at=NULL,resolved_by=NULL,resolution_note=NULL,
       outbound_summary=CASE WHEN src.direction='inbound' THEN outbound_summary ELSE NULL END,
       supplier_reply_summary=NULL,review_context=review_context-'decision',lock_version=lock_version+1 WHERE id=issue.id;
   END LOOP;

   IF cardinality(followup_ids)>0 THEN
     DELETE FROM clarification_refs WHERE correspondence_id=ANY(followup_ids);
     DELETE FROM document_links WHERE correspondence_id=ANY(followup_ids);
     DELETE FROM correspondence WHERE id=ANY(followup_ids);
   END IF;
   DELETE FROM clarification_refs WHERE correspondence_id=rid;
   DELETE FROM document_links WHERE correspondence_id=rid;
   DELETE FROM correspondence WHERE id=rid;
   cid:=rid;
 ELSE
   IF op='send' AND (inv.current_scope_correspondence_id IS NULL OR inv.status IN ('closed','declined')
      OR EXISTS(SELECT 1 FROM rfq_invitations WHERE predecessor_invitation_id=iid
         AND current_scope_correspondence_id IS NOT NULL AND status NOT IN ('draft','declined'))) THEN
     RAISE EXCEPTION 'LOCK_CONFLICT: 请在已发询价的当前轮次提出澄清';
   END IF;
   FOR x IN SELECT value FROM jsonb_array_elements(p->'issues') ORDER BY value->>'id' LOOP
     SELECT * INTO issue FROM clarifications WHERE id=(x->>'id')::uuid AND project_id=pid
       AND invitation_id=iid AND (scope_kind='supplier' OR op IN ('end','verify')) AND lock_version=(x->>'lockVersion')::int FOR UPDATE;
     IF NOT FOUND OR issue.id=ANY(ids) OR (op<>'supplement' AND issue.status IN ('resolved','accepted_deviation'))
       OR (op='send' AND issue.status<>'open')
       OR (op='reply' AND issue.status NOT IN ('sent','replied_pending_verify'))
       OR (op IN ('reply','supplement') AND NOT EXISTS(
         SELECT 1 FROM clarification_refs WHERE clarification_id=issue.id AND ref_role='outbound_correspondence' AND correspondence_id=rid))
       THEN RAISE EXCEPTION 'LOCK_CONFLICT: 待办已变化或不属于本次澄清'; END IF;
     ids:=array_append(ids,issue.id);
   END LOOP;
   IF op='verify' THEN
     IF cardinality(ids)=0 OR msg IS NULL OR coalesce(p->>'decision','') NOT IN ('satisfied','accepted','mistake','revise')
       THEN RAISE EXCEPTION 'INVALID_REASON: 请写明依据及处理结果'; END IF;
     IF mode IS NOT NULL AND mode NOT IN ('phone','wechat','letter') THEN
       RAISE EXCEPTION 'INVALID_CHANNEL: 核实渠道无效';
     END IF;
     FOR docid IN SELECT DISTINCT value::uuid FROM jsonb_array_elements_text(verify_docs) LOOP
       IF NOT EXISTS(SELECT 1 FROM documents WHERE id=docid AND project_id=pid AND doc_scope='project'
          AND (supplier_id IS NULL OR supplier_id=inv.supplier_id)
          AND coalesce(nullif(trim(storage_path),''),nullif(trim(file_url),'')) IS NOT NULL)
          THEN RAISE EXCEPTION 'INVALID_ATTACHMENT: 请核对核实凭证所属厂家与项目'; END IF;
       INSERT INTO document_links(project_id,document_id,clarification_id,link_purposes_json)
       SELECT pid,docid,k,'["clarification_verify"]'::jsonb FROM unnest(ids) k;
     END LOOP;
     cid:=ids[1];
     decision_entry:=jsonb_build_object(
       'by',p->>'actorId','byName',p->>'actorName','at',current_timestamp,
       'note',msg,'decision',p->>'decision'
     );
     IF mode IS NOT NULL THEN
       decision_entry:=decision_entry || jsonb_build_object('channel',mode);
     END IF;
     IF jsonb_array_length(verify_docs)>0 THEN
       decision_entry:=decision_entry || jsonb_build_object('documentIds',verify_docs);
     END IF;
     UPDATE clarifications SET status=CASE p->>'decision' WHEN 'revise' THEN 'open' WHEN 'accepted' THEN 'accepted_deviation' ELSE 'resolved' END,
       resolved_at=CASE WHEN p->>'decision'<>'revise' THEN current_timestamp END,
       resolved_by=CASE WHEN p->>'decision'<>'revise' THEN p->>'actorId' END,
       review_context=coalesce(review_context,'{}')||jsonb_build_object('decision',p->>'decision',
         'decisions',coalesce(review_context->'decisions','[]')||jsonb_build_array(decision_entry)),
       resolution_note=msg,lock_version=lock_version+1 WHERE id=ANY(ids);
   ELSIF op='end' THEN
     IF cardinality(ids)<>1 OR msg IS NULL THEN RAISE EXCEPTION 'INVALID_REASON: 请写明结束理由'; END IF;
     cid:=ids[1];
     UPDATE clarifications SET status='resolved',resolution_note='手动结束 · '||msg,
       resolved_by=p->>'actorId',resolved_at=current_timestamp,lock_version=lock_version+1 WHERE id=cid;
   ELSE
     doc_count:=coalesce(jsonb_array_length(p->'documentIds'),0);
     IF mode IS NULL OR mode NOT IN ('phone','wechat','letter')
        OR (mode='letter' AND doc_count=0)
        OR (mode='phone' AND msg IS NULL)
        OR (mode='wechat' AND msg IS NULL AND doc_count=0)
       THEN RAISE EXCEPTION 'INVALID_CHANNEL: 电话沟通必须填写要点（附件选填），微信请填写要点或上传附件，正式发函必须上传实际文件'; END IF;
     IF op='reply' AND reply_decision NOT IN ('pending','satisfied')
       THEN RAISE EXCEPTION 'INVALID_ACTION: 澄清回复结论无效'; END IF;
     IF op='reply' AND cardinality(ids)=0 AND EXISTS(SELECT 1 FROM clarification_refs WHERE correspondence_id=rid AND ref_role='outbound_correspondence')
       THEN RAISE EXCEPTION 'LOCK_CONFLICT: 请选择本次办结的待办'; END IF;

     IF updates IS NOT NULL AND jsonb_array_length(updates)>0 THEN
       -- 合并发函只产生一条真实往来。先限制为原范围子集，再复用 0046 的快照继承。
       IF EXISTS(SELECT FROM correspondence WHERE invitation_id=iid AND idempotency_key=idem)
         OR EXISTS(SELECT FROM command_receipts WHERE project_id=pid AND command_type='confirm_scope_change' AND idempotency_key=idem)
         THEN RAISE EXCEPTION 'IDEMPOTENCY_CONFLICT'; END IF;
       PERFORM pi.id FROM project_items pi JOIN jsonb_array_elements(updates) u
         ON pi.id=(u->>'projectItemId')::uuid WHERE pi.project_id=pid ORDER BY pi.id FOR SHARE OF pi NOWAIT;
       IF (SELECT count(DISTINCT pi.id)
           FROM jsonb_array_elements(updates) u
           JOIN scope_items si ON si.correspondence_id=inv.current_scope_correspondence_id
             AND si.project_item_id=(u->>'projectItemId')::uuid AND si.invitation_id=iid
           JOIN project_items pi ON pi.id=si.project_item_id AND pi.project_id=pid
             AND pi.status='active' AND pi.current_revision_id=(u->>'itemRequirementRevisionId')::uuid
           WHERE (u-ARRAY['projectItemId','itemRequirementRevisionId','inquiryQuantity'])='{}'
             AND (NOT (u ? 'inquiryQuantity') OR (jsonb_typeof(u->'inquiryQuantity')='string'
             AND nullif(btrim(u->>'inquiryQuantity'),'') IS NOT NULL))) <> jsonb_array_length(updates)
         THEN RAISE EXCEPTION 'LOCK_CONFLICT: 请核对本厂已询设备、修订及询价数量'; END IF;
       scope_result:=v2_cmd_confirm_scope_change(jsonb_build_object(
         'projectId',pid,'invitationId',iid,'expectedLockVersion',inv.lock_version,
         'expectedPrevScopeId',inv.current_scope_correspondence_id,'mergedClarification',true,'upsertItems',updates,
         'summary',coalesce(msg,'我方发出澄清及范围变更'),'channel',mode,'actorName',p->>'actorName',
         'idempotencyKey',idem,'payloadHash',p->>'payloadHash'));
       cid:=(scope_result->>'correspondenceId')::uuid;
       IF (scope_result->>'replayed')::boolean THEN RAISE EXCEPTION 'IDEMPOTENCY_CONFLICT'; END IF;
     ELSE
       INSERT INTO correspondence(id,project_id,invitation_id,direction,event_type,delivery_status,occurred_at,
         channel,actor_name,summary,request_id,idempotency_key,payload_hash)
       VALUES(cid,pid,iid,CASE op WHEN 'send' THEN 'outbound' WHEN 'reply' THEN 'inbound' ELSE 'internal_note' END,
         CASE op WHEN 'send' THEN 'clarification_out' WHEN 'reply' THEN 'clarification_in' ELSE 'follow_up' END,
         CASE WHEN op='reply' THEN 'received' ELSE 'notified' END,current_timestamp,mode,p->>'actorName',
         coalesce(msg,CASE op WHEN 'send' THEN '我方提出澄清' WHEN 'reply' THEN '厂家答复' ELSE '补充沟通凭证' END),
         CASE WHEN op<>'send' THEN rid END,idem,p->>'payloadHash');
     END IF;
     FOR docid IN SELECT DISTINCT value::uuid FROM jsonb_array_elements_text(coalesce(p->'documentIds','[]'::jsonb)) LOOP
       IF NOT EXISTS(SELECT 1 FROM documents WHERE id=docid AND project_id=pid AND doc_scope='project'
          AND (supplier_id IS NULL OR supplier_id=inv.supplier_id)
          AND coalesce(nullif(trim(storage_path),''),nullif(trim(file_url),'')) IS NOT NULL)
          THEN RAISE EXCEPTION 'INVALID_ATTACHMENT: 请核对文件类型、所属厂家与项目'; END IF;
       INSERT INTO document_links(project_id,document_id,correspondence_id,link_purposes_json)
          VALUES(pid,docid,cid,'["clarification_letter"]'::jsonb);
     END LOOP;
     IF op='send' THEN
       FOR x IN SELECT value FROM jsonb_array_elements(coalesce(p->'newQuestions','[]'::jsonb)) LOOP
         IF nullif(trim(x#>>'{}'),'') IS NULL THEN RAISE EXCEPTION 'INVALID_QUESTION: 问题不能为空'; END IF;
         INSERT INTO clarifications(project_id,invitation_id,issue_type,question,status,owner_user_id,owner_name)
           VALUES(pid,iid,'technical',x#>>'{}','open',p->>'actorId',p->>'actorName') RETURNING * INTO issue;
         ids:=array_append(ids,issue.id);
       END LOOP;
       UPDATE clarifications SET status='sent',outbound_summary=msg,lock_version=lock_version+1 WHERE id=ANY(ids);
     ELSIF op='reply' AND reply_decision='pending' THEN
       UPDATE clarifications SET status='replied_pending_verify',supplier_reply_summary=msg,
         resolution_note=NULL,resolved_at=NULL,resolved_by=NULL,lock_version=lock_version+1 WHERE id=ANY(ids);
     ELSIF op='reply' AND reply_decision='satisfied' THEN
       UPDATE clarifications SET status='resolved',supplier_reply_summary=msg,
         review_context=CASE WHEN review_context ? 'issueKey' THEN review_context||jsonb_build_object('decision','satisfied') ELSE review_context END,
         resolution_note=coalesce(msg,'按本次回件办结'),resolved_at=current_timestamp,resolved_by=p->>'actorId',
         lock_version=lock_version+1 WHERE id=ANY(ids);
     END IF;
     IF op IN ('send','reply') THEN
       INSERT INTO clarification_refs(project_id,invitation_id,clarification_id,ref_role,correspondence_id)
       SELECT pid,iid,k,CASE WHEN op='send' THEN 'outbound_correspondence' ELSE 'inbound_correspondence' END,cid FROM unnest(ids) k;
     END IF;
   END IF;
 END IF;
 result:=jsonb_build_object('id',cid);
 IF scope_result IS NULL THEN
   UPDATE rfq_invitations SET lock_version=lock_version+1 WHERE id=iid;
 ELSE
   result:=result||jsonb_build_object('scopeUpdates',updates);
 END IF;
 INSERT INTO command_receipts(project_id,command_type,idempotency_key,payload_hash,response_json)
 VALUES(pid,'clarify',idem,p->>'payloadHash',result);
 RETURN result;
END $$;

CREATE OR REPLACE FUNCTION v2_check_publication_documents(vid uuid,p jsonb)
RETURNS void LANGUAGE plpgsql SECURITY INVOKER AS $$
DECLARE
 v proposal_versions%ROWTYPE; prev proposal_versions%ROWTYPE;
 origins jsonb; fresh text[]; purposes text[]; had_tech boolean; scope_changed boolean;
 before_dims jsonb; after_dims jsonb;
BEGIN
 SELECT * INTO STRICT v FROM proposal_versions WHERE id=vid;
 SELECT * INTO prev FROM proposal_versions WHERE proposal_id=v.proposal_id AND id=CASE WHEN v.entry_revision>1
   THEN (p->>'baseVersionId')::uuid ELSE v.previous_version_id END;
 -- Manual first entries without a separate receipt remain supported.
 IF v.primary_correspondence_id IS NULL AND v.supplier_version_no=1 AND NOT (p ? 'receipt') THEN
   IF EXISTS(SELECT FROM document_links dl JOIN documents d ON d.id=dl.document_id
      JOIN rfq_invitations i ON i.id=v.invitation_id WHERE dl.proposal_version_id=vid
      AND (d.project_id IS DISTINCT FROM v.project_id OR NOT d.contains_price OR d.supplier_id<>i.supplier_id))
     THEN RAISE EXCEPTION 'LOCK_CONFLICT: 原件与项目或厂家不符'; END IF;
   RETURN;
 END IF;
 origins:=v2_quote_document_origins(v.proposal_id,v.primary_correspondence_id,prev.id,p->'documentLinks');
 IF EXISTS (SELECT FROM quote_lines l WHERE l.proposal_version_id=vid AND l.source_document_id IS NOT NULL
    AND NOT EXISTS(SELECT FROM document_links dl WHERE dl.proposal_version_id=vid AND dl.document_id=l.source_document_id))
   THEN RAISE EXCEPTION 'LOCK_CONFLICT: 报价行引用了本版之外的原件'; END IF;
 IF v.entry_revision>1 THEN RETURN; END IF;
 SELECT EXISTS(SELECT FROM document_links WHERE proposal_version_id=prev.id AND link_purposes_json ? 'tech_agreement') INTO had_tech;
 SELECT event_type='scope_change' AND prev.based_on_scope_correspondence_id IS DISTINCT FROM id INTO scope_changed
   FROM correspondence WHERE id=v.based_on_scope_correspondence_id;
 IF prev.id IS NULL AND NOT scope_changed THEN RETURN; END IF;
 SELECT coalesce(array_agg(purpose),'{}'),coalesce(array_agg(purpose) FILTER (WHERE o->>'origin'='received'
   AND d.content_sha256 ~ '^[0-9a-fA-F]{64}$' AND d.file_size>0 AND nullif(btrim(d.storage_path),'') IS NOT NULL
   AND NOT EXISTS (SELECT FROM proposal_versions h JOIN document_links dl ON dl.proposal_version_id=h.id
     JOIN documents old ON old.id=dl.document_id
     WHERE h.proposal_id=v.proposal_id AND h.supplier_version_no<v.supplier_version_no
       AND lower(old.content_sha256)=lower(d.content_sha256) AND dl.link_purposes_json ? purpose)), '{}')
 INTO purposes,fresh FROM jsonb_array_elements(origins) o CROSS JOIN LATERAL jsonb_array_elements_text(o->'purposes') q(purpose)
 JOIN documents d ON d.id=(o->>'documentId')::uuid;
 -- 沿用须来自同方案直接前版、用途一致，且下方技术维度逐值相同。
 IF scope_changed AND (NOT ('quote'=ANY(fresh)) OR
   ((had_tech OR 'tech_agreement'=ANY(purposes)) AND NOT ('tech_agreement'=ANY(fresh))
     AND NOT EXISTS (SELECT FROM jsonb_array_elements(origins) o
       WHERE o->>'origin'='carried' AND o->>'fromVersionId'=prev.id::text AND o->'purposes' ? 'tech_agreement'))) THEN
   RAISE EXCEPTION 'LOCK_CONFLICT: 修正范围后须补新报价及对应技术协议，沿用请挂接前版有效协议';
 ELSIF NOT (fresh && ARRAY['quote','tech_agreement']) OR NOT ('quote'=ANY(purposes))
     OR (had_tech AND NOT ('tech_agreement'=ANY(purposes))) THEN
   RAISE EXCEPTION 'LOCK_CONFLICT: 请补修正件并勾选仍有效的原件，未收齐可暂存';
 END IF;
 IF prev.id IS NOT NULL AND (NOT ('quote'=ANY(fresh)) OR (had_tech AND NOT ('tech_agreement'=ANY(fresh)))) THEN
   before_dims:=v2_version_dimensions(prev.id); after_dims:=v2_version_dimensions(vid);
   IF NOT ('quote'=ANY(fresh)) AND before_dims->'price' IS DISTINCT FROM after_dims->'price'
     THEN RAISE EXCEPTION 'LOCK_CONFLICT: 报价明细、条款或金额有变化，请补新报价单'; END IF;
   IF NOT ('tech_agreement'=ANY(fresh)) AND before_dims->'tech' IS DISTINCT FROM after_dims->'tech'
     THEN RAISE EXCEPTION 'LOCK_CONFLICT: 厂家规格或技术说明有变化，请补新技术协议'; END IF;
 END IF;
END $$;

-- 已选定原件只能追加厂家新版，不允许用内部更正替换定标依据。
CREATE OR REPLACE FUNCTION v2_cmd_publish_with_specs(p jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER AS $$
BEGIN
 IF p->>'publishMode'='internal_revision' AND EXISTS (
   SELECT FROM purchase_awards a WHERE a.project_id=(p->>'projectId')::uuid
     AND a.version_id=(p->>'baseVersionId')::uuid AND a.withdrawn_at IS NULL)
   AND NOT EXISTS(SELECT FROM proposal_versions WHERE proposal_id=(p->>'proposalId')::uuid AND idempotency_key=p->>'idempotencyKey')
 THEN RAISE EXCEPTION 'LOCK_CONFLICT: 该询价已锁定，请先解锁'; END IF;
 RETURN v2_cmd_publish_checked(p);
END $$;

CREATE OR REPLACE FUNCTION v2_cmd_publish_receipt(p jsonb, preview boolean DEFAULT false)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER AS $$
DECLARE
  pid uuid := (p->>'projectId')::uuid;
  sid uuid := (p->>'proposalId')::uuid;
  inv rfq_invitations%ROWTYPE;
  prop supplier_proposals%ROWTYPE;
  pack jsonb := p->'receipt';
  result jsonb;
  vid uuid;
  mapped jsonb;
  item jsonb;
  doc documents%ROWTYPE;
  ctx jsonb;
  old clarifications%ROWTYPE;
  resolved_old clarifications%ROWTYPE;
  qid uuid;
  tasks jsonb := '{}';
  affected jsonb;
  codes jsonb;
  lines jsonb;
  resolved_scope_kind text;
  resolved_issue_type text;
BEGIN
  SELECT i.* INTO STRICT inv FROM rfq_invitations i JOIN supplier_proposals s ON s.invitation_id = i.id
  WHERE s.id = sid AND i.project_id = pid FOR UPDATE OF i;
  SELECT * INTO STRICT prop FROM supplier_proposals WHERE id = sid AND project_id = pid FOR UPDATE;
  IF EXISTS(SELECT 1 FROM proposal_versions WHERE proposal_id = sid AND idempotency_key = p->>'idempotencyKey') THEN
    result := v2_cmd_publish_with_specs(p);
    RETURN result || jsonb_build_object('issueTasks', COALESCE((SELECT sheet->'issueTasks' FROM agreement_reviews WHERE version_id = (result->>'versionId')::uuid), '{}'::jsonb));
  END IF;
  IF inv.lock_version IS DISTINCT FROM (pack->>'invitationLock')::integer
     OR NOT v2_check_invitation_writable(pid, inv.id, sid) OR prop.draft_payload_json IS NOT NULL OR prop.status <> 'active'
     OR (p->>'publishMode' = 'internal_revision' AND (prop.latest_version_id IS NULL OR
        prop.latest_version_id IS DISTINCT FROM (p->>'baseVersionId')::uuid)) THEN
    RAISE EXCEPTION 'LOCK_CONFLICT: 询价有更新、草稿或已锁定，请重新核对';
  END IF;
  IF NOT EXISTS(SELECT 1 FROM correspondence c WHERE c.id = (p->>'primaryCorrespondenceId')::uuid
    AND c.invitation_id = inv.id AND c.direction = 'inbound' AND c.delivery_status = 'received'
    AND c.supplement_to IS NULL AND (c.target_proposal_id IS NULL OR c.target_proposal_id = sid)
    AND ((p->>'publishMode' = 'internal_revision' AND EXISTS(SELECT FROM proposal_versions v
        WHERE v.id = prop.latest_version_id AND v.primary_correspondence_id = c.id))
      OR c.request_id IS NOT DISTINCT FROM (p->>'requestId')::uuid)) THEN
    RAISE EXCEPTION 'LOCK_CONFLICT: 缺少对应的厂家来件';
  END IF;
  IF NOT EXISTS(SELECT 1 FROM correspondence WHERE invitation_id = inv.id AND direction = 'outbound'
     AND delivery_status = 'notified' AND id = (p->>'basedOnScopeCorrespondenceId')::uuid)
     OR (p->>'publishMode' = 'internal_revision' AND NOT EXISTS(SELECT 1 FROM proposal_versions v
       WHERE v.id = prop.latest_version_id AND v.based_on_scope_correspondence_id = (p->>'basedOnScopeCorrespondenceId')::uuid))
  THEN RAISE EXCEPTION 'LOCK_CONFLICT: 发函快照不匹配'; END IF;
  IF EXISTS(
    SELECT 1 FROM jsonb_array_elements(pack->'origins') o
    JOIN jsonb_array_elements(p->'lines') l ON l->>'lineNo' = o->>'lineNo'
    LEFT JOIN project_items pi ON pi.project_id = pid AND pi.id = (l#>>'{itemLinks,0,projectItemId}')::uuid
    LEFT JOIN scope_items si ON si.correspondence_id = (p->>'basedOnScopeCorrespondenceId')::uuid AND si.project_item_id = pi.id
    WHERE o->>'kind' IN ('matched', 'reviewed', 'allocated', 'zero', 'reference') AND (
      si.id IS NULL
      OR (
        CASE WHEN o->>'kind' = 'reviewed'
          THEN NOT (
            regexp_replace(COALESCE(o#>>'{review,code}', o#>>'{allocation,code}', o#>>'{supplement,code}', o->>'code'), '[[:space:]]', '', 'g')
            IN (COALESCE(NULLIF(TRIM(si.snapshot_item_code), ''), pi.item_code), pi.item_code)
          )
          ELSE COALESCE(NULLIF(TRIM(si.snapshot_item_code), ''), pi.item_code)
               IS DISTINCT FROM regexp_replace(COALESCE(o#>>'{review,code}', o#>>'{allocation,code}', o#>>'{supplement,code}', o->>'code'), '[[:space:]]', '', 'g')
        END
      )
      OR (o->>'kind' = 'reviewed' AND (si.item_requirement_revision_id IS DISTINCT FROM (o#>>'{review,sentRevisionId}')::uuid
        OR pi.current_revision_id IS DISTINCT FROM (o#>>'{review,currentRevisionId}')::uuid))
      OR (l->>'deviationLevel' = 'major_deviation' AND si.item_requirement_revision_id IS DISTINCT FROM (o#>>'{difference,revisionId}')::uuid))
  ) THEN RAISE EXCEPTION 'LOCK_CONFLICT: 厂家原编号、发函修订与设备不一致'; END IF;
  IF EXISTS(SELECT 1 FROM jsonb_array_elements(pack->'origins') o
    JOIN scope_items si ON si.correspondence_id = (p->>'basedOnScopeCorrespondenceId')::uuid
    JOIN project_items pi ON pi.project_id = pid AND pi.id = si.project_item_id
    WHERE pi.status = 'active'
      AND COALESCE(NULLIF(TRIM(si.snapshot_item_code), ''), pi.item_code) = regexp_replace(COALESCE(o->>'code', o#>>'{supplement,code}'), '[[:space:]]', '', 'g')
      AND o->>'kind' IN ('extra', 'previous', 'fee', 'allocated', 'reviewed'))
  THEN RAISE EXCEPTION 'LOCK_CONFLICT: 已有完整发函编号，不能丢弃设备对应关系'; END IF;
  IF EXISTS(SELECT FROM jsonb_array_elements(p->'documentLinks') l FULL JOIN jsonb_array_elements(pack->'documents') f
     ON l->>'documentId' = f->>'id' WHERE f IS NULL OR l IS NULL)
  THEN RAISE EXCEPTION 'LOCK_CONFLICT: 原件清单与挂接不一致'; END IF;
  FOR item IN SELECT value FROM jsonb_array_elements(pack->'documents') LOOP
    SELECT * INTO doc FROM documents WHERE project_id = pid AND id = (item->>'id')::uuid FOR SHARE;
    IF NOT FOUND OR doc.contains_price IS NOT TRUE OR doc.content_sha256 IS DISTINCT FROM item->>'sha256'
      OR NULLIF(TRIM(COALESCE(doc.storage_path, '')), '') IS NULL
      OR doc.file_size IS NULL OR doc.file_size <= 0
      OR (doc.supplier_id IS NOT NULL AND doc.supplier_id <> inv.supplier_id)
      OR (lower(doc.file_ext) IN ('doc', 'docx') AND (item->>'pages')::integer > 0 AND NOT EXISTS(
         SELECT 1 FROM review_previews rp WHERE rp.document_id = doc.id AND rp.source_sha256 = doc.content_sha256
         AND rp.page_count = (item->>'pages')::integer)) THEN
        RAISE EXCEPTION 'LOCK_CONFLICT: 原件未完成可信存储、来件关联或分页副本与核对清单不一致';
    END IF;
  END LOOP;

  BEGIN
    result := v2_cmd_publish_with_specs(p);
    IF COALESCE((result->>'replayed')::boolean, false) THEN RETURN result; END IF;
    vid := (result->>'versionId')::uuid;
    SELECT jsonb_object_agg(line_no::text, id) INTO mapped FROM quote_lines WHERE proposal_version_id = vid AND project_id = pid;
    INSERT INTO agreement_reviews(project_id, version_id, sheet)
    SELECT pid, vid, jsonb_build_object(
      'origins', (SELECT jsonb_object_agg(mapped->>(r->>'lineNo'), r - 'lineNo') FROM jsonb_array_elements(pack->'origins') r),
      'fields', COALESCE((SELECT jsonb_agg((f - 'lineNo') || jsonb_build_object('lineId', COALESCE(mapped->>(f->>'lineNo'), ''))) FROM jsonb_array_elements(COALESCE(pack->'fields', '[]'::jsonb)) f), '[]'::jsonb),
      'suggestions', COALESCE((SELECT jsonb_agg((s - 'lineNo') || jsonb_build_object('lineId', mapped->>(s->>'lineNo'))) FROM jsonb_array_elements(COALESCE(pack->'suggestions', '[]'::jsonb)) s), '[]'::jsonb)
    );
    FOR item IN SELECT value FROM jsonb_array_elements(COALESCE(pack->'issues', '[]'::jsonb)) LOOP
      SELECT COALESCE(jsonb_agg(pi.id ORDER BY COALESCE(NULLIF(TRIM(si.snapshot_item_code), ''), pi.item_code)), '[]'),
             COALESCE(jsonb_agg(COALESCE(NULLIF(TRIM(si.snapshot_item_code), ''), pi.item_code) ORDER BY COALESCE(NULLIF(TRIM(si.snapshot_item_code), ''), pi.item_code)), '[]')
      INTO affected, codes
      FROM project_items pi JOIN scope_items si ON si.project_item_id = pi.id
      WHERE pi.project_id = pid AND si.correspondence_id = (p->>'basedOnScopeCorrespondenceId')::uuid
        AND item->'itemIds' ? pi.id::text;
      SELECT COALESCE(jsonb_agg(mapped->n ORDER BY ord), '[]') INTO lines
        FROM jsonb_array_elements_text(item->'lineNos') WITH ORDINALITY x(n, ord);
      IF EXISTS(SELECT 1 FROM jsonb_array_elements(lines) x WHERE x = 'null'::jsonb)
        OR tasks ? (item->>'issueKey') THEN RAISE EXCEPTION 'LOCK_CONFLICT: 报价行或问题重复'; END IF;
      IF jsonb_array_length(affected) <> jsonb_array_length(item->'itemIds')
         THEN RAISE EXCEPTION 'LOCK_CONFLICT: 问题涉及非本轮发函设备'; END IF;
      resolved_scope_kind := COALESCE(
        NULLIF(TRIM(item->>'scopeKind'), ''),
        CASE WHEN item->>'kind' = 'internal' THEN 'internal_decision' ELSE 'supplier' END
      );
      IF resolved_scope_kind NOT IN ('supplier', 'design_institute', 'internal_decision') THEN
        RAISE EXCEPTION 'INVALID_ACTION: 问题责任方 scopeKind 无效';
      END IF;
      resolved_issue_type := CASE resolved_scope_kind
        WHEN 'design_institute' THEN 'design_verify'
        WHEN 'internal_decision' THEN 'owner_decision'
        ELSE 'technical'
      END;
      ctx := (item - 'lineNos' - 'question') || jsonb_build_object('proposalId', sid, 'versionId', vid,
        'itemCodes', codes, 'lineIds', lines, 'lineId', lines->0);
      SELECT * INTO old FROM clarifications
      WHERE project_id = pid AND invitation_id = inv.id
        AND (review_context->>'proposalId' = sid::text OR NULLIF(review_context->>'proposalId', '') IS NULL)
        AND review_context->>'issueKey' = item->>'issueKey'
      ORDER BY (review_context->>'proposalId' = sid::text) DESC, _created_at DESC
      LIMIT 1 FOR UPDATE;
      -- 已定标时的原问题保留原文，本版另开问题并用 previousIssueId 追溯。
      IF FOUND AND old.status NOT IN ('resolved', 'accepted_deviation')
         AND NOT EXISTS (SELECT FROM purchase_awards a WHERE a.invitation_id=inv.id
           AND a.withdrawn_at IS NULL AND old._created_at<=a.decided_at::timestamptz(3)) THEN
        IF old.scope_kind IS DISTINCT FROM resolved_scope_kind
           OR NOT ((old.review_context->'itemIds') @> affected AND affected @> (old.review_context->'itemIds'))
           OR (old.status <> 'open' AND old.review_context->>'blocking' = 'true' AND item->>'blocking' IS DISTINCT FROM 'true') THEN
          RAISE EXCEPTION 'LOCK_CONFLICT: 已跟进的问题不能静默改变责任方或设备';
        END IF;
        qid := old.id;
        -- Preserve cross-round carry lineage if upgrading an invitation-level carried task
        IF old.review_context ? 'carriedFromClarificationId' THEN
          ctx := ctx || jsonb_build_object(
            'carriedFromClarificationId', old.review_context->'carriedFromClarificationId',
            'carriedFromInvitationId', old.review_context->'carriedFromInvitationId',
            'carriedFromRoundNo', old.review_context->'carriedFromRoundNo'
          );
        END IF;
        UPDATE clarifications SET review_context = ctx || jsonb_build_object('history',
          COALESCE(old.review_context->'history', '[]') || jsonb_build_array((old.review_context - 'history') ||
            jsonb_build_object('question', old.question, 'status', old.status))),
          question = CASE WHEN old.status = 'open' THEN item->>'question' ELSE old.question END,
          source_document_id = (item#>>'{pins,0,documentId}')::uuid,
          source_page_ref = 'P.' || (item#>>'{pins,0,page}'),
          lock_version = lock_version + 1
        WHERE id = qid;
      ELSIF FOUND
        AND (
          old.status = 'accepted_deviation'
          OR (old.status = 'resolved' AND old.review_context->>'decision' = 'mistake')
        )
        AND NULLIF(BTRIM(COALESCE(item->>'reopenReason', '')), '') IS NULL THEN
        -- Guard against resurrecting human-dismissed (`mistake`) or human-accepted (`accepted_deviation`)
        -- issues when re-reviewing a subsequent version without explicit worsening (`reopenReason`).
        qid := old.id;
      ELSE
        IF old.id IS NOT NULL THEN ctx := ctx || jsonb_build_object('previousIssueId', old.id); END IF;
        INSERT INTO clarifications(project_id, invitation_id, scope_kind, issue_type, question, status,
          owner_user_id, owner_name, source_document_id, source_page_ref, review_context)
        VALUES(pid, inv.id, resolved_scope_kind, resolved_issue_type,
          item->>'question', 'open', p->>'actorId', p->>'actorName',
          (item#>>'{pins,0,documentId}')::uuid, 'P.' || (item#>>'{pins,0,page}'), ctx)
        RETURNING id INTO qid;
        INSERT INTO clarification_refs(project_id, invitation_id, clarification_id, ref_role, project_item_id)
          SELECT pid, inv.id, qid, 'target_item', x::uuid FROM jsonb_array_elements_text(affected) x;
      END IF;
      INSERT INTO clarification_refs(project_id, invitation_id, clarification_id, ref_role, proposal_version_id)
        VALUES(pid, inv.id, qid, 'raised_on_version', vid)
        ON CONFLICT DO NOTHING;
      tasks := tasks || jsonb_build_object(item->>'issueKey', qid);
    END LOOP;

    -- Symmetric auto-resolve for standalone out-of-list clarifications:
    -- Requires BOTH explicit trigger (answered / replied / voluntary revision) AND proof that
    -- the old out-of-list row(s) were physically removed from the new version.
    IF COALESCE(p->>'publishMode', 'new_supplier_version') <> 'internal_revision' THEN
      FOR resolved_old IN
        SELECT q.*
        FROM clarifications q
        WHERE q.project_id = pid
          AND q.invitation_id = inv.id
          AND NOT EXISTS (SELECT FROM purchase_awards a WHERE a.invitation_id=inv.id
            AND a.withdrawn_at IS NULL AND q._created_at<=a.decided_at::timestamptz(3))
          AND q.review_context->>'proposalId' = sid::text
          AND q.status NOT IN ('resolved', 'accepted_deviation')
          AND COALESCE(q.review_context->>'wholeOffer', 'false') <> 'true'
          AND COALESCE(jsonb_array_length(q.review_context->'itemIds'), 0) = 0
          AND jsonb_array_length(COALESCE(q.review_context->'lineIds', '[]'::jsonb)) > 0
          AND NOT (tasks ? COALESCE(q.review_context->>'issueKey', ''))
          AND EXISTS (
            SELECT 1 FROM agreement_reviews ar
            WHERE ar.project_id = pid
              AND ar.version_id::text = q.review_context->>'versionId'
              AND NOT EXISTS (
                SELECT 1 FROM jsonb_array_elements_text(q.review_context->'lineIds') lid
                WHERE COALESCE(ar.sheet#>ARRAY['origins', lid]->>'kind', '') NOT IN ('extra', 'previous')
                   OR (ar.sheet#>ARRAY['origins', lid] ? 'groupCodes')
                   OR (ar.sheet#>ARRAY['origins', lid] ? 'parentLineNo')
                   OR (ar.sheet#>ARRAY['origins', lid] ? 'accessoryParentCode')
              )
          )
          AND (
            q.status = 'replied_pending_verify'
            OR COALESCE(p->'answeredClarificationIds', '[]'::jsonb) ? q.id::text
            OR EXISTS (
              SELECT 1 FROM clarification_refs cr
              WHERE cr.clarification_id = q.id
                AND cr.correspondence_id = (p->>'primaryCorrespondenceId')::uuid
            )
            OR COALESCE(p->>'triggerType', '') = 'supplier_voluntary_revision'
          )
          AND NOT EXISTS (
            SELECT 1
            FROM agreement_reviews ar_old
            JOIN jsonb_array_elements_text(q.review_context->'lineIds') old_lid ON true
            LEFT JOIN quote_lines ql_old ON ql_old.id::text = old_lid AND ql_old.project_id = pid
            JOIN jsonb_array_elements(COALESCE(pack->'origins', '[]'::jsonb)) o_new ON true
            LEFT JOIN jsonb_array_elements(COALESCE(p->'lines', '[]'::jsonb)) l_new ON l_new->>'lineNo' = o_new->>'lineNo'
            WHERE ar_old.project_id = pid
              AND ar_old.version_id::text = q.review_context->>'versionId'
              AND o_new->>'kind' IN ('extra', 'previous')
              AND NOT (o_new ? 'groupCodes')
              AND NOT (o_new ? 'parentLineNo')
              AND NOT (o_new ? 'accessoryParentCode')
              AND (
                (
                  NULLIF(regexp_replace(COALESCE(ar_old.sheet#>ARRAY['origins', old_lid]->>'code', ''), '[[:space:]]', '', 'g'), '') IS NOT NULL
                  AND NULLIF(regexp_replace(COALESCE(ar_old.sheet#>ARRAY['origins', old_lid]->>'code', ''), '[[:space:]]', '', 'g'), '')
                      = NULLIF(regexp_replace(COALESCE(o_new->>'code', ''), '[[:space:]]', '', 'g'), '')
                )
                OR (
                  NULLIF(regexp_replace(COALESCE(ar_old.sheet#>ARRAY['origins', old_lid]->>'code', ''), '[[:space:]]', '', 'g'), '') IS NULL
                  AND NULLIF(regexp_replace(COALESCE(ql_old.supplier_item_name, ''), '[[:space:]]', '', 'g'), '') IS NOT NULL
                  AND NULLIF(regexp_replace(COALESCE(ql_old.supplier_item_name, ''), '[[:space:]]', '', 'g'), '')
                      = NULLIF(regexp_replace(COALESCE(l_new->>'supplierItemName', ''), '[[:space:]]', '', 'g'), '')
                )
              )
          )
        FOR UPDATE OF q
      LOOP
        UPDATE clarifications
        SET status = 'resolved',
            resolved_at = current_timestamp,
            resolved_by = p->>'actorId',
            resolution_note = COALESCE(NULLIF(resolution_note, ''), '经核实厂家新版报价已剔除该清单外另报项'),
            review_context = COALESCE(review_context, '{}'::jsonb) || jsonb_build_object('decision', 'satisfied'),
            lock_version = lock_version + 1
        WHERE id = resolved_old.id;

        INSERT INTO clarification_refs(project_id, invitation_id, clarification_id, ref_role, proposal_version_id)
        VALUES(pid, inv.id, resolved_old.id, 'replied_by_version', vid)
        ON CONFLICT DO NOTHING;
      END LOOP;
    END IF;

    IF pack ? 'issues' THEN
      UPDATE agreement_reviews SET sheet = sheet || jsonb_build_object('issueTasks', tasks, 'mode', 'performance')
        WHERE version_id = vid;
      UPDATE rfq_invitations SET lock_version = lock_version + 1 WHERE id = inv.id;
      result := result || jsonb_build_object('issueTasks', tasks);
    END IF;
    IF preview THEN RAISE SQLSTATE 'ZP001'; END IF;
  EXCEPTION WHEN SQLSTATE 'ZP001' THEN
    RETURN (result - 'versionId') || jsonb_build_object('preview', true);
  END;
  RETURN result;
END $$;

CREATE OR REPLACE FUNCTION v2_cmd_verified_publish(p jsonb, proof jsonb, preview boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER AS $$
DECLARE
  pid uuid := (p->>'projectId')::uuid;
  sid uuid := (p->>'proposalId')::uuid;
  result jsonb;
  reg command_receipts%ROWTYPE;
  status_text text := 'unregistered';
  v proposal_versions%ROWTYPE;
  origins jsonb;
BEGIN
  IF preview IS NULL OR proof IS NULL OR nullif(btrim(p->>'actorId'), '') IS NULL
     OR proof->>'actorId' IS DISTINCT FROM p->>'actorId'
     OR NOT (v2_rls_is_trusted_service_caller() OR (v2_rls_can_write_price(pid) AND v2_rls_uid() = p->>'actorId')) THEN
    RAISE EXCEPTION 'LOCK_CONFLICT: 缺少提交身份或预演标识';
  END IF;
  PERFORM 1 FROM rfq_invitations i JOIN supplier_proposals sp ON sp.invitation_id = i.id
    WHERE sp.id = sid AND sp.project_id = pid FOR UPDATE OF i;
  -- Symmetric gate: only exempt standalone out-of-list blocking clarifications when BOTH
  -- answered/triggered AND the out-of-list row was physically removed in the new version.
  IF NOT EXISTS (SELECT FROM proposal_versions WHERE proposal_id = sid AND idempotency_key = p->>'idempotencyKey')
    AND EXISTS (SELECT FROM clarifications q WHERE q.project_id = pid AND q.review_context->>'proposalId' = sid::text
      AND q.status NOT IN ('resolved', 'accepted_deviation') AND q.review_context->>'blocking' = 'true'
      AND q.review_context ? 'issueKey' AND coalesce(q.review_context->>'wholeOffer', 'false') <> 'true'
      AND jsonb_array_length(q.review_context->'lineIds') > 0
      AND coalesce(jsonb_array_length(q.review_context->'itemIds'), 0) = 0
      AND NOT EXISTS (SELECT FROM jsonb_array_elements(p#>'{receipt,issues}') issue
         WHERE issue->>'issueKey' = q.review_context->>'issueKey' AND issue->>'blocking' = 'true'
           AND jsonb_array_length(issue->'lineNos') > 0)
      AND NOT (
        COALESCE(p->>'publishMode', 'new_supplier_version') <> 'internal_revision'
        AND EXISTS (
          SELECT 1 FROM agreement_reviews ar
          WHERE ar.project_id = pid
            AND ar.version_id::text = q.review_context->>'versionId'
            AND NOT EXISTS (
              SELECT 1 FROM jsonb_array_elements_text(q.review_context->'lineIds') lid
              WHERE COALESCE(ar.sheet#>ARRAY['origins', lid]->>'kind', '') NOT IN ('extra', 'previous')
                 OR (ar.sheet#>ARRAY['origins', lid] ? 'groupCodes')
                 OR (ar.sheet#>ARRAY['origins', lid] ? 'parentLineNo')
                 OR (ar.sheet#>ARRAY['origins', lid] ? 'accessoryParentCode')
            )
        )
        AND (
          q.status = 'replied_pending_verify'
          OR COALESCE(p->'answeredClarificationIds', '[]'::jsonb) ? q.id::text
          OR EXISTS (
            SELECT 1 FROM clarification_refs cr
            WHERE cr.clarification_id = q.id
              AND cr.correspondence_id = (p->>'primaryCorrespondenceId')::uuid
          )
          OR COALESCE(p->>'triggerType', '') = 'supplier_voluntary_revision'
        )
        AND NOT EXISTS (
          SELECT 1
          FROM agreement_reviews ar_old
          JOIN jsonb_array_elements_text(q.review_context->'lineIds') old_lid ON true
          LEFT JOIN quote_lines ql_old ON ql_old.id::text = old_lid AND ql_old.project_id = pid
          JOIN jsonb_array_elements(COALESCE(p#>'{receipt,origins}', '[]'::jsonb)) o_new ON true
          LEFT JOIN jsonb_array_elements(COALESCE(p->'lines', '[]'::jsonb)) l_new ON l_new->>'lineNo' = o_new->>'lineNo'
          WHERE ar_old.project_id = pid
            AND ar_old.version_id::text = q.review_context->>'versionId'
            AND o_new->>'kind' IN ('extra', 'previous')
            AND NOT (o_new ? 'groupCodes')
            AND NOT (o_new ? 'parentLineNo')
            AND NOT (o_new ? 'accessoryParentCode')
            AND (
              (
                NULLIF(regexp_replace(COALESCE(ar_old.sheet#>ARRAY['origins', old_lid]->>'code', ''), '[[:space:]]', '', 'g'), '') IS NOT NULL
                AND NULLIF(regexp_replace(COALESCE(ar_old.sheet#>ARRAY['origins', old_lid]->>'code', ''), '[[:space:]]', '', 'g'), '')
                    = NULLIF(regexp_replace(COALESCE(o_new->>'code', ''), '[[:space:]]', '', 'g'), '')
              )
              OR (
                NULLIF(regexp_replace(COALESCE(ar_old.sheet#>ARRAY['origins', old_lid]->>'code', ''), '[[:space:]]', '', 'g'), '') IS NULL
                AND NULLIF(regexp_replace(COALESCE(ql_old.supplier_item_name, ''), '[[:space:]]', '', 'g'), '') IS NOT NULL
                AND NULLIF(regexp_replace(COALESCE(ql_old.supplier_item_name, ''), '[[:space:]]', '', 'g'), '')
                    = NULLIF(regexp_replace(COALESCE(l_new->>'supplierItemName', ''), '[[:space:]]', '', 'g'), '')
              )
            )
        )
      )) THEN
    RAISE EXCEPTION 'LOCK_CONFLICT: 仍有仅关联旧报价行的未结限制，请在新版按原问题编号重新关联报价行，或确认新版确已剔除该清单外另报项后再发布';
  END IF;
  -- Successful historical requests replay before any new proof or note checks.
  IF EXISTS(SELECT FROM proposal_versions WHERE proposal_id = sid AND idempotency_key = p->>'idempotencyKey') THEN
    IF p ? 'receipt' THEN RETURN v2_cmd_publish_receipt(p, false); END IF;
    RETURN v2_cmd_publish_with_specs(p);
  END IF;
  IF NOT EXISTS (SELECT FROM supplier_proposals sp WHERE sp.id=sid AND sp.project_id=pid
       AND v2_check_invitation_writable(pid,sp.invitation_id,sid)) THEN
    RAISE EXCEPTION 'LOCK_CONFLICT: 当前轮次或方案不可写';
  END IF;
  IF p ? 'receipt' THEN
    SELECT * INTO reg FROM command_receipts WHERE project_id = pid AND command_type = 'quote_original'
      AND idempotency_key = proof->>'originalKey';
    IF FOUND THEN
      IF reg.payload_hash IS DISTINCT FROM p->>'originalHash' OR NOT EXISTS(
        SELECT FROM jsonb_array_elements(p#>'{receipt,documents}') d JOIN jsonb_array_elements(p->'documentLinks') l
          ON d->>'id' = l->>'documentId'
        WHERE reg.idempotency_key = sid::text || ':' || (d->>'sha256') AND reg.response_json#>>'{original,documentId}' = d->>'id'
          AND reg.response_json#>>'{original,sha256}' = d->>'sha256' AND l->'purposes' ? 'quote'
      ) THEN RAISE EXCEPTION 'LOCK_CONFLICT: 原表已登记但内容或文件不一致，请复用原登记'; END IF;
      status_text := 'registered';
    ELSIF NOT preview THEN RETURN '{"unregistered":true}'::jsonb; END IF;
  ELSIF preview OR EXISTS (
    SELECT 1 FROM command_receipts r WHERE r.project_id = pid AND r.command_type = 'quote_original'
      AND r.idempotency_key LIKE sid::text || ':%' AND r.response_json#>>'{original,documentId}' IN
        (SELECT d->>'documentId' FROM jsonb_array_elements(p->'documentLinks') d)
    UNION ALL SELECT 1 FROM agreement_reviews a JOIN proposal_versions base ON base.id = a.version_id
      WHERE base.proposal_id = sid AND base.id = (p->>'baseVersionId')::uuid AND a.sheet ? 'origins'
  ) THEN RETURN '{"unregistered":true}'::jsonb;
  END IF;
  BEGIN
    IF p ? 'receipt' THEN
      result := v2_cmd_publish_receipt(p, false);
    ELSE
      result := v2_cmd_publish_with_specs(p);
    END IF;
    IF result->>'versionId' IS NULL THEN RAISE EXCEPTION 'LOCK_CONFLICT: 缺少版本回执'; END IF;
    IF NOT coalesce((result->>'replayed')::boolean, false) THEN
      SELECT * INTO STRICT v FROM proposal_versions WHERE id = (result->>'versionId')::uuid AND proposal_id = sid;
      origins := v2_quote_document_origins(sid, v.primary_correspondence_id,
         CASE WHEN v.entry_revision > 1 THEN (p->>'baseVersionId')::uuid ELSE v.previous_version_id END, p->'documentLinks');
      proof := proof || jsonb_build_object('previousVersionId', v.previous_version_id, 'triggerType', v.trigger_type,
        'recordChangeNote', v.record_change_note, 'documentOrigins', origins, 'snapshotFields',
        coalesce((SELECT sheet->'fields' FROM agreement_reviews WHERE version_id = v.id), '[]'::jsonb));
      INSERT INTO command_receipts(project_id, command_type, idempotency_key, payload_hash, response_json)
      VALUES(pid, 'quote_verified', result->>'versionId', p->>'payloadHash', proof);
    END IF;
    IF preview THEN RAISE SQLSTATE 'ZP002'; END IF;
  EXCEPTION WHEN SQLSTATE 'ZP002' THEN
    IF NOT preview OR result IS NULL THEN RAISE; END IF;
    IF coalesce((result->>'replayed')::boolean, false) THEN RETURN result; END IF;
    RETURN (result - 'versionId') || jsonb_build_object(
      'preview', true,
      'originalStatus', status_text,
      'documentOrigins', origins
    );
  END;
  RETURN result;
END $$;

-- 合报工位可能只存于正式原表 origins。按稳定 ID 或该版发函冻结编号识别，不从备注或现编号猜配。
CREATE OR REPLACE FUNCTION v2_version_supply_items(pid uuid,vid uuid DEFAULT NULL)
RETURNS TABLE(version_id uuid,item_id uuid)
LANGUAGE sql STABLE SECURITY INVOKER AS $$
 SELECT l.proposal_version_id,li.project_item_id
 FROM quote_lines l JOIN quote_line_items li ON li.quote_line_id=l.id
 WHERE l.project_id=pid AND (vid IS NULL OR l.proposal_version_id=vid) AND l.response_type='offered'
   AND l.pricing_role IN ('single_item','bundle_total','free_of_charge','included_in_line')
   AND li.coverage_role IN ('supply_primary','supply_included')
 UNION
 SELECT pv.id,si.project_item_id
 FROM agreement_reviews ar JOIN proposal_versions pv ON pv.id=ar.version_id
 CROSS JOIN LATERAL jsonb_each(CASE WHEN jsonb_typeof(ar.sheet->'origins')='object' THEN ar.sheet->'origins' ELSE '{}'::jsonb END) origin
 JOIN quote_lines l ON l.proposal_version_id=pv.id AND l.id::text=origin.key
 JOIN scope_items si ON si.correspondence_id=pv.based_on_scope_correspondence_id
   AND (origin.value->'groupItemIds' ? si.project_item_id::text OR
        (NOT (origin.value ? 'groupItemIds') AND origin.value->'groupCodes' ? si.snapshot_item_code))
 WHERE ar.project_id=pid AND (vid IS NULL OR pv.id=vid) AND l.response_type='offered' AND l.pricing_role='bundle_total'
$$;

-- 一次命令只处理显式列出的有效供货设备。沿用原 JSON 映射，单厂数量和审计信息随回执保存。
CREATE OR REPLACE FUNCTION v2_internal_change_acceptance(p jsonb, revoke_accept boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER AS $$
DECLARE
 pid uuid:=(p->>'projectId')::uuid;
 iid uuid:=(p->>'invitationId')::uuid;
 vid uuid:=(p->>'proposalVersionId')::uuid;
 actor text:=nullif(btrim(p->>'actorId'),'');
 idem text:=nullif(btrim(p->>'idempotencyKey'),'');
 phash text:=nullif(p->>'payloadHash','');
 cmd text:=CASE WHEN revoke_accept THEN 'revoke_list_change_accept' ELSE 'accept_list_change' END;
 prev command_receipts%ROWTYPE;
 inv rfq_invitations%ROWTYPE;
 pv proposal_versions%ROWTYPE;
 requested jsonb:=p->'items';
 changes jsonb:='[]';
 merged jsonb;
 rec record;
 target text;
 prior text;
 receipt_id uuid;
 result jsonb;
BEGIN
 IF actor IS NULL OR (v2_rls_is_trusted_service_caller() OR
     (v2_rls_can_write_price(pid) AND actor=v2_rls_uid())) IS NOT TRUE THEN
   RAISE EXCEPTION 'FORBIDDEN: 需要看价和写入权限';
 END IF;
 IF idem IS NULL OR phash IS NULL OR (p ? 'items')=(p ? 'itemIds') THEN
   RAISE EXCEPTION 'INVALID_ACTION: 需要幂等键和明确的设备列表';
 END IF;
 IF p ? 'itemIds' AND jsonb_typeof(p->'itemIds')='array' THEN
   SELECT jsonb_agg(jsonb_build_object('projectItemId',x)) INTO requested FROM jsonb_array_elements_text(p->'itemIds') x;
 END IF;
 IF jsonb_typeof(requested) IS DISTINCT FROM 'array' OR jsonb_array_length(requested)=0 THEN
   RAISE EXCEPTION 'INVALID_ACTION: 请选择设备';
 END IF;
 -- 与定标保持项目、设备、询价、方案、报价版本的锁顺序。
 PERFORM 1 FROM projects WHERE id=pid AND status='active' FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND: 项目不可写'; END IF;
 SELECT * INTO prev FROM command_receipts WHERE project_id=pid AND command_type=cmd AND idempotency_key=idem;
 IF FOUND THEN
   IF prev.payload_hash IS DISTINCT FROM phash THEN RAISE EXCEPTION 'IDEMPOTENCY_CONFLICT'; END IF;
   RETURN prev.response_json||jsonb_build_object('replayed',true);
 END IF;
 PERFORM 1 FROM project_items pi WHERE pi.project_id=pid AND pi.id IN (
   SELECT (x->>'projectItemId')::uuid FROM jsonb_array_elements(requested) x) ORDER BY pi.id FOR UPDATE;
 SELECT * INTO inv FROM rfq_invitations WHERE id=iid AND project_id=pid FOR UPDATE;
 IF NOT FOUND OR NOT v2_check_invitation_writable(pid,iid)
    OR (p ? 'expectedLockVersion' AND inv.lock_version IS DISTINCT FROM (p->>'expectedLockVersion')::int)
 THEN RAISE EXCEPTION 'LOCK_CONFLICT: 当前询价已变化或不可写'; END IF;
 PERFORM 1 FROM supplier_proposals WHERE project_id=pid AND invitation_id=iid AND latest_version_id=vid AND status='active' FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'LOCK_CONFLICT: 仅可处理当前最新有效报价'; END IF;
 SELECT * INTO STRICT pv FROM proposal_versions WHERE id=vid AND project_id=pid AND invitation_id=iid FOR UPDATE;
 merged:=pv.accepted_item_revisions_json;
 FOR rec IN
   SELECT pi.id,pi.current_revision_id,pi.status,u AS requested_item,old_si.item_requirement_revision_id AS quoted,
     cur_si.inquiry_quantity AS quantity
   FROM jsonb_array_elements(requested) u
   JOIN project_items pi ON pi.id=(u->>'projectItemId')::uuid AND pi.project_id=pid AND pi.item_kind='demand'
   LEFT JOIN scope_items old_si ON old_si.correspondence_id=pv.based_on_scope_correspondence_id AND old_si.project_item_id=pi.id
   LEFT JOIN scope_items cur_si ON cur_si.correspondence_id=inv.current_scope_correspondence_id AND cur_si.project_item_id=pi.id
   JOIN v2_version_supply_items(pid,vid) supply ON supply.item_id=pi.id
   ORDER BY pi.id
 LOOP
   IF changes @> jsonb_build_array(jsonb_build_object('projectItemId',rec.id)) THEN
     RAISE EXCEPTION 'INVALID_ACTION: 设备重复';
   END IF;
   prior:=merged->>rec.id::text;
   target:=CASE WHEN revoke_accept THEN prior WHEN rec.status='inactive' THEN 'inactive_acknowledged'
     ELSE rec.current_revision_id::text END;
   IF target IS NULL OR (rec.requested_item ? 'expectedRevisionId' AND rec.requested_item->>'expectedRevisionId' IS DISTINCT FROM target) THEN
     RAISE EXCEPTION 'LOCK_CONFLICT: 设备修订或认可状态已变化，请刷新';
   END IF;
   IF revoke_accept AND EXISTS (
     SELECT FROM purchase_awards a CROSS JOIN LATERAL jsonb_array_elements(a.entries) e
     WHERE a.project_id=pid AND a.version_id=vid AND a.withdrawn_at IS NULL
       AND e->>'itemId'=rec.id::text AND e->>'revisionId'=prior
   ) THEN RAISE EXCEPTION 'LOCK_CONFLICT: 此项认可已用于定标，请先解锁'; END IF;
   changes:=changes||jsonb_build_array(jsonb_build_object('projectItemId',rec.id,
     'quotedRevisionId',rec.quoted,'previousAcceptedRevisionId',prior,
     'fromRevisionId',coalesce(prior,rec.quoted::text),'targetRevisionId',CASE WHEN NOT revoke_accept THEN target END,
     'inquiryQuantity',rec.quantity));
   IF revoke_accept THEN merged:=merged-rec.id::text;
   ELSE merged:=merged||jsonb_build_object(rec.id::text,target); END IF;
 END LOOP;
 IF jsonb_array_length(changes)<>jsonb_array_length(requested) THEN
   RAISE EXCEPTION 'INVALID_ACTION: 设备不属于本版有效供货行';
 END IF;
 result:=jsonb_build_object('ok',true,'replayed',false,'invitationId',iid,'proposalVersionId',vid,
    'scopeId',inv.current_scope_correspondence_id,'actorId',actor,'actorName',p->>'actorName','at',clock_timestamp(),'note',p->>'note','items',changes,
    'acceptedCount',CASE WHEN revoke_accept THEN 0 ELSE jsonb_array_length(changes) END,
    'revokedCount',CASE WHEN revoke_accept THEN jsonb_array_length(changes) ELSE 0 END,
    'acceptedItemRevisions',merged);
 INSERT INTO command_receipts(project_id,command_type,idempotency_key,payload_hash,response_json)
 VALUES(pid,cmd,idem,phash,result) RETURNING id INTO receipt_id;
 IF merged IS DISTINCT FROM pv.accepted_item_revisions_json THEN
   PERFORM set_config('v2.list_change_receipt',receipt_id::text,true);
   UPDATE proposal_versions SET accepted_item_revisions_json=merged WHERE id=vid;
   PERFORM set_config('v2.list_change_receipt','',true);
 END IF;
 UPDATE rfq_invitations SET lock_version=lock_version+1 WHERE id=iid;
 RETURN result;
END $$;

CREATE OR REPLACE FUNCTION v2_cmd_accept_list_change(p jsonb)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER AS $$
 SELECT v2_internal_change_acceptance(p,false)
$$;

CREATE OR REPLACE FUNCTION v2_cmd_revoke_list_change_accept(p jsonb)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER AS $$
 SELECT v2_internal_change_acceptance(p,true)
$$;

-- 逐项比对报价快照、当前单厂发函和项目需求。旧回执没有数量，只可认可修订，不能豁免新数量。
CREATE OR REPLACE FUNCTION v2_list_item_state(
  project_arg uuid, version_id_arg uuid, item_id_arg uuid, revision_arg text, accepted_arg text,
  quoted_revision uuid, quoted_qty text, current_qty text
) RETURNS TABLE(changed boolean,accepted boolean,accepted_at timestamptz,accepted_by text)
LANGUAGE sql STABLE SECURITY INVOKER AS $$
 SELECT quoted_revision::text IS DISTINCT FROM revision_arg OR quoted_qty IS DISTINCT FROM current_qty,
   coalesce(accepted_arg=revision_arg AND
     CASE WHEN history.detail IS NULL THEN quoted_qty IS NOT DISTINCT FROM current_qty
          ELSE history.detail->>'inquiryQuantity' IS NOT DISTINCT FROM current_qty END,false),
   history.ts, history.actor
 FROM (SELECT 1) seed LEFT JOIN LATERAL (
   SELECT entry AS detail, coalesce((r.response_json->>'at')::timestamptz,r._created_at) ts,
     coalesce(nullif(r.response_json->>'actorName',''),r.response_json->>'actorId') AS actor
   FROM command_receipts r CROSS JOIN LATERAL jsonb_array_elements(
     CASE WHEN jsonb_typeof(r.response_json->'items')='array' THEN r.response_json->'items' ELSE '[]' END) entry
   WHERE accepted_arg IS NOT NULL AND r.project_id=project_arg AND r.command_type='accept_list_change'
     AND r.response_json->>'proposalVersionId'=version_id_arg::text
     AND entry->>'projectItemId'=item_id_arg::text AND entry->>'targetRevisionId'=accepted_arg
   ORDER BY ts DESC,r.id DESC LIMIT 1
 ) history ON true
$$;

CREATE OR REPLACE FUNCTION v2_item_award_totals(pid uuid)
RETURNS TABLE(item_id uuid,total numeric,suppliers uuid[])
LANGUAGE sql STABLE SECURITY INVOKER AS $$
   SELECT (e->>'itemId')::uuid item_id,sum((e->>'qty')::numeric) total,array_agg(DISTINCT a.supplier_id) suppliers
   FROM purchase_awards a CROSS JOIN LATERAL jsonb_array_elements(a.entries) e
   WHERE a.project_id=pid AND a.withdrawn_at IS NULL GROUP BY 1
$$;

-- 同一版同一设备只算一次。尚未收到该设备报价时以本厂实发范围作基准，不能认可空报价。
CREATE OR REPLACE FUNCTION v2_internal_list_change_rows(pid uuid,iid uuid DEFAULT NULL)
RETURNS TABLE(invitation_id uuid,version_id uuid,item_id uuid,quoted_id uuid,accepted_id text,
 accepted boolean,accepted_at timestamptz,accepted_by text,awarded boolean,suppressed boolean,
 requote_sent boolean,old_quantity text,new_quantity text)
LANGUAGE sql STABLE SECURITY INVOKER AS $$
 WITH awards AS (SELECT * FROM v2_item_award_totals(pid)), supplied AS (
   SELECT sp.invitation_id,pv.id vid,supply.item_id,pv.based_on_scope_correspondence_id basis,
     pv.accepted_item_revisions_json->>supply.item_id::text ack,pv._created_at quoted_at
   FROM supplier_proposals sp JOIN proposal_versions pv ON pv.id=sp.latest_version_id
   JOIN LATERAL v2_version_supply_items(pid,pv.id) supply ON true
   WHERE sp.project_id=pid AND sp.status='active' AND (iid IS NULL OR sp.invitation_id=iid)
 ), bases AS (
   SELECT * FROM supplied
   UNION ALL
   SELECT i.id,NULL::uuid,si.project_item_id,si.correspondence_id,NULL::text,si._created_at
   FROM rfq_invitations i JOIN scope_items si ON si.correspondence_id=i.current_scope_correspondence_id
   WHERE i.project_id=pid AND (iid IS NULL OR i.id=iid)
     AND NOT EXISTS(SELECT FROM supplied s WHERE s.invitation_id=i.id AND s.item_id=si.project_item_id)
 )
 SELECT b.invitation_id,b.vid,pi.id,old_si.item_requirement_revision_id,b.ack,
   st.accepted,st.accepted_at,st.accepted_by,
   coalesce(i.supplier_id=ANY(a.suppliers),false),
   coalesce(a.total>=rev.quantity_num AND NOT (i.supplier_id=ANY(a.suppliers)),false),
   EXISTS (
     SELECT FROM correspondence c
     WHERE c.invitation_id=i.id AND c.direction='outbound' AND c.delivery_status='notified'
       AND c._created_at>=b.quoted_at AND c.id<>b.basis
       AND c._created_at>=rev._created_at
       AND coalesce(c.occurred_at,c._created_at)>=rev._created_at
       AND c.summary NOT LIKE '%同步至当前激活设备清单 V%'
       AND ((c.event_type='scope_change' AND EXISTS (
           SELECT FROM scope_items sent
           LEFT JOIN scope_items prior ON prior.correspondence_id=c.prev_scope_correspondence_id AND prior.project_item_id=pi.id
           WHERE sent.correspondence_id=c.id AND sent.project_item_id=pi.id AND sent.change_kind IN ('amended','added')
             AND sent.item_requirement_revision_id=pi.current_revision_id AND pi.status='active'
             AND cur_si.item_requirement_revision_id=pi.current_revision_id
             AND sent.inquiry_quantity IS NOT DISTINCT FROM cur_si.inquiry_quantity
             AND (prior.item_requirement_revision_id IS DISTINCT FROM sent.item_requirement_revision_id
                  OR prior.inquiry_quantity IS DISTINCT FROM sent.inquiry_quantity
                  OR EXISTS(SELECT FROM command_receipts cr WHERE cr.project_id=pid AND cr.command_type='clarify'
                    AND cr.idempotency_key=c.idempotency_key AND cr.response_json->>'id'=c.id::text
                    AND cr.response_json->'scopeUpdates' @> jsonb_build_array(jsonb_build_object('projectItemId',pi.id))))))
         OR (c.event_type='clarification_out' AND EXISTS (
           SELECT FROM clarification_refs f JOIN clarifications q ON q.id=f.clarification_id
           WHERE f.correspondence_id=c.id AND f.ref_role='outbound_correspondence'
             AND q.invitation_id=i.id AND q.status IN ('sent','replied_pending_verify','resolved','accepted_deviation')
             AND q.review_context->>'listChangeRequote'='true'
             AND (nullif(q.review_context->>'versionId','') IS NULL OR q.review_context->>'versionId'=b.vid::text)
             AND (q.review_context->'itemIds' ? pi.id::text OR EXISTS (
               SELECT FROM clarification_refs t WHERE t.clarification_id=q.id AND t.project_item_id=pi.id)))))
   ),old_si.inquiry_quantity,cur_si.inquiry_quantity
 FROM bases b JOIN rfq_invitations i ON i.id=b.invitation_id
 JOIN project_items pi ON pi.id=b.item_id AND pi.project_id=pid AND pi.item_kind='demand'
 JOIN item_requirement_revisions rev ON rev.id=pi.current_revision_id
 LEFT JOIN awards a ON a.item_id=pi.id
 LEFT JOIN scope_items old_si ON old_si.correspondence_id=b.basis AND old_si.project_item_id=pi.id
 LEFT JOIN scope_items cur_si ON cur_si.correspondence_id=i.current_scope_correspondence_id AND cur_si.project_item_id=pi.id
 CROSS JOIN LATERAL v2_list_item_state(pid,b.vid,pi.id,
   CASE WHEN pi.status='inactive' THEN 'inactive_acknowledged' ELSE pi.current_revision_id::text END,
   b.ack,old_si.item_requirement_revision_id,old_si.inquiry_quantity,cur_si.inquiry_quantity) st
 WHERE st.changed OR (cur_si.id IS NOT NULL AND cur_si.item_requirement_revision_id<>pi.current_revision_id
   AND old_si.item_requirement_revision_id IS DISTINCT FROM cur_si.item_requirement_revision_id)
$$;

CREATE OR REPLACE FUNCTION v2_qry_list_change_impacts(p_project_id uuid, p_user_id text, p_invitation_id uuid)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = workspace_your_app_schema, pg_catalog, pg_temp
AS $$
DECLARE
  v_access jsonb;
BEGIN
  v_access := v2_resolve_project_access(p_project_id, p_user_id);
  IF v_access IS NULL THEN
    RETURN '[]'::jsonb;
  END IF;

  RETURN COALESCE((
    SELECT jsonb_agg(jsonb_build_object(
      'projectItemId', t.project_item_id,
      'itemCode', t.item_code,
      'name', t.item_name,
      'oldName', t.old_name,
      'newName', t.new_name,
      'changeType', t.change_type,
      'quotedRevisionId', t.quoted_rev_id,
      'quotedRevisionNo', t.quoted_rev_no,
      'currentRevisionId', t.cur_rev_id,
      'currentRevisionNo', t.cur_rev_no,
      'oldModelSpec', t.old_model,
      'newModelSpec', t.new_model,
      'oldQuantity', t.old_qty,
      'newQuantity', t.new_qty,
      'oldOperatingConditions', t.old_operating_conditions,
      'newOperatingConditions', t.new_operating_conditions,
      'oldSpecs', t.old_specs,
      'newSpecs', t.new_specs,
      'changeSummary', t.change_summary,
      'proposalVersionId', t.version_id,
      'accepted', t.accepted,
      'acceptedRevisionId', CASE WHEN t.accepted THEN t.accepted_id END,
      'acceptedAt', CASE WHEN t.accepted THEN t.accepted_at END,
      'acceptedBy', CASE WHEN t.accepted AND (v_access->>'canViewPrice')::boolean THEN t.accepted_by END,
      'awardedToThisSupplier', t.awarded,
      'oldInquiryQuantity',t.old_quantity,'newInquiryQuantity',t.new_quantity,
      'requoteSent', t.requote_sent
    ) ORDER BY t.sort_order,t.item_code,t.version_id)
    FROM (
      SELECT changes.*,
        pi.id AS project_item_id,
        pi.item_code,
        pi.sort_order,
        COALESCE(cur_r.name, old_r.name, pi.item_code) AS item_name,
        old_r.name AS old_name,
        CASE WHEN pi.status = 'inactive' THEN NULL ELSE cur_r.name END AS new_name,
        CASE WHEN pi.status = 'inactive' THEN 'deactivated' ELSE 'modified' END AS change_type,
        changes.quoted_id AS quoted_rev_id,
        old_r.revision_no AS quoted_rev_no,
        pi.current_revision_id AS cur_rev_id,
        cur_r.revision_no AS cur_rev_no,
        old_r.model_spec AS old_model,
        CASE WHEN pi.status = 'inactive' THEN NULL ELSE cur_r.model_spec END AS new_model,
        NULLIF(TRIM(COALESCE(old_r.quantity_raw, '') || ' ' || COALESCE(old_r.unit, '')), '') AS old_qty,
        CASE WHEN pi.status = 'inactive' THEN NULL ELSE NULLIF(TRIM(COALESCE(cur_r.quantity_raw, '') || ' ' || COALESCE(cur_r.unit, '')), '') END AS new_qty,
        old_r.operating_conditions AS old_operating_conditions,
        CASE WHEN pi.status = 'inactive' THEN NULL ELSE cur_r.operating_conditions END AS new_operating_conditions,
        COALESCE(old_r.specs_json, '[]'::jsonb) AS old_specs,
        CASE WHEN pi.status = 'inactive' THEN '[]'::jsonb ELSE COALESCE(cur_r.specs_json, '[]'::jsonb) END AS new_specs,
        CASE
          WHEN pi.status = 'inactive' THEN '新版清单已取消/停用此项'
          WHEN changes.quoted_id=pi.current_revision_id AND changes.old_quantity IS DISTINCT FROM changes.new_quantity THEN '本厂询价数量已调整'
          ELSE COALESCE(NULLIF(TRIM(cur_r.change_reason), ''), '新版清单规格、数量或工况已修订')
        END AS change_summary
      FROM v2_internal_list_change_rows(p_project_id,p_invitation_id) changes
      JOIN project_items pi ON pi.id=changes.item_id
      LEFT JOIN item_requirement_revisions old_r ON old_r.id=changes.quoted_id
      LEFT JOIN item_requirement_revisions cur_r ON cur_r.id=pi.current_revision_id
      WHERE changes.invitation_id=p_invitation_id AND NOT changes.suppressed
    ) t
  ),'[]'::jsonb);
END;
$$;

-- 只投影技术变更计数，不能要求无价用户直接读取报价、回执或定标表。
CREATE OR REPLACE FUNCTION v2_qry_list_change_counts(pid uuid,uid text)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = workspace_your_app_schema, pg_catalog, pg_temp AS $$
BEGIN
 IF v2_resolve_project_access(pid,uid) IS NULL THEN RETURN '{}'::jsonb; END IF;
 RETURN coalesce((SELECT jsonb_object_agg(t.invitation_id,jsonb_build_object('pending',t.pending,'sent',t.sent))
   FROM (SELECT c.invitation_id,count(*) FILTER (WHERE NOT c.requote_sent) pending,
      count(*) FILTER (WHERE c.requote_sent) sent
     FROM v2_internal_list_change_rows(pid) c
     WHERE NOT c.accepted AND NOT c.suppressed
     GROUP BY c.invitation_id) t),'{}'::jsonb);
END $$;

CREATE OR REPLACE FUNCTION v2_qry_follow(uid text, pid uuid)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = workspace_your_app_schema, pg_catalog, pg_temp
AS $$
DECLARE
  v_uid text;
  v_is_admin boolean;
BEGIN
  v_uid := CASE
    WHEN v2_rls_is_trusted_service_caller() THEN NULLIF(BTRIM(COALESCE(uid, '')), '')
    ELSE v2_rls_uid()
  END;
  IF v_uid IS NULL OR v_uid = 'anonymous' THEN
    RETURN '[]'::jsonb;
  END IF;
  v_is_admin := v2_rls_is_admin_uid(v_uid);

  RETURN COALESCE((
    SELECT jsonb_agg(jsonb_build_object(
      'projectId', p.id, 'project', p.name, 'supplierId', i.supplier_id, 'supplier', COALESCE(NULLIF(s.short_name, ''), s.name),
      'eliminated', (COALESCE(ps.participation_status = 'excluded', false) OR COALESCE(es.stage = 'eliminated', false)),
      'invitationId', i.id, 'scopeId', i.current_scope_correspondence_id, 'eventKey', r.event_key, 'roundId', r.id, 'round', r.round_no,
      'recent', (SELECT jsonb_build_object('date', occurred_at, 'text', CASE WHEN v_is_admin OR m.can_view_price THEN summary ELSE '' END) FROM correspondence c WHERE c.invitation_id = i.id AND delivery_status NOT IN ('cancelled', 'pending_notify') ORDER BY occurred_at DESC NULLS LAST LIMIT 1),
      'title', r.title, 'status', i.status, 'lockVersion', i.lock_version, 'due', i.due_date,
      'locked', EXISTS(SELECT 1 FROM purchase_awards a WHERE a.project_id = p.id AND a.event_key = r.event_key AND a.supplier_id = i.supplier_id AND a.withdrawn_at IS NULL),
      'listChanges', COALESCE(changes.by_invitation->i.id::text,'{}'::jsonb),
      'newer', v2_has_newer_issued_round(i.id),
      'quantities', COALESCE((SELECT jsonb_object_agg(si.project_item_id::text, si.inquiry_quantity) FROM scope_items si WHERE si.correspondence_id = i.current_scope_correspondence_id AND si.inquiry_quantity IS NOT NULL), '{}'),
      'quoteDraft', CASE WHEN (v_is_admin OR COALESCE(m.can_view_price, false)) THEN EXISTS(SELECT 1 FROM supplier_proposals sp WHERE sp.invitation_id = i.id AND sp.draft_payload_json->>'publishMode' = 'new_supplier_version') ELSE false END,
      'sent', COALESCE((SELECT jsonb_object_agg(si.project_item_id::text, si.item_requirement_revision_id) FROM scope_items si WHERE si.correspondence_id = i.current_scope_correspondence_id), '{}'),
      'ever', COALESCE((SELECT jsonb_agg(DISTINCT si.project_item_id) FROM scope_items si WHERE si.invitation_id = i.id), '[]'),
      'drafts', CASE WHEN (v_is_admin OR COALESCE(m.can_view_price, false)) THEN COALESCE((SELECT jsonb_agg(jsonb_build_object('id', c.id, 'note', c.detail_note, 'label', c.summary, 'payload', c.pending_scope_payload_json)) FROM correspondence c WHERE c.invitation_id = i.id AND c.delivery_status = 'pending_notify' AND c.pending_scope_payload_json IS NOT NULL), '[]') ELSE '[]'::jsonb END,
      'open', COALESCE((SELECT jsonb_agg(jsonb_build_object(
        'id', cl.id,
        'scope', cl.scope_kind,
        'status', cl.status,
        'question', cl.question,
        'title', NULLIF(BTRIM(cl.review_context->>'title'), ''),
        'guidance', NULLIF(BTRIM(cl.review_context->>'guidance'), ''),
        'lock', cl.lock_version,
        'due', cl.due_date,
        'blocking', COALESCE((cl.review_context->>'blocking')::boolean, false)
      )) FROM clarifications cl
      WHERE cl.invitation_id = i.id
        AND cl.status NOT IN ('resolved', 'accepted_deviation')
        AND (cl.review_context->>'listChangeRequote' IS DISTINCT FROM 'true' OR
          (changes.by_invitation ? i.id::text AND EXISTS (
             SELECT FROM v2_internal_list_change_rows(p.id,i.id) impact
             WHERE NOT impact.suppressed AND NOT impact.accepted
               AND (nullif(cl.review_context->>'versionId','') IS NULL OR cl.review_context->>'versionId'=impact.version_id::text)
               AND (cl.review_context->'itemIds' ? impact.item_id::text OR EXISTS (
                 SELECT FROM clarification_refs f WHERE f.clarification_id=cl.id AND f.project_item_id=impact.item_id)))))
        AND ((v_is_admin OR COALESCE(m.can_view_price, false)) OR cl.issue_type NOT IN ('price_check', 'commercial'))), '[]'),
      'versions', COALESCE((SELECT jsonb_agg(jsonb_build_object('id', v.id, 'version', v.supplier_version_no,
        'integrityHold', EXISTS(SELECT FROM agreement_reviews ar WHERE ar.version_id=v.id AND ar.sheet ? 'origins'
          AND NOT EXISTS(SELECT FROM command_receipts proof WHERE proof.project_id=p.id AND proof.command_type='quote_verified' AND proof.idempotency_key=v.id::text)), 'scopeId', v.based_on_scope_correspondence_id,
        'files', EXISTS(SELECT 1 FROM document_links dl WHERE dl.proposal_version_id = v.id AND dl.link_purposes_json ? 'quote') AND EXISTS(SELECT 1 FROM document_links dl WHERE dl.proposal_version_id = v.id AND dl.link_purposes_json ? 'tech_agreement'),
        'items', COALESCE((SELECT jsonb_agg(DISTINCT li.project_item_id) FROM quote_lines l JOIN quote_line_items li ON li.quote_line_id = l.id
          WHERE l.proposal_version_id = v.id AND l.response_type = 'offered' AND li.coverage_role IN ('supply_primary', 'supply_included')
          AND (l.pricing_role IN ('free_of_charge', 'included_in_line') OR (l.pricing_role IN ('single_item', 'bundle_total')
            AND (l.unit_price_decimal IS NOT NULL OR l.supplier_line_total_minor IS NOT NULL)))), '[]')))
        FROM supplier_proposals sp JOIN proposal_versions v ON v.id = sp.latest_version_id WHERE sp.invitation_id = i.id AND sp.status = 'active'), '[]')
    ) ORDER BY p.name, s.name, r.round_no DESC)
    FROM projects p
    CROSS JOIN LATERAL (SELECT v2_qry_list_change_counts(p.id,v_uid) AS by_invitation OFFSET 0) changes
    LEFT JOIN project_members m ON m.project_id = p.id AND m.user_id = v_uid
    JOIN rfq_invitations i ON i.project_id = p.id
    JOIN suppliers s ON s.id = i.supplier_id
    JOIN rfq_rounds r ON r.id = i.round_id
    LEFT JOIN project_suppliers ps ON ps.project_id = p.id AND ps.supplier_id = i.supplier_id
    LEFT JOIN rfq_event_suppliers es ON es.project_id = p.id AND es.event_key = r.event_key AND es.supplier_id = i.supplier_id
    WHERE (v_is_admin OR (m.id IS NOT NULL AND m.role IN ('owner', 'editor', 'viewer')))
      AND (p.id = pid OR (pid IS NULL AND p.status = 'active'))
  ), '[]'::jsonb);
END;
$$;

CREATE OR REPLACE FUNCTION v2_qry_evaluation_bundle(
  p_project_id uuid,
  p_user_id text,
  p_version_ids uuid[] DEFAULT NULL::uuid[],
  p_scope_mode text DEFAULT 'selected_union'::text,
  p_package_id uuid DEFAULT NULL::uuid,
  p_package_plan_id uuid DEFAULT NULL::uuid
)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = workspace_your_app_schema, pg_catalog, pg_temp
AS $$
DECLARE
  v_access jsonb;
  v_target_ver_ids uuid[] := ARRAY[]::uuid[];
  v_prop_bundle jsonb;
  v_corr_ids uuid[] := ARRAY[]::uuid[];
  v_inv_ids uuid[] := ARRAY[]::uuid[];
BEGIN
  v_access := v2_resolve_project_access(p_project_id, p_user_id);
  IF v_access IS NULL THEN
    RETURN jsonb_build_object('notFound', true);
  END IF;

  IF p_version_ids IS NOT NULL AND COALESCE(array_length(p_version_ids, 1), 0) > 0 THEN
    v_target_ver_ids := p_version_ids;
  ELSIF p_scope_mode <> 'selected_union' THEN
    SELECT COALESCE(array_agg(latest_version_id), ARRAY[]::uuid[])
    INTO v_target_ver_ids
    FROM supplier_proposals
    WHERE project_id = p_project_id AND status = 'active' AND latest_version_id IS NOT NULL;
  END IF;

  IF COALESCE(array_length(v_target_ver_ids, 1), 0) > 0 THEN
    v_prop_bundle := v2_qry_proposals_bundle(p_project_id, p_user_id, NULL, v_target_ver_ids);
  ELSE
    v_prop_bundle := jsonb_build_object(
      'proposals', '[]'::jsonb, 'versions', '[]'::jsonb,
      'lines', '[]'::jsonb, 'lineItems', '[]'::jsonb, 'docLinks', '[]'::jsonb
    );
  END IF;

  SELECT COALESCE(array_agg(DISTINCT invitation_id), ARRAY[]::uuid[])
  INTO v_inv_ids
  FROM proposal_versions
  WHERE project_id = p_project_id AND id = ANY(v_target_ver_ids);

  SELECT COALESCE(array_agg(DISTINCT cid), ARRAY[]::uuid[])
  INTO v_corr_ids
  FROM (
    SELECT based_on_scope_correspondence_id AS cid
    FROM proposal_versions
    WHERE project_id = p_project_id AND id = ANY(v_target_ver_ids) AND based_on_scope_correspondence_id IS NOT NULL
    UNION
    SELECT current_scope_correspondence_id AS cid
    FROM rfq_invitations
    WHERE project_id = p_project_id AND id = ANY(v_inv_ids) AND current_scope_correspondence_id IS NOT NULL
  ) u;

  RETURN jsonb_build_object(
    'access', v_access,
    'itemsBundle', v2_qry_project_items(p_project_id, p_user_id),
    'proposalsBundle', v_prop_bundle,
    'invitations', COALESCE((
      SELECT jsonb_agg(
        jsonb_build_object(
          'id', inv.id,
          'roundId', inv.round_id,
          'eventKey', COALESCE(r.event_key, ''),
          'eligible', (inv.status IN ('responded', 'clarifying', 'sent_waiting')
            AND r.status = 'active' AND ps.participation_status = 'active'
            AND es.stage IN ('active', 'shortlisted')
            AND NOT EXISTS (SELECT 1 FROM rfq_invitations newer
                            WHERE newer.predecessor_invitation_id = inv.id
                              AND newer.current_scope_correspondence_id IS NOT NULL
                              AND newer.status <> 'draft')),
          'supplierId', inv.supplier_id,
          'currentScopeCorrespondenceId', inv.current_scope_correspondence_id,
          'roundNo', COALESCE(r.round_no, 1),
          'roundTitle', COALESCE(r.title, ''),
          'supplierName', COALESCE(s.name, ''),
          'supplierShortName', s.short_name
        )
      )
      FROM rfq_invitations inv
      LEFT JOIN rfq_rounds r ON r.id = inv.round_id
      LEFT JOIN suppliers s ON s.id = inv.supplier_id
      LEFT JOIN project_suppliers ps ON ps.project_id = inv.project_id AND ps.supplier_id = inv.supplier_id
      LEFT JOIN rfq_event_suppliers es ON es.project_id = inv.project_id AND es.supplier_id = inv.supplier_id AND es.event_key = r.event_key
      WHERE inv.project_id = p_project_id AND inv.id = ANY(v_inv_ids)
    ), '[]'::jsonb),
    'reviews', COALESCE((
      SELECT jsonb_agg(
        jsonb_build_object(
          'proposalVersionId', rv.proposal_version_id,
          'reviewType', rv.review_type,
          'verdict', rv.verdict
        ) ORDER BY rv.reviewed_at DESC
      )
      FROM review_records rv
      WHERE rv.project_id = p_project_id
        AND rv.proposal_version_id = ANY(v_target_ver_ids)
        AND rv.review_type = 'technical_acceptability'
    ), '[]'::jsonb),
    'listChanges', COALESCE((
      SELECT jsonb_agg(jsonb_build_object('proposalVersionId',c.version_id,'projectItemId',c.item_id,
        'accepted',c.accepted,'suppressed',c.suppressed,'requoteSent',c.requote_sent AND NOT c.suppressed))
      FROM v2_internal_list_change_rows(p_project_id) c
      WHERE c.version_id=ANY(v_target_ver_ids)
    ),'[]'::jsonb),
    'scopeItems', COALESCE((
      SELECT jsonb_agg(
        jsonb_build_object(
          'correspondenceId', sc.correspondence_id,
          'projectItemId', sc.project_item_id,
          'itemRequirementRevisionId', sc.item_requirement_revision_id,
          'inquiryQuantity', sc.inquiry_quantity,
          'snapshotItemCode', sc.snapshot_item_code,
          'sourcePackageName', sc.source_package_name,
          'changeKind', sc.change_kind
        )
      )
      FROM scope_items sc
      WHERE sc.correspondence_id = ANY(v_corr_ids)
    ), '[]'::jsonb),
    'packages', COALESCE((
      SELECT jsonb_agg(jsonb_build_object('id', p.id, 'name', p.name))
      FROM packages p
      WHERE p.project_id = p_project_id
        AND (
          (p_scope_mode = 'single_package' AND p.id = p_package_id)
          OR (p_scope_mode = 'package_plan' AND p.plan_id = p_package_plan_id)
        )
    ), '[]'::jsonb),
    'packageItems', COALESCE((
      SELECT jsonb_agg(jsonb_build_object('packageId', pi.package_id, 'projectItemId', pi.project_item_id))
      FROM package_items pi
      WHERE pi.project_id = p_project_id
        AND (
          (p_scope_mode = 'single_package' AND pi.package_id = p_package_id)
          OR (p_scope_mode = 'package_plan' AND pi.plan_id = p_package_plan_id)
        )
    ), '[]'::jsonb)
  );
END;
$$;

-- 选定只核本次涉及的设备（含必配），两份单厂快照均须含该项；已移出范围不能靠认可恢复。
CREATE OR REPLACE FUNCTION v2_item_awardable(pv proposal_versions, item uuid, revision uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY INVOKER AS $$
 SELECT EXISTS (
   SELECT FROM rfq_invitations i
   JOIN scope_items old_si ON old_si.correspondence_id=pv.based_on_scope_correspondence_id AND old_si.project_item_id=item
   JOIN scope_items cur_si ON cur_si.correspondence_id=i.current_scope_correspondence_id AND cur_si.project_item_id=item
   CROSS JOIN LATERAL v2_list_item_state(pv.project_id,pv.id,item,revision::text,pv.accepted_item_revisions_json->>item::text,
     old_si.item_requirement_revision_id,old_si.inquiry_quantity,cur_si.inquiry_quantity) st
   WHERE i.id=pv.invitation_id AND (st.accepted OR (NOT st.changed AND cur_si.item_requirement_revision_id=revision))
 )
$$;

CREATE OR REPLACE FUNCTION v2_cmd_awards(p jsonb) RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER AS $$
DECLARE
  pid uuid := (p->>'projectId')::uuid;
  idem text := NULLIF(p->>'idempotencyKey', '');
  actor text := p->>'actorId';
  a purchase_awards%ROWTYPE;
  r record;
  v record;
  line record;
  req record;
  x jsonb;
  entry jsonb;
  resolved jsonb;
  qty numeric;
  offered numeric;
  amount numeric;
  picked text[];
  rule jsonb;
  result jsonb := '[]';
BEGIN
  PERFORM 1 FROM projects WHERE id = pid AND status = 'active' FOR UPDATE;
  IF NOT FOUND OR idem IS NULL OR COALESCE(jsonb_array_length(p->'changes'), 0) = 0 THEN
    RAISE EXCEPTION 'LOCK_CONFLICT: 请核对项目和锁定内容';
  END IF;
  SELECT * INTO r FROM command_receipts WHERE project_id = pid AND command_type = 'award' AND idempotency_key = idem;
  IF FOUND THEN
    IF r.payload_hash <> p->>'payloadHash' THEN RAISE EXCEPTION 'IDEMPOTENCY_CONFLICT'; END IF;
    RETURN r.response_json;
  END IF;
  PERFORM 1 FROM project_items WHERE project_id = pid ORDER BY id FOR UPDATE;
  PERFORM 1 FROM rfq_invitations WHERE project_id = pid ORDER BY id FOR UPDATE;
  FOR x IN SELECT value FROM jsonb_array_elements(p->'changes') LOOP
    IF x->>'previousId' IS NOT NULL THEN
      SELECT * INTO a FROM purchase_awards WHERE project_id = pid AND id = (x->>'previousId')::uuid
        AND withdrawn_at IS NULL AND lock_version = (x->>'expectedLockVersion')::int FOR UPDATE;
      IF NOT FOUND THEN RAISE EXCEPTION 'LOCK_CONFLICT: 锁定结果已变化，请刷新'; END IF;
      IF x->>'action' = 'commit' AND NULLIF(TRIM(x->>'note'), '') IS NOT NULL AND a.commitment IS NULL THEN
        UPDATE purchase_awards SET commitment = x->>'note', lock_version = lock_version + 1 WHERE id = a.id;
        CONTINUE;
      END IF;
      IF x->>'action' NOT IN ('release', 'replace') OR x->>'action' IS NULL THEN RAISE EXCEPTION 'LOCK_CONFLICT: 请明确操作'; END IF;
      IF a.commitment IS NOT NULL AND NULLIF(TRIM(x->>'released'), '') IS NULL THEN RAISE EXCEPTION 'LOCK_CONFLICT: 已对外确认，须先登记解除或更正结果'; END IF;
      UPDATE purchase_awards SET withdrawn_at = current_timestamp, withdrawn_by = actor, reason = x->>'note', released = x->>'released', lock_version = lock_version + 1 WHERE id = a.id;
      IF x->>'action' = 'release' THEN CONTINUE; END IF;
    ELSIF x->>'action' IS DISTINCT FROM 'lock' THEN RAISE EXCEPTION 'LOCK_CONFLICT: 缺少原锁定记录';
    END IF;

    SELECT pv.*, inv.supplier_id, rr.event_key, rr.round_no INTO v FROM proposal_versions pv
    JOIN supplier_proposals sp ON sp.latest_version_id = pv.id AND sp.status = 'active'
    JOIN rfq_invitations inv ON inv.id = pv.invitation_id
    JOIN rfq_rounds rr ON rr.id = inv.round_id AND rr.status = 'active'
    JOIN project_suppliers ps ON ps.project_id = pid AND ps.supplier_id = inv.supplier_id AND ps.participation_status = 'active'
    JOIN rfq_event_suppliers es ON es.project_id = pid AND es.supplier_id = inv.supplier_id AND es.event_key = rr.event_key AND es.stage IN ('active', 'shortlisted')
    WHERE pv.id = (x->>'versionId')::uuid AND pv.project_id = pid
      AND inv.status IN ('responded', 'clarifying', 'sent_waiting')
      AND (pv.valid_until IS NULL OR pv.valid_until::date >= (now() AT TIME ZONE 'Asia/Shanghai')::date)
      AND NOT v2_has_newer_issued_round(inv.id)
      FOR UPDATE OF sp, ps, es;
    IF NOT FOUND THEN RAISE EXCEPTION 'LOCK_CONFLICT: 已换轮、待重报、已过期或报价失效'; END IF;
    IF x->>'action' = 'replace' AND (a.event_key <> v.event_key OR a.supplier_id <> v.supplier_id) THEN RAISE EXCEPTION 'LOCK_CONFLICT: 改锁须对应原厂原事项'; END IF;
    IF NOT EXISTS(SELECT 1 FROM document_links WHERE project_id = pid AND proposal_version_id = v.id AND link_purposes_json ? 'quote') THEN
      RAISE EXCEPTION 'LOCK_CONFLICT: 请先补齐本版报价原件';
    END IF;
    IF COALESCE(jsonb_array_length(x->'entries'), 0) = 0 THEN RAISE EXCEPTION 'LOCK_CONFLICT: 未选择设备'; END IF;
    resolved := '[]';
    FOR entry IN SELECT value FROM jsonb_array_elements(x->'entries') LOOP
      SELECT i.id, i.item_code, i.current_revision_id, rq.unit, rq.quantity_num, rq.name INTO req FROM project_items i
       JOIN item_requirement_revisions rq ON rq.id = i.current_revision_id
       WHERE i.id = (entry->>'itemId')::uuid AND i.project_id = pid AND i.item_kind = 'demand' AND i.status = 'active'
        AND i.current_revision_id = (entry->>'revisionId')::uuid
        AND v2_item_awardable((SELECT pv FROM proposal_versions pv WHERE pv.id=v.id),i.id,i.current_revision_id);
      IF NOT FOUND OR req.quantity_num IS NULL OR NULLIF(TRIM(req.unit), '') IS NULL THEN RAISE EXCEPTION 'LOCK_CONFLICT: 需求已变化或数量单位不明确'; END IF;
      IF EXISTS(SELECT 1 FROM jsonb_array_elements(resolved) e WHERE e->>'itemId' = req.id::text) THEN RAISE EXCEPTION 'LOCK_CONFLICT: 设备重复'; END IF;
      SELECT l.*, li.offered_qty_num, COALESCE(v2_review_unit(l), li.offered_unit) AS offered_unit INTO line FROM quote_lines l JOIN quote_line_items li ON li.quote_line_id = l.id
       WHERE l.id = (entry->>'lineId')::uuid AND l.proposal_version_id = v.id AND li.project_item_id = req.id AND li.coverage_role IN ('supply_primary', 'supply_included')
       AND l.response_type = 'offered' AND l.pricing_role IN ('single_item', 'free_of_charge', 'bundle_total', 'included_in_line')
       AND v2_review_level(l) IN ('normal', 'conforming')
       AND NOT EXISTS(SELECT 1 FROM quote_lines fee WHERE fee.proposal_version_id = v.id
         AND fee.pricing_role = 'separate_fee' AND fee.fee_binding_mode = 'mandatory'
         AND (fee.required_with_quote_line_id = l.id OR (fee.required_with_quote_line_id IS NULL AND EXISTS(
           SELECT 1 FROM quote_line_items fl WHERE fl.quote_line_id = fee.id AND fl.project_item_id = req.id)))
         AND (fee.required_with_quote_line_id IS NULL OR v2_review_level(fee) NOT IN ('normal', 'conforming')
           OR fee.response_type <> 'offered' OR fee.supplier_line_total_minor IS NULL OR fee.supplier_line_total_minor < 0
           OR fee.computed_line_total_minor <> fee.supplier_line_total_minor))
       AND (l.computed_line_total_minor IS NULL OR l.supplier_line_total_minor IS NULL OR l.computed_line_total_minor = l.supplier_line_total_minor);
      IF NOT FOUND THEN RAISE EXCEPTION 'LOCK_CONFLICT: % 未找到对应有效报价行', req.item_code; END IF;
      qty := (entry->>'qty')::numeric;
      offered := COALESCE(line.offered_qty_num, line.quantity_num);
      IF qty IS NULL OR qty <= 0 OR qty::text IN ('NaN', 'Infinity') OR offered IS NULL OR qty > offered OR COALESCE(NULLIF(line.offered_unit, ''), line.unit) IS DISTINCT FROM req.unit THEN
        RAISE EXCEPTION 'LOCK_CONFLICT: % 数量超出实报或单位不匹配', req.item_code;
      END IF;
      IF qty <> offered AND (EXISTS(SELECT 1 FROM quote_lines f WHERE f.required_with_quote_line_id = line.id
         AND f.fee_binding_mode = 'mandatory') OR line.unit_price_decimal IS NULL OR line.pricing_role <> 'single_item' OR NULLIF(line.condition_note, '') IS NOT NULL
        OR jsonb_array_length(COALESCE(v.commercial_conditions_json, '[]')) > 0 OR EXISTS(SELECT 1 FROM quote_lines WHERE proposal_version_id = v.id AND pricing_role = 'discount')) THEN
        RAISE EXCEPTION 'LOCK_CONFLICT: % 无法直接拆量，请先让厂家重报', req.item_code;
      END IF;
      IF line.pricing_role IN ('free_of_charge', 'included_in_line') THEN amount := 0;
      ELSIF line.pricing_role = 'bundle_total' THEN
        amount := CASE WHEN EXISTS(SELECT 1 FROM jsonb_array_elements(resolved) e WHERE e->>'lineId' = line.id::text) THEN 0 ELSE line.supplier_line_total_minor END;
      ELSIF qty = offered AND line.supplier_line_total_minor IS NOT NULL THEN amount := line.supplier_line_total_minor;
      ELSE amount := round(line.unit_price_decimal * qty * power(10::numeric, v.minor_unit)); END IF;
      IF NOT EXISTS(SELECT 1 FROM jsonb_array_elements(resolved) e WHERE e->>'lineId' = line.id::text) THEN
        amount := amount + COALESCE((SELECT sum(f.supplier_line_total_minor) FROM quote_lines f
          WHERE f.proposal_version_id = v.id AND f.required_with_quote_line_id = line.id
            AND f.pricing_role = 'separate_fee' AND f.fee_binding_mode = 'mandatory'), 0);
      END IF;
      IF amount IS NULL OR amount < 0 THEN RAISE EXCEPTION 'LOCK_CONFLICT: % 缺少可采用的价格', req.item_code; END IF;
      resolved := resolved || jsonb_build_array(jsonb_build_object('itemId', req.id, 'revisionId', req.current_revision_id, 'code', req.item_code,
       'qty', qty::text, 'unit', req.unit, 'amount', amount::text, 'lineId', line.id, 'currency', v.currency, 'minorUnit', v.minor_unit));
    END LOOP;
    IF EXISTS(SELECT 1 FROM quote_lines l JOIN quote_line_items li ON li.quote_line_id = l.id
        WHERE l.proposal_version_id = v.id AND li.coverage_role IN ('supply_primary', 'supply_included')
        AND (l.id IN (SELECT (e->>'lineId')::uuid FROM jsonb_array_elements(resolved) e)
         OR l.included_in_quote_line_id IN (SELECT (e->>'lineId')::uuid FROM jsonb_array_elements(resolved) e))
        AND NOT EXISTS(SELECT 1 FROM jsonb_array_elements(resolved) e WHERE e->>'itemId' = li.project_item_id::text AND e->>'lineId' = l.id::text))
      OR EXISTS(SELECT 1 FROM quote_lines l JOIN jsonb_array_elements(resolved) e ON e->>'lineId' = l.id::text
        WHERE l.included_in_quote_line_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM jsonb_array_elements(resolved) z WHERE z->>'lineId' = l.included_in_quote_line_id::text))
      THEN RAISE EXCEPTION 'LOCK_CONFLICT: 整套或已含配套不可单独采用'; END IF;
    SELECT array_agg(DISTINCT l.id::text) INTO picked FROM quote_lines l
     JOIN jsonb_array_elements(x->'entries') e ON l.id::text = e->>'lineId' OR
      (l.required_with_quote_line_id::text = e->>'lineId' AND l.fee_binding_mode = 'mandatory' AND l.pricing_role = 'separate_fee')
     WHERE l.proposal_version_id = v.id;
    -- 原函合报价可能只在 origins 标出关联工位，不能只核主行而漏掉同组修订。
    IF EXISTS (
      SELECT FROM agreement_reviews ar
      JOIN quote_lines l ON l.proposal_version_id=ar.version_id AND l.id::text=ANY(picked)
      CROSS JOIN LATERAL (SELECT ar.sheet->'origins'->(l.id::text) AS origin) g
      JOIN scope_items si ON si.correspondence_id=v.based_on_scope_correspondence_id
        AND (g.origin->'groupItemIds' ? si.project_item_id::text OR
          (NOT (g.origin ? 'groupItemIds') AND g.origin->'groupCodes' ? si.snapshot_item_code))
      JOIN project_items pi ON pi.id=si.project_item_id
      WHERE ar.version_id=v.id AND l.pricing_role='bundle_total'
        AND (pi.status<>'active' OR NOT v2_item_awardable(
          (SELECT pv FROM proposal_versions pv WHERE pv.id=v.id),pi.id,pi.current_revision_id))
    ) THEN RAISE EXCEPTION 'LOCK_CONFLICT: 合报关联设备清单有改，请先核对'; END IF;
    FOR rule IN SELECT value FROM jsonb_array_elements(COALESCE(v.commercial_conditions_json, '[]'))
       WHERE NULLIF(value->>'targetLineId', '') IS NULL OR value->>'targetLineId' = ANY(picked) LOOP
      IF rule->>'ruleType' = 'unclear' OR
        (rule->>'ruleType' = 'requires_lines' AND (jsonb_array_length(COALESCE(rule->'requiredLineIds', '[]')) = 0 OR
           EXISTS (SELECT FROM jsonb_array_elements_text(rule->'requiredLineIds') required(id) WHERE NOT (required.id = ANY(picked))))) OR
        (rule->>'ruleType' = 'requires_full_proposal' AND EXISTS (SELECT FROM quote_lines l
          WHERE l.proposal_version_id = v.id AND l.response_type = 'offered' AND l.pricing_role IN ('single_item', 'bundle_total')
          AND NOT (l.id::text = ANY(picked)))) THEN
        RAISE EXCEPTION 'LOCK_CONFLICT: 请核实整单采购、捆绑行或未明确的商务条件';
      END IF;
    END LOOP;
    INSERT INTO purchase_awards(project_id, supplier_id, event_key, invitation_id, version_id, entries, actor_id)
     VALUES(pid, v.supplier_id, v.event_key, v.invitation_id, v.id, resolved, actor);
    result := result || resolved;
  END LOOP;
  SELECT i.item_code, rq.quantity_num, sum((e->>'qty')::numeric) used INTO r FROM purchase_awards aw
    CROSS JOIN LATERAL jsonb_array_elements(aw.entries) e JOIN project_items i ON i.id = (e->>'itemId')::uuid
    JOIN item_requirement_revisions rq ON rq.id = i.current_revision_id
    WHERE aw.project_id = pid AND aw.withdrawn_at IS NULL
      AND EXISTS (SELECT FROM jsonb_array_elements(result) chosen WHERE chosen->>'itemId'=i.id::text)
    GROUP BY i.id, i.item_code, rq.quantity_num
    HAVING sum((e->>'qty')::numeric) > rq.quantity_num LIMIT 1;
  IF FOUND THEN RAISE EXCEPTION 'LOCK_CONFLICT: % 需求 %，合计锁定 %，请调整数量', r.item_code, r.quantity_num, r.used; END IF;
  INSERT INTO command_receipts(project_id, command_type, idempotency_key, payload_hash, response_json) VALUES(pid, 'award', idem, p->>'payloadHash', result);
  RETURN result;
END $$;

CREATE OR REPLACE FUNCTION v2_cmd_verified_awards(command jsonb)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY INVOKER AS $$
DECLARE
  pid uuid := (command->>'projectId')::uuid;
  result jsonb;
  change jsonb;
  v proposal_versions%ROWTYPE;
  picked text[];
BEGIN
  PERFORM 1 FROM projects WHERE id = pid FOR UPDATE;
  IF EXISTS (SELECT FROM command_receipts WHERE project_id = pid AND command_type = 'award'
       AND idempotency_key = command->>'idempotencyKey') THEN
    RETURN v2_cmd_awards(command);
  END IF;
  IF EXISTS (SELECT FROM jsonb_array_elements(command->'changes') ch JOIN agreement_reviews a
        ON a.version_id::text = ch->>'versionId' AND a.project_id = pid WHERE ch->>'action' IN ('lock', 'replace')
        AND a.sheet ? 'origins' AND NOT EXISTS (SELECT FROM command_receipts r WHERE r.project_id = pid
          AND r.command_type = 'quote_verified' AND r.idempotency_key = a.version_id::text)) THEN
    RETURN '{"hold":"原表未核完整，禁止锁定"}'::jsonb;
  END IF;
  result := v2_cmd_awards(command);
  FOR change IN SELECT value FROM jsonb_array_elements(command->'changes')
     WHERE value->>'action' IN ('lock', 'replace') LOOP
    SELECT * INTO STRICT v FROM proposal_versions WHERE project_id = pid AND id = (change->>'versionId')::uuid;
    IF EXISTS (SELECT FROM agreement_reviews a WHERE a.project_id = pid AND a.version_id = v.id
        AND a.sheet ? 'origins' AND NOT EXISTS (SELECT FROM command_receipts r WHERE r.project_id = pid
          AND r.command_type = 'quote_verified' AND r.idempotency_key = v.id::text)) THEN
      RAISE EXCEPTION 'LOCK_CONFLICT: 原表未核完整，禁止锁定';
    END IF;
    IF EXISTS (SELECT FROM jsonb_array_elements(change->'entries') e
       JOIN quote_lines l ON l.id = (e->>'lineId')::uuid
       WHERE NOT v2_item_awardable(v,(e->>'itemId')::uuid,(e->>'revisionId')::uuid)
         OR (l.pricing_role IN ('single_item', 'bundle_total')
         AND COALESCE(l.supplier_line_total_minor,
           CASE WHEN l.pricing_role = 'single_item' THEN round(l.unit_price_decimal * (e->>'qty')::numeric * power(10::numeric, v.minor_unit)) END, 0) <= 0)) THEN
      RAISE EXCEPTION 'LOCK_CONFLICT: 设备不属于本轮发函修订或未明确有效价格';
    END IF;
    SELECT array_agg(DISTINCT l.id::text) INTO picked FROM quote_lines l
     JOIN jsonb_array_elements(change->'entries') e ON l.id::text = e->>'lineId' OR
      (l.required_with_quote_line_id::text = e->>'lineId' AND l.fee_binding_mode = 'mandatory' AND l.pricing_role = 'separate_fee')
     WHERE l.proposal_version_id = v.id;
    IF EXISTS (SELECT FROM agreement_reviews a CROSS JOIN LATERAL jsonb_each(a.sheet->'origins') o
       WHERE a.version_id = v.id AND o.key = ANY(picked) AND o.value->>'kind' = 'allocated'
         AND EXISTS (SELECT FROM jsonb_each(a.sheet->'origins') peer
           WHERE peer.value->>'order' = o.value->>'order' AND NOT (peer.key = ANY(picked)))) THEN
      RAISE EXCEPTION 'LOCK_CONFLICT: 我方拆分仅供核算，请整行采用或取得独立分购报价';
    END IF;
    IF EXISTS (SELECT FROM jsonb_array_elements(change->'entries') e WHERE e ? 'independentBasis'
      AND (jsonb_typeof(e->'independentBasis') <> 'string' OR length(e->>'independentBasis') > 4000)) THEN
      RAISE EXCEPTION 'LOCK_CONFLICT: 请用文字说明独立采购依据及出处';
    END IF;
    IF EXISTS (WITH RECURSIVE children AS (
      SELECT i.id, i.item_kind FROM project_items i JOIN jsonb_array_elements(change->'entries') e ON i.parent_id = (e->>'itemId')::uuid
        WHERE i.project_id = pid AND i.status = 'active' AND NULLIF(TRIM(e->>'independentBasis'), '') IS NULL
      UNION SELECT i.id, i.item_kind FROM project_items i JOIN children c ON c.id = i.parent_id
        WHERE i.project_id = pid AND i.status = 'active')
      SELECT FROM children c WHERE c.item_kind = 'demand' AND NOT EXISTS (
        SELECT FROM quote_line_items li JOIN quote_lines l ON l.id = li.quote_line_id
        JOIN project_items i ON i.id = li.project_item_id
        JOIN item_requirement_revisions rev ON rev.id = i.current_revision_id
        JOIN scope_items si ON si.correspondence_id = v.based_on_scope_correspondence_id AND si.project_item_id = i.id
          AND v2_item_awardable(v,i.id,rev.id)
        WHERE li.project_item_id = c.id AND l.proposal_version_id = v.id AND l.response_type = 'offered'
          AND li.coverage_role IN ('supply_primary', 'supply_included') AND v2_review_level(l) IN ('normal', 'conforming')
          AND COALESCE(li.offered_qty_num, l.quantity_num) = rev.quantity_num
          AND COALESCE(v2_review_unit(l), NULLIF(li.offered_unit, ''), l.unit) = rev.unit
          AND (l.pricing_role IN ('free_of_charge', 'included_in_line') OR
            (l.pricing_role IN ('single_item', 'bundle_total') AND l.supplier_line_total_minor > 0)))) THEN
      RAISE EXCEPTION 'LOCK_CONFLICT: 必配项缺失或待核，请先核实供货范围或取得独立报价';
    END IF;
    IF EXISTS (SELECT FROM jsonb_array_elements(change->'entries') e WHERE NULLIF(TRIM(e->>'independentBasis'), '') IS NOT NULL) THEN
      UPDATE purchase_awards aw SET entries = (
        SELECT jsonb_agg(stored.e || CASE WHEN NULLIF(TRIM(requested.e->>'independentBasis'), '') IS NOT NULL
          THEN jsonb_build_object('independentBasis', trim(requested.e->>'independentBasis')) ELSE '{}'::jsonb END ORDER BY stored.ord)
        FROM jsonb_array_elements(aw.entries) WITH ORDINALITY stored(e, ord)
        JOIN jsonb_array_elements(change->'entries') requested(e) ON requested.e->>'itemId' = stored.e->>'itemId')
      WHERE aw.project_id = pid AND aw.version_id = v.id AND aw.withdrawn_at IS NULL;
    END IF;
  END LOOP;
  IF EXISTS (WITH RECURSIVE selected AS (
     SELECT a.version_id vid, e FROM purchase_awards a CROSS JOIN LATERAL jsonb_array_elements(a.entries) e
      WHERE a.project_id = pid AND a.withdrawn_at IS NULL),
   parents AS (SELECT id child, parent_id parent FROM project_items WHERE project_id = pid AND parent_id IS NOT NULL
     UNION SELECT p.child, i.parent_id FROM parents p JOIN project_items i ON i.id = p.parent WHERE i.parent_id IS NOT NULL)
   SELECT FROM selected a JOIN selected b ON a.vid <> b.vid
     JOIN parents p ON p.parent::text = a.e->>'itemId' AND p.child::text = b.e->>'itemId'
     JOIN quote_lines l ON l.id::text = a.e->>'lineId'
     WHERE l.pricing_role = 'bundle_total' AND EXISTS (SELECT FROM jsonb_array_elements(command->'changes') op
       WHERE op->>'action' IN ('lock', 'replace') AND op->>'versionId' IN (a.vid::text, b.vid::text))) THEN
     RAISE EXCEPTION 'LOCK_CONFLICT: 整包与下属设备跨报价重复，请先确认供货范围';
  END IF;
  RETURN result;
END $$;

-- 清单重报待办用于发函与跟进，其适用性由单厂逐项变化判断。历史整单标记不得把独立报价行全判待澄清。

CREATE OR REPLACE FUNCTION v2_review_level(ln quote_lines)
RETURNS text LANGUAGE sql STABLE SECURITY INVOKER AS $$
  SELECT COALESCE((
    SELECT CASE WHEN bool_or(q.review_context->>'kind' = 'deviation') THEN 'major_deviation' ELSE 'pending_clarify' END
    FROM proposal_versions v
    JOIN clarifications q ON q.invitation_id = v.invitation_id
      AND (
        q.review_context->>'proposalId' = v.proposal_id::text
        OR NULLIF(q.review_context->>'proposalId', '') IS NULL
      )
    WHERE v.id = ln.proposal_version_id
      AND q.project_id = ln.project_id
      AND q.review_context->>'blocking' = 'true'
      AND q.review_context->>'listChangeRequote' IS DISTINCT FROM 'true'
      AND (
        q.review_context->>'versionId' = ln.proposal_version_id::text
        OR (
          q.status NOT IN ('resolved', 'accepted_deviation')
          AND EXISTS (
            SELECT 1 FROM supplier_proposals p
            WHERE p.id = v.proposal_id AND p.latest_version_id = v.id
          )
        )
      )
      AND (q.status <> 'resolved' OR COALESCE(q.review_context->>'decision', '') NOT IN ('satisfied', 'mistake'))
      AND (
        q.review_context->>'wholeOffer' = 'true'
        OR (
          NULLIF(q.review_context->>'lineId', '') IS NULL
          AND COALESCE(jsonb_array_length(CASE WHEN jsonb_typeof(q.review_context->'lineIds') = 'array' THEN q.review_context->'lineIds' ELSE '[]'::jsonb END), 0) = 0
          AND COALESCE(jsonb_array_length(CASE WHEN jsonb_typeof(q.review_context->'itemIds') = 'array' THEN q.review_context->'itemIds' ELSE '[]'::jsonb END), 0) = 0
        )
        OR q.review_context->'lineIds' ? ln.id::text
        OR EXISTS (
          SELECT 1 FROM quote_line_items li
          WHERE li.quote_line_id = ln.id
            AND q.review_context->'itemIds' ? li.project_item_id::text
        )
      )
    HAVING count(*) > 0
  ), ln.deviation_level)
$$;

CREATE OR REPLACE FUNCTION v2_qry_proposals_bundle(
  p_project_id uuid,
  p_user_id text,
  p_invitation_id uuid DEFAULT NULL::uuid,
  p_version_ids uuid[] DEFAULT NULL::uuid[]
)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = workspace_your_app_schema, pg_catalog, pg_temp
AS $$
DECLARE
  v_access jsonb;
  v_can_view_price boolean;
  v_prop_ids uuid[];
  v_ver_ids uuid[];
BEGIN
  v_access := v2_resolve_project_access(p_project_id, p_user_id);
  IF v_access IS NULL THEN
    RETURN jsonb_build_object('notFound', true);
  END IF;
  v_can_view_price := COALESCE((v_access->>'canViewPrice')::boolean, false);

  IF p_version_ids IS NOT NULL AND COALESCE(array_length(p_version_ids, 1), 0) > 0 THEN
    SELECT COALESCE(array_agg(DISTINCT proposal_id), ARRAY[]::uuid[]),
           COALESCE(array_agg(DISTINCT id), ARRAY[]::uuid[])
    INTO v_prop_ids, v_ver_ids
    FROM proposal_versions
    WHERE project_id = p_project_id AND id = ANY(p_version_ids);
  ELSE
    SELECT COALESCE(array_agg(id ORDER BY _created_at ASC), ARRAY[]::uuid[])
    INTO v_prop_ids
    FROM supplier_proposals
    WHERE project_id = p_project_id
      AND (p_invitation_id IS NULL OR invitation_id = p_invitation_id);

    SELECT COALESCE(array_agg(id), ARRAY[]::uuid[])
    INTO v_ver_ids
    FROM proposal_versions
    WHERE project_id = p_project_id AND proposal_id = ANY(v_prop_ids);
  END IF;

  RETURN jsonb_build_object(
    'access', v_access,
    'proposals', COALESCE((
      SELECT jsonb_agg(
        jsonb_build_object(
          'id', p.id,
          'projectId', p.project_id,
          'invitationId', p.invitation_id,
          'proposalCode', p.proposal_code,
          'title', p.title,
          'description', p.description,
          'supersedesProposalId', p.supersedes_proposal_id,
          'latestVersionId', p.latest_version_id,
          'hasDraft', CASE WHEN v_can_view_price THEN (p.draft_payload_json IS NOT NULL) ELSE false END,
          'draftPayload', CASE WHEN v_can_view_price THEN p.draft_payload_json ELSE NULL END,
          'status', p.status,
          'lockVersion', p.lock_version,
          'createdAt', p._created_at
        ) ORDER BY p._created_at ASC
      )
      FROM supplier_proposals p
      WHERE p.id = ANY(v_prop_ids)
    ), '[]'::jsonb),

    'versions', COALESCE((
      SELECT jsonb_agg(
        jsonb_build_object(
          'id', v.id,
          'projectId', v.project_id,
          'invitationId', v.invitation_id,
          'proposalId', v.proposal_id,
          'supplierVersionNo', v.supplier_version_no,
          'entryRevision', v.entry_revision,
          'requestId', v.request_id,
          'previousVersionId', v.previous_version_id,
          'recordChangeReason', v.record_change_reason,
          'recordChangeNote', v.record_change_note,
          'supplierDocNo', CASE WHEN v_can_view_price THEN v.supplier_doc_no ELSE NULL END,
          'triggerType', v.trigger_type,
          'basedOnScopeCorrespondenceId', v.based_on_scope_correspondence_id,
          'primaryCorrespondenceId', v.primary_correspondence_id,
          'quoteDate', v.quote_date,
          'validUntil', v.valid_until,
          'deliveryTerms', CASE WHEN v_can_view_price THEN v.delivery_terms ELSE NULL END,
          'currency', v.currency,
          'minorUnit', v.minor_unit,
          'coverTotalMinor', CASE WHEN v_can_view_price AND v.cover_total_minor IS NOT NULL THEN v.cover_total_minor::text ELSE NULL END,
          'taxMode', CASE WHEN v_can_view_price THEN v.tax_mode ELSE 'unknown' END,
          'taxRate', CASE WHEN v_can_view_price THEN v.tax_rate::text ELSE NULL END,
          'commercialTermsJson', CASE WHEN v_can_view_price THEN v.commercial_terms_json ELSE NULL END,
          'commercialConditionsJson', CASE WHEN v_can_view_price THEN v.commercial_conditions_json ELSE NULL END,
          'notes', CASE WHEN v_can_view_price THEN v.notes ELSE NULL END,
          'createdAt', v._created_at
        ) ORDER BY v.supplier_version_no DESC, v.entry_revision DESC
      )
      FROM proposal_versions v
      WHERE v.id = ANY(v_ver_ids)
    ), '[]'::jsonb),

    'lines', COALESCE((
      WITH ver_ctx AS MATERIALIZED (
        SELECT
          v.id AS version_id,
          v.invitation_id,
          v.proposal_id,
          v.based_on_scope_correspondence_id,
          EXISTS (
            SELECT 1 FROM supplier_proposals sp
            WHERE sp.id = v.proposal_id AND sp.latest_version_id = v.id
          ) AS is_latest
        FROM proposal_versions v
        WHERE v.project_id = p_project_id
          AND v.id = ANY(v_ver_ids)
      ),
      blocking_clars AS MATERIALIZED (
        SELECT
          vc.version_id,
          (q.review_context->>'kind' = 'deviation') AS is_deviation,
          (
            q.review_context->>'wholeOffer' = 'true'
            OR (
              NULLIF(q.review_context->>'lineId', '') IS NULL
              AND COALESCE(jsonb_array_length(CASE WHEN jsonb_typeof(q.review_context->'lineIds') = 'array' THEN q.review_context->'lineIds' ELSE '[]'::jsonb END), 0) = 0
              AND COALESCE(jsonb_array_length(CASE WHEN jsonb_typeof(q.review_context->'itemIds') = 'array' THEN q.review_context->'itemIds' ELSE '[]'::jsonb END), 0) = 0
            )
          ) AS is_whole,
          CASE WHEN jsonb_typeof(q.review_context->'lineIds') = 'array' THEN q.review_context->'lineIds' ELSE '[]'::jsonb END AS line_ids,
          CASE WHEN jsonb_typeof(q.review_context->'itemIds') = 'array' THEN q.review_context->'itemIds' ELSE '[]'::jsonb END AS item_ids
        FROM ver_ctx vc
        JOIN clarifications q
          ON q.project_id = p_project_id
         AND q.invitation_id = vc.invitation_id
         AND (v_can_view_price OR q.issue_type NOT IN ('price_check', 'commercial'))
         AND (
           q.review_context->>'proposalId' = vc.proposal_id::text
           OR NULLIF(q.review_context->>'proposalId', '') IS NULL
         )
         AND q.review_context->>'blocking' = 'true'
      AND q.review_context->>'listChangeRequote' IS DISTINCT FROM 'true'
         AND (
           q.review_context->>'versionId' = vc.version_id::text
           OR (q.status NOT IN ('resolved', 'accepted_deviation') AND vc.is_latest)
         )
         AND (q.status <> 'resolved' OR COALESCE(q.review_context->>'decision', '') NOT IN ('satisfied', 'mistake'))
      ),
      line_items_map AS MATERIALIZED (
        SELECT qli.quote_line_id, array_agg(qli.project_item_id::text) AS item_ids
        FROM quote_line_items qli
        WHERE qli.proposal_version_id = ANY(v_ver_ids)
        GROUP BY qli.quote_line_id
      ),
      computed_levels AS (
        SELECT
          ln.id AS quote_line_id,
          CASE WHEN bool_or(bc.is_deviation) THEN 'major_deviation' ELSE 'pending_clarify' END AS lvl
        FROM quote_lines ln
        JOIN blocking_clars bc ON bc.version_id = ln.proposal_version_id
        LEFT JOIN line_items_map lim ON lim.quote_line_id = ln.id
        WHERE ln.proposal_version_id = ANY(v_ver_ids)
          AND (
            bc.is_whole
            OR bc.line_ids ? ln.id::text
            OR (
              lim.item_ids IS NOT NULL
              AND EXISTS (
                SELECT 1
                FROM jsonb_array_elements_text(bc.item_ids) AS elem
                WHERE elem = ANY(lim.item_ids)
              )
            )
          )
        GROUP BY ln.id
      ),
      unit_clars AS MATERIALIZED (
        SELECT
          vc.version_id,
          vc.based_on_scope_correspondence_id,
          q.review_context->'lineIds' AS line_ids,
          q.review_context->'itemIds' AS item_ids
        FROM ver_ctx vc
        JOIN clarifications q
          ON q.project_id = p_project_id
         AND q.invitation_id = vc.invitation_id
         AND q.scope_kind = 'internal_decision'
         AND q.status = 'resolved'
         AND q.review_context->>'unitMatch' = 'true'
         AND q.review_context->>'decision' = 'satisfied'
         AND q.review_context->>'versionId' = vc.version_id::text
         AND NULLIF(TRIM(q.resolution_note), '') IS NOT NULL
      ),
      computed_units AS (
        SELECT DISTINCT ON (ln.id)
          ln.id AS quote_line_id,
          r.unit AS confirmed_unit
        FROM unit_clars uc
        JOIN quote_lines ln ON ln.proposal_version_id = uc.version_id AND ln.project_id = p_project_id
        JOIN quote_line_items li ON li.quote_line_id = ln.id
        JOIN scope_items si ON si.correspondence_id = uc.based_on_scope_correspondence_id AND si.project_item_id = li.project_item_id
        JOIN project_items i ON i.id = li.project_item_id AND i.current_revision_id = si.item_requirement_revision_id
        JOIN item_requirement_revisions r ON r.id = i.current_revision_id
        WHERE uc.line_ids ? ln.id::text
          AND uc.item_ids ? li.project_item_id::text
          AND ln.quantity_num = r.quantity_num
          AND COALESCE(li.offered_qty_num, ln.quantity_num) = r.quantity_num
        ORDER BY ln.id
      )
      SELECT jsonb_agg(
        jsonb_build_object(
          'id', ln.id,
          'proposalVersionId', ln.proposal_version_id,
          'lineNo', ln.line_no,
          'responseType', ln.response_type,
          'pricingRole', ln.pricing_role,
          'bundleBreakable', ln.bundle_breakable,
          'includedInQuoteLineId', ln.included_in_quote_line_id,
          'supplierItemName', ln.supplier_item_name,
          'supplierSpecText', ln.supplier_spec_text,
          'quantityRaw', ln.quantity_raw,
          'quantityNum', ln.quantity_num::text,
          'unit', ln.unit,
          'unitPriceDecimal', CASE WHEN v_can_view_price THEN ln.unit_price_decimal::text ELSE NULL END,
          'supplierLineTotalMinor', CASE WHEN v_can_view_price AND ln.supplier_line_total_minor IS NOT NULL THEN ln.supplier_line_total_minor::text ELSE NULL END,
          'computedLineTotalMinor', CASE WHEN v_can_view_price AND ln.computed_line_total_minor IS NOT NULL THEN ln.computed_line_total_minor::text ELSE NULL END,
          'sourceDocumentId', CASE WHEN v_can_view_price OR (src_doc.id IS NOT NULL AND NOT src_doc.contains_price) THEN ln.source_document_id ELSE NULL END,
          'sourcePageRef', CASE WHEN v_can_view_price OR (src_doc.id IS NOT NULL AND NOT src_doc.contains_price) THEN ln.source_page_ref ELSE NULL END,
          'techNote', ln.tech_note,
          'supplierRequirements', CASE WHEN v_can_view_price THEN ln.supplier_requirements ELSE NULL END,
          'deviationNote', ln.deviation_note,
          'conditionNote', ln.condition_note,
          'deviationLevel', COALESCE(clvl.lvl, ln.deviation_level),
          'recordedLevel', ln.deviation_level,
          'confirmedUnit', cunit.confirmed_unit,
          'feeBindingMode', ln.fee_binding_mode,
          'requiredWithQuoteLineId', ln.required_with_quote_line_id
        ) ORDER BY ln.line_no ASC
      )
      FROM quote_lines ln
      LEFT JOIN documents src_doc ON src_doc.id = ln.source_document_id
      LEFT JOIN computed_levels clvl ON clvl.quote_line_id = ln.id
      LEFT JOIN computed_units cunit ON cunit.quote_line_id = ln.id
      WHERE ln.proposal_version_id = ANY(v_ver_ids)
    ), '[]'::jsonb),

    'lineItems', COALESCE((
      SELECT jsonb_agg(
        jsonb_build_object(
          'id', qli.id,
          'quoteLineId', qli.quote_line_id,
          'projectItemId', qli.project_item_id,
          'itemCode', pi.item_code,
          'coverageRole', qli.coverage_role,
          'offeredQtyRaw', qli.offered_qty_raw,
          'offeredQtyNum', qli.offered_qty_num::text,
          'offeredUnit', qli.offered_unit
        )
      )
      FROM quote_line_items qli
      LEFT JOIN project_items pi ON pi.id = qli.project_item_id
      WHERE qli.proposal_version_id = ANY(v_ver_ids)
    ), '[]'::jsonb),

    'docLinks', COALESCE((
      SELECT jsonb_agg(
        jsonb_build_object(
          'proposalVersionId', dl.proposal_version_id,
          'documentId', CASE WHEN v_can_view_price OR NOT COALESCE(d.contains_price, false) THEN dl.document_id ELSE NULL END,
          'fileName', CASE WHEN v_can_view_price OR NOT COALESCE(d.contains_price, false) THEN COALESCE(d.file_name, '原件') ELSE NULL END,
          'containsPrice', COALESCE(d.contains_price, false),
          'purposes', dl.link_purposes_json
        )
      )
      FROM document_links dl
      LEFT JOIN documents d ON d.id = dl.document_id
      WHERE dl.proposal_version_id = ANY(v_ver_ids)
    ), '[]'::jsonb)
  );
END;
$$;

CREATE OR REPLACE FUNCTION v2_qry_version_evidence(
  p_project_id uuid,
  p_user_id text,
  p_invitation_id uuid DEFAULT NULL::uuid,
  p_include_snapshot boolean DEFAULT false
)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = workspace_your_app_schema, pg_catalog, pg_temp
AS $$
DECLARE
  v_access jsonb;
  v_can_view_price boolean;
BEGIN
  v_access := v2_resolve_project_access(p_project_id, p_user_id);
  IF v_access IS NULL THEN
    RETURN '{}'::jsonb;
  END IF;
  v_can_view_price := COALESCE((v_access->>'canViewPrice')::boolean, false);

  RETURN COALESCE((
    SELECT jsonb_object_agg(
      v.id,
      jsonb_build_object(
        'snapshotFields', CASE
          WHEN NOT p_include_snapshot THEN NULL
          WHEN v_can_view_price THEN r.response_json->'snapshotFields'
          WHEN jsonb_typeof(r.response_json->'snapshotFields') = 'array' THEN COALESCE((
            SELECT jsonb_agg(f.value ORDER BY f.ord)
            FROM jsonb_array_elements(r.response_json->'snapshotFields') WITH ORDINALITY f(value, ord)
            WHERE COALESCE(f.value->>'group', '') <> 'commercial'
          ), '[]'::jsonb)
          ELSE NULL
        END,
        'documentOrigins', CASE WHEN v_can_view_price THEN r.response_json->'documentOrigins' ELSE NULL END,
        'origins', CASE WHEN v_can_view_price THEN a.sheet->'origins' ELSE NULL END,
        'verified', r.id IS NOT NULL,
        'withdrawnOrder', CASE WHEN v_can_view_price THEN r.response_json#>'{withdrawnItem,order}' ELSE NULL END,
        'placement', r.response_json->'placement',
        'issues', (
          SELECT jsonb_agg(jsonb_build_object(
            'whole', q.review_context->'wholeOffer',
            'level', CASE WHEN q.review_context->>'kind' = 'deviation' THEN 'major_deviation' ELSE 'pending_clarify' END,
            'lineIds', q.review_context->'lineIds',
            'itemIds', q.review_context->'itemIds'
          ))
          FROM clarifications q
          WHERE q.project_id = v.project_id
            AND q.invitation_id = v.invitation_id
            AND (v_can_view_price OR q.issue_type NOT IN ('price_check', 'commercial'))
            AND q.review_context->>'proposalId' = v.proposal_id::text
            AND q.review_context->>'blocking' = 'true'
      AND q.review_context->>'listChangeRequote' IS DISTINCT FROM 'true'
            AND (
              q.review_context->>'versionId' = v.id::text
              OR (q.status NOT IN ('resolved', 'accepted_deviation') AND EXISTS (
                SELECT 1 FROM supplier_proposals p WHERE p.id = v.proposal_id AND p.latest_version_id = v.id
              ))
            )
            AND (q.status <> 'resolved' OR COALESCE(q.review_context->>'decision', '') NOT IN ('satisfied', 'mistake'))
        )
      )
    )
    FROM proposal_versions v
    LEFT JOIN agreement_reviews a ON a.project_id = v.project_id AND a.version_id = v.id
    LEFT JOIN command_receipts r ON r.project_id = v.project_id AND r.command_type = 'quote_verified' AND r.idempotency_key = v.id::text
    WHERE v.project_id = p_project_id
      AND (p_invitation_id IS NULL OR v.invitation_id = p_invitation_id)
  ), '{}'::jsonb);
END;
$$;

CREATE OR REPLACE FUNCTION v2_guard_award_response() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER AS $$
BEGIN
 IF NOT EXISTS(SELECT 1 FROM document_links WHERE proposal_version_id=NEW.version_id AND link_purposes_json ? 'tech_agreement') THEN
   RAISE EXCEPTION 'LOCK_CONFLICT: 请先补齐本版技术协议';
 END IF;
 IF EXISTS(SELECT 1 FROM supplier_proposals WHERE latest_version_id=NEW.version_id AND draft_payload_json->>'publishMode'='new_supplier_version') THEN
   RAISE EXCEPTION 'LOCK_CONFLICT: 有待核对的新报价草稿';
 END IF;
 IF EXISTS(SELECT 1 FROM clarifications c WHERE c.invitation_id=NEW.invitation_id
    AND c.review_context->>'listChangeRequote' IS DISTINCT FROM 'true'
    AND c.status NOT IN ('resolved','accepted_deviation') AND c.issue_type IN ('commercial','scope_gap','price_check')
    AND (NOT EXISTS(SELECT 1 FROM clarification_refs f WHERE f.clarification_id=c.id AND f.project_item_id IS NOT NULL)
    OR EXISTS(SELECT 1 FROM clarification_refs f,jsonb_array_elements(NEW.entries) e WHERE f.clarification_id=c.id AND f.project_item_id::text=e->>'itemId'))) THEN
   RAISE EXCEPTION 'LOCK_CONFLICT: 请先处理相关价格、商务或范围澄清';
 END IF;
 RETURN NEW;
END $$;

-- 总控表重报只读逐项计数，避免历史重报在普通澄清中重复挂账。
CREATE OR REPLACE FUNCTION v2_qry_overview_bundle(p_project_id uuid, p_user_id text)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = workspace_your_app_schema, pg_catalog, pg_temp
AS $$
DECLARE
  v_access jsonb;
  v_can_view_price boolean;
  v_proj projects%ROWTYPE;
BEGIN
  v_access := v2_resolve_project_access(p_project_id, p_user_id);
  IF v_access IS NULL THEN
    RETURN jsonb_build_object('notFound', true);
  END IF;
  v_can_view_price := COALESCE((v_access->>'canViewPrice')::boolean, false);

  SELECT * INTO v_proj FROM projects WHERE id = p_project_id;

  RETURN jsonb_build_object(
    'access', v_access,
    'project', jsonb_build_object(
      'id', v_proj.id,
      'code', v_proj.code,
      'name', v_proj.name
    ),
    'activeDemandItemIds', COALESCE((
      SELECT jsonb_agg(id)
      FROM project_items
      WHERE project_id = p_project_id AND status = 'active' AND item_kind = 'demand'
    ), '[]'::jsonb),
    'activeMainDemandItemCount', (
      SELECT COUNT(*)::int
      FROM project_items pi
      WHERE pi.project_id = p_project_id
        AND pi.status = 'active'
        AND pi.item_kind = 'demand'
        AND pi.item_role = 'main'
    ),
    'activeSubDemandItemCount', (
      SELECT COUNT(*)::int
      FROM project_items pi
      WHERE pi.project_id = p_project_id
        AND pi.status = 'active'
        AND pi.item_kind = 'demand'
        AND pi.item_role = 'accessory'
    ),
    'activeGroupItemCount', (
      SELECT COUNT(*)::int
      FROM project_items
      WHERE project_id = p_project_id AND status = 'active' AND item_kind = 'group'
    ),
    'invitations', COALESCE((
      SELECT jsonb_agg(
        jsonb_build_object(
          'id', inv.id,
          'roundId', inv.round_id,
          'eventKey', COALESCE(r.event_key, ''),
          'roundTitle', COALESCE(r.title, ''),
          'roundNo', COALESCE(r.round_no, 1),
          'supplierId', inv.supplier_id,
          'supplierCode', COALESCE(s.code, ''),
          'supplierName', COALESCE(s.name, ''),
          'supplierShortName', s.short_name,
          'ownerName', inv.owner_name,
          'dueDate', inv.due_date,
          'status', inv.status,
          'currentScopeCorrespondenceId', inv.current_scope_correspondence_id,
          'currentScopeItemCount', COALESCE(sc.cnt, 0),
          'pendingDraftCount', COALESCE(pc.cnt, 0),
          'nextActionNote', inv.next_action_note,
          'nextActionOwner', inv.next_action_owner
        ) ORDER BY inv._created_at DESC
      )
      FROM rfq_invitations inv
      LEFT JOIN rfq_rounds r ON r.id = inv.round_id
      LEFT JOIN suppliers s ON s.id = inv.supplier_id
      LEFT JOIN (
        SELECT correspondence_id, COUNT(*)::int AS cnt
        FROM scope_items WHERE project_id = p_project_id
        GROUP BY correspondence_id
      ) sc ON sc.correspondence_id = inv.current_scope_correspondence_id
      LEFT JOIN (
        SELECT invitation_id, COUNT(*)::int AS cnt
        FROM correspondence
        WHERE project_id = p_project_id AND delivery_status = 'pending_notify'
        GROUP BY invitation_id
      ) pc ON pc.invitation_id = inv.id
      WHERE inv.project_id = p_project_id
    ), '[]'::jsonb),
    'activeScopeRows', COALESCE((
      SELECT jsonb_agg(
        jsonb_build_object(
          'correspondenceId', si.correspondence_id,
          'projectItemId', si.project_item_id,
          'sourcePackageName', si.source_package_name
        )
      )
      FROM scope_items si
      WHERE si.project_id = p_project_id
        AND si.correspondence_id IN (
          SELECT current_scope_correspondence_id
          FROM rfq_invitations
          WHERE project_id = p_project_id AND current_scope_correspondence_id IS NOT NULL
        )
    ), '[]'::jsonb),
    'inboundStats', COALESCE((
      SELECT jsonb_agg(
        jsonb_build_object(
          'invitationId', t.invitation_id,
          'hasInboundAttachments', t.has_att,
          'latestInboundAt', t.latest_at
        )
      )
      FROM (
        SELECT
          c.invitation_id,
          BOOL_OR(
            v2_internal_correspondence_has_docs(p_project_id, c.id)
            OR c.event_type = 'inbound_files'
          ) AS has_att,
          MAX(COALESCE(c.occurred_at, c._created_at)) AS latest_at
        FROM correspondence c
        WHERE c.project_id = p_project_id AND c.direction = 'inbound' AND c.delivery_status = 'received'
        GROUP BY c.invitation_id
      ) t
    ), '[]'::jsonb),
    'proposals', v2_internal_project_proposal_meta(p_project_id),
    'versions', v2_internal_project_version_completeness(p_project_id),
    'reviews', COALESCE((
      SELECT jsonb_agg(
        jsonb_build_object(
          'proposalVersionId', rv.proposal_version_id,
          'reviewType', rv.review_type,
          'verdict', rv.verdict
        ) ORDER BY rv.reviewed_at DESC
      )
      FROM review_records rv
      WHERE rv.project_id = p_project_id AND rv.review_type = 'technical_acceptability'
    ), '[]'::jsonb),
    'openClarByInv', COALESCE((
      SELECT jsonb_agg(jsonb_build_object('invitationId', invitation_id, 'cnt', cnt))
      FROM (
        SELECT invitation_id, COUNT(*)::int AS cnt
        FROM clarifications
        WHERE project_id = p_project_id
          AND invitation_id IS NOT NULL
          AND review_context->>'listChangeRequote' IS DISTINCT FROM 'true'
          AND status NOT IN ('resolved', 'accepted_deviation')
          AND (v_can_view_price OR issue_type NOT IN ('price_check', 'commercial'))
        GROUP BY invitation_id
      ) t
    ), '[]'::jsonb),
    'projectLevelOpenClars', (
      SELECT COUNT(*)::int
      FROM clarifications
      WHERE project_id = p_project_id
        AND invitation_id IS NULL
        AND status NOT IN ('resolved', 'accepted_deviation')
        AND (v_can_view_price OR issue_type NOT IN ('price_check', 'commercial'))
    ),
    'validScenarioCount', CASE WHEN v_can_view_price THEN (
      SELECT COUNT(*)::int
      FROM comparison_scenarios
      WHERE project_id = p_project_id AND is_combination_valid = true
    ) ELSE 0 END,
    'projectSuppliers', COALESCE((
      SELECT jsonb_agg(jsonb_build_object('supplierId', supplier_id, 'participationStatus', participation_status))
      FROM project_suppliers WHERE project_id = p_project_id
    ), '[]'::jsonb),
    'eventSuppliers', COALESCE((
      SELECT jsonb_agg(jsonb_build_object('eventKey', event_key, 'supplierId', supplier_id, 'stage', stage))
      FROM rfq_event_suppliers WHERE project_id = p_project_id
    ), '[]'::jsonb),
    'plans', COALESCE((
      SELECT jsonb_agg(jsonb_build_object('id', id, 'name', name))
      FROM package_plans WHERE project_id = p_project_id
    ), '[]'::jsonb),
    'packages', COALESCE((
      SELECT jsonb_agg(
        jsonb_build_object(
          'id', id,
          'planId', plan_id,
          'code', code,
          'name', name,
          'ownerName', owner_name,
          'targetDueDate', target_due_date
        ) ORDER BY sort_order ASC, code ASC
      )
      FROM packages WHERE project_id = p_project_id
    ), '[]'::jsonb),
    'packageItems', COALESCE((
      SELECT jsonb_agg(jsonb_build_object('packageId', package_id, 'projectItemId', project_item_id))
      FROM package_items WHERE project_id = p_project_id
    ), '[]'::jsonb)
  );
END;
$$;

-- 左树历史总数保留重报任务，当前清单提醒只看逐项计数。
CREATE OR REPLACE FUNCTION v2_qry_workbench_tree(p_project_id uuid, p_user_id text)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = workspace_your_app_schema, pg_catalog, pg_temp
AS $$
DECLARE
  v_access jsonb;
  v_can_view_price boolean;
BEGIN
  v_access := v2_resolve_project_access(p_project_id, p_user_id);
  IF v_access IS NULL THEN
    RETURN jsonb_build_object('notFound', true);
  END IF;
  v_can_view_price := COALESCE((v_access->>'canViewPrice')::boolean, false);

  RETURN jsonb_build_object(
    'access', v_access,
    'projectSuppliers', COALESCE((
      SELECT jsonb_agg(
        jsonb_build_object(
          'id', ps.id,
          'projectId', ps.project_id,
          'supplierId', ps.supplier_id,
          'supplierCode', COALESCE(s.code, ''),
          'supplierName', COALESCE(s.name, ''),
          'supplierShortName', s.short_name,
          'participationStatus', ps.participation_status,
          'statusReason', ps.status_reason,
          'statusChangedBy', ps.status_changed_by,
          'statusChangedAt', ps.status_changed_at,
          'ownerUserId', ps.owner_user_id,
          'ownerName', ps.owner_name,
          'notes', ps.notes,
          'sortOrder', ps.sort_order,
          'lockVersion', ps.lock_version
        ) ORDER BY ps.sort_order ASC, ps._created_at ASC
      )
      FROM project_suppliers ps
      LEFT JOIN suppliers s ON s.id = ps.supplier_id
      WHERE ps.project_id = p_project_id
    ), '[]'::jsonb),

    'eventSuppliers', COALESCE((
      SELECT jsonb_agg(
        jsonb_build_object(
          'id', es.id,
          'projectId', es.project_id,
          'eventKey', es.event_key,
          'supplierId', es.supplier_id,
          'stage', es.stage,
          'eliminatedReason', es.eliminated_reason,
          'stageChangedBy', es.stage_changed_by,
          'stageChangedAt', es.stage_changed_at,
          'notes', es.notes,
          'lockVersion', es.lock_version
        )
      )
      FROM rfq_event_suppliers es
      WHERE es.project_id = p_project_id
    ), '[]'::jsonb),

    'invitations', COALESCE((
      SELECT jsonb_agg(
        jsonb_build_object(
          'id', inv.id,
          'projectId', inv.project_id,
          'roundId', inv.round_id,
          'eventKey', COALESCE(r.event_key, ''),
          'roundTitle', COALESCE(r.title, ''),
          'roundNo', COALESCE(r.round_no, 1),
          'supplierId', inv.supplier_id,
          'supplierCode', COALESCE(s.code, ''),
          'supplierName', COALESCE(s.name, ''),
          'supplierShortName', s.short_name,
          'ownerUserId', inv.owner_user_id,
          'ownerName', inv.owner_name,
          'dueDate', inv.due_date,
          'status', inv.status,
          'writable', v_can_view_price AND (v_access->>'role' IN ('owner','editor')) AND v2_check_invitation_writable(p_project_id, inv.id),
          'predecessorInvitationId', inv.predecessor_invitation_id,
          'copiedFromScopeId', inv.copied_from_scope_id,
          'currentScopeCorrespondenceId', inv.current_scope_correspondence_id,
          'currentScopeItemCount', COALESCE(sc.cnt, 0),
          'pendingDraftCount', COALESCE(pc.cnt, 0),
          'nextActionNote', inv.next_action_note,
          'nextActionOwner', inv.next_action_owner,
          'lockVersion', inv.lock_version,
          'createdAt', inv._created_at,
          'updatedAt', inv._updated_at
        ) ORDER BY inv._created_at DESC
      )
      FROM rfq_invitations inv
      LEFT JOIN rfq_rounds r ON r.id = inv.round_id
      LEFT JOIN suppliers s ON s.id = inv.supplier_id
      LEFT JOIN (
        SELECT correspondence_id, COUNT(*)::int AS cnt
        FROM scope_items WHERE project_id = p_project_id
        GROUP BY correspondence_id
      ) sc ON sc.correspondence_id = inv.current_scope_correspondence_id
      LEFT JOIN (
        SELECT invitation_id, COUNT(*)::int AS cnt
        FROM correspondence
        WHERE project_id = p_project_id AND delivery_status = 'pending_notify'
        GROUP BY invitation_id
      ) pc ON pc.invitation_id = inv.id
      WHERE inv.project_id = p_project_id
    ), '[]'::jsonb),

    'proposals', COALESCE((
      SELECT jsonb_agg(
        jsonb_build_object(
          'id', p.id,
          'invitationId', p.invitation_id,
          'proposalCode', p.proposal_code,
          'title', p.title,
          'latestVersionId', p.latest_version_id,
          'hasDraft', CASE WHEN v_can_view_price THEN (p.draft_payload_json IS NOT NULL) ELSE false END
        ) ORDER BY p._created_at ASC
      )
      FROM supplier_proposals p
      WHERE p.project_id = p_project_id
    ), '[]'::jsonb),

    'versions', COALESCE((
      SELECT jsonb_agg(
        jsonb_build_object(
          'id', v.id,
          'invitationId', v.invitation_id,
          'proposalId', v.proposal_id,
          'supplierVersionNo', v.supplier_version_no,
          'entryRevision', v.entry_revision,
          'receiptId', v.primary_correspondence_id,
          'requestId', v.request_id,
          'previousVersionId', v.previous_version_id,
          'triggerType', v.trigger_type,
          'recordChangeReason', v.record_change_reason,
          'recordChangeNote', v.record_change_note,
          'currency', v.currency,
          'minorUnit', v.minor_unit,
          'coverTotalMinor', CASE WHEN v_can_view_price AND v.cover_total_minor IS NOT NULL THEN v.cover_total_minor::text ELSE NULL END,
          'linesSum', CASE WHEN v_can_view_price THEN ql.lines_sum ELSE NULL END,
          'lineCount', COALESCE(ql.line_count, 0),
          'docCount', COALESCE(vdc.doc_count, 0),
          'quoteDate', v.quote_date,
          'createdAt', v._created_at
        ) ORDER BY v.supplier_version_no ASC, v.entry_revision DESC
      )
      FROM proposal_versions v
      LEFT JOIN (
        SELECT
          proposal_version_id,
          COUNT(*)::int AS line_count,
          SUM(CASE WHEN response_type = 'offered' AND pricing_role NOT IN ('info_breakdown', 'included_in_line') THEN supplier_line_total_minor ELSE NULL END)::text AS lines_sum
        FROM quote_lines
        WHERE project_id = p_project_id
        GROUP BY proposal_version_id
      ) ql ON ql.proposal_version_id = v.id
      LEFT JOIN (
        SELECT dl.proposal_version_id, COUNT(*)::int AS doc_count
        FROM document_links dl
        JOIN documents d ON d.id = dl.document_id
        WHERE dl.project_id = p_project_id
          AND dl.proposal_version_id IS NOT NULL
          AND (v_can_view_price OR NOT d.contains_price)
        GROUP BY dl.proposal_version_id
      ) vdc ON vdc.proposal_version_id = v.id
      WHERE v.project_id = p_project_id
    ), '[]'::jsonb),

    'supDocCounts', COALESCE((
      SELECT jsonb_agg(jsonb_build_object('supplierId', supplier_id, 'cnt', cnt))
      FROM (
        SELECT supplier_id, COUNT(*)::int AS cnt
        FROM documents d
        WHERE project_id = p_project_id AND supplier_id IS NOT NULL AND (v_can_view_price OR NOT d.contains_price)
          AND NOT EXISTS(SELECT FROM document_links dl JOIN correspondence c ON c.id=dl.correspondence_id
            WHERE dl.document_id=d.id AND c.target_proposal_id IS NOT NULL AND c.delivery_status='cancelled')
        GROUP BY supplier_id
      ) t
    ), '[]'::jsonb),

    'invInboundDocCounts', COALESCE((
      SELECT jsonb_agg(jsonb_build_object('invitationId', invitation_id, 'cnt', cnt))
      FROM (
        SELECT c.invitation_id, COUNT(DISTINCT dl.document_id)::int AS cnt
        FROM correspondence c
        JOIN document_links dl ON dl.correspondence_id = c.id
        JOIN documents d ON d.id = dl.document_id
        WHERE c.project_id = p_project_id
          AND c.direction = 'inbound'
          AND c.delivery_status = 'received'
          AND (v_can_view_price OR NOT d.contains_price)
        GROUP BY c.invitation_id
      ) t
    ), '[]'::jsonb),

    'clarificationStats', COALESCE((
      SELECT jsonb_agg(jsonb_build_object('invitationId', invitation_id, 'totalCnt', total_cnt, 'openCnt', open_cnt))
      FROM (
        SELECT
          invitation_id,
          COUNT(*)::int AS total_cnt,
          SUM(CASE WHEN status NOT IN ('resolved', 'accepted_deviation')
              AND review_context->>'listChangeRequote' IS DISTINCT FROM 'true' THEN 1 ELSE 0 END)::int AS open_cnt
        FROM clarifications
        WHERE project_id = p_project_id
          AND invitation_id IS NOT NULL
          AND (v_can_view_price OR issue_type NOT IN ('price_check', 'commercial'))
        GROUP BY invitation_id
      ) t
    ), '[]'::jsonb)
  );
END;
$$;
