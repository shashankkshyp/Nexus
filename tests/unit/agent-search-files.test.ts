import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockQuery, mockMutation } = vi.hoisted(() => ({
  mockQuery: vi.fn(),
  mockMutation: vi.fn(),
}));

vi.mock("@/lib/convex-client", () => ({
  convex: {
    query: mockQuery,
    mutation: mockMutation,
  },
}));

vi.mock("../../convex/_generated/api", () => ({
  api: {
    system: {
      getProjectFiles: "system:getProjectFiles",
      recordToolStart: "system:recordToolStart",
      recordToolComplete: "system:recordToolComplete",
      recordToolFail: "system:recordToolFail",
    },
  },
}));

import type { Doc, Id } from "../../convex/_generated/dataModel";
import {
  AGENT_SEARCH_MAX_FILE_SIZE,
  AGENT_SEARCH_MAX_QUERY_LENGTH,
  createSearchFilesTool,
} from "@/features/conversations/inngest/tools/search-files";
import type { ToolExecutionContext } from "@/features/conversations/inngest/tools/types";

const projectId = "proj_1" as Id<"projects">;
const internalKey = "internal_test_key";

const sampleFiles: Doc<"files">[] = [
  {
    _id: "folder_src" as Id<"files">,
    _creationTime: 1,
    projectId,
    name: "src",
    type: "folder",
    updatedAt: 1,
  },
  {
    _id: "file_app" as Id<"files">,
    _creationTime: 2,
    projectId,
    parentId: "folder_src" as Id<"files">,
    name: "app.ts",
    type: "file",
    content: [
      "export const APP_NAME = 'Nexus';",
      "const token = 'needle-1';",
      "const again = 'needle-2';",
      "const more = 'needle-3';",
    ].join("\n"),
    updatedAt: 2,
  },
  {
    _id: "file_cfg" as Id<"files">,
    _creationTime: 3,
    projectId,
    name: "config.ts",
    type: "file",
    content: "export const endpoint = 'NEEDLE-config';",
    updatedAt: 3,
  },
  {
    _id: "file_bin" as Id<"files">,
    _creationTime: 4,
    projectId,
    name: "binary.txt",
    type: "file",
    content: "needle\0binary",
    updatedAt: 4,
  },
  {
    _id: "file_storage" as Id<"files">,
    _creationTime: 5,
    projectId,
    name: "image.png",
    type: "file",
    storageId: "storage_1" as Id<"_storage">,
    updatedAt: 5,
  },
  {
    _id: "file_large" as Id<"files">,
    _creationTime: 6,
    projectId,
    name: "huge.txt",
    type: "file",
    content: `${"a".repeat(AGENT_SEARCH_MAX_FILE_SIZE + 10)}\nneedle`,
    updatedAt: 6,
  },
];

function makeContext(): ToolExecutionContext {
  let idx = 0;
  return {
    executionId: "exec_1",
    conversationId: "conv_1" as Id<"conversations">,
    projectId,
    messageId: "msg_1" as Id<"messages">,
    internalKey,
    getCurrentIteration: () => 1,
    getNextToolCallIndex: () => idx++,
  };
}

async function runTool(
  params: { query: string; maxResults?: number; maxMatchesPerFile?: number },
  context?: ToolExecutionContext,
) {
  const tool = createSearchFilesTool({ projectId, internalKey, context });
  return await tool.handler(params, {
    step: undefined,
  } as never);
}

beforeEach(() => {
  vi.clearAllMocks();
  mockQuery.mockResolvedValue(sampleFiles);
  mockMutation.mockResolvedValue({});
});

