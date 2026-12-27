import { useEffect, useState } from "react";
import type { NimisApi } from "@shared/types";
import { eventsConnected } from "./httpBridge";

type Sample = Awaited<ReturnType<NimisApi["getComputerStats"]>>;

function used(free: number, total: number) {
  return total > 0 && free >= 0 && free <= total ? `${Math.round(100 * (total - free) / total)}%` : "—";
}

export function percentages(sample: Sample | null, previous: Sample["cpu"]) {
  const { disk, cpu, ram } = sample ?? {};
  return {
    SSD: disk ? used(disk.free, disk.total) : "—",
    CPU: cpu && previous ? used(cpu.idle - previous.idle, cpu.total - previous.total) : "—",
    RAM: ram ? used(ram.free, ram.total) : "—",
  };
}

export function watchComputerStats(setValues: (values: ReturnType<typeof percentages>) => void) {
  let timer: ReturnType<typeof setTimeout>;
  let generation = 0;
  function restart() {
    const current = ++generation;
    clearTimeout(timer);
    setValues(percentages(null, null));
    if (document.hidden || !eventsConnected()) return;
    let previous: Sample["cpu"] = null;
    async function refresh() {
      const sample = await window.nimis.getComputerStats().catch(() => null);
      if (current !== generation) return;
      setValues(percentages(sample, previous));
      previous = sample?.cpu ?? null;
      timer = setTimeout(refresh, 2500);
    }
    timer = setTimeout(refresh, 0);
  }
  restart();
  document.addEventListener("visibilitychange", restart);
  const unsubscribe = window.nimis.onEvent((event) => {
    if (event.type === "events-connected" || event.type === "events-disconnected" || event.type === "resync") restart();
  });
  return () => {
    generation++;
    clearTimeout(timer);
    unsubscribe();
    document.removeEventListener("visibilitychange", restart);
  };
}

export function ComputerStats() {
  const [values, setValues] = useState(() => percentages(null, null));
  useEffect(() => watchComputerStats(setValues), []);

  return (
    <div className="flex gap-2 px-1 text-xs text-muted-foreground tabular-nums max-md:flex-auto max-md:flex-wrap max-md:justify-between max-md:py-1">
      <span className="font-medium md:hidden">Desktop</span>
      {Object.entries(values).map(([label, value]) => (
        <span key={label}>{label} <span className="inline-block w-8 text-right font-medium">{value}</span></span>
      ))}
    </div>
  );
}
