-- ============================================================================
-- Migration 0003: 90 -> 98+ Solid Foundation Upgrade
-- PostgreSQL 17.5 (Miaoda / Lark aPaaS Fullstack - NO DO $$ blocks!)
--   1) item_requirement_revisions.model_spec (first-class equipment spec/model)
--      + backfill model_spec from specs_json & deduplicate quantity_raw/unit
--   2) quote_lines: deviation_level (red/amber/green tech status),
--      fee_binding_mode (mandatory vs optional vs independent),
--      required_with_quote_line_id (explicit mandatory cost dependency)
--   3) clarifications: scope_kind ('supplier' | 'design_institute' | 'internal_decision')
--      + nullable invitation_id so Design Institute & Owner todos live cleanly
--   4) documents: doc_scope ('project' | 'supplier_qualification') + valid_until
--      + nullable project_id for cross-project supplier licenses/ISO certs
--   5) suppliers: lock_version for safe edit/archive concurrency
--   6) Upgraded atomic PL/pgSQL functions (modelSpec, deviationLevel, feeBindingMode,
--      requiredWithQuoteLineId, clean ALREADY_RESOLVED guard, safe delete_project)
-- ============================================================================

-- 1. Equipment First-Class Model/Spec + Clean Existing Duplicated Units
ALTER TABLE item_requirement_revisions ADD COLUMN IF NOT EXISTS model_spec varchar(240);

UPDATE item_requirement_revisions r
SET model_spec = (
  SELECT NULLIF(TRIM(elem->>'value'), '')
  FROM jsonb_array_elements(r.specs_json) AS elem
  WHERE (elem->>'name') IN ('规格型号', '型号规格', '规格与型号', '型号', '规格')
  LIMIT 1
)
WHERE r.model_spec IS NULL
  AND jsonb_typeof(r.specs_json) = 'array';

UPDATE item_requirement_revisions
SET quantity_raw = TRIM(LEFT(TRIM(quantity_raw), LENGTH(TRIM(quantity_raw)) - LENGTH(TRIM(unit))))
WHERE quantity_raw IS NOT NULL
  AND unit IS NOT NULL
  AND TRIM(unit) <> ''
  AND TRIM(quantity_raw) <> TRIM(unit)
  AND RIGHT(TRIM(quantity_raw), LENGTH(TRIM(unit))) = TRIM(unit)
  AND TRIM(LEFT(TRIM(quantity_raw), LENGTH(TRIM(quantity_raw)) - LENGTH(TRIM(unit)))) ~ '^[+-]?[0-9]+(\.[0-9]+)?$';

-- 2. Quote Lines: Structured Deviation Lamp + Mandatory/Optional Cost Dependency
ALTER TABLE quote_lines ADD COLUMN deviation_level varchar(24) NOT NULL DEFAULT 'normal';
ALTER TABLE quote_lines ADD COLUMN fee_binding_mode varchar(24) NOT NULL DEFAULT 'independent';
ALTER TABLE quote_lines ADD COLUMN required_with_quote_line_id uuid;

ALTER TABLE quote_lines
  ADD CONSTRAINT chk_quote_lines_dev_level
  CHECK (deviation_level IN ('normal', 'conforming', 'minor_deviation', 'major_deviation', 'pending_clarify'));

ALTER TABLE quote_lines
  ADD CONSTRAINT chk_quote_lines_fee_bind
  CHECK (fee_binding_mode IN ('independent', 'mandatory', 'optional'));

ALTER TABLE quote_lines
  ADD CONSTRAINT chk_quote_lines_no_self_req
  CHECK (required_with_quote_line_id IS NULL OR required_with_quote_line_id <> id);

ALTER TABLE quote_lines
  ADD CONSTRAINT fk_quote_lines_required_with
  FOREIGN KEY (required_with_quote_line_id, proposal_version_id)
  REFERENCES quote_lines(id, proposal_version_id)
  ON DELETE RESTRICT;

-- 3. Clarifications & Internal / Design-Institute Todos
ALTER TABLE clarifications ADD COLUMN scope_kind varchar(24) NOT NULL DEFAULT 'supplier';
ALTER TABLE clarifications ALTER COLUMN invitation_id DROP NOT NULL;
ALTER TABLE clarification_refs ALTER COLUMN invitation_id DROP NOT NULL;

