import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { test } from "node:test";
import { createTools } from "./tools.js";

test("audit_log stores caller activity as reported data, never as a trusted event", () => {
  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE audit (
      id TEXT PRIMARY KEY,
      orgId TEXT NOT NULL,
      projectId TEXT NOT NULL,
      userId TEXT NOT NULL,
      action TEXT NOT NULL,
      metaJson TEXT NOT NULL
    );
  `);
  try {
    const toolset = createTools(db as never);
    const context = {
      orgId: "org-test",
      projectId: "project-test",
      userId: "service-test",
      role: "service",
    };
    const result = toolset.audit_log(context, {
      action: "memory.deleted",
      meta: { memoryId: "victim-memory", deletedBy: "forged-admin" },
    });
    const row = db.prepare("SELECT action, metaJson, userId FROM audit WHERE id = ?").get(result.id) as {
      action: string;
      metaJson: string;
      userId: string;
    };
    assert.equal(row.action, "client.reported");
    assert.equal(row.userId, context.userId);
    assert.deepEqual(JSON.parse(row.metaJson), {
      reportedAction: "memory.deleted",
      reportedMeta: { memoryId: "victim-memory", deletedBy: "forged-admin" },
    });
    assert.throws(() => toolset.audit_log(context, { action: "  ", meta: {} }));
    assert.throws(() => toolset.audit_log(context, { action: "x".repeat(129), meta: {} }));
    assert.throws(() => toolset.audit_log(context, { action: "integration.test", extra: true }));
  } finally {
    db.close();
  }
});
