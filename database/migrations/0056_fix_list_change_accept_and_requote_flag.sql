-- 0056: Fix two broken links in list-change requote & accept flow:
-- 1) v2_cmd_accept_list_change: also accept deactivated (status='inactive') items by writing 'inactive_acknowledged'.
-- 2) v2_cmd_agreement_review: honor context.listChangeRequote=true (set issue_type='scope_gap' and guard duplicate open tasks).
-- 3) v2_cmd_clarification_action: sync active list scope when sending listChangeRequote or issue_type IN ('scope_gap', 'scope').
-- Forward-only, no DO $$ blocks, no table drops.

-- ============================================================
-- 1) v2_cmd_accept_list_change ("保持现报 / 免重报", 含已取消/停用项)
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
    SELECT COALESCE(
      jsonb_object_agg(
        pi.id::text,
        CASE WHEN pi.status = 'inactive' THEN 'inactive_acknowledged' ELSE pi.current_revision_id::text END
      ),
      '{}'::jsonb
    ), COUNT(*)::int
    INTO v_patch, v_count
    FROM project_items pi
    WHERE pi.project_id = pid
      AND (pi.status = 'inactive' OR pi.current_revision_id IS NOT NULL)
      AND pi.id::text IN (SELECT jsonb_array_elements_text(p->'itemIds'));
  ELSE
    SELECT COALESCE(
      jsonb_object_agg(
        t.item_id::text,
        CASE WHEN t.status = 'inactive' THEN 'inactive_acknowledged' ELSE t.rev_id::text END
      ),
      '{}'::jsonb
    ), COUNT(*)::int
    INTO v_patch, v_count
    FROM (
      SELECT DISTINCT pi.id AS item_id, pi.status, pi.current_revision_id AS rev_id
      FROM quote_lines ql
      JOIN quote_line_items qli ON qli.quote_line_id = ql.id
      JOIN project_items pi ON pi.id = qli.project_item_id AND pi.project_id = pid
      WHERE ql.proposal_version_id = pv.id
        AND ql.response_type = 'offered'
        AND qli.coverage_role IN ('supply_primary', 'supply_included')
        AND (pi.status = 'inactive' OR pi.current_revision_id IS NOT NULL)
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
-- 2) v2_cmd_agreement_review: support listChangeRequote -> issue_type='scope_gap' + duplicate guard
-- ============================================================
CREATE OR REPLACE FUNCTION v2_cmd_agreement_review(p jsonb)
RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER AS $$
DECLARE
  pid uuid := (p->>'projectId')::uuid;
  iid uuid := (p->>'invitationId')::uuid;
  vid uuid := NULLIF(p->>'versionId', '')::uuid;
  lid uuid := NULLIF(p->>'lineId', '')::uuid;
  idem text := p->>'idempotencyKey';
  op text := p->>'action';
  ctx jsonb := p->'context';
  inv rfq_invitations%ROWTYPE;
  prev command_receipts%ROWTYPE;
  old_task clarifications%ROWTYPE;
  item jsonb := p->'field';
  pin jsonb;
  data jsonb;
  old_field jsonb;
  idx int;
  task uuid;
  result jsonb;
  suggestion text := COALESCE(p->>'suggestionId', ctx->>'suggestionId');
  scope_kind text := COALESCE(NULLIF(TRIM(p->>'scopeKind'), ''), 'supplier');
  v_issue_type text;
  target_lids uuid[] := '{}';
  elem text;
  resolved_item_ids jsonb;
  resolved_item_codes jsonb;
  resolved_proposal_id uuid;
  final_ctx jsonb;
  edit_q text;
  edit_scope text;
  edit_kind text;
  edit_blocking boolean;
  is_list_requote boolean := false;
