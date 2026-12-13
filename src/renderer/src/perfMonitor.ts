// The performance monitor's recorder: what made the window slow over the last minute. Off unless
// turned on (⌘K, "Performance monitor"); the choice is kept per device, so it's on from startup next
// time and catches what happens while nimis loads. PerfOverlay.tsx shows it.
//
// It records:
// - Long animation frames (Chromium's LoAF): every frame the page took 50 ms or more to produce, split
//   into script and style/layout time, with the scripts that ran. Lag with none of these means the time
//   went outside the page's main thread: the GPU process, the compositor, WindowServer, or a busy Mac.
// - Slow interactions: key presses, clicks and the like that took 40 ms or more to show their result.
// - React commits per subtree (the <Profiler>s placed around the sidebar, timeline and so on).
// - Backend events: how many of each type, how big, and how long the page's listeners took for them.
// - Every 2 s: the main process's event loop and CPU, every process's CPU, the Mac's load, how long a
//   call to the backend took, and the page's DOM size and heap.
//
// Kept free of React, so the palette can toggle it and the numbers can be tested.

import type { MainPerfStats } from "@shared/perf";
import type { BackendEvent } from "@shared/types";

const STORAGE_KEY = "nimis.perfMonitor";
/** How far back the report looks. */
export const WINDOW_MS = 60_000;
const SAMPLE_MS = 2_000;
/** The most of each kind of record kept, so a storm of them can't grow memory without bound. */
const MAX_RECORDS = 5_000;
/** Interactions faster than this aren't recorded (Chromium's minimum is 16). */
const INTERACTION_THRESHOLD_MS = 40;

export interface FrameRecord {
  at: number;
  duration: number;
  /** The part beyond 50 ms that kept input waiting. */
  blocking: number;
  /** Time in scripts, and in style and layout, within the frame. */
  script: number;
  layout: number;
  scripts: { source: string; duration: number }[];
}

export interface InteractionRecord {
  at: number;
  name: string;
  target: string;
  duration: number;
  /** Waiting for the main thread, running handlers, then drawing the result. */
  inputDelay: number;
  processing: number;
  presentation: number;
}

export interface RenderRecord {
  at: number;
  id: string;
  phase: string;
  duration: number;
}

export interface EventRecord {
  at: number;
  type: string;
  bytes: number;
  /** How long every listener after the monitor's took, when the monitor listened first (from startup). */
  listenersMs: number | null;
}

export interface SampleRecord {
  at: number;
  main: MainPerfStats | null;
  /** How long the perfStats call took to come back: the IPC round trip plus any wait in the main process. */
  roundTripMs: number;
  domNodes: number;
  heapMb: number | null;
}

export interface PerfData {
  frames: FrameRecord[];
  interactions: InteractionRecord[];
  renders: RenderRecord[];
  events: EventRecord[];
  samples: SampleRecord[];
  /** Whether listener times are measured (the monitor was on when the page loaded). */
  timesListeners: boolean;
  /** Whether this Chromium reports long animation frames. */
  framesSupported: boolean;
}

// Enabled state

const subscribers = new Set<() => void>();
let enabled = readEnabled();
let version = 0;

