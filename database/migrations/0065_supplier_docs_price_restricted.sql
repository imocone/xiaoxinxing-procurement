-- 0065: All supplier-bound documents (quotes, technical agreements, drawings,
--       single-supplier letters, and enterprise supplier qualifications) are
--       uniformly restricted to price-viewing members (contains_price = true).
--       Only our own project-level general documents (doc_scope = 'project'
--       AND supplier_id IS NULL, not linked to quotes/versions) remain visible
--       to no-price viewers.
-- Forward-only, zero DO $$ blocks, zero GRANT/REVOKE, every SECURITY DEFINER
-- sets search_path = workspace_your_app_schema, pg_catalog, pg_temp.

-- ============================================================================
-- 1) Backfill existing supplier-bound documents to contains_price = true
-- ============================================================================
UPDATE documents
SET contains_price = true
WHERE (supplier_id IS NOT NULL OR doc_scope = 'supplier_qualification')
  AND contains_price IS DISTINCT FROM true;

-- ============================================================================
-- 2) Enforce invariant at table level (BEFORE INSERT OR UPDATE trigger)
-- ============================================================================
CREATE OR REPLACE FUNCTION v2_guard_document_immutability()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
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
  END IF;

  IF NEW.supplier_id IS NOT NULL OR NEW.doc_scope = 'supplier_qualification' THEN
    NEW.contains_price := true;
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
  BEFORE INSERT OR UPDATE ON documents
  FOR EACH ROW EXECUTE FUNCTION v2_guard_document_immutability();

-- ============================================================================
-- 3) Upgrade v2_cmd_register_document to always force contains_price = true
--    when supplier_id IS NOT NULL or doc_scope = 'supplier_qualification'
-- ============================================================================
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

  v_contains_price :=
    COALESCE(v_explicit_contains_price, false)
    OR v_has_quote_purpose
    OR (v_ver_id IS NOT NULL)
    OR (v_supplier_id IS NOT NULL)
    OR (v_doc_scope = 'supplier_qualification');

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

-- ============================================================================
-- 4) RLS helpers & documents policies:
--    - supplier_qualification readable by admin / any price-viewing member
--    - supplier_qualification writable only by admin / supplier maintainer
--    - project docs with supplier_id IS NOT NULL visible/writable only with price permission
-- ============================================================================
CREATE OR REPLACE FUNCTION v2_rls_can_view_any_price()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = workspace_your_app_schema, pg_catalog, pg_temp
AS $$
  SELECT v2_rls_is_admin() OR (
    v2_rls_uid() IS NOT NULL AND EXISTS (
      SELECT 1 FROM project_members m
      WHERE m.user_id = v2_rls_uid()
        AND m.can_view_price = true
        AND m.role IN ('owner', 'editor', 'viewer')
    )
  )
$$;

