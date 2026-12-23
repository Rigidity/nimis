// The Chromium trace the performance monitor records. It stays on this computer: whoever asked for it,
// a paired device included, only gets its path.

import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startCpuProfile } from "./perf";

/** The part of Electron's contentTracing it needs. */
export interface Tracing {
  startRecording(options: { included_categories: string[] }): Promise<void>;
  stopRecording(path: string): Promise<string>;
}

const CATEGORIES = [
  "toplevel",
  "benchmark",
  "blink",
  "blink.user_timing",
  "cc",
  "gpu",
  "viz",
  "v8.execute",
  "devtools.timeline",
  "disabled-by-default-devtools.timeline",
  "disabled-by-default-devtools.timeline.frame",
  "disabled-by-default-v8.cpu_profiler",
  "loading",
  "input",
  "ipc",
  "electron",
];

/**
 * Records every process for a few seconds into a trace Perfetto opens, in `folder`, then shows it. One
 * at a time, whoever asks: Chromium has a single recording. It lives in the main process, so a backend
 * that crashes and starts again can't begin a second one.
 */
export function traceRecorder(tracing: Tracing, folder: string, show: (path: string) => void, profileCpu = startCpuProfile) {
  let recording = false;
  return async function recordTrace(seconds: number): Promise<string> {
    if (recording) throw new Error("A performance recording is already running. Try again when it's done.");
    recording = true;
    try {
      const stem = join(folder, `nimis-trace-${new Date().toISOString().replace(/[:.]/g, "-")}`);
      await tracing.startRecording({ included_categories: CATEGORIES });
      try {
        // The trace doesn't name the main process's JavaScript functions, so profile them alongside it.
        const stopProfile = await profileCpu();
        await new Promise((r) => setTimeout(r, seconds * 1000));
        writeFileSync(`${stem}-main.cpuprofile`, JSON.stringify(await stopProfile()));
      } catch (error) {
        // Otherwise Chromium keeps recording until Nimis quits.
        await tracing.stopRecording(`${stem}.json`).then((path) => rmSync(path, { force: true }), () => {});
        throw error;
      }
      const path = await tracing.stopRecording(`${stem}.json`);
      show(path);
      return path;
    } finally {
      recording = false;
    }
  };
}
