-- 0052: 标准化设备清单模型对齐 —— 机组聚合 (assembly_group) 与显式主配角色 (item_role)
-- 严守平台约束：零 DO $$ 匿名块、全语句幂等、保持 2 层 parent_id 树零破坏

-- ============================================================
-- 1. project_items 新增轻量字段与历史数据安全回填
-- ============================================================
ALTER TABLE project_items
  ADD COLUMN IF NOT EXISTS assembly_group varchar(120);

ALTER TABLE project_items
  ADD COLUMN IF NOT EXISTS item_role varchar(16) NOT NULL DEFAULT 'main';

ALTER TABLE project_items
  DROP CONSTRAINT IF EXISTS chk_project_items_item_role;

ALTER TABLE project_items
  ADD CONSTRAINT chk_project_items_item_role CHECK (item_role IN ('main', 'accessory'));

CREATE INDEX IF NOT EXISTS idx_project_items_proj_assembly_group
  ON project_items (project_id, assembly_group)
  WHERE assembly_group IS NOT NULL;

UPDATE project_items
SET item_role = 'accessory'
WHERE parent_id IS NOT NULL
  AND item_role = 'main';

-- ============================================================
-- 2. v2_qry_project_items：透出 assemblyGroup 与 itemRole（单次 SQL，v2_qry_evaluation_bundle 自动复用）
-- ============================================================
CREATE OR REPLACE FUNCTION v2_qry_project_items(p_project_id uuid, p_user_id text)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
AS $$
DECLARE
  v_access jsonb;
  v_items jsonb;
  v_revs jsonb;
  v_doc_links jsonb;
BEGIN
  v_access := v2_resolve_project_access(p_project_id, p_user_id);
  IF v_access IS NULL THEN
    RETURN jsonb_build_object('notFound', true);
  END IF;

  SELECT COALESCE(
    jsonb_agg(
      jsonb_build_object(
        'id', i.id,
        'projectId', i.project_id,
        'parentId', i.parent_id,
        'itemCode', i.item_code,
        'itemKind', i.item_kind,
        'itemRole', i.item_role,
        'assemblyGroup', i.assembly_group,
        'categoryPath', i.category_path,
        'tagsJson', i.tags_json,
        'sortOrder', i.sort_order,
        'status', i.status,
        'currentRevisionId', i.current_revision_id,
        'lockVersion', i.lock_version,
        'createdAt', i._created_at,
        'updatedAt', i._updated_at
      ) ORDER BY i.sort_order ASC, i.item_code ASC
    ),
    '[]'::jsonb
  ) INTO v_items
  FROM project_items i
  WHERE i.project_id = p_project_id;

  SELECT COALESCE(
    jsonb_agg(
      jsonb_build_object(
        'id', r.id,
        'projectId', r.project_id,
        'projectItemId', r.project_item_id,
        'revisionNo', r.revision_no,
        'name', r.name,
        'modelSpec', r.model_spec,
        'quantityRaw', r.quantity_raw,
        'quantityNum', r.quantity_num::text,
        'unit', r.unit,
        'specsJson', r.specs_json,
        'operatingConditions', r.operating_conditions,
        'sourceNote', r.source_note,
        'changeReason', r.change_reason,
        'createdAt', r._created_at
      )
    ),
    '[]'::jsonb
  ) INTO v_revs
  FROM item_requirement_revisions r
  WHERE r.id IN (
    SELECT current_revision_id FROM project_items
    WHERE project_id = p_project_id AND current_revision_id IS NOT NULL
  );

  SELECT COALESCE(
    jsonb_agg(
      jsonb_build_object(
        'revisionId', dl.item_requirement_revision_id,
        'documentId', dl.document_id
      )
    ),
    '[]'::jsonb
  ) INTO v_doc_links
  FROM document_links dl
  WHERE dl.project_id = p_project_id
    AND dl.item_requirement_revision_id IN (
      SELECT current_revision_id FROM project_items
      WHERE project_id = p_project_id AND current_revision_id IS NOT NULL
    );

  RETURN jsonb_build_object(
    'access', v_access,
    'items', v_items,
    'revisions', v_revs,
    'docLinks', v_doc_links
  );
END;
$$;

