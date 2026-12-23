# The-Brain

MCP Brain Server - Company Memory + Tools for Claude Desktop & Claude Code.

## Features

- **Memory Store/Search**: Store decisions, notes, code snippets, architecture decisions
- **Audit Log**: Track all actions for compliance
- **Projects**: Organize memories by project
- **Scoped service identity**: HTTP requests use one deployment-configured org/user/project principal; full multi-tenant user identity resolution is not implemented

## Quick Start

```bash
# Install dependencies
npm_config_python=/usr/local/bin/python3.12 npm install

# Build
npm run build

# Run HTTP server (for Dashboard/API)
npm start
# Default bind is 127.0.0.1:7071; configure BRAIN_HOST explicitly for container networking

# Run MCP STDIO server (for Claude Desktop)
npm run start:stdio
```

## API Endpoints

| Method | Endpoint | Description |
|--------|----------|-------------|
| GET | /health | Health check |
| GET | /api/projects | List projects |
| POST | /api/projects | Create project |
| POST | /api/memory/store | Store a memory |
| POST | /api/memory/search | Search memories |
| GET | /api/memory/recent | Get recent memories |
| GET | /api/memory/stats | Get memory statistics |
| POST | /api/audit/log | Log audit event |
| GET | /api/audit | List audit events |

## HTTP Authentication (service-to-service)

Every `/api/*` route requires `Authorization: Bearer <API_TOKEN>`. The token must contain at least 32 characters and must match the deployment secret `API_TOKEN`. Missing or invalid server-side identity configuration causes API requests to fail closed with HTTP 503; missing or invalid bearer credentials return HTTP 401. `/health` remains public and exposes no tenant identity.

The HTTP service principal is configured only by the deployment environment:
- `BRAIN_API_ORG_ID`: fixed organization scope
- `BRAIN_API_USER_ID`: fixed service-user identity
- `BRAIN_API_PROJECT_ID`: fixed project scope

HTTP `x-org-id`, `x-user-id`, `x-user-role`, and `x-project-id` headers are ignored. The HTTP role is always `service`; it cannot be elevated by a caller. Do not describe this as full multi-tenant authentication: a trusted JWT/identity issuer and server-side membership authorization are still required for per-user or cross-tenant access. CORS is not enabled by the HTTP service; expose it through a same-origin gateway or a separately reviewed origin allowlist.

The HTTP listener binds to `127.0.0.1` by default. Any non-loopback bind (including `0.0.0.0` or `::`) additionally requires `BRAIN_ALLOW_NON_LOOPBACK_BIND=true`. Set that acknowledgement only after verifying that a private container/network boundary restricts reachability; the flag does not enforce network isolation. Retain Bearer authentication and terminate external TLS at a reviewed reverse proxy. Do not expose the raw HTTP listener directly to the public Internet.

The MCP STDIO process remains a separate local single-user mode and does not use HTTP bearer authentication. Do not expose STDIO defaults as a remote multi-tenant security boundary.

## Claude Desktop Setup

Add to your Claude Desktop config (`~/Library/Application Support/Claude/claude_desktop_config.json` on macOS):

```json
{
  "mcpServers": {
    "the-brain": {
      "command": "node",
      "args": ["/Users/YOUR_USERNAME/activi-dev-repos/The-Brain/dist/mcp-stdio.js"],
      "env": {
        "SQLITE_PATH": "/Users/YOUR_USERNAME/activi-dev-repos/The-Brain/data/brain.sqlite"
      }
    }
  }
}
```

Replace `YOUR_USERNAME` with your actual username.

### Available MCP Tools

After connecting, Claude Desktop can use:

| Tool | Description |
|------|-------------|
| `memory_store` | Store a memory (type, content, tags) |
| `memory_search` | Search memories by query |
| `memory_recent` | Get recent memories |
| `memory_stats` | Get memory statistics |
| `project_list` | List all projects |
| `audit_log` | Log an audit event |

### Example Prompts for Claude

```
"Store this decision: We use JWT with 15min access token and 7 day refresh token"

"Search my memories for JWT configuration"

"List all projects"

"What decisions have we made about authentication?"
```

## Claude Code CLI Setup

For Claude Code, add to your `.claude/settings.json`:

```json
{
  "mcpServers": {
    "the-brain": {
      "command": "node",
      "args": ["/path/to/The-Brain/dist/mcp-stdio.js"]
    }
  }
}
```

## OpenAI / Codex Integration

For OpenAI Function Calling or Codex, use the tool definitions from `openai-tools.json`:

```javascript
const tools = require('./openai-tools.json').tools;

const response = await openai.chat.completions.create({
  model: "gpt-4",
  messages: [...],
  tools: tools,
  tool_choice: "auto"
});
```

Then execute the tool calls against the HTTP API.

## Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| BRAIN_PORT | 7071 | HTTP server port |
| BRAIN_HOST | 127.0.0.1 | IP address to bind; use 0.0.0.0 only on a protected private network |
| SQLITE_PATH | ./data/brain.sqlite | SQLite database path |
| API_TOKEN | — | Required HTTP Bearer token; minimum 32 characters |
| BRAIN_API_ORG_ID | — | Required server-owned organization scope |
| BRAIN_API_USER_ID | — | Required server-owned service-user identity |
| BRAIN_API_PROJECT_ID | — | Required server-owned project scope |

## Memory Types

- `decision`: Important decisions made
- `context`: Project context/background
- `note`: General notes
- `code_snippet`: Code examples
- `architecture`: Architecture decisions
- `config`: Configuration details
- `error`: Known errors and their causes
- `solution`: Solutions to problems

