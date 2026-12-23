import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { openDb } from "./db.js";
import { createHttpApp } from "./http-app.js";
import type { ServicePrincipalConfig } from "./context.js";

const principal: ServicePrincipalConfig = {
  apiToken: "a".repeat(48),
  context: { orgId: "org-a", userId: "user-a", role: "service", projectId: "project-a" },
};
const payload = {
  type: "decision",
  content: "HTTP contract persists complete records",
  summary: "Complete HTTP record",
  tags: ["http", "contract"],
  source: { tool: "manual", project: "Master Brain" },
  metadata: { origin: "test" },
};

async function withServer(
  run: (baseUrl: string, db: ReturnType<typeof openDb>) => Promise<void>,
  configuredPrincipal: ServicePrincipalConfig = principal,
): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "the-brain-http-test-"));
  const db = openDb(path.join(dir, "brain.sqlite"));
  db.prepare("INSERT INTO orgs(id,name) VALUES (?,?)").run("org-a", "A");
  db.prepare("INSERT INTO users(id,orgId,email,role) VALUES (?,?,?,?)").run("user-a", "org-a", "a@example.invalid", "service");
  db.prepare("INSERT INTO projects(id,orgId,name) VALUES (?,?,?)").run("project-a", "org-a", "A");
  const app = createHttpApp(db, configuredPrincipal);
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address() as AddressInfo;
  try {
    await run(`http://127.0.0.1:${address.port}`, db);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("health routes are public and reveal no service identity", async () => {
  await withServer(async (baseUrl) => {
    for (const route of ["/health", "/api/brain/health"]) {
      const response = await fetch(baseUrl + route);
      assert.equal(response.status, 200);
      const body = await response.json() as Record<string, unknown>;
      assert.equal(body.status, "ok");
      assert.equal(body.version, "1.0.0");
      if (route === "/health") assert.equal(body.service, "the-brain");
      assert.equal("orgId" in body, false);
      assert.equal("userId" in body, false);
    }
  });
});

test("Brain entries require bearer auth and return complete records", async () => {
  await withServer(async (baseUrl) => {
    const denied = await fetch(baseUrl + "/api/brain/entries", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload),
    });
    assert.equal(denied.status, 401);

    const response = await fetch(baseUrl + "/api/brain/entries", {
      method: "POST",
      headers: { Authorization: `Bearer ${principal.apiToken}`, "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    assert.equal(response.status, 201);
    const body = await response.json() as Record<string, unknown>;
    assert.ok(body.id);
    assert.deepEqual(body.source, payload.source);
    assert.deepEqual(body.metadata, payload.metadata);
    assert.equal(body.summary, payload.summary);
  });
});

test("HTTP receiver replays idempotent response and rejects key reuse with another payload", async () => {
  await withServer(async (baseUrl) => {
    const send = (body: unknown) => fetch(baseUrl + "/api/brain/entries", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${principal.apiToken}`,
        "Content-Type": "application/json",
        "Idempotency-Key": "http-retry-key",
      },
      body: JSON.stringify(body),
    });
    const first = await send(payload);
    const firstBody = await first.json() as { id: string };
    const replay = await send(payload);
    const replayBody = await replay.json() as { id: string };
    assert.equal(replay.status, 201);
    assert.equal(replayBody.id, firstBody.id);

    const conflict = await send({ ...payload, content: "different" });
    assert.equal(conflict.status, 409);
    assert.equal((await conflict.json() as { code: string }).code, "IDEMPOTENCY_KEY_REUSED");
  });
});

test("search, recent, stats and soft delete follow the Hub wire contract", async () => {
  await withServer(async (baseUrl) => {
    const headers = {
      Authorization: `Bearer ${principal.apiToken}`,
      "Content-Type": "application/json",
    };
    const created = await fetch(baseUrl + "/api/brain/entries", {
      method: "POST", headers, body: JSON.stringify(payload),
    });
    const saved = await created.json() as { id: string };

    const search = await fetch(baseUrl + "/api/brain/search?q=complete", { headers });
    const searchBody = await search.json() as { mode: string; total: number; entries: unknown[] };
    assert.equal(searchBody.mode, "keyword");
    assert.equal(searchBody.total, 1);

    const recent = await fetch(baseUrl + "/api/brain/recent", { headers });
    assert.ok(Array.isArray(await recent.json()));

    const stats = await fetch(baseUrl + "/api/brain/stats", { headers });
    const statsBody = await stats.json() as Record<string, unknown>;
    assert.equal(statsBody.totalEntries, 1);
    assert.equal(typeof statsBody.storageSize, "string");

    const unsupported = await fetch(baseUrl + "/api/brain/search?q=complete&mode=hybrid", { headers });
    assert.equal(unsupported.status, 501);
    assert.equal((await unsupported.json() as { code: string }).code, "UNSUPPORTED_SEARCH_MODE");

    const deleted = await fetch(baseUrl + `/api/brain/entries/${saved.id}`, { method: "DELETE", headers });
    assert.equal(deleted.status, 200);
    assert.deepEqual(await deleted.json(), { ok: true });

    const afterDelete = await fetch(baseUrl + "/api/brain/recent", { headers });
    assert.deepEqual(await afterDelete.json(), []);
  });
});

test("caller identity headers and source.user_id cannot change persisted service scope", async () => {
  await withServer(async (baseUrl, db) => {
    const claimedActorId = "attacker-controlled-actor";
    const response = await fetch(baseUrl + "/api/brain/entries", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${principal.apiToken}`,
        "Content-Type": "application/json",
        "x-org-id": "attacker-org",
        "x-user-id": claimedActorId,
        "x-user-role": "admin",
        "x-project-id": "attacker-project",
      },
      body: JSON.stringify({
        ...payload,
        source: { ...payload.source, user_id: claimedActorId },
      }),
    });
    assert.equal(response.status, 201);
    const entry = await response.json() as { id: string; source: { user_id?: string } };
    assert.equal(entry.source.user_id, claimedActorId);

    const row = db.prepare(
      "SELECT orgId, projectId, userId, sourceJson FROM memories WHERE id = ?",
    ).get(entry.id) as {
      orgId: string;
      projectId: string;
      userId: string;
      sourceJson: string;
    } | undefined;
    assert.ok(row);
    assert.equal(row.orgId, principal.context.orgId);
    assert.equal(row.projectId, principal.context.projectId);
    assert.equal(row.userId, principal.context.userId);
    assert.equal(JSON.parse(row.sourceJson).user_id, claimedActorId);
  });
});

