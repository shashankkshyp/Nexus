export type LeaseStatus = "pending" | "owned" | "other" | "unavailable";

const LEASE_MS = 8000;
const RETRY_MS = 2000;
const DB_NAME = "nexus-editor-leases";
const DB_STORE = "mutex";

type LeaseRecord = { token: string; expires: number };

let dbFactory: IDBFactory | undefined;
let dbPromise: Promise<IDBDatabase | null> | undefined;

function parseLease(raw: string | null): LeaseRecord | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<LeaseRecord>;
    if (typeof parsed.token !== "string" || typeof parsed.expires !== "number") return null;
    return { token: parsed.token, expires: parsed.expires };
  } catch {
    return null;
  }
}

/** Commit only when `read` still returns the snapshot this claim decided from. */
export function commitLeaseClaim(
  read: () => string | null,
  write: (value: string) => void,
  token: string,
  now: number,
  ttl: number,
): "owned" | "other" {
  const seen = read();
  const existing = parseLease(seen);
  if (existing && existing.token !== token && existing.expires > now) return "other";
  if (read() !== seen) return "other";
  const next = JSON.stringify({ token, expires: now + ttl } satisfies LeaseRecord);
  write(next);
  return read() === next ? "owned" : "other";
}

function openLeaseDb(): Promise<IDBDatabase | null> {
  const factory = globalThis.indexedDB;
  if (!factory) return Promise.resolve(null);
  if (!dbPromise || dbFactory !== factory) {
    dbFactory = factory;
    dbPromise = new Promise((resolve) => {
      let request: IDBOpenDBRequest;
      try {
        request = factory.open(DB_NAME, 1);
      } catch {
        resolve(null);
        return;
      }
      let settled = false;
      const finish = (db: IDBDatabase | null) => {
        if (settled) return;
        settled = true;
        resolve(db);
      };
      request.onupgradeneeded = () => {
        if (!request.result.objectStoreNames.contains(DB_STORE)) request.result.createObjectStore(DB_STORE);
      };
      request.onsuccess = () => {
        const db = request.result;
        db.onversionchange = () => {
          db.close();
          if (dbPromise) dbPromise = undefined;
        };
        db.onclose = () => {
          if (dbPromise) dbPromise = undefined;
        };
        finish(db);
      };
      request.onerror = () => {
        dbPromise = undefined;
        finish(null);
      };
      request.onblocked = () => {
        dbPromise = undefined;
        finish(null);
      };
    });
  }
  return dbPromise;
}

function runExclusive<T>(fn: () => T): Promise<T> {
  return openLeaseDb().then((db) => {
    if (!db) return Promise.reject(new Error("unavailable"));
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      let tx: IDBTransaction;
      try {
        tx = db.transaction(DB_STORE, "readwrite");
      } catch (error) {
        dbPromise = undefined;
        reject(error);
        return;
      }
      const fail = () => {
        if (settled) return;
        settled = true;
        reject(tx.error ?? new Error("unavailable"));
      };
      tx.onabort = fail;
      tx.onerror = fail;
      const request = tx.objectStore(DB_STORE).put({ at: Date.now() }, "editor");
      request.onsuccess = () => {
        if (settled) return;
        settled = true;
        try { resolve(fn()); } catch (error) { reject(error); }
      };
    });
  });
}

export function createFileLease(name: string, onStatus: (status: LeaseStatus) => void) {
  const key = `nexus:editor-lease:${name}`;
  const token = globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random()}`;
  let status: LeaseStatus = "pending";
  let paused = false;
  let stopped = false;
  let pending = false;
  let fallback = !navigator.locks;
  let callbackActive = false;
  let attempt = 0;
  let releaseLock: (() => void) | undefined;

  function report(next: LeaseStatus) {
    if (status !== next) { status = next; onStatus(next); }
  }
  function readRaw() {
    return localStorage.getItem(key);
  }
  function removeIfOwned() {
    try { if (parseLease(readRaw())?.token === token) localStorage.removeItem(key); } catch { /* Storage unavailable. */ }
  }
  function releaseLocal() {
    if (!fallback) return;
    if (!globalThis.indexedDB) { removeIfOwned(); return; }
    void runExclusive(removeIfOwned).catch(() => { /* DB unavailable; lease expires naturally. */ });
  }
  function endLockAttempt() {
    attempt += 1;
    releaseLock?.();
    releaseLock = undefined;
    callbackActive = false;
  }
  function requestLock() {
    if (paused || stopped || pending || callbackActive) return;
    const current = ++attempt;
    pending = true;
    // Web Locks forbids combining `ifAvailable: true` with `signal` (throws TypeError).
    void navigator.locks.request(key, { ifAvailable: true }, async (lock) => {
      if (current !== attempt || !lock || paused || stopped) {
        if (current === attempt && !paused && !stopped) report("other");
        return;
      }
      callbackActive = true;
      report("owned");
      try {
        await new Promise<void>((resolve) => {
          releaseLock = resolve;
          if (current !== attempt || paused || stopped) resolve();
        });
      } finally {
        callbackActive = false;
        releaseLock = undefined;
        if (current === attempt && !paused && !stopped) report("pending");
      }
    }).catch((error: unknown) => {
      if (stopped || paused || current !== attempt) return;
      if (error instanceof DOMException && error.name === "AbortError") return;
      fallback = true;
      if (!paused && !stopped) claimFallback();
    }).finally(() => {
      if (current === attempt) pending = false;
    });
  }
  function claimFallback() {
    if (paused || stopped || pending) return;
    if (!globalThis.indexedDB) { report("unavailable"); return; }
    pending = true;
    void runExclusive(() => {
      if (paused || stopped) { removeIfOwned(); return "pending" as const; }
      try {
        return commitLeaseClaim(readRaw, (value) => localStorage.setItem(key, value), token, Date.now(), LEASE_MS);
      } catch {
        return "unavailable" as const;
      }
    }).then((next) => {
      if (paused || stopped) { removeIfOwned(); return; }
      report(next);
    }).catch(() => {
      if (!paused && !stopped) report("unavailable");
    }).finally(() => { pending = false; });
  }
  function tick() {
    if (paused || stopped) return;
    if (!fallback) requestLock();
    else claimFallback();
  }
  function pause() {
    paused = true;
    endLockAttempt();
    releaseLocal();
    report("pending");
  }
  function resume() { paused = false; tick(); }
  function onStorage(event: StorageEvent) {
    if (event.key !== key && event.key !== null) return;
    if (fallback && status === "owned") {
      try {
        const lease = parseLease(readRaw());
        if (!lease || lease.token !== token || lease.expires <= Date.now()) report("other");
      } catch {
        report("unavailable");
        return;
      }
    }
    tick();
  }
  const interval = window.setInterval(tick, RETRY_MS);
  window.addEventListener("storage", onStorage);
  window.addEventListener("pagehide", pause);
  window.addEventListener("pageshow", resume);
  document.addEventListener("visibilitychange", tick);
  tick();
  return {
    isOwned() {
      if (paused || stopped) return false;
      if (!fallback) return callbackActive;
      if (status === "unavailable") return true; // Server-side conditional saves still apply.
      try {
        const lease = parseLease(readRaw());
        return status === "owned" && lease?.token === token && lease.expires > Date.now();
      } catch { return false; }
    },
    stop() {
      stopped = true;
      window.clearInterval(interval);
      window.removeEventListener("storage", onStorage);
      window.removeEventListener("pagehide", pause);
      window.removeEventListener("pageshow", resume);
      document.removeEventListener("visibilitychange", tick);
      endLockAttempt();
      releaseLocal();
    },
  };
}
