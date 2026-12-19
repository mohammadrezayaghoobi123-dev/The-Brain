import type { Request } from "express";
import { z } from "zod";

export const RequestContextSchema = z.object({
  orgId: z.string().min(1),
  userId: z.string().min(1),
  role: z.enum(["admin", "user", "viewer"]),
  projectId: z.string().min(1)
});

export type RequestContext = z.infer<typeof RequestContextSchema>;

/** Context is attached only by the verified bearer-token middleware. */
export function getCtx(req: Request): RequestContext {
  if (!req.brainContext) {
    const err: any = new Error("Unauthorized");
    err.status = 401;
    throw err;
  }
  return RequestContextSchema.parse(req.brainContext);
}

export function requireAdmin(ctx: RequestContext) {
  if (ctx.role !== "admin") {
    const err: any = new Error("Admin required");
    err.status = 403;
    throw err;
  }
}

/** Mutating memory and audit operations are unavailable to read-only viewers. */
export function requireWrite(ctx: RequestContext) {
  if (ctx.role === "viewer") {
    const err: any = new Error("Write access required");
    err.status = 403;
    throw err;
  }
}

export function isRequestRole(role: string): role is RequestContext["role"] {
  return role === "admin" || role === "user" || role === "viewer";
}
