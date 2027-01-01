import { describe, expect, it, vi } from "vitest";

// Mock @clerk/nextjs/server auth
let mockUserId: string | null = null;
vi.mock("@clerk/nextjs/server", () => ({
  auth: vi.fn(async () => ({
    userId: mockUserId,
  })),
}));

// Mock @ai-sdk/openai and ai
vi.mock("@ai-sdk/openai", () => ({
  openai: vi.fn(() => ({})),
}));

vi.mock("ai", () => ({
  generateText: vi.fn(async () => ({
    output: { editedCode: "// mocked edited code" },
  })),
  Output: {
    object: vi.fn(),
  },
}));

vi.mock("@/lib/firecrawl", () => ({
  getFirecrawl: () => null,
}));

vi.mock("@/lib/ai-rate-limit", () => ({
  enforceAiRateLimit: vi.fn(async () => null),
}));

import { POST } from "@/app/api/quick-edit/route";

describe("POST /api/quick-edit", () => {
  it("should return 401 when request is unauthenticated (no userId)", async () => {
    mockUserId = null;

    const request = new Request("http://localhost:3000/api/quick-edit", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        selectedCode: "const x = 1;",
        instruction: "make it 2",
      }),
    });

    const response = await POST(request);
    expect(response.status).toBe(401);

    const data = await response.json();
    expect(data).toEqual({ error: "Unauthorized" });
  });

  it("should return 400 when authenticated but selectedCode is missing", async () => {
    mockUserId = "user_test_123";

    const request = new Request("http://localhost:3000/api/quick-edit", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        instruction: "make it 2",
      }),
    });

    const response = await POST(request);
    expect(response.status).toBe(400);

    const data = await response.json();
    expect(data).toEqual({ error: "Selected code is required" });
  });

  it("should return 400 when authenticated but instruction is missing", async () => {
    mockUserId = "user_test_123";

    const request = new Request("http://localhost:3000/api/quick-edit", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        selectedCode: "const x = 1;",
      }),
    });

    const response = await POST(request);
    expect(response.status).toBe(400);

    const data = await response.json();
    expect(data).toEqual({ error: "Instruction is required" });
  });

  it.each([
    [{ selectedCode: 5, instruction: "make it 2" }, "Selected code must be a string"],
    [{ selectedCode: "const x = 1;", instruction: [] }, "Instruction must be a string"],
    [
      { selectedCode: "const x = 1;", instruction: "make it 2", fullCode: 5 },
      "Full code must be a string",
    ],
  ])("should return 400 for a field of the wrong type %j", async (body, error) => {
    const response = await POST(
      new Request("http://localhost:3000/api/quick-edit", {
        method: "POST",
        body: JSON.stringify(body),
      }),
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error });
  });

  it("should return 400 for malformed JSON body", async () => {
    mockUserId = "user_test_123";

    const request = new Request("http://localhost:3000/api/quick-edit", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{bad json",
    });

    const response = await POST(request);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "Invalid request body" });
  });

  it("should return 400 when fields are non-string types", async () => {
    mockUserId = "user_test_123";

    const cases = [
      { selectedCode: 123, instruction: "make it 2" },
      { selectedCode: "const x = 1;", fullCode: ["not a string"], instruction: "make it 2" },
      { selectedCode: "const x = 1;", instruction: { text: "make it 2" } },
    ];

    for (const payload of cases) {
      const request = new Request("http://localhost:3000/api/quick-edit", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });

      const response = await POST(request);
      expect(response.status).toBe(400);
    }
  });

  it("should return 400 when selectedCode, fullCode, or instruction exceeds size limits", async () => {
    mockUserId = "user_test_123";

    const oversizedCases = [
      { selectedCode: "a".repeat(50_001), instruction: "edit" },
      { selectedCode: "const x = 1;", fullCode: "b".repeat(200_001), instruction: "edit" },
      { selectedCode: "const x = 1;", instruction: "c".repeat(10_001) },
    ];

    for (const payload of oversizedCases) {
      const request = new Request("http://localhost:3000/api/quick-edit", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });

      const response = await POST(request);
      expect(response.status).toBe(400);
      const data = await response.json();
      expect(data.error).toContain("exceeds maximum size limit");
    }
  });

  it("should return 200 and editedCode for valid bounded payload", async () => {
    mockUserId = "user_test_123";

    const request = new Request("http://localhost:3000/api/quick-edit", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        selectedCode: "const x = 1;",
        fullCode: "export const x = 1;",
        instruction: "change 1 to 2",
      }),
    });

    const response = await POST(request);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ editedCode: "// mocked edited code" });
  });
});
