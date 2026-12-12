// Turns a thread's stored events into the rows the timeline renders. Kept free of React so it
// can be unit tested; Timeline.tsx renders the result.

import {
  type ApprovalRequest,
  formatPercent,
  formatShare,
  type LostTask,
  type MessageAttachment,
  type PlanUsage,
  resultFailed,
  resultFailure,
  type StoredEvent,
  type ThreadLink,
  tightestWindow,
  type ToolImage,
  toolResultParts,
  usageWindowLabel,
} from "@shared/types";

type Block = { type: string; [key: string]: unknown };
type SdkMessage = { type: string; subtype?: string; message?: { content?: string | Block[] }; [key: string]: unknown };

export type ToolItem = {
  key: string;
  id: string;
  name: string;
  input: unknown;
  /** `images` are what the tool returned to look at, e.g. a browser screenshot. */
  result?: { text: string; images: ToolImage[]; isError: boolean };
  /** The user, or the bypassAsks setting, denied this call. */
  denied: boolean;
  /** The bypassAsks setting answered this call's safety check without asking the user. */
  auto?: "approved" | "rejected";
};

/** A rendered row. Tool results are folded into the call they answer, and adjacent calls are grouped. */
export type Item =
  /** `attachments` are what the user attached to it. */
  | { kind: "user"; key: string; text: string; attachments?: MessageAttachment[] }
  | { kind: "assistant-text"; key: string; text: string }
  | { kind: "tools"; key: string; tools: ToolItem[] }
  | { kind: "setup"; key: string; lines: { stream: string; text: string }[]; failed: boolean }
  /** An issue, PR or ticket was linked to the thread here; `link` is how it was then. */
  | { kind: "linked"; key: string; link: ThreadLink }
  /** nimis settled the thread because its PRs were merged or closed; `links` are its PR links then. */
  | { kind: "auto-settled"; key: string; links: ThreadLink[] }
  | { kind: "worktree-removed"; key: string; path: string; branch: string | null; branchKept: boolean }
  /** `setup` is true for a failure to create or set up the worktree. */
  | { kind: "error"; key: string; text: string; setup: boolean }
  /**
   * nimis restarted during the turn and picked it up again. `lostTasks` are the background tasks the
   * restart ended; with `turnEnded`, no turn was cut off and the thread was resumed only for them.
   */
  | { kind: "resumed"; key: string; lostTasks?: LostTask[]; turnEnded?: boolean }
  /**
   * Claude Code compacted the conversation: summarized it to make room, by itself (`auto`) or when
   * asked to. `preTokens` and `postTokens` are the context's size before and after, if known.
   */
  | { kind: "compacted"; key: string; auto: boolean; preTokens: number | null; postTokens: number | null }
  /**
   * `usage` is the plan's usage as the turn ended; null for API key sessions, which report cost
   * instead. `shares` is the turn's own estimated share of each limit, by window id.
   */
  | {
      kind: "result";
      key: string;
      ok: boolean;
      stopped: boolean;
      label: string;
      durationMs: number;
      costUsd: number;
      turns: number;
      usage: PlanUsage | null;
      shares: Record<string, number>;
    };

/**
 * What a turn's summary says it spent. On a plan: the turn's estimated share of the limit closest
 * to running out (how full that limit is shows in the usage meter), or nothing until nimis has
 * learned enough to estimate it. On an API key: what the session has cost.
 */
export function turnSpend(item: Extract<Item, { kind: "result" }>): { text: string; estimated: boolean } | null {
  const window = tightestWindow(item.usage);
  if (!window) return { text: `$${item.costUsd.toFixed(2)} total`, estimated: false };
  const share = item.shares[window.id];
  if (share === undefined) return null;
  return { text: `${formatShare(share)} of ${usageWindowLabel(window.id).toLowerCase()} limit`, estimated: true };
}

/** The tools that start a sub-agent: "Agent", called "Task" by older Claude Code versions. */
export function isAgentTool(name: string): boolean {
  return name === "Agent" || name === "Task";
}

/** How a sub-agent ended, as its task's events (or its tool call's result) report it. */
export type SubagentEnd = "completed" | "failed" | "stopped";

/** What a sub-agent is doing: its end, or "running", or "interrupted" when it stopped with no report (a restart). */
export type SubagentStatus = SubagentEnd | "running" | "interrupted";

