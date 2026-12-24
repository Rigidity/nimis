// The performance monitor's panel (see perfMonitor.ts): the last minute's worst numbers, a report to
// copy into a thread, and a trace of every process to open in Perfetto. It redraws only when a sample
// comes in, every 2 s, and sits outside the <Profiler>s so it doesn't measure itself.

import { useState, useSyncExternalStore } from "react";
import { Activity, ChevronDown, ChevronUp, Copy, Disc, RotateCcw, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { errorText, showError } from "./errors";
import { perfData, perfMonitorEnabled, perfVersion, resetPerfData, setPerfMonitor, subscribePerf, WINDOW_MS } from "./perfMonitor";
import { reportText, summarize } from "./perfReport";
import { toast } from "sonner";

const TRACE_SECONDS = 10;

/** `context` says what the app was doing, for the report: how many threads were working and so on. */
export function PerfOverlay({ context }: { context: () => string }) {
  const on = useSyncExternalStore(subscribePerf, perfMonitorEnabled);
  if (!on) return null;
  return <PerfPanel context={context} />;
}

function PerfPanel({ context }: { context: () => string }) {
  useSyncExternalStore(subscribePerf, perfVersion);
  const [open, setOpen] = useState(true);
  const [tracing, setTracing] = useState(false);
  const data = perfData();
  const s = summarize(data, Date.now(), WINDOW_MS);
  const where = () => `${window.innerWidth}×${window.innerHeight} at ${window.devicePixelRatio}x, ${navigator.userAgent.includes("Electron") ? "Nimis app" : "browser"}. ${context()}`;

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(reportText(s, data, where()));
      toast.success("Copied the performance report.");
    } catch (err) {
      showError(err);
    }
  };
  const trace = async () => {
    setTracing(true);
    try {
      const path = await window.nimis.recordPerfTrace(TRACE_SECONDS);
      toast.success(`Saved the trace to ${path}. Open it in ui.perfetto.dev.`);
    } catch (err) {
      toast.error(errorText(err));
    } finally {
      setTracing(false);
    }
  };

  const worstInteraction = s.interactions.worst[0];
  const topRender = s.renders[0];
  const topEvent = s.events[0];
  const topProcess = s.processes[0];
  const stat = (label: string, value: string, bad = false) => (
    <div className="flex min-w-0 justify-between gap-3">
      <span className="shrink-0 text-muted-foreground">{label}</span>
      <span className={cn("min-w-0 truncate tabular-nums", bad && "font-medium text-destructive")} title={value}>{value}</span>
    </div>
  );

  return (
    <div className="fixed bottom-3 left-3 z-50 w-80 rounded-lg border bg-popover/95 text-xs text-popover-foreground shadow-lg">
      <div className="flex items-center gap-1 px-2 py-1">
        <Activity className="size-3.5 text-muted-foreground" />
        <span className="flex-1 font-medium">Performance, last {s.seconds} s</span>
        <Button size="icon" variant="ghost" className="size-6" aria-label={open ? "Collapse" : "Expand"} onClick={() => setOpen(!open)}>
          {open ? <ChevronDown /> : <ChevronUp />}
        </Button>
        <Button size="icon" variant="ghost" className="size-6" aria-label="Turn off the performance monitor" onClick={() => setPerfMonitor(false)}>
          <X />
        </Button>
      </div>
      {open && (
        <div className="space-y-0.5 border-t px-2 py-1.5">
          {stat("Long frames", data.framesSupported ? `${s.frames.count}, ${s.frames.totalMs} ms (script ${s.frames.scriptMs}, layout ${s.frames.layoutMs})` : "not reported", s.frames.count > 10)}
          {s.frames.scripts[0] && stat("Top script", `${s.frames.scripts[0].name} ${Math.round(s.frames.scripts[0].totalMs)} ms`)}
          {stat("Slow input", worstInteraction ? `${s.interactions.count}, worst ${worstInteraction.duration} ms ${worstInteraction.name}` : "none", (worstInteraction?.duration ?? 0) > 100)}
          {topRender && stat("Top render", `${topRender.name} ${topRender.count}× ${Math.round(topRender.totalMs)} ms`)}
          {topEvent && stat("Top event", `${topEvent.name} ${topEvent.count}×${data.timesListeners ? ` ${Math.round(topEvent.totalMs)} ms` : ""}`)}
          {s.main && stat("Main loop", `p99 ${s.main.loop.loopP99} ms, max ${s.main.loop.loopMax} ms`, s.main.loop.loopMax > 100)}
          {s.main?.backend && stat("Backend loop", `p99 ${s.main.backend.loopP99} ms, max ${s.main.backend.loopMax} ms`, s.main.backend.loopMax > 100)}
          {s.main && stat("Round trip", `mean ${s.main.roundTripMean} ms, max ${s.main.roundTripMax} ms`, s.main.roundTripMax > 100)}
          {s.main && stat("Computer load", `${s.main.load} on ${s.main.cores} cores`, s.main.load > s.main.cores)}
          {topProcess && stat("Busiest process", `${topProcess.type}${topProcess.label ? ` ${topProcess.label}` : ""} ${topProcess.cpu}%`, topProcess.cpu > 50)}
          {s.page && stat("Page", `${s.page.domNodes} nodes${s.page.heapMb !== null ? `, ${s.page.heapMb} MB` : ""}`)}
          <div className="flex gap-1 pt-1.5">
            <Button size="sm" variant="outline" className="h-6 flex-1 gap-1 px-2 text-xs" onClick={copy}>
              <Copy /> Copy report
            </Button>
            <Button size="sm" variant="outline" className="h-6 flex-1 gap-1 px-2 text-xs" disabled={tracing} onClick={trace}>
              <Disc className={cn(tracing && "text-destructive")} /> {tracing ? "Recording…" : `Trace ${TRACE_SECONDS} s`}
            </Button>
            <Button size="icon" variant="outline" className="size-6" aria-label="Start over" onClick={resetPerfData}>
              <RotateCcw />
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
