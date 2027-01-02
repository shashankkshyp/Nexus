import { v } from "convex/values";

import { releaseStorage } from "./storage";
import { mutation, query } from "./_generated/server";
import { getFileNameError } from "./fileNames";

const validateInternalKey = (key: string) => {
  const internalKey = process.env.NEXUS_CONVEX_INTERNAL_KEY;

  if (!internalKey)
    throw new Error("NEXUS_CONVEX_INTERNAL_KEY is not configured");

  if (key !== internalKey) throw new Error("Invalid internal key");
};

export const getConversationById = query({
  args: {
    conversationId: v.id("conversations"),
    internalKey: v.string(),
  },
  handler: async (ctx, args) => {
    validateInternalKey(args.internalKey);

    return await ctx.db.get(args.conversationId);
  },
});

export const getProjectById = query({
  args: {
    projectId: v.id("projects"),
    internalKey: v.string(),
  },
  handler: async (ctx, args) => {
    validateInternalKey(args.internalKey);

    return await ctx.db.get(args.projectId);
  },
});

export type MessageStatus = "processing" | "completed" | "cancelled";

export type MessageMutationSkipReason =
  | "message_not_found"
  | "stale_execution"
  | "missing_execution_id"
  | "cancelled"
  | "already_completed"
  | "stale_stream_chunk";

export interface MessageGuardResult {
  allowed: boolean;
  reason?: MessageMutationSkipReason;
}

export const evaluateMessageStatusTransition = (
  current: {
    executionId?: string;
    status?: MessageStatus;
  },
  next: {
    executionId?: string;
    status: MessageStatus;
  },
): MessageGuardResult => {
  if (next.executionId !== undefined) {
    if (current.executionId && current.executionId !== next.executionId) {
      return { allowed: false, reason: "stale_execution" };
    }
  } else if (current.executionId !== undefined && next.status !== "cancelled") {
    return { allowed: false, reason: "missing_execution_id" };
  }

  // Terminal state protection: never overwrite completed or cancelled messages.
  if (current.status === "cancelled" && next.status !== "cancelled") {
    return { allowed: false, reason: "cancelled" };
  }

  if (current.status === "completed" && next.status !== "completed") {
    return { allowed: false, reason: "already_completed" };
  }

  return { allowed: true };
};

export const evaluateMessageContentWrite = (
  current: {
    executionId?: string;
    status?: MessageStatus;
    content: string;
  },
  next: {
    executionId?: string;
    content: string;
    isStream: boolean;
  },
): MessageGuardResult => {
  if (next.executionId !== undefined) {
    if (current.executionId && current.executionId !== next.executionId) {
      return { allowed: false, reason: "stale_execution" };
    }
  } else if (current.executionId !== undefined) {
    return { allowed: false, reason: "missing_execution_id" };
  }

  if (current.status === "cancelled") {
    return { allowed: false, reason: "cancelled" };
  }

  if (current.status === "completed") {
    return { allowed: false, reason: "already_completed" };
  }

  // Prevent out-of-order streaming chunks from truncating newer content.
  if (next.isStream && current.content.length > next.content.length) {
    return { allowed: false, reason: "stale_stream_chunk" };
  }

  return { allowed: true };
};

export const createMessage = mutation({
  args: {
    internalKey: v.string(),
    conversationId: v.id("conversations"),
    projectId: v.id("projects"),
    role: v.union(v.literal("user"), v.literal("assistant")),
    content: v.string(),
    executionId: v.optional(v.string()),
    status: v.optional(
      v.union(
        v.literal("processing"),
        v.literal("completed"),
        v.literal("cancelled"),
      ),
    ),
  },
  handler: async (ctx, args) => {
    validateInternalKey(args.internalKey);

    const messageId = await ctx.db.insert("messages", {
      conversationId: args.conversationId,
      projectId: args.projectId,
      role: args.role,
      content: args.content,
      executionId: args.executionId,
      status: args.status,
    });

    await ctx.db.patch(args.conversationId, {
      updatedAt: Date.now(),
    });

    return messageId;
  },
});

export const cancelProcessingMessages = mutation({
  args: {
    internalKey: v.string(),
    projectId: v.id("projects"),
    summary: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    validateInternalKey(args.internalKey);

    const processingMessages = await ctx.db
      .query("messages")
      .withIndex("by_project_status", (q) =>
        q.eq("projectId", args.projectId).eq("status", "processing"),
      )
      .collect();

    if (processingMessages.length === 0) {
      return { cancelled: [] as { messageId: typeof processingMessages[number]["_id"]; conversationId: typeof processingMessages[number]["conversationId"]; executionId?: string }[] };
    }

    const now = Date.now();
    const summary = args.summary ?? "Request cancelled by user";
    const cancelled: {
      messageId: (typeof processingMessages)[number]["_id"];
      conversationId: (typeof processingMessages)[number]["conversationId"];
      executionId?: string;
    }[] = [];

    for (const msg of processingMessages) {
      const execId = msg.executionId ?? `exec-${msg._id}`;

      await ctx.db.patch("messages", msg._id, {
        status: "cancelled" as const,
      });

      const runningEvents = await ctx.db
        .query("executionEvents")
        .withIndex("by_execution", (q) => q.eq("executionId", execId))
        .filter((q) => q.eq(q.field("status"), "running"))
        .collect();

      for (const runEvt of runningEvents) {
        await ctx.db.patch("executionEvents", runEvt._id, {
          status: "cancelled" as const,
          completedAt: now,
          error: "Cancelled by user",
        });
      }

      const existingCancel = await ctx.db
        .query("executionEvents")
        .withIndex("by_execution", (q) => q.eq("executionId", execId))
        .filter((q) => q.eq(q.field("eventType"), "execution_cancel"))
        .first();

      if (!existingCancel) {
        await ctx.db.insert("executionEvents", {
          conversationId: msg.conversationId,
          projectId: msg.projectId,
          messageId: msg._id,
          executionId: execId,
          iteration: 0,
          eventType: "execution_cancel",
          status: "cancelled",
          startedAt: now,
          completedAt: now,
          summary,
        });
      }

      cancelled.push({
        messageId: msg._id,
        conversationId: msg.conversationId,
        executionId: execId,
      });
    }

    return { cancelled };
  },
});

