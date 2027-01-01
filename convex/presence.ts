import { v } from "convex/values";
import { mutation, query, MutationCtx, QueryCtx } from "./_generated/server";
import { Id } from "./_generated/dataModel";
import { verifyAuth } from "./auth";

export const PRESENCE_LEASE_MS = 15_000;

// Cap the number of expired records swept per heartbeat so cleanup cost stays
// constant as concurrent presence grows instead of scanning every entry.
const EXPIRED_PRESENCE_CLEANUP_BATCH = 25;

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

    // Sweep a bounded batch of expired records for this project so cleanup
    // stays O(1) per heartbeat regardless of concurrent presence size.
    const expiredEntries = await ctx.db
      .query("presence")
      .withIndex("by_project_lease", (q) =>
        q.eq("projectId", args.projectId).lt("leaseExpiresAt", now),
      )
      .take(EXPIRED_PRESENCE_CLEANUP_BATCH);

    for (const entry of expiredEntries) {
      await ctx.db.delete("presence", entry._id);
    }

    const existingEntry = await ctx.db
      .query("presence")
      .withIndex("by_project_session", (q) =>
        q.eq("projectId", args.projectId).eq("sessionId", args.sessionId),
      )
      .first();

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

    if (existingEntry) {
      await ctx.db.patch("presence", existingEntry._id, payload);
      return existingEntry._id;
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
