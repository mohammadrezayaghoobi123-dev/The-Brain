import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../dist/db.js";
import { createHttpApp } from "../dist/http-app.js";

const secret = "integration-test-secret-at-least-32-bytes";
const issuer = "https://issuer.integration.test";
const audience = "the-brain-api";

function makeToken(overrides = {}) {
  const now = Math.floor(Date.now() / 1000);
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const header = encode({ alg: "HS256", typ: "JWT" });
  const payload = encode({
    sub: "user-regular",
    project_id: "project-b",
    iss: issuer,
    aud: audience,
    iat: now,
    exp: now + 120,
    ...overrides
  });
  const signature = createHmac("sha256", secret).update(header + "." + payload).digest("base64url");
  return header + "." + payload + "." + signature;
}

async function withHttpApp(run) {
  const directory = mkdtempSync(join(tmpdir(), "the-brain-http-app-"));
  const db = openDb(join(directory, "http.sqlite"));
  db.prepare("INSERT INTO orgs (id, name) VALUES (?, ?)").run("org-001", "Organization A");
  db.prepare("INSERT INTO users (id, orgId, email, role) VALUES (?, ?, ?, ?)").run("user-admin-001", "org-001", "admin@example.test", "admin");
  db.prepare("INSERT INTO projects (id, orgId, name) VALUES (?, ?, ?)").run("proj-001", "org-001", "Project A");
  db.prepare("INSERT INTO project_memberships (userId, projectId, orgId, status) VALUES (?, ?, ?, 'active')").run("user-admin-001", "proj-001", "org-001");
  db.prepare("INSERT INTO users (id, orgId, email, role) VALUES (?, ?, ?, ?)").run("user-unassigned", "org-001", "unassigned@example.test", "user");
  db.prepare("INSERT INTO orgs (id, name) VALUES (?, ?)").run("org-b", "Organization B");
  db.prepare("INSERT INTO users (id, orgId, email, role) VALUES (?, ?, ?, ?)").run("user-regular", "org-b", "regular@example.test", "user");
  db.prepare("INSERT INTO projects (id, orgId, name) VALUES (?, ?, ?)").run("project-b", "org-b", "Project B");
  db.prepare("INSERT INTO users (id, orgId, email, role) VALUES (?, ?, ?, ?)").run("user-member", "org-b", "member@example.test", "user");
  db.prepare("INSERT INTO project_memberships (userId, projectId, orgId, status) VALUES (?, ?, ?, 'active')").run("user-member", "project-b", "org-b");
  db.prepare("INSERT INTO projects (id, orgId, name) VALUES (?, ?, ?)").run("project-c", "org-001", "Other Organization Project");

  const app = createHttpApp(db, {
    secret, issuer, audience, maxTokenLifetimeSeconds: 900
  }, ["https://allowed.example"]);
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const address = server.address();
  const base = "http://127.0.0.1:" + address.port;
  try {
    await run({ base, db });
  } finally {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    db.close();
    rmSync(directory, { recursive: true, force: true });
  }
}

test("real HTTP app leaves health public but requires authentication on every tenant API route", async () => {
  await withHttpApp(async ({ base }) => {
    const health = await fetch(base + "/health");
    assert.equal(health.status, 200);

    const protectedRoutes = [
      ["GET", "/api/projects"],
      ["POST", "/api/projects"],
      ["POST", "/api/projects/members/grant"],
      ["POST", "/api/projects/members/revoke"],
      ["POST", "/api/memory/store"],
      ["POST", "/api/memory/search"],
      ["GET", "/api/memory/recent"],
      ["GET", "/api/memory/stats"],
      ["POST", "/api/audit/log"],
      ["GET", "/api/audit"],
      ["GET", "/api/route-that-does-not-exist"]
    ];
    for (const [method, path] of protectedRoutes) {
      const response = await fetch(base + path, {
        method,
        headers: {
          "x-org-id": "org-001",
          "x-user-id": "user-admin-001",
          "x-user-role": "admin",
          ...(method === "POST" ? { "content-type": "application/json" } : {})
        },
        ...(method === "POST" ? { body: "{}" } : {})
      });
      assert.equal(response.status, 401, method + " " + path + " must reject forged headers without a bearer token");
    }
  });
});

