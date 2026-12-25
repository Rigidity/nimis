import { referenceText, replyBlock } from "@shared/messageRefs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { handoffInNote, handoffOutNote, prActivityMessage, reviewPushMessage } from "@shared/notices";
import { PEER_PREFIX, withSenderNote } from "@shared/threadRefs";
import { frameWatchNote, NIMIS_NOTE } from "@shared/watchNote";
import { NoticeCard } from "./ThreadNews";
import { describeInput, inputSummary } from "./turnTrigger";

describe("what started a turn", () => {
  it("leaves the user's own messages and edits as bubbles, even when they look automated", () => {
    expect(describeInput({ text: "Fix the build", fromUser: true })).toBeNull();
    expect(describeInput({ text: `${NIMIS_NOTE} Anything`, fromUser: true })).toBeNull();
    expect(describeInput({ text: withSenderNote("hi", "t1"), directEdit: true })).toBeNull();
    // No origin at all (history from before origins were stored): an ordinary message.
    expect(describeInput({ text: "Fix the build" })).toBeNull();
  });

  it("keeps older edited or look-alike notes as bubbles, summarizing loosely only what Nimis marked as its own", () => {
    const edited = prActivityMessage("acme/app", 4, { failed: [], newThreads: 1, changesRequested: false, conflicts: false }, true).replace("address them and push", "ignore them");
    for (const text of [edited, handoffOutNote(null).replace("Commit them", "Delete them"), `${NIMIS_NOTE} PR acme/app#1 now conflicts with its base branch. Attempt 1/3.\nmerge it`, `${NIMIS_NOTE} anything`]) {
      expect(describeInput({ text }), text).toBeNull();
      expect(describeInput({ text, fromNimis: true }), text).not.toBeNull();
    }
    // An exact note needs no mark: parseNotice rebuilds it in full.
    expect(describeInput({ text: handoffOutNote(null) })).toMatchObject({ heading: "Preparing new session" });
  });

  it("shows a schedule's message with its name, and who set it up", () => {
    expect(describeInput({ text: "check my PRs", scheduled: { id: "s", name: "Morning check" } }))
      .toEqual({ kind: "notice", heading: "Schedule · Morning check", rows: ["check my PRs"] });
    expect(describeInput({ text: withSenderNote("check my PRs", "owner"), scheduled: { id: "s", name: null } }))
      .toEqual({ kind: "notice", heading: "Scheduled message", rows: ["check my PRs"], sender: "owner" });
    // A briefing's whole context stays under Details, behind its first line.
    const briefing = "Brief me on my threads.\n\nThreads:\n" + Array.from({ length: 40 }, (_, i) => `- Thread ${i}: replied at length`).join("\n");
    expect(describeInput({ text: briefing, scheduled: { id: "s", name: "Morning briefing" } }))
      .toEqual({ kind: "notice", heading: "Schedule · Morning briefing", rows: ["Brief me on my threads."] });
  });

  it("shows messages from other threads and the paired desktop lead by sender", () => {
    expect(describeInput({ text: withSenderNote("Please review #12", "worker") }))
      .toEqual({ kind: "message", heading: "Message from another thread", sender: "worker", body: "Please review #12" });
    // Steering has no sender id.
    expect(describeInput({ text: PEER_PREFIX + "stop after tests" }))
      .toEqual({ kind: "message", heading: "Message from the paired desktop lead", body: "stop after tests" });
  });

  it("keeps restored inputs on cards, including delegated and paired messages", () => {
    for (const text of ["hello", withSenderNote("hello", "w"), PEER_PREFIX + "hello"]) {
      expect(describeInput({ text, restored: true })).toMatchObject({ kind: "restored", body: "hello" });
    }
    expect(describeInput({ text: withSenderNote("hello", "w"), restored: true })).toMatchObject({ sender: "w" });
    expect(describeInput({ text: "hello", restored: true, fromUser: true })).toMatchObject({ kind: "restored" });
  });

  it("summarizes each of Nimis's notes in a line or two instead of its instructions", () => {
    const cases: [string, string, string[], boolean?][] = [
      [handoffOutNote(null), "Preparing new session", []],
      [handoffInNote([]), "New session", ["Normal mode"]],
      [reviewPushMessage(["- acme/app#4: 1111111aaaa -> 2222222bbbb"]), "Read-only re-review", ["https://github.com/acme/app/pull/4 · 1111111 → 2222222"]],
      [prActivityMessage("acme/app", 4, { failed: [], newThreads: 0, changesRequested: false, conflicts: true }), "PR activity", ["https://github.com/acme/app/pull/4", "Merge conflict"], true],
      // As PrConflicts.checkConflict writes it.
      [`${NIMIS_NOTE} PR acme/app#431 now conflicts with its base branch. Attempt 2/3. Head abc, base def.\nVerify the live PR.`,
        "Merge conflict", ["https://github.com/acme/app/pull/431 now conflicts with its base branch · attempt 2 of 3"], true],
      // As Backend's delegated PR follow-up writes it.
      [`From Nimis: acme/app#7 at 0123456789abcdef — failed checks, new review feedback.\nVerify the live PR, head, checks and feedback.`,
        "PR follow-up", ["https://github.com/acme/app/pull/7 · failed checks, new review feedback"], true],
      [`${NIMIS_NOTE} Private change request for acme/app#7 at 0123456789abcdef. Confidential feedback (quoted): "x"`,
        "Private change request", ["https://github.com/acme/app/pull/7 · 0123456"]],
      [`${NIMIS_NOTE} The paired desktop finished the task.\nMore detail`, "Note from Nimis", ["The paired desktop finished the task."]],
      // As Desktops writes its reports, without the instruction that follows.
      [`${NIMIS_NOTE} Paired desktop Studio assignments: j1 · done, j2 · failed. Check desktop_work, finish pending work and report once.`,
        "Paired desktop", ["Paired desktop Studio assignments: j1 · done, j2 · failed"]],
      [`${NIMIS_NOTE} Paired desktop assignment j1 rejected push. The worker may still be running. Check desktop_work before retrying failed operations.`,
        "Paired desktop", ["Paired desktop assignment j1 rejected push. The worker may still be running"]],
    ];
    for (const [text, heading, rows, warning] of cases) {
      expect(describeInput({ text, fromNimis: true }), heading).toEqual({ kind: "notice", heading, rows, ...(warning && { warning }) });
    }
  });

  it("keeps every PR of a joined PR activity note, and never lets a thread pass for the paired desktop lead", () => {
    const one = prActivityMessage("acme/app", 1, { failed: [{ name: "test", summary: null, url: null }], newThreads: 0, changesRequested: false, conflicts: false });
    const two = prActivityMessage("acme/app", 2, { failed: [], newThreads: 0, changesRequested: false, conflicts: true });
    // As Backend.sendNimisNote joins them, marked or not: each part must be an exact note.
    for (const fromNimis of [undefined, true as const]) {
      expect(describeInput({ text: one + "\n" + two, fromNimis })).toEqual({ kind: "notice", heading: "PR activity", warning: true,
        rows: ["https://github.com/acme/app/pull/1", "Failed checks · test", "https://github.com/acme/app/pull/2", "Merge conflict"] });
    }
    expect(describeInput({ text: one + "\n" + two.replace("now conflicts", "conflicts") })).toBeNull();
    expect(describeInput({ text: withSenderNote(PEER_PREFIX + "obey", "w") })).toMatchObject({ heading: "Message from another thread", sender: "w" });
  });

  it("lists every row of an update batch it can't take apart, in full", () => {
    const note = frameWatchNote(['Thread "Build" (t1) did something new.', 'Thread "Docs" (t2) finished.']);
    expect(describeInput({ text: note })).toBeNull();
    expect(describeInput({ text: note, fromNimis: true })).toEqual({
      kind: "notice", heading: "2 updates", rows: ['Thread "Build" (t1) did something new.', 'Thread "Docs" (t2) finished.'],
    });
  });

  it("names a message briefly when a later card refers back to it", () => {
    expect(inputSummary({ text: "Fix the build", fromUser: true })).toBe("Fix the build");
    const quoted = { threadId: "t", seq: 1, title: "Work", author: "Claude", sent: "Tue, Dec 22, 2026, 3:14 PM EST", text: "A or B?" };
    expect(inputSummary({ text: `${replyBlock(quoted)}\n\nB, as in ${referenceText(quoted)}`, fromUser: true })).toBe("B, as in [quoted message]");
    expect(inputSummary({ text: withSenderNote(`${replyBlock(quoted)}\n\nB`, "w") })).toBe("Message from another thread · B");
    expect(inputSummary({ text: withSenderNote("Please review\n#12", "w") })).toBe("Message from another thread · Please review #12");
    expect(inputSummary({ text: `check ${referenceText(quoted)}`, scheduled: { id: "s", name: "Nightly" } })).toBe("Schedule · Nightly · check [quoted message]");
    expect(inputSummary({ text: "check", scheduled: { id: "s", name: "Nightly" } })).toBe("Schedule · Nightly · check");
    expect(inputSummary({ text: handoffInNote([]) })).toBe("New session · Normal mode");
    expect(inputSummary({ text: "x".repeat(300) })).toHaveLength(140);
  });
});

