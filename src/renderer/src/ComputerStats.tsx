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
        if (sample) showMemoryWarning(sample.memoryWarning);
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
