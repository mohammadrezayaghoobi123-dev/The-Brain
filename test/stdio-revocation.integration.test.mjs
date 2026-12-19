import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { openDb } from "../dist/db.js";

function provisionLocalFixture(dbPath) {
  const db = openDb(dbPath);
  try {
    db.prepare("INSERT INTO orgs (id, name) VALUES (?, ?)").run("org-test", "STDIO Test Organization");
    db.prepare("INSERT INTO users (id, orgId, email, role) VALUES (?, ?, ?, ?)").run("user-test-admin", "org-test", "stdio-admin@example.test", "admin");
    db.prepare("INSERT INTO projects (id, orgId, name) VALUES (?, ?, ?)").run("project-test", "org-test", "STDIO Test Project");
    db.prepare("INSERT INTO project_memberships (userId, projectId, orgId, status) VALUES (?, ?, ?, 'active')").run("user-test-admin", "project-test", "org-test");
  } finally {
    db.close();
  }
}

test("long-lived STDIO process revalidates membership after revocation", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "the-brain-stdio-revocation-"));
  const dbPath = join(directory, "stdio.sqlite");
  provisionLocalFixture(dbPath);

  const child = spawn(process.execPath, ["dist/mcp-stdio.js"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      SQLITE_PATH: dbPath,
      BRAIN_STDIO_ENABLED: "true",
      BRAIN_STDIO_USER_ID: "user-test-admin",
      BRAIN_STDIO_PROJECT_ID: "project-test"
    },
    stdio: ["pipe", "pipe", "pipe"]
  });
  const lines = createInterface({ input: child.stdout });
  const responses = [];
  const waiters = [];
  lines.on("line", (line) => {
    let parsed;
    try { parsed = JSON.parse(line); } catch { return; }
    const waiter = waiters.shift();
    if (waiter) waiter(parsed);
    else responses.push(parsed);
  });
  const nextResponse = () => {
    if (responses.length) return Promise.resolve(responses.shift());
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        const index = waiters.indexOf(onResponse);
        if (index >= 0) waiters.splice(index, 1);
        reject(new Error("Timed out waiting for STDIO response"));
      }, 5000);
      function onResponse(value) {
        clearTimeout(timeout);
        resolve(value);
      }
      waiters.push(onResponse);
    });
  };
  t.after(() => {
    child.kill();
    lines.close();
    rmSync(directory, { recursive: true, force: true });
  });

  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }) + "\n");
  const initialized = await nextResponse();
  assert.equal(initialized.result.serverInfo.name, "the-brain");

  child.stdin.write(JSON.stringify({
    jsonrpc: "2.0", id: 2, method: "tools/call",
    params: { name: "memory_store", arguments: { type: "note", content: "before revocation" } }
  }) + "\n");
  const firstWrite = await nextResponse();
  assert.equal(firstWrite.id, 2);
  assert.ok(firstWrite.result);

  const adminDb = openDb(dbPath);
  try {
    adminDb.prepare("UPDATE users SET role = 'user' WHERE id = ?").run("user-test-admin");
  } finally {
    adminDb.close();
  }

  child.stdin.write(JSON.stringify({
    jsonrpc: "2.0", id: 3, method: "tools/call",
    params: { name: "project_create", arguments: { name: "after-role-downgrade-must-fail" } }
  }) + "\n");
  const roleDenied = await nextResponse();
  assert.equal(roleDenied.id, 3);
  assert.equal(roleDenied.error.code, -32000);
  assert.match(roleDenied.error.message, /Admin required/);

  const membershipDb = openDb(dbPath);
  try {
    membershipDb.prepare("UPDATE project_memberships SET status = 'revoked', revokedAt = datetime('now') WHERE userId = ? AND projectId = ?")
      .run("user-test-admin", "project-test");
  } finally {
    membershipDb.close();
  }

  child.stdin.write(JSON.stringify({
    jsonrpc: "2.0", id: 4, method: "tools/call",
    params: { name: "memory_store", arguments: { type: "note", content: "after revocation must fail" } }
  }) + "\n");
  const denied = await nextResponse();
  assert.equal(denied.id, 4);
  assert.equal(denied.error.code, -32000);
  assert.match(denied.error.message, /no active project membership/);

  const verifyDb = openDb(dbPath);
  try {
    assert.equal(verifyDb.prepare("SELECT COUNT(*) AS count FROM memories").get().count, 1);
    assert.equal(verifyDb.prepare("SELECT COUNT(*) AS count FROM projects").get().count, 1);
  } finally {
    verifyDb.close();
  }
});
