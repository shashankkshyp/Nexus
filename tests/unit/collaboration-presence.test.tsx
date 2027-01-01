// @vitest-environment jsdom
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import React from "react";
import ts from "typescript";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import { EditorView as CMEditorView } from "@codemirror/view";
import { EditorState } from "@codemirror/state";

import {
  remoteCursorsExtension,
  setRemoteCursorsEffect,
} from "@/features/editor/extensions/remote-cursors";
import type { Id } from "@/../convex/_generated/dataModel";

const cjsRequire = createRequire(import.meta.url);

interface PresenceRecord {
  _id: string;
  projectId: string;
  fileId?: string;
  sessionId: string;
  userId: string;
  displayName: string;
  color: string;
  cursor?: {
    line: number;
    column: number;
    selectionFromLine?: number;
    selectionFromCol?: number;
    selectionToLine?: number;
    selectionToCol?: number;
  };
  isEditing?: boolean;
  leaseExpiresAt: number;
  updatedAt: number;
}

describe("Convex presence backend (Issue #315)", () => {
  let mockIdentity: { subject: string; name?: string } | null = {
    subject: "user_owner",
    name: "alice@example.com",
  };
  let mockDb: {
    projects: Map<string, { _id: string; ownerId: string }>;
    presence: Map<string, PresenceRecord>;
  };
  let presenceModule: {
    PRESENCE_LEASE_MS: number;
    sanitizeDisplayName: (id: { name?: string }) => string;
    heartbeat: { handler: (ctx: unknown, args: Record<string, unknown>) => Promise<string> };
    leave: { handler: (ctx: unknown, args: Record<string, unknown>) => Promise<{ removed: number }> };
    getByProject: { handler: (ctx: unknown, args: Record<string, unknown>) => Promise<PresenceRecord[]> };
    getByFile: { handler: (ctx: unknown, args: Record<string, unknown>) => Promise<PresenceRecord[]> };
  };
  let nextId = 1;

  const createCtx = () => ({
    db: {
      get: async (table: string, id: string) =>
        (mockDb as Record<string, Map<string, unknown>>)[table]?.get(id) ?? null,
      insert: async (table: string, doc: Record<string, unknown>) => {
        const id = `pres_${nextId++}`;
        (mockDb as Record<string, Map<string, unknown>>)[table].set(id, {
          _id: id,
          ...doc,
        });
        return id;
      },
      patch: async (table: string, id: string, fields: Record<string, unknown>) => {
        const existing = (
          mockDb as unknown as Record<string, Map<string, Record<string, unknown>>>
        )[table].get(id);
        if (!existing) throw new Error("Not found");
        (mockDb as Record<string, Map<string, unknown>>)[table].set(id, {
          ...existing,
          ...fields,
        });
      },
      delete: async (table: string, id: string) => {
        (mockDb as Record<string, Map<string, unknown>>)[table].delete(id);
      },
      query: (table: string) => {
        return {
          withIndex: (
            _name: string,
            cb: (q: {
              eq: (field: string, val: unknown) => unknown;
              lt: (field: string, val: unknown) => unknown;
            }) => unknown,
          ) => {
            const equalities: Array<[string, unknown]> = [];
            const ranges: Array<[string, number]> = [];
            const q = {
              eq: (field: string, val: unknown) => {
                equalities.push([field, val]);
                return q;
              },
              lt: (field: string, val: unknown) => {
                ranges.push([field, val as number]);
                return q;
              },
            };
            cb(q);
            const rows = Array.from(
              (
                mockDb as unknown as Record<string, Map<string, PresenceRecord>>
              )[table].values(),
            ).filter((item) => {
              const record = item as unknown as Record<string, unknown>;
              return (
                equalities.every(([f, v]) => record[f] === v) &&
                ranges.every(([f, v]) => (record[f] as number) < v)
              );
            });
            return {
              collect: async () => rows,
              first: async () => rows[0] ?? null,
              take: async (count: number) => rows.slice(0, count),
            };
          },
        };
      },
    },
  });

  beforeEach(() => {
    nextId = 1;
    mockIdentity = { subject: "user_owner", name: "alice@example.com" };
    mockDb = {
      projects: new Map([["proj_1", { _id: "proj_1", ownerId: "user_owner" }]]),
      presence: new Map(),
    };

    const fullPath = path.resolve(process.cwd(), "convex/presence.ts");
    const tsCode = fs.readFileSync(fullPath, "utf-8");
    const transpiled = ts.transpileModule(tsCode, {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
      },
    }).outputText;

    const customRequire = (id: string) => {
      if (id === "./_generated/server") {
        return {
          mutation: (config: unknown) => config,
          query: (config: unknown) => config,
        };
      }
      if (id === "convex/values") {
        const stub = () => ({});
        return {
          v: {
            id: stub,
            string: stub,
            number: stub,
            boolean: stub,
            optional: stub,
            object: stub,
          },
        };
      }
      if (id === "./auth") {
        return {
          verifyAuth: async () => {
            if (!mockIdentity) throw new Error("Unauthorized");
            return mockIdentity;
          },
        };
      }
      return cjsRequire(id);
    };

    const m = { exports: {} as typeof presenceModule };
    const fn = new Function("require", "exports", "module", transpiled);
    fn(customRequire, m.exports, m);
    presenceModule = m.exports;
  });

  it("joins with project/file scope and privacy-safe display name", async () => {
    const ctx = createCtx();
    await presenceModule.heartbeat.handler(ctx, {
      projectId: "proj_1",
      sessionId: "tab_1",
      fileId: "file_a",
      cursor: { line: 2, column: 4 },
      isEditing: true,
    });

    const entries = await presenceModule.getByFile.handler(ctx, {
      projectId: "proj_1",
      fileId: "file_a",
      sessionId: "tab_2",
    });

    expect(entries).toHaveLength(1);
    expect(entries[0].displayName).toBe("alice");
    expect(entries[0].displayName).not.toContain("@");
    expect(entries[0].cursor).toEqual({ line: 2, column: 4 });
    expect(entries[0].isEditing).toBe(true);
  });

  it("enforces authentication and project ownership", async () => {
    const ctx = createCtx();
    mockIdentity = { subject: "intruder", name: "Eve" };

    await expect(
      presenceModule.getByProject.handler(ctx, { projectId: "proj_1" }),
    ).rejects.toThrow("Unauthorized to access this project");

    mockIdentity = null;
    await expect(
      presenceModule.heartbeat.handler(ctx, {
        projectId: "proj_1",
        sessionId: "tab_1",
      }),
    ).rejects.toThrow("Unauthorized");
  });

  it("removes presence immediately on leave", async () => {
    const ctx = createCtx();
    await presenceModule.heartbeat.handler(ctx, {
      projectId: "proj_1",
      sessionId: "tab_1",
      fileId: "file_a",
    });
    await presenceModule.heartbeat.handler(ctx, {
      projectId: "proj_1",
      sessionId: "tab_2",
      fileId: "file_a",
    });

    await presenceModule.leave.handler(ctx, {
      projectId: "proj_1",
      sessionId: "tab_1",
    });

    const remaining = await presenceModule.getByProject.handler(ctx, {
      projectId: "proj_1",
    });
    expect(remaining.map((r) => r.sessionId)).toEqual(["tab_2"]);
  });

  it("filters out expired leases and cleans them up on heartbeat", async () => {
    const ctx = createCtx();
    vi.useFakeTimers();
    try {
      vi.setSystemTime(10_000);
      await presenceModule.heartbeat.handler(ctx, {
        projectId: "proj_1",
        sessionId: "stale_tab",
        fileId: "file_a",
      });

      vi.setSystemTime(10_000 + presenceModule.PRESENCE_LEASE_MS + 1);
      const activeBeforeCleanup = await presenceModule.getByProject.handler(
        ctx,
        { projectId: "proj_1" },
      );
      expect(activeBeforeCleanup).toHaveLength(0);

      // New heartbeat opportunistically deletes the expired record
      await presenceModule.heartbeat.handler(ctx, {
        projectId: "proj_1",
        sessionId: "fresh_tab",
        fileId: "file_a",
      });
      expect(mockDb.presence.size).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("bounds expired-record cleanup per heartbeat instead of scanning the whole project", async () => {
    const ctx = createCtx();
    vi.useFakeTimers();
    try {
      vi.setSystemTime(0);
      const staleCount = 200;
      for (let i = 0; i < staleCount; i += 1) {
        const id = `pres_stale_${i}`;
        mockDb.presence.set(id, {
          _id: id,
          projectId: "proj_1",
          sessionId: `stale_${i}`,
          userId: "user_owner",
          displayName: "Alice",
          color: "#3b82f6",
          isEditing: false,
          leaseExpiresAt: 0,
          updatedAt: 0,
        });
      }

      vi.setSystemTime(presenceModule.PRESENCE_LEASE_MS + 1);
      await presenceModule.heartbeat.handler(ctx, {
        projectId: "proj_1",
        sessionId: "fresh_tab",
      });

      // Cleanup is batched: a single heartbeat sweeps a slice of the backlog
      // rather than collecting every presence record in the project.
      expect(mockDb.presence.size).toBeGreaterThan(1);
      expect(mockDb.presence.size).toBeLessThan(staleCount);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("Remote cursors CodeMirror extension (Issue #315)", () => {
  it("renders cursor decorations without mutating document content or throwing on out-of-bounds lines", () => {
    const docChangedSpy = vi.fn();
    const view = new CMEditorView({
      state: EditorState.create({
        doc: "line one\nline two",
        extensions: [
          remoteCursorsExtension(),
          EditorState.transactionFilter.of((tr) => {
            if (tr.docChanged) docChangedSpy();
            return tr;
          }),
        ],
      }),
    });

    view.dispatch({
      effects: setRemoteCursorsEffect.of([
        {
          sessionId: "tab_2",
          userId: "user_1",
          displayName: "Alice",
          color: "#3b82f6",
          isEditing: true,
          cursor: {
            line: 99,
            column: 999,
            selectionFromLine: 1,
            selectionFromCol: 1,
            selectionToLine: 2,
            selectionToCol: 5,
          },
        },
      ]),
    });

    expect(view.state.doc.toString()).toBe("line one\nline two");
    expect(docChangedSpy).not.toHaveBeenCalled();
    expect(
      view.dom.querySelector('[data-remote-cursor="Alice"]'),
    ).not.toBeNull();

    view.destroy();
  });
});

const mockPresenceState = {
  sessionId: "tab_1",
  projectCollaborators: [
    {
      sessionId: "tab_2",
      userId: "user_owner",
      displayName: "Alice",
      color: "#3b82f6",
      isEditing: true,
      cursor: { line: 1, column: 3 },
    },
  ],
  fileCollaborators: [
    {
      sessionId: "tab_2",
      userId: "user_owner",
      displayName: "Alice",
      color: "#3b82f6",
      isEditing: true,
      cursor: { line: 1, column: 3 },
    },
  ],
  hasOverlappingEdit: true,
  isOffline: false,
};

vi.mock("@/features/editor/hooks/use-presence", () => ({
  PRESENCE_HEARTBEAT_MS: 5_000,
  useProjectPresence: () => mockPresenceState,
}));

const mockActiveFile = {
  _id: "file_a",
  name: "index.ts",
  content: "initial",
  updatedAt: 100,
};

vi.mock("@/features/projects/hooks/use-files", () => ({
  useFile: () => mockActiveFile,
  useUpdateFile: () => vi.fn(),
  useFilePath: () => "src/index.ts",
}));

vi.mock("@/features/editor/components/code-editor", () => ({
  CodeEditor: () => <div data-testid="mock-code-editor" />,
}));

vi.mock("@/features/editor/components/top-navigation", () => ({
  TopNavigation: () => <div data-testid="mock-top-nav" />,
}));

vi.mock("@/features/editor/components/file-breadcrumbs", () => ({
  FileBreadcrumbs: () => <div data-testid="mock-breadcrumbs" />,
}));

import { EditorView } from "@/features/editor/components/editor-view";
import { useEditorStore } from "@/features/editor/store/use-editor-store";

describe("EditorView overlapping edits & conflict compatibility (Issue #315)", () => {
  it("shows concurrent edit indicator alongside local dirty/conflict state", () => {
    const projectId = "proj_collab" as Id<"projects">;
    const fileId = "file_a" as Id<"files">;

    const store = useEditorStore.getState();
    store.openFile(projectId, fileId, {
      pinned: true,
      initialContent: "initial",
      updatedAt: 100,
    });
    store.updateBuffer(projectId, fileId, "local unsaved edit");

    render(<EditorView projectId={projectId} />);

    act(() => {
      store.handleRemoteUpdate(projectId, fileId, "remote content", 200);
    });

    const presenceStatus = screen.getByTestId("editor-presence-status");
    expect(presenceStatus).toHaveTextContent("1 on file");
    expect(presenceStatus).toHaveTextContent("Concurrent edit");
    expect(screen.getByText(/Conflict Detected:/)).toBeInTheDocument();
  });
});
