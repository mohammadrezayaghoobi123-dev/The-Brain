import type { DB } from "./db.js";
import { isRequestRole } from "./context.js";
import type { RequestContext } from "./context.js";

export interface StdioEnvironment {
  BRAIN_STDIO_ENABLED?: string;
  BRAIN_STDIO_USER_ID?: string;
  BRAIN_STDIO_PROJECT_ID?: string;
}

/** STDIO is a local process boundary, not an authenticated remote transport. */
export function resolveStdioContext(db: DB, env: StdioEnvironment): RequestContext {
  if (env.BRAIN_STDIO_ENABLED !== "true") {
    throw new Error("STDIO is disabled; set BRAIN_STDIO_ENABLED=true only for a trusted local client");
  }
  const userId = env.BRAIN_STDIO_USER_ID?.trim();
  const projectId = env.BRAIN_STDIO_PROJECT_ID?.trim();
  if (!userId || !projectId) throw new Error("BRAIN_STDIO_USER_ID and BRAIN_STDIO_PROJECT_ID are required");

  const user = db.prepare("SELECT id, orgId, role FROM users WHERE id = ?").get(userId) as
    { id: string; orgId: string; role: string } | undefined;
  if (!user) throw new Error("Configured STDIO user does not exist");
  if (!isRequestRole(user.role)) throw new Error("Configured STDIO user has an unsupported role");

  const project = db.prepare("SELECT id, orgId FROM projects WHERE id = ?").get(projectId) as
    { id: string; orgId: string } | undefined;
  if (!project || project.orgId !== user.orgId) throw new Error("Configured STDIO project is not in the user's organization");
  const membership = db.prepare(
    "SELECT status FROM project_memberships WHERE userId = ? AND projectId = ? AND orgId = ?"
  ).get(user.id, project.id, user.orgId) as { status: string } | undefined;
  if (!membership || membership.status !== "active") throw new Error("Configured STDIO identity has no active project membership");

  return { orgId: user.orgId, userId: user.id, role: user.role, projectId: project.id };
}
