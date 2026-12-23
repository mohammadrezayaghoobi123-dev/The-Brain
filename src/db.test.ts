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
      assert.equal(db.pragma("user_version", { simple: true }), 6);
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
      assert.equal(db.pragma("user_version", { simple: true }), 6);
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
      assert.equal(second.pragma("user_version", { simple: true }), 6);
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
    seeded.exec("DROP TRIGGER memories_tenant_scope_insert; DROP TRIGGER memories_tenant_scope_update;");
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
      assert.equal(externalDb.pragma("user_version", { simple: true }), 6);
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
      assert.equal(restored.pragma("user_version", { simple: true }), 6);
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
