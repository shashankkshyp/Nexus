/**
 * Bounded terminal output buffer for the preview terminal (issue #255).
 *
 * The preview used to keep every terminal chunk in one ever-growing string in
 * React state. This buffer keeps only the most recent
 * {@link MAX_TERMINAL_OUTPUT_CHARS} characters and records how many characters
 * have been dropped from the front, so the terminal view can still work out
 * which part of the retained text is new.
 */

/**
 * Maximum number of characters of terminal output retained in React state.
 * xterm keeps its own scrollback, so this only bounds what React stores and
 * copies on every update.
 */
export const MAX_TERMINAL_OUTPUT_CHARS = 200_000;

export interface TerminalOutputBuffer {
  /** Retained tail of the output (at most {@link MAX_TERMINAL_OUTPUT_CHARS}). */
  text: string;
  /** Characters dropped from the front since the last reset. */
  trimmedChars: number;
}

export const EMPTY_TERMINAL_OUTPUT: TerminalOutputBuffer = {
  text: "",
  trimmedChars: 0,
};

const isLowSurrogate = (code: number) => code >= 0xdc00 && code <= 0xdfff;

/**
 * Append a chunk and trim the oldest characters when the limit is exceeded.
 * Trimming prefers a line boundary shortly after the cut point, and never
 * splits a surrogate pair, so the retained tail starts cleanly.
 */
export const appendTerminalOutput = (
  previous: TerminalOutputBuffer,
  chunk: string,
  limit: number = MAX_TERMINAL_OUTPUT_CHARS,
): TerminalOutputBuffer => {
  if (!chunk) return previous;

  const combined = previous.text + chunk;
  if (combined.length <= limit) {
    return { text: combined, trimmedChars: previous.trimmedChars };
  }

  let cut = combined.length - limit;
  // Look for a newline within the first 10% of the retained tail (bounded) so
  // we drop at most a little more than strictly required.
  const searchWindow = Math.min(combined.length, cut + Math.max(1, Math.floor(limit / 10)));
  const newline = combined.indexOf("\n", cut);
  if (newline !== -1 && newline < searchWindow && newline + 1 < combined.length) {
    cut = newline + 1;
  }
  if (cut < combined.length && isLowSurrogate(combined.charCodeAt(cut))) {
    cut += 1;
  }

  return {
    text: combined.slice(cut),
    trimmedChars: previous.trimmedChars + cut,
  };
};

/**
 * Given what the terminal has already consumed (as an absolute character
 * offset since the last reset) and the current buffer, return the text that
 * still needs to be written and the absolute offset after writing it.
 *
 * - If the stream went backwards (reset), the caller should clear first.
 * - If output was trimmed past what was consumed, the whole retained tail is
 *   returned (some intermediate output may have been dropped, but the latest
 *   output is shown and nothing is duplicated).
 */
export const pendingTerminalOutput = (
  consumed: number,
  buffer: TerminalOutputBuffer,
): { reset: boolean; data: string; consumed: number } => {
  const end = buffer.trimmedChars + buffer.text.length;

  if (end < consumed) {
    return { reset: true, data: buffer.text, consumed: end };
  }
  if (consumed < buffer.trimmedChars) {
    return { reset: false, data: buffer.text, consumed: end };
  }
  return {
    reset: false,
    data: buffer.text.slice(consumed - buffer.trimmedChars),
    consumed: end,
  };
};
