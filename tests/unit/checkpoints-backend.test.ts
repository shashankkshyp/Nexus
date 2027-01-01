import { beforeEach, describe, expect, it } from "vitest";
import { FunctionReference, getFunctionName } from "convex/server";

import * as checkpoints from "../../convex/checkpoints";
import * as files from "../../convex/files";
import * as projects from "../../convex/projects";
import schema from "../../convex/schema";
import * as system from "../../convex/system";

type Row = { _id: string; _creationTime: number } & Record<string, unknown>;
type Args = Record<string, unknown>;
type Fields = Record<string, unknown>;

// What a real transaction may read:
// https://docs.convex.dev/production/state/limits#transactions
const MAX_BYTES_READ = 16 * 1024 * 1024;
const MAX_READS = 4096;

const internalKey = process.env.NEXUS_CONVEX_INTERNAL_KEY;

/**
 * Runs the real Convex functions on tables in memory. Every call is one
 * transaction: an error rolls everything back, and reading more than Convex
 * allows is an error. Scheduled functions wait until runScheduled is called.
 */
const createBackend = () => {
  const indexes = new Map<string, string[]>();
  const definition = JSON.parse(
    (schema as unknown as { export: () => string }).export(),
  ) as {
    tables: {
      tableName: string;
      indexes: { indexDescriptor: string; fields: string[] }[];
    }[];
  };

  let tables: Record<string, Map<string, Row>> = {};
  let blobs = new Map<string, { size: number }>();
  let scheduled: { name: string; args: Args }[] = [];
  let user: string | null = "owner";
  let nextId = 1;

  for (const table of definition.tables) {
    tables[table.tableName] = new Map();
    for (const { indexDescriptor, fields } of table.indexes)
      indexes.set(`${table.tableName}.${indexDescriptor}`, fields);
  }

  const createCtx = () => {
    let bytesRead = 0;
    let reads = 0;

    const countRead = () => {
      if (++reads > MAX_READS) throw new Error("Too many reads");
    };
    const countRow = (row: Row | undefined) => {
      bytesRead += Buffer.byteLength(JSON.stringify(row ?? null));
      if (bytesRead > MAX_BYTES_READ) throw new Error("Too many bytes read");
    };
    const getRow = (table: string, id: string) => {
      countRead();
      const row = tables[table].get(id);
      countRow(row);
      return row;
    };

    const createQuery = (table: string) => {
      let rows = [...tables[table].values()];

      const query = {
        withIndex: (name: string, range: (q: unknown) => unknown) => {
          const fields = indexes.get(`${table}.${name}`);
          if (!fields) throw new Error(`Index ${table}.${name} not found`);

          let used = 0;
          const q = {
            eq: (field: string, value: unknown) => {
              expect(field).toBe(fields[used++]);
              rows = rows.filter((row) => row[field] === value);
              return q;
            },
          };
          range(q);
          return query;
        },
        filter: (predicate: (q: unknown) => unknown) => {
          rows = rows.filter((row) =>
            predicate({
              field: (name: string) => row[name],
              eq: (left: unknown, right: unknown) => left === right,
            }),
          );
          return query;
        },
        order: (direction: "asc" | "desc") => {
          if (direction === "desc") rows.reverse();
          return query;
        },
        async *[Symbol.asyncIterator]() {
          countRead();
          for (const row of rows) {
            countRow(row);
            yield { ...row };
          }
        },
        take: async (count: number) => {
          const taken: Row[] = [];
          if (count > 0)
            for await (const row of query) {
              taken.push(row);
              if (taken.length === count) break;
            }
          return taken;
        },
        first: async () => (await query.take(1))[0] ?? null,
        collect: async () => await query.take(Infinity),
      };

      return query;
    };

    return {
      auth: {
        getUserIdentity: async () => (user ? { subject: user } : null),
      },
      db: {
        // The table name is optional in both get and patch
        get: async (...args: string[]) => {
          const id = args[args.length - 1];
          const row = getRow(args.length > 1 ? args[0] : id.split(":")[0], id);
          return row ? { ...row } : null;
        },
        insert: async (table: string, fields: Fields) => {
          const _id = `${table}:${nextId}`;
          tables[table].set(_id, { ...fields, _id, _creationTime: nextId++ });
          return _id;
        },
        patch: async (table: string, id: string, fields: Fields) => {
          const row = { ...getRow(table, id), ...fields } as Row;
          tables[table].set(id, row);
        },
        delete: async (...args: string[]) => {
          const id = args[args.length - 1];
          const table = args.length > 1 ? args[0] : id.split(":")[0];
          if (!getRow(table, id)) throw new Error("Delete on nonexistent row");
          tables[table].delete(id);
        },
        query: createQuery,
        system: {
          get: async (_table: string, id: string) => {
            countRead();
            return blobs.get(id) ?? null;
          },
        },
      },
      storage: {
        delete: async (id: string) => {
          countRead();
          if (!blobs.delete(id)) throw new Error(`storage id ${id} not found`);
        },
      },
      scheduler: {
        runAfter: async (
          _delay: number,
          reference: FunctionReference<"mutation", "internal">,
          args: Args,
        ) => {
          scheduled.push({ name: getFunctionName(reference), args });
        },
      },
    };
  };

  const run = async <Result = unknown>(fn: unknown, args: Args) => {
    const before = {
      tables: Object.fromEntries(
        Object.entries(tables).map(([name, rows]) => [name, new Map(rows)]),
      ),
      blobs: new Map(blobs),
      scheduled: [...scheduled],
    };
    const { _handler } = fn as {
      _handler: (ctx: unknown, args: Args) => Promise<Result>;
    };

    try {
      return await _handler(createCtx(), args);
    } catch (error) {
      ({ tables, blobs, scheduled } = before);
      throw error;
    }
  };

  return {
    run,
    signIn: (name: string | null) => {
      user = name;
    },
    insert: async (table: string, fields: Fields) =>
      await createCtx().db.insert(table, fields),
    patch: async (table: string, id: string, fields: Fields) =>
      await createCtx().db.patch(table, id, fields),
    rows: (table: string) => [...tables[table].values()],
    row: (table: string, id: string) => tables[table].get(id),
    reverseRows: (table: string) => {
      tables[table] = new Map([...tables[table]].reverse());
    },
    addBlob: (id: string, size = 10) => {
      blobs.set(id, { size });
      return id;
    },
    removeBlob: (id: string) => blobs.delete(id),
    blobs: () => [...blobs.keys()],
    /** Runs what is scheduled, also what that schedules, and counts the runs. */
    runScheduled: async () => {
      let runs = 0;
      for (let next = scheduled.shift(); next; next = scheduled.shift()) {
        expect(next.name).toBe("checkpoints:purge");
        await run(checkpoints.purge, next.args);
        runs++;
      }
      return runs;
    },
  };
};