CREATE OR REPLACE FUNCTION v2_rls_doc_contains_price(p_doc_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = workspace_your_app_schema, pg_catalog, pg_temp
AS $$
  SELECT COALESCE((
    SELECT (d.contains_price OR d.supplier_id IS NOT NULL OR d.doc_scope = 'supplier_qualification')
    FROM documents d
    WHERE d.id = p_doc_id
      AND (
        v2_rls_is_trusted_service_caller()
        OR (d.project_id IS NOT NULL AND v2_rls_is_member(d.project_id))
        OR (d.project_id IS NULL AND v2_rls_can_view_any_price())
      )
  ), true)
$$;

DROP POLICY IF EXISTS rls_auth_select ON documents;
DROP POLICY IF EXISTS rls_auth_insert ON documents;
DROP POLICY IF EXISTS rls_auth_update ON documents;
DROP POLICY IF EXISTS rls_auth_delete ON documents;

CREATE POLICY rls_auth_select ON documents FOR SELECT TO authenticated_workspace_your_app_schema
  USING (
    (
      project_id IS NOT NULL
      AND v2_rls_is_member(project_id)
      AND (v2_rls_can_view_price(project_id) OR (NOT contains_price AND supplier_id IS NULL))
    )
    OR (
      project_id IS NULL
      AND doc_scope = 'supplier_qualification'
      AND v2_rls_can_view_any_price()
    )
  );

CREATE POLICY rls_auth_insert ON documents FOR INSERT TO authenticated_workspace_your_app_schema
  WITH CHECK (
    (
      project_id IS NOT NULL
      AND v2_rls_is_writer(project_id)
      AND (v2_rls_can_write_price(project_id) OR (NOT contains_price AND supplier_id IS NULL))
    )
    OR (
      project_id IS NULL
      AND doc_scope = 'supplier_qualification'
      AND v2_rls_is_supplier_maintainer()
    )
  );

CREATE POLICY rls_auth_update ON documents FOR UPDATE TO authenticated_workspace_your_app_schema
  USING (
    (
      project_id IS NOT NULL
      AND v2_rls_is_writer(project_id)
      AND (v2_rls_can_write_price(project_id) OR (NOT contains_price AND supplier_id IS NULL))
    )
    OR (
      project_id IS NULL
      AND doc_scope = 'supplier_qualification'
      AND v2_rls_is_supplier_maintainer()
    )
  )
  WITH CHECK (
    (
      project_id IS NOT NULL
      AND v2_rls_is_writer(project_id)
      AND (v2_rls_can_write_price(project_id) OR (NOT contains_price AND supplier_id IS NULL))
    )
    OR (
      project_id IS NULL
      AND doc_scope = 'supplier_qualification'
      AND v2_rls_is_supplier_maintainer()
    )
  );

CREATE POLICY rls_auth_delete ON documents FOR DELETE TO authenticated_workspace_your_app_schema
  USING (
    (
      project_id IS NOT NULL
      AND v2_rls_is_writer(project_id)
      AND (v2_rls_can_write_price(project_id) OR (NOT contains_price AND supplier_id IS NULL))
    )
    OR (
      project_id IS NULL
      AND doc_scope = 'supplier_qualification'
      AND v2_rls_is_supplier_maintainer()
    )
  );

-- ============================================================================
-- 5) Defense-in-depth updates on read/storage/redaction SQL functions
-- ============================================================================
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
    AND (v_can_view_price OR (NOT d.contains_price AND d.supplier_id IS NULL));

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
    AND (v_can_view_price OR (NOT d.contains_price AND d.supplier_id IS NULL));

  RETURN jsonb_build_object(
    'access', v_access,
    'documents', v_docs,
    'links', v_links
  );
END;
$$;

CREATE OR REPLACE FUNCTION v2_check_storage_path_claimable(
  p_storage_path text,
  p_doc_scope text,
  p_project_id uuid,
  p_supplier_id uuid,
  p_contains_price boolean,
  p_user_id text
) RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = workspace_your_app_schema, pg_catalog, pg_temp
AS $$
DECLARE
  v_clean text := btrim(COALESCE(p_storage_path, ''));
  v_access jsonb;
  v_can_view_price boolean := false;
BEGIN
  IF v_clean = '' THEN
    RETURN false;
  END IF;

  IF EXISTS (
    SELECT 1
    FROM documents d
    WHERE d.storage_path = v_clean
      AND (
        d.doc_scope IS DISTINCT FROM p_doc_scope
        OR (p_doc_scope = 'project' AND d.project_id IS DISTINCT FROM p_project_id)
        OR (p_doc_scope = 'supplier_qualification' AND d.supplier_id IS DISTINCT FROM p_supplier_id)
      )
  ) THEN
    RETURN false;
  END IF;

  IF EXISTS (
    SELECT 1
    FROM documents d
    WHERE d.storage_path = v_clean
      AND (d.contains_price = true OR d.supplier_id IS NOT NULL OR d.doc_scope = 'supplier_qualification')
  ) THEN
    IF NOT COALESCE(p_contains_price, false) THEN
      RETURN false;
    END IF;
    IF p_doc_scope = 'project' THEN
      v_access := v2_resolve_project_access(p_project_id, p_user_id);
      v_can_view_price := COALESCE((v_access->>'canViewPrice')::boolean, false);
      IF NOT v_can_view_price THEN
        RETURN false;
      END IF;
    END IF;
  END IF;

  RETURN true;
END;
$$;

