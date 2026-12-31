-- 0061: Phase 1 — Security hardening (storage path claim guard), full list-change remediation,
-- and complete no-price member RLS & commercial-task masking across all read models.

-- ============================================================
-- 1) Security: storage path ownership & cross-project IDOR guard
-- ============================================================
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

  -- 1. If this storage_path already exists in documents under a different scope / project / supplier, deny cross-scope claiming.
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

  -- 2. If this storage_path is already registered as a price-bearing document in the same scope,
  --    never allow re-registering it as non-price or by a caller without price visibility.
  IF EXISTS (
    SELECT 1
    FROM documents d
    WHERE d.storage_path = v_clean
      AND d.contains_price = true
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

-- ============================================================
-- 2) Unified no-price visibility helpers (issue_type + quoteSection + history pins)
-- ============================================================
CREATE OR REPLACE FUNCTION v2_clarification_visible_to_viewer(
  p_can_view_price boolean,
  p_issue_type text,
  p_review_context jsonb
) RETURNS boolean
LANGUAGE sql IMMUTABLE
AS $$
  SELECT COALESCE(p_can_view_price, false)
    OR (
      COALESCE(p_issue_type, '') NOT IN ('price_check', 'commercial')
      AND COALESCE(p_review_context->>'quoteSection', '') <> 'commercial'
    );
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
      ), '[]'::jsonb)
    )
  END;
$$;

-- ============================================================
-- 3) List-change full remediation:
--    - Only actually quoted items (drop phantom version_id = NULL unquoted scope rows)
--    - Exclude superseded rounds, closed/declined invitations, excluded/eliminated suppliers
--    - Deactivated items transition to requote_sent when a post-quote scope_change removes them
--    - Merged clarification+scope_change letters cover deactivated / non-scopeUpdate items
--    - Withdrawn / mistake / manually-ended listChangeRequote tasks do NOT lock requote_sent=true
--    - Eliminate same-day midnight occurred_at false negative on scope_change
--    - Prevent pre-deactivation spec clarifications from falsely marking newly deactivated items as requote_sent
-- ============================================================
CREATE OR REPLACE FUNCTION v2_internal_list_change_rows(pid uuid, iid uuid DEFAULT NULL)
RETURNS TABLE(invitation_id uuid, version_id uuid, item_id uuid, quoted_id uuid, accepted_id text,
 accepted boolean, accepted_at timestamptz, accepted_by text, awarded boolean, suppressed boolean,
 requote_sent boolean, old_quantity text, new_quantity text)