let backend: ReturnType<typeof createBackend>;
let projectId: string;

const addProject = (ownerId = "owner") =>
  backend.insert("projects", { name: "Project", ownerId, updatedAt: 1 });

const addFolder = (name: string, parentId?: string, project = projectId) =>
  backend.insert("files", {
    projectId: project,
    parentId,
    name,
    type: "folder",
    updatedAt: 1,
  });

const addFile = (
  name: string,
  data: { content?: string; storageId?: string },
  parentId?: string,
  project = projectId,
) =>
  backend.insert("files", {
    projectId: project,
    parentId,
    name,
    type: "file",
    updatedAt: 1,
    ...data,
  });

const createCheckpoint = (label?: string, project = projectId) =>
  backend.run<string>(checkpoints.create, { projectId: project, label });

const restoreCheckpoint = (checkpointId: string) =>
  backend.run<{ deletedFileIds: string[]; deletedFolderIds: string[] }>(
    checkpoints.restore,
    { checkpointId },
  );

/** The files of a project as "path: content", "path: @blob" or "path/". */
const readTree = (project = projectId) => {
  const rows = backend
    .rows("files")
    .filter((row) => row.projectId === project);

  const getPath = (row: Row): string => {
    if (row.parentId === undefined) return row.name as string;
    const parent = rows.find(({ _id }) => _id === row.parentId);
    return `${parent ? getPath(parent) : "(gone)"}/${row.name}`;
  };

  return rows
    .map((row) => {
      if (row.type === "folder") return `${getPath(row)}/`;
      return `${getPath(row)}: ${row.storageId ? `@${row.storageId}` : row.content}`;
    })
    .sort();
};

