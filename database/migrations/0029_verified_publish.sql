-- Use a single command for Miaoda. Preview exercises even the proof insert, then rolls back.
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
