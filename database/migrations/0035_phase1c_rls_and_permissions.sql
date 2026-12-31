-- Phase 1C: 极简两档权限（能看 viewer / 能操作 editor|owner + can_view_price）与全 30 表逐动作 RLS 收紧
-- 遵循平台约束：纯前向迁移，不使用 DO $$ 块，所有 SECURITY DEFINER 辅助函数均显式锁定 search_path 且仅返回最小必要布尔/数量值，绝不泄露价格。

-- ============================================================
-- 1. 非递归 RLS 判定辅助函数（消除 project_members 自引用递归）
-- ============================================================
CREATE OR REPLACE FUNCTION v2_rls_uid()
RETURNS text
LANGUAGE sql
STABLE
SECURITY INVOKER
AS $$
  SELECT CASE
    WHEN NULLIF(BTRIM(COALESCE(current_setting('app.user_id', true), '')), '') IN ('anonymous') THEN NULL
    ELSE NULLIF(BTRIM(COALESCE(current_setting('app.user_id', true), '')), '')
  END
$$;

CREATE OR REPLACE FUNCTION v2_rls_is_authenticated_caller()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = workspace_your_app_schema, pg_catalog
AS $$
  SELECT current_setting('role', true) = 'authenticated_workspace_your_app_schema'
      OR session_user = 'authenticated_workspace_your_app_schema'
$$;

