// Turns a thread's stored events into the rows the timeline renders. Kept free of React so it
// can be unit tested; Timeline.tsx renders the result.

import { resendsIn, unreadMessages } from "@shared/unreadMessages";
import {
  type ApprovalRequest,
  importedMessage,
  isAgentTask,
  type LostTask,
  type MessageAttachment,
  type ReplyBlock,
  type Settings,
  type StoredEvent,
  type ThreadQueue,
  type TaskEvent,
  type ThreadLink,
  type ToolImage,
  toolResultImages,
} from "@shared/types";
import { type ProviderId, providerLabel } from "@shared/providers";
import { isPutOff, questionList } from "@shared/questions";
import { type QuestionItem, resultItemId } from "@shared/dashboard";
import { isAgentTool, toolLabel, toolSummary } from "@shared/tools";
import { sameDay } from "./time";
import { inputSummary, type InputOrigin } from "./turnTrigger";

export function onDashboard(item: Extract<Item, { kind: "assistant-text" }>, shown?: ReadonlyMap<string, Pick<QuestionItem, "revision" | "body">>) {
  const card = item.dashboardQuestionId && shown?.get(item.dashboardQuestionId);
  return !!card && (card.revision === 1 || item.text === questionList([{ title: card.body.question, options: card.body.options.map(o => o.label) }]));
}

/** `asleep`: the sleep mode older versions had allowed it. Else what the bypassAsks setting did. */
export type AutoAnswer = "approved" | "rejected" | "asleep";

export type ToolItem = {
  /** When the call was made (see stampTimes). */
  at?: number;
  /** When its task began, if that was well after the call: it waited for an approval first. */
  startedAt?: number;
  commandState?: "running" | "stopped" | "ended";
  key: string;
  id: string;
  name: string;
  input: unknown;
  /** `images` are what the tool returned to look at, e.g. a browser screenshot. `leftOut`: its text isn't here yet, and which event has it. */
  result?: { text: string; images: ToolImage[]; isError: boolean; leftOut?: { seq: number } };
  /** The user, or the bypassAsks setting, denied this call. */
  denied: boolean;
  /** What answered this call without asking the user: the bypassAsks setting, or once sleep mode. */
  auto?: AutoAnswer;
  /** The thread whose agent answered this call's approval or question, as a watcher of this one may. */
  answeredBy?: string;
};

/** A queue's resendsIn, as one string that changes only when they do. */
export const queuedResends = (queue: ThreadQueue | null | undefined): string => resendsIn(queue?.items ?? []).join();

/** A message whose turn ended before the agent read it, by the uuid it was sent with, and whether it has been sent again. */
export type Unread = { uuid: string; resent: boolean };

/**
 * A rendered row. Tool results are folded into the call they answer, and adjacent calls are grouped.
 * `at` is when the event it starts from happened, which buildTimeline sets on every row.
 */
export type Item = { at?: number } & (
  /** `attachments` are what the user attached to it. `sentAt`: when it was first sent, for one delivered later from the queue. */
  | ({ kind: "user"; key: string; text: string; sentAt?: number; unread?: Unread; watchUpdates?: import("@shared/watchUpdate").WatchDisplay[]; attachments?: MessageAttachment[] } & Omit<InputOrigin, "text">)
  | { kind: "reasoning"; key: string; text: string }
  | { kind: "assistant-text"; key: string; text: string; phase?: string; questionContext?: true; dashboardQuestionId?: string; optionalQuestions?: Extract<ReplyBlock, { type: "text" }>["optionalQuestions"] }
  | { kind: "tools"; key: string; tools: ToolItem[] }
  /** Events may be missing here (see Gaps). */
  | { kind: "gap"; key: string }
  | { kind: "setup"; key: string; lines: { stream: string; text: string }[]; failed: boolean }
  /** An issue, PR or ticket was linked to the thread here; `link` is how it was then. */
  | { kind: "linked"; key: string; link: ThreadLink }
  /** nimis settled the thread because its PRs were merged or closed; `links` are its PR links then. */
  | { kind: "auto-settled"; key: string; links: ThreadLink[] }
  | { kind: "worktree-removed"; key: string; path: string; branch: string | null; branchKept: boolean }
  /** The assistant started a new session here, on this provider and model. */
  | { kind: "new-session"; key: string; toolsRefreshed?: boolean; provider: ProviderId; model: string | null }
  /** The thread continues on this provider from here. `back`: on the session it had there before. */
  | { kind: "provider-switched"; key: string; provider: ProviderId; model: string | null; back: boolean }
  /** The thread went back to an earlier turn, and everything between that and here is undone (see @shared/rollback). */
  | { kind: "rolled-back"; key: string; prompt: string | null; undo: boolean; cutShort?: string; provider?: ProviderId }
  /**
   * Something that isn't a message but changes what the agent works from: an automatic handoff to a
   * fresh session, or a turn that began with no message of its own before it (the session carried on
   * by itself, to report background work that ended or to answer a message sent during the turn before).
   */
  | { kind: "event"; key: string; heading: string; rows: string[]; imported?: true }
  /** `setup` is true for a failure to create or set up the worktree. */
  | { kind: "error"; key: string; text: string; setup: boolean }
  /**
   * nimis restarted during the turn and picked it up again. `lostTasks` are the background tasks the
   * restart ended; with `turnEnded`, no turn was cut off and the thread was resumed only for them.
   */
  | { kind: "resumed"; key: string; lostTasks?: LostTask[]; turnEnded?: boolean; leftover?: boolean }
  /**
   * Claude Code compacted the conversation: summarized it to make room, by itself (`auto`) or when
   * asked to. `preTokens` and `postTokens` are the context's size before and after, if known.
   */
  | { kind: "compacted"; key: string; auto: boolean; preTokens: number | null; postTokens: number | null }
  | {
      kind: "result";
      key: string;
      ok: boolean;
      stopped: boolean;
      label: string;
      durationMs: number;
    });

