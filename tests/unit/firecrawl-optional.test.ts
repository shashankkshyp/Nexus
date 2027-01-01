import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { created, scrape, generateText } = vi.hoisted(() => ({
  created: vi.fn(),
  scrape: vi.fn(),
  generateText: vi.fn(),
}));

// The real constructor stays in place, because it is what throws without a key.
vi.mock("@mendable/firecrawl-js", async (importOriginal) => {
  const { default: Firecrawl } =
    await importOriginal<typeof import("@mendable/firecrawl-js")>();

  return {
    default: class extends Firecrawl {
      constructor(options: { apiKey?: string | null }) {
        super(options);
        // A test can make this throw, to stand for a key that the SDK refuses.
        created(options);
      }

      scrape = scrape;
    },
  };
});

// The URL guard resolves host names, and the tests must not depend on real DNS.
vi.mock("node:dns/promises", () => ({
  lookup: vi.fn(async () => [{ address: "93.184.216.34", family: 4 }]),
}));

vi.mock("@clerk/nextjs/server", () => ({
  auth: vi.fn(async () => ({ userId: "user_test_123" })),
}));

vi.mock("@ai-sdk/openai", () => ({
  openai: vi.fn(() => ({})),
}));

vi.mock("ai", () => ({
  generateText,
  Output: {
    object: vi.fn(),
  },
}));

vi.mock("@/lib/ai-rate-limit", () => ({
  enforceAiRateLimit: vi.fn(async () => null),
}));

const API_KEY = "fc-unit-test-key";
const DOCS_URL = "https://docs.example.com/api";
const BROKEN_URL = "https://broken.example.com/";

const NOT_CONFIGURED: [string, string | undefined][] = [
  ["missing", undefined],
  ["empty", ""],
  ["only spaces", "   "],
  ["the old .env.example placeholder", "fc-replace_with_your_firecrawl_api_key"],
];

const setKey = (key: string | undefined) => {
  vi.stubEnv("FIRECRAWL_API_KEY", key);
};

const quickEdit = async (instruction: string) => {
  const { POST } = await import("@/app/api/quick-edit/route");

  return POST(
    new Request("http://localhost:3000/api/quick-edit", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ selectedCode: "const x = 1;", instruction }),
    }),
  );
};

const scrapeUrls = async (urls: string[]) => {
  const { createScrapeUrlsTool } = await import(
    "@/features/conversations/inngest/tools/scrape-urls"
  );
  const step = { run: (_id: string, fn: () => Promise<unknown>) => fn() };

  return createScrapeUrlsTool().handler({ urls }, { step } as never);
};

const runDemoGenerate = async (prompt: string) => {
  const { demoGenerate } = await import("@/inngest/functions");
  const step = { run: (_id: string, fn: () => Promise<unknown>) => fn() };

  return demoGenerate["fn"]({ event: { data: { prompt } }, step } as never);
};

const sentPrompt = () => generateText.mock.calls[0][0].prompt as string;

beforeEach(() => {
  // A fresh module graph for every test, so that no client is carried over.
  vi.resetModules();
  vi.clearAllMocks();

  generateText.mockResolvedValue({ output: { editedCode: "const x = 2;" } });
  scrape.mockImplementation(async (url: string) => {
    if (url === BROKEN_URL) {
      throw new Error(`Request with ${API_KEY} failed`);
    }

    return { markdown: `# Docs from ${url}` };
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("getFirecrawl", () => {
  it.each(NOT_CONFIGURED)("returns null when the key is %s", async (_, key) => {
    setKey(key);
    const { getFirecrawl } = await import("@/lib/firecrawl");

    expect(getFirecrawl()).toBeNull();
    expect(created).not.toHaveBeenCalled();
  });

  it("creates the client on first use and keeps it", async () => {
    setKey(` ${API_KEY} `);
    const { getFirecrawl } = await import("@/lib/firecrawl");
    expect(created).not.toHaveBeenCalled();

    const client = getFirecrawl();

    expect(client).not.toBeNull();
    expect(getFirecrawl()).toBe(client);
    expect(created).toHaveBeenCalledTimes(1);
    expect(created).toHaveBeenCalledWith({ apiKey: API_KEY });
  });
});

describe.each(NOT_CONFIGURED)("when the key is %s", (_, key) => {
  beforeEach(() => setKey(key));

  it("edits code when the instruction has no URL", async () => {
    const response = await quickEdit("make it 2");

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ editedCode: "const x = 2;" });
  });

  it("edits code without scraped context when the instruction has a URL", async () => {
    const response = await quickEdit(`follow ${DOCS_URL}`);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ editedCode: "const x = 2;" });
    expect(sentPrompt()).toContain(`follow ${DOCS_URL}`);
    expect(sentPrompt()).not.toContain("<documentation>");
    expect(scrape).not.toHaveBeenCalled();
  });

  it("makes the scrapeUrls tool report that scraping is not configured", async () => {
    const result = await scrapeUrls([DOCS_URL]);

    expect(result).toContain("URL scraping is not configured");
    expect(result).toContain("Do not call scrapeUrls again");
    expect(scrape).not.toHaveBeenCalled();
  });

  it("makes demoGenerate answer without scraped context", async () => {
    const prompt = `summarize ${DOCS_URL}`;
    await runDemoGenerate(prompt);

    expect(sentPrompt()).toBe(prompt);
    expect(scrape).not.toHaveBeenCalled();
  });
});

