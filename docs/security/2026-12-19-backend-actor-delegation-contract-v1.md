# Backend Actor Delegation Contract v1 — Design Gate

**Status:** PROPOSED / NOT IMPLEMENTED  
**Date:** 2026-12-19  
**Parent candidate:** Backend Hub Contract v1.2, commit `21f3797dcd5f780c85cbcdd96fac5d67ac5f5828`  
**Scope:** Contract and acceptance criteria only. No runtime code, database migration, secrets, deployment, or live authorization changes.

## 1. Problem statement

The current canonical Backend HTTP boundary authenticates one deployment-configured service principal using `API_TOKEN`. Its organization, user, role, and project context are loaded from server configuration. The MCP Hub supplies the matching `BRAIN_API_KEY`. This is valid workload authentication, but it does not identify the initiating human Actor and does not support dynamic per-Actor tenant/project authorization.

The Backend must not reinterpret the shared service bearer as a human identity. It must not derive Actor, tenant, project, role, membership, or authorization from caller-controlled headers, request-body fields, or `source.user_id`.

## 2. Non-negotiable identity separation

| Plane | Credential / evidence | Authority | Meaning |
|---|---|---|---|
| Workload | Existing Backend service bearer | Backend deployment configuration | Which trusted service process is calling |
| Actor | Short-lived signed delegation assertion | Approved identity gateway / signer | Which human Actor initiated this operation |
| Membership and policy | Fresh authoritative Directory decision or verifiable decision evidence | Tenant Directory | Whether this Actor may perform this action in this tenant/project/resource |
| Resource scope | Server-validated assertion claims plus canonical resource descriptor | Backend | Which exact object/action is authorized |

A valid workload credential MUST NOT substitute for Actor evidence. A valid Actor assertion MUST NOT bypass workload authentication. Neither identity plane may elevate the other.

## 3. Proposed request contract

For Actor-scoped endpoints, require both:

- `Authorization: Bearer <existing service credential>` — unchanged service/workload authentication.
- `Brain-Actor-Assertion: <compact signed assertion>` — proposed gateway-issued delegation proof.

The header name is a proposal, not a deployed interface. No client may supply a trusted assertion directly. Only the authenticated gateway may mint it after OIDC verification and Directory authorization.

The Backend MUST reject Actor-scoped operations when the assertion is absent, malformed, invalid, expired, not-yet-valid, replayed where single-use semantics apply, or bound to a different audience, tenant, project, action, or resource.

## 4. Required assertion claims

The exact serialization and cryptographic algorithm remain a protocol decision. The minimum semantic claims are:

- `iss`: one pinned gateway issuer identifier.
- `sub`: stable Actor subject; identity key is issuer + subject, never email.
- `aud`: exact Backend service audience; no wildcard or multi-service audience.
- `iat`, `nbf`, `exp`: bounded validity; proposed maximum lifetime 60 seconds, subject to clock-skew tests.
- `jti`: cryptographically random assertion identifier for replay/audit correlation.
- `tenant_id`, `project_id`: canonical authorized scope from Directory, not caller selectors.
- `membership_id`, `membership_version`: exact active membership snapshot.
- `policy_decision_id`, `policy_rule_version`, `policy_scope_epoch`: traceable Directory decision provenance.
- `actions`: explicit, minimal action allowlist; no implicit wildcard.
- `resource_digest`: digest of the canonical resource descriptor and action binding.
- `workload`: expected calling workload identity, bound to the authenticated service principal.

Email, display name, and other profile claims MAY be included as non-authoritative metadata. They MUST NOT be used as identity keys or authorization inputs.

## 5. Backend validation order

The request path MUST execute these checks in order and stop at the first failure:

1. Validate service bearer and server-side service-principal configuration.
2. Parse the assertion under strict size, encoding, and schema limits.
3. Verify signature against a pinned issuer/key set; reject algorithm confusion, `none`, unknown key IDs, redirects, oversized key responses, and untrusted issuers.
4. Verify exact issuer, audience, workload binding, subject, timestamps, and maximum lifetime.
5. Resolve revocation/membership freshness using the authoritative Directory contract or a separately approved, bounded epoch/introspection mechanism. If freshness cannot be established, fail closed.
6. Verify tenant/project membership version and policy epoch have not been superseded.
7. Recompute the canonical resource digest and compare it with the assertion.
8. Verify the requested action is explicitly allowed.
9. Establish immutable request context from the verified assertion.
10. Execute SQL only with predicates bound to that immutable context; append audit evidence in the same transaction where the mutation and audit must be atomic.

No database read, mutation, search, stats aggregation, or object existence probe may occur before authorization for that operation. Error responses must not disclose whether an inaccessible cross-tenant object exists.

