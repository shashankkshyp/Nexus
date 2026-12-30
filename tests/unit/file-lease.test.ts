// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFileLease } from "@/features/editor/utils/file-lease";

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  vi.stubGlobal("navigator", { ...navigator, locks: undefined });
});
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

describe("file editing leases", () => {
  it("uses browser locks when available and releases them on close", async () => {
    let held = false;
    const request = vi.fn(async (_key: string, _options: unknown, callback: (lock: object | null) => Promise<void>) => {
      if (held) return callback(null);
      held = true;
      try { await callback({}); } finally { held = false; }
    });
    vi.stubGlobal("navigator", { ...navigator, locks: { request } });
    const first = createFileLease("p:f", vi.fn());
    const second = createFileLease("p:f", vi.fn());
    try {
      await Promise.resolve();
      expect(first.isOwned()).toBe(true);
      expect(second.isOwned()).toBe(false);
      first.stop();
      await vi.advanceTimersByTimeAsync(2100);
      expect(second.isOwned()).toBe(true);
    } finally { first.stop(); second.stop(); }
  });

  it("serializes editing and transfers ownership after closing the first tab", () => {
    const firstStatus = vi.fn();
    const secondStatus = vi.fn();
    const first = createFileLease("project:file", firstStatus);
    const second = createFileLease("project:file", secondStatus);
    try {
      expect(first.isOwned()).toBe(true);
      expect(second.isOwned()).toBe(false);
      expect(secondStatus).toHaveBeenCalledWith("other");
      first.stop();
      vi.advanceTimersByTime(2000);
      expect(second.isOwned()).toBe(true);
      expect(secondStatus).toHaveBeenLastCalledWith("owned");
    } finally { second.stop(); }
  });

  it("releases on page hide and reacquires on page show", () => {
    const lease = createFileLease("project:file", vi.fn());
    try {
      window.dispatchEvent(new Event("pagehide"));
      expect(lease.isOwned()).toBe(false);
      window.dispatchEvent(new Event("pageshow"));
      expect(lease.isOwned()).toBe(true);
    } finally { lease.stop(); }
  });

  it("recovers a stale lease and scopes locks by file", () => {
    localStorage.setItem("nexus:editor-lease:project:file", JSON.stringify({ token: "old", expires: Date.now() - 1 }));
    const first = createFileLease("project:file", vi.fn());
    const second = createFileLease("project:other", vi.fn());
    try { expect(first.isOwned()).toBe(true); expect(second.isOwned()).toBe(true); }
    finally { first.stop(); second.stop(); }
  });
});
