-- ============================================================================
-- Migration 0005: Round 1 Performance Read-Models + Write Atomicity + Indexes
-- PostgreSQL 17.5 (Miaoda / Lark aPaaS Fullstack - NO DO $$ blocks!)
--   Part 1: Targeted covering indexes for high-frequency read paths
--   Part 2: Atomic write commands (create_project, register_document,
--           create_proposal, create_internal_clarification,
--           delete_document, delete_or_archive_supplier)
--   Part 3: Screen-oriented STABLE SECURITY INVOKER single-roundtrip read models
--           (reduces 20-34 serial SQL roundtrips down to 1 single SQL call!)
-- ============================================================================

-- ==================== PART 1: Targeted Indexes ====================

CREATE INDEX IF NOT EXISTS idx_quote_line_items_ver
  ON quote_line_items(proposal_version_id);

CREATE INDEX IF NOT EXISTS idx_review_records_proj_reviewed
  ON review_records(project_id, reviewed_at DESC);

CREATE INDEX IF NOT EXISTS idx_document_links_ver
  ON document_links(proposal_version_id)
  WHERE proposal_version_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_document_links_corr
  ON document_links(correspondence_id)
  WHERE correspondence_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_document_links_rev
  ON document_links(item_requirement_revision_id)
  WHERE item_requirement_revision_id IS NOT NULL;


-- ==================== PART 2: Atomic Write Commands ====================

