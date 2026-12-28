-- Performance-based receipt. Evidence and issues travel with each quotation.
CREATE INDEX IF NOT EXISTS ix_procurement_issue ON clarifications(invitation_id,(review_context->>'proposalId'),(review_context->>'issueKey'));
CREATE OR REPLACE FUNCTION v2_qry_review_tasks(pid uuid,iid uuid)
RETURNS jsonb LANGUAGE sql STABLE SECURITY INVOKER AS $$
 SELECT coalesce(jsonb_agg(jsonb_build_object(
   'id',q.id,'projectId',pid,'invitationId',i.id,'supplierId',i.supplier_id,'roundNo',r.round_no,
   'supplierName',coalesce(nullif(s.short_name,''),s.name),'device',coalesce(l.supplier_spec_text,l.supplier_item_name,''),
   'context',q.review_context,'status',q.status,'question',q.question,'scopeKind',q.scope_kind,
   'issueType',q.issue_type,'lockVersion',q.lock_version,'createdAt',q._created_at,'resolvedAt',q.resolved_at,
   'resolutionNote',q.resolution_note,'outboundSummary',q.outbound_summary,'supplierReplySummary',q.supplier_reply_summary,
   'sourceDocumentId',q.source_document_id,'sourcePageRef',q.source_page_ref,
   'refs',coalesce((select jsonb_agg(jsonb_build_object('id',f.id,'refRole',f.ref_role,
     'correspondenceId',f.correspondence_id,'proposalVersionId',f.proposal_version_id,'projectItemId',f.project_item_id))
     from clarification_refs f where f.clarification_id=q.id),'[]')) order by q._created_at desc),'[]')
 FROM clarifications q JOIN rfq_invitations i ON i.id=q.invitation_id
 JOIN rfq_rounds r ON r.id=i.round_id JOIN suppliers s ON s.id=i.supplier_id
 LEFT JOIN quote_lines l ON l.id=nullif(q.review_context->>'lineId','')::uuid
 WHERE q.project_id=pid AND (iid IS NULL OR i.id=iid) AND (q.scope_kind='supplier' OR q.review_context ? 'issueKey')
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
BEGIN
 SELECT i.* INTO STRICT inv FROM rfq_invitations i JOIN supplier_proposals s ON s.invitation_id=i.id
 WHERE s.id=sid AND i.project_id=pid FOR UPDATE OF i;
 SELECT * INTO STRICT prop FROM supplier_proposals WHERE id=sid AND project_id=pid FOR UPDATE;
 IF EXISTS(SELECT 1 FROM proposal_versions WHERE proposal_id=sid AND idempotency_key=p->>'idempotencyKey') THEN
   result:=v2_cmd_publish_with_specs(p);
   RETURN result||jsonb_build_object('issueTasks',coalesce((SELECT sheet->'issueTasks' FROM agreement_reviews WHERE version_id=(result->>'versionId')::uuid),'{}'::jsonb));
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
   FOR item IN SELECT value FROM jsonb_array_elements(pack->'issues') LOOP
     SELECT coalesce(jsonb_agg(mapped->n ORDER BY ord),'[]') INTO lines
       FROM jsonb_array_elements_text(item->'lineNos') WITH ORDINALITY x(n,ord);
     IF EXISTS(SELECT 1 FROM jsonb_array_elements(lines) x WHERE x='null'::jsonb)
       OR tasks ? (item->>'issueKey') THEN RAISE EXCEPTION 'LOCK_CONFLICT: 报价行或问题重复'; END IF;
     SELECT coalesce(jsonb_agg(pi.id ORDER BY pi.item_code),'[]'),coalesce(jsonb_agg(pi.item_code ORDER BY pi.item_code),'[]')
     INTO affected,codes
     FROM project_items pi JOIN scope_items si ON si.project_item_id=pi.id
     WHERE pi.project_id=pid AND si.correspondence_id=(p->>'basedOnScopeCorrespondenceId')::uuid
       AND item->'itemIds' ? pi.id::text;
     IF jsonb_array_length(affected)<>jsonb_array_length(item->'itemIds')
        THEN RAISE EXCEPTION 'LOCK_CONFLICT: 问题涉及非本轮发函设备'; END IF;
     ctx:=(item-'lineNos'-'question')||jsonb_build_object('proposalId',sid,'versionId',vid,
       'itemCodes',codes,'lineIds',lines,'lineId',lines->0);
     SELECT * INTO old FROM clarifications WHERE project_id=pid AND invitation_id=inv.id
       AND review_context->>'proposalId'=sid::text AND review_context->>'issueKey'=item->>'issueKey'
       ORDER BY _created_at DESC LIMIT 1 FOR UPDATE;
     IF FOUND AND old.status NOT IN ('resolved','accepted_deviation') THEN
       IF (old.scope_kind='supplier')<>(item->>'kind'<>'internal') OR old.review_context->'itemCodes'<>codes THEN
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
       VALUES(pid,inv.id,CASE WHEN item->>'kind'='internal' THEN 'internal_decision' ELSE 'supplier' END,
         CASE WHEN item->>'kind'='internal' THEN 'owner_decision' ELSE 'technical' END,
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
     IF mode IS NULL OR mode NOT IN ('phone','wechat','letter') OR (mode='phone' AND msg IS NULL)
        OR (mode<>'phone' AND coalesce(jsonb_array_length(p->'documentIds'),0)=0)
       THEN RAISE EXCEPTION 'INVALID_CHANNEL: 电话请写要点，微信请上传截图，发函请上传实际文件'; END IF;
     IF op='reply' AND cardinality(ids)=0 AND EXISTS(SELECT 1 FROM clarification_refs WHERE correspondence_id=rid AND ref_role='outbound_correspondence')
       THEN RAISE EXCEPTION 'LOCK_CONFLICT: 请选择本次办结的待办'; END IF;
     INSERT INTO correspondence(id,project_id,invitation_id,direction,event_type,delivery_status,occurred_at,
       channel,actor_name,summary,request_id,idempotency_key,payload_hash)
     VALUES(cid,pid,iid,CASE op WHEN 'send' THEN 'outbound' WHEN 'reply' THEN 'inbound' ELSE 'internal_note' END,
       CASE op WHEN 'send' THEN 'clarification_out' WHEN 'reply' THEN 'clarification_in' ELSE 'follow_up' END,
       CASE WHEN op='reply' THEN 'received' ELSE 'notified' END,current_timestamp,mode,p->>'actorName',
       coalesce(msg,CASE op WHEN 'send' THEN '我方提出澄清' WHEN 'reply' THEN '厂家答复' ELSE '补充沟通凭证' END),
       CASE WHEN op<>'send' THEN rid END,idem,p->>'payloadHash');
     FOR docid IN SELECT DISTINCT value::uuid FROM jsonb_array_elements_text(p->'documentIds') LOOP
       IF NOT EXISTS(SELECT 1 FROM documents WHERE id=docid AND project_id=pid AND doc_scope='project'
          AND (supplier_id IS NULL OR supplier_id=inv.supplier_id)
          AND coalesce(nullif(trim(storage_path),''),nullif(trim(file_url),'')) IS NOT NULL
          AND (mode<>'wechat' OR lower(file_name) ~ '[.](png|jpg|jpeg|webp|heic|gif)$'))
          THEN RAISE EXCEPTION 'INVALID_ATTACHMENT: 请核对文件类型、所属厂家与项目'; END IF;
       INSERT INTO document_links(project_id,document_id,correspondence_id,link_purposes_json)
          VALUES(pid,docid,cid,'["clarification_letter"]'::jsonb);
     END LOOP;
     IF op='send' THEN
       FOR x IN SELECT value FROM jsonb_array_elements(p->'newQuestions') LOOP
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
    IF EXISTS (SELECT 1 FROM correspondence c WHERE c.invitation_id=v_inv_id AND c.request_id=req.id
        AND (c.event_type NOT IN ('clarification_in','follow_up') OR v_event_type<>'inbound_files' OR p_payload->>'supplementTo' IS NOT NULL))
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

-- A line may have multiple independent open facts. Closing or accepting a difference
-- does not certify equivalent coverage. Scope is supplier proposal + affected equipment.
CREATE OR REPLACE FUNCTION v2_review_level(ln quote_lines)
RETURNS text LANGUAGE sql STABLE SECURITY INVOKER AS $$
 SELECT coalesce((
  SELECT CASE WHEN bool_or(q.review_context->>'kind'='deviation') THEN 'major_deviation' ELSE 'pending_clarify' END
  FROM proposal_versions v JOIN clarifications q ON q.invitation_id=v.invitation_id
   AND q.review_context->>'proposalId'=v.proposal_id::text
  WHERE v.id=ln.proposal_version_id AND q.project_id=ln.project_id
    AND q.review_context->>'blocking'='true'
    AND (q.status<>'resolved' OR coalesce(q.review_context->>'decision','') NOT IN ('satisfied','mistake'))
    AND (q.review_context->>'wholeOffer'='true' OR q.review_context->'lineIds' ? ln.id::text
      OR EXISTS (SELECT 1 FROM quote_line_items li WHERE li.quote_line_id=ln.id
        AND q.review_context->'itemIds' ? li.project_item_id::text))
  HAVING count(*)>0
 ),ln.deviation_level)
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
          'recordChangeReason', v.record_change_reason,
          'recordChangeNote', v.record_change_note,
          'supplierDocNo', v.supplier_doc_no,
          'triggerType', v.trigger_type,
          'basedOnScopeCorrespondenceId', v.based_on_scope_correspondence_id,
          'primaryCorrespondenceId', v.primary_correspondence_id,
          'quoteDate', v.quote_date,
          'validUntil', v.valid_until,
          'deliveryTerms', v.delivery_terms,
          'currency', v.currency,
          'minorUnit', v.minor_unit,
          'coverTotalMinor', CASE WHEN v_can_view_price AND v.cover_total_minor IS NOT NULL THEN v.cover_total_minor::text ELSE NULL END,
          'taxMode', v.tax_mode,
          'taxRate', v.tax_rate::text,
          'commercialTermsJson', v.commercial_terms_json,
          'commercialConditionsJson', v.commercial_conditions_json,
          'notes', v.notes,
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
          'recordedLevel',ln.deviation_level,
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

    'docLinks', COALESCE((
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
  );
END;
$$;
CREATE OR REPLACE FUNCTION v2_cmd_awards(p jsonb) RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER AS $$
DECLARE
 pid uuid:=(p->>'projectId')::uuid;
 idem text:=nullif(p->>'idempotencyKey','');
 actor text:=p->>'actorId';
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
 result jsonb:='[]';
BEGIN
 PERFORM 1 FROM projects WHERE id=pid AND status='active' FOR UPDATE;
 IF NOT FOUND OR idem IS NULL OR coalesce(jsonb_array_length(p->'changes'),0)=0 THEN RAISE EXCEPTION 'LOCK_CONFLICT: 请核对项目和锁定内容'; END IF;
 SELECT * INTO r FROM command_receipts WHERE project_id=pid AND command_type='award' AND idempotency_key=idem;
 IF FOUND THEN
   IF r.payload_hash<>p->>'payloadHash' THEN RAISE EXCEPTION 'IDEMPOTENCY_CONFLICT'; END IF;
   RETURN r.response_json;
 END IF;
 PERFORM 1 FROM project_items WHERE project_id=pid ORDER BY id FOR UPDATE;
 PERFORM 1 FROM rfq_invitations WHERE project_id=pid ORDER BY id FOR UPDATE;
 FOR x IN SELECT value FROM jsonb_array_elements(p->'changes') LOOP
   IF x->>'previousId' IS NOT NULL THEN
     SELECT * INTO a FROM purchase_awards WHERE project_id=pid AND id=(x->>'previousId')::uuid
       AND withdrawn_at IS NULL AND lock_version=(x->>'expectedLockVersion')::int FOR UPDATE;
     IF NOT FOUND THEN RAISE EXCEPTION 'LOCK_CONFLICT: 锁定结果已变化，请刷新'; END IF;
     IF x->>'action'='commit' AND nullif(trim(x->>'note'),'') IS NOT NULL AND a.commitment IS NULL THEN
       UPDATE purchase_awards SET commitment=x->>'note',lock_version=lock_version+1 WHERE id=a.id;
       CONTINUE;
     END IF;
     IF x->>'action' NOT IN ('release','replace') OR x->>'action' IS NULL THEN RAISE EXCEPTION 'LOCK_CONFLICT: 请明确操作'; END IF;
     IF a.commitment IS NOT NULL AND nullif(trim(x->>'released'),'') IS NULL THEN RAISE EXCEPTION 'LOCK_CONFLICT: 已对外确认，须先登记解除或更正结果'; END IF;
     UPDATE purchase_awards SET withdrawn_at=current_timestamp,withdrawn_by=actor,reason=x->>'note',released=x->>'released',lock_version=lock_version+1 WHERE id=a.id;
     IF x->>'action'='release' THEN CONTINUE; END IF;
   ELSIF x->>'action' IS DISTINCT FROM 'lock' THEN RAISE EXCEPTION 'LOCK_CONFLICT: 缺少原锁定记录';
   END IF;

   SELECT pv.*,inv.supplier_id,rr.event_key,rr.round_no INTO v FROM proposal_versions pv
   JOIN supplier_proposals sp ON sp.latest_version_id=pv.id AND sp.status='active'
   JOIN rfq_invitations inv ON inv.id=pv.invitation_id
   JOIN rfq_rounds rr ON rr.id=inv.round_id AND rr.status='active'
   JOIN project_suppliers ps ON ps.project_id=pid AND ps.supplier_id=inv.supplier_id AND ps.participation_status='active'
   JOIN rfq_event_suppliers es ON es.project_id=pid AND es.supplier_id=inv.supplier_id AND es.event_key=rr.event_key AND es.stage IN ('active','shortlisted')
   WHERE pv.id=(x->>'versionId')::uuid AND pv.project_id=pid
     AND inv.current_scope_correspondence_id=pv.based_on_scope_correspondence_id AND inv.status IN ('responded','clarifying','sent_waiting')
     AND (pv.valid_until IS NULL OR pv.valid_until::date >= (now() AT TIME ZONE 'Asia/Shanghai')::date)
     AND NOT EXISTS(SELECT 1 FROM rfq_invitations next WHERE next.predecessor_invitation_id=inv.id AND next.status NOT IN ('draft','declined'))
     FOR UPDATE OF sp,ps,es;
   IF NOT FOUND THEN RAISE EXCEPTION 'LOCK_CONFLICT: 已换轮、待重报、已过期或报价失效'; END IF;
   IF x->>'action'='replace' AND (a.event_key<>v.event_key OR a.supplier_id<>v.supplier_id) THEN RAISE EXCEPTION 'LOCK_CONFLICT: 改锁须对应原厂原事项'; END IF;
   IF NOT EXISTS(SELECT 1 FROM document_links WHERE project_id=pid AND proposal_version_id=v.id AND link_purposes_json ? 'quote') THEN
     RAISE EXCEPTION 'LOCK_CONFLICT: 请先补齐本版报价原件';
   END IF;
   IF coalesce(jsonb_array_length(x->'entries'),0)=0 THEN RAISE EXCEPTION 'LOCK_CONFLICT: 未选择设备'; END IF;
   resolved:='[]';
   FOR entry IN SELECT value FROM jsonb_array_elements(x->'entries') LOOP
     SELECT i.id,i.item_code,i.current_revision_id,rq.unit,rq.quantity_num,rq.name INTO req FROM project_items i
      JOIN item_requirement_revisions rq ON rq.id=i.current_revision_id
      WHERE i.id=(entry->>'itemId')::uuid AND i.project_id=pid AND i.item_kind='demand' AND i.status='active'
       AND i.current_revision_id=(entry->>'revisionId')::uuid
       AND NOT EXISTS (SELECT 1 FROM scope_items si WHERE si.correspondence_id=v.based_on_scope_correspondence_id
        AND si.project_item_id=i.id AND si.item_requirement_revision_id<>i.current_revision_id);
     IF NOT FOUND OR req.quantity_num IS NULL OR nullif(trim(req.unit),'') IS NULL THEN RAISE EXCEPTION 'LOCK_CONFLICT: 需求已变化或数量单位不明确'; END IF;
     IF EXISTS(SELECT 1 FROM jsonb_array_elements(resolved) e WHERE e->>'itemId'=req.id::text) THEN RAISE EXCEPTION 'LOCK_CONFLICT: 设备重复'; END IF;
     SELECT l.*,li.offered_qty_num,li.offered_unit INTO line FROM quote_lines l JOIN quote_line_items li ON li.quote_line_id=l.id
      WHERE l.id=(entry->>'lineId')::uuid AND l.proposal_version_id=v.id AND li.project_item_id=req.id AND li.coverage_role IN ('supply_primary','supply_included')
      AND l.response_type='offered' AND l.pricing_role IN ('single_item','free_of_charge','bundle_total','included_in_line')
      AND v2_review_level(l) IN ('normal','conforming')
      AND NOT EXISTS(SELECT 1 FROM quote_lines fee WHERE fee.proposal_version_id=v.id
        AND fee.pricing_role='separate_fee' AND fee.fee_binding_mode='mandatory'
        AND (fee.required_with_quote_line_id=l.id OR (fee.required_with_quote_line_id IS NULL AND EXISTS(
          SELECT 1 FROM quote_line_items fl WHERE fl.quote_line_id=fee.id AND fl.project_item_id=req.id)))
        AND (fee.required_with_quote_line_id IS NULL OR v2_review_level(fee) NOT IN ('normal','conforming')
          OR fee.response_type<>'offered' OR fee.supplier_line_total_minor IS NULL OR fee.supplier_line_total_minor<0
          OR fee.computed_line_total_minor<>fee.supplier_line_total_minor))
      AND (l.computed_line_total_minor IS NULL OR l.supplier_line_total_minor IS NULL OR l.computed_line_total_minor=l.supplier_line_total_minor);
     IF NOT FOUND THEN RAISE EXCEPTION 'LOCK_CONFLICT: % 未找到对应有效报价行',req.item_code; END IF;
     qty:=(entry->>'qty')::numeric;
     offered:=coalesce(line.offered_qty_num,line.quantity_num);
     IF qty IS NULL OR qty<=0 OR qty::text IN ('NaN','Infinity') OR offered IS NULL OR qty>offered OR coalesce(nullif(line.offered_unit,''),line.unit) IS DISTINCT FROM req.unit THEN
       RAISE EXCEPTION 'LOCK_CONFLICT: % 数量超出实报或单位不匹配',req.item_code;
     END IF;
     IF qty<>offered AND (EXISTS(SELECT 1 FROM quote_lines f WHERE f.required_with_quote_line_id=line.id
        AND f.fee_binding_mode='mandatory') OR line.unit_price_decimal IS NULL OR line.pricing_role<>'single_item' OR nullif(line.condition_note,'') IS NOT NULL
       OR jsonb_array_length(coalesce(v.commercial_conditions_json,'[]'))>0 OR EXISTS(SELECT 1 FROM quote_lines WHERE proposal_version_id=v.id AND pricing_role='discount')) THEN
       RAISE EXCEPTION 'LOCK_CONFLICT: % 无法直接拆量，请先让厂家重报',req.item_code; END IF;
     IF line.pricing_role IN ('free_of_charge','included_in_line') THEN amount:=0;
     ELSIF line.pricing_role='bundle_total' THEN
       amount:=CASE WHEN EXISTS(SELECT 1 FROM jsonb_array_elements(resolved) e WHERE e->>'lineId'=line.id::text) THEN 0 ELSE line.supplier_line_total_minor END;
     ELSIF qty=offered AND line.supplier_line_total_minor IS NOT NULL THEN amount:=line.supplier_line_total_minor;
     ELSE amount:=round(line.unit_price_decimal*qty*power(10::numeric,v.minor_unit)); END IF;
     IF NOT EXISTS(SELECT 1 FROM jsonb_array_elements(resolved) e WHERE e->>'lineId'=line.id::text) THEN
       amount:=amount+coalesce((SELECT sum(f.supplier_line_total_minor) FROM quote_lines f
         WHERE f.proposal_version_id=v.id AND f.required_with_quote_line_id=line.id
           AND f.pricing_role='separate_fee' AND f.fee_binding_mode='mandatory'),0);
     END IF;
     IF amount IS NULL OR amount<0 THEN RAISE EXCEPTION 'LOCK_CONFLICT: % 缺少可采用的价格',req.item_code; END IF;
     resolved:=resolved||jsonb_build_array(jsonb_build_object('itemId',req.id,'revisionId',req.current_revision_id,'code',req.item_code,
      'qty',qty::text,'unit',req.unit,'amount',amount::text,'lineId',line.id,'currency',v.currency,'minorUnit',v.minor_unit));
   END LOOP;
   IF EXISTS(SELECT 1 FROM quote_lines l JOIN quote_line_items li ON li.quote_line_id=l.id
       WHERE l.proposal_version_id=v.id AND li.coverage_role IN ('supply_primary','supply_included')
       AND (l.id IN (SELECT (e->>'lineId')::uuid FROM jsonb_array_elements(resolved) e)
        OR l.included_in_quote_line_id IN (SELECT (e->>'lineId')::uuid FROM jsonb_array_elements(resolved) e))
       AND NOT EXISTS(SELECT 1 FROM jsonb_array_elements(resolved) e WHERE e->>'itemId'=li.project_item_id::text AND e->>'lineId'=l.id::text))
     OR EXISTS(SELECT 1 FROM quote_lines l JOIN jsonb_array_elements(resolved) e ON e->>'lineId'=l.id::text
       WHERE l.included_in_quote_line_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM jsonb_array_elements(resolved) z WHERE z->>'lineId'=l.included_in_quote_line_id::text))
     THEN RAISE EXCEPTION 'LOCK_CONFLICT: 整套或已含配套不可单独采用'; END IF;
   INSERT INTO purchase_awards(project_id,supplier_id,event_key,invitation_id,version_id,entries,actor_id)
    VALUES(pid,v.supplier_id,v.event_key,v.invitation_id,v.id,resolved,actor);
   result:=result||resolved;
 END LOOP;
 SELECT i.item_code,rq.quantity_num,sum((e->>'qty')::numeric) used INTO r FROM purchase_awards aw
   CROSS JOIN LATERAL jsonb_array_elements(aw.entries) e JOIN project_items i ON i.id=(e->>'itemId')::uuid
   JOIN item_requirement_revisions rq ON rq.id=i.current_revision_id
   WHERE aw.project_id=pid AND aw.withdrawn_at IS NULL GROUP BY i.id,i.item_code,rq.quantity_num
   HAVING sum((e->>'qty')::numeric)>rq.quantity_num LIMIT 1;
 IF FOUND THEN RAISE EXCEPTION 'LOCK_CONFLICT: % 需求 %，合计锁定 %，请调整数量',r.item_code,r.quantity_num,r.used; END IF;
 INSERT INTO command_receipts(project_id,command_type,idempotency_key,payload_hash,response_json) VALUES(pid,'award',idem,p->>'payloadHash',result);
 RETURN result;
END $$;
