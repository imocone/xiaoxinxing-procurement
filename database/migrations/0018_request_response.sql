-- Legacy quotations retain the original scope and receipt. No backfill by proximity.
ALTER TABLE correspondence ADD COLUMN IF NOT EXISTS request_id uuid,
 ADD COLUMN IF NOT EXISTS supplement_to uuid;
ALTER TABLE proposal_versions ADD COLUMN IF NOT EXISTS request_id uuid;
CREATE INDEX IF NOT EXISTS ix_correspondence_request ON correspondence(invitation_id,request_id);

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
  v_previous uuid;
  v_doc jsonb;
  v_clar_id uuid;
BEGIN
  PERFORM 1 FROM rfq_invitations WHERE id = v_inv_id AND project_id = v_project_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_FOUND: invitation not found';
  END IF;

  IF p_payload->>'idempotencyKey' IS NOT NULL THEN
    SELECT id INTO v_previous FROM correspondence WHERE invitation_id=v_inv_id AND idempotency_key=p_payload->>'idempotencyKey';
    IF FOUND THEN
      IF NOT EXISTS (SELECT 1 FROM correspondence WHERE id=v_previous AND payload_hash=p_payload->>'payloadHash') THEN
        RAISE EXCEPTION 'LOCK_CONFLICT: 登记内容已变化，请刷新核对';
      END IF;
      RETURN jsonb_build_object('ok',true,'correspondenceId',v_previous);
    END IF;
  END IF;
  IF (v_direction='inbound') IS DISTINCT FROM (v_event_type IN ('inbound_files','clarification_in'))
     OR v_event_type NOT IN ('inbound_files','clarification_in','follow_up','clarification_out')
     OR (v_direction='inbound') IS DISTINCT FROM (v_delivery_status='received') THEN
    RAISE EXCEPTION 'LOCK_CONFLICT: 请核对往来方向和类型';
  END IF;
  IF v_direction='inbound' THEN
    SELECT * INTO req FROM correspondence WHERE id=(p_payload->>'requestId')::uuid AND invitation_id=v_inv_id
      AND direction='outbound' AND delivery_status='notified'
      AND (event_type IN ('initial_rfq','scope_change','clarification_out') OR (event_type='follow_up' AND channel='phone'));
    IF NOT FOUND OR NOT EXISTS (SELECT 1 FROM correspondence c WHERE c.invitation_id=v_inv_id
      AND c.direction='outbound' AND c.delivery_status='notified' AND c.event_type IN ('initial_rfq','scope_change')
      AND coalesce(c.occurred_at,c._created_at)<=coalesce(req.occurred_at,req._created_at)) THEN
      RAISE EXCEPTION 'LOCK_CONFLICT: 请先登记本轮已发询价和对应的我方要求';
    END IF;
    IF coalesce(req.occurred_at,req._created_at)>coalesce((p_payload->>'occurredAt')::timestamptz,now()) THEN
      RAISE EXCEPTION 'LOCK_CONFLICT: 回复时间早于我方要求';
    END IF;
    IF EXISTS (SELECT 1 FROM correspondence c WHERE c.invitation_id=v_inv_id AND c.request_id=req.id)
       OR EXISTS (SELECT 1 FROM proposal_versions v WHERE v.invitation_id=v_inv_id
         AND coalesce(v.request_id,v.based_on_scope_correspondence_id)=req.id) THEN
      IF v_event_type<>'inbound_files' OR jsonb_array_length(coalesce(p_payload->'documentLinks','[]'))=0 OR NOT EXISTS (
        SELECT 1 FROM correspondence c WHERE c.invitation_id=v_inv_id AND c.id=(p_payload->>'supplementTo')::uuid
        AND c.direction='inbound' AND (c.request_id=req.id OR EXISTS (SELECT 1 FROM proposal_versions v
          WHERE v.primary_correspondence_id=c.id AND coalesce(v.request_id,v.based_on_scope_correspondence_id)=req.id))
      ) THEN RAISE EXCEPTION 'LOCK_CONFLICT: 此要求已有回复，重报请先登记新的我方要求，补件请选择原回复'; END IF;
    ELSIF p_payload->>'supplementTo' IS NOT NULL THEN
      RAISE EXCEPTION 'LOCK_CONFLICT: 未找到对应原回复';
    END IF;
    IF EXISTS (SELECT 1 FROM jsonb_array_elements_text(coalesce(p_payload->'answeredClarificationIds','[]')) x
      WHERE NOT EXISTS (SELECT 1 FROM clarification_refs r WHERE r.clarification_id=x::uuid AND r.correspondence_id=req.id AND r.ref_role='outbound_correspondence')) THEN
      RAISE EXCEPTION 'LOCK_CONFLICT: 澄清答复与我方要求不符';
    END IF;
  END IF;

  INSERT INTO correspondence (
    id, project_id, invitation_id, direction, event_type, delivery_status,
    request_id,supplement_to,idempotency_key,payload_hash,occurred_at, channel, actor_name, summary, detail_note
  ) VALUES (
    v_corr_id, v_project_id, v_inv_id, v_direction, v_event_type, v_delivery_status,
    req.id,(p_payload->>'supplementTo')::uuid,p_payload->>'idempotencyKey',p_payload->>'payloadHash',
    COALESCE(NULLIF(p_payload->>'occurredAt', '')::timestamptz, CURRENT_TIMESTAMP),
    COALESCE(NULLIF(p_payload->>'channel', ''), 'wechat'),
    NULLIF(p_payload->>'actorName', ''),
    p_payload->>'summary',
    NULLIF(p_payload->>'detailNote', '')
  );

  IF p_payload ? 'documentLinks' AND jsonb_typeof(p_payload->'documentLinks') = 'array' THEN
    FOR v_doc IN SELECT * FROM jsonb_array_elements(p_payload->'documentLinks') LOOP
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

  RETURN jsonb_build_object('ok', true, 'correspondenceId', v_corr_id);
