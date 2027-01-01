// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";

window.HTMLElement.prototype.scrollIntoView = vi.fn();

const { conversations } = vi.hoisted(() => ({
  conversations: [
    { _id: "conv_1", title: "First Conversation", _creationTime: Date.now() },
    { _id: "conv_2", title: "Second Conversation", _creationTime: Date.now() },
  ],
}));

vi.mock("@/features/conversations/hooks/use-conversations", () => ({
  CONVERSATIONS_PAGE_SIZE: 20,
  // The server does the search, so this does it too.
  useConversationsPaginated: ({ search }: { search: string }) => ({
    results: conversations.filter(({ title }) =>
      title.toLowerCase().includes(search.trim().toLowerCase()),
    ),
    status: "Exhausted",
    loadMore: vi.fn(),
  }),
  useRenameConversation: () => vi.fn(),
  useDeleteConversation: () => vi.fn(),
}));

import { PastConversationsDialog } from "@/features/conversations/components/past-conversations-dialog";
import { Id } from "@/../convex/_generated/dataModel";

describe("PastConversationsDialog clear search button", () => {
  const onOpenChange = vi.fn();
  const onSelect = vi.fn();

  const input = () => screen.getByRole<HTMLInputElement>("combobox");
  const clearButton = () =>
    screen.queryByRole("button", { name: "Clear conversation search" });
  const titles = () =>
    screen.getAllByRole("option").map((option) => option.querySelector("span")?.textContent);
  const highlighted = () =>
    screen.getAllByRole("option").findIndex(
      (option) => option.getAttribute("aria-selected") === "true",
    );
  const search = (value: string) => {
    fireEvent.change(input(), { target: { value } });
    // The dialog waits a moment before it asks for the new search.
    act(() => vi.advanceTimersByTime(200));
  };

  const expectUntouched = () => {
    expect(onSelect).not.toHaveBeenCalled();
    expect(onOpenChange).not.toHaveBeenCalled();
  };

  beforeEach(() => {
    vi.useFakeTimers();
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

  afterEach(() => {
    vi.useRealTimers();
  });

  it("is only there while the search has text", () => {
    expect(clearButton()).toBeNull();

    search("second");
    expect(clearButton()?.getAttribute("type")).toBe("button");

    search("");
    expect(clearButton()).toBeNull();

    // Spaces are text in the field too.
    search("  ");
    expect(clearButton()).not.toBeNull();
  });

  it("empties the search, shows every conversation and focuses the search field", () => {
    search("second");
    expect(titles()).toEqual(["Second Conversation"]);

    clearButton()!.focus();
    fireEvent.click(clearButton()!);

    expect(input().value).toBe("");
    expect(titles()).toEqual(["First Conversation", "Second Conversation"]);
    expect(document.activeElement).toBe(input());
    expect(clearButton()).toBeNull();
    expectUntouched();
  });

  it("keeps Enter and Space for itself", () => {
    search("conversation");
    const aboveTheButton = vi.fn();
    document.addEventListener("keydown", aboveTheButton);

    // fireEvent returns false once a handler prevents the default, and then the
    // browser would not press the button.
    expect(fireEvent.keyDown(clearButton()!, { key: "Enter" })).toBe(true);
    expect(fireEvent.keyDown(clearButton()!, { key: " " })).toBe(true);
    expect(fireEvent.keyUp(clearButton()!, { key: " " })).toBe(true);
    expect(aboveTheButton).not.toHaveBeenCalled();

    fireEvent.keyDown(clearButton()!, { key: "ArrowDown" });
    expect(aboveTheButton).toHaveBeenCalledTimes(1);

    document.removeEventListener("keydown", aboveTheButton);
    expectUntouched();
  });

  it("leaves the arrow keys and Enter in the search field to the list", () => {
    search("conversation");
    expect(highlighted()).toBe(0);

    fireEvent.keyDown(clearButton()!, { key: "ArrowDown" });
    expect(highlighted()).toBe(1);

    fireEvent.keyDown(input(), { key: "ArrowUp" });
    expect(highlighted()).toBe(0);

    fireEvent.keyDown(input(), { key: "Enter" });
    expect(onSelect).toHaveBeenCalledWith("conv_1");
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });
});
