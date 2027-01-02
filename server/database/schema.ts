/* eslint-disable */
/** auto generated, do not edit */
import { sql } from 'drizzle-orm';
import { bigint, boolean, foreignKey, index, integer, jsonb, numeric, pgTable, smallint, text, uniqueIndex, uuid, varchar, customType } from "drizzle-orm/pg-core"

export const customTimestamptz = customType<{
  data: Date;
  driverData: string;
  config: { precision?: number };
}>({
  dataType(config) {
    const precision = typeof config?.precision !== 'undefined'
      ? ` (${config.precision})`
      : '';
    return `timestamptz${precision}`;
  },
  toDriver(value: Date | string | number) {
    if (value == null) return value as any;
    if (typeof value === 'number') return new Date(value).toISOString();
    if (typeof value === 'string') return value;
    if (value instanceof Date) return value.toISOString();
    throw new Error('Invalid timestamp value');
  },
  fromDriver(value: string | Date): Date {
    if (value instanceof Date) return value;
    return new Date(value);
  },
});

export const userProfile = customType<{
  data: string;
  driverData: string;
}>({
  dataType() {
    return 'user_profile';
  },
  toDriver(value: string) {
    return sql`ROW(${value})::user_profile`;
  },
  fromDriver(value: string) {
    const [userId] = value.slice(1, -1).split(',');
    return userId.trim();
  },
});

export type FileAttachment = {
  bucket_id: string;
  file_path: string;
};

export const fileAttachment = customType<{
  data: FileAttachment;
  driverData: string;
}>({
  dataType() {
    return 'file_attachment';
  },
  toDriver(value: FileAttachment) {
    return sql`ROW(${value.bucket_id},${value.file_path})::file_attachment`;
  },
  fromDriver(value: string): FileAttachment {
    const [bucketId, filePath] = value.slice(1, -1).split(',');
    return { bucket_id: bucketId.trim(), file_path: filePath.trim() };
  },
});

export function escapeLiteral(str: string): string {
  return "'" + str.replace(/'/g, "''") + "'";
}

export const userProfileArray = customType<{
  data: string[];
  driverData: string;
}>({
  dataType() {
    return 'user_profile[]';
  },
  toDriver(value: string[]) {
    if (!value || value.length === 0) {
      return sql`'{}'::user_profile[]`;
    }
    const elements = value.map(id => `ROW(${escapeLiteral(id)})::user_profile`).join(',');
    return sql.raw(`ARRAY[${elements}]::user_profile[]`);
  },
  fromDriver(value: string): string[] {
    if (!value || value === '{}') return [];
    const inner = value.slice(1, -1);
    const matches = inner.match(/\([^)]*\)/g) || [];
    return matches.map(m => m.slice(1, -1).split(',')[0].trim());
  },
});

export const fileAttachmentArray = customType<{
  data: FileAttachment[];
  driverData: string;
}>({
  dataType() {
    return 'file_attachment[]';
  },
  toDriver(value: FileAttachment[]) {
    if (!value || value.length === 0) {
      return sql`'{}'::file_attachment[]`;
    }
    const elements = value.map(f =>
      `ROW(${escapeLiteral(f.bucket_id)},${escapeLiteral(f.file_path)})::file_attachment`
    ).join(',');
    return sql.raw(`ARRAY[${elements}]::file_attachment[]`);
  },
  fromDriver(value: string): FileAttachment[] {
    if (!value || value === '{}') return [];
    const inner = value.slice(1, -1);
    const matches = inner.match(/\([^)]*\)/g) || [];
    return matches.map(m => {
      const [bucketId, filePath] = m.slice(1, -1).split(',');
      return { bucket_id: bucketId.trim(), file_path: filePath.trim() };
    });
  },
});

export const itemBudgetEstimates = pgTable("item_budget_estimates", {
  id: uuid("id").primaryKey().defaultRandom(),
  projectId: uuid("project_id").notNull(),
  projectItemId: uuid("project_item_id").notNull(),
  estimateMinor: bigint("estimate_minor", { mode: 'number' }).notNull(),
  currency: varchar("currency", { length: 12 }).notNull().default('CNY'),
  minorUnit: integer("minor_unit").notNull().default(2),
  note: text("note"),
  updatedBy: text("updated_by"),
  // System field: Creation time (auto-filled, do not modify)
  createdAt: customTimestamptz("_created_at", { precision: 3 }).notNull().default(sql`CURRENT_TIMESTAMP`),
  // System field: Update time (auto-filled, do not modify)
  updatedAt: customTimestamptz("_updated_at", { precision: 3 }).notNull().default(sql`CURRENT_TIMESTAMP`),
}, (table) => [
  uniqueIndex("uq_item_budget_estimates_proj_item").on(table.projectId, table.projectItemId),
  index("idx_item_budget_estimates_proj").on(table.projectId),
  foreignKey({
    columns: [table.projectId],
    foreignColumns: [projects.id],
    name: "item_budget_estimates_project_id_fkey",
  }).onDelete("cascade"),
  foreignKey({
    columns: [table.projectId, table.projectItemId],
    foreignColumns: [projectItems.id, projectItems.projectId],
    name: "fk_item_budget_estimates_item",
  }).onDelete("cascade"),
]);

export const projectListVersions = pgTable("project_list_versions", {
  id: uuid("id").primaryKey().defaultRandom(),
  projectId: uuid("project_id").notNull(),
  versionNo: integer("version_no").notNull(),
  title: varchar("title", { length: 200 }).notNull(),
  sourceFileName: varchar("source_file_name", { length: 300 }),
  summaryJson: jsonb("summary_json").notNull().default('{}'),
  createdBy: varchar("created_by", { length: 128 }),
  createdByName: varchar("created_by_name", { length: 120 }),
  // System field: Creation time (auto-filled, do not modify)
  createdAt: customTimestamptz("_created_at", { precision: 3 }).notNull().default(sql`CURRENT_TIMESTAMP`),
  // System field: Update time (auto-filled, do not modify)
  updatedAt: customTimestamptz("_updated_at", { precision: 3 }).notNull().default(sql`CURRENT_TIMESTAMP`),
  // System field: Updater (auto-filled, do not modify)
  updatedBy: userProfile("_updated_by").default(sql`CASE
    WHEN (current_setting('app.user_id'::text, true) = ''::text) THEN NULL`),
}, (table) => [
  uniqueIndex("uq_project_list_version").on(table.projectId, table.versionNo),
  index("idx_project_list_versions_proj").on(table.projectId, table.versionNo),
  foreignKey({
    columns: [table.projectId],
    foreignColumns: [projects.id],
    name: "project_list_versions_project_id_fkey",
  }).onDelete("cascade"),
]);

export const reviewPreviews = pgTable("review_previews", {
  id: uuid("id").primaryKey().defaultRandom(),
  projectId: uuid("project_id").notNull(),
  documentId: uuid("document_id").notNull().unique(),
  sourceSha256: varchar("source_sha256", { length: 64 }).notNull(),
  pageCount: integer("page_count").notNull(),
  pdfBase64: text("pdf_base64").notNull(),
}, (table) => [
  uniqueIndex("review_previews_document_id_key").on(table.documentId),
  foreignKey({
    columns: [table.projectId],
    foreignColumns: [projects.id],
    name: "review_previews_project_id_fkey",
  }).onDelete("cascade"),
  foreignKey({
    columns: [table.documentId],
    foreignColumns: [documents.id],
    name: "review_previews_document_id_fkey",
  }).onDelete("cascade"),
]);

export const agreementReviews = pgTable("agreement_reviews", {
  id: uuid("id").primaryKey().defaultRandom(),
  projectId: uuid("project_id").notNull(),
  versionId: uuid("version_id").notNull().unique(),
  sheet: jsonb("sheet").notNull().default('{"fields": [], "suggestions": []}'),
}, (table) => [
  uniqueIndex("agreement_reviews_version_id_key").on(table.versionId),
  foreignKey({
    columns: [table.projectId],
    foreignColumns: [projects.id],
    name: "agreement_reviews_project_id_fkey",
  }).onDelete("cascade"),
  foreignKey({
    columns: [table.versionId],
    foreignColumns: [proposalVersions.id],
    name: "agreement_reviews_version_id_fkey",
  }).onDelete("cascade"),
]);

export const letterTemplates = pgTable("letter_templates", {
  id: uuid("id").primaryKey().defaultRandom(),
  projectId: uuid("project_id").notNull(),
  name: varchar("name", { length: 120 }).notNull(),
  kind: varchar("kind", { length: 20 }).notNull(),
  content: jsonb("content").notNull(),
  lockVersion: integer("lock_version").notNull().default(1),
  updatedBy: text("updated_by").notNull(),
  updatedAt: customTimestamptz("updated_at", { precision: 6 }).notNull().default(sql`CURRENT_TIMESTAMP`),
}, (table) => [
  uniqueIndex("letter_templates_project_id_kind_name_key").on(table.projectId, table.kind, table.name),
  foreignKey({
    columns: [table.projectId],
    foreignColumns: [projects.id],
    name: "letter_templates_project_id_fkey",
  }).onDelete("cascade"),
]);

