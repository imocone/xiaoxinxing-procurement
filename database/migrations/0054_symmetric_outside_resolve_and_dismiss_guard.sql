-- 0054: Symmetric out-of-list auto-resolve (verifying physical removal) & guard against
-- resurrecting human-dismissed (`mistake`) or human-accepted (`accepted_deviation`) issues.
-- Forward-only, no DO $$ blocks, no table drops.
--
-- Preserves all 0042/0046/0051/0053 behavior while closing two audit-proven defects:
-- 1. v2_cmd_publish_receipt:
--    a) If an issueKey was previously marked `accepted_deviation` or `resolved` with
--       `decision = 'mistake'` by a human reviewer, re-submitting the same issueKey in a
--       later version without an explicit non-empty `reopenReason` preserves the human
--       resolution instead of inserting a resurrected open clarification.
--    b) Auto-resolving standalone out-of-list (`outside`) clarifications requires BOTH
--       an explicit trigger (answered / replied / voluntary revision) AND proof that the
--       out-of-list line was physically removed from the new version's origins/lines.
-- 2. v2_cmd_verified_publish:
--    Gate exemption for standalone out-of-list blocking clarifications is 100% symmetric
--    with the auto-resolve condition in v2_cmd_publish_receipt, preventing both false
--    auto-resolution (when the extra line still exists under a new issueKey) and ghost
--    unclosed open clarifications anchored to dead old lineIds.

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
  resolved_old clarifications%ROWTYPE;
  qid uuid;
  tasks jsonb := '{}';
  affected jsonb;
  codes jsonb;
  lines jsonb;
  resolved_scope_kind text;
  resolved_issue_type text;
