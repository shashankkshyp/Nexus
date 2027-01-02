
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../convex/_generated/server", () => ({
  mutation: (definition: unknown) => definition,
  internalMutation: (definition: unknown) => definition,
  query: (definition: unknown) => definition,
}));

vi.mock("../../convex/auth", () => ({
  verifyAuth: vi.fn(async () => ({ subject: "owner" })),
}));

import { updateSettings } from "../../convex/projects";

type Settings = {
  installCommand?: string;
  devCommand?: string;
  envVariables?: Record<string, string>;
};

type Handler = {
  handler: (
    ctx: unknown,
    args: { id: string; settings: Settings },
  ) => Promise<void>;
};

const get = vi.fn();
const patch = vi.fn();

const ctx = {
  db: { get, patch },
};

const run = (settings: Settings) =>
  (updateSettings as unknown as Handler).handler(ctx, {
    id: "project_1",
    settings,
  });

beforeEach(() => {
  vi.clearAllMocks();
  get.mockResolvedValue({
    _id: "project_1",
    ownerId: "owner",
  });
});

describe("updateSettings validation", () => {
  it("accepts commands at the maximum length", async () => {
    await run({
        installCommand: "x".repeat(500),
        devCommand: "x".repeat(500),
    });

    expect(patch).toHaveBeenCalled();
    });

  it("accepts an environment value at the maximum length", async () => {
    await run({
        envVariables: { TOKEN: "x".repeat(4096) },
    });

    expect(patch).toHaveBeenCalled();
    });
  it("saves valid settings", async () => {
    const settings = {
      installCommand: "npm install",
      devCommand: "npm run dev",
      envVariables: {
        PORT: "3000",
        NODE_ENV: "development",
      },
    };

    await run(settings);

    expect(patch).toHaveBeenCalledWith(
      "projects",
      "project_1",
      expect.objectContaining({ settings }),
    );
  });

  it.each([
    "BAD NAME",
    "1PORT",
    "FOO-BAR",
    "FOO.BAR",
    "",
  ])("rejects invalid environment variable name: %j", async (name) => {
    await expect(
      run({ envVariables: { [name]: "value" } }),
    ).rejects.toThrow("Invalid environment variable name");

    expect(patch).not.toHaveBeenCalled();
  });

  it("rejects an environment variable value over the limit", async () => {
    await expect(
      run({ envVariables: { TOKEN: "x".repeat(4097) } }),
    ).rejects.toThrow("Environment variable values");

    expect(patch).not.toHaveBeenCalled();
  });

  it("rejects an install command over the limit", async () => {
    await expect(
      run({ installCommand: "x".repeat(501) }),
    ).rejects.toThrow("installCommand");

    expect(patch).not.toHaveBeenCalled();
  });

  it("rejects a dev command over the limit", async () => {
    await expect(
      run({ devCommand: "x".repeat(501) }),
    ).rejects.toThrow("devCommand");

    expect(patch).not.toHaveBeenCalled();
  });

  it("retains project ownership checks", async () => {
    get.mockResolvedValue({
      _id: "project_1",
      ownerId: "someone-else",
    });

    await expect(run({ installCommand: "npm install" }))
      .rejects.toThrow("Unauthorized");

    expect(patch).not.toHaveBeenCalled();
  });
});
