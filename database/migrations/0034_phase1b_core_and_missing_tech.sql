-- Phase 1B: 缺技术协议改报链、责任方 scopeKind 正交化、历史发函快照冻结与手工/AI 待办结构对齐
-- 遵循平台约束：纯前向迁移，不使用 DO $$ 块，不原地修改历史迁移。

-- 1) 冻结历史发函快照的采购编号、父级与排序（避免后期改号/挪树污染已发询价单历史快照）
ALTER TABLE scope_items
  ADD COLUMN IF NOT EXISTS snapshot_item_code varchar(64),
  ADD COLUMN IF NOT EXISTS snapshot_parent_id uuid,
  ADD COLUMN IF NOT EXISTS snapshot_sort_order integer;

UPDATE scope_items si
SET snapshot_item_code = pi.item_code,
    snapshot_parent_id = pi.parent_id,
    snapshot_sort_order = pi.sort_order
FROM project_items pi
WHERE pi.id = si.project_item_id
  AND si.snapshot_item_code IS NULL;

CREATE OR REPLACE FUNCTION v2_trg_freeze_scope_item_snapshot()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER AS $$
DECLARE
  pi_row project_items%ROWTYPE;
BEGIN
  IF NEW.snapshot_item_code IS NULL OR NEW.snapshot_sort_order IS NULL THEN
    SELECT * INTO pi_row FROM project_items WHERE id = NEW.project_item_id;
    IF FOUND THEN
      IF NEW.snapshot_item_code IS NULL THEN NEW.snapshot_item_code := pi_row.item_code; END IF;
      IF NEW.snapshot_parent_id IS NULL THEN NEW.snapshot_parent_id := pi_row.parent_id; END IF;
      IF NEW.snapshot_sort_order IS NULL THEN NEW.snapshot_sort_order := pi_row.sort_order; END IF;
    END IF;
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS trg_freeze_scope_item_snapshot ON scope_items;
CREATE TRIGGER trg_freeze_scope_item_snapshot
  BEFORE INSERT ON scope_items
  FOR EACH ROW EXECUTE FUNCTION v2_trg_freeze_scope_item_snapshot();

-- 2) 升级 v2_cmd_publish_checked：支持缺技术协议首报后的纯调价改报，同时保护已有技术协议不被静默丢失
CREATE OR REPLACE FUNCTION v2_cmd_publish_checked(p jsonb) RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER AS $$
DECLARE
 pid uuid := (p->>'projectId')::uuid;
 sid uuid := (p->>'proposalId')::uuid;
 inv rfq_invitations%ROWTYPE;
 sp supplier_proposals%ROWTYPE;
 oldv proposal_versions%ROWTYPE;
 doc jsonb;
 fresh text[]:='{}';
 purposes text[]:='{}';
 needs_both boolean;
 oldv_had_tech boolean := false;
