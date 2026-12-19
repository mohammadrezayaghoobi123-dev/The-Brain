import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { openDb } from "../dist/db.js";

function withDatabasePath(run) {
  const directory = mkdtempSync(join(tmpdir(), "the-brain-stdio-process-"));
  const dbPath = join(directory, "stdio.sqlite");
  try { return run(dbPath); }
  finally { rmSync(directory, { recursive: true, force: true }); }
}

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

test("STDIO process refuses startup without explicit opt-in and writes no protocol data", () => {
  withDatabasePath((dbPath) => {
    const child = spawnSync(process.execPath, ["dist/mcp-stdio.js"], {
      cwd: process.cwd(),
      encoding: "utf8",
      input: "",
      env: { ...process.env, SQLITE_PATH: dbPath, BRAIN_STDIO_ENABLED: "false" }
    });
    assert.equal(child.status, 1);
    assert.equal(child.stdout, "");
    assert.match(child.stderr, /STDIO startup refused/);
  });
});

test("STDIO process initializes only after explicit database-backed identity configuration", () => {
  withDatabasePath((dbPath) => {
    provisionLocalFixture(dbPath);
    const child = spawnSync(process.execPath, ["dist/mcp-stdio.js"], {
      cwd: process.cwd(),
      encoding: "utf8",
      input: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }) + "\n",
      env: {
        ...process.env,
        SQLITE_PATH: dbPath,
        BRAIN_STDIO_ENABLED: "true",
        BRAIN_STDIO_USER_ID: "user-test-admin",
        BRAIN_STDIO_PROJECT_ID: "project-test"
      }
    });
    assert.equal(child.status, 0, child.stderr);
    const response = JSON.parse(child.stdout.trim());
    assert.equal(response.jsonrpc, "2.0");
    assert.equal(response.id, 1);
    assert.equal(response.result.serverInfo.name, "the-brain");
    assert.match(child.stderr, /explicitly configured local mode/);
  });
});
