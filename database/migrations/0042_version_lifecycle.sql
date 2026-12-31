-- 0042: explicit inbound provenance, immutable publication evidence and revision lineage.
-- No historical inference. Existing versions have no known predecessor until proven.
ALTER TABLE correspondence
  DROP CONSTRAINT chk_corr_event_type,
  ADD CONSTRAINT chk_corr_event_type CHECK (event_type IN
    ('initial_rfq','scope_change','inbound_files','clarification_out','clarification_in','follow_up','supplier_update')),
  ADD COLUMN target_proposal_id uuid,
  ADD COLUMN based_on_scope_id uuid,
  ADD COLUMN cancelled_at timestamptz,
  ADD COLUMN cancelled_by text,
  ADD COLUMN cancel_reason text,
  ADD CONSTRAINT fk_corr_target_proposal FOREIGN KEY (target_proposal_id, invitation_id)
    REFERENCES supplier_proposals(id, invitation_id) DEFERRABLE INITIALLY DEFERRED,
  ADD CONSTRAINT fk_corr_basis FOREIGN KEY (based_on_scope_id, invitation_id)
    REFERENCES correspondence(id, invitation_id) DEFERRABLE INITIALLY DEFERRED,
  ADD CONSTRAINT chk_update_source CHECK (
    (target_proposal_id IS NULL AND based_on_scope_id IS NULL AND event_type <> 'supplier_update')
    OR (target_proposal_id IS NOT NULL AND based_on_scope_id IS NOT NULL AND request_id IS NULL
        AND direction='inbound' AND btrim(summary)<>'' AND id<>based_on_scope_id
        AND ((event_type='supplier_update' AND supplement_to IS NULL)
          OR (event_type='inbound_files' AND supplement_to IS NOT NULL AND id<>supplement_to))
        AND (delivery_status='received' OR (delivery_status='cancelled' AND cancelled_at IS NOT NULL
          AND nullif(btrim(cancelled_by),'') IS NOT NULL AND nullif(btrim(cancel_reason),'') IS NOT NULL))));
CREATE INDEX ix_update_proposal ON correspondence(target_proposal_id) WHERE target_proposal_id IS NOT NULL;
CREATE INDEX ix_corr_supplements ON correspondence(invitation_id,supplement_to) WHERE supplement_to IS NOT NULL;

ALTER TABLE proposal_versions ADD COLUMN previous_version_id uuid,
  ADD CONSTRAINT fk_version_previous FOREIGN KEY (previous_version_id, proposal_id)
    REFERENCES proposal_versions(id, proposal_id) DEFERRABLE INITIALLY DEFERRED,
  ADD CONSTRAINT chk_version_predecessor CHECK (previous_version_id IS DISTINCT FROM id);
-- Trigger below enforces the exact equivalence for new external versions.
CREATE UNIQUE INDEX uq_supplier_update_publication ON proposal_versions(proposal_id,primary_correspondence_id)
  WHERE entry_revision=1 AND trigger_type='supplier_voluntary_revision' AND primary_correspondence_id IS NOT NULL
    AND previous_version_id IS NOT NULL;
CREATE INDEX ix_version_receipt ON proposal_versions(primary_correspondence_id) WHERE primary_correspondence_id IS NOT NULL;

-- Both the root and all its supplements carry target_proposal_id. Restrictive policies
-- intersect the existing member/writer policies, including on transitions between types.
CREATE POLICY update_price_read ON correspondence AS RESTRICTIVE FOR SELECT TO authenticated_workspace_your_app_schema
 USING (target_proposal_id IS NULL OR v2_rls_can_view_price(project_id));
CREATE POLICY update_price_insert ON correspondence AS RESTRICTIVE FOR INSERT TO authenticated_workspace_your_app_schema
 WITH CHECK (target_proposal_id IS NULL OR v2_rls_can_write_price(project_id));
CREATE POLICY update_price_update ON correspondence AS RESTRICTIVE FOR UPDATE TO authenticated_workspace_your_app_schema
 USING (target_proposal_id IS NULL OR v2_rls_can_write_price(project_id))
 WITH CHECK (target_proposal_id IS NULL OR v2_rls_can_write_price(project_id));
CREATE POLICY update_price_delete ON correspondence AS RESTRICTIVE FOR DELETE TO authenticated_workspace_your_app_schema
 USING (target_proposal_id IS NULL OR v2_rls_is_owner(project_id));

-- Caller locks the invitation before testing. A draft successor does not supersede an issued round.
CREATE OR REPLACE FUNCTION v2_check_invitation_writable(
 p_project_id uuid, p_invitation_id uuid, p_proposal_id uuid DEFAULT NULL
) RETURNS boolean LANGUAGE sql STABLE SECURITY INVOKER AS $$
 SELECT (v2_rls_is_trusted_service_caller() OR v2_rls_can_write_price(p_project_id))
 AND EXISTS (
   SELECT 1 FROM rfq_invitations i
   JOIN projects pr ON pr.id=i.project_id AND pr.status='active'
   JOIN rfq_rounds r ON r.id=i.round_id AND r.status='active'
   JOIN project_suppliers ps ON ps.project_id=i.project_id AND ps.supplier_id=i.supplier_id
   JOIN rfq_event_suppliers es ON es.project_id=i.project_id AND es.supplier_id=i.supplier_id AND es.event_key=r.event_key
   WHERE i.project_id=p_project_id AND i.id=p_invitation_id
     AND i.status NOT IN ('closed','declined') AND ps.participation_status='active' AND es.stage<>'eliminated'
     AND NOT v2_is_inquiry_locked(i.id)
     AND NOT EXISTS (SELECT 1 FROM rfq_invitations n JOIN rfq_rounds nr ON nr.id=n.round_id
       WHERE n.project_id=i.project_id AND n.supplier_id=i.supplier_id AND nr.event_key=r.event_key
         AND nr.round_no>r.round_no AND n.current_scope_correspondence_id IS NOT NULL)
     AND (p_proposal_id IS NULL OR EXISTS (SELECT 1 FROM supplier_proposals s
       WHERE s.id=p_proposal_id AND s.invitation_id=i.id AND s.status='active'))
 )
$$;

-- Draft content is guarded under the same parent lock as cancellation and publication.
CREATE OR REPLACE FUNCTION v2_cmd_save_quote_draft(pid uuid,sid uuid,expected integer,draft jsonb)
RETURNS integer LANGUAGE plpgsql SECURITY INVOKER AS $$
DECLARE iid uuid; new_lock integer;
BEGIN
 SELECT i.id INTO iid FROM rfq_invitations i JOIN supplier_proposals s ON s.invitation_id=i.id
 WHERE i.project_id=pid AND s.id=sid FOR UPDATE OF i;
 IF NOT v2_check_invitation_writable(pid,iid,sid) THEN RAISE EXCEPTION 'LOCK_CONFLICT: 当前轮次或方案不可写'; END IF;
 IF draft->>'primaryCorrespondenceId' IS NOT NULL AND NOT EXISTS (
   SELECT 1 FROM correspondence c WHERE c.id=(draft->>'primaryCorrespondenceId')::uuid AND c.invitation_id=iid
    AND c.delivery_status='received' AND c.supplement_to IS NULL AND (c.target_proposal_id IS NULL OR c.target_proposal_id=sid)
 ) THEN RAISE EXCEPTION 'LOCK_CONFLICT: 草稿来件已失效'; END IF;
 IF EXISTS (
   SELECT FROM jsonb_array_elements(nullif(draft->'documentLinks','null'::jsonb)) link
   JOIN document_links dl ON dl.document_id=(link->>'documentId')::uuid
   JOIN correspondence c ON c.id=dl.correspondence_id
   WHERE c.invitation_id=iid AND c.target_proposal_id=sid AND c.delivery_status='cancelled'
     AND NOT EXISTS (SELECT FROM document_links valid JOIN correspondence r ON r.id=valid.correspondence_id
       WHERE valid.document_id=dl.document_id AND r.invitation_id=iid AND r.delivery_status='received'
         AND (r.target_proposal_id IS NULL OR r.target_proposal_id=sid))
 ) THEN RAISE EXCEPTION 'LOCK_CONFLICT: 草稿引用了已撤销的原件'; END IF;
 UPDATE supplier_proposals SET draft_payload_json=NULLIF(draft,'null'::jsonb),lock_version=lock_version+1
 WHERE id=sid AND project_id=pid AND lock_version=expected RETURNING lock_version INTO new_lock;
 IF NOT FOUND THEN RAISE EXCEPTION 'LOCK_CONFLICT: 方案草稿已被他人更新，请刷新后重试'; END IF;
 RETURN new_lock;
END $$;

