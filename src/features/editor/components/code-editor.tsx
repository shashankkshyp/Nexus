import { useEffect, useMemo, useRef } from "react"
import { EditorView, keymap } from "@codemirror/view";
import { Compartment, EditorState } from "@codemirror/state";
import { oneDark } from "@codemirror/theme-one-dark";
import { history, indentWithTab } from "@codemirror/commands";
import { indentationMarkers } from "@replit/codemirror-indentation-markers";

import { minimap } from "../extensions/minimap";
import { customTheme } from "../extensions/theme";
import { getLanguageExtension } from "../extensions/language-extension";
import { customSetup } from "../extensions/custom-setup";
import { suggestion } from "../extensions/suggestion";
import { quickEdit } from "../extensions/quick-edit";
import { selectionTooltip } from "../extensions/selection-tooltip";
import type { SelectedCodeContext } from "../extensions/selection-tooltip";
import {
  remoteCursorsExtension,
  setRemoteCursorsEffect,
  type RemoteCursorPresence,
} from "../extensions/remote-cursors";
import type { Id } from "../../../../convex/_generated/dataModel";
import { clearEditorHistory, restoreEditorState, saveEditorHistory } from "../utils/persistent-history";

const externalSync = Annotation.define<boolean>();

export interface CursorPosition {
  line: number;
  column: number;
  selectionFromLine?: number;
  selectionFromCol?: number;
  selectionToLine?: number;
  selectionToCol?: number;
}

interface Props {
  projectId: Id<"projects">;
  fileId: Id<"files">;
  fileName: string;
  filePath?: string;
  initialValue?: string;
  lineWrapping?: boolean;
  minimapEnabled?: boolean;
  remoteCursors?: RemoteCursorPresence[];
  onChange: (value: string) => void;
  onSave?: () => void;
  conversationId?: Id<"conversations">;
  onSelectedCode?: (context: SelectedCodeContext) => void;
  onCursorPositionChange?: (position: CursorPosition) => void;
}

