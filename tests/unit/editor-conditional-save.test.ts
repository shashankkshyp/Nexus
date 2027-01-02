import { describe, expect, it, vi } from "vitest";

vi.mock("../../convex/_generated/server", () => ({
  query: (config: unknown) => config,
  mutation: (config: unknown) => config,
}));
vi.mock("../../convex/auth", () => ({ verifyAuth: async () => ({ subject: "owner" }) }));
import { updateFile } from "../../convex/files";

const save = (updateFile as unknown as {
  handler: (ctx: unknown, args: { id: string; content: string; expectedContent?: string }) => Promise<unknown>;
}).handler;

function context() {
  const patch = vi.fn();
  return { patch, ctx: { db: {
    get: async (table: string) => table === "files"
      ? { projectId: "p", content: "remote", updatedAt: 20 }
      : { ownerId: "owner" },
    patch,
  } } };
}

describe("conditional editor saves", () => {
  it("preserves the current content when the baseline changed", async () => {
    const { ctx, patch } = context();
    expect(await save(ctx, { id: "f", content: "local", expectedContent: "old" }))
      .toEqual({ status: "conflict", content: "remote", updatedAt: 20 });
    expect(patch).not.toHaveBeenCalled();
  });

  it("saves when the baseline still matches", async () => {
    const { ctx, patch } = context();
    expect(await save(ctx, { id: "f", content: "local", expectedContent: "remote" }))
      .toMatchObject({ status: "saved", updatedAt: expect.any(Number) });
    expect(patch).toHaveBeenCalledWith("files", "f", expect.objectContaining({ content: "local" }));
  });
});