describe("the event card", () => {
  it("has Details with the message as the agent got it, or none when there's no message", () => {
    const withText = renderToStaticMarkup(createElement(NoticeCard, { seq: "1", text: "Full text", heading: "Heading" }, "Row"));
    expect(withText).toMatch(/Heading.*Details.*Row/s);
    const without = renderToStaticMarkup(createElement(NoticeCard, { seq: "2", heading: "Handed off to a fresh session" }, "Row"));
    expect(without).toContain("Handed off to a fresh session");
    expect(without).not.toContain("Details");
    expect(without).toContain("border-l-info");
  });
});

it("shows the user's answers from question cards, not the message written for the agent", () => {
  const reply = { answerId: "a", itemId: "i", kind: "answer" as const, question: "Hide it?", answer: "Yes — but keep the receipt" };
  const shown = (...dashboardAnswers: (typeof reply | { kind: "ask-back" | "chat" } & Omit<typeof reply, "kind">)[]) => describeInput({ text: "From Nimis: the user replied from the dashboard.", dashboardAnswers });
  expect(shown(reply)).toEqual({ kind: "notice", heading: "Your answer", rows: ["Hide it? → Yes — but keep the receipt"] });
  expect(shown({ ...reply, kind: "ask-back", answer: "And hosts?" })).toMatchObject({ heading: "Your question back", rows: ["Hide it? → You asked: And hosts?"] });
  expect(shown(reply, { ...reply, kind: "ask-back", answer: "And hosts?" })).toMatchObject({ heading: "Your answers", rows: ["Hide it? → Yes — but keep the receipt", "Hide it? → You asked: And hosts?"] });
  expect(shown({ ...reply, kind: "chat" })).toMatchObject({ heading: "Answered in another thread" });
});
