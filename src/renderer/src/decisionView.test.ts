import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { DecisionsView } from "./Decisions";
import { describe, expect, it } from "vitest";
import type { PrAssignment } from "@shared/workDecision";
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
const pr = "org/app#42";
const prLink = (threadId: string, extra: Record<string, unknown> = {}) => ({ threadId, kind: "github-pr", role: "implementing",
  ref: pr, state: "open", title: null, pr: { head: "abc", conflicts: false }, ...extra });
/** An idle worker implementing `pr`. */
const worker = (id: string, extra: Partial<Thread> = {}, link: Record<string, unknown> = {}) =>
  ({ ...thread(id), status: "idle", settledAt: null, snoozedUntil: null, links: [prLink(id, link)], ...extra }) as Thread;
const work = (id: string, extra: Partial<PrAssignment> = {}): PrAssignment =>
  ({ id, ownerId: "asst", assistant: true, pr, threadIds: ["a"], updatedAt: 1, ...extra });
const assistant = { ...thread("asst"), assistant: true } as Thread;

describe("pendingDecisions", () => {
  it("hides pending decisions for snoozed workers and restores them on wake", () => {
    const rows = (snoozedUntil: number | null) => pendingDecisions(
      [approval("ask", "a"), approval("other", "b")],
      [assistant, worker("a", { snoozedUntil }), thread("b")],
      [work("fix")],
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

  it("shows a PR card, answered by its coordinator, once its workers are idle with the PR open", () => {
    const card = (threads: Thread[], items = [work("w1")]) => pendingDecisions([], [assistant, ...threads], items).map(d => d.key);
    expect(pendingDecisions([], [worker("a"), assistant], [work("w1")])).toMatchObject([
      { key: "work:w1", kind: "work", thread: assistant, action: "T a", detail: "Open the pull request to see what changed.", since: null, deadline: null },
    ]);
    expect(card([worker("a", { status: "running" })])).toEqual([]);
    expect(card([worker("a", { settledAt: 1 })])).toEqual([]);
    expect(card([worker("a", {}, { state: "merged" })])).toEqual([]);
    expect(card([worker("a", {}, { state: "draft" })])).toEqual(["work:w1"]);
    expect(card([worker("a")], [work("w1", { threadIds: ["a", "gone"] })])).toEqual([]);
    // Without its coordinator there's nowhere to answer it.
    expect(pendingDecisions([], [worker("a")], [work("w1")])).toEqual([]);
    // An older paired desktop sends tracked work in the same field.
    const legacy = { id: "w9", title: "Old", status: "open", waitingOnUser: true, threadIds: ["a"], pr: null } as unknown as PrAssignment;
    expect(card([worker("a")], [legacy])).toEqual([]);
  });

  it("leaves out what belongs to a deleted thread and puts unknown times last", () => {
    const result = pendingDecisions([approval("x", "gone", { requestedAt: 1 }), approval("y", "a"), approval("z", "a", { requestedAt: 5 })], [thread("a")], []);
    expect(result.map((d) => d.key)).toEqual(["z", "y"]);
  });
});

it("titles a card from its PR and offers Ship only to the assistant on a clean, unheld head", () => {
  const titled = worker("a", { title: "Find files" }, { title: "Search recent files", pr: { head: "abc", conflicts: false, checks: "passing" } });
  const settled = { ...titled, id: "old", settledAt: 1, links: titled.links.map(l => ({ ...l, threadId: "old", pr: { ...l.pr!, conflicts: true, head: "old" } })) };
  const row = (extra: Partial<PrAssignment> = {}) => pendingDecisions([], [assistant, settled, titled], [work("1", extra)])[0];
  expect(row().work).toMatchObject({ title: "Search recent files", summary: "Find files", worker: titled, ship: { pr, head: "abc" } });
  expect(row({ shippingHeld: true }).work).toMatchObject({ ship: null, state: "On hold · Checks passed" });
  expect(row({ assistant: false }).work?.ship).toBeNull();
});

it("only hides that version of a work decision, never a tool call", () => {
  const rows = pendingDecisions([approval("x", assistant.id)], [assistant, worker("a")], [work("1")]);
  const key = rows[1].visibilityKey!;
  expect(rows.map(d => isHidden(d, { [key]: -1, x: -1 }))).toEqual([false, true]);
  expect(isHidden(rows[1], { [key]: Date.now() - 1 })).toBe(false);
  expect(isHidden(rows[1], { [key]: Date.now() + 60_000 })).toBe(true);
  expect(isHidden(rows[1], {})).toBe(false);
  const [updated] = pendingDecisions([], [assistant, worker("a")], [work("1", { updatedAt: 2 })]);
  expect(isHidden(updated, { [key]: -1 })).toBe(false);
});

it("keeps ordinary coordinators, follow-ups and full approval input, but refuses ambiguous PR actions", () => {
  const owner = { ...thread("owner"), status: "idle", headline: { choice: "Choose?", text: "Costs differ.", seq: 4 } } as Thread;
  const item = work("1", { ownerId: owner.id, assistant: false });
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
  const item = work("1");
  const a = worker("a", {}, { title: "CSV  or JSON?" });
  const native = approval("n", owner.id, { toolName: "AskUserQuestion", input: { questions: [
    { question: "CSV or JSON?", options: [{ label: "CSV" }] },
  ] } });
  expect(pendingDecisions([native], [owner, other], []).map(d => d.key)).toEqual(["reply:other:7", "n"]);
  const rows = pendingDecisions([], [owner, other, a], [item]);
  expect(rows.map(d => d.key)).toEqual(["reply:other:7", "work:1"]);
  expect(rows[1].followUp).toMatchObject({ thread: owner, action: "CSV or JSON?", replySeq: 7 });
  expect(rows[1].work?.summary).toBe(pendingDecisions([], [assistant, a], [item])[0].work?.summary);
  const html = renderToStaticMarkup(createElement(DecisionsView, {
    decisions: [rows[1]], projects: [], openThread() {}, hidden: {}, setHidden() {}, assignmentsError: "",
  }));
  expect(html).toContain("CSV or JSON?");
  expect(html).toContain("Send reply");
  expect(html).toContain("Snooze 1h");
  const snoozed = { ...a, snoozedUntil: 123 };
  const hidden = { [rows[1].visibilityKey!]: -1 };
  expect(pendingDecisions([], [owner, snoozed], [item])).toEqual([]);
  const awake = pendingDecisions([], [owner, a], [item]);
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
  const [card] = pendingDecisions([], [owner, worker("a", {}, { title: "CSV or JSON?" })], [work("1")]);
  const html = renderToStaticMarkup(createElement(DecisionsView, {
    decisions: [card], projects: [], openThread() {}, hidden: {}, setHidden() {}, assignmentsError: "",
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
