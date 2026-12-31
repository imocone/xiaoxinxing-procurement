-- 0058: 极简四身份权限体系（管理员 / 操作员 / 仅查看(可看价格) / 仅查看(不看价格)）
-- 1) 管理员全局穿透（支持妙搭平台 admin 角色与 supplier_maintainers 同步）+ 外部联系人拦截
-- 2) 不看价格查看员实现「除价格外其他都一样」：原表继续严格 RLS 防直查泄价，
--    不含价 Word 技术协议 review_previews 放行，读模型函数 SECURITY DEFINER 在数据库层精准剥离价格/商务价款/含价原件
-- 3) 管理员专属项目成员管理与管理员同步原子函数
-- Forward-only, no DO $$ blocks, every SECURITY DEFINER sets search_path with pg_temp last.

-- ============================================================================
-- 1. 身份与管理员判定函数（拦截 _externalUser，支持 app.role_ids 含 admin）
-- ============================================================================

CREATE OR REPLACE FUNCTION v2_rls_uid()
RETURNS text
LANGUAGE sql STABLE AS $$
  SELECT CASE
    WHEN COALESCE(NULLIF(BTRIM(current_setting('role', true)), ''), '') ~ '^anon($|_)'
      OR session_user ~ '^anon($|_)'
    THEN NULL
    WHEN COALESCE(NULLIF(BTRIM(current_setting('app.user_type', true)), ''), '') = '_externalUser'
    THEN NULL
    WHEN NULLIF(BTRIM(COALESCE(current_setting('app.user_id', true), '')), '') IN ('anonymous') THEN NULL
    ELSE NULLIF(BTRIM(COALESCE(current_setting('app.user_id', true), '')), '')
  END
$$;

CREATE OR REPLACE FUNCTION v2_rls_is_admin()
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = workspace_your_app_schema, pg_catalog, pg_temp
AS $$
  SELECT v2_rls_uid() IS NOT NULL AND (
    'admin' = ANY(string_to_array(COALESCE(current_setting('app.role_ids', true), ''), ','))
    OR EXISTS (SELECT 1 FROM supplier_maintainers sm WHERE sm.user_id = v2_rls_uid())
  )
$$;

CREATE OR REPLACE FUNCTION v2_rls_is_admin_uid(p_uid text)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = workspace_your_app_schema, pg_catalog, pg_temp
AS $$
  SELECT NULLIF(BTRIM(COALESCE(p_uid, '')), '') IS NOT NULL
    AND BTRIM(p_uid) <> 'anonymous'
    AND (
      (p_uid = v2_rls_uid() AND 'admin' = ANY(string_to_array(COALESCE(current_setting('app.role_ids', true), ''), ',')))
      OR EXISTS (SELECT 1 FROM supplier_maintainers sm WHERE sm.user_id = p_uid)
    )
$$;

CREATE OR REPLACE FUNCTION v2_rls_is_supplier_maintainer()
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = workspace_your_app_schema, pg_catalog, pg_temp
AS $$
  SELECT v2_rls_is_admin()
$$;

CREATE OR REPLACE FUNCTION v2_rls_can_create_project()
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = workspace_your_app_schema, pg_catalog, pg_temp
AS $$
  SELECT v2_rls_uid() IS NOT NULL AND (
    v2_rls_is_admin()
    OR NOT EXISTS (SELECT 1 FROM projects)
  )
$$;

CREATE OR REPLACE FUNCTION v2_rls_is_any_project_member()
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = workspace_your_app_schema, pg_catalog, pg_temp
AS $$
  SELECT v2_rls_is_admin() OR (
    v2_rls_uid() IS NOT NULL AND EXISTS (
      SELECT 1 FROM project_members m
      WHERE m.user_id = v2_rls_uid()
        AND m.role IN ('owner', 'editor', 'viewer')
    )
  )
$$;

CREATE OR REPLACE FUNCTION v2_rls_is_member(p_pid uuid)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = workspace_your_app_schema, pg_catalog, pg_temp
AS $$
  SELECT v2_rls_is_admin() OR (
    v2_rls_uid() IS NOT NULL AND EXISTS (
      SELECT 1 FROM project_members m
      WHERE m.project_id = p_pid
        AND m.user_id = v2_rls_uid()
        AND m.role IN ('owner', 'editor', 'viewer')
    )
  )
$$;

CREATE OR REPLACE FUNCTION v2_rls_is_writer(p_pid uuid)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = workspace_your_app_schema, pg_catalog, pg_temp
AS $$
  SELECT v2_rls_is_admin() OR (
    v2_rls_uid() IS NOT NULL AND EXISTS (
      SELECT 1 FROM project_members m
      WHERE m.project_id = p_pid
        AND m.user_id = v2_rls_uid()
        AND m.role IN ('owner', 'editor')
    )
  )
$$;

CREATE OR REPLACE FUNCTION v2_rls_is_owner(p_pid uuid)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = workspace_your_app_schema, pg_catalog, pg_temp
AS $$
  SELECT v2_rls_is_admin() OR (
    v2_rls_uid() IS NOT NULL AND EXISTS (
      SELECT 1 FROM project_members m
      WHERE m.project_id = p_pid
        AND m.user_id = v2_rls_uid()
        AND m.role = 'owner'
    )
  )
$$;

CREATE OR REPLACE FUNCTION v2_rls_can_view_price(p_pid uuid)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = workspace_your_app_schema, pg_catalog, pg_temp
AS $$
  SELECT v2_rls_is_admin() OR (
    v2_rls_uid() IS NOT NULL AND EXISTS (
      SELECT 1 FROM project_members m
      WHERE m.project_id = p_pid
        AND m.user_id = v2_rls_uid()
        AND m.can_view_price = true
        AND m.role IN ('owner', 'editor', 'viewer')
    )
  )
$$;

CREATE OR REPLACE FUNCTION v2_rls_can_write_price(p_pid uuid)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = workspace_your_app_schema, pg_catalog, pg_temp
AS $$
  SELECT v2_rls_is_admin() OR (
    v2_rls_uid() IS NOT NULL AND EXISTS (
      SELECT 1 FROM project_members m
      WHERE m.project_id = p_pid
        AND m.user_id = v2_rls_uid()
        AND m.can_view_price = true
        AND m.role IN ('owner', 'editor')
    )
  )
$$;

CREATE OR REPLACE FUNCTION v2_resolve_project_access(p_project_id uuid, p_user_id text)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = workspace_your_app_schema, pg_catalog, pg_temp
AS $$
DECLARE
  v_uid text;
  v_proj projects%ROWTYPE;
  v_pm project_members%ROWTYPE;
BEGIN
  v_uid := CASE
    WHEN v2_rls_is_trusted_service_caller() THEN NULLIF(BTRIM(COALESCE(p_user_id, '')), '')
    ELSE v2_rls_uid()
  END;
  IF v_uid IS NULL OR v_uid = 'anonymous' THEN
    RETURN NULL;
  END IF;

  SELECT * INTO v_proj FROM projects WHERE id = p_project_id;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  IF v2_rls_is_admin_uid(v_uid) THEN
    RETURN jsonb_build_object(
      'projectId', v_proj.id,
      'ownerUserId', v_proj.owner_user_id,
      'role', 'owner',
      'canViewPrice', true,
      'isAdmin', true
    );
  END IF;

  SELECT * INTO v_pm
  FROM project_members
  WHERE project_id = p_project_id
    AND user_id = v_uid
    AND role IN ('owner', 'editor', 'viewer')
  LIMIT 1;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  RETURN jsonb_build_object(
    'projectId', v_proj.id,
    'ownerUserId', v_proj.owner_user_id,
    'role', v_pm.role,
    'canViewPrice', v_pm.can_view_price,
    'isAdmin', false
  );
END;
$$;

-- ============================================================================
-- 2. 不含价 Word 技术协议分页预览 RLS 精准放行（含价文件预览继续锁死）
-- ============================================================================

DROP POLICY IF EXISTS rls_auth_select ON review_previews;
CREATE POLICY rls_auth_select ON review_previews
  FOR SELECT TO authenticated_workspace_your_app_schema
  USING (
    v2_rls_can_view_price(project_id)
    OR (v2_rls_is_member(project_id) AND NOT v2_rls_doc_contains_price(document_id))
  );

-- ============================================================================
-- 3. 统一脱敏读模型（SECURITY DEFINER + 严格身份核验 + 仅剥离价格/商务价款/含价原件）
-- ============================================================================

CREATE OR REPLACE FUNCTION v2_qry_projects_list(p_user_id text)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = workspace_your_app_schema, pg_catalog, pg_temp
AS $$
DECLARE
  v_uid text;
  v_is_admin boolean;
BEGIN
  v_uid := CASE
    WHEN v2_rls_is_trusted_service_caller() THEN NULLIF(BTRIM(COALESCE(p_user_id, '')), '')
    ELSE v2_rls_uid()
  END;
  IF v_uid IS NULL OR v_uid = 'anonymous' THEN
    RETURN '[]'::jsonb;
  END IF;
  v_is_admin := v2_rls_is_admin_uid(v_uid);

  RETURN COALESCE((
    SELECT jsonb_agg(
      jsonb_build_object(
        'id', p.id,
        'code', p.code,
        'evaluationBasis', p.evaluation_basis,
        'name', p.name,
        'description', p.description,
        'myRole', CASE WHEN v_is_admin THEN 'owner' ELSE pm.role END,
        'canWrite', CASE WHEN v_is_admin THEN true ELSE pm.role IN ('owner', 'editor') END,
        'canViewPrice', CASE WHEN v_is_admin THEN true ELSE pm.can_view_price END,
        'canManageMembers', v_is_admin,
        'canDelete', CASE WHEN v_is_admin THEN true ELSE pm.role = 'owner' END,
        'defaultCurrency', p.default_currency,
        'status', p.status,
        'ownerUserId', p.owner_user_id,
        'ownerName', p.owner_name,
        'lockVersion', p.lock_version,
        'activeListVersionNo', COALESCE(p.active_list_version_no, 1),
        'createdAt', p._created_at,
        'updatedAt', p._updated_at,
        'itemCount', COALESCE(ic.cnt, 0),
        'invitationCount', COALESCE(ivc.cnt, 0)
      ) ORDER BY p._created_at DESC
    )
    FROM projects p
    LEFT JOIN project_members pm ON pm.project_id = p.id AND pm.user_id = v_uid
    LEFT JOIN (
      SELECT project_id, COUNT(*)::int AS cnt FROM project_items GROUP BY project_id
    ) ic ON ic.project_id = p.id
    LEFT JOIN (
      SELECT project_id, COUNT(*)::int AS cnt FROM rfq_invitations GROUP BY project_id
    ) ivc ON ivc.project_id = p.id
    WHERE v_is_admin OR (pm.id IS NOT NULL AND pm.role IN ('owner', 'editor', 'viewer'))
  ), '[]'::jsonb);
END;
$$;

CREATE OR REPLACE FUNCTION v2_qry_overview_bundle(p_project_id uuid, p_user_id text)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = workspace_your_app_schema, pg_catalog, pg_temp
AS $$
DECLARE
  v_access jsonb;
  v_can_view_price boolean;
  v_proj projects%ROWTYPE;
