import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import Database from "better-sqlite3";
import { verifyAccessToken, resolveRequestContext } from "../dist/auth.js";

const secret = "0123456789abcdef0123456789abcdef";
const config = { secret, issuer: "https://issuer.example", audience: "the-brain-api" };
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
});

test("rejects malformed signatures and weak or incomplete server configuration", () => {
  const parts = token().split(".");
  parts[2] = Buffer.alloc(32, 1).toString("base64url");
  assert.throws(() => verifyAccessToken(parts.join("."), config, now), { status: 401 });
  assert.throws(() => verifyAccessToken(token(), { ...config, secret: "short" }, now), /not configured safely/);
});

test("derives role and organization from the database and blocks cross-organization projects", () => {
  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE users (id TEXT PRIMARY KEY, orgId TEXT NOT NULL, role TEXT NOT NULL);
    CREATE TABLE projects (id TEXT PRIMARY KEY, orgId TEXT NOT NULL);
    INSERT INTO users VALUES ('user-a', 'org-a', 'user');
    INSERT INTO projects VALUES ('project-a', 'org-a');
    INSERT INTO projects VALUES ('project-b', 'org-b');
  `);
  const claims = verifyAccessToken(token({ role: "admin", orgId: "org-b" }), config, now);
  const context = resolveRequestContext(db, claims);
  assert.deepEqual(context, { orgId: "org-a", userId: "user-a", role: "user", projectId: "project-a" });
  assert.throws(() => resolveRequestContext(db, { ...claims, project_id: "project-b" }), { status: 401 });
  assert.throws(() => resolveRequestContext(db, { ...claims, sub: "missing-user" }), { status: 401 });
  db.close();
});