export const purchaseAwards = pgTable("purchase_awards", {
  id: uuid("id").primaryKey().defaultRandom(),
  projectId: uuid("project_id").notNull(),
  supplierId: uuid("supplier_id").notNull(),
  eventKey: text("event_key").notNull(),
  invitationId: uuid("invitation_id").notNull(),
  versionId: uuid("version_id").notNull(),
  entries: jsonb("entries").notNull(),
  actorId: text("actor_id").notNull(),
  decidedAt: customTimestamptz("decided_at", { precision: 6 }).notNull().default(sql`CURRENT_TIMESTAMP`),
  withdrawnAt: customTimestamptz("withdrawn_at", { precision: 6 }),
  withdrawnBy: text("withdrawn_by"),
  reason: text("reason"),
  commitment: text("commitment"),
  released: text("released"),
  lockVersion: integer("lock_version").notNull().default(1),
}, (table) => [
  uniqueIndex("uq_current_award").on(table.projectId, table.supplierId, table.eventKey),
  foreignKey({
    columns: [table.projectId],
    foreignColumns: [projects.id],
    name: "purchase_awards_project_id_fkey",
  }).onDelete("cascade"),
]);

export const supplierMaintainers = pgTable("supplier_maintainers", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: varchar("user_id", { length: 128 }).notNull().unique(),
}, (table) => [
  uniqueIndex("supplier_maintainers_user_id_key").on(table.userId),
]);

export const commandReceipts = pgTable("command_receipts", {
  id: uuid("id").primaryKey().defaultRandom(),
  projectId: uuid("project_id").notNull(),
  commandType: varchar("command_type", { length: 64 }).notNull(),
  idempotencyKey: varchar("idempotency_key", { length: 128 }).notNull(),
  payloadHash: varchar("payload_hash", { length: 64 }).notNull(),
  responseJson: jsonb("response_json").notNull(),
  // System field: Creation time (auto-filled, do not modify)
  createdAt: customTimestamptz("_created_at", { precision: 3 }).notNull().default(sql`CURRENT_TIMESTAMP`),
  // System field: Creator (auto-filled, do not modify)
  createdBy: userProfile("_created_by").default(sql`CASE
    WHEN (current_setting('app.user_id'::text, true) = ''::text) THEN NULL`),
  // System field: Update time (auto-filled, do not modify)
  updatedAt: customTimestamptz("_updated_at", { precision: 3 }).notNull().default(sql`CURRENT_TIMESTAMP`),
  // System field: Updater (auto-filled, do not modify)
  updatedBy: userProfile("_updated_by").default(sql`CASE
    WHEN (current_setting('app.user_id'::text, true) = ''::text) THEN NULL`),
}, (table) => [
  uniqueIndex("uq_command_receipt").on(table.projectId, table.commandType, table.idempotencyKey),
  foreignKey({
    columns: [table.projectId],
    foreignColumns: [projects.id],
    name: "command_receipts_project_id_fkey",
  }).onDelete("cascade"),
]);

export const rfqEventSuppliers = pgTable("rfq_event_suppliers", {
  id: uuid("id").primaryKey().defaultRandom(),
  projectId: uuid("project_id").notNull(),
  eventKey: varchar("event_key", { length: 80 }).notNull(),
  supplierId: uuid("supplier_id").notNull(),
  stage: varchar("stage", { length: 24 }).notNull().default('active'),
  eliminatedReason: text("eliminated_reason"),
  stageChangedBy: varchar("stage_changed_by", { length: 128 }),
  stageChangedAt: customTimestamptz("stage_changed_at", { precision: 3 }),
  notes: text("notes"),
  lockVersion: integer("lock_version").notNull().default(1),
  // System field: Creation time (auto-filled, do not modify)
  createdAt: customTimestamptz("_created_at", { precision: 3 }).notNull().default(sql`CURRENT_TIMESTAMP`),
  // System field: Creator (auto-filled, do not modify)
  createdBy: userProfile("_created_by").default(sql`CASE
    WHEN (current_setting('app.user_id'::text, true) = ''::text) THEN NULL`),
  // System field: Update time (auto-filled, do not modify)
  updatedAt: customTimestamptz("_updated_at", { precision: 3 }).notNull().default(sql`CURRENT_TIMESTAMP`),
  // System field: Updater (auto-filled, do not modify)
  updatedBy: userProfile("_updated_by").default(sql`CASE
    WHEN (current_setting('app.user_id'::text, true) = ''::text) THEN NULL`),
}, (table) => [
  uniqueIndex("uq_event_sup_key").on(table.projectId, table.eventKey, table.supplierId),
  index("idx_event_sup_proj").on(table.projectId, table.eventKey, table.stage),
  foreignKey({
    columns: [table.projectId, table.supplierId],
    foreignColumns: [projectSuppliers.projectId, projectSuppliers.supplierId],
    name: "fk_event_sup_proj_sup",
  }).onDelete("cascade"),
]);

export const projectSuppliers = pgTable("project_suppliers", {
  id: uuid("id").primaryKey().defaultRandom(),
  projectId: uuid("project_id").notNull(),
  supplierId: uuid("supplier_id").notNull(),
  participationStatus: varchar("participation_status", { length: 24 }).notNull().default('active'),
  statusReason: text("status_reason"),
  statusChangedBy: varchar("status_changed_by", { length: 128 }),
  statusChangedAt: customTimestamptz("status_changed_at", { precision: 3 }),
  ownerUserId: varchar("owner_user_id", { length: 128 }),
  ownerName: varchar("owner_name", { length: 120 }),
  notes: text("notes"),
  sortOrder: integer("sort_order").notNull().default(0),
  lockVersion: integer("lock_version").notNull().default(1),
  // System field: Creation time (auto-filled, do not modify)
  createdAt: customTimestamptz("_created_at", { precision: 3 }).notNull().default(sql`CURRENT_TIMESTAMP`),
  // System field: Creator (auto-filled, do not modify)
  createdBy: userProfile("_created_by").default(sql`CASE
    WHEN (current_setting('app.user_id'::text, true) = ''::text) THEN NULL`),
  // System field: Update time (auto-filled, do not modify)
  updatedAt: customTimestamptz("_updated_at", { precision: 3 }).notNull().default(sql`CURRENT_TIMESTAMP`),
  // System field: Updater (auto-filled, do not modify)
  updatedBy: userProfile("_updated_by").default(sql`CASE
    WHEN (current_setting('app.user_id'::text, true) = ''::text) THEN NULL`),
}, (table) => [
  uniqueIndex("uq_proj_sup_pair").on(table.projectId, table.supplierId),
  uniqueIndex("uq_proj_sup_id_proj").on(table.id, table.projectId),
  index("idx_proj_sup_proj").on(table.projectId, table.participationStatus, table.sortOrder),
  foreignKey({
    columns: [table.projectId],
    foreignColumns: [projects.id],
    name: "project_suppliers_project_id_fkey",
  }).onDelete("cascade"),
  foreignKey({
    columns: [table.supplierId],
    foreignColumns: [suppliers.id],
    name: "project_suppliers_supplier_id_fkey",
  }).onDelete("restrict"),
]);

export const comparisonScenarios = pgTable("comparison_scenarios", {
  id: uuid("id").primaryKey().defaultRandom(),
  projectId: uuid("project_id").notNull(),
  name: varchar("name", { length: 200 }).notNull(),
  notes: text("notes"),
  scopeMode: varchar("scope_mode", { length: 24 }).notNull().default('custom_items'),
  comparisonCurrency: varchar("comparison_currency", { length: 16 }).notNull().default('CNY'),
  minorUnit: smallint("minor_unit").notNull().default(2),
  exchangeRatesJson: jsonb("exchange_rates_json").notNull().default('[]'),
  calcRuleVersion: varchar("calc_rule_version", { length: 32 }).notNull().default('v2.0'),
  isCombinationValid: boolean("is_combination_valid").notNull().default(false),
  frozenSnapshotJson: jsonb("frozen_snapshot_json").notNull(),
  idempotencyKey: varchar("idempotency_key", { length: 128 }),
  payloadHash: varchar("payload_hash", { length: 64 }),
  // System field: Creation time (auto-filled, do not modify)
  createdAt: customTimestamptz("_created_at", { precision: 3 }).notNull().default(sql`CURRENT_TIMESTAMP`),
  // System field: Creator (auto-filled, do not modify)
  createdBy: userProfile("_created_by").default(sql`CASE
    WHEN (current_setting('app.user_id'::text, true) = ''::text) THEN NULL`),
  // System field: Update time (auto-filled, do not modify)
  updatedAt: customTimestamptz("_updated_at", { precision: 3 }).notNull().default(sql`CURRENT_TIMESTAMP`),
  // System field: Updater (auto-filled, do not modify)
  updatedBy: userProfile("_updated_by").default(sql`CASE
    WHEN (current_setting('app.user_id'::text, true) = ''::text) THEN NULL`),
}, (table) => [
  uniqueIndex("uq_comp_scenarios_idem").on(table.projectId, table.idempotencyKey),
  index("idx_comp_proj").on(table.projectId, table.createdAt),
  foreignKey({
    columns: [table.projectId],
    foreignColumns: [projects.id],
    name: "comparison_scenarios_project_id_fkey",
  }).onDelete("cascade"),
]);

