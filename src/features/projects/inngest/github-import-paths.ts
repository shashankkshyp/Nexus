export interface GitHubTreeEntry {
  path?: string;
  type?: string;
  sha?: string;
}

export interface GitHubImportSelection {
  folders: Array<GitHubTreeEntry & { path: string }>;
  files: Array<GitHubTreeEntry & { path: string; sha: string }>;
}

export function getGitHubImportSelection(
  tree: readonly GitHubTreeEntry[],
  selectedPath?: string,
): GitHubImportSelection {
  // No selected path means import the entire repository.
  if (selectedPath === undefined || selectedPath === "") {
    return {
      folders: tree
        .filter(
          (item): item is GitHubTreeEntry & { path: string } =>
            item.type === "tree" && Boolean(item.path),
        )
        .map((item) => ({ ...item, path: item.path! })),
      files: tree
        .filter(
          (item): item is GitHubTreeEntry & { path: string; sha: string } =>
            item.type === "blob" && Boolean(item.path) && Boolean(item.sha),
        )
        .map((item) => ({ ...item, path: item.path!, sha: item.sha! })),
    };
  }

  const segments = selectedPath.split("/");

  if (
    selectedPath.startsWith("/") ||
    selectedPath.endsWith("/") ||
    selectedPath.includes("\\") ||
    segments.some((segment) => !segment || segment === "." || segment === "..")
  ) {
    throw new Error("Invalid directory selection.");
  }

  const selectedDirectory = tree.find(
    (item) => item.type === "tree" && item.path === selectedPath,
  );

  if (!selectedDirectory) {
    throw new Error(
      "The selected directory no longer exists in this repository. Please preview the repository again.",
    );
  }

  const prefix = `${selectedPath}/`;

  const folders = tree
    .filter(
      (item) =>
        item.type === "tree" &&
        item.path?.startsWith(prefix),
    )
    .map((item) => ({
      ...item,
      path: item.path!.slice(prefix.length),
    }));

  const files = tree
    .filter(
      (item) =>
        item.type === "blob" &&
        item.path?.startsWith(prefix) &&
        Boolean(item.sha),
    )
    .map((item) => ({
      ...item,
      path: item.path!.slice(prefix.length),
      sha: item.sha!,
    }));

  if (files.length === 0) {
    throw new Error(
      "The selected directory is empty or contains no importable files.",
    );
  }

  return { folders, files };
}
