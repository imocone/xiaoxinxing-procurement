-- ============================================================================
-- Migration 0001: Procurement Collaboration Platform V2 Clean Baseline
-- PostgreSQL 17.5 (Miaoda / Lark aPaaS Fullstack)
-- 22 Narrow Tables + Composite Same-Scope FKs + 5 Atomic PL/pgSQL Commands
-- ============================================================================

-- Helper trigger for _updated_at
CREATE OR REPLACE FUNCTION v2_touch_updated_at()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  NEW._updated_at := CURRENT_TIMESTAMP;
  RETURN NEW;
END;
$$;

-- ============================================================================
-- GROUP 1: Projects, Members (Auth Hook), Suppliers, Items & Requirement Revisions
-- ============================================================================

CREATE TABLE projects (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code varchar(64) NOT NULL UNIQUE,
  name varchar(200) NOT NULL,
  description text,
  default_currency varchar(16) NOT NULL DEFAULT 'CNY',
  status varchar(24) NOT NULL DEFAULT 'active',
  owner_user_id varchar(128),
  owner_name varchar(120),
  lock_version integer NOT NULL DEFAULT 1,
  _created_at TIMESTAMP(3) WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
  _created_by user_profile DEFAULT (
    CASE WHEN current_setting('app.user_id', TRUE) = '' THEN NULL
    ELSE concat('(', current_setting('app.user_id', TRUE), ')')::user_profile END
  ),
  _updated_at TIMESTAMP(3) WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
  _updated_by user_profile DEFAULT (
    CASE WHEN current_setting('app.user_id', TRUE) = '' THEN NULL
    ELSE concat('(', current_setting('app.user_id', TRUE), ')')::user_profile END
  ),
  CONSTRAINT chk_projects_status CHECK (status IN ('active', 'archived', 'cancelled')),
  CONSTRAINT chk_projects_lock_ver CHECK (lock_version >= 1)
);

CREATE TABLE project_members (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  user_id varchar(128) NOT NULL,
  user_name varchar(120),
  role varchar(24) NOT NULL DEFAULT 'owner',
  can_view_price boolean NOT NULL DEFAULT true,
  _created_at TIMESTAMP(3) WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
  _created_by user_profile DEFAULT (
    CASE WHEN current_setting('app.user_id', TRUE) = '' THEN NULL
    ELSE concat('(', current_setting('app.user_id', TRUE), ')')::user_profile END
  ),
  _updated_at TIMESTAMP(3) WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
  _updated_by user_profile DEFAULT (
    CASE WHEN current_setting('app.user_id', TRUE) = '' THEN NULL
    ELSE concat('(', current_setting('app.user_id', TRUE), ')')::user_profile END
  ),
  CONSTRAINT uq_project_members_user UNIQUE (project_id, user_id),
  CONSTRAINT chk_project_members_role CHECK (role IN ('owner', 'editor', 'viewer'))
);

CREATE TABLE suppliers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code varchar(64) NOT NULL UNIQUE,
  name varchar(200) NOT NULL,
  short_name varchar(100),
  contacts_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  capabilities_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  notes text,
  status varchar(24) NOT NULL DEFAULT 'active',
  _created_at TIMESTAMP(3) WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
  _created_by user_profile DEFAULT (
    CASE WHEN current_setting('app.user_id', TRUE) = '' THEN NULL
    ELSE concat('(', current_setting('app.user_id', TRUE), ')')::user_profile END
  ),
  _updated_at TIMESTAMP(3) WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
  _updated_by user_profile DEFAULT (
    CASE WHEN current_setting('app.user_id', TRUE) = '' THEN NULL
    ELSE concat('(', current_setting('app.user_id', TRUE), ')')::user_profile END
  ),
  CONSTRAINT chk_suppliers_status CHECK (status IN ('active', 'inactive'))
);

-- Identity & Organization ONLY (no duplicated name/quantity/unit!)
CREATE TABLE project_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  parent_id uuid,
  item_code varchar(80) NOT NULL,
  item_kind varchar(16) NOT NULL DEFAULT 'demand',
  category_path varchar(240),
  tags_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  sort_order integer NOT NULL DEFAULT 0,
  status varchar(24) NOT NULL DEFAULT 'active',
  current_revision_id uuid,
  lock_version integer NOT NULL DEFAULT 1,
  _created_at TIMESTAMP(3) WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
  _created_by user_profile DEFAULT (
    CASE WHEN current_setting('app.user_id', TRUE) = '' THEN NULL
    ELSE concat('(', current_setting('app.user_id', TRUE), ')')::user_profile END
  ),
  _updated_at TIMESTAMP(3) WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
  _updated_by user_profile DEFAULT (
    CASE WHEN current_setting('app.user_id', TRUE) = '' THEN NULL
    ELSE concat('(', current_setting('app.user_id', TRUE), ')')::user_profile END
  ),
  CONSTRAINT uq_project_items_code UNIQUE (project_id, item_code),
  CONSTRAINT uq_project_items_id_proj UNIQUE (id, project_id),
  CONSTRAINT fk_project_items_parent FOREIGN KEY (parent_id, project_id)
    REFERENCES project_items(id, project_id) ON DELETE RESTRICT,
  CONSTRAINT chk_project_items_no_self_parent CHECK (parent_id IS NULL OR parent_id <> id),
  CONSTRAINT chk_project_items_kind CHECK (item_kind IN ('demand', 'group')),
  CONSTRAINT chk_project_items_status CHECK (status IN ('active', 'inactive')),
  CONSTRAINT chk_project_items_lock_ver CHECK (lock_version >= 1)
);

-- Single source of truth for item requirement content
CREATE TABLE item_requirement_revisions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL,
  project_item_id uuid NOT NULL,
  revision_no integer NOT NULL,
  name varchar(240) NOT NULL,
  quantity_raw text,
  quantity_num numeric(20, 6),
  unit varchar(48),
  specs_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  operating_conditions text,
  source_note text,
  change_reason text,
  idempotency_key varchar(128),
  payload_hash varchar(64),
  _created_at TIMESTAMP(3) WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
  _created_by user_profile DEFAULT (
    CASE WHEN current_setting('app.user_id', TRUE) = '' THEN NULL
    ELSE concat('(', current_setting('app.user_id', TRUE), ')')::user_profile END
  ),
  _updated_at TIMESTAMP(3) WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
  _updated_by user_profile DEFAULT (
    CASE WHEN current_setting('app.user_id', TRUE) = '' THEN NULL
    ELSE concat('(', current_setting('app.user_id', TRUE), ')')::user_profile END
  ),
  CONSTRAINT uq_item_rev_no UNIQUE (project_item_id, revision_no),
  CONSTRAINT uq_item_rev_id_item UNIQUE (id, project_item_id),
  CONSTRAINT uq_item_rev_id_proj UNIQUE (id, project_id),
  CONSTRAINT fk_item_rev_item FOREIGN KEY (project_item_id, project_id)
    REFERENCES project_items(id, project_id) ON DELETE CASCADE,
  CONSTRAINT chk_item_rev_no_pos CHECK (revision_no >= 1)
);

CREATE UNIQUE INDEX uq_item_rev_idem
  ON item_requirement_revisions(project_item_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

ALTER TABLE project_items
  ADD CONSTRAINT fk_project_items_current_rev
  FOREIGN KEY (current_revision_id, id)
  REFERENCES item_requirement_revisions(id, project_item_id)
  ON DELETE RESTRICT;

-- ============================================================================
-- GROUP 2: Multi-Plan Packaging Views
-- ============================================================================

CREATE TABLE package_plans (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name varchar(160) NOT NULL,
  description text,
  is_default boolean NOT NULL DEFAULT false,
  status varchar(24) NOT NULL DEFAULT 'active',
  _created_at TIMESTAMP(3) WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
  _created_by user_profile DEFAULT (
    CASE WHEN current_setting('app.user_id', TRUE) = '' THEN NULL
    ELSE concat('(', current_setting('app.user_id', TRUE), ')')::user_profile END
  ),
  _updated_at TIMESTAMP(3) WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
  _updated_by user_profile DEFAULT (
    CASE WHEN current_setting('app.user_id', TRUE) = '' THEN NULL
    ELSE concat('(', current_setting('app.user_id', TRUE), ')')::user_profile END
  ),
  CONSTRAINT uq_package_plans_id_proj UNIQUE (id, project_id),
  CONSTRAINT uq_package_plans_name UNIQUE (project_id, name),
  CONSTRAINT chk_package_plans_status CHECK (status IN ('active', 'archived'))
);

CREATE TABLE packages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL,
  plan_id uuid NOT NULL,
  code varchar(64) NOT NULL,
  name varchar(160) NOT NULL,
  owner_user_id varchar(128),
  owner_name varchar(120),
  target_due_date varchar(32),
  notes text,
  sort_order integer NOT NULL DEFAULT 0,
  _created_at TIMESTAMP(3) WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
  _created_by user_profile DEFAULT (
    CASE WHEN current_setting('app.user_id', TRUE) = '' THEN NULL
    ELSE concat('(', current_setting('app.user_id', TRUE), ')')::user_profile END
  ),
  _updated_at TIMESTAMP(3) WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
  _updated_by user_profile DEFAULT (
    CASE WHEN current_setting('app.user_id', TRUE) = '' THEN NULL
    ELSE concat('(', current_setting('app.user_id', TRUE), ')')::user_profile END
  ),
  CONSTRAINT uq_packages_plan_code UNIQUE (plan_id, code),
  CONSTRAINT uq_packages_id_plan UNIQUE (id, plan_id),
  CONSTRAINT uq_packages_id_proj UNIQUE (id, project_id),
  CONSTRAINT fk_packages_plan FOREIGN KEY (plan_id, project_id)
    REFERENCES package_plans(id, project_id) ON DELETE CASCADE
);

-- Default rule: within ONE plan, an item belongs to at most ONE package; across plans freely overlaps
CREATE TABLE package_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL,
  plan_id uuid NOT NULL,
  package_id uuid NOT NULL,
  project_item_id uuid NOT NULL,
  sort_order integer NOT NULL DEFAULT 0,
  _created_at TIMESTAMP(3) WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
  _created_by user_profile DEFAULT (
    CASE WHEN current_setting('app.user_id', TRUE) = '' THEN NULL
    ELSE concat('(', current_setting('app.user_id', TRUE), ')')::user_profile END
  ),
  _updated_at TIMESTAMP(3) WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
  _updated_by user_profile DEFAULT (
    CASE WHEN current_setting('app.user_id', TRUE) = '' THEN NULL
    ELSE concat('(', current_setting('app.user_id', TRUE), ')')::user_profile END
  ),
  CONSTRAINT uq_package_items_plan_item UNIQUE (plan_id, project_item_id),
  CONSTRAINT fk_package_items_pkg_plan FOREIGN KEY (package_id, plan_id)
    REFERENCES packages(id, plan_id) ON DELETE CASCADE,
  CONSTRAINT fk_package_items_pkg_proj FOREIGN KEY (package_id, project_id)
    REFERENCES packages(id, project_id) ON DELETE CASCADE,
  CONSTRAINT fk_package_items_item_proj FOREIGN KEY (project_item_id, project_id)
    REFERENCES project_items(id, project_id) ON DELETE RESTRICT
);

-- ============================================================================
-- GROUP 3: Sourcing Rounds, Invitations, Correspondence & Cumulative Scope Snapshots
-- ============================================================================

CREATE TABLE rfq_rounds (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  event_key varchar(80) NOT NULL,
  title varchar(200) NOT NULL,
  round_no integer NOT NULL DEFAULT 1,
  source_package_id uuid,
  status varchar(24) NOT NULL DEFAULT 'active',
  notes text,
  _created_at TIMESTAMP(3) WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
  _created_by user_profile DEFAULT (
    CASE WHEN current_setting('app.user_id', TRUE) = '' THEN NULL
    ELSE concat('(', current_setting('app.user_id', TRUE), ')')::user_profile END
  ),
  _updated_at TIMESTAMP(3) WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
  _updated_by user_profile DEFAULT (
    CASE WHEN current_setting('app.user_id', TRUE) = '' THEN NULL
    ELSE concat('(', current_setting('app.user_id', TRUE), ')')::user_profile END
  ),
  CONSTRAINT uq_rfq_rounds_event_no UNIQUE (project_id, event_key, round_no),
  CONSTRAINT uq_rfq_rounds_id_proj UNIQUE (id, project_id),
  CONSTRAINT fk_rfq_rounds_src_pkg FOREIGN KEY (source_package_id, project_id)
    REFERENCES packages(id, project_id) ON DELETE SET NULL,
  CONSTRAINT chk_rfq_rounds_no_pos CHECK (round_no >= 1),
  CONSTRAINT chk_rfq_rounds_status CHECK (status IN ('active', 'closed', 'cancelled'))
);

