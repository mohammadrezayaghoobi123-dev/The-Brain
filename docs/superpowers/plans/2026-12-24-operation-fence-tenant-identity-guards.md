# Operation Fence Tenant Identity Guards Implementation Plan

> **For agentic workers:** Execute task-by-task. Keep each step evidence-backed and preserve the isolated branch boundary.

**Goal:** Upgrade SQLite schema v6 to v7 so permanent operation fences protect project and organization identity against ordinary mutations and SQLite REPLACE conflict paths, independent of connection-local foreign-key and recursive-trigger settings.

**Architecture:** Add six direct parent-identity triggers: DELETE, identity UPDATE, and INSERT guards for both projects and organizations. The UPDATE guards inspect both source and destination IDs; the INSERT guards close INSERT OR REPLACE, while the UPDATE guards cover UPDATE OR REPLACE and UPSERT DO UPDATE. Run three independent integrity preflights and install all guards plus user_version=7 in one immediate transaction.

**Tech Stack:** TypeScript, better-sqlite3, SQLite triggers/transactions, Node.js test runner, GitHub Actions (Node 22/24).

## Global Constraints

- Work only on `fix/operation-fence-tenant-identity-guards-20261224`. Historical starting baseline: Backend PR #12 HEAD `8710e723f46204cffce197eecf4c5f61b836d41d`. The code-bearing integration merge `80d29754c0e44e5f0a1703d7f280de2b15603015` is an ancestor of the current documentation-updated branch tip and has two parents of schema-v7 implementation `dcf098b53c093e6bf210de13cfdf5ca972a53db0` and updated Backend PR #12 HEAD `c7f1228c32015e8b0194279d7ea47d7ceb30fdf8`.
- Do not change HTTP/API contracts, data contracts, terminalization semantics, secrets, credentials, environment, Main, or Production.
- Do not perform production database operations, backup/restore, merge, or deployment.
- The trigger protection covers row-level DML only; arbitrary DDL and direct database-file tampering remain controlled by filesystem permissions and trusted maintenance procedures.
- Fences remain append-only and permanent; never cascade, rewrite, expire, delete, or archive them.
- Migration failure must preserve schema version 6 and every row/trigger.
- Observe a genuine red test before production implementation; do not call tests-after-only TDD.
- Final CI evidence must be tied to the exact final commit SHA.

---

### Task 1: Add regression tests for identity bypasses and v7 migration safety

**Files:**
- Modify: `src/db.test.ts`
- Test command: `npm run build && node --test dist/db.test.js`

**Interfaces:**
- Consumes: `openDb(sqlitePath: string): DB` from `src/db.ts`; existing schema-v6 tables and fence triggers.
- Produces: executable tests for schema-v7 identity guards, migration preflight, and no-fence lifecycle compatibility.

- [ ] **Step 1: Add focused failing tests**

Add tests that:
1. Create a valid organization, project, and operation fence.
2. Open a second raw SQLite connection with both `PRAGMA foreign_keys=OFF` and `PRAGMA recursive_triggers=OFF`.
3. Assert that project/org DELETE and primary-key UPDATE fail and preserve original rows.
4. Assert that INSERT OR REPLACE against fenced project/org IDs fails.
4a. Assert that setting a fenced project/org primary key to NULL is rejected with foreign keys disabled; this verifies null-safe identity comparison.
5. Assert that UPDATE OR REPLACE from an unfenced source row into a fenced destination ID fails.
6. Build a schema-v6 fixture with exactly one orphan project, one orphan organization, and one project/fence tenant mismatch, using the raw FK-disabled connection and dropping only the legacy guard needed to construct the deliberately invalid fixture.
7. Assert opening that fixture fails with all three diagnostic counts equal to 1, leaves user_version=6, preserves all fence rows, and installs no v7 trigger.
8. Assert a clean v6 DB migrates to v7, all six named triggers exist, and a second open is idempotent.
9. Assert no-fence project/org lifecycle operations are not blanket-disabled.
10. Create a schema-v6 fixture with a deliberately pre-existing reserved trigger name; assert migration fails atomically and preserves the exact pre-existing trigger definition.

Keep each mutation assertion independent so one failing operation cannot mask another. For REPLACE destination tests, use a second unfenced parent row and attempt to update its primary key to the fenced destination ID.

- [ ] **Step 2: Verify the relevant failure**

Run: `npm run build && node --test dist/db.test.js`

