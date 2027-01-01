import { useMemo } from "react";
import { useMutation, useQueries } from "convex/react";

import { api } from "../../../../convex/_generated/api";
import { Doc, Id } from "../../../../convex/_generated/dataModel";

/**
 * Newest checkpoint first, undefined while loading. A failed query is returned
 * as an Error: useQuery would throw it while rendering and take the editor and
 * its unsaved changes down with the dialog.
 */
export const useCheckpoints = (projectId: Id<"projects">) => {
  const queries = useMemo(
    () => ({
      checkpoints: { query: api.checkpoints.list, args: { projectId } },
    }),
    [projectId],
  );

  return useQueries(queries).checkpoints as
    | Doc<"checkpoints">[]
    | Error
    | undefined;
};

export const useCreateCheckpoint = () => {
  return useMutation(api.checkpoints.create);
};

export const useRestoreCheckpoint = () => {
  return useMutation(api.checkpoints.restore);
};