export const sendMessageWithReplacement = mutation({
  args: {
    internalKey: v.string(),
    conversationId: v.id("conversations"),
    projectId: v.id("projects"),
    content: v.string(),
    executionId: v.string(),
  },
  handler: async (ctx, args) => {
    validateInternalKey(args.internalKey);

    const now = Date.now();
    const processingMessages = await ctx.db
      .query("messages")
      .withIndex("by_project_status", (q) =>
        q.eq("projectId", args.projectId).eq("status", "processing"),
      )
      .collect();

    const cancelledMessages: {
      messageId: (typeof processingMessages)[number]["_id"];
      conversationId: (typeof processingMessages)[number]["conversationId"];
      executionId?: string;
    }[] = [];

    // Atomically cancel any active run for this project before creating the new run.
    for (const msg of processingMessages) {
      const prevExecId = msg.executionId ?? `exec-${msg._id}`;

      await ctx.db.patch("messages", msg._id, {
        status: "cancelled" as const,
      });

      const runningEvents = await ctx.db
        .query("executionEvents")
        .withIndex("by_execution", (q) => q.eq("executionId", prevExecId))
        .filter((q) => q.eq(q.field("status"), "running"))
        .collect();

      for (const runEvt of runningEvents) {
        await ctx.db.patch("executionEvents", runEvt._id, {
          status: "cancelled" as const,
          completedAt: now,
          error: "Cancelled by user",
        });
      }

      const existingCancel = await ctx.db
        .query("executionEvents")
        .withIndex("by_execution", (q) => q.eq("executionId", prevExecId))
        .filter((q) => q.eq(q.field("eventType"), "execution_cancel"))
        .first();

      if (!existingCancel) {
        await ctx.db.insert("executionEvents", {
          conversationId: msg.conversationId,
          projectId: msg.projectId,
          messageId: msg._id,
          executionId: prevExecId,
          iteration: 0,
          eventType: "execution_cancel",
          status: "cancelled",
          startedAt: now,
          completedAt: now,
          summary: "Request cancelled by user",
        });
      }

      cancelledMessages.push({
        messageId: msg._id,
        conversationId: msg.conversationId,
        executionId: prevExecId,
      });
    }

    const userMessageId = await ctx.db.insert("messages", {
      conversationId: args.conversationId,
      projectId: args.projectId,
      role: "user",
      content: args.content,
    });

    const assistantMessageId = await ctx.db.insert("messages", {
      conversationId: args.conversationId,
      projectId: args.projectId,
      role: "assistant",
      content: "",
      executionId: args.executionId,
      status: "processing",
    });

    await ctx.db.patch(args.conversationId, {
      updatedAt: now,
    });

    return {
      userMessageId,
      assistantMessageId,
      executionId: args.executionId,
      cancelledMessages,
    };
  },
});

export const updateMessageContent = mutation({
  args: {
    internalKey: v.string(),
    messageId: v.id("messages"),
    executionId: v.optional(v.string()),
    content: v.string(),
  },
  handler: async (ctx, args) => {
    validateInternalKey(args.internalKey);

    const message = await ctx.db.get("messages", args.messageId);
    if (!message) {
      return {
        updated: false,
        reason: "message_not_found" as MessageMutationSkipReason,
      };
    }

    const guard = evaluateMessageContentWrite(
      {
        executionId: message.executionId,
        status: message.status,
        content: message.content,
      },
      {
        executionId: args.executionId,
        content: args.content,
        isStream: false,
      },
    );

    if (!guard.allowed) {
      return { updated: false, reason: guard.reason };
    }

    await ctx.db.patch(args.messageId, {
      content: args.content,
      status: "completed" as const,
    });

    return { updated: true };
  },
});

export const updateMessageStreamContent = mutation({
  args: {
    internalKey: v.string(),
    messageId: v.id("messages"),
    executionId: v.optional(v.string()),
    content: v.string(),
  },
  handler: async (ctx, args) => {
    validateInternalKey(args.internalKey);

    const message = await ctx.db.get("messages", args.messageId);
    if (!message) {
      return {
        updated: false,
        reason: "message_not_found" as MessageMutationSkipReason,
      };
    }

    const guard = evaluateMessageContentWrite(
      {
        executionId: message.executionId,
        status: message.status,
        content: message.content,
      },
      {
        executionId: args.executionId,
        content: args.content,
        isStream: true,
      },
    );

    if (!guard.allowed) {
      return { updated: false, reason: guard.reason };
    }

    await ctx.db.patch(args.messageId, {
      content: args.content,
      // Keep status as processing while streaming
      status: "processing" as const,
    });

    return { updated: true };
  },
});

export const updateMessageStatus = mutation({
  args: {
    internalKey: v.string(),
    messageId: v.id("messages"),
    executionId: v.optional(v.string()),
    status: v.union(
      v.literal("processing"),
      v.literal("completed"),
      v.literal("cancelled"),
    ),
  },
  handler: async (ctx, args) => {
    validateInternalKey(args.internalKey);

    const message = await ctx.db.get("messages", args.messageId);
    if (!message) {
      return {
        updated: false,
        reason: "message_not_found" as MessageMutationSkipReason,
      };
    }

    const guard = evaluateMessageStatusTransition(
      {
        executionId: message.executionId,
        status: message.status,
      },
      {
        executionId: args.executionId,
        status: args.status,
      },
    );

    if (!guard.allowed) {
      return { updated: false, reason: guard.reason };
    }

    await ctx.db.patch(args.messageId, {
      status: args.status,
    });

    return { updated: true };
  },
});

