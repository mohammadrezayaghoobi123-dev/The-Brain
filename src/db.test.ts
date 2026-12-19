import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { test } from "node:test";
import { provisionServicePrincipal } from "./db.js";

function createSchema() {
  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  db.exec(`
    CREATE TABLE orgs (id TEXT PRIMARY KEY, name TEXT NOT NULL);
    CREATE TABLE users (
      id TEXT PRIMARY KEY,
      orgId TEXT NOT NULL,
      email TEXT NOT NULL,
      role TEXT NOT NULL,
      FOREIGN KEY(orgId) REFERENCES orgs(id)
    );
    CREATE TABLE projects (
      id TEXT PRIMARY KEY,
      orgId TEXT NOT NULL,
      name TEXT NOT NULL,
      FOREIGN KEY(orgId) REFERENCES orgs(id)
    );
  `);
  return db;
}

const principal = {
  orgId: "org-service",
  userId: "user-brain-service",
  projectId: "project-brain",
};

test("service principal provisioning creates valid FK-linked rows and is idempotent", () => {
  const db = createSchema();
  try {
    provisionServicePrincipal(db as never, principal);
    provisionServicePrincipal(db as never, principal);

    assert.deepEqual(
      db.prepare("SELECT id, name FROM orgs").all(),
      [{ id: "org-service", name: "Service organization org-service" }],
    );
    assert.deepEqual(
      db.prepare("SELECT id, orgId, role FROM users").all(),
      [{ id: "user-brain-service", orgId: "org-service", role: "service" }],
    );
    assert.deepEqual(
      db.prepare("SELECT id, orgId FROM projects").all(),
      [{ id: "project-brain", orgId: "org-service" }],
    );
    assert.equal(
      db.prepare("PRAGMA foreign_key_check").all().length,
      0,
    );
  } finally {
    db.close();
  }
});

test("service principal provisioning refuses to reuse a human administrator identity", () => {
  const db = createSchema();
  try {
    db.prepare("INSERT INTO orgs (id, name) VALUES (?, ?)").run("org-service", "Existing");
    db.prepare("INSERT INTO users (id, orgId, email, role) VALUES (?, ?, ?, ?)").run(
      "user-brain-service",
      "org-service",
      "admin@example.invalid",
      "admin",
    );

    assert.throws(
      () => provisionServicePrincipal(db as never, principal),
      /conflicts with an existing non-service identity/,
    );
    assert.equal((db.prepare("SELECT COUNT(*) AS count FROM projects").get() as { count: number }).count, 0);
    assert.equal((db.prepare("SELECT role FROM users WHERE id = ?").get(principal.userId) as { role: string }).role, "admin");
  } finally {
    db.close();
  }
});

test("service principal provisioning rejects cross-organization project collisions atomically", () => {
  const db = createSchema();
  try {
    db.prepare("INSERT INTO orgs (id, name) VALUES (?, ?)").run("org-service", "Service");
    db.prepare("INSERT INTO orgs (id, name) VALUES (?, ?)").run("org-other", "Other");
    db.prepare("INSERT INTO projects (id, orgId, name) VALUES (?, ?, ?)").run(
      "project-brain",
      "org-other",
      "Foreign project",
    );

    assert.throws(
      () => provisionServicePrincipal(db as never, principal),
      /belongs to a different organization/,
    );
    assert.equal((db.prepare("SELECT COUNT(*) AS count FROM users").get() as { count: number }).count, 0);
    assert.equal(
      (db.prepare("SELECT orgId FROM projects WHERE id = ?").get(principal.projectId) as { orgId: string }).orgId,
      "org-other",
    );
  } finally {
    db.close();
  }
});
