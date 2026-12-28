-- Keep all selection checks in the transaction that owns the project lock.
-- v2_cmd_awards also locks the invitations, checks quantities, records receipts and
-- applies releases/replacements. Any rejected decision rolls the whole batch back.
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
 PERFORM 1 FROM projects WHERE id=pid FOR UPDATE;
 IF EXISTS (SELECT FROM command_receipts WHERE project_id=pid AND command_type='award'
      AND idempotency_key=command->>'idempotencyKey') THEN
   RETURN v2_cmd_awards(command);
 END IF;
 IF EXISTS (SELECT FROM jsonb_array_elements(command->'changes') ch JOIN agreement_reviews a
       ON a.version_id::text=ch->>'versionId' AND a.project_id=pid WHERE ch->>'action' IN ('lock','replace')
       AND a.sheet ? 'origins' AND NOT EXISTS (SELECT FROM command_receipts r WHERE r.project_id=pid
         AND r.command_type='quote_verified' AND r.idempotency_key=a.version_id::text)) THEN
   RETURN '{"hold":"原表未核完整，禁止锁定"}'::jsonb;
 END IF;
 result := v2_cmd_awards(command);
 FOR change IN SELECT value FROM jsonb_array_elements(command->'changes')
    WHERE value->>'action' IN ('lock','replace') LOOP
   SELECT * INTO STRICT v FROM proposal_versions WHERE project_id=pid AND id=(change->>'versionId')::uuid;
   IF EXISTS (SELECT FROM agreement_reviews a WHERE a.project_id=pid AND a.version_id=v.id
       AND a.sheet ? 'origins' AND NOT EXISTS (SELECT FROM command_receipts r WHERE r.project_id=pid
         AND r.command_type='quote_verified' AND r.idempotency_key=v.id::text)) THEN
     RAISE EXCEPTION 'LOCK_CONFLICT: 原表未核完整，禁止锁定';
   END IF;
   IF (SELECT verdict FROM review_records WHERE project_id=pid AND proposal_version_id=v.id
       AND review_type='technical_acceptability' ORDER BY reviewed_at DESC,id DESC LIMIT 1)
       NOT IN ('acceptable','applicable') THEN
     RAISE EXCEPTION 'LOCK_CONFLICT: 本版技术审查未通过或需要澄清';
   END IF;
   IF EXISTS (SELECT FROM jsonb_array_elements(change->'entries') e
      JOIN quote_lines l ON l.id=(e->>'lineId')::uuid
      LEFT JOIN scope_items si ON si.correspondence_id=v.based_on_scope_correspondence_id
        AND si.project_item_id=(e->>'itemId')::uuid AND si.item_requirement_revision_id=(e->>'revisionId')::uuid
      WHERE si.id IS NULL OR (l.pricing_role IN ('single_item','bundle_total')
        AND coalesce(l.supplier_line_total_minor,
          CASE WHEN l.pricing_role='single_item' THEN round(l.unit_price_decimal*(e->>'qty')::numeric*power(10::numeric,v.minor_unit)) END,0)<=0)) THEN
     RAISE EXCEPTION 'LOCK_CONFLICT: 设备不属于本轮发函修订或未明确有效价格';
   END IF;
   SELECT array_agg(DISTINCT l.id::text) INTO picked FROM quote_lines l
    JOIN jsonb_array_elements(change->'entries') e ON l.id::text=e->>'lineId' OR
     (l.required_with_quote_line_id::text=e->>'lineId' AND l.fee_binding_mode='mandatory' AND l.pricing_role='separate_fee')
    WHERE l.proposal_version_id=v.id;
   FOR rule IN SELECT value FROM jsonb_array_elements(coalesce(v.commercial_conditions_json,'[]'))
      WHERE nullif(value->>'targetLineId','') IS NULL OR value->>'targetLineId'=ANY(picked) LOOP
     IF rule->>'ruleType'='unclear' OR
       (rule->>'ruleType'='requires_lines' AND (jsonb_array_length(coalesce(rule->'requiredLineIds','[]'))=0 OR
          EXISTS (SELECT FROM jsonb_array_elements_text(rule->'requiredLineIds') x WHERE NOT (x=ANY(picked))))) OR
       (rule->>'ruleType'='requires_full_proposal' AND EXISTS (SELECT FROM quote_lines l
         WHERE l.proposal_version_id=v.id AND l.response_type='offered' AND l.pricing_role IN ('single_item','bundle_total')
         AND NOT (l.id::text=ANY(picked)))) THEN
       RAISE EXCEPTION 'LOCK_CONFLICT: 请核实整单采购、捆绑行或未明确的商务条件';
     END IF;
   END LOOP;
   IF EXISTS (SELECT FROM agreement_reviews a CROSS JOIN LATERAL jsonb_each(a.sheet->'origins') o
      WHERE a.version_id=v.id AND o.key=ANY(picked) AND o.value->>'kind'='allocated'
        AND EXISTS (SELECT FROM jsonb_each(a.sheet->'origins') peer
          WHERE peer.value->>'order'=o.value->>'order' AND NOT (peer.key=ANY(picked)))) THEN
     RAISE EXCEPTION 'LOCK_CONFLICT: 我方拆分仅供核算，请整行采用或取得独立分购报价';
   END IF;
   IF EXISTS (SELECT FROM jsonb_array_elements(change->'entries') e WHERE e ? 'independentBasis'
     AND (jsonb_typeof(e->'independentBasis')<>'string' OR length(e->>'independentBasis')>4000)) THEN
     RAISE EXCEPTION 'LOCK_CONFLICT: 请用文字说明独立采购依据及出处';
   END IF;
   IF EXISTS (WITH RECURSIVE children AS (
     SELECT i.id,i.item_kind FROM project_items i JOIN jsonb_array_elements(change->'entries') e ON i.parent_id=(e->>'itemId')::uuid
       WHERE i.project_id=pid AND i.status='active' AND nullif(trim(e->>'independentBasis'),'') IS NULL
     UNION SELECT i.id,i.item_kind FROM project_items i JOIN children c ON c.id=i.parent_id
       WHERE i.project_id=pid AND i.status='active')
     SELECT FROM children c WHERE c.item_kind='demand' AND NOT EXISTS (
       SELECT FROM quote_line_items li JOIN quote_lines l ON l.id=li.quote_line_id
       JOIN project_items i ON i.id=li.project_item_id
       JOIN item_requirement_revisions rev ON rev.id=i.current_revision_id
       JOIN scope_items si ON si.correspondence_id=v.based_on_scope_correspondence_id AND si.project_item_id=i.id
         AND si.item_requirement_revision_id=rev.id
       WHERE li.project_item_id=c.id AND l.proposal_version_id=v.id AND l.response_type='offered'
         AND li.coverage_role IN ('supply_primary','supply_included') AND v2_review_level(l) IN ('normal','conforming')
         AND coalesce(li.offered_qty_num,l.quantity_num)=rev.quantity_num
         AND coalesce(v2_review_unit(l),nullif(li.offered_unit,''),l.unit)=rev.unit
         AND (l.pricing_role IN ('free_of_charge','included_in_line') OR
           (l.pricing_role IN ('single_item','bundle_total') AND l.supplier_line_total_minor>0)))) THEN
     RAISE EXCEPTION 'LOCK_CONFLICT: 必配项缺失或待核，请先核实供货范围或取得独立报价';
   END IF;
   IF EXISTS (SELECT FROM jsonb_array_elements(change->'entries') e WHERE nullif(trim(e->>'independentBasis'),'') IS NOT NULL) THEN
     UPDATE purchase_awards aw SET entries=(
       SELECT jsonb_agg(stored.e || CASE WHEN nullif(trim(requested.e->>'independentBasis'),'') IS NOT NULL
         THEN jsonb_build_object('independentBasis',trim(requested.e->>'independentBasis')) ELSE '{}'::jsonb END ORDER BY stored.ord)
       FROM jsonb_array_elements(aw.entries) WITH ORDINALITY stored(e,ord)
       JOIN jsonb_array_elements(change->'entries') requested(e) ON requested.e->>'itemId'=stored.e->>'itemId')
     WHERE aw.project_id=pid AND aw.version_id=v.id AND aw.withdrawn_at IS NULL;
   END IF;
 END LOOP;
 IF EXISTS (WITH RECURSIVE selected AS (
    SELECT a.version_id vid,e FROM purchase_awards a CROSS JOIN LATERAL jsonb_array_elements(a.entries) e
     WHERE a.project_id=pid AND a.withdrawn_at IS NULL),
  parents AS (SELECT id child,parent_id parent FROM project_items WHERE project_id=pid AND parent_id IS NOT NULL
    UNION SELECT p.child,i.parent_id FROM parents p JOIN project_items i ON i.id=p.parent WHERE i.parent_id IS NOT NULL)
  SELECT FROM selected a JOIN selected b ON a.vid<>b.vid
    JOIN parents p ON p.parent::text=a.e->>'itemId' AND p.child::text=b.e->>'itemId'
    JOIN quote_lines l ON l.id::text=a.e->>'lineId'
    WHERE l.pricing_role='bundle_total' AND EXISTS (SELECT FROM jsonb_array_elements(command->'changes') op
      WHERE op->>'action' IN ('lock','replace') AND op->>'versionId' IN (a.vid::text,b.vid::text))) THEN
    RAISE EXCEPTION 'LOCK_CONFLICT: 整包与下属设备跨报价重复，请先确认供货范围';
 END IF;
 RETURN result;
