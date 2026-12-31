-- ============================================================================
-- Migration 0002: V2 Solid Workbench Foundation & Double-Audit P0/P1 Fixes
-- PostgreSQL 17.5 (Miaoda / Lark aPaaS Fullstack - no DO $$ blocks!)
--   1) Level-1 anchor: project_suppliers (UNIQUE project_id, supplier_id)
--   2) Per-event track stage: rfq_event_suppliers (multi-package safe elimination)
--   3) Unified atomic idempotency ledger: command_receipts
--   4) Round lineage on rfq_invitations (predecessor_invitation_id, copied_from_scope_id)
--   5) Same-invitation tightened clarification_refs
--   6) comparison_scenarios allows 'selected_union'
--   7) Fixed & upgraded PL/pgSQL atomic commands (P0 latest_version_id rollback fix,
--      P0 delete_project included_in_line fix, atomic R1/R2 round commands,
--      lock-first idempotency, atomic clarification & inbound commands)
-- ============================================================================

-- ============================================================================
-- 1. Level-1 Supplier Anchor: project_suppliers
-- ============================================================================
CREATE TABLE project_suppliers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  supplier_id uuid NOT NULL REFERENCES suppliers(id) ON DELETE RESTRICT,
  participation_status varchar(24) NOT NULL DEFAULT 'active',
  status_reason text,
  status_changed_by varchar(128),
  status_changed_at TIMESTAMP(3) WITH TIME ZONE,
  owner_user_id varchar(128),
  owner_name varchar(120),
  notes text,
  sort_order integer NOT NULL DEFAULT 0,
  lock_version integer NOT NULL DEFAULT 1,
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
  CONSTRAINT uq_proj_sup_pair UNIQUE (project_id, supplier_id),
  CONSTRAINT uq_proj_sup_id_proj UNIQUE (id, project_id),
  CONSTRAINT chk_proj_sup_status CHECK (participation_status IN ('active', 'excluded')),
  CONSTRAINT chk_proj_sup_lock_ver CHECK (lock_version >= 1)
);

CREATE INDEX idx_proj_sup_proj ON project_suppliers(project_id, participation_status, sort_order);

ALTER TABLE project_suppliers ENABLE ROW LEVEL SECURITY;
CREATE POLICY service_role_bypass_policy ON project_suppliers FOR ALL TO service_role_workspace_your_app_schema USING (true);
CREATE POLICY authenticated_select_policy ON project_suppliers FOR SELECT TO authenticated_workspace_your_app_schema USING (true);
CREATE POLICY authenticated_all_policy ON project_suppliers FOR ALL TO authenticated_workspace_your_app_schema USING (true) WITH CHECK (true);
CREATE TRIGGER trg_project_suppliers_updated_at BEFORE UPDATE ON project_suppliers FOR EACH ROW EXECUTE FUNCTION v2_touch_updated_at();

-- Backfill existing invitations cleanly (never turn old per-invitation 'declined' into whole-project 'excluded')
INSERT INTO project_suppliers (project_id, supplier_id)
SELECT DISTINCT project_id, supplier_id
FROM rfq_invitations
ON CONFLICT (project_id, supplier_id) DO NOTHING;

-- ============================================================================
-- 2. Per-Event Track Stage: rfq_event_suppliers
-- ============================================================================
CREATE TABLE rfq_event_suppliers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL,
  event_key varchar(80) NOT NULL,
  supplier_id uuid NOT NULL,
  stage varchar(24) NOT NULL DEFAULT 'active',
  eliminated_reason text,
  stage_changed_by varchar(128),
  stage_changed_at TIMESTAMP(3) WITH TIME ZONE,
  notes text,
  lock_version integer NOT NULL DEFAULT 1,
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
  CONSTRAINT uq_event_sup_key UNIQUE (project_id, event_key, supplier_id),
  CONSTRAINT fk_event_sup_proj_sup FOREIGN KEY (project_id, supplier_id)
    REFERENCES project_suppliers(project_id, supplier_id) ON DELETE CASCADE,
  CONSTRAINT chk_event_sup_stage CHECK (stage IN ('active', 'shortlisted', 'eliminated')),
  CONSTRAINT chk_event_sup_lock_ver CHECK (lock_version >= 1)
);

CREATE INDEX idx_event_sup_proj ON rfq_event_suppliers(project_id, event_key, stage);

ALTER TABLE rfq_event_suppliers ENABLE ROW LEVEL SECURITY;
CREATE POLICY service_role_bypass_policy ON rfq_event_suppliers FOR ALL TO service_role_workspace_your_app_schema USING (true);
CREATE POLICY authenticated_select_policy ON rfq_event_suppliers FOR SELECT TO authenticated_workspace_your_app_schema USING (true);
CREATE POLICY authenticated_all_policy ON rfq_event_suppliers FOR ALL TO authenticated_workspace_your_app_schema USING (true) WITH CHECK (true);
CREATE TRIGGER trg_rfq_event_suppliers_updated_at BEFORE UPDATE ON rfq_event_suppliers FOR EACH ROW EXECUTE FUNCTION v2_touch_updated_at();

INSERT INTO rfq_event_suppliers (project_id, event_key, supplier_id)
SELECT DISTINCT ri.project_id, rr.event_key, ri.supplier_id
FROM rfq_invitations ri
JOIN rfq_rounds rr ON rr.id = ri.round_id
ON CONFLICT (project_id, event_key, supplier_id) DO NOTHING;

-- ============================================================================
-- 3. Unified Atomic Idempotency Receipts: command_receipts
-- ============================================================================
CREATE TABLE command_receipts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  command_type varchar(64) NOT NULL,
  idempotency_key varchar(128) NOT NULL,
  payload_hash varchar(64) NOT NULL,
  response_json jsonb NOT NULL,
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
  CONSTRAINT uq_command_receipt UNIQUE (project_id, command_type, idempotency_key)
);

ALTER TABLE command_receipts ENABLE ROW LEVEL SECURITY;
CREATE POLICY service_role_bypass_policy ON command_receipts FOR ALL TO service_role_workspace_your_app_schema USING (true);
CREATE POLICY authenticated_select_policy ON command_receipts FOR SELECT TO authenticated_workspace_your_app_schema USING (true);
CREATE POLICY authenticated_all_policy ON command_receipts FOR ALL TO authenticated_workspace_your_app_schema USING (true) WITH CHECK (true);
CREATE TRIGGER trg_command_receipts_updated_at BEFORE UPDATE ON command_receipts FOR EACH ROW EXECUTE FUNCTION v2_touch_updated_at();

-- ============================================================================
-- 4. Extend rfq_invitations with Level-1 FK & Round Lineage
-- ============================================================================
ALTER TABLE rfq_invitations ADD COLUMN predecessor_invitation_id uuid;
ALTER TABLE rfq_invitations ADD COLUMN copied_from_scope_id uuid;

ALTER TABLE rfq_invitations
  ADD CONSTRAINT fk_rfq_inv_proj_sup
  FOREIGN KEY (project_id, supplier_id)
  REFERENCES project_suppliers(project_id, supplier_id)
  ON DELETE RESTRICT;

