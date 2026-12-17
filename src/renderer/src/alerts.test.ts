import { expect, it, vi } from "vitest";
import { toast } from "sonner";
import { hiddenPreview } from "@shared/attention";
import { showCatchUp } from "./alerts";

vi.mock("sonner", () => ({ toast: vi.fn() }));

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
    showCatchUp({ type: "thread-attention", threadId: "a", reason: "finished", recap: "Ready", members }, true, true);
    const handlers = vi.mocked(toast).mock.calls.at(-1)![1]!;
    handlers.onAutoClose?.({} as never);
    expect(dismissAlert).not.toHaveBeenCalled();
    handlers.onDismiss!({} as never);
    expect(dismissAlert.mock.calls).toEqual([["a", "10"], ["paired/b/c", "20"]]);
  } finally {
    vi.unstubAllGlobals();
  }
});
