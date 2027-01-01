import type { Doc } from "../../../../convex/_generated/dataModel";

type FileDoc = Doc<"files">;

export const MAX_CACHED_PROJECTS = 5;

const DEPENDENCY_MANIFEST_NAMES = new Set([
  "package.json",
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lockb",
  "bun.lock",
  ".npmrc",
  ".yarnrc",
  ".yarnrc.yml",
  ".nvmrc",
  ".node-version",
]);

export interface DependencyCacheEntry {
  projectId: string;
  fingerprint: string;
  updatedAt: number;
}

const cacheEntries = new Map<string, DependencyCacheEntry>();

/**
 * Deterministic 64-bit FNV-1a style hash encoded as hex for synchronous
 * manifest/lockfile fingerprinting in both browser and test environments.
 */
const hashString = (input: string): string => {
  let h1 = 0x811c9dc5;
  let h2 = 0x811c9dc5;

  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= code + (i & 0xff);
    h2 = Math.imul(h2, 0x01000193);
  }

  return `${(h1 >>> 0).toString(16).padStart(8, "0")}${(h2 >>> 0).toString(16).padStart(8, "0")}`;
};

export const computeDependencyFingerprint = ({
  projectId,
  files,
  installCommand,
  envVariables,
}: {
  projectId: string;
  files: FileDoc[];
  installCommand?: string;
  envVariables?: Record<string, string>;
}): string => {
  const normalizedInstallCmd = installCommand?.trim() || "npm install";
  const sortedEnv = Object.entries(envVariables ?? {}).sort(([a], [b]) =>
    a.localeCompare(b),
  );

  const manifestFiles = files
    .filter(
      (file) =>
        file.type === "file" &&
        !file.storageId &&
        file.content !== undefined &&
        DEPENDENCY_MANIFEST_NAMES.has(file.name),
    )
    .map((file) => ({
      id: file._id,
      parentId: file.parentId ?? "",
      name: file.name,
      content: file.content ?? "",
    }))
    .sort((a, b) =>
      `${a.parentId}/${a.name}/${a.id}`.localeCompare(
        `${b.parentId}/${b.name}/${b.id}`,
      ),
    );

  const payload = JSON.stringify({
    projectId,
    installCommand: normalizedInstallCmd,
    env: sortedEnv,
    manifests: manifestFiles,
  });

  return hashString(payload);
};

export const getDependencyCacheEntry = (
  projectId: string,
): DependencyCacheEntry | undefined => {
  return cacheEntries.get(projectId);
};

export const markDependencyCacheValid = ({
  projectId,
  fingerprint,
}: {
  projectId: string;
  fingerprint: string;
}): void => {
  // Refresh LRU order by deleting before re-inserting
  cacheEntries.delete(projectId);
  cacheEntries.set(projectId, {
    projectId,
    fingerprint,
    updatedAt: Date.now(),
  });

  while (cacheEntries.size > MAX_CACHED_PROJECTS) {
    const oldestKey = cacheEntries.keys().next().value;
    if (oldestKey === undefined) break;
    cacheEntries.delete(oldestKey);
  }
};

export const invalidateDependencyCache = (projectId?: string): void => {
  if (projectId) {
    cacheEntries.delete(projectId);
  } else {
    cacheEntries.clear();
  }
};

export const hasUsableNodeModules = async (container: {
  fs?: { readdir?: (path: string) => Promise<string[]> };
}): Promise<boolean> => {
  if (typeof container.fs?.readdir !== "function") {
    return true;
  }

  try {
    const entries = await container.fs.readdir("node_modules");
    return Array.isArray(entries) && entries.length > 0;
  } catch {
    return false;
  }
};
