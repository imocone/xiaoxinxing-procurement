-- One revision batch or none. Existing attachment purposes come from the locked revision.
CREATE OR REPLACE FUNCTION v2_cmd_requirement_sheet(p jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER AS $$
DECLARE
  pid uuid := (p->>'projectId')::uuid;
  idem text := nullif(p->>'idempotencyKey','');
  receipt record;
  ch jsonb;
  existing project_items%ROWTYPE;
  parent uuid;
  docs jsonb;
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
    docs := '[]';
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
      SELECT coalesce(jsonb_agg(jsonb_build_object('documentId',document_id,'purposes',link_purposes_json)),'[]')
        INTO docs FROM document_links WHERE project_id=pid AND item_requirement_revision_id=existing.current_revision_id;
    END IF;
    result := v2_cmd_save_item_revision((ch-'idempotencyKey')||jsonb_build_object('projectId',pid,'parentId',parent,'documentLinks',docs));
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
