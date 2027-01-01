/**
 * Project names use at most 100 UTF-16 code units after trimming. This keeps
 * names manageable in the navbar and project lists while allowing descriptive
 * titles. Existing names are never truncated.
 */
export const MAX_PROJECT_NAME_LENGTH = 100;

export function normalizeProjectName(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) throw new Error("Project name cannot be empty");
  if (trimmed.length > MAX_PROJECT_NAME_LENGTH) {
    throw new Error(`Project name must be at most ${MAX_PROJECT_NAME_LENGTH} characters`);
  }
  return trimmed;
}