ALTER TABLE rfq_invitations
  ADD CONSTRAINT fk_rfq_inv_pred
  FOREIGN KEY (predecessor_invitation_id, project_id)
  REFERENCES rfq_invitations(id, project_id)
  ON DELETE RESTRICT;

ALTER TABLE rfq_invitations
  ADD CONSTRAINT fk_rfq_inv_copied_scope
  FOREIGN KEY (copied_from_scope_id, project_id)
  REFERENCES correspondence(id, project_id)
  ON DELETE RESTRICT;

ALTER TABLE rfq_invitations
  ADD CONSTRAINT chk_rfq_inv_no_self_pred
  CHECK (predecessor_invitation_id IS NULL OR predecessor_invitation_id <> id);

CREATE UNIQUE INDEX uq_rfq_inv_predecessor
  ON rfq_invitations(predecessor_invitation_id)
  WHERE predecessor_invitation_id IS NOT NULL;

-- ============================================================================
-- 5. Tighten clarification_refs (same-invitation + role/target exact mapping)
-- ============================================================================
ALTER TABLE proposal_versions ADD CONSTRAINT uq_prop_ver_id_inv UNIQUE (id, invitation_id);
ALTER TABLE clarifications ADD CONSTRAINT uq_clarifications_id_inv UNIQUE (id, invitation_id);

ALTER TABLE clarification_refs ADD COLUMN invitation_id uuid;

UPDATE clarification_refs cr
SET invitation_id = c.invitation_id
FROM clarifications c
WHERE cr.clarification_id = c.id;

ALTER TABLE clarification_refs ALTER COLUMN invitation_id SET NOT NULL;

ALTER TABLE clarification_refs DROP CONSTRAINT chk_clar_refs_role;
ALTER TABLE clarification_refs
  ADD CONSTRAINT chk_clar_refs_role
  CHECK (ref_role IN (
    'target_item',
    'raised_on_version',
    'replied_by_version',
    'outbound_correspondence',
    'inbound_correspondence',
    'verified_by_version'
  ));

ALTER TABLE clarification_refs
  ADD CONSTRAINT chk_clar_refs_role_target
  CHECK (
    (ref_role = 'target_item' AND project_item_id IS NOT NULL) OR
    (ref_role IN ('raised_on_version', 'replied_by_version', 'verified_by_version') AND proposal_version_id IS NOT NULL) OR
    (ref_role IN ('outbound_correspondence', 'inbound_correspondence') AND correspondence_id IS NOT NULL)
  );

ALTER TABLE clarification_refs
  ADD CONSTRAINT fk_clar_refs_clar_inv
  FOREIGN KEY (clarification_id, invitation_id)
  REFERENCES clarifications(id, invitation_id)
  ON DELETE CASCADE;

ALTER TABLE clarification_refs
  ADD CONSTRAINT fk_clar_refs_ver_inv
  FOREIGN KEY (proposal_version_id, invitation_id)
  REFERENCES proposal_versions(id, invitation_id)
  ON DELETE RESTRICT;

ALTER TABLE clarification_refs
  ADD CONSTRAINT fk_clar_refs_corr_inv
  FOREIGN KEY (correspondence_id, invitation_id)
  REFERENCES correspondence(id, invitation_id)
  ON DELETE RESTRICT;

CREATE UNIQUE INDEX uq_clar_refs_item
  ON clarification_refs(clarification_id, ref_role, project_item_id)
  WHERE project_item_id IS NOT NULL;

CREATE UNIQUE INDEX uq_clar_refs_ver
  ON clarification_refs(clarification_id, ref_role, proposal_version_id)
  WHERE proposal_version_id IS NOT NULL;

CREATE UNIQUE INDEX uq_clar_refs_corr
  ON clarification_refs(clarification_id, ref_role, correspondence_id)
  WHERE correspondence_id IS NOT NULL;

-- ============================================================================
-- 6. Allow 'selected_union' in comparison_scenarios
-- ============================================================================
ALTER TABLE comparison_scenarios DROP CONSTRAINT chk_comp_scope_mode;
ALTER TABLE comparison_scenarios
  ADD CONSTRAINT chk_comp_scope_mode
  CHECK (scope_mode IN ('selected_union', 'package_plan', 'single_package', 'custom_items'));

-- ============================================================================
-- 7. Upgraded Atomic PL/pgSQL Commands (P0/P1 Fixed + Lock-First Idempotency)
-- ============================================================================

-- 7.1) Atomic Create RFQ & Invite (creates anchors + round + invitations + scopes + doc links atomically)
CREATE OR REPLACE FUNCTION v2_cmd_create_rfq_and_invite(p_payload jsonb)
RETURNS jsonb
LANGUAGE plpgsql
AS $$
DECLARE
  v_project_id uuid := (p_payload->>'projectId')::uuid;
  v_event_key varchar(80) := p_payload->>'eventKey';
  v_title varchar(200) := p_payload->>'title';
  v_round_no int := COALESCE((p_payload->>'roundNo')::int, 1);
  v_source_pkg_id uuid := NULLIF(p_payload->>'sourcePackageId', '')::uuid;
  v_notify boolean := COALESCE((p_payload->>'notifyImmediately')::boolean, true);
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
  v_doc jsonb;
  v_resolved_items jsonb := '[]'::jsonb;
  v_item_count int := 0;
  v_created_inv_ids uuid[] := ARRAY[]::uuid[];
  v_resp jsonb;
