import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { DB } from "./db.js";
import type { RequestContext } from "./context.js";

export const MEMORY_TYPES = [
  "decision", "fix", "learning", "pattern", "preference",
  "config", "error", "context", "conversation",
] as const;

export const MEMORY_SOURCE_TOOLS = [
  "claude-code", "codex", "cursor", "api", "manual", "auto-memory",
] as const;

type MemoryType = (typeof MEMORY_TYPES)[number];
type MemorySource = {
  tool: (typeof MEMORY_SOURCE_TOOLS)[number];
  session_id?: string;
  project?: string;
  file?: string;
  user_id?: string;
};

export interface BrainEntry {
  id: string;
  type: MemoryType;
  content: string;
  summary?: string;
  tags: string[];
  source: MemorySource;
  timestamp: string;
  metadata?: Record<string, unknown>;
}

export interface CreateBrainEntryResult {
  entry: BrainEntry;
  status: 200 | 201;
  replayed: boolean;
}

class RouteError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "RouteError";
  }
}

const sourceSchema = z.object({
  tool: z.enum(MEMORY_SOURCE_TOOLS),
  session_id: z.string().max(1000).optional(),
  project: z.string().max(1000).optional(),
  file: z.string().max(2000).optional(),
  user_id: z.string().max(200).optional(),
}).strict();

const brainEntryInputSchema = z.object({
  type: z.enum(MEMORY_TYPES),
  content: z.string().min(1).max(10_000),
  summary: z.string().max(200).optional(),
  tags: z.array(z.string().trim().min(1).max(64)).min(1).max(10),
  source: sourceSchema,
  metadata: z.record(z.string(), z.unknown()).optional(),
}).strict();

function canonicalJson(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).filter((key) => record[key] !== undefined).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function requestHash(value: unknown): string {
  return createHash("sha256")
    .update("brain-entry-request-v1\n")
    .update(canonicalJson(value))
    .digest("hex");
}

function validateIdempotencyKey(key: string | undefined): void {
  if (key !== undefined && !/^[\x21-\x7E]{1,255}$/.test(key)) {
    throw new RouteError(400, "INVALID_IDEMPOTENCY_KEY", "Idempotency-Key must contain 1-255 printable ASCII characters");
  }
}

function toIsoTimestamp(value: string): string {
  const normalized = value.includes("T") ? value : `${value.replace(" ", "T")}Z`;
  const parsed = new Date(normalized);
  if (!Number.isFinite(parsed.getTime())) {
    throw new Error("Stored memory timestamp is invalid");
  }
  return parsed.toISOString();
}

function entryFromRow(row: Record<string, unknown>): BrainEntry {
  const tags = JSON.parse(String(row.tags ?? "[]")) as string[];
  const legacySource = row.sourceJson == null;
  const source = legacySource
    ? { tool: "api" as const }
    : JSON.parse(String(row.sourceJson)) as MemorySource;
  const storedMetadata = row.metadataJson == null
    ? undefined
    : JSON.parse(String(row.metadataJson)) as Record<string, unknown>;
  const metadata = legacySource
    ? { ...(storedMetadata ?? {}), legacyProvenanceUnknown: true }
    : storedMetadata;

  return {
    id: String(row.id),
    type: String(row.type) as MemoryType,
    content: String(row.content),
    ...(row.summary == null ? {} : { summary: String(row.summary) }),
    tags,
    source,
    timestamp: toIsoTimestamp(String(row.createdAt)),
    ...(metadata === undefined ? {} : { metadata }),
  };
}

