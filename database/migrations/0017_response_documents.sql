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
 RETURN v2_cmd_publish_proposal_version(p);
END $$;
