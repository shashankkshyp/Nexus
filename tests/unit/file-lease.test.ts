// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { commitLeaseClaim, createFileLease } from "@/features/editor/utils/file-lease";

function installSerializingIndexedDb() {
  const queue: Array<() => void> = [];
  let running = false;
  function pump() {
    if (running) return;
    const job = queue.shift();
    if (!job) return;
    running = true;
    job();
  }
  function enqueue(job: () => void) {
    queue.push(job);
    pump();
  }
  function finishJob() {
    queueMicrotask(() => {
      running = false;
      pump();
    });
  }
  const db = {
    objectStoreNames: { contains: () => true },
    transaction() {
      return {
        onabort: null as (() => void) | null,
        onerror: null as (() => void) | null,
        objectStore() {
          return {
            put() {
              const request = { onsuccess: null as (() => void) | null };
              queueMicrotask(() => {
                enqueue(() => {
                  request.onsuccess?.();
                  finishJob();
                });
              });
              return request;
            },
          };
        },
      };
    },
  };
  vi.stubGlobal("indexedDB", {
    open() {
      const request = {
        result: db,
        onsuccess: null as (() => void) | null,
        onerror: null as (() => void) | null,
        onblocked: null as (() => void) | null,
        onupgradeneeded: null as (() => void) | null,
      };
      queueMicrotask(() => request.onsuccess?.());
      return request;
    },
  });
}

