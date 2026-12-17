import { expect, it, vi } from "vitest";
import { toast } from "sonner";
import { hiddenPreview } from "@shared/attention";
import { showCatchUp, withdrawPreview } from "./alerts";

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
      expect(options.description).toBe("Includes updates from linked Macs.\nReady");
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
