import { timingSafeEqual } from "node:crypto";
import { z } from "zod";
import type { Request, RequestHandler } from "express";

export const RequestContextSchema = z.object({
  orgId: z.string().min(1),
  userId: z.string().min(1),
  role: z.string().min(1),
  projectId: z.string().min(1),
});

export type RequestContext = z.infer<typeof RequestContextSchema>;

export interface ServicePrincipalConfig {
  apiToken: string;
  context: RequestContext;
}

const ServicePrincipalEnvironmentSchema = z.object({
  API_TOKEN: z.string().min(32).max(4096),
  BRAIN_API_ORG_ID: z.string().trim().min(1).max(200),
  BRAIN_API_USER_ID: z.string().trim().min(1).max(200),
  BRAIN_API_PROJECT_ID: z.string().trim().min(1).max(200),
});

/**
 * Resolve one deployment-controlled service identity.
 * HTTP identity headers are intentionally not part of this contract.
 */
export function createServicePrincipalConfig(
  env: NodeJS.ProcessEnv = process.env,
): ServicePrincipalConfig | null {
  const parsed = ServicePrincipalEnvironmentSchema.safeParse({
    API_TOKEN: env.API_TOKEN,
    BRAIN_API_ORG_ID: env.BRAIN_API_ORG_ID,
    BRAIN_API_USER_ID: env.BRAIN_API_USER_ID,
    BRAIN_API_PROJECT_ID: env.BRAIN_API_PROJECT_ID,
  });

  if (!parsed.success) return null;

  return {
    apiToken: parsed.data.API_TOKEN,
    context: RequestContextSchema.parse({
      orgId: parsed.data.BRAIN_API_ORG_ID,
      userId: parsed.data.BRAIN_API_USER_ID,
      role: "service",
      projectId: parsed.data.BRAIN_API_PROJECT_ID,
    }),
  };
}

function tokenMatches(expected: string, provided: string): boolean {
  const expectedBytes = Buffer.from(expected, "utf8");
  const providedBytes = Buffer.from(provided, "utf8");
  if (expectedBytes.length !== providedBytes.length) return false;
  return timingSafeEqual(expectedBytes, providedBytes);
}

const ServicePrincipalContextSchema = RequestContextSchema.extend({
  role: z.literal("service"),
}).strict();

function isValidServicePrincipal(principal: ServicePrincipalConfig | null): principal is ServicePrincipalConfig {
  if (!principal || typeof principal.apiToken !== "string") return false;
  const tokenBytes = Buffer.byteLength(principal.apiToken, "utf8");
  if (tokenBytes < 32 || tokenBytes > 4096) return false;
  return ServicePrincipalContextSchema.safeParse(principal.context).success;
}

export function createServiceAuthMiddleware(
  principal: ServicePrincipalConfig | null,
): RequestHandler {
  return (req, res, next) => {
    if (!isValidServicePrincipal(principal)) {
      res.status(503).json({
        error: "Backend service identity configuration is invalid",
        message: "Backend service identity configuration is invalid",
        code: "SERVICE_PRINCIPAL_CONFIGURATION_INVALID",
      });
      return;
    }

    const authorization = req.header("authorization") ?? "";
    const match = /^Bearer ([^\\s]+)$/i.exec(authorization);
    if (!match || !tokenMatches(principal.apiToken, match[1])) {
      res.status(401).json({ error: "Unauthorized", message: "Unauthorized", code: "UNAUTHORIZED" });
      return;
    }

    const context = ServicePrincipalContextSchema.parse(principal.context);
    res.locals.brainContext = context;
    next();
  };
}

/** Return only the configured service identity; never derive identity from request headers. */
export function getCtx(
  _req: Request,
  principal: ServicePrincipalConfig | null = createServicePrincipalConfig(),
): RequestContext {
  if (!isValidServicePrincipal(principal)) {
    const error: Error & { status?: number } = new Error(
      "Backend service identity/authentication configuration is missing or invalid",
    );
    error.status = 503;
    throw error;
  }
  return ServicePrincipalContextSchema.parse(principal.context);
}

export function requireAdmin(ctx: RequestContext) {
  if (ctx.role !== "admin") {
    const err: any = new Error("Admin required");
    err.status = 403;
    throw err;
  }
}
