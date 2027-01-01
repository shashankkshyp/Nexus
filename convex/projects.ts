import { paginationOptsValidator } from "convex/server";
import { internalMutation, mutation, query, type MutationCtx } from "./_generated/server";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { v } from "convex/values";
import { verifyAuth } from "./auth";
import { normalizeProjectName } from "../src/lib/project-name";

// Tool events can far outnumber the other rows of a project, so they are
// deleted in batches that stay well inside Convex's transaction limits.
export const EXECUTION_EVENT_BATCH_SIZE = 500;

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

/** Finishes the cleanup that did not fit into the deleteProject transaction. */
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

    if (!project) throw new Error("Project not found");

    if (project.ownerId !== identity.subject)
      throw new Error("Unauthorized to update this project");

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

    return await ctx.db
      .query("projects")
      .withIndex("by_owner", (q) => q.eq("ownerId", identity.subject))
      .order("desc")
      .take(args.limit);
  },
});

export const get = query({
  args: {},
  handler: async (ctx) => {
    const identity = await verifyAuth(ctx);

    return await ctx.db
      .query("projects")
      .withIndex("by_owner", (q) => q.eq("ownerId", identity.subject))
      .order("desc")
      .collect();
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

    if (!project) throw new Error("Project not found");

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

    if (!project) throw new Error("Project not found");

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

    // 1. Delete all messages for conversations belonging to this project,
    // as well as any messages referencing this projectId directly
    const messages = await ctx.db
      .query("messages")
      .filter((q) => q.eq(q.field("projectId"), args.id))
      .collect();

    for (const message of messages) {
      await ctx.db.delete("messages", message._id);
    }

    // 2. Delete all conversations for this project
    const conversations = await ctx.db
      .query("conversations")
      .withIndex("by_project", (q) => q.eq("projectId", args.id))
      .collect();

    for (const conversation of conversations) {
      // Also ensure any messages tied to this conversation (if projectId differed for any reason) are deleted
      const convMessages = await ctx.db
        .query("messages")
        .withIndex("by_conversation", (q) => q.eq("conversationId", conversation._id))
        .collect();

      for (const msg of convMessages) {
        await ctx.db.delete("messages", msg._id);
      }

      await ctx.db.delete("conversations", conversation._id);
    }

    // 3. Delete execution and tool telemetry. Whatever does not fit in this
    // transaction is purged by a scheduled job, which Convex only enqueues if
    // the deletion commits.
    const conversationIds = conversations.map((conversation) => conversation._id);

    if (await deleteExecutionEventBatch(ctx, args.id, conversationIds)) {
      await ctx.scheduler.runAfter(0, internal.projects.purgeExecutionEvents, {
        projectId: args.id,
        conversationIds,
      });
    }

    // 4. Delete all files for this project and their associated Convex storage
    const files = await ctx.db
      .query("files")
      .withIndex("by_project", (q) => q.eq("projectId", args.id))
      .collect();

    for (const file of files) {
      if (file.storageId) {
        try {
          await ctx.storage.delete(file.storageId);
        } catch (error) {
          const errorMessage =
            error instanceof Error ? error.message : String(error);
          // Only treat known "not found" / 404 storage errors as benign idempotency cases
          const isNotFoundError =
            errorMessage.toLowerCase().includes("not found") ||
            errorMessage.includes("404");

          if (!isNotFoundError) {
            // Re-throw genuine storage failures to prevent leaving orphaned storage objects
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
      await ctx.db.delete("files", file._id);
    }

    // 5. Delete the project record
    await ctx.db.delete("projects", args.id);

    return { success: true };
  },
});