BEGIN
 SELECT i.* INTO STRICT inv FROM rfq_invitations i JOIN supplier_proposals s ON s.invitation_id=i.id
 WHERE s.id=sid AND s.project_id=pid FOR UPDATE OF i;
 SELECT * INTO STRICT sp FROM supplier_proposals WHERE id=sid FOR UPDATE;
 IF EXISTS(SELECT 1 FROM proposal_versions WHERE proposal_id=sid AND idempotency_key=p->>'idempotencyKey') THEN
   RETURN v2_cmd_publish_proposal_version(p);
 END IF;
 IF p->>'publishMode'='internal_revision' THEN
   SELECT * INTO STRICT oldv FROM proposal_versions WHERE proposal_id=sid AND id=(p->>'baseVersionId')::uuid;
   RETURN v2_cmd_publish_proposal_version(p||jsonb_build_object('basedOnScopeCorrespondenceId',oldv.based_on_scope_correspondence_id));
 END IF;
 SELECT * INTO oldv FROM proposal_versions WHERE id=sp.latest_version_id;
 IF oldv.id IS NOT NULL THEN
   SELECT EXISTS(
     SELECT 1 FROM document_links dl
     WHERE dl.proposal_version_id = oldv.id
       AND dl.link_purposes_json ? 'tech_agreement'
   ) INTO oldv_had_tech;
 END IF;
 IF inv.current_scope_correspondence_id IS NULL OR inv.current_scope_correspondence_id IS DISTINCT FROM (p->>'basedOnScopeCorrespondenceId')::uuid THEN
   RAISE EXCEPTION 'LOCK_CONFLICT: 请核对已发询价范围';
 END IF;
 SELECT event_type='scope_change' AND oldv.based_on_scope_correspondence_id IS DISTINCT FROM c.id INTO needs_both
 FROM correspondence c WHERE c.id=inv.current_scope_correspondence_id;
 FOR doc IN SELECT value FROM jsonb_array_elements(p->'documentLinks') LOOP
   IF NOT EXISTS (SELECT 1 FROM documents d WHERE d.id=(doc->>'documentId')::uuid AND d.project_id=pid AND (d.supplier_id IS NULL OR d.supplier_id=inv.supplier_id)) THEN
     RAISE EXCEPTION 'LOCK_CONFLICT: 原件与项目或厂家不符';
   END IF;
   purposes:=purposes||ARRAY(SELECT jsonb_array_elements_text(doc->'purposes'));
   IF NOT EXISTS (SELECT 1 FROM document_links dl JOIN proposal_versions pv ON pv.id=dl.proposal_version_id
     WHERE dl.document_id=(doc->>'documentId')::uuid AND (pv.proposal_id=sid OR pv.invitation_id<>inv.id)) THEN
     fresh:=fresh||ARRAY(SELECT jsonb_array_elements_text(doc->'purposes'));
   END IF;
 END LOOP;
 -- 范围变更后：必须附新报价单；若旧版已有技术协议或本次附技术协议，则技术协议也须同步更新
 IF needs_both AND (
   NOT ('quote' = ANY(fresh))
   OR ((oldv_had_tech OR 'tech_agreement' = ANY(purposes)) AND NOT ('tech_agreement' = ANY(fresh)))
 ) THEN
   RAISE EXCEPTION 'LOCK_CONFLICT: 修正范围后须补新报价及对应技术协议，请先暂存';
 ELSIF oldv.id IS NOT NULL AND (
   NOT (fresh && ARRAY['quote','tech_agreement'])
   OR NOT ('quote' = ANY(purposes))
   OR (oldv_had_tech AND NOT ('tech_agreement' = ANY(purposes)))
 ) THEN
   RAISE EXCEPTION 'LOCK_CONFLICT: 请补修正件并勾选仍有效的原件，未收齐可暂存';
 END IF;
 -- 新原件必须覆盖本次真实变动的维度（金额变化需新报价单；有技术协议体系下规格/技术说明变化需新技术协议，缺协议纯调价新报价单可随新报价更新规格摘要）
 IF oldv.id IS NOT NULL AND NOT ('quote'=ANY(fresh)) AND (
   oldv.currency IS DISTINCT FROM coalesce(p->>'currency','CNY')
   OR oldv.minor_unit IS DISTINCT FROM coalesce((p->>'minorUnit')::int,2)
   OR oldv.cover_total_minor IS DISTINCT FROM nullif(p->>'coverTotalMinor','')::bigint
   OR oldv.tax_rate IS DISTINCT FROM nullif(p->>'taxRate','')::numeric
   OR oldv.tax_mode IS DISTINCT FROM coalesce(p->>'taxMode','unknown')
   OR EXISTS (
     SELECT 1 FROM (SELECT * FROM quote_lines WHERE proposal_version_id=oldv.id) l
     FULL JOIN jsonb_array_elements(p->'lines') x ON l.line_no=(x->>'lineNo')::int
     WHERE l.id IS NULL OR x IS NULL OR
       (l.pricing_role,l.response_type,l.quantity_num,l.unit,l.unit_price_decimal,l.supplier_line_total_minor)
       IS DISTINCT FROM
       (x->>'pricingRole',x->>'responseType',nullif(x->>'quantityNum','')::numeric,nullif(x->>'unit',''),
        nullif(x->>'unitPriceDecimal','')::numeric,nullif(x->>'supplierLineTotalMinor','')::bigint)
   )
 ) THEN RAISE EXCEPTION 'LOCK_CONFLICT: 报价明细或金额有变化，请补新报价单'; END IF;
 IF oldv.id IS NOT NULL AND NOT ('tech_agreement'=ANY(fresh))
   AND (oldv_had_tech OR 'tech_agreement'=ANY(purposes) OR NOT ('quote'=ANY(fresh)))
   AND EXISTS (
   SELECT 1 FROM (SELECT * FROM quote_lines WHERE proposal_version_id=oldv.id) l
   FULL JOIN jsonb_array_elements(p->'lines') x ON l.line_no=(x->>'lineNo')::int
   WHERE (l.supplier_spec_text,l.tech_note) IS DISTINCT FROM
     (nullif(x->>'supplierSpecText',''),nullif(x->>'techNote',''))
 ) THEN RAISE EXCEPTION 'LOCK_CONFLICT: 厂家规格或技术说明有变化，请补新技术协议'; END IF;
 -- A manually entered response can have no separately uploaded files.
 IF p->>'primaryCorrespondenceId' IS NULL AND p->>'requestId' IS NOT NULL THEN
   doc:=v2_cmd_record_correspondence(jsonb_build_object('projectId',pid,'invitationId',inv.id,
     'requestId',p->>'requestId','direction','inbound','eventType','inbound_files','channel','other','summary','登记厂家报价'));
   p:=p||jsonb_build_object('primaryCorrespondenceId',doc->>'correspondenceId');
 END IF;
 IF p->>'primaryCorrespondenceId' IS NOT NULL AND NOT EXISTS (
   SELECT 1 FROM correspondence c WHERE c.id=(p->>'primaryCorrespondenceId')::uuid AND c.invitation_id=inv.id
     AND c.direction='inbound' AND c.request_id=(p->>'requestId')::uuid AND c.supplement_to IS NULL
 ) THEN RAISE EXCEPTION 'LOCK_CONFLICT: 来件与我方要求不符'; END IF;
 RETURN v2_cmd_publish_proposal_version(p);