CREATE TABLE rfq_invitations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL,
  round_id uuid NOT NULL,
  supplier_id uuid NOT NULL REFERENCES suppliers(id) ON DELETE RESTRICT,
  owner_user_id varchar(128),
  owner_name varchar(120),
  due_date varchar(32),
  status varchar(32) NOT NULL DEFAULT 'draft',
  current_scope_correspondence_id uuid,
  next_action_note text,
  next_action_owner varchar(120),
  lock_version integer NOT NULL DEFAULT 1,
  _created_at TIMESTAMP(3) WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
  _created_by user_profile DEFAULT (
    CASE WHEN current_setting('app.user_id', TRUE) = '' THEN NULL
    ELSE concat('(', current_setting('app.user_id', TRUE), ')')::user_profile END
  ),
  _updated_at TIMESTAMP(3) WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
  _updated_by user_profile DEFAULT (
    CASE WHEN current_setting('app.user_id', TRUE) = '' THEN NULL
    ELSE concat('(', current_setting('app.user_id', TRUE), ')')::user_profile END
  ),
  CONSTRAINT uq_rfq_inv_round_sup UNIQUE (round_id, supplier_id),
  CONSTRAINT uq_rfq_inv_id_proj UNIQUE (id, project_id),
  CONSTRAINT fk_rfq_inv_round FOREIGN KEY (round_id, project_id)
    REFERENCES rfq_rounds(id, project_id) ON DELETE CASCADE,
  CONSTRAINT chk_rfq_inv_status CHECK (status IN ('draft', 'sent_waiting', 'responded', 'clarifying', 'closed', 'declined')),
  CONSTRAINT chk_rfq_inv_lock_ver CHECK (lock_version >= 1)
);

CREATE TABLE correspondence (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL,
  invitation_id uuid NOT NULL,
  direction varchar(16) NOT NULL,
  event_type varchar(32) NOT NULL,
  delivery_status varchar(24) NOT NULL,
  prev_scope_correspondence_id uuid,
  pending_scope_payload_json jsonb,
  occurred_at TIMESTAMP(3) WITH TIME ZONE,
  channel varchar(32) DEFAULT 'wechat',
  actor_name varchar(120),
  summary text NOT NULL,
  detail_note text,
  idempotency_key varchar(128),
  payload_hash varchar(64),
  _created_at TIMESTAMP(3) WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
  _created_by user_profile DEFAULT (
    CASE WHEN current_setting('app.user_id', TRUE) = '' THEN NULL
    ELSE concat('(', current_setting('app.user_id', TRUE), ')')::user_profile END
  ),
  _updated_at TIMESTAMP(3) WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
  _updated_by user_profile DEFAULT (
    CASE WHEN current_setting('app.user_id', TRUE) = '' THEN NULL
    ELSE concat('(', current_setting('app.user_id', TRUE), ')')::user_profile END
  ),
  CONSTRAINT uq_corr_id_inv UNIQUE (id, invitation_id),
  CONSTRAINT uq_corr_id_proj UNIQUE (id, project_id),
  CONSTRAINT fk_corr_inv FOREIGN KEY (invitation_id, project_id)
    REFERENCES rfq_invitations(id, project_id) ON DELETE CASCADE,
  CONSTRAINT fk_corr_prev_scope FOREIGN KEY (prev_scope_correspondence_id, invitation_id)
    REFERENCES correspondence(id, invitation_id) ON DELETE RESTRICT,
  CONSTRAINT chk_corr_direction CHECK (direction IN ('outbound', 'inbound', 'internal_note')),
  CONSTRAINT chk_corr_event_type CHECK (event_type IN ('initial_rfq', 'scope_change', 'inbound_files', 'clarification_out', 'clarification_in', 'follow_up')),
  CONSTRAINT chk_corr_delivery_status CHECK (delivery_status IN ('pending_notify', 'notified', 'received', 'cancelled')),
  CONSTRAINT chk_corr_no_self_prev CHECK (prev_scope_correspondence_id IS NULL OR prev_scope_correspondence_id <> id)
);

-- Prevent concurrent branching of confirmed scope chain
CREATE UNIQUE INDEX uq_corr_single_initial_scope
  ON correspondence(invitation_id)
  WHERE delivery_status = 'notified'
    AND event_type IN ('initial_rfq', 'scope_change')
    AND prev_scope_correspondence_id IS NULL;

CREATE UNIQUE INDEX uq_corr_single_next_scope
  ON correspondence(invitation_id, prev_scope_correspondence_id)
  WHERE delivery_status = 'notified'
    AND event_type IN ('initial_rfq', 'scope_change')
    AND prev_scope_correspondence_id IS NOT NULL;

CREATE UNIQUE INDEX uq_corr_idem
  ON correspondence(invitation_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

ALTER TABLE rfq_invitations
  ADD CONSTRAINT fk_rfq_inv_current_scope
  FOREIGN KEY (current_scope_correspondence_id, id)
  REFERENCES correspondence(id, invitation_id)
  ON DELETE RESTRICT;

CREATE TABLE scope_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL,
  invitation_id uuid NOT NULL,
  correspondence_id uuid NOT NULL,
  project_item_id uuid NOT NULL,
  item_requirement_revision_id uuid NOT NULL,
  source_package_id uuid,
  source_package_name varchar(160),
  change_kind varchar(24) NOT NULL,
  _created_at TIMESTAMP(3) WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
  _created_by user_profile DEFAULT (
    CASE WHEN current_setting('app.user_id', TRUE) = '' THEN NULL
    ELSE concat('(', current_setting('app.user_id', TRUE), ')')::user_profile END
  ),
  _updated_at TIMESTAMP(3) WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
  _updated_by user_profile DEFAULT (
    CASE WHEN current_setting('app.user_id', TRUE) = '' THEN NULL
    ELSE concat('(', current_setting('app.user_id', TRUE), ')')::user_profile END
  ),
  CONSTRAINT uq_scope_items_corr_item UNIQUE (correspondence_id, project_item_id),
  CONSTRAINT fk_scope_items_corr_inv FOREIGN KEY (correspondence_id, invitation_id)
    REFERENCES correspondence(id, invitation_id) ON DELETE CASCADE,
  CONSTRAINT fk_scope_items_corr_proj FOREIGN KEY (correspondence_id, project_id)
    REFERENCES correspondence(id, project_id) ON DELETE CASCADE,
  CONSTRAINT fk_scope_items_rev FOREIGN KEY (item_requirement_revision_id, project_item_id)
    REFERENCES item_requirement_revisions(id, project_item_id) ON DELETE RESTRICT,
  CONSTRAINT fk_scope_items_item_proj FOREIGN KEY (project_item_id, project_id)
    REFERENCES project_items(id, project_id) ON DELETE RESTRICT,
  CONSTRAINT chk_scope_items_change_kind CHECK (change_kind IN ('initial', 'added', 'amended', 'carried'))
);

-- ============================================================================
-- GROUP 4: Documents (defined before Quote Lines so source_document_id FK works)
-- ============================================================================

CREATE TABLE documents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  supplier_id uuid REFERENCES suppliers(id) ON DELETE SET NULL,
  file_name varchar(260) NOT NULL,
  file_ext varchar(32),
  file_size bigint,
  storage_type varchar(24) NOT NULL DEFAULT 'dataloom',
  bucket_id varchar(120),
  storage_path text,
  file_url text,
  contains_price boolean NOT NULL DEFAULT false,
  content_sha256 varchar(64),
  upload_request_id varchar(128),
  uploaded_by varchar(128),
  uploaded_by_name varchar(120),
  notes text,
  _created_at TIMESTAMP(3) WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
  _created_by user_profile DEFAULT (
    CASE WHEN current_setting('app.user_id', TRUE) = '' THEN NULL
    ELSE concat('(', current_setting('app.user_id', TRUE), ')')::user_profile END
  ),
  _updated_at TIMESTAMP(3) WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
  _updated_by user_profile DEFAULT (
    CASE WHEN current_setting('app.user_id', TRUE) = '' THEN NULL
    ELSE concat('(', current_setting('app.user_id', TRUE), ')')::user_profile END
  ),
  CONSTRAINT uq_documents_id_proj UNIQUE (id, project_id),
  CONSTRAINT chk_documents_storage CHECK (storage_type IN ('dataloom', 'external_url', 'local_ref'))
);

CREATE UNIQUE INDEX uq_documents_upload_req
  ON documents(project_id, upload_request_id)
  WHERE upload_request_id IS NOT NULL;

-- ============================================================================
-- GROUP 5: Supplier Proposals, Immutable Full Versions, Quote Lines & Coverage
-- ============================================================================

CREATE TABLE supplier_proposals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL,
  invitation_id uuid NOT NULL,
  proposal_code varchar(32) NOT NULL,
  title varchar(200) NOT NULL,
  description text,
  supersedes_proposal_id uuid,
  latest_version_id uuid,
  draft_payload_json jsonb,
  status varchar(24) NOT NULL DEFAULT 'active',
  lock_version integer NOT NULL DEFAULT 1,
  _created_at TIMESTAMP(3) WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
  _created_by user_profile DEFAULT (
    CASE WHEN current_setting('app.user_id', TRUE) = '' THEN NULL
    ELSE concat('(', current_setting('app.user_id', TRUE), ')')::user_profile END
  ),
  _updated_at TIMESTAMP(3) WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
  _updated_by user_profile DEFAULT (
    CASE WHEN current_setting('app.user_id', TRUE) = '' THEN NULL
    ELSE concat('(', current_setting('app.user_id', TRUE), ')')::user_profile END
  ),
  CONSTRAINT uq_proposals_inv_code UNIQUE (invitation_id, proposal_code),
  CONSTRAINT uq_proposals_id_proj UNIQUE (id, project_id),
  CONSTRAINT uq_proposals_id_inv UNIQUE (id, invitation_id),
  CONSTRAINT fk_proposals_inv FOREIGN KEY (invitation_id, project_id)
    REFERENCES rfq_invitations(id, project_id) ON DELETE CASCADE,
  CONSTRAINT fk_proposals_supersedes FOREIGN KEY (supersedes_proposal_id, invitation_id)
    REFERENCES supplier_proposals(id, invitation_id) ON DELETE SET NULL,
  CONSTRAINT chk_proposals_status CHECK (status IN ('active', 'superseded', 'withdrawn')),
  CONSTRAINT chk_proposals_no_self_sup CHECK (supersedes_proposal_id IS NULL OR supersedes_proposal_id <> id),
  CONSTRAINT chk_proposals_lock_ver CHECK (lock_version >= 1)
);

