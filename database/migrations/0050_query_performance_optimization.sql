-- 0050_query_performance_optimization.sql
-- 全链路数据库查询性能与载荷瘦身：
-- 1) 补齐 clarification_refs / scope_items 高频热路径 B-Tree 索引（消除千万级顺序行扫描）
-- 2) v2_qry_proposals_bundle 改用集合化 CTE 预计算 deviationLevel 与 confirmedUnit，消除逐行 232×2 嵌套扫描
--    （保留独立函数 v2_review_level / v2_review_unit 供单行校验与 E2E 兼容）
-- 3) v2_qry_invitation_workspace 合并 scopeSnapshot 所需设备规格/层级/询价数量并按当前往来/待办精准索引查询
-- 4) v2_qry_review_tasks 剔除前端未读取的 review_context->'history' 历史雪球载荷（保留 agreement_reviews.sheet.fields[].history）
-- 5) v2_qry_follow 在单次查询内直接带回待办 title / guidance，消除后端 3 次串行 SQL 往返

-- ============================================================
-- 1) 补齐高频外键/组合索引（均为安全幂等 DDL，无匿名代码块）
-- ============================================================
CREATE INDEX IF NOT EXISTS idx_clar_refs_clar_id ON clarification_refs (clarification_id);
CREATE INDEX IF NOT EXISTS idx_clar_refs_proj_clar ON clarification_refs (project_id, clarification_id);
CREATE INDEX IF NOT EXISTS idx_scope_items_inv_corr ON scope_items (invitation_id, correspondence_id);

-- ============================================================
-- 2) v2_qry_proposals_bundle：集合化预计算 deviationLevel 与 confirmedUnit
-- ============================================================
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
          'requestId', CASE WHEN v_can_view_price THEN v.request_id END,
          'previousVersionId', CASE WHEN v_can_view_price THEN v.previous_version_id END,
          'recordChangeReason', CASE WHEN v_can_view_price THEN v.record_change_reason END,
          'recordChangeNote', CASE WHEN v_can_view_price THEN v.record_change_note END,
          'supplierDocNo', CASE WHEN v_can_view_price THEN v.supplier_doc_no END,
          'triggerType', CASE WHEN v_can_view_price THEN v.trigger_type END,
          'basedOnScopeCorrespondenceId', v.based_on_scope_correspondence_id,
          'primaryCorrespondenceId', CASE WHEN v_can_view_price THEN v.primary_correspondence_id END,
          'quoteDate', v.quote_date,
          'validUntil', v.valid_until,
          'deliveryTerms', CASE WHEN v_can_view_price THEN v.delivery_terms END,
          'currency', v.currency,
          'minorUnit', v.minor_unit,
          'coverTotalMinor', CASE WHEN v_can_view_price AND v.cover_total_minor IS NOT NULL THEN v.cover_total_minor::text ELSE NULL END,
          'taxMode', v.tax_mode,
          'taxRate', v.tax_rate::text,
          'commercialTermsJson', CASE WHEN v_can_view_price THEN v.commercial_terms_json END,
          'commercialConditionsJson', CASE WHEN v_can_view_price THEN v.commercial_conditions_json END,
          'notes', CASE WHEN v_can_view_price THEN v.notes END,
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
        WHERE v_can_view_price
          AND v.project_id = p_project_id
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
         AND (
           q.review_context->>'proposalId' = vc.proposal_id::text
           OR NULLIF(q.review_context->>'proposalId', '') IS NULL
         )
         AND q.review_context->>'blocking' = 'true'
         AND (
           q.review_context->>'versionId' = vc.version_id::text
           OR (q.status NOT IN ('resolved', 'accepted_deviation') AND vc.is_latest)
         )
         AND (q.status <> 'resolved' OR COALESCE(q.review_context->>'decision', '') NOT IN ('satisfied', 'mistake'))
      ),
      line_items_map AS MATERIALIZED (
        SELECT qli.quote_line_id, array_agg(qli.project_item_id::text) AS item_ids
        FROM quote_line_items qli
        WHERE v_can_view_price AND qli.proposal_version_id = ANY(v_ver_ids)
        GROUP BY qli.quote_line_id
      ),
      computed_levels AS (
        SELECT
          ln.id AS quote_line_id,
          CASE WHEN bool_or(bc.is_deviation) THEN 'major_deviation' ELSE 'pending_clarify' END AS lvl
        FROM quote_lines ln
        JOIN blocking_clars bc ON bc.version_id = ln.proposal_version_id
        LEFT JOIN line_items_map lim ON lim.quote_line_id = ln.id
        WHERE v_can_view_price
          AND ln.proposal_version_id = ANY(v_ver_ids)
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
          'sourceDocumentId', ln.source_document_id,
          'sourcePageRef', ln.source_page_ref,
          'techNote', ln.tech_note,
          'supplierRequirements', CASE WHEN v_can_view_price THEN ln.supplier_requirements ELSE NULL END,
          'deviationNote', ln.deviation_note,
          'conditionNote', ln.condition_note,
          'deviationLevel', CASE WHEN v_can_view_price THEN COALESCE(clvl.lvl, ln.deviation_level) ELSE ln.deviation_level END,
          'recordedLevel', ln.deviation_level,
          'confirmedUnit', CASE WHEN v_can_view_price THEN cunit.confirmed_unit END,
          'feeBindingMode', ln.fee_binding_mode,
          'requiredWithQuoteLineId', ln.required_with_quote_line_id
        ) ORDER BY ln.line_no ASC
      )
      FROM quote_lines ln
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

    'docLinks', CASE
      WHEN v_can_view_price THEN COALESCE((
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
      ELSE COALESCE((
        SELECT jsonb_agg(
          jsonb_build_object(
            'proposalVersionId', vid,
            'documentId', NULL,
            'fileName', NULL,
            'containsPrice', true,
            'purposes', p_elem
          )
        )
        FROM unnest(v_ver_ids) AS vid
        CROSS JOIN LATERAL jsonb_array_elements(v2_internal_version_doc_purposes(p_project_id, vid)) AS p_elem
      ), '[]'::jsonb)
    END
  );
END;
$$;

-- ============================================================
-- 3) v2_qry_invitation_workspace：按当前邀请精准索引查询并合并发函设备规格字段
-- ============================================================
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
            'parentId', pi.parent_id,
            'sortOrder', pi.sort_order,
            'itemCode', COALESCE(sc.snapshot_item_code, pi.item_code, ''),
            'itemKind', COALESCE(pi.item_kind, 'demand'),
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
    'writable',(v_access->>'role' IN ('owner','editor')) AND (v_access->>'canViewPrice')::boolean
       AND v2_check_invitation_writable(p_project_id,p_invitation_id),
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
          'targetProposalId',c.target_proposal_id,'basedOnScopeId',c.based_on_scope_id,
          'requestId',c.request_id,'supplementTo',c.supplement_to,
          'cancelledAt',c.cancelled_at,'cancelledBy',c.cancelled_by,'cancelReason',c.cancel_reason,
          'deliveryStatus', c.delivery_status,
          'prevScopeCorrespondenceId', c.prev_scope_correspondence_id,
          'pendingScopePayload', c.pending_scope_payload_json,
          'occurredAt', c.occurred_at,
          'channel', c.channel,
          'actorName', c.actor_name,
          'summary', c.summary,
          'detailNote', c.detail_note,
          'createdAt', c._created_at,
          'documentIds', COALESCE((
            SELECT jsonb_agg(dl.document_id)
            FROM document_links dl
            WHERE dl.correspondence_id = c.id
          ), '[]'::jsonb),
          'scopeItemCount', (
            SELECT NULLIF(COUNT(*), 0)::int
            FROM scope_items si
            WHERE si.correspondence_id = c.id
          )
        ) ORDER BY c.occurred_at DESC NULLS LAST, c._created_at DESC
      )
      FROM correspondence c
      WHERE c.project_id = p_project_id AND c.invitation_id = p_invitation_id
        AND (c.target_proposal_id IS NULL OR (v_access->>'canViewPrice')::boolean)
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

