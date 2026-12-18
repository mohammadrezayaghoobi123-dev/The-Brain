import express, { type Response } from "express";
import dotenv from "dotenv";
import { openDb } from "./db.js";
import {
  createServiceAuthMiddleware,
  createServicePrincipalConfig,
  getCtx,
} from "./context.js";
import type { RequestContext } from "./context.js";
import { createTools } from "./tools.js";

dotenv.config();

const PORT = Number(process.env.BRAIN_PORT ?? 7071);
const SQLITE_PATH = process.env.SQLITE_PATH ?? "./data/brain.sqlite";
const servicePrincipal = createServicePrincipalConfig();

const db = openDb(SQLITE_PATH);
const tools = createTools(db);

const app = express();

// Health remains public and deliberately returns no tenant or credential details.
app.get("/health", (_req, res) => {
  res.json({
    status: "ok",
    service: "the-brain",
    time: new Date().toISOString(),
    version: "1.0.0",
  });
});

// Protect every API route before parsing request bodies or invoking tools.
app.use("/api", createServiceAuthMiddleware(servicePrincipal));
app.use(express.json({ limit: "2mb" }));

function routeContext(req: express.Request): RequestContext {
  return getCtx(req, servicePrincipal);
}

function respondRouteError(res: Response, error: unknown): void {
  const candidate = error as { status?: unknown; name?: unknown; message?: unknown };
  const explicitStatus = candidate?.status;
  const status =
    typeof explicitStatus === "number" &&
    Number.isInteger(explicitStatus) &&
    explicitStatus >= 400 &&
    explicitStatus <= 599
      ? explicitStatus
      : candidate?.name === "ZodError"
        ? 400
        : 500;
  const message =
    typeof candidate?.message === "string" ? candidate.message : "Internal server error";
  res.status(status).json({ error: message });
}

// Projects
app.get("/api/projects", (req, res) => {
  try {
    res.json({ projects: tools.project_list(routeContext(req)) });
  } catch (error) {
    respondRouteError(res, error);
  }
});

app.post("/api/projects", (req, res) => {
  try {
    const out = tools.project_create(routeContext(req), req.body);
    res.json(out);
  } catch (error) {
    respondRouteError(res, error);
  }
});

// Memory
app.post("/api/memory/store", (req, res) => {
  try {
    const out = tools.memory_store(routeContext(req), req.body);
    res.json(out);
  } catch (error) {
    respondRouteError(res, error);
  }
});

app.post("/api/memory/search", (req, res) => {
  try {
    const out = tools.memory_search(routeContext(req), req.body);
    res.json({ results: out });
  } catch (error) {
    respondRouteError(res, error);
  }
});

app.get("/api/memory/recent", (req, res) => {
  try {
    const limit = req.query.limit ? Number(req.query.limit) : 10;
    const out = tools.memory_recent(routeContext(req), { limit });
    res.json({ results: out });
  } catch (error) {
    respondRouteError(res, error);
  }
});

app.get("/api/memory/stats", (req, res) => {
  try {
    const out = tools.memory_stats(routeContext(req));
    res.json(out);
  } catch (error) {
    respondRouteError(res, error);
  }
});

// Audit
app.post("/api/audit/log", (req, res) => {
  try {
    const out = tools.audit_log(routeContext(req), req.body);
    res.json(out);
  } catch (error) {
    respondRouteError(res, error);
  }
});

app.get("/api/audit", (req, res) => {
  try {
    const limit = req.query.limit ? Number(req.query.limit) : 50;
    const out = tools.audit_list(routeContext(req), { limit });
    res.json({ events: out });
  } catch (error) {
    respondRouteError(res, error);
  }
});

// Final error handler preserves explicit HTTP status codes (401/403/503/400).
app.use((error: any, _req: any, res: Response, _next: any) => {
  respondRouteError(res, error);
});

app.listen(PORT, () => {
  console.log(`[the-brain] listening on http://127.0.0.1:${PORT}`);
  console.log(`[the-brain] sqlite: ${SQLITE_PATH}`);
});
