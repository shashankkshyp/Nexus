"use client";

import { useState } from "react";
import { ConvexError } from "convex/values";
import { format } from "date-fns";
import { HistoryIcon, Loader2Icon } from "lucide-react";
import { toast } from "sonner";

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Separator } from "@/components/ui/separator";
import { Spinner } from "@/components/ui/spinner";
import { useEditor } from "@/features/editor/hooks/use-editor";

import { Doc, Id } from "../../../../convex/_generated/dataModel";
import {
  useCheckpoints,
  useCreateCheckpoint,
  useRestoreCheckpoint,
} from "../hooks/use-checkpoints";

// The limit that checkpoints.create enforces
const MAX_LABEL_LENGTH = 80;

// A button that becomes disabled loses the keyboard focus, so a busy button is
// only marked as disabled and its handler ignores further clicks.
const BUSY_CLASS_NAME =
  "aria-disabled:pointer-events-none aria-disabled:opacity-50";

// The spaces do not break, so that a narrow dialog wraps between the details
const formatSize = (bytes: number) => {
  if (bytes < 1024) return `${bytes}\u00a0B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}\u00a0KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)}\u00a0MB`;
};

// Only a ConvexError has a message for the user, in production the text of any
// other error is replaced by "Server Error"
const getErrorMessage = (error: unknown, fallback: string) =>
  error instanceof ConvexError ? String(error.data) : fallback;

const CheckpointItem = ({
  checkpoint,
  onRestore,
}: {
  checkpoint: Doc<"checkpoints">;
  onRestore: (checkpointId: Id<"checkpoints">) => Promise<void>;
}) => {
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [isRestoring, setIsRestoring] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const createdAt = format(checkpoint._creationTime, "PPp");
  const name = checkpoint.label ?? createdAt;

  const handleOpenChange = (nextOpen: boolean) => {
    if (isRestoring) return;
    setError(null);
    setConfirmOpen(nextOpen);
  };

  const handleConfirm = async (event: React.MouseEvent) => {
    // Keeps the confirmation open until the restore is done, to show an error
    event.preventDefault();
    if (isRestoring) return;

    setIsRestoring(true);
    setError(null);
    try {
      await onRestore(checkpoint._id);
      setConfirmOpen(false);
    } catch (error) {
      setError(getErrorMessage(error, "Unable to restore this checkpoint"));
    } finally {
      setIsRestoring(false);
    }
  };

  return (
    <li className="flex items-center justify-between gap-3 px-3 py-2">
      <div className="min-w-0">
        <p className="truncate text-sm font-medium" title={checkpoint.label}>
          {checkpoint.label ?? "No label"}
        </p>
        <p className="text-xs text-muted-foreground">
          <time dateTime={new Date(checkpoint._creationTime).toISOString()}>
            {createdAt}
          </time>
          {" · "}
          {checkpoint.fileCount} {checkpoint.fileCount === 1 ? "file" : "files"}
          {" · "}
          {formatSize(checkpoint.totalBytes)}
        </p>
      </div>
      <AlertDialog open={confirmOpen} onOpenChange={handleOpenChange}>
        <AlertDialogTrigger asChild>
          <Button variant="outline" size="xs" aria-label={`Restore ${name}`}>
            Restore
          </Button>
        </AlertDialogTrigger>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Restore checkpoint?</AlertDialogTitle>
            <AlertDialogDescription>
              This puts all files of the project back to{" "}
              <strong className="font-semibold text-foreground">{name}</strong>
              {checkpoint.label && ` (${createdAt})`}. Files that are not in this
              checkpoint get deleted. To keep the current state, cancel and
              create a checkpoint first.
            </AlertDialogDescription>
          </AlertDialogHeader>
          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={isRestoring}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              aria-disabled={isRestoring}
              className={BUSY_CLASS_NAME}
              onClick={handleConfirm}
            >
              {isRestoring ? (
                <>
                  <Loader2Icon className="size-4 animate-spin" />
                  Restoring...
                </>
              ) : (
                "Restore"
              )}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </li>
  );
};

