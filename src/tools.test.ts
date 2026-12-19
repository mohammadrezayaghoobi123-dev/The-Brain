import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { test } from "node:test";
import { createTools } from "./tools.js";

test("audit_log validates and stores arbitrary JSON object metadata", () => {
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
      action: "integration.test",
      meta: { nested: { ok: true }, count: 3, label: "zod-v4" },
    });
    const row = db.prepare("SELECT action, metaJson FROM audit WHERE id = ?").get(result.id) as {
      action: string;
      metaJson: string;
    };
    assert.equal(row.action, "integration.test");
    assert.deepEqual(JSON.parse(row.metaJson), {
      nested: { ok: true },
      count: 3,
      label: "zod-v4",
    });
    assert.throws(() => toolset.audit_log(context, { action: "", meta: {} }));
  } finally {
    db.close();
  }
});