LANGUAGE sql STABLE SECURITY INVOKER AS $$
 WITH awards AS (SELECT * FROM v2_item_award_totals(pid)), supplied AS (
   SELECT sp.invitation_id, pv.id vid, supply.item_id, pv.based_on_scope_correspondence_id basis,
     pv.accepted_item_revisions_json->>supply.item_id::text ack, pv._created_at quoted_at
   FROM supplier_proposals sp
   JOIN proposal_versions pv ON pv.id = sp.latest_version_id
   JOIN rfq_invitations inv ON inv.id = sp.invitation_id
   JOIN rfq_rounds r ON r.id = inv.round_id
   LEFT JOIN project_suppliers ps ON ps.project_id = pid AND ps.supplier_id = inv.supplier_id
   LEFT JOIN rfq_event_suppliers es ON es.project_id = pid AND es.event_key = r.event_key AND es.supplier_id = inv.supplier_id
   JOIN LATERAL v2_version_supply_items(pid, pv.id) supply ON true
   WHERE sp.project_id = pid
     AND sp.status = 'active'
     AND (iid IS NULL OR sp.invitation_id = iid)
     AND inv.status NOT IN ('closed', 'declined')
     AND NOT v2_has_newer_issued_round(inv.id)
     AND COALESCE(ps.participation_status, 'active') <> 'excluded'
     AND COALESCE(es.stage, 'invited') <> 'eliminated'
 )
 SELECT b.invitation_id, b.vid, pi.id, old_si.item_requirement_revision_id, b.ack,
   st.accepted, st.accepted_at, st.accepted_by,
   coalesce(i.supplier_id = ANY(a.suppliers), false),
   coalesce(a.total >= rev.quantity_num AND NOT (i.supplier_id = ANY(a.suppliers)), false),
   EXISTS (
     SELECT FROM correspondence c
     WHERE c.invitation_id = i.id
       AND c.direction = 'outbound'
       AND c.delivery_status = 'notified'
       AND c._created_at >= b.quoted_at
       AND c.id <> b.basis
       AND c.summary NOT LIKE '%同步至当前激活设备清单 V%'
       AND (
         -- Branch A1: active item explicitly updated in an outbound scope_change referencing current revision
         (
           pi.status = 'active'
           AND c.event_type = 'scope_change'
           AND c._created_at >= rev._created_at
           AND EXISTS (
             SELECT FROM scope_items sent
             LEFT JOIN scope_items prior ON prior.correspondence_id = c.prev_scope_correspondence_id AND prior.project_item_id = pi.id
             WHERE sent.correspondence_id = c.id
               AND sent.project_item_id = pi.id
               AND sent.change_kind IN ('amended', 'added')
               AND sent.item_requirement_revision_id = pi.current_revision_id
               AND cur_si.item_requirement_revision_id = pi.current_revision_id
               AND sent.inquiry_quantity IS NOT DISTINCT FROM cur_si.inquiry_quantity
               AND (
                 prior.item_requirement_revision_id IS DISTINCT FROM sent.item_requirement_revision_id
                 OR prior.inquiry_quantity IS DISTINCT FROM sent.inquiry_quantity
                 OR EXISTS (
                   SELECT FROM command_receipts cr
                   WHERE cr.project_id = pid
                     AND cr.command_type = 'clarify'
                     AND cr.idempotency_key = c.idempotency_key
                     AND cr.response_json->>'id' = c.id::text
                     AND cr.response_json->'scopeUpdates' @> jsonb_build_array(jsonb_build_object('projectItemId', pi.id))
                 )
               )
           )
         )
         -- Branch A2: deactivated item removed by an outbound scope_change (present in quoted basis, absent in new scope and current scope)
         OR (
           pi.status = 'inactive'
           AND c.event_type = 'scope_change'
           AND cur_si.id IS NULL
           AND old_si.id IS NOT NULL
           AND NOT EXISTS (
             SELECT 1 FROM scope_items sent
             WHERE sent.correspondence_id = c.id AND sent.project_item_id = pi.id
           )
         )
         -- Branch B: explicit listChangeRequote clarification (works for both standalone clarification_out AND merged scope_change letters)
         OR (
           c.event_type IN ('clarification_out', 'scope_change')
           AND c._created_at >= CASE
             WHEN pi.status = 'inactive' THEN GREATEST(rev._created_at, pi._updated_at)
             ELSE rev._created_at
           END
           AND EXISTS (
             SELECT FROM clarification_refs f
             JOIN clarifications q ON q.id = f.clarification_id
             WHERE f.correspondence_id = c.id
               AND f.ref_role = 'outbound_correspondence'
               AND q.invitation_id = i.id
               AND q.review_context->>'listChangeRequote' = 'true'
               AND (
                 q.status IN ('sent', 'replied_pending_verify')
                 OR (
                   q.status IN ('resolved', 'accepted_deviation')
                   AND COALESCE(q.review_context->>'decision', '') <> 'mistake'
                   AND COALESCE(q.resolution_note, '') NOT LIKE '已撤回%'
                   AND COALESCE(q.resolution_note, '') NOT LIKE '手动结束%'
                 )
               )
               AND (nullif(q.review_context->>'versionId', '') IS NULL OR q.review_context->>'versionId' = b.vid::text)
               AND (
                 q.review_context->'itemIds' ? pi.id::text
                 OR EXISTS (
                   SELECT FROM clarification_refs t
                   WHERE t.clarification_id = q.id AND t.project_item_id = pi.id
                 )
               )
           )
         )
       )
   ), old_si.inquiry_quantity, cur_si.inquiry_quantity
 FROM supplied b
 JOIN rfq_invitations i ON i.id = b.invitation_id
 JOIN project_items pi ON pi.id = b.item_id AND pi.project_id = pid AND pi.item_kind = 'demand'
 JOIN item_requirement_revisions rev ON rev.id = pi.current_revision_id
 LEFT JOIN awards a ON a.item_id = pi.id
 LEFT JOIN scope_items old_si ON old_si.correspondence_id = b.basis AND old_si.project_item_id = pi.id
 LEFT JOIN scope_items cur_si ON cur_si.correspondence_id = i.current_scope_correspondence_id AND cur_si.project_item_id = pi.id
 CROSS JOIN LATERAL v2_list_item_state(
   pid, b.vid, pi.id,
   CASE WHEN pi.status = 'inactive' THEN 'inactive_acknowledged' ELSE pi.current_revision_id::text END,
   b.ack, old_si.item_requirement_revision_id, old_si.inquiry_quantity, cur_si.inquiry_quantity
 ) st
 WHERE st.changed OR (
   cur_si.id IS NOT NULL
   AND cur_si.item_requirement_revision_id <> pi.current_revision_id
   AND old_si.item_requirement_revision_id IS DISTINCT FROM cur_si.item_requirement_revision_id
 )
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
      'proposalVersionId', t.version_id,
      'accepted', t.accepted,
      'acceptedRevisionId', CASE WHEN t.accepted THEN t.accepted_id END,
      'acceptedAt', CASE WHEN t.accepted THEN t.accepted_at END,
      'acceptedBy', CASE WHEN t.accepted AND (v_access->>'canViewPrice')::boolean THEN t.accepted_by END,
      'awardedToThisSupplier', t.awarded,
      'oldInquiryQuantity', t.old_quantity,
      'newInquiryQuantity', t.new_quantity,
      'requoteSent', t.requote_sent
    ) ORDER BY t.sort_order, t.item_code, t.version_id)
    FROM (
      SELECT changes.*,
        pi.id AS project_item_id,
        pi.item_code,
        pi.sort_order,
        COALESCE(cur_r.name, old_r.name, pi.item_code) AS item_name,
        old_r.name AS old_name,
        CASE WHEN pi.status = 'inactive' THEN NULL ELSE cur_r.name END AS new_name,
        CASE WHEN pi.status = 'inactive' THEN 'deactivated' ELSE 'modified' END AS change_type,
        changes.quoted_id AS quoted_rev_id,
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
          WHEN cur_si.id IS NULL THEN '已移出本厂询价范围'
          WHEN changes.quoted_id = pi.current_revision_id AND changes.old_quantity IS DISTINCT FROM changes.new_quantity THEN '本厂询价数量已调整'
          ELSE COALESCE(NULLIF(TRIM(cur_r.change_reason), ''), '新版清单规格、数量或工况已修订')
        END AS change_summary
      FROM v2_internal_list_change_rows(p_project_id, p_invitation_id) changes
      JOIN rfq_invitations inv ON inv.id = changes.invitation_id
      JOIN project_items pi ON pi.id = changes.item_id
      LEFT JOIN scope_items cur_si ON cur_si.correspondence_id = inv.current_scope_correspondence_id AND cur_si.project_item_id = pi.id
      LEFT JOIN item_requirement_revisions old_r ON old_r.id = changes.quoted_id
      LEFT JOIN item_requirement_revisions cur_r ON cur_r.id = pi.current_revision_id
      WHERE changes.invitation_id = p_invitation_id AND NOT changes.suppressed
    ) t
  ), '[]'::jsonb);
