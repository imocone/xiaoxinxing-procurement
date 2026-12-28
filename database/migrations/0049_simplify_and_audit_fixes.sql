-- 0049: Simplify Technical Review Flow & Audit Fixes (forward-only, no DO $$ blocks, no table drops)
-- 1. v2_cmd_verified_awards: remove v2_effective_tech_review check completely; award locking relies strictly on
--    verified original + active scope + commercial conditions + mandatory children + v2_cmd_awards (v2_review_level).
-- 2. v2_qry_follow: LEFT JOIN project_suppliers & rfq_event_suppliers to project 'eliminated', and project
--    'blocking' on each open task object.
-- 3. v2_cmd_record_correspondence & v2_check_response_request: reject system withdrawal/stop notices
--    ('撤回澄清', '停询通知', '撤回本轮询价') on outbound follow_up as requirement anchors.
-- 4. v2_cmd_open_next_round: enforce formal letter + documentLinks inside SQL when enforceNextRoundLetter=true and notifyImmediately=true.
-- 5. v2_carry_round_tasks: carry forward ALL unresolved tasks whose scope applies to the next round (not only blocking/internal/issueKey),
--    archive-close only scoped tasks dropped from next round, and preserve supplier_reply_summary & replied_pending_verify status.

-- ============================================================
-- 1) v2_cmd_verified_awards: remove v2_effective_tech_review gate
-- ============================================================
CREATE OR REPLACE FUNCTION v2_cmd_verified_awards(command jsonb)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY INVOKER AS $$
DECLARE
  pid uuid := (command->>'projectId')::uuid;
  result jsonb;
  change jsonb;
  v proposal_versions%ROWTYPE;
  picked text[];
  rule jsonb;
BEGIN
  PERFORM 1 FROM projects WHERE id = pid FOR UPDATE;
  IF EXISTS (SELECT FROM command_receipts WHERE project_id = pid AND command_type = 'award'
       AND idempotency_key = command->>'idempotencyKey') THEN
    RETURN v2_cmd_awards(command);
  END IF;
  IF EXISTS (SELECT FROM jsonb_array_elements(command->'changes') ch JOIN agreement_reviews a
        ON a.version_id::text = ch->>'versionId' AND a.project_id = pid WHERE ch->>'action' IN ('lock', 'replace')
        AND a.sheet ? 'origins' AND NOT EXISTS (SELECT FROM command_receipts r WHERE r.project_id = pid
          AND r.command_type = 'quote_verified' AND r.idempotency_key = a.version_id::text)) THEN
    RETURN '{"hold":"原表未核完整，禁止锁定"}'::jsonb;
  END IF;
  result := v2_cmd_awards(command);
  FOR change IN SELECT value FROM jsonb_array_elements(command->'changes')
     WHERE value->>'action' IN ('lock', 'replace') LOOP
    SELECT * INTO STRICT v FROM proposal_versions WHERE project_id = pid AND id = (change->>'versionId')::uuid;
    IF EXISTS (SELECT FROM agreement_reviews a WHERE a.project_id = pid AND a.version_id = v.id
        AND a.sheet ? 'origins' AND NOT EXISTS (SELECT FROM command_receipts r WHERE r.project_id = pid
          AND r.command_type = 'quote_verified' AND r.idempotency_key = v.id::text)) THEN
      RAISE EXCEPTION 'LOCK_CONFLICT: 原表未核完整，禁止锁定';
    END IF;
    IF EXISTS (SELECT FROM jsonb_array_elements(change->'entries') e
       JOIN quote_lines l ON l.id = (e->>'lineId')::uuid
       LEFT JOIN scope_items si ON si.correspondence_id = v.based_on_scope_correspondence_id
         AND si.project_item_id = (e->>'itemId')::uuid AND si.item_requirement_revision_id = (e->>'revisionId')::uuid
       WHERE si.id IS NULL OR (l.pricing_role IN ('single_item', 'bundle_total')
         AND COALESCE(l.supplier_line_total_minor,
           CASE WHEN l.pricing_role = 'single_item' THEN round(l.unit_price_decimal * (e->>'qty')::numeric * power(10::numeric, v.minor_unit)) END, 0) <= 0)) THEN
      RAISE EXCEPTION 'LOCK_CONFLICT: 设备不属于本轮发函修订或未明确有效价格';
    END IF;
    SELECT array_agg(DISTINCT l.id::text) INTO picked FROM quote_lines l
     JOIN jsonb_array_elements(change->'entries') e ON l.id::text = e->>'lineId' OR
      (l.required_with_quote_line_id::text = e->>'lineId' AND l.fee_binding_mode = 'mandatory' AND l.pricing_role = 'separate_fee')
     WHERE l.proposal_version_id = v.id;
    FOR rule IN SELECT value FROM jsonb_array_elements(COALESCE(v.commercial_conditions_json, '[]'))
       WHERE NULLIF(value->>'targetLineId', '') IS NULL OR value->>'targetLineId' = ANY(picked) LOOP
      IF rule->>'ruleType' = 'unclear' OR
        (rule->>'ruleType' = 'requires_lines' AND (jsonb_array_length(COALESCE(rule->'requiredLineIds', '[]')) = 0 OR
           EXISTS (SELECT FROM jsonb_array_elements_text(rule->'requiredLineIds') x WHERE NOT (x = ANY(picked))))) OR
        (rule->>'ruleType' = 'requires_full_proposal' AND EXISTS (SELECT FROM quote_lines l
          WHERE l.proposal_version_id = v.id AND l.response_type = 'offered' AND l.pricing_role IN ('single_item', 'bundle_total')
          AND NOT (l.id::text = ANY(picked)))) THEN
        RAISE EXCEPTION 'LOCK_CONFLICT: 请核实整单采购、捆绑行或未明确的商务条件';
      END IF;
    END LOOP;
    IF EXISTS (SELECT FROM agreement_reviews a CROSS JOIN LATERAL jsonb_each(a.sheet->'origins') o
       WHERE a.version_id = v.id AND o.key = ANY(picked) AND o.value->>'kind' = 'allocated'
         AND EXISTS (SELECT FROM jsonb_each(a.sheet->'origins') peer
           WHERE peer.value->>'order' = o.value->>'order' AND NOT (peer.key = ANY(picked)))) THEN
      RAISE EXCEPTION 'LOCK_CONFLICT: 我方拆分仅供核算，请整行采用或取得独立分购报价';
    END IF;
    IF EXISTS (SELECT FROM jsonb_array_elements(change->'entries') e WHERE e ? 'independentBasis'
      AND (jsonb_typeof(e->'independentBasis') <> 'string' OR length(e->>'independentBasis') > 4000)) THEN
      RAISE EXCEPTION 'LOCK_CONFLICT: 请用文字说明独立采购依据及出处';
    END IF;
    IF EXISTS (WITH RECURSIVE children AS (
      SELECT i.id, i.item_kind FROM project_items i JOIN jsonb_array_elements(change->'entries') e ON i.parent_id = (e->>'itemId')::uuid
        WHERE i.project_id = pid AND i.status = 'active' AND NULLIF(TRIM(e->>'independentBasis'), '') IS NULL
      UNION SELECT i.id, i.item_kind FROM project_items i JOIN children c ON c.id = i.parent_id
        WHERE i.project_id = pid AND i.status = 'active')
      SELECT FROM children c WHERE c.item_kind = 'demand' AND NOT EXISTS (
        SELECT FROM quote_line_items li JOIN quote_lines l ON l.id = li.quote_line_id
        JOIN project_items i ON i.id = li.project_item_id
        JOIN item_requirement_revisions rev ON rev.id = i.current_revision_id
        JOIN scope_items si ON si.correspondence_id = v.based_on_scope_correspondence_id AND si.project_item_id = i.id
          AND si.item_requirement_revision_id = rev.id
        WHERE li.project_item_id = c.id AND l.proposal_version_id = v.id AND l.response_type = 'offered'
          AND li.coverage_role IN ('supply_primary', 'supply_included') AND v2_review_level(l) IN ('normal', 'conforming')
          AND COALESCE(li.offered_qty_num, l.quantity_num) = rev.quantity_num
          AND COALESCE(v2_review_unit(l), NULLIF(li.offered_unit, ''), l.unit) = rev.unit
          AND (l.pricing_role IN ('free_of_charge', 'included_in_line') OR
            (l.pricing_role IN ('single_item', 'bundle_total') AND l.supplier_line_total_minor > 0)))) THEN
      RAISE EXCEPTION 'LOCK_CONFLICT: 必配项缺失或待核，请先核实供货范围或取得独立报价';
    END IF;
    IF EXISTS (SELECT FROM jsonb_array_elements(change->'entries') e WHERE NULLIF(TRIM(e->>'independentBasis'), '') IS NOT NULL) THEN
      UPDATE purchase_awards aw SET entries = (
        SELECT jsonb_agg(stored.e || CASE WHEN NULLIF(TRIM(requested.e->>'independentBasis'), '') IS NOT NULL
          THEN jsonb_build_object('independentBasis', trim(requested.e->>'independentBasis')) ELSE '{}'::jsonb END ORDER BY stored.ord)
        FROM jsonb_array_elements(aw.entries) WITH ORDINALITY stored(e, ord)
        JOIN jsonb_array_elements(change->'entries') requested(e) ON requested.e->>'itemId' = stored.e->>'itemId')
      WHERE aw.project_id = pid AND aw.version_id = v.id AND aw.withdrawn_at IS NULL;
    END IF;
  END LOOP;
  IF EXISTS (WITH RECURSIVE selected AS (
     SELECT a.version_id vid, e FROM purchase_awards a CROSS JOIN LATERAL jsonb_array_elements(a.entries) e
      WHERE a.project_id = pid AND a.withdrawn_at IS NULL),
   parents AS (SELECT id child, parent_id parent FROM project_items WHERE project_id = pid AND parent_id IS NOT NULL
     UNION SELECT p.child, i.parent_id FROM parents p JOIN project_items i ON i.id = p.parent WHERE i.parent_id IS NOT NULL)
   SELECT FROM selected a JOIN selected b ON a.vid <> b.vid
     JOIN parents p ON p.parent::text = a.e->>'itemId' AND p.child::text = b.e->>'itemId'
     JOIN quote_lines l ON l.id::text = a.e->>'lineId'
     WHERE l.pricing_role = 'bundle_total' AND EXISTS (SELECT FROM jsonb_array_elements(command->'changes') op
       WHERE op->>'action' IN ('lock', 'replace') AND op->>'versionId' IN (a.vid::text, b.vid::text))) THEN
     RAISE EXCEPTION 'LOCK_CONFLICT: 整包与下属设备跨报价重复，请先确认供货范围';
  END IF;
  RETURN result;
