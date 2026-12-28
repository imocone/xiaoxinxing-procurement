-- A cited reply can no longer be withdrawn as an unreferenced mistake.
CREATE OR REPLACE FUNCTION v2_guard_review_evidence() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER AS $$
BEGIN
 IF OLD.correspondence_id IS NOT NULL AND EXISTS(
   SELECT 1 FROM correspondence c JOIN command_receipts r ON r.project_id=c.project_id
     AND r.command_type='clarify' AND r.idempotency_key=c.idempotency_key
   WHERE c.id=OLD.correspondence_id AND c.event_type='clarification_in')
 AND (EXISTS(SELECT 1 FROM agreement_reviews WHERE project_id=OLD.project_id AND sheet::text LIKE '%'||OLD.document_id::text||'%')
   OR EXISTS(SELECT 1 FROM clarifications WHERE project_id=OLD.project_id AND review_context::text LIKE '%'||OLD.document_id::text||'%'))
 THEN RAISE EXCEPTION 'LOCK_CONFLICT: 回件已被摘录或待办引用，请保留依据'; END IF;
 RETURN OLD;
END $$;
CREATE OR REPLACE TRIGGER guard_review_evidence BEFORE DELETE ON document_links FOR EACH ROW EXECUTE FUNCTION v2_guard_review_evidence();
