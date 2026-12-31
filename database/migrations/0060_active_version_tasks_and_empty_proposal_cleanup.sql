-- 0060: Active-version-only task visibility & controlled empty proposal cleanup.
-- Forward-only, no DO $$ blocks, no table drops.
--
-- Core domain invariant:
--   Once a proposal publishes a new version (v1 -> v2), only the current active version
--   (supplier_proposals.latest_version_id) participates in active open tasks, blocking checks,
--   counts, follow-ups, award guards, and cross-round carry-overs.
--   Historical versions remain completely intact and read-only viewable when switched back.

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
        WHERE sp.project_id = p_project_id
          AND (p_invitation_id IS NULL OR sp.invitation_id = p_invitation_id)
          AND sp.status = 'active'
          AND sp.latest_version_id::text = p_review_context->>'versionId'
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
        JOIN supplier_proposals sp
          ON sp.project_id = p_project_id
         AND (p_invitation_id IS NULL OR sp.invitation_id = p_invitation_id)
         AND sp.status = 'active'
         AND sp.latest_version_id = cr.proposal_version_id
        WHERE cr.clarification_id = p_clarification_id
          AND cr.ref_role = 'raised_on_version'
          AND cr.proposal_version_id IS NOT NULL
      )
    ELSE true
  END
$$;

CREATE OR REPLACE FUNCTION v2_review_level(ln quote_lines)
RETURNS text LANGUAGE sql STABLE SECURITY INVOKER AS $$
  SELECT COALESCE((
    SELECT CASE WHEN bool_or(q.review_context->>'kind' = 'deviation') THEN 'major_deviation' ELSE 'pending_clarify' END
    FROM proposal_versions v
    JOIN clarifications q ON q.invitation_id = v.invitation_id
      AND (
        q.review_context->>'proposalId' = v.proposal_id::text
        OR NULLIF(q.review_context->>'proposalId', '') IS NULL
      )
    WHERE v.id = ln.proposal_version_id
      AND q.project_id = ln.project_id
      AND q.review_context->>'blocking' = 'true'
      AND q.review_context->>'listChangeRequote' IS DISTINCT FROM 'true'
      AND (
        q.review_context->>'versionId' = ln.proposal_version_id::text
        OR (
          NULLIF(BTRIM(COALESCE(q.review_context->>'versionId', '')), '') IS NULL
          AND q.status NOT IN ('resolved', 'accepted_deviation')
          AND EXISTS (
            SELECT 1 FROM supplier_proposals p
            WHERE p.id = v.proposal_id AND p.latest_version_id = v.id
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
            SELECT 1 FROM supplier_proposals p
            WHERE p.id = v.proposal_id AND p.latest_version_id = v.id
          )
          AND EXISTS (
            SELECT 1 FROM clarification_refs cr
            WHERE cr.clarification_id = q.id
              AND cr.ref_role = 'raised_on_version'
              AND cr.proposal_version_id = ln.proposal_version_id
          )
        )
      )
      AND (q.status <> 'resolved' OR COALESCE(q.review_context->>'decision', '') NOT IN ('satisfied', 'mistake'))
      AND (
        q.review_context->>'wholeOffer' = 'true'
        OR (
          NULLIF(q.review_context->>'lineId', '') IS NULL
          AND COALESCE(jsonb_array_length(CASE WHEN jsonb_typeof(q.review_context->'lineIds') = 'array' THEN q.review_context->'lineIds' ELSE '[]'::jsonb END), 0) = 0
          AND COALESCE(jsonb_array_length(CASE WHEN jsonb_typeof(q.review_context->'itemIds') = 'array' THEN q.review_context->'itemIds' ELSE '[]'::jsonb END), 0) = 0
        )
        OR q.review_context->'lineIds' ? ln.id::text
        OR EXISTS (
          SELECT 1 FROM quote_line_items li
          WHERE li.quote_line_id = ln.id
            AND q.review_context->'itemIds' ? li.project_item_id::text
        )
      )
    HAVING count(*) > 0
  ), ln.deviation_level)
