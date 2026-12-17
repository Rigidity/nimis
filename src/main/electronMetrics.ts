import { app, type BrowserWindow, webContents } from "electron";
import type { PerfProcess } from "@shared/perf";

/** Every process of the app, named by the page it shows where it shows one. */
export function processMetrics(mainWindow: BrowserWindow | null, hidden?: number): PerfProcess[] {
  const pages = new Map<number, string>();
  for (const wc of webContents.getAllWebContents()) {
    if (wc.isDestroyed()) continue;
    const pid = wc.getOSProcessId();
    if (pid === hidden) continue;
    const label = wc === mainWindow?.webContents ? "Nimis window" : pageLabel(wc.getURL());
    pages.set(pid, pages.has(pid) ? `${pages.get(pid)}, ${label}` : label);
  }
  const now = performance.now();
  const metrics = app.getAppMetrics().filter(m => m.pid !== hidden);
  const result = metrics.map((m) => {
    // Electron's percentCPUUsage is spread across every core (the main process read 0.7% where Node
    // measured 9% on 14 cores), so work out percent of one core from the CPU seconds used instead.
    const total = m.cpu.cumulativeCPUUsage;
    const last = cpuSeen.get(m.pid);
    const cpu = total !== undefined && last ? ((total - last.total) / ((now - last.at) / 1000)) * 100 : 0;
    if (total !== undefined) cpuSeen.set(m.pid, { total, at: now });
    return {
      pid: m.pid,
      type: m.type,
      label: pages.get(m.pid) ?? m.serviceName ?? m.name ?? "",
      cpu: Math.round(Math.max(0, cpu) * 10) / 10,
      memoryMb: Math.round(m.memory.workingSetSize / 1024),
    };
  });
  // Forget processes that have gone, so a reused pid starts afresh.
  const live = new Set(metrics.map((m) => m.pid));
  for (const pid of cpuSeen.keys()) if (!live.has(pid)) cpuSeen.delete(pid);
  return result;
}
/** Each process's CPU seconds at the last sample, to measure the next one against. */
const cpuSeen = new Map<number, { total: number; at: number }>();

function pageLabel(url: string): string {
  try {
    const u = new URL(url);
    return u.host ? `page ${u.host}${u.pathname === "/" ? "" : u.pathname}` : `page ${url.slice(0, 60)}`;
  } catch {
    return "page";
  }
}
