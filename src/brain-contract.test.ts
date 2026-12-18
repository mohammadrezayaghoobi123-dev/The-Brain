import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { openDb } from "./db.js";
import { createTools } from "./tools.js";
import type { RequestContext } from "./context.js";

const ctx: RequestContext = { orgId: "org-a", userId: "user-a", role: "service", projectId: "project-a" };
const entry = {
  type: "decision",
  content: "Use durable idempotency for retry-safe writes",
  summary: "Retry-safe writes",
  tags: ["architecture", "reliability"],
  source: { tool: "manual", project: "Master Brain" },
  metadata: { revision: 1, nested: { z: true, a: 2 } },
};

function withTools(run: (tools: ReturnType<typeof createTools>, dbPath: string, db: ReturnType<typeof openDb>) => void): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "the-brain-contract-test-"));
  const file = path.join(dir, "brain.sqlite");
  const db = openDb(file);
  db.prepare("INSERT INTO orgs(id,name) VALUES (?,?)").run("org-a", "A");
  db.prepare("INSERT INTO users(id,orgId,email,role) VALUES (?,?,?,?)").run("user-a", "org-a", "a@example.invalid", "service");
  db.prepare("INSERT INTO projects(id,orgId,name) VALUES (?,?,?)").run("project-a", "org-a", "A");
  try {
    run(createTools(db), file, db);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("Brain entry create persists and returns the complete contract shape", () => {
  withTools((tools) => {
    const saved = tools.brain_entry_create(ctx, entry).entry;
    assert.equal(saved.type, entry.type);
    assert.equal(saved.content, entry.content);
    assert.equal(saved.summary, entry.summary);
    assert.deepEqual(saved.tags, entry.tags);
    assert.deepEqual(saved.source, entry.source);
    assert.deepEqual(saved.metadata, entry.metadata);
    assert.equal(Number.isFinite(Date.parse(saved.timestamp)), true);
    assert.ok(saved.id);
  });
});

test("idempotency replays the original response and persists only one memory", () => {
  withTools((tools) => {
    const first = tools.brain_entry_create(ctx, entry, "retry-key-1");
    const replay = tools.brain_entry_create(ctx, { ...entry, metadata: { nested: { a: 2, z: true }, revision: 1 } }, "retry-key-1");
    assert.deepEqual(replay.entry, first.entry);
    assert.equal(replay.replayed, true);
    assert.equal(tools.memory_stats(ctx).total, 1);
  });
});

test("idempotency rejects same key with a different payload", () => {
  withTools((tools) => {
    tools.brain_entry_create(ctx, entry, "retry-key-2");
    assert.throws(
      () => tools.brain_entry_create(ctx, { ...entry, content: "different payload" }, "retry-key-2"),
      (error: unknown) => Boolean(error && typeof error === "object" && (error as { status?: number }).status === 409),
    );
    assert.equal(tools.memory_stats(ctx).total, 1);
  });
});

test("keyword search applies exact type and AND tag filters and excludes deleted rows", () => {
  withTools((tools) => {
    tools.brain_entry_create(ctx, entry);
    tools.brain_entry_create(ctx, { ...entry, content: "Another reliability decision", tags: ["reliability"] });
    const result = tools.brain_entry_search(ctx, {
      q: "retry-safe", mode: "keyword", type: "decision",
      tags: ["architecture", "reliability"], limit: 10,
    });
    assert.equal(result.total, 1);
    assert.equal(result.entries.length, 1);
    assert.ok(result.entries[0].id);
  });
});

test("semantic and hybrid search fail explicitly until an engine exists", () => {
  withTools((tools) => {
    for (const mode of ["semantic", "hybrid"] as const) {
      assert.throws(
        () => tools.brain_entry_search(ctx, { q: "anything", mode }),
        (error: unknown) => Boolean(error && typeof error === "object" &&
          (error as { status?: number; code?: string }).status === 501 &&
          (error as { code?: string }).code === "UNSUPPORTED_SEARCH_MODE"),
      );
    }
  });
});

test("caller-submitted audit events are explicitly marked external and cannot impersonate system events", () => {
  withTools((tools) => {
    const result = tools.audit_log(ctx, {
      action: "memory.deleted",
      meta: { memoryId: "forged-system-event" },
    });
    const event = (tools.audit_list(ctx, { limit: 10 }) as Array<{ id: string; action: string; metaJson: string }>)
      .find((row) => row.id === result.id);
    assert.ok(event);
    assert.equal(event.action, "external.memory.deleted");
    assert.equal(JSON.parse(event.metaJson).memoryId, "forged-system-event");
    assert.throws(
      () => tools.audit_log(ctx, { action: "oversized", meta: { payload: "x".repeat(17 * 1024) } }),
      (error: unknown) => Boolean(error && typeof error === "object" &&
        (error as { status?: number; code?: string }).status === 413 &&
        (error as { code?: string }).code === "AUDIT_METADATA_TOO_LARGE"),
    );
  });
});

test("delete is soft, audited atomically, and idempotent for an already deleted entry", () => {
  withTools((tools) => {
    const saved = tools.brain_entry_create(ctx, entry).entry;
    assert.deepEqual(tools.brain_entry_delete(ctx, saved.id), { ok: true });
    assert.deepEqual(tools.brain_entry_delete(ctx, saved.id), { ok: true });
    assert.equal(tools.brain_entry_recent(ctx, { limit: 10 }).length, 0);
    const audit = tools.audit_list(ctx, { limit: 10 }) as Array<{ action: string; metaJson: string }>;
    const deleteEvents = audit.filter((event) => event.action === "memory.deleted");
    assert.equal(deleteEvents.length, 1);
    assert.equal(JSON.parse(deleteEvents[0].metaJson).memoryId, saved.id);
  });
});

test("delete of an unknown or cross-scope entry is indistinguishable and returns 404", () => {
  withTools((tools) => {
    assert.throws(
      () => tools.brain_entry_delete(ctx, "not-found"),
      (error: unknown) => Boolean(error && typeof error === "object" && (error as { status?: number }).status === 404),
    );
  });
});

test("stats expose source counts, nullable lastUpdated, and scoped payload size", () => {
  withTools((tools) => {
    const stats = tools.brain_entry_stats(ctx);
    assert.equal(stats.totalEntries, 0);
    assert.equal(stats.lastUpdated, null);
    assert.equal(typeof stats.storageSize, "string");
    tools.brain_entry_create(ctx, entry);
    const populated = tools.brain_entry_stats(ctx);
    assert.equal(populated.totalEntries, 1);
    assert.equal(populated.entriesBySource.manual, 1);
    assert.equal(typeof populated.storageSize, "string");
    assert.ok(populated.lastUpdated);
  });
});

test("tenant stats size does not change when another tenant stores a large entry", () => {
  withTools((tools, _dbPath, db) => {
    tools.brain_entry_create(ctx, entry);
    const before = tools.brain_entry_stats(ctx).storageSize;

    db.prepare("INSERT INTO orgs(id,name) VALUES (?,?)").run("org-b", "B");
    db.prepare("INSERT INTO users(id,orgId,email,role) VALUES (?,?,?,?)")
      .run("user-b", "org-b", "b@example.invalid", "service");
    db.prepare("INSERT INTO projects(id,orgId,name) VALUES (?,?,?)")
      .run("project-b", "org-b", "B");
    db.prepare(`
      INSERT INTO memories
        (id,orgId,projectId,userId,type,content,tags,createdAt,summary,sourceJson,metadataJson)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)
    `).run(
      "large-foreign-entry", "org-b", "project-b", "user-b", "decision",
      "x".repeat(250_000), "[]", new Date().toISOString(), null,
      JSON.stringify({ tool: "manual" }), null,
    );

    const after = tools.brain_entry_stats(ctx).storageSize;
    assert.equal(after, before, "another tenant's payload must not affect this tenant's reported size");
  });
});


test("delete rolls back when audit persistence fails and audit rows reject mutation", () => {
  withTools((tools, _dbPath, db) => {
    const saved = tools.brain_entry_create(ctx, entry).entry;
    db.exec(`
      CREATE TRIGGER reject_memory_delete_audit
      BEFORE INSERT ON audit
      WHEN NEW.action = 'memory.deleted'
      BEGIN
        SELECT RAISE(ABORT, 'simulated audit storage failure');
      END;
    `);

    assert.throws(() => tools.brain_entry_delete(ctx, saved.id), /simulated audit storage failure/i);
    const afterFailedDelete = db.prepare("SELECT deletedAt FROM memories WHERE id = ?").get(saved.id) as { deletedAt: string | null };
    assert.equal(afterFailedDelete.deletedAt, null);
    assert.equal((db.prepare("SELECT COUNT(*) AS count FROM audit WHERE action='memory.deleted'").get() as { count: number }).count, 0);

    db.exec("DROP TRIGGER reject_memory_delete_audit");
    tools.brain_entry_delete(ctx, saved.id);
    const auditId = (db.prepare("SELECT id FROM audit WHERE action='memory.deleted'").get() as { id: string }).id;
    assert.throws(() => db.prepare("UPDATE audit SET action='tampered' WHERE id=?").run(auditId), /append-only/i);
    assert.throws(() => db.prepare("DELETE FROM audit WHERE id=?").run(auditId), /append-only/i);
  });
});

test("cross-tenant memory identifiers are not deletable or searchable", () => {
  withTools((tools, _dbPath, db) => {
    db.prepare("INSERT INTO orgs(id,name) VALUES (?,?)").run("org-b", "B");
    db.prepare("INSERT INTO users(id,orgId,email,role) VALUES (?,?,?,?)").run("user-b", "org-b", "b@example.invalid", "service");
    db.prepare("INSERT INTO projects(id,orgId,name) VALUES (?,?,?)").run("project-b", "org-b", "B");
    db.prepare(`
      INSERT INTO memories (id,orgId,projectId,userId,type,content,tags,createdAt,summary,sourceJson,metadataJson)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)
    `).run("foreign-memory", "org-b", "project-b", "user-b", "decision", "tenant isolation marker", '["isolation"]', new Date().toISOString(), null, JSON.stringify({ tool: "manual" }), null);

    assert.throws(
      () => tools.brain_entry_delete(ctx, "foreign-memory"),
      (error: unknown) => Boolean(error && typeof error === "object" && (error as { status?: number }).status === 404),
    );
    const result = tools.brain_entry_search(ctx, { q: "tenant isolation marker", mode: "keyword" });
    assert.equal(result.total, 0);
    const foreign = db.prepare("SELECT deletedAt FROM memories WHERE id='foreign-memory'").get() as { deletedAt: string | null };
    assert.equal(foreign.deletedAt, null);
  });
});


test("idempotency receipt survives a database close and reopen", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "the-brain-idempotency-restart-"));
  const file = path.join(dir, "brain.sqlite");
  let db = openDb(file);
  try {
    db.prepare("INSERT INTO orgs(id,name) VALUES (?,?)").run("org-a", "A");
    db.prepare("INSERT INTO users(id,orgId,email,role) VALUES (?,?,?,?)").run("user-a", "org-a", "a@example.invalid", "service");
    db.prepare("INSERT INTO projects(id,orgId,name) VALUES (?,?,?)").run("project-a", "org-a", "A");
    const first = createTools(db).brain_entry_create(ctx, entry, "restart-replay-key").entry;
    db.close();

    db = openDb(file);
    const replay = createTools(db).brain_entry_create(ctx, entry, "restart-replay-key");
    assert.deepEqual(replay.entry, first);
    assert.equal(replay.replayed, true);
    assert.equal((db.prepare("SELECT COUNT(*) AS count FROM memories").get() as { count: number }).count, 1);
  } finally {
    if (db.open) db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


test("service principal cannot enumerate or create projects outside its fixed scope", () => {
  withTools((tools, _dbPath, db) => {
    db.prepare("INSERT INTO projects(id,orgId,name) VALUES (?,?,?)").run("project-extra", "org-a", "Extra");
    const visible = tools.project_list(ctx) as Array<{ id: string }>;
    assert.deepEqual(visible.map((project) => project.id), ["project-a"]);
    assert.throws(
      () => tools.project_create(ctx, { name: "Escalation Project" }),
      (error: unknown) => Boolean(error && typeof error === "object" && (error as { status?: number }).status === 403),
    );

    const adminContext = { ...ctx, role: "admin" };
    const created = tools.project_create(adminContext, { name: "Admin Project" });
    assert.ok(created.id);
    assert.equal((tools.project_list(adminContext) as Array<{ id: string }>).length, 3);
  });
});
