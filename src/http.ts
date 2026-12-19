import dotenv from "dotenv";
import { openDb } from "./db.js";
import { createServicePrincipalConfig } from "./context.js";
import { createHttpApp } from "./http-app.js";
import { resolveHttpHost } from "./http-config.js";

dotenv.config();

const PORT = Number(process.env.BRAIN_PORT ?? 7071);
if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) {
  throw new Error("BRAIN_PORT must be an integer between 1 and 65535");
}

const HOST = resolveHttpHost();
const SQLITE_PATH = process.env.SQLITE_PATH ?? "./data/brain.sqlite";
const db = openDb(SQLITE_PATH);
const servicePrincipal = createServicePrincipalConfig();
const app = createHttpApp(db, servicePrincipal);

const server = app.listen(PORT, HOST, () => {
  const displayHost = HOST.includes(":") ? `[${HOST}]` : HOST;
  process.stdout.write(`[the-brain] listening on ${displayHost}:${PORT}\n`);
  process.stdout.write(`[the-brain] sqlite: ${SQLITE_PATH}\n`);
});

function close(signal: string): void {
  server.close((error) => {
    db.close();
    if (error) {
      process.stderr.write(`[the-brain] shutdown after ${signal} failed: ${error.message}\n`);
      process.exitCode = 1;
    }
  });
}

process.once("SIGINT", () => close("SIGINT"));
process.once("SIGTERM", () => close("SIGTERM"));
