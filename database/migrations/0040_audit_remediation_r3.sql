-- Audit Remediation Round 3 (0040):
-- Closes remaining Astra R2 findings:
--   P1-D  (complete search_path = workspace_your_app_schema, pg_catalog, pg_temp across all 21/21 SECURITY DEFINER functions)
--   P0-C  (v2_cmd_requirement_sheet omits documentLinks on existing-item updates so web batch edits inherit priced attachments cleanly;
--          v2_internal_copy_item_revision_doc_links restricts copy strictly to adjacent revision_no + 1 targeting current_revision_id with 0 existing links)
--   P0-A  (v2_cmd_commit_quote_with_preview & v2_cmd_commit_award_with_preview enforce ROW_COUNT = 1 on final preview consumption UPDATE)
-- Compliant with Miaoda rules: forward-only migration, zero DO $$ blocks, zero GRANT/REVOKE statements.

-- ============================================================
-- 1. P1-D: 补齐遗漏的 3 个 SECURITY DEFINER 函数 pg_temp 置尾 search_path（全 schema 21/21 清零）
-- ============================================================
ALTER FUNCTION v2_rls_is_authenticated_caller() SET search_path = workspace_your_app_schema, pg_catalog, pg_temp;
ALTER FUNCTION v2_is_inquiry_locked(uuid) SET search_path = workspace_your_app_schema, pg_catalog, pg_temp;
ALTER FUNCTION v2_guard_last_project_owner() SET search_path = workspace_your_app_schema, pg_catalog, pg_temp;