-- Immutable once inserted! Dual number: (supplier_version_no, entry_revision)
CREATE TABLE proposal_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL,
  invitation_id uuid NOT NULL,
  proposal_id uuid NOT NULL,
  supplier_version_no integer NOT NULL,
  entry_revision integer NOT NULL DEFAULT 1,
  record_change_reason varchar(32) NOT NULL DEFAULT 'initial_entry',
  record_change_note text,
  supplier_doc_no varchar(120),
  trigger_type varchar(32) NOT NULL DEFAULT 'initial_quote',
  based_on_scope_correspondence_id uuid,
  primary_correspondence_id uuid,
  quote_date varchar(32),
  valid_until varchar(32),
  delivery_terms text,
  currency varchar(16) NOT NULL DEFAULT 'CNY',
  minor_unit smallint NOT NULL DEFAULT 2,
  cover_total_minor bigint,
  tax_mode varchar(24) NOT NULL DEFAULT 'unknown',
  tax_rate numeric(8, 4),
  commercial_terms_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  commercial_conditions_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  notes text,
  idempotency_key varchar(128),
  payload_hash varchar(64),
  _created_at TIMESTAMP(3) WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
  _created_by user_profile DEFAULT (
    CASE WHEN current_setting('app.user_id', TRUE) = '' THEN NULL
    ELSE concat('(', current_setting('app.user_id', TRUE), ')')::user_profile END
  ),
  _updated_at TIMESTAMP(3) WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
  _updated_by user_profile DEFAULT (
    CASE WHEN current_setting('app.user_id', TRUE) = '' THEN NULL
    ELSE concat('(', current_setting('app.user_id', TRUE), ')')::user_profile END
  ),
  CONSTRAINT uq_prop_ver_dual_no UNIQUE (proposal_id, supplier_version_no, entry_revision),
  CONSTRAINT uq_prop_ver_id_proj UNIQUE (id, project_id),
  CONSTRAINT uq_prop_ver_id_prop UNIQUE (id, proposal_id),
  CONSTRAINT fk_prop_ver_prop_inv FOREIGN KEY (proposal_id, invitation_id)
    REFERENCES supplier_proposals(id, invitation_id) ON DELETE CASCADE,
  CONSTRAINT fk_prop_ver_prop_proj FOREIGN KEY (proposal_id, project_id)
    REFERENCES supplier_proposals(id, project_id) ON DELETE CASCADE,
  CONSTRAINT fk_prop_ver_scope_corr FOREIGN KEY (based_on_scope_correspondence_id, invitation_id)
    REFERENCES correspondence(id, invitation_id) ON DELETE RESTRICT,
  CONSTRAINT fk_prop_ver_primary_corr FOREIGN KEY (primary_correspondence_id, invitation_id)
    REFERENCES correspondence(id, invitation_id) ON DELETE SET NULL,
  CONSTRAINT chk_prop_ver_sup_no CHECK (supplier_version_no >= 1),
  CONSTRAINT chk_prop_ver_entry_rev CHECK (entry_revision >= 1),
  CONSTRAINT chk_prop_ver_reason CHECK (record_change_reason IN ('initial_entry', 'doc_supplement', 'entry_correction')),
  CONSTRAINT chk_prop_ver_trigger CHECK (trigger_type IN ('initial_quote', 'post_append_rebid', 'clarification_revision', 'supplier_voluntary_revision')),
  CONSTRAINT chk_prop_ver_minor_unit CHECK (minor_unit BETWEEN 0 AND 4),
  CONSTRAINT chk_prop_ver_tax_mode CHECK (tax_mode IN ('tax_included', 'tax_excluded', 'unknown'))
);

CREATE UNIQUE INDEX uq_prop_ver_idem
  ON proposal_versions(proposal_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

ALTER TABLE supplier_proposals
  ADD CONSTRAINT fk_proposals_latest_ver
  FOREIGN KEY (latest_version_id, id)
  REFERENCES proposal_versions(id, proposal_id)
  ON DELETE SET NULL;

CREATE TABLE quote_lines (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL,
  proposal_version_id uuid NOT NULL,
  line_no integer NOT NULL,
  response_type varchar(24) NOT NULL,
  pricing_role varchar(24) NOT NULL,
  bundle_breakable varchar(16) NOT NULL DEFAULT 'unknown',
  included_in_quote_line_id uuid,
  supplier_item_name varchar(240) NOT NULL,
  supplier_spec_text text,
  quantity_raw text,
  quantity_num numeric(20, 6),
  unit varchar(48),
  unit_price_decimal numeric(24, 6),
  supplier_line_total_minor bigint,
  computed_line_total_minor bigint,
  source_document_id uuid,
  source_page_ref varchar(80),
  tech_note text,
  deviation_note text,
  condition_note text,
  _created_at TIMESTAMP(3) WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
  _created_by user_profile DEFAULT (
    CASE WHEN current_setting('app.user_id', TRUE) = '' THEN NULL
    ELSE concat('(', current_setting('app.user_id', TRUE), ')')::user_profile END
  ),
  _updated_at TIMESTAMP(3) WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
  _updated_by user_profile DEFAULT (
    CASE WHEN current_setting('app.user_id', TRUE) = '' THEN NULL
    ELSE concat('(', current_setting('app.user_id', TRUE), ')')::user_profile END
  ),
  CONSTRAINT uq_quote_lines_ver_no UNIQUE (proposal_version_id, line_no),
  CONSTRAINT uq_quote_lines_id_ver UNIQUE (id, proposal_version_id),
  CONSTRAINT uq_quote_lines_id_proj UNIQUE (id, project_id),
  CONSTRAINT fk_quote_lines_ver FOREIGN KEY (proposal_version_id, project_id)
    REFERENCES proposal_versions(id, project_id) ON DELETE CASCADE,
  CONSTRAINT fk_quote_lines_included_in FOREIGN KEY (included_in_quote_line_id, proposal_version_id)
    REFERENCES quote_lines(id, proposal_version_id) ON DELETE RESTRICT,
  CONSTRAINT fk_quote_lines_doc FOREIGN KEY (source_document_id, project_id)
    REFERENCES documents(id, project_id) ON DELETE RESTRICT,
  CONSTRAINT chk_quote_lines_no_pos CHECK (line_no >= 1),
  CONSTRAINT chk_quote_lines_resp CHECK (response_type IN ('offered', 'not_offered', 'tech_only')),
  CONSTRAINT chk_quote_lines_role CHECK (pricing_role IN ('single_item', 'bundle_total', 'separate_fee', 'discount', 'included_in_line', 'free_of_charge', 'info_breakdown')),
  CONSTRAINT chk_quote_lines_breakable CHECK (bundle_breakable IN ('yes', 'no', 'unknown')),
  CONSTRAINT chk_quote_lines_no_self_inc CHECK (included_in_quote_line_id IS NULL OR included_in_quote_line_id <> id),
  CONSTRAINT chk_quote_lines_non_offered_no_price CHECK (
    response_type = 'offered' OR (supplier_line_total_minor IS NULL AND unit_price_decimal IS NULL AND computed_line_total_minor IS NULL)
  ),
  CONSTRAINT chk_quote_lines_included_rule CHECK (
    pricing_role <> 'included_in_line' OR (included_in_quote_line_id IS NOT NULL AND supplier_line_total_minor IS NULL)
  ),
  CONSTRAINT chk_quote_lines_free_rule CHECK (
    pricing_role <> 'free_of_charge' OR supplier_line_total_minor = 0
  ),
  CONSTRAINT chk_quote_lines_page_needs_doc CHECK (
    source_page_ref IS NULL OR source_document_id IS NOT NULL
  )
);

CREATE TABLE quote_line_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL,
  proposal_version_id uuid NOT NULL,
  quote_line_id uuid NOT NULL,
  project_item_id uuid NOT NULL,
  coverage_role varchar(24) NOT NULL DEFAULT 'supply_primary',
  offered_qty_raw text,
  offered_qty_num numeric(20, 6),
  offered_unit varchar(48),
  _created_at TIMESTAMP(3) WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
  _created_by user_profile DEFAULT (
    CASE WHEN current_setting('app.user_id', TRUE) = '' THEN NULL
    ELSE concat('(', current_setting('app.user_id', TRUE), ')')::user_profile END
  ),
  _updated_at TIMESTAMP(3) WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
  _updated_by user_profile DEFAULT (
    CASE WHEN current_setting('app.user_id', TRUE) = '' THEN NULL
    ELSE concat('(', current_setting('app.user_id', TRUE), ')')::user_profile END
  ),
  CONSTRAINT uq_qli_line_item UNIQUE (quote_line_id, project_item_id),
  CONSTRAINT fk_qli_line_ver FOREIGN KEY (quote_line_id, proposal_version_id)
    REFERENCES quote_lines(id, proposal_version_id) ON DELETE CASCADE,
  CONSTRAINT fk_qli_line_proj FOREIGN KEY (quote_line_id, project_id)
    REFERENCES quote_lines(id, project_id) ON DELETE CASCADE,
  CONSTRAINT fk_qli_item_proj FOREIGN KEY (project_item_id, project_id)
    REFERENCES project_items(id, project_id) ON DELETE RESTRICT,
  CONSTRAINT chk_qli_role CHECK (coverage_role IN ('supply_primary', 'supply_included', 'partial_component', 'info_reference'))
);

-- ============================================================================
-- GROUP 6: Clarifications, Reviews, Document Links & Frozen Comparison Snapshots
-- ============================================================================

CREATE TABLE clarifications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL,
  invitation_id uuid NOT NULL,
  issue_type varchar(24) NOT NULL DEFAULT 'technical',
  question text NOT NULL,
  outbound_summary text,
  supplier_reply_summary text,
  status varchar(32) NOT NULL DEFAULT 'open',
  owner_user_id varchar(128),
  owner_name varchar(120),
  due_date varchar(32),
  source_document_id uuid,
  source_page_ref varchar(80),
  resolution_note text,
  resolved_by varchar(128),
  resolved_at TIMESTAMP(3) WITH TIME ZONE,
  lock_version integer NOT NULL DEFAULT 1,
  _created_at TIMESTAMP(3) WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
  _created_by user_profile DEFAULT (
    CASE WHEN current_setting('app.user_id', TRUE) = '' THEN NULL
    ELSE concat('(', current_setting('app.user_id', TRUE), ')')::user_profile END
  ),
  _updated_at TIMESTAMP(3) WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
  _updated_by user_profile DEFAULT (
    CASE WHEN current_setting('app.user_id', TRUE) = '' THEN NULL
    ELSE concat('(', current_setting('app.user_id', TRUE), ')')::user_profile END
  ),
  CONSTRAINT uq_clarifications_id_proj UNIQUE (id, project_id),
  CONSTRAINT fk_clarifications_inv FOREIGN KEY (invitation_id, project_id)
    REFERENCES rfq_invitations(id, project_id) ON DELETE CASCADE,
  CONSTRAINT fk_clarifications_doc FOREIGN KEY (source_document_id, project_id)
    REFERENCES documents(id, project_id) ON DELETE RESTRICT,
  CONSTRAINT chk_clarifications_type CHECK (issue_type IN ('technical', 'commercial', 'scope_gap', 'price_check')),
  CONSTRAINT chk_clarifications_status CHECK (status IN ('open', 'sent', 'replied_pending_verify', 'resolved', 'accepted_deviation')),
  CONSTRAINT chk_clarifications_page_doc CHECK (source_page_ref IS NULL OR source_document_id IS NOT NULL),
  CONSTRAINT chk_clarifications_lock_ver CHECK (lock_version >= 1)
);

CREATE TABLE clarification_refs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL,
  clarification_id uuid NOT NULL,
  ref_role varchar(32) NOT NULL,
  project_item_id uuid,
  proposal_version_id uuid,
  correspondence_id uuid,
  _created_at TIMESTAMP(3) WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
  _created_by user_profile DEFAULT (
    CASE WHEN current_setting('app.user_id', TRUE) = '' THEN NULL
    ELSE concat('(', current_setting('app.user_id', TRUE), ')')::user_profile END
  ),
  _updated_at TIMESTAMP(3) WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
  _updated_by user_profile DEFAULT (
    CASE WHEN current_setting('app.user_id', TRUE) = '' THEN NULL
    ELSE concat('(', current_setting('app.user_id', TRUE), ')')::user_profile END
  ),
  CONSTRAINT fk_clar_refs_clar FOREIGN KEY (clarification_id, project_id)
    REFERENCES clarifications(id, project_id) ON DELETE CASCADE,
  CONSTRAINT fk_clar_refs_item FOREIGN KEY (project_item_id, project_id)
    REFERENCES project_items(id, project_id) ON DELETE RESTRICT,
  CONSTRAINT fk_clar_refs_ver FOREIGN KEY (proposal_version_id, project_id)
    REFERENCES proposal_versions(id, project_id) ON DELETE RESTRICT,
  CONSTRAINT fk_clar_refs_corr FOREIGN KEY (correspondence_id, project_id)
    REFERENCES correspondence(id, project_id) ON DELETE RESTRICT,
  CONSTRAINT chk_clar_refs_role CHECK (ref_role IN ('target_item', 'raised_on_version', 'outbound_correspondence', 'inbound_correspondence', 'verified_by_version')),
  CONSTRAINT chk_clar_refs_exact_one CHECK (
    (CASE WHEN project_item_id IS NOT NULL THEN 1 ELSE 0 END) +
    (CASE WHEN proposal_version_id IS NOT NULL THEN 1 ELSE 0 END) +
    (CASE WHEN correspondence_id IS NOT NULL THEN 1 ELSE 0 END) = 1
  )
);

