-- 0064: Audit hotfix — security price-masking closure, atomic import hardening,
--       multi-draft discard safety, supplement receipt persistence across corrections,
--       and round-carry item-scope guard.
-- Forward-only, no DO $$ blocks, every SECURITY DEFINER sets search_path with pg_temp last.

-- ============================================================================
-- 1) v2_internal_strip_sheet_prices: also filter contains_price=true pins inside fields[*].history[*]
-- ============================================================================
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
                        ), '[]'::jsonb)
                      )
                      || CASE
                        WHEN NULLIF(h.entry->>'sourceDocumentId', '') IS NOT NULL
                          AND EXISTS (
                            SELECT 1 FROM documents hd
                            WHERE hd.project_id = p_project_id
                              AND hd.id = (h.entry->>'sourceDocumentId')::uuid
                              AND hd.contains_price = true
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
          ), '[]'::jsonb)
        )
        || CASE
          WHEN NULLIF(f.value->>'sourceDocumentId', '') IS NOT NULL
            AND EXISTS (
              SELECT 1 FROM documents d
              WHERE d.project_id = p_project_id
                AND d.id = (f.value->>'sourceDocumentId')::uuid
                AND d.contains_price = true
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

-- ============================================================================
-- 2) v2_qry_invitation_workspace: mask correspondence.summary & detail_note for canViewPrice=false
-- ============================================================================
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
          'summary', CASE
            WHEN v_can_view_price THEN c.summary
            WHEN c.summary IN (
              '初始发询', '范围变更', '新一轮询价', '发出澄清函', '我方提出澄清',
              '厂家答复', '补充沟通凭证', '停询通知', '撤回本轮询价', '撤回澄清', '清单修订通知'
            ) THEN c.summary
            ELSE '往来记录'
          END,
          'detailNote', CASE WHEN v_can_view_price THEN c.detail_note ELSE NULL END,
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

-- ============================================================================
-- 3) v2_qry_workbench_tree:
--    - mask inv.next_action_note when NOT v_can_view_price
--    - aggregate supplementReceiptIds across ALL entry_revisions of the same (proposal_id, supplier_version_no)
-- ============================================================================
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
          'nextActionNote', CASE WHEN v_can_view_price THEN inv.next_action_note ELSE NULL END,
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
          'supplementReceiptIds', CASE
            WHEN NOT v_can_view_price THEN '[]'::jsonb
            ELSE COALESCE((
              SELECT jsonb_agg(DISTINCT (o->>'correspondenceId'))
              FROM proposal_versions pv_same
              JOIN command_receipts qr
                ON qr.project_id = p_project_id
               AND qr.command_type = 'quote_verified'
               AND qr.idempotency_key = pv_same.id::text
              CROSS JOIN LATERAL jsonb_array_elements(
                CASE WHEN jsonb_typeof(qr.response_json->'documentOrigins') = 'array' THEN qr.response_json->'documentOrigins' ELSE '[]'::jsonb END
              ) o
              WHERE pv_same.project_id = p_project_id
                AND pv_same.proposal_id = v.proposal_id
                AND pv_same.supplier_version_no = v.supplier_version_no
                AND NULLIF(o->>'correspondenceId', '') IS NOT NULL
                AND (o->>'correspondenceId') IS DISTINCT FROM v.primary_correspondence_id::text
                AND (o->>'correspondenceId') IS DISTINCT FROM pv_same.primary_correspondence_id::text
            ), '[]'::jsonb)
          END,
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

-- ============================================================================
-- 4) v2_cmd_notice(op='discard'):
--    - release document_links of discarded draft so attachments are not trapped in DOCUMENT_IN_USE
--    - only mark unissued invitation 'declined' when NO other pending_notify draft remains
-- ============================================================================
CREATE OR REPLACE FUNCTION v2_cmd_notice(p jsonb) RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER AS $$
DECLARE
  pid uuid := (p->>'projectId')::uuid;
  iid uuid := (p->>'invitationId')::uuid;
  op text := p->>'action';
  msg text := nullif(trim(p->>'note'), '');
  idem text := nullif(trim(p->>'idempotencyKey'), '');
  inv rfq_invitations%ROWTYPE;
  receipt command_receipts%ROWTYPE;
  target_q clarifications%ROWTYPE;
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
    DELETE FROM document_links
    WHERE project_id = pid AND correspondence_id = (p->>'targetId')::uuid AND proposal_version_id IS NULL;
    UPDATE rfq_invitations
    SET status = CASE
          WHEN current_scope_correspondence_id IS NULL
            AND NOT EXISTS (
              SELECT 1 FROM correspondence c_rem
              WHERE c_rem.project_id = pid
                AND c_rem.invitation_id = iid
                AND c_rem.delivery_status = 'pending_notify'
            )
          THEN 'declined'
          ELSE status
        END,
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