/** A sub-agent started by an Agent (or Task) tool call, with its own chat. */
export type Subagent = {
  /** The Agent tool call that started it; its traffic carries this as `parent_tool_use_id`. */
  toolUseId: string;
  /** The sub-agent that started this one, if it's nested. */
  parentToolUseId: string | null;
  /** Seq of the event with its tool call. */
  seq: number;
  type: string;
  description: string;
  prompt: string;
  /** Its task's id, which controls and approvals use; null until (or unless) its task_started arrives. */
  taskId: string | null;
  /** Runs in the background: the turn that started it didn't wait for it. */
  background: boolean;
  /** Its chat, built like the thread's own. */
  items: Item[];
  /** Tool calls it made (nested sub-agents' own calls not included). */
  toolCalls: number;
  lastTool: ToolItem | null;
  /** The report it handed back, once finished: its last text, or the tool call's result. */
  report: string | null;
  tokens: number | null;
  startedAt: number;
  /** When it ended, or when it was last heard from. */
  lastAt: number;
  ended: SubagentEnd | null;
  error: string | null;
};

export type Timeline = {
  /** The thread's own rows; sub-agents' traffic is in `agents`. */
  items: Item[];
  /** Every sub-agent, by the id of the tool call that started it, in the order they started. */
  agents: Map<string, Subagent>;
  /** Which sub-agent each tool call belongs to, by tool call id: null for the thread's own. */
  toolOwner: Map<string, string | null>;
  /** Sub-agents by their task id. */
  byTask: Map<string, Subagent>;
};

export function buildItems(events: StoredEvent[]): Item[] {
  return buildTimeline(events).items;
}

type TaskUsage = { total_tokens?: number };

/** Text said to a sub-agent: shown in its chat, unless it's the prompt, which its view shows anyway. */
function addAgentUserText(agent: Subagent, key: string, text: string): void {
  if (text.trim() && text.trim() !== agent.prompt.trim()) agent.items.push({ kind: "user", key, text });
}

