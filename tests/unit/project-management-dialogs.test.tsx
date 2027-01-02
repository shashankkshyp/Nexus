// @vitest-environment jsdom
import React from "react";
import { HTTPError } from "ky";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import { TooltipProvider } from "@/components/ui/tooltip";

const mockPost = vi.fn();
const mockPush = vi.fn();
const mockToast = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn() }));
const mockOpenUserProfile = vi.fn();
const mockRenameProject = vi.fn();
const mockDeleteProject = vi.fn();
const mockUpdateProjectSettings = vi.fn();
let currentProjects: Array<{
  _id: string;
  name: string;
  importStatus?: "completed" | "failed" | "importing";
}> = [];
let currentPaginationStatus:
  | "LoadingFirstPage"
  | "CanLoadMore"
  | "LoadingMore"
  | "Exhausted" = "Exhausted";
let projectsQueryError: Error | null = null;
const mockLoadMore = vi.fn();
const mockUseProjectsPaginated = vi.fn();

vi.mock("ky", () => ({
  default: { post: (...args: unknown[]) => mockPost(...args) },
  HTTPError: class HTTPError extends Error {
    response: Response;
    constructor(response: Response, _request: Request, _options: unknown) {
      super("HTTPError");
      this.response = response;
    }
  },
}));
vi.mock("sonner", () => ({ toast: mockToast }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: mockPush }) }));
vi.mock("@clerk/nextjs", () => ({
  useClerk: () => ({ openUserProfile: mockOpenUserProfile }),
  UserButton: () => null,
}));

vi.mock("next/font/google", () => ({
  Poppins: () => ({ className: "mock-poppins" }),
}));

let currentProject = { _id: "project_1", name: "Current project", updatedAt: 1 };
vi.mock("@/features/projects/hooks/use-projects", () => ({
  PROJECTS_PAGE_SIZE: 20,
  useProject: () => currentProject,
  useRenameProject: () => mockRenameProject,
  useProjects: () => currentProjects,
  useProjectsPaginated: (opts: unknown) => {
    mockUseProjectsPaginated(opts);
    if (projectsQueryError) {
      throw projectsQueryError;
    }
    return {
      results: currentProjects,
      status: currentPaginationStatus,
      loadMore: mockLoadMore,
      isLoading:
        currentPaginationStatus === "LoadingFirstPage" ||
        currentPaginationStatus === "LoadingMore",
    };
  },
  useDeleteProject: () => mockDeleteProject,
  useUpdateProjectSettings: () => mockUpdateProjectSettings,
}));

import { DeleteProjectDialog } from "@/features/projects/components/delete-project-dialog";
import { NewProjectDialog } from "@/features/projects/components/new-project-dialog";
import { ImportGithubDialog } from "@/features/projects/components/import-github-dialog";
import { Navbar } from "@/features/projects/components/navbar";
import { ProjectsCommandDialog } from "@/features/projects/components/projects-command-dialog";
import { ProjectSettingsDialog } from "@/features/projects/components/project-settings-dialog";

const settleKy = (value: unknown) => ({ json: vi.fn().mockResolvedValue(value) });

