import { create } from "zustand";

import { Id } from "../../../../convex/_generated/dataModel";
import { hasConflictMarkers, threeWayMerge } from "../utils/three-way-merge";

export interface TabData {
  buffer: string;
  savedContent: string;
  savedUpdatedAt?: number;
  isDirty: boolean;
  isSaving: boolean;
  saveError: string | null;
  remoteContent: string | null;
  remoteUpdatedAt?: number;
  hasConflict: boolean;
  /** Three-way merge of local buffer vs remote content using savedContent as base. */
  mergedContent: string | null;
  /** Number of overlapping regions that could not be auto-merged. */
  mergeConflictCount: number;
  /**
   * True once a three-way merge has been applied to the buffer. When the merge
   * left unresolved markers, the conflict stays until the user removes them and
   * saves; this flag lets that save clear the conflict while an unrelated
   * conflict that arrived mid-save is still preserved.
   */
  mergeApplied?: boolean;
}

interface TabState {
  openTabs: Id<"files">[];
  activeTabId: Id<"files"> | null;
  previewTabId: Id<"files"> | null;
  tabData: Map<Id<"files">, TabData>;
}

const defaultTabState: TabState = {
  openTabs: [],
  activeTabId: null,
  previewTabId: null,
  tabData: new Map(),
};

interface EditorStore {
  tabs: Map<Id<"projects">, TabState>;
  getTabState: (projectId: Id<"projects">) => TabState;
  getTabData: (projectId: Id<"projects">, fileId: Id<"files">) => TabData | undefined;
  isFileDirty: (projectId: Id<"projects">, fileId: Id<"files">) => boolean;
  hasDirtyTabs: (projectId?: Id<"projects">) => boolean;

  openFile: (
    projectId: Id<"projects">,
    fileId: Id<"files">,
    options: { pinned: boolean; initialContent?: string; updatedAt?: number }
  ) => void;
  closeTab: (projectId: Id<"projects">, fileId: Id<"files">) => void;
  closeAllTabs: (projectId: Id<"projects">) => void;
  setActiveTab: (projectId: Id<"projects">, fileId: Id<"files">) => void;
  reorderTabs: (
    projectId: Id<"projects">,
    fileId: Id<"files">,
    targetFileId: Id<"files">,
    position: "before" | "after"
  ) => void;

  initFileContent: (
    projectId: Id<"projects">,
    fileId: Id<"files">,
    content: string,
    updatedAt?: number
  ) => void;
  updateBuffer: (
    projectId: Id<"projects">,
    fileId: Id<"files">,
    content: string
  ) => void;
  markSavingStart: (
    projectId: Id<"projects">,
    fileId: Id<"files">
  ) => string | null;
  markSavingSuccess: (
    projectId: Id<"projects">,
    fileId: Id<"files">,
    savedContent: string,
    updatedAt?: number
  ) => void;
  markSavingError: (
    projectId: Id<"projects">,
    fileId: Id<"files">,
    error: string
  ) => void;
  markSavingConflict: (projectId: Id<"projects">, fileId: Id<"files">, content: string, updatedAt: number) => void;
  handleRemoteUpdate: (
    projectId: Id<"projects">,
    fileId: Id<"files">,
    remoteContent: string,
    remoteUpdatedAt?: number
  ) => { action: "updated" | "conflict" | "ignored" };
  resolveConflictKeepLocal: (
    projectId: Id<"projects">,
    fileId: Id<"files">
  ) => void;
  resolveConflictAcceptRemote: (
    projectId: Id<"projects">,
    fileId: Id<"files">
  ) => void;
  resolveConflictMerge: (
    projectId: Id<"projects">,
    fileId: Id<"files">
  ) => boolean;
}

