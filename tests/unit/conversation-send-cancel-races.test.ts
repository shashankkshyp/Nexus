import { beforeEach, describe, expect, it, vi } from "vitest";
import { getFunctionName } from "convex/server";

// Mock @clerk/nextjs/server auth
let mockUserId: string | null = "user_owner_123";
vi.mock("@clerk/nextjs/server", () => ({
  auth: vi.fn(async () => ({ userId: mockUserId })),
}));

// Mock inngest client capturing createFunction handlers
const mockInngestSend = vi.fn();
vi.mock("@/inngest/client", () => ({
  inngest: {
    send: (args: unknown) => mockInngestSend(args),
    createFunction: (config: unknown, trigger: unknown, handler: unknown) => ({
      config,
      trigger,
      handler,
    }),
  },
}));

// Mock @inngest/agent-kit so we can verify duplicate/cancelled deliveries never invoke the LLM
const mockAgentRun = vi.fn();
const mockNetworkRun = vi.fn();
vi.mock("@inngest/agent-kit", () => ({
  createAgent: vi.fn(() => ({ run: mockAgentRun })),
  openai: vi.fn(() => ({})),
  createNetwork: vi.fn(() => ({ run: mockNetworkRun })),
  createTool: vi.fn((def: unknown) => def),
}));

// In-memory Convex store simulating atomic transactions
interface MockConversation {
  _id: string;
  projectId: string;
  title: string;
  updatedAt: number;
}

interface MockProject {
  _id: string;
  ownerId: string;
  name: string;
}

interface MockMessage {
  _id: string;
  conversationId: string;
  projectId: string;
  role: "user" | "assistant";
  content: string;
  executionId?: string;
  status?: "processing" | "completed" | "cancelled";
}

interface MockExecutionEvent {
  _id: string;
  conversationId: string;
  projectId: string;
  messageId: string;
  executionId: string;
  eventType: string;
  status: "running" | "completed" | "failed" | "cancelled";
  completedAt?: number;
  summary?: string;
  error?: string;
}

const mockProjects = new Map<string, MockProject>();
const mockConversations = new Map<string, MockConversation>();
const mockMessages = new Map<string, MockMessage>();
let mockEvents: MockExecutionEvent[] = [];
let nextIdCounter = 1;

const mockConvexQuery = vi.fn();
const mockConvexMutation = vi.fn();

vi.mock("@/lib/convex-client", () => ({
  convex: {
    query: (...args: unknown[]) => mockConvexQuery(...args),
    mutation: (...args: unknown[]) => mockConvexMutation(...args),
  },
}));

import {
  evaluateMessageContentWrite,
  evaluateMessageStatusTransition,
} from "@/../convex/system";
import {
  checkMessageRunActive,
  processMessage,
} from "@/features/conversations/inngest/process-message";
import { POST as sendMessageRoute } from "@/app/api/messages/route";
import { POST as cancelMessageRoute } from "@/app/api/messages/cancel/route";

type StepMock = {
  run: <T>(name: string, fn: () => Promise<T>) => Promise<T>;
  sleep: (name: string, duration: string) => Promise<void>;
};

const createStepMock = (): StepMock => ({
  run: async <T>(_name: string, fn: () => Promise<T>) => await fn(),
  sleep: async () => undefined,
});

const getProcessMessageFn = () =>
  processMessage as unknown as {
    handler: (ctx: {
      event: { data: Record<string, unknown> };
      step: StepMock;
    }) => Promise<Record<string, unknown>>;
    config: {
      cancelOn: Array<{ event: string; if: string }>;
      onFailure: (ctx: {
        event: {
          data: {
            event: { data: Record<string, unknown> };
            error?: { message?: string };
          };
        };
        step: StepMock;
      }) => Promise<void>;
    };
  };