-- Strong typed document_links: exactly ONE target, includes item_requirement_revision_id!
CREATE TABLE document_links (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL,
  document_id uuid NOT NULL,
  link_purposes_json jsonb NOT NULL DEFAULT '["other"]'::jsonb,
  item_requirement_revision_id uuid,
  correspondence_id uuid,
  proposal_version_id uuid,
  clarification_id uuid,
  package_id uuid,
  project_only boolean NOT NULL DEFAULT false,
  _created_at TIMESTAMP(3) WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
  _created_by user_profile DEFAULT (
    CASE WHEN current_setting('app.user_id', TRUE) = '' THEN NULL
    ELSE concat('(', current_setting('app.user_id', TRUE), ')')::user_profile END
  ),
  _updated_at TIMESTAMP(3) WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
  _updated_by user_profile DEFAULT (
    CASE WHEN current_setting('app.user_id', TRUE) = '' THEN NULL
    ELSE concat('(', current_setting('app.user_id', TRUE), ')')::user_profile END
  ),
  CONSTRAINT fk_doc_links_doc FOREIGN KEY (document_id, project_id)
    REFERENCES documents(id, project_id) ON DELETE CASCADE,
  CONSTRAINT fk_doc_links_item_rev FOREIGN KEY (item_requirement_revision_id, project_id)
    REFERENCES item_requirement_revisions(id, project_id) ON DELETE CASCADE,
  CONSTRAINT fk_doc_links_corr FOREIGN KEY (correspondence_id, project_id)
    REFERENCES correspondence(id, project_id) ON DELETE CASCADE,
  CONSTRAINT fk_doc_links_ver FOREIGN KEY (proposal_version_id, project_id)
    REFERENCES proposal_versions(id, project_id) ON DELETE CASCADE,
  CONSTRAINT fk_doc_links_clar FOREIGN KEY (clarification_id, project_id)
    REFERENCES clarifications(id, project_id) ON DELETE CASCADE,
  CONSTRAINT fk_doc_links_pkg FOREIGN KEY (package_id, project_id)
    REFERENCES packages(id, project_id) ON DELETE CASCADE,
  CONSTRAINT chk_doc_links_exact_one CHECK (
    (CASE WHEN item_requirement_revision_id IS NOT NULL THEN 1 ELSE 0 END) +
    (CASE WHEN correspondence_id IS NOT NULL THEN 1 ELSE 0 END) +
    (CASE WHEN proposal_version_id IS NOT NULL THEN 1 ELSE 0 END) +
    (CASE WHEN clarification_id IS NOT NULL THEN 1 ELSE 0 END) +
    (CASE WHEN package_id IS NOT NULL THEN 1 ELSE 0 END) +
    (CASE WHEN project_only THEN 1 ELSE 0 END) = 1
  )
);

CREATE TABLE review_records (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL,
  invitation_id uuid NOT NULL,
  proposal_version_id uuid NOT NULL,
  item_requirement_revision_id uuid,
  review_type varchar(32) NOT NULL,
  verdict varchar(32) NOT NULL,
  reviewer_user_id varchar(128),
  reviewer_name varchar(120),
  reviewed_at TIMESTAMP(3) WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
  basis_note text,
  _created_at TIMESTAMP(3) WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
  _created_by user_profile DEFAULT (
    CASE WHEN current_setting('app.user_id', TRUE) = '' THEN NULL
    ELSE concat('(', current_setting('app.user_id', TRUE), ')')::user_profile END
  ),
  _updated_at TIMESTAMP(3) WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
  _updated_by user_profile DEFAULT (
    CASE WHEN current_setting('app.user_id', TRUE) = '' THEN NULL
    ELSE concat('(', current_setting('app.user_id', TRUE), ')')::user_profile END
  ),
  CONSTRAINT fk_reviews_inv FOREIGN KEY (invitation_id, project_id)
    REFERENCES rfq_invitations(id, project_id) ON DELETE CASCADE,
  CONSTRAINT fk_reviews_ver FOREIGN KEY (proposal_version_id, project_id)
    REFERENCES proposal_versions(id, project_id) ON DELETE CASCADE,
  CONSTRAINT fk_reviews_item_rev FOREIGN KEY (item_requirement_revision_id, project_id)
    REFERENCES item_requirement_revisions(id, project_id) ON DELETE RESTRICT,
  CONSTRAINT chk_reviews_type CHECK (review_type IN ('technical_acceptability', 'requirement_applicability', 'completeness_override')),
  CONSTRAINT chk_reviews_verdict CHECK (verdict IN ('acceptable', 'clarification_needed', 'rejected', 'applicable', 'rebid_required'))
);

CREATE TABLE comparison_scenarios (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name varchar(200) NOT NULL,
  notes text,
  scope_mode varchar(24) NOT NULL DEFAULT 'custom_items',
  comparison_currency varchar(16) NOT NULL DEFAULT 'CNY',
  minor_unit smallint NOT NULL DEFAULT 2,
  exchange_rates_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  calc_rule_version varchar(32) NOT NULL DEFAULT 'v2.0',
  is_combination_valid boolean NOT NULL DEFAULT false,
  frozen_snapshot_json jsonb NOT NULL,
  idempotency_key varchar(128),
  payload_hash varchar(64),
  _created_at TIMESTAMP(3) WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
  _created_by user_profile DEFAULT (
    CASE WHEN current_setting('app.user_id', TRUE) = '' THEN NULL
    ELSE concat('(', current_setting('app.user_id', TRUE), ')')::user_profile END
  ),
  _updated_at TIMESTAMP(3) WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
  _updated_by user_profile DEFAULT (
    CASE WHEN current_setting('app.user_id', TRUE) = '' THEN NULL
    ELSE concat('(', current_setting('app.user_id', TRUE), ')')::user_profile END
  ),
  CONSTRAINT chk_comp_scope_mode CHECK (scope_mode IN ('package_plan', 'single_package', 'custom_items')),
  CONSTRAINT chk_comp_minor_unit CHECK (minor_unit BETWEEN 0 AND 4)
);

