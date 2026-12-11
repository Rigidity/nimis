import { AlertCircle, Bot, CircleStop, FilePen, FileText, FolderGit2, Globe, ListTodo, RotateCcw, Search, ShieldAlert, SquareTerminal, type LucideIcon } from "lucide-react";
import { type ReactNode, useMemo, useState } from "react";
import { type ApprovalRequest, BROWSER_TOOL_PREFIX, type StoredEvent } from "@shared/types";
import { Conversation, ConversationContent, ConversationScrollButton } from "@/components/ai-elements/conversation";
import { Message, MessageContent, MessageResponse } from "@/components/ai-elements/message";
import { Shimmer } from "@/components/ai-elements/shimmer";
import { Tool, ToolContent, ToolHeader, ToolInput, ToolOutput, type ToolState } from "@/components/ai-elements/tool";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Separator } from "@/components/ui/separator";
import { cn } from "@/lib/utils";
import { AutoSettledRow, LinkedRow, RESPONSE_COMPONENTS, TextWithLinks } from "./Links";
import { useLiveTasks } from "./state";
import { OpenSubagentButton, SubagentControls, SubagentList, SubagentSheet, SubagentStats, SubagentStatusBadge, subagentName } from "./Subagents";
import {
  agentChain,
  buildTimeline,
  currentTurnStart,
  isAgentTool,
  type Item,
  type Subagent,
  type SubagentStatus,
  subagentStatus,
  type Timeline as TimelineData,
  type ToolItem,
  toolCallState,
  turnSpend,
} from "./timelineItems";

const TOOL_ICONS: Record<string, LucideIcon> = {
  Bash: SquareTerminal,
  Read: FileText,
  Edit: FilePen,
  MultiEdit: FilePen,
  Write: FilePen,
  NotebookEdit: FilePen,
  Grep: Search,
  Glob: Search,
  WebFetch: Globe,
  WebSearch: Globe,
  TodoWrite: ListTodo,
  Task: Bot,
  Agent: Bot,
};

function toolLabel(name: string): string {
  // nimis's own browser tools: "Browser · click".
  if (name.startsWith(BROWSER_TOOL_PREFIX)) return `Browser · ${name.slice(BROWSER_TOOL_PREFIX.length).replaceAll("_", " ")}`;
  if (name.startsWith("mcp__")) return name.split("__").slice(1).join(" · ");
  return name;
}

function toolIcon(name: string): LucideIcon | undefined {
  return name.startsWith(BROWSER_TOOL_PREFIX) ? Globe : TOOL_ICONS[name];
}

/** One-line summary of a tool call's input, e.g. the command for Bash or the path for Edit. */
function toolSummary(input: unknown): string {
  const i = (input ?? {}) as Record<string, unknown>;
  const pick = i.command ?? i.file_path ?? i.path ?? i.pattern ?? i.url ?? i.query ?? i.description ?? i.prompt ?? browserSummary(i);
  return typeof pick === "string" ? pick.split("\n")[0] : "";
}

/** What a browser tool call acts on: the element, the text typed, the key or the script. */
function browserSummary(i: Record<string, unknown>): string | undefined {
  const target = i.ref ?? i.selector ?? (typeof i.x === "number" ? `(${i.x}, ${i.y})` : undefined);
  const parts = [i.action, i.text !== undefined ? JSON.stringify(i.text) : undefined, i.key, i.expression, target].filter((p) => typeof p === "string");
  return parts.length ? parts.join(" → ") : undefined;
}

function bashCommand(name: string, input: unknown): string | undefined {
  const command = (input as Record<string, unknown> | undefined)?.command;
  return name === "Bash" && typeof command === "string" ? command : undefined;
}

