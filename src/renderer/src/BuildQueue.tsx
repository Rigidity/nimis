import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { ArrowDown, ArrowUp, GripVertical, Layers } from "lucide-react";
import { MAX_BUILD_SLOTS } from "@shared/types";
import type { DesktopState } from "@shared/desktop";
import type { BuildAction, BuildQueue, BuildRow } from "@shared/buildQueue";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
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

const Builds = createContext<{ machines: Machine[]; open: () => void; visit: (id: string, trust?: string) => void; refresh: () => void } | null>(null);
const duration = (since: string | number) => {
  const seconds = Math.max(0, Math.floor((Date.now() - new Date(since).getTime()) / 1000));
  return seconds < 60 ? seconds + "s" : seconds < 3600 ? Math.floor(seconds / 60) + "m" : Math.floor(seconds / 3600) + "h " + Math.floor(seconds / 60) % 60 + "m";
};

export function BuildProvider({ peers, children, onVisit }: {
  peers: readonly DesktopState[]; children: ReactNode; onVisit: (id: string, trust?: string) => void;
}) {
  const [open, show] = useState(false);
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
      timers[index] = setTimeout(() => poll(index, key, trustId), open ? 1500 : 5000);
    };
    const active = JSON.parse(source) as typeof targets;
    set(previous => Object.fromEntries(active.filter(({ key }) => previous[key]).map(({ key }) => [key, previous[key]])));
    active.forEach(({ key, trustId }, i) => void poll(i, key, trustId));
    return () => { disposed = true; timers.forEach(clearTimeout); };
  }, [source, open, version]);
  const machines = targets.map(({ key, ...target }) => ({ ...target, ...states[key] }));
  const visit = (id: string, trust?: string) => { show(false); onVisit(id, trust); };
  return <Builds.Provider value={{ machines, open: () => show(true), visit, refresh: () => update(v => v + 1) }}>
    {children}
    <Dialog open={open} onOpenChange={show}>
      <DialogContent className="max-h-[85dvh] overflow-y-auto p-4 sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>Build slots</DialogTitle>
          <DialogDescription>Each computer grants the next eligible request when capacity and memory allow.</DialogDescription>
        </DialogHeader>
        <BuildPanel />
      </DialogContent>
    </Dialog>
  </Builds.Provider>;
}

export function BuildPosition({ id, computer }: { id: string; computer?: string }) {
  const row = useContext(Builds)?.machines.find(m => computer ? m.name === computer : !m.trustId)?.queue?.waiting.find(w => w.threadId === id);
  return row && <span className="shrink-0 text-xs text-muted-foreground tabular-nums" title={row.reason}>{row.paused ? "Paused" : "Slot"} #{row.position}</span>;
}

