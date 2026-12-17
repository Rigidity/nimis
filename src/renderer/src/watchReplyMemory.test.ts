import { expect, it, vi } from "vitest";
import type { BackendEvent } from "@shared/types";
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
  const stop = watchReplyMemory(api, "first", "one", 3, show);
  emit({ type: "assignments-changed" });
  stop();
  expect(off).toHaveBeenCalledOnce();
  const close = watchReplyMemory(api, "second", "two", 3, show);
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
