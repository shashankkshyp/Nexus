"use client";

import { Component, ReactNode, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { FaGithub } from "react-icons/fa";
import { AlertCircleIcon, GlobeIcon, Loader2Icon, RefreshCwIcon, Trash2Icon } from "lucide-react";
import { toast } from "sonner";

import {
  CommandDialog,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command";
import { Button } from "@/components/ui/button";

import {
  PROJECTS_PAGE_SIZE,
  useDeleteProject,
  useProjectsPaginated,
} from "../hooks/use-projects";
import { Doc } from "../../../../convex/_generated/dataModel";
import { retryGithubImport } from "../utils/retry-github-import";
import { DeleteProjectDialog } from "./delete-project-dialog";

interface ProjectsCommandDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

class ProjectsErrorBoundary extends Component<
  { children: ReactNode; resetKey: string; onRetry: () => void },
  { hasError: boolean }
> {
  state = { hasError: false };

  static getDerivedStateFromError() {
    return { hasError: true };
  }

  componentDidUpdate(prevProps: { resetKey: string }) {
    if (prevProps.resetKey !== this.props.resetKey && this.state.hasError) {
      this.setState({ hasError: false });
    }
  }

  render() {
    if (this.state.hasError) {
      return (
        <div
          role="alert"
          className="flex flex-col items-center justify-center gap-2 py-6 px-4 text-center text-sm text-muted-foreground"
        >
          <div className="flex items-center gap-2 text-destructive">
            <AlertCircleIcon className="size-4" />
            <span>Unable to load projects.</span>
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => {
              this.setState({ hasError: false });
              this.props.onRetry();
            }}
          >
            Retry
          </Button>
        </div>
      );
    }

    return this.props.children;
  }
}

const getProjectIcon = (project: Doc<"projects">) => {
  if (project.importStatus === "completed")
    return <FaGithub className="size-4 text-muted-foreground" />;

  if (project.importStatus === "failed")
    return <AlertCircleIcon className="size-4 text-muted-foreground" />;

  if (project.importStatus === "importing")
    return (
      <Loader2Icon className="size-4 text-muted-foreground animate-spin" />
    );

  return <GlobeIcon className="size-4 text-muted-foreground" />;
};

const ProjectsCommandContent = ({
  open,
  search,
  onSelect,
  onDeleteRequest,
  onRetryImport,
}: {
  open: boolean;
  search: string;
  onSelect: (projectId: string) => void;
  onDeleteRequest: (project: Doc<"projects">) => void;
  onRetryImport: (project: Doc<"projects">) => void;
}) => {
  const { results, status, loadMore } = useProjectsPaginated({
    search,
    enabled: open,
  });

  if (status === "LoadingFirstPage") {
    return (
      <div
        role="status"
        className="flex items-center justify-center gap-2 py-6 text-sm text-muted-foreground"
      >
        <Loader2Icon className="size-4 animate-spin" />
        <span>Loading projects...</span>
      </div>
    );
  }

  if (results.length === 0) {
    return (
      <div className="py-6 text-center text-sm text-muted-foreground">
        {search.trim()
          ? "No projects match your search."
          : "No projects found."}
      </div>
    );
  }

  return (
    <CommandGroup heading="Projects">
      {results.map((project) => (
        <CommandItem
          key={project._id}
          value={`${project.name}-${project._id}`}
          onSelect={() => onSelect(project._id)}
          className="group flex items-center justify-between"
        >
          <div className="flex items-center gap-2 truncate">
            {getProjectIcon(project)}
            <span className="truncate">{project.name}</span>
          </div>
          <div className="flex items-center gap-1 shrink-0">
            {project.importStatus === "failed" && project.importSource && (
              <Button
                variant="ghost"
                size="icon-xs"
                className="size-6 text-muted-foreground opacity-0 group-hover:opacity-100 hover:text-foreground transition-opacity"
                aria-label={`Retry import for ${project.name}`}
                title="Retry import"
                onClick={(e) => {
                  e.stopPropagation();
                  onRetryImport(project);
                }}
              >
                <RefreshCwIcon className="size-3.5" />
              </Button>
            )}
            <Button
              variant="ghost"
              size="icon-xs"
              className="size-6 text-muted-foreground opacity-0 group-hover:opacity-100 hover:text-destructive hover:bg-destructive/10 transition-opacity"
              title="Delete project"
              onClick={(e) => {
                e.stopPropagation();
                onDeleteRequest(project);
              }}
            >
              <Trash2Icon className="size-3.5" />
            </Button>
          </div>
        </CommandItem>
      ))}
      {(status === "CanLoadMore" || status === "LoadingMore") && (
        <div className="flex justify-center p-2">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={status === "LoadingMore"}
            onClick={() => loadMore(PROJECTS_PAGE_SIZE)}
            className="w-full text-xs text-muted-foreground"
          >
            {status === "LoadingMore" ? (
              <>
                <Loader2Icon className="mr-2 size-3.5 animate-spin" />
                Loading more...
              </>
            ) : (
              "Load more projects"
            )}
          </Button>
        </div>
      )}
      {status === "Exhausted" && (
        <div className="py-2 text-center text-xs text-muted-foreground">
          Showing all {results.length}{" "}
          {results.length === 1 ? "project" : "projects"}
        </div>
      )}
    </CommandGroup>
  );
};

export const ProjectsCommandDialog = ({
  open,
  onOpenChange,
}: ProjectsCommandDialogProps) => {
  const router = useRouter();
  const deleteProject = useDeleteProject();

  const [search, setSearch] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const [retryCount, setRetryCount] = useState(0);
  const [projectToDelete, setProjectToDelete] = useState<Doc<"projects"> | null>(
    null,
  );
  const [isDeleting, setIsDeleting] = useState(false);

  const handleSearchChange = (value: string) => {
    setSearch(value);
    if (!value.trim()) {
      setDebouncedSearch("");
    }
  };

  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen) {
      setSearch("");
      setDebouncedSearch("");
    }
    onOpenChange(nextOpen);
  };

  useEffect(() => {
    if (!open || !search.trim()) {
      return;
    }

    const timer = setTimeout(() => {
      setDebouncedSearch(search);
    }, 150);

    return () => clearTimeout(timer);
  }, [open, search]);

  const handleSelect = (projectId: string) => {
    router.push(`/projects/${projectId}`);
    handleOpenChange(false);
  };

  const handleDeleteConfirm = async () => {
    if (!projectToDelete) return;
    setIsDeleting(true);
    try {
      await deleteProject({ id: projectToDelete._id });
      toast.success("Project deleted successfully");
      setProjectToDelete(null);
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "Unable to delete project";
      toast.error(message);
    } finally {
      setIsDeleting(false);
    }
  };

  return (
    <>
      <CommandDialog
        open={open}
        onOpenChange={handleOpenChange}
        title="Search Projects"
        description="Search and navigate to your projects"
        commandProps={{ shouldFilter: false }}
      >
        <CommandInput
          placeholder="Search projects..."
          value={search}
          onValueChange={handleSearchChange}
          data-dialog-autofocus=""
        />
        <CommandList>
          <ProjectsErrorBoundary
            resetKey={`${open}-${debouncedSearch}-${retryCount}`}
            onRetry={() => setRetryCount((c) => c + 1)}
          >
            <ProjectsCommandContent
              key={retryCount}
              open={open}
              search={debouncedSearch}
              onSelect={handleSelect}
              onDeleteRequest={setProjectToDelete}
              onRetryImport={(project) => void retryGithubImport(project._id)}
            />
          </ProjectsErrorBoundary>
        </CommandList>
      </CommandDialog>

      <DeleteProjectDialog
        open={!!projectToDelete}
        onOpenChange={(isOpen) => {
          if (!isOpen) setProjectToDelete(null);
        }}
        projectName={projectToDelete?.name ?? ""}
        onConfirm={handleDeleteConfirm}
        isDeleting={isDeleting}
      />
    </>
  );
};