export function buildTimeline(events: StoredEvent[]): Timeline {
  const items: Item[] = [];
  const agents = new Map<string, Subagent>();
  const byTask = new Map<string, Subagent>();
  const toolOwner = new Map<string, string | null>();
  const tools = new Map<string, ToolItem>();
  const denied = new Set<string>();
  const autoAnswered = new Map<string, "approved" | "rejected">();
  let stopped = false;
  let usage: PlanUsage | null = null;
  let shares: Record<string, number> = {};

  /** A sub-agent's record, made when its first message turns up if its tool call hasn't been seen. */
  const agentFor = (toolUseId: string, seq: number, at: number): Subagent => {
    let agent = agents.get(toolUseId);
    if (!agent) {
      agent = {
        toolUseId,
        parentToolUseId: null,
        seq,
        type: "Agent",
        description: "",
        prompt: "",
        taskId: null,
        background: false,
        items: [],
        toolCalls: 0,
        lastTool: null,
        report: null,
        tokens: null,
        startedAt: at,
        lastAt: at,
        ended: null,
        error: null,
      };
      agents.set(toolUseId, agent);
    }
    return agent;
  };
  const end = (agent: Subagent, how: SubagentEnd, at: number) => {
    if (agent.ended) return;
    agent.ended = how;
    agent.lastAt = at;
  };

  const pushTool = (scope: Item[], tool: ToolItem) => {
    const last = scope[scope.length - 1];
    if (last?.kind === "tools") last.tools.push(tool);
    else scope.push({ kind: "tools", key: tool.key, tools: [tool] });
  };

  for (const { seq, at, threadId, event } of events) {
    const key = String(seq);
    switch (event.kind) {
      case "user":
        items.push({ kind: "user", key, text: event.text, ...(event.attachments?.length ? { attachments: event.attachments } : {}) });
        break;
      case "interrupted":
        stopped = true;
        break;
      case "resumed":
        items.push({ kind: "resumed", key, ...(event.lostTasks?.length ? { lostTasks: event.lostTasks } : {}), ...(event.turnEnded ? { turnEnded: true } : {}) });
        break;
      case "linked":
        items.push({ kind: "linked", key, link: event.link });
        break;
      case "auto-settled":
        items.push({ kind: "auto-settled", key, links: event.links });
        break;
      case "worktree-removed":
        items.push({ kind: "worktree-removed", key, path: event.path, branch: event.branch, branchKept: event.branchKept });
        break;
      case "usage":
        usage = event.usage;
        shares = event.shares ?? {};
        break;
      case "denied": {
        // Usually recorded after the tool call it denies; the set covers the reverse order.
        denied.add(event.toolUseId);
        const tool = tools.get(event.toolUseId);
        if (tool) tool.denied = true;
        break;
      }
      case "auto-answered": {
        const auto = event.allowed ? "approved" : "rejected";
        autoAnswered.set(event.toolUseId, auto);
        if (!event.allowed) denied.add(event.toolUseId);
        const tool = tools.get(event.toolUseId);
        if (tool) {
          tool.auto = auto;
          if (!event.allowed) tool.denied = true;
        }
        break;
      }
      case "error": {
        if (event.during === "setup") {
          const setup = items.findLast((i) => i.kind === "setup");
          if (setup?.kind === "setup") setup.failed = true;
        }
        items.push({ kind: "error", key, text: event.text, setup: event.during === "setup" });
        break;
      }
      case "setup": {
        const last = items[items.length - 1];
        if (last?.kind === "setup") last.lines.push({ stream: event.stream, text: event.text });
        else items.push({ kind: "setup", key, lines: [{ stream: event.stream, text: event.text }], failed: false });
        break;
      }
      case "sdk": {
        const m = event.message as SdkMessage;
        // A sub-agent's traffic goes to its own chat, so it doesn't interleave with the thread's.
        const parent = typeof m.parent_tool_use_id === "string" && m.parent_tool_use_id ? m.parent_tool_use_id : null;
        const agent = parent ? agentFor(parent, seq, at) : null;
        if (agent && !agent.ended) agent.lastAt = at;
        const scope = agent ? agent.items : items;
        if (m.type === "assistant" && Array.isArray(m.message?.content)) {
          m.message.content.forEach((block, i) => {
            if (block.type === "text" && String(block.text).trim()) {
              scope.push({ kind: "assistant-text", key: `${key}.${i}`, text: String(block.text) });
            } else if (block.type === "tool_use") {
              const id = String(block.id);
              const tool: ToolItem = { key: `${key}.${i}`, id, name: String(block.name), input: block.input, denied: denied.has(id) };
              const auto = autoAnswered.get(id);
              if (auto) tool.auto = auto;
              tools.set(id, tool);
              toolOwner.set(id, parent);
              pushTool(scope, tool);
              if (agent) {
                agent.toolCalls++;
                agent.lastTool = tool;
              }
              if (isAgentTool(tool.name)) {
                const input = (block.input ?? {}) as Record<string, unknown>;
                const started = agentFor(id, seq, at);
                Object.assign(started, {
                  parentToolUseId: parent,
                  seq,
                  startedAt: at,
                  lastAt: at,
                  type: typeof input.subagent_type === "string" && input.subagent_type ? input.subagent_type : started.type,
                  description: typeof input.description === "string" ? input.description : started.description,
                  prompt: typeof input.prompt === "string" ? input.prompt : started.prompt,
                  background: started.background || input.run_in_background === true,
                });
              }
            }
          });
        } else if (m.type === "user" && agent && typeof m.message?.content === "string") {
          addAgentUserText(agent, key, m.message.content);
        } else if (m.type === "user" && Array.isArray(m.message?.content)) {
          for (const [i, block] of m.message.content.entries()) {
            if (block.type === "text" && agent) addAgentUserText(agent, `${key}.${i}`, String(block.text));
            if (block.type !== "tool_result") continue;
            const id = String(block.tool_use_id);
            const tool = tools.get(id);
            if (tool) tool.result = { ...toolResultParts(block.content, threadId), isError: Boolean(block.is_error) };
            const started = agents.get(id);
            if (!started) continue;
            const output = (m.tool_use_result ?? {}) as { status?: unknown; totalTokens?: unknown };
            if (output.status !== undefined && output.status !== "completed") {
              // A background (or remote) agent's call returns at once, "launched"; it ends later, with
              // its task_notification.
              started.background = true;
            } else {
              if (typeof output.totalTokens === "number") started.tokens = output.totalTokens;
              end(started, block.is_error ? "failed" : "completed", at);
              if (tool?.result && !started.report) started.report = tool.result.text;
            }
          }
        } else if (m.type === "system" && m.subtype === "compact_boundary" && !agent) {
          const meta = (m.compact_metadata ?? {}) as { trigger?: unknown; pre_tokens?: unknown; post_tokens?: unknown };
          items.push({
            kind: "compacted",
            key,
            auto: meta.trigger === "auto",
            preTokens: typeof meta.pre_tokens === "number" ? meta.pre_tokens : null,
            postTokens: typeof meta.post_tokens === "number" ? meta.post_tokens : null,
          });
        } else if (m.type === "system" && typeof m.task_id === "string") {
          const taskId = m.task_id;
          const toolUseId = typeof m.tool_use_id === "string" ? m.tool_use_id : null;
          const task = byTask.get(taskId) ?? (toolUseId ? agents.get(toolUseId) : undefined);
          // A sub-agent's task (local, or remote for one launched in the cloud); a background command's isn't.
          const agentTask = m.task_type === undefined || m.task_type === "local_agent" || (toolUseId !== null && isAgentTool(tools.get(toolUseId)?.name ?? ""));
          if (m.subtype === "task_started" && toolUseId && agentTask) {
            const started = agentFor(toolUseId, seq, at);
            started.taskId = taskId;
            byTask.set(taskId, started);
            if (m.is_backgrounded === true) started.background = true;
            if (!started.description && typeof m.description === "string") started.description = m.description;
            if (!started.prompt && typeof m.prompt === "string") started.prompt = m.prompt;
            if (typeof m.subagent_type === "string" && started.type === "Agent") started.type = m.subagent_type;
          } else if (task) {
            const taskUsage = m.usage as TaskUsage | undefined;
            if (typeof taskUsage?.total_tokens === "number") task.tokens = taskUsage.total_tokens;
            if (!task.ended) task.lastAt = at;
            if (m.subtype === "task_notification") {
              const status = m.status === "completed" || m.status === "failed" ? m.status : "stopped";
              end(task, status, at);
              if (typeof m.summary === "string" && m.summary && status === "failed") task.error ??= m.summary;
            } else if (m.subtype === "task_updated") {
              const patch = (m.patch ?? {}) as { status?: string; is_backgrounded?: boolean; error?: string };
              if (patch.is_backgrounded) task.background = true;
              if (patch.error) task.error = patch.error;
              if (patch.status === "completed" || patch.status === "failed") end(task, patch.status, at);
              else if (patch.status === "killed") end(task, "stopped", at);
            }
          }
        } else if (m.type === "result" && !agent) {
          const ok = !resultFailed(m);
          const label = ok ? "Done" : stopped ? "Stopped" : `Failed (${resultFailure(m)})`;
          items.push({
            kind: "result",
            key,
            ok,
            stopped: stopped && !ok,
            label,
            durationMs: Number(m.duration_ms ?? 0),
            costUsd: Number(m.total_cost_usd ?? 0),
            turns: Number(m.num_turns ?? 0),
            usage,
            shares,
          });
          stopped = false;
          usage = null;
          shares = {};
        }
        break;
      }
      default: {
        const unhandled: never = event;
        throw new Error(`Unhandled thread event ${JSON.stringify(unhandled)}`);
      }
    }
  }
  for (const [id, agent] of agents) {
    // Traffic under a call that isn't an agent's (or that never arrived) has no sub-agent to show.
    const call = tools.get(id);
    if (!agent.taskId && !(call && isAgentTool(call.name))) {
      agents.delete(id);
      continue;
    }
    // Its last words are its report; older sessions only forwarded its tool calls, so fall back to the result.
    const lastText = agent.items.findLast((i) => i.kind === "assistant-text");
    if (agent.ended === "completed" && lastText?.kind === "assistant-text") agent.report = lastText.text;
  }
  return { items, agents, toolOwner, byTask };
}

