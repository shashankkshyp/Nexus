import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const {
  mockAuth,
  mockGetOauthToken,
  mockConvexMutation,
  mockInngestSend,
} = vi.hoisted(() => ({
  mockAuth: vi.fn(),
  mockGetOauthToken: vi.fn(),
  mockConvexMutation: vi.fn(),
  mockInngestSend: vi.fn(),
}));

vi.mock("@clerk/nextjs/server", () => ({
  auth: mockAuth,
  clerkClient: async () => ({
    users: {
      getUserOauthAccessToken: mockGetOauthToken,
    },
  }),
}));

vi.mock("@/lib/convex-client", () => ({
  convex: {
    mutation: mockConvexMutation,
  },
}));

vi.mock("@/inngest/client", () => ({
  inngest: {
    send: mockInngestSend,
  },
}));

vi.mock("../../convex/_generated/api", () => ({
  api: {
    system: {
      resetImportForRetry: "system:resetImportForRetry",
      updateImportStatus: "system:updateImportStatus",
      updateImportProgress: "system:updateImportProgress",
    },
  },
}));

vi.mock("../../convex/_generated/server", () => ({
  query: (config: unknown) => config,
  mutation: (config: unknown) => config,
}));

import { POST } from "@/app/api/github/import/retry/route";
import { resetImportForRetry } from "../../convex/system";

type Handler = (ctx: unknown, args: Record<string, unknown>) => Promise<unknown>;
const resetHandler = (resetImportForRetry as unknown as { handler: Handler }).handler;

function makeRequest(body: unknown) {
  return new Request("http://localhost/api/github/import/retry", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("NEXUS_CONVEX_INTERNAL_KEY", "test-internal-key");
  mockAuth.mockResolvedValue({ userId: "user_1" });
  mockGetOauthToken.mockResolvedValue({ data: [{ token: "gho_secret_token" }] });
  mockConvexMutation.mockResolvedValue({ owner: "octocat", repo: "hello-world" });
  mockInngestSend.mockResolvedValue({ ids: ["evt_1"] });
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("POST /api/github/import/retry", () => {
  it("returns 401 when unauthenticated", async () => {
    mockAuth.mockResolvedValueOnce({ userId: null });
    const res = await POST(makeRequest({ projectId: "proj_1" }));
    expect(res.status).toBe(401);
    expect(mockConvexMutation).not.toHaveBeenCalled();
    expect(mockInngestSend).not.toHaveBeenCalled();
  });

  it("returns 400 for malformed JSON or missing projectId", async () => {
    expect((await POST(makeRequest("{bad json"))).status).toBe(400);
    expect((await POST(makeRequest({ projectId: "   " }))).status).toBe(400);
  });

  it("returns 400 with reconnect error when GitHub token is unavailable", async () => {
    mockGetOauthToken.mockResolvedValueOnce({ data: [] });
    const res = await POST(makeRequest({ projectId: "proj_1" }));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: "GitHub not connected. Please reconnect your GitHub account.",
    });
    expect(mockConvexMutation).not.toHaveBeenCalled();
    expect(mockInngestSend).not.toHaveBeenCalled();
  });

  it("maps Convex ownership/status errors to proper HTTP statuses", async () => {
    mockConvexMutation.mockRejectedValueOnce(new Error("Project not found"));
    expect((await POST(makeRequest({ projectId: "proj_1" }))).status).toBe(404);

    mockConvexMutation.mockRejectedValueOnce(new Error("Unauthorized"));
    expect((await POST(makeRequest({ projectId: "proj_1" }))).status).toBe(403);

    mockConvexMutation.mockRejectedValueOnce(
      new Error("Only failed imports can be retried"),
    );
    expect((await POST(makeRequest({ projectId: "proj_1" }))).status).toBe(409);

    mockConvexMutation.mockRejectedValueOnce(
      new Error("Import source metadata is missing"),
    );
    expect((await POST(makeRequest({ projectId: "proj_1" }))).status).toBe(400);
  });

  it("resets import state and dispatches github/import.repo without persisting or sending token", async () => {
    const res = await POST(makeRequest({ projectId: "proj_1" }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      success: true,
      projectId: "proj_1",
      eventId: "evt_1",
    });

    expect(mockConvexMutation).toHaveBeenCalledWith("system:resetImportForRetry", {
      internalKey: "test-internal-key",
      projectId: "proj_1",
      userId: "user_1",
    });

    expect(mockInngestSend).toHaveBeenCalledWith({
      name: "github/import.repo",
      data: {
        owner: "octocat",
        repo: "hello-world",
        projectId: "proj_1",
        userId: "user_1",
      },
    });
    expect(JSON.stringify(mockInngestSend.mock.calls[0])).not.toContain(
      "gho_secret_token",
    );
  });

  it("restores failed status if Inngest dispatch fails", async () => {
    mockInngestSend.mockRejectedValueOnce(new Error("Inngest unavailable"));
    const res = await POST(makeRequest({ projectId: "proj_1" }));
    expect(res.status).toBe(502);
    expect(mockConvexMutation).toHaveBeenCalledWith("system:updateImportStatus", {
      internalKey: "test-internal-key",
      projectId: "proj_1",
      status: "failed",
    });
    expect(mockConvexMutation).toHaveBeenCalledWith(
      "system:updateImportProgress",
      expect.objectContaining({
        projectId: "proj_1",
        progress: expect.objectContaining({
          status: "failed",
          errorMessage: "Inngest unavailable",
        }),
      }),
    );
  });
});