BEGIN
  -- Lock project row to serialize round creation & idempotency check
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

  -- Pre-resolve initialItems revisions once at command time (for both notified AND draft!)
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
      v_resolved_items := v_resolved_items || jsonb_build_array(
        jsonb_build_object(
          'projectItemId', v_item_id,
          'itemRequirementRevisionId', v_rev_id,
          'sourcePackageId', v_pkg_id,
          'sourcePackageName', v_pkg_name
        )
      );
      v_item_count := v_item_count + 1;
    END LOOP;
  END IF;

  -- Find or create target round
  SELECT id INTO v_round_id
  FROM rfq_rounds
  WHERE project_id = v_project_id AND event_key = v_event_key AND round_no = v_round_no;

  IF NOT FOUND THEN
    v_round_id := gen_random_uuid();
    INSERT INTO rfq_rounds (id, project_id, event_key, title, round_no, source_package_id, status)
    VALUES (v_round_id, v_project_id, v_event_key, v_title, v_round_no, v_source_pkg_id, 'active');
  END IF;

  -- Iterate suppliers atomically in sorted order
  FOR v_sup_id IN
    SELECT DISTINCT elem::uuid
    FROM jsonb_array_elements_text(p_payload->'supplierIds') AS elem
    ORDER BY elem::uuid
  LOOP
    -- Ensure Level-1 project_suppliers anchor & reject whole-project excluded supplier
    INSERT INTO project_suppliers (project_id, supplier_id, owner_user_id, owner_name)
    VALUES (v_project_id, v_sup_id, v_owner_user_id, v_owner_name)
    ON CONFLICT (project_id, supplier_id) DO NOTHING;

    SELECT * INTO v_ps FROM project_suppliers
    WHERE project_id = v_project_id AND supplier_id = v_sup_id FOR UPDATE;
    IF v_ps.participation_status = 'excluded' THEN
      RAISE EXCEPTION 'SUPPLIER_EXCLUDED: supplier % is excluded from this project; restore first', v_sup_id;
    END IF;

    -- Ensure event-level track anchor
    INSERT INTO rfq_event_suppliers (project_id, event_key, supplier_id, stage)
    VALUES (v_project_id, v_event_key, v_sup_id, 'active')
    ON CONFLICT (project_id, event_key, supplier_id) DO NOTHING;

    -- Create or find invitation in this round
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
            CURRENT_TIMESTAMP, v_channel, v_owner_name,
            COALESCE(v_summary, format('首次发出询价（%s 项）', v_item_count)),
            v_detail_note
          );

          FOR v_entry IN SELECT * FROM jsonb_array_elements(v_resolved_items) LOOP
            INSERT INTO scope_items (
              project_id, invitation_id, correspondence_id, project_item_id,
              item_requirement_revision_id, source_package_id, source_package_name, change_kind
            ) VALUES (
              v_project_id, v_inv_id, v_corr_id,
              (v_entry->>'projectItemId')::uuid,
              (v_entry->>'itemRequirementRevisionId')::uuid,
              NULLIF(v_entry->>'sourcePackageId', '')::uuid,
              NULLIF(v_entry->>'sourcePackageName', ''),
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

        -- Attach outbound documents in BOTH notified AND pending_notify branches!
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

-- 7.2) Atomic Open Next Round (per-supplier predecessor lineage + exact historical scope carry-over!)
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
        COALESCE(v_summary, format('发起第 %s 轮询价（继承第 %s 轮范围）', v_target_round_no, v_src_round.round_no)),
        v_notes
      );
    END IF;

    -- Strictly preserve source notified revision_id UNLESS explicitly upgraded by user!
    FOR v_si IN
      SELECT si.project_item_id, si.item_requirement_revision_id, si.source_package_id, si.source_package_name, pi.current_revision_id
      FROM scope_items si
      JOIN project_items pi ON pi.id = si.project_item_id AND pi.project_id = v_project_id
      WHERE si.correspondence_id = v_src_inv.current_scope_correspondence_id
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

-- 7.3) Lock-First Upgraded v2_cmd_confirm_scope_change (complete replay receipt!)
CREATE OR REPLACE FUNCTION v2_cmd_confirm_scope_change(p_payload jsonb)
RETURNS jsonb
LANGUAGE plpgsql
AS $$
DECLARE
  v_project_id uuid := (p_payload->>'projectId')::uuid;
  v_inv_id uuid := (p_payload->>'invitationId')::uuid;
  v_expected_lock int := NULLIF(p_payload->>'expectedLockVersion', '')::int;
  v_expected_prev uuid := NULLIF(p_payload->>'expectedPrevScopeId', '')::uuid;
  v_draft_id uuid := NULLIF(p_payload->>'draftCorrespondenceId', '')::uuid;
  v_idem_key varchar(128) := NULLIF(p_payload->>'idempotencyKey', '');
  v_payload_hash varchar(64) := COALESCE(NULLIF(p_payload->>'payloadHash', ''), '');
  v_receipt record;
  v_inv record;
  v_existing record;
  v_corr_id uuid;
  v_event_type varchar(32);
  v_removed_ids uuid[];
  v_entry jsonb;
  v_item_id uuid;
  v_rev_id uuid;
  v_pkg_id uuid;
  v_pkg_name varchar(160);
  v_doc jsonb;
  v_final_count int;
  v_resp jsonb;
