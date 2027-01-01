// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";

import {
  ExecutionActivityTimeline,
  deriveExecutionProgressSummary,
} from "@/features/conversations/components/execution-activity-timeline";
import type { Doc, Id } from "../../convex/_generated/dataModel";

afterEach(() => {
  cleanup();
});

const baseEvent = (
  overrides: Partial<Doc<"executionEvents">> & {
    _id: string;
    startedAt: number;
    eventType: Doc<"executionEvents">["eventType"];
    status: Doc<"executionEvents">["status"];
  },
): Doc<"executionEvents"> => ({
  _creationTime: overrides.startedAt,
  conversationId: "conv_1" as Id<"conversations">,
  projectId: "proj_1" as Id<"projects">,
  messageId: "msg_1" as Id<"messages">,
  executionId: "exec_1",
  iteration: 1,
  ...overrides,
  _id: overrides._id as Id<"executionEvents">,
});

describe("ExecutionActivityTimeline live step progress summary", () => {
  it("does not render a progress summary when only milestones exist", () => {
    const events = [
      baseEvent({
        _id: "evt_start",
        startedAt: 100,
        iteration: 0,
        eventType: "execution_start",
        status: "running",
        summary: "Assistant execution started",
      }),
    ];

    render(<ExecutionActivityTimeline events={events} isProcessing />);

    expect(screen.queryByTestId("execution-progress-summary")).toBeNull();
    expect(screen.getByText("Assistant execution started")).toBeTruthy();
  });

  it("shows completed vs total steps and the currently running tool", () => {
    const events = [
      baseEvent({
        _id: "evt_1",
        startedAt: 100,
        toolExecutionId: "tool_1",
        toolName: "listFiles",
        description: "Listing project files",
        eventType: "tool_complete",
        status: "completed",
      }),
      baseEvent({
        _id: "evt_2",
        startedAt: 200,
        toolExecutionId: "tool_2",
        toolName: "readFiles",
        description: "Reading src/app/page.tsx",
        eventType: "tool_start",
        status: "running",
      }),
    ];

    render(<ExecutionActivityTimeline events={events} isProcessing />);

    const summary = screen.getByTestId("execution-progress-summary");
    expect(summary.textContent).toContain("Running readFiles");
    expect(summary.textContent).toContain("1/2 steps");

    const progressbar = screen.getByRole("progressbar", {
      name: "Execution step progress",
    });
    expect(progressbar.getAttribute("aria-valuemin")).toBe("0");
    expect(progressbar.getAttribute("aria-valuemax")).toBe("2");
    expect(progressbar.getAttribute("aria-valuenow")).toBe("1");
  });

  it("deduplicates repeated events for the same toolExecutionId", () => {
    const events = [
      baseEvent({
        _id: "evt_1_start",
        startedAt: 100,
        toolExecutionId: "tool_1",
        toolName: "updateFile",
        eventType: "tool_start",
        status: "running",
      }),
      baseEvent({
        _id: "evt_1_end",
        startedAt: 100,
        toolExecutionId: "tool_1",
        toolName: "updateFile",
        eventType: "tool_complete",
        status: "completed",
      }),
    ];

    render(<ExecutionActivityTimeline events={events} isProcessing={false} />);

    const summary = screen.getByTestId("execution-progress-summary");
    expect(summary.textContent).toContain("All steps complete");
    expect(summary.textContent).toContain("1/1 step");
  });

  it("surfaces failed and cancelled states accurately without fabricating completion", () => {
    const events = [
      baseEvent({
        _id: "evt_1",
        startedAt: 100,
        toolExecutionId: "tool_1",
        toolName: "listFiles",
        eventType: "tool_complete",
        status: "completed",
      }),
      baseEvent({
        _id: "evt_2",
        startedAt: 200,
        toolExecutionId: "tool_2",
        toolName: "updateFile",
        eventType: "tool_fail",
        status: "failed",
        error: "Permission denied",
      }),
    ];

    const { rerender } = render(
      <ExecutionActivityTimeline events={events} isProcessing={false} />,
    );

    const summary = screen.getByTestId("execution-progress-summary");
    expect(summary.textContent).toContain("1 failed");
    expect(summary.textContent).toContain("1/2 steps");

    rerender(
      <ExecutionActivityTimeline
        events={[
          baseEvent({
            _id: "evt_cancel",
            startedAt: 100,
            toolExecutionId: "tool_cancel",
            toolName: "runCommand",
            eventType: "tool_fail",
            status: "cancelled",
          }),
        ]}
        isProcessing={false}
      />,
    );

    const cancelledSummary = screen.getByTestId("execution-progress-summary");
    expect(cancelledSummary.textContent).toContain("1 cancelled");
    expect(cancelledSummary.textContent).toContain("0/1 step");
  });

  it("computes counts accurately with deriveExecutionProgressSummary", () => {
    const summary = deriveExecutionProgressSummary([
      baseEvent({
        _id: "evt_1",
        startedAt: 100,
        toolExecutionId: "t1",
        eventType: "tool_complete",
        status: "completed",
      }),
      baseEvent({
        _id: "evt_2",
        startedAt: 200,
        toolExecutionId: "t2",
        toolName: "searchFiles",
        eventType: "tool_start",
        status: "running",
      }),
      baseEvent({
        _id: "evt_3",
        startedAt: 300,
        toolExecutionId: "t3",
        eventType: "tool_fail",
        status: "failed",
      }),
      baseEvent({
        _id: "evt_4",
        startedAt: 400,
        toolExecutionId: "t4",
        eventType: "tool_start",
        status: "running",
        toolName: "readFiles",
      }),
    ]);

    expect(summary.totalSteps).toBe(4);
    expect(summary.completedSteps).toBe(1);
    expect(summary.runningSteps).toBe(2);
    expect(summary.failedSteps).toBe(1);
    expect(summary.cancelledSteps).toBe(0);
    expect(summary.activeTool?.toolName).toBe("readFiles");
  });

  it("shows waiting state while processing between completed steps", () => {
    const events = [
      baseEvent({
        _id: "evt_1",
        startedAt: 100,
        toolExecutionId: "tool_1",
        toolName: "listFiles",
        eventType: "tool_complete",
        status: "completed",
      }),
    ];

    render(<ExecutionActivityTimeline events={events} isProcessing />);

    const summary = screen.getByTestId("execution-progress-summary");
    expect(summary.textContent).toContain("Waiting for next step...");
    expect(summary.textContent).toContain("1/1 step");
  });
});
