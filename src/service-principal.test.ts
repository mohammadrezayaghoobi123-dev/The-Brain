import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { openDb } from "./db.js";
import {
  provisionLocalDevelopmentContext,
  provisionServicePrincipal,
  validateServicePrincipal,
} from "./service-principal.js";

function withDb(run: (db: ReturnType<typeof openDb>) => void): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "the-brain-principal-test-"));
  const db = openDb(path.join(dir, "brain.sqlite"));
  try {
    run(db);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const input = {
  orgId: "org-service",
  orgName: "Service Org",
  userId: "user-service",
  userEmail: "brain-service@example.invalid",
  projectId: "project-service",
  projectName: "Brain Service",
};

test("service principal provisioning is explicit, idempotent and scope-validated", () => {
  withDb((db) => {
    provisionServicePrincipal(db, input);
    const context = { orgId: input.orgId, userId: input.userId, projectId: input.projectId, role: "service" };
    assert.deepEqual(validateServicePrincipal(db, context), { ok: true });
    provisionServicePrincipal(db, input);
    assert.equal((db.prepare("SELECT COUNT(*) AS count FROM orgs").get() as { count: number }).count, 1);
    assert.equal((db.prepare("SELECT COUNT(*) AS count FROM users").get() as { count: number }).count, 1);
    assert.equal((db.prepare("SELECT COUNT(*) AS count FROM projects").get() as { count: number }).count, 1);
    assert.equal((db.prepare("SELECT COUNT(*) AS count FROM audit WHERE action = ?").get("service_principal.provisioned") as { count: number }).count, 1);
  });
});

test("service provisioning never upgrades an existing admin user", () => {
  withDb((db) => {
    db.prepare("INSERT INTO orgs(id,name) VALUES (?,?)").run(input.orgId, input.orgName);
    db.prepare("INSERT INTO users(id,orgId,email,role) VALUES (?,?,?,?)")
      .run(input.userId, input.orgId, input.userEmail, "admin");
    db.prepare("INSERT INTO projects(id,orgId,name) VALUES (?,?,?)")
      .run(input.projectId, input.orgId, input.projectName);

    assert.throws(() => provisionServicePrincipal(db, input), /conflicts with provisioning/i);
    const user = db.prepare("SELECT role FROM users WHERE id = ?").get(input.userId) as { role: string };
    assert.equal(user.role, "admin");
  });
});

test("service provisioning rejects a project from another tenant without moving it", () => {
  withDb((db) => {
    db.prepare("INSERT INTO orgs(id,name) VALUES (?,?)").run(input.orgId, input.orgName);
    db.prepare("INSERT INTO orgs(id,name) VALUES (?,?)").run("org-other", "Other");
    db.prepare("INSERT INTO users(id,orgId,email,role) VALUES (?,?,?,?)")
      .run(input.userId, input.orgId, input.userEmail, "service");
    db.prepare("INSERT INTO projects(id,orgId,name) VALUES (?,?,?)")
      .run(input.projectId, "org-other", input.projectName);

    assert.throws(() => provisionServicePrincipal(db, input), /different organization/i);
    const project = db.prepare("SELECT orgId FROM projects WHERE id = ?").get(input.projectId) as { orgId: string };
    assert.equal(project.orgId, "org-other");
  });
});

test("local STDIO development seed is explicit and repeatable", () => {
  withDb((db) => {
    provisionLocalDevelopmentContext(db);
    provisionLocalDevelopmentContext(db);
    assert.equal((db.prepare("SELECT COUNT(*) AS count FROM orgs").get() as { count: number }).count, 1);
    assert.equal((db.prepare("SELECT role FROM users WHERE id='user-admin-001'").get() as { role: string }).role, "admin");
  });
});
