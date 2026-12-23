# Operation Fence Tenant Identity Guards — Engineering Design

Date: 2026-12-24
Repository: `mohammadrezayaghoobi123-dev/The-Brain`
Implementation branch: `fix/operation-fence-tenant-identity-guards-20261224`
Historical starting baseline: Backend PR #12 HEAD `8710e723f46204cffce197eecf4c5f61b836d41d`
Code-bearing integration merge: `80d29754c0e44e5f0a1703d7f280de2b15603015` (an ancestor of the documentation-updated branch tip; two-parent merge of schema-v7 implementation `dcf098b53c093e6bf210de13cfdf5ca972a53db0` and updated Backend PR #12 HEAD `c7f1228c32015e8b0194279d7ea47d7ceb30fdf8`)
Current schema: v6
Target schema: v7

## 1. Problem statement and threat model

Schema v6 makes `operation_fences` append-only, checks a fence's project/tenant scope on insert, blocks a project's tenant reassignment while a fence references it, and declares foreign keys to `orgs` and `projects`.

SQLite foreign-key enforcement is connection-local. A separate maintenance connection can set `PRAGMA foreign_keys=OFF`; it can therefore delete or re-key parent identity rows unless the database itself has independent guards. A broken parent identity can orphan a permanent fence and undermine the fence's ability to prevent a delayed operation from being replayed under the old identity tuple.

There is a second SQLite-specific bypass: `INSERT OR REPLACE` may delete a conflicting row without firing DELETE triggers when `PRAGMA recursive_triggers=OFF` (the default on a raw connection). Therefore DELETE triggers alone are insufficient. `UPDATE OR REPLACE` can also delete a conflicting destination row. The design must reject these replacement paths at BEFORE INSERT / BEFORE UPDATE boundaries, without relying on recursive trigger settings.

This is a preventive integrity repair. It does **not** assert that any live database is corrupted. The protection boundary is row-level DML (INSERT, UPDATE, DELETE) through SQLite connections. SQLite row triggers cannot prevent a process with schema-level access from executing `DROP TABLE`, `ALTER TABLE`, enabling `writable_schema`, or modifying the database file directly; those threats require operating-system file permissions and a trusted migration/maintenance process and are not claimed to be covered here.

## 2. Approaches considered

### A. Rely on foreign keys and connection configuration — rejected
Require all clients to enable foreign keys. This is insufficient because enforcement is per connection and an independent maintenance connection can disable it.

### B. Direct parent-table triggers only — rejected as incomplete
BEFORE DELETE and BEFORE UPDATE OF id triggers block ordinary deletion and re-keying, but do not fully cover SQLite REPLACE conflict handling when recursive triggers are disabled.

### C. Database-enforced identity guards plus migration preflight — selected
Install direct DELETE and UPDATE guards, plus INSERT and destination-identity guards that reject REPLACE/UPSERT paths involving a fenced identity. This is enforced by SQLite regardless of foreign_keys and recursive_triggers connection settings. Add preflight validation so pre-existing broken relationships stop migration atomically rather than being silently normalized.

## 3. Exact schema-v7 invariants

A fence permanently protects both referenced identity values:
- `projects.id` while any fence references that project ID;
- `orgs.id` while any fence references that organization ID.

The migration must create these six guards:

| Table | Event | Guard condition |
|---|---|---|
| projects | BEFORE DELETE | A fence references `OLD.id` as `projectId` |
| projects | BEFORE UPDATE OF id | `NEW.id IS NOT OLD.id` and a fence references either `OLD.id` or `NEW.id` |
| projects | BEFORE INSERT | A fence already references `NEW.id` as `projectId` |
| orgs | BEFORE DELETE | A fence references `OLD.id` as `orgId` |
| orgs | BEFORE UPDATE OF id | `NEW.id IS NOT OLD.id` and a fence references either `OLD.id` or `NEW.id` |
| orgs | BEFORE INSERT | A fence already references `NEW.id` as `orgId` |

The table above lists six distinct triggers. The project and org UPDATE triggers each protect both source and destination identities, and the INSERT triggers close INSERT OR REPLACE. (No separate trigger is needed for an UPSERT DO UPDATE branch because it invokes the corresponding UPDATE trigger.)

Use stable explicit errors, e.g. `operation fence protects project identity` and `operation fence protects organization identity`. Create these triggers without `IF NOT EXISTS`: a pre-existing trigger with one of the reserved names is a schema-integrity conflict and must abort the migration rather than silently accepting an unverified trigger definition. The transaction must preserve that pre-existing object and leave schema version 6. Keep the existing v5 project-tenant reassignment guard; do not weaken or replace it.

No cascade, rewrite, expiry, deletion, or archival of fences is permitted. Normal edits to non-identity project/org fields remain allowed.

## 4. Migration preflight and atomicity

Implement `migrateToVersionSeven` in the existing immediate-transaction migration pattern. Before creating any v7 trigger, independently calculate:

1. `orphan_projects`: fence rows whose `projectId` has no matching `projects.id`.
2. `orphan_organizations`: fence rows whose `orgId` has no matching `orgs.id`.
3. `tenant_scope_mismatches`: fence rows whose project exists but `projects.orgId <> operation_fences.orgId`.

Use LEFT JOIN / NOT EXISTS queries that count fence rows, not distinct parent IDs. The three counts are diagnostic categories and may overlap; do not add them and present the sum as a unique-row count.

If any count is non-zero:
- throw one deterministic error containing all three named counts;
- roll back the transaction;
- leave `PRAGMA user_version` at 6;
- preserve every existing row and all pre-existing triggers exactly.

If all counts are zero:
- create all six guards in the same immediate transaction;
- set `PRAGMA user_version = 7` as the final migration statement;
- commit atomically.

Update `CURRENT_SCHEMA_VERSION` to 7 and extend `migrate()` with the v6-to-v7 step. A fresh database must traverse v1 through v7. Opening an already-v7 database must be idempotent.

## 5. Required test design (TDD)

All tests belong in the existing `src/db.test.ts` style and use temporary SQLite files. Tests must exercise real SQLite behavior, not mocks.

### 5.1 Red phase: prove missing protection
Before production changes, add focused tests and run the focused test command. Record the non-zero exit and assertion showing the expected bypass:
- A valid fence exists.
- A second raw `better-sqlite3` connection opens the same file with `foreign_keys=OFF` and `recursive_triggers=OFF`.
- Ordinary project/org DELETE and primary-key UPDATE are rejected after v7.
- `INSERT OR REPLACE` against a fenced project/org ID is rejected.
- `UPDATE OR REPLACE` into an already-fenced destination project/org ID is rejected.
- Failed operations leave original parent rows and fence rows unchanged.

A test error caused by setup, import, or syntax is not an acceptable red result.

### 5.2 Green phase: migration integrity
Construct a v6 fixture using a raw connection with foreign keys disabled and controlled removal of the existing v5 scope guard where needed. Create one example of each preflight category:
- a fence whose project was deleted;
- a fence whose organization was deleted while its project row remains;
- a fence whose project organization differs from the fence organization.

Opening the fixture through `openDb` must fail with all three counts equal to 1. Verify independently that schema version remains 6, all three fence rows remain, and no v7 trigger was partially installed.

### 5.3 Successful migration and lifecycle
- A clean v6 database migrates to v7.
- All six named triggers exist.
- Reopening a v7 database succeeds without duplicate objects or data changes.
- With no fence references, ordinary project/org deletion and identity changes remain possible subject to the pre-existing foreign-key and application constraints.
- Existing terminalization, receipt/fence conflict, append-only, tenant-scope, and create-vs-terminalize race tests remain green.

## 6. Scope and non-goals

Included:
- `src/db.ts` migration v7;
- focused regression coverage in `src/db.test.ts`;
- this design/implementation record.

Excluded:
- HTTP/API or data-contract changes;
- changes to terminalization endpoint semantics;
- fence retention, garbage collection, archival, tenant-deletion workflows, or ID generation;
- production database operations, backup/restore, secrets, credentials, environment changes;
- defense against arbitrary schema DDL or direct database-file tampering, which must be controlled by filesystem permissions and trusted maintenance procedures;
- Main changes, merge, or deployment.

A future organization/project archival or deletion workflow must preserve fence identity and provenance and requires a separate design and approval.

## 7. Acceptance criteria

1. Ordinary row-level DELETE, primary-key UPDATE, INSERT OR REPLACE, and UPDATE OR REPLACE cannot remove, re-key, or replace a fenced project/organization identity even when both `foreign_keys` and `recursive_triggers` are OFF on the external connection.
2. All three preflight categories are independently detected and reported.
3. A failed v7 migration leaves schema v6 and every row/trigger unchanged.
4. A valid v6 database migrates atomically to v7 and remains idempotent on reopen.
5. A reserved trigger-name collision aborts migration without replacing, skipping, or altering the pre-existing trigger.
6. The focused test is observed red before production implementation and green afterward.
7. Full repository test/build and exact-head CI pass; evidence is tied to the exact final commit.
8. Work remains on this isolated branch. No PR is created unless separately requested; no merge, deploy, Main, Production, API contract, secret, credential, or environment change is made.
