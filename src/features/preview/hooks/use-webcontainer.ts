import { useCallback, useEffect, useRef, useState } from "react";
import { WebContainer, WebContainerProcess } from "@webcontainer/api";

import {
  buildFileTree,
  extractFileTreeSnapshot,
  computeFileTreeDiff,
  FileTreeSnapshot,
} from "@/features/preview/utils/file-tree";
import {
  computeDependencyFingerprint,
  getDependencyCacheEntry,
  hasUsableNodeModules,
  invalidateDependencyCache,
  markDependencyCacheValid,
} from "@/features/preview/utils/dependency-cache";
import { parseCommand } from "@/features/preview/utils/command-parser";
import { useFiles } from "@/features/projects/hooks/use-files";

import { Id } from "../../../../convex/_generated/dataModel";

// Singleton WebContainer instance
let webcontainerInstance: WebContainer | null = null;
let bootPromise: Promise<WebContainer> | null = null;
let activeContainerProjectId: string | null = null;

const getWebContainer = async (projectId: string): Promise<WebContainer> => {
  if (webcontainerInstance && activeContainerProjectId === projectId) {
    return webcontainerInstance;
  }

  if (webcontainerInstance && activeContainerProjectId !== projectId) {
    teardownWebContainer();
  }

  if (!bootPromise) bootPromise = WebContainer.boot({ coep: "credentialless" });

  webcontainerInstance = await bootPromise;
  activeContainerProjectId = projectId;
  return webcontainerInstance;
};

const teardownWebContainer = () => {
  if (webcontainerInstance) {
    try {
      webcontainerInstance.teardown();
    } catch {
      // Ignore teardown error if already torn down
    }
    webcontainerInstance = null;
  }
  bootPromise = null;
  activeContainerProjectId = null;
};

interface UseWebContainerProps {
  projectId: Id<"projects">;
  enabled: boolean;
  settings?: {
    installCommand?: string;
    devCommand?: string;
    envVariables?: Record<string, string>;
  };
}


class PreviewSyncError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PreviewSyncError";
  }
}

const hasFileSystemErrorCode = (error: unknown, code: string): boolean => {
  if (error && typeof error === "object" && "code" in error) {
    if (error.code === code) return true;
  }

  return error instanceof Error && new RegExp(`\\b${code}\\b`).test(error.message);
};

const getUserSafeSyncError = (error: unknown): string => {
  if (error instanceof PreviewSyncError) return error.message;
  return "Couldn't synchronize the latest project files to the preview.";
};

