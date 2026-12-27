// Turns Claude Code's messages (the Agent SDK's SDKMessage) into nimis's provider-neutral events.
// The live session's runner uses claudeEvents; the database migration that rewrote events stored as
// SDK messages uses claudeRecord too, so it must keep converting old messages the way it did.

import {
  isShownImageType,
  type ReplyBlock,
  type StoredImage,
  type TaskEvent,
  type TaskStatus,
  type TaskType,
  type ToolResult,
  type UsageWindow,
} from "@shared/types";
import type { AgentEvent, AgentRecord } from "../runner";

export type Obj = Record<string, unknown>;

export const isObj = (v: unknown): v is Obj => !!v && typeof v === "object" && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
/** A non-empty string, or undefined. */
const id = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);

/** The text of a tool_result block's content: its text blocks, "[image]" for images, JSON for anything else. */
function toolResultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((c: { type?: unknown; text?: unknown }) => (c?.type === "text" ? String(c.text) : c?.type === "image" ? "[image]" : JSON.stringify(c)))
      .join("\n");
  }
  return content == null ? "" : JSON.stringify(content, null, 2);
}

/**
 * An image block's media type and base64 data: in the Messages API's shape (`source: { type:
 * "base64", media_type, data }`) or MCP's (`data`, `mimeType`). Null for anything else, including
 * images given by URL.
 */
function imageBlockData(block: unknown): { mediaType: unknown; data: string } | null {
  const b = block as { type?: unknown; source?: { type?: unknown; media_type?: unknown; data?: unknown }; data?: unknown; mimeType?: unknown } | null;
  if (b?.type !== "image") return null;
  if (b.source?.type === "base64" && typeof b.source.data === "string") return { mediaType: b.source.media_type, data: b.source.data };
  if (typeof b.data === "string") return { mediaType: b.mimeType, data: b.data };
  return null;
}

/** Fields set only when they have a value, so stored events stay small. */
function defined<T extends object>(o: T): T {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;
}

/** Whether a result message reports a failed turn: an error subtype, or a "success" flagged as an error. */
function resultFailed(result: { subtype?: unknown; is_error?: unknown }): boolean {
  return result.subtype !== "success" || result.is_error === true;
}

/** Why a failed turn failed, in words: "API error: …" or e.g. "error during execution". */
function resultFailure(result: { subtype?: unknown; result?: unknown }): string {
  if (result.subtype === "success") return `API error${typeof result.result === "string" && result.result ? `: ${result.result.replace(/^API Error:\s*/i, "")}` : ""}`;
  return String(result.subtype).replaceAll("_", " ");
}

/** The messages a result answered, or undefined for an older CLI's result that doesn't say. */
function answeredUuids(result: Obj): string[] | undefined {
  if (Array.isArray(result.user_message_uuids)) return result.user_message_uuids.filter((u): u is string => typeof u === "string");
  return typeof result.user_message_uuid === "string" && result.user_message_uuid ? [result.user_message_uuid] : undefined;
}

/** What the turn cost, when the CLI reports it per turn: the sum over the models it used, if each says. */
function reportedTurnCost(result: Obj): number | undefined {
  const since = result.model_usage_since_last_result;
  if (!isObj(since)) return undefined;
  const costs = Object.values(since).map((m) => (isObj(m) ? num(m.costUSD) : undefined));
  return costs.length && costs.every((c) => c !== undefined) ? (costs as number[]).reduce((a, b) => a + b, 0) : undefined;
}

/** Claude Code's task types, as nimis's. Remote agents and anything newer are "other". */
export function taskType(type: unknown): TaskType | undefined {
  if (type === undefined) return undefined;
  if (type === "local_agent") return "agent";
  if (type === "local_bash") return "command";
  if (type === "local_workflow") return "workflow";
  return "other";
}

/** A task_updated patch's status as nimis's; "killed" is stopped. Anything else still runs. */
function updatedStatus(status: unknown): TaskStatus | undefined {
  if (status === undefined) return undefined;
  if (status === "completed" || status === "failed" || status === "paused") return status;
  if (status === "killed" || status === "stopped") return "stopped";
  return "running";
}

/** A task_notification's status: it finished, failed, or (anything else) was stopped. */
function endedStatus(status: unknown): TaskStatus {
  return status === "completed" || status === "failed" ? status : "stopped";
}

/**
 * A tool_result's content as a ToolResult's text and images. Images it can show go in `images`: the
 * file nimis saved (`nimisImage`, on blocks stored before this conversion existed), else the data.
 * Others, including one whose data was dropped, stay in the text as "[image]".
 */
