CREATE OR REPLACE FUNCTION v2_review_level(ln quote_lines)
RETURNS text LANGUAGE sql STABLE SECURITY INVOKER AS $$
 SELECT coalesce((
  SELECT CASE WHEN bool_or(q.review_context->>'kind'='deviation') THEN 'major_deviation' ELSE 'pending_clarify' END
  FROM proposal_versions v JOIN clarifications q ON q.invitation_id=v.invitation_id
   AND q.review_context->>'proposalId'=v.proposal_id::text
  WHERE v.id=ln.proposal_version_id AND q.project_id=ln.project_id
    AND q.review_context->>'blocking'='true'
    AND (q.review_context->>'versionId'=ln.proposal_version_id::text OR
      (q.status NOT IN ('resolved','accepted_deviation') AND EXISTS(
       SELECT 1 FROM supplier_proposals p WHERE p.id=v.proposal_id AND p.latest_version_id=v.id)))
    AND (q.status<>'resolved' OR coalesce(q.review_context->>'decision','') NOT IN ('satisfied','mistake'))
    AND (q.review_context->>'wholeOffer'='true' OR q.review_context->'lineIds' ? ln.id::text
      OR EXISTS (SELECT 1 FROM quote_line_items li WHERE li.quote_line_id=ln.id
        AND q.review_context->'itemIds' ? li.project_item_id::text))
  HAVING count(*)>0
 ),ln.deviation_level)
$$;
-- Equivalence is valid only for the specific line, item and unmodified revision.
CREATE OR REPLACE FUNCTION v2_review_unit(ln quote_lines)
RETURNS text LANGUAGE sql STABLE SECURITY INVOKER AS $$
 SELECT r.unit FROM clarifications q JOIN quote_line_items li ON li.quote_line_id=ln.id
 JOIN proposal_versions v ON v.id=ln.proposal_version_id AND v.invitation_id=q.invitation_id
 JOIN scope_items si ON si.correspondence_id=v.based_on_scope_correspondence_id AND si.project_item_id=li.project_item_id
 JOIN project_items i ON i.id=li.project_item_id AND i.current_revision_id=si.item_requirement_revision_id
 JOIN item_requirement_revisions r ON r.id=i.current_revision_id
 WHERE q.project_id=ln.project_id AND q.scope_kind='internal_decision' AND q.status='resolved'
   AND q.review_context->>'unitMatch'='true' AND q.review_context->>'decision'='satisfied'
   AND q.review_context->>'versionId'=v.id::text AND q.review_context->'lineIds' ? ln.id::text
   AND q.review_context->'itemIds' ? li.project_item_id::text
   AND nullif(trim(q.resolution_note),'') IS NOT NULL AND ln.quantity_num=r.quantity_num
   AND coalesce(li.offered_qty_num,ln.quantity_num)=r.quantity_num LIMIT 1
$$;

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
          'supplierRequirements', CASE WHEN v_can_view_price THEN ln.supplier_requirements ELSE NULL END,
          'deviationNote', ln.deviation_note,
          'conditionNote', ln.condition_note,
          'deviationLevel', CASE WHEN v_can_view_price THEN v2_review_level(ln) ELSE ln.deviation_level END,
          'recordedLevel',ln.deviation_level,'confirmedUnit',CASE WHEN v_can_view_price THEN v2_review_unit(ln) END,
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
CREATE OR REPLACE FUNCTION v2_cmd_awards(p jsonb) RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER AS $$
DECLARE
 pid uuid:=(p->>'projectId')::uuid;
 idem text:=nullif(p->>'idempotencyKey','');
 actor text:=p->>'actorId';
 a purchase_awards%ROWTYPE;
 r record;
 v record;
 line record;
 req record;
 x jsonb;
 entry jsonb;
 resolved jsonb;
 qty numeric;
 offered numeric;
 amount numeric;
 result jsonb:='[]';