async function settle() {
  await vi.advanceTimersByTimeAsync(0);
}

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  vi.stubGlobal("navigator", { ...navigator, locks: undefined });
  installSerializingIndexedDb();
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); });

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
      await settle();
      expect(first.isOwned()).toBe(true);
      expect(second.isOwned()).toBe(false);
      first.stop();
      await vi.advanceTimersByTimeAsync(2100);
      expect(second.isOwned()).toBe(true);
    } finally { first.stop(); second.stop(); }
  });

  it("does not combine ifAvailable with signal when requesting browser locks", async () => {
    const request = vi.fn(async (_key: string, options: { ifAvailable?: boolean; signal?: AbortSignal }, callback: (lock: object | null) => Promise<void>) => {
      if (options.ifAvailable && options.signal) {
        throw new TypeError("Cannot use 'signal' and 'ifAvailable' together");
      }
      await callback({});
    });
    vi.stubGlobal("navigator", { ...navigator, locks: { request } });
    const statuses = vi.fn();
    const lease = createFileLease("p:f", statuses);
    try {
      await settle();
      expect(request).toHaveBeenCalledTimes(1);
      expect(lease.isOwned()).toBe(true);
      expect(statuses).toHaveBeenCalledWith("owned");
      window.dispatchEvent(new Event("pagehide"));
      await settle();
      expect(lease.isOwned()).toBe(false);
      expect(statuses).toHaveBeenLastCalledWith("pending");
    } finally { lease.stop(); }
  });

  it("ignores a browser lock that arrives after stop()", async () => {
    let grant: ((lock: object | null) => Promise<void>) | undefined;
    const request = vi.fn((_key: string, _options: unknown, callback: (lock: object | null) => Promise<void>) => {
      grant = callback;
      return new Promise<void>(() => {});
    });
    vi.stubGlobal("navigator", { ...navigator, locks: { request } });
    const statuses = vi.fn();
    const lease = createFileLease("p:f", statuses);
    lease.stop();
    await grant?.({});
    expect(lease.isOwned()).toBe(false);
    expect(statuses).not.toHaveBeenCalledWith("owned");
  });

  it("ignores a browser lock that arrives after the tab is hidden", async () => {
    let grant: ((lock: object | null) => Promise<void>) | undefined;
    const request = vi.fn((_key: string, _options: unknown, callback: (lock: object | null) => Promise<void>) => {
      grant = callback;
      return new Promise<void>(() => {});
    });
    vi.stubGlobal("navigator", { ...navigator, locks: { request } });
    const statuses = vi.fn();
    const lease = createFileLease("p:f", statuses);
    try {
      window.dispatchEvent(new Event("pagehide"));
      await grant?.({});
      expect(lease.isOwned()).toBe(false);
      expect(statuses).not.toHaveBeenCalledWith("owned");
    } finally { lease.stop(); }
  });

  it("serializes editing and transfers ownership after closing the first tab", async () => {
    const firstStatus = vi.fn();
    const secondStatus = vi.fn();
    const first = createFileLease("project:file", firstStatus);
    const second = createFileLease("project:file", secondStatus);
    try {
      await settle();
      expect(first.isOwned()).toBe(true);
      expect(second.isOwned()).toBe(false);
      expect(secondStatus).toHaveBeenCalledWith("other");
      first.stop();
      await vi.advanceTimersByTimeAsync(2000);
      expect(second.isOwned()).toBe(true);
      expect(secondStatus).toHaveBeenLastCalledWith("owned");
    } finally { second.stop(); }
  });

  it("grants overlapping fallback claims to only one tab", async () => {
    const first = createFileLease("project:file", vi.fn());
    const second = createFileLease("project:file", vi.fn());
    try {
      await settle();
      expect([first.isOwned(), second.isOwned()].filter(Boolean)).toHaveLength(1);
    } finally { first.stop(); second.stop(); }
  });

  it("does not commit a fallback claim once the observed record changes", async () => {
    const key = "nexus:editor-lease:project:file";
    let reads = 0;
    const original = Storage.prototype.getItem;
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(function (this: Storage, storageKey: string) {
      if (storageKey === key) {
        reads += 1;
        if (reads === 2) {
          localStorage.setItem(key, JSON.stringify({ token: "other-tab", expires: Date.now() + 30_000 }));
        }
      }
      return original.call(this, storageKey);
    });
    const lease = createFileLease("project:file", vi.fn());
    try {
      await settle();
      expect(lease.isOwned()).toBe(false);
      expect(JSON.parse(localStorage.getItem(key) ?? "{}").token).toBe("other-tab");
    } finally { lease.stop(); }
  });

  it("rejects a stale compare-and-swap from a second tab", () => {
    let record: string | null = null;
    const read = () => record;
    const write = (value: string) => { record = value; };
    expect(commitLeaseClaim(read, write, "tab-a", 1_000, 8_000)).toBe("owned");
    let observations = 0;
    const staleRead = () => {
      observations += 1;
      return observations === 1 ? null : record;
    };
    expect(commitLeaseClaim(staleRead, write, "tab-b", 1_000, 8_000)).toBe("other");
    expect(JSON.parse(record ?? "{}").token).toBe("tab-a");
  });

  it("releases on page hide and reacquires on page show", async () => {
    const lease = createFileLease("project:file", vi.fn());
    try {
      await settle();
      window.dispatchEvent(new Event("pagehide"));
      expect(lease.isOwned()).toBe(false);
      window.dispatchEvent(new Event("pageshow"));
      await settle();
      expect(lease.isOwned()).toBe(true);
    } finally { lease.stop(); }
  });

  it("recovers a stale lease and scopes locks by file", async () => {
    localStorage.setItem("nexus:editor-lease:project:file", JSON.stringify({ token: "old", expires: Date.now() - 1 }));
    const first = createFileLease("project:file", vi.fn());
    const second = createFileLease("project:other", vi.fn());
    try {
      await settle();
      expect(first.isOwned()).toBe(true);
      expect(second.isOwned()).toBe(true);
    } finally { first.stop(); second.stop(); }
  });

  it("reports coordination unavailable when neither locks nor IndexedDB exist", () => {
    vi.stubGlobal("indexedDB", undefined);
    const statuses = vi.fn();
    const lease = createFileLease("project:file", statuses);
    try {
      expect(statuses).toHaveBeenCalledWith("unavailable");
      expect(lease.isOwned()).toBe(true);
      expect(localStorage.getItem("nexus:editor-lease:project:file")).toBeNull();
    } finally { lease.stop(); }
  });

  it("does not throw when storage fails during a storage event", async () => {
    const statuses = vi.fn();
    const lease = createFileLease("project:file", statuses);
    try {
      await settle();
      expect(lease.isOwned()).toBe(true);
      vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
        throw new DOMException("Access denied", "SecurityError");
      });
      expect(() => {
        window.dispatchEvent(new StorageEvent("storage", { key: "nexus:editor-lease:project:file" }));
      }).not.toThrow();
      expect(statuses).toHaveBeenLastCalledWith("unavailable");
    } finally { lease.stop(); }
  });

  it("keeps another tab's lease when a paused tab releases", async () => {
    const key = "nexus:editor-lease:project:file";
    const lease = createFileLease("project:file", vi.fn());
    try {
      await settle();
      expect(lease.isOwned()).toBe(true);
      // Simulate another tab acquiring after expiry before the release runs.
      localStorage.setItem(key, JSON.stringify({ token: "other-tab", expires: Date.now() + 30_000 }));
      window.dispatchEvent(new Event("pagehide"));
      await settle();
      expect(JSON.parse(localStorage.getItem(key) ?? "{}").token).toBe("other-tab");
    } finally { lease.stop(); }
  });
});
