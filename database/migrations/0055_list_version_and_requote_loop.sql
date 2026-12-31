-- 0055: Whole-list version management (V1 -> V2 active), dynamic supplier impact &
-- owner "keep existing quote" exemption, plus seamless V2 re-quote scope sync.
-- Forward-only, no DO $$ blocks, no table drops.

-- ============================================================
-- 1) projects.active_list_version_no & project_list_versions
-- ============================================================
ALTER TABLE projects
  ADD COLUMN IF NOT EXISTS active_list_version_no integer NOT NULL DEFAULT 1;

UPDATE projects p
SET active_list_version_no = 0
WHERE active_list_version_no = 1
  AND NOT EXISTS (SELECT 1 FROM project_items pi WHERE pi.project_id = p.id);

CREATE TABLE IF NOT EXISTS project_list_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  version_no integer NOT NULL,
  title varchar(200) NOT NULL,
  source_file_name varchar(300),
  summary_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_by varchar(128),
  created_by_name varchar(120),
  _created_at TIMESTAMP(3) WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
  _created_by user_profile DEFAULT (
    CASE WHEN current_setting('app.user_id', TRUE) = '' THEN NULL
    ELSE concat('(', current_setting('app.user_id', TRUE), ')')::user_profile END
  ),
  _updated_at TIMESTAMP(3) WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
  _updated_by user_profile DEFAULT (
    CASE WHEN current_setting('app.user_id', TRUE) = '' THEN NULL
    ELSE concat('(', current_setting('app.user_id', TRUE), ')')::user_profile END
  ),
  CONSTRAINT uq_project_list_version UNIQUE (project_id, version_no)
);

CREATE INDEX IF NOT EXISTS idx_project_list_versions_proj
  ON project_list_versions (project_id, version_no DESC);

ALTER TABLE project_list_versions ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS rls_auth_select ON project_list_versions;
DROP POLICY IF EXISTS rls_auth_insert ON project_list_versions;
DROP POLICY IF EXISTS rls_auth_update ON project_list_versions;
DROP POLICY IF EXISTS rls_auth_delete ON project_list_versions;
DROP POLICY IF EXISTS service_role_bypass_policy ON project_list_versions;

CREATE POLICY service_role_bypass_policy ON project_list_versions
  FOR ALL TO service_role_workspace_your_app_schema
  USING (true)
  WITH CHECK (true);

CREATE POLICY rls_auth_select ON project_list_versions
  FOR SELECT TO authenticated_workspace_your_app_schema
  USING (v2_rls_is_member(project_id));

CREATE POLICY rls_auth_insert ON project_list_versions
  FOR INSERT TO authenticated_workspace_your_app_schema
  WITH CHECK (v2_rls_is_writer(project_id));

CREATE POLICY rls_auth_update ON project_list_versions
  FOR UPDATE TO authenticated_workspace_your_app_schema
  USING (v2_rls_is_writer(project_id))
  WITH CHECK (v2_rls_is_writer(project_id));

CREATE POLICY rls_auth_delete ON project_list_versions
  FOR DELETE TO authenticated_workspace_your_app_schema
  USING (v2_rls_is_writer(project_id));

-- Backfill V1 baseline for existing projects that already have items
INSERT INTO project_list_versions (project_id, version_no, title, source_file_name, summary_json, created_by, created_by_name)
SELECT
  p.id,
  1,
  '清单 V1',
  '初始基线清单',
  jsonb_build_object(
    'addedCount', (SELECT COUNT(*)::int FROM project_items pi WHERE pi.project_id = p.id AND pi.status = 'active'),
    'modifiedCount', 0,
    'deactivatedCount', 0,
    'unchangedCount', 0,
    'activeMainCount', (SELECT COUNT(*)::int FROM project_items pi WHERE pi.project_id = p.id AND pi.status = 'active' AND pi.item_kind <> 'group' AND COALESCE(pi.item_role, CASE WHEN pi.parent_id IS NULL THEN 'main' ELSE 'accessory' END) = 'main'),
    'activeSubCount', (SELECT COUNT(*)::int FROM project_items pi WHERE pi.project_id = p.id AND pi.status = 'active' AND pi.item_kind <> 'group' AND COALESCE(pi.item_role, CASE WHEN pi.parent_id IS NULL THEN 'main' ELSE 'accessory' END) <> 'main'),
    'activeGroupCount', (SELECT COUNT(*)::int FROM project_items pi WHERE pi.project_id = p.id AND pi.status = 'active' AND pi.item_kind = 'group')
  ),
  p.owner_user_id,
  p.owner_name
FROM projects p
WHERE EXISTS (SELECT 1 FROM project_items pi WHERE pi.project_id = p.id)
ON CONFLICT (project_id, version_no) DO NOTHING;

-- ============================================================
-- 2) proposal_versions.accepted_item_revisions_json ("保持现报")
-- ============================================================
ALTER TABLE proposal_versions
  ADD COLUMN IF NOT EXISTS accepted_item_revisions_json jsonb NOT NULL DEFAULT '{}'::jsonb;

-- ============================================================
-- 3) Internal helper: sync invitation scope to active list
-- ============================================================
CREATE OR REPLACE FUNCTION v2_internal_sync_invitation_scope_to_active_list(
  p_project_id uuid,
  p_inv_id uuid,
  p_occurred_at timestamptz,
  p_actor_name text DEFAULT NULL
) RETURNS uuid
LANGUAGE plpgsql SECURITY INVOKER AS $$
DECLARE
  v_inv rfq_invitations%ROWTYPE;
  v_list_ver int;
  v_old_scope_id uuid;
  v_new_corr_id uuid;
  v_needs_sync boolean := false;
