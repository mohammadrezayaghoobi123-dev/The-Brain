# Backend Receipt Runtime Boundary Audit — 2026-12-19

**Status:** EVIDENCE NOTE / NO DEPLOYMENT CLAIM  
**Scope:** Determine whether the current Backend repository proves an authoritative storage boundary suitable for Directory receipt challenge and replay consumption.

## 1. Observed repository evidence

| Evidence | Observation | What it proves |
|---|---|---|
| `src/http.ts` | HTTP server binds to `127.0.0.1`; default `SQLITE_PATH=./data/brain.sqlite`; one `openDb()` handle is created at process startup | The checked-in HTTP entrypoint is loopback-bound and uses a local SQLite file by default |
| `src/db.ts` | `better-sqlite3`, WAL mode, `busy_timeout=5000`, schema version 2 | The process uses a local SQLite database and has a synchronous transaction-capable driver |
| `README.md` | Documents local HTTP and local MCP STDIO operation; describes the HTTP service as local and service-principal-scoped | The repository's documented deployment/run mode is local |
| Root deployment manifests | No `Dockerfile`, `docker-compose.yml`, `render.yaml`, `fly.toml`, or `wrangler.toml` found at the checked ref | These specific root-level deployment manifests are absent; this does not prove no external deployment exists |
| Existing idempotency table | Unique key is `(orgId, projectId, operation, idempotencyKey)` | Business-request idempotency exists; it is not a receipt `jti` or challenge replay ledger |
| Receipt-specific persistence | No challenge table, consumed-nonce table, receipt `jti` uniqueness constraint, or receipt verifier route found in the inspected Backend schema/entrypoint | Receipt replay protection is not implemented in the checked branch |

## 2. Security interpretation

The local process has a SQLite transaction primitive, but that alone does not prove that a future deployed Backend has one authoritative database across every replica, worker, or process. WAL mode and a local file path are not a distributed transaction protocol. A process-local Map is also not an acceptable replay store.

Do not infer any of the following from this repository snapshot:
- one deployed Backend instance;
- durable shared storage across restarts or replicas;
- a single writer or lease owner;
- a shared SQLite file mounted safely across multiple hosts;
- atomicity spanning receipt consumption, business mutation/read, and audit across the real deployment topology.

## 3. Required evidence before replay implementation

1. Identify the actual deployment target and all Backend process/replica counts.
2. Identify the authoritative persistent volume/database and its backup/restore semantics.
3. Prove transaction isolation and uniqueness behavior under concurrent requests and process restart.
4. Prove that challenge consumption, `(iss,jti)` uniqueness, idempotency, protected operation and audit can commit or roll back atomically in that topology.
5. If the deployment is multi-replica or storage is not shared transactionally, select an authoritative shared transactional store before enabling Actor routes.

## 4. Disposition

**UNKNOWN / NOT PROVEN.** The repository supports local SQLite transactions, but deployed storage topology and replay atomicity remain unknown. The pure ES256 verifier in this PR does not create, persist, or consume challenges or `jti` values. Actor routes remain disabled. No migration, secret, live configuration, merge, or deployment is included.
