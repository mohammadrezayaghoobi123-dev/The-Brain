# Cross-Repository Actor Delegation Compatibility Audit — 2026-12-19

**Status:** SOURCE-VERIFIED COMPATIBILITY AUDIT / NO RUNTIME CHANGE  
**Scope:** Chat-gpt Worker + Tenant Directory candidate, Backend PR #3 candidate  
**Purpose:** Establish which identity and authorization capabilities actually exist, distinguish separate token domains, and identify the missing Gateway-to-Backend delegation bridge.

## 1. Exact sources inspected

| Component | Repository / ref | File | Blob SHA |
|---|---|---|---|
| Worker Access OIDC | `mohammadrezayaghoobi123-dev/Chat-gpt`, PR #744 head `3b4bfd1bf548783c767268b635f78f2a5b09a195` | `cloud-engineering-connector/identity/access-oidc.js` | `ef136081bd264d509dc27f27b3df6b5782bd792d` |
| Worker Access upstream | same PR #744 head | `cloud-engineering-connector/identity/access-upstream.js` | `bca2e082d90becf02458efebc337ce07d0d8c11f` |
| Worker tenant context | same PR #744 head | `cloud-engineering-connector/identity/tenant-context.js` | PR diff file `dbe4d755bb7afb014dbe2ca480be4e7511f6069f` |
| Tenant Directory | Chat-gpt `main` at `c17d5385a62d2d1ea3be7ff7577b52be7ffafb8b` | `cloud-engineering-connector/identity/tenant-directory.js` | `2551e635a9189702dd5dfadabef62e783ee15571` |
| Tenant Directory adapter | Chat-gpt `main` | `cloud-engineering-connector/identity/tenant-directory-adapter.js` | `a0efff296235b6b52ab6fcd568f1f0858744b84b` |
| Worker internal assertion | Chat-gpt `main` | `cloud-engineering-connector/orchestrator-worker-identity.js` | `fc3adc086a0ae596a1df0c2c651ffe6a604b6743` |
| Shared hybrid identity contract | PR #744 head | `docs/security/2026-12-18-hybrid-identity-contract-v1.md` | `6dfe1a625be0c3ec23c9abe436aedf1310a463da` |
| Backend delegation profile | The-Brain PR #3 head `a3e37699bf5203d42fee297db1b71a810bf31923` | `docs/security/2026-12-19-backend-actor-delegation-protocol-profile-v1.md` | `88d3fbf1cbf1fd5edf366bcaf964f1b4e1df83b6` |

## 2. Findings — supported by source

### 2.1 Access OIDC verifies the upstream human identity

The Worker Access verifier:
- Accepts upstream OIDC ID-token algorithms RS256 and ES256.
- Fetches a bounded JWKS document from the configured issuer origin, refuses redirects, and rejects ambiguous matching keys.
- Verifies signature, issuer, audience/authorized-party, nonce, subject, and time claims.
- Returns an identity based on verified issuer + subject. Email is optional profile metadata.
- Does not itself create a Backend-audience delegation assertion.

The Access upstream performs OAuth authorization-code exchange with PKCE S256, browser-bound transaction state, nonce, and explicit consent before calling the application authorization completion flow.

**Boundary:** This is verification of the identity provider's ID token. Forwarding that ID token to Backend as an authorization grant would be incorrect: its audience is the OAuth client, not the Backend API, and it does not bind a specific Backend action/resource or current Directory decision.

### 2.2 Tenant Directory already exposes useful decision evidence

The existing Tenant Directory Durable Object provides:
- `getActiveMembership({tenantId, principalId})`, returning membership ID, role, status, and monotonic membership version.
- `authorizeProjectAction({tenantId, principalId, projectId, action, resourceDigest, expectedMembershipVersion})`.
- The authorization result contains principal, tenant, project, action, resource digest, membership ID/version, policy scope epoch, effect, decision ID, policy version, and policy-rule version when a rule matches.
- Revocation increments membership version and disables affected active policy rules.
- Policy upsert advances a monotonic policy-scope epoch.
- The authorization lookup reads membership and current policy in a Durable Object transaction and defaults to deny.

The Worker adapter binds a Directory Durable Object stub to one selected tenant and rejects tenant-scope mismatches.

**Important:** The actual Directory interface currently performs a fresh authorization evaluation; it does not expose a generic `validateDecision(decisionId, ...)` endpoint. A Backend integration must either call a narrowly scoped trusted Worker decision broker that re-runs this exact Directory evaluation, or introduce and test an explicit Directory validation API. It must not pretend that the generic method already exists.

### 2.3 Existing HMAC assertion is a separate trust domain