describe("project creation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockPost.mockReturnValue(settleKy({ projectId: "project_new" }));
  });

  it("submits the trimmed prompt with the correct payload and navigates", async () => {
    render(<NewProjectDialog open onOpenChange={vi.fn()} />);
    const input = screen.getByPlaceholderText("Ask Nexus to build...");
    expect(input).toHaveFocus();
    fireEvent.change(input, { target: { value: "  Build a dashboard  " } });
    fireEvent.submit(input.closest("form")!);

    await waitFor(() => expect(mockPost).toHaveBeenCalledWith(
      "/api/projects/create-with-prompt",
      { json: { prompt: "Build a dashboard" } },
    ));
    expect(mockPush).toHaveBeenCalledWith("/projects/project_new");
  });

  it("rejects an empty prompt without calling the backend", () => {
    render(<NewProjectDialog open onOpenChange={vi.fn()} />);
    const input = screen.getByPlaceholderText("Ask Nexus to build...");
    fireEvent.change(input, { target: { value: "   " } });
    fireEvent.submit(input.closest("form")!);
    expect(mockPost).not.toHaveBeenCalled();
  });

  it("disables the prompt while submission is pending", async () => {
    mockPost.mockReturnValue({ json: () => new Promise(() => {}) });
    render(<NewProjectDialog open onOpenChange={vi.fn()} />);
    const input = screen.getByPlaceholderText("Ask Nexus to build...");
    fireEvent.change(input, { target: { value: "Build it" } });
    fireEvent.submit(input.closest("form")!);
    await waitFor(() => expect(input).toBeDisabled());
  });

  it("reports a mutation failure", async () => {
    mockPost.mockRejectedValueOnce(new Error("create failed"));
    render(<NewProjectDialog open onOpenChange={vi.fn()} />);
    const input = screen.getByPlaceholderText("Ask Nexus to build...");
    fireEvent.change(input, { target: { value: "Build it" } });
    fireEvent.submit(input.closest("form")!);
    await waitFor(() => expect(mockToast.error).toHaveBeenCalledWith("Unable to create project"));
  });

  it.each([
    {
      label: "400 invalid request body",
      response: () => Response.json({ error: "Invalid request body" }, { status: 400 }),
      expected: "Please enter a valid project prompt and try again.",
    },
    {
      label: "400 empty prompt message",
      response: () => Response.json({ error: "Prompt cannot be empty" }, { status: 400 }),
      expected: "Prompt cannot be empty.",
    },
    {
      label: "400 unrecognized error text falls back safely",
      response: () => Response.json({ error: "ZodError at route.ts:40" }, { status: 400 }),
      expected: "Unable to create project",
    },
    {
      label: "400 malformed non-JSON body falls back safely",
      response: () => new Response("not-json", { status: 400 }),
      expected: "Unable to create project",
    },
    {
      label: "401 unauthorized",
      response: () => Response.json({ error: "Unauthorized" }, { status: 401 }),
      expected: "Please sign in to create a project.",
    },
    {
      label: "429 rate limit preserves Retry-After guidance",
      response: () => new Response(null, { status: 429, headers: { "Retry-After": "30" } }),
      expected: "AI usage limit reached. Try again in 30 seconds.",
    },
    {
      label: "500 missing internal key hides configuration detail",
      response: () => Response.json({ error: "Internal key not configured" }, { status: 500 }),
      expected: "Project creation is temporarily unavailable. Please try again later.",
    },
    {
      label: "500 server/Inngest failure hides stack traces",
      response: () => Response.json({ error: "Error: inngest.send failed at route.ts:90" }, { status: 500 }),
      expected: "Project creation is temporarily unavailable. Please try again later.",
    },
    {
      label: "unknown HTTP status uses generic fallback",
      response: () => Response.json({ error: "Upstream gateway details" }, { status: 502 }),
      expected: "Unable to create project",
    },
  ])("maps HTTP failure safely: $label", async ({ response, expected }) => {
    const httpError = new HTTPError(
      response(),
      new Request("https://nexus.local/api/projects/create-with-prompt"),
      {} as ConstructorParameters<typeof HTTPError>[2],
    );
    mockPost.mockReturnValueOnce({ json: vi.fn().mockRejectedValueOnce(httpError) });
    const onOpenChange = vi.fn();

    render(<NewProjectDialog open onOpenChange={onOpenChange} />);
    const input = screen.getByPlaceholderText("Ask Nexus to build...");
    fireEvent.change(input, { target: { value: "Build it" } });
    fireEvent.submit(input.closest("form")!);

    await waitFor(() => expect(mockToast.error).toHaveBeenCalledWith(expected));
    expect(mockPush).not.toHaveBeenCalled();
    expect(onOpenChange).not.toHaveBeenCalled();
  });
});

