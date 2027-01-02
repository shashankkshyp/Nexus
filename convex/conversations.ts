import { paginationOptsValidator } from "convex/server";
import { v } from "convex/values";
import { mutation, query } from "./_generated/server";

import { verifyAuth } from "./auth";

export const create = mutation({
  args: {
    projectId: v.id("projects"),
    title: v.string(),
  },
  handler: async (ctx, args) => {
    const identity = await verifyAuth(ctx);

    const project = await ctx.db.get("projects", args.projectId);

    if (!project) throw new Error("Project not found");

    if (project.ownerId !== identity.subject)
      throw new Error("Unauthorized to access this project");

    const conversationId = await ctx.db.insert("conversations", {
      projectId: args.projectId,
      title: args.title,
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

const SEARCH_TITLE_LIMIT = 50;
const SEARCH_MESSAGE_LIMIT = 100;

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
      const [titleMatches, messageMatches] = await Promise.all([
        ctx.db
          .query("conversations")
          .withSearchIndex("search_by_title", (q) =>
            q.search("title", trimmedSearch).eq("projectId", args.projectId),
          )
          .take(SEARCH_TITLE_LIMIT),
        ctx.db
          .query("messages")
          .withSearchIndex("search_by_content", (q) =>
            q.search("content", trimmedSearch).eq("projectId", args.projectId),
          )
          .take(SEARCH_MESSAGE_LIMIT),
      ]);

      const merged = [...titleMatches];
      const seenIds = new Set(titleMatches.map((c) => c._id));
      const candidateContentIds = new Set<typeof messageMatches[number]["conversationId"]>();

      for (const message of messageMatches) {
        if (!seenIds.has(message.conversationId)) {
          candidateContentIds.add(message.conversationId);
        }
      }

      const contentConversations = await Promise.all(
        [...candidateContentIds].map((id) => ctx.db.get("conversations", id)),
      );

      for (const conversation of contentConversations) {
        if (
          conversation &&
          conversation.projectId === args.projectId &&
          !seenIds.has(conversation._id)
        ) {
          seenIds.add(conversation._id);
          merged.push(conversation);
        }
      }

      const offset = args.paginationOpts.cursor
        ? Number.parseInt(args.paginationOpts.cursor, 10)
        : 0;
      const safeOffset = Number.isFinite(offset) && offset > 0 ? offset : 0;
      const end = safeOffset + args.paginationOpts.numItems;
      const page = merged.slice(safeOffset, end);
      const isDone = end >= merged.length;

      return {
        page,
        isDone,
        continueCursor: isDone ? "" : String(end),
      };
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

    const trimmedTitle = args.title.trim();
    if (!trimmedTitle) {
      throw new Error("Conversation title cannot be empty");
    }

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