/** Allow/Deny controls for a pending tool call. `who` makes the call: Claude, or one of its sub-agents. */
function Approval({ request, who = "Claude" }: { request: ApprovalRequest; who?: string }) {
  const [reason, setReason] = useState("");
  return (
    <div className="flex flex-col gap-2 border-t border-warning/30 bg-warning/10 px-3 py-2.5">
      <div className="flex items-center gap-2 text-sm font-medium">
        <ShieldAlert className="size-4 text-warning" />
        {who} wants to use {toolLabel(request.toolName)}
      </div>
      {request.reason && <div className="-mt-1 text-xs text-muted-foreground">{request.reason}</div>}
      <div className="flex items-center gap-2">
        <Input className="h-8 flex-1 bg-background" placeholder="Reason for denying (optional)" value={reason} onChange={(e) => setReason(e.target.value)} />
        <Button size="sm" variant="outline" className="text-destructive" onClick={() => window.nimis.resolveApproval(request.id, false, reason || undefined)}>
          Deny
        </Button>
        <Button size="sm" onClick={() => window.nimis.resolveApproval(request.id, true)}>
          Allow
        </Button>
      </div>
    </div>
  );
}

function ToolCall({ item, approval, live }: { item: ToolItem; approval?: ApprovalRequest; live: boolean }) {
  const state = toolCallState(item, !!approval, live);
  const command = bashCommand(item.name, item.input);
  return (
    // Open while waiting for approval so the full input is visible before deciding.
    <Tool defaultOpen={!!approval} className="rounded-none border-0 not-first:border-t">
      <ToolHeader title={toolLabel(item.name)} summary={toolSummary(item.input)} state={state} icon={toolIcon(item.name)} />
      <ToolContent>
        <ToolInput input={item.input} code={command} language="bash" />
        <ToolOutput output={item.result && !item.result.isError ? item.result.text.slice(0, 20000) || "(no output)" : undefined} errorText={item.result?.isError ? item.result.text : undefined} />
        {!item.result && <div className="h-3" />}
      </ToolContent>
      {approval && <Approval request={approval} />}
    </Tool>
  );
}

function SetupCard({ lines, failed, active }: { lines: { stream: string; text: string }[]; failed: boolean; active: boolean }) {
  const [open, setOpen] = useState<boolean | null>(null);
  const lastInfo = lines.findLast((l) => l.stream === "info")?.text ?? "";
  const state: ToolState = active ? "input-available" : failed ? "output-error" : "output-available";
  const title = active ? "Setting up worktree" : failed ? "Worktree setup failed" : "Worktree ready";
  return (
    <Tool open={open ?? (active || failed)} onOpenChange={setOpen}>
      <ToolHeader title={title} summary={lastInfo} state={state} icon={FolderGit2} />
      <ToolContent className="p-3">
        <pre className="max-h-80 overflow-auto rounded-md border bg-muted/40 px-3 py-2 font-mono text-xs leading-relaxed whitespace-pre-wrap break-words">
          {lines.map((l, i) => (
            <span key={i} className={l.stream === "info" ? "text-info" : l.stream === "stderr" ? "text-warning" : "text-muted-foreground"}>
              {l.stream === "info" ? `› ${l.text}\n` : l.text}
            </span>
          ))}
        </pre>
      </ToolContent>
    </Tool>
  );
}

const SHARE_EXPLAINED =
  "Estimated from what this turn cost at API prices and how your plan usage has risen with cost in earlier turns. Usage from outside nimis can throw it off.";

