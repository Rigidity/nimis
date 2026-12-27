import { expect, it, vi } from "vitest";
import { toast } from "sonner";
import { percentages, showMemoryWarning } from "./ComputerStats";

it("shows capacity used and CPU busy since the last visible sample", () => {
  const sample = { memoryWarning: null, disk: { free: 1, total: 3 }, cpu: { idle: 110, total: 240 }, ram: { free: 0, total: 100 } };
  expect(percentages(sample, null)).toEqual({ SSD: "67%", CPU: "—", RAM: "100%" });
  expect(percentages(sample, { idle: 100, total: 200 }).CPU).toBe("75%");
});

it("distinguishes idle from unavailable, empty or reset counters", () => {
  const cpu = { idle: 10, total: 20 };
  const sample = { memoryWarning: null, disk: null, cpu, ram: { free: 0, total: 0 } };
  expect(percentages(sample, { idle: 0, total: 10 })).toEqual({ SSD: "—", CPU: "0%", RAM: "—" });
  expect(percentages(sample, cpu).CPU).toBe("—");
  expect(percentages(sample, { idle: 20, total: 30 }).CPU).toBe("—");
  expect(percentages(null, cpu)).toEqual({ SSD: "—", CPU: "—", RAM: "—" });
});

vi.mock("sonner", () => ({ toast: { warning: vi.fn(), dismiss: vi.fn() } }));

it("shows a warning once and remembers a dismissal in a reopened window until the next episode", () => {
  const storage = { getItem: vi.fn((): string | null => null), setItem: vi.fn() };
  showMemoryWarning(null, storage);
  expect(toast.warning).not.toHaveBeenCalled();
  showMemoryWarning("first", storage);
  const [title, options] = vi.mocked(toast.warning).mock.calls[0];
  expect(title).toBe("Your Mac reported low memory");
  expect(options).toMatchObject({ duration: Infinity, cancel: { label: "Dismiss" } });
  const cancel = options!.cancel;
  if (!cancel || typeof cancel !== "object" || !("onClick" in cancel)) throw new Error("Missing Dismiss button");
  cancel.onClick({} as never);
  expect(storage.setItem).toHaveBeenCalledWith("nimis.dismissedMemoryWarning", "first");
  storage.setItem.mockClear();
  options!.onDismiss!({ id: 1 } as never);
  expect(storage.setItem).toHaveBeenCalledWith("nimis.dismissedMemoryWarning", "first");
  showMemoryWarning("first", storage);
  expect(toast.warning).toHaveBeenCalledTimes(1);
  showMemoryWarning(null, storage);
  expect(toast.dismiss).toHaveBeenCalledWith(options!.id);
  storage.getItem.mockReturnValue("first");
  showMemoryWarning("first", storage);
  expect(toast.warning).toHaveBeenCalledTimes(1);
  // A new warning can arrive without a visible normal sample.
  showMemoryWarning("second", storage);
  expect(toast.warning).toHaveBeenCalledTimes(2);
  showMemoryWarning(null, storage);
});
