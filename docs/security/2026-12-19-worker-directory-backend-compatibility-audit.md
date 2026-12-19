# Worker Tenant Directory ↔ Backend Actor Contract Compatibility Audit

**Date:** 2026-12-19  
**Status:** EVIDENCE-BACKED DESIGN AUDIT / NO RUNTIME CHANGE  
**Target:** Backend PR #3, Worker PR #744, current Chat-gpt default-branch Tenant Directory implementation  
**Purpose:** Prevent the proposed Backend Actor delegation profile from assuming interfaces or trust guarantees that the existing Worker/Directory code does not expose.

## 1. Executive finding

A real Tenant Directory implementation exists inside `Chat-gpt/cloud-engineering-connector`; it is not a standalone repository named TenantDirectory. The Worker has an implemented identity/membership/policy path, and PR #744 adds a Cloudflare Access OIDC upstream. However, the current Directory contract is a Durable Object method interface, not a remotely verifiable signed decision protocol for the Backend.

**Critical compatibility gap:** Backend PR #3 currently proposes that Backend independently query a fresh authoritative Directory decision before protected SQL. The inspected Directory exposes `getActiveMembership` and `authorizeProjectAction` through a Worker Durable Object binding, but no authenticated Backend-facing `validateDecision` HTTP/RPC endpoint or signed Directory decision receipt was found. The Backend runtime has no demonstrated binding or network path to this Durable Object.

Therefore, do not implement the proposed Backend verifier by inventing an endpoint, by trusting a caller-provided decision object, or by treating the Gateway's service bearer as an Actor identity.

## 2. Evidence inspected

### Worker / Tenant Directory — default branch source blobs

| File | Blob SHA | Observed responsibility |
|---|---|---|
| `cloud-engineering-connector/identity/tenant-directory.js` | `2551e635a9189702dd5dfadabef62e783ee15571` | Durable Object membership, policy, scope epochs, and append-only audit storage |
| `cloud-engineering-connector/identity/tenant-directory-adapter.js` | `a0efff296235b6b52ab6fcd568f1f0858744b84b` | Tenant-bound Durable Object adapter |
| `cloud-engineering-connector/identity/tenant-context.js` | `e37f6db402505f028f367f15294b72d4ccc876f9` | Trusted authenticator adapter, OIDC issuer+subject identity, membership and policy checks |
| `cloud-engineering-connector/worker.js` | `8911b4fc7df279ecbea7689506e0f814b2414dff` | Worker route; resolves membership and project policy before GitHub API operations |
| `cloud-engineering-connector/wrangler.toml` | `29017471a2589d8dfae43318df1dc39418c57d9a` | `TENANT_DIRECTORY` Durable Object binding in default and staging environments |

### Worker Access OIDC — Draft PR #744 head

- Repository: `mohammadrezayaghoobi123-dev/Chat-gpt`
- PR: `#744`, OPEN / DRAFT / UNMERGED
- Inspected head: `3b4bfd1bf548783c767268b635f78f2a5b09a195`
- `access-oidc.js` blob: `ef136081bd264d509dc27f27b3df6b5782bd792d`
- `access-upstream.js` blob: `bca2e082d90becf02458efebc337ce07d0d8c11f`
- `tenant-context.js` blob: `dbe4d755bb7afb014dbe2ca480be4e7511f6069f`

PR #744 remains draft and is not evidence of live Access configuration, live staging sign-in, or a production identity path.

## 3. Existing Directory contract — exact semantics

### 3.1 Principal identity

The Worker accepts OIDC claims only from its trusted server-side authenticator. The canonical human principal is derived from the tuple `(issuer, subject)` using SHA-256 over the versioned material `["oidc:v1", issuer, subject]`. Email is optional profile metadata in PR #744's updated implementation and is not the identity key.

The Worker then resolves an active membership using:

```text
getActiveMembership({
  principalId,
  tenantId
})
```

The returned membership contains `tenantId`, `principalId`, `membershipId`, `role`, `status`, and integer `version`. Missing, inactive, mismatched, or invalid membership is denied.

### 3.2 Project authorization

The Directory method is:

```text
authorizeProjectAction({
  tenantId,
  principalId,
  projectId,
  action,
  resourceDigest,
  expectedMembershipVersion
})
```

