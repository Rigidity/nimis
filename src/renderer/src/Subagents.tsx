// Sub-agents in a thread: their status, totals and controls, the list of them, and the panel that
// shows one's whole chat (beside the thread's chat or in a tab, like the changes and the browser).
// Timeline.tsx renders the chat itself and the card in the timeline.

import { Bot, CheckCircle, ChevronRight, CircleStop, Clock, Square, SquareArrowDown, XCircle } from "lucide-react";
import { type ReactNode, useCallback, useEffect, useState } from "react";
import { useLocked } from "./decisionOwner";
import { useNow } from "./time";
import { StatusBadge } from "@/components/ai-elements/tool";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { PlacementButtons, SidePanel } from "./SidePanel";
import { formatTokens, type Subagent, type SubagentStatus } from "./timelineItems";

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

export function formatElapsed(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  return `${Math.floor(s / 60)}m ${s % 60}s`;
}

/**
 * What kind of sub-agent it is: "Agent", or "Agent · Explore" for a specialized one. Claude Code
 * calls one Claude started without picking a kind "general-purpose", which says nothing; and before
 * the kind is known it's the tool's own name.
 */
export function subagentKind(agent: Subagent): string {
  return agent.type === "general-purpose" || agent.type === "Agent" || agent.type === "Task" ? "Agent" : `Agent · ${agent.type}`;
}

/** What a sub-agent is called: its description, or its kind when it has none. */
export function subagentName(agent: Subagent): string {
  return agent.description || subagentKind(agent);
}

/** Tool calls, elapsed time and tokens, e.g. "4 tool calls · 12s · 6.3k tokens". */
export function SubagentStats({ agent, status, className }: { agent: Subagent; status: SubagentStatus; className?: string }) {
  const running = status === "running";
  const now = useNow(running);
  const parts = [
    `${agent.toolCalls} tool ${agent.toolCalls === 1 ? "call" : "calls"}`,
    formatElapsed((running ? now : agent.lastAt) - agent.startedAt - (agent.idleMs ?? 0)),
    ...(agent.tokens ? [`${formatTokens(agent.tokens)} tokens`] : []),
    ...(agent.background ? ["background"] : []),
  ];
  // Where it wraps, it does so between the totals.
  return <span className={cn("tabular-nums", className)}>{parts.map((p) => p.replaceAll(" ", "\u00a0")).join(" · ")}</span>;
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
  const [acting, setBusy] = useState(false);
  const busy = useLocked() || acting;
  if (status !== "running" || !agent.taskId || agent.codex) return null;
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
                  <span className="shrink-0 font-medium">{subagentKind(agent)}</span>
                  <span className="min-w-0 flex-1 truncate text-muted-foreground">{agent.description}</span>
                </span>
                <span className="flex items-center gap-1 pl-5.5 text-xs text-muted-foreground">
                  <SubagentStats agent={agent} status={status} />
                  {parent && <span className="truncate">· in {subagentName(parent)}</span>}
                </span>
              </button>
            );
          })}
        </div>
      </PopoverContent>
    </Popover>
  );
}

/** The sub-agent each thread has open, kept while the app runs so switching threads doesn't lose it. */
const openAgents = new Map<string, string>();

/** The tool use id of the sub-agent the thread has open, if any. The setter never changes. */
export function useOpenSubagent(threadId: string) {
  const [open, setState] = useState<string | null>(() => openAgents.get(threadId) ?? null);
  const setOpen = useCallback(
    (toolUseId: string | null) => {
      if (toolUseId) openAgents.set(threadId, toolUseId);
      else openAgents.delete(threadId);
      setState(toolUseId);
    },
    [threadId],
  );
  return [open, setOpen] as const;
}

/** Where the timeline puts the open sub-agent's header and chat, in the panel ThreadView lays out. */
export type SubagentPanelTargets = { head: HTMLElement; body: HTMLElement };

/**
 * The panel a sub-agent's chat shows in, beside the thread's chat or in a tab of its own. It's only
 * the frame: the timeline, which knows the sub-agents, renders into `targets` (see SubagentPanelHead).
 */
export function SubagentPanel({
  tab,
  onTargets,
  onPlacement,
  onHide,
}: {
  tab: boolean;
  onTargets: (targets: SubagentPanelTargets | null) => void;
  onPlacement?: (tab: boolean) => void;
  onHide: () => void;
}) {
  const [head, setHead] = useState<HTMLElement | null>(null);
  const [body, setBody] = useState<HTMLElement | null>(null);
  useEffect(() => {
    onTargets(head && body ? { head, body } : null);
    return () => onTargets(null);
  }, [head, body, onTargets]);
  return (
    <SidePanel widthKey="nimis.agentPanelWidth" label="Resize the sub-agent" tab={tab}>
      <div className="flex items-start gap-2 border-b py-1.5 pr-2 pl-3">
        <div ref={setHead} className="min-w-0 flex-1" />
        <span className="flex shrink-0 items-center">
          <PlacementButtons tab={tab} name="sub-agent" onPlacement={onPlacement} onHide={onHide} />
        </span>
      </div>
      <div ref={setBody} className="flex min-h-0 flex-1 flex-col" />
    </SidePanel>
  );
}

/** The top of the sub-agent panel: the sub-agents it runs inside, its name and status, its totals and controls. */
export function SubagentPanelHead({
  threadId,
  agent,
  status,
  chain,
  onOpen,
  onError,
}: {
  threadId: string;
  onError: (err: unknown) => void;
  agent: Subagent;
  status: SubagentStatus;
  /** The sub-agents this one runs inside, outermost first. */
  chain: Subagent[];
  onOpen: (toolUseId: string) => void;
}) {
  return (
    <div className="flex flex-col gap-0.5 pt-0.5">
      {chain.length > 0 && (
        <nav className="flex flex-wrap items-center gap-1 text-xs text-muted-foreground">
          {chain.map((a) => (
            <span key={a.toolUseId} className="flex items-center gap-1">
              <button type="button" className="hover:text-foreground hover:underline" onClick={() => onOpen(a.toolUseId)}>
                {subagentName(a)}
              </button>
              <ChevronRight className="size-3" />
            </span>
          ))}
        </nav>
      )}
      <div className="flex min-h-6 min-w-0 items-center gap-2 text-sm">
        <Bot className="size-4 shrink-0 text-muted-foreground" />
        <span className="shrink-0 font-medium">{subagentKind(agent)}</span>
        <span className="min-w-0 truncate text-muted-foreground" title={agent.description}>
          {agent.description}
        </span>
        <SubagentStatusBadge status={status} />
      </div>
      <div className="flex min-h-7 items-center gap-2 text-xs text-muted-foreground">
        <SubagentStats agent={agent} status={status} className="flex-1" />
        <SubagentControls threadId={threadId} agent={agent} status={status} onError={onError} />
      </div>
    </div>
  );
}
