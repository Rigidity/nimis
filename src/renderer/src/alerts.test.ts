import { expect, it, vi } from "vitest";
import { toast } from "sonner";
import type { StoredEvent, Thread } from "@shared/types";
import { hiddenPreview } from "@shared/attention";
import { silentReplySequence, showCatchUp, withdrawPreview } from "./alerts";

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
  showCatchUp({ type: "paired-attention", threadId: "b", status: "idle", machine: "Other", recap: true }, true, true);
  expect(toast).toHaveBeenLastCalledWith("Nimis · Catch-up", expect.objectContaining({ description: hiddenPreview }));
});

it("dismisses exact members only on explicit dismissal, never on timeout", () => {
  const dismissAlert = vi.fn(async () => {});
  vi.stubGlobal("window", { nimis: { dismissAlert } });
  try {
    const members = [{ threadId: "a", stamp: "10" }, { threadId: "paired/b/c", stamp: "20" }];
    const show = () => {
      showCatchUp({ type: "thread-attention", threadId: "a", reason: "finished", recap: "Ready", members }, true, true);
      const options = vi.mocked(toast).mock.calls.at(-1)![1]!;
      expect(options.closeButton).toBe(true);
      expect(options.description).toBe("Includes updates from linked computers.\nReady");
      return options;
    };
    show().onAutoClose?.({} as never);
    const withdrawing = show();
    withdrawPreview();
    expect(toast.dismiss).toHaveBeenCalledWith("attention-recap");
    withdrawing.onDismiss!({} as never);
    expect(dismissAlert).not.toHaveBeenCalled();
    show().onDismiss!({} as never);
    expect(dismissAlert.mock.calls).toEqual([["a", "10"], ["paired/b/c", "20"]]);
  } finally {
    vi.unstubAllGlobals();
  }
});

it.each([true, false])("withdraws an invalidated member without acknowledging the others (preview %s)", preview => {
  const members = [{ threadId: "a", stamp: "10" }, { threadId: "b", stamp: "wake/approval:ask" }];
  showCatchUp({ type: "thread-attention", threadId: "a", reason: "finished", recap: "Ready", members }, true, preview);
  const handlers = vi.mocked(toast).mock.calls.at(-1)![1]!;
  vi.mocked(toast.dismiss).mockClear();
  showCatchUp({ type: "approval-resolved", id: "other", threadId: "b" }, false, preview);
  expect(toast.dismiss).not.toHaveBeenCalled();
  showCatchUp({ type: "approval-resolved", id: "ask", threadId: "b" }, false, preview);
  expect(toast.dismiss).toHaveBeenCalledOnce();
  // No window in this test. A stale handler trying to acknowledge would throw.
  handlers.onDismiss!({} as never);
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

it("withdraws a stale wake reminder when the result replaces it without clearing attention", () => {
  const thread = { id: "a", attentionAt: 10, settledAt: null, snoozedUntil: null, status: "running" } as Thread;
  showCatchUp({ type: "thread-attention", threadId: "a", reason: "snooze-ended", recap: "Reminder",
    members: [{ threadId: "a", stamp: "wake/10" }] }, true, true);
  vi.mocked(toast.dismiss).mockClear();
  showCatchUp({ type: "thread-updated", thread }, true, true);
  expect(toast.dismiss).not.toHaveBeenCalled();
  showCatchUp({ type: "thread-updated", thread: { ...thread, status: "idle", attentionAt: 11 } }, true, true);
  expect(toast.dismiss).toHaveBeenCalledOnce();
});
