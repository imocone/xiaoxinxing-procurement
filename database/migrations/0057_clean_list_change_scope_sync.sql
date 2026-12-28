-- 0057: Harden v2_internal_sync_invitation_scope_to_active_list:
-- 1) Only include demand items (pi.item_kind = 'demand'), never non-pricing 'group' header rows.
-- 2) Only inherit prev_si.inquiry_quantity when revision did not change, avoiding stale R1 quantities after list upgrades.
-- 3) Mark internal background sync summary explicitly ('系统自动同步至当前激活设备清单 V...') so workbench rail never shows duplicate pending rows alongside clarification_out.
-- Forward-only, no DO $$ blocks, no table drops.

CREATE OR REPLACE FUNCTION v2_internal_sync_invitation_scope_to_active_list(
  p_project_id uuid,
  p_inv_id uuid,
  p_occurred_at timestamptz,
  p_actor_name text DEFAULT NULL
) RETURNS uuid
LANGUAGE plpgsql SECURITY INVOKER AS $$
DECLARE
  v_inv rfq_invitations%ROWTYPE;
  v_list_ver int;
  v_old_scope_id uuid;
  v_new_corr_id uuid;
  v_needs_sync boolean := false;
BEGIN
  SELECT * INTO v_inv
  FROM rfq_invitations
  WHERE id = p_inv_id AND project_id = p_project_id
  FOR UPDATE;

  IF NOT FOUND OR v_inv.current_scope_correspondence_id IS NULL THEN
    RETURN v_inv.current_scope_correspondence_id;
  END IF;

  v_old_scope_id := v_inv.current_scope_correspondence_id;

  -- Check if any active demand project_item is missing or at an older revision,
  -- or if any inactive / non-demand item remains in scope.
  SELECT (
    EXISTS (
      SELECT 1
      FROM project_items pi
      LEFT JOIN scope_items si
        ON si.correspondence_id = v_old_scope_id
       AND si.project_item_id = pi.id
      WHERE pi.project_id = p_project_id
        AND pi.status = 'active'
        AND pi.item_kind = 'demand'
        AND pi.current_revision_id IS NOT NULL
        AND (si.id IS NULL OR si.item_requirement_revision_id IS DISTINCT FROM pi.current_revision_id)
    )
    OR EXISTS (
      SELECT 1
      FROM scope_items si
      JOIN project_items pi ON pi.id = si.project_item_id
      WHERE si.correspondence_id = v_old_scope_id
        AND (pi.status <> 'active' OR pi.item_kind <> 'demand')
    )
  ) INTO v_needs_sync;

  IF NOT v_needs_sync THEN
    RETURN v_old_scope_id;
  END IF;

  SELECT COALESCE(active_list_version_no, 1) INTO v_list_ver
  FROM projects
  WHERE id = p_project_id;

  v_new_corr_id := gen_random_uuid();

  INSERT INTO correspondence (
    id, project_id, invitation_id, direction, event_type, delivery_status,
    prev_scope_correspondence_id, occurred_at, channel, actor_name, summary
  ) VALUES (
    v_new_corr_id,
    p_project_id,
    p_inv_id,
    'outbound',
    'scope_change',
    'notified',
    v_old_scope_id,
    COALESCE(p_occurred_at, CURRENT_TIMESTAMP),
    'wechat',
    COALESCE(NULLIF(TRIM(p_actor_name), ''), v_inv.owner_name, '系统'),
    '系统自动同步至当前激活设备清单 V' || v_list_ver
  );

  INSERT INTO scope_items (
    project_id, invitation_id, correspondence_id, project_item_id,
    item_requirement_revision_id, source_package_id, source_package_name,
    inquiry_quantity, snapshot_item_code, snapshot_parent_id, snapshot_sort_order, change_kind
  )
  SELECT
    p_project_id,
    p_inv_id,
    v_new_corr_id,
    pi.id,
    pi.current_revision_id,
    prev_si.source_package_id,
    prev_si.source_package_name,
    CASE
      WHEN prev_si.item_requirement_revision_id = pi.current_revision_id THEN prev_si.inquiry_quantity
      ELSE NULL
    END,
    pi.item_code,
    pi.parent_id,
    pi.sort_order,
    CASE
      WHEN prev_si.id IS NULL THEN 'added'
      WHEN prev_si.item_requirement_revision_id IS DISTINCT FROM pi.current_revision_id THEN 'amended'
      ELSE 'carried'
    END
  FROM project_items pi
  LEFT JOIN scope_items prev_si
    ON prev_si.correspondence_id = v_old_scope_id
   AND prev_si.project_item_id = pi.id
  WHERE pi.project_id = p_project_id
    AND pi.status = 'active'
    AND pi.item_kind = 'demand'
    AND pi.current_revision_id IS NOT NULL;

  UPDATE rfq_invitations
  SET current_scope_correspondence_id = v_new_corr_id
  WHERE id = p_inv_id AND project_id = p_project_id;

  RETURN v_new_corr_id;
END;
$$;
