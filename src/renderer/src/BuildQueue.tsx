import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { ChevronRight, Ellipsis, GripVertical, Layers } from "lucide-react";
import { MAX_BUILD_SLOTS } from "@shared/types";
import type { DesktopState } from "@shared/desktop";
import type { BuildAction, BuildQueue, BuildRow } from "@shared/buildQueue";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";
import { controlBuildThere, fetchThere, machineName, takesCalls } from "./pairedApi";
import { pairedId } from "./pairedId";
import { errorText } from "./errors";

interface Machine {
  trustId?: string;
  name: string;
  control: boolean;
  queue?: BuildQueue;
  error?: string;
}

const Builds = createContext<{ machines: Machine[]; current: boolean; open: () => void; visit: (id: string, trust?: string) => void; refresh: () => void } | null>(null);
const duration = (since: string | number) => {
  const seconds = Math.max(0, Math.floor((Date.now() - new Date(since).getTime()) / 1000));
  return seconds < 60 ? seconds + "s" : seconds < 3600 ? Math.floor(seconds / 60) + "m" : Math.floor(seconds / 3600) + "h " + Math.floor(seconds / 60) % 60 + "m";
};

export function BuildProvider({ peers, current, onOpen, children, onVisit }: {
  peers: readonly DesktopState[]; current: boolean; onOpen: () => void; children: ReactNode; onVisit: (id: string, trust?: string) => void;
}) {
  const [version, update] = useState(0);
  const [states, set] = useState<Record<string, Pick<Machine, "queue" | "error">>>({});
  const targets = [{ key: "local", name: "This computer", control: true, trustId: undefined as string | undefined },
    ...peers.flatMap(p => p.online && p.directory && p.trustId && takesCalls(p)
      ? [{ key: p.trustId + "/" + p.directory.grant, trustId: p.trustId, name: machineName(p), control: !!p.directory.control }] : [])];
  // Directory refreshes don't restart polling. A replaced grant never inherits the last grant's data.
  const source = JSON.stringify(targets.map(({ key, trustId }) => ({ key, trustId })));
  useEffect(() => {
    let disposed = false;
    const timers: ReturnType<typeof setTimeout>[] = [];
    const poll = async (index: number, key: string, trustId?: string) => {
      let state: Pick<Machine, "queue" | "error">;
      try {
        state = { queue: await (trustId ? fetchThere(pairedId(trustId, "slots"), "buildQueue") : window.nimis.buildQueue()) };
      } catch (e) { state = { error: errorText(e) }; }
      if (disposed) return;
      set(previous => ({ ...previous, [key]: state }));
      timers[index] = setTimeout(() => poll(index, key, trustId), current ? 1500 : 5000);
    };
    const active = JSON.parse(source) as Pick<typeof targets[number], "key" | "trustId">[];
    set(previous => Object.fromEntries(active.filter(({ key }) => previous[key]).map(({ key }) => [key, previous[key]])));
    active.forEach(({ key, trustId }, i) => void poll(i, key, trustId));
    return () => { disposed = true; timers.forEach(clearTimeout); };
  }, [source, current, version]);
  const machines = targets.map(({ key, ...target }) => ({ ...target, ...states[key] }));
  return <Builds.Provider value={{ machines, current, open: onOpen, visit: onVisit, refresh: () => update(v => v + 1) }}>
    {children}
  </Builds.Provider>;
}

export function enabledQueues(machines: Machine[]) {
  return machines.flatMap(m => m.queue?.limit ? [m.queue] : []);
}

export function BuildSlotsRow() {
  const context = useContext(Builds);
  if (!context || !enabledQueues(context.machines).length) return null;
  return <button type="button" aria-current={context.current ? "page" : undefined} onClick={context.open}
    className={cn("flex h-8 w-full items-center gap-2 rounded-md px-2 text-sm font-medium hover:bg-sidebar-accent pointer-coarse:h-10", context.current && "bg-sidebar-accent text-sidebar-accent-foreground")}>
    <Layers className="size-4" /> Build slots
  </button>;
}

export function BuildPosition({ id, computer }: { id: string; computer?: string }) {
  const row = useContext(Builds)?.machines.find(m => computer ? m.name === computer : !m.trustId)?.queue?.waiting.find(w => w.threadId === id);
  return row && <span className="shrink-0 text-xs text-muted-foreground tabular-nums" title={row.reason}>{row.paused ? "Paused" : "Slot"} #{row.position}</span>;
}

