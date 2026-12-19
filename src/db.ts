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
  const applySchema = db.transaction(() => {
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

    CREATE TABLE IF NOT EXISTS project_memberships (
      userId TEXT NOT NULL, projectId TEXT NOT NULL, orgId TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('active', 'revoked')),
      createdAt TEXT NOT NULL DEFAULT (datetime('now')), revokedAt TEXT,
      PRIMARY KEY(userId, projectId),
      FOREIGN KEY(userId) REFERENCES users(id),
      FOREIGN KEY(projectId) REFERENCES projects(id),
      FOREIGN KEY(orgId) REFERENCES orgs(id),
      CHECK((status = 'active' AND revokedAt IS NULL) OR (status = 'revoked' AND revokedAt IS NOT NULL))
    );
    CREATE INDEX IF NOT EXISTS idx_project_memberships_active_user
      ON project_memberships(userId, projectId, orgId) WHERE status = 'active';

    CREATE TRIGGER IF NOT EXISTS trg_project_memberships_tenant_guard_insert
    BEFORE INSERT ON project_memberships
    WHEN NOT EXISTS (
      SELECT 1 FROM users u JOIN projects p ON p.id = NEW.projectId
      WHERE u.id = NEW.userId AND u.orgId = NEW.orgId AND p.orgId = NEW.orgId
    )
    BEGIN
      SELECT RAISE(ABORT, 'project membership tenant ownership mismatch');
    END;

    CREATE TRIGGER IF NOT EXISTS trg_project_memberships_tenant_guard_update
    BEFORE UPDATE OF userId, projectId, orgId ON project_memberships
    WHEN NOT EXISTS (
      SELECT 1 FROM users u JOIN projects p ON p.id = NEW.projectId
      WHERE u.id = NEW.userId AND u.orgId = NEW.orgId AND p.orgId = NEW.orgId
    )
    BEGIN
      SELECT RAISE(ABORT, 'project membership tenant ownership mismatch');
    END;

    CREATE INDEX IF NOT EXISTS idx_memories_org_project_created ON memories(orgId, projectId, createdAt);
    CREATE INDEX IF NOT EXISTS idx_audit_org_project_created ON audit(orgId, projectId, createdAt);

    CREATE TRIGGER IF NOT EXISTS trg_memories_tenant_guard_insert
    BEFORE INSERT ON memories
    WHEN NOT EXISTS (
      SELECT 1 FROM users u JOIN projects p ON p.id = NEW.projectId
      WHERE u.id = NEW.userId AND u.orgId = NEW.orgId AND p.orgId = NEW.orgId
    )
    BEGIN
      SELECT RAISE(ABORT, 'memory tenant ownership mismatch');
    END;

    CREATE TRIGGER IF NOT EXISTS trg_memories_tenant_guard_update
    BEFORE UPDATE OF orgId, projectId, userId ON memories
    WHEN NOT EXISTS (
      SELECT 1 FROM users u JOIN projects p ON p.id = NEW.projectId
      WHERE u.id = NEW.userId AND u.orgId = NEW.orgId AND p.orgId = NEW.orgId
    )
    BEGIN
      SELECT RAISE(ABORT, 'memory tenant ownership mismatch');
    END;

    CREATE TRIGGER IF NOT EXISTS trg_audit_tenant_guard_insert
    BEFORE INSERT ON audit
    WHEN NOT EXISTS (
      SELECT 1 FROM users u JOIN projects p ON p.id = NEW.projectId
      WHERE u.id = NEW.userId AND u.orgId = NEW.orgId AND p.orgId = NEW.orgId
    )
    BEGIN
      SELECT RAISE(ABORT, 'audit tenant ownership mismatch');
    END;

    CREATE TRIGGER IF NOT EXISTS trg_audit_tenant_guard_update
    BEFORE UPDATE OF orgId, projectId, userId ON audit
    WHEN NOT EXISTS (
      SELECT 1 FROM users u JOIN projects p ON p.id = NEW.projectId
      WHERE u.id = NEW.userId AND u.orgId = NEW.orgId AND p.orgId = NEW.orgId
    )
    BEGIN
      SELECT RAISE(ABORT, 'audit tenant ownership mismatch');
    END;
    `);
  });
  applySchema();

  // Intentionally do not seed an organization or administrator here.
  // Provisioning identities belongs to an explicit trusted bootstrap workflow.
}
