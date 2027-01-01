import ky from "ky";
import { Octokit } from "octokit";
import { NonRetriableError } from "inngest";

import { convex } from "@/lib/convex-client";
import { inngest } from "@/inngest/client";

import { api } from "../../../../convex/_generated/api";
import { Doc, Id } from "../../../../convex/_generated/dataModel";
import { assertProjectOwnership, resolveUserGithubToken } from "./github-auth";
import {
  isRateLimitOrTransientError,
  mapWithConcurrency,
  sanitizeErrorForLog,
  withExponentialBackoff,
} from "./utils";

interface ExportToGithubEvent {
  projectId: Id<"projects">;
  exportRunId?: string;
  mode?: "create" | "sync";
  repoOwner?: string;
  repoName: string;
  expectedRepoId?: number;
  expectedBranch?: string;
  visibility?: "public" | "private";
  description?: string;
  commitMessage?: string;
  userId: string;
}

type ActiveRunCheck =
  | { active: true }
  | {
      active: false;
      reason:
        | "project_not_found"
        | "stale_run"
        | "cancelled"
        | "already_completed"
        | "already_failed";
    };

export const checkExportRunActive = (
  project: { exportRunId?: string; exportStatus?: string } | null | undefined,
  exportRunId: string,
): ActiveRunCheck => {
  if (!project) {
    return { active: false, reason: "project_not_found" };
  }
  if (!project.exportRunId || project.exportRunId !== exportRunId) {
    return { active: false, reason: "stale_run" };
  }
  if (project.exportStatus === "cancelled") {
    return { active: false, reason: "cancelled" };
  }
  if (project.exportStatus === "completed") {
    return { active: false, reason: "already_completed" };
  }
  if (project.exportStatus === "failed") {
    return { active: false, reason: "already_failed" };
  }
  return { active: true };
};

type FileWithUrl = Doc<"files"> & {
  storageUrl: string | null;
};

// Configurable constants for chunking and concurrency
export const EXPORT_BATCH_SIZE = 50;
export const EXPORT_CONCURRENCY_LIMIT = 5;

/**
 * Resolves the repository default branch name with a safe fallback to "main".
 */
export const resolveDefaultBranch = (defaultBranch?: string | null): string => {
  if (!defaultBranch || typeof defaultBranch !== "string") {
    return "main";
  }
  const trimmed = defaultBranch.trim();
  return trimmed.length > 0 ? trimmed : "main";
};

/**
 * Formats branch name into Git ref path (e.g. heads/main).
 */