CREATE OR REPLACE FUNCTION v2_rls_is_member(p_pid uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = workspace_your_app_schema, pg_catalog
AS $$
  SELECT v2_rls_uid() IS NOT NULL AND EXISTS (
    SELECT 1 FROM project_members m
    WHERE m.project_id = p_pid
      AND m.user_id = v2_rls_uid()
      AND m.role IN ('owner', 'editor', 'viewer')
  )
$$;

CREATE OR REPLACE FUNCTION v2_rls_is_writer(p_pid uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = workspace_your_app_schema, pg_catalog
AS $$
  SELECT v2_rls_uid() IS NOT NULL AND EXISTS (
    SELECT 1 FROM project_members m
    WHERE m.project_id = p_pid
      AND m.user_id = v2_rls_uid()
      AND m.role IN ('owner', 'editor')
  )
$$;

CREATE OR REPLACE FUNCTION v2_rls_is_owner(p_pid uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = workspace_your_app_schema, pg_catalog
AS $$
  SELECT v2_rls_uid() IS NOT NULL AND EXISTS (
    SELECT 1 FROM project_members m
    WHERE m.project_id = p_pid
      AND m.user_id = v2_rls_uid()
      AND m.role = 'owner'
  )
$$;

CREATE OR REPLACE FUNCTION v2_rls_can_view_price(p_pid uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = workspace_your_app_schema, pg_catalog
AS $$
  SELECT v2_rls_uid() IS NOT NULL AND EXISTS (
    SELECT 1 FROM project_members m
    WHERE m.project_id = p_pid
      AND m.user_id = v2_rls_uid()
      AND m.can_view_price = true
      AND m.role IN ('owner', 'editor', 'viewer')
  )
$$;

CREATE OR REPLACE FUNCTION v2_rls_can_write_price(p_pid uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = workspace_your_app_schema, pg_catalog
AS $$
  SELECT v2_rls_uid() IS NOT NULL AND EXISTS (
    SELECT 1 FROM project_members m
    WHERE m.project_id = p_pid
      AND m.user_id = v2_rls_uid()
      AND m.can_view_price = true
      AND m.role IN ('owner', 'editor')
  )
$$;

CREATE OR REPLACE FUNCTION v2_rls_is_supplier_maintainer()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = workspace_your_app_schema, pg_catalog
AS $$
  SELECT v2_rls_uid() IS NOT NULL AND EXISTS (
    SELECT 1 FROM supplier_maintainers sm
    WHERE sm.user_id = v2_rls_uid()
  )
$$;

CREATE OR REPLACE FUNCTION v2_rls_is_any_project_member()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = workspace_your_app_schema, pg_catalog
AS $$
  SELECT v2_rls_uid() IS NOT NULL AND EXISTS (
    SELECT 1 FROM project_members m
    WHERE m.user_id = v2_rls_uid()
      AND m.role IN ('owner', 'editor', 'viewer')
  )
$$;

CREATE OR REPLACE FUNCTION v2_rls_can_create_project()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = workspace_your_app_schema, pg_catalog
AS $$
  SELECT v2_rls_uid() IS NOT NULL AND (
    EXISTS (SELECT 1 FROM supplier_maintainers sm WHERE sm.user_id = v2_rls_uid())
    OR EXISTS (
      SELECT 1 FROM project_members m
      WHERE m.user_id = v2_rls_uid() AND m.role IN ('owner', 'editor')
    )
    OR NOT EXISTS (SELECT 1 FROM projects)
  )
$$;

CREATE OR REPLACE FUNCTION v2_rls_doc_contains_price(p_doc_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = workspace_your_app_schema, pg_catalog
AS $$
  SELECT COALESCE((
    SELECT d.contains_price FROM documents d
    WHERE d.id = p_doc_id
      AND (
        NOT v2_rls_is_authenticated_caller()
        OR (d.project_id IS NOT NULL AND v2_rls_is_member(d.project_id))
        OR (d.project_id IS NULL AND (v2_rls_is_supplier_maintainer() OR v2_rls_is_any_project_member()))
      )
  ), true)
$$;

-- ============================================================
-- 2. 防业务完整性失明辅助函数（无看价权 editor 仍受已锁数量、锁定询价、修订附件、资料完整度保护）
-- ============================================================
CREATE OR REPLACE FUNCTION v2_internal_awarded_item_qty(p_project_id uuid, p_item_id uuid)
RETURNS numeric
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = workspace_your_app_schema, pg_catalog
AS $$
  SELECT sum((e->>'qty')::numeric)
  FROM purchase_awards aw
  CROSS JOIN LATERAL jsonb_array_elements(aw.entries) e
  WHERE (NOT v2_rls_is_authenticated_caller() OR v2_rls_is_member(p_project_id))
    AND aw.project_id = p_project_id
    AND aw.withdrawn_at IS NULL
    AND e->>'itemId' = p_item_id::text
$$;

CREATE OR REPLACE FUNCTION v2_guard_award_quantity()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
AS $$
DECLARE
  used numeric;
  demand record;
BEGIN
  used := v2_internal_awarded_item_qty(OLD.project_id, OLD.id);
  IF used IS NOT NULL THEN
    SELECT quantity_num, unit INTO demand
    FROM item_requirement_revisions
    WHERE id = NEW.current_revision_id;
    IF NEW.item_code <> OLD.item_code
       OR NEW.status <> 'active'
       OR NEW.item_kind <> 'demand'
       OR demand.quantity_num IS NULL
       OR demand.quantity_num < used
       OR demand.unit IS DISTINCT FROM (
         SELECT unit FROM item_requirement_revisions WHERE id = OLD.current_revision_id
       ) THEN
      RAISE EXCEPTION 'LOCK_CONFLICT: % 已锁 %，请先核对锁定结果再修改', OLD.item_code, used;
    END IF;
  END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION v2_is_inquiry_locked(iid uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = workspace_your_app_schema, pg_catalog
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM rfq_invitations i
    JOIN rfq_rounds r ON r.id = i.round_id
    JOIN purchase_awards a
      ON a.project_id = i.project_id
     AND a.event_key = r.event_key
     AND a.supplier_id = i.supplier_id
     AND a.withdrawn_at IS NULL
    WHERE i.id = iid
      AND (NOT v2_rls_is_authenticated_caller() OR v2_rls_is_member(i.project_id))
  )
$$;

CREATE OR REPLACE FUNCTION v2_internal_item_revision_doc_links(p_project_id uuid, p_rev_id uuid)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = workspace_your_app_schema, pg_catalog
AS $$
  SELECT COALESCE(
    jsonb_agg(jsonb_build_object('documentId', dl.document_id, 'purposes', dl.link_purposes_json)),
    '[]'::jsonb
  )
  FROM document_links dl
  WHERE (NOT v2_rls_is_authenticated_caller() OR v2_rls_is_writer(p_project_id))
    AND dl.project_id = p_project_id
    AND dl.item_requirement_revision_id = p_rev_id
$$;

CREATE OR REPLACE FUNCTION v2_internal_version_doc_purposes(p_project_id uuid, p_ver_id uuid)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = workspace_your_app_schema, pg_catalog
AS $$
  SELECT COALESCE(jsonb_agg(dl.link_purposes_json), '[]'::jsonb)
  FROM document_links dl
  WHERE (NOT v2_rls_is_authenticated_caller() OR v2_rls_is_member(p_project_id))
    AND dl.project_id = p_project_id
    AND dl.proposal_version_id = p_ver_id
$$;

CREATE OR REPLACE FUNCTION v2_internal_project_proposal_meta(p_project_id uuid)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = workspace_your_app_schema, pg_catalog
AS $$
  SELECT CASE
    WHEN v2_rls_is_authenticated_caller() AND NOT v2_rls_is_member(p_project_id) THEN '[]'::jsonb
    ELSE COALESCE((
      SELECT jsonb_agg(
        jsonb_build_object(
          'id', p.id,
          'invitationId', p.invitation_id,
          'proposalCode', p.proposal_code,
          'status', p.status,
          'latestVersionId', p.latest_version_id
        ) ORDER BY p._created_at ASC
      )
      FROM supplier_proposals p
      WHERE p.project_id = p_project_id
    ), '[]'::jsonb)
  END
$$;

CREATE OR REPLACE FUNCTION v2_internal_project_version_completeness(p_project_id uuid)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = workspace_your_app_schema, pg_catalog
AS $$
  SELECT CASE
    WHEN v2_rls_is_authenticated_caller() AND NOT v2_rls_is_member(p_project_id) THEN '[]'::jsonb
    ELSE COALESCE((
      SELECT jsonb_agg(
        jsonb_build_object(
          'id', v.id,
          'proposalId', v.proposal_id,
          'invitationId', v.invitation_id,
          'supplierVersionNo', v.supplier_version_no,
          'entryRevision', v.entry_revision,
          'basedOnScopeCorrespondenceId', v.based_on_scope_correspondence_id,
          'createdAt', v._created_at,
          'docPurposes', COALESCE(vdp.purposes, '[]'::jsonb)
        ) ORDER BY v.supplier_version_no DESC, v.entry_revision DESC
      )
      FROM proposal_versions v
      LEFT JOIN (
        SELECT proposal_version_id, jsonb_agg(link_purposes_json) AS purposes
        FROM document_links
        WHERE project_id = p_project_id AND proposal_version_id IS NOT NULL
        GROUP BY proposal_version_id
      ) vdp ON vdp.proposal_version_id = v.id
      WHERE v.project_id = p_project_id
    ), '[]'::jsonb)
  END
$$;

CREATE OR REPLACE FUNCTION v2_internal_correspondence_has_docs(p_project_id uuid, p_corr_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = workspace_your_app_schema, pg_catalog
AS $$
  SELECT (NOT v2_rls_is_authenticated_caller() OR v2_rls_is_member(p_project_id))
    AND EXISTS (
      SELECT 1 FROM document_links dl
      WHERE dl.project_id = p_project_id AND dl.correspondence_id = p_corr_id
    )
$$;

-- 更新 v2_qry_overview_bundle（保留 0006 全部口径，无看价成员通过最小授权完整度函数获知已收/缺件状态，绝不泄露价格）
CREATE OR REPLACE FUNCTION v2_qry_overview_bundle(p_project_id uuid, p_user_id text)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
AS $$
DECLARE
  v_access jsonb;
  v_proj projects%ROWTYPE;
BEGIN
  v_access := v2_resolve_project_access(p_project_id, p_user_id);
  IF v_access IS NULL THEN
    RETURN jsonb_build_object('notFound', true);
  END IF;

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
        AND (
          pi.parent_id IS NULL
          OR NOT EXISTS (
            SELECT 1 FROM project_items parent_pi
            WHERE parent_pi.id = pi.parent_id
              AND parent_pi.project_id = p_project_id
              AND parent_pi.status = 'active'
          )
        )
    ),
    'activeSubDemandItemCount', (
      SELECT COUNT(*)::int
      FROM project_items pi
      WHERE pi.project_id = p_project_id
        AND pi.status = 'active'
        AND pi.item_kind = 'demand'
        AND pi.parent_id IS NOT NULL
        AND EXISTS (
          SELECT 1 FROM project_items parent_pi
          WHERE parent_pi.id = pi.parent_id
            AND parent_pi.project_id = p_project_id
            AND parent_pi.status = 'active'
        )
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
        WHERE c.project_id = p_project_id AND c.direction = 'inbound'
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
        GROUP BY invitation_id
      ) t
    ), '[]'::jsonb),
    'projectLevelOpenClars', (
      SELECT COUNT(*)::int
      FROM clarifications
      WHERE project_id = p_project_id
        AND invitation_id IS NULL
        AND status NOT IN ('resolved', 'accepted_deviation')
    ),
    'validScenarioCount', (
      SELECT COUNT(*)::int
      FROM comparison_scenarios
      WHERE project_id = p_project_id AND is_combination_valid = true
    ),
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

-- 更新 v2_qry_proposals_bundle：对无看价成员不返回含价文件 ID 与文件名，仍保留用途供完整度统计
CREATE OR REPLACE FUNCTION v2_qry_proposals_bundle(
  p_project_id uuid,
  p_user_id text,
  p_invitation_id uuid DEFAULT NULL,
  p_version_ids uuid[] DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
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
          'hasDraft', (p.draft_payload_json IS NOT NULL),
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
          'recordChangeReason', v.record_change_reason,
          'recordChangeNote', v.record_change_note,
          'supplierDocNo', v.supplier_doc_no,
          'triggerType', v.trigger_type,
          'basedOnScopeCorrespondenceId', v.based_on_scope_correspondence_id,
          'primaryCorrespondenceId', v.primary_correspondence_id,
          'quoteDate', v.quote_date,
          'validUntil', v.valid_until,
          'deliveryTerms', v.delivery_terms,
          'currency', v.currency,
          'minorUnit', v.minor_unit,
          'coverTotalMinor', CASE WHEN v_can_view_price AND v.cover_total_minor IS NOT NULL THEN v.cover_total_minor::text ELSE NULL END,
          'taxMode', v.tax_mode,
          'taxRate', v.tax_rate::text,
          'commercialTermsJson', v.commercial_terms_json,
          'commercialConditionsJson', v.commercial_conditions_json,
          'notes', v.notes,
          'createdAt', v._created_at
        ) ORDER BY v.supplier_version_no DESC, v.entry_revision DESC
      )
      FROM proposal_versions v
      WHERE v.id = ANY(v_ver_ids)
    ), '[]'::jsonb),

    'lines', COALESCE((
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
          'sourceDocumentId', ln.source_document_id,
          'sourcePageRef', ln.source_page_ref,
          'techNote', ln.tech_note,
          'supplierRequirements', CASE WHEN v_can_view_price THEN ln.supplier_requirements ELSE NULL END,
          'deviationNote', ln.deviation_note,
          'conditionNote', ln.condition_note,
          'deviationLevel', CASE WHEN v_can_view_price THEN v2_review_level(ln) ELSE ln.deviation_level END,
          'recordedLevel', ln.deviation_level,
          'confirmedUnit', CASE WHEN v_can_view_price THEN v2_review_unit(ln) END,
          'feeBindingMode', ln.fee_binding_mode,
          'requiredWithQuoteLineId', ln.required_with_quote_line_id
        ) ORDER BY ln.line_no ASC
      )
      FROM quote_lines ln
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

    'docLinks', CASE
      WHEN v_can_view_price THEN COALESCE((
        SELECT jsonb_agg(
          jsonb_build_object(
            'proposalVersionId', dl.proposal_version_id,
            'documentId', dl.document_id,
            'fileName', COALESCE(d.file_name, '原件'),
            'containsPrice', COALESCE(d.contains_price, false),
            'purposes', dl.link_purposes_json
          )
        )
        FROM document_links dl
        LEFT JOIN documents d ON d.id = dl.document_id
        WHERE dl.proposal_version_id = ANY(v_ver_ids)
      ), '[]'::jsonb)
      ELSE COALESCE((
        SELECT jsonb_agg(
          jsonb_build_object(
            'proposalVersionId', vid,
            'documentId', NULL,
            'fileName', NULL,
            'containsPrice', true,
            'purposes', p_elem
          )
        )
        FROM unnest(v_ver_ids) AS vid
        CROSS JOIN LATERAL jsonb_array_elements(v2_internal_version_doc_purposes(p_project_id, vid)) AS p_elem
      ), '[]'::jsonb)
    END
  );
END;
$$;

