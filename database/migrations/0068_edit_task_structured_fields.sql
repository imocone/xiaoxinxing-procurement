-- 0068: Allow edit_task in v2_cmd_agreement_review to atomically update structured review_context fields
-- (title, requirement, response, impact clear/update, guidance clear/update, merged lineIds + clarification_refs, pins)
-- while keeping full backward compatibility and audit editHistory.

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
  edit_lids uuid[] := '{}';
  edit_vid uuid;
  ctx_item_ids uuid[] := '{}';
  elem text;
  resolved_item_ids jsonb;
  resolved_item_codes jsonb;
  resolved_proposal_id uuid;
  final_ctx jsonb;
  edit_q text;
  edit_title text;
  edit_req text;
  edit_resp text;
  edit_impact text;
  edit_guidance text;
  edit_scope text;
  edit_kind text;
  edit_blocking boolean;
  edit_src_doc uuid;
  edit_src_page text;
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
    IF ctx ? 'itemIds' AND jsonb_typeof(ctx->'itemIds') = 'array' THEN
      FOR elem IN SELECT DISTINCT value FROM jsonb_array_elements_text(ctx->'itemIds') WHERE NULLIF(TRIM(value), '') IS NOT NULL LOOP
        IF elem ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
           AND NOT (elem::uuid = ANY(ctx_item_ids)) THEN
          ctx_item_ids := array_append(ctx_item_ids, elem::uuid);
        END IF;
      END LOOP;
    END IF;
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
    IF NOT v2_clarification_is_active_version(pid, iid, old_task.id, old_task.review_context) THEN
      RAISE EXCEPTION 'LOCK_CONFLICT: 历史版本的待办仅可只读回看，不可编辑';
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

    edit_vid := COALESCE(vid, NULLIF(old_task.review_context->>'versionId', '')::uuid);
    IF p ? 'pins' AND jsonb_typeof(p->'pins') = 'array' THEN
      FOR pin IN SELECT value FROM jsonb_array_elements(p->'pins') LOOP
        IF NOT EXISTS(
          SELECT 1 FROM document_links dl
          LEFT JOIN correspondence c ON c.id = dl.correspondence_id
          LEFT JOIN review_previews rp ON rp.document_id = dl.document_id
          WHERE dl.document_id = (pin->>'documentId')::uuid AND dl.project_id = pid
            AND (dl.proposal_version_id = edit_vid OR (c.invitation_id = iid AND c.delivery_status <> 'cancelled'
              AND (c.target_proposal_id IS NULL OR edit_vid IS NULL OR EXISTS(SELECT FROM proposal_versions pv WHERE pv.id = edit_vid AND pv.proposal_id = c.target_proposal_id))))
            AND (pin->>'page')::int BETWEEN 1 AND COALESCE(rp.page_count, 100000)
        ) THEN RAISE EXCEPTION 'INVALID_ATTACHMENT: 请核对原件和页码'; END IF;
      END LOOP;
    END IF;

    IF p ? 'lineIds' AND jsonb_typeof(p->'lineIds') = 'array' THEN
      IF COALESCE((old_task.review_context->>'wholeOffer')::boolean, false) THEN
        RAISE EXCEPTION 'INVALID_ACTION: 整单问题不能挂设备';
      END IF;
      FOR elem IN SELECT DISTINCT value FROM jsonb_array_elements_text(p->'lineIds') WHERE NULLIF(TRIM(value), '') IS NOT NULL LOOP
        IF NOT (elem::uuid = ANY(edit_lids)) THEN
          edit_lids := array_append(edit_lids, elem::uuid);
        END IF;
      END LOOP;
      IF cardinality(edit_lids) = 0 OR edit_vid IS NULL OR (
        SELECT count(*) FROM quote_lines WHERE proposal_version_id = edit_vid AND id = ANY(edit_lids)
      ) <> cardinality(edit_lids) THEN
        RAISE EXCEPTION 'LOCK_CONFLICT: 关联设备行不属于当前报价版本';
      END IF;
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
            'title', old_task.review_context->>'title',
            'requirement', old_task.review_context->>'requirement',
            'response', old_task.review_context->>'response',
            'impact', old_task.review_context->>'impact',
            'scopeKind', old_task.scope_kind,
            'kind', old_task.review_context->>'kind',
            'blocking', old_task.review_context->'blocking',
            'at', current_timestamp,
            'by', p->>'actorName'
          )
        )
      );

    edit_title := NULLIF(TRIM(p->>'title'), '');
    IF edit_title IS NOT NULL THEN
      final_ctx := final_ctx || jsonb_build_object('title', edit_title);
    ELSIF final_ctx ? 'title' THEN
      final_ctx := final_ctx || jsonb_build_object('title', left(edit_q, 120));
    END IF;

    edit_req := NULLIF(TRIM(p->>'requirement'), '');
    IF edit_req IS NOT NULL THEN
      final_ctx := final_ctx || jsonb_build_object('requirement', edit_req);
    END IF;

    edit_resp := NULLIF(TRIM(p->>'response'), '');
    IF edit_resp IS NOT NULL THEN
      final_ctx := final_ctx || jsonb_build_object('response', edit_resp);
    END IF;

    IF p ? 'impact' THEN
      edit_impact := NULLIF(TRIM(COALESCE(p->>'impact', '')), '');
      IF edit_impact IS NULL THEN
        final_ctx := final_ctx - 'impact';
      ELSE
        final_ctx := final_ctx || jsonb_build_object('impact', edit_impact);
      END IF;
    END IF;

    IF p ? 'guidance' THEN
      edit_guidance := NULLIF(TRIM(COALESCE(p->>'guidance', '')), '');
      IF edit_guidance IS NULL THEN
        final_ctx := final_ctx - 'guidance';
      ELSE
        final_ctx := final_ctx || jsonb_build_object('guidance', edit_guidance);
      END IF;
    END IF;

    edit_src_doc := old_task.source_document_id;
    edit_src_page := old_task.source_page_ref;
    IF p ? 'pins' AND jsonb_typeof(p->'pins') = 'array' AND jsonb_array_length(p->'pins') > 0 THEN
      final_ctx := final_ctx || jsonb_build_object('pins', p->'pins');
      edit_src_doc := (p#>>'{pins,0,documentId}')::uuid;
      edit_src_page := CASE WHEN p#>>'{pins,0,page}' IS NOT NULL THEN 'P.' || (p#>>'{pins,0,page}') ELSE old_task.source_page_ref END;
    END IF;

    IF cardinality(edit_lids) > 0 THEN
      SELECT COALESCE(jsonb_agg(DISTINCT qli.project_item_id), '[]'::jsonb),
             COALESCE(jsonb_agg(DISTINCT pi.item_code) FILTER (WHERE pi.item_code IS NOT NULL), '[]'::jsonb)
      INTO resolved_item_ids, resolved_item_codes
      FROM quote_line_items qli
      LEFT JOIN project_items pi ON pi.id = qli.project_item_id AND pi.project_id = pid
      WHERE qli.quote_line_id = ANY(edit_lids);
      final_ctx := final_ctx || jsonb_build_object(
        'lineId', edit_lids[1]::text,
        'lineIds', to_jsonb(edit_lids),
        'itemIds', resolved_item_ids,
        'itemCodes', resolved_item_codes
      );
      DELETE FROM clarification_refs
        WHERE project_id = pid AND clarification_id = old_task.id AND ref_role = 'target_item';
      INSERT INTO clarification_refs(project_id, invitation_id, clarification_id, ref_role, project_item_id)
      SELECT DISTINCT pid, iid, old_task.id, 'target_item', project_item_id
        FROM quote_line_items WHERE quote_line_id = ANY(edit_lids);
    END IF;

    UPDATE clarifications
      SET question = edit_q,
          scope_kind = edit_scope,
          issue_type = v_issue_type,
          source_document_id = edit_src_doc,
          source_page_ref = edit_src_page,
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
      SELECT 1 FROM clarifications c
      WHERE c.project_id = pid
        AND c.invitation_id = iid
        AND c.status = 'open'
        AND COALESCE(c.review_context->>'listChangeRequote', 'false') = 'true'
        AND v2_clarification_is_active_version(pid, iid, c.id, c.review_context)
        AND (vid IS NULL OR NULLIF(c.review_context->>'versionId', '') IS NULL OR c.review_context->>'versionId' = vid::text)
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
    ELSIF cardinality(ctx_item_ids) > 0 THEN
      SELECT COALESCE(jsonb_agg(DISTINCT pi.id), '[]'::jsonb),
             COALESCE(jsonb_agg(DISTINCT pi.item_code) FILTER (WHERE pi.item_code IS NOT NULL), '[]'::jsonb)
      INTO resolved_item_ids, resolved_item_codes
      FROM project_items pi
      WHERE pi.project_id = pid AND pi.id = ANY(ctx_item_ids);
      final_ctx := final_ctx || jsonb_build_object(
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
    END IF;
    IF cardinality(target_lids) > 0 THEN
      INSERT INTO clarification_refs(project_id, invitation_id, clarification_id, ref_role, project_item_id)
      SELECT DISTINCT pid, iid, task, 'target_item', project_item_id FROM quote_line_items WHERE quote_line_id = ANY(target_lids);
    ELSIF cardinality(ctx_item_ids) > 0 THEN
      INSERT INTO clarification_refs(project_id, invitation_id, clarification_id, ref_role, project_item_id)
      SELECT DISTINCT pid, iid, task, 'target_item', pi.id FROM project_items pi WHERE pi.project_id = pid AND pi.id = ANY(ctx_item_ids);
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