END $$;

-- 3) 升级 v2_cmd_publish_receipt：支持空 fields（缺技术协议纯报价不造假摘录）与显式 scopeKind 正交落库
CREATE OR REPLACE FUNCTION v2_cmd_publish_receipt(p jsonb, preview boolean DEFAULT false)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER AS $$
DECLARE
 pid uuid := (p->>'projectId')::uuid;
 sid uuid := (p->>'proposalId')::uuid;
 inv rfq_invitations%ROWTYPE;
 prop supplier_proposals%ROWTYPE;
 pack jsonb := p->'receipt';
 result jsonb;
 vid uuid;
 mapped jsonb;
 item jsonb;
 doc documents%ROWTYPE;
 ctx jsonb;
 old clarifications%ROWTYPE;
 qid uuid;
 tasks jsonb:='{}';
 affected jsonb;
 codes jsonb;
 lines jsonb;
 resolved_scope_kind text;
 resolved_issue_type text;
BEGIN
 SELECT i.* INTO STRICT inv FROM rfq_invitations i JOIN supplier_proposals s ON s.invitation_id=i.id
 WHERE s.id=sid AND i.project_id=pid FOR UPDATE OF i;
 SELECT * INTO STRICT prop FROM supplier_proposals WHERE id=sid AND project_id=pid FOR UPDATE;
 IF EXISTS(SELECT 1 FROM proposal_versions WHERE proposal_id=sid AND idempotency_key=p->>'idempotencyKey') THEN
   result:=v2_cmd_publish_with_specs(p);
   RETURN result||jsonb_build_object('issueTasks',coalesce((SELECT sheet->'issueTasks' FROM agreement_reviews WHERE version_id=(result->>'versionId')::uuid),'{}'::jsonb));
 END IF;
 IF inv.lock_version IS DISTINCT FROM (pack->>'invitationLock')::integer
    OR v2_is_inquiry_locked(inv.id) OR prop.draft_payload_json IS NOT NULL OR prop.status<>'active'
    OR (p->>'publishMode'='internal_revision' AND (prop.latest_version_id IS NULL OR
       prop.latest_version_id IS DISTINCT FROM (p->>'baseVersionId')::uuid)) THEN
   RAISE EXCEPTION 'LOCK_CONFLICT: 询价有更新、草稿或已锁定，请重新核对';
 END IF;
 IF NOT EXISTS(SELECT 1 FROM correspondence c WHERE c.id=(p->>'primaryCorrespondenceId')::uuid
   AND c.invitation_id=inv.id AND c.direction='inbound' AND c.delivery_status='received'
   AND (c.request_id IS NULL OR c.request_id=coalesce((p->>'requestId')::uuid,(p->>'basedOnScopeCorrespondenceId')::uuid))) THEN
   RAISE EXCEPTION 'LOCK_CONFLICT: 缺少对应的厂家来件';
 END IF;
 -- Preserve printed identity. A documented review must bind both revisions.
 IF NOT EXISTS(SELECT 1 FROM correspondence WHERE invitation_id=inv.id AND direction='outbound'
    AND delivery_status='notified' AND id=(p->>'basedOnScopeCorrespondenceId')::uuid)
    OR (p->>'publishMode'='internal_revision' AND NOT EXISTS(SELECT 1 FROM proposal_versions v
      WHERE v.id=prop.latest_version_id AND v.based_on_scope_correspondence_id=(p->>'basedOnScopeCorrespondenceId')::uuid))
 THEN RAISE EXCEPTION 'LOCK_CONFLICT: 发函快照不匹配'; END IF;
 IF EXISTS(
   SELECT 1 FROM jsonb_array_elements(pack->'origins') o
   JOIN jsonb_array_elements(p->'lines') l ON l->>'lineNo'=o->>'lineNo'
   LEFT JOIN project_items pi ON pi.project_id=pid AND pi.id=(l#>>'{itemLinks,0,projectItemId}')::uuid
   LEFT JOIN scope_items si ON si.correspondence_id=(p->>'basedOnScopeCorrespondenceId')::uuid AND si.project_item_id=pi.id
   WHERE o->>'kind' IN ('matched','reviewed','allocated','zero','reference') AND (
     si.id IS NULL OR pi.item_code IS DISTINCT FROM regexp_replace(coalesce(o#>>'{review,code}',o#>>'{allocation,code}',o#>>'{supplement,code}',o->>'code'),'[[:space:]]','','g')
     OR (o->>'kind'='reviewed' AND (si.item_requirement_revision_id IS DISTINCT FROM (o#>>'{review,sentRevisionId}')::uuid
       OR pi.current_revision_id IS DISTINCT FROM (o#>>'{review,currentRevisionId}')::uuid))
     OR (l->>'deviationLevel'='major_deviation' AND si.item_requirement_revision_id IS DISTINCT FROM (o#>>'{difference,revisionId}')::uuid))
 ) THEN RAISE EXCEPTION 'LOCK_CONFLICT: 厂家原编号、发函修订与设备不一致'; END IF;
 IF EXISTS(SELECT 1 FROM jsonb_array_elements(pack->'origins') o
   JOIN project_items pi ON pi.project_id=pid AND pi.item_code=regexp_replace(coalesce(o->>'code',o#>>'{supplement,code}'),'[[:space:]]','','g')
   JOIN scope_items si ON si.project_item_id=pi.id AND si.correspondence_id=(p->>'basedOnScopeCorrespondenceId')::uuid
   WHERE o->>'kind' IN ('extra','previous','fee','allocated','reviewed'))
 THEN RAISE EXCEPTION 'LOCK_CONFLICT: 已有完整发函编号，不能丢弃设备对应关系'; END IF;
 FOR item IN SELECT value FROM jsonb_array_elements(pack->'documents') LOOP
   SELECT * INTO doc FROM documents WHERE project_id=pid AND id=(item->>'id')::uuid FOR SHARE;
   IF NOT FOUND OR doc.contains_price IS NOT TRUE OR doc.content_sha256 IS DISTINCT FROM item->>'sha256'
     OR (doc.supplier_id IS NOT NULL AND doc.supplier_id<>inv.supplier_id)
     OR NOT EXISTS(SELECT 1 FROM document_links dl JOIN correspondence c ON dl.correspondence_id=c.id
        WHERE dl.document_id=doc.id AND c.invitation_id=inv.id AND c.delivery_status='received'
        AND (c.id=(p->>'primaryCorrespondenceId')::uuid OR c.supplement_to=(p->>'primaryCorrespondenceId')::uuid))
     OR (lower(doc.file_ext) IN ('doc','docx') AND (item->>'pages')::integer>0 AND NOT EXISTS(
        SELECT 1 FROM review_previews rp WHERE rp.document_id=doc.id AND rp.source_sha256=doc.content_sha256
        AND rp.page_count=(item->>'pages')::integer)) THEN
       RAISE EXCEPTION 'LOCK_CONFLICT: 原件、来件关联或分页副本与核对清单不一致';
   END IF;
 END LOOP;
 BEGIN
   result:=v2_cmd_publish_with_specs(p);
   IF coalesce((result->>'replayed')::boolean,false) THEN RETURN result; END IF;
   vid:=(result->>'versionId')::uuid;
   SELECT jsonb_object_agg(line_no::text,id) INTO mapped FROM quote_lines WHERE proposal_version_id=vid AND project_id=pid;
   INSERT INTO agreement_reviews(project_id,version_id,sheet)
   SELECT pid,vid,jsonb_build_object(
     'origins',(SELECT jsonb_object_agg(mapped->>(r->>'lineNo'),r-'lineNo') FROM jsonb_array_elements(pack->'origins') r),
     'fields',coalesce((SELECT jsonb_agg((f-'lineNo')||jsonb_build_object('lineId',coalesce(mapped->>(f->>'lineNo'),''))) FROM jsonb_array_elements(coalesce(pack->'fields','[]'::jsonb)) f),'[]'::jsonb),
     'suggestions',coalesce((SELECT jsonb_agg((s-'lineNo')||jsonb_build_object('lineId',mapped->>(s->>'lineNo'))) FROM jsonb_array_elements(coalesce(pack->'suggestions','[]'::jsonb)) s),'[]'::jsonb)
   );
   FOR item IN SELECT value FROM jsonb_array_elements(coalesce(pack->'issues','[]'::jsonb)) LOOP
     SELECT coalesce(jsonb_agg(mapped->n ORDER BY ord),'[]') INTO lines
       FROM jsonb_array_elements_text(item->'lineNos') WITH ORDINALITY x(n,ord);
     IF EXISTS(SELECT 1 FROM jsonb_array_elements(lines) x WHERE x='null'::jsonb)
       OR tasks ? (item->>'issueKey') THEN RAISE EXCEPTION 'LOCK_CONFLICT: 报价行或问题重复'; END IF;
     SELECT coalesce(jsonb_agg(pi.id ORDER BY pi.item_code),'[]'),coalesce(jsonb_agg(pi.item_code ORDER BY pi.item_code),'[]')
     INTO affected,codes
     FROM project_items pi JOIN scope_items si ON si.project_item_id=pi.id
     WHERE pi.project_id=pid AND si.correspondence_id=(p->>'basedOnScopeCorrespondenceId')::uuid
       AND item->'itemIds' ? pi.id::text;
     IF jsonb_array_length(affected)<>jsonb_array_length(item->'itemIds')
        THEN RAISE EXCEPTION 'LOCK_CONFLICT: 问题涉及非本轮发函设备'; END IF;
     resolved_scope_kind := coalesce(
       nullif(trim(item->>'scopeKind'),''),
       CASE WHEN item->>'kind'='internal' THEN 'internal_decision' ELSE 'supplier' END
     );
     IF resolved_scope_kind NOT IN ('supplier','design_institute','internal_decision') THEN
       RAISE EXCEPTION 'INVALID_ACTION: 问题责任方 scopeKind 无效';
     END IF;
     resolved_issue_type := CASE resolved_scope_kind
       WHEN 'design_institute' THEN 'design_verify'
       WHEN 'internal_decision' THEN 'owner_decision'
       ELSE 'technical'
     END;
     ctx:=(item-'lineNos'-'question')||jsonb_build_object('proposalId',sid,'versionId',vid,
       'itemCodes',codes,'lineIds',lines,'lineId',lines->0);
     SELECT * INTO old FROM clarifications WHERE project_id=pid AND invitation_id=inv.id
       AND review_context->>'proposalId'=sid::text AND review_context->>'issueKey'=item->>'issueKey'
       ORDER BY _created_at DESC LIMIT 1 FOR UPDATE;
     IF FOUND AND old.status NOT IN ('resolved','accepted_deviation') THEN
       IF old.scope_kind IS DISTINCT FROM resolved_scope_kind OR old.review_context->'itemCodes'<>codes THEN
         RAISE EXCEPTION 'LOCK_CONFLICT: 已跟进的问题不能静默改变责任方或设备'; END IF;
       qid:=old.id;
       UPDATE clarifications SET review_context=ctx||jsonb_build_object('history',
         coalesce(old.review_context->'history','[]')||jsonb_build_array((old.review_context-'history')||
           jsonb_build_object('question',old.question,'status',old.status))),
         question=CASE WHEN old.status='open' THEN item->>'question' ELSE old.question END,
         source_document_id=(item#>>'{pins,0,documentId}')::uuid,source_page_ref='P.'||(item#>>'{pins,0,page}'),
         lock_version=lock_version+1 WHERE id=qid;
     ELSE
       IF old.id IS NOT NULL THEN ctx:=ctx||jsonb_build_object('previousIssueId',old.id); END IF;
       INSERT INTO clarifications(project_id,invitation_id,scope_kind,issue_type,question,status,
         owner_user_id,owner_name,source_document_id,source_page_ref,review_context)
       VALUES(pid,inv.id,resolved_scope_kind,resolved_issue_type,
         item->>'question','open',p->>'actorId',p->>'actorName',
         (item#>>'{pins,0,documentId}')::uuid,'P.'||(item#>>'{pins,0,page}'),ctx) RETURNING id INTO qid;
       INSERT INTO clarification_refs(project_id,invitation_id,clarification_id,ref_role,project_item_id)
         SELECT pid,inv.id,qid,'target_item',x::uuid FROM jsonb_array_elements_text(affected) x;
     END IF;
     INSERT INTO clarification_refs(project_id,invitation_id,clarification_id,ref_role,proposal_version_id)
       VALUES(pid,inv.id,qid,'raised_on_version',vid);
     tasks:=tasks||jsonb_build_object(item->>'issueKey',qid);
   END LOOP;
   IF pack ? 'issues' THEN
     UPDATE agreement_reviews SET sheet=sheet||jsonb_build_object('issueTasks',tasks,'mode','performance')
       WHERE version_id=vid;
     UPDATE rfq_invitations SET lock_version=lock_version+1 WHERE id=inv.id;
     result:=result||jsonb_build_object('issueTasks',tasks);
   END IF;
   IF preview THEN RAISE SQLSTATE 'ZP001'; END IF;
 EXCEPTION WHEN SQLSTATE 'ZP001' THEN
   RETURN (result-'versionId')||jsonb_build_object('preview',true);
 END;
 RETURN result;
END $$;

-- 4) 升级 v2_cmd_agreement_review：手工新建待办自动补齐 proposalId 与 blocking 字段，与 AI 待办属性对齐
CREATE OR REPLACE FUNCTION v2_cmd_agreement_review(p jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER AS $$
DECLARE
 pid uuid:=(p->>'projectId')::uuid; iid uuid:=(p->>'invitationId')::uuid;
 vid uuid:=nullif(p->>'versionId','')::uuid; lid uuid:=nullif(p->>'lineId','')::uuid;
 idem text:=p->>'idempotencyKey'; op text:=p->>'action'; ctx jsonb:=p->'context';
 inv rfq_invitations%ROWTYPE; prev command_receipts%ROWTYPE;
 item jsonb:=p->'field'; pin jsonb; data jsonb; old_field jsonb; idx int; task uuid;
 result jsonb; suggestion text:=coalesce(p->>'suggestionId',ctx->>'suggestionId');
 scope_kind text:=coalesce(nullif(trim(p->>'scopeKind'),''),'supplier');
 issue_type text;
 target_lids uuid[]:='{}';
 elem text;
 resolved_item_ids jsonb;
 resolved_item_codes jsonb;
 resolved_proposal_id uuid;
 final_ctx jsonb;
BEGIN
 SELECT * INTO inv FROM rfq_invitations WHERE id=iid AND project_id=pid FOR UPDATE;
 IF NOT FOUND OR nullif(trim(idem),'') IS NULL THEN RAISE EXCEPTION 'NOT_FOUND: 找不到询价'; END IF;
 SELECT * INTO prev FROM command_receipts WHERE project_id=pid AND command_type='agreement_review' AND idempotency_key=idem;
 IF FOUND THEN
   IF prev.payload_hash IS DISTINCT FROM p->>'payloadHash' THEN RAISE EXCEPTION 'IDEMPOTENCY_CONFLICT'; END IF;
   RETURN prev.response_json;
 END IF;
 IF scope_kind NOT IN ('supplier','design_institute','internal_decision') THEN
   RAISE EXCEPTION 'INVALID_ACTION: 待办归属无效';
 END IF;
 IF op='task' THEN
   IF lid IS NOT NULL THEN target_lids:=array_append(target_lids,lid); END IF;
   IF ctx ? 'lineIds' AND jsonb_typeof(ctx->'lineIds')='array' THEN
     FOR elem IN SELECT DISTINCT value FROM jsonb_array_elements_text(ctx->'lineIds') WHERE nullif(trim(value),'') IS NOT NULL LOOP
       IF NOT (elem::uuid = ANY(target_lids)) THEN
         target_lids:=array_append(target_lids,elem::uuid);
       END IF;
     END LOOP;
   END IF;
   IF lid IS NULL AND cardinality(target_lids)>0 THEN lid:=target_lids[1]; END IF;
 END IF;
 IF v2_is_inquiry_locked(iid) OR inv.lock_version IS DISTINCT FROM (p->>'expectedLockVersion')::int
    OR EXISTS(SELECT 1 FROM rfq_invitations WHERE predecessor_invitation_id=iid
      AND current_scope_correspondence_id IS NOT NULL AND status NOT IN ('draft','declined'))
    OR (vid IS NULL AND (op<>'task' OR lid IS NOT NULL OR cardinality(target_lids)>0))
    OR (vid IS NOT NULL AND NOT EXISTS(SELECT 1 FROM supplier_proposals WHERE latest_version_id=vid AND invitation_id=iid AND status='active'))
    OR (lid IS NOT NULL AND NOT EXISTS(SELECT 1 FROM quote_lines WHERE id=lid AND proposal_version_id=vid))
    OR (cardinality(target_lids)>0 AND (
      SELECT count(*) FROM quote_lines WHERE proposal_version_id=vid AND id=ANY(target_lids)
    ) <> cardinality(target_lids))
 THEN RAISE EXCEPTION 'LOCK_CONFLICT: 请在当前轮最新报价操作，或刷新后再试'; END IF;
 FOR pin IN SELECT value FROM jsonb_array_elements(coalesce(ctx->'pins',item->'pins','[]')) LOOP
   IF NOT EXISTS(SELECT 1 FROM document_links dl LEFT JOIN correspondence c ON c.id=dl.correspondence_id
      LEFT JOIN review_previews rp ON rp.document_id=dl.document_id
      WHERE dl.document_id=(pin->>'documentId')::uuid AND dl.project_id=pid
      AND (dl.proposal_version_id=vid OR c.invitation_id=iid)
      AND (pin->>'page')::int BETWEEN 1 AND coalesce(rp.page_count,100000))
   THEN RAISE EXCEPTION 'INVALID_ATTACHMENT: 请核对原件和页码'; END IF;
 END LOOP;
 IF suggestion IS NOT NULL AND EXISTS(SELECT 1 FROM clarifications WHERE invitation_id=iid
    AND review_context->>'versionId'=vid::text AND review_context->>'lineId'=lid::text AND review_context->>'suggestionId'=suggestion)
 THEN RAISE EXCEPTION 'LOCK_CONFLICT: 这条建议已转为待办'; END IF;
 IF op='task' THEN
   IF nullif(trim(p->>'question'),'') IS NULL OR ctx->>'versionId' IS DISTINCT FROM coalesce(vid::text,'')
      OR (cardinality(target_lids)=0 AND nullif(ctx->>'lineId','') IS NOT NULL)
      OR (cardinality(target_lids)>0 AND nullif(ctx->>'lineId','') IS NOT NULL AND nullif(ctx->>'lineId','')::uuid<>lid) THEN
      RAISE EXCEPTION 'INVALID_QUESTION';
   END IF;
   issue_type:=CASE scope_kind WHEN 'design_institute' THEN 'design_verify' WHEN 'internal_decision' THEN 'owner_decision' ELSE 'technical' END;
   final_ctx:=ctx;
   IF vid IS NOT NULL THEN
     SELECT proposal_id INTO resolved_proposal_id FROM proposal_versions WHERE id=vid;
     IF resolved_proposal_id IS NOT NULL AND NOT (final_ctx ? 'proposalId') THEN
       final_ctx:=final_ctx || jsonb_build_object('proposalId', resolved_proposal_id::text);
     END IF;
   END IF;
   IF NOT (final_ctx ? 'blocking') THEN
     final_ctx:=final_ctx || jsonb_build_object('blocking', scope_kind = 'supplier');
   END IF;
   IF cardinality(target_lids)>0 THEN
     SELECT coalesce(jsonb_agg(DISTINCT qli.project_item_id), '[]'::jsonb),
            coalesce(jsonb_agg(DISTINCT pi.item_code) FILTER (WHERE pi.item_code IS NOT NULL), '[]'::jsonb)
     INTO resolved_item_ids, resolved_item_codes
     FROM quote_line_items qli
     LEFT JOIN project_items pi ON pi.id=qli.project_item_id AND pi.project_id=pid
     WHERE qli.quote_line_id=ANY(target_lids);
     final_ctx:=final_ctx || jsonb_build_object(
       'lineId', lid::text,
       'lineIds', to_jsonb(target_lids),
       'itemIds', resolved_item_ids,
       'itemCodes', resolved_item_codes
     );
   END IF;
   IF scope_kind<>'supplier' AND NOT (final_ctx ? 'kind') THEN
     final_ctx:=final_ctx || jsonb_build_object('kind','internal');
   END IF;
   INSERT INTO clarifications(project_id,invitation_id,scope_kind,issue_type,question,status,owner_user_id,owner_name,source_document_id,source_page_ref,review_context)
     VALUES(pid,iid,scope_kind,issue_type,p->>'question','open',p->>'actorId',p->>'actorName',
       (final_ctx#>>'{pins,0,documentId}')::uuid,
       CASE WHEN final_ctx#>>'{pins,0,page}' IS NOT NULL THEN 'P.'||(final_ctx#>>'{pins,0,page}') ELSE NULL END,
       final_ctx) RETURNING id INTO task;
   IF vid IS NOT NULL THEN
     INSERT INTO clarification_refs(project_id,invitation_id,clarification_id,ref_role,proposal_version_id)
       VALUES(pid,iid,task,'raised_on_version',vid);
     IF cardinality(target_lids)>0 THEN
       INSERT INTO clarification_refs(project_id,invitation_id,clarification_id,ref_role,project_item_id)
       SELECT DISTINCT pid,iid,task,'target_item',project_item_id FROM quote_line_items WHERE quote_line_id=ANY(target_lids);
     END IF;
   END IF;
 ELSIF op IN ('save','dismiss') THEN
   INSERT INTO agreement_reviews(project_id,version_id) VALUES(pid,vid) ON CONFLICT(version_id) DO NOTHING;
   SELECT sheet INTO data FROM agreement_reviews WHERE version_id=vid FOR UPDATE;
   IF op='save' THEN
     IF nullif(item->>'lineId','') IS DISTINCT FROM lid::text OR (lid IS NULL AND item->>'group' IS DISTINCT FROM 'line')
        OR (item ? 'quoteSection' AND (lid IS NOT NULL OR item->>'quoteSection' NOT IN ('commercial','technical')))
     THEN RAISE EXCEPTION 'INVALID_FIELD'; END IF;
     SELECT ord-1,value INTO idx,old_field FROM jsonb_array_elements(data->'fields') WITH ORDINALITY a(value,ord)
       WHERE value->>'id'=item->>'id' AND value->>'lineId'=item->>'lineId';
     IF NOT FOUND THEN
       IF item->>'id' IN ('legacy-tech','legacy-supply','legacy-model','legacy-parts') THEN
         SELECT item||jsonb_build_object('history',jsonb_build_array(jsonb_build_object(
           'value',coalesce(nullif(CASE item->>'id' WHEN 'legacy-tech' THEN l.tech_note
             WHEN 'legacy-supply' THEN l.condition_note WHEN 'legacy-model' THEN l.supplier_spec_text END,''),'未写明'),
           'pins','[]'::jsonb,'at',current_timestamp,'by',p->>'actorName'))) INTO item
         FROM quote_lines l WHERE l.id=lid AND l.proposal_version_id=vid;
         IF NOT FOUND THEN RAISE EXCEPTION 'INVALID_FIELD'; END IF;
       END IF;
       data:=jsonb_set(data,'{fields}',coalesce(data->'fields','[]'::jsonb)||item);
     ELSE
       item:=item||jsonb_build_object('history',coalesce(old_field->'history','[]')||jsonb_build_object(
         'value',old_field->>'value','pins',old_field->'pins','at',current_timestamp,'by',p->>'actorName'));
       data:=jsonb_set(data,ARRAY['fields',idx::text],item);
     END IF;
   ELSE
     IF coalesce(data->'dismissed','[]') ? (lid::text||':'||suggestion) THEN
       data:=jsonb_set(data,'{dismissed}',(data->'dismissed')-(lid::text||':'||suggestion));
     ELSE
       data:=jsonb_set(data,'{dismissed}',coalesce(data->'dismissed','[]')||jsonb_build_array(lid::text||':'||suggestion));
     END IF;
   END IF;
   UPDATE agreement_reviews SET sheet=data WHERE version_id=vid;
 ELSE RAISE EXCEPTION 'INVALID_ACTION'; END IF;
 UPDATE rfq_invitations SET lock_version=lock_version+1 WHERE id=iid;
 result:=jsonb_build_object('id',coalesce(task,vid));
 INSERT INTO command_receipts(project_id,command_type,idempotency_key,payload_hash,response_json)
 VALUES(pid,'agreement_review',idem,p->>'payloadHash',result);
 RETURN result;
END $$;
