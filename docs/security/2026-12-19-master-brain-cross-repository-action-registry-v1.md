# Master Brain Cross-Repository Action Registry v1

**Date:** 2026-12-19  
**Status:** PROPOSED CANONICAL CONTRACT / NOT RUNTIME ENFORCEMENT  
**Owner candidate:** Backend / Worker identity contract  
**Applies to:** Chat-gpt Worker Tenant Directory, The-Brain Backend, MCP Hub, and future Ledger/Scheduler/Executor/Artifact Authority adapters.

## 1. Purpose and invariants

This registry defines stable action identifiers, authorization scope, resource descriptor shapes, and migration boundaries. It prevents each service from inventing its own interpretation of "read", "write", "admin", or resource identity.

Normative invariants:

1. An action identifier is exact, case-sensitive, versioned by this registry, and never wildcarded.
2. Authorization inputs are the authenticated Actor, authenticated Workload, Tenant, optional Project, Action, and canonical Resource.
3. Caller-supplied tenant/project/resource selectors select a target only; they never prove access.
4. Project-scoped actions require an existing canonical project ID and a current Directory decision.
5. Tenant-scoped actions MUST use a tenant-level authorization interface. They MUST NOT fabricate a project ID, use a magic project sentinel, or inherit admin from a service principal.
6. Workload-only operations remain workload-only; Actor identity in an untrusted payload does not change their provenance.
7. Legacy operations remain service-only until an explicit migration is approved and tested.
8. Unknown action, resource schema version, authorization scope, or policy result means deny.
9. Authorization must complete before protected SQL, object existence checks, GitHub API reads/writes, or data-dependent response differences.
10. Each mutation and its trusted audit record must be transactionally bound to the same verified authorization context.

## 2. Action identifier grammar

Action identifiers use lowercase dot-separated namespaces:

`<domain>.<resource>.<verb>`

Examples: `brain.entry.create`, `project.read`, `project.create`, `audit.read`.

- No wildcard actions.
- No implicit action inheritance.
- No role-name-to-action conversion in service code.
- Any rename or semantic change requires a new registry version and compatibility tests.
- Existing Worker action identifiers are retained exactly where already deployed in source: `project.read` and `project.create_pr`.

## 3. Canonical action registry

### 3.1 Existing Worker actions

| Action ID | Scope | Existing source use | Resource descriptor v1 | Disposition |
|---|---|---|---|---|
| `project.read` | Project | `project_inspect`, `read_project_file` | See §4.1 | Existing; retain |
| `project.create_pr` | Project | `create_change_pr` | See §4.2 | Existing; retain |

The Worker currently binds its authorization request to the fixed allowed repository `mohammadrezayaghoobi123-dev/Chat-gpt`. The registry preserves that fact for the current adapter; it does not grant arbitrary repository access.

### 3.2 Backend Brain API actions

| Route | Proposed action ID | Scope | Resource descriptor v1 | Current runtime |
|---|---|---|---|---|
| `POST /api/brain/entries` | `brain.entry.create` | Project | `{schema:"mb.resource.v1",type:"brain_entry_collection",operation:"create"}` | Static Service Principal only |
| `GET /api/brain/search` | `brain.entry.search` | Project | `{schema:"mb.resource.v1",type:"brain_entry_query",queryDigest,filtersDigest}` | Static Service Principal only |
| `GET /api/brain/stats` | `brain.entry.stats` | Project | `{schema:"mb.resource.v1",type:"brain_entry_aggregate",operation:"stats"}` | Static Service Principal only |
| `GET /api/brain/recent` | `brain.entry.recent` | Project | `{schema:"mb.resource.v1",type:"brain_entry_collection",operation:"recent",filtersDigest}` | Static Service Principal only |
| `DELETE /api/brain/entries/:id` | `brain.entry.delete` | Project | `{schema:"mb.resource.v1",type:"brain_entry",id` | Static Service Principal only |
| `GET /api/projects` | `project.list` | Proposed Actor scope: Tenant; current service path: Project | `{schema:"mb.resource.v1",type:"project_collection",operation:"list"}` | Static Service Principal returns only its configured project because role is `service`; it does not enumerate tenant projects |
| `POST /api/projects` | `project.create` | Tenant | `{schema:"mb.resource.v1",type:"project_collection",operation:"create",requestDigest}` | Current service context is rejected by `project_create` because it requires role `admin`; route is not available to the configured Service Principal |
| `GET /api/audit` | `audit.read` | Project | `{schema:"mb.resource.v1",type:"audit_collection",filtersDigest}` | Current SQL predicate is exactly `orgId = ctx.orgId AND projectId = ctx.projectId`; no tenant-wide enumeration |
| `POST /api/audit/log` | `audit.ingest` | Workload | `{schema:"mb.resource.v1",type:"external_audit_event",eventDigest}` | Workload-only external ingestion; body is untrusted provenance metadata |