const CheckpointList = ({
  projectId,
  onRestored,
}: {
  projectId: Id<"projects">;
  onRestored: () => void;
}) => {
  const checkpoints = useCheckpoints(projectId);
  const restoreCheckpoint = useRestoreCheckpoint();
  const { closeTab } = useEditor(projectId);

  const handleRestore = async (checkpointId: Id<"checkpoints">) => {
    const { deletedFileIds } = await restoreCheckpoint({ checkpointId });
    for (const fileId of deletedFileIds) closeTab(fileId);
    toast.success("Checkpoint restored");
    onRestored();
  };

  if (checkpoints === undefined) {
    return (
      <p className="flex items-center gap-2 text-sm text-muted-foreground">
        <Spinner />
        Loading checkpoints...
      </p>
    );
  }

  if (checkpoints instanceof Error) {
    return (
      <p role="alert" className="text-sm text-destructive">
        Unable to load the checkpoints
      </p>
    );
  }

  if (checkpoints.length === 0) {
    return (
      <p className="text-sm text-muted-foreground">
        No checkpoints yet. Create one before a change that you may want to undo.
      </p>
    );
  }

  return (
    <ul
      aria-label="Checkpoints, newest first"
      className="max-h-72 divide-y overflow-y-auto rounded-md border"
    >
      {checkpoints.map((checkpoint) => (
        <CheckpointItem
          key={checkpoint._id}
          checkpoint={checkpoint}
          onRestore={handleRestore}
        />
      ))}
    </ul>
  );
};

const CreateCheckpointForm = ({ projectId }: { projectId: Id<"projects"> }) => {
  const createCheckpoint = useCreateCheckpoint();
  const [label, setLabel] = useState("");
  const [isCreating, setIsCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (isCreating) return;

    setIsCreating(true);
    setError(null);
    try {
      await createCheckpoint({ projectId, label: label.trim() || undefined });
      setLabel("");
      toast.success("Checkpoint created");
    } catch (error) {
      setError(getErrorMessage(error, "Unable to create a checkpoint"));
    } finally {
      setIsCreating(false);
    }
  };

  return (
    <form onSubmit={handleSubmit} className="space-y-1.5">
      <label htmlFor="checkpoint-label" className="text-sm font-medium">
        Label (optional)
      </label>
      <div className="flex flex-col gap-2 sm:flex-row">
        <Input
          id="checkpoint-label"
          value={label}
          onChange={(event) => setLabel(event.target.value)}
          placeholder="Before the redesign"
          maxLength={MAX_LABEL_LENGTH}
          readOnly={isCreating}
          autoComplete="off"
        />
        <Button
          type="submit"
          aria-disabled={isCreating}
          className={BUSY_CLASS_NAME}
        >
          {isCreating ? "Creating..." : "Create checkpoint"}
        </Button>
      </div>
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
    </form>
  );
};

interface ProjectCheckpointsDialogProps {
  projectId: Id<"projects">;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

export const ProjectCheckpointsDialog = ({
  projectId,
  open,
  onOpenChange,
}: ProjectCheckpointsDialogProps) => {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <div className="flex items-center gap-2">
            <HistoryIcon className="size-5 text-muted-foreground" />
            <DialogTitle tabIndex={-1} data-dialog-autofocus="">
              Checkpoints
            </DialogTitle>
          </div>
          <DialogDescription>
            A checkpoint keeps all files of this project as they are now, so that
            you can go back to them later.
          </DialogDescription>
        </DialogHeader>

        <div className="min-w-0 space-y-4 pt-2">
          <CreateCheckpointForm projectId={projectId} />
          <Separator />
          <CheckpointList
            projectId={projectId}
            onRestored={() => onOpenChange(false)}
          />
        </div>
      </DialogContent>
    </Dialog>
  );
};