beforeEach(async () => {
  backend = createBackend();
  projectId = await addProject();
});

describe("access", () => {
  const calls = (checkpointId: string) => [
    () => backend.run(checkpoints.create, { projectId }),
    () => backend.run(checkpoints.list, { projectId }),
    () => backend.run(checkpoints.restore, { checkpointId }),
  ];

  it("needs a signed-in user for create, list and restore", async () => {
    const checkpointId = await createCheckpoint();
    backend.signIn(null);

    for (const call of calls(checkpointId))
      await expect(call()).rejects.toThrow(/^Unauthorized$/);
  });

  it("refuses the project of somebody else for create, list and restore", async () => {
    const fileId = await addFile("a.ts", { content: "one" });
    const checkpointId = await createCheckpoint();
    await backend.patch("files", fileId, { content: "two" });
    backend.signIn("stranger");

    for (const call of calls(checkpointId))
      await expect(call()).rejects.toThrow("Unauthorized to access this project");

    expect(readTree()).toEqual(["a.ts: two"]);
    expect(backend.rows("checkpoints")).toHaveLength(1);
  });

  it("only lists the checkpoints of the project it was asked for", async () => {
    const otherProject = await addProject();
    await createCheckpoint("other", otherProject);

    expect(await backend.run(checkpoints.list, { projectId })).toEqual([]);
  });
});

