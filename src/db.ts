import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";
import type { RequestContext } from "./context.js";

export type DB = Database.Database;

export function openDb(sqlitePath: string): DB {
  const abs = path.isAbsolute(sqlitePath) ? sqlitePath : path.join(process.cwd(), sqlitePath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  const db = new Database(abs);
  db.pragma("foreign_keys = ON");
  db.pragma("journal_mode = WAL");
  migrate(db);
  return db;
}

/**
 * Provision the configured HTTP service principal without ever borrowing a
 * seeded human administrator. Existing identifiers are accepted only when
 * their tenant relationships and service role match exactly.
 */
export function provisionServicePrincipal(
  db: DB,
  context: Pick<RequestContext, "orgId" | "userId" | "projectId">,
): void {
  const provision = db.transaction(() => {
    const org = db.prepare("SELECT id FROM orgs WHERE id = ?").get(context.orgId) as
      | { id: string }
      | undefined;
    if (!org) {
      db.prepare("INSERT INTO orgs (id, name) VALUES (?, ?)").run(
        context.orgId,
        `Service organization ${context.orgId}`,
      );
    }

    const user = db.prepare("SELECT id, orgId, role FROM users WHERE id = ?").get(context.userId) as
      | { id: string; orgId: string; role: string }
      | undefined;
    if (user) {
      if (user.orgId !== context.orgId || user.role !== "service") {
        throw new Error("Configured service user conflicts with an existing non-service identity");
      }
    } else {
      db.prepare("INSERT INTO users (id, orgId, email, role) VALUES (?, ?, ?, ?)").run(
        context.userId,
        context.orgId,
        `service+${encodeURIComponent(context.userId)}@service.invalid`,
        "service",
      );
    }

    const project = db.prepare("SELECT id, orgId FROM projects WHERE id = ?").get(context.projectId) as
      | { id: string; orgId: string }
      | undefined;
    if (project) {
      if (project.orgId !== context.orgId) {
        throw new Error("Configured service project belongs to a different organization");
      }
    } else {
      db.prepare("INSERT INTO projects (id, orgId, name) VALUES (?, ?, ?)").run(
        context.projectId,
        context.orgId,
        `Service project ${context.projectId}`,
      );
    }
  });

  provision.immediate();
}

function migrate(db: DB) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS orgs (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      createdAt TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      orgId TEXT NOT NULL,
      email TEXT NOT NULL,
      role TEXT NOT NULL,
      createdAt TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY(orgId) REFERENCES orgs(id)
    );

    CREATE TABLE IF NOT EXISTS projects (
      id TEXT PRIMARY KEY,
      orgId TEXT NOT NULL,
      name TEXT NOT NULL,
      description TEXT,
      createdAt TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY(orgId) REFERENCES orgs(id)
    );

    CREATE TABLE IF NOT EXISTS memories (
      id TEXT PRIMARY KEY,
      orgId TEXT NOT NULL,
      projectId TEXT NOT NULL,
      userId TEXT NOT NULL,
      type TEXT NOT NULL,
      content TEXT NOT NULL,
      tags TEXT NOT NULL DEFAULT '[]',
      createdAt TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY(orgId) REFERENCES orgs(id),
      FOREIGN KEY(projectId) REFERENCES projects(id),
      FOREIGN KEY(userId) REFERENCES users(id)
    );

    CREATE TABLE IF NOT EXISTS audit (
      id TEXT PRIMARY KEY,
      orgId TEXT NOT NULL,
      projectId TEXT NOT NULL,
      userId TEXT NOT NULL,
      action TEXT NOT NULL,
      metaJson TEXT NOT NULL DEFAULT '{}',
      createdAt TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY(orgId) REFERENCES orgs(id),
      FOREIGN KEY(projectId) REFERENCES projects(id),
      FOREIGN KEY(userId) REFERENCES users(id)
    );

    CREATE INDEX IF NOT EXISTS idx_memories_org_project_created ON memories(orgId, projectId, createdAt);
    CREATE INDEX IF NOT EXISTS idx_audit_org_project_created ON audit(orgId, projectId, createdAt);
  `);

  // Seed minimal org/user/project for local testing if empty
  const orgCount = db.prepare(`SELECT COUNT(*) as c FROM orgs`).get() as any;
  if (orgCount.c === 0) {
    db.prepare(`INSERT INTO orgs (id, name) VALUES (?, ?)`).run("org-001", "Activi Dev");
    db.prepare(`INSERT INTO users (id, orgId, email, role) VALUES (?, ?, ?, ?)`)
      .run("user-admin-001", "org-001", "admin@activi.dev", "admin");
    db.prepare(`INSERT INTO projects (id, orgId, name) VALUES (?, ?, ?)`)
      .run("proj-001", "org-001", "Cloud Agents");
  }
}
