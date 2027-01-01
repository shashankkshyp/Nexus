// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const scroll = vi.hoisted(() => ({ current: null as HTMLDivElement | null }));
vi.mock("use-stick-to-bottom", () => ({
  useStickToBottomContext: () => ({ scrollRef: scroll }),
}));

import { ConversationHistoryLoader } from "@/features/conversations/components/conversation-history-loader";

afterEach(() => { cleanup(); vi.restoreAllMocks(); scroll.current = null; });

describe("conversation history loader", () => {
  it("loads older messages and preserves the visible anchor when they arrive", () => {
    const scroller = document.createElement("div");
    scroller.scrollTop = 20;
    scroll.current = scroller;
    const message = document.createElement("div");
    message.id = "history-message-m2";
    document.body.append(message);
    let top = 50;
    vi.spyOn(message, "getBoundingClientRect").mockImplementation(() => ({ top }) as DOMRect);
    const loadMore = vi.fn();
    const view = render(<ConversationHistoryLoader status="CanLoadMore" loadMore={loadMore} firstMessageId="m2" />);
    fireEvent.click(screen.getByRole("button", { name: "Load older messages" }));
    expect(loadMore).toHaveBeenCalledWith(30);
    view.rerender(<ConversationHistoryLoader status="LoadingMore" loadMore={loadMore} firstMessageId="m2" />);
    expect((screen.getByRole("button", { name: "Loading older messages..." }) as HTMLButtonElement).disabled).toBe(true);
    top = 150;
    view.rerender(<ConversationHistoryLoader status="Exhausted" loadMore={loadMore} firstMessageId="m1" />);
    expect(scroller.scrollTop).toBe(120);
    expect(screen.queryByRole("button")).toBeNull();
    message.remove();
  });
});