## Development

```bash
# Run with hot reload (requires nodemon)
npm run dev

# Run STDIO server in dev mode
npm run dev:stdio
```

## License

MIT - activi-dev


## Master Brain MCP Hub Contract v1.2

The Backend exposes the additive Hub-compatible API under `/api/brain/*` while retaining the legacy `/api/memory/*` routes.

| Method | Endpoint | Behavior |
|---|---|---|
| GET | `/api/brain/health` | Public health; no identity data |
| GET | `/api/brain/identity` | Authenticated fixed service scope (`identityVersion`, `orgId`, `projectId`, `role`); caller identity headers are ignored |
| POST | `/api/brain/entries` | Full BrainEntry persistence with durable receiver-side Idempotency-Key |
| POST | `/api/brain/operations/resolve` | Read-only, authenticated lookup of an existing create-operation receipt |
| POST | `/api/brain/operations/terminalize` | Authenticated atomic terminal fence or verified positive receipt for a create operation |
| GET | `/api/brain/search` | Keyword search with exact type and AND tag filters |
| GET | `/api/brain/recent` | Direct BrainEntry array |
| GET | `/api/brain/stats` | Hub-compatible stats fields |
| DELETE | `/api/brain/entries/:id` | Audited soft delete |

### Authenticated service identity

`GET /api/brain/identity` requires the same Bearer service credential and server-side provisioning checks as other protected `/api/*` routes. It returns only the fixed deployment-configured scope:

```json
{
  "identityVersion": 1,
  "orgId": "<configured-org-id>",
  "projectId": "<configured-project-id>",
  "role": "service"
}
```

The response is derived from the authenticated server-side service principal. Caller-supplied `x-org-id`, `x-project-id`, `x-user-id`, and `x-user-role` headers are not identity inputs and cannot alter the returned scope. This identifies the configured workload scope; it is not end-user authentication or a tenant-switching API.

### Receipt reconciliation

`POST /api/brain/operations/resolve` requires Bearer authentication and accepts a strict `{ "operationId": "..." }` body. The operation ID is looked up only within the authenticated `orgId`, `projectId`, and `brain.entries.create` operation scope.

- `{ "found": false }` means no receipt currently exists; it is not proof that an in-flight create can no longer commit.
- `{ "found": true, "entry": ..., "status": 201 }` returns the original persisted active entry without creating or mutating anything.
- A missing or tombstoned result returns typed HTTP 409; a tombstone is never reported as a successful active write.

The resolver is read-only and does not create, mutate, delete, extend, or release idempotency receipts. An operation ID is not identity or authorization; the fixed Bearer service principal remains mandatory.

### Atomic operation terminalization

`POST /api/brain/operations/terminalize` requires the same Bearer service authentication and a strict `{ "operationId": "..." }` body. Unlike the read-only resolver, this endpoint is intentionally state-changing:

- It runs under a SQLite `BEGIN IMMEDIATE` transaction, serializing against `brain.entries.create`.
- If a verified active receipt already exists, it returns the original positive receipt (`found: true`) with the exact request `operationId` echoed and does not create a fence.
- If no receipt exists, it inserts a tenant-scoped, immutable operation fence and an audit event in the same transaction, then returns `{ "operationId": "...", "found": false, "terminalized": true, "fenceId": "...", "terminalizedAt": "..." }`.
- Repeated terminalization returns the same fence identity and timestamp.
- Any later or delayed create using that exact operation ID and authenticated scope is rejected with HTTP 409 `IDEMPOTENCY_OPERATION_TERMINALIZED`. A database trigger enforces this even if an older application writer omits the application-level check.
- If fence or audit persistence fails, the transaction rolls back and no terminalization is claimed.

Fences are permanent and are not automatically expired or deleted. Both positive and negative responses echo the exact `operationId`; clients MUST compare it byte-for-byte with the requested ID before consuming any receipt or fence. Callers must use unique, high-entropy operation IDs. A negative result from the read-only `/resolve` endpoint alone never authorizes release of an ambiguous Hub claim; only a successful terminalization response does.

Contract v1.2 currently supports **keyword** search only. Requests for `semantic` or `hybrid` return HTTP 501 with `UNSUPPORTED_SEARCH_MODE`; these modes must not be advertised as available until a real search engine is implemented.

### Explicit service-principal provisioning

Set these variables before provisioning:

- `BRAIN_API_ORG_ID`, `BRAIN_API_ORG_NAME`
- `BRAIN_API_USER_ID`, `BRAIN_API_USER_EMAIL`
- `BRAIN_API_PROJECT_ID`, `BRAIN_API_PROJECT_NAME`

Then run:

```bash
npm run provision:service
```

Provisioning is transactional and idempotent. It creates only missing records, never upgrades an existing admin user, and records an audit event when it creates the service principal. Backend startup does not silently seed or modify identities. If a configured user/project conflicts with the requested scope, provisioning fails without overwriting existing rows.

For local STDIO development only, run `npm run provision:local` explicitly before starting a fresh database. Existing legacy databases are preserved by the additive migration.


## Hub service credential mapping

The Hub and Backend use different environment-variable names for the same shared service credential:

- Backend process: set API_TOKEN (minimum 32 characters).
- MCP Hub process: set BRAIN_API_KEY to the exact same secret value.
- MCP Hub BRAIN_API_URL: set to the Backend base URL.

The credential authenticates the Hub workload as the Backend's one configured service principal. It does not authenticate an end-user Actor and must not be used as proof of a human identity. Keep the secret in the respective runtime secret stores; never commit it or copy it into repository configuration. This feature branch does not provision or change any live secret.
