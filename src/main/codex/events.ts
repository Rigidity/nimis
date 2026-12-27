// Turns what Codex's app server reports about a thread into nimis's provider-neutral AgentEvents.
// The server reports each step of a turn as an item (a message, a command, a patch, a tool call),
// first when it starts and again when it completes; nimis stores a tool call when it starts, so an
// approval can show it, and its result when it completes.

import { VIEWED_IMAGE } from "@shared/localLink";
import { plainNames } from "@shared/plainNames";
import { QUESTION_TOOL } from "@shared/questions";
import { blockingQuestions, inputTool, optionalQuestions } from "./questions";
import { PATCH_TOOL } from "@shared/tools";
import type { ReplyBlock, ThreadEvent, ToolResult, UsageWindow } from "@shared/types";
import type { AgentEvent, AgentInput, AgentRecord } from "../runner";

/** A JSON object from Codex's app server, whose shapes nimis checks as it reads them. */
export type Json = Record<string, unknown>;

export const isObj = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

/**
 * Codex runs each command through the user's login shell (`/bin/zsh -lc 'cat a.txt'`); the timeline
 * shows the command inside.
 */
export function shellCommand(command: string): string {
  const single = /^\/\S*\/(?:ba|z)?sh -l?c '((?:[^']|'\\'')*)'$/s.exec(command);
  if (single) return single[1].replaceAll("'\\''", "'");
  const double = /^\/\S*\/(?:ba|z)?sh -l?c "((?:[^"\\]|\\.)*)"$/s.exec(command);
  return double ? double[1].replace(/\\(.)/g, "$1") : command;
}

/** Keep the text verbatim across adjacent input parts, with a boundary after each plain name's prefix. */
export function codexText(text: string, names = plainNames(text)): Json[] {
  const parts: Json[] = [];
  let start = 0;
  const add = (end: number) => {
    parts.push({ type: "text", text: text.slice(start, end), text_elements: [] });
    start = end;
  };
  for (const pos of names) if (pos >= start && text[pos] === "$" && pos + 1 < text.length) add(pos + 1);
  add(text.length);
  return parts;
}

/** A message as Codex's input: its images as data URLs, then its text. */
export function codexInput(input: AgentInput): Json[] {
  return [
    ...input.images.map((image) => ({ type: "image", url: `data:${image.mediaType};base64,${image.data}` })),
    ...[input.origin, input.sent, input.preferences].flatMap(text => text ? codexText(text) : []),
    ...(input.text || !input.images.length ? codexText(input.text, input.plainNames ?? (input.fromUser ? [] : undefined)) : []),
  ];
}

/** A tool name as Claude Code would give it, `mcp__<server>__<tool>`, for a call to an MCP server's or nimis's tool. */
export const mcpName = (server: string, tool: string): string => `mcp__${server}__${tool}`;

/** A Codex item that is a tool call, as a reply's tool block; null for any other item. */
export function toolBlock(item: unknown): Extract<ReplyBlock, { type: "tool" }> | null {
  if (!isObj(item)) return null;
  const id = str(item.id) ?? "";
  switch (item.type) {
    case "commandExecution":
      return {
        type: "tool",
        id,
        name: "Bash",
        input: { command: shellCommand(str(item.command) ?? "") },
      };
    case "fileChange":
      return {
        type: "tool",
        id,
        name: PATCH_TOOL,
        input: {
          changes: (Array.isArray(item.changes) ? item.changes : []).filter(isObj).map((c) => {
            const kind = isObj(c.kind) ? c.kind : {};
            return {
              path: str(c.path) ?? "",
              kind: str(kind.type) ?? "update",
              ...(str(kind.move_path) && { movePath: kind.move_path }),
              diff: str(c.diff) ?? "",
            };
          }),
        },
      };
    case "mcpToolCall":
      return {
        type: "tool",
        id,
        name: mcpName(str(item.server) ?? "mcp", str(item.tool) ?? ""),
        input: item.arguments ?? {},
      };
    case "dynamicToolCall":
      if (item.namespace === inputTool.name && item.tool === "ask") {
        const questions = blockingQuestions(item.arguments);
        if (questions) return { type: "tool", id, name: QUESTION_TOOL, input: { questions } };
      }
      // nimis's own tools, in the namespace nimis gave them (its server's name).
      return {
        type: "tool",
        id,
        name: mcpName(str(item.namespace) ?? "nimis", str(item.tool) ?? ""),
        input: item.arguments ?? {},
      };
    case "webSearch": {
      const action = isObj(item.action) ? item.action : {};
      const query = str(item.query) || str(action.query) || str(action.url) || "";
      return { type: "tool", id, name: "WebSearch", input: { query } };
    }
    case "imageView":
      return {
        type: "tool",
        id,
        name: "Read",
        input: { file_path: str(item.path) ?? "" },
      };
    default:
      return null;
  }
}