END $$;

-- ============================================================
-- 2) v2_qry_follow: add 'eliminated' on rows & 'blocking' on open tasks
-- ============================================================
CREATE OR REPLACE FUNCTION v2_qry_follow(uid text, pid uuid) RETURNS jsonb LANGUAGE sql STABLE SECURITY INVOKER AS $$
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'projectId', p.id, 'project', p.name, 'supplierId', i.supplier_id, 'supplier', COALESCE(NULLIF(s.short_name, ''), s.name),
    'eliminated', (COALESCE(ps.participation_status = 'excluded', false) OR COALESCE(es.stage = 'eliminated', false)),
    'invitationId', i.id, 'scopeId', i.current_scope_correspondence_id, 'eventKey', r.event_key, 'roundId', r.id, 'round', r.round_no,
    'recent', (SELECT jsonb_build_object('date', occurred_at, 'text', summary) FROM correspondence c WHERE c.invitation_id = i.id AND delivery_status NOT IN ('cancelled', 'pending_notify') ORDER BY occurred_at DESC NULLS LAST LIMIT 1),
    'title', r.title, 'status', i.status, 'lockVersion', i.lock_version, 'due', i.due_date,
    'locked', EXISTS(SELECT 1 FROM purchase_awards a WHERE a.project_id = p.id AND a.event_key = r.event_key AND a.supplier_id = i.supplier_id AND a.withdrawn_at IS NULL),
    'newer', v2_has_newer_issued_round(i.id),
    'quantities', COALESCE((SELECT jsonb_object_agg(si.project_item_id::text, si.inquiry_quantity) FROM scope_items si WHERE si.correspondence_id = i.current_scope_correspondence_id AND si.inquiry_quantity IS NOT NULL), '{}'),
    'quoteDraft', EXISTS(SELECT 1 FROM supplier_proposals sp WHERE sp.invitation_id = i.id AND sp.draft_payload_json->>'publishMode' = 'new_supplier_version'),
    'sent', COALESCE((SELECT jsonb_object_agg(si.project_item_id::text, si.item_requirement_revision_id) FROM scope_items si WHERE si.correspondence_id = i.current_scope_correspondence_id), '{}'),
    'ever', COALESCE((SELECT jsonb_agg(DISTINCT si.project_item_id) FROM scope_items si WHERE si.invitation_id = i.id), '[]'),
    'drafts', COALESCE((SELECT jsonb_agg(jsonb_build_object('id', c.id, 'note', c.detail_note, 'label', c.summary, 'payload', c.pending_scope_payload_json)) FROM correspondence c WHERE c.invitation_id = i.id AND c.delivery_status = 'pending_notify' AND c.pending_scope_payload_json IS NOT NULL), '[]'),
    'open', COALESCE((SELECT jsonb_agg(jsonb_build_object('id', cl.id, 'scope', cl.scope_kind, 'status', cl.status, 'question', cl.question, 'lock', cl.lock_version, 'due', cl.due_date, 'blocking', COALESCE((cl.review_context->>'blocking')::boolean, false))) FROM clarifications cl WHERE cl.invitation_id = i.id AND cl.status NOT IN ('resolved', 'accepted_deviation')), '[]'),
    'versions', COALESCE((SELECT jsonb_agg(jsonb_build_object('id', v.id, 'version', v.supplier_version_no, 'scopeId', v.based_on_scope_correspondence_id,
      'files', EXISTS(SELECT 1 FROM document_links dl WHERE dl.proposal_version_id = v.id AND dl.link_purposes_json ? 'quote') AND EXISTS(SELECT 1 FROM document_links dl WHERE dl.proposal_version_id = v.id AND dl.link_purposes_json ? 'tech_agreement'),
      'items', COALESCE((SELECT jsonb_agg(DISTINCT li.project_item_id) FROM quote_lines l JOIN quote_line_items li ON li.quote_line_id = l.id
        WHERE l.proposal_version_id = v.id AND l.response_type = 'offered' AND li.coverage_role IN ('supply_primary', 'supply_included')
        AND (l.pricing_role IN ('free_of_charge', 'included_in_line') OR (l.pricing_role IN ('single_item', 'bundle_total')
          AND (l.unit_price_decimal IS NOT NULL OR l.supplier_line_total_minor IS NOT NULL)))), '[]')))
      FROM supplier_proposals sp JOIN proposal_versions v ON v.id = sp.latest_version_id WHERE sp.invitation_id = i.id AND sp.status = 'active'), '[]')
  ) ORDER BY p.name, s.name, r.round_no DESC), '[]')
  FROM projects p
  JOIN project_members m ON m.project_id = p.id AND m.user_id = uid AND m.can_view_price
  JOIN rfq_invitations i ON i.project_id = p.id
  JOIN suppliers s ON s.id = i.supplier_id
  JOIN rfq_rounds r ON r.id = i.round_id
  LEFT JOIN project_suppliers ps ON ps.project_id = p.id AND ps.supplier_id = i.supplier_id
  LEFT JOIN rfq_event_suppliers es ON es.project_id = p.id AND es.event_key = r.event_key AND es.supplier_id = i.supplier_id
  WHERE (p.id = pid OR (pid IS NULL AND p.status = 'active'));
