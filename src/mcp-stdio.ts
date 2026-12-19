#!/usr/bin/env node
/** Local-only MCP STDIO server; explicitly configured, database-backed identity required. */
import * as readline from "node:readline";
import { openDb } from "./db.js";
import { createTools } from "./tools.js";
import { resolveStdioContext, type StdioEnvironment } from "./stdio-auth.js";
import type { RequestContext } from "./context.js";

const SQLITE_PATH = process.env.SQLITE_PATH ?? "./data/brain.sqlite";
const stdioEnvironment: StdioEnvironment = {
  BRAIN_STDIO_ENABLED: process.env.BRAIN_STDIO_ENABLED,
  BRAIN_STDIO_USER_ID: process.env.BRAIN_STDIO_USER_ID,
  BRAIN_STDIO_PROJECT_ID: process.env.BRAIN_STDIO_PROJECT_ID
};
const db = openDb(SQLITE_PATH);
let startupContext: RequestContext;
try {
  startupContext = resolveStdioContext(db, stdioEnvironment);
} catch (error) {
  console.error("[the-brain] STDIO startup refused:", error instanceof Error ? error.message : "invalid configuration");
  db.close();
  process.exit(1);
}
const tools = createTools(db);

interface McpRequest { jsonrpc: "2.0"; id: string | number; method: string; params?: Record<string, unknown>; }
interface McpResponse { jsonrpc: "2.0"; id: string | number; result?: unknown; error?: { code: number; message: string }; }

const TOOL_DEFINITIONS = [
  { name: "memory_store", description: "Store a memory in the brain", inputSchema: { type: "object", properties: { type: { type: "string" }, content: { type: "string" }, tags: { type: "array", items: { type: "string" } } }, required: ["type", "content"] } },
  { name: "memory_search", description: "Search memories by query string", inputSchema: { type: "object", properties: { query: { type: "string" }, type: { type: "string" }, limit: { type: "number" } }, required: ["query"] } },
  { name: "memory_recent", description: "Get recent memories", inputSchema: { type: "object", properties: { limit: { type: "number" } } } },
  { name: "memory_stats", description: "Get memory statistics", inputSchema: { type: "object", properties: {} } },
  { name: "project_list", description: "List projects in which the configured identity has active membership", inputSchema: { type: "object", properties: {} } },
  { name: "project_member_grant", description: "Grant a same-organization user active membership in this project (admin only)", inputSchema: { type: "object", properties: { userId: { type: "string" } }, required: ["userId"], additionalProperties: false } },
  { name: "project_member_revoke", description: "Revoke a same-organization user's active membership in this project (admin only)", inputSchema: { type: "object", properties: { userId: { type: "string" } }, required: ["userId"], additionalProperties: false } },
  { name: "audit_log", description: "Log an audit event", inputSchema: { type: "object", properties: { action: { type: "string" }, meta: { type: "object" } }, required: ["action"] } }
];

function handleRequest(request: McpRequest): McpResponse {
  const { id, method, params } = request;
  try {
    switch (method) {
      case "initialize":
        return { jsonrpc: "2.0", id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "the-brain", version: "1.0.0" } } };
      case "tools/list":
        return { jsonrpc: "2.0", id, result: { tools: TOOL_DEFINITIONS } };
      case "tools/call": {
        // Re-read user role, organization, project, and active membership for EVERY call.
        // A long-lived STDIO process must not retain authority after revocation/downgrade.
        const context = resolveStdioContext(db, stdioEnvironment);
        const toolName = (params as any)?.name;
        const toolArgs = (params as any)?.arguments ?? {};
        let result: unknown;
        switch (toolName) {
          case "memory_store": result = tools.memory_store(context, toolArgs); break;
          case "memory_search": result = tools.memory_search(context, toolArgs); break;
          case "memory_recent": result = tools.memory_recent(context, toolArgs); break;
          case "memory_stats": result = tools.memory_stats(context); break;
          case "project_list": result = tools.project_list(context); break;
          case "project_member_grant": result = tools.project_member_grant(context, toolArgs); break;
          case "project_member_revoke": result = tools.project_member_revoke(context, toolArgs); break;
          case "audit_log": result = tools.audit_log(context, toolArgs); break;
          default: return { jsonrpc: "2.0", id, error: { code: -32601, message: `Unknown tool: ${String(toolName)}` } };
        }
        return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] } };
      }
      case "notifications/initialized": return { jsonrpc: "2.0", id, result: {} };
      default: return { jsonrpc: "2.0", id, error: { code: -32601, message: `Unknown method: ${method}` } };
    }
  } catch (error) {
    return { jsonrpc: "2.0", id, error: { code: -32000, message: error instanceof Error ? error.message : "Unknown error" } };
  }
}

const rl = readline.createInterface({ input: process.stdin, terminal: false });
rl.on("line", (line) => {
  try {
    process.stdout.write(JSON.stringify(handleRequest(JSON.parse(line) as McpRequest)) + "\n");
  } catch {
    const response: McpResponse = { jsonrpc: "2.0", id: "error", error: { code: -32700, message: "Parse error" } };
    process.stdout.write(JSON.stringify(response) + "\n");
  }
});
rl.on("close", () => { db.close(); process.exit(0); });
console.error("[the-brain] MCP STDIO server started in explicitly configured local mode");
console.error(`[the-brain] sqlite: ${SQLITE_PATH}`);
console.error(`[the-brain] identity: ${startupContext.userId} / ${startupContext.projectId}`);
