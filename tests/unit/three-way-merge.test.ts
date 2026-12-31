import { describe, expect, it } from "vitest";

import {
  CONFLICT_MARKER_START,
  hasConflictMarkers,
  threeWayMerge,
} from "@/features/editor/utils/three-way-merge";

describe("threeWayMerge", () => {
  it("merges non-overlapping edits from both sides without losing either change", () => {
    const base = "alpha\nbeta\ngamma\ndelta";
    const local = "ALPHA\nbeta\ngamma\ndelta";
    const remote = "alpha\nbeta\ngamma\nDELTA";

    const result = threeWayMerge(base, local, remote);

    expect(result.clean).toBe(true);
    expect(result.conflictCount).toBe(0);
    expect(result.merged).toBe("ALPHA\nbeta\ngamma\nDELTA");
  });

  it("returns the changed side when only the local side changed", () => {
    const result = threeWayMerge("a\nb\nc", "a\nB\nc", "a\nb\nc");

    expect(result.clean).toBe(true);
    expect(result.merged).toBe("a\nB\nc");
  });

  it("returns the changed side when only the remote side changed", () => {
    const result = threeWayMerge("a\nb\nc", "a\nb\nc", "a\nb\nC");

    expect(result.clean).toBe(true);
    expect(result.merged).toBe("a\nb\nC");
  });

  it("does not conflict when both sides make the identical change", () => {
    const result = threeWayMerge("a\nb\nc", "a\nX\nc", "a\nX\nc");

    expect(result.clean).toBe(true);
    expect(result.conflictCount).toBe(0);
    expect(result.merged).toBe("a\nX\nc");
  });

  it("emits conflict markers for overlapping edits", () => {
    const result = threeWayMerge("one\ntwo\nthree", "one\nLOCAL\nthree", "one\nREMOTE\nthree");

    expect(result.clean).toBe(false);
    expect(result.conflictCount).toBe(1);
    expect(result.merged).toBe(
      ["one", "<<<<<<< Local", "LOCAL", "=======", "REMOTE", ">>>>>>> Remote", "three"].join(
        "\n"
      )
    );
  });

  it("treats simultaneous insertions at the same position as a conflict", () => {
    const result = threeWayMerge("a\nb", "a\nLOCAL\nb", "a\nREMOTE\nb");

    expect(result.clean).toBe(false);
    expect(result.conflictCount).toBe(1);
    expect(result.merged).toContain("<<<<<<< Local");
  });

  it("carries a local insertion without conflicting when the remote side is unchanged there", () => {
    const result = threeWayMerge("a\nb\nc", "a\nINSERTED\nb\nc", "a\nb\nC");

    expect(result.clean).toBe(true);
    expect(result.merged).toBe("a\nINSERTED\nb\nC");
  });

  it("combines a local deletion with an unrelated remote edit", () => {
    const result = threeWayMerge("a\nb\nc\nd", "a\nc\nd", "a\nb\nc\nD");

    expect(result.clean).toBe(true);
    expect(result.merged).toBe("a\nc\nD");
  });

  it("counts multiple independent overlapping regions", () => {
    const base = "a\nb\nc\nd\ne";
    const local = "a\nLOCAL1\nc\nLOCAL2\ne";
    const remote = "a\nREMOTE1\nc\nREMOTE2\ne";

    const result = threeWayMerge(base, local, remote);

    expect(result.clean).toBe(false);
    expect(result.conflictCount).toBe(2);
  });
});

describe("hasConflictMarkers", () => {
  it("detects unresolved conflict markers", () => {
    expect(hasConflictMarkers(`${CONFLICT_MARKER_START}\nx\n=======\ny\n>>>>>>> Remote`)).toBe(
      true
    );
  });

  it("returns false for clean content", () => {
    expect(hasConflictMarkers("const x = 1;\n")).toBe(false);
  });
});
