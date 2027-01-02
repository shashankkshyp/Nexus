import { z } from "zod";
import { NextResponse } from "next/server";
import { auth, clerkClient } from "@clerk/nextjs/server";
import { Octokit } from "octokit";
import { getGitHubImportSelection } from "@/features/projects/inngest/github-import-paths";

import { parseGitHubUrl } from "@/app/api/github/import/route";

const requestSchema = z.object({
  url: z.string().trim().min(1, "URL is required"),
  selectedPath: z.string().optional(),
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
      { status: 400 }
    );
  }

  const parseResult = requestSchema.safeParse(body);
  if (!parseResult.success) {
    return NextResponse.json(
      { error: "Invalid request body" },
      { status: 400 }
    );
  }

  const { url, selectedPath } = parseResult.data;

  let owner: string;
  let repo: string;
  try {
    const parsed = parseGitHubUrl(url);
    owner = parsed.owner;
    repo = parsed.repo;
  } catch {
    return NextResponse.json(
      { error: "Invalid GitHub URL" },
      { status: 400 }
    );
  }

  const client = await clerkClient();
  const tokens = await client.users.getUserOauthAccessToken(
    userId,
    "github"
  );
  const githubToken = tokens.data[0]?.token;

  if (!githubToken) {
    return NextResponse.json(
      { error: "GitHub not connected. Please reconnect your GitHub account." },
      { status: 400 }
    );
  }

  const octokit = new Octokit({ auth: githubToken });

  try {
    // 1. Fetch repository metadata
    const { data: repoData } = await octokit.rest.repos.get({
      owner,
      repo,
    });

    const defaultBranch = repoData.default_branch || "main";

    // 2. Fetch repository tree and calculate selected file scope
    let fileCount = 0;
    let sampleFiles: string[] = [];
    let truncated = false;
    let directories: string[] = [];

    try {
      const { data: treeData } = await octokit.rest.git.getTree({
        owner,
        repo,
        tree_sha: defaultBranch,
        recursive: "1",
      });

      const tree = treeData.tree || [];
      truncated = Boolean(treeData.truncated);

      directories = tree
        .filter((item) => item.type === "tree" && item.path)
        .map((item) => item.path!)
        .sort();

      if (selectedPath && truncated) {
        return NextResponse.json(
          {
            error:
              "The repository tree is too large to validate this folder selection. Please try importing the entire repository.",
          },
          { status: 400 }
        );
      }

      const selection = getGitHubImportSelection(tree, selectedPath);

      fileCount = selection.files.length;
      sampleFiles = selection.files
        .slice(0, 8)
        .map((item) => item.path);
        } catch (error) {
          if (selectedPath) {
            return NextResponse.json(
              {
                error:
                  error instanceof Error
                    ? error.message
                    : "Unable to validate the selected directory.",
              },
              { status: 400 }
            );
          }
        }

    return NextResponse.json({
      success: true,
      owner: repoData.owner.login || owner,
      repo: repoData.name || repo,
      defaultBranch,
      description: repoData.description || null,
      isPrivate: repoData.private,
      fileCount,
      sampleFiles,
      truncated,
      directories,
    });
  } catch (error: unknown) {
    const err = error as Record<string, unknown>;
    const status = typeof err?.status === "number" ? err.status : undefined;
    const message = typeof err?.message === "string" ? err.message.toLowerCase() : "";

    if (
      status === 429 ||
      (status === 403 &&
        (message.includes("rate limit") ||
          message.includes("secondary rate limit") ||
          message.includes("abuse detection")))
    ) {
      return NextResponse.json(
        { error: "GitHub API rate limit exceeded. Please wait a moment before trying again." },
        { status: 429 }
      );
    }

    if (status === 404 || status === 403 || message.includes("not found")) {
      return NextResponse.json(
        { error: "Repository not found or you do not have permission to access it." },
        { status: 404 }
      );
    }

    return NextResponse.json(
      { error: "Unable to retrieve repository preview. Please check the URL and try again." },
      { status: 500 }
    );
  }
}
