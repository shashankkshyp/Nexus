import { describe, expect, it, vi } from "vitest";

vi.mock("../../convex/_generated/server", () => ({
  query: (config: unknown) => config,
  mutation: (config: unknown) => config,
  internalMutation: (config: unknown) => config,
}));
vi.mock("../../convex/_generated/api", () => ({
  internal: {
    projects: {
      purgeProjectData: "projects:purgeProjectData",
      purgeExecutionEvents: "projects:purgeExecutionEvents",
    },
  },
}));
vi.mock("../../convex/auth", () => ({
  verifyAuth: async () => ({ subject: "owner" }),
}));

import {
  CONVERSATION_BATCH_SIZE,
  deleteProject,
  EXECUTION_EVENT_BATCH_SIZE,
  FILE_BATCH_SIZE,
  get,
  getById,
  getPartial,
  MESSAGE_BATCH_SIZE,
  purgeProjectData,
  rename,
  updateSettings,
} from "../../convex/projects";

type Row = Record<string, unknown> & { _id: string };
type Handler = (ctx: unknown, args: Record<string, unknown>) => Promise<unknown>;
const handler = (fn: unknown) => (fn as { handler: Handler }).handler;

function makeWorkspace() {
  const tables: Record<string, Row[]> = {
    projects: [
      { _id: "p1", name: "Large", ownerId: "owner", updatedAt: 1 },
      { _id: "p2", name: "Keep", ownerId: "owner", updatedAt: 2 },
    ],
    conversations: [],
    messages: [],
    executionEvents: [],
    files: [],
  };
  const deletedStorage: string[] = [];
  const missingStorage = new Set<string>();
  const failingStorage = new Set<string>();
  const scheduled: Array<{ fn: string; args: Record<string, unknown> }> = [];

  const storage = {
    delete: async (id: string) => {
      if (failingStorage.has(id)) throw new Error("Transient storage outage");
      if (missingStorage.has(id)) throw new Error(`Storage object ${id} not found`);
      deletedStorage.push(id);
    },
  };

  const db = {
    get: async (table: string, id: string) =>
      tables[table]?.find((row) => row._id === id) ?? null,
    patch: async (table: string, id: string, value: Record<string, unknown>) => {
      const row = tables[table]?.find((item) => item._id === id);
      if (!row) throw new Error(`Missing ${table}:${id}`);
      Object.assign(row, value);
    },
    delete: async (table: string, id: string) => {
      const list = tables[table];
      if (!list) return;
      const idx = list.findIndex((item) => item._id === id);
      if (idx !== -1) list.splice(idx, 1);
    },
    query: (table: string) => {
      let rows = [...(tables[table] ?? [])];
      const chain = {
        withIndex: (_index: string, filter?: (q: { eq: (k: string, v: unknown) => void }) => void) => {
          filter?.({
            eq: (key, value) => {
              rows = rows.filter((row) => row[key] === value);
            },
          });
          return chain;
        },
        order: (dir: "asc" | "desc") => {
          if (dir === "desc") rows.reverse();
          return chain;
        },
        take: async (count: number) => rows.slice(0, count),
        collect: async () => rows,
      };
      return chain;
    },
  };

  const scheduler = {
    runAfter: async (_delay: number, fn: string, args: Record<string, unknown>) => {
      scheduled.push({ fn, args });
    },
  };

  return {
    ctx: { db, storage, scheduler },
    tables,
    deletedStorage,
    missingStorage,
    failingStorage,
    scheduled,
  };
}

