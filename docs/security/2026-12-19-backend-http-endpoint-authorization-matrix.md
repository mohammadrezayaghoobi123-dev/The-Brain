# Backend HTTP Endpoint Authorization Matrix — 2026-12-19

**Status:** PROPOSED CONTROL MATRIX / NOT RUNTIME ENFORCEMENT  
**Applies to:** Backend candidate at PR #5 head `4efe8a71d4564ba24146017273c476ebacfa8ccb`  
**Parent design:** Backend Actor Delegation Contract v1  
**Purpose:** Prevent endpoint-by-endpoint authorization assumptions from being hidden inside a generic Bearer middleware.

## 1. Current enforcement boundary

Every `/api/*` route except the explicitly public `/api/brain/health` route passes through the same static Service Principal bearer middleware and configured database-principal validation. The resulting context is fixed per Backend process: one `orgId`, `userId`, `role=service`, and `projectId`.

Consequences:
- The current bearer proves possession of a workload credential; it does not identify the initiating human.
- Tenant/project SQL predicates are derived from that one fixed service context. They do not prove dynamic Actor membership.
- No protected route may treat `source.user_id`, request headers, request-body fields, email, or caller-supplied project identifiers as authenticated identity or authorization.
- The matrix below is a design classification. It does not enable new access or claim Actor enforcement.

## 2. Endpoint classification

| Route | Current purpose | Proposed class | Actor authorization required before SQL? | Current limitation |
|---|---|---|---|---|
| `GET /health` | Process health | Public | No | Must disclose no identity, tenant, secrets, or data |
| `GET /api/brain/health` | Contract health | Public | No | Must disclose no identity, tenant, secrets, or data |
| `POST /api/brain/entries` | Create BrainEntry | Actor-scoped write | Yes | Currently fixed Service Principal only |
| `GET /api/brain/search` | Search BrainEntry | Actor-scoped read | Yes | Currently fixed Service Principal only; keyword only |
| `GET /api/brain/stats` | Scoped aggregates | Actor-scoped read | Yes | Currently fixed Service Principal only |
| `GET /api/brain/recent` | Recent BrainEntry list | Actor-scoped read | Yes | Currently fixed Service Principal only |
| `DELETE /api/brain/entries/:id` | Soft-delete BrainEntry | Actor-scoped destructive write | Yes | Currently fixed Service Principal only |
| `GET /api/projects` | List projects | Actor-scoped read | Yes | Service context sees only configured project unless role is admin |
| `POST /api/projects` | Create project | Tenant-admin write | Yes | Static service role is not admin; must remain denied |
| `POST /api/memory/store` | Legacy memory write | Legacy service-only; migration required | Yes before any future Actor exposure | Do not expose to Actor by compatibility fallback |
| `POST /api/memory/search` | Legacy memory search | Legacy service-only; migration required | Yes before any future Actor exposure | Currently fixed Service Principal only |
| `GET /api/memory/recent` | Legacy recent list | Legacy service-only; migration required | Yes before any future Actor exposure | Currently fixed Service Principal only |
| `GET /api/memory/stats` | Legacy aggregates | Legacy service-only; migration required | Yes before any future Actor exposure | Currently fixed Service Principal only |
| `POST /api/audit/log` | Caller-submitted event | Workload-only external event ingestion | No Actor trust from body; if Actor is later required, verify assertion first | Events are prefixed `external.`; body is not proof of event origin |
| `GET /api/audit` | Audit listing | Actor-scoped sensitive read | Yes | Currently fixed Service Principal only; metadata may contain sensitive operational details |

## 3. Non-negotiable routing rules

1. Keep public health routes data-free and separate from protected middleware.
2. Keep the existing service bearer mandatory for protected workload calls.
3. For every Actor-scoped route, require both workload authentication and a separately verified gateway delegation assertion.
4. Establish immutable Actor/tenant/project/action/resource context only after signature, issuer, audience, time, workload binding, membership freshness, policy epoch, and resource binding checks.
5. Do not run protected SQL, object-existence probes, search, or aggregate queries before the authorization gate.
6. Keep project creation admin-only. A Service Principal must not inherit admin from caller claims.
7. Keep legacy `/api/memory/*` service-only until each operation has an explicit migration and compatibility plan.
8. Treat `POST /api/audit/log` payloads as untrusted external event claims. The `external.` namespace is provenance separation, not proof that the supplied metadata is true.
9. Never use `source.user_id` as Actor identity. It is caller-supplied source metadata and must not change the authenticated `ctx.userId`.
10. Cross-tenant and cross-project denials must not reveal whether the target resource exists.

## 4. Required tests per route class

- Public health: no auth required; no identity or tenant data in response.
- Service-only legacy routes: valid service bearer required; missing/malformed bearer rejected; caller-supplied identity headers ignored.
- Actor-scoped routes: service bearer alone denied; Actor assertion alone denied; both valid credentials required; assertion scope/action/resource mismatch denied.
- Admin route: Service Principal denied; non-admin Actor denied; only verified tenant-admin policy decision may proceed.
- Sensitive audit read: scope-bound, policy-gated, no cross-project event visibility.
- Every Actor-scoped route: instrument the DB boundary and prove no protected SQL executes on any failed authorization path.
- Every mutation: transactionally bind mutation and trusted audit record to the same verified Actor and policy decision.

## 5. Decisions still blocking implementation

- Exact issuer, audience, signing algorithm, key custody, and key rotation.
- Trusted gateway assertion issuance and authenticated workload binding.
- Authoritative Directory introspection/freshness/revocation and policy-epoch contract.
- Durable replay store and its atomicity/retention contract.
- Stable tenant identifier mapping across Worker, Hub, and Backend.
- Route-by-route compatibility and migration treatment for legacy clients.

Unknowns remain unknown. No values are inferred from email, request metadata, or current static Service Principal configuration.

## 6. Safety and disposition

This document adds no runtime code, database migration, secret, binding, live Access configuration, or deployment. Existing routes remain at their current static Service Principal boundary. No Actor-scoped route is considered implemented or production-ready until the full acceptance suite and exact-head cross-repository verification pass.