`queryDigest`, `filtersDigest`, `requestDigest`, and `eventDigest` are SHA-256 hex digests of their respective canonical descriptors/payloads. Their exact input schemas must be frozen in shared test vectors before implementation. They are not caller-provided authorization evidence: the receiving service recomputes them.

### 3.3 Legacy memory routes

| Route | Action ID | Scope | Disposition |
|---|---|---|---|
| `POST /api/memory/store` | `memory.store` | Workload-only | Remain service-only |
| `POST /api/memory/search` | `memory.search` | Workload-only | Remain service-only |
| `GET /api/memory/recent` | `memory.recent` | Workload-only | Remain service-only |
| `GET /api/memory/stats` | `memory.stats` | Workload-only | Remain service-only |

No Actor fallback, implicit migration, or dual interpretation is permitted. Actor exposure requires a separate schema/tenant ownership audit and migration contract.

### 3.4 Other platform domains — reserved, not enabled

The following identifiers are reserved as naming proposals only. They do not assert that the services or authorization interfaces exist:

- `ledger.entry.read`, `ledger.entry.create`, `ledger.entry.reverse`
- `scheduler.task.read`, `scheduler.task.create`, `scheduler.task.cancel`
- `executor.task.submit`, `executor.task.cancel`
- `artifact.read`, `artifact.create`, `artifact.verify`, `artifact.delete`

Each domain must add exact resource schemas, scope, policy mapping, and negative tests before adopting any identifier.

## 4. Resource descriptor schemas

All descriptors are JSON objects with:
- `schema`: exact string `mb.resource.v1`
- `type`: exact registry type
- no duplicate keys, accessors, prototype-bearing objects, cycles, undefined values, non-finite numbers, or unknown properties
- bounded nesting, property count, array length, and encoded byte size
- normalized stable identifiers as defined by the owning domain

### 4.1 Worker project read

`project_inspect`:

```json
{
  "schema": "mb.resource.v1",
  "type": "repository",
  "repository": "mohammadrezayaghoobi123-dev/Chat-gpt",
  "operation": "inspect",
  "branch": null
}
```

`read_project_file`:

```json
{
  "schema": "mb.resource.v1",
  "type": "repository_file",
  "repository": "mohammadrezayaghoobi123-dev/Chat-gpt",
  "operation": "read_file",
  "path": "relative/path",
  "ref": null
}
```

The Worker currently uses these semantic fields. Exact normalization of branch/ref/path and whether absent values are represented as null must be frozen by executable test vectors.

### 4.2 Worker create PR

```json
{
  "schema": "mb.resource.v1",
  "type": "repository_change",
  "repository": "mohammadrezayaghoobi123-dev/Chat-gpt",
  "baseBranch": "feature/cloud-engineering-connector",
  "title": "bounded title",
  "files": [
    {
      "path": "relative/path",
      "contentDigest": "sha256-hex"
    }
  ]
}
```

The current Worker passes `repository`, `baseBranch`, `title`, and `fileResources` to the authorization call. The exact `fileResources` shape and digest semantics must be confirmed from the source implementation before a shared vector is declared normative. This example is a target schema, not a claim that the current Worker already emits this exact shape.

### 4.3 Backend resource identity

For a BrainEntry delete, the descriptor must bind the canonical tenant, project, and stable entry ID. The Backend must resolve and validate identifier syntax before authorization but must not query whether the entry exists until authorization succeeds. The policy decision must bind the same tuple used by the subsequent SQL predicate.

For query/aggregate routes, the descriptor must bind normalized filters, search mode, and bounded query inputs. The exact descriptor schema is pending inspection of the tool validation schemas and must not be guessed from route names.

## 5. Scope-level contract

Three authorization scope classes are defined:

### Project scope

Requires a real canonical `projectId`. The existing Directory `authorizeProjectAction` method can support this class after exact action/resource compatibility is proven.

### Tenant scope

Does not have a project ID. It requires a separate authoritative method such as `authorizeTenantAction` with explicit tenant membership, tenant-admin policy, action, and resource digest. The name is illustrative only; no such method is claimed to exist.

