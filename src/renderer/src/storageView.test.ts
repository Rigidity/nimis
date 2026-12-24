import { describe, expect, it } from "vitest";
import type { BuildOutputThread, Project, StorageBucket, StorageSize, ThreadStorage } from "@shared/types";
import { bucketShares, buildLabel, clearable, largestThreads, measuredLabel, projectTotals, sizeLabel, stopMeasuring, visibleBuckets, withBuildOutput } from "./storageView";

const MB = 1024 ** 2;
const size = (bytes: number, more: Partial<StorageSize> = {}): StorageSize => ({ bytes, buildBytes: 0, measuring: false, partial: false, failed: false, measuredAt: Date.now(), ...more });
const thread = (threadId: string, projectId: string, bytes: number, more: Partial<StorageSize> = {}): ThreadStorage => ({
  threadId,
  projectId,
  worktree: size(bytes, more),
  images: size(0),
  total: size(bytes, more),
});
const project = (id: string, name = id) => ({ id, name }) as Project;

describe("sizeLabel", () => {
  it("says it's calculating before anything is measured, and marks what's only part of it", () => {
    expect(sizeLabel(size(0, { measuring: true, partial: true, measuredAt: null }))).toBe("Calculating…");
    expect(sizeLabel(size(0, { partial: true, measuredAt: null }))).toBe("Unknown");
    expect(sizeLabel(size(5 * MB, { partial: true, measuring: true }))).toBe("5.0 MB+");
    expect(sizeLabel(size(5 * MB))).toBe("5.0 MB");
    expect(sizeLabel(size(0))).toBe("0 B");
    // A total whose images are measured but whose worktree isn't yet.
    expect(sizeLabel(size(0, { measuring: true, partial: true }))).toBe("Calculating…");
    expect(sizeLabel(size(0, { partial: true, failed: true, measuredAt: null }))).toBe("Couldn't measure");
    expect(sizeLabel(size(5 * MB, { partial: true, failed: true }))).toBe("5.0 MB+");
  });
});

describe("measuredLabel and buildLabel", () => {
  it("say when it was measured, and how much is build output", () => {
    expect(measuredLabel(size(1, { measuredAt: Date.now() }))).toBe("Measured just now");
    expect(measuredLabel(size(1, { measuring: true }))).toBe("Calculating…");
    expect(measuredLabel(size(0, { measuredAt: null }))).toBeNull();
    expect(measuredLabel(size(1, { failed: true }))).toBe("Measured just now · some of it couldn't be measured");
    expect(measuredLabel(size(0, { failed: true, measuredAt: null }))).toBe("Couldn't be measured");
    expect(buildLabel(size(10 * MB, { buildBytes: 3 * MB }))).toBe("3.0 MB build output and dependencies");
    expect(buildLabel(size(10 * MB))).toBeNull();
  });
});

describe("bucketShares", () => {
  it("gives each non-empty bucket its share of the total", () => {
    const bucket = (id: StorageBucket["id"], bytes: number) => ({ id, label: id, description: "", path: null, size: size(bytes) });
    const shares = bucketShares([bucket("worktrees", 300), bucket("database", 100), bucket("voice", 0)]);
    expect(shares.map((s) => [s.bucket.id, s.percent])).toEqual([
      ["worktrees", 75],
      ["database", 25],
    ]);
    expect(bucketShares([bucket("voice", 0)])).toEqual([]);
  });

  it("lists the buckets with anything in them, or not measured yet", () => {
    const bucket = (id: StorageBucket["id"], s: StorageSize) => ({ id, label: id, description: "", path: null, size: s });
    const list = [bucket("worktrees", size(5)), bucket("voice", size(0)), bucket("database", size(0, { partial: true, measuring: true, measuredAt: null }))];
    expect(visibleBuckets(list).map((b) => b.id)).toEqual(["worktrees", "database"]);
  });
});

describe("projectTotals", () => {
  it("adds up each project's threads, largest first, leaving out projects without threads", () => {
    const totals = projectTotals(
      [thread("a", "p1", 10), thread("b", "p2", 50), thread("c", "p1", 30, { measuring: true })],
      [project("p1"), project("p2"), project("p3")],
    );
    expect(totals.map((t) => [t.project.id, t.threads, t.size.bytes, t.size.measuring])).toEqual([
      ["p2", 1, 50, false],
      ["p1", 2, 40, true],
    ]);
  });
});

describe("largestThreads", () => {
  it("keeps the largest, leaving out ones with nothing measured on disk", () => {
    const list = [thread("a", "p", 30), thread("b", "p", 20), thread("c", "p", 0), thread("d", "p", 0, { measuring: true })];
    expect(largestThreads(list, 2).map((t) => t.threadId)).toEqual(["a", "b"]);
    expect(largestThreads(list, 10).map((t) => t.threadId)).toEqual(["a", "b", "d"]);
  });
});

describe("stopMeasuring", () => {
  it("stops everything in a report spinning", () => {
    const busy = size(1, { measuring: true });
    const stopped = stopMeasuring({
      threads: [{ threadId: "a", projectId: "p", worktree: busy, images: busy, total: busy }],
      buckets: [{ id: "worktrees", label: "", description: "", path: null, size: busy }],
      total: busy,
    });
    const flags = [stopped.total, stopped.buckets[0].size, stopped.threads[0].worktree!, stopped.threads[0].images, stopped.threads[0].total].map((s) => s.measuring);
    expect(flags).toEqual([false, false, false, false, false]);
  });
});

it("lists threads with build output, largest first, and clears only the ones not in use", () => {
  const row = (threadId: string, bytes: number, blocked: string | null = null, more: Partial<StorageSize> = {}): BuildOutputThread => ({ threadId, size: size(bytes, more), blocked, idleSince: 0 });
  const rows = withBuildOutput([row("unknown", 0, null, { failed: true }), row("small", 1), row("none", 0), row("busy", 5, "The thread is working."), row("big", 9)]);
  expect(rows.map((r) => r.threadId)).toEqual(["big", "busy", "small", "unknown"]);
  expect(clearable(rows).map((r) => r.threadId)).toEqual(["big", "small", "unknown"]);
});
