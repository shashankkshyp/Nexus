// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";

window.HTMLElement.prototype.scrollIntoView = vi.fn();

const { conversations, projects, mockPush } = vi.hoisted(() => ({
  conversations: [
    { _id: "conv_1", title: "First Conversation", _creationTime: Date.now() },
    { _id: "conv_2", title: "Second Conversation", _creationTime: Date.now() },
  ],
  projects: [
    { _id: "proj_1", name: "Alpha", importStatus: undefined },
    { _id: "proj_2", name: "Beta", importStatus: "completed" },
  ],
  mockPush: vi.fn(),
}));

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: mockPush }) }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

vi.mock("@/features/conversations/hooks/use-conversations", () => ({
  CONVERSATIONS_PAGE_SIZE: 20,
  useConversationsPaginated: () => ({
    results: conversations,
    status: "Exhausted",
    loadMore: vi.fn(),
  }),
  useRenameConversation: () => vi.fn(),
  useDeleteConversation: () => vi.fn(),
}));

vi.mock("@/features/projects/hooks/use-projects", () => ({
  PROJECTS_PAGE_SIZE: 20,
  useProjectsPaginated: () => ({
    results: projects,
    status: "Exhausted",
    loadMore: vi.fn(),
  }),
  useDeleteProject: () => vi.fn(),
}));

import { PastConversationsDialog } from "@/features/conversations/components/past-conversations-dialog";
import { ProjectsCommandDialog } from "@/features/projects/components/projects-command-dialog";
import { Id } from "@/../convex/_generated/dataModel";

const highlighted = () =>
  screen
    .getAllByRole("option")
    .findIndex((option) => option.getAttribute("aria-selected") === "true");

// Enter and Space must stay with the button: they must not reach the command
// menu (which would open the highlighted row) and must not be prevented
// (which would stop the browser from pressing the button).
const expectKeysKeptByButton = (button: HTMLElement) => {
  const aboveTheButton = vi.fn();
  document.addEventListener("keydown", aboveTheButton);

  expect(fireEvent.keyDown(button, { key: "Enter" })).toBe(true);
  expect(fireEvent.keyDown(button, { key: " " })).toBe(true);
  expect(aboveTheButton).not.toHaveBeenCalled();

  document.removeEventListener("keydown", aboveTheButton);
};

describe("PastConversationsDialog row actions", () => {
  const onOpenChange = vi.fn();
  const onSelect = vi.fn();

  const renameButton = () =>
    screen.getByRole("button", { name: "Rename First Conversation" });
  const deleteButton = () =>
    screen.getByRole("button", { name: "Delete First Conversation" });

  beforeEach(() => {
    vi.clearAllMocks();
    render(
      <PastConversationsDialog
        projectId={"proj_1" as Id<"projects">}
        open={true}
        onOpenChange={onOpenChange}
        onSelect={onSelect}
      />,
    );
  });

  it("names every row action", () => {
    for (const { title } of conversations) {
      expect(
        screen.getByRole("button", { name: `Rename ${title}` }),
      ).toHaveAttribute("type", "button");
      expect(
        screen.getByRole("button", { name: `Delete ${title}` }),
      ).toHaveAttribute("type", "button");
    }
  });

  it("keeps Enter and Space on the action buttons away from the row", () => {
    expectKeysKeptByButton(renameButton());
    expectKeysKeptByButton(deleteButton());
    expect(onSelect).not.toHaveBeenCalled();
    expect(onOpenChange).not.toHaveBeenCalled();
  });

  it("starts renaming without opening the conversation", () => {
    fireEvent.click(renameButton());

    expect(
      screen.getByRole("textbox", { name: "Conversation title" }),
    ).toHaveValue("First Conversation");
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("asks to delete without opening the conversation", () => {
    fireEvent.click(deleteButton());

    expect(screen.getByRole("alertdialog")).toHaveTextContent(
      "Delete conversation?",
    );
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("leaves the arrow keys on an action button to the list", () => {
    expect(highlighted()).toBe(0);
    fireEvent.keyDown(renameButton(), { key: "ArrowDown" });
    expect(highlighted()).toBe(1);
    fireEvent.keyDown(deleteButton(), { key: "ArrowUp" });
    expect(highlighted()).toBe(0);
  });

  it("still opens the highlighted conversation with Enter in the search field", () => {
    fireEvent.keyDown(screen.getByRole("combobox"), { key: "Enter" });

    expect(onSelect).toHaveBeenCalledWith("conv_1");
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("still opens a conversation when its row is clicked", () => {
    fireEvent.click(screen.getByText("Second Conversation"));

    expect(onSelect).toHaveBeenCalledWith("conv_2");
  });

  it("closes the dialog with Escape from an action button", () => {
    fireEvent.keyDown(deleteButton(), { key: "Escape" });

    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(onSelect).not.toHaveBeenCalled();
  });
});

describe("ProjectsCommandDialog row actions", () => {
  const onOpenChange = vi.fn();

  const deleteButton = () =>
    screen.getByRole("button", { name: "Delete Alpha" });

  beforeEach(() => {
    vi.clearAllMocks();
    render(<ProjectsCommandDialog open={true} onOpenChange={onOpenChange} />);
  });

  it("names the delete action for every project", () => {
    for (const { name } of projects) {
      expect(
        screen.getByRole("button", { name: `Delete ${name}` }),
      ).toHaveAttribute("type", "button");
    }
  });

  it("keeps Enter and Space on the delete button away from the row", () => {
    expectKeysKeptByButton(deleteButton());
    expect(mockPush).not.toHaveBeenCalled();
    expect(onOpenChange).not.toHaveBeenCalled();
  });

  it("asks to delete without opening the project", () => {
    fireEvent.click(deleteButton());

    expect(screen.getByRole("alertdialog")).toHaveTextContent("Delete project");
    expect(mockPush).not.toHaveBeenCalled();
  });

  it("leaves the arrow keys on the delete button to the list", () => {
    expect(highlighted()).toBe(0);
    fireEvent.keyDown(deleteButton(), { key: "ArrowDown" });
    expect(highlighted()).toBe(1);
  });

  it("still opens the highlighted project with Enter in the search field", () => {
    fireEvent.keyDown(screen.getByRole("combobox"), { key: "Enter" });

    expect(mockPush).toHaveBeenCalledWith("/projects/proj_1");
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("still opens a project when its row is clicked", () => {
    fireEvent.click(screen.getByText("Beta"));

    expect(mockPush).toHaveBeenCalledWith("/projects/proj_2");
  });
});
