// Samples the main process for the performance monitor: how late its event loop runs, its CPU and
// memory, and the machine's load. Kept free of Electron so the sandbox can run it; the Electron app
// adds its per-process list through `processes`.

import { cpus, loadavg } from "node:os";
import { monitorEventLoopDelay } from "node:perf_hooks";
import type { MainPerfStats, PerfProcess } from "@shared/perf";

const MB = 1024 * 1024;
/** How long the sampler keeps running after the last read, so it costs nothing once the monitor is closed. */
const IDLE_STOP_MS = 30_000;

export class MainPerfSampler {
  private histogram: ReturnType<typeof monitorEventLoopDelay> | null = null;
  private cpu = process.cpuUsage();
  private since = performance.now();
  private idle: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly processes: () => PerfProcess[] | null = () => null) {}

  /** What happened since the last call. The first call starts the sampler and has little to report. */
  stats(): MainPerfStats {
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
    const stats: MainPerfStats = {
      at: Date.now(),
      eventLoop: { mean: ms(h.mean), p99: ms(h.percentile(99)), max: ms(h.max) },
      mainCpu: elapsedUs > 0 ? Math.round(((used.user + used.system) / elapsedUs) * 100) : 0,
      heapMb: Math.round(mem.heapUsed / MB),
      rssMb: Math.round(mem.rss / MB),
      load: Math.round(loadavg()[0] * 10) / 10,
      cores: cpus().length,
      processes: this.processes(),
    };
    h.reset();
    this.cpu = process.cpuUsage();
    this.since = now;
    if (this.idle) clearTimeout(this.idle);
    this.idle = setTimeout(() => this.stop(), IDLE_STOP_MS);
    this.idle.unref?.();
    return stats;
  }

  stop(): void {
    this.histogram?.disable();
    this.histogram = null;
    if (this.idle) clearTimeout(this.idle);
    this.idle = null;
  }
}