export const useWebContainer = ({
  projectId,
  enabled,
  settings,
}: UseWebContainerProps) => {
  const [status, setStatus] = useState<
    "idle" | "booting" | "installing" | "running" | "error"
  >("idle");
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [restartKey, setRestartKey] = useState(0);
  const [terminalOutput, setTerminalOutput] = useState("");
  const [isSyncing, setIsSyncing] = useState(false);
  const [syncError, setSyncError] = useState<string | null>(null);
  const [resyncTrigger, setResyncTrigger] = useState(0);

  const containerRef = useRef<WebContainer | null>(null);
  const hasStartedRef = useRef(false);
  const previousSnapshotRef = useRef<FileTreeSnapshot>({
    files: new Map(),
    directories: new Set(),
  });
  const syncQueueRef = useRef<Promise<void>>(Promise.resolve());
  const currentProjectIdRef = useRef<Id<"projects">>(projectId);
  const syncSequenceRef = useRef(0);
  const activeSyncCountRef = useRef(0);

  // References to active processes and streams
  const shellProcessRef = useRef<WebContainerProcess | null>(null);
  const shellInputWriterRef = useRef<WritableStreamDefaultWriter<string> | null>(null);
  const devProcessRef = useRef<WebContainerProcess | null>(null);
  const installProcessRef = useRef<WebContainerProcess | null>(null);

  // Clean reset when switching projects
  useEffect(() => {
    if (currentProjectIdRef.current !== projectId) {
      currentProjectIdRef.current = projectId;

      if (shellInputWriterRef.current) {
        shellInputWriterRef.current.releaseLock();
        shellInputWriterRef.current = null;
      }
      if (shellProcessRef.current) {
        shellProcessRef.current.kill();
        shellProcessRef.current = null;
      }
      if (devProcessRef.current) {
        devProcessRef.current.kill();
        devProcessRef.current = null;
      }
      if (installProcessRef.current) {
        installProcessRef.current.kill();
        installProcessRef.current = null;
      }

      teardownWebContainer();
      containerRef.current = null;
      hasStartedRef.current = false;
      previousSnapshotRef.current = { files: new Map(), directories: new Set() };
      syncQueueRef.current = Promise.resolve();
      syncSequenceRef.current += 1;
      activeSyncCountRef.current = 0;
      setStatus("idle");
      setPreviewUrl(null);
      setError(null);
      setTerminalOutput("");
      setIsSyncing(false);
      setSyncError(null);
    }
  }, [projectId]);

  // Terminal dimensions tracking
  const terminalDimensionsRef = useRef<{ cols: number; rows: number }>({
    cols: 80,
    rows: 24,
  });

  // Fetch files from Convex (auto-updates on changes)
  const files = useFiles(projectId);

  // Append data safely to terminal output
  const appendOutput = useCallback((data: string) => {
    setTerminalOutput((prev) => prev + data);
  }, []);

  // Send input data from xterm directly to interactive shell input stream
  const sendTerminalInput = useCallback((data: string) => {
    if (shellInputWriterRef.current) {
      shellInputWriterRef.current.write(data).catch(() => {
        // Handle writer closure or failure
      });
    }
  }, []);

  // Resize active shell process when terminal dimensions change
  const resizeTerminal = useCallback((dimensions: { cols: number; rows: number }) => {
    if (dimensions.cols <= 0 || dimensions.rows <= 0) return;

    const previous = terminalDimensionsRef.current;
    if (previous.cols === dimensions.cols && previous.rows === dimensions.rows) return;

    terminalDimensionsRef.current = dimensions;
    try {
      shellProcessRef.current?.resize(dimensions);
    } catch {
      // Ignore resize errors if process already exited
    }
  }, []);

  // Kill/Interrupt running foreground process or reset shell
  const interruptForegroundProcess = useCallback(() => {
    sendTerminalInput("\x03");
  }, [sendTerminalInput]);

  // Initial boot and mount
  useEffect(() => {
    if (!enabled || !files || files.length === 0 || hasStartedRef.current) {
      return;
    }

    hasStartedRef.current = true;
    let isMounted = true;

    const start = async () => {
      try {
        setStatus("booting");
        setError(null);
        setTerminalOutput("");

        const isReusingProjectContainer =
          webcontainerInstance !== null &&
          activeContainerProjectId === projectId;

        const container = await getWebContainer(projectId);
        if (!isMounted) return;
        containerRef.current = container;

        const fileTree = buildFileTree(files);
        await container.mount(fileTree);
        if (!isMounted) return;

        // Initialize snapshot of mounted files and directories to prevent redundant re-syncs
        previousSnapshotRef.current = extractFileTreeSnapshot(files);

        const unsubscribeServerReady = container.on("server-ready", (_port, url) => {
          if (!isMounted) return;
          setPreviewUrl(url);
          setStatus("running");
        });

        // 1. Run installation process unless valid cached dependencies exist
        const installCmd = settings?.installCommand?.trim() || "npm install";
        let installParsed;
        try {
          installParsed = parseCommand(installCmd);
        } catch (parseErr) {
          throw new Error(
            `Invalid install command configuration: ${parseErr instanceof Error ? parseErr.message : "Parse error"}`
          );
        }

        const dependencyFingerprint = computeDependencyFingerprint({
          projectId,
          files,
          installCommand: installCmd,
          envVariables: settings?.envVariables,
        });
        const cachedEntry = getDependencyCacheEntry(projectId);
        const canReuseCache =
          isReusingProjectContainer &&
          cachedEntry?.fingerprint === dependencyFingerprint &&
          (await hasUsableNodeModules(container));

        if (!isMounted) {
          unsubscribeServerReady();
          return;
        }

        if (canReuseCache) {
          appendOutput(
            `Using cached dependencies for ${installCmd} (unchanged manifest/lockfile)\n`,
          );
        } else {
          invalidateDependencyCache(projectId);
          setStatus("installing");

          const { executable: installBin, args: installArgs } = installParsed;
          appendOutput(`$ ${installCmd}\n`);

          const installProcess = await container.spawn(installBin, installArgs, {
            env: settings?.envVariables,
            terminal: terminalDimensionsRef.current,
          });
          if (!isMounted) {
            installProcess.kill();
            unsubscribeServerReady();
            return;
          }
          installProcessRef.current = installProcess;

          installProcess.output.pipeTo(
            new WritableStream({
              write(data) {
                if (isMounted) appendOutput(data);
              },
            }),
          ).catch(() => {});

          const installExitCode = await installProcess.exit;
          installProcessRef.current = null;
          if (!isMounted) {
            unsubscribeServerReady();
            return;
          }

          if (installExitCode !== 0) {
            invalidateDependencyCache(projectId);
            throw new Error(`${installCmd} failed with code ${installExitCode}`);
          }

          markDependencyCacheValid({
            projectId,
            fingerprint: dependencyFingerprint,
          });
        }

        // 2. Start development server process
        const devCmd = settings?.devCommand?.trim() || "npm run dev";
        let devParsed;
        try {
          devParsed = parseCommand(devCmd);
        } catch (parseErr) {
          throw new Error(
            `Invalid development command configuration: ${parseErr instanceof Error ? parseErr.message : "Parse error"}`
          );
        }

        const { executable: devBin, args: devArgs } = devParsed;
        appendOutput(`\n$ ${devCmd}\n`);

        const devProcess = await container.spawn(devBin, devArgs, {
          env: settings?.envVariables,
          terminal: terminalDimensionsRef.current,
        });
        if (!isMounted) {
          devProcess.kill();
          unsubscribeServerReady();
          return;
        }
        devProcessRef.current = devProcess;

        devProcess.output.pipeTo(
          new WritableStream({
            write(data) {
              if (isMounted) appendOutput(data);
            },
          }),
        ).catch(() => {});

        devProcess.exit.then((exitCode) => {
          devProcessRef.current = null;
          if (isMounted && exitCode !== 0) {
            appendOutput(`\nDev server exited with code ${exitCode}\n`);
          }
        }).catch(() => {});

        // 3. Spawn persistent interactive jsh shell
        appendOutput(`\nStarting interactive shell...\n`);
        const shellProcess = await container.spawn("jsh", {
          env: settings?.envVariables,
          terminal: terminalDimensionsRef.current,
        });
        if (!isMounted) {
          shellProcess.kill();
          return;
        }
        shellProcessRef.current = shellProcess;
        shellInputWriterRef.current = shellProcess.input.getWriter();

        shellProcess.output.pipeTo(
          new WritableStream({
            write(data) {
              if (isMounted) appendOutput(data);
            },
          }),
        ).catch(() => {});

        shellProcess.exit.then((code) => {
          if (shellProcessRef.current === shellProcess) {
            shellProcessRef.current = null;
            shellInputWriterRef.current = null;
          }
          if (isMounted) {
            appendOutput(`\n[Process completed - exit code ${code}]\n`);
          }
        }).catch(() => {});

      } catch (err) {
        if (!isMounted) return;
        setError(err instanceof Error ? err.message : "Unknown error");
        setStatus("error");
      }
    };

    start();

    return () => {
      isMounted = false;
      if (shellInputWriterRef.current) {
        shellInputWriterRef.current.releaseLock();
        shellInputWriterRef.current = null;
      }
      if (shellProcessRef.current) {
        shellProcessRef.current.kill();
        shellProcessRef.current = null;
      }
      if (devProcessRef.current) {
        devProcessRef.current.kill();
        devProcessRef.current = null;
      }
      if (installProcessRef.current) {
        installProcessRef.current.kill();
        installProcessRef.current = null;
      }
    };
  }, [
    projectId,
    enabled,
    files,
    restartKey,
    settings?.devCommand,
    settings?.installCommand,
    settings?.envVariables,
    appendOutput,
  ]);

  // Sync file changes through a sequential queue. Failed tasks are caught so
  // later updates can continue, and the snapshot advances only after all FS
  // operations for that update have completed successfully.
  useEffect(() => {
    const container = containerRef.current;
    if (!container || !files || status !== "running") return;

    let isEffectActive = true;
    const currentSyncSeq = ++syncSequenceRef.current;
    activeSyncCountRef.current += 1;
    setIsSyncing(true);

    syncQueueRef.current = syncQueueRef.current
      .then(async () => {
        if (!isEffectActive || containerRef.current !== container) return;

        const currentSnapshot = extractFileTreeSnapshot(files);
        const prevSnapshot = previousSnapshotRef.current;

        // The mounted snapshot is the baseline; no filesystem mutations are
        // needed on the first running pass.
        if (
          prevSnapshot.files.size === 0 &&
          prevSnapshot.directories.size === 0
        ) {
          previousSnapshotRef.current = currentSnapshot;
          if (currentSyncSeq >= syncSequenceRef.current) {
            setSyncError(null);
          }
          return;
        }

        const diff = computeFileTreeDiff(prevSnapshot, currentSnapshot);

        // Create directories before files. Recursive mkdir is idempotent for
        // existing directories; other failures mean the preview cannot sync.
        for (const dir of diff.directoriesToCreate) {
          try {
            await container.fs.mkdir(dir, { recursive: true });
          } catch {
            throw new PreviewSyncError(
              `Couldn't create the folder "${dir}" in the preview.`
            );
          }
        }

        // Missing paths can already have been removed by an earlier queued
        // update; ignore only ENOENT and surface every other deletion failure.
        for (const oldPath of diff.filesToDelete) {
          try {
            await container.fs.rm(oldPath, { recursive: true });
          } catch (removeError) {
            if (!hasFileSystemErrorCode(removeError, "ENOENT")) {
              throw new PreviewSyncError(
                `Couldn't remove the file "${oldPath}" from the preview.`
              );
            }
          }
        }

        for (const dirPath of diff.directoriesToDelete) {
          try {
            await container.fs.rm(dirPath, { recursive: true });
          } catch (removeError) {
            if (!hasFileSystemErrorCode(removeError, "ENOENT")) {
              throw new PreviewSyncError(
                `Couldn't remove the folder "${dirPath}" from the preview.`
              );
            }
          }
        }

        // Write sequentially and stop on the first failure. The unchanged
        // snapshot makes the failed change eligible for the next retry/update.
        for (const { path: filePath, content } of diff.filesToWrite) {
          const dir = filePath.includes("/")
            ? filePath.substring(0, filePath.lastIndexOf("/"))
            : null;

          if (dir) {
            try {
              await container.fs.mkdir(dir, { recursive: true });
            } catch {
              throw new PreviewSyncError(
                `Couldn't create the folder "${dir}" in the preview.`
              );
            }
          }

          try {
            await container.fs.writeFile(filePath, content);
          } catch {
            throw new PreviewSyncError(
              `Couldn't write the file "${filePath}" to the preview.`
            );
          }
        }

        if (isEffectActive) {
          // Do not advance on partial failure: future updates must retry every
          // change that was not confirmed as synchronized.
          previousSnapshotRef.current = currentSnapshot;
          if (currentSyncSeq >= syncSequenceRef.current) {
            setSyncError(null);
          }
        }
      })
      .catch((syncError) => {
        console.error("[WebContainer] File synchronization error:", syncError);
        if (isEffectActive && currentSyncSeq >= syncSequenceRef.current) {
          setSyncError(getUserSafeSyncError(syncError));
        }
      })
      .finally(() => {
        activeSyncCountRef.current = Math.max(0, activeSyncCountRef.current - 1);
        if (isEffectActive && activeSyncCountRef.current === 0) {
          setIsSyncing(false);
        }
      });

    return () => {
      isEffectActive = false;
    };
  }, [files, status, resyncTrigger]);

  // Reset when disabled
  useEffect(() => {
    if (!enabled) {
      if (shellInputWriterRef.current) {
        shellInputWriterRef.current.releaseLock();
        shellInputWriterRef.current = null;
      }
      if (shellProcessRef.current) {
        shellProcessRef.current.kill();
        shellProcessRef.current = null;
      }
      if (devProcessRef.current) {
        devProcessRef.current.kill();
        devProcessRef.current = null;
      }
      if (installProcessRef.current) {
        installProcessRef.current.kill();
        installProcessRef.current = null;
      }
      hasStartedRef.current = false;
      previousSnapshotRef.current = { files: new Map(), directories: new Set() };
      syncQueueRef.current = Promise.resolve();
      syncSequenceRef.current += 1;
      activeSyncCountRef.current = 0;
      setIsSyncing(false);
      setSyncError(null);
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setStatus("idle");
      setPreviewUrl(null);
      setError(null);
    }
  }, [enabled]);

  // Restart the WebContainer processes, preserving the container for dependency reuse
  // unless recovering from an error state.
  const restart = useCallback(() => {
    if (shellInputWriterRef.current) {
      shellInputWriterRef.current.releaseLock();
      shellInputWriterRef.current = null;
    }
    if (shellProcessRef.current) {
      shellProcessRef.current.kill();
      shellProcessRef.current = null;
    }
    if (devProcessRef.current) {
      devProcessRef.current.kill();
      devProcessRef.current = null;
    }
    if (installProcessRef.current) {
      installProcessRef.current.kill();
      installProcessRef.current = null;
    }

    if (status === "error") {
      invalidateDependencyCache(projectId);
      teardownWebContainer();
      containerRef.current = null;
    }

    hasStartedRef.current = false;
    previousSnapshotRef.current = { files: new Map(), directories: new Set() };
    syncQueueRef.current = Promise.resolve();
    syncSequenceRef.current += 1;
    activeSyncCountRef.current = 0;
    setStatus("idle");
    setPreviewUrl(null);
    setError(null);
    setIsSyncing(false);
    setSyncError(null);
    setRestartKey((k) => k + 1);
  }, [projectId, status]);

  const resync = useCallback(() => {
    setResyncTrigger((prev) => prev + 1);
  }, []);

  const isStale = Boolean(syncError || (isSyncing && status === "running"));

  return {
    status,
    previewUrl,
    error,
    restart,
    isSyncing,
    syncError,
    isStale,
    resync,
    terminalOutput,
    sendTerminalInput,
    resizeTerminal,
    interruptForegroundProcess,
  };
};
