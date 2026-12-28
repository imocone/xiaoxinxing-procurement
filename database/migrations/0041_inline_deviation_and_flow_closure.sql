-- 0041_inline_deviation_and_flow_closure.sql
-- 1. 升级 v2_cmd_agreement_review：支持原位修改「待处理（open）」偏差的问题文字、责任归属与问题性质（偏差/待澄清/内部），锁定态禁止私改。
-- 2. 升级 v2_cmd_clarification_action：
--    - verify 支持可选附带核实渠道（phone/wechat/letter）与凭证附件（如微信核实截图），落入 document_links(clarification_id) 与 decisions 留痕；
--    - undo 对尚未收到厂家回函的已发澄清（含仅补传过内部 follow_up 凭证但无回函/无新版引用的场景）允许干净整轮撤销并全部解锁。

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
 IF v2_is_inquiry_locked(iid) OR inv.lock_version IS DISTINCT FROM (p->>'expectedLockVersion')::int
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
      AND (dl.proposal_version_id=vid OR c.invitation_id=iid)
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
     IF (src.direction='inbound' AND (issue.status<>'replied_pending_verify' AND (issue.status<>'resolved' OR issue.resolved_at IS DISTINCT FROM src.occurred_at)))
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
       OR (op='reply' AND issue.status<>'sent')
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

-- 3. 升级 v2_cmd_adjusted_round：支持在第 2/N 轮自定义增删设备的同时，允许对原询继承设备选择保留上轮修订号或升级至最新修订号。
CREATE OR REPLACE FUNCTION v2_cmd_adjusted_round(p jsonb) RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER AS $$
DECLARE
 pid uuid:=(p->>'projectId')::uuid;
 invite rfq_invitations%ROWTYPE;
 c correspondence%ROWTYPE;
 output jsonb;
 next_items jsonb;
 item jsonb;
 src jsonb;
 req_rev uuid;
BEGIN
 IF NOT EXISTS(SELECT 1 FROM jsonb_array_elements(p->'entries') e WHERE e ? 'adjustedItems') THEN
   RETURN v2_cmd_open_next_round(p);
 END IF;
 output:=v2_cmd_open_next_round(p||jsonb_build_object('notifyImmediately',false));
 IF (output->>'replayed')::boolean THEN RETURN output; END IF;
 FOR invite IN SELECT * FROM rfq_invitations WHERE project_id=pid AND id IN (SELECT value::uuid FROM jsonb_array_elements_text(output->'invitationIds')) LOOP
   SELECT * INTO STRICT c FROM correspondence WHERE invitation_id=invite.id AND delivery_status='pending_notify';
   SELECT e INTO STRICT src FROM jsonb_array_elements(p->'entries') e WHERE e->>'sourceInvitationId'=invite.predecessor_invitation_id::text;
   next_items:=coalesce(src->'adjustedItems',c.pending_scope_payload_json->'upsertItems');
   IF coalesce(jsonb_array_length(next_items),0)=0 THEN RAISE EXCEPTION 'LOCK_CONFLICT: 新一轮询价范围不能为空'; END IF;
   FOR item IN SELECT value FROM jsonb_array_elements(next_items) LOOP
     req_rev:=nullif(trim(coalesce(item->>'itemRequirementRevisionId','')),'')::uuid;
     IF NOT EXISTS(
       SELECT 1 FROM project_items i
       WHERE i.project_id=pid AND i.id=(item->>'projectItemId')::uuid AND i.item_kind='demand'
         AND (
           (i.status='active' AND (req_rev IS NULL OR i.current_revision_id=req_rev))
           OR (
             req_rev IS NOT NULL AND invite.copied_from_scope_id IS NOT NULL AND EXISTS(
               SELECT 1 FROM scope_items prev_si
               WHERE prev_si.correspondence_id=invite.copied_from_scope_id
                 AND prev_si.project_item_id=i.id
                 AND prev_si.item_requirement_revision_id=req_rev
             )
           )
         )
       FOR UPDATE
     ) THEN
       RAISE EXCEPTION 'LOCK_CONFLICT: 设备需求已变化，请重新核对';
     END IF;
   END LOOP;
   IF (p->>'notifyImmediately')::boolean THEN
     PERFORM v2_cmd_issue_scope(jsonb_build_object('projectId',pid,'invitationId',invite.id,'expectedLockVersion',invite.lock_version,
       'draftCorrespondenceId',c.id,'upsertItems',next_items,'removeItemIds','[]'::jsonb,'summary',coalesce(p->>'summary','新一轮询价'),
       'detailNote',p->>'notes','occurredAt',p->>'occurredAt','actorName',p->>'actorName','channel',p->>'channel'));
   ELSE
     UPDATE correspondence SET pending_scope_payload_json=jsonb_set(pending_scope_payload_json,'{upsertItems}',next_items) WHERE id=c.id;
   END IF;
 END LOOP;
 RETURN output;