function verifiedReceiptEntry(
  db: DB,
  ctx: RequestContext,
  receipt: { requestHash: string; responseStatus: 200 | 201; responseJson: string },
): BrainEntry {
  let receiptEntry: unknown;
  try {
    receiptEntry = JSON.parse(receipt.responseJson);
  } catch {
    throw new RouteError(409, "IDEMPOTENCY_RECEIPT_CORRUPT", "The stored idempotency receipt is malformed");
  }
  if (
    typeof receiptEntry !== "object" ||
    receiptEntry === null ||
    Array.isArray(receiptEntry) ||
    typeof (receiptEntry as { id?: unknown }).id !== "string" ||
    !(receiptEntry as { id: string }).id
  ) {
    throw new RouteError(409, "IDEMPOTENCY_RECEIPT_CORRUPT", "The stored idempotency receipt has an invalid entry");
  }

  const persisted = db.prepare(`
    SELECT id, type, content, tags, createdAt, summary, sourceJson, metadataJson, deletedAt
    FROM memories
    WHERE id = ? AND orgId = ? AND projectId = ?
  `).get(
    (receiptEntry as { id: string }).id,
    ctx.orgId,
    ctx.projectId,
  ) as Record<string, unknown> | undefined;

  if (!persisted) {
    throw new RouteError(
      409,
      "IDEMPOTENCY_RESULT_UNAVAILABLE",
      "The original idempotent result is no longer available",
    );
  }
  if (persisted.deletedAt !== null) {
    throw new RouteError(
      409,
      "IDEMPOTENCY_RESULT_TOMBSTONED",
      "The original idempotent result was deleted and cannot be reconciled as an active save",
    );
  }

  let persistedEntry: BrainEntry;
  try {
    persistedEntry = entryFromRow(persisted);
  } catch {
    throw new RouteError(409, "IDEMPOTENCY_RECEIPT_CORRUPT", "The persisted memory record cannot be verified");
  }

  if (canonicalJson(persistedEntry) !== canonicalJson(receiptEntry)) {
    throw new RouteError(
      409,
      "IDEMPOTENCY_RECEIPT_CORRUPT",
      "The stored idempotency receipt does not match the persisted memory record",
    );
  }

  const { id: _id, timestamp: _timestamp, ...requestPayload } = persistedEntry;
  if (requestHash(requestPayload) !== receipt.requestHash) {
    throw new RouteError(
      409,
      "IDEMPOTENCY_RECEIPT_CORRUPT",
      "The stored idempotency receipt request hash does not match the persisted memory record",
    );
  }

  return persistedEntry;
}

function storageSize(db: DB): string {
  const databasePath = db.name;
  if (!databasePath || databasePath === ":memory:") return "0 B";

  let bytes = 0;
  for (const candidate of [databasePath, `${databasePath}-wal`]) {
    try {
      bytes += fs.statSync(candidate).size;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }

  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let size = bytes / 1024;
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024;
    unit += 1;
  }
  return `${size.toFixed(1)} ${units[unit]}`;
}

function likePattern(value: string): string {
  return `%${value.replace(/[\\%_]/g, "\\$&")}%`;
}

function activeMemoryPredicate(): string {
  return "deletedAt IS NULL";
}

