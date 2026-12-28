-- 0046: Batch 1 Sourcing Integrity Hardening (forward-only, no DO $$ blocks)
-- 1. Unified v2_has_newer_issued_round helper so writable, award, follow, and clarification checks share one truth.
-- 2. Preserve scope_items.inquiry_quantity across initial RFQ, scope append/change, and next-round inheritance.
-- 3. Preserve occurredAt in v2_cmd_open_next_round and support re-opening after discarding an unissued R2+ draft.
-- 4. Carry unresolved R1 tasks & blocking constraints atomically into R2+ when R2+ is formally issued, and archive superseded R1 tasks cleanly.
-- 5. Keep blocking orthogonal to scope_kind on edit_task / task creation (editing wording never silently flips blocking).
-- 6. Enforce R2+ formal letter rule on draft confirmation (under FOR UPDATE lock) and reject roundNo > 1 on initial create_rfq_and_invite.
-- 7. Fix v2_cmd_notice missing invitation_id in clarification_refs and add full v2_check_invitation_writable guards across scope/notice/delete commands.

-- ============================================================
-- 1) Unified "superseded by a newer issued round" helper
-- ============================================================
CREATE OR REPLACE FUNCTION v2_has_newer_issued_round(p_invitation_id uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY INVOKER AS $$
  SELECT EXISTS (
    SELECT 1
    FROM rfq_invitations cur
    JOIN rfq_rounds cr ON cr.id = cur.round_id
    JOIN rfq_invitations nxt ON nxt.project_id = cur.project_id
      AND nxt.supplier_id = cur.supplier_id
    JOIN rfq_rounds nr ON nr.id = nxt.round_id
    WHERE cur.id = p_invitation_id
      AND nr.event_key = cr.event_key
      AND nxt.id <> cur.id
      AND nxt.current_scope_correspondence_id IS NOT NULL
      AND nxt.status NOT IN ('draft', 'declined')
      AND (nxt.predecessor_invitation_id = cur.id OR nr.round_no > cr.round_no)
  )
$$;

-- ============================================================
-- 2) Unified invitation writability check
-- ============================================================
CREATE OR REPLACE FUNCTION v2_check_invitation_writable(
  p_project_id uuid, p_invitation_id uuid, p_proposal_id uuid DEFAULT NULL
) RETURNS boolean LANGUAGE sql STABLE SECURITY INVOKER AS $$
  SELECT (v2_rls_is_trusted_service_caller() OR v2_rls_can_write_price(p_project_id))
  AND EXISTS (
    SELECT 1 FROM rfq_invitations i
    JOIN projects pr ON pr.id = i.project_id AND pr.status = 'active'
    JOIN rfq_rounds r ON r.id = i.round_id AND r.status = 'active'
    JOIN project_suppliers ps ON ps.project_id = i.project_id AND ps.supplier_id = i.supplier_id
    JOIN rfq_event_suppliers es ON es.project_id = i.project_id AND es.supplier_id = i.supplier_id AND es.event_key = r.event_key
    WHERE i.project_id = p_project_id AND i.id = p_invitation_id
      AND i.status NOT IN ('closed', 'declined')
      AND ps.participation_status = 'active'
      AND es.stage <> 'eliminated'
      AND NOT v2_is_inquiry_locked(i.id)
      AND NOT v2_has_newer_issued_round(i.id)
      AND (p_proposal_id IS NULL OR EXISTS (
        SELECT 1 FROM supplier_proposals s
        WHERE s.id = p_proposal_id AND s.invitation_id = i.id AND s.status = 'active'
      ))
  )
$$;

-- ============================================================
-- 3) Cross-round task & blocker carry-forward helper
-- ============================================================
CREATE OR REPLACE FUNCTION v2_carry_round_tasks(
  p_project_id uuid,
  p_from_inv_id uuid,
  p_to_inv_id uuid,
  p_to_scope_corr_id uuid,
  p_carry_ids uuid[],
  p_actor_id text,
  p_actor_name text,
  p_letter_summary text
) RETURNS int LANGUAGE plpgsql SECURITY INVOKER AS $$
DECLARE
  v_from_round_no int := 1;
  v_to_round_no int := 2;
  v_to_item_ids uuid[];
  v_old clarifications%ROWTYPE;
  v_old_ctx jsonb;
  v_old_items uuid[];
  v_kept_items uuid[];
  v_kept_codes jsonb;
  v_explicit boolean;
  v_is_blocking boolean;
  v_is_whole boolean;
  v_should_carry boolean;
  v_new_ctx jsonb;
  v_new_id uuid;
  v_new_status varchar(32);
  v_carried_count int := 0;
BEGIN
  IF p_from_inv_id IS NULL OR p_to_inv_id IS NULL OR p_to_scope_corr_id IS NULL THEN
    RETURN 0;
  END IF;

  SELECT r.round_no INTO v_from_round_no
  FROM rfq_invitations i JOIN rfq_rounds r ON r.id = i.round_id
  WHERE i.id = p_from_inv_id AND i.project_id = p_project_id;

  SELECT r.round_no INTO v_to_round_no
  FROM rfq_invitations i JOIN rfq_rounds r ON r.id = i.round_id
  WHERE i.id = p_to_inv_id AND i.project_id = p_project_id;

  SELECT COALESCE(array_agg(DISTINCT project_item_id), ARRAY[]::uuid[])
  INTO v_to_item_ids
  FROM scope_items
  WHERE project_id = p_project_id AND correspondence_id = p_to_scope_corr_id;

  FOR v_old IN
    SELECT * FROM clarifications
    WHERE project_id = p_project_id
      AND invitation_id = p_from_inv_id
      AND status NOT IN ('resolved', 'accepted_deviation')
    ORDER BY _created_at ASC, id ASC
    FOR UPDATE
  LOOP
    v_old_ctx := COALESCE(v_old.review_context, '{}'::jsonb);
    IF v_old_ctx ? 'carriedToClarificationId' THEN
      CONTINUE;
    END IF;

    v_explicit := (p_carry_ids IS NOT NULL AND v_old.id = ANY(p_carry_ids));
    v_is_blocking := (v_old_ctx->>'blocking' = 'true');
    v_is_whole := (v_old_ctx->>'wholeOffer' = 'true');

    SELECT COALESCE(array_agg(DISTINCT x), ARRAY[]::uuid[]) INTO v_old_items
    FROM (
      SELECT elem::uuid AS x
      FROM jsonb_array_elements_text(
        CASE WHEN jsonb_typeof(v_old_ctx->'itemIds') = 'array' THEN v_old_ctx->'itemIds' ELSE '[]'::jsonb END
      ) AS elem
      WHERE NULLIF(TRIM(elem), '') IS NOT NULL
      UNION
      SELECT cr.project_item_id AS x
      FROM clarification_refs cr
      WHERE cr.clarification_id = v_old.id AND cr.ref_role = 'target_item' AND cr.project_item_id IS NOT NULL
    ) sub;

    IF cardinality(v_old_items) > 0 THEN
      SELECT COALESCE(array_agg(x ORDER BY x), ARRAY[]::uuid[]) INTO v_kept_items
      FROM unnest(v_old_items) AS x
      WHERE x = ANY(v_to_item_ids);
    ELSE
      v_kept_items := ARRAY[]::uuid[];
    END IF;

    -- Carry forward if explicitly selected OR if it is an unresolved blocking / internal / design / review task
    -- whose scope still applies to R2 (wholeOffer, unscoped, or overlapping with R2 scope items).
    v_should_carry := v_explicit OR (
      (v_is_blocking OR v_old.scope_kind IN ('design_institute', 'internal_decision') OR v_old_ctx ? 'issueKey')
      AND (v_is_whole OR cardinality(v_old_items) = 0 OR cardinality(v_kept_items) > 0)
    );

    IF v_should_carry THEN
      v_new_ctx := v_old_ctx - 'proposalId' - 'versionId' - 'lineId' - 'lineIds' - 'decision' - 'decisions';
      IF cardinality(v_kept_items) > 0 THEN
        SELECT COALESCE(jsonb_agg(COALESCE(NULLIF(TRIM(si.snapshot_item_code), ''), pi.item_code)
               ORDER BY COALESCE(NULLIF(TRIM(si.snapshot_item_code), ''), pi.item_code)), '[]'::jsonb)
        INTO v_kept_codes
        FROM scope_items si
        JOIN project_items pi ON pi.id = si.project_item_id
        WHERE si.correspondence_id = p_to_scope_corr_id
          AND si.project_item_id = ANY(v_kept_items);
        v_new_ctx := v_new_ctx || jsonb_build_object(
          'itemIds', to_jsonb(v_kept_items),
          'itemCodes', v_kept_codes
        );
      ELSIF cardinality(v_old_items) > 0 THEN
        -- Explicitly carried even though original item wasn't in R2 scope: keep as whole-round note
        v_new_ctx := (v_new_ctx - 'itemIds' - 'itemCodes') || jsonb_build_object('wholeOffer', true);
      END IF;

      v_new_ctx := v_new_ctx || jsonb_build_object(
        'carriedFromClarificationId', v_old.id::text,
        'carriedFromInvitationId', p_from_inv_id::text,
        'carriedFromRoundNo', COALESCE(v_from_round_no, 1)
      );

      v_new_status := CASE WHEN v_explicit AND v_old.scope_kind = 'supplier' THEN 'sent' ELSE 'open' END;

      INSERT INTO clarifications (
        project_id, invitation_id, scope_kind, issue_type, question,
        outbound_summary, status, owner_user_id, owner_name,
        due_date, source_document_id, source_page_ref, review_context
      ) VALUES (
        p_project_id, p_to_inv_id, v_old.scope_kind, v_old.issue_type, v_old.question,
        CASE WHEN v_new_status = 'sent' THEN COALESCE(NULLIF(TRIM(p_letter_summary), ''), format('并入第 %s 轮询价函', v_to_round_no)) ELSE NULL END,
        v_new_status, COALESCE(NULLIF(p_actor_id, ''), v_old.owner_user_id),
        COALESCE(NULLIF(p_actor_name, ''), v_old.owner_name),
        v_old.due_date, v_old.source_document_id, v_old.source_page_ref,
        NULLIF(v_new_ctx, '{}'::jsonb)
      ) RETURNING id INTO v_new_id;

      IF cardinality(v_kept_items) > 0 THEN
        INSERT INTO clarification_refs (project_id, invitation_id, clarification_id, ref_role, project_item_id)
        SELECT p_project_id, p_to_inv_id, v_new_id, 'target_item', x
        FROM unnest(v_kept_items) AS x
        ON CONFLICT DO NOTHING;
      END IF;

      IF v_new_status = 'sent' THEN
        INSERT INTO clarification_refs (project_id, invitation_id, clarification_id, ref_role, correspondence_id)
        VALUES (p_project_id, p_to_inv_id, v_new_id, 'outbound_correspondence', p_to_scope_corr_id)
        ON CONFLICT DO NOTHING;
      END IF;

      UPDATE clarifications
      SET status = 'resolved',
          resolved_at = CURRENT_TIMESTAMP,
          resolved_by = NULLIF(p_actor_id, ''),
          resolution_note = format('已随第 %s 轮询价结转至新一轮继续跟进', v_to_round_no),
          review_context = v_old_ctx || jsonb_build_object(
            'decision', 'carried_to_next_round',
            'carriedToClarificationId', v_new_id::text,
            'supersededByRoundNo', v_to_round_no
          ),
          lock_version = lock_version + 1
      WHERE id = v_old.id;

      v_carried_count := v_carried_count + 1;
    ELSE
      UPDATE clarifications
      SET status = 'resolved',
          resolved_at = CURRENT_TIMESTAMP,
          resolved_by = NULLIF(p_actor_id, ''),
          resolution_note = format('已进入第 %s 轮询价，该事项未纳入新一轮范围，旧轮归档', v_to_round_no),
          review_context = v_old_ctx || jsonb_build_object(
            'decision', 'superseded_by_next_round',
            'supersededByRoundNo', v_to_round_no
          ),
          lock_version = lock_version + 1
      WHERE id = v_old.id;
    END IF;
  END LOOP;

  RETURN v_carried_count;
