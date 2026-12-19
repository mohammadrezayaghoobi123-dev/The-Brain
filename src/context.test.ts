import assert from "node:assert/strict";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import type { Request } from "express";
import express from "express";
import { test } from "node:test";
import {
  createServiceAuthMiddleware,
  createServicePrincipalConfig,
  getCtx,
} from "./context.js";

const ENV_KEYS = [
  "API_TOKEN",
  "BRAIN_API_ORG_ID",
  "BRAIN_API_USER_ID",
  "BRAIN_API_PROJECT_ID",
] as const;

const VALID_ENV = {
  API_TOKEN: "a".repeat(32),
  BRAIN_API_ORG_ID: "org-service",
  BRAIN_API_USER_ID: "user-brain-service",
  BRAIN_API_PROJECT_ID: "project-brain",
};

function withEnv(
  values: Record<(typeof ENV_KEYS)[number], string | undefined>,
  run: () => void,
): void {
  const previous = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  try {
    for (const key of ENV_KEYS) {
      const value = values[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    run();
  } finally {
    for (const key of ENV_KEYS) {
      const value = previous[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

async function withAuthServer(
  env: NodeJS.ProcessEnv,
  run: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const principal = createServicePrincipalConfig(env);
  const app = express();
  app.use(createServiceAuthMiddleware(principal));
  app.get("/probe", (_req, res) => {
    res.json({ context: res.locals.brainContext });
  });

  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address() as AddressInfo;
  try {
    await run(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
}

test("HTTP request identity is server-owned; forged context headers are ignored", () => {
  withEnv(VALID_ENV, () => {
    const headers: Record<string, string> = {
      "x-org-id": "attacker-org",
      "x-user-id": "attacker-admin",
      "x-user-role": "admin",
      "x-project-id": "attacker-project",
    };
    const request = {
      header: (name: string) => headers[name.toLowerCase()],
    } as Request;

    assert.deepEqual(getCtx(request), {
      orgId: "org-service",
      userId: "user-brain-service",
      role: "service",
      projectId: "project-brain",
    });
  });
});

test("HTTP request context fails closed instead of falling back to default admin", () => {
  withEnv({
    API_TOKEN: undefined,
    BRAIN_API_ORG_ID: undefined,
    BRAIN_API_USER_ID: undefined,
    BRAIN_API_PROJECT_ID: undefined,
  }, () => {
    const request = { header: () => undefined } as unknown as Request;
    assert.throws(() => getCtx(request), /service identity|authentication configuration/i);
  });
});

test("HTTP API returns 503 when server authentication configuration is absent", async () => {
  await withAuthServer({}, async (baseUrl) => {
    const response = await fetch(`${baseUrl}/probe`, {
      headers: { Authorization: `Bearer ${VALID_ENV.API_TOKEN}` },
    });
    assert.equal(response.status, 503);
  });
});

test("HTTP API rejects missing and invalid bearer tokens", async () => {
  await withAuthServer(VALID_ENV, async (baseUrl) => {
    const missing = await fetch(`${baseUrl}/probe`);
    assert.equal(missing.status, 401);

    const invalid = await fetch(`${baseUrl}/probe`, {
      headers: { Authorization: "Bearer wrong-token" },
    });
    assert.equal(invalid.status, 401);
  });
});

test("valid bearer token cannot elevate role or change tenant/project scope", async () => {
  await withAuthServer(VALID_ENV, async (baseUrl) => {
    const response = await fetch(`${baseUrl}/probe`, {
      headers: {
        Authorization: `Bearer ${VALID_ENV.API_TOKEN}`,
        "x-org-id": "attacker-org",
        "x-user-id": "attacker-admin",
        "x-user-role": "admin",
        "x-project-id": "attacker-project",
      },
    });

    assert.equal(response.status, 200);
    const body = (await response.json()) as {
      context: { orgId: string; userId: string; role: string; projectId: string };
    };
    assert.deepEqual(body.context, {
      orgId: VALID_ENV.BRAIN_API_ORG_ID,
      userId: VALID_ENV.BRAIN_API_USER_ID,
      role: "service",
      projectId: VALID_ENV.BRAIN_API_PROJECT_ID,
    });
  });
});

test("HTTP middleware rejects a misconfigured admin service principal", async () => {
  const app = express();
  const invalidPrincipal = {
    apiToken: VALID_ENV.API_TOKEN,
    context: {
      orgId: VALID_ENV.BRAIN_API_ORG_ID,
      userId: VALID_ENV.BRAIN_API_USER_ID,
      role: "admin",
      projectId: VALID_ENV.BRAIN_API_PROJECT_ID,
    },
  };
  app.use(createServiceAuthMiddleware(invalidPrincipal));
  app.get("/probe", (_req, res) => res.json({ reached: true }));

  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address() as AddressInfo;
  try {
    const response = await fetch(`http://127.0.0.1:${address.port}/probe`, {
      headers: { Authorization: `Bearer ${VALID_ENV.API_TOKEN}` },
    });
    assert.equal(response.status, 503);
    assert.equal(
      (await response.json() as { code: string }).code,
      "SERVICE_PRINCIPAL_CONFIGURATION_INVALID",
    );
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
  }
});

test("getCtx rejects an injected admin identity instead of trusting its TypeScript type", () => {
  const request = { header: () => undefined } as unknown as Request;
  const invalidPrincipal = {
    apiToken: VALID_ENV.API_TOKEN,
    context: {
      orgId: VALID_ENV.BRAIN_API_ORG_ID,
      userId: VALID_ENV.BRAIN_API_USER_ID,
      role: "admin",
      projectId: VALID_ENV.BRAIN_API_PROJECT_ID,
    },
  };
  assert.throws(
    () => getCtx(request, invalidPrincipal),
    /service identity\/authentication configuration is missing or invalid/i,
  );
});

test("service configuration rejects weak API tokens", () => {
  assert.equal(
    createServicePrincipalConfig({ ...VALID_ENV, API_TOKEN: "too-short" }),
    null,
  );
});
