import { z } from "zod";
import { NextResponse } from "next/server";
import { auth, clerkClient } from "@clerk/nextjs/server";

import { convex } from "@/lib/convex-client";
import { inngest } from "@/inngest/client";

import { api } from "../../../../../../convex/_generated/api";
import type { Id } from "../../../../../../convex/_generated/dataModel";

const requestSchema = z.object({
  projectId: z.string().trim().min(1, "projectId is required"),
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
      { error: "Invalid request body" },
      { status: 400 },
    );
  }

  const parseResult = requestSchema.safeParse(body);
  if (!parseResult.success) {
    return NextResponse.json(
      { error: "Invalid request body" },
      { status: 400 },
    );
  }

  const projectId = parseResult.data.projectId as Id<"projects">;

  const client = await clerkClient();
  const tokens = await client.users.getUserOauthAccessToken(userId, "github");
  const githubToken = tokens.data[0]?.token;

  if (!githubToken) {
    return NextResponse.json(
      { error: "GitHub not connected. Please reconnect your GitHub account." },
      { status: 400 },
    );
  }

  const internalKey = process.env.NEXUS_CONVEX_INTERNAL_KEY;
  if (!internalKey) {
    return NextResponse.json(
      { error: "Server configuration error" },
      { status: 500 },
    );
  }

  let source: { owner: string; repo: string };
  try {
    source = await convex.mutation(api.system.resetImportForRetry, {
      internalKey,
      projectId,
      userId,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Failed to retry import";
    if (message.includes("Project not found")) {
      return NextResponse.json({ error: message }, { status: 404 });
    }
    if (message.includes("Unauthorized")) {
      return NextResponse.json({ error: message }, { status: 403 });
    }
    if (message.includes("Only failed imports")) {
      return NextResponse.json({ error: message }, { status: 409 });
    }
    return NextResponse.json({ error: message }, { status: 400 });
  }

  try {
    const event = await inngest.send({
      name: "github/import.repo",
      data: {
        owner: source.owner,
        repo: source.repo,
        projectId,
        userId,
      },
    });

    return NextResponse.json({
      success: true,
      projectId,
      eventId: event.ids[0],
    });
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Failed to schedule import retry";
    await convex.mutation(api.system.updateImportStatus, {
      internalKey,
      projectId,
      status: "failed",
    });
    await convex.mutation(api.system.updateImportProgress, {
      internalKey,
      projectId,
      progress: {
        status: "failed",
        totalFiles: 0,
        processedFiles: 0,
        successfulFiles: 0,
        failedFiles: 1,
        skippedFiles: 0,
        currentBatch: 0,
        totalBatches: 0,
        errorMessage: message,
      },
    });

    return NextResponse.json({ error: message }, { status: 502 });
  }
}