function resultContent(content: unknown): { text: string; images?: StoredImage[] } {
  if (!Array.isArray(content)) return { text: toolResultText(content) };
  const images: StoredImage[] = [];
  const rest: unknown[] = [];
  for (const block of content) {
    const image = imageBlockData(block);
    const file = isObj(block) ? id(block.nimisImage) : undefined;
    if (image && isShownImageType(image.mediaType) && (file || image.data)) images.push(file ? { mediaType: image.mediaType, file } : { mediaType: image.mediaType, data: image.data });
    else rest.push(block);
  }
  return { text: toolResultText(rest), ...(images.length ? { images } : {}) };
}

function replyBlocks(content: unknown): ReplyBlock[] {
  // Claude Code's assistant content is always a list of blocks; anything else isn't shown, as before.
  if (!Array.isArray(content)) return [];
  return content.flatMap((block): ReplyBlock[] => {
    if (!isObj(block)) return [];
    if (block.type === "text" && typeof block.text === "string") return [{ type: "text", text: block.text }];
    if (block.type === "thinking" && typeof block.thinking === "string" && block.thinking) return [{ type: "reasoning", text: block.thinking }];
    if (block.type === "tool_use") return [{ type: "tool", id: String(block.id), name: String(block.name), input: block.input ?? {} }];
    return [];
  });
}

/** The size of the context a request sent: everything it sent, cached or not. */
function contextTokens(usage: unknown): number | undefined {
  if (!isObj(usage)) return undefined;
  const sent = (num(usage.input_tokens) ?? 0) + (num(usage.cache_read_input_tokens) ?? 0) + (num(usage.cache_creation_input_tokens) ?? 0);
  return sent || undefined;
}

function taskRecord(m: Obj, agent: string | undefined): TaskEvent | null {
  const taskId = id(m.task_id);
  if (!taskId) return null;
  const base = { kind: "task" as const, taskId, agent, toolId: id(m.tool_use_id) };
  const usage = isObj(m.usage) ? num(m.usage.total_tokens) : undefined;
  switch (m.subtype) {
    case "task_started":
      return defined<TaskEvent>({
        ...base,
        change: "started",
        type: taskType(m.task_type),
        description: str(m.description),
        prompt: str(m.prompt),
        agentType: id(m.subagent_type),
        background: typeof m.is_backgrounded === "boolean" ? m.is_backgrounded : undefined,
        ambient: m.ambient === true ? true : undefined,
        parentTaskId: id(m.parent_task_id),
      });
    case "task_progress":
      return defined<TaskEvent>({ ...base, change: "progress", tokens: usage });
    case "task_updated": {
      const patch = isObj(m.patch) ? m.patch : {};
      return defined<TaskEvent>({
        ...base,
        change: "updated",
        status: updatedStatus(patch.status),
        background: typeof patch.is_backgrounded === "boolean" ? patch.is_backgrounded : undefined,
        error: id(patch.error),
        tokens: usage,
      });
    }
    case "task_notification":
      return defined<TaskEvent>({ ...base, change: "ended", status: endedStatus(m.status), reason: id(m.reason), summary: str(m.summary), tokens: usage });
    default:
      return null;
  }
}

/**
 * The thread event a Claude Code message is stored as, or null for one with nothing worth keeping
 * (status chatter, streaming, rate limits, a sub-agent's echo of nothing). Tool results' images keep
 * their data here; the backend saves it to files before storing them.
 */
