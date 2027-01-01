import { z } from "zod";
import { NextResponse } from "next/server";
import { auth, clerkClient } from "@clerk/nextjs/server";

import { inngest } from "@/inngest/client";
import { convex } from "@/lib/convex-client";
import { githubRepoNameSchema } from "@/lib/github-repo-name";

import { api } from "../../../../../convex/_generated/api";
import { Id } from "../../../../../convex/_generated/dataModel";

export const requestSchema = z
  .object({
    mode: z.enum(["create", "sync"]).optional(),
    projectId: z.string(),
    repoName: githubRepoNameSchema.optional(),
    visibility: z.enum(["public", "private"]).default("private"),
    description: z.string().max(350).optional(),
    commitMessage: z.string().trim().min(1).max(200).optional(),
  })
  .superRefine((data, ctx) => {
    if (data.mode !== "sync" && !data.repoName) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["repoName"],
        message: "Repository name is required",
      });
    }
  });

export function parseGithubRepoUrl(
  url: string | undefined,
): { owner: string; repo: string } | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    if (parsed.hostname !== "github.com" && parsed.hostname !== "www.github.com") {
      return null;
    }
    const parts = parsed.pathname.replace(/^\/+|\/+$/g, "").split("/");
    if (parts.length < 2 || !parts[0] || !parts[1]) {
      return null;
    }
    return {
      owner: parts[0],
      repo: parts[1].replace(/\.git$/, ""),
    };
  } catch {
    return null;
  }
}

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

  const result = requestSchema.safeParse(body);
  if (!result.success) {
    const repoNameIssue = result.error.issues.find(
      (issue) => issue.path[0] === "repoName"
    );
    return NextResponse.json(
      { error: repoNameIssue?.message ?? "Invalid request body" },
      { status: 400 }
    );
  }

  const parsed = result.data;
  const projectId = parsed.projectId;
  const mode: "create" | "sync" = parsed.mode ?? "create";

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

  let linkedOwner: string | undefined;
  let linkedRepoName: string | undefined;
  if (mode === "sync") {
    const fallbackRepo = parseGithubRepoUrl(project.exportRepoUrl);
    linkedOwner = project.exportRepoOwner ?? fallbackRepo?.owner;
    linkedRepoName = project.exportRepoName ?? fallbackRepo?.repo;

    if (!linkedOwner || !linkedRepoName) {
      return NextResponse.json(
        {
          error:
            "No linked GitHub repository found for this project. Create a repository first.",
        },
        { status: 400 }
      );
    }
  }

  const client = await clerkClient();
  const tokens = await client.users.getUserOauthAccessToken(userId, "github");
  const githubToken = tokens.data[0]?.token;

  if (!githubToken) {
    return NextResponse.json(
      { error: "GitHub not connected. Please reconnect your GitHub account." },
      { status: 400 }
    );
  }

  const exportRunId = crypto.randomUUID();

  const startResult = await convex.mutation(api.system.startExportRun, {
    internalKey,
    projectId: projectId as Id<"projects">,
    exportRunId,
    mode,
  });

  if (!startResult.started) {
    if (startResult.reason === "export_in_progress") {
      return NextResponse.json(
        {
          error:
            "An export is already running for this project. Wait for it to finish or cancel it first.",
          reason: startResult.reason,
        },
        { status: 409 }
      );
    }

    return NextResponse.json(
      { error: "Unable to start export run", reason: startResult.reason },
      { status: 409 }
    );
  }

  const eventData =
    mode === "sync"
      ? {
          projectId,
          exportRunId,
          mode: "sync" as const,
          repoOwner: linkedOwner!,
          repoName: linkedRepoName!,
          expectedRepoId: project.exportRepoId,
          expectedBranch: project.exportRepoBranch,
          commitMessage: parsed.commitMessage,
          userId,
        }
      : {
          projectId,
          exportRunId,
          mode: "create" as const,
          repoName: parsed.repoName!,
          visibility: parsed.visibility,
          description: parsed.description,
          userId,
        };

  let event: Awaited<ReturnType<typeof inngest.send>>;
  try {
    event = await inngest.send({
      name: "github/export.repo",
      data: eventData,
    });
  } catch (error) {
    console.error("Failed to dispatch GitHub export:", error);

    // No worker will finish this run, so release it. Otherwise it would block every later export.
    await convex.mutation(api.system.updateExportStatus, {
      internalKey,
      projectId: projectId as Id<"projects">,
      exportRunId,
      status: "failed",
    });

    return NextResponse.json(
      { error: "Unable to start the export. Please try again." },
      { status: 500 }
    );
  }

  return NextResponse.json({ 
    success: true, 
    projectId,
    exportRunId,
    mode,
    eventId: event.ids[0]
  });
};