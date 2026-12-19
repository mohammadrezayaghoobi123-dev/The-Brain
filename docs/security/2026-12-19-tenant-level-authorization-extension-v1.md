# Tenant-Level Authorization Extension v1 — Design Contract

**Date:** 2026-12-19  
**Status:** PROPOSED / NO RUNTIME CHANGE  
**Target:** Chat-gpt Worker Tenant Directory and Backend project-management routes  
**Dependency:** Backend PR #3 Action Registry

## 1. Problem

The current Directory interface is project-scoped:

authorizeProjectAction({ principalId, tenantId, projectId, action, resourceDigest, expectedMembershipVersion })

The current Backend project.create operation has no existing project ID before insertion. project.list may enumerate tenant projects. Both are tenant-scoped operations and cannot safely be represented by authorizeProjectAction without inventing a project ID.

The current Backend implementation also has narrower service behavior:
- project_list returns only the configured project for the fixed service role; only admin sees all projects in the organization.
- project_create rejects any role other than admin; the fixed HTTP Service Principal is role service, so it is denied.
- Neither operation currently has Actor OIDC authorization.

## 2. Non-negotiable invariants

1. Tenant authorization takes a tenant ID but no project ID.
2. No sentinel, empty string, fabricated project ID, or implicit default project may represent tenant scope.
3. The authenticated principal ID and active membership version must be resolved from trusted server-side identity and Directory membership, not request headers or body metadata.
4. Tenant policy action is exact and versioned; no wildcard action.
5. Tenant policy resource matching may use exact digest and, only where explicitly provisioned, a separate wildcard-resource rule. A wildcard resource grant must be visible in audit and policy review.
6. Missing membership, suspended/revoked membership, missing policy, unknown action, unknown resource schema, stale membership, or policy storage inconsistency must deny or fail closed.
7. Directory policy decision and scope epoch are read atomically in one Durable Object transaction.
8. A project created after authorization must be inserted only into the exact authorized tenant; no caller-supplied orgId may override the trusted context.
9. Tenant-level permission does not imply project-level access to every project. Project reads/writes still require project-level authorization.
10. Provisioning policy and runtime authorization remain separate: admin assertions provision policy; they are not Actor runtime credentials.

## 3. Proposed runtime interface

### 3.1 Authorization read

```ts
authorizeTenantAction(input: {
  principalId: string;
  tenantId: string;
  action: string;
  resourceDigest: string; // SHA-256 lowercase hex
  expectedMembershipVersion: number;
}): Promise<{
  principalId: string;
  tenantId: string;
  action: string;
  resourceDigest: string;
  membershipId: string | null;
  membershipVersion: number | null;
  policyScopeEpoch: number;
  effect: "allow" | "deny";
  decisionId: string;
  policyVersion: string;
  policyRuleVersion: number | null;
}>;
```

The adapter MUST be tenant-bound exactly like the existing project adapter: idFromName(selectedTenantId) plus a strict equality check that input.tenantId equals selectedTenantId.

### 3.2 Provisioning write

A separate admin-assertion-protected method is proposed:

```ts
upsertTenantPolicy(input: {
  assertion: string;
  tenantId: string;
  principalId: string;
  action: string;
  resourceDigest: string; // SHA-256 lowercase hex or explicit "*"
  effect: "allow" | "deny";
  policyVersion: string;
  status: "active" | "disabled";
  expectedVersion: number;
  now: number;
}): Promise<{
  tenantId: string;
  principalId: string;
  action: string;
  resourceDigest: string;
  effect: "allow" | "deny";
  policyVersion: string;
  status: "active" | "disabled";
  version: number;
  policyScopeEpoch: number;
  auditEventId: string;
}>;
```

Assertion binding: subject tenant-directory-provisioner; operation upsertTenantPolicy; tenantId exact tenant; projectId null; target exact principal, action, resourceDigest, effect, policyVersion, status, expectedVersion.

No runtime Actor request may call this provisioning method without a valid, operation-bound admin assertion.

## 4. Persistence model

Do not alter the existing project tables or overload their keys. The existing v2 table `tenant_policy_scope_epochs` is project-scoped because its primary key includes `project_id`; the tenant-level epoch table MUST use the distinct name `tenant_action_policy_epochs` to avoid a schema-name collision.

Add independent tables in a new additive schema migration:

```sql
CREATE TABLE tenant_action_policy_rules (
  tenant_id TEXT NOT NULL,
  principal_id TEXT NOT NULL,
  action TEXT NOT NULL,
  resource_digest TEXT NOT NULL,
  effect TEXT NOT NULL CHECK(effect IN ('allow','deny')),
  policy_version TEXT NOT NULL,
  decision_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('active','disabled')),
  version INTEGER NOT NULL CHECK(version > 0),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY(tenant_id, principal_id, action, resource_digest)
);

CREATE TABLE tenant_action_policy_epochs (
  tenant_id TEXT NOT NULL,
  principal_id TEXT NOT NULL,
  action TEXT NOT NULL,
  epoch INTEGER NOT NULL CHECK(epoch > 0),
  updated_at INTEGER NOT NULL,
  PRIMARY KEY(tenant_id, principal_id, action)
);
```

