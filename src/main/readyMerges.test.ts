import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { pairRevision } from "@shared/readyMerges";
import type { PrStatus } from "@shared/types";
import { commit, makeProject, makeRepo, sh, tempDir, waitFor } from "../test/helpers";
import { compareHeads, ReadyMerges } from "./readyMerges";
import { remoteCallAllowed } from "./remote";

it("detects conflicting heads without touching the checkout, writing project objects or invoking merge drivers", async () => {
  const dir = tempDir();
  const path = makeRepo(join(dir, "demo"));
  const ran = join(dir, "driver");
  sh(path, "config", "merge.custom.driver", `touch '${ran}'`);
  commit(path, ".gitattributes", "*.md merge=custom\n");
  sh(path, "switch", "-c", "one");
  commit(path, "README.md", "left");
  const one = sh(path, "rev-parse", "HEAD");
  sh(path, "switch", "-c", "two", "main");
  commit(path, "README.md", "right");
  const two = sh(path, "rev-parse", "HEAD");
  sh(path, "switch", "-c", "three", "main");
  commit(path, "third", "independent");
  const three = sh(path, "rev-parse", "HEAD");
  writeFileSync(join(path, "README.md"), "dirty");
  const before = () => ["status --porcelain", "diff", "show-ref", "count-objects"].map(cmd => sh(path, ...cmd.split(" ")));
  const initial = before();
  expect(await compareHeads(path, one, two)).toBe("conflict");
  expect(await compareHeads(path, one, three)).toBe("clean");
  expect(await compareHeads(path, one, "f".repeat(40))).toBeUndefined();
  expect(await compareHeads(path, "--help", three)).toBeUndefined();
  expect(existsSync(ran)).toBe(false);
  expect(before()).toEqual(initial);
});

const repo = "acme/app";
const ref = (n: number) => `${repo}#${n}`;
const base = "a".repeat(40);
const target = (n: number) => ({ repo, branch: `pr-${n}`, base: "main", baseHead: base });

async function setup(count = 3) {
  const t = await makeProject();
  const { id } = await t.backend.createThread({ projectId: t.project.id, prompt: "work", workspace: "local" });
  await waitFor(() => t.statusOf(id) === "idle", "idle");
  const put = (n: number, change: Partial<PrStatus> = {}, name = ref(n)) => {
    const pr: PrStatus = { target: target(n), head: n.toString(16).padStart(40, "0"), checks: null, failed: [], running: 0, review: null, unresolved: 0, conflicts: false, below: null, ...change };
    t.store.saveLink({ id: String(n), ref: name, threadId: id, kind: "github-pr", url: null, pr,
      role: "implementing", source: "agent", title: null, state: "open", createdAt: 1, updatedAt: 1, dismissed: false });
  };
  const get = (n: number) => t.thread(id)!.links.find(l => l.ref === ref(n))!;
  const mark = (n: number, reviewedHead = get(n).pr!.head!) => t.backend.notes.markReady(id, { pr: ref(n), changed: "Update", tested: "Tests", reviewedHead, noCi: true });
  for (let n = 1; n <= count; n++) {
    put(n);
    await mark(n);
  }
  const pair = (a: number, b: number) => pairRevision(get(a), get(b));
  return { ...t, put, mark, id, get, pair, projects: [{ ...t.project, githubRepo: repo }] };
}

it("only considers visible ready roots in the requested repository with matching bases", async () => {
  const t = await setup(7);
  expect(remoteCallAllowed("readyConflicts")).toBe(true);
  const compare = vi.fn(async () => "conflict" as const);
  const merges = new ReadyMerges(t.store, compare);
  t.put(3, { below: 2 });
  t.put(4, { target: { ...target(4), base: "release" } });
  t.put(5, { target: { ...target(5), repo: "someone/fork" } });
  t.put(6, { checks: "failing" });
  t.put(8);
  // Reviewed at another commit.
  await t.mark(8, "f".repeat(40));
  await t.backend.notes.markReady(t.id, { pr: ref(7), notReady: "Working" });
  expect(await merges.conflicts([{ ...t.project, githubRepo: "other/app" }])).toEqual([]);
  expect(await merges.conflicts(t.projects)).toEqual([t.pair(1, 2)]);
  expect(compare).toHaveBeenCalledTimes(1);
  const thread = t.thread(t.id)!;
  const polled = vi.spyOn(t.store, "pollThreads").mockReturnValue([{ ...thread, snoozedUntil: Date.now() + 1000 }]);
  expect(await merges.conflicts(t.projects)).toEqual([]);
  polled.mockReturnValue([{ ...thread, privacy: "private" }]);
  expect(await merges.conflicts(t.projects)).toEqual([]);
});

