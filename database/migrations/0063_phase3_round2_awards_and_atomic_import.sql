-- ============================================================
-- 0063: Phase 3 — Round-2 Carry Accuracy, Award Precision & Atomic Import
-- ============================================================
-- 1) v2_parse_inquiry_quantity_num: parse single positive quantity from
--    scope_items.inquiry_quantity (falling back cleanly to NULL when ambiguous)
-- 2) v2_cmd_open_next_round + v2_cmd_adjusted_round:
--    - include origins bundle items (agreement_reviews.sheet->'origins')
--    - strictly exclude inactive project_items (status <> 'active')
--    - support allowEmptyCarry=true for internal adjusted-round override
-- 3) v2_carry_round_tasks:
--    - stop listChangeRequote helper tasks from carrying into Round 2
-- 4) v2_cmd_verified_awards:
--    - required-child quantity check honors per-supplier scope_items.inquiry_quantity
--      before falling back to plant-wide rev.quantity_num
-- 5) v2_guard_award_response:
--    - unlock pre-award non-blocking clarifications (review_context->>'blocking' = 'false')
--      while preserving blocking for NULL / blocking=true clarifications
-- 6) v2_cmd_clarification_action:
--    - anchor ad-hoc newQuestions in op='send' to the active proposal version
--      (review_context.versionId + clarification_refs('raised_on_version'))
-- 7) v2_cmd_commit_import_items:
--    - single-transaction atomic whole-list / additive item import with
--      optimistic lock validation, topological parent resolution, and
--      idempotency receipts (no Drizzle db.transaction() needed)
--
-- Miaoda compliance:
-- - NO DO $$ blocks
-- - Forward-only CREATE OR REPLACE FUNCTION
-- ============================================================

-- 1) Pure helper: extract clear positive numeric quantity from inquiry_quantity text
CREATE OR REPLACE FUNCTION v2_parse_inquiry_quantity_num(p_raw text)
RETURNS numeric
LANGUAGE plpgsql
IMMUTABLE
SECURITY INVOKER
AS $$
DECLARE
  v_clean text;
  v_num text;
  v_val numeric;
BEGIN
  v_clean := NULLIF(BTRIM(COALESCE(p_raw, '')), '');
  IF v_clean IS NULL THEN
    RETURN NULL;
  END IF;
  -- Accept pure number or single leading number followed by non-numeric unit text
  -- (rejects compound strings like '2用1备', '1+1', '2-3台')
  IF v_clean ~ '^[0-9]+(?:\.[0-9]+)?(?:\s*[^0-9\s./+×*xX~～\-].*)?$'
     AND regexp_replace(v_clean, '^[0-9]+(?:\.[0-9]+)?', '') !~ '[0-9]' THEN
    v_num := substring(v_clean FROM '^([0-9]+(?:\.[0-9]+)?)');
    v_val := v_num::numeric;
    IF v_val > 0 THEN
      RETURN v_val;
    END IF;
  END IF;
  RETURN NULL;
END;
$$;

-- 2) v2_cmd_open_next_round: include origins bundle items & filter out inactive items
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
  v_enforce_next_letter boolean := COALESCE((p_payload->>'enforceNextRoundLetter')::boolean, false);
  v_allow_empty_carry boolean := COALESCE((p_payload->>'allowEmptyCarry')::boolean, false);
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

  IF v_enforce_next_letter AND v_notify THEN
    IF v_channel <> 'letter' THEN
      RAISE EXCEPTION 'INVALID_CHANNEL: 第 % 轮询价正式发出必须使用正式书面发函（channel=letter）', v_target_round_no;
    END IF;
    IF jsonb_typeof(COALESCE(p_payload->'documentLinks', '[]'::jsonb)) <> 'array'
       OR jsonb_array_length(COALESCE(p_payload->'documentLinks', '[]'::jsonb)) = 0 THEN
      RAISE EXCEPTION 'INVALID_ATTACHMENT: 第 % 轮询价正式发出前必须上传实发询价函附件', v_target_round_no;
    END IF;
  END IF;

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
        UNION
        SELECT si_orig.project_item_id
        FROM agreement_reviews ar
        JOIN proposal_versions pv ON pv.id = ar.version_id
        CROSS JOIN LATERAL jsonb_each(
          CASE WHEN jsonb_typeof(ar.sheet->'origins') = 'object' THEN ar.sheet->'origins' ELSE '{}'::jsonb END
        ) origin
        JOIN quote_lines l ON l.proposal_version_id = pv.id AND l.id::text = origin.key
        JOIN scope_items si_orig ON si_orig.correspondence_id = pv.based_on_scope_correspondence_id
          AND (
            origin.value->'groupItemIds' ? si_orig.project_item_id::text
            OR (NOT (origin.value ? 'groupItemIds') AND origin.value->'groupCodes' ? si_orig.snapshot_item_code)
          )
        WHERE ar.project_id = v_project_id
          AND pv.id = ANY(v_versions)
          AND l.response_type = 'offered'
          AND l.pricing_role = 'bundle_total'
          AND (l.supplier_line_total_minor IS NOT NULL OR l.unit_price_decimal IS NOT NULL)
      )
      SELECT pi.id AS project_item_id,
        COALESCE(si.item_requirement_revision_id, pi.current_revision_id) AS item_requirement_revision_id,
        si.source_package_id, si.source_package_name, si.inquiry_quantity, pi.current_revision_id
      FROM follow f
      JOIN project_items pi ON pi.id = f.project_item_id AND pi.project_id = v_project_id
        AND pi.status = 'active' AND pi.item_kind = 'demand'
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

    IF v_copied_count = 0 AND NOT (v_allow_empty_carry AND NOT v_notify) THEN
      RAISE EXCEPTION 'EMPTY_SCOPE: 来源询价没有可继承的有效活跃设备（可能已全部停用），请调整本轮范围后重试';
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

