-- Carry actual quoted equipment forward without rewriting original invitations.
CREATE OR REPLACE FUNCTION v2_cmd_open_next_round(p_payload jsonb)
RETURNS jsonb
LANGUAGE plpgsql
AS $$
DECLARE
  v_project_id uuid := (p_payload->>'projectId')::uuid;
  v_source_round_id uuid := (p_payload->>'sourceRoundId')::uuid;
  v_target_title varchar(200) := NULLIF(p_payload->>'title', '');
  v_notify boolean := COALESCE((p_payload->>'notifyImmediately')::boolean, false);
  v_due_date varchar(32) := NULLIF(p_payload->>'dueDate', '');
  v_channel varchar(32) := COALESCE(NULLIF(p_payload->>'channel', ''), 'wechat');
  v_actor_name varchar(120) := NULLIF(p_payload->>'actorName', '');
  v_summary text := NULLIF(p_payload->>'summary', '');
  v_notes text := NULLIF(p_payload->>'notes', '');
  v_idem_key varchar(128) := NULLIF(p_payload->>'idempotencyKey', '');
  v_payload_hash varchar(64) := COALESCE(NULLIF(p_payload->>'payloadHash', ''), '');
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
  v_ps record;
  v_es record;
  v_new_inv_id uuid;
  v_new_corr_id uuid;
  v_si record;
  v_chosen_rev_id uuid;
  v_draft_items jsonb;
  v_copied_count int;
  v_doc jsonb;
  v_created_inv_ids uuid[] := ARRAY[]::uuid[];
  v_resp jsonb;
