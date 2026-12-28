ALTER TABLE scope_items ADD COLUMN IF NOT EXISTS inquiry_quantity text;
CREATE OR REPLACE FUNCTION v2_cmd_issue_scope(p jsonb) RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER AS $$
DECLARE
 result jsonb;
 entry jsonb;
BEGIN
 result:=v2_cmd_confirm_scope_change(p);
 IF (result->>'replayed')::boolean THEN RETURN result; END IF;
 FOR entry IN SELECT value FROM jsonb_array_elements(p->'upsertItems') LOOP
   IF entry ? 'inquiryQuantity' THEN
     UPDATE scope_items SET inquiry_quantity=nullif(trim(entry->>'inquiryQuantity'),'')
     WHERE correspondence_id=(result->>'correspondenceId')::uuid AND project_item_id=(entry->>'projectItemId')::uuid AND project_id=(p->>'projectId')::uuid;
     IF NOT FOUND THEN RAISE EXCEPTION 'LOCK_CONFLICT: 未找到对应的发询设备'; END IF;
   END IF;
 END LOOP;
 RETURN result;
END $$;

CREATE OR REPLACE FUNCTION v2_check_question_round() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER AS $$
BEGIN
 IF NEW.event_type='clarification_out' AND EXISTS(SELECT 1 FROM rfq_invitations i WHERE i.id=NEW.invitation_id AND (i.current_scope_correspondence_id IS NULL OR i.status IN ('closed','declined') OR EXISTS(SELECT 1 FROM rfq_invitations n WHERE n.predecessor_invitation_id=i.id AND n.current_scope_correspondence_id IS NOT NULL AND n.status NOT IN ('draft','declined')))) THEN
   RAISE EXCEPTION 'LOCK_CONFLICT: 不能向过时的询价登记新澄清';
 END IF;
 RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS check_question_round ON correspondence;
CREATE TRIGGER check_question_round BEFORE INSERT ON correspondence FOR EACH ROW EXECUTE FUNCTION v2_check_question_round();