END;
$$;

-- ============================================================
-- 4) v2_cmd_agreement_review:
--    - Scope listChangeRequote duplicate check to active version
--    - Populate itemCodes & target_item refs even when lineId is empty and context.itemIds is provided
-- ============================================================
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

-- ============================================================
-- 5) No-price RLS & commercial task masking across all 8 read models
-- ============================================================

-- 5a) v2_qry_proposals_bundle: filter quoteSection='commercial' for no-price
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
         AND v2_clarification_visible_to_viewer(v_can_view_price, q.issue_type, q.review_context)
         AND (
           q.review_context->>'proposalId' = vc.proposal_id::text
           OR NULLIF(q.review_context->>'proposalId', '') IS NULL
         )
         AND q.review_context->>'blocking' = 'true'
         AND q.review_context->>'listChangeRequote' IS DISTINCT FROM 'true'
         AND (
           q.review_context->>'versionId' = vc.version_id::text
           OR (
             vc.is_latest
             AND NULLIF(BTRIM(COALESCE(q.review_context->>'versionId', '')), '') IS NULL
             AND q.status NOT IN ('resolved', 'accepted_deviation')
             AND NOT EXISTS (
               SELECT 1 FROM clarification_refs cr
               WHERE cr.clarification_id = q.id
                 AND cr.ref_role = 'raised_on_version'
                 AND cr.proposal_version_id IS NOT NULL
                 AND cr.proposal_version_id <> vc.version_id
             )
           )
           OR (
             NOT vc.is_latest
             AND EXISTS (
               SELECT 1 FROM clarification_refs cr
               WHERE cr.clarification_id = q.id
                 AND cr.ref_role = 'raised_on_version'
                 AND cr.proposal_version_id = vc.version_id
             )
           )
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

-- 5b) v2_qry_version_evidence: filter quoteSection='commercial' + expose sanitized integrityHold for no-price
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
        'integrityHold', CASE
          WHEN a.sheet ? 'origins' AND r.id IS NULL THEN '历史录入未核完整原表，暂停比价和锁定'
          ELSE NULL
        END,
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
            AND v2_clarification_visible_to_viewer(v_can_view_price, q.issue_type, q.review_context)
            AND q.review_context->>'proposalId' = v.proposal_id::text
            AND q.review_context->>'blocking' = 'true'
            AND q.review_context->>'listChangeRequote' IS DISTINCT FROM 'true'
            AND (
              q.review_context->>'versionId' = v.id::text
              OR (
                NULLIF(BTRIM(COALESCE(q.review_context->>'versionId', '')), '') IS NULL
                AND q.status NOT IN ('resolved', 'accepted_deviation')
                AND EXISTS (
                  SELECT 1 FROM supplier_proposals p WHERE p.id = v.proposal_id AND p.latest_version_id = v.id
                )
                AND NOT EXISTS (
                  SELECT 1 FROM clarification_refs cr
                  WHERE cr.clarification_id = q.id
                    AND cr.ref_role = 'raised_on_version'
                    AND cr.proposal_version_id IS NOT NULL
                    AND cr.proposal_version_id <> v.id
                )
              )
              OR (
                NOT EXISTS (
                  SELECT 1 FROM supplier_proposals p WHERE p.id = v.proposal_id AND p.latest_version_id = v.id
                )
                AND EXISTS (
                  SELECT 1 FROM clarification_refs cr
                  WHERE cr.clarification_id = q.id
                    AND cr.ref_role = 'raised_on_version'
                    AND cr.proposal_version_id = v.id
                )
              )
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

-- 5c) v2_qry_invitation_workspace: filter quoteSection='commercial' so mergeWorkspaceTasks never revives commercial tasks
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
        AND (v_can_view_price OR (
          c.delivery_status <> 'cancelled'
          AND c.target_proposal_id IS NULL
          AND c.event_type <> 'supplier_update'
          AND (c.supplement_to IS NULL OR NOT EXISTS (
            SELECT 1 FROM correspondence parent_c
            WHERE parent_c.id = c.supplement_to
              AND (parent_c.target_proposal_id IS NOT NULL OR parent_c.event_type = 'supplier_update')
          ))
        ))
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
        AND v2_clarification_visible_to_viewer(v_can_view_price, cl.issue_type, cl.review_context)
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