-- ============================================================
-- 3. v2_qry_overview_bundle：按显式 item_role 准确区分主项与配套（含组内共用配套）
-- ============================================================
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
        WHERE c.project_id = p_project_id AND c.direction = 'inbound' AND c.delivery_status='received'
          AND (c.target_proposal_id IS NULL OR (v_access->>'canViewPrice')::boolean)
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

-- ============================================================
-- 4. v2_cmd_save_item_revision：无损读写 assemblyGroup 与 itemRole，并补全父子防环校验
-- ============================================================
CREATE OR REPLACE FUNCTION v2_cmd_save_item_revision(p_payload jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
AS $$
DECLARE
  v_project_id uuid := (p_payload->>'projectId')::uuid;
  v_item_id uuid := NULLIF(p_payload->>'itemId', '')::uuid;
  v_expected_lock integer := NULLIF(p_payload->>'expectedLockVersion', '')::integer;
  v_idem_key text := NULLIF(BTRIM(COALESCE(p_payload->>'idempotencyKey', '')), '');
  v_payload_hash text := NULLIF(p_payload->>'payloadHash', '');
  v_existing_rev item_requirement_revisions%ROWTYPE;
  v_cur_item project_items%ROWTYPE;
  v_cur_rev item_requirement_revisions%ROWTYPE;
  v_has_cur_rev boolean := false;
  v_prev_rev_id uuid := NULL;
  v_inherit_docs boolean := false;
  v_next_rev_no integer;
  v_rev_id uuid;
  v_doc jsonb;
  v_next_parent_id uuid;
  v_cursor uuid;
  v_depth integer;
  v_input_role text := NULLIF(BTRIM(COALESCE(p_payload->>'itemRole', '')), '');
  v_effective_role text;
  v_effective_assembly_group text;
  v_effective_name text;
  v_effective_model_spec text;
  v_effective_qty_raw text;
  v_effective_qty_num numeric;
  v_effective_unit text;
  v_effective_specs jsonb;
  v_effective_conditions text;
  v_effective_source_note text;
  v_effective_docs jsonb;
BEGIN
  IF v_input_role IS NOT NULL AND v_input_role NOT IN ('main', 'accessory') THEN
    RAISE EXCEPTION 'INVALID_ITEM: 无效的设备角色 itemRole (%)', v_input_role;
  END IF;

  IF v_item_id IS NULL THEN
    IF v_idem_key IS NOT NULL THEN
      PERFORM pg_advisory_xact_lock(
        hashtext('v2_cmd_save_item_revision_create'),
        hashtext(v_project_id::text || ':' || v_idem_key)
      );
      SELECT * INTO v_existing_rev
      FROM item_requirement_revisions
      WHERE project_id = v_project_id AND idempotency_key = v_idem_key
      ORDER BY revision_no DESC
      LIMIT 1;
      IF FOUND THEN
        IF v_payload_hash IS NOT NULL AND v_existing_rev.payload_hash IS NOT NULL
           AND v_existing_rev.payload_hash <> v_payload_hash THEN
          RAISE EXCEPTION 'IDEMPOTENCY_CONFLICT: 相同新建设备幂等键对应了不同提交内容';
        END IF;
        RETURN jsonb_build_object(
          'ok', true, 'replayed', true, 'itemId', v_existing_rev.project_item_id,
          'revisionId', v_existing_rev.id, 'revisionNo', v_existing_rev.revision_no
        );
      END IF;
    END IF;

    v_item_id := gen_random_uuid();
    v_effective_name := NULLIF(p_payload->>'name', '');
    IF v_effective_name IS NULL THEN
      RAISE EXCEPTION 'INVALID_ITEM: 新建设备必须提供设备名称';
    END IF;
    v_next_parent_id := NULLIF(p_payload->>'parentId', '')::uuid;
    IF v_next_parent_id IS NOT NULL THEN
      PERFORM 1 FROM project_items WHERE id = v_next_parent_id AND project_id = v_project_id;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'INVALID_ITEM: 所选上级设备不属于当前项目';
      END IF;
    END IF;
    v_effective_role := COALESCE(v_input_role, CASE WHEN v_next_parent_id IS NOT NULL THEN 'accessory' ELSE 'main' END);
    v_effective_assembly_group := NULLIF(BTRIM(COALESCE(p_payload->>'assemblyGroup', '')), '');

    INSERT INTO project_items (
      id, project_id, parent_id, item_code, item_kind, item_role, assembly_group,
      category_path, tags_json, sort_order, status, lock_version
    ) VALUES (
      v_item_id,
      v_project_id,
      v_next_parent_id,
      p_payload->>'itemCode',
      COALESCE(NULLIF(p_payload->>'itemKind', ''), 'demand'),
      v_effective_role,
      v_effective_assembly_group,
      NULLIF(p_payload->>'categoryPath', ''),
      COALESCE(p_payload->'tags', '[]'::jsonb),
      COALESCE((p_payload->>'sortOrder')::integer, 0),
      COALESCE(NULLIF(p_payload->>'status', ''), 'active'),
      1
    );
    v_next_rev_no := 1;
    v_effective_model_spec := NULLIF(p_payload->>'modelSpec', '');
    v_effective_qty_raw := p_payload->>'quantityRaw';
    v_effective_qty_num := NULLIF(p_payload->>'quantityNum', '')::numeric;
    v_effective_unit := NULLIF(p_payload->>'unit', '');
    v_effective_specs := COALESCE(p_payload->'specs', '[]'::jsonb);
    v_effective_conditions := NULLIF(p_payload->>'operatingConditions', '');
    v_effective_source_note := NULLIF(p_payload->>'sourceNote', '');
    v_effective_docs := COALESCE(p_payload->'documentLinks', '[]'::jsonb);
  ELSE
    SELECT * INTO v_cur_item
    FROM project_items
    WHERE id = v_item_id AND project_id = v_project_id
    FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'NOT_FOUND: 找不到对应项目设备条目';
    END IF;

    IF v_idem_key IS NOT NULL THEN
      SELECT * INTO v_existing_rev
      FROM item_requirement_revisions
      WHERE project_item_id = v_item_id AND idempotency_key = v_idem_key;
      IF FOUND THEN
        IF v_payload_hash IS NOT NULL AND v_existing_rev.payload_hash IS NOT NULL
           AND v_existing_rev.payload_hash <> v_payload_hash THEN
          RAISE EXCEPTION 'IDEMPOTENCY_CONFLICT: 相同设备修订幂等键对应了不同提交内容';
        END IF;
        RETURN jsonb_build_object(
          'ok', true, 'replayed', true, 'itemId', v_item_id,
          'revisionId', v_existing_rev.id, 'revisionNo', v_existing_rev.revision_no
        );
      END IF;
    END IF;

    IF v_expected_lock IS NULL THEN
      RAISE EXCEPTION 'LOCK_CONFLICT: 更新已有设备必须提供最新 lockVersion（expectedLockVersion），防止并发盲覆盖';
    END IF;
    IF v_cur_item.lock_version <> v_expected_lock THEN
      RAISE EXCEPTION 'LOCK_CONFLICT: 设备条目已被他人修改，请刷新后重试';
    END IF;

    v_next_parent_id := CASE WHEN p_payload ? 'parentId' THEN NULLIF(p_payload->>'parentId', '')::uuid ELSE v_cur_item.parent_id END;
    IF v_next_parent_id IS NOT NULL THEN
      IF v_next_parent_id = v_item_id THEN
        RAISE EXCEPTION 'INVALID_ITEM: 不能将设备设为自身的子项';
      END IF;
      v_cursor := v_next_parent_id;
      v_depth := 0;
      WHILE v_cursor IS NOT NULL AND v_depth < 64 LOOP
        IF v_cursor = v_item_id THEN
          RAISE EXCEPTION 'INVALID_ITEM: 父子层级形成循环引用，请重新选择所属主项';
        END IF;
        SELECT parent_id INTO v_cursor FROM project_items WHERE id = v_cursor AND project_id = v_project_id;
        IF NOT FOUND AND v_depth = 0 THEN
          RAISE EXCEPTION 'INVALID_ITEM: 所选上级设备不属于当前项目';
        END IF;
        v_depth := v_depth + 1;
      END LOOP;
    END IF;

    v_effective_role := CASE
      WHEN v_input_role IS NOT NULL THEN v_input_role
      WHEN p_payload ? 'parentId' AND v_next_parent_id IS NOT NULL THEN 'accessory'
      ELSE v_cur_item.item_role
    END;
    v_effective_assembly_group := CASE
      WHEN p_payload ? 'assemblyGroup' THEN NULLIF(BTRIM(COALESCE(p_payload->>'assemblyGroup', '')), '')
      ELSE v_cur_item.assembly_group
    END;

    v_prev_rev_id := v_cur_item.current_revision_id;
    IF v_prev_rev_id IS NOT NULL THEN
      SELECT * INTO v_cur_rev
      FROM item_requirement_revisions
      WHERE id = v_prev_rev_id AND project_id = v_project_id;
      v_has_cur_rev := FOUND;
    END IF;

    UPDATE project_items
    SET
      parent_id = v_next_parent_id,
      item_code = CASE WHEN p_payload ? 'itemCode' THEN COALESCE(NULLIF(p_payload->>'itemCode', ''), item_code) ELSE item_code END,
      item_kind = CASE WHEN p_payload ? 'itemKind' THEN COALESCE(NULLIF(p_payload->>'itemKind', ''), item_kind) ELSE item_kind END,
      item_role = v_effective_role,
      assembly_group = v_effective_assembly_group,
      category_path = CASE WHEN p_payload ? 'categoryPath' THEN NULLIF(p_payload->>'categoryPath', '') ELSE category_path END,
      tags_json = CASE WHEN p_payload ? 'tags' THEN COALESCE(p_payload->'tags', '[]'::jsonb) ELSE tags_json END,
      sort_order = CASE WHEN p_payload ? 'sortOrder' THEN COALESCE((p_payload->>'sortOrder')::int, sort_order) ELSE sort_order END,
      status = CASE WHEN p_payload ? 'status' THEN COALESCE(NULLIF(p_payload->>'status', ''), status) ELSE status END,
      lock_version = lock_version + 1
    WHERE id = v_item_id AND project_id = v_project_id;

    SELECT COALESCE(MAX(revision_no), 0) + 1 INTO v_next_rev_no
    FROM item_requirement_revisions
    WHERE project_item_id = v_item_id;

    v_effective_name := CASE WHEN p_payload ? 'name' THEN COALESCE(NULLIF(p_payload->>'name', ''), CASE WHEN v_has_cur_rev THEN v_cur_rev.name ELSE NULL END)
                             WHEN v_has_cur_rev THEN v_cur_rev.name ELSE NULL END;
    IF v_effective_name IS NULL THEN
      RAISE EXCEPTION 'INVALID_ITEM: 设备名称不能为空';
    END IF;
    v_effective_model_spec := CASE WHEN p_payload ? 'modelSpec' THEN NULLIF(p_payload->>'modelSpec', '')
                                   WHEN v_has_cur_rev THEN v_cur_rev.model_spec ELSE NULL END;
    v_effective_qty_raw := CASE WHEN p_payload ? 'quantityRaw' THEN p_payload->>'quantityRaw'
                                WHEN v_has_cur_rev THEN v_cur_rev.quantity_raw ELSE NULL END;
    v_effective_qty_num := CASE WHEN p_payload ? 'quantityNum' THEN NULLIF(p_payload->>'quantityNum', '')::numeric
                                WHEN v_has_cur_rev THEN v_cur_rev.quantity_num ELSE NULL END;
    v_effective_unit := CASE WHEN p_payload ? 'unit' THEN NULLIF(p_payload->>'unit', '')
                             WHEN v_has_cur_rev THEN v_cur_rev.unit ELSE NULL END;
    v_effective_specs := CASE WHEN p_payload ? 'specs' THEN COALESCE(p_payload->'specs', '[]'::jsonb)
                              WHEN v_has_cur_rev THEN COALESCE(v_cur_rev.specs_json, '[]'::jsonb) ELSE '[]'::jsonb END;
    v_effective_conditions := CASE WHEN p_payload ? 'operatingConditions' THEN NULLIF(p_payload->>'operatingConditions', '')
                                   WHEN v_has_cur_rev THEN v_cur_rev.operating_conditions ELSE NULL END;
    v_effective_source_note := CASE WHEN p_payload ? 'sourceNote' THEN NULLIF(p_payload->>'sourceNote', '')
                                    WHEN v_has_cur_rev THEN v_cur_rev.source_note ELSE NULL END;

    IF p_payload ? 'documentLinks' AND jsonb_typeof(p_payload->'documentLinks') = 'array' THEN
      v_inherit_docs := false;
      v_effective_docs := p_payload->'documentLinks';
    ELSE
      v_inherit_docs := (v_prev_rev_id IS NOT NULL);
      v_effective_docs := '[]'::jsonb;
    END IF;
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
    v_effective_name,
    v_effective_model_spec,
    v_effective_qty_raw,
    v_effective_qty_num,
    v_effective_unit,
    v_effective_specs,
    v_effective_conditions,
    v_effective_source_note,
    NULLIF(p_payload->>'changeReason', ''),
    v_idem_key,
    v_payload_hash
  );

  UPDATE project_items
  SET current_revision_id = v_rev_id
  WHERE id = v_item_id AND project_id = v_project_id;

  IF v_inherit_docs THEN
    PERFORM v2_internal_copy_item_revision_doc_links(v_project_id, v_prev_rev_id, v_rev_id);
  ELSIF v_effective_docs IS NOT NULL AND jsonb_typeof(v_effective_docs) = 'array' THEN
    FOR v_doc IN SELECT * FROM jsonb_array_elements(v_effective_docs) LOOP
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

