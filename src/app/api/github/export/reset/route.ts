import { z } from "zod";
import { NextResponse } from "next/server";
import { auth } from "@clerk/nextjs/server";

import { convex } from "@/lib/convex-client";
import { inngest } from "@/inngest/client";

import { api } from "../../../../../../convex/_generated/api";
import { Id } from "../../../../../../convex/_generated/dataModel";

export const requestSchema = z.object({
  projectId: z.string(),
  unlink: z.boolean().optional(),
});

export async function POST(request: Request) {
  const { userId } = await auth();

  if (!userId) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const internalKey = process.env.NEXUS_CONVEX_INTERNAL_KEY;

  if (!internalKey) {
    return NextResponse.json(
      { error: "Server configuration error" },
      { status: 500 }
    );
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

  const { projectId, unlink } = parsed.data;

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

  const runIdentity = project.exportRunId
    ? { exportRunId: project.exportRunId }
    : {};

  // Resetting frees the project for a new export, so stop the active worker first.
  if (project.exportStatus === "exporting") {
    await inngest.send({
      name: "github/export.cancel",
      data: { projectId, ...runIdentity },
    });
  }

  const resetResult = await convex.mutation(api.system.updateExportStatus, {
    internalKey,
    projectId: projectId as Id<"projects">,
    ...runIdentity,
    status: undefined,
    ...(unlink ? { unlinkRepo: true } : {}),
  });

  if (resetResult.reason === "stale_run") {
    return NextResponse.json(
      {
        error: "A newer export has started for this project.",
        reason: resetResult.reason,
      },
      { status: 409 }
    );
  }

  return NextResponse.json({ 
    success: true, 
    projectId, 
  });
}
