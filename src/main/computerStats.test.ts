import { afterEach, expect, it, vi } from "vitest";
import { ComputerMonitor, diskCounters, processUsage, threadUsage } from "./computerStats";
import type { SessionRecord } from "./sessionProcesses";
import { SLOT_WAIT_MS, SlotQueue } from "./slots";

afterEach(() => vi.useRealTimers());

it("counts physical transfers once and refuses missing counters", () => {
  expect(diskCounters(' "Statistics" = {"Bytes (Read)"=45,"Bytes (Write)"=90}\n "Statistics" = {"Bytes (Write)"=10,"Bytes (Read)"=5}', true))
    .toEqual({ devices: "drive,drive", read: 50, write: 100 });
  const row = (disk: string) => "  8 1 " + disk + " 1 2 3 4 5 6 7 8 9 10 11";
  expect(diskCounters(["sda", "sda1", "dm-0", "nvme0n1", "nvme0n1p1", "loop0"].map(row).join("\n"), false))
    .toEqual({ devices: "nvme0n1,sda", read: 6 * 512, write: 14 * 512 });
  expect(diskCounters("1 2 sda", false)).toBeNull();
  expect(diskCounters(' "Statistics" = {"Bytes (Read)"=45}', true)).toBeNull();
  expect(diskCounters("", true)).toBeNull();
});

const started = "Fri Dec 25 02:00:00 2026";
const session = (pid: number, threadId: string): SessionRecord => ({ pid, threadId, started, launch: "this", provider: "codex" });
const table = (now: boolean) => [
  "10 9 10 " + started + (now ? " 0:03.50" : " 0:01.00") + " 1024 codex",
  "11 10 11 " + started + (now ? " 1-00:02:33" : " 1-00:02:32") + " 512 /bin/build",
  "12 10 12 " + started + " 00:20:00 1000 /bin/sccache",
  "13 12 12 " + started + " 00:10:00 100 /bin/compiler",
  "14 1 14 " + started + " 00:30:00 100 /bin/other",
  "15 10 15 " + (now ? started.replace("02:", "03:") : started) + (now ? " 30:00.00" : " 00:01.00") + " 64 test",
].join("\n");

it("uses PID and start, skips shared servers and ambiguous subtrees and normalizes to the computer", () => {
  const roots = [session(10, "a"), session(11, "a")];
  const start = processUsage(table(false), roots, 9);
  const end = processUsage(table(true), roots, 9);
  expect(threadUsage(end, undefined, 0, 4)).toEqual([{ id: "a", cpu: null, ram: 1600 * 1024 }]);
  expect(threadUsage(end, start, 5, 4)).toEqual([{ id: "a", cpu: 17.5, ram: 1600 * 1024 }]);
  const shared = processUsage(table(true), [...roots, session(11, "b")], 9);
  expect(threadUsage(shared, start, 5, 4)).toEqual([{ id: "a", cpu: 12.5, ram: 1088 * 1024 }]);
  expect(processUsage(table(true), [{ ...roots[0], started: "old" }], 9).size).toBe(0);
  expect(() => processUsage("bad", roots, 9)).toThrow();
});

it("attributes a cache client and its compiler but excludes the separate server group", () => {
  const output = [
    "100 9 100 codex", "200 100 200 cargo", "204 200 200 sccache", "205 204 200 rustc",
    "206 204 206 sccache", "207 206 206 sccache", "208 207 206 rustc",
  ].map(line => line.replace(/ ([a-z]+)$/, " " + started + " 00:01.00 10 $1")).join("\n");
  const usage = processUsage(output, [session(100, "build")], 9);
  expect([...usage.keys()].map(key => Number(key.split("/")[0])).sort()).toEqual([100, 200, 204, 205]);
});

