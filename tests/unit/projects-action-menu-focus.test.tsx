// @vitest-environment jsdom
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";

global.ResizeObserver = class ResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
};

window.HTMLElement.prototype.scrollIntoView = vi.fn();

const mockPush = vi.fn();
const mockDeleteProject = vi.fn();
const mockLoadMore = vi.fn();

const mockProjects = [
  {
    _id: "proj_1",
    name: "Alpha Project",
    updatedAt: Date.now() - 60_000,
    importStatus: "completed" as const,
  },
  {
    _id: "proj_2",
    name: "Beta Project",
    updatedAt: Date.now() - 120_000,
    importStatus: "completed" as const,
  },
];

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: mockPush }),
}));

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

vi.mock("sonner", () => ({
  toast: {
    error: vi.fn(),
    success: vi.fn(),
  },
}));

vi.mock("@/features/projects/hooks/use-projects", () => ({
  PROJECTS_PAGE_SIZE: 20,
  useProject: () => null,
  useProjectsPartial: () => mockProjects,
  useProjectsPaginated: () => ({
    results: mockProjects,
    status: "Exhausted" as const,
    loadMore: mockLoadMore,
    isLoading: false,
  }),
  useDeleteProject: () => mockDeleteProject,
}));

vi.mock("@/features/projects/store/use-selected-project-store", () => ({
  useSelectedProjectStore: (
    selector: (state: {
      selectedProjectId: null;
      setSelectedProjectId: () => void;
      clearSelectedProjectId: () => void;
    }) => unknown,
  ) =>
    selector({
      selectedProjectId: null,
      setSelectedProjectId: vi.fn(),
      clearSelectedProjectId: vi.fn(),
    }),
}));

import { ProjectsList } from "@/features/projects/components/projects-list";
import { ProjectsCommandDialog } from "@/features/projects/components/projects-command-dialog";

describe("Project action menu keyboard focus and reveal", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    cleanup();
  });

  it("reveals ProjectItem action trigger on group focus and retains visible focus styles", () => {
    render(<ProjectsList onViewAll={vi.fn()} />);

    const continueTrigger = screen.getByRole("button", {
      name: "Actions for Alpha Project",
    });
    const listItemTrigger = screen.getByRole("button", {
      name: "Actions for Beta Project",
    });

    expect(continueTrigger).toHaveClass(
      "focus-visible:text-foreground",
      "focus-visible:ring-2",
      "focus-visible:ring-ring",
    );

    expect(listItemTrigger).toHaveClass(
      "opacity-0",
      "group-hover:opacity-100",
      "group-focus-within:opacity-100",
      "focus-visible:opacity-100",
      "data-[state=open]:opacity-100",
      "focus-visible:text-foreground",
      "focus-visible:ring-2",
      "focus-visible:ring-ring",
    );

    const projectLink = screen.getByRole("link", { name: /Beta Project/i });
    projectLink.focus();
    expect(projectLink).toHaveFocus();

    listItemTrigger.focus();
    expect(listItemTrigger).toHaveFocus();
  });

  it("opens ProjectItem action menu with keyboard and closes on Escape returning focus to trigger", async () => {
    render(<ProjectsList onViewAll={vi.fn()} />);

    const trigger = screen.getByRole("button", {
      name: "Actions for Beta Project",
    });
    trigger.focus();
    expect(trigger).toHaveFocus();

    fireEvent.keyDown(trigger, { key: "Enter" });

    const deleteItem = await screen.findByRole("menuitem", {
      name: /Delete Project/i,
    });
    expect(deleteItem).toBeInTheDocument();
    expect(trigger).toHaveAttribute("data-state", "open");

    fireEvent.keyDown(deleteItem, { key: "Escape" });

    await waitFor(() => {
      expect(
        screen.queryByRole("menuitem", { name: /Delete Project/i }),
      ).not.toBeInTheDocument();
    });
    expect(trigger).toHaveAttribute("data-state", "closed");
    expect(trigger).toHaveFocus();
  });

  it("opens ContinueCard action menu with keyboard and closes on Escape returning focus to trigger", async () => {
    render(<ProjectsList onViewAll={vi.fn()} />);

    const trigger = screen.getByRole("button", {
      name: "Actions for Alpha Project",
    });
    trigger.focus();
    expect(trigger).toHaveFocus();

    fireEvent.keyDown(trigger, { key: "Enter" });

    const deleteItem = await screen.findByRole("menuitem", {
      name: /Delete Project/i,
    });
    expect(deleteItem).toBeInTheDocument();
    expect(trigger).toHaveAttribute("data-state", "open");

    fireEvent.keyDown(deleteItem, { key: "Escape" });

    await waitFor(() => {
      expect(
        screen.queryByRole("menuitem", { name: /Delete Project/i }),
      ).not.toBeInTheDocument();
    });
    expect(trigger).toHaveAttribute("data-state", "closed");
    expect(trigger).toHaveFocus();
  });

  it("reveals and focuses project delete button in ProjectsCommandDialog and opens delete confirmation", async () => {
    render(<ProjectsCommandDialog open onOpenChange={vi.fn()} />);

    const deleteBtn = await screen.findByRole("button", {
      name: "Delete Alpha Project",
    });

    expect(deleteBtn).toHaveClass(
      "opacity-0",
      "group-hover:opacity-100",
      "group-focus-within:opacity-100",
      "group-data-[selected=true]:opacity-100",
      "focus-visible:opacity-100",
      "focus-visible:text-destructive",
      "focus-visible:bg-destructive/10",
      "focus-visible:ring-2",
      "focus-visible:ring-ring",
    );

    deleteBtn.focus();
    expect(deleteBtn).toHaveFocus();

    fireEvent.click(deleteBtn);

    expect(
      await screen.findByRole("alertdialog", { name: "Delete project" }),
    ).toBeInTheDocument();
    expect(mockPush).not.toHaveBeenCalled();
  });
});
