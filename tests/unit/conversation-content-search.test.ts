import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockVerifyAuth } = vi.hoisted(() => ({
  mockVerifyAuth: vi.fn(),
}));

vi.mock("../../convex/_generated/server", () => ({
  query: (config: unknown) => config,
  mutation: (config: unknown) => config,
}));
vi.mock("../../convex/auth", () => ({
  verifyAuth: mockVerifyAuth,
}));

import { getByProjectPaginated } from "../../convex/conversations";

type Row = Record<string, unknown> & { _id: string };
type Handler = (ctx: unknown, args: Record<string, unknown>) => Promise<{
  page: Row[];
  isDone: boolean;
  continueCursor: string;
}>;
const handler = (getByProjectPaginated as unknown as { handler: Handler }).handler;

function makeContext() {
  const tables: Record<string, Row[]> = {
    projects: [
      { _id: "p1", ownerId: "owner" },
      { _id: "p2", ownerId: "other" },
    ],
    conversations: [
      { _id: "c_title", projectId: "p1", title: "Deploy checklist", updatedAt: 300 },
      { _id: "c_content", projectId: "p1", title: "General chat", updatedAt: 200 },
      { _id: "c_both", projectId: "p1", title: "Deploy pipeline", updatedAt: 100 },
      { _id: "c_other_proj", projectId: "p2", title: "Secret deploy", updatedAt: 400 },
    ],
    messages: [
      { _id: "m1", projectId: "p1", conversationId: "c_content", content: "Remember the canary token phrase" },
      { _id: "m2", projectId: "p1", conversationId: "c_content", content: "Canary token mentioned twice" },
      { _id: "m3", projectId: "p1", conversationId: "c_both", content: "Deploying the pipeline now" },
      { _id: "m4", projectId: "p2", conversationId: "c_other_proj", content: "canary secret in other project" },
    ],
  };

  const indexesUsed: string[] = [];

  const db = {
    get: async (table: string, id: string) =>
      tables[table]?.find((row) => row._id === id) ?? null,
    query: (table: string) => {
      let rows = [...(tables[table] ?? [])];
      const chain = {
        withIndex: (index: string, filter: (q: { eq: (k: string, v: unknown) => void }) => void) => {
          indexesUsed.push(`${table}:${index}`);
          filter({
            eq: (key, value) => {
              rows = rows.filter((row) => row[key] === value);
            },
          });
          return chain;
        },
        withSearchIndex: (
          index: string,
          filter: (q: {
            search: (field: string, term: string) => { eq: (k: string, v: unknown) => void };
          }) => void,
        ) => {
          indexesUsed.push(`${table}:${index}`);
          const q = {
            search: (field: string, term: string) => {
              const lower = term.toLowerCase();
              rows = rows.filter((row) =>
                String(row[field] ?? "").toLowerCase().includes(lower),
              );
              return q;
            },
            eq: (key: string, value: unknown) => {
              rows = rows.filter((row) => row[key] === value);
              return q;
            },
          };
          filter(q);
          return chain;
        },
        order: (dir: "asc" | "desc") => {
          if (dir === "desc") rows.reverse();
          return chain;
        },
        take: async (count: number) => rows.slice(0, count),
        paginate: async ({ numItems, cursor }: { numItems: number; cursor: string | null }) => {
          const offset = cursor ? Number(cursor) : 0;
          const end = offset + numItems;
          return {
            page: rows.slice(offset, end),
            isDone: end >= rows.length,
            continueCursor: end >= rows.length ? "" : String(end),
          };
        },
      };
      return chain;
    },
  };

  return { ctx: { db }, indexesUsed };
}

beforeEach(() => {
  mockVerifyAuth.mockReset();
  mockVerifyAuth.mockResolvedValue({ subject: "owner" });
});

describe("getByProjectPaginated conversation search", () => {
  it("finds conversations matching title only", async () => {
    const { ctx } = makeContext();
    const res = await handler(ctx, {
      projectId: "p1",
      search: "checklist",
      paginationOpts: { numItems: 10, cursor: null },
    });
    expect(res.page.map((c) => c._id)).toEqual(["c_title"]);
    expect(res.isDone).toBe(true);
  });

  it("finds conversations matching message content when title does not match", async () => {
    const { ctx, indexesUsed } = makeContext();
    const res = await handler(ctx, {
      projectId: "p1",
      search: "canary",
      paginationOpts: { numItems: 10, cursor: null },
    });
    expect(res.page.map((c) => c._id)).toEqual(["c_content"]);
    expect(indexesUsed).toContain("conversations:search_by_title");
    expect(indexesUsed).toContain("messages:search_by_content");
  });

  it("deduplicates conversations matching both title and message content, title matches first", async () => {
    const { ctx } = makeContext();
    const res = await handler(ctx, {
      projectId: "p1",
      search: "deploy",
      paginationOpts: { numItems: 10, cursor: null },
    });
    expect(res.page.map((c) => c._id)).toEqual(["c_title", "c_both"]);
  });

  it("paginates merged search results across pages", async () => {
    const { ctx } = makeContext();
    const first = await handler(ctx, {
      projectId: "p1",
      search: "deploy",
      paginationOpts: { numItems: 1, cursor: null },
    });
    expect(first.page.map((c) => c._id)).toEqual(["c_title"]);
    expect(first.isDone).toBe(false);

    const second = await handler(ctx, {
      projectId: "p1",
      search: "deploy",
      paginationOpts: { numItems: 1, cursor: first.continueCursor },
    });
    expect(second.page.map((c) => c._id)).toEqual(["c_both"]);
    expect(second.isDone).toBe(true);
  });

  it("returns empty page when neither title nor message content matches", async () => {
    const { ctx } = makeContext();
    const res = await handler(ctx, {
      projectId: "p1",
      search: "nonexistent-phrase-xyz",
      paginationOpts: { numItems: 10, cursor: null },
    });
    expect(res.page).toEqual([]);
    expect(res.isDone).toBe(true);
  });

  it("rejects unauthorized users and scopes results to the project owner", async () => {
    const { ctx } = makeContext();
    await expect(
      handler(ctx, {
        projectId: "p2",
        search: "canary",
        paginationOpts: { numItems: 10, cursor: null },
      }),
    ).rejects.toThrow("Unauthorized to access this project");
  });

  it("uses by_project index without search indexes when search is empty", async () => {
    const { ctx, indexesUsed } = makeContext();
    const res = await handler(ctx, {
      projectId: "p1",
      search: "   ",
      paginationOpts: { numItems: 10, cursor: null },
    });
    expect(res.page).toHaveLength(3);
    expect(indexesUsed).toEqual(["conversations:by_project"]);
  });
});
