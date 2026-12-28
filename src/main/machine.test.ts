import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { totalmem } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { tempDir } from "../test/helpers";
import { type CommandUse, EASE_MS, MachineMonitor, type MemoryPressure, parseMeminfo, parsePressureLevel, parseResident, parseTop, parseVmStat, realCpuTimes, realMemorySystem, RUN_BYTES, SAMPLE_MS } from "./machine";
import { procMemory } from "./procFs";

const MB = 1024 ** 2;

describe("reading memory", () => {
  it("reads each process's size and state from ps", () => {
    expect(parseResident("    1  10240 Ss\n  412 1817600 R+\n  413   2048 TN\n")).toEqual(new Map([
      [1, { bytes: 10 * MB, stopped: false }],
      [412, { bytes: 1775 * MB, stopped: false }],
      [413, { bytes: 2 * MB, stopped: true }],
    ]));
  });

  it("reads each process's footprint from top, and nothing from its summary", () => {
    const top = `Processes: 740 total, 5 running, 735 sleeping, 4596 threads \n2026/12/24 22:06:18\nLoad Avg: 32.14, 21.27, 19.38 \nPhysMem: 33G used (3004M wired, 263M compressor), 2103M unused.\nVM: 332T vsize, 17G framework vsize, 0(0) swapins, 0(0) swapouts.\n
PID    MEM
67868  1775M
1461   38G
397    928K
12     0B
`;
    expect(parseTop(top)).toEqual(new Map([[67868, 1775 * MB], [1461, 38 * 1024 * MB], [397, 928 * 1024], [12, 0]]));
  });

  it("reads how short memory is", () => {
    expect(["1\n", "2\n", "4\n"].map(parsePressureLevel)).toEqual(["normal", "raised", "critical"]);
    expect(() => parsePressureLevel("")).toThrow();
    const meminfo = (available: number) => `MemTotal:       1000 kB\nMemFree:        10 kB\nMemAvailable:   ${available} kB\n`;
    expect([500, 90, 40].map((kb) => parseMeminfo(meminfo(kb)))).toEqual([
      { pressure: "normal", available: 500 * 1024 }, { pressure: "raised", available: 90 * 1024 }, { pressure: "critical", available: 40 * 1024 },
    ]);
    expect(() => parseMeminfo("")).toThrow();
  });

  it("counts as available what programs, the system and the compressor don't take, as Activity Monitor does", () => {
    const stat = `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                              243556.
Pages active:                            890880.
Pages wired down:                        188059.
Pages purgeable:                          38920.
"Translation faults":                 514678542.
File-backed pages:                       845603.
Anonymous pages:                         934891.
Pages stored in compressor:              232461.
Pages occupied by compressor:             90557.
`;
    const total = 36 * 1024 * MB;
    expect(parseVmStat(stat, total)).toBe(total - (934891 - 38920 + 188059 + 90557) * 16384);
    expect(() => parseVmStat("", total)).toThrow();
  });

  it("counts what's swapped out on Linux, but not mapped files or shared memory", () => {
    const proc = tempDir();
    mkdirSync(join(proc, "12"));
    writeFileSync(join(proc, "12", "status"), "Name:\tnode\nState:\tT (stopped)\nVmRSS:\t    5000 kB\nRssAnon:\t    1000 kB\nRssFile:\t    3900 kB\nRssShmem:\t     100 kB\nVmSwap:\t     500 kB\n");
    mkdirSync(join(proc, "13"));
    expect(procMemory(proc)).toEqual(new Map([[12, { bytes: 1500 * 1024, stopped: true }]]));
  });

  it("reads this computer's processes", async () => {
    const child = spawn("sleep", ["30"], { stdio: "ignore" });
    onTestFinished(() => void child.kill("SIGKILL"));
    process.kill(child.pid!, "SIGSTOP");
    expect(["normal", "raised", "critical"]).toContain(await realMemorySystem.pressure());
    const available = await realMemorySystem.available();
    expect(available).toBeGreaterThan(0);
    expect(available).toBeLessThan(totalmem());
    for (const read of [realMemorySystem.resident, realMemorySystem.footprint]) {
      const uses = await vi.waitFor(async () => {
        const now = await read();
        expect(now.get(child.pid!)?.stopped).toBe(true);
        return now;
      }, 10_000);
      expect(uses.get(process.pid)!.bytes).toBeGreaterThan(20 * MB);
      expect(uses.get(process.pid)!.stopped).toBe(false);
    }
  }, 30_000);

  it.runIf(process.platform === "darwin")("takes the footprint from top, not from what's resident", async () => {
    const top = parseTop(execFileSync("/usr/bin/top", ["-l", "1", "-stats", "pid,mem"], { encoding: "utf8", maxBuffer: 16 * MB }));
    expect(top.get(process.pid)).toBeGreaterThan(20 * MB);
    // Shared libraries count as resident but not towards the footprint, so most processes differ.
    const [resident, footprint] = [await realMemorySystem.resident(), await realMemorySystem.footprint()];
    const differing = [...footprint].filter(([pid, { bytes }]) => Math.abs(bytes - (resident.get(pid)?.bytes ?? bytes)) > MB);
    expect(differing.length).toBeGreaterThan(footprint.size / 4);
  }, 30_000);
});

