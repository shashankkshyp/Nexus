import { z } from "zod";
import { NextResponse } from "next/server";
import { auth } from "@clerk/nextjs/server";

import { inngest } from "@/inngest/client";
import { convex } from "@/lib/convex-client";

import { api } from "../../../../../convex/_generated/api";
import { Id } from "../../../../../convex/_generated/dataModel";

export const requestSchema = z.object({
  projectId: z.string(),
});

export async function POST(request: Request) {
  const { userId } = await auth();

  if (!userId) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json(
      { error: "Invalid JSON body" },
      { status: 400 }
    );
  }

  const parsed = requestSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid request body" },
      { status: 400 }
    );
  }

  const { projectId } = parsed.data;

  const internalKey = process.env.NEXUS_CONVEX_INTERNAL_KEY;

  if (!internalKey) {
    return NextResponse.json(
      { error: "Internal key not configured" },
      { status: 500 }
    );
  }

  // Authorize: verify project exists and is owned by authenticated user
  const project = await convex.query(api.system.getProjectById, {
    internalKey,
    projectId: projectId as Id<"projects">,
  });

  if (!project) {
    return NextResponse.json(
      { error: "Project not found" },
      { status: 404 }
    );
  }

  if (project.ownerId !== userId) {
    return NextResponse.json(
      { error: "Unauthorized" },
      { status: 403 }
    );
  }

  const { cancelled } = await convex.mutation(
    api.system.cancelProcessingMessages,
    {
      internalKey,
      projectId: projectId as Id<"projects">,
      summary: "Request cancelled by user",
    },
  );

  if (cancelled.length === 0) {
    return NextResponse.json({ success: true, cancelled: false });
  }

  // Emit scoped cancel events after the atomic Convex transition has committed.
  await Promise.all(
    cancelled.map((msg) =>
      inngest.send({
        name: "message/cancel",
        data: {
          messageId: msg.messageId,
          ...(msg.executionId ? { executionId: msg.executionId } : {}),
        },
      }),
    ),
  );

  return NextResponse.json({
    success: true,
    cancelled: true,
    messageIds: cancelled.map((msg) => msg.messageId),
  });
};