test("database principal mismatch fails closed without blocking public health", async () => {
  const invalid = {
    ...principal,
    context: { ...principal.context, userId: "missing-user" },
  };
  await withServer(async (baseUrl) => {
    const health = await fetch(baseUrl + "/api/brain/health");
    assert.equal(health.status, 200);
    const protectedResponse = await fetch(baseUrl + "/api/brain/stats", {
      headers: { Authorization: `Bearer ${invalid.apiToken}` },
    });
    assert.equal(protectedResponse.status, 503);
    assert.equal((await protectedResponse.json() as { code: string }).code, "SERVICE_PRINCIPAL_NOT_PROVISIONED");
  }, invalid);
});


test("repeated search and recent query parameters are rejected instead of dropping filters", async () => {
  await withServer(async (baseUrl) => {
    const headers = { Authorization: `Bearer ${principal.apiToken}` };
    const urls = [
      "/api/brain/search?q=contract&type=decision&type=fix",
      "/api/brain/search?q=contract&tags=one&tags=two",
      "/api/brain/search?q=contract&mode=keyword&mode=hybrid",
      "/api/brain/recent?type=decision&type=fix",
    ];
    for (const url of urls) {
      const response = await fetch(baseUrl + url, { headers });
      assert.equal(response.status, 400, url);
      const body = await response.json() as { code: string };
      assert.equal(body.code, "VALIDATION_ERROR", url);
    }
  });
});

test("caller-reported audit actions cannot impersonate trusted Backend events", async () => {
  await withServer(async (baseUrl, db) => {
    const denied = await fetch(baseUrl + "/api/audit/log", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "memory.deleted" }),
    });
    assert.equal(denied.status, 401);

    const response = await fetch(baseUrl + "/api/audit/log", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${principal.apiToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        action: "memory.deleted",
        meta: { memoryId: "victim-memory", deletedBy: "forged-admin" },
      }),
    });
    assert.equal(response.status, 200);
    const body = await response.json() as { id: string };
    const row = db.prepare(
      "SELECT action, userId, metaJson FROM audit WHERE id = ?",
    ).get(body.id) as { action: string; userId: string; metaJson: string };
    assert.equal(row.action, "client.reported");
    assert.equal(row.userId, principal.context.userId);
    assert.deepEqual(JSON.parse(row.metaJson), {
      reportedAction: "memory.deleted",
      reportedMeta: { memoryId: "victim-memory", deletedBy: "forged-admin" },
    });
  });
});

