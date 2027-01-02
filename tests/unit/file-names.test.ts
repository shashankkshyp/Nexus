import { beforeEach, describe, expect, it, vi } from "vitest";
import { getFunctionName, type FunctionReference } from "convex/server";

// The real modules run against the in-memory tables below.
vi.mock("../../convex/_generated/server", () => ({
  mutation: (config: unknown) => config,
  query: (config: unknown) => config,
}));

vi.mock("@/inngest/client", () => ({
  inngest: {
    createFunction: (_config: unknown, _trigger: unknown, handler: unknown) => handler,
  },
}));

vi.mock("@/lib/convex-client", () => {
  const call = (ref: FunctionReference<"mutation">, args: object) =>
    run(system, getFunctionName(ref).replace("system:", ""), args);

  return { convex: { mutation: call, query: call } };
});

const github = vi.hoisted(() => ({
  tree: [] as { path: string; type: "tree" | "blob"; sha: string }[],
  getBlob: vi.fn(async () => ({
    data: { content: Buffer.from("content").toString("base64") },
  })),
}));

vi.mock("octokit", () => ({
  Octokit: class {
    rest = {
      git: {
        getTree: async () => ({ data: { tree: github.tree } }),
        getBlob: github.getBlob,
      },
      repos: {
        get: async () => ({ data: { default_branch: "main" } }),
      },
    };
  },
}));

// The import worker resolves the OAuth token server-side from Clerk; the
// event payload only carries the (non-secret) userId.
vi.mock("@clerk/nextjs/server", () => ({
  clerkClient: async () => ({
    users: {
      getUserOauthAccessToken: async () => ({ data: [{ token: "test-token" }] }),
    },
  }),
}));

import { getFileNameError } from "../../convex/fileNames";
import * as files from "../../convex/files";
import * as system from "../../convex/system";
import { importGithubRepo } from "@/features/projects/inngest/import-github-repo";
import { createCreateFilesTool } from "@/features/conversations/inngest/tools/create-files";
import { createCreateFolderTool } from "@/features/conversations/inngest/tools/create-folder";
import { createRenameFileTool } from "@/features/conversations/inngest/tools/rename-file";
import type { Id } from "../../convex/_generated/dataModel";

type Row = { _id: string; table: string; [field: string]: unknown };
type Handler = (ctx: unknown, args: object) => Promise<unknown>;

const internalKey = process.env.NEXUS_CONVEX_INTERNAL_KEY!;
const projectId = "project" as Id<"projects">;

let rows: Row[] = [];
let lastId = 0;

const ctx = {
  auth: { getUserIdentity: async () => ({ subject: "owner" }) },
  db: {
    // Both call styles are in use: get(id) and get(table, id).
    get: async (...args: string[]) =>
      rows.find((row) => row._id === args.at(-1)) ?? null,
    insert: async (table: string, fields: object) => {
      const _id = `${table}_${++lastId}`;
      rows.push({ ...fields, _id, table });
      return _id;
    },
    patch: async (...args: unknown[]) => {
      const row = rows.find((row) => row._id === args.at(-2));
      Object.assign(row!, args.at(-1));
    },
    delete: async (...args: string[]) => {
      rows = rows.filter((row) => row._id !== args.at(-1));
    },
    query: (table: string) => ({
      withIndex: (_index: string, build: (q: unknown) => unknown) => {
        let found = rows.filter((row) => row.table === table);
        const q = {
          eq: (field: string, value: unknown) => {
            found = found.filter((row) => row[field] === value);
            return q;
          },
        };
        build(q);
        return { collect: async () => found };
      },
    }),
  },
};

const run = (module: object, name: string, args: object) =>
  (module as Record<string, { handler: Handler }>)[name].handler(ctx, args);

const storedFiles = () => rows.filter((row) => row.table === "files");