BEGIN
  SELECT * INTO v_inv
  FROM rfq_invitations
  WHERE id = p_inv_id AND project_id = p_project_id
  FOR UPDATE;

  IF NOT FOUND OR v_inv.current_scope_correspondence_id IS NULL THEN
    RETURN v_inv.current_scope_correspondence_id;
  END IF;

  v_old_scope_id := v_inv.current_scope_correspondence_id;

  -- Check if any active project_item is missing or at an older revision, or if any inactive item remains in scope
  SELECT (
    EXISTS (
      SELECT 1
      FROM project_items pi
      LEFT JOIN scope_items si
        ON si.correspondence_id = v_old_scope_id
       AND si.project_item_id = pi.id
      WHERE pi.project_id = p_project_id
        AND pi.status = 'active'
        AND pi.current_revision_id IS NOT NULL
        AND (si.id IS NULL OR si.item_requirement_revision_id IS DISTINCT FROM pi.current_revision_id)
    )
    OR EXISTS (
      SELECT 1
      FROM scope_items si
      JOIN project_items pi ON pi.id = si.project_item_id
      WHERE si.correspondence_id = v_old_scope_id
        AND pi.status <> 'active'
    )
  ) INTO v_needs_sync;

  IF NOT v_needs_sync THEN
    RETURN v_old_scope_id;
  END IF;

  SELECT COALESCE(active_list_version_no, 1) INTO v_list_ver
  FROM projects
  WHERE id = p_project_id;

  v_new_corr_id := gen_random_uuid();

  INSERT INTO correspondence (
    id, project_id, invitation_id, direction, event_type, delivery_status,
    prev_scope_correspondence_id, occurred_at, channel, actor_name, summary
  ) VALUES (
    v_new_corr_id,
    p_project_id,
    p_inv_id,
    'outbound',
    'scope_change',
    'notified',
    v_old_scope_id,
    COALESCE(p_occurred_at, CURRENT_TIMESTAMP),
    'wechat',
    COALESCE(NULLIF(TRIM(p_actor_name), ''), v_inv.owner_name, '系统'),
    '同步至当前激活设备清单 V' || v_list_ver
  );

  INSERT INTO scope_items (
    project_id, invitation_id, correspondence_id, project_item_id,
    item_requirement_revision_id, source_package_id, source_package_name,
    inquiry_quantity, snapshot_item_code, snapshot_parent_id, snapshot_sort_order, change_kind
  )
  SELECT
    p_project_id,
    p_inv_id,
    v_new_corr_id,
    pi.id,
    pi.current_revision_id,
    prev_si.source_package_id,
    prev_si.source_package_name,
    prev_si.inquiry_quantity,
    pi.item_code,
    pi.parent_id,
    pi.sort_order,
    CASE
      WHEN prev_si.id IS NULL THEN 'added'
      WHEN prev_si.item_requirement_revision_id IS DISTINCT FROM pi.current_revision_id THEN 'amended'
      ELSE 'carried'
    END
  FROM project_items pi
  LEFT JOIN scope_items prev_si
    ON prev_si.correspondence_id = v_old_scope_id
   AND prev_si.project_item_id = pi.id
  WHERE pi.project_id = p_project_id
    AND pi.status = 'active'
    AND pi.current_revision_id IS NOT NULL;

  UPDATE rfq_invitations
  SET current_scope_correspondence_id = v_new_corr_id
  WHERE id = p_inv_id AND project_id = p_project_id;

  RETURN v_new_corr_id;
END;
$$;

-- ============================================================
-- 4) Atomic command: v2_cmd_accept_list_change ("保持现报 / 免重报")
-- ============================================================
CREATE OR REPLACE FUNCTION v2_cmd_accept_list_change(p jsonb)
RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER AS $$
DECLARE
  pid uuid := (p->>'projectId')::uuid;
  iid uuid := (p->>'invitationId')::uuid;
  vid uuid := (p->>'proposalVersionId')::uuid;
  idem text := NULLIF(btrim(p->>'idempotencyKey'), '');
  phash text := COALESCE(NULLIF(btrim(p->>'payloadHash'), ''), '');
  prev command_receipts%ROWTYPE;
  inv rfq_invitations%ROWTYPE;
  sp supplier_proposals%ROWTYPE;
  pv proposal_versions%ROWTYPE;
  v_patch jsonb := '{}'::jsonb;
  v_merged jsonb;
  v_count int := 0;
  v_resp jsonb;
BEGIN
  IF NOT (v2_rls_is_trusted_service_caller() OR v2_rls_can_write_price(pid)) THEN
    RAISE EXCEPTION 'FORBIDDEN: 需要看价和写入权限';
  END IF;
  IF idem IS NULL THEN
    RAISE EXCEPTION 'INVALID_ACTION: 缺少幂等键 idempotencyKey';
  END IF;

  SELECT * INTO prev
  FROM command_receipts
  WHERE project_id = pid AND command_type = 'accept_list_change' AND idempotency_key = idem;
  IF FOUND THEN
    IF prev.payload_hash IS DISTINCT FROM phash THEN
      RAISE EXCEPTION 'IDEMPOTENCY_CONFLICT: 相同幂等键提交了不同内容';
    END IF;
    RETURN prev.response_json || jsonb_build_object('replayed', true);
  END IF;

  SELECT * INTO inv FROM rfq_invitations WHERE id = iid AND project_id = pid FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_FOUND: 找不到对应的询价记录';
  END IF;

  SELECT * INTO pv
  FROM proposal_versions
  WHERE id = vid AND project_id = pid AND invitation_id = iid
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_FOUND: 找不到对应的报价版本';
  END IF;

  SELECT * INTO sp
  FROM supplier_proposals
  WHERE id = pv.proposal_id AND project_id = pid AND status = 'active'
  FOR UPDATE;
  IF NOT FOUND OR sp.latest_version_id IS DISTINCT FROM pv.id THEN
    RAISE EXCEPTION 'LOCK_CONFLICT: 仅可对当前最新有效报价执行保持现报';
  END IF;

  IF p ? 'itemIds' AND jsonb_typeof(p->'itemIds') = 'array' AND jsonb_array_length(p->'itemIds') > 0 THEN
    SELECT COALESCE(jsonb_object_agg(pi.id::text, pi.current_revision_id::text), '{}'::jsonb), COUNT(*)::int
    INTO v_patch, v_count
    FROM project_items pi
    WHERE pi.project_id = pid
      AND pi.status = 'active'
      AND pi.current_revision_id IS NOT NULL
      AND pi.id::text IN (SELECT jsonb_array_elements_text(p->'itemIds'));
  ELSE
    SELECT COALESCE(jsonb_object_agg(t.item_id::text, t.rev_id::text), '{}'::jsonb), COUNT(*)::int
    INTO v_patch, v_count
    FROM (
      SELECT DISTINCT pi.id AS item_id, pi.current_revision_id AS rev_id
      FROM quote_lines ql
      JOIN quote_line_items qli ON qli.quote_line_id = ql.id
      JOIN project_items pi ON pi.id = qli.project_item_id AND pi.project_id = pid
      WHERE ql.proposal_version_id = pv.id
        AND ql.response_type = 'offered'
        AND qli.coverage_role IN ('supply_primary', 'supply_included')
        AND pi.status = 'active'
        AND pi.current_revision_id IS NOT NULL
    ) t;
  END IF;

  v_merged := COALESCE(pv.accepted_item_revisions_json, '{}'::jsonb) || v_patch;

  UPDATE proposal_versions
  SET accepted_item_revisions_json = v_merged
  WHERE id = pv.id AND project_id = pid;

  v_resp := jsonb_build_object(
    'ok', true,
    'replayed', false,
    'proposalVersionId', pv.id,
    'acceptedCount', v_count,
    'acceptedItemRevisions', v_merged
  );

  INSERT INTO command_receipts (project_id, command_type, idempotency_key, payload_hash, response_json)
  VALUES (pid, 'accept_list_change', idem, phash, v_resp);

  RETURN v_resp;
