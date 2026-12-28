-- Publish the quote, its supplier row crosswalk and evidence together. No changes to older versions.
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
BEGIN
 SELECT i.* INTO STRICT inv FROM rfq_invitations i JOIN supplier_proposals s ON s.invitation_id=i.id
 WHERE s.id=sid AND i.project_id=pid FOR UPDATE OF i;
 SELECT * INTO STRICT prop FROM supplier_proposals WHERE id=sid AND project_id=pid FOR UPDATE;
 IF EXISTS(SELECT 1 FROM proposal_versions WHERE proposal_id=sid AND idempotency_key=p->>'idempotencyKey') THEN
   RETURN v2_cmd_publish_with_specs(p);
 END IF;
 IF inv.lock_version IS DISTINCT FROM (pack->>'invitationLock')::integer
    OR v2_is_inquiry_locked(inv.id) OR prop.draft_payload_json IS NOT NULL OR prop.status<>'active'
    OR (p->>'publishMode'='internal_revision' AND (prop.latest_version_id IS NULL OR
       prop.latest_version_id IS DISTINCT FROM (p->>'baseVersionId')::uuid)) THEN
   RAISE EXCEPTION 'LOCK_CONFLICT: 询价有更新、草稿或已锁定，请重新核对';
 END IF;
 IF NOT EXISTS(SELECT 1 FROM correspondence c WHERE c.id=(p->>'primaryCorrespondenceId')::uuid
   AND c.invitation_id=inv.id AND c.direction='inbound' AND c.delivery_status='received'
   AND (c.request_id IS NULL OR c.request_id=coalesce((p->>'requestId')::uuid,(p->>'basedOnScopeCorrespondenceId')::uuid))) THEN
   RAISE EXCEPTION 'LOCK_CONFLICT: 缺少对应的厂家来件';
 END IF;
 -- Preserve printed identity. A documented review must bind both revisions.
 IF NOT EXISTS(SELECT 1 FROM correspondence WHERE invitation_id=inv.id AND direction='outbound'
    AND delivery_status='notified' AND id=(p->>'basedOnScopeCorrespondenceId')::uuid)
    OR (p->>'publishMode'='internal_revision' AND NOT EXISTS(SELECT 1 FROM proposal_versions v
      WHERE v.id=prop.latest_version_id AND v.based_on_scope_correspondence_id=(p->>'basedOnScopeCorrespondenceId')::uuid))
 THEN RAISE EXCEPTION 'LOCK_CONFLICT: 发函快照不匹配'; END IF;
 IF EXISTS(
   SELECT 1 FROM jsonb_array_elements(pack->'origins') o
   JOIN jsonb_array_elements(p->'lines') l ON l->>'lineNo'=o->>'lineNo'
   LEFT JOIN project_items pi ON pi.project_id=pid AND pi.id=(l#>>'{itemLinks,0,projectItemId}')::uuid
   LEFT JOIN scope_items si ON si.correspondence_id=(p->>'basedOnScopeCorrespondenceId')::uuid AND si.project_item_id=pi.id
   WHERE o->>'kind' IN ('matched','reviewed','allocated','zero','reference') AND (
     si.id IS NULL OR pi.item_code IS DISTINCT FROM regexp_replace(coalesce(o#>>'{review,code}',o#>>'{allocation,code}',o#>>'{supplement,code}',o->>'code'),'[[:space:]]','','g')
     OR (o->>'kind'='reviewed' AND (si.item_requirement_revision_id IS DISTINCT FROM (o#>>'{review,sentRevisionId}')::uuid
       OR pi.current_revision_id IS DISTINCT FROM (o#>>'{review,currentRevisionId}')::uuid))
     OR (l->>'deviationLevel'='major_deviation' AND si.item_requirement_revision_id IS DISTINCT FROM (o#>>'{difference,revisionId}')::uuid))
 ) THEN RAISE EXCEPTION 'LOCK_CONFLICT: 厂家原编号、发函修订与设备不一致'; END IF;
 IF EXISTS(SELECT 1 FROM jsonb_array_elements(pack->'origins') o
   JOIN project_items pi ON pi.project_id=pid AND pi.item_code=regexp_replace(coalesce(o->>'code',o#>>'{supplement,code}'),'[[:space:]]','','g')
   JOIN scope_items si ON si.project_item_id=pi.id AND si.correspondence_id=(p->>'basedOnScopeCorrespondenceId')::uuid
   WHERE o->>'kind' IN ('extra','previous','fee','allocated','reviewed'))
 THEN RAISE EXCEPTION 'LOCK_CONFLICT: 已有完整发函编号，不能丢弃设备对应关系'; END IF;
 FOR item IN SELECT value FROM jsonb_array_elements(pack->'documents') LOOP
   SELECT * INTO doc FROM documents WHERE project_id=pid AND id=(item->>'id')::uuid FOR SHARE;
   IF NOT FOUND OR doc.contains_price IS NOT TRUE OR doc.content_sha256 IS DISTINCT FROM item->>'sha256'
     OR (doc.supplier_id IS NOT NULL AND doc.supplier_id<>inv.supplier_id)
     OR NOT EXISTS(SELECT 1 FROM document_links dl JOIN correspondence c ON dl.correspondence_id=c.id
        WHERE dl.document_id=doc.id AND c.invitation_id=inv.id AND c.delivery_status='received'
        AND (c.id=(p->>'primaryCorrespondenceId')::uuid OR c.supplement_to=(p->>'primaryCorrespondenceId')::uuid))
     OR (lower(doc.file_ext) IN ('doc','docx') AND (item->>'pages')::integer>0 AND NOT EXISTS(
        SELECT 1 FROM review_previews rp WHERE rp.document_id=doc.id AND rp.source_sha256=doc.content_sha256
        AND rp.page_count=(item->>'pages')::integer)) THEN
       RAISE EXCEPTION 'LOCK_CONFLICT: 原件、来件关联或分页副本与核对清单不一致';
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
     'fields',(SELECT jsonb_agg((f-'lineNo')||jsonb_build_object('lineId',coalesce(mapped->>(f->>'lineNo'),''))) FROM jsonb_array_elements(pack->'fields') f),
     'suggestions',coalesce((SELECT jsonb_agg((s-'lineNo')||jsonb_build_object('lineId',mapped->>(s->>'lineNo'))) FROM jsonb_array_elements(pack->'suggestions') s),'[]'::jsonb)
   );
   IF preview THEN RAISE SQLSTATE 'ZP001'; END IF;
 EXCEPTION WHEN SQLSTATE 'ZP001' THEN
   RETURN (result-'versionId')||jsonb_build_object('preview',true);
 END;
 RETURN result;
END $$;
