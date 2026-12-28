ALTER TABLE projects ADD COLUMN IF NOT EXISTS field_aliases jsonb NOT NULL DEFAULT '[]'::jsonb;
