-- Decisions retain their exact source and superseded quantity. No manual balance column.
CREATE TABLE IF NOT EXISTS purchase_awards (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
 supplier_id uuid NOT NULL, event_key text NOT NULL, invitation_id uuid NOT NULL,
 version_id uuid NOT NULL, entries jsonb NOT NULL,
 actor_id text NOT NULL, decided_at timestamptz NOT NULL DEFAULT current_timestamp,
 withdrawn_at timestamptz, withdrawn_by text, reason text, commitment text, released text,
 lock_version int NOT NULL DEFAULT 1
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_current_award ON purchase_awards(project_id,supplier_id,event_key) WHERE withdrawn_at IS NULL;
ALTER TABLE purchase_awards ENABLE ROW LEVEL SECURITY;
CREATE POLICY awards_service ON purchase_awards FOR ALL TO service_role_workspace_your_app_schema USING (true);
CREATE POLICY awards_members ON purchase_awards FOR ALL TO authenticated_workspace_your_app_schema
 USING (EXISTS (SELECT 1 FROM project_members m WHERE m.project_id=purchase_awards.project_id
 AND m.user_id=current_setting('app.user_id',true) AND m.can_view_price))
 WITH CHECK (EXISTS (SELECT 1 FROM project_members m WHERE m.project_id=purchase_awards.project_id
 AND m.user_id=current_setting('app.user_id',true) AND m.can_view_price AND m.role IN ('owner','editor')));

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
     SELECT l.*,li.offered_qty_num,li.offered_unit INTO line FROM quote_lines l JOIN quote_line_items li ON li.quote_line_id=l.id
      WHERE l.id=(entry->>'lineId')::uuid AND l.proposal_version_id=v.id AND li.project_item_id=req.id AND li.coverage_role IN ('supply_primary','supply_included')
      AND l.response_type='offered' AND l.pricing_role IN ('single_item','free_of_charge','bundle_total','included_in_line')
      AND l.deviation_level IS DISTINCT FROM 'major_deviation';
     IF NOT FOUND THEN RAISE EXCEPTION 'LOCK_CONFLICT: % 未找到对应有效报价行',req.item_code; END IF;
     qty:=(entry->>'qty')::numeric;
     offered:=coalesce(line.offered_qty_num,line.quantity_num);
     IF qty IS NULL OR qty<=0 OR qty::text IN ('NaN','Infinity') OR offered IS NULL OR qty>offered OR coalesce(nullif(line.offered_unit,''),line.unit) IS DISTINCT FROM req.unit THEN
       RAISE EXCEPTION 'LOCK_CONFLICT: % 数量超出实报或单位不匹配',req.item_code;
     END IF;
     IF qty<>offered AND (line.unit_price_decimal IS NULL OR line.pricing_role<>'single_item' OR nullif(line.condition_note,'') IS NOT NULL
       OR jsonb_array_length(coalesce(v.commercial_conditions_json,'[]'))>0 OR EXISTS(SELECT 1 FROM quote_lines WHERE proposal_version_id=v.id AND pricing_role='discount')) THEN
       RAISE EXCEPTION 'LOCK_CONFLICT: % 无法直接拆量，请先让厂家重报',req.item_code; END IF;
     IF line.pricing_role IN ('free_of_charge','included_in_line') THEN amount:=0;
     ELSIF line.pricing_role='bundle_total' THEN
       amount:=CASE WHEN EXISTS(SELECT 1 FROM jsonb_array_elements(resolved) e WHERE e->>'lineId'=line.id::text) THEN 0 ELSE line.supplier_line_total_minor END;
     ELSIF qty=offered AND line.supplier_line_total_minor IS NOT NULL THEN amount:=line.supplier_line_total_minor;
     ELSE amount:=round(line.unit_price_decimal*qty*power(10::numeric,v.minor_unit)); END IF;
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

CREATE OR REPLACE FUNCTION v2_guard_award_quantity() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE used numeric; demand record;
BEGIN
 SELECT sum((e->>'qty')::numeric) INTO used FROM purchase_awards aw CROSS JOIN LATERAL jsonb_array_elements(aw.entries) e
 WHERE aw.project_id=OLD.project_id AND aw.withdrawn_at IS NULL AND e->>'itemId'=OLD.id::text;
 IF used IS NOT NULL THEN
   SELECT quantity_num,unit INTO demand FROM item_requirement_revisions WHERE id=NEW.current_revision_id;
   IF NEW.item_code<>OLD.item_code OR NEW.status<>'active' OR NEW.item_kind<>'demand' OR demand.quantity_num IS NULL
      OR demand.quantity_num<used OR demand.unit IS DISTINCT FROM (SELECT unit FROM item_requirement_revisions WHERE id=OLD.current_revision_id) THEN
     RAISE EXCEPTION 'LOCK_CONFLICT: % 已锁 %，请先核对锁定结果再修改',OLD.item_code,used;
   END IF;
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER guard_award_quantity BEFORE UPDATE ON project_items FOR EACH ROW EXECUTE FUNCTION v2_guard_award_quantity();