Expected: non-zero exit caused by the new v7 assertions against the current schema-v6 implementation (version remains 6 and/or the REPLACE mutations are not rejected). Capture the exact failing test names and assertion output. A compile/setup error is not an acceptable red result.

- [ ] **Step 3: Commit the test-only deliverable**

Commit only `src/db.test.ts` with message `test: cover operation fence identity mutation bypasses`. Do not modify production code in this task.

---

### Task 2: Implement atomic schema-v7 identity guards

**Files:**
- Modify: `src/db.ts`
- Modify: `src/db.test.ts` (update fresh-schema and existing-schema expectations from v6 to v7)

**Interfaces:**
- Consumes: existing `migrateToVersionSix(db)`, `CURRENT_SCHEMA_VERSION`, `migrate(db)`, `operation_fences(orgId, projectId, ...)`.
- Produces: `migrateToVersionSeven(db)`, schema version 7, and six named triggers:
  - `projects_operation_fence_block_delete`
  - `projects_operation_fence_block_identity_update`
  - `projects_operation_fence_block_identity_insert`
  - `orgs_operation_fence_block_delete`
  - `orgs_operation_fence_block_identity_update`
  - `orgs_operation_fence_block_identity_insert`

- [ ] **Step 1: Implement the minimum migration**

Set `CURRENT_SCHEMA_VERSION = 7`. Add `migrateToVersionSeven(db)` and invoke it only when the current version is 6.

Inside `db.transaction(...).immediate()`, compute:
- `orphanProjects`: count fences for which no project with matching `projectId` exists;
- `orphanOrganizations`: count fences for which no org with matching `orgId` exists;
- `tenantScopeMismatches`: count fences whose project exists but `projects.orgId <> operation_fences.orgId`.

If any count is non-zero, throw a deterministic error containing `orphan_projects=`, `orphan_organizations=`, and `tenant_scope_mismatches=`. Do not create triggers or set user_version before this check.

If clean, create six triggers in the same transaction:
- project/org BEFORE DELETE: reject when any fence references OLD identity;
- project/org BEFORE UPDATE OF id: when NEW.id differs from OLD.id, reject if a fence references either OLD.id or NEW.id;
- project/org BEFORE INSERT: reject if a fence already references NEW.id.

Use the stable error strings from the design spec. Create triggers without `IF NOT EXISTS`; an existing reserved trigger name must abort the transaction. Keep the existing project tenant reassignment trigger intact. Set user_version=7 only after all six triggers have been created.

- [ ] **Step 2: Verify the focused green result**

Run: `npm run build && node --test dist/db.test.js`

Expected: all database tests pass, including the newly added FK-off/recursive-trigger-off DELETE, UPDATE, INSERT OR REPLACE, UPDATE OR REPLACE, preflight rollback, successful migration, and idempotent reopen cases.

- [ ] **Step 3: Run the full repository test/build**

Run: `npm test`

Expected: TypeScript build and every configured test file pass with exit code 0.

- [ ] **Step 4: Commit the implementation**

Commit `src/db.ts` and the schema-version expectation updates in `src/db.test.ts` with message `fix: protect operation fence parent identities in schema v7`.

---

### Task 3: Exact-head verification and scope audit

**Files:**
- Read-only review of: `src/db.ts`, `src/db.test.ts`, implementation commits, GitHub Actions runs.

**Interfaces:**
- Consumes: exact final branch SHA and its push-triggered workflow runs.
- Produces: verified test/CI evidence and a scope-boundary report.

- [ ] **Step 1: Verify repository diff**

Confirm only `src/db.ts` and `src/db.test.ts` changed after the plan/spec artifacts; verify no API, contract, secret, environment, Main, or Production changes.

- [ ] **Step 2: Verify exact-head CI**

Inspect all GitHub Actions runs for the exact final SHA. Require Node 22 and Node 24 jobs to succeed, including `npm test` and moderate dependency audit. Fetch job summaries/logs for any non-success status.

- [ ] **Step 3: Verify migration invariants against the final source**

Check all six trigger definitions, reserved-name collision behavior, all three independent preflight queries, rollback semantics, and schema-version sequencing against the approved design.

- [ ] **Step 4: Report exact evidence**

Report final SHA, red-phase run/result, green focused-test result, full test result, Node matrix CI result, changed files, and explicit non-actions (no PR, merge, deploy, Main, or Production changes).
