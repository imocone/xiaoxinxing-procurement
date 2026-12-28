import { sql } from 'drizzle-orm';

// Project-scoped facts only. Never load amounts, files or quote snapshots into the equipment list.
export function itemProgressSql(projectId: string) {
  return sql`
    WITH invitations AS (
      SELECT i.*, (i.status IN ('responded','clarifying','sent_waiting') AND r.status='active'
        AND ps.participation_status='active' AND es.stage IN ('active','shortlisted')
        AND NOT EXISTS (SELECT FROM rfq_invitations newer WHERE newer.predecessor_invitation_id=i.id
          AND newer.current_scope_correspondence_id IS NOT NULL AND newer.status NOT IN ('draft','declined'))) AS eligible
      FROM rfq_invitations i JOIN rfq_rounds r ON r.id=i.round_id
      LEFT JOIN project_suppliers ps ON ps.project_id=i.project_id AND ps.supplier_id=i.supplier_id
      LEFT JOIN rfq_event_suppliers es ON es.project_id=i.project_id AND es.supplier_id=i.supplier_id AND es.event_key=r.event_key
      WHERE i.project_id=${projectId}::uuid
    ), facts AS (
      SELECT si.project_item_id::text AS item, i.supplier_id,
        CASE WHEN i.eligible AND si.correspondence_id=i.current_scope_correspondence_id
          THEN 'sent' ELSE 'history' END AS kind
      FROM invitations i JOIN scope_items si ON si.invitation_id=i.id
      UNION ALL
      SELECT e->>'projectItemId',i.supplier_id,'pending' FROM invitations i
        JOIN correspondence c ON c.invitation_id=i.id AND c.delivery_status='pending_notify'
        CROSS JOIN LATERAL jsonb_array_elements(c.pending_scope_payload_json->'upsertItems') e
      UNION ALL
      SELECT pi.id::text,i.supplier_id,'quoted'
      FROM invitations i JOIN supplier_proposals sp ON sp.invitation_id=i.id AND sp.status='active'
      JOIN proposal_versions v ON v.id=sp.latest_version_id AND v.based_on_scope_correspondence_id=i.current_scope_correspondence_id
      JOIN quote_lines l ON l.proposal_version_id=v.id AND l.project_id=i.project_id
      JOIN quote_line_items li ON li.quote_line_id=l.id AND li.project_id=i.project_id AND li.proposal_version_id=v.id
      JOIN project_items pi ON pi.id=li.project_item_id AND pi.project_id=i.project_id
      JOIN scope_items si ON si.project_item_id=pi.id AND si.correspondence_id=v.based_on_scope_correspondence_id
        AND si.item_requirement_revision_id=pi.current_revision_id
      WHERE i.eligible
        AND NOT EXISTS (SELECT FROM agreement_reviews a WHERE a.version_id=v.id AND a.sheet ? 'origins'
          AND NOT EXISTS (SELECT FROM command_receipts r WHERE r.project_id=v.project_id AND r.command_type='quote_verified'
            AND r.idempotency_key=v.id::text))
        AND NOT (coalesce(trim(v.valid_until),'') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}'
          AND left(trim(v.valid_until),10)<to_char(now() AT TIME ZONE 'Asia/Shanghai','YYYY-MM-DD'))
        AND l.response_type='offered' AND li.coverage_role IN ('supply_primary','supply_included')
        AND (l.pricing_role IN ('included_in_line','free_of_charge') OR
          (l.pricing_role IN ('single_item','bundle_total') AND (l.unit_price_decimal IS NOT NULL OR l.supplier_line_total_minor IS NOT NULL)))
      UNION ALL
      SELECT e->>'itemId',a.supplier_id,'locked' FROM purchase_awards a
        CROSS JOIN LATERAL jsonb_array_elements(a.entries) e
        WHERE a.project_id=${projectId}::uuid AND a.withdrawn_at IS NULL
    )
    SELECT jsonb_object_agg(item,summary) FROM (
      SELECT item,jsonb_build_object(
        'sent',count(DISTINCT supplier_id) FILTER (WHERE kind='sent'),
        'quoted',count(DISTINCT supplier_id) FILTER (WHERE kind='quoted'),
        'pending',bool_or(kind='pending'),'locked',bool_or(kind='locked'),'history',bool_or(kind='history')
      ) AS summary FROM facts WHERE item IS NOT NULL GROUP BY item
    ) totals`;
}
