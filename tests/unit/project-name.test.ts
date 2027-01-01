import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MutationCtx } from "../../convex/_generated/server";
import type { Id } from "../../convex/_generated/dataModel";

vi.mock("../../convex/_generated/server", () => ({
  mutation: (definition: unknown) => definition,
  internalMutation: (definition: unknown) => definition,
  query: (definition: unknown) => definition,
}));
vi.mock("../../convex/auth", () => ({
  verifyAuth: vi.fn(async () => ({ subject: "owner" })),
}));
import { create, rename } from "../../convex/projects";

type Handler = { handler: (ctx: MutationCtx, args: { name: string; id: Id<"projects"> }) => Promise<unknown> };
const id = "project_1" as Id<"projects">;
const insert = vi.fn();
const patch = vi.fn();
const get = vi.fn();
const ctx = { db: { insert, patch, get } } as unknown as MutationCtx;

beforeEach(() => {
  vi.clearAllMocks();
  get.mockResolvedValue({ ownerId: "owner" });
  insert.mockResolvedValue(id);
});

for (const [label, mutation] of [["create", create], ["rename", rename]] as const) {
  describe(label, () => {
    const run = (name: string) => (mutation as unknown as Handler).handler(ctx, { id, name });
    it.each(["", " \t\n", "x".repeat(101)])("rejects invalid names without writing: %j", async (name) => {
      await expect(run(name)).rejects.toThrow(/Project name/);
      expect(insert).not.toHaveBeenCalled();
      expect(patch).not.toHaveBeenCalled();
    });
    it.each(["a", "x".repeat(100), "My project"])("stores trimmed valid names: %j", async (name) => {
      await run(` \t${name}\n `);
      if (label === "create") {
        expect(insert).toHaveBeenCalledWith("projects", expect.objectContaining({ name, ownerId: "owner" }));
      } else {
        expect(patch).toHaveBeenCalledWith("projects", id, expect.objectContaining({ name }));
      }
    });
  });
}

it("retains rename ownership checks", async () => {
  get.mockResolvedValue({ ownerId: "someone-else" });
  await expect((rename as unknown as Handler).handler(ctx, { id, name: "Valid" })).rejects.toThrow("Unauthorized");
  expect(patch).not.toHaveBeenCalled();
});
