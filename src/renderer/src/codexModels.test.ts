import { onTestFinished, expect, it, vi } from "vitest";
import { modelPickerOpen, watchModelDiscovery } from "./codexModels";

function setup(hidden: boolean) {
  vi.useFakeTimers();
  const models = [{ value: "gpt-7-nova", label: "Nova" }];
  const providerStatus = vi.fn().mockResolvedValue([{ provider: "codex", models }]);
  const page = Object.assign(new EventTarget(), { hidden });
  vi.stubGlobal("document", page);
  vi.stubGlobal("window", Object.assign(new EventTarget(), { nimis: { providerStatus } }));
  const publish = vi.fn();
  const stop = watchModelDiscovery(publish);
  onTestFinished(() => {
    stop();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });
  return { models, providerStatus, page, publish, stop };
}

it("loads at visible startup and waits for demand even when stale", async () => {
  const { providerStatus } = setup(false);
  expect(providerStatus).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(3_600_000);
  expect(providerStatus).toHaveBeenCalledOnce();
  modelPickerOpen(true);
  expect(providerStatus).toHaveBeenCalledTimes(2);
});

it("discovers once per stale visible demand and retries fallback sooner", async () => {
  const { models, providerStatus, page, publish, stop } = setup(true);
  const focus = () => window.dispatchEvent(new Event("focus"));
  focus();
  modelPickerOpen(true);
  expect(providerStatus).not.toHaveBeenCalled();
  page.hidden = false;
  page.dispatchEvent(new Event("visibilitychange"));
  expect(providerStatus).toHaveBeenCalledWith(true);
  focus();
  modelPickerOpen(true);
  await vi.advanceTimersByTimeAsync(0);
  expect(publish).toHaveBeenCalledWith(models);
  modelPickerOpen(true);
  page.hidden = true;
  await vi.advanceTimersByTimeAsync(3_600_000);
  focus();
  expect(providerStatus).toHaveBeenCalledOnce();

  page.hidden = false;
  providerStatus.mockRejectedValueOnce(new Error("offline"));
  focus();
  await vi.advanceTimersByTimeAsync(299_999);
  expect(publish).toHaveBeenLastCalledWith(undefined);
  modelPickerOpen(true);
  expect(providerStatus).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(1);
  modelPickerOpen(false);
  expect(providerStatus).toHaveBeenCalledTimes(2);
  modelPickerOpen(true);
  expect(providerStatus).toHaveBeenCalledTimes(3);
  stop();
  await vi.advanceTimersByTimeAsync(0);
  expect(publish).toHaveBeenCalledTimes(2);
});