BEGIN
  v_access := v2_resolve_project_access(p_project_id, p_user_id);
  IF v_access IS NULL THEN
    RETURN jsonb_build_object('notFound', true);
  END IF;
  v_can_view_price := COALESCE((v_access->>'canViewPrice')::boolean, false);

  SELECT * INTO v_proj FROM projects WHERE id = p_project_id;

  RETURN jsonb_build_object(
    'access', v_access,
    'project', jsonb_build_object(
      'id', v_proj.id,
      'code', v_proj.code,
      'name', v_proj.name
    ),
    'activeDemandItemIds', COALESCE((
      SELECT jsonb_agg(id)
      FROM project_items
      WHERE project_id = p_project_id AND status = 'active' AND item_kind = 'demand'
    ), '[]'::jsonb),
    'activeMainDemandItemCount', (
      SELECT COUNT(*)::int
      FROM project_items pi
      WHERE pi.project_id = p_project_id
        AND pi.status = 'active'
        AND pi.item_kind = 'demand'
        AND pi.item_role = 'main'
    ),
    'activeSubDemandItemCount', (
      SELECT COUNT(*)::int
      FROM project_items pi
      WHERE pi.project_id = p_project_id
        AND pi.status = 'active'
        AND pi.item_kind = 'demand'
        AND pi.item_role = 'accessory'
    ),
    'activeGroupItemCount', (
      SELECT COUNT(*)::int
      FROM project_items
      WHERE project_id = p_project_id AND status = 'active' AND item_kind = 'group'
    ),
    'invitations', COALESCE((
      SELECT jsonb_agg(
        jsonb_build_object(
          'id', inv.id,
          'roundId', inv.round_id,
          'eventKey', COALESCE(r.event_key, ''),
          'roundTitle', COALESCE(r.title, ''),
          'roundNo', COALESCE(r.round_no, 1),
          'supplierId', inv.supplier_id,
          'supplierCode', COALESCE(s.code, ''),
          'supplierName', COALESCE(s.name, ''),
          'supplierShortName', s.short_name,
          'ownerName', inv.owner_name,
          'dueDate', inv.due_date,
          'status', inv.status,
          'currentScopeCorrespondenceId', inv.current_scope_correspondence_id,
          'currentScopeItemCount', COALESCE(sc.cnt, 0),
          'pendingDraftCount', COALESCE(pc.cnt, 0),
          'nextActionNote', inv.next_action_note,
          'nextActionOwner', inv.next_action_owner
        ) ORDER BY inv._created_at DESC
      )
      FROM rfq_invitations inv
      LEFT JOIN rfq_rounds r ON r.id = inv.round_id
      LEFT JOIN suppliers s ON s.id = inv.supplier_id
      LEFT JOIN (
        SELECT correspondence_id, COUNT(*)::int AS cnt
        FROM scope_items WHERE project_id = p_project_id
        GROUP BY correspondence_id
      ) sc ON sc.correspondence_id = inv.current_scope_correspondence_id
      LEFT JOIN (
        SELECT invitation_id, COUNT(*)::int AS cnt
        FROM correspondence
        WHERE project_id = p_project_id AND delivery_status = 'pending_notify'
        GROUP BY invitation_id
      ) pc ON pc.invitation_id = inv.id
      WHERE inv.project_id = p_project_id
    ), '[]'::jsonb),
    'activeScopeRows', COALESCE((
      SELECT jsonb_agg(
        jsonb_build_object(
          'correspondenceId', si.correspondence_id,
          'projectItemId', si.project_item_id,
          'sourcePackageName', si.source_package_name
        )
      )
      FROM scope_items si
      WHERE si.project_id = p_project_id
        AND si.correspondence_id IN (
          SELECT current_scope_correspondence_id
          FROM rfq_invitations
          WHERE project_id = p_project_id AND current_scope_correspondence_id IS NOT NULL
        )
    ), '[]'::jsonb),
    'inboundStats', COALESCE((
      SELECT jsonb_agg(
        jsonb_build_object(
          'invitationId', t.invitation_id,
          'hasInboundAttachments', t.has_att,
          'latestInboundAt', t.latest_at
        )
      )
      FROM (
        SELECT
          c.invitation_id,
          BOOL_OR(
            v2_internal_correspondence_has_docs(p_project_id, c.id)
            OR c.event_type = 'inbound_files'
          ) AS has_att,
          MAX(COALESCE(c.occurred_at, c._created_at)) AS latest_at
        FROM correspondence c
        WHERE c.project_id = p_project_id AND c.direction = 'inbound' AND c.delivery_status = 'received'
        GROUP BY c.invitation_id
      ) t
    ), '[]'::jsonb),
    'proposals', v2_internal_project_proposal_meta(p_project_id),
    'versions', v2_internal_project_version_completeness(p_project_id),
    'reviews', COALESCE((
      SELECT jsonb_agg(
        jsonb_build_object(
          'proposalVersionId', rv.proposal_version_id,
          'reviewType', rv.review_type,
          'verdict', rv.verdict
        ) ORDER BY rv.reviewed_at DESC
      )
      FROM review_records rv
      WHERE rv.project_id = p_project_id AND rv.review_type = 'technical_acceptability'
    ), '[]'::jsonb),
    'openClarByInv', COALESCE((
      SELECT jsonb_agg(jsonb_build_object('invitationId', invitation_id, 'cnt', cnt))
      FROM (
        SELECT invitation_id, COUNT(*)::int AS cnt
        FROM clarifications
        WHERE project_id = p_project_id
          AND invitation_id IS NOT NULL
          AND status NOT IN ('resolved', 'accepted_deviation')
          AND (v_can_view_price OR issue_type NOT IN ('price_check', 'commercial'))
        GROUP BY invitation_id
      ) t
    ), '[]'::jsonb),
    'projectLevelOpenClars', (
      SELECT COUNT(*)::int
      FROM clarifications
      WHERE project_id = p_project_id
        AND invitation_id IS NULL
        AND status NOT IN ('resolved', 'accepted_deviation')
        AND (v_can_view_price OR issue_type NOT IN ('price_check', 'commercial'))
    ),
    'validScenarioCount', CASE WHEN v_can_view_price THEN (
      SELECT COUNT(*)::int
      FROM comparison_scenarios
      WHERE project_id = p_project_id AND is_combination_valid = true
    ) ELSE 0 END,
    'projectSuppliers', COALESCE((
      SELECT jsonb_agg(jsonb_build_object('supplierId', supplier_id, 'participationStatus', participation_status))
      FROM project_suppliers WHERE project_id = p_project_id
    ), '[]'::jsonb),
    'eventSuppliers', COALESCE((
      SELECT jsonb_agg(jsonb_build_object('eventKey', event_key, 'supplierId', supplier_id, 'stage', stage))
      FROM rfq_event_suppliers WHERE project_id = p_project_id
    ), '[]'::jsonb),
    'plans', COALESCE((
      SELECT jsonb_agg(jsonb_build_object('id', id, 'name', name))
      FROM package_plans WHERE project_id = p_project_id
    ), '[]'::jsonb),
    'packages', COALESCE((
      SELECT jsonb_agg(
        jsonb_build_object(
          'id', id,
          'planId', plan_id,
          'code', code,
          'name', name,
          'ownerName', owner_name,
          'targetDueDate', target_due_date
        ) ORDER BY sort_order ASC, code ASC
      )
      FROM packages WHERE project_id = p_project_id
    ), '[]'::jsonb),
    'packageItems', COALESCE((
      SELECT jsonb_agg(jsonb_build_object('packageId', package_id, 'projectItemId', project_item_id))
      FROM package_items WHERE project_id = p_project_id
    ), '[]'::jsonb)
  );
END;
$$;

CREATE OR REPLACE FUNCTION v2_qry_workbench_tree(p_project_id uuid, p_user_id text)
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

  RETURN jsonb_build_object(
    'access', v_access,
    'projectSuppliers', COALESCE((
      SELECT jsonb_agg(
        jsonb_build_object(
          'id', ps.id,
          'projectId', ps.project_id,
          'supplierId', ps.supplier_id,
          'supplierCode', COALESCE(s.code, ''),
          'supplierName', COALESCE(s.name, ''),
          'supplierShortName', s.short_name,
          'participationStatus', ps.participation_status,
          'statusReason', ps.status_reason,
          'statusChangedBy', ps.status_changed_by,
          'statusChangedAt', ps.status_changed_at,
          'ownerUserId', ps.owner_user_id,
          'ownerName', ps.owner_name,
          'notes', ps.notes,
          'sortOrder', ps.sort_order,
          'lockVersion', ps.lock_version
        ) ORDER BY ps.sort_order ASC, ps._created_at ASC
      )
      FROM project_suppliers ps
      LEFT JOIN suppliers s ON s.id = ps.supplier_id
      WHERE ps.project_id = p_project_id
    ), '[]'::jsonb),

    'eventSuppliers', COALESCE((
      SELECT jsonb_agg(
        jsonb_build_object(
          'id', es.id,
          'projectId', es.project_id,
          'eventKey', es.event_key,
          'supplierId', es.supplier_id,
          'stage', es.stage,
          'eliminatedReason', es.eliminated_reason,
          'stageChangedBy', es.stage_changed_by,
          'stageChangedAt', es.stage_changed_at,
          'notes', es.notes,
          'lockVersion', es.lock_version
        )
      )
      FROM rfq_event_suppliers es
      WHERE es.project_id = p_project_id
    ), '[]'::jsonb),

    'invitations', COALESCE((
      SELECT jsonb_agg(
        jsonb_build_object(
          'id', inv.id,
          'projectId', inv.project_id,
          'roundId', inv.round_id,
          'eventKey', COALESCE(r.event_key, ''),
          'roundTitle', COALESCE(r.title, ''),
          'roundNo', COALESCE(r.round_no, 1),
          'supplierId', inv.supplier_id,
          'supplierCode', COALESCE(s.code, ''),
          'supplierName', COALESCE(s.name, ''),
          'supplierShortName', s.short_name,
          'ownerUserId', inv.owner_user_id,
          'ownerName', inv.owner_name,
          'dueDate', inv.due_date,
          'status', inv.status,
          'writable', v_can_view_price AND (v_access->>'role' IN ('owner','editor')) AND v2_check_invitation_writable(p_project_id, inv.id),
          'predecessorInvitationId', inv.predecessor_invitation_id,
          'copiedFromScopeId', inv.copied_from_scope_id,
          'currentScopeCorrespondenceId', inv.current_scope_correspondence_id,
          'currentScopeItemCount', COALESCE(sc.cnt, 0),
          'pendingDraftCount', COALESCE(pc.cnt, 0),
          'nextActionNote', inv.next_action_note,
          'nextActionOwner', inv.next_action_owner,
          'lockVersion', inv.lock_version,
          'createdAt', inv._created_at,
          'updatedAt', inv._updated_at
        ) ORDER BY inv._created_at DESC
      )
      FROM rfq_invitations inv
      LEFT JOIN rfq_rounds r ON r.id = inv.round_id
      LEFT JOIN suppliers s ON s.id = inv.supplier_id
      LEFT JOIN (
        SELECT correspondence_id, COUNT(*)::int AS cnt
        FROM scope_items WHERE project_id = p_project_id
        GROUP BY correspondence_id
      ) sc ON sc.correspondence_id = inv.current_scope_correspondence_id
      LEFT JOIN (
        SELECT invitation_id, COUNT(*)::int AS cnt
        FROM correspondence
        WHERE project_id = p_project_id AND delivery_status = 'pending_notify'
        GROUP BY invitation_id
      ) pc ON pc.invitation_id = inv.id
      WHERE inv.project_id = p_project_id
    ), '[]'::jsonb),

    'proposals', COALESCE((
      SELECT jsonb_agg(
        jsonb_build_object(
          'id', p.id,
          'invitationId', p.invitation_id,
          'proposalCode', p.proposal_code,
          'title', p.title,
          'latestVersionId', p.latest_version_id,
          'hasDraft', CASE WHEN v_can_view_price THEN (p.draft_payload_json IS NOT NULL) ELSE false END
        ) ORDER BY p._created_at ASC
      )
      FROM supplier_proposals p
      WHERE p.project_id = p_project_id
    ), '[]'::jsonb),

    'versions', COALESCE((
      SELECT jsonb_agg(
        jsonb_build_object(
          'id', v.id,
          'invitationId', v.invitation_id,
          'proposalId', v.proposal_id,
          'supplierVersionNo', v.supplier_version_no,
          'entryRevision', v.entry_revision,
          'receiptId', v.primary_correspondence_id,
          'requestId', v.request_id,
          'previousVersionId', v.previous_version_id,
          'triggerType', v.trigger_type,
          'recordChangeReason', v.record_change_reason,
          'recordChangeNote', v.record_change_note,
          'currency', v.currency,
          'minorUnit', v.minor_unit,
          'coverTotalMinor', CASE WHEN v_can_view_price AND v.cover_total_minor IS NOT NULL THEN v.cover_total_minor::text ELSE NULL END,
          'linesSum', CASE WHEN v_can_view_price THEN ql.lines_sum ELSE NULL END,
          'lineCount', COALESCE(ql.line_count, 0),
          'docCount', COALESCE(vdc.doc_count, 0),
          'quoteDate', v.quote_date,
          'createdAt', v._created_at
        ) ORDER BY v.supplier_version_no ASC, v.entry_revision DESC
      )
      FROM proposal_versions v
      LEFT JOIN (
        SELECT
          proposal_version_id,
          COUNT(*)::int AS line_count,
          SUM(CASE WHEN response_type = 'offered' AND pricing_role NOT IN ('info_breakdown', 'included_in_line') THEN supplier_line_total_minor ELSE NULL END)::text AS lines_sum
        FROM quote_lines
        WHERE project_id = p_project_id
        GROUP BY proposal_version_id
      ) ql ON ql.proposal_version_id = v.id
      LEFT JOIN (
        SELECT dl.proposal_version_id, COUNT(*)::int AS doc_count
        FROM document_links dl
        JOIN documents d ON d.id = dl.document_id
        WHERE dl.project_id = p_project_id
          AND dl.proposal_version_id IS NOT NULL
          AND (v_can_view_price OR NOT d.contains_price)
        GROUP BY dl.proposal_version_id
      ) vdc ON vdc.proposal_version_id = v.id
      WHERE v.project_id = p_project_id
    ), '[]'::jsonb),

    'supDocCounts', COALESCE((
      SELECT jsonb_agg(jsonb_build_object('supplierId', supplier_id, 'cnt', cnt))
      FROM (
        SELECT supplier_id, COUNT(*)::int AS cnt
        FROM documents d
        WHERE project_id = p_project_id AND supplier_id IS NOT NULL AND (v_can_view_price OR NOT d.contains_price)
          AND NOT EXISTS(SELECT FROM document_links dl JOIN correspondence c ON c.id=dl.correspondence_id
            WHERE dl.document_id=d.id AND c.target_proposal_id IS NOT NULL AND c.delivery_status='cancelled')
        GROUP BY supplier_id
      ) t
    ), '[]'::jsonb),

    'invInboundDocCounts', COALESCE((
      SELECT jsonb_agg(jsonb_build_object('invitationId', invitation_id, 'cnt', cnt))
      FROM (
        SELECT c.invitation_id, COUNT(DISTINCT dl.document_id)::int AS cnt
        FROM correspondence c
        JOIN document_links dl ON dl.correspondence_id = c.id
        JOIN documents d ON d.id = dl.document_id
        WHERE c.project_id = p_project_id
          AND c.direction = 'inbound'
          AND c.delivery_status = 'received'
          AND (v_can_view_price OR NOT d.contains_price)
        GROUP BY c.invitation_id
      ) t
    ), '[]'::jsonb),

    'clarificationStats', COALESCE((
      SELECT jsonb_agg(jsonb_build_object('invitationId', invitation_id, 'totalCnt', total_cnt, 'openCnt', open_cnt))
      FROM (
        SELECT
          invitation_id,
          COUNT(*)::int AS total_cnt,
          SUM(CASE WHEN status NOT IN ('resolved', 'accepted_deviation') THEN 1 ELSE 0 END)::int AS open_cnt
        FROM clarifications
        WHERE project_id = p_project_id
          AND invitation_id IS NOT NULL
          AND (v_can_view_price OR issue_type NOT IN ('price_check', 'commercial'))
        GROUP BY invitation_id
      ) t
    ), '[]'::jsonb)
  );
