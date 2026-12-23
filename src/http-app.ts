import express, { type Request, type Response } from "express";
import type { DB } from "./db.js";
import {
  createServiceAuthMiddleware,
  type RequestContext,
  type ServicePrincipalConfig,
} from "./context.js";
import { validateServicePrincipal } from "./service-principal.js";
import { createTools } from "./tools.js";

function sendError(res: Response, error: unknown): void {
  const candidate = error as {
    status?: unknown;
    code?: unknown;
    name?: unknown;
    message?: unknown;
  };
  const status =
    typeof candidate?.status === "number" &&
    Number.isInteger(candidate.status) &&
    candidate.status >= 400 &&
    candidate.status <= 599
      ? candidate.status
      : candidate?.name === "ZodError" || candidate?.name === "SyntaxError"
        ? 400
        : 500;
  const candidateCode = typeof candidate?.code === "string" ? candidate.code : undefined;
  const code =
    status >= 500
      ? status === 501 && candidateCode === "UNSUPPORTED_SEARCH_MODE"
        ? candidateCode
        : "INTERNAL_ERROR"
      : candidateCode ?? (candidate?.name === "ZodError"
        ? "VALIDATION_ERROR"
        : candidate?.name === "SyntaxError"
          ? "INVALID_JSON"
          : "INTERNAL_ERROR");
  const message =
    status >= 500 && status !== 501
      ? status === 503 && typeof candidate?.message === "string"
        ? candidate.message
        : "Internal server error"
      : typeof candidate?.message === "string"
        ? candidate.message
        : "Request failed";
  res.status(status).json({ error: message, message, code });
}

function requestContext(res: Response): RequestContext {
  return res.locals.brainContext as RequestContext;
}

function queryString(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    const error = new Error("Query parameters must be provided once");
    Object.assign(error, { status: 400, code: "VALIDATION_ERROR" });
    throw error;
  }
  return value;
}

function queryNumber(value: unknown, fallback: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== "string" || value.trim() === "") return Number.NaN;
  return Number(value);
}

export function createHttpApp(db: DB, principal: ServicePrincipalConfig | null) {
  const app = express();
  const tools = createTools(db);

  const health = (_req: Request, res: Response) => {
    res.json({ status: "ok", version: "1.0.0" });
  };

  app.get("/health", (_req, res) => {
    res.json({ status: "ok", service: "the-brain", version: "1.0.0" });
  });
  // The documented Brain health route is intentionally public.
  app.get("/api/brain/health", health);

  app.use("/api", createServiceAuthMiddleware(principal));
  app.use("/api", (_req, res, next) => {
    if (!principal) return;
    const validation = validateServicePrincipal(db, principal.context);
    if (!validation.ok) {
      res.status(503).json({
        error: "Backend service principal is not provisioned",
        message: "Backend service principal is not provisioned",
        code: "SERVICE_PRINCIPAL_NOT_PROVISIONED",
      });
      return;
    }
    next();
  });
  app.use(express.json({ limit: "2mb", strict: true }));

  // Authenticated identity is derived only from the fixed server-side service principal.
  // It allows downstream local stores to bind themselves to the actual Backend scope.
  app.get("/api/brain/identity", (_req, res) => {
    const context = requestContext(res);
    res.json({ identityVersion: 1, orgId: context.orgId, projectId: context.projectId, role: context.role });
  });

  // Versioned Hub contract.
  app.post("/api/brain/entries", (req, res) => {
    try {
      const result = tools.brain_entry_create(
        requestContext(res),
        req.body,
        req.header("Idempotency-Key"),
      );
      res.status(result.status).json(result.entry);
    } catch (error) {
      sendError(res, error);
    }
  });

  app.post("/api/brain/operations/resolve", (req, res) => {
    try {
      res.status(200).json(tools.brain_operation_resolve(requestContext(res), req.body));
    } catch (error) {
      sendError(res, error);
    }
  });

  app.post("/api/brain/operations/terminalize", (req, res) => {
    try {
      res.status(200).json(tools.brain_operation_terminalize(requestContext(res), req.body));
    } catch (error) {
      sendError(res, error);
    }
  });

  app.get("/api/brain/search", (req, res) => {
    try {
      const tagsValue = queryString(req.query.tags);
      const tags = tagsValue === undefined
        ? undefined
        : tagsValue.split(",").map((tag) => tag.trim()).filter(Boolean);
      const result = tools.brain_entry_search(requestContext(res), {
        q: queryString(req.query.q),
        mode: queryString(req.query.mode),
        type: queryString(req.query.type),
        tags,
        limit: queryNumber(req.query.limit, 10),
      });
      res.json(result);
    } catch (error) {
      sendError(res, error);
    }
  });

  app.get("/api/brain/stats", (_req, res) => {
    try {
      res.json(tools.brain_entry_stats(requestContext(res)));
    } catch (error) {
      sendError(res, error);
    }
  });

  app.get("/api/brain/recent", (req, res) => {
    try {
      const result = tools.brain_entry_recent(requestContext(res), {
        limit: queryNumber(req.query.limit, 10),
        type: queryString(req.query.type),
      });
      res.json(result);
    } catch (error) {
      sendError(res, error);
    }
  });

  app.delete("/api/brain/entries/:id", (req, res) => {
    try {
      res.status(200).json(tools.brain_entry_delete(requestContext(res), req.params.id));
    } catch (error) {
      sendError(res, error);
    }
  });

  // Existing API remains available for legacy clients.
  app.get("/api/projects", (req, res) => {
    try {
      res.json({ projects: tools.project_list(requestContext(res)) });
    } catch (error) {
      sendError(res, error);
    }
  });

  app.post("/api/projects", (req, res) => {
    try {
      res.json(tools.project_create(requestContext(res), req.body));
    } catch (error) {
      sendError(res, error);
    }
  });

  app.post("/api/memory/store", (req, res) => {
    try {
      res.json(tools.memory_store(requestContext(res), req.body));
    } catch (error) {
      sendError(res, error);
    }
  });

  app.post("/api/memory/search", (req, res) => {
    try {
      res.json({ results: tools.memory_search(requestContext(res), req.body) });
    } catch (error) {
      sendError(res, error);
    }
  });

  app.get("/api/memory/recent", (req, res) => {
    try {
      res.json({
        results: tools.memory_recent(requestContext(res), {
          limit: queryNumber(req.query.limit, 10),
        }),
      });
    } catch (error) {
      sendError(res, error);
    }
  });

  app.get("/api/memory/stats", (_req, res) => {
    try {
      res.json(tools.memory_stats(requestContext(res)));
    } catch (error) {
      sendError(res, error);
    }
  });

  app.post("/api/audit/log", (req, res) => {
    try {
      res.json(tools.audit_log(requestContext(res), req.body));
    } catch (error) {
      sendError(res, error);
    }
  });

  app.get("/api/audit", (req, res) => {
    try {
      res.json({
        events: tools.audit_list(requestContext(res), {
          limit: queryNumber(req.query.limit, 50),
        }),
      });
    } catch (error) {
      sendError(res, error);
    }
  });

  app.use((error: unknown, _req: Request, res: Response, _next: express.NextFunction) => {
    sendError(res, error);
  });

  return app;
}