BEGIN
  SELECT i.* INTO STRICT inv FROM rfq_invitations i JOIN supplier_proposals s ON s.invitation_id = i.id
  WHERE s.id = sid AND i.project_id = pid FOR UPDATE OF i;
  SELECT * INTO STRICT prop FROM supplier_proposals WHERE id = sid AND project_id = pid FOR UPDATE;
  IF EXISTS(SELECT 1 FROM proposal_versions WHERE proposal_id = sid AND idempotency_key = p->>'idempotencyKey') THEN
    result := v2_cmd_publish_with_specs(p);
    RETURN result || jsonb_build_object('issueTasks', COALESCE((SELECT sheet->'issueTasks' FROM agreement_reviews WHERE version_id = (result->>'versionId')::uuid), '{}'::jsonb));
  END IF;
  IF inv.lock_version IS DISTINCT FROM (pack->>'invitationLock')::integer
     OR NOT v2_check_invitation_writable(pid, inv.id, sid) OR prop.draft_payload_json IS NOT NULL OR prop.status <> 'active'
     OR (p->>'publishMode' = 'internal_revision' AND (prop.latest_version_id IS NULL OR
        prop.latest_version_id IS DISTINCT FROM (p->>'baseVersionId')::uuid)) THEN
    RAISE EXCEPTION 'LOCK_CONFLICT: 询价有更新、草稿或已锁定，请重新核对';
  END IF;
  IF NOT EXISTS(SELECT 1 FROM correspondence c WHERE c.id = (p->>'primaryCorrespondenceId')::uuid
    AND c.invitation_id = inv.id AND c.direction = 'inbound' AND c.delivery_status = 'received'
    AND c.supplement_to IS NULL AND (c.target_proposal_id IS NULL OR c.target_proposal_id = sid)
    AND ((p->>'publishMode' = 'internal_revision' AND EXISTS(SELECT FROM proposal_versions v
        WHERE v.id = prop.latest_version_id AND v.primary_correspondence_id = c.id))
      OR c.request_id IS NOT DISTINCT FROM (p->>'requestId')::uuid)) THEN
    RAISE EXCEPTION 'LOCK_CONFLICT: 缺少对应的厂家来件';
  END IF;
  IF NOT EXISTS(SELECT 1 FROM correspondence WHERE invitation_id = inv.id AND direction = 'outbound'
     AND delivery_status = 'notified' AND id = (p->>'basedOnScopeCorrespondenceId')::uuid)
     OR (p->>'publishMode' = 'internal_revision' AND NOT EXISTS(SELECT 1 FROM proposal_versions v
       WHERE v.id = prop.latest_version_id AND v.based_on_scope_correspondence_id = (p->>'basedOnScopeCorrespondenceId')::uuid))
  THEN RAISE EXCEPTION 'LOCK_CONFLICT: 发函快照不匹配'; END IF;
  IF EXISTS(
    SELECT 1 FROM jsonb_array_elements(pack->'origins') o
    JOIN jsonb_array_elements(p->'lines') l ON l->>'lineNo' = o->>'lineNo'
    LEFT JOIN project_items pi ON pi.project_id = pid AND pi.id = (l#>>'{itemLinks,0,projectItemId}')::uuid
    LEFT JOIN scope_items si ON si.correspondence_id = (p->>'basedOnScopeCorrespondenceId')::uuid AND si.project_item_id = pi.id
    WHERE o->>'kind' IN ('matched', 'reviewed', 'allocated', 'zero', 'reference') AND (
      si.id IS NULL
      OR (
        CASE WHEN o->>'kind' = 'reviewed'
          THEN NOT (
            regexp_replace(COALESCE(o#>>'{review,code}', o#>>'{allocation,code}', o#>>'{supplement,code}', o->>'code'), '[[:space:]]', '', 'g')
            IN (COALESCE(NULLIF(TRIM(si.snapshot_item_code), ''), pi.item_code), pi.item_code)
          )
          ELSE COALESCE(NULLIF(TRIM(si.snapshot_item_code), ''), pi.item_code)
               IS DISTINCT FROM regexp_replace(COALESCE(o#>>'{review,code}', o#>>'{allocation,code}', o#>>'{supplement,code}', o->>'code'), '[[:space:]]', '', 'g')
        END
      )
      OR (o->>'kind' = 'reviewed' AND (si.item_requirement_revision_id IS DISTINCT FROM (o#>>'{review,sentRevisionId}')::uuid
        OR pi.current_revision_id IS DISTINCT FROM (o#>>'{review,currentRevisionId}')::uuid))
      OR (l->>'deviationLevel' = 'major_deviation' AND si.item_requirement_revision_id IS DISTINCT FROM (o#>>'{difference,revisionId}')::uuid))
  ) THEN RAISE EXCEPTION 'LOCK_CONFLICT: 厂家原编号、发函修订与设备不一致'; END IF;
  IF EXISTS(SELECT 1 FROM jsonb_array_elements(pack->'origins') o
    JOIN scope_items si ON si.correspondence_id = (p->>'basedOnScopeCorrespondenceId')::uuid
    JOIN project_items pi ON pi.project_id = pid AND pi.id = si.project_item_id
    WHERE pi.status = 'active'
      AND COALESCE(NULLIF(TRIM(si.snapshot_item_code), ''), pi.item_code) = regexp_replace(COALESCE(o->>'code', o#>>'{supplement,code}'), '[[:space:]]', '', 'g')
      AND o->>'kind' IN ('extra', 'previous', 'fee', 'allocated', 'reviewed'))
  THEN RAISE EXCEPTION 'LOCK_CONFLICT: 已有完整发函编号，不能丢弃设备对应关系'; END IF;
  IF EXISTS(SELECT FROM jsonb_array_elements(p->'documentLinks') l FULL JOIN jsonb_array_elements(pack->'documents') f
     ON l->>'documentId' = f->>'id' WHERE f IS NULL OR l IS NULL)
  THEN RAISE EXCEPTION 'LOCK_CONFLICT: 原件清单与挂接不一致'; END IF;
  FOR item IN SELECT value FROM jsonb_array_elements(pack->'documents') LOOP
    SELECT * INTO doc FROM documents WHERE project_id = pid AND id = (item->>'id')::uuid FOR SHARE;
    IF NOT FOUND OR doc.contains_price IS NOT TRUE OR doc.content_sha256 IS DISTINCT FROM item->>'sha256'
      OR NULLIF(TRIM(COALESCE(doc.storage_path, '')), '') IS NULL
      OR doc.file_size IS NULL OR doc.file_size <= 0
      OR (doc.supplier_id IS NOT NULL AND doc.supplier_id <> inv.supplier_id)
      OR (lower(doc.file_ext) IN ('doc', 'docx') AND (item->>'pages')::integer > 0 AND NOT EXISTS(
         SELECT 1 FROM review_previews rp WHERE rp.document_id = doc.id AND rp.source_sha256 = doc.content_sha256
         AND rp.page_count = (item->>'pages')::integer)) THEN
        RAISE EXCEPTION 'LOCK_CONFLICT: 原件未完成可信存储、来件关联或分页副本与核对清单不一致';
    END IF;
  END LOOP;

  BEGIN
    result := v2_cmd_publish_with_specs(p);
    IF COALESCE((result->>'replayed')::boolean, false) THEN RETURN result; END IF;
    vid := (result->>'versionId')::uuid;
    SELECT jsonb_object_agg(line_no::text, id) INTO mapped FROM quote_lines WHERE proposal_version_id = vid AND project_id = pid;
    INSERT INTO agreement_reviews(project_id, version_id, sheet)
    SELECT pid, vid, jsonb_build_object(
      'origins', (SELECT jsonb_object_agg(mapped->>(r->>'lineNo'), r - 'lineNo') FROM jsonb_array_elements(pack->'origins') r),
      'fields', COALESCE((SELECT jsonb_agg((f - 'lineNo') || jsonb_build_object('lineId', COALESCE(mapped->>(f->>'lineNo'), ''))) FROM jsonb_array_elements(COALESCE(pack->'fields', '[]'::jsonb)) f), '[]'::jsonb),
      'suggestions', COALESCE((SELECT jsonb_agg((s - 'lineNo') || jsonb_build_object('lineId', mapped->>(s->>'lineNo'))) FROM jsonb_array_elements(COALESCE(pack->'suggestions', '[]'::jsonb)) s), '[]'::jsonb)
    );
    FOR item IN SELECT value FROM jsonb_array_elements(COALESCE(pack->'issues', '[]'::jsonb)) LOOP
      SELECT COALESCE(jsonb_agg(pi.id ORDER BY COALESCE(NULLIF(TRIM(si.snapshot_item_code), ''), pi.item_code)), '[]'),
             COALESCE(jsonb_agg(COALESCE(NULLIF(TRIM(si.snapshot_item_code), ''), pi.item_code) ORDER BY COALESCE(NULLIF(TRIM(si.snapshot_item_code), ''), pi.item_code)), '[]')
      INTO affected, codes
      FROM project_items pi JOIN scope_items si ON si.project_item_id = pi.id
      WHERE pi.project_id = pid AND si.correspondence_id = (p->>'basedOnScopeCorrespondenceId')::uuid
        AND item->'itemIds' ? pi.id::text;
      SELECT COALESCE(jsonb_agg(mapped->n ORDER BY ord), '[]') INTO lines
        FROM jsonb_array_elements_text(item->'lineNos') WITH ORDINALITY x(n, ord);
      IF EXISTS(SELECT 1 FROM jsonb_array_elements(lines) x WHERE x = 'null'::jsonb)
        OR tasks ? (item->>'issueKey') THEN RAISE EXCEPTION 'LOCK_CONFLICT: 报价行或问题重复'; END IF;
      IF jsonb_array_length(affected) <> jsonb_array_length(item->'itemIds')
         THEN RAISE EXCEPTION 'LOCK_CONFLICT: 问题涉及非本轮发函设备'; END IF;
      resolved_scope_kind := COALESCE(
        NULLIF(TRIM(item->>'scopeKind'), ''),
        CASE WHEN item->>'kind' = 'internal' THEN 'internal_decision' ELSE 'supplier' END
      );
      IF resolved_scope_kind NOT IN ('supplier', 'design_institute', 'internal_decision') THEN
        RAISE EXCEPTION 'INVALID_ACTION: 问题责任方 scopeKind 无效';
      END IF;
      resolved_issue_type := CASE resolved_scope_kind
        WHEN 'design_institute' THEN 'design_verify'
        WHEN 'internal_decision' THEN 'owner_decision'
        ELSE 'technical'
      END;
      ctx := (item - 'lineNos' - 'question') || jsonb_build_object('proposalId', sid, 'versionId', vid,
        'itemCodes', codes, 'lineIds', lines, 'lineId', lines->0);
      SELECT * INTO old FROM clarifications
      WHERE project_id = pid AND invitation_id = inv.id
        AND (review_context->>'proposalId' = sid::text OR NULLIF(review_context->>'proposalId', '') IS NULL)
        AND review_context->>'issueKey' = item->>'issueKey'
      ORDER BY (review_context->>'proposalId' = sid::text) DESC, _created_at DESC
      LIMIT 1 FOR UPDATE;
      IF FOUND AND old.status NOT IN ('resolved', 'accepted_deviation') THEN
        IF old.scope_kind IS DISTINCT FROM resolved_scope_kind
           OR NOT ((old.review_context->'itemIds') @> affected AND affected @> (old.review_context->'itemIds'))
           OR (old.status <> 'open' AND old.review_context->>'blocking' = 'true' AND item->>'blocking' IS DISTINCT FROM 'true') THEN
          RAISE EXCEPTION 'LOCK_CONFLICT: 已跟进的问题不能静默改变责任方或设备';
        END IF;
        qid := old.id;
        -- Preserve cross-round carry lineage if upgrading an invitation-level carried task
        IF old.review_context ? 'carriedFromClarificationId' THEN
          ctx := ctx || jsonb_build_object(
            'carriedFromClarificationId', old.review_context->'carriedFromClarificationId',
            'carriedFromInvitationId', old.review_context->'carriedFromInvitationId',
            'carriedFromRoundNo', old.review_context->'carriedFromRoundNo'
          );
        END IF;
        UPDATE clarifications SET review_context = ctx || jsonb_build_object('history',
          COALESCE(old.review_context->'history', '[]') || jsonb_build_array((old.review_context - 'history') ||
            jsonb_build_object('question', old.question, 'status', old.status))),
          question = CASE WHEN old.status = 'open' THEN item->>'question' ELSE old.question END,
          source_document_id = (item#>>'{pins,0,documentId}')::uuid,
          source_page_ref = 'P.' || (item#>>'{pins,0,page}'),
          lock_version = lock_version + 1
        WHERE id = qid;
      ELSIF FOUND
        AND (
          old.status = 'accepted_deviation'
          OR (old.status = 'resolved' AND old.review_context->>'decision' = 'mistake')
        )
        AND NULLIF(BTRIM(COALESCE(item->>'reopenReason', '')), '') IS NULL THEN
        -- Guard against resurrecting human-dismissed (`mistake`) or human-accepted (`accepted_deviation`)
        -- issues when re-reviewing a subsequent version without explicit worsening (`reopenReason`).
        qid := old.id;
      ELSE
        IF old.id IS NOT NULL THEN ctx := ctx || jsonb_build_object('previousIssueId', old.id); END IF;
        INSERT INTO clarifications(project_id, invitation_id, scope_kind, issue_type, question, status,
          owner_user_id, owner_name, source_document_id, source_page_ref, review_context)
        VALUES(pid, inv.id, resolved_scope_kind, resolved_issue_type,
          item->>'question', 'open', p->>'actorId', p->>'actorName',
          (item#>>'{pins,0,documentId}')::uuid, 'P.' || (item#>>'{pins,0,page}'), ctx)
        RETURNING id INTO qid;
        INSERT INTO clarification_refs(project_id, invitation_id, clarification_id, ref_role, project_item_id)
          SELECT pid, inv.id, qid, 'target_item', x::uuid FROM jsonb_array_elements_text(affected) x;
      END IF;
      INSERT INTO clarification_refs(project_id, invitation_id, clarification_id, ref_role, proposal_version_id)
        VALUES(pid, inv.id, qid, 'raised_on_version', vid)
        ON CONFLICT DO NOTHING;
      tasks := tasks || jsonb_build_object(item->>'issueKey', qid);
    END LOOP;

    -- Symmetric auto-resolve for standalone out-of-list clarifications:
    -- Requires BOTH explicit trigger (answered / replied / voluntary revision) AND proof that
    -- the old out-of-list row(s) were physically removed from the new version.
    IF COALESCE(p->>'publishMode', 'new_supplier_version') <> 'internal_revision' THEN
      FOR resolved_old IN
        SELECT q.*
        FROM clarifications q
        WHERE q.project_id = pid
          AND q.invitation_id = inv.id
          AND q.review_context->>'proposalId' = sid::text
          AND q.status NOT IN ('resolved', 'accepted_deviation')
          AND COALESCE(q.review_context->>'wholeOffer', 'false') <> 'true'
          AND COALESCE(jsonb_array_length(q.review_context->'itemIds'), 0) = 0
          AND jsonb_array_length(COALESCE(q.review_context->'lineIds', '[]'::jsonb)) > 0
          AND NOT (tasks ? COALESCE(q.review_context->>'issueKey', ''))
          AND EXISTS (
            SELECT 1 FROM agreement_reviews ar
            WHERE ar.project_id = pid
              AND ar.version_id::text = q.review_context->>'versionId'
              AND NOT EXISTS (
                SELECT 1 FROM jsonb_array_elements_text(q.review_context->'lineIds') lid
                WHERE COALESCE(ar.sheet#>ARRAY['origins', lid]->>'kind', '') NOT IN ('extra', 'previous')
                   OR (ar.sheet#>ARRAY['origins', lid] ? 'groupCodes')
                   OR (ar.sheet#>ARRAY['origins', lid] ? 'parentLineNo')
                   OR (ar.sheet#>ARRAY['origins', lid] ? 'accessoryParentCode')
              )
          )
          AND (
            q.status = 'replied_pending_verify'
            OR COALESCE(p->'answeredClarificationIds', '[]'::jsonb) ? q.id::text
            OR EXISTS (
              SELECT 1 FROM clarification_refs cr
              WHERE cr.clarification_id = q.id
                AND cr.correspondence_id = (p->>'primaryCorrespondenceId')::uuid
            )
            OR COALESCE(p->>'triggerType', '') = 'supplier_voluntary_revision'
          )
          AND NOT EXISTS (
            SELECT 1
            FROM agreement_reviews ar_old
            JOIN jsonb_array_elements_text(q.review_context->'lineIds') old_lid ON true
            LEFT JOIN quote_lines ql_old ON ql_old.id::text = old_lid AND ql_old.project_id = pid
            JOIN jsonb_array_elements(COALESCE(pack->'origins', '[]'::jsonb)) o_new ON true
            LEFT JOIN jsonb_array_elements(COALESCE(p->'lines', '[]'::jsonb)) l_new ON l_new->>'lineNo' = o_new->>'lineNo'
            WHERE ar_old.project_id = pid
              AND ar_old.version_id::text = q.review_context->>'versionId'
              AND o_new->>'kind' IN ('extra', 'previous')
              AND NOT (o_new ? 'groupCodes')
              AND NOT (o_new ? 'parentLineNo')
              AND NOT (o_new ? 'accessoryParentCode')
              AND (
                (
                  NULLIF(regexp_replace(COALESCE(ar_old.sheet#>ARRAY['origins', old_lid]->>'code', ''), '[[:space:]]', '', 'g'), '') IS NOT NULL
                  AND NULLIF(regexp_replace(COALESCE(ar_old.sheet#>ARRAY['origins', old_lid]->>'code', ''), '[[:space:]]', '', 'g'), '')
                      = NULLIF(regexp_replace(COALESCE(o_new->>'code', ''), '[[:space:]]', '', 'g'), '')
                )
                OR (
                  NULLIF(regexp_replace(COALESCE(ar_old.sheet#>ARRAY['origins', old_lid]->>'code', ''), '[[:space:]]', '', 'g'), '') IS NULL
                  AND NULLIF(regexp_replace(COALESCE(ql_old.supplier_item_name, ''), '[[:space:]]', '', 'g'), '') IS NOT NULL
                  AND NULLIF(regexp_replace(COALESCE(ql_old.supplier_item_name, ''), '[[:space:]]', '', 'g'), '')
                      = NULLIF(regexp_replace(COALESCE(l_new->>'supplierItemName', ''), '[[:space:]]', '', 'g'), '')
                )
              )
          )
        FOR UPDATE OF q
      LOOP
        UPDATE clarifications
        SET status = 'resolved',
            resolved_at = current_timestamp,
            resolved_by = p->>'actorId',
            resolution_note = COALESCE(NULLIF(resolution_note, ''), '经核实厂家新版报价已剔除该清单外另报项'),
            review_context = COALESCE(review_context, '{}'::jsonb) || jsonb_build_object('decision', 'satisfied'),
            lock_version = lock_version + 1
        WHERE id = resolved_old.id;

        INSERT INTO clarification_refs(project_id, invitation_id, clarification_id, ref_role, proposal_version_id)
        VALUES(pid, inv.id, resolved_old.id, 'replied_by_version', vid)
        ON CONFLICT DO NOTHING;
      END LOOP;
    END IF;

    IF pack ? 'issues' THEN
      UPDATE agreement_reviews SET sheet = sheet || jsonb_build_object('issueTasks', tasks, 'mode', 'performance')
        WHERE version_id = vid;
      UPDATE rfq_invitations SET lock_version = lock_version + 1 WHERE id = inv.id;
      result := result || jsonb_build_object('issueTasks', tasks);
    END IF;
    IF preview THEN RAISE SQLSTATE 'ZP001'; END IF;
  EXCEPTION WHEN SQLSTATE 'ZP001' THEN
    RETURN (result - 'versionId') || jsonb_build_object('preview', true);
  END;
  RETURN result;
END $$;

CREATE OR REPLACE FUNCTION v2_cmd_verified_publish(p jsonb, proof jsonb, preview boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER AS $$
DECLARE
  pid uuid := (p->>'projectId')::uuid;
  sid uuid := (p->>'proposalId')::uuid;
  result jsonb;
  reg command_receipts%ROWTYPE;
  status_text text := 'unregistered';
  v proposal_versions%ROWTYPE;
  origins jsonb;
BEGIN
  IF preview IS NULL OR proof IS NULL OR nullif(btrim(p->>'actorId'), '') IS NULL
     OR proof->>'actorId' IS DISTINCT FROM p->>'actorId'
     OR NOT (v2_rls_is_trusted_service_caller() OR (v2_rls_can_write_price(pid) AND v2_rls_uid() = p->>'actorId')) THEN
    RAISE EXCEPTION 'LOCK_CONFLICT: 缺少提交身份或预演标识';
  END IF;
  PERFORM 1 FROM rfq_invitations i JOIN supplier_proposals sp ON sp.invitation_id = i.id
    WHERE sp.id = sid AND sp.project_id = pid FOR UPDATE OF i;
  -- Symmetric gate: only exempt standalone out-of-list blocking clarifications when BOTH
  -- answered/triggered AND the out-of-list row was physically removed in the new version.
  IF NOT EXISTS (SELECT FROM proposal_versions WHERE proposal_id = sid AND idempotency_key = p->>'idempotencyKey')
    AND EXISTS (SELECT FROM clarifications q WHERE q.project_id = pid AND q.review_context->>'proposalId' = sid::text
      AND q.status NOT IN ('resolved', 'accepted_deviation') AND q.review_context->>'blocking' = 'true'
      AND q.review_context ? 'issueKey' AND coalesce(q.review_context->>'wholeOffer', 'false') <> 'true'
      AND jsonb_array_length(q.review_context->'lineIds') > 0
      AND coalesce(jsonb_array_length(q.review_context->'itemIds'), 0) = 0
      AND NOT EXISTS (SELECT FROM jsonb_array_elements(p#>'{receipt,issues}') issue
         WHERE issue->>'issueKey' = q.review_context->>'issueKey' AND issue->>'blocking' = 'true'
           AND jsonb_array_length(issue->'lineNos') > 0)
      AND NOT (
        COALESCE(p->>'publishMode', 'new_supplier_version') <> 'internal_revision'
        AND EXISTS (
          SELECT 1 FROM agreement_reviews ar
          WHERE ar.project_id = pid
            AND ar.version_id::text = q.review_context->>'versionId'
            AND NOT EXISTS (
              SELECT 1 FROM jsonb_array_elements_text(q.review_context->'lineIds') lid
              WHERE COALESCE(ar.sheet#>ARRAY['origins', lid]->>'kind', '') NOT IN ('extra', 'previous')
                 OR (ar.sheet#>ARRAY['origins', lid] ? 'groupCodes')
                 OR (ar.sheet#>ARRAY['origins', lid] ? 'parentLineNo')
                 OR (ar.sheet#>ARRAY['origins', lid] ? 'accessoryParentCode')
            )
        )
        AND (
          q.status = 'replied_pending_verify'
          OR COALESCE(p->'answeredClarificationIds', '[]'::jsonb) ? q.id::text
          OR EXISTS (
            SELECT 1 FROM clarification_refs cr
            WHERE cr.clarification_id = q.id
              AND cr.correspondence_id = (p->>'primaryCorrespondenceId')::uuid
          )
          OR COALESCE(p->>'triggerType', '') = 'supplier_voluntary_revision'
        )
        AND NOT EXISTS (
          SELECT 1
          FROM agreement_reviews ar_old
          JOIN jsonb_array_elements_text(q.review_context->'lineIds') old_lid ON true
          LEFT JOIN quote_lines ql_old ON ql_old.id::text = old_lid AND ql_old.project_id = pid
          JOIN jsonb_array_elements(COALESCE(p#>'{receipt,origins}', '[]'::jsonb)) o_new ON true
          LEFT JOIN jsonb_array_elements(COALESCE(p->'lines', '[]'::jsonb)) l_new ON l_new->>'lineNo' = o_new->>'lineNo'
          WHERE ar_old.project_id = pid
            AND ar_old.version_id::text = q.review_context->>'versionId'
            AND o_new->>'kind' IN ('extra', 'previous')
            AND NOT (o_new ? 'groupCodes')
            AND NOT (o_new ? 'parentLineNo')
            AND NOT (o_new ? 'accessoryParentCode')
            AND (
              (
                NULLIF(regexp_replace(COALESCE(ar_old.sheet#>ARRAY['origins', old_lid]->>'code', ''), '[[:space:]]', '', 'g'), '') IS NOT NULL
                AND NULLIF(regexp_replace(COALESCE(ar_old.sheet#>ARRAY['origins', old_lid]->>'code', ''), '[[:space:]]', '', 'g'), '')
                    = NULLIF(regexp_replace(COALESCE(o_new->>'code', ''), '[[:space:]]', '', 'g'), '')
              )
              OR (
                NULLIF(regexp_replace(COALESCE(ar_old.sheet#>ARRAY['origins', old_lid]->>'code', ''), '[[:space:]]', '', 'g'), '') IS NULL
                AND NULLIF(regexp_replace(COALESCE(ql_old.supplier_item_name, ''), '[[:space:]]', '', 'g'), '') IS NOT NULL
                AND NULLIF(regexp_replace(COALESCE(ql_old.supplier_item_name, ''), '[[:space:]]', '', 'g'), '')
                    = NULLIF(regexp_replace(COALESCE(l_new->>'supplierItemName', ''), '[[:space:]]', '', 'g'), '')
              )
            )
        )
      )) THEN
    RAISE EXCEPTION 'LOCK_CONFLICT: 仍有仅关联旧报价行的未结限制，请在新版按原问题编号重新关联报价行，或确认新版确已剔除该清单外另报项后再发布';
  END IF;
  -- Successful historical requests replay before any new proof or note checks.
  IF EXISTS(SELECT FROM proposal_versions WHERE proposal_id = sid AND idempotency_key = p->>'idempotencyKey') THEN
    IF p ? 'receipt' THEN RETURN v2_cmd_publish_receipt(p, false); END IF;
    RETURN v2_cmd_publish_with_specs(p);
  END IF;
  IF p ? 'receipt' THEN
    SELECT * INTO reg FROM command_receipts WHERE project_id = pid AND command_type = 'quote_original'
      AND idempotency_key = proof->>'originalKey';
    IF FOUND THEN
      IF reg.payload_hash IS DISTINCT FROM p->>'originalHash' OR NOT EXISTS(
        SELECT FROM jsonb_array_elements(p#>'{receipt,documents}') d JOIN jsonb_array_elements(p->'documentLinks') l
          ON d->>'id' = l->>'documentId'
        WHERE reg.idempotency_key = sid::text || ':' || (d->>'sha256') AND reg.response_json#>>'{original,documentId}' = d->>'id'
          AND reg.response_json#>>'{original,sha256}' = d->>'sha256' AND l->'purposes' ? 'quote'
      ) THEN RAISE EXCEPTION 'LOCK_CONFLICT: 原表已登记但内容或文件不一致，请复用原登记'; END IF;
      status_text := 'registered';
    ELSIF NOT preview THEN RETURN '{"unregistered":true}'::jsonb; END IF;
  ELSIF preview OR EXISTS (
    SELECT 1 FROM command_receipts r WHERE r.project_id = pid AND r.command_type = 'quote_original'
      AND r.idempotency_key LIKE sid::text || ':%' AND r.response_json#>>'{original,documentId}' IN
        (SELECT d->>'documentId' FROM jsonb_array_elements(p->'documentLinks') d)
    UNION ALL SELECT 1 FROM agreement_reviews a JOIN proposal_versions base ON base.id = a.version_id
      WHERE base.proposal_id = sid AND base.id = (p->>'baseVersionId')::uuid AND a.sheet ? 'origins'
  ) THEN RETURN '{"unregistered":true}'::jsonb;
  END IF;
  BEGIN
    IF p ? 'receipt' THEN
      result := v2_cmd_publish_receipt(p, false);
    ELSE
      result := v2_cmd_publish_with_specs(p);
    END IF;
    IF result->>'versionId' IS NULL THEN RAISE EXCEPTION 'LOCK_CONFLICT: 缺少版本回执'; END IF;
    IF NOT coalesce((result->>'replayed')::boolean, false) THEN
      SELECT * INTO STRICT v FROM proposal_versions WHERE id = (result->>'versionId')::uuid AND proposal_id = sid;
      origins := v2_quote_document_origins(sid, v.primary_correspondence_id,
         CASE WHEN v.entry_revision > 1 THEN (p->>'baseVersionId')::uuid ELSE v.previous_version_id END, p->'documentLinks');
      proof := proof || jsonb_build_object('previousVersionId', v.previous_version_id, 'triggerType', v.trigger_type,
        'recordChangeNote', v.record_change_note, 'documentOrigins', origins, 'snapshotFields',
        coalesce((SELECT sheet->'fields' FROM agreement_reviews WHERE version_id = v.id), '[]'::jsonb));
      INSERT INTO command_receipts(project_id, command_type, idempotency_key, payload_hash, response_json)
      VALUES(pid, 'quote_verified', result->>'versionId', p->>'payloadHash', proof);
    END IF;
    IF preview THEN RAISE SQLSTATE 'ZP002'; END IF;
  EXCEPTION WHEN SQLSTATE 'ZP002' THEN
    IF NOT preview OR result IS NULL THEN RAISE; END IF;
    IF coalesce((result->>'replayed')::boolean, false) THEN RETURN result; END IF;
    RETURN (result - 'versionId') || jsonb_build_object(
      'preview', true,
      'originalStatus', status_text,
      'documentOrigins', origins
    );
  END;
  RETURN result;
END $$;