END;
$$;

-- ============================================================
-- 5) Update v2_cmd_clarification_action: sync active list on send when requested
-- ============================================================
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
 should_sync_scope boolean := false;
 result jsonb;
BEGIN
 SELECT * INTO inv FROM rfq_invitations WHERE id=iid AND project_id=pid FOR UPDATE;
 IF NOT FOUND OR nullif(trim(idem),'') IS NULL THEN RAISE EXCEPTION 'NOT_FOUND: 找不到询价'; END IF;
 SELECT * INTO prev FROM command_receipts WHERE project_id=pid AND command_type='clarify' AND idempotency_key=idem;
 IF FOUND THEN
   IF prev.payload_hash IS DISTINCT FROM p->>'payloadHash' THEN RAISE EXCEPTION 'IDEMPOTENCY_CONFLICT'; END IF;
   RETURN prev.response_json;
 END IF;
 IF NOT v2_check_invitation_writable(pid,iid) OR inv.lock_version IS DISTINCT FROM (p->>'expectedLockVersion')::int THEN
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
     IF (src.direction='inbound' AND EXISTS(SELECT FROM clarification_refs f
         WHERE f.clarification_id=issue.id AND f.ref_role='inbound_correspondence' AND f.correspondence_id<>rid))
       OR (src.direction='inbound' AND (issue.status<>'replied_pending_verify' AND (issue.status<>'resolved' OR issue.resolved_at IS DISTINCT FROM src.occurred_at)))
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
       OR (op='reply' AND issue.status NOT IN ('sent','replied_pending_verify'))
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

     -- If sending a list-change re-quote clarification (or explicitly syncing active list),
     -- advance invitation scope to the active list right before recording clarification_out
     -- so subsequent v2+ quotes bind cleanly to the upgraded list.
     IF op='send' THEN
       should_sync_scope := COALESCE((p->>'syncActiveListScope')::boolean, false)
         OR EXISTS (
           SELECT 1 FROM clarifications q
           WHERE q.id = ANY(ids)
             AND (COALESCE(q.review_context->>'listChangeRequote', 'false') = 'true' OR q.issue_type = 'scope')
         );
       IF should_sync_scope THEN
         PERFORM v2_internal_sync_invitation_scope_to_active_list(
           pid, iid, current_timestamp - interval '1 millisecond', p->>'actorName'
         );
       END IF;
     END IF;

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

-- ============================================================
-- 6) Update v2_cmd_record_correspondence: auto-sync scope on voluntary update after list upgrade
-- ============================================================
CREATE OR REPLACE FUNCTION v2_cmd_record_correspondence(p_payload jsonb)
RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER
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
  inv rfq_invitations%ROWTYPE;
  parent correspondence%ROWTYPE;
  sid uuid := (p_payload->>'targetProposalId')::uuid;
  basis uuid := (p_payload->>'basedOnScopeId')::uuid;
  parent_id uuid := (p_payload->>'supplementTo')::uuid;
  at_time timestamptz(3) := COALESCE(NULLIF(p_payload->>'occurredAt', '')::timestamptz, clock_timestamp());
  idem text := NULLIF(btrim(p_payload->>'idempotencyKey'), '');
  actor text := NULLIF(btrim(p_payload->>'actorId'), '');
  is_update boolean;
  docs jsonb := COALESCE(p_payload->'documentLinks', '[]');
  v_doc jsonb;
  v_clar_id uuid;
  prior correspondence%ROWTYPE;
  v_final_lock integer;
  v_list_ver integer := 1;
