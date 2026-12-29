import { describeInput } from "./turnTrigger";
import { withSenderNote } from "@shared/threadRefs";
import { prActivityMessage } from "@shared/notices";
import { describe, expect, it } from "vitest";
import type { StoredEvent, ThreadEvent } from "@shared/types";
import { hasQuestion, unmountedApprovals, agentChain, buildItems, buildTimeline, compactedLabel, dayStarts, currentTurnStart, formatTokens, newlyRevealedTools, placeApprovals, placeAsked, resumedLabel, subagentStatus, toolCallOpen, toolCallState, toolRuns, timelineRows, progressStatus, noteAllowed, runningCall, type ToolItem } from "./timelineItems";
import { fromSdk } from "../../test/sdkEvents";

function stored(...events: ThreadEvent[]): StoredEvent[] {
  return events.map((event, i) => ({ seq: i + 1, threadId: "t", at: 0, event }));
}

const sdk = (message: Record<string, unknown>): ThreadEvent => (fromSdk({ parent_tool_use_id: null, ...message }));
const toolUse = (id: string, name = "Bash", parent: string | null = null) =>
  sdk({ type: "assistant", parent_tool_use_id: parent, message: { content: [{ type: "tool_use", id, name, input: { command: "ls" } }] } });
const toolResult = (id: string, content: unknown, isError = false) =>
  sdk({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content, is_error: isError }] } });
const result = (fields: Record<string, unknown>) => sdk({ type: "result", duration_ms: 1000, num_turns: 1, total_cost_usd: 0.01, ...fields });

it("attributes paired assignments without a sender note and keeps delivery times", () => {
  const [item] = buildItems(stored({ kind: "user", text: "Delegated from Studio", delegatedBy: "paired desktop", sentAt: 10 }));
  expect(item).toMatchObject({ kind: "user", sentAt: 10, at: 0 });
  if (item?.kind !== "user") throw new Error("missing input");
  expect(describeInput(item)).toEqual({ kind: "message", heading: "Message from the paired desktop lead", body: item.text });
});

it("marks the messages a stopped turn never read, and those sent again since", () => {
  const user = (uuid: string, more = {}): ThreadEvent => ({ kind: "user", text: uuid, uuid, ...more });
  const end = (more: object): ThreadEvent => ({ kind: "turn-end", ok: false, durationMs: 1, turns: 1, sessionCostUsd: null, ...more });
  const events = [user("a"), user("b"), user("c"), end({ answers: ["a", "b", "c"], unread: ["b", "c"] })];
  const marks = (list: ThreadEvent[]) => buildItems(stored(...list)).flatMap((i) => (i.kind === "user" ? [i.unread] : []));
  expect(marks(events)).toEqual([undefined, { uuid: "b", resent: false }, { uuid: "c", resent: false }]);
  expect(marks([...events, user("d", { resends: "b" })])).toEqual([undefined, { uuid: "b", resent: true }, { uuid: "c", resent: false }, undefined]);
  // The dashboard sends an answer again without naming the message.
  const answer = { answerId: "x", itemId: "i", kind: "answer" as const, question: "Which?", answer: "A" };
  const told = [user("a", { dashboardAnswers: [answer] }), end({ answers: ["a"], unread: ["a"] })];
  expect(marks([...told, user("b", { dashboardAnswers: [{ ...answer, answerId: "y", itemId: "j" }] })])).toEqual([{ uuid: "a", resent: false }, undefined]);
  expect(marks([...told, user("b", { dashboardAnswers: [answer] })])).toEqual([{ uuid: "a", resent: true }, undefined]);
  // So does changing it.
  expect(marks([...told, user("b", { dashboardAnswers: [{ ...answer, answerId: "y", answer: "B" }] })])).toEqual([{ uuid: "a", resent: true }, undefined]);
  // One message can bring several answers. It's sent again once they all are.
  const other = { ...answer, answerId: "z", itemId: "j" };
  const both = [user("a", { dashboardAnswers: [answer, other] }), end({ answers: ["a"], unread: ["a"] }), user("b", { dashboardAnswers: [answer] })];
  expect(marks(both)[0]).toEqual({ uuid: "a", resent: false });
  expect(marks([...both, user("c", { dashboardAnswers: [other] })])[0]).toEqual({ uuid: "a", resent: true });
  // Rolling back takes away the one sent again, or the turn an answer reached. Back in the queue, it hasn't gone yet.
  const again = [...events, user("d", { resends: "b" }), end({ answers: ["d"] })];
  expect(marks(again)[1]).toEqual({ uuid: "b", resent: true });
  expect(marks([...again, { kind: "rolled-back", to: 4, prompt: "a" }])[1]).toEqual({ uuid: "b", resent: false });
  expect(marks([...told, user("b", { dashboardAnswers: [answer] }), { kind: "rolled-back", to: 2, prompt: "a" }])[0]).toEqual({ uuid: "a", resent: false });
  expect(marks([...events, user("d", { resends: "b", requeued: true })])[1]).toEqual({ uuid: "b", resent: false });
  expect(marks([...events, user("d", { resends: "b" }), { kind: "error", text: "Cut off.", restoredSeqs: [5] }])[1]).toEqual({ uuid: "b", resent: false });
  // One that went back in the queue itself is sent from there.
  expect(marks([user("a", { requeued: true }), end({ answers: ["a"], unread: ["a"] })])).toEqual([undefined]);
  // Nor has an answer gone again while that message is back in the queue.
  expect(marks([...told, user("b", { dashboardAnswers: [answer], requeued: true })])[0]).toEqual({ uuid: "a", resent: false });
  // The page can start after the message.
  expect(marks(events.slice(2))).toEqual([{ uuid: "c", resent: false }]);
});

it("marks only restored inputs when the recovery notice arrives", () => {
  const report = prActivityMessage("acme/project", 12, { failed: [], newThreads: 1, changesRequested: false, conflicts: false }, true);
  const items = buildItems(stored(
    { kind: "user", text: "first" },
    { kind: "user", text: report },
    { kind: "error", text: "Review the queue", restoredSeqs: [2] },
  ));
  expect(items[0]).not.toHaveProperty("restored");
  expect(items[1]).toMatchObject({ restored: true, text: report });
});

it("shows a Codex tool handoff without treating ordinary resumes as resets", () => {
  const session = { kind: "session" as const, sessionId: "fresh", model: "session-default" };
  expect(buildItems(stored({ ...session, toolsRefreshed: true }, session))).toEqual([
    { at: 0, kind: "new-session", key: "1", provider: "codex", model: null, toolsRefreshed: true },
  ]);
});

it("keeps optional replies actionable after reload without turning prose into questions", () => {
  const optionalQuestions = [{ title: "Which?", options: ["A", "B"] }, { title: "Why?" }];
  const text = "Which?\n- A\n- B";
  const events = stored({ kind: "reply", blocks: [{ type: "text", text }, { type: "text", text: "", optionalQuestions }] });
  expect(buildItems(JSON.parse(JSON.stringify(events)))).toEqual([
    { at: 0, kind: "assistant-text", key: "1.0", text, questionContext: true },
    { at: 0, kind: "assistant-text", key: "1.1", text: "", optionalQuestions },
  ]);
});

