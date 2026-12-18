import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";

export type DB = Database.Database;

const CURRENT_SCHEMA_VERSION = 2;

const LEGACY_REQUIRED_COLUMNS: Record<string, string[]> = {
  orgs: ["id", "name", "createdAt"],
  users: ["id", "orgId", "email", "role", "createdAt"],
  projects: ["id", "orgId", "name", "description", "createdAt"],
  memories: ["id", "orgId", "projectId", "userId", "type", "content", "tags", "createdAt"],
  audit: ["id", "orgId", "projectId", "userId", "action", "metaJson", "createdAt"],
};

export function openDb(sqlitePath: string): DB {
  const abs = path.isAbsolute(sqlitePath) ? sqlitePath : path.join(process.cwd(), sqlitePath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  const db = new Database(abs);

  try {
    db.pragma("foreign_keys = ON");
    db.pragma("busy_timeout = 5000");
    db.pragma("journal_mode = WAL");
    migrate(db);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function tableExists(db: DB, table: string): boolean {
  return Boolean(db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
  ).get(table));
}

function tableColumns(db: DB, table: string): Set<string> {
  return new Set(
    (db.prepare(`PRAGMA table_info("${table}")`).all() as Array<{ name: string }>).map((row) => row.name),
  );
}

function validateLegacySchema(db: DB): void {
  for (const [table, requiredColumns] of Object.entries(LEGACY_REQUIRED_COLUMNS)) {
    if (!tableExists(db, table)) {
      throw new Error(`Unsupported unversioned database: missing legacy schema table ${table}`);
    }
    const columns = tableColumns(db, table);
    const missing = requiredColumns.filter((column) => !columns.has(column));
    if (missing.length > 0) {
      throw new Error(`Unsupported unversioned database: legacy schema ${table} is missing columns: ${missing.join(", ")}`);
    }
  }

  const violations = db.pragma("foreign_key_check") as unknown[];
  if (violations.length > 0) {
    throw new Error("Legacy database contains foreign-key violations; migration stopped without modifying data");
  }
}

function createLegacyBaseSchema(db: DB): void {
  db.exec(`
    CREATE TABLE orgs (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      createdAt TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE users (
      id TEXT PRIMARY KEY,
      orgId TEXT NOT NULL,
      email TEXT NOT NULL,
      role TEXT NOT NULL,
      createdAt TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY(orgId) REFERENCES orgs(id)
    );

    CREATE TABLE projects (
      id TEXT PRIMARY KEY,
      orgId TEXT NOT NULL,
      name TEXT NOT NULL,
      description TEXT,
      createdAt TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY(orgId) REFERENCES orgs(id)
    );

    CREATE TABLE memories (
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

    CREATE TABLE audit (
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

    CREATE INDEX idx_memories_org_project_created ON memories(orgId, projectId, createdAt);
    CREATE INDEX idx_audit_org_project_created ON audit(orgId, projectId, createdAt);
  `);
}

function migrateToVersionOne(db: DB): void {
  const appTables = db.prepare(
    "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'",
  ).all() as Array<{ name: string }>;

  const transaction = db.transaction(() => {
    if (appTables.length === 0) {
      createLegacyBaseSchema(db);
    } else {
      validateLegacySchema(db);
    }
    db.pragma("user_version = 1");
  });
  transaction.immediate();
}

function migrateToVersionTwo(db: DB): void {
  const transaction = db.transaction(() => {
    const memoryColumns = tableColumns(db, "memories");
    const additions: Array<[string, string]> = [
      ["summary", "TEXT"],
      ["sourceJson", "TEXT"],
      ["metadataJson", "TEXT"],
      ["deletedAt", "TEXT"],
      ["deletedBy", "TEXT"],
    ];

    for (const [column, definition] of additions) {
      if (!memoryColumns.has(column)) {
        db.exec(`ALTER TABLE memories ADD COLUMN "${column}" ${definition}`);
      }
    }

    db.exec(`
      CREATE TABLE IF NOT EXISTS idempotency_records (
        id TEXT PRIMARY KEY,
        orgId TEXT NOT NULL,
        projectId TEXT NOT NULL,
        operation TEXT NOT NULL,
        idempotencyKey TEXT NOT NULL,
        requestHash TEXT NOT NULL,
        responseStatus INTEGER NOT NULL CHECK (responseStatus IN (200, 201)),
        responseJson TEXT NOT NULL,
        createdAt TEXT NOT NULL,
        FOREIGN KEY(orgId) REFERENCES orgs(id),
        FOREIGN KEY(projectId) REFERENCES projects(id),
        UNIQUE(orgId, projectId, operation, idempotencyKey)
      );

      CREATE INDEX IF NOT EXISTS idx_memories_active_org_project_created
        ON memories(orgId, projectId, createdAt) WHERE deletedAt IS NULL;
      CREATE INDEX IF NOT EXISTS idx_idempotency_created
        ON idempotency_records(createdAt);
      CREATE TRIGGER IF NOT EXISTS audit_append_only_update
        BEFORE UPDATE ON audit BEGIN
          SELECT RAISE(ABORT, 'audit is append-only');
        END;
      CREATE TRIGGER IF NOT EXISTS audit_append_only_delete
        BEFORE DELETE ON audit BEGIN
          SELECT RAISE(ABORT, 'audit is append-only');
        END;
    `);

    const violations = db.pragma("foreign_key_check") as unknown[];
    if (violations.length > 0) {
      throw new Error("Foreign-key validation failed during schema migration");
    }
    db.pragma("user_version = 2");
  });
  transaction.immediate();
}

function migrate(db: DB): void {
  let version = Number(db.pragma("user_version", { simple: true }) ?? 0);
  if (!Number.isInteger(version) || version < 0 || version > CURRENT_SCHEMA_VERSION) {
    throw new Error(`Unsupported database schema version: ${version}`);
  }

  if (version === 0) {
    migrateToVersionOne(db);
    version = 1;
  }
  if (version === 1) {
    migrateToVersionTwo(db);
    version = 2;
  }
  if (version !== CURRENT_SCHEMA_VERSION) {
    throw new Error(`Database migration did not reach schema version ${CURRENT_SCHEMA_VERSION}`);
  }
}
