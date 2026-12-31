-- ============================================================================
-- Migration 0066: Harden no-price snapshotFields filter in v2_qry_version_evidence
-- ============================================================================
-- Fix: Commercial whole-offer extracts use quoteSection='commercial' (while group='line'),
-- so the no-price snapshotFields branch must exclude both quoteSection='commercial' and
-- legacy group='commercial'. No anonymous DO blocks per platform rules.
-- ============================================================================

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
            WHERE COALESCE(f.value->>'quoteSection', '') <> 'commercial'
              AND COALESCE(f.value->>'group', '') <> 'commercial'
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