CREATE UNIQUE INDEX uq_comp_scenarios_idem
  ON comparison_scenarios(project_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

-- ============================================================================
-- PERFORMANCE INDEXES
-- ============================================================================

CREATE INDEX idx_project_items_proj_sort ON project_items(project_id, sort_order);
CREATE INDEX idx_item_revs_item ON item_requirement_revisions(project_item_id, revision_no DESC);
CREATE INDEX idx_packages_plan ON packages(plan_id, sort_order);
CREATE INDEX idx_package_items_pkg ON package_items(package_id, sort_order);
CREATE INDEX idx_rfq_rounds_proj ON rfq_rounds(project_id, event_key, round_no);
CREATE INDEX idx_rfq_inv_proj ON rfq_invitations(project_id, round_id);
CREATE INDEX idx_rfq_inv_sup ON rfq_invitations(supplier_id);
CREATE INDEX idx_corr_inv_time ON correspondence(invitation_id, occurred_at DESC, _created_at DESC);
CREATE INDEX idx_scope_items_corr ON scope_items(correspondence_id);
CREATE INDEX idx_scope_items_item ON scope_items(project_item_id);
CREATE INDEX idx_proposals_inv ON supplier_proposals(invitation_id);
CREATE INDEX idx_prop_ver_prop ON proposal_versions(proposal_id, supplier_version_no DESC, entry_revision DESC);
CREATE INDEX idx_quote_lines_ver ON quote_lines(proposal_version_id, line_no);
CREATE INDEX idx_qli_item ON quote_line_items(project_item_id);
CREATE INDEX idx_doc_links_doc ON document_links(document_id);
CREATE INDEX idx_doc_links_ver ON document_links(proposal_version_id) WHERE proposal_version_id IS NOT NULL;
CREATE INDEX idx_doc_links_corr ON document_links(correspondence_id) WHERE correspondence_id IS NOT NULL;
CREATE INDEX idx_doc_links_rev ON document_links(item_requirement_revision_id) WHERE item_requirement_revision_id IS NOT NULL;
CREATE INDEX idx_clar_inv ON clarifications(invitation_id, status);
CREATE INDEX idx_reviews_ver ON review_records(proposal_version_id, reviewed_at DESC);
CREATE INDEX idx_comp_proj ON comparison_scenarios(project_id, _created_at DESC);

-- ============================================================================
-- RLS POLICIES (Miaoda standard workspace roles)
-- ============================================================================

ALTER TABLE projects ENABLE ROW LEVEL SECURITY;
CREATE POLICY service_role_bypass_policy ON projects FOR ALL TO service_role_workspace_your_app_schema USING (true);
CREATE POLICY authenticated_select_policy ON projects FOR SELECT TO authenticated_workspace_your_app_schema USING (true);
CREATE POLICY authenticated_all_policy ON projects FOR ALL TO authenticated_workspace_your_app_schema USING (true) WITH CHECK (true);
CREATE TRIGGER trg_projects_updated_at BEFORE UPDATE ON projects FOR EACH ROW EXECUTE FUNCTION v2_touch_updated_at();
ALTER TABLE project_members ENABLE ROW LEVEL SECURITY;
CREATE POLICY service_role_bypass_policy ON project_members FOR ALL TO service_role_workspace_your_app_schema USING (true);
CREATE POLICY authenticated_select_policy ON project_members FOR SELECT TO authenticated_workspace_your_app_schema USING (true);
CREATE POLICY authenticated_all_policy ON project_members FOR ALL TO authenticated_workspace_your_app_schema USING (true) WITH CHECK (true);
CREATE TRIGGER trg_project_members_updated_at BEFORE UPDATE ON project_members FOR EACH ROW EXECUTE FUNCTION v2_touch_updated_at();
ALTER TABLE suppliers ENABLE ROW LEVEL SECURITY;
CREATE POLICY service_role_bypass_policy ON suppliers FOR ALL TO service_role_workspace_your_app_schema USING (true);
CREATE POLICY authenticated_select_policy ON suppliers FOR SELECT TO authenticated_workspace_your_app_schema USING (true);
CREATE POLICY authenticated_all_policy ON suppliers FOR ALL TO authenticated_workspace_your_app_schema USING (true) WITH CHECK (true);
CREATE TRIGGER trg_suppliers_updated_at BEFORE UPDATE ON suppliers FOR EACH ROW EXECUTE FUNCTION v2_touch_updated_at();
ALTER TABLE project_items ENABLE ROW LEVEL SECURITY;
CREATE POLICY service_role_bypass_policy ON project_items FOR ALL TO service_role_workspace_your_app_schema USING (true);
CREATE POLICY authenticated_select_policy ON project_items FOR SELECT TO authenticated_workspace_your_app_schema USING (true);
CREATE POLICY authenticated_all_policy ON project_items FOR ALL TO authenticated_workspace_your_app_schema USING (true) WITH CHECK (true);
CREATE TRIGGER trg_project_items_updated_at BEFORE UPDATE ON project_items FOR EACH ROW EXECUTE FUNCTION v2_touch_updated_at();
ALTER TABLE item_requirement_revisions ENABLE ROW LEVEL SECURITY;
CREATE POLICY service_role_bypass_policy ON item_requirement_revisions FOR ALL TO service_role_workspace_your_app_schema USING (true);
CREATE POLICY authenticated_select_policy ON item_requirement_revisions FOR SELECT TO authenticated_workspace_your_app_schema USING (true);
CREATE POLICY authenticated_all_policy ON item_requirement_revisions FOR ALL TO authenticated_workspace_your_app_schema USING (true) WITH CHECK (true);
CREATE TRIGGER trg_item_requirement_revisions_updated_at BEFORE UPDATE ON item_requirement_revisions FOR EACH ROW EXECUTE FUNCTION v2_touch_updated_at();
ALTER TABLE package_plans ENABLE ROW LEVEL SECURITY;
CREATE POLICY service_role_bypass_policy ON package_plans FOR ALL TO service_role_workspace_your_app_schema USING (true);
CREATE POLICY authenticated_select_policy ON package_plans FOR SELECT TO authenticated_workspace_your_app_schema USING (true);
CREATE POLICY authenticated_all_policy ON package_plans FOR ALL TO authenticated_workspace_your_app_schema USING (true) WITH CHECK (true);
CREATE TRIGGER trg_package_plans_updated_at BEFORE UPDATE ON package_plans FOR EACH ROW EXECUTE FUNCTION v2_touch_updated_at();
ALTER TABLE packages ENABLE ROW LEVEL SECURITY;
CREATE POLICY service_role_bypass_policy ON packages FOR ALL TO service_role_workspace_your_app_schema USING (true);
CREATE POLICY authenticated_select_policy ON packages FOR SELECT TO authenticated_workspace_your_app_schema USING (true);
CREATE POLICY authenticated_all_policy ON packages FOR ALL TO authenticated_workspace_your_app_schema USING (true) WITH CHECK (true);
CREATE TRIGGER trg_packages_updated_at BEFORE UPDATE ON packages FOR EACH ROW EXECUTE FUNCTION v2_touch_updated_at();
ALTER TABLE package_items ENABLE ROW LEVEL SECURITY;
CREATE POLICY service_role_bypass_policy ON package_items FOR ALL TO service_role_workspace_your_app_schema USING (true);
CREATE POLICY authenticated_select_policy ON package_items FOR SELECT TO authenticated_workspace_your_app_schema USING (true);
CREATE POLICY authenticated_all_policy ON package_items FOR ALL TO authenticated_workspace_your_app_schema USING (true) WITH CHECK (true);
CREATE TRIGGER trg_package_items_updated_at BEFORE UPDATE ON package_items FOR EACH ROW EXECUTE FUNCTION v2_touch_updated_at();
ALTER TABLE rfq_rounds ENABLE ROW LEVEL SECURITY;
CREATE POLICY service_role_bypass_policy ON rfq_rounds FOR ALL TO service_role_workspace_your_app_schema USING (true);
CREATE POLICY authenticated_select_policy ON rfq_rounds FOR SELECT TO authenticated_workspace_your_app_schema USING (true);
CREATE POLICY authenticated_all_policy ON rfq_rounds FOR ALL TO authenticated_workspace_your_app_schema USING (true) WITH CHECK (true);
CREATE TRIGGER trg_rfq_rounds_updated_at BEFORE UPDATE ON rfq_rounds FOR EACH ROW EXECUTE FUNCTION v2_touch_updated_at();
ALTER TABLE rfq_invitations ENABLE ROW LEVEL SECURITY;
CREATE POLICY service_role_bypass_policy ON rfq_invitations FOR ALL TO service_role_workspace_your_app_schema USING (true);
CREATE POLICY authenticated_select_policy ON rfq_invitations FOR SELECT TO authenticated_workspace_your_app_schema USING (true);
CREATE POLICY authenticated_all_policy ON rfq_invitations FOR ALL TO authenticated_workspace_your_app_schema USING (true) WITH CHECK (true);
CREATE TRIGGER trg_rfq_invitations_updated_at BEFORE UPDATE ON rfq_invitations FOR EACH ROW EXECUTE FUNCTION v2_touch_updated_at();
ALTER TABLE correspondence ENABLE ROW LEVEL SECURITY;
CREATE POLICY service_role_bypass_policy ON correspondence FOR ALL TO service_role_workspace_your_app_schema USING (true);
CREATE POLICY authenticated_select_policy ON correspondence FOR SELECT TO authenticated_workspace_your_app_schema USING (true);
CREATE POLICY authenticated_all_policy ON correspondence FOR ALL TO authenticated_workspace_your_app_schema USING (true) WITH CHECK (true);
CREATE TRIGGER trg_correspondence_updated_at BEFORE UPDATE ON correspondence FOR EACH ROW EXECUTE FUNCTION v2_touch_updated_at();
ALTER TABLE scope_items ENABLE ROW LEVEL SECURITY;
CREATE POLICY service_role_bypass_policy ON scope_items FOR ALL TO service_role_workspace_your_app_schema USING (true);
CREATE POLICY authenticated_select_policy ON scope_items FOR SELECT TO authenticated_workspace_your_app_schema USING (true);
CREATE POLICY authenticated_all_policy ON scope_items FOR ALL TO authenticated_workspace_your_app_schema USING (true) WITH CHECK (true);
CREATE TRIGGER trg_scope_items_updated_at BEFORE UPDATE ON scope_items FOR EACH ROW EXECUTE FUNCTION v2_touch_updated_at();
ALTER TABLE documents ENABLE ROW LEVEL SECURITY;
CREATE POLICY service_role_bypass_policy ON documents FOR ALL TO service_role_workspace_your_app_schema USING (true);
CREATE POLICY authenticated_select_policy ON documents FOR SELECT TO authenticated_workspace_your_app_schema USING (true);
CREATE POLICY authenticated_all_policy ON documents FOR ALL TO authenticated_workspace_your_app_schema USING (true) WITH CHECK (true);
CREATE TRIGGER trg_documents_updated_at BEFORE UPDATE ON documents FOR EACH ROW EXECUTE FUNCTION v2_touch_updated_at();
ALTER TABLE supplier_proposals ENABLE ROW LEVEL SECURITY;
CREATE POLICY service_role_bypass_policy ON supplier_proposals FOR ALL TO service_role_workspace_your_app_schema USING (true);
CREATE POLICY authenticated_select_policy ON supplier_proposals FOR SELECT TO authenticated_workspace_your_app_schema USING (true);
CREATE POLICY authenticated_all_policy ON supplier_proposals FOR ALL TO authenticated_workspace_your_app_schema USING (true) WITH CHECK (true);
CREATE TRIGGER trg_supplier_proposals_updated_at BEFORE UPDATE ON supplier_proposals FOR EACH ROW EXECUTE FUNCTION v2_touch_updated_at();
ALTER TABLE proposal_versions ENABLE ROW LEVEL SECURITY;
CREATE POLICY service_role_bypass_policy ON proposal_versions FOR ALL TO service_role_workspace_your_app_schema USING (true);
CREATE POLICY authenticated_select_policy ON proposal_versions FOR SELECT TO authenticated_workspace_your_app_schema USING (true);
CREATE POLICY authenticated_all_policy ON proposal_versions FOR ALL TO authenticated_workspace_your_app_schema USING (true) WITH CHECK (true);
CREATE TRIGGER trg_proposal_versions_updated_at BEFORE UPDATE ON proposal_versions FOR EACH ROW EXECUTE FUNCTION v2_touch_updated_at();
ALTER TABLE quote_lines ENABLE ROW LEVEL SECURITY;
CREATE POLICY service_role_bypass_policy ON quote_lines FOR ALL TO service_role_workspace_your_app_schema USING (true);
CREATE POLICY authenticated_select_policy ON quote_lines FOR SELECT TO authenticated_workspace_your_app_schema USING (true);
CREATE POLICY authenticated_all_policy ON quote_lines FOR ALL TO authenticated_workspace_your_app_schema USING (true) WITH CHECK (true);
CREATE TRIGGER trg_quote_lines_updated_at BEFORE UPDATE ON quote_lines FOR EACH ROW EXECUTE FUNCTION v2_touch_updated_at();
ALTER TABLE quote_line_items ENABLE ROW LEVEL SECURITY;
CREATE POLICY service_role_bypass_policy ON quote_line_items FOR ALL TO service_role_workspace_your_app_schema USING (true);
CREATE POLICY authenticated_select_policy ON quote_line_items FOR SELECT TO authenticated_workspace_your_app_schema USING (true);
CREATE POLICY authenticated_all_policy ON quote_line_items FOR ALL TO authenticated_workspace_your_app_schema USING (true) WITH CHECK (true);
CREATE TRIGGER trg_quote_line_items_updated_at BEFORE UPDATE ON quote_line_items FOR EACH ROW EXECUTE FUNCTION v2_touch_updated_at();
ALTER TABLE clarifications ENABLE ROW LEVEL SECURITY;
CREATE POLICY service_role_bypass_policy ON clarifications FOR ALL TO service_role_workspace_your_app_schema USING (true);
CREATE POLICY authenticated_select_policy ON clarifications FOR SELECT TO authenticated_workspace_your_app_schema USING (true);
CREATE POLICY authenticated_all_policy ON clarifications FOR ALL TO authenticated_workspace_your_app_schema USING (true) WITH CHECK (true);
CREATE TRIGGER trg_clarifications_updated_at BEFORE UPDATE ON clarifications FOR EACH ROW EXECUTE FUNCTION v2_touch_updated_at();
ALTER TABLE clarification_refs ENABLE ROW LEVEL SECURITY;
CREATE POLICY service_role_bypass_policy ON clarification_refs FOR ALL TO service_role_workspace_your_app_schema USING (true);
CREATE POLICY authenticated_select_policy ON clarification_refs FOR SELECT TO authenticated_workspace_your_app_schema USING (true);
CREATE POLICY authenticated_all_policy ON clarification_refs FOR ALL TO authenticated_workspace_your_app_schema USING (true) WITH CHECK (true);
CREATE TRIGGER trg_clarification_refs_updated_at BEFORE UPDATE ON clarification_refs FOR EACH ROW EXECUTE FUNCTION v2_touch_updated_at();
ALTER TABLE document_links ENABLE ROW LEVEL SECURITY;
CREATE POLICY service_role_bypass_policy ON document_links FOR ALL TO service_role_workspace_your_app_schema USING (true);
CREATE POLICY authenticated_select_policy ON document_links FOR SELECT TO authenticated_workspace_your_app_schema USING (true);
CREATE POLICY authenticated_all_policy ON document_links FOR ALL TO authenticated_workspace_your_app_schema USING (true) WITH CHECK (true);
CREATE TRIGGER trg_document_links_updated_at BEFORE UPDATE ON document_links FOR EACH ROW EXECUTE FUNCTION v2_touch_updated_at();
ALTER TABLE review_records ENABLE ROW LEVEL SECURITY;
CREATE POLICY service_role_bypass_policy ON review_records FOR ALL TO service_role_workspace_your_app_schema USING (true);
CREATE POLICY authenticated_select_policy ON review_records FOR SELECT TO authenticated_workspace_your_app_schema USING (true);
CREATE POLICY authenticated_all_policy ON review_records FOR ALL TO authenticated_workspace_your_app_schema USING (true) WITH CHECK (true);
CREATE TRIGGER trg_review_records_updated_at BEFORE UPDATE ON review_records FOR EACH ROW EXECUTE FUNCTION v2_touch_updated_at();
ALTER TABLE comparison_scenarios ENABLE ROW LEVEL SECURITY;
CREATE POLICY service_role_bypass_policy ON comparison_scenarios FOR ALL TO service_role_workspace_your_app_schema USING (true);
CREATE POLICY authenticated_select_policy ON comparison_scenarios FOR SELECT TO authenticated_workspace_your_app_schema USING (true);
CREATE POLICY authenticated_all_policy ON comparison_scenarios FOR ALL TO authenticated_workspace_your_app_schema USING (true) WITH CHECK (true);
CREATE TRIGGER trg_comparison_scenarios_updated_at BEFORE UPDATE ON comparison_scenarios FOR EACH ROW EXECUTE FUNCTION v2_touch_updated_at();

-- ============================================================================
-- 5 ATOMIC SERVER-SIDE PL/pgSQL COMMANDS (True Single-Transaction Semantics)
-- ============================================================================

-- 1) Save Item + Requirement Revision Atomically (create or new revision + attachments)
CREATE OR REPLACE FUNCTION v2_cmd_save_item_revision(p_payload jsonb)
RETURNS jsonb
LANGUAGE plpgsql
AS $$
DECLARE
  v_project_id uuid := (p_payload->>'projectId')::uuid;
  v_item_id uuid := NULLIF(p_payload->>'itemId', '')::uuid;
  v_parent_id uuid := NULLIF(p_payload->>'parentId', '')::uuid;
  v_expected_lock int := NULLIF(p_payload->>'expectedLockVersion', '')::int;
  v_idem_key varchar(128) := NULLIF(p_payload->>'idempotencyKey', '');
  v_payload_hash varchar(64) := NULLIF(p_payload->>'payloadHash', '');
  v_existing_rev record;
  v_next_rev_no int;
  v_rev_id uuid;
  v_cur_parent uuid;
  v_depth int := 0;
  v_doc jsonb;