export const getBranchRef = (branch: string): string => {
  const cleanBranch = branch.replace(/^refs\/heads\//, "").replace(/^heads\//, "");
  return `heads/${cleanBranch}`;
};

export const exportToGithub = inngest.createFunction(
  {
    id: "export-to-github",
    cancelOn: [
      {
        event: "github/export.cancel",
        if: "event.data.projectId == async.data.projectId && (async.data.exportRunId == null || event.data.exportRunId == async.data.exportRunId)",
      },
    ],
    onFailure: async ({ event, step }) => {
      const internalKey = process.env.NEXUS_CONVEX_INTERNAL_KEY;
      if (!internalKey) return;

      const { projectId, exportRunId } = event.data.event
        .data as ExportToGithubEvent;
      const errorMsg = event.data.error?.message || "Export failed";

      await step.run("set-failed-status", async () => {
        await convex.mutation(api.system.updateExportStatus, {
          internalKey,
          projectId,
          ...(exportRunId ? { exportRunId } : {}),
          status: "failed",
        });

        await convex.mutation(api.system.updateExportProgress, {
          internalKey,
          projectId,
          ...(exportRunId ? { exportRunId } : {}),
          progress: {
            ...(exportRunId ? { exportRunId } : {}),
            status: "failed",
            phase: "failed",
            retryable: true,
            totalFiles: 0,
            processedFiles: 0,
            successfulFiles: 0,
            failedFiles: 1,
            skippedFiles: 0,
            currentBatch: 0,
            totalBatches: 0,
            errorMessage: errorMsg,
          },
        });
      });
    },
  },
  {
    event: "github/export.repo",
  },
  async ({ event, step }) => {
    const {
      projectId,
      exportRunId: eventRunId,
      mode: eventMode,
      repoOwner: eventRepoOwner,
      repoName,
      expectedRepoId,
      visibility = "private",
      description,
      commitMessage,
      userId,
    } = event.data as ExportToGithubEvent;
    const mode: "create" | "sync" = eventMode === "sync" ? "sync" : "create";

    const internalKey = process.env.NEXUS_CONVEX_INTERNAL_KEY;
    if (!internalKey) {
      throw new NonRetriableError(
        "NEXUS_CONVEX_INTERNAL_KEY is not configured",
      );
    }

    const exportRunId = eventRunId;
    if (!exportRunId) {
      throw new NonRetriableError("Missing exportRunId for export workflow");
    }

    const verifyActiveRun = async (stepName: string): Promise<ActiveRunCheck> => {
      return await step.run(stepName, async () => {
        const project = await convex.query(api.system.getProjectById, {
          internalKey,
          projectId,
        });
        return checkExportRunActive(project, exportRunId);
      });
    };

    const skippedResult = (reason: string) => ({
      success: false,
      skipped: true,
      reason,
      exportRunId,
    });

    const getErrorStatus = (error: unknown): number | undefined => {
      if (!error || typeof error !== "object") return undefined;
      const status = (error as { status?: unknown }).status;
      return typeof status === "number" ? status : undefined;
    };

    const failExportRun = async (
      stepName: string,
      phase:
        | "validating_repo"
        | "creating_blobs"
        | "creating_tree"
        | "creating_commit"
        | "updating_ref",
      errorMessage: string,
      options: {
        retryable?: boolean;
        totalFiles?: number;
        processedFiles?: number;
        successfulFiles?: number;
        failedFiles?: number;
        skippedFiles?: number;
        currentBatch?: number;
        totalBatches?: number;
      } = {},
    ): Promise<never> => {
      await step.run(stepName, async () => {
        await convex.mutation(api.system.updateExportStatus, {
          internalKey,
          projectId,
          exportRunId,
          status: "failed",
        });

        await convex.mutation(api.system.updateExportProgress, {
          internalKey,
          projectId,
          exportRunId,
          progress: {
            exportRunId,
            status: "failed",
            phase,
            retryable: options.retryable ?? false,
            totalFiles: options.totalFiles ?? 0,
            processedFiles: options.processedFiles ?? 0,
            successfulFiles: options.successfulFiles ?? 0,
            failedFiles: options.failedFiles ?? 1,
            skippedFiles: options.skippedFiles ?? 0,
            currentBatch: options.currentBatch ?? 0,
            totalBatches: options.totalBatches ?? 0,
            errorMessage,
          },
        });
      });

      throw new NonRetriableError(errorMessage);
    };

    // Guard before starting: reject duplicate/stale/cancelled/reset deliveries harmlessly
    const initialCheck = await verifyActiveRun("verify-run-active-start");
    if (!initialCheck.active) {
      return skippedResult(initialCheck.reason);
    }

    // The userId travels in the event payload, so ownership is re-verified
    // against the authoritative project record before any credentialed work.
    await step.run("verify-project-ownership", async () => {
      await assertProjectOwnership(internalKey, projectId, userId);
    });

    // Set status to exporting (guarded by exportRunId)
    await step.run("set-exporting-status", async () => {
      await convex.mutation(api.system.updateExportStatus, {
        internalKey,
        projectId,
        exportRunId,
        status: "exporting",
      });
    });

    // Resolve the OAuth token from Clerk inside the worker so it never enters
    // the event payload, a step input/output, or a log.
    const githubToken = await resolveUserGithubToken(userId);
    const octokit = new Octokit({ auth: githubToken });

    // Get authenticated user
    const { data: user } = await step.run("get-github-user", async () => {
      return await withExponentialBackoff(async () => {
        return await octokit.rest.users.getAuthenticated();
      });
    });

    const beforeRepoStepCheck = await verifyActiveRun(
      mode === "sync"
        ? "verify-run-active-before-validate-repo"
        : "verify-run-active-before-create-repo",
    );
    if (!beforeRepoStepCheck.active) {
      return skippedResult(beforeRepoStepCheck.reason);
    }

    let targetOwner: string;
    let targetRepoName: string;
    let targetRepoId: number | undefined;
    let targetRepoUrl: string;
    let defaultBranch: string;
    let branchRef: string;
    let parentCommitSha: string;

    if (mode === "sync") {
      if (!eventRepoOwner || !repoName) {
        return await failExportRun(
          "set-missing-linked-repo-status",
          "validating_repo",
          "No linked GitHub repository is configured for this project. Create a repository first.",
          { retryable: false },
        );
      }

      let validatedRepo: {
        id?: number;
        html_url: string;
        name: string;
        ownerLogin: string;
        defaultBranch: string;
      };

      try {
        validatedRepo = await step.run("validate-linked-repo", async () => {
          const { data: existingRepo } = await withExponentialBackoff(
            async () => {
              return await octokit.rest.repos.get({
                owner: eventRepoOwner,
                repo: repoName,
              });
            },
          );

          if (existingRepo.permissions && existingRepo.permissions.push === false) {
            const err = new Error(
              `You do not have push (write) permission for ${eventRepoOwner}/${repoName}.`,
            );
            (err as Error & { status?: number }).status = 403;
            throw err;
          }

          if (
            expectedRepoId !== undefined &&
            existingRepo.id !== undefined &&
            existingRepo.id !== expectedRepoId
          ) {
            const err = new Error(
              `Linked repository ${eventRepoOwner}/${repoName} no longer matches the originally exported repository (it may have been deleted and recreated).`,
            );
            (err as Error & { status?: number }).status = 409;
            throw err;
          }

          return {
            id: existingRepo.id,
            html_url: existingRepo.html_url,
            name: existingRepo.name || repoName,
            ownerLogin: existingRepo.owner?.login || eventRepoOwner,
            defaultBranch: resolveDefaultBranch(existingRepo.default_branch),
          };
        });
      } catch (error) {
        const status = getErrorStatus(error);
        const rawMessage = error instanceof Error ? error.message : "Unknown error";
        let errorMessage = `Unable to access linked repository ${eventRepoOwner}/${repoName}: ${rawMessage}`;

        if (status === 404 || status === 410) {
          errorMessage = `Linked repository ${eventRepoOwner}/${repoName} was not found on GitHub (it may have been deleted or renamed). Unlink it or create a new repository.`;
        } else if (status === 401) {
          errorMessage =
            "GitHub authentication failed. Please reconnect your GitHub account and try again.";
        } else if (status === 403) {
          errorMessage = rawMessage.includes("push (write) permission")
            ? rawMessage
            : `Access denied to repository ${eventRepoOwner}/${repoName}. Ensure your GitHub account has write access.`;
        }

        return await failExportRun(
          "set-repo-validation-failure",
          "validating_repo",
          errorMessage,
          { retryable: isRateLimitOrTransientError(error).isTransient },
        );
      }

      targetOwner = validatedRepo.ownerLogin;
      targetRepoName = validatedRepo.name;
      targetRepoId = validatedRepo.id;
      targetRepoUrl = validatedRepo.html_url;
      defaultBranch = validatedRepo.defaultBranch;
      branchRef = getBranchRef(defaultBranch);

      try {
        parentCommitSha = await step.run("get-remote-head", async () => {
          return await withExponentialBackoff(async () => {
            const { data: ref } = await octokit.rest.git.getRef({
              owner: targetOwner,
              repo: targetRepoName,
              ref: branchRef,
            });
            return ref.object.sha;
          });
        });
      } catch (error) {
        const status = getErrorStatus(error);
        const rawMessage = error instanceof Error ? error.message : "Unknown error";
        const errorMessage =
          status === 404 || status === 409
            ? `Default branch '${defaultBranch}' was not found on ${targetOwner}/${targetRepoName}. Ensure the repository has an initial commit on '${defaultBranch}'.`
            : `Failed to read branch '${defaultBranch}' on ${targetOwner}/${targetRepoName}: ${rawMessage}`;

        return await failExportRun(
          "set-branch-lookup-failure",
          "validating_repo",
          errorMessage,
          { retryable: isRateLimitOrTransientError(error).isTransient },
        );
      }
    } else {
      // Create the new repository with auto_init to have an initial commit
      const { data: repo } = await step.run("create-repo", async () => {
        return await withExponentialBackoff(async () => {
          return await octokit.rest.repos.createForAuthenticatedUser({
            name: repoName,
            description: description || `Exported from Nexus`,
            private: visibility === "private",
            auto_init: true,
          });
        });
      });

      // Wait for GitHub to initialize the repo (auto_init is async on GitHub's side)
      await step.sleep("wait-for-repo-init", "3s");

      const afterSleepCheck = await verifyActiveRun(
        "verify-run-active-after-repo-init",
      );
      if (!afterSleepCheck.active) {
        return skippedResult(afterSleepCheck.reason);
      }

      targetOwner = repo.owner?.login ?? user.login;
      targetRepoName = repo.name ?? repoName;
      targetRepoId = repo.id;
      targetRepoUrl = repo.html_url;
      defaultBranch = resolveDefaultBranch(repo.default_branch);
      branchRef = getBranchRef(defaultBranch);

      // Get the initial commit SHA (we need this as parent for our commit)
      parentCommitSha = await step.run("get-initial-commit", async () => {
        return await withExponentialBackoff(async () => {
          try {
            const { data: ref } = await octokit.rest.git.getRef({
              owner: targetOwner,
              repo: targetRepoName,
              ref: branchRef,
            });
            return ref.object.sha;
          } catch (error) {
            // If default branch ref lookup fails, fallback to main then master
            if (defaultBranch !== "main") {
              try {
                const { data: mainRef } = await octokit.rest.git.getRef({
                  owner: targetOwner,
                  repo: targetRepoName,
                  ref: "heads/main",
                });
                return mainRef.object.sha;
              } catch {
                // Ignore fallback failure
              }
            }
            if (defaultBranch !== "master") {
              try {
                const { data: masterRef } = await octokit.rest.git.getRef({
                  owner: targetOwner,
                  repo: targetRepoName,
                  ref: "heads/master",
                });
                return masterRef.object.sha;
              } catch {
                // Ignore fallback failure
              }
            }
            throw error;
          }
        });
      });
    }

    // Fetch all project files with storage URLs
    const files = await step.run("fetch-project-files", async () => {
      return (await convex.query(api.system.getProjectFilesWithUrls, {
        internalKey,
        projectId,
      })) as FileWithUrl[];
    });

    // Build a map of file IDs to their full paths
    const buildFilePaths = (allFiles: FileWithUrl[]) => {
      const fileMap = new Map<Id<"files">, FileWithUrl>();
      allFiles.forEach((f) => fileMap.set(f._id, f));

      const getFullPath = (file: FileWithUrl): string => {
        if (!file.parentId) {
          return file.name;
        }

        const parent = fileMap.get(file.parentId);
        if (!parent) return file.name;

        return `${getFullPath(parent)}/${file.name}`;
      };

      const paths: Record<string, FileWithUrl> = {};
      allFiles.forEach((file) => {
        paths[getFullPath(file)] = file;
      });

      return paths;
    };

    const filePaths = buildFilePaths(files);

    // Filter to only actual files (not folders)
    const fileEntries = Object.entries(filePaths).filter(
      ([, file]) => file.type === "file",
    );

    if (fileEntries.length === 0) {
      throw new NonRetriableError("No files to export");
    }

    const totalFiles = fileEntries.length;
    const totalBatches = Math.max(1, Math.ceil(totalFiles / EXPORT_BATCH_SIZE));

    // Initialize progress record in Convex
    await step.run("init-progress", async () => {
      await convex.mutation(api.system.updateExportProgress, {
        internalKey,
        projectId,
        exportRunId,
        progress: {
          exportRunId,
          status: "running",
          phase: "creating_blobs",
          totalFiles,
          processedFiles: 0,
          successfulFiles: 0,
          failedFiles: 0,
          skippedFiles: 0,
          currentBatch: 0,
          totalBatches,
        },
      });
    });

    const allTreeItems: {
      path: string;
      mode: "100644";
      type: "blob";
      sha: string;
    }[] = [];

    let overallProcessed = 0;
    let overallSuccessful = 0;
    let overallFailed = 0;
    let overallSkipped = 0;

    // Process files in chunked batches across Inngest steps
    for (let batchIndex = 0; batchIndex < totalBatches; batchIndex++) {
      const start = batchIndex * EXPORT_BATCH_SIZE;
      const end = Math.min(start + EXPORT_BATCH_SIZE, totalFiles);
      const batchEntries = fileEntries.slice(start, end);

      if (batchEntries.length === 0) continue;

      const batchCheck = await verifyActiveRun(
        `verify-run-active-before-batch-${batchIndex + 1}-of-${totalBatches}`,
      );
      if (!batchCheck.active) {
        return skippedResult(batchCheck.reason);
      }

      const batchResult = await step.run(
        `create-blobs-batch-${batchIndex + 1}-of-${totalBatches}`,
        async () => {
          const items: {
            path: string;
            mode: "100644";
            type: "blob";
            sha: string;
          }[] = [];
          let batchFailed = 0;
          let batchSkipped = 0;

          await mapWithConcurrency(
            batchEntries,
            EXPORT_CONCURRENCY_LIMIT,
            async ([path, file]) => {
              let content: string;
              let encoding: "utf-8" | "base64" = "utf-8";

              if (file.content !== undefined) {
                // Text file
                content = file.content;
              } else if (file.storageUrl) {
                // Binary file - fetch and base64 encode
                try {
                  const response = await withExponentialBackoff(async () => {
                    return await ky.get(file.storageUrl!);
                  });
                  const buffer = Buffer.from(await response.arrayBuffer());
                  content = buffer.toString("base64");
                  encoding = "base64";
                } catch (err) {
                  console.error(
                    `Failed to fetch storage file for ${path}: ${sanitizeErrorForLog(err)}`,
                  );
                  batchFailed++;
                  return;
                }
              } else {
                // Skip empty files
                batchSkipped++;
                return;
              }

              try {
                const { data: blob } = await withExponentialBackoff(
                  async () => {
                    return await octokit.rest.git.createBlob({
                      owner: targetOwner,
                      repo: targetRepoName,
                      content,
                      encoding,
                    });
                  },
                );

                items.push({
                  path,
                  mode: "100644",
                  type: "blob",
                  sha: blob.sha,
                });
              } catch (err) {
                console.error(
                  `Failed to create blob for ${path}: ${sanitizeErrorForLog(err)}`,
                );
                batchFailed++;
              }
            },
          );

          return {
            items,
            processed: batchEntries.length,
            failed: batchFailed,
            skipped: batchSkipped,
          };
        },
      );

      allTreeItems.push(...batchResult.items);
      overallProcessed += batchResult.processed;
      overallSuccessful += batchResult.items.length;
      overallFailed += batchResult.failed;
      overallSkipped += batchResult.skipped;

      // Update progress in Convex after each batch (guarded by exportRunId)
      await step.run(
        `update-export-progress-batch-${batchIndex + 1}-of-${totalBatches}`,
        async () => {
          await convex.mutation(api.system.updateExportProgress, {
            internalKey,
            projectId,
            exportRunId,
            progress: {
              exportRunId,
              status: "running",
              phase: "creating_blobs",
              totalFiles,
              processedFiles: overallProcessed,
              successfulFiles: overallSuccessful,
              failedFiles: overallFailed,
              skippedFiles: overallSkipped,
              currentBatch: batchIndex + 1,
              totalBatches,
            },
          });
        },
      );
    }

    // Guard: Never create an incomplete commit if blob creation encountered failures
    if (overallFailed > 0 || allTreeItems.length === 0) {
      const errorMsg = `Export aborted: ${overallFailed} of ${totalFiles} file blobs failed to create. Retry to start a new export attempt.`;
      await step.run("set-partial-failure-status", async () => {
        await convex.mutation(api.system.updateExportStatus, {
          internalKey,
          projectId,
          exportRunId,
          status: "failed",
        });

        await convex.mutation(api.system.updateExportProgress, {
          internalKey,
          projectId,
          exportRunId,
          progress: {
            exportRunId,
            status: "failed",
            phase: "creating_blobs",
            retryable: true,
            totalFiles,
            processedFiles: overallProcessed,
            successfulFiles: overallSuccessful,
            failedFiles: overallFailed,
            skippedFiles: overallSkipped,
            currentBatch: totalBatches,
            totalBatches,
            errorMessage: errorMsg,
          },
        });
      });

      throw new NonRetriableError(errorMsg);
    }

    const beforeTreeCheck = await verifyActiveRun(
      "verify-run-active-before-create-tree",
    );
    if (!beforeTreeCheck.active) {
      return skippedResult(beforeTreeCheck.reason);
    }

    // Create the git tree (checkpoint phase & SHA on success, actionable failure on error)
    let treeSha: string;
    try {
      const { data: tree } = await step.run("create-tree", async () => {
        return await withExponentialBackoff(async () => {
          return await octokit.rest.git.createTree({
            owner: targetOwner,
            repo: targetRepoName,
            tree: allTreeItems,
          });
        });
      });
      treeSha = tree.sha;
    } catch (error) {
      const reason = error instanceof Error ? error.message : "Unknown error";
      const errorMsg = `Export failed while creating Git tree (${reason}). All ${allTreeItems.length} file blobs were prepared; retry to start a new export attempt.`;
      await step.run("set-tree-failure-status", async () => {
        await convex.mutation(api.system.updateExportStatus, {
          internalKey,
          projectId,
          exportRunId,
          status: "failed",
        });
        await convex.mutation(api.system.updateExportProgress, {
          internalKey,
          projectId,
          exportRunId,
          progress: {
            exportRunId,
            status: "failed",
            phase: "creating_tree",
            retryable: true,
            totalFiles,
            processedFiles: overallProcessed,
            successfulFiles: overallSuccessful,
            failedFiles: overallFailed,
            skippedFiles: overallSkipped,
            currentBatch: totalBatches,
            totalBatches,
            errorMessage: errorMsg,
          },
        });
      });
      throw new NonRetriableError(errorMsg);
    }

    await step.run("record-tree-checkpoint", async () => {
      await convex.mutation(api.system.updateExportProgress, {
        internalKey,
        projectId,
        exportRunId,
        progress: {
          exportRunId,
          status: "running",
          phase: "creating_commit",
          treeSha,
          totalFiles,
          processedFiles: overallProcessed,
          successfulFiles: overallSuccessful,
          failedFiles: overallFailed,
          skippedFiles: overallSkipped,
          currentBatch: totalBatches,
          totalBatches,
        },
      });
    });

    const beforeCommitCheck = await verifyActiveRun(
      "verify-run-active-before-create-commit",
    );
    if (!beforeCommitCheck.active) {
      return skippedResult(beforeCommitCheck.reason);
    }

    // Create the commit with the parent commit SHA
    const { data: commit } = await step.run("create-commit", async () => {
      return await withExponentialBackoff(async () => {
        return await octokit.rest.git.createCommit({
          owner: targetOwner,
          repo: targetRepoName,
          message:
            mode === "sync"
              ? commitMessage || "Sync changes from Nexus"
              : "Initial commit from Nexus",
          tree: treeSha,
          parents: [parentCommitSha],
        });
      });
    });

    await step.run("record-commit-checkpoint", async () => {
      await convex.mutation(api.system.updateExportProgress, {
        internalKey,
        projectId,
        exportRunId,
        progress: {
          exportRunId,
          status: "running",
          phase: "updating_ref",
          treeSha,
          commitSha: commit.sha,
          totalFiles,
          processedFiles: overallProcessed,
          successfulFiles: overallSuccessful,
          failedFiles: overallFailed,
          skippedFiles: overallSkipped,
          currentBatch: totalBatches,
          totalBatches,
        },
      });
    });

    const beforeRefCheck = await verifyActiveRun(
      "verify-run-active-before-update-ref",
    );
    if (!beforeRefCheck.active) {
      return skippedResult(beforeRefCheck.reason);
    }

    // Update the default branch reference to point to our new commit
    try {
      await step.run("update-branch-ref", async () => {
        return await withExponentialBackoff(async () => {
          return await octokit.rest.git.updateRef({
            owner: targetOwner,
            repo: targetRepoName,
            ref: branchRef,
            sha: commit.sha,
            force: mode !== "sync",
          });
        });
      });
    } catch (error) {
      const status = getErrorStatus(error);
      const rawMessage = error instanceof Error ? error.message : "Unknown error";
      const isConflict = status === 409 || status === 422;
      const errorMessage = isConflict
        ? `Remote conflict on ${targetOwner}/${targetRepoName} (${defaultBranch}): the branch was updated on GitHub while syncing. Retry to sync against the latest remote commit.`
        : `Failed to update branch '${defaultBranch}' on ${targetOwner}/${targetRepoName}: ${rawMessage}`;

      return await failExportRun("set-ref-update-failure", "updating_ref", errorMessage, {
        retryable: isRateLimitOrTransientError(error).isTransient,
        totalFiles,
        processedFiles: overallProcessed,
        successfulFiles: overallSuccessful,
        failedFiles: overallFailed,
        skippedFiles: overallSkipped,
        currentBatch: totalBatches,
        totalBatches,
      });
    }

    const beforeCompleteCheck = await verifyActiveRun(
      "verify-run-active-before-complete",
    );
    if (!beforeCompleteCheck.active) {
      return skippedResult(beforeCompleteCheck.reason);
    }

    // Set status to completed with repo URL and metadata (guarded by exportRunId)
    await step.run("set-completed-status", async () => {
      await convex.mutation(api.system.updateExportStatus, {
        internalKey,
        projectId,
        exportRunId,
        status: "completed",
        repoUrl: targetRepoUrl,
        repoOwner: targetOwner,
        repoName: targetRepoName,
        ...(targetRepoId !== undefined ? { repoId: targetRepoId } : {}),
        repoBranch: defaultBranch,
      });

      await convex.mutation(api.system.updateExportProgress, {
        internalKey,
        projectId,
        exportRunId,
        progress: {
          exportRunId,
          status: "completed",
          phase: "completed",
          treeSha,
          commitSha: commit.sha,
          retryable: false,
          totalFiles,
          processedFiles: overallProcessed,
          successfulFiles: overallSuccessful,
          failedFiles: overallFailed,
          skippedFiles: overallSkipped,
          currentBatch: totalBatches,
          totalBatches,
        },
      });
    });

    return {
      success: true,
      mode,
      exportRunId,
      repoUrl: targetRepoUrl,
      repoOwner: targetOwner,
      repoName: targetRepoName,
      repoBranch: defaultBranch,
      filesExported: allTreeItems.length,
    };
  },
);
