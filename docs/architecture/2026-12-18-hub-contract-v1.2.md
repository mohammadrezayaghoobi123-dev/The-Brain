# Hub Contract Compatibility v1.2 — Engineering Record

**Status:** Implemented on a feature branch; not merged or deployed  
**Backend:** `Activi-AI/The-Brain`  
**Hub:** personal fork `mohammadrezayaghoobi123-dev/Master-Brain-MCP-Hub`  
**Scope:** Additive API and persistence compatibility only

## 1. Decision

Preserve the Hub's full `BrainEntry` contract and extend The-Brain additively. Do not downgrade the Hub contract to the Backend's former minimal `{id}` response.

The current HTTP identity model remains one deployment-configured service principal per Backend process. This work does not claim per-user multi-tenant authentication.

The `source.user_id` field and caller-supplied `x-org-id`, `x-user-id`, `x-user-role`, and `x-project-id` headers are not authenticated Actor identity. `source.user_id` is retained only as untrusted provenance supplied by the caller; it never selects the database `orgId`, `projectId`, or `userId`, and it grants no authorization. All HTTP writes in this contract are attributed to the configured service principal. Per-Actor writes remain unsupported until a trusted Actor assertion, issuer/key validation, tenant membership binding, expiry and replay controls are implemented and independently tested.

## 2. Schema version 2

The migration recognizes:
- a new empty database;
- the known unversioned legacy schema;
- schema version 2.

An unversioned database with existing tables is validated against all five legacy core tables and their required columns before it is stamped as v1. A v1 database is upgraded to v2 in an immediate transaction.

V2 adds to `memories`:
- `summary`;
- `sourceJson`;
- `metadataJson`;
- `deletedAt`;
- `deletedBy`.

V2 adds `idempotency_records` with a uniqueness constraint on `(orgId, projectId, operation, idempotencyKey)`, an append-only audit trigger, and an active-memory index. Existing records and IDs are retained. The migration does not seed identities.

## 3. Idempotent writes

The Hub and Backend share the canonical JSON algorithm and the `brain-entry-request-v1\n` hash prefix.

For keyed create operations, one `BEGIN IMMEDIATE` transaction:
1. looks up the scoped operation/key;
2. returns the stored response if the request hash matches;
3. returns 409 if the key exists with a different hash;
4. inserts the full memory record;
5. inserts the exact response receipt;
6. commits both records together.

The receipt is not automatically expired. This prevents a retry after a long outage from creating a second record.

## 4. Delete and audit

Delete is soft-only. The memory tombstone and `memory.deleted` audit event share one transaction. If the audit insert fails, the transaction rolls back. Audit UPDATE and DELETE are rejected by SQLite triggers. Direct file/database administrator access remains outside this application-level guarantee.

## 5. Search and statistics

Keyword search is the only implemented mode. Type matching is exact; multiple tags use AND; SQL LIKE metacharacters are escaped; soft-deleted records are excluded. Semantic and hybrid requests return 501 rather than pretending to perform vector or hybrid retrieval.

Stats:
- count active supported BrainEntry types;
- group by source tool;
- return `lastUpdated: null` when no active entries exist;
- report the main SQLite file plus WAL footprint, excluding transient SHM.

Legacy rows with no source are represented with `source.tool = api` and `metadata.legacyProvenanceUnknown = true`. The marker explicitly records that original provenance is not recoverable.

## 6. Service identity provisioning

Provisioning is an explicit CLI operation. It creates only missing org/user/project records, validates existing identities and relationships, never changes an existing admin user into a service user, and records an audit event if it creates the service principal.

HTTP middleware validates both the bearer credential and the configured database principal. A missing/mismatched principal fails closed with 503 while public health remains available.

STDIO's local development principal is separately provisioned with `npm run provision:local`. Fresh database startup no longer silently seeds an admin identity.

## 7. Verification evidence

Backend local verification on Node 22.14.0:
- TypeScript compilation: PASS.
- 33 Node tests: PASS, including audit-failure rollback, audit immutability, cross-tenant access denial, project enumeration restrictions, idempotency after database close/reopen, rejection of repeated query parameters, and masking of internal SQLite error codes.
- SQLite v2 migration from fresh and legacy schemas: PASS.
- Full entry persistence: PASS.
- Idempotency replay and conflict: PASS.
- Keyword filters and explicit unsupported modes: PASS.
- Soft delete and audit: PASS.
- Service-principal provisioning and tenant/project scope checks: PASS.
- `npm audit --audit-level=moderate`: 0 vulnerabilities after compatible dependency updates and Zod 4.6.7 migration.

Hub:
- TypeScript typecheck: PASS after changing default search mode to keyword and making `lastUpdated` nullable.
- Local Vitest invocation currently fails before tests execute with `Cannot read properties of undefined (reading 'config')`, including unrelated baseline `hash.test.ts`; this is an environment/test-runner failure, not a passing test result.
- Cross-repository smoke test: PASS using the Hub's compiled BrainClient against a locally provisioned instance of this exact Backend branch. Verified concurrent idempotent save/replay, keyword-default search, recent, stats, soft delete and explicit 501 for hybrid.
- GitHub CI remains the authoritative pending verification for the Hub branch.

No live database, production secret, cloud binding, Main branch or deployment was changed.

## 8. Remaining limitations

- The service principal is fixed per process, not user-token multi-tenant.
- Semantic and hybrid retrieval remain unsupported.
- Legacy rows with unsupported historical type values are not included in the new typed Hub search/recent surface; legacy APIs remain available.
- SQLite file-level tampering by a host/database administrator is not prevented by append-only triggers.
- A production rollout would require a separately reviewed backup, migration, provisioning, health and rollback plan. No rollout is part of this branch.