END;
$$;


-- Enforce the same rule for imports and direct proposal commands.
CREATE OR REPLACE FUNCTION v2_check_response_request() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER AS $$
DECLARE
 req correspondence%ROWTYPE;
 receipt correspondence%ROWTYPE;
 prev proposal_versions%ROWTYPE;
 prior_time timestamptz;
BEGIN
 IF NEW.entry_revision>1 THEN
   SELECT * INTO STRICT prev FROM proposal_versions WHERE proposal_id=NEW.proposal_id
    AND supplier_version_no=NEW.supplier_version_no AND entry_revision=1;
   NEW.request_id:=prev.request_id;
   NEW.primary_correspondence_id:=prev.primary_correspondence_id;
   NEW.based_on_scope_correspondence_id:=prev.based_on_scope_correspondence_id;
   RETURN NEW;
 END IF;
 IF NEW.primary_correspondence_id IS NOT NULL THEN
   SELECT * INTO receipt FROM correspondence WHERE id=NEW.primary_correspondence_id AND invitation_id=NEW.invitation_id
    AND direction='inbound' AND delivery_status='received' AND supplement_to IS NULL;
   IF NOT FOUND OR receipt.request_id IS NULL THEN RAISE EXCEPTION 'LOCK_CONFLICT: 请先关联本轮我方要求和厂家来件'; END IF;
 END IF;
 NEW.request_id:=coalesce(receipt.request_id,NEW.based_on_scope_correspondence_id);
 SELECT * INTO req FROM correspondence WHERE id=NEW.request_id AND invitation_id=NEW.invitation_id
   AND direction='outbound' AND delivery_status='notified'
   AND (event_type IN ('initial_rfq','scope_change','clarification_out') OR (event_type='follow_up' AND channel='phone'));
 IF NOT FOUND OR NOT EXISTS (SELECT 1 FROM correspondence c WHERE c.id=NEW.based_on_scope_correspondence_id
   AND c.invitation_id=NEW.invitation_id AND c.direction='outbound' AND c.delivery_status='notified'
   AND c.event_type IN ('initial_rfq','scope_change') AND coalesce(c.occurred_at,c._created_at)<=coalesce(req.occurred_at,req._created_at))
   OR coalesce(req.occurred_at,req._created_at)>coalesce(receipt.occurred_at,now()) THEN
   RAISE EXCEPTION 'LOCK_CONFLICT: 请先登记本轮已发询价和对应的我方要求';
 END IF;
 SELECT * INTO prev FROM proposal_versions WHERE proposal_id=NEW.proposal_id AND entry_revision=1
   ORDER BY supplier_version_no DESC LIMIT 1;
 IF FOUND THEN
   SELECT coalesce(c.occurred_at,c._created_at) INTO prior_time FROM correspondence c WHERE c.id=prev.primary_correspondence_id;
   IF coalesce(req.occurred_at,req._created_at)<coalesce(prior_time,prev._created_at)
     OR EXISTS (SELECT 1 FROM proposal_versions v WHERE v.proposal_id=NEW.proposal_id
       AND coalesce(v.request_id,v.based_on_scope_correspondence_id)=req.id) THEN
     RAISE EXCEPTION 'LOCK_CONFLICT: 厂家重报前请先登记新的我方要求';
   END IF;
 END IF;
 RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER check_response_request BEFORE INSERT ON proposal_versions
 FOR EACH ROW EXECUTE FUNCTION v2_check_response_request();

