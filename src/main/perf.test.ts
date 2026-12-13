import { afterEach, describe, expect, it } from "vitest";
import { LoopSampler, machineLoad, startCpuProfile } from "./perf";

describe("LoopSampler", () => {
  let sampler: LoopSampler | undefined;
  afterEach(() => sampler?.stop());

  it("reports the process's memory", () => {
    sampler = new LoopSampler();
    const sample = sampler.sample();
    expect(sample.rssMb).toBeGreaterThan(0);
    expect(sample.heapMb).toBeGreaterThan(0);
  });

  it("sees the event loop blocked between samples, and the CPU it took", async () => {
    sampler = new LoopSampler();
    sampler.sample();
    // Let the histogram take a few samples, then hold the loop for 150 ms of CPU time (more on a busy machine).
    await new Promise((r) => setTimeout(r, 50));
    burnCpu(150);
    await new Promise((r) => setTimeout(r, 30));
    const sample = sampler.sample();
    expect(sample.eventLoop.max).toBeGreaterThan(100);
    expect(sample.cpu).toBeGreaterThan(0);
  });
});

describe("machineLoad", () => {
  it("counts the cores", () => {
    expect(machineLoad().cores).toBeGreaterThan(0);
  });
});

describe("startCpuProfile", () => {
  it("names the function that kept the process busy", async () => {
    const stop = await startCpuProfile();
    (function busyForAWhile() {
      burnCpu(60);
    })();
    const profile = (await stop()) as { nodes: { callFrame: { functionName: string } }[]; samples: number[] };
    expect(profile.samples.length).toBeGreaterThan(5);
    expect(profile.nodes.map((n) => n.callFrame.functionName)).toContain("busyForAWhile");
  });
});

/** Keeps this thread busy until it has used `ms` of CPU time, however long a loaded machine makes that take. */
function burnCpu(ms: number): void {
  const start = process.cpuUsage();
  for (;;) {
    const used = process.cpuUsage(start);
    if (used.user + used.system >= ms * 1000) return;
  }
}
