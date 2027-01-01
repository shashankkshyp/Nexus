// The usual filesystem limit for one path segment, counted in bytes.
const MAX_NAME_BYTES = 255;

/**
 * Tells why a file or folder name is not one safe path segment.
 * Returns null when the name can be stored.
 */
export const getFileNameError = (name: string): string | null => {
  if (!name.trim()) return "A name cannot be empty";

  if (name === "." || name === "..") return 'A name cannot be "." or ".."';

  if (/[/\\]/.test(name)) return 'A name cannot contain "/" or "\\"';

  // Cc covers the C0 range with NUL, DEL and the C1 range.
  if (/\p{Cc}/u.test(name)) return "A name cannot contain control characters";

  if (new TextEncoder().encode(name).length > MAX_NAME_BYTES)
    return `A name cannot be longer than ${MAX_NAME_BYTES} bytes`;

  return null;
};