test("internal SQLite error codes are not exposed in HTTP 5xx responses", async () => {
  await withServer(async (baseUrl, db) => {
    db.exec(`
      CREATE TRIGGER fail_brain_insert
      BEFORE INSERT ON memories
      BEGIN
        SELECT RAISE(ABORT, 'simulated database constraint detail');
      END;
    `);
    const response = await fetch(baseUrl + "/api/brain/entries", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${principal.apiToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
    });
    assert.equal(response.status, 500);
    const body = await response.json() as { code: string; message: string; error: string };
    assert.equal(body.code, "INTERNAL_ERROR");
    assert.equal(body.message, "Internal server error");
    assert.equal(body.error, "Internal server error");
    assert.equal(JSON.stringify(body).includes("SQLITE_"), false);
    assert.equal(JSON.stringify(body).includes("simulated database constraint detail"), false);
  });
});


test("authenticated identity exposes only the fixed Backend scope and ignores caller identity headers", async () => {
  await withServer(async (baseUrl) => {
    const unauthorized = await fetch(baseUrl + "/api/brain/identity");
    assert.equal(unauthorized.status, 401);

    const response = await fetch(baseUrl + "/api/brain/identity", {
      headers: {
        Authorization: `Bearer ${principal.apiToken}`,
        "x-org-id": "attacker-org",
        "x-project-id": "attacker-project",
        "x-user-role": "admin",
      },
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      identityVersion: 1,
      orgId: "org-a",
      projectId: "project-a",
      role: "service",
    });
  });
});

