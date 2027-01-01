import { Text } from "@codemirror/state";
import { describe, expect, it } from "vitest";

import { lineColToOffset } from "@/features/editor/extensions/remote-cursors";

describe("remote cursor positions", () => {
  const doc = Text.of(["abc", "de"]);

  it("clamps stale positions to the current document", () => {
    expect(lineColToOffset(doc, 99, 999)).toBe(doc.length);
    expect(lineColToOffset(doc, -2, -3)).toBe(0);
    expect(lineColToOffset(doc, 2, 2)).toBe(5);
  });

  it("handles non-finite and fractional positions", () => {
    expect(lineColToOffset(doc, NaN, Infinity)).toBe(0);
    expect(lineColToOffset(doc, 2.9, 2.8)).toBe(5);
  });
});
