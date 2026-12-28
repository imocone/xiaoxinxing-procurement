-- A supplier + event is the lock boundary, shared by all rounds and writing paths.
CREATE OR REPLACE FUNCTION v2_is_inquiry_locked(iid uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY INVOKER AS $$
 SELECT EXISTS(SELECT 1 FROM rfq_invitations i JOIN rfq_rounds r ON r.id=i.round_id
 JOIN purchase_awards a ON a.project_id=i.project_id AND a.event_key=r.event_key
 AND a.supplier_id=i.supplier_id AND a.withdrawn_at IS NULL WHERE i.id=iid)
$$;

CREATE OR REPLACE FUNCTION v2_guard_locked_exchange()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER AS $$
DECLARE iid uuid;
BEGIN
 IF TG_TABLE_NAME='document_links' THEN
   SELECT coalesce(c.invitation_id,v.invitation_id,q.invitation_id) INTO iid
   FROM (SELECT 1) t LEFT JOIN correspondence c ON c.id=NEW.correspondence_id
   LEFT JOIN proposal_versions v ON v.id=NEW.proposal_version_id
   LEFT JOIN clarifications q ON q.id=NEW.clarification_id;
 ELSIF TG_TABLE_NAME='rfq_invitations' THEN iid:=NEW.id;
 ELSE iid:=NEW.invitation_id;
 END IF;
 IF iid IS NOT NULL THEN
   PERFORM 1 FROM rfq_invitations WHERE id=iid FOR UPDATE;
   IF v2_is_inquiry_locked(iid) THEN RAISE EXCEPTION 'LOCK_CONFLICT: 该询价已锁定，请先解锁'; END IF;
 END IF;
 RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER guard_locked BEFORE UPDATE ON rfq_invitations FOR EACH ROW EXECUTE FUNCTION v2_guard_locked_exchange();
CREATE OR REPLACE TRIGGER guard_locked BEFORE INSERT OR UPDATE ON correspondence FOR EACH ROW EXECUTE FUNCTION v2_guard_locked_exchange();
CREATE OR REPLACE TRIGGER guard_locked BEFORE INSERT OR UPDATE ON clarifications FOR EACH ROW EXECUTE FUNCTION v2_guard_locked_exchange();
CREATE OR REPLACE TRIGGER guard_locked BEFORE INSERT OR UPDATE ON supplier_proposals FOR EACH ROW EXECUTE FUNCTION v2_guard_locked_exchange();
CREATE OR REPLACE TRIGGER guard_locked BEFORE INSERT OR UPDATE ON proposal_versions FOR EACH ROW EXECUTE FUNCTION v2_guard_locked_exchange();
CREATE OR REPLACE TRIGGER guard_locked BEFORE INSERT OR UPDATE ON review_records FOR EACH ROW EXECUTE FUNCTION v2_guard_locked_exchange();
CREATE OR REPLACE TRIGGER guard_locked BEFORE INSERT OR UPDATE ON document_links FOR EACH ROW EXECUTE FUNCTION v2_guard_locked_exchange();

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
 IF op IS NULL OR op NOT IN ('send','reply','end','undo','supplement') THEN RAISE EXCEPTION 'INVALID_ACTION: 操作类型错误'; END IF;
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
     IF (src.direction='inbound' AND (issue.status<>'resolved' OR issue.resolved_at IS DISTINCT FROM src.occurred_at))
       OR (src.direction='outbound' AND issue.status<>'sent')
       OR EXISTS(SELECT 1 FROM clarification_refs f WHERE f.clarification_id=issue.id AND f.id IS NOT NULL
           AND f.correspondence_id<>rid AND f._created_at>src._created_at)
     THEN RAISE EXCEPTION 'LOCK_CONFLICT: 原待办已有后续处理'; END IF;
     UPDATE clarifications SET status=CASE WHEN src.direction='inbound' THEN 'sent' ELSE 'open' END,
       resolved_at=NULL,resolved_by=NULL,resolution_note=NULL,
       outbound_summary=CASE WHEN src.direction='inbound' THEN outbound_summary ELSE NULL END,
       supplier_reply_summary=NULL,lock_version=lock_version+1 WHERE id=issue.id;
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
       AND invitation_id=iid AND scope_kind='supplier' AND lock_version=(x->>'lockVersion')::int FOR UPDATE;
     IF NOT FOUND OR issue.id=ANY(ids) OR (op<>'supplement' AND issue.status IN ('resolved','accepted_deviation'))
       OR (op='send' AND issue.status<>'open')
       OR (op='reply' AND issue.status<>'sent')
       OR (op IN ('reply','supplement') AND NOT EXISTS(
         SELECT 1 FROM clarification_refs WHERE clarification_id=issue.id AND ref_role='outbound_correspondence' AND correspondence_id=rid))
       THEN RAISE EXCEPTION 'LOCK_CONFLICT: 待办已变化或不属于本次澄清'; END IF;
     ids:=array_append(ids,issue.id);
   END LOOP;
   IF op='end' THEN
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
     ELSIF op='reply' THEN
       UPDATE clarifications SET status='resolved',supplier_reply_summary=msg,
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
