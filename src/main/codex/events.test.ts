import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { usageStopFor, usageWindowLabel } from "@shared/types";
import { applyPlanUsage } from "../usage";
import type { AgentEvent } from "../runner";
import { CodexEvents, initialLimitReport, rateLimitReport, shellCommand, toolBlock, toolResult } from "./events";

/** A real turn's notifications, recorded from Codex's app server: a command, a call to nimis's list_threads, and two messages. */
const recorded = readFileSync(join(__dirname, "fixtures", "turn.jsonl"), "utf8")
  .trim()
  .split("\n")
  .map((line) => JSON.parse(line) as { method: string; params: unknown });

const turnIdentity = { codexTurnId: "01a26bea-e8fd-7ad1-bda6-0443a9f8f463" };
const THREAD = "01a26bea-e8cd-78d2-8f03-05bb9016f655";

function play(events: CodexEvents, notifications: { method: string; params: unknown }[]): AgentEvent[] {
  return notifications.flatMap(({ method, params }) => events.notification(method, params));
}

const records = (events: AgentEvent[]) => events.flatMap((e) => (e.type === "record" ? [e.event] : []));

describe("CodexEvents on a recorded turn", () => {
  const events = play(new CodexEvents(THREAD), recorded);

  it("reports the last request each time, without adding cumulative, cached or reasoning tokens", () => {
    const requests = events.filter((e) => e.type === "codex-tokens");
    expect(requests).toMatchObject([
      { input: 11238, output: 153, cached: 0, reasoning: 21, cumulative: 11391 },
      { input: 11416, output: 22, cached: 11008, reasoning: 0, cumulative: 22829 },
      { input: 11471, output: 23, cumulative: 34323 },
    ]);
  });

  it("retains optional Codex questions without interpreting ordinary prose", () => {
    const source = new CodexEvents(THREAD);
    const reply = (text: string, questions?: unknown) => records(source.notification("item/completed", {
      threadId: THREAD, turnId: "active", item: { type: "agentMessage", text, questions },
    }));
    const text = "Which?\n- A\n- B";
    const questions = [{ title: "Which?", options: ["A", "B"] }, { title: "Why?" }];
    expect(reply(text)).toEqual([{ kind: "reply", blocks: [{ type: "text", text }] }]);
    source.notification("turn/started", { threadId: THREAD, turn: { id: "active" } });
    expect(reply(text, questions)).toMatchObject([{ sessionId: THREAD, codexTurnId: "active", blocks: [{ text, optionalQuestions: questions }] }]);
    expect(reply("", [{ title: "Which?", options: [" ", " B "] }, { title: "Why?", options: [""] }])).toMatchObject([
      { blocks: [{ optionalQuestions: [{ title: "Which?", options: ["B"] }, { title: "Why?", options: [] }] }] },
    ]);
    expect(reply("", questions)).toMatchObject([{ blocks: [{ optionalQuestions: questions }] }]);
  });

  it("stores what the turn did, in order", () => {
    expect(records(events)).toEqual([
      { kind: "reply", phase: "commentary", sessionId: THREAD, ...turnIdentity, blocks: [{ type: "text", text: "I’ll read `a.txt`, then check the available threads, and summarize both in one sentence." }], id: expect.any(String) },
      { kind: "reply", blocks: [{ type: "tool", id: "exec-31f05447-bc2d-4893-8cef-b951571be83d", name: "Bash", input: { command: "cat a.txt" } }], id: "exec-31f05447-bc2d-4893-8cef-b951571be83d" },
      { kind: "tool-results", results: [{ toolId: "exec-31f05447-bc2d-4893-8cef-b951571be83d", text: "hello\n", isError: false }] },
      {
        kind: "reply",
        blocks: [{ type: "tool", id: "exec-1bec30f8-55ff-416f-968e-cf6d02b0bda3", name: "mcp__nimis__list_threads", input: {} }],
        id: "exec-1bec30f8-55ff-416f-968e-cf6d02b0bda3",
        contextTokens: 11238,
      },
      { kind: "tool-results", results: [{ toolId: "exec-1bec30f8-55ff-416f-968e-cf6d02b0bda3", text: "nimis says: 3 threads are running.", isError: false }] },
      { kind: "reply", phase: "final_answer", sessionId: THREAD, ...turnIdentity, blocks: [{ type: "text", text: "`a.txt` said “hello,” and the thread list said 3 threads are running." }], id: expect.any(String), contextTokens: 11416 },
      { kind: "turn-end", ok: true, ...turnIdentity, context: { tokens: 11471, capacity: 258400 }, durationMs: 9141, turns: 3, sessionCostUsd: null, answers: ["nimis-uuid-1"] },
    ]);
  });

  it("starts the turn, then streams each message's text as it's written", () => {
    expect(events[0]).toEqual({ type: "turn-start" });
    const streamed = events.filter((e) => e.type === "stream-text").map((e) => (e as { text: string }).text);
    expect(streamed.join("")).toBe(
      "I’ll read `a.txt`, then check the available threads, and summarize both in one sentence." + "`a.txt` said “hello,” and the thread list said 3 threads are running.",
    );
    expect(events.filter((e) => e.type === "stream-start" && e.text)).toHaveLength(2);
  });

  it("reports the plan's limits as nimis's 5-hour and weekly windows", () => {
    const usage = events.find((e) => e.type === "plan-usage");
    expect(usage).toEqual({
      type: "plan-usage",
      complete: false, codex: {},
      windows: [
        { id: "five_hour", utilization: 0, resetsAt: 1797124888000, status: "allowed" },
        { id: "seven_day", utilization: 0, resetsAt: 1797711688000, status: "allowed" },
      ],
    });
  });

  it("scopes live notifications to their limit, treating legacy ids as the main plan", () => {
    const update = (limitId: string | null) => ({
      method: "account/rateLimits/updated",
      params: { rateLimits: { limitId, primary: { usedPercent: 5, windowDurationMins: 10080, resetsAt: 100 }, secondary: null, planType: "prolite" } },
    });
    const weekly = [{ id: "seven_day", utilization: 0.05, resetsAt: 100_000, status: "allowed" }];
    expect(play(new CodexEvents("t"), [update("codex")])).toEqual([{ type: "plan-usage", complete: false, codex: {}, windows: weekly }]);
    expect(play(new CodexEvents("t"), [update(null)])).toEqual([{ type: "plan-usage", complete: false, codex: {}, windows: weekly }]);
    expect(play(new CodexEvents("t"), [update("codex_other")])).toEqual([
      { type: "plan-usage", complete: false, codex: {}, windows: [{ ...weekly[0], id: "seven_day:codex_other" }] },
    ]);
  });

  it("ignores another thread's notifications, but not the account's limits", () => {
    expect(play(new CodexEvents("some-other-thread"), recorded).every((e) => e.type === "plan-usage")).toBe(true);
  });
});