The existing `orchestrator-worker-identity.js` assertion:
- Uses HMAC-SHA-256.
- Has issuer `chat-gpt111-worker` and audience `orchestrator-ledger`.
- Is scoped to Worker/Ledger operations and worker roles.
- Is not an Access OIDC ID token.
- Is not a Backend Actor delegation token.

The Tenant Directory provisioning assertion is another distinct HMAC protocol with issuer `tenant-directory-admin` and audience `tenant-directory`; it authorizes privileged Directory administration, not end-user resource access.

These protocols must remain separate. Their HMAC algorithms do not contradict the candidate ES256 Backend delegation profile because they have different issuers, audiences, subjects, and purposes. Reusing either token or its key for Backend Actor delegation is prohibited.

## 3. Cross-repository compatibility matrix

| Contract concern | Worker / Directory evidence | Backend profile requirement | Result |
|---|---|---|---|
| Stable Actor identity | OIDC issuer + subject | issuer + subject, not email | Compatible |
| Upstream OIDC signature | RS256 / ES256 verifier | ES256 candidate for downstream delegation | Compatible in cryptographic capability; not the same token |
| Backend delegation signer | No Gateway-to-Backend assertion minting was found in inspected source | Gateway-issued signed assertion | **Missing** |
| Backend-specific audience | OIDC token audience is OAuth client; Ledger token audience is orchestrator-ledger | Exact single Backend audience | **Missing** |
| Workload binding | Worker has service/workload separation; existing Ledger assertion is distinct | Delegation assertion bound to authenticated Backend caller | **Not yet demonstrated** |
| Membership freshness | Directory returns monotonic membership version; revocation increments it | Fresh Directory validation before protected SQL | Semantically available; Backend broker/interface missing |
| Policy freshness | Directory returns decision ID, policy version, rule version, scope epoch | Exact action/resource decision checked before SQL | Semantically available; cross-service validation bridge missing |
| Resource binding | Directory evaluates SHA-256 resource digest | Backend recomputes same canonical digest | **Canonicalization parity unproven** |
| Replay | Worker/Ledger assertion includes jti; no Backend replay transaction proven | Backend replay claim atomic with operation | **Missing for Backend** |
| Key lifecycle | Access provider JWKS verification; separate HMAC key sets for internal protocols | Backend pinned issuer/JWKS and bounded rotation | Provider key verification exists; Gateway delegation key custody/signing missing |
| Cross-repo CI | Worker PR #744 CI passed; staging smoke skipped | Exact-head cross-repo conformance suite | **Missing** |

## 4. Correct integration shape

The supported integration path is:

1. Worker verifies the Access OIDC ID token. It retains issuer + subject as the stable Actor identity; email remains non-authoritative.
2. Worker resolves the active Tenant Directory membership and performs a fresh project/action/resource authorization evaluation.
3. A dedicated, trusted Gateway delegation component authenticates the Worker Service Principal independently and mints a short-lived assertion for the exact Backend audience and exact operation/resource tuple.
4. Backend independently authenticates the service bearer, verifies the Gateway signature, validates the assertion claims, and obtains a fresh authoritative Directory decision through an explicitly defined trusted broker/API before any protected SQL.
5. Backend recomputes the resource digest and enforces tenant/project predicates in the SQL operation.
6. Replay claim, idempotency receipt, mutation, and trusted audit are committed atomically in the authoritative transaction store.

The Worker must not forward the raw Access ID token as Backend delegation. The existing Ledger HMAC assertion must not be repurposed. Directory admin HMAC must not be repurposed. No shared signing key is introduced between these domains.

## 5. Exact blockers before implementation

1. Specify the Gateway-to-Backend assertion issuer and signing authority. Decide whether it is a dedicated ES256 signer or a separately approved alternative; document key custody, rotation, and emergency revocation.
2. Define the Backend-specific audience URI and exact delegation claims, including the authenticated Gateway workload identity.
3. Define a trusted Directory decision broker contract. Candidate request fields: Actor issuer+subject, tenant, project, action, canonical resource digest, expected membership version. Candidate response fields: allow/deny, membership ID/version, decision ID, policy version, policy-rule version, policy scope epoch. Bind response authenticity and transport identity.
4. Define canonical resource descriptor schemas and cross-language test vectors. The current Directory and Worker canonicalization implementations must be compared against the Backend implementation; do not assume equal hashes from the same label alone.
5. Select an authoritative replay/idempotency transaction store and prove its atomicity across all Backend instances.
6. Add shared positive and negative conformance vectors consumed by Worker, broker, Hub, and Backend.
7. Only then implement a disabled-by-default Backend verifier and no-SQL-before-authorization tests.

