"use client";

import { Component, ReactNode, useEffect, useRef, useState } from "react";
import { formatDistanceToNow } from "date-fns";
import {
  AlertCircleIcon,
  PencilIcon,
  CheckIcon,
  XIcon,
  XCircleIcon,
  Loader2Icon,
  Trash2Icon,
} from "lucide-react";
import { toast } from "sonner";

import {
  CommandDialog,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

import {
  CONVERSATIONS_PAGE_SIZE,
  useConversationsPaginated,
  useRenameConversation,
  useDeleteConversation,
} from "../hooks/use-conversations";

import { Id, Doc } from "../../../../convex/_generated/dataModel";

class ConversationsErrorBoundary extends Component<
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
            <span>Unable to load conversations.</span>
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

interface PastConversationsDialogProps {
  projectId: Id<"projects">;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSelect: (conversationId: Id<"conversations">) => void;
  onDeleted?: (deletedConversationId: Id<"conversations">) => void;
}

// The command menu takes Enter for the highlighted row, so pressing a row's
// action button would open that row instead. Keep Enter and Space for the
// button and let the arrow keys and Escape reach the menu.
const keepRowActionKeys = (e: React.KeyboardEvent) => {
  if (e.key === "Enter" || e.key === " ") e.stopPropagation();
};

const PastConversationsContent = ({
  projectId,
  open,
  search,
  editingId,
  editTitle,
  isRenaming,
  deletingConversation,
  onEditTitleChange,
  onStartRename,
  onSaveRename,
  onCancelRename,
  onOpenDelete,
  onSelect,
}: {
  projectId: Id<"projects">;
  open: boolean;
  search: string;
  editingId: Id<"conversations"> | null;
  editTitle: string;
  isRenaming: boolean;
  deletingConversation: Doc<"conversations"> | null;
  onEditTitleChange: (value: string) => void;
  onStartRename: (
    e: React.MouseEvent,
    conversation: Doc<"conversations">,
  ) => void;
  onSaveRename: (
    e: React.MouseEvent | React.FormEvent | React.KeyboardEvent,
    conversationId: Id<"conversations">,
  ) => void;
  onCancelRename: (e?: React.MouseEvent | React.KeyboardEvent) => void;
  onOpenDelete: (
    e: React.MouseEvent,
    conversation: Doc<"conversations">,
  ) => void;
  onSelect: (conversationId: Id<"conversations">) => void;
}) => {
  const { results, status, loadMore } = useConversationsPaginated({
    projectId,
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
        <span>Loading conversations...</span>
      </div>
    );
  }

  if (results.length === 0) {
    return (
      <div className="py-6 text-center text-sm text-muted-foreground">
        {search.trim()
          ? "No conversations match your search."
          : "No conversations found."}
      </div>
    );
  }

  return (
    <CommandGroup heading="Conversations">
      {results.map((conversation) => {
        const isEditing = editingId === conversation._id;

        return (
          <CommandItem
            key={conversation._id}
            value={`${conversation.title}-${conversation._id}`}
            onSelect={() => {
              if (!isEditing && !deletingConversation) {
                onSelect(conversation._id);
              }
            }}
            className="group flex items-center justify-between"
          >
            {isEditing ? (
              <div
                className="flex items-center gap-1.5 w-full py-0.5"
                onClick={(e) => e.stopPropagation()}
                onKeyDown={(e) => e.stopPropagation()}
              >
                <Input
                  value={editTitle}
                  onChange={(e) => onEditTitleChange(e.target.value)}
                  disabled={isRenaming}
                  autoFocus
                  aria-label="Conversation title"
                  className="h-7 text-sm py-1 px-2"
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      onSaveRename(e, conversation._id);
                    } else if (e.key === "Escape") {
                      e.preventDefault();
                      onCancelRename(e);
                    }
                  }}
                />
                <Button
                  variant="ghost"
                  size="icon-xs"
                  aria-label="Save conversation title"
                  title="Save"
                  disabled={isRenaming || !editTitle.trim()}
                  onClick={(e) => onSaveRename(e, conversation._id)}
                >
                  {isRenaming ? (
                    <Loader2Icon className="size-3.5 animate-spin" />
                  ) : (
                    <CheckIcon className="size-3.5 text-primary" />
                  )}
                </Button>
                <Button
                  variant="ghost"
                  size="icon-xs"
                  aria-label="Cancel renaming"
                  title="Cancel"
                  disabled={isRenaming}
                  onClick={onCancelRename}
                >
                  <XIcon className="size-3.5 text-muted-foreground" />
                </Button>
              </div>
            ) : (
              <>
                <div className="flex flex-col gap-0.5 truncate pr-2">
                  <span className="truncate">{conversation.title}</span>
                  <span className="text-xs text-muted-foreground">
                    {formatDistanceToNow(conversation._creationTime, {
                      addSuffix: true,
                    })}
                  </span>
                </div>
                <div className="flex items-center gap-1 shrink-0">
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    aria-label={`Rename ${conversation.title}`}
                    title="Rename conversation"
                    className="size-6 text-muted-foreground opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 group-data-[selected=true]:opacity-100 hover:text-foreground hover:bg-muted transition-opacity"
                    onClick={(e) => onStartRename(e, conversation)}
                    onKeyDown={keepRowActionKeys}
                  >
                    <PencilIcon className="size-3.5" />
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    aria-label={`Delete ${conversation.title}`}
                    title="Delete conversation"
                    className="size-6 text-muted-foreground opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 group-data-[selected=true]:opacity-100 hover:text-destructive hover:bg-destructive/10 transition-opacity"
                    onClick={(e) => onOpenDelete(e, conversation)}
                    onKeyDown={keepRowActionKeys}
                  >
                    <Trash2Icon className="size-3.5" />
                  </Button>
                </div>
              </>
            )}
          </CommandItem>
        );
      })}
      {(status === "CanLoadMore" || status === "LoadingMore") && (
        <div className="flex justify-center p-2">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={status === "LoadingMore"}
            onClick={() => loadMore(CONVERSATIONS_PAGE_SIZE)}
            className="w-full text-xs text-muted-foreground"
          >
            {status === "LoadingMore" ? (
              <>
                <Loader2Icon className="mr-2 size-3.5 animate-spin" />
                Loading more...
              </>
            ) : (
              "Load more conversations"
            )}
          </Button>
        </div>
      )}
      {status === "Exhausted" && (
        <div className="py-2 text-center text-xs text-muted-foreground">
          Showing all {results.length}{" "}
          {results.length === 1 ? "conversation" : "conversations"}
        </div>
      )}
    </CommandGroup>
  );
};

