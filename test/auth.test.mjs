import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import express from "express";
import { verifyAccessToken, resolveRequestContext, createAuthMiddleware } from "../dist/auth.js";

const secret = "0123456789abcdef0123456789abcdef";
const config = { secret, issuer: "https://issuer.example", audience: "the-brain-api", maxTokenLifetimeSeconds: 900 };
const now = 1_800_000_000;


function testDb() {
  const users = new Map([["user-a", { id: "user-a", orgId: "org-a", role: "user" }]]);
  const memberships = new Map([["user-a:project-a", { status: "active" }]]);
  const projects = new Map([
    ["project-a", { id: "project-a", orgId: "org-a" }],
    ["project-b", { id: "project-b", orgId: "org-b" }]
  ]);
  return {
    prepare(sql) {
      return {
        get(...args) {
          if (sql === "SELECT id, orgId, role FROM users WHERE id = ?") return users.get(args[0]);
          if (sql === "SELECT id, orgId FROM projects WHERE id = ?") return projects.get(args[0]);
          if (sql.includes("FROM project_memberships")) return memberships.get(args[0] + ":" + args[1]);
          throw new Error("Unexpected SQL in auth test: " + sql);
        }
      };
    }
  };
}

async function withAuthServer(handler, callback) {
  const app = express();
  app.use("/api", createAuthMiddleware(testDb(), config));
  app.get("/api/context", handler);
  app.use((err, _req, res, _next) => res.status(err.status ?? 500).json({ error: err.message }));
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  try {
    const address = server.address();
    await callback("http://127.0.0.1:" + address.port + "/api/context");
  } finally {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
}

function liveToken(claimOverrides = {}) {
  const issuedAt = Math.floor(Date.now() / 1000);
  return token({ iat: issuedAt, exp: issuedAt + 60, ...claimOverrides });
}

function token(claimOverrides = {}, header = { alg: "HS256", typ: "JWT" }) {
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const h = encode(header);
  const p = encode({
    sub: "user-a", project_id: "project-a", iss: config.issuer,
    aud: config.audience, exp: now + 60, iat: now, ...claimOverrides
  });
  const signature = createHmac("sha256", secret).update(h + "." + p).digest("base64url");
  return h + "." + p + "." + signature;
}

test("accepts a correctly signed token with required claims", () => {
  const claims = verifyAccessToken(token(), config, now);
  assert.equal(claims.sub, "user-a");
  assert.equal(claims.project_id, "project-a");
});

test("rejects expired, wrong issuer, wrong audience, and unsupported algorithms", () => {
  assert.throws(() => verifyAccessToken(token({ exp: now }), config, now), { status: 401 });
  assert.throws(() => verifyAccessToken(token({ iss: "https://attacker.example" }), config, now), { status: 401 });
  assert.throws(() => verifyAccessToken(token({ aud: "other-api" }), config, now), { status: 401 });
  assert.throws(() => verifyAccessToken(token({}, { alg: "none", typ: "JWT" }), config, now), { status: 401 });
  assert.throws(() => verifyAccessToken(token({ nbf: now + 1 }), config, now), { status: 401 });
  assert.throws(() => verifyAccessToken(token({ iat: now + 61 }), config, now), { status: 401 });
  assert.throws(() => verifyAccessToken(token({ iat: undefined }), config, now), { status: 401 });
  assert.throws(() => verifyAccessToken(token({ exp: now + 901 }), config, now), { status: 401 });
  assert.throws(() => verifyAccessToken(token({ nbf: now + 120 }), config, now), { status: 401 });
});

test("rejects malformed signatures and weak or incomplete server configuration", () => {
  const parts = token().split(".");
  parts[2] = Buffer.alloc(32, 1).toString("base64url");
  assert.throws(() => verifyAccessToken(parts.join("."), config, now), { status: 401 });
  assert.throws(() => verifyAccessToken(token(), { ...config, secret: "short" }, now), /not configured safely/);
});

test("derives role and organization from database records and blocks cross-organization projects", () => {
  const claims = verifyAccessToken(token({ role: "admin", orgId: "org-b" }), config, now);
  const context = resolveRequestContext(testDb(), claims);
  assert.deepEqual(context, { orgId: "org-a", userId: "user-a", role: "user", projectId: "project-a" });
  assert.throws(() => resolveRequestContext(testDb(), { ...claims, project_id: "project-b" }), { status: 401 });
  assert.throws(() => resolveRequestContext(testDb(), { ...claims, sub: "missing-user" }), { status: 401 });
  assert.throws(() => resolveRequestContext(testDb(), { ...claims, project_id: "project-unassigned" }), { status: 401 });
});

test("HTTP middleware rejects missing bearer tokens despite forged identity headers", async () => {
  await withAuthServer((_req, res) => res.json(_req.brainContext), async (url) => {
    const response = await fetch(url, { headers: { "x-org-id": "org-b", "x-user-id": "admin", "x-user-role": "admin" } });
    assert.equal(response.status, 401);
  });
});

test("HTTP middleware uses database authority and rejects a cross-organization project", async () => {
  await withAuthServer((req, res) => res.json(req.brainContext), async (url) => {
    const allowed = await fetch(url, {
      headers: {
        authorization: "Bearer " + liveToken({ role: "admin", orgId: "org-b" }),
        "x-org-id": "org-b",
        "x-user-role": "admin"
      }
    });
    assert.equal(allowed.status, 200);
    assert.deepEqual(await allowed.json(), { orgId: "org-a", userId: "user-a", role: "user", projectId: "project-a" });

    const denied = await fetch(url, { headers: { authorization: "Bearer " + liveToken({ project_id: "project-b" }) } });
    assert.equal(denied.status, 401);
  });
});