END;
$$;

CREATE OR REPLACE FUNCTION v2_qry_proposals_bundle(
  p_project_id uuid,
  p_user_id text,
  p_invitation_id uuid DEFAULT NULL::uuid,
  p_version_ids uuid[] DEFAULT NULL::uuid[]
)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = workspace_your_app_schema, pg_catalog, pg_temp
AS $$
DECLARE
  v_access jsonb;
  v_can_view_price boolean;
  v_prop_ids uuid[];
  v_ver_ids uuid[];
BEGIN
  v_access := v2_resolve_project_access(p_project_id, p_user_id);
  IF v_access IS NULL THEN
    RETURN jsonb_build_object('notFound', true);
  END IF;
  v_can_view_price := COALESCE((v_access->>'canViewPrice')::boolean, false);

  IF p_version_ids IS NOT NULL AND COALESCE(array_length(p_version_ids, 1), 0) > 0 THEN
    SELECT COALESCE(array_agg(DISTINCT proposal_id), ARRAY[]::uuid[]),
           COALESCE(array_agg(DISTINCT id), ARRAY[]::uuid[])
    INTO v_prop_ids, v_ver_ids
    FROM proposal_versions
    WHERE project_id = p_project_id AND id = ANY(p_version_ids);
  ELSE
    SELECT COALESCE(array_agg(id ORDER BY _created_at ASC), ARRAY[]::uuid[])
    INTO v_prop_ids
    FROM supplier_proposals
    WHERE project_id = p_project_id
      AND (p_invitation_id IS NULL OR invitation_id = p_invitation_id);

    SELECT COALESCE(array_agg(id), ARRAY[]::uuid[])
    INTO v_ver_ids
    FROM proposal_versions
    WHERE project_id = p_project_id AND proposal_id = ANY(v_prop_ids);
  END IF;

  RETURN jsonb_build_object(
    'access', v_access,
    'proposals', COALESCE((
      SELECT jsonb_agg(
        jsonb_build_object(
          'id', p.id,
          'projectId', p.project_id,
          'invitationId', p.invitation_id,
          'proposalCode', p.proposal_code,
          'title', p.title,
          'description', p.description,
          'supersedesProposalId', p.supersedes_proposal_id,
          'latestVersionId', p.latest_version_id,
          'hasDraft', CASE WHEN v_can_view_price THEN (p.draft_payload_json IS NOT NULL) ELSE false END,
          'draftPayload', CASE WHEN v_can_view_price THEN p.draft_payload_json ELSE NULL END,
          'status', p.status,
          'lockVersion', p.lock_version,
          'createdAt', p._created_at
        ) ORDER BY p._created_at ASC
      )
      FROM supplier_proposals p
      WHERE p.id = ANY(v_prop_ids)
    ), '[]'::jsonb),

    'versions', COALESCE((
      SELECT jsonb_agg(
        jsonb_build_object(
          'id', v.id,
          'projectId', v.project_id,
          'invitationId', v.invitation_id,
          'proposalId', v.proposal_id,
          'supplierVersionNo', v.supplier_version_no,
          'entryRevision', v.entry_revision,
          'requestId', v.request_id,
          'previousVersionId', v.previous_version_id,
          'recordChangeReason', v.record_change_reason,
          'recordChangeNote', v.record_change_note,
          'supplierDocNo', CASE WHEN v_can_view_price THEN v.supplier_doc_no ELSE NULL END,
          'triggerType', v.trigger_type,
          'basedOnScopeCorrespondenceId', v.based_on_scope_correspondence_id,
          'primaryCorrespondenceId', v.primary_correspondence_id,
          'quoteDate', v.quote_date,
          'validUntil', v.valid_until,
          'deliveryTerms', CASE WHEN v_can_view_price THEN v.delivery_terms ELSE NULL END,
          'currency', v.currency,
          'minorUnit', v.minor_unit,
          'coverTotalMinor', CASE WHEN v_can_view_price AND v.cover_total_minor IS NOT NULL THEN v.cover_total_minor::text ELSE NULL END,
          'taxMode', CASE WHEN v_can_view_price THEN v.tax_mode ELSE 'unknown' END,
          'taxRate', CASE WHEN v_can_view_price THEN v.tax_rate::text ELSE NULL END,
          'commercialTermsJson', CASE WHEN v_can_view_price THEN v.commercial_terms_json ELSE NULL END,
          'commercialConditionsJson', CASE WHEN v_can_view_price THEN v.commercial_conditions_json ELSE NULL END,
          'notes', CASE WHEN v_can_view_price THEN v.notes ELSE NULL END,
          'createdAt', v._created_at
        ) ORDER BY v.supplier_version_no DESC, v.entry_revision DESC
      )
      FROM proposal_versions v
      WHERE v.id = ANY(v_ver_ids)
    ), '[]'::jsonb),

    'lines', COALESCE((
      WITH ver_ctx AS MATERIALIZED (
        SELECT
          v.id AS version_id,
          v.invitation_id,
          v.proposal_id,
          v.based_on_scope_correspondence_id,
          EXISTS (
            SELECT 1 FROM supplier_proposals sp
            WHERE sp.id = v.proposal_id AND sp.latest_version_id = v.id
          ) AS is_latest
        FROM proposal_versions v
        WHERE v.project_id = p_project_id
          AND v.id = ANY(v_ver_ids)
      ),
      blocking_clars AS MATERIALIZED (
        SELECT
          vc.version_id,
          (q.review_context->>'kind' = 'deviation') AS is_deviation,
          (
            q.review_context->>'wholeOffer' = 'true'
            OR (
              NULLIF(q.review_context->>'lineId', '') IS NULL
              AND COALESCE(jsonb_array_length(CASE WHEN jsonb_typeof(q.review_context->'lineIds') = 'array' THEN q.review_context->'lineIds' ELSE '[]'::jsonb END), 0) = 0
              AND COALESCE(jsonb_array_length(CASE WHEN jsonb_typeof(q.review_context->'itemIds') = 'array' THEN q.review_context->'itemIds' ELSE '[]'::jsonb END), 0) = 0
            )
          ) AS is_whole,
          CASE WHEN jsonb_typeof(q.review_context->'lineIds') = 'array' THEN q.review_context->'lineIds' ELSE '[]'::jsonb END AS line_ids,
          CASE WHEN jsonb_typeof(q.review_context->'itemIds') = 'array' THEN q.review_context->'itemIds' ELSE '[]'::jsonb END AS item_ids
        FROM ver_ctx vc
        JOIN clarifications q
          ON q.project_id = p_project_id
         AND q.invitation_id = vc.invitation_id
         AND (v_can_view_price OR q.issue_type NOT IN ('price_check', 'commercial'))
         AND (
           q.review_context->>'proposalId' = vc.proposal_id::text
           OR NULLIF(q.review_context->>'proposalId', '') IS NULL
         )
         AND q.review_context->>'blocking' = 'true'
         AND (
           q.review_context->>'versionId' = vc.version_id::text
           OR (q.status NOT IN ('resolved', 'accepted_deviation') AND vc.is_latest)
         )
         AND (q.status <> 'resolved' OR COALESCE(q.review_context->>'decision', '') NOT IN ('satisfied', 'mistake'))
      ),
      line_items_map AS MATERIALIZED (
        SELECT qli.quote_line_id, array_agg(qli.project_item_id::text) AS item_ids
        FROM quote_line_items qli
        WHERE qli.proposal_version_id = ANY(v_ver_ids)
        GROUP BY qli.quote_line_id
      ),
      computed_levels AS (
        SELECT
          ln.id AS quote_line_id,
          CASE WHEN bool_or(bc.is_deviation) THEN 'major_deviation' ELSE 'pending_clarify' END AS lvl
        FROM quote_lines ln
        JOIN blocking_clars bc ON bc.version_id = ln.proposal_version_id
        LEFT JOIN line_items_map lim ON lim.quote_line_id = ln.id
        WHERE ln.proposal_version_id = ANY(v_ver_ids)
          AND (
            bc.is_whole
            OR bc.line_ids ? ln.id::text
            OR (
              lim.item_ids IS NOT NULL
              AND EXISTS (
                SELECT 1
                FROM jsonb_array_elements_text(bc.item_ids) AS elem
                WHERE elem = ANY(lim.item_ids)
              )
            )
          )
        GROUP BY ln.id
      ),
      unit_clars AS MATERIALIZED (
        SELECT
          vc.version_id,
          vc.based_on_scope_correspondence_id,
          q.review_context->'lineIds' AS line_ids,
          q.review_context->'itemIds' AS item_ids
        FROM ver_ctx vc
        JOIN clarifications q
          ON q.project_id = p_project_id
         AND q.invitation_id = vc.invitation_id
         AND q.scope_kind = 'internal_decision'
         AND q.status = 'resolved'
         AND q.review_context->>'unitMatch' = 'true'
         AND q.review_context->>'decision' = 'satisfied'
         AND q.review_context->>'versionId' = vc.version_id::text
         AND NULLIF(TRIM(q.resolution_note), '') IS NOT NULL
      ),
      computed_units AS (
        SELECT DISTINCT ON (ln.id)
          ln.id AS quote_line_id,
          r.unit AS confirmed_unit
        FROM unit_clars uc
        JOIN quote_lines ln ON ln.proposal_version_id = uc.version_id AND ln.project_id = p_project_id
        JOIN quote_line_items li ON li.quote_line_id = ln.id
        JOIN scope_items si ON si.correspondence_id = uc.based_on_scope_correspondence_id AND si.project_item_id = li.project_item_id
        JOIN project_items i ON i.id = li.project_item_id AND i.current_revision_id = si.item_requirement_revision_id
        JOIN item_requirement_revisions r ON r.id = i.current_revision_id
        WHERE uc.line_ids ? ln.id::text
          AND uc.item_ids ? li.project_item_id::text
          AND ln.quantity_num = r.quantity_num
          AND COALESCE(li.offered_qty_num, ln.quantity_num) = r.quantity_num
        ORDER BY ln.id
      )
      SELECT jsonb_agg(
        jsonb_build_object(
          'id', ln.id,
          'proposalVersionId', ln.proposal_version_id,
          'lineNo', ln.line_no,
          'responseType', ln.response_type,
          'pricingRole', ln.pricing_role,
          'bundleBreakable', ln.bundle_breakable,
          'includedInQuoteLineId', ln.included_in_quote_line_id,
          'supplierItemName', ln.supplier_item_name,
          'supplierSpecText', ln.supplier_spec_text,
          'quantityRaw', ln.quantity_raw,
          'quantityNum', ln.quantity_num::text,
          'unit', ln.unit,
          'unitPriceDecimal', CASE WHEN v_can_view_price THEN ln.unit_price_decimal::text ELSE NULL END,
          'supplierLineTotalMinor', CASE WHEN v_can_view_price AND ln.supplier_line_total_minor IS NOT NULL THEN ln.supplier_line_total_minor::text ELSE NULL END,
          'computedLineTotalMinor', CASE WHEN v_can_view_price AND ln.computed_line_total_minor IS NOT NULL THEN ln.computed_line_total_minor::text ELSE NULL END,
          'sourceDocumentId', CASE WHEN v_can_view_price OR (src_doc.id IS NOT NULL AND NOT src_doc.contains_price) THEN ln.source_document_id ELSE NULL END,
          'sourcePageRef', CASE WHEN v_can_view_price OR (src_doc.id IS NOT NULL AND NOT src_doc.contains_price) THEN ln.source_page_ref ELSE NULL END,
          'techNote', ln.tech_note,
          'supplierRequirements', CASE WHEN v_can_view_price THEN ln.supplier_requirements ELSE NULL END,
          'deviationNote', ln.deviation_note,
          'conditionNote', ln.condition_note,
          'deviationLevel', COALESCE(clvl.lvl, ln.deviation_level),
          'recordedLevel', ln.deviation_level,
          'confirmedUnit', cunit.confirmed_unit,
          'feeBindingMode', ln.fee_binding_mode,
          'requiredWithQuoteLineId', ln.required_with_quote_line_id
        ) ORDER BY ln.line_no ASC
      )
      FROM quote_lines ln
      LEFT JOIN documents src_doc ON src_doc.id = ln.source_document_id
      LEFT JOIN computed_levels clvl ON clvl.quote_line_id = ln.id
      LEFT JOIN computed_units cunit ON cunit.quote_line_id = ln.id
      WHERE ln.proposal_version_id = ANY(v_ver_ids)
    ), '[]'::jsonb),

    'lineItems', COALESCE((
      SELECT jsonb_agg(
        jsonb_build_object(
          'id', qli.id,
          'quoteLineId', qli.quote_line_id,
          'projectItemId', qli.project_item_id,
          'itemCode', pi.item_code,
          'coverageRole', qli.coverage_role,
          'offeredQtyRaw', qli.offered_qty_raw,
          'offeredQtyNum', qli.offered_qty_num::text,
          'offeredUnit', qli.offered_unit
        )
      )
      FROM quote_line_items qli
      LEFT JOIN project_items pi ON pi.id = qli.project_item_id
      WHERE qli.proposal_version_id = ANY(v_ver_ids)
    ), '[]'::jsonb),

    'docLinks', COALESCE((
      SELECT jsonb_agg(
        jsonb_build_object(
          'proposalVersionId', dl.proposal_version_id,
          'documentId', CASE WHEN v_can_view_price OR NOT COALESCE(d.contains_price, false) THEN dl.document_id ELSE NULL END,
          'fileName', CASE WHEN v_can_view_price OR NOT COALESCE(d.contains_price, false) THEN COALESCE(d.file_name, '原件') ELSE NULL END,
          'containsPrice', COALESCE(d.contains_price, false),
          'purposes', dl.link_purposes_json
        )
      )
      FROM document_links dl
      LEFT JOIN documents d ON d.id = dl.document_id
      WHERE dl.proposal_version_id = ANY(v_ver_ids)
    ), '[]'::jsonb)
  );
