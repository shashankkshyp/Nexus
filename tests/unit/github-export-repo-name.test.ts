import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockAuth, mockQuery, mockMutation, mockSend } = vi.hoisted(() => ({
  mockAuth: vi.fn(),
  mockQuery: vi.fn(),
  mockMutation: vi.fn(),
  mockSend: vi.fn(),
}));

vi.mock("@clerk/nextjs/server", () => ({ auth: mockAuth, clerkClient: vi.fn(async () => ({
    users: {
      getUserOauthAccessToken: vi.fn(async () => ({ data: [{ token: "gho_mock_token" }] })),
    },
  })), }));
vi.mock("@/lib/convex-client", () => ({
  convex: { query: mockQuery, mutation: mockMutation },
}));
vi.mock("@/inngest/client", () => ({ inngest: { send: mockSend } }));

import { POST } from "@/app/api/github/export/route";

const post = (body: string) =>
  POST(
    new Request("http://localhost:3000/api/github/export", { method: "POST", body }),
  );
const exportAs = (repoName: unknown) =>
  post(JSON.stringify({ projectId: "proj_1", repoName }));

describe("POST /api/github/export repository names", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("NEXUS_CONVEX_INTERNAL_KEY", "test-internal-key");
    mockAuth.mockResolvedValue({ userId: "user_owner" });
    mockQuery.mockResolvedValue({ _id: "proj_1", ownerId: "user_owner" });
    mockMutation.mockResolvedValue({ started: true });
    mockSend.mockResolvedValue({ ids: ["evt_1"] });
  });

  it.each([
    ["my repo", "Only alphanumeric"],
    ["owner/repo", "Only alphanumeric"],
    ["../repo", "Only alphanumeric"],
    ["café", "Only alphanumeric"],
    ["repo\n", "Only alphanumeric"],
    [".", "reserved"],
    ["..", "reserved"],
    ["a".repeat(101), "too long"],
    ["", "required"],
    [undefined, "required"],
  ])("rejects %j with a clear 400", async (repoName, message) => {
    const response = await exportAs(repoName);

    expect(response.status).toBe(400);
    expect((await response.json()).error).toContain(message);
    expect(mockQuery).not.toHaveBeenCalled();
    expect(mockMutation).not.toHaveBeenCalled();
    expect(mockSend).not.toHaveBeenCalled();
  });

  it.each(["nexus-app", "Nexus_App", "app.v2", ".github", "...", "7", "a".repeat(100)])(
    "sends %j to the export unchanged",
    async (repoName) => {
      const response = await exportAs(repoName);

      expect(response.status).toBe(200);
      expect(mockSend).toHaveBeenCalledOnce();
      expect(mockSend.mock.calls[0][0].data.repoName).toBe(repoName);
    },
  );

  it("returns 400 for malformed JSON and for other invalid fields", async () => {
    const malformed = await post("{bad json");
    expect(malformed.status).toBe(400);
    expect(await malformed.json()).toEqual({ error: "Invalid JSON body" });

    const wrongField = await post(JSON.stringify({ projectId: 5, repoName: "app" }));
    expect(wrongField.status).toBe(400);
    expect(await wrongField.json()).toEqual({ error: "Invalid request body" });
    expect(mockSend).not.toHaveBeenCalled();
  });
});
