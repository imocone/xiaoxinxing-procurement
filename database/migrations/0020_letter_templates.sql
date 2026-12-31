-- Reusable wording only. Recipients, evidence and live project data never enter the shared template.
CREATE TABLE IF NOT EXISTS letter_templates (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
 name varchar(120) NOT NULL,
 kind varchar(20) NOT NULL CHECK (kind IN ('inquiry','clarification','other')),
 content jsonb NOT NULL,
 lock_version integer NOT NULL DEFAULT 1,
 updated_by text NOT NULL,
 updated_at timestamptz NOT NULL DEFAULT current_timestamp,
 UNIQUE(project_id,kind,name)
);
ALTER TABLE letter_templates ENABLE ROW LEVEL SECURITY;
CREATE POLICY letter_service ON letter_templates FOR ALL TO service_role_workspace_your_app_schema USING (true);
CREATE POLICY letter_members ON letter_templates FOR ALL TO authenticated_workspace_your_app_schema
 USING (EXISTS (SELECT 1 FROM project_members m WHERE m.project_id=letter_templates.project_id
 AND m.user_id=current_setting('app.user_id',true) AND m.can_view_price))
 WITH CHECK (EXISTS (SELECT 1 FROM project_members m WHERE m.project_id=letter_templates.project_id
 AND m.user_id=current_setting('app.user_id',true) AND m.can_view_price AND m.role IN ('owner','editor')));

CREATE OR REPLACE FUNCTION v2_cmd_save_letter(p jsonb) RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER AS $$
DECLARE
 pid uuid:=(p->>'projectId')::uuid;
 t jsonb:=p->'template';
 tid uuid:=(t->>'id')::uuid;
 idem text:=p->>'idempotencyKey';
 entry command_receipts%ROWTYPE;
 saved letter_templates%ROWTYPE;
 result jsonb;
BEGIN
 PERFORM 1 FROM projects WHERE id=pid AND status='active' FOR UPDATE;
 IF NOT FOUND OR nullif(trim(idem),'') IS NULL THEN RAISE EXCEPTION 'LOCK_CONFLICT: 请刷新项目'; END IF;
 SELECT * INTO entry FROM command_receipts WHERE project_id=pid AND command_type='letter' AND idempotency_key=idem;
 IF FOUND THEN
   IF entry.payload_hash IS DISTINCT FROM p->>'payloadHash' THEN RAISE EXCEPTION 'IDEMPOTENCY_CONFLICT'; END IF;
   RETURN entry.response_json;
 END IF;
 IF EXISTS (SELECT 1 FROM letter_templates WHERE project_id=pid AND name=t->>'name'
     AND kind=t->>'kind' AND id IS DISTINCT FROM tid) THEN
   RAISE EXCEPTION 'LOCK_CONFLICT: 已有同名模板，请换名或打开原模板编辑';
 END IF;
 IF tid IS NULL THEN
   INSERT INTO letter_templates(project_id,name,kind,content,updated_by)
     VALUES(pid,t->>'name',t->>'kind',t-'id'-'lockVersion',p->>'actorId') RETURNING * INTO saved;
 ELSE
   UPDATE letter_templates SET name=t->>'name',kind=t->>'kind',content=t-'id'-'lockVersion',
      lock_version=lock_version+1,updated_by=p->>'actorId',updated_at=current_timestamp
     WHERE id=tid AND project_id=pid AND lock_version=(t->>'lockVersion')::int RETURNING * INTO saved;
   IF NOT FOUND THEN RAISE EXCEPTION 'LOCK_CONFLICT: 此模板已被修改，请重新打开后再保存'; END IF;
 END IF;
 result:=saved.content||jsonb_build_object('id',saved.id,'lockVersion',saved.lock_version);
 INSERT INTO command_receipts(project_id,command_type,idempotency_key,payload_hash,response_json)
   VALUES(pid,'letter',idem,p->>'payloadHash',result);
 RETURN result;
END $$;