export const reviewRecords = pgTable("review_records", {
  id: uuid("id").primaryKey().defaultRandom(),
  projectId: uuid("project_id").notNull(),
  invitationId: uuid("invitation_id").notNull(),
  proposalVersionId: uuid("proposal_version_id").notNull(),
  itemRequirementRevisionId: uuid("item_requirement_revision_id"),
  reviewType: varchar("review_type", { length: 32 }).notNull(),
  verdict: varchar("verdict", { length: 32 }).notNull(),
  reviewerUserId: varchar("reviewer_user_id", { length: 128 }),
  reviewerName: varchar("reviewer_name", { length: 120 }),
  reviewedAt: customTimestamptz("reviewed_at", { precision: 3 }).notNull().default(sql`CURRENT_TIMESTAMP`),
  basisNote: text("basis_note"),
  // System field: Creation time (auto-filled, do not modify)
  createdAt: customTimestamptz("_created_at", { precision: 3 }).notNull().default(sql`CURRENT_TIMESTAMP`),
  // System field: Creator (auto-filled, do not modify)
  createdBy: userProfile("_created_by").default(sql`CASE
    WHEN (current_setting('app.user_id'::text, true) = ''::text) THEN NULL`),
  // System field: Update time (auto-filled, do not modify)
  updatedAt: customTimestamptz("_updated_at", { precision: 3 }).notNull().default(sql`CURRENT_TIMESTAMP`),
  // System field: Updater (auto-filled, do not modify)
  updatedBy: userProfile("_updated_by").default(sql`CASE
    WHEN (current_setting('app.user_id'::text, true) = ''::text) THEN NULL`),
}, (table) => [
  index("idx_reviews_ver").on(table.proposalVersionId, table.reviewedAt),
  index("idx_review_records_proj_reviewed").on(table.projectId, table.reviewedAt),
  foreignKey({
    columns: [table.invitationId, table.projectId],
    foreignColumns: [rfqInvitations.id, rfqInvitations.projectId],
    name: "fk_reviews_inv",
  }).onDelete("cascade"),
  foreignKey({
    columns: [table.projectId, table.proposalVersionId],
    foreignColumns: [proposalVersions.id, proposalVersions.projectId],
    name: "fk_reviews_ver",
  }).onDelete("cascade"),
  foreignKey({
    columns: [table.itemRequirementRevisionId, table.projectId],
    foreignColumns: [itemRequirementRevisions.id, itemRequirementRevisions.projectId],
    name: "fk_reviews_item_rev",
  }).onDelete("restrict"),
]);

export const documentLinks = pgTable("document_links", {
  id: uuid("id").primaryKey().defaultRandom(),
  projectId: uuid("project_id").notNull(),
  documentId: uuid("document_id").notNull(),
  linkPurposesJson: jsonb("link_purposes_json").notNull().default('["other"]'),
  itemRequirementRevisionId: uuid("item_requirement_revision_id"),
  correspondenceId: uuid("correspondence_id"),
  proposalVersionId: uuid("proposal_version_id"),
  clarificationId: uuid("clarification_id"),
  packageId: uuid("package_id"),
  projectOnly: boolean("project_only").notNull().default(false),
  // System field: Creation time (auto-filled, do not modify)
  createdAt: customTimestamptz("_created_at", { precision: 3 }).notNull().default(sql`CURRENT_TIMESTAMP`),
  // System field: Creator (auto-filled, do not modify)
  createdBy: userProfile("_created_by").default(sql`CASE
    WHEN (current_setting('app.user_id'::text, true) = ''::text) THEN NULL`),
  // System field: Update time (auto-filled, do not modify)
  updatedAt: customTimestamptz("_updated_at", { precision: 3 }).notNull().default(sql`CURRENT_TIMESTAMP`),
  // System field: Updater (auto-filled, do not modify)
  updatedBy: userProfile("_updated_by").default(sql`CASE
    WHEN (current_setting('app.user_id'::text, true) = ''::text) THEN NULL`),
}, (table) => [
  index("idx_doc_links_doc").on(table.documentId),
  index("idx_doc_links_ver").on(table.proposalVersionId),
  index("idx_doc_links_corr").on(table.correspondenceId),
  index("idx_doc_links_rev").on(table.itemRequirementRevisionId),
  index("idx_document_links_ver").on(table.proposalVersionId),
  index("idx_document_links_corr").on(table.correspondenceId),
  index("idx_document_links_rev").on(table.itemRequirementRevisionId),
  foreignKey({
    columns: [table.documentId, table.projectId],
    foreignColumns: [documents.id, documents.projectId],
    name: "fk_doc_links_doc",
  }).onDelete("cascade"),
  foreignKey({
    columns: [table.itemRequirementRevisionId, table.projectId],
    foreignColumns: [itemRequirementRevisions.id, itemRequirementRevisions.projectId],
    name: "fk_doc_links_item_rev",
  }).onDelete("cascade"),
  foreignKey({
    columns: [table.correspondenceId, table.projectId],
    foreignColumns: [correspondence.id, correspondence.projectId],
    name: "fk_doc_links_corr",
  }).onDelete("cascade"),
  foreignKey({
    columns: [table.projectId, table.proposalVersionId],
    foreignColumns: [proposalVersions.id, proposalVersions.projectId],
    name: "fk_doc_links_ver",
  }).onDelete("cascade"),
  foreignKey({
    columns: [table.clarificationId, table.projectId],
    foreignColumns: [clarifications.id, clarifications.projectId],
    name: "fk_doc_links_clar",
  }).onDelete("cascade"),
  foreignKey({
    columns: [table.packageId, table.projectId],
    foreignColumns: [packages.id, packages.projectId],
    name: "fk_doc_links_pkg",
  }).onDelete("cascade"),
]);

export const clarificationRefs = pgTable("clarification_refs", {
  id: uuid("id").primaryKey().defaultRandom(),
  projectId: uuid("project_id").notNull(),
  clarificationId: uuid("clarification_id").notNull(),
  refRole: varchar("ref_role", { length: 32 }).notNull(),
  projectItemId: uuid("project_item_id"),
  proposalVersionId: uuid("proposal_version_id"),
  correspondenceId: uuid("correspondence_id"),
  invitationId: uuid("invitation_id"),
  // System field: Creation time (auto-filled, do not modify)
  createdAt: customTimestamptz("_created_at", { precision: 3 }).notNull().default(sql`CURRENT_TIMESTAMP`),
  // System field: Creator (auto-filled, do not modify)
  createdBy: userProfile("_created_by").default(sql`CASE
    WHEN (current_setting('app.user_id'::text, true) = ''::text) THEN NULL`),
  // System field: Update time (auto-filled, do not modify)
  updatedAt: customTimestamptz("_updated_at", { precision: 3 }).notNull().default(sql`CURRENT_TIMESTAMP`),
  // System field: Updater (auto-filled, do not modify)
  updatedBy: userProfile("_updated_by").default(sql`CASE
    WHEN (current_setting('app.user_id'::text, true) = ''::text) THEN NULL`),
}, (table) => [
  uniqueIndex("uq_clar_refs_item").on(table.clarificationId, table.refRole, table.projectItemId),
  uniqueIndex("uq_clar_refs_ver").on(table.clarificationId, table.refRole, table.proposalVersionId),
  uniqueIndex("uq_clar_refs_corr").on(table.clarificationId, table.refRole, table.correspondenceId),
  index("idx_clar_refs_clar_id").on(table.clarificationId),
  index("idx_clar_refs_proj_clar").on(table.projectId, table.clarificationId),
  foreignKey({
    columns: [table.clarificationId, table.invitationId],
    foreignColumns: [clarifications.id, clarifications.invitationId],
    name: "fk_clar_refs_clar_inv",
  }).onDelete("cascade"),
  foreignKey({
    columns: [table.invitationId, table.proposalVersionId],
    foreignColumns: [proposalVersions.id, proposalVersions.invitationId],
    name: "fk_clar_refs_ver_inv",
  }).onDelete("restrict"),
  foreignKey({
    columns: [table.correspondenceId, table.invitationId],
    foreignColumns: [correspondence.id, correspondence.invitationId],
    name: "fk_clar_refs_corr_inv",
  }).onDelete("restrict"),
  foreignKey({
    columns: [table.clarificationId, table.projectId],
    foreignColumns: [clarifications.id, clarifications.projectId],
    name: "fk_clar_refs_clar",
  }).onDelete("cascade"),
  foreignKey({
    columns: [table.projectId, table.projectItemId],
    foreignColumns: [projectItems.id, projectItems.projectId],
    name: "fk_clar_refs_item",
  }).onDelete("restrict"),
  foreignKey({
    columns: [table.projectId, table.proposalVersionId],
    foreignColumns: [proposalVersions.id, proposalVersions.projectId],
    name: "fk_clar_refs_ver",
  }).onDelete("restrict"),
  foreignKey({
    columns: [table.correspondenceId, table.projectId],
    foreignColumns: [correspondence.id, correspondence.projectId],
    name: "fk_clar_refs_corr",
  }).onDelete("restrict"),
]);