function formatDuration(ms: number): string {
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(1)}s`;
  return `${Math.floor(s / 60)}m ${Math.round(s % 60)}s`;
}

export function Timeline({
  threadId,
  events,
  partial,
  approvals,
  running,
  settingUp,
}: {
  threadId: string;
  events: StoredEvent[];
  /** Text Claude is streaming right now. */
  partial: string | null;
  approvals: ApprovalRequest[];
  running: boolean;
  settingUp: boolean;
}) {
  const liveTasks = useLiveTasks(threadId);
  const [openAgent, setOpenAgent] = useState<string | null>(null);
  // Derived once per change of events or approvals, not on every streamed chunk.
  const { timeline, lastSetupKey, shownToolIds, turnStart, turnStartSeq } = useMemo(() => {
    const timeline = buildTimeline(events);
    const turnStart = currentTurnStart(timeline.items);
    return {
      timeline,
      lastSetupKey: timeline.items.findLast((i) => i.kind === "setup")?.key,
      shownToolIds: new Set(timeline.items.flatMap((i) => (i.kind === "tools" ? i.tools.map((t) => t.id) : []))),
      turnStart,
      turnStartSeq: turnStart < 0 ? -1 : Number.parseInt(timeline.items[turnStart].key, 10),
    };
  }, [events]);

  const ctx = useMemo((): Ctx => {
    const byTask = new Map([...timeline.agents.values()].flatMap((a) => (a.taskId ? [[a.taskId, a] as const] : [])));
    /** The sub-agents an approval's tool call runs inside, outermost first. */
    const chainOf = (a: ApprovalRequest): Subagent[] => {
      const chain = agentChain(timeline, a.toolUseId);
      if (chain.length || !a.agentId) return chain;
      // Its tool call hasn't arrived yet; the sub-agent that asked is known by its task id.
      const agent = byTask.get(a.agentId);
      return agent ? [...agentChain(timeline, agent.toolUseId), agent] : [];
    };
    const chains = new Map(approvals.map((a) => [a.id, chainOf(a)]));
    return {
      threadId,
      timeline,
      approvalFor: new Map(approvals.map((a) => [a.toolUseId, a])),
      approvalsIn: (agent) => approvals.filter((a) => chains.get(a.id)?.includes(agent)).map((a) => ({ request: a, who: chains.get(a.id)!.at(-1)! })),
      statusOf: (agent) => {
        const root = agentChain(timeline, agent.toolUseId)[0] ?? agent;
        return subagentStatus(agent, liveTasks, running && root.seq > turnStartSeq);
      },
      open: setOpenAgent,
      orphanApprovals: approvals.filter((a) => !shownToolIds.has(a.toolUseId) && !chains.get(a.id)?.length),
    };
  }, [threadId, timeline, approvals, liveTasks, running, turnStartSeq, shownToolIds]);

  const agents = [...timeline.agents.values()];
  const shown = openAgent ? timeline.agents.get(openAgent) : undefined;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {agents.length > 0 && (
        <div className="mx-auto flex w-full max-w-3xl justify-end px-6 pt-3">
          <SubagentList agents={agents} statusOf={ctx.statusOf} parentOf={(a) => (a.parentToolUseId ? timeline.agents.get(a.parentToolUseId) : undefined)} onOpen={setOpenAgent} />
        </div>
      )}
      <Conversation className="min-h-0">
        <ConversationContent className="mx-auto max-w-3xl gap-3.5 px-6 pt-6 pb-8">
          <ItemList items={timeline.items} ctx={ctx} live={(index) => running && index > turnStart} settingUp={settingUp} lastSetupKey={lastSetupKey} />
          {ctx.orphanApprovals.map((a) => (
            <div key={a.id} className="overflow-hidden rounded-lg border bg-card">
              <ToolCall item={{ key: a.id, id: a.toolUseId, name: a.toolName, input: a.input, denied: false }} approval={a} live />
            </div>
          ))}
          {partial && (
            <Message from="assistant" className="max-w-full">
              <MessageContent className="w-full">
                <MessageResponse components={RESPONSE_COMPONENTS}>{partial}</MessageResponse>
              </MessageContent>
            </Message>
          )}
          {running && !partial && approvals.length === 0 && (
            <Shimmer className="text-sm" duration={1.6}>
              Working…
            </Shimmer>
          )}
        </ConversationContent>
        <ConversationScrollButton />
      </Conversation>
      <SubagentSheet
        threadId={threadId}
        agent={shown}
        status={shown ? ctx.statusOf(shown) : "running"}
        chain={shown ? agentChain(timeline, shown.toolUseId) : []}
        onOpen={setOpenAgent}
        onClose={() => setOpenAgent(null)}
      >
        {shown && <SubagentChat agent={shown} ctx={ctx} />}
      </SubagentSheet>
    </div>
  );
}

/** What rendering a list of items needs beyond the items: approvals, sub-agents' status, and opening one. */
type Ctx = {
  threadId: string;
  timeline: TimelineData;
  approvalFor: Map<string, ApprovalRequest>;
  /** Approvals waiting for a tool call of this sub-agent or of one it started, with the sub-agent that asked. */
  approvalsIn: (agent: Subagent) => { request: ApprovalRequest; who: Subagent }[];
  statusOf: (agent: Subagent) => SubagentStatus;
  open: (toolUseId: string) => void;
  /** Approvals with nowhere else to show: their tool call isn't in the timeline (yet), and no sub-agent made it. */
  orphanApprovals: ApprovalRequest[];
};

/**
 * The rows of a chat: the thread's own, or a sub-agent's. `live(index)` says whether the turn the
 * row at `index` belongs to is still being worked on.
 */
function ItemList({
  items,
  ctx,
  live,
  settingUp = false,
  lastSetupKey,
}: {
  items: Item[];
  ctx: Ctx;
  live: (index: number) => boolean;
  settingUp?: boolean;
  lastSetupKey?: string;
}) {
  return items.map((item, index) => {
    switch (item.kind) {
      case "user":
        return (
          <Message key={item.key} from="user" className="max-w-[82%]">
            <MessageContent className="whitespace-pre-wrap break-words">
              <TextWithLinks text={item.text} />
            </MessageContent>
          </Message>
        );
      case "assistant-text":
        return (
          <Message key={item.key} from="assistant" className="max-w-full">
            <MessageContent className="w-full">
              <MessageResponse components={RESPONSE_COMPONENTS}>{item.text}</MessageResponse>
            </MessageContent>
          </Message>
        );
      case "tools":
        return (
          <div key={item.key} className="overflow-hidden rounded-lg border bg-card">
            {item.tools.map((t) => {
              const agent = isAgentTool(t.name) ? ctx.timeline.agents.get(t.id) : undefined;
              if (agent) return <SubagentCard key={t.key} agent={agent} ctx={ctx} />;
              return <ToolCall key={t.key} item={t} approval={ctx.approvalFor.get(t.id)} live={live(index)} />;
            })}
          </div>
        );
      case "setup":
        return <SetupCard key={item.key} lines={item.lines} failed={item.failed} active={settingUp && item.key === lastSetupKey} />;
      case "linked":
        return <LinkedRow key={item.key} link={item.link} />;
      case "auto-settled":
        return <AutoSettledRow key={item.key} links={item.links} />;
      case "error":
        return (
          <div key={item.key} className="flex items-start gap-2.5 rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2.5 text-sm whitespace-pre-wrap break-words">
            <AlertCircle className="mt-0.5 size-4 shrink-0 text-destructive" />
            <span>{item.text}</span>
          </div>
        );
      case "resumed":
        return (
          <div key={item.key} className="flex items-center gap-2.5 text-xs text-info">
            <Separator className="flex-1" />
            <span className="flex items-center gap-1.5">
              <RotateCcw className="size-3" />
              nimis restarted during this turn and picked it up again
            </span>
            <Separator className="flex-1" />
          </div>
        );
      case "result": {
        const bad = !item.ok && !item.stopped;
        const spend = turnSpend(item);
        return (
          <div key={item.key} className={cn("flex items-center gap-2.5 text-xs tabular-nums text-muted-foreground/70", bad && "text-destructive")}>
            <Separator className="flex-1" />
            <span className="flex items-center gap-1.5" title={spend?.estimated ? SHARE_EXPLAINED : undefined}>
              {item.stopped && <CircleStop className="size-3" />}
              {item.label} · {formatDuration(item.durationMs)} · {item.turns} {item.turns === 1 ? "step" : "steps"}
              {spend && ` · ${spend.text}`}
            </span>
            <Separator className="flex-1" />
          </div>
        );
      }
      default: {
        const unhandled: never = item;
        return unhandled;
      }
    }
  });
}

/** What a sub-agent is doing now, or what it came back with. */
function subagentActivity(agent: Subagent, status: SubagentStatus): string {
  if (status === "running") {
    const tool = agent.lastTool;
    if (!tool) return "Starting…";
    const summary = toolSummary(tool.input);
    return `${tool.result ? "Thinking after" : isAgentTool(tool.name) ? "Waiting for" : "Running"} ${toolLabel(tool.name)}${summary ? `: ${summary}` : ""}`;
  }
  if (agent.error) return agent.error;
  if (status === "stopped") return "Stopped before it finished";
  if (status === "interrupted") return "Interrupted: the session ended before it finished";
  return agent.report?.split("\n").find((l) => l.trim())?.replaceAll("`", "") ?? "";
}