/** A completed tool-call item's result. */
export function toolResult(item: Json): ToolResult | null {
  const toolId = str(item.id) ?? "";
  switch (item.type) {
    case "commandExecution": {
      const exit = typeof item.exitCode === "number" ? item.exitCode : null;
      const status = str(item.status);
      const output = str(item.aggregatedOutput) ?? "";
      const text =
        status === "declined"
          ? output || "The command was declined."
          : exit !== null && exit !== 0
            ? `${output}${output && !output.endsWith("\n") ? "\n" : ""}Exit code ${exit}`
            : output;
      return {
        toolId,
        text,
        isError: status === "failed" || status === "declined" || (exit !== null && exit !== 0),
      };
    }
    case "fileChange": {
      const status = str(item.status);
      const changes = Array.isArray(item.changes) ? item.changes.filter(isObj) : [];
      const files = changes
        .map((c) => str(c.path))
        .filter(Boolean)
        .join(", ");
      if (status === "completed")
        return {
          toolId,
          text: `Applied the patch to ${files || "no files"}.`,
          isError: false,
        };
      return {
        toolId,
        text: status === "declined" ? "The patch was declined." : "The patch failed to apply.",
        isError: true,
      };
    }
    case "mcpToolCall": {
      const error = isObj(item.error) ? str(item.error.message) : undefined;
      if (error) return { toolId, text: error, isError: true };
      const result = isObj(item.result) ? item.result : {};
      return contentResult(toolId, Array.isArray(result.content) ? result.content : [], str(item.status) === "failed");
    }
    case "dynamicToolCall": {
      const items = Array.isArray(item.contentItems) ? item.contentItems.filter(isObj) : [];
      const content = items.map((c) =>
        c.type === "inputText" ? { type: "text", text: c.text } : c.type === "inputImage" ? dataUrlImage(str(c.imageUrl)) : null,
      );
      return contentResult(toolId, content, item.success === false || str(item.status) === "failed");
    }
    case "webSearch":
      return { toolId, text: "Searched the web.", isError: false };
    case "imageView":
      if (item.error || item.success === false || (item.status != null && item.status !== "completed"))
        return { toolId, text: "Could not view the image.", isError: true };
      return { toolId, text: VIEWED_IMAGE, isError: false };
    default:
      return null;
  }
}

/** An image in a data URL as an MCP image block, or null for one that isn't. */
function dataUrlImage(url: string | undefined): Json | null {
  const m = url && /^data:([^;,]+);base64,(.*)$/s.exec(url);
  return m ? { type: "image", mimeType: m[1], data: m[2] } : null;
}

/** MCP content (text and image blocks) as a tool result; images carry their data until the backend saves them. */
function contentResult(toolId: string, content: unknown[], isError: boolean): ToolResult {
  const texts: string[] = [];
  const images: { mediaType: string; data: string }[] = [];
  for (const block of content) {
    if (!isObj(block)) continue;
    if (block.type === "text" && typeof block.text === "string") texts.push(block.text);
    else if (block.type === "image" && typeof block.data === "string")
      images.push({
        mediaType: str(block.mimeType) ?? "image/png",
        data: block.data,
      });
  }
  return {
    toolId,
    text: texts.join("\n"),
    ...(images.length && { images }),
    isError,
  };
}

const tokenCount = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;

type LimitReport = Extract<AgentEvent, { type: "plan-usage" }>;