-- 更新 v2_qry_invitation_workspace：读取历史发函范围快照时优先采用冻结的 snapshot_item_code
CREATE OR REPLACE FUNCTION v2_qry_invitation_workspace(
  p_project_id uuid,
  p_user_id text,
  p_invitation_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
AS $$
DECLARE
  v_access jsonb;
  v_scope_corr_id uuid;
  v_prev_scope_corr_id uuid;
  v_scope_snapshot jsonb := NULL;
BEGIN
  v_access := v2_resolve_project_access(p_project_id, p_user_id);
  IF v_access IS NULL THEN
    RETURN jsonb_build_object('notFound', true);
  END IF;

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
        WHERE id=v_scope_corr_id AND project_id=p_project_id),
      'prevScopeCorrespondenceId', v_prev_scope_corr_id,
      'items', COALESCE((
        SELECT jsonb_agg(
          jsonb_build_object(
            'id', sc.id,
            'correspondenceId', sc.correspondence_id,
            'projectItemId', sc.project_item_id,
            'itemCode', COALESCE(sc.snapshot_item_code, pi.item_code, ''),
            'itemKind', COALESCE(pi.item_kind, 'demand'),
            'itemRequirementRevisionId', sc.item_requirement_revision_id,
            'revisionNo', COALESCE(sr.revision_no, 1),
            'snapshotName', COALESCE(sr.name, ''),
            'snapshotModelSpec', sr.model_spec,
            'snapshotQuantityRaw', sr.quantity_raw,
            'snapshotQuantityNum', sr.quantity_num::text,
            'snapshotUnit', sr.unit,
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
          'deliveryStatus', c.delivery_status,
          'prevScopeCorrespondenceId', c.prev_scope_correspondence_id,
          'pendingScopePayload', c.pending_scope_payload_json,
          'occurredAt', c.occurred_at,
          'channel', c.channel,
          'actorName', c.actor_name,
          'summary', c.summary,
          'detailNote', c.detail_note,
          'createdAt', c._created_at,
          'documentIds', COALESCE(cdl.doc_ids, '[]'::jsonb),
          'scopeItemCount', csc.cnt
        ) ORDER BY c.occurred_at DESC NULLS LAST, c._created_at DESC
      )
      FROM correspondence c
      LEFT JOIN (
        SELECT correspondence_id, jsonb_agg(document_id) AS doc_ids
        FROM document_links
        WHERE project_id = p_project_id AND correspondence_id IS NOT NULL
        GROUP BY correspondence_id
      ) cdl ON cdl.correspondence_id = c.id
      LEFT JOIN (
        SELECT correspondence_id, COUNT(*)::int AS cnt
        FROM scope_items
        WHERE project_id = p_project_id
        GROUP BY correspondence_id
      ) csc ON csc.correspondence_id = c.id
      WHERE c.project_id = p_project_id AND c.invitation_id = p_invitation_id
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
          'sourceDocumentId', cl.source_document_id,
          'sourcePageRef', cl.source_page_ref,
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
      WHERE cl.project_id = p_project_id AND cl.invitation_id = p_invitation_id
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

-- 更新 v2_cmd_requirement_sheet：复制原修订附件关联改走防失明辅助函数，避免无看价 editor 丢附件
CREATE OR REPLACE FUNCTION v2_cmd_requirement_sheet(p jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER AS $$
DECLARE
  pid uuid := (p->>'projectId')::uuid;
  idem text := nullif(p->>'idempotencyKey','');
  receipt record;
  ch jsonb;
  existing project_items%ROWTYPE;
  parent uuid;
  docs jsonb;
  result jsonb;
  saved jsonb := '[]';
  changed uuid[] := '{}';
  affected jsonb;
BEGIN
  IF idem IS NULL OR jsonb_array_length(p->'rows') < 1 THEN
    RAISE EXCEPTION 'LOCK_CONFLICT: 缺少本次保存标识或设备';
  END IF;
  PERFORM 1 FROM projects WHERE id=pid AND status='active' FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'LOCK_CONFLICT: 项目不可编辑'; END IF;
  SELECT * INTO receipt FROM command_receipts WHERE project_id=pid AND command_type='requirement_sheet' AND idempotency_key=idem;
  IF FOUND THEN
    IF receipt.payload_hash <> p->>'payloadHash' THEN RAISE EXCEPTION 'IDEMPOTENCY_CONFLICT'; END IF;
    RETURN receipt.response_json;
  END IF;
  PERFORM 1 FROM project_items WHERE project_id=pid ORDER BY id FOR UPDATE;
  FOR ch IN SELECT value FROM jsonb_array_elements(p->'rows') ORDER BY nullif(value->>'parentCode','') IS NOT NULL LOOP
    parent := null;
    IF nullif(ch->>'parentCode','') IS NOT NULL THEN
      SELECT id INTO parent FROM project_items WHERE project_id=pid AND item_code=ch->>'parentCode' AND parent_id IS NULL;
      IF parent IS NULL THEN RAISE EXCEPTION 'LOCK_CONFLICT: 找不到所属主项 %',ch->>'parentCode'; END IF;
    END IF;
    docs := '[]';
    IF nullif(ch->>'itemId','') IS NOT NULL THEN
      SELECT * INTO existing FROM project_items WHERE id=(ch->>'itemId')::uuid AND project_id=pid
        AND lock_version=(ch->>'expectedLockVersion')::int;
      IF NOT FOUND THEN RAISE EXCEPTION 'LOCK_CONFLICT: % 已被修改，请重新核对',ch->>'itemCode'; END IF;
      IF parent=existing.id OR (parent IS NOT NULL AND EXISTS(SELECT 1 FROM project_items WHERE parent_id=existing.id)) THEN
        RAISE EXCEPTION 'LOCK_CONFLICT: 请先调整主项配套关系';
      END IF;
      IF (ch->>'metadataOnly')::boolean THEN
        UPDATE project_items SET tags_json=ch->'tags',category_path=nullif(ch->>'categoryPath',''),item_code=ch->>'itemCode',
          parent_id=parent,item_kind=ch->>'itemKind',lock_version=lock_version+1 WHERE id=existing.id;
        saved:=saved||jsonb_build_array(existing.id);
        CONTINUE;
      END IF;
      docs := v2_internal_item_revision_doc_links(pid, existing.current_revision_id);
    END IF;
    result := v2_cmd_save_item_revision((ch-'idempotencyKey')||jsonb_build_object('projectId',pid,'parentId',parent,'documentLinks',docs));
    saved:=saved||jsonb_build_array(result->>'itemId');
    changed:=array_append(changed,(result->>'itemId')::uuid);
  END LOOP;
  SELECT coalesce(jsonb_agg(DISTINCT i.id),'[]') INTO affected FROM rfq_invitations i
    JOIN scope_items s ON s.correspondence_id=i.current_scope_correspondence_id
    WHERE i.project_id=pid AND s.project_item_id=ANY(changed) AND i.status NOT IN ('closed','declined');
  result:=jsonb_build_object('saved',saved,'affected',affected);
  INSERT INTO command_receipts(project_id,command_type,idempotency_key,payload_hash,response_json)
    VALUES(pid,'requirement_sheet',idem,p->>'payloadHash',result);
  RETURN result;
END $$;

-- ============================================================
-- 3. 项目首位 owner 原子初始化 + 禁止移除/降级最后一位 owner + review_previews 受控写命令
-- ============================================================
CREATE OR REPLACE FUNCTION v2_cmd_create_project(p_payload jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = workspace_your_app_schema, pg_catalog
AS $$
DECLARE
  v_code varchar(64) := TRIM(COALESCE(p_payload->>'code', ''));
  v_name varchar(200) := TRIM(COALESCE(p_payload->>'name', ''));
  v_desc text := NULLIF(TRIM(COALESCE(p_payload->>'description', '')), '');
  v_currency varchar(16) := UPPER(COALESCE(NULLIF(TRIM(COALESCE(p_payload->>'defaultCurrency', '')), ''), 'CNY'));
  v_user_id varchar(128) := TRIM(COALESCE(p_payload->>'ownerUserId', ''));
  v_user_name varchar(120) := TRIM(COALESCE(p_payload->>'ownerName', ''));
  v_session_uid text := v2_rls_uid();
  v_proj projects%ROWTYPE;
BEGIN
  IF v_code = '' OR v_name = '' THEN
    RAISE EXCEPTION 'INVALID_PROJECT: 项目编号和项目名称不能为空';
  END IF;
  IF v_user_id = '' THEN
    RAISE EXCEPTION 'INVALID_PROJECT: 缺少项目负责人信息';
  END IF;
  IF v2_rls_is_authenticated_caller() OR v_session_uid IS NOT NULL THEN
    IF v_session_uid IS NULL OR v_session_uid <> v_user_id OR NOT v2_rls_can_create_project() THEN
      RAISE EXCEPTION 'FORBIDDEN: 当前账号无权新建采购项目';
    END IF;
  END IF;

  INSERT INTO projects (
    code, name, description, default_currency, evaluation_basis, status, owner_user_id, owner_name
  ) VALUES (
    v_code, v_name, v_desc, v_currency, coalesce(p_payload->>'evaluationBasis','performance'), 'active', v_user_id, COALESCE(NULLIF(v_user_name, ''), v_user_id)
  )
  RETURNING * INTO v_proj;

  INSERT INTO project_members (project_id, user_id, user_name, role, can_view_price)
  VALUES (v_proj.id, v_user_id, COALESCE(NULLIF(v_user_name, ''), v_user_id), 'owner', true);

  RETURN jsonb_build_object(
    'id', v_proj.id,
    'code', v_proj.code,
    'name', v_proj.name,
    'evaluationBasis', v_proj.evaluation_basis,
    'description', v_proj.description,
    'defaultCurrency', v_proj.default_currency,
    'status', v_proj.status,
    'ownerUserId', v_proj.owner_user_id,
    'ownerName', v_proj.owner_name,
    'lockVersion', v_proj.lock_version,
    'createdAt', v_proj._created_at,
    'updatedAt', v_proj._updated_at
  );
END;
$$;

CREATE OR REPLACE FUNCTION v2_guard_last_project_owner()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = workspace_your_app_schema, pg_catalog
AS $$
DECLARE
  v_other_owners int;
BEGIN
  IF OLD.role = 'owner' AND (TG_OP = 'DELETE' OR NEW.role <> 'owner') THEN
    IF EXISTS (SELECT 1 FROM projects WHERE id = OLD.project_id) THEN
      SELECT count(*) INTO v_other_owners
      FROM project_members
      WHERE project_id = OLD.project_id AND role = 'owner' AND id <> OLD.id;
      IF v_other_owners = 0 THEN
        RAISE EXCEPTION 'LOCK_CONFLICT: 项目至少保留一名负责人，无法降级或移除最后一位负责人';
      END IF;
    END IF;
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS trg_guard_last_project_owner ON project_members;
CREATE TRIGGER trg_guard_last_project_owner
  BEFORE UPDATE OR DELETE ON project_members
  FOR EACH ROW EXECUTE FUNCTION v2_guard_last_project_owner();

CREATE OR REPLACE FUNCTION v2_cmd_upsert_review_preview(p jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
AS $$
DECLARE
  pid uuid := (p->>'projectId')::uuid;
  did uuid := (p->>'documentId')::uuid;
  sha text := lower(trim(coalesce(p->>'sourceSha256', '')));
  pages int := (p->>'pageCount')::int;
  b64 text := coalesce(p->>'pdfBase64', '');
  doc documents%ROWTYPE;
  saved review_previews%ROWTYPE;
BEGIN
  IF sha !~ '^[a-f0-9]{64}$' OR pages IS NULL OR pages <= 0 OR length(b64) < 16 THEN
    RAISE EXCEPTION 'INVALID_PREVIEW: 分页副本参数不完整或摘要格式有误';
  END IF;
  SELECT * INTO doc FROM documents WHERE id = did AND project_id = pid FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_FOUND: 找不到对应原件';
  END IF;
  IF doc.content_sha256 IS NOT NULL AND lower(doc.content_sha256) <> sha THEN
    RAISE EXCEPTION 'LOCK_CONFLICT: 分页副本摘要与原件内容摘要不一致';
  END IF;
  INSERT INTO review_previews (project_id, document_id, source_sha256, page_count, pdf_base64)
  VALUES (pid, did, sha, pages, b64)
  ON CONFLICT (document_id) DO UPDATE
    SET source_sha256 = EXCLUDED.source_sha256,
        page_count = EXCLUDED.page_count,
        pdf_base64 = EXCLUDED.pdf_base64
  RETURNING * INTO saved;
  RETURN jsonb_build_object(
    'id', saved.id,
    'documentId', saved.document_id,
    'sourceSha256', saved.source_sha256,
    'pageCount', saved.page_count
  );
END $$;

-- ============================================================
-- 4. 全 30 张表按 SELECT / INSERT / UPDATE / DELETE 逐动作收紧 RLS
-- ============================================================

-- 4.1 supplier_maintainers（仅本人可读，禁止客户端直接写）
DROP POLICY IF EXISTS authenticated_select_policy ON supplier_maintainers;
DROP POLICY IF EXISTS authenticated_all_policy ON supplier_maintainers;
DROP POLICY IF EXISTS rls_auth_select ON supplier_maintainers;
CREATE POLICY rls_auth_select ON supplier_maintainers FOR SELECT TO authenticated_workspace_your_app_schema
  USING (user_id = v2_rls_uid());

-- 4.2 suppliers（成员/维护人可读，仅企业维护人可写删）
DROP POLICY IF EXISTS authenticated_select_policy ON suppliers;
DROP POLICY IF EXISTS authenticated_all_policy ON suppliers;
DROP POLICY IF EXISTS rls_auth_select ON suppliers;
DROP POLICY IF EXISTS rls_auth_insert ON suppliers;
DROP POLICY IF EXISTS rls_auth_update ON suppliers;
DROP POLICY IF EXISTS rls_auth_delete ON suppliers;
CREATE POLICY rls_auth_select ON suppliers FOR SELECT TO authenticated_workspace_your_app_schema
  USING (v2_rls_is_supplier_maintainer() OR v2_rls_is_any_project_member());
CREATE POLICY rls_auth_insert ON suppliers FOR INSERT TO authenticated_workspace_your_app_schema
  WITH CHECK (v2_rls_is_supplier_maintainer());
CREATE POLICY rls_auth_update ON suppliers FOR UPDATE TO authenticated_workspace_your_app_schema
  USING (v2_rls_is_supplier_maintainer()) WITH CHECK (v2_rls_is_supplier_maintainer());
CREATE POLICY rls_auth_delete ON suppliers FOR DELETE TO authenticated_workspace_your_app_schema
  USING (v2_rls_is_supplier_maintainer());

-- 4.3 project_members（同项目成员可读，仅项目 owner 可增删改，杜绝越权自提权限）
DROP POLICY IF EXISTS authenticated_select_policy ON project_members;
DROP POLICY IF EXISTS authenticated_all_policy ON project_members;
DROP POLICY IF EXISTS rls_auth_select ON project_members;
DROP POLICY IF EXISTS rls_auth_insert ON project_members;
DROP POLICY IF EXISTS rls_auth_update ON project_members;
DROP POLICY IF EXISTS rls_auth_delete ON project_members;
CREATE POLICY rls_auth_select ON project_members FOR SELECT TO authenticated_workspace_your_app_schema
  USING (v2_rls_is_member(project_id));
CREATE POLICY rls_auth_insert ON project_members FOR INSERT TO authenticated_workspace_your_app_schema
  WITH CHECK (v2_rls_is_owner(project_id));
CREATE POLICY rls_auth_update ON project_members FOR UPDATE TO authenticated_workspace_your_app_schema
  USING (v2_rls_is_owner(project_id)) WITH CHECK (v2_rls_is_owner(project_id));
CREATE POLICY rls_auth_delete ON project_members FOR DELETE TO authenticated_workspace_your_app_schema
  USING (v2_rls_is_owner(project_id));

-- 4.4 projects（成员可读，具备建项资格可建，writer 可改，仅 owner 可删）
DROP POLICY IF EXISTS authenticated_select_policy ON projects;
DROP POLICY IF EXISTS authenticated_all_policy ON projects;
DROP POLICY IF EXISTS rls_auth_select ON projects;
DROP POLICY IF EXISTS rls_auth_insert ON projects;
DROP POLICY IF EXISTS rls_auth_update ON projects;
DROP POLICY IF EXISTS rls_auth_delete ON projects;
CREATE POLICY rls_auth_select ON projects FOR SELECT TO authenticated_workspace_your_app_schema
  USING (v2_rls_is_member(id));
CREATE POLICY rls_auth_insert ON projects FOR INSERT TO authenticated_workspace_your_app_schema
  WITH CHECK (v2_rls_can_create_project() AND owner_user_id = v2_rls_uid());
CREATE POLICY rls_auth_update ON projects FOR UPDATE TO authenticated_workspace_your_app_schema
  USING (v2_rls_is_writer(id)) WITH CHECK (v2_rls_is_writer(id));
CREATE POLICY rls_auth_delete ON projects FOR DELETE TO authenticated_workspace_your_app_schema
  USING (v2_rls_is_owner(id));

-- 4.5 非价格类项目业务表（14 张：成员可读，仅 owner/editor 可增改删）
-- project_items
DROP POLICY IF EXISTS authenticated_select_policy ON project_items;
DROP POLICY IF EXISTS authenticated_all_policy ON project_items;
DROP POLICY IF EXISTS rls_auth_select ON project_items;
DROP POLICY IF EXISTS rls_auth_insert ON project_items;
DROP POLICY IF EXISTS rls_auth_update ON project_items;
DROP POLICY IF EXISTS rls_auth_delete ON project_items;
CREATE POLICY rls_auth_select ON project_items FOR SELECT TO authenticated_workspace_your_app_schema USING (v2_rls_is_member(project_id));
CREATE POLICY rls_auth_insert ON project_items FOR INSERT TO authenticated_workspace_your_app_schema WITH CHECK (v2_rls_is_writer(project_id));
CREATE POLICY rls_auth_update ON project_items FOR UPDATE TO authenticated_workspace_your_app_schema USING (v2_rls_is_writer(project_id)) WITH CHECK (v2_rls_is_writer(project_id));
CREATE POLICY rls_auth_delete ON project_items FOR DELETE TO authenticated_workspace_your_app_schema USING (v2_rls_is_writer(project_id));

-- item_requirement_revisions
DROP POLICY IF EXISTS authenticated_select_policy ON item_requirement_revisions;
DROP POLICY IF EXISTS authenticated_all_policy ON item_requirement_revisions;
DROP POLICY IF EXISTS rls_auth_select ON item_requirement_revisions;
DROP POLICY IF EXISTS rls_auth_insert ON item_requirement_revisions;
DROP POLICY IF EXISTS rls_auth_update ON item_requirement_revisions;
DROP POLICY IF EXISTS rls_auth_delete ON item_requirement_revisions;
CREATE POLICY rls_auth_select ON item_requirement_revisions FOR SELECT TO authenticated_workspace_your_app_schema USING (v2_rls_is_member(project_id));
CREATE POLICY rls_auth_insert ON item_requirement_revisions FOR INSERT TO authenticated_workspace_your_app_schema WITH CHECK (v2_rls_is_writer(project_id));
CREATE POLICY rls_auth_update ON item_requirement_revisions FOR UPDATE TO authenticated_workspace_your_app_schema USING (v2_rls_is_writer(project_id)) WITH CHECK (v2_rls_is_writer(project_id));
CREATE POLICY rls_auth_delete ON item_requirement_revisions FOR DELETE TO authenticated_workspace_your_app_schema USING (v2_rls_is_writer(project_id));

-- package_plans
DROP POLICY IF EXISTS authenticated_select_policy ON package_plans;
DROP POLICY IF EXISTS authenticated_all_policy ON package_plans;
DROP POLICY IF EXISTS rls_auth_select ON package_plans;
DROP POLICY IF EXISTS rls_auth_insert ON package_plans;
DROP POLICY IF EXISTS rls_auth_update ON package_plans;
DROP POLICY IF EXISTS rls_auth_delete ON package_plans;
CREATE POLICY rls_auth_select ON package_plans FOR SELECT TO authenticated_workspace_your_app_schema USING (v2_rls_is_member(project_id));
CREATE POLICY rls_auth_insert ON package_plans FOR INSERT TO authenticated_workspace_your_app_schema WITH CHECK (v2_rls_is_writer(project_id));
CREATE POLICY rls_auth_update ON package_plans FOR UPDATE TO authenticated_workspace_your_app_schema USING (v2_rls_is_writer(project_id)) WITH CHECK (v2_rls_is_writer(project_id));
CREATE POLICY rls_auth_delete ON package_plans FOR DELETE TO authenticated_workspace_your_app_schema USING (v2_rls_is_writer(project_id));

-- packages
DROP POLICY IF EXISTS authenticated_select_policy ON packages;
DROP POLICY IF EXISTS authenticated_all_policy ON packages;
DROP POLICY IF EXISTS rls_auth_select ON packages;
DROP POLICY IF EXISTS rls_auth_insert ON packages;
DROP POLICY IF EXISTS rls_auth_update ON packages;
DROP POLICY IF EXISTS rls_auth_delete ON packages;
CREATE POLICY rls_auth_select ON packages FOR SELECT TO authenticated_workspace_your_app_schema USING (v2_rls_is_member(project_id));
CREATE POLICY rls_auth_insert ON packages FOR INSERT TO authenticated_workspace_your_app_schema WITH CHECK (v2_rls_is_writer(project_id));
CREATE POLICY rls_auth_update ON packages FOR UPDATE TO authenticated_workspace_your_app_schema USING (v2_rls_is_writer(project_id)) WITH CHECK (v2_rls_is_writer(project_id));
CREATE POLICY rls_auth_delete ON packages FOR DELETE TO authenticated_workspace_your_app_schema USING (v2_rls_is_writer(project_id));

-- package_items
DROP POLICY IF EXISTS authenticated_select_policy ON package_items;
DROP POLICY IF EXISTS authenticated_all_policy ON package_items;
DROP POLICY IF EXISTS rls_auth_select ON package_items;
DROP POLICY IF EXISTS rls_auth_insert ON package_items;
DROP POLICY IF EXISTS rls_auth_update ON package_items;
DROP POLICY IF EXISTS rls_auth_delete ON package_items;
CREATE POLICY rls_auth_select ON package_items FOR SELECT TO authenticated_workspace_your_app_schema USING (v2_rls_is_member(project_id));
CREATE POLICY rls_auth_insert ON package_items FOR INSERT TO authenticated_workspace_your_app_schema WITH CHECK (v2_rls_is_writer(project_id));
CREATE POLICY rls_auth_update ON package_items FOR UPDATE TO authenticated_workspace_your_app_schema USING (v2_rls_is_writer(project_id)) WITH CHECK (v2_rls_is_writer(project_id));
CREATE POLICY rls_auth_delete ON package_items FOR DELETE TO authenticated_workspace_your_app_schema USING (v2_rls_is_writer(project_id));

-- project_suppliers
DROP POLICY IF EXISTS authenticated_select_policy ON project_suppliers;
DROP POLICY IF EXISTS authenticated_all_policy ON project_suppliers;
DROP POLICY IF EXISTS rls_auth_select ON project_suppliers;
DROP POLICY IF EXISTS rls_auth_insert ON project_suppliers;
DROP POLICY IF EXISTS rls_auth_update ON project_suppliers;
DROP POLICY IF EXISTS rls_auth_delete ON project_suppliers;
CREATE POLICY rls_auth_select ON project_suppliers FOR SELECT TO authenticated_workspace_your_app_schema USING (v2_rls_is_member(project_id));
CREATE POLICY rls_auth_insert ON project_suppliers FOR INSERT TO authenticated_workspace_your_app_schema WITH CHECK (v2_rls_is_writer(project_id));
CREATE POLICY rls_auth_update ON project_suppliers FOR UPDATE TO authenticated_workspace_your_app_schema USING (v2_rls_is_writer(project_id)) WITH CHECK (v2_rls_is_writer(project_id));
CREATE POLICY rls_auth_delete ON project_suppliers FOR DELETE TO authenticated_workspace_your_app_schema USING (v2_rls_is_writer(project_id));

-- rfq_rounds
DROP POLICY IF EXISTS authenticated_select_policy ON rfq_rounds;
DROP POLICY IF EXISTS authenticated_all_policy ON rfq_rounds;
DROP POLICY IF EXISTS rls_auth_select ON rfq_rounds;
DROP POLICY IF EXISTS rls_auth_insert ON rfq_rounds;
DROP POLICY IF EXISTS rls_auth_update ON rfq_rounds;
DROP POLICY IF EXISTS rls_auth_delete ON rfq_rounds;
CREATE POLICY rls_auth_select ON rfq_rounds FOR SELECT TO authenticated_workspace_your_app_schema USING (v2_rls_is_member(project_id));
CREATE POLICY rls_auth_insert ON rfq_rounds FOR INSERT TO authenticated_workspace_your_app_schema WITH CHECK (v2_rls_is_writer(project_id));
CREATE POLICY rls_auth_update ON rfq_rounds FOR UPDATE TO authenticated_workspace_your_app_schema USING (v2_rls_is_writer(project_id)) WITH CHECK (v2_rls_is_writer(project_id));
CREATE POLICY rls_auth_delete ON rfq_rounds FOR DELETE TO authenticated_workspace_your_app_schema USING (v2_rls_is_writer(project_id));

-- rfq_event_suppliers
DROP POLICY IF EXISTS authenticated_select_policy ON rfq_event_suppliers;
DROP POLICY IF EXISTS authenticated_all_policy ON rfq_event_suppliers;
DROP POLICY IF EXISTS rls_auth_select ON rfq_event_suppliers;
DROP POLICY IF EXISTS rls_auth_insert ON rfq_event_suppliers;
DROP POLICY IF EXISTS rls_auth_update ON rfq_event_suppliers;
DROP POLICY IF EXISTS rls_auth_delete ON rfq_event_suppliers;
CREATE POLICY rls_auth_select ON rfq_event_suppliers FOR SELECT TO authenticated_workspace_your_app_schema USING (v2_rls_is_member(project_id));
CREATE POLICY rls_auth_insert ON rfq_event_suppliers FOR INSERT TO authenticated_workspace_your_app_schema WITH CHECK (v2_rls_is_writer(project_id));
CREATE POLICY rls_auth_update ON rfq_event_suppliers FOR UPDATE TO authenticated_workspace_your_app_schema USING (v2_rls_is_writer(project_id)) WITH CHECK (v2_rls_is_writer(project_id));
CREATE POLICY rls_auth_delete ON rfq_event_suppliers FOR DELETE TO authenticated_workspace_your_app_schema USING (v2_rls_is_writer(project_id));

-- rfq_invitations
DROP POLICY IF EXISTS authenticated_select_policy ON rfq_invitations;
DROP POLICY IF EXISTS authenticated_all_policy ON rfq_invitations;
DROP POLICY IF EXISTS rls_auth_select ON rfq_invitations;
DROP POLICY IF EXISTS rls_auth_insert ON rfq_invitations;
DROP POLICY IF EXISTS rls_auth_update ON rfq_invitations;
DROP POLICY IF EXISTS rls_auth_delete ON rfq_invitations;
CREATE POLICY rls_auth_select ON rfq_invitations FOR SELECT TO authenticated_workspace_your_app_schema USING (v2_rls_is_member(project_id));
CREATE POLICY rls_auth_insert ON rfq_invitations FOR INSERT TO authenticated_workspace_your_app_schema WITH CHECK (v2_rls_is_writer(project_id));
CREATE POLICY rls_auth_update ON rfq_invitations FOR UPDATE TO authenticated_workspace_your_app_schema USING (v2_rls_is_writer(project_id)) WITH CHECK (v2_rls_is_writer(project_id));
CREATE POLICY rls_auth_delete ON rfq_invitations FOR DELETE TO authenticated_workspace_your_app_schema USING (v2_rls_is_writer(project_id));

-- correspondence
DROP POLICY IF EXISTS authenticated_select_policy ON correspondence;
DROP POLICY IF EXISTS authenticated_all_policy ON correspondence;
DROP POLICY IF EXISTS rls_auth_select ON correspondence;
DROP POLICY IF EXISTS rls_auth_insert ON correspondence;
DROP POLICY IF EXISTS rls_auth_update ON correspondence;
DROP POLICY IF EXISTS rls_auth_delete ON correspondence;
CREATE POLICY rls_auth_select ON correspondence FOR SELECT TO authenticated_workspace_your_app_schema USING (v2_rls_is_member(project_id));
CREATE POLICY rls_auth_insert ON correspondence FOR INSERT TO authenticated_workspace_your_app_schema WITH CHECK (v2_rls_is_writer(project_id));
CREATE POLICY rls_auth_update ON correspondence FOR UPDATE TO authenticated_workspace_your_app_schema USING (v2_rls_is_writer(project_id)) WITH CHECK (v2_rls_is_writer(project_id));
CREATE POLICY rls_auth_delete ON correspondence FOR DELETE TO authenticated_workspace_your_app_schema USING (v2_rls_is_writer(project_id));

-- scope_items
DROP POLICY IF EXISTS authenticated_select_policy ON scope_items;
DROP POLICY IF EXISTS authenticated_all_policy ON scope_items;
DROP POLICY IF EXISTS rls_auth_select ON scope_items;
DROP POLICY IF EXISTS rls_auth_insert ON scope_items;
DROP POLICY IF EXISTS rls_auth_update ON scope_items;
DROP POLICY IF EXISTS rls_auth_delete ON scope_items;
CREATE POLICY rls_auth_select ON scope_items FOR SELECT TO authenticated_workspace_your_app_schema USING (v2_rls_is_member(project_id));
CREATE POLICY rls_auth_insert ON scope_items FOR INSERT TO authenticated_workspace_your_app_schema WITH CHECK (v2_rls_is_writer(project_id));
CREATE POLICY rls_auth_update ON scope_items FOR UPDATE TO authenticated_workspace_your_app_schema USING (v2_rls_is_writer(project_id)) WITH CHECK (v2_rls_is_writer(project_id));
CREATE POLICY rls_auth_delete ON scope_items FOR DELETE TO authenticated_workspace_your_app_schema USING (v2_rls_is_writer(project_id));

-- clarifications
DROP POLICY IF EXISTS authenticated_select_policy ON clarifications;
DROP POLICY IF EXISTS authenticated_all_policy ON clarifications;
DROP POLICY IF EXISTS rls_auth_select ON clarifications;
DROP POLICY IF EXISTS rls_auth_insert ON clarifications;
DROP POLICY IF EXISTS rls_auth_update ON clarifications;
DROP POLICY IF EXISTS rls_auth_delete ON clarifications;
CREATE POLICY rls_auth_select ON clarifications FOR SELECT TO authenticated_workspace_your_app_schema USING (v2_rls_is_member(project_id));
CREATE POLICY rls_auth_insert ON clarifications FOR INSERT TO authenticated_workspace_your_app_schema WITH CHECK (v2_rls_is_writer(project_id));
CREATE POLICY rls_auth_update ON clarifications FOR UPDATE TO authenticated_workspace_your_app_schema USING (v2_rls_is_writer(project_id)) WITH CHECK (v2_rls_is_writer(project_id));
CREATE POLICY rls_auth_delete ON clarifications FOR DELETE TO authenticated_workspace_your_app_schema USING (v2_rls_is_writer(project_id));

-- clarification_refs
DROP POLICY IF EXISTS authenticated_select_policy ON clarification_refs;
DROP POLICY IF EXISTS authenticated_all_policy ON clarification_refs;
DROP POLICY IF EXISTS rls_auth_select ON clarification_refs;
DROP POLICY IF EXISTS rls_auth_insert ON clarification_refs;
DROP POLICY IF EXISTS rls_auth_update ON clarification_refs;
DROP POLICY IF EXISTS rls_auth_delete ON clarification_refs;
CREATE POLICY rls_auth_select ON clarification_refs FOR SELECT TO authenticated_workspace_your_app_schema USING (v2_rls_is_member(project_id));
CREATE POLICY rls_auth_insert ON clarification_refs FOR INSERT TO authenticated_workspace_your_app_schema WITH CHECK (v2_rls_is_writer(project_id));
CREATE POLICY rls_auth_update ON clarification_refs FOR UPDATE TO authenticated_workspace_your_app_schema USING (v2_rls_is_writer(project_id)) WITH CHECK (v2_rls_is_writer(project_id));
CREATE POLICY rls_auth_delete ON clarification_refs FOR DELETE TO authenticated_workspace_your_app_schema USING (v2_rls_is_writer(project_id));

-- review_records
DROP POLICY IF EXISTS authenticated_select_policy ON review_records;
DROP POLICY IF EXISTS authenticated_all_policy ON review_records;
DROP POLICY IF EXISTS rls_auth_select ON review_records;
DROP POLICY IF EXISTS rls_auth_insert ON review_records;
DROP POLICY IF EXISTS rls_auth_update ON review_records;
DROP POLICY IF EXISTS rls_auth_delete ON review_records;
CREATE POLICY rls_auth_select ON review_records FOR SELECT TO authenticated_workspace_your_app_schema USING (v2_rls_is_member(project_id));
CREATE POLICY rls_auth_insert ON review_records FOR INSERT TO authenticated_workspace_your_app_schema WITH CHECK (v2_rls_is_writer(project_id));
CREATE POLICY rls_auth_update ON review_records FOR UPDATE TO authenticated_workspace_your_app_schema USING (v2_rls_is_writer(project_id)) WITH CHECK (v2_rls_is_writer(project_id));
CREATE POLICY rls_auth_delete ON review_records FOR DELETE TO authenticated_workspace_your_app_schema USING (v2_rls_is_writer(project_id));

-- 4.6 价格/商务敏感表（9 张：仅 can_view_price 可读，仅 owner/editor + can_view_price 可增改删）
-- supplier_proposals
DROP POLICY IF EXISTS authenticated_select_policy ON supplier_proposals;
DROP POLICY IF EXISTS authenticated_all_policy ON supplier_proposals;
DROP POLICY IF EXISTS rls_auth_select ON supplier_proposals;
DROP POLICY IF EXISTS rls_auth_insert ON supplier_proposals;
DROP POLICY IF EXISTS rls_auth_update ON supplier_proposals;
DROP POLICY IF EXISTS rls_auth_delete ON supplier_proposals;
CREATE POLICY rls_auth_select ON supplier_proposals FOR SELECT TO authenticated_workspace_your_app_schema USING (v2_rls_can_view_price(project_id));
CREATE POLICY rls_auth_insert ON supplier_proposals FOR INSERT TO authenticated_workspace_your_app_schema WITH CHECK (v2_rls_can_write_price(project_id));
CREATE POLICY rls_auth_update ON supplier_proposals FOR UPDATE TO authenticated_workspace_your_app_schema USING (v2_rls_can_write_price(project_id)) WITH CHECK (v2_rls_can_write_price(project_id));
CREATE POLICY rls_auth_delete ON supplier_proposals FOR DELETE TO authenticated_workspace_your_app_schema USING (v2_rls_can_write_price(project_id));

-- proposal_versions
DROP POLICY IF EXISTS authenticated_select_policy ON proposal_versions;
DROP POLICY IF EXISTS authenticated_all_policy ON proposal_versions;
DROP POLICY IF EXISTS rls_auth_select ON proposal_versions;
DROP POLICY IF EXISTS rls_auth_insert ON proposal_versions;
DROP POLICY IF EXISTS rls_auth_update ON proposal_versions;
DROP POLICY IF EXISTS rls_auth_delete ON proposal_versions;
CREATE POLICY rls_auth_select ON proposal_versions FOR SELECT TO authenticated_workspace_your_app_schema USING (v2_rls_can_view_price(project_id));
CREATE POLICY rls_auth_insert ON proposal_versions FOR INSERT TO authenticated_workspace_your_app_schema WITH CHECK (v2_rls_can_write_price(project_id));
CREATE POLICY rls_auth_update ON proposal_versions FOR UPDATE TO authenticated_workspace_your_app_schema USING (v2_rls_can_write_price(project_id)) WITH CHECK (v2_rls_can_write_price(project_id));
CREATE POLICY rls_auth_delete ON proposal_versions FOR DELETE TO authenticated_workspace_your_app_schema USING (v2_rls_can_write_price(project_id));

-- quote_lines
DROP POLICY IF EXISTS authenticated_select_policy ON quote_lines;
DROP POLICY IF EXISTS authenticated_all_policy ON quote_lines;
DROP POLICY IF EXISTS rls_auth_select ON quote_lines;
DROP POLICY IF EXISTS rls_auth_insert ON quote_lines;
DROP POLICY IF EXISTS rls_auth_update ON quote_lines;
DROP POLICY IF EXISTS rls_auth_delete ON quote_lines;
CREATE POLICY rls_auth_select ON quote_lines FOR SELECT TO authenticated_workspace_your_app_schema USING (v2_rls_can_view_price(project_id));
CREATE POLICY rls_auth_insert ON quote_lines FOR INSERT TO authenticated_workspace_your_app_schema WITH CHECK (v2_rls_can_write_price(project_id));
CREATE POLICY rls_auth_update ON quote_lines FOR UPDATE TO authenticated_workspace_your_app_schema USING (v2_rls_can_write_price(project_id)) WITH CHECK (v2_rls_can_write_price(project_id));
CREATE POLICY rls_auth_delete ON quote_lines FOR DELETE TO authenticated_workspace_your_app_schema USING (v2_rls_can_write_price(project_id));

-- quote_line_items
DROP POLICY IF EXISTS authenticated_select_policy ON quote_line_items;
DROP POLICY IF EXISTS authenticated_all_policy ON quote_line_items;
DROP POLICY IF EXISTS rls_auth_select ON quote_line_items;
DROP POLICY IF EXISTS rls_auth_insert ON quote_line_items;
DROP POLICY IF EXISTS rls_auth_update ON quote_line_items;
DROP POLICY IF EXISTS rls_auth_delete ON quote_line_items;
CREATE POLICY rls_auth_select ON quote_line_items FOR SELECT TO authenticated_workspace_your_app_schema USING (v2_rls_can_view_price(project_id));
CREATE POLICY rls_auth_insert ON quote_line_items FOR INSERT TO authenticated_workspace_your_app_schema WITH CHECK (v2_rls_can_write_price(project_id));
CREATE POLICY rls_auth_update ON quote_line_items FOR UPDATE TO authenticated_workspace_your_app_schema USING (v2_rls_can_write_price(project_id)) WITH CHECK (v2_rls_can_write_price(project_id));
CREATE POLICY rls_auth_delete ON quote_line_items FOR DELETE TO authenticated_workspace_your_app_schema USING (v2_rls_can_write_price(project_id));

-- comparison_scenarios
DROP POLICY IF EXISTS authenticated_select_policy ON comparison_scenarios;
DROP POLICY IF EXISTS authenticated_all_policy ON comparison_scenarios;
DROP POLICY IF EXISTS rls_auth_select ON comparison_scenarios;
DROP POLICY IF EXISTS rls_auth_insert ON comparison_scenarios;
DROP POLICY IF EXISTS rls_auth_update ON comparison_scenarios;
DROP POLICY IF EXISTS rls_auth_delete ON comparison_scenarios;
CREATE POLICY rls_auth_select ON comparison_scenarios FOR SELECT TO authenticated_workspace_your_app_schema USING (v2_rls_can_view_price(project_id));
CREATE POLICY rls_auth_insert ON comparison_scenarios FOR INSERT TO authenticated_workspace_your_app_schema WITH CHECK (v2_rls_can_write_price(project_id));
CREATE POLICY rls_auth_update ON comparison_scenarios FOR UPDATE TO authenticated_workspace_your_app_schema USING (v2_rls_can_write_price(project_id)) WITH CHECK (v2_rls_can_write_price(project_id));
CREATE POLICY rls_auth_delete ON comparison_scenarios FOR DELETE TO authenticated_workspace_your_app_schema USING (v2_rls_can_write_price(project_id));

-- purchase_awards（修复 0010 FOR ALL USING 未限写角色删除漏洞）
DROP POLICY IF EXISTS awards_members ON purchase_awards;
DROP POLICY IF EXISTS rls_auth_select ON purchase_awards;
DROP POLICY IF EXISTS rls_auth_insert ON purchase_awards;
DROP POLICY IF EXISTS rls_auth_update ON purchase_awards;
DROP POLICY IF EXISTS rls_auth_delete ON purchase_awards;
CREATE POLICY rls_auth_select ON purchase_awards FOR SELECT TO authenticated_workspace_your_app_schema USING (v2_rls_can_view_price(project_id));
CREATE POLICY rls_auth_insert ON purchase_awards FOR INSERT TO authenticated_workspace_your_app_schema WITH CHECK (v2_rls_can_write_price(project_id));
CREATE POLICY rls_auth_update ON purchase_awards FOR UPDATE TO authenticated_workspace_your_app_schema USING (v2_rls_can_write_price(project_id)) WITH CHECK (v2_rls_can_write_price(project_id));
CREATE POLICY rls_auth_delete ON purchase_awards FOR DELETE TO authenticated_workspace_your_app_schema USING (v2_rls_can_write_price(project_id));

-- letter_templates（修复 0020 FOR ALL USING 未限写角色删除漏洞）
DROP POLICY IF EXISTS letter_members ON letter_templates;
DROP POLICY IF EXISTS rls_auth_select ON letter_templates;
DROP POLICY IF EXISTS rls_auth_insert ON letter_templates;
DROP POLICY IF EXISTS rls_auth_update ON letter_templates;
DROP POLICY IF EXISTS rls_auth_delete ON letter_templates;
CREATE POLICY rls_auth_select ON letter_templates FOR SELECT TO authenticated_workspace_your_app_schema USING (v2_rls_can_view_price(project_id));
CREATE POLICY rls_auth_insert ON letter_templates FOR INSERT TO authenticated_workspace_your_app_schema WITH CHECK (v2_rls_can_write_price(project_id));
CREATE POLICY rls_auth_update ON letter_templates FOR UPDATE TO authenticated_workspace_your_app_schema USING (v2_rls_can_write_price(project_id)) WITH CHECK (v2_rls_can_write_price(project_id));
CREATE POLICY rls_auth_delete ON letter_templates FOR DELETE TO authenticated_workspace_your_app_schema USING (v2_rls_can_write_price(project_id));

-- agreement_reviews（拆分明确四动作策略）
DROP POLICY IF EXISTS review_read ON agreement_reviews;
DROP POLICY IF EXISTS review_write ON agreement_reviews;
DROP POLICY IF EXISTS rls_auth_select ON agreement_reviews;
DROP POLICY IF EXISTS rls_auth_insert ON agreement_reviews;
DROP POLICY IF EXISTS rls_auth_update ON agreement_reviews;
DROP POLICY IF EXISTS rls_auth_delete ON agreement_reviews;
CREATE POLICY rls_auth_select ON agreement_reviews FOR SELECT TO authenticated_workspace_your_app_schema USING (v2_rls_can_view_price(project_id));
CREATE POLICY rls_auth_insert ON agreement_reviews FOR INSERT TO authenticated_workspace_your_app_schema WITH CHECK (v2_rls_can_write_price(project_id));
CREATE POLICY rls_auth_update ON agreement_reviews FOR UPDATE TO authenticated_workspace_your_app_schema USING (v2_rls_can_write_price(project_id)) WITH CHECK (v2_rls_can_write_price(project_id));
CREATE POLICY rls_auth_delete ON agreement_reviews FOR DELETE TO authenticated_workspace_your_app_schema USING (v2_rls_can_write_price(project_id));

-- review_previews（补齐受控写路径策略）
DROP POLICY IF EXISTS review_read ON review_previews;
DROP POLICY IF EXISTS rls_auth_select ON review_previews;
DROP POLICY IF EXISTS rls_auth_insert ON review_previews;
DROP POLICY IF EXISTS rls_auth_update ON review_previews;
DROP POLICY IF EXISTS rls_auth_delete ON review_previews;
CREATE POLICY rls_auth_select ON review_previews FOR SELECT TO authenticated_workspace_your_app_schema USING (v2_rls_can_view_price(project_id));
CREATE POLICY rls_auth_insert ON review_previews FOR INSERT TO authenticated_workspace_your_app_schema WITH CHECK (v2_rls_can_write_price(project_id));
CREATE POLICY rls_auth_update ON review_previews FOR UPDATE TO authenticated_workspace_your_app_schema USING (v2_rls_can_write_price(project_id)) WITH CHECK (v2_rls_can_write_price(project_id));
CREATE POLICY rls_auth_delete ON review_previews FOR DELETE TO authenticated_workspace_your_app_schema USING (v2_rls_can_write_price(project_id));

-- 4.7 混合含价隔离表（2 张：documents / document_links）
DROP POLICY IF EXISTS authenticated_select_policy ON documents;
DROP POLICY IF EXISTS authenticated_all_policy ON documents;
DROP POLICY IF EXISTS rls_auth_select ON documents;
DROP POLICY IF EXISTS rls_auth_insert ON documents;
DROP POLICY IF EXISTS rls_auth_update ON documents;
DROP POLICY IF EXISTS rls_auth_delete ON documents;
CREATE POLICY rls_auth_select ON documents FOR SELECT TO authenticated_workspace_your_app_schema
  USING (
    (project_id IS NOT NULL AND v2_rls_is_member(project_id) AND (NOT contains_price OR v2_rls_can_view_price(project_id)))
    OR (project_id IS NULL AND NOT contains_price AND (v2_rls_is_supplier_maintainer() OR v2_rls_is_any_project_member()))
  );
CREATE POLICY rls_auth_insert ON documents FOR INSERT TO authenticated_workspace_your_app_schema
  WITH CHECK (
    (project_id IS NOT NULL AND v2_rls_is_writer(project_id) AND (NOT contains_price OR v2_rls_can_write_price(project_id)))
    OR (project_id IS NULL AND NOT contains_price AND v2_rls_is_supplier_maintainer())
  );
CREATE POLICY rls_auth_update ON documents FOR UPDATE TO authenticated_workspace_your_app_schema
  USING (
    (project_id IS NOT NULL AND v2_rls_is_writer(project_id) AND (NOT contains_price OR v2_rls_can_write_price(project_id)))
    OR (project_id IS NULL AND NOT contains_price AND v2_rls_is_supplier_maintainer())
  )
  WITH CHECK (
    (project_id IS NOT NULL AND v2_rls_is_writer(project_id) AND (NOT contains_price OR v2_rls_can_write_price(project_id)))
    OR (project_id IS NULL AND NOT contains_price AND v2_rls_is_supplier_maintainer())
  );
CREATE POLICY rls_auth_delete ON documents FOR DELETE TO authenticated_workspace_your_app_schema
  USING (
    (project_id IS NOT NULL AND v2_rls_is_writer(project_id) AND (NOT contains_price OR v2_rls_can_write_price(project_id)))
    OR (project_id IS NULL AND NOT contains_price AND v2_rls_is_supplier_maintainer())
  );

DROP POLICY IF EXISTS authenticated_select_policy ON document_links;
DROP POLICY IF EXISTS authenticated_all_policy ON document_links;
DROP POLICY IF EXISTS rls_auth_select ON document_links;
DROP POLICY IF EXISTS rls_auth_insert ON document_links;
DROP POLICY IF EXISTS rls_auth_update ON document_links;
DROP POLICY IF EXISTS rls_auth_delete ON document_links;
CREATE POLICY rls_auth_select ON document_links FOR SELECT TO authenticated_workspace_your_app_schema
  USING (
    v2_rls_is_member(project_id) AND (
      v2_rls_can_view_price(project_id)
      OR (proposal_version_id IS NULL AND NOT (link_purposes_json ? 'quote') AND NOT v2_rls_doc_contains_price(document_id))
    )
  );
CREATE POLICY rls_auth_insert ON document_links FOR INSERT TO authenticated_workspace_your_app_schema
  WITH CHECK (
    v2_rls_is_writer(project_id) AND (
      v2_rls_can_write_price(project_id)
      OR (proposal_version_id IS NULL AND NOT (link_purposes_json ? 'quote') AND NOT v2_rls_doc_contains_price(document_id))
    )
  );
CREATE POLICY rls_auth_update ON document_links FOR UPDATE TO authenticated_workspace_your_app_schema
  USING (
    v2_rls_is_writer(project_id) AND (
      v2_rls_can_write_price(project_id)
      OR (proposal_version_id IS NULL AND NOT (link_purposes_json ? 'quote') AND NOT v2_rls_doc_contains_price(document_id))
    )
  )
  WITH CHECK (
    v2_rls_is_writer(project_id) AND (
      v2_rls_can_write_price(project_id)
      OR (proposal_version_id IS NULL AND NOT (link_purposes_json ? 'quote') AND NOT v2_rls_doc_contains_price(document_id))
    )
  );
CREATE POLICY rls_auth_delete ON document_links FOR DELETE TO authenticated_workspace_your_app_schema
  USING (
    v2_rls_is_writer(project_id) AND (
      v2_rls_can_write_price(project_id)
      OR (proposal_version_id IS NULL AND NOT (link_purposes_json ? 'quote') AND NOT v2_rls_doc_contains_price(document_id))
    )
  );

-- 4.8 command_receipts（审计凭据表：严格白名单隔离，仅非价格命令向无看价成员开放，其余默认按价格敏感隔离，不可直删）
DROP POLICY IF EXISTS authenticated_select_policy ON command_receipts;
DROP POLICY IF EXISTS authenticated_all_policy ON command_receipts;
DROP POLICY IF EXISTS rls_auth_select ON command_receipts;
DROP POLICY IF EXISTS rls_auth_insert ON command_receipts;
DROP POLICY IF EXISTS rls_auth_update ON command_receipts;
DROP POLICY IF EXISTS rls_auth_delete ON command_receipts;
CREATE POLICY rls_auth_select ON command_receipts FOR SELECT TO authenticated_workspace_your_app_schema
  USING (
    v2_rls_is_member(project_id) AND (
      v2_rls_can_view_price(project_id)
      OR command_type IN ('confirm_scope_change', 'create_rfq_and_invite', 'open_next_round', 'create_internal_clarification', 'requirement_sheet', 'notice')
    )
  );
CREATE POLICY rls_auth_insert ON command_receipts FOR INSERT TO authenticated_workspace_your_app_schema
  WITH CHECK (
    v2_rls_is_writer(project_id) AND (
      v2_rls_can_write_price(project_id)
      OR command_type IN ('confirm_scope_change', 'create_rfq_and_invite', 'open_next_round', 'create_internal_clarification', 'requirement_sheet', 'notice')
    )
  );
CREATE POLICY rls_auth_update ON command_receipts FOR UPDATE TO authenticated_workspace_your_app_schema
  USING (v2_rls_can_write_price(project_id))
  WITH CHECK (v2_rls_can_write_price(project_id));
