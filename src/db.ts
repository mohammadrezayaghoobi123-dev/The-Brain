import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";

export type DB = Database.Database;

const CURRENT_SCHEMA_VERSION = 7;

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
    // SQLite REPLACE deletes conflicting rows; recursive triggers are required
    // for the audit append-only DELETE guard to observe and reject that delete.
    db.pragma("recursive_triggers = ON");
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
    assertNoReservedTriggerNames(db, ["audit_append_only_update", "audit_append_only_delete"], 2);
    assertNoReservedSchemaObjects(db, [
      { type: "table", name: "idempotency_records" },
      { type: "index", name: "idx_memories_active_org_project_created" },
      { type: "index", name: "idx_idempotency_created" },
    ], 2);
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

function migrateToVersionThree(db: DB): void {
  const transaction = db.transaction(() => {
    assertNoReservedTriggerNames(db, [
      "memories_tenant_scope_insert",
      "memories_tenant_scope_update",
      "audit_tenant_scope_insert",
      "audit_tenant_scope_update",
      "idempotency_tenant_scope_insert",
      "idempotency_tenant_scope_update",
      "users_tenant_scope_update",
      "projects_tenant_scope_update",
    ], 3);
    const memoryMismatches = (db.prepare(`
      SELECT COUNT(*) AS count
      FROM memories AS m
      WHERE NOT EXISTS (
        SELECT 1 FROM projects AS p
        WHERE p.id = m.projectId AND p.orgId = m.orgId
      ) OR NOT EXISTS (
        SELECT 1 FROM users AS u
        WHERE u.id = m.userId AND u.orgId = m.orgId
      )
    `).get() as { count: number }).count;
    const auditMismatches = (db.prepare(`
      SELECT COUNT(*) AS count
      FROM audit AS a
      WHERE NOT EXISTS (
        SELECT 1 FROM projects AS p
        WHERE p.id = a.projectId AND p.orgId = a.orgId
      ) OR NOT EXISTS (
        SELECT 1 FROM users AS u
        WHERE u.id = a.userId AND u.orgId = a.orgId
      )
    `).get() as { count: number }).count;
    const receiptMismatches = (db.prepare(`
      SELECT COUNT(*) AS count
      FROM idempotency_records AS r
      WHERE NOT EXISTS (
        SELECT 1 FROM projects AS p
        WHERE p.id = r.projectId AND p.orgId = r.orgId
      )
    `).get() as { count: number }).count;

    if (memoryMismatches || auditMismatches || receiptMismatches) {
      throw new Error(
        `Tenant-scope integrity validation failed; memories=${memoryMismatches}, audit=${auditMismatches}, idempotency=${receiptMismatches}. Migration stopped without changing schema version.`,
      );
    }

    db.exec(`
      CREATE TRIGGER IF NOT EXISTS memories_tenant_scope_insert
      BEFORE INSERT ON memories
      WHEN NOT EXISTS (
        SELECT 1 FROM projects p WHERE p.id = NEW.projectId AND p.orgId = NEW.orgId
      ) OR NOT EXISTS (
        SELECT 1 FROM users u WHERE u.id = NEW.userId AND u.orgId = NEW.orgId
      )
      BEGIN SELECT RAISE(ABORT, 'tenant scope mismatch'); END;

      CREATE TRIGGER IF NOT EXISTS memories_tenant_scope_update
      BEFORE UPDATE OF orgId, projectId, userId ON memories
      WHEN NOT EXISTS (
        SELECT 1 FROM projects p WHERE p.id = NEW.projectId AND p.orgId = NEW.orgId
      ) OR NOT EXISTS (
        SELECT 1 FROM users u WHERE u.id = NEW.userId AND u.orgId = NEW.orgId
      )
      BEGIN SELECT RAISE(ABORT, 'tenant scope mismatch'); END;

      CREATE TRIGGER IF NOT EXISTS audit_tenant_scope_insert
      BEFORE INSERT ON audit
      WHEN NOT EXISTS (
        SELECT 1 FROM projects p WHERE p.id = NEW.projectId AND p.orgId = NEW.orgId
      ) OR NOT EXISTS (
        SELECT 1 FROM users u WHERE u.id = NEW.userId AND u.orgId = NEW.orgId
      )
      BEGIN SELECT RAISE(ABORT, 'tenant scope mismatch'); END;

      CREATE TRIGGER IF NOT EXISTS audit_tenant_scope_update
      BEFORE UPDATE OF orgId, projectId, userId ON audit
      WHEN NOT EXISTS (
        SELECT 1 FROM projects p WHERE p.id = NEW.projectId AND p.orgId = NEW.orgId
      ) OR NOT EXISTS (
        SELECT 1 FROM users u WHERE u.id = NEW.userId AND u.orgId = NEW.orgId
      )
      BEGIN SELECT RAISE(ABORT, 'tenant scope mismatch'); END;

      CREATE TRIGGER IF NOT EXISTS idempotency_tenant_scope_insert
      BEFORE INSERT ON idempotency_records
      WHEN NOT EXISTS (
        SELECT 1 FROM projects p WHERE p.id = NEW.projectId AND p.orgId = NEW.orgId
      )
      BEGIN SELECT RAISE(ABORT, 'tenant scope mismatch'); END;

      CREATE TRIGGER IF NOT EXISTS idempotency_tenant_scope_update
      BEFORE UPDATE OF orgId, projectId ON idempotency_records
      WHEN NOT EXISTS (
        SELECT 1 FROM projects p WHERE p.id = NEW.projectId AND p.orgId = NEW.orgId
      )
      BEGIN SELECT RAISE(ABORT, 'tenant scope mismatch'); END;

      CREATE TRIGGER IF NOT EXISTS users_tenant_scope_update
      BEFORE UPDATE OF orgId ON users
      WHEN NEW.orgId <> OLD.orgId AND (
        EXISTS (SELECT 1 FROM memories m WHERE m.userId = OLD.id AND m.orgId <> NEW.orgId)
        OR EXISTS (SELECT 1 FROM audit a WHERE a.userId = OLD.id AND a.orgId <> NEW.orgId)
      )
      BEGIN SELECT RAISE(ABORT, 'tenant scope mismatch'); END;

      CREATE TRIGGER IF NOT EXISTS projects_tenant_scope_update
      BEFORE UPDATE OF orgId ON projects
      WHEN NEW.orgId <> OLD.orgId AND (
        EXISTS (SELECT 1 FROM memories m WHERE m.projectId = OLD.id AND m.orgId <> NEW.orgId)
        OR EXISTS (SELECT 1 FROM audit a WHERE a.projectId = OLD.id AND a.orgId <> NEW.orgId)
        OR EXISTS (SELECT 1 FROM idempotency_records r WHERE r.projectId = OLD.id AND r.orgId <> NEW.orgId)
      )
      BEGIN SELECT RAISE(ABORT, 'tenant scope mismatch'); END;
    `);

    db.pragma("user_version = 3");
  });
  transaction.immediate();
}

