-- 0045: Fix PostgreSQL operator precedence in v2_cmd_publish_receipt when reusing existing open issues across versions.
-- In PostgreSQL, `@>` and `->` share equal left-to-right precedence, so `affected @> old.review_context->'itemIds'`
-- was parsed as `(affected @> old.review_context) -> 'itemIds'` (boolean -> unknown). Parenthesize `(old.review_context->'itemIds')`.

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
 resolved_scope_kind text;
 resolved_issue_type text;
BEGIN
 SELECT i.* INTO STRICT inv FROM rfq_invitations i JOIN supplier_proposals s ON s.invitation_id=i.id
 WHERE s.id=sid AND i.project_id=pid FOR UPDATE OF i;
 SELECT * INTO STRICT prop FROM supplier_proposals WHERE id=sid AND project_id=pid FOR UPDATE;
 IF EXISTS(SELECT 1 FROM proposal_versions WHERE proposal_id=sid AND idempotency_key=p->>'idempotencyKey') THEN
   result:=v2_cmd_publish_with_specs(p);
   RETURN result||jsonb_build_object('issueTasks',coalesce((SELECT sheet->'issueTasks' FROM agreement_reviews WHERE version_id=(result->>'versionId')::uuid),'{}'::jsonb));
 END IF;
 IF inv.lock_version IS DISTINCT FROM (pack->>'invitationLock')::integer
    OR NOT v2_check_invitation_writable(pid,inv.id,sid) OR prop.draft_payload_json IS NOT NULL OR prop.status<>'active'
    OR (p->>'publishMode'='internal_revision' AND (prop.latest_version_id IS NULL OR
       prop.latest_version_id IS DISTINCT FROM (p->>'baseVersionId')::uuid)) THEN
   RAISE EXCEPTION 'LOCK_CONFLICT: 询价有更新、草稿或已锁定，请重新核对';
 END IF;
 IF NOT EXISTS(SELECT 1 FROM correspondence c WHERE c.id=(p->>'primaryCorrespondenceId')::uuid
   AND c.invitation_id=inv.id AND c.direction='inbound' AND c.delivery_status='received'
   AND c.supplement_to IS NULL AND (c.target_proposal_id IS NULL OR c.target_proposal_id=sid)
   AND ((p->>'publishMode'='internal_revision' AND EXISTS(SELECT FROM proposal_versions v
       WHERE v.id=prop.latest_version_id AND v.primary_correspondence_id=c.id))
     OR c.request_id IS NOT DISTINCT FROM (p->>'requestId')::uuid)) THEN
   RAISE EXCEPTION 'LOCK_CONFLICT: 缺少对应的厂家来件';
 END IF;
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
     si.id IS NULL
     OR (
       CASE WHEN o->>'kind' = 'reviewed'
         THEN NOT (
           regexp_replace(coalesce(o#>>'{review,code}',o#>>'{allocation,code}',o#>>'{supplement,code}',o->>'code'),'[[:space:]]','','g')
           IN (COALESCE(NULLIF(TRIM(si.snapshot_item_code), ''), pi.item_code), pi.item_code)
         )
         ELSE COALESCE(NULLIF(TRIM(si.snapshot_item_code), ''), pi.item_code)
              IS DISTINCT FROM regexp_replace(coalesce(o#>>'{review,code}',o#>>'{allocation,code}',o#>>'{supplement,code}',o->>'code'),'[[:space:]]','','g')
       END
     )
     OR (o->>'kind'='reviewed' AND (si.item_requirement_revision_id IS DISTINCT FROM (o#>>'{review,sentRevisionId}')::uuid
       OR pi.current_revision_id IS DISTINCT FROM (o#>>'{review,currentRevisionId}')::uuid))
     OR (l->>'deviationLevel'='major_deviation' AND si.item_requirement_revision_id IS DISTINCT FROM (o#>>'{difference,revisionId}')::uuid))
 ) THEN RAISE EXCEPTION 'LOCK_CONFLICT: 厂家原编号、发函修订与设备不一致'; END IF;
 IF EXISTS(SELECT 1 FROM jsonb_array_elements(pack->'origins') o
   JOIN scope_items si ON si.correspondence_id=(p->>'basedOnScopeCorrespondenceId')::uuid
   JOIN project_items pi ON pi.project_id=pid AND pi.id=si.project_item_id
   WHERE COALESCE(NULLIF(TRIM(si.snapshot_item_code), ''), pi.item_code)=regexp_replace(coalesce(o->>'code',o#>>'{supplement,code}'),'[[:space:]]','','g')
     AND o->>'kind' IN ('extra','previous','fee','allocated','reviewed'))
 THEN RAISE EXCEPTION 'LOCK_CONFLICT: 已有完整发函编号，不能丢弃设备对应关系'; END IF;
 IF EXISTS(SELECT FROM jsonb_array_elements(p->'documentLinks') l FULL JOIN jsonb_array_elements(pack->'documents') f
    ON l->>'documentId'=f->>'id' WHERE f IS NULL OR l IS NULL)
 THEN RAISE EXCEPTION 'LOCK_CONFLICT: 原件清单与挂接不一致'; END IF;
 FOR item IN SELECT value FROM jsonb_array_elements(pack->'documents') LOOP
   SELECT * INTO doc FROM documents WHERE project_id=pid AND id=(item->>'id')::uuid FOR SHARE;
   IF NOT FOUND OR doc.contains_price IS NOT TRUE OR doc.content_sha256 IS DISTINCT FROM item->>'sha256'
     OR NULLIF(TRIM(COALESCE(doc.storage_path, '')), '') IS NULL
     OR doc.file_size IS NULL OR doc.file_size <= 0
     OR (doc.supplier_id IS NOT NULL AND doc.supplier_id<>inv.supplier_id)
     OR (lower(doc.file_ext) IN ('doc','docx') AND (item->>'pages')::integer>0 AND NOT EXISTS(
        SELECT 1 FROM review_previews rp WHERE rp.document_id=doc.id AND rp.source_sha256=doc.content_sha256
        AND rp.page_count=(item->>'pages')::integer)) THEN
       RAISE EXCEPTION 'LOCK_CONFLICT: 原件未完成可信存储、来件关联或分页副本与核对清单不一致';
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
     'fields',coalesce((SELECT jsonb_agg((f-'lineNo')||jsonb_build_object('lineId',coalesce(mapped->>(f->>'lineNo'),''))) FROM jsonb_array_elements(coalesce(pack->'fields','[]'::jsonb)) f),'[]'::jsonb),
     'suggestions',coalesce((SELECT jsonb_agg((s-'lineNo')||jsonb_build_object('lineId',mapped->>(s->>'lineNo'))) FROM jsonb_array_elements(coalesce(pack->'suggestions','[]'::jsonb)) s),'[]'::jsonb)
   );
   FOR item IN SELECT value FROM jsonb_array_elements(coalesce(pack->'issues','[]'::jsonb)) LOOP
     SELECT coalesce(jsonb_agg(pi.id ORDER BY COALESCE(NULLIF(TRIM(si.snapshot_item_code), ''), pi.item_code)),'[]'),
            coalesce(jsonb_agg(COALESCE(NULLIF(TRIM(si.snapshot_item_code), ''), pi.item_code) ORDER BY COALESCE(NULLIF(TRIM(si.snapshot_item_code), ''), pi.item_code)),'[]')
     INTO affected,codes
     FROM project_items pi JOIN scope_items si ON si.project_item_id=pi.id
     WHERE pi.project_id=pid AND si.correspondence_id=(p->>'basedOnScopeCorrespondenceId')::uuid
       AND item->'itemIds' ? pi.id::text;
     SELECT coalesce(jsonb_agg(mapped->n ORDER BY ord),'[]') INTO lines
       FROM jsonb_array_elements_text(item->'lineNos') WITH ORDINALITY x(n,ord);
     IF EXISTS(SELECT 1 FROM jsonb_array_elements(lines) x WHERE x='null'::jsonb)
       OR tasks ? (item->>'issueKey') THEN RAISE EXCEPTION 'LOCK_CONFLICT: 报价行或问题重复'; END IF;
     IF jsonb_array_length(affected)<>jsonb_array_length(item->'itemIds')
        THEN RAISE EXCEPTION 'LOCK_CONFLICT: 问题涉及非本轮发函设备'; END IF;
     resolved_scope_kind := coalesce(
       nullif(trim(item->>'scopeKind'),''),
       CASE WHEN item->>'kind'='internal' THEN 'internal_decision' ELSE 'supplier' END
     );
     IF resolved_scope_kind NOT IN ('supplier','design_institute','internal_decision') THEN
       RAISE EXCEPTION 'INVALID_ACTION: 问题责任方 scopeKind 无效';
     END IF;
     resolved_issue_type := CASE resolved_scope_kind
       WHEN 'design_institute' THEN 'design_verify'
       WHEN 'internal_decision' THEN 'owner_decision'
       ELSE 'technical'
     END;
     ctx:=(item-'lineNos'-'question')||jsonb_build_object('proposalId',sid,'versionId',vid,
       'itemCodes',codes,'lineIds',lines,'lineId',lines->0);
     SELECT * INTO old FROM clarifications WHERE project_id=pid AND invitation_id=inv.id
       AND review_context->>'proposalId'=sid::text AND review_context->>'issueKey'=item->>'issueKey'
       ORDER BY _created_at DESC LIMIT 1 FOR UPDATE;
     IF FOUND AND old.status NOT IN ('resolved','accepted_deviation') THEN
       IF old.scope_kind IS DISTINCT FROM resolved_scope_kind OR NOT ((old.review_context->'itemIds') @> affected AND affected @> (old.review_context->'itemIds'))
           OR (old.status<>'open' AND old.review_context->>'blocking'='true' AND item->>'blocking' IS DISTINCT FROM 'true') THEN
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
       VALUES(pid,inv.id,resolved_scope_kind,resolved_issue_type,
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
