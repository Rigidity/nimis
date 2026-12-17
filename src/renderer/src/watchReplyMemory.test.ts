import { expect, it, vi } from "vitest";
import type { BackendEvent, Thread } from "@shared/types";
import type { ReplyMemory } from "@shared/memory";
import { watchReplyMemory } from "./watchReplyMemory";

it("drops delayed results after forgetting and switching homes, even for the same turn number", async () => {
  const requests: ((result: ReplyMemory | null) => void)[] = [];
  let emit!: (event: BackendEvent) => void;
  const off = vi.fn();
  const api = {
    onEvent(listener: typeof emit) { emit = listener; return off; },
    inspectReplyMemory: vi.fn(() => new Promise<ReplyMemory | null>(resolve => requests.push(resolve))),
  };
  const show = vi.fn();
  const stop = watchReplyMemory(new EventTarget(), api, "first", "one", 3, show);
  emit({ type: "assignments-changed" });
  stop();
  expect(off).toHaveBeenCalledOnce();
  const close = watchReplyMemory(new EventTarget(), api, "second", "two", 3, show);
  expect(api.inspectReplyMemory).toHaveBeenLastCalledWith("second", "two", 3);
  const stale = { suppliedAt: 1, partial: false, inspectionPartial: false, entries: [{ source: "old", text: "hidden" }] };
  requests[0](stale);
  requests[1](stale);
  emit({ type: "thread-deleted", threadId: "linked" });
  requests[2](stale);
  requests[3](null);
  await vi.waitFor(() => expect(show).toHaveBeenLastCalledWith(null));
  expect(show).not.toHaveBeenCalledWith(stale);
  close();
});

it.each(["private", "incognito"] as const)("discards a late inspection after %s access loss", async privacy => {
  const focus = new EventTarget();
  let emit!: (event: BackendEvent) => void;
  let resolve!: (value: ReplyMemory) => void;
  const api = {
    onEvent(listener: typeof emit) { emit = listener; return () => {}; },
    inspectReplyMemory: vi.fn(() => new Promise<ReplyMemory>(done => { resolve = done; })),
  };
  const show = vi.fn();
  const close = watchReplyMemory(focus, api, "home", "owner", 3, show);
  emit({ type: "thread-updated", thread: { id: "owner", privacy } as Thread });
  resolve({ suppliedAt: 1, partial: false, inspectionPartial: false, entries: [{ source: "old", text: "hidden" }] });
  focus.dispatchEvent(new Event("focus"));
  expect(api.inspectReplyMemory).toHaveBeenCalledOnce();
  await new Promise(done => setTimeout(done, 0));
  expect(show.mock.calls).toEqual([[undefined], [null]]);
  close();
});

it("rechecks open results on focus and at the UTC cutoff and stops when closed", async () => {
  vi.useFakeTimers();
  try {
    vi.setSystemTime(new Date("2026-12-18T23:59:59Z"));
    const focus = new EventTarget();
    const api = { onEvent: () => () => {}, inspectReplyMemory: vi.fn(async () => null) };
    const close = watchReplyMemory(focus, api, "home", "owner", 3, vi.fn());
    focus.dispatchEvent(new Event("focus"));
    await vi.advanceTimersByTimeAsync(999);
    expect(api.inspectReplyMemory).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(api.inspectReplyMemory).toHaveBeenCalledTimes(3);
    close();
    focus.dispatchEvent(new Event("focus"));
    await vi.advanceTimersByTimeAsync(86_400_000);
    expect(api.inspectReplyMemory).toHaveBeenCalledTimes(3);
  } finally { vi.useRealTimers(); }
});