## 6. CI and release evidence at audit time

- Backend PR #3 exact head `a3e37699bf5203d42fee297db1b71a810bf31923`: Node 22 and Node 24 Build/tests/dependency-audit jobs both completed successfully (run `50402064798`). This is a docs-only change and does not prove runtime Actor authorization.
- Worker PR #744 exact head `3b4bfd1bf548783c767268b635f78f2a5b09a195`: Worker CI passed; staging post-deploy smoke was skipped (run `50400750347`).
- Worker full-history Gitleaks scan failed on reachable-history findings after PR-diff scan passed (run `50400750443`). This remains a separate release hygiene blocker; no suppressions or history rewrite were applied.
- PR #3 and PR #744 remain Draft / open / unmerged. No deployment or live Access configuration is evidenced by this audit.

## 7. Disposition

**PARTIALLY COMPATIBLE / NOT END-TO-END INTEGRATED.**

The Worker already verifies Access OIDC identity and has a usable Tenant Directory membership/policy decision surface. The missing critical bridge is not another OIDC verifier: it is a trusted, independently authenticated Gateway-to-Backend delegation issuer plus a Backend-callable fresh Directory decision path, common resource canonicalization, and atomic replay enforcement.

Do not describe the Worker-to-Backend Actor chain as implemented, operational, or production-ready until those missing pieces and exact-head cross-repository tests are proven.


## 8. MCP Hub and independent Security Engine boundary

### 8.1 MCP Hub current contract

The inspected MCP Hub default branch is `main` at commit `07c0a5c392a50fbd1b4adde93be033f406e76243`.

Source evidence:
- `src/brain/client.ts` (blob `847199aa1f0c623749227e5ecb1c4b2132e5d6f2`) attaches only `Authorization: Bearer <BRAIN_API_KEY>` to protected Backend requests.
- `CONTRACTS/api_contract.md` (blob `dc6013c1bd578cfd9a93aaac0c9664792c590377`) documents the same shared Bearer contract for every protected Brain route.
- The request body can contain optional `project` and `user_id` metadata, but those fields are not authenticated Actor claims and must not be used for authorization.
- No Actor assertion, delegation chain, tenant-bound authorization context, or per-request identity exchange is present in the inspected HTTP client contract.

**Consequence:** Even after a Gateway signer exists, Hub cannot become Actor-aware merely by changing Backend verification. Hub must obtain a trusted delegated assertion from an approved issuer and forward it over a dedicated, non-caller-controlled channel while retaining independent workload authentication. Until that is implemented, the existing Hub integration remains service-bearer-only.

### 8.2 Independent Trusted Security Engine

The inspected repository `mohammadrezayaghoobi123-dev/master-brain-security-engine` at default-branch commit `1a4efaf72683c1b3309030e663d79cf22d50a1e8` has a README blob `09e0a249a780ed7d53c47b128063734b048523ff` that explicitly describes a bootstrap-only state:
- scanner code is not implemented;
- workflow dispatch is not implemented;
- Sigstore signing is not implemented;
- target-object intake is not implemented;
- the engine does not publish authoritative GitHub Check Runs.

Its README also states that target PR source repositories are untrusted data sources and must not be executed, imported, installed, or built by the trusted engine.

**Consequence:** The independent security/evidence plane is an architecture/bootstrap repository, not an operational verification authority today. It cannot currently be counted as an independent gate, signer, or source of release PASS evidence. Any future integration must preserve its stated isolation model and bind evidence to immutable repository, PR, base/head SHA, policy digest, scanner digest, and run identity.

### 8.3 Current end-to-end chain status

| Boundary | Observed state | Integration status |
|---|---|---|
| Access OIDC → Worker Actor | Verifier and OAuth upstream code present on Draft PR #744; automated tests pass | Code-supported; live staging unknown |
| Worker Actor → Tenant Directory | Membership and policy evaluation interfaces present | Code-supported; deployment and operational freshness unknown |
| Worker → Backend delegation issuer | No implementation found | Missing |
| MCP Hub → Backend Actor propagation | Shared Bearer only | Missing |
| Backend → fresh Directory decision | No Backend-callable trusted broker/API evidenced | Missing |
| Backend SQL → tenant/project scope | Current Backend candidate uses fixed service context | Not Actor-dynamic |
| Trusted Security Engine → independent release evidence | Bootstrap only | Not operational |
| Artifact Authority / task-linked proof | Not established by this audit | Unknown |

This means the present system is not an end-to-end federated Actor architecture. Passing component tests must not be aggregated into an end-to-end PASS.