$$;

-- ============================================================
-- 3) v2_cmd_record_correspondence: reject system withdrawal/stop notices as anchors
-- ============================================================
CREATE OR REPLACE FUNCTION v2_cmd_record_correspondence(p_payload jsonb)
RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER
AS $$
DECLARE
  v_project_id uuid := (p_payload->>'projectId')::uuid;
  v_inv_id uuid := (p_payload->>'invitationId')::uuid;
  v_direction varchar(16) := p_payload->>'direction';
  v_event_type varchar(32) := p_payload->>'eventType';
  v_delivery_status varchar(24) := COALESCE(
    NULLIF(p_payload->>'deliveryStatus', ''),
    CASE WHEN (p_payload->>'direction') = 'inbound' THEN 'received' ELSE 'notified' END
  );
  v_corr_id uuid := gen_random_uuid();
  req correspondence%ROWTYPE;
  inv rfq_invitations%ROWTYPE;
  parent correspondence%ROWTYPE;
  sid uuid := (p_payload->>'targetProposalId')::uuid;
  basis uuid := (p_payload->>'basedOnScopeId')::uuid;
  parent_id uuid := (p_payload->>'supplementTo')::uuid;
  at_time timestamptz(3) := COALESCE(NULLIF(p_payload->>'occurredAt', '')::timestamptz, clock_timestamp());
  idem text := NULLIF(btrim(p_payload->>'idempotencyKey'), '');
  actor text := NULLIF(btrim(p_payload->>'actorId'), '');
  is_update boolean;
  docs jsonb := COALESCE(p_payload->'documentLinks', '[]');
  v_doc jsonb;
  v_clar_id uuid;
  prior correspondence%ROWTYPE;
  v_final_lock integer;