BEGIN
  SELECT * INTO inv FROM rfq_invitations WHERE id = v_inv_id AND project_id = v_project_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND: invitation not found'; END IF;
  IF NOT (v2_rls_is_trusted_service_caller() OR v2_rls_can_write_price(v_project_id)) THEN
    RAISE EXCEPTION 'FORBIDDEN: 需要看价和写入权限'; END IF;

  SELECT * INTO prior FROM correspondence WHERE invitation_id = v_inv_id AND idempotency_key = idem;
  IF FOUND THEN
    IF prior.payload_hash IS DISTINCT FROM p_payload->>'payloadHash'
       OR (prior.target_proposal_id IS NOT NULL AND NOT EXISTS(SELECT FROM command_receipts
         WHERE project_id = v_project_id AND command_type = 'supplier_update' AND idempotency_key = prior.id::text
           AND response_json->>'actorId' = actor AND (v2_rls_is_trusted_service_caller() OR actor = v2_rls_uid())))
    THEN RAISE EXCEPTION 'IDEMPOTENCY_CONFLICT'; END IF;
    RETURN jsonb_build_object(
      'ok', true,
      'correspondenceId', prior.id,
      'invitationLockVersion', inv.lock_version,
      'replayed', true
    );
  END IF;

  IF parent_id IS NOT NULL THEN
    SELECT * INTO parent FROM correspondence WHERE id = parent_id AND invitation_id = v_inv_id
      AND direction = 'inbound' AND delivery_status = 'received' AND supplement_to IS NULL;
    IF NOT FOUND OR v_event_type IS DISTINCT FROM 'inbound_files' OR jsonb_array_length(docs) = 0 OR parent_id = v_corr_id
       OR at_time < COALESCE(parent.occurred_at, parent._created_at) THEN
      RAISE EXCEPTION 'LOCK_CONFLICT: 请选择有效主来件并核对补件时间与文件'; END IF;
  END IF;

  is_update := v_event_type = 'supplier_update' OR COALESCE(parent.event_type = 'supplier_update', false);
  IF is_update THEN
    IF parent_id IS NOT NULL THEN
      IF (sid IS NOT NULL AND sid <> parent.target_proposal_id) OR (basis IS NOT NULL AND basis <> parent.based_on_scope_id)
        OR EXISTS (SELECT FROM proposal_versions WHERE primary_correspondence_id = parent_id) THEN
        RAISE EXCEPTION 'LOCK_CONFLICT: 主动更新已发布或方案与范围不符'; END IF;
      sid := parent.target_proposal_id;
      basis := parent.based_on_scope_id;
    ELSE
      SELECT COALESCE(active_list_version_no, 1) INTO v_list_ver FROM projects WHERE id = v_project_id;
      IF v_list_ver > 1 AND basis IS NOT NULL AND basis = inv.current_scope_correspondence_id
         AND COALESCE((p_payload->>'syncActiveListScope')::boolean, true) THEN
        basis := v2_internal_sync_invitation_scope_to_active_list(
          v_project_id, v_inv_id, LEAST(at_time, CURRENT_TIMESTAMP) - interval '1 millisecond', NULLIF(p_payload->>'actorName', '')
        );
        SELECT * INTO inv FROM rfq_invitations WHERE id = v_inv_id AND project_id = v_project_id;
      END IF;
    END IF;
    IF actor IS NULL OR (NOT v2_rls_is_trusted_service_caller() AND actor IS DISTINCT FROM v2_rls_uid())
       OR NOT EXISTS(SELECT FROM project_members WHERE project_id = v_project_id AND user_id = actor
         AND role IN ('owner', 'editor') AND can_view_price)
      THEN RAISE EXCEPTION 'FORBIDDEN: 登记身份不符'; END IF;
    IF v_direction IS DISTINCT FROM 'inbound' OR v_delivery_status IS DISTINCT FROM 'received'
       OR p_payload->>'requestId' IS NOT NULL OR jsonb_array_length(COALESCE(p_payload->'answeredClarificationIds', '[]')) <> 0
       OR sid IS NULL OR basis IS NULL OR inv.current_scope_correspondence_id IS DISTINCT FROM basis
       OR inv.lock_version IS DISTINCT FROM (p_payload->>'expectedLockVersion')::integer
       OR idem IS NULL OR NULLIF(btrim(p_payload->>'payloadHash'), '') IS NULL
       OR COALESCE(p_payload->>'summary', '') !~ '[^[:space:]]' OR jsonb_array_length(docs) = 0
       OR NOT EXISTS (SELECT FROM correspondence WHERE invitation_id = v_inv_id AND id = basis
          AND direction = 'outbound' AND delivery_status = 'notified' AND event_type IN ('initial_rfq', 'scope_change')
          AND COALESCE(occurred_at, _created_at) <= at_time) THEN
      RAISE EXCEPTION 'LOCK_CONFLICT: 主动更新须有当前方案、范围、锁、摘要和原件，不能关联我方要求'; END IF;
    PERFORM 1 FROM supplier_proposals WHERE id = sid AND invitation_id = v_inv_id AND latest_version_id IS NOT NULL FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'LOCK_CONFLICT: 本方案尚无首报或不属于本轮'; END IF;
  ELSIF sid IS NOT NULL OR basis IS NOT NULL OR v_event_type IS NULL
     OR (v_direction = 'inbound') IS DISTINCT FROM (v_event_type IN ('inbound_files', 'clarification_in'))
     OR v_event_type NOT IN ('inbound_files', 'clarification_in', 'follow_up', 'clarification_out')
     OR (v_direction = 'inbound') IS DISTINCT FROM (v_delivery_status = 'received') THEN
    RAISE EXCEPTION 'LOCK_CONFLICT: 请核对往来方向和类型';
  END IF;

  IF NOT v2_check_invitation_writable(v_project_id, v_inv_id, sid) THEN
    RAISE EXCEPTION 'LOCK_CONFLICT: 当前轮次或方案不可写'; END IF;

  IF v_direction = 'inbound' AND NOT is_update THEN
    SELECT * INTO req FROM correspondence WHERE id = (p_payload->>'requestId')::uuid AND invitation_id = v_inv_id
      AND direction = 'outbound' AND delivery_status = 'notified'
      AND event_type IN ('initial_rfq', 'scope_change', 'clarification_out', 'follow_up')
      AND NOT (event_type = 'follow_up' AND TRIM(COALESCE(summary, '')) IN ('撤回澄清', '停询通知', '撤回本轮询价'));
    IF NOT FOUND OR NOT EXISTS (SELECT 1 FROM correspondence c WHERE c.invitation_id = v_inv_id
      AND c.direction = 'outbound' AND c.delivery_status = 'notified' AND c.event_type IN ('initial_rfq', 'scope_change')
      AND COALESCE(c.occurred_at, c._created_at) <= COALESCE(req.occurred_at, req._created_at)) THEN
      RAISE EXCEPTION 'LOCK_CONFLICT: 请先登记本轮已发询价和对应的我方要求';
    END IF;
    IF COALESCE(req.occurred_at, req._created_at) > at_time THEN
      RAISE EXCEPTION 'LOCK_CONFLICT: 回复时间早于我方要求';
    END IF;
    IF parent_id IS NOT NULL THEN
      IF parent.request_id IS DISTINCT FROM req.id AND NOT EXISTS (
        SELECT FROM proposal_versions WHERE primary_correspondence_id = parent.id AND request_id = req.id
      ) THEN RAISE EXCEPTION 'LOCK_CONFLICT: 补件与我方要求不符'; END IF;
    ELSIF req.event_type <> 'clarification_out' AND (
      EXISTS (SELECT FROM correspondence c WHERE c.request_id = req.id AND c.direction = 'inbound'
        AND c.delivery_status = 'received' AND (c.event_type <> 'clarification_in' OR v_event_type <> 'inbound_files'))
      OR EXISTS (SELECT FROM proposal_versions v WHERE v.invitation_id = v_inv_id AND v.request_id = req.id)
    ) THEN RAISE EXCEPTION 'LOCK_CONFLICT: 此要求已有回复，补件请选择原回复'; END IF;
    IF EXISTS (SELECT 1 FROM jsonb_array_elements_text(COALESCE(p_payload->'answeredClarificationIds', '[]')) x
      WHERE NOT EXISTS (SELECT 1 FROM clarification_refs r JOIN clarifications q ON q.id = r.clarification_id
        WHERE r.clarification_id = x::uuid AND r.correspondence_id = req.id AND r.ref_role = 'outbound_correspondence'
          AND q.status IN ('sent', 'replied_pending_verify') AND q.scope_kind = 'supplier')) THEN
      RAISE EXCEPTION 'LOCK_CONFLICT: 澄清答复与我方要求不符';
    END IF;
  END IF;

  INSERT INTO correspondence (
    id, project_id, invitation_id, direction, event_type, delivery_status,
    target_proposal_id, based_on_scope_id, request_id, supplement_to, idempotency_key, payload_hash, occurred_at, channel, actor_name, summary, detail_note
  ) VALUES (
    v_corr_id, v_project_id, v_inv_id, v_direction, v_event_type, v_delivery_status,
    sid, basis, req.id, parent_id, idem, p_payload->>'payloadHash',
    at_time,
    COALESCE(NULLIF(p_payload->>'channel', ''), 'wechat'),
    NULLIF(p_payload->>'actorName', ''),
    p_payload->>'summary',
    NULLIF(p_payload->>'detailNote', '')
  );

  IF p_payload ? 'documentLinks' AND jsonb_typeof(p_payload->'documentLinks') = 'array' THEN
    FOR v_doc IN SELECT * FROM jsonb_array_elements(p_payload->'documentLinks') LOOP
      PERFORM 1 FROM documents d WHERE d.project_id = v_project_id AND d.id = (v_doc->>'documentId')::uuid
        AND d.doc_scope = 'project' AND (d.supplier_id IS NULL OR d.supplier_id = inv.supplier_id)
        AND (NOT is_update OR (d.contains_price AND d.content_sha256 ~ '^[a-f0-9]{64}$'
          AND d.file_size > 0 AND NULLIF(btrim(d.storage_path), '') IS NOT NULL)) FOR SHARE;
      IF NOT FOUND OR EXISTS (SELECT FROM document_links WHERE correspondence_id = v_corr_id
         AND document_id = (v_doc->>'documentId')::uuid) THEN
        RAISE EXCEPTION 'LOCK_CONFLICT: 附件重复、原件未受保护或厂家不一致'; END IF;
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

  v_final_lock := inv.lock_version;
  IF is_update THEN
    UPDATE rfq_invitations SET lock_version = lock_version + 1 WHERE id = v_inv_id RETURNING lock_version INTO v_final_lock;
    INSERT INTO command_receipts(project_id, command_type, idempotency_key, payload_hash, response_json)
      VALUES(v_project_id, 'supplier_update', v_corr_id::text, p_payload->>'payloadHash',
        jsonb_build_object('correspondenceId', v_corr_id, 'actorId', actor, 'registrationKey', idem));
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'correspondenceId', v_corr_id,
    'invitationLockVersion', v_final_lock
  );