/** A notification replaces one limit. Only the main plan keeps the legacy duration ids. */
export function rateLimitReport(rateLimits: unknown, key?: string): LimitReport | null {
  if (!isObj(rateLimits)) return null;
  const limit = key ?? rateLimits.limitId ?? "codex";
  if (typeof limit !== "string" || !limit.trim()) return null;
  const reached = rateLimits.rateLimitReachedType != null;
  const windows: UsageWindow[] = [];
  for (const window of [rateLimits.primary, rateLimits.secondary]) {
    if (!isObj(window) || typeof window.usedPercent !== "number" || !Number.isFinite(window.usedPercent)) continue;
    const minutes = typeof window.windowDurationMins === "number" ? window.windowDurationMins : null;
    const duration = minutes === 300 ? "five_hour" : minutes === 10080 ? "seven_day" : minutes ? `${minutes}_minutes` : "unknown";
    const utilization = Math.max(0, Math.min(1, window.usedPercent / 100));
    const id = limit === "codex" ? duration : `${duration}:${limit}`;
    windows.push({
      id,
      utilization,
      resetsAt: typeof window.resetsAt === "number" ? window.resetsAt * 1000 : null,
      status: reached && utilization >= 1 ? "rejected" : "allowed",
    });
  }
  return windows.length ? { type: "plan-usage", windows, complete: false, codex: {} } : null;
}

/** The keyed snapshot supersedes the legacy alias. A partial map cannot retire the main plan. */
export function initialLimitReport(response: Json, readAt: number): LimitReport | null {
  const map = response.rateLimitsByLimitId;
  const limits = new Map<string, UsageWindow[]>();
  if (isObj(map)) {
    for (const [key, value] of Object.entries(map)) {
      const report = rateLimitReport(value, key);
      if (report) limits.set(key, report.windows);
    }
  }
  const legacy = response.rateLimits;
  if (isObj(legacy) && (!limits.size || typeof legacy.limitId === "string")) {
    const report = rateLimitReport(legacy);
    const key = str(legacy.limitId) ?? "codex";
    if (report && !limits.has(key)) limits.set(key, report.windows);
  }
  if (!limits.size) return null;
  return {
    type: "plan-usage",
    windows: [...limits.values()].flat(),
    complete: isObj(map) && !!Object.keys(map).length && limits.has("codex"),
    codex: { readAt },
  };
}

/**
 * Follows one Codex thread's notifications and turns them into AgentEvents. It keeps what a turn
 * needs to report as it ends (the messages it answered, how many requests it made) and which tool
 * calls it has already stored.
 */
export class CodexEvents {
  private children = new CodexChildren();

  reviewerId(thread: unknown): string | undefined {
    return this.children.assignment(thread);
  }

  toolId(thread: unknown, id: string): string {
    return typeof thread === "string" && thread !== this.threadId ? codexItemKey(thread, id) : id;
  }

  private streaming: string | null = null;
  private stored = new Set<string>();
  private viewed = new Set<string>();
  private answers: string[] = [];
  private requests = 0;
  private failure: string | undefined;
  private turnId?: string;
  private requestContext?: { tokens: number; capacity: number };
  private contextTokens: number | undefined;
  private compactedThisTurn = false;
  /** Messages the turn closes even when it ends before Codex reports reading them. */
  private closing: string[] = [];
  /**
   * Set by the runner when the user asked for the compaction that's coming: the uuid of the /compact
   * message, which the compaction's turn answers.
   */
  compactRequested: string | null = null;

  constructor(private threadId: string | null = null) {}

  closeWithTurn(uuid: string): void {
    this.closing.push(uuid);
  }

  /** Whether the running turn has shown a message to the model: Codex reports an item for it only then. */
  hasRead(uuid: string): boolean {
    return this.answers.includes(uuid);
  }

  /** Follows a different thread (once the server has said which). */
  setThread(threadId: string, children: Iterable<ThreadEvent> = []): void {
    this.threadId = threadId;
    this.children = new CodexChildren(children, this.stored);
  }

  /** Stores an item's tool call, unless an approval or its start already did. */
  private storeTool(item: unknown): AgentEvent[] {
    const block = toolBlock(item);
    return block ? this.storeBlock(block) : [];
  }

  requestResult(thread: unknown, id: string, text: string, isError = false): AgentEvent[] {
    const toolId = this.toolId(thread, id);
    if (!this.stored.has(toolId)) return [];
    const agent = this.children.owner(thread);
    return [this.record({ kind: "tool-results", ...(agent && { agent }), results: [
      { toolId, text, isError },
    ] })];
  }

  /** An approval request can be the first sign of ongoing work on resume. */
  storeRequest(block: Extract<ReplyBlock, { type: "tool" }>, thread: unknown): AgentEvent[] {
    const resumed = this.threadId && this.children.resumeRequest(this.threadId, thread);
    const records = this.storeBlock(block, thread);
    return resumed ? [this.record(resumed), ...records] : records;
  }

