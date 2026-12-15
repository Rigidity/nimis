import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Autosave, RefreshFailure } from "./settingsDraft";

const base = { name: "one", enabled: false };
beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

it("coalesces typing and keeps the latest edit across navigation and slow writes", async () => {
  const queue = new Autosave<typeof base>();
  const leave = queue.subscribe(() => {});
  let resolve!: () => void;
  const first = new Promise<void>(done => { resolve = done; });
  const save = vi.fn().mockReturnValueOnce(first).mockResolvedValue(undefined);
  queue.edit(base, "name", "two", save);
  queue.edit(base, "name", "three", save);
  leave();
  await vi.runAllTimersAsync();
  expect(save).toHaveBeenCalledWith({ name: "three" }, { name: "one" });
  queue.edit(base, "name", "one", save);
  await vi.runAllTimersAsync();
  expect(save).toHaveBeenCalledTimes(1);
  expect(queue.get().patch).toEqual({ name: "one" });
  resolve();
  await vi.runAllTimersAsync();
  expect(save).toHaveBeenLastCalledWith({ name: "one" }, { name: "three" });
  expect(queue.get().pending).toBe(false);
  expect(queue.get().patch).toEqual({});
});

it("retains a failed field, saves unrelated edits, then retries", async () => {
  const queue = new Autosave<typeof base>();
  const save = vi.fn().mockRejectedValueOnce(new Error("Offline")).mockResolvedValue(undefined);
  queue.edit(base, "name", "new", save);
  queue.edit(base, "enabled", true, save);
  await vi.runAllTimersAsync();
  expect(save).toHaveBeenLastCalledWith({ enabled: true }, { enabled: false });
  expect(queue.get()).toEqual({ patch: { name: "new" }, errors: ["Couldn't save. Offline"], pending: false });
  queue.retry();
  expect(queue.get()).toMatchObject({ pending: true, errors: [] });
  await vi.runAllTimersAsync();
  expect(save).toHaveBeenLastCalledWith({ name: "new" }, { name: "one" });
  expect(queue.get().errors).toEqual([]);
});

it("commits dependent fields together and recovers from validation errors on edit", async () => {
  const queue = new Autosave<typeof base>();
  const save = vi.fn().mockRejectedValueOnce(new Error("Missing")).mockResolvedValue(undefined);
  queue.edit(base, "enabled", true, save, "group");
  await vi.runAllTimersAsync();
  queue.edit(base, "name", "valid", save, "group");
  await vi.runAllTimersAsync();
  expect(save).toHaveBeenLastCalledWith({ enabled: true, name: "valid" }, base);
  expect(queue.get().errors).toEqual([]);
});

it("defers commands until leaving the field, even across an unrelated save", async () => {
  const queue = new Autosave<typeof base>();
  const save = vi.fn().mockResolvedValue(undefined);
  queue.edit(base, "name", "partial", save, "command", null);
  queue.edit(base, "enabled", true, save);
  await vi.runAllTimersAsync();
  expect(save).toHaveBeenCalledTimes(1);
  expect(save).toHaveBeenCalledWith({ enabled: true }, { enabled: false });
  queue.edit(base, "name", "complete", save, "command", null);
  queue.flush();
  await vi.runAllTimersAsync();
  expect(save).toHaveBeenCalledTimes(2);
  expect(save).toHaveBeenLastCalledWith({ name: "complete" }, { name: "one" });
});

it("retries a failed refresh without replaying an acknowledged change", async () => {
  const queue = new Autosave<typeof base>();
  const refresh = vi.fn().mockResolvedValue(undefined);
  const write = vi.fn().mockRejectedValue(new RefreshFailure(new Error("Offline"), refresh));
  queue.edit(base, "name", "new", write);
  await vi.runAllTimersAsync();
  expect(queue.get().patch).toEqual({ name: "new" });
  expect(queue.get().errors[0]).toMatch(/Saved, but/);
  queue.retry();
  expect(queue.get()).toMatchObject({ pending: true, errors: [] });
  await vi.runAllTimersAsync();
  expect(write).toHaveBeenCalledTimes(1);
  expect(refresh).toHaveBeenCalledTimes(1);
  expect(queue.get().patch).toEqual({});
});

it("retires acknowledged siblings if the refresh fails during another edit", async () => {
  const queue = new Autosave<typeof base>();
  let reject!: (e: unknown) => void;
  const pending = new Promise<void>((_, fail) => { reject = fail; });
  const save = vi.fn().mockReturnValueOnce(pending).mockResolvedValue(undefined);
  queue.edit(base, "name", "first", save, "pair");
  queue.edit(base, "enabled", true, save, "pair");
  await vi.runAllTimersAsync();
  queue.edit(base, "name", "second", save, "pair");
  reject(new RefreshFailure(new Error("Offline"), async () => {}));
  await vi.runAllTimersAsync();
  expect(save).toHaveBeenLastCalledWith({ name: "second" }, { name: "first" });
});
