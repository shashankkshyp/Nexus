import { beforeEach, describe, expect, it, vi } from "vitest";
import { getFunctionName, type FunctionReference } from "convex/server";

const send = vi.hoisted(() => vi.fn());

// The real mutations run against the in-memory tables below.
vi.mock("../../convex/_generated/server", () => ({
  mutation: (config: unknown) => config,
  query: (config: unknown) => config,
}));

vi.mock("@/lib/convex-client", () => ({
  convex: {
    mutation: (ref: FunctionReference<"mutation">, args: object) =>
      run(getFunctionName(ref).replace("system:", ""), args),
  },
}));

vi.mock("@/inngest/client", () => ({ inngest: { send } }));

let userId = "owner";

vi.mock("@clerk/nextjs/server", () => ({
  auth: async () => ({ userId }),
  clerkClient: async () => ({
    users: {
      getUserOauthAccessToken: async () => ({ data: [{ token: "secret-token" }] }),
    },
  }),
}));

import { POST } from "@/app/api/github/import/route";
import * as system from "../../convex/system";

type Row = { _id: string; table: string; [field: string]: unknown };
type Handler = (ctx: unknown, args: object) => Promise<unknown>;

let rows: Row[] = [];
let lastId = 0;

const ctx = {
  db: {
    get: async (_table: string, id: string) => rows.find((row) => row._id === id) ?? null,
    insert: async (table: string, fields: object) => {
      const _id = `${table}_${++lastId}`;
      rows.push({ ...fields, _id, table });
      return _id;
    },
    delete: async (_table: string, id: string) => {
      rows = rows.filter((row) => row._id !== id);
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
        return { first: async () => found[0] ?? null };
      },
    }),
  },
};

const run = (name: string, args: object) =>
  (system as unknown as Record<string, { handler: Handler }>)[name].handler(ctx, args);

const projects = () => rows.filter((row) => row.table === "projects");

const ATTEMPT = "3f0c8a52-5a0e-4c52-9a39-0b6a5d1f7c11";
const OTHER_ATTEMPT = "9b1d2c64-7c1b-4d0a-8f0e-2a4b6c8d0e12";

const importRepo = (importAttemptId?: string) =>
  POST(
    new Request("http://localhost:3000/api/github/import", {
      method: "POST",
      body: JSON.stringify({ url: "https://github.com/octocat/Hello-World", importAttemptId }),
    }),
  );

beforeEach(() => {
  rows = [];
  userId = "owner";
  send.mockReset().mockResolvedValue({ ids: ["event"] });
  vi.spyOn(console, "error").mockReset();
});

describe("GitHub import dispatch", () => {
  it("creates the project and sends the attempt with the event", async () => {
    const response = await importRepo(ATTEMPT);

    const [project] = projects();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      success: true,
      projectId: project._id,
      eventId: "event",
    });
    expect(project).toMatchObject({ name: "Hello-World", ownerId: "owner", importStatus: "importing" });
    expect(send).toHaveBeenCalledExactlyOnceWith({
      id: `github-import-${project._id}`,
      name: "github/import.repo",
      data: {
        owner: "octocat",
        repo: "Hello-World",
        projectId: project._id,
        userId: "owner",
        importAttemptId: ATTEMPT,
      },
    });
  });

  it("removes the project when the event can't be sent", async () => {
    send.mockRejectedValue(
      Object.assign(new Error("fetch failed"), { headers: { authorization: "secret-token" } }),
    );

    const response = await importRepo(ATTEMPT);

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({
      error: "Unable to start the import. Please try again.",
    });
    expect(projects()).toEqual([]);
    expect(vi.mocked(console.error).mock.calls).toEqual([
      ["Failed to dispatch GitHub import:", "Error fetch failed"],
    ]);
  });

  it("starts over with one project when a failed attempt is repeated", async () => {
    send.mockRejectedValueOnce(new Error("fetch failed"));

    await importRepo(ATTEMPT);
    const response = await importRepo(ATTEMPT);

    expect(response.status).toBe(200);
    expect(projects()).toHaveLength(1);
    // The first event may still arrive, so the new project needs an id of its own.
    const [[first], [second]] = send.mock.calls;
    expect(second.id).not.toBe(first.id);
  });

  it("returns the same project when the first answer never arrived", async () => {
    const first = await (await importRepo(ATTEMPT)).json();
    const second = await (await importRepo(ATTEMPT)).json();

    expect(second.projectId).toBe(first.projectId);
    expect(projects()).toHaveLength(1);
    const [[firstEvent], [secondEvent]] = send.mock.calls;
    expect(secondEvent.id).toBe(firstEvent.id);
  });

  it("keeps attempts and users apart", async () => {
    await importRepo(ATTEMPT);
    await importRepo(OTHER_ATTEMPT);
    await importRepo();
    await importRepo();
    userId = "someone-else";
    await importRepo(ATTEMPT);

    expect(projects()).toHaveLength(5);
    expect(new Set(projects().map((project) => project.importAttemptId)).size).toBe(4);
  });

  it("refuses an attempt id that isn't a UUID", async () => {
    const response = await importRepo("1");

    expect(response.status).toBe(400);
    expect(projects()).toEqual([]);
    expect(send).not.toHaveBeenCalled();
  });

  it.each([
    ["has files", () => rows.push({ _id: "file", table: "files", projectId: projects()[0]._id })],
    ["reports progress", () => Object.assign(projects()[0], { importProgress: { processedFiles: 0 } })],
    ["is completed", () => Object.assign(projects()[0], { importStatus: "completed" })],
  ])("keeps a project that already %s", async (_state, start) => {
    // The event arrived, but the connection broke before Inngest's answer did.
    send.mockImplementation(async () => {
      start();
      throw new Error("socket hang up");
    });

    expect((await importRepo(ATTEMPT)).status).toBe(500);
    expect(projects()).toHaveLength(1);

    send.mockReset().mockResolvedValue({ ids: ["event"] });
    expect((await importRepo(ATTEMPT)).status).toBe(200);
    expect(projects()).toHaveLength(1);
  });
});

describe("discardImport", () => {
  it("needs the internal key", async () => {
    await importRepo(ATTEMPT);

    await expect(
      run("discardImport", { internalKey: "wrong", projectId: projects()[0]._id }),
    ).rejects.toThrow();
    expect(projects()).toHaveLength(1);
  });
});