ALTER TABLE clarifications
  ADD CONSTRAINT chk_clarifications_scope_kind
  CHECK (scope_kind IN ('supplier', 'design_institute', 'internal_decision'));

ALTER TABLE clarifications
  ADD CONSTRAINT chk_clarifications_scope_inv
  CHECK (
    (scope_kind = 'supplier' AND invitation_id IS NOT NULL) OR
    (scope_kind IN ('design_institute', 'internal_decision'))
  );

ALTER TABLE clarifications DROP CONSTRAINT chk_clarifications_type;
ALTER TABLE clarifications
  ADD CONSTRAINT chk_clarifications_type
  CHECK (issue_type IN ('technical', 'commercial', 'scope_gap', 'price_check', 'design_verify', 'owner_decision'));

-- 4. Documents: Cross-Project Supplier Qualification Archive
ALTER TABLE documents ADD COLUMN doc_scope varchar(32) NOT NULL DEFAULT 'project';
ALTER TABLE documents ADD COLUMN valid_until varchar(32);
ALTER TABLE documents ALTER COLUMN project_id DROP NOT NULL;

ALTER TABLE documents
  ADD CONSTRAINT chk_documents_scope
  CHECK (doc_scope IN ('project', 'supplier_qualification'));

ALTER TABLE documents
  ADD CONSTRAINT chk_documents_scope_target
  CHECK (
    (doc_scope = 'project' AND project_id IS NOT NULL) OR
    (doc_scope = 'supplier_qualification' AND supplier_id IS NOT NULL)
  );

CREATE INDEX idx_documents_sup_qual
  ON documents(supplier_id, doc_scope)
  WHERE doc_scope = 'supplier_qualification';

-- 5. Suppliers Optimistic Lock
ALTER TABLE suppliers ADD COLUMN lock_version integer NOT NULL DEFAULT 1;
ALTER TABLE suppliers ADD CONSTRAINT chk_suppliers_lock_ver CHECK (lock_version >= 1);

-- 6. Upgraded Atomic PL/pgSQL Functions

-- 6.1) v2_cmd_save_item_revision with modelSpec
CREATE OR REPLACE FUNCTION v2_cmd_save_item_revision(p_payload jsonb)
RETURNS jsonb
LANGUAGE plpgsql
AS $$
DECLARE
  v_project_id uuid := (p_payload->>'projectId')::uuid;
  v_item_id uuid := NULLIF(p_payload->>'itemId', '')::uuid;
  v_parent_id uuid := NULLIF(p_payload->>'parentId', '')::uuid;
  v_expected_lock int := NULLIF(p_payload->>'expectedLockVersion', '')::int;
  v_idem_key varchar(128) := NULLIF(p_payload->>'idempotencyKey', '');
  v_payload_hash varchar(64) := NULLIF(p_payload->>'payloadHash', '');
  v_existing_rev record;
  v_next_rev_no int;
  v_rev_id uuid;
  v_cur_parent uuid;
  v_depth int := 0;
  v_doc jsonb;
