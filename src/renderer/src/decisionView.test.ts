import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { DecisionsView } from "./Decisions";
import { describe, expect, it } from "vitest";
import type { TrackedWork } from "@shared/tracker";
import type { ApprovalRequest, Thread } from "@shared/types";
import { changeVisibility, isHidden, pendingDecisions } from "./decisionView";

const thread = (id: string) => ({ id, title: `T ${id}` }) as Thread;
const approval = (id: string, threadId: string, extra: Partial<ApprovalRequest> = {}): ApprovalRequest => ({
  id,
  threadId,
  toolUseId: `tu-${id}`,
  toolName: "Bash",
  input: { command: "npm publish" },
  ...extra,
});
const work = (id: string, extra: Partial<TrackedWork> = {}) =>
  ({ id, title: `Work ${id}`, nextStep: `Next for ${id}`, status: "open", waitingOnUser: true, threadIds: [], progressAt: 10, ...extra }) as TrackedWork;
const assistant = { ...thread("asst"), assistant: true } as Thread;

describe("pendingDecisions", () => {
  it("hides pending decisions for snoozed workers and restores them on wake", () => {
    const rows = (snoozedUntil: number | null) => pendingDecisions(
      [approval("ask", "a"), approval("other", "b")],
      [assistant, { ...thread("a"), snoozedUntil }, thread("b")],
      [work("fix", { threadIds: ["a"] })],
    ).map(row => row.key);
    expect(rows(123)).toEqual(["other"]);
    expect(rows(null)).toEqual(expect.arrayContaining(["ask", "other", "work:fix"]));
  });

  it("says what each approval and question needs, oldest first", () => {
    const question = approval("q", "b", {
      toolName: "AskUserQuestion",
      input: { questions: [{ question: "Which database?", header: "DB", options: [{ label: "SQLite" }], multiSelect: false }, { question: "Port?", header: "P", options: [{ label: "80" }], multiSelect: false }] },
      requestedAt: 100,
    });
    const call = approval("a", "a", { reason: "Ships the release", requestedAt: 200, agentId: "task-1" });
    const result = pendingDecisions([call, question], [thread("a"), thread("b")], []);
    expect(result.map((d) => [d.kind, d.action, d.detail, d.since])).toEqual([
      ["question", "Answer 2 questions", "Which database? (and 1 more)", 100],
      ["approval", "Allow or deny Bash for a sub-agent", "npm publish — Ships the release", 200],
    ]);
  });

  it("words a single question and a plain approval", () => {
    const one = approval("q", "a", { toolName: "AskUserQuestion", input: { questions: [{ question: "Ship it?", header: "", options: [{ label: "Yes" }], multiSelect: false }] }, requestedAt: 1 });
    const plain = approval("b", "a", { requestedAt: 2 });
    expect(pendingDecisions([one, plain], [thread("a")], []).map((d) => [d.action, d.detail])).toEqual([
      ["Answer a question", "Ship it?"],
      ["Allow or deny Bash", "npm publish"],
    ]);
  });

  it("includes open tracked work waiting on the user, answered in the assistant", () => {
    const items = [work("w1"), work("w2", { waitingOnUser: false }), work("w3", { status: "done" }), work("w4", { status: "dropped" })];
    // progressAt also moves for other reasons, so it isn't shown as the wait.
    expect(pendingDecisions([], [thread("a"), assistant], items)).toMatchObject([
      { key: "work:w1", kind: "work", thread: assistant, action: "Work w1", detail: "Open the conversation for context.", since: null, deadline: null },
    ]);
    // Without an assistant there's nowhere to answer it.
    expect(pendingDecisions([], [thread("a")], items)).toMatchObject([]);
  });

  it("leaves out what belongs to a deleted thread and puts unknown times last", () => {
    const result = pendingDecisions([approval("x", "gone", { requestedAt: 1 }), approval("y", "a"), approval("z", "a", { requestedAt: 5 })], [thread("a")], []);
    expect(result.map((d) => d.key)).toEqual(["z", "y"]);
  });
});

it("explains legacy refs from linked PRs without showing tracker notes or granting inferred targets", () => {
  const worker = { ...thread("worker"), title: "Find files", links: [
    { threadId: "worker", kind: "github-pr", role: "implementing", ref: "org/app#42", state: "open",
      title: "Search recent files", pr: { head: "abc", conflicts: false, checks: "passing" } },
  ] } as Thread;
  const settled = { ...worker, id: "old", settledAt: 1, links: worker.links.map(l => ({
    ...l, threadId: "old", pr: { ...l.pr!, conflicts: true, head: "old" },
  })) };
  const row = (extra: Partial<TrackedWork>) => pendingDecisions([], [assistant, settled, worker], [work("1", {
    title: "Org/App#42", mode: "normal", doneWhen: "Find files by name", nextStep: "314 tests abcdef123", ...extra,
  })])[0];
  expect(row({}).work).toMatchObject({ title: "Search recent files", summary: "Find files by name", worker, ship: null });
  const pr = "org/app#42";
  expect(row({ pr }).work?.ship?.pr).toBe(pr);
  expect(row({ pr, nextStep: "Hold for review" }).work).toMatchObject({ ship: null, state: "On hold · Checks passed" });
  expect(JSON.stringify(row({ pr }))).not.toContain("314 tests");
});