-- 3) v2_cmd_adjusted_round: strictly forbid inactive items in adjustedItems too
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
  output := v2_cmd_open_next_round(p || jsonb_build_object('notifyImmediately', false, 'allowEmptyCarry', true));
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
        WHERE i.project_id = pid AND i.id = (item->>'projectItemId')::uuid
          AND i.item_kind = 'demand' AND i.status = 'active'
          AND (
            req_rev IS NULL OR i.current_revision_id = req_rev
            OR (
              invite.copied_from_scope_id IS NOT NULL AND EXISTS(
                SELECT 1 FROM scope_items prev_si
                WHERE prev_si.correspondence_id = invite.copied_from_scope_id
                  AND prev_si.project_item_id = i.id
                  AND prev_si.item_requirement_revision_id = req_rev
              )
            )
          )
        FOR UPDATE
      ) THEN
        RAISE EXCEPTION 'LOCK_CONFLICT: 设备需求已变化或已停用，请重新核对';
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

-- 4) v2_carry_round_tasks: resolve R1 listChangeRequote reminders instead of carrying into R2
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
      AND v2_clarification_is_active_version(p_project_id, p_from_inv_id, id, review_context)
    ORDER BY _created_at ASC, id ASC
    FOR UPDATE
  LOOP
    v_old_ctx := COALESCE(v_old.review_context, '{}'::jsonb);
    IF v_old_ctx ? 'carriedToClarificationId' THEN
      CONTINUE;
    END IF;

    -- Old-round list-change requote reminders belong strictly to the superseded round
    IF v_old_ctx->>'listChangeRequote' = 'true' THEN
      UPDATE clarifications
      SET status = 'resolved',
          resolved_at = CURRENT_TIMESTAMP,
          resolved_by = NULLIF(p_actor_id, ''),
          resolution_note = format('已发起第 %s 轮询价，旧轮清单重报提醒自动完结', v_to_round_no),
          review_context = v_old_ctx || jsonb_build_object(
            'decision', 'superseded_by_next_round',
            'supersededByRoundNo', v_to_round_no
          ),
          lock_version = lock_version + 1
      WHERE id = v_old.id;
      CONTINUE;
    END IF;

    v_explicit := (p_carry_ids IS NOT NULL AND v_old.id = ANY(p_carry_ids));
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

    v_should_carry := v_explicit OR v_is_whole OR cardinality(v_old_items) = 0 OR cardinality(v_kept_items) > 0;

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
        v_new_ctx := (v_new_ctx - 'itemIds' - 'itemCodes') || jsonb_build_object('wholeOffer', true);
      END IF;

      v_new_ctx := v_new_ctx || jsonb_build_object(
        'carriedFromClarificationId', v_old.id::text,
        'carriedFromInvitationId', p_from_inv_id::text,
        'carriedFromRoundNo', COALESCE(v_from_round_no, 1)
      );

      v_new_status := CASE
        WHEN v_explicit AND v_old.scope_kind = 'supplier' THEN 'sent'
        WHEN v_old.status = 'replied_pending_verify' AND NOT v_explicit THEN 'replied_pending_verify'
        ELSE 'open'
      END;

      INSERT INTO clarifications (
        project_id, invitation_id, scope_kind, issue_type, question,
        outbound_summary, supplier_reply_summary, status, owner_user_id, owner_name,
        due_date, source_document_id, source_page_ref, review_context
      ) VALUES (
        p_project_id, p_to_inv_id, v_old.scope_kind, v_old.issue_type, v_old.question,
        CASE WHEN v_new_status = 'sent' THEN COALESCE(NULLIF(TRIM(p_letter_summary), ''), format('并入第 %s 轮询价函', v_to_round_no)) ELSE NULL END,
        v_old.supplier_reply_summary,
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
          resolution_note = format('已进入第 %s 轮询价，关联设备未纳入新一轮范围，旧轮归档', v_to_round_no),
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

-- 5) v2_cmd_verified_awards: required-child qty honors per-supplier scope_items.inquiry_quantity
CREATE OR REPLACE FUNCTION v2_cmd_verified_awards(command jsonb)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY INVOKER AS $$
DECLARE
  pid uuid := (command->>'projectId')::uuid;
  result jsonb;
  change jsonb;
  v proposal_versions%ROWTYPE;
  picked text[];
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
       WHERE NOT v2_item_awardable(v,(e->>'itemId')::uuid,(e->>'revisionId')::uuid)
         OR (l.pricing_role IN ('single_item', 'bundle_total')
         AND COALESCE(l.supplier_line_total_minor,
           CASE WHEN l.pricing_role = 'single_item' THEN round(l.unit_price_decimal * (e->>'qty')::numeric * power(10::numeric, v.minor_unit)) END, 0) <= 0)) THEN
      RAISE EXCEPTION 'LOCK_CONFLICT: 设备不属于本轮发函修订或未明确有效价格';
    END IF;
    SELECT array_agg(DISTINCT l.id::text) INTO picked FROM quote_lines l
     JOIN jsonb_array_elements(change->'entries') e ON l.id::text = e->>'lineId' OR
      (l.required_with_quote_line_id::text = e->>'lineId' AND l.fee_binding_mode = 'mandatory' AND l.pricing_role = 'separate_fee')
     WHERE l.proposal_version_id = v.id;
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
          AND v2_item_awardable(v,i.id,rev.id)
        WHERE li.project_item_id = c.id AND l.proposal_version_id = v.id AND l.response_type = 'offered'
          AND li.coverage_role IN ('supply_primary', 'supply_included') AND v2_review_level(l) IN ('normal', 'conforming')
          AND COALESCE(li.offered_qty_num, l.quantity_num) = COALESCE(v2_parse_inquiry_quantity_num(si.inquiry_quantity), rev.quantity_num)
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

