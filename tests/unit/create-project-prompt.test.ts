import { beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_PROJECT_PROMPT_LENGTH } from "@/features/projects/utils/project-prompt";

const mocks = vi.hoisted(() => ({
  mutation: vi.fn(),
  send: vi.fn(),
  rateLimit: vi.fn(),
}));

vi.mock("@clerk/nextjs/server", () => ({ auth: async () => ({ userId: "user" }) }));
vi.mock("@/lib/convex-client", () => ({ convex: { mutation: mocks.mutation } }));
vi.mock("@/lib/ai-rate-limit", () => ({ enforceAiRateLimit: mocks.rateLimit }));
vi.mock("@/inngest/client", () => ({ inngest: { send: mocks.send } }));
vi.mock("../../convex/_generated/api", () => ({
  api: { system: {
    createProjectWithConversation: "createProjectWithConversation",
    createMessage: "createMessage",
  } },
}));

import { POST } from "@/app/api/projects/create-with-prompt/route";

describe("create project with prompt", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("NEXUS_CONVEX_INTERNAL_KEY", "test");
    mocks.rateLimit.mockResolvedValue(null);
    mocks.mutation.mockResolvedValueOnce({ projectId: "project", conversationId: "conversation" })
      .mockResolvedValueOnce("user-message").mockResolvedValueOnce("assistant-message");
  });

  it.each(["", "  ", "a".repeat(MAX_PROJECT_PROMPT_LENGTH + 1)])("rejects invalid prompts", async (prompt) => {
    const response = await POST(new Request("http://localhost", {
      method: "POST", body: JSON.stringify({ prompt }),
    }));
    expect(response.status).toBe(400);
    expect(mocks.mutation).not.toHaveBeenCalled();
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("creates one project and conversation at the boundary", async () => {
    const response = await POST(new Request("http://localhost", {
      method: "POST", body: JSON.stringify({ prompt: "a".repeat(MAX_PROJECT_PROMPT_LENGTH) }),
    }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ projectId: "project" });
    expect(mocks.mutation.mock.calls.filter(([name]) => name === "createProjectWithConversation")).toHaveLength(1);
    expect(mocks.send).toHaveBeenCalledTimes(1);
  });
});