END;
$$;

-- ============================================================
-- 7) Update v2_cmd_awards & v2_cmd_verified_awards: honor accepted_item_revisions_json
-- ============================================================
CREATE OR REPLACE FUNCTION v2_cmd_awards(p jsonb) RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER AS $$
DECLARE
  pid uuid := (p->>'projectId')::uuid;
  idem text := NULLIF(p->>'idempotencyKey', '');
  actor text := p->>'actorId';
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
  result jsonb := '[]';
BEGIN
  PERFORM 1 FROM projects WHERE id = pid AND status = 'active' FOR UPDATE;
  IF NOT FOUND OR idem IS NULL OR COALESCE(jsonb_array_length(p->'changes'), 0) = 0 THEN
    RAISE EXCEPTION 'LOCK_CONFLICT: 请核对项目和锁定内容';
  END IF;
  SELECT * INTO r FROM command_receipts WHERE project_id = pid AND command_type = 'award' AND idempotency_key = idem;
  IF FOUND THEN
    IF r.payload_hash <> p->>'payloadHash' THEN RAISE EXCEPTION 'IDEMPOTENCY_CONFLICT'; END IF;
    RETURN r.response_json;
  END IF;
  PERFORM 1 FROM project_items WHERE project_id = pid ORDER BY id FOR UPDATE;
  PERFORM 1 FROM rfq_invitations WHERE project_id = pid ORDER BY id FOR UPDATE;
  FOR x IN SELECT value FROM jsonb_array_elements(p->'changes') LOOP
    IF x->>'previousId' IS NOT NULL THEN
      SELECT * INTO a FROM purchase_awards WHERE project_id = pid AND id = (x->>'previousId')::uuid
        AND withdrawn_at IS NULL AND lock_version = (x->>'expectedLockVersion')::int FOR UPDATE;
      IF NOT FOUND THEN RAISE EXCEPTION 'LOCK_CONFLICT: 锁定结果已变化，请刷新'; END IF;
      IF x->>'action' = 'commit' AND NULLIF(TRIM(x->>'note'), '') IS NOT NULL AND a.commitment IS NULL THEN
        UPDATE purchase_awards SET commitment = x->>'note', lock_version = lock_version + 1 WHERE id = a.id;
        CONTINUE;
      END IF;
      IF x->>'action' NOT IN ('release', 'replace') OR x->>'action' IS NULL THEN RAISE EXCEPTION 'LOCK_CONFLICT: 请明确操作'; END IF;
      IF a.commitment IS NOT NULL AND NULLIF(TRIM(x->>'released'), '') IS NULL THEN RAISE EXCEPTION 'LOCK_CONFLICT: 已对外确认，须先登记解除或更正结果'; END IF;
      UPDATE purchase_awards SET withdrawn_at = current_timestamp, withdrawn_by = actor, reason = x->>'note', released = x->>'released', lock_version = lock_version + 1 WHERE id = a.id;
      IF x->>'action' = 'release' THEN CONTINUE; END IF;
    ELSIF x->>'action' IS DISTINCT FROM 'lock' THEN RAISE EXCEPTION 'LOCK_CONFLICT: 缺少原锁定记录';
    END IF;

    SELECT pv.*, inv.supplier_id, rr.event_key, rr.round_no INTO v FROM proposal_versions pv
    JOIN supplier_proposals sp ON sp.latest_version_id = pv.id AND sp.status = 'active'
    JOIN rfq_invitations inv ON inv.id = pv.invitation_id
    JOIN rfq_rounds rr ON rr.id = inv.round_id AND rr.status = 'active'
    JOIN project_suppliers ps ON ps.project_id = pid AND ps.supplier_id = inv.supplier_id AND ps.participation_status = 'active'
    JOIN rfq_event_suppliers es ON es.project_id = pid AND es.supplier_id = inv.supplier_id AND es.event_key = rr.event_key AND es.stage IN ('active', 'shortlisted')
    WHERE pv.id = (x->>'versionId')::uuid AND pv.project_id = pid
      AND inv.current_scope_correspondence_id = pv.based_on_scope_correspondence_id AND inv.status IN ('responded', 'clarifying', 'sent_waiting')
      AND (pv.valid_until IS NULL OR pv.valid_until::date >= (now() AT TIME ZONE 'Asia/Shanghai')::date)
      AND NOT v2_has_newer_issued_round(inv.id)
      FOR UPDATE OF sp, ps, es;
    IF NOT FOUND THEN RAISE EXCEPTION 'LOCK_CONFLICT: 已换轮、待重报、已过期或报价失效'; END IF;
    IF x->>'action' = 'replace' AND (a.event_key <> v.event_key OR a.supplier_id <> v.supplier_id) THEN RAISE EXCEPTION 'LOCK_CONFLICT: 改锁须对应原厂原事项'; END IF;
    IF NOT EXISTS(SELECT 1 FROM document_links WHERE project_id = pid AND proposal_version_id = v.id AND link_purposes_json ? 'quote') THEN
      RAISE EXCEPTION 'LOCK_CONFLICT: 请先补齐本版报价原件';
    END IF;
    IF COALESCE(jsonb_array_length(x->'entries'), 0) = 0 THEN RAISE EXCEPTION 'LOCK_CONFLICT: 未选择设备'; END IF;
    resolved := '[]';
    FOR entry IN SELECT value FROM jsonb_array_elements(x->'entries') LOOP
      SELECT i.id, i.item_code, i.current_revision_id, rq.unit, rq.quantity_num, rq.name INTO req FROM project_items i
       JOIN item_requirement_revisions rq ON rq.id = i.current_revision_id
       WHERE i.id = (entry->>'itemId')::uuid AND i.project_id = pid AND i.item_kind = 'demand' AND i.status = 'active'
        AND i.current_revision_id = (entry->>'revisionId')::uuid
        AND (
          COALESCE(v.accepted_item_revisions_json ->> i.id::text, '') = i.current_revision_id::text
          OR NOT EXISTS (
            SELECT 1 FROM scope_items si
            WHERE si.correspondence_id = v.based_on_scope_correspondence_id
              AND si.project_item_id = i.id
              AND si.item_requirement_revision_id <> i.current_revision_id
          )
        );
      IF NOT FOUND OR req.quantity_num IS NULL OR NULLIF(TRIM(req.unit), '') IS NULL THEN RAISE EXCEPTION 'LOCK_CONFLICT: 需求已变化或数量单位不明确'; END IF;
      IF EXISTS(SELECT 1 FROM jsonb_array_elements(resolved) e WHERE e->>'itemId' = req.id::text) THEN RAISE EXCEPTION 'LOCK_CONFLICT: 设备重复'; END IF;
      SELECT l.*, li.offered_qty_num, COALESCE(v2_review_unit(l), li.offered_unit) AS offered_unit INTO line FROM quote_lines l JOIN quote_line_items li ON li.quote_line_id = l.id
       WHERE l.id = (entry->>'lineId')::uuid AND l.proposal_version_id = v.id AND li.project_item_id = req.id AND li.coverage_role IN ('supply_primary', 'supply_included')
       AND l.response_type = 'offered' AND l.pricing_role IN ('single_item', 'free_of_charge', 'bundle_total', 'included_in_line')
       AND v2_review_level(l) IN ('normal', 'conforming')
       AND NOT EXISTS(SELECT 1 FROM quote_lines fee WHERE fee.proposal_version_id = v.id
         AND fee.pricing_role = 'separate_fee' AND fee.fee_binding_mode = 'mandatory'
         AND (fee.required_with_quote_line_id = l.id OR (fee.required_with_quote_line_id IS NULL AND EXISTS(
           SELECT 1 FROM quote_line_items fl WHERE fl.quote_line_id = fee.id AND fl.project_item_id = req.id)))
         AND (fee.required_with_quote_line_id IS NULL OR v2_review_level(fee) NOT IN ('normal', 'conforming')
           OR fee.response_type <> 'offered' OR fee.supplier_line_total_minor IS NULL OR fee.supplier_line_total_minor < 0
           OR fee.computed_line_total_minor <> fee.supplier_line_total_minor))
       AND (l.computed_line_total_minor IS NULL OR l.supplier_line_total_minor IS NULL OR l.computed_line_total_minor = l.supplier_line_total_minor);
      IF NOT FOUND THEN RAISE EXCEPTION 'LOCK_CONFLICT: % 未找到对应有效报价行', req.item_code; END IF;
      qty := (entry->>'qty')::numeric;
      offered := COALESCE(line.offered_qty_num, line.quantity_num);
      IF qty IS NULL OR qty <= 0 OR qty::text IN ('NaN', 'Infinity') OR offered IS NULL OR qty > offered OR COALESCE(NULLIF(line.offered_unit, ''), line.unit) IS DISTINCT FROM req.unit THEN
        RAISE EXCEPTION 'LOCK_CONFLICT: % 数量超出实报或单位不匹配', req.item_code;
      END IF;
      IF qty <> offered AND (EXISTS(SELECT 1 FROM quote_lines f WHERE f.required_with_quote_line_id = line.id
         AND f.fee_binding_mode = 'mandatory') OR line.unit_price_decimal IS NULL OR line.pricing_role <> 'single_item' OR NULLIF(line.condition_note, '') IS NOT NULL
        OR jsonb_array_length(COALESCE(v.commercial_conditions_json, '[]')) > 0 OR EXISTS(SELECT 1 FROM quote_lines WHERE proposal_version_id = v.id AND pricing_role = 'discount')) THEN
        RAISE EXCEPTION 'LOCK_CONFLICT: % 无法直接拆量，请先让厂家重报', req.item_code;
      END IF;
      IF line.pricing_role IN ('free_of_charge', 'included_in_line') THEN amount := 0;
      ELSIF line.pricing_role = 'bundle_total' THEN
        amount := CASE WHEN EXISTS(SELECT 1 FROM jsonb_array_elements(resolved) e WHERE e->>'lineId' = line.id::text) THEN 0 ELSE line.supplier_line_total_minor END;
      ELSIF qty = offered AND line.supplier_line_total_minor IS NOT NULL THEN amount := line.supplier_line_total_minor;
      ELSE amount := round(line.unit_price_decimal * qty * power(10::numeric, v.minor_unit)); END IF;
      IF NOT EXISTS(SELECT 1 FROM jsonb_array_elements(resolved) e WHERE e->>'lineId' = line.id::text) THEN
        amount := amount + COALESCE((SELECT sum(f.supplier_line_total_minor) FROM quote_lines f
          WHERE f.proposal_version_id = v.id AND f.required_with_quote_line_id = line.id
            AND f.pricing_role = 'separate_fee' AND f.fee_binding_mode = 'mandatory'), 0);
      END IF;
      IF amount IS NULL OR amount < 0 THEN RAISE EXCEPTION 'LOCK_CONFLICT: % 缺少可采用的价格', req.item_code; END IF;
      resolved := resolved || jsonb_build_array(jsonb_build_object('itemId', req.id, 'revisionId', req.current_revision_id, 'code', req.item_code,
       'qty', qty::text, 'unit', req.unit, 'amount', amount::text, 'lineId', line.id, 'currency', v.currency, 'minorUnit', v.minor_unit));
    END LOOP;
    IF EXISTS(SELECT 1 FROM quote_lines l JOIN quote_line_items li ON li.quote_line_id = l.id
        WHERE l.proposal_version_id = v.id AND li.coverage_role IN ('supply_primary', 'supply_included')
        AND (l.id IN (SELECT (e->>'lineId')::uuid FROM jsonb_array_elements(resolved) e)
         OR l.included_in_quote_line_id IN (SELECT (e->>'lineId')::uuid FROM jsonb_array_elements(resolved) e))
        AND NOT EXISTS(SELECT 1 FROM jsonb_array_elements(resolved) e WHERE e->>'itemId' = li.project_item_id::text AND e->>'lineId' = l.id::text))
      OR EXISTS(SELECT 1 FROM quote_lines l JOIN jsonb_array_elements(resolved) e ON e->>'lineId' = l.id::text
        WHERE l.included_in_quote_line_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM jsonb_array_elements(resolved) z WHERE z->>'lineId' = l.included_in_quote_line_id::text))
      THEN RAISE EXCEPTION 'LOCK_CONFLICT: 整套或已含配套不可单独采用'; END IF;
    INSERT INTO purchase_awards(project_id, supplier_id, event_key, invitation_id, version_id, entries, actor_id)
     VALUES(pid, v.supplier_id, v.event_key, v.invitation_id, v.id, resolved, actor);
    result := result || resolved;
  END LOOP;
  SELECT i.item_code, rq.quantity_num, sum((e->>'qty')::numeric) used INTO r FROM purchase_awards aw
    CROSS JOIN LATERAL jsonb_array_elements(aw.entries) e JOIN project_items i ON i.id = (e->>'itemId')::uuid
    JOIN item_requirement_revisions rq ON rq.id = i.current_revision_id
    WHERE aw.project_id = pid AND aw.withdrawn_at IS NULL GROUP BY i.id, i.item_code, rq.quantity_num
    HAVING sum((e->>'qty')::numeric) > rq.quantity_num LIMIT 1;
  IF FOUND THEN RAISE EXCEPTION 'LOCK_CONFLICT: % 需求 %，合计锁定 %，请调整数量', r.item_code, r.quantity_num, r.used; END IF;
  INSERT INTO command_receipts(project_id, command_type, idempotency_key, payload_hash, response_json) VALUES(pid, 'award', idem, p->>'payloadHash', result);
  RETURN result;