-- 2.1 Atomic Create Project + Owner Member
CREATE OR REPLACE FUNCTION v2_cmd_create_project(p_payload jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
AS $$
DECLARE
  v_code varchar(64) := TRIM(COALESCE(p_payload->>'code', ''));
  v_name varchar(200) := TRIM(COALESCE(p_payload->>'name', ''));
  v_desc text := NULLIF(TRIM(COALESCE(p_payload->>'description', '')), '');
  v_currency varchar(16) := UPPER(COALESCE(NULLIF(TRIM(COALESCE(p_payload->>'defaultCurrency', '')), ''), 'CNY'));
  v_user_id varchar(128) := TRIM(COALESCE(p_payload->>'ownerUserId', ''));
  v_user_name varchar(120) := TRIM(COALESCE(p_payload->>'ownerName', ''));
  v_proj projects%ROWTYPE;
BEGIN
  IF v_code = '' OR v_name = '' THEN
    RAISE EXCEPTION 'INVALID_PROJECT: 项目编号和项目名称不能为空';
  END IF;
  IF v_user_id = '' THEN
    RAISE EXCEPTION 'INVALID_PROJECT: 缺少项目负责人信息';
  END IF;

  INSERT INTO projects (
    code, name, description, default_currency, status, owner_user_id, owner_name
  ) VALUES (
    v_code, v_name, v_desc, v_currency, 'active', v_user_id, COALESCE(NULLIF(v_user_name, ''), v_user_id)
  )
  RETURNING * INTO v_proj;

  INSERT INTO project_members (project_id, user_id, user_name, role, can_view_price)
  VALUES (v_proj.id, v_user_id, COALESCE(NULLIF(v_user_name, ''), v_user_id), 'owner', true);

  RETURN jsonb_build_object(
    'id', v_proj.id,
    'code', v_proj.code,
    'name', v_proj.name,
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


-- 2.2 Atomic Register Document + Document Link (with idempotency & link healing + quote price guard)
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
  v_content_sha varchar(128) := NULLIF(TRIM(COALESCE(p_payload->>'contentSha256', '')), '');
  v_upload_req_id varchar(128) := NULLIF(TRIM(COALESCE(p_payload->>'uploadRequestId', '')), '');
  v_valid_until varchar(32) := NULLIF(TRIM(COALESCE(p_payload->>'validUntil', '')), '');
  v_uploaded_by varchar(128) := TRIM(COALESCE(p_payload->>'uploadedBy', ''));
  v_uploaded_by_name varchar(120) := TRIM(COALESCE(p_payload->>'uploadedByName', ''));
  v_notes text := NULLIF(TRIM(COALESCE(p_payload->>'notes', '')), '');
  v_link jsonb := CASE WHEN p_payload ? 'link' AND jsonb_typeof(p_payload->'link') = 'object' THEN p_payload->'link' ELSE NULL END;
  v_purposes jsonb := '["other"]'::jsonb;
  v_has_quote_purpose boolean := false;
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
  v_contains_price := COALESCE((p_payload->>'containsPrice')::boolean, false) OR v_has_quote_purpose OR (v_ver_id IS NOT NULL);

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
  ELSIF v_contains_price AND NOT v_doc.contains_price THEN
    UPDATE documents SET contains_price = true WHERE id = v_doc.id RETURNING * INTO v_doc;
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
    'uploadedBy', v_doc.uploaded_by,
    'uploadedByName', v_doc.uploaded_by_name,
    'notes', v_doc.notes,
    'createdAt', v_doc._created_at,
    'links', v_links_json
  );
END;
$$;


-- 2.3 Atomic Create Proposal + Supersede Old Proposal (serialized on invitation lock)
CREATE OR REPLACE FUNCTION v2_cmd_create_proposal(p_payload jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
AS $$
DECLARE
  v_project_id uuid := (p_payload->>'projectId')::uuid;
  v_invitation_id uuid := (p_payload->>'invitationId')::uuid;
  v_req_code varchar(64) := TRIM(COALESCE(p_payload->>'proposalCode', ''));
  v_req_title varchar(200) := TRIM(COALESCE(p_payload->>'title', ''));
  v_desc text := NULLIF(TRIM(COALESCE(p_payload->>'description', '')), '');
  v_supersedes_id uuid := CASE WHEN NULLIF(TRIM(COALESCE(p_payload->>'supersedesProposalId', '')), '') IS NOT NULL THEN (p_payload->>'supersedesProposalId')::uuid ELSE NULL END;
  v_code varchar(64);
  v_seq int := 1;
  v_prop supplier_proposals%ROWTYPE;
BEGIN
  PERFORM 1 FROM rfq_invitations
  WHERE id = v_invitation_id AND project_id = v_project_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_FOUND: 邀请记录不存在';
  END IF;

  IF v_supersedes_id IS NOT NULL THEN
    PERFORM 1 FROM supplier_proposals
    WHERE id = v_supersedes_id AND invitation_id = v_invitation_id AND project_id = v_project_id
    FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'NOT_FOUND: 被替代的旧方案不存在于该邀请下';
    END IF;
  END IF;

  IF v_req_code <> '' THEN
    v_code := v_req_code;
  ELSE
    SELECT COUNT(*) + 1 INTO v_seq
    FROM supplier_proposals
    WHERE invitation_id = v_invitation_id;
    LOOP
      v_code := '方案' || v_seq::text;
      EXIT WHEN NOT EXISTS (
        SELECT 1 FROM supplier_proposals
        WHERE invitation_id = v_invitation_id AND proposal_code = v_code
      );
      v_seq := v_seq + 1;
    END LOOP;
  END IF;

  INSERT INTO supplier_proposals (
    project_id, invitation_id, proposal_code, title, description, supersedes_proposal_id, status
  ) VALUES (
    v_project_id, v_invitation_id, v_code,
    CASE WHEN v_req_title <> '' THEN v_req_title ELSE v_code END,
    v_desc, v_supersedes_id, 'active'
  )
  RETURNING * INTO v_prop;

  IF v_supersedes_id IS NOT NULL THEN
    UPDATE supplier_proposals
    SET status = 'superseded', lock_version = lock_version + 1
    WHERE id = v_supersedes_id AND invitation_id = v_invitation_id;
  END IF;

  RETURN jsonb_build_object(
    'id', v_prop.id,
    'projectId', v_prop.project_id,
    'invitationId', v_prop.invitation_id,
    'proposalCode', v_prop.proposal_code,
    'title', v_prop.title,
    'description', v_prop.description,
    'supersedesProposalId', v_prop.supersedes_proposal_id,
    'latestVersionId', v_prop.latest_version_id,
    'hasDraft', false,
    'draftPayload', NULL,
    'status', v_prop.status,
    'lockVersion', v_prop.lock_version,
    'createdAt', v_prop._created_at
  );
END;
$$;


-- 2.4 Atomic Create Internal Clarification (Design Institute / Owner) + Refs + Idempotency
CREATE OR REPLACE FUNCTION v2_cmd_create_internal_clarification(p_payload jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
AS $$
DECLARE
  v_project_id uuid := (p_payload->>'projectId')::uuid;
  v_scope_kind varchar(32) := COALESCE(NULLIF(TRIM(COALESCE(p_payload->>'scopeKind', '')), ''), 'owner_internal');
  v_invitation_id uuid := CASE WHEN NULLIF(TRIM(COALESCE(p_payload->>'invitationId', '')), '') IS NOT NULL THEN (p_payload->>'invitationId')::uuid ELSE NULL END;
  v_issue_type varchar(32) := COALESCE(NULLIF(TRIM(COALESCE(p_payload->>'issueType', '')), ''), 'owner_decision');
  v_question text := TRIM(COALESCE(p_payload->>'question', ''));
  v_outbound text := NULLIF(TRIM(COALESCE(p_payload->>'outboundSummary', '')), '');
  v_owner_id varchar(128) := TRIM(COALESCE(p_payload->>'ownerUserId', ''));
  v_owner_name varchar(120) := TRIM(COALESCE(p_payload->>'ownerName', ''));
  v_due_date varchar(32) := NULLIF(TRIM(COALESCE(p_payload->>'dueDate', '')), '');
  v_source_doc_id uuid := CASE WHEN NULLIF(TRIM(COALESCE(p_payload->>'sourceDocumentId', '')), '') IS NOT NULL THEN (p_payload->>'sourceDocumentId')::uuid ELSE NULL END;
  v_source_page varchar(64) := NULLIF(TRIM(COALESCE(p_payload->>'sourcePageRef', '')), '');
  v_idem_key varchar(160) := NULLIF(TRIM(COALESCE(p_payload->>'idempotencyKey', '')), '');
  v_payload_hash varchar(128) := NULLIF(TRIM(COALESCE(p_payload->>'payloadHash', '')), '');
  v_receipt command_receipts%ROWTYPE;
  v_clar clarifications%ROWTYPE;
  v_item_id uuid;
  v_refs_json jsonb := '[]'::jsonb;
  v_resp jsonb;
BEGIN
  IF v_question = '' THEN
    RAISE EXCEPTION 'INVALID_CLARIFICATION: 澄清问题内容不能为空';
  END IF;

  IF v_idem_key IS NOT NULL THEN
    SELECT * INTO v_receipt
    FROM command_receipts
    WHERE project_id = v_project_id
      AND command_type = 'create_internal_clarification'
      AND idempotency_key = v_idem_key;
    IF FOUND THEN
      IF v_payload_hash IS NOT NULL AND v_receipt.payload_hash <> v_payload_hash THEN
        RAISE EXCEPTION 'IDEMPOTENCY_CONFLICT: 同名幂等请求内容不一致';
      END IF;
      RETURN v_receipt.response_json || jsonb_build_object('replayed', true);
    END IF;
  END IF;

  INSERT INTO clarifications (
    project_id, scope_kind, invitation_id, issue_type, question, outbound_summary,
    status, owner_user_id, owner_name, due_date, source_document_id, source_page_ref
  ) VALUES (
    v_project_id, v_scope_kind, v_invitation_id, v_issue_type, v_question, v_outbound,
    'open', v_owner_id, v_owner_name, v_due_date, v_source_doc_id, v_source_page
  )
  RETURNING * INTO v_clar;

  IF p_payload ? 'targetItemIds' AND jsonb_typeof(p_payload->'targetItemIds') = 'array' THEN
    FOR v_item_id IN
      SELECT DISTINCT elem::uuid
      FROM jsonb_array_elements_text(p_payload->'targetItemIds') AS elem
      WHERE NULLIF(TRIM(elem), '') IS NOT NULL
    LOOP
      INSERT INTO clarification_refs (
        project_id, clarification_id, invitation_id, ref_role, project_item_id
      ) VALUES (
        v_project_id, v_clar.id, v_invitation_id, 'target_item', v_item_id
      );
    END LOOP;
  END IF;

  SELECT COALESCE(
    jsonb_agg(
      jsonb_build_object(
        'id', rf.id,
        'refRole', rf.ref_role,
        'projectItemId', rf.project_item_id,
        'proposalVersionId', rf.proposal_version_id,
        'correspondenceId', rf.correspondence_id
      )
    ),
    '[]'::jsonb
  ) INTO v_refs_json
  FROM clarification_refs rf
  WHERE rf.clarification_id = v_clar.id;

  v_resp := jsonb_build_object(
    'id', v_clar.id,
    'projectId', v_clar.project_id,
    'scopeKind', v_clar.scope_kind,
    'invitationId', v_clar.invitation_id,
    'issueType', v_clar.issue_type,
    'question', v_clar.question,
    'outboundSummary', v_clar.outbound_summary,
    'supplierReplySummary', v_clar.supplier_reply_summary,
    'status', v_clar.status,
    'ownerUserId', v_clar.owner_user_id,
    'ownerName', v_clar.owner_name,
    'dueDate', v_clar.due_date,
    'sourceDocumentId', v_clar.source_document_id,
    'sourcePageRef', v_clar.source_page_ref,
    'resolutionNote', v_clar.resolution_note,
    'resolvedBy', v_clar.resolved_by,
    'resolvedAt', v_clar.resolved_at,
    'lockVersion', v_clar.lock_version,
    'refs', v_refs_json,
    'createdAt', v_clar._created_at,
    'replayed', false
  );

  IF v_idem_key IS NOT NULL THEN
    INSERT INTO command_receipts (project_id, command_type, idempotency_key, payload_hash, response_json)
    VALUES (v_project_id, 'create_internal_clarification', v_idem_key, COALESCE(v_payload_hash, ''), v_resp);
  END IF;

  RETURN v_resp;
END;
$$;


-- 2.5 Atomic Delete Document (lock + reference check + delete in single statement)
CREATE OR REPLACE FUNCTION v2_cmd_delete_document(p_payload jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
AS $$
DECLARE
  v_doc_id uuid := (p_payload->>'documentId')::uuid;
  v_doc documents%ROWTYPE;
BEGIN
  SELECT * INTO v_doc FROM documents WHERE id = v_doc_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_FOUND: 文件记录不存在';
  END IF;

  IF v_doc.doc_scope = 'project' THEN
    IF EXISTS (SELECT 1 FROM document_links WHERE document_id = v_doc_id)
       OR EXISTS (SELECT 1 FROM quote_lines WHERE source_document_id = v_doc_id)
       OR EXISTS (SELECT 1 FROM clarifications WHERE source_document_id = v_doc_id) THEN
      RAISE EXCEPTION 'DOCUMENT_IN_USE: 该原件已被往来记录、报价版本或澄清记录引用，不可直接删除';
    END IF;
  END IF;

  DELETE FROM documents WHERE id = v_doc_id;
  RETURN jsonb_build_object('deleted', true, 'documentId', v_doc_id);
END;
$$;


-- 2.6 Atomic Delete or Archive Supplier (lock + ref check + archive/delete)
CREATE OR REPLACE FUNCTION v2_cmd_delete_or_archive_supplier(p_payload jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
AS $$
DECLARE
  v_supplier_id uuid := (p_payload->>'supplierId')::uuid;
  v_expected_lock int := CASE WHEN p_payload ? 'expectedLockVersion' AND p_payload->>'expectedLockVersion' IS NOT NULL THEN (p_payload->>'expectedLockVersion')::int ELSE NULL END;
  v_sup suppliers%ROWTYPE;
  v_has_refs boolean := false;
BEGIN
  SELECT * INTO v_sup FROM suppliers WHERE id = v_supplier_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_FOUND: 供应商不存在';
  END IF;

  IF v_expected_lock IS NOT NULL AND v_sup.lock_version <> v_expected_lock THEN
    RAISE EXCEPTION 'LOCK_CONFLICT: 供应商信息已被他人修改，请刷新后重试';
  END IF;

  v_has_refs :=
    EXISTS (SELECT 1 FROM project_suppliers WHERE supplier_id = v_supplier_id)
    OR EXISTS (SELECT 1 FROM rfq_invitations WHERE supplier_id = v_supplier_id)
    OR EXISTS (SELECT 1 FROM documents WHERE supplier_id = v_supplier_id);

  IF v_has_refs THEN
    UPDATE suppliers
    SET status = 'inactive', lock_version = lock_version + 1
    WHERE id = v_supplier_id
    RETURNING * INTO v_sup;
    RETURN jsonb_build_object('mode', 'archived', 'lockVersion', v_sup.lock_version);
  END IF;

  DELETE FROM suppliers WHERE id = v_supplier_id;
  RETURN jsonb_build_object('mode', 'deleted');
END;
$$;


-- ==================== PART 3: Single-Roundtrip Read Models (STABLE SECURITY INVOKER) ====================

-- Helper: resolve project existence + actor role/canViewPrice in 1 join
CREATE OR REPLACE FUNCTION v2_resolve_project_access(p_project_id uuid, p_user_id text)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY INVOKER
AS $$
  SELECT jsonb_build_object(
    'projectId', p.id,
    'ownerUserId', p.owner_user_id,
    'role', COALESCE(pm.role, 'owner'),
    'canViewPrice', COALESCE(pm.can_view_price, true)
  )
  FROM projects p
  LEFT JOIN project_members pm
    ON pm.project_id = p.id AND pm.user_id = p_user_id
  WHERE p.id = p_project_id
  LIMIT 1;
$$;


-- 3.1 Projects List with Aggregated Counts (3 SQLs -> 1 SQL)
CREATE OR REPLACE FUNCTION v2_qry_projects_list()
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
        'description', p.description,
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
  LEFT JOIN (
    SELECT project_id, COUNT(*)::int AS cnt FROM project_items GROUP BY project_id
  ) ic ON ic.project_id = p.id
  LEFT JOIN (
    SELECT project_id, COUNT(*)::int AS cnt FROM rfq_invitations GROUP BY project_id
  ) ivc ON ivc.project_id = p.id;
$$;


-- 3.2 Project Items + Current Revisions + DocLinks (5 SQLs -> 1 SQL)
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


-- 3.3 Package Plans + Packages + Package Items (5 SQLs -> 1 SQL)
CREATE OR REPLACE FUNCTION v2_qry_package_plans(p_project_id uuid, p_user_id text)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
AS $$
DECLARE
  v_access jsonb;
  v_plans jsonb;
  v_pkgs jsonb;
  v_pkg_items jsonb;
BEGIN
  v_access := v2_resolve_project_access(p_project_id, p_user_id);
  IF v_access IS NULL THEN
    RETURN jsonb_build_object('notFound', true);
  END IF;

  SELECT COALESCE(
    jsonb_agg(
      jsonb_build_object(
        'id', pl.id,
        'projectId', pl.project_id,
        'name', pl.name,
        'description', pl.description,
        'isDefault', pl.is_default,
        'status', pl.status
      ) ORDER BY pl._created_at ASC
    ),
    '[]'::jsonb
  ) INTO v_plans
  FROM package_plans pl
  WHERE pl.project_id = p_project_id;

  SELECT COALESCE(
    jsonb_agg(
      jsonb_build_object(
        'id', p.id,
        'projectId', p.project_id,
        'planId', p.plan_id,
        'code', p.code,
        'name', p.name,
        'ownerUserId', p.owner_user_id,
        'ownerName', p.owner_name,
        'targetDueDate', p.target_due_date,
        'notes', p.notes,
        'sortOrder', p.sort_order
      ) ORDER BY p.sort_order ASC, p.code ASC
    ),
    '[]'::jsonb
  ) INTO v_pkgs
  FROM packages p
  WHERE p.project_id = p_project_id;

  SELECT COALESCE(
    jsonb_agg(
      jsonb_build_object(
        'packageId', pi.package_id,
        'projectItemId', pi.project_item_id
      ) ORDER BY pi.sort_order ASC
    ),
    '[]'::jsonb
  ) INTO v_pkg_items
  FROM package_items pi
  WHERE pi.project_id = p_project_id;

  RETURN jsonb_build_object(
    'access', v_access,
    'plans', v_plans,
    'packages', v_pkgs,
    'packageItems', v_pkg_items
  );
END;
$$;


-- 3.4 Project Documents + Links (4 SQLs -> 1 SQL, server-side price filter)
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


-- 3.5 Workbench Tree Bundle (20 SQLs -> 1 SQL!)
CREATE OR REPLACE FUNCTION v2_qry_workbench_tree(p_project_id uuid, p_user_id text)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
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
          'hasDraft', (p.draft_payload_json IS NOT NULL)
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
        SELECT proposal_version_id, COUNT(*)::int AS doc_count
        FROM document_links
        WHERE project_id = p_project_id AND proposal_version_id IS NOT NULL
        GROUP BY proposal_version_id
      ) vdc ON vdc.proposal_version_id = v.id
      WHERE v.project_id = p_project_id
    ), '[]'::jsonb),

    'supDocCounts', COALESCE((
      SELECT jsonb_agg(jsonb_build_object('supplierId', supplier_id, 'cnt', cnt))
      FROM (
        SELECT supplier_id, COUNT(*)::int AS cnt
        FROM documents
        WHERE project_id = p_project_id AND supplier_id IS NOT NULL
        GROUP BY supplier_id
      ) t
    ), '[]'::jsonb),

    'invInboundDocCounts', COALESCE((
      SELECT jsonb_agg(jsonb_build_object('invitationId', invitation_id, 'cnt', cnt))
      FROM (
        SELECT c.invitation_id, COUNT(DISTINCT dl.document_id)::int AS cnt
        FROM correspondence c
        JOIN document_links dl ON dl.correspondence_id = c.id
        WHERE c.project_id = p_project_id AND c.direction = 'inbound'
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
        WHERE project_id = p_project_id AND invitation_id IS NOT NULL
        GROUP BY invitation_id
      ) t
    ), '[]'::jsonb)
  );
END;
$$;


-- 3.6 Project Overview Bundle (34 SQLs -> 1 SQL! Zero unused quote lines loaded!)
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
            EXISTS (SELECT 1 FROM document_links dl WHERE dl.correspondence_id = c.id)
            OR c.event_type = 'inbound_files'
          ) AS has_att,
          MAX(COALESCE(c.occurred_at, c._created_at)) AS latest_at
        FROM correspondence c
        WHERE c.project_id = p_project_id AND c.direction = 'inbound'
        GROUP BY c.invitation_id
      ) t
    ), '[]'::jsonb),

    'proposals', COALESCE((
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
    ), '[]'::jsonb),

    'versions', COALESCE((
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


-- 3.7 Proposals Bundle (9 SQLs -> 1 SQL! Supports optional invitation_id or targeted version_ids)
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
          'deviationNote', ln.deviation_note,
          'conditionNote', ln.condition_note,
          'deviationLevel', ln.deviation_level,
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

    'docLinks', COALESCE((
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
  );
END;
$$;


-- 3.8 Unified Comparison Evaluation Bundle (23 SQLs -> 1 SQL! Strictly loads selected versions only!)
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
      WHERE inv.id = ANY(v_inv_ids)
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


-- 3.9 Single-Invitation Workspace BFF (replaces 5 concurrent HTTP calls / ~30 SQLs -> 1 SQL!)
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
      'prevScopeCorrespondenceId', v_prev_scope_corr_id,
      'items', COALESCE((
        SELECT jsonb_agg(
          jsonb_build_object(
            'id', sc.id,
            'correspondenceId', sc.correspondence_id,
            'projectItemId', sc.project_item_id,
            'itemCode', COALESCE(pi.item_code, ''),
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


-- 3.10 Lightweight Package Compare Targets (replaces full listProposals + full overview double-waterfall!)
CREATE OR REPLACE FUNCTION v2_qry_package_compare_targets(
  p_project_id uuid,
  p_user_id text,
  p_package_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
AS $$
DECLARE
  v_access jsonb;
  v_pkg packages%ROWTYPE;
BEGIN
  v_access := v2_resolve_project_access(p_project_id, p_user_id);
  IF v_access IS NULL THEN
    RETURN jsonb_build_object('notFound', true);
  END IF;

  SELECT * INTO v_pkg
  FROM packages
  WHERE id = p_package_id AND project_id = p_project_id;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('notFound', true, 'reason', 'package');
  END IF;

  RETURN jsonb_build_object(
    'access', v_access,
    'package', jsonb_build_object('id', v_pkg.id, 'code', v_pkg.code, 'name', v_pkg.name),
    'matchedColumns', COALESCE((
      SELECT jsonb_agg(
        jsonb_build_object(
          'proposalId', p.id,
          'proposalVersionId', p.latest_version_id,
          'supplierId', inv.supplier_id
        ) ORDER BY p._created_at ASC
      )
      FROM supplier_proposals p
      JOIN rfq_invitations inv ON inv.id = p.invitation_id
      JOIN rfq_rounds r ON r.id = inv.round_id
      LEFT JOIN project_suppliers ps ON ps.project_id = p_project_id AND ps.supplier_id = inv.supplier_id
      LEFT JOIN rfq_event_suppliers es ON es.project_id = p_project_id AND es.event_key = r.event_key AND es.supplier_id = inv.supplier_id
      WHERE p.project_id = p_project_id
        AND p.status = 'active'
        AND p.latest_version_id IS NOT NULL
        AND COALESCE(ps.participation_status, 'active') <> 'excluded'
        AND COALESCE(es.stage, 'invited') <> 'eliminated'
        AND EXISTS (
          SELECT 1
          FROM quote_line_items qli
          JOIN package_items pi ON pi.project_item_id = qli.project_item_id AND pi.package_id = p_package_id
          WHERE qli.proposal_version_id = p.latest_version_id
        )
    ), '[]'::jsonb),
    'waitingSupplierNames', COALESCE((
      SELECT jsonb_agg(DISTINCT COALESCE(NULLIF(s.short_name, ''), s.name))
      FROM rfq_invitations inv
      JOIN rfq_rounds r ON r.id = inv.round_id
      JOIN suppliers s ON s.id = inv.supplier_id
      LEFT JOIN project_suppliers ps ON ps.project_id = p_project_id AND ps.supplier_id = inv.supplier_id
      LEFT JOIN rfq_event_suppliers es ON es.project_id = p_project_id AND es.event_key = r.event_key AND es.supplier_id = inv.supplier_id
      WHERE inv.project_id = p_project_id
        AND inv.status NOT IN ('closed', 'declined')
        AND COALESCE(ps.participation_status, 'active') <> 'excluded'
        AND COALESCE(es.stage, 'invited') <> 'eliminated'
        AND inv.current_scope_correspondence_id IS NOT NULL
        AND (
          EXISTS (
            SELECT 1 FROM scope_items si
            JOIN package_items pi ON pi.project_item_id = si.project_item_id AND pi.package_id = p_package_id
            WHERE si.correspondence_id = inv.current_scope_correspondence_id
          )
          OR r.source_package_id = p_package_id
        )
        AND NOT EXISTS (
          SELECT 1
          FROM supplier_proposals p
          JOIN quote_line_items qli ON qli.proposal_version_id = p.latest_version_id
          JOIN package_items pi ON pi.project_item_id = qli.project_item_id AND pi.package_id = p_package_id
          WHERE p.project_id = p_project_id
            AND p.status = 'active'
            AND p.latest_version_id IS NOT NULL
            AND p.invitation_id IN (
              SELECT inv2.id FROM rfq_invitations inv2
              WHERE inv2.project_id = p_project_id AND inv2.supplier_id = inv.supplier_id
            )
        )
    ), '[]'::jsonb)
  );
END;
$$;


-- 3.11 Clarifications Bundle (6 SQLs -> 1 SQL!)
CREATE OR REPLACE FUNCTION v2_qry_clarifications_bundle(
  p_project_id uuid,
  p_user_id text,
  p_invitation_id uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
AS $$
DECLARE
  v_access jsonb;
BEGIN
  v_access := v2_resolve_project_access(p_project_id, p_user_id);
  IF v_access IS NULL THEN
    RETURN jsonb_build_object('notFound', true);
  END IF;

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
      WHERE cl.project_id = p_project_id
        AND (p_invitation_id IS NULL OR cl.invitation_id = p_invitation_id)
    ), '[]'::jsonb)
  );
END;
$$;


-- 3.12 Scenarios Lightweight Summary (omits huge frozen_snapshot_json matrix from list payload!)
CREATE OR REPLACE FUNCTION v2_qry_scenarios_summary(p_project_id uuid, p_user_id text)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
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
  IF NOT v_can_view_price THEN
    RETURN jsonb_build_object('access', v_access, 'forbiddenPrice', true);
  END IF;

  RETURN jsonb_build_object(
    'access', v_access,
    'scenarios', COALESCE((
      SELECT jsonb_agg(
        jsonb_build_object(
          'id', cs.id,
          'projectId', cs.project_id,
          'name', cs.name,
          'notes', cs.notes,
          'scopeMode', cs.scope_mode,
          'comparisonCurrency', cs.comparison_currency,
          'minorUnit', cs.minor_unit,
          'exchangeRates', cs.exchange_rates_json,
          'calcRuleVersion', cs.calc_rule_version,
          'isCombinationValid', cs.is_combination_valid,
          'columnCount', COALESCE(jsonb_array_length(cs.frozen_snapshot_json->'columns'), 0),
          'columnRefs', COALESCE((
            SELECT jsonb_agg(
              jsonb_build_object(
                'proposalId', col->>'proposalId',
                'proposalVersionId', col->>'proposalVersionId',
                'supplierName', col->>'supplierName',
                'proposalTitle', col->>'proposalTitle',
                'supplierVersionNo', (col->>'supplierVersionNo')::int,
                'entryRevision', (col->>'entryRevision')::int
              )
            )
            FROM jsonb_array_elements(COALESCE(cs.frozen_snapshot_json->'columns', '[]'::jsonb)) AS col
          ), '[]'::jsonb),
          'itemRefs', COALESCE((
            SELECT jsonb_agg(
              jsonb_build_object(
                'projectItemId', it->>'projectItemId',
                'currentRevisionId', it->>'currentRevisionId'
              )
            )
            FROM jsonb_array_elements(COALESCE(cs.frozen_snapshot_json->'targetItems', '[]'::jsonb)) AS it
            WHERE COALESCE((it->>'contextOnly')::boolean, false) = false
          ), '[]'::jsonb),
          'createdAt', cs._created_at
        ) ORDER BY cs._created_at DESC
      )
      FROM comparison_scenarios cs
      WHERE cs.project_id = p_project_id
    ), '[]'::jsonb),

    'latestPropVers', COALESCE((
      SELECT jsonb_agg(
        jsonb_build_object(
          'proposalId', sp.id,
          'latestVersionId', sp.latest_version_id,
          'supplierVersionNo', pv.supplier_version_no,
          'entryRevision', pv.entry_revision
        )
      )
      FROM supplier_proposals sp
      LEFT JOIN proposal_versions pv ON pv.id = sp.latest_version_id
      WHERE sp.project_id = p_project_id
    ), '[]'::jsonb),

    'currentItemRevs', COALESCE((
      SELECT jsonb_agg(jsonb_build_object('itemId', id, 'currentRevisionId', current_revision_id))
      FROM project_items
      WHERE project_id = p_project_id
    ), '[]'::jsonb)
  );
END;
$$;
