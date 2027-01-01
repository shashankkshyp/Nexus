// @vitest-environment jsdom
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

const { mockReset, mockResize, capturedOnChange } = vi.hoisted(() => ({
  mockReset: vi.fn(),
  mockResize: vi.fn(),
  capturedOnChange: { current: null as ((sizes: number[]) => void) | null },
}));

vi.mock("allotment", async () => {
  const React = await import("react");
  const AllotmentComponent = React.forwardRef<
    { reset: () => void; resize: (sizes: number[]) => void },
    {
      children: React.ReactNode;
      className?: string;
      onChange?: (sizes: number[]) => void;
    }
  >(({ children, className, onChange }, ref) => {
    React.useEffect(() => {
      capturedOnChange.current = onChange ?? null;
    }, [onChange]);
    React.useImperativeHandle(
      ref,
      () => ({
        reset: mockReset,
        resize: mockResize,
      }),
      [],
    );
    return (
      <div className={className} data-testid="allotment">
        {children}
        <div className="sash" />
      </div>
    );
  });
  AllotmentComponent.displayName = "AllotmentMock";
  const Pane = Object.assign(
    ({ children, minSize }: { children: React.ReactNode; minSize?: number }) => (
      <div data-testid="allotment-pane" data-min-size={minSize}>
        {children}
      </div>
    ),
    { displayName: "AllotmentPaneMock" },
  );
  return { Allotment: Object.assign(AllotmentComponent, { Pane }) };
});

vi.mock("@/features/conversations/components/conversation-sidebar", () => ({
  ConversationSidebar: () => <div data-testid="conversation-sidebar" />,
}));
vi.mock("@/features/projects/components/navbar", () => ({
  Navbar: () => <div data-testid="navbar" />,
}));

import {
  clearPersistedPanelSizes,
  loadPersistedPanelSizes,
  sanitizePanelSizes,
  savePersistedPanelSizes,
} from "@/features/projects/hooks/use-accessible-allotment";
import { ProjectIdLayout } from "@/features/projects/components/project-id-layout";
import type { Id } from "@/../convex/_generated/dataModel";

const projectId = "proj_persist" as Id<"projects">;
const storageKey = `nexus:workbench-split:${projectId}`;

const ResetControl = ({
  onResetWorkbenchLayout,
}: {
  onResetWorkbenchLayout?: () => void;
}) => (
  <button type="button" onClick={onResetWorkbenchLayout}>
    Reset layout
  </button>
);

describe("split-view resize persistence (Issue #191)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    capturedOnChange.current = null;
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      writable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: false,
        media: query,
        onchange: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });
  });

  afterEach(() => {
    cleanup();
  });

  it("sanitizes valid panel sizes and clamps them to min/max constraints", () => {
    expect(
      sanitizePanelSizes([420, 980], {
        minSizes: [112, 360],
        maxFirstPaneSize: 800,
      }),
    ).toEqual([420, 980]);

    // Below minimum first pane size
    expect(
      sanitizePanelSizes([50, 950], {
        minSizes: [112, 360],
        maxFirstPaneSize: 800,
      }),
    ).toEqual([112, 888]);

    // Above maximum first pane size
    expect(
      sanitizePanelSizes([950, 500], {
        minSizes: [112, 360],
        maxFirstPaneSize: 800,
      }),
    ).toEqual([800, 650]);
  });

  it("rejects invalid or corrupted stored values", () => {
    const opts = { minSizes: [112, 360] as [number, number], maxFirstPaneSize: 800 };
    expect(sanitizePanelSizes(null, opts)).toBeNull();
    expect(sanitizePanelSizes([400], opts)).toBeNull();
    expect(sanitizePanelSizes(["400", "900"], opts)).toBeNull();
    expect(sanitizePanelSizes([NaN, 500], opts)).toBeNull();
    expect(sanitizePanelSizes([0, 500], opts)).toBeNull();
    expect(sanitizePanelSizes([-10, 500], opts)).toBeNull();

    window.localStorage.setItem(storageKey, "{bad json");
    expect(loadPersistedPanelSizes(storageKey, opts)).toBeNull();
  });

  it("saves and restores valid panel sizes across remounts", () => {
    const { unmount } = render(
      <ProjectIdLayout projectId={projectId}>
        <ResetControl />
      </ProjectIdLayout>,
    );

    // No saved sizes initially: should not force a resize
    expect(mockResize).not.toHaveBeenCalled();

    // Simulate user drag resize
    capturedOnChange.current?.([520, 880]);
    expect(window.localStorage.getItem(storageKey)).toBe(JSON.stringify([520, 880]));

    unmount();
    vi.clearAllMocks();

    // Remount simulates browser reload
    render(
      <ProjectIdLayout projectId={projectId}>
        <ResetControl />
      </ProjectIdLayout>,
    );

    expect(mockResize).toHaveBeenCalledWith([520, 880]);
  });

  it("clears persisted sizes when resetting the workbench layout", () => {
    savePersistedPanelSizes(storageKey, [500, 900], {
      minSizes: [112, 360],
      maxFirstPaneSize: 800,
    });
    expect(window.localStorage.getItem(storageKey)).toBe(JSON.stringify([500, 900]));

    render(
      <ProjectIdLayout projectId={projectId}>
        <ResetControl />
      </ProjectIdLayout>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Reset layout" }));
    expect(mockReset).toHaveBeenCalledTimes(1);
    expect(window.localStorage.getItem(storageKey)).toBeNull();

    clearPersistedPanelSizes(storageKey);
  });

  it("handles keyboard resize persistence safely", () => {
    render(
      <ProjectIdLayout projectId={projectId}>
        <ResetControl />
      </ProjectIdLayout>,
    );

    const container = screen.getByTestId("allotment").parentElement as HTMLDivElement;
    Object.defineProperty(container, "clientWidth", {
      configurable: true,
      value: 1000,
    });

    const separator = screen.getByRole("separator", {
      name: "Resize conversation sidebar",
    });
    fireEvent.keyDown(separator, { key: "End" });

    expect(mockResize).toHaveBeenCalled();
    const stored = window.localStorage.getItem(storageKey);
    expect(stored).not.toBeNull();
    const parsed = JSON.parse(stored as string) as [number, number];
    expect(parsed[0]).toBeGreaterThanOrEqual(112);
    expect(parsed[1]).toBeGreaterThanOrEqual(360);
  });
});