/** A sub-agent's tool call in a chat: what it is, how it's doing, its controls, and approvals it's waiting on. */
function SubagentCard({ agent, ctx }: { agent: Subagent; ctx: Ctx }) {
  const status = ctx.statusOf(agent);
  const pending = ctx.approvalsIn(agent);
  const activity = subagentActivity(agent, status);
  return (
    <div className="not-first:border-t">
      <div className="flex min-h-9 items-center gap-2.5 px-3 pt-1.5 text-sm">
        <Bot className="size-4 shrink-0 text-muted-foreground" />
        <button type="button" className="flex min-w-0 flex-1 items-center gap-2.5 text-left" onClick={() => ctx.open(agent.toolUseId)}>
          <span className="shrink-0 font-medium">{agent.type}</span>
          <span className="min-w-0 flex-1 truncate text-muted-foreground">{agent.description}</span>
        </button>
        {pending.length > 0 && status === "running" ? <SubagentStatusBadgeApproval /> : <SubagentStatusBadge status={status} />}
        <OpenSubagentButton onClick={() => ctx.open(agent.toolUseId)} />
      </div>
      <div className="flex min-h-7 items-center gap-2 pr-3 pb-1.5 pl-9.5 text-xs text-muted-foreground">
        <span className={cn("min-w-0 flex-1 truncate", status === "running" ? "font-mono" : "", status === "failed" && "text-destructive")}>{activity}</span>
        <SubagentStats agent={agent} status={status} className="shrink-0" />
        <SubagentControls threadId={ctx.threadId} agent={agent} status={status} />
      </div>
      {pending.map(({ request, who }) => (
        <Approval key={request.id} request={request} who={subagentName(who)} />
      ))}
    </div>
  );
}

