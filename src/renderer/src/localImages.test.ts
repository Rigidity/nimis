import { afterEach, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Owner } from "./decisionOwner";
import { useImageRetry, watchLocalImage } from "./localImages";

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

it("shares the read limit with stored screenshots, releases bytes and rechecks mutable files separately from chat", async () => {
  const { watchSavedImage } = await import("./localImages");
  const file = vi.fn(async () => "saved");
  const path = vi.fn(async () => "current");
  vi.stubGlobal("window", { nimis: { toolImage: file, previewLocalImage: path } });
  const notify = vi.fn();
  const a = watchLocalImage("one", "test.png", notify);
  const b = watchLocalImage("one", "test.png", notify, "gallery");
  const c = watchSavedImage("one", "test.png", notify);
  const d = watchSavedImage("one", "test.png", image => notify(image));
  watchSavedImage("two", "test.png", notify)();
  await vi.waitFor(() => expect(notify).toHaveBeenCalledTimes(4));
  expect(file).toHaveBeenCalledTimes(1);
  expect(path).toHaveBeenCalledTimes(2);
  a(); b(); c(); d();
  watchSavedImage("one", "test.png", notify)();
  expect(file).toHaveBeenCalledTimes(2);
});

it("retries a failed thumbnail even while the original chat subscriber is mounted", async () => {
  const { watchSavedImage } = await import("./localImages");
  const read = vi.fn(async () => "online").mockRejectedValueOnce(new Error("offline"));
  vi.stubGlobal("window", { nimis: { toolImage: read } });
  const notify = vi.fn();
  const chat = watchSavedImage("thread", "lost.png", notify);
  await vi.waitFor(() => expect(notify).toHaveBeenCalledWith({ problem: "offline" }));
  const retry = watchSavedImage("thread", "lost.png", notify);
  chat();
  await vi.waitFor(() => expect(notify).toHaveBeenCalledWith({ url: "online" }));
  retry();
});

it("reads an image that couldn't be shown again once its computer is back", () => {
  const retry = (held: boolean, url?: string) => {
    let value: boolean | undefined;
    const Image = () => ((value = useImageRetry(url)), null);
    renderToStaticMarkup(createElement(Owner.Provider, { value: { device: "d", trustId: "t", held } }, createElement(Image)));
    return value;
  };
  // The effect that reads it runs again when this changes, and one that's shown stays.
  expect(retry(true)).not.toBe(retry(false));
  expect(retry(true, "data:")).toBe(retry(false, "data:"));
});
