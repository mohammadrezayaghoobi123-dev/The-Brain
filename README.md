# The-Brain

MCP Brain Server - Company Memory + Tools for Claude Desktop & Claude Code.

## Features

- Memory store/search, audit log, and project scoping
- SQLite-backed local MCP STDIO mode
- HTTP API protected by signed access tokens and database-derived tenant authority

## Quick Start

```bash
npm install
npm run build
npm test
```

## HTTP API security contract

The HTTP API is **not usable until JWT configuration is supplied**. Configure:

- `JWT_SECRET`: at least 32 bytes of high-entropy secret material
- `JWT_ISSUER`: exact trusted issuer claim
- `JWT_AUDIENCE`: exact API audience claim
- `JWT_MAX_TTL_SECONDS`: maximum access-token lifetime, 60–3600 seconds (default 900)
- `BRAIN_HOST`: loopback only (`127.0.0.1`, `::1`, or `localhost`) in this release
- `ALLOW_ORIGINS`: comma-separated exact browser origins; empty disables cross-origin browser access

The API accepts only signed HS256 bearer tokens. Required claims are `sub` (user ID), `project_id` (project ID), `iss`, `aud`, `iat`, and `exp`. Optional `nbf` is validated when present. Tokens without `iat`, with `exp` not later than `iat`, or exceeding the configured maximum lifetime are rejected. Role and organization are loaded from SQLite; they are never accepted from token claims or caller-controlled headers. The selected project must belong to the authenticated user's organization, and the authenticated user must have an active membership in that project. Membership is explicit and fail-closed: schema migration never auto-enrolls existing users. A trusted administrator must grant membership before a user can access that project.

There is no token-issuance endpoint in this repository. Tokens must be issued by a separately operated, trusted identity provider using the configured shared secret and claims contract. Do not expose this service remotely or place it behind an untrusted proxy. Remote/TLS deployment is intentionally unsupported by this patch.

`/health` is unauthenticated and returns only service health. All `/api/*` routes require a valid bearer token.

## API Endpoints

| Method | Endpoint | Description |
|---|---|---|
| GET | /health | Health check |
| GET | /api/projects | List projects in authenticated project context |
| POST | /api/projects | Create project (creator receives membership atomically) |
| POST | /api/projects/members/grant | Grant same-organization project membership (admin only) |
| POST | /api/projects/members/revoke | Revoke project membership (admin only; last active project admin is protected) |
| POST | /api/memory/store | Store a memory |
| POST | /api/memory/search | Search memories |
| GET | /api/memory/recent | Get recent memories |
| GET | /api/memory/stats | Get memory statistics |
| POST | /api/audit/log | Log an audit event |
| GET | /api/audit | List audit events |

## MCP STDIO local mode

The STDIO process is a separate local integration path and is disabled by default. To enable it for a trusted local client, set `BRAIN_STDIO_ENABLED=true`, `BRAIN_STDIO_USER_ID`, and `BRAIN_STDIO_PROJECT_ID`. These IDs must already exist in the SQLite database, the project must belong to the selected user's organization, and the user must have an active project membership. The user role and organization are resolved from SQLite; environment-supplied role/org values are ignored. Do not expose STDIO through a network bridge or shared multi-user service. The HTTP JWT controls do not authenticate STDIO clients.

The database initializer creates schema only. It does **not** create a default organization, user, or administrator. Provisioning identities is a separate trusted operational responsibility; no bootstrap/provisioning endpoint is implemented here.

```bash
BRAIN_STDIO_ENABLED=true BRAIN_STDIO_USER_ID=<existing-user-id> BRAIN_STDIO_PROJECT_ID=<existing-project-id> npm run start:stdio
```

### Configure a local MCP client

For Claude Desktop or another MCP client, configure the STDIO process with an existing local identity:

```json
{
  "mcpServers": {
    "the-brain": {
      "command": "node",
      "args": ["/absolute/path/to/The-Brain/dist/mcp-stdio.js"],
      "env": {
        "SQLITE_PATH": "/absolute/path/to/The-Brain/data/brain.sqlite",
        "BRAIN_STDIO_ENABLED": "true",
        "BRAIN_STDIO_USER_ID": "<existing-user-id>",
        "BRAIN_STDIO_PROJECT_ID": "<existing-project-id>"
      }
    }
  }
}
```

Replace both placeholders with records that have already been provisioned through a trusted process. A fresh database contains no users or projects, and STDIO startup will fail closed until valid records exist. Do not copy this example into a shared or remote MCP gateway.

On Windows PowerShell, start the local process with:

```powershell
$env:BRAIN_STDIO_ENABLED = "true"
$env:BRAIN_STDIO_USER_ID = "<existing-user-id>"
$env:BRAIN_STDIO_PROJECT_ID = "<existing-project-id>"
npm run start:stdio
```

## Environment

See `.env.example`. Never commit production secrets or real user data.

## Development

```bash
npm run build
npm test
npm run dev
```

## Authorization roles

Roles are read from the SQLite `users.role` column. Only `admin`, `user`, and `viewer` are accepted; unknown role values fail closed.

| Role | Read memory/audit/project list | Write memory and audit | Create projects |
|---|---:|---:|---:|
| `viewer` | Yes | No (403) | No (403) |
| `user` | Yes | Yes | No (403) |
| `admin` | Yes | Yes | Yes |

The same policy is enforced in the shared tool layer, so HTTP and STDIO cannot drift into different role semantics. Project membership grants and revocations are also shared operations available through HTTP and MCP STDIO. Each membership mutation and its audit event are committed in one SQLite transaction. Only an administrator with active membership in the selected project can manage membership; target users must belong to the same organization. Revoking the final active project administrator is rejected.

## Security boundary and known limitations

- HTTP binds to loopback only; remote host binding fails closed.
- CORS uses exact origin matching and never enables credentials.
- The service verifies JWT signature, issuer, audience, expiry, not-before, and issued-at bounds.
- User role, organization, project ownership, and active membership are database-derived. HTTP resolves them on every request; STDIO re-resolves them from SQLite before every `tools/call`, so membership revocation or role changes take effect on the next tool call in an already-running process.
- Membership rows are protected by database foreign keys and tenant-consistency triggers; cross-organization membership rows are rejected even if written outside the application tools.
- Existing databases receive an empty membership relation; there is no automatic membership backfill. A reviewed trusted provisioning/backfill procedure is required before rollout to populated installations.
- SQLite foreign-key enforcement is explicitly enabled on every application connection; orphan references are rejected.
- Database triggers reject memory/audit inserts or ownership updates where the row organization does not match both the referenced user's and project's organization.
- Database initialization creates schema only; no default admin or tenant is seeded.
- This repository does not implement trusted token issuance, key rotation/JWKS, bulk membership provisioning/backfill, TLS termination, or remote deployment.