function readEnabled(): boolean {
  try {
    return localStorage.getItem(STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

export function perfMonitorEnabled(): boolean {
  return enabled;
}

export function setPerfMonitor(on: boolean): void {
  if (on === enabled) return;
  enabled = on;
  try {
    if (on) localStorage.setItem(STORAGE_KEY, "1");
    else localStorage.removeItem(STORAGE_KEY);
  } catch {
    // Not kept, then; it still works until the page reloads.
  }
  if (on) start(false);
  else stop();
  changed();
}

export function togglePerfMonitor(): void {
  setPerfMonitor(!enabled);
}

/** For useSyncExternalStore: called when the monitor turns on or off, and after each sample. */
export function subscribePerf(onChange: () => void): () => void {
  subscribers.add(onChange);
  return () => subscribers.delete(onChange);
}

/** Changes whenever there's something new to show. */
export function perfVersion(): number {
  return version;
}

function changed(): void {
  version++;
  for (const s of subscribers) s();
}

// Recording

const data: PerfData = { frames: [], interactions: [], renders: [], events: [], samples: [], timesListeners: false, framesSupported: false };
let teardown: (() => void)[] = [];

/** Starts recording if the monitor is on. Call once before the app renders, so its event listener is the first. */
export function installPerfMonitor(): void {
  if (enabled) start(true);
}

export function perfData(): PerfData {
  return data;
}

export function resetPerfData(): void {
  data.frames = [];
  data.interactions = [];
  data.renders = [];
  data.events = [];
  data.samples = [];
  changed();
}

function push<T extends { at: number }>(list: T[], record: T): void {
  list.push(record);
  if (list.length > MAX_RECORDS) list.splice(0, list.length - MAX_RECORDS);
}

function prune(now: number): void {
  const cutoff = now - WINDOW_MS;
  for (const list of [data.frames, data.interactions, data.renders, data.events, data.samples] as { at: number }[][]) {
    const keep = list.findIndex((r) => r.at >= cutoff);
    list.splice(0, keep === -1 ? list.length : keep);
  }
}

/** React's <Profiler onRender>: records a commit of one subtree, while the monitor is on. */
export function onProfilerRender(id: string, phase: string, actualDuration: number): void {
  if (enabled) push(data.renders, { at: Date.now(), id, phase, duration: actualDuration });
}

function start(atStartup: boolean): void {
  stop();
  data.timesListeners = atStartup;
  teardown.push(observeFrames(), observeInteractions(), listenToEvents());
  const sampler = setInterval(() => void sample(), SAMPLE_MS);
  teardown.push(() => clearInterval(sampler));
  void sample();
}

function stop(): void {
  for (const t of teardown) t();
  teardown = [];
}

/** The parts of a PerformanceLongAnimationFrameTiming this reads; TypeScript's DOM types don't have it yet. */
interface LoafEntry extends PerformanceEntry {
  blockingDuration: number;
  renderStart: number;
  styleAndLayoutStart: number;
  scripts: {
    duration: number;
    invoker: string;
    invokerType: string;
    sourceURL: string;
    sourceFunctionName: string;
    sourceCharPosition: number;
    forcedStyleAndLayoutDuration: number;
  }[];
}

function observeFrames(): () => void {
  data.framesSupported = PerformanceObserver.supportedEntryTypes?.includes("long-animation-frame") ?? false;
  if (!data.framesSupported) return () => {};
  const observer = new PerformanceObserver((list) => {
    for (const entry of list.getEntries() as LoafEntry[]) {
      const script = entry.scripts.reduce((sum, s) => sum + s.duration, 0);
      const forced = entry.scripts.reduce((sum, s) => sum + s.forcedStyleAndLayoutDuration, 0);
      const layout = (entry.styleAndLayoutStart ? entry.startTime + entry.duration - entry.styleAndLayoutStart : 0) + forced;
      push(data.frames, {
        at: performance.timeOrigin + entry.startTime,
        duration: Math.round(entry.duration),
        blocking: Math.round(entry.blockingDuration),
        script: Math.round(script),
        layout: Math.round(layout),
        scripts: entry.scripts
          .map((s) => ({ source: scriptSource(s), duration: Math.round(s.duration) }))
          .sort((a, b) => b.duration - a.duration)
          .slice(0, 5),
      });
    }
  });
  observer.observe({ type: "long-animation-frame", buffered: true });
  return () => observer.disconnect();
}

/** Where a script in a long frame came from: what called it, the function, and the file and offset. */
export function scriptSource(s: LoafEntry["scripts"][number]): string {
  const file = s.sourceURL ? s.sourceURL.replace(/^.*\//, "").replace(/\?.*$/, "") : "";
  const where = file ? `${file}${s.sourceCharPosition >= 0 ? `:${s.sourceCharPosition}` : ""}` : "";
  const fn = s.sourceFunctionName ? `${s.sourceFunctionName}()` : "";
  return [s.invoker || s.invokerType, fn, where].filter(Boolean).join(" ") || "unknown";
}

interface EventTimingEntry extends PerformanceEntry {
  processingStart: number;
  processingEnd: number;
  interactionId?: number;
  target?: Node | null;
}

function observeInteractions(): () => void {
  if (!PerformanceObserver.supportedEntryTypes?.includes("event")) return () => {};
  const observer = new PerformanceObserver((list) => {
    for (const e of list.getEntries() as EventTimingEntry[]) {
      // Hovering and moving the pointer aren't interactions; scrolling is measured by the frames.
      if (!e.interactionId && !e.name.startsWith("key")) continue;
      push(data.interactions, {
        at: performance.timeOrigin + e.startTime,
        name: e.name,
        target: describeTarget(e.target ?? null),
        duration: Math.round(e.duration),
        inputDelay: Math.round(e.processingStart - e.startTime),
        processing: Math.round(e.processingEnd - e.processingStart),
        presentation: Math.round(e.startTime + e.duration - e.processingEnd),
      });
    }
  });
  observer.observe({ type: "event", buffered: true, durationThreshold: INTERACTION_THRESHOLD_MS } as PerformanceObserverInit);
  return () => observer.disconnect();
}

/** A short name for the element an interaction hit: its tag, and its label or slot where it has one. */
function describeTarget(node: Node | null): string {
  if (!(node instanceof Element)) return "";
  const label = node.getAttribute("aria-label") ?? node.getAttribute("data-slot") ?? node.getAttribute("placeholder") ?? "";
  return `${node.tagName.toLowerCase()}${label ? ` "${label.slice(0, 40)}"` : ""}`;
}

function listenToEvents(): () => void {
  if (!window.nimis) return () => {};
  return window.nimis.onEvent((event: BackendEvent) => {
    const record: EventRecord = { at: Date.now(), type: event.type, bytes: JSON.stringify(event).length, listenersMs: null };
    push(data.events, record);
    const t0 = performance.now();
    // The other listeners run right after this one, in the same task; a microtask runs once they're done.
    if (data.timesListeners) queueMicrotask(() => (record.listenersMs = performance.now() - t0));
  });
}

async function sample(): Promise<void> {
  const t0 = performance.now();
  let main: MainPerfStats | null = null;
  try {
    main = await window.nimis.perfStats();
  } catch {
    // An older backend, or a device that may not ask; the page's own numbers still help.
  }
  if (!enabled) return;
  const memory = (performance as Performance & { memory?: { usedJSHeapSize: number } }).memory;
  const now = Date.now();
  push(data.samples, {
    at: now,
    main,
    roundTripMs: Math.round(performance.now() - t0),
    domNodes: document.getElementsByTagName("*").length,
    heapMb: memory ? Math.round(memory.usedJSHeapSize / (1024 * 1024)) : null,
  });
  prune(now);
  changed();
}