-- ============================================================================
-- 5) v2_carry_round_tasks: never upgrade dropped/deactivated item-scoped tasks into wholeOffer blockers
-- ============================================================================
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

    IF v_old_ctx->>'listChangeRequote' = 'true' THEN
      UPDATE clarifications
      SET status = 'resolved',
          resolved_at = CURRENT_TIMESTAMP,
          resolved_by = NULLIF(p_actor_id, ''),
          resolution_note = format('已发起第 %s 轮询价，旧轮清单重报提醒自动完结', v_to_round_no),
          review_context = v_old_ctx || jsonb_build_object(
            'decision', 'superseded_by_next_round',
            'supersededByRoundNo', v_to_round_no
          ),
          lock_version = lock_version + 1
      WHERE id = v_old.id;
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

    -- Item-scoped tasks whose bound items are ALL dropped/deactivated from R2 must archive, never become wholeOffer blockers
    v_should_carry := v_is_whole OR cardinality(v_old_items) = 0 OR cardinality(v_kept_items) > 0;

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
        -- Only reachable when v_is_whole = true: clear dropped item refs while keeping existing wholeOffer=true
        v_new_ctx := v_new_ctx - 'itemIds' - 'itemCodes';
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

-- ============================================================================
-- 6) v2_cmd_commit_import_items:
--    - atomic V1 baseline backfill inside transaction (only when effective changes > 0)
--    - enforce active parent_id & cycle check on meta_update (defense-in-depth)
-- ============================================================================
CREATE OR REPLACE FUNCTION v2_cmd_commit_import_items(p_payload jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
AS $$
DECLARE
  v_project_id uuid := (p_payload->>'projectId')::uuid;
  v_actor_id text := NULLIF(BTRIM(COALESCE(p_payload->>'actorId', '')), '');
  v_actor_name text := NULLIF(BTRIM(COALESCE(p_payload->>'actorName', '')), '');
  v_file_name text := NULLIF(BTRIM(COALESCE(p_payload->>'fileName', '')), '');
  v_idem_key text := NULLIF(BTRIM(COALESCE(p_payload->>'idempotencyKey', '')), '');
  v_payload_hash text := COALESCE(NULLIF(p_payload->>'payloadHash', ''), '');
  v_duplicate_skipped int := COALESCE((p_payload->>'duplicateSkipped')::int, 0);
  v_receipt record;
  v_proj record;
  v_initial_item_count int := 0;
  v_init_active_total int := 0;
  v_init_active_main int := 0;
  v_init_active_sub int := 0;
  v_init_active_group int := 0;
  v_prev_list_ver_no int := 1;
  v_final_list_ver_no int := 1;
  v_op jsonb;
  v_op_type text;
  v_parent_code text;
  v_parent_id uuid;
  v_parent_status text;
  v_cursor uuid;
  v_depth int;
  v_saved jsonb;
  v_item_id uuid;
  v_item_code text;
  v_expected_lock int;
  v_updated_count int;
  v_created_count int := 0;
  v_modified_count int := 0;
  v_deactivated_count int := 0;
  v_unchanged_count int := 0;
  v_added_codes text[] := ARRAY[]::text[];
  v_modified_codes text[] := ARRAY[]::text[];
  v_deactivated_codes text[] := ARRAY[]::text[];
  v_touched_ids text[] := ARRAY[]::text[];
  v_active_main int := 0;
  v_active_sub int := 0;
  v_active_group int := 0;
  v_resp jsonb;
BEGIN
  SELECT id, active_list_version_no INTO v_proj
  FROM projects
  WHERE id = v_project_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_FOUND: 找不到目标采购项目';
  END IF;

  IF v_idem_key IS NOT NULL THEN
    SELECT payload_hash, response_json INTO v_receipt
    FROM command_receipts
    WHERE project_id = v_project_id
      AND command_type = 'commit_import_items'
      AND idempotency_key = v_idem_key;
    IF FOUND THEN
      IF v_payload_hash <> '' AND v_receipt.payload_hash <> '' AND v_receipt.payload_hash <> v_payload_hash THEN
        RAISE EXCEPTION 'IDEMPOTENCY_CONFLICT: 相同导入幂等键对应了不同提交内容';
      END IF;
      RETURN v_receipt.response_json || jsonb_build_object('replayed', true);
    END IF;
  END IF;

  -- Lock all existing project items in deterministic order to guarantee atomic conflict-free import
  PERFORM 1 FROM project_items WHERE project_id = v_project_id ORDER BY id FOR UPDATE;

  SELECT
    count(*)::int,
    count(*) FILTER (WHERE status = 'active')::int,
    count(*) FILTER (WHERE status = 'active' AND item_kind <> 'group' AND COALESCE(item_role, CASE WHEN parent_id IS NOT NULL THEN 'accessory' ELSE 'main' END) = 'main')::int,
    count(*) FILTER (WHERE status = 'active' AND item_kind <> 'group' AND COALESCE(item_role, CASE WHEN parent_id IS NOT NULL THEN 'accessory' ELSE 'main' END) <> 'main')::int,
    count(*) FILTER (WHERE status = 'active' AND item_kind = 'group')::int
  INTO v_initial_item_count, v_init_active_total, v_init_active_main, v_init_active_sub, v_init_active_group
  FROM project_items
  WHERE project_id = v_project_id;

  v_prev_list_ver_no := COALESCE(v_proj.active_list_version_no, 1);

  IF jsonb_typeof(COALESCE(p_payload->'operations', '[]'::jsonb)) <> 'array' THEN
    RAISE EXCEPTION 'INVALID_ITEM: 导入操作列表格式错误';
  END IF;

  FOR v_op IN SELECT value FROM jsonb_array_elements(COALESCE(p_payload->'operations', '[]'::jsonb)) LOOP
    v_op_type := COALESCE(v_op->>'op', '');
    v_item_code := NULLIF(BTRIM(COALESCE(v_op->>'itemCode', '')), '');
    v_parent_code := NULLIF(BTRIM(COALESCE(v_op->>'parentCode', '')), '');
    v_parent_id := NULL;
    v_parent_status := NULL;

    IF v_op_type IN ('create', 'modify', 'meta_update') AND v_parent_code IS NOT NULL THEN
      SELECT pi.id, pi.status
      INTO v_parent_id, v_parent_status
      FROM project_items pi
      WHERE pi.project_id = v_project_id AND pi.item_code = v_parent_code
      LIMIT 1;
      IF v_parent_id IS NULL THEN
        RAISE EXCEPTION 'INVALID_ITEM: 设备「%」引用的父级位号「%」不存在，已中止整批导入', COALESCE(v_item_code, ''), v_parent_code;
      END IF;
      IF v_parent_status <> 'active' THEN
        RAISE EXCEPTION 'INVALID_ITEM: 设备「%」引用的父级位号「%」已停用，不能作为活跃设备的上级', COALESCE(v_item_code, ''), v_parent_code;
      END IF;
    END IF;

    IF v_op_type = 'create' THEN
      v_saved := v2_cmd_save_item_revision(
        (v_op->'savePayload') || jsonb_build_object(
          'projectId', v_project_id,
          'parentId', v_parent_id
        )
      );
      v_item_id := (v_saved->>'itemId')::uuid;
      v_touched_ids := array_append(v_touched_ids, v_item_id::text);
      v_added_codes := array_append(v_added_codes, v_item_code);
      v_created_count := v_created_count + 1;

    ELSIF v_op_type = 'modify' THEN
      v_saved := v2_cmd_save_item_revision(
        (v_op->'savePayload') || jsonb_build_object(
          'projectId', v_project_id,
          'parentId', v_parent_id
        )
      );
      v_item_id := (v_saved->>'itemId')::uuid;
      v_touched_ids := array_append(v_touched_ids, v_item_id::text);
      v_modified_codes := array_append(v_modified_codes, v_item_code);
      v_modified_count := v_modified_count + 1;

    ELSIF v_op_type = 'meta_update' THEN
      v_item_id := (v_op->>'itemId')::uuid;
      v_expected_lock := NULLIF(v_op->>'expectedLockVersion', '')::int;
      IF v_parent_id IS NOT NULL THEN
        IF v_parent_id = v_item_id THEN
          RAISE EXCEPTION 'INVALID_ITEM: 不能将设备「%」设为自身的子项', COALESCE(v_item_code, v_item_id::text);
        END IF;
        v_cursor := v_parent_id;
        v_depth := 0;
        WHILE v_cursor IS NOT NULL AND v_depth < 64 LOOP
          IF v_cursor = v_item_id THEN
            RAISE EXCEPTION 'INVALID_ITEM: 设备「%」与上级形成父子循环引用，已中止整批导入', COALESCE(v_item_code, v_item_id::text);
          END IF;
          SELECT parent_id INTO v_cursor
          FROM project_items
          WHERE id = v_cursor AND project_id = v_project_id;
          v_depth := v_depth + 1;
        END LOOP;
      END IF;
      UPDATE project_items
      SET parent_id = v_parent_id,
          item_kind = COALESCE(NULLIF(v_op->>'itemKind', ''), item_kind),
          item_role = COALESCE(NULLIF(v_op->>'itemRole', ''), item_role),
          assembly_group = NULLIF(BTRIM(COALESCE(v_op->>'assemblyGroup', '')), ''),
          category_path = NULLIF(v_op->>'categoryPath', ''),
          tags_json = COALESCE(v_op->'tags', tags_json),
          sort_order = COALESCE((v_op->>'sortOrder')::int, sort_order),
          lock_version = lock_version + 1
      WHERE id = v_item_id
        AND project_id = v_project_id
        AND (v_expected_lock IS NULL OR lock_version = v_expected_lock);
      GET DIAGNOSTICS v_updated_count = ROW_COUNT;
      IF v_updated_count <> 1 THEN
        RAISE EXCEPTION 'LOCK_CONFLICT: 设备「%」已被他人修改，整批导入已回滚，请刷新后重试', COALESCE(v_item_code, v_item_id::text);
      END IF;
      v_unchanged_count := v_unchanged_count + 1;

    ELSIF v_op_type = 'unchanged' THEN
      v_unchanged_count := v_unchanged_count + 1;

    ELSIF v_op_type = 'deactivate' THEN
      v_item_id := (v_op->>'itemId')::uuid;
      v_expected_lock := NULLIF(v_op->>'expectedLockVersion', '')::int;
      UPDATE project_items
      SET status = 'inactive',
          lock_version = lock_version + 1
      WHERE id = v_item_id
        AND project_id = v_project_id
        AND status = 'active'
        AND (v_expected_lock IS NULL OR lock_version = v_expected_lock);
      GET DIAGNOSTICS v_updated_count = ROW_COUNT;
      IF v_updated_count <> 1 THEN
        RAISE EXCEPTION 'LOCK_CONFLICT: 待停用设备「%」状态已变化，整批导入已回滚，请刷新后重试', COALESCE(v_item_code, v_item_id::text);
      END IF;
      v_deactivated_codes := array_append(v_deactivated_codes, COALESCE(v_item_code, v_item_id::text));
      v_deactivated_count := v_deactivated_count + 1;

    ELSE
      RAISE EXCEPTION 'INVALID_ACTION: 未知导入操作类型 %', v_op_type;
    END IF;
  END LOOP;

  -- Post-import integrity guard: no active item may remain parented to a deactivated item
  IF EXISTS (
    SELECT 1
    FROM project_items child_pi
    JOIN project_items parent_pi ON parent_pi.id = child_pi.parent_id AND parent_pi.project_id = child_pi.project_id
    WHERE child_pi.project_id = v_project_id
      AND child_pi.status = 'active'
      AND parent_pi.status <> 'active'
  ) THEN
    RAISE EXCEPTION 'INVALID_ITEM: 导入后存在活跃设备挂在已停用上级名下，已中止整批导入';
  END IF;

  v_final_list_ver_no := COALESCE(v_prev_list_ver_no, 1);
  IF v_created_count + v_modified_count + v_deactivated_count > 0 THEN
    -- Atomically backfill V1 baseline inside this transaction when upgrading a legacy project without V1 row
    IF v_initial_item_count > 0
       AND NOT EXISTS (SELECT 1 FROM project_list_versions WHERE project_id = v_project_id) THEN
      INSERT INTO project_list_versions (
        project_id, version_no, title, source_file_name, summary_json, created_by, created_by_name
      ) VALUES (
        v_project_id,
        1,
        '清单 V1',
        '初始基线清单',
        jsonb_build_object(
          'addedCount', v_init_active_total,
          'modifiedCount', 0,
          'deactivatedCount', 0,
          'unchangedCount', 0,
          'activeMainCount', v_init_active_main,
          'activeSubCount', v_init_active_sub,
          'activeGroupCount', v_init_active_group
        ),
        v_actor_id,
        v_actor_name
      ) ON CONFLICT DO NOTHING;
    END IF;

    v_final_list_ver_no := CASE WHEN v_initial_item_count = 0 THEN 1 ELSE GREATEST(v_prev_list_ver_no, 1) + 1 END;

    SELECT
      count(*) FILTER (WHERE status = 'active' AND item_kind <> 'group' AND COALESCE(item_role, CASE WHEN parent_id IS NOT NULL THEN 'accessory' ELSE 'main' END) = 'main')::int,
      count(*) FILTER (WHERE status = 'active' AND item_kind <> 'group' AND COALESCE(item_role, CASE WHEN parent_id IS NOT NULL THEN 'accessory' ELSE 'main' END) <> 'main')::int,
      count(*) FILTER (WHERE status = 'active' AND item_kind = 'group')::int
    INTO v_active_main, v_active_sub, v_active_group
    FROM project_items
    WHERE project_id = v_project_id;

    INSERT INTO project_list_versions (
      project_id, version_no, title, source_file_name, summary_json, created_by, created_by_name
    ) VALUES (
      v_project_id,
      v_final_list_ver_no,
      format('清单 V%s', v_final_list_ver_no),
      v_file_name,
      jsonb_build_object(
        'addedCount', v_created_count,
        'modifiedCount', v_modified_count,
        'deactivatedCount', v_deactivated_count,
        'unchangedCount', v_unchanged_count,
        'addedCodes', to_jsonb(v_added_codes),
        'modifiedCodes', to_jsonb(v_modified_codes),
        'deactivatedCodes', to_jsonb(v_deactivated_codes),
        'activeMainCount', v_active_main,
        'activeSubCount', v_active_sub,
        'activeGroupCount', v_active_group
      ),
      v_actor_id,
      v_actor_name
    ) ON CONFLICT DO NOTHING;

    UPDATE projects
    SET active_list_version_no = v_final_list_ver_no
    WHERE id = v_project_id;
  END IF;

  v_resp := jsonb_build_object(
    'ok', true,
    'replayed', false,
    'createdCount', v_created_count,
    'modifiedCount', v_modified_count,
    'deactivatedCount', v_deactivated_count,
    'unchangedCount', v_unchanged_count,
    'skippedCount', v_unchanged_count + v_duplicate_skipped,
    'listVersionNo', v_final_list_ver_no,
    'itemIds', to_jsonb(v_touched_ids)
  );

  IF v_idem_key IS NOT NULL THEN
    INSERT INTO command_receipts (project_id, command_type, idempotency_key, payload_hash, response_json)
    VALUES (v_project_id, 'commit_import_items', v_idem_key, v_payload_hash, v_resp);
  END IF;

  RETURN v_resp;
END;
$$;

-- ============================================================================
-- 7) command_receipts RLS: allow non-price writers to use commit_import_items
-- ============================================================================
DROP POLICY IF EXISTS rls_auth_select ON command_receipts;
DROP POLICY IF EXISTS rls_auth_insert ON command_receipts;
CREATE POLICY rls_auth_select ON command_receipts FOR SELECT TO authenticated_workspace_your_app_schema
  USING (
    v2_rls_is_member(project_id) AND (
      CASE
        WHEN command_type = 'operation_preview' THEN
          v2_rls_can_view_price(project_id)
          AND (COALESCE(response_json->>'actorId', '') = v2_rls_uid() OR v2_rls_is_owner(project_id))
        ELSE
          v2_rls_can_view_price(project_id)
          OR command_type IN ('confirm_scope_change', 'create_rfq_and_invite', 'open_next_round', 'create_internal_clarification', 'requirement_sheet', 'notice', 'commit_import_items')
      END
    )
  );
CREATE POLICY rls_auth_insert ON command_receipts FOR INSERT TO authenticated_workspace_your_app_schema
  WITH CHECK (
    v2_rls_is_writer(project_id) AND (
      v2_rls_can_write_price(project_id)
      OR command_type IN ('confirm_scope_change', 'create_rfq_and_invite', 'open_next_round', 'create_internal_clarification', 'requirement_sheet', 'notice', 'commit_import_items')
    )
  );
