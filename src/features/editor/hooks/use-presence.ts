import { useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery } from "convex/react";

import { api } from "../../../../convex/_generated/api";
import { Id } from "../../../../convex/_generated/dataModel";
import type {
  RemoteCursor,
  RemoteCursorPresence,
} from "../extensions/remote-cursors";

export const PRESENCE_HEARTBEAT_MS = 5_000;
const CURSOR_DEBOUNCE_MS = 150;

export interface ProjectPresenceState {
  sessionId: string;
  projectCollaborators: RemoteCursorPresence[];
  fileCollaborators: RemoteCursorPresence[];
  hasOverlappingEdit: boolean;
  isOffline: boolean;
}

export const useProjectPresence = ({
  projectId,
  fileId,
  cursor,
  isEditing,
}: {
  projectId: Id<"projects">;
  fileId: Id<"files"> | null;
  cursor?: RemoteCursor;
  isEditing?: boolean;
}): ProjectPresenceState => {
  const [sessionId] = useState(() =>
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `session-${Math.random().toString(36).slice(2)}`,
  );
  const [isOffline, setIsOffline] = useState(() =>
    typeof navigator !== "undefined" ? !navigator.onLine : false,
  );

  const heartbeat = useMutation(api.presence.heartbeat);
  const leave = useMutation(api.presence.leave);

  const latestRef = useRef({ projectId, fileId, cursor, isEditing, sessionId });
  useEffect(() => {
    latestRef.current = { projectId, fileId, cursor, isEditing, sessionId };
  }, [projectId, fileId, cursor, isEditing, sessionId]);

  const rawCollaborators = useQuery(
    api.presence.getByProject,
    isOffline ? "skip" : { projectId, sessionId },
  );

  // Track browser online/offline transitions
  useEffect(() => {
    const handleOnline = () => setIsOffline(false);
    const handleOffline = () => setIsOffline(true);

    window.addEventListener("online", handleOnline);
    window.addEventListener("offline", handleOffline);
    return () => {
      window.removeEventListener("online", handleOnline);
      window.removeEventListener("offline", handleOffline);
    };
  }, []);

  // Periodic heartbeat + immediate heartbeat on project/file/edit-state change
  useEffect(() => {
    if (isOffline) return;

    const sendHeartbeat = () => {
      const current = latestRef.current;
      void heartbeat({
        projectId: current.projectId,
        sessionId: current.sessionId,
        fileId: current.fileId ?? undefined,
        cursor: current.cursor,
        isEditing: Boolean(current.isEditing),
      }).catch(() => {
        // Presence is best-effort; lease expiry cleans up unreachable tabs
      });
    };

    sendHeartbeat();
    const intervalId = setInterval(sendHeartbeat, PRESENCE_HEARTBEAT_MS);
    return () => clearInterval(intervalId);
  }, [projectId, fileId, isEditing, isOffline, heartbeat]);

  // Debounced heartbeat on cursor movement
  useEffect(() => {
    if (isOffline || !cursor) return;

    const timer = setTimeout(() => {
      const current = latestRef.current;
      void heartbeat({
        projectId: current.projectId,
        sessionId: current.sessionId,
        fileId: current.fileId ?? undefined,
        cursor: current.cursor,
        isEditing: Boolean(current.isEditing),
      }).catch(() => {
        // Ignore transient network errors
      });
    }, CURSOR_DEBOUNCE_MS);

    return () => clearTimeout(timer);
  }, [cursor, isOffline, heartbeat]);

  // Clean up presence on unmount, project switch, or tab close
  useEffect(() => {
    const handleLeave = () => {
      void leave({ projectId, sessionId }).catch(() => {
        // Lease expiry handles abrupt disconnects
      });
    };

    window.addEventListener("pagehide", handleLeave);
    window.addEventListener("beforeunload", handleLeave);
    return () => {
      window.removeEventListener("pagehide", handleLeave);
      window.removeEventListener("beforeunload", handleLeave);
      handleLeave();
    };
  }, [projectId, sessionId, leave]);

  return useMemo(() => {
    const projectCollaborators: RemoteCursorPresence[] = (
      rawCollaborators ?? []
    ).map((entry) => ({
      sessionId: entry.sessionId,
      userId: entry.userId,
      displayName: entry.displayName,
      color: entry.color,
      isEditing: entry.isEditing,
      cursor: entry.cursor,
    }));

    const fileCollaborators = fileId
      ? (rawCollaborators ?? [])
          .filter((entry) => entry.fileId === fileId)
          .map((entry) => ({
            sessionId: entry.sessionId,
            userId: entry.userId,
            displayName: entry.displayName,
            color: entry.color,
            isEditing: entry.isEditing,
            cursor: entry.cursor,
          }))
      : [];

    const hasOverlappingEdit = fileCollaborators.some(
      (entry) => entry.isEditing,
    );

    return {
      sessionId,
      projectCollaborators,
      fileCollaborators,
      hasOverlappingEdit,
      isOffline,
    };
  }, [rawCollaborators, fileId, sessionId, isOffline]);
};