export function claudeRecord(message: unknown): AgentRecord | null {
  if (!isObj(message)) return null;
  const m = message;
  const agent = id(m.parent_tool_use_id);
  const inner = isObj(m.message) ? m.message : {};
  switch (m.type) {
    case "assistant": {
      const blocks = replyBlocks(inner.content);
      const tokens = m.error === undefined ? contextTokens(inner.usage) : undefined;
      if (!blocks.length && tokens === undefined) return null;
      return defined({ kind: "reply" as const, blocks, agent, id: id(m.uuid), sessionId: id(m.session_id), contextTokens: tokens });
    }
    case "user": {
      const content = inner.content;
      // Only a sub-agent's prompts and the like are worth keeping; the thread's own messages are stored by nimis.
      const texts = !agent
        ? []
        : typeof content === "string"
          ? [content]
          : Array.isArray(content)
            ? content.flatMap((b) => (isObj(b) && b.type === "text" && typeof b.text === "string" ? [b.text] : []))
            : [];
      const output = isObj(m.tool_use_result) ? m.tool_use_result : {};
      const tokens = num(output.totalTokens);
      const launched = output.status !== undefined && output.status !== "completed";
      const subagent = launched || tokens !== undefined ? defined({ launched: launched ? (true as const) : undefined, tokens: launched ? undefined : tokens }) : undefined;
      const results: ToolResult[] = (Array.isArray(content) ? content : []).flatMap((b): ToolResult[] =>
        isObj(b) && b.type === "tool_result"
          ? [defined({ toolId: String(b.tool_use_id), ...resultContent(b.content), isError: b.is_error === true, subagent })]
          : [],
      );
      const kept = texts.filter((t) => t.trim());
      if (!results.length && !kept.length) return null;
      return defined({ kind: "tool-results" as const, results, agent, texts: kept.length ? kept : undefined });
    }
    case "system": {
      if (m.subtype === "init") return { kind: "session", sessionId: String(m.session_id ?? ""), model: str(m.model) ?? null };
      if (m.subtype === "local_command_output" && typeof m.content === "string") {
        return { kind: "reply", blocks: [{ type: "text", text: m.content }], agent };
      }
      if (m.subtype === "compact_boundary") {
        const meta = isObj(m.compact_metadata) ? m.compact_metadata : {};
        return defined({ kind: "compacted" as const, auto: meta.trigger === "auto", preTokens: num(meta.pre_tokens) ?? null, postTokens: num(meta.post_tokens) ?? null, agent });
      }
      return taskRecord(m, agent);
    }
    case "result": {
      const ok = !resultFailed(m);
      return defined({
        kind: "turn-end" as const,
        ok,
        failure: ok ? undefined : resultFailure(m),
        agent,
        durationMs: num(m.duration_ms) ?? 0,
        turns: num(m.num_turns) ?? 0,
        sessionCostUsd: num(m.total_cost_usd) ?? null,
        turnCostUsd: reportedTurnCost(m),
        answers: answeredUuids(m),
      });
    }
    default:
      return null;
  }
}

/** Seconds since the epoch, as Claude Code sends them, to milliseconds; null if absent. */
function toMs(seconds: unknown): number | null {
  return typeof seconds === "number" && Number.isFinite(seconds) ? seconds * 1000 : null;
}

function toWindow(windowId: string, raw: Obj): UsageWindow | null {
  if (typeof raw.utilization !== "number" || !Number.isFinite(raw.utilization)) return null;
  return { id: windowId, utilization: raw.utilization, resetsAt: toMs(raw.resetsAt), status: typeof raw.status === "string" ? raw.status : "allowed" };
}

/**
 * The plan usage a `rate_limit_event`'s `rate_limit_info` reports. Recent CLIs list every window in
 * `unifiedWindows`; older ones report only the window that matters most. Null when it says nothing
 * about utilization (API key sessions, for example).
 */
export function rateLimitWindows(info: unknown): { windows: UsageWindow[]; complete: boolean } | null {
  if (!isObj(info)) return null;
  if (isObj(info.unifiedWindows)) {
    const windows = Object.entries(info.unifiedWindows)
      .map(([windowId, w]) => (isObj(w) ? toWindow(windowId, w) : null))
      .filter((w) => w !== null);
    if (windows.length) return { windows, complete: true };
  }
  if (typeof info.rateLimitType !== "string") return null;
  const window = toWindow(info.rateLimitType, info);
  return window ? { windows: [window], complete: false } : null;
}

/** What a live Claude Code message means to the backend, in order. */
export function claudeEvents(message: unknown): AgentEvent[] {
  if (!isObj(message)) return [];
  const m = message;
  const own = !id(m.parent_tool_use_id);
  const events: AgentEvent[] = [];
  const stream = isObj(m.event) ? m.event : null;
  // Where a turn begins: its first streamed event, or its first message when nothing streams.
  if (own && (m.type === "assistant" || (m.type === "stream_event" && stream?.type === "message_start"))) events.push({ type: "turn-start" });
  if (m.type === "stream_event") {
    if (!own || !stream) return events;
    // Each text block streams separately; tool calls and thinking aren't streamed to the UI.
    if (stream.type === "content_block_start") events.push({ type: "stream-start", text: isObj(stream.content_block) && stream.content_block.type === "text" });
    else if (stream.type === "content_block_delta" && isObj(stream.delta) && stream.delta.type === "text_delta") events.push({ type: "stream-text", text: String(stream.delta.text ?? "") });
    return events;
  }
  if (m.type === "rate_limit_event") {
    const report = rateLimitWindows(m.rate_limit_info);
    if (report) events.push({ type: "plan-usage", ...report });
    return events;
  }
  if (m.type === "prompt_suggestion") {
    const text = typeof m.suggestion === "string" ? m.suggestion.trim() : "";
    return text ? [{ type: "prompt-suggestion", text }] : [];
  }
  // Claude Code reports "compacting" when it starts summarizing the conversation, and another status once it's done.
  if (m.type === "system" && m.subtype === "status") events.push({ type: "compacting", active: m.status === "compacting" });
  const record = claudeRecord(m);
  if (record) {
    // Claude also reports cancellation as error_during_execution. Only a
    // definite provider failure (API error or explicit limit) overrides Stop.
    const providerFailed = record.kind === "turn-end" && !record.ok && m.subtype !== "error_during_execution";
    events.push({ type: "record", event: record, ...(providerFailed && { providerFailed: true }) });
  }
  return events;
}

