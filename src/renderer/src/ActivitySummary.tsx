import { type ReactNode, useRef, useState } from "react";
import { BellDot } from "lucide-react";
import type { Project, Thread } from "@shared/types";
import { HoverCard, HoverCardContent, HoverCardTrigger } from "@/components/ui/hover-card";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { activity, count } from "./activity";

/** Why a thread needs the user, as a short label in its tone: for the sidebar row and the summary's list. */
export function attentionBadge(thread: Thread): { label: string; className: string } {
  if (thread.status === "awaiting-approval") return { label: "Approval", className: "bg-warning/15 text-warning" };
  if (thread.status === "error") return { label: "Failed", className: "bg-destructive/12 text-destructive" };
  return { label: "Finished", className: "bg-success/15 text-success" };
}

/** What a running thread is doing, in a few words. */
function runningText(thread: Thread, subagents: number): string {
  const doing =
    thread.status === "creating" || thread.status === "setting-up"
      ? "Setting up"
      : thread.status === "awaiting-approval"
        ? "Needs approval"
        : thread.status === "running"
          ? "Working"
          : "In the background";
  return subagents ? `${doing} · ${count(subagents, "subagent")}` : doing;
}

/** One number in the summary, faint at zero so the ones that matter stand out. */
function Stat({ n, noun }: { n: number; noun: string }) {
  return (
    <span className={cn(n === 0 && "text-muted-foreground/60")}>
      <span className={cn("font-medium", n > 0 && "text-foreground")}>{n}</span> {noun}
      {n === 1 ? "" : "s"}
    </span>
  );
}

function ThreadRow({ thread, project, detail, onOpen }: { thread: Thread; project: Project | undefined; detail: ReactNode; onOpen: () => void }) {
  return (
    <button className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left hover:bg-accent" onClick={onOpen}>
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate text-xs font-medium">{thread.title}</span>
        {project && <span className="truncate text-[11px] text-muted-foreground">{project.name}</span>}
      </span>
      {detail}
    </button>
  );
}

/**
 * What's running, in the top bar: how many threads are doing anything, how many of their agents are
 * working on a turn, and how many subagents those are running, with each thread on hover. Next to it,
 * the threads waiting on the user; clicking that opens the one that has waited longest.
 */
export function ActivitySummary(props: {
  threads: Thread[];
  projects: Project[];
  subagents: Readonly<Record<string, number>>;
  onOpen: (threadId: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  if (props.threads.length === 0) return null;
  const a = activity(props.threads, props.subagents);
  const next = a.attention[0];
  const projectOf = (t: Thread) => props.projects.find((p) => p.id === t.projectId);
  const openThread = (id: string) => {
    setOpen(false);
    props.onOpen(id);
  };
  const busy = a.running.length > 0;
  const label = busy
    ? `Running: ${count(a.running.length, "thread")}, ${count(a.agents, "agent")}, ${count(a.subagents, "subagent")}.`
    : "Nothing running.";

  return (
    <div className="no-drag flex items-center gap-1">
      {next && (
        <Tooltip>
          <TooltipTrigger asChild>
            <button
              className="flex h-6 items-center gap-1.5 rounded-md bg-info/15 px-2 text-xs font-medium text-info tabular-nums hover:bg-info/25"
              onClick={() => openThread(next.id)}
            >
              <BellDot className="size-3.5" />
              {a.attention.length} {a.attention.length === 1 ? "needs" : "need"} you
            </button>
          </TooltipTrigger>
          <TooltipContent>Open “{next.title}”</TooltipContent>
        </Tooltip>
      )}
      <HoverCard openDelay={150} closeDelay={100} open={open} onOpenChange={setOpen}>
        <HoverCardTrigger asChild>
          <button
            ref={trigger}
            className="flex h-6 items-center gap-2 rounded-md px-2 text-xs text-muted-foreground tabular-nums hover:bg-accent hover:text-foreground"
            aria-label={label}
            onClick={() => setOpen(true)}
          >
            <span className={cn("size-1.75 shrink-0 rounded-full", busy ? "animate-pulse bg-info ring-3 ring-info/20" : "bg-muted-foreground/40")} />
            {busy ? (
              <span className="flex items-center gap-1.5">
                <Stat n={a.running.length} noun="thread" />
                <span className="text-muted-foreground/50">·</span>
                <Stat n={a.agents} noun="agent" />
                <span className="text-muted-foreground/50">·</span>
                <Stat n={a.subagents} noun="subagent" />
              </span>
            ) : (
              "Nothing running"
            )}
          </button>
        </HoverCardTrigger>
        <HoverCardContent
          align="end"
          className="w-80 p-1.5"
          // A click on the summary isn't a click outside the card, which would close it only to open it again.
          onPointerDownOutside={(e) => {
            if (trigger.current?.contains(e.target as Node)) e.preventDefault();
          }}
        >
          {a.attention.length > 0 && (
            <section className="mb-1">
              <div className="px-2 pt-1.5 pb-1 text-[11px] font-medium text-muted-foreground">Needs you</div>
              {a.attention.map((t) => {
                const badge = attentionBadge(t);
                return (
                  <ThreadRow
                    key={t.id}
                    thread={t}
                    project={projectOf(t)}
                    onOpen={() => openThread(t.id)}
                    detail={<span className={cn("shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium", badge.className)}>{badge.label}</span>}
                  />
                );
              })}
            </section>
          )}
          <section>
            <div className="px-2 pt-1.5 pb-1 text-[11px] font-medium text-muted-foreground">Running</div>
            {a.running.length === 0 && <div className="px-2 pb-1.5 text-xs text-muted-foreground">No thread is doing anything right now.</div>}
            {a.running.map((t) => (
              <ThreadRow
                key={t.id}
                thread={t}
                project={projectOf(t)}
                onOpen={() => openThread(t.id)}
                detail={<span className="shrink-0 text-[11px] text-muted-foreground">{runningText(t, props.subagents[t.id] ?? 0)}</span>}
              />
            ))}
          </section>
          <div className="mx-2 mt-1.5 border-t pt-2 pb-1 text-[11px] text-muted-foreground">
            <b className="font-medium">Threads</b> are running if they're setting up, working or have subagents going. <b className="font-medium">Agents</b> are
            their Claude Code sessions working on a turn, and <b className="font-medium">subagents</b> the agents those started. A thread waiting for your
            approval is under Needs you instead.
          </div>
        </HoverCardContent>
      </HoverCard>
    </div>
  );
}