describe("create", () => {
  it("captures nested folders, text and binary files", async () => {
    const src = await addFolder("src");
    const lib = await addFolder("lib", src);
    await addFolder("empty", lib);
    await addFile("a.ts", { content: "é" }, lib);
    await addFile("logo.png", { storageId: backend.addBlob("logo", 100) }, src);

    const checkpointId = await createCheckpoint();

    expect(
      backend
        .rows("checkpointFiles")
        .map(({ path, type, content, storageId }) => [path, type, content, storageId]),
    ).toEqual([
      ["src", "folder", undefined, undefined],
      ["src/lib", "folder", undefined, undefined],
      ["src/lib/empty", "folder", undefined, undefined],
      ["src/lib/a.ts", "file", "é", undefined],
      ["src/logo.png", "file", undefined, "logo"],
    ]);
    // Two bytes of text and a blob of 100 bytes
    expect(backend.row("checkpoints", checkpointId)).toMatchObject({
      fileCount: 2,
      folderCount: 3,
      totalBytes: 102,
    });
  });

  it("works for an empty project, and restoring that empties the project", async () => {
    const checkpointId = await createCheckpoint();
    const folder = await addFolder("src");
    const file = await addFile("a.ts", { content: "one" }, folder);

    expect(backend.row("checkpoints", checkpointId)).toMatchObject({
      fileCount: 0,
      folderCount: 0,
      totalBytes: 0,
    });
    expect(await restoreCheckpoint(checkpointId)).toEqual({
      deletedFileIds: [file],
      deletedFolderIds: [folder],
    });
    expect(readTree()).toEqual([]);
  });

  it("trims the label, treats a blank one as none and limits its length", async () => {
    await createCheckpoint("  before the redesign  ");
    await createCheckpoint("   ");
    await createCheckpoint("x".repeat(80));

    expect(backend.rows("checkpoints").map((row) => row.label)).toEqual([
      "before the redesign",
      undefined,
      "x".repeat(80),
    ]);
    await expect(createCheckpoint("x".repeat(81))).rejects.toThrow(
      "at most 80 characters",
    );
  });

  it("is listed newest first and without file contents", async () => {
    await addFile("a.ts", { content: "secret text" });
    const first = await createCheckpoint("first");
    const second = await createCheckpoint("second");

    const list = await backend.run<Row[]>(checkpoints.list, { projectId });

    expect(list.map((row) => row._id)).toEqual([second, first]);
    expect(JSON.stringify(list)).not.toContain("secret text");
  });

  it("waits for an import to finish", async () => {
    await backend.patch("projects", projectId, { importStatus: "importing" });
    await expect(createCheckpoint()).rejects.toThrow("import has finished");

    await backend.patch("projects", projectId, { importStatus: "failed" });
    await expect(createCheckpoint()).resolves.toBeDefined();
  });

  it("refuses a tree that is too large and leaves nothing behind", async () => {
    for (let i = 0; i < 40; i++)
      await addFile(`${i}.txt`, { content: "x".repeat(1_000_000) });
    await expect(createCheckpoint()).rejects.toThrow("too large for checkpoints");

    const manyFiles = await addProject();
    for (let i = 0; i < 4001; i++)
      await addFile(`${i}.txt`, { content: "" }, undefined, manyFiles);
    await expect(createCheckpoint(undefined, manyFiles)).rejects.toThrow(
      "too large for checkpoints",
    );

    expect(backend.rows("checkpoints")).toEqual([]);
    expect(backend.rows("checkpointFiles")).toEqual([]);
  });

  it("does not change with the files it was taken from", async () => {
    const src = await addFolder("src");
    const file = await addFile("a.ts", { content: "one" }, src);
    await createCheckpoint();
    const before = structuredClone([
      backend.rows("checkpoints"),
      backend.rows("checkpointFiles"),
    ]);

    await backend.run(files.updateFile, { id: file, content: "two" });
    await backend.run(files.renameFile, { id: src, newName: "source" });
    await backend.run(files.deleteFile, { id: src });

    expect([
      backend.rows("checkpoints"),
      backend.rows("checkpointFiles"),
    ]).toEqual(before);
  });
});
describe("restore", () => {
  it("brings the captured tree back and keeps the ids of files that stayed", async () => {
    const src = await addFolder("src");
    const lib = await addFolder("lib", src);
    const same = await addFile("same.ts", { content: "same" }, src);
    const changed = await addFile("changed.ts", { content: "one" }, src);
    await addFile("deleted.ts", { content: "deep" }, lib);
    const checkpointId = await createCheckpoint();
    const before = readTree();

    await backend.run(files.updateFile, { id: changed, content: "two" });
    await backend.run(files.deleteFile, { id: lib });
    const newFolder = await addFolder("new");
    const newFile = await addFile("new.ts", { content: "new" }, newFolder);

    expect(await restoreCheckpoint(checkpointId)).toEqual({
      deletedFileIds: [newFile],
      deletedFolderIds: [newFolder],
    });
    expect(readTree()).toEqual(before);
    expect(backend.row("files", src)).toMatchObject({ updatedAt: 1 });
    expect(backend.row("files", same)).toMatchObject({ updatedAt: 1 });

    // An open tab ignores content that is older than what it saved last
    expect(backend.row("files", changed)?.content).toBe("one");
    expect(backend.row("files", changed)?.updatedAt).toBeGreaterThan(1);
    expect(backend.row("projects", projectId)?.updatedAt).toBeGreaterThan(1);
  });

  it("can be repeated, and the checkpoint is still there", async () => {
    const file = await addFile("a.ts", { content: "one" });
    const checkpointId = await createCheckpoint();

    for (const content of ["two", "three"]) {
      await backend.run(files.updateFile, { id: file, content });
      await restoreCheckpoint(checkpointId);
      expect(readTree()).toEqual(["a.ts: one"]);
    }

    const rows = backend.rows("files");
    expect(await restoreCheckpoint(checkpointId)).toEqual({
      deletedFileIds: [],
      deletedFolderIds: [],
    });
    expect(backend.rows("files")).toEqual(rows);
    expect(backend.rows("checkpoints")).toHaveLength(1);
  });

  it("leaves no duplicate siblings and merges folders with the same name", async () => {
    const first = await addFolder("src");
    const second = await addFolder("src");
    await addFile("a.ts", { content: "a" }, first);
    await addFile("b.ts", { content: "b" }, second);
    await addFile("b.ts", { content: "newer b" }, second);
    const checkpointId = await createCheckpoint();

    expect(backend.row("checkpoints", checkpointId)).toMatchObject({
      fileCount: 2,
      folderCount: 1,
    });

    await restoreCheckpoint(checkpointId);

    expect(readTree()).toEqual(["src/", "src/a.ts: a", "src/b.ts: newer b"]);
  });

  it("turns a file back into the folder it was", async () => {
    const docs = await addFolder("docs");
    await addFile("a.md", { content: "one" }, docs);
    const checkpointId = await createCheckpoint();

    await backend.run(files.deleteFile, { id: docs });
    const file = await addFile("docs", { content: "now a file" });

    expect(await restoreCheckpoint(checkpointId)).toEqual({
      deletedFileIds: [file],
      deletedFolderIds: [],
    });
    expect(readTree()).toEqual(["docs/", "docs/a.md: one"]);
  });

  it("creates folders before their children in whatever order the rows come", async () => {
    const src = await addFolder("src");
    const lib = await addFolder("lib", src);
    await addFile("a.ts", { content: "one" }, lib);
    const checkpointId = await createCheckpoint();
    backend.reverseRows("checkpointFiles");

    await backend.run(files.deleteFile, { id: src });
    await restoreCheckpoint(checkpointId);

    expect(readTree()).toEqual(["src/", "src/lib/", "src/lib/a.ts: one"]);
  });

  it("leaves out rows whose folder is gone", async () => {
    await addFile("lost.ts", { content: "lost" }, "files:gone");
    const checkpointId = await createCheckpoint();

    expect(backend.rows("checkpointFiles")).toEqual([]);

    await restoreCheckpoint(checkpointId);
    expect(backend.rows("files")).toEqual([]);
  });

  it("keeps a name that contains a slash", async () => {
    const src = await addFolder("src");
    await addFile("lib/a.ts", { content: "in src" }, src);
    await addFile("lib/a.ts", { content: "at the root" });
    const checkpointId = await createCheckpoint();

    for (const row of backend.rows("files").filter((row) => !row.parentId))
      await backend.run(files.deleteFile, { id: row._id });
    await restoreCheckpoint(checkpointId);

    expect(
      backend.rows("files").map(({ name, content }) => [name, content]),
    ).toEqual([
      ["lib/a.ts", "at the root"],
      ["src", undefined],
      ["lib/a.ts", "in src"],
    ]);
  });

  it("is refused while an import or a message is running", async () => {
    const file = await addFile("a.ts", { content: "one" });
    const checkpointId = await createCheckpoint();
    await backend.patch("files", file, { content: "two" });
    const addMessage = (status: string, project = projectId) =>
      backend.insert("messages", { projectId: project, status });

    await backend.patch("projects", projectId, { importStatus: "importing" });
    await expect(restoreCheckpoint(checkpointId)).rejects.toThrow(
      "import has finished",
    );
    await backend.patch("projects", projectId, { importStatus: "completed" });

    const message = await addMessage("processing");
    await expect(restoreCheckpoint(checkpointId)).rejects.toThrow(
      "A message is still being processed",
    );
    expect(readTree()).toEqual(["a.ts: two"]);

    await backend.patch("messages", message, { status: "cancelled" });
    await addMessage("completed");
    await addMessage("processing", await addProject());
    await restoreCheckpoint(checkpointId);
    expect(readTree()).toEqual(["a.ts: one"]);
  });

  it("is refused when the project has grown too large, before anything changes", async () => {
    const checkpointId = await createCheckpoint();
    for (let i = 0; i < 5; i++)
      await addFile(`${i}.txt`, { content: "x".repeat(1_000_000) });

    await expect(restoreCheckpoint(checkpointId)).rejects.toThrow(
      "too large for checkpoints",
    );
    expect(backend.rows("files")).toHaveLength(5);
  });

  // The backend above stops at the same limits as Convex, so this fails when
  // create accepts more than a restore can take
  it.each([
    ["text", 1, () => ({ content: "x".repeat(500_000) })],
    ["files", 500, () => ({ content: "" })],
    ["blobs", 100, (id: string) => ({ storageId: backend.addBlob(id) })],
  ])("can replace the largest tree of %s that create accepts", async (_, step, getData) => {
    let checkpointId = "";
    let before: string[] = [];
    let isAccepted = true;

    while (isAccepted) {
      const added: string[] = [];
      for (let i = 0; i < step; i++) {
        const name = `${backend.rows("files").length}`;
        added.push(await addFile(name, getData(`old ${name}`)));
      }

      try {
        checkpointId = await createCheckpoint();
        before = readTree();
      } catch {
        isAccepted = false;
        for (const id of added) await backend.run(files.deleteFile, { id });
      }
    }

    for (const row of backend.rows("files"))
      await backend.patch("files", row._id, {
        name: `other ${row.name}`,
        ...(row.storageId ? getData(`new ${row.name}`) : {}),
      });
    const { deletedFileIds } = await restoreCheckpoint(checkpointId);

    expect(before.length).toBeGreaterThan(step);
    expect(deletedFileIds).toHaveLength(before.length);
    expect(readTree()).toEqual(before);
    expect(backend.blobs().filter((id) => id.startsWith("new"))).toEqual([]);
  });
});

