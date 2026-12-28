CREATE OR REPLACE FUNCTION v2_qry_follow(uid text,pid uuid) RETURNS jsonb LANGUAGE sql STABLE SECURITY INVOKER AS $$
 SELECT coalesce(jsonb_agg(jsonb_build_object(
 'projectId',p.id,'project',p.name,'supplierId',i.supplier_id,'supplier',coalesce(nullif(s.short_name,''),s.name),
 'invitationId',i.id,'scopeId',i.current_scope_correspondence_id,'eventKey',r.event_key,'roundId',r.id,'round',r.round_no,
 'recent',(select jsonb_build_object('date',occurred_at,'text',summary) from correspondence c where c.invitation_id=i.id and delivery_status not in ('cancelled','pending_notify') order by occurred_at desc nulls last limit 1),
 'title',r.title,'status',i.status,'lockVersion',i.lock_version,'due',i.due_date,
 'locked',exists(select 1 from purchase_awards a where a.project_id=p.id and a.event_key=r.event_key and a.supplier_id=i.supplier_id and a.withdrawn_at is null),
 'newer',exists(select 1 from rfq_invitations n where n.predecessor_invitation_id=i.id and n.current_scope_correspondence_id is not null and n.status not in ('draft','declined')),
 'quantities',coalesce((select jsonb_object_agg(si.project_item_id::text,si.inquiry_quantity) from scope_items si where si.correspondence_id=i.current_scope_correspondence_id and si.inquiry_quantity is not null),'{}'),
 'quoteDraft',exists(select 1 from supplier_proposals sp where sp.invitation_id=i.id and sp.draft_payload_json->>'publishMode'='new_supplier_version'),
 'sent',coalesce((select jsonb_object_agg(si.project_item_id::text,si.item_requirement_revision_id) from scope_items si where si.correspondence_id=i.current_scope_correspondence_id),'{}'),
 'ever',coalesce((select jsonb_agg(distinct si.project_item_id) from scope_items si where si.invitation_id=i.id),'[]'),
 'drafts',coalesce((select jsonb_agg(jsonb_build_object('id',c.id,'note',c.detail_note,'label',c.summary,'payload',c.pending_scope_payload_json)) from correspondence c where c.invitation_id=i.id and c.delivery_status='pending_notify' and c.pending_scope_payload_json is not null),'[]'),
 'open',coalesce((select jsonb_agg(jsonb_build_object('id',cl.id,'scope',cl.scope_kind,'status',cl.status,'question',cl.question,'lock',cl.lock_version,'due',cl.due_date)) from clarifications cl where cl.invitation_id=i.id and cl.status not in ('resolved','accepted_deviation')),'[]'),
 'versions',coalesce((select jsonb_agg(jsonb_build_object('id',v.id,'version',v.supplier_version_no,'scopeId',v.based_on_scope_correspondence_id,
    'files',exists(select 1 from document_links dl where dl.proposal_version_id=v.id and dl.link_purposes_json ? 'quote') and exists(select 1 from document_links dl where dl.proposal_version_id=v.id and dl.link_purposes_json ? 'tech_agreement'),
    'items',coalesce((select jsonb_agg(distinct li.project_item_id) from quote_lines l join quote_line_items li on li.quote_line_id=l.id
      where l.proposal_version_id=v.id and l.response_type='offered' and li.coverage_role in ('supply_primary','supply_included')
      and (l.pricing_role in ('free_of_charge','included_in_line') or (l.pricing_role in ('single_item','bundle_total')
        and (l.unit_price_decimal is not null or l.supplier_line_total_minor is not null)))),'[]')))
   from supplier_proposals sp join proposal_versions v on v.id=sp.latest_version_id where sp.invitation_id=i.id and sp.status='active'),'[]')
 ) order by p.name,s.name,r.round_no desc),'[]')
 from projects p join project_members m on m.project_id=p.id and m.user_id=uid and m.can_view_price
 join rfq_invitations i on i.project_id=p.id join suppliers s on s.id=i.supplier_id join rfq_rounds r on r.id=i.round_id
 where (p.id=pid or (pid is null and p.status='active'));
$$;
