# Server Engineering Rules (`server/`)

> Auto-loaded when working on backend code. Keep **≤ 40 lines**.

## 1. Read-Path Discipline (Remote PG + 7-Connection Pool)
- **Target 1 SQL per read endpoint**: Aggregate multi-table reads into a `STABLE SECURITY INVOKER` PG function (`v2_qry_*`) or single `LEFT JOIN` query.
- **No Service-calls-Service waterfalls**: Never call full detail services (`listProposalsByProject`, `listProjectItems`, `listInvitations`) inside summary/list/comparison endpoints; never repeat `assertProjectAccess` inside the same HTTP request.
- **Separate list summaries from heavy blobs**: Never return `frozen_snapshot_json` or full historical `quote_lines` in list endpoints; load detail on demand by ID.
- **BigInt & numeric JSONB safety**: Inside PG `jsonb_build_object(...)`, always cast `bigint` money columns and `numeric` columns to `::text` to prevent JS `2^53` precision loss.
- **Respect the 7-connection pool**: Never fan out unbounded `Promise.all` DB writes (cap batch concurrency ≤ 3).

## 2. Write-Path Atomicity & Idempotency
- Any action touching ≥ 2 tables (or check-then-delete/archive) MUST execute inside a single PG function (`v2_cmd_*`) using `FOR UPDATE` locking in consistent parent → child order (`package_plans → packages`, `rfq_invitations → supplier_proposals`).
- Never silently mutate invalid hierarchy on import (validate all `parentCode` links and cycles upfront before inserting).
- Never include server-generated dynamic timestamps (e.g. `Date.now()` fallback `eventKey`) in `payloadHash` when checking idempotency.

## 3. Auth & Data Isolation
- Every business controller MUST carry class-level `@NeedLogin()`.
- Project-scoped endpoints MUST validate access via `AccessGuardService` (or `v2_resolve_project_access` + `assertResolvedAccess`), enforcing `requireWrite` / `requirePrice`.
- Documents linked with purpose `'quote'` or `proposalVersionId` MUST enforce `contains_price = true`.
- Completeness calculation MUST use actual linked document purposes, while returned `documentLinks` filter out `contains_price` rows for non-price users.