function readings() {
  const source = {
    cpu: vi.fn(() => ({ idle: 100, total: 200 })), ram: vi.fn(async () => 30), total: () => 100,
    disk: vi.fn(async () => ({ free: 70, total: 90 })),
    activity: vi.fn(async () => ({ devices: "disk", read: 20, write: 10 })),
    processes: vi.fn(async () => new Map(Array.from({ length: 6 }, (_, i) => [String(i), { id: "t" + i, time: 2, ram: i + 1 }]))),
    cores: () => 4,
  };
  const monitor = new ComputerMonitor(() => [], source);
  const waiting = vi.fn(() => ["t2", "t5"]);
  return { source, waiting, sample: (details = false, hidden = "", path = "/project") => monitor.sample(path, details, id => id !== hidden, waiting) };
}

it("shares reads, samples details on demand and filters before ranking or counting for each viewer", async () => {
  vi.useFakeTimers();
  const { source, waiting, sample } = readings();
  const [first] = await Promise.all([sample(), sample()]);
  expect(first).toEqual({ cpu: null, ram: { total: 100, used: 70 }, disk: { free: 70, total: 90 } });
  expect(source.ram).toHaveBeenCalledOnce();
  expect(source.processes).not.toHaveBeenCalled();
  expect(source.activity).not.toHaveBeenCalled();
  expect(waiting).not.toHaveBeenCalled();
  const [all, limited] = await Promise.all([sample(true), sample(true, "t5")]);
  expect(source.processes).toHaveBeenCalledOnce();
  expect(source.activity).toHaveBeenCalledOnce();
  expect(all.details?.io).toBeNull();
  expect(all.details?.waiting).toEqual(["t2", "t5"]);
  expect(limited.details?.waiting).toEqual(["t2"]);
  expect(limited.details?.busiest?.map(t => t.id)).toEqual(["t4", "t3", "t2", "t1", "t0"]);
  vi.advanceTimersByTime(5000);
  source.cpu.mockReturnValue({ idle: 125, total: 300 });
  source.activity.mockResolvedValue({ devices: "disk", read: 70, write: 20 });
  expect(await sample(true)).toMatchObject({ cpu: 75, details: { io: { read: 10, write: 2 } } });
  expect(source.disk).toHaveBeenCalledOnce();
  await sample(false, "", "/other");
  expect(source.disk).toHaveBeenCalledTimes(2);
  vi.advanceTimersByTime(31_000);
  expect(await sample(true)).toMatchObject({ cpu: null, details: { io: null } });
  vi.advanceTimersByTime(5000);
  source.activity.mockResolvedValue({ devices: "disk", read: 1, write: 0 });
  expect((await sample(true)).details?.io).toBeNull();
});

it("keeps independent failures distinct from measured zero", async () => {
  const { source, sample } = readings();
  for (const read of [source.ram, source.activity, source.processes]) read.mockRejectedValue(new Error("missing"));
  source.disk.mockResolvedValue({ free: 0, total: 10 });
  expect(await sample(true)).toMatchObject({ ram: null, disk: { free: 0 }, details: { io: null, busiest: null } });
});

it("never pumps slots or checks memory to read waiting threads", async () => {
  const room = vi.fn(() => false);
  const queue = new SlotQueue(() => 2, Date.now, room);
  const ask = queue.request("t", { interactive: false, label: "sensitive command", resource: null });
  room.mockClear().mockReturnValue(true);
  expect(queue.waitingThreads()).toEqual(["t"]);
  expect(room).not.toHaveBeenCalled();
  queue.pump();
  expect(await ask).toMatchObject({ granted: true });
});

it("omits saved places after a build stops actively waiting", async () => {
  vi.useFakeTimers();
  const queue = new SlotQueue(() => 1, Date.now, () => false);
  const request = queue.request("t", { interactive: false, label: "check", resource: null });
  expect(queue.waitingThreads()).toEqual(["t"]);
  await vi.advanceTimersByTimeAsync(SLOT_WAIT_MS);
  expect((await request).granted).toBe(false);
  expect(queue.waitingThreads()).toEqual([]);
  expect(queue.state().waiting).toHaveLength(1);
});