export const getMessageById = query({
  args: {
    internalKey: v.string(),
    messageId: v.id("messages"),
  },
  handler: async (ctx, args) => {
    validateInternalKey(args.internalKey);

    return await ctx.db.get("messages", args.messageId);
  },
});

export const getProcessingMessages = query({
  args: {
    internalKey: v.string(),
    projectId: v.id("projects"),
  },
  handler: async (ctx, args) => {
    validateInternalKey(args.internalKey);

    return await ctx.db
      .query("messages")
      .withIndex("by_project_status", (q) =>
        q.eq("projectId", args.projectId).eq("status", "processing"),
      )
      .collect();
  },
});

// Used for Agent conversation context
export const getRecentMessages = query({
  args: {
    internalKey: v.string(),
    conversationId: v.id("conversations"),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    validateInternalKey(args.internalKey);

    const limit = Math.max(0, Math.min(100, Math.floor(args.limit ?? 10)));
    if (limit === 0) return [];
    const messages = await ctx.db
      .query("messages")
      .withIndex("by_conversation", (q) =>
        q.eq("conversationId", args.conversationId),
      )
      .order("desc")
      .take(limit);

    return messages.reverse();
  },
});

// Used for Agent to update conversation title
export const updateConversationTitle = mutation({
  args: {
    internalKey: v.string(),
    conversationId: v.id("conversations"),
    title: v.string(),
  },
  handler: async (ctx, args) => {
    validateInternalKey(args.internalKey);

    await ctx.db.patch(args.conversationId, {
      title: args.title,
      updatedAt: Date.now(),
    });
  },
});

// Used for Agent "ListFiles" tool
export const getProjectFiles = query({
  args: {
    internalKey: v.string(),
    projectId: v.id("projects"),
  },
  handler: async (ctx, args) => {
    validateInternalKey(args.internalKey);

    return await ctx.db
      .query("files")
      .withIndex("by_project", (q) => q.eq("projectId", args.projectId))
      .collect();
  },
});

// Used for Agent "ReadFiles" tool
export const getFileById = query({
  args: {
    internalKey: v.string(),
    fileId: v.id("files"),
  },
  handler: async (ctx, args) => {
    validateInternalKey(args.internalKey);

    return await ctx.db.get(args.fileId);
  },
});

// Used for Agent "UpdateFile" tool
export const updateFile = mutation({
  args: {
    internalKey: v.string(),
    fileId: v.id("files"),
    content: v.string(),
  },
  handler: async (ctx, args) => {
    validateInternalKey(args.internalKey);

    const file = await ctx.db.get(args.fileId);

    if (!file) {
      throw new Error("File not found");
    }

    await ctx.db.patch(args.fileId, {
      content: args.content,
      updatedAt: Date.now(),
    });

    return args.fileId;
  },
});

// Used for Agent "CreateFile" tool
export const createFile = mutation({
  args: {
    internalKey: v.string(),
    projectId: v.id("projects"),
    name: v.string(),
    content: v.string(),
    parentId: v.optional(v.id("files")),
  },
  handler: async (ctx, args) => {
    validateInternalKey(args.internalKey);

    const nameError = getFileNameError(args.name);

    if (nameError) throw new Error(nameError);

    const files = await ctx.db
      .query("files")
      .withIndex("by_project_parent", (q) =>
        q.eq("projectId", args.projectId).eq("parentId", args.parentId),
      )
      .collect();

    const existing = files.find(
      (file) => file.name === args.name,
    );

    if (existing) throw new Error("An item with this name already exists in this location");

    const fileId = await ctx.db.insert("files", {
      projectId: args.projectId,
      name: args.name,
      content: args.content,
      type: "file",
      parentId: args.parentId,
      updatedAt: Date.now(),
    });

    return fileId;
  },
});

// Used for Agent bulk "CreateFiles" tool
export const createFiles = mutation({
  args: {
    internalKey: v.string(),
    projectId: v.id("projects"),
    parentId: v.optional(v.id("files")),
    files: v.array(
      v.object({
        name: v.string(),
        content: v.string(),
      }),
    ),
  },
  handler: async (ctx, args) => {
    validateInternalKey(args.internalKey);

    const existingFiles = await ctx.db
      .query("files")
      .withIndex("by_project_parent", (q) =>
        q.eq("projectId", args.projectId).eq("parentId", args.parentId),
      )
      .collect();

    const results: { name: string; fileId?: string; error?: string }[] = [];

    for (const file of args.files) {
      const nameError = getFileNameError(file.name);

      if (nameError) {
        results.push({ name: file.name, error: nameError });
        continue;
      }

      const existing = existingFiles.find(
        (f) => f.name === file.name,
      );

      if (existing) {
        results.push({
          name: file.name,
          fileId: existing._id,
          error: "An item with this name already exists in this location",
        });
        continue;
      }

      const fileId = await ctx.db.insert("files", {
        projectId: args.projectId,
        name: file.name,
        content: file.content,
        type: "file",
        parentId: args.parentId,
        updatedAt: Date.now(),
      });

      results.push({ name: file.name, fileId });
    }

    return results;
  },
});

