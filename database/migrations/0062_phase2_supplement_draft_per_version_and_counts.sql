-- 0062: Phase 2 — Supplement tech agreement without version bump, honest fresh-quote v2 before tech agreement,
-- Option A per-version task independence + historical read-only locks, unified active-todo SQL predicate,
-- and inbound-only supplier document counting (fixes outbound inquiry letter counted as "收1件 · 待录价").
-- Forward-only, no DO $$ blocks, no table drops.

-- ============================================================
-- 1) Unified active-version & active-todo SQL predicates
-- ============================================================
CREATE OR REPLACE FUNCTION v2_clarification_is_active_version(
  p_project_id uuid,
  p_invitation_id uuid,
  p_clarification_id uuid,
  p_review_context jsonb
)
RETURNS boolean
LANGUAGE sql STABLE SECURITY INVOKER AS $$
  SELECT CASE
    WHEN NULLIF(BTRIM(COALESCE(p_review_context->>'versionId', '')), '') IS NOT NULL THEN
      EXISTS (
        SELECT 1
        FROM supplier_proposals sp
        JOIN proposal_versions pv_latest ON pv_latest.id = sp.latest_version_id
        JOIN proposal_versions pv_task ON pv_task.id::text = p_review_context->>'versionId'
        WHERE sp.project_id = p_project_id
          AND (p_invitation_id IS NULL OR sp.invitation_id = p_invitation_id)
          AND sp.status = 'active'
          AND pv_task.proposal_id = pv_latest.proposal_id
          AND pv_task.supplier_version_no = pv_latest.supplier_version_no
      )
    WHEN EXISTS (
      SELECT 1
      FROM clarification_refs cr
      WHERE cr.clarification_id = p_clarification_id
        AND cr.ref_role = 'raised_on_version'
        AND cr.proposal_version_id IS NOT NULL
    ) THEN
      EXISTS (
        SELECT 1
        FROM clarification_refs cr
        JOIN proposal_versions pv_task ON pv_task.id = cr.proposal_version_id
        JOIN supplier_proposals sp
          ON sp.project_id = p_project_id
         AND (p_invitation_id IS NULL OR sp.invitation_id = p_invitation_id)
         AND sp.status = 'active'
        JOIN proposal_versions pv_latest ON pv_latest.id = sp.latest_version_id
        WHERE cr.clarification_id = p_clarification_id
          AND cr.ref_role = 'raised_on_version'
          AND cr.proposal_version_id IS NOT NULL
          AND pv_task.proposal_id = pv_latest.proposal_id
          AND pv_task.supplier_version_no = pv_latest.supplier_version_no
      )
    ELSE true
  END
$$;

CREATE OR REPLACE FUNCTION v2_clarification_is_active_scope(
  p_project_id uuid,
  p_invitation_id uuid,
  p_clarification_id uuid,
  p_review_context jsonb
)
RETURNS boolean
LANGUAGE sql STABLE SECURITY INVOKER AS $$
  SELECT
    COALESCE(p_review_context->>'listChangeRequote', 'false') <> 'true'
    AND v2_clarification_is_active_version(p_project_id, p_invitation_id, p_clarification_id, p_review_context)
    AND (
      p_invitation_id IS NULL
      OR EXISTS (
        SELECT 1
        FROM rfq_invitations inv
        JOIN rfq_rounds r ON r.id = inv.round_id
        LEFT JOIN project_suppliers ps
          ON ps.project_id = p_project_id AND ps.supplier_id = inv.supplier_id
        LEFT JOIN rfq_event_suppliers es
          ON es.project_id = p_project_id AND es.event_key = r.event_key AND es.supplier_id = inv.supplier_id
        WHERE inv.id = p_invitation_id
          AND inv.project_id = p_project_id
          AND inv.status NOT IN ('closed', 'declined')
          AND NOT v2_has_newer_issued_round(inv.id)
          AND COALESCE(ps.participation_status, 'active') <> 'excluded'
          AND COALESCE(es.stage, 'invited') <> 'eliminated'
      )
    )
$$;

CREATE OR REPLACE FUNCTION v2_clarification_is_active_todo(
  p_project_id uuid,
  p_invitation_id uuid,
  p_clarification_id uuid,
  p_status text,
  p_issue_type text,
  p_review_context jsonb,
  p_can_view_price boolean
)
RETURNS boolean
LANGUAGE sql STABLE SECURITY INVOKER AS $$
  SELECT COALESCE(p_status, '') NOT IN ('resolved', 'accepted_deviation')
    AND v2_clarification_visible_to_viewer(p_can_view_price, p_issue_type, p_review_context)
    AND v2_clarification_is_active_scope(p_project_id, p_invitation_id, p_clarification_id, p_review_context)
$$;

-- ============================================================
-- 2) Tech-agreement supplement without version bump + honest fresh-quote v2
-- ============================================================
CREATE OR REPLACE FUNCTION v2_check_response_request() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER AS $$
DECLARE
  inv rfq_invitations%ROWTYPE;
  prev proposal_versions%ROWTYPE;
  receipt correspondence%ROWTYPE;
  req correspondence%ROWTYPE;
  basis correspondence%ROWTYPE;
  received_at timestamptz;
  prior_time timestamptz;
BEGIN
  SELECT * INTO STRICT inv FROM rfq_invitations WHERE id = NEW.invitation_id AND project_id = NEW.project_id FOR UPDATE;
  PERFORM 1 FROM supplier_proposals WHERE id = NEW.proposal_id AND invitation_id = inv.id FOR UPDATE;
  IF NOT FOUND OR NOT v2_check_invitation_writable(NEW.project_id, inv.id, NEW.proposal_id) THEN
    RAISE EXCEPTION 'LOCK_CONFLICT: 当前轮次或方案不可写'; END IF;
  IF (NEW.supplier_version_no > 1 OR NEW.entry_revision > 1) AND
    COALESCE(NEW.record_change_note, '') !~ '[^[:space:]]' THEN
    RAISE EXCEPTION 'LOCK_CONFLICT: 新版及内部更正须填写变更说明 recordChangeNote'; END IF;

  IF NEW.entry_revision > 1 THEN
    SELECT * INTO STRICT prev FROM proposal_versions WHERE proposal_id = NEW.proposal_id
      AND supplier_version_no = NEW.supplier_version_no AND entry_revision = 1;
    NEW.request_id := prev.request_id;
    NEW.primary_correspondence_id := prev.primary_correspondence_id;
    NEW.based_on_scope_correspondence_id := prev.based_on_scope_correspondence_id;
    NEW.trigger_type := prev.trigger_type;
    NEW.previous_version_id := prev.previous_version_id;
    NEW.record_change_reason := CASE
      WHEN NEW.record_change_reason = 'doc_supplement' THEN 'doc_supplement'
      ELSE 'entry_correction'
    END;
    RETURN NEW;
  END IF;

  SELECT * INTO prev FROM proposal_versions WHERE proposal_id = NEW.proposal_id
    ORDER BY supplier_version_no DESC, entry_revision DESC LIMIT 1;
  IF NEW.supplier_version_no <> COALESCE(prev.supplier_version_no, 0) + 1 OR NEW.record_change_reason = 'entry_correction'
     OR NOT EXISTS(SELECT FROM supplier_proposals WHERE id = NEW.proposal_id AND latest_version_id IS NOT DISTINCT FROM prev.id)
    THEN RAISE EXCEPTION 'LOCK_CONFLICT: 对外版本序号或来源不符'; END IF;
  NEW.previous_version_id := prev.id;
  SELECT * INTO basis FROM correspondence WHERE id = NEW.based_on_scope_correspondence_id
    AND invitation_id = inv.id AND direction = 'outbound' AND delivery_status = 'notified'
    AND event_type IN ('initial_rfq', 'scope_change');
  IF NOT FOUND OR basis.id IS DISTINCT FROM inv.current_scope_correspondence_id THEN
    RAISE EXCEPTION 'LOCK_CONFLICT: 请核对已发询价范围'; END IF;
  IF NEW.primary_correspondence_id IS NOT NULL THEN
    SELECT * INTO receipt FROM correspondence WHERE id = NEW.primary_correspondence_id AND invitation_id = inv.id
      AND direction = 'inbound' AND delivery_status = 'received' AND supplement_to IS NULL FOR UPDATE;
    IF NOT FOUND OR EXISTS (SELECT FROM proposal_versions WHERE proposal_id = NEW.proposal_id
         AND primary_correspondence_id = receipt.id AND entry_revision = 1) THEN
      RAISE EXCEPTION 'LOCK_CONFLICT: 主来件已失效或已使用，请核对新的我方要求或厂家来件'; END IF;
  ELSIF prev.id IS NOT NULL OR (NEW.request_id IS NOT NULL AND NEW.request_id <> basis.id) THEN
    RAISE EXCEPTION 'LOCK_CONFLICT: 厂家重报须关联新的我方要求及回复或主动更新';
  END IF;
  received_at := COALESCE(receipt.occurred_at, receipt._created_at, clock_timestamp());
  IF receipt.event_type = 'supplier_update' THEN
    IF prev.id IS NULL OR NEW.request_id IS NOT NULL OR receipt.request_id IS NOT NULL
       OR NOT EXISTS (SELECT FROM command_receipts r WHERE r.project_id = NEW.project_id AND r.command_type = 'supplier_update'
         AND r.idempotency_key = receipt.id::text AND r.payload_hash = receipt.payload_hash)
       OR receipt.target_proposal_id IS DISTINCT FROM NEW.proposal_id OR receipt.based_on_scope_id IS DISTINCT FROM basis.id
       OR NEW.trigger_type <> 'supplier_voluntary_revision' OR received_at < COALESCE(basis.occurred_at, basis._created_at)
      THEN RAISE EXCEPTION 'LOCK_CONFLICT: 主动更新的前版、方案、范围或来源不符'; END IF;
  ELSE
    IF NEW.trigger_type = 'supplier_voluntary_revision' OR (receipt.id IS NOT NULL AND
         (receipt.request_id IS NULL OR receipt.event_type NOT IN ('inbound_files', 'clarification_in')))
      OR (NEW.request_id IS NOT NULL AND NEW.request_id IS DISTINCT FROM COALESCE(receipt.request_id, basis.id))
      THEN RAISE EXCEPTION 'LOCK_CONFLICT: 来件与我方要求不符'; END IF;
    NEW.request_id := COALESCE(receipt.request_id, basis.id);
    -- Channel-neutral explicit outbound requests anchor revisions, excluding system withdrawal/stop notices.
    SELECT * INTO req FROM correspondence WHERE id = NEW.request_id AND invitation_id = inv.id
      AND direction = 'outbound' AND delivery_status = 'notified'
      AND event_type IN ('initial_rfq', 'scope_change', 'clarification_out', 'follow_up')
      AND NOT (event_type = 'follow_up' AND TRIM(COALESCE(summary, '')) IN ('撤回澄清', '停询通知', '撤回本轮询价'));
    IF NOT FOUND OR COALESCE(req.occurred_at, req._created_at) > received_at
      OR COALESCE(basis.occurred_at, basis._created_at) > COALESCE(req.occurred_at, req._created_at)
      OR (req.event_type IN ('initial_rfq', 'scope_change') AND req.id <> basis.id)
      OR (req.event_type <> 'clarification_out' AND EXISTS (SELECT FROM proposal_versions v
        WHERE v.proposal_id = NEW.proposal_id AND v.request_id = req.id AND v.entry_revision = 1))
      THEN RAISE EXCEPTION 'LOCK_CONFLICT: 请核对新的我方要求、范围或回复时间'; END IF;
    NEW.trigger_type := CASE WHEN prev.id IS NULL THEN 'initial_quote'
      WHEN req.event_type = 'scope_change' THEN 'post_append_rebid' ELSE 'clarification_revision' END;
  END IF;
  IF prev.id IS NOT NULL THEN
    SELECT COALESCE(c.occurred_at, c._created_at, v._created_at) INTO prior_time
      FROM proposal_versions v LEFT JOIN correspondence c ON c.id = v.primary_correspondence_id
      WHERE v.proposal_id = NEW.proposal_id AND v.supplier_version_no = prev.supplier_version_no AND v.entry_revision = 1;
    IF received_at < prior_time THEN RAISE EXCEPTION 'LOCK_CONFLICT: 本次回复早于上一外部版本来件'; END IF;
  END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION v2_check_publication_documents(vid uuid, p jsonb)
RETURNS void LANGUAGE plpgsql SECURITY INVOKER AS $$
DECLARE
  v proposal_versions%ROWTYPE;
  prev proposal_versions%ROWTYPE;
  v_origin_root uuid;
  origins jsonb;
  fresh text[];
  purposes text[];
  scope_changed boolean;
  before_dims jsonb;
  after_dims jsonb;
BEGIN
  SELECT * INTO STRICT v FROM proposal_versions WHERE id = vid;
  SELECT * INTO prev FROM proposal_versions WHERE proposal_id = v.proposal_id AND id = CASE
    WHEN v.entry_revision > 1 THEN COALESCE(NULLIF(p->>'baseVersionId', '')::uuid, (
      SELECT id FROM proposal_versions
      WHERE proposal_id = v.proposal_id AND supplier_version_no = v.supplier_version_no AND id <> vid
      ORDER BY entry_revision DESC LIMIT 1
    ))
    ELSE v.previous_version_id
  END;

  -- Manual first entries without a separate receipt remain supported.
  IF v.primary_correspondence_id IS NULL AND v.supplier_version_no = 1 AND NOT (p ? 'receipt') THEN
    IF EXISTS(SELECT FROM document_links dl JOIN documents d ON d.id = dl.document_id
       JOIN rfq_invitations i ON i.id = v.invitation_id WHERE dl.proposal_version_id = vid
       AND (d.project_id IS DISTINCT FROM v.project_id OR NOT d.contains_price OR d.supplier_id <> i.supplier_id))
      THEN RAISE EXCEPTION 'LOCK_CONFLICT: 原件与项目或厂家不符'; END IF;
    RETURN;
  END IF;

  v_origin_root := CASE
    WHEN v.entry_revision > 1 AND v.record_change_reason = 'doc_supplement'
         AND NULLIF(p->>'primaryCorrespondenceId', '') IS NOT NULL
      THEN (p->>'primaryCorrespondenceId')::uuid
    ELSE v.primary_correspondence_id
  END;

  origins := v2_quote_document_origins(v.proposal_id, v_origin_root, prev.id, p->'documentLinks');
  IF EXISTS (SELECT FROM quote_lines l WHERE l.proposal_version_id = vid AND l.source_document_id IS NOT NULL
     AND NOT EXISTS(SELECT FROM document_links dl WHERE dl.proposal_version_id = vid AND dl.document_id = l.source_document_id))
    THEN RAISE EXCEPTION 'LOCK_CONFLICT: 报价行引用了本版之外的原件'; END IF;

  -- Same-version internal update:
  -- 1) Same correspondence (entry_correction): keep existing permissive path.
  -- 2) New supplement correspondence (doc_supplement): enforce fresh tech_agreement & unchanged price dimensions.
  IF v.entry_revision > 1 THEN
    IF v.record_change_reason = 'doc_supplement' AND v_origin_root IS DISTINCT FROM prev.primary_correspondence_id THEN
      SELECT coalesce(array_agg(purpose), '{}'),
             coalesce(array_agg(purpose) FILTER (WHERE o->>'origin' = 'received'
               AND d.content_sha256 ~ '^[0-9a-fA-F]{64}$' AND d.file_size > 0
               AND nullif(btrim(d.storage_path), '') IS NOT NULL
               AND NOT EXISTS (
                 SELECT FROM proposal_versions h JOIN document_links dl ON dl.proposal_version_id = h.id
                 JOIN documents old ON old.id = dl.document_id
                 WHERE h.proposal_id = v.proposal_id AND h.id <> vid
                   AND h.supplier_version_no <= v.supplier_version_no
                   AND lower(old.content_sha256) = lower(d.content_sha256) AND dl.link_purposes_json ? purpose
               )), '{}')
      INTO purposes, fresh
      FROM jsonb_array_elements(origins) o
      CROSS JOIN LATERAL jsonb_array_elements_text(o->'purposes') q(purpose)
      JOIN documents d ON d.id = (o->>'documentId')::uuid;

      IF NOT ('quote' = ANY(purposes)) OR NOT ('tech_agreement' = ANY(fresh)) THEN
        RAISE EXCEPTION 'LOCK_CONFLICT: 补技术协议不升版须挂接新收到的技术协议原件并沿用原报价单';
      END IF;
      before_dims := v2_version_dimensions(prev.id);
      after_dims := v2_version_dimensions(vid);
      IF before_dims->'price' IS DISTINCT FROM after_dims->'price' THEN
        RAISE EXCEPTION 'LOCK_CONFLICT: 补技术协议不升版不允许改动报价金额、数量或商务条款，有价格变动请发布新版报价';
      END IF;
    END IF;
    RETURN;
  END IF;

  SELECT event_type = 'scope_change' AND prev.based_on_scope_correspondence_id IS DISTINCT FROM id INTO scope_changed
    FROM correspondence WHERE id = v.based_on_scope_correspondence_id;
  IF prev.id IS NULL AND NOT scope_changed THEN RETURN; END IF;

  SELECT coalesce(array_agg(purpose), '{}'),
         coalesce(array_agg(purpose) FILTER (WHERE o->>'origin' = 'received'
           AND d.content_sha256 ~ '^[0-9a-fA-F]{64}$' AND d.file_size > 0
           AND nullif(btrim(d.storage_path), '') IS NOT NULL
           AND NOT EXISTS (
             SELECT FROM proposal_versions h JOIN document_links dl ON dl.proposal_version_id = h.id
             JOIN documents old ON old.id = dl.document_id
             WHERE h.proposal_id = v.proposal_id AND h.supplier_version_no < v.supplier_version_no
               AND lower(old.content_sha256) = lower(d.content_sha256) AND dl.link_purposes_json ? purpose
           )), '{}')
  INTO purposes, fresh
  FROM jsonb_array_elements(origins) o
  CROSS JOIN LATERAL jsonb_array_elements_text(o->'purposes') q(purpose)
  JOIN documents d ON d.id = (o->>'documentId')::uuid;

  -- Honest fresh-quote publication before tech agreement arrives is allowed (NOT carrying stale tech agreement;
  -- award remains strictly blocked by v2_guard_award_response until tech_agreement is supplemented).
  -- If 'tech_agreement' IS present in purposes as carried from prev, strictly verify same direct predecessor & unchanged tech dims.
  IF scope_changed AND (NOT ('quote' = ANY(fresh)) OR
    ('tech_agreement' = ANY(purposes) AND NOT ('tech_agreement' = ANY(fresh))
      AND NOT EXISTS (SELECT FROM jsonb_array_elements(origins) o
        WHERE o->>'origin' = 'carried' AND o->>'fromVersionId' = prev.id::text AND o->'purposes' ? 'tech_agreement'))) THEN
    RAISE EXCEPTION 'LOCK_CONFLICT: 修正范围后须补新报价，沿用技术协议须挂接前版有效协议';
  ELSIF NOT (fresh && ARRAY['quote', 'tech_agreement']) OR NOT ('quote' = ANY(purposes)) THEN
    RAISE EXCEPTION 'LOCK_CONFLICT: 请补修正件并勾选仍有效的原件，未收齐可暂存';
  END IF;

  IF prev.id IS NOT NULL AND (NOT ('quote' = ANY(fresh)) OR ('tech_agreement' = ANY(purposes) AND NOT ('tech_agreement' = ANY(fresh)))) THEN
    before_dims := v2_version_dimensions(prev.id);
    after_dims := v2_version_dimensions(vid);
    IF NOT ('quote' = ANY(fresh)) AND before_dims->'price' IS DISTINCT FROM after_dims->'price'
      THEN RAISE EXCEPTION 'LOCK_CONFLICT: 报价明细、条款或金额有变化，请补新报价单'; END IF;
    IF 'tech_agreement' = ANY(purposes) AND NOT ('tech_agreement' = ANY(fresh)) AND before_dims->'tech' IS DISTINCT FROM after_dims->'tech'
      THEN RAISE EXCEPTION 'LOCK_CONFLICT: 厂家规格或技术说明有变化，请补新技术协议'; END IF;
  END IF;