## 6. Data and query invariants

- Every Actor-scoped query MUST bind both `orgId/tenantId` and `projectId` from verified context.
- Every mutation MUST bind the Actor subject and the authorization decision to its audit record.
- Idempotency uniqueness MUST include tenant, project, operation, and key; a key collision across tenants must not leak or replay another tenant's response.
- Soft delete, search, recent, stats, and list operations require the same scope enforcement as create/read.
- Existing legacy rows whose ownership cannot be proven MUST remain quarantined or inaccessible to Actor-scoped queries. Do not infer ownership from `source.user_id`, tags, project names, email, or content.
- Existing fixed Service Principal routes remain service-only until each endpoint is explicitly classified and migrated. No implicit fallback from Actor failure to service-wide access.

## 7. Replay, revocation, and retry semantics

- `jti` must be recorded or checked by a durable replay mechanism for operations declared single-use.
- Safe retries must use the existing receiver-side idempotency contract and an immutable request fingerprint. A replay must return only the original result within the same tenant/project/operation scope.
- A membership-version or policy-epoch mismatch MUST reject the assertion.
- If online revocation/freshness cannot be reached, Actor-scoped access MUST fail closed. A stale cached decision is not a silent fallback.
- The protocol must define how long replay records are retained relative to assertion expiry and clock skew before implementation.

## 8. Required adversarial acceptance tests

The implementation is not acceptable until tests prove all of the following:

1. Shared service bearer alone cannot call Actor-scoped routes.
2. Actor assertion alone cannot call protected routes without the service bearer.
3. Caller-supplied identity headers/body fields and `source.user_id` cannot change the Actor or scope.
4. Wrong issuer, subject shape, audience, workload binding, algorithm, key ID, signature, or resource digest is rejected.
5. Expired, future-dated, overlong, malformed, oversized, or replayed assertions are rejected.
6. Cross-tenant and cross-project read, search, recent, stats, delete, and write attempts are denied before SQL/object lookup.
7. Revoked/suspended membership and stale membership versions are rejected.
8. Policy epoch changes invalidate old authorization evidence.
9. Directory unavailability, verifier unavailability, key rotation ambiguity, and replay-store failure fail closed.
10. Idempotent retry returns only the same scoped result; cross-tenant key collision does not disclose prior result.
11. Audit rows identify the verified Actor and exact decision provenance without persisting bearer tokens or raw assertions.
12. Existing Service Principal integration tests remain green and prove the service plane cannot impersonate an Actor.

Tests must include spies or transaction-level instrumentation proving no protected SQL executes before the authorization gate.

## 9. Decisions still required before runtime implementation

These are explicit unknowns, not implementation assumptions:

- Gateway-to-Backend assertion signing mechanism and key custody (KMS/HSM or another approved signer).
- Exact issuer identifier, key distribution/rotation protocol, algorithm, and audience URI.
- Authoritative Directory freshness/revocation interface available to the Backend.
- Replay-store ownership and atomicity relative to SQLite transactions.
- Whether all routes are Actor-scoped, service-only, or dual-authorized; endpoint-by-endpoint classification is required.
- Canonical tenant identifier mapping between Worker Directory, Hub, and Backend.
- Clock-skew allowance and operational failure policy.

No live Access configuration, signing key, API secret, or deployment binding may be created as part of this design.

## 10. Rollout and rollback gates

1. Freeze the contract and threat model.
2. Add failing tests for the acceptance cases before implementation.
3. Implement verifier and immutable Actor context behind a disabled feature flag.
4. Implement scope predicates and audit binding in a separate additive migration.
5. Run cross-repository contract tests against the exact Hub and Worker commits.
6. Run disposable-database migration, rollback, and legacy-row quarantine tests.
7. Verify exact-SHA CI and complete security scanning.
8. Perform staging end-to-end tests only after approved live configuration is supplied.
9. Enable Actor-scoped routes only after every gate passes.

Rollback MUST disable Actor-scoped routes without broadening access. It MUST NOT restore global queries or trust caller-supplied identity. Database rollback must preserve data and audit history.

## 11. Current evidence and disposition

- Backend v1.2 candidate uses one server-configured Service Principal and tenant/project predicates derived from that fixed context.
- Hub v1.2 integration uses the matching shared service credential and pins an immutable Backend runtime commit.
- Those candidates have CI/integration evidence, but do not establish Actor authentication, dynamic tenant switching, Directory connectivity, or production isolation.
- The current branch is a design-only follow-up to the Draft Backend v1.2 candidate. It does not change the active runtime.

**Disposition:** PROPOSED. Do not describe Backend Actor authorization or full multi-tenant federation as implemented, verified, or production-ready.