Migration requirements:
- advance Directory schema version from 2 to 3;
- create both tables and migration marker atomically;
- do not synthesize policy rules from project policy rows;
- do not infer tenant-level grants from existing tenant membership roles;
- do not infer admin from role strings without an explicit tenant policy;
- preserve the existing project policy and project epoch tables unchanged;
- on schema v3, missing epoch for any persisted tenant policy history is corruption and must fail closed;
- downgrade/rollback must not silently drop policy data.

## 5. Authorization transaction algorithm

Within one transactionSync:
1. Load membership by tenant_id + principal_id.
2. Load tenant action epoch by tenant_id + principal_id + action.
3. Detect policy history without a valid epoch; fail with schema-corruption error.
4. Snapshot membership ID/version and epoch.
5. If membership missing or status not active, return explicit default deny.
6. If membership version differs from expectedMembershipVersion, fail with stale-membership error.
7. Query exact resourceDigest first; consider * only as an explicit wildcard-resource fallback.
8. If no active rule, return default deny.
9. Validate persisted rule version and return decision with tenant scope only; the response must not fabricate a project ID.

## 6. Backend route mapping

| Route | Action | Scope | Resource digest input |
|---|---|---|---|
| GET /api/projects for Actor | project.list | Tenant | {schema:"mb.resource.v1",type:"project_collection",operation:"list",filters:{...}} |
| POST /api/projects for Actor | project.create | Tenant | {schema:"mb.resource.v1",type:"project_create_request",name,description} |

The Backend must:
- validate and normalize request input before computing digest;
- derive tenant and Actor from trusted context, never body fields;
- obtain current membership and pass its exact version;
- require effect === allow;
- only then query tenant project lists or insert a new project;
- bind all SQL to the exact trusted orgId / tenant mapping;
- emit an audit event linked to the exact authorization decision;
- deny all Actor access while this interface is absent.

Existing Service Principal behavior remains unchanged until a separate migration decision. This design does not elevate the current Service Principal to tenant admin.

## 7. Required adversarial tests

### Directory tests
- no membership → default deny;
- suspended/revoked membership → default deny;
- missing tenant policy → default deny;
- exact digest allow and explicit deny precedence;
- explicit wildcard resource policy is distinguishable and auditable;
- wrong tenant adapter input → scope mismatch;
- stale membership version → stale error;
- policy epoch advances monotonically on update/disable;
- missing epoch with existing tenant policy history → schema corruption;
- cross-tenant policy and membership reads do not leak;
- replayed admin assertion with wrong tenant, operation, principal, action, or target is rejected;
- project policy rows never authorize tenant actions.

### Backend route tests
- no Actor proof → 401/403/503 before any protected SQL;
- tenant mismatch → deny before query;
- project list returns only the authorized tenant's projects;
- project create inserts only into the authorized tenant;
- a tenant grant does not permit reading a project's BrainEntry;
- a project grant does not permit tenant project creation;
- request body orgId, tenantId, userId, role, and projectId cannot override trusted context;
- decision effect deny / stale / missing / malformed → zero protected SQL;
- audit decision provenance is recorded transactionally.

## 8. Rollout and rollback

1. Implement schema v3 additively with isolated DO migration tests.
2. Implement tenant policy provisioning and authorization methods with TDD.
3. Add adapter methods with strict tenant binding.
4. Add shared action/resource test vectors.
5. Add Backend integration tests using a fake Directory adapter first.
6. Enable Actor tenant routes only after signed or live-verifiable Directory decisions are available.
7. Rollback by disabling Actor route admission; preserve policy data and existing project authorization.

## 9. Open design decisions

- Whether Backend uses Gateway-issued short-lived delegation or live Directory validation remains unresolved.
- Tenant-level policy roles are not inferred from existing role strings.
- Decision receipt signing/verification is not included here.
- Revocation SLO and cache policy must be defined before any positive authorization cache is permitted.

**Disposition:** PROPOSED CONTRACT ONLY. No runtime implementation, schema migration, key, secret, live Directory binding, merge, or deployment was performed.

## 10. Implementation alignment note

The Worker implementation branch for this contract uses distinct physical tables `tenant_action_policy_rules` and `tenant_action_policy_epochs`. The existing v2 `tenant_policy_scope_epochs` remains project-scoped and is not repurposed. This naming distinction is mandatory for safe additive migration.