  storeBlock(block: Extract<ReplyBlock, { type: "tool" }>, thread?: unknown): AgentEvent[] {
    const agent = this.children.owner(thread);
    if (typeof thread === "string" && thread !== this.threadId && !agent) return [];
    if (this.stored.has(block.id)) return [];
    this.stored.add(block.id);
    if (agent) {
      // Approval requests can precede item/started. Keep the decision input
      // available to the approval card without saving private tool arguments.
      const safe = block.name.startsWith("mcp__") ? { ...block, input: null } : block;
      return [this.record({ kind: "reply", agent, blocks: [safe] })];
    }
    return [
      { type: "stream-start", text: false },
      this.record({
        kind: "reply",
        blocks: [block],
        id: block.id,
        ...this.context(),
      }),
    ];
  }

  notification(method: string, params: unknown, capture = false): AgentEvent[] {
    if (!isObj(params)) return [];
    if (this.threadId && typeof params.threadId === "string" && (params.threadId !== this.threadId ||
        (isObj(params.item) && (params.item.type === "collabAgentToolCall" || params.item.type === "subAgentActivity")))) {
      return this.children.notification(this.threadId, params.threadId, method, params, this.stored).flatMap((record) => {
        const block = record.kind === "reply" && record.blocks[0];
        if (block && block.type === "tool" && record.agent) return this.storeBlock(block, params.threadId);
        return [this.record(record)];
      });
    }
    switch (method) {
      case "turn/started":
        this.turnId = isObj(params.turn) ? str(params.turn.id) : undefined;
        this.requestContext = undefined;
        this.answers = [];
        this.requests = 0;
        this.failure = undefined;
        this.compactedThisTurn = false;
        this.streaming = null;
        return [{ type: "turn-start" }];
      case "item/started":
        return this.itemStarted(params.item);
      case "item/agentMessage/delta":
        return this.streaming !== null && params.itemId === this.streaming && typeof params.delta === "string"
          ? [{ type: "stream-text", text: params.delta }]
          : [];
      case "item/completed":
        return this.itemCompleted(params.item, params.threadId === this.threadId && params.turnId === this.turnId ? this.turnId : undefined, capture);
      case "thread/tokenUsage/updated": {
        this.requests++;
        const report = isObj(params.tokenUsage) ? params.tokenUsage : null;
        const usage = isObj(report?.last) ? report.last : null;
        const capacity = report?.modelContextWindow;
        const current = this.threadId && params.threadId === this.threadId && this.turnId && params.turnId === this.turnId;
        if (current) {
          this.requestContext = usage && typeof usage.inputTokens === "number" && typeof capacity === "number"
            ? { tokens: usage.inputTokens, capacity } : undefined;
        }
        // A compaction reports a request with no input; the context is still the size it was.
        if (usage && typeof usage.inputTokens === "number" && usage.inputTokens > 0) this.contextTokens = usage.inputTokens;
        // Only last belongs to this request. Total may include earlier turns or a resumed session.
        if (!current || !this.turnId || !usage || !isObj(report?.total)) return [];
        const { inputTokens: input, outputTokens: output } = usage;
        const cumulative = report.total.totalTokens;
        if (!tokenCount(input) || !tokenCount(output) || !tokenCount(cumulative) || cumulative < input + output || input + output === 0) return [];
        const { cachedInputTokens, reasoningOutputTokens } = usage;
        return [{
          type: "codex-tokens", turnId: this.turnId, cumulative, input, output,
          cached: tokenCount(cachedInputTokens) && cachedInputTokens <= input ? cachedInputTokens : null,
          reasoning: tokenCount(reasoningOutputTokens) && reasoningOutputTokens <= output ? reasoningOutputTokens : null,
        }];
      }
      case "account/rateLimits/updated": {
        const report = rateLimitReport(params.rateLimits);
        return report ? [report] : [];
      }
      case "thread/compacted":
        return this.compacted();
      case "error":
        // The turn's end reports it, unless Codex is retrying.
        if (params.willRetry !== true && isObj(params.error)) this.failure = str(params.error.message);
        return [];
      case "turn/completed":
        return this.turnCompleted(params.turn);
      default:
        return [];
    }
  }