$$;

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
         AND (v_can_view_price OR q.issue_type NOT IN ('price_check', 'commercial'))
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
            AND (v_can_view_price OR q.issue_type NOT IN ('price_check', 'commercial'))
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
          AND NOT EXISTS(SELECT FROM document_links dl JOIN correspondence c ON c.id=dl.correspondence_id
            WHERE dl.document_id=d.id AND c.target_proposal_id IS NOT NULL AND c.delivery_status='cancelled')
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
          AND (v_can_view_price OR issue_type NOT IN ('price_check', 'commercial'))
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
          AND (v_can_view_price OR issue_type NOT IN ('price_check', 'commercial'))
        GROUP BY invitation_id
      ) t
    ), '[]'::jsonb),
    'projectLevelOpenClars', (
      SELECT COUNT(*)::int
      FROM clarifications
      WHERE project_id = p_project_id
        AND invitation_id IS NULL
        AND status NOT IN ('resolved', 'accepted_deviation')
        AND (v_can_view_price OR issue_type NOT IN ('price_check', 'commercial'))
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
      'listChanges', COALESCE(changes.by_invitation->i.id::text,'{}'::jsonb),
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
             SELECT FROM v2_internal_list_change_rows(p.id,i.id) impact
             WHERE NOT impact.suppressed AND NOT impact.accepted
               AND (nullif(cl.review_context->>'versionId','') IS NULL OR cl.review_context->>'versionId'=impact.version_id::text)
               AND (cl.review_context->'itemIds' ? impact.item_id::text OR EXISTS (
                 SELECT FROM clarification_refs f WHERE f.clarification_id=cl.id AND f.project_item_id=impact.item_id)))))
        AND ((v_is_admin OR COALESCE(m.can_view_price, false)) OR cl.issue_type NOT IN ('price_check', 'commercial'))), '[]'),
      'versions', COALESCE((SELECT jsonb_agg(jsonb_build_object('id', v.id, 'version', v.supplier_version_no,
        'integrityHold', EXISTS(SELECT FROM agreement_reviews ar WHERE ar.version_id=v.id AND ar.sheet ? 'origins'
          AND NOT EXISTS(SELECT FROM command_receipts proof WHERE proof.project_id=p.id AND proof.command_type='quote_verified' AND proof.idempotency_key=v.id::text)), 'scopeId', v.based_on_scope_correspondence_id,
        'files', EXISTS(SELECT 1 FROM document_links dl WHERE dl.proposal_version_id = v.id AND dl.link_purposes_json ? 'quote') AND EXISTS(SELECT 1 FROM document_links dl WHERE dl.proposal_version_id = v.id AND dl.link_purposes_json ? 'tech_agreement'),
        'items', COALESCE((SELECT jsonb_agg(DISTINCT li.project_item_id) FROM quote_lines l JOIN quote_line_items li ON li.quote_line_id = l.id
          WHERE l.proposal_version_id = v.id AND l.response_type = 'offered' AND li.coverage_role IN ('supply_primary', 'supply_included')
          AND (l.pricing_role IN ('free_of_charge', 'included_in_line') OR (l.pricing_role IN ('single_item', 'bundle_total')
            AND (l.unit_price_decimal IS NOT NULL OR l.supplier_line_total_minor IS NOT NULL)))), '[]')))
        FROM supplier_proposals sp JOIN proposal_versions v ON v.id = sp.latest_version_id WHERE sp.invitation_id = i.id AND sp.status = 'active'), '[]')
    ) ORDER BY p.name, s.name, r.round_no DESC)
    FROM projects p
    CROSS JOIN LATERAL (SELECT v2_qry_list_change_counts(p.id,v_uid) AS by_invitation OFFSET 0) changes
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
        ELSE (CASE WHEN iid IS NULL THEN q.review_context - 'history' ELSE q.review_context END)
          || jsonb_build_object(
            'pins', COALESCE((
              SELECT jsonb_agg(p.pin ORDER BY p.pord)
              FROM jsonb_array_elements(COALESCE(q.review_context->'pins', '[]'::jsonb)) WITH ORDINALITY p(pin, pord)
              JOIN documents pd
                ON pd.project_id = pid
               AND pd.id = NULLIF(p.pin->>'documentId', '')::uuid
               AND pd.contains_price = false
            ), '[]'::jsonb)
          )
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
      AND (
        v_can_view_price
        OR (
          q.issue_type NOT IN ('price_check', 'commercial')
          AND COALESCE(q.review_context->>'quoteSection', '') <> 'commercial'
        )
      )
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
        AND (p_invitation_id IS NOT NULL OR v2_clarification_is_active_version(p_project_id, cl.invitation_id, cl.id, cl.review_context))
        AND (v_can_view_price OR cl.issue_type NOT IN ('price_check', 'commercial'))
    ), '[]'::jsonb)
  );
END;
$$;

