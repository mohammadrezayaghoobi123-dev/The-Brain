import express from "express";
import cors from "cors";
import dotenv from "dotenv";
import { openDb } from "./db.js";
import { getCtx } from "./context.js";
import { createTools } from "./tools.js";
import { createAuthMiddleware } from "./auth.js";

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

const allowedOrigins = new Set((process.env.ALLOW_ORIGINS ?? "")
  .split(",").map((value) => value.trim()).filter(Boolean));
for (const origin of allowedOrigins) {
  let parsed: URL;
  try { parsed = new URL(origin); } catch { throw new Error(`Invalid ALLOW_ORIGINS entry: ${origin}`); }
  if (parsed.origin !== origin || !["http:", "https:"].includes(parsed.protocol)) {
    throw new Error(`ALLOW_ORIGINS entries must be exact HTTP(S) origins: ${origin}`);
  }
}

const db = openDb(SQLITE_PATH);
const tools = createTools(db);
const app = express();

app.use(cors({
  origin: (origin, callback) => callback(null, Boolean(origin && allowedOrigins.has(origin))),
  methods: ["GET", "POST", "OPTIONS"],
  allowedHeaders: ["Authorization", "Content-Type"],
  credentials: false
}));
app.use(express.json({ limit: "2mb" }));

app.get("/health", (_req, res) => {
  res.json({ status: "ok", service: "the-brain", time: new Date().toISOString(), version: "1.0.0" });
});

// Every tenant-scoped HTTP endpoint requires a signed access token.
app.use("/api", createAuthMiddleware(db, {
  secret: JWT_SECRET,
  issuer: JWT_ISSUER,
  audience: JWT_AUDIENCE,
  maxTokenLifetimeSeconds: JWT_MAX_TTL_SECONDS
}));

app.get("/api/projects", (req, res) => {
  try { res.json({ projects: tools.project_list(getCtx(req)) }); }
  catch (err: any) { res.status(err.status ?? 400).json({ error: err.message }); }
});

app.post("/api/projects", (req, res) => {
  try { res.json(tools.project_create(getCtx(req), req.body)); }
  catch (err: any) { res.status(err.status ?? 400).json({ error: err.message }); }
});

app.post("/api/memory/store", (req, res) => {
  try { res.json(tools.memory_store(getCtx(req), req.body)); }
  catch (err: any) { res.status(err.status ?? 400).json({ error: err.message }); }
});

app.post("/api/memory/search", (req, res) => {
  try { res.json({ results: tools.memory_search(getCtx(req), req.body) }); }
  catch (err: any) { res.status(err.status ?? 400).json({ error: err.message }); }
});

app.get("/api/memory/recent", (req, res) => {
  try {
    const limit = req.query.limit ? Number(req.query.limit) : 10;
    res.json({ results: tools.memory_recent(getCtx(req), { limit }) });
  } catch (err: any) { res.status(err.status ?? 400).json({ error: err.message }); }
});

app.get("/api/memory/stats", (req, res) => {
  try { res.json(tools.memory_stats(getCtx(req))); }
  catch (err: any) { res.status(err.status ?? 400).json({ error: err.message }); }
});

app.post("/api/audit/log", (req, res) => {
  try { res.json(tools.audit_log(getCtx(req), req.body)); }
  catch (err: any) { res.status(err.status ?? 400).json({ error: err.message }); }
});

app.get("/api/audit", (req, res) => {
  try {
    const limit = req.query.limit ? Number(req.query.limit) : 50;
    res.json({ events: tools.audit_list(getCtx(req), { limit }) });
  } catch (err: any) { res.status(err.status ?? 400).json({ error: err.message }); }
});

app.use((err: any, _req: any, res: any, _next: any) => {
  const status = err.status === 401 ? 401 : (err.status || 500);
  res.status(status).json({ error: status === 401 ? "Unauthorized" : (err.message ?? "Unknown error") });
});

app.listen(PORT, HOST, () => {
  console.log(`[the-brain] listening on http://${HOST}:${PORT}`);
  console.log(`[the-brain] sqlite: ${SQLITE_PATH}`);
});