BEGIN
  SELECT * INTO inv FROM rfq_invitations WHERE id = v_inv_id AND project_id = v_project_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND: invitation not found'; END IF;
  IF NOT (v2_rls_is_trusted_service_caller() OR v2_rls_can_write_price(v_project_id)) THEN
    RAISE EXCEPTION 'FORBIDDEN: 需要看价和写入权限'; END IF;

  SELECT * INTO prior FROM correspondence WHERE invitation_id = v_inv_id AND idempotency_key = idem;
  IF FOUND THEN
    IF prior.payload_hash IS DISTINCT FROM p_payload->>'payloadHash'
       OR (prior.target_proposal_id IS NOT NULL AND NOT EXISTS(SELECT FROM command_receipts
         WHERE project_id = v_project_id AND command_type = 'supplier_update' AND idempotency_key = prior.id::text
           AND response_json->>'actorId' = actor AND (v2_rls_is_trusted_service_caller() OR actor = v2_rls_uid())))
    THEN RAISE EXCEPTION 'IDEMPOTENCY_CONFLICT'; END IF;
    RETURN jsonb_build_object(
      'ok', true,
      'correspondenceId', prior.id,
      'invitationLockVersion', inv.lock_version,
      'replayed', true
    );
  END IF;

  IF parent_id IS NOT NULL THEN
    SELECT * INTO parent FROM correspondence WHERE id = parent_id AND invitation_id = v_inv_id
      AND direction = 'inbound' AND delivery_status = 'received' AND supplement_to IS NULL;
    IF NOT FOUND OR v_event_type IS DISTINCT FROM 'inbound_files' OR jsonb_array_length(docs) = 0 OR parent_id = v_corr_id
       OR at_time < COALESCE(parent.occurred_at, parent._created_at) THEN
      RAISE EXCEPTION 'LOCK_CONFLICT: 请选择有效主来件并核对补件时间与文件'; END IF;
  END IF;

  is_update := v_event_type = 'supplier_update' OR COALESCE(parent.event_type = 'supplier_update', false);
  IF is_update THEN
    IF parent_id IS NOT NULL THEN
      IF (sid IS NOT NULL AND sid <> parent.target_proposal_id) OR (basis IS NOT NULL AND basis <> parent.based_on_scope_id)
        OR EXISTS (SELECT FROM proposal_versions WHERE primary_correspondence_id = parent_id) THEN
        RAISE EXCEPTION 'LOCK_CONFLICT: 主动更新已发布或方案与范围不符'; END IF;
      sid := parent.target_proposal_id;
      basis := parent.based_on_scope_id;
    END IF;
    IF actor IS NULL OR (NOT v2_rls_is_trusted_service_caller() AND actor IS DISTINCT FROM v2_rls_uid())
       OR NOT EXISTS(SELECT FROM project_members WHERE project_id = v_project_id AND user_id = actor
         AND role IN ('owner', 'editor') AND can_view_price)
      THEN RAISE EXCEPTION 'FORBIDDEN: 登记身份不符'; END IF;
    IF v_direction IS DISTINCT FROM 'inbound' OR v_delivery_status IS DISTINCT FROM 'received'
       OR p_payload->>'requestId' IS NOT NULL OR jsonb_array_length(COALESCE(p_payload->'answeredClarificationIds', '[]')) <> 0
       OR sid IS NULL OR basis IS NULL OR inv.current_scope_correspondence_id IS DISTINCT FROM basis
       OR inv.lock_version IS DISTINCT FROM (p_payload->>'expectedLockVersion')::integer
       OR idem IS NULL OR NULLIF(btrim(p_payload->>'payloadHash'), '') IS NULL
       OR COALESCE(p_payload->>'summary', '') !~ '[^[:space:]]' OR jsonb_array_length(docs) = 0
       OR NOT EXISTS (SELECT FROM correspondence WHERE invitation_id = v_inv_id AND id = basis
          AND direction = 'outbound' AND delivery_status = 'notified' AND event_type IN ('initial_rfq', 'scope_change')
          AND COALESCE(occurred_at, _created_at) <= at_time) THEN
      RAISE EXCEPTION 'LOCK_CONFLICT: 主动更新须有当前方案、范围、锁、摘要和原件，不能关联我方要求'; END IF;
    PERFORM 1 FROM supplier_proposals WHERE id = sid AND invitation_id = v_inv_id AND latest_version_id IS NOT NULL FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'LOCK_CONFLICT: 本方案尚无首报或不属于本轮'; END IF;
  ELSIF sid IS NOT NULL OR basis IS NOT NULL OR v_event_type IS NULL
     OR (v_direction = 'inbound') IS DISTINCT FROM (v_event_type IN ('inbound_files', 'clarification_in'))
     OR v_event_type NOT IN ('inbound_files', 'clarification_in', 'follow_up', 'clarification_out')
     OR (v_direction = 'inbound') IS DISTINCT FROM (v_delivery_status = 'received') THEN
    RAISE EXCEPTION 'LOCK_CONFLICT: 请核对往来方向和类型';
  END IF;

  IF NOT v2_check_invitation_writable(v_project_id, v_inv_id, sid) THEN
    RAISE EXCEPTION 'LOCK_CONFLICT: 当前轮次或方案不可写'; END IF;

  IF v_direction = 'inbound' AND NOT is_update THEN
    -- Channel-neutral explicit outbound requests anchor replies, excluding system withdrawal/stop notices.
    SELECT * INTO req FROM correspondence WHERE id = (p_payload->>'requestId')::uuid AND invitation_id = v_inv_id
      AND direction = 'outbound' AND delivery_status = 'notified'
      AND event_type IN ('initial_rfq', 'scope_change', 'clarification_out', 'follow_up')
      AND NOT (event_type = 'follow_up' AND TRIM(COALESCE(summary, '')) IN ('撤回澄清', '停询通知', '撤回本轮询价'));
    IF NOT FOUND OR NOT EXISTS (SELECT 1 FROM correspondence c WHERE c.invitation_id = v_inv_id
      AND c.direction = 'outbound' AND c.delivery_status = 'notified' AND c.event_type IN ('initial_rfq', 'scope_change')
      AND COALESCE(c.occurred_at, c._created_at) <= COALESCE(req.occurred_at, req._created_at)) THEN
      RAISE EXCEPTION 'LOCK_CONFLICT: 请先登记本轮已发询价和对应的我方要求';
    END IF;
    IF COALESCE(req.occurred_at, req._created_at) > at_time THEN
      RAISE EXCEPTION 'LOCK_CONFLICT: 回复时间早于我方要求';
    END IF;
    IF parent_id IS NOT NULL THEN
      IF parent.request_id IS DISTINCT FROM req.id AND NOT EXISTS (
        SELECT FROM proposal_versions WHERE primary_correspondence_id = parent.id AND request_id = req.id
      ) THEN RAISE EXCEPTION 'LOCK_CONFLICT: 补件与我方要求不符'; END IF;
    ELSIF req.event_type <> 'clarification_out' AND (
      EXISTS (SELECT FROM correspondence c WHERE c.request_id = req.id AND c.direction = 'inbound'
        AND c.delivery_status = 'received' AND (c.event_type <> 'clarification_in' OR v_event_type <> 'inbound_files'))
      OR EXISTS (SELECT FROM proposal_versions v WHERE v.invitation_id = v_inv_id AND v.request_id = req.id)
    ) THEN RAISE EXCEPTION 'LOCK_CONFLICT: 此要求已有回复，补件请选择原回复'; END IF;
    IF EXISTS (SELECT 1 FROM jsonb_array_elements_text(COALESCE(p_payload->'answeredClarificationIds', '[]')) x
      WHERE NOT EXISTS (SELECT 1 FROM clarification_refs r JOIN clarifications q ON q.id = r.clarification_id
        WHERE r.clarification_id = x::uuid AND r.correspondence_id = req.id AND r.ref_role = 'outbound_correspondence'
          AND q.status IN ('sent', 'replied_pending_verify') AND q.scope_kind = 'supplier')) THEN
      RAISE EXCEPTION 'LOCK_CONFLICT: 澄清答复与我方要求不符';
    END IF;
  END IF;

  INSERT INTO correspondence (
    id, project_id, invitation_id, direction, event_type, delivery_status,
    target_proposal_id, based_on_scope_id, request_id, supplement_to, idempotency_key, payload_hash, occurred_at, channel, actor_name, summary, detail_note
  ) VALUES (
    v_corr_id, v_project_id, v_inv_id, v_direction, v_event_type, v_delivery_status,
    sid, basis, req.id, parent_id, idem, p_payload->>'payloadHash',
    at_time,
    COALESCE(NULLIF(p_payload->>'channel', ''), 'wechat'),
    NULLIF(p_payload->>'actorName', ''),
    p_payload->>'summary',
    NULLIF(p_payload->>'detailNote', '')
  );

  IF p_payload ? 'documentLinks' AND jsonb_typeof(p_payload->'documentLinks') = 'array' THEN
    FOR v_doc IN SELECT * FROM jsonb_array_elements(p_payload->'documentLinks') LOOP
      PERFORM 1 FROM documents d WHERE d.project_id = v_project_id AND d.id = (v_doc->>'documentId')::uuid
        AND d.doc_scope = 'project' AND (d.supplier_id IS NULL OR d.supplier_id = inv.supplier_id)
        AND (NOT is_update OR (d.contains_price AND d.content_sha256 ~ '^[a-f0-9]{64}$'
          AND d.file_size > 0 AND NULLIF(btrim(d.storage_path), '') IS NOT NULL)) FOR SHARE;
      IF NOT FOUND OR EXISTS (SELECT FROM document_links WHERE correspondence_id = v_corr_id
         AND document_id = (v_doc->>'documentId')::uuid) THEN
        RAISE EXCEPTION 'LOCK_CONFLICT: 附件重复、原件未受保护或厂家不一致'; END IF;
      INSERT INTO document_links (project_id, document_id, link_purposes_json, correspondence_id)
      VALUES (
        v_project_id,
        (v_doc->>'documentId')::uuid,
        COALESCE(v_doc->'purposes', '["other"]'::jsonb),
        v_corr_id
      );
    END LOOP;
  END IF;

  IF v_direction = 'inbound' AND p_payload ? 'answeredClarificationIds' AND jsonb_typeof(p_payload->'answeredClarificationIds') = 'array' THEN
    FOR v_clar_id IN SELECT elem::uuid FROM jsonb_array_elements_text(p_payload->'answeredClarificationIds') AS elem LOOP
      UPDATE clarifications
      SET status = CASE WHEN status IN ('open', 'sent') THEN 'replied_pending_verify' ELSE status END,
          supplier_reply_summary = COALESCE(NULLIF(p_payload->>'summary', ''), supplier_reply_summary),
          lock_version = lock_version + 1
      WHERE id = v_clar_id AND invitation_id = v_inv_id AND project_id = v_project_id;

      IF FOUND THEN
        INSERT INTO clarification_refs (project_id, invitation_id, clarification_id, ref_role, correspondence_id)
        VALUES (v_project_id, v_inv_id, v_clar_id, 'inbound_correspondence', v_corr_id)
        ON CONFLICT DO NOTHING;
      END IF;
    END LOOP;
  END IF;

  v_final_lock := inv.lock_version;
  IF is_update THEN
    UPDATE rfq_invitations SET lock_version = lock_version + 1 WHERE id = v_inv_id RETURNING lock_version INTO v_final_lock;
    INSERT INTO command_receipts(project_id, command_type, idempotency_key, payload_hash, response_json)
      VALUES(v_project_id, 'supplier_update', v_corr_id::text, p_payload->>'payloadHash',
        jsonb_build_object('correspondenceId', v_corr_id, 'actorId', actor, 'registrationKey', idem));
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'correspondenceId', v_corr_id,
    'invitationLockVersion', v_final_lock
  );