BEGIN
  -- Lock invitation row FIRST before checking idempotency receipts (serializes retries & double-clicks!)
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

    -- Backward-compat fallback check on correspondence table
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

  IF v_expected_lock IS NOT NULL AND v_inv.lock_version <> v_expected_lock THEN
    RAISE EXCEPTION 'LOCK_CONFLICT: invitation lock_version mismatch';
  END IF;

  IF (p_payload ? 'expectedPrevScopeId')
     AND (v_inv.current_scope_correspondence_id IS DISTINCT FROM v_expected_prev) THEN
    RAISE EXCEPTION 'SCOPE_CHAIN_CONFLICT: invitation current scope changed concurrently';
  END IF;

  v_event_type := CASE WHEN v_inv.current_scope_correspondence_id IS NULL THEN 'initial_rfq' ELSE 'scope_change' END;

  IF v_draft_id IS NOT NULL THEN
    UPDATE correspondence
    SET
      event_type = v_event_type,
      delivery_status = 'notified',
      prev_scope_correspondence_id = v_inv.current_scope_correspondence_id,
      occurred_at = COALESCE(NULLIF(p_payload->>'occurredAt', '')::timestamptz, CURRENT_TIMESTAMP),
      channel = COALESCE(NULLIF(p_payload->>'channel', ''), channel),
      actor_name = COALESCE(NULLIF(p_payload->>'actorName', ''), actor_name),
      summary = COALESCE(NULLIF(p_payload->>'summary', ''), summary),
      detail_note = COALESCE(NULLIF(p_payload->>'detailNote', ''), detail_note),
      pending_scope_payload_json = NULL,
      idempotency_key = v_idem_key,
      payload_hash = NULLIF(v_payload_hash, '')
    WHERE id = v_draft_id
      AND invitation_id = v_inv_id
      AND project_id = v_project_id
      AND delivery_status = 'pending_notify'
    RETURNING id INTO v_corr_id;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'DRAFT_NOT_FOUND: pending scope draft not found or already confirmed';
    END IF;
  ELSE
    v_corr_id := gen_random_uuid();
    INSERT INTO correspondence (
      id, project_id, invitation_id, direction, event_type, delivery_status,
      prev_scope_correspondence_id, occurred_at, channel, actor_name,
      summary, detail_note, idempotency_key, payload_hash
    ) VALUES (
      v_corr_id, v_project_id, v_inv_id, 'outbound', v_event_type, 'notified',
      v_inv.current_scope_correspondence_id,
      COALESCE(NULLIF(p_payload->>'occurredAt', '')::timestamptz, CURRENT_TIMESTAMP),
      COALESCE(NULLIF(p_payload->>'channel', ''), 'wechat'),
      NULLIF(p_payload->>'actorName', ''),
      COALESCE(NULLIF(p_payload->>'summary', ''), CASE WHEN v_event_type = 'initial_rfq' THEN '首次发询' ELSE '追加/变更询价范围' END),
      NULLIF(p_payload->>'detailNote', ''),
      v_idem_key, NULLIF(v_payload_hash, '')
    );
  END IF;

  SELECT COALESCE(array_agg(elem::uuid), ARRAY[]::uuid[]) INTO v_removed_ids
  FROM jsonb_array_elements_text(COALESCE(p_payload->'removeItemIds', '[]'::jsonb)) AS elem;

  -- Step A: STRICTLY carry forward previous notified scope items & their exact historical revision IDs
  IF v_inv.current_scope_correspondence_id IS NOT NULL THEN
    INSERT INTO scope_items (
      project_id, invitation_id, correspondence_id, project_item_id,
      item_requirement_revision_id, source_package_id, source_package_name, change_kind
    )
    SELECT
      v_project_id, v_inv_id, v_corr_id, si.project_item_id,
      si.item_requirement_revision_id, si.source_package_id, si.source_package_name, 'carried'
    FROM scope_items si
    WHERE si.correspondence_id = v_inv.current_scope_correspondence_id
      AND NOT (si.project_item_id = ANY(v_removed_ids));
  END IF;

  -- Step B: Apply explicitly added or amended items
  IF p_payload ? 'upsertItems' AND jsonb_typeof(p_payload->'upsertItems') = 'array' THEN
    FOR v_entry IN SELECT * FROM jsonb_array_elements(p_payload->'upsertItems') LOOP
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
        change_kind = 'amended'
      WHERE correspondence_id = v_corr_id AND project_item_id = v_item_id;

      IF NOT FOUND THEN
        INSERT INTO scope_items (
          project_id, invitation_id, correspondence_id, project_item_id,
          item_requirement_revision_id, source_package_id, source_package_name, change_kind
        ) VALUES (
          v_project_id, v_inv_id, v_corr_id, v_item_id,
          v_rev_id, v_pkg_id, v_pkg_name,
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

-- 7.4) P0-FIXED v2_cmd_publish_proposal_version:
--   - Lock-first idempotency with complete receipt replay
--   - Strict internal_revision base check (no phantom versions!)
--   - NEVER roll back latest_version_id when correcting historical v1 after v2 exists!
--   - Fresh UUID generation & ID remapping for quote_lines (no PK collision when cloning from old version!)
--   - Pass-2 included_in_line strictly targets Pass-1 direct carrier lines (no nested chains!)
--   - Increments rfq_invitations.lock_version on status update
--   - Optional atomic clarification reply linking
CREATE OR REPLACE FUNCTION v2_cmd_publish_proposal_version(p_payload jsonb)
RETURNS jsonb
LANGUAGE plpgsql
AS $$
DECLARE
  v_project_id uuid := (p_payload->>'projectId')::uuid;
  v_proposal_id uuid := (p_payload->>'proposalId')::uuid;
  v_expected_lock int := NULLIF(p_payload->>'expectedLockVersion', '')::int;
  v_mode varchar(32) := COALESCE(NULLIF(p_payload->>'publishMode', ''), 'new_supplier_version');
  v_base_ver_id uuid := NULLIF(p_payload->>'baseVersionId', '')::uuid;
  v_target_sup_ver int := NULLIF(p_payload->>'targetSupplierVersionNo', '')::int;
  v_idem_key varchar(128) := NULLIF(p_payload->>'idempotencyKey', '');
  v_payload_hash varchar(64) := COALESCE(NULLIF(p_payload->>'payloadHash', ''), '');
  v_receipt record;
  v_prop record;
  v_existing record;
  v_base_ver record;
  v_max_sup_ver int;
  v_sup_ver_no int;
  v_entry_rev int;
  v_ver_id uuid;
  v_based_scope_id uuid := NULLIF(p_payload->>'basedOnScopeCorrespondenceId', '')::uuid;
  v_primary_corr_id uuid := NULLIF(p_payload->>'primaryCorrespondenceId', '')::uuid;
  v_scope_check record;
  v_line jsonb;
  v_old_line_id text;
  v_line_id uuid;
  v_mapped_parent_id uuid;
  v_id_map jsonb := '{}'::jsonb;
  v_carrier_ids uuid[] := ARRAY[]::uuid[];
  v_all_line_ids uuid[] := ARRAY[]::uuid[];
  v_cov jsonb;
  v_doc jsonb;
  v_cond jsonb;
  v_remapped_conditions jsonb := '[]'::jsonb;
  v_new_target_id text;
  v_new_req_ids jsonb;
  v_req_raw text;
  v_req_line_id uuid;
  v_clar_id uuid;
  v_line_count int;
  v_resp jsonb;