it("shares work off the dashboard read path, discards late results and keys the cache on both heads and bases", async () => {
  const t = await setup(2);
  let finish!: (value: "clean") => void;
  const pending = new Promise<"clean">(resolve => { finish = resolve; });
  const compare = vi.fn<typeof compareHeads>().mockResolvedValue("conflict").mockReturnValueOnce(pending);
  const merges = new ReadyMerges(t.store, compare);
  const check = () => merges.conflicts(t.projects);
  const a = check(), b = check();
  expect(t.backend.dashboard.snapshot().items).toHaveLength(2);
  expect(compare).toHaveBeenCalledTimes(1);
  t.put(1, { head: "f".repeat(40) });
  await t.mark(1);
  finish("clean");
  expect(await Promise.all([a, b])).toEqual([[], []]);
  expect(await check()).toEqual([t.pair(1, 2)]);
  await check();
  expect(compare).toHaveBeenCalledTimes(2);
  const moved = (n: number) => ({ ...target(n), baseHead: "b".repeat(40) });
  t.put(2, { target: moved(2) });
  expect(await check()).toEqual([]);
  t.put(1, { target: moved(1), head: "f".repeat(40) });
  expect(await check()).toEqual([t.pair(1, 2)]);
  expect(compare).toHaveBeenCalledTimes(3);
});

it("checks a large set in batches, without letting a failed comparison hold up the rest", async () => {
  const t = await setup(10);
  const compare = vi.fn<typeof compareHeads>().mockResolvedValue("conflict").mockRejectedValueOnce(new Error("Git unavailable"));
  const merges = new ReadyMerges(t.store, compare);
  expect(await merges.conflicts(t.projects)).toHaveLength(23);
  expect(compare).toHaveBeenCalledTimes(24);
  // The next batch gets to the rest, all but the one that just failed.
  expect(await merges.conflicts(t.projects)).toHaveLength(44);
  await merges.conflicts(t.projects);
  expect(compare).toHaveBeenCalledTimes(45);
});

it("keeps every current pair's result, however many there are, and drops old ones", async () => {
  const t = await setup(17);
  const compare = vi.fn<typeof compareHeads>().mockResolvedValue("conflict");
  const merges = new ReadyMerges(t.store, compare);
  for (let i = 0; i < 6; i++) await merges.conflicts(t.projects);
  expect(await merges.conflicts(t.projects)).toHaveLength(136);
  expect(compare).toHaveBeenCalledTimes(136);
  t.put(1, { head: "f".repeat(40) });
  await t.mark(1);
  await merges.conflicts(t.projects);
  expect(merges["cache"].size).toBe(136);
});

it.each([null, 10_000])("uses the newest status from a coordinator snoozed until %s with the worker checkout", async snoozedUntil => {
  const t = await setup(2);
  const worker = t.thread(t.id)!;
  const updated = { ...t.get(1), threadId: "coordinator", updatedAt: 2, pr: { ...t.get(1).pr!, head: "c".repeat(40) } };
  await t.mark(1, updated.pr.head);
  const coordinator = { ...worker, id: updated.threadId, projectId: "other", snoozedUntil, links: [updated] };
  vi.spyOn(t.store, "pollThreads").mockReturnValue([worker, coordinator]);
  const compare = vi.fn<typeof compareHeads>().mockResolvedValue("conflict");
  const merges = new ReadyMerges(t.store, compare);
  expect(await merges.conflicts(t.projects)).toEqual([pairRevision(updated, t.get(2))]);
  expect(compare.mock.calls[0]).toContain(updated.pr.head);
});

it("a coordinator following a snoozed worker cannot keep its PR eligible", async () => {
  const t = await setup(2);
  const worker = t.thread(t.id)!;
  const lead = { ...worker, id: "lead", assistant: true };
  vi.spyOn(t.store, "pollThreads").mockReturnValue([lead, { ...worker, parentId: lead.id, snoozedUntil: 1000 }]);
  const compare = vi.fn(async () => "conflict" as const);
  expect(await new ReadyMerges(t.store, compare).conflicts(t.projects)).toEqual([]);
  expect(compare).not.toHaveBeenCalled();
});

it("keeps cross-computer conflicts only while both revisions are still current",async()=>{
  const t=await setup(1);
  t.put(2);
  const linked=t.get(2);
  const merges=new ReadyMerges(t.store,async()=>"conflict");
  expect(await merges.conflicts(t.projects,()=>[linked])).toEqual([t.pair(1,2)]);
  let calls=0;
  expect(await merges.conflicts(t.projects,()=>++calls===1?[linked]:[])).toEqual([]);
});
