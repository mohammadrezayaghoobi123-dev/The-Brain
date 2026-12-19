# Tenant Directory Decision Receipt Contract v1

**Status:** CANDIDATE / CONTRACT ONLY  
**Applies to:** Worker Tenant Directory ↔ Backend Actor authorization  
**Runtime status:** Not implemented; Actor routes remain disabled.

## 1. Purpose and security boundary

A Tenant Directory decision is currently an internal authorization result, not a cryptographic proof. Its `decisionId` is a trace identifier. Backend MUST NOT treat an unsigned Worker response, `decisionId`, HTTP header, caller-supplied digest, or cached JSON as an authenticated authorization receipt.

This contract defines the minimum shape and verification order for a future signed decision receipt. It does not select or create a live signing key, KMS/HSM, JWKS endpoint, secret binding, or deployment.

A valid receipt is necessary but not sufficient: Backend must independently authenticate the calling workload and Actor, derive the route action and resource descriptor, recompute the resource digest, enforce tenant/project scope, and atomically consume the request challenge with the protected operation.

## 2. Cryptographic profile

- Serialization: compact JWS.
- Algorithm: exactly `ES256` (ECDSA P-256 with SHA-256); reject `none`, HS*, RS*, PS*, algorithm aliases, and algorithm negotiation.
- JOSE header: exact `alg`, `kid`, and `typ=mb-directory-decision+jwt`; reject unknown critical headers, duplicate JSON members, non-canonical or malformed encodings, and oversized tokens.
- Key source: issuer-pinned, HTTPS JWKS or a pinned key set with an authenticated rotation process. Never follow redirects. Bound response bytes, key count, curve, key use, algorithm, and refresh time.
- Key lifecycle: unique `kid`; publish next public key before use; explicit activation/retirement/compromise state; fail closed when freshness or revocation cannot be established.
- Private-key custody: approved KMS/HSM or remote signer only. No private key in Git, CI variables, developer workstation, Worker plaintext environment, or Backend config.

Exact issuer URI, audience URI, JWKS URI, KMS/HSM provider, and key-rotation authority remain **UNRESOLVED**. They must be approved and versioned before implementation.

## 3. Claims

The payload is a closed schema. Unknown, missing, duplicated, wrongly typed, or extra claims are rejected. The following names are normative; exact issuer/audience values are deployment decisions and MUST NOT be guessed.

| Claim | Requirement |
|---|---|
| `iss` | Exact configured Tenant Directory issuer |
| `aud` | Exact Backend service audience; scalar string, not an array |
| `sub` | Canonical OIDC-derived Actor principal ID |
| `tenant_id` | Tenant selected by trusted Backend route context |
| `scope` | Exactly `tenant` or `project` |
| `project_id` | Required for project scope; absent for tenant scope |
| `action` | Exact normalized route action |
| `resource_digest` | Lowercase SHA-256 of the versioned canonical resource descriptor |
| `effect` | Exactly `allow` or `deny`; only `allow` may proceed |
| `decision_id` | Opaque Directory trace ID; not a proof by itself |
| `membership_id` | Active Directory membership identifier |
| `membership_version` | Positive safe integer |
| `policy_version` | Exact policy version identifier |
| `policy_rule_version` | Positive safe integer |
| `policy_scope_epoch` | Positive safe integer |
| `request_nonce` | High-entropy one-use challenge created by Backend |
| `request_digest` | SHA-256 binding to the Backend's normalized method, route, action, tenant/project and resource descriptor |
| `jti` | Globally unique receipt identifier |
| `iat`, `nbf`, `exp` | Integer NumericDate claims with short bounded lifetime |

No email, display name, role string from the caller, arbitrary identity header, or caller-supplied tenant/project value is an identity source. A receipt does not grant service workload identity and cannot replace the existing service bearer or authenticated service binding.

## 4. Request challenge and resource binding