describe("GitHub import dialog", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockPost.mockReturnValue(settleKy({ projectId: "project_imported" }));
  });

  it.each(["https://github.com/owner/repo", "https://github.com/owner/repo.git"])(
    "previews and confirms a valid repository URL: %s",
    async (url) => {
      const preview = {
        success: true,
        owner: "owner",
        repo: "repo",
        defaultBranch: "main",
        fileCount: 1,
        sampleFiles: ["README.md"],
      };
      const onOpenChange = vi.fn();
      mockPost
        .mockReturnValueOnce(settleKy(preview))
        .mockReturnValueOnce(settleKy({
          success: true,
          projectId: "project_imported",
          eventId: "event_1",
        }));

      render(<ImportGithubDialog open onOpenChange={onOpenChange} />);
      const input = screen.getByLabelText("Repository URL");
      expect(input).toHaveFocus();
      fireEvent.change(input, { target: { value: url } });
      fireEvent.submit(input.closest("form")!);

      await waitFor(() => expect(mockPost).toHaveBeenNthCalledWith(
        1,
        "/api/github/preview",
        { json: { url } },
      ));
      fireEvent.click(await screen.findByRole("button", { name: "Confirm Import" }));
      await waitFor(() => expect(mockPost).toHaveBeenNthCalledWith(
        2,
        "/api/github/import",
        { json: { url } },
      ));
      await waitFor(() => expect(mockPush).toHaveBeenCalledWith("/projects/project_imported"));
      expect(onOpenChange).toHaveBeenCalledWith(false);
    },
  );

  it.each(["", "not-a-url"])(
    "rejects an invalid or empty repository URL: %s",
    async (url) => {
      render(<ImportGithubDialog open onOpenChange={vi.fn()} />);
      const input = screen.getByLabelText("Repository URL");
      fireEvent.change(input, { target: { value: url } });
      fireEvent.submit(input.closest("form")!);
      await waitFor(() => expect(screen.getByText("Please enter a valid URL")).toBeInTheDocument());
      expect(mockPost).not.toHaveBeenCalled();
    },
  );

  it("shows pending state and does not submit twice after preview", async () => {
    const preview = {
      success: true,
      owner: "owner",
      repo: "repo",
      defaultBranch: "main",
      fileCount: 1,
      sampleFiles: ["README.md"],
    };
    mockPost
      .mockReturnValueOnce(settleKy(preview))
      .mockReturnValueOnce({ json: () => new Promise(() => {}) });

    render(<ImportGithubDialog open onOpenChange={vi.fn()} />);
    const input = screen.getByLabelText("Repository URL");
    fireEvent.change(input, { target: { value: "https://github.com/owner/repo" } });
    fireEvent.click(screen.getByRole("button", { name: "Import" }));

    fireEvent.click(await screen.findByRole("button", { name: "Confirm Import" }));
    const importingButton = await screen.findByRole("button", { name: "Importing..." });
    expect(importingButton).toBeDisabled();
    fireEvent.click(importingButton);
    expect(mockPost).toHaveBeenCalledTimes(2);
  });

  it("cancels without triggering the mutation", () => {
    const onOpenChange = vi.fn();
    render(<ImportGithubDialog open onOpenChange={onOpenChange} />);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(mockPost).not.toHaveBeenCalled();
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("keeps the dialog open, shows an accessible error, and preserves the URL after failure", async () => {
    const onOpenChange = vi.fn();
    mockPost.mockReturnValueOnce({
      json: vi.fn().mockRejectedValue(new Error("import failed")),
    });
    render(<ImportGithubDialog open onOpenChange={onOpenChange} />);

    const input = screen.getByLabelText("Repository URL");
    const url = "https://github.com/owner/repo";
    fireEvent.change(input, { target: { value: url } });
    fireEvent.submit(input.closest("form")!);

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Unable to import repository");
    expect(alert).toHaveAttribute("id", "github-import-request-error");
    expect(input).toHaveAttribute("aria-describedby", "github-import-request-error");
    expect(input).toHaveValue(url);
    await waitFor(() => expect(input).toBeEnabled());
    expect(screen.getByRole("button", { name: "Import" })).toBeEnabled();
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(mockToast.error).not.toHaveBeenCalled();
  });

  it("clears the preview error on retry and confirms the successful import", async () => {
    const onOpenChange = vi.fn();
    let resolveImport: ((value: unknown) => void) | undefined;
    const preview = {
      success: true,
      owner: "owner",
      repo: "repo",
      defaultBranch: "main",
      fileCount: 1,
      sampleFiles: ["README.md"],
    };
    mockPost
      .mockReturnValueOnce({
        json: vi.fn().mockRejectedValue(new Error("first preview failed")),
      })
      .mockReturnValueOnce(settleKy(preview))
      .mockReturnValueOnce({
        json: () => new Promise((resolve) => {
          resolveImport = resolve;
        }),
      });

    render(<ImportGithubDialog open onOpenChange={onOpenChange} />);
    const input = screen.getByLabelText("Repository URL");
    const url = "https://github.com/owner/repo";
    fireEvent.change(input, { target: { value: url } });
    fireEvent.submit(input.closest("form")!);

    expect(await screen.findByRole("alert")).toHaveTextContent("Unable to import repository");
    expect(input).toHaveValue(url);
    await waitFor(() => expect(input).toBeEnabled());

    fireEvent.click(screen.getByRole("button", { name: "Import" }));
    await waitFor(() => expect(mockPost).toHaveBeenCalledTimes(2));
    fireEvent.click(await screen.findByRole("button", { name: "Confirm Import" }));
    await waitFor(() => expect(mockPost).toHaveBeenCalledTimes(3));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    resolveImport?.({
      success: true,
      projectId: "project_imported",
      eventId: "event_1",
    });
    await waitFor(() => expect(mockPush).toHaveBeenCalledWith("/projects/project_imported"));
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("keeps GitHub connection failures inside the dialog with a connect action", async () => {
    const onOpenChange = vi.fn();
    const response = {
      json: vi.fn().mockResolvedValue({ error: "GitHub not connected" }),
    } as unknown as Response;
    mockPost.mockReturnValueOnce({
      json: vi.fn().mockRejectedValue(new HTTPError(response, new Request("https://github.com"), {} as ConstructorParameters<typeof HTTPError>[2])),
    });

    render(<ImportGithubDialog open onOpenChange={onOpenChange} />);
    const input = screen.getByLabelText("Repository URL");
    fireEvent.change(input, { target: { value: "https://github.com/owner/repo" } });
    fireEvent.submit(input.closest("form")!);

    expect(await screen.findByRole("alert")).toHaveTextContent("Your GitHub account is not connected");
    const connectButton = screen.getByRole("button", { name: "Connect GitHub" });
    expect(connectButton).toBeInTheDocument();
    fireEvent.click(connectButton);
    expect(mockOpenUserProfile).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(input).toBeEnabled());
    expect(onOpenChange).not.toHaveBeenCalled();
  });

  it("allows cancellation after a failed import", async () => {
    const onOpenChange = vi.fn();
    mockPost.mockReturnValueOnce({
      json: vi.fn().mockRejectedValue(new Error("import failed")),
    });
    render(<ImportGithubDialog open onOpenChange={onOpenChange} />);

    const input = screen.getByLabelText("Repository URL");
    fireEvent.change(input, { target: { value: "https://github.com/owner/repo" } });
    fireEvent.submit(input.closest("form")!);
    await screen.findByRole("alert");

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });
});

describe("project rename", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    currentProject = { _id: "project_1", name: "Current project", updatedAt: 1 };
    mockRenameProject.mockResolvedValue(undefined);
  });

  const startRename = () => {
    render(
      <TooltipProvider>
        <Navbar projectId={"project_1" as never} />
      </TooltipProvider>,
    );
    fireEvent.click(screen.getByText("Current project"));
    return screen.getByDisplayValue("Current project");
  };

  it("renames an existing project with the trimmed name", async () => {
    const input = startRename();
    fireEvent.change(input, { target: { value: "  Renamed project " } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(mockRenameProject).toHaveBeenCalledWith({ id: "project_1", name: "Renamed project" }));
  });

  it("does not submit an empty or unchanged name", () => {
    const input = startRename();
    fireEvent.change(input, { target: { value: "   " } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(mockRenameProject).not.toHaveBeenCalled();
    expect(mockToast.error).toHaveBeenCalledWith("Project name cannot be empty");
  });

  it("rejects oversized names and allows correcting them", async () => {
    const input = startRename();
    fireEvent.change(input, { target: { value: "x".repeat(101) } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(mockRenameProject).not.toHaveBeenCalled();
    expect(mockToast.error).toHaveBeenCalledWith("Project name must be at most 100 characters");
    fireEvent.change(input, { target: { value: " " + "x".repeat(100) + " " } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(mockRenameProject).toHaveBeenCalledWith({ id: "project_1", name: "x".repeat(100) }));
  });

  it("preserves the current name and reports a failed rename", async () => {
    mockRenameProject.mockRejectedValueOnce(new Error("rename failed"));
    const input = startRename();
    fireEvent.change(input, { target: { value: "Failed rename" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(mockToast.error).toHaveBeenCalledWith("rename failed"));
    expect(screen.getByDisplayValue("Current project")).toBeInTheDocument();
  });

  it("prevents duplicate submissions while rename is pending", async () => {
    mockRenameProject.mockReturnValue(new Promise(() => {}));
    const input = startRename();
    fireEvent.change(input, { target: { value: "Renamed project" } });
    fireEvent.keyDown(input, { key: "Enter" });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(mockRenameProject).toHaveBeenCalledTimes(1);
    expect(input).toBeDisabled();
    expect(input).toHaveValue("Renamed project");
    await waitFor(() => expect(mockRenameProject).toHaveBeenCalledTimes(1));
  });
});

it("labels the delete confirmation input and requires an exact project name", () => {
  render(
    <DeleteProjectDialog
      open
      onOpenChange={vi.fn()}
      projectName="Current project"
      onConfirm={vi.fn()}
    />,
  );

  expect(screen.getByRole("alertdialog", { name: "Delete project" }))
    .toHaveAccessibleDescription(/permanently delete the project Current project/);
  const input = screen.getByRole("textbox", {
    name: "To confirm, type Current project below:",
  });
  const submit = screen.getByRole("button", { name: "Delete project" });
  expect(submit).toBeDisabled();
  fireEvent.change(input, { target: { value: "current project" } });
  expect(submit).toBeDisabled();
  fireEvent.change(input, { target: { value: "Current project" } });
  expect(submit).toBeEnabled();
});

describe("project dialog initial focus", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    currentProject = { _id: "project_1", name: "Current project", updatedAt: 1 };
    currentProjects = [];
    currentPaginationStatus = "Exhausted";
    projectsQueryError = null;
  });

  it("focuses the project command search input", async () => {
    render(<ProjectsCommandDialog open onOpenChange={vi.fn()} />);
    const search = await screen.findByRole("combobox");
    expect(search).toHaveAttribute("placeholder", "Search projects...");
    expect(search).toHaveFocus();
  });

  it("renders loading, empty, load more, and end-of-list states in ProjectsCommandDialog", async () => {
    currentPaginationStatus = "LoadingFirstPage";
    const { rerender } = render(
      <ProjectsCommandDialog open onOpenChange={vi.fn()} />,
    );
    expect(screen.getByRole("status")).toHaveTextContent("Loading projects...");

    currentPaginationStatus = "Exhausted";
    currentProjects = [];
    rerender(<ProjectsCommandDialog open onOpenChange={vi.fn()} />);
    expect(screen.getByText("No projects found.")).toBeInTheDocument();

    currentProjects = [
      { _id: "p1", name: "Alpha" },
      { _id: "p2", name: "Beta", importStatus: "completed" },
    ];
    currentPaginationStatus = "CanLoadMore";
    rerender(<ProjectsCommandDialog open onOpenChange={vi.fn()} />);
    expect(screen.getByText("Alpha")).toBeInTheDocument();
    expect(screen.getByText("Beta")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Load more projects" }));
    expect(mockLoadMore).toHaveBeenCalledWith(20);

    currentPaginationStatus = "Exhausted";
    rerender(<ProjectsCommandDialog open onOpenChange={vi.fn()} />);
    expect(screen.getByText("Showing all 2 projects")).toBeInTheDocument();
  });

  it("handles query errors and retries in ProjectsCommandDialog", async () => {
    const consoleErrorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});
    projectsQueryError = new Error("Query failed");

    render(<ProjectsCommandDialog open onOpenChange={vi.fn()} />);
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Unable to load projects.",
    );

    projectsQueryError = null;
    currentProjects = [{ _id: "p1", name: "Recovered Project" }];
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("Recovered Project")).toBeInTheDocument();

    consoleErrorSpy.mockRestore();
  });

  it("focuses the project settings heading", async () => {
    render(
      <ProjectSettingsDialog
        projectId={"project_1" as never}
        open
        onOpenChange={vi.fn()}
      />
    );
    const heading = await screen.findByRole("heading", {
      name: "Project Settings",
    });
    expect(heading).toHaveAttribute("tabindex", "-1");
    expect(heading).toHaveFocus();
  });

  it("shows an accessible saved badge after project settings are updated", async () => {
    mockUpdateProjectSettings.mockResolvedValueOnce(undefined);
    render(
      <ProjectSettingsDialog
        projectId={"project_1" as never}
        open
        onOpenChange={vi.fn()}
      />
    );

    fireEvent.change(screen.getByLabelText("Install command"), {
      target: { value: "pnpm install" },
    });
    fireEvent.change(screen.getByLabelText("Development command"), {
      target: { value: "pnpm dev" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save settings" }));

    await waitFor(() => {
      expect(mockUpdateProjectSettings).toHaveBeenCalledWith({
        id: "project_1",
        settings: {
          installCommand: "pnpm install",
          devCommand: "pnpm dev",
        },
      });
    });
    expect(await screen.findByRole("status")).toHaveTextContent("Saved");
  });
});
