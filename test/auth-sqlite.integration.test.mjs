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
    db.prepare("INSERT INTO orgs (id, name) VALUES (?, ?)").run("org-001", "Test Organization A");
    db.prepare("INSERT INTO users (id, orgId, email, role) VALUES (?, ?, ?, ?)").run("user-admin-001", "org-001", "admin@example.test", "admin");
    db.prepare("INSERT INTO projects (id, orgId, name) VALUES (?, ?, ?)").run("proj-001", "org-001", "Project A");
    db.prepare("INSERT INTO project_memberships (userId, projectId, orgId, status) VALUES (?, ?, ?, 'active')").run("user-admin-001", "proj-001", "org-001");
    db.prepare("INSERT INTO orgs (id, name) VALUES (?, ?)").run("org-b", "Organization B");
    db.prepare("INSERT INTO users (id, orgId, email, role) VALUES (?, ?, ?, ?)").run("user-b", "org-b", "user-b@example.test", "viewer");
    db.prepare("INSERT INTO projects (id, orgId, name) VALUES (?, ?, ?)").run("project-b", "org-b", "Project B");
    db.prepare("INSERT INTO project_memberships (userId, projectId, orgId, status) VALUES (?, ?, ?, 'active')").run("user-b", "project-b", "org-b");
    db.prepare("INSERT INTO users (id, orgId, email, role) VALUES (?, ?, ?, ?)").run("user-unknown-role", "org-b", "unknown@example.test", "superadmin");
    return run(db);
  } finally {
    db.close();
    rmSync(directory, { recursive: true, force: true });
  }
}

test("empty database initialization never creates a default organization or administrator", () => {
  const directory = mkdtempSync(join(tmpdir(), "the-brain-empty-db-"));
  const db = openDb(join(directory, "empty.sqlite"));
  try {
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM orgs").get().count, 0);
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM users").get().count, 0);
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM projects").get().count, 0);
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM users WHERE role = 'admin'").get().count, 0);
  } finally {
    db.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("SQLite schema migration is repeatable and preserves provisioned data", () => {
  const directory = mkdtempSync(join(tmpdir(), "the-brain-migration-repeat-"));
  const path = join(directory, "repeat.sqlite");
  let db = openDb(path);
  try {
    db.prepare("INSERT INTO orgs (id, name) VALUES (?, ?)").run("org-persist", "Persisted Organization");
    db.prepare("INSERT INTO users (id, orgId, email, role) VALUES (?, ?, ?, ?)").run("user-persist", "org-persist", "persist@example.test", "user");
    db.prepare("INSERT INTO projects (id, orgId, name) VALUES (?, ?, ?)").run("project-persist", "org-persist", "Persisted Project");
  } finally {
    db.close();
  }
  db = openDb(path);
  try {
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM users WHERE id = ?").get("user-persist").count, 1);
    assert.equal(db.pragma("foreign_keys", { simple: true }), 1);
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'trg_%_tenant_guard_%'").get().count, 6);
  } finally {
    db.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("SQLite foreign key enforcement is enabled and rejects orphan tenant records", () => {
  withDatabase((db) => {
    assert.equal(db.pragma("foreign_keys", { simple: true }), 1);
    assert.throws(() => db.prepare(
      "INSERT INTO memories (id, orgId, projectId, userId, type, content) VALUES (?, ?, ?, ?, ?, ?)"
    ).run("orphan-memory", "missing-org", "missing-project", "missing-user", "note", "must reject"));
    assert.throws(() => db.prepare(
      "INSERT INTO audit (id, orgId, projectId, userId, action) VALUES (?, ?, ?, ?, ?)"
    ).run("orphan-audit", "missing-org", "missing-project", "missing-user", "must.reject"));
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM memories").get().count, 0);
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM audit").get().count, 0);
  });
});

test("SQLite tenant guards reject cross-organization membership ownership", () => {
  withDatabase((db) => {
    assert.throws(() => db.prepare(
      "INSERT INTO project_memberships (userId, projectId, orgId, status) VALUES (?, ?, ?, 'active')"
    ).run("user-admin-001", "project-b", "org-001"));
    assert.throws(() => db.prepare(
      "INSERT INTO project_memberships (userId, projectId, orgId, status) VALUES (?, ?, ?, 'active')"
    ).run("user-b", "proj-001", "org-b"));
    assert.throws(() => db.prepare(
      "UPDATE project_memberships SET orgId = ? WHERE userId = ? AND projectId = ?"
    ).run("org-b", "user-admin-001", "proj-001"));
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM project_memberships").get().count, 2);
  });
});

test("SQLite tenant guards reject cross-organization memory and audit ownership", () => {
  withDatabase((db) => {
    assert.throws(() => db.prepare(
      "INSERT INTO memories (id, orgId, projectId, userId, type, content) VALUES (?, ?, ?, ?, ?, ?)"
    ).run("cross-org-user", "org-b", "project-b", "user-admin-001", "note", "must reject"));
    assert.throws(() => db.prepare(
      "INSERT INTO memories (id, orgId, projectId, userId, type, content) VALUES (?, ?, ?, ?, ?, ?)"
    ).run("cross-org-project", "org-b", "proj-001", "user-b", "note", "must reject"));
    assert.throws(() => db.prepare(
      "INSERT INTO audit (id, orgId, projectId, userId, action) VALUES (?, ?, ?, ?, ?)"
    ).run("cross-org-audit", "org-b", "project-b", "user-admin-001", "must.reject"));

    db.prepare(
      "INSERT INTO memories (id, orgId, projectId, userId, type, content) VALUES (?, ?, ?, ?, ?, ?)"
    ).run("valid-memory", "org-b", "project-b", "user-b", "note", "valid");
    assert.throws(() => db.prepare("UPDATE memories SET userId = ? WHERE id = ?").run("user-admin-001", "valid-memory"));
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM memories WHERE id LIKE 'cross-%'").get().count, 0);
  });
});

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