it("only hides that version of a work decision, never a tool call", () => {
  const rows = pendingDecisions([approval("x", assistant.id)], [assistant], [work("1")]);
  const key = rows[1].visibilityKey!;
  expect(rows.map(d => isHidden(d, { [key]: -1, x: -1 }))).toEqual([false, true]);
  expect(isHidden(rows[1], { [key]: Date.now() - 1 })).toBe(false);
  expect(isHidden(rows[1], { [key]: Date.now() + 60_000 })).toBe(true);
  expect(isHidden(rows[1], {})).toBe(false);
  const [updated] = pendingDecisions([], [assistant], [work("1", { updatedAt: 2 })]);
  expect(isHidden(updated, { [key]: -1 })).toBe(false);
});

it("keeps ordinary coordinators, follow-ups and full approval input, but refuses ambiguous PR actions", () => {
  const owner = { ...thread("owner"), status: "idle", headline: { choice: "Choose?", text: "Costs differ.", seq: 4 } } as Thread;
  const pr = "org/app#42";
  const worker = (id: string) => ({ ...thread(id), status: "idle", links: [
    { threadId: id, kind: "github-pr", role: "implementing", ref: pr, state: "open", pr: { head: "abc", conflicts: false } },
  ] }) as Thread;
  const item = work("1", { pr, mode: "normal", ownerId: owner.id, threadIds: ["a"] });
  const call = approval("id", "a");
  const rows = pendingDecisions([call], [owner, worker("a"), worker("b")], [item]);
  expect(rows.find(d => d.request)?.request).toEqual(call);
  expect(rows.find(d => d.replySeq)).toMatchObject({ thread: owner, replySeq: 4 });
  expect(rows.find(d => d.work)).toMatchObject({ thread: owner, work: { ship: null, feedback: null } });
  expect(pendingDecisions([], [owner, worker("a")], [item]).find(d => d.work)?.work).toMatchObject({ ship: null, feedback: { worker: "a" } });
});

it("folds only identical choices into the same owner's structured questions and work", () => {
  const owner = { ...assistant, status: "idle", headline: { choice: "CSV or JSON?", seq: 7, text: "Exports ready." } } as Thread;
  const other = { ...owner, assistant: false, id: "other" };
  const item = work("1", { nextStep: "CSV  or JSON?" });
  const native = approval("n", owner.id, { toolName: "AskUserQuestion", input: { questions: [
    { question: "CSV or JSON?", options: [{ label: "CSV" }] },
  ] } });
  expect(pendingDecisions([native], [owner, other], []).map(d => d.key)).toEqual(["reply:other:7", "n"]);
  const rows = pendingDecisions([], [owner, other], [item]);
  expect(rows.map(d => d.key)).toEqual(["reply:other:7", "work:1"]);
  expect(rows[1].followUp).toMatchObject({ thread: owner, action: "CSV or JSON?", replySeq: 7 });
  expect(rows[1].work?.summary).toBe(pendingDecisions([], [assistant], [item])[0].work?.summary);
  const html = renderToStaticMarkup(createElement(DecisionsView, {
    decisions: [rows[1]], projects: [], openThread() {}, hidden: {}, setHidden() {}, trackedWorkError: "",
  }));
  expect(html).toContain("CSV or JSON?");
  expect(html).toContain("Send reply");
  expect(html).toContain("Snooze 1h");
  const worker = { ...thread("worker"), snoozedUntil: 123 };
  const linked = { ...item, threadIds: [worker.id] };
  const hidden = { [rows[1].visibilityKey!]: -1 };
  expect(pendingDecisions([], [owner, worker], [linked])).toEqual([]);
  const awake = pendingDecisions([], [owner, { ...worker, snoozedUntil: null }], [linked]);
  expect(awake).toHaveLength(1);
  expect(isHidden(awake[0], hidden)).toBe(true);
  const [reply] = pendingDecisions([], [owner], [work("1")]);
  expect(reply.replySeq).toBe(7);
  expect(isHidden(reply, { "reply:asst:7": -1 })).toBe(true);
  for (const patch of [{ status: "running" as const }, { settledAt: 1 }, { snoozedUntil: 1 }]) {
    expect(pendingDecisions([], [{ ...owner, ...patch }], [])).toEqual([]);
  }
});

it("restores only replies hidden together with work and renders a matching title once", () => {
  const owner = { ...assistant, status: "idle", headline: { choice: "CSV  or JSON?", seq: 7, text: "Ready" } } as Thread;
  const [card] = pendingDecisions([], [owner], [work("1", { title: "CSV or JSON?", updatedAt: 1 })]);
  const html = renderToStaticMarkup(createElement(DecisionsView, {
    decisions: [card], projects: [], openThread() {}, hidden: {}, setHidden() {}, trackedWorkError: "",
  }));
  expect(html.match(/CSV\s+or JSON\?/g)).toHaveLength(1);
  const reply = card.followUp!;
  const together = changeVisibility({}, card, -1);
  expect(isHidden(reply, together)).toBe(true);
  expect(isHidden(reply, changeVisibility(together, card))).toBe(false);
  const alone = changeVisibility({}, reply, -1);
  const snoozed = changeVisibility(alone, card, Date.now() + 3600000);
  expect(snoozed[reply.key]).toBe(-1);
  expect(changeVisibility(snoozed, card)).toEqual(alone);
});
