// Sums up what the performance monitor recorded (perfMonitor.ts) for the overlay and for the report
// it copies, which is meant to be pasted into a thread so Claude can find the cause.

import type { LoopSample, PerfProcess } from "@shared/perf";
import type { FrameRecord, InteractionRecord, PerfData } from "./perfMonitor";

export interface Tally {
  name: string;
  count: number;
  totalMs: number;
  maxMs: number;
}

export interface EventTally extends Tally {
  bytes: number;
}

export interface ProcessTally {
  pid: number;
  type: string;
  label: string;
  /** Average and highest CPU over the samples, percent of one core. */
  cpu: number;
  maxCpu: number;
  memoryMb: number;
}

/** A process's event loop delay and CPU over the window, and its heap at the end. */
export interface LoopTally {
  loopP99: number;
  loopMax: number;
  cpu: number;
  heapMb: number;
}

export interface PerfSummary {
  seconds: number;
  frames: { count: number; totalMs: number; blockingMs: number; scriptMs: number; layoutMs: number; worst: FrameRecord[]; scripts: Tally[] };
  interactions: { count: number; worst: InteractionRecord[] };
  renders: Tally[];
  events: EventTally[];
  main: {
    loop: LoopTally;
    /** The backend's process, when it runs in one of its own (in the app, not the sandbox). */
    backend: LoopTally | null;
    roundTripMean: number;
    roundTripMax: number;
    load: number;
    cores: number;
  } | null;
  page: { domNodes: number; heapMb: number | null } | null;
  processes: ProcessTally[];
}

/** Adds `ms` under `name`. */
function tally(map: Map<string, Tally>, name: string, ms: number): void {
  const t = map.get(name) ?? { name, count: 0, totalMs: 0, maxMs: 0 };
  t.count++;
  t.totalMs += ms;
  t.maxMs = Math.max(t.maxMs, ms);
  map.set(name, t);
}

const byTotal = (a: Tally, b: Tally) => b.totalMs - a.totalMs;
const round = (n: number) => Math.round(n * 10) / 10;

export function summarize(data: PerfData, now: number, windowMs: number): PerfSummary {
  const since = now - windowMs;
  const frames = data.frames.filter((f) => f.at >= since);
  const interactions = data.interactions.filter((i) => i.at >= since);
  const samples = data.samples.filter((s) => s.at >= since);

  const scripts = new Map<string, Tally>();
  for (const f of frames) for (const s of f.scripts) tally(scripts, s.source, s.duration);

  const renders = new Map<string, Tally>();
  for (const r of data.renders) if (r.at >= since) tally(renders, `${r.id} (${r.phase})`, r.duration);

  const events = new Map<string, EventTally>();
  for (const e of data.events) {
    if (e.at < since) continue;
    const t = events.get(e.type) ?? { name: e.type, count: 0, totalMs: 0, maxMs: 0, bytes: 0 };
    t.count++;
    t.bytes += e.bytes;
    t.totalMs += e.listenersMs ?? 0;
    t.maxMs = Math.max(t.maxMs, e.listenersMs ?? 0);
    events.set(e.type, t);
  }

  const mains = samples.flatMap((s) => (s.main ? [s.main] : []));
  const last = samples.at(-1);
  const mean = (ns: number[]) => (ns.length ? ns.reduce((a, b) => a + b, 0) / ns.length : 0);

  return {
    seconds: Math.round(windowMs / 1000),
    frames: {
      count: frames.length,
      totalMs: sum(frames, (f) => f.duration),
      blockingMs: sum(frames, (f) => f.blocking),
      scriptMs: sum(frames, (f) => f.script),
      layoutMs: sum(frames, (f) => f.layout),
      worst: [...frames].sort((a, b) => b.duration - a.duration).slice(0, 5),
      scripts: [...scripts.values()].sort(byTotal).slice(0, 10),
    },
    interactions: { count: interactions.length, worst: [...interactions].sort((a, b) => b.duration - a.duration).slice(0, 5) },
    renders: [...renders.values()].sort(byTotal).map((t) => ({ ...t, totalMs: round(t.totalMs), maxMs: round(t.maxMs) })),
    events: [...events.values()].sort((a, b) => b.totalMs - a.totalMs || b.count - a.count).map((t) => ({ ...t, totalMs: round(t.totalMs), maxMs: round(t.maxMs) })),
    main: mains.length
      ? {
          loop: loopTally(mains.map((m) => m.main))!,
          backend: loopTally(mains.flatMap((m) => (m.backend ? [m.backend] : []))),
          roundTripMean: Math.round(mean(samples.map((s) => s.roundTripMs))),
          roundTripMax: Math.max(...samples.map((s) => s.roundTripMs)),
          load: mains.at(-1)!.load,
          cores: mains.at(-1)!.cores,
        }
      : null,
    page: last ? { domNodes: last.domNodes, heapMb: last.heapMb } : null,
    processes: processTallies(mains.flatMap((m) => (m.processes ? [m.processes] : []))),
  };
}