BEGIN
  IF v_item_id IS NOT NULL AND v_idem_key IS NOT NULL THEN
    SELECT id, revision_no, payload_hash INTO v_existing_rev
    FROM item_requirement_revisions
    WHERE project_item_id = v_item_id AND idempotency_key = v_idem_key;
    IF FOUND THEN
      IF v_payload_hash IS NOT NULL AND v_existing_rev.payload_hash IS NOT NULL
         AND v_existing_rev.payload_hash <> v_payload_hash THEN
        RAISE EXCEPTION 'IDEMPOTENCY_CONFLICT: same idempotencyKey with different payload';
      END IF;
      RETURN jsonb_build_object(
        'ok', true, 'replayed', true, 'itemId', v_item_id,
        'revisionId', v_existing_rev.id, 'revisionNo', v_existing_rev.revision_no
      );
    END IF;
  END IF;

  IF v_parent_id IS NOT NULL AND v_item_id IS NOT NULL THEN
    v_cur_parent := v_parent_id;
    WHILE v_cur_parent IS NOT NULL AND v_depth < 64 LOOP
      IF v_cur_parent = v_item_id THEN
        RAISE EXCEPTION 'PARENT_CYCLE: parentId forms a cycle';
      END IF;
      SELECT parent_id INTO v_cur_parent
      FROM project_items WHERE id = v_cur_parent AND project_id = v_project_id;
      v_depth := v_depth + 1;
    END LOOP;
  END IF;

  IF v_item_id IS NULL THEN
    v_item_id := gen_random_uuid();
    INSERT INTO project_items (
      id, project_id, parent_id, item_code, item_kind, category_path,
      tags_json, sort_order, status, lock_version
    ) VALUES (
      v_item_id,
      v_project_id,
      v_parent_id,
      p_payload->>'itemCode',
      COALESCE(NULLIF(p_payload->>'itemKind', ''), 'demand'),
      NULLIF(p_payload->>'categoryPath', ''),
      COALESCE(p_payload->'tags', '[]'::jsonb),
      COALESCE((p_payload->>'sortOrder')::int, 0),
      COALESCE(NULLIF(p_payload->>'status', ''), 'active'),
      1
    );
    v_next_rev_no := 1;
  ELSE
    UPDATE project_items
    SET
      parent_id = CASE WHEN p_payload ? 'parentId' THEN v_parent_id ELSE parent_id END,
      item_code = COALESCE(NULLIF(p_payload->>'itemCode', ''), item_code),
      item_kind = COALESCE(NULLIF(p_payload->>'itemKind', ''), item_kind),
      category_path = CASE WHEN p_payload ? 'categoryPath' THEN NULLIF(p_payload->>'categoryPath', '') ELSE category_path END,
      tags_json = CASE WHEN p_payload ? 'tags' THEN COALESCE(p_payload->'tags', '[]'::jsonb) ELSE tags_json END,
      sort_order = CASE WHEN p_payload ? 'sortOrder' THEN COALESCE((p_payload->>'sortOrder')::int, 0) ELSE sort_order END,
      status = COALESCE(NULLIF(p_payload->>'status', ''), status),
      lock_version = lock_version + 1
    WHERE id = v_item_id
      AND project_id = v_project_id
      AND (v_expected_lock IS NULL OR lock_version = v_expected_lock);

    IF NOT FOUND THEN
      RAISE EXCEPTION 'LOCK_CONFLICT: project item not found or lock_version mismatch';
    END IF;

    SELECT COALESCE(MAX(revision_no), 0) + 1 INTO v_next_rev_no
    FROM item_requirement_revisions
    WHERE project_item_id = v_item_id;
  END IF;

  v_rev_id := gen_random_uuid();
  INSERT INTO item_requirement_revisions (
    id, project_id, project_item_id, revision_no, name, model_spec,
    quantity_raw, quantity_num, unit, specs_json, operating_conditions,
    source_note, change_reason, idempotency_key, payload_hash
  ) VALUES (
    v_rev_id,
    v_project_id,
    v_item_id,
    v_next_rev_no,
    p_payload->>'name',
    NULLIF(p_payload->>'modelSpec', ''),
    CASE WHEN p_payload ? 'quantityRaw' THEN p_payload->>'quantityRaw' ELSE NULL END,
    NULLIF(p_payload->>'quantityNum', '')::numeric,
    NULLIF(p_payload->>'unit', ''),
    COALESCE(p_payload->'specs', '[]'::jsonb),
    NULLIF(p_payload->>'operatingConditions', ''),
    NULLIF(p_payload->>'sourceNote', ''),
    NULLIF(p_payload->>'changeReason', ''),
    v_idem_key,
    v_payload_hash
  );

  UPDATE project_items
  SET current_revision_id = v_rev_id
  WHERE id = v_item_id AND project_id = v_project_id;

  IF p_payload ? 'documentLinks' AND jsonb_typeof(p_payload->'documentLinks') = 'array' THEN
    FOR v_doc IN SELECT * FROM jsonb_array_elements(p_payload->'documentLinks') LOOP
      INSERT INTO document_links (
        project_id, document_id, link_purposes_json, item_requirement_revision_id
      ) VALUES (
        v_project_id,
        (v_doc->>'documentId')::uuid,
        COALESCE(v_doc->'purposes', '["requirement_spec"]'::jsonb),
        v_rev_id
      );
    END LOOP;
  END IF;

  RETURN jsonb_build_object(
    'ok', true, 'replayed', false, 'itemId', v_item_id,
    'revisionId', v_rev_id, 'revisionNo', v_next_rev_no
  );