-- ============================================================
-- 4) v2_qry_review_tasks：剔除前端未读取的 review_context->'history'
-- ============================================================
CREATE OR REPLACE FUNCTION v2_qry_review_tasks(pid uuid, iid uuid)
 RETURNS jsonb
 LANGUAGE sql
 STABLE
AS $function$
 SELECT coalesce(jsonb_agg(jsonb_build_object(
   'id',q.id,'projectId',pid,'invitationId',q.invitation_id,'supplierId',coalesce(i.supplier_id::text,''),'roundNo',coalesce(r.round_no,0),
   'supplierName',coalesce(nullif(s.short_name,''),s.name,'项目独立'),'device',coalesce(l.supplier_spec_text,l.supplier_item_name,''),
   'context',CASE WHEN q.review_context IS NULL THEN NULL ELSE q.review_context - 'history' END,
   'status',q.status,'question',q.question,'scopeKind',q.scope_kind,
   'issueType',q.issue_type,'lockVersion',q.lock_version,'createdAt',q._created_at,'resolvedAt',q.resolved_at,
   'resolutionNote',q.resolution_note,'outboundSummary',q.outbound_summary,'supplierReplySummary',q.supplier_reply_summary,
   'sourceDocumentId',q.source_document_id,'sourcePageRef',q.source_page_ref,
   'itemCodes',coalesce((select jsonb_agg(distinct pi.item_code)
     from clarification_refs f join project_items pi on pi.id=f.project_item_id and pi.project_id=pid
     where f.clarification_id=q.id and f.ref_role='target_item'),'[]'),
   'refs',coalesce((select jsonb_agg(jsonb_build_object('id',f.id,'refRole',f.ref_role,
     'correspondenceId',f.correspondence_id,'proposalVersionId',f.proposal_version_id,'projectItemId',f.project_item_id))
     from clarification_refs f where f.clarification_id=q.id),'[]')) order by q._created_at desc),'[]')
 FROM clarifications q
 LEFT JOIN rfq_invitations i ON i.id=q.invitation_id
 LEFT JOIN rfq_rounds r ON r.id=i.round_id
 LEFT JOIN suppliers s ON s.id=i.supplier_id
 LEFT JOIN quote_lines l ON l.id=nullif(q.review_context->>'lineId','')::uuid
 WHERE q.project_id=pid AND (iid IS NULL OR q.invitation_id=iid)
$function$;

-- ============================================================
-- 5) v2_qry_follow：单次查询直接带回 open[].title 与 open[].guidance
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
    )) FROM clarifications cl WHERE cl.invitation_id = i.id AND cl.status NOT IN ('resolved', 'accepted_deviation')), '[]'),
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