-- Serialize supplier revisions with decisions, preserving the source of entry corrections.
CREATE OR REPLACE FUNCTION v2_cmd_publish_checked(p jsonb) RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER AS $$
DECLARE
 pid uuid:=(p->>'projectId')::uuid;
 sid uuid:=(p->>'proposalId')::uuid;
 inv rfq_invitations%ROWTYPE;
 sp supplier_proposals%ROWTYPE;
 oldv proposal_versions%ROWTYPE;
 doc jsonb;
 fresh text[]:='{}';
 purposes text[]:='{}';
 needs_both boolean;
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
 SELECT * INTO oldv FROM proposal_versions WHERE id=sp.latest_version_id;
 IF inv.current_scope_correspondence_id IS NULL OR inv.current_scope_correspondence_id IS DISTINCT FROM (p->>'basedOnScopeCorrespondenceId')::uuid THEN
   RAISE EXCEPTION 'LOCK_CONFLICT: 请核对已发询价范围';
 END IF;
 SELECT event_type='scope_change' AND oldv.based_on_scope_correspondence_id IS DISTINCT FROM c.id INTO needs_both
 FROM correspondence c WHERE c.id=inv.current_scope_correspondence_id;
 FOR doc IN SELECT value FROM jsonb_array_elements(p->'documentLinks') LOOP
   IF NOT EXISTS (SELECT 1 FROM documents d WHERE d.id=(doc->>'documentId')::uuid AND d.project_id=pid AND (d.supplier_id IS NULL OR d.supplier_id=inv.supplier_id)) THEN
     RAISE EXCEPTION 'LOCK_CONFLICT: 原件与项目或厂家不符';
   END IF;
   purposes:=purposes||ARRAY(SELECT jsonb_array_elements_text(doc->'purposes'));
   IF NOT EXISTS (SELECT 1 FROM document_links dl JOIN proposal_versions pv ON pv.id=dl.proposal_version_id
     WHERE dl.document_id=(doc->>'documentId')::uuid AND (pv.proposal_id=sid OR pv.invitation_id<>inv.id)) THEN
     fresh:=fresh||ARRAY(SELECT jsonb_array_elements_text(doc->'purposes'));
   END IF;
 END LOOP;
 IF needs_both AND NOT fresh @> ARRAY['quote','tech_agreement'] THEN
   RAISE EXCEPTION 'LOCK_CONFLICT: 修正范围后须补新报价及对应技术协议，请先暂存';
 ELSIF oldv.id IS NOT NULL AND (NOT fresh && ARRAY['quote','tech_agreement'] OR NOT purposes @> ARRAY['quote','tech_agreement']) THEN
   RAISE EXCEPTION 'LOCK_CONFLICT: 请补修正件并勾选仍有效的原件，未收齐可暂存';
 END IF;
 -- A new document must cover the specific part of the response that changed.
 IF oldv.id IS NOT NULL AND NOT ('quote'=ANY(fresh)) AND (
   oldv.currency IS DISTINCT FROM coalesce(p->>'currency','CNY')
   OR oldv.minor_unit IS DISTINCT FROM coalesce((p->>'minorUnit')::int,2)
   OR oldv.cover_total_minor IS DISTINCT FROM nullif(p->>'coverTotalMinor','')::bigint
   OR oldv.tax_rate IS DISTINCT FROM nullif(p->>'taxRate','')::numeric
   OR oldv.tax_mode IS DISTINCT FROM coalesce(p->>'taxMode','unknown')
   OR EXISTS (
     SELECT 1 FROM (SELECT * FROM quote_lines WHERE proposal_version_id=oldv.id) l
     FULL JOIN jsonb_array_elements(p->'lines') x ON l.line_no=(x->>'lineNo')::int
     WHERE l.id IS NULL OR x IS NULL OR
       (l.pricing_role,l.response_type,l.quantity_num,l.unit,l.unit_price_decimal,l.supplier_line_total_minor)
       IS DISTINCT FROM
       (x->>'pricingRole',x->>'responseType',nullif(x->>'quantityNum','')::numeric,nullif(x->>'unit',''),
        nullif(x->>'unitPriceDecimal','')::numeric,nullif(x->>'supplierLineTotalMinor','')::bigint)
   )
 ) THEN RAISE EXCEPTION 'LOCK_CONFLICT: 报价明细或金额有变化，请补新报价单'; END IF;
 IF oldv.id IS NOT NULL AND NOT ('tech_agreement'=ANY(fresh)) AND EXISTS (
   SELECT 1 FROM (SELECT * FROM quote_lines WHERE proposal_version_id=oldv.id) l
   FULL JOIN jsonb_array_elements(p->'lines') x ON l.line_no=(x->>'lineNo')::int
   WHERE (l.supplier_spec_text,l.tech_note) IS DISTINCT FROM
     (nullif(x->>'supplierSpecText',''),nullif(x->>'techNote',''))
 ) THEN RAISE EXCEPTION 'LOCK_CONFLICT: 厂家规格或技术说明有变化，请补新技术协议'; END IF;
 -- A manually entered response can have no separately uploaded files.
 IF p->>'primaryCorrespondenceId' IS NULL AND p->>'requestId' IS NOT NULL THEN
   doc:=v2_cmd_record_correspondence(jsonb_build_object('projectId',pid,'invitationId',inv.id,
     'requestId',p->>'requestId','direction','inbound','eventType','inbound_files','channel','other','summary','登记厂家报价'));
   p:=p||jsonb_build_object('primaryCorrespondenceId',doc->>'correspondenceId');
 END IF;
 IF p->>'primaryCorrespondenceId' IS NOT NULL AND NOT EXISTS (
   SELECT 1 FROM correspondence c WHERE c.id=(p->>'primaryCorrespondenceId')::uuid AND c.invitation_id=inv.id
     AND c.direction='inbound' AND c.request_id=(p->>'requestId')::uuid AND c.supplement_to IS NULL
 ) THEN RAISE EXCEPTION 'LOCK_CONFLICT: 来件与我方要求不符'; END IF;
 RETURN v2_cmd_publish_proposal_version(p);
END $$;