describe("binary files", () => {
  it.each([
    ["files.deleteFile", (id: string) => backend.run(files.deleteFile, { id })],
    [
      "system.deleteFile",
      (id: string) => backend.run(system.deleteFile, { internalKey, fileId: id }),
    ],
    [
      "system.cleanup",
      () => backend.run(system.cleanup, { internalKey, projectId }),
    ],
  ])("survive %s while a checkpoint needs them", async (_, deleteFile) => {
    const saved = { storageId: backend.addBlob("saved") };
    const file = await addFile("saved.png", saved);
    const checkpointId = await createCheckpoint();

    await deleteFile(file);
    expect(readTree()).toEqual([]);
    expect(backend.blobs()).toEqual(["saved"]);

    await restoreCheckpoint(checkpointId);
    expect(readTree()).toEqual(["saved.png: @saved"]);

    // Without a checkpoint the blob goes together with its file
    const unsaved = { storageId: backend.addBlob("unsaved") };
    await deleteFile(await addFile("unsaved.png", unsaved));
    expect(backend.blobs()).toEqual(["saved"]);
  });

  it("are deleted by a restore only when nothing else needs them", async () => {
    const file = await addFile("a.png", { storageId: backend.addBlob("first") });
    const checkpointId = await createCheckpoint("first");
    await backend.patch("files", file, { storageId: backend.addBlob("second") });
    await addFile("b.png", { storageId: backend.addBlob("in no checkpoint") });

    await restoreCheckpoint(checkpointId);
    expect(readTree()).toEqual(["a.png: @first"]);
    expect(backend.blobs()).toEqual(["first"]);

    await backend.patch("files", file, { storageId: backend.addBlob("third") });
    await createCheckpoint("third");
    await restoreCheckpoint(checkpointId);
    expect(backend.blobs()).toEqual(["first", "third"]);
  });

  it("can be replaced by text at the same path, and the other way round", async () => {
    const file = await addFile("a", { storageId: backend.addBlob("blob") });
    const withBlob = await createCheckpoint();
    await backend.patch("files", file, { storageId: undefined, content: "text" });
    const withText = await createCheckpoint();

    await restoreCheckpoint(withBlob);
    expect(backend.row("files", file)).toMatchObject({ storageId: "blob" });
    expect(backend.row("files", file)?.content).toBeUndefined();

    await restoreCheckpoint(withText);
    expect(backend.row("files", file)).toMatchObject({ content: "text" });
    expect(backend.row("files", file)?.storageId).toBeUndefined();
    expect(backend.blobs()).toEqual(["blob"]);
  });
});

