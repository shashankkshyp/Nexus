import { paginationOptsValidator } from "convex/server";
import { internalMutation, mutation, query, type MutationCtx } from "./_generated/server";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { v } from "convex/values";
import { verifyAuth } from "./auth";
import { releaseStorage } from "./storage";

// Bounded batch sizes keep every deletion transaction well inside Convex limits.
export const MESSAGE_BATCH_SIZE = 200;
export const CONVERSATION_BATCH_SIZE = 100;
export const FILE_BATCH_SIZE = 100;
export const EXECUTION_EVENT_BATCH_SIZE = 500;

function isHiddenProject(project: Pick<Doc<"projects">, "deletionState"> | null | undefined): boolean {
  return project?.deletionState === "deleting" || project?.deletionState === "failed";
}

async function deleteStorageForFile(
  ctx: MutationCtx,
  file: Pick<Doc<"files">, "_id" | "storageId">,
) {
  if (!file.storageId) return;
  try {
    await ctx.storage.delete(file.storageId);
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    // Only treat known "not found" / 404 storage errors as benign idempotency cases.
    const isNotFoundError =
      errorMessage.toLowerCase().includes("not found") ||
      errorMessage.includes("404");

    if (!isNotFoundError) {
      throw new Error(
        `Failed to delete storage file ${file.storageId} for file ${file._id}: ${errorMessage}`,
      );
    }
    console.warn(
      `Storage file ${file.storageId} for file ${file._id} already removed or not found:`,
      errorMessage,
    );
  }
}

/**
 * Deletes up to one batch of execution events for a project: those that record
 * its id, then any that are only tied to one of its conversations.
 * Returns true when the batch filled up, so more events may remain.
 */
async function deleteExecutionEventBatch(
  ctx: MutationCtx,
  projectId: Id<"projects">,
  conversationIds: Id<"conversations">[],
) {
  let remaining = EXECUTION_EVENT_BATCH_SIZE;

  const projectEvents = await ctx.db
    .query("executionEvents")
    .withIndex("by_project", (q) => q.eq("projectId", projectId))
    .take(remaining);

  for (const event of projectEvents) {
    await ctx.db.delete("executionEvents", event._id);
  }
  remaining -= projectEvents.length;

  for (const conversationId of conversationIds) {
    if (remaining === 0) break;

    const events = await ctx.db
      .query("executionEvents")
      .withIndex("by_conversation", (q) => q.eq("conversationId", conversationId))
      .take(remaining);

    for (const event of events) {
      await ctx.db.delete("executionEvents", event._id);
    }
    remaining -= events.length;
  }

  return remaining === 0;
}

/**
 * Runs one bounded cascading deletion pass for a project.
 * Phases execute in dependency order and remove the project record only after
 * all messages, conversations, execution events, files, and storage blobs are gone.
 */
async function runProjectDeletionStep(
  ctx: MutationCtx,
  projectId: Id<"projects">,
): Promise<{ done: boolean }> {
  // 1. Delete messages tied to this project via index.
  const projectMessages = await ctx.db
    .query("messages")
    .withIndex("by_project_status", (q) => q.eq("projectId", projectId))
    .take(MESSAGE_BATCH_SIZE);

  for (const message of projectMessages) {
    await ctx.db.delete("messages", message._id);
  }
  if (projectMessages.length === MESSAGE_BATCH_SIZE) {
    return { done: false };
  }

  // 2. Delete conversations and any remaining messages/events tied only by conversationId.
  const conversations = await ctx.db
    .query("conversations")
    .withIndex("by_project", (q) => q.eq("projectId", projectId))
    .take(CONVERSATION_BATCH_SIZE);

  let remainingMessageBudget = MESSAGE_BATCH_SIZE - projectMessages.length;
  let remainingEventBudget = EXECUTION_EVENT_BATCH_SIZE;

  for (const conversation of conversations) {
    if (remainingMessageBudget > 0) {
      const convMessages = await ctx.db
        .query("messages")
        .withIndex("by_conversation", (q) => q.eq("conversationId", conversation._id))
        .take(remainingMessageBudget);
      for (const message of convMessages) {
        await ctx.db.delete("messages", message._id);
      }
      remainingMessageBudget -= convMessages.length;
      if (remainingMessageBudget === 0) {
        return { done: false };
      }
    } else {
      return { done: false };
    }

    if (remainingEventBudget > 0) {
      const convEvents = await ctx.db
        .query("executionEvents")
        .withIndex("by_conversation", (q) => q.eq("conversationId", conversation._id))
        .take(remainingEventBudget);
      for (const event of convEvents) {
        await ctx.db.delete("executionEvents", event._id);
      }
      remainingEventBudget -= convEvents.length;
      if (remainingEventBudget === 0) {
        return { done: false };
      }
    } else {
      return { done: false };
    }

    await ctx.db.delete("conversations", conversation._id);
  }
  if (conversations.length === CONVERSATION_BATCH_SIZE) {
    return { done: false };
  }

  // 3. Delete any remaining execution events tied directly to this projectId.
  if (remainingEventBudget > 0) {
    const projectEvents = await ctx.db
      .query("executionEvents")
      .withIndex("by_project", (q) => q.eq("projectId", projectId))
      .take(remainingEventBudget);

    for (const event of projectEvents) {
      await ctx.db.delete("executionEvents", event._id);
    }
    if (projectEvents.length === remainingEventBudget) {
      return { done: false };
    }
  } else {
    return { done: false };
  }

  // 4. Delete files and associated Convex storage blobs in bounded batches.
  const files = await ctx.db
    .query("files")
    .withIndex("by_project", (q) => q.eq("projectId", projectId))
    .take(FILE_BATCH_SIZE);

  for (const file of files) {
    await deleteStorageForFile(ctx, file);
    await ctx.db.delete("files", file._id);
  }
  if (files.length === FILE_BATCH_SIZE) {
    return { done: false };
  }

  // 5. All dependent records are gone; remove the project record itself.
  const project = await ctx.db.get("projects", projectId);
  if (project) {
    await ctx.db.delete("projects", projectId);
  }
  return { done: true };
}