END;
$$;

-- ============================================================
-- 4) v2_check_response_request: reject system withdrawal/stop notices as anchors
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
    NEW.record_change_reason := 'entry_correction';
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

-- ============================================================
-- 5) v2_carry_round_tasks: carry ALL unresolved applicable tasks + preserve reply summary & replied_pending_verify
-- ============================================================
CREATE OR REPLACE FUNCTION v2_carry_round_tasks(
  p_project_id uuid,
  p_from_inv_id uuid,
  p_to_inv_id uuid,
  p_to_scope_corr_id uuid,
  p_carry_ids uuid[],
  p_actor_id text,
  p_actor_name text,
  p_letter_summary text
) RETURNS int LANGUAGE plpgsql SECURITY INVOKER AS $$
DECLARE
  v_from_round_no int := 1;
  v_to_round_no int := 2;
  v_to_item_ids uuid[];
  v_old clarifications%ROWTYPE;
  v_old_ctx jsonb;
  v_old_items uuid[];
  v_kept_items uuid[];
  v_kept_codes jsonb;
  v_explicit boolean;
  v_is_whole boolean;
  v_should_carry boolean;
  v_new_ctx jsonb;
  v_new_id uuid;
  v_new_status varchar(32);
  v_carried_count int := 0;
BEGIN
  IF p_from_inv_id IS NULL OR p_to_inv_id IS NULL OR p_to_scope_corr_id IS NULL THEN
    RETURN 0;
  END IF;

  SELECT r.round_no INTO v_from_round_no
  FROM rfq_invitations i JOIN rfq_rounds r ON r.id = i.round_id
  WHERE i.id = p_from_inv_id AND i.project_id = p_project_id;

  SELECT r.round_no INTO v_to_round_no
  FROM rfq_invitations i JOIN rfq_rounds r ON r.id = i.round_id
  WHERE i.id = p_to_inv_id AND i.project_id = p_project_id;

  SELECT COALESCE(array_agg(DISTINCT project_item_id), ARRAY[]::uuid[])
  INTO v_to_item_ids
  FROM scope_items
  WHERE project_id = p_project_id AND correspondence_id = p_to_scope_corr_id;

  FOR v_old IN
    SELECT * FROM clarifications
    WHERE project_id = p_project_id
      AND invitation_id = p_from_inv_id
      AND status NOT IN ('resolved', 'accepted_deviation')
    ORDER BY _created_at ASC, id ASC
    FOR UPDATE
  LOOP
    v_old_ctx := COALESCE(v_old.review_context, '{}'::jsonb);
    IF v_old_ctx ? 'carriedToClarificationId' THEN
      CONTINUE;
    END IF;

    v_explicit := (p_carry_ids IS NOT NULL AND v_old.id = ANY(p_carry_ids));
    v_is_whole := (v_old_ctx->>'wholeOffer' = 'true');

    SELECT COALESCE(array_agg(DISTINCT x), ARRAY[]::uuid[]) INTO v_old_items
    FROM (
      SELECT elem::uuid AS x
      FROM jsonb_array_elements_text(
        CASE WHEN jsonb_typeof(v_old_ctx->'itemIds') = 'array' THEN v_old_ctx->'itemIds' ELSE '[]'::jsonb END
      ) AS elem
      WHERE NULLIF(TRIM(elem), '') IS NOT NULL
      UNION
      SELECT cr.project_item_id AS x
      FROM clarification_refs cr
      WHERE cr.clarification_id = v_old.id AND cr.ref_role = 'target_item' AND cr.project_item_id IS NOT NULL
    ) sub;

    IF cardinality(v_old_items) > 0 THEN
      SELECT COALESCE(array_agg(x ORDER BY x), ARRAY[]::uuid[]) INTO v_kept_items
      FROM unnest(v_old_items) AS x
      WHERE x = ANY(v_to_item_ids);
    ELSE
      v_kept_items := ARRAY[]::uuid[];
    END IF;

    -- Carry forward ALL unresolved R1 tasks whose scope applies to the next round.
    v_should_carry := v_explicit OR v_is_whole OR cardinality(v_old_items) = 0 OR cardinality(v_kept_items) > 0;

    IF v_should_carry THEN
      v_new_ctx := v_old_ctx - 'proposalId' - 'versionId' - 'lineId' - 'lineIds' - 'decision' - 'decisions';
      IF cardinality(v_kept_items) > 0 THEN
        SELECT COALESCE(jsonb_agg(COALESCE(NULLIF(TRIM(si.snapshot_item_code), ''), pi.item_code)
               ORDER BY COALESCE(NULLIF(TRIM(si.snapshot_item_code), ''), pi.item_code)), '[]'::jsonb)
        INTO v_kept_codes
        FROM scope_items si
        JOIN project_items pi ON pi.id = si.project_item_id
        WHERE si.correspondence_id = p_to_scope_corr_id
          AND si.project_item_id = ANY(v_kept_items);
        v_new_ctx := v_new_ctx || jsonb_build_object(
          'itemIds', to_jsonb(v_kept_items),
          'itemCodes', v_kept_codes
        );
      ELSIF cardinality(v_old_items) > 0 THEN
        -- Explicitly carried (or wholeOffer) even though original item wasn't in R2 scope: keep as whole-round note
        v_new_ctx := (v_new_ctx - 'itemIds' - 'itemCodes') || jsonb_build_object('wholeOffer', true);
      END IF;

      v_new_ctx := v_new_ctx || jsonb_build_object(
        'carriedFromClarificationId', v_old.id::text,
        'carriedFromInvitationId', p_from_inv_id::text,
        'carriedFromRoundNo', COALESCE(v_from_round_no, 1)
      );

      v_new_status := CASE
        WHEN v_explicit AND v_old.scope_kind = 'supplier' THEN 'sent'
        WHEN v_old.status = 'replied_pending_verify' AND NOT v_explicit THEN 'replied_pending_verify'
        ELSE 'open'
      END;

      INSERT INTO clarifications (
        project_id, invitation_id, scope_kind, issue_type, question,
        outbound_summary, supplier_reply_summary, status, owner_user_id, owner_name,
        due_date, source_document_id, source_page_ref, review_context
      ) VALUES (
        p_project_id, p_to_inv_id, v_old.scope_kind, v_old.issue_type, v_old.question,
        CASE WHEN v_new_status = 'sent' THEN COALESCE(NULLIF(TRIM(p_letter_summary), ''), format('并入第 %s 轮询价函', v_to_round_no)) ELSE NULL END,
        v_old.supplier_reply_summary,
        v_new_status, COALESCE(NULLIF(p_actor_id, ''), v_old.owner_user_id),
        COALESCE(NULLIF(p_actor_name, ''), v_old.owner_name),
        v_old.due_date, v_old.source_document_id, v_old.source_page_ref,
        NULLIF(v_new_ctx, '{}'::jsonb)
      ) RETURNING id INTO v_new_id;

      IF cardinality(v_kept_items) > 0 THEN
        INSERT INTO clarification_refs (project_id, invitation_id, clarification_id, ref_role, project_item_id)
        SELECT p_project_id, p_to_inv_id, v_new_id, 'target_item', x
        FROM unnest(v_kept_items) AS x
        ON CONFLICT DO NOTHING;
      END IF;

      IF v_new_status = 'sent' THEN
        INSERT INTO clarification_refs (project_id, invitation_id, clarification_id, ref_role, correspondence_id)
        VALUES (p_project_id, p_to_inv_id, v_new_id, 'outbound_correspondence', p_to_scope_corr_id)
        ON CONFLICT DO NOTHING;
      END IF;

      UPDATE clarifications
      SET status = 'resolved',
          resolved_at = CURRENT_TIMESTAMP,
          resolved_by = NULLIF(p_actor_id, ''),
          resolution_note = format('已随第 %s 轮询价结转至新一轮继续跟进', v_to_round_no),
          review_context = v_old_ctx || jsonb_build_object(
            'decision', 'carried_to_next_round',
            'carriedToClarificationId', v_new_id::text,
            'supersededByRoundNo', v_to_round_no
          ),
          lock_version = lock_version + 1
      WHERE id = v_old.id;

      v_carried_count := v_carried_count + 1;
    ELSE
      UPDATE clarifications
      SET status = 'resolved',
          resolved_at = CURRENT_TIMESTAMP,
          resolved_by = NULLIF(p_actor_id, ''),
          resolution_note = format('已进入第 %s 轮询价，关联设备未纳入新一轮范围，旧轮归档', v_to_round_no),
          review_context = v_old_ctx || jsonb_build_object(
            'decision', 'superseded_by_next_round',
            'supersededByRoundNo', v_to_round_no
          ),
          lock_version = lock_version + 1
      WHERE id = v_old.id;
    END IF;
  END LOOP;

  RETURN v_carried_count;