BEGIN
  -- Lock proposal row FIRST to serialize retries and concurrent publishes
  SELECT * INTO v_prop
  FROM supplier_proposals
  WHERE id = v_proposal_id AND project_id = v_project_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_FOUND: supplier proposal not found';
  END IF;

  IF v_idem_key IS NOT NULL THEN
    SELECT payload_hash, response_json INTO v_receipt
    FROM command_receipts
    WHERE project_id = v_project_id AND command_type = 'publish_proposal_version' AND idempotency_key = v_idem_key;
    IF FOUND THEN
      IF v_payload_hash <> '' AND v_receipt.payload_hash <> '' AND v_receipt.payload_hash <> v_payload_hash THEN
        RAISE EXCEPTION 'IDEMPOTENCY_CONFLICT: same idempotencyKey with different payload';
      END IF;
      RETURN v_receipt.response_json || jsonb_build_object('replayed', true);
    END IF;

    SELECT id, supplier_version_no, entry_revision, payload_hash INTO v_existing
    FROM proposal_versions
    WHERE proposal_id = v_proposal_id AND idempotency_key = v_idem_key;
    IF FOUND THEN
      IF v_payload_hash <> '' AND v_existing.payload_hash IS NOT NULL AND v_existing.payload_hash <> v_payload_hash THEN
        RAISE EXCEPTION 'IDEMPOTENCY_CONFLICT: same idempotencyKey with different payload';
      END IF;
      SELECT COUNT(*) INTO v_line_count FROM quote_lines WHERE proposal_version_id = v_existing.id;
      RETURN jsonb_build_object(
        'ok', true, 'replayed', true, 'versionId', v_existing.id,
        'supplierVersionNo', v_existing.supplier_version_no,
        'entryRevision', v_existing.entry_revision,
        'lineCount', v_line_count
      );
    END IF;
  END IF;

  IF v_expected_lock IS NOT NULL AND v_prop.lock_version <> v_expected_lock THEN
    RAISE EXCEPTION 'LOCK_CONFLICT: supplier proposal lock_version mismatch';
  END IF;

  UPDATE supplier_proposals
  SET lock_version = lock_version + 1
  WHERE id = v_proposal_id AND project_id = v_project_id;

  IF v_based_scope_id IS NOT NULL THEN
    SELECT id, delivery_status, event_type INTO v_scope_check
    FROM correspondence
    WHERE id = v_based_scope_id AND invitation_id = v_prop.invitation_id;
    IF NOT FOUND OR v_scope_check.delivery_status <> 'notified'
       OR v_scope_check.event_type NOT IN ('initial_rfq', 'scope_change') THEN
      RAISE EXCEPTION 'INVALID_SCOPE_BASIS: basedOnScopeCorrespondenceId must reference a notified scope of this invitation';
    END IF;
  END IF;

  SELECT COALESCE(MAX(supplier_version_no), 0) INTO v_max_sup_ver
  FROM proposal_versions
  WHERE proposal_id = v_proposal_id;

  -- Determine dual version numbers with STRICT existence validation!
  IF v_mode = 'internal_revision' THEN
    IF v_base_ver_id IS NOT NULL THEN
      SELECT supplier_version_no INTO v_base_ver
      FROM proposal_versions
      WHERE id = v_base_ver_id AND proposal_id = v_proposal_id AND project_id = v_project_id;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'NO_BASE_VERSION: baseVersionId does not belong to this proposal';
      END IF;
      v_sup_ver_no := v_base_ver.supplier_version_no;
    ELSIF v_target_sup_ver IS NOT NULL THEN
      PERFORM 1 FROM proposal_versions
      WHERE proposal_id = v_proposal_id AND supplier_version_no = v_target_sup_ver;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'NO_BASE_VERSION: targetSupplierVersionNo v% does not exist', v_target_sup_ver;
      END IF;
      v_sup_ver_no := v_target_sup_ver;
    ELSE
      IF v_max_sup_ver = 0 THEN
        RAISE EXCEPTION 'NO_BASE_VERSION: cannot create internal revision without an existing supplier version';
      END IF;
      v_sup_ver_no := v_max_sup_ver;
    END IF;

    SELECT COALESCE(MAX(entry_revision), 0) + 1 INTO v_entry_rev
    FROM proposal_versions
    WHERE proposal_id = v_proposal_id AND supplier_version_no = v_sup_ver_no;
  ELSE
    v_sup_ver_no := v_max_sup_ver + 1;
    v_entry_rev := 1;
  END IF;

  v_ver_id := gen_random_uuid();
  INSERT INTO proposal_versions (
    id, project_id, invitation_id, proposal_id,
    supplier_version_no, entry_revision, record_change_reason, record_change_note,
    supplier_doc_no, trigger_type, based_on_scope_correspondence_id, primary_correspondence_id,
    quote_date, valid_until, delivery_terms, currency, minor_unit,
    cover_total_minor, tax_mode, tax_rate,
    commercial_terms_json, commercial_conditions_json, notes,
    idempotency_key, payload_hash
  ) VALUES (
    v_ver_id, v_project_id, v_prop.invitation_id, v_proposal_id,
    v_sup_ver_no, v_entry_rev,
    COALESCE(NULLIF(p_payload->>'recordChangeReason', ''), CASE WHEN v_mode = 'internal_revision' THEN 'entry_correction' ELSE 'initial_entry' END),
    NULLIF(p_payload->>'recordChangeNote', ''),
    NULLIF(p_payload->>'supplierDocNo', ''),
    COALESCE(NULLIF(p_payload->>'triggerType', ''), 'initial_quote'),
    v_based_scope_id, v_primary_corr_id,
    NULLIF(p_payload->>'quoteDate', ''),
    NULLIF(p_payload->>'validUntil', ''),
    NULLIF(p_payload->>'deliveryTerms', ''),
    COALESCE(NULLIF(p_payload->>'currency', ''), 'CNY'),
    COALESCE((p_payload->>'minorUnit')::smallint, 2),
    NULLIF(p_payload->>'coverTotalMinor', '')::bigint,
    COALESCE(NULLIF(p_payload->>'taxMode', ''), 'unknown'),
    NULLIF(p_payload->>'taxRate', '')::numeric,
    COALESCE(p_payload->'commercialTerms', '{}'::jsonb),
    '[]'::jsonb,
    NULLIF(p_payload->>'notes', ''),
    v_idem_key, NULLIF(v_payload_hash, '')
  );

  -- Pass 1: Insert non-included lines with FRESH UUIDs and record old->new ID map
  IF p_payload ? 'lines' AND jsonb_typeof(p_payload->'lines') = 'array' THEN
    FOR v_line IN SELECT * FROM jsonb_array_elements(p_payload->'lines')
      WHERE (value->>'pricingRole') <> 'included_in_line'
    LOOP
      v_line_id := gen_random_uuid();
      v_old_line_id := NULLIF(v_line->>'id', '');
      IF v_old_line_id IS NOT NULL THEN
        v_id_map := v_id_map || jsonb_build_object(v_old_line_id, v_line_id::text);
      END IF;
      v_all_line_ids := array_append(v_all_line_ids, v_line_id);
      IF (v_line->>'pricingRole') IN ('single_item', 'bundle_total', 'separate_fee', 'discount', 'free_of_charge') THEN
        v_carrier_ids := array_append(v_carrier_ids, v_line_id);
      END IF;

      INSERT INTO quote_lines (
        id, project_id, proposal_version_id, line_no, response_type, pricing_role,
        bundle_breakable, included_in_quote_line_id, supplier_item_name, supplier_spec_text,
        quantity_raw, quantity_num, unit, unit_price_decimal,
        supplier_line_total_minor, computed_line_total_minor,
        source_document_id, source_page_ref, tech_note, deviation_note, condition_note
      ) VALUES (
        v_line_id, v_project_id, v_ver_id,
        (v_line->>'lineNo')::int,
        v_line->>'responseType',
        v_line->>'pricingRole',
        COALESCE(NULLIF(v_line->>'bundleBreakable', ''), 'unknown'),
        NULL,
        v_line->>'supplierItemName',
        NULLIF(v_line->>'supplierSpecText', ''),
        CASE WHEN v_line ? 'quantityRaw' THEN v_line->>'quantityRaw' ELSE NULL END,
        NULLIF(v_line->>'quantityNum', '')::numeric,
        NULLIF(v_line->>'unit', ''),
        NULLIF(v_line->>'unitPriceDecimal', '')::numeric,
        NULLIF(v_line->>'supplierLineTotalMinor', '')::bigint,
        NULLIF(v_line->>'computedLineTotalMinor', '')::bigint,
        NULLIF(v_line->>'sourceDocumentId', '')::uuid,
        NULLIF(v_line->>'sourcePageRef', ''),
        NULLIF(v_line->>'techNote', ''),
        NULLIF(v_line->>'deviationNote', ''),
        NULLIF(v_line->>'conditionNote', '')
      );

      IF v_line ? 'itemLinks' AND jsonb_typeof(v_line->'itemLinks') = 'array' THEN
        FOR v_cov IN SELECT * FROM jsonb_array_elements(v_line->'itemLinks') LOOP
          INSERT INTO quote_line_items (
            project_id, proposal_version_id, quote_line_id, project_item_id,
            coverage_role, offered_qty_raw, offered_qty_num, offered_unit
          ) VALUES (
            v_project_id, v_ver_id, v_line_id, (v_cov->>'projectItemId')::uuid,
            COALESCE(NULLIF(v_cov->>'coverageRole', ''), 'supply_primary'),
            CASE WHEN v_cov ? 'offeredQtyRaw' THEN v_cov->>'offeredQtyRaw' ELSE NULL END,
            NULLIF(v_cov->>'offeredQtyNum', '')::numeric,
            NULLIF(v_cov->>'offeredUnit', '')
          );
        END LOOP;
      END IF;
    END LOOP;

    -- Pass 2: Insert included_in_line STRICTLY targeting Pass-1 direct carrier lines!
    FOR v_line IN SELECT * FROM jsonb_array_elements(p_payload->'lines')
      WHERE (value->>'pricingRole') = 'included_in_line'
    LOOP
      v_line_id := gen_random_uuid();
      v_old_line_id := NULLIF(v_line->>'id', '');
      IF v_old_line_id IS NOT NULL THEN
        v_id_map := v_id_map || jsonb_build_object(v_old_line_id, v_line_id::text);
      END IF;

      v_mapped_parent_id := COALESCE(
        NULLIF(v_id_map->>(v_line->>'includedInQuoteLineId'), '')::uuid,
        NULLIF(v_line->>'includedInQuoteLineId', '')::uuid
      );
      IF v_mapped_parent_id IS NULL OR NOT (v_mapped_parent_id = ANY(v_carrier_ids)) THEN
        RAISE EXCEPTION 'INVALID_INCLUDED_TARGET: includedInQuoteLineId must reference a Pass-1 direct carrier line in this same version';
      END IF;
      v_all_line_ids := array_append(v_all_line_ids, v_line_id);

      INSERT INTO quote_lines (
        id, project_id, proposal_version_id, line_no, response_type, pricing_role,
        bundle_breakable, included_in_quote_line_id, supplier_item_name, supplier_spec_text,
        quantity_raw, quantity_num, unit, unit_price_decimal,
        supplier_line_total_minor, computed_line_total_minor,
        source_document_id, source_page_ref, tech_note, deviation_note, condition_note
      ) VALUES (
        v_line_id, v_project_id, v_ver_id,
        (v_line->>'lineNo')::int,
        v_line->>'responseType',
        v_line->>'pricingRole',
        COALESCE(NULLIF(v_line->>'bundleBreakable', ''), 'unknown'),
        v_mapped_parent_id,
        v_line->>'supplierItemName',
        NULLIF(v_line->>'supplierSpecText', ''),
        CASE WHEN v_line ? 'quantityRaw' THEN v_line->>'quantityRaw' ELSE NULL END,
        NULLIF(v_line->>'quantityNum', '')::numeric,
        NULLIF(v_line->>'unit', ''),
        NULL, NULL, NULL,
        NULLIF(v_line->>'sourceDocumentId', '')::uuid,
        NULLIF(v_line->>'sourcePageRef', ''),
        NULLIF(v_line->>'techNote', ''),
        NULLIF(v_line->>'deviationNote', ''),
        NULLIF(v_line->>'conditionNote', '')
      );

      IF v_line ? 'itemLinks' AND jsonb_typeof(v_line->'itemLinks') = 'array' THEN
        FOR v_cov IN SELECT * FROM jsonb_array_elements(v_line->'itemLinks') LOOP
          INSERT INTO quote_line_items (
            project_id, proposal_version_id, quote_line_id, project_item_id,
            coverage_role, offered_qty_raw, offered_qty_num, offered_unit
          ) VALUES (
            v_project_id, v_ver_id, v_line_id, (v_cov->>'projectItemId')::uuid,
            COALESCE(NULLIF(v_cov->>'coverageRole', ''), 'supply_included'),
            CASE WHEN v_cov ? 'offeredQtyRaw' THEN v_cov->>'offeredQtyRaw' ELSE NULL END,
            NULLIF(v_cov->>'offeredQtyNum', '')::numeric,
            NULLIF(v_cov->>'offeredUnit', '')
          );
        END LOOP;
      END IF;
    END LOOP;
  END IF;

  -- Remap & validate commercialConditions against newly generated line IDs
  IF p_payload ? 'commercialConditions' AND jsonb_typeof(p_payload->'commercialConditions') = 'array' THEN
    FOR v_cond IN SELECT * FROM jsonb_array_elements(p_payload->'commercialConditions') LOOP
      v_new_target_id := NULL;
      IF NULLIF(v_cond->>'targetLineId', '') IS NOT NULL THEN
        v_new_target_id := COALESCE(v_id_map->>(v_cond->>'targetLineId'), v_cond->>'targetLineId');
        IF NOT (v_new_target_id::uuid = ANY(v_all_line_ids)) THEN
          RAISE EXCEPTION 'INVALID_CONDITION_TARGET: condition targetLineId does not belong to this version';
        END IF;
      END IF;

      v_new_req_ids := '[]'::jsonb;
      IF v_cond ? 'requiredLineIds' AND jsonb_typeof(v_cond->'requiredLineIds') = 'array' THEN
        FOR v_req_raw IN SELECT elem FROM jsonb_array_elements_text(v_cond->'requiredLineIds') AS elem LOOP
          v_req_line_id := COALESCE(v_id_map->>v_req_raw, v_req_raw)::uuid;
          IF NOT (v_req_line_id = ANY(v_all_line_ids)) THEN
            RAISE EXCEPTION 'INVALID_CONDITION_REQUIRED: condition requiredLineId does not belong to this version';
          END IF;
          v_new_req_ids := v_new_req_ids || jsonb_build_array(v_req_line_id::text);
        END LOOP;
      END IF;

      v_remapped_conditions := v_remapped_conditions || jsonb_build_array(
        v_cond
        || CASE WHEN v_new_target_id IS NOT NULL THEN jsonb_build_object('targetLineId', v_new_target_id) ELSE '{}'::jsonb END
        || CASE WHEN v_cond ? 'requiredLineIds' THEN jsonb_build_object('requiredLineIds', v_new_req_ids) ELSE '{}'::jsonb END
      );
    END LOOP;

    UPDATE proposal_versions SET commercial_conditions_json = v_remapped_conditions WHERE id = v_ver_id;
  END IF;

  -- Link version documents
  IF p_payload ? 'documentLinks' AND jsonb_typeof(p_payload->'documentLinks') = 'array' THEN
    FOR v_doc IN SELECT * FROM jsonb_array_elements(p_payload->'documentLinks') LOOP
      INSERT INTO document_links (project_id, document_id, link_purposes_json, proposal_version_id)
      VALUES (
        v_project_id,
        (v_doc->>'documentId')::uuid,
        COALESCE(v_doc->'purposes', '["quote"]'::jsonb),
        v_ver_id
      );
    END LOOP;
  END IF;

  -- Optional atomic linking of clarifications answered by this new version
  IF p_payload ? 'answeredClarificationIds' AND jsonb_typeof(p_payload->'answeredClarificationIds') = 'array' THEN
    FOR v_clar_id IN SELECT elem::uuid FROM jsonb_array_elements_text(p_payload->'answeredClarificationIds') AS elem LOOP
      UPDATE clarifications
      SET status = CASE WHEN status IN ('open', 'sent') THEN 'replied_pending_verify' ELSE status END,
          lock_version = lock_version + 1
      WHERE id = v_clar_id AND invitation_id = v_prop.invitation_id AND project_id = v_project_id;

      IF FOUND THEN
        INSERT INTO clarification_refs (project_id, invitation_id, clarification_id, ref_role, proposal_version_id)
        VALUES (v_project_id, v_prop.invitation_id, v_clar_id, 'replied_by_version', v_ver_id)
        ON CONFLICT DO NOTHING;
      END IF;
    END LOOP;
  END IF;

  -- CRITICAL P0 FIX: Only advance latest_version_id when publishing >= max supplier_version_no!
  UPDATE supplier_proposals
  SET
    latest_version_id = CASE WHEN v_sup_ver_no >= v_max_sup_ver THEN v_ver_id ELSE latest_version_id END,
    draft_payload_json = CASE WHEN COALESCE((p_payload->>'clearDraft')::boolean, true) THEN NULL ELSE draft_payload_json END
  WHERE id = v_proposal_id;

  -- Advance invitation status & bump invitation lock_version
  UPDATE rfq_invitations
  SET status = 'responded', lock_version = lock_version + 1
  WHERE id = v_prop.invitation_id
    AND status = 'sent_waiting'
    AND (current_scope_correspondence_id IS NULL OR current_scope_correspondence_id = v_based_scope_id);

  v_line_count := COALESCE(array_length(v_all_line_ids, 1), 0);
  v_resp := jsonb_build_object(
    'ok', true, 'replayed', false, 'versionId', v_ver_id,
    'supplierVersionNo', v_sup_ver_no, 'entryRevision', v_entry_rev,
    'lineCount', v_line_count
  );

  IF v_idem_key IS NOT NULL THEN
    INSERT INTO command_receipts (project_id, command_type, idempotency_key, payload_hash, response_json)
    VALUES (v_project_id, 'publish_proposal_version', v_idem_key, v_payload_hash, v_resp);
  END IF;

  RETURN v_resp;
