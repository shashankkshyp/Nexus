// @vitest-environment jsdom
import React from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import { ConvexError } from "convex/values";
import { format } from "date-fns";

import { TooltipProvider } from "@/components/ui/tooltip";
import { useEditorStore } from "@/features/editor/store/use-editor-store";
import { Doc, Id } from "@/../convex/_generated/dataModel";

const mockCreate = vi.fn();
const mockRestore = vi.fn();
const mockToast = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn() }));
let mockCheckpoints: Doc<"checkpoints">[] | Error | undefined;

vi.mock("@/features/projects/hooks/use-checkpoints", () => ({
  useCheckpoints: () => mockCheckpoints,
  useCreateCheckpoint: () => mockCreate,
  useRestoreCheckpoint: () => mockRestore,
}));
vi.mock("@/features/projects/hooks/use-projects", () => ({
  useProject: () => ({ _id: "project_1", name: "Project", updatedAt: 1 }),
  useRenameProject: () => vi.fn(),
  useDeleteProject: () => vi.fn(),
  useUpdateProjectSettings: () => vi.fn(),
}));
vi.mock("sonner", () => ({ toast: mockToast }));
vi.mock("@clerk/nextjs", () => ({ UserButton: () => null }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock("next/font/google", () => ({
  Poppins: () => ({ className: "mock-poppins" }),
}));

import { Navbar } from "@/features/projects/components/navbar";

const projectId = "project_1" as Id<"projects">;

const createCheckpoint = (
  id: string,
  createdAt: Date,
  fields: Partial<Doc<"checkpoints">> = {},
): Doc<"checkpoints"> => ({
  _id: id as Id<"checkpoints">,
  _creationTime: createdAt.getTime(),
  projectId,
  fileCount: 12,
  folderCount: 3,
  totalBytes: 2048,
  ...fields,
});

const older = createCheckpoint("older", new Date(2027, 0, 4, 9, 30));
const newer = createCheckpoint("newer", new Date(2027, 0, 5, 18, 5), {
  label: "Before the redesign",
  fileCount: 1,
  totalBytes: 3 * 1024 * 1024,
});

const createDeferred = <T,>() => {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { promise, resolve, reject };
};

const openDialog = async () => {
  render(
    <TooltipProvider>
      <Navbar projectId={projectId} />
    </TooltipProvider>,
  );
  const historyButton = screen.getByRole("button", {
    name: "Project checkpoints",
  });
  historyButton.focus();
  fireEvent.click(historyButton);
  await screen.findByRole("dialog", { name: "Checkpoints" });
  return historyButton;
};

const openConfirmation = async (name: string) => {
  const historyButton = await openDialog();
  const restoreButton = screen.getByRole("button", { name });
  fireEvent.click(restoreButton);
  const confirmation = await screen.findByRole("alertdialog");
  return { historyButton, restoreButton, confirmation };
};

beforeEach(() => {
  vi.clearAllMocks();
  mockCheckpoints = [newer, older];
  mockCreate.mockResolvedValue("new");
  mockRestore.mockResolvedValue({ deletedFileIds: [], deletedFolderIds: [] });
  useEditorStore.setState({ tabs: new Map() });
});

describe("checkpoint list", () => {
  it("shows label, time, number of files and size in the given order", async () => {
    await openDialog();

    const items = screen.getAllByRole("listitem");

    expect(items).toHaveLength(2);
    expect(items[0]).toHaveTextContent("Before the redesign");
    expect(items[0]).toHaveTextContent(
      `${format(newer._creationTime, "PPp")} · 1 file · 3.0 MB`,
    );
    expect(items[1]).toHaveTextContent("No label");
    expect(items[1]).toHaveTextContent(
      `${format(older._creationTime, "PPp")} · 12 files · 2.0 KB`,
    );
  });

  it("names each restore button after its checkpoint", async () => {
    await openDialog();

    expect(
      screen
        .getAllByRole("button", { name: /^Restore/ })
        .map((button) => button.getAttribute("aria-label")),
    ).toEqual([
      "Restore Before the redesign",
      `Restore ${format(older._creationTime, "PPp")}`,
    ]);
  });

  it.each([
    ["loading", undefined, "Loading checkpoints..."],
    ["empty", [], /No checkpoints yet/],
    ["failed", new Error("Server Error"), "Unable to load the checkpoints"],
  ])("has a %s state", async (_, checkpoints, text) => {
    mockCheckpoints = checkpoints;
    await openDialog();

    expect(screen.getByText(text)).toBeInTheDocument();
    expect(screen.queryByRole("list")).not.toBeInTheDocument();
  });

  it("gives the focus back to the history button after Escape", async () => {
    const historyButton = await openDialog();

    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });

    await waitFor(() => expect(historyButton).toHaveFocus());
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });
});

