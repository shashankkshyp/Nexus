import { describe, expect, it, vi, beforeEach } from "vitest";

// Mock @clerk/nextjs/server auth + client
let mockUserId: string | null = null;
vi.mock("@clerk/nextjs/server", () => ({
  auth: vi.fn(async () => ({
    userId: mockUserId,
  })),
  clerkClient: vi.fn(async () => ({
    users: {
      getUserOauthAccessToken: vi.fn(async () => ({
        data: [{ token: "gh-token" }],
      })),
    },
  })),
}));

// Mock inngest
const mockInngestSend = vi.fn();
vi.mock("@/inngest/client", () => ({
  inngest: {
    send: (args: unknown) => mockInngestSend(args),
  },
}));

// Mock convex
const mockConvexQuery = vi.fn();
const mockConvexMutation = vi.fn();
vi.mock("@/lib/convex-client", () => ({
  convex: {
    query: (...args: unknown[]) => mockConvexQuery(...args),
    mutation: (...args: unknown[]) => mockConvexMutation(...args),
  },
}));

// Mock AI rate limiter (never limited in these tests)
vi.mock("@/lib/ai-rate-limit", () => ({
  enforceAiRateLimit: vi.fn(async () => null),
}));

import { POST as postMessage } from "@/app/api/messages/route";
import { POST as cancelMessage } from "@/app/api/messages/cancel/route";
import { POST as postGithubExport } from "@/app/api/github/export/route";

const jsonRequest = (path: string, body: string) =>
  new Request(`http://localhost:3000${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body,
  });

describe("Malformed JSON handling across API routes (Issue #258)", () => {
  const originalEnv = process.env;

  beforeEach(() => {
    vi.clearAllMocks();
    process.env = { ...originalEnv, NEXUS_CONVEX_INTERNAL_KEY: "test-internal-key" };
    mockUserId = "user_1";
    mockInngestSend.mockResolvedValue({ ids: ["evt_1"] });
  });

  describe("POST /api/messages", () => {
    it("returns 400 for malformed JSON without touching Convex or Inngest", async () => {
      const response = await postMessage(jsonRequest("/api/messages", "{invalid"));

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toEqual({
        error: "Invalid JSON body",
      });
      expect(mockConvexQuery).not.toHaveBeenCalled();
      expect(mockConvexMutation).not.toHaveBeenCalled();
      expect(mockInngestSend).not.toHaveBeenCalled();
    });

    it("returns 400 for invalid fields without side effects", async () => {
      const response = await postMessage(
        jsonRequest("/api/messages", JSON.stringify({ conversationId: "conv_1" }))
      );

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toEqual({
        error: "Invalid request body",
      });
      expect(mockConvexQuery).not.toHaveBeenCalled();
      expect(mockConvexMutation).not.toHaveBeenCalled();
      expect(mockInngestSend).not.toHaveBeenCalled();
    });

    it("accepts a valid request and sends the message event", async () => {
      mockConvexQuery
        .mockResolvedValueOnce({ projectId: "proj_1" })
        .mockResolvedValueOnce({ ownerId: "user_1" });
      mockConvexMutation.mockResolvedValue({
        assistantMessageId: "msg_1",
        cancelledMessages: [],
      });

      const response = await postMessage(
        jsonRequest(
          "/api/messages",
          JSON.stringify({ conversationId: "conv_1", message: "Hello" })
        )
      );

      expect(response.status).toBe(200);
      const data = await response.json();
      expect(data.success).toBe(true);
      expect(data.eventId).toBe("evt_1");
      expect(data.messageId).toBe("msg_1");
      expect(mockInngestSend).toHaveBeenCalledWith(
        expect.objectContaining({ name: "message/sent" })
      );
    });
  });

  describe("POST /api/messages/cancel", () => {
    it("returns 400 for malformed JSON without touching Convex or Inngest", async () => {
      const response = await cancelMessage(
        jsonRequest("/api/messages/cancel", "not-json")
      );

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toEqual({
        error: "Invalid JSON body",
      });
      expect(mockConvexQuery).not.toHaveBeenCalled();
      expect(mockConvexMutation).not.toHaveBeenCalled();
      expect(mockInngestSend).not.toHaveBeenCalled();
    });

    it("returns 400 for invalid fields without side effects", async () => {
      const response = await cancelMessage(
        jsonRequest("/api/messages/cancel", JSON.stringify({}))
      );

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toEqual({
        error: "Invalid request body",
      });
      expect(mockConvexQuery).not.toHaveBeenCalled();
      expect(mockConvexMutation).not.toHaveBeenCalled();
      expect(mockInngestSend).not.toHaveBeenCalled();
    });

    it("accepts a valid request for the project owner", async () => {
      mockConvexQuery.mockResolvedValue({ ownerId: "user_1" });
      mockConvexMutation.mockResolvedValue({ cancelled: [] });

      const response = await cancelMessage(
        jsonRequest(
          "/api/messages/cancel",
          JSON.stringify({ projectId: "proj_1" })
        )
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({
        success: true,
        cancelled: false,
      });
      expect(mockInngestSend).not.toHaveBeenCalled();
    });
  });

  describe("POST /api/github/export", () => {
    it("returns 400 for malformed JSON without touching Convex or Inngest", async () => {
      const response = await postGithubExport(
        jsonRequest("/api/github/export", "{broken")
      );

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toEqual({
        error: "Invalid JSON body",
      });
      expect(mockConvexQuery).not.toHaveBeenCalled();
      expect(mockConvexMutation).not.toHaveBeenCalled();
      expect(mockInngestSend).not.toHaveBeenCalled();
    });

    it("returns 400 for invalid fields without side effects", async () => {
      const response = await postGithubExport(
        jsonRequest(
          "/api/github/export",
          JSON.stringify({ projectId: "proj_1" })
        )
      );

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toEqual({
        error: "Invalid request body",
      });
      expect(mockConvexQuery).not.toHaveBeenCalled();
      expect(mockConvexMutation).not.toHaveBeenCalled();
      expect(mockInngestSend).not.toHaveBeenCalled();
    });

    it("accepts a valid create request for the project owner", async () => {
      mockConvexQuery.mockResolvedValue({ ownerId: "user_1" });
      mockConvexMutation.mockResolvedValue({ started: true });
      mockInngestSend.mockResolvedValue({ ids: ["evt-export"] });

      const response = await postGithubExport(
        jsonRequest(
          "/api/github/export",
          JSON.stringify({ projectId: "proj_1", repoName: "my-repo" })
        )
      );

      expect(response.status).toBe(200);
      const data = await response.json();
      expect(data.success).toBe(true);
      expect(data.eventId).toBe("evt-export");
      expect(mockInngestSend).toHaveBeenCalledWith(
        expect.objectContaining({ name: "github/export.repo" })
      );
    });
  });
});