export const clarifications = pgTable("clarifications", {
  id: uuid("id").primaryKey().defaultRandom(),
  projectId: uuid("project_id").notNull(),
  invitationId: uuid("invitation_id"),
  issueType: varchar("issue_type", { length: 24 }).notNull().default('technical'),
  question: text("question").notNull(),
  outboundSummary: text("outbound_summary"),
  supplierReplySummary: text("supplier_reply_summary"),
  status: varchar("status", { length: 32 }).notNull().default('open'),
  ownerUserId: varchar("owner_user_id", { length: 128 }),
  ownerName: varchar("owner_name", { length: 120 }),
  dueDate: varchar("due_date", { length: 32 }),
  sourceDocumentId: uuid("source_document_id"),
  sourcePageRef: varchar("source_page_ref", { length: 80 }),
  resolutionNote: text("resolution_note"),
  resolvedBy: varchar("resolved_by", { length: 128 }),
  resolvedAt: customTimestamptz("resolved_at", { precision: 3 }),
  lockVersion: integer("lock_version").notNull().default(1),
  scopeKind: varchar("scope_kind", { length: 24 }).notNull().default('supplier'),
  reviewContext: jsonb("review_context"),
  // System field: Creation time (auto-filled, do not modify)
  createdAt: customTimestamptz("_created_at", { precision: 3 }).notNull().default(sql`CURRENT_TIMESTAMP`),
  // System field: Creator (auto-filled, do not modify)
  createdBy: userProfile("_created_by").default(sql`CASE
    WHEN (current_setting('app.user_id'::text, true) = ''::text) THEN NULL`),
  // System field: Update time (auto-filled, do not modify)
  updatedAt: customTimestamptz("_updated_at", { precision: 3 }).notNull().default(sql`CURRENT_TIMESTAMP`),
  // System field: Updater (auto-filled, do not modify)
  updatedBy: userProfile("_updated_by").default(sql`CASE
    WHEN (current_setting('app.user_id'::text, true) = ''::text) THEN NULL`),
}, (table) => [
  uniqueIndex("uq_clarifications_id_proj").on(table.id, table.projectId),
  index("idx_clar_inv").on(table.invitationId, table.status),
  uniqueIndex("uq_clarifications_id_inv").on(table.id, table.invitationId),
  // Complex index: CREATE INDEX ix_procurement_issue ON clarifications USING btree (invitation_id, ((review_context ->> 'proposalId'::text)), ((review_context ->> 'issueKey'::text))),
  foreignKey({
    columns: [table.invitationId, table.projectId],
    foreignColumns: [rfqInvitations.id, rfqInvitations.projectId],
    name: "fk_clarifications_inv",
  }).onDelete("cascade"),
  foreignKey({
    columns: [table.projectId, table.sourceDocumentId],
    foreignColumns: [documents.id, documents.projectId],
    name: "fk_clarifications_doc",
  }).onDelete("restrict"),
]);

export const quoteLineItems = pgTable("quote_line_items", {
  id: uuid("id").primaryKey().defaultRandom(),
  projectId: uuid("project_id").notNull(),
  proposalVersionId: uuid("proposal_version_id").notNull(),
  quoteLineId: uuid("quote_line_id").notNull(),
  projectItemId: uuid("project_item_id").notNull(),
  coverageRole: varchar("coverage_role", { length: 24 }).notNull().default('supply_primary'),
  offeredQtyRaw: text("offered_qty_raw"),
  offeredQtyNum: numeric("offered_qty_num"),
  offeredUnit: varchar("offered_unit", { length: 48 }),
  // System field: Creation time (auto-filled, do not modify)
  createdAt: customTimestamptz("_created_at", { precision: 3 }).notNull().default(sql`CURRENT_TIMESTAMP`),
  // System field: Creator (auto-filled, do not modify)
  createdBy: userProfile("_created_by").default(sql`CASE
    WHEN (current_setting('app.user_id'::text, true) = ''::text) THEN NULL`),
  // System field: Update time (auto-filled, do not modify)
  updatedAt: customTimestamptz("_updated_at", { precision: 3 }).notNull().default(sql`CURRENT_TIMESTAMP`),
  // System field: Updater (auto-filled, do not modify)
  updatedBy: userProfile("_updated_by").default(sql`CASE
    WHEN (current_setting('app.user_id'::text, true) = ''::text) THEN NULL`),
}, (table) => [
  uniqueIndex("uq_qli_line_item").on(table.quoteLineId, table.projectItemId),
  index("idx_qli_item").on(table.projectItemId),
  index("idx_quote_line_items_ver").on(table.proposalVersionId),
  foreignKey({
    columns: [table.proposalVersionId, table.quoteLineId],
    foreignColumns: [quoteLines.id, quoteLines.proposalVersionId],
    name: "fk_qli_line_ver",
  }).onDelete("cascade"),
  foreignKey({
    columns: [table.projectId, table.quoteLineId],
    foreignColumns: [quoteLines.id, quoteLines.projectId],
    name: "fk_qli_line_proj",
  }).onDelete("cascade"),
  foreignKey({
    columns: [table.projectId, table.projectItemId],
    foreignColumns: [projectItems.id, projectItems.projectId],
    name: "fk_qli_item_proj",
  }).onDelete("restrict"),
]);

export const quoteLines = pgTable("quote_lines", {
  id: uuid("id").primaryKey().defaultRandom(),
  projectId: uuid("project_id").notNull(),
  proposalVersionId: uuid("proposal_version_id").notNull(),
  lineNo: integer("line_no").notNull(),
  responseType: varchar("response_type", { length: 24 }).notNull(),
  pricingRole: varchar("pricing_role", { length: 24 }).notNull(),
  bundleBreakable: varchar("bundle_breakable", { length: 16 }).notNull().default('unknown'),
  includedInQuoteLineId: uuid("included_in_quote_line_id"),
  supplierItemName: varchar("supplier_item_name", { length: 240 }).notNull(),
  supplierSpecText: text("supplier_spec_text"),
  quantityRaw: text("quantity_raw"),
  quantityNum: numeric("quantity_num"),
  unit: varchar("unit", { length: 48 }),
  unitPriceDecimal: numeric("unit_price_decimal"),
  supplierLineTotalMinor: bigint("supplier_line_total_minor", { mode: 'number' }),
  computedLineTotalMinor: bigint("computed_line_total_minor", { mode: 'number' }),
  sourceDocumentId: uuid("source_document_id"),
  sourcePageRef: varchar("source_page_ref", { length: 80 }),
  techNote: text("tech_note"),
  deviationNote: text("deviation_note"),
  conditionNote: text("condition_note"),
  deviationLevel: varchar("deviation_level", { length: 24 }).notNull().default('normal'),
  feeBindingMode: varchar("fee_binding_mode", { length: 24 }).notNull().default('independent'),
  requiredWithQuoteLineId: uuid("required_with_quote_line_id"),
  supplierRequirements: jsonb("supplier_requirements"),
  // System field: Creation time (auto-filled, do not modify)
  createdAt: customTimestamptz("_created_at", { precision: 3 }).notNull().default(sql`CURRENT_TIMESTAMP`),
  // System field: Creator (auto-filled, do not modify)
  createdBy: userProfile("_created_by").default(sql`CASE
    WHEN (current_setting('app.user_id'::text, true) = ''::text) THEN NULL`),
  // System field: Update time (auto-filled, do not modify)
  updatedAt: customTimestamptz("_updated_at", { precision: 3 }).notNull().default(sql`CURRENT_TIMESTAMP`),
  // System field: Updater (auto-filled, do not modify)
  updatedBy: userProfile("_updated_by").default(sql`CASE
    WHEN (current_setting('app.user_id'::text, true) = ''::text) THEN NULL`),
}, (table) => [
  uniqueIndex("uq_quote_lines_ver_no").on(table.proposalVersionId, table.lineNo),
  uniqueIndex("uq_quote_lines_id_ver").on(table.id, table.proposalVersionId),
  uniqueIndex("uq_quote_lines_id_proj").on(table.id, table.projectId),
  index("idx_quote_lines_ver").on(table.proposalVersionId, table.lineNo),
  foreignKey({
    columns: [table.proposalVersionId, table.requiredWithQuoteLineId],
    foreignColumns: [table.id, table.proposalVersionId],
    name: "fk_quote_lines_required_with",
  }).onDelete("restrict"),
  foreignKey({
    columns: [table.projectId, table.proposalVersionId],
    foreignColumns: [proposalVersions.id, proposalVersions.projectId],
    name: "fk_quote_lines_ver",
  }).onDelete("cascade"),
  foreignKey({
    columns: [table.includedInQuoteLineId, table.proposalVersionId],
    foreignColumns: [table.id, table.proposalVersionId],
    name: "fk_quote_lines_included_in",
  }).onDelete("restrict"),
  foreignKey({
    columns: [table.projectId, table.sourceDocumentId],
    foreignColumns: [documents.id, documents.projectId],
    name: "fk_quote_lines_doc",
  }).onDelete("restrict"),
]);

