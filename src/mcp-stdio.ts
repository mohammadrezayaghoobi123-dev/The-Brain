#!/usr/bin/env node
/**
 * MCP STDIO Server for Claude Desktop
 *
 * This allows Claude Desktop to connect to The-Brain via MCP protocol.
 * Tools available:
 * - memory_store: Store a memory (decision, context, note, etc.)
 * - memory_search: Search memories by query
 * - memory_recent: Get recent memories
 * - memory_stats: Get memory statistics
 * - project_list: List all projects
 * - audit_log: Log an audit event
 *
 * Usage in Claude Desktop config:
 * {
 *   "mcpServers": {
 *     "the-brain": {
 *       "command": "node",
 *       "args": ["/path/to/The-Brain/dist/mcp-stdio.js"]
 *     }
 *   }
 * }
 */

import { randomUUID } from "node:crypto";
import * as readline from "node:readline";
import { openDb } from "./db.js";
import { createTools } from "./tools.js";
import { provisionLocalDevelopmentContext } from "./service-principal.js";
import type { RequestContext } from "./context.js";

// Default context for MCP (single-user local mode)
const DEFAULT_CTX: RequestContext = {
  orgId: "org-001",
  userId: "user-admin-001",
  role: "admin",
  projectId: "proj-001"
};

const SQLITE_PATH = process.env.SQLITE_PATH ?? "./data/brain.sqlite";
const db = openDb(SQLITE_PATH);
const localContextExists = db.prepare("SELECT 1 FROM orgs o JOIN users u ON u.orgId = o.id JOIN projects p ON p.orgId = o.id WHERE o.id = ? AND u.id = ? AND u.role = ? AND p.id = ?").get(DEFAULT_CTX.orgId, DEFAULT_CTX.userId, DEFAULT_CTX.role, DEFAULT_CTX.projectId);
if (!localContextExists) {
  if (process.env.BRAIN_ENABLE_LOCAL_DEFAULT_SEED === "true") {
    provisionLocalDevelopmentContext(db);
  } else {
    db.close();
    throw new Error("Local STDIO context is not provisioned. Run npm run provision:local explicitly, then restart the MCP server.");
  }
}
const tools = createTools(db);

// MCP Protocol types
interface McpRequest {
  jsonrpc: "2.0";
  id: string | number;
  method: string;
  params?: Record<string, unknown>;
}

interface McpResponse {
  jsonrpc: "2.0";
  id: string | number;
  result?: unknown;
  error?: { code: number; message: string };
}

// Tool definitions for MCP
const TOOL_DEFINITIONS = [
  {
    name: "memory_store",
    description: "Store a memory in the brain (decision, context, note, code_snippet, architecture, config, error, solution)",
    inputSchema: {
      type: "object",
      properties: {
        type: {
          type: "string",
          description: "Type of memory: decision, context, note, code_snippet, architecture, config, error, solution",
          enum: ["decision", "context", "note", "code_snippet", "architecture", "config", "error", "solution"]
        },
        content: {
          type: "string",
          description: "The content of the memory"
        },
        tags: {
          type: "array",
          items: { type: "string" },
          description: "Optional tags for categorization"
        }
      },
      required: ["type", "content"]
    }
  },
  {
    name: "memory_search",
    description: "Search memories by query string",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Search query"
        },
        type: {
          type: "string",
          description: "Optional: filter by memory type"
        },
        limit: {
          type: "number",
          description: "Max results (default 10)"
        }
      },
      required: ["query"]
    }
  },
  {
    name: "memory_recent",
    description: "Get recent memories",
    inputSchema: {
      type: "object",
      properties: {
        limit: {
          type: "number",
          description: "Max results (default 10)"
        }
      }
    }
  },
  {
    name: "memory_stats",
    description: "Get memory statistics - total entries and breakdown by type",
    inputSchema: {
      type: "object",
      properties: {}
    }
  },
  {
    name: "project_list",
    description: "List all projects",
    inputSchema: {
      type: "object",
      properties: {}
    }
  },
  {
    name: "audit_log",
    description: "Log an audit event",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          description: "Action name (e.g., 'chat.send', 'file.edit')"
        },
        meta: {
          type: "object",
          description: "Optional metadata"
        }
      },
      required: ["action"]
    }
  }
];

function handleRequest(request: McpRequest): McpResponse {
  const { id, method, params } = request;

  try {
    switch (method) {
      case "initialize":
        return {
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: "2024-11-05",
            capabilities: {
              tools: {}
            },
            serverInfo: {
              name: "the-brain",
              version: "1.0.0"
            }
          }
        };

      case "tools/list":
        return {
          jsonrpc: "2.0",
          id,
          result: {
            tools: TOOL_DEFINITIONS
          }
        };

      case "tools/call":
        const toolName = (params as any)?.name;
        const toolArgs = (params as any)?.arguments ?? {};

        let result: unknown;

        switch (toolName) {
          case "memory_store":
            result = tools.memory_store(DEFAULT_CTX, toolArgs);
            break;
          case "memory_search":
            result = tools.memory_search(DEFAULT_CTX, toolArgs);
            break;
          case "memory_recent":
            result = tools.memory_recent(DEFAULT_CTX, toolArgs);
            break;
          case "memory_stats":
            result = tools.memory_stats(DEFAULT_CTX);
            break;
          case "project_list":
            result = tools.project_list(DEFAULT_CTX);
            break;
          case "audit_log":
            result = tools.audit_log(DEFAULT_CTX, toolArgs);
            break;
          default:
            return {
              jsonrpc: "2.0",
              id,
              error: { code: -32601, message: `Unknown tool: ${toolName}` }
            };
        }

        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [
              {
                type: "text",
                text: JSON.stringify(result, null, 2)
              }
            ]
          }
        };

      case "notifications/initialized":
        // Client notification, no response needed
        return { jsonrpc: "2.0", id, result: {} };

      default:
        return {
          jsonrpc: "2.0",
          id,
          error: { code: -32601, message: `Unknown method: ${method}` }
        };
    }
  } catch (err: any) {
    return {
      jsonrpc: "2.0",
      id,
      error: { code: -32000, message: err.message ?? "Unknown error" }
    };
  }
}

// Main: Read from stdin, write to stdout
const rl = readline.createInterface({
  input: process.stdin,
  output: process.stdout,
  terminal: false
});

rl.on("line", (line) => {
  try {
    const request = JSON.parse(line) as McpRequest;
    const response = handleRequest(request);
    process.stdout.write(JSON.stringify(response) + "\n");
  } catch (err: any) {
    const errorResponse: McpResponse = {
      jsonrpc: "2.0",
      id: "error",
      error: { code: -32700, message: "Parse error: " + err.message }
    };
    process.stdout.write(JSON.stringify(errorResponse) + "\n");
  }
});

rl.on("close", () => {
  process.exit(0);
});

// Log startup to stderr (not stdout, to not interfere with MCP protocol)
console.error("[the-brain] MCP STDIO server started");
console.error(`[the-brain] sqlite: ${SQLITE_PATH}`);
