/**
 * Line-based three-way merge (diff3).
 *
 * Uses `base` (the last saved content) as the common ancestor to reconcile a
 * `local` buffer against `remote` content. Non-overlapping edits from either
 * side are combined automatically; overlapping edits that cannot be reconciled
 * are emitted between conflict markers so the user can resolve them explicitly.
 */

export const CONFLICT_MARKER_START = "<<<<<<< Local";
export const CONFLICT_MARKER_MIDDLE = "=======";
export const CONFLICT_MARKER_END = ">>>>>>> Remote";

export interface ThreeWayMergeResult {
  merged: string;
  clean: boolean;
  conflictCount: number;
}

interface Chunk {
  baseStart: number;
  baseEnd: number;
  otherStart: number;
  otherEnd: number;
}

function lcsMatches(base: string[], other: string[]): Array<[number, number]> {
  const n = base.length;
  const m = other.length;
  const table: number[][] = Array.from({ length: n + 1 }, () =>
    new Array<number>(m + 1).fill(0)
  );

  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      table[i][j] =
        base[i] === other[j]
          ? table[i + 1][j + 1] + 1
          : Math.max(table[i + 1][j], table[i][j + 1]);
    }
  }

  const pairs: Array<[number, number]> = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (base[i] === other[j]) {
      pairs.push([i, j]);
      i++;
      j++;
    } else if (table[i + 1][j] >= table[i][j + 1]) {
      i++;
    } else {
      j++;
    }
  }
  return pairs;
}

/** Changed regions (in base coordinates) between `base` and `other`. */
function diffChunks(base: string[], other: string[]): Chunk[] {
  const pairs = lcsMatches(base, other);
  const chunks: Chunk[] = [];
  let basePos = 0;
  let otherPos = 0;

  const boundaries: Array<[number, number]> = [
    ...pairs,
    [base.length, other.length],
  ];

  for (const [baseIndex, otherIndex] of boundaries) {
    if (baseIndex > basePos || otherIndex > otherPos) {
      chunks.push({
        baseStart: basePos,
        baseEnd: baseIndex,
        otherStart: otherPos,
        otherEnd: otherIndex,
      });
    }
    basePos = baseIndex + 1;
    otherPos = otherIndex + 1;
  }

  return chunks;
}

function arraysEqual(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function threeWayMerge(
  base: string,
  local: string,
  remote: string
): ThreeWayMergeResult {
  const baseLines = base.split("\n");
  const localLines = local.split("\n");
  const remoteLines = remote.split("\n");

  const localChunks = diffChunks(baseLines, localLines);
  const remoteChunks = diffChunks(baseLines, remoteLines);

  const merged: string[] = [];
  let conflictCount = 0;
  let cursor = 0;
  let localIndex = 0;
  let remoteIndex = 0;

  while (
    cursor < baseLines.length ||
    localIndex < localChunks.length ||
    remoteIndex < remoteChunks.length
  ) {
    const nextLocal = localChunks[localIndex];
    const nextRemote = remoteChunks[remoteIndex];
    const localStartsHere = nextLocal !== undefined && nextLocal.baseStart === cursor;
    const remoteStartsHere =
      nextRemote !== undefined && nextRemote.baseStart === cursor;

    if (!localStartsHere && !remoteStartsHere) {
      if (cursor < baseLines.length) {
        merged.push(baseLines[cursor]);
        cursor++;
        continue;
      }
      break;
    }

    const regionStart = cursor;
    let regionEnd = cursor;
    let localStart: number | null = null;
    let localEnd = 0;
    let remoteStart: number | null = null;
    let remoteEnd = 0;

    let expanded = true;
    while (expanded) {
      expanded = false;
      while (
        localIndex < localChunks.length &&
        localChunks[localIndex].baseStart <= regionEnd
      ) {
        const chunk = localChunks[localIndex++];
        if (localStart === null) localStart = chunk.otherStart;
        localEnd = chunk.otherEnd;
        if (chunk.baseEnd > regionEnd) {
          regionEnd = chunk.baseEnd;
          expanded = true;
        }
      }
      while (
        remoteIndex < remoteChunks.length &&
        remoteChunks[remoteIndex].baseStart <= regionEnd
      ) {
        const chunk = remoteChunks[remoteIndex++];
        if (remoteStart === null) remoteStart = chunk.otherStart;
        remoteEnd = chunk.otherEnd;
        if (chunk.baseEnd > regionEnd) {
          regionEnd = chunk.baseEnd;
          expanded = true;
        }
      }
    }

    const baseRegion = baseLines.slice(regionStart, regionEnd);
    const localRegion =
      localStart === null ? baseRegion : localLines.slice(localStart, localEnd);
    const remoteRegion =
      remoteStart === null ? baseRegion : remoteLines.slice(remoteStart, remoteEnd);

    if (arraysEqual(localRegion, remoteRegion)) {
      merged.push(...localRegion);
    } else if (localStart === null) {
      merged.push(...remoteRegion);
    } else if (remoteStart === null) {
      merged.push(...localRegion);
    } else {
      conflictCount++;
      merged.push(
        CONFLICT_MARKER_START,
        ...localRegion,
        CONFLICT_MARKER_MIDDLE,
        ...remoteRegion,
        CONFLICT_MARKER_END
      );
    }

    cursor = regionEnd;
  }

  return {
    merged: merged.join("\n"),
    clean: conflictCount === 0,
    conflictCount,
  };
}

/** True when the content still contains an unresolved conflict marker. */
export function hasConflictMarkers(content: string): boolean {
  return content.includes(CONFLICT_MARKER_START);
}
