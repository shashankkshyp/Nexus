import { Text } from "@codemirror/state";
import { describe, expect, it } from "vitest";

import { countPresentUsers, lineColToOffset } from "@/features/editor/extensions/remote-cursors";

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

describe("presence user counts", () => {
  const entry = (userId: string, sessionId: string) => ({
    userId, sessionId, displayName: userId, color: "#123456",
  });

  it("keeps a user present until their final tab disappears", () => {
    const first = entry("alice", "tab-1");
    const second = entry("alice", "tab-2");
    const other = entry("bob", "tab-3");
    expect(countPresentUsers([first, second, other])).toBe(2);
    expect(countPresentUsers([second, other])).toBe(2);
    expect(countPresentUsers([other])).toBe(1);
    expect(countPresentUsers([])).toBe(0);
  });
});