describe("createSearchFilesTool", () => {
  it("returns compact matches with id, path, lineNumber, and preview scoped to the project", async () => {
    const context = makeContext();
    const raw = await runTool({ query: "needle" }, context);
    const parsed = JSON.parse(raw as string);

    expect(mockQuery).toHaveBeenCalledWith("system:getProjectFiles", {
      internalKey,
      projectId,
    });
    expect(parsed).toEqual([
      {
        id: "file_cfg",
        path: "config.ts",
        lineNumber: 1,
        preview: "export const endpoint = 'NEEDLE-config';",
      },
      {
        id: "file_app",
        path: "src/app.ts",
        lineNumber: 2,
        preview: "const token = 'needle-1';",
      },
      {
        id: "file_app",
        path: "src/app.ts",
        lineNumber: 3,
        preview: "const again = 'needle-2';",
      },
      {
        id: "file_app",
        path: "src/app.ts",
        lineNumber: 4,
        preview: "const more = 'needle-3';",
      },
    ]);

    // Tool execution lifecycle tracking
    expect(mockMutation).toHaveBeenCalledWith(
      "system:recordToolStart",
      expect.objectContaining({
        toolName: "searchFiles",
        executionId: "exec_1",
        projectId,
      }),
    );
    expect(mockMutation).toHaveBeenCalledWith(
      "system:recordToolComplete",
      expect.objectContaining({
        toolExecutionId: "exec_1-iter1-searchFiles-0",
        summary: "Found 4 matches across 2 files",
        filePaths: ["config.ts", "src/app.ts"],
      }),
    );
  });

  it("skips binary, storage, and oversized files", async () => {
    const raw = await runTool({ query: "needle" });
    const parsed = JSON.parse(raw as string) as Array<{ path: string }>;
    const paths = parsed.map((m) => m.path);

    expect(paths).not.toContain("binary.txt");
    expect(paths).not.toContain("image.png");
    expect(paths).not.toContain("huge.txt");
  });

  it("enforces maxResults and maxMatchesPerFile limits", async () => {
    const perFileRaw = await runTool({
      query: "needle",
      maxMatchesPerFile: 1,
      maxResults: 10,
    });
    const perFile = JSON.parse(perFileRaw as string) as Array<{ path: string }>;
    expect(perFile).toHaveLength(2);
    expect(perFile.map((m) => m.path)).toEqual(["config.ts", "src/app.ts"]);

    const totalRaw = await runTool({
      query: "needle",
      maxResults: 2,
    });
    const total = JSON.parse(totalRaw as string) as Array<{ path: string }>;
    expect(total).toHaveLength(2);
  });

  it("rejects empty, whitespace-only, and oversized queries without querying Convex", async () => {
    expect(await runTool({ query: "" })).toBe("Error: Search query cannot be empty");
    expect(await runTool({ query: "   \n\t " })).toBe(
      "Error: Search query cannot be empty",
    );
    expect(
      await runTool({ query: "x".repeat(AGENT_SEARCH_MAX_QUERY_LENGTH + 1) }),
    ).toBe(
      `Error: Search query must be at most ${AGENT_SEARCH_MAX_QUERY_LENGTH} characters`,
    );
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it("handles no matches cleanly and records a no-match summary", async () => {
    const context = makeContext();
    const raw = await runTool({ query: "noSuchSymbolAnywhere" }, context);
    expect(JSON.parse(raw as string)).toEqual([]);
    expect(mockMutation).toHaveBeenCalledWith(
      "system:recordToolComplete",
      expect.objectContaining({
        summary: 'No matches found for "noSuchSymbolAnywhere"',
      }),
    );
  });

  it("reports and tracks query failures cleanly", async () => {
    mockQuery.mockRejectedValueOnce(new Error("Convex offline"));
    const context = makeContext();
    const result = await runTool({ query: "needle" }, context);

    expect(result).toBe("Error searching files: Convex offline");
    expect(mockMutation).toHaveBeenCalledWith(
      "system:recordToolFail",
      expect.objectContaining({
        toolExecutionId: "exec_1-iter1-searchFiles-0",
        error: "Convex offline",
      }),
    );
  });
});
