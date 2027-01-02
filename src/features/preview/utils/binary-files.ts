import type { Doc, Id } from "../../../../convex/_generated/dataModel";

export class PreviewSyncError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PreviewSyncError";
  }
}

export type PreviewFile = Doc<"files"> & { storageUrl?: string | null };
type BinaryEntry = { path: string; storageId: Id<"_storage"> };
const MAX_BINARY_BYTES = 64 * 1024 * 1024;
const DOWNLOAD_BATCH_SIZE = 3;

async function downloadBinary(url: string, path: string): Promise<Uint8Array> {
  const tooLarge = () => new PreviewSyncError(`The file "${path}" exceeds the 64 MB preview limit.`);
  try {
    const response = await fetch(url);
    if (!response.ok) throw new Error("Download failed");
    if (Number(response.headers.get("content-length")) > MAX_BINARY_BYTES) {
      await response.body?.cancel();
      throw tooLarge();
    }
    if (!response.body) throw new Error("Missing response body");
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BINARY_BYTES) {
        await reader.cancel();
        throw tooLarge();
      }
      chunks.push(value);
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    return bytes;
  } catch (error) {
    if (error instanceof PreviewSyncError) throw error;
    throw new PreviewSyncError(`Couldn't download the file "${path}" for the preview. Try syncing again.`);
  }
}

/** Fetch a bounded number of assets at once and write their raw bytes. */
export async function writeBinaryFiles(
  entries: BinaryEntry[],
  files: PreviewFile[],
  write: (path: string, bytes: Uint8Array) => Promise<unknown>,
) {
  const urls = new Map(files.filter((file) => file.storageId).map((file) => [file.storageId!, file.storageUrl]));
  for (let i = 0; i < entries.length; i += DOWNLOAD_BATCH_SIZE) {
    const batch = entries.slice(i, i + DOWNLOAD_BATCH_SIZE);
    const downloaded = await Promise.all(batch.map(async ({ path, storageId }) => {
      const url = urls.get(storageId);
      if (!url) throw new PreviewSyncError(`The stored file "${path}" is unavailable. Try syncing again.`);
      return { path, bytes: await downloadBinary(url, path) };
    }));
    for (const { path, bytes } of downloaded) {
      try { await write(path, bytes); }
      catch { throw new PreviewSyncError(`Couldn't write the file "${path}" to the preview.`); }
    }
  }
}