1. Backend authenticates the workload and Actor independently.
2. Backend derives tenant, project, action and resource descriptor from trusted route resolution, before any protected data query.
3. Backend computes the canonical request digest and generates a cryptographically random, one-use `request_nonce`.
4. Backend persists a bounded challenge record containing nonce, request digest, Actor, tenant/project, action and expiry. Challenge creation is authorization metadata only; it MUST NOT read or mutate protected business data.
5. Backend sends the exact challenge and trusted context to the Directory over an authenticated workload channel.
6. Directory independently verifies the Backend workload, reads membership/policy/epoch transactionally, and signs a receipt containing the challenge binding.
7. Backend verifies the signature, exact issuer/audience, time bounds, Actor/tenant/project/action, digest, membership/policy versions and nonce. Backend recomputes the resource digest; it never accepts the receipt's digest as a substitute for local derivation.

The challenge endpoint must not accept an arbitrary caller-selected nonce without authenticated Backend workload proof. The exact Backend-to-Directory workload authentication mechanism remains **UNRESOLVED**.

## 5. Replay, atomicity and idempotency

- Backend consumes the one-use challenge and records `(iss, jti)` under a uniqueness constraint in its authoritative transactional store.
- For mutations, challenge consumption, receipt replay claim, idempotency record, protected mutation and trusted audit row MUST commit or roll back in one transaction.
- For reads, challenge consumption, replay claim and protected read MUST share the same authoritative transaction boundary.
- Duplicate or concurrent use of a nonce or `(iss,jti)` is rejected.
- Safe retries use a fresh challenge and receipt plus the existing scoped idempotency key. A replay returns only the original response for the same tenant/project/action/request fingerprint.
- A conflicting fingerprint returns conflict without disclosing the prior result.
- Replay/challenge records are retained at least until receipt expiry plus maximum clock skew and retry margin.
- If the deployed SQLite topology cannot provide a single authoritative transaction across replicas, Actor-scoped operations remain disabled. A process-local cache is not a replay store.

## 6. Revocation and freshness

- Directory checks active membership and current policy inside one transaction at receipt issuance.
- Receipt lifetime must be short and bounded; proposed upper bound is 30 seconds, subject to an explicit revocation SLO and clock-skew budget.
- Backend MUST reject expired/future-dated receipts and stale membership/policy versions.
- A policy epoch or membership version mismatch rejects the receipt.
- If the required Directory freshness or key-set freshness cannot be established, fail closed.
- A receipt is not a long-lived capability and cannot be cached for later unrelated requests.

The final lifetime, clock-skew allowance, maximum revocation propagation, and emergency key-revocation SLO remain **UNRESOLVED** and require evidence before activation.

## 7. Required acceptance tests

The cross-repository suite MUST prove:

1. Valid ES256 receipt for exact Backend challenge is accepted.
2. Wrong key, wrong curve, wrong algorithm, `none`, HS/RS confusion, malformed JOSE, duplicate members, unknown/retired/compromised `kid`, invalid JWKS, redirects and oversized JWKS are rejected.
3. Wrong issuer, audience, Actor, workload, tenant, project, action, scope or request digest is rejected.
4. Missing, malformed, future, expired, overlong and boundary timestamps are rejected.
5. Duplicate, concurrent, consumed, expired or low-entropy challenge and `jti` values are rejected.
6. Directory deny, missing membership, suspended/revoked membership, stale membership version, changed policy and changed epoch are rejected.
7. Resource digest is recomputed by Backend and mismatches are rejected before protected SQL/object-existence probes.
8. Directory timeout, key refresh timeout, replay-store failure and malformed Directory response fail closed.
9. A fresh receipt plus same scoped idempotency key returns only the original result; conflicting payload and cross-tenant collision do not disclose data.
10. Transaction instrumentation proves challenge consumption, replay claim, mutation/read and audit atomicity.
11. Existing Service Principal-only paths cannot impersonate an Actor.
12. No protected SQL, search, stats aggregation or object-existence probe occurs before all authorization gates pass.

## 8. Implementation order and gates

1. Freeze issuer/audience, workload authentication, signer custody, JWKS rotation, challenge storage and replay transaction design.
2. Add failing Backend verifier/challenge tests using ephemeral test-only ES256 keys; never commit or persist test private keys.
3. Add failing Worker issuance tests at the Directory boundary; keep production signing disabled.
4. Implement signer/verifier adapters behind explicit unavailable-by-default configuration.
5. Add cross-repository conformance vectors for claims, canonicalization and request binding.
6. Prove Backend challenge/replay transaction topology, including concurrent requests and process restart.
7. Run exact-SHA CI, full-history secret scan and disposable staging tests after authorized configuration exists.
8. Enable Actor routes only after every gate is evidenced.

