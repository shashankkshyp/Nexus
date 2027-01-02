import { z } from "zod";
import { NextResponse } from "next/server";
import { auth } from "@clerk/nextjs/server";

import { inngest } from "@/inngest/client";
import { enforceAiRateLimit } from "@/lib/ai-rate-limit";
import { convex } from "@/lib/convex-client";

import { api } from "../../../../convex/_generated/api";
import { Id } from "../../../../convex/_generated/dataModel";

export const requestSchema = z.object({
  conversationId: z.string(),
  message: z.string().trim().min(1, "Message cannot be empty"),
});

export async function POST(request: Request) {
  const { userId } = await auth();

  if (!userId) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const internalKey = process.env.NEXUS_CONVEX_INTERNAL_KEY;

  if (!internalKey) {
    return NextResponse.json(
      { error: "Internal key not configured" },
      { status: 500 },
    );
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const parsedBody = requestSchema.safeParse(body);

  if (!parsedBody.success) {
    return NextResponse.json(
      { error: "Invalid request body" },
      { status: 400 },
    );
  }

  const { conversationId, message } = parsedBody.data;

  const conversation = await convex.query(api.system.getConversationById, {
    internalKey,
    conversationId: conversationId as Id<"conversations">,
  });

  if (!conversation) {
    return NextResponse.json(
      { error: "Conversation not found" },
      { status: 404 },
    );
  }

  const projectId = conversation.projectId;

  const project = await convex.query(api.system.getProjectById, {
    internalKey,
    projectId,
  });

  if (!project) {
    return NextResponse.json(
      { error: "Project not found" },
      { status: 404 },
    );
  }

  if (project.ownerId !== userId) {
    return NextResponse.json(
      { error: "Unauthorized" },
      { status: 403 },
    );
  }

  const limited = await enforceAiRateLimit(userId, "chat");
  if (limited) return limited;

  const executionId = `exec-${crypto.randomUUID()}`;

  const { assistantMessageId, cancelledMessages } = await convex.mutation(
    api.system.sendMessageWithReplacement,

    {
      internalKey,
      conversationId: conversationId as Id<"conversations">,
      projectId,
      content: message,
      executionId,
    },
  );

  // Notify any replaced Inngest runs after Convex has atomically cancelled them.
  if (cancelledMessages.length > 0) {
    await Promise.all(
      cancelledMessages.map((msg) =>
        inngest.send({
          name: "message/cancel",
          data: {
            messageId: msg.messageId,
            ...(msg.executionId ? { executionId: msg.executionId } : {}),
          },
        }),
      ),
    );
  }

  const event = await inngest.send({
    name: "message/sent",
    data: {
      messageId: assistantMessageId,
      conversationId,
      projectId,
      message,
      executionId,
    },
  });

  return NextResponse.json({
    success: true,
    eventId: event.ids[0],
    messageId: assistantMessageId,
    executionId,
  });
}
