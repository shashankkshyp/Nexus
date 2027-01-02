// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  capturedUpdate: null as
    | null
    | ((store: FakeLocalStore, args: { name: string }) => void),
}));

vi.mock("convex/react", () => ({
  useMutation: () => ({
    withOptimisticUpdate: (
      update: (store: FakeLocalStore, args: { name: string }) => void,
    ) => {
      mocks.capturedUpdate = update;
      return async () => {};
    },
  }),
  usePaginatedQuery: () => ({
    results: [],
    status: "Exhausted",
    loadMore: () => {},
  }),
  useQuery: () => undefined,
}));

import {
  PROJECTS_PAGE_SIZE,
  matchesProjectSearch,
  useCreateProject,
} from "@/features/projects/hooks/use-projects";

interface FakePage {
  _id: string;
  _creationTime: number;
  name: string;
  ownerId: string;
  updatedAt: number;
}

interface FakeQuery {
  args: Record<string, unknown>;
  value: { page: FakePage[] };
}

interface FakeLocalStore {
  getQuery: () => undefined;
  getAllQueries: () => FakeQuery[];
  setQuery: ReturnType<typeof vi.fn>;
}

const buildFirstPage = () =>
  Array.from({ length: PROJECTS_PAGE_SIZE }, (_, index) => ({
    _id: `proj_${index}`,
    _creationTime: index,
    name: `Project ${index}`,
    ownerId: "anonymous",
    updatedAt: index,
  }));

const buildStore = (queries: FakeQuery[]): FakeLocalStore => ({
  getQuery: () => undefined,
  getAllQueries: () => queries,
  setQuery: vi.fn(),
});

describe("matchesProjectSearch (Convex full-text semantics)", () => {
  it("matches final-token prefixes like as-you-type search", () => {
    expect(matchesProjectSearch("My Project", "proj")).toBe(true);
    expect(matchesProjectSearch("My Project", "my proj")).toBe(true);
  });

  it("does not match substrings that are not token prefixes", () => {
    expect(matchesProjectSearch("My Project", "ject")).toBe(false);
    expect(matchesProjectSearch("My Project", "zzz")).toBe(false);
  });

  it("treats an empty query as matching everything", () => {
    expect(matchesProjectSearch("My Project", "   ")).toBe(true);
  });
});

describe("useCreateProject optimistic paginated updates", () => {
  beforeEach(() => {
    mocks.capturedUpdate = null;
  });

  it("trims the optimistic first page to the declared page size", () => {
    useCreateProject();
    const store = buildStore([
      {
        args: {
          paginationOpts: { cursor: null, numItems: PROJECTS_PAGE_SIZE },
        },
        value: { page: buildFirstPage() },
      },
    ]);

    mocks.capturedUpdate?.(store, { name: "Fresh Project" });

    expect(store.setQuery).toHaveBeenCalledTimes(1);
    const updated = store.setQuery.mock.calls[0][2] as { page: FakePage[] };
    expect(updated.page).toHaveLength(PROJECTS_PAGE_SIZE);
    expect(updated.page[0].name).toBe("Fresh Project");
  });

  it("skips insertion when the active search would not match the new name", () => {
    useCreateProject();
    const store = buildStore([
      {
        args: { paginationOpts: { cursor: null }, search: "zzz" },
        value: { page: [] },
      },
    ]);

    mocks.capturedUpdate?.(store, { name: "Fresh Project" });

    expect(store.setQuery).not.toHaveBeenCalled();
  });

  it("inserts when the active search matches the new name", () => {
    useCreateProject();
    const store = buildStore([
      {
        args: { paginationOpts: { cursor: null }, search: "fres" },
        value: { page: [] },
      },
    ]);

    mocks.capturedUpdate?.(store, { name: "Fresh Project" });

    expect(store.setQuery).toHaveBeenCalledTimes(1);
  });
});