BEGIN
  IF v_item_id IS NOT NULL AND v_idem_key IS NOT NULL THEN
    SELECT id, revision_no, payload_hash INTO v_existing_rev
    FROM item_requirement_revisions
    WHERE project_item_id = v_item_id AND idempotency_key = v_idem_key;
    IF FOUND THEN
      IF v_payload_hash IS NOT NULL AND v_existing_rev.payload_hash IS NOT NULL
         AND v_existing_rev.payload_hash <> v_payload_hash THEN
        RAISE EXCEPTION 'IDEMPOTENCY_CONFLICT: same idempotencyKey with different payload';
      END IF;
      RETURN jsonb_build_object(
        'ok', true, 'replayed', true, 'itemId', v_item_id,
        'revisionId', v_existing_rev.id, 'revisionNo', v_existing_rev.revision_no
      );
    END IF;
  END IF;

  -- Cycle check for parent_id
  IF v_parent_id IS NOT NULL AND v_item_id IS NOT NULL THEN
    v_cur_parent := v_parent_id;
    WHILE v_cur_parent IS NOT NULL AND v_depth < 64 LOOP
      IF v_cur_parent = v_item_id THEN
        RAISE EXCEPTION 'PARENT_CYCLE: parentId forms a cycle';
      END IF;
      SELECT parent_id INTO v_cur_parent
      FROM project_items WHERE id = v_cur_parent AND project_id = v_project_id;
      v_depth := v_depth + 1;
    END LOOP;
  END IF;

  IF v_item_id IS NULL THEN
    v_item_id := gen_random_uuid();
    INSERT INTO project_items (
      id, project_id, parent_id, item_code, item_kind, category_path,
      tags_json, sort_order, status, lock_version
    ) VALUES (
      v_item_id,
      v_project_id,
      v_parent_id,
      p_payload->>'itemCode',
      COALESCE(NULLIF(p_payload->>'itemKind', ''), 'demand'),
      NULLIF(p_payload->>'categoryPath', ''),
      COALESCE(p_payload->'tags', '[]'::jsonb),
      COALESCE((p_payload->>'sortOrder')::int, 0),
      COALESCE(NULLIF(p_payload->>'status', ''), 'active'),
      1
    );
    v_next_rev_no := 1;
  ELSE
    UPDATE project_items
    SET
      parent_id = CASE WHEN p_payload ? 'parentId' THEN v_parent_id ELSE parent_id END,
      item_code = COALESCE(NULLIF(p_payload->>'itemCode', ''), item_code),
      item_kind = COALESCE(NULLIF(p_payload->>'itemKind', ''), item_kind),
      category_path = CASE WHEN p_payload ? 'categoryPath' THEN NULLIF(p_payload->>'categoryPath', '') ELSE category_path END,
      tags_json = CASE WHEN p_payload ? 'tags' THEN COALESCE(p_payload->'tags', '[]'::jsonb) ELSE tags_json END,
      sort_order = CASE WHEN p_payload ? 'sortOrder' THEN COALESCE((p_payload->>'sortOrder')::int, 0) ELSE sort_order END,
      status = COALESCE(NULLIF(p_payload->>'status', ''), status),
      lock_version = lock_version + 1
    WHERE id = v_item_id
      AND project_id = v_project_id
      AND (v_expected_lock IS NULL OR lock_version = v_expected_lock);

    IF NOT FOUND THEN
      RAISE EXCEPTION 'LOCK_CONFLICT: project item not found or lock_version mismatch';
    END IF;

    SELECT COALESCE(MAX(revision_no), 0) + 1 INTO v_next_rev_no
    FROM item_requirement_revisions
    WHERE project_item_id = v_item_id;
  END IF;

  v_rev_id := gen_random_uuid();
  INSERT INTO item_requirement_revisions (
    id, project_id, project_item_id, revision_no, name, quantity_raw, quantity_num,
    unit, specs_json, operating_conditions, source_note, change_reason,
    idempotency_key, payload_hash
  ) VALUES (
    v_rev_id,
    v_project_id,
    v_item_id,
    v_next_rev_no,
    p_payload->>'name',
    CASE WHEN p_payload ? 'quantityRaw' THEN p_payload->>'quantityRaw' ELSE NULL END,
    NULLIF(p_payload->>'quantityNum', '')::numeric,
    NULLIF(p_payload->>'unit', ''),
    COALESCE(p_payload->'specs', '[]'::jsonb),
    NULLIF(p_payload->>'operatingConditions', ''),
    NULLIF(p_payload->>'sourceNote', ''),
    NULLIF(p_payload->>'changeReason', ''),
    v_idem_key,
    v_payload_hash
  );

  UPDATE project_items
  SET current_revision_id = v_rev_id
  WHERE id = v_item_id AND project_id = v_project_id;

  IF p_payload ? 'documentLinks' AND jsonb_typeof(p_payload->'documentLinks') = 'array' THEN
    FOR v_doc IN SELECT * FROM jsonb_array_elements(p_payload->'documentLinks') LOOP
      INSERT INTO document_links (
        project_id, document_id, link_purposes_json, item_requirement_revision_id
      ) VALUES (
        v_project_id,
        (v_doc->>'documentId')::uuid,
        COALESCE(v_doc->'purposes', '["requirement_spec"]'::jsonb),
        v_rev_id
      );
    END LOOP;
  END IF;

  RETURN jsonb_build_object(
    'ok', true, 'replayed', false, 'itemId', v_item_id,
    'revisionId', v_rev_id, 'revisionNo', v_next_rev_no
  );
END;
$$;

-- 2) Confirm Scope Change Atomically (Strict Inheritance from Previous Notified Scope!)
CREATE OR REPLACE FUNCTION v2_cmd_confirm_scope_change(p_payload jsonb)
RETURNS jsonb
LANGUAGE plpgsql
AS $$
DECLARE
  v_project_id uuid := (p_payload->>'projectId')::uuid;
  v_inv_id uuid := (p_payload->>'invitationId')::uuid;
  v_expected_lock int := NULLIF(p_payload->>'expectedLockVersion', '')::int;
  v_expected_prev_id uuid := NULLIF(p_payload->>'expectedPrevScopeId', '')::uuid;
  v_draft_corr_id uuid := NULLIF(p_payload->>'draftCorrespondenceId', '')::uuid;
  v_idem_key varchar(128) := NULLIF(p_payload->>'idempotencyKey', '');
  v_payload_hash varchar(64) := NULLIF(p_payload->>'payloadHash', '');
  v_inv record;
  v_existing record;
  v_corr_id uuid;
  v_event_type varchar(32);
  v_entry jsonb;
  v_item_id uuid;
  v_rev_id uuid;
  v_pkg_id uuid;
  v_pkg_name varchar(160);
  v_removed_ids uuid[];
  v_doc jsonb;
  v_final_count int;
BEGIN
  IF v_idem_key IS NOT NULL THEN
    SELECT id, payload_hash INTO v_existing
    FROM correspondence
    WHERE invitation_id = v_inv_id AND idempotency_key = v_idem_key;
    IF FOUND THEN
      IF v_payload_hash IS NOT NULL AND v_existing.payload_hash IS NOT NULL
         AND v_existing.payload_hash <> v_payload_hash THEN
        RAISE EXCEPTION 'IDEMPOTENCY_CONFLICT: same idempotencyKey with different payload';
      END IF;
      RETURN jsonb_build_object('ok', true, 'replayed', true, 'correspondenceId', v_existing.id);
    END IF;
  END IF;

  -- Optimistic lock & predecessor chain check on rfq_invitations
  SELECT * INTO v_inv
  FROM rfq_invitations
  WHERE id = v_inv_id AND project_id = v_project_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_FOUND: invitation does not exist';
  END IF;

  IF v_expected_lock IS NOT NULL AND v_inv.lock_version <> v_expected_lock THEN
    RAISE EXCEPTION 'LOCK_CONFLICT: invitation lock_version mismatch (expected %, actual %)', v_expected_lock, v_inv.lock_version;
  END IF;

  IF (v_inv.current_scope_correspondence_id IS DISTINCT FROM v_expected_prev_id) THEN
    RAISE EXCEPTION 'SCOPE_CHAIN_CONFLICT: invitation scope has changed since draft was prepared';
  END IF;

  v_event_type := CASE WHEN v_inv.current_scope_correspondence_id IS NULL THEN 'initial_rfq' ELSE 'scope_change' END;

  IF v_draft_corr_id IS NOT NULL THEN
    UPDATE correspondence
    SET
      event_type = v_event_type,
      delivery_status = 'notified',
      prev_scope_correspondence_id = v_inv.current_scope_correspondence_id,
      pending_scope_payload_json = NULL,
      occurred_at = COALESCE((p_payload->>'occurredAt')::timestamptz, occurred_at, CURRENT_TIMESTAMP),
      channel = COALESCE(NULLIF(p_payload->>'channel', ''), channel, 'wechat'),
      actor_name = COALESCE(NULLIF(p_payload->>'actorName', ''), actor_name),
      summary = COALESCE(NULLIF(p_payload->>'summary', ''), summary),
      detail_note = COALESCE(NULLIF(p_payload->>'detailNote', ''), detail_note),
      idempotency_key = COALESCE(v_idem_key, idempotency_key),
      payload_hash = COALESCE(v_payload_hash, payload_hash)
    WHERE id = v_draft_corr_id
      AND invitation_id = v_inv_id
      AND project_id = v_project_id
      AND delivery_status = 'pending_notify';
    IF NOT FOUND THEN
      RAISE EXCEPTION 'DRAFT_CONFLICT: pending draft correspondence not found or already notified';
    END IF;
    v_corr_id := v_draft_corr_id;
  ELSE
    v_corr_id := gen_random_uuid();
    INSERT INTO correspondence (
      id, project_id, invitation_id, direction, event_type, delivery_status,
      prev_scope_correspondence_id, occurred_at, channel, actor_name,
      summary, detail_note, idempotency_key, payload_hash
    ) VALUES (
      v_corr_id, v_project_id, v_inv_id, 'outbound', v_event_type, 'notified',
      v_inv.current_scope_correspondence_id,
      COALESCE((p_payload->>'occurredAt')::timestamptz, CURRENT_TIMESTAMP),
      COALESCE(NULLIF(p_payload->>'channel', ''), 'wechat'),
      NULLIF(p_payload->>'actorName', ''),
      COALESCE(NULLIF(p_payload->>'summary', ''), CASE WHEN v_event_type = 'initial_rfq' THEN '首次发询' ELSE '变更/追加询价范围' END),
      NULLIF(p_payload->>'detailNote', ''),
      v_idem_key, v_payload_hash
    );
  END IF;

  -- Extract explicitly removed item IDs
  SELECT COALESCE(array_agg(elem::uuid), ARRAY[]::uuid[]) INTO v_removed_ids
  FROM jsonb_array_elements_text(COALESCE(p_payload->'removeItemIds', '[]'::jsonb)) AS elem;

  -- Step A: STRICTLY carry forward previous notified scope items & their exact historical revision IDs (NEVER current_revision_id!)
  IF v_inv.current_scope_correspondence_id IS NOT NULL THEN
    INSERT INTO scope_items (
      project_id, invitation_id, correspondence_id, project_item_id,
      item_requirement_revision_id, source_package_id, source_package_name, change_kind
    )
    SELECT
      v_project_id, v_inv_id, v_corr_id, si.project_item_id,
      si.item_requirement_revision_id, si.source_package_id, si.source_package_name, 'carried'
    FROM scope_items si
    WHERE si.correspondence_id = v_inv.current_scope_correspondence_id
      AND NOT (si.project_item_id = ANY(v_removed_ids));
  END IF;

  -- Step B: Apply explicitly added or amended items in this notification
  IF p_payload ? 'upsertItems' AND jsonb_typeof(p_payload->'upsertItems') = 'array' THEN
    FOR v_entry IN SELECT * FROM jsonb_array_elements(p_payload->'upsertItems') LOOP
      v_item_id := (v_entry->>'projectItemId')::uuid;
      v_rev_id := NULLIF(v_entry->>'itemRequirementRevisionId', '')::uuid;
      IF v_rev_id IS NULL THEN
        SELECT current_revision_id INTO v_rev_id
        FROM project_items
        WHERE id = v_item_id AND project_id = v_project_id;
      END IF;
      IF v_rev_id IS NULL THEN
        RAISE EXCEPTION 'MISSING_REVISION: project item % has no requirement revision', v_item_id;
      END IF;

      v_pkg_id := NULLIF(v_entry->>'sourcePackageId', '')::uuid;
      v_pkg_name := NULLIF(v_entry->>'sourcePackageName', '');
      IF v_pkg_id IS NOT NULL AND v_pkg_name IS NULL THEN
        SELECT name INTO v_pkg_name FROM packages WHERE id = v_pkg_id AND project_id = v_project_id;
      END IF;

      -- If item already carried forward from previous scope, update its revision to amended; else insert as initial/added
      UPDATE scope_items
      SET
        item_requirement_revision_id = v_rev_id,
        source_package_id = COALESCE(v_pkg_id, source_package_id),
        source_package_name = COALESCE(v_pkg_name, source_package_name),
        change_kind = 'amended'
      WHERE correspondence_id = v_corr_id AND project_item_id = v_item_id;

      IF NOT FOUND THEN
        INSERT INTO scope_items (
          project_id, invitation_id, correspondence_id, project_item_id,
          item_requirement_revision_id, source_package_id, source_package_name, change_kind
        ) VALUES (
          v_project_id, v_inv_id, v_corr_id, v_item_id,
          v_rev_id, v_pkg_id, v_pkg_name,
          CASE WHEN v_event_type = 'initial_rfq' THEN 'initial' ELSE 'added' END
        );
      END IF;
    END LOOP;
  END IF;

  SELECT COUNT(*) INTO v_final_count FROM scope_items WHERE correspondence_id = v_corr_id;
  IF v_final_count = 0 THEN
    RAISE EXCEPTION 'EMPTY_SCOPE: confirmed scope must contain at least one item';
  END IF;

  -- Attach outbound documents if provided
  IF p_payload ? 'documentLinks' AND jsonb_typeof(p_payload->'documentLinks') = 'array' THEN
    FOR v_doc IN SELECT * FROM jsonb_array_elements(p_payload->'documentLinks') LOOP
      INSERT INTO document_links (
        project_id, document_id, link_purposes_json, correspondence_id
      ) VALUES (
        v_project_id,
        (v_doc->>'documentId')::uuid,
        COALESCE(v_doc->'purposes', '["rfq_outbound"]'::jsonb),
        v_corr_id
      );
    END LOOP;
  END IF;

  -- Advance invitation current scope pointer & prevent fake "responded" progress after scope expansion/change
  UPDATE rfq_invitations
  SET
    current_scope_correspondence_id = v_corr_id,
    status = CASE WHEN status IN ('draft', 'responded') THEN 'sent_waiting' ELSE status END,
    due_date = COALESCE(NULLIF(p_payload->>'dueDate', ''), due_date),
    lock_version = lock_version + 1
  WHERE id = v_inv_id AND project_id = v_project_id;

  RETURN jsonb_build_object(
    'ok', true, 'replayed', false, 'correspondenceId', v_corr_id,
    'eventType', v_event_type, 'scopeItemCount', v_final_count
  );