export const proposalVersions = pgTable("proposal_versions", {
  id: uuid("id").primaryKey().defaultRandom(),
  projectId: uuid("project_id").notNull(),
  invitationId: uuid("invitation_id").notNull(),
  proposalId: uuid("proposal_id").notNull(),
  supplierVersionNo: integer("supplier_version_no").notNull(),
  entryRevision: integer("entry_revision").notNull().default(1),
  recordChangeReason: varchar("record_change_reason", { length: 32 }).notNull().default('initial_entry'),
  recordChangeNote: text("record_change_note"),
  supplierDocNo: varchar("supplier_doc_no", { length: 120 }),
  triggerType: varchar("trigger_type", { length: 32 }).notNull().default('initial_quote'),
  basedOnScopeCorrespondenceId: uuid("based_on_scope_correspondence_id"),
  primaryCorrespondenceId: uuid("primary_correspondence_id"),
  quoteDate: varchar("quote_date", { length: 32 }),
  validUntil: varchar("valid_until", { length: 32 }),
  deliveryTerms: text("delivery_terms"),
  currency: varchar("currency", { length: 16 }).notNull().default('CNY'),
  minorUnit: smallint("minor_unit").notNull().default(2),
  coverTotalMinor: bigint("cover_total_minor", { mode: 'number' }),
  taxMode: varchar("tax_mode", { length: 24 }).notNull().default('unknown'),
  taxRate: numeric("tax_rate"),
  commercialTermsJson: jsonb("commercial_terms_json").notNull().default('{}'),
  commercialConditionsJson: jsonb("commercial_conditions_json").notNull().default('[]'),
  notes: text("notes"),
  idempotencyKey: varchar("idempotency_key", { length: 128 }),
  payloadHash: varchar("payload_hash", { length: 64 }),
  requestId: uuid("request_id"),
  previousVersionId: uuid("previous_version_id"),
  acceptedItemRevisionsJson: jsonb("accepted_item_revisions_json").notNull().default('{}'),
  // System field: Creation time (auto-filled, do not modify)
  createdAt: customTimestamptz("_created_at", { precision: 3 }).notNull().default(sql`CURRENT_TIMESTAMP`),
  // System field: Creator (auto-filled, do not modify)
  createdBy: userProfile("_created_by").default(sql`CASE
    WHEN (current_setting('app.user_id'::text, true) = ''::text) THEN NULL`),
  // System field: Update time (auto-filled, do not modify)
  updatedAt: customTimestamptz("_updated_at", { precision: 3 }).notNull().default(sql`CURRENT_TIMESTAMP`),
  // System field: Updater (auto-filled, do not modify)
  updatedBy: userProfile("_updated_by").default(sql`CASE
    WHEN (current_setting('app.user_id'::text, true) = ''::text) THEN NULL`),
}, (table) => [
  uniqueIndex("uq_prop_ver_dual_no").on(table.proposalId, table.supplierVersionNo, table.entryRevision),
  uniqueIndex("uq_prop_ver_id_proj").on(table.id, table.projectId),
  uniqueIndex("uq_prop_ver_id_prop").on(table.id, table.proposalId),
  uniqueIndex("uq_prop_ver_idem").on(table.proposalId, table.idempotencyKey),
  index("idx_prop_ver_prop").on(table.proposalId, table.supplierVersionNo, table.entryRevision),
  uniqueIndex("uq_prop_ver_id_inv").on(table.id, table.invitationId),
  uniqueIndex("uq_supplier_update_publication").on(table.proposalId, table.primaryCorrespondenceId),
  index("ix_version_receipt").on(table.primaryCorrespondenceId),
  foreignKey({
    columns: [table.previousVersionId, table.proposalId],
    foreignColumns: [table.id, table.proposalId],
    name: "fk_version_previous",
  }),
  foreignKey({
    columns: [table.invitationId, table.proposalId],
    foreignColumns: [supplierProposals.id, supplierProposals.invitationId],
    name: "fk_prop_ver_prop_inv",
  }).onDelete("cascade"),
  foreignKey({
    columns: [table.projectId, table.proposalId],
    foreignColumns: [supplierProposals.id, supplierProposals.projectId],
    name: "fk_prop_ver_prop_proj",
  }).onDelete("cascade"),
  foreignKey({
    columns: [table.basedOnScopeCorrespondenceId, table.invitationId],
    foreignColumns: [correspondence.id, correspondence.invitationId],
    name: "fk_prop_ver_scope_corr",
  }).onDelete("restrict"),
  foreignKey({
    columns: [table.invitationId, table.primaryCorrespondenceId],
    foreignColumns: [correspondence.id, correspondence.invitationId],
    name: "fk_prop_ver_primary_corr",
  }).onDelete("set null"),
]);

export const supplierProposals = pgTable("supplier_proposals", {
  id: uuid("id").primaryKey().defaultRandom(),
  projectId: uuid("project_id").notNull(),
  invitationId: uuid("invitation_id").notNull(),
  proposalCode: varchar("proposal_code", { length: 32 }).notNull(),
  title: varchar("title", { length: 200 }).notNull(),
  description: text("description"),
  supersedesProposalId: uuid("supersedes_proposal_id"),
  latestVersionId: uuid("latest_version_id"),
  draftPayloadJson: jsonb("draft_payload_json"),
  status: varchar("status", { length: 24 }).notNull().default('active'),
  lockVersion: integer("lock_version").notNull().default(1),
  // System field: Creation time (auto-filled, do not modify)
  createdAt: customTimestamptz("_created_at", { precision: 3 }).notNull().default(sql`CURRENT_TIMESTAMP`),
  // System field: Creator (auto-filled, do not modify)
  createdBy: userProfile("_created_by").default(sql`CASE
    WHEN (current_setting('app.user_id'::text, true) = ''::text) THEN NULL`),
  // System field: Update time (auto-filled, do not modify)
  updatedAt: customTimestamptz("_updated_at", { precision: 3 }).notNull().default(sql`CURRENT_TIMESTAMP`),
  // System field: Updater (auto-filled, do not modify)
  updatedBy: userProfile("_updated_by").default(sql`CASE
    WHEN (current_setting('app.user_id'::text, true) = ''::text) THEN NULL`),
}, (table): import("drizzle-orm/pg-core").PgTableExtraConfigValue[] => [
  uniqueIndex("uq_proposals_inv_code").on(table.invitationId, table.proposalCode),
  uniqueIndex("uq_proposals_id_proj").on(table.id, table.projectId),
  uniqueIndex("uq_proposals_id_inv").on(table.id, table.invitationId),
  index("idx_proposals_inv").on(table.invitationId),
  foreignKey({
    columns: [table.invitationId, table.projectId],
    foreignColumns: [rfqInvitations.id, rfqInvitations.projectId],
    name: "fk_proposals_inv",
  }).onDelete("cascade"),
  foreignKey({
    columns: [table.invitationId, table.supersedesProposalId],
    foreignColumns: [table.id, table.invitationId],
    name: "fk_proposals_supersedes",
  }).onDelete("set null"),
  foreignKey({
    columns: [table.id, table.latestVersionId],
    foreignColumns: [proposalVersions.id, proposalVersions.proposalId],
    name: "fk_proposals_latest_ver",
  }).onDelete("set null"),
]);

export const documents = pgTable("documents", {
  id: uuid("id").primaryKey().defaultRandom(),
  projectId: uuid("project_id"),
  supplierId: uuid("supplier_id"),
  fileName: varchar("file_name", { length: 260 }).notNull(),
  fileExt: varchar("file_ext", { length: 32 }),
  fileSize: bigint("file_size", { mode: 'number' }),
  storageType: varchar("storage_type", { length: 24 }).notNull().default('dataloom'),
  bucketId: varchar("bucket_id", { length: 120 }),
  storagePath: text("storage_path"),
  fileUrl: text("file_url"),
  containsPrice: boolean("contains_price").notNull().default(false),
  contentSha256: varchar("content_sha256", { length: 64 }),
  uploadRequestId: varchar("upload_request_id", { length: 128 }),
  uploadedBy: varchar("uploaded_by", { length: 128 }),
  uploadedByName: varchar("uploaded_by_name", { length: 120 }),
  notes: text("notes"),
  docScope: varchar("doc_scope", { length: 32 }).notNull().default('project'),
  validUntil: varchar("valid_until", { length: 32 }),
  // System field: Creation time (auto-filled, do not modify)
  createdAt: customTimestamptz("_created_at", { precision: 3 }).notNull().default(sql`CURRENT_TIMESTAMP`),
  // System field: Creator (auto-filled, do not modify)
  createdBy: userProfile("_created_by").default(sql`CASE
    WHEN (current_setting('app.user_id'::text, true) = ''::text) THEN NULL`),
  // System field: Update time (auto-filled, do not modify)
  updatedAt: customTimestamptz("_updated_at", { precision: 3 }).notNull().default(sql`CURRENT_TIMESTAMP`),
  // System field: Updater (auto-filled, do not modify)
  updatedBy: userProfile("_updated_by").default(sql`CASE
    WHEN (current_setting('app.user_id'::text, true) = ''::text) THEN NULL`),
}, (table) => [
  uniqueIndex("uq_documents_id_proj").on(table.id, table.projectId),
  uniqueIndex("uq_documents_upload_req").on(table.projectId, table.uploadRequestId),
  index("idx_documents_sup_qual").on(table.supplierId, table.docScope),
  uniqueIndex("uq_documents_sup_qual_upload_req").on(table.supplierId, table.uploadRequestId),
  foreignKey({
    columns: [table.projectId],
    foreignColumns: [projects.id],
    name: "documents_project_id_fkey",
  }).onDelete("cascade"),
  foreignKey({
    columns: [table.supplierId],
    foreignColumns: [suppliers.id],
    name: "documents_supplier_id_fkey",
  }).onDelete("set null"),
]);