export const useEditorStore = create<EditorStore>()((set, get) => ({
  tabs: new Map(),

  getTabState: (projectId) => {
    return get().tabs.get(projectId) ?? defaultTabState;
  },

  getTabData: (projectId, fileId) => {
    const tabState = get().tabs.get(projectId);
    return tabState?.tabData.get(fileId);
  },

  isFileDirty: (projectId, fileId) => {
    const tabData = get().getTabData(projectId, fileId);
    return tabData?.isDirty ?? false;
  },

  hasDirtyTabs: (projectId) => {
    const { tabs } = get();
    if (projectId) {
      const state = tabs.get(projectId);
      if (!state) return false;
      for (const tabId of state.openTabs) {
        if (state.tabData.get(tabId)?.isDirty) return true;
      }
      return false;
    }
    for (const [, state] of tabs) {
      for (const tabId of state.openTabs) {
        if (state.tabData.get(tabId)?.isDirty) return true;
      }
    }
    return false;
  },

  openFile: (projectId, fileId, { pinned, initialContent, updatedAt }) => {
    const tabs = new Map(get().tabs);
    const state = tabs.get(projectId) ?? defaultTabState;
    const { openTabs, previewTabId, tabData } = state;
    const newTabData = new Map(tabData);
    const isOpen = openTabs.includes(fileId);

    if (!newTabData.has(fileId) && initialContent !== undefined) {
      newTabData.set(fileId, {
        buffer: initialContent,
        savedContent: initialContent,
        savedUpdatedAt: updatedAt,
        isDirty: false,
        isSaving: false,
        saveError: null,
        remoteContent: null,
        remoteUpdatedAt: undefined,
        hasConflict: false,
        mergedContent: null,
        mergeConflictCount: 0,
      });
    }

    // Case 1: Opening as preview - replace existing preview or add new
    if (!isOpen && !pinned) {
      const newTabs = previewTabId
        ? openTabs.map((id) => (id === previewTabId ? fileId : id))
        : [...openTabs, fileId];

      if (previewTabId && previewTabId !== fileId) {
        const prevData = newTabData.get(previewTabId);
        if (prevData && !prevData.isDirty) {
          newTabData.delete(previewTabId);
        }
      }

      tabs.set(projectId, {
        openTabs: newTabs,
        activeTabId: fileId,
        previewTabId: fileId,
        tabData: newTabData,
      });
      set({ tabs });
      return;
    }

    // Case 2: Opening as pinned - add new tab
    if (!isOpen && pinned) {
      tabs.set(projectId, {
        ...state,
        openTabs: [...openTabs, fileId],
        activeTabId: fileId,
        tabData: newTabData,
      });
      set({ tabs });
      return;
    }

    // Case 3: File already open - just activate (and pin if double-clicked)
    const shouldPin = pinned && previewTabId === fileId;
    tabs.set(projectId, {
      ...state,
      activeTabId: fileId,
      previewTabId: shouldPin ? null : previewTabId,
      tabData: newTabData,
    });
    set({ tabs });
  },

  closeTab: (projectId, fileId) => {
    const tabs = new Map(get().tabs);
    const state = tabs.get(projectId) ?? defaultTabState;
    const { openTabs, activeTabId, previewTabId, tabData } = state;
    const tabIndex = openTabs.indexOf(fileId);

    if (tabIndex === -1) return;

    const newTabs = openTabs.filter((id) => id !== fileId);
    const newTabData = new Map(tabData);
    newTabData.delete(fileId);

    let newActiveTabId = activeTabId;
    if (activeTabId === fileId) {
      if (newTabs.length === 0) {
        newActiveTabId = null;
      } else if (tabIndex >= newTabs.length) {
        newActiveTabId = newTabs[newTabs.length - 1];
      } else {
        newActiveTabId = newTabs[tabIndex];
      }
    }

    tabs.set(projectId, {
      openTabs: newTabs,
      activeTabId: newActiveTabId,
      previewTabId: previewTabId === fileId ? null : previewTabId,
      tabData: newTabData,
    });
    set({ tabs });
  },

  closeAllTabs: (projectId) => {
    const tabs = new Map(get().tabs);
    tabs.set(projectId, {
      openTabs: [],
      activeTabId: null,
      previewTabId: null,
      tabData: new Map(),
    });
    set({ tabs });
  },

  setActiveTab: (projectId, fileId) => {
    const tabs = new Map(get().tabs);
    const state = tabs.get(projectId) ?? defaultTabState;
    tabs.set(projectId, { ...state, activeTabId: fileId });
    set({ tabs });
  },

  reorderTabs: (projectId, fileId, targetFileId, position) => {
    if (fileId === targetFileId) return;

    const tabs = new Map(get().tabs);
    const state = tabs.get(projectId);
    if (!state) return;

    const fromIndex = state.openTabs.indexOf(fileId);
    const targetIndex = state.openTabs.indexOf(targetFileId);
    if (fromIndex === -1 || targetIndex === -1) return;

    const reorderedTabs = [...state.openTabs];
    const [movedTabId] = reorderedTabs.splice(fromIndex, 1);
    if (!movedTabId) return;

    const adjustedTargetIndex = reorderedTabs.indexOf(targetFileId);
    const insertionIndex = adjustedTargetIndex + (position === "after" ? 1 : 0);
    reorderedTabs.splice(insertionIndex, 0, movedTabId);

    if (reorderedTabs.every((tabId, index) => tabId === state.openTabs[index])) return;

    tabs.set(projectId, { ...state, openTabs: reorderedTabs });
    set({ tabs });
  },

  initFileContent: (projectId, fileId, content, updatedAt) => {
    const tabs = new Map(get().tabs);
    const state = tabs.get(projectId) ?? defaultTabState;
    const tabData = new Map(state.tabData);
    const existing = tabData.get(fileId);

    if (!existing) {
      tabData.set(fileId, {
        buffer: content,
        savedContent: content,
        savedUpdatedAt: updatedAt,
        isDirty: false,
        isSaving: false,
        saveError: null,
        remoteContent: null,
        remoteUpdatedAt: undefined,
        hasConflict: false,
        mergedContent: null,
        mergeConflictCount: 0,
      });
      tabs.set(projectId, { ...state, tabData });
      set({ tabs });
    } else if (!existing.isDirty && existing.buffer !== content) {
      tabData.set(fileId, {
        ...existing,
        buffer: content,
        savedContent: content,
        savedUpdatedAt: updatedAt ?? existing.savedUpdatedAt,
        hasConflict: false,
        remoteContent: null,
      });
      tabs.set(projectId, { ...state, tabData });
      set({ tabs });
    }
  },

  updateBuffer: (projectId, fileId, content) => {
    const tabs = new Map(get().tabs);
    const state = tabs.get(projectId);
    if (!state) return;

    const tabData = new Map(state.tabData);
    const current = tabData.get(fileId);

    if (!current) {
      tabData.set(fileId, {
        buffer: content,
        savedContent: "",
        savedUpdatedAt: undefined,
        isDirty: true,
        isSaving: false,
        saveError: null,
        remoteContent: null,
        remoteUpdatedAt: undefined,
        hasConflict: false,
        mergedContent: null,
        mergeConflictCount: 0,
      });
    } else {
      const isDirty = content !== current.savedContent;
      const merge = current.hasConflict && current.remoteContent !== null
        ? threeWayMerge(current.savedContent, content, current.remoteContent)
        : null;
      tabData.set(fileId, {
        ...current,
        buffer: content,
        isDirty,
        saveError: null,
        ...(merge ? { mergedContent: merge.merged, mergeConflictCount: merge.conflictCount } : {}),
      });
    }

    tabs.set(projectId, { ...state, tabData });
    set({ tabs });
  },

  markSavingStart: (projectId, fileId) => {
    const tabs = new Map(get().tabs);
    const state = tabs.get(projectId);
    if (!state) return null;

    const tabData = new Map(state.tabData);
    const current = tabData.get(fileId);
    if (!current || current.hasConflict) return null;

    const contentBeingSaved = current.buffer;
    tabData.set(fileId, {
      ...current,
      isSaving: true,
      saveError: null,
    });

    tabs.set(projectId, { ...state, tabData });
    set({ tabs });
    return contentBeingSaved;
  },

  markSavingSuccess: (projectId, fileId, savedContent, updatedAt) => {
    const tabs = new Map(get().tabs);
    const state = tabs.get(projectId);
    if (!state) return;

    const tabData = new Map(state.tabData);
    const current = tabData.get(fileId);
    if (!current) return;

    if (current.hasConflict && current.remoteUpdatedAt !== undefined && updatedAt !== undefined &&
        current.remoteUpdatedAt > updatedAt) {
      tabData.set(fileId, { ...current, isSaving: false });
      tabs.set(projectId, { ...state, tabData });
      set({ tabs });
      return;
    }

    // Only clear isDirty if the buffer hasn't changed since saving started
    const stillMatches = current.buffer === savedContent;
    // A conflict that arrived while this save was in flight must not be silently
    // discarded: keep the remote revision so the user can still reconcile it.
    // The same applies while a merged buffer still holds unresolved markers, but
    // once the user has merged and saved a marker-free version the conflict is
    // considered resolved and is cleared.
    const keepConflict =
      current.hasConflict &&
      current.remoteContent !== null &&
      (!current.mergeApplied || hasConflictMarkers(savedContent));
    tabData.set(fileId, {
      ...current,
      savedContent,
      savedUpdatedAt: updatedAt ?? Date.now(),
      isDirty: !stillMatches,
      isSaving: false,
      saveError: null,
      hasConflict: keepConflict,
      remoteContent: keepConflict ? current.remoteContent : null,
      remoteUpdatedAt: keepConflict ? current.remoteUpdatedAt : undefined,
      mergedContent: keepConflict ? current.mergedContent : null,
      mergeConflictCount: keepConflict ? current.mergeConflictCount : 0,
      mergeApplied: keepConflict ? current.mergeApplied : false,
    });

    tabs.set(projectId, { ...state, tabData });
    set({ tabs });
  },

  markSavingError: (projectId, fileId, error) => {
    const tabs = new Map(get().tabs);
    const state = tabs.get(projectId);
    if (!state) return;

    const tabData = new Map(state.tabData);
    const current = tabData.get(fileId);
    if (!current) return;

    tabData.set(fileId, {
      ...current,
      isSaving: false,
      saveError: error,
    });

    tabs.set(projectId, { ...state, tabData });
    set({ tabs });
  },

  markSavingConflict: (projectId, fileId, content, updatedAt) => {
    const tabs = new Map(get().tabs);
    const state = tabs.get(projectId);
    const current = state?.tabData.get(fileId);
    if (!state || !current) return;
    const tabData = new Map(state.tabData);
    tabData.set(fileId, { ...current, isSaving: false, isDirty: current.buffer !== content,
      hasConflict: current.buffer !== content, remoteContent: content, remoteUpdatedAt: updatedAt, saveError: null });
    if (current.buffer === content) {
      tabData.set(fileId, { ...tabData.get(fileId)!, savedContent: content, savedUpdatedAt: updatedAt,
        hasConflict: false, remoteContent: null, remoteUpdatedAt: undefined });
    }
    tabs.set(projectId, { ...state, tabData });
    set({ tabs });
  },

  handleRemoteUpdate: (projectId, fileId, remoteContent, remoteUpdatedAt) => {
    const tabs = new Map(get().tabs);
    const state = tabs.get(projectId);
    if (!state) return { action: "ignored" };

    const tabData = new Map(state.tabData);
    const current = tabData.get(fileId);

    // If tabData doesn't exist yet, initialize it cleanly
    if (!current) {
      tabData.set(fileId, {
        buffer: remoteContent,
        savedContent: remoteContent,
        savedUpdatedAt: remoteUpdatedAt,
        isDirty: false,
        isSaving: false,
        saveError: null,
        remoteContent: null,
        remoteUpdatedAt: undefined,
        hasConflict: false,
        mergedContent: null,
        mergeConflictCount: 0,
      });
      tabs.set(projectId, { ...state, tabData });
      set({ tabs });
      return { action: "updated" };
    }

    // Ignore outdated remote updates if we have newer saved baseline
    if (
      remoteUpdatedAt &&
      current.savedUpdatedAt &&
      remoteUpdatedAt < current.savedUpdatedAt
    ) {
      return { action: "ignored" };
    }

    // If remote content matches our current saved content, nothing to do
    if (remoteContent === current.savedContent) {
      if (remoteUpdatedAt && remoteUpdatedAt !== current.savedUpdatedAt) {
        tabData.set(fileId, {
          ...current,
          savedUpdatedAt: remoteUpdatedAt,
        });
        tabs.set(projectId, { ...state, tabData });
        set({ tabs });
      }
      return { action: "ignored" };
    }

    // Case 1: Local tab is clean
    if (!current.isDirty) {
      tabData.set(fileId, {
        ...current,
        buffer: remoteContent,
        savedContent: remoteContent,
        savedUpdatedAt: remoteUpdatedAt,
        isDirty: false,
        hasConflict: false,
        remoteContent: null,
        remoteUpdatedAt: undefined,
      });
      tabs.set(projectId, { ...state, tabData });
      set({ tabs });
      return { action: "updated" };
    }

    // If local buffer happens to match remote content identically
    if (current.buffer === remoteContent) {
      tabData.set(fileId, {
        ...current,
        savedContent: remoteContent,
        savedUpdatedAt: remoteUpdatedAt,
        isDirty: false,
        hasConflict: false,
        remoteContent: null,
        remoteUpdatedAt: undefined,
      });
      tabs.set(projectId, { ...state, tabData });
      set({ tabs });
      return { action: "updated" };
    }

    // Case 3: Local tab is dirty and remote content differs from saved content
    // Compute a three-way merge using the saved content as the common base so
    // non-overlapping edits can be combined and overlaps are surfaced explicitly.
    const merge = threeWayMerge(current.savedContent, current.buffer, remoteContent);
    tabData.set(fileId, {
      ...current,
      hasConflict: true,
      remoteContent,
      remoteUpdatedAt,
      mergedContent: merge.merged,
      mergeConflictCount: merge.conflictCount,
      // A fresh remote revision invalidates any merge the user already applied.
      mergeApplied: false,
    });
    tabs.set(projectId, { ...state, tabData });
    set({ tabs });
    return { action: "conflict" };
  },

  resolveConflictKeepLocal: (projectId, fileId) => {
    const tabs = new Map(get().tabs);
    const state = tabs.get(projectId);
    if (!state) return;

    const tabData = new Map(state.tabData);
    const current = tabData.get(fileId);
    if (!current) return;

    tabData.set(fileId, {
      ...current,
      savedContent: current.remoteContent ?? current.savedContent,
      savedUpdatedAt: current.remoteUpdatedAt ?? current.savedUpdatedAt,
      isDirty: current.buffer !== (current.remoteContent ?? current.savedContent),
      hasConflict: false,
      remoteContent: null,
      remoteUpdatedAt: undefined,
      mergedContent: null,
      mergeConflictCount: 0,
      mergeApplied: false,
    });

    tabs.set(projectId, { ...state, tabData });
    set({ tabs });
  },

  resolveConflictAcceptRemote: (projectId, fileId) => {
    const tabs = new Map(get().tabs);
    const state = tabs.get(projectId);
    if (!state) return;

    const tabData = new Map(state.tabData);
    const current = tabData.get(fileId);
    if (!current || current.remoteContent === null) return;

    const newContent = current.remoteContent;
    const newUpdatedAt = current.remoteUpdatedAt ?? Date.now();

    tabData.set(fileId, {
      ...current,
      buffer: newContent,
      savedContent: newContent,
      savedUpdatedAt: newUpdatedAt,
      isDirty: false,
      hasConflict: false,
      remoteContent: null,
      remoteUpdatedAt: undefined,
      mergedContent: null,
      mergeConflictCount: 0,
      mergeApplied: false,
    });

    tabs.set(projectId, { ...state, tabData });
    set({ tabs });
  },

  resolveConflictMerge: (projectId, fileId) => {
    const tabs = new Map(get().tabs);
    const state = tabs.get(projectId);
    if (!state) return false;

    const tabData = new Map(state.tabData);
    const current = tabData.get(fileId);
    if (!current || current.remoteContent === null) return false;

    const merge = threeWayMerge(current.savedContent, current.buffer, current.remoteContent);
    const merged = merge.merged;

    if (!merge.clean) {
      // Unresolved overlaps: surface the markers in the buffer, but keep the
      // conflict banner and the remote revision so the user can finish
      // reconciling. The conflict is only cleared by a later marker-free save.
      tabData.set(fileId, {
        ...current,
        buffer: merged,
        isDirty: merged !== current.savedContent,
        hasConflict: true,
        mergedContent: merged,
        mergeConflictCount: merge.conflictCount,
        mergeApplied: true,
      });

      tabs.set(projectId, { ...state, tabData });
      set({ tabs });
      return false;
    }

    tabData.set(fileId, {
      ...current,
      buffer: merged,
      isDirty: merged !== current.savedContent,
      hasConflict: false,
      remoteContent: null,
      remoteUpdatedAt: undefined,
      mergedContent: null,
      mergeConflictCount: 0,
      mergeApplied: false,
    });

    tabs.set(projectId, { ...state, tabData });
    set({ tabs });
    return true;
  },
}));