describe("CodexEvents", () => {
  const turn = (status: string, extra: Record<string, unknown> = {}) => ({ method: "turn/completed", params: { threadId: "t", turn: { id: "u", status, durationMs: 5, ...extra } } });

  it("ends a failed turn with Codex's error, and a stopped one as interrupted", () => {
    const events = new CodexEvents("t");
    expect(records(play(events, [{ method: "turn/started", params: { threadId: "t", turn: { id: "u" } } }, turn("failed", { error: { message: "Usage limit reached." } })]))).toEqual([
      expect.objectContaining({ kind: "turn-end", ok: false, failure: "Usage limit reached." }),
    ]);
    expect(records(play(events, [turn("interrupted")]))).toEqual([expect.objectContaining({ kind: "turn-end", ok: false, failure: "Interrupted." })]);
  });

  it("falls back to the error notification that wasn't going to be retried", () => {
    const events = new CodexEvents("t");
    const out = play(events, [
      { method: "error", params: { threadId: "t", willRetry: true, error: { message: "Reconnecting…" } } },
      { method: "error", params: { threadId: "t", willRetry: false, error: { message: "Stream disconnected." } } },
      turn("failed"),
    ]);
    expect(records(out)).toEqual([expect.objectContaining({ ok: false, failure: "Stream disconnected." })]);
  });

  it("doesn't fail a turn with an error Codex was going to retry", () => {
    const events = new CodexEvents("t");
    const out = play(events, [{ method: "error", params: { threadId: "t", willRetry: true, error: { message: "Reconnecting…" } } }, turn("failed")]);
    expect(records(out)).toEqual([expect.objectContaining({ ok: false, failure: "The turn failed." })]);
  });

  it("stores a tool call once, whether an approval or its start comes first", () => {
    const events = new CodexEvents("t");
    const item = { type: "commandExecution", id: "c1", command: "/bin/zsh -lc 'rm -rf build'", status: "inProgress" };
    expect(records(events.storeBlock(toolBlock(item)!))).toHaveLength(1);
    expect(records(play(events, [{ method: "item/started", params: { threadId: "t", item } }]))).toEqual([]);
    const done = play(events, [{ method: "item/completed", params: { threadId: "t", item: { ...item, status: "declined", aggregatedOutput: null, exitCode: null } } }]);
    expect(records(done)).toEqual([{ kind: "tool-results", results: [{ toolId: "c1", text: "The command was declined.", isError: true }] }]);
  });

  it("counts a compaction the user asked for as answering their /compact", () => {
    const events = new CodexEvents("t");
    events.compactRequested = "compact-uuid";
    const out = play(events, [
      { method: "turn/started", params: { threadId: "t", turn: { id: "u" } } },
      { method: "thread/tokenUsage/updated", params: { threadId: "t", tokenUsage: { last: { inputTokens: 0 } } } },
      { method: "item/started", params: { threadId: "t", item: { type: "contextCompaction", id: "k" } } },
      { method: "item/completed", params: { threadId: "t", item: { type: "contextCompaction", id: "k" } } },
      { method: "thread/compacted", params: { threadId: "t" } },
      turn("completed"),
    ]);
    expect(out.filter((e) => e.type === "compacting")).toEqual([
      { type: "compacting", active: true },
      { type: "compacting", active: false },
    ]);
    expect(records(out)).toEqual([
      { kind: "compacted", auto: false, preTokens: null, postTokens: null },
      expect.objectContaining({ kind: "turn-end", ok: true, answers: ["compact-uuid"] }),
    ]);
  });

  it("stores reasoning summaries, and leaves out reasoning without one", () => {
    const events = new CodexEvents("t");
    const out = play(events, [
      { method: "item/completed", params: { threadId: "t", item: { type: "reasoning", id: "r1", summary: [], content: [] } } },
      { method: "item/completed", params: { threadId: "t", item: { type: "reasoning", id: "r2", summary: ["**Planning**", "Read the file first."], content: [] } } },
    ]);
    expect(records(out)).toEqual([{ kind: "reply", blocks: [{ type: "reasoning", text: "**Planning**\n\nRead the file first." }] }]);
  });
});

