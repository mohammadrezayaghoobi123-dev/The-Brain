import dotenv from "dotenv";
import { openDb } from "./db.js";
import { createHttpApp } from "./http-app.js";

dotenv.config();

const PORT = Number(process.env.BRAIN_PORT ?? 7071);
const HOST = process.env.BRAIN_HOST ?? "127.0.0.1";
const SQLITE_PATH = process.env.SQLITE_PATH ?? "./data/brain.sqlite";
const JWT_SECRET = process.env.JWT_SECRET ?? "";
const JWT_ISSUER = process.env.JWT_ISSUER ?? "";
const JWT_AUDIENCE = process.env.JWT_AUDIENCE ?? "";
const JWT_MAX_TTL_SECONDS = Number(process.env.JWT_MAX_TTL_SECONDS ?? 900);
const ALLOWED_HOSTS = new Set(["127.0.0.1", "::1", "localhost"]);

if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) throw new Error("BRAIN_PORT must be an integer from 1 to 65535");
if (!ALLOWED_HOSTS.has(HOST)) throw new Error("BRAIN_HOST must be loopback (127.0.0.1, ::1, or localhost)");
if (Buffer.byteLength(JWT_SECRET, "utf8") < 32 || !JWT_ISSUER || !JWT_AUDIENCE ||
    !Number.isInteger(JWT_MAX_TTL_SECONDS) || JWT_MAX_TTL_SECONDS < 60 || JWT_MAX_TTL_SECONDS > 3600) {
  throw new Error("HTTP API requires JWT_SECRET (32+ bytes), JWT_ISSUER, and JWT_AUDIENCE");
}

const allowedOrigins = (process.env.ALLOW_ORIGINS ?? "")
  .split(",").map((value) => value.trim()).filter(Boolean);
for (const origin of allowedOrigins) {
  let parsed: URL;
  try { parsed = new URL(origin); } catch { throw new Error(`Invalid ALLOW_ORIGINS entry: ${origin}`); }
  if (parsed.origin !== origin || !["http:", "https:"].includes(parsed.protocol)) {
    throw new Error(`ALLOW_ORIGINS entries must be exact HTTP(S) origins: ${origin}`);
  }
}

const db = openDb(SQLITE_PATH);
const app = createHttpApp(db, {
  secret: JWT_SECRET,
  issuer: JWT_ISSUER,
  audience: JWT_AUDIENCE,
  maxTokenLifetimeSeconds: JWT_MAX_TTL_SECONDS
}, allowedOrigins);

app.listen(PORT, HOST, () => {
  console.log(`[the-brain] listening on http://${HOST}:${PORT}`);
  console.log(`[the-brain] sqlite: ${SQLITE_PATH}`);
});
