import { afterEach, describe, expect, it } from "vitest";
import { MainPerfSampler } from "./perf";

describe("MainPerfSampler", () => {
  let sampler: MainPerfSampler | undefined;
  afterEach(() => sampler?.stop());

  it("reports the machine and passes on the host's processes", () => {
    const processes = [{ pid: 1, type: "Browser", label: "", cpu: 3, memoryMb: 100 }];
    sampler = new MainPerfSampler(() => processes);
    const stats = sampler.stats();
    expect(stats.cores).toBeGreaterThan(0);
    expect(stats.rssMb).toBeGreaterThan(0);
    expect(stats.processes).toBe(processes);
  });

  it("sees the event loop blocked between samples", async () => {
    sampler = new MainPerfSampler();
    sampler.stats();
    // Let the histogram take a few samples, then hold the loop for 150 ms.
    await new Promise((r) => setTimeout(r, 50));
    const until = Date.now() + 150;
    while (Date.now() < until);
    await new Promise((r) => setTimeout(r, 30));
    const stats = sampler.stats();
    expect(stats.eventLoop.max).toBeGreaterThan(100);
    expect(stats.processes).toBeNull();
  });
});