END;
$$;

-- 7.5) Atomic Record Correspondence + Document Links + Optional Clarification Reply Linking
CREATE OR REPLACE FUNCTION v2_cmd_record_correspondence(p_payload jsonb)
RETURNS jsonb
LANGUAGE plpgsql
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
  v_doc jsonb;
  v_clar_id uuid;
BEGIN
  PERFORM 1 FROM rfq_invitations WHERE id = v_inv_id AND project_id = v_project_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_FOUND: invitation not found';
  END IF;

  INSERT INTO correspondence (
    id, project_id, invitation_id, direction, event_type, delivery_status,
    occurred_at, channel, actor_name, summary, detail_note
  ) VALUES (
    v_corr_id, v_project_id, v_inv_id, v_direction, v_event_type, v_delivery_status,
    COALESCE(NULLIF(p_payload->>'occurredAt', '')::timestamptz, CURRENT_TIMESTAMP),
    COALESCE(NULLIF(p_payload->>'channel', ''), 'wechat'),
    NULLIF(p_payload->>'actorName', ''),
    p_payload->>'summary',
    NULLIF(p_payload->>'detailNote', '')
  );

  IF p_payload ? 'documentLinks' AND jsonb_typeof(p_payload->'documentLinks') = 'array' THEN
    FOR v_doc IN SELECT * FROM jsonb_array_elements(p_payload->'documentLinks') LOOP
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

  RETURN jsonb_build_object('ok', true, 'correspondenceId', v_corr_id);
