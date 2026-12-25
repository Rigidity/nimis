import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { tempDir } from "../test/helpers";
import { parseMeminfo, parsePressureLevel, parseResident, parseTop, realMemorySystem } from "./machine";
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
    expect([500, 90, 40].map((kb) => parseMeminfo(meminfo(kb)))).toEqual(["normal", "raised", "critical"]);
    expect(() => parseMeminfo("")).toThrow();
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