END;
$$;

CREATE OR REPLACE FUNCTION v2_qry_invitation_workspace(p_project_id uuid, p_user_id text, p_invitation_id uuid)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = workspace_your_app_schema, pg_catalog, pg_temp
AS $$
DECLARE
  v_access jsonb;
  v_can_view_price boolean;
  v_scope_corr_id uuid;
  v_prev_scope_corr_id uuid;
  v_scope_snapshot jsonb := NULL;
BEGIN
  v_access := v2_resolve_project_access(p_project_id, p_user_id);
  IF v_access IS NULL THEN
    RETURN jsonb_build_object('notFound', true);
  END IF;
  v_can_view_price := COALESCE((v_access->>'canViewPrice')::boolean, false);

  SELECT current_scope_correspondence_id
  INTO v_scope_corr_id
  FROM rfq_invitations
  WHERE id = p_invitation_id AND project_id = p_project_id;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('notFound', true, 'reason', 'invitation');
  END IF;

  IF v_scope_corr_id IS NOT NULL THEN
    SELECT prev_scope_correspondence_id
    INTO v_prev_scope_corr_id
    FROM correspondence
    WHERE id = v_scope_corr_id AND project_id = p_project_id;

    v_scope_snapshot := jsonb_build_object(
      'correspondenceId', v_scope_corr_id,
      'evaluationBasis', (SELECT evaluation_basis FROM correspondence
        WHERE id = v_scope_corr_id AND project_id = p_project_id),
      'prevScopeCorrespondenceId', v_prev_scope_corr_id,
      'items', COALESCE((
        SELECT jsonb_agg(
          jsonb_build_object(
            'id', sc.id,
            'correspondenceId', sc.correspondence_id,
            'projectItemId', sc.project_item_id,
            'parentId', pi.parent_id,
            'sortOrder', pi.sort_order,
            'itemCode', COALESCE(sc.snapshot_item_code, pi.item_code, ''),
            'itemKind', COALESCE(pi.item_kind, 'demand'),
            'itemRole', COALESCE(pi.item_role, CASE WHEN pi.parent_id IS NOT NULL THEN 'accessory' ELSE 'main' END),
            'assemblyGroup', pi.assembly_group,
            'itemRequirementRevisionId', sc.item_requirement_revision_id,
            'revisionNo', COALESCE(sr.revision_no, 1),
            'snapshotName', COALESCE(sr.name, ''),
            'snapshotModelSpec', sr.model_spec,
            'inquiryQuantity', sc.inquiry_quantity,
            'snapshotQuantityRaw', sr.quantity_raw,
            'snapshotQuantityNum', sr.quantity_num::text,
            'snapshotUnit', sr.unit,
            'snapshotSpecs', sr.specs_json,
            'snapshotOperatingConditions', sr.operating_conditions,
            'sourcePackageId', sc.source_package_id,
            'sourcePackageName', sc.source_package_name,
            'changeKind', sc.change_kind,
            'hasNewerItemRevision', (pi.current_revision_id IS NOT NULL AND pi.current_revision_id <> sc.item_requirement_revision_id),
            'latestRevisionNo', COALESCE(lr.revision_no, sr.revision_no, 1)
          )
        )
        FROM scope_items sc
        LEFT JOIN project_items pi ON pi.id = sc.project_item_id
        LEFT JOIN item_requirement_revisions sr ON sr.id = sc.item_requirement_revision_id
        LEFT JOIN item_requirement_revisions lr ON lr.id = pi.current_revision_id
        WHERE sc.correspondence_id = v_scope_corr_id AND sc.project_id = p_project_id
      ), '[]'::jsonb),
      'removedItemIds', COALESCE((
        SELECT jsonb_agg(prev_sc.project_item_id)
        FROM scope_items prev_sc
        WHERE v_prev_scope_corr_id IS NOT NULL
          AND prev_sc.correspondence_id = v_prev_scope_corr_id
          AND NOT EXISTS (
            SELECT 1 FROM scope_items cur_sc
            WHERE cur_sc.correspondence_id = v_scope_corr_id
              AND cur_sc.project_item_id = prev_sc.project_item_id
          )
      ), '[]'::jsonb)
    );
  END IF;

  RETURN jsonb_build_object(
    'access', v_access,
    'writable', (v_access->>'role' IN ('owner', 'editor')) AND v_can_view_price
       AND v2_check_invitation_writable(p_project_id, p_invitation_id),
    'proposalsBundle', v2_qry_proposals_bundle(p_project_id, p_user_id, p_invitation_id, NULL),
    'scopeSnapshot', v_scope_snapshot,
    'correspondences', COALESCE((
      SELECT jsonb_agg(
        jsonb_build_object(
          'id', c.id,
          'projectId', c.project_id,
          'invitationId', c.invitation_id,
          'direction', c.direction,
          'eventType', c.event_type,
          'targetProposalId', c.target_proposal_id,
          'basedOnScopeId', c.based_on_scope_id,
          'requestId', c.request_id,
          'supplementTo', c.supplement_to,
          'cancelledAt', c.cancelled_at,
          'cancelledBy', CASE WHEN v_can_view_price THEN c.cancelled_by ELSE NULL END,
          'cancelReason', CASE WHEN v_can_view_price THEN c.cancel_reason ELSE NULL END,
          'deliveryStatus', c.delivery_status,
          'prevScopeCorrespondenceId', c.prev_scope_correspondence_id,
          'pendingScopePayload', CASE WHEN v_can_view_price THEN c.pending_scope_payload_json ELSE NULL END,
          'occurredAt', c.occurred_at,
          'channel', c.channel,
          'actorName', c.actor_name,
          'summary', c.summary,
          'detailNote', c.detail_note,
          'createdAt', c._created_at,
          'documentIds', COALESCE((
            SELECT jsonb_agg(dl.document_id)
            FROM document_links dl
            JOIN documents d ON d.id = dl.document_id
            WHERE dl.correspondence_id = c.id
              AND (v_can_view_price OR NOT d.contains_price)
          ), '[]'::jsonb),
          'scopeItemCount', (
            SELECT NULLIF(COUNT(*), 0)::int
            FROM scope_items si
            WHERE si.correspondence_id = c.id
          )
        ) ORDER BY c.occurred_at DESC NULLS LAST, c._created_at DESC
      )
      FROM correspondence c
      WHERE c.project_id = p_project_id
        AND c.invitation_id = p_invitation_id
        AND (v_can_view_price OR c.delivery_status <> 'cancelled')
    ), '[]'::jsonb),
    'clarifications', COALESCE((
      SELECT jsonb_agg(
        jsonb_build_object(
          'id', cl.id,
          'projectId', cl.project_id,
          'scopeKind', cl.scope_kind,
          'invitationId', cl.invitation_id,
          'supplierName', s.name,
          'issueType', cl.issue_type,
          'question', cl.question,
          'outboundSummary', cl.outbound_summary,
          'supplierReplySummary', cl.supplier_reply_summary,
          'status', cl.status,
          'ownerUserId', cl.owner_user_id,
          'ownerName', cl.owner_name,
          'dueDate', cl.due_date,
          'sourceDocumentId', CASE WHEN v_can_view_price OR (sd.id IS NOT NULL AND NOT sd.contains_price) THEN cl.source_document_id ELSE NULL END,
          'sourcePageRef', CASE WHEN v_can_view_price OR (sd.id IS NOT NULL AND NOT sd.contains_price) THEN cl.source_page_ref ELSE NULL END,
          'resolutionNote', cl.resolution_note,
          'resolvedBy', cl.resolved_by,
          'resolvedAt', cl.resolved_at,
          'lockVersion', cl.lock_version,
          'createdAt', cl._created_at,
          'refs', COALESCE((
            SELECT jsonb_agg(
              jsonb_build_object(
                'id', f.id,
                'refRole', f.ref_role,
                'projectItemId', f.project_item_id,
                'proposalVersionId', f.proposal_version_id,
                'correspondenceId', f.correspondence_id
              )
            )
            FROM clarification_refs f
            WHERE f.clarification_id = cl.id
          ), '[]'::jsonb)
        ) ORDER BY cl._created_at DESC
      )
      FROM clarifications cl
      LEFT JOIN rfq_invitations inv ON inv.id = cl.invitation_id
      LEFT JOIN suppliers s ON s.id = inv.supplier_id
      LEFT JOIN documents sd ON sd.id = cl.source_document_id
      WHERE cl.project_id = p_project_id
        AND cl.invitation_id = p_invitation_id
        AND (v_can_view_price OR cl.issue_type NOT IN ('price_check', 'commercial'))
    ), '[]'::jsonb),
    'reviews', COALESCE((
      SELECT jsonb_agg(
        jsonb_build_object(
          'id', rv.id,
          'projectId', rv.project_id,
          'invitationId', rv.invitation_id,
          'proposalVersionId', rv.proposal_version_id,
          'itemRequirementRevisionId', rv.item_requirement_revision_id,
          'reviewType', rv.review_type,
          'verdict', rv.verdict,
          'reviewerUserId', rv.reviewer_user_id,
          'reviewerName', rv.reviewer_name,
          'reviewedAt', rv.reviewed_at,
          'basisNote', rv.basis_note
        ) ORDER BY rv.reviewed_at DESC
      )
      FROM review_records rv
      WHERE rv.project_id = p_project_id AND rv.invitation_id = p_invitation_id
    ), '[]'::jsonb)
  );
END;
$$;

-- 脱敏清洗单份 agreement_reviews.sheet（去掉 commercial 商务价款字段、origins 原表价格与含价文档引用/pins）
CREATE OR REPLACE FUNCTION v2_internal_strip_sheet_prices(p_project_id uuid, p_sheet jsonb, p_strip_history boolean DEFAULT false)
RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = workspace_your_app_schema, pg_catalog, pg_temp
AS $$
  SELECT jsonb_build_object(
    'fields', COALESCE((
      SELECT jsonb_agg(
        (
          CASE WHEN p_strip_history THEN f.value - 'history' ELSE f.value END
        )
        || jsonb_build_object(
          'pins', COALESCE((
            SELECT jsonb_agg(p.pin ORDER BY p.pord)
            FROM jsonb_array_elements(COALESCE(f.value->'pins', '[]'::jsonb)) WITH ORDINALITY p(pin, pord)
            JOIN documents pd
              ON pd.project_id = p_project_id
             AND pd.id = NULLIF(p.pin->>'documentId', '')::uuid
             AND pd.contains_price = false
          ), '[]'::jsonb)
        )
        || CASE
          WHEN NULLIF(f.value->>'sourceDocumentId', '') IS NOT NULL
            AND EXISTS (
              SELECT 1 FROM documents d
              WHERE d.project_id = p_project_id
                AND d.id = (f.value->>'sourceDocumentId')::uuid
                AND d.contains_price = true
            )
          THEN jsonb_build_object('sourceDocumentId', NULL, 'sourcePageRef', NULL)
          ELSE '{}'::jsonb
        END
        ORDER BY f.ord
      )
      FROM jsonb_array_elements(COALESCE(p_sheet->'fields', '[]'::jsonb)) WITH ORDINALITY f(value, ord)
      WHERE COALESCE(f.value->>'group', '') <> 'commercial'
        AND COALESCE(f.value->>'quoteSection', '') <> 'commercial'
    ), '[]'::jsonb),
    'origins', '{}'::jsonb
  )
$$;