const storedPaths = () => {
  const pathOf = (row: Row): string => {
    const parent = rows.find((other) => other._id === row.parentId);
    return parent ? `${pathOf(parent)}/${row.name}` : String(row.name);
  };
  return storedFiles().map(pathOf).sort();
};

beforeEach(() => {
  github.getBlob.mockClear();
  rows = [
    { _id: projectId, table: "projects", ownerId: "owner" },
    { _id: "taken", table: "files", projectId, name: "taken.ts", type: "file" },
    { _id: "old", table: "files", projectId, name: "old.ts", type: "file" },
  ];
});

describe("getFileNameError", () => {
  it.each(["", " ", "\t\n", "\u3000"])("refuses %j as empty", (name) => {
    expect(getFileNameError(name)).toBe("A name cannot be empty");
  });

  it.each([".", ".."])("refuses %j", (name) => {
    expect(getFileNameError(name)).toBe('A name cannot be "." or ".."');
  });

  it.each(["/", "a/b", "../a", "a/", "\\", "a\\b"])(
    "refuses the separator in %j",
    (name) => {
      expect(getFileNameError(name)).toBe('A name cannot contain "/" or "\\"');
    },
  );

  it("refuses every control character and none of their neighbours", () => {
    for (let code = 0; code <= 0xff; code++) {
      const character = String.fromCharCode(code);
      if (character === "/" || character === "\\") continue;

      const isControl = code < 0x20 || (code >= 0x7f && code < 0xa0);
      expect(getFileNameError(`a${character}b`), `code ${code}`).toBe(
        isControl ? "A name cannot contain control characters" : null,
      );
    }
  });

  it.each([
    [1, "a"],
    [2, "\u00e9"],
    [3, "\u3042"],
    [4, "\u{1f600}"],
  ])("allows 255 bytes and refuses 256, ending in %i byte(s)", (size, last) => {
    expect(getFileNameError("a".repeat(255 - size) + last)).toBeNull();
    expect(getFileNameError("a".repeat(256 - size) + last)).toBe(
      "A name cannot be longer than 255 bytes",
    );
  });

  it.each([
    "index.ts",
    ".env.local",
    "...",
    "..a",
    "[...slug].tsx",
    "my file, v2 (final)!.txt",
    'a:b*c?"<>|.txt',
    " padded ",
    "r\u00e9sum\u00e9.pdf",
    "\u65e5\u672c\u8a9e.md",
    "\u{1f469}\u200d\u{1f4bb}.tsx",
  ])("allows %j", (name) => {
    expect(getFileNameError(name)).toBeNull();
  });
});

// One name for each rule.
const refused: [string, string, string][] = [
  ["a blank name", "   ", "A name cannot be empty"],
  ["a dot segment", "..", 'A name cannot be "." or ".."'],
  ["a separator", "src/index.ts", 'A name cannot contain "/" or "\\"'],
  ["a control character", "Icon\r", "A name cannot contain control characters"],
  ["256 bytes", "\u00e9".repeat(128), "A name cannot be longer than 255 bytes"],
];

const internal = { internalKey, projectId };

const mutations: [string, object, string, (name: string) => object][] = [
  ["files.createFile", files, "createFile", (name) => ({ projectId, name, content: "" })],
  ["files.createFolder", files, "createFolder", (name) => ({ projectId, name })],
  ["files.renameFile", files, "renameFile", (newName) => ({ id: "old", newName })],
  ["system.createFile", system, "createFile", (name) => ({ ...internal, name, content: "" })],
  ["system.createFolder", system, "createFolder", (name) => ({ ...internal, name })],
  ["system.renameFile", system, "renameFile", (newName) => ({ internalKey, fileId: "old", newName })],
  ["system.createBinaryFile", system, "createBinaryFile", (name) => ({ ...internal, name, storageId: "blob" })],
];

