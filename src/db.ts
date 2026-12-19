import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";

export type DB = Database.Database;

export function openDb(sqlitePath: string): DB {
  const abs = path.isAbsolute(sqlitePath) ? sqlitePath : path.join(process.cwd(), sqlitePath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  const db = new Database(abs);
  // SQLite disables FK enforcement by default. Enable it before schema setup and
  // keep it enabled on this connection so tenant-owned rows cannot orphan.
  db.pragma("foreign_keys = ON");
  db.pragma("journal_mode = WAL");
  migrate(db);
  return db;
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