END $$;

CREATE OR REPLACE FUNCTION v2_list_item_state(
  project_arg uuid, version_id_arg uuid, item_id_arg uuid, revision_arg text, accepted_arg text,
  quoted_revision uuid, quoted_qty text, current_qty text
) RETURNS TABLE(changed boolean, accepted boolean, accepted_at timestamptz, accepted_by text)
LANGUAGE sql STABLE SECURITY INVOKER AS $$
 SELECT quoted_revision::text IS DISTINCT FROM revision_arg OR quoted_qty IS DISTINCT FROM current_qty,
   coalesce(accepted_arg = revision_arg AND
     CASE WHEN history.detail IS NULL THEN quoted_qty IS NOT DISTINCT FROM current_qty
          ELSE history.detail->>'inquiryQuantity' IS NOT DISTINCT FROM current_qty END, false),
   history.ts, history.actor
 FROM (SELECT 1) seed LEFT JOIN LATERAL (
   SELECT entry AS detail, coalesce((r.response_json->>'at')::timestamptz, r._created_at) ts,
     coalesce(nullif(r.response_json->>'actorName', ''), r.response_json->>'actorId') AS actor
   FROM command_receipts r CROSS JOIN LATERAL jsonb_array_elements(
     CASE WHEN jsonb_typeof(r.response_json->'items') = 'array' THEN r.response_json->'items' ELSE '[]' END) entry
   WHERE accepted_arg IS NOT NULL AND r.project_id = project_arg AND r.command_type = 'accept_list_change'
     AND (
       r.response_json->>'proposalVersionId' = version_id_arg::text
       OR EXISTS (
         SELECT 1
         FROM proposal_versions pv_cur
         JOIN proposal_versions pv_same
           ON pv_same.proposal_id = pv_cur.proposal_id
          AND pv_same.supplier_version_no = pv_cur.supplier_version_no
         WHERE pv_cur.id = version_id_arg
           AND pv_same.id::text = r.response_json->>'proposalVersionId'
       )
     )
     AND entry->>'projectItemId' = item_id_arg::text AND entry->>'targetRevisionId' = accepted_arg
   ORDER BY ts DESC, r.id DESC LIMIT 1
 ) history ON true
$$;

CREATE OR REPLACE FUNCTION v2_cmd_publish_proposal_version(p_payload jsonb)
RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER
AS $$
DECLARE
  v_project_id uuid := (p_payload->>'projectId')::uuid;
  v_proposal_id uuid := (p_payload->>'proposalId')::uuid;
  v_expected_lock int := NULLIF(p_payload->>'expectedLockVersion', '')::int;
  v_mode varchar(32) := COALESCE(NULLIF(p_payload->>'publishMode', ''), 'new_supplier_version');
  v_base_ver_id uuid := NULLIF(p_payload->>'baseVersionId', '')::uuid;
  v_target_sup_ver int := NULLIF(p_payload->>'targetSupplierVersionNo', '')::int;
  v_idem_key varchar(128) := NULLIF(p_payload->>'idempotencyKey', '');
  v_payload_hash varchar(64) := COALESCE(NULLIF(p_payload->>'payloadHash', ''), '');
  v_change_reason text := COALESCE(
    NULLIF(p_payload->>'recordChangeReason', ''),
    CASE WHEN v_mode = 'internal_revision' THEN 'entry_correction' ELSE 'initial_entry' END
  );
  v_receipt record;
  v_prop record;
  v_existing record;
  v_base_ver proposal_versions%ROWTYPE;
  v_effective_base_id uuid := NULL;
  v_inherited_accepted jsonb := '{}'::jsonb;
  v_max_sup_ver int;
  v_sup_ver_no int;
  v_entry_rev int;
  v_ver_id uuid;
  v_based_scope_id uuid := NULLIF(p_payload->>'basedOnScopeCorrespondenceId', '')::uuid;
  v_primary_corr_id uuid := NULLIF(p_payload->>'primaryCorrespondenceId', '')::uuid;
  v_scope_check record;
  v_line jsonb;
  v_old_line_id text;
  v_line_id uuid;
  v_mapped_parent_id uuid;
  v_mapped_req_with_id uuid;
  v_id_map jsonb := '{}'::jsonb;
  v_line_remap jsonb := '{}'::jsonb;
  v_carrier_ids uuid[] := ARRAY[]::uuid[];
  v_all_line_ids uuid[] := ARRAY[]::uuid[];
  v_cov jsonb;
  v_doc jsonb;
  v_cond jsonb;
  v_remapped_conditions jsonb := '[]'::jsonb;
  v_new_target_id text;
  v_new_req_ids jsonb;
  v_req_raw text;
  v_req_line_id uuid;
  v_clar_id uuid;
  v_mig clarifications%ROWTYPE;
  v_mig_ctx jsonb;
  v_mig_line_ids jsonb;
  v_mig_first_line text;
  v_line_count int;
  v_resp jsonb;
