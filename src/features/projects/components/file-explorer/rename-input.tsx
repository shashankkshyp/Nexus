import { useId, useRef, useState } from "react";
import { toast } from "sonner";
import { ChevronRightIcon } from "lucide-react";
import { FileIcon, FolderIcon } from "@react-symbols/icons/utils";
import { getItemPadding } from "./constants";
import { cn } from "@/lib/utils";
import { getFileNameError } from "../../../../../convex/fileNames";

export const RenameInput = ({
  type,
  defaultValue,
  isOpen,
  level,
  onSubmit,
  onCancel
}: {
  type: "file" | "folder",
  defaultValue: string;
  isOpen?: boolean;
  level: number,
  onSubmit: (name: string) => void;
  onCancel: () => void;
}) => {
  const [value, setValue] = useState(defaultValue);
  const isCommittedRef = useRef(false);
  const errorId = useId();

  const newName = value.trim() || defaultValue;
  // Keeping the current name renames nothing, so there is nothing to refuse.
  const error = newName === defaultValue ? null : getFileNameError(newName);

  const handleSubmit = () => {
    if (isCommittedRef.current || error) return;
    isCommittedRef.current = true;
    onSubmit(newName);
  }

  const handleCancel = () => {
    if (isCommittedRef.current) return;
    isCommittedRef.current = true;
    onCancel();
  };

  const handleBlur = () => {
    if (error && !isCommittedRef.current) {
      // Leaving the field removes its message too, so say it in a toast, the
      // way a name that is already taken is reported.
      toast.error(error);
      handleCancel();
      return;
    }
    handleSubmit();
  };

  return (
    <div>
      <div className="w-full flex items-center gap-1 h-5.5 bg-accent/30"
        style={{ paddingLeft: getItemPadding(level, type === "file") }}
      >
        <div className="flex items-center gap-0.5">
          {type === "folder" && (
            <ChevronRightIcon className={cn(
              "size-4 shrink-0 text-muted-foreground",
              isOpen && "rotate-90",
            )} />
          )}
          {type === "file" && (
            <FileIcon fileName={value} autoAssign className="size-4" />
          )}
          {type === "folder" && (
            <FolderIcon className="size-4" folderName={value} />
          )}
        </div>
        <input
          autoFocus
          type="text"
          value={value}
          onChange={(e) => setValue(e.target.value)}
          aria-invalid={!!error}
          aria-describedby={error ? errorId : undefined}
          className="flex-1 bg-transparent text-sm outline-none focus:ring-1 focus:ring-inset focus:ring-ring"
          onBlur={handleBlur}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              handleSubmit();
            }
            if (e.key === "Escape") {
              handleCancel();
            }
          }}
          onFocus={(e) => {
            if (type === "folder") {
              e.currentTarget.select();
            } else {
              const value = e.currentTarget.value;
              const lastDotIndex = value.lastIndexOf(".");
              if (lastDotIndex > 0) {
                e.currentTarget.setSelectionRange(0, lastDotIndex);
              } else {
                e.currentTarget.select();
              }
            }
          }}
        />
      </div>
      {error && (
        <p
          id={errorId}
          role="alert"
          className="py-0.5 pr-2 text-xs text-destructive"
          style={{ paddingLeft: getItemPadding(level, type === "file") }}
        >
          {error}
        </p>
      )}
    </div>
  );
};