test("operation reconciliation is tenant-scoped, read-only, and respects tombstones", async () => {
  await withServer(async (baseUrl, db) => {
    const headers = {
      Authorization: `Bearer ${principal.apiToken}`,
      "Content-Type": "application/json",
    };
    const operationId = "auto-memory-reconcile-operation-001";
    const created = await fetch(baseUrl + "/api/brain/entries", {
      method: "POST",
      headers: { ...headers, "Idempotency-Key": operationId },
      body: JSON.stringify(payload),
    });
    assert.equal(created.status, 201);
    const expected = await created.json() as { id: string; content: string };

    // Provision two additional authenticated scopes in the same database:
    // same organization/different project, and different organization/project.
    db.prepare("INSERT INTO users(id,orgId,email,role) VALUES (?,?,?,?)")
      .run("user-a2", "org-a", "a2@example.invalid", "service");
    db.prepare("INSERT INTO projects(id,orgId,name) VALUES (?,?,?)")
      .run("project-a2", "org-a", "A2");
    db.prepare("INSERT INTO orgs(id,name) VALUES (?,?)").run("org-b", "B");
    db.prepare("INSERT INTO users(id,orgId,email,role) VALUES (?,?,?,?)")
      .run("user-b", "org-b", "b@example.invalid", "service");
    db.prepare("INSERT INTO projects(id,orgId,name) VALUES (?,?,?)")
      .run("project-b", "org-b", "B");

    const listenAs = async (configuredPrincipal: ServicePrincipalConfig) => {
      const server = createHttpApp(db, configuredPrincipal).listen(0, "127.0.0.1");
      await once(server, "listening");
      const address = server.address() as AddressInfo;
      return { server, baseUrl: `http://127.0.0.1:${address.port}` };
    };
    const projectPrincipal: ServicePrincipalConfig = {
      apiToken: "c".repeat(48),
      context: { orgId: "org-a", userId: "user-a2", role: "service", projectId: "project-a2" },
    };
    const otherOrgPrincipal: ServicePrincipalConfig = {
      apiToken: "b".repeat(48),
      context: { orgId: "org-b", userId: "user-b", role: "service", projectId: "project-b" },
    };
    const projectServer = await listenAs(projectPrincipal);
    const otherOrgServer = await listenAs(otherOrgPrincipal);

    const snapshot = () => ({
      memories: db.prepare("SELECT * FROM memories ORDER BY id").all(),
      receipts: db.prepare("SELECT * FROM idempotency_records ORDER BY id").all(),
      audit: db.prepare("SELECT * FROM audit ORDER BY id").all(),
    });

    try {
      const unauthorized = await fetch(baseUrl + "/api/brain/operations/resolve", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ operationId }),
      });
      assert.equal(unauthorized.status, 401);

      const beforeResolve = snapshot();

      const missing = await fetch(baseUrl + "/api/brain/operations/resolve", {
        method: "POST",
        headers,
        body: JSON.stringify({ operationId: "operation-that-does-not-exist" }),
      });
      assert.equal(missing.status, 200);
      assert.deepEqual(await missing.json(), { found: false });

      const resolved = await fetch(baseUrl + "/api/brain/operations/resolve", {
        method: "POST",
        headers,
        body: JSON.stringify({ operationId }),
      });
      assert.equal(resolved.status, 200);
      const resolvedBody = await resolved.json() as {
        found: boolean;
        entry: { id: string; content: string };
        status: number;
      };
      assert.equal(resolvedBody.found, true);
      assert.equal(resolvedBody.entry.id, expected.id);
      assert.equal(resolvedBody.entry.content, expected.content);
      assert.equal(resolvedBody.status, 201);

      // Same org but another project must not see the receipt.
      const crossProject = await fetch(projectServer.baseUrl + "/api/brain/operations/resolve", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${projectPrincipal.apiToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ operationId }),
      });
      assert.equal(crossProject.status, 200);
      assert.deepEqual(await crossProject.json(), { found: false });

      // Another org/project must not see the receipt either.
      const crossTenant = await fetch(otherOrgServer.baseUrl + "/api/brain/operations/resolve", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${otherOrgPrincipal.apiToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ operationId }),
      });
      assert.equal(crossTenant.status, 200);
      assert.deepEqual(await crossTenant.json(), { found: false });

      // All resolver calls above are read-only: no memory, receipt, or audit
      // row may be inserted, updated, deleted, or touched.
      assert.deepEqual(snapshot(), beforeResolve);

      const deleted = await fetch(baseUrl + `/api/brain/entries/${expected.id}`, {
        method: "DELETE",
        headers,
      });
      assert.equal(deleted.status, 200);

      const beforeTombstoneResolve = snapshot();
      const tombstoned = await fetch(baseUrl + "/api/brain/operations/resolve", {
        method: "POST",
        headers,
        body: JSON.stringify({ operationId }),
      });
      assert.equal(tombstoned.status, 409);
      assert.equal(
        (await tombstoned.json() as { code: string }).code,
        "IDEMPOTENCY_RESULT_TOMBSTONED",
      );
      assert.deepEqual(snapshot(), beforeTombstoneResolve);
    } finally {
      await Promise.all([projectServer.server, otherOrgServer.server].map(server =>
        new Promise<void>((resolve, reject) =>
          server.close((error) => error ? reject(error) : resolve()),
        ),
      ));
    }
  });
});

test("idempotency replay after soft-delete is never reported as a successful save", async () => {
  await withServer(async (baseUrl, db) => {
    const headers = {
      Authorization: `Bearer ${principal.apiToken}`,
      "Content-Type": "application/json",
      "Idempotency-Key": "tombstone-replay-regression-key",
    };
    const first = await fetch(baseUrl + "/api/brain/entries", {
      method: "POST", headers, body: JSON.stringify(payload),
    });
    assert.equal(first.status, 201);
    const created = await first.json() as { id: string };

    const deleted = await fetch(baseUrl + `/api/brain/entries/${created.id}`, {
      method: "DELETE",
      headers: { Authorization: headers.Authorization },
    });
    assert.equal(deleted.status, 200);

    const replay = await fetch(baseUrl + "/api/brain/entries", {
      method: "POST", headers, body: JSON.stringify(payload),
    });
    assert.equal(replay.status, 409);
    assert.equal((await replay.json() as { code: string }).code, "IDEMPOTENCY_RESULT_TOMBSTONED");

    const recent = await fetch(baseUrl + "/api/brain/recent", {
      headers: { Authorization: headers.Authorization },
    });
    assert.deepEqual(await recent.json(), []);
    const stored = db.prepare("SELECT deletedAt FROM memories WHERE id = ?").get(created.id) as { deletedAt: string | null };
    assert.equal(typeof stored.deletedAt, "string");
  });
});


