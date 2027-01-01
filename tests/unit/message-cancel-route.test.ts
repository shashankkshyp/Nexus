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

import { POST } from "@/app/api/messages/cancel/route";

const post = (body: string) =>
  POST(
    new Request("http://localhost:3000/api/messages/cancel", {
      method: "POST",
      body,
    }),
  );
const valid = JSON.stringify({ projectId: "proj_1" });

describe("POST /api/messages/cancel", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("NEXUS_CONVEX_INTERNAL_KEY", "test-internal-key");
    mockAuth.mockResolvedValue({ userId: "user_owner" });
    mockQuery.mockResolvedValue({ _id: "proj_1", ownerId: "user_owner" });
    mockMutation.mockResolvedValue({
      cancelled: [{ messageId: "msg_1", executionId: "exec_1" }, { messageId: "msg_2" }],
    });
    mockSend.mockResolvedValue({ ids: ["evt_1"] });
  });

  const expectNothingCancelled = () => {
    expect(mockMutation).not.toHaveBeenCalled();
    expect(mockSend).not.toHaveBeenCalled();
  };

  it.each(["", "{bad json", '{"projectId":'])(
    "returns 400 for malformed JSON %j",
    async (body) => {
      const response = await post(body);

      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: "Invalid JSON body" });
      expect(mockQuery).not.toHaveBeenCalled();
      expectNothingCancelled();
    },
  );

  it.each([null, [], {}, { projectId: 5 }, { projectId: null }])(
    "returns 400 for a missing or non-string projectId %j",
    async (body) => {
      const response = await post(JSON.stringify(body));

      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: "Invalid request body" });
      expect(mockQuery).not.toHaveBeenCalled();
      expectNothingCancelled();
    },
  );

  it("returns 401 without a user, even for malformed JSON", async () => {
    mockAuth.mockResolvedValue({ userId: null });
    expect((await post("{bad json")).status).toBe(401);
    expectNothingCancelled();
  });

  it("returns 404 for an unknown project", async () => {
    mockQuery.mockResolvedValue(null);
    expect((await post(valid)).status).toBe(404);
    expectNothingCancelled();
  });

  it("returns 403 for somebody else's project", async () => {
    mockQuery.mockResolvedValue({ _id: "proj_1", ownerId: "user_other" });
    expect((await post(valid)).status).toBe(403);
    expectNothingCancelled();
  });

  it("still cancels every processing message of an owned project", async () => {
    const response = await post(valid);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      success: true,
      cancelled: true,
      messageIds: ["msg_1", "msg_2"],
    });
    expect(mockSend.mock.calls.map(([event]) => event)).toEqual([
      { name: "message/cancel", data: { messageId: "msg_1", executionId: "exec_1" } },
      { name: "message/cancel", data: { messageId: "msg_2" } },
    ]);
  });
});
