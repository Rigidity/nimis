import { expect, it, vi } from "vitest";
import { toast } from "sonner";
import { percentages, showMemoryWarning } from "./ComputerStats";

it("shows capacity used and CPU busy since the last visible sample", () => {
  const sample = { lowMemory: null, disk: { free: 1, total: 3 }, cpu: { idle: 110, total: 240 }, ram: { free: 0, total: 100 } };
  expect(percentages(sample, null)).toEqual({ SSD: "67%", CPU: "—", RAM: "100%" });
  expect(percentages(sample, { idle: 100, total: 200 }).CPU).toBe("75%");
});

it("distinguishes idle from unavailable, empty or reset counters", () => {
  const cpu = { idle: 10, total: 20 };
  const sample = { lowMemory: null, disk: null, cpu, ram: { free: 0, total: 0 } };
  expect(percentages(sample, { idle: 0, total: 10 })).toEqual({ SSD: "—", CPU: "0%", RAM: "—" });
  expect(percentages(sample, cpu).CPU).toBe("—");
  expect(percentages(sample, { idle: 20, total: 30 }).CPU).toBe("—");
  expect(percentages(null, cpu)).toEqual({ SSD: "—", CPU: "—", RAM: "—" });
});

vi.mock("sonner", () => ({ toast: { warning: vi.fn(), dismiss: vi.fn() } }));

it("shows one warning through dismissal and missed readings, clears on recovery and warns again", () => {
  showMemoryWarning(null);
  showMemoryWarning(false);
  expect(toast.warning).not.toHaveBeenCalled();
  showMemoryWarning(true);
  const [title, options] = vi.mocked(toast.warning).mock.calls[0];
  expect(title).toBe("Your Mac is low on memory");
  expect(options).toMatchObject({ duration: Infinity, cancel: { label: "Dismiss" } });
  const dismiss = options!.cancel as { onClick(): void };
  dismiss.onClick();
  showMemoryWarning(null);
  showMemoryWarning(true);
  expect(toast.warning).toHaveBeenCalledTimes(1);
  expect(toast.dismiss).toHaveBeenCalledTimes(1);
  showMemoryWarning(false);
  showMemoryWarning(true);
  expect(toast.warning).toHaveBeenCalledTimes(2);
  showMemoryWarning(false);
  expect(toast.dismiss).toHaveBeenLastCalledWith(options!.id);
});
