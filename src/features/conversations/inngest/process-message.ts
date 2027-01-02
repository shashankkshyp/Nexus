import { createAgent, openai, createNetwork } from '@inngest/agent-kit';

import { inngest } from "@/inngest/client";
import { Id } from "../../../../convex/_generated/dataModel";
import { NonRetriableError } from "inngest";
import { convex } from "@/lib/convex-client";
import { api } from "../../../../convex/_generated/api";
import { 
  CODING_AGENT_SYSTEM_PROMPT, 
  TITLE_GENERATOR_SYSTEM_PROMPT
} from "./constants";
import { DEFAULT_CONVERSATION_TITLE } from '../constants';
import { createReadFilesTool } from './tools/read-files';
import { createListFilesTool } from './tools/list-files';
import { createSearchFilesTool } from './tools/search-files';
import { createUpdateFileTool } from './tools/update-file';
import { createCreateFilesTool } from './tools/create-files';
import { createCreateFolderTool } from './tools/create-folder';
import { createRenameFileTool } from './tools/rename-file';
import { createDeleteFilesTool } from './tools/delete-files';
import { createScrapeUrlsTool } from './tools/scrape-urls';
import { ToolExecutionContext } from './tools/types';
import { createStreamBatcher } from './stream-batcher';

interface MessageEvent {
  messageId: Id<"messages">;
  conversationId: Id<"conversations">;
  projectId: Id<"projects">;
  message: string;
  executionId?: string;
}

type ActiveMessageRunCheck =
  | { active: true }
  | {
      active: false;
      reason:
        | "message_not_found"
        | "stale_execution"
        | "cancelled"
        | "already_completed";
    };

export const checkMessageRunActive = (
  message: { executionId?: string; status?: string } | null | undefined,
  executionId: string,
): ActiveMessageRunCheck => {
  if (!message) {
    return { active: false, reason: "message_not_found" };
  }
  if (message.executionId && message.executionId !== executionId) {
    return { active: false, reason: "stale_execution" };
  }
  if (message.status === "cancelled") {
    return { active: false, reason: "cancelled" };
  }
  if (message.status === "completed") {
    return { active: false, reason: "already_completed" };
  }
  return { active: true };
};

