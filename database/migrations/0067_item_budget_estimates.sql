-- 0067_item_budget_estimates.sql
-- 项目设备内部参考估价占位表（供比价全景预算台填报未报价/满表预算参考，与厂家实报严格隔离）
-- 严格遵守：无 DO $$ 匿名块；PostgreSQL 表级 RLS 物理隔离无看价权角色；单事务函数执行读写。

CREATE TABLE IF NOT EXISTS item_budget_estimates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  project_item_id uuid NOT NULL,
  estimate_minor bigint NOT NULL CHECK (estimate_minor >= 0),
  currency varchar(12) NOT NULL DEFAULT 'CNY',
  minor_unit integer NOT NULL DEFAULT 2 CHECK (minor_unit >= 0 AND minor_unit <= 4),
  note text,
  updated_by text,
  _created_at timestamptz(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  _updated_at timestamptz(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT fk_item_budget_estimates_item
    FOREIGN KEY (project_item_id, project_id)
    REFERENCES project_items(id, project_id)
    ON DELETE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_item_budget_estimates_proj_item
  ON item_budget_estimates(project_id, project_item_id);

CREATE INDEX IF NOT EXISTS idx_item_budget_estimates_proj
  ON item_budget_estimates(project_id);

ALTER TABLE item_budget_estimates ENABLE ROW LEVEL SECURITY;
ALTER TABLE item_budget_estimates FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS rls_service_all ON item_budget_estimates;
DROP POLICY IF EXISTS rls_auth_select ON item_budget_estimates;
DROP POLICY IF EXISTS rls_auth_insert ON item_budget_estimates;
DROP POLICY IF EXISTS rls_auth_update ON item_budget_estimates;
DROP POLICY IF EXISTS rls_auth_delete ON item_budget_estimates;

CREATE POLICY rls_service_all ON item_budget_estimates
  FOR ALL TO service_role_workspace_your_app_schema
  USING (true)
  WITH CHECK (true);

CREATE POLICY rls_auth_select ON item_budget_estimates
  FOR SELECT TO authenticated_workspace_your_app_schema
  USING (v2_rls_can_view_price(project_id));

CREATE POLICY rls_auth_insert ON item_budget_estimates
  FOR INSERT TO authenticated_workspace_your_app_schema
  WITH CHECK (v2_rls_can_write_price(project_id));

CREATE POLICY rls_auth_update ON item_budget_estimates
  FOR UPDATE TO authenticated_workspace_your_app_schema
  USING (v2_rls_can_write_price(project_id))
  WITH CHECK (v2_rls_can_write_price(project_id));

CREATE POLICY rls_auth_delete ON item_budget_estimates
  FOR DELETE TO authenticated_workspace_your_app_schema
  USING (v2_rls_can_write_price(project_id));

CREATE OR REPLACE FUNCTION v2_qry_budget_estimates(
  p_project_id uuid,
  p_user_id text
)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = workspace_your_app_schema, pg_catalog, pg_temp
AS $$
DECLARE
  v_access jsonb;
  v_can_view_price boolean;
BEGIN
  v_access := v2_resolve_project_access(p_project_id, p_user_id);
  IF v_access IS NULL THEN
    RETURN jsonb_build_object('notFound', true);
  END IF;
  v_can_view_price := COALESCE((v_access->>'canViewPrice')::boolean, false);
  IF NOT v_can_view_price THEN
    RETURN jsonb_build_object('access', v_access, 'items', '[]'::jsonb);
  END IF;

  RETURN jsonb_build_object(
    'access', v_access,
    'items', COALESCE((
      SELECT jsonb_agg(
        jsonb_build_object(
          'id', e.id,
          'projectId', e.project_id,
          'projectItemId', e.project_item_id,
          'estimateMinor', e.estimate_minor::text,
          'currency', e.currency,
          'minorUnit', e.minor_unit,
          'note', e.note,
          'updatedBy', e.updated_by,
          'updatedAt', e._updated_at
        ) ORDER BY e._updated_at DESC
      )
      FROM item_budget_estimates e
      WHERE e.project_id = p_project_id
    ), '[]'::jsonb)
  );
END;
$$;

CREATE OR REPLACE FUNCTION v2_cmd_upsert_budget_estimate(p_payload jsonb)
RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER
SET search_path = workspace_your_app_schema, pg_catalog, pg_temp
AS $$
DECLARE
  v_project_id uuid := (p_payload->>'projectId')::uuid;
  v_item_id uuid := (p_payload->>'projectItemId')::uuid;
  v_estimate_minor bigint := (p_payload->>'estimateMinor')::bigint;
  v_currency varchar(12) := COALESCE(NULLIF(BTRIM(p_payload->>'currency'), ''), 'CNY');
  v_minor_unit integer := COALESCE((p_payload->>'minorUnit')::integer, 2);
  v_note text := NULLIF(BTRIM(COALESCE(p_payload->>'note', '')), '');
  v_actor text := NULLIF(BTRIM(COALESCE(p_payload->>'actorId', '')), '');
  v_item_kind varchar(16);
  v_row item_budget_estimates%ROWTYPE;
BEGIN
  IF v_estimate_minor IS NULL OR v_estimate_minor < 0 THEN
    RAISE EXCEPTION 'VALIDATION:参考估价金额不能为负数';
  END IF;
  IF v_minor_unit < 0 OR v_minor_unit > 4 THEN
    RAISE EXCEPTION 'VALIDATION:币种小数位必须在 0 到 4 之间';
  END IF;

  SELECT item_kind INTO v_item_kind
  FROM project_items
  WHERE id = v_item_id AND project_id = v_project_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_FOUND:目标设备条目不存在于当前项目';
  END IF;
  IF v_item_kind <> 'demand' THEN
    RAISE EXCEPTION 'VALIDATION:仅具体采购设备项可填写参考估价';
  END IF;

  INSERT INTO item_budget_estimates (
    project_id, project_item_id, estimate_minor, currency, minor_unit, note, updated_by, _updated_at
  )
  VALUES (
    v_project_id, v_item_id, v_estimate_minor, UPPER(v_currency), v_minor_unit, v_note, v_actor, CURRENT_TIMESTAMP
  )
  ON CONFLICT (project_id, project_item_id)
  DO UPDATE SET
    estimate_minor = EXCLUDED.estimate_minor,
    currency = EXCLUDED.currency,
    minor_unit = EXCLUDED.minor_unit,
    note = EXCLUDED.note,
    updated_by = EXCLUDED.updated_by,
    _updated_at = CURRENT_TIMESTAMP
  RETURNING * INTO v_row;

  RETURN jsonb_build_object(
    'id', v_row.id,
    'projectId', v_row.project_id,
    'projectItemId', v_row.project_item_id,
    'estimateMinor', v_row.estimate_minor::text,
    'currency', v_row.currency,
    'minorUnit', v_row.minor_unit,
    'note', v_row.note,
    'updatedBy', v_row.updated_by,
    'updatedAt', v_row._updated_at
  );
END;
$$;

CREATE OR REPLACE FUNCTION v2_cmd_delete_budget_estimate(p_payload jsonb)
RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER
SET search_path = workspace_your_app_schema, pg_catalog, pg_temp
AS $$
DECLARE
  v_project_id uuid := (p_payload->>'projectId')::uuid;
  v_item_id uuid := (p_payload->>'projectItemId')::uuid;
  v_deleted integer := 0;
BEGIN
  DELETE FROM item_budget_estimates
  WHERE project_id = v_project_id AND project_item_id = v_item_id;
  GET DIAGNOSTICS v_deleted = ROW_COUNT;

  RETURN jsonb_build_object('deleted', v_deleted > 0);
END;
$$;