/** How a sub-agent ended, as its task's events (or its tool call's result) report it. */
export type SubagentEnd = "completed" | "failed" | "stopped";

/** What a sub-agent is doing: its end, or "running", or "interrupted" when it stopped with no report (a restart). */
export type SubagentStatus = SubagentEnd | "running" | "interrupted";

/** A sub-agent started by an Agent (or Task) tool call, with its own chat. */
export type Subagent = {
  codex?: true;
  /** Last row of an earlier assignment when Codex reuses the same reviewer. */
  liveAfter?: number;
  idleMs?: number;
  /** The Agent tool call that started it; its traffic carries this as `agent`. */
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
  reportKey?: string;
  tokens: number | null;
  startedAt: number;
  /** When it ended, or when it was last heard from. */
  lastAt: number;
  ended: SubagentEnd | null;
  error: string | null;
};

export type Timeline = {
  commands: TaskEvent[];
  /** The thread's own rows; sub-agents' traffic is in `agents`. */
  items: Item[];
  /** Every sub-agent, by the id of the tool call that started it, in the order they started. */
  agents: Map<string, Subagent>;
  /** Which sub-agent each tool call belongs to, by tool call id: null for the thread's own. */
  toolOwner: Map<string, string | null>;
  /** Sub-agents by their task id. */
  byTask: Map<string, Subagent>;
};

type Between = { ended: { name: string; status?: TaskEvent["status"] }[] };

const ENDED_LABEL: Record<string, string> = { completed: "Finished", failed: "Failed", stopped: "Stopped" };

/** The card for a turn that began with no message of its own before it (see Item "event"). */
function continued(key: string, { ended }: Between, left: InputOrigin[]): Item {
  const tasks = ended.map(task => `${ENDED_LABEL[task.status ?? ""] ?? "Ended"} · ${task.name}`);
  const heading = left.length
    ? left.length === 1 ? "Continued with an earlier message" : `Continued with ${left.length} earlier messages`
    : ended.length ? ended.length === 1 ? "Background task ended" : `${ended.length} background tasks ended` : "Continued on its own";
  return { kind: "event", key: `${key}.continued`, heading, rows: [...left.map(inputSummary), ...tasks] };
}

export function buildItems(events: StoredEvent[]): Item[] {
  return buildTimeline(events).items;
}

/** Text said to a sub-agent: shown in its chat, unless it's the prompt, which its view shows anyway. */
function addAgentUserText(agent: Subagent, key: string, text: string): void {
  if (text.trim() && (agent.codex || text.trim() !== agent.prompt.trim())) agent.items.push({ kind: "user", key, text });
}

/** The seqs events may be missing after, because catching up on them failed, and why it did. */
export type Gaps = { after: number[]; reason: string };

