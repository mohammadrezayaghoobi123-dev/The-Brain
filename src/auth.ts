import { createHmac, timingSafeEqual } from "node:crypto";
import type { Request, RequestHandler } from "express";
import type { DB } from "./db.js";
import { isRequestRole } from "./context.js";
import type { RequestContext } from "./context.js";

export interface JwtClaims {
  sub: string;
  project_id: string;
  iss: string;
  aud: string | string[];
  exp: number;
  iat?: number;
  nbf?: number;
}

export interface AuthConfig {
  secret: string;
  issuer: string;
  audience: string;
  maxTokenLifetimeSeconds: number;
}

function unauthorized(): Error & { status: number } {
  return Object.assign(new Error("Unauthorized"), { status: 401 });
}

function decodeSegment(segment: string): any {
  try {
    return JSON.parse(Buffer.from(segment, "base64url").toString("utf8"));
  } catch {
    throw unauthorized();
  }
}

/** Verify a narrowly-scoped HS256 JWT. No caller-supplied identity headers are trusted. */
export function verifyAccessToken(token: string, config: AuthConfig, nowSeconds = Math.floor(Date.now() / 1000)): JwtClaims {
  if (!config.secret || Buffer.byteLength(config.secret, "utf8") < 32 || !config.issuer || !config.audience ||
      !Number.isInteger(config.maxTokenLifetimeSeconds) || config.maxTokenLifetimeSeconds < 60 || config.maxTokenLifetimeSeconds > 3600) {
    throw new Error("JWT authentication is not configured safely");
  }

  const parts = token.split(".");
  if (parts.length !== 3 || parts.some((part) => part.length === 0)) throw unauthorized();

  const header = decodeSegment(parts[0]);
  const claims = decodeSegment(parts[1]);
  if (!header || header.alg !== "HS256" || header.typ !== "JWT" || !claims || typeof claims !== "object") {
    throw unauthorized();
  }

  const expected = createHmac("sha256", config.secret).update(parts[0] + "." + parts[1]).digest();
  let supplied: Buffer;
  try {
    supplied = Buffer.from(parts[2], "base64url");
  } catch {
    throw unauthorized();
  }
  if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) throw unauthorized();

  const audienceMatches = claims.aud === config.audience ||
    (Array.isArray(claims.aud) && claims.aud.includes(config.audience));
  if (
    claims.iss !== config.issuer ||
    !audienceMatches ||
    typeof claims.sub !== "string" || claims.sub.length === 0 ||
    typeof claims.project_id !== "string" || claims.project_id.length === 0 ||
    !Number.isFinite(claims.exp) || claims.exp <= nowSeconds ||
    !Number.isFinite(claims.iat) || claims.iat > nowSeconds + 60 ||
    claims.exp <= claims.iat || claims.exp - claims.iat > config.maxTokenLifetimeSeconds ||
    (claims.nbf !== undefined && (!Number.isFinite(claims.nbf) || claims.nbf > nowSeconds || claims.nbf >= claims.exp))
  ) {
    throw unauthorized();
  }
  return claims as JwtClaims;
}

/** Resolve authority from SQLite, never from JWT role/org claims or HTTP headers. */
export function resolveRequestContext(db: DB, claims: JwtClaims): RequestContext {
  const user = db.prepare("SELECT id, orgId, role FROM users WHERE id = ?").get(claims.sub) as
    { id: string; orgId: string; role: string } | undefined;
  if (!user || !isRequestRole(user.role)) throw unauthorized();

  const project = db.prepare("SELECT id, orgId FROM projects WHERE id = ?").get(claims.project_id) as
    { id: string; orgId: string } | undefined;
  if (!project || project.orgId !== user.orgId) throw unauthorized();
  const membership = db.prepare(
    "SELECT status FROM project_memberships WHERE userId = ? AND projectId = ? AND orgId = ?"
  ).get(user.id, project.id, user.orgId) as { status: string } | undefined;
  if (!membership || membership.status !== "active") throw unauthorized();

  return {
    orgId: user.orgId,
    userId: user.id,
    role: user.role,
    projectId: project.id
  };
}

declare module "express-serve-static-core" {
  interface Request {
    brainContext?: RequestContext;
  }
}

export function createAuthMiddleware(db: DB, config: AuthConfig): RequestHandler {
  return (req: Request, _res, next) => {
    try {
      const authorization = req.header("authorization") ?? "";
      const match = /^Bearer ([A-Za-z0-9._~-]+)$/.exec(authorization);
      if (!match) throw unauthorized();
      const claims = verifyAccessToken(match[1], config);
      req.brainContext = resolveRequestContext(db, claims);
      next();
    } catch (error) {
      next(error);
    }
  };
}
