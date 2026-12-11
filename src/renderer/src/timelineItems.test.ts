import { describe, expect, it } from "vitest";
import type { StoredEvent, ThreadEvent } from "@shared/types";
import { buildItems, currentTurnStart, toolCallState, turnSpend } from "./timelineItems";

function stored(...events: ThreadEvent[]): StoredEvent[] {
  return events.map((event, i) => ({ seq: i + 1, threadId: "t", at: 0, event }));
}

const sdk = (message: Record<string, unknown>): ThreadEvent => ({ kind: "sdk", message: { parent_tool_use_id: null, ...message } });
const toolUse = (id: string, name = "Bash", parent: string | null = null) =>
  sdk({ type: "assistant", parent_tool_use_id: parent, message: { content: [{ type: "tool_use", id, name, input: { command: "ls" } }] } });
const toolResult = (id: string, content: string, isError = false) =>
  sdk({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content, is_error: isError }] } });
const result = (fields: Record<string, unknown>) => sdk({ type: "result", duration_ms: 1000, num_turns: 1, total_cost_usd: 0.01, ...fields });

describe("buildItems", () => {
  it("shows a row where something was linked, as it was then", () => {
    const link = {
      id: "l",
      threadId: "t",
      kind: "github-pr" as const,
      ref: "acme/app#12",
      url: "https://github.com/acme/app/pull/12",
      role: "reviewing" as const,
      source: "auto" as const,
      title: null,
      state: null,
      createdAt: 0,
      updatedAt: 0,
    };
    const items = buildItems(stored(toolUse("a"), toolResult("a", "ok"), { kind: "linked", link }, toolUse("b")));
    expect(items.map((i) => i.kind)).toEqual(["tools", "linked", "tools"]);
    expect(items[1]).toEqual({ kind: "linked", key: "3", link });
    // And where nimis settled the thread because its PRs were done.
    const merged = { ...link, state: "merged" };
    const settled = buildItems(stored(toolUse("a"), { kind: "auto-settled", links: [merged] }));
    expect(settled.at(-1)).toEqual({ kind: "auto-settled", key: "2", links: [merged] });
  });

  it("gives a turn's summary the usage recorded for it, and no later turn's", () => {
    const usage = { windows: [{ id: "five_hour", utilization: 0.42, resetsAt: null, status: "allowed" }], at: 1 };
    const items = buildItems(stored({ kind: "usage", usage, shares: { five_hour: 0.01 } }, result({ subtype: "success" }), result({ subtype: "success" })));
    const results = items.flatMap((i) => (i.kind === "result" ? [i] : []));
    expect(results.map((i) => [i.usage, i.shares])).toEqual([
      [usage, { five_hour: 0.01 }],
      [null, {}],
    ]);
  });

  it("marks setup as failed when a setup error follows it, with or without stderr", () => {
    const items = buildItems(
      stored(
        { kind: "user", text: "go" },
        { kind: "setup", stream: "info", text: "Running setup script…" },
        { kind: "setup", stream: "stdout", text: "installing\n" },
        { kind: "error", text: "Setup script exited with code 1.", during: "setup" },
      ),
    );
    expect(items.find((i) => i.kind === "setup")).toMatchObject({ failed: true });
  });

  it("doesn't blame setup for a session that fails right after it", () => {
    const items = buildItems(
      stored({ kind: "setup", stream: "info", text: "Setup script finished." }, { kind: "error", text: "Claude Code couldn't be started." }),
    );
    expect(items.find((i) => i.kind === "setup")).toMatchObject({ failed: false });
  });

  it("marks setup as succeeded when the session starts after it", () => {
    const items = buildItems(stored({ kind: "setup", stream: "info", text: "Creating worktree" }, sdk({ type: "system", subtype: "init" })));
    expect(items.find((i) => i.kind === "setup")).toMatchObject({ failed: false });
  });

  it("shows a denied tool call as denied, whatever reason the user gave", () => {
    const items = buildItems(stored(toolUse("a"), { kind: "denied", toolUseId: "a" }, toolResult("a", "use rg instead", true)));
    const group = items.find((i) => i.kind === "tools");
    expect(group?.kind === "tools" && toolCallState(group.tools[0], false, false)).toBe("output-denied");
  });

  it("shows a call as denied when the denial was recorded before the call", () => {
    const items = buildItems(stored({ kind: "denied", toolUseId: "a" }, toolUse("a")));
    const group = items.find((i) => i.kind === "tools");
    expect(group?.kind === "tools" && toolCallState(group.tools[0], false, false)).toBe("output-denied");
  });

  it("keeps a running tool call live when the user sends a follow-up mid-turn", () => {
    const items = buildItems(stored({ kind: "user", text: "go" }, result({ subtype: "success" }), { kind: "user", text: "next" }, toolUse("a"), { kind: "user", text: "and also" }));
    const index = items.findIndex((i) => i.kind === "tools");
    // The tools come after the last result, so they belong to the turn in progress.
    expect(index).toBeGreaterThan(currentTurnStart(items));
  });

  it("ends a turn at a crash or restart, so its unfinished tool calls aren't live in the next turn", () => {
    const items = buildItems(stored({ kind: "user", text: "go" }, toolUse("a"), { kind: "error", text: "nimis quit during this turn." }, { kind: "user", text: "again" }));
    const index = items.findIndex((i) => i.kind === "tools");
    expect(index).toBeLessThan(currentTurnStart(items));
  });

  it("ends the part of a turn before a restart at the resume, while keeping later tool calls live", () => {
    const items = buildItems(stored({ kind: "user", text: "go" }, toolUse("a"), { kind: "resumed", uuid: "n", covers: ["u"] }, toolUse("b")));
    const tools = items.flatMap((item, i) => (item.kind === "tools" ? [i] : []));
    expect(items.map((i) => i.kind)).toEqual(["user", "tools", "resumed", "tools"]);
    expect(tools[0]).toBeLessThan(currentTurnStart(items));
    expect(tools[1]).toBeGreaterThan(currentTurnStart(items));
  });

  it("doesn't end a turn at a setup failure", () => {
    const items = buildItems(stored({ kind: "error", text: "Setup script exited with code 1.", during: "setup" }));
    expect(currentTurnStart(items)).toBe(-1);
  });

  it("shows a tool error as an error", () => {
    const items = buildItems(stored(toolUse("a"), toolResult("a", "command not found", true)));
    const group = items.find((i) => i.kind === "tools");
    expect(group?.kind === "tools" && toolCallState(group.tools[0], false, false)).toBe("output-error");
  });

  it("shows a call with no result as running while the turn is live, and interrupted after", () => {
    const items = buildItems(stored(toolUse("a")));
    const group = items.find((i) => i.kind === "tools");
    if (group?.kind !== "tools") throw new Error("no tool group");
    expect(toolCallState(group.tools[0], false, true)).toBe("input-available");
    expect(toolCallState(group.tools[0], false, false)).toBe("interrupted");
    expect(toolCallState(group.tools[0], true, false)).toBe("approval-requested");
  });

  it("groups adjacent tool calls and keeps subagent traffic out", () => {
    const items = buildItems(stored(toolUse("a"), toolUse("b", "Edit"), toolUse("child", "Glob", "b"), toolResult("a", "ok")));
    const groups = items.filter((i) => i.kind === "tools");
    expect(groups).toHaveLength(1);
    expect(groups[0].kind === "tools" && groups[0].tools.map((t) => t.id)).toEqual(["a", "b"]);
  });

  it("labels results: done, stopped, failed, and an API error", () => {
    const items = buildItems(
      stored(
        result({ subtype: "success", is_error: false }),
        { kind: "interrupted" },
        result({ subtype: "error_during_execution", is_error: true }),
        result({ subtype: "error_during_execution", is_error: true }),
        result({ subtype: "success", is_error: true, result: "API Error: 529 Overloaded" }),
      ),
    );
    const results = items.filter((i) => i.kind === "result");
    expect(results.map((r) => r.kind === "result" && [r.label, r.ok, r.stopped])).toEqual([
      ["Done", true, false],
      ["Stopped", false, true],
      ["Failed (error during execution)", false, false],
      ["Failed (API error: 529 Overloaded)", false, false],
    ]);
  });
});