/** `gaps`: the seqs to say events may be missing after, in order. */
export function buildTimeline(events: StoredEvent[], liveTasks?: ReadonlySet<string>, gaps: readonly number[] = []): Timeline {
  const items: Item[] = [];
  const agents = new Map<string, Subagent>();
  const byTask = new Map<string, Subagent>();
  const toolOwner = new Map<string, string | null>();
  const commands: TaskEvent[] = [];
  const tools = new Map<string, ToolItem>();
  const denied = new Set<string>();
  const autoAnswered = new Map<string, AutoAnswer>();
  /** The thread that answered each tool call, by tool-use id (see ToolItem.answeredBy). */
  const answeredBy = new Map<string, string>();
  let stopped = false;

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

  const pushTool = (scope: Item[], tool: ToolItem, liveAfter?: number) => {
    const last = scope[scope.length - 1];
    if (last?.kind === "tools" && liveAfter !== scope.length - 1) last.tools.push(tool);
    else scope.push({ kind: "tools", key: tool.key, tools: [tool] });
  };

  /** Since the thread's last turn ended, while nothing has started another: what might start one. */
  let between: Between | null = null;
  /** Messages sent to the session that no turn has answered yet, oldest first. Only names what a
   * self-started turn may be picking up, so it's more lenient than recovery's unansweredMessages: a
   * turn end that lists no answers settles everything, and a new session or handoff drops the rest. */
  const awaiting: { uuid: string; input: InputOrigin }[] = [];
  const unread = unreadMessages(events);
  const settle = (uuids: string[]) => {
    const done = new Set(uuids);
    const left = awaiting.filter(m => !done.has(m.uuid));
    awaiting.length = 0;
    awaiting.push(...left);
  };
  /** What each of the thread's own background tasks was doing, by task id. */
  const taskNames = new Map<string, string>();
  // Live clients may have loaded the original bubbles before recovery finished.
  const restored = new Set<number>();
  for (const { event } of events) {
    if (event.kind === "error" && event.restoredSeqs) for (const seq of event.restoredSeqs) restored.add(seq);
  }
  let gap = 0;
  /** Adds the gaps that come before an event. */
  const addGaps = (before: number) => {
    for (; gap < gaps.length && gaps[gap] < before; gap++) items.push({ kind: "gap", key: `${gaps[gap]}.gap` });
  };
  for (const { seq, at, threadId, event: stored } of events) {
    addGaps(seq);
    const key = String(seq);
    const event = importedMessage(stored);
    switch (event.kind) {
      case "user": {
        if (stored !== event) {
          items.push({ kind: "user", key, text: event.text, imported: true });
          break;
        }
        const origin = { ...(event.delegatedBy && { delegatedBy: event.delegatedBy }), ...(event.fromUser && { fromUser: true as const }), ...(event.directEdit && { directEdit: true as const }), ...(event.scheduled && { scheduled: event.scheduled }), ...(event.fromNimis && { fromNimis: true as const }), ...(event.dashboardAnswers && { dashboardAnswers: event.dashboardAnswers }) };
        items.push({ kind: "user", key, text: event.text, ...origin, ...(event.sentAt !== undefined && { sentAt: event.sentAt }), ...(restored.has(seq) && { restored: true as const }), ...(event.uuid && unread.has(event.uuid) && { unread: { uuid: event.uuid, resent: unread.get(event.uuid)!.resent } }), ...(event.watchUpdates && { watchUpdates: event.watchUpdates }), ...(event.attachments?.length ? { attachments: event.attachments } : {}) });
        if (event.uuid) awaiting.push({ uuid: event.uuid, input: { text: event.text, ...origin } });
        between = null;
        break;
      }
      case "interrupted":
        stopped = true;
        break;
      case "resumed":
        // The hidden message the resume sends stands for these; its answer answers them.
        settle(event.covers);
        between = null;
        items.push({
          kind: "resumed",
          key,
          ...(event.lostTasks?.length ? { lostTasks: event.lostTasks } : {}),
          ...(event.turnEnded ? { turnEnded: true } : {}),
          ...(event.leftover ? { leftover: true } : {}),
        });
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
      case "new-session":
        // The old conversation, and whatever it hadn't answered, is gone.
        awaiting.length = 0;
        items.push({ kind: "new-session", key, provider: event.provider, model: event.model });
        break;
      case "provider-switched":
        // Neither session has what the other left unanswered.
        awaiting.length = 0;
        between = null;
        items.push({ kind: "provider-switched", key, provider: event.provider, model: event.model, back: !!event.resumed });
        break;
      case "rolled-back":
        awaiting.length = 0;
        between = null;
        items.push({ kind: "rolled-back", key, prompt: event.prompt, undo: !!event.undo, cutShort: event.cutShort, provider: event.provider });
        break;
      case "import-end":
        // Calls the session was cut off in have no result, and no agent it started runs here.
        for (const agent of agents.values()) if (!agent.ended) end(agent, "stopped", agent.lastAt);
        items.push({ kind: "event", key, imported: true, heading: `Imported from ${providerLabel(event.provider)}`, rows: [
          ...(event.cut ? ["The start of the session isn't shown."] : []),
          "This thread continues in a copy. The original session is unchanged, and what's added to it from now on won't show here.",
        ] });
        break;
      case "handoff":
        if (event.lost) {
          items.push({ kind: "event", key, heading: "Continued in a new session", rows: ["Claude Code no longer has this thread's session. It deletes ones left unused. The conversation carries on from recent messages."] });
          break;
        }
        // The fresh session gets only notes and recent messages, so it answers none of these.
        awaiting.length = 0;
        items.push({ kind: "event", key, heading: "Handed off to a fresh session", rows: [`Context passed ${event.percent}% of the window. The conversation carries on from notes and recent messages.`] });
        break;
      case "denied": {
        // Usually recorded after the tool call it denies; the set covers the reverse order.
        denied.add(event.toolUseId);
        const tool = tools.get(event.toolUseId);
        if (tool) tool.denied = true;
        break;
      }
      case "auto-answered": {
        const auto = event.asleep ? "asleep" : event.allowed ? "approved" : "rejected";
        if (event.byThread) answeredBy.set(event.toolUseId, event.byThread);
        else autoAnswered.set(event.toolUseId, auto);
        if (!event.allowed) denied.add(event.toolUseId);
        const tool = tools.get(event.toolUseId);
        if (tool) {
          if (event.byThread) tool.answeredBy = event.byThread;
          else tool.auto = auto;
          if (!event.allowed) tool.denied = true;
        }
        break;
      }
      case "error": {
        // A turn cut off without a result gave these up (see unansweredMessages).
        // A failed setup gives up everything before it, as recovery counts it.
        if (event.during === "setup") awaiting.length = 0;
        else settle(event.closes ?? []);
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
      case "session":
        // The session default can differ from the model selected for the turn.
        if (event.toolsRefreshed) items.push({ kind: "new-session", key, provider: "codex", model: null, toolsRefreshed: true });
        break;
      case "reply": {
        // A sub-agent's traffic goes to its own chat, so it doesn't interleave with the thread's.
        const parent = event.agent ?? null;
        if (!parent && between && event.blocks.length) {
          items.push(continued(key, between, awaiting.map(m => m.input)));
          between = null;
        }
        const agent = parent ? agentFor(parent, seq, at) : null;
        if (agent && !agent.ended) agent.lastAt = at;
        const scope = agent ? agent.items : items;
        const hasQuestions = event.blocks.some(b => b.type === "text" && b.optionalQuestions?.length);
        event.blocks.forEach((block, i) => {
          if (block.type === "reasoning" && block.text.trim()) {
            scope.push({ kind: "reasoning", key: `${key}.${i}`, text: block.text });
          } else if (block.type === "text" && (block.text.trim() || block.optionalQuestions?.length)) {
            if (agent?.codex && !event.phase) agent.report = block.text;
            const { dashboardQuestionId } = block;
            const questionContext = hasQuestions && !block.optionalQuestions;
            const optionalQuestions = dashboardQuestionId ? undefined : block.optionalQuestions;
            const text = optionalQuestions && block.text.trim() === questionList(optionalQuestions) ? "" : block.text;
            scope.push({ kind: "assistant-text", key: `${key}.${i}`, text, ...(event.phase && { phase: event.phase }),
              ...(questionContext && { questionContext: true }), ...(dashboardQuestionId && { dashboardQuestionId }), ...(optionalQuestions && { optionalQuestions }) });
          } else if (block.type === "tool") {
            const id = block.id;
            const tool: ToolItem = { at, key: `${key}.${i}`, id, name: block.name, input: block.input, denied: denied.has(id) };
            const auto = autoAnswered.get(id);
            if (auto) tool.auto = auto;
            const by = answeredBy.get(id);
            if (by) tool.answeredBy = by;
            tools.set(id, tool);
            toolOwner.set(id, parent);
            pushTool(scope, tool, agent?.liveAfter);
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
        break;
      }
      case "tool-results": {
        const agent = event.agent ? agentFor(event.agent, seq, at) : null;
        if (agent && !agent.ended) agent.lastAt = at;
        if (agent) event.texts?.forEach((text, i) => {
          const id = `${key}.t${i}`;
          if (event.beforeActivity && agent.liveAfter !== undefined) {
            agent.items.splice(agent.liveAfter + 1 + i, 0, { kind: "user", key: id, text });
          } else addAgentUserText(agent, id, text);
        });
        for (const [index, result] of event.results.entries()) {
          const tool = tools.get(result.toolId);
          // Claude can only be told that a question was put off by refusing the call.
          if (tool) tool.result = { text: result.text, images: toolResultImages(result, threadId), isError: result.isError && !isPutOff(result.text), ...(result.leftOut && { leftOut: { seq } }) };
          const started = agents.get(result.toolId);
          if (!started) continue;
          if (result.subagent?.launched) {
            // A background (or remote) agent's call returns at once, "launched"; it ends later, with
            // its task's end.
            started.background = true;
          } else {
            if (result.subagent?.tokens !== undefined) started.tokens = result.subagent.tokens;
            end(started, result.isError ? "failed" : "completed", at);
            if (tool?.result && !started.report) {
              started.report = tool.result.text;
              started.reportKey = `${key}.report${index}`;
            }
          }
        }
        break;
      }
      case "compacted":
        if (event.agent) break;
        items.push({ kind: "compacted", key, auto: event.auto, preTokens: event.preTokens, postTokens: event.postTokens });
        break;
      case "task": {
        if (!event.agent && event.change === "started" && event.description) taskNames.set(event.taskId, event.description);
        if (!event.agent && event.change === "ended" && between) {
          between.ended.push({ name: taskNames.get(event.taskId) ?? event.summary ?? "Background task", status: event.status });
        }
        const agent = event.agent ? agentFor(event.agent, seq, at) : null;
        if (agent && !agent.ended) agent.lastAt = at;
        const toolUseId = event.toolId ?? null;
        const tool = toolUseId ? tools.get(toolUseId) : undefined;
        // Claude Code reports a command a few seconds into it.
        if (event.change === "started" && tool?.at !== undefined && at - tool.at > 10_000) tool.startedAt = at;
        if (event.type === "command" && event.commandCwd !== undefined) {
          if (event.change === "started" && liveTasks?.has(event.taskId)) {
            commands.push(event);
          } else if (tool && event.change === "ended") {
            tool.commandState = event.status === "stopped" ? "stopped" : "ended";
          }
        }
        const task = byTask.get(event.taskId) ?? (toolUseId ? agents.get(toolUseId) : undefined);
        // A sub-agent's task (local, or remote for one launched in the cloud); a background command's isn't.
        const agentTask = isAgentTask(event) || (toolUseId !== null && isAgentTool(tools.get(toolUseId)?.name ?? ""));
        if (event.change === "started" && toolUseId && agentTask) {
          const started = agentFor(toolUseId, seq, at);
          if (event.codex && !event.codex.resumed) {
            if (started.codex) started.idleMs = (started.idleMs ?? 0) + Math.max(0, at - started.lastAt);
            if (started.error) started.items.push({ kind: "error", key, text: started.error, setup: false });
            started.codex = true;
            started.ended = started.error = started.report = null;
            started.lastAt = at;
            started.lastTool = null;
            started.liveAfter = started.items.length - 1;
          }
          started.taskId = event.taskId;
          byTask.set(event.taskId, started);
          if (event.background === true && !event.codex) started.background = true;
          if (!started.description && event.description) started.description = event.description;
          if (!started.prompt && event.prompt) started.prompt = event.prompt;
          if (event.agentType && started.type === "Agent") started.type = event.agentType;
        } else if (task) {
          if (task.codex && event.prompt && !task.prompt) task.prompt = event.prompt;
          if (event.tokens !== undefined) task.tokens = event.tokens;
          if (!task.ended) task.lastAt = at;
          if (event.change === "ended") {
            const status = event.status === "completed" || event.status === "failed" ? event.status : "stopped";
            if (task.codex && status !== "completed") task.ended = null;
            end(task, status, at);
            if (status === "failed") task.error ??= event.summary || (task.codex ? "Codex agent failed." : null);
          } else if (event.change === "updated") {
            if (event.background) task.background = true;
            if (event.error) task.error = event.error;
            if (event.status === "completed" || event.status === "failed") end(task, event.status, at);
            else if (event.status === "stopped") end(task, "stopped", at);
          }
        }
        break;
      }
      case "turn-end": {
        if (event.agent) break;
        const ok = event.ok;
        const label = ok ? "Done" : stopped ? "Stopped" : `Failed (${event.failure ?? "the turn failed"})`;
        items.push({
          kind: "result",
          key,
          ok,
          stopped: stopped && !ok,
          label: event.commandsUnverified ? `${label} · background commands may still be running` : label,
          durationMs: event.durationMs,
        });
        stopped = false;
        // Messages the provider says this turn didn't answer are left for the next.
        settle(event.answers ?? awaiting.map(m => m.uuid));
        between = { ended: [] };
        break;
      }
      case "usage":
      case "user-answer":
        break;
      default: {
        const unhandled: never = event;
        throw new Error(`Unhandled thread event ${JSON.stringify(unhandled)}`);
      }
    }
  }
  addGaps(Infinity);
  const times = new Map(events.map(({ seq, at }) => [seq, at]));
  stampTimes(items, times);
  for (const agent of agents.values()) stampTimes(agent.items, times);
  // A snapshot can precede the corresponding tool start during turn handoff.
  for (const command of commands) {
    const tool = command.toolId && tools.get(command.toolId);
    if (tool) tool.commandState = "running";
  }
  for (const [id, agent] of agents) {
    // Traffic under a call that isn't an agent's (or that never arrived) has no sub-agent to show.
    const call = tools.get(id);
    if (!agent.taskId && !(call && isAgentTool(call.name))) {
      agents.delete(id);
      continue;
    }
    if (agent.codex) {
      if (agent.ended !== "completed") agent.report = null;
      continue;
    }
    // Its last words are its report; older sessions only forwarded its tool calls, so fall back to the result.
    const lastText = agent.items.findLast((i) => i.kind === "assistant-text");
    if (agent.ended === "completed" && lastText?.kind === "assistant-text") agent.report = lastText.text;
  }
  return { items, agents, toolOwner, byTask, commands };
}

/** Sets each row's (and tool call's) `at` from the event its key starts with: "12", "12.3", "12.t0". */
function stampTimes(items: Item[], times: ReadonlyMap<number, number>): void {
  const at = (key: string) => times.get(Number.parseInt(key, 10));
  for (const item of items) {
    item.at = at(item.key);
    if (item.kind === "tools") for (const tool of item.tools) tool.at = at(tool.key);
  }
}

/**
 * The rows, from `from` on, that start a local day in a chat, by key: the first shown row with a
 * time, and each after it on a later (or earlier) day than the row with a time before it.
 */
export function dayStarts(items: Item[], from = 0, to?: number): Set<string> {
  const starts = new Set<string>();
  let last: number | undefined;
  for (const item of items.slice(from, to)) {
    if (item.at === undefined) continue;
    if (last === undefined || !sameDay(last, item.at)) starts.add(item.key);
    last = item.at;
  }
  return starts;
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
 * restart, the part before the restart has ended too, as has an imported session's history. Tool calls after that can still be running
 * while the thread is busy, even if the user has sent a follow-up since.
 */
export function currentTurnStart(items: Item[]): number {
  return items.findLastIndex(endsTurn);
}

export function endsTurn(i: Item) {
  return i.kind === "result" || i.kind === "resumed" || (i.kind === "error" && !i.setup) || (i.kind === "event" && i.imported);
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

function approvalChain(timeline: Timeline, request: ApprovalRequest): Subagent[] {
  const chain = agentChain(timeline, request.toolUseId);
  const asker = request.agentId ? timeline.byTask.get(request.agentId) : undefined;
  return !chain.length && asker ? [...agentChain(timeline, asker.toolUseId), asker] : chain;
}

/** Keep decisions reachable when their own call or enclosing agent is outside the mounted history. */
export function unmountedApprovals(timeline: Timeline, approvals: ApprovalRequest[], from: number, to = timeline.items.length): AgentApproval[] {
  if ((!from && to === timeline.items.length) || !approvals.length) return [];
  return approvals.flatMap(request => {
    const chain = approvalChain(timeline, request);
    // Requests with no known card already appear as orphans.
    if (!chain.length && !timeline.agents.has(request.toolUseId) && timeline.toolOwner.get(request.toolUseId) !== null) return [];
    const id = chain[0]?.toolUseId ?? request.toolUseId;
    const mounted = timeline.items.some((item, i) => i >= from && i < to && item.kind === "tools" && item.tools.some(t => t.id === id));
    return mounted ? [] : [{ request, who: chain.at(-1) }];
  });
}

/** The nimis tool an agent records a question with, on either provider. */
const ASK_TOOL = "mcp__nimis__ask_user";

/** The last call that asked each dashboard item, by the item's id. */
function askingCalls(timeline: Timeline): Map<string, string> {
  const calls = new Map<string, string>();
  for (const { items } of [timeline, ...timeline.agents.values()]) for (const item of items) {
    if (item.kind !== "tools") continue;
    for (const tool of item.tools) {
      const id = tool.name === ASK_TOOL && tool.result ? resultItemId(tool.result.text) : null;
      if (id) calls.set(id, tool.id);
    }
  }
  return calls;
}

/**
 * Where the cards of what was asked go in a chat: under the row with the call that asked, by that call's
 * id (the outermost sub-agent's, for one that asked). `rest` are those whose call is outside
 * the mounted range and that `atEnd` says to show anyway.
 */
export function placeAsked<T extends { id: string; toolUseId: string | null }>(timeline: Timeline, asked: readonly T[], from: number, atEnd: (one: T) => boolean, to?: number): { byCall: Map<string, T[]>; rest: T[] } {
  const byCall = new Map<string, T[]>();
  const rest: T[] = [];
  const mounted = new Set(timeline.items.slice(from, to).flatMap((item) => (item.kind === "tools" ? item.tools.map((t) => t.id) : [])));
  const calls = askingCalls(timeline);
  for (const one of asked) {
    const by = calls.get(one.id) ?? one.toolUseId;
    const call = by && (agentChain(timeline, by)[0]?.toolUseId ?? by);
    if (call && mounted.has(call)) byCall.set(call, [...(byCall.get(call) ?? []), one]);
    else if (atEnd(one)) rest.push(one);
  }
  return { byCall, rest };
}

/**
 * Where each pending approval shows besides its own tool call: on the card of every sub-agent the call
 * runs inside, and on the card of the sub-agent the call itself would start. `orphans` have nowhere
 * else to show, since their tool call hasn't arrived and no sub-agent made it.
 */
export function placeApprovals(timeline: Timeline, approvals: ApprovalRequest[]): { byAgent: Map<string, AgentApproval[]>; orphans: ApprovalRequest[] } {
  const byAgent = new Map<string, AgentApproval[]>();
  const orphans: ApprovalRequest[] = [];
  for (const request of approvals) {
    const chain = approvalChain(timeline, request);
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
export type ToolCallState = "input-available" | "approval-requested" | "output-available" | "output-error" | "output-denied" | "interrupted" | "stopped" | "ended";

/**
 * How to show a tool call. `live` means the thread is working on the turn this call belongs to;
 * a call with no result in a finished turn was cut off.
 */
export function toolCallState(tool: ToolItem, awaitingApproval: boolean, live: boolean): ToolCallState {
  if (awaitingApproval) return "approval-requested";
  if (tool.denied) return "output-denied";
  if (tool.commandState === "running") return "input-available";
  if (tool.commandState === "stopped") return "stopped";
  if (tool.commandState === "ended" && !tool.result) return "ended";
  if (!tool.result) return live ? "input-available" : "interrupted";
  return tool.result.isError ? "output-error" : "output-available";
}

export function hasQuestion(text: string): boolean {
  // Prefer showing ambiguous prose. A spaced colon can introduce instructions after a question.
  // Exclude simple identifier ternaries and URL query parameters.
  const prose = text.replace(/\b[a-z]\w* \? [a-z]\w* : [a-z]\w*(?=$|[;,)])/gm, " ");
  return /[？؟]|\?(?=$|[\s\p{P}])/u.test(prose);
}

export function lastLine(text: string) {
  return text.trim().split("\n").at(-1);
}

type Progress = Extract<Item, { kind: "assistant-text" | "reasoning" }>;
type Entry = ToolItem | Progress;
export type Activity = { kind: "activity"; key: string; at?: number; entries: Entry[]; live: boolean };
type Row = Exclude<Item, { kind: "tools" }> | Activity;

function isProgress(item: Progress, live: boolean, beforeCall: boolean): boolean {
  return item.kind === "reasoning" || (!item.questionContext && !item.dashboardQuestionId && !item.optionalQuestions?.length && !hasQuestion(item.text) &&
    item.phase !== "final_answer" && (live || beforeCall || item.phase === "commentary" || item.phase === "partial_answer"));
}

/** While waiting for the next stream, use the last line of the most recent folded update. */
export function progressStatus(items: Item[], liveAfter: number, revealed: ReadonlySet<string>): string | undefined {
  for (let i = items.length - 1; i > liveAfter; i--) {
    const item = items[i];
    if (item.kind === "user") break;
    if (item.kind !== "assistant-text" && item.kind !== "reasoning") continue;
    if (!isProgress(item, true, false) || revealed.has(disclosureId(item))) break;
    return lastLine(item.text);
  }
}

/** What's running in the turn in progress: the first of `calls` calls made together, when it started, and how many messages came since. */
export type RunningCall = { id: string; at?: number; text: string; calls: number; since: number };

/**
 * The call the turn after `liveAfter` is on, if any, so the end of the chat can say what's going on once
 * newer messages push the call's own row up. Not what Claude left in the background: its call has a result.
 */
export function runningCall({ items, agents }: Pick<Timeline, "items" | "agents">, liveAfter: number): RunningCall | undefined {
  let since = 0;
  let latest = true;
  for (let i = items.length - 1; i > liveAfter; i--) {
    const item = items[i];
    if (item.kind === "user" && !item.restored) since++;
    if (item.kind === "assistant-text" || item.kind === "reasoning") latest = false;
    if (item.kind !== "tools") continue;
    // Codex reports a command it waits for just like one it left running, so only the last thing it did counts.
    const running = item.tools.filter((t, n) => !t.result && !t.denied && !agents.get(t.id)?.codex
      && (!t.commandState || (t.commandState === "running" && latest && n === item.tools.length - 1)));
    latest = false;
    const [first] = running;
    if (!first) continue;
    const { description } = (first.input ?? {}) as { description?: unknown };
    const summary = toolSummary(first.input);
    const what = first.name === "Bash" && typeof description === "string" && description.trim()
      ? `Running: ${description.trim()}`
      : `Running ${toolLabel(first.name)}${summary ? `: ${summary}` : ""}`;
    return { id: first.id, at: first.startedAt ?? first.at, text: running.length > 1 ? `${what} and ${running.length - 1} more` : what, calls: running.length, since };
  }
}

/** Notes in `allowed` when each call stops waiting for an approval, given those still `pending`: Infinity until then. */
export function noteAllowed(allowed: Map<string, number>, pending: readonly { toolUseId: string }[], now: number): void {
  const waiting = new Set(pending.map((a) => a.toolUseId));
  for (const id of waiting) allowed.set(id, Infinity);
  for (const [id, at] of allowed) if (at === Infinity && !waiting.has(id)) allowed.set(id, now);
}

/** Combine adjacent calls, reasoning and hidden progress messages. Keep original indices for history and live turn boundaries. */
export function timelineRows(items: Item[], from: number, liveAfter: number | null, mode: Settings["intermediateText"], days: ReadonlySet<string>, to = items.length): Row[] {
  const rows: Row[] = [];
  // A completed reply can span several text blocks. A later call marks the preceding prose as progress.
  const intermediate = new Set<string>();
  const boundary = (i: number) => {
    const { kind } = items[i];
    return kind === "result" || kind === "resumed" || kind === "user" || kind === "error" || i === liveAfter;
  };
  // A page can end before that call. Look only to the next call or turn boundary
  // so scrolling forward doesn't suddenly fold the last visible paragraph.
  let beforeCall = false;
  for (let i = to; mode !== "show" && i < items.length && !boundary(i); i++) {
    if (items[i].kind === "tools") { beforeCall = true; break; }
  }
  for (let i = to - 1; mode !== "show" && i >= from; i--) {
    const item = items[i];
    const live = liveAfter !== null && i > liveAfter;
    if (item.kind === "tools") beforeCall = true;
    if (boundary(i)) beforeCall = false;
    if (live && mode === "after") continue;
    if (item.kind === "assistant-text" && isProgress(item, live, beforeCall)) {
      intermediate.add(item.key);
    }
  }
  for (let i = from; i < to; i++) {
    const item = items[i];
    const live = liveAfter !== null && i > liveAfter;
    if (item.kind !== "tools" && item.kind !== "reasoning" && !(item.kind === "assistant-text" && intermediate.has(item.key))) {
      rows.push(item);
      continue;
    }
    const previous = rows.at(-1);
    let row: Activity;
    if (previous?.kind === "activity" && previous.live === live && !days.has(item.key)) row = previous;
    else {
      row = { kind: "activity", key: item.key, at: item.at, live, entries: [] };
      rows.push(row);
    }
    if (item.kind === "tools") row.entries.push(...item.tools);
    else row.entries.push(item);
  }
  return rows;
}

type ToolRun = { entries: Entry[]; tools: ToolItem[]; collapsible: boolean };

/** Pending decisions also keep every enclosing subagent card accessible. */
export function toolRuns(entries: Entry[], approvals: ReadonlyMap<string, ApprovalRequest>, live: boolean,
  mode: Settings["collapseToolCalls"] = "routine", byAgent?: ReadonlyMap<string, AgentApproval[]>): ToolRun[] {
  const runs: ToolRun[] = [];
  let run: ToolRun | undefined;
  for (const entry of entries) {
    if ("id" in entry) {
      const state = toolCallState(entry, approvals.has(entry.id), live);
      const routine = !isAgentTool(entry.name) && !entry.auto && !entry.answeredBy && (state === "output-available" || state === "input-available");
      if (mode === "none" || state === "approval-requested" || byAgent?.has(entry.id) || (mode === "routine" && !routine)) {
        runs.push({ entries: [entry], tools: [entry], collapsible: false });
        run = undefined;
        continue;
      }
    }
    if (!run) {
      run = { entries: [], tools: [], collapsible: true };
      runs.push(run);
    }
    run.entries.push(entry);
    if ("id" in entry) run.tools.push(entry);
  }
  return runs;
}

export function disclosureId(entry: Entry): string {
  return "id" in entry ? entry.id : `message:${entry.key}`;
}

/** Remember new members of an expanded run before a late approval or error can split it. */
export function newlyRevealedTools(runs: ToolRun[], revealed: ReadonlySet<string>): string[] {
  const added: string[] = [];
  for (const { entries } of runs) {
    if (entries.length < 2 || !entries.some((entry) => revealed.has(disclosureId(entry)))) continue;
    for (const entry of entries) {
      const id = disclosureId(entry);
      if (!revealed.has(id)) added.push(id);
    }
  }
  return added;
}

/** A pending decision shows its input unless the user has already toggled this call. */
export function toolCallOpen(id: string, view: { toolOverrides: ReadonlyMap<string, boolean>; collapseToolCalls: Settings["collapseToolCalls"] }, needsInput: boolean): boolean {
  return view.toolOverrides.get(id) ?? (view.collapseToolCalls === "none" || needsInput);
}

/** What a resumed row says about why nimis picked the thread up again. */
export function resumedLabel(item: { lostTasks?: LostTask[]; turnEnded?: boolean }): string {
  if (item.turnEnded) return "Nimis restarted, which ended this thread's background tasks, and picked it up again";
  if (item.lostTasks?.length) return "Nimis restarted during this turn, which also ended its background tasks, and picked it up again";
  return "Nimis restarted during this turn and picked it up again";
}