END $$;

-- ============================================================
-- 4) Update v2_review_level so carried invitation-level blockers
--    (proposalId IS NULL) also constrain R2+ quotes & awards
-- ============================================================
CREATE OR REPLACE FUNCTION v2_review_level(ln quote_lines)
RETURNS text LANGUAGE sql STABLE SECURITY INVOKER AS $$
  SELECT COALESCE((
    SELECT CASE WHEN bool_or(q.review_context->>'kind' = 'deviation') THEN 'major_deviation' ELSE 'pending_clarify' END
    FROM proposal_versions v
    JOIN clarifications q ON q.invitation_id = v.invitation_id
      AND (
        q.review_context->>'proposalId' = v.proposal_id::text
        OR NULLIF(q.review_context->>'proposalId', '') IS NULL
      )
    WHERE v.id = ln.proposal_version_id
      AND q.project_id = ln.project_id
      AND q.review_context->>'blocking' = 'true'
      AND (
        q.review_context->>'versionId' = ln.proposal_version_id::text
        OR (
          q.status NOT IN ('resolved', 'accepted_deviation')
          AND EXISTS (
            SELECT 1 FROM supplier_proposals p
            WHERE p.id = v.proposal_id AND p.latest_version_id = v.id
          )
        )
      )
      AND (q.status <> 'resolved' OR COALESCE(q.review_context->>'decision', '') NOT IN ('satisfied', 'mistake'))
      AND (
        q.review_context->>'wholeOffer' = 'true'
        OR (
          NULLIF(q.review_context->>'lineId', '') IS NULL
          AND COALESCE(jsonb_array_length(CASE WHEN jsonb_typeof(q.review_context->'lineIds') = 'array' THEN q.review_context->'lineIds' ELSE '[]'::jsonb END), 0) = 0
          AND COALESCE(jsonb_array_length(CASE WHEN jsonb_typeof(q.review_context->'itemIds') = 'array' THEN q.review_context->'itemIds' ELSE '[]'::jsonb END), 0) = 0
        )
        OR q.review_context->'lineIds' ? ln.id::text
        OR EXISTS (
          SELECT 1 FROM quote_line_items li
          WHERE li.quote_line_id = ln.id
            AND q.review_context->'itemIds' ? li.project_item_id::text
        )
      )
    HAVING count(*) > 0
  ), ln.deviation_level)
$$;

