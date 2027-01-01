import { useCallback, useEffect, useRef, useState } from "react";
import type { Id } from "../../../../convex/_generated/dataModel";
import { useEditorStore } from "../store/use-editor-store";
import { createFileLease, type LeaseStatus } from "../utils/file-lease";

type FileId = Id<"files">;
type SavedMessage = { fileId: FileId; content: string; updatedAt: number };

export function useCrossTabEditing(projectId: Id<"projects">, openTabs: FileId[]) {
  const leases = useRef(new Map<FileId, ReturnType<typeof createFileLease>>());
  const channel = useRef<BroadcastChannel | null>(null);
  const [statuses, setStatuses] = useState<Map<FileId, LeaseStatus>>(new Map());
  const storageKey = `nexus:editor-saved:${projectId}`;

  useEffect(() => {
    const activeLeases = leases.current;
    function receive(message: SavedMessage) {
      if (!message || typeof message.fileId !== "string" || typeof message.content !== "string" ||
          typeof message.updatedAt !== "number" || !activeLeases.has(message.fileId)) return;
      useEditorStore.getState().handleRemoteUpdate(projectId, message.fileId, message.content, message.updatedAt);
    }
    function onStorage(event: StorageEvent) {
      if (event.key !== storageKey || !event.newValue) return;
      try { receive(JSON.parse(event.newValue)); } catch { /* Ignore incomplete notifications. */ }
    }
    try {
      if (typeof BroadcastChannel !== "undefined") {
        channel.current = new BroadcastChannel(storageKey);
        channel.current.onmessage = (event: MessageEvent<SavedMessage>) => receive(event.data);
      }
    } catch { channel.current = null; }
    window.addEventListener("storage", onStorage);
    return () => {
      window.removeEventListener("storage", onStorage);
      channel.current?.close();
      channel.current = null;
      activeLeases.forEach((lease) => lease.stop());
      activeLeases.clear();
      setStatuses(new Map());
    };
  }, [projectId, storageKey]);

  useEffect(() => {
    const activeLeases = leases.current;
    for (const [id, lease] of activeLeases) {
      if (!openTabs.includes(id)) {
        lease.stop();
        activeLeases.delete(id);
        setStatuses((previous) => { const next = new Map(previous); next.delete(id); return next; });
      }
    }
    for (const id of openTabs) {
      if (activeLeases.has(id)) continue;
      const lease = createFileLease(`${projectId}:${id}`, (status) => {
        setStatuses((previous) => new Map(previous).set(id, status));
      });
      activeLeases.set(id, lease);
    }
  }, [projectId, openTabs]);

  const ownsFile = useCallback((id: FileId) => leases.current.get(id)?.isOwned() ?? false, []);
  const notifySaved = useCallback((message: SavedMessage) => {
    try {
      if (channel.current?.name === storageKey) channel.current.postMessage(message);
      else {
        localStorage.setItem(storageKey, JSON.stringify(message));
        localStorage.removeItem(storageKey);
      }
    } catch { /* Convex subscriptions still deliver saved changes. */ }
  }, [storageKey]);
  return { statuses, ownsFile, notifySaved };
}