describe("toolBlock and toolResult", () => {
  it("shows a patch as one ApplyPatch call with each file's diff", () => {
    const item = {
      type: "fileChange",
      id: "p1",
      status: "completed",
      changes: [
        { path: "/w/a.ts", kind: { type: "update", move_path: "/w/b.ts" }, diff: "@@ -1 +1 @@\n-a\n+b\n" },
        { path: "/w/new.ts", kind: { type: "add" }, diff: "hello\n" },
      ],
    };
    expect(toolBlock(item)).toEqual({
      type: "tool",
      id: "p1",
      name: "ApplyPatch",
      input: {
        changes: [
          { path: "/w/a.ts", kind: "update", movePath: "/w/b.ts", diff: "@@ -1 +1 @@\n-a\n+b\n" },
          { path: "/w/new.ts", kind: "add", diff: "hello\n" },
        ],
      },
    });
    expect(toolResult(item)).toEqual({ toolId: "p1", text: "Applied the patch to /w/a.ts, /w/new.ts.", isError: false });
  });

  it("flags a command that exited with an error", () => {
    expect(toolResult({ type: "commandExecution", id: "c", status: "failed", aggregatedOutput: "nope", exitCode: 2 })).toEqual({ toolId: "c", text: "nope\nExit code 2", isError: true });
  });

  it("keeps an MCP tool's images, and its error", () => {
    expect(toolResult({ type: "mcpToolCall", id: "m", status: "completed", result: { content: [{ type: "text", text: "hi" }, { type: "image", data: "AAAA", mimeType: "image/png" }] }, error: null })).toEqual({
      toolId: "m",
      text: "hi",
      images: [{ mediaType: "image/png", data: "AAAA" }],
      isError: false,
    });
    expect(toolResult({ type: "mcpToolCall", id: "m", status: "failed", result: null, error: { message: "Timed out." } })).toEqual({ toolId: "m", text: "Timed out.", isError: true });
    expect(toolBlock({ type: "mcpToolCall", id: "m", server: "github", tool: "get_issue", arguments: { n: 1 } })).toMatchObject({ name: "mcp__github__get_issue", input: { n: 1 } });
  });

  it("reads a nimis tool's image from its data URL", () => {
    expect(toolResult({ type: "dynamicToolCall", id: "d", success: true, contentItems: [{ type: "inputImage", imageUrl: "data:image/jpeg;base64,QUJD" }] })).toEqual({
      toolId: "d",
      text: "",
      images: [{ mediaType: "image/jpeg", data: "QUJD" }],
      isError: false,
    });
  });
});

