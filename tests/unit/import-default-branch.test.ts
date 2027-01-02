import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NonRetriableError } from "inngest";

const github = vi.hoisted(() => ({
  getRepo: vi.fn(),
  getTree: vi.fn(),
}));
const mutation = vi.hoisted(() => vi.fn());

vi.mock("octokit", () => ({
  Octokit: class {
    rest = {
      repos: { get: github.getRepo },
      git: {
        getTree: github.getTree,
        getBlob: async () => ({
          data: { content: Buffer.from("content").toString("base64") },
        }),
      },
    };
  },
}));

vi.mock("@clerk/nextjs/server", () => ({
  auth: async () => ({ userId: "owner" }),
  clerkClient: async () => ({
    users: {
      getUserOauthAccessToken: async () => ({ data: [{ token: "test-token" }] }),
    },
  }),
}));

vi.mock("@/inngest/client", () => ({
  inngest: {
    createFunction: (_config: unknown, _trigger: unknown, handler: unknown) => handler,
  },
}));

vi.mock("@/lib/convex-client", () => ({
  convex: { query: async () => ({ ownerId: "owner" }), mutation },
}));

import { POST as previewPOST } from "@/app/api/github/preview/route";
import { importGithubRepo } from "@/features/projects/inngest/import-github-repo";

const steps: string[] = [];

const runImport = () =>
  (importGithubRepo as unknown as (args: object) => Promise<unknown>)({
    event: { data: { owner: "o", repo: "r", projectId: "project", userId: "owner" } },
    step: {
      run: (name: string, fn: () => unknown) => {
        steps.push(name);
        return fn();
      },
    },
  });

const importError = (): Promise<Error> =>
  runImport().then(
    () => {
      throw new Error("The import did not fail");
    },
    (error) => error,
  );

const httpError = (status: number, message: string) =>
  Object.assign(new Error(message), {
    status,
    request: { headers: { authorization: "token test-token" } },
  });

beforeEach(() => {
  steps.length = 0;
  mutation.mockReset();
  github.getRepo.mockReset().mockResolvedValue({
    data: { default_branch: "release/2.x", owner: { login: "o" }, name: "r" },
  });
  github.getTree.mockReset().mockResolvedValue({
    data: { tree: [{ path: "README.md", type: "blob", sha: "1" }] },
  });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("GitHub import default branch", () => {
  it("imports a default branch that is neither main nor master", async () => {
    expect(await runImport()).toMatchObject({ importedFiles: 1, failedFiles: 0 });

    expect(github.getRepo).toHaveBeenCalledWith({ owner: "o", repo: "r" });
    expect(github.getTree).toHaveBeenCalledTimes(1);
    expect(github.getTree).toHaveBeenCalledWith({
      owner: "o",
      repo: "r",
      tree_sha: "release/2.x",
      recursive: "1",
    });
  });

  it("reads the same tree as the preview", async () => {
    const response = await previewPOST(
      new Request("http://localhost:3000/api/github/preview", {
        method: "POST",
        body: JSON.stringify({ url: "https://github.com/o/r" }),
      }),
    );
    await runImport();

    expect(await response.json()).toMatchObject({ defaultBranch: "release/2.x" });
    const [[preview], [imported]] = github.getTree.mock.calls;
    expect(imported).toEqual(preview);
  });

  it.each([
    [401, "Bad credentials", /reconnect your GitHub account/],
    [403, "Resource protected by organization SAML enforcement", /o\/r was not found on GitHub, or your account cannot access it/],
    [404, "Not Found", /o\/r was not found on GitHub, or your account cannot access it/],
  ])("explains a %i on the branch lookup and leaves the project alone", async (status, message, expected) => {
    github.getRepo.mockRejectedValue(httpError(status, message));

    const error = await importError();

    expect(error).toBeInstanceOf(NonRetriableError);
    expect(error.message).toMatch(expected);
    expect(error.cause).toBeUndefined();
    expect(github.getRepo).toHaveBeenCalledTimes(1);
    expect(github.getTree).not.toHaveBeenCalled();
    expect(steps.at(-1)).toBe("resolve-default-branch");
    expect(mutation).not.toHaveBeenCalled();
  });

  it.each([
    [404, "Not Found"],
    [409, "Git Repository is empty."],
  ])("explains a %i on the tree without trying another branch", async (status, message) => {
    github.getTree.mockRejectedValue(httpError(status, message));

    const error = await importError();

    expect(error).toBeInstanceOf(NonRetriableError);
    expect(error.message).toMatch(/Default branch 'release\/2\.x' was not found on o\/r/);
    expect(github.getTree).toHaveBeenCalledTimes(1);
  });

  it.each(["getRepo", "getTree"] as const)("retries %s when GitHub limits the rate", async (call) => {
    vi.useFakeTimers();
    github[call].mockRejectedValueOnce(httpError(403, "API rate limit exceeded"));

    const result = runImport();
    await vi.runAllTimersAsync();

    expect(await result).toMatchObject({ importedFiles: 1 });
    expect(github[call]).toHaveBeenCalledTimes(2);
    for (const [args] of github.getTree.mock.calls) {
      expect(args.tree_sha).toBe("release/2.x");
    }
  });

  it("leaves a rate limit that doesn't clear for Inngest to retry", async () => {
    vi.useFakeTimers();
    const limited = httpError(403, "API rate limit exceeded");
    github.getRepo.mockRejectedValue(limited);

    const result = importError();
    await vi.runAllTimersAsync();

    expect(await result).toBe(limited);
    expect(github.getRepo).toHaveBeenCalledTimes(4);
  });
});
