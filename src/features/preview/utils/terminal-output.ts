// Retain at most 100,000 UTF-16 code units for terminal replay.
export const TERMINAL_OUTPUT_LIMIT = 100_000;
export const TERMINAL_SCROLLBACK_LINES = 1_000;

export interface TerminalOutput {
  text: string;
  offset: number;
}

export function appendTerminalOutput(previous: TerminalOutput, data: string): TerminalOutput {
  const text = previous.text + data;
  if (text.length <= TERMINAL_OUTPUT_LIMIT) return { text, offset: previous.offset };

  let start = text.length - TERMINAL_OUTPUT_LIMIT;
  // Keep the replay boundary outside ANSI CSI and OSC sequences.
  const escape = text.lastIndexOf("\x1b", start);
  if (escape >= 0) {
    const sequence = /^\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[ -/]*[@-~])/.exec(text.slice(escape));
    if (sequence && escape + sequence[0].length > start) start = escape + sequence[0].length;
  }
  // Avoid starting with the low half of a surrogate pair.
  if (start < text.length && /[\uDC00-\uDFFF]/.test(text[start])) start++;
  return { text: text.slice(start), offset: previous.offset + start };
}
