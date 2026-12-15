import { type ReactNode, useState } from "react";
import { BellDot } from "lucide-react";
import type { Project, TaskCounts, Thread } from "@shared/types";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { activity, count, plural, tasksText } from "./activity";
import { AttentionBadge, STATUS, TONE } from "./status";
import { TopBarHoverCard } from "./TopBarHoverCard";

/** What a running thread is doing, in a few words. */
function runningText(thread: Thread, tasks: TaskCounts | undefined): string {
  // Idle or waiting for an approval, it's only running for its subagents and background tasks.
  const doing = thread.status === "idle" || thread.status === "awaiting-approval" ? "In the background" : STATUS[thread.status].label;
  const what = tasksText(tasks, "subagent");
  return what ? `${doing} · ${what}` : doing;
}

/** One number in the summary, faint at zero so the ones that matter stand out. */
function Stat({ n, noun }: { n: number; noun: string }) {
  return (
    <span className={cn(n === 0 && "text-muted-foreground/60")}>
      <span className={cn("font-medium", n > 0 && "text-foreground")}>{n}</span> {plural(n, noun)}
    </span>
  );
}

function ThreadRow(props: { thread: Thread; project: Project | undefined; detail: ReactNode; onOpen: () => void; headline?: string | null }) {
  const { thread, project, detail, onOpen, headline } = props;
  return (
    <button className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left hover:bg-accent" onClick={onOpen}>
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate text-xs font-medium">{thread.title}</span>
        {project && <span className="truncate text-[11px] text-muted-foreground">{project.name}</span>}
        {headline && <span className="line-clamp-2 text-[11px] text-foreground/80">{headline}</span>}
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
  /** What each thread's session is running, by thread id. */
  tasks: Readonly<Record<string, TaskCounts>>;
  /** The thread in front of the user, which doesn't wait on them. */
  isSeen: (t: Thread) => boolean;
  onOpen: (threadId: string) => void;
}) {
  const [open, setOpen] = useState(false);
  if (props.threads.length === 0) return null;
  const a = activity(props.threads, props.tasks, props.isSeen);
  const next = a.attention[0];
  const projectsById = new Map(props.projects.map((p) => [p.id, p]));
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
              className={cn("flex h-6 items-center gap-1.5 rounded-md px-2 text-xs font-medium tabular-nums hover:opacity-80", TONE.info.badge)}
              onClick={() => openThread(next.id)}
            >
              <BellDot className="size-3.5" />
              {a.attention.length} {a.attention.length === 1 ? "needs" : "need"} you
            </button>
          </TooltipTrigger>
          <TooltipContent>Open “{next.title}”</TooltipContent>
        </Tooltip>
      )}
      <TopBarHoverCard
        label={label}
        open={open}
        onOpenChange={setOpen}
        contentClassName="w-80 p-1.5"
        // On a phone, where the top bar has no room for the words, it's only there while something runs
        // (or its card is open, which would otherwise lose its anchor when the last thread finishes).
        triggerClassName={cn(!busy && !open && "max-md:hidden")}
        trigger={
          <>
            <span className={cn("size-1.75 shrink-0 rounded-full", busy ? "animate-pulse bg-info ring-3 ring-info/20" : "bg-muted-foreground/40")} />
            {busy && <span className="md:hidden">{a.running.length} running</span>}
            {busy ? (
              <span className="flex items-center gap-1.5 max-md:hidden">
                <Stat n={a.running.length} noun="thread" />
                <span className="text-muted-foreground/50">·</span>
                <Stat n={a.agents} noun="agent" />
                <span className="text-muted-foreground/50">·</span>
                <Stat n={a.subagents} noun="subagent" />
              </span>
            ) : (
              <span className="max-md:hidden">Nothing running</span>
            )}
          </>
        }
      >
        {a.attention.length > 0 && (
          <section className="mb-1">
            <div className="px-2 pt-1.5 pb-1 text-[11px] font-medium text-muted-foreground">Needs you</div>
            {a.attention.map((t) => (
              <ThreadRow
                key={t.id}
                thread={t}
                project={projectsById.get(t.projectId)}
                onOpen={() => openThread(t.id)}
                detail={<AttentionBadge thread={t} />}
                // What it said as it finished; one waiting for an approval or that failed is about that, not its last reply.
                headline={t.status === "idle" ? t.headline?.text : null}
              />
            ))}
          </section>
        )}
        <section>
          <div className="px-2 pt-1.5 pb-1 text-[11px] font-medium text-muted-foreground">Running</div>
          {a.running.length === 0 && <div className="px-2 pb-1.5 text-xs text-muted-foreground">No thread is doing anything right now.</div>}
          {a.running.map((t) => (
            <ThreadRow
              key={t.id}
              thread={t}
              project={projectsById.get(t.projectId)}
              onOpen={() => openThread(t.id)}
              detail={<span className="shrink-0 text-[11px] text-muted-foreground">{runningText(t, props.tasks[t.id])}</span>}
            />
          ))}
        </section>
        <div className="mx-2 mt-1.5 border-t pt-2 pb-1 text-[11px] text-muted-foreground">
          <b className="font-medium">Threads</b> are running if they're setting up, working or have subagents or background tasks going. <b className="font-medium">Agents</b> are
          their Claude Code sessions working on a turn, and <b className="font-medium">subagents</b> the agents those started. A thread waiting for your
          approval is under Needs you instead.
        </div>
      </TopBarHoverCard>
    </div>
  );
}
