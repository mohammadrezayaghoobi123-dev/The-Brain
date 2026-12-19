import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../dist/db.js";
import { createTools } from "../dist/tools.js";

test("database roles enforce read-only viewer, write-capable user, and admin project creation", () => {
  const directory = mkdtempSync(join(tmpdir(), "the-brain-rbac-"));
  const db = openDb(join(directory, "rbac.sqlite"));
  try {
    db.prepare("INSERT INTO orgs (id, name) VALUES (?, ?)").run("org-001", "RBAC Test Organization");
    db.prepare("INSERT INTO projects (id, orgId, name) VALUES (?, ?, ?)").run("proj-001", "org-001", "RBAC Test Project");
    db.prepare("INSERT INTO users (id, orgId, email, role) VALUES (?, ?, ?, ?)").run("user-admin-001", "org-001", "admin@example.test", "admin");
    db.prepare("INSERT INTO users (id, orgId, email, role) VALUES (?, ?, ?, ?)").run("user-regular", "org-001", "regular@example.test", "user");
    db.prepare("INSERT INTO users (id, orgId, email, role) VALUES (?, ?, ?, ?)").run("user-viewer", "org-001", "viewer@example.test", "viewer");
    db.prepare("INSERT INTO project_memberships (userId, projectId, orgId, status) VALUES (?, ?, ?, 'active')").run("user-admin-001", "proj-001", "org-001");
    db.prepare("INSERT INTO project_memberships (userId, projectId, orgId, status) VALUES (?, ?, ?, 'active')").run("user-regular", "proj-001", "org-001");
    db.prepare("INSERT INTO project_memberships (userId, projectId, orgId, status) VALUES (?, ?, ?, 'active')").run("user-viewer", "proj-001", "org-001");
    const tools = createTools(db);
    const admin = { orgId: "org-001", userId: "user-admin-001", role: "admin", projectId: "proj-001" };
    const user = { orgId: "org-001", userId: "user-regular", role: "user", projectId: "proj-001" };
    const viewer = { orgId: "org-001", userId: "user-viewer", role: "viewer", projectId: "proj-001" };

    assert.ok(tools.memory_store(user, { type: "note", content: "user write" }).id);
    assert.ok(tools.audit_log(user, { action: "user.write" }).id);
    assert.throws(() => tools.project_create(user, { name: "not-admin" }), { status: 403 });

    assert.equal(tools.memory_recent(viewer, { limit: 10 }).length, 1);
    assert.equal(tools.memory_stats(viewer).total, 1);
    assert.throws(() => tools.memory_store(viewer, { type: "note", content: "forbidden" }), { status: 403 });
    assert.throws(() => tools.audit_log(viewer, { action: "forbidden" }), { status: 403 });
    assert.throws(() => tools.project_create(viewer, { name: "forbidden" }), { status: 403 });

    const created = tools.project_create(admin, { name: "admin-created" });
    assert.equal(created.name, "admin-created");
    assert.equal(db.prepare("SELECT status FROM project_memberships WHERE userId = ? AND projectId = ?").get("user-admin-001", created.id).status, "active");
    assert.throws(() => tools.project_member_grant(user, { userId: "user-viewer" }), { status: 403 });
    assert.throws(() => tools.project_member_revoke(viewer, { userId: "user-regular" }), { status: 403 });
    assert.throws(() => tools.project_member_grant(admin, { userId: "missing-user" }), { status: 404 });
    const grant = tools.project_member_grant(admin, { userId: "user-viewer" });
    assert.equal(grant.status, "active");
    const revoke = tools.project_member_revoke(admin, { userId: "user-viewer" });
    assert.equal(revoke.revoked, true);
    assert.equal(db.prepare("SELECT status FROM project_memberships WHERE userId = ? AND projectId = ?").get("user-viewer", "proj-001").status, "revoked");
    const auditActions = db.prepare("SELECT action FROM audit WHERE projectId = ? ORDER BY createdAt, rowid").all("proj-001").map((row) => row.action);
    assert.deepEqual(auditActions.slice(-2), ["project.membership.granted", "project.membership.revoked"]);
    assert.throws(() => tools.project_member_revoke(admin, { userId: "user-admin-001" }), { status: 409 });
    const adminCount = db.prepare("SELECT COUNT(*) AS count FROM project_memberships pm JOIN users u ON u.id = pm.userId WHERE pm.projectId = ? AND pm.status = 'active' AND u.role = 'admin'").get("proj-001").count;
    assert.equal(adminCount, 1);
  } finally {
    db.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