describe("creating a checkpoint", () => {
  const getInput = () => screen.getByLabelText("Label (optional)");
  const submit = () => fireEvent.submit(getInput().closest("form")!);

  it("sends the trimmed label and clears the field", async () => {
    await openDialog();
    fireEvent.change(getInput(), { target: { value: "  Version 1  " } });
    submit();

    expect(mockCreate).toHaveBeenCalledWith({ projectId, label: "Version 1" });
    await waitFor(() => expect(getInput()).toHaveValue(""));
    expect(mockToast.success).toHaveBeenCalledWith("Checkpoint created");
  });

  it("works without a label", async () => {
    await openDialog();
    fireEvent.click(screen.getByRole("button", { name: "Create checkpoint" }));

    expect(mockCreate).toHaveBeenCalledWith({ projectId, label: undefined });
    await waitFor(() => expect(mockToast.success).toHaveBeenCalled());
  });

  it("does not submit twice and keeps the focus while it is busy", async () => {
    const { promise, resolve } = createDeferred<string>();
    mockCreate.mockReturnValue(promise);
    await openDialog();
    const button = screen.getByRole("button", { name: "Create checkpoint" });
    button.focus();

    fireEvent.click(button);
    fireEvent.click(button);
    submit();

    expect(mockCreate).toHaveBeenCalledTimes(1);
    expect(button).toHaveTextContent("Creating...");
    expect(button).toHaveAttribute("aria-disabled", "true");
    expect(button).toHaveFocus();

    resolve("new");
    await waitFor(() => expect(button).toHaveTextContent("Create checkpoint"));
  });

  it("shows why it was refused and keeps the label", async () => {
    mockCreate.mockRejectedValue(new ConvexError("Wait for the import"));
    await openDialog();
    fireEvent.change(getInput(), { target: { value: "Version 1" } });
    submit();

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Wait for the import",
    );
    expect(getInput()).toHaveValue("Version 1");
    expect(mockToast.success).not.toHaveBeenCalled();
  });

  it("does not show the text of an unexpected error", async () => {
    mockCreate.mockRejectedValue(new Error("[CONVEX M(checkpoints:create)]"));
    await openDialog();
    submit();

    expect(await screen.findByRole("alert")).toHaveTextContent(
      /^Unable to create a checkpoint$/,
    );
  });
});

describe("restoring a checkpoint", () => {
  it("asks first and says what will happen", async () => {
    const { confirmation } = await openConfirmation(
      "Restore Before the redesign",
    );

    expect(mockRestore).not.toHaveBeenCalled();
    expect(confirmation).toHaveAccessibleName("Restore checkpoint?");
    expect(confirmation).toHaveTextContent("Before the redesign");
    expect(confirmation).toHaveTextContent(
      "Files that are not in this checkpoint get deleted.",
    );
    expect(confirmation).toHaveTextContent("create a checkpoint first");
  });

  it("does nothing after cancel and returns the focus to the row", async () => {
    const { confirmation, restoreButton } = await openConfirmation(
      "Restore Before the redesign",
    );

    fireEvent.click(within(confirmation).getByRole("button", { name: "Cancel" }));

    await waitFor(() => expect(restoreButton).toHaveFocus());
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    expect(screen.getByRole("dialog", { name: "Checkpoints" })).toBeVisible();
    expect(mockRestore).not.toHaveBeenCalled();
  });

  it("restores, closes the tabs of deleted files and closes the dialog", async () => {
    const [kept, deleted] = ["kept", "deleted"] as Id<"files">[];
    const { openFile } = useEditorStore.getState();
    openFile(projectId, kept, { pinned: true });
    openFile(projectId, deleted, { pinned: true });
    mockRestore.mockResolvedValue({
      deletedFileIds: [deleted],
      deletedFolderIds: [],
    });

    const { confirmation, historyButton } = await openConfirmation(
      "Restore Before the redesign",
    );
    fireEvent.click(
      within(confirmation).getByRole("button", { name: "Restore" }),
    );

    await waitFor(() => expect(historyButton).toHaveFocus());
    expect(mockRestore).toHaveBeenCalledWith({ checkpointId: "newer" });
    expect(useEditorStore.getState().getTabState(projectId)).toMatchObject({
      openTabs: [kept],
      activeTabId: kept,
    });
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(mockToast.success).toHaveBeenCalledWith("Checkpoint restored");
  });

  it("cannot be started twice or closed while it runs, and shows an error", async () => {
    const { promise, reject } = createDeferred<never>();
    mockRestore.mockReturnValue(promise);
    const { confirmation } = await openConfirmation(
      "Restore Before the redesign",
    );
    const button = within(confirmation).getByRole("button", {
      name: "Restore",
    });

    fireEvent.click(button);
    fireEvent.click(button);
    fireEvent.keyDown(confirmation, { key: "Escape" });

    expect(mockRestore).toHaveBeenCalledTimes(1);
    expect(button).toHaveTextContent("Restoring...");
    expect(
      within(confirmation).getByRole("button", { name: "Cancel" }),
    ).toBeDisabled();

    reject(new ConvexError("A message is still being processed"));

    expect(await within(confirmation).findByRole("alert")).toHaveTextContent(
      "A message is still being processed",
    );
    expect(screen.getByRole("alertdialog")).toBeInTheDocument();
    expect(mockToast.success).not.toHaveBeenCalled();

    mockRestore.mockResolvedValue({ deletedFileIds: [], deletedFolderIds: [] });
    fireEvent.click(button);
    await waitFor(() =>
      expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument(),
    );
    expect(mockRestore).toHaveBeenCalledTimes(2);
  });
});
