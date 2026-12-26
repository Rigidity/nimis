import { expect, it, vi } from "vitest";
import { toast } from "sonner";
import type { StoredEvent, Thread } from "@shared/types";
import { hiddenPreview } from "@shared/attention";
import { silentReplySequence, showCatchUp } from "./alerts";

vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { dismiss: vi.fn() }) }));

it("shows one focused catch-up with only the allowed preview and leaves background delivery to the host", () => {
  const event = { type: "thread-attention", threadId: "a", reason: "finished", recap: "First\nSecond" } as const;
  showCatchUp(event, false, true);
  showCatchUp({ ...event, recap: undefined }, true, true);
  expect(toast).not.toHaveBeenCalled();
  showCatchUp(event, true, true);
  expect(toast).toHaveBeenCalledOnce();
  expect(toast).toHaveBeenLastCalledWith("Nimis · Catch-up", expect.objectContaining({ description: event.recap }));
  showCatchUp(event, true, false);
  expect(toast).toHaveBeenLastCalledWith("Nimis · Catch-up", expect.objectContaining({ description: hiddenPreview }));
});

it("acknowledges a silent reply in the open thread even without an inbox timestamp", () => {
  const thread = { id: "a", status: "idle", attentionAt: null, assistantId: "home" } as Thread;
  const event = { threadId: "a", seq: 10 } as StoredEvent;
  expect(silentReplySequence(thread, true, event)).toBe(10);
  expect(silentReplySequence(thread, false, event)).toBeUndefined();
  expect(silentReplySequence(thread, true)).toBeUndefined();
  expect(silentReplySequence(thread, true, { ...event, threadId: "b" })).toBeUndefined();
  expect(silentReplySequence({ ...thread, status: "running" }, true, event)).toBeUndefined();
});

it.each(["events-disconnected", "resync"] as const)("withdraws a detailed catch-up on %s", type => {
  showCatchUp({ type: "thread-attention", threadId: "a", reason: "finished", recap: "Ready" }, true, true);
  vi.mocked(toast.dismiss).mockClear();
  showCatchUp({ type }, true, true);
  expect(toast.dismiss).toHaveBeenCalledWith("attention-recap");
});
