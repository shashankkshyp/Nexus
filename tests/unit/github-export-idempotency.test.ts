import { beforeEach, describe, expect, it, vi } from "vitest";

// Mock @clerk/nextjs/server auth & clerkClient
let mockUserId: string | null = "user_owner_123";
vi.mock("@clerk/nextjs/server", () => ({
  auth: vi.fn(async () => ({ userId: mockUserId })),
  clerkClient: vi.fn(async () => ({
    users: {
      getUserOauthAccessToken: vi.fn(async () => ({
        data: [{ token: "gho_mock_token" }],
      })),
    },
  })),
}));

// Mock inngest client capturing createFunction handlers
const mockInngestSend = vi.fn();
vi.mock("@/inngest/client", () => ({
  inngest: {
    send: (args: unknown) => mockInngestSend(args),
    createFunction: (config: unknown, trigger: unknown, handler: unknown) => ({
      config,
      trigger,
      handler,
    }),
  },
}));

// In-memory Convex project store for transactional simulation
interface MockProgress {
  exportRunId?: string;
  status: "pending" | "running" | "completed" | "failed" | "cancelled";
  phase?: string;
  treeSha?: string;
  commitSha?: string;
  retryable?: boolean;
  totalFiles: number;
  processedFiles: number;
  successfulFiles: number;
  failedFiles: number;
  skippedFiles: number;
  currentBatch: number;
  totalBatches: number;
  errorMessage?: string;
  updatedAt: number;
}

interface MockProject {
  _id: string;
  ownerId: string;
  name: string;
  exportRunId?: string;
  exportStatus?: "exporting" | "completed" | "failed" | "cancelled";
  exportMode?: "create" | "sync";
  exportRepoUrl?: string;
  exportRepoOwner?: string;
  exportRepoName?: string;
  exportRepoId?: number;
  exportRepoBranch?: string;
  exportProgress?: MockProgress;
  updatedAt?: number;
}

const mockProjects = new Map<string, MockProject>();
let mockFiles: Array<{
  _id: string;
  name: string;
  type: "file" | "folder";
  content?: string;
  parentId?: string;
  storageUrl: string | null;
}> = [];

const mockConvexQuery = vi.fn();
const mockConvexMutation = vi.fn();

vi.mock("@/lib/convex-client", () => ({
  convex: {
    query: (...args: unknown[]) => mockConvexQuery(...args),
    mutation: (...args: unknown[]) => mockConvexMutation(...args),
  },
}));

// Mock Octokit calls
const mockGetAuthenticated = vi.fn();
const mockCreateForAuthenticatedUser = vi.fn();
const mockGetRepo = vi.fn();
const mockGetRef = vi.fn();
const mockCreateBlob = vi.fn();
const mockCreateTree = vi.fn();
const mockCreateCommit = vi.fn();
const mockUpdateRef = vi.fn();

vi.mock("octokit", () => ({
  Octokit: class MockOctokit {
    rest = {
      users: { getAuthenticated: mockGetAuthenticated },
      repos: {
        createForAuthenticatedUser: mockCreateForAuthenticatedUser,
        get: mockGetRepo,
      },
      git: {
        getRef: mockGetRef,
        createBlob: mockCreateBlob,
        createTree: mockCreateTree,
        createCommit: mockCreateCommit,
        updateRef: mockUpdateRef,
      },
    };
  },
}));

// Mock ky
vi.mock("ky", () => ({
  default: {
    get: vi.fn(),
  },
}));

import { getFunctionName } from "convex/server";
import {
  evaluateExportProgressUpdate,
  evaluateExportStatusTransition,
} from "@/../convex/system";
import {
  checkExportRunActive,
  exportToGithub,
} from "@/features/projects/inngest/export-to-github";
import { POST as startExportRoute } from "@/app/api/github/export/route";
import { POST as cancelExportRoute } from "@/app/api/github/export/cancel/route";
import { POST as resetExportRoute } from "@/app/api/github/export/reset/route";