// Used for Agent "CreateFolder" tool
export const createFolder = mutation({
  args: {
    internalKey: v.string(),
    projectId: v.id("projects"),
    name: v.string(),
    parentId: v.optional(v.id("files")),
  },
  handler: async (ctx, args) => {
    validateInternalKey(args.internalKey);

    const nameError = getFileNameError(args.name);

    if (nameError) throw new Error(nameError);

    const files = await ctx.db
      .query("files")
      .withIndex("by_project_parent", (q) =>
        q.eq("projectId", args.projectId).eq("parentId", args.parentId),
      )
      .collect();

    const existing = files.find(
      (file) => file.name === args.name,
    );

    if (existing) {
      throw new Error("An item with this name already exists in this location");
    }

    const fileId = await ctx.db.insert("files", {
      projectId: args.projectId,
      name: args.name,
      type: "folder",
      parentId: args.parentId,
      updatedAt: Date.now(),
    });

    return fileId;
  },
});

// Used for Agent "RenameFile" tool
export const renameFile = mutation({
  args: {
    internalKey: v.string(),
    fileId: v.id("files"),
    newName: v.string(),
  },
  handler: async (ctx, args) => {
    validateInternalKey(args.internalKey);

    const file = await ctx.db.get(args.fileId);
    if (!file) {
      throw new Error("File not found");
    }

    const nameError = getFileNameError(args.newName);

    if (nameError) throw new Error(nameError);

    const siblings = await ctx.db
      .query("files")
      .withIndex("by_project_parent", (q) =>
        q.eq("projectId", file.projectId).eq("parentId", file.parentId),
      )
      .collect();

    const existing = siblings.find(
      (sibling) =>
        sibling.name === args.newName &&
        sibling._id !== args.fileId,
    );

    if (existing) {
      throw new Error("An item with this name already exists in this location");
    }

    await ctx.db.patch(args.fileId, {
      name: args.newName,
      updatedAt: Date.now(),
    });

    return args.fileId;
  },
});

// Used for Agent "DeleteFile" tool
export const deleteFile = mutation({
  args: {
    internalKey: v.string(),
    fileId: v.id("files"),
  },
  handler: async (ctx, args) => {
    validateInternalKey(args.internalKey);

    const file = await ctx.db.get(args.fileId);
    if (!file) {
      throw new Error("File not found");
    }

    // Recursively delete file/folder and all descendants
    const deleteRecursive = async (fileId: typeof args.fileId) => {
      const item = await ctx.db.get(fileId);

      if (!item) return;

      // If it's a folder, delete all children first
      if (item.type === "folder") {
        const children = await ctx.db
          .query("files")
          .withIndex("by_project_parent", (q) =>
            q.eq("projectId", item.projectId).eq("parentId", fileId),
          )
          .collect();

        for (const child of children) {
          await deleteRecursive(child._id);
        }
      }

      // Delete storage file if it exists
      if (item.storageId) await releaseStorage(ctx, item.storageId, fileId);

      // Delete the file/folder itself
      await ctx.db.delete(fileId);
    };

    await deleteRecursive(args.fileId);

    return args.fileId;
  },
});

export const cleanup = mutation({
  args: {
    internalKey: v.string(),
    projectId: v.id("projects"),
  },
  handler: async (ctx, args) => {
    validateInternalKey(args.internalKey);

    const files = await ctx.db
      .query("files")
      .withIndex("by_project", (q) => q.eq("projectId", args.projectId))
      .collect();

    for (const file of files) {
      // Delete storage file if it exists
      if (file.storageId) await releaseStorage(ctx, file.storageId, file._id);

      await ctx.db.delete(file._id);
    }

    return { deleted: files.length };
  },
});

export const generateUploadUrl = mutation({
  args: {
    internalKey: v.string(),
  },
  handler: async (ctx, args) => {
    validateInternalKey(args.internalKey);
    return await ctx.storage.generateUploadUrl();
  },
});

export const createBinaryFile = mutation({
  args: {
    internalKey: v.string(),
    projectId: v.id("projects"),
    name: v.string(),
    storageId: v.id("_storage"),
    parentId: v.optional(v.id("files")),
  },
  handler: async (ctx, args) => {
    validateInternalKey(args.internalKey);

    const nameError = getFileNameError(args.name);

    if (nameError) throw new Error(nameError);

    const files = await ctx.db
      .query("files")
      .withIndex("by_project_parent", (q) =>
        q.eq("projectId", args.projectId).eq("parentId", args.parentId),
      )
      .collect();

    const existing = files.find(
      (file) => file.name === args.name,
    );

    if (existing) throw new Error("An item with this name already exists in this location");

    const fileId = await ctx.db.insert("files", {
      projectId: args.projectId,
      name: args.name,
      type: "file",
      storageId: args.storageId,
      parentId: args.parentId,
      updatedAt: Date.now(),
    });

    return fileId;
  },
});

export const updateImportStatus = mutation({
  args: {
    internalKey: v.string(),
    projectId: v.id("projects"),
    status: v.optional(
      v.union(
        v.literal("importing"),
        v.literal("completed"),
        v.literal("failed"),
      ),
    ),
  },
  handler: async (ctx, args) => {
    validateInternalKey(args.internalKey);

    await ctx.db.patch("projects", args.projectId, {
      importStatus: args.status,
      updatedAt: Date.now(),
    });
  },
});

