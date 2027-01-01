import { ConvexError, v } from "convex/values";

import { internal } from "./_generated/api";
import { Doc, Id } from "./_generated/dataModel";
import {
  internalMutation,
  mutation,
  MutationCtx,
  query,
  QueryCtx,
} from "./_generated/server";
import { verifyAuth } from "./auth";
import { releaseStorage } from "./storage";

const MAX_LABEL_LENGTH = 80;

// Convex stops a function at 16 MiB read and at 4,096 reads
// (https://docs.convex.dev/production/state/limits#transactions). A restore
// reads the current tree and the checkpoint, and patch and delete read their row
// once more. So the text of a tree may take up a quarter of the 16 MiB, and the
// last quarter is left for names, paths and ids.
const MAX_TREE_BYTES = 4 * 1024 * 1024;
const MAX_TREE_READS = 4000;

const getByteLength = (text = "") => new TextEncoder().encode(text).length;

/**
 * Returns a function that adds up what each row costs, and that returns false
 * as soon as the rows no longer fit into one transaction.
 */
const createBudget = () => {
  let bytes = 0;
  let reads = 0;

  return (row: { content?: string; storageId?: Id<"_storage"> }) => {
    bytes += getByteLength(row.content);
    // Changing or deleting a row is one read, giving up its blob is three more
    reads += row.storageId ? 4 : 1;
    return bytes <= MAX_TREE_BYTES && reads <= MAX_TREE_READS;
  };
};

const getOwnedProject = async (
  ctx: QueryCtx | MutationCtx,
  projectId: Id<"projects">,
  ownerId: string,
) => {
  const project = await ctx.db.get("projects", projectId);

  if (!project) throw new Error("Project not found");

  if (project.ownerId !== ownerId)
    throw new Error("Unauthorized to access this project");

  return project;
};

const readFiles = async (ctx: MutationCtx, projectId: Id<"projects">) => {
  const spend = createBudget();
  const files: Doc<"files">[] = [];
  const rows = ctx.db
    .query("files")
    .withIndex("by_project", (q) => q.eq("projectId", projectId));

  // Row by row, because collect() would fail on its own when the tree is too large
  for await (const file of rows) {
    if (!spend(file))
      throw new ConvexError(
        "This project is too large for checkpoints: it has more than 4 MB of text or too many files",
      );

    files.push(file);
  }

  return files;
};

const getKey = (type: "file" | "folder", path: string) => `${type}:${path}`;

/**
 * Maps every path to its file or folder, starting from the root. Of two
 * siblings with the same name the later one wins, like in the preview and in
 * the GitHub export. Rows whose parent is gone have no path and are left out.
 */
const buildTree = (files: Doc<"files">[]) => {
  const children = new Map<Id<"files"> | undefined, Doc<"files">[]>();

  for (const file of files) {
    const siblings = children.get(file.parentId);
    if (siblings) siblings.push(file);
    else children.set(file.parentId, [file]);
  }

  const tree = new Map<string, { path: string; file: Doc<"files"> }>();

  const visit = (parentId: Id<"files"> | undefined, prefix: string) => {
    for (const file of children.get(parentId) ?? []) {
      const path = prefix + file.name;
      tree.set(getKey(file.type, path), { path, file });
      if (file.type === "folder") visit(file._id, `${path}/`);
    }
  };

  visit(undefined, "");

  return tree;
};

/**
 * Splits a path into the folder it belongs to and the name inside that folder.
 * Looks for the longest known folder, because a stored name can contain a slash.
 */
const splitPath = (path: string, folderIds: Map<string, Id<"files">>) => {
  let end = path.lastIndexOf("/");

  while (end > 0) {
    const parentId = folderIds.get(path.slice(0, end));
    if (parentId) return { parentId, name: path.slice(end + 1) };
    end = path.lastIndexOf("/", end - 1);
  }

  return { parentId: undefined, name: path };
};

export const create = mutation({
  args: {
    projectId: v.id("projects"),
    label: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const identity = await verifyAuth(ctx);

    const project = await getOwnedProject(ctx, args.projectId, identity.subject);

    if (project.importStatus === "importing")
      throw new ConvexError(
        "Wait until the import has finished before you create a checkpoint",
      );

    const label = args.label?.trim() || undefined;

    if (label && label.length > MAX_LABEL_LENGTH)
      throw new ConvexError(
        `A label can have at most ${MAX_LABEL_LENGTH} characters`,
      );

    const files = await readFiles(ctx, args.projectId);
    const tree = [...buildTree(files).values()];

    let folderCount = 0;
    let totalBytes = 0;

    for (const { file } of tree) {
      if (file.type === "folder") folderCount++;
      totalBytes += getByteLength(file.content);

      if (file.storageId) {
        const blob = await ctx.db.system.get("_storage", file.storageId);
        totalBytes += blob?.size ?? 0;
      }
    }

    const checkpointId = await ctx.db.insert("checkpoints", {
      projectId: args.projectId,
      label,
      fileCount: tree.length - folderCount,
      folderCount,
      totalBytes,
    });

    for (const { path, file } of tree) {
      await ctx.db.insert("checkpointFiles", {
        checkpointId,
        projectId: args.projectId,
        path,
        type: file.type,
        content: file.content,
        storageId: file.storageId,
      });
    }

    return checkpointId;
  },
});

