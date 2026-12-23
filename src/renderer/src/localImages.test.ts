import { afterEach, expect, it, vi } from "vitest";
import { watchLocalImage } from "./localImages";

afterEach(() => vi.unstubAllGlobals());

it("shares repeated reads, isolates threads and drops the result after the last copy leaves", async () => {
  const read = vi.fn(async (_path: string, thread: string) => thread);
  vi.stubGlobal("window", { nimis: { previewLocalImage: read } });
  const updates: string[] = [];
  const watch = (thread: string) => watchLocalImage(thread, "tile.png", (image) => updates.push(image.url!));
  const copies = Array.from({ length: 100 }, () => watch("one"));
  const other = watch("two");
  expect(read).toHaveBeenCalledTimes(2);
  copies.forEach((stop) => stop());
  const again = watch("one");
  await vi.waitFor(() => expect(updates).toEqual(["one", "two"]));
  watch("one")();
  expect(read).toHaveBeenCalledTimes(2);
  other();
  again();
  watch("one")();
  expect(read).toHaveBeenCalledTimes(3);
});

it("bounds simultaneous reads, skips abandoned requests and advances after errors", async () => {
  const pending: (() => void)[] = [];
  const read = vi.fn(() => new Promise<string>((_, reject) => pending.push(() => reject(new Error("Error invoking remote method 'nimis:call': Error: gone")))));
  vi.stubGlobal("window", { nimis: { previewLocalImage: read } });
  const notify = vi.fn();
  const copies = Array.from({ length: 5 }, (_, i) => watchLocalImage("thread", i + ".png", notify));
  expect(read).toHaveBeenCalledTimes(3);
  copies[3]();
  pending.shift()!();
  await vi.waitFor(() => expect(read).toHaveBeenLastCalledWith("4.png", "thread"));
  expect(read).toHaveBeenCalledTimes(4);
  pending.forEach((finish) => finish());
  await vi.waitFor(() => expect(notify).toHaveBeenCalledTimes(4));
  expect(notify).toHaveBeenCalledWith({ problem: "gone" });
  copies.forEach((stop) => stop());
});

it("says plainly when the computer can't be reached, not what the browser called it", async () => {
  vi.stubGlobal("window", { nimis: { previewLocalImage: async () => Promise.reject(new TypeError("Failed to fetch")) } });
  const notify = vi.fn();
  const stop = watchLocalImage("thread", "offline.png", notify);
  await vi.waitFor(() => expect(notify).toHaveBeenCalledWith({ problem: "Couldn't reach the computer running Nimis." }));
  stop();
});
