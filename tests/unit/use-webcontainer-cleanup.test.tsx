// @vitest-environment jsdom
import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  files: [] as Array<Record<string, unknown>>,
  boot: vi.fn(),
  unsubscribeServerReady: vi.fn(),
  serverReady: null as null | ((port: number, url: string) => void),
}));

vi.mock("@webcontainer/api", () => ({
  WebContainer: {
    boot: (...args: unknown[]) => mocks.boot(...args),
  },
}));

vi.mock("@/features/projects/hooks/use-files", () => ({
  useFiles: () => mocks.files,
}));

import type { Id } from "@/../convex/_generated/dataModel";

const folder = {
  _id: "folder-src",
  name: "src",
  type: "folder",
  parentId: undefined,
  content: undefined,
  storageId: undefined,
  updatedAt: 1,
};

function sourceFile(content: string) {
  return {
    _id: "file-index",
    name: "index.ts",
    type: "file",
    parentId: "folder-src",
    content,
    storageId: undefined,
    updatedAt: 1,
  };
}

function createContainer(overrides?: {
  writeFile?: ReturnType<typeof vi.fn>;
}) {
  let spawnCount = 0;
  const writer = {
    write: vi.fn().mockResolvedValue(undefined),
    releaseLock: vi.fn(),
  };

  return {
    fs: {
      mkdir: vi.fn().mockResolvedValue(undefined),
      rm: vi.fn().mockResolvedValue(undefined),
      writeFile: overrides?.writeFile ?? vi.fn().mockResolvedValue(undefined),
    },
    mount: vi.fn().mockResolvedValue(undefined),
    on: vi.fn(
      (_event: string, callback: (port: number, url: string) => void) => {
        mocks.serverReady = callback;
        return mocks.unsubscribeServerReady;
      },
    ),
    spawn: vi.fn().mockImplementation(() => {
      const isInstallProcess = spawnCount++ === 0;
      return {
        exit: isInstallProcess
          ? Promise.resolve(0)
          : new Promise<number>(() => {}),
        output: {
          pipeTo: vi.fn().mockResolvedValue(undefined),
        },
        input: {
          getWriter: () => writer,
        },
        kill: vi.fn(),
      };
    }),
    teardown: vi.fn(),
  };
}

describe("useWebContainer boot & cleanup (Issue #362)", () => {
  let useWebContainer: typeof import("@/features/preview/hooks/use-webcontainer").useWebContainer;

  beforeEach(async () => {
    vi.resetModules();
    ({ useWebContainer } = await import("@/features/preview/hooks/use-webcontainer"));
    mocks.files = [folder, sourceFile("initial content")];
    mocks.serverReady = null;
    mocks.unsubscribeServerReady.mockReset();
    mocks.boot.mockReset();
  });

  it("resets rejected bootPromise so a subsequent retry calls WebContainer.boot() again and recovers", async () => {
    const container = createContainer();
    mocks.boot
      .mockRejectedValueOnce(new Error("Temporary boot failure"))
      .mockResolvedValueOnce(container);

    const { result, unmount } = renderHook(() =>
      useWebContainer({
        projectId: "proj_retry_1" as Id<"projects">,
        enabled: true,
      }),
    );

    await waitFor(() => {
      expect(result.current.status).toBe("error");
    });
    expect(result.current.error).toBe("Temporary boot failure");
    expect(mocks.boot).toHaveBeenCalledTimes(1);

    act(() => {
      result.current.restart();
    });

    await waitFor(() => {
      expect(mocks.boot).toHaveBeenCalledTimes(2);
      expect(container.mount).toHaveBeenCalledTimes(1);
      expect(mocks.serverReady).not.toBeNull();
    });

    act(() => {
      mocks.serverReady?.(3000, "http://localhost:3000");
    });

    await waitFor(() => {
      expect(result.current.status).toBe("running");
      expect(result.current.previewUrl).toBe("http://localhost:3000");
    });

    unmount();
  });

  it("unsubscribes the server-ready listener on unmount", async () => {
    const container = createContainer();
    mocks.boot.mockResolvedValue(container);

    const { unmount } = renderHook(() =>
      useWebContainer({
        projectId: "proj_unmount_1" as Id<"projects">,
        enabled: true,
      }),
    );

    await waitFor(() => {
      expect(mocks.serverReady).not.toBeNull();
    });
    expect(mocks.unsubscribeServerReady).not.toHaveBeenCalled();

    unmount();

    expect(mocks.unsubscribeServerReady).toHaveBeenCalledTimes(1);
  });

  it("unsubscribes the previous server-ready listener on restart", async () => {
    const container = createContainer();
    mocks.boot.mockResolvedValue(container);

    const { result, unmount } = renderHook(() =>
      useWebContainer({
        projectId: "proj_restart_1" as Id<"projects">,
        enabled: true,
      }),
    );

    await waitFor(() => {
      expect(container.on).toHaveBeenCalledTimes(1);
    });

    act(() => {
      result.current.restart();
    });

    await waitFor(() => {
      expect(mocks.unsubscribeServerReady).toHaveBeenCalledTimes(1);
      expect(container.on).toHaveBeenCalledTimes(2);
    });

    unmount();
    expect(mocks.unsubscribeServerReady).toHaveBeenCalledTimes(2);
  });
});
