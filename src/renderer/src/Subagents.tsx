// Sub-agents in a thread: their status, totals and controls, the list of them, and the side sheet
// that shows one's whole chat. Timeline.tsx renders the chat itself and the card in the timeline.

import { Bot, CheckCircle, ChevronRight, CircleStop, Clock, Square, SquareArrowDown, XCircle } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { StatusBadge } from "@/components/ai-elements/tool";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import type { Subagent, SubagentStatus } from "./timelineItems";

const SUBAGENT_STATUS: Record<SubagentStatus, { label: string; icon: ReactNode }> = {
  // Pulsed through a span, not the <svg>, so the compositor runs it (see TOOL_STATUS in tool.tsx).
  running: {
    label: "Running",
    icon: (
      <span className="inline-flex animate-pulse text-info">
        <Clock className="size-3.5" />
      </span>
    ),
  },
  completed: { label: "Done", icon: <CheckCircle className="size-3.5 text-success" /> },
  failed: { label: "Failed", icon: <XCircle className="size-3.5 text-destructive" /> },
  stopped: { label: "Stopped", icon: <CircleStop className="size-3.5" /> },
  interrupted: { label: "Interrupted", icon: <CircleStop className="size-3.5" /> },
};

export function SubagentStatusBadge({ status }: { status: SubagentStatus }) {
  return <StatusBadge {...SUBAGENT_STATUS[status]} />;
}

/** The current time, updated every second while `active`. */
function useNow(active: boolean): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active]);
  return now;
}

function formatElapsed(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  return `${Math.floor(s / 60)}m ${s % 60}s`;
}

function formatTokens(n: number): string {
  return n < 1000 ? `${n}` : `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k`;
}

/** "Explore", or the description's sub-agent type when it has none of its own. */
export function subagentName(agent: Subagent): string {
  return agent.description ? `${agent.type} · ${agent.description}` : agent.type;
}

/** Tool calls, elapsed time and tokens, e.g. "4 tool calls · 12s · 6.3k tokens". */
export function SubagentStats({ agent, status, className }: { agent: Subagent; status: SubagentStatus; className?: string }) {
  const running = status === "running";
  const now = useNow(running);
  const parts = [
    `${agent.toolCalls} tool ${agent.toolCalls === 1 ? "call" : "calls"}`,
    formatElapsed((running ? now : agent.lastAt) - agent.startedAt),
    ...(agent.tokens ? [`${formatTokens(agent.tokens)} tokens`] : []),
    ...(agent.background ? ["background"] : []),
  ];
  return <span className={cn("tabular-nums", className)}>{parts.join(" · ")}</span>;
}

/**
 * Stop and Move to background, for a running sub-agent. Stop ends only this sub-agent (and the ones
 * it started); the turn goes on. Moving it to the background lets the turn go on without waiting.
 */
export function SubagentControls({
  threadId,
  agent,
  status,
  onError,
}: {
  threadId: string;
  agent: Subagent;
  status: SubagentStatus;
  onError: (err: unknown) => void;
}) {
  const [busy, setBusy] = useState(false);
  if (status !== "running" || !agent.taskId) return null;
  const taskId = agent.taskId;
  const act = (what: () => Promise<unknown>) => {
    setBusy(true);
    what()
      .catch(onError)
      .finally(() => setBusy(false));
  };
  return (
    <span className="flex shrink-0 items-center gap-1">
      {/* Moving a nested sub-agent isn't something Claude Code documents; only the thread's own. */}
      {!agent.background && agent.parentToolUseId === null && (
        <Tooltip>
          <TooltipTrigger asChild>
            <Button size="xs" variant="ghost" disabled={busy} onClick={() => act(async () => {
                  if (!(await window.nimis.backgroundTask(threadId, agent.toolUseId))) throw new Error("It isn't running in the foreground any more.");
                })}>
              <SquareArrowDown />
              Background
            </Button>
          </TooltipTrigger>
          <TooltipContent>Let Claude carry on while this sub-agent keeps working</TooltipContent>
        </Tooltip>
      )}
      <Tooltip>
        <TooltipTrigger asChild>
          <Button size="xs" variant="ghost" className="text-destructive hover:text-destructive" disabled={busy} onClick={() => act(() => window.nimis.stopTask(threadId, taskId))}>
            <Square />
            Stop
          </Button>
        </TooltipTrigger>
        <TooltipContent>Stop this sub-agent; Claude carries on without its report</TooltipContent>
      </Tooltip>
    </span>
  );
}