export const updateImportProgress = mutation({
  args: {
    internalKey: v.string(),
    projectId: v.id("projects"),
    progress: v.object({
      status: v.union(
        v.literal("pending"),
        v.literal("running"),
        v.literal("completed"),
        v.literal("failed"),
      ),
      totalFiles: v.number(),
      processedFiles: v.number(),
      successfulFiles: v.number(),
      failedFiles: v.number(),
      skippedFiles: v.number(),
      currentBatch: v.number(),
      totalBatches: v.number(),
      errorMessage: v.optional(v.string()),
    }),
  },
  handler: async (ctx, args) => {
    validateInternalKey(args.internalKey);

    const project = await ctx.db.get("projects", args.projectId);
    if (!project) return;

    // Prevent backwards progression if an older retry attempts to overwrite forward progress
    if (
      project.importProgress &&
      project.importProgress.processedFiles > args.progress.processedFiles &&
      args.progress.status === "running"
    ) {
      return;
    }

    const now = Date.now();
    await ctx.db.patch("projects", args.projectId, {
      importProgress: {
        ...args.progress,
        updatedAt: now,
      },
      updatedAt: now,
    });
  },
});

const exportPhaseValidator = v.union(
  v.literal("initializing"),
  v.literal("validating_repo"),
  v.literal("creating_blobs"),
  v.literal("creating_tree"),
  v.literal("creating_commit"),
  v.literal("updating_ref"),
  v.literal("completed"),
  v.literal("failed"),
  v.literal("cancelled"),
);

export type ExportStatus = "exporting" | "completed" | "failed" | "cancelled";
export type ExportProgressStatus =
  | "pending"
  | "running"
  | "completed"
  | "failed"
  | "cancelled";

export type ExportMutationSkipReason =
  | "project_not_found"
  | "stale_run"
  | "missing_run_id"
  | "duplicate_run"
  | "export_in_progress"
  | "cancelled"
  | "already_completed"
  | "already_failed"
  | "stale_progress";

export interface ExportGuardResult {
  allowed: boolean;
  reason?: ExportMutationSkipReason;
}

export const evaluateExportStatusTransition = (
  current: {
    exportRunId?: string;
    exportStatus?: ExportStatus;
  },
  next: {
    exportRunId?: string;
    status?: ExportStatus;
  },
): ExportGuardResult => {
  // Explicit reset clears export state, unless it targets a run that has already been replaced.
  if (next.status === undefined) {
    if (
      next.exportRunId !== undefined &&
      current.exportRunId !== undefined &&
      current.exportRunId !== next.exportRunId
    ) {
      return { allowed: false, reason: "stale_run" };
    }
    return { allowed: true };
  }

  // Enforce run ID matching whenever a run ID is supplied or already tracked.
  if (next.exportRunId !== undefined) {
    if (!current.exportRunId || current.exportRunId !== next.exportRunId) {
      return { allowed: false, reason: "stale_run" };
    }
  } else if (current.exportRunId !== undefined && next.status !== "cancelled") {
    return { allowed: false, reason: "missing_run_id" };
  }

  // Terminal state protection: never let stale or duplicate events clobber terminal states.
  if (current.exportStatus === "completed") {
    return { allowed: false, reason: "already_completed" };
  }

  if (current.exportStatus === "cancelled" && next.status !== "cancelled") {
    return { allowed: false, reason: "cancelled" };
  }

  if (current.exportStatus === "failed" && next.status === "exporting") {
    return { allowed: false, reason: "already_failed" };
  }

  return { allowed: true };
};

export const evaluateExportProgressUpdate = (
  current: {
    exportRunId?: string;
    exportStatus?: ExportStatus;
    exportProgress?: {
      exportRunId?: string;
      processedFiles: number;
    };
  },
  next: {
    exportRunId?: string;
    progress: {
      status: ExportProgressStatus;
      processedFiles: number;
    };
  },
): ExportGuardResult => {
  if (next.exportRunId !== undefined) {
    if (!current.exportRunId || current.exportRunId !== next.exportRunId) {
      return { allowed: false, reason: "stale_run" };
    }
  } else if (current.exportRunId !== undefined) {
    return { allowed: false, reason: "missing_run_id" };
  }

  if (
    current.exportStatus === "completed" &&
    next.progress.status !== "completed"
  ) {
    return { allowed: false, reason: "already_completed" };
  }

  if (
    current.exportStatus === "cancelled" &&
    next.progress.status !== "cancelled"
  ) {
    return { allowed: false, reason: "cancelled" };
  }

  if (
    current.exportStatus === "failed" &&
    next.progress.status === "running"
  ) {
    return { allowed: false, reason: "already_failed" };
  }

  // Prevent backwards progression within the same run.
  if (
    current.exportProgress &&
    current.exportProgress.exportRunId === next.exportRunId &&
    current.exportProgress.processedFiles > next.progress.processedFiles &&
    next.progress.status === "running"
  ) {
    return { allowed: false, reason: "stale_progress" };
  }

  return { allowed: true };
};

/**
 * Decides whether a new export run may start. A project has at most one active
 * run; completed, failed, cancelled, and reset exports can be started again.
 */
export const evaluateExportStart = (
  current: {
    exportRunId?: string;
    exportStatus?: ExportStatus;
  },
  exportRunId: string,
): ExportGuardResult => {
  // Reject duplicate delivery of the same run ID once it has already been recorded.
  if (current.exportRunId === exportRunId) {
    if (current.exportStatus === "completed") {
      return { allowed: false, reason: "already_completed" };
    }
    if (current.exportStatus === "cancelled") {
      return { allowed: false, reason: "cancelled" };
    }
    if (current.exportStatus === "failed") {
      return { allowed: false, reason: "already_failed" };
    }
    return { allowed: false, reason: "duplicate_run" };
  }

  if (current.exportStatus === "exporting") {
    return { allowed: false, reason: "export_in_progress" };
  }

  return { allowed: true };
};