END $$;

-- 4. 升级 v2_cmd_create_rfq_and_invite：支持显式传入 occurredAt 记录历史真实发函时间。
CREATE OR REPLACE FUNCTION v2_cmd_create_rfq_and_invite(p_payload jsonb)
RETURNS jsonb
LANGUAGE plpgsql
AS $$
DECLARE
  v_project_id uuid := (p_payload->>'projectId')::uuid;
  v_event_key varchar(80) := p_payload->>'eventKey';
  v_title varchar(200) := p_payload->>'title';
  v_round_no int := COALESCE((p_payload->>'roundNo')::int, 1);
  v_source_pkg_id uuid := NULLIF(p_payload->>'sourcePackageId', '')::uuid;
  v_notify boolean := COALESCE((p_payload->>'notifyImmediately')::boolean, true);
  v_occurred_at timestamptz := COALESCE(NULLIF(p_payload->>'occurredAt', '')::timestamptz, CURRENT_TIMESTAMP);
  v_channel varchar(32) := COALESCE(NULLIF(p_payload->>'channel', ''), 'wechat');
  v_due_date varchar(32) := NULLIF(p_payload->>'dueDate', '');
  v_owner_user_id varchar(128) := NULLIF(p_payload->>'ownerUserId', '');
  v_owner_name varchar(120) := NULLIF(p_payload->>'ownerName', '');
  v_summary text := NULLIF(p_payload->>'summary', '');
  v_detail_note text := NULLIF(p_payload->>'detailNote', '');
  v_idem_key varchar(128) := NULLIF(p_payload->>'idempotencyKey', '');
  v_payload_hash varchar(64) := COALESCE(NULLIF(p_payload->>'payloadHash', ''), '');
  v_receipt record;
  v_proj_lock uuid;
  v_round_id uuid;
  v_sup_id uuid;
  v_ps record;
  v_inv_id uuid;
  v_corr_id uuid;
  v_entry jsonb;
  v_item_id uuid;
  v_rev_id uuid;
  v_pkg_id uuid;
  v_pkg_name varchar(160);
  v_doc jsonb;
  v_resolved_items jsonb := '[]'::jsonb;
  v_item_count int := 0;
  v_created_inv_ids uuid[] := ARRAY[]::uuid[];
  v_resp jsonb;
