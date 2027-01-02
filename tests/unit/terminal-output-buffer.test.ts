import { describe, expect, it } from "vitest";

import {
  appendTerminalOutput,
  EMPTY_TERMINAL_OUTPUT,
  MAX_TERMINAL_OUTPUT_CHARS,
  pendingTerminalOutput,
  type TerminalOutputBuffer,
} from "@/features/preview/utils/terminal-output-buffer";

const feed = (chunks: string[], limit: number): TerminalOutputBuffer =>
  chunks.reduce(
    (buffer, chunk) => appendTerminalOutput(buffer, chunk, limit),
    EMPTY_TERMINAL_OUTPUT,
  );

describe("Issue #255 — bounded terminal output buffer", () => {
  it("documents a finite retention limit", () => {
    expect(Number.isFinite(MAX_TERMINAL_OUTPUT_CHARS)).toBe(true);
    expect(MAX_TERMINAL_OUTPUT_CHARS).toBeGreaterThan(0);
  });

  it("keeps short output unchanged and untrimmed", () => {
    const buffer = feed(["$ npm install\n", "added 10 packages\n"], 1000);
    expect(buffer.text).toBe("$ npm install\nadded 10 packages\n");
    expect(buffer.trimmedChars).toBe(0);
  });

  it("ignores empty chunks without allocating a new buffer", () => {
    const buffer = feed(["abc"], 10);
    expect(appendTerminalOutput(buffer, "", 10)).toBe(buffer);
  });

  it("bounds retained output for a long-running session and keeps the latest output", () => {
    const limit = 1000;
    const chunks: string[] = [];
    for (let i = 0; i < 5000; i += 1) chunks.push(`line ${i}\n`);
    const buffer = feed(chunks, limit);

    const full = chunks.join("");
    expect(buffer.text.length).toBeLessThanOrEqual(limit);
    expect(buffer.trimmedChars).toBe(full.length - buffer.text.length);
    expect(full.endsWith(buffer.text)).toBe(true);
    expect(buffer.text.endsWith("line 4999\n")).toBe(true);
    // Trimmed on a line boundary.
    expect(buffer.text.startsWith("line ")).toBe(true);
  });

  it("never splits a surrogate pair when trimming", () => {
    const limit = 50;
    const chunks = Array.from({ length: 40 }, () => "😀"); // 2 UTF-16 units each
    const buffer = feed(chunks, limit);
    expect(buffer.text.length).toBeLessThanOrEqual(limit);
    const first = buffer.text.charCodeAt(0);
    expect(first >= 0xdc00 && first <= 0xdfff).toBe(false);
    expect(chunks.join("").endsWith(buffer.text)).toBe(true);
  });

  it("hard-trims when no nearby line boundary exists", () => {
    const limit = 100;
    const buffer = feed(["x".repeat(250)], limit);
    expect(buffer.text).toBe("x".repeat(limit));
    expect(buffer.trimmedChars).toBe(150);
  });
});

describe("Issue #255 — pending terminal output", () => {
  it("returns only new data for normal incremental output", () => {
    const first = pendingTerminalOutput(0, { text: "chunk 1", trimmedChars: 0 });
    expect(first).toEqual({ reset: false, data: "chunk 1", consumed: 7 });
    const second = pendingTerminalOutput(first.consumed, {
      text: "chunk 1chunk 2",
      trimmedChars: 0,
    });
    expect(second).toEqual({ reset: false, data: "chunk 2", consumed: 14 });
  });

  it("returns nothing when no new output arrived", () => {
    expect(
      pendingTerminalOutput(7, { text: "chunk 1", trimmedChars: 0 }).data,
    ).toBe("");
  });

  it("writes only the unseen tail after older output was trimmed", () => {
    // Consumed 100 chars; buffer then dropped 40 and now ends at 130.
    const pending = pendingTerminalOutput(100, {
      text: "a".repeat(90),
      trimmedChars: 40,
    });
    expect(pending.reset).toBe(false);
    expect(pending.data).toBe("a".repeat(30));
    expect(pending.consumed).toBe(130);
  });

  it("shows the retained tail when trimming skipped past unconsumed output", () => {
    const pending = pendingTerminalOutput(10, {
      text: "latest",
      trimmedChars: 500,
    });
    expect(pending.reset).toBe(false);
    expect(pending.data).toBe("latest");
    expect(pending.consumed).toBe(506);
  });

  it("signals a reset when the stream goes backwards", () => {
    expect(pendingTerminalOutput(50, EMPTY_TERMINAL_OUTPUT)).toEqual({
      reset: true,
      data: "",
      consumed: 0,
    });
  });
});
