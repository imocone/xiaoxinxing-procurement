-- 0032_clarification_channel_flex.sql
-- 1. Phone & WeChat clarifications allow optional attachments (images or documents); formal letters still require attachments.
-- 2. Agreement review task creation supports all three scope kinds (supplier / design_institute / internal_decision),
--    multi-line equipment anchoring (lineIds + itemIds + itemCodes), and source pins.
-- 3. Project-wide review task query includes standalone project-level tasks (invitation_id IS NULL) and itemCodes from refs.

CREATE OR REPLACE FUNCTION v2_cmd_clarification_action(p jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER AS $$
DECLARE
 pid uuid:=(p->>'projectId')::uuid;
 iid uuid:=(p->>'invitationId')::uuid;
 rid uuid:=(p->>'requestId')::uuid;
 cid uuid:=gen_random_uuid();
 op text:=p->>'action';
 mode text:=p->>'channel';
 msg text:=nullif(trim(p->>'summary'),'');
 idem text:=p->>'idempotencyKey';
 inv rfq_invitations%ROWTYPE;
 prev command_receipts%ROWTYPE;
 src correspondence%ROWTYPE;
 issue clarifications%ROWTYPE;
 ids uuid[]:='{}';
 x jsonb;
 docid uuid;
 doc_count int;
 result jsonb;
BEGIN
 SELECT * INTO inv FROM rfq_invitations WHERE id=iid AND project_id=pid FOR UPDATE;
 IF NOT FOUND OR nullif(trim(idem),'') IS NULL THEN RAISE EXCEPTION 'NOT_FOUND: 找不到询价'; END IF;
 SELECT * INTO prev FROM command_receipts WHERE project_id=pid AND command_type='clarify' AND idempotency_key=idem;
 IF FOUND THEN
   IF prev.payload_hash IS DISTINCT FROM p->>'payloadHash' THEN RAISE EXCEPTION 'IDEMPOTENCY_CONFLICT'; END IF;
   RETURN prev.response_json;
 END IF;
 IF v2_is_inquiry_locked(iid) OR inv.lock_version IS DISTINCT FROM (p->>'expectedLockVersion')::int THEN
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
     OR EXISTS(SELECT 1 FROM correspondence WHERE request_id=rid OR supplement_to=rid)
     OR EXISTS(SELECT 1 FROM proposal_versions WHERE primary_correspondence_id=rid OR request_id=rid)
     OR EXISTS(SELECT 1 FROM supplier_proposals WHERE invitation_id=iid AND draft_payload_json::text LIKE '%'||rid::text||'%')
     OR EXISTS(SELECT 1 FROM document_links dl JOIN document_links later ON later.document_id=dl.document_id
        WHERE dl.correspondence_id=rid AND later.id<>dl.id AND later.proposal_version_id IS NOT NULL)
     THEN RAISE EXCEPTION 'LOCK_CONFLICT: 这条记录已有后续引用或不支持撤销，请更正原记录'; END IF;
   FOR issue IN SELECT q.* FROM clarifications q JOIN clarification_refs f ON f.clarification_id=q.id
     WHERE f.correspondence_id=rid ORDER BY q.id FOR UPDATE OF q LOOP
     IF (src.direction='inbound' AND (issue.status<>'replied_pending_verify' AND (issue.status<>'resolved' OR issue.resolved_at IS DISTINCT FROM src.occurred_at)))
       OR (src.direction='outbound' AND issue.status<>'sent')
       OR EXISTS(SELECT 1 FROM clarification_refs f WHERE f.clarification_id=issue.id AND f.id IS NOT NULL
           AND f.correspondence_id<>rid AND f._created_at>src._created_at)
     THEN RAISE EXCEPTION 'LOCK_CONFLICT: 原待办已有后续处理'; END IF;
     UPDATE clarifications SET status=CASE WHEN src.direction='inbound' THEN 'sent' ELSE 'open' END,
       resolved_at=NULL,resolved_by=NULL,resolution_note=NULL,
       outbound_summary=CASE WHEN src.direction='inbound' THEN outbound_summary ELSE NULL END,
       supplier_reply_summary=NULL,review_context=review_context-'decision',lock_version=lock_version+1 WHERE id=issue.id;
   END LOOP;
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
       OR (op='reply' AND issue.status<>'sent')
       OR (op IN ('reply','supplement') AND NOT EXISTS(
         SELECT 1 FROM clarification_refs WHERE clarification_id=issue.id AND ref_role='outbound_correspondence' AND correspondence_id=rid))
       THEN RAISE EXCEPTION 'LOCK_CONFLICT: 待办已变化或不属于本次澄清'; END IF;
     ids:=array_append(ids,issue.id);
   END LOOP;
   IF op='verify' THEN
     IF cardinality(ids)=0 OR msg IS NULL OR coalesce(p->>'decision','') NOT IN ('satisfied','accepted','mistake','revise')
       THEN RAISE EXCEPTION 'INVALID_REASON: 请写明依据及处理结果'; END IF;
     cid:=ids[1];
     UPDATE clarifications SET status=CASE p->>'decision' WHEN 'revise' THEN 'open' WHEN 'accepted' THEN 'accepted_deviation' ELSE 'resolved' END,
       resolved_at=CASE WHEN p->>'decision'<>'revise' THEN current_timestamp END,
       resolved_by=CASE WHEN p->>'decision'<>'revise' THEN p->>'actorId' END,
       review_context=coalesce(review_context,'{}')||jsonb_build_object('decision',p->>'decision',
         'decisions',coalesce(review_context->'decisions','[]')||jsonb_build_array(jsonb_build_object(
         'by',p->>'actorId','at',current_timestamp,'note',msg,'decision',p->>'decision'))),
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
        OR (mode IN ('phone','wechat') AND msg IS NULL AND doc_count=0)
       THEN RAISE EXCEPTION 'INVALID_CHANNEL: 电话或微信请填写沟通要点或上传附件，正式发函必须上传实际文件'; END IF;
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
     ELSIF op='reply' AND p->>'decision'='pending' THEN
       UPDATE clarifications SET status='replied_pending_verify',supplier_reply_summary=msg,
         resolution_note=NULL,resolved_at=NULL,resolved_by=NULL,lock_version=lock_version+1 WHERE id=ANY(ids);
     ELSIF op='reply' THEN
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
 item jsonb:=p->'field'; pin jsonb; data jsonb; old_field jsonb; idx int; task uuid;
 result jsonb; suggestion text:=coalesce(p->>'suggestionId',ctx->>'suggestionId');
 scope_kind text:=coalesce(nullif(trim(p->>'scopeKind'),''),'supplier');
 issue_type text;
 target_lids uuid[]:='{}';
 elem text;
 resolved_item_ids jsonb;
 resolved_item_codes jsonb;
 final_ctx jsonb;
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
 IF v2_is_inquiry_locked(iid) OR inv.lock_version IS DISTINCT FROM (p->>'expectedLockVersion')::int
    OR EXISTS(SELECT 1 FROM rfq_invitations WHERE predecessor_invitation_id=iid
      AND current_scope_correspondence_id IS NOT NULL AND status NOT IN ('draft','declined'))
    OR (vid IS NULL AND (op<>'task' OR lid IS NOT NULL OR cardinality(target_lids)>0))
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
      AND (dl.proposal_version_id=vid OR c.invitation_id=iid)
      AND (pin->>'page')::int BETWEEN 1 AND coalesce(rp.page_count,100000))
   THEN RAISE EXCEPTION 'INVALID_ATTACHMENT: 请核对原件和页码'; END IF;
 END LOOP;
 IF suggestion IS NOT NULL AND EXISTS(SELECT 1 FROM clarifications WHERE invitation_id=iid
    AND review_context->>'versionId'=vid::text AND review_context->>'lineId'=lid::text AND review_context->>'suggestionId'=suggestion)
 THEN RAISE EXCEPTION 'LOCK_CONFLICT: 这条建议已转为待办'; END IF;
 IF op='task' THEN
   IF nullif(trim(p->>'question'),'') IS NULL OR ctx->>'versionId' IS DISTINCT FROM coalesce(vid::text,'')
      OR (cardinality(target_lids)=0 AND nullif(ctx->>'lineId','') IS NOT NULL)
      OR (cardinality(target_lids)>0 AND nullif(ctx->>'lineId','') IS NOT NULL AND nullif(ctx->>'lineId','')::uuid<>lid) THEN
      RAISE EXCEPTION 'INVALID_QUESTION';
   END IF;
   issue_type:=CASE scope_kind WHEN 'design_institute' THEN 'design_verify' WHEN 'internal_decision' THEN 'owner_decision' ELSE 'technical' END;
   final_ctx:=ctx;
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
   IF scope_kind<>'supplier' AND NOT (final_ctx ? 'kind') THEN
     final_ctx:=final_ctx || jsonb_build_object('kind','internal');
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

CREATE OR REPLACE FUNCTION v2_qry_review_tasks(pid uuid,iid uuid)
RETURNS jsonb LANGUAGE sql STABLE SECURITY INVOKER AS $$
 SELECT coalesce(jsonb_agg(jsonb_build_object(
   'id',q.id,'projectId',pid,'invitationId',q.invitation_id,'supplierId',coalesce(i.supplier_id::text,''),'roundNo',coalesce(r.round_no,0),
   'supplierName',coalesce(nullif(s.short_name,''),s.name,'项目独立'),'device',coalesce(l.supplier_spec_text,l.supplier_item_name,''),
   'context',q.review_context,'status',q.status,'question',q.question,'scopeKind',q.scope_kind,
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
$$;