it.each(["local", "linked", "rejected"])("keeps a question and its context out of progress in %s chats", view => {
  const items = buildItems(stored({ kind: "reply", phase: "commentary", blocks: [
    { type: "text", text: "For the front door." },
    ...(view === "rejected" ? [{ type: "text" as const, text: "This thread has too many open questions." }] : []),
    { type: "text", text: "Pick a color\n- Blue\n- Green", optionalQuestions: [{ title: "Pick a color", options: ["Blue", "Green"] }],
      ...(view === "local" && { dashboardQuestionId: "q" }) },
  ] }));
  expect(progressStatus(items, -1, new Set())).toBeUndefined();
  expect(timelineRows(items, 0, -1, "hide", new Set()).map(row => row.kind)).toEqual(Array(view === "rejected" ? 3 : 2).fill("assistant-text"));
});

it("keeps questions visible with nonbreaking spacing, emphasis or follow-up instructions", () => {
  for (const text of [
    "On continue ? Répondez : oui ou non.", "On continue ? Options : oui ou non.", "_Continue?_",
    "On continue ? Répondez oui.", "On continue ?\nJe peux attendre.", "**On continue ?**", "On continue ?", "On continue ? Répondez oui.", "Continue?!",
  ]) {
    expect(hasQuestion(text)).toBe(true);
  }
  expect(hasQuestion("Checking example.com?q=test and a ? b : c")).toBe(false);
});

describe("runningCall", () => {
  const call = (id: string, input: Record<string, unknown>, name = "Bash"): ThreadEvent => ({ kind: "reply", blocks: [{ type: "tool", id, name, input }] });
  const user = (text: string): ThreadEvent => ({ kind: "user", text });
  const waitingOn = (...events: ThreadEvent[]) => {
    const timeline = buildTimeline(stored(...events));
    return runningCall(timeline, currentTurnStart(timeline.items));
  };
  const build = call("build", { command: "cargo build", description: "Build the game" });

  it("names the command and counts the messages sent since, which the agent can't have read", () => {
    expect(waitingOn(user("Go"), build)).toEqual({ id: "build", at: 0, text: "Running: Build the game", calls: 1, since: 0 });
    expect(waitingOn(user("Go"), build, user("Use the dev build"), user("Seed it first"))).toMatchObject({ id: "build", since: 2 });
  });

  it("falls back to the tool and what it acts on", () => {
    expect(waitingOn(call("a", { command: "cargo build\necho" }))?.text).toBe("Running Bash: cargo build");
    expect(waitingOn(call("a", {}, "mcp__nimis__request_slot"))?.text).toBe("Running Nimis · request_slot");
  });

  it("names the first of several still running", () => {
    expect(waitingOn(call("done", { command: "ls" }), build, call("b", { command: "sleep 9" }), toolResult("done", "ok")))
      .toMatchObject({ id: "build", text: "Running: Build the game and 1 more", calls: 2 });
  });

  it("says nothing once the call returned, was denied, went to the background or belongs to an earlier turn", () => {
    expect(waitingOn(build, toolResult("build", "ok"), user("Next"))).toBeUndefined();
    expect(waitingOn(build, toolResult("build", "Command running in background with ID: b1"))).toBeUndefined();
    expect(waitingOn(build, result({ subtype: "success" }), user("Next"))).toBeUndefined();
    expect(waitingOn(user("Go"))).toBeUndefined();
  });

  it("names a Codex command until Codex does something else, since it looks the same once left running", () => {
    const task: ThreadEvent = { kind: "task", change: "started", type: "command", taskId: "t1", toolId: "build", description: "cargo build", commandCwd: "/tmp", background: true };
    const on = (...after: ThreadEvent[]) => runningCall(buildTimeline(stored(build, task, ...after), new Set(["t1"])), -1);
    expect(on(user("Hurry"))).toMatchObject({ id: "build", since: 1 });
    expect(on({ kind: "reply", blocks: [{ type: "text", text: "Still building." }] })).toBeUndefined();
    expect(on(call("next", { command: "ls" }), toolResult("next", "ok"))).toBeUndefined();
  });

  it("counts from when the command began if it waited for an approval", () => {
    const task: ThreadEvent = { kind: "task", change: "started", type: "command", taskId: "t1", toolId: "build", description: "Build", background: false };
    const at = (began: number) => runningCall(buildTimeline([{ seq: 1, threadId: "t", at: 1000, event: build }, { seq: 2, threadId: "t", at: began, event: task }]), -1)?.at;
    expect(at(5_000)).toBe(1000);
    expect(at(600_000)).toBe(600_000);
  });
});

it("notes when a call's approval was answered, once", () => {
  const allowed = new Map<string, number>();
  noteAllowed(allowed, [{ toolUseId: "a" }, { toolUseId: "b" }], 10);
  noteAllowed(allowed, [{ toolUseId: "b" }], 20);
  noteAllowed(allowed, [{ toolUseId: "b" }], 30);
  expect([...allowed]).toEqual([["a", 20], ["b", Infinity]]);
});