  private itemStarted(item: unknown): AgentEvent[] {
    if (!isObj(item)) return [];
    switch (item.type) {
      case "userMessage":
        if (typeof item.clientId === "string") this.answers.push(item.clientId);
        return [];
      case "agentMessage":
        this.streaming = str(item.id) ?? null;
        return [{ type: "stream-start", text: true }];
      case "reasoning":
        return [{ type: "stream-start", text: false }];
      case "contextCompaction":
        return [{ type: "compacting", active: true }];
      default:
        return this.storeTool(item);
    }
  }

  private itemCompleted(item: unknown, turnId?: string, capture = false): AgentEvent[] {
    if (!isObj(item)) return [];
    switch (item.type) {
      case "userMessage":
        // A message that started before nimis followed the thread still counts as answered.
        if (typeof item.clientId === "string" && !this.answers.includes(item.clientId)) this.answers.push(item.clientId);
        return [];
      case "agentMessage": {
        if (this.streaming === item.id) this.streaming = null;
        const text = str(item.text) ?? "";
        const optional = optionalQuestions.safeParse(item.questions).data;
        return text || optional
          ? [
              this.record({
                kind: "reply",
                blocks: [{ type: "text", text, ...(optional && { optionalQuestions: optional }) }],
                ...(turnId && this.threadId && { sessionId: this.threadId, codexTurnId: turnId }),
                ...(typeof item.phase === "string" && { phase: item.phase }),
                ...(str(item.id) && { id: item.id as string }),
                ...this.context(),
              }),
            ]
          : [];
      }
      case "reasoning": {
        const summary = (Array.isArray(item.summary) ? item.summary : [])
          .filter((s): s is string => typeof s === "string")
          .join("\n\n")
          .trim();
        return summary
          ? [
              this.record({
                kind: "reply",
                blocks: [{ type: "reasoning", text: summary }],
                ...this.context(),
              }),
            ]
          : [];
      }
      case "contextCompaction":
        return [{ type: "compacting", active: false }, ...this.compacted()];
      default: {
        const events = this.storeTool(item);
        const result = toolResult(item);
        const view = item.type === "imageView" && result && !result.isError && result.toolId;
        if (view && this.viewed.has(view)) return events;
        if (view) this.viewed.add(view);
        // Late screenshots still belong on the timeline, never among the next turn's previews.
        if (result) events.push({ type: "record", event: { kind: "tool-results", results: [result] },
          ...(capture && turnId && view && str(item.path) && { viewedImage: item.path as string }),
          ...(!turnId && result.images?.length && { lateImages: true as const }) });
        return events;
      }
    }
  }

  private compacted(): AgentEvent[] {
    if (this.compactedThisTurn) return [];
    this.compactedThisTurn = true;
    const auto = this.compactRequested === null;
    if (this.compactRequested !== null && !this.answers.includes(this.compactRequested)) this.answers.push(this.compactRequested);
    // Keep the request through turn completion so the runner recognizes a manual compact.
    return [
      this.record({
        kind: "compacted",
        auto,
        preTokens: this.contextTokens ?? null,
        postTokens: null,
      }),
    ];
  }

  private turnCompleted(turn: unknown): AgentEvent[] {
    if (!isObj(turn)) return [];
    const status = str(turn.status);
    const error = isObj(turn.error) ? str(turn.error.message) : undefined;
    const ok = status === "completed";
    // Interrupted input and accepted steers may never have reached the model.
    for (const uuid of this.closing) if (!this.answers.includes(uuid)) this.answers.push(uuid);
    this.closing = [];
    // A /compact whose turn ended without compacting (stopped, or failed) is answered all the same.
    if (this.compactRequested !== null) {
      if (!this.answers.includes(this.compactRequested)) this.answers.push(this.compactRequested);
      this.compactRequested = null;
    }
    const failure = ok ? undefined : status === "interrupted" ? "Interrupted." : (error ?? this.failure ?? "The turn failed.");
    const events: AgentEvent[] = [
      this.record({
        kind: "turn-end",
        ok,
        ...(ok && this.turnId && turn.id === this.turnId && { codexTurnId: this.turnId }),
        ...(failure !== undefined && { failure }),
        durationMs: typeof turn.durationMs === "number" ? turn.durationMs : 0,
        turns: Math.max(1, this.requests),
        sessionCostUsd: null,
        answers: this.answers,
        ...(ok && !this.compactedThisTurn && this.turnId && turn.id === this.turnId && this.requestContext && { context: this.requestContext }),
      }),
    ];
    this.turnId = undefined;
    this.answers = [];
    this.streaming = null;
    return events;
  }