describe("deleting a project", () => {
  const deleteProject = () =>
    backend.run(projects.deleteProject, { id: projectId });

  it("makes its checkpoints unreachable at once and then deletes them", async () => {
    await addFile("a.png", { storageId: backend.addBlob("saved") });
    const checkpointId = await createCheckpoint();
    await addFile("b.png", { storageId: backend.addBlob("in no checkpoint") });

    await deleteProject();

    expect(backend.blobs()).toEqual(["saved"]);
    await expect(createCheckpoint()).rejects.toThrow("Project not found");
    await expect(restoreCheckpoint(checkpointId)).rejects.toThrow(
      "Project not found",
    );
    await expect(
      backend.run(checkpoints.list, { projectId }),
    ).rejects.toThrow("Project not found");

    expect(await backend.runScheduled()).toBe(1);
    expect(backend.rows("checkpoints")).toEqual([]);
    expect(backend.rows("checkpointFiles")).toEqual([]);
    expect(backend.blobs()).toEqual([]);
  });

  it("takes several runs when the checkpoints do not fit into one", async () => {
    for (let i = 0; i < 4; i++)
      await addFile(`${i}.txt`, { content: "x".repeat(1_000_000) });
    for (let i = 0; i < 6; i++) await createCheckpoint();

    await deleteProject();

    expect(await backend.runScheduled()).toBeGreaterThan(1);
    expect(backend.rows("checkpoints")).toEqual([]);
    expect(backend.rows("checkpointFiles")).toEqual([]);
  });

  it("also splits up thousands of empty checkpoints", async () => {
    for (let i = 0; i < 4500; i++) await createCheckpoint();

    await deleteProject();

    expect(await backend.runScheduled()).toBe(2);
    expect(backend.rows("checkpoints")).toEqual([]);
  });

  it("does not touch another project, not even a blob that both use", async () => {
    const otherProject = await addProject();
    const other = { storageId: backend.addBlob("other") };
    await addFile("b.png", other, undefined, otherProject);
    const otherCheckpoint = await createCheckpoint("other", otherProject);
    const shared = { storageId: backend.addBlob("shared") };
    await addFile("a.png", shared, undefined, otherProject);
    await addFile("a.png", shared);
    await createCheckpoint();

    await deleteProject();
    await backend.runScheduled();

    expect(readTree(otherProject)).toEqual(["a.png: @shared", "b.png: @other"]);
    expect(backend.rows("checkpoints").map((row) => row._id)).toEqual([
      otherCheckpoint,
    ]);
    expect(backend.rows("checkpointFiles")).toHaveLength(1);
    expect(backend.blobs()).toEqual(["other", "shared"]);
  });

  it("carries on when a blob is already gone", async () => {
    await addFile("a.png", { storageId: "never stored" });
    await addFile("b.png", { storageId: backend.addBlob("lost later") });
    await createCheckpoint();
    backend.removeBlob("lost later");

    await deleteProject();
    await backend.runScheduled();

    expect(backend.rows("projects")).toEqual([]);
    expect(backend.rows("files")).toEqual([]);
    expect(backend.rows("checkpointFiles")).toEqual([]);
  });
});