describe("convex/system resetImportForRetry", () => {
  function makeCtx(project: Record<string, unknown> | null) {
    const patch = vi.fn();
    return {
      patch,
      ctx: {
        db: {
          get: async () => project,
          patch,
        },
      },
    };
  }

  it("resets stale progress and status to importing/pending on retry", async () => {
    const { ctx, patch } = makeCtx({
      _id: "proj_1",
      ownerId: "user_1",
      importStatus: "failed",
      importSource: { owner: "octocat", repo: "hello-world" },
      importProgress: {
        status: "failed",
        totalFiles: 20,
        processedFiles: 12,
        successfulFiles: 10,
        failedFiles: 2,
        skippedFiles: 0,
        currentBatch: 1,
        totalBatches: 2,
        errorMessage: "Rate limited",
        updatedAt: 1,
      },
    });

    const source = await resetHandler(ctx, {
      internalKey: "test-internal-key",
      projectId: "proj_1",
      userId: "user_1",
    });
    expect(source).toEqual({ owner: "octocat", repo: "hello-world" });
    expect(patch).toHaveBeenCalledWith(
      "projects",
      "proj_1",
      expect.objectContaining({
        importStatus: "importing",
        importProgress: expect.objectContaining({
          status: "pending",
          totalFiles: 0,
          processedFiles: 0,
          successfulFiles: 0,
          failedFiles: 0,
          skippedFiles: 0,
          currentBatch: 0,
          totalBatches: 0,
          errorMessage: undefined,
        }),
      }),
    );
  });

  it("rejects unauthorized, non-failed, and missing-source retries", async () => {
    await expect(
      resetHandler(makeCtx(null).ctx, {
        internalKey: "test-internal-key",
        projectId: "proj_1",
        userId: "user_1",
      }),
    ).rejects.toThrow("Project not found");

    await expect(
      resetHandler(
        makeCtx({
          ownerId: "someone_else",
          importStatus: "failed",
          importSource: { owner: "a", repo: "b" },
        }).ctx,
        { internalKey: "test-internal-key", projectId: "proj_1", userId: "user_1" },
      ),
    ).rejects.toThrow("Unauthorized");

    await expect(
      resetHandler(
        makeCtx({
          ownerId: "user_1",
          importStatus: "importing",
          importSource: { owner: "a", repo: "b" },
        }).ctx,
        { internalKey: "test-internal-key", projectId: "proj_1", userId: "user_1" },
      ),
    ).rejects.toThrow("Only failed imports can be retried");

    await expect(
      resetHandler(
        makeCtx({
          ownerId: "user_1",
          importStatus: "failed",
        }).ctx,
        { internalKey: "test-internal-key", projectId: "proj_1", userId: "user_1" },
      ),
    ).rejects.toThrow("Import source metadata is missing");
  });
});
