// @vitest-environment jsdom
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  files: [] as Array<Record<string, unknown>>,
  boot: vi.fn(),
  serverReady: null as null | ((port: number, url: string) => void),
}));

vi.mock("@webcontainer/api", () => ({
  WebContainer: {
    boot: (...args: unknown[]) => mocks.boot(...args),
  },
}));

vi.mock("@/features/projects/hooks/use-files", () => ({
  useFiles: () => mocks.files,
  usePreviewFiles: () => mocks.files,
}));

import { useWebContainer } from "@/features/preview/hooks/use-webcontainer";
import {
  MAX_CACHED_PROJECTS,
  getDependencyCacheEntry,
  invalidateDependencyCache,
  markDependencyCacheValid,
} from "@/features/preview/utils/dependency-cache";

function makeFile(id: string, name: string, content: string) {
  return {
    _id: id,
    name,
    type: "file",
    parentId: undefined,
    content,
    storageId: undefined,
    updatedAt: 1,
  };
}

function createContainer({
  installExitCode = 0,
  nodeModulesEntries = ["react"],
}: {
  installExitCode?: number;
  nodeModulesEntries?: string[];
} = {}) {
  const spawnedCommands: string[] = [];
  const writer = {
    write: vi.fn().mockResolvedValue(undefined),
    releaseLock: vi.fn(),
  };

  return {
    spawnedCommands,
    fs: {
      mkdir: vi.fn().mockResolvedValue(undefined),
      rm: vi.fn().mockResolvedValue(undefined),
      writeFile: vi.fn().mockResolvedValue(undefined),
      readdir: vi.fn().mockResolvedValue(nodeModulesEntries),
    },
    mount: vi.fn().mockResolvedValue(undefined),
    on: vi.fn(
      (_event: string, callback: (port: number, url: string) => void) => {
        mocks.serverReady = callback;
        return vi.fn();
      },
    ),
    spawn: vi.fn().mockImplementation((cmd: string, argsOrOpts?: unknown) => {
      const args = Array.isArray(argsOrOpts) ? argsOrOpts.join(" ") : "";
      const fullCmd = args ? `${cmd} ${args}` : cmd;
      spawnedCommands.push(fullCmd);

      const isInstall =
        cmd === "npm" && Array.isArray(argsOrOpts) && argsOrOpts[0] === "install";
      return {
        exit: isInstall
          ? Promise.resolve(installExitCode)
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

describe("useWebContainer dependency caching (Issue #304)", () => {
  beforeEach(() => {
    invalidateDependencyCache();
    mocks.files = [
      makeFile("pkg", "package.json", '{"dependencies":{"react":"19.0.0"}}'),
      makeFile("lock", "package-lock.json", '{"lockfileVersion":3}'),
    ];
    mocks.serverReady = null;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("skips install on restart when manifest, lockfile, and install command are unchanged", async () => {
    const container = createContainer();
    mocks.boot.mockReset().mockResolvedValue(container);

    const { result, unmount } = renderHook(() =>
      useWebContainer({
        projectId: "proj_cache_1" as never,
        enabled: true,
      }),
    );

    await waitFor(() => {
      expect(container.spawnedCommands).toContain("npm install");
      expect(container.spawnedCommands).toContain("npm run dev");
    });

    act(() => {
      mocks.serverReady?.(3000, "http://localhost:3000");
    });
    expect(result.current.status).toBe("running");

    container.spawnedCommands.length = 0;

    act(() => {
      result.current.restart();
    });

    await waitFor(() => {
      expect(container.spawnedCommands).toContain("npm run dev");
    });
    expect(container.spawnedCommands).not.toContain("npm install");
    expect(container.teardown).not.toHaveBeenCalled();

    unmount();
  });

  it("invalidates cache and reinstalls when package.json or installCommand changes", async () => {
    const container = createContainer();
    mocks.boot.mockReset().mockResolvedValue(container);

    const { result, rerender, unmount } = renderHook(
      ({ installCommand }: { installCommand?: string }) =>
        useWebContainer({
          projectId: "proj_cache_2" as never,
          enabled: true,
          settings: { installCommand },
        }),
      { initialProps: { installCommand: "npm install" } },
    );

    await waitFor(() => {
      expect(container.spawnedCommands).toContain("npm install");
    });

    act(() => {
      mocks.serverReady?.(3000, "http://localhost:3000");
    });

    // Change package.json and restart
    mocks.files = [
      makeFile("pkg", "package.json", '{"dependencies":{"react":"19.1.0"}}'),
      makeFile("lock", "package-lock.json", '{"lockfileVersion":3}'),
    ];
    container.spawnedCommands.length = 0;
    rerender({ installCommand: "npm install" });

    act(() => {
      result.current.restart();
    });

    await waitFor(() => {
      expect(container.spawnedCommands).toContain("npm install");
    });

    unmount();
  });

  it("does not cache failed installs and recovers cleanly on restart", async () => {
    const failingContainer = createContainer({ installExitCode: 1 });
    const healthyContainer = createContainer({ installExitCode: 0 });
    mocks.boot
      .mockReset()
      .mockResolvedValueOnce(failingContainer)
      .mockResolvedValueOnce(healthyContainer);

    const { result, unmount } = renderHook(() =>
      useWebContainer({
        projectId: "proj_fail" as never,
        enabled: true,
      }),
    );

    await waitFor(() => {
      expect(result.current.status).toBe("error");
    });
    expect(getDependencyCacheEntry("proj_fail")).toBeUndefined();

    act(() => {
      result.current.restart();
    });

    await waitFor(() => {
      expect(healthyContainer.spawnedCommands).toContain("npm install");
      expect(healthyContainer.spawnedCommands).toContain("npm run dev");
    });
    expect(failingContainer.teardown).toHaveBeenCalled();

    unmount();
  });

  it("does not reuse dependencies across different projects", async () => {
    const containerA = createContainer();
    const containerB = createContainer();
    mocks.boot
      .mockReset()
      .mockResolvedValueOnce(containerA)
      .mockResolvedValueOnce(containerB);

    const { rerender, unmount } = renderHook(
      ({ projectId }: { projectId: string }) =>
        useWebContainer({
          projectId: projectId as never,
          enabled: true,
        }),
      { initialProps: { projectId: "proj_A" } },
    );

    await waitFor(() => {
      expect(containerA.spawnedCommands).toContain("npm install");
    });

    rerender({ projectId: "proj_B" });

    await waitFor(() => {
      expect(containerA.teardown).toHaveBeenCalled();
      expect(containerB.spawnedCommands).toContain("npm install");
    });

    unmount();
  });

  it("evicts oldest cached project entries when exceeding MAX_CACHED_PROJECTS", () => {
    for (let i = 1; i <= MAX_CACHED_PROJECTS + 1; i += 1) {
      markDependencyCacheValid({
        projectId: `proj_${i}`,
        fingerprint: `fp_${i}`,
      });
    }

    expect(getDependencyCacheEntry("proj_1")).toBeUndefined();
    expect(getDependencyCacheEntry(`proj_${MAX_CACHED_PROJECTS + 1}`)).toBeDefined();
  });
});