// Pair the last main request with its own model's capacity. Result usage
// aggregates multiple requests and modelUsage counts even auxiliary calls.
export function liveClaudeEvents(ours: (uuid: string) => boolean = () => true, previewInput?: (uuid: string | null) => void) {
  let last: { model: string; tokens: number; session: string } | undefined;
  // The messages of `ours` that Claude Code has queued and no result has answered yet, those a result
  // has, and those an interrupt dropped, which no result will ever name: the next turn-end closes them.
  const open = new Set<string>();
  const answered = new Set<string>();
  let dropped: string[] = [];
  // Those a turn took in, as its first message or between steps. A Stop reports these as cancelled too.
  const read = new Set<string>();
  const unreadOf = (uuids: string[]) => {
    const unread = uuids.filter((uuid) => !read.has(uuid));
    return unread.length ? { unread } : {};
  };
  let working = false;
  return (message: unknown): AgentEvent[] => {
    if (isObj(message) && message.type === "command_lifecycle") {
      const uuid = id(message.command_uuid);
      // A result follows from here on, whoever's message began the turn.
      if (message.state === "started") {
        // A notice can start a turn while user input is still queued. Steers never replace its origin.
        if (!working) previewInput?.(uuid && ours(uuid) ? uuid : null);
        working = true;
      }
      if (!uuid || !ours(uuid)) return [];
      if (message.state === "started") read.add(uuid);
      if (message.state === "queued") open.add(uuid);
      else if (message.state === "completed") open.delete(uuid);
      else if (message.state === "cancelled") {
        // One can be dropped before it was ever queued. One whose turn was stopped is reported too, after its result.
        open.delete(uuid);
        if (!answered.has(uuid)) dropped.push(uuid);
      }
      // Stopped before its turn began: with nothing else to wait for, there's no result to come.
      if (!dropped.length || open.size || working) return [];
      const answers = dropped;
      dropped = [];
      return [{ type: "record", event: { kind: "turn-end", ok: false, unstarted: true, failure: "Interrupted.", durationMs: 0, turns: 0, sessionCostUsd: null, answers, ...unreadOf(answers) } }];
    }
    const events = claudeEvents(message);
    if (!isObj(message) || id(message.parent_tool_use_id)) return events;
    // Every turn begins with an init, so from there on a result is coming.
    if (message.type === "assistant" || message.type === "stream_event" || (message.type === "system" && message.subtype === "init")) working = true;
    if (message.type === "assistant") {
      const inner = isObj(message.message) ? message.message : {};
      const tokens = contextTokens(inner.usage);
      last = tokens && !message.error && typeof inner.model === "string" && typeof message.session_id === "string"
        ? { model: inner.model, tokens, session: message.session_id } : undefined;
    }
    if (message.type === "system" && ["init", "compact_boundary"].includes(String(message.subtype))) last = undefined;
    if (message.type === "result") {
      const usage = last && isObj(message.modelUsage) ? message.modelUsage[last.model] : null;
      const capacity = isObj(usage) ? num(usage.contextWindow) : undefined;
      for (const e of events) {
        if (last && last.session === message.session_id && capacity && e.type === "record" && e.event.kind === "turn-end" && e.event.ok) {
          e.event.context = { tokens: last.tokens, capacity };
        }
      }
      last = undefined;
      working = false;
      previewInput?.(null);
      for (const e of events) {
        if (e.type !== "record" || e.event.kind !== "turn-end") continue;
        for (const uuid of e.event.answers ?? []) {
          open.delete(uuid);
          answered.add(uuid);
          read.add(uuid);
        }
        if (dropped.length) Object.assign(e.event, { answers: [...(e.event.answers ?? []), ...dropped] }, unreadOf(dropped));
        dropped = [];
      }
    }
    return events;
  };
}
