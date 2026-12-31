-- Project access comes only from explicit membership. The supplier registry
-- persists independently of all projects. Only provision maintainers administratively.
CREATE TABLE IF NOT EXISTS supplier_maintainers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id varchar(128) NOT NULL UNIQUE CHECK (btrim(user_id) NOT IN ('', 'anonymous'))
);
ALTER TABLE supplier_maintainers ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS service_role_bypass_policy ON supplier_maintainers;
CREATE POLICY service_role_bypass_policy ON supplier_maintainers FOR ALL TO service_role_workspace_your_app_schema USING (true);
DROP POLICY IF EXISTS authenticated_select_policy ON supplier_maintainers;
CREATE POLICY authenticated_select_policy ON supplier_maintainers FOR SELECT TO authenticated_workspace_your_app_schema
  USING (user_id = current_setting('app.user_id', true));

ALTER TABLE project_members ALTER COLUMN role SET DEFAULT 'viewer';
ALTER TABLE project_members ALTER COLUMN can_view_price SET DEFAULT false;
CREATE INDEX IF NOT EXISTS idx_member_user_project ON project_members (user_id,project_id);

-- A later file association must have the same protection as registration.
CREATE OR REPLACE FUNCTION v2_protect_price_document()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER AS $$
BEGIN
  IF NEW.proposal_version_id IS NOT NULL OR NEW.link_purposes_json ? 'quote' THEN
    UPDATE documents SET contains_price = true
      WHERE project_id=NEW.project_id AND id=NEW.document_id AND NOT contains_price;
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS trg_protect_price_document ON document_links;
CREATE TRIGGER trg_protect_price_document AFTER INSERT OR UPDATE ON document_links
  FOR EACH ROW EXECUTE FUNCTION v2_protect_price_document();
UPDATE documents d SET contains_price=true WHERE NOT d.contains_price AND EXISTS (
  SELECT 1 FROM document_links l WHERE l.document_id=d.id
  AND (l.proposal_version_id IS NOT NULL OR l.link_purposes_json ? 'quote')
);

CREATE OR REPLACE FUNCTION v2_resolve_project_access(p_project_id uuid, p_user_id text)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY INVOKER
AS $$
  SELECT jsonb_build_object(
    'projectId', p.id,
    'ownerUserId', p.owner_user_id,
    'role', pm.role,
    'canViewPrice', pm.can_view_price
  )
  FROM projects p
  JOIN project_members pm
    ON pm.project_id = p.id AND pm.user_id = p_user_id
  WHERE p.id = p_project_id AND btrim(p_user_id) NOT IN ('', 'anonymous')
    AND pm.role IN ('owner','editor','viewer')
  LIMIT 1;
$$;

DROP FUNCTION IF EXISTS v2_qry_projects_list();
CREATE OR REPLACE FUNCTION v2_qry_projects_list(p_user_id text)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY INVOKER
AS $$
  SELECT COALESCE(
    jsonb_agg(
      jsonb_build_object(
        'id', p.id,
        'code', p.code,
        'name', p.name,
        'description', CASE WHEN pm.can_view_price THEN p.description ELSE NULL END,
        'canDelete', pm.role='owner',
        'defaultCurrency', p.default_currency,
        'status', p.status,
        'ownerUserId', p.owner_user_id,
        'ownerName', p.owner_name,
        'lockVersion', p.lock_version,
        'createdAt', p._created_at,
        'updatedAt', p._updated_at,
        'itemCount', COALESCE(ic.cnt, 0),
        'invitationCount', COALESCE(ivc.cnt, 0)
      ) ORDER BY p._created_at DESC
    ),
    '[]'::jsonb
  )
  FROM projects p
  JOIN project_members pm ON pm.project_id=p.id AND pm.user_id=p_user_id
    AND btrim(p_user_id) NOT IN ('','anonymous')
  LEFT JOIN (
    SELECT project_id, COUNT(*)::int AS cnt FROM project_items GROUP BY project_id
  ) ic ON ic.project_id = p.id
  LEFT JOIN (
    SELECT project_id, COUNT(*)::int AS cnt FROM rfq_invitations GROUP BY project_id
  ) ivc ON ivc.project_id = p.id;
$$;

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
                            WHERE newer.predecessor_invitation_id=inv.id)),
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