test("operation terminalization atomically fences a delayed create and is idempotent", async () => {
  await withServer(async (baseUrl, db) => {
    const headers = {
      Authorization: `Bearer ${principal.apiToken}`,
      "Content-Type": "application/json",
    };
    const operationId = "late-create-after-terminalization";

    const unauthorized = await fetch(baseUrl + "/api/brain/operations/terminalize", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ operationId }),
    });
    assert.equal(unauthorized.status, 401);

    const terminalized = await fetch(baseUrl + "/api/brain/operations/terminalize", {
      method: "POST",
      headers,
      body: JSON.stringify({ operationId }),
    });
    assert.equal(terminalized.status, 200);
    const first = await terminalized.json() as {
      operationId: string;
      found: false;
      terminalized: true;
      fenceId: string;
      terminalizedAt: string;
    };
    assert.equal(first.operationId, operationId);
    assert.equal(first.found, false);
    assert.equal(first.terminalized, true);
    assert.match(first.fenceId, /^[0-9a-f-]{36}$/i);
    assert.ok(Number.isFinite(Date.parse(first.terminalizedAt)));

    const repeated = await fetch(baseUrl + "/api/brain/operations/terminalize", {
      method: "POST",
      headers,
      body: JSON.stringify({ operationId }),
    });
    assert.equal(repeated.status, 200);
    assert.deepEqual(await repeated.json(), first);

    // Simulate the original request arriving after the negative lookup and
    // after terminalization has committed. It must be rejected permanently.
    const delayedCreate = await fetch(baseUrl + "/api/brain/entries", {
      method: "POST",
      headers: { ...headers, "Idempotency-Key": operationId },
      body: JSON.stringify(payload),
    });
    assert.equal(delayedCreate.status, 409);
    assert.equal((await delayedCreate.json() as { code: string }).code, "IDEMPOTENCY_OPERATION_TERMINALIZED");

    assert.equal((db.prepare("SELECT COUNT(*) AS count FROM memories").get() as { count: number }).count, 0);
    assert.equal((db.prepare("SELECT COUNT(*) AS count FROM idempotency_records").get() as { count: number }).count, 0);
    assert.equal((db.prepare("SELECT COUNT(*) AS count FROM operation_fences").get() as { count: number }).count, 1);
    const terminalizationAudit = db.prepare(
      "SELECT metaJson FROM audit WHERE action='idempotency.operation_terminalized'",
    ).get() as { metaJson: string } | undefined;
    assert.ok(terminalizationAudit, "terminalization must append a durable audit event");
    assert.deepEqual(JSON.parse(terminalizationAudit.metaJson), {
      operation: "brain.entries.create",
      operationIdHash: createHash("sha256").update(operationId, "utf8").digest("hex"),
      fenceId: first.fenceId,
    });
  });
});

test("operation terminalization returns the existing verified receipt when create already committed", async () => {
  await withServer(async (baseUrl, db) => {
    const headers = {
      Authorization: `Bearer ${principal.apiToken}`,
      "Content-Type": "application/json",
    };
    const operationId = "create-before-terminalization";
    const created = await fetch(baseUrl + "/api/brain/entries", {
      method: "POST",
      headers: { ...headers, "Idempotency-Key": operationId },
      body: JSON.stringify(payload),
    });
    assert.equal(created.status, 201);
    const expected = await created.json() as { id: string; content: string };

    const terminalized = await fetch(baseUrl + "/api/brain/operations/terminalize", {
      method: "POST",
      headers,
      body: JSON.stringify({ operationId }),
    });
    assert.equal(terminalized.status, 200);
    const result = await terminalized.json() as {
      operationId: string;
      found: true;
      entry: { id: string; content: string };
      status: number;
    };
    assert.equal(result.operationId, operationId);
    assert.equal(result.found, true);
    assert.equal(result.entry.id, expected.id);
    assert.equal(result.entry.content, expected.content);
    assert.equal(result.status, 201);
    assert.equal((db.prepare("SELECT COUNT(*) AS count FROM operation_fences").get() as { count: number }).count, 0);
    assert.equal((db.prepare("SELECT COUNT(*) AS count FROM memories").get() as { count: number }).count, 1);
  });
});

