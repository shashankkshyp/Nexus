export type LeaseStatus = "pending" | "owned" | "other" | "unavailable";
const LEASE_MS = 8000;
const RETRY_MS = 2000;

export function createFileLease(name: string, onStatus: (status: LeaseStatus) => void) {
  const key = `nexus:editor-lease:${name}`;
  const token = globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random()}`;
  let status: LeaseStatus = "pending";
  let paused = false;
  let stopped = false;
  let pending = false;
  let fallback = !navigator.locks;
  let releaseLock: (() => void) | undefined;

  function report(next: LeaseStatus) {
    if (status !== next) { status = next; onStatus(next); }
  }
  function readLease(): { token: string; expires: number } | null {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : null;
  }
  function release() {
    releaseLock?.();
    releaseLock = undefined;
    if (fallback) {
      try { if (readLease()?.token === token) localStorage.removeItem(key); } catch { /* Storage unavailable. */ }
    }
  }
  function tick() {
    if (paused || stopped) return;
    if (!fallback) {
      if (pending || status === "owned") return;
      pending = true;
      void navigator.locks.request(key, { ifAvailable: true }, async (lock) => {
        if (!lock || paused || stopped) { if (!paused && !stopped) report("other"); return; }
        report("owned");
        await new Promise<void>((resolve) => { releaseLock = resolve; });
      }).catch(() => { fallback = true; if (!paused && !stopped) tick(); })
        .finally(() => { pending = false; });
      return;
    }
    try {
      const lease = readLease();
      const now = Date.now();
      if (!lease || lease.token === token || lease.expires <= now) {
        localStorage.setItem(key, JSON.stringify({ token, expires: now + LEASE_MS }));
        report(readLease()?.token === token ? "owned" : "other");
      } else report("other");
    } catch { report("unavailable"); }
  }
  function pause() { paused = true; release(); report("pending"); }
  function resume() { paused = false; tick(); }
  function onStorage(event: StorageEvent) { if (event.key === key || event.key === null) tick(); }
  const interval = window.setInterval(tick, RETRY_MS);
  window.addEventListener("storage", onStorage);
  window.addEventListener("pagehide", pause);
  window.addEventListener("pageshow", resume);
  document.addEventListener("visibilitychange", tick);
  tick();
  return {
    isOwned() {
      if (paused || stopped) return false;
      if (status === "unavailable") return true; // Server-side conditional saves still apply.
      if (status !== "owned") return false;
      if (!fallback) return true;
      try {
        const lease = readLease();
        return lease?.token === token && lease.expires > Date.now();
      } catch { return false; }
    },
    stop() {
      stopped = true;
      window.clearInterval(interval);
      window.removeEventListener("storage", onStorage);
      window.removeEventListener("pagehide", pause);
      window.removeEventListener("pageshow", resume);
      document.removeEventListener("visibilitychange", tick);
      release();
    },
  };
}