describe("usage events stored without shares", () => {
  it("still render a summary", () => {
    // The first version of plan usage left `shares` out when there was no estimate.
    const usage = { windows: [{ id: "five_hour", utilization: 0.42, resetsAt: null, status: "allowed" }], at: 1 };
    const items = buildItems(stored({ kind: "usage", usage }, result({ subtype: "success" })));
    const item = items.find((i) => i.kind === "result");
    // With no estimate there's nothing to say about the turn's own usage.
    expect(item?.kind === "result" && turnSpend(item)).toBeNull();
  });
});

describe("turnSpend", () => {
  const base = { kind: "result" as const, key: "1", ok: true, stopped: false, label: "Done", durationMs: 1000, costUsd: 1.234, turns: 1 };
  const window = (id: string, utilization: number) => ({ id, utilization, resetsAt: null, status: "allowed" });
  const usage = { windows: [window("seven_day", 0.15), window("five_hour", 0.74)], at: 0 };

  it("shows the session's cost without plan usage", () => {
    expect(turnSpend({ ...base, usage: null, shares: {} })).toEqual({ text: "$1.23 total", estimated: false });
  });

  it("shows nothing on a plan until there's an estimate for the limit closest to running out", () => {
    // An estimate for another limit doesn't count.
    expect(turnSpend({ ...base, usage, shares: { seven_day: 0.001 } })).toBeNull();
  });

  it("shows the turn's estimated share of that limit, without how full it is", () => {
    expect(turnSpend({ ...base, usage, shares: { five_hour: 0.006 } })).toEqual({ text: "~0.6% of 5-hour limit", estimated: true });
    expect(turnSpend({ ...base, usage, shares: { five_hour: 0.1234 } })?.text).toBe("~12% of 5-hour limit");
    expect(turnSpend({ ...base, usage, shares: { five_hour: 0.0004 } })?.text).toBe("<0.1% of 5-hour limit");
  });
});
