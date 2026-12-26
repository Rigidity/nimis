import { expect, it, vi } from "vitest";
import { toast } from "sonner";
import type { StoredEvent, Thread } from "@shared/types";
import { hiddenPreview } from "@shared/attention";
import { silentReplySequence, showRecap } from "./alerts";

vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { dismiss: vi.fn() }) }));

it("shows one focused recap with only the allowed preview and leaves background delivery to the host", () => {
  const event = { type: "thread-attention", threadId: "a", reason: "finished", recap: "First\nSecond" } as const;
  showRecap(event, false, true);
  showRecap({ ...event, recap: undefined }, true, true);
  expect(toast).not.toHaveBeenCalled();
  showRecap(event, true, true);
  expect(toast).toHaveBeenCalledOnce();
  expect(toast).toHaveBeenLastCalledWith("Nimis · Threads not resumed", expect.objectContaining({ description: event.recap }));
  showRecap(event, true, false);
  expect(toast).toHaveBeenLastCalledWith("Nimis · Threads not resumed", expect.objectContaining({ description: hiddenPreview }));
});

it("withdraws a recap once its thread is seen or deleted", () => {
  const thread = { id: "a", attentionAt: 10, settledAt: null, snoozedUntil: null, status: "idle" } as Thread;
  for (const gone of [{ type: "thread-updated", thread: { ...thread, attentionAt: null } }, { type: "thread-deleted", threadId: "a" }] as const) {
    showRecap({ type: "thread-attention", threadId: "a", reason: "failed", recap: "Ready" }, true, true);
    vi.mocked(toast.dismiss).mockClear();
    showRecap({ type: "thread-updated", thread }, true, true);
    expect(toast.dismiss).not.toHaveBeenCalled();
    showRecap(gone, true, true);
    expect(toast.dismiss).toHaveBeenCalledWith("attention-recap");
  }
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

it.each(["events-disconnected", "resync"] as const)("withdraws a detailed recap on %s", type => {
  showRecap({ type: "thread-attention", threadId: "a", reason: "finished", recap: "Ready" }, true, true);
  vi.mocked(toast.dismiss).mockClear();
  showRecap({ type }, true, true);
  expect(toast.dismiss).toHaveBeenCalledWith("attention-recap");
});