-- 6) v2_guard_award_response: unlock pre-award non-blocking clarifications (blocking='false')
CREATE OR REPLACE FUNCTION v2_guard_award_response() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER AS $$
BEGIN
 IF NOT EXISTS(SELECT 1 FROM document_links WHERE proposal_version_id=NEW.version_id AND link_purposes_json ? 'tech_agreement') THEN
   RAISE EXCEPTION 'LOCK_CONFLICT: 请先补齐本版技术协议';
 END IF;
 IF EXISTS(SELECT 1 FROM supplier_proposals WHERE latest_version_id=NEW.version_id AND draft_payload_json->>'publishMode'='new_supplier_version') THEN
   RAISE EXCEPTION 'LOCK_CONFLICT: 有待核对的新报价草稿';
 END IF;
 IF EXISTS(SELECT 1 FROM clarifications c WHERE c.invitation_id=NEW.invitation_id
    AND c.review_context->>'listChangeRequote' IS DISTINCT FROM 'true'
    AND COALESCE(c.review_context->>'blocking', 'true') <> 'false'
    AND c.status NOT IN ('resolved','accepted_deviation') AND c.issue_type IN ('commercial','scope_gap','price_check')
    AND v2_clarification_is_active_version(NEW.project_id, NEW.invitation_id, c.id, c.review_context)
    AND (NULLIF(BTRIM(COALESCE(c.review_context->>'versionId', '')), '') IS NULL OR c.review_context->>'versionId' = NEW.version_id::text)
    AND (NOT EXISTS(SELECT 1 FROM clarification_refs f WHERE f.clarification_id=c.id AND f.project_item_id IS NOT NULL)
    OR EXISTS(SELECT 1 FROM clarification_refs f,jsonb_array_elements(NEW.entries) e WHERE f.clarification_id=c.id AND f.project_item_id::text=e->>'itemId'))) THEN
   RAISE EXCEPTION 'LOCK_CONFLICT: 请先处理相关价格、商务或范围澄清';
 END IF;
 RETURN NEW;
END $$;