describe("toolRuns", () => {
  function groups(events: ThreadEvent[], live = true, pending = "") {
    const approvals = new Map([[pending, { id: "approval", threadId: "t", toolUseId: pending, toolName: "Bash", input: {} }]]);
    return buildItems(stored(...events)).flatMap((row) =>
      row.kind === "tools" ? toolRuns(row.tools, approvals, live).map((run) => run.tools.map((tool) => tool.id)) : [],
    );
  }

  it("groups exceptions only in all mode and keeps nested decisions accessible", () => {
    const base = { name: "Bash", input: {}, denied: false };
    const tools: ToolItem[] = [
      { ...base, key: "1", id: "agent", name: "Agent" },
      { ...base, key: "2", id: "denied", denied: true },
      { ...base, key: "3", id: "stopped", commandState: "stopped" },
      { ...base, key: "4", id: "auto", auto: "approved" },
      { ...base, key: "5", id: "answered", answeredBy: "thread" },
      { ...base, key: "6", id: "interrupted" },
    ];
    expect(toolRuns(tools, new Map(), true, "routine").slice(0, 5).every(run => !run.collapsible)).toBe(true);
    expect(toolRuns(tools, new Map(), false, "all")).toMatchObject([{ collapsible: true, tools }]);
    const timeline = buildTimeline(stored(toolUse("agent", "Agent"), toolUse("child", "AskUserQuestion", "agent")));
    const pending = { id: "a", threadId: "t", toolUseId: "child", toolName: "AskUserQuestion", input: {} };
    const { byAgent } = placeApprovals(timeline, [pending]);
    expect(toolRuns(tools, new Map(), true, "all", byAgent).map(run => run.collapsible)).toEqual([false, true]);
  });

  it("retains both reasoning blocks in order when expanding a routine call", () => {
    const think = (text: string): ThreadEvent => ({ kind: "reply", blocks: [{ type: "reasoning", text }] });
    const items = buildItems(stored(think("Before"), toolUse("a"), toolResult("a", "ok"), think("After")));
    const rows = timelineRows(items, 0, null, "show", new Set());
    expect(rows).toHaveLength(1);
    const [row] = rows;
    if (row.kind !== "activity") throw new Error("Expected activity");
    expect(toolRuns(row.entries, new Map(), false)).toMatchObject([{
      collapsible: true,
      entries: [{ kind: "reasoning", text: "Before" }, { id: "a" }, { kind: "reasoning", text: "After" }],
    }]);
  });

  it("preserves mixed order, questions, final replies and the boundary between turns", () => {
    const say = (text: string): ThreadEvent => ({ kind: "reply", blocks: [{ type: "text", text }] });
    const items = buildItems(stored(toolUse("a"), say("Progress"), toolUse("b"), say("Final"), result({ subtype: "success" }),
      say("Continue?"), toolUse("c"), say("Working")));
    const rows = timelineRows(items, 0, currentTurnStart(items), "hide", new Set());
    expect(rows.map(row => row.kind)).toEqual(["activity", "assistant-text", "result", "event", "assistant-text", "activity"]);
    const first = rows[0];
    if (first.kind !== "activity") throw new Error("Expected activity");
    expect(toolRuns(first.entries, new Map(), false, "all")[0].entries.map(entry => "id" in entry ? entry.id : entry.text))
      .toEqual(["a", "Progress", "b"]);
    expect(progressStatus(items, currentTurnStart(items), new Set())).toBe("Working");
  });

  it("groups Claude blocks and sequential Codex calls across results, stopping at messages and turn ends", () => {
    const claude = sdk({ type: "assistant", message: { content: ["a", "b"].map((id) => ({ type: "tool_use", id, name: "Bash", input: {} })) } });
    const codex = (id: string): ThreadEvent => ({ kind: "reply", id, blocks: [{ type: "tool", id, name: "ApplyPatch", input: {} }] });
    expect(groups([
      claude, { kind: "reply", blocks: [{ type: "text", text: "Next" }] },
      codex("c"), toolResult("c", "ok"), codex("d"), { kind: "user", text: "Continue" },
      toolUse("e"), result({ subtype: "success" }), toolUse("f"),
    ])).toEqual([["a", "b"], ["c", "d"], ["e"], ["f"]]);
  });

  it("collapses single calls on either side of a standalone failure", () => {
    const rows = buildItems(stored(toolUse("a"), toolResult("a", "ok"), toolUse("b"), toolResult("b", "failed", true), toolUse("c")));
    const runs = rows.flatMap((row) => row.kind === "tools" ? toolRuns(row.tools, new Map(), true) : []);
    expect(runs.map((run) => run.collapsible)).toEqual([true, false, true]);
    expect(newlyRevealedTools(runs, new Set(["a"]))).toEqual([]);
  });

  it("keeps both halves of an expanded run visible when a late failure splits off newly streamed calls", () => {
    const calls = ["a", "b", "c", "d", "e"].map((id) => toolUse(id));
    const runs = (...events: ThreadEvent[]) => buildItems(stored(...calls, ...events)).flatMap((row) =>
      row.kind === "tools" ? toolRuns(row.tools, new Map(), true) : [],
    );
    const expanded = new Set(["a", "b"]);
    const added = newlyRevealedTools(runs(), expanded);
    expect(added).toEqual(["c", "d", "e"]);
    const split = runs(toolResult("c", "failed", true));
    expect(newlyRevealedTools(split, expanded)).toEqual([]);
    const visible = new Set([...expanded, ...added]);
    expect(split.map((run) => run.tools.some((tool) => visible.has(tool.id)))).toEqual([true, true, true]);
    expect(newlyRevealedTools(split, visible)).toEqual([]);
    expect(newlyRevealedTools(runs(), new Set())).toEqual([]);
  });

  it("leaves approvals, agent controls, failures and interrupted calls in order as results arrive", () => {
    const calls = ["a", "b", "c", "d", "e"].map((id) => toolUse(id));
    const split = [["a", "b"], ["c"], ["d", "e"]];
    expect(groups(calls, true, "c")).toEqual(split);
    expect(groups([...calls, toolResult("c", "ok")])).toEqual([["a", "b", "c", "d", "e"]]);
    expect(groups([...calls, toolResult("c", "error", true)])).toEqual(split);
    expect(groups([...calls, { kind: "denied", toolUseId: "c" }])).toEqual(split);
    expect(groups([...calls, ...["a", "b", "d", "e"].map((id) => toolResult(id, "ok"))], false)).toEqual(split);
    calls[2] = toolUse("c", "Agent");
    expect(groups(calls)).toEqual(split);
  });
});

describe("toolCallOpen", () => {
  it.each([true, false])("keeps overrides independent as results arrive (collapse %s)", (collapseToolCalls) => {
    const view = { collapseToolCalls: collapseToolCalls ? "routine" as const : "none" as const, toolOverrides: new Map<string, boolean>() };
    const states = (...events: ThreadEvent[]) => buildItems(stored(toolUse("a"), toolUse("b"), ...events))
      .flatMap((row) => row.kind === "tools" ? row.tools.map((tool) => toolCallOpen(tool.id, view, false)) : []);
    expect(states()).toEqual([!collapseToolCalls, !collapseToolCalls]);
    view.toolOverrides.set("b", collapseToolCalls);
    expect(states(toolResult("a", "ok"))).toEqual([!collapseToolCalls, collapseToolCalls]);
    expect(states(toolResult("a", "ok"), toolResult("b", "failed", true))).toEqual([!collapseToolCalls, collapseToolCalls]);
  });

  it("opens pending approvals temporarily and respects manual collapse", () => {
    const view = { collapseToolCalls: "routine" as const, toolOverrides: new Map<string, boolean>() };
    expect(toolCallOpen("a", view, true)).toBe(true);
    expect(toolCallOpen("a", view, false)).toBe(false);
    view.toolOverrides.set("a", false);
    expect(toolCallOpen("a", view, true)).toBe(false);
  });
});