describe("room for another heavy run", () => {
  const holders = (n: number) => Array.from({ length: n }, (_, i) => ({ threadId: `t${i}`, grantedAt: 0 }));

  function setup() {
    const t = { now: 0, level: "normal" as MemoryPressure, free: 20, needed: true, fails: false, changes: 0, uses: [] as CommandUse[] };
    const reads = vi.fn();
    const monitor = new MachineMonitor({
      pressure: async () => {
        reads();
        if (t.fails) throw new Error("no sysctl");
        return t.level;
      },
      available: async () => t.free * 1024 * MB,
    }, () => t.uses, () => void t.changes++, () => t.needed, () => t.now);
    const after = async (ms: number) => {
      t.now += ms;
      await monitor.read();
    };
    /** Whether there's room beside runs that used so much as memory was last read. */
    const room = async (running: number[]) => {
      t.uses = running.map((bytes, i) => ({ threadId: `t${i}`, startedAt: 0, bytes }));
      await monitor.read();
      return monitor.room(holders(running.length));
    };
    return Object.assign(t, { monitor, reads, after, room });
  }

  it("reuses recent memory for display without scheduling work or holding a stale reading", async () => {
    const t = setup();
    t.free = 2;
    await t.monitor.read();
    t.free = 1;
    expect(await t.monitor.availableForDisplay()).toBe(2048 * MB);
    t.now += SAMPLE_MS;
    const desktop = t.monitor.availableForDisplay();
    t.free = 3;
    const phone = t.monitor.availableForDisplay();
    expect(await Promise.all([desktop, phone])).toEqual([1024 * MB, 1024 * MB]);
    expect(await t.monitor.availableForDisplay()).toBe(1024 * MB);
    t.now += 2500;
    expect(await t.monitor.availableForDisplay()).toBe(3072 * MB);
    expect(t.changes).toBe(1);
  });

  it("keeps what each run may still need, and takes off what it already uses", async () => {
    const t = setup();
    t.free = 7.9;
    expect(await t.room([])).toBe(true);
    expect(await t.room([0])).toBe(false);
    expect(await t.room([RUN_BYTES / 2])).toBe(true);
    expect(await t.room([RUN_BYTES / 2, 0])).toBe(false);
    // One that uses more than expected doesn't make up for another.
    expect(await t.room([3 * RUN_BYTES, 0])).toBe(false);
    expect(await t.room([3 * RUN_BYTES, RUN_BYTES])).toBe(true);
    t.free = 8;
    expect(await t.room([0])).toBe(true);
  });

  it("counts only what the thread started since it got its slot", async () => {
    const t = setup();
    t.free = 4;
    const from = async (grantedAt: number, threadId = "t0") => {
      await t.room([RUN_BYTES]);
      return t.monitor.room([{ threadId, grantedAt }]);
    };
    // The start is given in whole seconds, so it can seem a little earlier.
    expect([await from(0), await from(999), await from(1_000), await from(0, "other")]).toEqual([true, true, false, false]);
  });

  it("doesn't take off what a run took since memory was read, which that doesn't show yet", async () => {
    const t = setup();
    t.free = 6;
    expect(await t.room([0])).toBe(false);
    const grown = [{ threadId: "t0", startedAt: 0, bytes: 3 * 1024 * MB }];
    // Nor what it takes while that's read.
    const reading = t.monitor.read();
    t.uses = grown;
    await reading;
    expect(t.monitor.room(holders(1))).toBe(false);
    t.free = 3;
    expect(t.monitor.room(holders(1))).toBe(false);
    await t.after(SAMPLE_MS);
    expect(t.monitor.room(holders(1))).toBe(false);
  });

  it("lets only one run while memory is short, however little or much is free, and none while it's critical", async () => {
    const t = setup();
    for (const free of [0.5, 20]) {
      Object.assign(t, { level: "raised", free });
      expect([await t.room([]), await t.room([RUN_BYTES])]).toEqual([true, false]);
    }
    t.level = "critical";
    expect([await t.room([]), await t.room([RUN_BYTES])]).toEqual([false, false]);
  });

  it("sees memory run short at once, and free only once it has been for a while", async () => {
    for (const [level, first] of [["critical", false], ["raised", true]] as const) {
      const t = setup();
      t.level = level;
      await t.after(0);
      t.level = "normal";
      for (let ms = SAMPLE_MS; ms < EASE_MS; ms += SAMPLE_MS) {
        await t.after(SAMPLE_MS);
        expect([t.monitor.room([]), t.monitor.room(holders(1))]).toEqual([first, false]);
      }
      await t.after(SAMPLE_MS);
      expect([t.monitor.room([]), t.monitor.room(holders(1))]).toEqual([true, true]);
    }
  });

  it("goes by a recent reading only, and says when it has one", async () => {
    const t = setup();
    expect([t.monitor.room([]), t.monitor.room([])]).toEqual([false, false]);
    expect(t.reads).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(t.changes).toBe(1));
    expect(t.monitor.room([])).toBe(true);
    t.now += 2 * SAMPLE_MS;
    expect(t.monitor.room([])).toBe(true);
    t.now += 1;
    expect(t.monitor.room([])).toBe(false);
    await vi.waitFor(() => expect(t.changes).toBe(2));
    expect(t.monitor.room([])).toBe(true);
  });

  it("holds nothing back once memory can't be read for a while, and says so once", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    onTestFinished(() => warn.mockRestore());
    const t = setup();
    // Never read at all, which whoever waits hears too.
    t.fails = true;
    expect(t.monitor.room([])).toBe(false);
    await vi.waitFor(() => expect(t.changes).toBe(1));
    expect([t.monitor.room([]), t.monitor.room(holders(1))]).toEqual([true, true]);
    t.fails = false;
    Object.assign(t, { level: "critical", free: 1 });
    await t.after(SAMPLE_MS);
    expect(warn).toHaveBeenCalledTimes(1);
    // A few missed readings while it struggles don't make room, nor for a second run if little was free.
    const missed = async (first: boolean) => {
      t.fails = true;
      for (let ms = SAMPLE_MS; ms < EASE_MS; ms += SAMPLE_MS) {
        await t.after(SAMPLE_MS);
        expect([t.monitor.room([]), t.monitor.room(holders(1))]).toEqual([first, false]);
      }
      await t.after(SAMPLE_MS);
      expect([t.monitor.room([]), t.monitor.room(holders(1))]).toEqual([true, true]);
    };
    await missed(false);
    Object.assign(t, { fails: false, level: "normal" });
    await t.after(SAMPLE_MS);
    await missed(true);
    expect(warn).toHaveBeenCalledTimes(3);
  });

  it("reads by itself only while that's needed, until it's stopped", async () => {
    vi.useFakeTimers();
    onTestFinished(() => void vi.useRealTimers());
    const t = setup();
    t.monitor.start();
    await vi.advanceTimersByTimeAsync(3 * SAMPLE_MS);
    expect(t.reads).toHaveBeenCalledTimes(3);
    t.needed = false;
    await vi.advanceTimersByTimeAsync(3 * SAMPLE_MS);
    t.needed = true;
    t.monitor.stop();
    await vi.advanceTimersByTimeAsync(3 * SAMPLE_MS);
    expect(t.reads).toHaveBeenCalledTimes(3);
  });
});

