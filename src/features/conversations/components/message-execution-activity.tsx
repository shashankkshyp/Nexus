"use client";

import type { ComponentProps } from "react";
import { ExecutionActivityTimeline } from "./execution-activity-timeline";

export function MessageExecutionActivity({
  events,
  isProcessing,
}: {
  events: ComponentProps<typeof ExecutionActivityTimeline>["events"];
  isProcessing: boolean;
}) {
  if (events.length === 0) return null;
  return <ExecutionActivityTimeline events={events} isProcessing={isProcessing} />;
}
