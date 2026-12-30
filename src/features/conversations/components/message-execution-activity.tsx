"use client";

import { Button } from "@/components/ui/button";
import type { Id } from "../../../../convex/_generated/dataModel";
import { useMessageExecutionEvents } from "../hooks/use-conversations";
import { ExecutionActivityTimeline } from "./execution-activity-timeline";

export function MessageExecutionActivity({
  messageId,
  isProcessing,
}: {
  messageId: Id<"messages">;
  isProcessing: boolean;
}) {
  const { events, status, loadMore } = useMessageExecutionEvents(messageId);
  return (
    <>
      {(status === "CanLoadMore" || status === "LoadingMore") && (
        <Button type="button" variant="ghost" size="sm" className="self-start"
          disabled={status === "LoadingMore"} onClick={() => loadMore(30)}>
          {status === "LoadingMore" ? "Loading older activity..." : "Load older activity"}
        </Button>
      )}
      {events.length > 0 && <ExecutionActivityTimeline events={events} isProcessing={isProcessing} />}
    </>
  );
}
