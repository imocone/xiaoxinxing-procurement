-- Same guards as before. Miaoda requires a top-level command call, not WITH.
CREATE OR REPLACE FUNCTION v2_cmd_verified_awards(command jsonb)
RETURNS jsonb LANGUAGE sql VOLATILE SECURITY INVOKER AS $$
        WITH RECURSIVE changes AS (SELECT value AS op FROM jsonb_array_elements((command->'changes'))),
        pending AS (SELECT (op->>'versionId')::uuid AS vid, e FROM changes
          CROSS JOIN LATERAL jsonb_array_elements(op->'entries') e WHERE op->>'action' IN ('lock','replace')),
        selected AS (
          SELECT vid,e FROM pending UNION ALL
          SELECT a.version_id,e FROM purchase_awards a CROSS JOIN LATERAL jsonb_array_elements(a.entries) e
          WHERE a.project_id=(command->>'projectId')::uuid AND a.withdrawn_at IS NULL AND NOT EXISTS(
            SELECT 1 FROM changes WHERE op->>'previousId'=a.id::text AND op->>'action' IN ('replace','release'))),
        parents AS (SELECT id AS child,parent_id AS parent FROM project_items WHERE project_id=(command->>'projectId')::uuid AND parent_id IS NOT NULL
          UNION SELECT p.child,i.parent_id FROM parents p JOIN project_items i ON i.id=p.parent WHERE i.parent_id IS NOT NULL)
        SELECT CASE
          WHEN EXISTS (SELECT 1 FROM command_receipts WHERE project_id=(command->>'projectId')::uuid AND command_type='award'
            AND idempotency_key=(command->>'idempotencyKey')) THEN v2_cmd_awards(command)
          WHEN EXISTS (SELECT 1 FROM pending p JOIN agreement_reviews a ON a.version_id=p.vid
            WHERE a.project_id=(command->>'projectId')::uuid AND a.sheet ? 'origins' AND NOT EXISTS (
              SELECT 1 FROM command_receipts r WHERE r.project_id=a.project_id AND r.command_type='quote_verified' AND r.idempotency_key=p.vid::text))
          THEN '{"hold":"原表未核完整，禁止锁定"}'::jsonb
          WHEN EXISTS (SELECT 1 FROM selected a JOIN selected b ON a.vid<>b.vid
            JOIN parents p ON p.parent::text=a.e->>'itemId' AND p.child::text=b.e->>'itemId'
            JOIN quote_lines l ON l.id::text=a.e->>'lineId'
            WHERE l.pricing_role='bundle_total' AND EXISTS(SELECT 1 FROM pending c WHERE c.vid IN(a.vid,b.vid)))
          THEN '{"hold":"整包与下属设备跨报价重复，请先确认供货范围"}'::jsonb
          ELSE v2_cmd_awards(command) END;
$$;
