-- Audit Remediation Round 2 (0039):
-- Closes Astra R2 audit findings:
--   P0-A  (read-only idempotent replay before/after FOR UPDATE under authenticated UPDATE RLS + complete preview immutability transition guard)
--   P0-B  (historical document sha256 backfill rejects mismatched bucket_id / file_size and updates verified storage attributes atomically)
--   P0-C  (controlled SECURITY DEFINER v2_internal_copy_item_revision_doc_links so non-price editors preserve existing priced attachments on lossless item revision)
--   P0-D  (v2_qry_evaluation_bundle exposes frozen scope_items.snapshot_item_code for legacy groupCodes -> stable UUID hydration)
--   P1-D  (strict regex anon blocking + exact trusted service allowlist without loose LIKE wildcard + pg_temp placed last in search_path on all SECURITY DEFINER helpers)
--   P1-G  (v2_cmd_upsert_review_preview requires verified non-null documents.content_sha256 matching source_sha256)
-- Compliant with Miaoda rules: forward-only migration, zero DO $$ blocks, zero GRANT/REVOKE statements.

-- ============================================================
-- 1. P1-D: 严格 anon 正则拦截 + 精确受信服务角色白名单 + pg_temp 置尾 search_path
-- ============================================================
CREATE OR REPLACE FUNCTION v2_rls_uid()
RETURNS text
LANGUAGE sql
STABLE
SECURITY INVOKER
AS $$
  SELECT CASE
    WHEN COALESCE(NULLIF(BTRIM(current_setting('role', true)), ''), '') ~ '^anon($|_)'
      OR session_user ~ '^anon($|_)'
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
SET search_path = workspace_your_app_schema, pg_catalog, pg_temp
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
      ) OR (
        session_user ~ '^miaoda_cli_[0-9a-f]{16}$'
        AND pg_has_role(session_user, 'service_role_workspace_your_app_schema', 'MEMBER')
      )
    END
$$;

-- 统一收紧所有 SECURITY DEFINER 辅助函数 search_path：显式将 pg_temp 置尾，防止临时对象劫持
ALTER FUNCTION v2_rls_doc_contains_price(uuid) SET search_path = workspace_your_app_schema, pg_catalog, pg_temp;
ALTER FUNCTION v2_internal_awarded_item_qty(uuid, uuid) SET search_path = workspace_your_app_schema, pg_catalog, pg_temp;
ALTER FUNCTION v2_internal_item_revision_doc_links(uuid, uuid) SET search_path = workspace_your_app_schema, pg_catalog, pg_temp;
ALTER FUNCTION v2_internal_version_doc_purposes(uuid, uuid) SET search_path = workspace_your_app_schema, pg_catalog, pg_temp;
ALTER FUNCTION v2_internal_project_proposal_meta(uuid) SET search_path = workspace_your_app_schema, pg_catalog, pg_temp;
ALTER FUNCTION v2_internal_project_version_completeness(uuid) SET search_path = workspace_your_app_schema, pg_catalog, pg_temp;
ALTER FUNCTION v2_internal_correspondence_has_docs(uuid, uuid) SET search_path = workspace_your_app_schema, pg_catalog, pg_temp;
ALTER FUNCTION v2_rls_is_member(uuid) SET search_path = workspace_your_app_schema, pg_catalog, pg_temp;
ALTER FUNCTION v2_rls_is_writer(uuid) SET search_path = workspace_your_app_schema, pg_catalog, pg_temp;
ALTER FUNCTION v2_rls_is_owner(uuid) SET search_path = workspace_your_app_schema, pg_catalog, pg_temp;
ALTER FUNCTION v2_rls_can_view_price(uuid) SET search_path = workspace_your_app_schema, pg_catalog, pg_temp;
ALTER FUNCTION v2_rls_can_write_price(uuid) SET search_path = workspace_your_app_schema, pg_catalog, pg_temp;
ALTER FUNCTION v2_rls_is_supplier_maintainer() SET search_path = workspace_your_app_schema, pg_catalog, pg_temp;
ALTER FUNCTION v2_rls_is_any_project_member() SET search_path = workspace_your_app_schema, pg_catalog, pg_temp;
ALTER FUNCTION v2_rls_can_create_project() SET search_path = workspace_your_app_schema, pg_catalog, pg_temp;
ALTER FUNCTION v2_cmd_create_project(jsonb) SET search_path = workspace_your_app_schema, pg_catalog, pg_temp;

