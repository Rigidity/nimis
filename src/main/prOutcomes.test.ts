import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { modelOutcomes } from "@shared/prOutcomes";
import type { LinkRole } from "@shared/types";
import { makeProject, tempDir, waitFor } from "../test/helpers";
import { MIGRATIONS, Store } from "./db";
import { githubLink, type LinkRecord } from "./links";
import { outcomeSummary, prsOfTurn } from "./prOutcomes";
import type { Backend } from "./backend";

const OPUS = "claude-opus-5-6";
const HAIKU = "claude-haiku-5-5";

function makeStore(migrations?: readonly string[], file = join(tempDir(), "nimis.db")) {
  const store = new Store(file, migrations);
  if (!store.getProject("p")) store.insertProject({ id: "p", name: "Project", path: "/p", setupScript: "", createdAt: 0 });
  const thread = (id: string, extra: { parentId?: string; assistant?: boolean; provider?: "claude" | "codex" } = {}) =>
    store.insertThread({
      id, projectId: "p", title: id, titleSource: "user", titledAtTurn: 0, status: "idle", workspace: "local", cwd: "/p", worktreePath: null, branch: null,
      sessionId: null, provider: "claude", model: null, permissionMode: "auto", effort: "medium", costUsd: 0, error: null, createdAt: 0, updatedAt: 0, ...extra,
    });
  /** Links `threadId` to PR `n` at `at`, or changes that link. */
  const link = (threadId: string, n: number, at: number, change: Partial<LinkRecord> = {}) => {
    const before = store.findLink(threadId, `o/r#${n}`);
    store.saveLink({
      ...(before ?? { ...githubLink("o/r", "github-pr", n), id: `${threadId}-${n}`, threadId, role: "implementing", source: "auto", title: `PR ${n}`, state: "open", pr: null, createdAt: at, dismissed: false }),
      updatedAt: at, ...change,
    });
  };
  /** Links `threadId` to issue `n`, which isn't a PR and takes no usage. */
  const issue = (threadId: string, n: number, at: number) => link(threadId, n, at, { ...githubLink("o/r", "github-issue", n) });
  /** A Claude turn of `threadId`'s that ran from `from` to `to`. */
  const turn = (threadId: string, from: number, to: number, costUsd: number, model: string | null = OPUS) => {
    store.updateThread(threadId, { model });
    store.insertTurnUsage({ threadId, projectId: "p", threadTitle: threadId, provider: "claude", account: "claude", at: to, startedAt: from, costUsd, shares: null });
  };
  const work = (since = 0) => Object.fromEntries(store.prs.list(since).map((p) => [p.ref, p.work.map((w) => [w.model, w.role, w.amount])]));
  const record = (report: Parameters<typeof store.prs.record>[0]) => store.prs.record(report, (ref) => githubLink("o/r", "github-issue", ref.replace(/^.*#/, "")));
  return { store, file, thread, link, issue, turn, work, record };
}

describe("usage per merged PR", () => {
  it("counts a turn toward the PRs open during it, evenly, and earlier work toward the next PR", () => {
    const t = makeStore();
    t.thread("a");
    t.issue("a", 50, 0);
    t.turn("a", 0, 10, 1); // before any PR
    t.link("a", 1, 15);
    t.turn("a", 11, 20, 2); // opened PR 1
    t.link("a", 2, 25);
    t.turn("a", 21, 30, 4); // both open
    t.link("a", 1, 35, { state: "merged" });
    t.turn("a", 31, 40, 8); // merged PR 1 halfway through
    t.turn("a", 50, 60, 16); // only PR 2 is open
    t.link("a", 2, 70, { state: "merged" });
    t.turn("a", 80, 90, 32); // nothing left to count it toward
    expect(t.work()).toEqual({ "o/r#1": [[OPUS, "implementing", 1 + 2 + 2 + 4]], "o/r#2": [[OPUS, "implementing", 2 + 4 + 16]] });
    expect(t.work(40)).toEqual({ "o/r#2": [[OPUS, "implementing", 22]] });
  });

  it("counts reviewers by role, and an unlinked worker as the thread that started it", () => {
    const t = makeStore();
    t.thread("lead");
    t.thread("worker", { parentId: "lead" });
    t.thread("helper", { parentId: "worker" });
    t.thread("reviewer", { parentId: "lead" });
    t.link("lead", 1, 5);
    t.link("reviewer", 1, 6, { role: "reviewing" });
    t.turn("lead", 7, 10, 1);
    t.turn("worker", 7, 11, 2, HAIKU);
    t.turn("helper", 7, 12, 4, HAIKU);
    t.turn("reviewer", 7, 13, 8);
    t.link("lead", 1, 20, { state: "merged" });
    const expected = { "o/r#1": [[OPUS, "implementing", 1], [HAIKU, "implementing", 6], [OPUS, "reviewing", 8]] };
    expect(t.work()).toEqual(expected);
    // Cleaning up the threads keeps what they used.
    for (const id of ["lead", "worker", "helper", "reviewer"]) t.store.deleteThread(id);
    expect(t.work()).toEqual(expected);
  });

  it("leaves out assistants, removed links, closed PRs and PRs linked only after they merged", () => {
    const t = makeStore();
    t.thread("assistant", { assistant: true });
    t.thread("a");
    t.link("assistant", 1, 1);
    t.link("a", 1, 1);
    t.link("a", 2, 1);
    t.link("a", 3, 1);
    t.link("a", 3, 2, { dismissed: true });
    t.link("a", 4, 3, { state: "merged" });
    t.turn("assistant", 3, 4, 100);
    t.turn("a", 3, 4, 2);
    t.link("a", 2, 5, { state: "closed" });
    expect(() => t.record({ pr: "#2", reviewRounds: 1 })).toThrow(/No thread on this computer has worked on o\/r#2/);
    t.turn("a", 6, 7, 4); // PR 2 no longer takes a share
    for (const n of [1, 3]) t.link("a", n, 8, { state: "merged" });
    // All of its work goes to the one PR it kept.
    expect(t.work()).toEqual({ "o/r#1": [[OPUS, "implementing", 6]] });
  });

  it("follows a PR that is closed, reopened and merged, keeping the first merge it sees", () => {
    const t = makeStore();
    t.thread("a");
    t.thread("settled");
    t.link("a", 1, 1);
    t.link("settled", 1, 1);
    t.link("a", 1, 10, { state: "closed" });
    t.link("settled", 1, 11, { role: "reviewing" }); // still says open
    t.link("a", 2, 12);
    t.turn("a", 13, 14, 1);
    t.turn("settled", 13, 14, 2);
    t.link("settled", 2, 14);
    t.link("a", 2, 15, { state: "merged" });
    // Closed for both threads, though only one of them saw it.
    expect(t.work()).toEqual({ "o/r#2": [[OPUS, "implementing", 3]] });
    t.link("a", 1, 20, { state: "open" });
    t.link("a", 1, 30, { state: "merged" });
    t.link("settled", 1, 40, { state: "merged" });
    expect(t.store.prs.list(0).map((p) => [p.ref, p.mergedAt])).toEqual([["o/r#1", 30], ["o/r#2", 15]]);
  });

  it("takes a PR that had already merged for a reference, which keeps no usage from anything else", () => {
    const t = makeStore();
    t.thread("lead");
    t.thread("helper", { parentId: "lead" });
    t.link("lead", 1, 1);
    t.link("helper", 7, 2, { state: null });
    t.turn("helper", 3, 4, 2, HAIKU);
    t.turn("lead", 3, 5, 1);
    t.link("helper", 7, 6, { state: "merged" }); // GitHub's first answer
    t.link("helper", 7, 7, { role: "reviewing" });
    t.link("lead", 1, 8, { state: "merged" });
    expect(t.work()).toEqual({ "o/r#1": [[HAIKU, "implementing", 2], [OPUS, "implementing", 1]] });
  });

  it("dates a merge from when it was seen, even through a link made after the last look", () => {
    const t = makeStore();
    t.thread("a");
    t.thread("reviewer");
    t.link("a", 1, 1);
    t.link("reviewer", 1, 5, { role: "reviewing", state: null });
    t.turn("a", 4, 8, 7);
    t.turn("reviewer", 5, 8, 3);
    t.link("reviewer", 1, 9, { state: "merged" });
    t.link("a", 1, 10, { state: "merged" });
    expect(t.work()).toEqual({ "o/r#1": [[OPUS, "implementing", 7], [OPUS, "reviewing", 3]] });
  });

  it("keeps a PR that merged unseen away from a thread that links it later", () => {
    const t = makeStore();
    t.thread("author");
    t.thread("b");
    t.link("author", 7, 1);
    t.turn("author", 2, 3, 5);
    t.store.updateThread("author", { settledAt: 4 }); // so Nimis stops looking at PR 7
    t.turn("b", 10, 11, 50, HAIKU);
    t.link("b", 7, 12, { state: null });
    t.link("b", 7, 13, { state: "merged" });
    t.link("b", 8, 14);
    t.link("b", 8, 20, { state: "merged" });
    expect(t.work()).toEqual({ "o/r#7": [[OPUS, "implementing", 5]], "o/r#8": [[HAIKU, "implementing", 50]] });
  });

  it("follows a link's role, and learns of a merge from an assistant's link", () => {
    const t = makeStore();
    t.thread("assistant", { assistant: true });
    t.thread("reviewer");
    t.link("reviewer", 1, 1);
    t.link("assistant", 1, 2);
    t.turn("reviewer", 3, 4, 2);
    t.link("reviewer", 1, 5, { role: "reviewing" });
    expect(t.store.prs.unreported("reviewer")).toEqual([]);
    t.link("assistant", 1, 6, { state: "merged" }); // the reviewer is settled, so its own link stays open
    expect(t.work()).toEqual({ "o/r#1": [[OPUS, "reviewing", 2]] });
  });

  it("keeps Codex tokens apart from Claude dollars", () => {
    const t = makeStore();
    t.thread("a", { provider: "codex" });
    t.link("a", 1, 1);
    t.store.updateThread("a", { model: "gpt-6.3-astra" });
    const request = { turnId: "one", input: 90, output: 10, cached: 50, reasoning: 5 };
    t.store.insertCodexRequest("a", { ...request, cumulative: 100 }, 2);
    t.store.insertCodexRequest("a", { ...request, cumulative: 200 }, 3);
    t.turn("a", 4, 5, 3); // after switching provider
    t.link("a", 1, 9, { state: "merged" });
    expect(t.store.prs.list(0)[0].work).toEqual([
      { provider: "claude", model: OPUS, role: "implementing", amount: 3 },
      { provider: "codex", model: "gpt-6.3-astra", role: "implementing", amount: 200 },
    ]);
    expect(modelOutcomes(t.store.prs.list(0)).map((m) => [m.provider, m.usage])).toEqual([["claude", { average: 3, prs: 1 }], ["codex", { average: 200, prs: 1 }]]);
  });

  it("splits Codex tokens by turn and model", () => {
    const t = makeStore();
    t.thread("a", { provider: "codex" });
    const request = (turnId: string, at: number, tokens: number, model: string) => {
      t.store.updateThread("a", { model });
      t.store.insertCodexRequest("a", { turnId, input: tokens, output: 0, cached: 0, reasoning: 0, cumulative: at }, at);
    };
    t.link("a", 1, 1);
    request("one", 2, 100, "gpt-6.3-astra");
    request("one", 10, 20, "gpt-6.3-astra"); // the turn that merged PR 1
    t.link("a", 1, 8, { state: "merged" });
    t.link("a", 2, 9);
    request("two", 12, 3, "gpt-6.3-astra");
    request("two", 13, 4, "gpt-6.2-sol");
    t.link("a", 2, 20, { state: "merged" });
    expect(t.work()).toEqual({
      "o/r#1": [["gpt-6.3-astra", "implementing", 60]],
      "o/r#2": [["gpt-6.3-astra", "implementing", 63], ["gpt-6.2-sol", "implementing", 4]],
    });
    const backend = { now: () => 90 * 86_400_000 + 15, getPrOutcomes: (since: number) => t.store.prs.list(since) } as unknown as Backend;
    // Only PR 2 merged in the last 90 days.
    expect(outcomeSummary(backend)).toMatchObject({ mergedPrs: { note: expect.stringContaining("don't compare models directly"), models: [
      { model: "gpt-6.2-sol", prs: 1, usagePerPr: { tokens: 4, prs: 1 }, reviewRounds: "not reported", prsWithReportedFix: 0 },
      { model: "gpt-6.3-astra", prs: 1, usagePerPr: { tokens: 63, prs: 1 }, reviewRounds: "not reported", prsWithReportedFix: 0 },
    ] } });
  });

  it("carries open PRs and workers over an upgrade, without guessing earlier models or old PRs", () => {
    const old = makeStore(MIGRATIONS.slice(0, MIGRATIONS.findIndex((m) => m.includes("CREATE TABLE pr_threads"))));
    const db = old.store["db"];
    old.thread("a");
    old.thread("worker", { parentId: "a" });
    db.exec("INSERT INTO turn_usage (thread_id, project_id, thread_title, at, cost_usd) VALUES ('a', 'p', 'a', 5, 50)");
    for (const [n, state] of [[1, "open"], [2, "merged"], [3, "closed"]] as const) old.link("a", n, 1, { state });
    old.issue("a", 50, 1);
    old.thread("assistant", { assistant: true });
    old.link("assistant", 1, 1);
    old.thread("private");
    db.exec("UPDATE threads SET privacy = 'private' WHERE id = 'private'");
    old.link("private", 4, 1);
    old.link("a", 5, 1, { dismissed: true });
    old.link("worker", 6, 1, { state: null, role: "reviewing" });
    for (const n of [2, 3]) old.link("worker", n, 1); // settled before it could see the merge
    db.close();
    const t = makeStore(undefined, old.file);
    expect(t.store["db"].prepare("SELECT pr, thread_id AS thread, role FROM pr_threads ORDER BY pr").all()).toEqual([
      { pr: "o/r#1", thread: "a", role: "implementing" }, { pr: "o/r#6", thread: "worker", role: "reviewing" },
    ]);
    expect(t.store["db"].prepare("SELECT count(*) AS n FROM prs").get()).toEqual({ n: 2 });
    t.link("worker", 6, 2, { dismissed: true });
    expect(t.record({ pr: "#1", reviewRounds: 2 })).toBe("Recorded for o/r#1.");
    expect(() => t.record({ pr: "#2", reviewRounds: 2 })).toThrow(/No thread on this computer/);
    t.link("a", 2, 6, { role: "reviewing" }); // saving an old link again doesn't make it open
    t.link("a", 3, 6, { role: "reviewing" });
    t.link("worker", 2, 6, { state: "merged" }); // resumed, it catches up on the old merge
    t.turn("a", 6, 7, 2);
    t.turn("worker", 6, 7, 4, HAIKU);
    expect(t.store.prs.list(0)).toEqual([]);
    t.link("a", 1, 9, { state: "merged" });
    const [pr, ...others] = t.store.prs.list(0);
    expect(others).toEqual([]);
    expect(pr).toMatchObject({ partial: true, reviewRounds: 2 });
    expect(pr.work.map((w) => [w.model, w.amount]).sort()).toEqual([[HAIKU, 4], [OPUS, 2]]);
    // An incomplete figure stays out of the averages.
    const backend = { now: () => 0, getPrOutcomes: () => [pr] } as unknown as Backend;
    expect(outcomeSummary(backend)).toMatchObject({ mergedPrs: { models: [{ usagePerPr: "unknown" }, { usagePerPr: "unknown" }] } });
    expect(modelOutcomes([pr]).find((m) => m.model === OPUS)).toEqual({ provider: "claude", model: OPUS, prs: 1, usage: null, reviewRounds: { average: 2, prs: 1 }, fixedLater: 0 });
  });

  it("gives a turn no PR when its thread has none coming", () => {
    const linked = { pr: "o/r#1", threadId: "a", role: "implementing" as LinkRole, linkedAt: 5, mergedAt: 10 };
    expect(prsOfTurn({ startedAt: 10, at: 12 }, [linked])).toEqual([]);
    expect(prsOfTurn({ startedAt: 9, at: 12 }, [linked])).toEqual([linked]);
  });
});

describe("what agents report", () => {
  function merged() {
    const t = makeStore();
    t.thread("a");
    for (const n of [1, 2, 3]) {
      t.link("a", n, n * 10);
      t.turn("a", n * 10 + 1, n * 10 + 2, n);
      if (n < 3) t.link("a", n, n * 10 + 5, { state: "merged" });
    }
    return t;
  }

  it("keeps review rounds and fixes, unknown until reported and replaced by a new report", () => {
    const t = merged();
    const shown = () => t.store.prs.list(0).map((p) => [p.ref, p.reviewRounds, p.fixedBy]);
    expect(shown()).toEqual([["o/r#2", null, []], ["o/r#1", null, []]]);
    expect(t.store.prs.unreported("a")).toEqual(["o/r#1", "o/r#2", "o/r#3"]);
    expect(t.record({ pr: "#1", reviewRounds: 0 })).toBe("Recorded for o/r#1.");
    t.record({ pr: "#2", reviewRounds: 4, fixes: ["#1", "#1"] });
    t.record({ pr: "#2", reviewRounds: 5 });
    t.record({ pr: "#3", fixes: ["#1"] });
    // PR 3's fix hasn't merged.
    expect(shown()).toEqual([["o/r#2", 5, []], ["o/r#1", 0, ["o/r#2"]]]);
    expect(t.store.prs.unreported("a")).toEqual(["o/r#3"]);
    t.record({ pr: "#2", fixes: [] });
    expect(shown()).toEqual([["o/r#2", 5, []], ["o/r#1", 0, []]]);
  });

  it("takes a repository's name in any case", () => {
    const t = makeStore();
    t.thread("a");
    t.link("a", 1, 1, githubLink("O/R", "github-pr", 1));
    t.link("a", 2, 1);
    t.record({ pr: "#1", reviewRounds: 2 });
    t.store.prs.record({ pr: "#2", fixes: ["#1"] }, (ref) => githubLink("O/r", "github-pr", ref.replace("#", "")));
    t.store.saveLink({ ...t.store.findLink("a", "O/R#1")!, state: "merged", updatedAt: 3 });
    t.link("a", 2, 3, { state: "merged" });
    expect(t.store.prs.list(0).find((p) => p.ref === "O/R#1")).toMatchObject({ reviewRounds: 2, fixedBy: ["o/r#2"] });
  });

  it("averages over the PRs that have a report, and says how many", () => {
    const t = merged();
    t.record({ pr: "#1", reviewRounds: 3 });
    t.record({ pr: "#2", fixes: ["#1"] });
    expect(modelOutcomes(t.store.prs.list(0))).toEqual([
      { provider: "claude", model: OPUS, prs: 2, usage: { average: 1.5, prs: 2 }, reviewRounds: { average: 3, prs: 1 }, fixedLater: 1 },
    ]);
    const backend = { now: () => 1000, getPrOutcomes: () => t.store.prs.list(0) } as unknown as Backend;
    expect(outcomeSummary(backend)).toMatchObject({ mergedPrs: { days: 90, models: [
      { model: OPUS, prs: 2, usagePerPr: { usd: 1.5, prs: 2 }, reviewRounds: { average: 3, prs: 1 }, prsWithReportedFix: 1 },
    ] } });
    expect(outcomeSummary({ ...backend, getPrOutcomes: () => [] } as unknown as Backend)).toEqual({ mergedPrs: "No usage by model recorded for PRs merged in the last 90 days." });
  });

  it("refuses what it can't place, changing nothing", () => {
    const t = merged();
    expect(() => t.record({ pr: "#1" })).toThrow(/reviewRounds, fixes or both/);
    expect(() => t.record({ pr: "#99", reviewRounds: 1 })).toThrow(/No thread on this computer has worked on o\/r#99/);
    expect(() => t.record({ pr: "#1", reviewRounds: 1, fixes: ["#1"] })).toThrow(/can't fix itself/);
    expect(() => t.store.prs.record({ pr: "ABC-1", reviewRounds: 1 }, () => ({ kind: "jira", ref: "ABC-1", url: null }))).toThrow(/Jira ticket/);
    expect(t.store.prs.list(0).map((p) => p.reviewRounds)).toEqual([null, null]);
    t.link("a", 50, 100, { state: "merged" }); // linked for reference
    t.thread("assistant", { assistant: true });
    t.link("assistant", 51, 100);
    expect(t.record({ pr: "#1", fixes: ["#50", "#77"] })).toMatch(/No thread on this computer has worked on o\/r#50, o\/r#77, so/);
    expect(() => t.record({ pr: "#51", reviewRounds: 1 })).toThrow(/No thread on this computer/);
    expect(t.store.prs.unreported("a")).not.toContain("o/r#50");
  });
});

it("records a thread's PR from its own turns, through its tools", async () => {
  const t = await makeProject();
  const { id } = await t.backend.createThread({ projectId: t.project.id, prompt: "openpr", workspace: "worktree", model: OPUS, permissionMode: "bypassPermissions" });
  const send = async (text: string) => {
    const before = t.results(id).length;
    t.backend.sendMessage(id, text);
    await waitFor(() => t.results(id).length > before && t.statusOf(id) === "idle", text);
  };
  await waitFor(() => t.results(id).length === 1 && t.statusOf(id) === "idle", "the PR");
  await t.backend.refreshLinks(id);
  const [{ ref }] = t.thread(id)!.links;
  await send(`recordpr ${ref} 3`);
  const before = t.events.length;
  await t.backend.recordPrOutcome(id, { pr: ref, reviewRounds: 3 });
  expect(t.events.slice(before).map((e) => e.type)).toContain("thread-updated"); // refreshes an open history
  expect(t.backend.getPrOutcomes(0)).toEqual([]);
  await send("mergepr");
  await t.backend.refreshLinks(id);
  const model = t.thread(id)!.model;
  expect(t.backend.getPrOutcomes(0)).toMatchObject([{ ref, reviewRounds: 3, partial: false, work: [{ provider: "claude", model, role: "implementing" }] }]);
  // All of the thread's turns count.
  const spent = t.backend.getUsageHistory(0).reduce((sum, turn) => sum + turn.costUsd, 0);
  expect(t.backend.getPrOutcomes(0)[0].work[0].amount).toBeCloseTo(spent);
  // Each started when it really did, so one that merges its PR partway through still counts.
  const durations = t.results(id).map((end) => end.durationMs);
  expect(durations.every((ms) => ms)).toBe(true);
  expect(t.store["db"].prepare("SELECT model, at - started_at AS ms FROM turn_usage ORDER BY at").all()).toEqual(durations.map((ms) => ({ model, ms })));
});