The current Directory method `authorizeProjectAction` MUST NOT be called with a fabricated project ID for `project.list` or `project.create`.

### Workload scope

Requires authenticated Service Principal identity and workload policy. It does not accept an Actor claim from request metadata. Audit ingestion remains workload-only unless a future version introduces a separate verified Actor event envelope.

## 6. Canonicalization and digest profile

The current Worker `tenant-context.js` implements a bounded custom canonical JSON algorithm. Backend PR #3's candidate RFC 8785 requirement is not yet proven byte-compatible.

For v1 interoperability, the registry names the existing Worker behavior `mb-canonical-json-v1` as the candidate compatibility baseline, subject to differential test vectors:
- lexicographically sorted object keys using JavaScript string ordering;
- JSON string escaping and number serialization via ECMAScript `JSON.stringify`;
- negative zero normalized to zero;
- finite numbers only;
- plain objects or null-prototype objects only;
- enumerable own data properties only; no accessors/symbol keys;
- bounded arrays, keys, nodes, depth, and encoded bytes;
- SHA-256 over UTF-8 canonical bytes, lowercase hexadecimal output.

Do not relabel this as RFC 8785 unless a complete differential suite proves equivalence for the accepted input domain. Source-derived positive and negative fixtures are recorded in `docs/security/2026-12-19-canonicalization-conformance-vectors-v1.md`; they are not yet executed cross-runtime. The Worker implementation's current hard limits must be extracted into shared executable tests rather than silently changed. Backend `brain-entry-request-v1` idempotency hashing is a distinct domain-separated purpose and MUST NOT be reused as a Directory resource digest.

Every repository must pass the same golden vectors, including:
- nested objects with reordered keys;
- Unicode and supplementary-plane keys;
- escaped strings and control characters;
- integers, decimals, exponent notation, and negative zero;
- empty objects/arrays and null;
- duplicate-key rejection at the JSON parser boundary;
- accessors, symbols, sparse arrays, prototypes, cycles, non-finite numbers, over-depth and over-size inputs.

## 7. Required Directory interface extensions

The current Tenant Directory source exposes project-scoped authorization. This registry identifies two separate interface needs:

1. **Tenant-level authorization** for `project.list` and `project.create`, including a tenant-admin policy decision and no fabricated project ID.
2. **Backend-verifiable decision freshness** if the chosen integration architecture requires Backend-side revocation checks. This must be an authenticated internal interface or a cryptographically verifiable receipt with a documented trust root, not a caller-supplied object.

These are gaps, not implemented APIs. Do not implement a guessed method name or endpoint.

## 8. Route enforcement matrix

| Route class | Required proof | Must deny when |
|---|---|---|
| Public health | None; response data-free | Any tenant, identity, or operational secret leaks |
| Project-scoped Actor read/write | Service bearer + verified Actor delegation + fresh project policy decision | Any proof missing/mismatched/stale |
| Tenant-scoped project list/create | Service bearer + verified Actor delegation + tenant-level policy decision | Tenant-level interface unavailable or not allow |
| Legacy memory | Service bearer + provisioned workload only | Any Actor fallback or caller identity substitution |
| Audit ingestion | Authenticated workload + schema/provenance controls | Workload invalid or event schema invalid |
| Audit read | Service bearer + verified Actor delegation + explicit project/tenant audit policy | Scope unspecified or decision unavailable |

Every deny-path test must instrument DB and assert zero protected SQL and zero existence probes.

## 9. Compatibility and rollout

- Registry adoption is additive and design-only.
- Existing Worker action IDs are not renamed.
- Backend action IDs are proposals until route resource schemas and shared tests are committed.
- No live Actor access is enabled by this registry.
- Rollout requires all consumers to recognize the exact registry version before any Actor route is enabled.
- Unknown registry version/action fails closed.
- Rollback disables Actor-scoped route admission; it does not weaken workload authentication or revert to caller-provided identity.
- Legacy memory stays service-only until a separately reviewed migration.

## 10. Acceptance gates

1. Exact route/action mapping reviewed against source code and input validators.
2. Exact Worker resource descriptors captured from runtime call sites.
3. Tenant-scope interface design approved separately from project-scope authorization.
4. One shared canonicalization implementation or byte-identical implementations proven by golden vectors.
5. Gateway, Hub, Backend and Directory conformance tests pass at exact commit SHAs.
6. Negative tests prove no protected SQL/API call occurs before successful authorization.
7. Cross-tenant, cross-project, stale-membership, stale-policy, replay, wrong-action, wrong-resource, and wrong-workload tests pass.
8. No live configuration or deployment until explicitly authorized and evidence-backed.