-- 7) v2_cmd_clarification_action: anchor ad-hoc newQuestions to active proposal version
CREATE OR REPLACE FUNCTION v2_cmd_clarification_action(p jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER AS $$
DECLARE
 pid uuid := (p->>'projectId')::uuid;
 iid uuid := (p->>'invitationId')::uuid;
 rid uuid := (p->>'requestId')::uuid;
 cid uuid := gen_random_uuid();
 op text := p->>'action';
 mode text := nullif(trim(p->>'channel'), '');
 msg text := nullif(trim(p->>'summary'), '');
 reply_decision text := coalesce(nullif(trim(p->>'decision'), ''), 'pending');
 idem text := p->>'idempotencyKey';
 inv rfq_invitations%ROWTYPE;
 prev command_receipts%ROWTYPE;
 src correspondence%ROWTYPE;
 issue clarifications%ROWTYPE;
 ids uuid[] := '{}';
 followup_ids uuid[] := '{}';
 x jsonb;
 docid uuid;
 doc_count int;
 verify_docs jsonb := coalesce(p->'documentIds', '[]'::jsonb);
 decision_entry jsonb;
 updates jsonb := p->'scopeUpdates';
 scope_result jsonb;
 result jsonb;
 v_req_ver_id uuid;
 v_anchor_prop_id uuid;
 v_anchor_ver_id uuid;
BEGIN
 SELECT * INTO inv FROM rfq_invitations WHERE id = iid AND project_id = pid FOR UPDATE;
 IF NOT FOUND OR nullif(trim(idem), '') IS NULL THEN RAISE EXCEPTION 'NOT_FOUND: 找不到询价'; END IF;
 SELECT * INTO prev FROM command_receipts WHERE project_id = pid AND command_type = 'clarify' AND idempotency_key = idem;
 IF FOUND THEN
   IF prev.payload_hash IS DISTINCT FROM p->>'payloadHash' THEN RAISE EXCEPTION 'IDEMPOTENCY_CONFLICT'; END IF;
   IF prev.response_json ? 'scopeUpdates' AND NOT EXISTS (
     SELECT FROM correspondence WHERE id = (prev.response_json->>'id')::uuid AND invitation_id = iid)
     THEN RAISE EXCEPTION 'LOCK_CONFLICT: 该变更函已撤销'; END IF;
   RETURN prev.response_json;
 END IF;
 IF NOT v2_check_invitation_writable(pid, iid) OR inv.lock_version IS DISTINCT FROM (p->>'expectedLockVersion')::int THEN
   RAISE EXCEPTION 'LOCK_CONFLICT: 询价已变更或锁定，请刷新';
 END IF;
 IF op IS NULL OR op NOT IN ('send', 'reply', 'end', 'undo', 'supplement', 'verify') THEN RAISE EXCEPTION 'INVALID_ACTION: 操作类型错误'; END IF;
 IF updates IS NOT NULL AND (op <> 'send' OR jsonb_typeof(updates) <> 'array') THEN
   RAISE EXCEPTION 'INVALID_ACTION: 仅实发时可指定范围更新数组';
 END IF;
 IF op IN ('reply', 'undo', 'supplement') THEN
   SELECT * INTO src FROM correspondence WHERE id = rid AND project_id = pid AND invitation_id = iid FOR UPDATE;
   IF NOT FOUND OR src.delivery_status NOT IN ('notified', 'received') OR
      (op <> 'undo' AND (src.direction <> 'outbound' OR (src.event_type <> 'clarification_out' AND NOT (src.event_type = 'scope_change' AND EXISTS (
        SELECT FROM command_receipts cr WHERE cr.project_id = pid AND cr.command_type = 'clarify'
          AND cr.response_json->>'id' = src.id::text AND cr.response_json ? 'scopeUpdates'))))) THEN
      RAISE EXCEPTION 'LOCK_CONFLICT: 请重新选择原澄清';
   END IF;
   IF src.event_type = 'clarification_out'
      AND EXISTS (SELECT 1 FROM clarification_refs f WHERE f.correspondence_id = src.id AND f.ref_role = 'outbound_correspondence')
      AND NOT EXISTS (
        SELECT 1 FROM clarification_refs f JOIN clarifications q ON q.id = f.clarification_id
        WHERE f.correspondence_id = src.id AND f.ref_role = 'outbound_correspondence'
          AND v2_clarification_is_active_version(pid, iid, q.id, q.review_context)
      ) THEN
     RAISE EXCEPTION 'LOCK_CONFLICT: 该澄清关联的是历史版本，仅可只读回看，不能再登记答复、补件或撤销';
   END IF;
 END IF;
 IF op = 'undo' THEN
   IF src.event_type NOT IN ('clarification_in', 'clarification_out', 'scope_change')
     OR NOT EXISTS(SELECT 1 FROM command_receipts WHERE project_id = pid AND command_type = 'clarify'
       AND idempotency_key = src.idempotency_key AND response_json->>'id' = rid::text)
     OR EXISTS(SELECT 1 FROM correspondence WHERE (request_id = rid OR supplement_to = rid)
       AND (src.direction = 'inbound' OR event_type <> 'follow_up' OR direction = 'inbound'))
     OR EXISTS(SELECT 1 FROM proposal_versions WHERE primary_correspondence_id = rid OR request_id = rid OR based_on_scope_correspondence_id = rid)
     OR EXISTS(SELECT 1 FROM supplier_proposals WHERE invitation_id = iid AND draft_payload_json::text LIKE '%' || rid::text || '%')
     OR EXISTS(SELECT 1 FROM document_links dl JOIN document_links later ON later.document_id = dl.document_id
        WHERE dl.correspondence_id = rid AND later.id <> dl.id AND later.proposal_version_id IS NOT NULL)
     THEN RAISE EXCEPTION 'LOCK_CONFLICT: 这条记录已有后续引用或不支持撤销，请更正原记录'; END IF;

   IF src.event_type = 'scope_change' THEN
     IF inv.current_scope_correspondence_id IS DISTINCT FROM rid OR src.prev_scope_correspondence_id IS NULL
        OR EXISTS(SELECT FROM command_receipts cr WHERE cr.project_id = pid
          AND cr.command_type IN ('accept_list_change', 'revoke_list_change_accept')
          AND cr.response_json->>'scopeId' = rid::text)
        OR EXISTS(SELECT FROM correspondence WHERE prev_scope_correspondence_id = rid OR based_on_scope_id = rid
             OR (invitation_id = iid AND pending_scope_payload_json::text LIKE '%' || rid::text || '%'))
        OR NOT EXISTS(SELECT FROM command_receipts WHERE project_id = pid AND command_type = 'clarify'
          AND idempotency_key = src.idempotency_key AND response_json ? 'scopeUpdates')
       THEN RAISE EXCEPTION 'LOCK_CONFLICT: 已发范围有后续使用或已变化'; END IF;
     UPDATE rfq_invitations SET current_scope_correspondence_id = src.prev_scope_correspondence_id
       WHERE id = iid;
   END IF;
   IF src.direction = 'outbound' THEN
     SELECT coalesce(array_agg(id), '{}'::uuid[]) INTO followup_ids
       FROM correspondence
       WHERE project_id = pid AND invitation_id = iid AND (request_id = rid OR supplement_to = rid)
         AND event_type = 'follow_up' AND direction <> 'inbound';
     IF cardinality(followup_ids) > 0 AND EXISTS(
       SELECT 1 FROM document_links dl JOIN document_links later ON later.document_id = dl.document_id
       WHERE dl.correspondence_id = ANY(followup_ids) AND later.id <> dl.id AND later.proposal_version_id IS NOT NULL
     ) THEN
       RAISE EXCEPTION 'LOCK_CONFLICT: 补充附件已被报价版本引用，不支持撤销';
     END IF;
   END IF;

   FOR issue IN SELECT q.* FROM clarifications q JOIN clarification_refs f ON f.clarification_id = q.id
     WHERE f.correspondence_id = rid ORDER BY q.id FOR UPDATE OF q LOOP
     IF NOT v2_clarification_is_active_version(pid, iid, issue.id, issue.review_context) THEN
       RAISE EXCEPTION 'LOCK_CONFLICT: 历史版本关联的澄清记录仅可只读回看，不能撤销';
     END IF;
     IF (src.direction = 'inbound' AND EXISTS(SELECT FROM clarification_refs f
         WHERE f.clarification_id = issue.id AND f.ref_role = 'inbound_correspondence' AND f.correspondence_id <> rid))
       OR (src.direction = 'inbound' AND (issue.status <> 'replied_pending_verify' AND (issue.status <> 'resolved' OR issue.resolved_at IS DISTINCT FROM src.occurred_at)))
       OR (src.direction = 'outbound' AND issue.status <> 'sent')
       OR EXISTS(SELECT 1 FROM clarification_refs f WHERE f.clarification_id = issue.id AND f.id IS NOT NULL
           AND f.correspondence_id <> rid AND NOT (f.correspondence_id = ANY(followup_ids)) AND f._created_at > src._created_at)
     THEN RAISE EXCEPTION 'LOCK_CONFLICT: 原待办已有后续处理'; END IF;
     UPDATE clarifications SET status = CASE WHEN src.direction = 'inbound' THEN 'sent' ELSE 'open' END,
       resolved_at = NULL, resolved_by = NULL, resolution_note = NULL,
       outbound_summary = CASE WHEN src.direction = 'inbound' THEN outbound_summary ELSE NULL END,
       supplier_reply_summary = NULL, review_context = review_context - 'decision', lock_version = lock_version + 1 WHERE id = issue.id;
   END LOOP;

   IF cardinality(followup_ids) > 0 THEN
     DELETE FROM clarification_refs WHERE correspondence_id = ANY(followup_ids);
     DELETE FROM document_links WHERE correspondence_id = ANY(followup_ids);
     DELETE FROM correspondence WHERE id = ANY(followup_ids);
   END IF;
   DELETE FROM clarification_refs WHERE correspondence_id = rid;
   DELETE FROM document_links WHERE correspondence_id = rid;
   DELETE FROM correspondence WHERE id = rid;
   cid := rid;
 ELSE
   IF op = 'send' AND (inv.current_scope_correspondence_id IS NULL OR inv.status IN ('closed', 'declined')
      OR EXISTS(SELECT 1 FROM rfq_invitations WHERE predecessor_invitation_id = iid
         AND current_scope_correspondence_id IS NOT NULL AND status NOT IN ('draft', 'declined'))) THEN
     RAISE EXCEPTION 'LOCK_CONFLICT: 请在已发询价的当前轮次提出澄清';
   END IF;
   FOR x IN SELECT value FROM jsonb_array_elements(p->'issues') ORDER BY value->>'id' LOOP
     SELECT * INTO issue FROM clarifications WHERE id = (x->>'id')::uuid AND project_id = pid
       AND invitation_id = iid AND (scope_kind = 'supplier' OR op IN ('end', 'verify')) AND lock_version = (x->>'lockVersion')::int FOR UPDATE;
     IF NOT FOUND OR issue.id = ANY(ids) OR (op <> 'supplement' AND issue.status IN ('resolved', 'accepted_deviation'))
       OR (op = 'send' AND issue.status <> 'open')
       OR (op = 'reply' AND issue.status NOT IN ('sent', 'replied_pending_verify'))
       OR (op IN ('reply', 'supplement') AND NOT EXISTS(
         SELECT 1 FROM clarification_refs WHERE clarification_id = issue.id AND ref_role = 'outbound_correspondence' AND correspondence_id = rid))
       THEN RAISE EXCEPTION 'LOCK_CONFLICT: 待办已变化或不属于本次澄清'; END IF;
     IF NOT v2_clarification_is_active_version(pid, iid, issue.id, issue.review_context) THEN
       RAISE EXCEPTION 'LOCK_CONFLICT: 历史版本的待办仅可只读回看，不能再发起澄清、登记答复或修改';
     END IF;
     ids := array_append(ids, issue.id);
   END LOOP;
   IF op = 'verify' THEN
     IF cardinality(ids) = 0 OR msg IS NULL OR coalesce(p->>'decision', '') NOT IN ('satisfied', 'accepted', 'mistake', 'revise')
       THEN RAISE EXCEPTION 'INVALID_REASON: 请写明依据及处理结果'; END IF;
     IF mode IS NOT NULL AND mode NOT IN ('phone', 'wechat', 'letter') THEN
       RAISE EXCEPTION 'INVALID_CHANNEL: 核实渠道无效';
     END IF;
     FOR docid IN SELECT DISTINCT value::uuid FROM jsonb_array_elements_text(verify_docs) LOOP
       IF NOT EXISTS(SELECT 1 FROM documents WHERE id = docid AND project_id = pid AND doc_scope = 'project'
          AND (supplier_id IS NULL OR supplier_id = inv.supplier_id)
          AND coalesce(nullif(trim(storage_path), ''), nullif(trim(file_url), '')) IS NOT NULL)
          THEN RAISE EXCEPTION 'INVALID_ATTACHMENT: 请核对核实凭证所属厂家与项目'; END IF;
       INSERT INTO document_links(project_id, document_id, clarification_id, link_purposes_json)
       SELECT pid, docid, k, '["clarification_verify"]'::jsonb FROM unnest(ids) k;
     END LOOP;
     cid := ids[1];
     decision_entry := jsonb_build_object(
       'by', p->>'actorId', 'byName', p->>'actorName', 'at', current_timestamp,
       'note', msg, 'decision', p->>'decision'
     );
     IF mode IS NOT NULL THEN
       decision_entry := decision_entry || jsonb_build_object('channel', mode);
     END IF;
     IF jsonb_array_length(verify_docs) > 0 THEN
       decision_entry := decision_entry || jsonb_build_object('documentIds', verify_docs);
     END IF;
     UPDATE clarifications SET status = CASE p->>'decision' WHEN 'revise' THEN 'open' WHEN 'accepted' THEN 'accepted_deviation' ELSE 'resolved' END,
       resolved_at = CASE WHEN p->>'decision' <> 'revise' THEN current_timestamp END,
       resolved_by = CASE WHEN p->>'decision' <> 'revise' THEN p->>'actorId' END,
       review_context = coalesce(review_context, '{}') || jsonb_build_object('decision', p->>'decision',
         'decisions', coalesce(review_context->'decisions', '[]') || jsonb_build_array(decision_entry)),
       resolution_note = msg, lock_version = lock_version + 1 WHERE id = ANY(ids);
   ELSIF op = 'end' THEN
     IF cardinality(ids) <> 1 OR msg IS NULL THEN RAISE EXCEPTION 'INVALID_REASON: 请写明结束理由'; END IF;
     cid := ids[1];
     UPDATE clarifications SET status = 'resolved', resolution_note = '手动结束 · ' || msg,
       resolved_by = p->>'actorId', resolved_at = current_timestamp, lock_version = lock_version + 1 WHERE id = cid;
   ELSE
     doc_count := coalesce(jsonb_array_length(p->'documentIds'), 0);
     IF mode IS NULL OR mode NOT IN ('phone', 'wechat', 'letter')
        OR (mode = 'letter' AND doc_count = 0)
        OR (mode = 'phone' AND msg IS NULL)
        OR (mode = 'wechat' AND msg IS NULL AND doc_count = 0)
       THEN RAISE EXCEPTION 'INVALID_CHANNEL: 电话沟通必须填写要点（附件选填），微信请填写要点或上传附件，正式发函必须上传实际文件'; END IF;
     IF op = 'reply' AND reply_decision NOT IN ('pending', 'satisfied')
       THEN RAISE EXCEPTION 'INVALID_ACTION: 澄清回复结论无效'; END IF;
     IF op = 'reply' AND cardinality(ids) = 0 AND EXISTS(SELECT 1 FROM clarification_refs WHERE correspondence_id = rid AND ref_role = 'outbound_correspondence')
       THEN RAISE EXCEPTION 'LOCK_CONFLICT: 请选择本次办结的待办'; END IF;

     IF updates IS NOT NULL AND jsonb_array_length(updates) > 0 THEN
       IF EXISTS(SELECT FROM correspondence WHERE invitation_id = iid AND idempotency_key = idem)
         OR EXISTS(SELECT FROM command_receipts WHERE project_id = pid AND command_type = 'confirm_scope_change' AND idempotency_key = idem)
         THEN RAISE EXCEPTION 'IDEMPOTENCY_CONFLICT'; END IF;
       PERFORM pi.id FROM project_items pi JOIN jsonb_array_elements(updates) u
         ON pi.id = (u->>'projectItemId')::uuid WHERE pi.project_id = pid ORDER BY pi.id FOR SHARE OF pi NOWAIT;
       IF (SELECT count(DISTINCT pi.id)
           FROM jsonb_array_elements(updates) u
           JOIN scope_items si ON si.correspondence_id = inv.current_scope_correspondence_id
             AND si.project_item_id = (u->>'projectItemId')::uuid AND si.invitation_id = iid
           JOIN project_items pi ON pi.id = si.project_item_id AND pi.project_id = pid
             AND pi.status = 'active' AND pi.current_revision_id = (u->>'itemRequirementRevisionId')::uuid
           WHERE (u - ARRAY['projectItemId', 'itemRequirementRevisionId', 'inquiryQuantity']) = '{}'
             AND (NOT (u ? 'inquiryQuantity') OR (jsonb_typeof(u->'inquiryQuantity') = 'string'
             AND nullif(btrim(u->>'inquiryQuantity'), '') IS NOT NULL))) <> jsonb_array_length(updates)
         THEN RAISE EXCEPTION 'LOCK_CONFLICT: 请核对本厂已询设备、修订及询价数量'; END IF;
       scope_result := v2_cmd_confirm_scope_change(jsonb_build_object(
         'projectId', pid, 'invitationId', iid, 'expectedLockVersion', inv.lock_version,
         'expectedPrevScopeId', inv.current_scope_correspondence_id, 'mergedClarification', true, 'upsertItems', updates,
         'summary', coalesce(msg, '我方发出澄清及范围变更'), 'channel', mode, 'actorName', p->>'actorName',
         'idempotencyKey', idem, 'payloadHash', p->>'payloadHash'));
       cid := (scope_result->>'correspondenceId')::uuid;
       IF (scope_result->>'replayed')::boolean THEN RAISE EXCEPTION 'IDEMPOTENCY_CONFLICT'; END IF;
     ELSE
       INSERT INTO correspondence(id, project_id, invitation_id, direction, event_type, delivery_status, occurred_at,
         channel, actor_name, summary, request_id, idempotency_key, payload_hash)
       VALUES(cid, pid, iid, CASE op WHEN 'send' THEN 'outbound' WHEN 'reply' THEN 'inbound' ELSE 'internal_note' END,
         CASE op WHEN 'send' THEN 'clarification_out' WHEN 'reply' THEN 'clarification_in' ELSE 'follow_up' END,
         CASE WHEN op = 'reply' THEN 'received' ELSE 'notified' END, current_timestamp, mode, p->>'actorName',
         coalesce(msg, CASE op WHEN 'send' THEN '我方提出澄清' WHEN 'reply' THEN '厂家答复' ELSE '补充沟通凭证' END),
         CASE WHEN op <> 'send' THEN rid END, idem, p->>'payloadHash');
     END IF;
     FOR docid IN SELECT DISTINCT value::uuid FROM jsonb_array_elements_text(coalesce(p->'documentIds', '[]'::jsonb)) LOOP
       IF NOT EXISTS(SELECT 1 FROM documents WHERE id = docid AND project_id = pid AND doc_scope = 'project'
          AND (supplier_id IS NULL OR supplier_id = inv.supplier_id)
          AND coalesce(nullif(trim(storage_path), ''), nullif(trim(file_url), '')) IS NOT NULL)
          THEN RAISE EXCEPTION 'INVALID_ATTACHMENT: 请核对文件类型、所属厂家与项目'; END IF;
       INSERT INTO document_links(project_id, document_id, correspondence_id, link_purposes_json)
          VALUES(pid, docid, cid, '["clarification_letter"]'::jsonb);
     END LOOP;
     IF op = 'send' THEN
       IF jsonb_array_length(coalesce(p->'newQuestions', '[]'::jsonb)) > 0 THEN
         v_req_ver_id := NULLIF(BTRIM(COALESCE(p->>'versionId', '')), '')::uuid;
         v_anchor_prop_id := NULL;
         v_anchor_ver_id := NULL;
         IF v_req_ver_id IS NOT NULL THEN
           SELECT sp.id, pv.id INTO v_anchor_prop_id, v_anchor_ver_id
           FROM proposal_versions pv
           JOIN supplier_proposals sp ON sp.id = pv.proposal_id AND sp.project_id = pv.project_id
           WHERE pv.id = v_req_ver_id AND pv.project_id = pid AND pv.invitation_id = iid
             AND sp.status = 'active' AND sp.latest_version_id = pv.id;
           IF NOT FOUND THEN
             RAISE EXCEPTION 'LOCK_CONFLICT: 指定关联的报价版本不是当前有效版本，请刷新后重试';
           END IF;
         ELSE
           SELECT CASE WHEN count(*) = 1 THEN (array_agg(id))[1] ELSE NULL END,
                  CASE WHEN count(*) = 1 THEN (array_agg(latest_version_id))[1] ELSE NULL END
           INTO v_anchor_prop_id, v_anchor_ver_id
           FROM supplier_proposals
           WHERE project_id = pid AND invitation_id = iid
             AND status = 'active' AND latest_version_id IS NOT NULL;
         END IF;
       END IF;
       FOR x IN SELECT value FROM jsonb_array_elements(coalesce(p->'newQuestions', '[]'::jsonb)) LOOP
         IF nullif(trim(x#>>'{}'), '') IS NULL THEN RAISE EXCEPTION 'INVALID_QUESTION: 问题不能为空'; END IF;
         INSERT INTO clarifications(project_id, invitation_id, issue_type, question, status, owner_user_id, owner_name, review_context)
           VALUES(
             pid, iid, 'technical', x#>>'{}', 'open', p->>'actorId', p->>'actorName',
             CASE WHEN v_anchor_ver_id IS NOT NULL
               THEN jsonb_build_object('proposalId', v_anchor_prop_id, 'versionId', v_anchor_ver_id)
               ELSE NULL
             END
           ) RETURNING * INTO issue;
         IF v_anchor_ver_id IS NOT NULL THEN
           INSERT INTO clarification_refs(project_id, invitation_id, clarification_id, ref_role, proposal_version_id)
           VALUES(pid, iid, issue.id, 'raised_on_version', v_anchor_ver_id)
           ON CONFLICT DO NOTHING;
         END IF;
         ids := array_append(ids, issue.id);
       END LOOP;
       UPDATE clarifications SET status = 'sent', outbound_summary = msg, lock_version = lock_version + 1 WHERE id = ANY(ids);
     ELSIF op = 'reply' AND reply_decision = 'pending' THEN
       UPDATE clarifications SET status = 'replied_pending_verify', supplier_reply_summary = msg,
         resolution_note = NULL, resolved_at = NULL, resolved_by = NULL, lock_version = lock_version + 1 WHERE id = ANY(ids);
     ELSIF op = 'reply' AND reply_decision = 'satisfied' THEN
       UPDATE clarifications SET status = 'resolved', supplier_reply_summary = msg,
         review_context = CASE WHEN review_context ? 'issueKey' THEN review_context || jsonb_build_object('decision', 'satisfied') ELSE review_context END,
         resolution_note = coalesce(msg, '按本次回件办结'), resolved_at = current_timestamp, resolved_by = p->>'actorId',
         lock_version = lock_version + 1 WHERE id = ANY(ids);
     END IF;
     IF op IN ('send', 'reply') THEN
       INSERT INTO clarification_refs(project_id, invitation_id, clarification_id, ref_role, correspondence_id)
       SELECT pid, iid, k, CASE WHEN op = 'send' THEN 'outbound_correspondence' ELSE 'inbound_correspondence' END, cid FROM unnest(ids) k;
     END IF;
   END IF;
 END IF;
 result := jsonb_build_object('id', cid);
 IF scope_result IS NULL THEN
   UPDATE rfq_invitations SET lock_version = lock_version + 1 WHERE id = iid;
 ELSE
   result := result || jsonb_build_object('scopeUpdates', updates);
 END IF;
 INSERT INTO command_receipts(project_id, command_type, idempotency_key, payload_hash, response_json)
 VALUES(pid, 'clarify', idem, p->>'payloadHash', result);
 RETURN result;
END $$;

-- 8) v2_cmd_commit_import_items: single-transaction atomic batch item import
CREATE OR REPLACE FUNCTION v2_cmd_commit_import_items(p_payload jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
AS $$
DECLARE
  v_project_id uuid := (p_payload->>'projectId')::uuid;
  v_actor_id text := NULLIF(BTRIM(COALESCE(p_payload->>'actorId', '')), '');
  v_actor_name text := NULLIF(BTRIM(COALESCE(p_payload->>'actorName', '')), '');
  v_file_name text := NULLIF(BTRIM(COALESCE(p_payload->>'fileName', '')), '');
  v_idem_key text := NULLIF(BTRIM(COALESCE(p_payload->>'idempotencyKey', '')), '');
  v_payload_hash text := COALESCE(NULLIF(p_payload->>'payloadHash', ''), '');
  v_duplicate_skipped int := COALESCE((p_payload->>'duplicateSkipped')::int, 0);
  v_receipt record;
  v_proj record;
  v_initial_item_count int := 0;
  v_prev_list_ver_no int := 1;
  v_final_list_ver_no int := 1;
  v_code_to_id jsonb := '{}'::jsonb;
  v_op jsonb;
  v_op_type text;
  v_parent_code text;
  v_parent_id uuid;
  v_saved jsonb;
  v_item_id uuid;
  v_item_code text;
  v_expected_lock int;
  v_updated_count int;
  v_created_count int := 0;
  v_modified_count int := 0;
  v_deactivated_count int := 0;
  v_unchanged_count int := 0;
  v_added_codes text[] := ARRAY[]::text[];
  v_modified_codes text[] := ARRAY[]::text[];
  v_deactivated_codes text[] := ARRAY[]::text[];
  v_touched_ids text[] := ARRAY[]::text[];
  v_active_main int := 0;
  v_active_sub int := 0;
  v_active_group int := 0;
  v_resp jsonb;
BEGIN
  SELECT id, active_list_version_no INTO v_proj
  FROM projects
  WHERE id = v_project_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_FOUND: 找不到目标采购项目';
  END IF;

  IF v_idem_key IS NOT NULL THEN
    SELECT payload_hash, response_json INTO v_receipt
    FROM command_receipts
    WHERE project_id = v_project_id
      AND command_type = 'commit_import_items'
      AND idempotency_key = v_idem_key;
    IF FOUND THEN
      IF v_payload_hash <> '' AND v_receipt.payload_hash <> '' AND v_receipt.payload_hash <> v_payload_hash THEN
        RAISE EXCEPTION 'IDEMPOTENCY_CONFLICT: 相同导入幂等键对应了不同提交内容';
      END IF;
      RETURN v_receipt.response_json || jsonb_build_object('replayed', true);
    END IF;
  END IF;

  -- Lock all existing project items in deterministic order to guarantee atomic conflict-free import
  PERFORM 1 FROM project_items WHERE project_id = v_project_id ORDER BY id FOR UPDATE;

  SELECT count(*)::int,
         COALESCE(jsonb_object_agg(item_code, id::text), '{}'::jsonb)
  INTO v_initial_item_count, v_code_to_id
  FROM project_items
  WHERE project_id = v_project_id;

  v_prev_list_ver_no := COALESCE(v_proj.active_list_version_no, 1);

  IF jsonb_typeof(COALESCE(p_payload->'operations', '[]'::jsonb)) <> 'array' THEN
    RAISE EXCEPTION 'INVALID_ITEM: 导入操作列表格式错误';
  END IF;

  FOR v_op IN SELECT value FROM jsonb_array_elements(COALESCE(p_payload->'operations', '[]'::jsonb)) LOOP
    v_op_type := COALESCE(v_op->>'op', '');
    v_item_code := NULLIF(BTRIM(COALESCE(v_op->>'itemCode', '')), '');
    v_parent_code := NULLIF(BTRIM(COALESCE(v_op->>'parentCode', '')), '');
    v_parent_id := NULL;

    IF v_op_type IN ('create', 'modify', 'meta_update') AND v_parent_code IS NOT NULL THEN
      IF NOT (v_code_to_id ? v_parent_code) THEN
        RAISE EXCEPTION 'INVALID_ITEM: 设备「%」引用的父级位号「%」不存在，已中止整批导入', COALESCE(v_item_code, ''), v_parent_code;
      END IF;
      v_parent_id := (v_code_to_id->>v_parent_code)::uuid;
    END IF;

    IF v_op_type = 'create' THEN
      v_saved := v2_cmd_save_item_revision(
        (v_op->'savePayload') || jsonb_build_object(
          'projectId', v_project_id,
          'parentId', v_parent_id
        )
      );
      v_item_id := (v_saved->>'itemId')::uuid;
      v_code_to_id := v_code_to_id || jsonb_build_object(v_item_code, v_item_id::text);
      v_touched_ids := array_append(v_touched_ids, v_item_id::text);
      v_added_codes := array_append(v_added_codes, v_item_code);
      v_created_count := v_created_count + 1;

    ELSIF v_op_type = 'modify' THEN
      v_saved := v2_cmd_save_item_revision(
        (v_op->'savePayload') || jsonb_build_object(
          'projectId', v_project_id,
          'parentId', v_parent_id
        )
      );
      v_item_id := (v_saved->>'itemId')::uuid;
      v_touched_ids := array_append(v_touched_ids, v_item_id::text);
      v_modified_codes := array_append(v_modified_codes, v_item_code);
      v_modified_count := v_modified_count + 1;

    ELSIF v_op_type = 'meta_update' THEN
      v_item_id := (v_op->>'itemId')::uuid;
      v_expected_lock := NULLIF(v_op->>'expectedLockVersion', '')::int;
      UPDATE project_items
      SET parent_id = v_parent_id,
          item_kind = COALESCE(NULLIF(v_op->>'itemKind', ''), item_kind),
          item_role = COALESCE(NULLIF(v_op->>'itemRole', ''), item_role),
          assembly_group = NULLIF(BTRIM(COALESCE(v_op->>'assemblyGroup', '')), ''),
          category_path = NULLIF(v_op->>'categoryPath', ''),
          tags_json = COALESCE(v_op->'tags', tags_json),
          sort_order = COALESCE((v_op->>'sortOrder')::int, sort_order),
          lock_version = lock_version + 1
      WHERE id = v_item_id
        AND project_id = v_project_id
        AND (v_expected_lock IS NULL OR lock_version = v_expected_lock);
      GET DIAGNOSTICS v_updated_count = ROW_COUNT;
      IF v_updated_count <> 1 THEN
        RAISE EXCEPTION 'LOCK_CONFLICT: 设备「%」已被他人修改，整批导入已回滚，请刷新后重试', COALESCE(v_item_code, v_item_id::text);
      END IF;
      v_unchanged_count := v_unchanged_count + 1;

    ELSIF v_op_type = 'unchanged' THEN
      v_unchanged_count := v_unchanged_count + 1;

    ELSIF v_op_type = 'deactivate' THEN
      v_item_id := (v_op->>'itemId')::uuid;
      v_expected_lock := NULLIF(v_op->>'expectedLockVersion', '')::int;
      UPDATE project_items
      SET status = 'inactive',
          lock_version = lock_version + 1
      WHERE id = v_item_id
        AND project_id = v_project_id
        AND status = 'active'
        AND (v_expected_lock IS NULL OR lock_version = v_expected_lock);
      GET DIAGNOSTICS v_updated_count = ROW_COUNT;
      IF v_updated_count <> 1 THEN
        RAISE EXCEPTION 'LOCK_CONFLICT: 待停用设备「%」状态已变化，整批导入已回滚，请刷新后重试', COALESCE(v_item_code, v_item_id::text);
      END IF;
      v_deactivated_codes := array_append(v_deactivated_codes, COALESCE(v_item_code, v_item_id::text));
      v_deactivated_count := v_deactivated_count + 1;

    ELSE
      RAISE EXCEPTION 'INVALID_ACTION: 未知导入操作类型 %', v_op_type;
    END IF;
  END LOOP;

  v_final_list_ver_no := COALESCE(v_prev_list_ver_no, 1);
  IF v_created_count + v_modified_count + v_deactivated_count > 0 THEN
    v_final_list_ver_no := CASE WHEN v_initial_item_count = 0 THEN 1 ELSE GREATEST(v_prev_list_ver_no, 1) + 1 END;

    SELECT
      count(*) FILTER (WHERE status = 'active' AND item_kind <> 'group' AND COALESCE(item_role, CASE WHEN parent_id IS NOT NULL THEN 'accessory' ELSE 'main' END) = 'main')::int,
      count(*) FILTER (WHERE status = 'active' AND item_kind <> 'group' AND COALESCE(item_role, CASE WHEN parent_id IS NOT NULL THEN 'accessory' ELSE 'main' END) <> 'main')::int,
      count(*) FILTER (WHERE status = 'active' AND item_kind = 'group')::int
    INTO v_active_main, v_active_sub, v_active_group
    FROM project_items
    WHERE project_id = v_project_id;

    INSERT INTO project_list_versions (
      project_id, version_no, title, source_file_name, summary_json, created_by, created_by_name
    ) VALUES (
      v_project_id,
      v_final_list_ver_no,
      format('清单 V%s', v_final_list_ver_no),
      v_file_name,
      jsonb_build_object(
        'addedCount', v_created_count,
        'modifiedCount', v_modified_count,
        'deactivatedCount', v_deactivated_count,
        'unchangedCount', v_unchanged_count,
        'addedCodes', to_jsonb(v_added_codes),
        'modifiedCodes', to_jsonb(v_modified_codes),
        'deactivatedCodes', to_jsonb(v_deactivated_codes),
        'activeMainCount', v_active_main,
        'activeSubCount', v_active_sub,
        'activeGroupCount', v_active_group
      ),
      v_actor_id,
      v_actor_name
    ) ON CONFLICT DO NOTHING;

    UPDATE projects
    SET active_list_version_no = v_final_list_ver_no
    WHERE id = v_project_id;
  END IF;

  v_resp := jsonb_build_object(
    'ok', true,
    'replayed', false,
    'createdCount', v_created_count,
    'modifiedCount', v_modified_count,
    'deactivatedCount', v_deactivated_count,
    'unchangedCount', v_unchanged_count,
    'skippedCount', v_unchanged_count + v_duplicate_skipped,
    'listVersionNo', v_final_list_ver_no,
    'itemIds', to_jsonb(v_touched_ids)
  );

  IF v_idem_key IS NOT NULL THEN
    INSERT INTO command_receipts (project_id, command_type, idempotency_key, payload_hash, response_json)
    VALUES (v_project_id, 'commit_import_items', v_idem_key, v_payload_hash, v_resp);
  END IF;

  RETURN v_resp;
END;
$$;