## 9. Current evidence and disposition

- Worker PR #750 implements tenant-level policy evaluation, provisioning and atomic policy invalidation, but its returned decision is still an internal object; it is not a signed Backend-verifiable receipt.
- Worker PR #750 latest refactored head `f37fc87157a74165b4263207e29e64460357b3fb` passed Connector CI run `50414802807`: 200/200 tests across 27 files, npm audit 0 vulnerabilities, Wrangler validation/dry-run checks. Staging post-deploy smoke was skipped.
- SonarQube re-analysis after the test-fixture refactor reported Quality Gate PASSED; the prior 10.4% duplication failure was cleared.
- Worker PR #750 latest full-history scan run `50414802810` failed on 17 historical `generic-api-key` matches after scanning 10,723 commits. Merge-resolution coverage was 242/242 eligible (0 unsupported, 0 unscanned). The exact 17 commit/path/rule identities match the immediately prior PR #750 run `50409502178`; this is not a clean full-history result.
- Backend PR #3 remains documentation/registry-only. Follow-on Draft PR #7 adds a pure ES256 verifier module and adversarial tests, but no challenge store, replay consumption, HTTP route or Actor runtime.
- PR #7 prior head `c7298b16b4df6f8125029574209786f07d0dc6fd` passed Node 22/24 CI run `50414917692`: 45/45 tests and npm audit 0 vulnerabilities on both runtimes. Current head `58c1b4ddd1f34aa01dc0ae5602a1da2c7900a713` adds duplicate-JSON-member tests and passed exact-head CI run `50415194248`: 46/46 tests, zero failures and npm audit 0 vulnerabilities on both Node 22 and Node 24. Independent review approved with zero open findings.
- No live signer, secret, Access application, key binding, deployment or Production change exists.

**Disposition: CANDIDATE / DESIGN ONLY. Actor routes remain disabled.**


## 10. Backend and Directory topology evidence — 2026-12-19

### Backend source topology (verified)

Inspection of the exact Backend PR #2 candidate branch `feature/backend-hub-contract-v1-20261218` found:

- `src/http.ts` creates one `better-sqlite3` connection via `openDb(SQLITE_PATH)` and starts one Node HTTP server bound to `127.0.0.1`.
- `src/db.ts` enables SQLite WAL and a 5-second busy timeout. Its durable idempotency table is local SQLite state; WAL/busy_timeout do not establish a cross-host transaction or shared replay authority.
- `.env.example` defaults `SQLITE_PATH=./data/brain.sqlite`; the path is configurable but no shared-volume, multi-writer, distributed database, or replica-coordination contract is present in the inspected source/configuration.
- The source proves that each invocation of this entrypoint opens one local SQLite connection and starts one loopback-bound HTTP server. It does **not** prove that the deployed system runs only one process or one host; process count, supervisor behavior, host/volume durability, filesystem semantics, and backup/restore behavior remain **UNKNOWN**.

### Directory source topology (verified)

- Worker PR #750 binds `TENANT_DIRECTORY` as a Cloudflare Durable Object namespace in `cloud-engineering-connector/wrangler.toml`.
- `identity/tenant-directory-adapter.js` obtains a Durable Object stub from that namespace and calls it from within the Worker runtime. The inspected adapter is an in-process Worker integration surface, not a public Backend HTTP endpoint or a Backend-reachable service binding.
- No authenticated Backend-to-Worker/Directory network endpoint or workload-authentication protocol was established by the inspected files. The adapter's existence does not make the Cloudflare Durable Object directly callable from the Node Backend.

### Consequence / fail-closed gate

1. Do not implement or claim a multi-replica replay/challenge store using the current local SQLite file until deployment topology and storage semantics are independently evidenced.
2. Do not wire Backend directly to the Worker adapter or assume a Cloudflare service binding is available from Node. A separately authenticated, bounded Worker ingress/API or an explicitly supported private transport must be designed and threat-reviewed first.
3. For the current candidate, Actor-scoped routes remain disabled. The existing single-process SQLite transaction boundary may be evaluated for a strictly single-instance test implementation only; it is not approval for production activation or multi-instance correctness.
4. Before any implementation, obtain deployment evidence for process count, host/container model, persistent volume, SQLite filesystem guarantees, failover/restart behavior, and the exact Backend-to-Directory transport. Then run concurrent redemption and process-restart tests against that topology.

