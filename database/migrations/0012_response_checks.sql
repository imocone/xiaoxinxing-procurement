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
 RETURN v2_cmd_publish_proposal_version(p);
END $$;

CREATE OR REPLACE FUNCTION v2_guard_award_response() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER AS $$
BEGIN
 IF NOT EXISTS(SELECT 1 FROM document_links WHERE proposal_version_id=NEW.version_id AND link_purposes_json ? 'tech_agreement') THEN
   RAISE EXCEPTION 'LOCK_CONFLICT: 请先补齐本版技术协议';
 END IF;
 IF EXISTS(SELECT 1 FROM supplier_proposals WHERE latest_version_id=NEW.version_id AND draft_payload_json->>'publishMode'='new_supplier_version') THEN
   RAISE EXCEPTION 'LOCK_CONFLICT: 有待核对的新报价草稿';
 END IF;
 IF EXISTS(SELECT 1 FROM clarifications c WHERE c.invitation_id=NEW.invitation_id
    AND c.status NOT IN ('resolved','accepted_deviation') AND c.issue_type IN ('commercial','scope_gap','price_check')
    AND (NOT EXISTS(SELECT 1 FROM clarification_refs f WHERE f.clarification_id=c.id AND f.project_item_id IS NOT NULL)
    OR EXISTS(SELECT 1 FROM clarification_refs f,jsonb_array_elements(NEW.entries) e WHERE f.clarification_id=c.id AND f.project_item_id::text=e->>'itemId'))) THEN
   RAISE EXCEPTION 'LOCK_CONFLICT: 请先处理相关价格、商务或范围澄清';
 END IF;
 RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS guard_award_response ON purchase_awards;
CREATE TRIGGER guard_award_response BEFORE INSERT ON purchase_awards FOR EACH ROW EXECUTE FUNCTION v2_guard_award_response();

CREATE OR REPLACE FUNCTION v2_guard_issued_scope() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER AS $$
BEGIN
 IF NEW.current_scope_correspondence_id IS NULL THEN RETURN NEW; END IF;
 IF EXISTS(SELECT 1 FROM purchase_awards a JOIN rfq_rounds r ON r.project_id=a.project_id AND r.event_key=a.event_key
    WHERE r.id=NEW.round_id AND a.supplier_id=NEW.supplier_id AND a.withdrawn_at IS NULL)
 THEN RAISE EXCEPTION 'LOCK_CONFLICT: 该事项已锁定，须先处理原锁定结果'; END IF;
 RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS guard_issued_scope ON rfq_invitations;
CREATE TRIGGER guard_issued_scope BEFORE INSERT OR UPDATE OF current_scope_correspondence_id ON rfq_invitations FOR EACH ROW EXECUTE FUNCTION v2_guard_issued_scope();