-- ============================================================
-- 5) Upgrade v2_cmd_create_rfq_and_invite:
--    - Reject roundNo > 1 (must use open_next_round for lineage & formal letter)
--    - Preserve inquiryQuantity on initial scope_items & pending drafts
-- ============================================================
CREATE OR REPLACE FUNCTION v2_cmd_create_rfq_and_invite(p_payload jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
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
  v_inq_qty text;
  v_doc jsonb;
  v_resolved_items jsonb := '[]'::jsonb;
  v_item_count int := 0;
  v_created_inv_ids uuid[] := ARRAY[]::uuid[];
  v_resp jsonb;
BEGIN
  IF v_round_no > 1 THEN
    RAISE EXCEPTION 'INVALID_ACTION: 发起第 % 轮询价请使用「推进下一轮」(open_next_round)，以保留轮次继承关系与正式发函约束', v_round_no;
  END IF;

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
      v_inq_qty := NULLIF(TRIM(v_entry->>'inquiryQuantity'), '');
      v_resolved_items := v_resolved_items || jsonb_build_array(
        jsonb_build_object(
          'projectItemId', v_item_id,
          'itemRequirementRevisionId', v_rev_id,
          'sourcePackageId', v_pkg_id,
          'sourcePackageName', v_pkg_name,
          'inquiryQuantity', v_inq_qty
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
              item_requirement_revision_id, source_package_id, source_package_name,
              inquiry_quantity, change_kind
            ) VALUES (
              v_project_id, v_inv_id, v_corr_id,
              (v_entry->>'projectItemId')::uuid,
              (v_entry->>'itemRequirementRevisionId')::uuid,
              NULLIF(v_entry->>'sourcePackageId', '')::uuid,
              NULLIF(v_entry->>'sourcePackageName', ''),
              NULLIF(TRIM(v_entry->>'inquiryQuantity'), ''),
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

-- ============================================================
-- 6) Upgrade v2_cmd_confirm_scope_change:
--    - Enforce v2_check_invitation_writable
--    - Load draft pending_scope_payload_json atomically inside SQL (fixes retry idempotency hash!)
--    - Enforce R2+ formal letter rule under FOR UPDATE lock when enforceNextRoundLetter=true
--    - Preserve inquiry_quantity & frozen snapshot columns on carried items + upsert items
--    - Trigger v2_carry_round_tasks when an unissued R2+ successor becomes formally notified
-- ============================================================
CREATE OR REPLACE FUNCTION v2_cmd_confirm_scope_change(p_payload jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
AS $$
DECLARE
  v_project_id uuid := (p_payload->>'projectId')::uuid;
  v_inv_id uuid := (p_payload->>'invitationId')::uuid;
  v_expected_lock int := NULLIF(p_payload->>'expectedLockVersion', '')::int;
  v_has_expected_prev boolean := (p_payload ? 'expectedPrevScopeId');
  v_expected_prev uuid := NULLIF(p_payload->>'expectedPrevScopeId', '')::uuid;
  v_draft_id uuid := NULLIF(p_payload->>'draftCorrespondenceId', '')::uuid;
  v_idem_key varchar(128) := NULLIF(p_payload->>'idempotencyKey', '');
  v_payload_hash varchar(64) := COALESCE(NULLIF(p_payload->>'payloadHash', ''), '');
  v_enforce_next_letter boolean := COALESCE((p_payload->>'enforceNextRoundLetter')::boolean, false);
  v_receipt record;
  v_inv record;
  v_round_no int := 1;
  v_draft_row correspondence%ROWTYPE;
  v_existing record;
  v_corr_id uuid;
  v_event_type varchar(32);
  v_was_unissued boolean;
  v_effective_channel text;
  v_effective_summary text;
  v_effective_upsert jsonb;
  v_effective_remove jsonb;
  v_carry_json jsonb;
  v_carry_ids uuid[];
  v_removed_ids uuid[];
  v_entry jsonb;
  v_item_id uuid;
  v_rev_id uuid;
  v_pkg_id uuid;
  v_pkg_name varchar(160);
  v_doc jsonb;
  v_doc_count int := 0;
  v_final_count int;
  v_resp jsonb;
BEGIN
  SELECT * INTO v_inv
  FROM rfq_invitations
  WHERE id = v_inv_id AND project_id = v_project_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_FOUND: invitation not found';
  END IF;

  IF v_idem_key IS NOT NULL THEN
    SELECT payload_hash, response_json INTO v_receipt
    FROM command_receipts
    WHERE project_id = v_project_id AND command_type = 'confirm_scope_change' AND idempotency_key = v_idem_key;
    IF FOUND THEN
      IF v_payload_hash <> '' AND v_receipt.payload_hash <> '' AND v_receipt.payload_hash <> v_payload_hash THEN
        RAISE EXCEPTION 'IDEMPOTENCY_CONFLICT: same idempotencyKey with different payload';
      END IF;
      RETURN v_receipt.response_json || jsonb_build_object('replayed', true);
    END IF;

    SELECT id, event_type, payload_hash INTO v_existing
    FROM correspondence
    WHERE invitation_id = v_inv_id AND idempotency_key = v_idem_key;
    IF FOUND THEN
      IF v_payload_hash <> '' AND v_existing.payload_hash IS NOT NULL AND v_existing.payload_hash <> v_payload_hash THEN
        RAISE EXCEPTION 'IDEMPOTENCY_CONFLICT: same idempotencyKey with different payload';
      END IF;
      SELECT COUNT(*) INTO v_final_count FROM scope_items WHERE correspondence_id = v_existing.id;
      RETURN jsonb_build_object(
        'ok', true, 'replayed', true, 'correspondenceId', v_existing.id,
        'eventType', v_existing.event_type, 'scopeItemCount', v_final_count
      );
    END IF;
  END IF;

  IF NOT v2_check_invitation_writable(v_project_id, v_inv_id) THEN
    RAISE EXCEPTION 'LOCK_CONFLICT: 当前询价不可修改（已锁定、已关闭、已淘汰或已有后续轮次）';
  END IF;

  IF v_expected_lock IS NOT NULL AND v_inv.lock_version <> v_expected_lock THEN
    RAISE EXCEPTION 'LOCK_CONFLICT: invitation lock_version mismatch';
  END IF;

  SELECT round_no INTO v_round_no FROM rfq_rounds WHERE id = v_inv.round_id;
  v_was_unissued := (v_inv.current_scope_correspondence_id IS NULL);
  v_effective_upsert := COALESCE(p_payload->'upsertItems', '[]'::jsonb);
  v_effective_remove := COALESCE(p_payload->'removeItemIds', '[]'::jsonb);
  v_carry_json := p_payload->'carryClarificationIds';

  IF v_draft_id IS NOT NULL THEN
    SELECT * INTO v_draft_row
    FROM correspondence
    WHERE id = v_draft_id
      AND invitation_id = v_inv_id
      AND project_id = v_project_id
      AND delivery_status = 'pending_notify'
    FOR UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'DRAFT_NOT_FOUND: pending scope draft not found or already confirmed';
    END IF;

    IF jsonb_typeof(v_effective_upsert) = 'array' AND jsonb_array_length(v_effective_upsert) = 0
       AND jsonb_typeof(v_effective_remove) = 'array' AND jsonb_array_length(v_effective_remove) = 0
       AND v_draft_row.pending_scope_payload_json IS NOT NULL THEN
      v_effective_upsert := COALESCE(v_draft_row.pending_scope_payload_json->'upsertItems', '[]'::jsonb);
      v_effective_remove := COALESCE(v_draft_row.pending_scope_payload_json->'removeItemIds', '[]'::jsonb);
      IF NOT v_has_expected_prev AND v_draft_row.pending_scope_payload_json ? 'expectedPrevScopeId' THEN
        v_has_expected_prev := true;
        v_expected_prev := NULLIF(v_draft_row.pending_scope_payload_json->>'expectedPrevScopeId', '')::uuid;
      END IF;
    END IF;

    IF v_carry_json IS NULL AND v_draft_row.pending_scope_payload_json ? 'carryClarificationIds' THEN
      v_carry_json := v_draft_row.pending_scope_payload_json->'carryClarificationIds';
    END IF;
  END IF;

  IF v_has_expected_prev
     AND (v_inv.current_scope_correspondence_id IS DISTINCT FROM v_expected_prev) THEN
    RAISE EXCEPTION 'SCOPE_CHAIN_CONFLICT: invitation current scope changed concurrently';
  END IF;

  v_effective_channel := COALESCE(NULLIF(p_payload->>'channel', ''), v_draft_row.channel, 'wechat');

  -- Enforce formal letter rule for R2+ first issuance when invoked through service/MCP/UI
  IF v_enforce_next_letter AND v_was_unissued AND (COALESCE(v_round_no, 1) >= 2 OR v_inv.predecessor_invitation_id IS NOT NULL) THEN
    IF v_effective_channel <> 'letter' THEN
      RAISE EXCEPTION 'INVALID_CHANNEL: 第 % 轮询价正式发出必须使用正式书面发函（channel=letter）', COALESCE(v_round_no, 2);
    END IF;
    v_doc_count := CASE
      WHEN p_payload ? 'documentLinks' AND jsonb_typeof(p_payload->'documentLinks') = 'array'
        THEN jsonb_array_length(p_payload->'documentLinks')
      ELSE 0
    END;
    IF v_draft_id IS NOT NULL THEN
      v_doc_count := v_doc_count + (
        SELECT COUNT(*)::int FROM document_links
        WHERE project_id = v_project_id AND correspondence_id = v_draft_id
      );
    END IF;
    IF v_doc_count = 0 THEN
      RAISE EXCEPTION 'INVALID_ATTACHMENT: 第 % 轮询价正式发出前必须上传实发询价函附件', COALESCE(v_round_no, 2);
    END IF;
  END IF;

  v_event_type := CASE WHEN v_was_unissued THEN 'initial_rfq' ELSE 'scope_change' END;

  IF v_draft_id IS NOT NULL THEN
    v_effective_summary := COALESCE(NULLIF(p_payload->>'summary', ''), v_draft_row.summary);
    UPDATE correspondence
    SET
      event_type = v_event_type,
      delivery_status = 'notified',
      prev_scope_correspondence_id = v_inv.current_scope_correspondence_id,
      occurred_at = COALESCE(NULLIF(p_payload->>'occurredAt', '')::timestamptz, CURRENT_TIMESTAMP),
      channel = v_effective_channel,
      actor_name = COALESCE(NULLIF(p_payload->>'actorName', ''), actor_name),
      summary = v_effective_summary,
      detail_note = COALESCE(NULLIF(p_payload->>'detailNote', ''), detail_note),
      pending_scope_payload_json = NULL,
      idempotency_key = v_idem_key,
      payload_hash = NULLIF(v_payload_hash, '')
    WHERE id = v_draft_id
    RETURNING id INTO v_corr_id;
  ELSE
    v_corr_id := gen_random_uuid();
    v_effective_summary := COALESCE(
      NULLIF(p_payload->>'summary', ''),
      CASE WHEN v_event_type = 'initial_rfq' THEN '首次发询' ELSE '追加/变更询价范围' END
    );
    INSERT INTO correspondence (
      id, project_id, invitation_id, direction, event_type, delivery_status,
      prev_scope_correspondence_id, occurred_at, channel, actor_name,
      summary, detail_note, idempotency_key, payload_hash
    ) VALUES (
      v_corr_id, v_project_id, v_inv_id, 'outbound', v_event_type, 'notified',
      v_inv.current_scope_correspondence_id,
      COALESCE(NULLIF(p_payload->>'occurredAt', '')::timestamptz, CURRENT_TIMESTAMP),
      v_effective_channel,
      NULLIF(p_payload->>'actorName', ''),
      v_effective_summary,
      NULLIF(p_payload->>'detailNote', ''),
      v_idem_key, NULLIF(v_payload_hash, '')
    );
  END IF;

  SELECT COALESCE(array_agg(elem::uuid), ARRAY[]::uuid[]) INTO v_removed_ids
  FROM jsonb_array_elements_text(
    CASE WHEN jsonb_typeof(v_effective_remove) = 'array' THEN v_effective_remove ELSE '[]'::jsonb END
  ) AS elem;

  -- Step A: STRICTLY carry forward previous notified scope items, historical revisions,
  -- custom inquiry_quantity, and frozen snapshot item codes/tree placement!
  IF v_inv.current_scope_correspondence_id IS NOT NULL THEN
    INSERT INTO scope_items (
      project_id, invitation_id, correspondence_id, project_item_id,
      item_requirement_revision_id, source_package_id, source_package_name,
      inquiry_quantity, snapshot_item_code, snapshot_parent_id, snapshot_sort_order, change_kind
    )
    SELECT
      v_project_id, v_inv_id, v_corr_id, si.project_item_id,
      si.item_requirement_revision_id, si.source_package_id, si.source_package_name,
      si.inquiry_quantity, si.snapshot_item_code, si.snapshot_parent_id, si.snapshot_sort_order, 'carried'
    FROM scope_items si
    WHERE si.correspondence_id = v_inv.current_scope_correspondence_id
      AND NOT (si.project_item_id = ANY(v_removed_ids));
  END IF;

  -- Step B: Apply explicitly added or amended items while preserving inquiry_quantity
  IF jsonb_typeof(v_effective_upsert) = 'array' THEN
    FOR v_entry IN SELECT * FROM jsonb_array_elements(v_effective_upsert) LOOP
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

      UPDATE scope_items
      SET
        item_requirement_revision_id = v_rev_id,
        source_package_id = COALESCE(v_pkg_id, source_package_id),
        source_package_name = COALESCE(v_pkg_name, source_package_name),
        inquiry_quantity = CASE
          WHEN v_entry ? 'inquiryQuantity' THEN NULLIF(TRIM(v_entry->>'inquiryQuantity'), '')
          ELSE inquiry_quantity
        END,
        change_kind = 'amended'
      WHERE correspondence_id = v_corr_id AND project_item_id = v_item_id;

      IF NOT FOUND THEN
        INSERT INTO scope_items (
          project_id, invitation_id, correspondence_id, project_item_id,
          item_requirement_revision_id, source_package_id, source_package_name,
          inquiry_quantity, change_kind
        ) VALUES (
          v_project_id, v_inv_id, v_corr_id, v_item_id,
          v_rev_id, v_pkg_id, v_pkg_name,
          NULLIF(TRIM(v_entry->>'inquiryQuantity'), ''),
          CASE WHEN v_event_type = 'initial_rfq' THEN 'initial' ELSE 'added' END
        );
      END IF;
    END LOOP;
  END IF;

  SELECT COUNT(*) INTO v_final_count FROM scope_items WHERE correspondence_id = v_corr_id;
  IF v_final_count = 0 THEN
    RAISE EXCEPTION 'EMPTY_SCOPE: confirmed scope must contain at least one item';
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

  UPDATE rfq_invitations
  SET
    current_scope_correspondence_id = v_corr_id,
    status = CASE WHEN status IN ('draft', 'responded') THEN 'sent_waiting' ELSE status END,
    due_date = COALESCE(NULLIF(p_payload->>'dueDate', ''), due_date),
    lock_version = lock_version + 1
  WHERE id = v_inv_id AND project_id = v_project_id;

  -- If this was the first formal issuance of an R2+ successor invitation, carry unresolved R1 tasks & blockers forward!
  IF v_was_unissued AND v_inv.predecessor_invitation_id IS NOT NULL THEN
    SELECT COALESCE(array_agg(elem::uuid), ARRAY[]::uuid[]) INTO v_carry_ids
    FROM jsonb_array_elements_text(
      CASE WHEN jsonb_typeof(v_carry_json) = 'array' THEN v_carry_json ELSE '[]'::jsonb END
    ) AS elem
    WHERE NULLIF(TRIM(elem), '') IS NOT NULL;

    PERFORM v2_carry_round_tasks(
      v_project_id,
      v_inv.predecessor_invitation_id,
      v_inv_id,
      v_corr_id,
      v_carry_ids,
      NULLIF(p_payload->>'actorId', ''),
      COALESCE(NULLIF(p_payload->>'actorName', ''), v_inv.owner_name),
      v_effective_summary
    );
  END IF;

  v_resp := jsonb_build_object(
    'ok', true, 'replayed', false, 'correspondenceId', v_corr_id,
    'eventType', v_event_type, 'scopeItemCount', v_final_count
  );

  IF v_idem_key IS NOT NULL THEN
    INSERT INTO command_receipts (project_id, command_type, idempotency_key, payload_hash, response_json)
    VALUES (v_project_id, 'confirm_scope_change', v_idem_key, v_payload_hash, v_resp);
  END IF;

  RETURN v_resp;
END;
$$;

-- ============================================================
-- 7) Upgrade v2_cmd_open_next_round & v2_cmd_adjusted_round:
--    - Preserve occurredAt
--    - Preserve inquiry_quantity across next-round inheritance & adjustedItems
--    - Allow re-opening after discarding an unissued R2+ draft (status='declined', scope IS NULL)
--    - Trigger cross-round task & blocker carry-forward when formally issued
-- ============================================================
CREATE OR REPLACE FUNCTION v2_cmd_open_next_round(p_payload jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
AS $$
DECLARE
  v_project_id uuid := (p_payload->>'projectId')::uuid;
  v_source_round_id uuid := (p_payload->>'sourceRoundId')::uuid;
  v_target_title varchar(200) := NULLIF(p_payload->>'title', '');
  v_notify boolean := COALESCE((p_payload->>'notifyImmediately')::boolean, false);
  v_occurred_at timestamptz := COALESCE(NULLIF(p_payload->>'occurredAt', '')::timestamptz, CURRENT_TIMESTAMP);
  v_due_date varchar(32) := NULLIF(p_payload->>'dueDate', '');
  v_channel varchar(32) := COALESCE(NULLIF(p_payload->>'channel', ''), 'wechat');
  v_actor_id text := NULLIF(p_payload->>'actorId', '');
  v_actor_name varchar(120) := NULLIF(p_payload->>'actorName', '');
  v_summary text := NULLIF(p_payload->>'summary', '');
  v_notes text := NULLIF(p_payload->>'notes', '');
  v_idem_key varchar(128) := NULLIF(p_payload->>'idempotencyKey', '');
  v_payload_hash varchar(64) := COALESCE(NULLIF(p_payload->>'payloadHash', ''), '');
  v_carry_json jsonb := CASE WHEN jsonb_typeof(p_payload->'carryClarificationIds') = 'array' THEN p_payload->'carryClarificationIds' ELSE '[]'::jsonb END;
  v_carry_ids uuid[];
  v_receipt record;
  v_src_round record;
  v_target_round_no int;
  v_target_round record;
  v_target_round_id uuid;
  v_entry jsonb;
  v_src_inv_id uuid;
  v_expected_scope_id uuid;
  v_upgrade_ids uuid[];
  v_versions uuid[];
  v_expected_versions uuid[];
  v_src_inv record;
  v_existing_inv rfq_invitations%ROWTYPE;
  v_ps record;
  v_es record;
  v_new_inv_id uuid;
  v_new_corr_id uuid;
  v_si record;
  v_chosen_rev_id uuid;
  v_draft_items jsonb;
  v_copied_count int;
  v_doc jsonb;
  v_effective_summary text;
  v_created_inv_ids uuid[] := ARRAY[]::uuid[];
  v_resp jsonb;
BEGIN
  SELECT * INTO v_src_round
  FROM rfq_rounds
  WHERE id = v_source_round_id AND project_id = v_project_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_FOUND: source rfq round not found';
  END IF;

  IF v_idem_key IS NOT NULL THEN
    SELECT payload_hash, response_json INTO v_receipt
    FROM command_receipts
    WHERE project_id = v_project_id AND command_type = 'open_next_round' AND idempotency_key = v_idem_key;
    IF FOUND THEN
      IF v_payload_hash <> '' AND v_receipt.payload_hash <> '' AND v_receipt.payload_hash <> v_payload_hash THEN
        RAISE EXCEPTION 'IDEMPOTENCY_CONFLICT: same idempotencyKey with different payload';
      END IF;
      RETURN v_receipt.response_json || jsonb_build_object('replayed', true);
    END IF;
  END IF;

  SELECT COALESCE(array_agg(elem::uuid), ARRAY[]::uuid[]) INTO v_carry_ids
  FROM jsonb_array_elements_text(v_carry_json) AS elem
  WHERE NULLIF(TRIM(elem), '') IS NOT NULL;

  v_target_round_no := v_src_round.round_no + 1;

  SELECT * INTO v_target_round
  FROM rfq_rounds
  WHERE project_id = v_project_id
    AND event_key = v_src_round.event_key
    AND round_no = v_target_round_no
  FOR UPDATE;

  IF FOUND THEN
    IF v_target_round.status <> 'active' THEN
      RAISE EXCEPTION 'TARGET_ROUND_CLOSED: target round R% is already %', v_target_round_no, v_target_round.status;
    END IF;
    v_target_round_id := v_target_round.id;
  ELSE
    v_target_round_id := gen_random_uuid();
    INSERT INTO rfq_rounds (
      id, project_id, event_key, title, round_no, source_package_id, status, notes
    ) VALUES (
      v_target_round_id, v_project_id, v_src_round.event_key,
      COALESCE(v_target_title, format('%s（第 %s 轮）', v_src_round.title, v_target_round_no)),
      v_target_round_no, v_src_round.source_package_id, 'active', v_notes
    );
  END IF;

  FOR v_entry IN
    SELECT value
    FROM jsonb_array_elements(p_payload->'entries') AS value
    ORDER BY (value->>'sourceInvitationId')::uuid
  LOOP
    v_src_inv_id := (v_entry->>'sourceInvitationId')::uuid;
    v_expected_scope_id := NULLIF(v_entry->>'expectedSourceScopeId', '')::uuid;

    SELECT COALESCE(array_agg(elem::uuid), ARRAY[]::uuid[]) INTO v_upgrade_ids
    FROM jsonb_array_elements_text(COALESCE(v_entry->'upgradeRevisionItemIds', '[]'::jsonb)) AS elem;

    SELECT * INTO v_src_inv
    FROM rfq_invitations
    WHERE id = v_src_inv_id AND project_id = v_project_id AND round_id = v_source_round_id
    FOR UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'INVALID_SOURCE_INVITATION: invitation % does not belong to source round', v_src_inv_id;
    END IF;

    SELECT * INTO v_ps
    FROM project_suppliers
    WHERE project_id = v_project_id AND supplier_id = v_src_inv.supplier_id;
    IF FOUND AND v_ps.participation_status = 'excluded' THEN
      RAISE EXCEPTION 'SUPPLIER_EXCLUDED: supplier is excluded from this project';
    END IF;

    SELECT * INTO v_es
    FROM rfq_event_suppliers
    WHERE project_id = v_project_id AND event_key = v_src_round.event_key AND supplier_id = v_src_inv.supplier_id;
    IF FOUND AND v_es.stage = 'eliminated' THEN
      RAISE EXCEPTION 'SUPPLIER_ELIMINATED: supplier is eliminated in this sourcing event';
    END IF;

    IF v_src_inv.current_scope_correspondence_id IS NULL THEN
      RAISE EXCEPTION 'SOURCE_SCOPE_REQUIRED: source invitation % has no notified scope to carry into R%', v_src_inv_id, v_target_round_no;
    END IF;

    IF v_expected_scope_id IS NOT NULL AND v_src_inv.current_scope_correspondence_id <> v_expected_scope_id THEN
      RAISE EXCEPTION 'SCOPE_CHAIN_CONFLICT: source scope changed since preview; please refresh';
    END IF;

    PERFORM 1 FROM supplier_proposals
      WHERE project_id = v_project_id AND invitation_id = v_src_inv_id
      ORDER BY id FOR UPDATE;
    SELECT COALESCE(array_agg(latest_version_id ORDER BY latest_version_id), ARRAY[]::uuid[])
      INTO v_versions FROM supplier_proposals
      WHERE project_id = v_project_id AND invitation_id = v_src_inv_id
        AND status = 'active' AND latest_version_id IS NOT NULL;
    IF v_entry ? 'expectedQuoteVersionIds' THEN
      SELECT COALESCE(array_agg(elem::uuid ORDER BY elem::uuid), ARRAY[]::uuid[])
        INTO v_expected_versions
        FROM jsonb_array_elements_text(v_entry->'expectedQuoteVersionIds') AS elem;
      IF v_versions <> v_expected_versions THEN
        RAISE EXCEPTION 'SCOPE_CHAIN_CONFLICT: 报价已更新，请重新查看本轮设备';
      END IF;
    END IF;

    -- Reuse shell cleanly if a previous unissued draft for this round was discarded (status='declined', scope IS NULL)
    SELECT * INTO v_existing_inv
    FROM rfq_invitations
    WHERE round_id = v_target_round_id AND supplier_id = v_src_inv.supplier_id
    FOR UPDATE;

    IF FOUND THEN
      IF v_existing_inv.status = 'declined'
         AND v_existing_inv.current_scope_correspondence_id IS NULL
         AND NOT EXISTS (SELECT 1 FROM supplier_proposals WHERE invitation_id = v_existing_inv.id) THEN
        v_new_inv_id := v_existing_inv.id;
        UPDATE rfq_invitations
        SET owner_user_id = v_src_inv.owner_user_id,
            owner_name = COALESCE(v_actor_name, v_src_inv.owner_name),
            due_date = v_due_date,
            status = 'draft',
            predecessor_invitation_id = v_src_inv.id,
            copied_from_scope_id = v_src_inv.current_scope_correspondence_id,
            lock_version = lock_version + 1
        WHERE id = v_new_inv_id;
      ELSE
        RAISE EXCEPTION 'LOCK_CONFLICT: 该厂家在第 % 轮已存在询价记录，请直接在该轮办理', v_target_round_no;
      END IF;
    ELSE
      v_new_inv_id := gen_random_uuid();
      INSERT INTO rfq_invitations (
        id, project_id, round_id, supplier_id,
        owner_user_id, owner_name, due_date, status,
        predecessor_invitation_id, copied_from_scope_id
      ) VALUES (
        v_new_inv_id, v_project_id, v_target_round_id, v_src_inv.supplier_id,
        v_src_inv.owner_user_id, COALESCE(v_actor_name, v_src_inv.owner_name), v_due_date, 'draft',
        v_src_inv.id, v_src_inv.current_scope_correspondence_id
      );
    END IF;

    v_new_corr_id := gen_random_uuid();
    v_draft_items := '[]'::jsonb;
    v_copied_count := 0;
    v_effective_summary := COALESCE(v_summary, format('发起第 %s 轮询价', v_target_round_no));

    IF v_notify THEN
      INSERT INTO correspondence (
        id, project_id, invitation_id, direction, event_type, delivery_status,
        occurred_at, channel, actor_name, summary, detail_note
      ) VALUES (
        v_new_corr_id, v_project_id, v_new_inv_id, 'outbound', 'initial_rfq', 'notified',
        v_occurred_at, v_channel, COALESCE(v_actor_name, v_src_inv.owner_name),
        v_effective_summary, v_notes
      );
    END IF;

    FOR v_si IN
      WITH follow AS (
        SELECT project_item_id FROM scope_items
        WHERE correspondence_id = v_src_inv.current_scope_correspondence_id
          AND cardinality(v_versions) = 0
        UNION
        SELECT li.project_item_id
        FROM quote_lines l
        JOIN quote_line_items li ON li.quote_line_id = l.id
          AND li.proposal_version_id = l.proposal_version_id AND li.project_id = l.project_id
        WHERE l.project_id = v_project_id AND l.proposal_version_id = ANY(v_versions)
          AND li.coverage_role IN ('supply_primary','supply_included')
          AND l.response_type = 'offered'
          AND (l.pricing_role IN ('included_in_line','free_of_charge')
            OR (l.pricing_role IN ('single_item','bundle_total')
              AND (l.supplier_line_total_minor IS NOT NULL OR l.unit_price_decimal IS NOT NULL)))
      )
      SELECT pi.id AS project_item_id,
        COALESCE(si.item_requirement_revision_id, pi.current_revision_id) AS item_requirement_revision_id,
        si.source_package_id, si.source_package_name, si.inquiry_quantity, pi.current_revision_id
      FROM follow f JOIN project_items pi ON pi.id = f.project_item_id AND pi.project_id = v_project_id
      LEFT JOIN scope_items si ON si.project_item_id = f.project_item_id
        AND si.correspondence_id = v_src_inv.current_scope_correspondence_id
      ORDER BY pi.id
    LOOP
      IF v_si.project_item_id = ANY(v_upgrade_ids) AND v_si.current_revision_id IS NOT NULL THEN
        v_chosen_rev_id := v_si.current_revision_id;
      ELSE
        v_chosen_rev_id := v_si.item_requirement_revision_id;
      END IF;

      IF v_notify THEN
        INSERT INTO scope_items (
          project_id, invitation_id, correspondence_id, project_item_id,
          item_requirement_revision_id, source_package_id, source_package_name,
          inquiry_quantity, change_kind
        ) VALUES (
          v_project_id, v_new_inv_id, v_new_corr_id, v_si.project_item_id,
          v_chosen_rev_id, v_si.source_package_id, v_si.source_package_name,
          v_si.inquiry_quantity,
          CASE WHEN v_chosen_rev_id <> v_si.item_requirement_revision_id THEN 'amended' ELSE 'initial' END
        );
      ELSE
        v_draft_items := v_draft_items || jsonb_build_array(
          jsonb_build_object(
            'projectItemId', v_si.project_item_id,
            'itemRequirementRevisionId', v_chosen_rev_id,
            'sourcePackageId', v_si.source_package_id,
            'sourcePackageName', v_si.source_package_name,
            'inquiryQuantity', v_si.inquiry_quantity
          )
        );
      END IF;
      v_copied_count := v_copied_count + 1;
    END LOOP;

    IF v_copied_count = 0 THEN
      RAISE EXCEPTION 'EMPTY_SCOPE: source invitation % scope has 0 items', v_src_inv_id;
    END IF;

    IF v_notify THEN
      UPDATE rfq_invitations
      SET current_scope_correspondence_id = v_new_corr_id, status = 'sent_waiting', lock_version = lock_version + 1
      WHERE id = v_new_inv_id;

      PERFORM v2_carry_round_tasks(
        v_project_id,
        v_src_inv.id,
        v_new_inv_id,
        v_new_corr_id,
        v_carry_ids,
        v_actor_id,
        COALESCE(v_actor_name, v_src_inv.owner_name),
        v_effective_summary
      );
    ELSE
      INSERT INTO correspondence (
        id, project_id, invitation_id, direction, event_type, delivery_status,
        pending_scope_payload_json, channel, actor_name, summary, detail_note
      ) VALUES (
        v_new_corr_id, v_project_id, v_new_inv_id, 'outbound', 'initial_rfq', 'pending_notify',
        jsonb_build_object(
          'expectedPrevScopeId', NULL,
          'upsertItems', v_draft_items,
          'removeItemIds', '[]'::jsonb,
          'carryClarificationIds', v_carry_json
        ),
        v_channel, COALESCE(v_actor_name, v_src_inv.owner_name),
        COALESCE(v_summary, format('第 %s 轮待发范围草稿（继承第 %s 轮 %s 项）', v_target_round_no, v_src_round.round_no, v_copied_count)),
        v_notes
      );
    END IF;

    IF p_payload ? 'documentLinks' AND jsonb_typeof(p_payload->'documentLinks') = 'array' THEN
      FOR v_doc IN SELECT * FROM jsonb_array_elements(p_payload->'documentLinks') LOOP
        INSERT INTO document_links (project_id, document_id, link_purposes_json, correspondence_id)
        VALUES (
          v_project_id,
          (v_doc->>'documentId')::uuid,
          COALESCE(v_doc->'purposes', '["rfq_outbound"]'::jsonb),
          v_new_corr_id
        );
      END LOOP;
    END IF;

    v_created_inv_ids := array_append(v_created_inv_ids, v_new_inv_id);
  END LOOP;

  IF COALESCE(array_length(v_created_inv_ids, 1), 0) = 0 THEN
    RAISE EXCEPTION 'EMPTY_ENTRIES: at least one source invitation must be provided';
  END IF;

  v_resp := jsonb_build_object(
    'ok', true,
    'replayed', false,
    'roundId', v_target_round_id,
    'roundNo', v_target_round_no,
    'invitationIds', to_jsonb(v_created_inv_ids)
  );

  IF v_idem_key IS NOT NULL THEN
    INSERT INTO command_receipts (project_id, command_type, idempotency_key, payload_hash, response_json)
    VALUES (v_project_id, 'open_next_round', v_idem_key, v_payload_hash, v_resp);
  END IF;

  RETURN v_resp;
END;
$$;

CREATE OR REPLACE FUNCTION v2_cmd_adjusted_round(p jsonb) RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER AS $$
DECLARE
  pid uuid := (p->>'projectId')::uuid;
  invite rfq_invitations%ROWTYPE;
  c correspondence%ROWTYPE;
  output jsonb;
  raw_items jsonb;
  next_items jsonb;
  item jsonb;
  src jsonb;
  req_rev uuid;
  prev_qty text;
BEGIN
  IF NOT EXISTS(SELECT 1 FROM jsonb_array_elements(p->'entries') e WHERE e ? 'adjustedItems') THEN
    RETURN v2_cmd_open_next_round(p);
  END IF;
  output := v2_cmd_open_next_round(p || jsonb_build_object('notifyImmediately', false));
  IF (output->>'replayed')::boolean THEN RETURN output; END IF;
  FOR invite IN
    SELECT * FROM rfq_invitations
    WHERE project_id = pid AND id IN (SELECT value::uuid FROM jsonb_array_elements_text(output->'invitationIds'))
  LOOP
    SELECT * INTO STRICT c FROM correspondence WHERE invitation_id = invite.id AND delivery_status = 'pending_notify' ORDER BY _created_at DESC LIMIT 1;
    SELECT e INTO STRICT src FROM jsonb_array_elements(p->'entries') e WHERE e->>'sourceInvitationId' = invite.predecessor_invitation_id::text;
    raw_items := COALESCE(src->'adjustedItems', c.pending_scope_payload_json->'upsertItems');
    IF COALESCE(jsonb_array_length(raw_items), 0) = 0 THEN
      RAISE EXCEPTION 'LOCK_CONFLICT: 新一轮询价范围不能为空';
    END IF;
    next_items := '[]'::jsonb;
    FOR item IN SELECT value FROM jsonb_array_elements(raw_items) LOOP
      req_rev := NULLIF(TRIM(COALESCE(item->>'itemRequirementRevisionId', '')), '')::uuid;
      IF NOT EXISTS(
        SELECT 1 FROM project_items i
        WHERE i.project_id = pid AND i.id = (item->>'projectItemId')::uuid AND i.item_kind = 'demand'
          AND (
            (i.status = 'active' AND (req_rev IS NULL OR i.current_revision_id = req_rev))
            OR (
              req_rev IS NOT NULL AND invite.copied_from_scope_id IS NOT NULL AND EXISTS(
                SELECT 1 FROM scope_items prev_si
                WHERE prev_si.correspondence_id = invite.copied_from_scope_id
                  AND prev_si.project_item_id = i.id
                  AND prev_si.item_requirement_revision_id = req_rev
              )
            )
          )
        FOR UPDATE
      ) THEN
        RAISE EXCEPTION 'LOCK_CONFLICT: 设备需求已变化，请重新核对';
      END IF;
      -- Preserve prior inquiry_quantity when caller adjusted scope without overriding that item's quantity
      IF NOT (item ? 'inquiryQuantity') AND invite.copied_from_scope_id IS NOT NULL THEN
        SELECT prev_si.inquiry_quantity INTO prev_qty
        FROM scope_items prev_si
        WHERE prev_si.correspondence_id = invite.copied_from_scope_id
          AND prev_si.project_item_id = (item->>'projectItemId')::uuid;
        IF prev_qty IS NOT NULL THEN
          item := item || jsonb_build_object('inquiryQuantity', prev_qty);
        END IF;
      END IF;
      next_items := next_items || jsonb_build_array(item);
    END LOOP;

    IF (p->>'notifyImmediately')::boolean THEN
      PERFORM v2_cmd_issue_scope(jsonb_build_object(
        'projectId', pid,
        'invitationId', invite.id,
        'expectedLockVersion', invite.lock_version,
        'draftCorrespondenceId', c.id,
        'upsertItems', next_items,
        'removeItemIds', '[]'::jsonb,
        'carryClarificationIds', COALESCE(p->'carryClarificationIds', '[]'::jsonb),
        'summary', COALESCE(p->>'summary', '新一轮询价'),
        'detailNote', p->>'notes',
        'occurredAt', p->>'occurredAt',
        'actorId', p->>'actorId',
        'actorName', p->>'actorName',
        'channel', p->>'channel',
        'enforceNextRoundLetter', COALESCE((p->>'enforceNextRoundLetter')::boolean, false)
      ));
    ELSE
      UPDATE correspondence
      SET pending_scope_payload_json = jsonb_set(pending_scope_payload_json, '{upsertItems}', next_items)
      WHERE id = c.id;
    END IF;
  END LOOP;
  RETURN output;
END $$;

-- ============================================================
-- 8) Upgrade v2_cmd_notice:
--    - Fix missing invitation_id in clarification_refs on action='clarification'
--    - Enforce full v2_check_invitation_writable & v2_has_newer_issued_round
-- ============================================================
CREATE OR REPLACE FUNCTION v2_cmd_notice(p jsonb) RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER AS $$
DECLARE
  pid uuid := (p->>'projectId')::uuid;
  iid uuid := (p->>'invitationId')::uuid;
  op text := p->>'action';
  inv rfq_invitations%ROWTYPE;
  msg text := NULLIF(TRIM(p->>'note'), '');
  idem text := NULLIF(p->>'idempotencyKey', '');
  receipt record;
  cid uuid;
  result jsonb;
BEGIN
  SELECT * INTO inv FROM rfq_invitations WHERE project_id = pid AND id = iid FOR UPDATE;
  IF NOT FOUND OR idem IS NULL THEN RAISE EXCEPTION 'LOCK_CONFLICT: 请核对询价'; END IF;
  SELECT * INTO receipt FROM command_receipts WHERE project_id = pid AND command_type = 'notice' AND idempotency_key = idem;
  IF FOUND THEN
    IF receipt.payload_hash <> p->>'payloadHash' THEN RAISE EXCEPTION 'IDEMPOTENCY_CONFLICT'; END IF;
    RETURN receipt.response_json;
  END IF;
  IF inv.lock_version IS DISTINCT FROM (p->>'expectedLockVersion')::int THEN
    RAISE EXCEPTION 'LOCK_CONFLICT: 询价已变化';
  END IF;
  IF NOT v2_check_invitation_writable(pid, iid) THEN
    RAISE EXCEPTION 'LOCK_CONFLICT: 当前询价不可操作（已锁定、已结束、已淘汰或已换轮）';
  END IF;

  IF op = 'issueQuestion' THEN
    IF inv.status IN ('closed', 'declined') OR inv.current_scope_correspondence_id IS NULL OR v2_has_newer_issued_round(iid) THEN
      RAISE EXCEPTION 'LOCK_CONFLICT: 询价已过时，请回到当前轮次';
    END IF;
    UPDATE clarifications SET status = 'sent', lock_version = lock_version + 1
    WHERE project_id = pid AND invitation_id = iid AND id = (p->>'targetId')::uuid
      AND scope_kind = 'supplier' AND status = 'open' AND lock_version = (p->>'targetLock')::int
    RETURNING question INTO msg;
    IF NOT FOUND THEN RAISE EXCEPTION 'LOCK_CONFLICT: 问题已变化'; END IF;
    INSERT INTO correspondence(project_id, invitation_id, direction, event_type, delivery_status, occurred_at, actor_name, summary, detail_note)
    VALUES(pid, iid, 'outbound', 'clarification_out', 'notified', now(), p->>'actorName', '发出澄清函', msg)
    RETURNING id INTO cid;
    INSERT INTO clarification_refs(project_id, invitation_id, clarification_id, ref_role, correspondence_id)
    VALUES(pid, iid, (p->>'targetId')::uuid, 'outbound_correspondence', cid);
  ELSIF op = 'discard' THEN
    UPDATE correspondence SET delivery_status = 'cancelled'
    WHERE project_id = pid AND invitation_id = iid AND id = (p->>'targetId')::uuid AND delivery_status = 'pending_notify';
    IF NOT FOUND THEN RAISE EXCEPTION 'LOCK_CONFLICT: 草稿已变化'; END IF;
    UPDATE rfq_invitations
    SET status = CASE WHEN current_scope_correspondence_id IS NULL THEN 'declined' ELSE status END,
        lock_version = lock_version + 1
    WHERE id = iid;
    cid := (p->>'targetId')::uuid;
  ELSIF op IN ('stop', 'withdraw', 'clarification') AND msg IS NOT NULL THEN
    IF op = 'clarification' THEN
      UPDATE clarifications
      SET status = 'resolved', resolution_note = '已撤回，通知：' || msg,
          resolved_at = now(), resolved_by = p->>'actorId', lock_version = lock_version + 1
      WHERE project_id = pid AND invitation_id = iid AND id = (p->>'targetId')::uuid
        AND status = 'sent' AND lock_version = (p->>'targetLock')::int;
      IF NOT FOUND THEN RAISE EXCEPTION 'LOCK_CONFLICT: 澄清状态已变化'; END IF;
    ELSE
      IF inv.current_scope_correspondence_id IS NULL OR inv.status IN ('closed', 'declined') THEN
        RAISE EXCEPTION 'LOCK_CONFLICT: 没有有效发函';
      END IF;
      UPDATE rfq_invitations
      SET status = CASE WHEN op = 'stop' THEN 'closed' ELSE 'declined' END,
          lock_version = lock_version + 1
      WHERE id = iid;
    END IF;
    INSERT INTO correspondence(project_id, invitation_id, direction, event_type, delivery_status, occurred_at, actor_name, summary, detail_note)
    VALUES(pid, iid, 'outbound', 'follow_up', 'notified', COALESCE((p->>'occurredAt')::timestamptz, now()), p->>'actorName',
      CASE op WHEN 'stop' THEN '停询通知' WHEN 'withdraw' THEN '撤回本轮询价' ELSE '撤回澄清' END, msg)
    RETURNING id INTO cid;
    IF op = 'clarification' THEN
      INSERT INTO clarification_refs(project_id, invitation_id, clarification_id, ref_role, correspondence_id)
      VALUES(pid, iid, (p->>'targetId')::uuid, 'outbound_correspondence', cid);
    END IF;
  ELSE
    RAISE EXCEPTION 'LOCK_CONFLICT: 请登记实际通知内容';
  END IF;

  result := jsonb_build_object('ok', true, 'id', cid);
  INSERT INTO command_receipts(project_id, command_type, idempotency_key, payload_hash, response_json)
  VALUES(pid, 'notice', idem, p->>'payloadHash', result);
  RETURN result;
END $$;

-- ============================================================
-- 9) Upgrade v2_cmd_agreement_review:
--    - Decouple blocking from scope_kind on edit_task & task creation
--    - Use unified v2_has_newer_issued_round(iid)
-- ============================================================
CREATE OR REPLACE FUNCTION v2_cmd_agreement_review(p jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER AS $$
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
    -- Blocking is independent of scopeKind: only change if caller explicitly sends a boolean blocking flag!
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
    v_issue_type := CASE scope_kind WHEN 'design_institute' THEN 'design_verify' WHEN 'internal_decision' THEN 'owner_decision' ELSE 'technical' END;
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
-- 10) Upgrade v2_cmd_delete_unissued_task: enforce full writable check
-- ============================================================
CREATE OR REPLACE FUNCTION v2_cmd_delete_unissued_task(p jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER AS $$
DECLARE
  pid uuid := (p->>'projectId')::uuid;
  iid uuid := (p->>'invitationId')::uuid;
  cid uuid := (p#>>'{issues,0,id}')::uuid;
  idem text := NULLIF(TRIM(p->>'idempotencyKey'), '');
  inv rfq_invitations%ROWTYPE;
  prior command_receipts%ROWTYPE;
  c clarifications%ROWTYPE;
  result jsonb;
BEGIN
  SELECT * INTO inv FROM rfq_invitations WHERE project_id = pid AND id = iid FOR UPDATE;
  IF NOT FOUND OR idem IS NULL OR jsonb_array_length(p->'issues') IS DISTINCT FROM 1 THEN
    RAISE EXCEPTION 'LOCK_CONFLICT: 请重新选择要删除的待办';
  END IF;
  SELECT * INTO prior FROM command_receipts WHERE project_id = pid AND command_type = 'clarify' AND idempotency_key = idem;
  IF FOUND THEN
    IF prior.payload_hash IS DISTINCT FROM p->>'payloadHash' THEN RAISE EXCEPTION 'IDEMPOTENCY_CONFLICT'; END IF;
    RETURN prior.response_json;
  END IF;
  SELECT * INTO c FROM clarifications WHERE id = cid AND project_id = pid AND invitation_id = iid FOR UPDATE;
  IF NOT FOUND OR inv.lock_version IS DISTINCT FROM (p->>'expectedLockVersion')::int
    OR c.lock_version IS DISTINCT FROM (p#>>'{issues,0,lockVersion}')::int
    OR NOT v2_check_invitation_writable(pid, iid)
    OR c.status <> 'open' OR c.lock_version <> 1 OR c.review_context ?| ARRAY['issueKey', 'decisions', 'decision']
    OR c.supplier_reply_summary IS NOT NULL OR c.resolution_note IS NOT NULL
    OR EXISTS(SELECT FROM clarification_refs WHERE clarification_id = cid AND correspondence_id IS NOT NULL)
    OR EXISTS(SELECT FROM document_links WHERE clarification_id = cid)
  THEN RAISE EXCEPTION 'LOCK_CONFLICT: 只能删除未发出、未办理的手工待办，请刷新核对'; END IF;
  DELETE FROM clarification_refs WHERE project_id = pid AND clarification_id = cid;
  DELETE FROM clarifications WHERE project_id = pid AND id = cid;
  UPDATE rfq_invitations SET lock_version = lock_version + 1 WHERE id = iid;
  result := jsonb_build_object('id', cid);
  INSERT INTO command_receipts(project_id, command_type, idempotency_key, payload_hash, response_json)
  VALUES(pid, 'clarify', idem, p->>'payloadHash', result);
  RETURN result;
END $$;

-- ============================================================
-- 11) Upgrade v2_cmd_publish_receipt: match carried R1->R2 open tasks
--     (proposalId IS NULL) by issueKey without duplicating them
-- ============================================================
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
    WHERE COALESCE(NULLIF(TRIM(si.snapshot_item_code), ''), pi.item_code) = regexp_replace(COALESCE(o->>'code', o#>>'{supplement,code}'), '[[:space:]]', '', 'g')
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
        VALUES(pid, inv.id, qid, 'raised_on_version', vid);
      tasks := tasks || jsonb_build_object(item->>'issueKey', qid);
    END LOOP;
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

-- ============================================================
-- 12) Align v2_cmd_awards & v2_qry_follow with v2_has_newer_issued_round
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
        AND NOT EXISTS (SELECT 1 FROM scope_items si WHERE si.correspondence_id = v.based_on_scope_correspondence_id
         AND si.project_item_id = i.id AND si.item_requirement_revision_id <> i.current_revision_id);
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

CREATE OR REPLACE FUNCTION v2_qry_follow(uid text, pid uuid) RETURNS jsonb LANGUAGE sql STABLE SECURITY INVOKER AS $$
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'projectId', p.id, 'project', p.name, 'supplierId', i.supplier_id, 'supplier', COALESCE(NULLIF(s.short_name, ''), s.name),
    'invitationId', i.id, 'scopeId', i.current_scope_correspondence_id, 'eventKey', r.event_key, 'roundId', r.id, 'round', r.round_no,
    'recent', (SELECT jsonb_build_object('date', occurred_at, 'text', summary) FROM correspondence c WHERE c.invitation_id = i.id AND delivery_status NOT IN ('cancelled', 'pending_notify') ORDER BY occurred_at DESC NULLS LAST LIMIT 1),
    'title', r.title, 'status', i.status, 'lockVersion', i.lock_version, 'due', i.due_date,
    'locked', EXISTS(SELECT 1 FROM purchase_awards a WHERE a.project_id = p.id AND a.event_key = r.event_key AND a.supplier_id = i.supplier_id AND a.withdrawn_at IS NULL),
    'newer', v2_has_newer_issued_round(i.id),
    'quantities', COALESCE((SELECT jsonb_object_agg(si.project_item_id::text, si.inquiry_quantity) FROM scope_items si WHERE si.correspondence_id = i.current_scope_correspondence_id AND si.inquiry_quantity IS NOT NULL), '{}'),
    'quoteDraft', EXISTS(SELECT 1 FROM supplier_proposals sp WHERE sp.invitation_id = i.id AND sp.draft_payload_json->>'publishMode' = 'new_supplier_version'),
    'sent', COALESCE((SELECT jsonb_object_agg(si.project_item_id::text, si.item_requirement_revision_id) FROM scope_items si WHERE si.correspondence_id = i.current_scope_correspondence_id), '{}'),
    'ever', COALESCE((SELECT jsonb_agg(DISTINCT si.project_item_id) FROM scope_items si WHERE si.invitation_id = i.id), '[]'),
    'drafts', COALESCE((SELECT jsonb_agg(jsonb_build_object('id', c.id, 'note', c.detail_note, 'label', c.summary, 'payload', c.pending_scope_payload_json)) FROM correspondence c WHERE c.invitation_id = i.id AND c.delivery_status = 'pending_notify' AND c.pending_scope_payload_json IS NOT NULL), '[]'),
    'open', COALESCE((SELECT jsonb_agg(jsonb_build_object('id', cl.id, 'scope', cl.scope_kind, 'status', cl.status, 'question', cl.question, 'lock', cl.lock_version, 'due', cl.due_date)) FROM clarifications cl WHERE cl.invitation_id = i.id AND cl.status NOT IN ('resolved', 'accepted_deviation')), '[]'),
    'versions', COALESCE((SELECT jsonb_agg(jsonb_build_object('id', v.id, 'version', v.supplier_version_no, 'scopeId', v.based_on_scope_correspondence_id,
      'files', EXISTS(SELECT 1 FROM document_links dl WHERE dl.proposal_version_id = v.id AND dl.link_purposes_json ? 'quote') AND EXISTS(SELECT 1 FROM document_links dl WHERE dl.proposal_version_id = v.id AND dl.link_purposes_json ? 'tech_agreement'),
      'items', COALESCE((SELECT jsonb_agg(DISTINCT li.project_item_id) FROM quote_lines l JOIN quote_line_items li ON li.quote_line_id = l.id
        WHERE l.proposal_version_id = v.id AND l.response_type = 'offered' AND li.coverage_role IN ('supply_primary', 'supply_included')
        AND (l.pricing_role IN ('free_of_charge', 'included_in_line') OR (l.pricing_role IN ('single_item', 'bundle_total')
          AND (l.unit_price_decimal IS NOT NULL OR l.supplier_line_total_minor IS NOT NULL)))), '[]')))
      FROM supplier_proposals sp JOIN proposal_versions v ON v.id = sp.latest_version_id WHERE sp.invitation_id = i.id AND sp.status = 'active'), '[]')
  ) ORDER BY p.name, s.name, r.round_no DESC), '[]')
  FROM projects p
  JOIN project_members m ON m.project_id = p.id AND m.user_id = uid AND m.can_view_price
  JOIN rfq_invitations i ON i.project_id = p.id
  JOIN suppliers s ON s.id = i.supplier_id
  JOIN rfq_rounds r ON r.id = i.round_id
  WHERE (p.id = pid OR (pid IS NULL AND p.status = 'active'));
$$;

-- ============================================================
-- 13) Keep v2_cmd_issue_scope safe when upsertItems is omitted (draft confirmation)
-- ============================================================
CREATE OR REPLACE FUNCTION v2_cmd_issue_scope(p jsonb) RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER AS $$
BEGIN
  RETURN v2_cmd_confirm_scope_change(p);
END $$;