export const scopeItems = pgTable("scope_items", {
  id: uuid("id").primaryKey().defaultRandom(),
  projectId: uuid("project_id").notNull(),
  invitationId: uuid("invitation_id").notNull(),
  correspondenceId: uuid("correspondence_id").notNull(),
  projectItemId: uuid("project_item_id").notNull(),
  itemRequirementRevisionId: uuid("item_requirement_revision_id").notNull(),
  sourcePackageId: uuid("source_package_id"),
  sourcePackageName: varchar("source_package_name", { length: 160 }),
  changeKind: varchar("change_kind", { length: 24 }).notNull(),
  inquiryQuantity: text("inquiry_quantity"),
  snapshotItemCode: varchar("snapshot_item_code", { length: 64 }),
  snapshotParentId: uuid("snapshot_parent_id"),
  snapshotSortOrder: integer("snapshot_sort_order"),
  // System field: Creation time (auto-filled, do not modify)
  createdAt: customTimestamptz("_created_at", { precision: 3 }).notNull().default(sql`CURRENT_TIMESTAMP`),
  // System field: Creator (auto-filled, do not modify)
  createdBy: userProfile("_created_by").default(sql`CASE
    WHEN (current_setting('app.user_id'::text, true) = ''::text) THEN NULL`),
  // System field: Update time (auto-filled, do not modify)
  updatedAt: customTimestamptz("_updated_at", { precision: 3 }).notNull().default(sql`CURRENT_TIMESTAMP`),
  // System field: Updater (auto-filled, do not modify)
  updatedBy: userProfile("_updated_by").default(sql`CASE
    WHEN (current_setting('app.user_id'::text, true) = ''::text) THEN NULL`),
}, (table) => [
  uniqueIndex("uq_scope_items_corr_item").on(table.correspondenceId, table.projectItemId),
  index("idx_scope_items_corr").on(table.correspondenceId),
  index("idx_scope_items_item").on(table.projectItemId),
  index("idx_scope_items_inv_corr").on(table.invitationId, table.correspondenceId),
  foreignKey({
    columns: [table.correspondenceId, table.invitationId],
    foreignColumns: [correspondence.id, correspondence.invitationId],
    name: "fk_scope_items_corr_inv",
  }).onDelete("cascade"),
  foreignKey({
    columns: [table.correspondenceId, table.projectId],
    foreignColumns: [correspondence.id, correspondence.projectId],
    name: "fk_scope_items_corr_proj",
  }).onDelete("cascade"),
  foreignKey({
    columns: [table.itemRequirementRevisionId, table.projectItemId],
    foreignColumns: [itemRequirementRevisions.id, itemRequirementRevisions.projectItemId],
    name: "fk_scope_items_rev",
  }).onDelete("restrict"),
  foreignKey({
    columns: [table.projectId, table.projectItemId],
    foreignColumns: [projectItems.id, projectItems.projectId],
    name: "fk_scope_items_item_proj",
  }).onDelete("restrict"),
]);

export const correspondence = pgTable("correspondence", {
  id: uuid("id").primaryKey().defaultRandom(),
  projectId: uuid("project_id").notNull(),
  invitationId: uuid("invitation_id").notNull().unique(),
  direction: varchar("direction", { length: 16 }).notNull(),
  eventType: varchar("event_type", { length: 32 }).notNull(),
  deliveryStatus: varchar("delivery_status", { length: 24 }).notNull(),
  prevScopeCorrespondenceId: uuid("prev_scope_correspondence_id"),
  pendingScopePayloadJson: jsonb("pending_scope_payload_json"),
  occurredAt: customTimestamptz("occurred_at", { precision: 3 }),
  channel: varchar("channel", { length: 32 }).default('wechat'),
  actorName: varchar("actor_name", { length: 120 }),
  summary: text("summary").notNull(),
  detailNote: text("detail_note"),
  idempotencyKey: varchar("idempotency_key", { length: 128 }),
  payloadHash: varchar("payload_hash", { length: 64 }),
  requestId: uuid("request_id"),
  supplementTo: uuid("supplement_to"),
  evaluationBasis: text("evaluation_basis"),
  targetProposalId: uuid("target_proposal_id"),
  basedOnScopeId: uuid("based_on_scope_id"),
  cancelledAt: customTimestamptz("cancelled_at", { precision: 6 }),
  cancelledBy: text("cancelled_by"),
  cancelReason: text("cancel_reason"),
  // System field: Creation time (auto-filled, do not modify)
  createdAt: customTimestamptz("_created_at", { precision: 3 }).notNull().default(sql`CURRENT_TIMESTAMP`),
  // System field: Creator (auto-filled, do not modify)
  createdBy: userProfile("_created_by").default(sql`CASE
    WHEN (current_setting('app.user_id'::text, true) = ''::text) THEN NULL`),
  // System field: Update time (auto-filled, do not modify)
  updatedAt: customTimestamptz("_updated_at", { precision: 3 }).notNull().default(sql`CURRENT_TIMESTAMP`),
  // System field: Updater (auto-filled, do not modify)
  updatedBy: userProfile("_updated_by").default(sql`CASE
    WHEN (current_setting('app.user_id'::text, true) = ''::text) THEN NULL`),
}, (table): import("drizzle-orm/pg-core").PgTableExtraConfigValue[] => [
  uniqueIndex("uq_corr_id_inv").on(table.id, table.invitationId),
  uniqueIndex("uq_corr_id_proj").on(table.id, table.projectId),
  uniqueIndex("uq_corr_single_initial_scope").on(table.invitationId),
  uniqueIndex("uq_corr_single_next_scope").on(table.invitationId, table.prevScopeCorrespondenceId),
  uniqueIndex("uq_corr_idem").on(table.invitationId, table.idempotencyKey),
  index("idx_corr_inv_time").on(table.invitationId, table.occurredAt, table.createdAt),
  index("ix_correspondence_request").on(table.invitationId, table.requestId),
  index("ix_update_proposal").on(table.targetProposalId),
  index("ix_corr_supplements").on(table.invitationId, table.supplementTo),
  foreignKey({
    columns: [table.invitationId, table.targetProposalId],
    foreignColumns: [supplierProposals.id, supplierProposals.invitationId],
    name: "fk_corr_target_proposal",
  }),
  foreignKey({
    columns: [table.basedOnScopeId, table.invitationId],
    foreignColumns: [table.id, table.invitationId],
    name: "fk_corr_basis",
  }),
  foreignKey({
    columns: [table.invitationId, table.projectId],
    foreignColumns: [rfqInvitations.id, rfqInvitations.projectId],
    name: "fk_corr_inv",
  }).onDelete("cascade"),
  foreignKey({
    columns: [table.invitationId, table.prevScopeCorrespondenceId],
    foreignColumns: [table.id, table.invitationId],
    name: "fk_corr_prev_scope",
  }).onDelete("restrict"),
]);

export const rfqInvitations = pgTable("rfq_invitations", {
  id: uuid("id").primaryKey().defaultRandom(),
  projectId: uuid("project_id").notNull(),
  roundId: uuid("round_id").notNull(),
  supplierId: uuid("supplier_id").notNull(),
  ownerUserId: varchar("owner_user_id", { length: 128 }),
  ownerName: varchar("owner_name", { length: 120 }),
  dueDate: varchar("due_date", { length: 32 }),
  status: varchar("status", { length: 32 }).notNull().default('draft'),
  currentScopeCorrespondenceId: uuid("current_scope_correspondence_id"),
  nextActionNote: text("next_action_note"),
  nextActionOwner: varchar("next_action_owner", { length: 120 }),
  lockVersion: integer("lock_version").notNull().default(1),
  predecessorInvitationId: uuid("predecessor_invitation_id").unique(),
  copiedFromScopeId: uuid("copied_from_scope_id"),
  // System field: Creation time (auto-filled, do not modify)
  createdAt: customTimestamptz("_created_at", { precision: 3 }).notNull().default(sql`CURRENT_TIMESTAMP`),
  // System field: Creator (auto-filled, do not modify)
  createdBy: userProfile("_created_by").default(sql`CASE
    WHEN (current_setting('app.user_id'::text, true) = ''::text) THEN NULL`),
  // System field: Update time (auto-filled, do not modify)
  updatedAt: customTimestamptz("_updated_at", { precision: 3 }).notNull().default(sql`CURRENT_TIMESTAMP`),
  // System field: Updater (auto-filled, do not modify)
  updatedBy: userProfile("_updated_by").default(sql`CASE
    WHEN (current_setting('app.user_id'::text, true) = ''::text) THEN NULL`),
}, (table) => [
  uniqueIndex("uq_rfq_inv_round_sup").on(table.roundId, table.supplierId),
  uniqueIndex("uq_rfq_inv_id_proj").on(table.id, table.projectId),
  index("idx_rfq_inv_proj").on(table.projectId, table.roundId),
  index("idx_rfq_inv_sup").on(table.supplierId),
  uniqueIndex("uq_rfq_inv_predecessor").on(table.predecessorInvitationId),
  foreignKey({
    columns: [table.projectId, table.supplierId],
    foreignColumns: [projectSuppliers.projectId, projectSuppliers.supplierId],
    name: "fk_rfq_inv_proj_sup",
  }).onDelete("restrict"),
  foreignKey({
    columns: [table.predecessorInvitationId, table.projectId],
    foreignColumns: [table.id, table.projectId],
    name: "fk_rfq_inv_pred",
  }).onDelete("restrict"),
  foreignKey({
    columns: [table.copiedFromScopeId, table.projectId],
    foreignColumns: [correspondence.id, correspondence.projectId],
    name: "fk_rfq_inv_copied_scope",
  }).onDelete("restrict"),
  foreignKey({
    columns: [table.supplierId],
    foreignColumns: [suppliers.id],
    name: "rfq_invitations_supplier_id_fkey",
  }).onDelete("restrict"),
  foreignKey({
    columns: [table.projectId, table.roundId],
    foreignColumns: [rfqRounds.id, rfqRounds.projectId],
    name: "fk_rfq_inv_round",
  }).onDelete("cascade"),
  foreignKey({
    columns: [table.currentScopeCorrespondenceId, table.id],
    foreignColumns: [correspondence.id, correspondence.invitationId],
    name: "fk_rfq_inv_current_scope",
  }).onDelete("restrict"),
]);