BEGIN
  PERFORM 1 FROM rfq_invitations i JOIN supplier_proposals sp ON sp.invitation_id = i.id
    WHERE sp.id = v_proposal_id AND i.project_id = v_project_id FOR UPDATE OF i;
  IF NOT (v2_rls_is_trusted_service_caller() OR v2_rls_can_write_price(v_project_id)) THEN
    RAISE EXCEPTION 'FORBIDDEN: 需要看价和写入权限'; END IF;
  SELECT * INTO v_prop
  FROM supplier_proposals
  WHERE id = v_proposal_id AND project_id = v_project_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_FOUND: supplier proposal not found';
  END IF;

  IF v_idem_key IS NOT NULL THEN
    SELECT payload_hash, response_json INTO v_receipt
    FROM command_receipts
    WHERE project_id = v_project_id AND command_type = 'publish_proposal_version' AND idempotency_key = v_idem_key;
    IF FOUND THEN
      IF v_receipt.payload_hash IS DISTINCT FROM v_payload_hash OR NOT EXISTS (
        SELECT FROM proposal_versions WHERE id = (v_receipt.response_json->>'versionId')::uuid AND proposal_id = v_proposal_id
      ) THEN
        RAISE EXCEPTION 'IDEMPOTENCY_CONFLICT: same idempotencyKey with different payload';
      END IF;
      RETURN v_receipt.response_json || jsonb_build_object('replayed', true);
    END IF;

    SELECT id, supplier_version_no, entry_revision, payload_hash INTO v_existing
    FROM proposal_versions
    WHERE proposal_id = v_proposal_id AND idempotency_key = v_idem_key;
    IF FOUND THEN
      IF v_existing.payload_hash IS DISTINCT FROM nullif(v_payload_hash, '') THEN
        RAISE EXCEPTION 'IDEMPOTENCY_CONFLICT: same idempotencyKey with different payload';
      END IF;
      SELECT COUNT(*) INTO v_line_count FROM quote_lines WHERE proposal_version_id = v_existing.id;
      RETURN jsonb_build_object(
        'ok', true, 'replayed', true, 'versionId', v_existing.id,
        'supplierVersionNo', v_existing.supplier_version_no,
        'entryRevision', v_existing.entry_revision,
        'lineCount', v_line_count
      );
    END IF;
  END IF;

  IF NOT v2_check_invitation_writable(v_project_id, v_prop.invitation_id, v_proposal_id)
     OR (p_payload ? 'expectedPreviousVersionId' AND v_prop.latest_version_id IS DISTINCT FROM (p_payload->>'expectedPreviousVersionId')::uuid)
     OR (p_payload ? 'expectedInvitationLockVersion' AND NOT EXISTS (SELECT FROM rfq_invitations
        WHERE id = v_prop.invitation_id AND lock_version = (p_payload->>'expectedInvitationLockVersion')::int))
    THEN RAISE EXCEPTION 'LOCK_CONFLICT: 当前轮次、方案或前版已变化'; END IF;
  IF v_mode NOT IN ('new_supplier_version', 'internal_revision') THEN RAISE EXCEPTION 'INVALID_ACTION: 发布类型错误'; END IF;
  IF v_expected_lock IS DISTINCT FROM v_prop.lock_version THEN
    RAISE EXCEPTION 'LOCK_CONFLICT: supplier proposal lock_version mismatch';
  END IF;

  UPDATE supplier_proposals
  SET lock_version = lock_version + 1
  WHERE id = v_proposal_id AND project_id = v_project_id;

  IF v_based_scope_id IS NOT NULL THEN
    SELECT id, delivery_status, event_type INTO v_scope_check
    FROM correspondence
    WHERE id = v_based_scope_id AND invitation_id = v_prop.invitation_id;
    IF NOT FOUND OR v_scope_check.delivery_status <> 'notified'
       OR v_scope_check.event_type NOT IN ('initial_rfq', 'scope_change') THEN
      RAISE EXCEPTION 'INVALID_SCOPE_BASIS: basedOnScopeCorrespondenceId must reference a notified scope of this invitation';
    END IF;
  END IF;

  SELECT COALESCE(MAX(supplier_version_no), 0) INTO v_max_sup_ver
  FROM proposal_versions
  WHERE proposal_id = v_proposal_id;

  IF v_mode = 'internal_revision' THEN
    IF v_base_ver_id IS NOT NULL THEN
      SELECT * INTO v_base_ver
      FROM proposal_versions
      WHERE id = v_base_ver_id AND proposal_id = v_proposal_id AND project_id = v_project_id;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'NO_BASE_VERSION: baseVersionId does not belong to this proposal';
      END IF;
      v_sup_ver_no := v_base_ver.supplier_version_no;
      v_effective_base_id := v_base_ver.id;
    ELSIF v_target_sup_ver IS NOT NULL THEN
      SELECT * INTO v_base_ver
      FROM proposal_versions
      WHERE proposal_id = v_proposal_id AND supplier_version_no = v_target_sup_ver
      ORDER BY entry_revision DESC LIMIT 1;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'NO_BASE_VERSION: targetSupplierVersionNo v% does not exist', v_target_sup_ver;
      END IF;
      v_sup_ver_no := v_target_sup_ver;
      v_effective_base_id := v_base_ver.id;
    ELSE
      IF v_max_sup_ver = 0 THEN
        RAISE EXCEPTION 'NO_BASE_VERSION: cannot create internal revision without an existing supplier version';
      END IF;
      v_sup_ver_no := v_max_sup_ver;
      SELECT * INTO v_base_ver
      FROM proposal_versions
      WHERE proposal_id = v_proposal_id AND supplier_version_no = v_sup_ver_no
      ORDER BY entry_revision DESC LIMIT 1;
      v_effective_base_id := v_base_ver.id;
    END IF;

    v_inherited_accepted := COALESCE(v_base_ver.accepted_item_revisions_json, '{}'::jsonb);

    SELECT COALESCE(MAX(entry_revision), 0) + 1 INTO v_entry_rev
    FROM proposal_versions
    WHERE proposal_id = v_proposal_id AND supplier_version_no = v_sup_ver_no;
  ELSE
    v_sup_ver_no := v_max_sup_ver + 1;
    v_entry_rev := 1;
  END IF;

  IF v_mode = 'internal_revision' AND v_base_ver_id IS NOT NULL AND v_base_ver_id IS DISTINCT FROM (
    SELECT id FROM proposal_versions WHERE proposal_id = v_proposal_id AND supplier_version_no = v_sup_ver_no
    ORDER BY entry_revision DESC LIMIT 1
  ) THEN RAISE EXCEPTION 'LOCK_CONFLICT: 此版本已有更新的录入修订'; END IF;
  IF (v_sup_ver_no > 1 OR v_mode = 'internal_revision') AND coalesce(p_payload->>'recordChangeNote', '') !~ '[^[:space:]]'
    THEN RAISE EXCEPTION 'LOCK_CONFLICT: 新版及内部更正须填写变更说明 recordChangeNote'; END IF;
  IF EXISTS (SELECT FROM jsonb_array_elements_text(p_payload->'answeredClarificationIds') a(id)
      WHERE (v_mode = 'internal_revision' AND v_change_reason <> 'doc_supplement') OR NOT EXISTS (
        SELECT FROM clarification_refs f JOIN clarifications q ON q.id = f.clarification_id
        JOIN correspondence c ON c.request_id = f.correspondence_id AND c.id = v_primary_corr_id
        WHERE f.clarification_id = a.id::uuid AND f.invitation_id = v_prop.invitation_id AND f.ref_role = 'outbound_correspondence'
         AND q.scope_kind = 'supplier' AND q.status IN ('sent', 'replied_pending_verify')
         AND (q.review_context->>'proposalId' IS NULL OR q.review_context->>'proposalId' = v_proposal_id::text)
      )) THEN RAISE EXCEPTION 'LOCK_CONFLICT: 问题与本次回复或方案不符'; END IF;

  v_ver_id := gen_random_uuid();
  INSERT INTO proposal_versions (
    id, project_id, invitation_id, proposal_id,
    supplier_version_no, entry_revision, record_change_reason, record_change_note,
    supplier_doc_no, trigger_type, based_on_scope_correspondence_id, primary_correspondence_id, request_id,
    quote_date, valid_until, delivery_terms, currency, minor_unit,
    cover_total_minor, tax_mode, tax_rate,
    commercial_terms_json, commercial_conditions_json, accepted_item_revisions_json, notes,
    idempotency_key, payload_hash
  ) VALUES (
    v_ver_id, v_project_id, v_prop.invitation_id, v_proposal_id,
    v_sup_ver_no, v_entry_rev,
    v_change_reason,
    NULLIF(p_payload->>'recordChangeNote', ''),
    NULLIF(p_payload->>'supplierDocNo', ''),
    COALESCE(NULLIF(p_payload->>'triggerType', ''), 'initial_quote'),
    v_based_scope_id, v_primary_corr_id, (p_payload->>'requestId')::uuid,
    NULLIF(p_payload->>'quoteDate', ''),
    NULLIF(p_payload->>'validUntil', ''),
    NULLIF(p_payload->>'deliveryTerms', ''),
    COALESCE(NULLIF(p_payload->>'currency', ''), 'CNY'),
    COALESCE((p_payload->>'minorUnit')::smallint, 2),
    NULLIF(p_payload->>'coverTotalMinor', '')::bigint,
    COALESCE(NULLIF(p_payload->>'taxMode', ''), 'unknown'),
    NULLIF(p_payload->>'taxRate', '')::numeric,
    COALESCE(p_payload->'commercialTerms', '{}'::jsonb),
    '[]'::jsonb,
    v_inherited_accepted,
    NULLIF(p_payload->>'notes', ''),
    v_idem_key, NULLIF(v_payload_hash, '')
  );

  -- Pass 1: Insert non-included lines with fresh UUIDs
  IF p_payload ? 'lines' AND jsonb_typeof(p_payload->'lines') = 'array' THEN
    FOR v_line IN SELECT * FROM jsonb_array_elements(p_payload->'lines')
      WHERE (value->>'pricingRole') <> 'included_in_line'
    LOOP
      v_line_id := gen_random_uuid();
      v_old_line_id := NULLIF(v_line->>'id', '');
      IF v_old_line_id IS NOT NULL THEN
        v_id_map := v_id_map || jsonb_build_object(v_old_line_id, v_line_id::text);
      END IF;
      v_all_line_ids := array_append(v_all_line_ids, v_line_id);
      IF (v_line->>'pricingRole') IN ('single_item', 'bundle_total', 'separate_fee', 'discount', 'free_of_charge') THEN
        v_carrier_ids := array_append(v_carrier_ids, v_line_id);
      END IF;

      INSERT INTO quote_lines (
        id, project_id, proposal_version_id, line_no, response_type, pricing_role,
        bundle_breakable, included_in_quote_line_id, supplier_item_name, supplier_spec_text,
        quantity_raw, quantity_num, unit, unit_price_decimal,
        supplier_line_total_minor, computed_line_total_minor,
        source_document_id, source_page_ref, tech_note, deviation_note, condition_note,
        deviation_level, fee_binding_mode, required_with_quote_line_id
      ) VALUES (
        v_line_id, v_project_id, v_ver_id,
        (v_line->>'lineNo')::int,
        v_line->>'responseType',
        v_line->>'pricingRole',
        COALESCE(NULLIF(v_line->>'bundleBreakable', ''), 'unknown'),
        NULL,
        v_line->>'supplierItemName',
        NULLIF(v_line->>'supplierSpecText', ''),
        CASE WHEN v_line ? 'quantityRaw' THEN v_line->>'quantityRaw' ELSE NULL END,
        NULLIF(v_line->>'quantityNum', '')::numeric,
        NULLIF(v_line->>'unit', ''),
        NULLIF(v_line->>'unitPriceDecimal', '')::numeric,
        NULLIF(v_line->>'supplierLineTotalMinor', '')::bigint,
        NULLIF(v_line->>'computedLineTotalMinor', '')::bigint,
        NULLIF(v_line->>'sourceDocumentId', '')::uuid,
        NULLIF(v_line->>'sourcePageRef', ''),
        NULLIF(v_line->>'techNote', ''),
        NULLIF(v_line->>'deviationNote', ''),
        NULLIF(v_line->>'conditionNote', ''),
        COALESCE(NULLIF(v_line->>'deviationLevel', ''), 'normal'),
        COALESCE(NULLIF(v_line->>'feeBindingMode', ''), 'independent'),
        NULL
      );

      IF v_line ? 'itemLinks' AND jsonb_typeof(v_line->'itemLinks') = 'array' THEN
        FOR v_cov IN SELECT * FROM jsonb_array_elements(v_line->'itemLinks') LOOP
          INSERT INTO quote_line_items (
            project_id, proposal_version_id, quote_line_id, project_item_id,
            coverage_role, offered_qty_raw, offered_qty_num, offered_unit
          ) VALUES (
            v_project_id, v_ver_id, v_line_id, (v_cov->>'projectItemId')::uuid,
            COALESCE(NULLIF(v_cov->>'coverageRole', ''), 'supply_primary'),
            CASE WHEN v_cov ? 'offeredQtyRaw' THEN v_cov->>'offeredQtyRaw' ELSE NULL END,
            NULLIF(v_cov->>'offeredQtyNum', '')::numeric,
            NULLIF(v_cov->>'offeredUnit', '')
          );
        END LOOP;
      END IF;
    END LOOP;

    -- Pass 1B: Remap & link required_with_quote_line_id for mandatory/optional dependent fees
    FOR v_line IN SELECT * FROM jsonb_array_elements(p_payload->'lines')
      WHERE NULLIF(value->>'requiredWithQuoteLineId', '') IS NOT NULL
        AND (value->>'pricingRole') <> 'included_in_line'
    LOOP
      v_line_id := NULLIF(v_id_map->>(v_line->>'id'), '')::uuid;
      v_mapped_req_with_id := COALESCE(
        NULLIF(v_id_map->>(v_line->>'requiredWithQuoteLineId'), '')::uuid,
        NULLIF(v_line->>'requiredWithQuoteLineId', '')::uuid
      );
      IF v_line_id IS NOT NULL AND v_mapped_req_with_id IS NOT NULL
         AND v_mapped_req_with_id = ANY(v_all_line_ids)
         AND v_mapped_req_with_id <> v_line_id THEN
        UPDATE quote_lines
        SET required_with_quote_line_id = v_mapped_req_with_id
        WHERE id = v_line_id AND proposal_version_id = v_ver_id;
      END IF;
    END LOOP;

    -- Pass 2: Insert included_in_line strictly targeting Pass-1 direct carrier lines
    FOR v_line IN SELECT * FROM jsonb_array_elements(p_payload->'lines')
      WHERE (value->>'pricingRole') = 'included_in_line'
    LOOP
      v_line_id := gen_random_uuid();
      v_old_line_id := NULLIF(v_line->>'id', '');
      IF v_old_line_id IS NOT NULL THEN
        v_id_map := v_id_map || jsonb_build_object(v_old_line_id, v_line_id::text);
      END IF;

      v_mapped_parent_id := COALESCE(
        NULLIF(v_id_map->>(v_line->>'includedInQuoteLineId'), '')::uuid,
        NULLIF(v_line->>'includedInQuoteLineId', '')::uuid
      );
      IF v_mapped_parent_id IS NULL OR NOT (v_mapped_parent_id = ANY(v_carrier_ids)) THEN
        RAISE EXCEPTION 'INVALID_INCLUDED_TARGET: includedInQuoteLineId must reference a Pass-1 direct carrier line in this same version';
      END IF;
      v_all_line_ids := array_append(v_all_line_ids, v_line_id);

      INSERT INTO quote_lines (
        id, project_id, proposal_version_id, line_no, response_type, pricing_role,
        bundle_breakable, included_in_quote_line_id, supplier_item_name, supplier_spec_text,
        quantity_raw, quantity_num, unit, unit_price_decimal,
        supplier_line_total_minor, computed_line_total_minor,
        source_document_id, source_page_ref, tech_note, deviation_note, condition_note,
        deviation_level, fee_binding_mode, required_with_quote_line_id
      ) VALUES (
        v_line_id, v_project_id, v_ver_id,
        (v_line->>'lineNo')::int,
        v_line->>'responseType',
        v_line->>'pricingRole',
        COALESCE(NULLIF(v_line->>'bundleBreakable', ''), 'unknown'),
        v_mapped_parent_id,
        v_line->>'supplierItemName',
        NULLIF(v_line->>'supplierSpecText', ''),
        CASE WHEN v_line ? 'quantityRaw' THEN v_line->>'quantityRaw' ELSE NULL END,
        NULLIF(v_line->>'quantityNum', '')::numeric,
        NULLIF(v_line->>'unit', ''),
        NULL, NULL, NULL,
        NULLIF(v_line->>'sourceDocumentId', '')::uuid,
        NULLIF(v_line->>'sourcePageRef', ''),
        NULLIF(v_line->>'techNote', ''),
        NULLIF(v_line->>'deviationNote', ''),
        NULLIF(v_line->>'conditionNote', ''),
        COALESCE(NULLIF(v_line->>'deviationLevel', ''), 'normal'),
        'independent',
        NULL
      );

      IF v_line ? 'itemLinks' AND jsonb_typeof(v_line->'itemLinks') = 'array' THEN
        FOR v_cov IN SELECT * FROM jsonb_array_elements(v_line->'itemLinks') LOOP
          INSERT INTO quote_line_items (
            project_id, proposal_version_id, quote_line_id, project_item_id,
            coverage_role, offered_qty_raw, offered_qty_num, offered_unit
          ) VALUES (
            v_project_id, v_ver_id, v_line_id, (v_cov->>'projectItemId')::uuid,
            COALESCE(NULLIF(v_cov->>'coverageRole', ''), 'supply_included'),
            CASE WHEN v_cov ? 'offeredQtyRaw' THEN v_cov->>'offeredQtyRaw' ELSE NULL END,
            NULLIF(v_cov->>'offeredQtyNum', '')::numeric,
            NULLIF(v_cov->>'offeredUnit', '')
          );
        END LOOP;
      END IF;
    END LOOP;
  END IF;

  IF p_payload ? 'commercialConditions' AND jsonb_typeof(p_payload->'commercialConditions') = 'array' THEN
    FOR v_cond IN SELECT * FROM jsonb_array_elements(p_payload->'commercialConditions') LOOP
      v_new_target_id := NULL;
      IF NULLIF(v_cond->>'targetLineId', '') IS NOT NULL THEN
        v_new_target_id := COALESCE(v_id_map->>(v_cond->>'targetLineId'), v_cond->>'targetLineId');
        IF NOT (v_new_target_id::uuid = ANY(v_all_line_ids)) THEN
          RAISE EXCEPTION 'INVALID_CONDITION_TARGET: condition targetLineId does not belong to this version';
        END IF;
      END IF;

      v_new_req_ids := '[]'::jsonb;
      IF v_cond ? 'requiredLineIds' AND jsonb_typeof(v_cond->'requiredLineIds') = 'array' THEN
        FOR v_req_raw IN SELECT elem FROM jsonb_array_elements_text(v_cond->'requiredLineIds') AS elem LOOP
          v_req_line_id := COALESCE(v_id_map->>v_req_raw, v_req_raw)::uuid;
          IF NOT (v_req_line_id = ANY(v_all_line_ids)) THEN
            RAISE EXCEPTION 'INVALID_CONDITION_REQUIRED: condition requiredLineId does not belong to this version';
          END IF;
          v_new_req_ids := v_new_req_ids || jsonb_build_array(v_req_line_id::text);
        END LOOP;
      END IF;

      v_remapped_conditions := v_remapped_conditions || jsonb_build_array(
        v_cond
        || CASE WHEN v_new_target_id IS NOT NULL THEN jsonb_build_object('targetLineId', v_new_target_id) ELSE '{}'::jsonb END
        || CASE WHEN v_cond ? 'requiredLineIds' THEN jsonb_build_object('requiredLineIds', v_new_req_ids) ELSE '{}'::jsonb END
      );
    END LOOP;

    UPDATE proposal_versions SET commercial_conditions_json = v_remapped_conditions WHERE id = v_ver_id;
  END IF;

  IF p_payload ? 'documentLinks' AND jsonb_typeof(p_payload->'documentLinks') = 'array' THEN
    FOR v_doc IN SELECT * FROM jsonb_array_elements(p_payload->'documentLinks') LOOP
      INSERT INTO document_links (project_id, document_id, link_purposes_json, proposal_version_id)
      VALUES (
        v_project_id,
        (v_doc->>'documentId')::uuid,
        COALESCE(v_doc->'purposes', '["quote"]'::jsonb),
        v_ver_id
      );
    END LOOP;
  END IF;

  IF p_payload ? 'answeredClarificationIds' AND jsonb_typeof(p_payload->'answeredClarificationIds') = 'array' THEN
    FOR v_clar_id IN SELECT elem::uuid FROM jsonb_array_elements_text(p_payload->'answeredClarificationIds') AS elem LOOP
      UPDATE clarifications
      SET status = CASE WHEN status IN ('open', 'sent') THEN 'replied_pending_verify' ELSE status END,
          lock_version = lock_version + 1
      WHERE id = v_clar_id AND invitation_id = v_prop.invitation_id AND project_id = v_project_id;

      IF FOUND THEN
        INSERT INTO clarification_refs (project_id, invitation_id, clarification_id, ref_role, proposal_version_id)
        VALUES (v_project_id, v_prop.invitation_id, v_clar_id, 'replied_by_version', v_ver_id)
        ON CONFLICT DO NOTHING;
      END IF;
    END LOOP;
  END IF;

  -- On same-version internal_revision (v2 rev1 -> v2 rev2), carry existing tasks anchored to v_effective_base_id
  -- forward onto v_ver_id so manual & open tasks on this external version never vanish.
  IF v_mode = 'internal_revision' AND v_effective_base_id IS NOT NULL THEN
    SELECT COALESCE(jsonb_object_agg(old_l.id::text, COALESCE(v_id_map->>old_l.id::text, new_l.id::text)), '{}'::jsonb)
    INTO v_line_remap
    FROM quote_lines old_l
    LEFT JOIN quote_lines new_l
      ON new_l.proposal_version_id = v_ver_id AND new_l.line_no = old_l.line_no
    WHERE old_l.proposal_version_id = v_effective_base_id
      AND COALESCE(v_id_map->>old_l.id::text, new_l.id::text) IS NOT NULL;

    FOR v_mig IN
      SELECT q.*
      FROM clarifications q
      WHERE q.project_id = v_project_id
        AND q.invitation_id = v_prop.invitation_id
        AND (
          q.review_context->>'versionId' = v_effective_base_id::text
          OR (
            NULLIF(BTRIM(COALESCE(q.review_context->>'versionId', '')), '') IS NULL
            AND EXISTS (
              SELECT 1 FROM clarification_refs cr
              WHERE cr.clarification_id = q.id
                AND cr.ref_role = 'raised_on_version'
                AND cr.proposal_version_id = v_effective_base_id
            )
          )
        )
      ORDER BY q.id
      FOR UPDATE OF q
    LOOP
      v_mig_ctx := v_mig.review_context;
      IF v_mig_ctx IS NOT NULL THEN
        IF v_mig_ctx->>'versionId' = v_effective_base_id::text THEN
          v_mig_ctx := v_mig_ctx || jsonb_build_object('versionId', v_ver_id::text);
        END IF;
        IF jsonb_typeof(v_mig_ctx->'lineIds') = 'array' THEN
          SELECT COALESCE(jsonb_agg(mapped_id ORDER BY ord), '[]'::jsonb)
          INTO v_mig_line_ids
          FROM (
            SELECT COALESCE(v_line_remap->>elem, elem) AS mapped_id, ord
            FROM jsonb_array_elements_text(v_mig_ctx->'lineIds') WITH ORDINALITY t(elem, ord)
            WHERE COALESCE(v_line_remap->>elem, '') <> ''
          ) s;
          v_mig_first_line := v_mig_line_ids->>0;
          v_mig_ctx := v_mig_ctx || jsonb_build_object(
            'lineIds', v_mig_line_ids,
            'lineId', CASE WHEN v_mig_first_line IS NOT NULL THEN to_jsonb(v_mig_first_line) ELSE 'null'::jsonb END
          );
        ELSIF NULLIF(v_mig_ctx->>'lineId', '') IS NOT NULL AND v_line_remap ? (v_mig_ctx->>'lineId') THEN
          v_mig_ctx := v_mig_ctx || jsonb_build_object('lineId', v_line_remap->>(v_mig_ctx->>'lineId'));
        END IF;
        UPDATE clarifications
        SET review_context = v_mig_ctx
        WHERE id = v_mig.id;
      END IF;
      INSERT INTO clarification_refs (project_id, invitation_id, clarification_id, ref_role, proposal_version_id)
      VALUES (v_project_id, v_prop.invitation_id, v_mig.id, 'raised_on_version', v_ver_id)
      ON CONFLICT DO NOTHING;
    END LOOP;
  END IF;

  UPDATE supplier_proposals
  SET
    latest_version_id = CASE WHEN v_sup_ver_no >= v_max_sup_ver THEN v_ver_id ELSE latest_version_id END,
    draft_payload_json = CASE WHEN COALESCE((p_payload->>'clearDraft')::boolean, true) THEN NULL ELSE draft_payload_json END
  WHERE id = v_proposal_id;

  UPDATE rfq_invitations
  SET status = 'responded', lock_version = lock_version + 1
  WHERE id = v_prop.invitation_id
    AND status = 'sent_waiting'
    AND (current_scope_correspondence_id IS NULL OR current_scope_correspondence_id = v_based_scope_id);

  UPDATE quote_lines l SET supplier_requirements = x->'supplierRequirements'
    FROM jsonb_array_elements(p_payload->'lines') x WHERE l.proposal_version_id = v_ver_id
      AND l.line_no = (x->>'lineNo')::int AND jsonb_typeof(x->'supplierRequirements') = 'object';
  PERFORM v2_check_publication_documents(v_ver_id, p_payload);
  v_line_count := COALESCE(array_length(v_all_line_ids, 1), 0);
  v_resp := jsonb_build_object(
    'ok', true, 'replayed', false, 'versionId', v_ver_id,
    'supplierVersionNo', v_sup_ver_no, 'entryRevision', v_entry_rev,
    'lineCount', v_line_count
  );

  IF v_idem_key IS NOT NULL THEN
    INSERT INTO command_receipts (project_id, command_type, idempotency_key, payload_hash, response_json)
    VALUES (v_project_id, 'publish_proposal_version', v_idem_key, v_payload_hash, v_resp);
  END IF;

  RETURN v_resp;
END;
$$;

-- ============================================================
-- 3) v2_cmd_publish_receipt & v2_cmd_verified_publish:
--    - Option A clean per-version independence (never mutate prior version tasks or silently suppress new issues)
--    - Support doc_supplement on internal_revision (attach fresh tech_agreement onto current version, auto-close missing_technical_agreement)
--    - Unblock verified full-version replacement from old line-only blocker deadlock
-- ============================================================
CREATE OR REPLACE FUNCTION v2_cmd_publish_receipt(p jsonb, preview boolean DEFAULT false)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER AS $$
DECLARE
  pid uuid := (p->>'projectId')::uuid;
  sid uuid := (p->>'proposalId')::uuid;
  inv rfq_invitations%ROWTYPE;
  prop supplier_proposals%ROWTYPE;
  pack jsonb := p->'receipt';
  v_is_internal boolean := (COALESCE(p->>'publishMode', 'new_supplier_version') = 'internal_revision');
  v_is_doc_supplement boolean := (v_is_internal AND COALESCE(p->>'recordChangeReason', '') = 'doc_supplement');
  v_base_ver proposal_versions%ROWTYPE;
  v_base_primary_time timestamptz;
  result jsonb;
  vid uuid;
  mapped jsonb;
  item jsonb;
  doc documents%ROWTYPE;
  ctx jsonb;
  old clarifications%ROWTYPE;
  resolved_old clarifications%ROWTYPE;
  qid uuid;
  tasks jsonb := '{}';
  affected jsonb;
  codes jsonb;
  lines jsonb;
  resolved_scope_kind text;
  resolved_issue_type text;
  has_tech_doc boolean := false;