CREATE OR REPLACE FUNCTION v2_guard_award_response() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER AS $$
BEGIN
 IF NOT EXISTS(SELECT 1 FROM document_links WHERE proposal_version_id=NEW.version_id AND link_purposes_json ? 'tech_agreement') THEN
   RAISE EXCEPTION 'LOCK_CONFLICT: 请先补齐本版技术协议';
 END IF;
 IF EXISTS(SELECT 1 FROM supplier_proposals WHERE latest_version_id=NEW.version_id AND draft_payload_json->>'publishMode'='new_supplier_version') THEN
   RAISE EXCEPTION 'LOCK_CONFLICT: 有待核对的新报价草稿';
 END IF;
 IF EXISTS(SELECT 1 FROM clarifications c WHERE c.invitation_id=NEW.invitation_id
    AND c.review_context->>'listChangeRequote' IS DISTINCT FROM 'true'
    AND c.status NOT IN ('resolved','accepted_deviation') AND c.issue_type IN ('commercial','scope_gap','price_check')
    AND v2_clarification_is_active_version(NEW.project_id, NEW.invitation_id, c.id, c.review_context)
    AND (NULLIF(BTRIM(COALESCE(c.review_context->>'versionId', '')), '') IS NULL OR c.review_context->>'versionId' = NEW.version_id::text)
    AND (NOT EXISTS(SELECT 1 FROM clarification_refs f WHERE f.clarification_id=c.id AND f.project_item_id IS NOT NULL)
    OR EXISTS(SELECT 1 FROM clarification_refs f,jsonb_array_elements(NEW.entries) e WHERE f.clarification_id=c.id AND f.project_item_id::text=e->>'itemId'))) THEN
   RAISE EXCEPTION 'LOCK_CONFLICT: 请先处理相关价格、商务或范围澄清';
 END IF;
 RETURN NEW;
END $$;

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
      AND v2_clarification_is_active_version(p_project_id, p_from_inv_id, id, review_context)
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

CREATE OR REPLACE FUNCTION v2_cmd_delete_empty_proposal(p jsonb)
RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER AS $$
DECLARE
  v_pid uuid := (p->>'projectId')::uuid;
  v_prop_id uuid := (p->>'proposalId')::uuid;
  v_actor_id text := NULLIF(BTRIM(COALESCE(p->>'actorId', '')), '');
  v_prop supplier_proposals%ROWTYPE;
BEGIN
  IF v_pid IS NULL OR v_prop_id IS NULL THEN
    RAISE EXCEPTION 'INVALID_INPUT: 缺少项目或方案标识';
  END IF;

  IF NOT (v2_rls_is_trusted_service_caller() OR (v2_rls_can_write_price(v_pid) AND (v_actor_id IS NULL OR v2_rls_uid() = v_actor_id))) THEN
    RAISE EXCEPTION 'FORBIDDEN: 无权删除报价方案';
  END IF;

  SELECT * INTO v_prop
  FROM supplier_proposals
  WHERE id = v_prop_id AND project_id = v_pid
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_FOUND: 报价方案不存在';
  END IF;

  PERFORM 1 FROM rfq_invitations
  WHERE id = v_prop.invitation_id AND project_id = v_pid
  FOR UPDATE;

  IF v_prop.latest_version_id IS NOT NULL
     OR v_prop.draft_payload_json IS NOT NULL
     OR EXISTS (SELECT 1 FROM proposal_versions WHERE project_id = v_pid AND proposal_id = v_prop_id) THEN
    RAISE EXCEPTION 'CONFLICT: 该方案已存在报价版本或草稿，不能删除';
  END IF;

  IF EXISTS (SELECT 1 FROM correspondence WHERE project_id = v_pid AND target_proposal_id = v_prop_id)
     OR EXISTS (SELECT 1 FROM clarifications WHERE project_id = v_pid AND review_context->>'proposalId' = v_prop_id::text)
     OR EXISTS (SELECT 1 FROM supplier_proposals WHERE project_id = v_pid AND supersedes_proposal_id = v_prop_id)
     OR EXISTS (SELECT 1 FROM comparison_scenarios WHERE project_id = v_pid AND frozen_snapshot_json::text LIKE '%' || v_prop_id::text || '%') THEN
    RAISE EXCEPTION 'CONFLICT: 该方案已被往来、待办、替代方案或比价快照引用，不能删除';
  END IF;

  DELETE FROM supplier_proposals
  WHERE id = v_prop_id AND project_id = v_pid;

  RETURN jsonb_build_object(
    'deleted', true,
    'projectId', v_pid,
    'proposalId', v_prop_id,
    'proposalCode', v_prop.proposal_code,
    'title', v_prop.title
  );
END;
$$;