export const rfqRounds = pgTable("rfq_rounds", {
  id: uuid("id").primaryKey().defaultRandom(),
  projectId: uuid("project_id").notNull(),
  eventKey: varchar("event_key", { length: 80 }).notNull(),
  title: varchar("title", { length: 200 }).notNull(),
  roundNo: integer("round_no").notNull().default(1),
  sourcePackageId: uuid("source_package_id"),
  status: varchar("status", { length: 24 }).notNull().default('active'),
  notes: text("notes"),
  // System field: Creation time (auto-filled, do not modify)
  createdAt: customTimestamptz("_created_at", { precision: 3 }).notNull().default(sql`CURRENT_TIMESTAMP`),
  // System field: Creator (auto-filled, do not modify)
  createdBy: userProfile("_created_by").default(sql`CASE
    WHEN (current_setting('app.user_id'::text, true) = ''::text) THEN NULL`),
  // System field: Update time (auto-filled, do not modify)
  updatedAt: customTimestamptz("_updated_at", { precision: 3 }).notNull().default(sql`CURRENT_TIMESTAMP`),
  // System field: Updater (auto-filled, do not modify)
  updatedBy: userProfile("_updated_by").default(sql`CASE
    WHEN (current_setting('app.user_id'::text, true) = ''::text) THEN NULL`),
}, (table) => [
  uniqueIndex("uq_rfq_rounds_event_no").on(table.projectId, table.eventKey, table.roundNo),
  uniqueIndex("uq_rfq_rounds_id_proj").on(table.id, table.projectId),
  index("idx_rfq_rounds_proj").on(table.projectId, table.eventKey, table.roundNo),
  foreignKey({
    columns: [table.projectId],
    foreignColumns: [projects.id],
    name: "rfq_rounds_project_id_fkey",
  }).onDelete("cascade"),
  foreignKey({
    columns: [table.projectId, table.sourcePackageId],
    foreignColumns: [packages.id, packages.projectId],
    name: "fk_rfq_rounds_src_pkg",
  }).onDelete("set null"),
]);

export const packageItems = pgTable("package_items", {
  id: uuid("id").primaryKey().defaultRandom(),
  projectId: uuid("project_id").notNull(),
  planId: uuid("plan_id").notNull(),
  packageId: uuid("package_id").notNull(),
  projectItemId: uuid("project_item_id").notNull(),
  sortOrder: integer("sort_order").notNull().default(0),
  // System field: Creation time (auto-filled, do not modify)
  createdAt: customTimestamptz("_created_at", { precision: 3 }).notNull().default(sql`CURRENT_TIMESTAMP`),
  // System field: Creator (auto-filled, do not modify)
  createdBy: userProfile("_created_by").default(sql`CASE
    WHEN (current_setting('app.user_id'::text, true) = ''::text) THEN NULL`),
  // System field: Update time (auto-filled, do not modify)
  updatedAt: customTimestamptz("_updated_at", { precision: 3 }).notNull().default(sql`CURRENT_TIMESTAMP`),
  // System field: Updater (auto-filled, do not modify)
  updatedBy: userProfile("_updated_by").default(sql`CASE
    WHEN (current_setting('app.user_id'::text, true) = ''::text) THEN NULL`),
}, (table) => [
  uniqueIndex("uq_package_items_plan_item").on(table.planId, table.projectItemId),
  index("idx_package_items_pkg").on(table.packageId, table.sortOrder),
  foreignKey({
    columns: [table.packageId, table.planId],
    foreignColumns: [packages.id, packages.planId],
    name: "fk_package_items_pkg_plan",
  }).onDelete("cascade"),
  foreignKey({
    columns: [table.packageId, table.projectId],
    foreignColumns: [packages.id, packages.projectId],
    name: "fk_package_items_pkg_proj",
  }).onDelete("cascade"),
  foreignKey({
    columns: [table.projectId, table.projectItemId],
    foreignColumns: [projectItems.id, projectItems.projectId],
    name: "fk_package_items_item_proj",
  }).onDelete("restrict"),
]);

export const packages = pgTable("packages", {
  id: uuid("id").primaryKey().defaultRandom(),
  projectId: uuid("project_id").notNull(),
  planId: uuid("plan_id").notNull(),
  code: varchar("code", { length: 64 }).notNull(),
  name: varchar("name", { length: 160 }).notNull(),
  ownerUserId: varchar("owner_user_id", { length: 128 }),
  ownerName: varchar("owner_name", { length: 120 }),
  targetDueDate: varchar("target_due_date", { length: 32 }),
  notes: text("notes"),
  sortOrder: integer("sort_order").notNull().default(0),
  // System field: Creation time (auto-filled, do not modify)
  createdAt: customTimestamptz("_created_at", { precision: 3 }).notNull().default(sql`CURRENT_TIMESTAMP`),
  // System field: Creator (auto-filled, do not modify)
  createdBy: userProfile("_created_by").default(sql`CASE
    WHEN (current_setting('app.user_id'::text, true) = ''::text) THEN NULL`),
  // System field: Update time (auto-filled, do not modify)
  updatedAt: customTimestamptz("_updated_at", { precision: 3 }).notNull().default(sql`CURRENT_TIMESTAMP`),
  // System field: Updater (auto-filled, do not modify)
  updatedBy: userProfile("_updated_by").default(sql`CASE
    WHEN (current_setting('app.user_id'::text, true) = ''::text) THEN NULL`),
}, (table) => [
  uniqueIndex("uq_packages_plan_code").on(table.planId, table.code),
  uniqueIndex("uq_packages_id_plan").on(table.id, table.planId),
  uniqueIndex("uq_packages_id_proj").on(table.id, table.projectId),
  index("idx_packages_plan").on(table.planId, table.sortOrder),
  foreignKey({
    columns: [table.planId, table.projectId],
    foreignColumns: [packagePlans.id, packagePlans.projectId],
    name: "fk_packages_plan",
  }).onDelete("cascade"),
]);

export const packagePlans = pgTable("package_plans", {
  id: uuid("id").primaryKey().defaultRandom(),
  projectId: uuid("project_id").notNull(),
  name: varchar("name", { length: 160 }).notNull(),
  description: text("description"),
  isDefault: boolean("is_default").notNull().default(false),
  status: varchar("status", { length: 24 }).notNull().default('active'),
  // System field: Creation time (auto-filled, do not modify)
  createdAt: customTimestamptz("_created_at", { precision: 3 }).notNull().default(sql`CURRENT_TIMESTAMP`),
  // System field: Creator (auto-filled, do not modify)
  createdBy: userProfile("_created_by").default(sql`CASE
    WHEN (current_setting('app.user_id'::text, true) = ''::text) THEN NULL`),
  // System field: Update time (auto-filled, do not modify)
  updatedAt: customTimestamptz("_updated_at", { precision: 3 }).notNull().default(sql`CURRENT_TIMESTAMP`),
  // System field: Updater (auto-filled, do not modify)
  updatedBy: userProfile("_updated_by").default(sql`CASE
    WHEN (current_setting('app.user_id'::text, true) = ''::text) THEN NULL`),
}, (table) => [
  uniqueIndex("uq_package_plans_id_proj").on(table.id, table.projectId),
  uniqueIndex("uq_package_plans_name").on(table.projectId, table.name),
  foreignKey({
    columns: [table.projectId],
    foreignColumns: [projects.id],
    name: "package_plans_project_id_fkey",
  }).onDelete("cascade"),
]);

export const itemRequirementRevisions = pgTable("item_requirement_revisions", {
  id: uuid("id").primaryKey().defaultRandom(),
  projectId: uuid("project_id").notNull(),
  projectItemId: uuid("project_item_id").notNull(),
  revisionNo: integer("revision_no").notNull(),
  name: varchar("name", { length: 240 }).notNull(),
  quantityRaw: text("quantity_raw"),
  quantityNum: numeric("quantity_num"),
  unit: varchar("unit", { length: 48 }),
  specsJson: jsonb("specs_json").notNull().default('[]'),
  operatingConditions: text("operating_conditions"),
  sourceNote: text("source_note"),
  changeReason: text("change_reason"),
  idempotencyKey: varchar("idempotency_key", { length: 128 }),
  payloadHash: varchar("payload_hash", { length: 64 }),
  modelSpec: varchar("model_spec", { length: 240 }),
  // System field: Creation time (auto-filled, do not modify)
  createdAt: customTimestamptz("_created_at", { precision: 3 }).notNull().default(sql`CURRENT_TIMESTAMP`),
  // System field: Creator (auto-filled, do not modify)
  createdBy: userProfile("_created_by").default(sql`CASE
    WHEN (current_setting('app.user_id'::text, true) = ''::text) THEN NULL`),
  // System field: Update time (auto-filled, do not modify)
  updatedAt: customTimestamptz("_updated_at", { precision: 3 }).notNull().default(sql`CURRENT_TIMESTAMP`),
  // System field: Updater (auto-filled, do not modify)
  updatedBy: userProfile("_updated_by").default(sql`CASE
    WHEN (current_setting('app.user_id'::text, true) = ''::text) THEN NULL`),
}, (table): import("drizzle-orm/pg-core").PgTableExtraConfigValue[] => [
  uniqueIndex("uq_item_rev_no").on(table.projectItemId, table.revisionNo),
  uniqueIndex("uq_item_rev_id_item").on(table.id, table.projectItemId),
  uniqueIndex("uq_item_rev_id_proj").on(table.id, table.projectId),
  uniqueIndex("uq_item_rev_idem").on(table.projectItemId, table.idempotencyKey),
  index("idx_item_revs_item").on(table.projectItemId, table.revisionNo),
  foreignKey({
    columns: [table.projectId, table.projectItemId],
    foreignColumns: [projectItems.id, projectItems.projectId],
    name: "fk_item_rev_item",
  }).onDelete("cascade"),
]);