CREATE OR REPLACE FUNCTION v2_internal_strip_review_context_prices(
  p_project_id uuid,
  p_ctx jsonb,
  p_strip_history boolean DEFAULT false
) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = workspace_your_app_schema, pg_catalog, pg_temp
AS $$
  SELECT CASE
    WHEN p_ctx IS NULL THEN NULL
    ELSE (
      CASE
        WHEN p_strip_history THEN p_ctx - 'history'
        WHEN jsonb_typeof(p_ctx->'history') = 'array' THEN
          p_ctx || jsonb_build_object(
            'history', COALESCE((
              SELECT jsonb_agg(
                CASE
                  WHEN jsonb_typeof(h.val) = 'object' AND jsonb_typeof(h.val->'pins') = 'array' THEN
                    h.val || jsonb_build_object(
                      'pins', COALESCE((
                        SELECT jsonb_agg(hp.pin ORDER BY hp.pord)
                        FROM jsonb_array_elements(h.val->'pins') WITH ORDINALITY hp(pin, pord)
                        JOIN documents hpd
                          ON hpd.project_id = p_project_id
                         AND hpd.id = NULLIF(hp.pin->>'documentId', '')::uuid
                         AND hpd.contains_price = false
                         AND hpd.supplier_id IS NULL
                      ), '[]'::jsonb)
                    )
                  ELSE h.val
                END
                ORDER BY h.hord
              )
              FROM jsonb_array_elements(p_ctx->'history') WITH ORDINALITY h(val, hord)
            ), '[]'::jsonb)
          )
        ELSE p_ctx
      END
    ) || jsonb_build_object(
      'pins', COALESCE((
        SELECT jsonb_agg(p.pin ORDER BY p.pord)
        FROM jsonb_array_elements(COALESCE(p_ctx->'pins', '[]'::jsonb)) WITH ORDINALITY p(pin, pord)
        JOIN documents pd
          ON pd.project_id = p_project_id
         AND pd.id = NULLIF(p.pin->>'documentId', '')::uuid
         AND pd.contains_price = false
         AND pd.supplier_id IS NULL
      ), '[]'::jsonb)
    )
  END;
$$;

CREATE OR REPLACE FUNCTION v2_internal_strip_sheet_prices(p_project_id uuid, p_sheet jsonb, p_strip_history boolean DEFAULT false)
RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = workspace_your_app_schema, pg_catalog, pg_temp
AS $$
  SELECT jsonb_build_object(
    'fields', COALESCE((
      SELECT jsonb_agg(
        (
          CASE
            WHEN p_strip_history THEN f.value - 'history'
            WHEN jsonb_typeof(f.value->'history') = 'array' THEN
              f.value || jsonb_build_object(
                'history', COALESCE((
                  SELECT jsonb_agg(
                    (
                      h.entry
                      || jsonb_build_object(
                        'pins', COALESCE((
                          SELECT jsonb_agg(hp.pin ORDER BY hp.pord)
                          FROM jsonb_array_elements(COALESCE(h.entry->'pins', '[]'::jsonb)) WITH ORDINALITY hp(pin, pord)
                          JOIN documents hpd
                            ON hpd.project_id = p_project_id
                           AND hpd.id = NULLIF(hp.pin->>'documentId', '')::uuid
                           AND hpd.contains_price = false
                           AND hpd.supplier_id IS NULL
                        ), '[]'::jsonb)
                      )
                      || CASE
                        WHEN NULLIF(h.entry->>'sourceDocumentId', '') IS NOT NULL
                          AND EXISTS (
                            SELECT 1 FROM documents hd
                            WHERE hd.project_id = p_project_id
                              AND hd.id = (h.entry->>'sourceDocumentId')::uuid
                              AND (hd.contains_price = true OR hd.supplier_id IS NOT NULL)
                          )
                        THEN jsonb_build_object('sourceDocumentId', NULL, 'sourcePageRef', NULL)
                        ELSE '{}'::jsonb
                      END
                    )
                    ORDER BY h.hord
                  )
                  FROM jsonb_array_elements(f.value->'history') WITH ORDINALITY h(entry, hord)
                ), '[]'::jsonb)
              )
            ELSE f.value
          END
        )
        || jsonb_build_object(
          'pins', COALESCE((
            SELECT jsonb_agg(p.pin ORDER BY p.pord)
            FROM jsonb_array_elements(COALESCE(f.value->'pins', '[]'::jsonb)) WITH ORDINALITY p(pin, pord)
            JOIN documents pd
              ON pd.project_id = p_project_id
             AND pd.id = NULLIF(p.pin->>'documentId', '')::uuid
             AND pd.contains_price = false
             AND pd.supplier_id IS NULL
          ), '[]'::jsonb)
        )
        || CASE
          WHEN NULLIF(f.value->>'sourceDocumentId', '') IS NOT NULL
            AND EXISTS (
              SELECT 1 FROM documents d
              WHERE d.project_id = p_project_id
                AND d.id = (f.value->>'sourceDocumentId')::uuid
                AND (d.contains_price = true OR d.supplier_id IS NOT NULL)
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