-- One row per actual invitation. Historical scopes and current equipment responses stay distinct.
CREATE OR REPLACE FUNCTION v2_qry_follow(uid text,pid uuid) RETURNS jsonb LANGUAGE sql STABLE SECURITY INVOKER AS $$
 SELECT coalesce(jsonb_agg(jsonb_build_object(
 'projectId',p.id,'project',p.name,'supplierId',i.supplier_id,'supplier',coalesce(nullif(s.short_name,''),s.name),
 'invitationId',i.id,'scopeId',i.current_scope_correspondence_id,'eventKey',r.event_key,'round',r.round_no,
 'title',r.title,'status',i.status,'lockVersion',i.lock_version,'due',i.due_date,
 'locked',exists(select 1 from purchase_awards a where a.project_id=p.id and a.event_key=r.event_key and a.supplier_id=i.supplier_id and a.withdrawn_at is null),
 'newer',exists(select 1 from rfq_invitations n where n.predecessor_invitation_id=i.id and n.current_scope_correspondence_id is not null and n.status not in ('draft','declined')),
 'quantities',coalesce((select jsonb_object_agg(si.project_item_id::text,si.inquiry_quantity) from scope_items si where si.correspondence_id=i.current_scope_correspondence_id and si.inquiry_quantity is not null),'{}'),
 'quoteDraft',exists(select 1 from supplier_proposals sp where sp.invitation_id=i.id and sp.draft_payload_json->>'publishMode'='new_supplier_version'),
 'sent',coalesce((select jsonb_object_agg(si.project_item_id::text,si.item_requirement_revision_id) from scope_items si where si.correspondence_id=i.current_scope_correspondence_id),'{}'),
 'ever',coalesce((select jsonb_agg(distinct si.project_item_id) from scope_items si where si.invitation_id=i.id),'[]'),
 'drafts',coalesce((select jsonb_agg(jsonb_build_object('id',c.id,'label',c.summary,'payload',c.pending_scope_payload_json)) from correspondence c where c.invitation_id=i.id and c.delivery_status='pending_notify' and c.pending_scope_payload_json is not null),'[]'),
 'open',coalesce((select jsonb_agg(jsonb_build_object('id',cl.id,'scope',cl.scope_kind,'status',cl.status,'question',cl.question,'lock',cl.lock_version,'due',cl.due_date)) from clarifications cl where cl.invitation_id=i.id and cl.status not in ('resolved','accepted_deviation')),'[]'),
 'versions',coalesce((select jsonb_agg(jsonb_build_object('id',v.id,'version',v.supplier_version_no,'scopeId',v.based_on_scope_correspondence_id,
    'files',exists(select 1 from document_links dl where dl.proposal_version_id=v.id and dl.link_purposes_json ? 'quote') and exists(select 1 from document_links dl where dl.proposal_version_id=v.id and dl.link_purposes_json ? 'tech_agreement'),
    'items',coalesce((select jsonb_agg(distinct li.project_item_id) from quote_lines l join quote_line_items li on li.quote_line_id=l.id
      where l.proposal_version_id=v.id and l.response_type='offered' and li.coverage_role in ('supply_primary','supply_included')
      and (l.pricing_role in ('free_of_charge','included_in_line') or (l.pricing_role in ('single_item','bundle_total')
        and (l.unit_price_decimal is not null or l.supplier_line_total_minor is not null)))),'[]')))
   from supplier_proposals sp join proposal_versions v on v.id=sp.latest_version_id where sp.invitation_id=i.id and sp.status='active'),'[]')
 ) order by p.name,s.name,r.round_no desc),'[]')
 from projects p join project_members m on m.project_id=p.id and m.user_id=uid and m.can_view_price
 join rfq_invitations i on i.project_id=p.id join suppliers s on s.id=i.supplier_id join rfq_rounds r on r.id=i.round_id
 where (p.id=pid or (pid is null and p.status='active'));
$$;

-- Withdrawing an external action records an actual notice. Never delete earlier correspondence.
CREATE OR REPLACE FUNCTION v2_cmd_notice(p jsonb) RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER AS $$
DECLARE
 pid uuid:=(p->>'projectId')::uuid;
 iid uuid:=(p->>'invitationId')::uuid;
 op text:=p->>'action';
 inv rfq_invitations%ROWTYPE;
 msg text:=nullif(trim(p->>'note'),'');
 idem text:=nullif(p->>'idempotencyKey','');
 receipt record;
 cid uuid;
 result jsonb;
