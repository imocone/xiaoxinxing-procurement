-- ============================================================================
-- Migration 0004: Audit Hardening — Atomic Packaging & Supplier Qual Idempotency
-- PostgreSQL 17.5 (Miaoda / Lark aPaaS Fullstack - NO DO $$ blocks!)
--   1) Unique partial index for supplier_qualification upload_request_id idempotency
--   2) Atomic PL/pgSQL v2_cmd_create_package (prevents orphan empty packages on conflict)
--   3) Atomic PL/pgSQL v2_cmd_update_package_items (check-before-delete + rollback-safe)
-- ============================================================================

-- 1. Supplier qualification upload idempotency index (project_id is NULL for qualifications)
CREATE UNIQUE INDEX IF NOT EXISTS uq_documents_sup_qual_upload_req
  ON documents(supplier_id, upload_request_id)
  WHERE doc_scope = 'supplier_qualification' AND upload_request_id IS NOT NULL;

-- 2. Atomic Create Package + Package Items
CREATE OR REPLACE FUNCTION v2_cmd_create_package(p_payload jsonb)
RETURNS jsonb
LANGUAGE plpgsql
AS $$
DECLARE
  v_project_id uuid := (p_payload->>'projectId')::uuid;
  v_plan_id uuid := (p_payload->>'planId')::uuid;
  v_code varchar(64) := TRIM(COALESCE(p_payload->>'code', ''));
  v_name varchar(160) := TRIM(COALESCE(p_payload->>'name', ''));
  v_owner_user_id varchar(128) := NULLIF(TRIM(COALESCE(p_payload->>'ownerUserId', '')), '');
  v_owner_name varchar(120) := NULLIF(TRIM(COALESCE(p_payload->>'ownerName', '')), '');
  v_target_due varchar(32) := NULLIF(TRIM(COALESCE(p_payload->>'targetDueDate', '')), '');
  v_notes text := NULLIF(TRIM(COALESCE(p_payload->>'notes', '')), '');
  v_item_ids uuid[] := ARRAY[]::uuid[];
  v_valid_count int := 0;
  v_conflict_count int := 0;
  v_pkg_id uuid;
  v_sort_order int := 0;
  v_item_id uuid;
  v_idx int := 0;
BEGIN
  IF v_code = '' OR v_name = '' THEN
    RAISE EXCEPTION 'INVALID_PACKAGE: 采购包编号与名称不能为空';
  END IF;

  -- Lock parent package plan to serialize concurrent package edits within same plan
  PERFORM 1 FROM package_plans
  WHERE id = v_plan_id AND project_id = v_project_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_FOUND: 分包方案不存在';
  END IF;

  IF p_payload ? 'itemIds' AND jsonb_typeof(p_payload->'itemIds') = 'array' THEN
    SELECT COALESCE(array_agg(dedup.item_id ORDER BY dedup.first_ord), ARRAY[]::uuid[])
    INTO v_item_ids
    FROM (
      SELECT elem::uuid AS item_id, MIN(ord) AS first_ord
      FROM jsonb_array_elements_text(p_payload->'itemIds') WITH ORDINALITY AS t(elem, ord)
      WHERE NULLIF(TRIM(elem), '') IS NOT NULL
      GROUP BY elem::uuid
    ) AS dedup;
  END IF;

  IF COALESCE(array_length(v_item_ids, 1), 0) > 0 THEN
    SELECT COUNT(*) INTO v_valid_count
    FROM project_items
    WHERE project_id = v_project_id AND id = ANY(v_item_ids);

    IF v_valid_count <> array_length(v_item_ids, 1) THEN
      RAISE EXCEPTION 'INVALID_PACKAGE_ITEMS: 部分所选条目不属于当前项目';
    END IF;

    SELECT COUNT(*) INTO v_conflict_count
    FROM package_items
    WHERE plan_id = v_plan_id AND project_item_id = ANY(v_item_ids);

    IF v_conflict_count > 0 THEN
      RAISE EXCEPTION 'PACKAGE_ITEM_CONFLICT: 同一分包方案内有 % 个条目已归属其他包，请先从原包移出或另建分包方案', v_conflict_count;
    END IF;
  END IF;

  v_pkg_id := gen_random_uuid();
  INSERT INTO packages (
    id, project_id, plan_id, code, name,
    owner_user_id, owner_name, target_due_date, notes
  ) VALUES (
    v_pkg_id, v_project_id, v_plan_id, v_code, v_name,
    v_owner_user_id, v_owner_name, v_target_due, v_notes
  )
  RETURNING sort_order INTO v_sort_order;

  FOREACH v_item_id IN ARRAY v_item_ids LOOP
    INSERT INTO package_items (project_id, plan_id, package_id, project_item_id, sort_order)
    VALUES (v_project_id, v_plan_id, v_pkg_id, v_item_id, v_idx);
    v_idx := v_idx + 1;
  END LOOP;

  RETURN jsonb_build_object(
    'ok', true,
    'id', v_pkg_id,
    'projectId', v_project_id,
    'planId', v_plan_id,
    'code', v_code,
    'name', v_name,
    'ownerUserId', v_owner_user_id,
    'ownerName', v_owner_name,
    'targetDueDate', v_target_due,
    'notes', v_notes,
    'sortOrder', v_sort_order,
    'itemIds', to_jsonb(v_item_ids)
  );
