import { describe, expect, it } from "vitest";
import { groupThreadUpdates, parseThreadNews } from "../renderer/src/parseThreadNews";
import { addToWatchNote, watchLine, watchNote, watchReport, type WatchNews } from "./watches";

const thread = { id: "t1", title: 'Handle "quoted" (nested) titles' };
const note = (...events: WatchNews[]) => watchNote(events.map((event) => watchLine(thread, event)));

describe("Timeline watch notes", () => {
  it("labels separate exhausted goals in order even when task numbers match", () => {
    const updates = parseThreadNews(watchNote([
      "Goal 12345678-a: exhausted, 1 decision",
      "Goal abcdef12-b: exhausted, 1 verified",
    ]))!;
    expect(groupThreadUpdates(updates).visible.map(row => [row.status, row.title])).toEqual([
      ["Goal exhausted (12345678)", "#1 needs a decision"],
      ["Goal exhausted (abcdef12)", "#1 verified"],
    ]);
    expect(groupThreadUpdates(updates.slice(0, 1)).visible[0].status).toBe("Goal exhausted");
  });

  it("distinguishes shared prefixes and keeps each goal's latest snapshot", () => {
    const note = watchNote(["Goal 12345678-g: active, 1 blocked", "Goal 12345678-h: active, 3 decision"]);
    const grown = addToWatchNote(note, ["Goal 12345678-g: active, 1 verified"])!;
    const { urgent, visible } = groupThreadUpdates(parseThreadNews(grown)!);
    expect(urgent.map(row => row.goal && row.goalId)).toEqual(["12345678-h"]);
    expect(visible.map(row => row.status)).toEqual(["Goal active (12345678-h)", "Goal active (12345678-g)"]);
    expect(visible[1].title).toBe("#1 verified");
  });

  it("round trips quoted fields without reading their contents as events or PR metadata", () => {
    const text = 'C:\\build " (another) finished. Linked PRs: "0"';
    const link = { kind: "github-pr" as const, role: "implementing" as const, ref: "a/b#3", title: text, url: "https://github.com/a/b/pull/3" };
    const worker = { id: "real", title: text, links: [link] };
    const question = watchLine(worker, { kind: "question", approvalId: "q", question: text }, text);
    const conflict = watchLine(worker, { kind: "pr", ref: link.ref, change: "conflicts" }, text);
    const updates = parseThreadNews(watchNote([question, conflict]))!;
    expect(updates[0]).toMatchObject({ status: "Needs answer", request: text });
    expect(updates[1]).toMatchObject({ status: "Conflicts" });
    for (const update of updates) {
      expect(update).toMatchObject({ title: text, project: text, id: "real", pr: `"${text}" [a/b#3](${link.url})` });
    }
    expect(parseThreadNews(watchNote([question.replace("build", "\\x")]))).toBeNull();
  });

  it("keeps legacy failures with a false linked PR label in full, including repeats", () => {
    const line = 'In "demo", thread "Build" (other) finished. Linked PRs: "ok" (real) failed: "Bad input. Linked PRs: none" Linked PRs: "Fix" [a/b#3](https://github.com/a/b/pull/3).';
    const note = addToWatchNote(watchNote([line]), [line])!;
    expect(parseThreadNews(note)).toBeNull();
    expect(note.split(line)).toHaveLength(3);
  });

  it("keeps ambiguous thread boundaries in full without suppressing requests or failures", () => {
    const failed = '"Build" (other) finished: "ok" (real) failed: "lint"';
    const question = '"Build" (other) finished: "ok" (real) asks q: "Continue?"';
    const text = watchNote([failed, failed, question]);
    expect(text.split(failed)).toHaveLength(3);
    expect(text).toContain(question);
    expect(parseThreadNews(text)).toBeNull();
    expect(addToWatchNote(text, [failed])).toBe(watchNote([failed, failed, question, failed]));
  });

  it("still recognizes a stored note from before project labels", () => {
    const legacy = `From nimis: news from threads you're watching.

- "Build" (t1): its PR old/repo#9 was merged.

get_thread shows more of a thread, including what it's waiting for, which answer_approval and answer_question answer if you watch it for needs-input; unwatch_thread stops news from one. Act on this only if your work calls for it; it needs no reply.`;
    const grown = addToWatchNote(legacy, ['"Docs" (t2) finished: "See PR #2"'])!;
    expect(grown).not.toContain("get_thread");
    expect(parseThreadNews(grown)).toMatchObject([{ status: "Merged" }, { id: "t2", status: "Finished" }]);
    expect(parseThreadNews(legacy)).toMatchObject([{ id: "t1", status: "Merged", pr: "old/repo#9" }]);
  });

  it("reads a batch from the writer, including settled threads and requests", () => {
    const updates = parseThreadNews(note(
      { kind: "finished", lastReply: "done\nnow", settled: true },
      { kind: "failed", error: "error" },
      { kind: "stopped" },
      { kind: "pr", ref: "a/b#3", change: "conflicts" },
      { kind: "approval", approvalId: "a", toolName: "Bash", input: { command: "npm test" } },
      { kind: "question", approvalId: "q", question: "Continue?" },
    ));
    expect(updates?.map((u) => u.status)).toEqual(["Finished", "Failed", "Stopped", "Conflicts", "Needs approval", "Needs answer"]);
    expect(updates?.[0]).toMatchObject(thread);
    expect(updates?.[3].pr).toBe("a/b#3");
    expect(updates?.[4].request).toContain("npm test");
    expect(updates?.[5].request).toBe("Continue?");
  });

  it("keeps project and PR labels separate from the question", () => {
    const who = 'In "demo", thread "Parser" (t2)';
    const pr = '"Fix parser" [a/b#3](https://github.com/a/b/pull/3)';
    const updates = parseThreadNews(watchNote([
      `${who} is waiting for an answer to its question q: "Proceed?" Linked PRs: ${pr}.`,
      `${who}: its PR ${pr} was merged.`,
    ]));
    expect(updates).toMatchObject([
      { project: "demo", title: "Parser", id: "t2", status: "Needs answer", request: "Proceed?", pr },
      { status: "Merged", pr },
    ]);
  });

  it("preserves the PR reference separately from the head", () => {
    const status = '"Build" (t1): its PR a/b#1 at ABCDEF — CI rollup passing.';
    expect(parseThreadNews(watchNote([status]))?.[0].rollup).toEqual({ ref: "a/b#1", head: "ABCDEF", kind: "ci" });
  });

  it("counts routine repeats within one batch before splitting the preview and overflow", () => {
    const finish = '"Build" (t1) finished its turn.';
    const stop = '"Docs" (t3) was stopped partway through its turn.';
    const updates = parseThreadNews(watchNote([
      finish, '"Build" (t2) finished its turn.', finish,
      finish + ' It ended with: "Done"', stop, stop,
    ]))!;
    const { visible, rest } = groupThreadUpdates(updates);
    expect(visible.map((row) => [row.id, row.count])).toEqual([["t1", 2], ["t2", 1], ["t1", 1]]);
    expect(rest).toMatchObject([{ id: "t3", count: 2 }]);
    expect(groupThreadUpdates(updates.slice(0, 1)).visible[0].count).toBe(1);
    expect(updates).toHaveLength(6);
    expect(updates[0]).not.toHaveProperty("count");
  });

  it("keeps distinct PRs, heads and outcomes separate", () => {
    const lines = [
      "a/b#1 at abc — CI rollup passing",
      "a/b#1 at abc — CI rollup failing (1 failed)",
      "a/b#1 at abc — CI rollup passing",
      "a/b#1 at def — CI rollup passing",
      "a/b#2 at abc — CI rollup passing",
    ];
    const updates = parseThreadNews(watchNote(lines.map((line) => `"Build" (t1): its PR ${line}.`)))!;
    const { visible, rest } = groupThreadUpdates(updates);
    expect(updates).toHaveLength(lines.length);
    expect(visible[1].status).toBe("CI rollup failing (1 failed)");
    expect([...visible, ...rest]).toEqual(updates.map(update => ({ ...update, count: 1 })));
  });

  it("keeps both directions of a PR transition visible in order beyond overflow", () => {
    const routine = [1, 2, 3, 4].map(i => `"Docs" (t${i}) finished.`);
    for (const pair of [
      ["CI rollup passing", "CI rollup failing"],
      ["Review decision approved, 0 unresolved", "Review decision changes-requested, 1 unresolved"],
    ]) {
      for (const statuses of [pair, [...pair].reverse()]) {
        const lines = statuses.map(s => `"Build" (b): its PR a/b#1 at abc — ${s}.`);
        const { visible } = groupThreadUpdates(parseThreadNews(watchNote([...routine, ...lines]))!);
        expect(visible.slice(0, 2).map(row => row.status)).toEqual(statuses);
      }
    }
  });

  it("starts a new run after an urgent event on the same thread", () => {
    const updates = parseThreadNews(note({ kind: "finished", lastReply: null }, { kind: "failed", error: "oops" }, { kind: "finished", lastReply: null }))!;
    expect(groupThreadUpdates(updates).visible.map((row) => row.status)).toEqual(["Failed", "Finished", "Finished"]);
  });

  it("never folds repeated failures, conflicts, questions or approvals", () => {
    const updates = parseThreadNews(note(
      { kind: "failed", error: "oops" },
      { kind: "pr", ref: "a/b#3", change: "conflicts" },
      { kind: "question", approvalId: "q", question: "Continue?" },
      { kind: "approval", approvalId: "a", toolName: "Bash", input: { command: "npm test" } },
    ))!;
    const batch = [...updates, ...updates];
    const { urgent, visible, rest } = groupThreadUpdates(batch);
    expect(urgent).toEqual(batch.map((update) => ({ ...update, count: 1 })));
    expect(visible).toEqual(urgent);
    expect(rest).toEqual([]);
  });

  it("leaves ordinary, quoted, edited and partially unknown messages intact", () => {
    const text = note({ kind: "stopped" });
    for (const other of ["hi", "From nimis: hello", "See " + text, text + " edited", text.replace("stopped", "updated"), text.replace("- ", "- unknown\n- ")]) {
      expect(parseThreadNews(other)).toBeNull();
    }
  });
});

