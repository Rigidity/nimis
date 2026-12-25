import { ChevronRight, Monitor } from "lucide-react";
import { type RefObject, useCallback, useId, useRef, useState } from "react";
import type { ComputerStats, DesktopState } from "@shared/desktop";
import type { Thread } from "@shared/types";
import { cn } from "@/lib/utils";
import { fileSize } from "../attachmentFiles";
import { percent, type Reading, useComputerStats } from "../computerStats";
import { Card } from "./parts";

type Computer = {
  id: string;
  name: string;
  remote?: DesktopState;
  threads?: readonly Thread[];
  failed?: boolean;
  open: (id: string) => void;
};

export function Computers({ computers }: { computers: Computer[] }) {
  return (
    <section aria-label="Computers">
      <Card>
        {computers.map(computer => <ComputerRow key={computer.id} computer={computer} />)}
      </Card>
    </section>
  );
}

function ComputerRow({ computer }: { computer: Computer }) {
  const [expanded, set] = useState(false);
  const reading = useComputerStats(computer.remote, expanded, computer.failed);
  return <ComputerDisplay computer={computer} reading={reading} expanded={expanded} toggle={() => set(!expanded)} />;
}

export function ComputerDisplay({ computer, reading: { stats, status }, expanded, toggle }: {
  computer: Computer; reading: Reading; expanded: boolean; toggle: () => void;
}) {
  const panel = useId();
  const disclosure = useRef<HTMLButtonElement>(null);
  const { name, threads, open } = computer;
  const { cpu, ram, disk, details } = stats ?? {};
  return (
    <div className="@container">
      <button ref={disclosure} type="button" className="flex min-h-11 w-full items-center gap-2 px-3 py-2 text-left hover:bg-muted/50"
        aria-label={stats ? undefined : name + " · " + status} aria-expanded={expanded} aria-controls={expanded ? panel : undefined} onClick={toggle}>
        <Monitor aria-hidden className="size-4 shrink-0 text-muted-foreground" />
        <span className="flex min-w-0 flex-1 flex-wrap items-center justify-between gap-x-3 gap-y-1">
          <span className="truncate text-sm font-medium" title={name}>{name}</span>
          <span className="flex flex-wrap gap-x-3 text-xs text-muted-foreground tabular-nums">
            {stats ? <>
              <span>CPU <strong className="font-medium text-foreground">{percent(cpu ?? null)}</strong></span>
              <span>RAM <strong className="font-medium text-foreground">{percent(ram ? 100 * ram.used / ram.total : null)}</strong></span>
              <span>Disk <strong className="font-medium text-foreground">{disk ? fileSize(disk.free) + " free" : "—"}</strong></span>
            </> : status}
          </span>
        </span>
        <ChevronRight aria-hidden className={cn("size-3.5 shrink-0 text-muted-foreground", expanded && "rotate-90")} />
      </button>
      {expanded && (
        <div id={panel} className="space-y-3 border-t bg-muted/20 px-3 py-3 text-xs">
          {stats ? <>
            <div className="grid gap-2 tabular-nums @[30rem]:grid-cols-2">
              <p>CPU · {cpu == null ? "Unavailable" : percent(cpu) + " used"}</p>
              <p>RAM · {ram ? fileSize(ram.used) + " used of " + fileSize(ram.total) : "Unavailable"}</p>
              <p>Worktree drive · {disk ? fileSize(disk.free) + " free of " + fileSize(disk.total) : "Unavailable"}</p>
              <p>Disk activity · {details?.io ? fileSize(Math.round(details.io.read)) + "/s read · " + fileSize(Math.round(details.io.write)) + "/s written" : "Unavailable"}</p>
            </div>
            <p className="text-muted-foreground">CPU, RAM and disk activity cover the whole computer. Rates need two readings.</p>
            {details ? <ThreadLoad disclosure={disclosure} details={details} threads={threads} open={open} /> : "Loading details…"}
          </> : <p>{status === "Offline" ? "Reconnect this computer to see its readings." : status === "Loading…" ? "Loading details…" : "No current readings for this computer."}</p>}
        </div>
      )}
    </div>
  );
}

function ThreadLoad({ details, threads, open, disclosure }: {
  disclosure: RefObject<HTMLButtonElement | null>;
  details: NonNullable<ComputerStats["details"]>; threads?: readonly Thread[]; open: (id: string) => void;
}) {
  // A refresh can remove the focused button before the user tabs away. React detaches its ref before removing it.
  const keepFocus = useCallback((button: HTMLButtonElement | null) => {
    if (button) return () => {
      if (document.activeElement === button) disclosure.current?.focus({ preventScroll: true });
    };
  }, [disclosure]);
  if (!threads) return <p>Thread list unavailable</p>;
  const titles = new Map(threads.map(t => [t.id, t.title]));
  const busy = details.busiest?.filter(t => titles.has(t.id));
  const waiting = details.waiting.filter(id => titles.has(id));
  const updating = busy?.length !== details.busiest?.length;
  const link = (id: string, load?: string) => (
    <button key={id} ref={keepFocus} type="button" onClick={() => open(id)}
      className="flex min-h-8 w-full flex-wrap items-center justify-between gap-x-2 rounded-sm px-1 py-1 text-left hover:bg-muted pointer-coarse:min-h-11">
      <span className="min-w-0 truncate text-sm">{titles.get(id) || "Untitled thread"}</span>
      {load && <span className="text-muted-foreground tabular-nums">{load}</span>}
    </button>
  );
  return (
    <>
      <div>
        <h3 className="font-medium">Busiest visible threads</h3>
        {busy?.length ? <>
          <p className="mt-1 text-muted-foreground">Estimates for tracked processes. RAM can include shared memory.</p>
          {busy.map(t => link(t.id, "CPU " + percent(t.cpu) + " · RAM " + fileSize(t.ram)))}
        </> : <p className="mt-1 text-muted-foreground">{!busy ? "Process readings unavailable." : updating ? "Updating thread list…" : "No tracked processes in visible threads."}</p>}
      </div>
      <div>
        <h3 className="font-medium">Waiting for a build slot · {waiting.length === details.waiting.length ? waiting.length : "Updating…"}</h3>
        {waiting.map(id => link(id))}
      </div>
    </>
  );
}
