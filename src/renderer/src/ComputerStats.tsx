import { useEffect, useState } from "react";
import { toast } from "sonner";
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

// A resize remounts the strip. A new window on the same Mac also remembers a dismissal.
let shown: string | null = null;
export function showMemoryWarning(warning: string | null, storage?: Pick<Storage, "getItem" | "setItem">) {
  if (warning === shown) return;
  shown = warning;
  const id = "low-memory";
  if (!warning) return void toast.dismiss(id);
  const key = "nimis.dismissedMemoryWarning";
  try {
    if ((storage ?? localStorage).getItem(key) === warning) return;
  } catch { /* Storage is optional. */ }
  const dismiss = () => {
    try {
      (storage ?? localStorage).setItem(key, warning);
    } catch { /* Still dismissed in this window. */ }
  };
  toast.warning("Your Mac reported low memory", {
    id,
    duration: Infinity,
    description: "Nimis will leave your commands running. Check Memory in Activity Monitor and quit apps you no longer need.",
    cancel: { label: "Dismiss", onClick: dismiss },
    onDismiss: dismiss,
  });
}

export function watchComputerStats(setValues: (values: ReturnType<typeof percentages>) => void, warn: boolean) {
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
      if (warn && sample) showMemoryWarning(sample.memoryWarning);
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

export function ComputerStats({ warn, hidden }: { warn: boolean; hidden?: boolean }) {
  const [values, setValues] = useState(() => percentages(null, null));
  useEffect(() => watchComputerStats(setValues, warn), [warn]);

  if (hidden) return null;
  return (
    <div role="group" aria-label="Desktop usage" className="flex gap-1.5 text-xs text-muted-foreground tabular-nums max-md:tracking-tight max-[390px]:text-[11px] max-md:flex-wrap max-md:py-1 md:gap-2 md:px-1">
      {Object.entries(values).map(([label, value]) => (
        <span key={label} className="whitespace-nowrap">{label} <span className="inline-block min-w-[3ch] text-right font-medium md:w-8">{value}</span></span>
      ))}
    </div>
  );
}