-- 5d) v2_qry_workbench_tree: internalize events/locks/holds/incomplete/listImpacts under SECURITY DEFINER + commercial filter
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
              'requestId', c.request_id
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
          AND NOT EXISTS(SELECT FROM document_links dl JOIN correspondence c ON c.id = dl.correspondence_id
            WHERE dl.document_id = d.id AND c.target_proposal_id IS NOT NULL AND c.delivery_status = 'cancelled')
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
          SUM(CASE WHEN status NOT IN ('resolved', 'accepted_deviation')
              AND review_context->>'listChangeRequote' IS DISTINCT FROM 'true'
              AND v2_clarification_is_active_version(p_project_id, invitation_id, id, review_context) THEN 1 ELSE 0 END)::int AS open_cnt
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

-- 5e) v2_qry_overview_bundle: internalize proofs/internal/locks/superseded/blocking/packageOffers/validScenarios under SECURITY DEFINER
--     Fixes both the pre-existing no-price RLS zeroing AND the 427d0d7 SECURITY INVOKER regression.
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
          AND review_context->>'listChangeRequote' IS DISTINCT FROM 'true'
          AND status NOT IN ('resolved', 'accepted_deviation')
          AND v2_clarification_is_active_version(p_project_id, invitation_id, id, review_context)
          AND v2_clarification_visible_to_viewer(v_can_view_price, issue_type, review_context)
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
          AND status NOT IN ('resolved', 'accepted_deviation')
          AND review_context->>'listChangeRequote' IS DISTINCT FROM 'true'
          AND COALESCE((review_context->>'blocking')::boolean, false)
          AND v2_clarification_is_active_version(p_project_id, invitation_id, id, review_context)
          AND v2_clarification_visible_to_viewer(v_can_view_price, issue_type, review_context)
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
          AND review_context->>'listChangeRequote' IS DISTINCT FROM 'true'
          AND status NOT IN ('resolved', 'accepted_deviation')
          AND v2_clarification_is_active_version(p_project_id, invitation_id, id, review_context)
          AND v2_clarification_visible_to_viewer(v_can_view_price, issue_type, review_context)
        GROUP BY invitation_id
      ) t
    ), '[]'::jsonb),
    'projectLevelOpenClars', (
      SELECT COUNT(*)::int
      FROM clarifications
      WHERE project_id = p_project_id
        AND invitation_id IS NULL
        AND status NOT IN ('resolved', 'accepted_deviation')
        AND v2_clarification_visible_to_viewer(v_can_view_price, issue_type, review_context)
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

-- 5f) v2_qry_follow: filter quoteSection='commercial' for no-price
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

