import express from "express";
import cors from "cors";
import type { DB } from "./db.js";
import { getCtx } from "./context.js";
import { createTools } from "./tools.js";
import { createAuthMiddleware } from "./auth.js";
import type { AuthConfig } from "./auth.js";

/** Build the real HTTP application with auth mounted before every tenant-scoped route. */
export function createHttpApp(db: DB, authConfig: AuthConfig, allowedOrigins: string[] = []): express.Express {
  const tools = createTools(db);
  const app = express();
  const originAllowlist = new Set(allowedOrigins);

  app.use(cors({
    origin: (origin, callback) => callback(null, Boolean(origin && originAllowlist.has(origin))),
    methods: ["GET", "POST", "OPTIONS"],
    allowedHeaders: ["Authorization", "Content-Type"],
    credentials: false
  }));
  app.use(express.json({ limit: "2mb" }));

  app.get("/health", (_req, res) => {
    res.json({ status: "ok", service: "the-brain", time: new Date().toISOString(), version: "1.0.0" });
  });

  // Security invariant: all /api routes are behind the same verified identity boundary.
  app.use("/api", createAuthMiddleware(db, authConfig));

  app.get("/api/projects", (req, res) => {
    try { res.json({ projects: tools.project_list(getCtx(req)) }); }
    catch (err: any) { res.status(err.status ?? 400).json({ error: err.message }); }
  });

  app.post("/api/projects", (req, res) => {
    try { res.json(tools.project_create(getCtx(req), req.body)); }
    catch (err: any) { res.status(err.status ?? 400).json({ error: err.message }); }
  });

  app.post("/api/projects/members/grant", (req, res) => {
    try { res.json(tools.project_member_grant(getCtx(req), req.body)); }
    catch (err: any) { res.status(err.status ?? 400).json({ error: err.message }); }
  });

  app.post("/api/projects/members/revoke", (req, res) => {
    try { res.json(tools.project_member_revoke(getCtx(req), req.body)); }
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

  return app;
}
