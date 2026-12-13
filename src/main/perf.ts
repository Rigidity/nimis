// Samples a process for the performance monitor: how late its event loop runs, its CPU and memory.
// The app runs one in each of its two Node processes: the main process, whose thread also passes
// input to the window and draws it, and the backend process. Kept free of Electron so the sandbox
// can run it.

import { cpus, loadavg } from "node:os";
import { monitorEventLoopDelay } from "node:perf_hooks";
import type { LoopSample } from "@shared/perf";

const MB = 1024 * 1024;
/** How long the sampler keeps running after the last read, so it costs nothing once the monitor is closed. */
const IDLE_STOP_MS = 30_000;

export class LoopSampler {
  private histogram: ReturnType<typeof monitorEventLoopDelay> | null = null;
  private cpu = process.cpuUsage();
  private since = performance.now();
  private idle: ReturnType<typeof setTimeout> | null = null;

  /** What happened in this process since the last call. The first call starts the sampler and has little to report. */
  sample(): LoopSample {
    if (!this.histogram) {
      this.histogram = monitorEventLoopDelay({ resolution: 10 });
      this.histogram.enable();
    }
    const h = this.histogram;
    // The histogram counts in nanoseconds; with no samples yet its numbers are meaningless.
    const ms = (ns: number) => (h.count ? Math.round((ns / 1e6) * 10) / 10 : 0);
    const now = performance.now();
    const used = process.cpuUsage(this.cpu);
    const elapsedUs = (now - this.since) * 1000;
    const mem = process.memoryUsage();
    const sample: LoopSample = {
      eventLoop: { mean: ms(h.mean), p99: ms(h.percentile(99)), max: ms(h.max) },
      cpu: elapsedUs > 0 ? Math.round(((used.user + used.system) / elapsedUs) * 100) : 0,
      heapMb: Math.round(mem.heapUsed / MB),
      rssMb: Math.round(mem.rss / MB),
    };
    h.reset();
    this.cpu = process.cpuUsage();
    this.since = now;
    if (this.idle) clearTimeout(this.idle);
    this.idle = setTimeout(() => this.stop(), IDLE_STOP_MS);
    this.idle.unref?.();
    return sample;
  }

  stop(): void {
    this.histogram?.disable();
    this.histogram = null;
    if (this.idle) clearTimeout(this.idle);
    this.idle = null;
  }
}

/** The machine's 1-minute load average and core count. */
export function machineLoad(): { load: number; cores: number } {
  return { load: Math.round(loadavg()[0] * 10) / 10, cores: cpus().length };
}

/**
 * Starts a CPU profile of this process's JavaScript, for the performance monitor's trace. Resolves with a function that stops it and returns the profile,
 * in the .cpuprofile format Chrome's DevTools and speedscope open.
 */
export async function startCpuProfile(): Promise<() => Promise<object>> {
  const { Session } = await import("node:inspector/promises");
  const session = new Session();
  session.connect();
  await session.post("Profiler.enable");
  // Every 1 ms, so a 50 ms stall shows as about 50 samples of whatever caused it.
  await session.post("Profiler.setSamplingInterval", { interval: 1000 });
  await session.post("Profiler.start");
  return async () => {
    try {
      const { profile } = await session.post("Profiler.stop");
      return profile;
    } finally {
      session.disconnect();
    }
  };
}
