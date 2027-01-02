// @vitest-environment jsdom
import React from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";

const mockToast = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn() }));
const mockUpdateProjectSettings = vi.fn();

type MockProject = {
  _id: string;
  name: string;
  settings?: { installCommand?: string; devCommand?: string };
};
let currentProject: MockProject | undefined;

vi.mock("sonner", () => ({ toast: mockToast }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock("@/features/projects/hooks/use-projects", () => ({
  useProject: () => currentProject,
  useDeleteProject: () => vi.fn(),
  useUpdateProjectSettings: () => mockUpdateProjectSettings,
}));

import { ProjectSettingsDialog } from "@/features/projects/components/project-settings-dialog";

const projectId = "project_1" as never;

const renderDialog = (open = true) =>
  render(
    <ProjectSettingsDialog projectId={projectId} open={open} onOpenChange={vi.fn()} />
  );

const installInput = () => screen.getByLabelText("Install command");
const devInput = () => screen.getByLabelText("Development command");
const saveButton = () =>
  screen.getByRole("button", { name: /^(Save settings|Save changes|Saving\.\.\.)$/ });

const deferred = () => {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

describe("ProjectSettingsDialog dirty state", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    currentProject = {
      _id: "project_1",
      name: "Demo",
      settings: { installCommand: "npm install", devCommand: "npm run dev" },
    };
  });

  it("disables Save while the commands match the saved values", () => {
    renderDialog();

    expect(installInput()).toHaveValue("npm install");
    expect(devInput()).toHaveValue("npm run dev");
    expect(saveButton()).toHaveTextContent("Save settings");
    expect(saveButton()).toBeDisabled();

    fireEvent.click(saveButton());
    expect(mockUpdateProjectSettings).not.toHaveBeenCalled();
  });

  it("treats whitespace-only edits as unchanged", () => {
    renderDialog();

    fireEvent.change(installInput(), { target: { value: "  npm install  " } });

    expect(saveButton()).toHaveTextContent("Save settings");
    expect(saveButton()).toBeDisabled();
  });

  it("enables Save and relabels it once a command changes", () => {
    renderDialog();

    fireEvent.change(devInput(), { target: { value: "pnpm dev" } });
    expect(saveButton()).toHaveTextContent("Save changes");
    expect(saveButton()).toBeEnabled();

    fireEvent.change(devInput(), { target: { value: "npm run dev" } });
    expect(saveButton()).toHaveTextContent("Save settings");
    expect(saveButton()).toBeDisabled();
  });

  it("disables Save while saving and becomes clean after a successful save", async () => {
    const pending = deferred();
    mockUpdateProjectSettings.mockReturnValueOnce(pending.promise);
    renderDialog();

    fireEvent.change(installInput(), { target: { value: " pnpm install " } });
    fireEvent.click(saveButton());

    expect(saveButton()).toHaveTextContent("Saving...");
    expect(saveButton()).toBeDisabled();
    fireEvent.click(saveButton());
    expect(mockUpdateProjectSettings).toHaveBeenCalledTimes(1);
    expect(mockUpdateProjectSettings).toHaveBeenCalledWith({
      id: "project_1",
      settings: { installCommand: "pnpm install", devCommand: "npm run dev" },
    });

    pending.resolve();

    expect(await screen.findByRole("status")).toHaveTextContent("Saved");
    expect(saveButton()).toHaveTextContent("Save settings");
    expect(saveButton()).toBeDisabled();
  });

  it("keeps the edits and shows the error when a save fails", async () => {
    mockUpdateProjectSettings.mockRejectedValueOnce(new Error("Network down"));
    renderDialog();

    fireEvent.change(installInput(), { target: { value: "pnpm install" } });
    fireEvent.click(saveButton());

    await waitFor(() => expect(mockToast.error).toHaveBeenCalledWith("Network down"));
    expect(installInput()).toHaveValue("pnpm install");
    expect(saveButton()).toHaveTextContent("Save changes");
    expect(saveButton()).toBeEnabled();
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  it("discards unsaved edits when the dialog is closed and reopened", () => {
    const { rerender } = renderDialog();

    fireEvent.change(installInput(), { target: { value: "yarn" } });
    expect(saveButton()).toBeEnabled();

    rerender(<ProjectSettingsDialog projectId={projectId} open={false} onOpenChange={vi.fn()} />);
    rerender(<ProjectSettingsDialog projectId={projectId} open onOpenChange={vi.fn()} />);

    expect(installInput()).toHaveValue("npm install");
    expect(saveButton()).toBeDisabled();
  });

  it("loads the latest saved values each time it opens", () => {
    const { rerender } = renderDialog(false);

    currentProject = {
      ...currentProject!,
      settings: { installCommand: "bun install", devCommand: "bun dev" },
    };
    rerender(<ProjectSettingsDialog projectId={projectId} open onOpenChange={vi.fn()} />);

    expect(installInput()).toHaveValue("bun install");
    expect(devInput()).toHaveValue("bun dev");
    expect(saveButton()).toBeDisabled();
  });

  it("fills in the saved values once a project that was loading arrives", () => {
    currentProject = undefined;
    const { rerender } = renderDialog();

    expect(installInput()).toHaveValue("");
    expect(saveButton()).toBeDisabled();

    currentProject = {
      _id: "project_1",
      name: "Demo",
      settings: { installCommand: "npm ci", devCommand: "npm start" },
    };
    rerender(<ProjectSettingsDialog projectId={projectId} open onOpenChange={vi.fn()} />);

    expect(installInput()).toHaveValue("npm ci");
    expect(devInput()).toHaveValue("npm start");
    expect(saveButton()).toBeDisabled();
  });
});