The Directory reads membership, policy rule, and the monotonic policy scope epoch inside a Durable Object storage transaction. It rejects stale membership versions and returns default-deny when membership is inactive or no applicable rule exists.

A successful or denied decision object contains:

- `principalId`
- `tenantId`
- `projectId`
- `action`
- `resourceDigest`
- `membershipId`
- `membershipVersion`
- `policyScopeEpoch`
- `effect`
- `decisionId`
- `policyVersion`
- `policyRuleVersion`

The Worker validates that the decision exactly matches the authenticated principal, tenant context, selected project, action, and computed resource digest. It denies non-`allow` effects and malformed/stale versions before the first protected GitHub API call.

### 3.3 What this does not provide

The returned decision object is an in-process Worker/DO result. The inspected method does not itself return:

- A cryptographic signature or signer key ID.
- An issuer or audience for a Backend resource server.
- Issued-at / not-before / expiry timestamps.
- A Backend-specific delegation token.
- A durable, externally addressable decision-validation endpoint.
- A globally shared replay identifier for Backend request consumption.

A `decisionId` is a trace identifier, not a cryptographic proof. A caller-supplied copy of this object is not authoritative.

## 4. Cryptographic trust planes must remain separate

Three mechanisms exist or are proposed, and they are not interchangeable:

1. **Access OIDC ID token (PR #744):** authenticates the upstream human to the Worker OAuth flow. The verifier supports RS256 and ES256, validates issuer/audience/nonce/JWKS and temporal claims, and returns verified issuer/subject identity. It is not a Backend delegation token. Its current accepted lifetime policy is up to 24 hours with up to 60 seconds clock skew; do not copy those settings into a short-lived Backend assertion without a separate decision.
2. **Tenant Directory admin assertion:** the current `tenant-directory-assertion.js` uses a dedicated HMAC-SHA256 format for the narrow administrative operations `upsertMembership`, `revokeMembership`, and `upsertProjectPolicy`. Its issuer/audience and subject are admin-provisioning-specific. It is not an end-user Actor assertion and must not be reused for Backend authorization.
3. **Orchestrator Worker assertions:** `orchestrator-worker-identity.js` uses a separate HMAC-SHA256 key-set contract for workload/agent operations. It is not an OIDC human identity and must not be repurposed as a Backend Actor proof.

The Backend candidate ES256 delegation assertion is a fourth, currently unimplemented protocol. Its signer, issuer, audience, issuance point, and relationship to the Directory decision remain to be specified against actual runtime interfaces.

## 5. Canonical resource digest incompatibility

The current Worker `tenant-context.js` uses a custom bounded canonical JSON routine before SHA-256. It sorts object keys, normalizes negative zero, rejects non-finite numbers, non-plain objects, accessors, cycles, and excessive depth/size.

Backend PR #3's candidate profile currently names RFC 8785 JSON Canonicalization Scheme. These descriptions are not proven equivalent. If Gateway and Backend compute different canonical bytes, valid authorization will fail; if they normalize security-relevant inputs differently, the resource binding may be ambiguous.

**Required gate:** either promote one shared, versioned canonicalization implementation with test vectors consumed by Worker and Backend, or explicitly version and migrate the existing algorithm. Do not assert RFC 8785 compatibility without differential test evidence.

## 6. Tenant routing and namespace facts

The current adapter binds a Durable Object stub to a selected tenant ID using `TENANT_DIRECTORY.idFromName(tenantId)`, then checks that every method input carries the same tenant ID. Wrangler declares the binding for the Worker and Staging environments.

This proves a source-level Worker binding contract only. It does not prove that:
- The deployed namespace exists and is correctly provisioned in the connected Cloudflare account.
- Backend can call the namespace.
- Staging has live data or working membership records.
- The PR #744 Access OIDC configuration is active.
- The same tenant identifier is canonical across every service and database.

No live Cloudflare resources or secrets were inspected or changed for this audit.

## 7. Backend compatibility matrix

| Backend requirement | Existing Worker/Directory evidence | Disposition |
|---|---|---|
| Stable Actor subject | OIDC issuer+subject-derived principal ID | Source contract exists in PR #744; live path unverified |
| Active tenant membership | `getActiveMembership`, versioned membership | Exists inside Worker DO boundary |
| Project/action authorization | `authorizeProjectAction`, exact resource digest | Exists inside Worker DO boundary |
| Membership freshness | `expectedMembershipVersion` checked transactionally | Exists for each Directory decision |
| Policy revocation / epoch | Monotonic `policyScopeEpoch` and policy rule version | Exists in Directory decision output |
| Signed Backend delegation | None found | Missing |
| Backend audience binding | None found in Directory decision | Missing |
| Backend-accessible freshness check | No Backend-facing RPC/HTTP validation path found | Missing |
| Replay store shared with Backend | None found in Directory contract | Missing |
| Shared canonicalization vectors | Custom Worker algorithm exists; Backend RFC 8785 candidate differs | Unverified / incompatible until tested |
| Action mapping for Brain routes | No shared mapping found for BrainEntry, legacy memory, and audit routes | Missing |

## 8. Required architecture decision before implementation

Two viable patterns exist. Neither is currently implemented end-to-end.

### Pattern A — short-lived Gateway-issued delegation

1. Worker authenticates the Actor through Access OIDC.
2. Worker resolves current membership and project/action policy in Tenant Directory.
3. Only after an `allow` decision, an isolated Gateway signer issues a Backend-audience, action/resource-bound assertion.
4. Backend verifies the signature, exact claims, workload binding, time limits, and resource digest before SQL.

This pattern does not give Backend independent live revocation. Revocation latency is bounded by the assertion lifetime and any explicitly designed revocation mechanism. A 60-second maximum lifetime is a candidate bound, not immediate revocation.

### Pattern B — Backend live Directory decision validation

1. Worker authenticates the Actor and issues a request-bound signed assertion.
2. Backend verifies the assertion and authenticated workload.
3. Before protected SQL, Backend invokes an authenticated internal Directory decision-validation interface.
4. Directory validates current membership version, policy epoch, action, and resource digest.

This requires a real authenticated interface and network/binding path from Backend to Directory. No such interface was found. A public unauthenticated endpoint or caller-supplied decision object is unacceptable.

### Decision gate

Do not choose Pattern A or B silently. Record the revocation SLO, trust boundary, signer ownership, service connectivity, replay transaction boundary, and failure behavior. If immediate revocation is mandatory, Pattern A alone is insufficient.

## 9. Action namespace mapping required

The Backend endpoint matrix classifies routes but does not yet define the exact Directory action identifiers and resource descriptors. Before implementation, create one versioned action registry covering at minimum:

- BrainEntry create, search, stats, recent, and delete.
- Project list and tenant-admin project create.
- Audit ingest and sensitive audit read.
- Legacy memory operations, which remain service-only until migration is explicit.

Each action must specify canonical resource fields, read/write/destructive classification, required tenant/project scope, and compatibility behavior. No wildcard action or implicit admin fallback is permitted.

## 10. Atomic next steps

1. Keep Backend Actor routes disabled; keep PRs Draft and unmerged.
2. Add shared canonicalization test vectors and prove Worker/Backend byte-for-byte agreement.
3. Define the action registry and exact resource descriptor schema for Backend routes.
4. Choose Pattern A or B with explicit revocation and availability semantics.
5. Define a signed Directory decision receipt or authenticated validation RPC only after the chosen trust model is accepted.
6. Implement shared negative contract tests before either runtime adapter.
7. Verify exact-SHA CI in Worker, Hub, and Backend; separately verify live staging only after approved configuration exists.

## 11. Disposition

**CONFIRMED:** Worker source contains a Tenant Directory with membership versions, policy rules, policy scope epochs, and transactional project authorization. PR #744 contains an Access OIDC verifier and integration draft.

**NOT CONFIRMED:** a live Access login, deployed Directory namespace/data, Backend access to Directory, signed Directory decisions, a Gateway-to-Backend delegation issuer, shared replay storage, or cross-repository end-to-end Actor authorization.

**NO OPERATIONAL CHANGE:** this audit is documentation only. No runtime code, schema, secret, key, Access application, Cloudflare binding, deployment, merge, or production state was changed.
