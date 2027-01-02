import { z } from "zod";
import { createTool } from "@inngest/agent-kit";

import { convex } from "@/lib/convex-client";
import { searchFilesByContent } from "@/features/projects/utils/content-search";

import { api } from "../../../../../convex/_generated/api";
import { Id } from "../../../../../convex/_generated/dataModel";
import { ToolExecutionContext } from "./types";
import { runTrackedTool } from "./tracker";

export const AGENT_SEARCH_MAX_QUERY_LENGTH = 200;
export const AGENT_SEARCH_DEFAULT_MAX_RESULTS = 25;
export const AGENT_SEARCH_MAX_RESULTS = 50;
export const AGENT_SEARCH_DEFAULT_MAX_MATCHES_PER_FILE = 5;
export const AGENT_SEARCH_MAX_MATCHES_PER_FILE = 10;
export const AGENT_SEARCH_MAX_FILE_SIZE = 300_000;

interface SearchFilesToolOptions {
  projectId: Id<"projects">;
  internalKey: string;
  context?: ToolExecutionContext;
}

const paramsSchema = z.object({
  query: z
    .string()
    .transform((value) => value.trim())
    .refine((value) => value.length > 0, "Search query cannot be empty")
    .refine(
      (value) => value.length <= AGENT_SEARCH_MAX_QUERY_LENGTH,
      `Search query must be at most ${AGENT_SEARCH_MAX_QUERY_LENGTH} characters`,
    ),
  maxResults: z.number().finite().optional(),
  maxMatchesPerFile: z.number().finite().optional(),
});

function clampLimit(value: number | undefined, fallback: number, max: number): number {
  if (value === undefined) return fallback;
  return Math.max(1, Math.min(max, Math.floor(value)));
}

export const createSearchFilesTool = ({
  projectId,
  internalKey,
  context,
}: SearchFilesToolOptions) => {
  return createTool({
    name: "searchFiles",
    description:
      "Search text across project files without reading every full file. Skips binary, storage, and oversized files, and returns bounded matches with file id, path, lineNumber, and preview so you can follow up with readFiles using the returned id.",
    parameters: z.object({
      query: z.string().describe("Text to search for (case-insensitive)"),
      maxResults: z
        .number()
        .optional()
        .describe(
          `Maximum total matches to return (1-${AGENT_SEARCH_MAX_RESULTS}, default ${AGENT_SEARCH_DEFAULT_MAX_RESULTS})`,
        ),
      maxMatchesPerFile: z
        .number()
        .optional()
        .describe(
          `Maximum matches per file (1-${AGENT_SEARCH_MAX_MATCHES_PER_FILE}, default ${AGENT_SEARCH_DEFAULT_MAX_MATCHES_PER_FILE})`,
        ),
    }),
    handler: async (params, { step: toolStep }) => {
      const parsed = paramsSchema.safeParse(params);
      if (!parsed.success) {
        return `Error: ${parsed.error.issues[0].message}`;
      }

      const { query } = parsed.data;
      const maxResults = clampLimit(
        parsed.data.maxResults,
        AGENT_SEARCH_DEFAULT_MAX_RESULTS,
        AGENT_SEARCH_MAX_RESULTS,
      );
      const maxMatchesPerFile = clampLimit(
        parsed.data.maxMatchesPerFile,
        AGENT_SEARCH_DEFAULT_MAX_MATCHES_PER_FILE,
        AGENT_SEARCH_MAX_MATCHES_PER_FILE,
      );

      try {
        return await runTrackedTool(
          context,
          {
            toolName: "searchFiles",
            description: `Searching workspace for "${query}"...`,
          },
          async () => {
            const runner = toolStep?.run
              ? (name: string, fn: () => Promise<string>) =>
                  toolStep.run(name, fn)
              : (_: string, fn: () => Promise<string>) => fn();

            const matchedPaths: string[] = [];

            const jsonOutput = await runner("search-files", async () => {
              const files = await convex.query(api.system.getProjectFiles, {
                internalKey,
                projectId,
              });

              const rawMatches = searchFilesByContent(files, query, {
                maxFileSize: AGENT_SEARCH_MAX_FILE_SIZE,
                maxResults,
                maxMatchesPerFile,
              });

              const seenPaths = new Set<string>();
              const compactResults = rawMatches.map((match) => {
                if (!seenPaths.has(match.path)) {
                  seenPaths.add(match.path);
                  matchedPaths.push(match.path);
                }
                return {
                  id: match.id,
                  path: match.path,
                  lineNumber: match.lineNumber,
                  preview: match.preview,
                };
              });

              return JSON.stringify(compactResults);
            });

            const results = JSON.parse(jsonOutput) as Array<{ path: string }>;
            const uniqueFiles = new Set(results.map((r) => r.path));
            const matchCount = results.length;
            const fileCount = uniqueFiles.size;
            const truncated = matchCount >= maxResults;

            const summary =
              matchCount === 0
                ? `No matches found for "${query}"`
                : `Found ${matchCount} match${matchCount === 1 ? "" : "es"} across ${fileCount} file${fileCount === 1 ? "" : "s"}${truncated ? " (limit reached)" : ""}`;

            return {
              result: jsonOutput,
              summary,
              filePaths: matchedPaths.length > 0 ? matchedPaths : undefined,
            };
          },
        );
      } catch (error) {
        return `Error searching files: ${error instanceof Error ? error.message : "Unknown error"}`;
      }
    },
  });
};