**Evidence disposition:** source-level topology = provisionally established; deployed topology and authenticated cross-runtime transport = unknown. No production architecture decision is inferred from source files alone.


### Deployment discoverability and network reachability correction

A second source inspection of the complete PR #2 candidate tree found no checked-in deployment manifest or process supervisor configuration among the repository files (including no Dockerfile, Compose file, Fly/Render/Railway manifest, Procfile, or Wrangler config). This is a bounded repository observation, not proof that no external deployment configuration exists.

The HTTP entrypoint explicitly binds to `127.0.0.1`, not `0.0.0.0` or a public interface. Consequently, a remote Cloudflare Worker cannot reach this listener directly over the network. Any reverse proxy, local tunnel, private network, sidecar, or host-level forwarding path would be external to the inspected repository and remains **UNKNOWN**. The README's local HTTP quick-start does not establish remote reachability.

The default `SQLITE_PATH=./data/brain.sqlite` and the single `openDb()` invocation establish the candidate's local-file persistence model only. SQLite WAL and `busy_timeout=5000` do not establish safe multi-host shared-volume semantics, cross-process failover, or a distributed transaction boundary. Existing receiver-side idempotency is scoped by a database uniqueness constraint, but this alone is not evidence that future receipt challenge consumption, replay claims, protected operations and audit writes share a proven deployment-wide transaction.

**Required evidence before transport or replay implementation:** identify the actual process supervisor and deployment manifest; record listener/proxy topology and TLS termination; identify the persistent volume and filesystem/locking guarantees; establish restart/backup/restore and single-writer behavior; and prove the Worker-to-Backend workload-authenticated path end-to-end in a disposable environment. Until then, no public bind change, proxy assumption, shared-volume claim, or Actor route is authorized.


## 11. MCP Hub ↔ Backend integration topology mismatch — 2026-12-19

A source-level comparison of the current MCP Hub default configuration, its client, its integration workflow, and the stacked `The-Brain` PR #2 candidate found a material integration gap.

### Verified configuration mismatch

- MCP Hub `.env.example` sets `BRAIN_API_URL=http://localhost:3001`.
- MCP Hub `src/brain/client.ts` uses the same `http://localhost:3001` fallback when `BRAIN_API_URL` is unset.
- The-Brain PR #2 candidate `.env.example` defaults `BRAIN_PORT=7071`.
- The-Brain PR #2 candidate `src/http.ts` binds its listener to `127.0.0.1` on that configured port.

Therefore the checked-in defaults disagree on port (3001 vs 7071). In addition, `localhost` inside a separately deployed Hub container/process is that Hub runtime's own loopback namespace; it does not address a separate Backend container/host. Even matching the port does not prove cross-container reachability. The Backend's loopback-only bind prevents direct remote Worker/Hub access absent a separately evidenced local proxy, sidecar, tunnel, or same-host network arrangement.

### Verified integration-workflow provenance mismatch

The Hub workflow `.github/workflows/backend-contract-integration.yml` currently:
- checks out `mohammadrezayaghoobi123-dev/Master_Brain` at immutable commit `489d086d38f46165084c7b6c5bf918be83f9fa0a`, not `mohammadrezayaghoobi123-dev/The-Brain` PR #2 candidate;
- provisions PostgreSQL 16 and configures port `8080`, `DATABASE_URL`, `BRAIN_INTEGRATION_URL`, and `BRAIN_INTEGRATION_TOKEN`;
- runs `tests/brain-backend.integration.test.ts` against that pinned checkout.

The inspected The-Brain PR #2 candidate instead uses local SQLite, `BRAIN_PORT=7071`, `API_TOKEN`, and a loopback listener. Consequently, a successful run of this Hub workflow is not evidence of compatibility with The-Brain PR #2, its SQLite schema, or its current HTTP/auth contract. The workflow is a separate historical integration target and must not be counted as proof for this stacked PR chain.

### Required atomic repair before claiming integration