END;
$$;

-- 7.6) Atomic Send Clarification Batch (1 letter -> N questions + outbound correspondence + refs!)
CREATE OR REPLACE FUNCTION v2_cmd_send_clarification(p_payload jsonb)
RETURNS jsonb
LANGUAGE plpgsql
AS $$
DECLARE
  v_project_id uuid := (p_payload->>'projectId')::uuid;
  v_inv_id uuid := (p_payload->>'invitationId')::uuid;
  v_send_now boolean := COALESCE((p_payload->>'sendNow')::boolean, true);
  v_channel varchar(32) := COALESCE(NULLIF(p_payload->>'channel', ''), 'wechat');
  v_actor_user_id varchar(128) := NULLIF(p_payload->>'ownerUserId', '');
  v_actor_name varchar(120) := NULLIF(p_payload->>'ownerName', '');
  v_due_date varchar(32) := NULLIF(p_payload->>'dueDate', '');
  v_letter_summary text := NULLIF(p_payload->>'outboundSummary', '');
  v_raised_ver_id uuid := NULLIF(p_payload->>'raisedOnVersionId', '')::uuid;
  v_corr_id uuid := NULL;
  v_q jsonb;
  v_clar_id uuid;
  v_item_id uuid;
  v_doc jsonb;
  v_created_ids uuid[] := ARRAY[]::uuid[];
BEGIN
  PERFORM 1 FROM rfq_invitations WHERE id = v_inv_id AND project_id = v_project_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_FOUND: invitation not found';
  END IF;

  IF v_send_now THEN
    v_corr_id := gen_random_uuid();
    INSERT INTO correspondence (
      id, project_id, invitation_id, direction, event_type, delivery_status,
      occurred_at, channel, actor_name, summary
    ) VALUES (
      v_corr_id, v_project_id, v_inv_id, 'outbound', 'clarification_out', 'notified',
      CURRENT_TIMESTAMP, v_channel, v_actor_name,
      COALESCE(v_letter_summary, '发出技术/商务澄清函')
    );

    IF p_payload ? 'documentLinks' AND jsonb_typeof(p_payload->'documentLinks') = 'array' THEN
      FOR v_doc IN SELECT * FROM jsonb_array_elements(p_payload->'documentLinks') LOOP
        INSERT INTO document_links (project_id, document_id, link_purposes_json, correspondence_id)
        VALUES (
          v_project_id,
          (v_doc->>'documentId')::uuid,
          COALESCE(v_doc->'purposes', '["clarification_letter"]'::jsonb),
          v_corr_id
        );
      END LOOP;
    END IF;
  END IF;

  FOR v_q IN SELECT * FROM jsonb_array_elements(p_payload->'questions') LOOP
    v_clar_id := gen_random_uuid();
    INSERT INTO clarifications (
      id, project_id, invitation_id, issue_type, question, outbound_summary,
      status, owner_user_id, owner_name, due_date, source_document_id, source_page_ref
    ) VALUES (
      v_clar_id, v_project_id, v_inv_id,
      COALESCE(NULLIF(v_q->>'issueType', ''), 'technical'),
      v_q->>'question',
      v_letter_summary,
      CASE WHEN v_send_now THEN 'sent' ELSE 'open' END,
      v_actor_user_id, v_actor_name, v_due_date,
      NULLIF(v_q->>'sourceDocumentId', '')::uuid,
      NULLIF(v_q->>'sourcePageRef', '')
    );

    IF v_corr_id IS NOT NULL THEN
      INSERT INTO clarification_refs (project_id, invitation_id, clarification_id, ref_role, correspondence_id)
      VALUES (v_project_id, v_inv_id, v_clar_id, 'outbound_correspondence', v_corr_id)
      ON CONFLICT DO NOTHING;
    END IF;

    IF v_raised_ver_id IS NOT NULL THEN
      INSERT INTO clarification_refs (project_id, invitation_id, clarification_id, ref_role, proposal_version_id)
      VALUES (v_project_id, v_inv_id, v_clar_id, 'raised_on_version', v_raised_ver_id)
      ON CONFLICT DO NOTHING;
    END IF;

    IF v_q ? 'targetItemIds' AND jsonb_typeof(v_q->'targetItemIds') = 'array' THEN
      FOR v_item_id IN SELECT elem::uuid FROM jsonb_array_elements_text(v_q->'targetItemIds') AS elem LOOP
        INSERT INTO clarification_refs (project_id, invitation_id, clarification_id, ref_role, project_item_id)
        VALUES (v_project_id, v_inv_id, v_clar_id, 'target_item', v_item_id)
        ON CONFLICT DO NOTHING;
      END LOOP;
    END IF;

    v_created_ids := array_append(v_created_ids, v_clar_id);
  END LOOP;

  IF v_send_now THEN
    UPDATE rfq_invitations
    SET status = CASE WHEN status IN ('sent_waiting', 'responded') THEN 'clarifying' ELSE status END,
        lock_version = lock_version + 1
    WHERE id = v_inv_id AND project_id = v_project_id;
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'correspondenceId', v_corr_id,
    'clarificationIds', to_jsonb(v_created_ids)
  );