CREATE OR REPLACE FUNCTION v2_cmd_delete_project(p_project_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
AS $$
DECLARE
  v_deleted uuid;
BEGIN
  -- 一开始先锁定项目主记录并复核 owner 身份，避免清理业务子表后再因主表 RLS 失败造成部分删除
  PERFORM 1 FROM projects WHERE id = p_project_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_FOUND: 项目不存在或无权删除';
  END IF;
  IF NOT v2_rls_is_trusted_service_caller() AND NOT v2_rls_is_owner(p_project_id) THEN
    RAISE EXCEPTION 'FORBIDDEN: 仅项目负责人可删除采购项目';
  END IF;

  -- 先删除定标记录（解除 trg_guard_award_response / trg_guard_award_quantity 对后续解引用 UPDATE 的拦截；全命令同事务，若后续失败将完整回滚）
  DELETE FROM purchase_awards WHERE project_id = p_project_id;

  UPDATE rfq_invitations
  SET current_scope_correspondence_id = NULL,
      predecessor_invitation_id = NULL,
      copied_from_scope_id = NULL
  WHERE project_id = p_project_id;

  UPDATE supplier_proposals
  SET latest_version_id = NULL, supersedes_proposal_id = NULL
  WHERE project_id = p_project_id;

  UPDATE project_items
  SET current_revision_id = NULL, parent_id = NULL
  WHERE project_id = p_project_id;

  UPDATE quote_lines
  SET required_with_quote_line_id = NULL
  WHERE project_id = p_project_id;

  DELETE FROM review_previews WHERE project_id = p_project_id;
  DELETE FROM agreement_reviews WHERE project_id = p_project_id;
  DELETE FROM letter_templates WHERE project_id = p_project_id;
  DELETE FROM command_receipts WHERE project_id = p_project_id;
  DELETE FROM comparison_scenarios WHERE project_id = p_project_id;
  DELETE FROM review_records WHERE project_id = p_project_id;
  DELETE FROM clarification_refs WHERE project_id = p_project_id;
  DELETE FROM clarifications WHERE project_id = p_project_id;
  DELETE FROM document_links WHERE project_id = p_project_id;
  DELETE FROM quote_line_items WHERE project_id = p_project_id;
  DELETE FROM quote_lines WHERE project_id = p_project_id AND pricing_role = 'included_in_line';
  DELETE FROM quote_lines WHERE project_id = p_project_id;
  DELETE FROM proposal_versions WHERE project_id = p_project_id;
  DELETE FROM scope_items WHERE project_id = p_project_id;
  DELETE FROM correspondence WHERE project_id = p_project_id;
  DELETE FROM supplier_proposals WHERE project_id = p_project_id;
  DELETE FROM rfq_invitations WHERE project_id = p_project_id;
  DELETE FROM rfq_rounds WHERE project_id = p_project_id;
  DELETE FROM rfq_event_suppliers WHERE project_id = p_project_id;
  DELETE FROM project_suppliers WHERE project_id = p_project_id;
  DELETE FROM package_items WHERE project_id = p_project_id;
  DELETE FROM packages WHERE project_id = p_project_id;
  DELETE FROM package_plans WHERE project_id = p_project_id;
  DELETE FROM documents WHERE project_id = p_project_id;
  DELETE FROM item_requirement_revisions WHERE project_id = p_project_id;
  DELETE FROM project_items WHERE project_id = p_project_id;

  DELETE FROM projects WHERE id = p_project_id RETURNING id INTO v_deleted;
  IF v_deleted IS NULL THEN
    RAISE EXCEPTION 'FORBIDDEN: 无法删除项目主记录，已中止并回滚全部删除操作';
  END IF;

  RETURN jsonb_build_object('ok', true, 'deletedProjectId', v_deleted);
END;
$$;

-- The older batch send command still inserts clarification_out directly.
CREATE OR REPLACE FUNCTION v2_check_question_round() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER AS $$
BEGIN
 IF NEW.event_type='clarification_out' AND (
    NOT v2_check_invitation_writable(NEW.project_id,NEW.invitation_id) OR NOT EXISTS(
      SELECT FROM rfq_invitations WHERE id=NEW.invitation_id AND current_scope_correspondence_id IS NOT NULL
    )) THEN RAISE EXCEPTION 'LOCK_CONFLICT: 不能向过时的询价登记新澄清'; END IF;
 RETURN NEW;
END $$;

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
  at_time timestamptz(3) := coalesce(nullif(p_payload->>'occurredAt','')::timestamptz,clock_timestamp());
  idem text := nullif(btrim(p_payload->>'idempotencyKey'),'');
  actor text := nullif(btrim(p_payload->>'actorId'),'');
  is_update boolean;
  docs jsonb := coalesce(p_payload->'documentLinks','[]');
  v_doc jsonb;
  v_clar_id uuid;
  prior correspondence%ROWTYPE;
BEGIN
  SELECT * INTO inv FROM rfq_invitations WHERE id=v_inv_id AND project_id=v_project_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND: invitation not found'; END IF;
  IF NOT (v2_rls_is_trusted_service_caller() OR v2_rls_can_write_price(v_project_id)) THEN
    RAISE EXCEPTION 'FORBIDDEN: 需要看价和写入权限'; END IF;
  SELECT * INTO prior FROM correspondence WHERE invitation_id=v_inv_id AND idempotency_key=idem;
  IF FOUND THEN
    IF prior.payload_hash IS DISTINCT FROM p_payload->>'payloadHash'
       OR (prior.target_proposal_id IS NOT NULL AND NOT EXISTS(SELECT FROM command_receipts
         WHERE project_id=v_project_id AND command_type='supplier_update' AND idempotency_key=prior.id::text
           AND response_json->>'actorId'=actor AND (v2_rls_is_trusted_service_caller() OR actor=v2_rls_uid())))
    THEN RAISE EXCEPTION 'IDEMPOTENCY_CONFLICT'; END IF;
    RETURN jsonb_build_object('ok',true,'correspondenceId',prior.id,'replayed',true);
  END IF;
  IF parent_id IS NOT NULL THEN
    SELECT * INTO parent FROM correspondence WHERE id=parent_id AND invitation_id=v_inv_id
      AND direction='inbound' AND delivery_status='received' AND supplement_to IS NULL;
    IF NOT FOUND OR v_event_type IS DISTINCT FROM 'inbound_files' OR jsonb_array_length(docs)=0 OR parent_id=v_corr_id
       OR at_time<coalesce(parent.occurred_at,parent._created_at) THEN
      RAISE EXCEPTION 'LOCK_CONFLICT: 请选择有效主来件并核对补件时间与文件'; END IF;
  END IF;
  is_update:=v_event_type='supplier_update' OR coalesce(parent.event_type='supplier_update',false);
  IF is_update THEN
    IF parent_id IS NOT NULL THEN
      IF (sid IS NOT NULL AND sid<>parent.target_proposal_id) OR (basis IS NOT NULL AND basis<>parent.based_on_scope_id)
        OR EXISTS (SELECT FROM proposal_versions WHERE primary_correspondence_id=parent_id) THEN
        RAISE EXCEPTION 'LOCK_CONFLICT: 主动更新已发布或方案与范围不符'; END IF;
      sid:=parent.target_proposal_id; basis:=parent.based_on_scope_id;
    END IF;
    IF actor IS NULL OR (NOT v2_rls_is_trusted_service_caller() AND actor IS DISTINCT FROM v2_rls_uid())
       OR NOT EXISTS(SELECT FROM project_members WHERE project_id=v_project_id AND user_id=actor
         AND role IN ('owner','editor') AND can_view_price)
      THEN RAISE EXCEPTION 'FORBIDDEN: 登记身份不符'; END IF;
    IF v_direction IS DISTINCT FROM 'inbound' OR v_delivery_status IS DISTINCT FROM 'received'
       OR p_payload->>'requestId' IS NOT NULL OR jsonb_array_length(coalesce(p_payload->'answeredClarificationIds','[]'))<>0
       OR sid IS NULL OR basis IS NULL OR inv.current_scope_correspondence_id IS DISTINCT FROM basis
       OR inv.lock_version IS DISTINCT FROM (p_payload->>'expectedLockVersion')::integer
       OR idem IS NULL OR nullif(btrim(p_payload->>'payloadHash'),'') IS NULL
       OR coalesce(p_payload->>'summary','') !~ '[^[:space:]]' OR jsonb_array_length(docs)=0
       OR NOT EXISTS (SELECT FROM correspondence WHERE invitation_id=v_inv_id AND id=basis
          AND direction='outbound' AND delivery_status='notified' AND event_type IN ('initial_rfq','scope_change')
          AND coalesce(occurred_at,_created_at)<=at_time) THEN
      RAISE EXCEPTION 'LOCK_CONFLICT: 主动更新须有当前方案、范围、锁、摘要和原件，不能关联我方要求'; END IF;
    PERFORM 1 FROM supplier_proposals WHERE id=sid AND invitation_id=v_inv_id AND latest_version_id IS NOT NULL FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'LOCK_CONFLICT: 本方案尚无首报或不属于本轮'; END IF;
  ELSIF sid IS NOT NULL OR basis IS NOT NULL OR v_event_type IS NULL
     OR (v_direction='inbound') IS DISTINCT FROM (v_event_type IN ('inbound_files','clarification_in'))
     OR v_event_type NOT IN ('inbound_files','clarification_in','follow_up','clarification_out')
     OR (v_direction='inbound') IS DISTINCT FROM (v_delivery_status='received') THEN
    RAISE EXCEPTION 'LOCK_CONFLICT: 请核对往来方向和类型';
  END IF;
  IF NOT v2_check_invitation_writable(v_project_id,v_inv_id,sid) THEN
    RAISE EXCEPTION 'LOCK_CONFLICT: 当前轮次或方案不可写'; END IF;
  IF v_direction='inbound' AND NOT is_update THEN
    SELECT * INTO req FROM correspondence WHERE id=(p_payload->>'requestId')::uuid AND invitation_id=v_inv_id
      AND direction='outbound' AND delivery_status='notified'
      AND (event_type IN ('initial_rfq','scope_change','clarification_out') OR (event_type='follow_up' AND channel='phone'));
    IF NOT FOUND OR NOT EXISTS (SELECT 1 FROM correspondence c WHERE c.invitation_id=v_inv_id
      AND c.direction='outbound' AND c.delivery_status='notified' AND c.event_type IN ('initial_rfq','scope_change')
      AND coalesce(c.occurred_at,c._created_at)<=coalesce(req.occurred_at,req._created_at)) THEN
      RAISE EXCEPTION 'LOCK_CONFLICT: 请先登记本轮已发询价和对应的我方要求';
    END IF;
    IF coalesce(req.occurred_at,req._created_at)>at_time THEN
      RAISE EXCEPTION 'LOCK_CONFLICT: 回复时间早于我方要求';
    END IF;
    IF parent_id IS NOT NULL THEN
      IF parent.request_id IS DISTINCT FROM req.id AND NOT EXISTS (
        SELECT FROM proposal_versions WHERE primary_correspondence_id=parent.id AND request_id= req.id
      ) THEN RAISE EXCEPTION 'LOCK_CONFLICT: 补件与我方要求不符'; END IF;
    ELSIF req.event_type<>'clarification_out' AND (
      EXISTS (SELECT FROM correspondence c WHERE c.request_id=req.id AND c.direction='inbound'
        AND c.delivery_status='received' AND (c.event_type<>'clarification_in' OR v_event_type<>'inbound_files'))
      OR EXISTS (SELECT FROM proposal_versions v WHERE v.invitation_id=v_inv_id AND v.request_id=req.id)
    ) THEN RAISE EXCEPTION 'LOCK_CONFLICT: 此要求已有回复，补件请选择原回复'; END IF;
    IF EXISTS (SELECT 1 FROM jsonb_array_elements_text(coalesce(p_payload->'answeredClarificationIds','[]')) x
      WHERE NOT EXISTS (SELECT 1 FROM clarification_refs r JOIN clarifications q ON q.id=r.clarification_id
        WHERE r.clarification_id=x::uuid AND r.correspondence_id=req.id AND r.ref_role='outbound_correspondence'
          AND q.status IN ('sent','replied_pending_verify') AND q.scope_kind='supplier')) THEN
      RAISE EXCEPTION 'LOCK_CONFLICT: 澄清答复与我方要求不符';
    END IF;
  END IF;

  INSERT INTO correspondence (
    id, project_id, invitation_id, direction, event_type, delivery_status,
    target_proposal_id,based_on_scope_id,request_id,supplement_to,idempotency_key,payload_hash,occurred_at, channel, actor_name, summary, detail_note
  ) VALUES (
    v_corr_id, v_project_id, v_inv_id, v_direction, v_event_type, v_delivery_status,
    sid,basis,req.id,parent_id,idem,p_payload->>'payloadHash',
    at_time,
    COALESCE(NULLIF(p_payload->>'channel', ''), 'wechat'),
    NULLIF(p_payload->>'actorName', ''),
    p_payload->>'summary',
    NULLIF(p_payload->>'detailNote', '')
  );

  IF p_payload ? 'documentLinks' AND jsonb_typeof(p_payload->'documentLinks') = 'array' THEN
    FOR v_doc IN SELECT * FROM jsonb_array_elements(p_payload->'documentLinks') LOOP
      PERFORM 1 FROM documents d WHERE d.project_id=v_project_id AND d.id=(v_doc->>'documentId')::uuid
        AND d.doc_scope='project' AND (d.supplier_id IS NULL OR d.supplier_id=inv.supplier_id)
        AND (NOT is_update OR (d.contains_price AND d.content_sha256 ~ '^[a-f0-9]{64}$'
          AND d.file_size>0 AND nullif(btrim(d.storage_path),'') IS NOT NULL)) FOR SHARE;
      IF NOT FOUND OR EXISTS (SELECT FROM document_links WHERE correspondence_id=v_corr_id
         AND document_id=(v_doc->>'documentId')::uuid) THEN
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

  IF is_update THEN
    UPDATE rfq_invitations SET lock_version=lock_version+1 WHERE id=v_inv_id;
    INSERT INTO command_receipts(project_id,command_type,idempotency_key,payload_hash,response_json)
      VALUES(v_project_id,'supplier_update',v_corr_id::text,p_payload->>'payloadHash',
        jsonb_build_object('correspondenceId',v_corr_id,'actorId',actor,'registrationKey',idem));
  END IF;
  RETURN jsonb_build_object('ok', true, 'correspondenceId', v_corr_id);
END;
$$;

CREATE OR REPLACE FUNCTION v2_cmd_undo_supplier_update(p jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER AS $$
DECLARE
 pid uuid:=(p->>'projectId')::uuid;
 iid uuid:=(p->>'invitationId')::uuid;
 cid uuid:=(p->>'targetCorrespondenceId')::uuid;
 actor text:=nullif(btrim(p->>'actorId'),'');
 reason text:=nullif(btrim(p->>'undoReason'),'');
 idem text:=nullif(btrim(p->>'idempotencyKey'),'');
 inv rfq_invitations%ROWTYPE;
 src correspondence%ROWTYPE;
 prior command_receipts%ROWTYPE;
 batch uuid[]; docs uuid[]; result jsonb;
BEGIN
 IF actor IS NULL OR NOT (v2_rls_is_trusted_service_caller() OR
    (v2_rls_can_write_price(pid) AND actor=v2_rls_uid()))
    OR NOT EXISTS(SELECT FROM project_members WHERE project_id=pid AND user_id=actor
      AND role IN ('owner','editor') AND can_view_price) THEN
    RAISE EXCEPTION 'FORBIDDEN: 需要真实登记身份和看价写入权限'; END IF;
 IF coalesce(reason,'') !~ '[^[:space:]]' OR idem IS NULL OR nullif(btrim(p->>'payloadHash'),'') IS NULL
   THEN RAISE EXCEPTION 'INVALID_REASON: 请提供撤销原因和幂等键'; END IF;
 SELECT * INTO inv FROM rfq_invitations WHERE project_id=pid AND id=iid FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND: 找不到询价'; END IF;
 SELECT * INTO prior FROM command_receipts WHERE project_id=pid AND command_type='undo_supplier_update' AND idempotency_key=idem;
 IF FOUND THEN
   IF prior.payload_hash IS DISTINCT FROM p->>'payloadHash' OR prior.response_json->>'actorId' IS DISTINCT FROM actor
      OR prior.response_json->>'correspondenceId' IS DISTINCT FROM cid::text
     THEN RAISE EXCEPTION 'IDEMPOTENCY_CONFLICT'; END IF;
   RETURN (prior.response_json-'batch'-'reason')||'{"replayed":true}'::jsonb;
 END IF;
 SELECT * INTO src FROM correspondence WHERE id=cid AND invitation_id=iid AND event_type='supplier_update'
    AND delivery_status='received' AND supplement_to IS NULL;
 IF NOT FOUND OR inv.lock_version IS DISTINCT FROM (p->>'expectedLockVersion')::int
    OR NOT v2_check_invitation_writable(pid,iid,src.target_proposal_id)
   THEN RAISE EXCEPTION 'LOCK_CONFLICT: 来件已失效、已锁定或询价已变化'; END IF;
 IF NOT EXISTS (SELECT FROM command_receipts r WHERE r.project_id=pid AND r.command_type='supplier_update'
   AND r.idempotency_key=cid::text AND r.payload_hash=src.payload_hash
   AND (r.response_json->>'actorId'=actor OR EXISTS (SELECT FROM project_members WHERE project_id=pid AND user_id=actor AND role='owner')))
   THEN RAISE EXCEPTION 'FORBIDDEN: 仅原登记人或项目负责人可撤销'; END IF;
 PERFORM 1 FROM supplier_proposals WHERE invitation_id=iid ORDER BY id FOR UPDATE;
 SELECT array_agg(id) INTO batch FROM (
   SELECT id FROM correspondence WHERE invitation_id=iid AND (id=cid OR supplement_to=cid)
     AND delivery_status='received' AND target_proposal_id=src.target_proposal_id ORDER BY id FOR UPDATE
 ) locked;
 SELECT coalesce(array_agg(document_id),'{}') INTO docs FROM document_links WHERE correspondence_id=ANY(batch);
 IF NOT coalesce(cid=ANY(batch),false)
   OR EXISTS(SELECT FROM proposal_versions WHERE based_on_scope_correspondence_id=ANY(batch))
   OR EXISTS(SELECT FROM correspondence WHERE (request_id=ANY(batch) OR supplement_to=ANY(batch))
              AND delivery_status<>'cancelled' AND NOT id=ANY(batch))
   OR EXISTS(SELECT FROM proposal_versions WHERE primary_correspondence_id=ANY(batch) OR request_id=ANY(batch))
   OR EXISTS(SELECT FROM clarification_refs WHERE correspondence_id=ANY(batch))
   OR EXISTS(SELECT FROM document_links WHERE document_id=ANY(docs)
               AND (proposal_version_id IS NOT NULL OR clarification_id IS NOT NULL))
   OR EXISTS(SELECT FROM quote_lines WHERE project_id=pid AND source_document_id=ANY(docs))
   OR EXISTS(SELECT FROM clarifications WHERE project_id=pid AND source_document_id=ANY(docs))
   OR EXISTS(SELECT FROM unnest(batch||docs) ref(id) WHERE
       EXISTS(SELECT FROM supplier_proposals s WHERE s.project_id=pid AND strpos(lower(s.draft_payload_json::text),ref.id::text)>0)
       OR EXISTS(SELECT FROM agreement_reviews a WHERE a.project_id=pid AND strpos(lower(a.sheet::text),ref.id::text)>0)
       OR EXISTS(SELECT FROM clarifications q WHERE q.project_id=pid AND strpos(lower(q.review_context::text),ref.id::text)>0))
 THEN RAISE EXCEPTION 'LOCK_CONFLICT: 来件或附件已被引用，请保留依据'; END IF;
 result:=jsonb_build_object('ok',true,'correspondenceId',cid,'actorId',actor,'affected',cardinality(batch),'replayed',false);
 INSERT INTO command_receipts(project_id,command_type,idempotency_key,payload_hash,response_json)
   VALUES(pid,'undo_supplier_update',idem,p->>'payloadHash',result||jsonb_build_object('batch',batch,'reason',reason));
 UPDATE correspondence SET delivery_status='cancelled',cancelled_at=current_timestamp,cancelled_by=actor,cancel_reason=reason
   WHERE id=ANY(batch);
 IF EXISTS(SELECT FROM correspondence WHERE id=ANY(batch) AND delivery_status<>'cancelled')
   THEN RAISE EXCEPTION 'LOCK_CONFLICT: 来件状态变化，撤销未完成'; END IF;
 UPDATE rfq_invitations SET lock_version=lock_version+1 WHERE id=iid;
 RETURN result;
END $$;

-- Disallow relabelling a protected receipt as a public note, and reopening or
-- cancelling individual files outside the atomic batch.
CREATE OR REPLACE FUNCTION v2_guard_supplier_update() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER AS $$
BEGIN
 IF OLD.target_proposal_id IS NULL AND NEW.target_proposal_id IS NULL THEN RETURN NEW; END IF;
 IF OLD.delivery_status<>'received' OR NEW.delivery_status<>'cancelled'
    OR (to_jsonb(NEW)-ARRAY['delivery_status','cancelled_at','cancelled_by','cancel_reason','_updated_at','_updated_by'])
       IS DISTINCT FROM (to_jsonb(OLD)-ARRAY['delivery_status','cancelled_at','cancelled_by','cancel_reason','_updated_at','_updated_by'])
    OR NOT EXISTS(SELECT FROM command_receipts r WHERE r.project_id=OLD.project_id AND r.command_type='undo_supplier_update'
       AND r.response_json->>'actorId'=NEW.cancelled_by AND r.response_json->>'reason'=NEW.cancel_reason
       AND r.response_json->'batch' ? OLD.id::text)
 THEN RAISE EXCEPTION 'LOCK_CONFLICT: 仅允许整批逻辑撤销主动更新'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER guard_supplier_update BEFORE UPDATE ON correspondence
 FOR EACH ROW EXECUTE FUNCTION v2_guard_supplier_update();

-- Trigger is also the last guard for direct SQL callers. The request identifies a
-- conversation, not a predecessor. A later reply can answer a still-open older request.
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
 SELECT * INTO STRICT inv FROM rfq_invitations WHERE id=NEW.invitation_id AND project_id=NEW.project_id FOR UPDATE;
 PERFORM 1 FROM supplier_proposals WHERE id=NEW.proposal_id AND invitation_id=inv.id FOR UPDATE;
 IF NOT FOUND OR NOT v2_check_invitation_writable(NEW.project_id,inv.id,NEW.proposal_id) THEN
   RAISE EXCEPTION 'LOCK_CONFLICT: 当前轮次或方案不可写'; END IF;
 IF (NEW.supplier_version_no>1 OR NEW.entry_revision>1) AND
   coalesce(NEW.record_change_note,'') !~ '[^[:space:]]' THEN
   RAISE EXCEPTION 'LOCK_CONFLICT: 新版及内部更正须填写变更说明 recordChangeNote'; END IF;

 IF NEW.entry_revision>1 THEN
   SELECT * INTO STRICT prev FROM proposal_versions WHERE proposal_id=NEW.proposal_id
     AND supplier_version_no=NEW.supplier_version_no AND entry_revision=1;
   NEW.request_id:=prev.request_id;
   NEW.primary_correspondence_id:=prev.primary_correspondence_id;
   NEW.based_on_scope_correspondence_id:=prev.based_on_scope_correspondence_id;
   NEW.trigger_type:=prev.trigger_type;
   NEW.previous_version_id:=prev.previous_version_id;
   NEW.record_change_reason:='entry_correction';
   RETURN NEW;
 END IF;

 SELECT * INTO prev FROM proposal_versions WHERE proposal_id=NEW.proposal_id
   ORDER BY supplier_version_no DESC,entry_revision DESC LIMIT 1;
 IF NEW.supplier_version_no<>coalesce(prev.supplier_version_no,0)+1 OR NEW.record_change_reason='entry_correction'
    OR NOT EXISTS(SELECT FROM supplier_proposals WHERE id=NEW.proposal_id AND latest_version_id IS NOT DISTINCT FROM prev.id)
   THEN RAISE EXCEPTION 'LOCK_CONFLICT: 对外版本序号或来源不符'; END IF;
 NEW.previous_version_id:=prev.id;
 SELECT * INTO basis FROM correspondence WHERE id=NEW.based_on_scope_correspondence_id
   AND invitation_id=inv.id AND direction='outbound' AND delivery_status='notified'
   AND event_type IN ('initial_rfq','scope_change');
 IF NOT FOUND OR basis.id IS DISTINCT FROM inv.current_scope_correspondence_id THEN
   RAISE EXCEPTION 'LOCK_CONFLICT: 请核对已发询价范围'; END IF;
 IF NEW.primary_correspondence_id IS NOT NULL THEN
   SELECT * INTO receipt FROM correspondence WHERE id=NEW.primary_correspondence_id AND invitation_id=inv.id
     AND direction='inbound' AND delivery_status='received' AND supplement_to IS NULL FOR UPDATE;
   IF NOT FOUND OR EXISTS (SELECT FROM proposal_versions WHERE proposal_id=NEW.proposal_id
        AND primary_correspondence_id=receipt.id AND entry_revision=1) THEN
     RAISE EXCEPTION 'LOCK_CONFLICT: 主来件已失效或已使用，请核对新的我方要求或厂家来件'; END IF;
 ELSIF prev.id IS NOT NULL OR NEW.request_id IS NOT NULL AND NEW.request_id<>basis.id THEN
   RAISE EXCEPTION 'LOCK_CONFLICT: 厂家重报须关联新的我方要求及回复或主动更新';
 END IF;
 received_at:=coalesce(receipt.occurred_at,receipt._created_at,clock_timestamp());
 IF receipt.event_type='supplier_update' THEN
   IF prev.id IS NULL OR NEW.request_id IS NOT NULL OR receipt.request_id IS NOT NULL
      OR NOT EXISTS (SELECT FROM command_receipts r WHERE r.project_id=NEW.project_id AND r.command_type='supplier_update'
        AND r.idempotency_key=receipt.id::text AND r.payload_hash=receipt.payload_hash)
      OR receipt.target_proposal_id IS DISTINCT FROM NEW.proposal_id OR receipt.based_on_scope_id IS DISTINCT FROM basis.id
      OR NEW.trigger_type<>'supplier_voluntary_revision' OR received_at<coalesce(basis.occurred_at,basis._created_at)
     THEN RAISE EXCEPTION 'LOCK_CONFLICT: 主动更新的前版、方案、范围或来源不符'; END IF;
 ELSE
   IF NEW.trigger_type='supplier_voluntary_revision' OR (receipt.id IS NOT NULL AND
        (receipt.request_id IS NULL OR receipt.event_type NOT IN ('inbound_files','clarification_in')))
     OR (NEW.request_id IS NOT NULL AND NEW.request_id IS DISTINCT FROM coalesce(receipt.request_id,basis.id))
     THEN RAISE EXCEPTION 'LOCK_CONFLICT: 来件与我方要求不符'; END IF;
   NEW.request_id:=coalesce(receipt.request_id,basis.id);
   SELECT * INTO req FROM correspondence WHERE id=NEW.request_id AND invitation_id=inv.id
     AND direction='outbound' AND delivery_status='notified'
     AND (event_type IN ('initial_rfq','scope_change','clarification_out') OR (event_type='follow_up' AND channel='phone'));
   IF NOT FOUND OR coalesce(req.occurred_at,req._created_at)>received_at
     OR coalesce(basis.occurred_at,basis._created_at)>coalesce(req.occurred_at,req._created_at)
     OR (req.event_type IN ('initial_rfq','scope_change') AND req.id<>basis.id)
     OR (req.event_type<>'clarification_out' AND EXISTS (SELECT FROM proposal_versions v
       WHERE v.proposal_id=NEW.proposal_id AND v.request_id=req.id AND v.entry_revision=1))
     THEN RAISE EXCEPTION 'LOCK_CONFLICT: 请核对新的我方要求、范围或回复时间'; END IF;
   NEW.trigger_type:=CASE WHEN prev.id IS NULL THEN 'initial_quote'
     WHEN req.event_type='scope_change' THEN 'post_append_rebid' ELSE 'clarification_revision' END;
 END IF;
 IF prev.id IS NOT NULL THEN
   SELECT coalesce(c.occurred_at,c._created_at,v._created_at) INTO prior_time
     FROM proposal_versions v LEFT JOIN correspondence c ON c.id=v.primary_correspondence_id
     WHERE v.proposal_id=NEW.proposal_id AND v.supplier_version_no=prev.supplier_version_no AND v.entry_revision=1;
   IF received_at<prior_time THEN RAISE EXCEPTION 'LOCK_CONFLICT: 本次回复早于上一外部版本来件'; END IF;
 END IF;
 RETURN NEW;
END $$;

-- Keep both provenance pointers and the external identity immutable after INSERT.
-- The existing commercial-condition remap updates a different column.
CREATE OR REPLACE FUNCTION v2_guard_version_provenance() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER AS $$
BEGIN
 IF (NEW.proposal_id,NEW.invitation_id,NEW.supplier_version_no,NEW.entry_revision,NEW.previous_version_id,
     NEW.request_id,NEW.primary_correspondence_id,NEW.based_on_scope_correspondence_id,
     NEW.trigger_type,NEW.record_change_reason,NEW.record_change_note)
 IS DISTINCT FROM
    (OLD.proposal_id,OLD.invitation_id,OLD.supplier_version_no,OLD.entry_revision,OLD.previous_version_id,
     OLD.request_id,OLD.primary_correspondence_id,OLD.based_on_scope_correspondence_id,
     OLD.trigger_type,OLD.record_change_reason,OLD.record_change_note)
 THEN RAISE EXCEPTION 'LOCK_CONFLICT: 已发布版本来源不可改写，请登记更正'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER guard_version_provenance BEFORE UPDATE ON proposal_versions
 FOR EACH ROW EXECUTE FUNCTION v2_guard_version_provenance();

-- Provenance is computed from locked database facts, never a client-supplied "fresh" flag.
CREATE OR REPLACE FUNCTION v2_quote_document_origins(sid uuid, root_id uuid, base_id uuid, links jsonb)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY INVOKER AS $$
DECLARE
 inv rfq_invitations%ROWTYPE; d documents%ROWTYPE;
 link jsonb; src uuid; purposes jsonb; result jsonb:='[]'; seen uuid[]:='{}';
BEGIN
 SELECT i.* INTO STRICT inv FROM rfq_invitations i JOIN supplier_proposals s ON s.invitation_id=i.id WHERE s.id=sid;
 FOR link IN SELECT value FROM jsonb_array_elements(links) LOOP
   SELECT * INTO d FROM documents WHERE id=(link->>'documentId')::uuid AND project_id=inv.project_id
     AND doc_scope='project' AND contains_price AND (supplier_id IS NULL OR supplier_id=inv.supplier_id);
   purposes:=coalesce(link->'purposes','["quote"]');
   IF NOT FOUND OR d.id=ANY(seen) OR jsonb_array_length(purposes)=0 THEN
     RAISE EXCEPTION 'LOCK_CONFLICT: 原件重复或与项目、厂家、用途不符'; END IF;
   seen:=array_append(seen,d.id);
   SELECT c.id INTO src FROM correspondence c JOIN document_links dl ON dl.correspondence_id=c.id
     JOIN correspondence main ON main.id=root_id AND main.invitation_id=c.invitation_id
     WHERE dl.document_id=d.id AND c.invitation_id=inv.id AND c.direction='inbound'
       AND c.delivery_status='received' AND main.delivery_status='received' AND main.supplement_to IS NULL
       AND (main.target_proposal_id IS NULL OR main.target_proposal_id=sid)
       AND c.target_proposal_id IS NOT DISTINCT FROM main.target_proposal_id
       AND (c.id=root_id OR c.supplement_to=root_id)
     ORDER BY (c.id=root_id) DESC,c.id LIMIT 1;
   IF src IS NULL AND NOT EXISTS (
     SELECT FROM document_links dl JOIN proposal_versions v ON v.id=dl.proposal_version_id
     WHERE v.id=base_id AND v.proposal_id=sid AND dl.document_id=d.id AND dl.link_purposes_json @> purposes
       AND NOT EXISTS (SELECT FROM command_receipts proof WHERE proof.project_id=v.project_id
         AND proof.command_type='quote_verified' AND proof.idempotency_key=v.id::text
         AND proof.response_json ? 'documentOrigins' AND NOT EXISTS (
           SELECT FROM jsonb_array_elements(proof.response_json->'documentOrigins') origin
           WHERE origin->>'documentId'=d.id::text AND origin->'purposes' @> purposes
             AND origin->>'sha256' IS NOT DISTINCT FROM d.content_sha256))
   ) THEN RAISE EXCEPTION 'LOCK_CONFLICT: 原件须属本次来件、直属补件或同方案直接前版正式挂接'; END IF;
   result:=result||jsonb_build_array(jsonb_build_object('documentId',d.id,'sha256',d.content_sha256,
     'purposes',purposes,'origin',CASE WHEN src IS NULL THEN 'carried' ELSE 'received' END,
     'correspondenceId',src,'fromVersionId',CASE WHEN src IS NULL THEN base_id END));
 END LOOP;
 RETURN result;
END $$;

-- Compare the stored rows as multisets. Sorting a sheet cannot change prices or
-- coverage, and a condition's line references change UUID on every publication.
CREATE OR REPLACE FUNCTION v2_version_dimensions(vid uuid)
RETURNS jsonb LANGUAGE sql STABLE SECURITY INVOKER AS $$
 WITH lines AS (
   SELECT l.*,jsonb_build_array(l.supplier_item_name,l.pricing_role,l.response_type,
     (SELECT jsonb_agg(jsonb_build_array(q.project_item_id,q.coverage_role,q.offered_qty_num,q.offered_unit)
       ORDER BY q.project_item_id,q.coverage_role) FROM quote_line_items q WHERE q.quote_line_id=l.id)) AS identity_key
   FROM quote_lines l WHERE l.proposal_version_id=vid
 ), parts AS (
   SELECT l.id,jsonb_build_array(l.identity_key,l.quantity_num,l.unit,l.unit_price_decimal,l.supplier_line_total_minor,
     l.bundle_breakable,l.fee_binding_mode,l.condition_note,inc.identity_key,req.identity_key) AS price,
     jsonb_build_array(l.identity_key,l.supplier_spec_text,l.tech_note,l.supplier_requirements) AS tech
   FROM lines l LEFT JOIN lines inc ON inc.id=l.included_in_quote_line_id LEFT JOIN lines req ON req.id=l.required_with_quote_line_id
 ), conditions AS (
   SELECT jsonb_build_array(c-'targetLineId'-'requiredLineIds',
     (SELECT price FROM parts WHERE id=(c->>'targetLineId')::uuid),
     (SELECT jsonb_agg(price ORDER BY price) FROM parts WHERE c->'requiredLineIds' ? id::text)) AS term
   FROM proposal_versions v CROSS JOIN LATERAL jsonb_array_elements(v.commercial_conditions_json) c WHERE v.id=vid
 )
 SELECT jsonb_build_object('price',jsonb_build_array(v.currency,v.minor_unit,v.cover_total_minor,v.tax_mode,v.tax_rate,
   v.delivery_terms,v.valid_until,v.commercial_terms_json,(SELECT jsonb_agg(term ORDER BY term) FROM conditions),
   (SELECT jsonb_agg(price ORDER BY price) FROM parts)),
   'tech',(SELECT jsonb_agg(tech ORDER BY tech) FROM parts WHERE tech->1<>'null' OR tech->2<>'null' OR tech->3<>'null'))
 FROM proposal_versions v WHERE v.id=vid
$$;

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
 IF scope_changed AND (NOT ('quote'=ANY(fresh)) OR
   ((had_tech OR 'tech_agreement'=ANY(purposes)) AND NOT ('tech_agreement'=ANY(fresh)))) THEN
   RAISE EXCEPTION 'LOCK_CONFLICT: 修正范围后须补新报价及对应技术协议，请先暂存';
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

CREATE OR REPLACE FUNCTION v2_cmd_publish_proposal_version(p_payload jsonb)
RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER
AS $$
DECLARE
  v_project_id uuid := (p_payload->>'projectId')::uuid;
  v_proposal_id uuid := (p_payload->>'proposalId')::uuid;
  v_expected_lock int := NULLIF(p_payload->>'expectedLockVersion', '')::int;
  v_mode varchar(32) := COALESCE(NULLIF(p_payload->>'publishMode', ''), 'new_supplier_version');
  v_base_ver_id uuid := NULLIF(p_payload->>'baseVersionId', '')::uuid;
  v_target_sup_ver int := NULLIF(p_payload->>'targetSupplierVersionNo', '')::int;
  v_idem_key varchar(128) := NULLIF(p_payload->>'idempotencyKey', '');
  v_payload_hash varchar(64) := COALESCE(NULLIF(p_payload->>'payloadHash', ''), '');
  v_receipt record;
  v_prop record;
  v_existing record;
  v_base_ver record;
  v_max_sup_ver int;
  v_sup_ver_no int;
  v_entry_rev int;
  v_ver_id uuid;
  v_based_scope_id uuid := NULLIF(p_payload->>'basedOnScopeCorrespondenceId', '')::uuid;
  v_primary_corr_id uuid := NULLIF(p_payload->>'primaryCorrespondenceId', '')::uuid;
  v_scope_check record;
  v_line jsonb;
  v_old_line_id text;
  v_line_id uuid;
  v_mapped_parent_id uuid;
  v_mapped_req_with_id uuid;
  v_id_map jsonb := '{}'::jsonb;
  v_carrier_ids uuid[] := ARRAY[]::uuid[];
  v_all_line_ids uuid[] := ARRAY[]::uuid[];
  v_cov jsonb;
  v_doc jsonb;
  v_cond jsonb;
  v_remapped_conditions jsonb := '[]'::jsonb;
  v_new_target_id text;
  v_new_req_ids jsonb;
  v_req_raw text;
  v_req_line_id uuid;
  v_clar_id uuid;
  v_line_count int;
  v_resp jsonb;
BEGIN
  PERFORM 1 FROM rfq_invitations i JOIN supplier_proposals sp ON sp.invitation_id=i.id
    WHERE sp.id=v_proposal_id AND i.project_id=v_project_id FOR UPDATE OF i;
  IF NOT (v2_rls_is_trusted_service_caller() OR v2_rls_can_write_price(v_project_id)) THEN
    RAISE EXCEPTION 'FORBIDDEN: 需要看价和写入权限'; END IF;
  SELECT * INTO v_prop
  FROM supplier_proposals
  WHERE id = v_proposal_id AND project_id = v_project_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_FOUND: supplier proposal not found';
  END IF;

  IF v_idem_key IS NOT NULL THEN
    SELECT payload_hash, response_json INTO v_receipt
    FROM command_receipts
    WHERE project_id = v_project_id AND command_type = 'publish_proposal_version' AND idempotency_key = v_idem_key;
    IF FOUND THEN
      IF v_receipt.payload_hash IS DISTINCT FROM v_payload_hash OR NOT EXISTS (
        SELECT FROM proposal_versions WHERE id=(v_receipt.response_json->>'versionId')::uuid AND proposal_id=v_proposal_id
      ) THEN
        RAISE EXCEPTION 'IDEMPOTENCY_CONFLICT: same idempotencyKey with different payload';
      END IF;
      RETURN v_receipt.response_json || jsonb_build_object('replayed', true);
    END IF;

    SELECT id, supplier_version_no, entry_revision, payload_hash INTO v_existing
    FROM proposal_versions
    WHERE proposal_id = v_proposal_id AND idempotency_key = v_idem_key;
    IF FOUND THEN
      IF v_existing.payload_hash IS DISTINCT FROM nullif(v_payload_hash,'') THEN
        RAISE EXCEPTION 'IDEMPOTENCY_CONFLICT: same idempotencyKey with different payload';
      END IF;
      SELECT COUNT(*) INTO v_line_count FROM quote_lines WHERE proposal_version_id = v_existing.id;
      RETURN jsonb_build_object(
        'ok', true, 'replayed', true, 'versionId', v_existing.id,
        'supplierVersionNo', v_existing.supplier_version_no,
        'entryRevision', v_existing.entry_revision,
        'lineCount', v_line_count
      );
    END IF;
  END IF;

  IF NOT v2_check_invitation_writable(v_project_id,v_prop.invitation_id,v_proposal_id)
     OR (p_payload ? 'expectedPreviousVersionId' AND v_prop.latest_version_id IS DISTINCT FROM (p_payload->>'expectedPreviousVersionId')::uuid)
     OR (p_payload ? 'expectedInvitationLockVersion' AND NOT EXISTS (SELECT FROM rfq_invitations
        WHERE id=v_prop.invitation_id AND lock_version=(p_payload->>'expectedInvitationLockVersion')::int))
    THEN RAISE EXCEPTION 'LOCK_CONFLICT: 当前轮次、方案或前版已变化'; END IF;
  IF v_mode NOT IN ('new_supplier_version','internal_revision') THEN RAISE EXCEPTION 'INVALID_ACTION: 发布类型错误'; END IF;
  IF v_expected_lock IS DISTINCT FROM v_prop.lock_version THEN
    RAISE EXCEPTION 'LOCK_CONFLICT: supplier proposal lock_version mismatch';
  END IF;

  UPDATE supplier_proposals
  SET lock_version = lock_version + 1
  WHERE id = v_proposal_id AND project_id = v_project_id;

  IF v_based_scope_id IS NOT NULL THEN
    SELECT id, delivery_status, event_type INTO v_scope_check
    FROM correspondence
    WHERE id = v_based_scope_id AND invitation_id = v_prop.invitation_id;
    IF NOT FOUND OR v_scope_check.delivery_status <> 'notified'
       OR v_scope_check.event_type NOT IN ('initial_rfq', 'scope_change') THEN
      RAISE EXCEPTION 'INVALID_SCOPE_BASIS: basedOnScopeCorrespondenceId must reference a notified scope of this invitation';
    END IF;
  END IF;

  SELECT COALESCE(MAX(supplier_version_no), 0) INTO v_max_sup_ver
  FROM proposal_versions
  WHERE proposal_id = v_proposal_id;

  IF v_mode = 'internal_revision' THEN
    IF v_base_ver_id IS NOT NULL THEN
      SELECT supplier_version_no INTO v_base_ver
      FROM proposal_versions
      WHERE id = v_base_ver_id AND proposal_id = v_proposal_id AND project_id = v_project_id;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'NO_BASE_VERSION: baseVersionId does not belong to this proposal';
      END IF;
      v_sup_ver_no := v_base_ver.supplier_version_no;
    ELSIF v_target_sup_ver IS NOT NULL THEN
      PERFORM 1 FROM proposal_versions
      WHERE proposal_id = v_proposal_id AND supplier_version_no = v_target_sup_ver;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'NO_BASE_VERSION: targetSupplierVersionNo v% does not exist', v_target_sup_ver;
      END IF;
      v_sup_ver_no := v_target_sup_ver;
    ELSE
      IF v_max_sup_ver = 0 THEN
        RAISE EXCEPTION 'NO_BASE_VERSION: cannot create internal revision without an existing supplier version';
      END IF;
      v_sup_ver_no := v_max_sup_ver;
    END IF;

    SELECT COALESCE(MAX(entry_revision), 0) + 1 INTO v_entry_rev
    FROM proposal_versions
    WHERE proposal_id = v_proposal_id AND supplier_version_no = v_sup_ver_no;
  ELSE
    v_sup_ver_no := v_max_sup_ver + 1;
    v_entry_rev := 1;
  END IF;

  IF v_mode='internal_revision' AND v_base_ver_id IS NOT NULL AND v_base_ver_id IS DISTINCT FROM (
    SELECT id FROM proposal_versions WHERE proposal_id=v_proposal_id AND supplier_version_no=v_sup_ver_no
    ORDER BY entry_revision DESC LIMIT 1
  ) THEN RAISE EXCEPTION 'LOCK_CONFLICT: 此版本已有更新的录入修订'; END IF;
  IF (v_sup_ver_no>1 OR v_mode='internal_revision') AND coalesce(p_payload->>'recordChangeNote','') !~ '[^[:space:]]'
    THEN RAISE EXCEPTION 'LOCK_CONFLICT: 新版及内部更正须填写变更说明 recordChangeNote'; END IF;
  IF EXISTS (SELECT FROM jsonb_array_elements_text(p_payload->'answeredClarificationIds') a(id)
      WHERE v_mode='internal_revision' OR NOT EXISTS (
        SELECT FROM clarification_refs f JOIN clarifications q ON q.id=f.clarification_id
        JOIN correspondence c ON c.request_id=f.correspondence_id AND c.id=v_primary_corr_id
        WHERE f.clarification_id=a.id::uuid AND f.invitation_id=v_prop.invitation_id AND f.ref_role='outbound_correspondence'
         AND q.scope_kind='supplier' AND q.status IN ('sent','replied_pending_verify')
         AND (q.review_context->>'proposalId' IS NULL OR q.review_context->>'proposalId'=v_proposal_id::text)
      )) THEN RAISE EXCEPTION 'LOCK_CONFLICT: 问题与本次回复或方案不符'; END IF;
  v_ver_id := gen_random_uuid();
  INSERT INTO proposal_versions (
    id, project_id, invitation_id, proposal_id,
    supplier_version_no, entry_revision, record_change_reason, record_change_note,
    supplier_doc_no, trigger_type, based_on_scope_correspondence_id, primary_correspondence_id, request_id,
    quote_date, valid_until, delivery_terms, currency, minor_unit,
    cover_total_minor, tax_mode, tax_rate,
    commercial_terms_json, commercial_conditions_json, notes,
    idempotency_key, payload_hash
  ) VALUES (
    v_ver_id, v_project_id, v_prop.invitation_id, v_proposal_id,
    v_sup_ver_no, v_entry_rev,
    COALESCE(NULLIF(p_payload->>'recordChangeReason', ''), CASE WHEN v_mode = 'internal_revision' THEN 'entry_correction' ELSE 'initial_entry' END),
    NULLIF(p_payload->>'recordChangeNote', ''),
    NULLIF(p_payload->>'supplierDocNo', ''),
    COALESCE(NULLIF(p_payload->>'triggerType', ''), 'initial_quote'),
    v_based_scope_id, v_primary_corr_id, (p_payload->>'requestId')::uuid,
    NULLIF(p_payload->>'quoteDate', ''),
    NULLIF(p_payload->>'validUntil', ''),
    NULLIF(p_payload->>'deliveryTerms', ''),
    COALESCE(NULLIF(p_payload->>'currency', ''), 'CNY'),
    COALESCE((p_payload->>'minorUnit')::smallint, 2),
    NULLIF(p_payload->>'coverTotalMinor', '')::bigint,
    COALESCE(NULLIF(p_payload->>'taxMode', ''), 'unknown'),
    NULLIF(p_payload->>'taxRate', '')::numeric,
    COALESCE(p_payload->'commercialTerms', '{}'::jsonb),
    '[]'::jsonb,
    NULLIF(p_payload->>'notes', ''),
    v_idem_key, NULLIF(v_payload_hash, '')
  );

  -- Pass 1: Insert non-included lines with fresh UUIDs
  IF p_payload ? 'lines' AND jsonb_typeof(p_payload->'lines') = 'array' THEN
    FOR v_line IN SELECT * FROM jsonb_array_elements(p_payload->'lines')
      WHERE (value->>'pricingRole') <> 'included_in_line'
    LOOP
      v_line_id := gen_random_uuid();
      v_old_line_id := NULLIF(v_line->>'id', '');
      IF v_old_line_id IS NOT NULL THEN
        v_id_map := v_id_map || jsonb_build_object(v_old_line_id, v_line_id::text);
      END IF;
      v_all_line_ids := array_append(v_all_line_ids, v_line_id);
      IF (v_line->>'pricingRole') IN ('single_item', 'bundle_total', 'separate_fee', 'discount', 'free_of_charge') THEN
        v_carrier_ids := array_append(v_carrier_ids, v_line_id);
      END IF;

      INSERT INTO quote_lines (
        id, project_id, proposal_version_id, line_no, response_type, pricing_role,
        bundle_breakable, included_in_quote_line_id, supplier_item_name, supplier_spec_text,
        quantity_raw, quantity_num, unit, unit_price_decimal,
        supplier_line_total_minor, computed_line_total_minor,
        source_document_id, source_page_ref, tech_note, deviation_note, condition_note,
        deviation_level, fee_binding_mode, required_with_quote_line_id
      ) VALUES (
        v_line_id, v_project_id, v_ver_id,
        (v_line->>'lineNo')::int,
        v_line->>'responseType',
        v_line->>'pricingRole',
        COALESCE(NULLIF(v_line->>'bundleBreakable', ''), 'unknown'),
        NULL,
        v_line->>'supplierItemName',
        NULLIF(v_line->>'supplierSpecText', ''),
        CASE WHEN v_line ? 'quantityRaw' THEN v_line->>'quantityRaw' ELSE NULL END,
        NULLIF(v_line->>'quantityNum', '')::numeric,
        NULLIF(v_line->>'unit', ''),
        NULLIF(v_line->>'unitPriceDecimal', '')::numeric,
        NULLIF(v_line->>'supplierLineTotalMinor', '')::bigint,
        NULLIF(v_line->>'computedLineTotalMinor', '')::bigint,
        NULLIF(v_line->>'sourceDocumentId', '')::uuid,
        NULLIF(v_line->>'sourcePageRef', ''),
        NULLIF(v_line->>'techNote', ''),
        NULLIF(v_line->>'deviationNote', ''),
        NULLIF(v_line->>'conditionNote', ''),
        COALESCE(NULLIF(v_line->>'deviationLevel', ''), 'normal'),
        COALESCE(NULLIF(v_line->>'feeBindingMode', ''), 'independent'),
        NULL
      );

      IF v_line ? 'itemLinks' AND jsonb_typeof(v_line->'itemLinks') = 'array' THEN
        FOR v_cov IN SELECT * FROM jsonb_array_elements(v_line->'itemLinks') LOOP
          INSERT INTO quote_line_items (
            project_id, proposal_version_id, quote_line_id, project_item_id,
            coverage_role, offered_qty_raw, offered_qty_num, offered_unit
          ) VALUES (
            v_project_id, v_ver_id, v_line_id, (v_cov->>'projectItemId')::uuid,
            COALESCE(NULLIF(v_cov->>'coverageRole', ''), 'supply_primary'),
            CASE WHEN v_cov ? 'offeredQtyRaw' THEN v_cov->>'offeredQtyRaw' ELSE NULL END,
            NULLIF(v_cov->>'offeredQtyNum', '')::numeric,
            NULLIF(v_cov->>'offeredUnit', '')
          );
        END LOOP;
      END IF;
    END LOOP;

    -- Pass 1B: Remap & link required_with_quote_line_id for mandatory/optional dependent fees
    FOR v_line IN SELECT * FROM jsonb_array_elements(p_payload->'lines')
      WHERE NULLIF(value->>'requiredWithQuoteLineId', '') IS NOT NULL
        AND (value->>'pricingRole') <> 'included_in_line'
    LOOP
      v_line_id := NULLIF(v_id_map->>(v_line->>'id'), '')::uuid;
      v_mapped_req_with_id := COALESCE(
        NULLIF(v_id_map->>(v_line->>'requiredWithQuoteLineId'), '')::uuid,
        NULLIF(v_line->>'requiredWithQuoteLineId', '')::uuid
      );
      IF v_line_id IS NOT NULL AND v_mapped_req_with_id IS NOT NULL
         AND v_mapped_req_with_id = ANY(v_all_line_ids)
         AND v_mapped_req_with_id <> v_line_id THEN
        UPDATE quote_lines
        SET required_with_quote_line_id = v_mapped_req_with_id
        WHERE id = v_line_id AND proposal_version_id = v_ver_id;
      END IF;
    END LOOP;

    -- Pass 2: Insert included_in_line strictly targeting Pass-1 direct carrier lines
    FOR v_line IN SELECT * FROM jsonb_array_elements(p_payload->'lines')
      WHERE (value->>'pricingRole') = 'included_in_line'
    LOOP
      v_line_id := gen_random_uuid();
      v_old_line_id := NULLIF(v_line->>'id', '');
      IF v_old_line_id IS NOT NULL THEN
        v_id_map := v_id_map || jsonb_build_object(v_old_line_id, v_line_id::text);
      END IF;

      v_mapped_parent_id := COALESCE(
        NULLIF(v_id_map->>(v_line->>'includedInQuoteLineId'), '')::uuid,
        NULLIF(v_line->>'includedInQuoteLineId', '')::uuid
      );
      IF v_mapped_parent_id IS NULL OR NOT (v_mapped_parent_id = ANY(v_carrier_ids)) THEN
        RAISE EXCEPTION 'INVALID_INCLUDED_TARGET: includedInQuoteLineId must reference a Pass-1 direct carrier line in this same version';
      END IF;
      v_all_line_ids := array_append(v_all_line_ids, v_line_id);

      INSERT INTO quote_lines (
        id, project_id, proposal_version_id, line_no, response_type, pricing_role,
        bundle_breakable, included_in_quote_line_id, supplier_item_name, supplier_spec_text,
        quantity_raw, quantity_num, unit, unit_price_decimal,
        supplier_line_total_minor, computed_line_total_minor,
        source_document_id, source_page_ref, tech_note, deviation_note, condition_note,
        deviation_level, fee_binding_mode, required_with_quote_line_id
      ) VALUES (
        v_line_id, v_project_id, v_ver_id,
        (v_line->>'lineNo')::int,
        v_line->>'responseType',
        v_line->>'pricingRole',
        COALESCE(NULLIF(v_line->>'bundleBreakable', ''), 'unknown'),
        v_mapped_parent_id,
        v_line->>'supplierItemName',
        NULLIF(v_line->>'supplierSpecText', ''),
        CASE WHEN v_line ? 'quantityRaw' THEN v_line->>'quantityRaw' ELSE NULL END,
        NULLIF(v_line->>'quantityNum', '')::numeric,
        NULLIF(v_line->>'unit', ''),
        NULL, NULL, NULL,
        NULLIF(v_line->>'sourceDocumentId', '')::uuid,
        NULLIF(v_line->>'sourcePageRef', ''),
        NULLIF(v_line->>'techNote', ''),
        NULLIF(v_line->>'deviationNote', ''),
        NULLIF(v_line->>'conditionNote', ''),
        COALESCE(NULLIF(v_line->>'deviationLevel', ''), 'normal'),
        'independent',
        NULL
      );

      IF v_line ? 'itemLinks' AND jsonb_typeof(v_line->'itemLinks') = 'array' THEN
        FOR v_cov IN SELECT * FROM jsonb_array_elements(v_line->'itemLinks') LOOP
          INSERT INTO quote_line_items (
            project_id, proposal_version_id, quote_line_id, project_item_id,
            coverage_role, offered_qty_raw, offered_qty_num, offered_unit
          ) VALUES (
            v_project_id, v_ver_id, v_line_id, (v_cov->>'projectItemId')::uuid,
            COALESCE(NULLIF(v_cov->>'coverageRole', ''), 'supply_included'),
            CASE WHEN v_cov ? 'offeredQtyRaw' THEN v_cov->>'offeredQtyRaw' ELSE NULL END,
            NULLIF(v_cov->>'offeredQtyNum', '')::numeric,
            NULLIF(v_cov->>'offeredUnit', '')
          );
        END LOOP;
      END IF;
    END LOOP;
  END IF;

  IF p_payload ? 'commercialConditions' AND jsonb_typeof(p_payload->'commercialConditions') = 'array' THEN
    FOR v_cond IN SELECT * FROM jsonb_array_elements(p_payload->'commercialConditions') LOOP
      v_new_target_id := NULL;
      IF NULLIF(v_cond->>'targetLineId', '') IS NOT NULL THEN
        v_new_target_id := COALESCE(v_id_map->>(v_cond->>'targetLineId'), v_cond->>'targetLineId');
        IF NOT (v_new_target_id::uuid = ANY(v_all_line_ids)) THEN
          RAISE EXCEPTION 'INVALID_CONDITION_TARGET: condition targetLineId does not belong to this version';
        END IF;
      END IF;

      v_new_req_ids := '[]'::jsonb;
      IF v_cond ? 'requiredLineIds' AND jsonb_typeof(v_cond->'requiredLineIds') = 'array' THEN
        FOR v_req_raw IN SELECT elem FROM jsonb_array_elements_text(v_cond->'requiredLineIds') AS elem LOOP
          v_req_line_id := COALESCE(v_id_map->>v_req_raw, v_req_raw)::uuid;
          IF NOT (v_req_line_id = ANY(v_all_line_ids)) THEN
            RAISE EXCEPTION 'INVALID_CONDITION_REQUIRED: condition requiredLineId does not belong to this version';
          END IF;
          v_new_req_ids := v_new_req_ids || jsonb_build_array(v_req_line_id::text);
        END LOOP;
      END IF;

      v_remapped_conditions := v_remapped_conditions || jsonb_build_array(
        v_cond
        || CASE WHEN v_new_target_id IS NOT NULL THEN jsonb_build_object('targetLineId', v_new_target_id) ELSE '{}'::jsonb END
        || CASE WHEN v_cond ? 'requiredLineIds' THEN jsonb_build_object('requiredLineIds', v_new_req_ids) ELSE '{}'::jsonb END
      );
    END LOOP;

    UPDATE proposal_versions SET commercial_conditions_json = v_remapped_conditions WHERE id = v_ver_id;
  END IF;

  IF p_payload ? 'documentLinks' AND jsonb_typeof(p_payload->'documentLinks') = 'array' THEN
    FOR v_doc IN SELECT * FROM jsonb_array_elements(p_payload->'documentLinks') LOOP
      INSERT INTO document_links (project_id, document_id, link_purposes_json, proposal_version_id)
      VALUES (
        v_project_id,
        (v_doc->>'documentId')::uuid,
        COALESCE(v_doc->'purposes', '["quote"]'::jsonb),
        v_ver_id
      );
    END LOOP;
  END IF;

  IF p_payload ? 'answeredClarificationIds' AND jsonb_typeof(p_payload->'answeredClarificationIds') = 'array' THEN
    FOR v_clar_id IN SELECT elem::uuid FROM jsonb_array_elements_text(p_payload->'answeredClarificationIds') AS elem LOOP
      UPDATE clarifications
      SET status = CASE WHEN status IN ('open', 'sent') THEN 'replied_pending_verify' ELSE status END,
          lock_version = lock_version + 1
      WHERE id = v_clar_id AND invitation_id = v_prop.invitation_id AND project_id = v_project_id;

      IF FOUND THEN
        INSERT INTO clarification_refs (project_id, invitation_id, clarification_id, ref_role, proposal_version_id)
        VALUES (v_project_id, v_prop.invitation_id, v_clar_id, 'replied_by_version', v_ver_id)
        ON CONFLICT DO NOTHING;
      END IF;
    END LOOP;
  END IF;

  UPDATE supplier_proposals
  SET
    latest_version_id = CASE WHEN v_sup_ver_no >= v_max_sup_ver THEN v_ver_id ELSE latest_version_id END,
    draft_payload_json = CASE WHEN COALESCE((p_payload->>'clearDraft')::boolean, true) THEN NULL ELSE draft_payload_json END
  WHERE id = v_proposal_id;

  UPDATE rfq_invitations
  SET status = 'responded', lock_version = lock_version + 1
  WHERE id = v_prop.invitation_id
    AND status = 'sent_waiting'
    AND (current_scope_correspondence_id IS NULL OR current_scope_correspondence_id = v_based_scope_id);

  UPDATE quote_lines l SET supplier_requirements=x->'supplierRequirements'
    FROM jsonb_array_elements(p_payload->'lines') x WHERE l.proposal_version_id=v_ver_id
      AND l.line_no=(x->>'lineNo')::int AND jsonb_typeof(x->'supplierRequirements')='object';
  PERFORM v2_check_publication_documents(v_ver_id,p_payload);
  v_line_count := COALESCE(array_length(v_all_line_ids, 1), 0);
  v_resp := jsonb_build_object(
    'ok', true, 'replayed', false, 'versionId', v_ver_id,
    'supplierVersionNo', v_sup_ver_no, 'entryRevision', v_entry_rev,
    'lineCount', v_line_count
  );

  IF v_idem_key IS NOT NULL THEN
    INSERT INTO command_receipts (project_id, command_type, idempotency_key, payload_hash, response_json)
    VALUES (v_project_id, 'publish_proposal_version', v_idem_key, v_payload_hash, v_resp);
  END IF;

  RETURN v_resp;
END;
$$;

CREATE OR REPLACE FUNCTION v2_cmd_publish_checked(p jsonb) RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER AS $$
DECLARE
 pid uuid := (p->>'projectId')::uuid;
 sid uuid := (p->>'proposalId')::uuid;
 inv rfq_invitations%ROWTYPE;
 sp supplier_proposals%ROWTYPE;
 oldv proposal_versions%ROWTYPE;
 doc jsonb;
BEGIN
 SELECT i.* INTO STRICT inv FROM rfq_invitations i JOIN supplier_proposals s ON s.invitation_id=i.id
 WHERE s.id=sid AND s.project_id=pid FOR UPDATE OF i;
 SELECT * INTO STRICT sp FROM supplier_proposals WHERE id=sid FOR UPDATE;
 IF EXISTS(SELECT 1 FROM proposal_versions WHERE proposal_id=sid AND idempotency_key=p->>'idempotencyKey') THEN
   RETURN v2_cmd_publish_proposal_version(p);
 END IF;
 IF p->>'publishMode'='internal_revision' THEN
   SELECT * INTO STRICT oldv FROM proposal_versions WHERE proposal_id=sid AND id=(p->>'baseVersionId')::uuid;
   RETURN v2_cmd_publish_proposal_version(p||jsonb_build_object('basedOnScopeCorrespondenceId',oldv.based_on_scope_correspondence_id));
 END IF;
 IF inv.current_scope_correspondence_id IS NULL OR inv.current_scope_correspondence_id IS DISTINCT FROM (p->>'basedOnScopeCorrespondenceId')::uuid THEN
   RAISE EXCEPTION 'LOCK_CONFLICT: 请核对已发询价范围';
 END IF;
 -- A manually entered response can have no separately uploaded files.
 IF sp.latest_version_id IS NULL AND p->>'primaryCorrespondenceId' IS NULL
    AND p->>'requestId' IS NULL AND jsonb_array_length(p->'documentLinks')>0 THEN
   p:=p||jsonb_build_object('requestId',inv.current_scope_correspondence_id);
 END IF;
 IF p->>'primaryCorrespondenceId' IS NULL AND p->>'requestId' IS NOT NULL THEN
   doc:=v2_cmd_record_correspondence(jsonb_build_object('projectId',pid,'invitationId',inv.id,
     'requestId',p->>'requestId','direction','inbound','eventType','inbound_files','channel','other','summary','登记厂家报价',
     'documentLinks',coalesce((SELECT jsonb_agg(link) FROM jsonb_array_elements(p->'documentLinks') link
        WHERE NOT EXISTS(SELECT FROM document_links dl WHERE dl.proposal_version_id=sp.latest_version_id
          AND dl.document_id=(link->>'documentId')::uuid)),'[]'::jsonb)));
   p:=p||jsonb_build_object('primaryCorrespondenceId',doc->>'correspondenceId');
 END IF;
 IF p->>'primaryCorrespondenceId' IS NOT NULL AND NOT EXISTS (
   SELECT 1 FROM correspondence c WHERE c.id=(p->>'primaryCorrespondenceId')::uuid AND c.invitation_id=inv.id
     AND c.direction='inbound' AND c.delivery_status='received' AND c.request_id IS NOT DISTINCT FROM (p->>'requestId')::uuid AND c.supplement_to IS NULL
 ) THEN RAISE EXCEPTION 'LOCK_CONFLICT: 来件与我方要求不符'; END IF;
 RETURN v2_cmd_publish_proposal_version(p);
END $$;

-- The core now stores supplier_requirements before checking price and technical changes.
CREATE OR REPLACE FUNCTION v2_cmd_publish_with_specs(p jsonb)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER AS $$
 SELECT v2_cmd_publish_checked(p)
$$;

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
 qid uuid;
 tasks jsonb:='{}';
 affected jsonb;
 codes jsonb;
 lines jsonb;
 resolved_scope_kind text;
 resolved_issue_type text;
BEGIN
 SELECT i.* INTO STRICT inv FROM rfq_invitations i JOIN supplier_proposals s ON s.invitation_id=i.id
 WHERE s.id=sid AND i.project_id=pid FOR UPDATE OF i;
 SELECT * INTO STRICT prop FROM supplier_proposals WHERE id=sid AND project_id=pid FOR UPDATE;
 IF EXISTS(SELECT 1 FROM proposal_versions WHERE proposal_id=sid AND idempotency_key=p->>'idempotencyKey') THEN
   result:=v2_cmd_publish_with_specs(p);
   RETURN result||jsonb_build_object('issueTasks',coalesce((SELECT sheet->'issueTasks' FROM agreement_reviews WHERE version_id=(result->>'versionId')::uuid),'{}'::jsonb));
 END IF;
 IF inv.lock_version IS DISTINCT FROM (pack->>'invitationLock')::integer
    OR NOT v2_check_invitation_writable(pid,inv.id,sid) OR prop.draft_payload_json IS NOT NULL OR prop.status<>'active'
    OR (p->>'publishMode'='internal_revision' AND (prop.latest_version_id IS NULL OR
       prop.latest_version_id IS DISTINCT FROM (p->>'baseVersionId')::uuid)) THEN
   RAISE EXCEPTION 'LOCK_CONFLICT: 询价有更新、草稿或已锁定，请重新核对';
 END IF;
 IF NOT EXISTS(SELECT 1 FROM correspondence c WHERE c.id=(p->>'primaryCorrespondenceId')::uuid
   AND c.invitation_id=inv.id AND c.direction='inbound' AND c.delivery_status='received'
   AND c.supplement_to IS NULL AND (c.target_proposal_id IS NULL OR c.target_proposal_id=sid)
   AND ((p->>'publishMode'='internal_revision' AND EXISTS(SELECT FROM proposal_versions v
       WHERE v.id=prop.latest_version_id AND v.primary_correspondence_id=c.id))
     OR c.request_id IS NOT DISTINCT FROM (p->>'requestId')::uuid)) THEN
   RAISE EXCEPTION 'LOCK_CONFLICT: 缺少对应的厂家来件';
 END IF;
 IF NOT EXISTS(SELECT 1 FROM correspondence WHERE invitation_id=inv.id AND direction='outbound'
    AND delivery_status='notified' AND id=(p->>'basedOnScopeCorrespondenceId')::uuid)
    OR (p->>'publishMode'='internal_revision' AND NOT EXISTS(SELECT 1 FROM proposal_versions v
      WHERE v.id=prop.latest_version_id AND v.based_on_scope_correspondence_id=(p->>'basedOnScopeCorrespondenceId')::uuid))
 THEN RAISE EXCEPTION 'LOCK_CONFLICT: 发函快照不匹配'; END IF;
 -- P1-03：厂家按原函编号回报时按冻结 scope_items.snapshot_item_code 核验（reviewed 允许对照当前编号）
 IF EXISTS(
   SELECT 1 FROM jsonb_array_elements(pack->'origins') o
   JOIN jsonb_array_elements(p->'lines') l ON l->>'lineNo'=o->>'lineNo'
   LEFT JOIN project_items pi ON pi.project_id=pid AND pi.id=(l#>>'{itemLinks,0,projectItemId}')::uuid
   LEFT JOIN scope_items si ON si.correspondence_id=(p->>'basedOnScopeCorrespondenceId')::uuid AND si.project_item_id=pi.id
   WHERE o->>'kind' IN ('matched','reviewed','allocated','zero','reference') AND (
     si.id IS NULL
     OR (
       CASE WHEN o->>'kind' = 'reviewed'
         THEN NOT (
           regexp_replace(coalesce(o#>>'{review,code}',o#>>'{allocation,code}',o#>>'{supplement,code}',o->>'code'),'[[:space:]]','','g')
           IN (COALESCE(NULLIF(TRIM(si.snapshot_item_code), ''), pi.item_code), pi.item_code)
         )
         ELSE COALESCE(NULLIF(TRIM(si.snapshot_item_code), ''), pi.item_code)
              IS DISTINCT FROM regexp_replace(coalesce(o#>>'{review,code}',o#>>'{allocation,code}',o#>>'{supplement,code}',o->>'code'),'[[:space:]]','','g')
       END
     )
     OR (o->>'kind'='reviewed' AND (si.item_requirement_revision_id IS DISTINCT FROM (o#>>'{review,sentRevisionId}')::uuid
       OR pi.current_revision_id IS DISTINCT FROM (o#>>'{review,currentRevisionId}')::uuid))
     OR (l->>'deviationLevel'='major_deviation' AND si.item_requirement_revision_id IS DISTINCT FROM (o#>>'{difference,revisionId}')::uuid))
 ) THEN RAISE EXCEPTION 'LOCK_CONFLICT: 厂家原编号、发函修订与设备不一致'; END IF;
 IF EXISTS(SELECT 1 FROM jsonb_array_elements(pack->'origins') o
   JOIN scope_items si ON si.correspondence_id=(p->>'basedOnScopeCorrespondenceId')::uuid
   JOIN project_items pi ON pi.project_id=pid AND pi.id=si.project_item_id
   WHERE COALESCE(NULLIF(TRIM(si.snapshot_item_code), ''), pi.item_code)=regexp_replace(coalesce(o->>'code',o#>>'{supplement,code}'),'[[:space:]]','','g')
     AND o->>'kind' IN ('extra','previous','fee','allocated','reviewed'))
 THEN RAISE EXCEPTION 'LOCK_CONFLICT: 已有完整发函编号，不能丢弃设备对应关系'; END IF;
 -- P0-04：正式发布前核查每份原件均已完成可信对象存储且摘要、字节数、来件关联与分页副本一致
 IF EXISTS(SELECT FROM jsonb_array_elements(p->'documentLinks') l FULL JOIN jsonb_array_elements(pack->'documents') f
    ON l->>'documentId'=f->>'id' WHERE f IS NULL OR l IS NULL)
 THEN RAISE EXCEPTION 'LOCK_CONFLICT: 原件清单与挂接不一致'; END IF;
 FOR item IN SELECT value FROM jsonb_array_elements(pack->'documents') LOOP
   SELECT * INTO doc FROM documents WHERE project_id=pid AND id=(item->>'id')::uuid FOR SHARE;
   IF NOT FOUND OR doc.contains_price IS NOT TRUE OR doc.content_sha256 IS DISTINCT FROM item->>'sha256'
     OR NULLIF(TRIM(COALESCE(doc.storage_path, '')), '') IS NULL
     OR doc.file_size IS NULL OR doc.file_size <= 0
     OR (doc.supplier_id IS NOT NULL AND doc.supplier_id<>inv.supplier_id)
     OR (lower(doc.file_ext) IN ('doc','docx') AND (item->>'pages')::integer>0 AND NOT EXISTS(
        SELECT 1 FROM review_previews rp WHERE rp.document_id=doc.id AND rp.source_sha256=doc.content_sha256
        AND rp.page_count=(item->>'pages')::integer)) THEN
       RAISE EXCEPTION 'LOCK_CONFLICT: 原件未完成可信存储、来件关联或分页副本与核对清单不一致';
   END IF;
 END LOOP;
 BEGIN
   result:=v2_cmd_publish_with_specs(p);
   IF coalesce((result->>'replayed')::boolean,false) THEN RETURN result; END IF;
   vid:=(result->>'versionId')::uuid;
   SELECT jsonb_object_agg(line_no::text,id) INTO mapped FROM quote_lines WHERE proposal_version_id=vid AND project_id=pid;
   INSERT INTO agreement_reviews(project_id,version_id,sheet)
   SELECT pid,vid,jsonb_build_object(
     'origins',(SELECT jsonb_object_agg(mapped->>(r->>'lineNo'),r-'lineNo') FROM jsonb_array_elements(pack->'origins') r),
     'fields',coalesce((SELECT jsonb_agg((f-'lineNo')||jsonb_build_object('lineId',coalesce(mapped->>(f->>'lineNo'),''))) FROM jsonb_array_elements(coalesce(pack->'fields','[]'::jsonb)) f),'[]'::jsonb),
     'suggestions',coalesce((SELECT jsonb_agg((s-'lineNo')||jsonb_build_object('lineId',mapped->>(s->>'lineNo'))) FROM jsonb_array_elements(coalesce(pack->'suggestions','[]'::jsonb)) s),'[]'::jsonb)
   );
   FOR item IN SELECT value FROM jsonb_array_elements(coalesce(pack->'issues','[]'::jsonb)) LOOP
     SELECT coalesce(jsonb_agg(pi.id ORDER BY COALESCE(NULLIF(TRIM(si.snapshot_item_code), ''), pi.item_code)),'[]'),
            coalesce(jsonb_agg(COALESCE(NULLIF(TRIM(si.snapshot_item_code), ''), pi.item_code) ORDER BY COALESCE(NULLIF(TRIM(si.snapshot_item_code), ''), pi.item_code)),'[]')
     INTO affected,codes
     FROM project_items pi JOIN scope_items si ON si.project_item_id=pi.id
     WHERE pi.project_id=pid AND si.correspondence_id=(p->>'basedOnScopeCorrespondenceId')::uuid
       AND item->'itemIds' ? pi.id::text;
     SELECT coalesce(jsonb_agg(mapped->n ORDER BY ord),'[]') INTO lines
       FROM jsonb_array_elements_text(item->'lineNos') WITH ORDINALITY x(n,ord);
     IF EXISTS(SELECT 1 FROM jsonb_array_elements(lines) x WHERE x='null'::jsonb)
       OR tasks ? (item->>'issueKey') THEN RAISE EXCEPTION 'LOCK_CONFLICT: 报价行或问题重复'; END IF;
     IF jsonb_array_length(affected)<>jsonb_array_length(item->'itemIds')
        THEN RAISE EXCEPTION 'LOCK_CONFLICT: 问题涉及非本轮发函设备'; END IF;
     resolved_scope_kind := coalesce(
       nullif(trim(item->>'scopeKind'),''),
       CASE WHEN item->>'kind'='internal' THEN 'internal_decision' ELSE 'supplier' END
     );
     IF resolved_scope_kind NOT IN ('supplier','design_institute','internal_decision') THEN
       RAISE EXCEPTION 'INVALID_ACTION: 问题责任方 scopeKind 无效';
     END IF;
     resolved_issue_type := CASE resolved_scope_kind
       WHEN 'design_institute' THEN 'design_verify'
       WHEN 'internal_decision' THEN 'owner_decision'
       ELSE 'technical'
     END;
     ctx:=(item-'lineNos'-'question')||jsonb_build_object('proposalId',sid,'versionId',vid,
       'itemCodes',codes,'lineIds',lines,'lineId',lines->0);
     SELECT * INTO old FROM clarifications WHERE project_id=pid AND invitation_id=inv.id
       AND review_context->>'proposalId'=sid::text AND review_context->>'issueKey'=item->>'issueKey'
       ORDER BY _created_at DESC LIMIT 1 FOR UPDATE;
     IF FOUND AND old.status NOT IN ('resolved','accepted_deviation') THEN
       IF old.scope_kind IS DISTINCT FROM resolved_scope_kind OR NOT (old.review_context->'itemIds' @> affected AND affected @> old.review_context->'itemIds')
           OR (old.status<>'open' AND old.review_context->>'blocking'='true' AND item->>'blocking' IS DISTINCT FROM 'true') THEN
         RAISE EXCEPTION 'LOCK_CONFLICT: 已跟进的问题不能静默改变责任方或设备'; END IF;
       qid:=old.id;
       UPDATE clarifications SET review_context=ctx||jsonb_build_object('history',
         coalesce(old.review_context->'history','[]')||jsonb_build_array((old.review_context-'history')||
           jsonb_build_object('question',old.question,'status',old.status))),
         question=CASE WHEN old.status='open' THEN item->>'question' ELSE old.question END,
         source_document_id=(item#>>'{pins,0,documentId}')::uuid,source_page_ref='P.'||(item#>>'{pins,0,page}'),
         lock_version=lock_version+1 WHERE id=qid;
     ELSE
       IF old.id IS NOT NULL THEN ctx:=ctx||jsonb_build_object('previousIssueId',old.id); END IF;
       INSERT INTO clarifications(project_id,invitation_id,scope_kind,issue_type,question,status,
         owner_user_id,owner_name,source_document_id,source_page_ref,review_context)
       VALUES(pid,inv.id,resolved_scope_kind,resolved_issue_type,
         item->>'question','open',p->>'actorId',p->>'actorName',
         (item#>>'{pins,0,documentId}')::uuid,'P.'||(item#>>'{pins,0,page}'),ctx) RETURNING id INTO qid;
       INSERT INTO clarification_refs(project_id,invitation_id,clarification_id,ref_role,project_item_id)
         SELECT pid,inv.id,qid,'target_item',x::uuid FROM jsonb_array_elements_text(affected) x;
     END IF;
     INSERT INTO clarification_refs(project_id,invitation_id,clarification_id,ref_role,proposal_version_id)
       VALUES(pid,inv.id,qid,'raised_on_version',vid);
     tasks:=tasks||jsonb_build_object(item->>'issueKey',qid);
   END LOOP;
   IF pack ? 'issues' THEN
     UPDATE agreement_reviews SET sheet=sheet||jsonb_build_object('issueTasks',tasks,'mode','performance')
       WHERE version_id=vid;
     UPDATE rfq_invitations SET lock_version=lock_version+1 WHERE id=inv.id;
     result:=result||jsonb_build_object('issueTasks',tasks);
   END IF;
   IF preview THEN RAISE SQLSTATE 'ZP001'; END IF;
 EXCEPTION WHEN SQLSTATE 'ZP001' THEN
   RETURN (result-'versionId')||jsonb_build_object('preview',true);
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
  status_text text:='unregistered';
  v proposal_versions%ROWTYPE;
  origins jsonb;
BEGIN
  IF preview IS NULL OR proof IS NULL OR nullif(btrim(p->>'actorId'),'') IS NULL
     OR proof->>'actorId' IS DISTINCT FROM p->>'actorId'
     OR NOT (v2_rls_is_trusted_service_caller() OR (v2_rls_can_write_price(pid) AND v2_rls_uid()=p->>'actorId')) THEN
    RAISE EXCEPTION 'LOCK_CONFLICT: 缺少提交身份或预演标识';
  END IF;
  -- Row ids are regenerated for every publication. Do not drop an open restriction
  -- for which no stable equipment id or whole-offer scope exists.
  PERFORM 1 FROM rfq_invitations i JOIN supplier_proposals sp ON sp.invitation_id=i.id
    WHERE sp.id=sid AND sp.project_id=pid FOR UPDATE OF i;
  IF NOT EXISTS (SELECT FROM proposal_versions WHERE proposal_id=sid AND idempotency_key=p->>'idempotencyKey')
    AND EXISTS (SELECT FROM clarifications q WHERE q.project_id=pid AND q.review_context->>'proposalId'=sid::text
      AND q.status NOT IN ('resolved','accepted_deviation') AND q.review_context->>'blocking'='true'
      AND q.review_context ? 'issueKey' AND coalesce(q.review_context->>'wholeOffer','false')<>'true'
      AND jsonb_array_length(q.review_context->'lineIds')>0
      AND coalesce(jsonb_array_length(q.review_context->'itemIds'),0)=0
      AND NOT EXISTS (SELECT FROM jsonb_array_elements(p#>'{receipt,issues}') issue
         WHERE issue->>'issueKey'=q.review_context->>'issueKey' AND issue->>'blocking'='true'
           AND jsonb_array_length(issue->'lineNos')>0)) THEN
    RAISE EXCEPTION 'LOCK_CONFLICT: 仍有仅关联旧报价行的未结限制，请在新版按原问题编号重新关联报价行，或先核实办理';
  END IF;
  -- Successful historical requests replay before any new proof or note checks.
  IF EXISTS(SELECT FROM proposal_versions WHERE proposal_id=sid AND idempotency_key=p->>'idempotencyKey') THEN
    IF p ? 'receipt' THEN RETURN v2_cmd_publish_receipt(p,false); END IF;
    RETURN v2_cmd_publish_with_specs(p);
  END IF;
  IF p ? 'receipt' THEN
    SELECT * INTO reg FROM command_receipts WHERE project_id=pid AND command_type='quote_original'
      AND idempotency_key=proof->>'originalKey';
    IF FOUND THEN
      IF reg.payload_hash IS DISTINCT FROM p->>'originalHash' OR NOT EXISTS(
        SELECT FROM jsonb_array_elements(p#>'{receipt,documents}') d JOIN jsonb_array_elements(p->'documentLinks') l
          ON d->>'id'=l->>'documentId'
        WHERE reg.idempotency_key=sid::text||':'||(d->>'sha256') AND reg.response_json#>>'{original,documentId}'=d->>'id'
          AND reg.response_json#>>'{original,sha256}'=d->>'sha256' AND l->'purposes' ? 'quote'
      ) THEN RAISE EXCEPTION 'LOCK_CONFLICT: 原表已登记但内容或文件不一致，请复用原登记'; END IF;
      status_text:='registered';
    ELSIF NOT preview THEN RETURN '{"unregistered":true}'::jsonb; END IF;
  ELSIF preview OR EXISTS (
    SELECT 1 FROM command_receipts r WHERE r.project_id=pid AND r.command_type='quote_original'
      AND r.idempotency_key LIKE sid::text||':%' AND r.response_json#>>'{original,documentId}' IN
        (SELECT d->>'documentId' FROM jsonb_array_elements(p->'documentLinks') d)
    UNION ALL SELECT 1 FROM agreement_reviews a JOIN proposal_versions base ON base.id=a.version_id
      WHERE base.proposal_id=sid AND base.id=(p->>'baseVersionId')::uuid AND a.sheet ? 'origins'
  ) THEN RETURN '{"unregistered":true}'::jsonb;
  END IF;
  BEGIN
    IF p ? 'receipt' THEN
      result := v2_cmd_publish_receipt(p,false);
    ELSE
      result := v2_cmd_publish_with_specs(p);
    END IF;
    IF result->>'versionId' IS NULL THEN RAISE EXCEPTION 'LOCK_CONFLICT: 缺少版本回执'; END IF;
    IF NOT coalesce((result->>'replayed')::boolean,false) THEN
      SELECT * INTO STRICT v FROM proposal_versions WHERE id=(result->>'versionId')::uuid AND proposal_id=sid;
      origins:=v2_quote_document_origins(sid,v.primary_correspondence_id,
         CASE WHEN v.entry_revision>1 THEN (p->>'baseVersionId')::uuid ELSE v.previous_version_id END,p->'documentLinks');
      proof:=proof||jsonb_build_object('previousVersionId',v.previous_version_id,'triggerType',v.trigger_type,
        'recordChangeNote',v.record_change_note,'documentOrigins',origins,'snapshotFields',
        coalesce((SELECT sheet->'fields' FROM agreement_reviews WHERE version_id=v.id),'[]'::jsonb));
      INSERT INTO command_receipts(project_id,command_type,idempotency_key,payload_hash,response_json)
      VALUES(pid,'quote_verified',result->>'versionId',p->>'payloadHash',proof);
    END IF;
    IF preview THEN RAISE SQLSTATE 'ZP002'; END IF;
  EXCEPTION WHEN SQLSTATE 'ZP002' THEN
    IF NOT preview OR result IS NULL THEN RAISE; END IF;
    IF coalesce((result->>'replayed')::boolean,false) THEN RETURN result; END IF;
    RETURN (result-'versionId')||jsonb_build_object('preview',true,'originalStatus',status_text,'documentOrigins',origins);
  END;
  RETURN result;
END $$;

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
 result jsonb;
BEGIN
 SELECT * INTO inv FROM rfq_invitations WHERE id=iid AND project_id=pid FOR UPDATE;
 IF NOT FOUND OR nullif(trim(idem),'') IS NULL THEN RAISE EXCEPTION 'NOT_FOUND: 找不到询价'; END IF;
 SELECT * INTO prev FROM command_receipts WHERE project_id=pid AND command_type='clarify' AND idempotency_key=idem;
 IF FOUND THEN
   IF prev.payload_hash IS DISTINCT FROM p->>'payloadHash' THEN RAISE EXCEPTION 'IDEMPOTENCY_CONFLICT'; END IF;
   RETURN prev.response_json;
 END IF;
 IF NOT v2_check_invitation_writable(pid,iid) OR inv.lock_version IS DISTINCT FROM (p->>'expectedLockVersion')::int THEN
   RAISE EXCEPTION 'LOCK_CONFLICT: 询价已变更或锁定，请刷新';
 END IF;
 IF op IS NULL OR op NOT IN ('send','reply','end','undo','supplement','verify') THEN RAISE EXCEPTION 'INVALID_ACTION: 操作类型错误'; END IF;
 IF op IN ('reply','undo','supplement') THEN
   SELECT * INTO src FROM correspondence WHERE id=rid AND project_id=pid AND invitation_id=iid FOR UPDATE;
   IF NOT FOUND OR src.delivery_status NOT IN ('notified','received') OR
      (op<>'undo' AND (src.direction<>'outbound' OR src.event_type<>'clarification_out')) THEN
      RAISE EXCEPTION 'LOCK_CONFLICT: 请重新选择原澄清';
   END IF;
 END IF;
 IF op='undo' THEN
   -- Limit undo to this command's unreferenced registrations. Never delete legacy replies.
   IF src.event_type NOT IN ('clarification_in','clarification_out')
     OR NOT EXISTS(SELECT 1 FROM command_receipts WHERE project_id=pid AND command_type='clarify'
       AND idempotency_key=src.idempotency_key AND response_json->>'id'=rid::text)
     OR EXISTS(SELECT 1 FROM correspondence WHERE (request_id=rid OR supplement_to=rid)
       AND (src.direction='inbound' OR event_type<>'follow_up' OR direction='inbound'))
     OR EXISTS(SELECT 1 FROM proposal_versions WHERE primary_correspondence_id=rid OR request_id=rid)
     OR EXISTS(SELECT 1 FROM supplier_proposals WHERE invitation_id=iid AND draft_payload_json::text LIKE '%'||rid::text||'%')
     OR EXISTS(SELECT 1 FROM document_links dl JOIN document_links later ON later.document_id=dl.document_id
        WHERE dl.correspondence_id=rid AND later.id<>dl.id AND later.proposal_version_id IS NOT NULL)
     THEN RAISE EXCEPTION 'LOCK_CONFLICT: 这条记录已有后续引用或不支持撤销，请更正原记录'; END IF;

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
     INSERT INTO correspondence(id,project_id,invitation_id,direction,event_type,delivery_status,occurred_at,
       channel,actor_name,summary,request_id,idempotency_key,payload_hash)
     VALUES(cid,pid,iid,CASE op WHEN 'send' THEN 'outbound' WHEN 'reply' THEN 'inbound' ELSE 'internal_note' END,
       CASE op WHEN 'send' THEN 'clarification_out' WHEN 'reply' THEN 'clarification_in' ELSE 'follow_up' END,
       CASE WHEN op='reply' THEN 'received' ELSE 'notified' END,current_timestamp,mode,p->>'actorName',
       coalesce(msg,CASE op WHEN 'send' THEN '我方提出澄清' WHEN 'reply' THEN '厂家答复' ELSE '补充沟通凭证' END),
       CASE WHEN op<>'send' THEN rid END,idem,p->>'payloadHash');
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
 UPDATE rfq_invitations SET lock_version=lock_version+1 WHERE id=iid;
 result:=jsonb_build_object('id',cid);
 INSERT INTO command_receipts(project_id,command_type,idempotency_key,payload_hash,response_json)
 VALUES(pid,'clarify',idem,p->>'payloadHash',result);
 RETURN result;
END $$;

CREATE OR REPLACE FUNCTION v2_cmd_agreement_review(p jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER AS $$
DECLARE
 pid uuid:=(p->>'projectId')::uuid; iid uuid:=(p->>'invitationId')::uuid;
 vid uuid:=nullif(p->>'versionId','')::uuid; lid uuid:=nullif(p->>'lineId','')::uuid;
 idem text:=p->>'idempotencyKey'; op text:=p->>'action'; ctx jsonb:=p->'context';
 inv rfq_invitations%ROWTYPE; prev command_receipts%ROWTYPE;
 old_task clarifications%ROWTYPE;
 item jsonb:=p->'field'; pin jsonb; data jsonb; old_field jsonb; idx int; task uuid;
 result jsonb; suggestion text:=coalesce(p->>'suggestionId',ctx->>'suggestionId');
 scope_kind text:=coalesce(nullif(trim(p->>'scopeKind'),''),'supplier');
 issue_type text;
 target_lids uuid[]:='{}';
 elem text;
 resolved_item_ids jsonb;
 resolved_item_codes jsonb;
 resolved_proposal_id uuid;
 final_ctx jsonb;
 edit_q text;
 edit_scope text;
 edit_kind text;
 edit_blocking boolean;
BEGIN
 SELECT * INTO inv FROM rfq_invitations WHERE id=iid AND project_id=pid FOR UPDATE;
 IF NOT FOUND OR nullif(trim(idem),'') IS NULL THEN RAISE EXCEPTION 'NOT_FOUND: 找不到询价'; END IF;
 SELECT * INTO prev FROM command_receipts WHERE project_id=pid AND command_type='agreement_review' AND idempotency_key=idem;
 IF FOUND THEN
   IF prev.payload_hash IS DISTINCT FROM p->>'payloadHash' THEN RAISE EXCEPTION 'IDEMPOTENCY_CONFLICT'; END IF;
   RETURN prev.response_json;
 END IF;
 IF scope_kind NOT IN ('supplier','design_institute','internal_decision') THEN
   RAISE EXCEPTION 'INVALID_ACTION: 待办归属无效';
 END IF;
 IF op='task' THEN
   IF lid IS NOT NULL THEN target_lids:=array_append(target_lids,lid); END IF;
   IF ctx ? 'lineIds' AND jsonb_typeof(ctx->'lineIds')='array' THEN
     FOR elem IN SELECT DISTINCT value FROM jsonb_array_elements_text(ctx->'lineIds') WHERE nullif(trim(value),'') IS NOT NULL LOOP
       IF NOT (elem::uuid = ANY(target_lids)) THEN
         target_lids:=array_append(target_lids,elem::uuid);
       END IF;
     END LOOP;
   END IF;
   IF lid IS NULL AND cardinality(target_lids)>0 THEN lid:=target_lids[1]; END IF;
 END IF;
 IF NOT v2_check_invitation_writable(pid,iid) OR inv.lock_version IS DISTINCT FROM (p->>'expectedLockVersion')::int
    OR EXISTS(SELECT 1 FROM rfq_invitations WHERE predecessor_invitation_id=iid
      AND current_scope_correspondence_id IS NOT NULL AND status NOT IN ('draft','declined'))
    OR (vid IS NULL AND (op NOT IN ('task','edit_task') OR lid IS NOT NULL OR cardinality(target_lids)>0))
    OR (vid IS NOT NULL AND NOT EXISTS(SELECT 1 FROM supplier_proposals WHERE latest_version_id=vid AND invitation_id=iid AND status='active'))
    OR (lid IS NOT NULL AND NOT EXISTS(SELECT 1 FROM quote_lines WHERE id=lid AND proposal_version_id=vid))
    OR (cardinality(target_lids)>0 AND (
      SELECT count(*) FROM quote_lines WHERE proposal_version_id=vid AND id=ANY(target_lids)
    ) <> cardinality(target_lids))
 THEN RAISE EXCEPTION 'LOCK_CONFLICT: 请在当前轮最新报价操作，或刷新后再试'; END IF;
 FOR pin IN SELECT value FROM jsonb_array_elements(coalesce(ctx->'pins',item->'pins','[]')) LOOP
   IF NOT EXISTS(SELECT 1 FROM document_links dl LEFT JOIN correspondence c ON c.id=dl.correspondence_id
      LEFT JOIN review_previews rp ON rp.document_id=dl.document_id
      WHERE dl.document_id=(pin->>'documentId')::uuid AND dl.project_id=pid
      AND (dl.proposal_version_id=vid OR (c.invitation_id=iid AND c.delivery_status<>'cancelled' AND (c.target_proposal_id IS NULL OR EXISTS(SELECT FROM proposal_versions pv WHERE pv.id=vid AND pv.proposal_id=c.target_proposal_id))))
      AND (pin->>'page')::int BETWEEN 1 AND coalesce(rp.page_count,100000))
   THEN RAISE EXCEPTION 'INVALID_ATTACHMENT: 请核对原件和页码'; END IF;
 END LOOP;
 IF suggestion IS NOT NULL AND EXISTS(SELECT 1 FROM clarifications WHERE invitation_id=iid
    AND review_context->>'versionId'=vid::text AND review_context->>'lineId'=lid::text AND review_context->>'suggestionId'=suggestion)
 THEN RAISE EXCEPTION 'LOCK_CONFLICT: 这条建议已转为待办'; END IF;

 IF op='edit_task' THEN
   edit_q:=nullif(trim(p->>'question'),'');
   IF edit_q IS NULL OR nullif(trim(p->>'taskId'),'') IS NULL THEN
     RAISE EXCEPTION 'INVALID_QUESTION: 请填写偏差说明';
   END IF;
   SELECT * INTO old_task FROM clarifications
     WHERE id=(p->>'taskId')::uuid AND project_id=pid AND invitation_id=iid FOR UPDATE;
   IF NOT FOUND OR old_task.lock_version IS DISTINCT FROM (p->>'expectedTaskLockVersion')::int THEN
     RAISE EXCEPTION 'LOCK_CONFLICT: 待办已变更，请刷新后再试';
   END IF;
   IF old_task.status<>'open' THEN
     RAISE EXCEPTION 'LOCK_CONFLICT: 该偏差已进入澄清流程或已办结，请先撤销澄清再修改';
   END IF;
   edit_scope:=coalesce(nullif(trim(p->>'scopeKind'),''),old_task.scope_kind);
   IF edit_scope NOT IN ('supplier','design_institute','internal_decision') THEN
     RAISE EXCEPTION 'INVALID_ACTION: 待办归属无效';
   END IF;
   IF edit_scope<>'supplier' THEN
     edit_kind:='internal';
     edit_blocking:=false;
   ELSE
     edit_kind:=coalesce(nullif(trim(p->>'kind'),''),old_task.review_context->>'kind','clarify');
     IF edit_kind NOT IN ('deviation','clarify','internal') THEN
       RAISE EXCEPTION 'INVALID_ACTION: 偏差性质无效';
     END IF;
     IF edit_kind='internal' THEN edit_kind:='clarify'; END IF;
     edit_blocking:=coalesce((p->>'blocking')::boolean,true);
   END IF;
   issue_type:=CASE edit_scope
     WHEN 'design_institute' THEN 'design_verify'
     WHEN 'internal_decision' THEN 'owner_decision'
     ELSE CASE WHEN old_task.issue_type IN ('design_verify','owner_decision') THEN 'technical' ELSE old_task.issue_type END
   END;
   final_ctx:=coalesce(old_task.review_context,'{}'::jsonb)
     || jsonb_build_object(
       'kind', edit_kind,
       'blocking', edit_blocking,
       'editHistory', coalesce(old_task.review_context->'editHistory','[]'::jsonb) || jsonb_build_array(
         jsonb_build_object(
           'question', old_task.question,
           'scopeKind', old_task.scope_kind,
           'kind', old_task.review_context->>'kind',
           'blocking', old_task.review_context->'blocking',
           'at', current_timestamp,
           'by', p->>'actorName'
         )
       )
     );
   IF final_ctx ? 'title' THEN
     final_ctx:=final_ctx || jsonb_build_object('title', left(edit_q, 120));
   END IF;
   UPDATE clarifications
     SET question=edit_q,
         scope_kind=edit_scope,
         issue_type=issue_type,
         review_context=final_ctx,
         lock_version=lock_version+1
     WHERE id=old_task.id;
   task:=old_task.id;

 ELSIF op='task' THEN
   IF nullif(trim(p->>'question'),'') IS NULL OR ctx->>'versionId' IS DISTINCT FROM coalesce(vid::text,'')
      OR (cardinality(target_lids)=0 AND nullif(ctx->>'lineId','') IS NOT NULL)
      OR (cardinality(target_lids)>0 AND nullif(ctx->>'lineId','') IS NOT NULL AND nullif(ctx->>'lineId','')::uuid<>lid) THEN
      RAISE EXCEPTION 'INVALID_QUESTION';
   END IF;
   issue_type:=CASE scope_kind WHEN 'design_institute' THEN 'design_verify' WHEN 'internal_decision' THEN 'owner_decision' ELSE 'technical' END;
   final_ctx:=ctx;
   IF vid IS NOT NULL THEN
     SELECT proposal_id INTO resolved_proposal_id FROM proposal_versions WHERE id=vid;
     IF resolved_proposal_id IS NOT NULL AND NOT (final_ctx ? 'proposalId') THEN
       final_ctx:=final_ctx || jsonb_build_object('proposalId', resolved_proposal_id::text);
     END IF;
   END IF;
   IF scope_kind<>'supplier' THEN
     final_ctx:=final_ctx || jsonb_build_object('kind','internal','blocking',false);
   ELSE
     IF NOT (final_ctx ? 'blocking') THEN
       final_ctx:=final_ctx || jsonb_build_object('blocking', true);
     END IF;
     IF NOT (final_ctx ? 'kind') THEN
       final_ctx:=final_ctx || jsonb_build_object('kind', 'clarify');
     END IF;
   END IF;
   IF cardinality(target_lids)>0 THEN
     SELECT coalesce(jsonb_agg(DISTINCT qli.project_item_id), '[]'::jsonb),
            coalesce(jsonb_agg(DISTINCT pi.item_code) FILTER (WHERE pi.item_code IS NOT NULL), '[]'::jsonb)
     INTO resolved_item_ids, resolved_item_codes
     FROM quote_line_items qli
     LEFT JOIN project_items pi ON pi.id=qli.project_item_id AND pi.project_id=pid
     WHERE qli.quote_line_id=ANY(target_lids);
     final_ctx:=final_ctx || jsonb_build_object(
       'lineId', lid::text,
       'lineIds', to_jsonb(target_lids),
       'itemIds', resolved_item_ids,
       'itemCodes', resolved_item_codes
     );
   END IF;
   INSERT INTO clarifications(project_id,invitation_id,scope_kind,issue_type,question,status,owner_user_id,owner_name,source_document_id,source_page_ref,review_context)
     VALUES(pid,iid,scope_kind,issue_type,p->>'question','open',p->>'actorId',p->>'actorName',
       (final_ctx#>>'{pins,0,documentId}')::uuid,
       CASE WHEN final_ctx#>>'{pins,0,page}' IS NOT NULL THEN 'P.'||(final_ctx#>>'{pins,0,page}') ELSE NULL END,
       final_ctx) RETURNING id INTO task;
   IF vid IS NOT NULL THEN
     INSERT INTO clarification_refs(project_id,invitation_id,clarification_id,ref_role,proposal_version_id)
       VALUES(pid,iid,task,'raised_on_version',vid);
     IF cardinality(target_lids)>0 THEN
       INSERT INTO clarification_refs(project_id,invitation_id,clarification_id,ref_role,project_item_id)
       SELECT DISTINCT pid,iid,task,'target_item',project_item_id FROM quote_line_items WHERE quote_line_id=ANY(target_lids);
     END IF;
   END IF;

 ELSIF op IN ('save','dismiss') THEN
   INSERT INTO agreement_reviews(project_id,version_id) VALUES(pid,vid) ON CONFLICT(version_id) DO NOTHING;
   SELECT sheet INTO data FROM agreement_reviews WHERE version_id=vid FOR UPDATE;
   IF op='save' THEN
     IF nullif(item->>'lineId','') IS DISTINCT FROM lid::text OR (lid IS NULL AND item->>'group' IS DISTINCT FROM 'line')
        OR (item ? 'quoteSection' AND (lid IS NOT NULL OR item->>'quoteSection' NOT IN ('commercial','technical')))
     THEN RAISE EXCEPTION 'INVALID_FIELD'; END IF;
     SELECT ord-1,value INTO idx,old_field FROM jsonb_array_elements(data->'fields') WITH ORDINALITY a(value,ord)
       WHERE value->>'id'=item->>'id' AND value->>'lineId'=item->>'lineId';
     IF NOT FOUND THEN
       IF item->>'id' IN ('legacy-tech','legacy-supply','legacy-model','legacy-parts') THEN
         SELECT item||jsonb_build_object('history',jsonb_build_array(jsonb_build_object(
           'value',coalesce(nullif(CASE item->>'id' WHEN 'legacy-tech' THEN l.tech_note
             WHEN 'legacy-supply' THEN l.condition_note WHEN 'legacy-model' THEN l.supplier_spec_text END,''),'未写明'),
           'pins','[]'::jsonb,'at',current_timestamp,'by',p->>'actorName'))) INTO item
         FROM quote_lines l WHERE l.id=lid AND l.proposal_version_id=vid;
         IF NOT FOUND THEN RAISE EXCEPTION 'INVALID_FIELD'; END IF;
       END IF;
       data:=jsonb_set(data,'{fields}',coalesce(data->'fields','[]'::jsonb)||item);
     ELSE
       item:=item||jsonb_build_object('history',coalesce(old_field->'history','[]')||jsonb_build_object(
         'value',old_field->>'value','pins',old_field->'pins','at',current_timestamp,'by',p->>'actorName'));
       data:=jsonb_set(data,ARRAY['fields',idx::text],item);
     END IF;
   ELSE
     IF coalesce(data->'dismissed','[]') ? (lid::text||':'||suggestion) THEN
       data:=jsonb_set(data,'{dismissed}',(data->'dismissed')-(lid::text||':'||suggestion));
     ELSE
       data:=jsonb_set(data,'{dismissed}',coalesce(data->'dismissed','[]')||jsonb_build_array(lid::text||':'||suggestion));
     END IF;
   END IF;
   UPDATE agreement_reviews SET sheet=data WHERE version_id=vid;
 ELSE RAISE EXCEPTION 'INVALID_ACTION'; END IF;
 UPDATE rfq_invitations SET lock_version=lock_version+1 WHERE id=iid;
 result:=jsonb_build_object('id',coalesce(task,vid));
 INSERT INTO command_receipts(project_id,command_type,idempotency_key,payload_hash,response_json)
 VALUES(pid,'agreement_review',idem,p->>'payloadHash',result);
 RETURN result;
END $$;

-- Only registration may attach files to a supplier_update. Later uploads must
-- go through a new inbound_files child, with its own receipt and optimistic lock.
CREATE OR REPLACE FUNCTION v2_guard_update_attachment() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER AS $$
BEGIN
 IF NOT EXISTS (SELECT FROM correspondence c WHERE c.project_id=NEW.project_id AND c.id=NEW.correspondence_id
     AND (c.target_proposal_id IS NULL OR (c.delivery_status='received'
       AND NOT EXISTS(SELECT FROM command_receipts r WHERE r.project_id=c.project_id
          AND r.command_type='supplier_update' AND r.idempotency_key=c.id::text)))) THEN
   RAISE EXCEPTION 'LOCK_CONFLICT: 来件不允许直接追加原件，请登记同批补件'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER guard_update_attachment BEFORE INSERT OR UPDATE OF correspondence_id ON document_links
 FOR EACH ROW WHEN (NEW.correspondence_id IS NOT NULL) EXECUTE FUNCTION v2_guard_update_attachment();

CREATE OR REPLACE FUNCTION v2_guard_review_evidence() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER AS $$
BEGIN
 IF OLD.correspondence_id IS NOT NULL AND EXISTS(
   SELECT 1 FROM correspondence c JOIN command_receipts r ON r.project_id=c.project_id
     AND ((r.command_type='clarify' AND r.idempotency_key=c.idempotency_key)
       OR (r.command_type='supplier_update' AND r.idempotency_key=c.id::text))
   WHERE c.id=OLD.correspondence_id AND (c.event_type='clarification_in' OR c.target_proposal_id IS NOT NULL))
 AND (EXISTS(SELECT 1 FROM agreement_reviews WHERE project_id=OLD.project_id AND sheet::text LIKE '%'||OLD.document_id::text||'%')
   OR EXISTS(SELECT 1 FROM clarifications WHERE project_id=OLD.project_id AND review_context::text LIKE '%'||OLD.document_id::text||'%'))
 THEN RAISE EXCEPTION 'LOCK_CONFLICT: 回件已被摘录或待办引用，请保留依据'; END IF;
 IF TG_OP='UPDATE' THEN RETURN NEW; END IF;
 RETURN OLD;
END $$;

CREATE OR REPLACE TRIGGER guard_review_evidence BEFORE DELETE OR UPDATE OF correspondence_id,proposal_version_id,document_id,link_purposes_json
 ON document_links FOR EACH ROW EXECUTE FUNCTION v2_guard_review_evidence();

-- Authenticated owners have no direct DELETE policy on command_receipts.
-- At COMMIT their project cascade has finished. A standalone unlink still fails.
CREATE OR REPLACE FUNCTION v2_guard_registered_evidence() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER AS $$
BEGIN
 IF EXISTS (SELECT FROM command_receipts r WHERE r.project_id=OLD.project_id AND
    ((r.command_type='supplier_update' AND r.idempotency_key=OLD.correspondence_id::text)
     OR (r.command_type='quote_verified' AND r.idempotency_key=OLD.proposal_version_id::text
         AND r.response_json ? 'documentOrigins')))
   THEN RAISE EXCEPTION 'LOCK_CONFLICT: 已登记或发布的原件不可移除'; END IF;
 RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER guard_registered_evidence AFTER DELETE OR UPDATE ON document_links
 DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
 WHEN (OLD.correspondence_id IS NOT NULL OR OLD.proposal_version_id IS NOT NULL)
 EXECUTE FUNCTION v2_guard_registered_evidence();

CREATE OR REPLACE FUNCTION v2_qry_workbench_tree(p_project_id uuid, p_user_id text)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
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
          'writable', v_can_view_price AND (v_access->>'role' IN ('owner','editor')) AND v2_check_invitation_writable(p_project_id,inv.id),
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
          'hasDraft', (p.draft_payload_json IS NOT NULL)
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
          'receiptId', CASE WHEN v_can_view_price THEN v.primary_correspondence_id END,
          'requestId', CASE WHEN v_can_view_price THEN v.request_id END,
          'previousVersionId', CASE WHEN v_can_view_price THEN v.previous_version_id END,
          'triggerType', CASE WHEN v_can_view_price THEN v.trigger_type END,
          'recordChangeReason', CASE WHEN v_can_view_price THEN v.record_change_reason END,
          'recordChangeNote', CASE WHEN v_can_view_price THEN v.record_change_note END,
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
        SELECT proposal_version_id, COUNT(*)::int AS doc_count
        FROM document_links
        WHERE project_id = p_project_id AND proposal_version_id IS NOT NULL
        GROUP BY proposal_version_id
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
        WHERE c.project_id = p_project_id AND c.direction = 'inbound' AND c.delivery_status='received' AND (v_can_view_price OR c.target_proposal_id IS NULL)
        GROUP BY c.invitation_id
      ) t
    ), '[]'::jsonb),

    'clarificationStats', COALESCE((
      SELECT jsonb_agg(jsonb_build_object('invitationId', invitation_id, 'totalCnt', total_cnt, 'openCnt', open_cnt))
      FROM (
        SELECT
          invitation_id,
          COUNT(*)::int AS total_cnt,
          SUM(CASE WHEN status NOT IN ('resolved', 'accepted_deviation') THEN 1 ELSE 0 END)::int AS open_cnt
        FROM clarifications
        WHERE project_id = p_project_id AND invitation_id IS NOT NULL
        GROUP BY invitation_id
      ) t
    ), '[]'::jsonb)
  );
END;
$$;

-- Retain the narrow 0038 completeness helper, including its trusted-caller check.
-- Do not disclose the existence of cancelled or price-protected inbound batches.
CREATE OR REPLACE FUNCTION v2_internal_correspondence_has_docs(p_project_id uuid, p_corr_id uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = workspace_your_app_schema, pg_catalog, pg_temp AS $$
  SELECT (v2_rls_is_trusted_service_caller() OR v2_rls_is_member(p_project_id))
    AND EXISTS (
      SELECT FROM document_links dl JOIN correspondence c ON c.id=dl.correspondence_id
      WHERE dl.project_id=p_project_id AND c.id=p_corr_id AND c.delivery_status<>'cancelled'
        AND (c.target_proposal_id IS NULL OR v2_rls_is_trusted_service_caller() OR v2_rls_can_view_price(p_project_id))
    )
$$;

CREATE OR REPLACE FUNCTION v2_qry_overview_bundle(p_project_id uuid, p_user_id text)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
AS $$
DECLARE
  v_access jsonb;
  v_proj projects%ROWTYPE;
BEGIN
  v_access := v2_resolve_project_access(p_project_id, p_user_id);
  IF v_access IS NULL THEN
    RETURN jsonb_build_object('notFound', true);
  END IF;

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
        AND (
          pi.parent_id IS NULL
          OR NOT EXISTS (
            SELECT 1 FROM project_items parent_pi
            WHERE parent_pi.id = pi.parent_id
              AND parent_pi.project_id = p_project_id
              AND parent_pi.status = 'active'
          )
        )
    ),
    'activeSubDemandItemCount', (
      SELECT COUNT(*)::int
      FROM project_items pi
      WHERE pi.project_id = p_project_id
        AND pi.status = 'active'
        AND pi.item_kind = 'demand'
        AND pi.parent_id IS NOT NULL
        AND EXISTS (
          SELECT 1 FROM project_items parent_pi
          WHERE parent_pi.id = pi.parent_id
            AND parent_pi.project_id = p_project_id
            AND parent_pi.status = 'active'
        )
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
        WHERE c.project_id = p_project_id AND c.direction = 'inbound' AND c.delivery_status='received'
          AND (c.target_proposal_id IS NULL OR (v_access->>'canViewPrice')::boolean)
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
          AND status NOT IN ('resolved', 'accepted_deviation')
        GROUP BY invitation_id
      ) t
    ), '[]'::jsonb),
    'projectLevelOpenClars', (
      SELECT COUNT(*)::int
      FROM clarifications
      WHERE project_id = p_project_id
        AND invitation_id IS NULL
        AND status NOT IN ('resolved', 'accepted_deviation')
    ),
    'validScenarioCount', (
      SELECT COUNT(*)::int
      FROM comparison_scenarios
      WHERE project_id = p_project_id AND is_combination_valid = true
    ),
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

CREATE OR REPLACE FUNCTION v2_qry_proposals_bundle(
  p_project_id uuid,
  p_user_id text,
  p_invitation_id uuid DEFAULT NULL,
  p_version_ids uuid[] DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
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
          'hasDraft', (p.draft_payload_json IS NOT NULL),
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
          'requestId', CASE WHEN v_can_view_price THEN v.request_id END,
          'previousVersionId', CASE WHEN v_can_view_price THEN v.previous_version_id END,
          'recordChangeReason', CASE WHEN v_can_view_price THEN v.record_change_reason END,
          'recordChangeNote', CASE WHEN v_can_view_price THEN v.record_change_note END,
          'supplierDocNo', CASE WHEN v_can_view_price THEN v.supplier_doc_no END,
          'triggerType', CASE WHEN v_can_view_price THEN v.trigger_type END,
          'basedOnScopeCorrespondenceId', v.based_on_scope_correspondence_id,
          'primaryCorrespondenceId', CASE WHEN v_can_view_price THEN v.primary_correspondence_id END,
          'quoteDate', v.quote_date,
          'validUntil', v.valid_until,
          'deliveryTerms', CASE WHEN v_can_view_price THEN v.delivery_terms END,
          'currency', v.currency,
          'minorUnit', v.minor_unit,
          'coverTotalMinor', CASE WHEN v_can_view_price AND v.cover_total_minor IS NOT NULL THEN v.cover_total_minor::text ELSE NULL END,
          'taxMode', v.tax_mode,
          'taxRate', v.tax_rate::text,
          'commercialTermsJson', CASE WHEN v_can_view_price THEN v.commercial_terms_json END,
          'commercialConditionsJson', CASE WHEN v_can_view_price THEN v.commercial_conditions_json END,
          'notes', CASE WHEN v_can_view_price THEN v.notes END,
          'createdAt', v._created_at
        ) ORDER BY v.supplier_version_no DESC, v.entry_revision DESC
      )
      FROM proposal_versions v
      WHERE v.id = ANY(v_ver_ids)
    ), '[]'::jsonb),

    'lines', COALESCE((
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
          'sourceDocumentId', ln.source_document_id,
          'sourcePageRef', ln.source_page_ref,
          'techNote', ln.tech_note,
          'supplierRequirements', CASE WHEN v_can_view_price THEN ln.supplier_requirements ELSE NULL END,
          'deviationNote', ln.deviation_note,
          'conditionNote', ln.condition_note,
          'deviationLevel', CASE WHEN v_can_view_price THEN v2_review_level(ln) ELSE ln.deviation_level END,
          'recordedLevel', ln.deviation_level,
          'confirmedUnit', CASE WHEN v_can_view_price THEN v2_review_unit(ln) END,
          'feeBindingMode', ln.fee_binding_mode,
          'requiredWithQuoteLineId', ln.required_with_quote_line_id
        ) ORDER BY ln.line_no ASC
      )
      FROM quote_lines ln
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

    'docLinks', CASE
      WHEN v_can_view_price THEN COALESCE((
        SELECT jsonb_agg(
          jsonb_build_object(
            'proposalVersionId', dl.proposal_version_id,
            'documentId', dl.document_id,
            'fileName', COALESCE(d.file_name, '原件'),
            'containsPrice', COALESCE(d.contains_price, false),
            'purposes', dl.link_purposes_json
          )
        )
        FROM document_links dl
        LEFT JOIN documents d ON d.id = dl.document_id
        WHERE dl.proposal_version_id = ANY(v_ver_ids)
      ), '[]'::jsonb)
      ELSE COALESCE((
        SELECT jsonb_agg(
          jsonb_build_object(
            'proposalVersionId', vid,
            'documentId', NULL,
            'fileName', NULL,
            'containsPrice', true,
            'purposes', p_elem
          )
        )
        FROM unnest(v_ver_ids) AS vid
        CROSS JOIN LATERAL jsonb_array_elements(v2_internal_version_doc_purposes(p_project_id, vid)) AS p_elem
      ), '[]'::jsonb)
    END
  );
END;
$$;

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
            'itemCode', COALESCE(sc.snapshot_item_code, pi.item_code, ''),
            'itemKind', COALESCE(pi.item_kind, 'demand'),
            'itemRequirementRevisionId', sc.item_requirement_revision_id,
            'revisionNo', COALESCE(sr.revision_no, 1),
            'snapshotName', COALESCE(sr.name, ''),
            'snapshotModelSpec', sr.model_spec,
            'snapshotQuantityRaw', sr.quantity_raw,
            'snapshotQuantityNum', sr.quantity_num::text,
            'snapshotUnit', sr.unit,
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
          'documentIds', COALESCE(cdl.doc_ids, '[]'::jsonb),
          'scopeItemCount', csc.cnt
        ) ORDER BY c.occurred_at DESC NULLS LAST, c._created_at DESC
      )
      FROM correspondence c
      LEFT JOIN (
        SELECT correspondence_id, jsonb_agg(document_id) AS doc_ids
        FROM document_links
        WHERE project_id = p_project_id AND correspondence_id IS NOT NULL
        GROUP BY correspondence_id
      ) cdl ON cdl.correspondence_id = c.id
      LEFT JOIN (
        SELECT correspondence_id, COUNT(*)::int AS cnt
        FROM scope_items
        WHERE project_id = p_project_id
        GROUP BY correspondence_id
      ) csc ON csc.correspondence_id = c.id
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
          'refs', COALESCE(crf.refs, '[]'::jsonb)
        ) ORDER BY cl._created_at DESC
      )
      FROM clarifications cl
      LEFT JOIN rfq_invitations inv ON inv.id = cl.invitation_id
      LEFT JOIN suppliers s ON s.id = inv.supplier_id
      LEFT JOIN (
        SELECT
          clarification_id,
          jsonb_agg(
            jsonb_build_object(
              'id', id,
              'refRole', ref_role,
              'projectItemId', project_item_id,
              'proposalVersionId', proposal_version_id,
              'correspondenceId', correspondence_id
            )
          ) AS refs
        FROM clarification_refs
        WHERE project_id = p_project_id
        GROUP BY clarification_id
      ) crf ON crf.clarification_id = cl.id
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
