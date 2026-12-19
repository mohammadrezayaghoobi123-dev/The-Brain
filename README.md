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

The API accepts only signed HS256 bearer tokens. Required claims are `sub` (user ID), `project_id` (project ID), `iss`, `aud`, `iat`, and `exp`. Optional `nbf` is validated when present. Tokens without `iat`, with `exp` not later than `iat`, or exceeding the configured maximum lifetime are rejected. Role and organization are loaded from SQLite; they are never accepted from token claims or caller-controlled headers. The selected project must belong to the authenticated user's organization.

There is no token-issuance endpoint in this repository. Tokens must be issued by a separately operated, trusted identity provider using the configured shared secret and claims contract. Do not expose this service remotely or place it behind an untrusted proxy. Remote/TLS deployment is intentionally unsupported by this patch.

`/health` is unauthenticated and returns only service health. All `/api/*` routes require a valid bearer token.

## API Endpoints

| Method | Endpoint | Description |
|---|---|---|
| GET | /health | Health check |
| GET | /api/projects | List projects in authenticated project context |
| POST | /api/projects | Create project |
| POST | /api/memory/store | Store a memory |
| POST | /api/memory/search | Search memories |
| GET | /api/memory/recent | Get recent memories |
| GET | /api/memory/stats | Get memory statistics |
| POST | /api/audit/log | Log an audit event |
| GET | /api/audit | List audit events |

## MCP STDIO local mode

The STDIO process is a separate local integration path and is disabled by default. To enable it for a trusted local client, set `BRAIN_STDIO_ENABLED=true`, `BRAIN_STDIO_USER_ID`, and `BRAIN_STDIO_PROJECT_ID`. The user role and organization are resolved from SQLite; environment-supplied role/org values are ignored. The configured project must belong to that user's organization. Do not expose STDIO through a network bridge or shared multi-user service. The HTTP JWT controls do not authenticate STDIO clients.

```bash
BRAIN_STDIO_ENABLED=true BRAIN_STDIO_USER_ID=user-admin-001 BRAIN_STDIO_PROJECT_ID=proj-001 npm run start:stdio
```

### Configure a local MCP client

For Claude Desktop or another MCP client, configure the STDIO process with explicit local identity:

```json
{
  "mcpServers": {
    "the-brain": {
      "command": "node",
      "args": ["/absolute/path/to/The-Brain/dist/mcp-stdio.js"],
      "env": {
        "SQLITE_PATH": "/absolute/path/to/The-Brain/data/brain.sqlite",
        "BRAIN_STDIO_ENABLED": "true",
        "BRAIN_STDIO_USER_ID": "user-admin-001",
        "BRAIN_STDIO_PROJECT_ID": "proj-001"
      }
    }
  }
}
```

The example user/project IDs are created only when the SQLite database is first initialized and the organizations table is empty. For an existing database, use an existing user and a project belonging to that user's organization. Do not copy this example into a shared or remote MCP gateway.

On Windows PowerShell, start the local process with:

```powershell
$env:BRAIN_STDIO_ENABLED = "true"
$env:BRAIN_STDIO_USER_ID = "user-admin-001"
$env:BRAIN_STDIO_PROJECT_ID = "proj-001"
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

The same policy is enforced in the shared tool layer, so HTTP and STDIO cannot drift into different role semantics.

## Security boundary and known limitations

- HTTP binds to loopback only; remote host binding fails closed.
- CORS uses exact origin matching and never enables credentials.
- The service verifies JWT signature, issuer, audience, expiry, not-before, and issued-at bounds.
- User role and organization are database-derived; project membership is enforced by organization equality.
- This repository does not implement token issuance, key rotation/JWKS, per-project membership beyond organization membership, TLS termination, or remote deployment.
- SQLite bootstrap seeds a local admin account only when the organizations table is empty. The HTTP API still requires a trusted token and resolves its user/project against the database.
