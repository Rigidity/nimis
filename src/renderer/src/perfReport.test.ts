import { describe, expect, it } from "vitest";
import type { LoopSample, MainPerfStats } from "@shared/perf";
import type { PerfData } from "./perfMonitor";
import { processTallies, reportText, summarize } from "./perfReport";

const NOW = 1_000_000;

function main(over: Partial<MainPerfStats> = {}): MainPerfStats {
  return { at: NOW, main: loop(), backend: null, load: 3, cores: 10, processes: null, ...over };
}

function loop(over: Partial<LoopSample> = {}): LoopSample {
  return { eventLoop: { mean: 1, p99: 5, max: 8 }, cpu: 10, heapMb: 50, rssMb: 200, ...over };
}

function data(over: Partial<PerfData> = {}): PerfData {
  return { frames: [], interactions: [], renders: [], events: [], samples: [], timesListeners: true, framesSupported: true, ...over };
}

describe("summarize", () => {
  it("counts only what's inside the window", () => {
    const d = data({
      frames: [
        { at: NOW - 70_000, duration: 500, blocking: 450, script: 500, layout: 0, scripts: [] },
        { at: NOW - 1_000, duration: 120, blocking: 70, script: 80, layout: 30, scripts: [{ source: "a", duration: 80 }] },
      ],
    });
    const s = summarize(d, NOW, 60_000);
    expect(s.frames).toMatchObject({ count: 1, totalMs: 120, blockingMs: 70, scriptMs: 80, layoutMs: 30 });
  });

  it("adds up scripts across frames, the most expensive first", () => {
    const d = data({
      frames: [
        { at: NOW, duration: 100, blocking: 50, script: 90, layout: 0, scripts: [{ source: "small", duration: 30 }, { source: "big", duration: 60 }] },
        { at: NOW, duration: 100, blocking: 50, script: 90, layout: 0, scripts: [{ source: "big", duration: 70 }] },
      ],
    });
    expect(summarize(d, NOW, 60_000).frames.scripts).toEqual([
      { name: "big", count: 2, totalMs: 130, maxMs: 70 },
      { name: "small", count: 1, totalMs: 30, maxMs: 30 },
    ]);
  });

  it("tallies renders per subtree and phase, and events per type", () => {
    const d = data({
      renders: [
        { at: NOW, id: "sidebar", phase: "update", duration: 4 },
        { at: NOW, id: "sidebar", phase: "update", duration: 6 },
        { at: NOW, id: "timeline", phase: "update", duration: 3 },
      ],
      events: [
        { at: NOW, type: "thread-partial", bytes: 2048, listenersMs: 2 },
        { at: NOW, type: "thread-partial", bytes: 2048, listenersMs: 5 },
        { at: NOW, type: "usage-updated", bytes: 100, listenersMs: 1 },
      ],
    });
    const s = summarize(d, NOW, 60_000);
    expect(s.renders[0]).toEqual({ name: "sidebar (update)", count: 2, totalMs: 10, maxMs: 6 });
    expect(s.events[0]).toEqual({ name: "thread-partial", count: 2, totalMs: 7, maxMs: 5, bytes: 4096 });
  });

  it("takes the worst of the main process's samples", () => {
    const d = data({
      samples: [
        { at: NOW - 2000, main: main({ main: loop({ eventLoop: { mean: 1, p99: 40, max: 300 } }), backend: loop({ cpu: 30 }) }), roundTripMs: 250, domNodes: 1, heapMb: 1 },
        { at: NOW, main: main(), roundTripMs: 10, domNodes: 5000, heapMb: 80 },
      ],
    });
    const s = summarize(d, NOW, 60_000);
    expect(s.main).toMatchObject({ loop: { loopP99: 40, loopMax: 300 }, roundTripMax: 250, roundTripMean: 130 });
    // Only one sample came from a backend in a process of its own.
    expect(s.main?.backend).toMatchObject({ cpu: 30, loopMax: 8 });
    expect(s.page).toEqual({ domNodes: 5000, heapMb: 80 });
  });
});

describe("processTallies", () => {
  it("averages each process over every sample, counting it idle before it appeared", () => {
    const gpu = { pid: 2, type: "GPU", label: "", cpu: 0, memoryMb: 100 };
    const page = { pid: 3, type: "Tab", label: "page localhost:5173", cpu: 0, memoryMb: 60 };
    const tallies = processTallies([[{ ...gpu, cpu: 20 }], [{ ...gpu, cpu: 40 }, { ...page, cpu: 90 }]]);
    expect(tallies).toEqual([
      { pid: 3, type: "Tab", label: "page localhost:5173", cpu: 45, maxCpu: 90, memoryMb: 60 },
      { pid: 2, type: "GPU", label: "", cpu: 30, maxCpu: 40, memoryMb: 100 },
    ]);
  });
});

describe("reportText", () => {
  it("says when listener times weren't measured", () => {
    const d = data({ timesListeners: false, events: [{ at: NOW, type: "thread-updated", bytes: 500, listenersMs: null }] });
    const text = reportText(summarize(d, NOW, 60_000), d, "test");
    expect(text).toContain("reload with it on");
    expect(text).toContain("- thread-updated: 1 (0/s), 0 KB");
    expect(text).not.toContain("listeners 0 ms");
  });

  it("names the scripts in the worst frames", () => {
    const d = data({ frames: [{ at: NOW, duration: 200, blocking: 150, script: 180, layout: 10, scripts: [{ source: "IPC handler", duration: 180 }] }] });
    expect(reportText(summarize(d, NOW, 60_000), d, "")).toContain("- 200 ms (script 180 ms, layout 10 ms): IPC handler 180 ms");
  });
});
