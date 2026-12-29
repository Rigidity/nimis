// What a phone gets of a long thread: every event, with older tool output left out until it's asked for.

import { describe, expect, it, onTestFinished } from "vitest";
import type { EventsAnswer, StoredEvent, ThreadEvent, ToolResult } from "@shared/types";
import { makeProject, waitFor } from "../test/helpers";
import { timelinePage } from "../test/timelinePage";
import { createHandlers } from "./api";
import { RECENT_EVENTS, withoutOldOutput } from "./toolOutput";

const LONG = "a line of output\n".repeat(200);
const call = (id: string, name = "Bash"): ThreadEvent => ({ kind: "reply", blocks: [{ type: "tool", id, name, input: {} }] });
const result = (toolId: string, text = LONG, more: Partial<ToolResult> = {}): ThreadEvent => ({ kind: "tool-results", results: [{ toolId, text, isError: false, ...more }] });
const stored = (events: ThreadEvent[]): StoredEvent[] => events.map((event, i) => ({ threadId: "t", seq: i + 1, at: i, event }));
const filler = (n: number): ThreadEvent[] => Array.from({ length: n }, (_, i) => ({ kind: "user", text: String(i) }));
const resultsOf = ({ event }: StoredEvent) => (event.kind === "imported" ? event.message : event) as Extract<ThreadEvent, { kind: "tool-results" }>;

describe("leaving out older tool output", () => {
  it("marks output before the newest events, and changes nothing else", () => {
    const events = stored([{ kind: "user", text: "go" }, call("old"), result("old"), call("edge"), result("edge"), ...filler(RECENT_EVENTS - 1)]);
    const sent = withoutOldOutput(events);
    expect(resultsOf(sent[2]).results).toEqual([{ toolId: "old", text: "", leftOut: true, isError: false }]);
    // The first of the newest.
    expect(sent.filter((e, i) => e !== events[i])).toEqual([sent[2]]);
    // A closed card still says it failed.
    expect(resultsOf(withoutOldOutput(stored([call("a"), result("a", LONG, { isError: true }), ...filler(RECENT_EVENTS)]))[1]).results).toEqual([{ toolId: "a", text: "", leftOut: true, isError: true }]);
    expect(withoutOldOutput(events.slice(3))).toEqual(events.slice(3));
  });

  it("keeps what a closed card or row shows", () => {
    const kept: [string, ThreadEvent, ThreadEvent][] = [
      ["short output", call("a"), result("a", "x".repeat(1000))],
      ["a sub-agent's report", call("a", "Agent"), result("a")],
      ["a sub-agent another tool started", { kind: "task", change: "started", taskId: "t", toolId: "a", type: "agent" }, result("a")],
      ["a dashboard question", call("a", "mcp__nimis__ask_user"), result("a")],
      ["a question put off", call("a", "AskUserQuestion"), result("a")],
      ["a thread it started", call("a", "mcp__nimis__create_thread"), result("a")],
      ["a local page", call("a"), result("a", LONG + "Local: \x1b[36mhttp://localhost:\x1b[1m5173\x1b[22m/")],
      ["a call that isn't here", call("b"), result("a")],
    ];
    for (const [what, reply, output] of kept) {
      // The task's call is among them too.
      const events = stored([...(reply.kind === "task" ? [call("a", "Skill")] : []), reply, output, ...filler(RECENT_EVENTS)]);
      expect(withoutOldOutput(events), what).toEqual(events);
    }
  });

  it("leaves out what only looks like that", () => {
    const local = LONG + " http://localhost:5173/";
    const background: ThreadEvent = { kind: "task", change: "started", taskId: "t", toolId: "a", type: "command" };
    for (const [tool, text, extra] of [["Read", local], ["mcp__nimis__read_code", LONG], ["Bash", LONG, background]] as [string, string, ThreadEvent?][]) {
      const events = withoutOldOutput(stored([call("a", tool), ...(extra ? [extra] : []), result("a", text), ...filler(RECENT_EVENTS)]));
      expect(events.flatMap((e) => (e.event.kind === "tool-results" ? e.event.results.map((r) => r.leftOut) : [])), tool).toEqual([true]);
    }
  });

  it("leaves it out of an imported conversation, and of only some of an event's results", () => {
    const imported = (message: ThreadEvent) => ({ kind: "imported", message }) as ThreadEvent;
    const both: ThreadEvent = { kind: "tool-results", results: [{ toolId: "a", text: LONG, isError: false }, { toolId: "b", text: "short", isError: false }] };
    const [, sent] = withoutOldOutput(stored([imported({ kind: "reply", blocks: [{ type: "tool", id: "a", name: "Bash", input: {} }, { type: "tool", id: "b", name: "Bash", input: {} }] }), imported(both), ...filler(RECENT_EVENTS)]));
    expect(resultsOf(sent).results).toEqual([{ toolId: "a", text: "", leftOut: true, isError: false }, { toolId: "b", text: "short", isError: false }]);
  });
});

async function setup() {
  const t = await makeProject();
  onTestFinished(() => t.backend.shutdown());
  const { id } = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local" });
  await waitFor(() => t.statusOf(id) === "idle" && t.results(id).length === 1, "the first turn");
  const add = (event: ThreadEvent) => t.backend["appendEvent"](id, event)!;
  /** A tool call and its output, whose event it returns. */
  const run = (toolId: string) => (add(call(toolId)), add(result(toolId, toolId + LONG)));
  const old = [run("one"), run("two")];
  for (const event of filler(RECENT_EVENTS)) add(event);
  const page = timelinePage(id, t, { leaveOutOldOutput: true });
  await page.open();
  const output = (seq: number) => resultsOf(page.shown().find((e) => e.seq === seq)!).results[0];
  const last = () => (page.answers.at(-1) as EventsAnswer).events;
  return { ...t, id, add, run, old, page, output, last, handlers: createHandlers(t.backend, {} as never) };
}

