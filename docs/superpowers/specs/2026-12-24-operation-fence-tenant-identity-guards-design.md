# Operation Fence Tenant Identity Guards — Design

Date: 2026-12-24
Repository: `mohammadrezayaghoobi123-dev/The-Brain`
Base: Backend PR #12 (`8710e723f46204cffce197eecf4c5f61b836d41d`)
Target schema: v7

## Problem

Schema v6 makes `operation_fences` append-only and protects a project's tenant reassignment when fences exist. It also declares foreign keys from fences to `orgs` and `projects`. However, SQLite foreign-key enforcement is connection-local. A maintenance connection with `PRAGMA foreign_keys=OFF` can bypass those references. In that case, deleting or re-keying a project or organization can orphan a permanent fence; subsequent reuse of the old identity tuple can undermine the fence's intended tenant/project scope.

This design does not assert that a live database has been corrupted. It closes a database-level enforcement gap and detects pre-existing orphan rows before upgrading.

## Chosen design

Add schema migration v7 with direct SQLite triggers on the parent identity tables. These triggers do not depend on foreign-key enforcement:

- Reject `DELETE` from `projects` when any `operation_fences` row references `OLD.id`.
- Reject updates to `projects.id` when any fence references `OLD.id`.
- Reject `DELETE` from `orgs` when any fence references `OLD.id`.
- Reject updates to `orgs.id` when any fence references `OLD.id`.

Use stable, explicit error text identifying the protected operation-fence scope. Do not cascade, rewrite, expire, or delete fences.

## Migration safety

Migration v7 runs inside the existing immediate transaction pattern. Before creating triggers or advancing `PRAGMA user_version`, count:
1. fences whose `projectId` has no matching project;
2. fences whose `orgId` has no matching organization;
3. fences whose project exists but belongs to a different organization.

If any count is non-zero, fail closed with counts in the error. The transaction must leave schema version 6 and all rows unchanged. If validation passes, create the four parent-identity triggers and set schema version 7 atomically.

## Tests (red-green)

1. With a valid fence, open an independent raw SQLite connection with `foreign_keys=OFF`; project delete, project ID update, organization delete, and organization ID update must each be rejected by the new triggers.
2. With no fences, normal project/organization lifecycle operations remain governed by existing constraints and application behavior; this change adds no blanket immutability.
3. Construct a schema-v6 fixture containing an orphaned fence (simulate a legacy FK-disabled maintenance connection); opening through the v7 migrator must fail, preserve version 6, and preserve the orphan row.
4. Verify successful v6→v7 migration installs all four triggers and is idempotent on reopen.
5. Verify the existing create-vs-terminalize race, append-only fence, receipt conflict, and terminalization tests remain green.

## Scope and non-goals

- No API or data contract changes.
- No changes to fence retention, garbage collection, archival, tenant deletion workflows, or ID generation.
- No production database operation, backup/restore, secret, credential, environment, Main branch, merge, or deployment changes.
- The migration protects only identity mutation/deletion while fences exist. A future archival or tenant-deletion protocol must preserve fence identity/provenance and requires a separate design and approval.

## Acceptance criteria

- The four direct triggers block identity deletion/re-keying even with `foreign_keys=OFF`.
- v7 migration preflight detects all three orphan/scope inconsistency classes and fails atomically.
- Focused tests demonstrate red before implementation and green after implementation.
- Full CI passes on the exact final commit.
- PR remains Draft and unmerged; deployment remains out of scope.