END;
$$;

-- 3. Atomic Update Package Items (check conflicts BEFORE delete, full rollback on error)
CREATE OR REPLACE FUNCTION v2_cmd_update_package_items(p_payload jsonb)
RETURNS jsonb
LANGUAGE plpgsql
AS $$
DECLARE
  v_project_id uuid := (p_payload->>'projectId')::uuid;
  v_package_id uuid := (p_payload->>'packageId')::uuid;
  v_pkg record;
  v_item_ids uuid[] := ARRAY[]::uuid[];
  v_valid_count int := 0;
  v_conflict_count int := 0;
  v_item_id uuid;
  v_idx int := 0;
BEGIN
  SELECT plan_id INTO v_pkg
  FROM packages
  WHERE id = v_package_id AND project_id = v_project_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_FOUND: 采购包不存在';
  END IF;

  -- Lock parent plan FIRST, then package row (consistent parent->child lock order prevents deadlocks)
  PERFORM 1 FROM package_plans
  WHERE id = v_pkg.plan_id AND project_id = v_project_id
  FOR UPDATE;

  SELECT * INTO v_pkg
  FROM packages
  WHERE id = v_package_id AND project_id = v_project_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_FOUND: 采购包不存在';
  END IF;

  IF p_payload ? 'itemIds' AND jsonb_typeof(p_payload->'itemIds') = 'array' THEN
    SELECT COALESCE(array_agg(dedup.item_id ORDER BY dedup.first_ord), ARRAY[]::uuid[])
    INTO v_item_ids
    FROM (
      SELECT elem::uuid AS item_id, MIN(ord) AS first_ord
      FROM jsonb_array_elements_text(p_payload->'itemIds') WITH ORDINALITY AS t(elem, ord)
      WHERE NULLIF(TRIM(elem), '') IS NOT NULL
      GROUP BY elem::uuid
    ) AS dedup;
  END IF;

  IF COALESCE(array_length(v_item_ids, 1), 0) > 0 THEN
    SELECT COUNT(*) INTO v_valid_count
    FROM project_items
    WHERE project_id = v_project_id AND id = ANY(v_item_ids);

    IF v_valid_count <> array_length(v_item_ids, 1) THEN
      RAISE EXCEPTION 'INVALID_PACKAGE_ITEMS: 部分所选条目不属于当前项目';
    END IF;

    SELECT COUNT(*) INTO v_conflict_count
    FROM package_items
    WHERE plan_id = v_pkg.plan_id
      AND package_id <> v_package_id
      AND project_item_id = ANY(v_item_ids);

    IF v_conflict_count > 0 THEN
      RAISE EXCEPTION 'PACKAGE_ITEM_CONFLICT: 同一分包方案内有 % 个条目已归属其他包，请先从原包移出或另建分包方案', v_conflict_count;
    END IF;
  END IF;

  DELETE FROM package_items
  WHERE package_id = v_package_id AND project_id = v_project_id;

  FOREACH v_item_id IN ARRAY v_item_ids LOOP
    INSERT INTO package_items (project_id, plan_id, package_id, project_item_id, sort_order)
    VALUES (v_project_id, v_pkg.plan_id, v_package_id, v_item_id, v_idx);
    v_idx := v_idx + 1;
  END LOOP;

  RETURN jsonb_build_object(
    'ok', true,
    'id', v_pkg.id,
    'projectId', v_pkg.project_id,
    'planId', v_pkg.plan_id,
    'code', v_pkg.code,
    'name', v_pkg.name,
    'ownerUserId', v_pkg.owner_user_id,
    'ownerName', v_pkg.owner_name,
    'targetDueDate', v_pkg.target_due_date,
    'notes', v_pkg.notes,
    'sortOrder', v_pkg.sort_order,
    'itemIds', to_jsonb(v_item_ids)
  );
END;
$$;
