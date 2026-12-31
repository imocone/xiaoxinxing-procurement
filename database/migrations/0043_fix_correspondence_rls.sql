-- 0043: 放行受信任服务调用方（service_role / miaoda_cli_*）通过 correspondence 的限制性看价 RLS 策略，
-- 同时对真实 authenticated_workspace_your_app_schema 成员继续严格强制 target_proposal_id 行的看价与写价隔离。
DROP POLICY IF EXISTS update_price_read ON correspondence;
DROP POLICY IF EXISTS update_price_insert ON correspondence;
DROP POLICY IF EXISTS update_price_update ON correspondence;
DROP POLICY IF EXISTS update_price_delete ON correspondence;

CREATE POLICY update_price_read ON correspondence AS RESTRICTIVE FOR SELECT TO authenticated_workspace_your_app_schema
  USING (v2_rls_is_trusted_service_caller() OR target_proposal_id IS NULL OR v2_rls_can_view_price(project_id));
CREATE POLICY update_price_insert ON correspondence AS RESTRICTIVE FOR INSERT TO authenticated_workspace_your_app_schema
  WITH CHECK (v2_rls_is_trusted_service_caller() OR target_proposal_id IS NULL OR v2_rls_can_write_price(project_id));
CREATE POLICY update_price_update ON correspondence AS RESTRICTIVE FOR UPDATE TO authenticated_workspace_your_app_schema
  USING (v2_rls_is_trusted_service_caller() OR target_proposal_id IS NULL OR v2_rls_can_write_price(project_id))
  WITH CHECK (v2_rls_is_trusted_service_caller() OR target_proposal_id IS NULL OR v2_rls_can_write_price(project_id));
CREATE POLICY update_price_delete ON correspondence AS RESTRICTIVE FOR DELETE TO authenticated_workspace_your_app_schema
  USING (v2_rls_is_trusted_service_caller() OR target_proposal_id IS NULL OR v2_rls_is_owner(project_id));
