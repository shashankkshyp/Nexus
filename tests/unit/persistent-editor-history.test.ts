// @vitest-environment jsdom
import React from "react";
import { render, cleanup } from "@testing-library/react";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { EditorState, type Transaction } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { history, isolateHistory, redo, redoDepth, undo, undoDepth } from "@codemirror/commands";
import { CodeEditor } from "@/features/editor/components/code-editor";
import { clearEditorHistory, restoreEditorState, saveEditorHistory } from "@/features/editor/utils/persistent-history";
import { useEditorStore } from "@/features/editor/store/use-editor-store";
import type { Id } from "../../convex/_generated/dataModel";

const extensions = history();
function edit(state: EditorState, insert: string) {
  return state.update({ changes: { from: state.doc.length, insert }, annotations: isolateHistory.of("full") }).state;
}
function run(state: EditorState, command: typeof undo) {
  let next = state;
  command({ state, dispatch: (transaction: Transaction) => { next = transaction.state; } });
  return next;
}

beforeEach(() => localStorage.clear());
afterEach(() => cleanup());

describe("persistent editor history", () => {
  it("restores undo and redo for the same document after remount", () => {
    let state = edit(edit(EditorState.create({ doc: "a", extensions }), "b"), "c");
    state = run(state, undo);
    saveEditorHistory(state, "project", "file", localStorage);
    let restored = restoreEditorState("ab", extensions, "project", "file", localStorage);
    expect(undoDepth(restored)).toBe(1);
    expect(redoDepth(restored)).toBe(1);
    restored = run(restored, redo);
    expect(restored.doc.toString()).toBe("abc");
    restored = run(restored, undo);
    restored = run(restored, undo);
    expect(restored.doc.toString()).toBe("a");
  });

  it("bounds history and isolates projects and files", () => {
    let state = EditorState.create({ extensions });
    for (let i = 0; i < 75; i++) state = edit(state, "x");
    saveEditorHistory(state, "p", "f", localStorage);
    expect(undoDepth(restoreEditorState(state.doc.toString(), extensions, "p", "f", localStorage))).toBe(50);
    expect(undoDepth(restoreEditorState(state.doc.toString(), extensions, "other", "f", localStorage))).toBe(0);
    expect(undoDepth(restoreEditorState(state.doc.toString(), extensions, "p", "other", localStorage))).toBe(0);
    clearEditorHistory("p", "f", localStorage);
    expect(undoDepth(restoreEditorState(state.doc.toString(), extensions, "p", "f", localStorage))).toBe(0);
  });

  it("discards stale or corrupt history without replacing remote content", () => {
    const state = edit(EditorState.create({ doc: "base", extensions }), " local");
    saveEditorHistory(state, "p", "f", localStorage);
    const remote = restoreEditorState("remote", extensions, "p", "f", localStorage);
    expect(remote.doc.toString()).toBe("remote");
    expect(undoDepth(remote)).toBe(0);
    saveEditorHistory(state, "p", "f", localStorage);
    const key = localStorage.key(0)!;
    localStorage.setItem(key, "{broken");
    expect(undoDepth(restoreEditorState("base local", extensions, "p", "f", localStorage))).toBe(0);
    expect(localStorage.getItem(key)).toBeNull();
  });

  it("skips oversized documents", () => {
    const state = edit(EditorState.create({ doc: "x".repeat(512_001), extensions }), "y");
    saveEditorHistory(state, "p", "f", localStorage);
    expect(localStorage.length).toBe(0);
  });

  it("blocks autosave during a remote conflict until resolved", () => {
    const project = "p" as Id<"projects">;
    const file = "f" as Id<"files">;
    const store = useEditorStore.getState();
    store.openFile(project, file, { pinned: true, initialContent: "base" });
    store.updateBuffer(project, file, "local");
    store.handleRemoteUpdate(project, file, "remote");
    expect(store.markSavingStart(project, file)).toBeNull();
    store.resolveConflictKeepLocal(project, file);
    expect(store.markSavingStart(project, file)).toBe("local");
    store.closeAllTabs(project);
  });

  it("resets history when reusing CodeEditor for a different file or project with the same language and content", () => {
    const projectA = "proj_a" as Id<"projects">;
    const projectB = "proj_b" as Id<"projects">;
    const fileA = "file_a" as Id<"files">;
    const fileB = "file_b" as Id<"files">;
    const sharedContent = "const x = 1;";

    // Seed saved history for fileA only (matching sharedContent).
    const stateA = edit(EditorState.create({ doc: "const x = ", extensions }), "1;");
    saveEditorHistory(stateA, projectA, fileA, localStorage);

    const onChange = vi.fn();
    const { container, rerender } = render(
      React.createElement(CodeEditor, {
        projectId: projectA,
        fileId: fileA,
        fileName: "a.ts",
        initialValue: sharedContent,
        onChange,
      })
    );

    const viewA = EditorView.findFromDOM(container.querySelector(".cm-editor") as HTMLElement)!;
    expect(undoDepth(viewA.state)).toBe(1);

    // Switch to a different file with the same language and exact same content.
    rerender(
      React.createElement(CodeEditor, {
        projectId: projectA,
        fileId: fileB,
        fileName: "b.ts",
        initialValue: sharedContent,
        onChange,
      })
    );

    const viewB = EditorView.findFromDOM(container.querySelector(".cm-editor") as HTMLElement)!;
    expect(viewB).not.toBe(viewA);
    expect(undoDepth(viewB.state)).toBe(0);

    // Switch to a different project with the same fileId, language, and content.
    rerender(
      React.createElement(CodeEditor, {
        projectId: projectB,
        fileId: fileA,
        fileName: "a.ts",
        initialValue: sharedContent,
        onChange,
      })
    );

    const viewOtherProject = EditorView.findFromDOM(container.querySelector(".cm-editor") as HTMLElement)!;
    expect(undoDepth(viewOtherProject.state)).toBe(0);
  });

  it("preserves destination file history when switching files with different content", () => {
    const project = "proj_a" as Id<"projects">;
    const fileA = "file_a" as Id<"files">;
    const fileB = "file_b" as Id<"files">;

    const stateB = edit(EditorState.create({ doc: "const b = ", extensions }), "2;");
    saveEditorHistory(stateB, project, fileB, localStorage);

    const { container, rerender } = render(
      React.createElement(CodeEditor, {
        projectId: project,
        fileId: fileA,
        fileName: "a.ts",
        initialValue: "const a = 1;",
        onChange: vi.fn(),
      })
    );

    rerender(
      React.createElement(CodeEditor, {
        projectId: project,
        fileId: fileB,
        fileName: "b.ts",
        initialValue: "const b = 2;",
        onChange: vi.fn(),
      })
    );

    const viewB = EditorView.findFromDOM(container.querySelector(".cm-editor") as HTMLElement)!;
    expect(viewB.state.doc.toString()).toBe("const b = 2;");
    expect(undoDepth(viewB.state)).toBe(1);
  });
});