BEGIN
  SELECT * INTO inv FROM rfq_invitations WHERE id = iid AND project_id = pid FOR UPDATE;
  IF NOT FOUND OR NULLIF(TRIM(idem), '') IS NULL THEN RAISE EXCEPTION 'NOT_FOUND: 找不到询价'; END IF;
  SELECT * INTO prev FROM command_receipts WHERE project_id = pid AND command_type = 'agreement_review' AND idempotency_key = idem;
  IF FOUND THEN
    IF prev.payload_hash IS DISTINCT FROM p->>'payloadHash' THEN RAISE EXCEPTION 'IDEMPOTENCY_CONFLICT'; END IF;
    RETURN prev.response_json;
  END IF;
  IF scope_kind NOT IN ('supplier', 'design_institute', 'internal_decision') THEN
    RAISE EXCEPTION 'INVALID_ACTION: 待办归属无效';
  END IF;
  IF op = 'task' THEN
    IF lid IS NOT NULL THEN target_lids := array_append(target_lids, lid); END IF;
    IF ctx ? 'lineIds' AND jsonb_typeof(ctx->'lineIds') = 'array' THEN
      FOR elem IN SELECT DISTINCT value FROM jsonb_array_elements_text(ctx->'lineIds') WHERE NULLIF(TRIM(value), '') IS NOT NULL LOOP
        IF NOT (elem::uuid = ANY(target_lids)) THEN
          target_lids := array_append(target_lids, elem::uuid);
        END IF;
      END LOOP;
    END IF;
    IF lid IS NULL AND cardinality(target_lids) > 0 THEN lid := target_lids[1]; END IF;
  END IF;
  IF NOT v2_check_invitation_writable(pid, iid)
     OR inv.lock_version IS DISTINCT FROM (p->>'expectedLockVersion')::int
     OR v2_has_newer_issued_round(iid)
     OR (vid IS NULL AND (op NOT IN ('task', 'edit_task') OR lid IS NOT NULL OR cardinality(target_lids) > 0))
     OR (vid IS NOT NULL AND NOT EXISTS(SELECT 1 FROM supplier_proposals WHERE latest_version_id = vid AND invitation_id = iid AND status = 'active'))
     OR (lid IS NOT NULL AND NOT EXISTS(SELECT 1 FROM quote_lines WHERE id = lid AND proposal_version_id = vid))
     OR (cardinality(target_lids) > 0 AND (
       SELECT count(*) FROM quote_lines WHERE proposal_version_id = vid AND id = ANY(target_lids)
     ) <> cardinality(target_lids))
  THEN RAISE EXCEPTION 'LOCK_CONFLICT: 请在当前轮最新报价操作，或刷新后再试'; END IF;

  FOR pin IN SELECT value FROM jsonb_array_elements(COALESCE(ctx->'pins', item->'pins', '[]')) LOOP
    IF NOT EXISTS(
      SELECT 1 FROM document_links dl
      LEFT JOIN correspondence c ON c.id = dl.correspondence_id
      LEFT JOIN review_previews rp ON rp.document_id = dl.document_id
      WHERE dl.document_id = (pin->>'documentId')::uuid AND dl.project_id = pid
        AND (dl.proposal_version_id = vid OR (c.invitation_id = iid AND c.delivery_status <> 'cancelled'
          AND (c.target_proposal_id IS NULL OR EXISTS(SELECT FROM proposal_versions pv WHERE pv.id = vid AND pv.proposal_id = c.target_proposal_id))))
        AND (pin->>'page')::int BETWEEN 1 AND COALESCE(rp.page_count, 100000)
    ) THEN RAISE EXCEPTION 'INVALID_ATTACHMENT: 请核对原件和页码'; END IF;
  END LOOP;

  IF suggestion IS NOT NULL AND EXISTS(
    SELECT 1 FROM clarifications WHERE invitation_id = iid
      AND review_context->>'versionId' = vid::text AND review_context->>'lineId' = lid::text
      AND review_context->>'suggestionId' = suggestion
  ) THEN RAISE EXCEPTION 'LOCK_CONFLICT: 这条建议已转为待办'; END IF;

  IF op = 'edit_task' THEN
    edit_q := NULLIF(TRIM(p->>'question'), '');
    IF edit_q IS NULL OR NULLIF(TRIM(p->>'taskId'), '') IS NULL THEN
      RAISE EXCEPTION 'INVALID_QUESTION: 请填写偏差说明';
    END IF;
    SELECT * INTO old_task FROM clarifications
      WHERE id = (p->>'taskId')::uuid AND project_id = pid AND invitation_id = iid FOR UPDATE;
    IF NOT FOUND OR old_task.lock_version IS DISTINCT FROM (p->>'expectedTaskLockVersion')::int THEN
      RAISE EXCEPTION 'LOCK_CONFLICT: 待办已变更，请刷新后再试';
    END IF;
    IF old_task.status <> 'open' THEN
      RAISE EXCEPTION 'LOCK_CONFLICT: 该偏差已进入澄清流程或已办结，请先撤销澄清再修改';
    END IF;
    edit_scope := COALESCE(NULLIF(TRIM(p->>'scopeKind'), ''), old_task.scope_kind);
    IF edit_scope NOT IN ('supplier', 'design_institute', 'internal_decision') THEN
      RAISE EXCEPTION 'INVALID_ACTION: 待办归属无效';
    END IF;
    IF edit_scope <> 'supplier' THEN
      edit_kind := 'internal';
    ELSE
      edit_kind := COALESCE(NULLIF(TRIM(p->>'kind'), ''), old_task.review_context->>'kind', 'clarify');
      IF edit_kind NOT IN ('deviation', 'clarify', 'internal') THEN
        RAISE EXCEPTION 'INVALID_ACTION: 偏差性质无效';
      END IF;
      IF edit_kind = 'internal' THEN edit_kind := 'clarify'; END IF;
    END IF;
    IF p ? 'blocking' AND jsonb_typeof(p->'blocking') = 'boolean' THEN
      edit_blocking := (p->>'blocking')::boolean;
    ELSE
      edit_blocking := COALESCE((old_task.review_context->>'blocking')::boolean, false);
    END IF;

    v_issue_type := CASE edit_scope
      WHEN 'design_institute' THEN 'design_verify'
      WHEN 'internal_decision' THEN 'owner_decision'
      ELSE CASE WHEN old_task.issue_type IN ('design_verify', 'owner_decision') THEN 'technical' ELSE old_task.issue_type END
    END;
    final_ctx := COALESCE(old_task.review_context, '{}'::jsonb)
      || jsonb_build_object(
        'kind', edit_kind,
        'blocking', edit_blocking,
        'editHistory', COALESCE(old_task.review_context->'editHistory', '[]'::jsonb) || jsonb_build_array(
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
      final_ctx := final_ctx || jsonb_build_object('title', left(edit_q, 120));
    END IF;
    UPDATE clarifications
      SET question = edit_q,
          scope_kind = edit_scope,
          issue_type = v_issue_type,
          review_context = final_ctx,
          lock_version = lock_version + 1
      WHERE id = old_task.id;
    task := old_task.id;

  ELSIF op = 'task' THEN
    IF NULLIF(TRIM(p->>'question'), '') IS NULL OR ctx->>'versionId' IS DISTINCT FROM COALESCE(vid::text, '')
       OR (cardinality(target_lids) = 0 AND NULLIF(ctx->>'lineId', '') IS NOT NULL)
       OR (cardinality(target_lids) > 0 AND NULLIF(ctx->>'lineId', '') IS NOT NULL AND NULLIF(ctx->>'lineId', '')::uuid <> lid) THEN
       RAISE EXCEPTION 'INVALID_QUESTION';
    END IF;
    is_list_requote := scope_kind = 'supplier' AND COALESCE((ctx->>'listChangeRequote')::boolean, false);
    IF is_list_requote AND EXISTS (
      SELECT 1 FROM clarifications
      WHERE project_id = pid
        AND invitation_id = iid
        AND status = 'open'
        AND COALESCE(review_context->>'listChangeRequote', 'false') = 'true'
    ) THEN
      RAISE EXCEPTION 'LOCK_CONFLICT: 清单变更重报事项已在待澄清列表中，请直接勾选发出';
    END IF;
    v_issue_type := CASE
      WHEN scope_kind = 'design_institute' THEN 'design_verify'
      WHEN scope_kind = 'internal_decision' THEN 'owner_decision'
      WHEN is_list_requote THEN 'scope_gap'
      ELSE 'technical'
    END;
    final_ctx := ctx;
    IF vid IS NOT NULL THEN
      SELECT proposal_id INTO resolved_proposal_id FROM proposal_versions WHERE id = vid;
      IF resolved_proposal_id IS NOT NULL AND NOT (final_ctx ? 'proposalId') THEN
        final_ctx := final_ctx || jsonb_build_object('proposalId', resolved_proposal_id::text);
      END IF;
    END IF;
    IF scope_kind <> 'supplier' THEN
      final_ctx := final_ctx || jsonb_build_object(
        'kind', 'internal',
        'blocking', CASE WHEN ctx ? 'blocking' AND jsonb_typeof(ctx->'blocking') = 'boolean' THEN (ctx->>'blocking')::boolean ELSE false END
      );
    ELSE
      IF NOT (final_ctx ? 'blocking') OR jsonb_typeof(final_ctx->'blocking') <> 'boolean' THEN
        final_ctx := final_ctx || jsonb_build_object('blocking', true);
      END IF;
      IF NOT (final_ctx ? 'kind') THEN
        final_ctx := final_ctx || jsonb_build_object('kind', 'clarify');
      END IF;
    END IF;
    IF cardinality(target_lids) > 0 THEN
      SELECT COALESCE(jsonb_agg(DISTINCT qli.project_item_id), '[]'::jsonb),
             COALESCE(jsonb_agg(DISTINCT pi.item_code) FILTER (WHERE pi.item_code IS NOT NULL), '[]'::jsonb)
      INTO resolved_item_ids, resolved_item_codes
      FROM quote_line_items qli
      LEFT JOIN project_items pi ON pi.id = qli.project_item_id AND pi.project_id = pid
      WHERE qli.quote_line_id = ANY(target_lids);
      final_ctx := final_ctx || jsonb_build_object(
        'lineId', lid::text,
        'lineIds', to_jsonb(target_lids),
        'itemIds', resolved_item_ids,
        'itemCodes', resolved_item_codes
      );
    END IF;
    INSERT INTO clarifications(project_id, invitation_id, scope_kind, issue_type, question, status, owner_user_id, owner_name, source_document_id, source_page_ref, review_context)
      VALUES(pid, iid, scope_kind, v_issue_type, p->>'question', 'open', p->>'actorId', p->>'actorName',
        (final_ctx#>>'{pins,0,documentId}')::uuid,
        CASE WHEN final_ctx#>>'{pins,0,page}' IS NOT NULL THEN 'P.' || (final_ctx#>>'{pins,0,page}') ELSE NULL END,
        final_ctx) RETURNING id INTO task;
    IF vid IS NOT NULL THEN
      INSERT INTO clarification_refs(project_id, invitation_id, clarification_id, ref_role, proposal_version_id)
        VALUES(pid, iid, task, 'raised_on_version', vid);
      IF cardinality(target_lids) > 0 THEN
        INSERT INTO clarification_refs(project_id, invitation_id, clarification_id, ref_role, project_item_id)
        SELECT DISTINCT pid, iid, task, 'target_item', project_item_id FROM quote_line_items WHERE quote_line_id = ANY(target_lids);
      END IF;
    END IF;

  ELSIF op IN ('save', 'dismiss') THEN
    INSERT INTO agreement_reviews(project_id, version_id) VALUES(pid, vid) ON CONFLICT(version_id) DO NOTHING;
    SELECT sheet INTO data FROM agreement_reviews WHERE version_id = vid FOR UPDATE;
    IF op = 'save' THEN
      IF NULLIF(item->>'lineId', '') IS DISTINCT FROM lid::text OR (lid IS NULL AND item->>'group' IS DISTINCT FROM 'line')
         OR (item ? 'quoteSection' AND (lid IS NOT NULL OR item->>'quoteSection' NOT IN ('commercial', 'technical')))
      THEN RAISE EXCEPTION 'INVALID_FIELD'; END IF;
      SELECT ord - 1, value INTO idx, old_field FROM jsonb_array_elements(data->'fields') WITH ORDINALITY a(value, ord)
        WHERE value->>'id' = item->>'id' AND value->>'lineId' = item->>'lineId';
      IF NOT FOUND THEN
        IF item->>'id' IN ('legacy-tech', 'legacy-supply', 'legacy-model', 'legacy-parts') THEN
          SELECT item || jsonb_build_object('history', jsonb_build_array(jsonb_build_object(
            'value', COALESCE(NULLIF(CASE item->>'id' WHEN 'legacy-tech' THEN l.tech_note
              WHEN 'legacy-supply' THEN l.condition_note WHEN 'legacy-model' THEN l.supplier_spec_text END, ''), '未写明'),
            'pins', '[]'::jsonb, 'at', current_timestamp, 'by', p->>'actorName'))) INTO item
          FROM quote_lines l WHERE l.id = lid AND l.proposal_version_id = vid;
          IF NOT FOUND THEN RAISE EXCEPTION 'INVALID_FIELD'; END IF;
        END IF;
        data := jsonb_set(data, '{fields}', COALESCE(data->'fields', '[]'::jsonb) || item);
      ELSE
        item := item || jsonb_build_object('history', COALESCE(old_field->'history', '[]') || jsonb_build_object(
          'value', old_field->>'value', 'pins', old_field->'pins', 'at', current_timestamp, 'by', p->>'actorName'));
        data := jsonb_set(data, ARRAY['fields', idx::text], item);
      END IF;
    ELSE
      IF COALESCE(data->'dismissed', '[]') ? (lid::text || ':' || suggestion) THEN
        data := jsonb_set(data, '{dismissed}', (data->'dismissed') - (lid::text || ':' || suggestion));
      ELSE
        data := jsonb_set(data, '{dismissed}', COALESCE(data->'dismissed', '[]') || jsonb_build_array(lid::text || ':' || suggestion));
      END IF;
    END IF;
    UPDATE agreement_reviews SET sheet = data WHERE version_id = vid;
  ELSE
    RAISE EXCEPTION 'INVALID_ACTION';
  END IF;

  UPDATE rfq_invitations SET lock_version = lock_version + 1 WHERE id = iid;
  result := jsonb_build_object('id', COALESCE(task, vid));
  INSERT INTO command_receipts(project_id, command_type, idempotency_key, payload_hash, response_json)
  VALUES(pid, 'agreement_review', idem, p->>'payloadHash', result);
  RETURN result;
END $$;

-- ============================================================
-- 3) v2_cmd_clarification_action: sync active list scope on scope_gap / listChangeRequote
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

     IF op='send' THEN
       should_sync_scope := COALESCE((p->>'syncActiveListScope')::boolean, false)
         OR EXISTS (
           SELECT 1 FROM clarifications q
           WHERE q.id = ANY(ids)
             AND (COALESCE(q.review_context->>'listChangeRequote', 'false') = 'true' OR q.issue_type IN ('scope_gap', 'scope'))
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