BEGIN
  SELECT i.* INTO STRICT inv FROM rfq_invitations i JOIN supplier_proposals s ON s.invitation_id = i.id
  WHERE s.id = sid AND i.project_id = pid FOR UPDATE OF i;
  SELECT * INTO STRICT prop FROM supplier_proposals WHERE id = sid AND project_id = pid FOR UPDATE;
  IF EXISTS(SELECT 1 FROM proposal_versions WHERE proposal_id = sid AND idempotency_key = p->>'idempotencyKey') THEN
    result := v2_cmd_publish_with_specs(p);
    RETURN result || jsonb_build_object('issueTasks', COALESCE((SELECT sheet->'issueTasks' FROM agreement_reviews WHERE version_id = (result->>'versionId')::uuid), '{}'::jsonb));
  END IF;
  IF inv.lock_version IS DISTINCT FROM (pack->>'invitationLock')::integer
     OR NOT v2_check_invitation_writable(pid, inv.id, sid) OR prop.draft_payload_json IS NOT NULL OR prop.status <> 'active'
     OR (v_is_internal AND (prop.latest_version_id IS NULL OR
        prop.latest_version_id IS DISTINCT FROM (p->>'baseVersionId')::uuid)) THEN
    RAISE EXCEPTION 'LOCK_CONFLICT: 询价有更新、草稿或已锁定，请重新核对';
  END IF;

  IF v_is_internal THEN
    SELECT * INTO STRICT v_base_ver FROM proposal_versions WHERE id = prop.latest_version_id;
    SELECT COALESCE(c.occurred_at, c._created_at, v_base_ver._created_at) INTO v_base_primary_time
      FROM correspondence c WHERE c.id = v_base_ver.primary_correspondence_id;
  END IF;

  IF NOT EXISTS(SELECT 1 FROM correspondence c WHERE c.id = (p->>'primaryCorrespondenceId')::uuid
    AND c.invitation_id = inv.id AND c.direction = 'inbound' AND c.delivery_status = 'received'
    AND c.supplement_to IS NULL AND (c.target_proposal_id IS NULL OR c.target_proposal_id = sid)
    AND (
      (v_is_internal AND v_base_ver.primary_correspondence_id = c.id)
      OR (
        v_is_doc_supplement
        AND NOT EXISTS (
          SELECT 1 FROM proposal_versions pv_used
          WHERE pv_used.proposal_id = sid
            AND pv_used.primary_correspondence_id = c.id
            AND pv_used.entry_revision = 1
            AND pv_used.id <> prop.latest_version_id
        )
        AND (v_base_primary_time IS NULL OR COALESCE(c.occurred_at, c._created_at) >= v_base_primary_time)
      )
      OR (NOT v_is_internal AND c.request_id IS NOT DISTINCT FROM (p->>'requestId')::uuid)
    )) THEN
    RAISE EXCEPTION 'LOCK_CONFLICT: 缺少对应的厂家来件';
  END IF;

  IF NOT EXISTS(SELECT 1 FROM correspondence WHERE invitation_id = inv.id AND direction = 'outbound'
     AND delivery_status = 'notified' AND id = (p->>'basedOnScopeCorrespondenceId')::uuid)
     OR (v_is_internal AND v_base_ver.based_on_scope_correspondence_id IS DISTINCT FROM (p->>'basedOnScopeCorrespondenceId')::uuid)
  THEN RAISE EXCEPTION 'LOCK_CONFLICT: 发函快照不匹配'; END IF;

  IF EXISTS(
    SELECT 1 FROM jsonb_array_elements(pack->'origins') o
    JOIN jsonb_array_elements(p->'lines') l ON l->>'lineNo' = o->>'lineNo'
    LEFT JOIN project_items pi ON pi.project_id = pid AND pi.id = (l#>>'{itemLinks,0,projectItemId}')::uuid
    LEFT JOIN scope_items si ON si.correspondence_id = (p->>'basedOnScopeCorrespondenceId')::uuid AND si.project_item_id = pi.id
    WHERE o->>'kind' IN ('matched', 'reviewed', 'allocated', 'zero', 'reference') AND (
      si.id IS NULL
      OR (
        CASE WHEN o->>'kind' = 'reviewed'
          THEN NOT (
            regexp_replace(COALESCE(o#>>'{review,code}', o#>>'{allocation,code}', o#>>'{supplement,code}', o->>'code'), '[[:space:]]', '', 'g')
            IN (COALESCE(NULLIF(TRIM(si.snapshot_item_code), ''), pi.item_code), pi.item_code)
          )
          ELSE COALESCE(NULLIF(TRIM(si.snapshot_item_code), ''), pi.item_code)
               IS DISTINCT FROM regexp_replace(COALESCE(o#>>'{review,code}', o#>>'{allocation,code}', o#>>'{supplement,code}', o->>'code'), '[[:space:]]', '', 'g')
        END
      )
      OR (o->>'kind' = 'reviewed' AND (si.item_requirement_revision_id IS DISTINCT FROM (o#>>'{review,sentRevisionId}')::uuid
        OR pi.current_revision_id IS DISTINCT FROM (o#>>'{review,currentRevisionId}')::uuid))
      OR (l->>'deviationLevel' = 'major_deviation' AND si.item_requirement_revision_id IS DISTINCT FROM (o#>>'{difference,revisionId}')::uuid))
  ) THEN RAISE EXCEPTION 'LOCK_CONFLICT: 厂家原编号、发函修订与设备不一致'; END IF;

  IF EXISTS(SELECT 1 FROM jsonb_array_elements(pack->'origins') o
    JOIN scope_items si ON si.correspondence_id = (p->>'basedOnScopeCorrespondenceId')::uuid
    JOIN project_items pi ON pi.project_id = pid AND pi.id = si.project_item_id
    WHERE pi.status = 'active'
      AND COALESCE(NULLIF(TRIM(si.snapshot_item_code), ''), pi.item_code) = regexp_replace(COALESCE(o->>'code', o#>>'{supplement,code}'), '[[:space:]]', '', 'g')
      AND o->>'kind' IN ('extra', 'previous', 'fee', 'allocated', 'reviewed'))
  THEN RAISE EXCEPTION 'LOCK_CONFLICT: 已有完整发函编号，不能丢弃设备对应关系'; END IF;

  IF EXISTS(SELECT FROM jsonb_array_elements(p->'documentLinks') l FULL JOIN jsonb_array_elements(pack->'documents') f
     ON l->>'documentId' = f->>'id' WHERE f IS NULL OR l IS NULL)
  THEN RAISE EXCEPTION 'LOCK_CONFLICT: 原件清单与挂接不一致'; END IF;

  FOR item IN SELECT value FROM jsonb_array_elements(pack->'documents') LOOP
    SELECT * INTO doc FROM documents WHERE project_id = pid AND id = (item->>'id')::uuid FOR SHARE;
    IF NOT FOUND OR doc.contains_price IS NOT TRUE OR doc.content_sha256 IS DISTINCT FROM item->>'sha256'
      OR NULLIF(TRIM(COALESCE(doc.storage_path, '')), '') IS NULL
      OR doc.file_size IS NULL OR doc.file_size <= 0
      OR (doc.supplier_id IS NOT NULL AND doc.supplier_id <> inv.supplier_id)
      OR (lower(doc.file_ext) IN ('doc', 'docx') AND (item->>'pages')::integer > 0 AND NOT EXISTS(
         SELECT 1 FROM review_previews rp WHERE rp.document_id = doc.id AND rp.source_sha256 = doc.content_sha256
         AND rp.page_count = (item->>'pages')::integer)) THEN
        RAISE EXCEPTION 'LOCK_CONFLICT: 原件未完成可信存储、来件关联或分页副本与核对清单不一致';
    END IF;
  END LOOP;

  BEGIN
    result := v2_cmd_publish_with_specs(p);
    IF COALESCE((result->>'replayed')::boolean, false) THEN RETURN result; END IF;
    vid := (result->>'versionId')::uuid;
    SELECT jsonb_object_agg(line_no::text, id) INTO mapped FROM quote_lines WHERE proposal_version_id = vid AND project_id = pid;
    INSERT INTO agreement_reviews(project_id, version_id, sheet)
    SELECT pid, vid, jsonb_build_object(
      'origins', (SELECT jsonb_object_agg(mapped->>(r->>'lineNo'), r - 'lineNo') FROM jsonb_array_elements(pack->'origins') r),
      'fields', COALESCE((SELECT jsonb_agg((f - 'lineNo') || jsonb_build_object('lineId', COALESCE(mapped->>(f->>'lineNo'), ''))) FROM jsonb_array_elements(COALESCE(pack->'fields', '[]'::jsonb)) f), '[]'::jsonb),
      'suggestions', COALESCE((SELECT jsonb_agg((s - 'lineNo') || jsonb_build_object('lineId', mapped->>(s->>'lineNo'))) FROM jsonb_array_elements(COALESCE(pack->'suggestions', '[]'::jsonb)) s), '[]'::jsonb)
    );

    -- When supplementing tech agreement onto current version (internal_revision), auto-resolve open missing_technical_agreement tasks on this version.
    IF v_is_internal THEN
      SELECT EXISTS (
        SELECT 1 FROM document_links dl
        WHERE dl.proposal_version_id = vid AND dl.link_purposes_json ? 'tech_agreement'
      ) INTO has_tech_doc;
      IF has_tech_doc THEN
        UPDATE clarifications
        SET status = 'resolved',
            resolved_at = current_timestamp,
            resolved_by = p->>'actorId',
            resolution_note = COALESCE(NULLIF(resolution_note, ''), '已补齐本版技术协议'),
            review_context = COALESCE(review_context, '{}'::jsonb) || jsonb_build_object('decision', 'satisfied'),
            lock_version = lock_version + 1
        WHERE project_id = pid
          AND invitation_id = inv.id
          AND review_context->>'versionId' = vid::text
          AND status NOT IN ('resolved', 'accepted_deviation')
          AND (
            review_context->>'issueType' = 'missing_technical_agreement'
            OR issue_type = 'missing_technical_agreement'
          );
      END IF;
    END IF;

    FOR item IN SELECT value FROM jsonb_array_elements(COALESCE(pack->'issues', '[]'::jsonb)) LOOP
      SELECT COALESCE(jsonb_agg(pi.id ORDER BY COALESCE(NULLIF(TRIM(si.snapshot_item_code), ''), pi.item_code)), '[]'),
             COALESCE(jsonb_agg(COALESCE(NULLIF(TRIM(si.snapshot_item_code), ''), pi.item_code) ORDER BY COALESCE(NULLIF(TRIM(si.snapshot_item_code), ''), pi.item_code)), '[]')
      INTO affected, codes
      FROM project_items pi JOIN scope_items si ON si.project_item_id = pi.id
      WHERE pi.project_id = pid AND si.correspondence_id = (p->>'basedOnScopeCorrespondenceId')::uuid
        AND item->'itemIds' ? pi.id::text;
      SELECT COALESCE(jsonb_agg(mapped->n ORDER BY ord), '[]') INTO lines
        FROM jsonb_array_elements_text(item->'lineNos') WITH ORDINALITY x(n, ord);
      IF EXISTS(SELECT 1 FROM jsonb_array_elements(lines) x WHERE x = 'null'::jsonb)
        OR tasks ? (item->>'issueKey') THEN RAISE EXCEPTION 'LOCK_CONFLICT: 报价行或问题重复'; END IF;
      IF jsonb_array_length(affected) <> jsonb_array_length(item->'itemIds')
         THEN RAISE EXCEPTION 'LOCK_CONFLICT: 问题涉及非本轮发函设备'; END IF;
      resolved_scope_kind := COALESCE(
        NULLIF(TRIM(item->>'scopeKind'), ''),
        CASE WHEN item->>'kind' = 'internal' THEN 'internal_decision' ELSE 'supplier' END
      );
      IF resolved_scope_kind NOT IN ('supplier', 'design_institute', 'internal_decision') THEN
        RAISE EXCEPTION 'INVALID_ACTION: 问题责任方 scopeKind 无效';
      END IF;
      resolved_issue_type := CASE resolved_scope_kind
        WHEN 'design_institute' THEN 'design_verify'
        WHEN 'internal_decision' THEN 'owner_decision'
        ELSE 'technical'
      END;
      ctx := (item - 'lineNos' - 'question') || jsonb_build_object('proposalId', sid, 'versionId', vid,
        'itemCodes', codes, 'lineIds', lines, 'lineId', lines->0);

      -- Option A clean per-version independence:
      --   * On internal_revision (same external version): reuse matching open/existing issueKey on THIS same version (vid) to avoid duplicates.
      --   * On new_supplier_version (v1 -> v2): NEVER mutate any prior version's clarification rows and NEVER silently swallow v2 issues.
      --     Only upgrade an unanchored cross-round carried task (versionId IS NULL AND carriedFromClarificationId exists).
      IF v_is_internal THEN
        SELECT * INTO old FROM clarifications
        WHERE project_id = pid AND invitation_id = inv.id
          AND review_context->>'versionId' = vid::text
          AND review_context->>'issueKey' = item->>'issueKey'
        ORDER BY _created_at DESC
        LIMIT 1 FOR UPDATE;
      ELSE
        SELECT * INTO old FROM clarifications
        WHERE project_id = pid AND invitation_id = inv.id
          AND NULLIF(BTRIM(COALESCE(review_context->>'versionId', '')), '') IS NULL
          AND review_context ? 'carriedFromClarificationId'
          AND status NOT IN ('resolved', 'accepted_deviation')
          AND review_context->>'issueKey' = item->>'issueKey'
        ORDER BY _created_at DESC
        LIMIT 1 FOR UPDATE;
      END IF;

      IF FOUND AND old.status NOT IN ('resolved', 'accepted_deviation')
         AND NOT EXISTS (SELECT FROM purchase_awards a WHERE a.invitation_id = inv.id
           AND a.withdrawn_at IS NULL AND old._created_at <= a.decided_at::timestamptz(3)) THEN
        qid := old.id;
        IF old.review_context ? 'carriedFromClarificationId' THEN
          ctx := ctx || jsonb_build_object(
            'carriedFromClarificationId', old.review_context->'carriedFromClarificationId',
            'carriedFromInvitationId', old.review_context->'carriedFromInvitationId',
            'carriedFromRoundNo', old.review_context->'carriedFromRoundNo'
          );
        END IF;
        UPDATE clarifications SET review_context = ctx || jsonb_build_object('history',
          COALESCE(old.review_context->'history', '[]') || jsonb_build_array((old.review_context - 'history') ||
            jsonb_build_object('question', old.question, 'status', old.status))),
          question = CASE WHEN old.status = 'open' THEN item->>'question' ELSE old.question END,
          source_document_id = (item#>>'{pins,0,documentId}')::uuid,
          source_page_ref = 'P.' || (item#>>'{pins,0,page}'),
          lock_version = lock_version + 1
        WHERE id = qid;
      ELSIF FOUND AND v_is_internal THEN
        -- Already closed on this exact same external version (e.g., resolved/mistake/accepted_deviation on v2 rev1): keep its closed row untouched.
        qid := old.id;
      ELSE
        INSERT INTO clarifications(project_id, invitation_id, scope_kind, issue_type, question, status,
          owner_user_id, owner_name, source_document_id, source_page_ref, review_context)
        VALUES(pid, inv.id, resolved_scope_kind, resolved_issue_type,
          item->>'question', 'open', p->>'actorId', p->>'actorName',
          (item#>>'{pins,0,documentId}')::uuid, 'P.' || (item#>>'{pins,0,page}'), ctx)
        RETURNING id INTO qid;
        INSERT INTO clarification_refs(project_id, invitation_id, clarification_id, ref_role, project_item_id)
          SELECT pid, inv.id, qid, 'target_item', x::uuid FROM jsonb_array_elements_text(affected) x;
      END IF;
      INSERT INTO clarification_refs(project_id, invitation_id, clarification_id, ref_role, proposal_version_id)
        VALUES(pid, inv.id, qid, 'raised_on_version', vid)
        ON CONFLICT DO NOTHING;
      tasks := tasks || jsonb_build_object(item->>'issueKey', qid);
    END LOOP;

    -- Symmetric auto-resolve for standalone out-of-list clarifications explicitly answered & removed in new version
    IF NOT v_is_internal THEN
      FOR resolved_old IN
        SELECT q.*
        FROM clarifications q
        WHERE q.project_id = pid
          AND q.invitation_id = inv.id
          AND NOT EXISTS (SELECT FROM purchase_awards a WHERE a.invitation_id = inv.id
            AND a.withdrawn_at IS NULL AND q._created_at <= a.decided_at::timestamptz(3))
          AND q.review_context->>'proposalId' = sid::text
          AND q.status NOT IN ('resolved', 'accepted_deviation')
          AND COALESCE(q.review_context->>'wholeOffer', 'false') <> 'true'
          AND COALESCE(jsonb_array_length(q.review_context->'itemIds'), 0) = 0
          AND jsonb_array_length(COALESCE(q.review_context->'lineIds', '[]'::jsonb)) > 0
          AND NOT (tasks ? COALESCE(q.review_context->>'issueKey', ''))
          AND EXISTS (
            SELECT 1 FROM agreement_reviews ar
            WHERE ar.project_id = pid
              AND ar.version_id::text = q.review_context->>'versionId'
              AND NOT EXISTS (
                SELECT 1 FROM jsonb_array_elements_text(q.review_context->'lineIds') lid
                WHERE COALESCE(ar.sheet#>ARRAY['origins', lid]->>'kind', '') NOT IN ('extra', 'previous')
                   OR (ar.sheet#>ARRAY['origins', lid] ? 'groupCodes')
                   OR (ar.sheet#>ARRAY['origins', lid] ? 'parentLineNo')
                   OR (ar.sheet#>ARRAY['origins', lid] ? 'accessoryParentCode')
              )
          )
          AND (
            q.status = 'replied_pending_verify'
            OR COALESCE(p->'answeredClarificationIds', '[]'::jsonb) ? q.id::text
            OR EXISTS (
              SELECT 1 FROM clarification_refs cr
              WHERE cr.clarification_id = q.id
                AND cr.correspondence_id = (p->>'primaryCorrespondenceId')::uuid
            )
            OR COALESCE(p->>'triggerType', '') = 'supplier_voluntary_revision'
          )
          AND NOT EXISTS (
            SELECT 1
            FROM agreement_reviews ar_old
            JOIN jsonb_array_elements_text(q.review_context->'lineIds') old_lid ON true
            LEFT JOIN quote_lines ql_old ON ql_old.id::text = old_lid AND ql_old.project_id = pid
            JOIN jsonb_array_elements(COALESCE(pack->'origins', '[]'::jsonb)) o_new ON true
            LEFT JOIN jsonb_array_elements(COALESCE(p->'lines', '[]'::jsonb)) l_new ON l_new->>'lineNo' = o_new->>'lineNo'
            WHERE ar_old.project_id = pid
              AND ar_old.version_id::text = q.review_context->>'versionId'
              AND o_new->>'kind' IN ('extra', 'previous')
              AND NOT (o_new ? 'groupCodes')
              AND NOT (o_new ? 'parentLineNo')
              AND NOT (o_new ? 'accessoryParentCode')
              AND (
                (
                  NULLIF(regexp_replace(COALESCE(ar_old.sheet#>ARRAY['origins', old_lid]->>'code', ''), '[[:space:]]', '', 'g'), '') IS NOT NULL
                  AND NULLIF(regexp_replace(COALESCE(ar_old.sheet#>ARRAY['origins', old_lid]->>'code', ''), '[[:space:]]', '', 'g'), '')
                      = NULLIF(regexp_replace(COALESCE(o_new->>'code', ''), '[[:space:]]', '', 'g'), '')
                )
                OR (
                  NULLIF(regexp_replace(COALESCE(ar_old.sheet#>ARRAY['origins', old_lid]->>'code', ''), '[[:space:]]', '', 'g'), '') IS NULL
                  AND NULLIF(regexp_replace(COALESCE(ql_old.supplier_item_name, ''), '[[:space:]]', '', 'g'), '') IS NOT NULL
                  AND NULLIF(regexp_replace(COALESCE(ql_old.supplier_item_name, ''), '[[:space:]]', '', 'g'), '')
                      = NULLIF(regexp_replace(COALESCE(l_new->>'supplierItemName', ''), '[[:space:]]', '', 'g'), '')
                )
              )
          )
        FOR UPDATE OF q
      LOOP
        UPDATE clarifications
        SET status = 'resolved',
            resolved_at = current_timestamp,
            resolved_by = p->>'actorId',
            resolution_note = COALESCE(NULLIF(resolution_note, ''), '经核实厂家新版报价已剔除该清单外另报项'),
            review_context = COALESCE(review_context, '{}'::jsonb) || jsonb_build_object('decision', 'satisfied'),
            lock_version = lock_version + 1
        WHERE id = resolved_old.id;

        INSERT INTO clarification_refs(project_id, invitation_id, clarification_id, ref_role, proposal_version_id)
        VALUES(pid, inv.id, resolved_old.id, 'replied_by_version', vid)
        ON CONFLICT DO NOTHING;
      END LOOP;
    END IF;

    IF pack ? 'issues' THEN
      UPDATE agreement_reviews SET sheet = sheet || jsonb_build_object('issueTasks', tasks, 'mode', 'performance')
        WHERE version_id = vid;
      UPDATE rfq_invitations SET lock_version = lock_version + 1 WHERE id = inv.id;
      result := result || jsonb_build_object('issueTasks', tasks);
    END IF;
    IF preview THEN RAISE SQLSTATE 'ZP001'; END IF;
  EXCEPTION WHEN SQLSTATE 'ZP001' THEN
    RETURN (result - 'versionId') || jsonb_build_object('preview', true);
  END;
  RETURN result;
END $$;

CREATE OR REPLACE FUNCTION v2_cmd_verified_publish(p jsonb, proof jsonb, preview boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER AS $$
DECLARE
  pid uuid := (p->>'projectId')::uuid;
  sid uuid := (p->>'proposalId')::uuid;
  result jsonb;
  reg command_receipts%ROWTYPE;
  status_text text := 'unregistered';
  v proposal_versions%ROWTYPE;
  v_origin_root uuid;
  origins jsonb;
BEGIN
  IF preview IS NULL OR proof IS NULL OR nullif(btrim(p->>'actorId'), '') IS NULL
     OR proof->>'actorId' IS DISTINCT FROM p->>'actorId'
     OR NOT (v2_rls_is_trusted_service_caller() OR (v2_rls_can_write_price(pid) AND v2_rls_uid() = p->>'actorId')) THEN
    RAISE EXCEPTION 'LOCK_CONFLICT: 缺少提交身份或预演标识';
  END IF;
  PERFORM 1 FROM rfq_invitations i JOIN supplier_proposals sp ON sp.invitation_id = i.id
    WHERE sp.id = sid AND sp.project_id = pid FOR UPDATE OF i;

  -- Guard dangling line-only restrictions only on non-receipt publishes or same-version internal_revision;
  -- full-version verified replacement (new_supplier_version with receipt) cleanly starts v2 independently (Option A).
  IF (NOT (p ? 'receipt') OR COALESCE(p->>'publishMode', 'new_supplier_version') = 'internal_revision')
    AND NOT EXISTS (SELECT FROM proposal_versions WHERE proposal_id = sid AND idempotency_key = p->>'idempotencyKey')
    AND EXISTS (SELECT FROM clarifications q WHERE q.project_id = pid AND q.review_context->>'proposalId' = sid::text
      AND q.status NOT IN ('resolved', 'accepted_deviation') AND q.review_context->>'blocking' = 'true'
      AND q.review_context ? 'issueKey' AND coalesce(q.review_context->>'wholeOffer', 'false') <> 'true'
      AND jsonb_array_length(q.review_context->'lineIds') > 0
      AND coalesce(jsonb_array_length(q.review_context->'itemIds'), 0) = 0
      AND v2_clarification_is_active_version(pid, q.invitation_id, q.id, q.review_context)
      AND NOT EXISTS (SELECT FROM jsonb_array_elements(p#>'{receipt,issues}') issue
         WHERE issue->>'issueKey' = q.review_context->>'issueKey' AND issue->>'blocking' = 'true'
           AND jsonb_array_length(issue->'lineNos') > 0)
      AND NOT (
        p ? 'receipt'
        AND COALESCE(p->>'publishMode', 'new_supplier_version') = 'internal_revision'
        AND NOT EXISTS (
          SELECT 1
          FROM jsonb_array_elements_text(q.review_context->'lineIds') old_lid
          JOIN quote_lines old_l ON old_l.id::text = old_lid AND old_l.project_id = pid
          WHERE NOT EXISTS (
            SELECT 1 FROM jsonb_array_elements(COALESCE(p->'lines', '[]'::jsonb)) new_l
            WHERE (new_l->>'lineNo')::int = old_l.line_no
          )
        )
      )) THEN
    RAISE EXCEPTION 'LOCK_CONFLICT: 仍有仅关联旧报价行的未结限制，请在新版按原问题编号重新关联报价行，或先核实办理';
  END IF;

  -- Successful historical requests replay before any new proof or note checks.
  IF EXISTS(SELECT FROM proposal_versions WHERE proposal_id = sid AND idempotency_key = p->>'idempotencyKey') THEN
    IF p ? 'receipt' THEN RETURN v2_cmd_publish_receipt(p, false); END IF;
    RETURN v2_cmd_publish_with_specs(p);
  END IF;
  IF NOT EXISTS (SELECT FROM supplier_proposals sp WHERE sp.id = sid AND sp.project_id = pid
       AND v2_check_invitation_writable(pid, sp.invitation_id, sid)) THEN
    RAISE EXCEPTION 'LOCK_CONFLICT: 当前轮次或方案不可写';
  END IF;
  IF p ? 'receipt' THEN
    SELECT * INTO reg FROM command_receipts WHERE project_id = pid AND command_type = 'quote_original'
      AND idempotency_key = proof->>'originalKey';
    IF FOUND THEN
      IF reg.payload_hash IS DISTINCT FROM p->>'originalHash' OR NOT EXISTS(
        SELECT FROM jsonb_array_elements(p#>'{receipt,documents}') d JOIN jsonb_array_elements(p->'documentLinks') l
          ON d->>'id' = l->>'documentId'
        WHERE reg.idempotency_key = sid::text || ':' || (d->>'sha256') AND reg.response_json#>>'{original,documentId}' = d->>'id'
          AND reg.response_json#>>'{original,sha256}' = d->>'sha256' AND l->'purposes' ? 'quote'
      ) THEN RAISE EXCEPTION 'LOCK_CONFLICT: 原表已登记但内容或文件不一致，请复用原登记'; END IF;
      status_text := 'registered';
    ELSIF NOT preview THEN RETURN '{"unregistered":true}'::jsonb; END IF;
  ELSIF preview OR EXISTS (
    SELECT 1 FROM command_receipts r WHERE r.project_id = pid AND r.command_type = 'quote_original'
      AND r.idempotency_key LIKE sid::text || ':%' AND r.response_json#>>'{original,documentId}' IN
        (SELECT d->>'documentId' FROM jsonb_array_elements(p->'documentLinks') d)
    UNION ALL SELECT 1 FROM agreement_reviews a JOIN proposal_versions base ON base.id = a.version_id
      WHERE base.proposal_id = sid AND base.id = (p->>'baseVersionId')::uuid AND a.sheet ? 'origins'
  ) THEN RETURN '{"unregistered":true}'::jsonb;
  END IF;
  BEGIN
    IF p ? 'receipt' THEN
      result := v2_cmd_publish_receipt(p, false);
    ELSE
      result := v2_cmd_publish_with_specs(p);
    END IF;
    IF result->>'versionId' IS NULL THEN RAISE EXCEPTION 'LOCK_CONFLICT: 缺少版本回执'; END IF;
    IF NOT coalesce((result->>'replayed')::boolean, false) THEN
      SELECT * INTO STRICT v FROM proposal_versions WHERE id = (result->>'versionId')::uuid AND proposal_id = sid;
      v_origin_root := CASE
        WHEN v.entry_revision > 1 AND v.record_change_reason = 'doc_supplement'
             AND NULLIF(p->>'primaryCorrespondenceId', '') IS NOT NULL
          THEN (p->>'primaryCorrespondenceId')::uuid
        ELSE v.primary_correspondence_id
      END;
      origins := v2_quote_document_origins(sid, v_origin_root,
         CASE WHEN v.entry_revision > 1 THEN (p->>'baseVersionId')::uuid ELSE v.previous_version_id END, p->'documentLinks');
      proof := proof || jsonb_build_object('previousVersionId', v.previous_version_id, 'triggerType', v.trigger_type,
        'recordChangeNote', v.record_change_note, 'documentOrigins', origins, 'snapshotFields',
        coalesce((SELECT sheet->'fields' FROM agreement_reviews WHERE version_id = v.id), '[]'::jsonb));
      INSERT INTO command_receipts(project_id, command_type, idempotency_key, payload_hash, response_json)
      VALUES(pid, 'quote_verified', result->>'versionId', p->>'payloadHash', proof);
    END IF;
    IF preview THEN RAISE SQLSTATE 'ZP002'; END IF;
  EXCEPTION WHEN SQLSTATE 'ZP002' THEN
    IF NOT preview OR result IS NULL THEN RAISE; END IF;
    IF coalesce((result->>'replayed')::boolean, false) THEN RETURN result; END IF;
    RETURN (result - 'versionId') || jsonb_build_object(
      'preview', true,
      'originalStatus', status_text,
      'documentOrigins', origins
    );
  END;
  RETURN result;
END $$;

-- ============================================================
-- 4) Historical read-only guards on 4 clarification write functions
-- ============================================================
CREATE OR REPLACE FUNCTION v2_cmd_clarification_action(p jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER AS $$
DECLARE
 pid uuid := (p->>'projectId')::uuid;
 iid uuid := (p->>'invitationId')::uuid;
 rid uuid := (p->>'requestId')::uuid;
 cid uuid := gen_random_uuid();
 op text := p->>'action';
 mode text := nullif(trim(p->>'channel'), '');
 msg text := nullif(trim(p->>'summary'), '');
 reply_decision text := coalesce(nullif(trim(p->>'decision'), ''), 'pending');
 idem text := p->>'idempotencyKey';
 inv rfq_invitations%ROWTYPE;
 prev command_receipts%ROWTYPE;
 src correspondence%ROWTYPE;
 issue clarifications%ROWTYPE;
 ids uuid[] := '{}';
 followup_ids uuid[] := '{}';
 x jsonb;
 docid uuid;
 doc_count int;
 verify_docs jsonb := coalesce(p->'documentIds', '[]'::jsonb);
 decision_entry jsonb;
 updates jsonb := p->'scopeUpdates';
 scope_result jsonb;
 result jsonb;
BEGIN
 SELECT * INTO inv FROM rfq_invitations WHERE id = iid AND project_id = pid FOR UPDATE;
 IF NOT FOUND OR nullif(trim(idem), '') IS NULL THEN RAISE EXCEPTION 'NOT_FOUND: 找不到询价'; END IF;
 SELECT * INTO prev FROM command_receipts WHERE project_id = pid AND command_type = 'clarify' AND idempotency_key = idem;
 IF FOUND THEN
   IF prev.payload_hash IS DISTINCT FROM p->>'payloadHash' THEN RAISE EXCEPTION 'IDEMPOTENCY_CONFLICT'; END IF;
   IF prev.response_json ? 'scopeUpdates' AND NOT EXISTS (
     SELECT FROM correspondence WHERE id = (prev.response_json->>'id')::uuid AND invitation_id = iid)
     THEN RAISE EXCEPTION 'LOCK_CONFLICT: 该变更函已撤销'; END IF;
   RETURN prev.response_json;
 END IF;
 IF NOT v2_check_invitation_writable(pid, iid) OR inv.lock_version IS DISTINCT FROM (p->>'expectedLockVersion')::int THEN
   RAISE EXCEPTION 'LOCK_CONFLICT: 询价已变更或锁定，请刷新';
 END IF;
 IF op IS NULL OR op NOT IN ('send', 'reply', 'end', 'undo', 'supplement', 'verify') THEN RAISE EXCEPTION 'INVALID_ACTION: 操作类型错误'; END IF;
 IF updates IS NOT NULL AND (op <> 'send' OR jsonb_typeof(updates) <> 'array') THEN
   RAISE EXCEPTION 'INVALID_ACTION: 仅实发时可指定范围更新数组';
 END IF;
 IF op IN ('reply', 'undo', 'supplement') THEN
   SELECT * INTO src FROM correspondence WHERE id = rid AND project_id = pid AND invitation_id = iid FOR UPDATE;
   IF NOT FOUND OR src.delivery_status NOT IN ('notified', 'received') OR
      (op <> 'undo' AND (src.direction <> 'outbound' OR (src.event_type <> 'clarification_out' AND NOT (src.event_type = 'scope_change' AND EXISTS (
        SELECT FROM command_receipts cr WHERE cr.project_id = pid AND cr.command_type = 'clarify'
          AND cr.response_json->>'id' = src.id::text AND cr.response_json ? 'scopeUpdates'))))) THEN
      RAISE EXCEPTION 'LOCK_CONFLICT: 请重新选择原澄清';
   END IF;
   -- Block mutating / replying / supplementing a historical-version-only clarification letter
   IF src.event_type = 'clarification_out'
      AND EXISTS (SELECT 1 FROM clarification_refs f WHERE f.correspondence_id = src.id AND f.ref_role = 'outbound_correspondence')
      AND NOT EXISTS (
        SELECT 1 FROM clarification_refs f JOIN clarifications q ON q.id = f.clarification_id
        WHERE f.correspondence_id = src.id AND f.ref_role = 'outbound_correspondence'
          AND v2_clarification_is_active_version(pid, iid, q.id, q.review_context)
      ) THEN
     RAISE EXCEPTION 'LOCK_CONFLICT: 该澄清关联的是历史版本，仅可只读回看，不能再登记答复、补件或撤销';
   END IF;
 END IF;
 IF op = 'undo' THEN
   IF src.event_type NOT IN ('clarification_in', 'clarification_out', 'scope_change')
     OR NOT EXISTS(SELECT 1 FROM command_receipts WHERE project_id = pid AND command_type = 'clarify'
       AND idempotency_key = src.idempotency_key AND response_json->>'id' = rid::text)
     OR EXISTS(SELECT 1 FROM correspondence WHERE (request_id = rid OR supplement_to = rid)
       AND (src.direction = 'inbound' OR event_type <> 'follow_up' OR direction = 'inbound'))
     OR EXISTS(SELECT 1 FROM proposal_versions WHERE primary_correspondence_id = rid OR request_id = rid OR based_on_scope_correspondence_id = rid)
     OR EXISTS(SELECT 1 FROM supplier_proposals WHERE invitation_id = iid AND draft_payload_json::text LIKE '%' || rid::text || '%')
     OR EXISTS(SELECT 1 FROM document_links dl JOIN document_links later ON later.document_id = dl.document_id
        WHERE dl.correspondence_id = rid AND later.id <> dl.id AND later.proposal_version_id IS NOT NULL)
     THEN RAISE EXCEPTION 'LOCK_CONFLICT: 这条记录已有后续引用或不支持撤销，请更正原记录'; END IF;

   IF src.event_type = 'scope_change' THEN
     IF inv.current_scope_correspondence_id IS DISTINCT FROM rid OR src.prev_scope_correspondence_id IS NULL
        OR EXISTS(SELECT FROM command_receipts cr WHERE cr.project_id = pid
          AND cr.command_type IN ('accept_list_change', 'revoke_list_change_accept')
          AND cr.response_json->>'scopeId' = rid::text)
        OR EXISTS(SELECT FROM correspondence WHERE prev_scope_correspondence_id = rid OR based_on_scope_id = rid
             OR (invitation_id = iid AND pending_scope_payload_json::text LIKE '%' || rid::text || '%'))
        OR NOT EXISTS(SELECT FROM command_receipts WHERE project_id = pid AND command_type = 'clarify'
          AND idempotency_key = src.idempotency_key AND response_json ? 'scopeUpdates')
       THEN RAISE EXCEPTION 'LOCK_CONFLICT: 已发范围有后续使用或已变化'; END IF;
     UPDATE rfq_invitations SET current_scope_correspondence_id = src.prev_scope_correspondence_id
       WHERE id = iid;
   END IF;
   IF src.direction = 'outbound' THEN
     SELECT coalesce(array_agg(id), '{}'::uuid[]) INTO followup_ids
       FROM correspondence
       WHERE project_id = pid AND invitation_id = iid AND (request_id = rid OR supplement_to = rid)
         AND event_type = 'follow_up' AND direction <> 'inbound';
     IF cardinality(followup_ids) > 0 AND EXISTS(
       SELECT 1 FROM document_links dl JOIN document_links later ON later.document_id = dl.document_id
       WHERE dl.correspondence_id = ANY(followup_ids) AND later.id <> dl.id AND later.proposal_version_id IS NOT NULL
     ) THEN
       RAISE EXCEPTION 'LOCK_CONFLICT: 补充附件已被报价版本引用，不支持撤销';
     END IF;
   END IF;

   FOR issue IN SELECT q.* FROM clarifications q JOIN clarification_refs f ON f.clarification_id = q.id
     WHERE f.correspondence_id = rid ORDER BY q.id FOR UPDATE OF q LOOP
     IF NOT v2_clarification_is_active_version(pid, iid, issue.id, issue.review_context) THEN
       RAISE EXCEPTION 'LOCK_CONFLICT: 历史版本关联的澄清记录仅可只读回看，不能撤销';
     END IF;
     IF (src.direction = 'inbound' AND EXISTS(SELECT FROM clarification_refs f
         WHERE f.clarification_id = issue.id AND f.ref_role = 'inbound_correspondence' AND f.correspondence_id <> rid))
       OR (src.direction = 'inbound' AND (issue.status <> 'replied_pending_verify' AND (issue.status <> 'resolved' OR issue.resolved_at IS DISTINCT FROM src.occurred_at)))
       OR (src.direction = 'outbound' AND issue.status <> 'sent')
       OR EXISTS(SELECT 1 FROM clarification_refs f WHERE f.clarification_id = issue.id AND f.id IS NOT NULL
           AND f.correspondence_id <> rid AND NOT (f.correspondence_id = ANY(followup_ids)) AND f._created_at > src._created_at)
     THEN RAISE EXCEPTION 'LOCK_CONFLICT: 原待办已有后续处理'; END IF;
     UPDATE clarifications SET status = CASE WHEN src.direction = 'inbound' THEN 'sent' ELSE 'open' END,
       resolved_at = NULL, resolved_by = NULL, resolution_note = NULL,
       outbound_summary = CASE WHEN src.direction = 'inbound' THEN outbound_summary ELSE NULL END,
       supplier_reply_summary = NULL, review_context = review_context - 'decision', lock_version = lock_version + 1 WHERE id = issue.id;
   END LOOP;

   IF cardinality(followup_ids) > 0 THEN
     DELETE FROM clarification_refs WHERE correspondence_id = ANY(followup_ids);
     DELETE FROM document_links WHERE correspondence_id = ANY(followup_ids);
     DELETE FROM correspondence WHERE id = ANY(followup_ids);
   END IF;
   DELETE FROM clarification_refs WHERE correspondence_id = rid;
   DELETE FROM document_links WHERE correspondence_id = rid;
   DELETE FROM correspondence WHERE id = rid;
   cid := rid;
 ELSE
   IF op = 'send' AND (inv.current_scope_correspondence_id IS NULL OR inv.status IN ('closed', 'declined')
      OR EXISTS(SELECT 1 FROM rfq_invitations WHERE predecessor_invitation_id = iid
         AND current_scope_correspondence_id IS NOT NULL AND status NOT IN ('draft', 'declined'))) THEN
     RAISE EXCEPTION 'LOCK_CONFLICT: 请在已发询价的当前轮次提出澄清';
   END IF;
   FOR x IN SELECT value FROM jsonb_array_elements(p->'issues') ORDER BY value->>'id' LOOP
     SELECT * INTO issue FROM clarifications WHERE id = (x->>'id')::uuid AND project_id = pid
       AND invitation_id = iid AND (scope_kind = 'supplier' OR op IN ('end', 'verify')) AND lock_version = (x->>'lockVersion')::int FOR UPDATE;
     IF NOT FOUND OR issue.id = ANY(ids) OR (op <> 'supplement' AND issue.status IN ('resolved', 'accepted_deviation'))
       OR (op = 'send' AND issue.status <> 'open')
       OR (op = 'reply' AND issue.status NOT IN ('sent', 'replied_pending_verify'))
       OR (op IN ('reply', 'supplement') AND NOT EXISTS(
         SELECT 1 FROM clarification_refs WHERE clarification_id = issue.id AND ref_role = 'outbound_correspondence' AND correspondence_id = rid))
       THEN RAISE EXCEPTION 'LOCK_CONFLICT: 待办已变化或不属于本次澄清'; END IF;
     IF NOT v2_clarification_is_active_version(pid, iid, issue.id, issue.review_context) THEN
       RAISE EXCEPTION 'LOCK_CONFLICT: 历史版本的待办仅可只读回看，不能再发起澄清、登记答复或修改';
     END IF;
     ids := array_append(ids, issue.id);
   END LOOP;
   IF op = 'verify' THEN
     IF cardinality(ids) = 0 OR msg IS NULL OR coalesce(p->>'decision', '') NOT IN ('satisfied', 'accepted', 'mistake', 'revise')
       THEN RAISE EXCEPTION 'INVALID_REASON: 请写明依据及处理结果'; END IF;
     IF mode IS NOT NULL AND mode NOT IN ('phone', 'wechat', 'letter') THEN
       RAISE EXCEPTION 'INVALID_CHANNEL: 核实渠道无效';
     END IF;
     FOR docid IN SELECT DISTINCT value::uuid FROM jsonb_array_elements_text(verify_docs) LOOP
       IF NOT EXISTS(SELECT 1 FROM documents WHERE id = docid AND project_id = pid AND doc_scope = 'project'
          AND (supplier_id IS NULL OR supplier_id = inv.supplier_id)
          AND coalesce(nullif(trim(storage_path), ''), nullif(trim(file_url), '')) IS NOT NULL)
          THEN RAISE EXCEPTION 'INVALID_ATTACHMENT: 请核对核实凭证所属厂家与项目'; END IF;
       INSERT INTO document_links(project_id, document_id, clarification_id, link_purposes_json)
       SELECT pid, docid, k, '["clarification_verify"]'::jsonb FROM unnest(ids) k;
     END LOOP;
     cid := ids[1];
     decision_entry := jsonb_build_object(
       'by', p->>'actorId', 'byName', p->>'actorName', 'at', current_timestamp,
       'note', msg, 'decision', p->>'decision'
     );
     IF mode IS NOT NULL THEN
       decision_entry := decision_entry || jsonb_build_object('channel', mode);
     END IF;
     IF jsonb_array_length(verify_docs) > 0 THEN
       decision_entry := decision_entry || jsonb_build_object('documentIds', verify_docs);
     END IF;
     UPDATE clarifications SET status = CASE p->>'decision' WHEN 'revise' THEN 'open' WHEN 'accepted' THEN 'accepted_deviation' ELSE 'resolved' END,
       resolved_at = CASE WHEN p->>'decision' <> 'revise' THEN current_timestamp END,
       resolved_by = CASE WHEN p->>'decision' <> 'revise' THEN p->>'actorId' END,
       review_context = coalesce(review_context, '{}') || jsonb_build_object('decision', p->>'decision',
         'decisions', coalesce(review_context->'decisions', '[]') || jsonb_build_array(decision_entry)),
       resolution_note = msg, lock_version = lock_version + 1 WHERE id = ANY(ids);
   ELSIF op = 'end' THEN
     IF cardinality(ids) <> 1 OR msg IS NULL THEN RAISE EXCEPTION 'INVALID_REASON: 请写明结束理由'; END IF;
     cid := ids[1];
     UPDATE clarifications SET status = 'resolved', resolution_note = '手动结束 · ' || msg,
       resolved_by = p->>'actorId', resolved_at = current_timestamp, lock_version = lock_version + 1 WHERE id = cid;
   ELSE
     doc_count := coalesce(jsonb_array_length(p->'documentIds'), 0);
     IF mode IS NULL OR mode NOT IN ('phone', 'wechat', 'letter')
        OR (mode = 'letter' AND doc_count = 0)
        OR (mode = 'phone' AND msg IS NULL)
        OR (mode = 'wechat' AND msg IS NULL AND doc_count = 0)
       THEN RAISE EXCEPTION 'INVALID_CHANNEL: 电话沟通必须填写要点（附件选填），微信请填写要点或上传附件，正式发函必须上传实际文件'; END IF;
     IF op = 'reply' AND reply_decision NOT IN ('pending', 'satisfied')
       THEN RAISE EXCEPTION 'INVALID_ACTION: 澄清回复结论无效'; END IF;
     IF op = 'reply' AND cardinality(ids) = 0 AND EXISTS(SELECT 1 FROM clarification_refs WHERE correspondence_id = rid AND ref_role = 'outbound_correspondence')
       THEN RAISE EXCEPTION 'LOCK_CONFLICT: 请选择本次办结的待办'; END IF;

     IF updates IS NOT NULL AND jsonb_array_length(updates) > 0 THEN
       IF EXISTS(SELECT FROM correspondence WHERE invitation_id = iid AND idempotency_key = idem)
         OR EXISTS(SELECT FROM command_receipts WHERE project_id = pid AND command_type = 'confirm_scope_change' AND idempotency_key = idem)
         THEN RAISE EXCEPTION 'IDEMPOTENCY_CONFLICT'; END IF;
       PERFORM pi.id FROM project_items pi JOIN jsonb_array_elements(updates) u
         ON pi.id = (u->>'projectItemId')::uuid WHERE pi.project_id = pid ORDER BY pi.id FOR SHARE OF pi NOWAIT;
       IF (SELECT count(DISTINCT pi.id)
           FROM jsonb_array_elements(updates) u
           JOIN scope_items si ON si.correspondence_id = inv.current_scope_correspondence_id
             AND si.project_item_id = (u->>'projectItemId')::uuid AND si.invitation_id = iid
           JOIN project_items pi ON pi.id = si.project_item_id AND pi.project_id = pid
             AND pi.status = 'active' AND pi.current_revision_id = (u->>'itemRequirementRevisionId')::uuid
           WHERE (u - ARRAY['projectItemId', 'itemRequirementRevisionId', 'inquiryQuantity']) = '{}'
             AND (NOT (u ? 'inquiryQuantity') OR (jsonb_typeof(u->'inquiryQuantity') = 'string'
             AND nullif(btrim(u->>'inquiryQuantity'), '') IS NOT NULL))) <> jsonb_array_length(updates)
         THEN RAISE EXCEPTION 'LOCK_CONFLICT: 请核对本厂已询设备、修订及询价数量'; END IF;
       scope_result := v2_cmd_confirm_scope_change(jsonb_build_object(
         'projectId', pid, 'invitationId', iid, 'expectedLockVersion', inv.lock_version,
         'expectedPrevScopeId', inv.current_scope_correspondence_id, 'mergedClarification', true, 'upsertItems', updates,
         'summary', coalesce(msg, '我方发出澄清及范围变更'), 'channel', mode, 'actorName', p->>'actorName',
         'idempotencyKey', idem, 'payloadHash', p->>'payloadHash'));
       cid := (scope_result->>'correspondenceId')::uuid;
       IF (scope_result->>'replayed')::boolean THEN RAISE EXCEPTION 'IDEMPOTENCY_CONFLICT'; END IF;
     ELSE
       INSERT INTO correspondence(id, project_id, invitation_id, direction, event_type, delivery_status, occurred_at,
         channel, actor_name, summary, request_id, idempotency_key, payload_hash)
       VALUES(cid, pid, iid, CASE op WHEN 'send' THEN 'outbound' WHEN 'reply' THEN 'inbound' ELSE 'internal_note' END,
         CASE op WHEN 'send' THEN 'clarification_out' WHEN 'reply' THEN 'clarification_in' ELSE 'follow_up' END,
         CASE WHEN op = 'reply' THEN 'received' ELSE 'notified' END, current_timestamp, mode, p->>'actorName',
         coalesce(msg, CASE op WHEN 'send' THEN '我方提出澄清' WHEN 'reply' THEN '厂家答复' ELSE '补充沟通凭证' END),
         CASE WHEN op <> 'send' THEN rid END, idem, p->>'payloadHash');
     END IF;
     FOR docid IN SELECT DISTINCT value::uuid FROM jsonb_array_elements_text(coalesce(p->'documentIds', '[]'::jsonb)) LOOP
       IF NOT EXISTS(SELECT 1 FROM documents WHERE id = docid AND project_id = pid AND doc_scope = 'project'
          AND (supplier_id IS NULL OR supplier_id = inv.supplier_id)
          AND coalesce(nullif(trim(storage_path), ''), nullif(trim(file_url), '')) IS NOT NULL)
          THEN RAISE EXCEPTION 'INVALID_ATTACHMENT: 请核对文件类型、所属厂家与项目'; END IF;
       INSERT INTO document_links(project_id, document_id, correspondence_id, link_purposes_json)
          VALUES(pid, docid, cid, '["clarification_letter"]'::jsonb);
     END LOOP;
     IF op = 'send' THEN
       FOR x IN SELECT value FROM jsonb_array_elements(coalesce(p->'newQuestions', '[]'::jsonb)) LOOP
         IF nullif(trim(x#>>'{}'), '') IS NULL THEN RAISE EXCEPTION 'INVALID_QUESTION: 问题不能为空'; END IF;
         INSERT INTO clarifications(project_id, invitation_id, issue_type, question, status, owner_user_id, owner_name)
           VALUES(pid, iid, 'technical', x#>>'{}', 'open', p->>'actorId', p->>'actorName') RETURNING * INTO issue;
         ids := array_append(ids, issue.id);
       END LOOP;
       UPDATE clarifications SET status = 'sent', outbound_summary = msg, lock_version = lock_version + 1 WHERE id = ANY(ids);
     ELSIF op = 'reply' AND reply_decision = 'pending' THEN
       UPDATE clarifications SET status = 'replied_pending_verify', supplier_reply_summary = msg,
         resolution_note = NULL, resolved_at = NULL, resolved_by = NULL, lock_version = lock_version + 1 WHERE id = ANY(ids);
     ELSIF op = 'reply' AND reply_decision = 'satisfied' THEN
       UPDATE clarifications SET status = 'resolved', supplier_reply_summary = msg,
         review_context = CASE WHEN review_context ? 'issueKey' THEN review_context || jsonb_build_object('decision', 'satisfied') ELSE review_context END,
         resolution_note = coalesce(msg, '按本次回件办结'), resolved_at = current_timestamp, resolved_by = p->>'actorId',
         lock_version = lock_version + 1 WHERE id = ANY(ids);
     END IF;
     IF op IN ('send', 'reply') THEN
       INSERT INTO clarification_refs(project_id, invitation_id, clarification_id, ref_role, correspondence_id)
       SELECT pid, iid, k, CASE WHEN op = 'send' THEN 'outbound_correspondence' ELSE 'inbound_correspondence' END, cid FROM unnest(ids) k;
     END IF;
   END IF;
 END IF;
 result := jsonb_build_object('id', cid);
 IF scope_result IS NULL THEN
   UPDATE rfq_invitations SET lock_version = lock_version + 1 WHERE id = iid;
 ELSE
   result := result || jsonb_build_object('scopeUpdates', updates);
 END IF;
 INSERT INTO command_receipts(project_id, command_type, idempotency_key, payload_hash, response_json)
 VALUES(pid, 'clarify', idem, p->>'payloadHash', result);
 RETURN result;
END $$;

CREATE OR REPLACE FUNCTION v2_cmd_agreement_review(p jsonb)
RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER AS $$
DECLARE
  pid uuid := (p->>'projectId')::uuid;
  iid uuid := (p->>'invitationId')::uuid;
  vid uuid := NULLIF(p->>'versionId', '')::uuid;
  lid uuid := NULLIF(p->>'lineId', '')::uuid;
  idem text := p->>'idempotencyKey';
  op text := p->>'action';
  ctx jsonb := p->'context';
  inv rfq_invitations%ROWTYPE;
  prev command_receipts%ROWTYPE;
  old_task clarifications%ROWTYPE;
  item jsonb := p->'field';
  pin jsonb;
  data jsonb;
  old_field jsonb;
  idx int;
  task uuid;
  result jsonb;
  suggestion text := COALESCE(p->>'suggestionId', ctx->>'suggestionId');
  scope_kind text := COALESCE(NULLIF(TRIM(p->>'scopeKind'), ''), 'supplier');
  v_issue_type text;
  target_lids uuid[] := '{}';
  ctx_item_ids uuid[] := '{}';
  elem text;
  resolved_item_ids jsonb;
  resolved_item_codes jsonb;
  resolved_proposal_id uuid;
  final_ctx jsonb;
  edit_q text;
  edit_scope text;
  edit_kind text;
  edit_blocking boolean;
  is_list_requote boolean := false;
BEGIN
  SELECT * INTO inv FROM rfq_invitations WHERE id = iid AND project_id = pid FOR UPDATE;
  IF NOT FOUND OR NULLIF(TRIM(idem), '') IS NULL THEN RAISE EXCEPTION 'NOT_FOUND: 找不到询价'; END IF;
  SELECT * INTO prev FROM command_receipts WHERE project_id = pid AND command_type = 'agreement_review' AND idempotency_key = idem;
  IF FOUND THEN
    IF prev.payload_hash IS DISTINCT FROM p->>'payloadHash' THEN RAISE EXCEPTION 'IDEMPOTENCY_CONFLICT'; END IF;
    RETURN prev.response_json;
  END IF;
  IF scope_kind NOT IN ('supplier', 'design_institute', 'internal_decision') THEN
    RAISE EXCEPTION 'INVALID_ACTION: 待办归属无效';
  END IF;
  IF op = 'task' THEN
    IF lid IS NOT NULL THEN target_lids := array_append(target_lids, lid); END IF;
    IF ctx ? 'lineIds' AND jsonb_typeof(ctx->'lineIds') = 'array' THEN
      FOR elem IN SELECT DISTINCT value FROM jsonb_array_elements_text(ctx->'lineIds') WHERE NULLIF(TRIM(value), '') IS NOT NULL LOOP
        IF NOT (elem::uuid = ANY(target_lids)) THEN
          target_lids := array_append(target_lids, elem::uuid);
        END IF;
      END LOOP;
    END IF;
    IF lid IS NULL AND cardinality(target_lids) > 0 THEN lid := target_lids[1]; END IF;
    IF ctx ? 'itemIds' AND jsonb_typeof(ctx->'itemIds') = 'array' THEN
      FOR elem IN SELECT DISTINCT value FROM jsonb_array_elements_text(ctx->'itemIds') WHERE NULLIF(TRIM(value), '') IS NOT NULL LOOP
        IF elem ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
           AND NOT (elem::uuid = ANY(ctx_item_ids)) THEN
          ctx_item_ids := array_append(ctx_item_ids, elem::uuid);
        END IF;
      END LOOP;
    END IF;
  END IF;
  IF NOT v2_check_invitation_writable(pid, iid)
     OR inv.lock_version IS DISTINCT FROM (p->>'expectedLockVersion')::int
     OR v2_has_newer_issued_round(iid)
     OR (vid IS NULL AND (op NOT IN ('task', 'edit_task') OR lid IS NOT NULL OR cardinality(target_lids) > 0))
     OR (vid IS NOT NULL AND NOT EXISTS(SELECT 1 FROM supplier_proposals WHERE latest_version_id = vid AND invitation_id = iid AND status = 'active'))
     OR (lid IS NOT NULL AND NOT EXISTS(SELECT 1 FROM quote_lines WHERE id = lid AND proposal_version_id = vid))
     OR (cardinality(target_lids) > 0 AND (
       SELECT count(*) FROM quote_lines WHERE proposal_version_id = vid AND id = ANY(target_lids)
     ) <> cardinality(target_lids))
  THEN RAISE EXCEPTION 'LOCK_CONFLICT: 请在当前轮最新报价操作，或刷新后再试'; END IF;

  FOR pin IN SELECT value FROM jsonb_array_elements(COALESCE(ctx->'pins', item->'pins', '[]')) LOOP
    IF NOT EXISTS(
      SELECT 1 FROM document_links dl
      LEFT JOIN correspondence c ON c.id = dl.correspondence_id
      LEFT JOIN review_previews rp ON rp.document_id = dl.document_id
      WHERE dl.document_id = (pin->>'documentId')::uuid AND dl.project_id = pid
        AND (dl.proposal_version_id = vid OR (c.invitation_id = iid AND c.delivery_status <> 'cancelled'
          AND (c.target_proposal_id IS NULL OR EXISTS(SELECT FROM proposal_versions pv WHERE pv.id = vid AND pv.proposal_id = c.target_proposal_id))))
        AND (pin->>'page')::int BETWEEN 1 AND COALESCE(rp.page_count, 100000)
    ) THEN RAISE EXCEPTION 'INVALID_ATTACHMENT: 请核对原件和页码'; END IF;
  END LOOP;

  IF suggestion IS NOT NULL AND EXISTS(
    SELECT 1 FROM clarifications WHERE invitation_id = iid
      AND review_context->>'versionId' = vid::text AND review_context->>'lineId' = lid::text
      AND review_context->>'suggestionId' = suggestion
  ) THEN RAISE EXCEPTION 'LOCK_CONFLICT: 这条建议已转为待办'; END IF;

  IF op = 'edit_task' THEN
    edit_q := NULLIF(TRIM(p->>'question'), '');
    IF edit_q IS NULL OR NULLIF(TRIM(p->>'taskId'), '') IS NULL THEN
      RAISE EXCEPTION 'INVALID_QUESTION: 请填写偏差说明';
    END IF;
    SELECT * INTO old_task FROM clarifications
      WHERE id = (p->>'taskId')::uuid AND project_id = pid AND invitation_id = iid FOR UPDATE;
    IF NOT FOUND OR old_task.lock_version IS DISTINCT FROM (p->>'expectedTaskLockVersion')::int THEN
      RAISE EXCEPTION 'LOCK_CONFLICT: 待办已变更，请刷新后再试';
    END IF;
    IF NOT v2_clarification_is_active_version(pid, iid, old_task.id, old_task.review_context) THEN
      RAISE EXCEPTION 'LOCK_CONFLICT: 历史版本的待办仅可只读回看，不可编辑';
    END IF;
    IF old_task.status <> 'open' THEN
      RAISE EXCEPTION 'LOCK_CONFLICT: 该偏差已进入澄清流程或已办结，请先撤销澄清再修改';
    END IF;
    edit_scope := COALESCE(NULLIF(TRIM(p->>'scopeKind'), ''), old_task.scope_kind);
    IF edit_scope NOT IN ('supplier', 'design_institute', 'internal_decision') THEN
      RAISE EXCEPTION 'INVALID_ACTION: 待办归属无效';
    END IF;
    IF edit_scope <> 'supplier' THEN
      edit_kind := 'internal';
    ELSE
      edit_kind := COALESCE(NULLIF(TRIM(p->>'kind'), ''), old_task.review_context->>'kind', 'clarify');
      IF edit_kind NOT IN ('deviation', 'clarify', 'internal') THEN
        RAISE EXCEPTION 'INVALID_ACTION: 偏差性质无效';
      END IF;
      IF edit_kind = 'internal' THEN edit_kind := 'clarify'; END IF;
    END IF;
    IF p ? 'blocking' AND jsonb_typeof(p->'blocking') = 'boolean' THEN
      edit_blocking := (p->>'blocking')::boolean;
    ELSE
      edit_blocking := COALESCE((old_task.review_context->>'blocking')::boolean, false);
    END IF;

    v_issue_type := CASE edit_scope
      WHEN 'design_institute' THEN 'design_verify'
      WHEN 'internal_decision' THEN 'owner_decision'
      ELSE CASE WHEN old_task.issue_type IN ('design_verify', 'owner_decision') THEN 'technical' ELSE old_task.issue_type END
    END;
    final_ctx := COALESCE(old_task.review_context, '{}'::jsonb)
      || jsonb_build_object(
        'kind', edit_kind,
        'blocking', edit_blocking,
        'editHistory', COALESCE(old_task.review_context->'editHistory', '[]'::jsonb) || jsonb_build_array(
          jsonb_build_object(
            'question', old_task.question,
            'scopeKind', old_task.scope_kind,
            'kind', old_task.review_context->>'kind',
            'blocking', old_task.review_context->'blocking',
            'at', current_timestamp,
            'by', p->>'actorName'
          )
        )
      );
    IF final_ctx ? 'title' THEN
      final_ctx := final_ctx || jsonb_build_object('title', left(edit_q, 120));
    END IF;
    UPDATE clarifications
      SET question = edit_q,
          scope_kind = edit_scope,
          issue_type = v_issue_type,
          review_context = final_ctx,
          lock_version = lock_version + 1
      WHERE id = old_task.id;
    task := old_task.id;

  ELSIF op = 'task' THEN
    IF NULLIF(TRIM(p->>'question'), '') IS NULL OR ctx->>'versionId' IS DISTINCT FROM COALESCE(vid::text, '')
       OR (cardinality(target_lids) = 0 AND NULLIF(ctx->>'lineId', '') IS NOT NULL)
       OR (cardinality(target_lids) > 0 AND NULLIF(ctx->>'lineId', '') IS NOT NULL AND NULLIF(ctx->>'lineId', '')::uuid <> lid) THEN
       RAISE EXCEPTION 'INVALID_QUESTION';
    END IF;
    is_list_requote := scope_kind = 'supplier' AND COALESCE((ctx->>'listChangeRequote')::boolean, false);
    IF is_list_requote AND EXISTS (
      SELECT 1 FROM clarifications c
      WHERE c.project_id = pid
        AND c.invitation_id = iid
        AND c.status = 'open'
        AND COALESCE(c.review_context->>'listChangeRequote', 'false') = 'true'
        AND v2_clarification_is_active_version(pid, iid, c.id, c.review_context)
        AND (vid IS NULL OR NULLIF(c.review_context->>'versionId', '') IS NULL OR c.review_context->>'versionId' = vid::text)
    ) THEN
      RAISE EXCEPTION 'LOCK_CONFLICT: 清单变更重报事项已在待澄清列表中，请直接勾选发出';
    END IF;
    v_issue_type := CASE
      WHEN scope_kind = 'design_institute' THEN 'design_verify'
      WHEN scope_kind = 'internal_decision' THEN 'owner_decision'
      WHEN is_list_requote THEN 'scope_gap'
      ELSE 'technical'
    END;
    final_ctx := ctx;
    IF vid IS NOT NULL THEN
      SELECT proposal_id INTO resolved_proposal_id FROM proposal_versions WHERE id = vid;
      IF resolved_proposal_id IS NOT NULL AND NOT (final_ctx ? 'proposalId') THEN
        final_ctx := final_ctx || jsonb_build_object('proposalId', resolved_proposal_id::text);
      END IF;
    END IF;
    IF scope_kind <> 'supplier' THEN
      final_ctx := final_ctx || jsonb_build_object(
        'kind', 'internal',
        'blocking', CASE WHEN ctx ? 'blocking' AND jsonb_typeof(ctx->'blocking') = 'boolean' THEN (ctx->>'blocking')::boolean ELSE false END
      );
    ELSE
      IF NOT (final_ctx ? 'blocking') OR jsonb_typeof(final_ctx->'blocking') <> 'boolean' THEN
        final_ctx := final_ctx || jsonb_build_object('blocking', true);
      END IF;
      IF NOT (final_ctx ? 'kind') THEN
        final_ctx := final_ctx || jsonb_build_object('kind', 'clarify');
      END IF;
    END IF;
    IF cardinality(target_lids) > 0 THEN
      SELECT COALESCE(jsonb_agg(DISTINCT qli.project_item_id), '[]'::jsonb),
             COALESCE(jsonb_agg(DISTINCT pi.item_code) FILTER (WHERE pi.item_code IS NOT NULL), '[]'::jsonb)
      INTO resolved_item_ids, resolved_item_codes
      FROM quote_line_items qli
      LEFT JOIN project_items pi ON pi.id = qli.project_item_id AND pi.project_id = pid
      WHERE qli.quote_line_id = ANY(target_lids);
      final_ctx := final_ctx || jsonb_build_object(
        'lineId', lid::text,
        'lineIds', to_jsonb(target_lids),
        'itemIds', resolved_item_ids,
        'itemCodes', resolved_item_codes
      );
    ELSIF cardinality(ctx_item_ids) > 0 THEN
      SELECT COALESCE(jsonb_agg(DISTINCT pi.id), '[]'::jsonb),
             COALESCE(jsonb_agg(DISTINCT pi.item_code) FILTER (WHERE pi.item_code IS NOT NULL), '[]'::jsonb)
      INTO resolved_item_ids, resolved_item_codes
      FROM project_items pi
      WHERE pi.project_id = pid AND pi.id = ANY(ctx_item_ids);
      final_ctx := final_ctx || jsonb_build_object(
        'itemIds', resolved_item_ids,
        'itemCodes', resolved_item_codes
      );
    END IF;
    INSERT INTO clarifications(project_id, invitation_id, scope_kind, issue_type, question, status, owner_user_id, owner_name, source_document_id, source_page_ref, review_context)
      VALUES(pid, iid, scope_kind, v_issue_type, p->>'question', 'open', p->>'actorId', p->>'actorName',
        (final_ctx#>>'{pins,0,documentId}')::uuid,
        CASE WHEN final_ctx#>>'{pins,0,page}' IS NOT NULL THEN 'P.' || (final_ctx#>>'{pins,0,page}') ELSE NULL END,
        final_ctx) RETURNING id INTO task;
    IF vid IS NOT NULL THEN
      INSERT INTO clarification_refs(project_id, invitation_id, clarification_id, ref_role, proposal_version_id)
        VALUES(pid, iid, task, 'raised_on_version', vid);
    END IF;
    IF cardinality(target_lids) > 0 THEN
      INSERT INTO clarification_refs(project_id, invitation_id, clarification_id, ref_role, project_item_id)
      SELECT DISTINCT pid, iid, task, 'target_item', project_item_id FROM quote_line_items WHERE quote_line_id = ANY(target_lids);
    ELSIF cardinality(ctx_item_ids) > 0 THEN
      INSERT INTO clarification_refs(project_id, invitation_id, clarification_id, ref_role, project_item_id)
      SELECT DISTINCT pid, iid, task, 'target_item', pi.id FROM project_items pi WHERE pi.project_id = pid AND pi.id = ANY(ctx_item_ids);
    END IF;

  ELSIF op IN ('save', 'dismiss') THEN
    INSERT INTO agreement_reviews(project_id, version_id) VALUES(pid, vid) ON CONFLICT(version_id) DO NOTHING;
    SELECT sheet INTO data FROM agreement_reviews WHERE version_id = vid FOR UPDATE;
    IF op = 'save' THEN
      IF NULLIF(item->>'lineId', '') IS DISTINCT FROM lid::text OR (lid IS NULL AND item->>'group' IS DISTINCT FROM 'line')
         OR (item ? 'quoteSection' AND (lid IS NOT NULL OR item->>'quoteSection' NOT IN ('commercial', 'technical')))
      THEN RAISE EXCEPTION 'INVALID_FIELD'; END IF;
      SELECT ord - 1, value INTO idx, old_field FROM jsonb_array_elements(data->'fields') WITH ORDINALITY a(value, ord)
        WHERE value->>'id' = item->>'id' AND value->>'lineId' = item->>'lineId';
      IF NOT FOUND THEN
        IF item->>'id' IN ('legacy-tech', 'legacy-supply', 'legacy-model', 'legacy-parts') THEN
          SELECT item || jsonb_build_object('history', jsonb_build_array(jsonb_build_object(
            'value', COALESCE(NULLIF(CASE item->>'id' WHEN 'legacy-tech' THEN l.tech_note
              WHEN 'legacy-supply' THEN l.condition_note WHEN 'legacy-model' THEN l.supplier_spec_text END, ''), '未写明'),
            'pins', '[]'::jsonb, 'at', current_timestamp, 'by', p->>'actorName'))) INTO item
          FROM quote_lines l WHERE l.id = lid AND l.proposal_version_id = vid;
          IF NOT FOUND THEN RAISE EXCEPTION 'INVALID_FIELD'; END IF;
        END IF;
        data := jsonb_set(data, '{fields}', COALESCE(data->'fields', '[]'::jsonb) || item);
      ELSE
        item := item || jsonb_build_object('history', COALESCE(old_field->'history', '[]') || jsonb_build_object(
          'value', old_field->>'value', 'pins', old_field->'pins', 'at', current_timestamp, 'by', p->>'actorName'));
        data := jsonb_set(data, ARRAY['fields', idx::text], item);
      END IF;
    ELSE
      IF COALESCE(data->'dismissed', '[]') ? (lid::text || ':' || suggestion) THEN
        data := jsonb_set(data, '{dismissed}', (data->'dismissed') - (lid::text || ':' || suggestion));
      ELSE
        data := jsonb_set(data, '{dismissed}', COALESCE(data->'dismissed', '[]') || jsonb_build_array(lid::text || ':' || suggestion));
      END IF;
    END IF;
    UPDATE agreement_reviews SET sheet = data WHERE version_id = vid;
  ELSE
    RAISE EXCEPTION 'INVALID_ACTION';
  END IF;

  UPDATE rfq_invitations SET lock_version = lock_version + 1 WHERE id = iid;
  result := jsonb_build_object('id', COALESCE(task, vid));
  INSERT INTO command_receipts(project_id, command_type, idempotency_key, payload_hash, response_json)
  VALUES(pid, 'agreement_review', idem, p->>'payloadHash', result);
  RETURN result;
END $$;

CREATE OR REPLACE FUNCTION v2_cmd_notice(p jsonb) RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER AS $$
DECLARE
  pid uuid := (p->>'projectId')::uuid;
  iid uuid := (p->>'invitationId')::uuid;
  op text := p->>'action';
  inv rfq_invitations%ROWTYPE;
  target_q clarifications%ROWTYPE;
  msg text := NULLIF(TRIM(p->>'note'), '');
  idem text := NULLIF(p->>'idempotencyKey', '');
  receipt record;
  cid uuid;
  result jsonb;
BEGIN
  SELECT * INTO inv FROM rfq_invitations WHERE project_id = pid AND id = iid FOR UPDATE;
  IF NOT FOUND OR idem IS NULL THEN RAISE EXCEPTION 'LOCK_CONFLICT: 请核对询价'; END IF;
  SELECT * INTO receipt FROM command_receipts WHERE project_id = pid AND command_type = 'notice' AND idempotency_key = idem;
  IF FOUND THEN
    IF receipt.payload_hash <> p->>'payloadHash' THEN RAISE EXCEPTION 'IDEMPOTENCY_CONFLICT'; END IF;
    RETURN receipt.response_json;
  END IF;
  IF inv.lock_version IS DISTINCT FROM (p->>'expectedLockVersion')::int THEN
    RAISE EXCEPTION 'LOCK_CONFLICT: 询价已变化';
  END IF;
  IF NOT v2_check_invitation_writable(pid, iid) THEN
    RAISE EXCEPTION 'LOCK_CONFLICT: 当前询价不可操作（已锁定、已结束、已淘汰或已换轮）';
  END IF;

  IF op = 'issueQuestion' THEN
    IF inv.status IN ('closed', 'declined') OR inv.current_scope_correspondence_id IS NULL OR v2_has_newer_issued_round(iid) THEN
      RAISE EXCEPTION 'LOCK_CONFLICT: 询价已过时，请回到当前轮次';
    END IF;
    SELECT * INTO target_q FROM clarifications
    WHERE project_id = pid AND invitation_id = iid AND id = (p->>'targetId')::uuid FOR UPDATE;
    IF NOT FOUND OR target_q.scope_kind <> 'supplier' OR target_q.status <> 'open'
       OR target_q.lock_version IS DISTINCT FROM (p->>'targetLock')::int THEN
      RAISE EXCEPTION 'LOCK_CONFLICT: 问题已变化';
    END IF;
    IF NOT v2_clarification_is_active_version(pid, iid, target_q.id, target_q.review_context) THEN
      RAISE EXCEPTION 'LOCK_CONFLICT: 历史版本的待办仅可只读回看，不能发起澄清';
    END IF;
    UPDATE clarifications SET status = 'sent', lock_version = lock_version + 1
    WHERE id = target_q.id RETURNING question INTO msg;
    INSERT INTO correspondence(project_id, invitation_id, direction, event_type, delivery_status, occurred_at, actor_name, summary, detail_note)
    VALUES(pid, iid, 'outbound', 'clarification_out', 'notified', now(), p->>'actorName', '发出澄清函', msg)
    RETURNING id INTO cid;
    INSERT INTO clarification_refs(project_id, invitation_id, clarification_id, ref_role, correspondence_id)
    VALUES(pid, iid, target_q.id, 'outbound_correspondence', cid);
  ELSIF op = 'discard' THEN
    UPDATE correspondence SET delivery_status = 'cancelled'
    WHERE project_id = pid AND invitation_id = iid AND id = (p->>'targetId')::uuid AND delivery_status = 'pending_notify';
    IF NOT FOUND THEN RAISE EXCEPTION 'LOCK_CONFLICT: 草稿已变化'; END IF;
    UPDATE rfq_invitations
    SET status = CASE WHEN current_scope_correspondence_id IS NULL THEN 'declined' ELSE status END,
        lock_version = lock_version + 1
    WHERE id = iid;
    cid := (p->>'targetId')::uuid;
  ELSIF op IN ('stop', 'withdraw', 'clarification') AND msg IS NOT NULL THEN
    IF op = 'clarification' THEN
      SELECT * INTO target_q FROM clarifications
      WHERE project_id = pid AND invitation_id = iid AND id = (p->>'targetId')::uuid FOR UPDATE;
      IF NOT FOUND OR target_q.status <> 'sent' OR target_q.lock_version IS DISTINCT FROM (p->>'targetLock')::int THEN
        RAISE EXCEPTION 'LOCK_CONFLICT: 澄清状态已变化';
      END IF;
      IF NOT v2_clarification_is_active_version(pid, iid, target_q.id, target_q.review_context) THEN
        RAISE EXCEPTION 'LOCK_CONFLICT: 历史版本的待办仅可只读回看，不能撤回澄清';
      END IF;
      UPDATE clarifications
      SET status = 'resolved', resolution_note = '已撤回，通知：' || msg,
          resolved_at = now(), resolved_by = p->>'actorId', lock_version = lock_version + 1
      WHERE id = target_q.id;
    ELSE
      IF inv.current_scope_correspondence_id IS NULL OR inv.status IN ('closed', 'declined') THEN
        RAISE EXCEPTION 'LOCK_CONFLICT: 没有有效发函';
      END IF;
      UPDATE rfq_invitations
      SET status = CASE WHEN op = 'stop' THEN 'closed' ELSE 'declined' END,
          lock_version = lock_version + 1
      WHERE id = iid;
    END IF;
    INSERT INTO correspondence(project_id, invitation_id, direction, event_type, delivery_status, occurred_at, actor_name, summary, detail_note)
    VALUES(pid, iid, 'outbound', 'follow_up', 'notified', COALESCE((p->>'occurredAt')::timestamptz, now()), p->>'actorName',
      CASE op WHEN 'stop' THEN '停询通知' WHEN 'withdraw' THEN '撤回本轮询价' ELSE '撤回澄清' END, msg)
    RETURNING id INTO cid;
    IF op = 'clarification' THEN
      INSERT INTO clarification_refs(project_id, invitation_id, clarification_id, ref_role, correspondence_id)
      VALUES(pid, iid, target_q.id, 'outbound_correspondence', cid);
    END IF;
  ELSE
    RAISE EXCEPTION 'LOCK_CONFLICT: 请登记实际通知内容';
  END IF;

  result := jsonb_build_object('ok', true, 'id', cid);
  INSERT INTO command_receipts(project_id, command_type, idempotency_key, payload_hash, response_json)
  VALUES(pid, 'notice', idem, p->>'payloadHash', result);
  RETURN result;
END $$;

CREATE OR REPLACE FUNCTION v2_cmd_resolve_clarification(p_payload jsonb)
RETURNS jsonb
LANGUAGE plpgsql
AS $$
DECLARE
  v_project_id uuid := (p_payload->>'projectId')::uuid;
  v_clar_id uuid := (p_payload->>'clarificationId')::uuid;
  v_expected_lock int := NULLIF(p_payload->>'expectedLockVersion', '')::int;
  v_status varchar(32) := p_payload->>'status';
  v_clar record;
  v_ref jsonb;
BEGIN
  SELECT * INTO v_clar
  FROM clarifications
  WHERE id = v_clar_id AND project_id = v_project_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_FOUND: clarification not found';
  END IF;

  IF NOT v2_clarification_is_active_version(v_project_id, v_clar.invitation_id, v_clar.id, v_clar.review_context) THEN
    RAISE EXCEPTION 'LOCK_CONFLICT: 历史版本的待办仅可只读回看，不可办理';
  END IF;

  IF v_clar.review_context ? 'issueKey' THEN
    RAISE EXCEPTION 'LOCK_CONFLICT: 请从询价工作台核实并记录决定';
  END IF;
  IF v_clar.status IN ('resolved', 'accepted_deviation') AND v_status IN ('resolved', 'accepted_deviation') THEN
    RAISE EXCEPTION 'ALREADY_RESOLVED: clarification is already closed';
  END IF;

  IF v_expected_lock IS NOT NULL AND v_clar.lock_version <> v_expected_lock THEN
    RAISE EXCEPTION 'LOCK_CONFLICT: clarification lock_version mismatch';
  END IF;

  UPDATE clarifications
  SET
    status = v_status,
    outbound_summary = COALESCE(NULLIF(p_payload->>'outboundSummary', ''), outbound_summary),
    supplier_reply_summary = COALESCE(NULLIF(p_payload->>'supplierReplySummary', ''), supplier_reply_summary),
    resolution_note = COALESCE(NULLIF(p_payload->>'resolutionNote', ''), resolution_note),
    resolved_by = CASE WHEN v_status IN ('resolved', 'accepted_deviation') THEN NULLIF(p_payload->>'resolvedBy', '') ELSE NULL END,
    resolved_at = CASE WHEN v_status IN ('resolved', 'accepted_deviation') THEN CURRENT_TIMESTAMP ELSE NULL END,
    lock_version = lock_version + 1
  WHERE id = v_clar_id AND project_id = v_project_id;

  IF p_payload ? 'refs' AND jsonb_typeof(p_payload->'refs') = 'array' THEN
    FOR v_ref IN SELECT * FROM jsonb_array_elements(p_payload->'refs') LOOP
      INSERT INTO clarification_refs (
        project_id, invitation_id, clarification_id, ref_role,
        project_item_id, proposal_version_id, correspondence_id
      ) VALUES (
        v_project_id, v_clar.invitation_id, v_clar_id, v_ref->>'refRole',
        NULLIF(v_ref->>'projectItemId', '')::uuid,
        NULLIF(v_ref->>'proposalVersionId', '')::uuid,
        NULLIF(v_ref->>'correspondenceId', '')::uuid
      ) ON CONFLICT DO NOTHING;
    END LOOP;
  END IF;

  RETURN jsonb_build_object('ok', true, 'clarificationId', v_clar_id, 'status', v_status);
END;
$$;

-- ============================================================
-- 5) 5 unified read models:
--    - Inbound-only supDocCounts (exclude outbound RFQ/clarification letters)
--    - Historical flag on clarification_out events & supplementReceiptIds on versions
--    - Single unified v2_clarification_is_active_scope / v2_clarification_is_active_todo across all 5 read models
--    - Expose hasInboundAttachments in v2_qry_follow
-- ============================================================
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
    'events', COALESCE((
      SELECT jsonb_object_agg(e.invitation_id, e.entries)
      FROM (
        SELECT
          c.invitation_id,
          jsonb_agg(
            jsonb_build_object(
              'id', c.id,
              'direction', c.direction,
              'channel', c.channel,
              'eventType', c.event_type,
              'deliveryStatus', c.delivery_status,
              'occurredAt', c.occurred_at,
              'targetProposalId', c.target_proposal_id,
              'basedOnScopeId', c.based_on_scope_id,
              'summary', CASE WHEN v_can_view_price THEN c.summary ELSE CASE WHEN c.summary IN ('发出澄清函','我方提出澄清','厂家答复','补充沟通凭证','停询通知','撤回本轮询价','撤回澄清') THEN c.summary ELSE NULL END END,
              'createdAt', c._created_at,
              'supplementTo', c.supplement_to,
              'requestId', c.request_id,
              'historical', (
                c.event_type = 'clarification_out'
                AND EXISTS (
                  SELECT 1 FROM clarification_refs cr
                  WHERE cr.correspondence_id = c.id AND cr.ref_role = 'outbound_correspondence'
                )
                AND NOT EXISTS (
                  SELECT 1 FROM clarification_refs cr
                  JOIN clarifications q ON q.id = cr.clarification_id
                  WHERE cr.correspondence_id = c.id
                    AND cr.ref_role = 'outbound_correspondence'
                    AND v2_clarification_is_active_version(p_project_id, c.invitation_id, q.id, q.review_context)
                )
              )
            ) ORDER BY c._created_at
          ) AS entries
        FROM correspondence c
        WHERE c.project_id = p_project_id
          AND c.delivery_status IN ('notified', 'received')
          AND NOT (c.direction = 'internal_note' AND c.event_type = 'follow_up' AND c.request_id IS NOT NULL)
          AND (
            v_can_view_price
            OR (
              c.target_proposal_id IS NULL
              AND c.event_type <> 'supplier_update'
              AND (c.supplement_to IS NULL OR NOT EXISTS (
                SELECT 1 FROM correspondence parent_c
                WHERE parent_c.id = c.supplement_to
                  AND (parent_c.target_proposal_id IS NOT NULL OR parent_c.event_type = 'supplier_update')
              ))
            )
          )
        GROUP BY c.invitation_id
      ) e
    ), '{}'::jsonb),

    'locks', COALESCE((
      SELECT jsonb_object_agg(i.id, true)
      FROM rfq_invitations i
      WHERE i.project_id = p_project_id
        AND v2_is_inquiry_locked(i.id)
    ), '{}'::jsonb),

    'holds', COALESCE((
      SELECT jsonb_object_agg(a.version_id, '原表待核'::text)
      FROM agreement_reviews a
      WHERE a.project_id = p_project_id
        AND a.sheet ? 'origins'
        AND NOT EXISTS (
          SELECT 1 FROM command_receipts r
          WHERE r.project_id = a.project_id
            AND r.command_type = 'quote_verified'
            AND r.idempotency_key = a.version_id::text
        )
    ), '{}'::jsonb),

    'incomplete', COALESCE((
      SELECT jsonb_object_agg(q.proposal_version_id, true)
      FROM (
        SELECT proposal_version_id
        FROM quote_lines
        WHERE project_id = p_project_id
          AND response_type = 'offered'
          AND pricing_role NOT IN ('info_breakdown', 'included_in_line')
          AND supplier_line_total_minor IS NULL
        GROUP BY proposal_version_id
      ) q
    ), '{}'::jsonb),

    'listImpacts', v2_qry_list_change_counts(p_project_id, p_user_id),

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
          'writable', v_can_view_price AND (v_access->>'role' IN ('owner', 'editor')) AND v2_check_invitation_writable(p_project_id, inv.id),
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
          'supplementReceiptIds', COALESCE((
            SELECT jsonb_agg(DISTINCT (o->>'correspondenceId'))
            FROM command_receipts qr
            CROSS JOIN LATERAL jsonb_array_elements(
              CASE WHEN jsonb_typeof(qr.response_json->'documentOrigins') = 'array' THEN qr.response_json->'documentOrigins' ELSE '[]'::jsonb END
            ) o
            WHERE qr.project_id = p_project_id
              AND qr.command_type = 'quote_verified'
              AND qr.idempotency_key = v.id::text
              AND NULLIF(o->>'correspondenceId', '') IS NOT NULL
              AND (o->>'correspondenceId') IS DISTINCT FROM v.primary_correspondence_id::text
          ), '[]'::jsonb),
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
        SELECT d.supplier_id, COUNT(DISTINCT d.id)::int AS cnt
        FROM documents d
        WHERE d.project_id = p_project_id
          AND d.supplier_id IS NOT NULL
          AND (v_can_view_price OR NOT d.contains_price)
          AND NOT EXISTS (
            SELECT 1 FROM document_links dl JOIN correspondence c ON c.id = dl.correspondence_id
            WHERE dl.document_id = d.id AND c.target_proposal_id IS NOT NULL AND c.delivery_status = 'cancelled'
          )
          AND (
            EXISTS (
              SELECT 1 FROM document_links dl
              LEFT JOIN correspondence c ON c.id = dl.correspondence_id
              WHERE dl.document_id = d.id
                AND (
                  dl.proposal_version_id IS NOT NULL
                  OR (c.direction = 'inbound' AND c.delivery_status = 'received')
                )
            )
            OR (
              NOT EXISTS (
                SELECT 1 FROM document_links dl
                WHERE dl.document_id = d.id AND dl.correspondence_id IS NOT NULL
              )
              AND d.contains_price = true
            )
          )
        GROUP BY d.supplier_id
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
          SUM(CASE WHEN v2_clarification_is_active_todo(
              p_project_id, invitation_id, id, status, issue_type, review_context, v_can_view_price
            ) THEN 1 ELSE 0 END)::int AS open_cnt
        FROM clarifications
        WHERE project_id = p_project_id
          AND invitation_id IS NOT NULL
          AND v2_clarification_visible_to_viewer(v_can_view_price, issue_type, review_context)
        GROUP BY invitation_id
      ) t
    ), '[]'::jsonb)
  );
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
    'listChanges', v2_qry_list_change_counts(p_project_id, p_user_id),
    'proofs', COALESCE((
      SELECT jsonb_object_agg(a.version_id, CASE WHEN r.id IS NOT NULL THEN 'verified' ELSE 'held' END)
      FROM agreement_reviews a
      JOIN supplier_proposals sp ON sp.latest_version_id = a.version_id
      LEFT JOIN command_receipts r
        ON r.project_id = a.project_id
       AND r.command_type = 'quote_verified'
       AND r.idempotency_key = a.version_id::text
      WHERE a.project_id = p_project_id
        AND a.sheet ? 'origins'
    ), '{}'::jsonb),
    'internalOpenByInv', COALESCE((
      SELECT jsonb_object_agg(iid, n)
      FROM (
        SELECT invitation_id AS iid, count(*)::int AS n
        FROM clarifications
        WHERE project_id = p_project_id
          AND scope_kind <> 'supplier'
          AND invitation_id IS NOT NULL
          AND v2_clarification_is_active_todo(
            p_project_id, invitation_id, id, status, issue_type, review_context, v_can_view_price
          )
        GROUP BY invitation_id
      ) own
    ), '{}'::jsonb),
    'lockedByInv', COALESCE((
      SELECT jsonb_object_agg(i.id, true)
      FROM rfq_invitations i
      WHERE i.project_id = p_project_id
        AND v2_is_inquiry_locked(i.id)
    ), '{}'::jsonb),
    'supersededByInv', COALESCE((
      SELECT jsonb_object_agg(i.id, true)
      FROM rfq_invitations i
      WHERE i.project_id = p_project_id
        AND v2_has_newer_issued_round(i.id)
    ), '{}'::jsonb),
    'blockingByInv', COALESCE((
      SELECT jsonb_object_agg(iid, n)
      FROM (
        SELECT invitation_id AS iid, count(*)::int AS n
        FROM clarifications
        WHERE project_id = p_project_id
          AND invitation_id IS NOT NULL
          AND COALESCE((review_context->>'blocking')::boolean, false)
          AND v2_clarification_is_active_todo(
            p_project_id, invitation_id, id, status, issue_type, review_context, v_can_view_price
          )
        GROUP BY invitation_id
      ) blk
    ), '{}'::jsonb),
    'packageOffers', COALESCE((
      SELECT jsonb_agg(DISTINCT jsonb_build_array(supply.version_id, pi.package_id))
      FROM supplier_proposals sp
      JOIN LATERAL v2_version_supply_items(p_project_id, sp.latest_version_id) supply ON true
      JOIN package_items pi ON pi.project_id = p_project_id AND pi.project_item_id = supply.item_id
      WHERE sp.project_id = p_project_id
        AND sp.status = 'active'
        AND sp.latest_version_id IS NOT NULL
    ), '[]'::jsonb),
    'validScenarios', CASE WHEN v_can_view_price THEN COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'calcRuleVersion', cs.calc_rule_version,
        'frozenSnapshot', cs.frozen_snapshot_json,
        'exchangeRates', cs.exchange_rates_json
      ))
      FROM comparison_scenarios cs
      WHERE cs.project_id = p_project_id
        AND cs.is_combination_valid = true
    ), '[]'::jsonb) ELSE '[]'::jsonb END,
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
          'nextActionNote', CASE WHEN v_can_view_price THEN inv.next_action_note ELSE NULL END,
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
          AND v2_clarification_is_active_todo(
            p_project_id, invitation_id, id, status, issue_type, review_context, v_can_view_price
          )
        GROUP BY invitation_id
      ) t
    ), '[]'::jsonb),
    'projectLevelOpenClars', (
      SELECT COUNT(*)::int
      FROM clarifications
      WHERE project_id = p_project_id
        AND invitation_id IS NULL
        AND v2_clarification_is_active_todo(
          p_project_id, NULL, id, status, issue_type, review_context, v_can_view_price
        )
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
        ELSE v2_internal_strip_review_context_prices(pid, q.review_context, iid IS NULL)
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
      AND (iid IS NOT NULL OR v2_clarification_is_active_scope(pid, q.invitation_id, q.id, q.review_context))
      AND v2_clarification_visible_to_viewer(v_can_view_price, q.issue_type, q.review_context)
  ), '[]'::jsonb);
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
        AND (p_invitation_id IS NOT NULL OR v2_clarification_is_active_scope(p_project_id, cl.invitation_id, cl.id, cl.review_context))
        AND v2_clarification_visible_to_viewer(v_can_view_price, cl.issue_type, cl.review_context)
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
      'recent', (SELECT jsonb_build_object('date', occurred_at, 'text', CASE WHEN v_is_admin OR m.can_view_price THEN summary ELSE '' END) FROM correspondence c WHERE c.invitation_id = i.id AND delivery_status NOT IN ('cancelled', 'pending_notify') ORDER BY occurred_at DESC NULLS LAST LIMIT 1),
      'hasInboundAttachments', EXISTS (
        SELECT 1 FROM correspondence c
        WHERE c.project_id = p.id
          AND c.invitation_id = i.id
          AND c.direction = 'inbound'
          AND c.delivery_status = 'received'
          AND (v2_internal_correspondence_has_docs(p.id, c.id) OR c.event_type = 'inbound_files')
      ),
      'title', r.title, 'status', i.status, 'lockVersion', i.lock_version, 'due', i.due_date,
      'locked', EXISTS(SELECT 1 FROM purchase_awards a WHERE a.project_id = p.id AND a.event_key = r.event_key AND a.supplier_id = i.supplier_id AND a.withdrawn_at IS NULL),
      'listChanges', COALESCE(changes.by_invitation->i.id::text, '{}'::jsonb),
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
        AND v2_clarification_is_active_version(p.id, i.id, cl.id, cl.review_context)
        AND (cl.review_context->>'listChangeRequote' IS DISTINCT FROM 'true' OR
          (changes.by_invitation ? i.id::text AND EXISTS (
             SELECT FROM v2_internal_list_change_rows(p.id, i.id) impact
             WHERE NOT impact.suppressed AND NOT impact.accepted
               AND (nullif(cl.review_context->>'versionId', '') IS NULL OR cl.review_context->>'versionId' = impact.version_id::text)
               AND (cl.review_context->'itemIds' ? impact.item_id::text OR EXISTS (
                 SELECT FROM clarification_refs f WHERE f.clarification_id = cl.id AND f.project_item_id = impact.item_id)))))
        AND v2_clarification_visible_to_viewer(v_is_admin OR COALESCE(m.can_view_price, false), cl.issue_type, cl.review_context)), '[]'),
      'versions', COALESCE((SELECT jsonb_agg(jsonb_build_object('id', v.id, 'version', v.supplier_version_no,
        'integrityHold', EXISTS(SELECT FROM agreement_reviews ar WHERE ar.version_id = v.id AND ar.sheet ? 'origins'
          AND NOT EXISTS(SELECT FROM command_receipts proof WHERE proof.project_id = p.id AND proof.command_type = 'quote_verified' AND proof.idempotency_key = v.id::text)), 'scopeId', v.based_on_scope_correspondence_id,
        'files', EXISTS(SELECT 1 FROM document_links dl WHERE dl.proposal_version_id = v.id AND dl.link_purposes_json ? 'quote') AND EXISTS(SELECT 1 FROM document_links dl WHERE dl.proposal_version_id = v.id AND dl.link_purposes_json ? 'tech_agreement'),
        'items', COALESCE((SELECT jsonb_agg(DISTINCT supply.item_id) FROM v2_version_supply_items(p.id, v.id) supply), '[]')))
        FROM supplier_proposals sp JOIN proposal_versions v ON v.id = sp.latest_version_id WHERE sp.invitation_id = i.id AND sp.status = 'active'), '[]')
    ) ORDER BY p.name, s.name, r.round_no DESC)
    FROM projects p
    CROSS JOIN LATERAL (SELECT v2_qry_list_change_counts(p.id, v_uid) AS by_invitation OFFSET 0) changes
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
