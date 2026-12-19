import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { verifyAccessToken, resolveRequestContext } from "../dist/auth.js";

const secret = "0123456789abcdef0123456789abcdef";
const config = { secret, issuer: "https://issuer.example", audience: "the-brain-api", maxTokenLifetimeSeconds: 900 };
const now = 1_800_000_000;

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
  const users = new Map([["user-a", { id: "user-a", orgId: "org-a", role: "user" }]]);
  const projects = new Map([
    ["project-a", { id: "project-a", orgId: "org-a" }],
    ["project-b", { id: "project-b", orgId: "org-b" }]
  ]);
  const db = {
    prepare(sql) {
      return {
        get(id) {
          if (sql === "SELECT id, orgId, role FROM users WHERE id = ?") return users.get(id);
          if (sql === "SELECT id, orgId FROM projects WHERE id = ?") return projects.get(id);
          throw new Error("Unexpected SQL in auth test: " + sql);
        }
      };
    }
  };

  const claims = verifyAccessToken(token({ role: "admin", orgId: "org-b" }), config, now);
  const context = resolveRequestContext(db, claims);
  assert.deepEqual(context, { orgId: "org-a", userId: "user-a", role: "user", projectId: "project-a" });
  assert.throws(() => resolveRequestContext(db, { ...claims, project_id: "project-b" }), { status: 401 });
  assert.throws(() => resolveRequestContext(db, { ...claims, sub: "missing-user" }), { status: 401 });
});
