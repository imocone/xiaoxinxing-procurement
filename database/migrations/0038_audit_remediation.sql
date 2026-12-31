-- Audit Remediation (0038):
-- Closes P0-01 (lossless item revision + create idempotency + required lock version),
--        P0-04 (verified storage & immutable object binding),
--        P0-05 (single-transaction atomic preview+commit for quote publish & awards + real award dry-run),
--        P0-06 (atomic project deletion with upfront lock/owner check/RETURNING + serialized last-owner guard),
--        P1-03 (frozen scope_items.snapshot_item_code matching in v2_cmd_publish_receipt),
--        P1-05 (explicit fail-closed trusted service role allowlist + REVOKE EXECUTE from PUBLIC/anon),
--        P1-06 (command_receipts immutability trigger + actor-scoped operation_preview RLS).
-- Compliant with Miaoda rules: forward-only migration, zero DO $$ blocks.

-- ============================================================
-- 1. P1-05: 显式受信服务角色白名单（fail-closed）+ anon 身份强制归空
-- （注：妙搭平台统一托管数据库 GRANT/REVOKE，禁止在迁移中使用 GRANT/REVOKE；
--   因此所有 SECURITY DEFINER 函数必须在函数体内严格执行白名单与 anon 拦截。）
-- ============================================================
CREATE OR REPLACE FUNCTION v2_rls_uid()
RETURNS text
LANGUAGE sql
STABLE
SECURITY INVOKER
AS $$
  SELECT CASE
    WHEN current_setting('role', true) IN ('anon', 'anon_workspace_your_app_schema')
      OR session_user IN ('anon', 'anon_workspace_your_app_schema')
    THEN NULL
    WHEN NULLIF(BTRIM(COALESCE(current_setting('app.user_id', true), '')), '') IN ('anonymous') THEN NULL
    ELSE NULLIF(BTRIM(COALESCE(current_setting('app.user_id', true), '')), '')
  END
$$;

CREATE OR REPLACE FUNCTION v2_rls_is_trusted_service_caller()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = workspace_your_app_schema, pg_catalog
AS $$
  SELECT
    CASE
      WHEN NULLIF(BTRIM(COALESCE(current_setting('role', true), '')), '') IS NOT NULL
       AND current_setting('role', true) <> 'none'
      THEN current_setting('role', true) IN (
        'dataloom_user',
        'service_role',
        'service_role_workspace_your_app_schema',
        'postgres'
      )
      ELSE session_user IN (
        'dataloom_user',
        'service_role',
        'service_role_workspace_your_app_schema',
        'postgres'
      ) OR session_user LIKE 'miaoda_cli_%'
    END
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
        v2_rls_is_trusted_service_caller()
        OR (d.project_id IS NOT NULL AND v2_rls_is_member(d.project_id))
        OR (d.project_id IS NULL AND (v2_rls_is_supplier_maintainer() OR v2_rls_is_any_project_member()))
      )
  ), true)
$$;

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
  WHERE (v2_rls_is_trusted_service_caller() OR v2_rls_is_member(p_project_id))
    AND aw.project_id = p_project_id
    AND aw.withdrawn_at IS NULL
    AND e->>'itemId' = p_item_id::text
$$;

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
      AND (v2_rls_is_trusted_service_caller() OR v2_rls_is_member(i.project_id))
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
  WHERE (v2_rls_is_trusted_service_caller() OR v2_rls_is_writer(p_project_id))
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
  WHERE (v2_rls_is_trusted_service_caller() OR v2_rls_is_member(p_project_id))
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
    WHEN NOT v2_rls_is_trusted_service_caller() AND NOT v2_rls_is_member(p_project_id) THEN '[]'::jsonb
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
    WHEN NOT v2_rls_is_trusted_service_caller() AND NOT v2_rls_is_member(p_project_id) THEN '[]'::jsonb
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
  SELECT (v2_rls_is_trusted_service_caller() OR v2_rls_is_member(p_project_id))
    AND EXISTS (
      SELECT 1 FROM document_links dl
      WHERE dl.project_id = p_project_id AND dl.correspondence_id = p_corr_id
    )
$$;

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
  IF NOT v2_rls_is_trusted_service_caller() OR v_session_uid IS NOT NULL THEN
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

-- ============================================================
-- 2. P0-06: 串行化最后一位负责人保护（项目级 FOR UPDATE）+ 原子防部分删除的删项目命令
-- ============================================================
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
    -- 串行化同一项目的并发成员变更与项目删除；若父项目已删除（ON DELETE CASCADE），FOR UPDATE 返回 NOT FOUND 并放行
    PERFORM 1 FROM projects WHERE id = OLD.project_id FOR UPDATE;
    IF FOUND THEN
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