END;
$$;

-- 3) Publish Immutable Proposal Version Atomically (Dual Number + Lines + Links + Docs)
CREATE OR REPLACE FUNCTION v2_cmd_publish_proposal_version(p_payload jsonb)
RETURNS jsonb
LANGUAGE plpgsql
AS $$
DECLARE
  v_project_id uuid := (p_payload->>'projectId')::uuid;
  v_proposal_id uuid := (p_payload->>'proposalId')::uuid;
  v_expected_lock int := NULLIF(p_payload->>'expectedLockVersion', '')::int;
  v_mode varchar(32) := COALESCE(NULLIF(p_payload->>'publishMode', ''), 'new_supplier_version');
  v_target_sup_ver int := NULLIF(p_payload->>'targetSupplierVersionNo', '')::int;
  v_idem_key varchar(128) := NULLIF(p_payload->>'idempotencyKey', '');
  v_payload_hash varchar(64) := NULLIF(p_payload->>'payloadHash', '');
  v_prop record;
  v_existing record;
  v_sup_ver_no int;
  v_entry_rev int;
  v_ver_id uuid;
  v_based_scope_id uuid := NULLIF(p_payload->>'basedOnScopeCorrespondenceId', '')::uuid;
  v_primary_corr_id uuid := NULLIF(p_payload->>'primaryCorrespondenceId', '')::uuid;
  v_scope_check record;
  v_line jsonb;
  v_line_id uuid;
  v_cov jsonb;
  v_doc jsonb;
  v_cond jsonb;
  v_req_line_id uuid;
  v_line_ids uuid[] := ARRAY[]::uuid[];
BEGIN
  IF v_idem_key IS NOT NULL THEN
    SELECT id, supplier_version_no, entry_revision, payload_hash INTO v_existing
    FROM proposal_versions
    WHERE proposal_id = v_proposal_id AND idempotency_key = v_idem_key;
    IF FOUND THEN
      IF v_payload_hash IS NOT NULL AND v_existing.payload_hash IS NOT NULL
         AND v_existing.payload_hash <> v_payload_hash THEN
        RAISE EXCEPTION 'IDEMPOTENCY_CONFLICT: same idempotencyKey with different payload';
      END IF;
      RETURN jsonb_build_object(
        'ok', true, 'replayed', true, 'versionId', v_existing.id,
        'supplierVersionNo', v_existing.supplier_version_no, 'entryRevision', v_existing.entry_revision
      );
    END IF;
  END IF;

  -- Claim optimistic lock on supplier_proposals
  UPDATE supplier_proposals
  SET lock_version = lock_version + 1
  WHERE id = v_proposal_id
    AND project_id = v_project_id
    AND (v_expected_lock IS NULL OR lock_version = v_expected_lock)
  RETURNING * INTO v_prop;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'LOCK_CONFLICT: supplier proposal not found or lock_version mismatch';
  END IF;

  -- Validate based_on_scope_correspondence_id is actually notified (not pending draft!)
  IF v_based_scope_id IS NOT NULL THEN
    SELECT id, delivery_status, event_type INTO v_scope_check
    FROM correspondence
    WHERE id = v_based_scope_id AND invitation_id = v_prop.invitation_id;
    IF NOT FOUND OR v_scope_check.delivery_status <> 'notified'
       OR v_scope_check.event_type NOT IN ('initial_rfq', 'scope_change') THEN
      RAISE EXCEPTION 'INVALID_SCOPE_BASIS: basedOnScopeCorrespondenceId must reference a notified scope of this invitation';
    END IF;
  END IF;

  -- Determine dual version numbers
  IF v_mode = 'internal_revision' THEN
    IF v_target_sup_ver IS NULL THEN
      SELECT MAX(supplier_version_no) INTO v_sup_ver_no FROM proposal_versions WHERE proposal_id = v_proposal_id;
    ELSE
      v_sup_ver_no := v_target_sup_ver;
    END IF;
    IF v_sup_ver_no IS NULL THEN
      RAISE EXCEPTION 'NO_BASE_VERSION: cannot create internal revision without an existing supplier version';
    END IF;
    SELECT COALESCE(MAX(entry_revision), 0) + 1 INTO v_entry_rev
    FROM proposal_versions
    WHERE proposal_id = v_proposal_id AND supplier_version_no = v_sup_ver_no;
  ELSE
    SELECT COALESCE(MAX(supplier_version_no), 0) + 1 INTO v_sup_ver_no
    FROM proposal_versions WHERE proposal_id = v_proposal_id;
    v_entry_rev := 1;
  END IF;

  v_ver_id := gen_random_uuid();
  INSERT INTO proposal_versions (
    id, project_id, invitation_id, proposal_id,
    supplier_version_no, entry_revision, record_change_reason, record_change_note,
    supplier_doc_no, trigger_type, based_on_scope_correspondence_id, primary_correspondence_id,
    quote_date, valid_until, delivery_terms, currency, minor_unit,
    cover_total_minor, tax_mode, tax_rate,
    commercial_terms_json, commercial_conditions_json, notes,
    idempotency_key, payload_hash
  ) VALUES (
    v_ver_id, v_project_id, v_prop.invitation_id, v_proposal_id,
    v_sup_ver_no, v_entry_rev,
    COALESCE(NULLIF(p_payload->>'recordChangeReason', ''), CASE WHEN v_mode = 'internal_revision' THEN 'entry_correction' ELSE 'initial_entry' END),
    NULLIF(p_payload->>'recordChangeNote', ''),
    NULLIF(p_payload->>'supplierDocNo', ''),
    COALESCE(NULLIF(p_payload->>'triggerType', ''), 'initial_quote'),
    v_based_scope_id, v_primary_corr_id,
    NULLIF(p_payload->>'quoteDate', ''),
    NULLIF(p_payload->>'validUntil', ''),
    NULLIF(p_payload->>'deliveryTerms', ''),
    COALESCE(NULLIF(p_payload->>'currency', ''), 'CNY'),
    COALESCE((p_payload->>'minorUnit')::smallint, 2),
    NULLIF(p_payload->>'coverTotalMinor', '')::bigint,
    COALESCE(NULLIF(p_payload->>'taxMode', ''), 'unknown'),
    NULLIF(p_payload->>'taxRate', '')::numeric,
    COALESCE(p_payload->'commercialTerms', '{}'::jsonb),
    COALESCE(p_payload->'commercialConditions', '[]'::jsonb),
    NULLIF(p_payload->>'notes', ''),
    v_idem_key, v_payload_hash
  );

  -- Pass 1: Insert non-included lines first so included_in_quote_line_id FK resolves cleanly
  IF p_payload ? 'lines' AND jsonb_typeof(p_payload->'lines') = 'array' THEN
    FOR v_line IN SELECT * FROM jsonb_array_elements(p_payload->'lines')
      WHERE (value->>'pricingRole') <> 'included_in_line'
    LOOP
      v_line_id := COALESCE(NULLIF(v_line->>'id', '')::uuid, gen_random_uuid());
      v_line_ids := array_append(v_line_ids, v_line_id);
      INSERT INTO quote_lines (
        id, project_id, proposal_version_id, line_no, response_type, pricing_role,
        bundle_breakable, included_in_quote_line_id, supplier_item_name, supplier_spec_text,
        quantity_raw, quantity_num, unit, unit_price_decimal,
        supplier_line_total_minor, computed_line_total_minor,
        source_document_id, source_page_ref, tech_note, deviation_note, condition_note
      ) VALUES (
        v_line_id, v_project_id, v_ver_id,
        (v_line->>'lineNo')::int,
        v_line->>'responseType',
        v_line->>'pricingRole',
        COALESCE(NULLIF(v_line->>'bundleBreakable', ''), 'unknown'),
        NULL,
        v_line->>'supplierItemName',
        NULLIF(v_line->>'supplierSpecText', ''),
        CASE WHEN v_line ? 'quantityRaw' THEN v_line->>'quantityRaw' ELSE NULL END,
        NULLIF(v_line->>'quantityNum', '')::numeric,
        NULLIF(v_line->>'unit', ''),
        NULLIF(v_line->>'unitPriceDecimal', '')::numeric,
        NULLIF(v_line->>'supplierLineTotalMinor', '')::bigint,
        NULLIF(v_line->>'computedLineTotalMinor', '')::bigint,
        NULLIF(v_line->>'sourceDocumentId', '')::uuid,
        NULLIF(v_line->>'sourcePageRef', ''),
        NULLIF(v_line->>'techNote', ''),
        NULLIF(v_line->>'deviationNote', ''),
        NULLIF(v_line->>'conditionNote', '')
      );

      IF v_line ? 'itemLinks' AND jsonb_typeof(v_line->'itemLinks') = 'array' THEN
        FOR v_cov IN SELECT * FROM jsonb_array_elements(v_line->'itemLinks') LOOP
          INSERT INTO quote_line_items (
            project_id, proposal_version_id, quote_line_id, project_item_id,
            coverage_role, offered_qty_raw, offered_qty_num, offered_unit
          ) VALUES (
            v_project_id, v_ver_id, v_line_id, (v_cov->>'projectItemId')::uuid,
            COALESCE(NULLIF(v_cov->>'coverageRole', ''), 'supply_primary'),
            CASE WHEN v_cov ? 'offeredQtyRaw' THEN v_cov->>'offeredQtyRaw' ELSE NULL END,
            NULLIF(v_cov->>'offeredQtyNum', '')::numeric,
            NULLIF(v_cov->>'offeredUnit', '')
          );
        END LOOP;
      END IF;
    END LOOP;

    -- Pass 2: Insert included_in_line lines (must point to an existing non-included carrier line in THIS version)
    FOR v_line IN SELECT * FROM jsonb_array_elements(p_payload->'lines')
      WHERE (value->>'pricingRole') = 'included_in_line'
    LOOP
      v_line_id := COALESCE(NULLIF(v_line->>'id', '')::uuid, gen_random_uuid());
      IF NOT ((v_line->>'includedInQuoteLineId')::uuid = ANY(v_line_ids)) THEN
        RAISE EXCEPTION 'INVALID_INCLUDED_TARGET: includedInQuoteLineId must reference a direct priced carrier line in this same version';
      END IF;
      v_line_ids := array_append(v_line_ids, v_line_id);
      INSERT INTO quote_lines (
        id, project_id, proposal_version_id, line_no, response_type, pricing_role,
        bundle_breakable, included_in_quote_line_id, supplier_item_name, supplier_spec_text,
        quantity_raw, quantity_num, unit, unit_price_decimal,
        supplier_line_total_minor, computed_line_total_minor,
        source_document_id, source_page_ref, tech_note, deviation_note, condition_note
      ) VALUES (
        v_line_id, v_project_id, v_ver_id,
        (v_line->>'lineNo')::int,
        v_line->>'responseType',
        v_line->>'pricingRole',
        COALESCE(NULLIF(v_line->>'bundleBreakable', ''), 'unknown'),
        (v_line->>'includedInQuoteLineId')::uuid,
        v_line->>'supplierItemName',
        NULLIF(v_line->>'supplierSpecText', ''),
        CASE WHEN v_line ? 'quantityRaw' THEN v_line->>'quantityRaw' ELSE NULL END,
        NULLIF(v_line->>'quantityNum', '')::numeric,
        NULLIF(v_line->>'unit', ''),
        NULL, NULL, NULL,
        NULLIF(v_line->>'sourceDocumentId', '')::uuid,
        NULLIF(v_line->>'sourcePageRef', ''),
        NULLIF(v_line->>'techNote', ''),
        NULLIF(v_line->>'deviationNote', ''),
        NULLIF(v_line->>'conditionNote', '')
      );

      IF v_line ? 'itemLinks' AND jsonb_typeof(v_line->'itemLinks') = 'array' THEN
        FOR v_cov IN SELECT * FROM jsonb_array_elements(v_line->'itemLinks') LOOP
          INSERT INTO quote_line_items (
            project_id, proposal_version_id, quote_line_id, project_item_id,
            coverage_role, offered_qty_raw, offered_qty_num, offered_unit
          ) VALUES (
            v_project_id, v_ver_id, v_line_id, (v_cov->>'projectItemId')::uuid,
            COALESCE(NULLIF(v_cov->>'coverageRole', ''), 'supply_included'),
            CASE WHEN v_cov ? 'offeredQtyRaw' THEN v_cov->>'offeredQtyRaw' ELSE NULL END,
            NULLIF(v_cov->>'offeredQtyNum', '')::numeric,
            NULLIF(v_cov->>'offeredUnit', '')
          );
        END LOOP;
      END IF;
    END LOOP;
  END IF;

  -- Validate commercial_conditions_json line references belong to THIS version
  IF p_payload ? 'commercialConditions' AND jsonb_typeof(p_payload->'commercialConditions') = 'array' THEN
    FOR v_cond IN SELECT * FROM jsonb_array_elements(p_payload->'commercialConditions') LOOP
      IF NULLIF(v_cond->>'targetLineId', '') IS NOT NULL
         AND NOT ((v_cond->>'targetLineId')::uuid = ANY(v_line_ids)) THEN
        RAISE EXCEPTION 'INVALID_CONDITION_TARGET: condition targetLineId does not belong to this version';
      END IF;
      IF v_cond ? 'requiredLineIds' AND jsonb_typeof(v_cond->'requiredLineIds') = 'array' THEN
        FOR v_req_line_id IN SELECT elem::uuid FROM jsonb_array_elements_text(v_cond->'requiredLineIds') AS elem LOOP
          IF NOT (v_req_line_id = ANY(v_line_ids)) THEN
            RAISE EXCEPTION 'INVALID_CONDITION_REQUIRED: condition requiredLineId does not belong to this version';
          END IF;
        END LOOP;
      END IF;
    END LOOP;
  END IF;

  -- Link version documents
  IF p_payload ? 'documentLinks' AND jsonb_typeof(p_payload->'documentLinks') = 'array' THEN
    FOR v_doc IN SELECT * FROM jsonb_array_elements(p_payload->'documentLinks') LOOP
      INSERT INTO document_links (
        project_id, document_id, link_purposes_json, proposal_version_id
      ) VALUES (
        v_project_id,
        (v_doc->>'documentId')::uuid,
        COALESCE(v_doc->'purposes', '["quote"]'::jsonb),
        v_ver_id
      );
    END LOOP;
  END IF;

  -- Update latest_version_id and clear draft if requested
  UPDATE supplier_proposals
  SET
    latest_version_id = v_ver_id,
    draft_payload_json = CASE WHEN COALESCE((p_payload->>'clearDraft')::boolean, true) THEN NULL ELSE draft_payload_json END
  WHERE id = v_proposal_id;

  -- Mark invitation as responded only if this version matches current scope (prevent fake progress!)
  UPDATE rfq_invitations
  SET status = 'responded'
  WHERE id = v_prop.invitation_id
    AND status = 'sent_waiting'
    AND (current_scope_correspondence_id IS NULL OR current_scope_correspondence_id = v_based_scope_id);

  RETURN jsonb_build_object(
    'ok', true, 'replayed', false, 'versionId', v_ver_id,
    'supplierVersionNo', v_sup_ver_no, 'entryRevision', v_entry_rev,
    'lineCount', COALESCE(array_length(v_line_ids, 1), 0)
  );
