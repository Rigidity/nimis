import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { StorageScope } from "@shared/types";
import { makeProject, sh, tempDir, waitFor } from "../test/helpers";
import { measureDataDir, SizeCache, splitDataDir, worktreeFolders } from "./storage";

/** A measurement the test finishes by hand. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (err: Error) => void;
  const promise = new Promise<T>((res, rej) => ((resolve = res), (reject = rej)));
  return { promise, resolve, reject };
}

describe("SizeCache", () => {
  it("measures in the background, a few at a time, and answers from the cache meanwhile", async () => {
    let clock = 0;
    const cache = new SizeCache(() => clock, 1000, 2);
    const runs = [deferred<number>(), deferred<number>(), deferred<number>()];
    let started = 0;
    const measure = (i: number) => () => (started++, runs[i].promise);

    expect(cache.get("a", measure(0))).toEqual({ value: null, measuredAt: null, measuring: true, failed: false });
    cache.get("b", measure(1));
    cache.get("c", measure(2));
    // Asking again while it waits doesn't measure it twice.
    cache.get("a", measure(0));
    expect(started).toBe(2);

    clock = 10;
    runs[0].resolve(5);
    await waitFor(() => started === 3, "the third measurement to start");
    expect(cache.get("a", measure(0), { want: false })).toEqual({ value: 5, measuredAt: 10, measuring: false, failed: false });
    runs[1].resolve(6);
    runs[2].resolve(7);
    await cache.idle();
    expect(started).toBe(3);
  });

  it("measures again once a measurement is stale, or on refresh, keeping the old value meanwhile", async () => {
    let clock = 0;
    const cache = new SizeCache(() => clock, 1000, 2);
    let n = 0;
    const measure = async () => ++n;
    cache.get("a", measure);
    await cache.idle();
    expect(cache.get("a", measure).value).toBe(1);
    expect(n).toBe(1);

    const refreshed = cache.get("a", measure, { refresh: true });
    expect(refreshed).toMatchObject({ value: 1, measuring: true });
    await cache.idle();
    expect(n).toBe(2);

    clock = 1000;
    expect(cache.get("a", measure)).toMatchObject({ value: 2, measuring: true });
    await cache.idle();
    expect(cache.get("a", measure, { want: false })).toMatchObject({ value: 3, measuredAt: 1000 });
  });

  it("doesn't measure without want, and keeps the last value when a measurement fails", async () => {
    const cache = new SizeCache(() => 0, 1000, 2);
    let fail = false;
    const measure = async () => {
      if (fail) throw new Error("du failed");
      return 1;
    };
    expect(cache.get("a", measure, { want: false })).toMatchObject({ value: null, measuring: false });
    cache.get("a", measure);
    await cache.idle();
    fail = true;
    cache.get("a", measure, { refresh: true });
    await cache.idle();
    expect(cache.get("a", measure, { want: false })).toMatchObject({ value: 1, failed: true, measuring: false });
  });

  it("forgets what it isn't told to keep", async () => {
    const cache = new SizeCache(() => 0, 1000, 2);
    cache.get("a", async () => 1);
    cache.get("b", async () => 2);
    await cache.idle();
    cache.retain(new Set(["a"]));
    expect(cache.get("a", async () => 0, { want: false }).value).toBe(1);
    expect(cache.get("b", async () => 0, { want: false }).value).toBeNull();
  });
});

describe("splitDataDir", () => {
  it("splits the data folder into its parts, leaving out folders counted elsewhere", () => {
    const out = [
      "10\t/d/images/t1",
      "20\t/d/images/t2",
      "30\t/d/images",
      "200\t/d/models/read-aloud",
      "500\t/d/models",
      "100\t/d/Cache/Cache_Data",
      "100\t/d/Cache",
      "40\t/d/worktrees/demo",
      "40\t/d/worktrees",
      "8\t/d/repos/demo",
      "8\t/d/repos",
      "700\t/d",
    ].join("\n");
    const split = splitDataDir(out, "/d", ["/d/worktrees", "/d/worktrees/demo", "/d/repos/demo", "/elsewhere"], 4 * 1024);
    expect(split).toEqual({
      database: 4 * 1024,
      images: 30 * 1024,
      imagesByThread: { t1: 10 * 1024, t2: 20 * 1024 },
      voice: 300 * 1024,
      readAloud: 200 * 1024,
      // 700 less the database, images, models, worktrees and the project: Cache and anything else.
      app: (700 - 4 - 30 - 500 - 40 - 8) * 1024,
    });
  });
});

describe("measureDataDir", () => {
  it("measures a real folder, counting the database files", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "nimis.db"), "x".repeat(100_000));
    writeFileSync(join(dir, "nimis.db-wal"), "x".repeat(50_000));
    mkdirSync(join(dir, "images", "t1"), { recursive: true });
    writeFileSync(join(dir, "images", "t1", "a.png"), "x".repeat(40_000));
    const size = await measureDataDir(dir, []);
    expect(size.database).toBeGreaterThanOrEqual(150_000);
    expect(size.imagesByThread.t1).toBeGreaterThanOrEqual(40_000);
    expect(size.images).toBe(size.imagesByThread.t1);
    expect(size.voice).toBe(0);
  });
});

describe("worktreeFolders", () => {
  it("lists the folders two levels into the worktrees folder", () => {
    const dir = tempDir();
    mkdirSync(join(dir, "proj", "a"), { recursive: true });
    mkdirSync(join(dir, "proj", "b"), { recursive: true });
    writeFileSync(join(dir, "proj", "file"), "");
    expect(worktreeFolders(dir).sort()).toEqual([join(dir, "proj", "a"), join(dir, "proj", "b")]);
    expect(worktreeFolders(join(dir, "missing"))).toEqual([]);
  });
});

describe("Backend.getStorage", () => {
  async function setup() {
    const dataDir = tempDir();
    const runDir = join(dataDir, "run");
    const t = await makeProject({ backend: { sweepIntervalMs: 0, scheduleTimer: false, dataDir, runDir, imagesDir: join(dataDir, "images") } });
    const worktreeThread = async (prompt = "hello") => {
      const thread = await t.backend.createThread({ projectId: t.project.id, prompt, workspace: "worktree" });
      await waitFor(() => t.statusOf(thread.id) === "idle", "the first turn");
      return t.thread(thread.id)!;
    };
    /** The report once everything in it has been measured. */
    const measured = async (scope: StorageScope, refresh = false) => {
      let report = t.backend.getStorage(scope, refresh);
      await waitFor(() => !(report = t.backend.getStorage(scope)).total.measuring, "the sizes");
      return report;
    };
    return { ...t, dataDir, runDir, worktreeThread, measured };
  }

  it("measures a thread's worktree, with its build output, and its images", async () => {
    const t = await setup();
    const thread = await t.worktreeThread();
    mkdirSync(join(thread.worktreePath!, "node_modules", "pkg"), { recursive: true });
    writeFileSync(join(thread.worktreePath!, "node_modules", "pkg", "index.js"), "x".repeat(300_000));
    mkdirSync(join(t.dataDir, "images", thread.id), { recursive: true });
    writeFileSync(join(t.dataDir, "images", thread.id, "shot.png"), "x".repeat(60_000));

    const first = t.backend.getStorage({ threadId: thread.id });
    expect(first.total).toMatchObject({ measuring: true, partial: true, bytes: 0 });
    expect(first.buckets).toEqual([]);

    const report = await t.measured({ threadId: thread.id });
    const [own] = report.threads;
    expect(own.threadId).toBe(thread.id);
    expect(own.worktree!.buildBytes).toBeGreaterThanOrEqual(300_000);
    expect(own.worktree!.bytes).toBeGreaterThan(own.worktree!.buildBytes);
    expect(own.images.bytes).toBeGreaterThanOrEqual(60_000);
    expect(own.total.bytes).toBe(own.worktree!.bytes + own.images.bytes);
    expect(own.total).toMatchObject({ partial: false, measuring: false });
    expect(report.total.bytes).toBe(own.total.bytes);
  });

  it("doesn't count a local thread's folder, which is the project's own", async () => {
    const t = await setup();
    const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local" });
    await waitFor(() => t.statusOf(thread.id) === "idle", "the first turn");
    const report = await t.measured({ threadId: thread.id });
    expect(report.threads[0].worktree).toBeNull();
  });

  it("adds up a project's threads, largest first", async () => {
    const t = await setup();
    const small = await t.worktreeThread();
    const big = await t.worktreeThread("again");
    writeFileSync(join(big.worktreePath!, "big.bin"), "x".repeat(500_000));
    const report = await t.measured({ projectId: t.project.id });
    expect(report.threads.map((s) => s.threadId)).toEqual([big.id, small.id]);
    expect(report.total.bytes).toBe(report.threads[0].total.bytes + report.threads[1].total.bytes);
  });

  it("lists everything Nimis keeps, with folders in the worktrees folder that no thread uses", async () => {
    const t = await setup();
    const thread = await t.worktreeThread();
    const orphan = join(t.backend.getSettings().worktreesDir, "repo", "left-behind");
    sh(t.repo, "worktree", "add", "-q", "-b", "test/left", orphan);
    writeFileSync(join(orphan, "data.bin"), "x".repeat(200_000));
    mkdirSync(join(t.dataDir, "models", "read-aloud"), { recursive: true });
    writeFileSync(join(t.dataDir, "models", "ggml-base.bin"), "x".repeat(120_000));
    writeFileSync(join(t.dataDir, "models", "read-aloud", "kokoro.onnx"), "x".repeat(80_000));
    mkdirSync(t.runDir);
    writeFileSync(join(t.runDir, "build.js"), "x".repeat(30_000));
    // The test's database lives elsewhere; this stands in for the app's.
    writeFileSync(join(t.dataDir, "nimis.db"), "x".repeat(10_000));

    const report = await t.measured({ all: true });
    const sizes = Object.fromEntries(report.buckets.map((b) => [b.id, b.size.bytes]));
    expect(sizes.worktrees).toBe(report.threads.find((s) => s.threadId === thread.id)!.worktree!.bytes);
    expect(sizes.orphans).toBeGreaterThanOrEqual(200_000);
    expect(sizes.voice).toBeGreaterThanOrEqual(120_000);
    expect(sizes.voice).toBeLessThan(200_000);
    expect(sizes["read-aloud"]).toBeGreaterThanOrEqual(80_000);
    expect(sizes.relaunch).toBeGreaterThanOrEqual(30_000);
    expect(sizes.database).toBeGreaterThanOrEqual(10_000);
    // The relaunch folder is inside the data folder here, so it isn't counted again as app data.
    expect(sizes.app).toBeLessThan(30_000);
    expect(report.total.bytes).toBe(report.buckets.reduce((n, b) => n + b.size.bytes, 0));
    expect(report.buckets.map((b) => b.size.bytes)).toEqual([...report.buckets.map((b) => b.size.bytes)].sort((a, b) => b - a));
  });

  it("caches sizes until Refresh, which measures them again", async () => {
    const t = await setup();
    const thread = await t.worktreeThread();
    const before = (await t.measured({ threadId: thread.id })).threads[0].worktree!.bytes;
    writeFileSync(join(thread.worktreePath!, "more.bin"), "x".repeat(400_000));
    expect(t.backend.getStorage({ threadId: thread.id }).threads[0].worktree).toMatchObject({ bytes: before, measuring: false });
    const after = (await t.measured({ threadId: thread.id }, true)).threads[0].worktree!.bytes;
    expect(after).toBeGreaterThanOrEqual(before + 400_000);
  });

  it("refuses a thread or project that doesn't exist", async () => {
    const t = await setup();
    expect(() => t.backend.getStorage({ threadId: "nope" })).toThrow();
    expect(() => t.backend.getStorage({ projectId: "nope" })).toThrow(/No such project/);
  });
});