/** Running first, then the rest; each group in the order they started. */
function byStatus(agents: Subagent[], statusOf: (a: Subagent) => SubagentStatus): Subagent[] {
  const running = agents.filter((a) => statusOf(a) === "running");
  return [...running, ...agents.filter((a) => statusOf(a) !== "running").reverse()];
}

/** A button over the timeline that lists the thread's sub-agents. */
export function SubagentList({
  agents,
  statusOf,
  parentOf,
  onOpen,
}: {
  agents: Subagent[];
  statusOf: (a: Subagent) => SubagentStatus;
  parentOf: (a: Subagent) => Subagent | undefined;
  onOpen: (toolUseId: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const running = agents.filter((a) => statusOf(a) === "running").length;
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button size="sm" variant="outline" className="h-7 gap-1.5 rounded-full bg-background/90 px-2.5 text-xs shadow-sm backdrop-blur">
          <Bot className="size-3.5" />
          Sub-agents
          <Badge variant="secondary" className="rounded-full px-1.5 py-0 text-[11px] tabular-nums">
            {agents.length}
          </Badge>
          {running > 0 && (
            <span className="flex items-center gap-1 text-info">
              <span className="inline-flex animate-pulse">
                <Clock className="size-3" />
              </span>
              {running} running
            </span>
          )}
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-96 p-1">
        <div className="max-h-96 overflow-y-auto">
          {byStatus(agents, statusOf).map((agent) => {
            const status = statusOf(agent);
            const parent = parentOf(agent);
            return (
              <button
                key={agent.toolUseId}
                type="button"
                className="flex w-full flex-col gap-0.5 rounded-sm px-2 py-1.5 text-left text-sm hover:bg-accent"
                onClick={() => {
                  setOpen(false);
                  onOpen(agent.toolUseId);
                }}
              >
                <span className="flex w-full items-center gap-2">
                  <span title={SUBAGENT_STATUS[status].label}>{SUBAGENT_STATUS[status].icon}</span>
                  <span className="shrink-0 font-medium">{agent.type}</span>
                  <span className="min-w-0 flex-1 truncate text-muted-foreground">{agent.description}</span>
                </span>
                <span className="flex items-center gap-1 pl-5.5 text-xs text-muted-foreground">
                  <SubagentStats agent={agent} status={status} />
                  {parent && <span className="truncate">· in {parent.description || parent.type}</span>}
                </span>
              </button>
            );
          })}
        </div>
      </PopoverContent>
    </Popover>
  );
}

/** A side sheet with one sub-agent's whole chat (`children`), its status, totals and controls. */
export function SubagentSheet({
  threadId,
  agent,
  status,
  chain,
  onOpen,
  onClose,
  onError,
  children,
}: {
  threadId: string;
  onError: (err: unknown) => void;
  agent: Subagent | undefined;
  status: SubagentStatus;
  /** The sub-agents this one runs inside, outermost first. */
  chain: Subagent[];
  onOpen: (toolUseId: string) => void;
  onClose: () => void;
  children: ReactNode;
}) {
  return (
    <Sheet open={!!agent} onOpenChange={(open) => !open && onClose()}>
      {/* Focus stays put rather than landing on (and showing the tooltip of) the first control. */}
      <SheetContent className="w-full gap-0 sm:max-w-2xl" onOpenAutoFocus={(e) => e.preventDefault()}>
        {agent && (
          <>
            <SheetHeader className="gap-1 border-b pr-10">
              {chain.length > 0 && (
                <nav className="flex flex-wrap items-center gap-1 text-xs text-muted-foreground">
                  {chain.map((a) => (
                    <span key={a.toolUseId} className="flex items-center gap-1">
                      <button type="button" className="hover:text-foreground hover:underline" onClick={() => onOpen(a.toolUseId)}>
                        {a.description || a.type}
                      </button>
                      <ChevronRight className="size-3" />
                    </span>
                  ))}
                </nav>
              )}
              <div className="flex min-w-0 items-center gap-2">
                <Bot className="size-4 shrink-0 text-muted-foreground" />
                <SheetTitle className="truncate">{subagentName(agent)}</SheetTitle>
                <SubagentStatusBadge status={status} />
              </div>
              <SheetDescription asChild>
                <div className="flex min-h-7 items-center gap-2 text-xs">
                  <SubagentStats agent={agent} status={status} className="flex-1" />
                  <SubagentControls threadId={threadId} agent={agent} status={status} onError={onError} />
                </div>
              </SheetDescription>
            </SheetHeader>
            {children}
          </>
        )}
      </SheetContent>
    </Sheet>
  );
}

