// Turns a thread's stored events into the rows the timeline renders. Kept free of React so it
// can be unit tested; Timeline.tsx renders the result.

import {
  formatPercent,
  formatShare,
  type PlanUsage,
  resultFailed,
  resultFailure,
  type StoredEvent,
  type ThreadLink,
  tightestWindow,
  toolResultText,
  usageWindowLabel,
} from "@shared/types";

type Block = { type: string; [key: string]: unknown };
type SdkMessage = { type: string; subtype?: string; message?: { content?: string | Block[] }; [key: string]: unknown };

export type ToolItem = {
  key: string;
  id: string;
  name: string;
  input: unknown;
  result?: { text: string; isError: boolean };
  /** The user denied this call. */
  denied: boolean;
};

/** A rendered row. Tool results are folded into the call they answer, and adjacent calls are grouped. */
export type Item =
  | { kind: "user"; key: string; text: string }
  | { kind: "assistant-text"; key: string; text: string }
  | { kind: "tools"; key: string; tools: ToolItem[] }
  | { kind: "setup"; key: string; lines: { stream: string; text: string }[]; failed: boolean }
  /** An issue, PR or ticket was linked to the thread here; `link` is how it was then. */
  | { kind: "linked"; key: string; link: ThreadLink }
  /** nimis settled the thread because its PRs were merged or closed; `links` are its PR links then. */
  | { kind: "auto-settled"; key: string; links: ThreadLink[] }
  /** `setup` is true for a failure to create or set up the worktree. */
  | { kind: "error"; key: string; text: string; setup: boolean }
  /** nimis restarted during the turn and picked it up again. */
  | { kind: "resumed"; key: string }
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

export function buildItems(events: StoredEvent[]): Item[] {
  const items: Item[] = [];
  const tools = new Map<string, ToolItem>();
  const denied = new Set<string>();
  let stopped = false;
  let usage: PlanUsage | null = null;
  let shares: Record<string, number> = {};

  const pushTool = (tool: ToolItem) => {
    const last = items[items.length - 1];
    if (last?.kind === "tools") last.tools.push(tool);
    else items.push({ kind: "tools", key: tool.key, tools: [tool] });
  };

  for (const { seq, event } of events) {
    const key = String(seq);
    switch (event.kind) {
      case "user":
        items.push({ kind: "user", key, text: event.text });
        break;
      case "interrupted":
        stopped = true;
        break;
      case "resumed":
        items.push({ kind: "resumed", key });
        break;
      case "linked":
        items.push({ kind: "linked", key, link: event.link });
        break;
      case "auto-settled":
        items.push({ kind: "auto-settled", key, links: event.links });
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
        // Subagent traffic would interleave with the main thread; it gets its own view later.
        if (m.parent_tool_use_id) break;
        if (m.type === "assistant" && Array.isArray(m.message?.content)) {
          m.message.content.forEach((block, i) => {
            if (block.type === "text" && String(block.text).trim()) {
              items.push({ kind: "assistant-text", key: `${key}.${i}`, text: String(block.text) });
            } else if (block.type === "tool_use") {
              const id = String(block.id);
              const tool: ToolItem = { key: `${key}.${i}`, id, name: String(block.name), input: block.input, denied: denied.has(id) };
              tools.set(id, tool);
              pushTool(tool);
            }
          });
        } else if (m.type === "user" && Array.isArray(m.message?.content)) {
          for (const block of m.message.content) {
            if (block.type !== "tool_result") continue;
            const tool = tools.get(String(block.tool_use_id));
            if (tool) tool.result = { text: toolResultText(block.content), isError: Boolean(block.is_error) };
          }
        } else if (m.type === "result") {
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
  return items;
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