test("operation terminalization is scoped to the authenticated organization and project", async () => {
  await withServer(async (baseUrl, db) => {
    db.prepare("INSERT INTO users(id,orgId,email,role) VALUES (?,?,?,?)")
      .run("user-a2", "org-a", "a2@example.invalid", "service");
    db.prepare("INSERT INTO projects(id,orgId,name) VALUES (?,?,?)")
      .run("project-a2", "org-a", "A2");
    db.prepare("INSERT INTO orgs(id,name) VALUES (?,?)").run("org-b", "B");
    db.prepare("INSERT INTO users(id,orgId,email,role) VALUES (?,?,?,?)")
      .run("user-b", "org-b", "b@example.invalid", "service");
    db.prepare("INSERT INTO projects(id,orgId,name) VALUES (?,?,?)")
      .run("project-b", "org-b", "B");

    const listenAs = async (configuredPrincipal: ServicePrincipalConfig) => {
      const server = createHttpApp(db, configuredPrincipal).listen(0, "127.0.0.1");
      await once(server, "listening");
      const address = server.address() as AddressInfo;
      return { server, baseUrl: `http://127.0.0.1:${address.port}` };
    };
    const projectPrincipal: ServicePrincipalConfig = {
      apiToken: "c".repeat(48),
      context: { orgId: "org-a", userId: "user-a2", role: "service", projectId: "project-a2" },
    };
    const otherOrgPrincipal: ServicePrincipalConfig = {
      apiToken: "b".repeat(48),
      context: { orgId: "org-b", userId: "user-b", role: "service", projectId: "project-b" },
    };
    const projectServer = await listenAs(projectPrincipal);
    const otherOrgServer = await listenAs(otherOrgPrincipal);
    const operationId = "same-operation-id-different-scope";
    const baseHeaders = { Authorization: `Bearer ${principal.apiToken}`, "Content-Type": "application/json" };

    try {
      const fenced = await fetch(baseUrl + "/api/brain/operations/terminalize", {
        method: "POST",
        headers: baseHeaders,
        body: JSON.stringify({ operationId }),
      });
      assert.equal(fenced.status, 200);

      const createInProject = await fetch(projectServer.baseUrl + "/api/brain/entries", {
        method: "POST",
        headers: { Authorization: `Bearer ${projectPrincipal.apiToken}`, "Content-Type": "application/json", "Idempotency-Key": operationId },
        body: JSON.stringify(payload),
      });
      assert.equal(createInProject.status, 201);

      const createInOtherOrg = await fetch(otherOrgServer.baseUrl + "/api/brain/entries", {
        method: "POST",
        headers: { Authorization: `Bearer ${otherOrgPrincipal.apiToken}`, "Content-Type": "application/json", "Idempotency-Key": operationId },
        body: JSON.stringify(payload),
      });
      assert.equal(createInOtherOrg.status, 201);
    } finally {
      await Promise.all([projectServer.server, otherOrgServer.server].map(server =>
        new Promise<void>((resolve, reject) =>
          server.close((error) => error ? reject(error) : resolve()),
        ),
      ));
    }
  });
});

test("operation terminalization rolls back its fence when audit persistence fails", async () => {
  await withServer(async (baseUrl, db) => {
    db.exec(`
      CREATE TRIGGER reject_operation_terminalization_audit
      BEFORE INSERT ON audit
      WHEN NEW.action = 'idempotency.operation_terminalized'
      BEGIN
        SELECT RAISE(ABORT, 'simulated terminalization audit failure');
      END;
    `);
    const headers = {
      Authorization: `Bearer ${principal.apiToken}`,
      "Content-Type": "application/json",
    };
    const operationId = "terminalization-audit-rollback";
    const response = await fetch(baseUrl + "/api/brain/operations/terminalize", {
      method: "POST",
      headers,
      body: JSON.stringify({ operationId }),
    });
    assert.equal(response.status, 500);
    assert.equal((db.prepare("SELECT COUNT(*) AS count FROM operation_fences").get() as { count: number }).count, 0);
    assert.equal((db.prepare("SELECT COUNT(*) AS count FROM audit WHERE action='idempotency.operation_terminalized'").get() as { count: number }).count, 0);

    const create = await fetch(baseUrl + "/api/brain/entries", {
      method: "POST",
      headers: { ...headers, "Idempotency-Key": operationId },
      body: JSON.stringify(payload),
    });
    assert.equal(create.status, 201);
    assert.equal((db.prepare("SELECT COUNT(*) AS count FROM memories").get() as { count: number }).count, 1);
  });
});