export function BuildIndicator() {
  const context = useContext(Builds);
  const queues = enabledQueues(context?.machines ?? []);
  if (!queues.length) return null;
  const waiting = queues.flatMap(q => q.waiting);
  const oldest = Math.min(...waiting.map(w => Date.parse(w.since)));
  return <Button variant="ghost" size="sm" className="no-drag h-7 gap-1.5 px-2 text-xs tabular-nums" onClick={context?.open}
    title="Build slots across computers · visible holders / capacity · queued · oldest wait">
    {context?.machines.some(m => m.trustId) && "Visible"}<Layers className="size-3.5" /><span className="sr-only">Build slots </span>
    {queues.reduce((n, q) => n + q.held.length, 0)}/{queues.reduce((n, q) => n + (q.limit ?? 0), 0)}
    <span className="text-muted-foreground">{waiting.length} queued{waiting.length ? " · " + duration(oldest) : ""}</span>
    {queues.some(q => q.draining) && "Draining"}
  </Button>;
}

export function BuildSlotsPage() {
  const context = useContext(Builds);
  if (!context) return null;
  const machines = context.machines.filter(m => m.error || m.queue?.limit || m.queue?.held.length);
  return <div className="overflow-y-auto pointer-coarse:overscroll-none">
    <div className="mx-auto grid w-full max-w-4xl gap-4 px-6 pt-13 pb-10 text-sm max-md:px-3 max-md:pt-4">
      <h1 className="text-xl font-semibold tracking-tight">Build slots</h1>
      {!machines.length && <p className="text-muted-foreground">Turn on build slots in Settings → Limits and approvals.</p>}
      {machines.map(m => <ComputerQueue key={m.trustId ?? "local"} machine={m} />)}
    </div>
  </div>;
}

