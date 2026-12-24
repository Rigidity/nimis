import { afterEach, expect, it, vi } from "vitest";
import { toast } from "sonner";
import type { RelaunchInfo } from "@shared/types";
import { showFailedUpdate } from "./failedUpdate";

vi.mock("sonner", () => ({ toast: { warning: vi.fn(), dismiss: vi.fn() } }));
afterEach(() => vi.clearAllMocks());

const info = (fellBackAt?: number): RelaunchInfo => ({ running: { branch: "main", commit: "abc" }, state: { status: "idle" }, ...(fellBackAt ? { fellBackAt } : {}) });
function storage() {
  const items = new Map<string, string>();
  return { getItem: (key: string) => items.get(key) ?? null, setItem: (key: string, value: string) => void items.set(key, value) };
}

it("says an update failed until that's dismissed, and says so again for the next one", () => {
  const seen = storage();
  showFailedUpdate(info(1), seen);
  showFailedUpdate(info(1), seen);
  expect(toast.warning).toHaveBeenCalledTimes(2);
  const [text, options] = vi.mocked(toast.warning).mock.calls[0];
  expect(text).toBe("The update failed. Nimis is running the previous version.");
  expect(options).toMatchObject({ duration: Infinity });
  options!.onDismiss!({ id: 1 } as never);
  showFailedUpdate(info(1), seen);
  expect(toast.warning).toHaveBeenCalledTimes(2);
  showFailedUpdate(info(2), seen);
  expect(toast.warning).toHaveBeenCalledTimes(3);
});

it("says nothing after an ordinary start, and takes the notice away once an update works", () => {
  for (const ordinary of [info(), null]) {
    showFailedUpdate(ordinary, storage());
    expect(toast.dismiss).toHaveBeenLastCalledWith("failed-update");
  }
  expect(toast.dismiss).toHaveBeenCalledTimes(2);
  expect(toast.warning).not.toHaveBeenCalled();
});

it("can still be dismissed when storage is full", () => {
  showFailedUpdate(info(1), { getItem: () => null, setItem: () => { throw new Error("QuotaExceededError"); } });
  expect(() => vi.mocked(toast.warning).mock.calls[0][1]!.onDismiss!({ id: 1 } as never)).not.toThrow();
});