END $$;

CREATE OR REPLACE FUNCTION v2_cmd_delete_unissued_task(p jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER AS $$
DECLARE
 pid uuid := (p->>'projectId')::uuid;
 iid uuid := (p->>'invitationId')::uuid;
 cid uuid := (p#>>'{issues,0,id}')::uuid;
 idem text := nullif(trim(p->>'idempotencyKey'),'');
 inv rfq_invitations%ROWTYPE;
 prior command_receipts%ROWTYPE;
 c clarifications%ROWTYPE;
 result jsonb;
BEGIN
 SELECT * INTO inv FROM rfq_invitations WHERE project_id=pid AND id=iid FOR UPDATE;
 IF NOT FOUND OR idem IS NULL OR jsonb_array_length(p->'issues') IS DISTINCT FROM 1 THEN
   RAISE EXCEPTION 'LOCK_CONFLICT: 请重新选择要删除的待办';
 END IF;
 SELECT * INTO prior FROM command_receipts WHERE project_id=pid AND command_type='clarify' AND idempotency_key=idem;
 IF FOUND THEN
   IF prior.payload_hash IS DISTINCT FROM p->>'payloadHash' THEN RAISE EXCEPTION 'IDEMPOTENCY_CONFLICT'; END IF;
   RETURN prior.response_json;
 END IF;
 SELECT * INTO c FROM clarifications WHERE id=cid AND project_id=pid AND invitation_id=iid FOR UPDATE;
 IF NOT FOUND OR inv.lock_version IS DISTINCT FROM (p->>'expectedLockVersion')::int
   OR c.lock_version IS DISTINCT FROM (p#>>'{issues,0,lockVersion}')::int OR v2_is_inquiry_locked(iid)
   OR c.status<>'open' OR c.lock_version<>1 OR c.review_context ?| ARRAY['issueKey','decisions','decision']
   OR c.supplier_reply_summary IS NOT NULL OR c.resolution_note IS NOT NULL
   OR EXISTS(SELECT FROM clarification_refs WHERE clarification_id=cid AND correspondence_id IS NOT NULL)
   OR EXISTS(SELECT FROM document_links WHERE clarification_id=cid)
 THEN RAISE EXCEPTION 'LOCK_CONFLICT: 只能删除未发出、未办理的手工待办，请刷新核对'; END IF;
 DELETE FROM clarification_refs WHERE project_id=pid AND clarification_id=cid;
 DELETE FROM clarifications WHERE project_id=pid AND id=cid;
 UPDATE rfq_invitations SET lock_version=lock_version+1 WHERE id=iid;
 result:=jsonb_build_object('id',cid);
 INSERT INTO command_receipts(project_id,command_type,idempotency_key,payload_hash,response_json)
 VALUES(pid,'clarify',idem,p->>'payloadHash',result);
 RETURN result;
END $$;

CREATE OR REPLACE FUNCTION v2_qry_review_tasks(pid uuid,iid uuid)
RETURNS jsonb LANGUAGE sql STABLE SECURITY INVOKER AS $$
 SELECT coalesce(jsonb_agg(jsonb_build_object(
   'id',q.id,'projectId',pid,'invitationId',i.id,'supplierId',i.supplier_id,'roundNo',r.round_no,
   'supplierName',coalesce(nullif(s.short_name,''),s.name),'device',coalesce(l.supplier_spec_text,l.supplier_item_name,''),
   'context',q.review_context,'status',q.status,'question',q.question,'scopeKind',q.scope_kind,
   'issueType',q.issue_type,'lockVersion',q.lock_version,'createdAt',q._created_at,'resolvedAt',q.resolved_at,
   'resolutionNote',q.resolution_note,'outboundSummary',q.outbound_summary,'supplierReplySummary',q.supplier_reply_summary,
   'sourceDocumentId',q.source_document_id,'sourcePageRef',q.source_page_ref,
   'refs',coalesce((select jsonb_agg(jsonb_build_object('id',f.id,'refRole',f.ref_role,
     'correspondenceId',f.correspondence_id,'proposalVersionId',f.proposal_version_id,'projectItemId',f.project_item_id))
     from clarification_refs f where f.clarification_id=q.id),'[]')) order by q._created_at desc),'[]')
 FROM clarifications q JOIN rfq_invitations i ON i.id=q.invitation_id
 JOIN rfq_rounds r ON r.id=i.round_id JOIN suppliers s ON s.id=i.supplier_id
 LEFT JOIN quote_lines l ON l.id=nullif(q.review_context->>'lineId','')::uuid
 WHERE q.project_id=pid AND (iid IS NULL OR i.id=iid)
$$;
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

CREATE OR REPLACE FUNCTION v2_cmd_verified_publish(p jsonb, proof jsonb, preview boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER AS $$
DECLARE
  pid uuid := (p->>'projectId')::uuid;
  sid uuid := (p->>'proposalId')::uuid;
  result jsonb;
BEGIN
  IF preview IS NULL OR proof IS NULL OR proof->>'actorId' IS DISTINCT FROM p->>'actorId' THEN
    RAISE EXCEPTION 'LOCK_CONFLICT: 缺少提交身份或预演标识';
  END IF;
  -- Row ids are regenerated for every publication. Do not drop an open restriction
  -- for which no stable equipment id or whole-offer scope exists.
  PERFORM 1 FROM rfq_invitations i JOIN supplier_proposals sp ON sp.invitation_id=i.id
    WHERE sp.id=sid AND sp.project_id=pid FOR UPDATE OF i;
  IF NOT EXISTS (SELECT FROM proposal_versions WHERE proposal_id=sid AND idempotency_key=p->>'idempotencyKey')
    AND EXISTS (SELECT FROM clarifications q WHERE q.project_id=pid AND q.review_context->>'proposalId'=sid::text
      AND q.status NOT IN ('resolved','accepted_deviation') AND q.review_context->>'blocking'='true'
      AND q.review_context ? 'issueKey' AND coalesce(q.review_context->>'wholeOffer','false')<>'true'
      AND jsonb_array_length(q.review_context->'lineIds')>0
      AND coalesce(jsonb_array_length(q.review_context->'itemIds'),0)=0
      AND NOT EXISTS (SELECT FROM jsonb_array_elements(p#>'{receipt,issues}') issue
         WHERE issue->>'issueKey'=q.review_context->>'issueKey' AND issue->>'blocking'='true'
           AND jsonb_array_length(issue->'lineNos')>0)) THEN
    RAISE EXCEPTION 'LOCK_CONFLICT: 仍有仅关联旧报价行的未结限制，请在新版按原问题编号重新关联报价行，或先核实办理';
  END IF;
  IF p ? 'receipt' THEN
    IF NOT preview AND NOT EXISTS (
      SELECT 1 FROM command_receipts WHERE project_id=pid AND command_type='quote_original'
        AND idempotency_key=proof->>'originalKey' AND idempotency_key LIKE sid::text||':%'
        AND payload_hash=p->>'originalHash'
    ) THEN RETURN '{"unregistered":true}'::jsonb; END IF;
  ELSIF preview OR EXISTS (
    SELECT 1 FROM command_receipts r WHERE r.project_id=pid AND r.command_type='quote_original'
      AND r.idempotency_key LIKE sid::text||':%' AND r.response_json#>>'{original,documentId}' IN
        (SELECT d->>'documentId' FROM jsonb_array_elements(p->'documentLinks') d)
    UNION ALL SELECT 1 FROM agreement_reviews a JOIN proposal_versions v ON v.id=a.version_id
      WHERE v.proposal_id=sid AND v.id=(p->>'baseVersionId')::uuid AND a.sheet ? 'origins'
  ) THEN RETURN '{"unregistered":true}'::jsonb;
  END IF;
  BEGIN
    IF p ? 'receipt' THEN
      result := v2_cmd_publish_receipt(p,false);
    ELSE
      result := v2_cmd_publish_with_specs(p);
    END IF;
    IF result->>'versionId' IS NULL THEN RAISE EXCEPTION 'LOCK_CONFLICT: 缺少版本回执'; END IF;
    IF NOT coalesce((result->>'replayed')::boolean,false) THEN
      INSERT INTO command_receipts(project_id,command_type,idempotency_key,payload_hash,response_json)
      VALUES(pid,'quote_verified',result->>'versionId',p->>'payloadHash',proof);
    END IF;
    IF preview THEN RAISE SQLSTATE 'ZP002'; END IF;
  EXCEPTION WHEN SQLSTATE 'ZP002' THEN
    IF NOT preview OR result IS NULL THEN RAISE; END IF;
    IF coalesce((result->>'replayed')::boolean,false) THEN RETURN result; END IF;
    RETURN (result-'versionId')||jsonb_build_object('preview',true);
  END;
  RETURN result;
END $$;