/**
 * What a sub-agent is doing. One its task events say has ended shows that. One with a task is
 * running while the session reports its task live (`liveTasks`), and was interrupted otherwise
 * (nimis restarted, or the session ended). One with no task events (older Claude Code) is running
 * while its tool call is in the turn in progress (`turnLive`).
 */
export function subagentStatus(agent: Subagent, liveTasks: ReadonlySet<string>, turnLive: boolean): SubagentStatus {
  if (agent.ended) return agent.ended;
  if (agent.taskId) return liveTasks.has(agent.taskId) ? "running" : "interrupted";
  return turnLive ? "running" : "interrupted";
}

/** The chain of sub-agents a tool call belongs to, outermost first; empty for the thread's own calls. */
export function agentChain(timeline: Pick<Timeline, "agents" | "toolOwner">, toolUseId: string): Subagent[] {
  const chain: Subagent[] = [];
  let owner = timeline.toolOwner.get(toolUseId) ?? null;
  while (owner) {
    const agent = timeline.agents.get(owner);
    if (!agent || chain.includes(agent)) break;
    chain.unshift(agent);
    owner = agent.parentToolUseId;
  }
  return chain;
}

/**
 * Where the turn in progress starts: just after the last turn's end. A turn ends with its result,
 * or with an error when the session crashed or nimis quit mid-turn; when nimis resumes a turn after a
 * restart, the part before the restart has ended too. Tool calls after that can still be running
 * while the thread is busy, even if the user has sent a follow-up since.
 */