type StepMock = {
  run: <T>(name: string, fn: () => Promise<T>) => Promise<T>;
  sleep: (name: string, duration: string) => Promise<void>;
};

const createStepMock = (onStep?: (name: string) => void): StepMock => ({
  run: async <T>(name: string, fn: () => Promise<T>) => {
    onStep?.(name);
    return await fn();
  },
  sleep: async (name: string) => {
    onStep?.(`sleep:${name}`);
  },
});

const getExportHandler = () => {
  const fnObj = exportToGithub as unknown as {
    handler: (ctx: {
      event: { data: Record<string, unknown> };
      step: StepMock;
    }) => Promise<Record<string, unknown>>;
    config: {
      onFailure: (ctx: {
        event: { data: { event: { data: Record<string, unknown> }; error?: { message?: string } } };
        step: StepMock;
      }) => Promise<void>;
    };
  };
  return fnObj;
};

describe("Issue #283 - Idempotent & Transactional GitHub Export State", () => {
  const PROJECT_ID = "proj_283";
  const INTERNAL_KEY = "test-internal-key";

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.NEXUS_CONVEX_INTERNAL_KEY = INTERNAL_KEY;
    mockUserId = "user_owner_123";
    mockProjects.clear();
    mockProjects.set(PROJECT_ID, {
      _id: PROJECT_ID,
      ownerId: "user_owner_123",
      name: "Nexus App",
    });

    mockFiles = [
      {
        _id: "file_1",
        name: "index.ts",
        type: "file",
        content: "console.log('hello');",
        storageUrl: null,
      },
    ];

    mockInngestSend.mockResolvedValue({ ids: ["evt_1"] });
    mockGetAuthenticated.mockResolvedValue({ data: { login: "vanshchaudharyx" } });
    mockCreateForAuthenticatedUser.mockResolvedValue({
      data: {
        id: 101,
        name: "nexus-app",
        owner: { login: "vanshchaudharyx" },
        html_url: "https://github.com/vanshchaudharyx/nexus-app",
        default_branch: "main",
      },
    });
    mockGetRepo.mockResolvedValue({
      data: {
        id: 101,
        name: "nexus-app",
        owner: { login: "vanshchaudharyx" },
        html_url: "https://github.com/vanshchaudharyx/nexus-app",
        default_branch: "main",
        permissions: { push: true },
      },
    });
    mockGetRef.mockResolvedValue({ data: { object: { sha: "init_sha_123" } } });
    mockCreateBlob.mockResolvedValue({ data: { sha: "blob_sha_1" } });
    mockCreateTree.mockResolvedValue({ data: { sha: "tree_sha_1" } });
    mockCreateCommit.mockResolvedValue({ data: { sha: "commit_sha_1" } });
    mockUpdateRef.mockResolvedValue({ data: { object: { sha: "commit_sha_1" } } });

    mockConvexQuery.mockImplementation(async (ref: Parameters<typeof getFunctionName>[0], args: Record<string, unknown>) => {
      const fnName = getFunctionName(ref);
      if (fnName === "system:getProjectById") {
        return mockProjects.get(args.projectId as string) ?? null;
      }
      if (fnName === "system:getProjectFilesWithUrls") {
        return mockFiles;
      }
      return null;
    });

    mockConvexMutation.mockImplementation(async (ref: Parameters<typeof getFunctionName>[0], args: Record<string, unknown>) => {
      const fnName = getFunctionName(ref);
      const project = mockProjects.get(args.projectId as string);
      if (!project) return { started: false, updated: false, reason: "project_not_found" };

      if (fnName === "system:startExportRun") {
        const exportRunId = args.exportRunId as string;
        if (project.exportRunId === exportRunId) {
          if (project.exportStatus === "completed") {
            return { started: false, reason: "already_completed" };
          }
          if (project.exportStatus === "cancelled") {
            return { started: false, reason: "cancelled" };
          }
          if (project.exportStatus === "failed") {
            return { started: false, reason: "already_failed" };
          }
          return { started: false, reason: "duplicate_run", exportRunId };
        }
        const mode = (args.mode as "create" | "sync" | undefined) ?? "create";
        const now = Date.now();
        project.exportRunId = exportRunId;
        project.exportStatus = "exporting";
        project.exportMode = mode;
        if (mode === "create") {
          project.exportRepoUrl = undefined;
          project.exportRepoOwner = undefined;
          project.exportRepoName = undefined;
          project.exportRepoId = undefined;
          project.exportRepoBranch = undefined;
        }
        project.exportProgress = {
          exportRunId,
          status: "pending",
          phase: "initializing",
          totalFiles: 0,
          processedFiles: 0,
          successfulFiles: 0,
          failedFiles: 0,
          skippedFiles: 0,
          currentBatch: 0,
          totalBatches: 0,
          updatedAt: now,
        };
        project.updatedAt = now;
        return { started: true, exportRunId };
      }

      if (fnName === "system:updateExportStatus") {
        const status = args.status as MockProject["exportStatus"] | undefined;
        const exportRunId = args.exportRunId as string | undefined;
        const guard = evaluateExportStatusTransition(
          { exportRunId: project.exportRunId, exportStatus: project.exportStatus },
          { exportRunId, status },
        );
        if (!guard.allowed) return { updated: false, reason: guard.reason };

        const now = Date.now();
        if (status === undefined) {
          project.exportRunId = undefined;
          project.exportStatus = undefined;
          project.exportMode = undefined;
          project.exportProgress = undefined;
          if (args.unlinkRepo) {
            project.exportRepoUrl = undefined;
            project.exportRepoOwner = undefined;
            project.exportRepoName = undefined;
            project.exportRepoId = undefined;
            project.exportRepoBranch = undefined;
          }
          project.updatedAt = now;
          return { updated: true };
        }

        project.exportStatus = status;
        if (args.repoUrl !== undefined) {
          project.exportRepoUrl = args.repoUrl as string;
        }
        if (args.repoOwner !== undefined) {
          project.exportRepoOwner = args.repoOwner as string;
        }
        if (args.repoName !== undefined) {
          project.exportRepoName = args.repoName as string;
        }
        if (args.repoId !== undefined) {
          project.exportRepoId = args.repoId as number;
        }
        if (args.repoBranch !== undefined) {
          project.exportRepoBranch = args.repoBranch as string;
        }
        if (status === "cancelled" && project.exportProgress) {
          project.exportProgress = {
            ...project.exportProgress,
            status: "cancelled",
            phase: "cancelled",
            retryable: true,
            updatedAt: now,
          };
        }
        project.updatedAt = now;
        return { updated: true };
      }

      if (fnName === "system:updateExportProgress") {
        const progress = args.progress as Omit<MockProgress, "updatedAt">;
        const exportRunId = (args.exportRunId as string | undefined) ?? progress.exportRunId;
        const guard = evaluateExportProgressUpdate(
          {
            exportRunId: project.exportRunId,
            exportStatus: project.exportStatus,
            exportProgress: project.exportProgress,
          },
          {
            exportRunId,
            progress: { status: progress.status, processedFiles: progress.processedFiles },
          },
        );
        if (!guard.allowed) return { updated: false, reason: guard.reason };

        const now = Date.now();
        project.exportProgress = {
          ...progress,
          exportRunId,
          updatedAt: now,
        };
        project.updatedAt = now;
        return { updated: true };
      }

      return undefined;
    });
  });

  it("1. ignores stale completion and stale progress updates when exportRunId does not match", async () => {
    const project = mockProjects.get(PROJECT_ID)!;
    project.exportRunId = "run_new";
    project.exportStatus = "exporting";
    project.exportProgress = {
      exportRunId: "run_new",
      status: "running",
      phase: "creating_blobs",
      totalFiles: 10,
      processedFiles: 5,
      successfulFiles: 5,
      failedFiles: 0,
      skippedFiles: 0,
      currentBatch: 1,
      totalBatches: 1,
      updatedAt: Date.now(),
    };

    const statusResult = evaluateExportStatusTransition(
      { exportRunId: project.exportRunId, exportStatus: project.exportStatus },
      { exportRunId: "run_stale", status: "completed" },
    );
    expect(statusResult).toEqual({ allowed: false, reason: "stale_run" });

    const progressResult = evaluateExportProgressUpdate(
      {
        exportRunId: project.exportRunId,
        exportStatus: project.exportStatus,
        exportProgress: project.exportProgress,
      },
      {
        exportRunId: "run_stale",
        progress: { status: "running", processedFiles: 10 },
      },
    );
    expect(progressResult).toEqual({ allowed: false, reason: "stale_run" });

    // Untagged status/progress writes cannot clobber a run-tracked project
    expect(
      evaluateExportStatusTransition(
        { exportRunId: "run_new", exportStatus: "exporting" },
        { status: "completed" },
      ),
    ).toEqual({ allowed: false, reason: "missing_run_id" });

    // Late onFailure from stale run does not overwrite active run
    const { config } = getExportHandler();
    await config.onFailure({
      event: {
        data: {
          event: { data: { projectId: PROJECT_ID, exportRunId: "run_stale" } },
          error: { message: "Old run crashed" },
        },
      },
      step: createStepMock(),
    });

    expect(project.exportRunId).toBe("run_new");
    expect(project.exportStatus).toBe("exporting");
    expect(project.exportProgress?.processedFiles).toBe(5);
  });

  it("2. cancel invalidates all subsequent steps for that run", async () => {
    const startRes = await startExportRoute(
      new Request("http://localhost:3000/api/github/export", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectId: PROJECT_ID,
          repoName: "nexus-app",
          visibility: "private",
        }),
      }),
    );
    const { exportRunId } = await startRes.json();
    expect(typeof exportRunId).toBe("string");

    const cancelRes = await cancelExportRoute(
      new Request("http://localhost:3000/api/github/export/cancel", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ projectId: PROJECT_ID }),
      }),
    );
    expect(cancelRes.status).toBe(200);
    expect(mockInngestSend).toHaveBeenLastCalledWith({
      name: "github/export.cancel",
      data: { projectId: PROJECT_ID, exportRunId },
    });

    const project = mockProjects.get(PROJECT_ID)!;
    expect(project.exportStatus).toBe("cancelled");
    expect(project.exportProgress?.status).toBe("cancelled");

    const { handler } = getExportHandler();
    const result = await handler({
      event: {
        data: {
          projectId: PROJECT_ID,
          exportRunId,
          repoName: "nexus-app",
          visibility: "private",
          githubToken: "gho_mock_token",
        },
      },
      step: createStepMock(),
    });

    expect(result).toEqual({
      success: false,
      skipped: true,
      reason: "cancelled",
      exportRunId,
    });
    expect(mockCreateForAuthenticatedUser).not.toHaveBeenCalled();
    expect(mockCreateBlob).not.toHaveBeenCalled();
    expect(mockCreateTree).not.toHaveBeenCalled();
    expect(mockCreateCommit).not.toHaveBeenCalled();
  });

  it("3. reset invalidates all subsequent steps for that run", async () => {
    const project = mockProjects.get(PROJECT_ID)!;
    project.exportRunId = "run_before_reset";
    project.exportStatus = "exporting";

    const resetRes = await resetExportRoute(
      new Request("http://localhost:3000/api/github/export/reset", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ projectId: PROJECT_ID }),
      }),
    );
    expect(resetRes.status).toBe(200);
    expect(project.exportRunId).toBeUndefined();
    expect(project.exportStatus).toBeUndefined();
    expect(project.exportProgress).toBeUndefined();

    expect(checkExportRunActive(project, "run_before_reset")).toEqual({
      active: false,
      reason: "stale_run",
    });

    const { handler } = getExportHandler();
    const result = await handler({
      event: {
        data: {
          projectId: PROJECT_ID,
          exportRunId: "run_before_reset",
          repoName: "nexus-app",
          visibility: "private",
          githubToken: "gho_mock_token",
        },
      },
      step: createStepMock(),
    });

    expect(result).toEqual({
      success: false,
      skipped: true,
      reason: "stale_run",
      exportRunId: "run_before_reset",
    });
    expect(mockCreateForAuthenticatedUser).not.toHaveBeenCalled();
  });

  it("4. retry starts a distinct exportRunId", async () => {
    const res1 = await startExportRoute(
      new Request("http://localhost:3000/api/github/export", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectId: PROJECT_ID,
          repoName: "nexus-app",
          visibility: "private",
        }),
      }),
    );
    const body1 = await res1.json();

    // Simulate failed first attempt
    const project = mockProjects.get(PROJECT_ID)!;
    project.exportStatus = "failed";

    const res2 = await startExportRoute(
      new Request("http://localhost:3000/api/github/export", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectId: PROJECT_ID,
          repoName: "nexus-app",
          visibility: "private",
        }),
      }),
    );
    const body2 = await res2.json();

    expect(body1.exportRunId).toBeTruthy();
    expect(body2.exportRunId).toBeTruthy();
    expect(body2.exportRunId).not.toBe(body1.exportRunId);
    expect(project.exportRunId).toBe(body2.exportRunId);
    expect(project.exportStatus).toBe("exporting");
    expect(project.exportProgress?.exportRunId).toBe(body2.exportRunId);
  });

  it("5. duplicate Inngest delivery is harmless and does not overwrite a completed run", async () => {
    const startRes = await startExportRoute(
      new Request("http://localhost:3000/api/github/export", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectId: PROJECT_ID,
          repoName: "nexus-app",
          visibility: "private",
        }),
      }),
    );
    const { exportRunId } = await startRes.json();

    const { handler } = getExportHandler();
    const firstResult = await handler({
      event: {
        data: {
          projectId: PROJECT_ID,
          exportRunId,
          repoName: "nexus-app",
          visibility: "private",
          githubToken: "gho_mock_token",
        },
      },
      step: createStepMock(),
    });

    expect(firstResult.success).toBe(true);
    const project = mockProjects.get(PROJECT_ID)!;
    expect(project.exportStatus).toBe("completed");
    expect(project.exportRepoUrl).toBe("https://github.com/vanshchaudharyx/nexus-app");
    expect(project.exportProgress?.treeSha).toBe("tree_sha_1");
    expect(project.exportProgress?.commitSha).toBe("commit_sha_1");

    vi.clearAllMocks();

    // Replay the exact same event delivery
    const duplicateResult = await handler({
      event: {
        data: {
          projectId: PROJECT_ID,
          exportRunId,
          repoName: "nexus-app",
          visibility: "private",
          githubToken: "gho_mock_token",
        },
      },
      step: createStepMock(),
    });

    expect(duplicateResult).toEqual({
      success: false,
      skipped: true,
      reason: "already_completed",
      exportRunId,
    });
    expect(mockCreateForAuthenticatedUser).not.toHaveBeenCalled();
    expect(mockCreateBlob).not.toHaveBeenCalled();
    expect(project.exportStatus).toBe("completed");
    expect(project.exportRepoUrl).toBe("https://github.com/vanshchaudharyx/nexus-app");

    // Even a late cancel or fail cannot overwrite completed status
    expect(
      evaluateExportStatusTransition(
        { exportRunId, exportStatus: "completed" },
        { exportRunId, status: "cancelled" },
      ),
    ).toEqual({ allowed: false, reason: "already_completed" });
  });

  it("6a. partial blob failure reports an actionable retry state and skips commit", async () => {
    mockFiles = [
      { _id: "f1", name: "a.ts", type: "file", content: "const a = 1;", storageUrl: null },
      { _id: "f2", name: "b.ts", type: "file", content: "const b = 2;", storageUrl: null },
    ];
    mockCreateBlob
      .mockResolvedValueOnce({ data: { sha: "blob_a" } })
      .mockRejectedValueOnce(Object.assign(new Error("Validation failed"), { status: 422 }));

    const startRes = await startExportRoute(
      new Request("http://localhost:3000/api/github/export", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectId: PROJECT_ID,
          repoName: "nexus-app",
          visibility: "private",
        }),
      }),
    );
    const { exportRunId } = await startRes.json();

    const { handler } = getExportHandler();
    await expect(
      handler({
        event: {
          data: {
            projectId: PROJECT_ID,
            exportRunId,
            repoName: "nexus-app",
            visibility: "private",
            githubToken: "gho_mock_token",
          },
        },
        step: createStepMock(),
      }),
    ).rejects.toThrow(/1 of 2 file blobs failed/i);

    const project = mockProjects.get(PROJECT_ID)!;
    expect(project.exportStatus).toBe("failed");
    expect(project.exportProgress?.status).toBe("failed");
    expect(project.exportProgress?.phase).toBe("creating_blobs");
    expect(project.exportProgress?.retryable).toBe(true);
    expect(project.exportProgress?.failedFiles).toBe(1);
    expect(project.exportProgress?.errorMessage).toMatch(/retry/i);
    expect(mockCreateTree).not.toHaveBeenCalled();
    expect(mockCreateCommit).not.toHaveBeenCalled();
  });

  it("6b. tree creation failure reports an actionable retry state and skips commit", async () => {
    mockCreateTree.mockRejectedValueOnce(
      Object.assign(new Error("Tree API error"), { status: 422 }),
    );

    const startRes = await startExportRoute(
      new Request("http://localhost:3000/api/github/export", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectId: PROJECT_ID,
          repoName: "nexus-app",
          visibility: "private",
        }),
      }),
    );
    const { exportRunId } = await startRes.json();

    const { handler } = getExportHandler();
    await expect(
      handler({
        event: {
          data: {
            projectId: PROJECT_ID,
            exportRunId,
            repoName: "nexus-app",
            visibility: "private",
            githubToken: "gho_mock_token",
          },
        },
        step: createStepMock(),
      }),
    ).rejects.toThrow(/creating Git tree/i);

    const project = mockProjects.get(PROJECT_ID)!;
    expect(project.exportStatus).toBe("failed");
    expect(project.exportProgress?.status).toBe("failed");
    expect(project.exportProgress?.phase).toBe("creating_tree");
    expect(project.exportProgress?.retryable).toBe(true);
    expect(project.exportProgress?.errorMessage).toMatch(/retry/i);
    expect(mockCreateCommit).not.toHaveBeenCalled();
    expect(mockUpdateRef).not.toHaveBeenCalled();
  });

  describe("Issue #263 - Sync to Linked Repository", () => {
    it("7. initial export records repo/branch metadata and subsequent sync updates existing repo without creating a duplicate", async () => {
      const startCreateRes = await startExportRoute(
        new Request("http://localhost:3000/api/github/export", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            mode: "create",
            projectId: PROJECT_ID,
            repoName: "nexus-app",
            visibility: "private",
          }),
        }),
      );
      expect(startCreateRes.status).toBe(200);
      const { exportRunId: createRunId } = await startCreateRes.json();

      const { handler } = getExportHandler();
      const createResult = await handler({
        event: {
          data: {
            projectId: PROJECT_ID,
            exportRunId: createRunId,
            mode: "create",
            repoName: "nexus-app",
            visibility: "private",
            githubToken: "gho_mock_token",
          },
        },
        step: createStepMock(),
      });

      expect(createResult.success).toBe(true);
      const project = mockProjects.get(PROJECT_ID)!;
      expect(project.exportRepoUrl).toBe("https://github.com/vanshchaudharyx/nexus-app");
      expect(project.exportRepoOwner).toBe("vanshchaudharyx");
      expect(project.exportRepoName).toBe("nexus-app");
      expect(project.exportRepoId).toBe(101);
      expect(project.exportRepoBranch).toBe("main");

      // Simulate user closing popover (reset preserves linked repo metadata)
      await resetExportRoute(
        new Request("http://localhost:3000/api/github/export/reset", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ projectId: PROJECT_ID }),
        }),
      );
      expect(project.exportStatus).toBeUndefined();
      expect(project.exportRepoUrl).toBe("https://github.com/vanshchaudharyx/nexus-app");
      expect(project.exportRepoOwner).toBe("vanshchaudharyx");
      expect(project.exportRepoName).toBe("nexus-app");

      // Remote default branch changed to "develop" and has a new HEAD commit
      vi.clearAllMocks();
      mockGetAuthenticated.mockResolvedValue({ data: { login: "vanshchaudharyx" } });
      mockGetRepo.mockResolvedValue({
        data: {
          id: 101,
          name: "nexus-app",
          owner: { login: "vanshchaudharyx" },
          html_url: "https://github.com/vanshchaudharyx/nexus-app",
          default_branch: "develop",
          permissions: { push: true },
        },
      });
      mockGetRef.mockResolvedValue({ data: { object: { sha: "remote_develop_head" } } });
      mockCreateBlob.mockResolvedValue({ data: { sha: "blob_sync_1" } });
      mockCreateTree.mockResolvedValue({ data: { sha: "tree_sync_1" } });
      mockCreateCommit.mockResolvedValue({ data: { sha: "commit_sync_1" } });
      mockUpdateRef.mockResolvedValue({ data: { object: { sha: "commit_sync_1" } } });

      const startSyncRes = await startExportRoute(
        new Request("http://localhost:3000/api/github/export", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            mode: "sync",
            projectId: PROJECT_ID,
            commitMessage: "feat: update index.ts",
          }),
        }),
      );
      expect(startSyncRes.status).toBe(200);
      const { exportRunId: syncRunId } = await startSyncRes.json();

      // Verify OAuth token is never persisted on the project record
      expect(JSON.stringify(project)).not.toContain("gho_mock_token");

      const sentEvent = mockInngestSend.mock.calls[0][0].data;
      const syncResult = await handler({
        event: { data: sentEvent },
        step: createStepMock(),
      });

      expect(syncResult.success).toBe(true);
      expect(syncResult.repoBranch).toBe("develop");
      expect(mockCreateForAuthenticatedUser).not.toHaveBeenCalled();
      expect(mockGetRepo).toHaveBeenCalledWith({
        owner: "vanshchaudharyx",
        repo: "nexus-app",
      });
      expect(mockGetRef).toHaveBeenCalledWith({
        owner: "vanshchaudharyx",
        repo: "nexus-app",
        ref: "heads/develop",
      });
      expect(mockCreateCommit).toHaveBeenCalledWith(
        expect.objectContaining({
          owner: "vanshchaudharyx",
          repo: "nexus-app",
          message: "feat: update index.ts",
          parents: ["remote_develop_head"],
        }),
      );
      expect(mockUpdateRef).toHaveBeenCalledWith({
        owner: "vanshchaudharyx",
        repo: "nexus-app",
        ref: "heads/develop",
        sha: "commit_sync_1",
        force: false,
      });
      expect(project.exportStatus).toBe("completed");
      expect(project.exportRepoBranch).toBe("develop");
      expect(project.exportRunId).toBe(syncRunId);
    });

    it("8. sync fails before any write when authenticated user lacks push permission", async () => {
      const project = mockProjects.get(PROJECT_ID)!;
      project.exportRepoUrl = "https://github.com/other-org/shared-repo";
      project.exportRepoOwner = "other-org";
      project.exportRepoName = "shared-repo";
      project.exportRepoId = 202;
      project.exportRepoBranch = "main";

      mockGetRepo.mockResolvedValueOnce({
        data: {
          id: 202,
          name: "shared-repo",
          owner: { login: "other-org" },
          html_url: "https://github.com/other-org/shared-repo",
          default_branch: "main",
          permissions: { push: false, pull: true },
        },
      });

      const startSyncRes = await startExportRoute(
        new Request("http://localhost:3000/api/github/export", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ mode: "sync", projectId: PROJECT_ID }),
        }),
      );
      expect(startSyncRes.status).toBe(200);
      const sentEvent = mockInngestSend.mock.calls[0][0].data;

      const { handler } = getExportHandler();
      await expect(
        handler({
          event: { data: sentEvent },
          step: createStepMock(),
        }),
      ).rejects.toThrow(/push \(write\) permission/i);

      expect(project.exportStatus).toBe("failed");
      expect(project.exportProgress?.phase).toBe("validating_repo");
      expect(project.exportProgress?.retryable).toBe(false);
      expect(project.exportProgress?.errorMessage).toMatch(/push \(write\) permission/i);
      expect(mockCreateBlob).not.toHaveBeenCalled();
      expect(mockCreateCommit).not.toHaveBeenCalled();
      expect(mockUpdateRef).not.toHaveBeenCalled();
    });

    it("9. sync fails cleanly when linked repository is missing or deleted on GitHub (404)", async () => {
      const project = mockProjects.get(PROJECT_ID)!;
      project.exportRepoUrl = "https://github.com/vanshchaudharyx/deleted-repo";
      project.exportRepoOwner = "vanshchaudharyx";
      project.exportRepoName = "deleted-repo";
      project.exportRepoId = 303;
      project.exportRepoBranch = "main";

      mockGetRepo.mockRejectedValueOnce(
        Object.assign(new Error("Not Found"), { status: 404 }),
      );

      const startSyncRes = await startExportRoute(
        new Request("http://localhost:3000/api/github/export", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ mode: "sync", projectId: PROJECT_ID }),
        }),
      );
      expect(startSyncRes.status).toBe(200);
      const sentEvent = mockInngestSend.mock.calls[0][0].data;

      const { handler } = getExportHandler();
      await expect(
        handler({
          event: { data: sentEvent },
          step: createStepMock(),
        }),
      ).rejects.toThrow(/not found on GitHub/i);

      expect(project.exportStatus).toBe("failed");
      expect(project.exportProgress?.phase).toBe("validating_repo");
      expect(project.exportProgress?.retryable).toBe(false);
      expect(project.exportProgress?.errorMessage).toMatch(/deleted or renamed/i);
      expect(mockCreateBlob).not.toHaveBeenCalled();
      expect(mockUpdateRef).not.toHaveBeenCalled();
    });

    it("10. sync reports actionable conflict error when remote branch advances during sync (422)", async () => {
      const project = mockProjects.get(PROJECT_ID)!;
      project.exportRepoUrl = "https://github.com/vanshchaudharyx/nexus-app";
      project.exportRepoOwner = "vanshchaudharyx";
      project.exportRepoName = "nexus-app";
      project.exportRepoId = 101;
      project.exportRepoBranch = "main";

      mockUpdateRef.mockRejectedValueOnce(
        Object.assign(new Error("Update is not a fast forward"), { status: 422 }),
      );

      const startSyncRes = await startExportRoute(
        new Request("http://localhost:3000/api/github/export", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ mode: "sync", projectId: PROJECT_ID }),
        }),
      );
      expect(startSyncRes.status).toBe(200);
      const sentEvent = mockInngestSend.mock.calls[0][0].data;

      const { handler } = getExportHandler();
      await expect(
        handler({
          event: { data: sentEvent },
          step: createStepMock(),
        }),
      ).rejects.toThrow(/Remote conflict/i);

      expect(project.exportStatus).toBe("failed");
      expect(project.exportProgress?.phase).toBe("updating_ref");
      expect(project.exportProgress?.errorMessage).toMatch(/Remote conflict/i);
    });

    it("11. sync request without a linked repository returns 400", async () => {
      const res = await startExportRoute(
        new Request("http://localhost:3000/api/github/export", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ mode: "sync", projectId: PROJECT_ID }),
        }),
      );

      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error).toMatch(/No linked GitHub repository/i);
      expect(mockInngestSend).not.toHaveBeenCalled();
    });
  });
});
