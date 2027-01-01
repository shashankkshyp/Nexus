import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../convex/_generated/server", () => ({
  query: (config: unknown) => config,
  mutation: (config: unknown) => config,
  internalMutation: (config: unknown) => config,
}));

vi.mock("../../convex/_generated/api", () => ({
  internal: {
    migrations: {
      runBatch: "migrations:runBatch",
    },
  },
}));

import {
  clampBatchSize,
  computeProjectExportModePatch,
  getIncompleteRequiredMigrations,
  isMigrationComplete,
  planMigrationBatch,
  validateMigrationRegistry,
} from "../../convex/migrationUtils";
import {
  getMigrationLogs,
  getMigrationStatus,
  MIGRATIONS,
  runMigration,
} from "../../convex/migrations";

type Row = Record<string, unknown> & { _id: string };
type Handler = (ctx: unknown, args: Record<string, unknown>) => Promise<unknown>;

function makeContext(initialProjects: Row[]) {
  let nextId = 1;
  const tables: Record<string, Row[]> = {
    projects: initialProjects.map((row) => ({ ...row })),
    migrations: [],
    migrationLogs: [],
  };
  const scheduled: Array<{ delay: number; fn: string; args: Record<string, unknown> }> = [];
  const patches: Array<{ table: string; id: string; patch: Record<string, unknown> }> = [];

  const db = {
    get: async (table: string, id: string) =>
      tables[table]?.find((row) => row._id === id) ?? null,
    insert: async (table: string, value: Record<string, unknown>) => {
      const id = `${table}_${nextId++}`;
      tables[table].push({ _id: id, ...value });
      return id;
    },
    patch: async (table: string, id: string, value: Record<string, unknown>) => {
      patches.push({ table, id, patch: value });
      const row = tables[table]?.find((item) => item._id === id);
      if (!row) throw new Error(`Missing row ${table}:${id}`);
      Object.assign(row, value);
    },
    query: (table: string) => {
      let rows = [...(tables[table] ?? [])];
      const chain = {
        withIndex: (_index: string, filter?: (q: { eq: (k: string, val: unknown) => void }) => void) => {
          filter?.({
            eq: (key, val) => {
              rows = rows.filter((row) => row[key] === val);
            },
          });
          return chain;
        },
        order: (direction: "asc" | "desc") => {
          if (direction === "desc") rows.reverse();
          return chain;
        },
        first: async () => rows[0] ?? null,
        collect: async () => rows,
        take: async (count: number) => rows.slice(0, count),
        paginate: async ({ numItems, cursor }: { numItems: number; cursor: string | null }) => {
          const offset = cursor === null ? 0 : Number(cursor);
          const end = offset + numItems;
          return {
            page: rows.slice(offset, end),
            isDone: end >= rows.length,
            continueCursor: String(end),
          };
        },
      };
      return chain;
    },
  };

  const scheduler = {
    runAfter: async (delay: number, fn: string, args: Record<string, unknown>) => {
      scheduled.push({ delay, fn, args });
    },
  };

  return { ctx: { db, scheduler }, tables, scheduled, patches };
}

const handler = (fn: unknown) => (fn as { handler: Handler }).handler;

