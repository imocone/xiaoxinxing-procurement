-- Permit equipment-level operating conditions. Only shared fields can go on the entire offer.
-- Preserves the command, access checks, write locks, idempotency, history and original values in 0022.
CREATE OR REPLACE FUNCTION v2_cmd_agreement_review(p jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER AS $$
DECLARE
 pid uuid:=(p->>'projectId')::uuid; iid uuid:=(p->>'invitationId')::uuid;
 vid uuid:=nullif(p->>'versionId','')::uuid; lid uuid:=nullif(p->>'lineId','')::uuid;
 idem text:=p->>'idempotencyKey'; op text:=p->>'action'; ctx jsonb:=p->'context';
 inv rfq_invitations%ROWTYPE; prev command_receipts%ROWTYPE;
 item jsonb:=p->'field'; pin jsonb; data jsonb; old_field jsonb; idx int; task uuid;
 result jsonb; suggestion text:=coalesce(p->>'suggestionId',ctx->>'suggestionId');
BEGIN
 SELECT * INTO inv FROM rfq_invitations WHERE id=iid AND project_id=pid FOR UPDATE;
 IF NOT FOUND OR nullif(trim(idem),'') IS NULL THEN RAISE EXCEPTION 'NOT_FOUND: 找不到询价'; END IF;
 SELECT * INTO prev FROM command_receipts WHERE project_id=pid AND command_type='agreement_review' AND idempotency_key=idem;
 IF FOUND THEN
   IF prev.payload_hash IS DISTINCT FROM p->>'payloadHash' THEN RAISE EXCEPTION 'IDEMPOTENCY_CONFLICT'; END IF;
   RETURN prev.response_json;
 END IF;
 IF v2_is_inquiry_locked(iid) OR inv.lock_version IS DISTINCT FROM (p->>'expectedLockVersion')::int
    OR EXISTS(SELECT 1 FROM rfq_invitations WHERE predecessor_invitation_id=iid
      AND current_scope_correspondence_id IS NOT NULL AND status NOT IN ('draft','declined'))
    OR (vid IS NULL AND (op<>'task' OR lid IS NOT NULL))
    OR (vid IS NOT NULL AND NOT EXISTS(SELECT 1 FROM supplier_proposals WHERE latest_version_id=vid AND invitation_id=iid AND status='active'))
    OR (lid IS NOT NULL AND NOT EXISTS(SELECT 1 FROM quote_lines WHERE id=lid AND proposal_version_id=vid))
 THEN RAISE EXCEPTION 'LOCK_CONFLICT: 请在当前轮最新报价操作，或刷新后再试'; END IF;
 FOR pin IN SELECT value FROM jsonb_array_elements(coalesce(ctx->'pins',item->'pins','[]')) LOOP
   IF NOT EXISTS(SELECT 1 FROM document_links dl LEFT JOIN correspondence c ON c.id=dl.correspondence_id
      LEFT JOIN review_previews rp ON rp.document_id=dl.document_id
      WHERE dl.document_id=(pin->>'documentId')::uuid AND dl.project_id=pid
      AND (dl.proposal_version_id=vid OR c.invitation_id=iid)
      AND (pin->>'page')::int BETWEEN 1 AND coalesce(rp.page_count,100000))
   THEN RAISE EXCEPTION 'INVALID_ATTACHMENT: 请核对原件和页码'; END IF;
 END LOOP;
 IF suggestion IS NOT NULL AND EXISTS(SELECT 1 FROM clarifications WHERE invitation_id=iid
    AND review_context->>'versionId'=vid::text AND review_context->>'lineId'=lid::text AND review_context->>'suggestionId'=suggestion)
 THEN RAISE EXCEPTION 'LOCK_CONFLICT: 这条建议已转为待办'; END IF;
 IF op='task' THEN
   IF nullif(trim(p->>'question'),'') IS NULL OR ctx->>'versionId' IS DISTINCT FROM coalesce(vid::text,'')
      OR nullif(ctx->>'lineId','') IS DISTINCT FROM lid::text THEN RAISE EXCEPTION 'INVALID_QUESTION'; END IF;
   INSERT INTO clarifications(project_id,invitation_id,issue_type,question,status,owner_user_id,owner_name,source_document_id,source_page_ref,review_context)
     VALUES(pid,iid,'technical',p->>'question','open',p->>'actorId',p->>'actorName',
       (ctx#>>'{pins,0,documentId}')::uuid,'P.'||(ctx#>>'{pins,0,page}'),ctx) RETURNING id INTO task;
   IF vid IS NOT NULL THEN
     INSERT INTO clarification_refs(project_id,invitation_id,clarification_id,ref_role,proposal_version_id)
       VALUES(pid,iid,task,'raised_on_version',vid);
     INSERT INTO clarification_refs(project_id,invitation_id,clarification_id,ref_role,project_item_id)
       SELECT pid,iid,task,'target_item',project_item_id FROM quote_line_items WHERE quote_line_id=lid;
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
       -- A legacy note is already displayed before the first saved extract.
       IF item->>'id' IN ('legacy-tech','legacy-supply','legacy-model','legacy-parts') THEN
         SELECT item||jsonb_build_object('history',jsonb_build_array(jsonb_build_object(
           'value',coalesce(nullif(CASE item->>'id' WHEN 'legacy-tech' THEN l.tech_note
             WHEN 'legacy-supply' THEN l.condition_note WHEN 'legacy-model' THEN l.supplier_spec_text END,''),'未写明'),
           'pins','[]'::jsonb,'at',current_timestamp,'by',p->>'actorName'))) INTO item
         FROM quote_lines l WHERE l.id=lid AND l.proposal_version_id=vid;
         IF NOT FOUND THEN RAISE EXCEPTION 'INVALID_FIELD'; END IF;
       END IF;
       data:=jsonb_set(data,'{fields}',(data->'fields')||item);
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