function migrateToVersionFour(db: DB): void {
  const transaction = db.transaction(() => {
    assertNoReservedTriggerNames(db, ["audit_append_only_insert"], 4);
    // REPLACE may delete a conflicting row without firing DELETE triggers
    // when recursive_triggers is disabled on another SQLite connection.
    // Reject duplicate audit IDs before SQLite applies conflict resolution.
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS audit_append_only_insert
      BEFORE INSERT ON audit
      WHEN EXISTS (SELECT 1 FROM audit WHERE id = NEW.id)
      BEGIN SELECT RAISE(ABORT, 'audit is append-only'); END;
    `);
    db.pragma("user_version = 4");
  });
  transaction.immediate();
}


function assertNoReservedSchemaObjects(
  db: DB,
  objects: readonly { type: "table" | "index"; name: string }[],
  version: number,
): void {
  // SQLite treats a same-named view as an existing object for CREATE TABLE IF NOT EXISTS.
  // Check views as well as tables for reserved table names, otherwise the DDL can no-op
  // and a later migration statement may fail for the wrong reason (or leave partial intent).
  const find = db.prepare(
    "SELECT 1 FROM sqlite_master WHERE (type = ? OR (? = 'table' AND type = 'view')) AND name = ?",
  );
  const collisions = objects
    .filter(({ type, name }) => Boolean(find.get(type, type, name)))
    .map(({ type, name }) => `${type}:${name}`);
  if (collisions.length > 0) {
    throw new Error(
      `Schema v${version} migration found pre-existing reserved schema objects: ${collisions.join(", ")}. Migration stopped without changing schema version.`,
    );
  }
}

function assertNoReservedTriggerNames(db: DB, names: readonly string[], version: number): void {
  const find = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = ?");
  const collisions = names.filter((name) => Boolean(find.get(name)));
  if (collisions.length > 0) {
    throw new Error(
      `Schema v${version} migration found pre-existing reserved trigger names: ${collisions.join(", ")}. Migration stopped without changing schema version.`,
    );
  }
}

function migrateToVersionFive(db: DB): void {
  const transaction = db.transaction(() => {
    assertNoReservedSchemaObjects(db, [
      { type: "table", name: "operation_fences" },
      { type: "index", name: "idx_operation_fences_created" },
    ], 5);
    assertNoReservedTriggerNames(db, [
      "operation_fences_tenant_scope_insert",
      "operation_fences_append_only_insert",
      "operation_fences_append_only_update",
      "operation_fences_append_only_delete",
      "idempotency_fence_blocks_receipt_insert",
      "idempotency_fence_blocks_receipt_update",
      "operation_fences_project_scope_update",
    ], 5);
    db.exec(`
      CREATE TABLE IF NOT EXISTS operation_fences (
        id TEXT PRIMARY KEY,
        orgId TEXT NOT NULL,
        projectId TEXT NOT NULL,
        operation TEXT NOT NULL,
        idempotencyKey TEXT NOT NULL,
        createdAt TEXT NOT NULL,
        FOREIGN KEY(orgId) REFERENCES orgs(id),
        FOREIGN KEY(projectId) REFERENCES projects(id),
        UNIQUE(orgId, projectId, operation, idempotencyKey)
      );

      CREATE INDEX IF NOT EXISTS idx_operation_fences_created
        ON operation_fences(createdAt);

      CREATE TRIGGER IF NOT EXISTS operation_fences_tenant_scope_insert
      BEFORE INSERT ON operation_fences
      WHEN NOT EXISTS (
        SELECT 1 FROM projects p WHERE p.id = NEW.projectId AND p.orgId = NEW.orgId
      )
      BEGIN SELECT RAISE(ABORT, 'tenant scope mismatch'); END;

      CREATE TRIGGER IF NOT EXISTS operation_fences_append_only_insert
      BEFORE INSERT ON operation_fences
      WHEN EXISTS (
        SELECT 1 FROM operation_fences f
        WHERE f.orgId = NEW.orgId AND f.projectId = NEW.projectId
          AND f.operation = NEW.operation AND f.idempotencyKey = NEW.idempotencyKey
      )
      BEGIN SELECT RAISE(ABORT, 'operation fence is append-only'); END;

      CREATE TRIGGER IF NOT EXISTS operation_fences_append_only_update
      BEFORE UPDATE ON operation_fences
      BEGIN SELECT RAISE(ABORT, 'operation fences are append-only'); END;

      CREATE TRIGGER IF NOT EXISTS operation_fences_append_only_delete
      BEFORE DELETE ON operation_fences
      BEGIN SELECT RAISE(ABORT, 'operation fences are append-only'); END;

      CREATE TRIGGER IF NOT EXISTS idempotency_fence_blocks_receipt_insert
      BEFORE INSERT ON idempotency_records
      WHEN EXISTS (
        SELECT 1 FROM operation_fences f
        WHERE f.orgId = NEW.orgId AND f.projectId = NEW.projectId
          AND f.operation = NEW.operation AND f.idempotencyKey = NEW.idempotencyKey
      )
      BEGIN SELECT RAISE(ABORT, 'operation terminalized'); END;

      CREATE TRIGGER IF NOT EXISTS idempotency_fence_blocks_receipt_update
      BEFORE UPDATE OF orgId, projectId, operation, idempotencyKey ON idempotency_records
      WHEN EXISTS (
        SELECT 1 FROM operation_fences f
        WHERE f.orgId = NEW.orgId AND f.projectId = NEW.projectId
          AND f.operation = NEW.operation AND f.idempotencyKey = NEW.idempotencyKey
      )
      BEGIN SELECT RAISE(ABORT, 'operation terminalized'); END;

      CREATE TRIGGER IF NOT EXISTS operation_fences_project_scope_update
      BEFORE UPDATE OF orgId ON projects
      WHEN NEW.orgId <> OLD.orgId AND EXISTS (
        SELECT 1 FROM operation_fences f
        WHERE f.projectId = OLD.id
      )
      BEGIN SELECT RAISE(ABORT, 'tenant scope mismatch'); END;
    `);
    db.pragma("user_version = 5");
  });
  transaction.immediate();
}


function migrateToVersionSix(db: DB): void {
  const transaction = db.transaction(() => {
    assertNoReservedTriggerNames(db, ["operation_fences_block_existing_receipt"], 6);
    const conflicts = (db.prepare(`
      SELECT COUNT(*) AS count
      FROM operation_fences AS f
      INNER JOIN idempotency_records AS r
        ON r.orgId = f.orgId
        AND r.projectId = f.projectId
        AND r.operation = f.operation
        AND r.idempotencyKey = f.idempotencyKey
    `).get() as { count: number }).count;

    if (conflicts > 0) {
      throw new Error(
        `Operation terminalization integrity validation failed; receipt_fence_conflicts=${conflicts}. Migration stopped without changing schema version.`,
      );
    }

    db.exec(`
      CREATE TRIGGER IF NOT EXISTS operation_fences_block_existing_receipt
      BEFORE INSERT ON operation_fences
      WHEN EXISTS (
        SELECT 1 FROM idempotency_records r
        WHERE r.orgId = NEW.orgId
          AND r.projectId = NEW.projectId
          AND r.operation = NEW.operation
          AND r.idempotencyKey = NEW.idempotencyKey
      )
      BEGIN SELECT RAISE(ABORT, 'operation already committed'); END;
    `);
    db.pragma("user_version = 6");
  });
  transaction.immediate();
}


function migrateToVersionSeven(db: DB): void {
  const transaction = db.transaction(() => {
    const orphanProjects = (db.prepare(`
      SELECT COUNT(*) AS count
      FROM operation_fences AS f
      LEFT JOIN projects AS p ON p.id = f.projectId
      WHERE p.id IS NULL
    `).get() as { count: number }).count;

    const orphanOrganizations = (db.prepare(`
      SELECT COUNT(*) AS count
      FROM operation_fences AS f
      LEFT JOIN orgs AS o ON o.id = f.orgId
      WHERE o.id IS NULL
    `).get() as { count: number }).count;

    const tenantScopeMismatches = (db.prepare(`
      SELECT COUNT(*) AS count
      FROM operation_fences AS f
      INNER JOIN projects AS p ON p.id = f.projectId
      WHERE p.orgId <> f.orgId
    `).get() as { count: number }).count;

    if (orphanProjects > 0 || orphanOrganizations > 0 || tenantScopeMismatches > 0) {
      throw new Error(
        `Operation fence identity integrity validation failed; orphan_projects=${orphanProjects}, orphan_organizations=${orphanOrganizations}, tenant_scope_mismatches=${tenantScopeMismatches}. Migration stopped without changing schema version.`,
      );
    }

    db.exec(`
      CREATE TRIGGER projects_operation_fence_block_delete
      BEFORE DELETE ON projects
      WHEN EXISTS (
        SELECT 1 FROM operation_fences f WHERE f.projectId = OLD.id
      )
      BEGIN SELECT RAISE(ABORT, 'operation fence protects project identity'); END;

      CREATE TRIGGER projects_operation_fence_block_identity_update
      BEFORE UPDATE OF id ON projects
      WHEN NEW.id IS NOT OLD.id AND EXISTS (
        SELECT 1 FROM operation_fences f
        WHERE f.projectId = OLD.id OR f.projectId = NEW.id
      )
      BEGIN SELECT RAISE(ABORT, 'operation fence protects project identity'); END;

      CREATE TRIGGER projects_operation_fence_block_identity_insert
      BEFORE INSERT ON projects
      WHEN EXISTS (
        SELECT 1 FROM operation_fences f WHERE f.projectId = NEW.id
      )
      BEGIN SELECT RAISE(ABORT, 'operation fence protects project identity'); END;

      CREATE TRIGGER orgs_operation_fence_block_delete
      BEFORE DELETE ON orgs
      WHEN EXISTS (
        SELECT 1 FROM operation_fences f WHERE f.orgId = OLD.id
      )
      BEGIN SELECT RAISE(ABORT, 'operation fence protects organization identity'); END;

      CREATE TRIGGER orgs_operation_fence_block_identity_update
      BEFORE UPDATE OF id ON orgs
      WHEN NEW.id IS NOT OLD.id AND EXISTS (
        SELECT 1 FROM operation_fences f
        WHERE f.orgId = OLD.id OR f.orgId = NEW.id
      )
      BEGIN SELECT RAISE(ABORT, 'operation fence protects organization identity'); END;

      CREATE TRIGGER orgs_operation_fence_block_identity_insert
      BEFORE INSERT ON orgs
      WHEN EXISTS (
        SELECT 1 FROM operation_fences f WHERE f.orgId = NEW.id
      )
      BEGIN SELECT RAISE(ABORT, 'operation fence protects organization identity'); END;
    `);

    db.pragma("user_version = 7");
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
  if (version === 2) {
    migrateToVersionThree(db);
    version = 3;
  }
  if (version === 3) {
    migrateToVersionFour(db);
    version = 4;
  }
  if (version === 4) {
    migrateToVersionFive(db);
    version = 5;
  }
  if (version === 5) {
    migrateToVersionSix(db);
    version = 6;
  }
  if (version === 6) {
    migrateToVersionSeven(db);
    version = 7;
  }
  if (version !== CURRENT_SCHEMA_VERSION) {
    throw new Error(`Database migration did not reach schema version ${CURRENT_SCHEMA_VERSION}`);
  }
}