export function currentTurnStart(items: Item[]): number {
  return items.findLastIndex((i) => i.kind === "result" || i.kind === "resumed" || (i.kind === "error" && !i.setup));
}

/** A token count, compactly: "850", "6.3k", "142k", "1.2M". */
export function formatTokens(tokens: number): string {
  if (tokens < 1000) return String(tokens);
  // Below 999.5k, which would round up to "1000k".
  if (tokens < 999_500) return `${(tokens / 1000).toFixed(tokens < 10_000 ? 1 : 0)}k`;
  return `${(tokens / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
}

/** What a compaction's divider says: how it came about, and how much it shrank the context. */
export function compactedLabel(item: Extract<Item, { kind: "compacted" }>): string {
  // Claude Code compacts by itself when the context fills up, and also when an idle session's cache has expired.
  const what = item.auto ? "Conversation compacted automatically" : "Conversation compacted";
  if (item.preTokens === null) return what;
  return `${what} · ${formatTokens(item.preTokens)}${item.postTokens === null ? "" : ` → ${formatTokens(item.postTokens)}`} tokens`;
}

/** An approval waiting on a sub-agent's card, and the sub-agent whose call it is (none for Claude's own). */
export type AgentApproval = { request: ApprovalRequest; who: Subagent | undefined };

/**
 * Where each pending approval shows besides its own tool call: on the card of every sub-agent the call
 * runs inside, and on the card of the sub-agent the call itself would start. `orphans` have nowhere
 * else to show, since their tool call hasn't arrived and no sub-agent made it.
 */
export function placeApprovals(timeline: Timeline, approvals: ApprovalRequest[]): { byAgent: Map<string, AgentApproval[]>; orphans: ApprovalRequest[] } {
  const byAgent = new Map<string, AgentApproval[]>();
  const orphans: ApprovalRequest[] = [];
  for (const request of approvals) {
    let chain = agentChain(timeline, request.toolUseId);
    const asker = request.agentId ? timeline.byTask.get(request.agentId) : undefined;
    // Its tool call hasn't arrived yet; the sub-agent that asked is known by its task id.
    if (!chain.length && asker) chain = [...agentChain(timeline, asker.toolUseId), asker];
    const starts = timeline.agents.get(request.toolUseId);
    const cards = starts ? [...chain, starts] : chain;
    for (const agent of cards) byAgent.set(agent.toolUseId, [...(byAgent.get(agent.toolUseId) ?? []), { request, who: chain.at(-1) }]);
    // Claude's own calls show their approval inline; anything else with no card would have nowhere.
    if (!cards.length && timeline.toolOwner.get(request.toolUseId) !== null) orphans.push(request);
  }
  return { byAgent, orphans };
}

/**
 * The states a tool call is shown in: a subset of `ToolState` in components/ai-elements/tool.tsx.
 * Declared here rather than imported so this module stays free of React; the backend tests use it.
 */
export type ToolCallState = "input-available" | "approval-requested" | "output-available" | "output-error" | "output-denied" | "interrupted";

/**
 * How to show a tool call. `live` means the thread is working on the turn this call belongs to;
 * a call with no result in a finished turn was cut off.
 */
export function toolCallState(tool: ToolItem, awaitingApproval: boolean, live: boolean): ToolCallState {
  if (awaitingApproval) return "approval-requested";
  if (tool.denied) return "output-denied";
  if (!tool.result) return live ? "input-available" : "interrupted";
  return tool.result.isError ? "output-error" : "output-available";
}

/** What a resumed row says about why nimis picked the thread up again. */
export function resumedLabel(item: { lostTasks?: LostTask[]; turnEnded?: boolean }): string {
  if (item.turnEnded) return "nimis restarted, which ended this thread's background tasks, and picked it up again";
  if (item.lostTasks?.length) return "nimis restarted during this turn, which also ended its background tasks, and picked it up again";
  return "nimis restarted during this turn and picked it up again";
}
