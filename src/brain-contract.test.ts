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

test("caller-supplied source.user_id never changes the authenticated service owner", () => {
  withTools((tools, _dbPath, db) => {
    const forgedActorEntry = {
      ...entry,
      source: { ...entry.source, user_id: "forged-admin-user" },
    };
    const saved = tools.brain_entry_create(ctx, forgedActorEntry).entry;
    const persisted = db.prepare(
      "SELECT userId, sourceJson FROM memories WHERE id = ?",
    ).get(saved.id) as { userId: string; sourceJson: string };

    // The database owner is the server-authenticated service principal.
    assert.equal(persisted.userId, ctx.userId);
    // source.user_id is retained only as caller-supplied provenance, not identity.
    assert.equal(JSON.parse(persisted.sourceJson).user_id, "forged-admin-user");
    assert.equal(saved.source.user_id, "forged-admin-user");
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

test("idempotency never reports a soft-deleted result as a successful replay", () => {
  withTools((tools) => {
    const first = tools.brain_entry_create(ctx, entry, "delete-replay-key").entry;
    assert.deepEqual(tools.brain_entry_delete(ctx, first.id), { ok: true });

    assert.throws(
      () => tools.brain_entry_create(ctx, entry, "delete-replay-key"),
      (error: unknown) => Boolean(
        error &&
        typeof error === "object" &&
        (error as { status?: number; code?: string }).status === 409 &&
        (error as { code?: string }).code === "IDEMPOTENCY_RESULT_TOMBSTONED",
      ),
    );
    assert.equal(tools.brain_entry_recent(ctx, { limit: 10 }).length, 0);

    const fresh = tools.brain_entry_create(ctx, entry, "delete-replay-key-new").entry;
    assert.notEqual(fresh.id, first.id);
    assert.equal(tools.brain_entry_recent(ctx, { limit: 10 }).length, 1);
  });
});

test("replay and operation reconciliation reject a receipt that diverges from its persisted memory", () => {
  withTools((tools, _dbPath, db) => {
    const operationId = "tampered-receipt-integrity-key";
    const saved = tools.brain_entry_create(ctx, entry, operationId).entry;
    const receipt = db.prepare(
      "SELECT id, responseJson FROM idempotency_records WHERE orgId=? AND projectId=? AND operation=? AND idempotencyKey=?"
    ).get(ctx.orgId, ctx.projectId, "brain.entries.create", operationId) as {
      id: string;
      responseJson: string;
    };
    const forged = { ...saved, content: "forged receipt content", metadata: { revision: 999 } };
    db.prepare("UPDATE idempotency_records SET responseJson=? WHERE id=?")
      .run(JSON.stringify(forged), receipt.id);

    const isCorruptReceipt = (error: unknown) => Boolean(
      error &&
      typeof error === "object" &&
      (error as { status?: number; code?: string }).status === 409 &&
      (error as { code?: string }).code === "IDEMPOTENCY_RECEIPT_CORRUPT",
    );

    assert.throws(() => tools.brain_operation_resolve(ctx, { operationId }), isCorruptReceipt);
    assert.throws(() => tools.brain_entry_create(ctx, entry, operationId), isCorruptReceipt);

    const persisted = db.prepare("SELECT content FROM memories WHERE id=?").get(saved.id) as { content: string };
    assert.equal(persisted.content, entry.content);
    assert.equal((db.prepare("SELECT COUNT(*) AS count FROM memories").get() as { count: number }).count, 1);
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

test("stats expose source counts, nullable lastUpdated, and database plus WAL footprint", () => {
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