export const CodeEditor = (props: Props) => {
  const projectId = props.projectId;
  const fileId = props.fileId;
  const fileName = props.fileName;
  const filePath = props.filePath;
  const initialValue = props.initialValue ?? "";
  const lineWrapping = props.lineWrapping ?? false;
  const minimapEnabled = props.minimapEnabled ?? true;
  const remoteCursors = props.remoteCursors;
  const onChange = props.onChange;
  const onSave = props.onSave;
  const conversationId = props.conversationId;
  const onSelectedCode = props.onSelectedCode;
  const onCursorPositionChange = props.onCursorPositionChange;
  const editorRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const viewIdentityRef = useRef<{ projectId: Id<"projects">; fileId: Id<"files"> } | null>(null);
  const wrapCompartmentRef = useRef<Compartment | null>(null);
  const minimapCompartmentRef = useRef<Compartment | null>(null);
  const readOnlyCompartmentRef = useRef<Compartment | null>(null);
  const onSaveRef = useRef(onSave);
  const onSelectedCodeRef = useRef(onSelectedCode);
  const conversationIdRef = useRef(conversationId);
  const onCursorPositionChangeRef = useRef(onCursorPositionChange);
  const lastReportedCursorRef = useRef<CursorPosition | null>(null);
  const remoteCursorsRef = useRef(remoteCursors);

  useEffect(() => {
    remoteCursorsRef.current = remoteCursors;
  }, [remoteCursors]);

  useEffect(() => {
    onSaveRef.current = onSave;
  }, [onSave]);
  useEffect(() => {
    onSelectedCodeRef.current = onSelectedCode;
  }, [onSelectedCode]);
  useEffect(() => {
    conversationIdRef.current = conversationId;
  }, [conversationId]);
  useEffect(() => {
    onCursorPositionChangeRef.current = onCursorPositionChange;
  }, [onCursorPositionChange]);

  const languageExtension = useMemo(() => {
    return getLanguageExtension(fileName)
  }, [fileName])

  // External document sync: update editor doc if initialValue changes externally
  // (e.g. conflict accepted or baseline loaded) and differs from editor doc
  useEffect(() => {
    const view = viewRef.current;
    const identity = viewIdentityRef.current;
    if (
      view &&
      identity &&
      identity.projectId === projectId &&
      identity.fileId === fileId &&
      initialValue !== undefined
    ) {
      const currentDoc = view.state.doc.toString();
      if (currentDoc !== initialValue) {
        const compartment = historyCompartmentRef.current;
        clearEditorHistory(projectId, fileId);
        view.dispatch({
          changes: { from: 0, to: currentDoc.length, insert: initialValue },
          annotations: [externalSync.of(true), Transaction.addToHistory.of(false)],
          effects: compartment?.reconfigure([]),
        });
        if (compartment) view.dispatch({ effects: compartment.reconfigure(history({ minDepth: 50 })) });
      }
    }
  }, [initialValue, projectId, fileId]);

  // Reconfigure line wrapping compartment when lineWrapping prop changes
  useEffect(() => {
    const view = viewRef.current;
    const compartment = wrapCompartmentRef.current;
    if (view && compartment) {
      view.dispatch({
        effects: compartment.reconfigure(
          lineWrapping ? EditorView.lineWrapping : []
        ),
      });
    }
  }, [lineWrapping]);

  // Reconfigure minimap compartment when minimapEnabled prop changes
  useEffect(() => {
    const view = viewRef.current;
    const compartment = minimapCompartmentRef.current;
    if (view && compartment) {
      view.dispatch({
        effects: compartment.reconfigure(
          minimapEnabled ? minimap() : []
        ),
      });
    }
  }, [minimapEnabled]);

  // Update remote cursor decorations without mutating document content
  useEffect(() => {
    const view = viewRef.current;
    if (view) {
      view.dispatch({
        effects: setRemoteCursorsEffect.of(remoteCursors ?? []),
      });
    }
  }, [remoteCursors]);

  useEffect(() => {
    const view = viewRef.current;
    const compartment = readOnlyCompartmentRef.current;
    if (view && compartment) view.dispatch({ effects: compartment.reconfigure([
      EditorState.readOnly.of(readOnly), EditorView.editable.of(!readOnly),
    ]) });
  }, [readOnly]);

  useEffect(() => {
    if (!editorRef.current) return;

    const wrapCompartment = new Compartment();
    wrapCompartmentRef.current = wrapCompartment;

    const minimapCompartment = new Compartment();
    minimapCompartmentRef.current = minimapCompartment;
    const readOnlyCompartment = new Compartment();
    readOnlyCompartmentRef.current = readOnlyCompartment;

    const saveKeymap = keymap.of([
      {
        key: "Mod-s",
        run: () => {
          if (onSaveRef.current) {
            onSaveRef.current();
            return true;
          }
          return false;
        },
        preventDefault: true,
      },
    ]);

    const view = new EditorView({
      doc: initialValue,
      parent: editorRef.current,
      extensions: [
        readOnlyCompartment.of([EditorState.readOnly.of(readOnly), EditorView.editable.of(!readOnly)]),
        wrapCompartment.of(lineWrapping ? EditorView.lineWrapping : []),
        minimapCompartment.of(minimapEnabled ? minimap() : []),
        saveKeymap,
        oneDark,
        customTheme,
        customSetup,
        languageExtension,
        suggestion(fileName),
        quickEdit(fileName),
        selectionTooltip(
          {
            projectId,
            fileId,
            fileName,
            filePath: filePath ?? fileName,
            conversationId: conversationIdRef.current,
          },
          (context) => onSelectedCodeRef.current?.(context),
        ),
        keymap.of([indentWithTab]),
        indentationMarkers(),
        remoteCursorsExtension(remoteCursorsRef.current ?? []),
        EditorView.updateListener.of((update) => {
          if (update.docChanged) {
            const external = update.transactions.some((transaction) => transaction.annotation(externalSync));
            if (historyTimer !== undefined) clearTimeout(historyTimer);
            historyTimer = undefined;
            if (external) {
              clearEditorHistory(projectId, fileId);
            } else {
              onChange(update.state.doc.toString());
              historyTimer = setTimeout(persistHistory, 500);
            }
          }
          if (update.selectionSet || update.docChanged) {
            const selection = update.state.selection.main;
            const line = update.state.doc.lineAt(selection.head);
            const column = selection.head - line.from + 1;
            const hasRange = selection.from !== selection.to;
            const fromLine = hasRange
              ? update.state.doc.lineAt(selection.from)
              : null;
            const toLine = hasRange
              ? update.state.doc.lineAt(selection.to)
              : null;
            const newPos: CursorPosition = {
              line: line.number,
              column,
              ...(fromLine && toLine
                ? {
                    selectionFromLine: fromLine.number,
                    selectionFromCol: selection.from - fromLine.from + 1,
                    selectionToLine: toLine.number,
                    selectionToCol: selection.to - toLine.from + 1,
                  }
                : {}),
            };
            const lastPos = lastReportedCursorRef.current;
            if (
              !lastPos ||
              lastPos.line !== newPos.line ||
              lastPos.column !== newPos.column ||
              lastPos.selectionFromLine !== newPos.selectionFromLine ||
              lastPos.selectionFromCol !== newPos.selectionFromCol ||
              lastPos.selectionToLine !== newPos.selectionToLine ||
              lastPos.selectionToCol !== newPos.selectionToCol
            ) {
              lastReportedCursorRef.current = newPos;
              onCursorPositionChangeRef.current?.(newPos);
            }
          }
        })
      ], projectId, fileId);
    const view = new EditorView({ state, parent: editorRef.current });

    viewRef.current = view;
    viewIdentityRef.current = { projectId, fileId };
    window.addEventListener("pagehide", persistHistory);

    // Report initial cursor position upon mount
    const initialSelection = view.state.selection.main;
    const initialLine = view.state.doc.lineAt(initialSelection.head);
    const initialColumn = initialSelection.head - initialLine.from + 1;
    const initialPos = { line: initialLine.number, column: initialColumn };
    lastReportedCursorRef.current = initialPos;
    onCursorPositionChangeRef.current?.(initialPos);

    return () => {
      if (historyTimer !== undefined) persistHistory();
      window.removeEventListener("pagehide", persistHistory);
      view.destroy();
      viewRef.current = null;
      viewIdentityRef.current = null;
      wrapCompartmentRef.current = null;
      minimapCompartmentRef.current = null;
      readOnlyCompartmentRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- initialValue, initial lineWrapping, and initial minimapEnabled are only used for initial setup
  }, [languageExtension, projectId, fileId]);

  return (
    <div ref={editorRef} className="size-full pl-4 bg-background" />
  );
};
