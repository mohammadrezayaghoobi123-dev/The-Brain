# Backend Actor Delegation Protocol Profile v1 — Candidate

**Status:** CANDIDATE PROFILE / NOT IMPLEMENTED  
**Date:** 2026-12-19  
**Parent:** Backend Actor Delegation Contract v1  
**Applies to:** Draft Backend PR #3 branch `design/backend-actor-delegation-contract-20261219`  
**Change class:** Design-only; no runtime code, migration, secrets, key material, live configuration, or deployment.

## 1. Design objective

Define one unambiguous, interoperable representation for a Gateway-issued Actor delegation assertion. The profile preserves two independent proofs:

1. The existing Backend service bearer authenticates the calling workload.
2. The signed Actor assertion authenticates the human Actor and binds the authorization decision to one Backend audience, tenant, project, action, resource, and calling Gateway.

Neither proof substitutes for the other. A caller cannot mint or modify either identity.

## 2. Candidate cryptographic profile

| Property | Candidate requirement |
|---|---|
| Serialization | Compact JWS |
| Algorithm | ES256 only (ECDSA P-256 with SHA-256) |
| JOSE header `typ` | `JWT` |
| JOSE header `kid` | Required, opaque key identifier |
| Key type | EC / P-256 public verification key |
| Symmetric signing | Prohibited |
| `alg=none`, algorithm negotiation, fallback | Prohibited |
| Key source | Issuer-controlled JWKS location pinned in Backend deployment configuration |
| Key discovery from token | Prohibited |
| Redirects while retrieving JWKS | Prohibited |
| Unknown `kid` | One bounded refresh of the already-pinned JWKS source; otherwise reject |
| Duplicate `kid` values | Reject the JWKS set as ambiguous |
| Multiple matching keys | Reject as ambiguous |
| JWKS response | HTTPS, bounded response size, bounded key count, strict JSON/schema validation |

ES256 is selected as the candidate interoperable asymmetric profile because it avoids a shared signing secret between Gateway and Backend and is supported by standard JOSE implementations. This is a protocol selection, not proof that the current Gateway runtime, key custody service, or deployment configuration is ready.

The Backend MUST pin the issuer and JWKS source independently of token contents. It MUST NOT follow a `jku`, `x5u`, embedded JWK, or other token-supplied key locator. The accepted key set MUST contain only public verification material. Private signing material MUST remain outside the Backend.

## 3. Required claims

The candidate payload is a strict allowlisted schema. Unknown critical claims, wrong types, duplicate JSON members, oversized strings, and unsupported nested objects are rejected.

| Claim | Type | Meaning / validation |
|---|---|---|
| `iss` | string | Exact configured Gateway issuer |
| `sub` | string | Stable Actor subject; identity key is the pair `(iss, sub)` |
| `aud` | string | Exact single Backend API audience |
| `iat` | integer | Issuance time in Unix seconds |
| `nbf` | integer | Not-before time in Unix seconds |
| `exp` | integer | Expiration time in Unix seconds |
| `jti` | string | At least 128 bits of cryptographically secure randomness, encoded canonically |
| `act` | object | Gateway workload actor: exact configured `iss` and `sub` |
| `tenant_id` | string | Canonical tenant identifier resolved by the authoritative Directory |
| `project_id` | string | Canonical project identifier resolved by the authoritative Directory |
| `membership_id` | string | Stable Directory membership record identifier |
| `membership_version` | string | Exact membership revision used for the decision |
| `decision_id` | string | Directory decision identifier |
| `policy_version` | string | Policy bundle/rule version used |
| `scope_epoch` | string | Tenant/project authorization epoch |
| `action` | string | One exact action identifier; no wildcard |
| `resource` | object | Canonical resource type and stable resource identifier |
| `resource_digest` | string | SHA-256 digest of RFC 8785 canonical JSON for the action + resource binding |

Email, display name, and profile metadata are non-authoritative. They MUST NOT affect identity, tenant selection, role, membership, or policy.

The `act` claim identifies the Gateway workload that issued the delegation. Backend validation MUST additionally bind that Gateway identity to the independently authenticated service principal. Merely receiving a syntactically valid `act` claim is not sufficient.

## 4. Time and audience rules

- Maximum `exp - iat`: 60 seconds.
- `nbf <= iat < exp` is mandatory.
- Clock-skew allowance: at most 5 seconds, applied consistently and covered by boundary tests.
- `iat` more than 5 seconds in the future: reject.
- `nbf` more than 5 seconds in the future: reject.
- `exp` older than current time minus the allowed skew: reject.
- Any missing, non-integer, overflowed, or contradictory time claim: reject.
- `aud` MUST be a single exact string; arrays, wildcard audiences, and audience aliases are rejected.
- The Backend audience is deployment configuration and cannot be selected by the caller.

These limits are candidate protocol constants. Changing them requires a versioned contract update and tests, not a runtime environment override.

## 5. Directory freshness and revocation

A valid Gateway signature does not prove that membership remains active. The following are therefore separate mandatory checks:

1. Gateway performs OIDC verification and obtains an authoritative Directory allow decision before minting the assertion.
2. Backend independently verifies the assertion signature and claims.
3. Before protected SQL or resource-existence checks, Backend calls an approved authoritative Directory decision-validation interface using `decision_id`, `membership_id`, `membership_version`, `policy_version`, `scope_epoch`, `tenant_id`, `project_id`, `action`, and `resource_digest`.
4. Directory must affirm that the decision is still active and matches the exact requested tuple.
5. Timeout, network error, malformed response, unknown decision, stale version, revocation, or policy-epoch mismatch means deny.