/** Finishes bounded cascading deletion when a project exceeds one transaction. */
export const purgeProjectData = internalMutation({
  args: {
    projectId: v.id("projects"),
  },
  handler: async (ctx, args) => {
    try {
      const { done } = await runProjectDeletionStep(ctx, args.projectId);
      if (!done) {
        await ctx.scheduler.runAfter(0, internal.projects.purgeProjectData, {
          projectId: args.projectId,
        });
      }
      return { done };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const project = await ctx.db.get("projects", args.projectId);
      if (project) {
        await ctx.db.patch("projects", args.projectId, {
          deletionState: "failed",
          deletionError: message,
          updatedAt: Date.now(),
        });
      }
      throw error;
    }
  },
});

/** Finishes the execution event cleanup that did not fit into a single transaction. */
export const purgeExecutionEvents = internalMutation({
  args: {
    projectId: v.id("projects"),
    conversationIds: v.array(v.id("conversations")),
  },
  handler: async (ctx, args) => {
    const hasMore = await deleteExecutionEventBatch(ctx, args.projectId, args.conversationIds);

    if (hasMore) {
      await ctx.scheduler.runAfter(0, internal.projects.purgeExecutionEvents, args);
    }
  },
});

const MAX_PREVIEW_COMMAND_LENGTH = 500;
const MAX_ENV_VARIABLE_VALUE_LENGTH = 4096;

const ENV_VAR_NAME_REGEX = /^[A-Za-z_][A-Za-z0-9_]*$/;

function validatePreviewSettings(settings: {
  installCommand?: string;
  devCommand?: string;
  envVariables?: Record<string, string>;
}) {
  for (const [field, command] of [
    ["installCommand", settings.installCommand],
    ["devCommand", settings.devCommand],
  ] as const) {
    if (command !== undefined && command.length > MAX_PREVIEW_COMMAND_LENGTH) {
      throw new Error(`${field} must be at most ${MAX_PREVIEW_COMMAND_LENGTH} characters`);
    }
  }

  for (const [name, value] of Object.entries(settings.envVariables ?? {})) {
    if (!ENV_VAR_NAME_REGEX.test(name)) {
      throw new Error("Invalid environment variable name");
    }

    if (value.length > MAX_ENV_VARIABLE_VALUE_LENGTH) {
      throw new Error(
        `Environment variable values must be at most ${MAX_ENV_VARIABLE_VALUE_LENGTH} characters`,
      );
    }
  }
}

export const updateSettings = mutation({
  args: {
    id: v.id("projects"),
    settings: v.object({
      installCommand: v.optional(v.string()),
      devCommand: v.optional(v.string()),
      envVariables: v.optional(v.record(v.string(), v.string())),
    }),
  },
  handler: async (ctx, args) => {
    const identity = await verifyAuth(ctx);

    const project = await ctx.db.get("projects", args.id);

    if (!project || isHiddenProject(project)) throw new Error("Project not found");

    if (project.ownerId !== identity.subject)
      throw new Error("Unauthorized to update this project");

    validatePreviewSettings(args.settings);

    await ctx.db.patch("projects", args.id, {
      settings: args.settings,
      updatedAt: Date.now(),
    });
  },
});

