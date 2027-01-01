import { afterEach, describe, expect, it, vi } from "vitest";
import { createStreamBatcher } from "@/features/conversations/inngest/stream-batcher";

describe("stream batching", () => {
  afterEach(() => vi.useRealTimers());

  it("coalesces many deltas into live snapshots and flushes the tail", async () => {
    vi.useFakeTimers();
    const write = vi.fn<(content: string) => Promise<void>>().mockResolvedValue(undefined);
    const stream = createStreamBatcher(write, vi.fn(), 200);

    for (let i = 0; i < 100; i++) stream.append("a");
    expect(write).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(200);
    expect(write).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenLastCalledWith("a".repeat(100));

    stream.append("b");
    expect(await stream.close()).toBe("a".repeat(100) + "b");
    expect(write).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1000);
    expect(write).toHaveBeenCalledTimes(2);
  });

  it("serializes slow writes and waits for the final snapshot", async () => {
    vi.useFakeTimers();
    let finishFirst!: () => void;
    const write = vi.fn<(content: string) => Promise<void>>()
      .mockImplementationOnce(() => new Promise<void>((resolve) => { finishFirst = resolve; }))
      .mockResolvedValue(undefined);
    const stream = createStreamBatcher(write, vi.fn(), 200);
    stream.append("one");
    await vi.advanceTimersByTimeAsync(200);
    stream.append(" two");
    await vi.advanceTimersByTimeAsync(1000);
    expect(write).toHaveBeenCalledTimes(1);
    const closing = stream.close();
    finishFirst();
    expect(await closing).toBe("one two");
    expect(write.mock.calls).toEqual([["one"], ["one two"]]);
  });

  it("reports write failures and continues with later snapshots", async () => {
    vi.useFakeTimers();
    const error = new Error("write failed");
    const write = vi.fn<(content: string) => Promise<void>>()
      .mockRejectedValueOnce(error).mockResolvedValue(undefined);
    const onError = vi.fn();
    const stream = createStreamBatcher(write, onError, 200);
    stream.append("one");
    await vi.advanceTimersByTimeAsync(200);
    expect(onError).toHaveBeenCalledWith(error);
    stream.append(" two");
    expect(await stream.close()).toBe("one two");
    expect(write).toHaveBeenLastCalledWith("one two");
  });
});
