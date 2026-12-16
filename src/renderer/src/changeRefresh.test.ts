import { afterEach, expect, it, vi } from "vitest";
import type { BackendEvent, ThreadChanges } from "@shared/types";
import { changeScope, fileVersion, watchChanges } from "./changeRefresh";

const changes: ThreadChanges = {
  base: { ref: "main", commit: "base" }, head: "one", committed: [], uncommitted: [],
  totals: { files: 0, added: 0, removed: 0 }, untrackedOmitted: 0,
};

function setup() {
  vi.useFakeTimers();
  vi.stubGlobal("document", { visibilityState: "visible" });
  let emit!: (e: BackendEvent) => void;
  const api = {
    onEvent(listener: typeof emit) {
      emit = listener;
      return vi.fn();
    },
    getChanges: vi.fn(async () => changes),
    reviewCommits: vi.fn(async () => [{ sha: "one", title: "First" }]),
    viewedPaths: vi.fn(async (): Promise<string[]> => []),
  };
  const show = {
    changes: vi.fn(), error: vi.fn(), loading: vi.fn(), history: vi.fn(),
    viewed: vi.fn(), invalidate: vi.fn(), reload: vi.fn(),
  };
  const watch = watchChanges(api, "t", show);
  watch.syncLocal(false);
  return { watch, api, show, emit };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("polls working files without refreshing history, Viewed or committed files until the range changes", async () => {
  const { api, show, watch } = setup();
  await vi.advanceTimersByTimeAsync(10000);
  expect(show.changes).toHaveBeenCalledTimes(3);
  expect(api.reviewCommits).toHaveBeenCalledTimes(1);
  expect(api.viewedPaths).toHaveBeenCalledTimes(1);
  const version = (c: ThreadChanges, n: number) => fileVersion("committed", c, n, 0);
  expect(version(changes, 3)).toBe(version(changes, 1));
  expect(fileVersion("uncommitted", changes, 3, 0)).not.toBe(fileVersion("uncommitted", changes, 1, 0));
  const head = { ...changes, head: "two" };
  const base = { ...head, base: { ref: "main", commit: "new" } };
  api.getChanges.mockResolvedValueOnce(head).mockResolvedValue(base);
  await vi.advanceTimersByTimeAsync(15000);
  expect(api.reviewCommits).toHaveBeenCalledTimes(3);
  expect(version(head, 4)).not.toBe(version(changes, 3));
  expect(version(base, 5)).not.toBe(version(head, 4));
  watch.dispose();
});

it("drops outstanding and queued work in PR review, including on refresh and reconnect, then resumes", async () => {
  const { api, show, watch, emit } = setup();
  watch.syncLocal(false);
  watch.syncLocal(true);
  emit({ type: "changes-updated", threadId: "t", totals: changes.totals });
  watch.syncLocal(true);
  watch.refresh();
  emit({ type: "resync" });
  await vi.advanceTimersByTimeAsync(15000);
  expect(api.getChanges).toHaveBeenCalledTimes(1);
  expect(show.changes).not.toHaveBeenCalled();
  expect(api.reviewCommits).not.toHaveBeenCalled();
  expect(api.viewedPaths).toHaveBeenCalledTimes(3);
  expect(show.reload).toHaveBeenCalledTimes(2);
  watch.syncLocal(false);
  await vi.advanceTimersByTimeAsync(5000);
  expect(api.getChanges).toHaveBeenCalledTimes(3);
  emit({ type: "resync" });
  await vi.advanceTimersByTimeAsync(0);
  expect(api.getChanges).toHaveBeenCalledTimes(4);
  expect(api.reviewCommits).toHaveBeenCalledTimes(2);
  watch.dispose();
});

it("invalidates only the affected baseline even if the Viewed key stays marked remotely", async () => {
  const { api, show, watch, emit } = setup();
  watch.syncLocal(true);
  for (const threadId of ["other", "t", "t"]) emit({ type: "viewed-changed", threadId, key: "file", marked: true });
  await vi.advanceTimersByTimeAsync(0);
  expect(show.viewed).toHaveBeenLastCalledWith(["file"]);
  expect(api.viewedPaths).toHaveBeenCalledTimes(1);
  expect(show.invalidate.mock.calls).toEqual([[["file"]], [["file"]]]);
  expect(fileVersion("repo#1", null, 0, 0, 2)).not.toBe(fileVersion("repo#1", null, 0, 0, 1));
  expect(show.reload).not.toHaveBeenCalled();
  expect(api.getChanges).toHaveBeenCalledTimes(1);
  watch.dispose();
});

it("keeps newer writes over a delayed reconnect snapshot and ignores obsolete history", async () => {
  const { api, show, watch, emit } = setup();
  await vi.advanceTimersByTimeAsync(0);
  let finish!: () => void;
  api.reviewCommits.mockReturnValueOnce(new Promise((resolve) => { finish = () => resolve([]); }));
  api.getChanges.mockResolvedValue({ ...changes, head: "two" });
  await vi.advanceTimersByTimeAsync(5000);
  watch.syncLocal(true);
  api.viewedPaths.mockResolvedValue(["file", "other"]);
  emit({ type: "resync" });
  emit({ type: "viewed-changed", threadId: "t", key: "file", marked: false });
  watch.syncLocal(false);
  await vi.advanceTimersByTimeAsync(0);
  finish();
  await vi.advanceTimersByTimeAsync(0);
  expect(show.viewed).toHaveBeenLastCalledWith(["other"]);
  expect(show.history).toHaveBeenCalledTimes(2);
  expect(show.history).toHaveBeenLastCalledWith([{ sha: "one", title: "First" }]);
  watch.dispose();
});

it("invalidates working files once when a manual refresh completes", () => {
  const versions = [[1, 0], [1, 1], [2, 1]].map(([listing, retry]) =>
    fileVersion("uncommitted", changes, listing, retry),
  );
  expect(versions[0]).toBe(versions[1]);
  expect(versions[1]).not.toBe(versions[2]);
});

it("recovers missed baselines on first connection and stops retrying Viewed on close", async () => {
  const { api, show, watch, emit } = setup();
  watch.syncLocal(true);
  api.viewedPaths.mockRejectedValueOnce(Error("offline")).mockResolvedValue(["file"]);
  emit({ type: "events-connected" });
  await vi.advanceTimersByTimeAsync(1000);
  expect(show.invalidate).toHaveBeenCalledWith(["file"]);
  expect(show.viewed).toHaveBeenLastCalledWith(["file"]);
  api.viewedPaths.mockRejectedValueOnce(Error("offline"));
  emit({ type: "resync" });
  await vi.advanceTimersByTimeAsync(0);
  watch.dispose();
  await vi.advanceTimersByTimeAsync(30000);
  expect(api.viewedPaths).toHaveBeenCalledTimes(4);
});

it("explains which checkout and commits local and paired changes include", () => {
  expect(changeScope(null, true)).toContain("everyone’s changes");
  expect(changeScope(null, false)).toBe("Uncommitted changes only");
  expect(changeScope({ ref: "origin/main", commit: "123456789" }, false)).toBe("Since origin/main · 1234567");
});