BEGIN
  -- Lock source round first to serialize concurrent next-round creation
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

  v_target_round_no := v_src_round.round_no + 1;

  -- Reuse existing (project_id, event_key, source_round_no + 1) so A advancing first & B advancing later share R2!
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

  -- Process each requested source invitation in deterministic UUID order (prevents deadlocks!)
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

    -- Validate supplier is active at project level AND not eliminated in this event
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

    -- Existing callers can omit the version guard. A supplied empty array is
    -- a real precondition: do not advance using an unsolicited, just-arrived quote.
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

    -- Create next-round invitation with strict predecessor lineage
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

    v_new_corr_id := gen_random_uuid();
    v_draft_items := '[]'::jsonb;
    v_copied_count := 0;

    IF v_notify THEN
      INSERT INTO correspondence (
        id, project_id, invitation_id, direction, event_type, delivery_status,
        occurred_at, channel, actor_name, summary, detail_note
      ) VALUES (
        v_new_corr_id, v_project_id, v_new_inv_id, 'outbound', 'initial_rfq', 'notified',
        CURRENT_TIMESTAMP, v_channel, COALESCE(v_actor_name, v_src_inv.owner_name),
        COALESCE(v_summary, format('发起第 %s 轮询价', v_target_round_no)),
        v_notes
      );
    END IF;

    -- Strictly preserve source notified revision_id UNLESS explicitly upgraded by user!
    FOR v_si IN
      -- Only the latest offered lines. Keep the sent revision for existing
      -- equipment. Additional lines must already belong to this project.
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
        si.source_package_id, si.source_package_name, pi.current_revision_id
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
          item_requirement_revision_id, source_package_id, source_package_name, change_kind
        ) VALUES (
          v_project_id, v_new_inv_id, v_new_corr_id, v_si.project_item_id,
          v_chosen_rev_id, v_si.source_package_id, v_si.source_package_name,
          CASE WHEN v_chosen_rev_id <> v_si.item_requirement_revision_id THEN 'amended' ELSE 'initial' END
        );
      ELSE
        v_draft_items := v_draft_items || jsonb_build_array(
          jsonb_build_object(
            'projectItemId', v_si.project_item_id,
            'itemRequirementRevisionId', v_chosen_rev_id,
            'sourcePackageId', v_si.source_package_id,
            'sourcePackageName', v_si.source_package_name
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
    ELSE
      INSERT INTO correspondence (
        id, project_id, invitation_id, direction, event_type, delivery_status,
        pending_scope_payload_json, channel, actor_name, summary, detail_note
      ) VALUES (
        v_new_corr_id, v_project_id, v_new_inv_id, 'outbound', 'initial_rfq', 'pending_notify',
        jsonb_build_object(
          'expectedPrevScopeId', NULL,
          'upsertItems', v_draft_items,
          'removeItemIds', '[]'::jsonb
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

-- A draft successor must not invalidate a current response.
CREATE OR REPLACE FUNCTION v2_qry_evaluation_bundle(
  p_project_id uuid,
  p_user_id text,
  p_version_ids uuid[] DEFAULT NULL,
  p_scope_mode text DEFAULT 'selected_union',
  p_package_id uuid DEFAULT NULL,
  p_package_plan_id uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
AS $$
DECLARE
  v_access jsonb;
  v_can_view_price boolean;
  v_target_ver_ids uuid[] := ARRAY[]::uuid[];
  v_prop_bundle jsonb;
  v_corr_ids uuid[] := ARRAY[]::uuid[];
  v_inv_ids uuid[] := ARRAY[]::uuid[];
BEGIN
  v_access := v2_resolve_project_access(p_project_id, p_user_id);
  IF v_access IS NULL THEN
    RETURN jsonb_build_object('notFound', true);
  END IF;
  v_can_view_price := COALESCE((v_access->>'canViewPrice')::boolean, false);
  IF NOT v_can_view_price THEN
    RETURN jsonb_build_object('access', v_access, 'forbiddenPrice', true);
  END IF;

  IF p_version_ids IS NOT NULL AND COALESCE(array_length(p_version_ids, 1), 0) > 0 THEN
    v_target_ver_ids := p_version_ids;
  ELSIF p_scope_mode <> 'selected_union' THEN
    SELECT COALESCE(array_agg(latest_version_id), ARRAY[]::uuid[])
    INTO v_target_ver_ids
    FROM supplier_proposals
    WHERE project_id = p_project_id AND status = 'active' AND latest_version_id IS NOT NULL;
  END IF;

  IF COALESCE(array_length(v_target_ver_ids, 1), 0) > 0 THEN
    v_prop_bundle := v2_qry_proposals_bundle(p_project_id, p_user_id, NULL, v_target_ver_ids);
  ELSE
    v_prop_bundle := jsonb_build_object(
      'proposals', '[]'::jsonb, 'versions', '[]'::jsonb,
      'lines', '[]'::jsonb, 'lineItems', '[]'::jsonb, 'docLinks', '[]'::jsonb
    );
  END IF;

  SELECT COALESCE(array_agg(DISTINCT invitation_id), ARRAY[]::uuid[])
  INTO v_inv_ids
  FROM proposal_versions
  WHERE project_id = p_project_id AND id = ANY(v_target_ver_ids);

  SELECT COALESCE(array_agg(DISTINCT cid), ARRAY[]::uuid[])
  INTO v_corr_ids
  FROM (
    SELECT based_on_scope_correspondence_id AS cid
    FROM proposal_versions
    WHERE project_id = p_project_id AND id = ANY(v_target_ver_ids) AND based_on_scope_correspondence_id IS NOT NULL
    UNION
    SELECT current_scope_correspondence_id AS cid
    FROM rfq_invitations
    WHERE project_id = p_project_id AND id = ANY(v_inv_ids) AND current_scope_correspondence_id IS NOT NULL
  ) u;

  RETURN jsonb_build_object(
    'access', v_access,
    'itemsBundle', v2_qry_project_items(p_project_id, p_user_id),
    'proposalsBundle', v_prop_bundle,

    'invitations', COALESCE((
      SELECT jsonb_agg(
        jsonb_build_object(
          'id', inv.id,
          'roundId', inv.round_id,
          'eventKey', COALESCE(r.event_key, ''),
          'eligible', (inv.status IN ('responded','clarifying','sent_waiting')
            AND r.status='active' AND ps.participation_status='active'
            AND es.stage IN ('active','shortlisted')
            AND NOT EXISTS (SELECT 1 FROM rfq_invitations newer
                            WHERE newer.predecessor_invitation_id=inv.id
                              AND newer.current_scope_correspondence_id IS NOT NULL
                              AND newer.status <> 'draft')),
          'supplierId', inv.supplier_id,
          'currentScopeCorrespondenceId', inv.current_scope_correspondence_id,
          'roundNo', COALESCE(r.round_no, 1),
          'roundTitle', COALESCE(r.title, ''),
          'supplierName', COALESCE(s.name, ''),
          'supplierShortName', s.short_name
        )
      )
      FROM rfq_invitations inv
      LEFT JOIN rfq_rounds r ON r.id = inv.round_id
      LEFT JOIN suppliers s ON s.id = inv.supplier_id
      LEFT JOIN project_suppliers ps ON ps.project_id=inv.project_id AND ps.supplier_id=inv.supplier_id
      LEFT JOIN rfq_event_suppliers es ON es.project_id=inv.project_id AND es.supplier_id=inv.supplier_id AND es.event_key=r.event_key
      WHERE inv.project_id=p_project_id AND inv.id = ANY(v_inv_ids)
    ), '[]'::jsonb),

    'reviews', COALESCE((
      SELECT jsonb_agg(
        jsonb_build_object(
          'proposalVersionId', rv.proposal_version_id,
          'reviewType', rv.review_type,
          'verdict', rv.verdict
        ) ORDER BY rv.reviewed_at DESC
      )
      FROM review_records rv
      WHERE rv.project_id = p_project_id
        AND rv.proposal_version_id = ANY(v_target_ver_ids)
        AND rv.review_type = 'technical_acceptability'
    ), '[]'::jsonb),

    'scopeItems', COALESCE((
      SELECT jsonb_agg(
        jsonb_build_object(
          'correspondenceId', sc.correspondence_id,
          'projectItemId', sc.project_item_id,
          'itemRequirementRevisionId', sc.item_requirement_revision_id,
          'sourcePackageName', sc.source_package_name,
          'changeKind', sc.change_kind
        )
      )
      FROM scope_items sc
      WHERE sc.correspondence_id = ANY(v_corr_ids)
    ), '[]'::jsonb),

    'packages', COALESCE((
      SELECT jsonb_agg(jsonb_build_object('id', p.id, 'name', p.name))
      FROM packages p
      WHERE p.project_id = p_project_id
        AND (
          (p_scope_mode = 'single_package' AND p.id = p_package_id)
          OR (p_scope_mode = 'package_plan' AND p.plan_id = p_package_plan_id)
        )
    ), '[]'::jsonb),

    'packageItems', COALESCE((
      SELECT jsonb_agg(jsonb_build_object('packageId', pi.package_id, 'projectItemId', pi.project_item_id))
      FROM package_items pi
      WHERE pi.project_id = p_project_id
        AND (
          (p_scope_mode = 'single_package' AND pi.package_id = p_package_id)
          OR (p_scope_mode = 'package_plan' AND pi.plan_id = p_package_plan_id)
        )
    ), '[]'::jsonb)
  );
END;
$$;