test("concurrent create and terminalize across independent SQLite connections have exactly one safe winner", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "the-brain-terminalize-race-"));
  const databasePath = path.join(dir, "brain.sqlite");
  const dbA = openDb(databasePath);
  dbA.prepare("INSERT INTO orgs(id,name) VALUES (?,?)").run("org-a", "A");
  dbA.prepare("INSERT INTO users(id,orgId,email,role) VALUES (?,?,?,?)")
    .run("user-a", "org-a", "a@example.invalid", "service");
  dbA.prepare("INSERT INTO projects(id,orgId,name) VALUES (?,?,?)")
    .run("project-a", "org-a", "A");
  const dbB = openDb(databasePath);
  const serverA = createHttpApp(dbA, principal).listen(0, "127.0.0.1");
  const serverB = createHttpApp(dbB, principal).listen(0, "127.0.0.1");
  await Promise.all([once(serverA, "listening"), once(serverB, "listening")]);
  const addressA = serverA.address() as AddressInfo;
  const addressB = serverB.address() as AddressInfo;
  const baseA = `http://127.0.0.1:${addressA.port}`;
  const baseB = `http://127.0.0.1:${addressB.port}`;
  const operationId = "cross-connection-create-terminalize-race";
  const headers = {
    Authorization: `Bearer ${principal.apiToken}`,
    "Content-Type": "application/json",
  };

  try {
    const [createResponse, terminalizeResponse] = await Promise.all([
      fetch(baseA + "/api/brain/entries", {
        method: "POST",
        headers: { ...headers, "Idempotency-Key": operationId },
        body: JSON.stringify(payload),
      }),
      fetch(baseB + "/api/brain/operations/terminalize", {
        method: "POST",
        headers,
        body: JSON.stringify({ operationId }),
      }),
    ]);
    const createBody = await createResponse.json() as { id?: string; code?: string };
    const terminalizeBody = await terminalizeResponse.json() as {
      operationId: string;
      found: boolean;
      terminalized?: boolean;
      fenceId?: string;
      terminalizedAt?: string;
      entry?: { id: string };
    };

    assert.equal(terminalizeResponse.status, 200);
    assert.equal(terminalizeBody.operationId, operationId);
    assert.ok(createResponse.status === 201 || createResponse.status === 409);
    const memoryCount = (dbA.prepare("SELECT COUNT(*) AS count FROM memories").get() as { count: number }).count;
    const receiptCount = (dbA.prepare("SELECT COUNT(*) AS count FROM idempotency_records").get() as { count: number }).count;
    const fenceCount = (dbA.prepare("SELECT COUNT(*) AS count FROM operation_fences").get() as { count: number }).count;
    const auditCount = (dbA.prepare("SELECT COUNT(*) AS count FROM audit WHERE action='idempotency.operation_terminalized'").get() as { count: number }).count;

    if (createResponse.status === 201) {
      assert.equal(terminalizeBody.found, true, "create winner must be returned as the verified positive receipt");
      assert.equal(terminalizeBody.entry?.id, createBody.id);
      assert.equal(fenceCount, 0, "a committed create must never coexist with a terminalization fence");
      assert.equal(memoryCount, 1);
      assert.equal(receiptCount, 1);
      assert.equal(auditCount, 0);
    } else {
      assert.equal(createBody.code, "IDEMPOTENCY_OPERATION_TERMINALIZED");
      assert.deepEqual(terminalizeBody.found, false);
      assert.equal(terminalizeBody.terminalized, true, "terminalize winner must return a committed fence");
      assert.match(terminalizeBody.fenceId ?? "", /^[0-9a-f-]{36}$/i);
      assert.ok(Number.isFinite(Date.parse(terminalizeBody.terminalizedAt ?? "")));
      assert.equal(fenceCount, 1);
      assert.equal(memoryCount, 0, "a fenced operation must never leave a memory row");
      assert.equal(receiptCount, 0, "a fenced operation must never leave a positive receipt");
      assert.equal(auditCount, 1, "the terminalization fence and audit event must commit together");

      const delayedRetry = await fetch(baseA + "/api/brain/entries", {
        method: "POST",
        headers: { ...headers, "Idempotency-Key": operationId },
        body: JSON.stringify(payload),
      });
      assert.equal(delayedRetry.status, 409);
      assert.equal((await delayedRetry.json() as { code: string }).code, "IDEMPOTENCY_OPERATION_TERMINALIZED");
      assert.equal((dbA.prepare("SELECT COUNT(*) AS count FROM memories").get() as { count: number }).count, 0);
    }
  } finally {
    await Promise.all([serverA, serverB].map(server =>
      new Promise<void>((resolve, reject) =>
        server.close(error => error ? reject(error) : resolve()),
      ),
    ));
    dbB.close();
    dbA.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