END;
$$;

-- 6.2) v2_cmd_publish_proposal_version with deviationLevel + feeBindingMode + requiredWithQuoteLineId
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
  v_mapped_req_with_id uuid;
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

  -- Pass 1: Insert non-included lines with fresh UUIDs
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
        source_document_id, source_page_ref, tech_note, deviation_note, condition_note,
        deviation_level, fee_binding_mode, required_with_quote_line_id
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
        NULLIF(v_line->>'conditionNote', ''),
        COALESCE(NULLIF(v_line->>'deviationLevel', ''), 'normal'),
        COALESCE(NULLIF(v_line->>'feeBindingMode', ''), 'independent'),
        NULL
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

    -- Pass 1B: Remap & link required_with_quote_line_id for mandatory/optional dependent fees
    FOR v_line IN SELECT * FROM jsonb_array_elements(p_payload->'lines')
      WHERE NULLIF(value->>'requiredWithQuoteLineId', '') IS NOT NULL
        AND (value->>'pricingRole') <> 'included_in_line'
    LOOP
      v_line_id := NULLIF(v_id_map->>(v_line->>'id'), '')::uuid;
      v_mapped_req_with_id := COALESCE(
        NULLIF(v_id_map->>(v_line->>'requiredWithQuoteLineId'), '')::uuid,
        NULLIF(v_line->>'requiredWithQuoteLineId', '')::uuid
      );
      IF v_line_id IS NOT NULL AND v_mapped_req_with_id IS NOT NULL
         AND v_mapped_req_with_id = ANY(v_all_line_ids)
         AND v_mapped_req_with_id <> v_line_id THEN
        UPDATE quote_lines
        SET required_with_quote_line_id = v_mapped_req_with_id
        WHERE id = v_line_id AND proposal_version_id = v_ver_id;
      END IF;
    END LOOP;

    -- Pass 2: Insert included_in_line strictly targeting Pass-1 direct carrier lines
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
        source_document_id, source_page_ref, tech_note, deviation_note, condition_note,
        deviation_level, fee_binding_mode, required_with_quote_line_id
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
        NULLIF(v_line->>'conditionNote', ''),
        COALESCE(NULLIF(v_line->>'deviationLevel', ''), 'normal'),
        'independent',
        NULL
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

  UPDATE supplier_proposals
  SET
    latest_version_id = CASE WHEN v_sup_ver_no >= v_max_sup_ver THEN v_ver_id ELSE latest_version_id END,
    draft_payload_json = CASE WHEN COALESCE((p_payload->>'clearDraft')::boolean, true) THEN NULL ELSE draft_payload_json END
  WHERE id = v_proposal_id;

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

-- 6.3) v2_cmd_resolve_clarification with ALREADY_RESOLVED guard (prevents double-click 500!)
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

  IF v_clar.status IN ('resolved', 'accepted_deviation') AND v_status IN ('resolved', 'accepted_deviation') THEN
    RAISE EXCEPTION 'ALREADY_RESOLVED: clarification is already closed';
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

-- 6.4) v2_cmd_delete_project updated to clear required_with_quote_line_id first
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

  UPDATE quote_lines
  SET required_with_quote_line_id = NULL
  WHERE project_id = p_project_id;

  DELETE FROM command_receipts WHERE project_id = p_project_id;
  DELETE FROM comparison_scenarios WHERE project_id = p_project_id;
  DELETE FROM review_records WHERE project_id = p_project_id;
  DELETE FROM clarification_refs WHERE project_id = p_project_id;
  DELETE FROM clarifications WHERE project_id = p_project_id;
  DELETE FROM document_links WHERE project_id = p_project_id;
  DELETE FROM quote_line_items WHERE project_id = p_project_id;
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