1. Select and record the canonical Backend repository and immutable commit/branch that the Hub is intended to consume. Do not silently mix `Master_Brain` and `The-Brain`.
2. Define a deployment-owned Hub-to-Backend URL and network topology. Do not use `localhost` across isolated containers; do not widen the Backend bind to a public interface as a shortcut.
3. Align port, route prefix, bearer credential name/semantics, health response, error contract, idempotency behavior, and API version from the exact selected Backend source.
4. Replace or split the Hub integration workflow so one named job checks out the exact intended Backend SHA and runs the real Hub client against it. A separate legacy workflow must be labeled as such and must not satisfy the new gate.
5. Add a fail-closed configuration test that rejects placeholder localhost defaults for non-local deployment and asserts the exact expected API contract.
6. Run the cross-repository integration test with the actual selected Backend process, including startup, health, read, write, idempotent retry, timeout, and process restart. Keep it isolated from production data.

**Disposition:** Hub ↔ The-Brain candidate integration = **BLOCKED / NOT PROVEN**. The port mismatch and stale integration-workflow target are source-verified. Actual deployed network topology and selected canonical Backend remain **UNKNOWN**. No runtime config, secret, listener, workflow, merge, or deployment was changed by this evidence update.


### Additional route-level compatibility findings

A direct comparison of the Hub's `src/brain/client.ts` and `CONTRACTS/api_contract.md` with The-Brain PR #2 candidate's `src/http-app.ts`, `src/context.ts`, and `src/tools.ts` shows partial endpoint compatibility but one confirmed functional mismatch:

- **Bearer authentication:** both sides use `Authorization: Bearer ...`; Hub documents `BRAIN_API_KEY` matching Backend `API_TOKEN`. The-Brain additionally requires deployment-owned `BRAIN_API_ORG_ID`, `BRAIN_API_USER_ID`, and `BRAIN_API_PROJECT_ID`; missing or invalid Service Principal configuration fails closed.
- **Health:** both expose public `GET /api/brain/health` with `{status:"ok", version:...}`.
- **Create:** both use `POST /api/brain/entries`; The-Brain validates a strict BrainEntry input and returns the full entry with 200/201. Its optional `Idempotency-Key` is scoped to configured org/project/operation and request hash.
- **Delete:** both expose `DELETE /api/brain/entries/:id`; Hub accepts an empty body or `{ok:true}`, and The-Brain returns a JSON acknowledgement.
- **Search — confirmed blocker:** Hub's `BrainClient.search()` defaults `mode` to `hybrid`. The-Brain PR #2 currently implements only `keyword` and explicitly returns HTTP 501 `UNSUPPORTED_SEARCH_MODE` for `semantic` or `hybrid`. Therefore the Hub's default search call is not functionally compatible with this Backend candidate even if network and credentials are corrected. A caller can request `keyword` explicitly, but this is not the Hub's default behavior.
- **Identity scope:** The-Brain uses one deployment-configured Service Principal for these HTTP routes. This can support a constrained service-to-service integration test, but it is not Actor delegation and does not provide per-user authorization. Hub-supplied `source.user_id` is entry provenance metadata, not authenticated Actor identity.

### Updated integration disposition

The current evidence supports **partial route/schema compatibility** for health, create, delete and the documented Bearer header, subject to a real process-level test. It does not support full Hub compatibility:

1. default URL/port mismatch remains;
2. default search mode is incompatible (Hub hybrid vs Backend keyword-only);
3. the Hub integration workflow still tests a different repository and immutable Backend commit;
4. the Backend Service Principal must be provisioned in the isolated test environment;
5. no deployed network path has been established.

The next implementation must add a dedicated Hub-to-The-Brain compatibility test that exercises the Hub's unmodified defaults and is expected to fail on search until the contract is deliberately reconciled. Do not silently change the Hub default to keyword or claim hybrid/semantic capability where the Backend does not implement it. Decide explicitly whether the Backend must implement hybrid/semantic search or whether the Hub contract and product behavior are being versioned to keyword-only. Until that decision is made, mark search as blocked rather than masking the 501.

**Evidence disposition:** endpoint surface = partially aligned; default search behavior = incompatible; production/deployed connectivity = unknown. No runtime code, Hub branch, secrets, deployment, merge or production setting was changed by this documentation update.
