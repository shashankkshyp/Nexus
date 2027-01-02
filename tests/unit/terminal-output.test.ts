import { describe, expect, it } from "vitest";
import { appendTerminalOutput, TERMINAL_OUTPUT_LIMIT } from "@/features/preview/utils/terminal-output";

describe("terminal output retention", () => {
  it("bounds repeated output while tracking the absolute position", () => {
    let output = { text: "", offset: 0 };
    for (let i = 0; i < 200; i++) output = appendTerminalOutput(output, "x".repeat(1000));
    expect(output.text).toHaveLength(TERMINAL_OUTPUT_LIMIT);
    expect(output.offset).toBe(100_000);
  });

  it("keeps ANSI sequences intact at the replay boundary", () => {
    const output = appendTerminalOutput({ text: "", offset: 0 }, "\x1b[31m" + "x".repeat(TERMINAL_OUTPUT_LIMIT - 2));
    expect(output.text).toBe("x".repeat(TERMINAL_OUTPUT_LIMIT - 2));
    expect(output.offset).toBe(5);
  });

  it("does not split surrogate pairs", () => {
    const output = appendTerminalOutput({ text: "", offset: 0 }, "\uD83D\uDE00" + "x".repeat(TERMINAL_OUTPUT_LIMIT - 1));
    expect(output.offset).toBe(2);
    expect(output.text).toBe("x".repeat(TERMINAL_OUTPUT_LIMIT - 1));
  });
});