describe("when the SDK refuses the configured key", () => {
  let logged: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    setKey(API_KEY);
    logged = vi.spyOn(console, "error").mockImplementation(() => {});
    created.mockImplementation(() => {
      throw new Error("Invalid API key");
    });
  });

  afterEach(() => {
    logged.mockRestore();
    created.mockReset();
  });

  it("returns null, says why in the log and keeps the key out of it", async () => {
    const { getFirecrawl } = await import("@/lib/firecrawl");

    expect(getFirecrawl()).toBeNull();
    expect(logged).toHaveBeenCalledTimes(1);
    expect(String(logged.mock.calls[0])).toContain("Invalid API key");
    expect(String(logged.mock.calls[0])).not.toContain(API_KEY);
  });

  it("tries again on the next call", async () => {
    const { getFirecrawl } = await import("@/lib/firecrawl");
    expect(getFirecrawl()).toBeNull();

    created.mockReset();
    const client = getFirecrawl();

    expect(client).not.toBeNull();
    expect(getFirecrawl()).toBe(client);
  });

  it("still edits code when the instruction has a URL", async () => {
    const response = await quickEdit(`follow ${DOCS_URL}`);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ editedCode: "const x = 2;" });
    expect(sentPrompt()).not.toContain("<documentation>");
    expect(scrape).not.toHaveBeenCalled();
  });

  it("keeps the scrapeUrls tool and demoGenerate going", async () => {
    expect(await scrapeUrls([DOCS_URL])).toContain("URL scraping is not configured");

    const prompt = `summarize ${DOCS_URL}`;
    await runDemoGenerate(prompt);
    expect(sentPrompt()).toBe(prompt);
  });
});

describe("when a key is configured", () => {
  beforeEach(() => setKey(API_KEY));

  it("adds the scraped page to the quick edit", async () => {
    const response = await quickEdit(`follow ${DOCS_URL}`);

    expect(response.status).toBe(200);
    expect(sentPrompt()).toContain(
      `<documentation>\n<doc url="${DOCS_URL}">\n# Docs from ${DOCS_URL}\n</doc>\n</documentation>`,
    );
  });

  it("does not create a client for a quick edit without a URL", async () => {
    await quickEdit("make it 2");

    expect(created).not.toHaveBeenCalled();
  });

  it("uses one client for all requests", async () => {
    await quickEdit(`follow ${DOCS_URL}`);
    await quickEdit(`follow ${DOCS_URL}`);
    await scrapeUrls([DOCS_URL]);

    expect(scrape).toHaveBeenCalledTimes(3);
    expect(created).toHaveBeenCalledTimes(1);
  });

  it("gives up on a slow page before the editor gives up on the edit", async () => {
    await quickEdit(`follow ${DOCS_URL}`);

    const { timeout } = scrape.mock.calls[0][1];
    expect(timeout).toBeGreaterThan(0);
    expect(timeout).toBeLessThan(30_000);
  });

  it("still edits when the only page fails", async () => {
    const response = await quickEdit(`follow ${BROKEN_URL}`);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ editedCode: "const x = 2;" });
    expect(sentPrompt()).not.toContain("<documentation>");
  });

  it("still edits when the client throws before it sends anything", async () => {
    scrape.mockImplementation(() => {
      throw new TypeError("client is broken");
    });

    const response = await quickEdit(`follow ${DOCS_URL}`);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ editedCode: "const x = 2;" });
    expect(sentPrompt()).not.toContain("<documentation>");
  });

  it("keeps the page that worked when the other one fails", async () => {
    const response = await quickEdit(`follow ${BROKEN_URL} and ${DOCS_URL}`);

    expect(response.status).toBe(200);
    expect(sentPrompt()).toContain(`<doc url="${DOCS_URL}">`);
    expect(sentPrompt()).not.toContain(`<doc url="${BROKEN_URL}">`);
  });

  it("makes the scrapeUrls tool report a failed page next to the others", async () => {
    const result = (await scrapeUrls([BROKEN_URL, DOCS_URL])) as string;

    expect(JSON.parse(result)).toEqual([
      { url: BROKEN_URL, content: `Failed to scrape URL: ${BROKEN_URL}` },
      { url: DOCS_URL, content: `# Docs from ${DOCS_URL}` },
    ]);
    expect(result).not.toContain(API_KEY);
  });

  it("keeps demoGenerate going when a page fails", async () => {
    const prompt = `compare ${BROKEN_URL} with ${DOCS_URL}`;
    await runDemoGenerate(prompt);

    expect(sentPrompt()).toBe(
      `Context:\n# Docs from ${DOCS_URL}\n\nQuestion: ${prompt}`,
    );
  });
});
