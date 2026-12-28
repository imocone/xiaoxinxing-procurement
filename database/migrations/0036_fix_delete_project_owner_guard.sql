-- Forward fix for 0035: v2_cmd_delete_project deletes projects first so ON DELETE CASCADE
-- removes project_members after the parent project row is gone (preserving trg_guard_last_project_owner
-- for all direct member deletes/demotions without any spoofable GUC).
-- Also cleans purchase_awards / letter_templates / agreement_reviews / review_previews explicitly.
CREATE OR REPLACE FUNCTION v2_cmd_delete_project(p_project_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
AS $$
BEGIN
  UPDATE rfq_invitations
  SET current_scope_correspondence_id = NULL,
      predecessor_invitation_id = NULL,
      copied_from_scope_id = NULL
  WHERE project_id = p_project_id;

  UPDATE supplier_proposals
  SET latest_version_id = NULL, supersedes_proposal_id = NULL
  WHERE project_id = p_project_id;

  UPDATE project_items
  SET current_revision_id = NULL, parent_id = NULL
  WHERE project_id = p_project_id;

  UPDATE quote_lines
  SET required_with_quote_line_id = NULL
  WHERE project_id = p_project_id;

  DELETE FROM review_previews WHERE project_id = p_project_id;
  DELETE FROM agreement_reviews WHERE project_id = p_project_id;
  DELETE FROM letter_templates WHERE project_id = p_project_id;
  DELETE FROM purchase_awards WHERE project_id = p_project_id;
  DELETE FROM command_receipts WHERE project_id = p_project_id;
  DELETE FROM comparison_scenarios WHERE project_id = p_project_id;
  DELETE FROM review_records WHERE project_id = p_project_id;
  DELETE FROM clarification_refs WHERE project_id = p_project_id;
  DELETE FROM clarifications WHERE project_id = p_project_id;
  DELETE FROM document_links WHERE project_id = p_project_id;
  DELETE FROM quote_line_items WHERE project_id = p_project_id;
  DELETE FROM quote_lines WHERE project_id = p_project_id AND pricing_role = 'included_in_line';
  DELETE FROM quote_lines WHERE project_id = p_project_id;
  DELETE FROM proposal_versions WHERE project_id = p_project_id;
  DELETE FROM supplier_proposals WHERE project_id = p_project_id;
  DELETE FROM scope_items WHERE project_id = p_project_id;
  DELETE FROM correspondence WHERE project_id = p_project_id;
  DELETE FROM rfq_invitations WHERE project_id = p_project_id;
  DELETE FROM rfq_rounds WHERE project_id = p_project_id;
  DELETE FROM rfq_event_suppliers WHERE project_id = p_project_id;
  DELETE FROM project_suppliers WHERE project_id = p_project_id;
  DELETE FROM package_items WHERE project_id = p_project_id;
  DELETE FROM packages WHERE project_id = p_project_id;
  DELETE FROM package_plans WHERE project_id = p_project_id;
  DELETE FROM documents WHERE project_id = p_project_id;
  DELETE FROM item_requirement_revisions WHERE project_id = p_project_id;
  DELETE FROM project_items WHERE project_id = p_project_id;
  -- Delete parent project so ON DELETE CASCADE cleans project_members after parent row disappears
  DELETE FROM projects WHERE id = p_project_id;

  RETURN jsonb_build_object('ok', true, 'deletedProjectId', p_project_id);
END;
$$;