  private context(): { contextTokens?: number } {
    return this.contextTokens === undefined ? {} : { contextTokens: this.contextTokens };
  }

  private record(event: AgentRecord): AgentEvent {
    return { type: "record", event };
  }
}

export const codexItemKey = (thread: unknown, id: unknown) => JSON.stringify([thread, id]);

type Child = {
  id: string;
  threadId: string;
  hasPrompt?: boolean;
  restored?: boolean;
  mixed?: boolean;
  turnOrder?: number;
  owner: string;
  ended?: "completed" | "failed" | "stopped";
  turn?: string;
  lastText?: string;
  failure?: string;
  seen: Set<string>;
};

/**
 * Codex 0.177 sends either a spawn call (whose completion only means launch)
 * or a subAgentActivity pair. Only a parent's launch can admit a child. Never
 * feed its turn, stream, accounting or reasoning into the main session.
 */
class CodexChildren {
  private children = new Map<string, Child>();
  private completedCalls = new Set<string>();
  private turnOrder = 0;
  private pending = new Map<string, { prompt: string; turnOrder: number }>();

  constructor(saved: Iterable<ThreadEvent> = [], stored = new Set<string>()) {
    // Recover only recorded assignments. A wait can supply the first report
    // after reconnect, even for a child that already sent turn/completed.
    for (const event of saved) {
      if (event.kind === "task" && event.codex) {
        const { threadId, owner } = event.codex;
        if (event.change === "started" && !event.codex.resumed) {
          const restored = this.admit(threadId, owner);
          restored.restored = restored.mixed = true;
        }
        const child = this.children.get(threadId);
        if (!child) continue;
        if (event.change === "ended") {
          child.ended = event.status === "completed" || event.status === "failed" ? event.status : "stopped";
          child.failure = event.summary;
        }
        if (event.error) child.failure = event.error;
      } else if ((event.kind === "reply" || event.kind === "tool-results") && event.agent) {
        const child = this.children.get(event.agent.slice("codex-agent:".length));
        if (!child) continue;
        if (event.kind === "tool-results") {
          for (const result of event.results) child.seen.add(result.toolId);
        } else {
          const block = event.blocks[0];
          if (block?.type === "text" && !event.phase) child.lastText = block.text;
          if (block?.type === "tool") stored.add(block.id);
        }
      }
    }
  }

  private admit(threadId: string, owner: string): Child {
    const child: Child = { id: "codex-agent:" + threadId, threadId, owner, seen: this.children.get(threadId)?.seen ?? new Set() };
    this.children.set(threadId, child);
    return child;
  }

  owner(thread: unknown): string | undefined {
    return typeof thread === "string" ? this.children.get(thread)?.id : undefined;
  }

  /** Keep timeline ownership even when we cannot safely attribute a
   * decision to one assignment for assistant watcher delivery. */
  assignment(thread: unknown): string | undefined {
    const child = typeof thread === "string" ? this.children.get(thread) : undefined;
    for (let ancestor = child; ancestor; ancestor = this.children.get(ancestor.owner)) {
      if (ancestor.mixed) return undefined;
    }
    return child?.id;
  }

  resumeRequest(root: string, thread: unknown): AgentRecord | undefined {
    const child = typeof thread === "string" ? this.children.get(thread) : undefined;
    if (child?.restored && !child.ended) return this.start(root, child, true);
  }

  private start(root: string, child: Child, resumed: boolean): AgentRecord {
    if (child.ended || child.restored) child.mixed = true;
    child.restored = false;
    child.ended = undefined;
    if (!resumed) child.lastText = child.failure = undefined;
    child.turn = undefined;
    // Display-only liveness across parent turns. Never trigger recovery or extra spending.
    return {
      kind: "task", type: "agent", change: "started", taskId: child.id, toolId: child.id, ambient: true, background: true,
      ...(child.owner !== root && { parentTaskId: this.owner(child.owner) }),
      codex: { sessionId: root, threadId: child.threadId, owner: child.owner, ...(resumed && { resumed }) },
    };
  }