describe.each(mutations)("%s", (_label, module, mutation, argsFor) => {
  it.each(refused)("refuses %s and changes nothing", async (_case, name, message) => {
    const before = structuredClone(rows);

    await expect(run(module, mutation, argsFor(name))).rejects.toThrow(message);
    expect(rows).toEqual(before);
  });

  it("stores a valid name unchanged", async () => {
    const name = "\u65e5\u672c\u8a9e (v2).md";

    await run(module, mutation, argsFor(name));
    expect(storedPaths()).toContain(name);
  });

  it("still refuses a name that is taken", async () => {
    await expect(run(module, mutation, argsFor("taken.ts"))).rejects.toThrow(
      "An item with this name already exists in this location",
    );
  });
});

describe("system.createFiles", () => {
  it("reports every refused name and stores the others", async () => {
    const names = ["a.ts", ...refused.map(([, name]) => name), "taken.ts", "b.ts"];

    const results = await run(system, "createFiles", {
      ...internal,
      files: names.map((name) => ({ name, content: "" })),
    });

    expect(results).toEqual([
      { name: "a.ts", fileId: expect.any(String) },
      ...refused.map(([, name, error]) => ({ name, error })),
      {
        name: "taken.ts",
        fileId: "taken",
        error: "An item with this name already exists in this location",
      },
      { name: "b.ts", fileId: expect.any(String) },
    ]);
    expect(storedPaths()).toEqual(["a.ts", "b.ts", "old.ts", "taken.ts"]);
  });
});

describe("GitHub import", () => {
  it("counts refused paths as failed and imports the rest", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    github.tree = [
      ...["src", "odd\\folder", "odd\\folder/sub"].map((path) => ({
        path,
        type: "tree" as const,
        sha: path,
      })),
      ...[
        "Icon\r",
        "README.md",
        "odd\\folder/sub/index.ts",
        "src/a\\b.ts",
        "src/index.ts",
      ].map((path) => ({ path, type: "blob" as const, sha: path })),
    ];

    const importRepo = importGithubRepo as unknown as (args: object) => Promise<unknown>;
    const result = await importRepo({
      event: { data: { owner: "o", repo: "r", projectId, userId: "owner" } },
      step: { run: (_name: string, fn: () => unknown) => fn() },
    });

    // Nothing from the refused folder ends up at the root.
    expect(storedPaths()).toEqual(["README.md", "src", "src/index.ts"]);
    expect(result).toMatchObject({ totalFiles: 5, importedFiles: 2, failedFiles: 3 });
    expect(rows[0]).toMatchObject({
      importStatus: "completed",
      importProgress: { processedFiles: 5, successfulFiles: 2, failedFiles: 3 },
    });
    expect(github.getBlob).toHaveBeenCalledTimes(2);
  });
});

describe("conversation tools", () => {
  const step = { run: vi.fn((_name: string, fn: () => unknown) => fn()) };

  beforeEach(() => {
    step.run.mockClear();
  });

  it("createFolder and renameFile answer with the reason before a step runs", async () => {
    const createFolder = createCreateFolderTool({ projectId, internalKey });
    const renameFile = createRenameFileTool({ internalKey });

    expect(
      await createFolder.handler({ name: "src/app", parentId: "" }, { step } as never),
    ).toBe('Error: A name cannot contain "/" or "\\"');
    expect(
      await renameFile.handler({ fileId: "old", newName: ".." }, { step } as never),
    ).toBe('Error: A name cannot be "." or ".."');
    expect(step.run).not.toHaveBeenCalled();
  });

  it("createFiles names the refused file and creates the others", async () => {
    const createFiles = createCreateFilesTool({ projectId, internalKey });
    const named = (name: string) => ({ name, content: "" });

    expect(
      await createFiles.handler(
        { parentId: "", files: [named("src/a.ts"), named("b.ts")] },
        { step } as never,
      ),
    ).toBe('Created 1 file(s): b.ts. Failed: src/a.ts (A name cannot contain "/" or "\\")');
  });
});
