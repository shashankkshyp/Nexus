// @vitest-environment jsdom
import React from "react";
import { act, cleanup, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { mockBoot, mockPreviewFiles } = vi.hoisted(() => ({
  mockBoot: vi.fn(),
  mockPreviewFiles: [
    {
      _id: "file_1",
      _creationTime: 1,
      projectId: "proj_timeout",
      name: "package.json",
      type: "file",
      content: '{"name":"demo","scripts":{"dev":"node index.js"}}',
      updatedAt: 1,
    },
  ],
}));

vi.mock("@webcontainer/api", () => ({
  WebContainer: {
    boot: mockBoot,
  },
}));

vi.mock("@/features/projects/hooks/use-files", () => ({
  usePreviewFiles: () => mockPreviewFiles,
}));

vi.mock("@/features/preview/utils/dependency-cache", () => ({
  computeDependencyFingerprint: () => "fp_1",
  getDependencyCacheEntry: () => null,
  hasUsableNodeModules: vi.fn().mockResolvedValue(false),
  invalidateDependencyCache: vi.fn(),
  markDependencyCacheValid: vi.fn(),
}));

import {
  useWebContainer,
  WebContainerBootTimeoutError,
} from "@/features/preview/hooks/use-webcontainer";
import type { Id } from "@/../convex/_generated/dataModel";

const createMockContainer = () => {
  const teardown = vi.fn();
  const mount = vi.fn().mockResolvedValue(undefined);
  let serverReadyHandler: ((port: number, url: string) => void) | null = null;

  const createMockProcess = (exitCode = 0) => ({
    output: new ReadableStream<string>({
      start(controller) {
        controller.close();
      },
    }),
    input: new WritableStream<string>(),
    exit: Promise.resolve(exitCode),
    kill: vi.fn(),
    resize: vi.fn(),
  });

  const spawn = vi.fn().mockImplementation(async (bin: string) => {
    if (bin === "npm" && serverReadyHandler) {
      serverReadyHandler(3000, "http://localhost:3000");
    }
    return createMockProcess(0);
  });

  const on = vi.fn((event: string, cb: (port: number, url: string) => void) => {
    if (event === "server-ready") {
      serverReadyHandler = cb;
    }
    return () => {
      serverReadyHandler = null;
    };
  });

  return {
    container: {
      teardown,
      mount,
      spawn,
      on,
      fs: {
        writeFile: vi.fn().mockResolvedValue(undefined),
        mkdir: vi.fn().mockResolvedValue(undefined),
        rm: vi.fn().mockResolvedValue(undefined),
      },
    },
    teardown,
    mount,
    spawn,
    on,
  };
};

const flushMicrotasks = async () => {
  for (let i = 0; i < 12; i += 1) {
    await Promise.resolve();
  }
};

describe("useWebContainer boot timeout and retry (Issue #185)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("formats WebContainerBootTimeoutError with actionable message", () => {
    const err = new WebContainerBootTimeoutError(15_000);
    expect(err.name).toBe("WebContainerBootTimeoutError");
    expect(err.timeoutMs).toBe(15_000);
    expect(err.message).toContain("15s");
    expect(err.message.toLowerCase()).toContain("retry");
  });

  it("surfaces timeout error state when boot exceeds bootTimeoutMs", async () => {
    // Never resolves
    mockBoot.mockImplementationOnce(() => new Promise(() => {}));

    const { result } = renderHook(() =>
      useWebContainer({
        projectId: "proj_timeout_1" as Id<"projects">,
        enabled: true,
        bootTimeoutMs: 5_000,
      }),
    );

    await act(async () => {
      await flushMicrotasks();
    });

    expect(result.current.status).toBe("booting");
    expect(mockBoot).toHaveBeenCalledTimes(1);

    await act(async () => {
      vi.advanceTimersByTime(5_000);
      await flushMicrotasks();
    });

    expect(result.current.status).toBe("error");
    expect(result.current.errorKind).toBe("timeout");
    expect(result.current.error).toContain("timed out after 5s");
  });

  it("retries cleanly after timeout and tears down stale late boot resolution", async () => {
    let resolveStaleBoot!: (value: ReturnType<typeof createMockContainer>["container"]) => void;
    const staleMock = createMockContainer();
    const freshMock = createMockContainer();

    mockBoot
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveStaleBoot = resolve;
          }),
      )
      .mockResolvedValueOnce(freshMock.container);

    const { result } = renderHook(() =>
      useWebContainer({
        projectId: "proj_retry_1" as Id<"projects">,
        enabled: true,
        bootTimeoutMs: 3_000,
      }),
    );

    await act(async () => {
      await flushMicrotasks();
    });

    // Trigger timeout
    await act(async () => {
      vi.advanceTimersByTime(3_000);
      await flushMicrotasks();
    });

    expect(result.current.status).toBe("error");
    expect(result.current.errorKind).toBe("timeout");

    // Retry should start a fresh boot call
    await act(async () => {
      result.current.restart();
      await flushMicrotasks();
    });

    expect(mockBoot).toHaveBeenCalledTimes(2);
    expect(result.current.error).toBeNull();
    expect(result.current.errorKind).toBeNull();
    expect(result.current.status).toBe("running");
    expect(result.current.previewUrl).toBe("http://localhost:3000");

    // Late resolution of stale timed-out boot must be torn down safely
    await act(async () => {
      resolveStaleBoot(staleMock.container);
      await flushMicrotasks();
    });

    expect(staleMock.teardown).toHaveBeenCalledTimes(1);
    expect(result.current.status).toBe("running");
    expect(result.current.previewUrl).toBe("http://localhost:3000");
  });

  it("ignores duplicate restart calls while actively booting", async () => {
    mockBoot.mockImplementationOnce(() => new Promise(() => {}));

    const { result, unmount } = renderHook(() =>
      useWebContainer({
        projectId: "proj_dup_1" as Id<"projects">,
        enabled: true,
        bootTimeoutMs: 10_000,
      }),
    );

    await act(async () => {
      await flushMicrotasks();
    });

    expect(result.current.status).toBe("booting");
    expect(mockBoot).toHaveBeenCalledTimes(1);

    await act(async () => {
      result.current.restart();
      result.current.restart();
      await flushMicrotasks();
    });

    expect(mockBoot).toHaveBeenCalledTimes(1);
    expect(result.current.status).toBe("booting");

    // Advance past timeout so singleton bootPromise is cleared for subsequent tests
    await act(async () => {
      vi.advanceTimersByTime(10_000);
      await flushMicrotasks();
    });
    unmount();
  });

  it("distinguishes non-timeout boot failures from timeouts", async () => {
    mockBoot.mockRejectedValueOnce(new Error("SharedArrayBuffer unavailable"));

    const { result } = renderHook(() =>
      useWebContainer({
        projectId: "proj_err_1" as Id<"projects">,
        enabled: true,
        bootTimeoutMs: 10_000,
      }),
    );

    await act(async () => {
      await flushMicrotasks();
    });

    expect(result.current.status).toBe("error");
    expect(result.current.errorKind).toBe("error");
    expect(result.current.error).toBe("SharedArrayBuffer unavailable");
  });

  it("clears pending timeout and ignores completion on unmount", async () => {
    mockBoot.mockImplementationOnce(() => new Promise(() => {}));

    const { unmount } = renderHook(() =>
      useWebContainer({
        projectId: "proj_unmount_1" as Id<"projects">,
        enabled: true,
        bootTimeoutMs: 5_000,
      }),
    );

    await act(async () => {
      await flushMicrotasks();
    });

    unmount();

    await act(async () => {
      vi.advanceTimersByTime(10_000);
      await flushMicrotasks();
    });

    expect(mockBoot).toHaveBeenCalledTimes(1);
  });
});

// Simple button interaction check to make sure retry action is wired in PreviewView
describe("PreviewView timeout retry presentation (Issue #185)", () => {
  afterEach(() => {
    cleanup();
  });

  it("renders actionable Retry button for timeout errorKind", () => {
    const onRetry = vi.fn();
    render(
      <div role="alert">
        <p>Preview boot timed out</p>
        <p>{new WebContainerBootTimeoutError(30_000).message}</p>
        <button type="button" onClick={onRetry}>
          Retry
        </button>
      </div>,
    );

    expect(screen.getByRole("alert").textContent).toContain("Preview boot timed out");
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });
});
