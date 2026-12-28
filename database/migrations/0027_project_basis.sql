-- Old correspondence must remain unlabelled. Only a new confirmed RFQ captures the project setting.
ALTER TABLE projects ADD COLUMN IF NOT EXISTS evaluation_basis text NOT NULL
  DEFAULT 'performance' CHECK (evaluation_basis IN ('performance'));
ALTER TABLE correspondence ADD COLUMN IF NOT EXISTS evaluation_basis text
  CHECK (evaluation_basis IN ('performance'));
CREATE OR REPLACE FUNCTION v2_capture_rfq_basis() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER AS $$
BEGIN
  IF NEW.event_type IN ('initial_rfq','scope_change') AND NEW.direction='outbound' AND NEW.delivery_status='notified'
     AND (TG_OP='INSERT' OR OLD.delivery_status IS DISTINCT FROM 'notified') THEN
    SELECT evaluation_basis INTO NEW.evaluation_basis FROM projects WHERE id=NEW.project_id;
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS capture_rfq_basis ON correspondence;
CREATE TRIGGER capture_rfq_basis BEFORE INSERT OR UPDATE OF delivery_status
  ON correspondence FOR EACH ROW EXECUTE FUNCTION v2_capture_rfq_basis();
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
    code, name, description, default_currency, evaluation_basis, status, owner_user_id, owner_name
  ) VALUES (
    v_code, v_name, v_desc, v_currency, coalesce(p_payload->>'evaluationBasis','performance'), 'active', v_user_id, COALESCE(NULLIF(v_user_name, ''), v_user_id)
  )
  RETURNING * INTO v_proj;

  INSERT INTO project_members (project_id, user_id, user_name, role, can_view_price)
  VALUES (v_proj.id, v_user_id, COALESCE(NULLIF(v_user_name, ''), v_user_id), 'owner', true);

  RETURN jsonb_build_object(
    'id', v_proj.id,
    'code', v_proj.code,
    'name', v_proj.name,
    'evaluationBasis', v_proj.evaluation_basis,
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
CREATE OR REPLACE FUNCTION v2_qry_projects_list(p_user_id text)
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
        'evaluationBasis', p.evaluation_basis,
        'name', p.name,
        'description', CASE WHEN pm.can_view_price THEN p.description ELSE NULL END,
        'canDelete', pm.role='owner',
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
  JOIN project_members pm ON pm.project_id=p.id AND pm.user_id=p_user_id
    AND btrim(p_user_id) NOT IN ('','anonymous')
  LEFT JOIN (
    SELECT project_id, COUNT(*)::int AS cnt FROM project_items GROUP BY project_id
  ) ic ON ic.project_id = p.id
  LEFT JOIN (
    SELECT project_id, COUNT(*)::int AS cnt FROM rfq_invitations GROUP BY project_id
  ) ivc ON ivc.project_id = p.id;
$$;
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
      'evaluationBasis', (SELECT evaluation_basis FROM correspondence
        WHERE id=v_scope_corr_id AND project_id=p_project_id),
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
