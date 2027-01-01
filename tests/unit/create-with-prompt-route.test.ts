import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockAuth, mockQuery, mockMutation, mockSend } = vi.hoisted(() => ({
  mockAuth: vi.fn(),
  mockQuery: vi.fn(),
  mockMutation: vi.fn(),
  mockSend: vi.fn(),
}));

vi.mock("@clerk/nextjs/server", () => ({ auth: mockAuth }));
vi.mock("@/lib/convex-client", () => ({
  convex: { query: mockQuery, mutation: mockMutation },
}));
vi.mock("@/inngest/client", () => ({ inngest: { send: mockSend } }));
vi.mock("@/lib/ai-rate-limit", () => ({
  enforceAiRateLimit: vi.fn(async () => null),
}));

import { POST } from "@/app/api/projects/create-with-prompt/route";

const post = (body: string) =>
  POST(
    new Request("http://localhost:3000/api/projects/create-with-prompt", {
      method: "POST",
      body,
    }),
  );

describe("POST /api/projects/create-with-prompt", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("NEXUS_CONVEX_INTERNAL_KEY", "test-internal-key");
    mockAuth.mockResolvedValue({ userId: "user_1" });
    mockMutation
      .mockReset()
      .mockResolvedValueOnce({ projectId: "proj_1", conversationId: "conv_1" })
      .mockResolvedValueOnce("msg_user")
      .mockResolvedValueOnce("msg_assistant");
    mockSend.mockResolvedValue({ ids: ["evt_1"] });
  });

  it.each(["", "{bad json", '{"prompt":'])("returns 400 for malformed JSON %j", async (body) => {
    const response = await post(body);

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "Invalid JSON body" });
    expect(mockMutation).not.toHaveBeenCalled();
    expect(mockSend).not.toHaveBeenCalled();
  });

  it.each([null, [], {}, { prompt: 5 }, { prompt: "   " }])(
    "returns 400 for valid JSON with the wrong shape %j",
    async (body) => {
      const response = await post(JSON.stringify(body));

      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: "Invalid request body" });
      expect(mockMutation).not.toHaveBeenCalled();
    },
  );

  it("checks authentication before the body", async () => {
    mockAuth.mockResolvedValue({ userId: null });
    expect((await post("{bad json")).status).toBe(401);
  });

  it("still creates the project for a valid prompt", async () => {
    const response = await post(JSON.stringify({ prompt: "Build a todo app" }));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ projectId: "proj_1" });
    expect(mockSend).toHaveBeenCalledWith({
      name: "message/sent",
      data: {
        messageId: "msg_assistant",
        conversationId: "conv_1",
        projectId: "proj_1",
        message: "Build a todo app",
      },
    });
  });
});