describe("a phone showing a long thread", () => {
  it("gets every event, with older output marked, and that output when it's asked for", async () => {
    const t = await setup();
    const all = t.backend.getEvents(t.id);
    expect(t.page.shown().map((e) => e.seq)).toEqual(all.map((e) => e.seq));
    expect(t.old.map((e) => t.output(e.seq))).toEqual([{ toolId: "one", text: "", leftOut: true, isError: false }, { toolId: "two", text: "", leftOut: true, isError: false }]);
    await t.page.fetchOutput(t.old[0].seq, "one");
    expect(t.output(t.old[0].seq)).toEqual({ toolId: "one", text: "one" + LONG, isError: false });
    expect(t.output(t.old[1].seq).leftOut).toBe(true);
    await t.page.fetchOutput(t.old[1].seq, "two");
    expect(t.page.shown()).toEqual(all);
  });

  it("catches up on only what it missed, and keeps the output it has", async () => {
    const t = await setup();
    await t.page.fetchOutput(t.old[0].seq, "one");
    t.page.drop();
    const missed = t.add({ kind: "user", text: "missed" });
    await t.page.reconnect();
    expect(t.last()).toEqual([missed]);
    expect(t.output(t.old[0].seq).text).toBe("one" + LONG);
    expect(t.output(t.old[1].seq).leftOut).toBe(true);
  });

  it("keeps the output it has through a reload of the whole thread", async () => {
    const t = await setup();
    // One fetched, and one that was new when it came and is old by now.
    await t.page.fetchOutput(t.old[0].seq, "one");
    const live = t.run("live");
    for (const event of filler(RECENT_EVENTS)) t.add(event);
    expect(t.output(live.seq).text).toBe("live" + LONG);
    t.page.drop();
    const [first] = t.backend.getEvents(t.id);
    t.store.holdInterrupted(t.id, "Review the queue", [], [{ seq: first.seq, direct: false, report: false, text: "hello" }]);
    await t.page.reconnect();
    // All of it, as an event had changed, with both left out.
    expect(t.last()).toHaveLength(t.backend.getEvents(t.id).length);
    expect(resultsOf(t.last().find((e) => e.seq === live.seq)!).results[0].leftOut).toBe(true);
    expect(t.output(live.seq)).toEqual({ toolId: "live", text: "live" + LONG, isError: false });
    expect(t.output(t.old[0].seq).text).toBe("one" + LONG);
    expect(t.output(t.old[1].seq).leftOut).toBe(true);
    // The page's copy is trusted again.
    t.page.drop();
    await t.page.reconnect();
    expect(t.last()).toEqual([]);
  });

  it("does the same with an imported conversation", async () => {
    const t = await setup();
    const imported = (message: ThreadEvent) => t.add({ kind: "imported", message } as ThreadEvent);
    imported(call("copied"));
    const { seq } = imported(result("copied"));
    for (const event of filler(RECENT_EVENTS)) t.add(event);
    const page = timelinePage(t.id, t, { leaveOutOldOutput: true });
    await page.open();
    const output = () => resultsOf(page.shown().find((e) => e.seq === seq)!).results[0];
    expect(output().leftOut).toBe(true);
    await page.fetchOutput(seq, "copied");
    page.drop();
    t.store.holdInterrupted(t.id, "Review the queue", [], [{ seq: 1, direct: false, report: false, text: "hello" }]);
    await page.reconnect();
    expect(output()).toEqual({ toolId: "copied", text: LONG, isError: false });
    for (const [i, tool] of ["one", "two"].entries()) await page.fetchOutput(t.old[i].seq, tool);
    expect(page.shown()).toEqual(t.backend.getEvents(t.id));
  });

  it("leaves older output out of a long catch-up too", async () => {
    const t = await setup();
    t.page.drop();
    const early = t.run("early");
    for (const event of filler(RECENT_EVENTS)) t.add(event);
    const late = t.run("late");
    await t.page.reconnect();
    expect(t.last()).toHaveLength(RECENT_EVENTS + 4);
    expect(t.output(early.seq).leftOut).toBe(true);
    expect(t.output(late.seq).text).toBe("late" + LONG);
  });

  it("is told when the output is gone, and gets only the thread's own", async () => {
    const t = await setup();
    const { seq } = t.old[0];
    const gone = "It isn't stored any more.";
    const other = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local" });
    for (const [thread, at, tool] of [[other.id, seq, "one"], [t.id, seq, "two"], [t.id, seq - 1, "one"], [t.id, 1, "one"], ["missing", seq, "one"]] as const) {
      expect(() => t.handlers.toolOutput(thread, at, tool)).toThrow(gone);
    }
    expect(await t.handlers.toolOutput(t.id, seq, "one")).toBe("one" + LONG);
    await t.backend.deleteThread(t.id, false);
    await expect(t.page.fetchOutput(seq, "one")).rejects.toThrow(gone);
  });
});

describe("versions that don't know of it", () => {
  it("gives an older page all output, however it asks", async () => {
    const t = await setup();
    const all = t.backend.getEvents(t.id);
    expect(await t.handlers.getEvents(t.id)).toEqual(all);
    const older = timelinePage(t.id, t);
    await older.open();
    expect(older.shown()).toEqual(all);
  });

  it("shows all that an older nimis sends", async () => {
    const t = await setup();
    const all = t.backend.getEvents(t.id);
    for (const answer of [all, { version: "a", events: all }]) {
      const page = timelinePage(t.id, { ...t, getEvents: () => answer }, { leaveOutOldOutput: true });
      await page.open();
      expect(page.shown()).toEqual(all);
    }
  });
});