## 12. Source-level correction and exact Worker resource shape

A second pass over the Worker call sites narrows the classification of `project.create_pr`:

- The operation explicitly requires `principal.id === "service:shared-mcp-bearer"` and `principal.type === "service"`.
- It then calls the existing project-scoped Directory authorization with action `project.create_pr`.
- It is therefore **workload-only at the caller identity boundary**, while still **project-scoped at the Directory policy boundary**. It is not a human Actor write action.
- It must not be represented as an Actor-delegated write in the current Worker integration.

The current Worker resource passed for PR creation is exactly shaped as:

```json
{
  "repository": "mohammadrezayaghoobi123-dev/Chat-gpt",
  "baseBranch": "feature/cloud-engineering-connector",
  "title": "normalized title",
  "files": [
    {
      "path": "relative/path",
      "contentSha256": "lowercase sha256 hex",
      "size": 123
    }
  ]
}
```

The `size` is UTF-8 byte length of the file content; `contentSha256` is SHA-256 over the UTF-8 file content. The Worker validates paths, duplicate paths, per-file size, total size, blocked paths, base branch, title, and summary before Directory authorization and before GitHub write side effects.

For `project.read`, the current Worker uses one action identifier for both operations but distinct resource descriptors:
- inspect: `{repository, operation:"inspect", branch: branch || null}`
- read file: `{repository, operation:"read_file", path, ref: ref || null}`

The resource descriptor is computed before the first GitHub API read. The current Worker action mapping is therefore narrower and more precise than a generic "project read/write" permission.

The Backend route resource schemas in §3.2 remain proposals pending full review of every Zod input schema and route-specific normalized descriptor. In particular, `brain.entry.search` must bind the normalized `q`, `mode`, optional `type`, normalized `tags`, and `limit`; `brain.entry.create` must bind the parsed BrainEntry payload while treating `source.user_id` as untrusted provenance metadata, never Actor identity. The digest must be recomputed by the Backend.

## 13. Disposition

**PROPOSED / DESIGN ONLY.** This registry is not runtime enforcement and does not authorize any Actor route. Existing service-only behavior remains unchanged. No secrets, keys, database migrations, Access applications, live bindings, deployments, merges, or Production changes are included.


## 14. Backend release dependency chain and default-branch exposure

The current repository default branch `main` still contains the legacy `src/context.ts` resolver that trusts `x-org-id`, `x-user-id`, `x-user-role`, and `x-project-id`, including a default administrator identity. This was confirmed by fetching `main/src/context.ts` (blob `1e9d693ef2910a4ab34f1547de3a7f97382a1505`). This is a **confirmed default-branch exposure**, not a defect in the current PR #3 head.

The repair is already staged in the following dependency chain:

1. **PR #1** `fix/backend-http-auth-boundary-20261218` → `main`: replaces caller-controlled HTTP identity with a fixed, deployment-owned Service Principal and fail-closed Bearer authentication.
2. **PR #2** `feature/backend-hub-contract-v1-20261218` → PR #1 branch: builds the Hub v1.2 contract on the repaired HTTP boundary.
3. **PR #3** `design/backend-actor-delegation-contract-20261219` → PR #2 branch: adds Actor delegation protocol, compatibility audits, and this Action Registry.
4. **PR #4** tenant-scoped storage-size repair and **PR #5** audit provenance repair are also stacked on PR #2/PR #4 respectively; their order must be preserved.

PR #1 is OPEN / DRAFT / UNMERGED. Its head commit is `e5c230f10ef58f569472ec757a8f5d964c487876`; its base is the current main commit `a7717602ed448d9e121f271434df0a1c1fa087bb`. Until the chain is merged in dependency order, the default branch continues to expose the legacy header-derived identity resolver. Do not claim the fix is active in main.

PR #2 head `21f3797dcd5f780c85cbcdd96fac5d67ac5f5828` CI run `50372938710` completed successfully. PR #3 head `20e1d55257d2384db784cb5ec416fe3726692fb2` CI run `50405986569` completed successfully; Node 22 and Node 24 jobs both passed build, tests, and dependency audit. These results validate the tested branch snapshots, not deployment or main-branch remediation.



## 15. Canonicalization evidence pointer

