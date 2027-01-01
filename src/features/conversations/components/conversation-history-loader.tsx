"use client";

import { useLayoutEffect, useRef } from "react";
import type { PaginationStatus } from "convex/react";
import { useStickToBottomContext } from "use-stick-to-bottom";
import { Button } from "@/components/ui/button";

export function ConversationHistoryLoader({
  status,
  loadMore,
  firstMessageId,
}: {
  status: PaginationStatus;
  loadMore: (count: number) => void;
  firstMessageId?: string;
}) {
  const { scrollRef } = useStickToBottomContext();
  const anchor = useRef<{ id: string; top: number } | null>(null);

  useLayoutEffect(() => {
    if (!anchor.current || status === "LoadingMore") return;
    const previous = anchor.current;
    anchor.current = null;
    const element = document.getElementById(`history-message-${previous.id}`);
    const scroller = scrollRef.current;
    if (element && scroller) {
      scroller.scrollTop += element.getBoundingClientRect().top - previous.top;
    }
  }, [firstMessageId, status, scrollRef]);

  if (status !== "CanLoadMore" && status !== "LoadingMore") return null;
  return (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      className="self-center"
      disabled={status === "LoadingMore"}
      onClick={() => {
        const element = firstMessageId && document.getElementById(`history-message-${firstMessageId}`);
        if (element) anchor.current = { id: firstMessageId!, top: element.getBoundingClientRect().top };
        loadMore(30);
      }}
    >
      {status === "LoadingMore" ? "Loading older messages..." : "Load older messages"}
    </Button>
  );
}