BEGIN
 SELECT * INTO inv FROM rfq_invitations WHERE project_id=pid AND id=iid FOR UPDATE;
 IF NOT FOUND OR idem IS NULL THEN RAISE EXCEPTION 'LOCK_CONFLICT: 请核对询价'; END IF;
 SELECT * INTO receipt FROM command_receipts WHERE project_id=pid AND command_type='notice' AND idempotency_key=idem;
 IF FOUND THEN
   IF receipt.payload_hash<>p->>'payloadHash' THEN RAISE EXCEPTION 'IDEMPOTENCY_CONFLICT'; END IF;
   RETURN receipt.response_json;
 END IF;
 IF inv.lock_version IS DISTINCT FROM (p->>'expectedLockVersion')::int THEN RAISE EXCEPTION 'LOCK_CONFLICT: 询价已变化'; END IF;
 IF EXISTS (SELECT 1 FROM purchase_awards a JOIN rfq_rounds r ON r.event_key=a.event_key AND r.project_id=a.project_id
    WHERE r.id=inv.round_id AND a.supplier_id=inv.supplier_id AND a.withdrawn_at IS NULL) THEN RAISE EXCEPTION 'LOCK_CONFLICT: 本事项已有锁定结果，请先核对'; END IF;
 IF op='issueQuestion' THEN
   IF inv.status IN ('closed','declined') OR inv.current_scope_correspondence_id IS NULL OR EXISTS(SELECT 1 FROM rfq_invitations n WHERE n.predecessor_invitation_id=iid AND n.current_scope_correspondence_id IS NOT NULL AND n.status NOT IN ('draft','declined')) THEN
     RAISE EXCEPTION 'LOCK_CONFLICT: 询价已过时，请回到当前轮次';
   END IF;
   UPDATE clarifications SET status='sent',lock_version=lock_version+1
   WHERE project_id=pid AND invitation_id=iid AND id=(p->>'targetId')::uuid AND scope_kind='supplier' AND status='open' AND lock_version=(p->>'targetLock')::int RETURNING question INTO msg;
   IF NOT FOUND THEN RAISE EXCEPTION 'LOCK_CONFLICT: 问题已变化'; END IF;
   INSERT INTO correspondence(project_id,invitation_id,direction,event_type,delivery_status,occurred_at,actor_name,summary,detail_note)
   VALUES(pid,iid,'outbound','clarification_out','notified',now(),p->>'actorName','发出澄清函',msg) RETURNING id INTO cid;
   INSERT INTO clarification_refs(project_id,invitation_id,clarification_id,ref_role,correspondence_id) VALUES(pid,iid,(p->>'targetId')::uuid,'outbound_correspondence',cid);
 ELSIF op='discard' THEN
   UPDATE correspondence SET delivery_status='cancelled' WHERE project_id=pid AND invitation_id=iid AND id=(p->>'targetId')::uuid AND delivery_status='pending_notify';
   IF NOT FOUND THEN RAISE EXCEPTION 'LOCK_CONFLICT: 草稿已变化'; END IF;
   UPDATE rfq_invitations SET status=case when current_scope_correspondence_id is null then 'declined' else status end,lock_version=lock_version+1 WHERE id=iid;
 ELSIF op IN ('stop','withdraw','clarification') AND msg IS NOT NULL THEN
   IF op='clarification' THEN
     UPDATE clarifications SET status='resolved',resolution_note='已撤回，通知：'||msg,resolved_at=now(),resolved_by=p->>'actorId',lock_version=lock_version+1
       WHERE project_id=pid AND invitation_id=iid AND id=(p->>'targetId')::uuid AND status='sent' AND lock_version=(p->>'targetLock')::int;
     IF NOT FOUND THEN RAISE EXCEPTION 'LOCK_CONFLICT: 澄清状态已变化'; END IF;
   ELSE
     IF inv.current_scope_correspondence_id IS NULL OR inv.status IN ('closed','declined') THEN RAISE EXCEPTION 'LOCK_CONFLICT: 没有有效发函'; END IF;
     UPDATE rfq_invitations SET status=case when op='stop' then 'closed' else 'declined' end,lock_version=lock_version+1 WHERE id=iid;
   END IF;
   INSERT INTO correspondence(project_id,invitation_id,direction,event_type,delivery_status,occurred_at,actor_name,summary,detail_note)
     VALUES(pid,iid,'outbound','follow_up','notified',coalesce((p->>'occurredAt')::timestamptz,now()),p->>'actorName',
       case op when 'stop' then '停询通知' when 'withdraw' then '撤回本轮询价' else '撤回澄清' end,msg) RETURNING id INTO cid;
   IF op='clarification' THEN
     INSERT INTO clarification_refs(project_id,clarification_id,ref_role,correspondence_id) VALUES(pid,(p->>'targetId')::uuid,'outbound_correspondence',cid);
   END IF;
 ELSE RAISE EXCEPTION 'LOCK_CONFLICT: 请登记实际通知内容'; END IF;
 result:=jsonb_build_object('ok',true,'id',cid);
 INSERT INTO command_receipts(project_id,command_type,idempotency_key,payload_hash,response_json) VALUES(pid,'notice',idem,p->>'payloadHash',result);
 RETURN result;
END $$;