export const PastConversationsDialog = ({
  projectId,
  open,
  onOpenChange,
  onSelect,
  onDeleted,
}: PastConversationsDialogProps) => {
  const renameConversation = useRenameConversation();
  const deleteConversation = useDeleteConversation();

  const [searchQuery, setSearchQuery] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const [retryCount, setRetryCount] = useState(0);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const [editingId, setEditingId] = useState<Id<"conversations"> | null>(null);
  const [editTitle, setEditTitle] = useState("");
  const [isRenaming, setIsRenaming] = useState(false);

  // Deletion state
  const [deletingConversation, setDeletingConversation] =
    useState<Doc<"conversations"> | null>(null);
  const [isDeleting, setIsDeleting] = useState(false);

  useEffect(() => {
    if (!open || !searchQuery.trim()) {
      return;
    }

    const timer = setTimeout(() => {
      setDebouncedSearch(searchQuery);
    }, 150);

    return () => clearTimeout(timer);
  }, [open, searchQuery]);

  const handleSearchChange = (value: string) => {
    setSearchQuery(value);
    if (!value.trim()) {
      setDebouncedSearch("");
    }
  };

  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen) {
      setEditingId(null);
      setEditTitle("");
      setSearchQuery("");
      setDebouncedSearch("");
    }
    onOpenChange(nextOpen);
  };

  const handleSelect = (conversationId: Id<"conversations">) => {
    onSelect(conversationId);
    handleOpenChange(false);
  };

  const handleClearSearch = () => {
    handleSearchChange("");
    searchInputRef.current?.focus();
  };

  const handleStartRename = (
    e: React.MouseEvent,
    conversation: Doc<"conversations">,
  ) => {
    e.stopPropagation();
    setEditingId(conversation._id);
    setEditTitle(conversation.title);
  };

  const handleCancelRename = (e?: React.MouseEvent | React.KeyboardEvent) => {
    e?.stopPropagation();
    if (isRenaming) return;
    setEditingId(null);
    setEditTitle("");
  };

  const handleSaveRename = async (
    e?: React.MouseEvent | React.FormEvent | React.KeyboardEvent,
    conversationId?: Id<"conversations">,
  ) => {
    e?.stopPropagation();
    const targetId = conversationId ?? editingId;
    if (!targetId || isRenaming) return;

    const trimmedTitle = editTitle.trim();
    if (!trimmedTitle) {
      toast.error("Conversation title cannot be empty");
      return;
    }

    setIsRenaming(true);
    try {
      await renameConversation({
        conversationId: targetId,
        title: trimmedTitle,
      });
      toast.success("Conversation renamed successfully");
      setEditingId(null);
      setEditTitle("");
    } catch (error) {
      const message =
        error instanceof Error
          ? error.message
          : "Failed to rename conversation";
      toast.error(message);
    } finally {
      setIsRenaming(false);
    }
  };

  const handleOpenDelete = (
    e: React.MouseEvent,
    conversation: Doc<"conversations">,
  ) => {
    e.stopPropagation();
    setDeletingConversation(conversation);
  };

  const handleCancelDelete = () => {
    if (isDeleting) return;
    setDeletingConversation(null);
  };

  const handleConfirmDelete = async () => {
    if (!deletingConversation || isDeleting) return;

    const targetId = deletingConversation._id;
    setIsDeleting(true);
    try {
      await deleteConversation({
        conversationId: targetId,
      });
      toast.success("Conversation deleted successfully");
      setDeletingConversation(null);
      onDeleted?.(targetId);
    } catch (error) {
      const message =
        error instanceof Error
          ? error.message
          : "Failed to delete conversation";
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
        title="Past Conversations"
        description="Search and select a past conversation"
        commandProps={{ shouldFilter: false }}
      >
        <div className="relative">
          <CommandInput
            ref={searchInputRef}
            placeholder="Search conversations..."
            value={searchQuery}
            onValueChange={handleSearchChange}
            className="pr-14"
          />
          {searchQuery && (
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label="Clear conversation search"
              title="Clear conversation search"
              className="absolute top-3 right-10 text-muted-foreground hover:text-foreground"
              onClick={handleClearSearch}
              onKeyDown={(e) => {
                // Both press this button. The command menu would take Enter
                // and open the highlighted conversation instead.
                if (e.key === "Enter" || e.key === " ") e.stopPropagation();
              }}
            >
              <XCircleIcon className="size-3.5" />
            </Button>
          )}
        </div>
        <CommandList>
          <ConversationsErrorBoundary
            resetKey={`${open}-${debouncedSearch}-${retryCount}`}
            onRetry={() => setRetryCount((c) => c + 1)}
          >
            <PastConversationsContent
              key={retryCount}
              projectId={projectId}
              open={open}
              search={debouncedSearch}
              editingId={editingId}
              editTitle={editTitle}
              isRenaming={isRenaming}
              deletingConversation={deletingConversation}
              onEditTitleChange={setEditTitle}
              onStartRename={handleStartRename}
              onSaveRename={handleSaveRename}
              onCancelRename={handleCancelRename}
              onOpenDelete={handleOpenDelete}
              onSelect={handleSelect}
            />
          </ConversationsErrorBoundary>
        </CommandList>
      </CommandDialog>

      <AlertDialog
        open={Boolean(deletingConversation)}
        onOpenChange={(nextOpen) => {
          if (!nextOpen && !isDeleting) {
            setDeletingConversation(null);
          }
        }}
      >
        <AlertDialogContent onClick={(e) => e.stopPropagation()}>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete conversation?</AlertDialogTitle>
            <AlertDialogDescription>
              Are you sure you want to delete &ldquo;
              {deletingConversation?.title}&rdquo;? This will permanently remove
              this conversation and all of its messages and execution history.
              This action cannot be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel
              disabled={isDeleting}
              onClick={handleCancelDelete}
            >
              Cancel
            </AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={isDeleting}
              onClick={handleConfirmDelete}
            >
              {isDeleting ? (
                <>
                  <Loader2Icon className="size-4 animate-spin mr-1.5" />
                  Deleting...
                </>
              ) : (
                "Delete"
              )}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
};