-- 5g) v2_qry_review_tasks: sanitize history[*].pins for no-price viewers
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
      AND (iid IS NOT NULL OR v2_clarification_is_active_version(pid, q.invitation_id, q.id, q.review_context))
      AND v2_clarification_visible_to_viewer(v_can_view_price, q.issue_type, q.review_context)
  ), '[]'::jsonb);
END;
$$;

-- 5h) v2_qry_clarifications_bundle: filter quoteSection='commercial' for no-price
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
        AND (p_invitation_id IS NOT NULL OR v2_clarification_is_active_version(p_project_id, cl.invitation_id, cl.id, cl.review_context))
        AND v2_clarification_visible_to_viewer(v_can_view_price, cl.issue_type, cl.review_context)
    ), '[]'::jsonb)
  );
END;
$$;

-- 5i) v2_qry_existing_field_labels: SECURITY DEFINER helper exposing ONLY field labels (never values or prices)
CREATE OR REPLACE FUNCTION v2_qry_existing_field_labels(p_project_id uuid, p_user_id text)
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
    SELECT jsonb_agg(
      jsonb_build_object(
        'projectItemId', t.project_item_id,
        'itemCode', t.item_code,
        'lineId', t.line_id,
        'fields', t.fields_json
      )
    )
    FROM (
      SELECT
        qli.project_item_id,
        pi.item_code,
        ql.id::text AS line_id,
        COALESCE((
          SELECT jsonb_agg(
            jsonb_build_object(
              'group', f.value->>'group',
              'label', f.value->>'label',
              'lineId', f.value->>'lineId',
              'itemCode', f.value->>'itemCode'
            )
          )
          FROM jsonb_array_elements(COALESCE(ar.sheet->'fields', '[]'::jsonb)) f(value)
          WHERE NOT (f.value ? 'quoteSection')
            AND COALESCE(f.value->>'group', '') IN ('params', 'aux', 'supply', 'line')
            AND NULLIF(BTRIM(COALESCE(f.value->>'label', '')), '') IS NOT NULL
        ), '[]'::jsonb) AS fields_json
      FROM supplier_proposals sp
      JOIN proposal_versions pv ON pv.id = sp.latest_version_id
      JOIN agreement_reviews ar ON ar.version_id = pv.id AND ar.project_id = sp.project_id
      JOIN quote_lines ql ON ql.proposal_version_id = pv.id AND ql.project_id = sp.project_id
      JOIN quote_line_items qli ON qli.quote_line_id = ql.id
      JOIN project_items pi ON pi.id = qli.project_item_id
      WHERE sp.project_id = p_project_id
        AND sp.status = 'active'
    ) t
  ), '[]'::jsonb);
END;
$$;
