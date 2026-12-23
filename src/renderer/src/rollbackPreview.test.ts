import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { RollbackPreview } from "@shared/types";
import { watchPreview } from "./rollbackPreview";

const ready: RollbackPreview = { blocked: null, state: "s", files: [], between: [], left: [], commits: [], staged: false, returnsTo: null };

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

it("asks again while it's refused, less and less often, and stops once it can go ahead", async () => {
  const ask = vi.fn<() => Promise<RollbackPreview>>().mockResolvedValueOnce({ blocked: "A turn is running." }).mockRejectedValueOnce(new Error("Not connected.")).mockResolvedValue(ready);
  const show = vi.fn();
  watchPreview(ask, show);
  await vi.advanceTimersByTimeAsync(1999);
  expect(show.mock.calls).toEqual([[{ blocked: "A turn is running." }]]);
  await vi.advanceTimersByTimeAsync(1);
  expect(show).toHaveBeenLastCalledWith({ blocked: "Not connected." });
  await vi.advanceTimersByTimeAsync(3999);
  expect(ask).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(1);
  expect(show).toHaveBeenLastCalledWith(ready);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(ask).toHaveBeenCalledTimes(3);
});

it("doesn't ask while an answer is on its way, or once it's stopped", async () => {
  let answer = (_: RollbackPreview) => {};
  const ask = vi.fn(() => new Promise<RollbackPreview>((resolve) => { answer = resolve; }));
  const show = vi.fn();
  const stop = watchPreview(ask, show);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(ask).toHaveBeenCalledTimes(1);
  answer({ blocked: "A turn is running." });
  await vi.advanceTimersByTimeAsync(2000);
  expect(ask).toHaveBeenCalledTimes(2);
  stop();
  answer({ blocked: "A turn is running." });
  await vi.advanceTimersByTimeAsync(60_000);
  expect(ask).toHaveBeenCalledTimes(2);
  expect(show).toHaveBeenCalledTimes(1);
});