function loopTally(samples: LoopSample[]): LoopTally | null {
  if (!samples.length) return null;
  return {
    loopP99: Math.max(...samples.map((m) => m.eventLoop.p99)),
    loopMax: Math.max(...samples.map((m) => m.eventLoop.max)),
    cpu: Math.round(samples.reduce((a, m) => a + m.cpu, 0) / samples.length),
    heapMb: samples.at(-1)!.heapMb,
  };
}

function sum<T>(list: T[], of: (t: T) => number): number {
  return list.reduce((s, t) => s + of(t), 0);
}

/** Each process's average and peak CPU across the samples, busiest first; its label and memory from the latest. */
export function processTallies(samples: PerfProcess[][]): ProcessTally[] {
  const byPid = new Map<number, { latest: PerfProcess; cpus: number[] }>();
  for (const sample of samples) {
    for (const p of sample) {
      const entry = byPid.get(p.pid) ?? { latest: p, cpus: [] };
      entry.latest = p;
      entry.cpus.push(p.cpu);
      byPid.set(p.pid, entry);
    }
  }
  return [...byPid.values()]
    .map(({ latest, cpus }) => ({
      pid: latest.pid,
      type: latest.type,
      label: latest.label,
      // A process that started partway through counts as idle before it existed.
      cpu: round(cpus.reduce((a, b) => a + b, 0) / samples.length),
      maxCpu: Math.max(...cpus),
      memoryMb: latest.memoryMb,
    }))
    .sort((a, b) => b.cpu - a.cpu);
}

/** A plain-text report of the summary, to paste into a thread. */
export function reportText(s: PerfSummary, data: Pick<PerfData, "timesListeners" | "framesSupported">, context: string): string {
  const lines: string[] = [`nimis performance report: last ${s.seconds} s. ${context}`, ""];
  const ms = (n: number) => `${Math.round(n)} ms`;

  lines.push("## Long frames (50 ms+) in the window's page");
  if (!data.framesSupported) lines.push("Not reported by this browser.");
  else {
    lines.push(`${s.frames.count} frames, ${ms(s.frames.totalMs)} in all (${ms(s.frames.blockingMs)} blocking input): ${ms(s.frames.scriptMs)} script, ${ms(s.frames.layoutMs)} style and layout.`);
    for (const f of s.frames.worst) lines.push(`- ${ms(f.duration)} (script ${ms(f.script)}, layout ${ms(f.layout)}): ${f.scripts.map((x) => `${x.source} ${ms(x.duration)}`).join("; ") || "no script"}`);
    if (s.frames.scripts.length) {
      lines.push("Scripts in long frames, by total time:");
      for (const t of s.frames.scripts) lines.push(`- ${t.name}: ${ms(t.totalMs)} over ${t.count} (max ${ms(t.maxMs)})`);
    }
  }

  lines.push("", "## Slow interactions (40 ms+)");
  lines.push(`${s.interactions.count} slow.`);
  for (const i of s.interactions.worst) lines.push(`- ${i.name} on ${i.target || "?"}: ${ms(i.duration)} (waiting ${ms(i.inputDelay)}, handlers ${ms(i.processing)}, drawing ${ms(i.presentation)})`);

  lines.push("", "## React commits by subtree");
  if (!s.renders.length) lines.push("None recorded.");
  for (const r of s.renders) lines.push(`- ${r.name}: ${r.count} commits, ${ms(r.totalMs)} in all, max ${ms(r.maxMs)}`);

  lines.push("", "## Backend events");
  if (!data.timesListeners) lines.push("(Listener times need the monitor on when the page loads: reload with it on.)");
  for (const e of s.events) {
    const kb = Math.round(e.bytes / 1024);
    lines.push(`- ${e.name}: ${e.count} (${round(e.count / s.seconds)}/s), ${kb} KB${data.timesListeners ? `, listeners ${ms(e.totalMs)} in all, max ${ms(e.maxMs)}` : ""}`);
  }

  lines.push("", "## Main process, backend and machine");
  if (!s.main) lines.push("No samples.");
  else {
    const loop = (name: string, l: LoopTally) =>
      `${name} event loop delay: p99 up to ${ms(l.loopP99)}, max ${ms(l.loopMax)}. CPU ${l.cpu}% of a core. Heap ${l.heapMb} MB.`;
    lines.push(loop("Main", s.main.loop));
    if (s.main.backend) lines.push(loop("Backend", s.main.backend));
    lines.push(`Backend round trip: mean ${ms(s.main.roundTripMean)}, max ${ms(s.main.roundTripMax)}. Load ${s.main.load} on ${s.main.cores} cores.`);
  }
  if (s.page) lines.push(`Page: ${s.page.domNodes} DOM nodes${s.page.heapMb !== null ? `, ${s.page.heapMb} MB heap` : ""}.`);
  if (s.processes.length) {
    lines.push("Processes by average CPU (percent of one core):");
    for (const p of s.processes) lines.push(`- ${p.type} ${p.pid}${p.label ? ` (${p.label})` : ""}: ${p.cpu}% avg, ${p.maxCpu}% max, ${p.memoryMb} MB`);
  }
  return lines.join("\n");
}