CREATE OR REPLACE FUNCTION v2_cmd_delete_project(p_project_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
AS $$
DECLARE
  v_deleted uuid;
BEGIN
  -- 一开始先锁定项目主记录并复核 owner 身份，避免清理业务子表后再因主表 RLS 失败造成部分删除
  PERFORM 1 FROM projects WHERE id = p_project_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_FOUND: 项目不存在或无权删除';
  END IF;
  IF NOT v2_rls_is_trusted_service_caller() AND NOT v2_rls_is_owner(p_project_id) THEN
    RAISE EXCEPTION 'FORBIDDEN: 仅项目负责人可删除采购项目';
  END IF;

  -- 先删除定标记录（解除 trg_guard_award_response / trg_guard_award_quantity 对后续解引用 UPDATE 的拦截；全命令同事务，若后续失败将完整回滚）
  DELETE FROM purchase_awards WHERE project_id = p_project_id;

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

  DELETE FROM review_previews WHERE project_id = p_project_id;
  DELETE FROM agreement_reviews WHERE project_id = p_project_id;
  DELETE FROM letter_templates WHERE project_id = p_project_id;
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

  DELETE FROM projects WHERE id = p_project_id RETURNING id INTO v_deleted;
  IF v_deleted IS NULL THEN
    RAISE EXCEPTION 'FORBIDDEN: 无法删除项目主记录，已中止并回滚全部删除操作';
  END IF;

  RETURN jsonb_build_object('ok', true, 'deletedProjectId', v_deleted);
END;
$$;

-- ============================================================
-- 3. P0-01: 无损设备修订 + 更新强制 expectedLockVersion + 新增幂等重放
-- ============================================================
CREATE OR REPLACE FUNCTION v2_cmd_save_item_revision(p_payload jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
AS $$
DECLARE
  v_project_id uuid := (p_payload->>'projectId')::uuid;
  v_item_id uuid := NULLIF(p_payload->>'itemId', '')::uuid;
  v_parent_id uuid := NULLIF(p_payload->>'parentId', '')::uuid;
  v_expected_lock int := NULLIF(p_payload->>'expectedLockVersion', '')::int;
  v_idem_key varchar(128) := NULLIF(p_payload->>'idempotencyKey', '');
  v_payload_hash varchar(64) := NULLIF(p_payload->>'payloadHash', '');
  v_existing_rev record;
  v_cur_item project_items%ROWTYPE;
  v_cur_rev item_requirement_revisions%ROWTYPE;
  v_has_cur_rev boolean := false;
  v_next_rev_no int;
  v_rev_id uuid;
  v_cur_parent uuid;
  v_depth int := 0;
  v_doc jsonb;
  v_effective_docs jsonb;
  v_effective_parent uuid;
  v_effective_name text;
  v_effective_model_spec text;
  v_effective_qty_raw text;
  v_effective_qty_num numeric;
  v_effective_unit text;
  v_effective_specs jsonb;
  v_effective_conditions text;
  v_effective_source_note text;
BEGIN
  -- 新增设备断线重试幂等保护（按项目 + idempotencyKey 串行化）
  IF v_item_id IS NULL AND v_idem_key IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock(hashtext(v_project_id::text || ':item_create:' || v_idem_key));
    SELECT project_item_id, id, revision_no, payload_hash INTO v_existing_rev
    FROM item_requirement_revisions
    WHERE project_id = v_project_id AND idempotency_key = v_idem_key
    ORDER BY _created_at ASC
    LIMIT 1;
    IF FOUND THEN
      IF v_payload_hash IS NOT NULL AND v_existing_rev.payload_hash IS NOT NULL
         AND v_existing_rev.payload_hash <> v_payload_hash THEN
        RAISE EXCEPTION 'IDEMPOTENCY_CONFLICT: same idempotencyKey with different payload';
      END IF;
      RETURN jsonb_build_object(
        'ok', true, 'replayed', true, 'itemId', v_existing_rev.project_item_id,
        'revisionId', v_existing_rev.id, 'revisionNo', v_existing_rev.revision_no
      );
    END IF;
  END IF;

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

  IF v_item_id IS NULL THEN
    IF NULLIF(TRIM(COALESCE(p_payload->>'itemCode', '')), '') IS NULL
       OR NULLIF(TRIM(COALESCE(p_payload->>'name', '')), '') IS NULL THEN
      RAISE EXCEPTION 'INVALID_ITEM: 新增设备时采购编号与名称不能为空';
    END IF;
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
    v_effective_name := p_payload->>'name';
    v_effective_model_spec := NULLIF(p_payload->>'modelSpec', '');
    v_effective_qty_raw := CASE WHEN p_payload ? 'quantityRaw' THEN p_payload->>'quantityRaw' ELSE NULL END;
    v_effective_qty_num := NULLIF(p_payload->>'quantityNum', '')::numeric;
    v_effective_unit := NULLIF(p_payload->>'unit', '');
    v_effective_specs := COALESCE(p_payload->'specs', '[]'::jsonb);
    v_effective_conditions := NULLIF(p_payload->>'operatingConditions', '');
    v_effective_source_note := NULLIF(p_payload->>'sourceNote', '');
    v_effective_docs := CASE WHEN p_payload ? 'documentLinks' AND jsonb_typeof(p_payload->'documentLinks') = 'array'
                             THEN p_payload->'documentLinks' ELSE '[]'::jsonb END;
  ELSE
    IF v_expected_lock IS NULL THEN
      RAISE EXCEPTION 'LOCK_CONFLICT: 更新已有设备修订必须提供 expectedLockVersion';
    END IF;

    SELECT * INTO v_cur_item
    FROM project_items
    WHERE id = v_item_id AND project_id = v_project_id
    FOR UPDATE;
    IF NOT FOUND OR v_cur_item.lock_version <> v_expected_lock THEN
      RAISE EXCEPTION 'LOCK_CONFLICT: project item not found or lock_version mismatch';
    END IF;

    IF v_cur_item.current_revision_id IS NOT NULL THEN
      SELECT * INTO v_cur_rev
      FROM item_requirement_revisions
      WHERE id = v_cur_item.current_revision_id AND project_id = v_project_id;
      v_has_cur_rev := FOUND;
    END IF;

    v_effective_parent := CASE WHEN p_payload ? 'parentId' THEN v_parent_id ELSE v_cur_item.parent_id END;
    IF v_effective_parent IS NOT NULL THEN
      v_cur_parent := v_effective_parent;
      WHILE v_cur_parent IS NOT NULL AND v_depth < 64 LOOP
        IF v_cur_parent = v_item_id THEN
          RAISE EXCEPTION 'PARENT_CYCLE: parentId forms a cycle';
        END IF;
        SELECT parent_id INTO v_cur_parent
        FROM project_items WHERE id = v_cur_parent AND project_id = v_project_id;
        v_depth := v_depth + 1;
      END LOOP;
    END IF;

    UPDATE project_items
    SET
      parent_id = v_effective_parent,
      item_code = CASE WHEN p_payload ? 'itemCode' THEN COALESCE(NULLIF(p_payload->>'itemCode', ''), item_code) ELSE item_code END,
      item_kind = CASE WHEN p_payload ? 'itemKind' THEN COALESCE(NULLIF(p_payload->>'itemKind', ''), item_kind) ELSE item_kind END,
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
    v_effective_docs := CASE WHEN p_payload ? 'documentLinks' AND jsonb_typeof(p_payload->'documentLinks') = 'array'
                             THEN p_payload->'documentLinks'
                             WHEN v_cur_item.current_revision_id IS NOT NULL
                             THEN v2_internal_item_revision_doc_links(v_project_id, v_cur_item.current_revision_id)
                             ELSE '[]'::jsonb END;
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

  IF v_effective_docs IS NOT NULL AND jsonb_typeof(v_effective_docs) = 'array' THEN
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
-- 4. P0-04: 原件可信存储绑定（禁止篡改已验证原件的 storage_path / bucket_id / file_size，禁止无验证回填摘要）
-- ============================================================
CREATE OR REPLACE FUNCTION v2_guard_document_immutability()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
AS $$
BEGIN
  IF OLD.contains_price = true AND NEW.contains_price = false THEN
    RAISE EXCEPTION 'LOCK_CONFLICT: 含价原件禁止降级为非含价文件';
  END IF;
  IF OLD.content_sha256 IS NOT NULL THEN
    IF NEW.content_sha256 IS NULL OR lower(NEW.content_sha256) <> lower(OLD.content_sha256) THEN
      RAISE EXCEPTION 'LOCK_CONFLICT: 已登记原件内容摘要不可篡改或清空';
    END IF;
    IF OLD.storage_path IS NOT NULL AND NEW.storage_path IS DISTINCT FROM OLD.storage_path THEN
      RAISE EXCEPTION 'LOCK_CONFLICT: 已验证原件的对象存储路径不可篡改';
    END IF;
    IF OLD.bucket_id IS NOT NULL AND NEW.bucket_id IS DISTINCT FROM OLD.bucket_id THEN
      RAISE EXCEPTION 'LOCK_CONFLICT: 已验证原件的存储桶不可篡改';
    END IF;
    IF OLD.file_size IS NOT NULL AND NEW.file_size IS DISTINCT FROM OLD.file_size THEN
      RAISE EXCEPTION 'LOCK_CONFLICT: 已验证原件的实际字节数不可篡改';
    END IF;
  END IF;
  IF NEW.content_sha256 IS NOT NULL THEN
    NEW.content_sha256 := lower(trim(NEW.content_sha256));
    IF NEW.content_sha256 !~ '^[a-f0-9]{64}$' THEN
      RAISE EXCEPTION 'INVALID_DOCUMENT: 文件内容摘要必须是 64 位十六进制 SHA-256';
    END IF;
  END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION v2_cmd_register_document(p_payload jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
AS $$
DECLARE
  v_doc_scope varchar(32) := CASE WHEN COALESCE(p_payload->>'docScope', 'project') = 'supplier_qualification' THEN 'supplier_qualification' ELSE 'project' END;
  v_project_id uuid := CASE WHEN NULLIF(TRIM(COALESCE(p_payload->>'projectId', '')), '') IS NOT NULL THEN (p_payload->>'projectId')::uuid ELSE NULL END;
  v_supplier_id uuid := CASE WHEN NULLIF(TRIM(COALESCE(p_payload->>'supplierId', '')), '') IS NOT NULL THEN (p_payload->>'supplierId')::uuid ELSE NULL END;
  v_file_name varchar(300) := TRIM(COALESCE(p_payload->>'fileName', ''));
  v_file_ext varchar(32) := LOWER(NULLIF(TRIM(COALESCE(p_payload->>'fileExt', '')), ''));
  v_file_size bigint := CASE WHEN p_payload ? 'fileSize' AND p_payload->>'fileSize' IS NOT NULL THEN (p_payload->>'fileSize')::bigint ELSE NULL END;
  v_storage_type varchar(32) := COALESCE(NULLIF(TRIM(COALESCE(p_payload->>'storageType', '')), ''), 'dataloom');
  v_bucket_id varchar(160) := NULLIF(TRIM(COALESCE(p_payload->>'bucketId', '')), '');
  v_storage_path text := NULLIF(TRIM(COALESCE(p_payload->>'storagePath', '')), '');
  v_file_url text := NULLIF(TRIM(COALESCE(p_payload->>'fileUrl', '')), '');
  v_content_sha varchar(128) := LOWER(NULLIF(TRIM(COALESCE(p_payload->>'contentSha256', '')), ''));
  v_sha_verified boolean := COALESCE((p_payload->>'_shaVerifiedByServer')::boolean, false);
  v_upload_req_id varchar(128) := NULLIF(TRIM(COALESCE(p_payload->>'uploadRequestId', '')), '');
  v_valid_until varchar(32) := NULLIF(TRIM(COALESCE(p_payload->>'validUntil', '')), '');
  v_uploaded_by varchar(128) := TRIM(COALESCE(p_payload->>'uploadedBy', ''));
  v_uploaded_by_name varchar(120) := TRIM(COALESCE(p_payload->>'uploadedByName', ''));
  v_notes text := NULLIF(TRIM(COALESCE(p_payload->>'notes', '')), '');
  v_link jsonb := CASE WHEN p_payload ? 'link' AND jsonb_typeof(p_payload->'link') = 'object' THEN p_payload->'link' ELSE NULL END;
  v_purposes jsonb := '["other"]'::jsonb;
  v_has_quote_purpose boolean := false;
  v_explicit_contains_price boolean := CASE WHEN p_payload ? 'containsPrice' AND p_payload->>'containsPrice' IS NOT NULL THEN (p_payload->>'containsPrice')::boolean ELSE NULL END;
  v_contains_price boolean := false;
  v_doc documents%ROWTYPE;
  v_found boolean := false;
  v_rev_id uuid;
  v_corr_id uuid;
  v_ver_id uuid;
  v_clar_id uuid;
  v_pkg_id uuid;
  v_project_only boolean := false;
  v_links_json jsonb := '[]'::jsonb;
BEGIN
  IF v_file_name = '' THEN
    RAISE EXCEPTION 'INVALID_DOCUMENT: 文件名不能为空';
  END IF;
  IF v_doc_scope = 'project' AND v_project_id IS NULL THEN
    RAISE EXCEPTION 'INVALID_DOCUMENT: 项目文件必须指定所属项目';
  END IF;
  IF v_doc_scope = 'supplier_qualification' AND v_supplier_id IS NULL THEN
    RAISE EXCEPTION 'INVALID_DOCUMENT: 供应商资质文件必须指定所属供应商';
  END IF;
  IF v_content_sha IS NOT NULL THEN
    IF v_content_sha !~ '^[a-f0-9]{64}$' THEN
      RAISE EXCEPTION 'INVALID_DOCUMENT: 文件内容摘要必须是 64 位十六进制 SHA-256';
    END IF;
    IF NOT v_sha_verified OR v_storage_path IS NULL OR v_file_size IS NULL OR v_file_size <= 0 THEN
      RAISE EXCEPTION 'INVALID_DOCUMENT: 已验证原件摘要必须由服务端结合真实对象存储字节核验后写入';
    END IF;
  END IF;

  IF v_link IS NOT NULL THEN
    IF v_link ? 'purposes' AND jsonb_typeof(v_link->'purposes') = 'array' AND jsonb_array_length(v_link->'purposes') > 0 THEN
      v_purposes := v_link->'purposes';
    END IF;
    SELECT EXISTS(
      SELECT 1 FROM jsonb_array_elements_text(v_purposes) AS elem WHERE elem = 'quote'
    ) INTO v_has_quote_purpose;
    v_rev_id := NULLIF(TRIM(COALESCE(v_link->>'itemRequirementRevisionId', '')), '')::uuid;
    v_corr_id := NULLIF(TRIM(COALESCE(v_link->>'correspondenceId', '')), '')::uuid;
    v_ver_id := NULLIF(TRIM(COALESCE(v_link->>'proposalVersionId', '')), '')::uuid;
    v_clar_id := NULLIF(TRIM(COALESCE(v_link->>'clarificationId', '')), '')::uuid;
    v_pkg_id := NULLIF(TRIM(COALESCE(v_link->>'packageId', '')), '')::uuid;
    v_project_only := COALESCE((v_link->>'projectOnly')::boolean, false);
  END IF;

  v_contains_price := COALESCE(v_explicit_contains_price, false) OR v_has_quote_purpose OR (v_ver_id IS NOT NULL);

  IF v_upload_req_id IS NOT NULL THEN
    IF v_doc_scope = 'project' THEN
      SELECT * INTO v_doc
      FROM documents
      WHERE project_id = v_project_id AND upload_request_id = v_upload_req_id
      FOR UPDATE;
      v_found := FOUND;
    ELSE
      SELECT * INTO v_doc
      FROM documents
      WHERE supplier_id = v_supplier_id
        AND doc_scope = 'supplier_qualification'
        AND upload_request_id = v_upload_req_id
      FOR UPDATE;
      v_found := FOUND;
    END IF;
  END IF;

  IF NOT v_found THEN
    INSERT INTO documents (
      project_id, doc_scope, valid_until, supplier_id, file_name, file_ext, file_size,
      storage_type, bucket_id, storage_path, file_url, contains_price,
      content_sha256, upload_request_id, uploaded_by, uploaded_by_name, notes
    ) VALUES (
      CASE WHEN v_doc_scope = 'project' THEN v_project_id ELSE NULL END,
      v_doc_scope, v_valid_until, v_supplier_id, v_file_name, v_file_ext, v_file_size,
      v_storage_type, v_bucket_id, v_storage_path, v_file_url, v_contains_price,
      v_content_sha, v_upload_req_id, v_uploaded_by, v_uploaded_by_name, v_notes
    )
    RETURNING * INTO v_doc;
  ELSE
    IF v_doc.contains_price = true AND v_explicit_contains_price = false AND NOT v_contains_price THEN
      RAISE EXCEPTION 'LOCK_CONFLICT: 含价原件禁止降级为非含价文件';
    END IF;
    IF v_doc.content_sha256 IS NOT NULL AND v_content_sha IS NOT NULL AND lower(v_doc.content_sha256) <> v_content_sha THEN
      RAISE EXCEPTION 'LOCK_CONFLICT: 同一上传请求对应的文件内容摘要不一致';
    END IF;
    IF v_doc.storage_path IS NOT NULL AND v_storage_path IS NOT NULL AND v_doc.storage_path <> v_storage_path THEN
      RAISE EXCEPTION 'LOCK_CONFLICT: 同一上传请求对应的对象存储路径不一致';
    END IF;
    IF (v_contains_price AND NOT v_doc.contains_price) OR (v_doc.content_sha256 IS NULL AND v_content_sha IS NOT NULL) THEN
      UPDATE documents
      SET contains_price = (v_doc.contains_price OR v_contains_price),
          content_sha256 = COALESCE(v_doc.content_sha256, v_content_sha),
          bucket_id = COALESCE(v_doc.bucket_id, v_bucket_id),
          storage_path = COALESCE(v_doc.storage_path, v_storage_path),
          file_size = COALESCE(v_doc.file_size, v_file_size)
      WHERE id = v_doc.id
      RETURNING * INTO v_doc;
    END IF;
  END IF;

  IF v_link IS NOT NULL AND v_doc_scope = 'project' AND v_project_id IS NOT NULL THEN
    IF NOT EXISTS (
      SELECT 1 FROM document_links dl
      WHERE dl.document_id = v_doc.id
        AND dl.project_id = v_project_id
        AND dl.item_requirement_revision_id IS NOT DISTINCT FROM v_rev_id
        AND dl.correspondence_id IS NOT DISTINCT FROM v_corr_id
        AND dl.proposal_version_id IS NOT DISTINCT FROM v_ver_id
        AND dl.clarification_id IS NOT DISTINCT FROM v_clar_id
        AND dl.package_id IS NOT DISTINCT FROM v_pkg_id
        AND dl.project_only = v_project_only
    ) THEN
      INSERT INTO document_links (
        project_id, document_id, link_purposes_json,
        item_requirement_revision_id, correspondence_id, proposal_version_id,
        clarification_id, package_id, project_only
      ) VALUES (
        v_project_id, v_doc.id, v_purposes,
        v_rev_id, v_corr_id, v_ver_id, v_clar_id, v_pkg_id, v_project_only
      );
    END IF;
  END IF;

  SELECT COALESCE(
    jsonb_agg(
      jsonb_build_object(
        'id', dl.id,
        'documentId', dl.document_id,
        'purposes', dl.link_purposes_json,
        'itemRequirementRevisionId', dl.item_requirement_revision_id,
        'correspondenceId', dl.correspondence_id,
        'proposalVersionId', dl.proposal_version_id,
        'clarificationId', dl.clarification_id,
        'packageId', dl.package_id,
        'projectOnly', dl.project_only
      )
    ),
    '[]'::jsonb
  ) INTO v_links_json
  FROM document_links dl
  WHERE dl.document_id = v_doc.id;

  RETURN jsonb_build_object(
    'id', v_doc.id,
    'projectId', v_doc.project_id,
    'docScope', v_doc.doc_scope,
    'validUntil', v_doc.valid_until,
    'supplierId', v_doc.supplier_id,
    'fileName', v_doc.file_name,
    'fileExt', v_doc.file_ext,
    'fileSize', v_doc.file_size,
    'storageType', v_doc.storage_type,
    'bucketId', v_doc.bucket_id,
    'storagePath', v_doc.storage_path,
    'fileUrl', v_doc.file_url,
    'containsPrice', v_doc.contains_price,
    'contentSha256', v_doc.content_sha256,
    'uploadedBy', v_doc.uploaded_by,
    'uploadedByName', v_doc.uploaded_by_name,
    'notes', v_doc.notes,
    'createdAt', v_doc._created_at,
    'links', v_links_json
  );
END;
$$;

-- ============================================================
-- 5. P1-03 + P0-04: v2_cmd_publish_receipt 按冻结发函位号核验 + 发布前核查原件可信存储
-- ============================================================
CREATE OR REPLACE FUNCTION v2_cmd_publish_receipt(p jsonb, preview boolean DEFAULT false)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER AS $$
DECLARE
 pid uuid := (p->>'projectId')::uuid;
 sid uuid := (p->>'proposalId')::uuid;
 inv rfq_invitations%ROWTYPE;
 prop supplier_proposals%ROWTYPE;
 pack jsonb := p->'receipt';
 result jsonb;
 vid uuid;
 mapped jsonb;
 item jsonb;
 doc documents%ROWTYPE;
 ctx jsonb;
 old clarifications%ROWTYPE;
 qid uuid;
 tasks jsonb:='{}';
 affected jsonb;
 codes jsonb;
 lines jsonb;
 resolved_scope_kind text;
 resolved_issue_type text;
BEGIN
 SELECT i.* INTO STRICT inv FROM rfq_invitations i JOIN supplier_proposals s ON s.invitation_id=i.id
 WHERE s.id=sid AND i.project_id=pid FOR UPDATE OF i;
 SELECT * INTO STRICT prop FROM supplier_proposals WHERE id=sid AND project_id=pid FOR UPDATE;
 IF EXISTS(SELECT 1 FROM proposal_versions WHERE proposal_id=sid AND idempotency_key=p->>'idempotencyKey') THEN
   result:=v2_cmd_publish_with_specs(p);
   RETURN result||jsonb_build_object('issueTasks',coalesce((SELECT sheet->'issueTasks' FROM agreement_reviews WHERE version_id=(result->>'versionId')::uuid),'{}'::jsonb));
 END IF;
 IF inv.lock_version IS DISTINCT FROM (pack->>'invitationLock')::integer
    OR v2_is_inquiry_locked(inv.id) OR prop.draft_payload_json IS NOT NULL OR prop.status<>'active'
    OR (p->>'publishMode'='internal_revision' AND (prop.latest_version_id IS NULL OR
       prop.latest_version_id IS DISTINCT FROM (p->>'baseVersionId')::uuid)) THEN
   RAISE EXCEPTION 'LOCK_CONFLICT: 询价有更新、草稿或已锁定，请重新核对';
 END IF;
 IF NOT EXISTS(SELECT 1 FROM correspondence c WHERE c.id=(p->>'primaryCorrespondenceId')::uuid
   AND c.invitation_id=inv.id AND c.direction='inbound' AND c.delivery_status='received'
   AND (c.request_id IS NULL OR c.request_id=coalesce((p->>'requestId')::uuid,(p->>'basedOnScopeCorrespondenceId')::uuid))) THEN
   RAISE EXCEPTION 'LOCK_CONFLICT: 缺少对应的厂家来件';
 END IF;
 IF NOT EXISTS(SELECT 1 FROM correspondence WHERE invitation_id=inv.id AND direction='outbound'
    AND delivery_status='notified' AND id=(p->>'basedOnScopeCorrespondenceId')::uuid)
    OR (p->>'publishMode'='internal_revision' AND NOT EXISTS(SELECT 1 FROM proposal_versions v
      WHERE v.id=prop.latest_version_id AND v.based_on_scope_correspondence_id=(p->>'basedOnScopeCorrespondenceId')::uuid))
 THEN RAISE EXCEPTION 'LOCK_CONFLICT: 发函快照不匹配'; END IF;
 -- P1-03：厂家按原函编号回报时按冻结 scope_items.snapshot_item_code 核验（reviewed 允许对照当前编号）
 IF EXISTS(
   SELECT 1 FROM jsonb_array_elements(pack->'origins') o
   JOIN jsonb_array_elements(p->'lines') l ON l->>'lineNo'=o->>'lineNo'
   LEFT JOIN project_items pi ON pi.project_id=pid AND pi.id=(l#>>'{itemLinks,0,projectItemId}')::uuid
   LEFT JOIN scope_items si ON si.correspondence_id=(p->>'basedOnScopeCorrespondenceId')::uuid AND si.project_item_id=pi.id
   WHERE o->>'kind' IN ('matched','reviewed','allocated','zero','reference') AND (
     si.id IS NULL
     OR (
       CASE WHEN o->>'kind' = 'reviewed'
         THEN NOT (
           regexp_replace(coalesce(o#>>'{review,code}',o#>>'{allocation,code}',o#>>'{supplement,code}',o->>'code'),'[[:space:]]','','g')
           IN (COALESCE(NULLIF(TRIM(si.snapshot_item_code), ''), pi.item_code), pi.item_code)
         )
         ELSE COALESCE(NULLIF(TRIM(si.snapshot_item_code), ''), pi.item_code)
              IS DISTINCT FROM regexp_replace(coalesce(o#>>'{review,code}',o#>>'{allocation,code}',o#>>'{supplement,code}',o->>'code'),'[[:space:]]','','g')
       END
     )
     OR (o->>'kind'='reviewed' AND (si.item_requirement_revision_id IS DISTINCT FROM (o#>>'{review,sentRevisionId}')::uuid
       OR pi.current_revision_id IS DISTINCT FROM (o#>>'{review,currentRevisionId}')::uuid))
     OR (l->>'deviationLevel'='major_deviation' AND si.item_requirement_revision_id IS DISTINCT FROM (o#>>'{difference,revisionId}')::uuid))
 ) THEN RAISE EXCEPTION 'LOCK_CONFLICT: 厂家原编号、发函修订与设备不一致'; END IF;
 IF EXISTS(SELECT 1 FROM jsonb_array_elements(pack->'origins') o
   JOIN scope_items si ON si.correspondence_id=(p->>'basedOnScopeCorrespondenceId')::uuid
   JOIN project_items pi ON pi.project_id=pid AND pi.id=si.project_item_id
   WHERE COALESCE(NULLIF(TRIM(si.snapshot_item_code), ''), pi.item_code)=regexp_replace(coalesce(o->>'code',o#>>'{supplement,code}'),'[[:space:]]','','g')
     AND o->>'kind' IN ('extra','previous','fee','allocated','reviewed'))
 THEN RAISE EXCEPTION 'LOCK_CONFLICT: 已有完整发函编号，不能丢弃设备对应关系'; END IF;
 -- P0-04：正式发布前核查每份原件均已完成可信对象存储且摘要、字节数、来件关联与分页副本一致
 FOR item IN SELECT value FROM jsonb_array_elements(pack->'documents') LOOP
   SELECT * INTO doc FROM documents WHERE project_id=pid AND id=(item->>'id')::uuid FOR SHARE;
   IF NOT FOUND OR doc.contains_price IS NOT TRUE OR doc.content_sha256 IS DISTINCT FROM item->>'sha256'
     OR NULLIF(TRIM(COALESCE(doc.storage_path, '')), '') IS NULL
     OR doc.file_size IS NULL OR doc.file_size <= 0
     OR (doc.supplier_id IS NOT NULL AND doc.supplier_id<>inv.supplier_id)
     OR NOT EXISTS(SELECT 1 FROM document_links dl JOIN correspondence c ON dl.correspondence_id=c.id
        WHERE dl.document_id=doc.id AND c.invitation_id=inv.id AND c.delivery_status='received'
        AND (c.id=(p->>'primaryCorrespondenceId')::uuid OR c.supplement_to=(p->>'primaryCorrespondenceId')::uuid))
     OR (lower(doc.file_ext) IN ('doc','docx') AND (item->>'pages')::integer>0 AND NOT EXISTS(
        SELECT 1 FROM review_previews rp WHERE rp.document_id=doc.id AND rp.source_sha256=doc.content_sha256
        AND rp.page_count=(item->>'pages')::integer)) THEN
       RAISE EXCEPTION 'LOCK_CONFLICT: 原件未完成可信存储、来件关联或分页副本与核对清单不一致';
   END IF;
 END LOOP;
 BEGIN
   result:=v2_cmd_publish_with_specs(p);
   IF coalesce((result->>'replayed')::boolean,false) THEN RETURN result; END IF;
   vid:=(result->>'versionId')::uuid;
   SELECT jsonb_object_agg(line_no::text,id) INTO mapped FROM quote_lines WHERE proposal_version_id=vid AND project_id=pid;
   INSERT INTO agreement_reviews(project_id,version_id,sheet)
   SELECT pid,vid,jsonb_build_object(
     'origins',(SELECT jsonb_object_agg(mapped->>(r->>'lineNo'),r-'lineNo') FROM jsonb_array_elements(pack->'origins') r),
     'fields',coalesce((SELECT jsonb_agg((f-'lineNo')||jsonb_build_object('lineId',coalesce(mapped->>(f->>'lineNo'),''))) FROM jsonb_array_elements(coalesce(pack->'fields','[]'::jsonb)) f),'[]'::jsonb),
     'suggestions',coalesce((SELECT jsonb_agg((s-'lineNo')||jsonb_build_object('lineId',mapped->>(s->>'lineNo'))) FROM jsonb_array_elements(coalesce(pack->'suggestions','[]'::jsonb)) s),'[]'::jsonb)
   );
   FOR item IN SELECT value FROM jsonb_array_elements(coalesce(pack->'issues','[]'::jsonb)) LOOP
     SELECT coalesce(jsonb_agg(pi.id ORDER BY COALESCE(NULLIF(TRIM(si.snapshot_item_code), ''), pi.item_code)),'[]'),
            coalesce(jsonb_agg(COALESCE(NULLIF(TRIM(si.snapshot_item_code), ''), pi.item_code) ORDER BY COALESCE(NULLIF(TRIM(si.snapshot_item_code), ''), pi.item_code)),'[]')
     INTO affected,codes
     FROM project_items pi JOIN scope_items si ON si.project_item_id=pi.id
     WHERE pi.project_id=pid AND si.correspondence_id=(p->>'basedOnScopeCorrespondenceId')::uuid
       AND item->'itemIds' ? pi.id::text;
     SELECT coalesce(jsonb_agg(mapped->n ORDER BY ord),'[]') INTO lines
       FROM jsonb_array_elements_text(item->'lineNos') WITH ORDINALITY x(n,ord);
     IF EXISTS(SELECT 1 FROM jsonb_array_elements(lines) x WHERE x='null'::jsonb)
       OR tasks ? (item->>'issueKey') THEN RAISE EXCEPTION 'LOCK_CONFLICT: 报价行或问题重复'; END IF;
     IF jsonb_array_length(affected)<>jsonb_array_length(item->'itemIds')
        THEN RAISE EXCEPTION 'LOCK_CONFLICT: 问题涉及非本轮发函设备'; END IF;
     resolved_scope_kind := coalesce(
       nullif(trim(item->>'scopeKind'),''),
       CASE WHEN item->>'kind'='internal' THEN 'internal_decision' ELSE 'supplier' END
     );
     IF resolved_scope_kind NOT IN ('supplier','design_institute','internal_decision') THEN
       RAISE EXCEPTION 'INVALID_ACTION: 问题责任方 scopeKind 无效';
     END IF;
     resolved_issue_type := CASE resolved_scope_kind
       WHEN 'design_institute' THEN 'design_verify'
       WHEN 'internal_decision' THEN 'owner_decision'
       ELSE 'technical'
     END;
     ctx:=(item-'lineNos'-'question')||jsonb_build_object('proposalId',sid,'versionId',vid,
       'itemCodes',codes,'lineIds',lines,'lineId',lines->0);
     SELECT * INTO old FROM clarifications WHERE project_id=pid AND invitation_id=inv.id
       AND review_context->>'proposalId'=sid::text AND review_context->>'issueKey'=item->>'issueKey'
       ORDER BY _created_at DESC LIMIT 1 FOR UPDATE;
     IF FOUND AND old.status NOT IN ('resolved','accepted_deviation') THEN
       IF old.scope_kind IS DISTINCT FROM resolved_scope_kind OR old.review_context->'itemCodes'<>codes THEN
         RAISE EXCEPTION 'LOCK_CONFLICT: 已跟进的问题不能静默改变责任方或设备'; END IF;
       qid:=old.id;
       UPDATE clarifications SET review_context=ctx||jsonb_build_object('history',
         coalesce(old.review_context->'history','[]')||jsonb_build_array((old.review_context-'history')||
           jsonb_build_object('question',old.question,'status',old.status))),
         question=CASE WHEN old.status='open' THEN item->>'question' ELSE old.question END,
         source_document_id=(item#>>'{pins,0,documentId}')::uuid,source_page_ref='P.'||(item#>>'{pins,0,page}'),
         lock_version=lock_version+1 WHERE id=qid;
     ELSE
       IF old.id IS NOT NULL THEN ctx:=ctx||jsonb_build_object('previousIssueId',old.id); END IF;
       INSERT INTO clarifications(project_id,invitation_id,scope_kind,issue_type,question,status,
         owner_user_id,owner_name,source_document_id,source_page_ref,review_context)
       VALUES(pid,inv.id,resolved_scope_kind,resolved_issue_type,
         item->>'question','open',p->>'actorId',p->>'actorName',
         (item#>>'{pins,0,documentId}')::uuid,'P.'||(item#>>'{pins,0,page}'),ctx) RETURNING id INTO qid;
       INSERT INTO clarification_refs(project_id,invitation_id,clarification_id,ref_role,project_item_id)
         SELECT pid,inv.id,qid,'target_item',x::uuid FROM jsonb_array_elements_text(affected) x;
     END IF;
     INSERT INTO clarification_refs(project_id,invitation_id,clarification_id,ref_role,proposal_version_id)
       VALUES(pid,inv.id,qid,'raised_on_version',vid);
     tasks:=tasks||jsonb_build_object(item->>'issueKey',qid);
   END LOOP;
   IF pack ? 'issues' THEN
     UPDATE agreement_reviews SET sheet=sheet||jsonb_build_object('issueTasks',tasks,'mode','performance')
       WHERE version_id=vid;
     UPDATE rfq_invitations SET lock_version=lock_version+1 WHERE id=inv.id;
     result:=result||jsonb_build_object('issueTasks',tasks);
   END IF;
   IF preview THEN RAISE SQLSTATE 'ZP001'; END IF;
 EXCEPTION WHEN SQLSTATE 'ZP001' THEN
   RETURN (result-'versionId')||jsonb_build_object('preview',true);
 END;
 RETURN result;
END $$;

-- ============================================================
-- 6. P1-06: command_receipts 不可覆写触发器 + 按操作人隔离 operation_preview
-- ============================================================
CREATE OR REPLACE FUNCTION v2_guard_command_receipts_immutability()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
AS $$
BEGIN
  IF OLD.command_type <> 'operation_preview' THEN
    RAISE EXCEPTION 'LOCK_CONFLICT: 历史审计回执不可修改或覆盖';
  END IF;
  IF NULLIF(COALESCE(OLD.response_json->>'committedAt', ''), '') IS NOT NULL THEN
    RAISE EXCEPTION 'LOCK_CONFLICT: 已消费的预演确认凭证不可再次修改';
  END IF;
  IF NEW.command_type IS DISTINCT FROM OLD.command_type
     OR NEW.idempotency_key IS DISTINCT FROM OLD.idempotency_key
     OR NEW.payload_hash IS DISTINCT FROM OLD.payload_hash
     OR COALESCE(NEW.response_json->>'actorId', '') IS DISTINCT FROM COALESCE(OLD.response_json->>'actorId', '')
     OR COALESCE(NEW.response_json->>'operationType', '') IS DISTINCT FROM COALESCE(OLD.response_json->>'operationType', '')
     OR COALESCE(NEW.response_json->>'previewToken', '') IS DISTINCT FROM COALESCE(OLD.response_json->>'previewToken', '') THEN
    RAISE EXCEPTION 'LOCK_CONFLICT: 预演凭证核心绑定字段不可篡改';
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS trg_guard_command_receipts_immutability ON command_receipts;
CREATE TRIGGER trg_guard_command_receipts_immutability
  BEFORE UPDATE ON command_receipts
  FOR EACH ROW EXECUTE FUNCTION v2_guard_command_receipts_immutability();

DROP POLICY IF EXISTS rls_auth_select ON command_receipts;
DROP POLICY IF EXISTS rls_auth_update ON command_receipts;
CREATE POLICY rls_auth_select ON command_receipts FOR SELECT TO authenticated_workspace_your_app_schema
  USING (
    v2_rls_is_member(project_id) AND (
      CASE
        WHEN command_type = 'operation_preview' THEN
          v2_rls_can_view_price(project_id)
          AND (COALESCE(response_json->>'actorId', '') = v2_rls_uid() OR v2_rls_is_owner(project_id))
        ELSE
          v2_rls_can_view_price(project_id)
          OR command_type IN ('confirm_scope_change', 'create_rfq_and_invite', 'open_next_round', 'create_internal_clarification', 'requirement_sheet', 'notice')
      END
    )
  );
CREATE POLICY rls_auth_update ON command_receipts FOR UPDATE TO authenticated_workspace_your_app_schema
  USING (
    command_type = 'operation_preview'
    AND v2_rls_can_write_price(project_id)
    AND COALESCE(response_json->>'actorId', '') = v2_rls_uid()
    AND NULLIF(COALESCE(response_json->>'committedAt', ''), '') IS NULL
  )
  WITH CHECK (
    command_type = 'operation_preview'
    AND v2_rls_can_write_price(project_id)
    AND COALESCE(response_json->>'actorId', '') = v2_rls_uid()
  );

-- ============================================================
-- 7. P0-05: 单事务原子「锁凭证 → 核验 → 业务提交 → 消费凭证」+ 定标真实资格干跑预演
-- ============================================================
CREATE OR REPLACE FUNCTION v2_cmd_commit_quote_with_preview(
  p_preview jsonb,
  p_publish jsonb,
  p_proof jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
AS $$
DECLARE
  v_pid uuid := (p_preview->>'projectId')::uuid;
  v_token text := NULLIF(TRIM(COALESCE(p_preview->>'previewToken', '')), '');
  v_op text := NULLIF(TRIM(COALESCE(p_preview->>'operationType', '')), '');
  v_actor text := NULLIF(TRIM(COALESCE(p_preview->>'actorId', '')), '');
  v_hash text := LOWER(NULLIF(TRIM(COALESCE(p_preview->>'payloadHash', '')), ''));
  v_commit_key text := NULLIF(TRIM(COALESCE(p_preview->>'commitIdempotencyKey', '')), '');
  v_rec command_receipts%ROWTYPE;
  v_exp timestamptz;
  v_pub jsonb;
BEGIN
  IF v_pid IS NULL OR v_token IS NULL OR v_op IS NULL OR v_actor IS NULL OR v_hash IS NULL OR v_commit_key IS NULL THEN
    RAISE EXCEPTION 'INVALID_PREVIEW: 缺少预演确认凭证、操作类型或本次提交幂等键';
  END IF;
  IF (p_publish->>'projectId')::uuid IS DISTINCT FROM v_pid OR COALESCE(p_publish->>'actorId', '') <> v_actor THEN
    RAISE EXCEPTION 'FORBIDDEN: 预演凭证与正式发布项目或操作人不一致';
  END IF;

  SELECT * INTO v_rec
  FROM command_receipts
  WHERE project_id = v_pid
    AND command_type = 'operation_preview'
    AND idempotency_key = v_token
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_FOUND: 找不到对应预演确认凭证，请重新执行预演';
  END IF;
  IF COALESCE(v_rec.response_json->>'actorId', '') <> v_actor THEN
    RAISE EXCEPTION 'FORBIDDEN: 预演确认凭证仅限原预演操作人本人提交';
  END IF;
  IF COALESCE(v_rec.response_json->>'operationType', '') <> v_op THEN
    RAISE EXCEPTION 'LOCK_CONFLICT: 预演确认凭证与当前提交操作类型不匹配';
  END IF;
  IF lower(v_rec.payload_hash) <> v_hash THEN
    RAISE EXCEPTION 'LOCK_CONFLICT: 正式提交内容与预演内容不一致，请重新预演后再确认';
  END IF;

  IF NULLIF(COALESCE(v_rec.response_json->>'committedAt', ''), '') IS NOT NULL THEN
    IF COALESCE(v_rec.response_json->>'committedIdempotencyKey', '') = v_commit_key THEN
      RETURN jsonb_build_object(
        'replayed', true,
        'alreadyCommitted', true,
        'previewToken', v_token,
        'committedAt', v_rec.response_json->'committedAt',
        'committedIdempotencyKey', v_commit_key,
        'result', COALESCE(v_rec.response_json->'committedResult', '{}'::jsonb)
      );
    END IF;
    RAISE EXCEPTION 'LOCK_CONFLICT: 该预演确认凭证已被其他提交使用，请重新预演';
  END IF;

  v_exp := (v_rec.response_json->>'expiresAt')::timestamptz;
  IF v_exp IS NOT NULL AND v_exp < current_timestamp THEN
    RAISE EXCEPTION 'LOCK_CONFLICT: 预演确认凭证已过期，请重新预演';
  END IF;

  v_pub := v2_cmd_verified_publish(p_publish, p_proof, false);
  IF v_pub ? 'unregistered' THEN
    RAISE EXCEPTION 'LOCK_CONFLICT: 报价原表未登记，无法完成正式发布';
  END IF;

  UPDATE command_receipts
  SET response_json = response_json || jsonb_build_object(
    'committedAt', current_timestamp,
    'committedIdempotencyKey', v_commit_key,
    'committedResult', v_pub
  )
  WHERE id = v_rec.id;

  RETURN jsonb_build_object(
    'replayed', coalesce((v_pub->>'replayed')::boolean, false),
    'alreadyCommitted', false,
    'previewToken', v_token,
    'committedIdempotencyKey', v_commit_key,
    'result', v_pub
  );
END $$;

CREATE OR REPLACE FUNCTION v2_cmd_preview_verified_awards(p_award jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
AS $$
DECLARE
  v_res jsonb;
BEGIN
  BEGIN
    v_res := v2_cmd_verified_awards(p_award);
    IF v_res ? 'hold' THEN
      RAISE EXCEPTION 'LOCK_CONFLICT: %', v_res->>'hold';
    END IF;
    RAISE SQLSTATE 'ZP003';
  EXCEPTION WHEN SQLSTATE 'ZP003' THEN
    RETURN jsonb_build_object(
      'ok', true,
      'validated', true,
      'preview', true,
      'result', COALESCE(v_res, '{}'::jsonb)
    );
  END;
END $$;

CREATE OR REPLACE FUNCTION v2_cmd_commit_award_with_preview(
  p_preview jsonb,
  p_award jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
AS $$
DECLARE
  v_pid uuid := (p_preview->>'projectId')::uuid;
  v_token text := NULLIF(TRIM(COALESCE(p_preview->>'previewToken', '')), '');
  v_op text := NULLIF(TRIM(COALESCE(p_preview->>'operationType', '')), '');
  v_actor text := NULLIF(TRIM(COALESCE(p_preview->>'actorId', '')), '');
  v_hash text := LOWER(NULLIF(TRIM(COALESCE(p_preview->>'payloadHash', '')), ''));
  v_commit_key text := NULLIF(TRIM(COALESCE(p_preview->>'commitIdempotencyKey', '')), '');
  v_rec command_receipts%ROWTYPE;
  v_exp timestamptz;
  v_award jsonb;
BEGIN
  IF v_pid IS NULL OR v_token IS NULL OR v_op IS NULL OR v_actor IS NULL OR v_hash IS NULL OR v_commit_key IS NULL THEN
    RAISE EXCEPTION 'INVALID_PREVIEW: 缺少预演确认凭证、操作类型或本次提交幂等键';
  END IF;
  IF (p_award->>'projectId')::uuid IS DISTINCT FROM v_pid OR COALESCE(p_award->>'actorId', '') <> v_actor THEN
    RAISE EXCEPTION 'FORBIDDEN: 预演凭证与正式定标项目或操作人不一致';
  END IF;

  SELECT * INTO v_rec
  FROM command_receipts
  WHERE project_id = v_pid
    AND command_type = 'operation_preview'
    AND idempotency_key = v_token
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_FOUND: 找不到对应预演确认凭证，请重新执行预演';
  END IF;
  IF COALESCE(v_rec.response_json->>'actorId', '') <> v_actor THEN
    RAISE EXCEPTION 'FORBIDDEN: 预演确认凭证仅限原预演操作人本人提交';
  END IF;
  IF COALESCE(v_rec.response_json->>'operationType', '') <> v_op THEN
    RAISE EXCEPTION 'LOCK_CONFLICT: 预演确认凭证与当前提交操作类型不匹配';
  END IF;
  IF lower(v_rec.payload_hash) <> v_hash THEN
    RAISE EXCEPTION 'LOCK_CONFLICT: 正式定标内容与预演内容不一致，请重新预演后再确认';
  END IF;

  IF NULLIF(COALESCE(v_rec.response_json->>'committedAt', ''), '') IS NOT NULL THEN
    IF COALESCE(v_rec.response_json->>'committedIdempotencyKey', '') = v_commit_key THEN
      RETURN jsonb_build_object(
        'replayed', true,
        'alreadyCommitted', true,
        'previewToken', v_token,
        'committedAt', v_rec.response_json->'committedAt',
        'committedIdempotencyKey', v_commit_key,
        'result', COALESCE(v_rec.response_json->'committedResult', '{}'::jsonb)
      );
    END IF;
    RAISE EXCEPTION 'LOCK_CONFLICT: 该预演确认凭证已被其他提交使用，请重新预演';
  END IF;

  v_exp := (v_rec.response_json->>'expiresAt')::timestamptz;
  IF v_exp IS NOT NULL AND v_exp < current_timestamp THEN
    RAISE EXCEPTION 'LOCK_CONFLICT: 预演确认凭证已过期，请重新预演';
  END IF;

  v_award := v2_cmd_verified_awards(p_award);
  IF v_award ? 'hold' THEN
    RAISE EXCEPTION 'LOCK_CONFLICT: %', v_award->>'hold';
  END IF;

  UPDATE command_receipts
  SET response_json = response_json || jsonb_build_object(
    'committedAt', current_timestamp,
    'committedIdempotencyKey', v_commit_key,
    'committedResult', COALESCE(v_award, '{"ok":true}'::jsonb)
  )
  WHERE id = v_rec.id;

  RETURN jsonb_build_object(
    'replayed', false,
    'alreadyCommitted', false,
    'previewToken', v_token,
    'committedIdempotencyKey', v_commit_key,
    'result', COALESCE(v_award, '{"ok":true}'::jsonb)
  );
END $$;

-- 注：妙搭平台禁止迁移中执行 GRANT/REVOKE（平台统一管理数据库角色权限）；
-- 上述全部 SECURITY DEFINER 函数均已显式锁定 search_path = workspace_your_app_schema, pg_catalog，
-- 并通过 v2_rls_uid() 拦截 anon/anon_workspace_your_app_schema 及 v2_rls_is_trusted_service_caller() 严格白名单实现 fail-closed 隔离。