No endpoint path, API token, cache lifetime, or Directory response signature is invented here. The Directory interface is an implementation blocker until its actual repository contract and trust model are inspected and approved. A Gateway-signed stale decision alone is not sufficient for immediate revocation semantics.

Cross-request positive authorization caching is prohibited in v1. A request-local validated result may be reused only within that one request after all checks complete.

## 6. Replay and retry semantics

- Each HTTP attempt carries a fresh `jti`; reusing the same assertion for another attempt is rejected.
- A retry after a timeout obtains a new assertion and a new `jti`, but may reuse the same scoped `Idempotency-Key`.
- Replay uniqueness is scoped by issuer + `jti`; tenant scope is not used to weaken global uniqueness.
- The replay claim and the protected operation must be atomic in the same authoritative transactional store. If this cannot be guaranteed, Actor-scoped operations remain disabled.
- For a mutation, the replay claim, idempotency record, mutation, and trusted audit row must commit or roll back together.
- For a read, the replay claim and read result must share a transaction; failed authorization must not leave a successful-use record that changes later behavior unless the protocol explicitly records a security event separately.
- Replay records are retained at least until `exp` plus maximum clock skew and operational retry margin.
- An idempotency replay may return only the original response for the same tenant, project, operation, and request fingerprint. A different fingerprint returns conflict without disclosing the prior payload.

The current SQLite deployment topology and transaction boundaries must be verified before this atomicity requirement can be claimed as satisfied.

## 7. Resource binding and canonicalization

The Gateway and Backend MUST use the same versioned canonicalization rules:

- UTF-8 JSON canonicalized according to RFC 8785.
- Duplicate object keys rejected before canonicalization.
- Resource type and identifier are mandatory and normalized according to the resource contract.
- Action is included in the digest input.
- Tenant and project identifiers are included in the digest input.
- The Backend recomputes the digest from the route-resolved resource and verified immutable context; it never trusts a caller-supplied digest as proof.
- A resource digest mismatch is denied before querying whether the target object exists.

The exact canonical descriptor schema is endpoint-specific and must be added to the shared Worker/Hub/Backend contract tests before implementation.

## 8. Validation order

The order is normative:

1. Validate the existing service bearer and configured service-principal record.
2. Enforce request/header size limits and strict assertion parsing.
3. Enforce the fixed JOSE header profile and verify ES256 signature using the pinned key set.
4. Verify exact issuer, audience, Gateway actor binding, Actor subject, and time bounds.
5. Resolve the requested route action and canonical resource without querying protected data.
6. Recompute and compare the resource digest.
7. Obtain a fresh authoritative Directory decision for the exact tuple.
8. Atomically claim `jti` in the authoritative replay store.
9. Establish immutable Actor + Workload + Tenant + Project + Action + Resource context.
10. Execute scope-bound SQL and transactionally persist mutation/idempotency/audit where applicable.

Any failure before step 10 MUST prevent protected SQL, object-existence probes, search, stats aggregation, or data-dependent response differences.

## 9. Key rotation and compromise

- Each key has a unique `kid` and an explicit activation/retirement state in the issuer's key lifecycle.
- The issuer publishes the next public key before signing with it.
- Backend may accept only keys in the pinned issuer's validated JWKS.
- A retired or compromised key is rejected after an authoritative key-set refresh; if refresh cannot establish the current set, fail closed.
- Emergency key revocation must have a documented operator path and measurable propagation bound.
- Private key generation, custody, backup, access policy, and rotation authority remain unresolved. Do not generate a key in a developer workstation, repository, CI log, or Backend environment as a workaround.

## 10. Required conformance tests

A shared protocol test suite MUST be runnable against Gateway and Backend implementations and include:

- ES256 valid signature; wrong key; wrong curve; wrong algorithm; `none`; HS/RS confusion; malformed JOSE; duplicate header/payload members.
- Unknown, duplicate, retired, and compromised `kid`; JWKS redirect; oversized JWKS; malformed JWKS; refresh timeout.
- Exact issuer/audience mismatch; array audience; wrong `act` workload; Actor subject/email substitution.
- Missing, future, expired, overlong, non-integer, and boundary timestamps.
- Invalid, repeated, and low-entropy `jti`; concurrent duplicate assertion requests.
- Directory deny, stale membership, revoked membership, policy change, scope epoch change, timeout, malformed response, and unavailable Directory.
- Resource digest mismatch, canonicalization mismatch, wrong route action, tenant, project, resource type, and resource ID.
- Retry with fresh `jti` and same idempotency key; conflicting payload; cross-tenant idempotency collision.
- Database instrumentation proving no protected SQL executes before successful Directory validation and replay claim.
- Existing Service Principal-only clients remain unable to impersonate an Actor.

Every negative test must assert both the response and the absence of protected database access.

## 11. Explicit blockers and non-claims

The profile does not establish that any of the following exists or is operational:

- A KMS/HSM or approved remote signer for ES256 private keys.
- A deployed Gateway issuer or pinned JWKS endpoint.
- A Backend Directory decision-validation interface.
- A durable replay store with transaction semantics shared by all Backend instances.
- A canonical resource schema implemented identically across repositories.
- A production-ready cross-repository conformance suite.

Until each dependency is evidenced, the profile remains a candidate and Actor-scoped routes stay disabled. Do not create secrets, bindings, Access applications, or deployments under this document.

## 12. Disposition

**CANDIDATE / DESIGN ONLY.** This file narrows the protocol design but does not authorize runtime enablement. Any deviation requires a versioned amendment, threat-model review, negative tests, and exact-SHA CI evidence.
