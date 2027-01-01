import { describe, expect, it, vi } from "vitest";
import type { Doc, Id } from "../../convex/_generated/dataModel";
import { computeFileTreeDiff, extractFileTreeSnapshot } from "@/features/preview/utils/file-tree";
import { writeBinaryFiles } from "@/features/preview/utils/binary-files";

const folder = { _id: "folder", name: "assets", type: "folder" } as Doc<"files">;
const file = { _id: "file", name: "image.png", type: "file", parentId: folder._id,
  storageId: "storage1" as Id<"_storage">, storageUrl: "https://example.com/image" } as Doc<"files"> & { storageUrl: string };

describe("binary preview files", () => {
  it("tracks nested binary renames, replacements and text transitions", () => {
    const initial = extractFileTreeSnapshot([folder, file]);
    const renamed = extractFileTreeSnapshot([folder, { ...file, name: "new.png" }]);
    const diff = computeFileTreeDiff(initial, renamed);
    expect(diff.filesToDelete).toEqual(["assets/image.png"]);
    expect(diff.binaryFilesToWrite).toEqual([{ path: "assets/new.png", storageId: "storage1" }]);
    const text = extractFileTreeSnapshot([folder, { ...file, storageId: undefined, content: "text" }]);
    const replacement = computeFileTreeDiff(initial, text);
    expect(replacement.filesToDelete).toEqual([]);
    expect(replacement.filesToWrite).toEqual([{ path: "assets/image.png", content: "text" }]);
    const changed = extractFileTreeSnapshot([folder, { ...file, storageId: "storage2" as Id<"_storage"> }]);
    expect(computeFileTreeDiff(initial, changed).binaryFilesToWrite).toHaveLength(1);
  });

  it("reports missing and failed downloads without writing text", async () => {
    const write = vi.fn();
    const entries = [{ path: "assets/image.png", storageId: file.storageId! }];
    await expect(writeBinaryFiles(entries, [{ ...file, storageUrl: null }], write)).rejects.toThrow("unavailable");
    const fetchMock = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("offline"));
    try {
      await expect(writeBinaryFiles(entries, [file], write)).rejects.toThrow("Couldn't download");
      expect(write).not.toHaveBeenCalled();
    } finally { fetchMock.mockRestore(); }
  });

  it("rejects oversized downloads before reading the body", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response("x", { headers: { "content-length": String(65 * 1024 * 1024) } }),
    );
    try {
      await expect(writeBinaryFiles([{ path: "image.png", storageId: file.storageId! }], [file], vi.fn()))
        .rejects.toThrow("64 MB");
    } finally { fetchMock.mockRestore(); }
  });
});