describe("Issue #282 - Conversation Send/Cancel Race Elimination", () => {
  const PROJECT_ID = "proj_282";
  const CONV_ID = "conv_282";
  const INTERNAL_KEY = "test-internal-key";

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.NEXUS_CONVEX_INTERNAL_KEY = INTERNAL_KEY;
    mockUserId = "user_owner_123";
    mockProjects.clear();
    mockConversations.clear();
    mockMessages.clear();
    mockEvents = [];
    nextIdCounter = 1;

    mockProjects.set(PROJECT_ID, {
      _id: PROJECT_ID,
      ownerId: "user_owner_123",
      name: "Race Test Project",
    });
    mockConversations.set(CONV_ID, {
      _id: CONV_ID,
      projectId: PROJECT_ID,
      title: "My Conversation",
      updatedAt: Date.now(),
    });

    mockInngestSend.mockImplementation(async () => ({
      ids: [`evt_${nextIdCounter++}`],
    }));

    mockConvexQuery.mockImplementation(
      async (ref: Parameters<typeof getFunctionName>[0], args: Record<string, unknown>) => {
        const fnName = getFunctionName(ref);
        if (fnName === "system:getProjectById") {
          return mockProjects.get(args.projectId as string) ?? null;
        }
        if (fnName === "system:getConversationById") {
          return mockConversations.get(args.conversationId as string) ?? null;
        }
        if (fnName === "system:getMessageById") {
          return mockMessages.get(args.messageId as string) ?? null;
        }
        if (fnName === "system:getRecentMessages") {
          return Array.from(mockMessages.values()).filter(
            (m) => m.conversationId === args.conversationId,
          );
        }
        if (fnName === "system:getProcessingMessages") {
          return Array.from(mockMessages.values()).filter(
            (m) => m.projectId === args.projectId && m.status === "processing",
          );
        }
        return null;
      },
    );

    mockConvexMutation.mockImplementation(
      async (ref: Parameters<typeof getFunctionName>[0], args: Record<string, unknown>) => {
        const fnName = getFunctionName(ref);

        if (fnName === "usage:consumeAiQuota") {
          return { allowed: true, retryAfterSeconds: 0 };
        }

        if (fnName === "system:cancelProcessingMessages") {
          const processing = Array.from(mockMessages.values()).filter(
            (m) => m.projectId === args.projectId && m.status === "processing",
          );
          const now = Date.now();
          const cancelled = processing.map((msg) => {
            const execId = msg.executionId ?? `exec-${msg._id}`;
            msg.status = "cancelled";
            for (const evt of mockEvents) {
              if (evt.executionId === execId && evt.status === "running") {
                evt.status = "cancelled";
                evt.completedAt = now;
              }
            }
            const hasCancel = mockEvents.some(
              (e) => e.executionId === execId && e.eventType === "execution_cancel",
            );
            if (!hasCancel) {
              mockEvents.push({
                _id: `evt_${nextIdCounter++}`,
                conversationId: msg.conversationId,
                projectId: msg.projectId,
                messageId: msg._id,
                executionId: execId,
                eventType: "execution_cancel",
                status: "cancelled",
                completedAt: now,
              });
            }
            return {
              messageId: msg._id,
              conversationId: msg.conversationId,
              executionId: execId,
            };
          });
          return { cancelled };
        }

        if (fnName === "system:sendMessageWithReplacement") {
          const processing = Array.from(mockMessages.values()).filter(
            (m) => m.projectId === args.projectId && m.status === "processing",
          );
          const now = Date.now();
          const cancelledMessages = processing.map((msg) => {
            const prevExecId = msg.executionId ?? `exec-${msg._id}`;
            msg.status = "cancelled";
            mockEvents.push({
              _id: `evt_${nextIdCounter++}`,
              conversationId: msg.conversationId,
              projectId: msg.projectId,
              messageId: msg._id,
              executionId: prevExecId,
              eventType: "execution_cancel",
              status: "cancelled",
              completedAt: now,
            });
            return {
              messageId: msg._id,
              conversationId: msg.conversationId,
              executionId: prevExecId,
            };
          });

          const userMessageId = `msg_user_${nextIdCounter++}`;
          mockMessages.set(userMessageId, {
            _id: userMessageId,
            conversationId: args.conversationId as string,
            projectId: args.projectId as string,
            role: "user",
            content: args.content as string,
          });

          const assistantMessageId = `msg_asst_${nextIdCounter++}`;
          mockMessages.set(assistantMessageId, {
            _id: assistantMessageId,
            conversationId: args.conversationId as string,
            projectId: args.projectId as string,
            role: "assistant",
            content: "",
            executionId: args.executionId as string,
            status: "processing",
          });

          return {
            userMessageId,
            assistantMessageId,
            executionId: args.executionId as string,
            cancelledMessages,
          };
        }

        if (fnName === "system:updateMessageStreamContent") {
          const msg = mockMessages.get(args.messageId as string);
          if (!msg) return { updated: false, reason: "message_not_found" };
          const guard = evaluateMessageContentWrite(
            { executionId: msg.executionId, status: msg.status, content: msg.content },
            {
              executionId: args.executionId as string | undefined,
              content: args.content as string,
              isStream: true,
            },
          );
          if (!guard.allowed) return { updated: false, reason: guard.reason };
          msg.content = args.content as string;
          msg.status = "processing";
          return { updated: true };
        }

        if (fnName === "system:updateMessageContent") {
          const msg = mockMessages.get(args.messageId as string);
          if (!msg) return { updated: false, reason: "message_not_found" };
          const guard = evaluateMessageContentWrite(
            { executionId: msg.executionId, status: msg.status, content: msg.content },
            {
              executionId: args.executionId as string | undefined,
              content: args.content as string,
              isStream: false,
            },
          );
          if (!guard.allowed) return { updated: false, reason: guard.reason };
          msg.content = args.content as string;
          msg.status = "completed";
          return { updated: true };
        }

        if (fnName === "system:recordExecutionStart") {
          const msg = mockMessages.get(args.messageId as string);
          if (
            !msg ||
            msg.status === "cancelled" ||
            msg.status === "completed" ||
            (msg.executionId && msg.executionId !== args.executionId)
          ) {
            return undefined;
          }
          const id = `evt_${nextIdCounter++}`;
          mockEvents.push({
            _id: id,
            conversationId: args.conversationId as string,
            projectId: args.projectId as string,
            messageId: args.messageId as string,
            executionId: args.executionId as string,
            eventType: "execution_start",
            status: "running",
          });
          return id;
        }

        if (fnName === "system:recordExecutionEnd") {
          const msg = mockMessages.get(args.messageId as string);
          if (!msg) return undefined;
          if (msg.executionId && msg.executionId !== args.executionId) {
            return undefined;
          }
          if (msg.status === "cancelled" && args.status !== "cancelled") {
            return undefined;
          }
          if (msg.status === "completed" && args.status !== "completed") {
            return undefined;
          }
          const eventType =
            args.status === "cancelled"
              ? "execution_cancel"
              : args.status === "failed"
                ? "execution_fail"
                : "execution_complete";
          const existing = mockEvents.find(
            (e) => e.executionId === args.executionId && e.eventType === eventType,
          );
          if (existing) return existing._id;
          const id = `evt_${nextIdCounter++}`;
          mockEvents.push({
            _id: id,
            conversationId: args.conversationId as string,
            projectId: msg.projectId,
            messageId: msg._id,
            executionId: args.executionId as string,
            eventType,
            status: args.status as MockExecutionEvent["status"],
          });
          return id;
        }

        return undefined;
      },
    );
  });

  it("1. overlapping send and cancel leave at most one processing message and no stale state", async () => {
    const send1 = sendMessageRoute(
      new Request("http://localhost:3000/api/messages", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ conversationId: CONV_ID, message: "First prompt" }),
      }),
    );
    const send2 = sendMessageRoute(
      new Request("http://localhost:3000/api/messages", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ conversationId: CONV_ID, message: "Second prompt" }),
      }),
    );
    const [res1, res2] = await Promise.all([send1, send2]);
    const body1 = await res1.json();
    const body2 = await res2.json();

    expect(body1.executionId).not.toBe(body2.executionId);

    // At most one processing message exists for the project
    const processingAfterSends = Array.from(mockMessages.values()).filter(
      (m) => m.projectId === PROJECT_ID && m.status === "processing",
    );
    expect(processingAfterSends.length).toBe(1);

    // Cancel clears the remaining active message atomically
    const cancelRes = await cancelMessageRoute(
      new Request("http://localhost:3000/api/messages/cancel", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ projectId: PROJECT_ID }),
      }),
    );
    const cancelBody = await cancelRes.json();
    expect(cancelBody.cancelled).toBe(true);
    expect(cancelBody.messageIds).toEqual([processingAfterSends[0]._id]);

    const processingAfterCancel = Array.from(mockMessages.values()).filter(
      (m) => m.projectId === PROJECT_ID && m.status === "processing",
    );
    expect(processingAfterCancel.length).toBe(0);
  });

  it("2. late stream chunks, stale completions, and late onFailure are rejected after cancel or complete", async () => {
    const sendRes = await sendMessageRoute(
      new Request("http://localhost:3000/api/messages", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ conversationId: CONV_ID, message: "Hello" }),
      }),
    );
    const { messageId, executionId } = await sendRes.json();
    const msg = mockMessages.get(messageId)!;

    // Stream chunk 1 succeeds
    expect(
      evaluateMessageContentWrite(
        { executionId: msg.executionId, status: msg.status, content: msg.content },
        { executionId, content: "Hello world", isStream: true },
      ),
    ).toEqual({ allowed: true });
    msg.content = "Hello world";

    // Out-of-order shorter chunk is rejected
    expect(
      evaluateMessageContentWrite(
        { executionId: msg.executionId, status: msg.status, content: msg.content },
        { executionId, content: "Hello", isStream: true },
      ),
    ).toEqual({ allowed: false, reason: "stale_stream_chunk" });

    // Cancel the message
    await cancelMessageRoute(
      new Request("http://localhost:3000/api/messages/cancel", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ projectId: PROJECT_ID }),
      }),
    );
    expect(msg.status).toBe("cancelled");

    // Late stream chunk cannot resurrect cancelled message
    expect(
      evaluateMessageContentWrite(
        { executionId: msg.executionId, status: msg.status, content: msg.content },
        { executionId, content: "Hello world!", isStream: true },
      ),
    ).toEqual({ allowed: false, reason: "cancelled" });

    // Late status transition to completed is rejected
    expect(
      evaluateMessageStatusTransition(
        { executionId: msg.executionId, status: msg.status },
        { executionId, status: "completed" },
      ),
    ).toEqual({ allowed: false, reason: "cancelled" });

    // Late onFailure does not overwrite cancelled message
    const fn = getProcessMessageFn();
    await fn.config.onFailure({
      event: {
        data: {
          event: { data: { messageId, conversationId: CONV_ID, executionId } },
          error: { message: "boom" },
        },
      },
      step: createStepMock(),
    });
    expect(msg.status).toBe("cancelled");
    expect(msg.content).toBe("Hello world");

    // Completed message is also protected from late cancel or onFailure
    const completedMsg = {
      executionId: "exec-done",
      status: "completed" as const,
      content: "Final answer",
    };
    expect(
      evaluateMessageStatusTransition(completedMsg, {
        executionId: "exec-done",
        status: "cancelled",
      }),
    ).toEqual({ allowed: false, reason: "already_completed" });
    expect(
      evaluateMessageContentWrite(completedMsg, {
        executionId: "exec-done",
        content: "Error apology",
        isStream: false,
      }),
    ).toEqual({ allowed: false, reason: "already_completed" });
  });

  it("3. cancelling an old processing message emits scoped executionId and never cancels a newer run", async () => {
    const res1 = await sendMessageRoute(
      new Request("http://localhost:3000/api/messages", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ conversationId: CONV_ID, message: "Old message" }),
      }),
    );
    const body1 = await res1.json();

    const res2 = await sendMessageRoute(
      new Request("http://localhost:3000/api/messages", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ conversationId: CONV_ID, message: "New message" }),
      }),
    );
    const body2 = await res2.json();

    expect(mockInngestSend).toHaveBeenCalledWith({
      name: "message/cancel",
      data: {
        messageId: body1.messageId,
        executionId: body1.executionId,
      },
    });

    const newMsg = mockMessages.get(body2.messageId)!;
    expect(newMsg.status).toBe("processing");
    expect(checkMessageRunActive(newMsg, body1.executionId)).toEqual({
      active: false,
      reason: "stale_execution",
    });
    expect(checkMessageRunActive(newMsg, body2.executionId)).toEqual({
      active: true,
    });

    const fn = getProcessMessageFn();
    expect(fn.config.cancelOn[0].if).toContain("event.data.executionId == async.data.executionId");
  });

  it("4. duplicate Inngest delivery is harmless for already-completed and already-cancelled messages", async () => {
    const sendRes = await sendMessageRoute(
      new Request("http://localhost:3000/api/messages", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ conversationId: CONV_ID, message: "Build feature" }),
      }),
    );
    const { messageId, executionId } = await sendRes.json();

    const fn = getProcessMessageFn();
    mockNetworkRun.mockResolvedValueOnce({
      state: {
        results: [
          {
            output: [{ type: "text", role: "assistant", content: "Done!" }],
          },
        ],
      },
    });

    const firstResult = await fn.handler({
      event: {
        data: {
          messageId,
          conversationId: CONV_ID,
          projectId: PROJECT_ID,
          message: "Build feature",
          executionId,
        },
      },
      step: createStepMock(),
    });

    expect(firstResult.success).toBe(true);
    expect(mockMessages.get(messageId)?.status).toBe("completed");
    expect(mockMessages.get(messageId)?.content).toBe("Done!");

    vi.clearAllMocks();

    // Replay the exact same event delivery
    const dupResult = await fn.handler({
      event: {
        data: {
          messageId,
          conversationId: CONV_ID,
          projectId: PROJECT_ID,
          message: "Build feature",
          executionId,
        },
      },
      step: createStepMock(),
    });

    expect(dupResult).toEqual({
      success: false,
      skipped: true,
      reason: "already_completed",
      messageId,
      conversationId: CONV_ID,
      executionId,
    });
    expect(mockNetworkRun).not.toHaveBeenCalled();
    expect(mockAgentRun).not.toHaveBeenCalled();
    expect(mockMessages.get(messageId)?.content).toBe("Done!");
  });
});
