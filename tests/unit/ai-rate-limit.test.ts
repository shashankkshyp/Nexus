import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@clerk/nextjs/server", () => ({ auth: vi.fn(async () => ({ userId: "user_a" })) }));
vi.mock("@ai-sdk/openai", () => ({ openai: vi.fn(() => ({})) }));

const generateText = vi.fn(async () => ({ output: { suggestion: "x", editedCode: "y" } }));
vi.mock("ai", () => ({ generateText: () => generateText(), Output: { object: vi.fn() } }));

const scrape = vi.fn(async () => ({ markdown: "" }));
vi.mock("@/lib/firecrawl", () => ({ firecrawl: { scrape: () => scrape() } }));

const send = vi.fn(async () => ({ ids: ["event"] }));
vi.mock("@/inngest/client", () => ({ inngest: { send: () => send() } }));

const convexQuery = vi.fn();
const convexMutation = vi.fn();
vi.mock("@/lib/convex-client", () => ({
  convex: {
    query: (...args: unknown[]) => convexQuery(...args),
    mutation: (...args: unknown[]) => convexMutation(...args),
  },
}));

vi.mock("../../convex/_generated/server", () => ({ mutation: (config: unknown) => config }));

import { POST as messages } from "@/app/api/messages/route";
import { POST as createWithPrompt } from "@/app/api/projects/create-with-prompt/route";
import { POST as quickEdit } from "@/app/api/quick-edit/route";
import { POST as suggestion } from "@/app/api/suggestion/route";
import { enforceAiRateLimit } from "@/lib/ai-rate-limit";

import { AI_ACTION_COSTS, consumeAiQuota } from "../../convex/usage";

type Args = { internalKey: string; userId: string; action: keyof typeof AI_ACTION_COSTS };
type Result = { allowed: true } | { allowed: false; retryAfterSeconds: number };
const consume = (consumeAiQuota as unknown as { handler: (ctx: unknown, args: Args) => Promise<Result> }).handler;

/** An in-memory aiUsage table whose mutations run one at a time, as Convex's do. */
function createUsageDb() {
  const rows: Record<string, unknown>[] = [];
  let tail: Promise<unknown> = Promise.resolve();
  const ctx = {
    db: {
      query: () => ({
        withIndex: (_: string, build: (q: { eq: (f: string, v: unknown) => string }) => string) => {
          const userId = build({ eq: (_field, value) => value as string });
          return { unique: async () => rows.find((r) => r.userId === userId) ?? null };
        },
      }),
      insert: async (_: string, doc: Record<string, unknown>) => void rows.push({ _id: `u${rows.length}`, ...doc }),
      patch: async (_: string, id: string, doc: Record<string, unknown>) =>
        void Object.assign(rows.find((r) => r._id === id)!, doc),
    },
  };

  return (action: Args["action"], userId = "user_a", internalKey = "test-key") => {
    const run = tail.then(() => consume(ctx, { internalKey, userId, action }));
    tail = run.catch(() => {});
    return run;
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("NEXUS_CONVEX_INTERNAL_KEY", "test-key");
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2027-01-10T10:00:15Z"));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("consumeAiQuota", () => {
  it("allows exactly the per-minute limit, then reports when the window resets", async () => {
    vi.stubEnv("AI_RATE_LIMIT_PER_MINUTE", "3");
    const use = createUsageDb();

    for (let i = 0; i < 3; i++) expect(await use("suggestion")).toEqual({ allowed: true });
    expect(await use("suggestion")).toEqual({ allowed: false, retryAfterSeconds: 45 });

    vi.setSystemTime(new Date("2027-01-10T10:01:00Z"));
    expect(await use("suggestion")).toEqual({ allowed: true });
  });

  it("shares one budget across actions and does not count rejected requests", async () => {
    vi.stubEnv("AI_RATE_LIMIT_PER_MINUTE", "14");
    const use = createUsageDb();

    expect((await use("chat")).allowed).toBe(true);
    expect((await use("quickEdit")).allowed).toBe(true);
    expect((await use("quickEdit")).allowed).toBe(false);
    expect((await use("suggestion")).allowed).toBe(true);
  });

  it("enforces the daily budget until the next UTC day", async () => {
    vi.stubEnv("AI_DAILY_BUDGET", "10");
    const use = createUsageDb();

    expect((await use("chat")).allowed).toBe(true);
    vi.setSystemTime(new Date("2027-01-10T23:00:00Z"));
    expect(await use("suggestion")).toEqual({ allowed: false, retryAfterSeconds: 3600 });
    vi.setSystemTime(new Date("2027-01-11T00:00:00Z"));
    expect((await use("chat")).allowed).toBe(true);
  });

  it("never lets concurrent requests overspend", async () => {
    vi.stubEnv("AI_RATE_LIMIT_PER_MINUTE", "5");
    const use = createUsageDb();

    const results = await Promise.all(Array.from({ length: 20 }, () => use("suggestion")));
    expect(results.filter((r) => r.allowed)).toHaveLength(5);
  });

  it("keeps each user's usage separate", async () => {
    vi.stubEnv("AI_RATE_LIMIT_PER_MINUTE", "1");
    const use = createUsageDb();

    expect((await use("suggestion", "user_a")).allowed).toBe(true);
    expect((await use("suggestion", "user_b")).allowed).toBe(true);
    expect((await use("suggestion", "user_a")).allowed).toBe(false);
  });

  it("rejects a caller without the internal key", async () => {
    const use = createUsageDb();
    await expect(use("suggestion", "user_a", "wrong")).rejects.toThrow("Invalid internal key");
  });
});

describe("enforceAiRateLimit", () => {
  it("fails closed when the usage check cannot run", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    convexMutation.mockRejectedValueOnce(new Error("offline"));

    expect((await enforceAiRateLimit("user_a", "chat"))?.status).toBe(503);
  });
});

describe("AI routes over the limit", () => {
  const request = (body: unknown) => new Request("http://localhost/api", { method: "POST", body: JSON.stringify(body) });

  it.each([
    ["messages", messages, { conversationId: "c1", message: "hi" }, "chat"],
    ["create-with-prompt", createWithPrompt, { prompt: "a todo app" }, "chat"],
    ["quick-edit", quickEdit, { selectedCode: "a", instruction: "see https://example.com" }, "quickEdit"],
    ["suggestion", suggestion, { fileName: "a.ts", code: "a" }, "suggestion"],
  ] as const)("%s returns 429 without calling a provider or writing state", async (_, route, body, action) => {
    convexQuery
      .mockResolvedValueOnce({ projectId: "p1" }) // conversation
      .mockResolvedValueOnce({ ownerId: "user_a" }); // project
    convexMutation.mockResolvedValue({ allowed: false, retryAfterSeconds: 30 });

    const response = await route(request(body));

    expect(response.status).toBe(429);
    expect(response.headers.get("Retry-After")).toBe("30");
    // The quota check is the only write attempted.
    expect(convexMutation).toHaveBeenCalledTimes(1);
    expect(convexMutation.mock.calls[0][1]).toEqual({ internalKey: "test-key", userId: "user_a", action });
    expect(generateText).not.toHaveBeenCalled();
    expect(scrape).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });
});
