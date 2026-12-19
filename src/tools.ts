import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { DB } from "./db.js";
import { requireAdmin, requireWrite } from "./context.js";
import type { RequestContext } from "./context.js";

export function createTools(db: DB) {
  const project_list = (ctx: RequestContext) => {
    return db.prepare(`
      SELECT p.id, p.name, p.createdAt FROM projects p
      JOIN project_memberships pm ON pm.projectId = p.id AND pm.orgId = p.orgId
        AND pm.userId = ? AND pm.status = 'active'
      WHERE p.orgId = ? ORDER BY p.createdAt DESC
    `).all(ctx.userId, ctx.orgId);
  };

  const project_create = (ctx: RequestContext, input: unknown) => {
    requireAdmin(ctx);
    const schema = z.object({
      name: z.string().min(1),
      description: z.string().optional()
    });
    const { name, description } = schema.parse(input);
    const id = randomUUID();
    const createProject = db.transaction(() => {
      db.prepare(`INSERT INTO projects (id, orgId, name, description) VALUES (?, ?, ?, ?)`)
        .run(id, ctx.orgId, name, description ?? null);
      db.prepare(`INSERT INTO project_memberships (userId, projectId, orgId, status) VALUES (?, ?, ?, 'active')`)
        .run(ctx.userId, id, ctx.orgId);
    });
    createProject();
    return { id, name };
  };

  const project_member_grant = (ctx: RequestContext, input: unknown) => {
    requireAdmin(ctx);
    const schema = z.object({ userId: z.string().trim().min(1).max(128) }).strict();
    const { userId } = schema.parse(input);
    const grant = db.transaction(() => {
      const target = db.prepare("SELECT id FROM users WHERE id = ? AND orgId = ?")
        .get(userId, ctx.orgId) as { id: string } | undefined;
      if (!target) {
        const err: any = new Error("User not found in this organization");
        err.status = 404;
        throw err;
      }
      db.prepare(`
        INSERT INTO project_memberships (userId, projectId, orgId, status, createdAt, revokedAt)
        VALUES (?, ?, ?, 'active', datetime('now'), NULL)
        ON CONFLICT(userId, projectId) DO UPDATE SET
          orgId = excluded.orgId,
          status = 'active',
          createdAt = datetime('now'),
          revokedAt = NULL
      `).run(userId, ctx.projectId, ctx.orgId);
      const auditId = randomUUID();
      db.prepare(`
        INSERT INTO audit (id, orgId, projectId, userId, action, metaJson)
        VALUES (?, ?, ?, ?, 'project.membership.granted', ?)
      `).run(auditId, ctx.orgId, ctx.projectId, ctx.userId,
        JSON.stringify({ targetUserId: userId, actorUserId: ctx.userId }));
      return { projectId: ctx.projectId, userId, status: "active", auditId };
    });
    return grant();
  };

  const project_member_revoke = (ctx: RequestContext, input: unknown) => {
    requireAdmin(ctx);
    const schema = z.object({ userId: z.string().trim().min(1).max(128) }).strict();
    const { userId } = schema.parse(input);
    const revoke = db.transaction(() => {
      const target = db.prepare("SELECT id, role FROM users WHERE id = ? AND orgId = ?")
        .get(userId, ctx.orgId) as { id: string; role: string } | undefined;
      if (!target) {
        const err: any = new Error("User not found in this organization");
        err.status = 404;
        throw err;
      }
      const membership = db.prepare(`
        SELECT status FROM project_memberships
        WHERE userId = ? AND projectId = ? AND orgId = ?
      `).get(userId, ctx.projectId, ctx.orgId) as { status: string } | undefined;
      if (!membership || membership.status !== "active") {
        return { projectId: ctx.projectId, userId, revoked: false };
      }
      if (target.role === "admin") {
        const admins = db.prepare(`
          SELECT COUNT(*) AS count
          FROM project_memberships pm
          JOIN users u ON u.id = pm.userId AND u.orgId = pm.orgId
          WHERE pm.projectId = ? AND pm.orgId = ? AND pm.status = 'active' AND u.role = 'admin'
        `).get(ctx.projectId, ctx.orgId) as { count: number };
        if (admins.count <= 1) {
          const err: any = new Error("Cannot revoke the last active project administrator");
          err.status = 409;
          throw err;
        }
      }
      db.prepare(`
        UPDATE project_memberships
        SET status = 'revoked', revokedAt = datetime('now')
        WHERE userId = ? AND projectId = ? AND orgId = ? AND status = 'active'
      `).run(userId, ctx.projectId, ctx.orgId);
      const auditId = randomUUID();
      db.prepare(`
        INSERT INTO audit (id, orgId, projectId, userId, action, metaJson)
        VALUES (?, ?, ?, ?, 'project.membership.revoked', ?)
      `).run(auditId, ctx.orgId, ctx.projectId, ctx.userId,
        JSON.stringify({ targetUserId: userId, actorUserId: ctx.userId }));
      return { projectId: ctx.projectId, userId, revoked: true, auditId };
    });
    return revoke();
  };

  const memory_store = (ctx: RequestContext, input: unknown) => {
    requireWrite(ctx);
    const schema = z.object({
      type: z.string().min(1),
      content: z.string().min(1),
      tags: z.array(z.string()).optional().default([])
    });
    const { type, content, tags } = schema.parse(input);
    const id = randomUUID();
    db.prepare(`INSERT INTO memories (id, orgId, projectId, userId, type, content, tags) VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(id, ctx.orgId, ctx.projectId, ctx.userId, type, content, JSON.stringify(tags));
    return { id };
  };

  const memory_search = (ctx: RequestContext, input: unknown) => {
    const schema = z.object({
      query: z.string().min(1),
      type: z.string().optional(),
      limit: z.number().int().min(1).max(50).optional().default(10)
    });
    const { query, type, limit } = schema.parse(input);

    let sql = `
      SELECT id, type, content, tags, createdAt
      FROM memories
      WHERE orgId = ? AND projectId = ?
        AND (content LIKE ? OR type LIKE ?)
    `;
    const params: any[] = [ctx.orgId, ctx.projectId, `%${query}%`, `%${query}%`];

    if (type) {
      sql += ` AND type = ?`;
      params.push(type);
    }

    sql += ` ORDER BY createdAt DESC LIMIT ?`;
    params.push(limit);

    return db.prepare(sql).all(...params);
  };

  const memory_recent = (ctx: RequestContext, input: unknown) => {
    const schema = z.object({
      limit: z.number().int().min(1).max(50).optional().default(10)
    });
    const { limit } = schema.parse(input);
    return db.prepare(`
      SELECT id, type, content, tags, createdAt
      FROM memories
      WHERE orgId = ? AND projectId = ?
      ORDER BY createdAt DESC
      LIMIT ?
    `).all(ctx.orgId, ctx.projectId, limit);
  };

  const audit_log = (ctx: RequestContext, input: unknown) => {
    requireWrite(ctx);
    const schema = z.object({
      action: z.string().min(1),
      meta: z.record(z.any()).optional().default({})
    });
    const { action, meta } = schema.parse(input);
    const id = randomUUID();
    db.prepare(`INSERT INTO audit (id, orgId, projectId, userId, action, metaJson) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(id, ctx.orgId, ctx.projectId, ctx.userId, action, JSON.stringify(meta));
    return { id };
  };

  const audit_list = (ctx: RequestContext, input: unknown) => {
    const schema = z.object({
      limit: z.number().int().min(1).max(200).optional().default(50)
    });
    const { limit } = schema.parse(input);
    return db.prepare(`
      SELECT id, action, metaJson, userId, createdAt
      FROM audit
      WHERE orgId = ? AND projectId = ?
      ORDER BY createdAt DESC
      LIMIT ?
    `).all(ctx.orgId, ctx.projectId, limit);
  };

  const memory_stats = (ctx: RequestContext) => {
    const byType = db.prepare(`
      SELECT type, COUNT(*) as count, MAX(createdAt) as last_entry
      FROM memories
      WHERE orgId = ? AND projectId = ?
      GROUP BY type
      ORDER BY count DESC
    `).all(ctx.orgId, ctx.projectId) as { type: string; count: number; last_entry: string }[];

    const totalResult = db.prepare(`
      SELECT COUNT(*) as total
      FROM memories
      WHERE orgId = ? AND projectId = ?
    `).get(ctx.orgId, ctx.projectId) as { total: number };

    return {
      total: totalResult.total,
      by_type: byType
    };
  };

  return {
    project_list,
    project_create,
    project_member_grant,
    project_member_revoke,
    memory_store,
    memory_search,
    memory_recent,
    memory_stats,
    audit_log,
    audit_list
  };
}