test("real HTTP routes use database role and tenant authority, not JWT claims or forged headers", async () => {
  await withHttpApp(async ({ base }) => {
    const read = await fetch(base + "/api/projects", {
      headers: {
        authorization: "Bearer " + makeToken({ sub: "user-member", role: "admin", orgId: "org-001" }),
        "x-user-role": "admin",
        "x-org-id": "org-001"
      }
    });
    assert.equal(read.status, 200);
    const payload = await read.json();
    assert.deepEqual(payload.projects.map((project) => project.id), ["project-b"]);

    const escalation = await fetch(base + "/api/projects", {
      method: "POST",
      headers: { authorization: "Bearer " + makeToken({ sub: "user-member", role: "admin" }), "content-type": "application/json" },
      body: JSON.stringify({ name: "must-not-be-created" })
    });
    assert.equal(escalation.status, 403);

    const unassigned = await fetch(base + "/api/memory/recent", { headers: { authorization: "Bearer " + makeToken({ sub: "user-regular" }) } });
    assert.equal(unassigned.status, 401);
    const assigned = await fetch(base + "/api/memory/recent", { headers: { authorization: "Bearer " + makeToken({ sub: "user-member" }) } });
    assert.equal(assigned.status, 200);
    const crossOrg = await fetch(base + "/api/memory/recent", {
      headers: { authorization: "Bearer " + makeToken({ project_id: "project-c" }) }
    });
    assert.equal(crossOrg.status, 401);

    const grant = await fetch(base + "/api/projects/members/grant", {
      method: "POST",
      headers: { authorization: "Bearer " + makeToken({ sub: "user-admin-001", project_id: "proj-001" }), "content-type": "application/json" },
      body: JSON.stringify({ userId: "user-unassigned" })
    });
    assert.equal(grant.status, 200);
    const newlyAssigned = await fetch(base + "/api/memory/recent", {
      headers: { authorization: "Bearer " + makeToken({ sub: "user-unassigned", project_id: "proj-001" }) }
    });
    assert.equal(newlyAssigned.status, 200);

    const revoke = await fetch(base + "/api/projects/members/revoke", {
      method: "POST",
      headers: { authorization: "Bearer " + makeToken({ sub: "user-admin-001", project_id: "proj-001" }), "content-type": "application/json" },
      body: JSON.stringify({ userId: "user-unassigned" })
    });
    assert.equal(revoke.status, 200);
    const afterRevoke = await fetch(base + "/api/memory/recent", {
      headers: { authorization: "Bearer " + makeToken({ sub: "user-unassigned", project_id: "proj-001" }) }
    });
    assert.equal(afterRevoke.status, 401);
    const events = await fetch(base + "/api/audit", {
      headers: { authorization: "Bearer " + makeToken({ sub: "user-admin-001", project_id: "proj-001" }) }
    });
    assert.equal(events.status, 200);
    const audit = await events.json();
    assert.deepEqual(audit.events.map((event) => event.action), ["project.membership.revoked", "project.membership.granted"]);
  });
});

test("real HTTP app applies exact CORS origin allowlist", async () => {
  await withHttpApp(async ({ base }) => {
    const allowed = await fetch(base + "/health", { headers: { origin: "https://allowed.example" } });
    assert.equal(allowed.headers.get("access-control-allow-origin"), "https://allowed.example");

    const denied = await fetch(base + "/health", { headers: { origin: "https://attacker.example" } });
    assert.equal(denied.headers.get("access-control-allow-origin"), null);
  });
});