export const startExportRun = mutation({
  args: {
    internalKey: v.string(),
    projectId: v.id("projects"),
    exportRunId: v.string(),
    mode: v.optional(v.union(v.literal("create"), v.literal("sync"))),
  },
  handler: async (ctx, args) => {
    validateInternalKey(args.internalKey);

    const project = await ctx.db.get("projects", args.projectId);
    if (!project) {
      return {
        started: false,
        reason: "project_not_found" as ExportMutationSkipReason,
      };
    }

    // The check and the patch below share one transaction, so of two
    // simultaneous requests only one can start a run.
    const guard = evaluateExportStart(
      {
        exportRunId: project.exportRunId,
        exportStatus: project.exportStatus,
      },
      args.exportRunId,
    );
    if (!guard.allowed) {
      return { started: false, reason: guard.reason };
    }

    const mode = args.mode ?? "create";
    const now = Date.now();
    await ctx.db.patch("projects", args.projectId, {
      exportRunId: args.exportRunId,
      exportStatus: "exporting",
      exportMode: mode,
      ...(mode === "create"
        ? {
            exportRepoUrl: undefined,
            exportRepoOwner: undefined,
            exportRepoName: undefined,
            exportRepoId: undefined,
            exportRepoBranch: undefined,
          }
        : {}),
      exportProgress: {
        exportRunId: args.exportRunId,
        status: "pending",
        phase: "initializing",
        totalFiles: 0,
        processedFiles: 0,
        successfulFiles: 0,
        failedFiles: 0,
        skippedFiles: 0,
        currentBatch: 0,
        totalBatches: 0,
        updatedAt: now,
      },
      updatedAt: now,
    });

    return { started: true, exportRunId: args.exportRunId };
  },
});

export const updateExportStatus = mutation({
  args: {
    internalKey: v.string(),
    projectId: v.id("projects"),
    exportRunId: v.optional(v.string()),
    status: v.optional(
      v.union(
        v.literal("exporting"),
        v.literal("completed"),
        v.literal("failed"),
        v.literal("cancelled"),
      ),
    ),
    repoUrl: v.optional(v.string()),
    repoOwner: v.optional(v.string()),
    repoName: v.optional(v.string()),
    repoId: v.optional(v.number()),
    repoBranch: v.optional(v.string()),
    unlinkRepo: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    validateInternalKey(args.internalKey);

    const project = await ctx.db.get("projects", args.projectId);
    if (!project) {
      return {
        updated: false,
        reason: "project_not_found" as ExportMutationSkipReason,
      };
    }

    const guard = evaluateExportStatusTransition(
      {
        exportRunId: project.exportRunId,
        exportStatus: project.exportStatus,
      },
      {
        exportRunId: args.exportRunId,
        status: args.status,
      },
    );

    if (!guard.allowed) {
      return { updated: false, reason: guard.reason };
    }

    const now = Date.now();

    // Reset clears run/progress metadata so prior in-flight runs are invalidated,
    // while preserving linked repository metadata unless unlinkRepo is explicitly set.
    if (args.status === undefined) {
      await ctx.db.patch("projects", args.projectId, {
        exportRunId: undefined,
        exportStatus: undefined,
        exportMode: undefined,
        exportProgress: undefined,
        ...(args.unlinkRepo
          ? {
              exportRepoUrl: undefined,
              exportRepoOwner: undefined,
              exportRepoName: undefined,
              exportRepoId: undefined,
              exportRepoBranch: undefined,
            }
          : {}),
        updatedAt: now,
      });
      return { updated: true };
    }

    // Keep exportProgress synchronized when cancelling an active run.
    const nextProgress =
      args.status === "cancelled" && project.exportProgress
        ? {
            ...project.exportProgress,
            status: "cancelled" as const,
            phase: "cancelled" as const,
            retryable: true,
            updatedAt: now,
          }
        : project.exportProgress;

    await ctx.db.patch("projects", args.projectId, {
      exportStatus: args.status,
      ...(args.repoUrl !== undefined ? { exportRepoUrl: args.repoUrl } : {}),
      ...(args.repoOwner !== undefined ? { exportRepoOwner: args.repoOwner } : {}),
      ...(args.repoName !== undefined ? { exportRepoName: args.repoName } : {}),
      ...(args.repoId !== undefined ? { exportRepoId: args.repoId } : {}),
      ...(args.repoBranch !== undefined ? { exportRepoBranch: args.repoBranch } : {}),
      ...(args.status === "cancelled" && nextProgress
        ? { exportProgress: nextProgress }
        : {}),
      updatedAt: now,
    });

    return { updated: true };
  },
});

export const updateExportProgress = mutation({
  args: {
    internalKey: v.string(),
    projectId: v.id("projects"),
    exportRunId: v.optional(v.string()),
    progress: v.object({
      exportRunId: v.optional(v.string()),
      status: v.union(
        v.literal("pending"),
        v.literal("running"),
        v.literal("completed"),
        v.literal("failed"),
        v.literal("cancelled"),
      ),
      phase: v.optional(exportPhaseValidator),
      treeSha: v.optional(v.string()),
      commitSha: v.optional(v.string()),
      retryable: v.optional(v.boolean()),
      totalFiles: v.number(),
      processedFiles: v.number(),
      successfulFiles: v.number(),
      failedFiles: v.number(),
      skippedFiles: v.number(),
      currentBatch: v.number(),
      totalBatches: v.number(),
      errorMessage: v.optional(v.string()),
    }),
  },
  handler: async (ctx, args) => {
    validateInternalKey(args.internalKey);

    const project = await ctx.db.get("projects", args.projectId);
    if (!project) {
      return {
        updated: false,
        reason: "project_not_found" as ExportMutationSkipReason,
      };
    }

    const effectiveRunId = args.exportRunId ?? args.progress.exportRunId;

    const guard = evaluateExportProgressUpdate(
      {
        exportRunId: project.exportRunId,
        exportStatus: project.exportStatus,
        exportProgress: project.exportProgress,
      },
      {
        exportRunId: effectiveRunId,
        progress: {
          status: args.progress.status,
          processedFiles: args.progress.processedFiles,
        },
      },
    );

    if (!guard.allowed) {
      return { updated: false, reason: guard.reason };
    }

    const now = Date.now();
    await ctx.db.patch("projects", args.projectId, {
      exportProgress: {
        ...args.progress,
        exportRunId: effectiveRunId,
        updatedAt: now,
      },
      updatedAt: now,
    });

    return { updated: true };
  },
});