-- ============================================================
-- 5. v2_cmd_requirement_sheet：网页批量保存同步维护 assembly_group 与 item_role
-- ============================================================
CREATE OR REPLACE FUNCTION v2_cmd_requirement_sheet(p jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER AS $$
DECLARE
  pid uuid := (p->>'projectId')::uuid;
  idem text := nullif(p->>'idempotencyKey','');
  receipt record;
  ch jsonb;
  existing project_items%ROWTYPE;
  parent uuid;
  row_payload jsonb;
  result jsonb;
  saved jsonb := '[]';
  changed uuid[] := '{}';
  affected jsonb;
  next_role text;
  next_assembly_group text;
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
    IF nullif(ch->>'itemId','') IS NOT NULL THEN
      SELECT * INTO existing FROM project_items WHERE id=(ch->>'itemId')::uuid AND project_id=pid
        AND lock_version=(ch->>'expectedLockVersion')::int;
      IF NOT FOUND THEN RAISE EXCEPTION 'LOCK_CONFLICT: % 已被修改，请重新核对',ch->>'itemCode'; END IF;
      IF parent=existing.id OR (parent IS NOT NULL AND EXISTS(SELECT 1 FROM project_items WHERE parent_id=existing.id)) THEN
        RAISE EXCEPTION 'LOCK_CONFLICT: 请先调整主项配套关系';
      END IF;
      IF (ch->>'metadataOnly')::boolean THEN
        next_role := CASE
          WHEN ch ? 'itemRole' AND NULLIF(BTRIM(COALESCE(ch->>'itemRole','')), '') IN ('main','accessory')
            THEN BTRIM(ch->>'itemRole')
          WHEN parent IS NOT NULL THEN 'accessory'
          ELSE existing.item_role
        END;
        next_assembly_group := CASE
          WHEN ch ? 'assemblyGroup' THEN NULLIF(BTRIM(COALESCE(ch->>'assemblyGroup','')), '')
          ELSE existing.assembly_group
        END;
        UPDATE project_items
        SET tags_json=ch->'tags',
            category_path=nullif(ch->>'categoryPath',''),
            item_code=ch->>'itemCode',
            parent_id=parent,
            item_kind=ch->>'itemKind',
            item_role=next_role,
            assembly_group=next_assembly_group,
            lock_version=lock_version+1
        WHERE id=existing.id;
        saved:=saved||jsonb_build_array(existing.id);
        CONTINUE;
      END IF;
      row_payload := (ch - 'idempotencyKey' - 'documentLinks') || jsonb_build_object('projectId', pid, 'parentId', parent);
    ELSE
      row_payload := (ch - 'idempotencyKey') || jsonb_build_object('projectId', pid, 'parentId', parent, 'documentLinks', '[]'::jsonb);
    END IF;
    result := v2_cmd_save_item_revision(row_payload);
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
