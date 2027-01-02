// @vitest-environment jsdom
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";

const mockPush = vi.fn();
const mockDeleteProject = vi.fn();

type MockProject = {
  _id: string;
  name: string;
  updatedAt: number;
  importStatus?: "completed" | "failed" | "importing";
};

let mockProjects: MockProject[] = [];

vi.mock("next/link", () => ({
  default: ({
    href,
    children,
    ...props
  }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) => (
    <a href={href} {...props}>
      {children}
    </a>
  ),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: mockPush }),
}));

vi.mock("@/components/ui/button", () => ({
  Button: ({
    asChild,
    children,
    ...props
  }: React.ButtonHTMLAttributes<HTMLButtonElement> & {
    asChild?: boolean;
    children: React.ReactNode;
  }) => {
    if (asChild && React.isValidElement(children)) {
      return React.cloneElement(children as React.ReactElement, props as never);
    }
    return <button {...props}>{children}</button>;
  },
}));

vi.mock("@/components/ui/kbd", () => ({
  Kbd: ({ children }: { children: React.ReactNode }) => <span>{children}</span>,
}));

vi.mock("@/components/ui/spinner", () => ({
  Spinner: () => <div role="status">Loading</div>,
}));

vi.mock("@/components/ui/dropdown-menu", () => ({
  DropdownMenu: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DropdownMenuContent: () => null,
  DropdownMenuItem: () => null,
  DropdownMenuTrigger: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

vi.mock("@/features/projects/components/delete-project-dialog", () => ({
  DeleteProjectDialog: () => null,
}));

vi.mock("@/features/projects/hooks/use-projects", () => ({
  PROJECTS_PAGE_SIZE: 20,
  useProject: (projectId: string | null) => {
    if (!projectId) return undefined;
    return mockProjects.find((project) => project._id === projectId) ?? null;
  },
  useProjectsPartial: () => mockProjects,
  useProjectsPaginated: () => ({
    results: mockProjects,
    status: "Exhausted" as const,
    loadMore: vi.fn(),
    isLoading: false,
  }),
  useDeleteProject: () => mockDeleteProject,
}));

import { ProjectsList } from "@/features/projects/components/projects-list";
import { ProjectsCommandDialog } from "@/features/projects/components/projects-command-dialog";
import { getImportStatusLabel } from "@/features/projects/components/project-import-status";
import { useSelectedProjectStore } from "@/features/projects/store/use-selected-project-store";

describe("projects import status accessibility (Issue #251)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    Element.prototype.scrollIntoView = vi.fn();
    sessionStorage.clear();
    useSelectedProjectStore.setState({ selectedProjectId: null });
    mockProjects = [
      {
        _id: "project_completed",
        name: "Completed Repo",
        updatedAt: 1_700_000_400_000,
        importStatus: "completed",
      },
      {
        _id: "project_importing",
        name: "Importing Repo",
        updatedAt: 1_700_000_300_000,
        importStatus: "importing",
      },
      {
        _id: "project_failed",
        name: "Failed Repo",
        updatedAt: 1_700_000_200_000,
        importStatus: "failed",
      },
      {
        _id: "project_ordinary",
        name: "Ordinary Project",
        updatedAt: 1_700_000_100_000,
      },
    ];
  });

  afterEach(() => {
    cleanup();
    sessionStorage.clear();
    useSelectedProjectStore.setState({ selectedProjectId: null });
  });

  it("maps each importStatus to a concise accessible label or null", () => {
    expect(getImportStatusLabel("completed")).toBe("Imported from GitHub");
    expect(getImportStatusLabel("importing")).toBe("Importing from GitHub");
    expect(getImportStatusLabel("failed")).toBe("Import failed");
    expect(getImportStatusLabel(undefined)).toBeNull();
  });

  it("exposes accessible import status labels in ProjectsList for ContinueCard and rows while hiding decorative icons", () => {
    render(<ProjectsList onViewAll={vi.fn()} />);

    const completedLink = screen.getByRole("link", {
      name: /Imported from GitHub.*Completed Repo/,
    });
    expect(completedLink).toHaveAttribute("href", "/projects/project_completed");

    const importingLink = screen.getByRole("link", {
      name: /Importing from GitHub.*Importing Repo/,
    });
    expect(importingLink).toHaveAttribute("href", "/projects/project_importing");

    const failedLink = screen.getByRole("link", {
      name: /Import failed.*Failed Repo/,
    });
    expect(failedLink).toHaveAttribute("href", "/projects/project_failed");

    const ordinaryLink = screen.getByRole("link", {
      name: /Ordinary Project/,
    });
    expect(ordinaryLink).toHaveAttribute("href", "/projects/project_ordinary");
    expect(ordinaryLink.textContent).not.toMatch(/Imported|Importing|Import failed/);

    // Verify decorative status icons are hidden from assistive technology
    for (const link of [completedLink, importingLink, failedLink, ordinaryLink]) {
      const svgs = link.querySelectorAll("svg");
      expect(svgs.length).toBeGreaterThanOrEqual(1);
      expect(svgs[0]).toHaveAttribute("aria-hidden", "true");
    }

    // Preserve selection behavior
    fireEvent.click(importingLink);
    expect(useSelectedProjectStore.getState().selectedProjectId).toBe(
      "project_importing",
    );
  });

  it("exposes accessible import status labels in ProjectsCommandDialog entries and preserves selection", () => {
    const onOpenChange = vi.fn();
    render(<ProjectsCommandDialog open onOpenChange={onOpenChange} />);

    const completedOption = screen.getByRole("option", {
      name: /Imported from GitHub.*Completed Repo/,
    });
    const importingOption = screen.getByRole("option", {
      name: /Importing from GitHub.*Importing Repo/,
    });
    const failedOption = screen.getByRole("option", {
      name: /Import failed.*Failed Repo/,
    });
    const ordinaryOption = screen.getByRole("option", {
      name: /Ordinary Project/,
    });
    expect(ordinaryOption.textContent).not.toMatch(
      /Imported|Importing|Import failed/,
    );

    for (const option of [
      completedOption,
      importingOption,
      failedOption,
      ordinaryOption,
    ]) {
      const svg = option.querySelector("svg");
      expect(svg).not.toBeNull();
      expect(svg).toHaveAttribute("aria-hidden", "true");
    }

    fireEvent.click(failedOption);
    expect(mockPush).toHaveBeenCalledWith("/projects/project_failed");
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });
});
