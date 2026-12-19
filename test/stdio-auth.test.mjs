import test from "node:test";
import assert from "node:assert/strict";
import { resolveStdioContext } from "../dist/stdio-auth.js";

function fakeDb() {
  const users = new Map([
    ["member-1", { id: "member-1", orgId: "org-a", role: "user" }],
    ["admin-1", { id: "admin-1", orgId: "org-a", role: "admin" }]
  ]);
  const projects = new Map([
    ["project-a", { id: "project-a", orgId: "org-a" }],
    ["project-b", { id: "project-b", orgId: "org-b" }]
  ]);
  const memberships = new Map([
    ["member-1:project-a", { status: "active" }],
    ["admin-1:project-a", { status: "revoked" }]
  ]);
  return { prepare(sql) { return { get(...args) {
    if (sql === "SELECT id, orgId, role FROM users WHERE id = ?") return users.get(args[0]);
    if (sql === "SELECT id, orgId FROM projects WHERE id = ?") return projects.get(args[0]);
    if (sql.includes("FROM project_memberships")) return memberships.get(args[0] + ":" + args[1]);
    throw new Error("Unexpected SQL: " + sql);
  } }; } };
}

test("STDIO is disabled unless explicitly enabled", () => {
  assert.throws(() => resolveStdioContext(fakeDb(), {}), /STDIO is disabled/);
});
test("STDIO requires explicit user and project identifiers", () => {
  assert.throws(() => resolveStdioContext(fakeDb(), { BRAIN_STDIO_ENABLED: "true" }), /USER_ID and BRAIN_STDIO_PROJECT_ID are required/);
});
test("STDIO refuses unknown users and cross-organization projects", () => {
  assert.throws(() => resolveStdioContext(fakeDb(), { BRAIN_STDIO_ENABLED: "true", BRAIN_STDIO_USER_ID: "missing", BRAIN_STDIO_PROJECT_ID: "project-a" }), /user does not exist/);
  assert.throws(() => resolveStdioContext(fakeDb(), { BRAIN_STDIO_ENABLED: "true", BRAIN_STDIO_USER_ID: "member-1", BRAIN_STDIO_PROJECT_ID: "project-b" }), /not in the user's organization/);
});
test("STDIO derives role and organization from SQLite", () => {
  const context = resolveStdioContext(fakeDb(), { BRAIN_STDIO_ENABLED: "true", BRAIN_STDIO_USER_ID: "member-1", BRAIN_STDIO_PROJECT_ID: "project-a", BRAIN_STDIO_ROLE: "admin", BRAIN_STDIO_ORG_ID: "org-b" });
  assert.deepEqual(context, { orgId: "org-a", userId: "member-1", role: "user", projectId: "project-a" });
});

test("STDIO rejects revoked project memberships", () => {
  assert.throws(() => resolveStdioContext(fakeDb(), {
    BRAIN_STDIO_ENABLED: "true", BRAIN_STDIO_USER_ID: "admin-1", BRAIN_STDIO_PROJECT_ID: "project-a"
  }), /no active project membership/);
  assert.throws(() => resolveStdioContext(fakeDb(), {
    BRAIN_STDIO_ENABLED: "true", BRAIN_STDIO_USER_ID: "member-1", BRAIN_STDIO_PROJECT_ID: "project-b"
  }), /not in the user's organization/);
});