BEGIN
  SELECT id INTO v_proj_lock FROM projects WHERE id = v_project_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_FOUND: project not found';
  END IF;

  IF v_idem_key IS NOT NULL THEN
    SELECT payload_hash, response_json INTO v_receipt
    FROM command_receipts
    WHERE project_id = v_project_id AND command_type = 'create_rfq_and_invite' AND idempotency_key = v_idem_key;
    IF FOUND THEN
      IF v_payload_hash <> '' AND v_receipt.payload_hash <> '' AND v_receipt.payload_hash <> v_payload_hash THEN
        RAISE EXCEPTION 'IDEMPOTENCY_CONFLICT: same idempotencyKey with different payload';
      END IF;
      RETURN v_receipt.response_json || jsonb_build_object('replayed', true);
    END IF;
  END IF;

  IF p_payload ? 'initialItems' AND jsonb_typeof(p_payload->'initialItems') = 'array' THEN
    FOR v_entry IN SELECT * FROM jsonb_array_elements(p_payload->'initialItems') LOOP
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
      v_resolved_items := v_resolved_items || jsonb_build_array(
        jsonb_build_object(
          'projectItemId', v_item_id,
          'itemRequirementRevisionId', v_rev_id,
          'sourcePackageId', v_pkg_id,
          'sourcePackageName', v_pkg_name
        )
      );
      v_item_count := v_item_count + 1;
    END LOOP;
  END IF;

  SELECT id INTO v_round_id
  FROM rfq_rounds
  WHERE project_id = v_project_id AND event_key = v_event_key AND round_no = v_round_no;

  IF NOT FOUND THEN
    v_round_id := gen_random_uuid();
    INSERT INTO rfq_rounds (id, project_id, event_key, title, round_no, source_package_id, status)
    VALUES (v_round_id, v_project_id, v_event_key, v_title, v_round_no, v_source_pkg_id, 'active');
  END IF;

  FOR v_sup_id IN
    SELECT DISTINCT elem::uuid
    FROM jsonb_array_elements_text(p_payload->'supplierIds') AS elem
    ORDER BY elem::uuid
  LOOP
    INSERT INTO project_suppliers (project_id, supplier_id, owner_user_id, owner_name)
    VALUES (v_project_id, v_sup_id, v_owner_user_id, v_owner_name)
    ON CONFLICT (project_id, supplier_id) DO NOTHING;

    SELECT * INTO v_ps FROM project_suppliers
    WHERE project_id = v_project_id AND supplier_id = v_sup_id FOR UPDATE;
    IF v_ps.participation_status = 'excluded' THEN
      RAISE EXCEPTION 'SUPPLIER_EXCLUDED: supplier % is excluded from this project; restore first', v_sup_id;
    END IF;

    INSERT INTO rfq_event_suppliers (project_id, event_key, supplier_id, stage)
    VALUES (v_project_id, v_event_key, v_sup_id, 'active')
    ON CONFLICT (project_id, event_key, supplier_id) DO NOTHING;

    SELECT id INTO v_inv_id
    FROM rfq_invitations
    WHERE round_id = v_round_id AND supplier_id = v_sup_id;

    IF NOT FOUND THEN
      v_inv_id := gen_random_uuid();
      INSERT INTO rfq_invitations (
        id, project_id, round_id, supplier_id, owner_user_id, owner_name, due_date, status
      ) VALUES (
        v_inv_id, v_project_id, v_round_id, v_sup_id, v_owner_user_id, v_owner_name, v_due_date, 'draft'
      );

      IF v_item_count > 0 THEN
        v_corr_id := gen_random_uuid();
        IF v_notify THEN
          INSERT INTO correspondence (
            id, project_id, invitation_id, direction, event_type, delivery_status,
            occurred_at, channel, actor_name, summary, detail_note
          ) VALUES (
            v_corr_id, v_project_id, v_inv_id, 'outbound', 'initial_rfq', 'notified',
            v_occurred_at, v_channel, v_owner_name,
            COALESCE(v_summary, format('首次发出询价（%s 项）', v_item_count)),
            v_detail_note
          );

          FOR v_entry IN SELECT * FROM jsonb_array_elements(v_resolved_items) LOOP
            INSERT INTO scope_items (
              project_id, invitation_id, correspondence_id, project_item_id,
              item_requirement_revision_id, source_package_id, source_package_name, change_kind
            ) VALUES (
              v_project_id, v_inv_id, v_corr_id,
              (v_entry->>'projectItemId')::uuid,
              (v_entry->>'itemRequirementRevisionId')::uuid,
              NULLIF(v_entry->>'sourcePackageId', '')::uuid,
              NULLIF(v_entry->>'sourcePackageName', ''),
              'initial'
            ) ON CONFLICT (correspondence_id, project_item_id) DO NOTHING;
          END LOOP;

          UPDATE rfq_invitations
          SET current_scope_correspondence_id = v_corr_id, status = 'sent_waiting', lock_version = lock_version + 1
          WHERE id = v_inv_id;
        ELSE
          INSERT INTO correspondence (
            id, project_id, invitation_id, direction, event_type, delivery_status,
            pending_scope_payload_json, channel, actor_name, summary, detail_note
          ) VALUES (
            v_corr_id, v_project_id, v_inv_id, 'outbound', 'initial_rfq', 'pending_notify',
            jsonb_build_object(
              'expectedPrevScopeId', NULL,
              'upsertItems', v_resolved_items,
              'removeItemIds', '[]'::jsonb
            ),
            v_channel, v_owner_name,
            COALESCE(v_summary, format('待发询价草稿（%s 项）', v_item_count)),
            v_detail_note
          );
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
      END IF;
    END IF;

    v_created_inv_ids := array_append(v_created_inv_ids, v_inv_id);
  END LOOP;

  v_resp := jsonb_build_object(
    'ok', true,
    'replayed', false,
    'roundId', v_round_id,
    'roundNo', v_round_no,
    'invitationIds', to_jsonb(v_created_inv_ids)
  );

  IF v_idem_key IS NOT NULL THEN
    INSERT INTO command_receipts (project_id, command_type, idempotency_key, payload_hash, response_json)
    VALUES (v_project_id, 'create_rfq_and_invite', v_idem_key, v_payload_hash, v_resp);
  END IF;

  RETURN v_resp;
END;
$$;