export const projectItems = pgTable("project_items", {
  id: uuid("id").primaryKey().defaultRandom(),
  projectId: uuid("project_id").notNull(),
  parentId: uuid("parent_id"),
  itemCode: varchar("item_code", { length: 80 }).notNull(),
  itemKind: varchar("item_kind", { length: 16 }).notNull().default('demand'),
  categoryPath: varchar("category_path", { length: 240 }),
  tagsJson: jsonb("tags_json").notNull().default('[]'),
  sortOrder: integer("sort_order").notNull().default(0),
  status: varchar("status", { length: 24 }).notNull().default('active'),
  currentRevisionId: uuid("current_revision_id"),
  lockVersion: integer("lock_version").notNull().default(1),
  assemblyGroup: varchar("assembly_group", { length: 120 }),
  itemRole: varchar("item_role", { length: 16 }).notNull().default('main'),
  // System field: Creation time (auto-filled, do not modify)
  createdAt: customTimestamptz("_created_at", { precision: 3 }).notNull().default(sql`CURRENT_TIMESTAMP`),
  // System field: Creator (auto-filled, do not modify)
  createdBy: userProfile("_created_by").default(sql`CASE
    WHEN (current_setting('app.user_id'::text, true) = ''::text) THEN NULL`),
  // System field: Update time (auto-filled, do not modify)
  updatedAt: customTimestamptz("_updated_at", { precision: 3 }).notNull().default(sql`CURRENT_TIMESTAMP`),
  // System field: Updater (auto-filled, do not modify)
  updatedBy: userProfile("_updated_by").default(sql`CASE
    WHEN (current_setting('app.user_id'::text, true) = ''::text) THEN NULL`),
}, (table) => [
  uniqueIndex("uq_project_items_code").on(table.projectId, table.itemCode),
  uniqueIndex("uq_project_items_id_proj").on(table.id, table.projectId),
  index("idx_project_items_proj_sort").on(table.projectId, table.sortOrder),
  index("idx_project_items_proj_assembly_group").on(table.projectId, table.assemblyGroup),
  foreignKey({
    columns: [table.projectId],
    foreignColumns: [projects.id],
    name: "project_items_project_id_fkey",
  }).onDelete("cascade"),
  foreignKey({
    columns: [table.parentId, table.projectId],
    foreignColumns: [table.id, table.projectId],
    name: "fk_project_items_parent",
  }).onDelete("restrict"),
  foreignKey({
    columns: [table.currentRevisionId, table.id],
    foreignColumns: [itemRequirementRevisions.id, itemRequirementRevisions.projectItemId],
    name: "fk_project_items_current_rev",
  }).onDelete("restrict"),
]);

export const suppliers = pgTable("suppliers", {
  id: uuid("id").primaryKey().defaultRandom(),
  code: varchar("code", { length: 64 }).notNull().unique(),
  name: varchar("name", { length: 200 }).notNull(),
  shortName: varchar("short_name", { length: 100 }),
  contactsJson: jsonb("contacts_json").notNull().default('[]'),
  capabilitiesJson: jsonb("capabilities_json").notNull().default('[]'),
  notes: text("notes"),
  status: varchar("status", { length: 24 }).notNull().default('active'),
  lockVersion: integer("lock_version").notNull().default(1),
  // System field: Creation time (auto-filled, do not modify)
  createdAt: customTimestamptz("_created_at", { precision: 3 }).notNull().default(sql`CURRENT_TIMESTAMP`),
  // System field: Creator (auto-filled, do not modify)
  createdBy: userProfile("_created_by").default(sql`CASE
    WHEN (current_setting('app.user_id'::text, true) = ''::text) THEN NULL`),
  // System field: Update time (auto-filled, do not modify)
  updatedAt: customTimestamptz("_updated_at", { precision: 3 }).notNull().default(sql`CURRENT_TIMESTAMP`),
  // System field: Updater (auto-filled, do not modify)
  updatedBy: userProfile("_updated_by").default(sql`CASE
    WHEN (current_setting('app.user_id'::text, true) = ''::text) THEN NULL`),
}, (table) => [
  uniqueIndex("suppliers_code_key").on(table.code),
]);

export const projectMembers = pgTable("project_members", {
  id: uuid("id").primaryKey().defaultRandom(),
  projectId: uuid("project_id").notNull(),
  userId: varchar("user_id", { length: 128 }).notNull(),
  userName: varchar("user_name", { length: 120 }),
  role: varchar("role", { length: 24 }).notNull().default('viewer'),
  canViewPrice: boolean("can_view_price").notNull().default(false),
  // System field: Creation time (auto-filled, do not modify)
  createdAt: customTimestamptz("_created_at", { precision: 3 }).notNull().default(sql`CURRENT_TIMESTAMP`),
  // System field: Creator (auto-filled, do not modify)
  createdBy: userProfile("_created_by").default(sql`CASE
    WHEN (current_setting('app.user_id'::text, true) = ''::text) THEN NULL`),
  // System field: Update time (auto-filled, do not modify)
  updatedAt: customTimestamptz("_updated_at", { precision: 3 }).notNull().default(sql`CURRENT_TIMESTAMP`),
  // System field: Updater (auto-filled, do not modify)
  updatedBy: userProfile("_updated_by").default(sql`CASE
    WHEN (current_setting('app.user_id'::text, true) = ''::text) THEN NULL`),
}, (table) => [
  uniqueIndex("uq_project_members_user").on(table.projectId, table.userId),
  index("idx_member_user_project").on(table.userId, table.projectId),
  foreignKey({
    columns: [table.projectId],
    foreignColumns: [projects.id],
    name: "project_members_project_id_fkey",
  }).onDelete("cascade"),
]);

export const projects = pgTable("projects", {
  id: uuid("id").primaryKey().defaultRandom(),
  code: varchar("code", { length: 64 }).notNull().unique(),
  name: varchar("name", { length: 200 }).notNull(),
  description: text("description"),
  defaultCurrency: varchar("default_currency", { length: 16 }).notNull().default('CNY'),
  status: varchar("status", { length: 24 }).notNull().default('active'),
  ownerUserId: varchar("owner_user_id", { length: 128 }),
  ownerName: varchar("owner_name", { length: 120 }),
  lockVersion: integer("lock_version").notNull().default(1),
  fieldAliases: jsonb("field_aliases").notNull().default('[]'),
  evaluationBasis: text("evaluation_basis").notNull().default('performance'),
  activeListVersionNo: integer("active_list_version_no").notNull().default(1),
  // System field: Creation time (auto-filled, do not modify)
  createdAt: customTimestamptz("_created_at", { precision: 3 }).notNull().default(sql`CURRENT_TIMESTAMP`),
  // System field: Creator (auto-filled, do not modify)
  createdBy: userProfile("_created_by").default(sql`CASE
    WHEN (current_setting('app.user_id'::text, true) = ''::text) THEN NULL`),
  // System field: Update time (auto-filled, do not modify)
  updatedAt: customTimestamptz("_updated_at", { precision: 3 }).notNull().default(sql`CURRENT_TIMESTAMP`),
  // System field: Updater (auto-filled, do not modify)
  updatedBy: userProfile("_updated_by").default(sql`CASE
    WHEN (current_setting('app.user_id'::text, true) = ''::text) THEN NULL`),
}, (table) => [
  uniqueIndex("projects_code_key").on(table.code),
]);

// table aliases
export const agreementReviewsTable = agreementReviews;
export const clarificationRefsTable = clarificationRefs;
export const clarificationsTable = clarifications;
export const commandReceiptsTable = commandReceipts;
export const comparisonScenariosTable = comparisonScenarios;
export const correspondenceTable = correspondence;
export const documentLinksTable = documentLinks;
export const documentsTable = documents;
export const itemBudgetEstimatesTable = itemBudgetEstimates;
export const itemRequirementRevisionsTable = itemRequirementRevisions;
export const letterTemplatesTable = letterTemplates;
export const packageItemsTable = packageItems;
export const packagePlansTable = packagePlans;
export const packagesTable = packages;
export const projectItemsTable = projectItems;
export const projectListVersionsTable = projectListVersions;
export const projectMembersTable = projectMembers;
export const projectSuppliersTable = projectSuppliers;
export const projectsTable = projects;
export const proposalVersionsTable = proposalVersions;
export const purchaseAwardsTable = purchaseAwards;
export const quoteLineItemsTable = quoteLineItems;
export const quoteLinesTable = quoteLines;
export const reviewPreviewsTable = reviewPreviews;
export const reviewRecordsTable = reviewRecords;
export const rfqEventSuppliersTable = rfqEventSuppliers;
export const rfqInvitationsTable = rfqInvitations;
export const rfqRoundsTable = rfqRounds;
export const scopeItemsTable = scopeItems;
export const supplierMaintainersTable = supplierMaintainers;
export const supplierProposalsTable = supplierProposals;
export const suppliersTable = suppliers;