END;
$$;

-- 7.7) Tightened v2_cmd_resolve_clarification (populates invitation_id on refs + clean status transition)
CREATE OR REPLACE FUNCTION v2_cmd_resolve_clarification(p_payload jsonb)
RETURNS jsonb
LANGUAGE plpgsql
AS $$
DECLARE
  v_project_id uuid := (p_payload->>'projectId')::uuid;
  v_clar_id uuid := (p_payload->>'clarificationId')::uuid;
  v_expected_lock int := NULLIF(p_payload->>'expectedLockVersion', '')::int;
  v_status varchar(32) := p_payload->>'status';
  v_clar record;
  v_ref jsonb;
BEGIN
  SELECT * INTO v_clar
  FROM clarifications
  WHERE id = v_clar_id AND project_id = v_project_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_FOUND: clarification not found';
  END IF;

  IF v_expected_lock IS NOT NULL AND v_clar.lock_version <> v_expected_lock THEN
    RAISE EXCEPTION 'LOCK_CONFLICT: clarification lock_version mismatch';
  END IF;

  UPDATE clarifications
  SET
    status = v_status,
    outbound_summary = COALESCE(NULLIF(p_payload->>'outboundSummary', ''), outbound_summary),
    supplier_reply_summary = COALESCE(NULLIF(p_payload->>'supplierReplySummary', ''), supplier_reply_summary),
    resolution_note = COALESCE(NULLIF(p_payload->>'resolutionNote', ''), resolution_note),
    resolved_by = CASE WHEN v_status IN ('resolved', 'accepted_deviation') THEN NULLIF(p_payload->>'resolvedBy', '') ELSE NULL END,
    resolved_at = CASE WHEN v_status IN ('resolved', 'accepted_deviation') THEN CURRENT_TIMESTAMP ELSE NULL END,
    lock_version = lock_version + 1
  WHERE id = v_clar_id AND project_id = v_project_id;

  IF p_payload ? 'refs' AND jsonb_typeof(p_payload->'refs') = 'array' THEN
    FOR v_ref IN SELECT * FROM jsonb_array_elements(p_payload->'refs') LOOP
      INSERT INTO clarification_refs (
        project_id, invitation_id, clarification_id, ref_role,
        project_item_id, proposal_version_id, correspondence_id
      ) VALUES (
        v_project_id, v_clar.invitation_id, v_clar_id, v_ref->>'refRole',
        NULLIF(v_ref->>'projectItemId', '')::uuid,
        NULLIF(v_ref->>'proposalVersionId', '')::uuid,
        NULLIF(v_ref->>'correspondenceId', '')::uuid
      ) ON CONFLICT DO NOTHING;
    END LOOP;
  END IF;

  RETURN jsonb_build_object('ok', true, 'clarificationId', v_clar_id, 'status', v_status);
END;
$$;

-- 7.8) P0-FIXED v2_cmd_delete_project (never violates chk_quote_lines_included_rule + cleans new tables!)
CREATE OR REPLACE FUNCTION v2_cmd_delete_project(p_project_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
AS $$
BEGIN
  UPDATE rfq_invitations
  SET current_scope_correspondence_id = NULL,
      predecessor_invitation_id = NULL,
      copied_from_scope_id = NULL
  WHERE project_id = p_project_id;

  UPDATE supplier_proposals
  SET latest_version_id = NULL, supersedes_proposal_id = NULL
  WHERE project_id = p_project_id;

  UPDATE project_items
  SET current_revision_id = NULL, parent_id = NULL
  WHERE project_id = p_project_id;

  DELETE FROM command_receipts WHERE project_id = p_project_id;
  DELETE FROM comparison_scenarios WHERE project_id = p_project_id;
  DELETE FROM review_records WHERE project_id = p_project_id;
  DELETE FROM clarification_refs WHERE project_id = p_project_id;
  DELETE FROM clarifications WHERE project_id = p_project_id;
  DELETE FROM document_links WHERE project_id = p_project_id;
  DELETE FROM quote_line_items WHERE project_id = p_project_id;

  -- CRITICAL P0 FIX: delete included_in_line children FIRST before deleting carrier lines!
  DELETE FROM quote_lines WHERE project_id = p_project_id AND pricing_role = 'included_in_line';
  DELETE FROM quote_lines WHERE project_id = p_project_id;

  DELETE FROM proposal_versions WHERE project_id = p_project_id;
  DELETE FROM supplier_proposals WHERE project_id = p_project_id;
  DELETE FROM scope_items WHERE project_id = p_project_id;
  DELETE FROM correspondence WHERE project_id = p_project_id;
  DELETE FROM rfq_invitations WHERE project_id = p_project_id;
  DELETE FROM rfq_rounds WHERE project_id = p_project_id;
  DELETE FROM rfq_event_suppliers WHERE project_id = p_project_id;
  DELETE FROM project_suppliers WHERE project_id = p_project_id;
  DELETE FROM package_items WHERE project_id = p_project_id;
  DELETE FROM packages WHERE project_id = p_project_id;
  DELETE FROM package_plans WHERE project_id = p_project_id;
  DELETE FROM documents WHERE project_id = p_project_id;
  DELETE FROM item_requirement_revisions WHERE project_id = p_project_id;
  DELETE FROM project_items WHERE project_id = p_project_id;
  DELETE FROM project_members WHERE project_id = p_project_id;
  DELETE FROM projects WHERE id = p_project_id;

  RETURN jsonb_build_object('ok', true, 'deletedProjectId', p_project_id);
END;
$$;
