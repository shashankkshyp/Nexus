/** Coalesce streaming deltas into serialized snapshots for reactive readers. */
export function createStreamBatcher(
  write: (content: string) => Promise<unknown>,
  onError: (error: unknown) => void,
  intervalMs = 200,
) {
  let content = "";
  let dirty = false;
  let closed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let inFlight: Promise<void> | undefined;

  function schedule() {
    if (closed || timer !== undefined || inFlight || !dirty) return;
    timer = setTimeout(() => {
      timer = undefined;
      void send();
    }, intervalMs);
  }

  function send(): Promise<void> {
    if (inFlight) return inFlight;
    if (!dirty) return Promise.resolve();
    const snapshot = content;
    dirty = false;
    // Start in a microtask so even a synchronous throw cannot race assignment.
    inFlight = Promise.resolve()
      .then(() => write(snapshot))
      .then(() => undefined, (error: unknown) => { onError(error); })
      .finally(() => {
        inFlight = undefined;
        schedule();
      });
    return inFlight;
  }

  return {
    append(delta: string) {
      if (closed || !delta) return;
      content += delta;
      dirty = true;
      schedule();
    },
    /** Stop scheduling and wait for the latest snapshot before finalization. */
    async close() {
      closed = true;
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
      if (inFlight) await inFlight;
      if (dirty) await send();
      return content;
    },
  };
}