-- ============================================================
-- 2. P0-C: 受控附件继承复制（无看价编辑员未传 documentLinks 修订需求时无损保留原有含价附件）
-- ============================================================
CREATE OR REPLACE FUNCTION v2_internal_copy_item_revision_doc_links(
  p_project_id uuid,
  p_from_revision_id uuid,
  p_to_revision_id uuid
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = workspace_your_app_schema, pg_catalog, pg_temp
AS $$
DECLARE
  v_from_item_id uuid;
  v_to_item_id uuid;
  v_copied integer := 0;
BEGIN
  IF NOT (v2_rls_is_trusted_service_caller() OR v2_rls_is_writer(p_project_id)) THEN
    RAISE EXCEPTION 'FORBIDDEN: 仅项目编辑或负责人可继承设备修订附件';
  END IF;
  IF p_from_revision_id IS NULL OR p_to_revision_id IS NULL OR p_from_revision_id = p_to_revision_id THEN
    RETURN 0;
  END IF;

  SELECT project_item_id INTO v_from_item_id
  FROM item_requirement_revisions
  WHERE id = p_from_revision_id AND project_id = p_project_id;

  SELECT project_item_id INTO v_to_item_id
  FROM item_requirement_revisions
  WHERE id = p_to_revision_id AND project_id = p_project_id;

  IF v_from_item_id IS NULL OR v_to_item_id IS NULL OR v_from_item_id <> v_to_item_id THEN
    RAISE EXCEPTION 'INVALID_ITEM: 附件继承源修订与目标修订不属于同一设备';
  END IF;

  INSERT INTO document_links (
    project_id,
    document_id,
    link_purposes_json,
    item_requirement_revision_id
  )
  SELECT
    dl.project_id,
    dl.document_id,
    dl.link_purposes_json,
    p_to_revision_id
  FROM document_links dl
  WHERE dl.project_id = p_project_id
    AND dl.item_requirement_revision_id = p_from_revision_id;

  GET DIAGNOSTICS v_copied = ROW_COUNT;
  RETURN v_copied;
END;
$$;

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
  IF v_item_id IS NULL THEN
    -- 新建设备幂等护栏：对 (project_id, idempotency_key) 事务咨询锁串行化，防并发重复建项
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
    INSERT INTO project_items (
      id, project_id, parent_id, item_code, item_kind, category_path,
      tags_json, sort_order, status, lock_version
    ) VALUES (
      v_item_id,
      v_project_id,
      NULLIF(p_payload->>'parentId', '')::uuid,
      p_payload->>'itemCode',
      COALESCE(NULLIF(p_payload->>'itemKind', ''), 'demand'),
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

    v_prev_rev_id := v_cur_item.current_revision_id;
    IF v_prev_rev_id IS NOT NULL THEN
      SELECT * INTO v_cur_rev
      FROM item_requirement_revisions
      WHERE id = v_prev_rev_id AND project_id = v_project_id;
      v_has_cur_rev := FOUND;
    END IF;

    UPDATE project_items
    SET
      parent_id = CASE WHEN p_payload ? 'parentId' THEN NULLIF(p_payload->>'parentId', '')::uuid ELSE parent_id END,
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
    -- 受控复制同一设备上一修订的既有附件，确保无看价编辑员无损修订不丢既有含价附件，也不得借此挂载新含价附件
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
-- 3. P0-B: v2_cmd_register_document 补录摘要严格核验 bucket_id / file_size 一致性
-- ============================================================
CREATE OR REPLACE FUNCTION v2_cmd_register_document(p_payload jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
AS $$
DECLARE
  v_doc_scope text := COALESCE(NULLIF(TRIM(COALESCE(p_payload->>'docScope', '')), ''), 'project');
  v_project_id uuid := NULLIF(TRIM(COALESCE(p_payload->>'projectId', '')), '')::uuid;
  v_supplier_id uuid := NULLIF(TRIM(COALESCE(p_payload->>'supplierId', '')), '')::uuid;
  v_valid_until date := NULLIF(TRIM(COALESCE(p_payload->>'validUntil', '')), '')::date;
  v_file_name text := NULLIF(TRIM(COALESCE(p_payload->>'fileName', '')), '');
  v_file_ext text := NULLIF(TRIM(COALESCE(p_payload->>'fileExt', '')), '');
  v_file_size integer := NULLIF(TRIM(COALESCE(p_payload->>'fileSize', '')), '')::integer;
  v_storage_type text := COALESCE(NULLIF(TRIM(COALESCE(p_payload->>'storageType', '')), ''), 'dataloom');
  v_bucket_id text := NULLIF(TRIM(COALESCE(p_payload->>'bucketId', '')), '');
  v_storage_path text := NULLIF(TRIM(COALESCE(p_payload->>'storagePath', '')), '');
  v_file_url text := NULLIF(TRIM(COALESCE(p_payload->>'fileUrl', '')), '');
  v_content_sha text := LOWER(NULLIF(TRIM(COALESCE(p_payload->>'contentSha256', '')), ''));
  v_sha_verified boolean := COALESCE((p_payload->>'_shaVerifiedByServer')::boolean, false);
  v_upload_req_id text := NULLIF(TRIM(COALESCE(p_payload->>'uploadRequestId', '')), '');
  v_uploaded_by text := COALESCE(NULLIF(TRIM(COALESCE(p_payload->>'uploadedBy', '')), ''), '');
  v_uploaded_by_name text := COALESCE(NULLIF(TRIM(COALESCE(p_payload->>'uploadedByName', '')), ''), '');
  v_notes text := NULLIF(TRIM(COALESCE(p_payload->>'notes', '')), '');
  v_explicit_contains_price boolean := CASE
    WHEN p_payload ? 'containsPrice' AND p_payload->'containsPrice' IS NOT NULL
      AND jsonb_typeof(p_payload->'containsPrice') = 'boolean'
    THEN (p_payload->>'containsPrice')::boolean
    ELSE NULL
  END;
  v_link jsonb := CASE
    WHEN p_payload ? 'link' AND jsonb_typeof(p_payload->'link') = 'object' THEN p_payload->'link'
    ELSE NULL
  END;
  v_purposes jsonb := '["other"]'::jsonb;
  v_has_quote_purpose boolean := false;
  v_rev_id uuid := NULL;
  v_corr_id uuid := NULL;
  v_ver_id uuid := NULL;
  v_clar_id uuid := NULL;
  v_pkg_id uuid := NULL;
  v_project_only boolean := false;
  v_contains_price boolean := false;
  v_doc documents%ROWTYPE;
  v_found boolean := false;
  v_links_json jsonb := '[]'::jsonb;
BEGIN
  IF v_file_name IS NULL THEN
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
    IF v_doc.bucket_id IS NOT NULL AND v_bucket_id IS NOT NULL AND v_doc.bucket_id <> v_bucket_id THEN
      RAISE EXCEPTION 'LOCK_CONFLICT: 同一上传请求对应的对象存储桶不一致';
    END IF;
    IF v_doc.file_size IS NOT NULL AND v_file_size IS NOT NULL AND v_doc.file_size <> v_file_size THEN
      RAISE EXCEPTION 'LOCK_CONFLICT: 同一上传请求对应的文件字节数不一致';
    END IF;
    IF (v_contains_price AND NOT v_doc.contains_price) OR (v_doc.content_sha256 IS NULL AND v_content_sha IS NOT NULL) THEN
      UPDATE documents
      SET contains_price = (v_doc.contains_price OR v_contains_price),
          content_sha256 = CASE WHEN v_doc.content_sha256 IS NULL AND v_content_sha IS NOT NULL THEN v_content_sha ELSE v_doc.content_sha256 END,
          bucket_id = CASE WHEN v_doc.content_sha256 IS NULL AND v_content_sha IS NOT NULL THEN v_bucket_id ELSE COALESCE(v_doc.bucket_id, v_bucket_id) END,
          storage_path = CASE WHEN v_doc.content_sha256 IS NULL AND v_content_sha IS NOT NULL THEN v_storage_path ELSE COALESCE(v_doc.storage_path, v_storage_path) END,
          file_size = CASE WHEN v_doc.content_sha256 IS NULL AND v_content_sha IS NOT NULL THEN v_file_size ELSE COALESCE(v_doc.file_size, v_file_size) END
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
-- 4. P1-G: v2_cmd_upsert_review_preview 禁止对无真实摘要原件登记分页副本
-- ============================================================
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
  IF NULLIF(TRIM(COALESCE(doc.content_sha256, '')), '') IS NULL THEN
    RAISE EXCEPTION 'LOCK_CONFLICT: 原件尚未完成受控上传及 SHA-256 核验，禁止绑定分页预览副本';
  END IF;
  IF lower(doc.content_sha256) <> sha THEN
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
-- 5. P0-D: v2_qry_evaluation_bundle 透出冻结发函编号 snapshotItemCode
-- ============================================================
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
                            WHERE newer.predecessor_invitation_id=inv.id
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

-- ============================================================
-- 6. P0-A + P1-06: 回执状态转换完整不可变守卫 + authenticated 角色下无冲突同键幂等重放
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
  IF NEW.project_id IS DISTINCT FROM OLD.project_id
     OR NEW.command_type IS DISTINCT FROM OLD.command_type
     OR NEW.idempotency_key IS DISTINCT FROM OLD.idempotency_key
     OR NEW.payload_hash IS DISTINCT FROM OLD.payload_hash
     OR (NEW.response_json->'actorId') IS DISTINCT FROM (OLD.response_json->'actorId')
     OR (NEW.response_json->'operationType') IS DISTINCT FROM (OLD.response_json->'operationType')
     OR (NEW.response_json->'previewToken') IS DISTINCT FROM (OLD.response_json->'previewToken')
     OR (NEW.response_json->'payloadHash') IS DISTINCT FROM (OLD.response_json->'payloadHash')
     OR (NEW.response_json->'createdAt') IS DISTINCT FROM (OLD.response_json->'createdAt')
     OR (NEW.response_json->'expiresAt') IS DISTINCT FROM (OLD.response_json->'expiresAt')
     OR (NEW.response_json->'summary') IS DISTINCT FROM (OLD.response_json->'summary') THEN
    RAISE EXCEPTION 'LOCK_CONFLICT: 预演凭证核心绑定字段、有效期或预演摘要不可篡改';
  END IF;
  IF NULLIF(COALESCE(NEW.response_json->>'committedAt', ''), '') IS NULL
     OR NULLIF(COALESCE(NEW.response_json->>'committedIdempotencyKey', ''), '') IS NULL THEN
    RAISE EXCEPTION 'LOCK_CONFLICT: 预演凭证仅允许执行从待消费到已消费的一次性状态迁移';
  END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION v2_cmd_verify_operation_preview(p jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
AS $$
DECLARE
  v_pid uuid := (p->>'projectId')::uuid;
  v_token text := NULLIF(TRIM(COALESCE(p->>'previewToken', '')), '');
  v_op text := NULLIF(TRIM(COALESCE(p->>'operationType', '')), '');
  v_actor text := NULLIF(TRIM(COALESCE(p->>'actorId', '')), '');
  v_hash text := LOWER(NULLIF(TRIM(COALESCE(p->>'payloadHash', '')), ''));
  v_commit_key text := NULLIF(TRIM(COALESCE(p->>'commitIdempotencyKey', '')), '');
  v_rec command_receipts%ROWTYPE;
  v_exp timestamptz;
BEGIN
  IF v_pid IS NULL OR v_token IS NULL OR v_op IS NULL OR v_actor IS NULL OR v_hash IS NULL OR v_commit_key IS NULL THEN
    RAISE EXCEPTION 'INVALID_PREVIEW: 缺少预演确认凭证、操作类型或本次提交幂等键';
  END IF;
  -- 纯只读查询（避免触发 UPDATE RLS 过滤已消费凭证，确保 authenticated 角色下可无障碍核验已消费重放）
  SELECT * INTO v_rec
  FROM command_receipts
  WHERE project_id = v_pid
    AND command_type = 'operation_preview'
    AND idempotency_key = v_token;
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
        'status', 'already_committed',
        'previewToken', v_token,
        'committedAt', v_rec.response_json->'committedAt',
        'committedIdempotencyKey', v_commit_key,
        'committedResult', v_rec.response_json->'committedResult'
      );
    END IF;
    RAISE EXCEPTION 'LOCK_CONFLICT: 该预演确认凭证已被其他提交使用，请重新预演';
  END IF;
  v_exp := (v_rec.response_json->>'expiresAt')::timestamptz;
  IF v_exp IS NOT NULL AND v_exp < current_timestamp THEN
    RAISE EXCEPTION 'LOCK_CONFLICT: 预演确认凭证已过期，请重新预演';
  END IF;
  RETURN jsonb_build_object(
    'status', 'ready',
    'previewToken', v_token,
    'payloadHash', v_rec.payload_hash,
    'expiresAt', v_rec.response_json->'expiresAt',
    'summary', v_rec.response_json->'summary'
  );
END $$;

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
  v_rec_id uuid;
  v_exp timestamptz;
  v_pub jsonb;
BEGIN
  IF v_pid IS NULL OR v_token IS NULL OR v_op IS NULL OR v_actor IS NULL OR v_hash IS NULL OR v_commit_key IS NULL THEN
    RAISE EXCEPTION 'INVALID_PREVIEW: 缺少预演确认凭证、操作类型或本次提交幂等键';
  END IF;
  IF (p_publish->>'projectId')::uuid IS DISTINCT FROM v_pid OR COALESCE(p_publish->>'actorId', '') <> v_actor THEN
    RAISE EXCEPTION 'FORBIDDEN: 预演凭证与正式发布项目或操作人不一致';
  END IF;

  -- 第一步：通过 SELECT RLS 只读读取凭证（对已消费凭证同样可见，不被 UPDATE RLS 隐藏）
  SELECT * INTO v_rec
  FROM command_receipts
  WHERE project_id = v_pid
    AND command_type = 'operation_preview'
    AND idempotency_key = v_token;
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

  -- 第二步：对未消费凭证加行锁；若并发事务恰在等锁期间完成消费导致 UPDATE RLS 过滤掉该行，立即走只读重查判重放或冲突
  v_rec_id := v_rec.id;
  SELECT * INTO v_rec
  FROM command_receipts
  WHERE id = v_rec_id
  FOR UPDATE;

  IF NOT FOUND THEN
    SELECT * INTO v_rec
    FROM command_receipts
    WHERE project_id = v_pid
      AND command_type = 'operation_preview'
      AND idempotency_key = v_token;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'NOT_FOUND: 找不到对应预演确认凭证，请重新执行预演';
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
    RAISE EXCEPTION 'FORBIDDEN: 当前身份无权消费该预演确认凭证';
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
  v_rec_id uuid;
  v_exp timestamptz;
  v_award jsonb;
BEGIN
  IF v_pid IS NULL OR v_token IS NULL OR v_op IS NULL OR v_actor IS NULL OR v_hash IS NULL OR v_commit_key IS NULL THEN
    RAISE EXCEPTION 'INVALID_PREVIEW: 缺少预演确认凭证、操作类型或本次提交幂等键';
  END IF;
  IF (p_award->>'projectId')::uuid IS DISTINCT FROM v_pid OR COALESCE(p_award->>'actorId', '') <> v_actor THEN
    RAISE EXCEPTION 'FORBIDDEN: 预演凭证与正式定标项目或操作人不一致';
  END IF;

  -- 第一步：通过 SELECT RLS 只读读取凭证（对已消费凭证同样可见，不被 UPDATE RLS 隐藏）
  SELECT * INTO v_rec
  FROM command_receipts
  WHERE project_id = v_pid
    AND command_type = 'operation_preview'
    AND idempotency_key = v_token;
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

  -- 第二步：对未消费凭证加行锁；若并发事务恰在等锁期间完成消费导致 UPDATE RLS 过滤掉该行，立即走只读重查判重放或冲突
  v_rec_id := v_rec.id;
  SELECT * INTO v_rec
  FROM command_receipts
  WHERE id = v_rec_id
  FOR UPDATE;

  IF NOT FOUND THEN
    SELECT * INTO v_rec
    FROM command_receipts
    WHERE project_id = v_pid
      AND command_type = 'operation_preview'
      AND idempotency_key = v_token;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'NOT_FOUND: 找不到对应预演确认凭证，请重新执行预演';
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
    RAISE EXCEPTION 'FORBIDDEN: 当前身份无权消费该预演确认凭证';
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
