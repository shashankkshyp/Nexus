import { v } from "convex/values";
import { mutation, query, MutationCtx, QueryCtx } from "./_generated/server";
import { Id } from "./_generated/dataModel";
import { verifyAuth } from "./auth";

export const PRESENCE_LEASE_MS = 15_000;

const PRESENCE_COLORS = [
  "#3b82f6", // blue
  "#10b981", // emerald
  "#f59e0b", // amber
  "#ec4899", // pink
  "#8b5cf6", // violet
  "#06b6d4", // cyan
];

const cursorValidator = v.object({
  line: v.number(),
  column: v.number(),
  selectionFromLine: v.optional(v.number()),
  selectionFromCol: v.optional(v.number()),
  selectionToLine: v.optional(v.number()),
  selectionToCol: v.optional(v.number()),
});

export const sanitizeDisplayName = (identity: {
  name?: string;
  givenName?: string;
  nickname?: string;
}): string => {
  const raw =
    identity.name?.trim() ||
    identity.givenName?.trim() ||
    identity.nickname?.trim() ||
    "Collaborator";
  // Strip email-like strings so private addresses are never exposed in presence
  if (raw.includes("@")) {
    const localPart = raw.split("@")[0]?.trim();
    return localPart ? localPart.slice(0, 40) : "Collaborator";
  }
  return raw.slice(0, 40);
};

export const getPresenceColor = (userId: string): string => {
  let hash = 0;
  for (let i = 0; i < userId.length; i += 1) {
    hash = (hash * 31 + userId.charCodeAt(i)) | 0;
  }
  return PRESENCE_COLORS[Math.abs(hash) % PRESENCE_COLORS.length];
};

const verifyProjectAccess = async (
  ctx: QueryCtx | MutationCtx,
  projectId: Id<"projects">,
) => {
  const identity = await verifyAuth(ctx);
  const project = await ctx.db.get("projects", projectId);

  if (!project) {
    throw new Error("Project not found");
  }

  if (project.ownerId !== identity.subject) {
    throw new Error("Unauthorized to access this project");
  }

  return { identity, project };
};

export const heartbeat = mutation({
  args: {
    projectId: v.id("projects"),
    sessionId: v.string(),
    fileId: v.optional(v.id("files")),
    cursor: v.optional(cursorValidator),
    isEditing: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    const { identity } = await verifyProjectAccess(ctx, args.projectId);
    const now = Date.now();
    const leaseExpiresAt = now + PRESENCE_LEASE_MS;

    // Clean up expired presence records for this project opportunistically
    const projectEntries = await ctx.db
      .query("presence")
      .withIndex("by_project", (q) => q.eq("projectId", args.projectId))
      .collect();

    let existingEntryId: Id<"presence"> | null = null;
    for (const entry of projectEntries) {
      if (entry.sessionId === args.sessionId) {
        existingEntryId = entry._id;
      } else if (entry.leaseExpiresAt <= now) {
        await ctx.db.delete("presence", entry._id);
      }
    }

    const payload = {
      projectId: args.projectId,
      fileId: args.fileId,
      sessionId: args.sessionId,
      userId: identity.subject,
      displayName: sanitizeDisplayName(identity),
      color: getPresenceColor(identity.subject),
      cursor: args.cursor,
      isEditing: args.isEditing ?? false,
      leaseExpiresAt,
      updatedAt: now,
    };

    if (existingEntryId) {
      await ctx.db.patch("presence", existingEntryId, payload);
      return existingEntryId;
    }

    return await ctx.db.insert("presence", payload);
  },
});

export const leave = mutation({
  args: {
    projectId: v.id("projects"),
    sessionId: v.string(),
  },
  handler: async (ctx, args) => {
    await verifyProjectAccess(ctx, args.projectId);

    const existing = await ctx.db
      .query("presence")
      .withIndex("by_project_session", (q) =>
        q.eq("projectId", args.projectId).eq("sessionId", args.sessionId),
      )
      .collect();

    for (const entry of existing) {
      await ctx.db.delete("presence", entry._id);
    }

    return { removed: existing.length };
  },
});

export const getByProject = query({
  args: {
    projectId: v.id("projects"),
    sessionId: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    await verifyProjectAccess(ctx, args.projectId);
    const now = Date.now();

    const entries = await ctx.db
      .query("presence")
      .withIndex("by_project", (q) => q.eq("projectId", args.projectId))
      .collect();

    return entries
      .filter(
        (entry) =>
          entry.leaseExpiresAt > now &&
          (!args.sessionId || entry.sessionId !== args.sessionId),
      )
      .map((entry) => ({
        _id: entry._id,
        projectId: entry.projectId,
        fileId: entry.fileId,
        sessionId: entry.sessionId,
        userId: entry.userId,
        displayName: entry.displayName,
        color: entry.color,
        cursor: entry.cursor,
        isEditing: entry.isEditing,
        leaseExpiresAt: entry.leaseExpiresAt,
        updatedAt: entry.updatedAt,
      }));
  },
});

export const getByFile = query({
  args: {
    projectId: v.id("projects"),
    fileId: v.id("files"),
    sessionId: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    await verifyProjectAccess(ctx, args.projectId);
    const now = Date.now();

    const entries = await ctx.db
      .query("presence")
      .withIndex("by_project_file", (q) =>
        q.eq("projectId", args.projectId).eq("fileId", args.fileId),
      )
      .collect();

    return entries
      .filter(
        (entry) =>
          entry.leaseExpiresAt > now &&
          (!args.sessionId || entry.sessionId !== args.sessionId),
      )
      .map((entry) => ({
        _id: entry._id,
        projectId: entry.projectId,
        fileId: entry.fileId,
        sessionId: entry.sessionId,
        userId: entry.userId,
        displayName: entry.displayName,
        color: entry.color,
        cursor: entry.cursor,
        isEditing: entry.isEditing,
        leaseExpiresAt: entry.leaseExpiresAt,
        updatedAt: entry.updatedAt,
      }));
  },
});