END $$;

CREATE OR REPLACE FUNCTION v2_cmd_verified_awards(command jsonb)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY INVOKER AS $$
DECLARE
  pid uuid := (command->>'projectId')::uuid;
  result jsonb;
  change jsonb;
  v proposal_versions%ROWTYPE;
  picked text[];
  rule jsonb;
BEGIN
  PERFORM 1 FROM projects WHERE id = pid FOR UPDATE;
  IF EXISTS (SELECT FROM command_receipts WHERE project_id = pid AND command_type = 'award'
       AND idempotency_key = command->>'idempotencyKey') THEN
    RETURN v2_cmd_awards(command);
  END IF;
  IF EXISTS (SELECT FROM jsonb_array_elements(command->'changes') ch JOIN agreement_reviews a
        ON a.version_id::text = ch->>'versionId' AND a.project_id = pid WHERE ch->>'action' IN ('lock', 'replace')
        AND a.sheet ? 'origins' AND NOT EXISTS (SELECT FROM command_receipts r WHERE r.project_id = pid
          AND r.command_type = 'quote_verified' AND r.idempotency_key = a.version_id::text)) THEN
    RETURN '{"hold":"原表未核完整，禁止锁定"}'::jsonb;
  END IF;
  result := v2_cmd_awards(command);
  FOR change IN SELECT value FROM jsonb_array_elements(command->'changes')
     WHERE value->>'action' IN ('lock', 'replace') LOOP
    SELECT * INTO STRICT v FROM proposal_versions WHERE project_id = pid AND id = (change->>'versionId')::uuid;
    IF EXISTS (SELECT FROM agreement_reviews a WHERE a.project_id = pid AND a.version_id = v.id
        AND a.sheet ? 'origins' AND NOT EXISTS (SELECT FROM command_receipts r WHERE r.project_id = pid
          AND r.command_type = 'quote_verified' AND r.idempotency_key = v.id::text)) THEN
      RAISE EXCEPTION 'LOCK_CONFLICT: 原表未核完整，禁止锁定';
    END IF;
    IF EXISTS (SELECT FROM jsonb_array_elements(change->'entries') e
       JOIN quote_lines l ON l.id = (e->>'lineId')::uuid
       LEFT JOIN scope_items si ON si.correspondence_id = v.based_on_scope_correspondence_id
         AND si.project_item_id = (e->>'itemId')::uuid
       WHERE (si.id IS NULL OR (
           si.item_requirement_revision_id IS DISTINCT FROM (e->>'revisionId')::uuid
           AND COALESCE(v.accepted_item_revisions_json ->> (e->>'itemId'), '') IS DISTINCT FROM (e->>'revisionId')
         ))
         OR (l.pricing_role IN ('single_item', 'bundle_total')
         AND COALESCE(l.supplier_line_total_minor,
           CASE WHEN l.pricing_role = 'single_item' THEN round(l.unit_price_decimal * (e->>'qty')::numeric * power(10::numeric, v.minor_unit)) END, 0) <= 0)) THEN
      RAISE EXCEPTION 'LOCK_CONFLICT: 设备不属于本轮发函修订或未明确有效价格';
    END IF;
    SELECT array_agg(DISTINCT l.id::text) INTO picked FROM quote_lines l
     JOIN jsonb_array_elements(change->'entries') e ON l.id::text = e->>'lineId' OR
      (l.required_with_quote_line_id::text = e->>'lineId' AND l.fee_binding_mode = 'mandatory' AND l.pricing_role = 'separate_fee')
     WHERE l.proposal_version_id = v.id;
    FOR rule IN SELECT value FROM jsonb_array_elements(COALESCE(v.commercial_conditions_json, '[]'))
       WHERE NULLIF(value->>'targetLineId', '') IS NULL OR value->>'targetLineId' = ANY(picked) LOOP
      IF rule->>'ruleType' = 'unclear' OR
        (rule->>'ruleType' = 'requires_lines' AND (jsonb_array_length(COALESCE(rule->'requiredLineIds', '[]')) = 0 OR
           EXISTS (SELECT FROM jsonb_array_elements_text(rule->'requiredLineIds') x WHERE NOT (x = ANY(picked))))) OR
        (rule->>'ruleType' = 'requires_full_proposal' AND EXISTS (SELECT FROM quote_lines l
          WHERE l.proposal_version_id = v.id AND l.response_type = 'offered' AND l.pricing_role IN ('single_item', 'bundle_total')
          AND NOT (l.id::text = ANY(picked)))) THEN
        RAISE EXCEPTION 'LOCK_CONFLICT: 请核实整单采购、捆绑行或未明确的商务条件';
      END IF;
    END LOOP;
    IF EXISTS (SELECT FROM agreement_reviews a CROSS JOIN LATERAL jsonb_each(a.sheet->'origins') o
       WHERE a.version_id = v.id AND o.key = ANY(picked) AND o.value->>'kind' = 'allocated'
         AND EXISTS (SELECT FROM jsonb_each(a.sheet->'origins') peer
           WHERE peer.value->>'order' = o.value->>'order' AND NOT (peer.key = ANY(picked)))) THEN
      RAISE EXCEPTION 'LOCK_CONFLICT: 我方拆分仅供核算，请整行采用或取得独立分购报价';
    END IF;
    IF EXISTS (SELECT FROM jsonb_array_elements(change->'entries') e WHERE e ? 'independentBasis'
      AND (jsonb_typeof(e->'independentBasis') <> 'string' OR length(e->>'independentBasis') > 4000)) THEN
      RAISE EXCEPTION 'LOCK_CONFLICT: 请用文字说明独立采购依据及出处';
    END IF;
    IF EXISTS (WITH RECURSIVE children AS (
      SELECT i.id, i.item_kind FROM project_items i JOIN jsonb_array_elements(change->'entries') e ON i.parent_id = (e->>'itemId')::uuid
        WHERE i.project_id = pid AND i.status = 'active' AND NULLIF(TRIM(e->>'independentBasis'), '') IS NULL
      UNION SELECT i.id, i.item_kind FROM project_items i JOIN children c ON c.id = i.parent_id
        WHERE i.project_id = pid AND i.status = 'active')
      SELECT FROM children c WHERE c.item_kind = 'demand' AND NOT EXISTS (
        SELECT FROM quote_line_items li JOIN quote_lines l ON l.id = li.quote_line_id
        JOIN project_items i ON i.id = li.project_item_id
        JOIN item_requirement_revisions rev ON rev.id = i.current_revision_id
        JOIN scope_items si ON si.correspondence_id = v.based_on_scope_correspondence_id AND si.project_item_id = i.id
          AND (si.item_requirement_revision_id = rev.id OR COALESCE(v.accepted_item_revisions_json ->> i.id::text, '') = rev.id::text)
        WHERE li.project_item_id = c.id AND l.proposal_version_id = v.id AND l.response_type = 'offered'
          AND li.coverage_role IN ('supply_primary', 'supply_included') AND v2_review_level(l) IN ('normal', 'conforming')
          AND COALESCE(li.offered_qty_num, l.quantity_num) = rev.quantity_num
          AND COALESCE(v2_review_unit(l), NULLIF(li.offered_unit, ''), l.unit) = rev.unit
          AND (l.pricing_role IN ('free_of_charge', 'included_in_line') OR
            (l.pricing_role IN ('single_item', 'bundle_total') AND l.supplier_line_total_minor > 0)))) THEN
      RAISE EXCEPTION 'LOCK_CONFLICT: 必配项缺失或待核，请先核实供货范围或取得独立报价';
    END IF;
    IF EXISTS (SELECT FROM jsonb_array_elements(change->'entries') e WHERE NULLIF(TRIM(e->>'independentBasis'), '') IS NOT NULL) THEN
      UPDATE purchase_awards aw SET entries = (
        SELECT jsonb_agg(stored.e || CASE WHEN NULLIF(TRIM(requested.e->>'independentBasis'), '') IS NOT NULL
          THEN jsonb_build_object('independentBasis', trim(requested.e->>'independentBasis')) ELSE '{}'::jsonb END ORDER BY stored.ord)
        FROM jsonb_array_elements(aw.entries) WITH ORDINALITY stored(e, ord)
        JOIN jsonb_array_elements(change->'entries') requested(e) ON requested.e->>'itemId' = stored.e->>'itemId')
      WHERE aw.project_id = pid AND aw.version_id = v.id AND aw.withdrawn_at IS NULL;
    END IF;
  END LOOP;
  IF EXISTS (WITH RECURSIVE selected AS (
     SELECT a.version_id vid, e FROM purchase_awards a CROSS JOIN LATERAL jsonb_array_elements(a.entries) e
      WHERE a.project_id = pid AND a.withdrawn_at IS NULL),
   parents AS (SELECT id child, parent_id parent FROM project_items WHERE project_id = pid AND parent_id IS NOT NULL
     UNION SELECT p.child, i.parent_id FROM parents p JOIN project_items i ON i.id = p.parent WHERE i.parent_id IS NOT NULL)
   SELECT FROM selected a JOIN selected b ON a.vid <> b.vid
     JOIN parents p ON p.parent::text = a.e->>'itemId' AND p.child::text = b.e->>'itemId'
     JOIN quote_lines l ON l.id::text = a.e->>'lineId'
     WHERE l.pricing_role = 'bundle_total' AND EXISTS (SELECT FROM jsonb_array_elements(command->'changes') op
       WHERE op->>'action' IN ('lock', 'replace') AND op->>'versionId' IN (a.vid::text, b.vid::text))) THEN
     RAISE EXCEPTION 'LOCK_CONFLICT: 整包与下属设备跨报价重复，请先确认供货范围';
  END IF;
  RETURN result;
END $$;
