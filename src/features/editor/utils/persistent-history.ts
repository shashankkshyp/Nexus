import { historyField } from "@codemirror/commands";
import { EditorState, type Extension } from "@codemirror/state";

const PREFIX = "nexus:editor-history:v1:";
const MAX_EVENTS = 50;
const MAX_DOCUMENT_LENGTH = 512_000;
const MAX_ENTRY_LENGTH = 1_000_000;
const MAX_TOTAL_LENGTH = 4_000_000;
const MAX_ENTRIES = 20;
const MAX_AGE = 7 * 24 * 60 * 60 * 1000;

function browserStorage(): Storage | undefined {
  try { return typeof window === "undefined" ? undefined : window.localStorage; }
  catch { return undefined; }
}

function keyFor(projectId: string, fileId: string) {
  return PREFIX + encodeURIComponent(projectId) + ":" + encodeURIComponent(fileId);
}

export function clearEditorHistory(projectId: string, fileId: string, storage = browserStorage()) {
  try { storage?.removeItem(keyFor(projectId, fileId)); } catch { /* Storage may be unavailable. */ }
}

export function restoreEditorState(
  doc: string, extensions: Extension, projectId: string, fileId: string, storage = browserStorage(),
): EditorState {
  try {
    const raw = storage?.getItem(keyFor(projectId, fileId));
    if (raw && raw.length <= MAX_ENTRY_LENGTH) {
      const entry = JSON.parse(raw);
      if (entry.version === 1 && Date.now() - entry.savedAt <= MAX_AGE &&
          entry.state?.doc === doc && Array.isArray(entry.state?.history?.done) &&
          Array.isArray(entry.state?.history?.undone) &&
          entry.state.history.done.length + entry.state.history.undone.length <= MAX_EVENTS) {
        return EditorState.fromJSON(entry.state, { extensions }, { history: historyField });
      }
    }
    if (raw) storage?.removeItem(keyFor(projectId, fileId));
  } catch { clearEditorHistory(projectId, fileId, storage); }
  return EditorState.create({ doc, extensions });
}

export function saveEditorHistory(state: EditorState, projectId: string, fileId: string, storage = browserStorage()) {
  if (!storage) return;
  if (state.doc.length > MAX_DOCUMENT_LENGTH) {
    clearEditorHistory(projectId, fileId, storage);
    return;
  }
  try {
    const json = state.toJSON({ history: historyField });
    const history = json.history as { done: unknown[]; undone: unknown[] };
    if (!history) return;
    // Both branches store their nearest event at the end.
    history.undone = history.undone.slice(-MAX_EVENTS);
    const remaining = MAX_EVENTS - history.undone.length;
    history.done = remaining ? history.done.slice(-remaining) : [];
    let raw = JSON.stringify({ version: 1, savedAt: Date.now(), state: json });
    while (raw.length > MAX_ENTRY_LENGTH && (history.done.length || history.undone.length)) {
      const branch = history.done.length ? history.done : history.undone;
      branch.splice(0, Math.max(1, Math.ceil(branch.length / 2)));
      raw = JSON.stringify({ version: 1, savedAt: Date.now(), state: json });
    }
    if (raw.length > MAX_ENTRY_LENGTH || (!history.done.length && !history.undone.length)) {
      clearEditorHistory(projectId, fileId, storage);
      return;
    }
    const key = keyFor(projectId, fileId);
    const others: { key: string; size: number; savedAt: number }[] = [];
    for (let i = 0; i < storage.length; i++) {
      const otherKey = storage.key(i);
      if (!otherKey?.startsWith(PREFIX) || otherKey === key) continue;
      const value = storage.getItem(otherKey) ?? "";
      const savedAt = Number(/^\{"version":1,"savedAt":(\d+),/.exec(value)?.[1] ?? 0);
      others.push({ key: otherKey, size: value.length, savedAt });
    }
    others.sort((a, b) => a.savedAt - b.savedAt);
    let total = raw.length + others.reduce((sum, item) => sum + item.size, 0);
    while (others.length && (others.length >= MAX_ENTRIES || total > MAX_TOTAL_LENGTH || Date.now() - others[0].savedAt > MAX_AGE)) {
      const oldest = others.shift()!;
      storage.removeItem(oldest.key);
      total -= oldest.size;
    }
    storage.setItem(key, raw);
  } catch { /* Editing remains available if storage is full or blocked. */ }
}