beforeEach(() => {
  vi.stubEnv("NEXUS_CONVEX_INTERNAL_KEY", "test-key");
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("migrationUtils", () => {
  it("validates strictly increasing unique migration orders and IDs", () => {
    expect(() =>
      validateMigrationRegistry([
        { id: "0001_a", order: 1, description: "a", required: false },
        { id: "0002_b", order: 2, description: "b", required: true },
      ]),
    ).not.toThrow();

    expect(() =>
      validateMigrationRegistry([
        { id: "0001_a", order: 1, description: "a", required: false },
        { id: "0001_a", order: 2, description: "dup", required: false },
      ]),
    ).toThrow(/Duplicate migration id/);

    expect(() =>
      validateMigrationRegistry([
        { id: "0001_a", order: 2, description: "a", required: false },
        { id: "0002_b", order: 2, description: "bad order", required: false },
      ]),
    ).toThrow(/invalid order/);
  });

  it("clamps batch sizes within safe bounds", () => {
    expect(clampBatchSize(undefined)).toBe(50);
    expect(clampBatchSize(0)).toBe(1);
    expect(clampBatchSize(-10)).toBe(1);
    expect(clampBatchSize(1000)).toBe(200);
    expect(clampBatchSize(25.9)).toBe(25);
  });

  it("detects incomplete required migrations and ignores completed dry-runs", () => {
    const defs = [
      { id: "0001_opt", order: 1, description: "optional", required: false },
      { id: "0002_req", order: 2, description: "required", required: true },
    ];
    const base = {
      order: 2,
      description: "required",
      required: true,
      processedCount: 1,
      updatedCount: 1,
      skippedCount: 0,
      failedCount: 0,
      batchSize: 50,
      batchesCompleted: 1,
      attempts: 1,
      updatedAt: 1,
    };

    expect(getIncompleteRequiredMigrations(defs, [])).toEqual(["0002_req"]);
    expect(
      getIncompleteRequiredMigrations(defs, [
        { ...base, migrationId: "0002_req", dryRun: true, status: "completed" },
      ]),
    ).toEqual(["0002_req"]);
    expect(
      getIncompleteRequiredMigrations(defs, [
        { ...base, migrationId: "0002_req", dryRun: false, status: "running" },
      ]),
    ).toEqual(["0002_req"]);
    expect(
      isMigrationComplete({ ...base, migrationId: "0002_req", dryRun: false, status: "completed" }),
    ).toBe(true);
    expect(
      getIncompleteRequiredMigrations(defs, [
        { ...base, migrationId: "0002_req", dryRun: false, status: "completed" },
      ]),
    ).toEqual([]);
  });

  it("computes replay-safe exportMode patches only for exported projects missing exportMode", () => {
    expect(computeProjectExportModePatch({ _id: "p1", exportRepoUrl: "https://github.com/a/b" })).toEqual({
      exportMode: "create",
    });
    expect(computeProjectExportModePatch({ _id: "p2", exportStatus: "completed" })).toEqual({
      exportMode: "create",
    });
    expect(computeProjectExportModePatch({ _id: "p3", exportMode: "sync", exportRepoUrl: "https://github.com/a/b" })).toBeNull();
    expect(computeProjectExportModePatch({ _id: "p4" })).toBeNull();
  });

  it("captures per-record errors in planMigrationBatch without throwing", () => {
    const plan = planMigrationBatch(
      [{ _id: "a" }, { _id: "b" }],
      (record) => {
        if (record._id === "a") throw new Error("boom");
        return { updated: true };
      },
      false,
    );
    expect(plan.processedCount).toBe(2);
    expect(plan.updatedCount).toBe(1);
    expect(plan.failedCount).toBe(1);
    expect(plan.patches).toEqual([{ id: "b", patch: { updated: true } }]);
    expect(plan.logs).toEqual([
      { level: "error", dryRun: false, recordId: "a", message: "boom" },
    ]);
  });
});

describe("convex/migrations runner", () => {
  it("runs a dry-run without patching application records and logs planned updates", async () => {
    const { ctx, tables } = makeContext([
      { _id: "p1", exportRepoUrl: "https://github.com/user/repo1" },
      { _id: "p2" },
    ]);

    const result = (await handler(runMigration)(ctx, {
      internalKey: "test-key",
      migrationId: "0001_backfill_project_export_mode",
      dryRun: true,
      batchSize: 10,
      autoSchedule: false,
    })) as Record<string, unknown>;

    expect(result).toMatchObject({
      status: "completed",
      dryRun: true,
      updatedCount: 1,
      skippedCount: 1,
      failedCount: 0,
    });
    expect(tables.projects[0].exportMode).toBeUndefined();

    const logs = (await handler(getMigrationLogs)(ctx, {
      internalKey: "test-key",
      migrationId: "0001_backfill_project_export_mode",
    })) as Row[];
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({
      level: "info",
      dryRun: true,
      recordId: "p1",
    });
  });

  it("resumes across multiple batches and schedules the next batch", async () => {
    const { ctx, tables, scheduled } = makeContext([
      { _id: "p1", exportRepoUrl: "https://github.com/u/1" },
      { _id: "p2", exportStatus: "completed" },
      { _id: "p3", exportMode: "sync", exportRepoUrl: "https://github.com/u/3" },
    ]);

    const first = (await handler(runMigration)(ctx, {
      internalKey: "test-key",
      migrationId: "0001_backfill_project_export_mode",
      batchSize: 2,
      autoSchedule: true,
    })) as Record<string, unknown>;

    expect(first).toMatchObject({
      status: "running",
      isDone: false,
      processedCount: 2,
      updatedCount: 2,
      cursor: "2",
    });
    expect(scheduled).toHaveLength(1);
    expect(scheduled[0].fn).toBe("migrations:runBatch");
    expect(tables.projects[0].exportMode).toBe("create");
    expect(tables.projects[1].exportMode).toBe("create");
    expect(tables.projects[2].exportMode).toBe("sync");

    const second = (await handler(runMigration)(ctx, {
      internalKey: "test-key",
      migrationId: "0001_backfill_project_export_mode",
      batchSize: 2,
      autoSchedule: true,
    })) as Record<string, unknown>;

    expect(second).toMatchObject({
      status: "completed",
      isDone: true,
      processedCount: 3,
      updatedCount: 2,
      skippedCount: 1,
      batchesCompleted: 2,
    });
  });

  it("is replay-safe when repeated with reset=true", async () => {
    const { ctx, tables } = makeContext([
      { _id: "p1", exportRepoUrl: "https://github.com/u/1" },
      { _id: "p2", exportMode: "sync", exportRepoUrl: "https://github.com/u/2" },
    ]);

    await handler(runMigration)(ctx, {
      internalKey: "test-key",
      migrationId: "0001_backfill_project_export_mode",
      autoSchedule: false,
    });
    expect(tables.projects[0].exportMode).toBe("create");

    const replay = (await handler(runMigration)(ctx, {
      internalKey: "test-key",
      migrationId: "0001_backfill_project_export_mode",
      reset: true,
      autoSchedule: false,
    })) as Record<string, unknown>;

    expect(replay).toMatchObject({
      status: "completed",
      updatedCount: 0,
      skippedCount: 2,
    });
    expect(tables.projects[0].exportMode).toBe("create");
    expect(tables.projects[1].exportMode).toBe("sync");
  });

  it("records failures, preserves the committed cursor, and resumes on retry", async () => {
    const { ctx } = makeContext([
      { _id: "p1", exportRepoUrl: "https://github.com/u/1" },
      { _id: "p2", exportRepoUrl: "https://github.com/u/2" },
    ]);

    const originalTransform = MIGRATIONS[0].transform;
    let shouldFail = true;
    (MIGRATIONS[0] as { transform: typeof originalTransform }).transform = (project) => {
      if (shouldFail && project._id === "p2") {
        throw new Error("simulated transform failure");
      }
      return originalTransform(project);
    };

    try {
      const failed = (await handler(runMigration)(ctx, {
        internalKey: "test-key",
        migrationId: "0001_backfill_project_export_mode",
        batchSize: 1,
        autoSchedule: false,
      })) as Record<string, unknown>;
      expect(failed.status).toBe("running");

      const second = (await handler(runMigration)(ctx, {
        internalKey: "test-key",
        migrationId: "0001_backfill_project_export_mode",
        batchSize: 1,
        autoSchedule: false,
      })) as Record<string, unknown>;
      expect(second.status).toBe("failed");
      expect(second.cursor).toBe("1");

      const logs = (await handler(getMigrationLogs)(ctx, {
        internalKey: "test-key",
        migrationId: "0001_backfill_project_export_mode",
      })) as Row[];
      expect(logs[0]).toMatchObject({
        level: "error",
        recordId: "p2",
        message: "simulated transform failure",
      });

      shouldFail = false;
      const resumed = (await handler(runMigration)(ctx, {
        internalKey: "test-key",
        migrationId: "0001_backfill_project_export_mode",
        batchSize: 1,
        autoSchedule: false,
      })) as Record<string, unknown>;
      expect(resumed.status).toBe("completed");
      expect(resumed.updatedCount).toBe(2);
    } finally {
      (MIGRATIONS[0] as { transform: typeof originalTransform }).transform = originalTransform;
    }
  });

  it("reports migration readiness via getMigrationStatus", async () => {
    const { ctx } = makeContext([]);
    const status = (await handler(getMigrationStatus)(ctx, {
      internalKey: "test-key",
    })) as { ready: boolean; incompleteRequired: string[]; migrations: Row[] };

    expect(status.ready).toBe(true);
    expect(status.incompleteRequired).toEqual([]);
    expect(status.migrations[0]).toMatchObject({
      migrationId: "0001_backfill_project_export_mode",
      order: 1,
      required: false,
    });
  });

  it("rejects calls with an invalid internal key", async () => {
    const { ctx } = makeContext([]);
    await expect(
      handler(runMigration)(ctx, {
        internalKey: "wrong",
        migrationId: "0001_backfill_project_export_mode",
      }),
    ).rejects.toThrow("Invalid internal key");
  });
});
