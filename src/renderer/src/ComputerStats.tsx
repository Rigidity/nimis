import { useEffect, useState } from "react";
import { toast } from "sonner";
import type { NimisApi } from "@shared/types";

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

// Shared across the narrow and wide layouts. Dismissing a warning silences it until recovery.
let warned = false;
export function showMemoryWarning(low: boolean | null) {
  if (low === null || low === warned) return;
  warned = low;
  const id = "low-memory";
  if (!low) return void toast.dismiss(id);
  toast.warning("Your Mac is low on memory", {
    id,
    duration: Infinity,
    description: "Nimis will leave your commands running. Check Memory in Activity Monitor and quit apps you no longer need.",
    cancel: { label: "Dismiss", onClick: () => toast.dismiss(id) },
  });
}

export function ComputerStats({ narrow }: { narrow: boolean }) {
  const [values, setValues] = useState(() => percentages(null, null));
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    let generation = 0;
    function restart() {
      const current = ++generation;
      clearTimeout(timer);
      setValues(percentages(null, null));
      if (document.hidden) return;
      let previous: Sample["cpu"] = null;
      async function refresh() {
        const sample = await window.nimis.getComputerStats().catch(() => null);
        if (current !== generation) return;
        showMemoryWarning(sample?.lowMemory ?? null);
        setValues(percentages(sample, previous));
        previous = sample?.cpu ?? null;
        timer = setTimeout(refresh, 2500);
      }
      timer = setTimeout(refresh, 0);
    }
    restart();
    document.addEventListener("visibilitychange", restart);
    return () => {
      generation++;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", restart);
    };
  }, []);

  if (narrow) return null;
  return (
    <div className="flex gap-2 px-1 text-xs text-muted-foreground tabular-nums">
      {Object.entries(values).map(([label, value]) => (
        <span key={label}>{label} <span className="inline-block w-8 text-right font-medium">{value}</span></span>
      ))}
    </div>
  );
}