export const create = mutation({
  args: {
    name: v.string(),
  },
  handler: async (ctx, args) => {
    const identity = await verifyAuth(ctx);

    const projectId = await ctx.db.insert("projects", {
      name: normalizeProjectName(args.name),
      ownerId: identity.subject,
      updatedAt: Date.now(),
    });

    return projectId;
  },
});

export const getPartial = query({
  args: {
    limit: v.number(),
  },
  handler: async (ctx, args) => {
    const identity = await verifyAuth(ctx);

    const projects = await ctx.db
      .query("projects")
      .withIndex("by_owner", (q) => q.eq("ownerId", identity.subject))
      .order("desc")
      .take(args.limit);

    return projects.filter((project) => !isHiddenProject(project));
  },
});

export const get = query({
  args: {},
  handler: async (ctx) => {
    const identity = await verifyAuth(ctx);

    const projects = await ctx.db
      .query("projects")
      .withIndex("by_owner", (q) => q.eq("ownerId", identity.subject))
      .order("desc")
      .collect();

    return projects.filter((project) => !isHiddenProject(project));
  },
});

export const getPaginated = query({
  args: {
    paginationOpts: paginationOptsValidator,
    search: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const identity = await verifyAuth(ctx);
    const trimmedSearch = args.search?.trim();

    // Search uses Convex full-text semantics: the query is tokenized on
    // whitespace/punctuation (case insensitive) and every token must match,
    // while only the final token is prefix matched for as-you-type search.
    if (trimmedSearch) {
      return await ctx.db
        .query("projects")
        .withSearchIndex("search_by_name", (q) =>
          q.search("name", trimmedSearch).eq("ownerId", identity.subject),
        )
        .paginate(args.paginationOpts);
    }

    return await ctx.db
      .query("projects")
      .withIndex("by_owner", (q) => q.eq("ownerId", identity.subject))
      .order("desc")
      .paginate(args.paginationOpts);
  },
});

export const getById = query({
  args: {
    id: v.id("projects"),
  },
  handler: async (ctx, args) => {
    const identity = await verifyAuth(ctx);

    const project = await ctx.db.get("projects", args.id);

    if (!project || isHiddenProject(project)) throw new Error("Project not found");

    if (project.ownerId !== identity.subject)
      throw new Error("Unauthorized access to this project");

    return project;
  },
});

export const rename = mutation({
  args: {
    id: v.id("projects"),
    name: v.string(),
  },
  handler: async (ctx, args) => {
    const identity = await verifyAuth(ctx);

    const project = await ctx.db.get("projects", args.id);

    if (!project || isHiddenProject(project)) throw new Error("Project not found");

    if (project.ownerId !== identity.subject)
      throw new Error("Unauthorized access to this project");

    await ctx.db.patch("projects", args.id, {
      name: normalizeProjectName(args.name),
      updatedAt: Date.now(),
    });
  },
});

export const deleteProject = mutation({
  args: {
    id: v.id("projects"),
  },
  handler: async (ctx, args) => {
    const identity = await verifyAuth(ctx);

    const project = await ctx.db.get("projects", args.id);

    if (!project) throw new Error("Project not found");

    if (project.ownerId !== identity.subject)
      throw new Error("Unauthorized to delete this project");

    // Mark project hidden immediately so concurrent queries/mutations cannot see
    // or mutate a partially deleted workspace.
    await ctx.db.patch("projects", args.id, {
      deletionState: "deleting",
      deletionError: undefined,
      updatedAt: Date.now(),
    });

    const { done } = await runProjectDeletionStep(ctx, args.id);

    if (!done) {
      await ctx.scheduler.runAfter(0, internal.projects.purgeProjectData, {
        projectId: args.id,
      });
      return { success: true, status: "deleting" as const };
    }

    // 4. Delete all files for this project and their associated Convex storage
    const files = await ctx.db
      .query("files")
      .withIndex("by_project", (q) => q.eq("projectId", args.id))
      .collect();

    for (const file of files) {
      if (file.storageId) await releaseStorage(ctx, file.storageId, file._id);
      await ctx.db.delete("files", file._id);
    }

    // 5. Delete the project record
    await ctx.db.delete("projects", args.id);

    // 6. All checkpoints together can be too large for this transaction. Without
    // the project nobody can reach them, so they are deleted in the background.
    await ctx.scheduler.runAfter(0, internal.checkpoints.purge, {
      projectId: args.id,
    });

    return { success: true };
  },
});