export const processMessage = inngest.createFunction(
  {
    id: "process-message",
    cancelOn: [
      {
        event: "message/cancel",
        if: "event.data.messageId == async.data.messageId && (async.data.executionId == null || event.data.executionId == async.data.executionId)",
      },
    ],
    onFailure: async ({ event, step }) => {
      const {
        messageId,
        conversationId,
        executionId: eventExecutionId,
      } = event.data.event.data as MessageEvent;
      const executionId = eventExecutionId ?? `exec-${messageId}`;
      const internalKey = process.env.NEXUS_CONVEX_INTERNAL_KEY;

      // Update the message with error content (guarded by executionId and terminal status)
      if (internalKey) {
        await step.run("update-message-on-failure", async () => {
          const updateResult = await convex.mutation(
            api.system.updateMessageContent,
            {
              internalKey,
              messageId,
              executionId,
              content:
                "My apologies, I encountered an error while processing your request. Let me know if you need anything else!",
            },
          );

          if (!updateResult?.updated) {
            return;
          }

          await convex.mutation(api.system.recordExecutionEnd, {
            internalKey,
            conversationId,
            messageId,
            executionId,
            status: "failed",
            error: "Process message failure handler triggered",
          });
        });
      }
    }
  },
  {
    event: "message/sent",
  },
  async ({ event, step }) => {
    const {
      messageId,
      conversationId,
      projectId,
      message,
      executionId: eventExecutionId,
    } = event.data as MessageEvent;

    const executionId = eventExecutionId ?? `exec-${messageId}`;
    const internalKey = process.env.NEXUS_CONVEX_INTERNAL_KEY; 

    if (!internalKey) {
      throw new NonRetriableError("NEXUS_CONVEX_INTERNAL_KEY is not configured");
    }

    const verifyActiveMessageRun = async (
      stepName: string,
    ): Promise<ActiveMessageRunCheck> => {
      return await step.run(stepName, async () => {
        const msg = await convex.query(api.system.getMessageById, {
          internalKey,
          messageId,
        });
        return checkMessageRunActive(msg, executionId);
      });
    };

    const skippedResult = (reason: string) => ({
      success: false,
      skipped: true,
      reason,
      messageId,
      conversationId,
      executionId,
    });

    // TODO: Check if this is needed
    await step.sleep("wait-for-db-sync", "1s");

    // Guard before doing any work: reject cancelled, completed, or superseded deliveries harmlessly
    const initialCheck = await verifyActiveMessageRun(
      "verify-message-active-start",
    );
    if (!initialCheck.active) {
      return skippedResult(initialCheck.reason);
    }

    const conversation = await step.run("get-conversation", async () => {
      return await convex.query(api.system.getConversationById, {
        internalKey,
        conversationId,
      });
    });

    if (!conversation) {
      throw new NonRetriableError("Conversation not found");
    }

    // Fetch recent messages for conversation context
    const recentMessages = await step.run("get-recent-messages", async () => {
      return await convex.query(api.system.getRecentMessages, {
        internalKey,
        conversationId,
        limit: 10,
      });
    });

    // Build system prompt with conversation history (exclude the current processing message)
    let systemPrompt = CODING_AGENT_SYSTEM_PROMPT;

    // Filter out the current processing message and empty messages
    const contextMessages = recentMessages.filter(
      (msg) => msg._id !== messageId && msg.content.trim() !== ""
    );

    if (contextMessages.length > 0) {
      const historyText = contextMessages
        .map((msg) => `${msg.role.toUpperCase()}: ${msg.content}`)
        .join("\n\n");

      systemPrompt += `\n\n## Previous Conversation (for context only - do NOT repeat these responses):\n${historyText}\n\n## Current Request:\nRespond ONLY to the user's new message below. Do not repeat or reference your previous responses.`;
    }

    // Generate conversation title if it's still the default
    const shouldGenerateTitle =
      conversation.title === DEFAULT_CONVERSATION_TITLE;

    if (shouldGenerateTitle) {
       const titleAgent = createAgent({
        name: "title-generator",
        system: TITLE_GENERATOR_SYSTEM_PROMPT,
        model: openai({
          model: "gpt-4.1-mini",
          defaultParameters: { temperature: 0 },
        }),
       });

       const { output } = await titleAgent.run(message, { step });

       const textMessage = output.find(
        (m) => m.type === "text" && m.role === "assistant"
      );

      if (textMessage?.type === "text") {
         const title = 
          typeof textMessage.content === "string"
            ? textMessage.content.trim()
            : textMessage.content
              .map((c) => c.text)
              .join("")
              .trim();

        if (title) {
          await step.run("update-conversation-title", async () => {
            await convex.mutation(api.system.updateConversationTitle, {
              internalKey,
              conversationId,
              title,
            });
          });
        }
      }
    }

    // Reuse event executionId (or fall back to deterministic id for legacy events)
    let currentIteration = 0;
    const toolCallCounters = new Map<string, number>();

    const toolContext: ToolExecutionContext = {
      executionId,
      conversationId,
      projectId,
      messageId,
      internalKey,
      getCurrentIteration: () => currentIteration,
      getNextToolCallIndex: (toolName: string) => {
        const key = `iter${currentIteration}-${toolName}`;
        const count = toolCallCounters.get(key) ?? 0;
        toolCallCounters.set(key, count + 1);
        return count;
      },
    };

    const beforeStartCheck = await verifyActiveMessageRun(
      "verify-message-active-before-execution",
    );
    if (!beforeStartCheck.active) {
      return skippedResult(beforeStartCheck.reason);
    }

    // Record execution start
    await step.run("record-execution-start", async () => {
      await convex.mutation(api.system.recordExecutionStart, {
        internalKey,
        conversationId,
        projectId,
        messageId,
        executionId,
      });
    });

    // Create the coding agent with file tools and lifecycle tracking
    const codingAgent = createAgent({
      name: "nexus",
      description: "An expert AI coding assistant",
      system: systemPrompt,
      model: openai({
        model: "gpt-4.1-mini",
        defaultParameters: { temperature: 0.3 },
      }),
      lifecycle: {
        onStart: async ({ network, prompt, history }) => {
          if (network) {
            currentIteration = network.state.results.length + 1;
          }
          return { prompt, history: history ?? [], stop: false };
        },
      },
      tools: [
        createListFilesTool({ internalKey, projectId, context: toolContext }),
        createSearchFilesTool({ internalKey, projectId, context: toolContext }),
        createReadFilesTool({ internalKey, context: toolContext }),
        createUpdateFileTool({ internalKey, context: toolContext }),
        createCreateFilesTool({ projectId, internalKey, context: toolContext }),
        createCreateFolderTool({ projectId, internalKey }),
        createRenameFileTool({ internalKey }),
        createDeleteFilesTool({ internalKey }),
        createScrapeUrlsTool(),
      ],
    });

    // Create network with single agent
    const network = createNetwork({
      name: "nexus-network",
      agents: [codingAgent],
      maxIter: 10,
      router: ({ network }) => {
        const lastResult = network.state.results.at(-1);
        const hasTextResponse = lastResult?.output.some(
          (m) => m.type === "text" && m.role === "assistant"
        );
        const hasToolCalls = lastResult?.output.some(
          (m) => m.type === "tool_call"
        );

        // Openai outputs text AND tool calls together
        // Only stop if there's text WITHOUT tool calls (final response)
        if (hasTextResponse && !hasToolCalls) {
          return undefined;
        }
        return codingAgent;
      }
    });

    let streamingStopped = false;

    const stream = createStreamBatcher(
      async (content) => {
        if (streamingStopped) return;
        const streamResult = await convex.mutation(
          api.system.updateMessageStreamContent,
          {
            internalKey,
            messageId,
            executionId,
            content,
          },
        );
        if (
          streamResult &&
          !streamResult.updated &&
          streamResult.reason !== "stale_stream_chunk"
        ) {
          streamingStopped = true;
        }
      },
      (error) => console.warn("[Streaming] Failed to update stream batch", error),
    );

    // Run the agent with streaming enabled
    const result = await network.run(message, {
      streaming: {
        simulateChunking: true,
        publish: async (evt) => {
          if (evt.event === "text.delta" && !streamingStopped) {
            const delta = evt.data?.delta as string | undefined;
            if (delta) {
              stream.append(delta);
            }
          }
        },
      },
    }).catch(async (error: unknown) => {
      await stream.close();
      throw error;
    });

    const streamedContent = await stream.close();

    // Extract the assistant's text response from the last agent result
    const lastResult = result.state.results.at(-1);
    const textMessage = lastResult?.output.find(
      (m) => m.type === "text" && m.role === "assistant"
    );

    let assistantResponse =
      streamedContent ||
      "I processed your request. Let me know if you need anything else!";

    if (textMessage?.type === "text") {
      const parsedText =
        typeof textMessage.content === "string"
          ? textMessage.content
          : textMessage.content.map((c) => c.text).join("");
      if (parsedText) {
        assistantResponse = parsedText;
      }
    }

    const beforeCompleteCheck = await verifyActiveMessageRun(
      "verify-message-active-before-complete",
    );
    if (!beforeCompleteCheck.active) {
      return skippedResult(beforeCompleteCheck.reason);
    }

    // Update the assistant message with the final response (sets status to completed)
    await step.run("update-assistant-message", async () => {
      const updateResult = await convex.mutation(
        api.system.updateMessageContent,
        {
          internalKey,
          messageId,
          executionId,
          content: assistantResponse,
        },
      );

      if (!updateResult?.updated) {
        return;
      }

      await convex.mutation(api.system.recordExecutionEnd, {
        internalKey,
        conversationId,
        messageId,
        executionId,
        status: "completed",
        summary: "Assistant execution completed successfully",
      });
    });

    return { success: true, messageId, conversationId, executionId };
  }
);
