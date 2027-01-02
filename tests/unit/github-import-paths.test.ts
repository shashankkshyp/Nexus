import { describe, expect, it } from "vitest";
import { getGitHubImportSelection } from "@/features/projects/inngest/github-import-paths";

const tree = [
  { path: "src", type: "tree" },
  { path: "src/components", type: "tree" },
  { path: "src/components/ui", type: "tree" },
  { path: "src/components/Button.tsx", type: "blob", sha: "sha-button" },
  { path: "src/components/ui/Dialog.tsx", type: "blob", sha: "sha-dialog" },
  { path: "src/utils", type: "tree" },
  { path: "src/utils/helper.ts", type: "blob", sha: "sha-helper" },
  { path: "README.md", type: "blob", sha: "sha-readme" },
  { path: "src/components-old/Other.tsx", type: "blob", sha: "sha-other" },
];

describe("getGitHubImportSelection", () => {
  it("imports the entire repository when root is selected", () => {
    const result = getGitHubImportSelection(tree);

    expect(result.files.map((file) => file.path)).toContain("README.md");
    expect(result.files).toHaveLength(5);
  });

  it("imports only the selected nested directory", () => {
    const result = getGitHubImportSelection(tree, "src/components");

    expect(result.files.map((file) => file.path)).toEqual([
      "Button.tsx",
      "ui/Dialog.tsx",
    ]);
    expect(result.folders.map((folder) => folder.path)).toEqual(["ui"]);
  });

  it("does not include similarly prefixed sibling directories", () => {
    const result = getGitHubImportSelection(tree, "src/components");

    expect(result.files.some((file) => file.path.includes("Other"))).toBe(false);
  });

  it("rejects a directory that does not exist", () => {
    expect(() =>
      getGitHubImportSelection(tree, "src/missing"),
    ).toThrow("no longer exists");
  });

  it("rejects an empty directory", () => {
    const emptyTree = [{ path: "empty", type: "tree" }];

    expect(() =>
      getGitHubImportSelection(emptyTree, "empty"),
    ).toThrow("empty");
  });

  it("rejects unsafe directory paths", () => {
    for (const path of [
      ".",
      "../src",
      "src/.",
      "/src",
      "src/",
      "src//components",
      "src\\components",
    ]) {
      expect(() => getGitHubImportSelection(tree, path)).toThrow(
        "Invalid directory selection",
      );
    }
  });

  it("rejects a file path instead of a directory", () => {
    expect(() =>
      getGitHubImportSelection(tree, "README.md"),
    ).toThrow("no longer exists");
  });
});
