import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../dist/db.js";
import { resolveStdioContext } from "../dist/stdio-auth.js";
import { resolveRequestContext } from "../dist/auth.js";

function withDatabase(run) {
  const directory = mkdtempSync(join(tmpdir(), "the-brain-auth-"));
  const db = openDb(join(directory, "test.sqlite"));
  try {
    db.prepare("INSERT INTO orgs (id, name) VALUES (?, ?)").run("org-b", "Organization B");
    db.prepare("INSERT INTO users (id, orgId, email, role) VALUES (?, ?, ?, ?)").run("user-b", "org-b", "user-b@example.test", "viewer");
    db.prepare("INSERT INTO projects (id, orgId, name) VALUES (?, ?, ?)").run("project-b", "org-b", "Project B");
    db.prepare("INSERT INTO users (id, orgId, email, role) VALUES (?, ?, ?, ?)").run("user-unknown-role", "org-b", "unknown@example.test", "superadmin");
    return run(db);
  } finally {
    db.close();
    rmSync(directory, { recursive: true, force: true });
  }
}

test("STDIO identity is resolved against real SQLite rows and actual persisted role", () => {
  withDatabase((db) => {
    const context = resolveStdioContext(db, {
      BRAIN_STDIO_ENABLED: "true",
      BRAIN_STDIO_USER_ID: "user-b",
      BRAIN_STDIO_PROJECT_ID: "project-b"
    });
    assert.deepEqual(context, { orgId: "org-b", userId: "user-b", role: "viewer", projectId: "project-b" });
  });
});

test("HTTP identity resolver rejects a real cross-organization project", () => {
  withDatabase((db) => {
    assert.throws(() => resolveRequestContext(db, {
      sub: "user-b", project_id: "proj-001", iss: "issuer", aud: "audience", exp: 9999999999, iat: 1
    }), { status: 401 });
    const allowed = resolveRequestContext(db, {
      sub: "user-b", project_id: "project-b", iss: "issuer", aud: "audience", exp: 9999999999, iat: 1
    });
    assert.deepEqual(allowed, { orgId: "org-b", userId: "user-b", role: "viewer", projectId: "project-b" });
  });
});

test("HTTP and STDIO identity resolvers reject unknown database roles", () => {
  withDatabase((db) => {
    assert.throws(() => resolveStdioContext(db, {
      BRAIN_STDIO_ENABLED: "true",
      BRAIN_STDIO_USER_ID: "user-unknown-role",
      BRAIN_STDIO_PROJECT_ID: "project-b"
    }), /unsupported role/);
    assert.throws(() => resolveRequestContext(db, {
      sub: "user-unknown-role", project_id: "project-b", iss: "issuer", aud: "audience", exp: 9999999999, iat: 1
    }), { status: 401 });
  });
});
