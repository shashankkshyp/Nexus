import { Range, StateEffect, StateField, Text } from "@codemirror/state";
import {
  Decoration,
  DecorationSet,
  EditorView,
  WidgetType,
} from "@codemirror/view";

export interface RemoteCursor {
  line: number;
  column: number;
  selectionFromLine?: number;
  selectionFromCol?: number;
  selectionToLine?: number;
  selectionToCol?: number;
}

export interface RemoteCursorPresence {
  sessionId: string;
  userId: string;
  displayName: string;
  color: string;
  isEditing?: boolean;
  cursor?: RemoteCursor;
}

/** Count people once even when they have several active tabs. */
export const countPresentUsers = (entries: RemoteCursorPresence[]): number =>
  new Set(entries.map((entry) => entry.userId)).size;

export const setRemoteCursorsEffect =
  StateEffect.define<RemoteCursorPresence[]>();

export const lineColToOffset = (
  doc: Text,
  line: number,
  column: number,
): number => {
  const safeLine = Number.isFinite(line) ? Math.trunc(line) : 1;
  const safeColumn = Number.isFinite(column) ? Math.trunc(column) : 1;
  const clampedLine = Math.max(1, Math.min(safeLine, doc.lines));
  const lineInfo = doc.line(clampedLine);
  const clampedOffset = Math.max(0, Math.min(safeColumn - 1, lineInfo.length));
  return lineInfo.from + clampedOffset;
};

class RemoteCursorWidget extends WidgetType {
  constructor(
    private readonly displayName: string,
    private readonly color: string,
    private readonly isEditing: boolean,
  ) {
    super();
  }

  eq(other: RemoteCursorWidget): boolean {
    return (
      other.displayName === this.displayName &&
      other.color === this.color &&
      other.isEditing === this.isEditing
    );
  }

  toDOM(): HTMLElement {
    const wrapper = document.createElement("span");
    wrapper.className = "cm-remote-cursor relative inline-block align-baseline";
    wrapper.style.borderLeft = `2px solid ${this.color}`;
    wrapper.style.height = "1.1em";
    wrapper.style.marginLeft = "-1px";
    wrapper.style.pointerEvents = "none";
    wrapper.setAttribute("aria-hidden", "true");
    wrapper.dataset.remoteCursor = this.displayName;

    const label = document.createElement("span");
    label.className =
      "cm-remote-cursor-label absolute -top-4 left-0 z-10 whitespace-nowrap rounded px-1 py-0 text-[10px] font-medium leading-tight text-white shadow-sm";
    label.style.backgroundColor = this.color;
    label.textContent = this.isEditing
      ? `${this.displayName} (editing)`
      : this.displayName;
    wrapper.appendChild(label);

    return wrapper;
  }

  ignoreEvent(): boolean {
    return true;
  }
}

const buildDecorations = (
  doc: Text,
  cursors: RemoteCursorPresence[],
): DecorationSet => {
  const ranges: Range<Decoration>[] = [];

  for (const collaborator of cursors) {
    if (!collaborator.cursor) continue;

    const {
      line,
      column,
      selectionFromLine,
      selectionFromCol,
      selectionToLine,
      selectionToCol,
    } = collaborator.cursor;

    if (
      selectionFromLine !== undefined &&
      selectionFromCol !== undefined &&
      selectionToLine !== undefined &&
      selectionToCol !== undefined
    ) {
      const fromOffset = lineColToOffset(
        doc,
        selectionFromLine,
        selectionFromCol,
      );
      const toOffset = lineColToOffset(doc, selectionToLine, selectionToCol);
      const start = Math.min(fromOffset, toOffset);
      const end = Math.max(fromOffset, toOffset);

      if (start < end) {
        ranges.push(
          Decoration.mark({
            attributes: {
              style: `background-color: ${collaborator.color}26;`,
              "data-remote-selection": collaborator.displayName,
            },
          }).range(start, end),
        );
      }
    }

    const headOffset = lineColToOffset(doc, line, column);
    ranges.push(
      Decoration.widget({
        widget: new RemoteCursorWidget(
          collaborator.displayName,
          collaborator.color,
          Boolean(collaborator.isEditing),
        ),
        side: 1,
      }).range(headOffset),
    );
  }

  return Decoration.set(ranges, true);
};

export const remoteCursorsExtension = (
  initialCursors: RemoteCursorPresence[] = [],
) => {
  const field = StateField.define<DecorationSet>({
    create(state) {
      return buildDecorations(state.doc, initialCursors);
    },
    update(decorations, tr) {
      for (const effect of tr.effects) {
        if (effect.is(setRemoteCursorsEffect)) {
          return buildDecorations(tr.state.doc, effect.value);
        }
      }
      if (tr.docChanged) {
        return decorations.map(tr.changes);
      }
      return decorations;
    },
    provide: (f) => EditorView.decorations.from(f),
  });

  return [field];
};
