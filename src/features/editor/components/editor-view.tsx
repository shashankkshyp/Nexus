import Image from "next/image";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangleIcon, CheckIcon, MapIcon, RefreshCwIcon, SaveIcon, UsersIcon, WrapTextIcon } from "lucide-react";

import { useFile, useUpdateFile } from "@/features/projects/hooks/use-files";

import { CodeEditor, type CursorPosition } from "./code-editor";
import { useEditor } from "../hooks/use-editor";
import { useEditorPreferences } from "../hooks/use-editor-preferences";
import { useProjectPresence } from "../hooks/use-presence";
import {
  getLanguageName,
  hasLanguageGrammar,
} from "../extensions/language-extension";
import { countPresentUsers } from "../extensions/remote-cursors";
import { TopNavigation } from "./top-navigation";
import { FileBreadcrumbs } from "./file-breadcrumbs";
import { Id } from "../../../../convex/_generated/dataModel";
import { Button } from "@/components/ui/button";
import type { SelectedCodeContext } from "../extensions/selection-tooltip";
import { hasConflictMarkers } from "../utils/three-way-merge";

const DEBOUNCE_MS = 1500;

export const EditorView = ({
  projectId,
  conversationId,
  onSelectedCode,
}: {
  projectId: Id<"projects">;
  conversationId?: Id<"conversations">;
  onSelectedCode?: (context: SelectedCodeContext) => void;
}) => {
  const {
    openTabs,
    activeTabId,
    getTabData,
    updateBuffer,
    markSavingStart,
    markSavingSuccess,
    markSavingError,
    markSavingConflict,
    handleRemoteUpdate,
    resolveConflictKeepLocal,
    resolveConflictAcceptRemote,
    resolveConflictMerge,
    hasDirtyTabs,
  } = useEditor(projectId);

  const { statuses, ownsFile, notifySaved } = useCrossTabEditing(projectId, openTabs);

  const {
    lineWrapping,
    minimapEnabled,
    toggleLineWrapping,
    toggleMinimap,
  } = useEditorPreferences();

  const activeFile = useFile(activeTabId);
  const updateFile = useUpdateFile();
  const [cursorPosition, setCursorPosition] = useState<CursorPosition>({ line: 1, column: 1 });
  const [cursorTabId, setCursorTabId] = useState(activeTabId);
  const autosaveTimersRef = useRef<Map<Id<"files">, NodeJS.Timeout>>(new Map());

  // Reset cursor position to Line 1, Column 1 when switching active tabs.
  // Adjusting during render avoids an extra post-commit render pass.
  if (cursorTabId !== activeTabId) {
    setCursorTabId(activeTabId);
    setCursorPosition({ line: 1, column: 1 });
  }

  // Cleanup all pending autosave timers on unmount or project change
  useEffect(() => {
    activeProjectRef.current = projectId;
    const timers = autosaveTimersRef.current;
    return () => {
      activeProjectRef.current = null;
      timers.forEach((timer) => clearTimeout(timer));
      timers.clear();
    };
  }, [projectId]);

  // Browser navigation and close protection (beforeunload)
  useEffect(() => {
    const handleBeforeUnload = (e: BeforeUnloadEvent) => {
      if (hasDirtyTabs()) {
        e.preventDefault();
        // Standard modern browser convention: setting returnValue triggers confirmation dialog
        e.returnValue = "";
      }
    };

    window.addEventListener("beforeunload", handleBeforeUnload);
    return () => {
      window.removeEventListener("beforeunload", handleBeforeUnload);
    };
  }, [hasDirtyTabs]);

  // Synchronize remote Convex updates with local editor store
  useEffect(() => {
    if (activeFile && !activeFile.storageId && activeFile.content !== undefined) {
      handleRemoteUpdate(
        activeFile._id,
        activeFile.content,
        activeFile.updatedAt
      );
    }
  }, [activeFile, handleRemoteUpdate]);

  const activeTabData = activeTabId ? getTabData(activeTabId) : undefined;
  const isDirty = activeTabData?.isDirty ?? false;
  const isSaving = activeTabData?.isSaving ?? false;
  const saveError = activeTabData?.saveError ?? null;
  const hasConflict = activeTabData?.hasConflict ?? false;
  const mergeConflictCount = activeTabData?.mergeConflictCount ?? 0;

  const {
    projectCollaborators,
    fileCollaborators,
    hasOverlappingEdit,
    isOffline,
  } = useProjectPresence({
    projectId,
    fileId: activeTabId,
    cursor: cursorPosition,
    isEditing: isDirty,
  });

  const languageName =
    activeFile && !activeFile.storageId
      ? getLanguageName(activeFile.name)
      : null;
  const isLanguageFallback =
    activeFile && !activeFile.storageId
      ? !hasLanguageGrammar(activeFile.name)
      : false;
  const saveStatus = hasConflict
    ? "Conflict"
    : isSaving
      ? "Saving"
      : saveError
        ? "Save failed"
        : isDirty
          ? "Unsaved"
          : activeFile
            ? "Saved"
            : null;
  const saveStatusClass = hasConflict
    ? "text-amber-500"
    : isSaving
      ? "text-blue-500"
      : saveError
        ? "text-red-500"
        : isDirty
          ? "text-amber-500"
          : "text-emerald-500";

  // Immediate save implementation (used by debounce and manual shortcut Ctrl+S / Cmd+S)
  const performSave: (fileId: Id<"files">) => Promise<void> = useCallback(
    async function saveFile(fileId: Id<"files">): Promise<void> {
      const existingTimer = autosaveTimersRef.current.get(fileId);
      if (existingTimer) {
        clearTimeout(existingTimer);
        autosaveTimersRef.current.delete(fileId);
      }

      const tab = getTabData(fileId);
      if (!ownsFile(fileId) || !tab || tab.isSaving) return;
      const expectedContent = tab.savedContent;
      const contentToSave = markSavingStart(fileId);
      if (contentToSave === null) return;

      try {
        const result = await updateFile({ id: fileId, content: contentToSave, expectedContent });
        if (result?.status === "conflict") {
          markSavingConflict(fileId, result.content, result.updatedAt);
          return;
        }
        const updatedAt = result?.updatedAt ?? Date.now();
        markSavingSuccess(fileId, contentToSave, updatedAt);
        notifySaved({ fileId, content: contentToSave, updatedAt });
        const latest = getTabData(fileId);
        if (activeProjectRef.current === projectId && latest?.isDirty && !latest.hasConflict &&
            !autosaveTimersRef.current.has(fileId)) {
          autosaveTimersRef.current.set(fileId, setTimeout(() => void saveFile(fileId), DEBOUNCE_MS));
        }
      } catch (err: unknown) {
        const errorMsg =
          err instanceof Error ? err.message : "Failed to save file";
        markSavingError(fileId, errorMsg);
      }
    },
    [projectId, ownsFile, getTabData, markSavingStart, markSavingSuccess, markSavingError, markSavingConflict, notifySaved, updateFile]
  );

  const previousStatuses = useRef(new Map<Id<"files">, string>());
  useEffect(() => {
    for (const [id, status] of statuses) {
      if ((status === "owned" || status === "unavailable") && previousStatuses.current.get(id) !== status &&
          getTabData(id)?.isDirty && !getTabData(id)?.hasConflict) void performSave(id);
    }
    previousStatuses.current = new Map(statuses);
  }, [statuses, getTabData, performSave]);

  const handleManualSave = useCallback(() => {
    if (activeTabId) {
      performSave(activeTabId);
    }
  }, [activeTabId, performSave]);

  const handleMergeAndSave = useCallback(() => {
    if (!activeTabId) return;
    // Apply the three-way merge, then persist it through the normal save path.
    // Overlapping edits keep their conflict markers and are not auto-saved here.
    if (resolveConflictMerge(activeTabId)) {
      performSave(activeTabId);
    }
  }, [activeTabId, resolveConflictMerge, performSave]);

  const handleBufferChange = useCallback(
    (newContent: string) => {
      if (!activeTabId) return;

      const fileId = activeTabId;
      updateBuffer(fileId, newContent);

      const existingTimer = autosaveTimersRef.current.get(fileId);
      if (existingTimer) {
        clearTimeout(existingTimer);
        autosaveTimersRef.current.delete(fileId);
      }

      // Never autosave unresolved conflict markers onto the remote version;
      // the user must edit the markers out and save explicitly.
      if (hasConflictMarkers(newContent)) {
        return;
      }

      const timer = setTimeout(() => {
        autosaveTimersRef.current.delete(fileId);
        performSave(fileId);
      }, DEBOUNCE_MS);

      autosaveTimersRef.current.set(fileId, timer);
    },
    [activeTabId, updateBuffer, performSave]
  );

  const isActiveFileBinary = activeFile && activeFile.storageId;
  const isActiveFileText = activeFile && !activeFile.storageId;

  // Initial content for editor: local dirty/clean buffer if present, otherwise remote activeFile content
  const editorValue =
    activeTabData?.buffer !== undefined
      ? activeTabData.buffer
      : (activeFile?.content ?? "");

  const { wordCount, characterCount } = useMemo(() => {
    const trimmedValue = editorValue.trim();

    return {
      wordCount: trimmedValue ? trimmedValue.split(/\s+/u).length : 0,
      characterCount: Array.from(editorValue).length,
    };
  }, [editorValue]);

  return (
    <div className="h-full flex flex-col">
      <div className="flex items-center">
        <TopNavigation projectId={projectId} />
      </div>
      <div className="flex items-center justify-between border-b px-2 py-0.5 text-xs text-muted-foreground bg-muted/20">
        <div className="flex min-w-0 items-center gap-3">
          {activeTabId && <FileBreadcrumbs projectId={projectId} />}
          {languageName && saveStatus && (
            <div
              role="status"
              aria-live="polite"
              aria-atomic="true"
              data-testid="editor-language-save-status"
              title={saveError ?? undefined}
              className="flex shrink-0 items-center gap-1.5"
            >
              <span>{languageName}</span>
              {isLanguageFallback && (
                <span
                  className="text-xs text-muted-foreground/80"
                  title="No syntax highlighting grammar is registered for this file extension; using plain text fallback."
                  data-testid="editor-language-fallback"
                >
                  (no syntax grammar)
                </span>
              )}
              <span aria-hidden="true">·</span>
              <span className={saveStatusClass}>
                {saveStatus === "Saved" && <CheckIcon className="mr-1 inline size-3" />}
                {saveStatus === "Saving" && <RefreshCwIcon className="mr-1 inline size-3 animate-spin" />}
                {saveStatus === "Conflict" && <AlertTriangleIcon className="mr-1 inline size-3" />}
                {saveStatus === "Saving"
                  ? "Saving..."
                  : saveError
                    ? `Save failed: ${saveError}`
                    : saveStatus}
              </span>
            </div>
          )}
        </div>
        <div className="flex items-center gap-2 pr-2">
          {(isOffline || projectCollaborators.length > 0) && (
            <div
              role="status"
              aria-live="polite"
              data-testid="editor-presence-status"
              className="flex items-center gap-1.5 text-xs"
            >
              {isOffline ? (
                <span className="text-muted-foreground">Presence offline</span>
              ) : (
                <>
                  <span className="flex items-center gap-1 text-muted-foreground">
                    <UsersIcon className="size-3" />
                    <span>
                      {fileCollaborators.length > 0
                        ? `${countPresentUsers(fileCollaborators)} on file`
                        : `${countPresentUsers(projectCollaborators)} active`}
                    </span>
                  </span>
                  {hasOverlappingEdit && (
                    <span
                      className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[11px] font-medium text-amber-500"
                      title="Another active tab or collaborator is editing this file"
                    >
                      Concurrent edit
                    </span>
                  )}
                </>
              )}
            </div>
          )}
          <Button
            variant="ghost"
            size="xs"
            onClick={toggleMinimap}
            aria-label="Minimap"
            aria-pressed={minimapEnabled}
            title={minimapEnabled ? "Disable minimap" : "Enable minimap"}
            className={`h-5 px-1.5 text-xs transition-colors ${
              minimapEnabled
                ? "bg-accent text-accent-foreground hover:bg-accent/80"
                : "text-muted-foreground hover:text-foreground"
            }`}
          >
            <MapIcon className="size-3" />
            <span>Minimap</span>
          </Button>
          <Button
            variant="ghost"
            size="xs"
            onClick={toggleLineWrapping}
            aria-label="Line wrapping"
            aria-pressed={lineWrapping}
            title={lineWrapping ? "Disable line wrapping" : "Enable line wrapping"}
            className={`h-5 px-1.5 text-xs transition-colors ${
              lineWrapping
                ? "bg-accent text-accent-foreground hover:bg-accent/80"
                : "text-muted-foreground hover:text-foreground"
            }`}
          >
            <WrapTextIcon className="size-3" />
            <span>Wrap</span>
          </Button>
          <Button
            variant="ghost"
            size="xs"
            onClick={handleManualSave}
            disabled={!activeTabId || !isDirty || isSaving || !canEdit}
            aria-label="Save file"
            title="Save file (Ctrl+S / Cmd+S)"
            className="h-5 px-1.5 text-xs text-muted-foreground hover:text-foreground"
          >
            <SaveIcon className="size-3" />
            <span>Save</span>
          </Button>
          {isActiveFileText && (
            <>
              <span className="text-muted-foreground select-none" data-testid="editor-document-count">
                Words: {wordCount} · Characters: {characterCount}
              </span>
              <span className="text-muted-foreground select-none" data-testid="editor-cursor-position">
                Ln {cursorPosition.line}, Col {cursorPosition.column}
              </span>
            </>
          )}
        </div>
      </div>

      {activeTabId && leaseStatus === "other" && (
        <div role="status" className="border-b px-4 py-2 text-xs text-muted-foreground">
          This file is being edited in another browser tab. Close that editor to edit here.
        </div>
      )}
      {activeTabId && leaseStatus === "unavailable" && (
        <div role="status" className="border-b px-4 py-2 text-xs text-muted-foreground">
          Browser coordination is unavailable. Saves will check for concurrent changes.
        </div>
      )}

      {/* Conflict Resolution Banner */}
      {hasConflict && activeTabId && (
        <div className="bg-amber-500/10 border-b border-amber-500/20 px-4 py-2 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <AlertTriangleIcon className="size-4 text-amber-500 shrink-0" />
            <p className="text-xs text-amber-200">
              <strong className="font-semibold">Conflict Detected:</strong> This file was modified externally (e.g., by the background AI agent). Your local changes have been preserved.{" "}
              {mergeConflictCount === 0
                ? "Non-overlapping changes can be merged automatically."
                : `${mergeConflictCount} overlapping change(s) need manual resolution.`}
            </p>
          </div>
          <div className="flex items-center gap-2">
            <button
              onClick={handleMergeAndSave}
              className="px-2.5 py-1 text-xs font-medium rounded bg-emerald-500/20 hover:bg-emerald-500/30 text-emerald-300 transition-colors"
            >
              {mergeConflictCount === 0 ? "Merge changes" : "Resolve overlapping changes"}
            </button>
            <button
              onClick={() => resolveConflictAcceptRemote(activeTabId)}
              className="px-2.5 py-1 text-xs font-medium rounded bg-amber-500/20 hover:bg-amber-500/30 text-amber-300 transition-colors"
            >
              Accept external changes
            </button>
            <button
              disabled={!canEdit}
              onClick={() => {
                resolveConflictKeepLocal(activeTabId);
                performSave(activeTabId);
              }}
              className="px-2.5 py-1 text-xs font-medium rounded bg-primary hover:bg-primary/90 text-primary-foreground flex items-center gap-1 transition-colors"
            >
              <SaveIcon className="size-3" /> Keep my changes & save
            </button>
          </div>
        </div>
      )}

      <div className="flex-1 min-h-0 bg-background">
        {!activeFile && (
          <div className="size-full flex items-center justify-center">
            <Image
              src="/logo-alt.svg"
              alt="Nexus"
              width={50}
              height={50}
              className="opacity-25"
            />
          </div>
        )}
        {isActiveFileText && (
          <CodeEditor
            key={activeFile._id}
            projectId={projectId}
            fileId={activeFile._id}
            fileName={activeFile.name}
            initialValue={editorValue}
            lineWrapping={lineWrapping}
            minimapEnabled={minimapEnabled}
            remoteCursors={fileCollaborators}
            onChange={handleBufferChange}
            onSave={handleManualSave}
            conversationId={conversationId}
            onSelectedCode={onSelectedCode}
            onCursorPositionChange={setCursorPosition}
          />
        )}
        {isActiveFileBinary && (
          <div className="size-full flex items-center justify-center">
            <div className="flex flex-col items-center gap-2.5 max-w-md text-center">
              <AlertTriangleIcon className="size-10 text-yellow-500" />
              <p className="text-sm">
                The file is not displayed in the text editor because it is either binary or uses an unsupported text encoding.
              </p>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
