"use client";

import { FaGithub } from "react-icons/fa";
import { AlertCircleIcon, GlobeIcon, Loader2Icon } from "lucide-react";

import { cn } from "@/lib/utils";
import { Doc } from "../../../../convex/_generated/dataModel";

export type ProjectImportStatus = Doc<"projects">["importStatus"];

const IMPORT_STATUS_LABELS: Record<
  Exclude<ProjectImportStatus, undefined>,
  string
> = {
  completed: "Imported from GitHub",
  importing: "Importing from GitHub",
  failed: "Import failed",
};

/**
 * Returns a concise screen-reader status label for a project's import state,
 * or null when the project has no import status.
 */
export const getImportStatusLabel = (
  importStatus: ProjectImportStatus,
): string | null => {
  if (!importStatus) {
    return null;
  }

  return IMPORT_STATUS_LABELS[importStatus];
};

interface ProjectImportStatusIconProps {
  importStatus: ProjectImportStatus;
  className?: string;
}

/**
 * Renders the visual project import status icon as decorative alongside an
 * accessible screen-reader label when an import status is present.
 */
export const ProjectImportStatusIcon = ({
  importStatus,
  className,
}: ProjectImportStatusIconProps) => {
  const statusLabel = getImportStatusLabel(importStatus);
  const iconClassName = cn("text-muted-foreground", className);

  let icon = <GlobeIcon className={iconClassName} aria-hidden="true" />;
  if (importStatus === "completed") {
    icon = <FaGithub className={iconClassName} aria-hidden="true" />;
  } else if (importStatus === "failed") {
    icon = <AlertCircleIcon className={iconClassName} aria-hidden="true" />;
  } else if (importStatus === "importing") {
    icon = (
      <Loader2Icon
        className={cn(iconClassName, "animate-spin")}
        aria-hidden="true"
      />
    );
  }

  return (
    <span className="inline-flex items-center shrink-0">
      {icon}
      {statusLabel ? <span className="sr-only">{statusLabel} </span> : null}
    </span>
  );
};
