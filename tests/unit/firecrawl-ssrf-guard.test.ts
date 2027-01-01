import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockLookup, mockScrape, mockGenerateText } = vi.hoisted(() => ({
  mockLookup: vi.fn(),
  mockScrape: vi.fn(),
  mockGenerateText: vi.fn(),
}));

vi.mock("node:dns/promises", () => ({ lookup: mockLookup }));

vi.mock("@/lib/firecrawl", () => ({
  getFirecrawl: () => ({ scrape: mockScrape }),
}));

vi.mock("@clerk/nextjs/server", () => ({
  auth: vi.fn(async () => ({ userId: "user_test_123" })),
}));

vi.mock("@ai-sdk/openai", () => ({ openai: vi.fn(() => ({})) }));

vi.mock("ai", () => ({
  generateText: mockGenerateText,
  Output: { object: vi.fn() },
}));

vi.mock("@/lib/ai-rate-limit", () => ({
  enforceAiRateLimit: vi.fn(async () => null),
}));

// The agent-kit wrapper is irrelevant here: return the raw tool config so the
// real handler (and its SSRF guard) can be exercised directly.
vi.mock("@inngest/agent-kit", () => ({
  createTool: (config: unknown) => config,
}));

// Capture the Inngest function handler instead of registering it.
vi.mock("@/inngest/client", () => ({
  inngest: {
    createFunction: vi.fn(
      (options: { id: string }, _trigger: unknown, handler: unknown) => ({
        id: options.id,
        handler,
      }),
    ),
  },
}));

import { POST } from "@/app/api/quick-edit/route";
import { createScrapeUrlsTool } from "@/features/conversations/inngest/tools/scrape-urls";
import { demoGenerate } from "@/inngest/functions";

type Invokable = {
  handler: (params: unknown, ctx: unknown) => Promise<unknown>;
};

const asHandler = (value: unknown) =>
  (value as Invokable).handler;

const step = {
  run: (_id: string, fn: () => unknown) => Promise.resolve(fn()),
};

const postQuickEdit = (instruction: string) =>
  POST(
    new Request("http://localhost:3000/api/quick-edit", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ selectedCode: "const x = 1;", instruction }),
    }),
  );

beforeEach(() => {
  mockLookup.mockReset();
  mockScrape.mockReset();
  mockGenerateText.mockReset();
  mockScrape.mockResolvedValue({ markdown: "example content" });
  mockGenerateText.mockResolvedValue({ output: { editedCode: "// ok" } });
});

describe("POST /api/quick-edit SSRF guard", () => {
  it("never sends a blocked URL to Firecrawl", async () => {
    const response = await postQuickEdit(
      "summarize http://169.254.169.254/latest/meta-data for me",
    );

    expect(response.status).toBe(200);
    expect(mockScrape).not.toHaveBeenCalled();
  });

  it("still scrapes a public URL", async () => {
    const response = await postQuickEdit("see https://93.184.216.34/docs");

    expect(response.status).toBe(200);
    expect(mockScrape).toHaveBeenCalledWith(
      "https://93.184.216.34/docs",
      expect.objectContaining({ formats: ["markdown"] }),
    );
  });
});

describe("scrapeUrls tool SSRF guard", () => {
  it("reports blocked URLs as content without calling Firecrawl", async () => {
    const handler = asHandler(createScrapeUrlsTool());
    const result = (await handler(
      { urls: ["http://169.254.169.254/"] },
      { step },
    )) as string;

    expect(result).toContain("Blocked URL");
    expect(mockScrape).not.toHaveBeenCalled();
  });

  it("scrapes public URLs", async () => {
    const handler = asHandler(createScrapeUrlsTool());
    const result = (await handler(
      { urls: ["https://93.184.216.34/"] },
      { step },
    )) as string;

    expect(mockScrape).toHaveBeenCalledWith("https://93.184.216.34/", {
      formats: ["markdown"],
    });
    expect(result).toContain("example content");
  });
});

describe("demoGenerate SSRF guard", () => {
  it("drops blocked URLs before scraping", async () => {
    await asHandler(demoGenerate)(
      { event: { data: { prompt: "fetch http://169.254.169.254/latest/meta-data" } }, step },
      {},
    );

    expect(mockScrape).not.toHaveBeenCalled();
  });

  it("scrapes public URLs", async () => {
    await asHandler(demoGenerate)(
      { event: { data: { prompt: "fetch https://93.184.216.34/docs" } }, step },
      {},
    );

    expect(mockScrape).toHaveBeenCalledWith("https://93.184.216.34/docs", {
      formats: ["markdown"],
    });
  });
});