END;
$$;

-- 4) Resolve / Update Clarification Atomically with Verification References
CREATE OR REPLACE FUNCTION v2_cmd_resolve_clarification(p_payload jsonb)
RETURNS jsonb
LANGUAGE plpgsql
AS $$
DECLARE
  v_project_id uuid := (p_payload->>'projectId')::uuid;
  v_clar_id uuid := (p_payload->>'clarificationId')::uuid;
  v_expected_lock int := NULLIF(p_payload->>'expectedLockVersion', '')::int;
  v_status varchar(32) := p_payload->>'status';
  v_ref jsonb;
BEGIN
  UPDATE clarifications
  SET
    status = v_status,
    outbound_summary = COALESCE(NULLIF(p_payload->>'outboundSummary', ''), outbound_summary),
    supplier_reply_summary = COALESCE(NULLIF(p_payload->>'supplierReplySummary', ''), supplier_reply_summary),
    resolution_note = COALESCE(NULLIF(p_payload->>'resolutionNote', ''), resolution_note),
    resolved_by = CASE WHEN v_status IN ('resolved', 'accepted_deviation') THEN NULLIF(p_payload->>'resolvedBy', '') ELSE resolved_by END,
    resolved_at = CASE WHEN v_status IN ('resolved', 'accepted_deviation') THEN CURRENT_TIMESTAMP ELSE resolved_at END,
    lock_version = lock_version + 1
  WHERE id = v_clar_id
    AND project_id = v_project_id
    AND (v_expected_lock IS NULL OR lock_version = v_expected_lock);

  IF NOT FOUND THEN
    RAISE EXCEPTION 'LOCK_CONFLICT: clarification not found or lock_version mismatch';
  END IF;

  IF p_payload ? 'refs' AND jsonb_typeof(p_payload->'refs') = 'array' THEN
    FOR v_ref IN SELECT * FROM jsonb_array_elements(p_payload->'refs') LOOP
      INSERT INTO clarification_refs (
        project_id, clarification_id, ref_role,
        project_item_id, proposal_version_id, correspondence_id
      ) VALUES (
        v_project_id, v_clar_id, v_ref->>'refRole',
        NULLIF(v_ref->>'projectItemId', '')::uuid,
        NULLIF(v_ref->>'proposalVersionId', '')::uuid,
        NULLIF(v_ref->>'correspondenceId', '')::uuid
      );
    END LOOP;
  END IF;

  RETURN jsonb_build_object('ok', true, 'clarificationId', v_clar_id, 'status', v_status);
END;
$$;

-- 5) Save Immutable Comparison Snapshot Atomically (Idempotent)
CREATE OR REPLACE FUNCTION v2_cmd_save_comparison_snapshot(p_payload jsonb)
RETURNS jsonb
LANGUAGE plpgsql
AS $$
DECLARE
  v_project_id uuid := (p_payload->>'projectId')::uuid;
  v_idem_key varchar(128) := NULLIF(p_payload->>'idempotencyKey', '');
  v_payload_hash varchar(64) := NULLIF(p_payload->>'payloadHash', '');
  v_existing record;
  v_id uuid;
BEGIN
  IF v_idem_key IS NOT NULL THEN
    SELECT id, payload_hash INTO v_existing
    FROM comparison_scenarios
    WHERE project_id = v_project_id AND idempotency_key = v_idem_key;
    IF FOUND THEN
      IF v_payload_hash IS NOT NULL AND v_existing.payload_hash IS NOT NULL
         AND v_existing.payload_hash <> v_payload_hash THEN
        RAISE EXCEPTION 'IDEMPOTENCY_CONFLICT: same idempotencyKey with different payload';
      END IF;
      RETURN jsonb_build_object('ok', true, 'replayed', true, 'scenarioId', v_existing.id);
    END IF;
  END IF;

  v_id := gen_random_uuid();
  INSERT INTO comparison_scenarios (
    id, project_id, name, notes, scope_mode,
    comparison_currency, minor_unit, exchange_rates_json,
    calc_rule_version, is_combination_valid, frozen_snapshot_json,
    idempotency_key, payload_hash
  ) VALUES (
    v_id,
    v_project_id,
    p_payload->>'name',
    NULLIF(p_payload->>'notes', ''),
    COALESCE(NULLIF(p_payload->>'scopeMode', ''), 'custom_items'),
    COALESCE(NULLIF(p_payload->>'comparisonCurrency', ''), 'CNY'),
    COALESCE((p_payload->>'minorUnit')::smallint, 2),
    COALESCE(p_payload->'exchangeRates', '[]'::jsonb),
    COALESCE(NULLIF(p_payload->>'calcRuleVersion', ''), 'v2.0'),
    COALESCE((p_payload->>'isCombinationValid')::boolean, false),
    p_payload->'frozenSnapshot',
    v_idem_key,
    v_payload_hash
  );

  RETURN jsonb_build_object('ok', true, 'replayed', false, 'scenarioId', v_id);
END;
$$;

-- 6) Delete Project Atomically (safely unbinds cyclic pointers & RESTRICT references in order)
CREATE OR REPLACE FUNCTION v2_cmd_delete_project(p_project_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
AS $$
BEGIN
  UPDATE rfq_invitations SET current_scope_correspondence_id = NULL WHERE project_id = p_project_id;
  UPDATE supplier_proposals SET latest_version_id = NULL, supersedes_proposal_id = NULL WHERE project_id = p_project_id;
  UPDATE project_items SET current_revision_id = NULL, parent_id = NULL WHERE project_id = p_project_id;
  UPDATE quote_lines SET included_in_quote_line_id = NULL WHERE project_id = p_project_id;

  DELETE FROM comparison_scenarios WHERE project_id = p_project_id;
  DELETE FROM review_records WHERE project_id = p_project_id;
  DELETE FROM clarification_refs WHERE project_id = p_project_id;
  DELETE FROM clarifications WHERE project_id = p_project_id;
  DELETE FROM document_links WHERE project_id = p_project_id;
  DELETE FROM quote_line_items WHERE project_id = p_project_id;
  DELETE FROM quote_lines WHERE project_id = p_project_id;
  DELETE FROM proposal_versions WHERE project_id = p_project_id;
  DELETE FROM supplier_proposals WHERE project_id = p_project_id;
  DELETE FROM scope_items WHERE project_id = p_project_id;
  DELETE FROM correspondence WHERE project_id = p_project_id;
  DELETE FROM rfq_invitations WHERE project_id = p_project_id;
  DELETE FROM rfq_rounds WHERE project_id = p_project_id;
  DELETE FROM package_items WHERE project_id = p_project_id;
  DELETE FROM packages WHERE project_id = p_project_id;
  DELETE FROM package_plans WHERE project_id = p_project_id;
  DELETE FROM documents WHERE project_id = p_project_id;
  DELETE FROM item_requirement_revisions WHERE project_id = p_project_id;
  DELETE FROM project_items WHERE project_id = p_project_id;
  DELETE FROM project_members WHERE project_id = p_project_id;
  DELETE FROM projects WHERE id = p_project_id;

  RETURN jsonb_build_object('ok', true, 'deletedProjectId', p_project_id);
END;
$$;