describe("shellCommand", () => {
  it("shows the command inside the login shell Codex wraps it in", () => {
    expect(shellCommand("/bin/zsh -lc 'cat a.txt'")).toBe("cat a.txt");
    expect(shellCommand(`/bin/bash -lc 'echo '\\''hi'\\'''`)).toBe("echo 'hi'");
    expect(shellCommand('/bin/zsh -lc "echo \\"hi\\""')).toBe('echo "hi"');
    expect(shellCommand("git status")).toBe("git status");
  });
});

describe("rateLimitReport", () => {
  const week = (usedPercent: number, resetsAt = 100) => ({ usedPercent, resetsAt, windowDurationMins: 10080 });
  const live = (limitId: string | undefined, percent: number, resetsAt?: number) =>
    rateLimitReport({ limitId, primary: week(percent, resetsAt) })!;

  it.each([true, false])("isolates overlapping limits in either order (main first %s)", (mainFirst) => {
    const main = live("codex", 91);
    const other = live("spark", 10);
    const first = applyPlanUsage(null, mainFirst ? main : other, 1);
    const usage = applyPlanUsage(first, mainFirst ? other : main, 2)!;
    expect(usage.windows).toHaveLength(2);
    expect(usageStopFor("codex", usage, 90, 3)).toMatchObject({ window: { utilization: 0.91 }, liftsAt: 100000 });
    const high = applyPlanUsage(usage, live("spark", 99, 200), 4)!;
    expect(high.windows.find((w) => w.id === "seven_day")?.readings).toHaveLength(1);
    expect(usageStopFor("codex", high, 90, 5)?.liftsAt).toBe(100000);
    expect(usageStopFor("codex", high, 90, 100000)).toBeNull();
    const reset = applyPlanUsage(high, live(undefined, 3, 300), 100001)!;
    expect(usageStopFor("codex", reset, 90, 100002)).toBeNull();
    expect(applyPlanUsage(reset, live("codex", 99), 100003)).toBeNull();
    expect(usageWindowLabel("seven_day:spark")).toBe("Weekly (spark)");
  });

  it("keeps live values ahead of delayed reads, drops retired buckets and replaces only the updated limit", () => {
    const prior = applyPlanUsage(null, live("gone", 99), 1);
    const current = applyPlanUsage(prior, live("codex", 91), 3);
    const read = initialLimitReport({ rateLimitsByLimitId: {
      codex: { primary: week(1) },
      spark: { primary: week(10), secondary: { usedPercent: 90, windowDurationMins: 300 } },
    } }, 2)!;
    const usage = applyPlanUsage(current, read, 4)!;
    expect(usage.windows.map((w) => w.id)).toEqual(["seven_day", "seven_day:spark", "five_hour:spark"]);
    const next = applyPlanUsage(usage, live("spark", 20), 5)!;
    expect(next.windows.map((w) => w.utilization)).toEqual([0.91, 0.2]);
    expect(next.windows[1].readings?.map((r) => r.utilization)).toEqual([0.1, 0.2]);
  });

  it("ignores a stale five-hour period without losing a current weekly stop in the same report", () => {
    const report = (usedPercent: number, resetsAt: number) => rateLimitReport({
      primary: { usedPercent: 30, resetsAt, windowDurationMins: 300 },
      secondary: week(usedPercent, 300),
    })!;
    const prior = applyPlanUsage(null, report(89, 200), 100001);
    const next = applyPlanUsage(prior, report(91, 100), 100002);
    expect(usageStopFor("codex", next, 90, 100003)?.window.utilization).toBe(0.91);
    expect(next?.windows.find((w) => w.id === "five_hour")?.resetsAt).toBe(200000);
  });

  it("does not restore a retired bucket from an earlier startup request", () => {
    const codex = { primary: week(20) };
    const old = initialLimitReport({ rateLimitsByLimitId: { spark: { primary: week(99) }, codex } }, 1)!;
    const recent = initialLimitReport({ rateLimitsByLimitId: { codex } }, 2)!;
    const current = applyPlanUsage(null, recent, 3);
    expect(applyPlanUsage(current, old, 4)).toBeNull();
    expect(applyPlanUsage(current, { ...old, codex: { readAt: 2 } }, 4)).toBeNull();
  });

  it("does not date a persisted legacy week by a newer unrelated update", () => {
    const previous = { at: 1, windows: live(undefined, 10).windows };
    const current = applyPlanUsage(previous, live("spark", 20), 3);
    const startup = initialLimitReport({ rateLimitsByLimitId: { codex: { primary: week(91) } } }, 2)!;
    const next = applyPlanUsage(current, startup, 4);
    expect(usageStopFor("codex", next, 90, 5)?.window.utilization).toBe(0.91);
    expect(next?.windows).toHaveLength(2);
  });

  it("chooses the tightest current reading for duplicate durations", () => {
    const report = rateLimitReport({ primary: week(99, 1), secondary: week(91) })!;
    const next = applyPlanUsage(null, report, 2000);
    expect(usageStopFor("codex", next, 90, 2001)?.window.utilization).toBe(0.91);
    expect(next?.windows).toHaveLength(1);
  });

  it("does not promote an unrelated keyed limit or its unnamed alias to a provider stop", () => {
    const rateLimits = { primary: week(99) };
    const read = initialLimitReport({ rateLimits, rateLimitsByLimitId: { spark: rateLimits } }, 1)!;
    expect(usageStopFor("codex", applyPlanUsage(null, read, 2), 90, 3)).toBeNull();
    expect(initialLimitReport({ rateLimits, rateLimitsByLimitId: {} }, 1)?.windows[0].id).toBe("seven_day");
  });

  it("marks a window that hit its limit as rejected", () => {
    expect(
      rateLimitReport({
        primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: 10 },
        secondary: { usedPercent: 40, windowDurationMins: 10080, resetsAt: null },
        rateLimitReachedType: "primary",
      })?.windows,
    ).toEqual([
      { id: "five_hour", utilization: 1, resetsAt: 10_000, status: "rejected" },
      { id: "seven_day", utilization: 0.4, resetsAt: null, status: "allowed" },
    ]);
  });
});