export const getProjectFilesWithUrls = query({
  args: {
    internalKey: v.string(),
    projectId: v.id("projects"),
  },
  handler: async (ctx, args) => {
    validateInternalKey(args.internalKey);

    const files = await ctx.db
      .query("files")
      .withIndex("by_project", (q) => q.eq("projectId", args.projectId))
      .collect();

    return await Promise.all(
      files.map(async (file) => {
        if (file.storageId) {
          const url = await ctx.storage.getUrl(file.storageId);
          return { ...file, storageUrl: url };
        }
        return { ...file, storageUrl: null };
      }),
    );
  },
});

export const createProject = mutation({
  args: {
    internalKey: v.string(),
    name: v.string(),
    ownerId: v.string(),
    importSource: v.optional(
      v.object({
        owner: v.string(),
        repo: v.string(),
      }),
    ),
  },
  handler: async (ctx, args) => {
    validateInternalKey(args.internalKey);

    const projectId = await ctx.db.insert("projects", {
      name: args.name,
      ownerId: args.ownerId,
      updatedAt: Date.now(),
      importStatus: "importing",
      ...(args.importSource ? { importSource: args.importSource } : {}),
    });

    return projectId;
  },
});

export const resetImportForRetry = mutation({
  args: {
    internalKey: v.string(),
    projectId: v.id("projects"),
    userId: v.string(),
  },
  handler: async (ctx, args) => {
    validateInternalKey(args.internalKey);

    const project = await ctx.db.get("projects", args.projectId);
    if (!project) {
      throw new Error("Project not found");
    }

    if (project.ownerId !== args.userId) {
      throw new Error("Unauthorized");
    }

    if (project.importStatus !== "failed") {
      throw new Error("Only failed imports can be retried");
    }

    if (!project.importSource?.owner || !project.importSource?.repo) {
      throw new Error("Import source metadata is missing");
    }

    const now = Date.now();
    await ctx.db.patch("projects", args.projectId, {
      importStatus: "importing",
      importProgress: {
        status: "pending",
        totalFiles: 0,
        processedFiles: 0,
        successfulFiles: 0,
        failedFiles: 0,
        skippedFiles: 0,
        currentBatch: 0,
        totalBatches: 0,
        errorMessage: undefined,
        updatedAt: now,
      },
      updatedAt: now,
    });

    return {
      owner: project.importSource.owner,
      repo: project.importSource.repo,
    };
  },
});

export const createProjectWithConversation = mutation({
  args: {
    internalKey: v.string(),
    projectName: v.string(),
    conversationTitle: v.string(),
    ownerId: v.string(),
  },
  handler: async (ctx, args) => {
    validateInternalKey(args.internalKey);

    const now = Date.now();

    const projectId = await ctx.db.insert("projects", {
      name: args.projectName,
      ownerId: args.ownerId,
      updatedAt: now,
    });

    const conversationId = await ctx.db.insert("conversations", {
      projectId,
      title: args.conversationTitle,
      updatedAt: now,
    });

    return { projectId, conversationId };
  },
});

// Execution Progress & Tool Activity Mutations and Queries
export const recordExecutionStart = mutation({
  args: {
    internalKey: v.string(),
    conversationId: v.id("conversations"),
    projectId: v.id("projects"),
    messageId: v.id("messages"),
    executionId: v.string(),
  },
  handler: async (ctx, args) => {
    validateInternalKey(args.internalKey);

    const message = await ctx.db.get("messages", args.messageId);
    if (
      !message ||
      message.status === "cancelled" ||
      message.status === "completed"
    ) {
      return;
    }

    if (message.executionId && message.executionId !== args.executionId) {
      return;
    }

    // Idempotency check: see if execution_start already exists
    const existing = await ctx.db
      .query("executionEvents")
      .withIndex("by_execution", (q) => q.eq("executionId", args.executionId))
      .filter((q) => q.eq(q.field("eventType"), "execution_start"))
      .first();

    if (existing) return existing._id;

    return await ctx.db.insert("executionEvents", {
      conversationId: args.conversationId,
      projectId: args.projectId,
      messageId: args.messageId,
      executionId: args.executionId,
      iteration: 0,
      eventType: "execution_start",
      status: "running",
      startedAt: Date.now(),
      summary: "Assistant execution started",
    });
  },
});

export const recordToolStart = mutation({
  args: {
    internalKey: v.string(),
    conversationId: v.id("conversations"),
    projectId: v.id("projects"),
    messageId: v.id("messages"),
    executionId: v.string(),
    iteration: v.number(),
    toolExecutionId: v.string(),
    toolName: v.string(),
    description: v.string(),
    filePaths: v.optional(v.array(v.string())),
  },
  handler: async (ctx, args) => {
    validateInternalKey(args.internalKey);

    const message = await ctx.db.get("messages", args.messageId);
    if (
      !message ||
      message.status === "cancelled" ||
      message.status === "completed"
    ) {
      return;
    }

    if (message.executionId && message.executionId !== args.executionId) {
      return;
    }

    // Verify conversation matches message
    if (message.conversationId !== args.conversationId) {
      throw new Error("Message does not belong to specified conversation");
    }

    // Check if tool execution event already exists (idempotency)
    const existing = await ctx.db
      .query("executionEvents")
      .withIndex("by_tool_execution", (q) =>
        q.eq("toolExecutionId", args.toolExecutionId),
      )
      .first();

    if (existing) {
      return existing._id;
    }

    return await ctx.db.insert("executionEvents", {
      conversationId: args.conversationId,
      projectId: args.projectId,
      messageId: args.messageId,
      executionId: args.executionId,
      iteration: args.iteration,
      eventType: "tool_start",
      toolExecutionId: args.toolExecutionId,
      toolName: args.toolName,
      description: args.description,
      filePaths: args.filePaths,
      status: "running",
      startedAt: Date.now(),
    });
  },
});

