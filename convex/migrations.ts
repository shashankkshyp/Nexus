import { v } from "convex/values";
import { internalMutation, mutation, query, type MutationCtx } from "./_generated/server";
import { internal } from "./_generated/api";
import type { Doc } from "./_generated/dataModel";
import {
  clampBatchSize,
  computeProjectExportModePatch,
  getIncompleteRequiredMigrations,
  planMigrationBatch,
  validateMigrationRegistry,
  type MigrationMeta,
} from "./migrationUtils";

const validateInternalKey = (key: string) => {
  const internalKey = process.env.NEXUS_CONVEX_INTERNAL_KEY;
  if (!internalKey) {
    throw new Error("NEXUS_CONVEX_INTERNAL_KEY is not configured");
  }
  if (key !== internalKey) {
    throw new Error("Invalid internal key");
  }
};

export interface MigrationDefinition extends MigrationMeta {
  table: "projects";
  transform: (record: Doc<"projects">) => Record<string, unknown> | null;
}

/**
 * Ordered registry of repository-owned Convex migrations.
 * Always append new migrations with a strictly higher `order` and unique `id`.
 */
export const MIGRATIONS: readonly MigrationDefinition[] = [
  {
    id: "0001_backfill_project_export_mode",
    order: 1,
    description:
      "Backfill exportMode='create' on projects exported before exportMode existed.",
    required: false,
    table: "projects",
    transform: (project) => computeProjectExportModePatch(project),
  },
];

validateMigrationRegistry(MIGRATIONS);

function getMigrationOrThrow(migrationId: string): MigrationDefinition {
  const def = MIGRATIONS.find((item) => item.id === migrationId);
  if (!def) {
    throw new Error(`Unknown migration: ${migrationId}`);
  }
  return def;
}

async function getOrCreateMigrationRecord(
  ctx: MutationCtx,
  def: MigrationDefinition,
  options: { dryRun: boolean; batchSize: number; reset?: boolean },
  now: number,
) {
  const existing = await ctx.db
    .query("migrations")
    .withIndex("by_migration_id", (q) => q.eq("migrationId", def.id))
    .first();

  if (!existing) {
    const id = await ctx.db.insert("migrations", {
      migrationId: def.id,
      order: def.order,
      description: def.description,
      required: def.required,
      dryRun: options.dryRun,
      status: "pending",
      cursor: undefined,
      processedCount: 0,
      updatedCount: 0,
      skippedCount: 0,
      failedCount: 0,
      batchSize: options.batchSize,
      batchesCompleted: 0,
      attempts: 0,
      lastError: undefined,
      startedAt: undefined,
      completedAt: undefined,
      updatedAt: now,
    });
    return (await ctx.db.get("migrations", id))!;
  }

  if (options.reset || existing.dryRun !== options.dryRun) {
    await ctx.db.patch("migrations", existing._id, {
      description: def.description,
      required: def.required,
      dryRun: options.dryRun,
      status: "pending",
      cursor: undefined,
      processedCount: 0,
      updatedCount: 0,
      skippedCount: 0,
      failedCount: 0,
      batchSize: options.batchSize,
      batchesCompleted: 0,
      lastError: undefined,
      startedAt: undefined,
      completedAt: undefined,
      updatedAt: now,
    });
    return (await ctx.db.get("migrations", existing._id))!;
  }

  return existing;
}