describe("native Codex reviewers (0.177.3 app-server notification shapes)", () => {
  const activity = { type: "subAgentActivity", kind: "started", agentThreadId: "review", agentPath: "/root/review", id: "spawn" };
  const spawn = { type: "collabAgentToolCall", id: "call", tool: "spawnAgent", senderThreadId: THREAD, receiverThreadIds: [], prompt: "Review this" };
  function fixture() {
    const events = new CodexEvents(THREAD);
    const send = (threadId: string, item: object, method = "item/completed") => records(events.notification(method, { threadId, item }));
    return { events, send };
  }

  it("does not reopen a fast child on the second half of a launch", () => {
    const { send, events } = fixture();
    send(THREAD, activity, "item/started");
    events.notification("turn/completed", { threadId: "review", turn: { id: "t", status: "completed" } });
    expect(send(THREAD, activity)).toEqual([]);
  });

  it("tracks activity once, scopes child tools and keeps hidden traffic out", () => {
    const { send, events } = fixture();
    expect(send("unknown", activity)).toEqual([]);
    const born = send(THREAD, activity, "item/started");
    expect(born).toMatchObject([{ kind: "reply", blocks: [{ name: "Agent", input: { description: "/root/review" } }] }, { kind: "task", change: "started" }]);
    expect(send(THREAD, activity)).toEqual([]);
    const child = "codex-agent:review";
    expect(send("review", { ...activity, id: "nested", agentThreadId: "nested" })).toMatchObject([{ agent: child }, { parentTaskId: child }]);
    expect(send("review", { type: "reasoning", id: "r", summary: ["hidden"], content: ["hidden"] })).toEqual([]);
    expect(send("review", { type: "userMessage", id: "u", content: ["private"] })).toEqual([]);
    expect(send("review", { type: "agentMessage", id: "m", moderation: { moderated: true }, text: "private" })).toEqual([]);
    expect(JSON.stringify(send("review", { type: "mcpToolCall", id: "p", tool: "read", arguments: "private", result: { content: ["private"] } }))).not.toContain("private");
    const cmd = { type: "commandExecution", id: "c", command: "ls", aggregatedOutput: "file", exitCode: 0 };
    expect(send("review", cmd, "item/started")).toMatchObject([{ kind: "reply", agent: child }]);
    expect(send("review", cmd)).toMatchObject([{ kind: "tool-results", agent: child, results: [{ text: "file" }] }]);
    expect(send("review", cmd)).toEqual([]);
    expect(send("nested", cmd)).toHaveLength(2);
    expect(send("review", { type: "agentMessage", id: "answer", text: "OK", memoryCitation: "hidden" })).toEqual([{ kind: "reply", agent: child, blocks: [{ type: "text", text: "OK" }] }]);
    expect(records(events.notification("turn/completed", { threadId: "review", turn: { id: "t", status: "completed" } }))).toMatchObject([{ kind: "task", status: "completed" }]);
    expect(send(THREAD, { ...activity, kind: "completed", id: "end" })).toEqual([]);
  });

  it("separates launch from completion and scopes later wait states to spawned agents", () => {
    const { send } = fixture();
    expect(send(THREAD, spawn, "item/started")).toEqual([]);
    expect(send(THREAD, { ...spawn, senderThreadId: "other", receiverThreadIds: ["wrong"] })).toEqual([]);
    const launched = send(THREAD, { ...spawn, status: "completed", prompt: null, receiverThreadIds: ["review"], agentsStates: { review: { status: "pendingInit" } } });
    expect(launched).toMatchObject([{ blocks: [{ input: { prompt: "Review this" } }] }, { change: "started" }]);
    const wait = { ...spawn, tool: "wait", id: "wait", agentsStates: { review: { status: "completed", message: "Done" }, wrong: { status: "errored", message: "private" } } };
    expect(send(THREAD, wait)).toMatchObject([{ agent: "codex-agent:review", blocks: [{ text: "Done" }] }, { change: "ended", status: "completed" }]);
    expect(send(THREAD, wait)).toEqual([]);
    expect(send(THREAD, { ...spawn, id: "failed", status: "failed" }).at(-1)).toMatchObject({ status: "failed" });
  });
});
