import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { DB } from "./db.js";
import type { RequestContext } from "./context.js";

export interface ServicePrincipalProvisioningInput {
  orgId: string;
  orgName: string;
  userId: string;
  userEmail: string;
  projectId: string;
  projectName: string;
}

const provisioningSchema = z.object({
  orgId: z.string().trim().min(1).max(200),
  orgName: z.string().trim().min(1).max(200),
  userId: z.string().trim().min(1).max(200),
  userEmail: z.string().trim().email().max(320),
  projectId: z.string().trim().min(1).max(200),
  projectName: z.string().trim().min(1).max(200),
}).strict();

export function provisionServicePrincipal(
  db: DB,
  input: ServicePrincipalProvisioningInput,
): void {
  const values = provisioningSchema.parse(input);
  const provision = db.transaction(() => {
    let created = false;
    const org = db.prepare("SELECT id FROM orgs WHERE id = ?").get(values.orgId);
    if (!org) {
      db.prepare("INSERT INTO orgs (id, name) VALUES (?, ?)").run(values.orgId, values.orgName);
      created = true;
    }

    const user = db.prepare(
      "SELECT id, orgId, email, role FROM users WHERE id = ?",
    ).get(values.userId) as { id: string; orgId: string; email: string; role: string } | undefined;

    if (!user) {
      db.prepare(
        "INSERT INTO users (id, orgId, email, role) VALUES (?, ?, ?, 'service')",
      ).run(values.userId, values.orgId, values.userEmail);
      created = true;
    } else if (
      user.orgId !== values.orgId ||
      user.email.toLowerCase() !== values.userEmail.toLowerCase() ||
      user.role !== "service"
    ) {
      throw new Error("Existing service-user identity conflicts with provisioning input; no records were changed");
    }

    const project = db.prepare(
      "SELECT id, orgId FROM projects WHERE id = ?",
    ).get(values.projectId) as { id: string; orgId: string } | undefined;

    if (!project) {
      db.prepare(
        "INSERT INTO projects (id, orgId, name) VALUES (?, ?, ?)",
      ).run(values.projectId, values.orgId, values.projectName);
      created = true;
    } else if (project.orgId !== values.orgId) {
      throw new Error("Existing project belongs to a different organization; no records were changed");
    }

    const result = validateServicePrincipal(db, {
      orgId: values.orgId,
      userId: values.userId,
      projectId: values.projectId,
      role: "service",
    });
    if (result.ok === false) throw new Error(result.message);
    if (created) {
      const createdAt = new Date().toISOString();
      db.prepare("INSERT INTO audit (id, orgId, projectId, userId, action, metaJson, createdAt) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .run(randomUUID(), values.orgId, values.projectId, values.userId, "service_principal.provisioned", JSON.stringify({ userId: values.userId, projectId: values.projectId }), createdAt);
    }
  });

  provision.immediate();
}

export function validateServicePrincipal(
  db: DB,
  context: RequestContext,
): { ok: true } | { ok: false; message: string } {
  const org = db.prepare("SELECT id FROM orgs WHERE id = ?").get(context.orgId);
  if (!org) return { ok: false, message: "Configured service organization does not exist" };

  const user = db.prepare(
    "SELECT orgId, role FROM users WHERE id = ?",
  ).get(context.userId) as { orgId: string; role: string } | undefined;
  if (!user) return { ok: false, message: "Configured service user does not exist" };
  if (user.orgId !== context.orgId || user.role !== "service") {
    return { ok: false, message: "Configured service user is not a service principal in the configured organization" };
  }

  const project = db.prepare(
    "SELECT orgId FROM projects WHERE id = ?",
  ).get(context.projectId) as { orgId: string } | undefined;
  if (!project || project.orgId !== context.orgId) {
    return { ok: false, message: "Configured service project does not exist in the configured organization" };
  }

  return { ok: true };
}

export function provisionLocalDevelopmentContext(db: DB): void {
  const provision = db.transaction(() => {
    const org = db.prepare("SELECT id FROM orgs WHERE id = 'org-001'").get();
    if (!org) db.prepare("INSERT INTO orgs (id, name) VALUES ('org-001', 'Local Development')").run();

    const user = db.prepare("SELECT id, orgId, role FROM users WHERE id = 'user-admin-001'").get() as
      { id: string; orgId: string; role: string } | undefined;
    if (!user) {
      db.prepare("INSERT INTO users (id, orgId, email, role) VALUES ('user-admin-001', 'org-001', 'local-admin@localhost.invalid', 'admin')").run();
    } else if (user.orgId !== "org-001" || user.role !== "admin") {
      throw new Error("Existing local development user conflicts with the local provisioner");
    }

    const project = db.prepare("SELECT id, orgId FROM projects WHERE id = 'proj-001'").get() as
      { id: string; orgId: string } | undefined;
    if (!project) {
      db.prepare("INSERT INTO projects (id, orgId, name) VALUES ('proj-001', 'org-001', 'Local Development')").run();
    } else if (project.orgId !== "org-001") {
      throw new Error("Existing local development project belongs to another organization");
    }
  });

  provision.immediate();
}