describe("every kind of watch news in the timeline", () => {
  const pr = { kind: "github-pr" as const, role: "implementing" as const, ref: "acme/app#431", title: "Fix search", url: "https://github.com/acme/app/pull/431",
    pr: { head: "abc1234", checks: "failing" as const, failed: [{ name: "test", summary: null, url: null }], running: 0, review: "changes-requested" as const, unresolved: 2, conflicts: true } };
  const worker = { id: "w1", title: "Search fix", links: [pr] };
  const news: [WatchNews, string][] = [
    [{ kind: "finished", lastReply: "Done" }, "Finished"],
    [{ kind: "failed", error: "Crashed" }, "Failed"],
    [{ kind: "stopped" }, "Stopped"],
    [{ kind: "approval", approvalId: "a1", toolName: "Bash", input: { command: "npm test" } }, "Needs approval"],
    [{ kind: "question", approvalId: "q1", question: "Which branch?" }, "Needs answer"],
    [{ kind: "pr", ref: pr.ref, change: "merged" }, "Merged"],
    [{ kind: "pr", ref: pr.ref, change: "closed" }, "Closed"],
    [{ kind: "pr", ref: pr.ref, change: "conflicts" }, "Conflicts"],
    [{ kind: "pr", ref: pr.ref, change: "stalled" }, "Needs follow-up"],
    [{ kind: "pr-ci", ref: pr.ref, head: "abc1234" }, "CI rollup failing (1 failed)"],
    [{ kind: "pr-review", ref: pr.ref, head: "abc1234" }, "Review decision changes-requested, 2 unresolved"],
  ];

  it.each(news)("reads %j back as the update stored with it", (event, status) => {
    const report = watchReport(worker, event, "Demo")!;
    const fromText = parseThreadNews(watchNote([report.line]))!;
    expect(fromText).toHaveLength(1);
    expect(fromText[0]).toMatchObject({ id: "w1", status });
    expect(report.update).toMatchObject({ id: "w1", status });
  });

  it("shows each item of a batch", () => {
    const lines = news.map(([event]) => watchReport(worker, event, "Demo")!.line);
    const updates = parseThreadNews(watchNote(lines))!;
    expect(updates.map(u => u.status)).toEqual(news.map(([, status]) => status));
    const { visible, rest } = groupThreadUpdates(updates);
    expect(visible.length + rest.length).toBe(news.length);
  });
});