DROP FUNCTION IF EXISTS v2_qry_review_tasks(uuid, uuid);
CREATE OR REPLACE FUNCTION v2_qry_review_tasks(pid uuid, iid uuid, p_user_id text DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = workspace_your_app_schema, pg_catalog, pg_temp
AS $$
DECLARE
  v_uid text;
  v_access jsonb;
  v_can_view_price boolean;
BEGIN
  v_uid := CASE
    WHEN v2_rls_is_trusted_service_caller() THEN COALESCE(NULLIF(BTRIM(COALESCE(p_user_id, '')), ''), v2_rls_uid())
    ELSE v2_rls_uid()
  END;
  IF v_uid IS NULL AND v2_rls_is_trusted_service_caller() THEN
    v_can_view_price := true;
  ELSE
    v_access := v2_resolve_project_access(pid, v_uid);
    IF v_access IS NULL THEN
      RETURN '[]'::jsonb;
    END IF;
    v_can_view_price := COALESCE((v_access->>'canViewPrice')::boolean, false);
  END IF;

  RETURN COALESCE((
    SELECT jsonb_agg(jsonb_build_object(
      'id', q.id,
      'projectId', pid,
      'invitationId', q.invitation_id,
      'supplierId', COALESCE(i.supplier_id::text, ''),
      'roundNo', COALESCE(r.round_no, 0),
      'supplierName', COALESCE(NULLIF(s.short_name, ''), s.name, '项目独立'),
      'device', COALESCE(l.supplier_spec_text, l.supplier_item_name, ''),
      'context', CASE
        WHEN q.review_context IS NULL THEN NULL
        WHEN v_can_view_price THEN (CASE WHEN iid IS NULL THEN q.review_context - 'history' ELSE q.review_context END)
        ELSE (CASE WHEN iid IS NULL THEN q.review_context - 'history' ELSE q.review_context END)
          || jsonb_build_object(
            'pins', COALESCE((
              SELECT jsonb_agg(p.pin ORDER BY p.pord)
              FROM jsonb_array_elements(COALESCE(q.review_context->'pins', '[]'::jsonb)) WITH ORDINALITY p(pin, pord)
              JOIN documents pd
                ON pd.project_id = pid
               AND pd.id = NULLIF(p.pin->>'documentId', '')::uuid
               AND pd.contains_price = false
            ), '[]'::jsonb)
          )
      END,
      'status', q.status,
      'question', q.question,
      'scopeKind', q.scope_kind,
      'issueType', q.issue_type,
      'lockVersion', q.lock_version,
      'createdAt', q._created_at,
      'resolvedAt', q.resolved_at,
      'resolutionNote', q.resolution_note,
      'outboundSummary', q.outbound_summary,
      'supplierReplySummary', q.supplier_reply_summary,
      'sourceDocumentId', CASE WHEN v_can_view_price OR (sd.id IS NOT NULL AND NOT sd.contains_price) THEN q.source_document_id ELSE NULL END,
      'sourcePageRef', CASE WHEN v_can_view_price OR (sd.id IS NOT NULL AND NOT sd.contains_price) THEN q.source_page_ref ELSE NULL END,
      'itemCodes', COALESCE((
        SELECT jsonb_agg(DISTINCT pi.item_code)
        FROM clarification_refs f
        JOIN project_items pi ON pi.id = f.project_item_id AND pi.project_id = pid
        WHERE f.clarification_id = q.id AND f.ref_role = 'target_item'
      ), '[]'::jsonb),
      'refs', COALESCE((
        SELECT jsonb_agg(jsonb_build_object(
          'id', f.id,
          'refRole', f.ref_role,
          'correspondenceId', f.correspondence_id,
          'proposalVersionId', f.proposal_version_id,
          'projectItemId', f.project_item_id
        ))
        FROM clarification_refs f
        WHERE f.clarification_id = q.id
      ), '[]'::jsonb)
    ) ORDER BY q._created_at DESC)
    FROM clarifications q
    LEFT JOIN rfq_invitations i ON i.id = q.invitation_id
    LEFT JOIN rfq_rounds r ON r.id = i.round_id
    LEFT JOIN suppliers s ON s.id = i.supplier_id
    LEFT JOIN quote_lines l ON l.id = NULLIF(q.review_context->>'lineId', '')::uuid
    LEFT JOIN documents sd ON sd.id = q.source_document_id
    WHERE q.project_id = pid
      AND (iid IS NULL OR q.invitation_id = iid)
      AND (
        v_can_view_price
        OR (
          q.issue_type NOT IN ('price_check', 'commercial')
          AND COALESCE(q.review_context->>'quoteSection', '') <> 'commercial'
        )
      )
  ), '[]'::jsonb);
END;
$$;

CREATE OR REPLACE FUNCTION v2_qry_invitation_agreement(p_project_id uuid, p_user_id text, p_invitation_id uuid)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = workspace_your_app_schema, pg_catalog, pg_temp
AS $$
DECLARE
  v_access jsonb;
  v_can_view_price boolean;
  v_writable boolean;
  v_lock int;
BEGIN
  v_access := v2_resolve_project_access(p_project_id, p_user_id);
  IF v_access IS NULL THEN
    RETURN NULL;
  END IF;
  v_can_view_price := COALESCE((v_access->>'canViewPrice')::boolean, false);
  v_writable := (v_access->>'role' IN ('owner', 'editor')) AND v_can_view_price
    AND v2_check_invitation_writable(p_project_id, p_invitation_id);

  SELECT lock_version INTO v_lock
  FROM rfq_invitations
  WHERE id = p_invitation_id AND project_id = p_project_id;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  RETURN jsonb_build_object(
    'lockVersion', v_lock,
    'tasks', v2_qry_review_tasks(p_project_id, p_invitation_id, p_user_id),
    'writable', v_writable,
    'previews', ARRAY(
      SELECT rp.document_id
      FROM review_previews rp
      JOIN documents d ON d.project_id = rp.project_id AND d.id = rp.document_id
      WHERE rp.project_id = p_project_id
        AND (v_can_view_price OR NOT d.contains_price)
        AND (d.content_sha256 IS NULL OR d.content_sha256 = rp.source_sha256)
    ),
    'sheets', COALESCE((
      SELECT jsonb_object_agg(
        v.id,
        CASE WHEN v_can_view_price THEN a.sheet
             ELSE v2_internal_strip_sheet_prices(p_project_id, a.sheet, false)
        END
      )
      FROM proposal_versions v
      JOIN agreement_reviews a ON a.version_id = v.id AND a.project_id = p_project_id
      WHERE v.invitation_id = p_invitation_id
    ), '{}'::jsonb)
  );
END;
$$;

CREATE OR REPLACE FUNCTION v2_qry_comparison_reviews(p_project_id uuid, p_user_id text, p_version_ids uuid[])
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

  RETURN jsonb_build_object(
    'access', v_access,
    'sheets', COALESCE((
      SELECT jsonb_object_agg(
        a.version_id,
        CASE
          WHEN v_can_view_price THEN jsonb_set(
            a.sheet,
            '{fields}',
            COALESCE((
              SELECT jsonb_agg(f.value - 'history' ORDER BY f.ord)
              FROM jsonb_array_elements(COALESCE(a.sheet->'fields', '[]'::jsonb)) WITH ORDINALITY f(value, ord)
            ), '[]'::jsonb)
          )
          ELSE v2_internal_strip_sheet_prices(p_project_id, a.sheet, true)
        END
      )
      FROM agreement_reviews a
      WHERE a.project_id = p_project_id
        AND a.version_id = ANY(p_version_ids)
    ), '{}'::jsonb)
  );
END;
$$;

CREATE OR REPLACE FUNCTION v2_qry_list_change_impacts(p_project_id uuid, p_user_id text, p_invitation_id uuid)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = workspace_your_app_schema, pg_catalog, pg_temp
AS $$
DECLARE
  v_access jsonb;
BEGIN
  v_access := v2_resolve_project_access(p_project_id, p_user_id);
  IF v_access IS NULL THEN
    RETURN '[]'::jsonb;
  END IF;

  RETURN COALESCE((
    SELECT jsonb_agg(jsonb_build_object(
      'projectItemId', t.project_item_id,
      'itemCode', t.item_code,
      'name', t.item_name,
      'oldName', t.old_name,
      'newName', t.new_name,
      'changeType', t.change_type,
      'quotedRevisionId', t.quoted_rev_id,
      'quotedRevisionNo', t.quoted_rev_no,
      'currentRevisionId', t.cur_rev_id,
      'currentRevisionNo', t.cur_rev_no,
      'oldModelSpec', t.old_model,
      'newModelSpec', t.new_model,
      'oldQuantity', t.old_qty,
      'newQuantity', t.new_qty,
      'oldOperatingConditions', t.old_operating_conditions,
      'newOperatingConditions', t.new_operating_conditions,
      'oldSpecs', t.old_specs,
      'newSpecs', t.new_specs,
      'changeSummary', t.change_summary,
      'requoteSent', t.requote_sent
    ) ORDER BY t.sort_order, t.item_code)
    FROM (
      SELECT DISTINCT ON (pi.id)
        pi.id AS project_item_id,
        pi.item_code,
        pi.sort_order,
        COALESCE(cur_r.name, old_r.name, pi.item_code) AS item_name,
        old_r.name AS old_name,
        CASE WHEN pi.status = 'inactive' THEN NULL ELSE cur_r.name END AS new_name,
        CASE WHEN pi.status = 'inactive' THEN 'deactivated' ELSE 'modified' END AS change_type,
        si.item_requirement_revision_id AS quoted_rev_id,
        old_r.revision_no AS quoted_rev_no,
        pi.current_revision_id AS cur_rev_id,
        cur_r.revision_no AS cur_rev_no,
        old_r.model_spec AS old_model,
        CASE WHEN pi.status = 'inactive' THEN NULL ELSE cur_r.model_spec END AS new_model,
        NULLIF(TRIM(COALESCE(old_r.quantity_raw, '') || ' ' || COALESCE(old_r.unit, '')), '') AS old_qty,
        CASE WHEN pi.status = 'inactive' THEN NULL ELSE NULLIF(TRIM(COALESCE(cur_r.quantity_raw, '') || ' ' || COALESCE(cur_r.unit, '')), '') END AS new_qty,
        old_r.operating_conditions AS old_operating_conditions,
        CASE WHEN pi.status = 'inactive' THEN NULL ELSE cur_r.operating_conditions END AS new_operating_conditions,
        COALESCE(old_r.specs_json, '[]'::jsonb) AS old_specs,
        CASE WHEN pi.status = 'inactive' THEN '[]'::jsonb ELSE COALESCE(cur_r.specs_json, '[]'::jsonb) END AS new_specs,
        CASE
          WHEN pi.status = 'inactive' THEN '新版清单已取消/停用此项'
          ELSE COALESCE(NULLIF(TRIM(cur_r.change_reason), ''), '新版清单规格、数量或工况已修订')
        END AS change_summary,
        (
          EXISTS (
            SELECT 1
            FROM clarifications cl
            WHERE cl.project_id = sp.project_id
              AND cl.invitation_id = sp.invitation_id
              AND cl.status IN ('sent', 'replied_pending_verify')
              AND (COALESCE(cl.review_context->>'listChangeRequote', 'false') = 'true' OR cl.issue_type = 'scope_gap')
          )
          OR EXISTS (
            SELECT 1
            FROM rfq_invitations inv
            JOIN correspondence sc ON sc.id = inv.current_scope_correspondence_id
            WHERE inv.id = sp.invitation_id
              AND inv.project_id = sp.project_id
              AND sc.event_type = 'scope_change'
              AND sc.delivery_status = 'notified'
              AND sc.id IS DISTINCT FROM pv.based_on_scope_correspondence_id
              AND COALESCE(sc.summary, '') NOT LIKE '%同步至当前激活设备清单 V%'
          )
        ) AS requote_sent
      FROM supplier_proposals sp
      JOIN proposal_versions pv ON pv.id = sp.latest_version_id
      JOIN quote_lines ql ON ql.proposal_version_id = pv.id AND ql.response_type = 'offered'
      JOIN quote_line_items qli ON qli.quote_line_id = ql.id AND qli.coverage_role IN ('supply_primary', 'supply_included')
      JOIN project_items pi ON pi.id = qli.project_item_id AND pi.project_id = sp.project_id
      LEFT JOIN scope_items si
        ON si.correspondence_id = pv.based_on_scope_correspondence_id
       AND si.project_item_id = pi.id
      LEFT JOIN item_requirement_revisions old_r ON old_r.id = si.item_requirement_revision_id
      LEFT JOIN item_requirement_revisions cur_r ON cur_r.id = pi.current_revision_id
      WHERE sp.project_id = p_project_id
        AND sp.invitation_id = p_invitation_id
        AND sp.status = 'active'
        AND (
          (pi.status = 'inactive' AND COALESCE(pv.accepted_item_revisions_json ->> pi.id::text, '') <> 'inactive_acknowledged')
          OR (
            pi.status = 'active'
            AND pi.current_revision_id IS NOT NULL
            AND si.item_requirement_revision_id IS DISTINCT FROM pi.current_revision_id
            AND COALESCE(pv.accepted_item_revisions_json ->> pi.id::text, '') IS DISTINCT FROM pi.current_revision_id::text
          )
        )
      ORDER BY pi.id, pv.supplier_version_no DESC
    ) t
  ), '[]'::jsonb);
END;
$$;

CREATE OR REPLACE FUNCTION v2_qry_version_evidence(
  p_project_id uuid,
  p_user_id text,
  p_invitation_id uuid DEFAULT NULL::uuid,
  p_include_snapshot boolean DEFAULT false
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
    RETURN '{}'::jsonb;
  END IF;
  v_can_view_price := COALESCE((v_access->>'canViewPrice')::boolean, false);

  RETURN COALESCE((
    SELECT jsonb_object_agg(
      v.id,
      jsonb_build_object(
        'snapshotFields', CASE
          WHEN NOT p_include_snapshot THEN NULL
          WHEN v_can_view_price THEN r.response_json->'snapshotFields'
          WHEN jsonb_typeof(r.response_json->'snapshotFields') = 'array' THEN COALESCE((
            SELECT jsonb_agg(f.value ORDER BY f.ord)
            FROM jsonb_array_elements(r.response_json->'snapshotFields') WITH ORDINALITY f(value, ord)
            WHERE COALESCE(f.value->>'group', '') <> 'commercial'
          ), '[]'::jsonb)
          ELSE NULL
        END,
        'documentOrigins', CASE WHEN v_can_view_price THEN r.response_json->'documentOrigins' ELSE NULL END,
        'origins', CASE WHEN v_can_view_price THEN a.sheet->'origins' ELSE NULL END,
        'verified', r.id IS NOT NULL,
        'withdrawnOrder', CASE WHEN v_can_view_price THEN r.response_json#>'{withdrawnItem,order}' ELSE NULL END,
        'placement', r.response_json->'placement',
        'issues', (
          SELECT jsonb_agg(jsonb_build_object(
            'whole', q.review_context->'wholeOffer',
            'level', CASE WHEN q.review_context->>'kind' = 'deviation' THEN 'major_deviation' ELSE 'pending_clarify' END,
            'lineIds', q.review_context->'lineIds',
            'itemIds', q.review_context->'itemIds'
          ))
          FROM clarifications q
          WHERE q.project_id = v.project_id
            AND q.invitation_id = v.invitation_id
            AND (v_can_view_price OR q.issue_type NOT IN ('price_check', 'commercial'))
            AND q.review_context->>'proposalId' = v.proposal_id::text
            AND q.review_context->>'blocking' = 'true'
            AND (
              q.review_context->>'versionId' = v.id::text
              OR (q.status NOT IN ('resolved', 'accepted_deviation') AND EXISTS (
                SELECT 1 FROM supplier_proposals p WHERE p.id = v.proposal_id AND p.latest_version_id = v.id
              ))
            )
            AND (q.status <> 'resolved' OR COALESCE(q.review_context->>'decision', '') NOT IN ('satisfied', 'mistake'))
        )
      )
    )
    FROM proposal_versions v
    LEFT JOIN agreement_reviews a ON a.project_id = v.project_id AND a.version_id = v.id
    LEFT JOIN command_receipts r ON r.project_id = v.project_id AND r.command_type = 'quote_verified' AND r.idempotency_key = v.id::text
    WHERE v.project_id = p_project_id
      AND (p_invitation_id IS NULL OR v.invitation_id = p_invitation_id)
  ), '{}'::jsonb);
END;
$$;

CREATE OR REPLACE FUNCTION v2_qry_evaluation_bundle(
  p_project_id uuid,
  p_user_id text,
  p_version_ids uuid[] DEFAULT NULL::uuid[],
  p_scope_mode text DEFAULT 'selected_union'::text,
  p_package_id uuid DEFAULT NULL::uuid,
  p_package_plan_id uuid DEFAULT NULL::uuid
)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = workspace_your_app_schema, pg_catalog, pg_temp
AS $$
DECLARE
  v_access jsonb;
  v_target_ver_ids uuid[] := ARRAY[]::uuid[];
  v_prop_bundle jsonb;
  v_corr_ids uuid[] := ARRAY[]::uuid[];
  v_inv_ids uuid[] := ARRAY[]::uuid[];
BEGIN
  v_access := v2_resolve_project_access(p_project_id, p_user_id);
  IF v_access IS NULL THEN
    RETURN jsonb_build_object('notFound', true);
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
          'eligible', (inv.status IN ('responded', 'clarifying', 'sent_waiting')
            AND r.status = 'active' AND ps.participation_status = 'active'
            AND es.stage IN ('active', 'shortlisted')
            AND NOT EXISTS (SELECT 1 FROM rfq_invitations newer
                            WHERE newer.predecessor_invitation_id = inv.id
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
      LEFT JOIN project_suppliers ps ON ps.project_id = inv.project_id AND ps.supplier_id = inv.supplier_id
      LEFT JOIN rfq_event_suppliers es ON es.project_id = inv.project_id AND es.supplier_id = inv.supplier_id AND es.event_key = r.event_key
      WHERE inv.project_id = p_project_id AND inv.id = ANY(v_inv_ids)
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
          'snapshotItemCode', sc.snapshot_item_code,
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

CREATE OR REPLACE FUNCTION v2_qry_clarifications_bundle(p_project_id uuid, p_user_id text, p_invitation_id uuid DEFAULT NULL::uuid)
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

  RETURN jsonb_build_object(
    'access', v_access,
    'items', COALESCE((
      SELECT jsonb_agg(
        jsonb_build_object(
          'id', cl.id,
          'projectId', cl.project_id,
          'scopeKind', cl.scope_kind,
          'invitationId', cl.invitation_id,
          'supplierName', s.name,
          'issueType', cl.issue_type,
          'question', cl.question,
          'outboundSummary', cl.outbound_summary,
          'supplierReplySummary', cl.supplier_reply_summary,
          'status', cl.status,
          'ownerUserId', cl.owner_user_id,
          'ownerName', cl.owner_name,
          'dueDate', cl.due_date,
          'sourceDocumentId', CASE WHEN v_can_view_price OR (sd.id IS NOT NULL AND NOT sd.contains_price) THEN cl.source_document_id ELSE NULL END,
          'sourcePageRef', CASE WHEN v_can_view_price OR (sd.id IS NOT NULL AND NOT sd.contains_price) THEN cl.source_page_ref ELSE NULL END,
          'resolutionNote', cl.resolution_note,
          'resolvedBy', cl.resolved_by,
          'resolvedAt', cl.resolved_at,
          'lockVersion', cl.lock_version,
          'createdAt', cl._created_at,
          'refs', COALESCE(crf.refs, '[]'::jsonb)
        ) ORDER BY cl._created_at DESC
      )
      FROM clarifications cl
      LEFT JOIN rfq_invitations inv ON inv.id = cl.invitation_id
      LEFT JOIN suppliers s ON s.id = inv.supplier_id
      LEFT JOIN documents sd ON sd.id = cl.source_document_id
      LEFT JOIN (
        SELECT
          clarification_id,
          jsonb_agg(
            jsonb_build_object(
              'id', id,
              'refRole', ref_role,
              'projectItemId', project_item_id,
              'proposalVersionId', proposal_version_id,
              'correspondenceId', correspondence_id
            )
          ) AS refs
        FROM clarification_refs
        WHERE project_id = p_project_id
        GROUP BY clarification_id
      ) crf ON crf.clarification_id = cl.id
      WHERE cl.project_id = p_project_id
        AND (p_invitation_id IS NULL OR cl.invitation_id = p_invitation_id)
        AND (v_can_view_price OR cl.issue_type NOT IN ('price_check', 'commercial'))
    ), '[]'::jsonb)
  );
END;
$$;

CREATE OR REPLACE FUNCTION v2_qry_follow(uid text, pid uuid)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = workspace_your_app_schema, pg_catalog, pg_temp
AS $$
DECLARE
  v_uid text;
  v_is_admin boolean;
BEGIN
  v_uid := CASE
    WHEN v2_rls_is_trusted_service_caller() THEN NULLIF(BTRIM(COALESCE(uid, '')), '')
    ELSE v2_rls_uid()
  END;
  IF v_uid IS NULL OR v_uid = 'anonymous' THEN
    RETURN '[]'::jsonb;
  END IF;
  v_is_admin := v2_rls_is_admin_uid(v_uid);

  RETURN COALESCE((
    SELECT jsonb_agg(jsonb_build_object(
      'projectId', p.id, 'project', p.name, 'supplierId', i.supplier_id, 'supplier', COALESCE(NULLIF(s.short_name, ''), s.name),
      'eliminated', (COALESCE(ps.participation_status = 'excluded', false) OR COALESCE(es.stage = 'eliminated', false)),
      'invitationId', i.id, 'scopeId', i.current_scope_correspondence_id, 'eventKey', r.event_key, 'roundId', r.id, 'round', r.round_no,
      'recent', (SELECT jsonb_build_object('date', occurred_at, 'text', summary) FROM correspondence c WHERE c.invitation_id = i.id AND delivery_status NOT IN ('cancelled', 'pending_notify') ORDER BY occurred_at DESC NULLS LAST LIMIT 1),
      'title', r.title, 'status', i.status, 'lockVersion', i.lock_version, 'due', i.due_date,
      'locked', EXISTS(SELECT 1 FROM purchase_awards a WHERE a.project_id = p.id AND a.event_key = r.event_key AND a.supplier_id = i.supplier_id AND a.withdrawn_at IS NULL),
      'newer', v2_has_newer_issued_round(i.id),
      'quantities', COALESCE((SELECT jsonb_object_agg(si.project_item_id::text, si.inquiry_quantity) FROM scope_items si WHERE si.correspondence_id = i.current_scope_correspondence_id AND si.inquiry_quantity IS NOT NULL), '{}'),
      'quoteDraft', CASE WHEN (v_is_admin OR COALESCE(m.can_view_price, false)) THEN EXISTS(SELECT 1 FROM supplier_proposals sp WHERE sp.invitation_id = i.id AND sp.draft_payload_json->>'publishMode' = 'new_supplier_version') ELSE false END,
      'sent', COALESCE((SELECT jsonb_object_agg(si.project_item_id::text, si.item_requirement_revision_id) FROM scope_items si WHERE si.correspondence_id = i.current_scope_correspondence_id), '{}'),
      'ever', COALESCE((SELECT jsonb_agg(DISTINCT si.project_item_id) FROM scope_items si WHERE si.invitation_id = i.id), '[]'),
      'drafts', CASE WHEN (v_is_admin OR COALESCE(m.can_view_price, false)) THEN COALESCE((SELECT jsonb_agg(jsonb_build_object('id', c.id, 'note', c.detail_note, 'label', c.summary, 'payload', c.pending_scope_payload_json)) FROM correspondence c WHERE c.invitation_id = i.id AND c.delivery_status = 'pending_notify' AND c.pending_scope_payload_json IS NOT NULL), '[]') ELSE '[]'::jsonb END,
      'open', COALESCE((SELECT jsonb_agg(jsonb_build_object(
        'id', cl.id,
        'scope', cl.scope_kind,
        'status', cl.status,
        'question', cl.question,
        'title', NULLIF(BTRIM(cl.review_context->>'title'), ''),
        'guidance', NULLIF(BTRIM(cl.review_context->>'guidance'), ''),
        'lock', cl.lock_version,
        'due', cl.due_date,
        'blocking', COALESCE((cl.review_context->>'blocking')::boolean, false)
      )) FROM clarifications cl
      WHERE cl.invitation_id = i.id
        AND cl.status NOT IN ('resolved', 'accepted_deviation')
        AND ((v_is_admin OR COALESCE(m.can_view_price, false)) OR cl.issue_type NOT IN ('price_check', 'commercial'))), '[]'),
      'versions', COALESCE((SELECT jsonb_agg(jsonb_build_object('id', v.id, 'version', v.supplier_version_no, 'scopeId', v.based_on_scope_correspondence_id,
        'files', EXISTS(SELECT 1 FROM document_links dl WHERE dl.proposal_version_id = v.id AND dl.link_purposes_json ? 'quote') AND EXISTS(SELECT 1 FROM document_links dl WHERE dl.proposal_version_id = v.id AND dl.link_purposes_json ? 'tech_agreement'),
        'items', COALESCE((SELECT jsonb_agg(DISTINCT li.project_item_id) FROM quote_lines l JOIN quote_line_items li ON li.quote_line_id = l.id
          WHERE l.proposal_version_id = v.id AND l.response_type = 'offered' AND li.coverage_role IN ('supply_primary', 'supply_included')
          AND (l.pricing_role IN ('free_of_charge', 'included_in_line') OR (l.pricing_role IN ('single_item', 'bundle_total')
            AND (l.unit_price_decimal IS NOT NULL OR l.supplier_line_total_minor IS NOT NULL)))), '[]')))
        FROM supplier_proposals sp JOIN proposal_versions v ON v.id = sp.latest_version_id WHERE sp.invitation_id = i.id AND sp.status = 'active'), '[]')
    ) ORDER BY p.name, s.name, r.round_no DESC)
    FROM projects p
    LEFT JOIN project_members m ON m.project_id = p.id AND m.user_id = v_uid
    JOIN rfq_invitations i ON i.project_id = p.id
    JOIN suppliers s ON s.id = i.supplier_id
    JOIN rfq_rounds r ON r.id = i.round_id
    LEFT JOIN project_suppliers ps ON ps.project_id = p.id AND ps.supplier_id = i.supplier_id
    LEFT JOIN rfq_event_suppliers es ON es.project_id = p.id AND es.event_key = r.event_key AND es.supplier_id = i.supplier_id
    WHERE (v_is_admin OR (m.id IS NOT NULL AND m.role IN ('owner', 'editor', 'viewer')))
      AND (p.id = pid OR (pid IS NULL AND p.status = 'active'))
  ), '[]'::jsonb);
END;
$$;

-- ============================================================================
-- 4. 补齐 v2_cmd_record_correspondence / v2_cmd_undo_supplier_update 管理员穿透
-- ============================================================================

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
  req correspondence%ROWTYPE;
  inv rfq_invitations%ROWTYPE;
  parent correspondence%ROWTYPE;
  sid uuid := (p_payload->>'targetProposalId')::uuid;
  basis uuid := (p_payload->>'basedOnScopeId')::uuid;
  parent_id uuid := (p_payload->>'supplementTo')::uuid;
  at_time timestamptz(3) := COALESCE(NULLIF(p_payload->>'occurredAt', '')::timestamptz, clock_timestamp());
  idem text := NULLIF(btrim(p_payload->>'idempotencyKey'), '');
  actor text := NULLIF(btrim(p_payload->>'actorId'), '');
  is_update boolean;
  docs jsonb := COALESCE(p_payload->'documentLinks', '[]');
  v_doc jsonb;
  v_clar_id uuid;
  prior correspondence%ROWTYPE;
  v_final_lock integer;
  v_list_ver integer := 1;
BEGIN
  SELECT * INTO inv FROM rfq_invitations WHERE id = v_inv_id AND project_id = v_project_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND: invitation not found'; END IF;
  IF NOT (v2_rls_is_trusted_service_caller() OR v2_rls_can_write_price(v_project_id)) THEN
    RAISE EXCEPTION 'FORBIDDEN: 需要看价和写入权限'; END IF;

  SELECT * INTO prior FROM correspondence WHERE invitation_id = v_inv_id AND idempotency_key = idem;
  IF FOUND THEN
    IF prior.payload_hash IS DISTINCT FROM p_payload->>'payloadHash'
       OR (prior.target_proposal_id IS NOT NULL AND NOT EXISTS(SELECT FROM command_receipts
         WHERE project_id = v_project_id AND command_type = 'supplier_update' AND idempotency_key = prior.id::text
           AND response_json->>'actorId' = actor AND (v2_rls_is_trusted_service_caller() OR actor = v2_rls_uid())))
    THEN RAISE EXCEPTION 'IDEMPOTENCY_CONFLICT'; END IF;
    RETURN jsonb_build_object(
      'ok', true,
      'correspondenceId', prior.id,
      'invitationLockVersion', inv.lock_version,
      'replayed', true
    );
  END IF;

  IF parent_id IS NOT NULL THEN
    SELECT * INTO parent FROM correspondence WHERE id = parent_id AND invitation_id = v_inv_id
      AND direction = 'inbound' AND delivery_status = 'received' AND supplement_to IS NULL;
    IF NOT FOUND OR v_event_type IS DISTINCT FROM 'inbound_files' OR jsonb_array_length(docs) = 0 OR parent_id = v_corr_id
       OR at_time < COALESCE(parent.occurred_at, parent._created_at) THEN
      RAISE EXCEPTION 'LOCK_CONFLICT: 请选择有效主来件并核对补件时间与文件'; END IF;
  END IF;

  is_update := v_event_type = 'supplier_update' OR COALESCE(parent.event_type = 'supplier_update', false);
  IF is_update THEN
    IF parent_id IS NOT NULL THEN
      IF (sid IS NOT NULL AND sid <> parent.target_proposal_id) OR (basis IS NOT NULL AND basis <> parent.based_on_scope_id)
        OR EXISTS (SELECT FROM proposal_versions WHERE primary_correspondence_id = parent_id) THEN
        RAISE EXCEPTION 'LOCK_CONFLICT: 主动更新已发布或方案与范围不符'; END IF;
      sid := parent.target_proposal_id;
      basis := parent.based_on_scope_id;
    ELSE
      SELECT COALESCE(active_list_version_no, 1) INTO v_list_ver FROM projects WHERE id = v_project_id;
      IF v_list_ver > 1 AND basis IS NOT NULL AND basis = inv.current_scope_correspondence_id
         AND COALESCE((p_payload->>'syncActiveListScope')::boolean, true) THEN
        basis := v2_internal_sync_invitation_scope_to_active_list(
          v_project_id, v_inv_id, LEAST(at_time, CURRENT_TIMESTAMP) - interval '1 millisecond', NULLIF(p_payload->>'actorName', '')
        );
        SELECT * INTO inv FROM rfq_invitations WHERE id = v_inv_id AND project_id = v_project_id;
      END IF;
    END IF;
    IF actor IS NULL OR (NOT v2_rls_is_trusted_service_caller() AND actor IS DISTINCT FROM v2_rls_uid())
       OR (NOT v2_rls_is_admin_uid(actor) AND NOT EXISTS(
         SELECT FROM project_members WHERE project_id = v_project_id AND user_id = actor
           AND role IN ('owner', 'editor') AND can_view_price))
      THEN RAISE EXCEPTION 'FORBIDDEN: 登记身份不符'; END IF;
    IF v_direction IS DISTINCT FROM 'inbound' OR v_delivery_status IS DISTINCT FROM 'received'
       OR p_payload->>'requestId' IS NOT NULL OR jsonb_array_length(COALESCE(p_payload->'answeredClarificationIds', '[]')) <> 0
       OR sid IS NULL OR basis IS NULL OR inv.current_scope_correspondence_id IS DISTINCT FROM basis
       OR inv.lock_version IS DISTINCT FROM (p_payload->>'expectedLockVersion')::integer
       OR idem IS NULL OR NULLIF(btrim(p_payload->>'payloadHash'), '') IS NULL
       OR COALESCE(p_payload->>'summary', '') !~ '[^[:space:]]' OR jsonb_array_length(docs) = 0
       OR NOT EXISTS (SELECT FROM correspondence WHERE invitation_id = v_inv_id AND id = basis
          AND direction = 'outbound' AND delivery_status = 'notified' AND event_type IN ('initial_rfq', 'scope_change')
          AND COALESCE(occurred_at, _created_at) <= at_time) THEN
      RAISE EXCEPTION 'LOCK_CONFLICT: 主动更新须有当前方案、范围、锁、摘要和原件，不能关联我方要求'; END IF;
    PERFORM 1 FROM supplier_proposals WHERE id = sid AND invitation_id = v_inv_id AND latest_version_id IS NOT NULL FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'LOCK_CONFLICT: 本方案尚无首报或不属于本轮'; END IF;
  ELSIF sid IS NOT NULL OR basis IS NOT NULL OR v_event_type IS NULL
     OR (v_direction = 'inbound') IS DISTINCT FROM (v_event_type IN ('inbound_files', 'clarification_in'))
     OR v_event_type NOT IN ('inbound_files', 'clarification_in', 'follow_up', 'clarification_out')
     OR (v_direction = 'inbound') IS DISTINCT FROM (v_delivery_status = 'received') THEN
    RAISE EXCEPTION 'LOCK_CONFLICT: 请核对往来方向和类型';
  END IF;

  IF NOT v2_check_invitation_writable(v_project_id, v_inv_id, sid) THEN
    RAISE EXCEPTION 'LOCK_CONFLICT: 当前轮次或方案不可写'; END IF;

  IF v_direction = 'inbound' AND NOT is_update THEN
    SELECT * INTO req FROM correspondence WHERE id = (p_payload->>'requestId')::uuid AND invitation_id = v_inv_id
      AND direction = 'outbound' AND delivery_status = 'notified'
      AND event_type IN ('initial_rfq', 'scope_change', 'clarification_out', 'follow_up')
      AND NOT (event_type = 'follow_up' AND TRIM(COALESCE(summary, '')) IN ('撤回澄清', '停询通知', '撤回本轮询价'));
    IF NOT FOUND OR NOT EXISTS (SELECT 1 FROM correspondence c WHERE c.invitation_id = v_inv_id
      AND c.direction = 'outbound' AND c.delivery_status = 'notified' AND c.event_type IN ('initial_rfq', 'scope_change')
      AND COALESCE(c.occurred_at, c._created_at) <= COALESCE(req.occurred_at, req._created_at)) THEN
      RAISE EXCEPTION 'LOCK_CONFLICT: 请先登记本轮已发询价和对应的我方要求';
    END IF;
    IF COALESCE(req.occurred_at, req._created_at) > at_time THEN
      RAISE EXCEPTION 'LOCK_CONFLICT: 回复时间早于我方要求';
    END IF;
    IF parent_id IS NOT NULL THEN
      IF parent.request_id IS DISTINCT FROM req.id AND NOT EXISTS (
        SELECT FROM proposal_versions WHERE primary_correspondence_id = parent.id AND request_id = req.id
      ) THEN RAISE EXCEPTION 'LOCK_CONFLICT: 补件与我方要求不符'; END IF;
    ELSIF req.event_type <> 'clarification_out' AND (
      EXISTS (SELECT FROM correspondence c WHERE c.request_id = req.id AND c.direction = 'inbound'
        AND c.delivery_status = 'received' AND (c.event_type <> 'clarification_in' OR v_event_type <> 'inbound_files'))
      OR EXISTS (SELECT FROM proposal_versions v WHERE v.invitation_id = v_inv_id AND v.request_id = req.id)
    ) THEN RAISE EXCEPTION 'LOCK_CONFLICT: 此要求已有回复，补件请选择原回复'; END IF;
    IF EXISTS (SELECT 1 FROM jsonb_array_elements_text(COALESCE(p_payload->'answeredClarificationIds', '[]')) x
      WHERE NOT EXISTS (SELECT 1 FROM clarification_refs r JOIN clarifications q ON q.id = r.clarification_id
        WHERE r.clarification_id = x::uuid AND r.correspondence_id = req.id AND r.ref_role = 'outbound_correspondence'
          AND q.status IN ('sent', 'replied_pending_verify') AND q.scope_kind = 'supplier')) THEN
      RAISE EXCEPTION 'LOCK_CONFLICT: 澄清答复与我方要求不符';
    END IF;
  END IF;

  INSERT INTO correspondence (
    id, project_id, invitation_id, direction, event_type, delivery_status,
    target_proposal_id, based_on_scope_id, request_id, supplement_to, idempotency_key, payload_hash, occurred_at, channel, actor_name, summary, detail_note
  ) VALUES (
    v_corr_id, v_project_id, v_inv_id, v_direction, v_event_type, v_delivery_status,
    sid, basis, req.id, parent_id, idem, p_payload->>'payloadHash',
    at_time,
    COALESCE(NULLIF(p_payload->>'channel', ''), 'wechat'),
    NULLIF(p_payload->>'actorName', ''),
    p_payload->>'summary',
    NULLIF(p_payload->>'detailNote', '')
  );

  IF p_payload ? 'documentLinks' AND jsonb_typeof(p_payload->'documentLinks') = 'array' THEN
    FOR v_doc IN SELECT * FROM jsonb_array_elements(p_payload->'documentLinks') LOOP
      PERFORM 1 FROM documents d WHERE d.project_id = v_project_id AND d.id = (v_doc->>'documentId')::uuid
        AND d.doc_scope = 'project' AND (d.supplier_id IS NULL OR d.supplier_id = inv.supplier_id)
        AND (NOT is_update OR (d.contains_price AND d.content_sha256 ~ '^[a-f0-9]{64}$'
          AND d.file_size > 0 AND NULLIF(btrim(d.storage_path), '') IS NOT NULL)) FOR SHARE;
      IF NOT FOUND OR EXISTS (SELECT FROM document_links WHERE correspondence_id = v_corr_id
         AND document_id = (v_doc->>'documentId')::uuid) THEN
        RAISE EXCEPTION 'LOCK_CONFLICT: 附件重复、原件未受保护或厂家不一致'; END IF;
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

  v_final_lock := inv.lock_version;
  IF is_update THEN
    UPDATE rfq_invitations SET lock_version = lock_version + 1 WHERE id = v_inv_id RETURNING lock_version INTO v_final_lock;
    INSERT INTO command_receipts(project_id, command_type, idempotency_key, payload_hash, response_json)
      VALUES(v_project_id, 'supplier_update', v_corr_id::text, p_payload->>'payloadHash',
        jsonb_build_object('correspondenceId', v_corr_id, 'actorId', actor, 'registrationKey', idem));
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'correspondenceId', v_corr_id,
    'invitationLockVersion', v_final_lock
  );
END;
$$;

CREATE OR REPLACE FUNCTION v2_cmd_undo_supplier_update(p jsonb)
RETURNS jsonb
LANGUAGE plpgsql
AS $$
DECLARE
 pid uuid:=(p->>'projectId')::uuid;
 iid uuid:=(p->>'invitationId')::uuid;
 cid uuid:=(p->>'targetCorrespondenceId')::uuid;
 actor text:=nullif(btrim(p->>'actorId'),'');
 reason text:=nullif(btrim(p->>'undoReason'),'');
 idem text:=nullif(btrim(p->>'idempotencyKey'),'');
 inv rfq_invitations%ROWTYPE;
 src correspondence%ROWTYPE;
 prior command_receipts%ROWTYPE;
 batch uuid[]; docs uuid[]; result jsonb;
BEGIN
 IF actor IS NULL OR NOT (v2_rls_is_trusted_service_caller() OR
    (v2_rls_can_write_price(pid) AND actor=v2_rls_uid()))
    OR (NOT v2_rls_is_admin_uid(actor) AND NOT EXISTS(SELECT FROM project_members WHERE project_id=pid AND user_id=actor
      AND role IN ('owner','editor') AND can_view_price)) THEN
    RAISE EXCEPTION 'FORBIDDEN: 需要真实登记身份和看价写入权限'; END IF;
 IF coalesce(reason,'') !~ '[^[:space:]]' OR idem IS NULL OR nullif(btrim(p->>'payloadHash'),'') IS NULL
   THEN RAISE EXCEPTION 'INVALID_REASON: 请提供撤销原因和幂等键'; END IF;
 SELECT * INTO inv FROM rfq_invitations WHERE project_id=pid AND id=iid FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND: 找不到询价'; END IF;
 SELECT * INTO prior FROM command_receipts WHERE project_id=pid AND command_type='undo_supplier_update' AND idempotency_key=idem;
 IF FOUND THEN
   IF prior.payload_hash IS DISTINCT FROM p->>'payloadHash' OR prior.response_json->>'actorId' IS DISTINCT FROM actor
      OR prior.response_json->>'correspondenceId' IS DISTINCT FROM cid::text
     THEN RAISE EXCEPTION 'IDEMPOTENCY_CONFLICT'; END IF;
   RETURN (prior.response_json-'batch'-'reason')||'{"replayed":true}'::jsonb;
 END IF;
 SELECT * INTO src FROM correspondence WHERE id=cid AND invitation_id=iid AND event_type='supplier_update'
    AND delivery_status='received' AND supplement_to IS NULL;
 IF NOT FOUND OR inv.lock_version IS DISTINCT FROM (p->>'expectedLockVersion')::int
    OR NOT v2_check_invitation_writable(pid,iid,src.target_proposal_id)
   THEN RAISE EXCEPTION 'LOCK_CONFLICT: 来件已失效、已锁定或询价已变化'; END IF;
 IF NOT EXISTS (SELECT FROM command_receipts r WHERE r.project_id=pid AND r.command_type='supplier_update'
   AND r.idempotency_key=cid::text AND r.payload_hash=src.payload_hash
   AND (r.response_json->>'actorId'=actor OR v2_rls_is_admin_uid(actor) OR EXISTS (SELECT FROM project_members WHERE project_id=pid AND user_id=actor AND role='owner')))
   THEN RAISE EXCEPTION 'FORBIDDEN: 仅原登记人或项目负责人可撤销'; END IF;
 PERFORM 1 FROM supplier_proposals WHERE invitation_id=iid ORDER BY id FOR UPDATE;
 SELECT array_agg(id) INTO batch FROM (
   SELECT id FROM correspondence WHERE invitation_id=iid AND (id=cid OR supplement_to=cid)
     AND delivery_status='received' AND target_proposal_id=src.target_proposal_id ORDER BY id FOR UPDATE
 ) locked;
 SELECT coalesce(array_agg(document_id),'{}') INTO docs FROM document_links WHERE correspondence_id=ANY(batch);
 IF NOT coalesce(cid=ANY(batch),false)
   OR EXISTS(SELECT FROM proposal_versions WHERE based_on_scope_correspondence_id=ANY(batch))
   OR EXISTS(SELECT FROM correspondence WHERE (request_id=ANY(batch) OR supplement_to=ANY(batch))
              AND delivery_status<>'cancelled' AND NOT id=ANY(batch))
   OR EXISTS(SELECT FROM proposal_versions WHERE primary_correspondence_id=ANY(batch) OR request_id=ANY(batch))
   OR EXISTS(SELECT FROM clarification_refs WHERE correspondence_id=ANY(batch))
   OR EXISTS(SELECT FROM document_links WHERE document_id=ANY(docs)
               AND (proposal_version_id IS NOT NULL OR clarification_id IS NOT NULL))
   OR EXISTS(SELECT FROM quote_lines WHERE project_id=pid AND source_document_id=ANY(docs))
   OR EXISTS(SELECT FROM clarifications WHERE project_id=pid AND source_document_id=ANY(docs))
   OR EXISTS(SELECT FROM unnest(batch||docs) ref(id) WHERE
       EXISTS(SELECT FROM supplier_proposals s WHERE s.project_id=pid AND strpos(lower(s.draft_payload_json::text),ref.id::text)>0)
       OR EXISTS(SELECT FROM agreement_reviews a WHERE a.project_id=pid AND strpos(lower(a.sheet::text),ref.id::text)>0)
       OR EXISTS(SELECT FROM clarifications q WHERE q.project_id=pid AND strpos(lower(q.review_context::text),ref.id::text)>0))
 THEN RAISE EXCEPTION 'LOCK_CONFLICT: 来件或附件已被引用，请保留依据'; END IF;
 result:=jsonb_build_object('ok',true,'correspondenceId',cid,'actorId',actor,'affected',cardinality(batch),'replayed',false);
 INSERT INTO command_receipts(project_id,command_type,idempotency_key,payload_hash,response_json)
   VALUES(pid,'undo_supplier_update',idem,p->>'payloadHash',result||jsonb_build_object('batch',batch,'reason',reason));
 UPDATE correspondence SET delivery_status='cancelled',cancelled_at=current_timestamp,cancelled_by=actor,cancel_reason=reason
   WHERE id=ANY(batch);
 IF EXISTS(SELECT FROM correspondence WHERE id=ANY(batch) AND delivery_status<>'cancelled')
   THEN RAISE EXCEPTION 'LOCK_CONFLICT: 来件状态变化，撤销未完成'; END IF;
 UPDATE rfq_invitations SET lock_version=lock_version+1 WHERE id=iid;
 RETURN result;
END;
$$;

-- ============================================================================
-- 5. 项目成员管理 & 管理员同步原子函数（仅管理员可调用）
-- ============================================================================

CREATE OR REPLACE FUNCTION v2_qry_project_members(p_project_id uuid)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = workspace_your_app_schema, pg_catalog, pg_temp
AS $$
BEGIN
  IF NOT (v2_rls_is_trusted_service_caller() OR v2_rls_is_owner(p_project_id)) THEN
    RAISE EXCEPTION 'FORBIDDEN: 仅管理员可查看项目成员';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM projects WHERE id = p_project_id) THEN
    RAISE EXCEPTION 'NOT_FOUND: 项目不存在';
  END IF;

  RETURN COALESCE((
    SELECT jsonb_agg(
      jsonb_build_object(
        'id', pm.id,
        'projectId', pm.project_id,
        'userId', pm.user_id,
        'userName', pm.user_name,
        'role', pm.role,
        'canViewPrice', pm.can_view_price,
        'accessLevel', CASE
          WHEN pm.role = 'owner' THEN 'owner'
          WHEN pm.role = 'editor' THEN 'operator'
          WHEN pm.can_view_price THEN 'viewer_with_price'
          ELSE 'viewer_no_price'
        END,
        'createdAt', pm._created_at,
        'updatedAt', pm._updated_at
      ) ORDER BY
        CASE pm.role WHEN 'owner' THEN 0 WHEN 'editor' THEN 1 ELSE 2 END,
        pm.can_view_price DESC,
        pm._created_at ASC
    )
    FROM project_members pm
    WHERE pm.project_id = p_project_id
  ), '[]'::jsonb);
END;
$$;

CREATE OR REPLACE FUNCTION v2_cmd_upsert_project_member(p_payload jsonb)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = workspace_your_app_schema, pg_catalog, pg_temp
AS $$
DECLARE
  v_pid uuid := (p_payload->>'projectId')::uuid;
  v_target_uid text := NULLIF(BTRIM(COALESCE(p_payload->>'userId', '')), '');
  v_target_name text := NULLIF(BTRIM(COALESCE(p_payload->>'userName', '')), '');
  v_level text := NULLIF(BTRIM(COALESCE(p_payload->>'accessLevel', '')), '');
  v_role varchar(16);
  v_price boolean;
  v_existing project_members%ROWTYPE;
  v_row project_members%ROWTYPE;
BEGIN
  IF NOT (v2_rls_is_trusted_service_caller() OR v2_rls_is_admin()) THEN
    RAISE EXCEPTION 'FORBIDDEN: 仅管理员可管理项目成员';
  END IF;
  IF v_target_uid IS NULL OR v_target_uid = 'anonymous' THEN
    RAISE EXCEPTION 'INVALID_MEMBER: 请选择有效的飞书成员';
  END IF;
  PERFORM 1 FROM projects WHERE id = v_pid FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_FOUND: 项目不存在';
  END IF;

  IF v_level = 'operator' THEN
    v_role := 'editor';
    v_price := true;
  ELSIF v_level = 'viewer_with_price' THEN
    v_role := 'viewer';
    v_price := true;
  ELSIF v_level = 'viewer_no_price' THEN
    v_role := 'viewer';
    v_price := false;
  ELSIF v_level = 'owner' THEN
    v_role := 'owner';
    v_price := true;
  ELSE
    RAISE EXCEPTION 'INVALID_MEMBER: 不支持的权限档位（仅支持 operator / viewer_with_price / viewer_no_price）';
  END IF;

  SELECT * INTO v_existing
  FROM project_members
  WHERE project_id = v_pid AND user_id = v_target_uid
  FOR UPDATE;

  IF FOUND THEN
    UPDATE project_members
    SET role = v_role,
        can_view_price = v_price,
        user_name = COALESCE(v_target_name, user_name),
        _updated_at = CURRENT_TIMESTAMP
    WHERE id = v_existing.id
    RETURNING * INTO v_row;
  ELSE
    INSERT INTO project_members (project_id, user_id, user_name, role, can_view_price)
    VALUES (v_pid, v_target_uid, COALESCE(v_target_name, v_target_uid), v_role, v_price)
    RETURNING * INTO v_row;
  END IF;

  RETURN jsonb_build_object(
    'id', v_row.id,
    'projectId', v_row.project_id,
    'userId', v_row.user_id,
    'userName', v_row.user_name,
    'role', v_row.role,
    'canViewPrice', v_row.can_view_price,
    'accessLevel', CASE
      WHEN v_row.role = 'owner' THEN 'owner'
      WHEN v_row.role = 'editor' THEN 'operator'
      WHEN v_row.can_view_price THEN 'viewer_with_price'
      ELSE 'viewer_no_price'
    END,
    'createdAt', v_row._created_at,
    'updatedAt', v_row._updated_at
  );
END;
$$;

CREATE OR REPLACE FUNCTION v2_cmd_remove_project_member(p_payload jsonb)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = workspace_your_app_schema, pg_catalog, pg_temp
AS $$
DECLARE
  v_pid uuid := (p_payload->>'projectId')::uuid;
  v_target_uid text := NULLIF(BTRIM(COALESCE(p_payload->>'userId', '')), '');
  v_deleted uuid;
BEGIN
  IF NOT (v2_rls_is_trusted_service_caller() OR v2_rls_is_admin()) THEN
    RAISE EXCEPTION 'FORBIDDEN: 仅管理员可移除项目成员';
  END IF;
  IF v_target_uid IS NULL THEN
    RAISE EXCEPTION 'INVALID_MEMBER: 缺少成员标识';
  END IF;
  PERFORM 1 FROM projects WHERE id = v_pid FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_FOUND: 项目不存在';
  END IF;

  DELETE FROM project_members
  WHERE project_id = v_pid AND user_id = v_target_uid
  RETURNING id INTO v_deleted;

  IF v_deleted IS NULL THEN
    RAISE EXCEPTION 'NOT_FOUND: 该成员不在本项目名单中';
  END IF;

  RETURN jsonb_build_object('deleted', true, 'projectId', v_pid, 'userId', v_target_uid);
END;
$$;

CREATE OR REPLACE FUNCTION v2_cmd_sync_admin_maintainer(p_user_id text, p_grant boolean)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = workspace_your_app_schema, pg_catalog, pg_temp
AS $$
DECLARE
  v_uid text := NULLIF(BTRIM(COALESCE(p_user_id, '')), '');
  v_cnt int;
BEGIN
  IF NOT (v2_rls_is_trusted_service_caller() OR v2_rls_is_admin()) THEN
    RAISE EXCEPTION 'FORBIDDEN: 仅管理员可调整管理员名单';
  END IF;
  IF v_uid IS NULL OR v_uid = 'anonymous' THEN
    RAISE EXCEPTION 'INVALID_MEMBER: 缺少有效的管理员标识';
  END IF;

  IF p_grant THEN
    INSERT INTO supplier_maintainers (user_id)
    VALUES (v_uid)
    ON CONFLICT (user_id) DO NOTHING;
  ELSE
    SELECT COUNT(*)::int INTO v_cnt FROM supplier_maintainers WHERE user_id <> v_uid;
    IF v_cnt = 0 THEN
      RAISE EXCEPTION 'LOCK_CONFLICT: 系统至少保留一名管理员，无法移除最后一位管理员';
    END IF;
    DELETE FROM supplier_maintainers WHERE user_id = v_uid;
  END IF;

  RETURN jsonb_build_object('ok', true, 'userId', v_uid, 'isAdmin', p_grant);
END;
$$;
