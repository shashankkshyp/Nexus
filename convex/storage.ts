import { MutationCtx } from "./_generated/server";
import { Id } from "./_generated/dataModel";

/**
 * Deletes a stored blob unless something else still needs it. A checkpoint
 * keeps the blob of a binary file instead of a copy, so deleting that file
 * must leave the blob alone until the checkpoint is gone too.
 *
 * Call this before `rowId`, the row that gives the blob up, is deleted.
 */
export const releaseStorage = async (
  ctx: MutationCtx,
  storageId: Id<"_storage">,
  rowId: Id<"files"> | Id<"checkpointFiles">,
) => {
  const files = await ctx.db
    .query("files")
    .withIndex("by_storage", (q) => q.eq("storageId", storageId))
    .take(2);

  if (files.some((file) => file._id !== rowId)) return;

  const checkpointFiles = await ctx.db
    .query("checkpointFiles")
    .withIndex("by_storage", (q) => q.eq("storageId", storageId))
    .take(2);

  if (checkpointFiles.some((file) => file._id !== rowId)) return;

  try {
    await ctx.storage.delete(storageId);
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    // Only treat known "not found" / 404 storage errors as benign idempotency cases
    const isNotFoundError =
      errorMessage.toLowerCase().includes("not found") ||
      errorMessage.includes("404");

    if (!isNotFoundError) {
      // Re-throw genuine storage failures to prevent leaving orphaned storage objects
      throw new Error(
        `Failed to delete storage file ${storageId} for file ${rowId}: ${errorMessage}`,
      );
    }
    console.warn(
      `Storage file ${storageId} for file ${rowId} already removed or not found:`,
      errorMessage,
    );
  }
};