-- ============================================================
-- 2. P0-C: 收紧附件继承复制函数（仅允许相邻 revision_no -> revision_no+1 且目标为当前新修订且尚无附件）
--         并升级网页批量保存 v2_cmd_requirement_sheet 与单条修订共用受控继承分支
-- ============================================================
CREATE OR REPLACE FUNCTION v2_internal_copy_item_revision_doc_links(
  p_project_id uuid,
  p_from_revision_id uuid,
  p_to_revision_id uuid
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = workspace_your_app_schema, pg_catalog, pg_temp
AS $$
DECLARE
  v_from_rev item_requirement_revisions%ROWTYPE;
  v_to_rev item_requirement_revisions%ROWTYPE;
  v_cur_rev_id uuid;
  v_copied integer := 0;
BEGIN
  IF NOT (v2_rls_is_trusted_service_caller() OR v2_rls_is_writer(p_project_id)) THEN
    RAISE EXCEPTION 'FORBIDDEN: 仅项目编辑或负责人可继承设备修订附件';
  END IF;
  IF p_from_revision_id IS NULL OR p_to_revision_id IS NULL OR p_from_revision_id = p_to_revision_id THEN
    RETURN 0;
  END IF;

  SELECT * INTO v_from_rev
  FROM item_requirement_revisions
  WHERE id = p_from_revision_id AND project_id = p_project_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'INVALID_ITEM: 找不到附件继承源修订';
  END IF;

  SELECT * INTO v_to_rev
  FROM item_requirement_revisions
  WHERE id = p_to_revision_id AND project_id = p_project_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'INVALID_ITEM: 找不到附件继承目标修订';
  END IF;

  IF v_from_rev.project_item_id <> v_to_rev.project_item_id
     OR v_to_rev.revision_no <> v_from_rev.revision_no + 1 THEN
    RAISE EXCEPTION 'INVALID_ITEM: 仅允许从同一设备的紧邻上一修订继承附件';
  END IF;

  SELECT current_revision_id INTO v_cur_rev_id
  FROM project_items
  WHERE id = v_to_rev.project_item_id AND project_id = p_project_id;
  IF v_cur_rev_id IS DISTINCT FROM p_to_revision_id THEN
    RAISE EXCEPTION 'INVALID_ITEM: 附件继承目标必须为设备当前最新修订';
  END IF;

  IF EXISTS (
    SELECT 1 FROM document_links
    WHERE project_id = p_project_id AND item_requirement_revision_id = p_to_revision_id
  ) THEN
    RAISE EXCEPTION 'LOCK_CONFLICT: 目标修订已有附件关联，禁止重复继承';
  END IF;

  INSERT INTO document_links (
    project_id,
    document_id,
    link_purposes_json,
    item_requirement_revision_id
  )
  SELECT
    dl.project_id,
    dl.document_id,
    dl.link_purposes_json,
    p_to_revision_id
  FROM document_links dl
  WHERE dl.project_id = p_project_id
    AND dl.item_requirement_revision_id = p_from_revision_id;

  GET DIAGNOSTICS v_copied = ROW_COUNT;
  RETURN v_copied;
END;
$$;

CREATE OR REPLACE FUNCTION v2_cmd_requirement_sheet(p jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER AS $$
DECLARE
  pid uuid := (p->>'projectId')::uuid;
  idem text := nullif(p->>'idempotencyKey','');
  receipt record;
  ch jsonb;
  existing project_items%ROWTYPE;
  parent uuid;
  row_payload jsonb;
  result jsonb;
  saved jsonb := '[]';
  changed uuid[] := '{}';
  affected jsonb;
BEGIN
  IF idem IS NULL OR jsonb_array_length(p->'rows') < 1 THEN
    RAISE EXCEPTION 'LOCK_CONFLICT: 缺少本次保存标识或设备';
  END IF;
  PERFORM 1 FROM projects WHERE id=pid AND status='active' FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'LOCK_CONFLICT: 项目不可编辑'; END IF;
  SELECT * INTO receipt FROM command_receipts WHERE project_id=pid AND command_type='requirement_sheet' AND idempotency_key=idem;
  IF FOUND THEN
    IF receipt.payload_hash <> p->>'payloadHash' THEN RAISE EXCEPTION 'IDEMPOTENCY_CONFLICT'; END IF;
    RETURN receipt.response_json;
  END IF;
  PERFORM 1 FROM project_items WHERE project_id=pid ORDER BY id FOR UPDATE;
  FOR ch IN SELECT value FROM jsonb_array_elements(p->'rows') ORDER BY nullif(value->>'parentCode','') IS NOT NULL LOOP
    parent := null;
    IF nullif(ch->>'parentCode','') IS NOT NULL THEN
      SELECT id INTO parent FROM project_items WHERE project_id=pid AND item_code=ch->>'parentCode' AND parent_id IS NULL;
      IF parent IS NULL THEN RAISE EXCEPTION 'LOCK_CONFLICT: 找不到所属主项 %',ch->>'parentCode'; END IF;
    END IF;
    IF nullif(ch->>'itemId','') IS NOT NULL THEN
      SELECT * INTO existing FROM project_items WHERE id=(ch->>'itemId')::uuid AND project_id=pid
        AND lock_version=(ch->>'expectedLockVersion')::int;
      IF NOT FOUND THEN RAISE EXCEPTION 'LOCK_CONFLICT: % 已被修改，请重新核对',ch->>'itemCode'; END IF;
      IF parent=existing.id OR (parent IS NOT NULL AND EXISTS(SELECT 1 FROM project_items WHERE parent_id=existing.id)) THEN
        RAISE EXCEPTION 'LOCK_CONFLICT: 请先调整主项配套关系';
      END IF;
      IF (ch->>'metadataOnly')::boolean THEN
        UPDATE project_items SET tags_json=ch->'tags',category_path=nullif(ch->>'categoryPath',''),item_code=ch->>'itemCode',
          parent_id=parent,item_kind=ch->>'itemKind',lock_version=lock_version+1 WHERE id=existing.id;
        saved:=saved||jsonb_build_array(existing.id);
        CONTINUE;
      END IF;
      -- P0-C: 网页批量编辑已有设备时显式移除 documentLinks，统一由 v2_cmd_save_item_revision 在锁内走受控附件继承，
      -- 避免无看价 editor 触碰含价附件 INSERT RLS 导致整批保存失败。
      row_payload := (ch - 'idempotencyKey' - 'documentLinks') || jsonb_build_object('projectId', pid, 'parentId', parent);
    ELSE
      row_payload := (ch - 'idempotencyKey') || jsonb_build_object('projectId', pid, 'parentId', parent, 'documentLinks', '[]'::jsonb);
    END IF;
    result := v2_cmd_save_item_revision(row_payload);
    saved:=saved||jsonb_build_array(result->>'itemId');
    changed:=array_append(changed,(result->>'itemId')::uuid);
  END LOOP;
  SELECT coalesce(jsonb_agg(DISTINCT i.id),'[]') INTO affected FROM rfq_invitations i
    JOIN scope_items s ON s.correspondence_id=i.current_scope_correspondence_id
    WHERE i.project_id=pid AND s.project_item_id=ANY(changed) AND i.status NOT IN ('closed','declined');
  result:=jsonb_build_object('saved',saved,'affected',affected);
  INSERT INTO command_receipts(project_id,command_type,idempotency_key,payload_hash,response_json)
    VALUES(pid,'requirement_sheet',idem,p->>'payloadHash',result);
  RETURN result;
END $$;

-- ============================================================
-- 3. P0-A: 预演消费最终 UPDATE 强制校验 ROW_COUNT = 1
-- ============================================================
CREATE OR REPLACE FUNCTION v2_cmd_commit_quote_with_preview(
  p_preview jsonb,
  p_publish jsonb,
  p_proof jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
AS $$
DECLARE
  v_pid uuid := (p_preview->>'projectId')::uuid;
  v_token text := NULLIF(TRIM(COALESCE(p_preview->>'previewToken', '')), '');
  v_op text := NULLIF(TRIM(COALESCE(p_preview->>'operationType', '')), '');
  v_actor text := NULLIF(TRIM(COALESCE(p_preview->>'actorId', '')), '');
  v_hash text := LOWER(NULLIF(TRIM(COALESCE(p_preview->>'payloadHash', '')), ''));
  v_commit_key text := NULLIF(TRIM(COALESCE(p_preview->>'commitIdempotencyKey', '')), '');
  v_rec command_receipts%ROWTYPE;
  v_rec_id uuid;
  v_exp timestamptz;
  v_pub jsonb;
  v_updated_rows integer := 0;
BEGIN
  IF v_pid IS NULL OR v_token IS NULL OR v_op IS NULL OR v_actor IS NULL OR v_hash IS NULL OR v_commit_key IS NULL THEN
    RAISE EXCEPTION 'INVALID_PREVIEW: 缺少预演确认凭证、操作类型或本次提交幂等键';
  END IF;
  IF (p_publish->>'projectId')::uuid IS DISTINCT FROM v_pid OR COALESCE(p_publish->>'actorId', '') <> v_actor THEN
    RAISE EXCEPTION 'FORBIDDEN: 预演凭证与正式发布项目或操作人不一致';
  END IF;

  SELECT * INTO v_rec
  FROM command_receipts
  WHERE project_id = v_pid
    AND command_type = 'operation_preview'
    AND idempotency_key = v_token;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_FOUND: 找不到对应预演确认凭证，请重新执行预演';
  END IF;
  IF COALESCE(v_rec.response_json->>'actorId', '') <> v_actor THEN
    RAISE EXCEPTION 'FORBIDDEN: 预演确认凭证仅限原预演操作人本人提交';
  END IF;
  IF COALESCE(v_rec.response_json->>'operationType', '') <> v_op THEN
    RAISE EXCEPTION 'LOCK_CONFLICT: 预演确认凭证与当前提交操作类型不匹配';
  END IF;
  IF lower(v_rec.payload_hash) <> v_hash THEN
    RAISE EXCEPTION 'LOCK_CONFLICT: 正式提交内容与预演内容不一致，请重新预演后再确认';
  END IF;

  IF NULLIF(COALESCE(v_rec.response_json->>'committedAt', ''), '') IS NOT NULL THEN
    IF COALESCE(v_rec.response_json->>'committedIdempotencyKey', '') = v_commit_key THEN
      RETURN jsonb_build_object(
        'replayed', true,
        'alreadyCommitted', true,
        'previewToken', v_token,
        'committedAt', v_rec.response_json->'committedAt',
        'committedIdempotencyKey', v_commit_key,
        'result', COALESCE(v_rec.response_json->'committedResult', '{}'::jsonb)
      );
    END IF;
    RAISE EXCEPTION 'LOCK_CONFLICT: 该预演确认凭证已被其他提交使用，请重新预演';
  END IF;

  v_rec_id := v_rec.id;
  SELECT * INTO v_rec
  FROM command_receipts
  WHERE id = v_rec_id
  FOR UPDATE;

  IF NOT FOUND THEN
    SELECT * INTO v_rec
    FROM command_receipts
    WHERE project_id = v_pid
      AND command_type = 'operation_preview'
      AND idempotency_key = v_token;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'NOT_FOUND: 找不到对应预演确认凭证，请重新执行预演';
    END IF;
    IF NULLIF(COALESCE(v_rec.response_json->>'committedAt', ''), '') IS NOT NULL THEN
      IF COALESCE(v_rec.response_json->>'committedIdempotencyKey', '') = v_commit_key THEN
        RETURN jsonb_build_object(
          'replayed', true,
          'alreadyCommitted', true,
          'previewToken', v_token,
          'committedAt', v_rec.response_json->'committedAt',
          'committedIdempotencyKey', v_commit_key,
          'result', COALESCE(v_rec.response_json->'committedResult', '{}'::jsonb)
        );
      END IF;
      RAISE EXCEPTION 'LOCK_CONFLICT: 该预演确认凭证已被其他提交使用，请重新预演';
    END IF;
    RAISE EXCEPTION 'FORBIDDEN: 当前身份无权消费该预演确认凭证';
  END IF;

  IF NULLIF(COALESCE(v_rec.response_json->>'committedAt', ''), '') IS NOT NULL THEN
    IF COALESCE(v_rec.response_json->>'committedIdempotencyKey', '') = v_commit_key THEN
      RETURN jsonb_build_object(
        'replayed', true,
        'alreadyCommitted', true,
        'previewToken', v_token,
        'committedAt', v_rec.response_json->'committedAt',
        'committedIdempotencyKey', v_commit_key,
        'result', COALESCE(v_rec.response_json->'committedResult', '{}'::jsonb)
      );
    END IF;
    RAISE EXCEPTION 'LOCK_CONFLICT: 该预演确认凭证已被其他提交使用，请重新预演';
  END IF;

  v_exp := (v_rec.response_json->>'expiresAt')::timestamptz;
  IF v_exp IS NOT NULL AND v_exp < current_timestamp THEN
    RAISE EXCEPTION 'LOCK_CONFLICT: 预演确认凭证已过期，请重新预演';
  END IF;

  v_pub := v2_cmd_verified_publish(p_publish, p_proof, false);
  IF v_pub ? 'unregistered' THEN
    RAISE EXCEPTION 'LOCK_CONFLICT: 报价原表未登记，无法完成正式发布';
  END IF;

  UPDATE command_receipts
  SET response_json = response_json || jsonb_build_object(
    'committedAt', current_timestamp,
    'committedIdempotencyKey', v_commit_key,
    'committedResult', v_pub
  )
  WHERE id = v_rec.id
    AND NULLIF(COALESCE(response_json->>'committedAt', ''), '') IS NULL;
  GET DIAGNOSTICS v_updated_rows = ROW_COUNT;
  IF v_updated_rows <> 1 THEN
    RAISE EXCEPTION 'LOCK_CONFLICT: 预演确认凭证状态已被并发更新，请先核实状态再重试';
  END IF;

  RETURN jsonb_build_object(
    'replayed', coalesce((v_pub->>'replayed')::boolean, false),
    'alreadyCommitted', false,
    'previewToken', v_token,
    'committedIdempotencyKey', v_commit_key,
    'result', v_pub
  );
END $$;

CREATE OR REPLACE FUNCTION v2_cmd_commit_award_with_preview(
  p_preview jsonb,
  p_award jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
AS $$
DECLARE
  v_pid uuid := (p_preview->>'projectId')::uuid;
  v_token text := NULLIF(TRIM(COALESCE(p_preview->>'previewToken', '')), '');
  v_op text := NULLIF(TRIM(COALESCE(p_preview->>'operationType', '')), '');
  v_actor text := NULLIF(TRIM(COALESCE(p_preview->>'actorId', '')), '');
  v_hash text := LOWER(NULLIF(TRIM(COALESCE(p_preview->>'payloadHash', '')), ''));
  v_commit_key text := NULLIF(TRIM(COALESCE(p_preview->>'commitIdempotencyKey', '')), '');
  v_rec command_receipts%ROWTYPE;
  v_rec_id uuid;
  v_exp timestamptz;
  v_award jsonb;
  v_updated_rows integer := 0;
BEGIN
  IF v_pid IS NULL OR v_token IS NULL OR v_op IS NULL OR v_actor IS NULL OR v_hash IS NULL OR v_commit_key IS NULL THEN
    RAISE EXCEPTION 'INVALID_PREVIEW: 缺少预演确认凭证、操作类型或本次提交幂等键';
  END IF;
  IF (p_award->>'projectId')::uuid IS DISTINCT FROM v_pid OR COALESCE(p_award->>'actorId', '') <> v_actor THEN
    RAISE EXCEPTION 'FORBIDDEN: 预演凭证与正式定标项目或操作人不一致';
  END IF;

  SELECT * INTO v_rec
  FROM command_receipts
  WHERE project_id = v_pid
    AND command_type = 'operation_preview'
    AND idempotency_key = v_token;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_FOUND: 找不到对应预演确认凭证，请重新执行预演';
  END IF;
  IF COALESCE(v_rec.response_json->>'actorId', '') <> v_actor THEN
    RAISE EXCEPTION 'FORBIDDEN: 预演确认凭证仅限原预演操作人本人提交';
  END IF;
  IF COALESCE(v_rec.response_json->>'operationType', '') <> v_op THEN
    RAISE EXCEPTION 'LOCK_CONFLICT: 预演确认凭证与当前提交操作类型不匹配';
  END IF;
  IF lower(v_rec.payload_hash) <> v_hash THEN
    RAISE EXCEPTION 'LOCK_CONFLICT: 正式定标内容与预演内容不一致，请重新预演后再确认';
  END IF;

  IF NULLIF(COALESCE(v_rec.response_json->>'committedAt', ''), '') IS NOT NULL THEN
    IF COALESCE(v_rec.response_json->>'committedIdempotencyKey', '') = v_commit_key THEN
      RETURN jsonb_build_object(
        'replayed', true,
        'alreadyCommitted', true,
        'previewToken', v_token,
        'committedAt', v_rec.response_json->'committedAt',
        'committedIdempotencyKey', v_commit_key,
        'result', COALESCE(v_rec.response_json->'committedResult', '{}'::jsonb)
      );
    END IF;
    RAISE EXCEPTION 'LOCK_CONFLICT: 该预演确认凭证已被其他提交使用，请重新预演';
  END IF;

  v_rec_id := v_rec.id;
  SELECT * INTO v_rec
  FROM command_receipts
  WHERE id = v_rec_id
  FOR UPDATE;

  IF NOT FOUND THEN
    SELECT * INTO v_rec
    FROM command_receipts
    WHERE project_id = v_pid
      AND command_type = 'operation_preview'
      AND idempotency_key = v_token;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'NOT_FOUND: 找不到对应预演确认凭证，请重新执行预演';
    END IF;
    IF NULLIF(COALESCE(v_rec.response_json->>'committedAt', ''), '') IS NOT NULL THEN
      IF COALESCE(v_rec.response_json->>'committedIdempotencyKey', '') = v_commit_key THEN
        RETURN jsonb_build_object(
          'replayed', true,
          'alreadyCommitted', true,
          'previewToken', v_token,
          'committedAt', v_rec.response_json->'committedAt',
          'committedIdempotencyKey', v_commit_key,
          'result', COALESCE(v_rec.response_json->'committedResult', '{}'::jsonb)
        );
      END IF;
      RAISE EXCEPTION 'LOCK_CONFLICT: 该预演确认凭证已被其他提交使用，请重新预演';
    END IF;
    RAISE EXCEPTION 'FORBIDDEN: 当前身份无权消费该预演确认凭证';
  END IF;

  IF NULLIF(COALESCE(v_rec.response_json->>'committedAt', ''), '') IS NOT NULL THEN
    IF COALESCE(v_rec.response_json->>'committedIdempotencyKey', '') = v_commit_key THEN
      RETURN jsonb_build_object(
        'replayed', true,
        'alreadyCommitted', true,
        'previewToken', v_token,
        'committedAt', v_rec.response_json->'committedAt',
        'committedIdempotencyKey', v_commit_key,
        'result', COALESCE(v_rec.response_json->'committedResult', '{}'::jsonb)
      );
    END IF;
    RAISE EXCEPTION 'LOCK_CONFLICT: 该预演确认凭证已被其他提交使用，请重新预演';
  END IF;

  v_exp := (v_rec.response_json->>'expiresAt')::timestamptz;
  IF v_exp IS NOT NULL AND v_exp < current_timestamp THEN
    RAISE EXCEPTION 'LOCK_CONFLICT: 预演确认凭证已过期，请重新预演';
  END IF;

  v_award := v2_cmd_verified_awards(p_award);
  IF v_award ? 'hold' THEN
    RAISE EXCEPTION 'LOCK_CONFLICT: %', v_award->>'hold';
  END IF;

  UPDATE command_receipts
  SET response_json = response_json || jsonb_build_object(
    'committedAt', current_timestamp,
    'committedIdempotencyKey', v_commit_key,
    'committedResult', COALESCE(v_award, '{"ok":true}'::jsonb)
  )
  WHERE id = v_rec.id
    AND NULLIF(COALESCE(response_json->>'committedAt', ''), '') IS NULL;
  GET DIAGNOSTICS v_updated_rows = ROW_COUNT;
  IF v_updated_rows <> 1 THEN
    RAISE EXCEPTION 'LOCK_CONFLICT: 预演确认凭证状态已被并发更新，请先核实状态再重试';
  END IF;

  RETURN jsonb_build_object(
    'replayed', false,
    'alreadyCommitted', false,
    'previewToken', v_token,
    'committedIdempotencyKey', v_commit_key,
    'result', COALESCE(v_award, '{"ok":true}'::jsonb)
  );
END $$;