export const list = query({
  args: {
    projectId: v.id("projects"),
  },
  handler: async (ctx, args) => {
    const identity = await verifyAuth(ctx);

    await getOwnedProject(ctx, args.projectId, identity.subject);

    return await ctx.db
      .query("checkpoints")
      .withIndex("by_project", (q) => q.eq("projectId", args.projectId))
      .order("desc")
      .collect();
  },
});

export const restore = mutation({
  args: {
    checkpointId: v.id("checkpoints"),
  },
  handler: async (ctx, args) => {
    const identity = await verifyAuth(ctx);

    const checkpoint = await ctx.db.get("checkpoints", args.checkpointId);

    if (!checkpoint) throw new Error("Checkpoint not found");

    const { projectId } = checkpoint;
    const project = await getOwnedProject(ctx, projectId, identity.subject);

    if (project.importStatus === "importing")
      throw new ConvexError(
        "Wait until the import has finished before you restore a checkpoint",
      );

    const processingMessage = await ctx.db
      .query("messages")
      .withIndex("by_project_status", (q) =>
        q.eq("projectId", projectId).eq("status", "processing"),
      )
      .first();

    if (processingMessage)
      throw new ConvexError(
        "A message is still being processed. Wait for it or cancel it before you restore a checkpoint",
      );

    const files = await readFiles(ctx, projectId);
    const tree = buildTree(files);

    const checkpointFiles = await ctx.db
      .query("checkpointFiles")
      .withIndex("by_checkpoint", (q) => q.eq("checkpointId", args.checkpointId))
      .collect();

    // The path of a folder is the start of every path in it, so this order
    // puts a folder before its children
    checkpointFiles.sort((a, b) => (a.path < b.path ? -1 : 1));

    const now = Date.now();
    const folderIds = new Map<string, Id<"files">>();
    const restoredIds = new Set<Id<"files">>();

    for (const { path, type, content, storageId } of checkpointFiles) {
      const { parentId, name } = splitPath(path, folderIds);
      const existing = tree.get(getKey(type, path))?.file;
      let fileId: Id<"files">;

      if (!existing) {
        fileId = await ctx.db.insert("files", {
          projectId,
          parentId,
          name,
          type,
          content,
          storageId,
          updatedAt: now,
        });
      } else {
        fileId = existing._id;

        if (
          existing.parentId !== parentId ||
          existing.name !== name ||
          existing.content !== content ||
          existing.storageId !== storageId
        ) {
          if (existing.storageId && existing.storageId !== storageId)
            await releaseStorage(ctx, existing.storageId, fileId);

          await ctx.db.patch("files", fileId, {
            parentId,
            name,
            content,
            storageId,
            updatedAt: now,
          });
        }
      }

      restoredIds.add(fileId);
      if (type === "folder") folderIds.set(path, fileId);
    }

    const deletedFileIds: Id<"files">[] = [];
    const deletedFolderIds: Id<"files">[] = [];

    for (const file of files) {
      if (restoredIds.has(file._id)) continue;

      if (file.storageId) await releaseStorage(ctx, file.storageId, file._id);

      await ctx.db.delete("files", file._id);

      if (file.type === "folder") deletedFolderIds.push(file._id);
      else deletedFileIds.push(file._id);
    }

    await ctx.db.patch("projects", projectId, {
      updatedAt: now,
    });

    return {
      deletedFileIds,
      deletedFolderIds,
    };
  },
});

/** Deletes the checkpoints of a deleted project, as many rows per run as fit. */
export const purge = internalMutation({
  args: {
    projectId: v.id("projects"),
  },
  handler: async (ctx, args): Promise<void> => {
    const spend = createBudget();
    const continueLater = async () => {
      await ctx.scheduler.runAfter(0, internal.checkpoints.purge, args);
    };

    const checkpointFiles = ctx.db
      .query("checkpointFiles")
      .withIndex("by_project", (q) => q.eq("projectId", args.projectId));

    for await (const file of checkpointFiles) {
      if (!spend(file)) return await continueLater();

      if (file.storageId) await releaseStorage(ctx, file.storageId, file._id);

      await ctx.db.delete("checkpointFiles", file._id);
    }

    const checkpoints = ctx.db
      .query("checkpoints")
      .withIndex("by_project", (q) => q.eq("projectId", args.projectId));

    for await (const checkpoint of checkpoints) {
      if (!spend({})) return await continueLater();

      await ctx.db.delete("checkpoints", checkpoint._id);
    }
  },
});
