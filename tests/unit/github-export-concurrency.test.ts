import { beforeEach, describe, expect, it, vi } from "vitest";
import { getFunctionName } from "convex/server";

vi.mock("@clerk/nextjs/server", () => ({
  auth: vi.fn(async () => ({ userId: "user_owner" })),
  clerkClient: vi.fn(async () => ({
    users: {
      getUserOauthAccessToken: vi.fn(async () => ({ data: [{ token: "gho_mock_token" }] })),
    },
  })),
}));

const mockInngestSend = vi.fn();
vi.mock("@/inngest/client", () => ({
  inngest: { send: (event: unknown) => mockInngestSend(event) },
}));

const mockConvexQuery = vi.fn();
const mockConvexMutation = vi.fn();
vi.mock("@/lib/convex-client", () => ({
  convex: {
    query: (...args: unknown[]) => mockConvexQuery(...args),
    mutation: (...args: unknown[]) => mockConvexMutation(...args),
  },
}));

import * as system from "@/../convex/system";
import { POST as startExport } from "@/app/api/github/export/route";
import { POST as cancelExport } from "@/app/api/github/export/cancel/route";
import { POST as resetExport } from "@/app/api/github/export/reset/route";

const PROJECT_ID = "proj_296";
const INTERNAL_KEY = "test-internal-key";

type Row = Record<string, unknown>;
type Handler = (ctx: unknown, args: Row) => Promise<Row>;

let project: Row;

const ctx = {
  db: {
    get: async () => ({ ...project }),
    patch: async (_table: string, _id: string, changes: Row) => {
      project = { ...project, ...changes };
    },
  },
};

// Runs the real Convex handlers one at a time, like Convex's serializable transactions.
let transactions: Promise<unknown> = Promise.resolve();
const runMutation = (name: string, args: Row): Promise<Row> => {
  const { _handler } = (system as unknown as Record<string, { _handler: Handler }>)[name];
  const result = transactions.then(() => _handler(ctx, args));
  transactions = result.catch(() => undefined);
  return result;
};

const request = (body: Row) =>
  new Request("http://localhost:3000/api/github/export", {
    method: "POST",
    body: JSON.stringify({ projectId: PROJECT_ID, ...body }),
  });
const startCreate = () => startExport(request({ repoName: "nexus-app" }));
const sentEvents = (name: string) =>
  mockInngestSend.mock.calls.map(([event]) => event).filter((event) => event.name === name);

describe("Issue #296 - one active GitHub export per project", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.NEXUS_CONVEX_INTERNAL_KEY = INTERNAL_KEY;
    transactions = Promise.resolve();
    project = { _id: PROJECT_ID, ownerId: "user_owner", name: "Nexus App" };
    mockInngestSend.mockResolvedValue({ ids: ["evt_1"] });
    mockConvexQuery.mockImplementation(async () => ({ ...project }));
    mockConvexMutation.mockImplementation(
      (ref: Parameters<typeof getFunctionName>[0], args: Row) =>
        runMutation(getFunctionName(ref).split(":")[1], args),
    );
  });

  it("starts exactly one run for overlapping requests", async () => {
    const responses = await Promise.all([startCreate(), startCreate(), startCreate()]);

    expect(responses.map((response) => response.status).sort()).toEqual([200, 409, 409]);
    const started = await responses.find((response) => response.status === 200)!.json();
    const rejected = await responses.find((response) => response.status === 409)!.json();

    expect(rejected.reason).toBe("export_in_progress");
    expect(rejected.error).toContain("already running");
    expect(project).toMatchObject({ exportStatus: "exporting", exportRunId: started.exportRunId });
    expect(sentEvents("github/export.repo")).toHaveLength(1);
    expect(sentEvents("github/export.repo")[0].data.exportRunId).toBe(started.exportRunId);
  });

  it("leaves the active run untouched when a sync is rejected", async () => {
    project = {
      ...project,
      exportStatus: "exporting",
      exportRunId: "run_active",
      exportMode: "create",
      exportRepoOwner: "octocat",
      exportRepoName: "nexus-app",
      exportProgress: { exportRunId: "run_active", status: "running", processedFiles: 5 },
    };
    const before = { ...project };

    const response = await startExport(request({ mode: "sync" }));

    expect(response.status).toBe(409);
    expect(project).toEqual(before);
    expect(mockInngestSend).not.toHaveBeenCalled();
  });

  it.each(["completed", "failed", "cancelled"])("allows a new run after a %s export", async (status) => {
    project = { ...project, exportStatus: status, exportRunId: "run_old" };

    const response = await startCreate();

    expect(response.status).toBe(200);
    const { exportRunId } = await response.json();
    expect(exportRunId).not.toBe("run_old");
    expect(project).toMatchObject({ exportStatus: "exporting", exportRunId });
  });

  it("allows a retry after cancelling and ignores late updates from the cancelled run", async () => {
    const first = await (await startCreate()).json();
    expect((await cancelExport(request({}))).status).toBe(200);
    const second = await (await startCreate()).json();

    const late = await runMutation("updateExportStatus", {
      internalKey: INTERNAL_KEY,
      projectId: PROJECT_ID,
      exportRunId: first.exportRunId,
      status: "completed",
      repoUrl: "https://github.com/octocat/old",
    });

    expect(late).toEqual({ updated: false, reason: "stale_run" });
    expect(project).toMatchObject({ exportStatus: "exporting", exportRunId: second.exportRunId });
    expect(project.exportRepoUrl).toBeUndefined();
  });

  it("stops the active worker when a running export is reset", async () => {
    const { exportRunId } = await (await startCreate()).json();

    expect((await resetExport(request({}))).status).toBe(200);

    expect(sentEvents("github/export.cancel")).toEqual([
      { name: "github/export.cancel", data: { projectId: PROJECT_ID, exportRunId } },
    ]);
    expect(project.exportStatus).toBeUndefined();
    expect((await startCreate()).status).toBe(200);
  });

  it("does not send a cancellation when resetting a finished export", async () => {
    project = { ...project, exportStatus: "completed", exportRunId: "run_done" };

    expect((await resetExport(request({}))).status).toBe(200);

    expect(project.exportRunId).toBeUndefined();
    expect(mockInngestSend).not.toHaveBeenCalled();
  });

  it("does not let a late reset wipe a newer run", async () => {
    project = { ...project, exportStatus: "exporting", exportRunId: "run_new" };
    // The reset read the project before run_new replaced the failed run.
    mockConvexQuery.mockResolvedValueOnce({
      ...project,
      exportStatus: "failed",
      exportRunId: "run_old",
    });

    const response = await resetExport(request({}));

    expect(response.status).toBe(409);
    expect((await response.json()).reason).toBe("stale_run");
    expect(project).toMatchObject({ exportStatus: "exporting", exportRunId: "run_new" });
  });

  it("releases the project when the export job cannot be dispatched", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    mockInngestSend.mockRejectedValueOnce(new Error("Inngest unavailable"));

    const response = await startCreate();

    expect(response.status).toBe(500);
    expect(project.exportStatus).toBe("failed");
    expect((await startCreate()).status).toBe(200);
    consoleError.mockRestore();
  });
});