function ComputerQueue({ machine: { name, queue, error, trustId, control } }: { machine: Machine }) {
  const { visit, refresh } = useContext(Builds)!;
  const [busy, setBusy] = useState(false);
  const [failure, fail] = useState("");
  const [confirm, ask] = useState<{ slotId: string; label: string; warning: string; change: BuildAction }>();
  const [over, setOver] = useState<string>();
  const [drag, setDrag] = useState<string>();
  const [moved, announce] = useState<string>();
  if (!queue) return <p role="status">{name} · Queue unavailable. {error}</p>;
  const act = async (change: BuildAction) => {
    setBusy(true);
    announce(undefined);
    fail("");
    ask(undefined);
    try {
      if (trustId) await controlBuildThere(trustId, change);
      else await window.nimis.controlBuild(change);
      if (change.action === "move" || change.action === "next") announce(change.slotId);
    } catch (e) { fail(errorText(e)); }
    finally { refresh(); setBusy(false); }
  };
  const row = (r: BuildRow, index: number) => {
    const { slotId, position, commands } = r;
    const state = position ? `#${position}` : commands?.some(c => c.taskId) ? "Running" : commands?.length ? "Command" : "Reserved";
    const summary = [r.paused ? "Paused" : r.resource, r.priority].filter(Boolean).join(" · ");
    const move = (offset: number) => {
      const target = queue.waiting[index + offset];
      return <DropdownMenuItem disabled={!target} onSelect={() => target && act({ action: "move", slotId, target: target.slotId })}>
        {offset < 0 ? "Move up" : "Move down"}
      </DropdownMenuItem>;
    };
    const endDrag = () => { setDrag(undefined); setOver(undefined); };
    return <li key={slotId} className="min-w-0 border-t data-[over=true]:bg-accent" data-over={over === slotId}
      onDragOver={e => {
        if (!drag || !position) return;
        if (drag === slotId) return setOver(undefined);
        e.preventDefault();
        setOver(slotId);
      }}
      onDrop={e => {
        if (drag && position && drag !== slotId && !busy) {
          e.preventDefault();
          void act({ action: "move", slotId: drag, target: slotId });
        }
        endDrag();
      }}>
      <div className="flex items-start gap-1 px-2 py-1.5">
        {position && control && <span draggable={!busy} title="Drag to reorder" className="flex h-9 cursor-grab items-center text-muted-foreground"
          onDragStart={e => {
            setDrag(slotId);
            e.dataTransfer.effectAllowed = "move";
            e.dataTransfer.setData("application/x-nimis-slot", slotId);
          }} onDragEnd={endDrag}><GripVertical className="size-4" /></span>}
        <details className="group min-w-0 flex-1">
          <summary title={r.label} className="flex cursor-pointer list-none items-center gap-1 rounded-sm [&::-webkit-details-marker]:hidden">
            <ChevronRight className="size-3.5 shrink-0 text-muted-foreground group-open:rotate-90" />
            <span className="min-w-0 flex-1">
              <span className="flex items-baseline gap-2 leading-5">
                <span className="shrink-0 text-xs font-medium tabular-nums">{state}</span>
                <span className="truncate font-medium">{r.title}</span>
                <span className="ml-auto shrink-0 text-xs text-muted-foreground tabular-nums">{duration(r.since)}</span>
              </span>
              <span className="flex gap-2 text-xs leading-4 text-muted-foreground">
                <span className="min-w-0 flex-1 truncate">{r.project} · {r.label}</span>
                {summary && <span className="max-w-[45%] truncate">{summary}</span>}
              </span>
            </span>
          </summary>
          <div className="grid min-w-0 gap-1.5 py-2 pl-4 text-xs wrap-anywhere">
            <button className="w-fit text-left font-medium underline" onClick={() => visit(r.threadId, trustId)}>{r.title}</button>
            <span>{r.project} · {r.label}</span>
            {r.resource && <span>Resource · {r.resource}</span>}
            {r.reason && <span>{r.priority} · {r.reason}</span>}
            {commands?.map(c => <div key={c.toolId} className="min-w-0">
              <pre className="max-h-44 overflow-auto rounded bg-muted p-2 whitespace-pre-wrap">{c.command}{c.output && "\n" + c.output}</pre>
              {control && !c.taskId && <span>No task stop available.</span>}
            </div>)}
          </div>
        </details>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="icon-sm" aria-label={`Actions for ${r.title}`} aria-disabled={busy}><Ellipsis /></Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="max-w-72">
            <DropdownMenuItem onSelect={() => visit(r.threadId, trustId)}>Open thread</DropdownMenuItem>
            {control && !busy && <>
              {position && <>
                <DropdownMenuItem onSelect={() => act({ action: "next", slotId })}>Run next</DropdownMenuItem>
                {move(-1)}{move(1)}
                <DropdownMenuItem onSelect={() => act({ action: "pause", slotId, enabled: !r.paused })}>{r.paused ? "Resume" : "Pause"}</DropdownMenuItem>
              </>}
              {queue.limit && <DropdownMenuItem onSelect={() => act({ action: "boost", slotId, enabled: !r.boostedUntil })}>
                {r.boostedUntil ? "End project boost" : "Boost project for 15 min"}
              </DropdownMenuItem>}
              <DropdownMenuSeparator />
              {commands?.map(c => c.taskId && <DropdownMenuItem key={c.toolId} variant="destructive" onSelect={() => ask({
                slotId, label: "Stop command", warning: `Stop ${c.command}?`, change: { action: "stop", slotId, taskId: c.taskId!, toolId: c.toolId },
              })}><span className="truncate">Stop command{commands.length > 1 && " · " + c.command}</span></DropdownMenuItem>)}
              <DropdownMenuItem variant="destructive" onSelect={() => ask(position
                ? { slotId, label: "Withdraw", warning: "Remove this request?", change: { action: "withdraw", slotId } }
                : { slotId, label: "Release slot", warning: "Commands keep running. Another job may use the slot and resource.", change: { action: "release", slotId } })}>
                {position ? "Withdraw" : "Release slot"}
              </DropdownMenuItem>
            </>}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      {control && confirm?.slotId === slotId && <div role="alert" className="flex flex-wrap items-center gap-2 px-3 pb-2 text-xs wrap-anywhere">
        <span className="max-h-24 overflow-auto">{confirm.warning}</span>
        <Button size="sm" variant="destructive" onClick={() => act(confirm.change)}>Confirm {confirm.label.toLowerCase()}</Button>
        <Button size="sm" variant="outline" onClick={() => ask(undefined)}>Cancel</Button>
      </div>}
    </li>;
  };
  return <div className="min-w-0 rounded-xl border">
    <div className="flex flex-wrap items-center gap-2 bg-muted/40 px-3 py-1.5 text-xs">
      <h3 className="mr-auto font-medium">{name} · {queue.held.length}/{queue.limit ?? "off"} visible slots held · {queue.waiting.length} queued</h3>
      {queue.draining && <strong>Draining</strong>}
      {control && queue.limit && <>
        <label>Capacity <select className="rounded-md border bg-background p-1" disabled={busy} value={queue.limit} onChange={e => act({ action: "capacity", limit: Number(e.target.value) })}>
          {Array.from({ length: MAX_BUILD_SLOTS }, (_, i) => <option key={i}>{i + 1}</option>)}
        </select></label>
        <Button size="xs" variant="outline" disabled={busy} onClick={() => act({ action: "drain", enabled: !queue.draining })}>{queue.draining ? "Resume grants" : "Drain"}</Button>
      </>}
      {!control && "View only"}
    </div>
    <span role="status" className="sr-only">{queue.waiting.filter(w => w.slotId === moved).map(w => `${w.title}, position ${w.position}`)}</span>
    {failure && <p role="alert" className="p-3 text-destructive">{failure}</p>}
    {!queue.held.length && !queue.waiting.length && <p className="border-t px-3 py-2 text-muted-foreground">No visible builds running or queued.</p>}
    <ol>{queue.held.map(row)}{queue.waiting.map(row)}</ol>
  </div>;
}
