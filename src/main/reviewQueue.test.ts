import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { MAX_REVIEW_ACTION, MAX_REVIEW_ENTRIES, MAX_REVIEW_TEXT, reviewPrLink } from "@shared/reviewQueue";
import type { Thread, ThreadLink } from "@shared/types";
import { makeProject, tempDir, waitFor } from "../test/helpers";
import { createHandlers } from "./api";
import { MIGRATIONS, Store } from "./db";
import { nimisMcp } from "./mcp";

async function setUp() {
  const t = await makeProject();
  const start = async (prompt: string) => {
    const { id } = await t.backend.createThread({ projectId: t.project.id, workspace: "local", permissionMode: "auto", prompt });
    await waitFor(() => t.statusOf(id) === "idle", "idle");
    return id;
  };
  const worker = await start("worker");
  const lead = await start("lead");
  const call = async (self: string, name: "list_review_queue" | "edit_review_queue", input: Record<string, unknown> = {}) => {
    const { content: [{ text }], isError } = await nimisMcp(t.backend, self).call(name, input);
    if (isError) throw new Error(text);
    return JSON.parse(text);
  };
  const add = async (self: string, action: string, more = {}): Promise<number> =>
    (await call(self, "edit_review_queue", { action, changed: "The parser", tested: "Unit tests. Not Linux.", ...more })).entryId;
  const actions = () => t.backend.reviewQueue.list().map((e) => e.action);
  const changes = () => t.events.filter((e) => e.type === "review-queue-changed").length;
  return { ...t, start, worker, lead, call, add, actions, changes };
}