describe("buildItems", () => {
  it("keeps the attachments on the user's message", () => {
    const image = { kind: "image" as const, name: "shot.png", mediaType: "image/png", file: "abc.png" };
    const [plain, attached] = buildItems(stored({ kind: "user", text: "hi" }, { kind: "user", text: "", attachments: [image] }));
    expect(plain).toEqual({ at: 0, kind: "user", key: "1", text: "hi" });
    expect(attached).toEqual({ at: 0, kind: "user", key: "2", text: "", attachments: [image] });
  });

  it("shows the images a tool returned, such as a screenshot, apart from its text", () => {
    const content = [
      { type: "text", text: "Took a screenshot" },
      { type: "image", source: { type: "base64", media_type: "image/png", data: "iVBORw0K" } },
    ];
    const items = buildItems(stored(toolUse("a", "mcp__playwright__browser_take_screenshot"), toolResult("a", content)));
    expect(items[0]).toMatchObject({ kind: "tools", tools: [{ result: { text: "Took a screenshot", images: [{ kind: "inline", url: "data:image/png;base64,iVBORw0K" }], isError: false } }] });
  });

  it("points a stored image at the file of the thread it was saved for", () => {
    const content = [{ type: "image", source: { type: "base64", media_type: "image/png", data: "" }, nimisImage: "abc.png" }];
    const items = buildItems(stored(toolUse("a", "mcp__nimis-browser__screenshot"), toolResult("a", content)));
    expect(items[0]).toMatchObject({ kind: "tools", tools: [{ result: { text: "", images: [{ kind: "file", threadId: "t", name: "abc.png" }] } }] });
  });

  it("keeps the images of a failed tool call too", () => {
    const content = [
      { type: "text", text: "Timed out waiting for the page" },
      { type: "image", source: { type: "base64", media_type: "image/png", data: "iVBORw0K" } },
    ];
    const items = buildItems(stored(toolUse("a", "mcp__playwright__browser_click"), toolResult("a", content, true)));
    expect(items[0]).toMatchObject({ kind: "tools", tools: [{ result: { text: "Timed out waiting for the page", images: [{ kind: "inline", url: "data:image/png;base64,iVBORw0K" }], isError: true } }] });
  });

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
      pr: null,
      createdAt: 0,
      updatedAt: 0,
    };
    const items = buildItems(stored(toolUse("a"), toolResult("a", "ok"), { kind: "linked", link }, toolUse("b")));
    expect(items.map((i) => i.kind)).toEqual(["tools", "linked", "tools"]);
    expect(items[1]).toEqual({ at: 0, kind: "linked", key: "3", link });
    // And where nimis settled the thread because its PRs were done.
    const merged = { ...link, state: "merged" };
    const settled = buildItems(stored(toolUse("a"), { kind: "auto-settled", links: [merged] }));
    expect(settled.at(-1)).toEqual({ at: 0, kind: "auto-settled", key: "2", links: [merged] });
    // And where disk cleanup removed its worktree.
    const removed = buildItems(stored(toolUse("a"), { kind: "worktree-removed", path: "/w/x", branch: "b", branchKept: true }));
    expect(removed.at(-1)).toEqual({ at: 0, kind: "worktree-removed", key: "2", path: "/w/x", branch: "b", branchKept: true });
    const session = buildItems(stored(toolUse("a"), { kind: "new-session", provider: "codex", model: "gpt-6.3-astra" }));
    expect(session.at(-1)).toEqual({ at: 0, kind: "new-session", key: "2", provider: "codex", model: "gpt-6.3-astra" });
  });

  it("keeps steps, plan usage and API costs out of result rows", () => {
    const usage = { windows: [{ id: "five_hour", utilization: 0.42, resetsAt: null, status: "allowed" }], at: 1 };
    const items = buildItems(stored(
      { kind: "usage", usage, shares: { five_hour: 0.01 } },
      result({ subtype: "success", num_turns: 3 }),
      result({ subtype: "success", total_cost_usd: 1.23 }),
    ));
    const done = { kind: "result", ok: true, stopped: false, label: "Done", durationMs: 1000, at: 0 };
    expect(items).toEqual([{ ...done, key: "2" }, { ...done, key: "3" }]);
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

  it("marks calls the bypass setting answered, recorded before or after the call", () => {
    const tools = (items: ReturnType<typeof buildItems>) => items.flatMap((i) => (i.kind === "tools" ? i.tools : []));
    const approved = tools(buildItems(stored(toolUse("a"), { kind: "auto-answered", toolUseId: "a", allowed: true }, toolResult("a", "ok"))));
    expect(approved[0]).toMatchObject({ auto: "approved", denied: false });
    expect(toolCallState(approved[0]!, false, false)).toBe("output-available");
    const rejected = tools(buildItems(stored({ kind: "auto-answered", toolUseId: "b", allowed: false }, toolUse("b"))));
    expect(rejected[0]).toMatchObject({ auto: "rejected", denied: true });
    expect(toolCallState(rejected[0]!, false, false)).toBe("output-denied");
    const asleep = tools(buildItems(stored(toolUse("d"), { kind: "auto-answered", toolUseId: "d", allowed: true, asleep: true })));
    expect(asleep[0]).toMatchObject({ auto: "asleep", denied: false });
    expect(tools(buildItems(stored(toolUse("c"))))[0]?.auto).toBeUndefined();
  });

  it("marks calls a watching thread answered with that thread, not as auto-answered, recorded before or after the call", () => {
    const tools = (items: ReturnType<typeof buildItems>) => items.flatMap((i) => (i.kind === "tools" ? i.tools : []));
    const approved = tools(buildItems(stored(toolUse("a"), { kind: "auto-answered", toolUseId: "a", allowed: true, byThread: "w1" }, toolResult("a", "ok"))));
    expect(approved[0]).toMatchObject({ answeredBy: "w1", denied: false });
    expect(approved[0]?.auto).toBeUndefined();
    const denied = tools(buildItems(stored({ kind: "auto-answered", toolUseId: "b", allowed: false, byThread: "w2" }, toolUse("b"))));
    expect(denied[0]).toMatchObject({ answeredBy: "w2", denied: true });
    expect(denied[0]?.auto).toBeUndefined();
    expect(toolCallState(denied[0]!, false, false)).toBe("output-denied");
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

describe("sub-agents", () => {
  const agentCall = (id: string, parent: string | null = null, input: Record<string, unknown> = {}) =>
    sdk({ type: "assistant", parent_tool_use_id: parent, message: { content: [{ type: "tool_use", id, name: "Agent", input: { description: `do ${id}`, prompt: `please ${id}`, subagent_type: "Explore", ...input } }] } });
  const said = (text: string, parent: string) => sdk({ type: "assistant", parent_tool_use_id: parent, message: { content: [{ type: "text", text }] } });
  const answer = (id: string, content: string, output?: Record<string, unknown>, isError = false) =>
    sdk({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content, is_error: isError }] }, ...(output ? { tool_use_result: output } : {}) });
  const task = (subtype: string, fields: Record<string, unknown>) => sdk({ type: "system", subtype, ...fields });
  const none = new Set<string>();

  it("gives each sub-agent its own chat, with nesting, and keeps it out of the thread's", () => {
    const { items, agents, toolOwner } = buildTimeline(
      stored(
        agentCall("a"),
        sdk({ type: "user", parent_tool_use_id: "a", message: { content: "please a" } }),
        said("looking", "a"),
        toolUse("g", "Glob", "a"),
        agentCall("n", "a"),
        toolUse("r", "Read", "n"),
        sdk({ type: "user", parent_tool_use_id: "n", message: { content: [{ type: "tool_result", tool_use_id: "r", content: "file" }] } }),
        said("found it", "n"),
        said("all done", "a"),
      ),
    );
    expect(items.flatMap((i) => (i.kind === "tools" ? i.tools.map((t) => t.id) : [i.kind]))).toEqual(["a"]);
    const a = agents.get("a")!;
    // The prompt is shown from the call's input, not again as a message.
    expect(a.items.map((i) => i.kind)).toEqual(["assistant-text", "tools", "assistant-text"]);
    expect(a).toMatchObject({ type: "Explore", description: "do a", prompt: "please a", toolCalls: 2, parentToolUseId: null });
    expect(agents.get("n")).toMatchObject({ parentToolUseId: "a", toolCalls: 1 });
    expect(agents.get("n")!.items.flatMap((i) => (i.kind === "tools" ? i.tools : []))[0].result?.text).toBe("file");
    expect(agentChain({ agents, toolOwner }, "r").map((x) => x.toolUseId)).toEqual(["a", "n"]);
    expect(agentChain({ agents, toolOwner }, "a")).toEqual([]);
  });

  it("keeps a background agent running after its call returns, until its task ends", () => {
    const launched = [
      agentCall("a", null, { run_in_background: true }),
      task("task_started", { task_id: "t1", tool_use_id: "a", description: "do a", task_type: "local_agent", is_backgrounded: true }),
      answer("a", "Async agent launched successfully.", { status: "async_launched", agentId: "t1" }),
      result({ subtype: "success" }),
      said("working", "a"),
      task("task_progress", { task_id: "t1", tool_use_id: "a", usage: { total_tokens: 1234, tool_uses: 1, duration_ms: 5 } }),
    ];
    const running = buildTimeline(stored(...launched)).agents.get("a")!;
    expect(running).toMatchObject({ taskId: "t1", background: true, ended: null, tokens: 1234 });
    expect(subagentStatus(running, new Set(["t1"]), false)).toBe("running");
    // Not live any more with no end on record: the session ended under it (a restart, say).
    expect(subagentStatus(running, none, false)).toBe("interrupted");

    const done = buildTimeline(stored(...launched, said("the answer", "a"), task("task_notification", { task_id: "t1", status: "completed", summary: "do a", usage: { total_tokens: 2000 } }))).agents.get("a")!;
    expect(subagentStatus(done, new Set(["t1"]), true)).toBe("completed");
    expect(done).toMatchObject({ report: "the answer", tokens: 2000 });
  });

  it("ends a sub-agent as its task says: stopped, killed or failed", () => {
    const start = [agentCall("a"), task("task_started", { task_id: "t1", tool_use_id: "a" })];
    const ended = (...events: ReturnType<typeof task>[]) => buildTimeline(stored(...start, ...events)).agents.get("a")!;
    expect(subagentStatus(ended(task("task_notification", { task_id: "t1", status: "stopped", summary: "do a" })), new Set(["t1"]), true)).toBe("stopped");
    expect(ended(task("task_updated", { task_id: "t1", patch: { status: "killed" } })).ended).toBe("stopped");
    expect(ended(task("task_notification", { task_id: "t1", status: "failed", summary: "it broke" }))).toMatchObject({ ended: "failed", error: "it broke" });
    expect(ended(task("task_updated", { task_id: "t1", patch: { is_backgrounded: true } }))).toMatchObject({ ended: null, background: true });
    // The tool call's result after a stop doesn't turn it into a failure.
    expect(ended(task("task_notification", { task_id: "t1", status: "stopped" }), answer("a", "stopped", undefined, true)).ended).toBe("stopped");
  });

  it("ends a sub-agent without task events by its call's result, as older Claude Code reports it", () => {
    const agents = buildTimeline(stored(agentCall("a"), toolUse("g", "Glob", "a"), answer("a", "the report", { status: "completed", totalTokens: 99 }), agentCall("b"), answer("b", "boom", undefined, true), agentCall("c"))).agents;
    // Only its tool calls were forwarded, so its report is the call's result.
    expect(agents.get("a")).toMatchObject({ ended: "completed", report: "the report", tokens: 99 });
    expect(agents.get("b")!.ended).toBe("failed");
    expect(subagentStatus(agents.get("c")!, none, true)).toBe("running");
    expect(subagentStatus(agents.get("c")!, none, false)).toBe("interrupted");
  });

  it("treats a remote launch like a background one: not done until its task says so", () => {
    const agent = buildTimeline(
      stored(agentCall("a"), task("task_started", { task_id: "t1", tool_use_id: "a", task_type: "remote_agent" }), answer("a", "Remote agent launched.", { status: "remote_launched", taskId: "t1" }), result({ subtype: "success" })),
    ).agents.get("a")!;
    expect(agent).toMatchObject({ ended: null, background: true, taskId: "t1" });
    // Still running after the turn that launched it ended, while its task is live.
    expect(subagentStatus(agent, new Set(["t1"]), false)).toBe("running");
  });

  it("shows each approval on the cards of the sub-agents it's inside, and its own Agent call's", () => {
    const timeline = buildTimeline(
      stored(
        agentCall("a"),
        task("task_started", { task_id: "ta", tool_use_id: "a" }),
        agentCall("n", "a"),
        toolUse("deep", "Bash", "n"),
        toolUse("mine", "Bash"),
        agentCall("b"),
        // Traffic under a call that isn't an agent's has no card to show on.
        toolUse("wf", "Workflow"),
        toolUse("inside", "Bash", "wf"),
      ),
    );
    const approval = (id: string, toolUseId: string, agentId?: string) => ({ id, threadId: "t", toolUseId, toolName: "Bash", input: {}, ...(agentId ? { agentId } : {}) });
    const { byAgent, orphans } = placeApprovals(timeline, [
      approval("1", "deep"),
      approval("2", "b"),
      approval("3", "not-yet", "ta"),
      approval("4", "unknown"),
      approval("5", "mine"),
      approval("6", "inside"),
    ]);
    const on = (id: string) => (byAgent.get(id) ?? []).map((p) => [p.request.id, p.who?.toolUseId ?? "Claude"]);
    // A nested sub-agent's call shows on both cards, as that sub-agent's.
    expect(on("a")).toEqual([["1", "n"], ["3", "a"]]);
    expect(on("n")).toEqual([["1", "n"]]);
    // Claude's own Agent call waiting for approval shows on the card it would start.
    expect(on("b")).toEqual([["2", "Claude"]]);
    // A call nowhere in the timeline and from no sub-agent; Claude's own Bash call shows on itself.
    expect(orphans.map((a) => a.id)).toEqual(["4", "6"]);
  });

  it("ignores background shell tasks, and traffic under a call that isn't an agent's", () => {
    const { agents } = buildTimeline(stored(toolUse("b"), task("task_started", { task_id: "s1", tool_use_id: "b", task_type: "local_bash" }), toolUse("e", "Edit"), toolUse("x", "Glob", "e")));
    expect(agents.size).toBe(0);
  });
});

describe("resumed rows", () => {
  const task = { id: "b1", type: "command" as const, description: "Watch CI" };

  it("says when only background tasks were lost, and keeps them", () => {
    const [item] = buildItems(stored({ kind: "resumed", uuid: "n", covers: [], lostTasks: [task], turnEnded: true }));
    expect(item).toEqual({ at: 0, kind: "resumed", key: "1", lostTasks: [task], turnEnded: true });
    expect(resumedLabel(item as { lostTasks?: (typeof task)[]; turnEnded?: boolean })).toBe("Nimis restarted, which ended this thread's background tasks, and picked it up again");
  });

  it("keeps whether the session had outlived the restart", () => {
    const [item] = buildItems(stored({ kind: "resumed", uuid: "n", covers: [], leftover: true }));
    expect(item).toEqual({ at: 0, kind: "resumed", key: "1", leftover: true });
  });

  it("says when a cut-off turn also lost background tasks", () => {
    expect(resumedLabel({ lostTasks: [task] })).toBe("Nimis restarted during this turn, which also ended its background tasks, and picked it up again");
    expect(resumedLabel({})).toBe("Nimis restarted during this turn and picked it up again");
  });
});

describe("compaction", () => {
  const boundary = (meta: Record<string, unknown>, parent: string | null = null) => sdk({ type: "system", subtype: "compact_boundary", parent_tool_use_id: parent, compact_metadata: meta });

  it("marks where the conversation was compacted, and how much it shrank", () => {
    const [manual, auto] = buildItems(stored(boundary({ trigger: "manual", pre_tokens: 152_400, post_tokens: 11_800 }), boundary({ trigger: "auto", pre_tokens: 190_000 })));
    expect(manual).toEqual({ at: 0, kind: "compacted", key: "1", auto: false, preTokens: 152_400, postTokens: 11_800 });
    expect(compactedLabel(manual as Extract<typeof manual, { kind: "compacted" }>)).toBe("Conversation compacted · 152k → 12k tokens");
    expect(compactedLabel(auto as Extract<typeof auto, { kind: "compacted" }>)).toBe("Conversation compacted automatically · 190k tokens");
  });

  it("leaves out a sub-agent's compactions, which don't touch the thread's context", () => {
    expect(buildItems(stored(toolUse("a", "Agent"), boundary({ trigger: "auto", pre_tokens: 1 }, "a"))).some((i) => i.kind === "compacted")).toBe(false);
  });
});

describe("formatTokens", () => {
  it("rounds to thousands and millions", () => {
    expect([850, 6_300, 12_345, 142_600, 999_600, 1_000_000, 1_250_000].map(formatTokens)).toEqual(["850", "6.3k", "12k", "143k", "1M", "1M", "1.3M"]);
  });
});

it("keeps a Codex command live across turn end only while its task is present", () => {
  const events = stored({ kind: "task", change: "started", type: "command",
    taskId: "codex-test", toolId: "exec", commandCwd: "/work", background: true }, toolUse("exec"), result({ subtype: "success" }));
  for (const live of [true, false]) {
    const timeline = buildTimeline(events, new Set(live ? ["codex-test"] : []));
    const [tool] = timeline.items.flatMap(row => row.kind === "tools" ? row.tools : []);
    expect(toolCallState(tool, false, false)).toBe(live ? "input-available" : "interrupted");
    expect(timeline.agents.size).toBe(0);
    expect(timeline.commands).toHaveLength(live ? 1 : 0);
  }
});

it("shows a confirmed stop even if the tool previously returned output", () => {
  const events = stored(toolUse("exec"), toolResult("exec", "started"), { kind: "task", change: "ended", type: "command",
    taskId: "codex-test", toolId: "exec", commandCwd: "/work", status: "stopped" });
  const [tool] = buildItems(events).flatMap(row => row.kind === "tools" ? row.tools : []);
  expect(toolCallState(tool, false, true)).toBe("stopped");
  expect(tool.result?.text).toBe("started");
});

it("shows natural terminal closure without guessing an exit code or hiding a failure", () => {
  for (const failed of [false, true]) {
    const [tool] = buildItems(stored(toolUse("exec"), ...(failed ? [toolResult("exec", "failed", true)] : []),
      { kind: "task", type: "command", change: "ended", commandCwd: "/work", taskId: "command", toolId: "exec" }
    )).flatMap(row => row.kind === "tools" ? row.tools : []);
    expect(toolCallState(tool, false, true)).toBe(failed ? "output-error" : "ended");
  }
});

it("keeps the provider error alongside an unverified command warning", () => {
  const failure = { kind: "turn-end", ok: false, failure: "Rate limited", commandsUnverified: true,
    durationMs: 1, turns: 1, sessionCostUsd: null } as const;
  expect(buildItems(stored(failure)).at(-1)).toMatchObject({
    label: "Failed (Rate limited) · background commands may still be running",
  });
  expect(buildItems(stored({ kind: "interrupted" }, failure)).at(-1)).toMatchObject({
    label: "Stopped · background commands may still be running",
  });
});

it("keeps older pending calls and nested questions visible without duplicating orphans", () => {
  const updates = Array.from({ length: 50 }, (): ThreadEvent => ({ kind: "reply", blocks: [{ type: "reasoning", text: "Update" }] }));
  const timeline = buildTimeline(stored(toolUse("root"), toolUse("agent", "Agent"), toolUse("child", "AskUserQuestion", "agent"), ...updates));
  const approvals = ["root", "child", "orphan"].map(id => ({ id, threadId: "t", toolUseId: id, toolName: "AskUserQuestion", input: {} }));
  expect(unmountedApprovals(timeline, approvals, 0, 0).map(({ request }) => request.id)).toEqual(["root", "child"]);
  expect(unmountedApprovals(timeline, approvals, 10).map(({ request }) => request.id)).toEqual(["root", "child"]);
  expect(placeApprovals(timeline, approvals).orphans).toEqual([approvals[2]]);
  expect(unmountedApprovals(timeline, approvals, 0)).toEqual([]);
});

it("keeps simultaneous Codex questions with their reviewers when the original cards are outside the chat window", () => {
  const events = ["a", "b"].flatMap((id): ThreadEvent[] => [
    toolUse(id, "Agent"),
    { kind: "task", change: "started", type: "agent", taskId: id, toolId: id, codex: { threadId: id, owner: "root", sessionId: "root" } },
    toolUse("q" + id, "AskUserQuestion", id),
  ]);
  const timeline = buildTimeline(stored(...events, ...Array.from({ length: 50 }, () => result({}))));
  const approvals = ["a", "b"].map(id => ({ id, threadId: "t", agentId: "external", toolUseId: "q" + id, toolName: "AskUserQuestion", input: {} }));
  expect(unmountedApprovals(timeline, approvals, 10).map(({ request, who }) => [request.id, who?.toolUseId])).toEqual([["a", "a"], ["b", "b"]]);
  expect(unmountedApprovals(timeline, approvals, 0)).toEqual([]);
  expect(unmountedApprovals(timeline, [{ ...approvals[0], toolUseId: "pending", agentId: "a" }], 10)[0].who?.toolUseId).toBe("a");
});

describe("turns that begin with no message of their own", () => {
  const reply = (text: string, extra: Partial<Extract<ThreadEvent, { kind: "reply" }>> = {}): ThreadEvent => ({ kind: "reply", blocks: [{ type: "text", text }], ...extra });
  const end = (extra: Partial<Extract<ThreadEvent, { kind: "turn-end" }>> = {}): ThreadEvent =>
    ({ kind: "turn-end", ok: true, durationMs: 1, turns: 1, sessionCostUsd: null, ...extra });
  const cards = (events: ThreadEvent[]) => buildItems(stored(...events)).filter(item => item.kind === "event");
  const ownTurn = [{ kind: "task", taskId: "b9", change: "ended", status: "completed" } as ThreadEvent, reply("reporting")];

  it("says which background work ended when the session reports it in a turn of its own", () => {
    expect(cards([
      { kind: "user", text: "build it", uuid: "u1", fromUser: true },
      { kind: "task", taskId: "b1", change: "started", type: "command", description: "Run the test suite" },
      reply("Started the tests"),
      end({ answers: ["u1"] }),
      { kind: "task", taskId: "b1", change: "ended", status: "completed" },
      { kind: "task", taskId: "b2", change: "ended", status: "failed", summary: "Lint" },
      reply("The tests passed"),
      end({ answers: [] }),
    ])).toEqual([{ at: 0, kind: "event", key: "7.continued", heading: "2 background tasks ended", rows: ["Finished · Run the test suite", "Failed · Lint"] }]);
  });

  it("shows a message sent during a turn that the next turn answers, with any work that ended too", () => {
    expect(cards([
      { kind: "user", text: "first", uuid: "u1", fromUser: true },
      reply("working"),
      { kind: "user", text: withSenderNote("also check docs", "w"), uuid: "u2", delegatedBy: "w" },
      end({ answers: ["u1"] }),
      { kind: "task", taskId: "b1", change: "ended", status: "stopped", summary: "Watcher" },
      reply("checking docs"),
      end({ answers: ["u2"] }),
      reply("on my own"),
    ])).toEqual([
      { at: 0, kind: "event", key: "6.continued", heading: "Continued with an earlier message", rows: ["Message from another thread · also check docs", "Stopped · Watcher"] },
      { at: 0, kind: "event", key: "8.continued", heading: "Continued on its own", rows: [] },
    ]);
  });

  it("never blames a message a restart, a failed turn or a new session already dealt with", () => {
    const covered: ThreadEvent[] = [
      { kind: "user", text: "relaunch nimis", uuid: "u1", fromUser: true },
      reply("relaunching"),
      // Nimis restarted mid-turn; the hidden message it resumed with stands for u1.
      { kind: "resumed", uuid: "nudge", covers: ["u1"] },
      reply("back"),
      end({ answers: ["nudge"] }),
      ...ownTurn,
    ];
    const closed: ThreadEvent[] = [
      { kind: "user", text: "crash please", uuid: "u1" },
      { kind: "error", text: "The session ended", closes: ["u1"] },
      end({ answers: [] }),
      ...ownTurn,
    ];
    const reset: ThreadEvent[] = [
      { kind: "user", text: "old", uuid: "u1" },
      end({ answers: [] }),
      { kind: "new-session", provider: "claude", model: null },
      { kind: "user", text: "new", uuid: "u2" },
      end({ answers: ["u2"] }),
      ...ownTurn,
    ];
    const setup: ThreadEvent[] = [
      { kind: "user", text: "first task", uuid: "u1" },
      { kind: "error", text: "Setup failed", during: "setup" },
      { kind: "user", text: "again", uuid: "u2" },
      end({ answers: ["u2"] }),
      ...ownTurn,
    ];
    const handedOff: ThreadEvent[] = [
      { kind: "user", text: "never answered", uuid: "u1" },
      end({ answers: [] }),
      { kind: "handoff", percent: 75 },
      ...ownTurn,
    ];
    for (const events of [covered, closed, reset, setup, handedOff]) {
      expect(cards(events).map(card => card.kind === "event" && card.heading).at(-1)).toBe("Background task ended");
    }
  });

  it("keeps naming a message until a turn answers it", () => {
    expect(cards([
      { kind: "user", text: "first", uuid: "u1", fromUser: true },
      { kind: "user", text: "second", uuid: "u2", fromUser: true },
      { kind: "user", text: "third", uuid: "u3", fromUser: true },
      end({ answers: ["u1"] }),
      reply("on second"),
      end({ answers: ["u2"] }),
      reply("on third"),
      end({ answers: ["u3"] }),
    ]).map(card => card.kind === "event" && card.rows)).toEqual([["second", "third"], ["third"]]);
  });

  it("adds nothing when a message or resume comes first, or for sub-agents and empty replies", () => {
    expect(cards([
      { kind: "user", text: "a", uuid: "u1" },
      reply("one"),
      end(),
      { kind: "user", text: "b", uuid: "u2" },
      reply("two"),
      end(),
      { kind: "resumed", covers: [] },
      reply("picked up"),
      end(),
      reply("sub-agent", { agent: "tool1" }),
      { kind: "reply", blocks: [], contextTokens: 10 },
    ])).toEqual([]);
  });

  it("shows an automatic handoff where it happened", () => {
    expect(cards([{ kind: "user", text: "a", uuid: "u1" }, reply("one"), end(), { kind: "handoff", percent: 75 }])).toEqual([{
      at: 0, kind: "event", key: "4", heading: "Handed off to a fresh session",
      rows: ["Context passed 75% of the window. The conversation carries on from notes and recent messages."],
    }]);
  });
});

describe("row times", () => {
  it("stamps every row, tool call and sub-agent row with when its event happened", () => {
    const events: StoredEvent[] = [
      { seq: 1, threadId: "t", at: 1_000, event: { kind: "user", text: "go", uuid: "u" } },
      { seq: 2, threadId: "t", at: 2_000, event: { kind: "reply", blocks: [{ type: "text", text: "on it" }, { type: "tool", id: "a", name: "Bash", input: {} }] } },
      { seq: 3, threadId: "t", at: 3_000, event: { kind: "reply", blocks: [{ type: "tool", id: "b", name: "Read", input: {} }] } },
      { seq: 4, threadId: "t", at: 4_000, event: { kind: "reply", blocks: [{ type: "tool", id: "agent", name: "Agent", input: { description: "look" } }] } },
      { seq: 5, threadId: "t", at: 5_000, event: { kind: "reply", agent: "agent", blocks: [{ type: "text", text: "found it" }] } },
      { seq: 6, threadId: "t", at: 6_000, event: { kind: "turn-end", ok: true, durationMs: 1, turns: 1, sessionCostUsd: null } },
    ];
    const { items, agents } = buildTimeline(events);
    expect(items.map((i) => [i.kind, i.at])).toEqual([["user", 1_000], ["assistant-text", 2_000], ["tools", 2_000], ["result", 6_000]]);
    const tools = items.find((i) => i.kind === "tools");
    expect(tools?.kind === "tools" && tools.tools.map((t) => [t.id, t.at])).toEqual([["a", 2_000], ["b", 3_000], ["agent", 4_000]]);
    expect(agents.get("agent")?.items.map((i) => i.at)).toEqual([5_000]);
  });

  it("keeps when a queued message was queued", () => {
    const [item] = buildItems([{ seq: 1, threadId: "t", at: 90_000, event: { kind: "user", text: "later", uuid: "u", sentAt: 10_000 } }]);
    expect(item).toMatchObject({ kind: "user", at: 90_000, sentAt: 10_000 });
  });
});

describe("day separators", () => {
  const day = 86_400_000;
  const noon = new Date(2026, 11, 18, 12).getTime();
  const row = (key: string, at?: number) => ({ kind: "error" as const, key, text: "", setup: false, ...(at !== undefined && { at }) });

  it("starts the first shown row and each new local day", () => {
    const items = [row("1", noon - day), row("2", noon - day + 60_000), row("3", noon), row("4", noon + 1)];
    expect([...dayStarts(items)]).toEqual(["1", "3"]);
    // Shown from a later row, the first one shown starts its day.
    expect([...dayStarts(items, 1)]).toEqual(["2", "3"]);
    expect([...dayStarts(items, 3)]).toEqual(["4"]);
  });

  it("skips rows with no time without breaking the day", () => {
    expect([...dayStarts([row("1"), row("2", noon), row("3"), row("4", noon + 1)])]).toEqual(["2"]);
    expect([...dayStarts([])]).toEqual([]);
  });
});

it("divides the timeline where the thread moved to another provider or back, and settles nothing across it", () => {
  const items = buildItems(stored(
    { kind: "user", text: "left unanswered", uuid: "u" },
    { kind: "provider-switched", from: { provider: "claude", model: null }, provider: "codex", model: "gpt-6-luna" },
    { kind: "provider-switched", from: { provider: "codex", model: "gpt-6-luna" }, provider: "claude", model: null, resumed: true },
    { kind: "reply", blocks: [{ type: "text", text: "Hi" }] },
  ));
  expect(items.map(({ at: _, key: __, ...item }) => item)).toEqual([
    { kind: "user", text: "left unanswered" },
    { kind: "provider-switched", provider: "codex", model: "gpt-6-luna", back: false },
    { kind: "provider-switched", provider: "claude", model: null, back: true },
    { kind: "assistant-text", text: "Hi" },
  ]);
});

it("divides the timeline where the thread was rolled back, keeping what that undid", () => {
  const items = buildItems(stored(
    { kind: "user", text: "left unanswered", uuid: "u" },
    { kind: "rolled-back", to: 0, prompt: "Add things", from: { provider: "codex", model: null }, provider: "claude", model: null },
    { kind: "rolled-back", to: 1, prompt: null, undo: true },
    { kind: "rolled-back", to: 3, prompt: null, cutShort: "Stopped." },
    { kind: "reply", blocks: [{ type: "text", text: "Hi" }] },
  ));
  expect(items.map(({ at: _, key: __, ...item }) => item)).toEqual([
    { kind: "user", text: "left unanswered" },
    { kind: "rolled-back", prompt: "Add things", undo: false, cutShort: undefined, provider: "claude" },
    { kind: "rolled-back", prompt: null, undo: true, cutShort: undefined, provider: undefined },
    { kind: "rolled-back", prompt: null, undo: false, cutShort: "Stopped.", provider: undefined },
    { kind: "assistant-text", text: "Hi" },
  ]);
});

it("times derived and divider rows from the event each comes from", () => {
  const events: StoredEvent[] = [
    { seq: 1, threadId: "t", at: 1_000, event: { kind: "resumed", uuid: "n", covers: [] } },
    { seq: 2, threadId: "t", at: 2_000, event: { kind: "error", text: "broke" } },
    { seq: 3, threadId: "t", at: 3_000, event: { kind: "handoff", percent: 80 } },
    { seq: 4, threadId: "t", at: 4_000, event: { kind: "turn-end", ok: true, durationMs: 1, turns: 1, sessionCostUsd: null } },
    { seq: 5, threadId: "t", at: 5_000, event: { kind: "task", taskId: "b", change: "ended", status: "completed", description: "Lint" } },
    { seq: 6, threadId: "t", at: 6_000, event: { kind: "reply", blocks: [{ type: "text", text: "on my own" }] } },
  ];
  expect(buildItems(events).map((i) => [i.kind, i.key, i.at])).toEqual([
    ["resumed", "1", 1_000], ["error", "2", 2_000], ["event", "3", 3_000], ["result", "4", 4_000],
    ["event", "6.continued", 6_000], ["assistant-text", "6.0", 6_000],
  ]);
});

it("keeps the user's answers with the message that carried them", () => {
  const dashboardAnswers = [{ answerId: "a", itemId: "i", kind: "answer" as const, question: "Hide it?", answer: "Yes" }];
  const [item] = buildItems(stored({ kind: "user", text: "From Nimis: the user replied from the dashboard.", fromNimis: true, dashboardAnswers }));
  if (item?.kind !== "user") throw new Error("missing input");
  expect(describeInput(item)).toMatchObject({ heading: "Your answer", rows: ["Hide it? → Yes"] });
});

it("puts a recorded question under the call that asked it, and one it's told to at the end when that row isn't there", () => {
  const timeline = buildTimeline(stored(toolUse("old", "Ask"), { kind: "user", text: "next" }, toolUse("a", "Agent"), toolUse("inside", "Ask", "a"), toolUse("ask", "Ask")));
  const asked = [
    { id: "1", toolUseId: "ask", state: { is: "open" } },
    { id: "2", toolUseId: "inside", state: { is: "answered" } },
    { id: "3", toolUseId: "old", state: { is: "open" } },
    { id: "4", toolUseId: "old", state: { is: "answered" } },
    { id: "5", toolUseId: null, state: { is: "open" } },
  ];
  const open = (one: { state: { is: string } }) => one.state.is === "open";
  const all = placeAsked(timeline, asked, 0, open);
  expect([...all.byCall].map(([call, items]) => [call, items.map((i) => i.id)])).toEqual([["ask", ["1"]], ["a", ["2"]], ["old", ["3", "4"]]]);
  expect(all.rest.map((i) => i.id)).toEqual(["5"]);
  const older = placeAsked(timeline, asked, 0, open, 2);
  expect([...older.byCall.keys()]).toEqual(["old"]);
  expect(older.rest.map(i => i.id)).toEqual(["1", "5"]);
  const recent = placeAsked(timeline, asked, 1, open);
  expect([...recent.byCall.keys()]).toEqual(["ask", "a"]);
  expect(recent.rest.map((i) => i.id)).toEqual(["3", "5"]);
});

it("finds the call that asked by the item its result names, the latest one when it was reworded", () => {
  const ask = "mcp__nimis__ask_user";
  const timeline = buildTimeline(stored(
    toolUse("first", ask), toolResult("first", JSON.stringify({ itemId: "q" })), { kind: "user", text: "Why?" },
    toolUse("again", ask), toolResult("again", JSON.stringify({ itemId: "q" })), toolUse("other", "mcp__nimis__close_item"), toolResult("other", JSON.stringify({ itemId: "q" })),
  ));
  expect([...placeAsked(timeline, [{ id: "q", toolUseId: "first", state: { is: "open" } }], 0, () => false).byCall.keys()]).toEqual(["again"]);
});

describe("gaps", () => {
  const stored = (seq: number, event: ThreadEvent): StoredEvent => ({ seq, threadId: "t", at: seq, event });
  const text = (seq: number) => stored(seq, { kind: "user", text: String(seq) });
  const call = (seq: number) => stored(seq, { kind: "reply", id: String(seq), blocks: [{ type: "tool", id: `c${seq}`, name: "Bash", input: { command: "ls" } }] });

  it("shows each after the last event before it, also at the end", () => {
    const keys = (gaps: number[]) => buildTimeline([text(1), text(2), text(5)], undefined, gaps).items.map((item) => item.key);
    expect(keys([])).toEqual(["1", "2", "5"]);
    expect(keys([2, 5])).toEqual(["1", "2", "2.gap", "5", "5.gap"]);
    expect(keys([0])).toEqual(["0.gap", "1", "2", "5"]);
    expect(buildTimeline([], undefined, [0]).items).toMatchObject([{ kind: "gap" }]);
  });

  it("splits a run of tool calls, so it's not hidden in the group", () => {
    const { items } = buildTimeline([call(1), call(4)], undefined, [1]);
    expect(timelineRows(items, 0, null, "hide", new Set()).map((row) => row.kind)).toEqual(["activity", "gap", "activity"]);
  });
});
