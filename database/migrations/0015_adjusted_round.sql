-- A new round may be issued directly from a supplier's edited list.
-- Create the pending record, validate it, and issue it inside the same transaction.
CREATE OR REPLACE FUNCTION v2_cmd_adjusted_round(p jsonb) RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER AS $$
DECLARE
 pid uuid:=(p->>'projectId')::uuid;
 invite rfq_invitations%ROWTYPE;
 c correspondence%ROWTYPE;
 output jsonb;
 next_items jsonb;
 item jsonb;
 src jsonb;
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
     IF NOT EXISTS(SELECT 1 FROM project_items i WHERE i.project_id=pid AND i.id=(item->>'projectItemId')::uuid AND i.status='active' AND i.item_kind='demand' AND i.current_revision_id=(item->>'itemRequirementRevisionId')::uuid FOR UPDATE) THEN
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
