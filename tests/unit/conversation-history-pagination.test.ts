import { describe, expect, it, vi } from "vitest";

vi.mock("../../convex/_generated/server", () => ({
  query: (config: unknown) => config,
  mutation: (config: unknown) => config,
}));
vi.mock("../../convex/auth", () => ({
  verifyAuth: async () => ({ subject: "owner" }),
}));

import { getMessages, getExecutionEvents } from "../../convex/conversations";
import { getRecentMessages } from "../../convex/system";

type Row = { _id: string; conversationId?: string; messageId?: string; projectId?: string };
type Handler = (ctx: unknown, args: Record<string, unknown>) => Promise<unknown>;

function makeContext() {
  const tables: Record<string, Row[]> = {
    conversations: [{ _id: "c", projectId: "p" }],
    projects: [{ _id: "p", ownerId: "owner" } as Row],
    messages: [1, 2, 3, 4, 5].map((n) => ({ _id: `m${n}`, conversationId: "c", projectId: "p" })),
    executionEvents: [1, 2, 3].map((n) => ({ _id: `e${n}`, conversationId: "c", messageId: "m5" })),
  };
  const calls: string[] = [];
  const db = {
    get: async (table: string, id: string) => tables[table]?.find((row) => row._id === id),
    query: (table: string) => {
      let rows = [...tables[table]];
      const chain = {
        withIndex: (index: string, filter: (q: { eq: (key: string, value: string) => void }) => void) => {
          calls.push(index);
          filter({ eq: (key, value) => { rows = rows.filter((row) => (row as Record<string, unknown>)[key] === value); } });
          return chain;
        },
        order: (direction: string) => {
          if (direction === "desc") rows.reverse();
          return chain;
        },
        paginate: async ({ numItems, cursor }: { numItems: number; cursor: string | null }) => {
          const offset = Number(cursor ?? 0);
          const end = offset + numItems;
          return { page: rows.slice(offset, end), isDone: end >= rows.length, continueCursor: String(end) };
        },
        take: async (count: number) => { calls.push(`take:${count}`); return rows.slice(0, count); },
      };
      return chain;
    },
  };
  return { ctx: { db }, calls };
}

const handler = (query: unknown) => (query as { handler: Handler }).handler;

describe("conversation history pagination", () => {
  it("pages newest messages first with the conversation index", async () => {
    const { ctx, calls } = makeContext();
    const query = handler(getMessages);
    const first = await query(ctx, { conversationId: "c", paginationOpts: { numItems: 2, cursor: null } }) as { page: Row[]; continueCursor: string; isDone: boolean };
    const second = await query(ctx, { conversationId: "c", paginationOpts: { numItems: 2, cursor: first.continueCursor } }) as typeof first;
    expect(first.page.map((row) => row._id)).toEqual(["m5", "m4"]);
    expect(second.page.map((row) => row._id)).toEqual(["m3", "m2"]);
    expect(first.isDone).toBe(false);
    expect(calls).toEqual(["by_conversation", "by_conversation"]);
  });

  it("pages activity for the conversation with the conversation index", async () => {
    const { ctx, calls } = makeContext();
    const query = handler(getExecutionEvents);
    const first = await query(ctx, { conversationId: "c", paginationOpts: { numItems: 2, cursor: null } }) as { page: Row[]; continueCursor: string; isDone: boolean };
    const second = await query(ctx, { conversationId: "c", paginationOpts: { numItems: 2, cursor: first.continueCursor } }) as typeof first;
    expect(first.page.map((row) => row._id)).toEqual(["e3", "e2"]);
    expect(second.page.map((row) => row._id)).toEqual(["e1"]);
    expect(first.isDone).toBe(false);
    expect(second.isDone).toBe(true);
    expect(calls).toEqual(["by_conversation", "by_conversation"]);
  });

  it("reads only the requested recent context and returns chronological order", async () => {
    vi.stubEnv("NEXUS_CONVEX_INTERNAL_KEY", "test");
    try {
      const { ctx, calls } = makeContext();
      const result = await handler(getRecentMessages)(ctx, { internalKey: "test", conversationId: "c", limit: 2 }) as Row[];
      expect(result.map((row) => row._id)).toEqual(["m4", "m5"]);
      expect(calls).toEqual(["by_conversation", "take:2"]);
      expect(await handler(getRecentMessages)(ctx, { internalKey: "test", conversationId: "c", limit: 0 })).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