describe("whether the computer is calm", () => {
  function setup() {
    const t = { now: 0, level: "normal" as MemoryPressure, idle: 0, total: 0 };
    const monitor = new MachineMonitor({ pressure: async () => t.level, available: async () => 0 }, () => [], () => {}, () => false, () => t.now, () => ({ idle: t.idle, total: t.total }));
    /** Reads after `ms` in which the processors were idle for that share of the time. */
    const after = async (ms: number, idle: number) => {
      t.now += ms;
      t.total += 8 * ms;
      t.idle += 8 * ms * idle;
      await monitor.read();
    };
    return Object.assign(t, { monitor, after });
  }

  it("goes by how short memory was lately, and how busy the processors were if asked", async () => {
    const t = setup();
    await t.after(5_000, 0);
    // Nothing to compare the first look with.
    expect(t.monitor.quietFor(20_000, true)).toBe(true);
    await t.after(5_000, 0.1);
    expect([t.monitor.quietFor(20_000, true), t.monitor.quietFor(20_000, false)]).toEqual([false, true]);
    await t.after(19_000, 0.2);
    expect(t.monitor.quietFor(20_000, true)).toBe(false);
    await t.after(1_000, 0.2);
    expect([t.monitor.quietFor(20_000, true), t.monitor.quietFor(21_000, true)]).toEqual([true, false]);
    t.level = "raised";
    await t.after(5_000, 1);
    t.level = "normal";
    await t.after(19_000, 1);
    expect(t.monitor.quietFor(20_000, false)).toBe(false);
    await t.after(1_000, 1);
    expect(t.monitor.quietFor(20_000, false)).toBe(true);
  });

  it("doesn't go by what the processors did within a second", async () => {
    const t = setup();
    await t.after(5_000, 1);
    await t.after(500, 0);
    expect(t.monitor.quietFor(20_000, true)).toBe(true);
    // Counted as part of the next look instead.
    await t.after(500, 0);
    expect(t.monitor.quietFor(20_000, true)).toBe(false);
  });

  it("reads this computer's processors", () => {
    const { idle, total } = realCpuTimes();
    expect(idle).toBeGreaterThan(0);
    expect(total).toBeGreaterThan(idle);
  });
});

it("waits as long and keeps as much as the docs say", () => {
  expect([EASE_MS, RUN_BYTES]).toEqual([30_000, 4 * 1024 * MB]);
});