  notification(root: string, thread: string, method: string, params: Json, stored: ReadonlySet<string>): AgentRecord[] {
    const parent = this.children.get(thread);
    if (thread !== root && !parent) return [];
    const out: AgentRecord[] = [];
    const identity = (child: Child) => ({ sessionId: root, threadId: child.threadId, owner: child.owner });
    const start = (child: Child, resumed = false) => out.push(this.start(root, child, resumed));
    const finish = (child: Child, status: NonNullable<Child["ended"]>, report?: string) => {
      // The child turn and the parent's wait can finish in either order.
      // A later wait may carry the only copy of the report or failure detail.
      if (status === "completed" && report && child.lastText !== report && (!child.ended || child.ended === status)) {
        child.lastText = report;
        out.push({ kind: "reply", agent: child.id, blocks: [{ type: "text", text: report }] });
      }
      if (child.ended === "failed" && status === "failed" && report && !child.failure) {
        child.failure = report;
        out.push({ kind: "task", change: "updated", taskId: child.id, codex: identity(child), error: report });
      }
      // A generic activity completion can precede the child's actual failure.
      // Closing an already finished agent, however, doesn't undo its work.
      const correction = child.ended === "completed" && (status === "failed" || (parent === child && status === "stopped"));
      if (child.ended && !correction) return;
      child.ended = status;
      if (status === "failed") child.failure = report;
      out.push({ kind: "task", change: "ended", taskId: child.id, codex: identity(child), status, summary: status === "failed" ? report : undefined });
    };

    if (parent && isObj(params.turn) && typeof params.turn.id === "string") {
      const turn = params.turn;
      if (method === "turn/started" && !parent.seen.has("turn:" + turn.id)) {
        parent.seen.add("turn:" + turn.id);
        if (parent.ended || parent.restored) start(parent, !!parent.restored && !parent.ended);
        parent.turnOrder = ++this.turnOrder;
        parent.turn = str(turn.id);
      }
      if (method === "turn/completed" && (parent.turn === turn.id || (!parent.turn && !parent.seen.has("turn:" + turn.id)))) {
        parent.seen.add("turn:" + turn.id);
        parent.turn = str(turn.id);
        if (turn.status === "completed") finish(parent, "completed");
        if (turn.status === "interrupted") finish(parent, "stopped");
        if (turn.status === "failed") finish(parent, "failed");
      }
      return out;
    }

    const item = params.item;
    const done = method === "item/completed";
    if ((!done && method !== "item/started") || !isObj(item) || !str(item.id)) return [];
    const id = item.id as string;
    const activity = item.type === "subAgentActivity";
    if (activity || item.type === "collabAgentToolCall") {
      if (!activity && item.senderThreadId != null && item.senderThreadId !== thread) return [];
      const spawning = activity ? item.kind === "started" : item.tool === "spawnAgent";
      const call = codexItemKey(thread, activity ? ["activity", item.kind, id] : id);
      if (this.completedCalls.has(call)) return [];
      // Follow-ups can mix a direct request into delegated work before the
      // dispatch acknowledgment. Descendants must inherit that ambiguity.
      const receivers = Array.isArray(item.receiverThreadIds) ? item.receiverThreadIds : [];
      if (item.tool === "followupTask" || (activity && item.kind === "interacted")) {
        for (const target of activity ? [item.agentThreadId] : receivers) {
          const child = typeof target === "string" ? this.children.get(target) : undefined;
          if (child?.owner === thread) child.mixed = true;
        }
      }
      if (!done && !spawning && item.tool !== "followupTask") return [];
      if (!done && !activity) {
        if (!this.pending.has(call)) this.pending.set(call, { prompt: str(item.prompt) || "", turnOrder: this.turnOrder });
        return [];
      }
      if (done || (activity && str(item.agentThreadId))) this.completedCalls.add(call);
      const pending = this.pending.get(call);
      const prompt = str(item.prompt) || pending?.prompt || "";
      this.pending.delete(call);
      const states = isObj(item.agentsStates) ? item.agentsStates : {};
      const targets = activity ? [item.agentThreadId] : receivers.length && (spawning || item.tool === "followupTask") ? receivers : Object.keys(states);
      const failed = !activity && (item.status === "failed" || item.status === "interrupted");
      if (spawning && failed && !targets.length) targets.push(call);
      for (const target of targets) {
        if (typeof target !== "string" || !target || target === root) continue;
        let child = this.children.get(target);
        if (!child && spawning) {
          child = this.admit(target, thread);
          child.hasPrompt = !!prompt;
          const description = str(item.agentPath) || prompt.trim().split("\n")[0].slice(0, 120) || "Codex agent";
          out.push({ kind: "reply", agent: parent?.id, blocks: [{ type: "tool", name: "Agent", id: child.id, input: { prompt, description } }] });
          start(child);
        }
        if (!child || child.owner !== thread) continue;
        if (spawning && prompt && !child.hasPrompt) {
          child.hasPrompt = true;
          out.push({ kind: "task", taskId: child.id, change: "progress", prompt });
        }
        const state = states[target];
        const status = isObj(state) ? state.status : undefined;
        const message = isObj(state) ? str(state.message) : undefined;
        const followup = item.tool === "followupTask" && item.status === "completed" && receivers.includes(target);
        // A quick child can finish before the parent acknowledges dispatch.
        const observed = followup && pending && (child.turnOrder ?? 0) > pending.turnOrder;
        // A stale wait snapshot cannot reopen a finished assignment.
        const resumed = !!child.restored && !child.ended && !followup &&
          ((activity && spawning) || status === "running" || status === "pendingInit");
        if (!observed && (child.ended || child.restored) && ((activity && spawning) || followup || resumed)) {
          start(child, resumed);
          if (activity) child.turnOrder = ++this.turnOrder;
        }
        if (followup && prompt) {
          out.push({ kind: "tool-results", agent: child.id, results: [], texts: [prompt], ...(observed && { beforeActivity: true }) });
        }
        if (status === "errored" || (status === "notFound" && !child.ended) || (spawning && item.status === "failed")) finish(child, "failed", message);
        else if (status === "interrupted" || status === "shutdown" || (activity && item.kind === "interrupted") || (spawning && failed)) finish(child, "stopped");
        else if (status === "completed" || (activity && item.kind === "completed")) finish(child, "completed", message);
      }
      return out;
    }
    if (!parent) return [];
    // The blocking dynamic question tool is restricted to the root turn.
    if (item.type === "dynamicToolCall" && item.namespace === inputTool.name && item.tool === "ask") return [];
    const toolId = codexItemKey(thread, id);
    // The parent may report completion before the final child tool result.
    // Fold it into an existing call only, even across a follow-up boundary.
    const block = toolBlock(item);
    const lateResult = done && stored.has(toolId) && !!block;
    if (!lateResult && params.turnId && parent.turn !== params.turnId &&
        (parent.turn || parent.seen.has("turn:" + params.turnId))) return [];
    if (!lateResult && parent.ended && !(parent.ended === "completed" && item.type === "agentMessage")) return [];
    const agent = parent.id;
    if (parent.seen.has(toolId)) return [];
    // A fresh start confirms ongoing work. A replayed completion alone does not.
    if (!done && parent.restored && !stored.has(toolId) && (block || (item.type === "agentMessage" && !item.moderation))) start(parent, true);
    if (done) {
      parent.seen.add(toolId);
      if (item.type === "agentMessage" && !item.moderation && str(item.text) && (item.phase == null || item.phase === "commentary" || item.phase === "final_answer" || item.phase === "partial_answer")) {
        const phase = item.phase === "commentary" || item.phase === "partial_answer" ? item.phase : undefined;
        if (!phase && (parent.ended || parent.restored) && parent.lastText === item.text) return [];
        if (!phase) parent.lastText = str(item.text);
        out.push({ kind: "reply", agent, ...(phase && { phase }), blocks: [{ type: "text", text: String(item.text) }] });
      }
    }
    // Show ordinary workspace activity. Never copy raw MCP inputs, output
    // envelopes, user context or private provider fields into the child chat.
    if (!block) return out;
    const external = item.type === "mcpToolCall" || item.type === "dynamicToolCall";
    out.push({ kind: "reply", agent, blocks: [{ ...block, id: toolId }] });
    if (external) {
      if (done) {
        const isError = item.status === "failed" || item.success === false || !!item.error;
        out.push({ kind: "tool-results", agent, results: [{ toolId, isError, text: isError ? "Tool failed." : "Tool finished." }] });
      }
    } else {
      const result = done && toolResult(item);
      if (result) out.push({ kind: "tool-results", agent, results: [{ ...result, toolId }] });
    }
    return out;
  }
}