async function executeBatch(
  ctx: MutationCtx,
  args: {
    migrationId: string;
    dryRun?: boolean;
    batchSize?: number;
    autoSchedule?: boolean;
    reset?: boolean;
  },
) {
  const def = getMigrationOrThrow(args.migrationId);
  const now = Date.now();
  const batchSize = clampBatchSize(args.batchSize);
  const dryRun = args.dryRun ?? false;
  const autoSchedule = args.autoSchedule ?? true;

  const state = await getOrCreateMigrationRecord(
    ctx,
    def,
    { dryRun, batchSize, reset: args.reset },
    now,
  );

  if (state.status === "completed" && !args.reset) {
    return {
      migrationId: def.id,
      status: state.status,
      dryRun: state.dryRun,
      isDone: true,
      processedCount: state.processedCount,
      updatedCount: state.updatedCount,
      skippedCount: state.skippedCount,
      failedCount: state.failedCount,
      batchesCompleted: state.batchesCompleted,
      cursor: state.cursor,
    };
  }

  const startCursor = state.cursor ?? null;

  try {
    const page = await ctx.db
      .query(def.table)
      .order("asc")
      .paginate({ numItems: batchSize, cursor: startCursor });

    const plan = planMigrationBatch(page.page, def.transform, state.dryRun);

    if (!state.dryRun) {
      for (const item of plan.patches) {
        await ctx.db.patch(def.table, item.id as Doc<"projects">["_id"], item.patch);
      }
    }

    for (const log of plan.logs) {
      await ctx.db.insert("migrationLogs", {
        migrationId: def.id,
        level: log.level,
        dryRun: log.dryRun,
        message: log.message,
        recordId: log.recordId,
        createdAt: now,
      });
    }

    const hasErrors = plan.failedCount > 0;
    const processedCount = state.processedCount + plan.processedCount;
    const updatedCount = state.updatedCount + plan.updatedCount;
    const skippedCount = state.skippedCount + plan.skippedCount;
    const failedCount = state.failedCount + plan.failedCount;
    const batchesCompleted = state.batchesCompleted + 1;
    const nextCursor = page.isDone ? undefined : page.continueCursor;
    const nextStatus = hasErrors
      ? "failed"
      : page.isDone
        ? "completed"
        : "running";

    await ctx.db.patch("migrations", state._id, {
      status: nextStatus,
      cursor: hasErrors ? state.cursor : nextCursor,
      processedCount,
      updatedCount,
      skippedCount,
      failedCount,
      batchSize,
      batchesCompleted,
      attempts: state.attempts + 1,
      lastError: hasErrors
        ? `${plan.failedCount} record(s) failed in batch ${batchesCompleted}`
        : undefined,
      startedAt: state.startedAt ?? now,
      completedAt: nextStatus === "completed" ? now : undefined,
      updatedAt: now,
    });

    if (nextStatus === "running" && autoSchedule && nextCursor !== undefined) {
      await ctx.scheduler.runAfter(0, internal.migrations.runBatch, {
        migrationId: def.id,
        dryRun: state.dryRun,
        batchSize,
        autoSchedule: true,
      });
    }

    return {
      migrationId: def.id,
      status: nextStatus,
      dryRun: state.dryRun,
      isDone: nextStatus === "completed",
      processedCount,
      updatedCount,
      skippedCount,
      failedCount,
      batchesCompleted,
      cursor: hasErrors ? state.cursor : nextCursor,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await ctx.db.patch("migrations", state._id, {
      status: "failed",
      attempts: state.attempts + 1,
      failedCount: state.failedCount + 1,
      lastError: message,
      startedAt: state.startedAt ?? now,
      updatedAt: now,
    });
    await ctx.db.insert("migrationLogs", {
      migrationId: def.id,
      level: "error",
      dryRun: state.dryRun,
      message,
      createdAt: now,
    });
    return {
      migrationId: def.id,
      status: "failed" as const,
      dryRun: state.dryRun,
      isDone: false,
      processedCount: state.processedCount,
      updatedCount: state.updatedCount,
      skippedCount: state.skippedCount,
      failedCount: state.failedCount + 1,
      batchesCompleted: state.batchesCompleted,
      cursor: state.cursor,
      error: message,
    };
  }
}

/**
 * Internal scheduler target for processing the next migration batch.
 */
export const runBatch = internalMutation({
  args: {
    migrationId: v.string(),
    dryRun: v.optional(v.boolean()),
    batchSize: v.optional(v.number()),
    autoSchedule: v.optional(v.boolean()),
    reset: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    return await executeBatch(ctx, args);
  },
});

/**
 * Operator entry point (gated by NEXUS_CONVEX_INTERNAL_KEY) to start, resume,
 * replay, or dry-run a registered migration.
 */
export const runMigration = mutation({
  args: {
    internalKey: v.string(),
    migrationId: v.string(),
    dryRun: v.optional(v.boolean()),
    batchSize: v.optional(v.number()),
    autoSchedule: v.optional(v.boolean()),
    reset: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    validateInternalKey(args.internalKey);
    return await executeBatch(ctx, {
      migrationId: args.migrationId,
      dryRun: args.dryRun,
      batchSize: args.batchSize,
      autoSchedule: args.autoSchedule,
      reset: args.reset,
    });
  },
});

/**
 * Returns ordered migration state and any incomplete required migrations.
 * Safe for internal readiness checks and deployment verification.
 */
export const getMigrationStatus = query({
  args: {
    internalKey: v.string(),
  },
  handler: async (ctx, args) => {
    validateInternalKey(args.internalKey);
    const records = await ctx.db
      .query("migrations")
      .withIndex("by_order")
      .order("asc")
      .collect();

    const incompleteRequired = getIncompleteRequiredMigrations(MIGRATIONS, records);
    return {
      ready: incompleteRequired.length === 0,
      incompleteRequired,
      migrations: MIGRATIONS.map((def) => ({
        migrationId: def.id,
        order: def.order,
        description: def.description,
        required: def.required,
        state: records.find((record) => record.migrationId === def.id) ?? null,
      })),
    };
  },
});

/**
 * Returns recent dry-run and failure logs for a migration (bounded).
 */
export const getMigrationLogs = query({
  args: {
    internalKey: v.string(),
    migrationId: v.string(),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    validateInternalKey(args.internalKey);
    const limit = Math.max(1, Math.min(200, Math.floor(args.limit ?? 50)));
    return await ctx.db
      .query("migrationLogs")
      .withIndex("by_migration_id", (q) => q.eq("migrationId", args.migrationId))
      .order("desc")
      .take(limit);
  },
});
