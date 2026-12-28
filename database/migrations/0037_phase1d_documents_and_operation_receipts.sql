-- Phase 1D: 受控原件摘要不可篡改、禁止含价降级、v2_qry_project_documents 透出摘要、高风险写操作服务端预演回执与断线恢复

-- ============================================================
-- 1. documents 防篡改触发器：禁止含价降级（true -> false）、禁止篡改已登记 content_sha256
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
  IF OLD.content_sha256 IS NOT NULL AND (
    NEW.content_sha256 IS NULL OR lower(NEW.content_sha256) <> lower(OLD.content_sha256)
  ) THEN
    RAISE EXCEPTION 'LOCK_CONFLICT: 已登记原件内容摘要不可篡改或清空';
  END IF;
  IF NEW.content_sha256 IS NOT NULL THEN
    NEW.content_sha256 := lower(trim(NEW.content_sha256));
    IF NEW.content_sha256 !~ '^[a-f0-9]{64}$' THEN
      RAISE EXCEPTION 'INVALID_DOCUMENT: 文件内容摘要必须是 64 位十六进制 SHA-256';
    END IF;
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS trg_guard_document_immutability ON documents;
CREATE TRIGGER trg_guard_document_immutability
  BEFORE UPDATE ON documents
  FOR EACH ROW EXECUTE FUNCTION v2_guard_document_immutability();

-- ============================================================
-- 2. 升级 v2_cmd_register_document：严格校验 SHA-256、禁降级含价、回填缺失摘要并返回 contentSha256
-- ============================================================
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
  IF v_content_sha IS NOT NULL AND v_content_sha !~ '^[a-f0-9]{64}$' THEN
    RAISE EXCEPTION 'INVALID_DOCUMENT: 文件内容摘要必须是 64 位十六进制 SHA-256';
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

  -- Force contains_price = true whenever linked for quote purpose or proposal version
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
    IF (v_contains_price AND NOT v_doc.contains_price) OR (v_doc.content_sha256 IS NULL AND v_content_sha IS NOT NULL) THEN
      UPDATE documents
      SET contains_price = (v_doc.contains_price OR v_contains_price),
          content_sha256 = COALESCE(v_doc.content_sha256, v_content_sha)
      WHERE id = v_doc.id
      RETURNING * INTO v_doc;
    END IF;
  END IF;

  -- Insert link (or heal missing link on retry)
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
-- 3. 升级 v2_qry_project_documents：返回 contentSha256 以便前后端与 MCP 校验原件指纹
-- ============================================================
CREATE OR REPLACE FUNCTION v2_qry_project_documents(p_project_id uuid, p_user_id text)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
AS $$
DECLARE
  v_access jsonb;
  v_can_view_price boolean;
  v_docs jsonb;
  v_links jsonb;
BEGIN
  v_access := v2_resolve_project_access(p_project_id, p_user_id);
  IF v_access IS NULL THEN
    RETURN jsonb_build_object('notFound', true);
  END IF;
  v_can_view_price := COALESCE((v_access->>'canViewPrice')::boolean, false);

  SELECT COALESCE(
    jsonb_agg(
      jsonb_build_object(
        'id', d.id,
        'projectId', d.project_id,
        'docScope', d.doc_scope,
        'validUntil', d.valid_until,
        'supplierId', d.supplier_id,
        'fileName', d.file_name,
        'fileExt', d.file_ext,
        'fileSize', d.file_size,
        'storageType', d.storage_type,
        'bucketId', d.bucket_id,
        'storagePath', d.storage_path,
        'fileUrl', d.file_url,
        'containsPrice', d.contains_price,
        'contentSha256', d.content_sha256,
        'uploadedBy', d.uploaded_by,
        'uploadedByName', d.uploaded_by_name,
        'notes', d.notes,
        'createdAt', d._created_at
      ) ORDER BY d._created_at DESC
    ),
    '[]'::jsonb
  ) INTO v_docs
  FROM documents d
  WHERE d.project_id = p_project_id
    AND (v_can_view_price OR NOT d.contains_price);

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
  ) INTO v_links
  FROM document_links dl
  JOIN documents d ON d.id = dl.document_id
  WHERE dl.project_id = p_project_id
    AND (v_can_view_price OR NOT d.contains_price);

  RETURN jsonb_build_object(
    'access', v_access,
    'documents', v_docs,
    'links', v_links
  );
END;
$$;

-- ============================================================
-- 4. 高风险写操作服务端预演回执与真人工确认强绑定命令（原子单语句，无需 db.transaction）
-- ============================================================
CREATE OR REPLACE FUNCTION v2_cmd_create_operation_preview(p jsonb)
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
  v_ttl int := GREATEST(60, LEAST(COALESCE((p->>'ttlSeconds')::int, 1800), 86400));
  v_summary jsonb := COALESCE(p->'summary', '{}'::jsonb);
  v_now timestamptz := current_timestamp;
  v_exp timestamptz := current_timestamp + make_interval(secs => v_ttl);
  v_resp jsonb;
BEGIN
  IF v_pid IS NULL OR v_token IS NULL OR v_op IS NULL OR v_actor IS NULL OR v_hash IS NULL OR v_hash !~ '^[a-f0-9]{64}$' THEN
    RAISE EXCEPTION 'INVALID_PREVIEW: 预演回执参数不完整或摘要无效';
  END IF;
  PERFORM 1 FROM projects WHERE id = v_pid AND status = 'active' FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'LOCK_CONFLICT: 项目不存在或不可编辑';
  END IF;
  v_resp := jsonb_build_object(
    'previewToken', v_token,
    'operationType', v_op,
    'actorId', v_actor,
    'payloadHash', v_hash,
    'createdAt', v_now,
    'expiresAt', v_exp,
    'summary', v_summary,
    'committedAt', NULL,
    'committedIdempotencyKey', NULL,
    'committedResult', NULL
  );
  INSERT INTO command_receipts (project_id, command_type, idempotency_key, payload_hash, response_json)
  VALUES (v_pid, 'operation_preview', v_token, v_hash, v_resp);
  RETURN v_resp;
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

CREATE OR REPLACE FUNCTION v2_cmd_mark_operation_preview_committed(p jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
AS $$
DECLARE
  v_pid uuid := (p->>'projectId')::uuid;
  v_token text := NULLIF(TRIM(COALESCE(p->>'previewToken', '')), '');
  v_commit_key text := NULLIF(TRIM(COALESCE(p->>'commitIdempotencyKey', '')), '');
  v_result jsonb := COALESCE(p->'committedResult', '{}'::jsonb);
  v_updated jsonb;
BEGIN
  UPDATE command_receipts
  SET response_json = response_json || jsonb_build_object(
    'committedAt', current_timestamp,
    'committedIdempotencyKey', v_commit_key,
    'committedResult', v_result
  )
  WHERE project_id = v_pid
    AND command_type = 'operation_preview'
    AND idempotency_key = v_token
  RETURNING response_json INTO v_updated;
  RETURN COALESCE(v_updated, '{}'::jsonb);
END $$;
