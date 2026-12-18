# HTTP Service Identity Boundary — 2026-12-18

## Status

Implemented locally on branch `fix/backend-http-auth-boundary-20261218`.
This change has not been pushed, merged, deployed, or applied to a live environment.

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

The MCP Hub currently documents `BRAIN_API_KEY` as required but its
`BrainClient` constructor still permits the key to be omitted. The backend
will now reject such requests. A follow-up Hub change must make the key
mandatory and add a negative test for missing configuration.

The Hub's documented `/api/brain/*` contract also differs from the current
Backend's `/api/memory/*` endpoints and payload shapes. That adapter and
its contract tests are a separate integration unit; no API compatibility
claim is made by this security change.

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