export const recordToolComplete = mutation({
  args: {
    internalKey: v.string(),
    conversationId: v.id("conversations"),
    messageId: v.id("messages"),
    toolExecutionId: v.string(),
    summary: v.string(),
    filePaths: v.optional(v.array(v.string())),
  },
  handler: async (ctx, args) => {
    validateInternalKey(args.internalKey);

    const message = await ctx.db.get("messages", args.messageId);
    if (
      !message ||
      message.status === "cancelled" ||
      message.status === "completed"
    ) {
      return;
    }

    const event = await ctx.db
      .query("executionEvents")
      .withIndex("by_tool_execution", (q) =>
        q.eq("toolExecutionId", args.toolExecutionId),
      )
      .first();

    if (!event) return;

    // If already terminal (e.g., cancelled or already failed/completed), do not overwrite with stale data
    if (event.status === "cancelled") return;

    await ctx.db.patch("executionEvents", event._id, {
      status: "completed",
      eventType: "tool_complete",
      completedAt: Date.now(),
      summary: args.summary,
      ...(args.filePaths ? { filePaths: args.filePaths } : {}),
    });
  },
});

export const recordToolFail = mutation({
  args: {
    internalKey: v.string(),
    conversationId: v.id("conversations"),
    messageId: v.id("messages"),
    toolExecutionId: v.string(),
    error: v.string(),
    summary: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    validateInternalKey(args.internalKey);

    const message = await ctx.db.get("messages", args.messageId);
    if (
      !message ||
      message.status === "cancelled" ||
      message.status === "completed"
    ) {
      return;
    }

    const event = await ctx.db
      .query("executionEvents")
      .withIndex("by_tool_execution", (q) =>
        q.eq("toolExecutionId", args.toolExecutionId),
      )
      .first();

    if (!event) return;
    if (event.status === "cancelled") return;

    await ctx.db.patch("executionEvents", event._id, {
      status: "failed",
      eventType: "tool_fail",
      completedAt: Date.now(),
      error: args.error,
      summary: args.summary ?? `Tool execution failed: ${args.error}`,
    });
  },
});

export const recordExecutionEnd = mutation({
  args: {
    internalKey: v.string(),
    conversationId: v.id("conversations"),
    messageId: v.id("messages"),
    executionId: v.string(),
    status: v.union(
      v.literal("completed"),
      v.literal("cancelled"),
      v.literal("failed"),
    ),
    summary: v.optional(v.string()),
    error: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    validateInternalKey(args.internalKey);

    const message = await ctx.db.get("messages", args.messageId);
    if (!message) return;

    // Reject stale execution endings from superseded runs.
    if (message.executionId && message.executionId !== args.executionId) {
      return;
    }

    // If already terminal, do not overwrite with a conflicting terminal status.
    if (message.status === "cancelled" && args.status !== "cancelled") {
      return;
    }

    if (message.status === "completed" && args.status !== "completed") {
      return;
    }

    const terminalEventType =
      args.status === "cancelled"
        ? "execution_cancel"
        : args.status === "failed"
          ? "execution_fail"
          : "execution_complete";

    const existingTerminal = await ctx.db
      .query("executionEvents")
      .withIndex("by_execution", (q) => q.eq("executionId", args.executionId))
      .filter((q) => q.eq(q.field("eventType"), terminalEventType))
      .first();

    if (existingTerminal) return existingTerminal._id;

    // Mark any running tool events for this execution as cancelled/completed/failed
    const runningEvents = await ctx.db
      .query("executionEvents")
      .withIndex("by_execution", (q) => q.eq("executionId", args.executionId))
      .filter((q) => q.eq(q.field("status"), "running"))
      .collect();

    const now = Date.now();
    for (const runEvt of runningEvents) {
      await ctx.db.patch("executionEvents", runEvt._id, {
        status: args.status === "cancelled" ? "cancelled" : args.status === "failed" ? "failed" : "completed",
        completedAt: now,
        error: args.status === "cancelled" ? "Cancelled by user" : args.error,
      });
    }

    // Insert terminal execution event
    await ctx.db.insert("executionEvents", {
      conversationId: args.conversationId,
      projectId: message.projectId,
      messageId: args.messageId,
      executionId: args.executionId,
      iteration: 0,
      eventType:
        args.status === "cancelled"
          ? "execution_cancel"
          : args.status === "failed"
            ? "execution_fail"
            : "execution_complete",
      status: args.status,
      startedAt: now,
      completedAt: now,
      summary: args.summary ?? `Execution ${args.status}`,
      error: args.error,
    });
  },
});

export const getExecutionEventsByMessage = query({
  args: {
    internalKey: v.string(),
    messageId: v.id("messages"),
  },
  handler: async (ctx, args) => {
    validateInternalKey(args.internalKey);

    return await ctx.db
      .query("executionEvents")
      .withIndex("by_message", (q) => q.eq("messageId", args.messageId))
      .order("asc")
      .collect();
  },
});