describe("the review queue", () => {
  it("is one list any thread adds to and curates, naming who last wrote each entry", async () => {
    const t = await setUp();
    const first = await t.add(t.worker, "Review the\n parser", { pr: "https://github.com/acme/app/pull/12/files", unsure: "The error path" });
    const second = await t.add(t.lead, "Decide on the name", { threadId: t.worker });
    expect(t.backend.reviewQueue.list()).toMatchObject([
      { id: first, threadId: t.worker, authorId: t.worker, action: "Review the parser", pr: "acme/app#12", unsure: "The error path" },
      { id: second, threadId: t.worker, authorId: t.lead, pr: null, unsure: null },
    ]);
    // Moving an entry isn't writing it.
    await t.call(t.lead, "edit_review_queue", { order: [second] });
    expect(t.backend.reviewQueue.list().map((e) => [e.id, e.authorId])).toEqual([[second, t.lead], [first, t.worker]]);
    // Rewriting keeps the place and whatever isn't given.
    await t.call(t.lead, "edit_review_queue", { entryId: first, tested: "Everything", unsure: null });
    expect(t.backend.reviewQueue.list()[1]).toMatchObject({ id: first, threadId: t.worker, authorId: t.lead, action: "Review the parser", pr: "acme/app#12", tested: "Everything", unsure: null });
    expect((await t.call(t.worker, "list_review_queue")).items).toMatchObject([{ entryId: second }, { entryId: first, thread: { id: t.worker }, writtenBy: { id: t.lead }, pr: "acme/app#12" }]);
    // Combining work can move an entry to another thread and drop its PR.
    await t.call(t.lead, "edit_review_queue", { entryId: first, threadId: t.lead, pr: null });
    expect(t.backend.reviewQueue.list()[1]).toMatchObject({ id: first, threadId: t.lead, pr: null, tested: "Everything" });
    // Each edit tells every window.
    expect(t.changes()).toBe(5);
  });

  it("combines entries in one step, and does all of an edit or none of it", async () => {
    const t = await setUp();
    const [a, b, c] = [await t.add(t.worker, "A"), await t.add(t.worker, "B"), await t.add(t.worker, "C")];
    await expect(t.call(t.lead, "edit_review_queue", { entryId: 99, action: "X", remove: [a] })).rejects.toThrow(/No entry has the id 99/);
    await expect(t.call(t.lead, "edit_review_queue", { entryId: a, action: "X", remove: [a] })).rejects.toThrow(/not both/);
    // A failure partway, as here with a thread deleted meanwhile, undoes the removal before it.
    const { id: _, ...written } = t.backend.reviewQueue.list()[2];
    expect(() => t.store.editReviewQueue({ write: { ...written, threadId: "missing" }, remove: [a] })).toThrow(/FOREIGN KEY/);
    expect(t.actions()).toEqual(["A", "B", "C"]);
    const { queue } = await t.call(t.lead, "edit_review_queue", { entryId: c, action: "B and C", remove: [b, 99], order: [c, 99, c] });
    expect(queue).toEqual([{ entryId: c, threadId: t.worker, action: "B and C" }, { entryId: a, threadId: t.worker, action: "A" }]);
  });

  it("refuses incomplete, oversized and misdirected edits", async () => {
    const t = await setUp();
    const edit = (input: Record<string, unknown>) => t.call(t.worker, "edit_review_queue", input);
    const whole = { action: "Review", changed: "x", tested: "y" };
    for (const [input, error] of [
      [{}, /Give an entry to write/], [{ entryId: 1 }, /Give the fields/], [{ action: "Review" }, /needs action, changed and tested. Missing: changed, tested\.$/],
      [{ ...whole, action: "x".repeat(MAX_REVIEW_ACTION + 1) }, /action/], [{ ...whole, action: " " }, /action/],
      [{ ...whole, threadId: "missing" }, /No thread has the id/],
      [{ ...whole, pr: "https://github.com/acme/app/issues/3" }, /isn't a GitHub pull request/], [{ ...whole, pr: "CLD-12" }, /isn't a GitHub pull request/],
      [{ ...whole, pr: "acme/app#0" }, /isn't a GitHub pull request/], [{ ...whole, pr: "#12" }, /isn't a GitHub pull request/], [{ ...whole, pr: "" }, /isn't a GitHub pull request/],
      ...(["changed", "tested", "unsure"] as const).map((field) => [{ ...whole, [field]: "x".repeat(MAX_REVIEW_TEXT + 1) }, new RegExp(field)] as const),
    ] as const) await expect(edit(input), JSON.stringify(input)).rejects.toThrow(error);
    expect(t.actions()).toEqual([]);
    expect(t.changes()).toBe(0);
    // A field the tool doesn't have is refused rather than dropped, or this rewrite would add a second entry.
    await expect(edit({ ...whole, id: 1 })).rejects.toThrow(/Unrecognized key/);
    const tool = nimisMcp(t.backend, t.worker).server().tools.find((d) => d.name === "edit_review_queue")!;
    expect(await tool.run({ ...whole, id: 1 })).toMatchObject({ isError: true });
    expect(t.actions()).toEqual([]);
    await edit(whole);
    for (let i = 1; i < MAX_REVIEW_ENTRIES; i++) await t.add(t.worker, `Entry ${i}`);
    await expect(edit(whole)).rejects.toThrow(/at most 30/);
    // Making room in the same edit works.
    await edit({ ...whole, remove: [t.backend.reviewQueue.list()[0].id] });
    expect(t.backend.reviewQueue.list()).toHaveLength(MAX_REVIEW_ENTRIES);
    t.store.updateThread(t.worker, { permissionMode: "plan" });
    await expect(edit(whole)).rejects.toThrow(/plan mode/);
    expect((await t.call(t.worker, "list_review_queue")).items).toHaveLength(MAX_REVIEW_ENTRIES);
    await t.backend.settleThread(t.worker);
    await expect(t.call(t.worker, "list_review_queue")).rejects.toThrow(/unavailable for this action/);
  });

  it("changes only when an agent or the user changes it", async () => {
    const t = await setUp();
    t.github.put("acme/app", { kind: "github-pr", number: 12, title: "Parser", state: "open" });
    await t.backend.addLink(t.worker, "https://github.com/acme/app/pull/12", "implementing");
    const failing = await t.add(t.worker, "Failing", { pr: "acme/app#12" });
    const plain = await t.add(t.lead, "Plain");
    const before = { entries: t.backend.reviewQueue.list(), changes: t.changes() };
    // CI passing, a merged PR, another turn and settling: the PR's state shows beside the entry, which stays as it was.
    t.github.put("acme/app", { kind: "github-pr", number: 12, title: "Parser", state: "open" });
    t.github.setStatus("acme/app", 12, { checks: "passing", running: 0 });
    await t.backend.refreshLinks(t.worker);
    expect(t.backend.getThread(t.worker)!.links[0].pr?.checks).toBe("passing");
    t.github.put("acme/app", { kind: "github-pr", number: 12, title: "Parser", state: "merged" });
    await t.backend.refreshLinks(t.worker);
    t.backend.sendUserMessage(t.lead, "another turn");
    await waitFor(() => t.statusOf(t.lead) === "idle" && t.eventKinds(t.lead).filter((k) => k === "turn-end").length === 2, "second turn");
    await t.backend.settleThread(t.worker);
    expect({ entries: t.backend.reviewQueue.list(), changes: t.changes() }).toEqual(before);
    expect((await t.call(t.lead, "list_review_queue")).items[0]).toMatchObject({ entryId: failing, prState: "merged" });
    // Automatic cleanup deletes settled threads, so even that leaves the entry.
    await t.backend.deleteThread(t.worker, false);
    expect(t.backend.reviewQueue.list()).toMatchObject([{ id: failing, threadId: null, authorId: null, pr: "acme/app#12" }, { id: plain }]);
    expect((await t.call(t.lead, "list_review_queue")).items[0]).toMatchObject({ thread: "deleted thread", writtenBy: "deleted thread" });
    await t.call(t.lead, "edit_review_queue", { entryId: failing, action: "Read the merged PR" });
    expect(t.backend.reviewQueue.list()[0]).toMatchObject({ threadId: null, authorId: t.lead, action: "Read the merged PR" });

    const api = createHandlers(t.backend, {} as never) as unknown as { reviewQueue(): Promise<unknown[]>; dismissReviewEntry(id: number): Promise<void> };
    expect(await api.reviewQueue()).toHaveLength(2);
    const sent = t.changes();
    await api.dismissReviewEntry(failing);
    expect(t.actions()).toEqual(["Plain"]);
    expect(t.changes()).toBe(sent + 1);
    // An id is never used again, so a stale one can't reach a later entry.
    await api.dismissReviewEntry(plain);
    expect(await t.add(t.lead, "Next")).toBeGreaterThan(plain);
  });

  it("knows a PR from any thread linked to it, but not from a settled one that stopped checking", () => {
    const link = (extra: Partial<ThreadLink>) => ({ kind: "github-pr", ref: "acme/app#12", state: "open", updatedAt: 1, ...extra }) as ThreadLink;
    const thread = (links: ThreadLink[], settledAt: number | null = null) => ({ links, settledAt }) as Thread;
    const state = (...threads: Thread[]) => reviewPrLink("acme/app#12", threads)?.state;
    expect(state(thread([link({})]), thread([link({ ref: "Acme/App#12", state: "draft", updatedAt: 2 }), link({ kind: "github-issue", state: "closed", updatedAt: 3 })]))).toBe("draft");
    expect(state(thread([link({ updatedAt: 2 })], 1))).toBeUndefined();
    expect(state(thread([link({ updatedAt: 2 })], 1), thread([link({ state: "draft" })]))).toBe("draft");
    expect(state(thread([link({ state: "merged" })], 1))).toBe("merged");
    expect(state(thread([link({ ref: "acme/app#1" })]))).toBeUndefined();
  });

  it("is added to an existing database, and kept across a restart", () => {
    const file = join(tempDir(), "nimis.db");
    new Store(file, MIGRATIONS.slice(0, MIGRATIONS.findIndex((m) => m.includes("CREATE TABLE review_queue"))));
    const entry = { threadId: null, authorId: null, pr: null, action: "Look", changed: "x", tested: "y", unsure: null, updatedAt: 1 };
    new Store(file).editReviewQueue({ write: entry });
    expect(new Store(file).listReviewQueue()).toEqual([{ id: 1, ...entry }]);
  });
});
