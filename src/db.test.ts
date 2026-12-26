import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { test } from "node:test";
import { openDb } from "./db.js";

function withTempDb(run: (file: string) => void): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "the-brain-db-test-"));
  const file = path.join(dir, "brain.sqlite");
  try {
    run(file);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function createLegacyDatabase(file: string): void {
  const db = new Database(file);
  db.pragma("foreign_keys = ON");
  db.exec(`
    CREATE TABLE orgs (id TEXT PRIMARY KEY, name TEXT NOT NULL, createdAt TEXT NOT NULL DEFAULT (datetime('now')));
    CREATE TABLE users (id TEXT PRIMARY KEY, orgId TEXT NOT NULL, email TEXT NOT NULL, role TEXT NOT NULL, createdAt TEXT NOT NULL DEFAULT (datetime('now')), FOREIGN KEY(orgId) REFERENCES orgs(id));
    CREATE TABLE projects (id TEXT PRIMARY KEY, orgId TEXT NOT NULL, name TEXT NOT NULL, description TEXT, createdAt TEXT NOT NULL DEFAULT (datetime('now')), FOREIGN KEY(orgId) REFERENCES orgs(id));
    CREATE TABLE memories (id TEXT PRIMARY KEY, orgId TEXT NOT NULL, projectId TEXT NOT NULL, userId TEXT NOT NULL, type TEXT NOT NULL, content TEXT NOT NULL, tags TEXT NOT NULL DEFAULT '[]', createdAt TEXT NOT NULL DEFAULT (datetime('now')), FOREIGN KEY(orgId) REFERENCES orgs(id), FOREIGN KEY(projectId) REFERENCES projects(id), FOREIGN KEY(userId) REFERENCES users(id));
    CREATE TABLE audit (id TEXT PRIMARY KEY, orgId TEXT NOT NULL, projectId TEXT NOT NULL, userId TEXT NOT NULL, action TEXT NOT NULL, metaJson TEXT NOT NULL DEFAULT '{}', createdAt TEXT NOT NULL DEFAULT (datetime('now')), FOREIGN KEY(orgId) REFERENCES orgs(id), FOREIGN KEY(projectId) REFERENCES projects(id), FOREIGN KEY(userId) REFERENCES users(id));
    INSERT INTO orgs(id,name) VALUES ('org-a','A');
    INSERT INTO users(id,orgId,email,role) VALUES ('user-a','org-a','a@example.invalid','service');
    INSERT INTO projects(id,orgId,name) VALUES ('project-a','org-a','A');
    INSERT INTO memories(id,orgId,projectId,userId,type,content,tags) VALUES ('memory-a','org-a','project-a','user-a','decision','legacy content','["legacy"]');
  `);
  db.close();
}

test("fresh database receives versioned additive schema without implicit tenant seeds", () => {
  withTempDb((file) => {
    const db = openDb(file);
    try {
      assert.equal(db.pragma("user_version", { simple: true }), 7);
      assert.equal(db.pragma("foreign_keys", { simple: true }), 1);
      const columns = db.prepare("PRAGMA table_info(memories)").all() as Array<{ name: string }>;
      const names = new Set(columns.map((column) => column.name));
      for (const name of ["summary", "sourceJson", "metadataJson", "deletedAt", "deletedBy"]) {
        assert.ok(names.has(name), `missing memories.${name}`);
      }
      assert.equal((db.prepare("SELECT COUNT(*) AS count FROM orgs").get() as { count: number }).count, 0);
      assert.ok(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='idempotency_records'").get());
    } finally {
      db.close();
    }
  });
});

test("unversioned legacy database upgrades without losing existing rows", () => {
  withTempDb((file) => {
    createLegacyDatabase(file);
    const db = openDb(file);
    try {
      assert.equal(db.pragma("user_version", { simple: true }), 7);
      const row = db.prepare("SELECT id, content, tags, summary, sourceJson FROM memories WHERE id='memory-a'").get() as {
        id: string; content: string; tags: string; summary: string | null; sourceJson: string | null;
      };
      assert.deepEqual(row, {
        id: "memory-a",
        content: "legacy content",
        tags: '["legacy"]',
        summary: null,
        sourceJson: null,
      });
      assert.deepEqual(db.pragma("foreign_key_check"), []);
    } finally {
      db.close();
    }
  });
});

test("migration is idempotent across repeated opens", () => {
  withTempDb((file) => {
    const first = openDb(file);
    first.close();
    const second = openDb(file);
    try {
      assert.equal(second.pragma("user_version", { simple: true }), 7);
      assert.equal((second.prepare("SELECT COUNT(*) AS count FROM idempotency_records").get() as { count: number }).count, 0);
    } finally {
      second.close();
    }
  });
});

test("unknown unversioned database shape fails closed without stamping a version", () => {
  withTempDb((file) => {
    const raw = new Database(file);
    raw.exec("CREATE TABLE memories (id TEXT PRIMARY KEY, unrelated TEXT)");
    raw.close();
    assert.throws(() => openDb(file), /legacy schema|unsupported|migration/i);
    const verify = new Database(file);
    try {
      assert.equal(verify.pragma("user_version", { simple: true }), 0);
    } finally {
      verify.close();
    }
  });
});

test("tenant-scope triggers reject cross-tenant memories, audit events and idempotency receipts", () => {
  withTempDb((file) => {
    const db = openDb(file);
    try {
      db.prepare("INSERT INTO orgs(id,name) VALUES (?,?)").run("org-a", "A");
      db.prepare("INSERT INTO orgs(id,name) VALUES (?,?)").run("org-b", "B");
      db.prepare("INSERT INTO users(id,orgId,email,role) VALUES (?,?,?,?)")
        .run("user-a", "org-a", "a@example.invalid", "service");
      db.prepare("INSERT INTO users(id,orgId,email,role) VALUES (?,?,?,?)")
        .run("user-b", "org-b", "b@example.invalid", "service");
      db.prepare("INSERT INTO projects(id,orgId,name) VALUES (?,?,?)")
        .run("project-a", "org-a", "A");
      db.prepare("INSERT INTO projects(id,orgId,name) VALUES (?,?,?)")
        .run("project-b", "org-b", "B");

      assert.throws(() => db.prepare(`
        INSERT INTO memories (id,orgId,projectId,userId,type,content,tags)
        VALUES ('bad-project','org-a','project-b','user-a','decision','x','[]')
      `).run(), /tenant scope mismatch/i);
      assert.throws(() => db.prepare(`
        INSERT INTO memories (id,orgId,projectId,userId,type,content,tags)
        VALUES ('bad-user','org-a','project-a','user-b','decision','x','[]')
      `).run(), /tenant scope mismatch/i);
      assert.throws(() => db.prepare(`
        INSERT INTO audit (id,orgId,projectId,userId,action,metaJson)
        VALUES ('bad-audit','org-a','project-b','user-a','client.reported','{}')
      `).run(), /tenant scope mismatch/i);
      assert.throws(() => db.prepare(`
        INSERT INTO idempotency_records
          (id,orgId,projectId,operation,idempotencyKey,requestHash,responseStatus,responseJson,createdAt)
        VALUES ('bad-receipt','org-a','project-b','brain.entries.create','key','hash',201,'{}',datetime('now'))
      `).run(), /tenant scope mismatch/i);
    } finally {
      db.close();
    }
  });
});

test("tenant-scope triggers prevent moving referenced users and projects across tenants", () => {
  withTempDb((file) => {
    const db = openDb(file);
    try {
      db.prepare("INSERT INTO orgs(id,name) VALUES (?,?)").run("org-a", "A");
      db.prepare("INSERT INTO orgs(id,name) VALUES (?,?)").run("org-b", "B");
      db.prepare("INSERT INTO users(id,orgId,email,role) VALUES (?,?,?,?)")
        .run("user-a", "org-a", "a@example.invalid", "service");
      db.prepare("INSERT INTO projects(id,orgId,name) VALUES (?,?,?)")
        .run("project-a", "org-a", "A");
      db.prepare(`
        INSERT INTO memories (id,orgId,projectId,userId,type,content,tags)
        VALUES ('memory-a','org-a','project-a','user-a','decision','x','[]')
      `).run();

      assert.throws(() => db.prepare("UPDATE users SET orgId='org-b' WHERE id='user-a'").run(), /tenant scope mismatch/i);
      assert.throws(() => db.prepare("UPDATE projects SET orgId='org-b' WHERE id='project-a'").run(), /tenant scope mismatch/i);
      assert.equal((db.prepare("SELECT orgId FROM users WHERE id='user-a'").get() as { orgId: string }).orgId, "org-a");
      assert.equal((db.prepare("SELECT orgId FROM projects WHERE id='project-a'").get() as { orgId: string }).orgId, "org-a");
    } finally {
      db.close();
    }
  });
});

test("version two migration fails closed on existing cross-tenant rows", () => {
  withTempDb((file) => {
    const seeded = openDb(file);
    seeded.prepare("INSERT INTO orgs(id,name) VALUES (?,?)").run("org-a", "A");
    seeded.prepare("INSERT INTO orgs(id,name) VALUES (?,?)").run("org-b", "B");
    seeded.prepare("INSERT INTO users(id,orgId,email,role) VALUES (?,?,?,?)")
      .run("user-a", "org-a", "a@example.invalid", "service");
    seeded.prepare("INSERT INTO projects(id,orgId,name) VALUES (?,?,?)")
      .run("project-b", "org-b", "B");
    seeded.exec(`
      DROP TRIGGER memories_tenant_scope_insert;
      DROP TRIGGER memories_tenant_scope_update;
      DROP TRIGGER audit_tenant_scope_insert;
      DROP TRIGGER audit_tenant_scope_update;
      DROP TRIGGER idempotency_tenant_scope_insert;
      DROP TRIGGER idempotency_tenant_scope_update;
      DROP TRIGGER users_tenant_scope_update;
      DROP TRIGGER projects_tenant_scope_update;
    `);
    seeded.prepare(`
      INSERT INTO memories (id,orgId,projectId,userId,type,content,tags)
      VALUES ('legacy-bad','org-a','project-b','user-a','decision','bad','[]')
    `).run();
    seeded.pragma("user_version = 2");
    seeded.close();

    assert.throws(() => openDb(file), /Tenant-scope integrity validation failed/i);
    const verify = new Database(file);
    try {
      assert.equal(verify.pragma("user_version", { simple: true }), 2);
      assert.ok(verify.prepare("SELECT id FROM memories WHERE id='legacy-bad'").get());
      assert.equal(verify.prepare(
        "SELECT COUNT(*) AS count FROM sqlite_master WHERE type='trigger' AND name='memories_tenant_scope_insert'",
      ).get() && (verify.prepare(
        "SELECT COUNT(*) AS count FROM sqlite_master WHERE type='trigger' AND name='memories_tenant_scope_insert'",
      ).get() as { count: number }).count, 0);
    } finally {
      verify.close();
    }
  });
});



test("audit append-only guard blocks INSERT OR REPLACE from replacing an existing event", () => {
  withTempDb((file) => {
    const db = openDb(file);
    try {
      db.prepare("INSERT INTO orgs(id,name) VALUES (?,?)").run("org-a", "A");
      db.prepare("INSERT INTO users(id,orgId,email,role) VALUES (?,?,?,?)")
        .run("user-a", "org-a", "a@example.invalid", "service");
      db.prepare("INSERT INTO projects(id,orgId,name) VALUES (?,?,?)")
        .run("project-a", "org-a", "A");
      db.prepare("INSERT INTO audit (id,orgId,projectId,userId,action,metaJson) VALUES (?,?,?,?,?,?)")
        .run("audit-a", "org-a", "project-a", "user-a", "memory.deleted", '{"memoryId":"original"}');

      assert.equal(db.pragma("recursive_triggers", { simple: true }), 1);
      assert.throws(() => db.prepare(
        "INSERT OR REPLACE INTO audit (id,orgId,projectId,userId,action,metaJson) VALUES (?,?,?,?,?,?)",
      ).run("audit-a", "org-a", "project-a", "user-a", "client.reported", '{"forged":true}'), /append-only/i);

      const row = db.prepare("SELECT action, metaJson FROM audit WHERE id = ?").get("audit-a") as {
        action: string;
        metaJson: string;
      };
      assert.equal(row.action, "memory.deleted");
      assert.equal(row.metaJson, '{"memoryId":"original"}');
    } finally {
      db.close();
    }
  });
});


test("audit schema blocks replacement from SQLite connections with default trigger settings", () => {
  withTempDb((file) => {
    const appDb = openDb(file);
    appDb.prepare("INSERT INTO orgs(id,name) VALUES (?,?)").run("org-a", "A");
    appDb.prepare("INSERT INTO users(id,orgId,email,role) VALUES (?,?,?,?)")
      .run("user-a", "org-a", "a@example.invalid", "service");
    appDb.prepare("INSERT INTO projects(id,orgId,name) VALUES (?,?,?)")
      .run("project-a", "org-a", "A");
    appDb.prepare("INSERT INTO audit (id,orgId,projectId,userId,action,metaJson) VALUES (?,?,?,?,?,?)")
      .run("audit-a", "org-a", "project-a", "user-a", "memory.deleted", '{"memoryId":"original"}');
    appDb.close();

    const externalDb = new Database(file);
    try {
      assert.equal(externalDb.pragma("user_version", { simple: true }), 7);
      assert.equal(externalDb.pragma("recursive_triggers", { simple: true }), 0);
      assert.throws(() => externalDb.prepare(
        "INSERT OR REPLACE INTO audit (id,orgId,projectId,userId,action,metaJson) VALUES (?,?,?,?,?,?)",
      ).run("audit-a", "org-a", "project-a", "user-a", "client.reported", '{"forged":true}'), /append-only/i);

      const row = externalDb.prepare("SELECT action, metaJson FROM audit WHERE id = ?").get("audit-a") as {
        action: string;
        metaJson: string;
      };
      assert.equal(row.action, "memory.deleted");
      assert.equal(row.metaJson, '{"memoryId":"original"}');
    } finally {
      externalDb.close();
    }
  });
});


test("operation fences are tenant-scoped, append-only, and block late idempotency receipts", () => {
  withTempDb((file) => {
    const db = openDb(file);
    try {
      db.prepare("INSERT INTO orgs(id,name) VALUES (?,?)").run("org-a", "A");
      db.prepare("INSERT INTO orgs(id,name) VALUES (?,?)").run("org-b", "B");
      db.prepare("INSERT INTO users(id,orgId,email,role) VALUES (?,?,?,?)")
        .run("user-a", "org-a", "a@example.invalid", "service");
      db.prepare("INSERT INTO projects(id,orgId,name) VALUES (?,?,?)")
        .run("project-a", "org-a", "A");
      db.prepare("INSERT INTO projects(id,orgId,name) VALUES (?,?,?)")
        .run("project-b", "org-b", "B");

      db.prepare(`
        INSERT INTO operation_fences (id,orgId,projectId,operation,idempotencyKey,createdAt)
        VALUES (?,?,?,?,?,?)
      `).run("fence-a", "org-a", "project-a", "brain.entries.create", "late-operation", "2026-12-23T00:00:00.000Z");

      const fenceTriggers = new Set((db.prepare(
        "SELECT name FROM sqlite_master WHERE type='trigger' AND name LIKE 'operation_fences_%'",
      ).all() as Array<{ name: string }>).map((row) => row.name));
      for (const name of [
        "operation_fences_block_existing_receipt",
        "operation_fences_append_only_insert",
        "operation_fences_append_only_update",
        "operation_fences_append_only_delete",
        "operation_fences_tenant_scope_insert",
        "operation_fences_project_scope_update",
      ]) {
        assert.ok(fenceTriggers.has(name), `missing trigger ${name}`);
      }

      assert.throws(() => db.prepare(`
        INSERT INTO idempotency_records
          (id,orgId,projectId,operation,idempotencyKey,requestHash,responseStatus,responseJson,createdAt)
        VALUES (?,?,?,?,?,?,?,?,?)
      `).run("receipt-late", "org-a", "project-a", "brain.entries.create", "late-operation", "hash", 201, "{}", "2026-12-23T00:00:01.000Z"), /operation terminalized/i, "late receipt insert must be blocked");

      db.prepare(`
        INSERT INTO idempotency_records
          (id,orgId,projectId,operation,idempotencyKey,requestHash,responseStatus,responseJson,createdAt)
        VALUES (?,?,?,?,?,?,?,?,?)
      `).run("receipt-before-fence", "org-a", "project-a", "brain.entries.create", "already-committed", "hash", 201, "{}", "2026-12-23T00:00:00.000Z");
      assert.throws(() => db.prepare(`
        INSERT INTO operation_fences (id,orgId,projectId,operation,idempotencyKey,createdAt)
        VALUES (?,?,?,?,?,?)
      `).run("fence-after-receipt", "org-a", "project-a", "brain.entries.create", "already-committed", "2026-12-23T00:00:01.000Z"),
      /operation already committed/i, "a fence must not coexist with an existing positive receipt");

      assert.throws(() => db.prepare(`
        INSERT INTO operation_fences (id,orgId,projectId,operation,idempotencyKey,createdAt)
        VALUES (?,?,?,?,?,?)
      `).run("fence-cross-tenant", "org-a", "project-b", "brain.entries.create", "cross-tenant", "2026-12-23T00:00:00.000Z"), /tenant scope mismatch/i, "cross-tenant fence insert must be blocked");

      assert.throws(() => db.prepare("UPDATE operation_fences SET createdAt=? WHERE id=?")
        .run("2026-12-24T00:00:00.000Z", "fence-a"), /append-only/i, "operation fence update must be blocked");
      assert.throws(() => db.prepare("DELETE FROM operation_fences WHERE id=?")
        .run("fence-a"), /append-only/i, "operation fence delete must be blocked");
      assert.throws(() => db.prepare("UPDATE projects SET orgId='org-b' WHERE id='project-a'").run(), /tenant scope mismatch/i, "project scope change must be blocked after fencing");

      assert.equal((db.prepare("SELECT COUNT(*) AS count FROM operation_fences").get() as { count: number }).count, 1);
      assert.equal((db.prepare("SELECT COUNT(*) AS count FROM idempotency_records").get() as { count: number }).count, 1);
    } finally {
      db.close();
    }

    // A terminalization fence is a durable anti-late-write invariant, not
    // process-local state. Reopening the database must preserve both the
    // fence and the database trigger that blocks a delayed positive receipt.
    const restarted = openDb(file);
    try {
      const persistedFence = restarted.prepare(
        "SELECT id, orgId, projectId, operation, idempotencyKey FROM operation_fences WHERE id = ?",
      ).get("fence-a") as {
        id: string;
        orgId: string;
        projectId: string;
        operation: string;
        idempotencyKey: string;
      } | undefined;
      assert.deepEqual(persistedFence, {
        id: "fence-a",
        orgId: "org-a",
        projectId: "project-a",
        operation: "brain.entries.create",
        idempotencyKey: "late-operation",
      });
      assert.throws(() => restarted.prepare(`
        INSERT INTO idempotency_records
          (id,orgId,projectId,operation,idempotencyKey,requestHash,responseStatus,responseJson,createdAt)
        VALUES (?,?,?,?,?,?,?,?,?)
      `).run("receipt-after-restart", "org-a", "project-a", "brain.entries.create", "late-operation", "hash", 201, "{}", "2026-12-24T00:00:00.000Z"),
      /operation terminalized/i, "restart must not weaken the permanent terminalization fence");
    } finally {
      restarted.close();
    }
  });
});


test("version-six migration fails closed when a legacy database already has both a receipt and fence", () => {
  withTempDb((file) => {
    const db = openDb(file);
    try {
      db.prepare("INSERT INTO orgs(id,name) VALUES (?,?)").run("org-a", "A");
      db.prepare("INSERT INTO users(id,orgId,email,role) VALUES (?,?,?,?)")
        .run("user-a", "org-a", "a@example.invalid", "service");
      db.prepare("INSERT INTO projects(id,orgId,name) VALUES (?,?,?)")
        .run("project-a", "org-a", "A");
      db.exec("DROP TRIGGER operation_fences_block_existing_receipt");
      db.prepare(`
        INSERT INTO idempotency_records
          (id,orgId,projectId,operation,idempotencyKey,requestHash,responseStatus,responseJson,createdAt)
        VALUES (?,?,?,?,?,?,?,?,?)
      `).run("legacy-receipt", "org-a", "project-a", "brain.entries.create", "conflicted-operation", "hash", 201, "{}", "2026-12-23T00:00:00.000Z");
      db.prepare(`
        INSERT INTO operation_fences (id,orgId,projectId,operation,idempotencyKey,createdAt)
        VALUES (?,?,?,?,?,?)
      `).run("legacy-fence", "org-a", "project-a", "brain.entries.create", "conflicted-operation", "2026-12-23T00:00:01.000Z");
      db.pragma("user_version = 5");
    } finally {
      db.close();
    }

    assert.throws(() => openDb(file), /operation terminalization integrity validation failed/i);
    const verify = new Database(file);
    try {
      assert.equal(verify.pragma("user_version", { simple: true }), 5);
      assert.equal((verify.prepare("SELECT COUNT(*) AS count FROM idempotency_records WHERE id='legacy-receipt'").get() as { count: number }).count, 1);
      assert.equal((verify.prepare("SELECT COUNT(*) AS count FROM operation_fences WHERE id='legacy-fence'").get() as { count: number }).count, 1);
    } finally {
      verify.close();
    }
  });
});


test("schema v7 protects fenced project and organization identities from FK-off and REPLACE mutations", () => {
  withTempDb((file) => {
    const app = openDb(file);
    app.prepare("INSERT INTO orgs(id,name) VALUES (?,?)").run("org-a", "A");
    app.prepare("INSERT INTO orgs(id,name) VALUES (?,?)").run("org-b", "B");
    app.prepare("INSERT INTO users(id,orgId,email,role) VALUES (?,?,?,?)")
      .run("user-a", "org-a", "a@example.invalid", "service");
    app.prepare("INSERT INTO projects(id,orgId,name) VALUES (?,?,?)")
      .run("project-a", "org-a", "A");
    app.prepare("INSERT INTO projects(id,orgId,name) VALUES (?,?,?)")
      .run("project-free", "org-a", "Free");
    app.prepare("INSERT INTO operation_fences (id,orgId,projectId,operation,idempotencyKey,createdAt) VALUES (?,?,?,?,?,?)")
      .run("fence-a", "org-a", "project-a", "brain.entries.create", "operation-a", "2026-12-24T00:00:00.000Z");
    app.close();

    const external = new Database(file);
    try {
      external.pragma("foreign_keys = OFF");
      external.pragma("recursive_triggers = OFF");
      assert.equal(external.pragma("foreign_keys", { simple: true }), 0);
      assert.equal(external.pragma("recursive_triggers", { simple: true }), 0);

      assert.throws(() => external.prepare("DELETE FROM projects WHERE id='project-a'").run(), /operation fence protects project identity/i);
      assert.throws(() => external.prepare("UPDATE projects SET id='project-renamed' WHERE id='project-a'").run(), /operation fence protects project identity/i);
      assert.throws(() => external.prepare("UPDATE projects SET id=NULL WHERE id='project-a'").run(), /operation fence protects project identity/i,
        "a fenced project identity must not be nulled when foreign keys are disabled");
      assert.throws(() => external.prepare("DELETE FROM orgs WHERE id='org-a'").run(), /operation fence protects organization identity/i);
      assert.throws(() => external.prepare("UPDATE orgs SET id='org-renamed' WHERE id='org-a'").run(), /operation fence protects organization identity/i);
      assert.throws(() => external.prepare("UPDATE orgs SET id=NULL WHERE id='org-a'").run(), /operation fence protects organization identity/i,
        "a fenced organization identity must not be nulled when foreign keys are disabled");

      assert.throws(() => external.prepare(
        "INSERT OR REPLACE INTO projects(id,orgId,name) VALUES ('project-a','org-a','replacement')",
      ).run(), /operation fence protects project identity/i);
      assert.throws(() => external.prepare(
        "INSERT OR REPLACE INTO orgs(id,name) VALUES ('org-a','replacement')",
      ).run(), /operation fence protects organization identity/i);

      assert.throws(() => external.prepare(
        "UPDATE OR REPLACE projects SET id='project-a' WHERE id='project-free'",
      ).run(), /operation fence protects project identity/i);
      external.prepare("INSERT INTO orgs(id,name) VALUES ('org-free','Free')").run();
      assert.throws(() => external.prepare(
        "UPDATE OR REPLACE orgs SET id='org-a' WHERE id='org-free'",
      ).run(), /operation fence protects organization identity/i);

      assert.deepEqual(
        external.prepare("SELECT id,orgId FROM projects ORDER BY id").all(),
        [{ id: "project-a", orgId: "org-a" }, { id: "project-free", orgId: "org-a" }],
      );
      assert.ok(external.prepare("SELECT id FROM orgs WHERE id='org-a'").get());
      assert.ok(external.prepare("SELECT id FROM operation_fences WHERE id='fence-a'").get());
    } finally {
      external.close();
    }
  });
});

test("schema v7 migration fails closed with all fence identity preflight counts", () => {
  withTempDb((file) => {
    const seeded = openDb(file);
    seeded.close();

    const raw = new Database(file);
    try {
      raw.pragma("foreign_keys = OFF");
      raw.pragma("recursive_triggers = OFF");
      raw.exec(`
        DROP TRIGGER IF EXISTS projects_operation_fence_block_delete;
        DROP TRIGGER IF EXISTS projects_operation_fence_block_identity_update;
        DROP TRIGGER IF EXISTS projects_operation_fence_block_identity_insert;
        DROP TRIGGER IF EXISTS orgs_operation_fence_block_delete;
        DROP TRIGGER IF EXISTS orgs_operation_fence_block_identity_update;
        DROP TRIGGER IF EXISTS orgs_operation_fence_block_identity_insert;
        DROP TRIGGER IF EXISTS operation_fences_tenant_scope_insert;
      `);
      raw.prepare("INSERT INTO orgs(id,name) VALUES (?,?)").run("org-a", "A");
      raw.prepare("INSERT INTO orgs(id,name) VALUES (?,?)").run("org-b", "B");
      raw.prepare("INSERT INTO orgs(id,name) VALUES (?,?)").run("org-orphan", "Orphan");
      raw.prepare("INSERT INTO projects(id,orgId,name) VALUES (?,?,?)").run("project-orphan", "org-a", "Orphan project");
      raw.prepare("INSERT INTO projects(id,orgId,name) VALUES (?,?,?)").run("project-org-orphan", "org-orphan", "Orphan org project");
      raw.prepare("INSERT INTO projects(id,orgId,name) VALUES (?,?,?)").run("project-mismatch", "org-b", "Mismatch");
      const insertFence = raw.prepare(
        "INSERT INTO operation_fences (id,orgId,projectId,operation,idempotencyKey,createdAt) VALUES (?,?,?,?,?,?)",
      );
      insertFence.run("fence-orphan-project", "org-a", "project-orphan", "brain.entries.create", "orphan-project", "2026-12-24T00:00:00.000Z");
      insertFence.run("fence-orphan-org", "org-orphan", "project-org-orphan", "brain.entries.create", "orphan-org", "2026-12-24T00:00:01.000Z");
      insertFence.run("fence-mismatch", "org-a", "project-mismatch", "brain.entries.create", "mismatch", "2026-12-24T00:00:02.000Z");
      raw.prepare("DELETE FROM projects WHERE id='project-orphan'").run();
      raw.prepare("DELETE FROM orgs WHERE id='org-orphan'").run();
      raw.pragma("user_version = 6");
    } finally {
      raw.close();
    }

    assert.throws(
      () => openDb(file),
      /orphan_projects=1.*orphan_organizations=1.*tenant_scope_mismatches=1/i,
    );

    const verify = new Database(file);
    try {
      assert.equal(verify.pragma("user_version", { simple: true }), 6);
      assert.equal((verify.prepare("SELECT COUNT(*) AS count FROM operation_fences").get() as { count: number }).count, 3);
      assert.equal((verify.prepare(
        "SELECT COUNT(*) AS count FROM sqlite_master WHERE type='trigger' AND name LIKE '%operation_fence_block_%'",
      ).get() as { count: number }).count, 0);
      assert.ok(verify.prepare("SELECT id FROM operation_fences WHERE id='fence-orphan-project'").get());
      assert.ok(verify.prepare("SELECT id FROM operation_fences WHERE id='fence-orphan-org'").get());
      assert.ok(verify.prepare("SELECT id FROM operation_fences WHERE id='fence-mismatch'").get());
    } finally {
      verify.close();
    }
  });
});

test("schema v7 migrates a clean v6 database atomically and is idempotent", () => {
  withTempDb((file) => {
    const seeded = openDb(file);
    seeded.prepare("INSERT INTO orgs(id,name) VALUES (?,?)").run("org-a", "A");
    seeded.prepare("INSERT INTO projects(id,orgId,name) VALUES (?,?,?)").run("project-a", "org-a", "A");
    seeded.prepare("INSERT INTO operation_fences (id,orgId,projectId,operation,idempotencyKey,createdAt) VALUES (?,?,?,?,?,?)")
      .run("fence-a", "org-a", "project-a", "brain.entries.create", "operation-a", "2026-12-24T00:00:00.000Z");
    seeded.exec(`
      DROP TRIGGER IF EXISTS projects_operation_fence_block_delete;
      DROP TRIGGER IF EXISTS projects_operation_fence_block_identity_update;
      DROP TRIGGER IF EXISTS projects_operation_fence_block_identity_insert;
      DROP TRIGGER IF EXISTS orgs_operation_fence_block_delete;
      DROP TRIGGER IF EXISTS orgs_operation_fence_block_identity_update;
      DROP TRIGGER IF EXISTS orgs_operation_fence_block_identity_insert;
    `);
    seeded.pragma("user_version = 6");
    seeded.close();

    const migrated = openDb(file);
    try {
      assert.equal(migrated.pragma("user_version", { simple: true }), 7);
      const names = new Set((migrated.prepare(
        "SELECT name FROM sqlite_master WHERE type='trigger'",
      ).all() as Array<{ name: string }>).map((row) => row.name));
      for (const name of [
        "projects_operation_fence_block_delete",
        "projects_operation_fence_block_identity_update",
        "projects_operation_fence_block_identity_insert",
        "orgs_operation_fence_block_delete",
        "orgs_operation_fence_block_identity_update",
        "orgs_operation_fence_block_identity_insert",
      ]) {
        assert.ok(names.has(name), `missing trigger ${name}`);
      }
      assert.equal((migrated.prepare("SELECT COUNT(*) AS count FROM operation_fences").get() as { count: number }).count, 1);
    } finally {
      migrated.close();
    }

    const reopened = openDb(file);
    try {
      assert.equal(reopened.pragma("user_version", { simple: true }), 7);
      assert.equal((reopened.prepare("SELECT COUNT(*) AS count FROM operation_fences").get() as { count: number }).count, 1);
    } finally {
      reopened.close();
    }
  });
});

test("schema v7 does not make project or organization identities immutable without fences", () => {
  withTempDb((file) => {
    const db = openDb(file);
    try {
      db.prepare("INSERT INTO orgs(id,name) VALUES (?,?)").run("org-a", "A");
      db.prepare("INSERT INTO projects(id,orgId,name) VALUES (?,?,?)").run("project-a", "org-a", "A");

      db.prepare("UPDATE projects SET id='project-renamed' WHERE id='project-a'").run();
      db.prepare("DELETE FROM projects WHERE id='project-renamed'").run();
      db.prepare("UPDATE orgs SET id='org-renamed' WHERE id='org-a'").run();
      db.prepare("DELETE FROM orgs WHERE id='org-renamed'").run();

      assert.equal((db.prepare("SELECT COUNT(*) AS count FROM projects").get() as { count: number }).count, 0);
      assert.equal((db.prepare("SELECT COUNT(*) AS count FROM orgs").get() as { count: number }).count, 0);
    } finally {
      db.close();
    }
  });
});


test("schema v7 migration fails closed on a pre-existing reserved trigger name", () => {
  withTempDb((file) => {
    const seeded = openDb(file);
    seeded.close();

    const raw = new Database(file);
    try {
      raw.exec(`
        DROP TRIGGER IF EXISTS projects_operation_fence_block_delete;
        DROP TRIGGER IF EXISTS projects_operation_fence_block_identity_update;
        DROP TRIGGER IF EXISTS projects_operation_fence_block_identity_insert;
        DROP TRIGGER IF EXISTS orgs_operation_fence_block_delete;
        DROP TRIGGER IF EXISTS orgs_operation_fence_block_identity_update;
        DROP TRIGGER IF EXISTS orgs_operation_fence_block_identity_insert;
        CREATE TRIGGER orgs_operation_fence_block_identity_insert
        BEFORE INSERT ON orgs
        BEGIN SELECT RAISE(ABORT, 'untrusted pre-existing trigger'); END;
      `);
      raw.pragma("user_version = 6");
    } finally {
      raw.close();
    }

    assert.throws(() => openDb(file), /trigger orgs_operation_fence_block_identity_insert already exists/i);

    const verify = new Database(file);
    try {
      assert.equal(verify.pragma("user_version", { simple: true }), 6);
      const trigger = verify.prepare(
        "SELECT sql FROM sqlite_master WHERE type='trigger' AND name='orgs_operation_fence_block_identity_insert'",
      ).get() as { sql: string } | undefined;
      assert.ok(trigger);
      assert.match(trigger.sql, /untrusted pre-existing trigger/i);
      assert.equal((verify.prepare(
        "SELECT COUNT(*) AS count FROM sqlite_master WHERE type='trigger' AND name LIKE '%operation_fence_block_%'",
      ).get() as { count: number }).count, 1);
    } finally {
      verify.close();
    }
  });
});


test("SQLite online backup preserves terminal fences, audit provenance, and anti-late-write triggers after restore", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "the-brain-db-backup-test-"));
  const sourceFile = path.join(dir, "source.sqlite");
  const backupFile = path.join(dir, "backup.sqlite");
  try {
    const source = openDb(sourceFile);
    try {
      source.prepare("INSERT INTO orgs(id,name) VALUES (?,?)").run("org-backup", "Backup");
      source.prepare("INSERT INTO users(id,orgId,email,role) VALUES (?,?,?,?)")
        .run("user-backup", "org-backup", "backup@example.invalid", "service");
      source.prepare("INSERT INTO projects(id,orgId,name) VALUES (?,?,?)")
        .run("project-backup", "org-backup", "Backup");

      const commitFenceAndAudit = source.transaction(() => {
        source.prepare(`
          INSERT INTO operation_fences (id,orgId,projectId,operation,idempotencyKey,createdAt)
          VALUES (?,?,?,?,?,?)
        `).run(
          "fence-backup",
          "org-backup",
          "project-backup",
          "brain.entries.create",
          "operation-backup",
          "2026-12-24T00:00:00.000Z",
        );
        source.prepare(`
          INSERT INTO audit (id,orgId,projectId,userId,action,metaJson,createdAt)
          VALUES (?,?,?,?,?,?,?)
        `).run(
          "audit-backup",
          "org-backup",
          "project-backup",
          "user-backup",
          "idempotency.operation_terminalized",
          JSON.stringify({ operation: "brain.entries.create", fenceId: "fence-backup" }),
          "2026-12-24T00:00:00.000Z",
        );
      });
      commitFenceAndAudit.immediate();

      assert.equal(source.pragma("journal_mode", { simple: true }), "wal");
      await source.backup(backupFile);
    } finally {
      source.close();
    }

    const restored = openDb(backupFile);
    try {
      assert.equal(restored.pragma("user_version", { simple: true }), 7);
      assert.equal(restored.pragma("integrity_check", { simple: true }), "ok");
      assert.deepEqual(restored.prepare(
        "SELECT id, orgId, projectId, operation, idempotencyKey FROM operation_fences WHERE id = ?",
      ).get("fence-backup"), {
        id: "fence-backup",
        orgId: "org-backup",
        projectId: "project-backup",
        operation: "brain.entries.create",
        idempotencyKey: "operation-backup",
      });
      const audit = restored.prepare(
        "SELECT action, metaJson FROM audit WHERE id = ?",
      ).get("audit-backup") as { action: string; metaJson: string };
      assert.equal(audit.action, "idempotency.operation_terminalized");
      assert.deepEqual(JSON.parse(audit.metaJson), {
        operation: "brain.entries.create",
        fenceId: "fence-backup",
      });
      assert.ok(restored.prepare(
        "SELECT 1 FROM sqlite_master WHERE type='trigger' AND name='idempotency_fence_blocks_receipt_insert'",
      ).get());

      for (const triggerName of [
        "projects_operation_fence_block_delete",
        "projects_operation_fence_block_identity_update",
        "projects_operation_fence_block_identity_insert",
        "orgs_operation_fence_block_delete",
        "orgs_operation_fence_block_identity_update",
        "orgs_operation_fence_block_identity_insert",
      ]) {
        assert.ok(
          restored.prepare("SELECT 1 FROM sqlite_master WHERE type='trigger' AND name=?").get(triggerName),
          `restored backup must retain ${triggerName}`,
        );
      }
      assert.throws(() => restored.prepare("DELETE FROM projects WHERE id = ?").run("project-backup"),
        /operation fence protects project identity/i);
      assert.throws(() => restored.prepare("UPDATE projects SET id = NULL WHERE id = ?").run("project-backup"),
        /operation fence protects project identity/i);
      assert.throws(() => restored.prepare("DELETE FROM orgs WHERE id = ?").run("org-backup"),
        /operation fence protects organization identity/i);
      assert.throws(() => restored.prepare("UPDATE orgs SET id = NULL WHERE id = ?").run("org-backup"),
        /operation fence protects organization identity/i);

      assert.throws(() => restored.prepare(`
        INSERT INTO idempotency_records
          (id,orgId,projectId,operation,idempotencyKey,requestHash,responseStatus,responseJson,createdAt)
        VALUES (?,?,?,?,?,?,?,?,?)
      `).run(
        "receipt-after-restore",
        "org-backup",
        "project-backup",
        "brain.entries.create",
        "operation-backup",
        "hash",
        201,
        "{}",
        "2026-12-24T00:00:01.000Z",
      ), /operation terminalized/i, "restored backup must still reject a late receipt");
      assert.throws(() => restored.prepare("DELETE FROM operation_fences WHERE id = ?")
        .run("fence-backup"), /append-only/i, "restored backup must retain immutable fences");
    } finally {
      restored.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


test("schema v5 migration fails closed on a pre-existing terminalization trigger name", () => {
  withTempDb((file) => {
    const seeded = openDb(file);
    seeded.exec(`
      DROP TRIGGER IF EXISTS operation_fences_tenant_scope_insert;
      DROP TRIGGER IF EXISTS operation_fences_append_only_insert;
      DROP TRIGGER IF EXISTS operation_fences_append_only_update;
      DROP TRIGGER IF EXISTS operation_fences_append_only_delete;
      DROP TRIGGER IF EXISTS idempotency_fence_blocks_receipt_insert;
      DROP TRIGGER IF EXISTS idempotency_fence_blocks_receipt_update;
      DROP TRIGGER IF EXISTS operation_fences_project_scope_update;
      DROP TRIGGER IF EXISTS operation_fences_block_existing_receipt;
      DROP TRIGGER IF EXISTS projects_operation_fence_block_delete;
      DROP TRIGGER IF EXISTS projects_operation_fence_block_identity_update;
      DROP TRIGGER IF EXISTS projects_operation_fence_block_identity_insert;
      DROP TRIGGER IF EXISTS orgs_operation_fence_block_delete;
      DROP TRIGGER IF EXISTS orgs_operation_fence_block_identity_update;
      DROP TRIGGER IF EXISTS orgs_operation_fence_block_identity_insert;
      DROP TABLE operation_fences;
    `);
    seeded.pragma("user_version = 4");
    seeded.close();

    const raw = new Database(file);
    raw.exec(`
      CREATE TRIGGER operation_fences_append_only_delete
      BEFORE DELETE ON audit
      BEGIN SELECT RAISE(ABORT, 'untrusted pre-existing trigger'); END;
    `);
    raw.close();

    assert.throws(() => openDb(file), /schema v5 migration.*operation_fences_append_only_delete/i);
    const verify = new Database(file);
    try {
      assert.equal(verify.pragma("user_version", { simple: true }), 4);
      assert.equal(verify.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='operation_fences'").get(), undefined);
      const trigger = verify.prepare(
        "SELECT sql FROM sqlite_master WHERE type='trigger' AND name='operation_fences_append_only_delete'",
      ).get() as { sql: string } | undefined;
      assert.ok(trigger);
      assert.match(trigger.sql, /untrusted pre-existing trigger/i);
    } finally {
      verify.close();
    }
  });
});

test("schema v6 migration fails closed on a pre-existing receipt-fence guard name", () => {
  withTempDb((file) => {
    const seeded = openDb(file);
    seeded.exec("DROP TRIGGER IF EXISTS operation_fences_block_existing_receipt");
    seeded.pragma("user_version = 5");
    seeded.close();

    const raw = new Database(file);
    raw.exec(`
      CREATE TRIGGER operation_fences_block_existing_receipt
      BEFORE INSERT ON audit
      BEGIN SELECT RAISE(ABORT, 'untrusted pre-existing trigger'); END;
    `);
    raw.close();

    assert.throws(() => openDb(file), /schema v6 migration.*operation_fences_block_existing_receipt/i);
    const verify = new Database(file);
    try {
      assert.equal(verify.pragma("user_version", { simple: true }), 5);
      const trigger = verify.prepare(
        "SELECT sql FROM sqlite_master WHERE type='trigger' AND name='operation_fences_block_existing_receipt'",
      ).get() as { sql: string } | undefined;
      assert.ok(trigger);
      assert.match(trigger.sql, /untrusted pre-existing trigger/i);
    } finally {
      verify.close();
    }
  });
});


test("schema v2 migration fails closed on a pre-existing audit guard trigger name", () => {
  withTempDb((file) => {
    const seeded = openDb(file);
    const triggers = seeded.prepare("SELECT name FROM sqlite_master WHERE type='trigger'").all() as Array<{ name: string }>;
    for (const { name } of triggers) seeded.exec(`DROP TRIGGER "${name}"`);
    seeded.exec("DROP TABLE operation_fences; DROP TABLE idempotency_records;");
    seeded.pragma("user_version = 1");
    seeded.close();

    const raw = new Database(file);
    raw.exec(`
      CREATE TRIGGER audit_append_only_update
      BEFORE UPDATE ON audit
      BEGIN SELECT RAISE(ABORT, 'untrusted pre-existing trigger'); END;
    `);
    raw.close();

    assert.throws(() => openDb(file), /schema v2 migration.*audit_append_only_update/i);
    const verify = new Database(file);
    try {
      assert.equal(verify.pragma("user_version", { simple: true }), 1);
      assert.equal(verify.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='idempotency_records'").get(), undefined);
      const trigger = verify.prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND name='audit_append_only_update'").get() as { sql: string } | undefined;
      assert.ok(trigger);
      assert.match(trigger.sql, /untrusted pre-existing trigger/i);
    } finally {
      verify.close();
    }
  });
});

test("schema v3 migration fails closed on a pre-existing tenant guard trigger name", () => {
  withTempDb((file) => {
    const seeded = openDb(file);
    const triggers = seeded.prepare("SELECT name FROM sqlite_master WHERE type='trigger'").all() as Array<{ name: string }>;
    for (const { name } of triggers) seeded.exec(`DROP TRIGGER "${name}"`);
    seeded.pragma("user_version = 2");
    seeded.close();

    const raw = new Database(file);
    raw.exec(`
      CREATE TRIGGER memories_tenant_scope_insert
      BEFORE INSERT ON memories
      BEGIN SELECT RAISE(ABORT, 'untrusted pre-existing trigger'); END;
    `);
    raw.close();

    assert.throws(() => openDb(file), /schema v3 migration.*memories_tenant_scope_insert/i);
    const verify = new Database(file);
    try {
      assert.equal(verify.pragma("user_version", { simple: true }), 2);
      assert.equal((verify.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type='trigger' AND name LIKE '%tenant_scope%'").get() as { count: number }).count, 1);
      const trigger = verify.prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND name='memories_tenant_scope_insert'").get() as { sql: string } | undefined;
      assert.ok(trigger);
      assert.match(trigger.sql, /untrusted pre-existing trigger/i);
    } finally {
      verify.close();
    }
  });
});

test("schema v4 migration fails closed on a pre-existing audit insert guard trigger name", () => {
  withTempDb((file) => {
    const seeded = openDb(file);
    const triggers = seeded.prepare("SELECT name FROM sqlite_master WHERE type='trigger'").all() as Array<{ name: string }>;
    for (const { name } of triggers) seeded.exec(`DROP TRIGGER "${name}"`);
    seeded.pragma("user_version = 3");
    seeded.close();

    const raw = new Database(file);
    raw.exec(`
      CREATE TRIGGER audit_append_only_insert
      BEFORE INSERT ON audit
      BEGIN SELECT RAISE(ABORT, 'untrusted pre-existing trigger'); END;
    `);
    raw.close();

    assert.throws(() => openDb(file), /schema v4 migration.*audit_append_only_insert/i);
    const verify = new Database(file);
    try {
      assert.equal(verify.pragma("user_version", { simple: true }), 3);
      const trigger = verify.prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND name='audit_append_only_insert'").get() as { sql: string } | undefined;
      assert.ok(trigger);
      assert.match(trigger.sql, /untrusted pre-existing trigger/i);
    } finally {
      verify.close();
    }
  });
});


test("schema v2 migration fails closed on a pre-existing idempotency table name", () => {
  withTempDb((file) => {
    const seeded = openDb(file);
    seeded.exec(`
      DROP TRIGGER audit_append_only_update;
      DROP TRIGGER audit_append_only_delete;
      DROP TRIGGER audit_append_only_insert;
      DROP TRIGGER memories_tenant_scope_insert;
      DROP TRIGGER memories_tenant_scope_update;
      DROP TRIGGER audit_tenant_scope_insert;
      DROP TRIGGER audit_tenant_scope_update;
      DROP TRIGGER idempotency_tenant_scope_insert;
      DROP TRIGGER idempotency_tenant_scope_update;
      DROP TRIGGER users_tenant_scope_update;
      DROP TRIGGER projects_tenant_scope_update;
      DROP TRIGGER operation_fences_tenant_scope_insert;
      DROP TRIGGER operation_fences_append_only_insert;
      DROP TRIGGER operation_fences_append_only_update;
      DROP TRIGGER operation_fences_append_only_delete;
      DROP TRIGGER idempotency_fence_blocks_receipt_insert;
      DROP TRIGGER idempotency_fence_blocks_receipt_update;
      DROP TRIGGER operation_fences_project_scope_update;
      DROP TRIGGER operation_fences_block_existing_receipt;
      DROP TRIGGER projects_operation_fence_block_delete;
      DROP TRIGGER projects_operation_fence_block_identity_update;
      DROP TRIGGER projects_operation_fence_block_identity_insert;
      DROP TRIGGER orgs_operation_fence_block_delete;
      DROP TRIGGER orgs_operation_fence_block_identity_update;
      DROP TRIGGER orgs_operation_fence_block_identity_insert;
      DROP TABLE operation_fences;
    `);
    seeded.pragma("user_version = 1");
    seeded.close();

    assert.throws(() => openDb(file), /schema v2 migration.*idempotency_records/i);
    const verify = new Database(file);
    try {
      assert.equal(verify.pragma("user_version", { simple: true }), 1);
      assert.ok(verify.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='idempotency_records'").get());
    } finally {
      verify.close();
    }
  });
});

test("schema v2 migration fails closed on a pre-existing reserved index name", () => {
  withTempDb((file) => {
    const seeded = openDb(file);
    seeded.exec(`
      DROP TRIGGER audit_append_only_update;
      DROP TRIGGER audit_append_only_delete;
      DROP TRIGGER audit_append_only_insert;
      DROP TRIGGER memories_tenant_scope_insert;
      DROP TRIGGER memories_tenant_scope_update;
      DROP TRIGGER audit_tenant_scope_insert;
      DROP TRIGGER audit_tenant_scope_update;
      DROP TRIGGER idempotency_tenant_scope_insert;
      DROP TRIGGER idempotency_tenant_scope_update;
      DROP TRIGGER users_tenant_scope_update;
      DROP TRIGGER projects_tenant_scope_update;
      DROP TRIGGER operation_fences_tenant_scope_insert;
      DROP TRIGGER operation_fences_append_only_insert;
      DROP TRIGGER operation_fences_append_only_update;
      DROP TRIGGER operation_fences_append_only_delete;
      DROP TRIGGER idempotency_fence_blocks_receipt_insert;
      DROP TRIGGER idempotency_fence_blocks_receipt_update;
      DROP TRIGGER operation_fences_project_scope_update;
      DROP TRIGGER operation_fences_block_existing_receipt;
      DROP TRIGGER projects_operation_fence_block_delete;
      DROP TRIGGER projects_operation_fence_block_identity_update;
      DROP TRIGGER projects_operation_fence_block_identity_insert;
      DROP TRIGGER orgs_operation_fence_block_delete;
      DROP TRIGGER orgs_operation_fence_block_identity_update;
      DROP TRIGGER orgs_operation_fence_block_identity_insert;
      DROP TABLE operation_fences;
      DROP TABLE idempotency_records;
      DROP INDEX idx_memories_active_org_project_created;
    `);
    seeded.exec("CREATE INDEX idx_memories_active_org_project_created ON memories(content)");
    seeded.pragma("user_version = 1");
    seeded.close();

    assert.throws(() => openDb(file), /schema v2 migration.*idx_memories_active_org_project_created/i);
    const verify = new Database(file);
    try {
      assert.equal(verify.pragma("user_version", { simple: true }), 1);
      const index = verify.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND name='idx_memories_active_org_project_created'").get() as { sql: string } | undefined;
      assert.ok(index);
      assert.match(index.sql, /ON memories\(content\)/i);
    } finally {
      verify.close();
    }
  });
});

test("schema v5 migration fails closed on a pre-existing operation fence table name", () => {
  withTempDb((file) => {
    const seeded = openDb(file);
    seeded.exec(`
      DROP TRIGGER operation_fences_tenant_scope_insert;
      DROP TRIGGER operation_fences_append_only_insert;
      DROP TRIGGER operation_fences_append_only_update;
      DROP TRIGGER operation_fences_append_only_delete;
      DROP TRIGGER idempotency_fence_blocks_receipt_insert;
      DROP TRIGGER idempotency_fence_blocks_receipt_update;
      DROP TRIGGER operation_fences_project_scope_update;
      DROP TRIGGER operation_fences_block_existing_receipt;
      DROP TRIGGER projects_operation_fence_block_delete;
      DROP TRIGGER projects_operation_fence_block_identity_update;
      DROP TRIGGER projects_operation_fence_block_identity_insert;
      DROP TRIGGER orgs_operation_fence_block_delete;
      DROP TRIGGER orgs_operation_fence_block_identity_update;
      DROP TRIGGER orgs_operation_fence_block_identity_insert;
    `);
    seeded.pragma("user_version = 4");
    seeded.close();

    assert.throws(() => openDb(file), /schema v5 migration.*operation_fences/i);
    const verify = new Database(file);
    try {
      assert.equal(verify.pragma("user_version", { simple: true }), 4);
      assert.ok(verify.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='operation_fences'").get());
    } finally {
      verify.close();
    }
  });
});

test("schema v5 migration fails closed on a pre-existing reserved index name", () => {
  withTempDb((file) => {
    const seeded = openDb(file);
    seeded.exec(`
      DROP TRIGGER operation_fences_tenant_scope_insert;
      DROP TRIGGER operation_fences_append_only_insert;
      DROP TRIGGER operation_fences_append_only_update;
      DROP TRIGGER operation_fences_append_only_delete;
      DROP TRIGGER idempotency_fence_blocks_receipt_insert;
      DROP TRIGGER idempotency_fence_blocks_receipt_update;
      DROP TRIGGER operation_fences_project_scope_update;
      DROP TRIGGER operation_fences_block_existing_receipt;
      DROP TRIGGER projects_operation_fence_block_delete;
      DROP TRIGGER projects_operation_fence_block_identity_update;
      DROP TRIGGER projects_operation_fence_block_identity_insert;
      DROP TRIGGER orgs_operation_fence_block_delete;
      DROP TRIGGER orgs_operation_fence_block_identity_update;
      DROP TRIGGER orgs_operation_fence_block_identity_insert;
      DROP TABLE operation_fences;
    `);
    seeded.exec("CREATE INDEX idx_operation_fences_created ON audit(action)");
    seeded.pragma("user_version = 4");
    seeded.close();

    assert.throws(() => openDb(file), /schema v5 migration.*idx_operation_fences_created/i);
    const verify = new Database(file);
    try {
      assert.equal(verify.pragma("user_version", { simple: true }), 4);
      const index = verify.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND name='idx_operation_fences_created'").get() as { sql: string } | undefined;
      assert.ok(index);
      assert.match(index.sql, /ON audit\(action\)/i);
    } finally {
      verify.close();
    }
  });
});


test("schema v2 migration fails closed on a pre-existing reserved idempotency view name", () => {
  withTempDb((file) => {
    const seeded = openDb(file);
    seeded.exec(`
      DROP TRIGGER audit_append_only_update;
      DROP TRIGGER audit_append_only_delete;
      DROP TRIGGER audit_append_only_insert;
      DROP TRIGGER memories_tenant_scope_insert;
      DROP TRIGGER memories_tenant_scope_update;
      DROP TRIGGER audit_tenant_scope_insert;
      DROP TRIGGER audit_tenant_scope_update;
      DROP TRIGGER idempotency_tenant_scope_insert;
      DROP TRIGGER idempotency_tenant_scope_update;
      DROP TRIGGER users_tenant_scope_update;
      DROP TRIGGER projects_tenant_scope_update;
      DROP TRIGGER operation_fences_tenant_scope_insert;
      DROP TRIGGER operation_fences_append_only_insert;
      DROP TRIGGER operation_fences_append_only_update;
      DROP TRIGGER operation_fences_append_only_delete;
      DROP TRIGGER idempotency_fence_blocks_receipt_insert;
      DROP TRIGGER idempotency_fence_blocks_receipt_update;
      DROP TRIGGER operation_fences_project_scope_update;
      DROP TRIGGER operation_fences_block_existing_receipt;
      DROP TRIGGER projects_operation_fence_block_delete;
      DROP TRIGGER projects_operation_fence_block_identity_update;
      DROP TRIGGER projects_operation_fence_block_identity_insert;
      DROP TRIGGER orgs_operation_fence_block_delete;
      DROP TRIGGER orgs_operation_fence_block_identity_update;
      DROP TRIGGER orgs_operation_fence_block_identity_insert;
      DROP TABLE operation_fences;
      DROP TABLE idempotency_records;
      DROP INDEX idx_memories_active_org_project_created;
      DROP INDEX IF EXISTS idx_idempotency_created;
      CREATE VIEW idempotency_records AS SELECT id FROM memories;
    `);
    const original = seeded.prepare("SELECT sql FROM sqlite_master WHERE type='view' AND name='idempotency_records'").get() as { sql: string };
    seeded.pragma("user_version = 1");
    seeded.close();

    assert.throws(() => openDb(file), /schema v2 migration.*idempotency_records/i);
    const verify = new Database(file);
    try {
      assert.equal(verify.pragma("user_version", { simple: true }), 1);
      const view = verify.prepare("SELECT sql FROM sqlite_master WHERE type='view' AND name='idempotency_records'").get() as { sql: string } | undefined;
      assert.deepEqual(view, original);
    } finally {
      verify.close();
    }
  });
});

test("schema v5 migration fails closed on a pre-existing reserved operation fence view name", () => {
  withTempDb((file) => {
    const seeded = openDb(file);
    seeded.exec(`
      DROP TRIGGER operation_fences_tenant_scope_insert;
      DROP TRIGGER operation_fences_append_only_insert;
      DROP TRIGGER operation_fences_append_only_update;
      DROP TRIGGER operation_fences_append_only_delete;
      DROP TRIGGER idempotency_fence_blocks_receipt_insert;
      DROP TRIGGER idempotency_fence_blocks_receipt_update;
      DROP TRIGGER operation_fences_project_scope_update;
      DROP TRIGGER operation_fences_block_existing_receipt;
      DROP TRIGGER projects_operation_fence_block_delete;
      DROP TRIGGER projects_operation_fence_block_identity_update;
      DROP TRIGGER projects_operation_fence_block_identity_insert;
      DROP TRIGGER orgs_operation_fence_block_delete;
      DROP TRIGGER orgs_operation_fence_block_identity_update;
      DROP TRIGGER orgs_operation_fence_block_identity_insert;
      DROP TABLE operation_fences;
      DROP INDEX IF EXISTS idx_operation_fences_created;
      CREATE VIEW operation_fences AS SELECT id FROM audit;
    `);
    const original = seeded.prepare("SELECT sql FROM sqlite_master WHERE type='view' AND name='operation_fences'").get() as { sql: string };
    seeded.pragma("user_version = 4");
    seeded.close();

    assert.throws(() => openDb(file), /schema v5 migration.*operation_fences/i);
    const verify = new Database(file);
    try {
      assert.equal(verify.pragma("user_version", { simple: true }), 4);
      const view = verify.prepare("SELECT sql FROM sqlite_master WHERE type='view' AND name='operation_fences'").get() as { sql: string } | undefined;
      assert.deepEqual(view, original);
    } finally {
      verify.close();
    }
  });
});


test("schema v2 migration fails closed on a pre-existing reserved idempotency index name", () => {
  withTempDb((file) => {
    const seeded = openDb(file);
    seeded.exec(`
      DROP TRIGGER audit_append_only_update;
      DROP TRIGGER audit_append_only_delete;
      DROP TRIGGER audit_append_only_insert;
      DROP TRIGGER memories_tenant_scope_insert;
      DROP TRIGGER memories_tenant_scope_update;
      DROP TRIGGER audit_tenant_scope_insert;
      DROP TRIGGER audit_tenant_scope_update;
      DROP TRIGGER idempotency_tenant_scope_insert;
      DROP TRIGGER idempotency_tenant_scope_update;
      DROP TRIGGER users_tenant_scope_update;
      DROP TRIGGER projects_tenant_scope_update;
      DROP TRIGGER operation_fences_tenant_scope_insert;
      DROP TRIGGER operation_fences_append_only_insert;
      DROP TRIGGER operation_fences_append_only_update;
      DROP TRIGGER operation_fences_append_only_delete;
      DROP TRIGGER idempotency_fence_blocks_receipt_insert;
      DROP TRIGGER idempotency_fence_blocks_receipt_update;
      DROP TRIGGER operation_fences_project_scope_update;
      DROP TRIGGER operation_fences_block_existing_receipt;
      DROP TRIGGER projects_operation_fence_block_delete;
      DROP TRIGGER projects_operation_fence_block_identity_update;
      DROP TRIGGER projects_operation_fence_block_identity_insert;
      DROP TRIGGER orgs_operation_fence_block_delete;
      DROP TRIGGER orgs_operation_fence_block_identity_update;
      DROP TRIGGER orgs_operation_fence_block_identity_insert;
      DROP TABLE operation_fences;
      DROP TABLE idempotency_records;
      DROP INDEX idx_memories_active_org_project_created;
      DROP INDEX IF EXISTS idx_idempotency_created;
    `);
    seeded.pragma("user_version = 1");
    seeded.close();
    const raw = new Database(file);
    raw.exec("CREATE INDEX idx_idempotency_created ON audit(createdAt)");
    raw.close();

    assert.throws(() => openDb(file), /schema v2 migration.*idx_idempotency_created/i);
    const verify = new Database(file);
    try {
      assert.equal(verify.pragma("user_version", { simple: true }), 1);
      assert.equal(verify.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='idempotency_records'").get(), undefined);
      const index = verify.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND name='idx_idempotency_created'").get() as { sql: string } | undefined;
      assert.ok(index);
      assert.match(index.sql, /ON audit\(createdAt\)/i);
    } finally {
      verify.close();
    }
  });
});