export function BuildIndicator() {
  const context = useContext(Builds);
  const queues = context?.machines.flatMap(m => m.queue && (m.queue.limit || m.queue.held.length) ? [m.queue] : []) ?? [];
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

export function BuildPanel({ dashboard = false }: { dashboard?: boolean }) {
  const context = useContext(Builds);
  if (!context) return null;
  const machines = context.machines.filter(m => m.error || m.queue?.limit || m.queue?.held.length);
  if (!machines.length) return null;
  return <section className="grid min-w-0 gap-3 text-sm">
    {dashboard && <h2 className="font-semibold">Build slots</h2>}
    {machines.map(m => <ComputerQueue key={m.trustId ?? "local"} machine={m} />)}
  </section>;
}

function ComputerQueue({ machine: { name, queue, error, trustId, control } }: { machine: Machine }) {
  const { visit, refresh } = useContext(Builds)!;
  const [busy, setBusy] = useState(false);
  const [failure, fail] = useState("");
  const [confirm, ask] = useState<string>();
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
  const action = (label: string, change: BuildAction, warning?: string) => {
    const key = JSON.stringify(change);
    return confirm === key ? <span className="flex flex-wrap items-center gap-2">
      {warning}<Button size="sm" variant="destructive" onClick={() => act(change)}>Confirm {label.toLowerCase()}</Button>
      <Button size="sm" variant="outline" onClick={() => ask(undefined)}>Cancel</Button>
    </span> : <Button size="sm" variant="outline" disabled={busy} onClick={() => warning ? ask(key) : act(change)}>{label}</Button>;
  };
  const row = (r: BuildRow, index: number) => {
    const { slotId, position, commands } = r;
    const move = (offset: number) => {
      const target = queue.waiting[index + offset];
      return <Button size="sm" variant="outline" aria-label={`Move ${r.title} ${offset < 0 ? "up" : "down"}`} aria-disabled={!target || busy}
        onClick={() => target && !busy && act({ action: "move", slotId, target: target.slotId })}>{offset < 0 ? <ArrowUp /> : <ArrowDown />}</Button>;
    };
    return <li key={slotId} className="grid min-w-0 gap-1.5 border-t p-3 wrap-anywhere"
      onDragOver={e => { if (drag && position) e.preventDefault(); }}
      onDrop={e => { if (drag && position && drag !== slotId) { e.preventDefault(); void act({ action: "move", slotId: drag, target: slotId }); } setDrag(undefined); }}>
      <div className="flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
        {position && control && <span draggable={!busy} className="cursor-grab" onDragStart={e => { setDrag(slotId); e.dataTransfer.setData("application/x-nimis-slot", slotId); }} onDragEnd={() => setDrag(undefined)}><GripVertical className="size-4" /></span>}
        <strong className="text-foreground">{position ? "#" + position : commands?.some(c => c.taskId) ? "Running" : commands?.length ? "Command" : "Reserved"}</strong>
        {r.project} · {duration(r.since)} {position ? "waiting" : "held"} {r.resource && " · " + r.resource}
        {r.priority && <span className="ml-auto">{r.priority}</span>}
      </div>
      <button className="w-fit text-left font-medium hover:underline" onClick={() => visit(r.threadId, trustId)}>{r.title}</button>
      <div>{r.label}</div>
      {r.reason && <div className="text-xs text-muted-foreground">{r.reason}</div>}
      {commands?.map(c => <details key={c.toolId}>
        <summary className="cursor-pointer text-xs">Command{c.output && " and recent output"}</summary>
        <pre className="my-2 max-h-44 overflow-auto rounded bg-muted p-2 text-xs whitespace-pre-wrap">{c.command}{c.output && "\n" + c.output}</pre>
        {control && (c.taskId ? action("Stop command", { action: "stop", taskId: c.taskId, toolId: c.toolId, slotId }, "Stop this command?") : "No task stop available.")}
      </details>)}
      {control && <div className="flex flex-wrap items-center gap-1.5 pt-1">
        {position ? <>
          {move(-1)}{move(1)}
          {action("Run next", { action: "next", slotId })}
          {action(r.paused ? "Resume" : "Pause", { action: "pause", slotId, enabled: !r.paused })}
          {action("Withdraw", { action: "withdraw", slotId }, "Remove this request?")}
        </> : action("Release slot", { action: "release", slotId }, "Commands keep running. Another job may use the slot and resource.")}
        {queue.limit && action(r.boostedUntil ? "End project boost" : "Boost project 15m", { action: "boost", slotId, enabled: !r.boostedUntil })}
      </div>}
    </li>;
  };
  return <div className="min-w-0 rounded-xl border">
    <div className="flex flex-wrap items-center gap-2 bg-muted/40 p-3">
      <h3 className="mr-auto font-medium">{name} · {queue.held.length}/{queue.limit ?? "off"} visible slots held · {queue.waiting.length} queued</h3>
      {queue.draining && <strong>Draining</strong>}
      {control && queue.limit && <>
        <label>Capacity <select className="rounded-md border bg-background p-1" disabled={busy} value={queue.limit} onChange={e => act({ action: "capacity", limit: Number(e.target.value) })}>
          {Array.from({ length: MAX_BUILD_SLOTS }, (_, i) => <option key={i}>{i + 1}</option>)}
        </select></label>
        {action(queue.draining ? "Resume grants" : "Drain", { action: "drain", enabled: !queue.draining })}
      </>}
      {!control && "View only"}
    </div>
    <span role="status" className="sr-only">{queue.waiting.filter(w => w.slotId === moved).map(w => `${w.title}, position ${w.position}`)}</span>
    {failure && <p role="alert" className="p-3 text-destructive">{failure}</p>}
    <ol>{queue.held.map(row)}{queue.waiting.map(row)}</ol>
  </div>;
}
