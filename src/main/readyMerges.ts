import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { marksReady, notesByPr } from "@shared/dashboard";
import { implementations, latestLink, prWorkers, mergeRepo, pairRevision } from "@shared/readyMerges";
import type { Project, ThreadLink } from "@shared/types";
import { prIdentity } from "@shared/workDecision";
import { command } from "./commands";
import type { Store } from "./db";

const execute = promisify(execFile);
/** Undefined when Git couldn't tell. */
type MergeResult = "conflict" | "clean";
export const oid = /^[a-f0-9]{40}$/;

/** Run the two heads through Git's built-in merge in a disposable object store. Never inherit
 * repository or user drivers, fetch missing objects, or write merge trees into the project. */
export async function compareHeads(path: string, left: string, right: string): Promise<MergeResult | undefined> {
  if (!oid.test(left) || !oid.test(right)) return;
  const dir = await mkdtemp(join(tmpdir(), "nimis-merge-"));
  try {
    const env = { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_ATTR_NOSYSTEM: "1", GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "" };
    const run = (cwd: string, args: string[], extra = {}) => execute(command("git"), args, {
      cwd, env: { ...env, ...extra }, timeout: 2500, maxBuffer: 64 * 1024,
    });
    const { stdout } = await run(path, ["rev-parse", "--path-format=absolute", "--git-path", "objects"]);
    const objects = stdout.trimEnd();
    if (!objects.startsWith("/") || /[:\r\n]/.test(objects)) return;
    await run(dir, ["init", "--bare", "--template="]);
    try {
      const result = await run(dir, ["merge-tree", "--write-tree", "--no-messages", left, right], { GIT_ALTERNATE_OBJECT_DIRECTORIES: objects });
      if (!result.stderr && oid.test(result.stdout.trim())) return "clean";
    } catch (error) {
      const result = error as { code?: number; stdout?: string; stderr?: string };
      if (result.code === 1 && !result.stderr && oid.test(result.stdout?.split("\n")[0] ?? "")) return "conflict";
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Which ready PRs conflict with each other. Root PRs only: those above target another branch. */
export class ReadyMerges {
  constructor(private readonly store: Store, private readonly compare = compareHeads) {}

  private ready(): Map<string, { link: ThreadLink; projects: Set<string> }> {
    const notes = notesByPr(this.store.dashboard.open().filter(i => !i.threadId || !this.store.isLocalOnly(i.threadId)));
    const ready = new Map<string, { link: ThreadLink; projects: Set<string> }>();
    for (const [key, linked] of implementations(this.store.pollThreads())) {
      const note = notes.get(key);
      if (!note) continue;
      const link = latestLink(linked);
      if (!marksReady(note.body, link) || link.pr?.below !== null || !mergeRepo(link)) continue;
      const workers = prWorkers(linked, id => this.store.coordinatorsOf(id));
      if (!workers.some(({ thread }) => thread.snoozedUntil === null)) continue;
      ready.set(key, { link, projects: new Set(linked.filter(l => l.thread.snoozedUntil === null).map(l => l.thread.projectId)) });
    }
    return ready;
  }

  // A bounded batch shared across pages. Failed attempts cool down too, so missing objects
  // don't cause a loop of git processes on every dashboard visit.
  private cache = new Map<string, { result?: MergeResult; retry: number }>();
  private running?: Promise<void>;

  private candidates(projects: Project[], linked: ThreadLink[]) {
    const ready = this.ready();
    for (const link of linked) {
      const key = prIdentity(link.ref);
      if (!key || ready.has(key) || link.pr?.below !== null) continue;
      const matching = projects.filter((p) => p.githubRepo?.toLowerCase() === mergeRepo(link));
      ready.set(key, { link, projects: new Set(matching.map((p) => p.id)) });
    }
    return ready;
  }

  /** The pairs that conflict, of those checked so far. */
  async conflicts(projects: Project[], linked: () => ThreadLink[] = () => []): Promise<string[]> {
    const ready = this.candidates(projects, linked());
    const pairs = new Map<string, { path: string; left: ThreadLink; right: ThreadLink }>();
    let fresh = 0;
    for (const { id, githubRepo, path, assistant } of projects) {
      if (!githubRepo || assistant) continue;
      const groups = new Map<string, ThreadLink[]>();
      const repo = githubRepo.toLowerCase();
      for (const { link, projects } of ready.values()) {
        if (!projects.has(id)) continue;
        const { target, head } = link.pr!;
        if (mergeRepo(link) !== repo || target?.repo.toLowerCase() !== repo
          || !head || !oid.test(head) || !oid.test(target.baseHead)) continue;
        const group = JSON.stringify([target.base, target.baseHead]);
        const others = groups.get(group) ?? [];
        for (const other of others) {
          const key = pairRevision(link, other);
          // What's known takes no room, so later checks get to the rest.
          if (!((this.cache.get(key)?.retry ?? 0) > Date.now()) && ++fresh > 24) continue;
          pairs.set(key, { path, left: link, right: other });
        }
        others.push(link);
        groups.set(group, others);
      }
    }
    if (!pairs.size) return [];
    // If another page started a different batch, check our missing pairs once it finishes.
    if (this.running) await this.running;
    this.running ??= (async () => {
      const end = Date.now() + 5000;
      for (const [key, { path, left, right }] of pairs) {
        if (Date.now() >= end) break;
        const seen = this.cache.get(key);
        if (seen && seen.retry > Date.now()) continue;
        const result = await this.compare(path, left.pr!.head!, right.pr!.head!).catch(() => undefined);
        this.cache.set(key, { result, retry: result ? Infinity : Date.now() + 60_000 });
        for (const old of this.cache.keys()) {
          if (this.cache.size <= 128) break;
          if (!pairs.has(old)) this.cache.delete(old);
        }
      }
    })().finally(() => { this.running = undefined; });
    await this.running;
    const current = this.candidates(projects, linked());
    return [...pairs].flatMap(([key, { left, right }]) => {
      const a = current.get(prIdentity(left.ref)!)?.link, b = current.get(prIdentity(right.ref)!)?.link;
      return a && b && pairRevision(a, b) === key && this.cache.get(key)?.result === "conflict" ? [key] : [];
    });
  }
}
