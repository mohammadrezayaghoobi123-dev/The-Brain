# HTTP Service Identity Boundary — 2026-12-18

## Status

Implemented and committed on branch `fix/backend-http-auth-boundary-20261218` (commit `659bf5d33effda836d666d900ddfed27485ac634`). The branch is pushed to the personal fork and is available as Draft PR #1. It has not been merged, deployed, or applied to a live environment.

## Threat addressed

The previous HTTP context resolver trusted caller-controlled `x-org-id`,
`x-user-id`, `x-user-role`, and `x-project-id` headers. Missing headers
also selected a built-in administrator identity. Any caller able to reach the
HTTP listener could therefore choose its own tenant, project, user, and role.

## New HTTP boundary

- Every `/api/*` request must carry `Authorization: Bearer <API_TOKEN>`.
- `API_TOKEN` must be at least 32 characters and is compared using
  `timingSafeEqual` after a byte-length check.
- The server requires `BRAIN_API_ORG_ID`, `BRAIN_API_USER_ID`, and
  `BRAIN_API_PROJECT_ID` to establish one fixed service principal.
- The HTTP role is hard-coded to `service`; request headers cannot elevate it.
- Missing or invalid server configuration returns HTTP 503.
- Missing or invalid bearer credentials return HTTP 401.
- `/health` remains public and does not expose identity or secret data.
- CORS middleware has been removed. Browser clients must use a same-origin
  gateway or a separately reviewed origin allowlist.

## Explicit non-goals and remaining work

This is a single configured service principal, not complete multi-tenant
authentication. It does not implement JWT validation, end-user identity
resolution, dynamic tenant membership, project membership checks, or
per-user authorization. The separate MCP STDIO process retains its local
single-user context and is not an HTTP security boundary.

The MCP Hub credential gap has a corresponding fix in Draft PR #79 on the personal fork: `BrainClientConfig.apiKey` is required, empty/missing credentials fail closed, and all requests attach a Bearer token. That PR is not merged, so the end-to-end deployment contract is not yet active.

The Hub's `/api/brain/*` contract is materially incompatible with the current Backend's `/api/memory/*` API:

| Hub contract | Current Backend | Unresolved gap |
|---|---|---|
| `GET /api/brain/health` | `GET /health` | Path mismatch |
| `POST /api/brain/entries` with `source`, `summary`, `metadata`, tags | `POST /api/memory/store` accepts only `type`, `content`, optional tags and returns `{id}` | Request/response shape and persisted fields are incomplete |
| `GET /api/brain/search` with `q`, mode, type, tags, limit | `POST /api/memory/search` with JSON `query`, type, limit | Method/path mismatch; Backend only performs SQL `LIKE` and has no semantic/hybrid or tag filtering |
| `GET /api/brain/recent` returning a BrainEntry array | `GET /api/memory/recent` returning `{results}` with `createdAt` rows | Response envelope, timestamp, source and type-filter mismatch |
| `GET /api/brain/stats` | `GET /api/memory/stats` | Field names and metrics differ |
| `DELETE /api/brain/entries/:id` | No delete route | Missing operation |
| `Idempotency-Key` replay semantics | Header not consumed or persisted | No receiver-side idempotency guarantee |

The Backend `memories` table currently stores only type, content, tags and scope identifiers; it does not persist the Hub's summary/source/metadata contract. Its configured service principal also depends on matching organization/user/project rows because of existing SQLite foreign keys; the current seed path only creates fixed default rows for an empty database. A compatibility adapter must not silently drop fields, pretend keyword search is semantic search, or claim exactly-once writes without durable receiver-side idempotency. No API compatibility claim is made by this security change.

## Required deployment configuration

Set the following values in the deployment secret/configuration manager;
never commit a real token:

- `API_TOKEN`: random secret, at least 32 characters
- `BRAIN_API_ORG_ID`: service organization scope
- `BRAIN_API_USER_ID`: service user identity
- `BRAIN_API_PROJECT_ID`: service project scope

The MCP Hub's `BRAIN_API_KEY` must equal the Backend's `API_TOKEN`.
No production secret, binding, migration, or deployment was changed here.

## Verification performed

- Red phase: two tests failed against the original implementation:
  forged context headers were accepted and missing headers fell back to
  the default administrator.
- Green phase: both tests passed after the context resolver was changed.
- Current focused suite: six tests passed, including missing configuration,
  missing/invalid bearer token, fixed server identity, forged header
  resistance, and weak-token rejection.
- TypeScript build passed as part of `npm test`.
- `git diff --check` passed. Git emitted only line-ending conversion
  warnings for the two rewritten TypeScript files.

## Acceptance boundary

This unit is ready for independent review only after a fresh CI run on the
exact commit. It must not be treated as deployed or production-ready until
the deployment configuration and a real Hub-to-Backend contract test are
independently verified.