function SubagentStatusBadgeApproval() {
  return (
    <span className="flex shrink-0 items-center gap-1 rounded-full bg-secondary px-2 text-[11px] font-medium">
      <ShieldAlert className="size-3.5 text-warning" />
      Needs approval
    </span>
  );
}

/** A sub-agent's whole chat: its prompt, its messages and tool calls, and how it ended. */
function SubagentChat({ agent, ctx }: { agent: Subagent; ctx: Ctx }) {
  const status = ctx.statusOf(agent);
  const running = status === "running";
  const said = agent.items.some((i) => i.kind === "assistant-text");
  let ending: ReactNode = null;
  if (running) {
    ending = (
      <Shimmer className="text-sm" duration={1.6}>
        Working…
      </Shimmer>
    );
  } else {
    ending = (
      <div className={cn("flex items-center gap-2.5 text-xs text-muted-foreground/70", status === "failed" && "text-destructive")}>
        <Separator className="flex-1" />
        <span>{status === "completed" ? "Done" : status === "failed" ? "Failed" : status === "stopped" ? "Stopped" : "Interrupted: the session ended before it finished"}</span>
        <Separator className="flex-1" />
      </div>
    );
  }
  return (
    <Conversation className="min-h-0">
      <ConversationContent className="gap-3.5 px-5 pt-5 pb-8">
        {agent.prompt && (
          <div className="flex flex-col gap-1">
            <span className="text-[11px] font-medium tracking-wide text-muted-foreground/80 uppercase">Prompt from Claude</span>
            <Message from="user" className="max-w-[92%] justify-start">
              <MessageContent className="whitespace-pre-wrap break-words">{agent.prompt}</MessageContent>
            </Message>
          </div>
        )}
        <ItemList items={agent.items} ctx={ctx} live={() => running} />
        {!said && agent.report && (
          // Sessions from before nimis asked for sub-agents' text only have their report.
          <Message from="assistant" className="max-w-full">
            <MessageContent className="w-full">
              <MessageResponse components={RESPONSE_COMPONENTS}>{agent.report}</MessageResponse>
            </MessageContent>
          </Message>
        )}
        {agent.error && status !== "running" && (
          <div className="flex items-start gap-2.5 rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2.5 text-sm whitespace-pre-wrap break-words">
            <AlertCircle className="mt-0.5 size-4 shrink-0 text-destructive" />
            <span>{agent.error}</span>
          </div>
        )}
        {ending}
      </ConversationContent>
      <ConversationScrollButton />
    </Conversation>
  );
}