export function createTools(db: DB) {
  const project_list = (ctx: RequestContext) => {
    const sql = ctx.role === "admin"
      ? "SELECT id, name, createdAt FROM projects WHERE orgId = ? ORDER BY createdAt DESC"
      : "SELECT id, name, createdAt FROM projects WHERE orgId = ? AND id = ? ORDER BY createdAt DESC";
    return ctx.role === "admin"
      ? db.prepare(sql).all(ctx.orgId)
      : db.prepare(sql).all(ctx.orgId, ctx.projectId);
  };

  const project_create = (ctx: RequestContext, input: unknown) => {
    if (ctx.role !== "admin") {
      throw new RouteError(403, "FORBIDDEN", "Admin role required to create projects");
    }
    const schema = z.object({
      name: z.string().min(1),
      description: z.string().optional()
    });
    const { name, description } = schema.parse(input);
    const id = randomUUID();
    db.prepare(`INSERT INTO projects (id, orgId, name, description) VALUES (?, ?, ?, ?)`)
      .run(id, ctx.orgId, name, description ?? null);
    return { id, name };
  };

  const memory_store = (ctx: RequestContext, input: unknown) => {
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

  const brain_entry_create = (
    ctx: RequestContext,
    input: unknown,
    idempotencyKey?: string,
  ): CreateBrainEntryResult => {
    const parsed = brainEntryInputSchema.parse(input);
    validateIdempotencyKey(idempotencyKey);
    const hash = requestHash(parsed);
    const operation = "brain.entries.create";

    const create = db.transaction((): CreateBrainEntryResult => {
      if (idempotencyKey !== undefined) {
        const terminalized = db.prepare(`
          SELECT id FROM operation_fences
          WHERE orgId = ? AND projectId = ? AND operation = ? AND idempotencyKey = ?
        `).get(ctx.orgId, ctx.projectId, operation, idempotencyKey);
        if (terminalized) {
          throw new RouteError(
            409,
            "IDEMPOTENCY_OPERATION_TERMINALIZED",
            "This operation ID was terminalized and cannot be committed",
          );
        }
        const existing = db.prepare(`
          SELECT requestHash, responseStatus, responseJson
          FROM idempotency_records
          WHERE orgId = ? AND projectId = ? AND operation = ? AND idempotencyKey = ?
        `).get(ctx.orgId, ctx.projectId, operation, idempotencyKey) as {
          requestHash: string;
          responseStatus: 200 | 201;
          responseJson: string;
        } | undefined;

        if (existing) {
          if (existing.requestHash !== hash) {
            throw new RouteError(409, "IDEMPOTENCY_KEY_REUSED", "Idempotency-Key was already used with a different request");
          }
          const replayEntry = verifiedReceiptEntry(db, ctx, existing);

          return {
            entry: replayEntry,
            status: existing.responseStatus,
            replayed: true,
          };
        }
      }

      const id = randomUUID();
      const timestamp = new Date().toISOString();
      const entry: BrainEntry = {
        id,
        type: parsed.type,
        content: parsed.content,
        ...(parsed.summary === undefined ? {} : { summary: parsed.summary }),
        tags: parsed.tags,
        source: parsed.source as MemorySource,
        timestamp,
        ...(parsed.metadata === undefined ? {} : { metadata: parsed.metadata }),
      };

      db.prepare(`
        INSERT INTO memories
          (id, orgId, projectId, userId, type, content, tags, createdAt, summary, sourceJson, metadataJson)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        id,
        ctx.orgId,
        ctx.projectId,
        ctx.userId,
        parsed.type,
        parsed.content,
        JSON.stringify(parsed.tags),
        timestamp,
        parsed.summary ?? null,
        JSON.stringify(parsed.source),
        parsed.metadata === undefined ? null : JSON.stringify(parsed.metadata),
      );

      if (idempotencyKey !== undefined) {
        db.prepare(`
          INSERT INTO idempotency_records
            (id, orgId, projectId, operation, idempotencyKey, requestHash, responseStatus, responseJson, createdAt)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          randomUUID(),
          ctx.orgId,
          ctx.projectId,
          operation,
          idempotencyKey,
          hash,
          201,
          JSON.stringify(entry),
          timestamp,
        );
      }

      return { entry, status: 201, replayed: false };
    });

    return create.immediate();
  };

  const brain_operation_resolve = (ctx: RequestContext, input: unknown) => {
    const schema = z.object({
      operationId: z.string().min(1).max(255).regex(/^[\x21-\x7E]+$/),
    }).strict();
    const { operationId } = schema.parse(input);

    const receipt = db.prepare(`
      SELECT requestHash, responseStatus, responseJson
      FROM idempotency_records
      WHERE orgId = ? AND projectId = ? AND operation = ? AND idempotencyKey = ?
    `).get(ctx.orgId, ctx.projectId, "brain.entries.create", operationId) as {
      requestHash: string;
      responseStatus: 200 | 201;
      responseJson: string;
    } | undefined;

    if (!receipt) return { found: false as const };

    const entry = verifiedReceiptEntry(db, ctx, receipt);

    return {
      found: true as const,
      entry,
      status: receipt.responseStatus,
    };
  };


  const brain_operation_terminalize = (ctx: RequestContext, input: unknown) => {
    const schema = z.object({
      operationId: z.string().min(1).max(255).regex(/^[\x21-\x7E]+$/),
    }).strict();
    const { operationId } = schema.parse(input);
    const operation = "brain.entries.create";

    const terminalize = db.transaction(() => {
      const receipt = db.prepare(`
        SELECT requestHash, responseStatus, responseJson
        FROM idempotency_records
        WHERE orgId = ? AND projectId = ? AND operation = ? AND idempotencyKey = ?
      `).get(ctx.orgId, ctx.projectId, operation, operationId) as {
        requestHash: string;
        responseStatus: 200 | 201;
        responseJson: string;
      } | undefined;

      const existingFence = db.prepare(`
        SELECT id, createdAt FROM operation_fences
        WHERE orgId = ? AND projectId = ? AND operation = ? AND idempotencyKey = ?
      `).get(ctx.orgId, ctx.projectId, operation, operationId) as {
        id: string;
        createdAt: string;
      } | undefined;

      if (receipt && existingFence) {
        throw new RouteError(
          409,
          "IDEMPOTENCY_FENCE_CONFLICT",
          "Both a committed receipt and a terminal fence exist for the same operation",
        );
      }

      if (receipt) {
        return {
          operationId,
          found: true as const,
          entry: verifiedReceiptEntry(db, ctx, receipt),
          status: receipt.responseStatus,
        };
      }

      if (existingFence) {
        return {
          operationId,
          found: false as const,
          terminalized: true as const,
          fenceId: existingFence.id,
          terminalizedAt: existingFence.createdAt,
        };
      }

      const fenceId = randomUUID();
      const terminalizedAt = new Date().toISOString();
      db.prepare(`
        INSERT INTO operation_fences (id, orgId, projectId, operation, idempotencyKey, createdAt)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(fenceId, ctx.orgId, ctx.projectId, operation, operationId, terminalizedAt);

      const operationIdHash = createHash("sha256").update(operationId, "utf8").digest("hex");
      db.prepare(`
        INSERT INTO audit (id, orgId, projectId, userId, action, metaJson, createdAt)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(
        randomUUID(),
        ctx.orgId,
        ctx.projectId,
        ctx.userId,
        "idempotency.operation_terminalized",
        JSON.stringify({ operation, operationIdHash, fenceId }),
        terminalizedAt,
      );

      return {
        operationId,
        found: false as const,
        terminalized: true as const,
        fenceId,
        terminalizedAt,
      };
    });

    return terminalize.immediate();
  };

  const brain_entry_search = (ctx: RequestContext, input: unknown) => {
    const schema = z.object({
      q: z.string().trim().min(1).max(500),
      mode: z.enum(["semantic", "keyword", "hybrid"]).optional().default("keyword"),
      type: z.enum(MEMORY_TYPES).optional(),
      tags: z.array(z.string().trim().min(1).max(64)).max(10).optional(),
      limit: z.number().int().min(1).max(50).optional().default(10),
    }).strict();
    const parsed = schema.parse(input);
    if (parsed.mode !== "keyword") {
      throw new RouteError(501, "UNSUPPORTED_SEARCH_MODE", `Search mode '${parsed.mode}' is not implemented; use keyword`);
    }

    const conditions = [
      "orgId = ?",
      "projectId = ?",
      activeMemoryPredicate(),
      `type IN (${MEMORY_TYPES.map(() => "?").join(",")})`,
      "(content LIKE ? ESCAPE '\\' OR COALESCE(summary, '') LIKE ? ESCAPE '\\')",
    ];
    const params: unknown[] = [
      ctx.orgId,
      ctx.projectId,
      ...MEMORY_TYPES,
      likePattern(parsed.q),
      likePattern(parsed.q),
    ];

    if (parsed.type) {
      conditions.push("type = ?");
      params.push(parsed.type);
    }
    for (const tag of parsed.tags ?? []) {
      conditions.push("EXISTS (SELECT 1 FROM json_each(memories.tags) WHERE json_each.value = ?)");
      params.push(tag);
    }

    const where = conditions.join(" AND ");
    const total = (db.prepare(`SELECT COUNT(*) AS total FROM memories WHERE ${where}`).get(...params) as { total: number }).total;
    const rows = db.prepare(`
      SELECT id, type, content, summary, tags, sourceJson, metadataJson, createdAt
      FROM memories
      WHERE ${where}
      ORDER BY createdAt DESC, id DESC
      LIMIT ?
    `).all(...params, parsed.limit) as Array<Record<string, unknown>>;

    return {
      entries: rows.map(entryFromRow),
      total,
      query: parsed.q,
      mode: "keyword" as const,
    };
  };

  const brain_entry_recent = (ctx: RequestContext, input: unknown) => {
    const schema = z.object({
      limit: z.number().int().min(1).max(50).optional().default(10),
      type: z.enum(MEMORY_TYPES).optional(),
    }).strict();
    const parsed = schema.parse(input);
    let sql = `
      SELECT id, type, content, summary, tags, sourceJson, metadataJson, createdAt
      FROM memories
      WHERE orgId = ? AND projectId = ? AND ${activeMemoryPredicate()}
        AND type IN (${MEMORY_TYPES.map(() => "?").join(",")})
    `;
    const params: unknown[] = [ctx.orgId, ctx.projectId, ...MEMORY_TYPES];
    if (parsed.type) {
      sql += " AND type = ?";
      params.push(parsed.type);
    }
    sql += " ORDER BY createdAt DESC, id DESC LIMIT ?";
    params.push(parsed.limit);
    return (db.prepare(sql).all(...params) as Array<Record<string, unknown>>).map(entryFromRow);
  };

  const brain_entry_stats = (ctx: RequestContext) => {
    const rows = db.prepare(`
      SELECT type, sourceJson, COUNT(*) AS count, MAX(createdAt) AS last_entry
      FROM memories
      WHERE orgId = ? AND projectId = ? AND ${activeMemoryPredicate()}
        AND type IN (${MEMORY_TYPES.map(() => "?").join(",")})
      GROUP BY type, sourceJson
    `).all(ctx.orgId, ctx.projectId, ...MEMORY_TYPES) as Array<{
      type: string;
      sourceJson: string | null;
      count: number;
      last_entry: string;
    }>;

    const entriesByType: Record<string, number> = {};
    const entriesBySource: Record<string, number> = {};
    let lastUpdated: string | null = null;
    let totalEntries = 0;

    for (const row of rows) {
      entriesByType[row.type] = (entriesByType[row.type] ?? 0) + row.count;
      let sourceTool = "api";
      if (row.sourceJson) {
        sourceTool = String((JSON.parse(row.sourceJson) as { tool?: string }).tool ?? "api");
      }
      entriesBySource[sourceTool] = (entriesBySource[sourceTool] ?? 0) + row.count;
      totalEntries += row.count;
      const timestamp = toIsoTimestamp(row.last_entry);
      if (lastUpdated === null || timestamp > lastUpdated) lastUpdated = timestamp;
    }

    return {
      totalEntries,
      entriesByType,
      entriesBySource,
      lastUpdated,
      storageSize: storageSize(db),
    };
  };

  const brain_entry_delete = (ctx: RequestContext, id: string) => {
    if (typeof id !== "string" || id.length < 1 || id.length > 200) {
      throw new RouteError(400, "INVALID_ENTRY_ID", "Entry id is invalid");
    }

    const remove = db.transaction(() => {
      const row = db.prepare(`
        SELECT id, deletedAt FROM memories
        WHERE id = ? AND orgId = ? AND projectId = ?
      `).get(id, ctx.orgId, ctx.projectId) as { id: string; deletedAt: string | null } | undefined;

      if (!row) {
        throw new RouteError(404, "ENTRY_NOT_FOUND", "Entry not found");
      }
      if (row.deletedAt !== null) return { ok: true as const };

      const deletedAt = new Date().toISOString();
      db.prepare(`
        UPDATE memories SET deletedAt = ?, deletedBy = ?
        WHERE id = ? AND orgId = ? AND projectId = ? AND deletedAt IS NULL
      `).run(deletedAt, ctx.userId, id, ctx.orgId, ctx.projectId);

      db.prepare(`
        INSERT INTO audit (id, orgId, projectId, userId, action, metaJson, createdAt)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(
        randomUUID(),
        ctx.orgId,
        ctx.projectId,
        ctx.userId,
        "memory.deleted",
        JSON.stringify({ memoryId: id, deletedAt }),
        deletedAt,
      );

      return { ok: true as const };
    });

    return remove.immediate();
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
      WHERE orgId = ? AND projectId = ? AND ${activeMemoryPredicate()}
        AND (content LIKE ? OR type LIKE ?)
    `;
    const params: unknown[] = [ctx.orgId, ctx.projectId, `%${query}%`, `%${query}%`];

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
      WHERE orgId = ? AND projectId = ? AND ${activeMemoryPredicate()}
      ORDER BY createdAt DESC
      LIMIT ?
    `).all(ctx.orgId, ctx.projectId, limit);
  };

  const audit_log = (ctx: RequestContext, input: unknown) => {
    const schema = z.object({
      action: z.string().trim().min(1).max(128),
      meta: z.record(z.string(), z.unknown()).optional().default({})
    }).strict();
    const { action, meta } = schema.parse(input);
    const id = randomUUID();

    // Caller-reported activity is not a server-verified security event.
    // Keep its claimed action inside metadata and reserve the audit action
    // column for events emitted by trusted Backend code paths.
    const reported = {
      reportedAction: action,
      reportedMeta: meta,
    };
    db.prepare(`INSERT INTO audit (id, orgId, projectId, userId, action, metaJson) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(id, ctx.orgId, ctx.projectId, ctx.userId, "client.reported", JSON.stringify(reported));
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
      WHERE orgId = ? AND projectId = ? AND ${activeMemoryPredicate()}
      GROUP BY type
      ORDER BY count DESC
    `).all(ctx.orgId, ctx.projectId) as { type: string; count: number; last_entry: string }[];

    const totalResult = db.prepare(`
      SELECT COUNT(*) as total
      FROM memories
      WHERE orgId = ? AND projectId = ? AND ${activeMemoryPredicate()}
    `).get(ctx.orgId, ctx.projectId) as { total: number };

    return {
      total: totalResult.total,
      by_type: byType
    };
  };

  return {
    project_list,
    project_create,
    memory_store,
    memory_search,
    memory_recent,
    memory_stats,
    audit_log,
    audit_list,
    brain_entry_create,
    brain_operation_resolve,
    brain_operation_terminalize,
    brain_entry_search,
    brain_entry_recent,
    brain_entry_stats,
    brain_entry_delete,
  };
}