END $$;

-- ============================================================
-- 6) v2_cmd_open_next_round: SQL-side formal letter + attachment guard
-- ============================================================
CREATE OR REPLACE FUNCTION v2_cmd_open_next_round(p_payload jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
AS $$
DECLARE
  v_project_id uuid := (p_payload->>'projectId')::uuid;
  v_source_round_id uuid := (p_payload->>'sourceRoundId')::uuid;
  v_target_title varchar(200) := NULLIF(p_payload->>'title', '');
  v_notify boolean := COALESCE((p_payload->>'notifyImmediately')::boolean, false);
  v_enforce_next_letter boolean := COALESCE((p_payload->>'enforceNextRoundLetter')::boolean, false);
  v_occurred_at timestamptz := COALESCE(NULLIF(p_payload->>'occurredAt', '')::timestamptz, CURRENT_TIMESTAMP);
  v_due_date varchar(32) := NULLIF(p_payload->>'dueDate', '');
  v_channel varchar(32) := COALESCE(NULLIF(p_payload->>'channel', ''), 'wechat');
  v_actor_id text := NULLIF(p_payload->>'actorId', '');
  v_actor_name varchar(120) := NULLIF(p_payload->>'actorName', '');
  v_summary text := NULLIF(p_payload->>'summary', '');
  v_notes text := NULLIF(p_payload->>'notes', '');
  v_idem_key varchar(128) := NULLIF(p_payload->>'idempotencyKey', '');
  v_payload_hash varchar(64) := COALESCE(NULLIF(p_payload->>'payloadHash', ''), '');
  v_carry_json jsonb := CASE WHEN jsonb_typeof(p_payload->'carryClarificationIds') = 'array' THEN p_payload->'carryClarificationIds' ELSE '[]'::jsonb END;
  v_carry_ids uuid[];
  v_receipt record;
  v_src_round record;
  v_target_round_no int;
  v_target_round record;
  v_target_round_id uuid;
  v_entry jsonb;
  v_src_inv_id uuid;
  v_expected_scope_id uuid;
  v_upgrade_ids uuid[];
  v_versions uuid[];
  v_expected_versions uuid[];
  v_src_inv record;
  v_existing_inv rfq_invitations%ROWTYPE;
  v_ps record;
  v_es record;
  v_new_inv_id uuid;
  v_new_corr_id uuid;
  v_si record;
  v_chosen_rev_id uuid;
  v_draft_items jsonb;
  v_copied_count int;
  v_doc jsonb;
  v_effective_summary text;
  v_created_inv_ids uuid[] := ARRAY[]::uuid[];
  v_resp jsonb;
BEGIN
  SELECT * INTO v_src_round
  FROM rfq_rounds
  WHERE id = v_source_round_id AND project_id = v_project_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_FOUND: source rfq round not found';
  END IF;

  IF v_idem_key IS NOT NULL THEN
    SELECT payload_hash, response_json INTO v_receipt
    FROM command_receipts
    WHERE project_id = v_project_id AND command_type = 'open_next_round' AND idempotency_key = v_idem_key;
    IF FOUND THEN
      IF v_payload_hash <> '' AND v_receipt.payload_hash <> '' AND v_receipt.payload_hash <> v_payload_hash THEN
        RAISE EXCEPTION 'IDEMPOTENCY_CONFLICT: same idempotencyKey with different payload';
      END IF;
      RETURN v_receipt.response_json || jsonb_build_object('replayed', true);
    END IF;
  END IF;

  SELECT COALESCE(array_agg(elem::uuid), ARRAY[]::uuid[]) INTO v_carry_ids
  FROM jsonb_array_elements_text(v_carry_json) AS elem
  WHERE NULLIF(TRIM(elem), '') IS NOT NULL;

  v_target_round_no := v_src_round.round_no + 1;

  IF v_enforce_next_letter AND v_notify THEN
    IF v_channel <> 'letter' THEN
      RAISE EXCEPTION 'INVALID_CHANNEL: 第 % 轮询价正式发出必须使用正式书面发函（channel=letter）', v_target_round_no;
    END IF;
    IF jsonb_typeof(COALESCE(p_payload->'documentLinks', '[]'::jsonb)) <> 'array'
       OR jsonb_array_length(COALESCE(p_payload->'documentLinks', '[]'::jsonb)) = 0 THEN
      RAISE EXCEPTION 'INVALID_ATTACHMENT: 第 % 轮询价正式发出前必须上传实发询价函附件', v_target_round_no;
    END IF;
  END IF;

  SELECT * INTO v_target_round
  FROM rfq_rounds
  WHERE project_id = v_project_id
    AND event_key = v_src_round.event_key
    AND round_no = v_target_round_no
  FOR UPDATE;

  IF FOUND THEN
    IF v_target_round.status <> 'active' THEN
      RAISE EXCEPTION 'TARGET_ROUND_CLOSED: target round R% is already %', v_target_round_no, v_target_round.status;
    END IF;
    v_target_round_id := v_target_round.id;
  ELSE
    v_target_round_id := gen_random_uuid();
    INSERT INTO rfq_rounds (
      id, project_id, event_key, title, round_no, source_package_id, status, notes
    ) VALUES (
      v_target_round_id, v_project_id, v_src_round.event_key,
      COALESCE(v_target_title, format('%s（第 %s 轮）', v_src_round.title, v_target_round_no)),
      v_target_round_no, v_src_round.source_package_id, 'active', v_notes
    );
  END IF;

  FOR v_entry IN
    SELECT value
    FROM jsonb_array_elements(p_payload->'entries') AS value
    ORDER BY (value->>'sourceInvitationId')::uuid
  LOOP
    v_src_inv_id := (v_entry->>'sourceInvitationId')::uuid;
    v_expected_scope_id := NULLIF(v_entry->>'expectedSourceScopeId', '')::uuid;

    SELECT COALESCE(array_agg(elem::uuid), ARRAY[]::uuid[]) INTO v_upgrade_ids
    FROM jsonb_array_elements_text(COALESCE(v_entry->'upgradeRevisionItemIds', '[]'::jsonb)) AS elem;

    SELECT * INTO v_src_inv
    FROM rfq_invitations
    WHERE id = v_src_inv_id AND project_id = v_project_id AND round_id = v_source_round_id
    FOR UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'INVALID_SOURCE_INVITATION: invitation % does not belong to source round', v_src_inv_id;
    END IF;

    SELECT * INTO v_ps
    FROM project_suppliers
    WHERE project_id = v_project_id AND supplier_id = v_src_inv.supplier_id;
    IF FOUND AND v_ps.participation_status = 'excluded' THEN
      RAISE EXCEPTION 'SUPPLIER_EXCLUDED: supplier is excluded from this project';
    END IF;

    SELECT * INTO v_es
    FROM rfq_event_suppliers
    WHERE project_id = v_project_id AND event_key = v_src_round.event_key AND supplier_id = v_src_inv.supplier_id;
    IF FOUND AND v_es.stage = 'eliminated' THEN
      RAISE EXCEPTION 'SUPPLIER_ELIMINATED: supplier is eliminated in this sourcing event';
    END IF;

    IF v_src_inv.current_scope_correspondence_id IS NULL THEN
      RAISE EXCEPTION 'SOURCE_SCOPE_REQUIRED: source invitation % has no notified scope to carry into R%', v_src_inv_id, v_target_round_no;
    END IF;

    IF v_expected_scope_id IS NOT NULL AND v_src_inv.current_scope_correspondence_id <> v_expected_scope_id THEN
      RAISE EXCEPTION 'SCOPE_CHAIN_CONFLICT: source scope changed since preview; please refresh';
    END IF;

    PERFORM 1 FROM supplier_proposals
      WHERE project_id = v_project_id AND invitation_id = v_src_inv_id
      ORDER BY id FOR UPDATE;
    SELECT COALESCE(array_agg(latest_version_id ORDER BY latest_version_id), ARRAY[]::uuid[])
      INTO v_versions FROM supplier_proposals
      WHERE project_id = v_project_id AND invitation_id = v_src_inv_id
        AND status = 'active' AND latest_version_id IS NOT NULL;
    IF v_entry ? 'expectedQuoteVersionIds' THEN
      SELECT COALESCE(array_agg(elem::uuid ORDER BY elem::uuid), ARRAY[]::uuid[])
        INTO v_expected_versions
        FROM jsonb_array_elements_text(v_entry->'expectedQuoteVersionIds') AS elem;
      IF v_versions <> v_expected_versions THEN
        RAISE EXCEPTION 'SCOPE_CHAIN_CONFLICT: 报价已更新，请重新查看本轮设备';
      END IF;
    END IF;

    -- Reuse shell cleanly if a previous unissued draft for this round was discarded (status='declined', scope IS NULL)
    SELECT * INTO v_existing_inv
    FROM rfq_invitations
    WHERE round_id = v_target_round_id AND supplier_id = v_src_inv.supplier_id
    FOR UPDATE;

    IF FOUND THEN
      IF v_existing_inv.status = 'declined'
         AND v_existing_inv.current_scope_correspondence_id IS NULL
         AND NOT EXISTS (SELECT 1 FROM supplier_proposals WHERE invitation_id = v_existing_inv.id) THEN
        v_new_inv_id := v_existing_inv.id;
        UPDATE rfq_invitations
        SET owner_user_id = v_src_inv.owner_user_id,
            owner_name = COALESCE(v_actor_name, v_src_inv.owner_name),
            due_date = v_due_date,
            status = 'draft',
            predecessor_invitation_id = v_src_inv.id,
            copied_from_scope_id = v_src_inv.current_scope_correspondence_id,
            lock_version = lock_version + 1
        WHERE id = v_new_inv_id;
      ELSE
        RAISE EXCEPTION 'LOCK_CONFLICT: 该厂家在第 % 轮已存在询价记录，请直接在该轮办理', v_target_round_no;
      END IF;
    ELSE
      v_new_inv_id := gen_random_uuid();
      INSERT INTO rfq_invitations (
        id, project_id, round_id, supplier_id,
        owner_user_id, owner_name, due_date, status,
        predecessor_invitation_id, copied_from_scope_id
      ) VALUES (
        v_new_inv_id, v_project_id, v_target_round_id, v_src_inv.supplier_id,
        v_src_inv.owner_user_id, COALESCE(v_actor_name, v_src_inv.owner_name), v_due_date, 'draft',
        v_src_inv.id, v_src_inv.current_scope_correspondence_id
      );
    END IF;

    v_new_corr_id := gen_random_uuid();
    v_draft_items := '[]'::jsonb;
    v_copied_count := 0;
    v_effective_summary := COALESCE(v_summary, format('发起第 %s 轮询价', v_target_round_no));

    IF v_notify THEN
      INSERT INTO correspondence (
        id, project_id, invitation_id, direction, event_type, delivery_status,
        occurred_at, channel, actor_name, summary, detail_note
      ) VALUES (
        v_new_corr_id, v_project_id, v_new_inv_id, 'outbound', 'initial_rfq', 'notified',
        v_occurred_at, v_channel, COALESCE(v_actor_name, v_src_inv.owner_name),
        v_effective_summary, v_notes
      );
    END IF;

    FOR v_si IN
      WITH follow AS (
        SELECT project_item_id FROM scope_items
        WHERE correspondence_id = v_src_inv.current_scope_correspondence_id
          AND cardinality(v_versions) = 0
        UNION
        SELECT li.project_item_id
        FROM quote_lines l
        JOIN quote_line_items li ON li.quote_line_id = l.id
          AND li.proposal_version_id = l.proposal_version_id AND li.project_id = l.project_id
        WHERE l.project_id = v_project_id AND l.proposal_version_id = ANY(v_versions)
          AND li.coverage_role IN ('supply_primary','supply_included')
          AND l.response_type = 'offered'
          AND (l.pricing_role IN ('included_in_line','free_of_charge')
            OR (l.pricing_role IN ('single_item','bundle_total')
              AND (l.supplier_line_total_minor IS NOT NULL OR l.unit_price_decimal IS NOT NULL)))
      )
      SELECT pi.id AS project_item_id,
        COALESCE(si.item_requirement_revision_id, pi.current_revision_id) AS item_requirement_revision_id,
        si.source_package_id, si.source_package_name, si.inquiry_quantity, pi.current_revision_id
      FROM follow f JOIN project_items pi ON pi.id = f.project_item_id AND pi.project_id = v_project_id
      LEFT JOIN scope_items si ON si.project_item_id = f.project_item_id
        AND si.correspondence_id = v_src_inv.current_scope_correspondence_id
      ORDER BY pi.id
    LOOP
      IF v_si.project_item_id = ANY(v_upgrade_ids) AND v_si.current_revision_id IS NOT NULL THEN
        v_chosen_rev_id := v_si.current_revision_id;
      ELSE
        v_chosen_rev_id := v_si.item_requirement_revision_id;
      END IF;

      IF v_notify THEN
        INSERT INTO scope_items (
          project_id, invitation_id, correspondence_id, project_item_id,
          item_requirement_revision_id, source_package_id, source_package_name,
          inquiry_quantity, change_kind
        ) VALUES (
          v_project_id, v_new_inv_id, v_new_corr_id, v_si.project_item_id,
          v_chosen_rev_id, v_si.source_package_id, v_si.source_package_name,
          v_si.inquiry_quantity,
          CASE WHEN v_chosen_rev_id <> v_si.item_requirement_revision_id THEN 'amended' ELSE 'initial' END
        );
      ELSE
        v_draft_items := v_draft_items || jsonb_build_array(
          jsonb_build_object(
            'projectItemId', v_si.project_item_id,
            'itemRequirementRevisionId', v_chosen_rev_id,
            'sourcePackageId', v_si.source_package_id,
            'sourcePackageName', v_si.source_package_name,
            'inquiryQuantity', v_si.inquiry_quantity
          )
        );
      END IF;
      v_copied_count := v_copied_count + 1;
    END LOOP;

    IF v_copied_count = 0 THEN
      RAISE EXCEPTION 'EMPTY_SCOPE: source invitation % scope has 0 items', v_src_inv_id;
    END IF;

    IF v_notify THEN
      UPDATE rfq_invitations
      SET current_scope_correspondence_id = v_new_corr_id, status = 'sent_waiting', lock_version = lock_version + 1
      WHERE id = v_new_inv_id;

      PERFORM v2_carry_round_tasks(
        v_project_id,
        v_src_inv.id,
        v_new_inv_id,
        v_new_corr_id,
        v_carry_ids,
        v_actor_id,
        COALESCE(v_actor_name, v_src_inv.owner_name),
        v_effective_summary
      );
    ELSE
      INSERT INTO correspondence (
        id, project_id, invitation_id, direction, event_type, delivery_status,
        pending_scope_payload_json, channel, actor_name, summary, detail_note
      ) VALUES (
        v_new_corr_id, v_project_id, v_new_inv_id, 'outbound', 'initial_rfq', 'pending_notify',
        jsonb_build_object(
          'expectedPrevScopeId', NULL,
          'upsertItems', v_draft_items,
          'removeItemIds', '[]'::jsonb,
          'carryClarificationIds', v_carry_json
        ),
        v_channel, COALESCE(v_actor_name, v_src_inv.owner_name),
        COALESCE(v_summary, format('第 %s 轮待发范围草稿（继承第 %s 轮 %s 项）', v_target_round_no, v_src_round.round_no, v_copied_count)),
        v_notes
      );
    END IF;

    IF p_payload ? 'documentLinks' AND jsonb_typeof(p_payload->'documentLinks') = 'array' THEN
      FOR v_doc IN SELECT * FROM jsonb_array_elements(p_payload->'documentLinks') LOOP
        INSERT INTO document_links (project_id, document_id, link_purposes_json, correspondence_id)
        VALUES (
          v_project_id,
          (v_doc->>'documentId')::uuid,
          COALESCE(v_doc->'purposes', '["rfq_outbound"]'::jsonb),
          v_new_corr_id
        );
      END LOOP;
    END IF;

    v_created_inv_ids := array_append(v_created_inv_ids, v_new_inv_id);
  END LOOP;

  IF COALESCE(array_length(v_created_inv_ids, 1), 0) = 0 THEN
    RAISE EXCEPTION 'EMPTY_ENTRIES: at least one source invitation must be provided';
  END IF;

  v_resp := jsonb_build_object(
    'ok', true,
    'replayed', false,
    'roundId', v_target_round_id,
    'roundNo', v_target_round_no,
    'invitationIds', to_jsonb(v_created_inv_ids)
  );

  IF v_idem_key IS NOT NULL THEN
    INSERT INTO command_receipts (project_id, command_type, idempotency_key, payload_hash, response_json)
    VALUES (v_project_id, 'open_next_round', v_idem_key, v_payload_hash, v_resp);
  END IF;

  RETURN v_resp;
END;
$$;