describe("bounded cascading project deletion", () => {
  it("deletes thousands of rows in bounded batches and hides the project until complete", async () => {
    const ws = makeWorkspace();
    for (let i = 0; i < CONVERSATION_BATCH_SIZE + 5; i++) {
      ws.tables.conversations.push({ _id: `c${i}`, projectId: "p1" });
    }
    for (let i = 0; i < MESSAGE_BATCH_SIZE * 3 + 10; i++) {
      ws.tables.messages.push({ _id: `m${i}`, projectId: "p1", conversationId: "c0" });
    }
    for (let i = 0; i < EXECUTION_EVENT_BATCH_SIZE * 2 + 15; i++) {
      ws.tables.executionEvents.push({ _id: `e${i}`, projectId: "p1", conversationId: "c0" });
    }
    for (let i = 0; i < FILE_BATCH_SIZE * 2 + 5; i++) {
      const storageId = i % 5 === 0 ? `blob_${i}` : undefined;
      if (storageId && i % 10 === 0) ws.missingStorage.add(storageId);
      ws.tables.files.push({ _id: `f${i}`, projectId: "p1", storageId });
    }
    // Unrelated project data must stay untouched.
    ws.tables.messages.push({ _id: "other_m", projectId: "p2", conversationId: "other_c" });
    ws.tables.files.push({ _id: "other_f", projectId: "p2", storageId: "keep_blob" });

    const initial = (await handler(deleteProject)(ws.ctx, { id: "p1" })) as {
      success: boolean;
      status?: string;
    };
    expect(initial).toEqual({ success: true, status: "deleting" });
    expect(ws.tables.projects.find((p) => p._id === "p1")?.deletionState).toBe("deleting");

    // Project is immediately hidden from public queries and mutations.
    expect((await handler(get)(ws.ctx, {}) as Row[]).map((p) => p._id)).toEqual(["p2"]);
    expect((await handler(getPartial)(ws.ctx, { limit: 10 }) as Row[]).map((p) => p._id)).toEqual(["p2"]);
    await expect(handler(getById)(ws.ctx, { id: "p1" })).rejects.toThrow("Project not found");
    await expect(handler(rename)(ws.ctx, { id: "p1", name: "X" })).rejects.toThrow("Project not found");
    await expect(handler(updateSettings)(ws.ctx, { id: "p1", settings: {} })).rejects.toThrow("Project not found");

    // Drain scheduled batches.
    let runs = 0;
    while (ws.scheduled.length > 0) {
      const job = ws.scheduled.shift()!;
      expect(job.fn).toBe("projects:purgeProjectData");
      await handler(purgeProjectData)(ws.ctx, job.args);
      runs += 1;
      expect(runs).toBeLessThan(30);
    }

    expect(ws.tables.projects.map((p) => p._id)).toEqual(["p2"]);
    expect(ws.tables.conversations).toHaveLength(0);
    expect(ws.tables.messages.map((m) => m._id)).toEqual(["other_m"]);
    expect(ws.tables.executionEvents).toHaveLength(0);
    expect(ws.tables.files.map((f) => f._id)).toEqual(["other_f"]);
  });

  it("marks deletionState failed on genuine storage error and resumes on retry", async () => {
    const ws = makeWorkspace();
    ws.tables.files.push({ _id: "f1", projectId: "p1", storageId: "flaky_blob" });
    ws.failingStorage.add("flaky_blob");

    await handler(deleteProject)(ws.ctx, { id: "p1" }).catch(() => {});
    // Trigger through purgeProjectData to verify persisted failure state.
    ws.tables.projects[0].deletionState = "deleting";
    await expect(handler(purgeProjectData)(ws.ctx, { projectId: "p1" })).rejects.toThrow(
      "Transient storage outage",
    );
    expect(ws.tables.projects[0]).toMatchObject({
      deletionState: "failed",
      deletionError: expect.stringContaining("Transient storage outage"),
    });

    // Once storage recovers, retrying finishes deletion cleanly.
    ws.failingStorage.delete("flaky_blob");
    const resumed = (await handler(purgeProjectData)(ws.ctx, { projectId: "p1" })) as {
      done: boolean;
    };
    expect(resumed.done).toBe(true);
    expect(ws.tables.projects.map((p) => p._id)).toEqual(["p2"]);
    expect(ws.deletedStorage).toEqual(["flaky_blob"]);
  });
});
