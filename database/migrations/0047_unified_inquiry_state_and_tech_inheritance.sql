-- 0047: Unified Technical Approval Inheritance (Price-Only Revisions) & Award Alignment
-- Forward-only migration, no DO $$ blocks.
--
-- Rule (3-layer technical readiness):
--   1. If version V has an explicit technical_acceptability review record, use that latest verdict (inherited=false).
--   2. Otherwise, if an earlier version P of the SAME proposal & SAME based_on_scope_correspondence_id has a direct
--      latest verdict IN ('acceptable', 'applicable'), AND V has ZERO technical dimension changes
--      (v2_version_dimensions(V)->'tech' = v2_version_dimensions(P)->'tech') AND identical non-empty tech_agreement
--      document SHA-256 set, then V cleanly inherits P's technical approval (inherited=true) with full audit lineage!
--   3. Otherwise verdict is NULL (unreviewed; never auto-approved just because files exist or AI found 0 issues).

CREATE OR REPLACE FUNCTION v2_effective_tech_review(
  p_project_id uuid,
  p_version_id uuid
) RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY INVOKER AS $$
DECLARE
  v_cur proposal_versions%ROWTYPE;
  v_direct record;
  v_cur_tech jsonb;
  v_cur_tech_shas text[];
  v_prev record;
  v_prev_tech_shas text[];
BEGIN
  SELECT * INTO v_cur
  FROM proposal_versions
  WHERE id = p_version_id AND project_id = p_project_id;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('verdict', NULL, 'inherited', false, 'inheritedFromVersionId', NULL);
  END IF;

  -- 1. Direct explicit review on this version always takes precedence
  SELECT verdict, reviewer_name, reviewed_at, basis_note
  INTO v_direct
  FROM review_records
  WHERE project_id = p_project_id
    AND proposal_version_id = p_version_id
    AND review_type = 'technical_acceptability'
  ORDER BY reviewed_at DESC, id DESC
  LIMIT 1;

  IF FOUND THEN
    RETURN jsonb_build_object(
      'verdict', v_direct.verdict,
      'inherited', false,
      'inheritedFromVersionId', NULL,
      'inheritedFromVersionNo', NULL,
      'reviewerName', v_direct.reviewer_name,
      'reviewedAt', v_direct.reviewed_at,
      'basisNote', v_direct.basis_note
    );
  END IF;

  -- 2. Check price-only inheritance from the most recent earlier version of the SAME proposal & SAME scope
  SELECT COALESCE(array_agg(DISTINCT lower(trim(d.content_sha256)) ORDER BY lower(trim(d.content_sha256))), ARRAY[]::text[])
  INTO v_cur_tech_shas
  FROM document_links dl
  JOIN documents d ON d.id = dl.document_id AND d.project_id = dl.project_id
  WHERE dl.project_id = p_project_id
    AND dl.proposal_version_id = p_version_id
    AND dl.link_purposes_json ? 'tech_agreement'
    AND NULLIF(TRIM(COALESCE(d.content_sha256, '')), '') IS NOT NULL;

  -- Cannot inherit technical approval if this version has no verified tech agreement SHA-256
  IF cardinality(v_cur_tech_shas) = 0 THEN
    RETURN jsonb_build_object('verdict', NULL, 'inherited', false, 'inheritedFromVersionId', NULL);
  END IF;

  v_cur_tech := v2_version_dimensions(p_version_id)->'tech';

  FOR v_prev IN
    SELECT pv.id, pv.supplier_version_no, pv.entry_revision,
           rv.verdict, rv.reviewer_name, rv.reviewed_at, rv.basis_note
    FROM proposal_versions pv
    JOIN LATERAL (
      SELECT verdict, reviewer_name, reviewed_at, basis_note
      FROM review_records
      WHERE project_id = p_project_id
        AND proposal_version_id = pv.id
        AND review_type = 'technical_acceptability'
      ORDER BY reviewed_at DESC, id DESC
      LIMIT 1
    ) rv ON true
    WHERE pv.project_id = p_project_id
      AND pv.proposal_id = v_cur.proposal_id
      AND pv.id <> p_version_id
      AND pv.based_on_scope_correspondence_id IS NOT DISTINCT FROM v_cur.based_on_scope_correspondence_id
      AND (
        pv.supplier_version_no < v_cur.supplier_version_no
        OR (pv.supplier_version_no = v_cur.supplier_version_no AND pv.entry_revision < v_cur.entry_revision)
      )
    ORDER BY pv.supplier_version_no DESC, pv.entry_revision DESC
  LOOP
    -- Stop at the latest reviewed ancestor: if it was rejected/clarification_needed, do NOT skip past it!
    IF v_prev.verdict NOT IN ('acceptable', 'applicable') THEN
      EXIT;
    END IF;

    SELECT COALESCE(array_agg(DISTINCT lower(trim(d.content_sha256)) ORDER BY lower(trim(d.content_sha256))), ARRAY[]::text[])
    INTO v_prev_tech_shas
    FROM document_links dl
    JOIN documents d ON d.id = dl.document_id AND d.project_id = dl.project_id
    WHERE dl.project_id = p_project_id
      AND dl.proposal_version_id = v_prev.id
      AND dl.link_purposes_json ? 'tech_agreement'
      AND NULLIF(TRIM(COALESCE(d.content_sha256, '')), '') IS NOT NULL;

    IF v_prev_tech_shas = v_cur_tech_shas
       AND (v2_version_dimensions(v_prev.id)->'tech') IS NOT DISTINCT FROM v_cur_tech THEN
      RETURN jsonb_build_object(
        'verdict', v_prev.verdict,
        'inherited', true,
        'inheritedFromVersionId', v_prev.id,
        'inheritedFromVersionNo', v_prev.supplier_version_no,
        'reviewerName', v_prev.reviewer_name,
        'reviewedAt', v_prev.reviewed_at,
        'basisNote', v_prev.basis_note
      );
    END IF;
    -- Tech changed since that reviewed version: cannot inherit, require fresh review
    EXIT;
  END LOOP;

  RETURN jsonb_build_object('verdict', NULL, 'inherited', false, 'inheritedFromVersionId', NULL);
END $$;

-- Align v2_cmd_verified_awards with v2_effective_tech_review
CREATE OR REPLACE FUNCTION v2_cmd_verified_awards(command jsonb)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY INVOKER AS $$
DECLARE
  pid uuid := (command->>'projectId')::uuid;
  result jsonb;
  change jsonb;
  v proposal_versions%ROWTYPE;
  v_tech_verdict text;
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
    v_tech_verdict := NULLIF(TRIM(COALESCE(v2_effective_tech_review(pid, v.id)->>'verdict', '')), '');
    IF v_tech_verdict IS NOT NULL AND v_tech_verdict NOT IN ('acceptable', 'applicable') THEN
      RAISE EXCEPTION 'LOCK_CONFLICT: 本版技术审查未通过或需要澄清';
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
