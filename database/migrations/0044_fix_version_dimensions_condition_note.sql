-- 0044: Move quote_lines.condition_note from price dimension to tech dimension in v2_version_dimensions.
-- In Miaoda V2 (shared/supplier-requirements.ts), quote_lines.condition_note stores the technical supply scope
-- projection ("供货") derived from technical agreements, whereas commercial conditions live in
-- proposal_versions.commercial_conditions_json / commercial_terms_json.
-- Keeping condition_note in the price dimension falsely blocked technical-only supplier_update revisions
-- (like supplementing missing technical parameter & supply-scope documents) when the quote PDF was carried unchanged.

CREATE OR REPLACE FUNCTION v2_version_dimensions(vid uuid)
RETURNS jsonb LANGUAGE sql STABLE SECURITY INVOKER AS $$
 WITH lines AS (
   SELECT l.*,jsonb_build_array(l.supplier_item_name,l.pricing_role,l.response_type,
     (SELECT jsonb_agg(jsonb_build_array(q.project_item_id,q.coverage_role,q.offered_qty_num,q.offered_unit)
       ORDER BY q.project_item_id,q.coverage_role) FROM quote_line_items q WHERE q.quote_line_id=l.id)) AS identity_key
   FROM quote_lines l WHERE l.proposal_version_id=vid
 ), parts AS (
   SELECT l.id,jsonb_build_array(l.identity_key,l.quantity_num,l.unit,l.unit_price_decimal,l.supplier_line_total_minor,
     l.bundle_breakable,l.fee_binding_mode,inc.identity_key,req.identity_key) AS price,
     jsonb_build_array(l.identity_key,l.supplier_spec_text,l.tech_note,l.condition_note,l.supplier_requirements) AS tech
   FROM lines l LEFT JOIN lines inc ON inc.id=l.included_in_quote_line_id LEFT JOIN lines req ON req.id=l.required_with_quote_line_id
 ), conditions AS (
   SELECT jsonb_build_array(c-'targetLineId'-'requiredLineIds',
     (SELECT price FROM parts WHERE id=(c->>'targetLineId')::uuid),
     (SELECT jsonb_agg(price ORDER BY price) FROM parts WHERE c->'requiredLineIds' ? id::text)) AS term
   FROM proposal_versions v CROSS JOIN LATERAL jsonb_array_elements(v.commercial_conditions_json) c WHERE v.id=vid
 )
 SELECT jsonb_build_object('price',jsonb_build_array(v.currency,v.minor_unit,v.cover_total_minor,v.tax_mode,v.tax_rate,
   v.delivery_terms,v.valid_until,v.commercial_terms_json,(SELECT jsonb_agg(term ORDER BY term) FROM conditions),
   (SELECT jsonb_agg(price ORDER BY price) FROM parts)),
   'tech',(SELECT jsonb_agg(tech ORDER BY tech) FROM parts WHERE tech->1<>'null' OR tech->2<>'null' OR tech->3<>'null' OR tech->4<>'null'))
 FROM proposal_versions v WHERE v.id=vid
$$;