BEGIN
 PERFORM 1 FROM projects WHERE id=pid AND status='active' FOR UPDATE;
 IF NOT FOUND OR idem IS NULL OR coalesce(jsonb_array_length(p->'changes'),0)=0 THEN RAISE EXCEPTION 'LOCK_CONFLICT: 请核对项目和锁定内容'; END IF;
 SELECT * INTO r FROM command_receipts WHERE project_id=pid AND command_type='award' AND idempotency_key=idem;
 IF FOUND THEN
   IF r.payload_hash<>p->>'payloadHash' THEN RAISE EXCEPTION 'IDEMPOTENCY_CONFLICT'; END IF;
   RETURN r.response_json;
 END IF;
 PERFORM 1 FROM project_items WHERE project_id=pid ORDER BY id FOR UPDATE;
 PERFORM 1 FROM rfq_invitations WHERE project_id=pid ORDER BY id FOR UPDATE;
 FOR x IN SELECT value FROM jsonb_array_elements(p->'changes') LOOP
   IF x->>'previousId' IS NOT NULL THEN
     SELECT * INTO a FROM purchase_awards WHERE project_id=pid AND id=(x->>'previousId')::uuid
       AND withdrawn_at IS NULL AND lock_version=(x->>'expectedLockVersion')::int FOR UPDATE;
     IF NOT FOUND THEN RAISE EXCEPTION 'LOCK_CONFLICT: 锁定结果已变化，请刷新'; END IF;
     IF x->>'action'='commit' AND nullif(trim(x->>'note'),'') IS NOT NULL AND a.commitment IS NULL THEN
       UPDATE purchase_awards SET commitment=x->>'note',lock_version=lock_version+1 WHERE id=a.id;
       CONTINUE;
     END IF;
     IF x->>'action' NOT IN ('release','replace') OR x->>'action' IS NULL THEN RAISE EXCEPTION 'LOCK_CONFLICT: 请明确操作'; END IF;
     IF a.commitment IS NOT NULL AND nullif(trim(x->>'released'),'') IS NULL THEN RAISE EXCEPTION 'LOCK_CONFLICT: 已对外确认，须先登记解除或更正结果'; END IF;
     UPDATE purchase_awards SET withdrawn_at=current_timestamp,withdrawn_by=actor,reason=x->>'note',released=x->>'released',lock_version=lock_version+1 WHERE id=a.id;
     IF x->>'action'='release' THEN CONTINUE; END IF;
   ELSIF x->>'action' IS DISTINCT FROM 'lock' THEN RAISE EXCEPTION 'LOCK_CONFLICT: 缺少原锁定记录';
   END IF;

   SELECT pv.*,inv.supplier_id,rr.event_key,rr.round_no INTO v FROM proposal_versions pv
   JOIN supplier_proposals sp ON sp.latest_version_id=pv.id AND sp.status='active'
   JOIN rfq_invitations inv ON inv.id=pv.invitation_id
   JOIN rfq_rounds rr ON rr.id=inv.round_id AND rr.status='active'
   JOIN project_suppliers ps ON ps.project_id=pid AND ps.supplier_id=inv.supplier_id AND ps.participation_status='active'
   JOIN rfq_event_suppliers es ON es.project_id=pid AND es.supplier_id=inv.supplier_id AND es.event_key=rr.event_key AND es.stage IN ('active','shortlisted')
   WHERE pv.id=(x->>'versionId')::uuid AND pv.project_id=pid
     AND inv.current_scope_correspondence_id=pv.based_on_scope_correspondence_id AND inv.status IN ('responded','clarifying','sent_waiting')
     AND (pv.valid_until IS NULL OR pv.valid_until::date >= (now() AT TIME ZONE 'Asia/Shanghai')::date)
     AND NOT EXISTS(SELECT 1 FROM rfq_invitations next WHERE next.predecessor_invitation_id=inv.id AND next.status NOT IN ('draft','declined'))
     FOR UPDATE OF sp,ps,es;
   IF NOT FOUND THEN RAISE EXCEPTION 'LOCK_CONFLICT: 已换轮、待重报、已过期或报价失效'; END IF;
   IF x->>'action'='replace' AND (a.event_key<>v.event_key OR a.supplier_id<>v.supplier_id) THEN RAISE EXCEPTION 'LOCK_CONFLICT: 改锁须对应原厂原事项'; END IF;
   IF NOT EXISTS(SELECT 1 FROM document_links WHERE project_id=pid AND proposal_version_id=v.id AND link_purposes_json ? 'quote') THEN
     RAISE EXCEPTION 'LOCK_CONFLICT: 请先补齐本版报价原件';
   END IF;
   IF coalesce(jsonb_array_length(x->'entries'),0)=0 THEN RAISE EXCEPTION 'LOCK_CONFLICT: 未选择设备'; END IF;
   resolved:='[]';
   FOR entry IN SELECT value FROM jsonb_array_elements(x->'entries') LOOP
     SELECT i.id,i.item_code,i.current_revision_id,rq.unit,rq.quantity_num,rq.name INTO req FROM project_items i
      JOIN item_requirement_revisions rq ON rq.id=i.current_revision_id
      WHERE i.id=(entry->>'itemId')::uuid AND i.project_id=pid AND i.item_kind='demand' AND i.status='active'
       AND i.current_revision_id=(entry->>'revisionId')::uuid
       AND NOT EXISTS (SELECT 1 FROM scope_items si WHERE si.correspondence_id=v.based_on_scope_correspondence_id
        AND si.project_item_id=i.id AND si.item_requirement_revision_id<>i.current_revision_id);
     IF NOT FOUND OR req.quantity_num IS NULL OR nullif(trim(req.unit),'') IS NULL THEN RAISE EXCEPTION 'LOCK_CONFLICT: 需求已变化或数量单位不明确'; END IF;
     IF EXISTS(SELECT 1 FROM jsonb_array_elements(resolved) e WHERE e->>'itemId'=req.id::text) THEN RAISE EXCEPTION 'LOCK_CONFLICT: 设备重复'; END IF;
     SELECT l.*,li.offered_qty_num,coalesce(v2_review_unit(l),li.offered_unit) AS offered_unit INTO line FROM quote_lines l JOIN quote_line_items li ON li.quote_line_id=l.id
      WHERE l.id=(entry->>'lineId')::uuid AND l.proposal_version_id=v.id AND li.project_item_id=req.id AND li.coverage_role IN ('supply_primary','supply_included')
      AND l.response_type='offered' AND l.pricing_role IN ('single_item','free_of_charge','bundle_total','included_in_line')
      AND v2_review_level(l) IN ('normal','conforming')
      AND NOT EXISTS(SELECT 1 FROM quote_lines fee WHERE fee.proposal_version_id=v.id
        AND fee.pricing_role='separate_fee' AND fee.fee_binding_mode='mandatory'
        AND (fee.required_with_quote_line_id=l.id OR (fee.required_with_quote_line_id IS NULL AND EXISTS(
          SELECT 1 FROM quote_line_items fl WHERE fl.quote_line_id=fee.id AND fl.project_item_id=req.id)))
        AND (fee.required_with_quote_line_id IS NULL OR v2_review_level(fee) NOT IN ('normal','conforming')
          OR fee.response_type<>'offered' OR fee.supplier_line_total_minor IS NULL OR fee.supplier_line_total_minor<0
          OR fee.computed_line_total_minor<>fee.supplier_line_total_minor))
      AND (l.computed_line_total_minor IS NULL OR l.supplier_line_total_minor IS NULL OR l.computed_line_total_minor=l.supplier_line_total_minor);
     IF NOT FOUND THEN RAISE EXCEPTION 'LOCK_CONFLICT: % 未找到对应有效报价行',req.item_code; END IF;
     qty:=(entry->>'qty')::numeric;
     offered:=coalesce(line.offered_qty_num,line.quantity_num);
     IF qty IS NULL OR qty<=0 OR qty::text IN ('NaN','Infinity') OR offered IS NULL OR qty>offered OR coalesce(nullif(line.offered_unit,''),line.unit) IS DISTINCT FROM req.unit THEN
       RAISE EXCEPTION 'LOCK_CONFLICT: % 数量超出实报或单位不匹配',req.item_code;
     END IF;
     IF qty<>offered AND (EXISTS(SELECT 1 FROM quote_lines f WHERE f.required_with_quote_line_id=line.id
        AND f.fee_binding_mode='mandatory') OR line.unit_price_decimal IS NULL OR line.pricing_role<>'single_item' OR nullif(line.condition_note,'') IS NOT NULL
       OR jsonb_array_length(coalesce(v.commercial_conditions_json,'[]'))>0 OR EXISTS(SELECT 1 FROM quote_lines WHERE proposal_version_id=v.id AND pricing_role='discount')) THEN
       RAISE EXCEPTION 'LOCK_CONFLICT: % 无法直接拆量，请先让厂家重报',req.item_code; END IF;
     IF line.pricing_role IN ('free_of_charge','included_in_line') THEN amount:=0;
     ELSIF line.pricing_role='bundle_total' THEN
       amount:=CASE WHEN EXISTS(SELECT 1 FROM jsonb_array_elements(resolved) e WHERE e->>'lineId'=line.id::text) THEN 0 ELSE line.supplier_line_total_minor END;
     ELSIF qty=offered AND line.supplier_line_total_minor IS NOT NULL THEN amount:=line.supplier_line_total_minor;
     ELSE amount:=round(line.unit_price_decimal*qty*power(10::numeric,v.minor_unit)); END IF;
     IF NOT EXISTS(SELECT 1 FROM jsonb_array_elements(resolved) e WHERE e->>'lineId'=line.id::text) THEN
       amount:=amount+coalesce((SELECT sum(f.supplier_line_total_minor) FROM quote_lines f
         WHERE f.proposal_version_id=v.id AND f.required_with_quote_line_id=line.id
           AND f.pricing_role='separate_fee' AND f.fee_binding_mode='mandatory'),0);
     END IF;
     IF amount IS NULL OR amount<0 THEN RAISE EXCEPTION 'LOCK_CONFLICT: % 缺少可采用的价格',req.item_code; END IF;
     resolved:=resolved||jsonb_build_array(jsonb_build_object('itemId',req.id,'revisionId',req.current_revision_id,'code',req.item_code,
      'qty',qty::text,'unit',req.unit,'amount',amount::text,'lineId',line.id,'currency',v.currency,'minorUnit',v.minor_unit));
   END LOOP;
   IF EXISTS(SELECT 1 FROM quote_lines l JOIN quote_line_items li ON li.quote_line_id=l.id
       WHERE l.proposal_version_id=v.id AND li.coverage_role IN ('supply_primary','supply_included')
       AND (l.id IN (SELECT (e->>'lineId')::uuid FROM jsonb_array_elements(resolved) e)
        OR l.included_in_quote_line_id IN (SELECT (e->>'lineId')::uuid FROM jsonb_array_elements(resolved) e))
       AND NOT EXISTS(SELECT 1 FROM jsonb_array_elements(resolved) e WHERE e->>'itemId'=li.project_item_id::text AND e->>'lineId'=l.id::text))
     OR EXISTS(SELECT 1 FROM quote_lines l JOIN jsonb_array_elements(resolved) e ON e->>'lineId'=l.id::text
       WHERE l.included_in_quote_line_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM jsonb_array_elements(resolved) z WHERE z->>'lineId'=l.included_in_quote_line_id::text))
     THEN RAISE EXCEPTION 'LOCK_CONFLICT: 整套或已含配套不可单独采用'; END IF;
   INSERT INTO purchase_awards(project_id,supplier_id,event_key,invitation_id,version_id,entries,actor_id)
    VALUES(pid,v.supplier_id,v.event_key,v.invitation_id,v.id,resolved,actor);
   result:=result||resolved;
 END LOOP;
 SELECT i.item_code,rq.quantity_num,sum((e->>'qty')::numeric) used INTO r FROM purchase_awards aw
   CROSS JOIN LATERAL jsonb_array_elements(aw.entries) e JOIN project_items i ON i.id=(e->>'itemId')::uuid
   JOIN item_requirement_revisions rq ON rq.id=i.current_revision_id
   WHERE aw.project_id=pid AND aw.withdrawn_at IS NULL GROUP BY i.id,i.item_code,rq.quantity_num
   HAVING sum((e->>'qty')::numeric)>rq.quantity_num LIMIT 1;
 IF FOUND THEN RAISE EXCEPTION 'LOCK_CONFLICT: % 需求 %，合计锁定 %，请调整数量',r.item_code,r.quantity_num,r.used; END IF;
 INSERT INTO command_receipts(project_id,command_type,idempotency_key,payload_hash,response_json) VALUES(pid,'award',idem,p->>'payloadHash',result);
 RETURN result;
END $$;
