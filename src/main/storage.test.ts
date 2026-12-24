import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { StorageScope } from "@shared/types";
import { makeBackend, makeProject, makeRepo, sh, tempDir, waitFor } from "../test/helpers";
import { duSizes } from "./disk";
import { measureDataDir, SizeCache, splitDataDir, storageSize, worktreeFolders } from "./storage";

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

  it("forgets a key that changed, with a measurement of it from before", async () => {
    const cache = new SizeCache(() => 0, 1000, 2);
    const old = deferred<number>();
    cache.get("a", () => old.promise);
    const waiting = cache.measure("a", async () => 7);
    cache.forget("a");
    old.resolve(5);
    // Whoever waits for it gets one from after the change.
    expect(await waiting).toBe(7);
    cache.forget("a");
    expect(cache.get("a", async () => 1)).toMatchObject({ value: null, measuring: true });
    await cache.idle();
    expect(cache.get("a", async () => 2).value).toBe(1);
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

  it("doesn't measure without want, and keeps the last value and when it was measured when a measurement fails", async () => {
    let clock = 0;
    const cache = new SizeCache(() => clock, 1000, 2);
    let fail = false;
    let runs = 0;
    const measure = async () => {
      runs++;
      if (fail) throw new Error("du failed");
      return 1;
    };
    expect(cache.get("a", measure, { want: false })).toMatchObject({ value: null, measuring: false });
    cache.get("a", measure);
    await cache.idle();
    // Stale, and measuring it again fails.
    fail = true;
    clock = 1500;
    cache.get("a", measure);
    await cache.idle();
    clock = 1600;
    expect(cache.get("a", measure)).toEqual({ value: 1, measuredAt: 0, failed: true, measuring: false });
    // A failure isn't tried again until it's stale itself, so a view that keeps asking doesn't keep running du.
    expect(runs).toBe(2);
    clock = 2500;
    expect(cache.get("a", measure).measuring).toBe(true);
    await cache.idle();
    expect(runs).toBe(3);
    // As the views see it: the earlier size, marked as not the whole story.
    expect(storageSize(cache.get<number>("a", measure, { want: false }), (n) => ({ bytes: n, buildBytes: 0 }))).toMatchObject({
      bytes: 1,
      buildBytes: 0,
      measuring: false,
      partial: true,
      failed: true,
      measuredAt: 0,
    });
  });

  it("first failures aren't retried until stale either", async () => {
    let clock = 5000;
    const cache = new SizeCache(() => clock, 1000, 2);
    let runs = 0;
    const measure = async () => {
      runs++;
      throw new Error("du failed");
    };
    cache.get("a", measure);
    await cache.idle();
    clock = 5500;
    expect(cache.get("a", measure)).toEqual({ value: null, measuredAt: null, failed: true, measuring: false });
    expect(runs).toBe(1);
  });

  it("measure waits for the measurement, shares it with get, and throws when it fails", async () => {
    const cache = new SizeCache(() => 0, 1000, 2);
    let runs = 0;
    const run = deferred<number>();
    const measure = () => (runs++, run.promise);
    cache.get("a", measure);
    const waited = cache.measure("a", measure);
    run.resolve(7);
    expect(await waited).toBe(7);
    expect(await cache.measure("a", measure)).toBe(7);
    expect(runs).toBe(1);
    await expect(cache.measure("b", async () => Promise.reject(new Error("du failed")))).rejects.toThrow("du failed");
  });

  it("drops waiting measurements no view has asked for lately, and puts the one asked for again first", async () => {
    let clock = 0;
    const cache = new SizeCache(() => clock, 60_000, 1, 10_000);
    const first = deferred<number>();
    const order: string[] = [];
    const measure = (key: string) => async () => (order.push(key), key === "a" ? first.promise : 1);
    cache.get("a", measure("a"));
    cache.get("b", measure("b"));
    cache.get("c", measure("c"));
    cache.get("d", measure("d"));
    // A view asks for d again; c and b aren't asked for again before their turn.
    clock = 20_000;
    cache.get("d", measure("d"));
    first.resolve(1);
    await cache.idle();
    expect(order).toEqual(["a", "d"]);
    expect(cache.get("b", measure("b"), { want: false })).toMatchObject({ value: null, measuring: false });
    // One a caller waits for is measured however long it waited.
    const second = deferred<number>();
    cache.get("e", () => second.promise);
    const waited = cache.measure("f", async () => 9);
    clock = 60_000;
    second.resolve(1);
    expect(await waited).toBe(9);
  });

  it("keeps an entry being measured again, though it isn't told to keep it", async () => {
    const cache = new SizeCache(() => 0, 1000, 2);
    cache.get("a", async () => 1);
    await cache.idle();
    const run = deferred<number>();
    cache.get("a", () => run.promise, { refresh: true });
    cache.retain(new Set());
    expect(cache.get("a", async () => 0, { want: false })).toMatchObject({ value: 1, measuring: true });
    run.resolve(2);
    await cache.idle();
    expect(cache.get("a", async () => 0, { want: false }).value).toBe(2);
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
      "5\t/d/theme-images",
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
    const split = splitDataDir(duSizes(out, "/d"), "/d", ["/d/worktrees", "/d/worktrees/demo", "/d/repos/demo", "/elsewhere"], 4 * 1024);
    expect(split).toEqual({
      database: 4 * 1024,
      images: 35 * 1024,
      imagesByThread: { t1: 10 * 1024, t2: 20 * 1024 },
      voice: 300 * 1024,
      readAloud: 200 * 1024,
      // 700 less the database, images, models, worktrees and the project: Cache and anything else.
      app: (700 - 4 - 35 - 500 - 40 - 8) * 1024,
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
    // Linux filesystems also count each folder's own blocks.
    expect(size.images).toBeGreaterThanOrEqual(size.imagesByThread.t1);
    expect(size.images).toBeLessThanOrEqual(size.imagesByThread.t1 + 16_384);
    expect(size.voice).toBe(0);
  });
});

describe("worktreeFolders", () => {
  it("lists the git checkouts two levels into the worktrees folder", () => {
    const dir = tempDir();
    mkdirSync(join(dir, "proj", "a"), { recursive: true });
    mkdirSync(join(dir, "proj", "b"), { recursive: true });
    writeFileSync(join(dir, "proj", "file"), "");
    writeFileSync(join(dir, "proj", "a", ".git"), "gitdir: elsewhere\n");
    mkdirSync(join(dir, "proj", "c", ".git"), { recursive: true });
    // b isn't a git checkout, so it isn't taken for a worktree.
    expect(worktreeFolders(dir).sort()).toEqual([join(dir, "proj", "a"), join(dir, "proj", "c")]);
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

  it("gives a local thread no worktree: its folder is the project's own", async () => {
    const t = await setup();
    const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local" });
    await waitFor(() => t.statusOf(thread.id) === "idle", "the first turn");
    const report = await t.measured({ threadId: thread.id });
    expect(report.threads[0].worktree).toBeNull();
  });

  it("adds up a project's threads, largest first", async () => {
    const t = await setup();
    // The big one first: threads are listed newest first, so the order has to come from the sizes.
    const big = await t.worktreeThread();
    const small = await t.worktreeThread("again");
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

  it("counts each thread's images in its own and its project's total, not other threads'", async () => {
    const t = await setup();
    const other = await t.backend.addProject(makeRepo(join(t.dir, "other")));
    const mine = await t.worktreeThread();
    const theirs = await t.backend.createThread({ projectId: other.id, prompt: "hello", workspace: "local" });
    await waitFor(() => t.statusOf(theirs.id) === "idle", "the other thread");
    for (const [id, size] of [
      [mine.id, 50_000],
      [theirs.id, 400_000],
    ] as const) {
      mkdirSync(join(t.dataDir, "images", id), { recursive: true });
      writeFileSync(join(t.dataDir, "images", id, "a.png"), "x".repeat(size));
    }
    const thread = (await t.measured({ threadId: mine.id })).threads[0];
    expect(thread.images.bytes).toBeGreaterThanOrEqual(50_000);
    expect(thread.images.bytes).toBeLessThan(400_000);
    const project = await t.measured({ projectId: t.project.id });
    expect(project.total.bytes).toBe(thread.total.bytes);
    expect((await t.measured({ projectId: other.id })).total.bytes).toBeGreaterThanOrEqual(400_000);
  });

  it("measures the data folder again on Refresh", async () => {
    const t = await setup();
    const images = async (refresh = false) => (await t.measured({ all: true }, refresh)).buckets.find((b) => b.id === "images")?.size.bytes ?? 0;
    const before = await images();
    mkdirSync(join(t.dataDir, "images", "some-thread"), { recursive: true });
    writeFileSync(join(t.dataDir, "images", "some-thread", "a.png"), "x".repeat(300_000));
    expect(await images()).toBe(before);
    expect(await images(true)).toBeGreaterThanOrEqual(before + 300_000);
  });

  it("doesn't count the worktrees folder or a project twice when they're in the data folder, as in the sandbox", async () => {
    const dataDir = tempDir();
    const t = await makeBackend(dataDir, { backend: { sweepIntervalMs: 0, scheduleTimer: false, dataDir, imagesDir: join(dataDir, "images") } });
    await t.backend.updateSettings({ worktreesDir: join(dataDir, "worktrees") });
    const repo = makeRepo(join(dataDir, "repos", "demo"));
    writeFileSync(join(repo, "big.bin"), "x".repeat(500_000));
    const project = await t.backend.addProject(repo);
    const thread = await t.backend.createThread({ projectId: project.id, prompt: "hello", workspace: "worktree" });
    await waitFor(() => t.statusOf(thread.id) === "idle", "the first turn");
    writeFileSync(join(t.thread(thread.id)!.worktreePath!, "build.bin"), "x".repeat(400_000));
    let report = t.backend.getStorage({ all: true });
    await waitFor(() => !(report = t.backend.getStorage({ all: true })).total.measuring, "the sizes");
    const sizes = Object.fromEntries(report.buckets.map((b) => [b.id, b.size.bytes]));
    expect(sizes.worktrees).toBeGreaterThanOrEqual(400_000);
    expect(sizes.database).toBeGreaterThan(0);
    // Neither the project's 500 KB nor the worktree's 400 KB is counted again as app data.
    expect(sizes.app).toBeLessThan(300_000);
    expect(sizes.orphans).toBeUndefined();
  });

  it("doesn't take a project's folders, or folders that aren't checkouts, for worktrees left behind", async () => {
    const t = await setup();
    const worktreesDir = t.backend.getSettings().worktreesDir;
    mkdirSync(join(worktreesDir, "repo", "not-a-checkout"), { recursive: true });
    // A project kept in the worktrees folder: its subfolders sit where worktrees would.
    const kept = makeRepo(join(worktreesDir, "kept"));
    await t.backend.addProject(kept);
    mkdirSync(join(kept, "sub", ".git"), { recursive: true });
    // And a checkout there that holds a project.
    const outer = makeRepo(join(worktreesDir, "a", "outer"));
    await t.backend.addProject(makeRepo(join(outer, "inner")));
    const report = await t.measured({ all: true });
    expect(report.buckets.find((b) => b.id === "orphans")).toBeUndefined();
  });

  it("shows no worktree for a thread whose worktree was removed", async () => {
    const t = await setup();
    const thread = await t.worktreeThread();
    await t.measured({ threadId: thread.id });
    await t.backend.settleThread(thread.id);
    await t.backend.removeDiskWorktree(thread.worktreePath!);
    const own = (await t.measured({ threadId: thread.id })).threads[0];
    expect(own.worktree).toBeNull();
    expect(own.total.bytes).toBe(own.images.bytes);
  });

  it("shows no worktree for a thread whose worktree folder was deleted outside Nimis", async () => {
    const t = await setup();
    const thread = await t.worktreeThread();
    rmSync(thread.worktreePath!, { recursive: true });
    const own = (await t.measured({ threadId: thread.id })).threads[0];
    expect(own.worktree).toBeNull();
    expect(own.total).toMatchObject({ partial: false, failed: false });
  });

  it("measures a folder made again where a measured one was, rather than give it the old size", async () => {
    const t = await setup();
    const folder = join(t.backend.getSettings().worktreesDir, "repo", "left-behind");
    sh(t.repo, "worktree", "add", "-q", "-b", "test/left", folder);
    const orphans = async () => (await t.measured({ all: true })).buckets.find((b) => b.id === "orphans")!.size.bytes;
    const before = await orphans();
    rmSync(folder, { recursive: true });
    mkdirSync(folder);
    writeFileSync(join(folder, ".git"), "gitdir: elsewhere\n");
    writeFileSync(join(folder, "big.bin"), "x".repeat(600_000));
    expect(await orphans()).toBeGreaterThanOrEqual(600_000);
    expect(before).toBeLessThan(600_000);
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

  it("shares its sizes with disk cleanup's measureWorktree, which measures again on refresh", async () => {
    const t = await setup();
    const thread = await t.worktreeThread();
    const measured = (await t.measured({ threadId: thread.id })).threads[0].worktree!.bytes;
    writeFileSync(join(thread.worktreePath!, "more.bin"), "x".repeat(400_000));
    expect((await t.backend.measureWorktree(thread.worktreePath!)).bytes).toBe(measured);
    expect((await t.backend.measureWorktree(thread.worktreePath!, true)).bytes).toBeGreaterThanOrEqual(measured + 400_000);
    // And the other way: getStorage now has the newer size.
    expect(t.backend.getStorage({ threadId: thread.id }).threads[0].worktree!.bytes).toBeGreaterThanOrEqual(measured + 400_000);
  });

  it("refuses a thread or project that doesn't exist", async () => {
    const t = await setup();
    expect(() => t.backend.getStorage({ threadId: "nope" })).toThrow();
    expect(() => t.backend.getStorage({ projectId: "nope" })).toThrow(/No such project/);
  });
});