The source-derived Worker positive vectors and required rejection cases are recorded in `docs/security/2026-12-19-canonicalization-conformance-vectors-v1.md`. These vectors establish the intended byte sequence and digest fixtures for future executable tests; they do not establish that Backend and Worker currently pass them. Existing Backend idempotency hashes remain unchanged.


## 16. Backend project and audit scope correction from implementation

A source-level pass over `The-Brain/src/tools.ts` at PR #2 head `21f3797dcd5f780c85cbcdd96fac5d67ac5f5828` establishes:

- `project_list`: when `ctx.role !== "admin"`, returns only the row matching both configured `orgId` and configured `projectId`. The current HTTP Service Principal role is `service`, so it does not enumerate all projects in the tenant. Tenant-wide Actor `project.list` remains a future policy-controlled capability.
- `project_create`: explicitly throws 403 unless `ctx.role === "admin"`. The HTTP Service Principal is fixed to role `service`, so this route is denied for the current service principal. No current runtime project-create capability is claimed.
- `audit_list`: SQL scopes rows by both configured `orgId` and `projectId`; classify it as Project scope, not tenant-wide.
- BrainEntry create/search/recent/stats/delete and legacy memory methods use the fixed service context's `orgId` and `projectId`. They are currently service-scoped and project-bound; Actor-specific dynamic scope is not implemented.

These current runtime semantics are distinct from the future proposed Actor action scopes in §3.2. The registry must not be read as enabling these future Actor capabilities.


## 17. Tenant-level Directory extension implementation status

Worker PR #750 implements the first runtime slice of the tenant-level extension described in `docs/security/2026-12-19-tenant-level-authorization-extension-v1.md`:

- additive Directory schema v3 with separate tenant action policy and epoch tables;
- `authorizeTenantAction`, `upsertTenantPolicy`, and tenant-bound adapters;
- compare-and-swap policy versioning, append-only audit provenance, and monotonic tenant-action epochs;
- atomic invalidation of active tenant policies on membership suspension or revocation.

Latest Worker implementation/refactor head: `f37fc87157a74165b4263207e29e64460357b3fb`; Connector CI run `50414802807` passed 200/200 tests across 27 files, npm audit 0 vulnerabilities, syntax and Wrangler validation/dry-run checks. Staging post-deploy smoke was skipped. SonarQube re-analysis after fixture deduplication reported Quality Gate PASSED.

This does **not** establish a cryptographically authenticated Backend decision. Directory `decisionId` remains a trace identifier; Backend MUST NOT treat the internal decision object as a signed receipt. Worker PR #750 remains Draft and stacked on PR #744. No Actor tenant route is enabled.

## 18. Directory decision receipt and Backend verification gate

The candidate receipt contract is specified in `docs/security/2026-12-19-directory-decision-receipt-contract-v1.md`. It defines the ES256 compact-JWS profile, closed claim schema, Backend-generated one-use request challenge, request/resource binding, short-lived validity, key rotation, replay claim, and transaction atomicity requirements.

The following are explicit blockers, not assumptions:

- exact issuer and Backend audience identifiers;
- authenticated Backend-to-Directory workload channel;
- approved KMS/HSM or remote signer and key lifecycle;
- authenticated JWKS distribution and emergency revocation;
- Backend challenge/replay storage sharing the authoritative transaction with protected operations;
- revocation SLO, clock skew, and maximum receipt lifetime.

The contract remains a candidate design. Backend Draft PR #7 now implements a pure ES256 receipt verifier and adversarial test vectors only; latest head `58c1b4ddd1f34aa01dc0ae5602a1da2c7900a713` passed Node 22/24 CI run `50415194248` with 46/46 tests and npm audit 0 vulnerabilities, and independent review has zero open findings. No private key, signer, JWKS endpoint, challenge store, replay-consumption transaction, Directory issuance endpoint, or Backend Actor runtime is implemented. Actor routes remain disabled until the complete cross-repository chain passes adversarial tests.

## 19. Current security scan disposition

Worker PR #750 latest full-history run `50414802810` completed with failure: 10,723 commits scanned and 17 historical `generic-api-key` baseline matches. The PR-diff scan found no new matches, and merge-resolution coverage completed for 242/242 eligible merges, zero unsupported and zero unscanned. The 17 finding identities (commit + path + rule) exactly match the immediately preceding PR #750 run `50409502178`; no new or changed finding coordinates appeared. Earlier manual review of the same 17 contexts classified them as prose, public hashes, rule fingerprints/regex or deterministic test fixtures and identified no production credential. The full-history baseline is nevertheless **not clean** under the current clean-baseline gate. Do not describe this scan as passed.
