import { paginationOptsValidator } from "convex/server";
import { v } from "convex/values";
import { mutation, query } from "./_generated/server";

import { verifyAuth } from "./auth";

/**
 * Maximum length of a trimmed conversation title. Enforced by the create
 * and rename mutations below. Keep in sync with
 * MAX_CONVERSATION_TITLE_LENGTH in
 * src/features/conversations/components/past-conversations-dialog.tsx,
 * which mirrors the same limit in the rename UI. Titles already stored
 * above this limit stay readable; they are only rejected when a create or
 * rename tries to save them again.
 */
export const MAX_CONVERSATION_TITLE_LENGTH = 100;

const validateConversationTitle = (title: string): string => {
  const trimmedTitle = title.trim();
  if (!trimmedTitle) {
    throw new Error("Conversation title cannot be empty");
  }
  if (trimmedTitle.length > MAX_CONVERSATION_TITLE_LENGTH) {
    throw new Error(
      `Conversation title can have at most ${MAX_CONVERSATION_TITLE_LENGTH} characters`,
    );
  }
  return trimmedTitle;
};

export const create = mutation({
  args: {
    projectId: v.id("projects"),
    title: v.string(),
  },
  handler: async (ctx, args) => {
    const identity = await verifyAuth(ctx);
    const title = validateConversationTitle(args.title);

    const project = await ctx.db.get("projects", args.projectId);

    if (!project) throw new Error("Project not found");

    if (project.ownerId !== identity.subject)
      throw new Error("Unauthorized to access this project");

    const conversationId = await ctx.db.insert("conversations", {
      projectId: args.projectId,
      title,
      updatedAt: Date.now(),
    });

    return conversationId;
  },
});

export const getById = query({
  args: {
    id: v.id("conversations"),
  },
  handler: async (ctx, args) => {
    const identity = await verifyAuth(ctx);

    const conversation = await ctx.db.get("conversations", args.id);

    if (!conversation) throw new Error("Conversation not found");

    const project = await ctx.db.get("projects", conversation.projectId);

    if (!project) throw new Error("Project not found");

    if (project.ownerId !== identity.subject)
      throw new Error("Unauthorized to access this project");

    return conversation;
  },
});

export const getByProject = query({
  args: {
    projectId: v.id("projects"),
  },
  handler: async (ctx, args) => {
    const identity = await verifyAuth(ctx);

    const project = await ctx.db.get("projects", args.projectId);

    if (!project) {
      throw new Error("Project not found");
    }

    if (project.ownerId !== identity.subject) {
      throw new Error("Unauthorized to access this project");
    }

    return await ctx.db
      .query("conversations")
      .withIndex("by_project", (q) => q.eq("projectId", args.projectId))
      .order("desc")
      .collect();
  },
});

export const getByProjectPaginated = query({
  args: {
    projectId: v.id("projects"),
    paginationOpts: paginationOptsValidator,
    search: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const identity = await verifyAuth(ctx);

    const project = await ctx.db.get("projects", args.projectId);

    if (!project) {
      throw new Error("Project not found");
    }

    if (project.ownerId !== identity.subject) {
      throw new Error("Unauthorized to access this project");
    }

    const trimmedSearch = args.search?.trim();

    if (trimmedSearch) {
      return await ctx.db
        .query("conversations")
        .withSearchIndex("search_by_title", (q) =>
          q.search("title", trimmedSearch).eq("projectId", args.projectId),
        )
        .paginate(args.paginationOpts);
    }

    return await ctx.db
      .query("conversations")
      .withIndex("by_project", (q) => q.eq("projectId", args.projectId))
      .order("desc")
      .paginate(args.paginationOpts);
  },
});

export const getMessages = query({
  args: {
    conversationId: v.id("conversations"),
    paginationOpts: paginationOptsValidator,
  },
  handler: async (ctx, args) => {
    const identity = await verifyAuth(ctx);

    const conversation = await ctx.db.get("conversations", args.conversationId);

    if (!conversation) throw new Error("Conversation not found");

    const project = await ctx.db.get("projects", conversation.projectId);

    if (!project) throw new Error("Project not found");

    if (project.ownerId !== identity.subject)
      throw new Error("Unauthorized to access this project");

    return await ctx.db
      .query("messages")
      .withIndex("by_conversation", (q) =>
        q.eq("conversationId", args.conversationId),
      )
      .order("desc")
      .paginate(args.paginationOpts);
  },
});

export const getExecutionEvents = query({
  args: {
    conversationId: v.id("conversations"),
    paginationOpts: paginationOptsValidator,
  },
  handler: async (ctx, args) => {
    const identity = await verifyAuth(ctx);

    const conversation = await ctx.db.get("conversations", args.conversationId);
    if (!conversation) throw new Error("Conversation not found");

    const project = await ctx.db.get("projects", conversation.projectId);
    if (!project) throw new Error("Project not found");

    if (project.ownerId !== identity.subject) {
      throw new Error("Unauthorized to access this project");
    }

    return await ctx.db
      .query("executionEvents")
      .withIndex("by_conversation", (q) =>
        q.eq("conversationId", args.conversationId),
      )
      .order("desc")
      .paginate(args.paginationOpts);
  },
});

export const rename = mutation({
  args: {
    conversationId: v.id("conversations"),
    title: v.string(),
  },
  handler: async (ctx, args) => {
    const identity = await verifyAuth(ctx);

    const trimmedTitle = validateConversationTitle(args.title);

    const conversation = await ctx.db.get("conversations", args.conversationId);
    if (!conversation) {
      throw new Error("Conversation not found");
    }

    const project = await ctx.db.get("projects", conversation.projectId);
    if (!project) {
      throw new Error("Project not found");
    }

    if (project.ownerId !== identity.subject) {
      throw new Error("Unauthorized to access this project");
    }

    const now = Date.now();
    await ctx.db.patch("conversations", args.conversationId, {
      title: trimmedTitle,
      updatedAt: now,
    });

    return args.conversationId;
  },
});

export const deleteConversation = mutation({
  args: {
    conversationId: v.id("conversations"),
  },
  handler: async (ctx, args) => {
    const identity = await verifyAuth(ctx);

    const conversation = await ctx.db.get("conversations", args.conversationId);
    if (!conversation) {
      throw new Error("Conversation not found");
    }

    const project = await ctx.db.get("projects", conversation.projectId);
    if (!project) {
      throw new Error("Project not found");
    }

    if (project.ownerId !== identity.subject) {
      throw new Error("Unauthorized to access this project");
    }

    // 1. Delete associated execution events for this conversation
    const events = await ctx.db
      .query("executionEvents")
      .withIndex("by_conversation", (q) =>
        q.eq("conversationId", args.conversationId),
      )
      .collect();

    for (const event of events) {
      await ctx.db.delete("executionEvents", event._id);
    }

    // 2. Delete associated messages for this conversation
    const messages = await ctx.db
      .query("messages")
      .withIndex("by_conversation", (q) =>
        q.eq("conversationId", args.conversationId),
      )
      .collect();

    for (const message of messages) {
      await ctx.db.delete("messages", message._id);
    }

    // 3. Delete the conversation document
    await ctx.db.delete("conversations", args.conversationId);

    return { success: true };
  },
});
