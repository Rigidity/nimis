import { parseGitHubRef } from "./links";
import { isOrdinary } from "./privacy";
import type { Thread, ThreadLink } from "./types";
import { prIdentity } from "./workDecision";

export const mergeRepo = (link: ThreadLink) => parseGitHubRef(prIdentity(link.ref)!)?.repo;

export function mergeRevision(link: ThreadLink): string {
  const { head, target, below, into } = link.pr ?? {};
  return JSON.stringify([prIdentity(link.ref), head, target?.repo.toLowerCase(), target?.branch, target?.base ?? into, target?.baseHead, below]);
}

export const pairRevision = (a: ThreadLink, b: ThreadLink) => [mergeRevision(a), mergeRevision(b)].sort().join("\n");

export function isOpenPr(link: ThreadLink): boolean {
  const state = link.state?.toLowerCase();
  return link.kind === "github-pr" && link.role === "implementing" && state !== "merged" && state !== "closed";
}

type Implementation = { thread: Thread; link: ThreadLink };

/** The page and backend must agree on the latest status. A snoozed coordinator can have
 * the newest copy even when the worker is the one listed and has the checkout. */
export function implementations(threads: readonly Thread[]) {
  const byPr = new Map<string, Implementation[]>();
  for (const thread of threads) {
    if (!isOrdinary(thread) || thread.settledAt !== null) continue;
    for (const link of thread.links) {
      if (!isOpenPr(link)) continue;
      const key = prIdentity(link.ref);
      if (!key) continue;
      if (!byPr.has(key)) byPr.set(key, []);
      byPr.get(key)!.push({ thread, link });
    }
  }
  return byPr;
}

export const latestLink = (linked: Implementation[]) =>
  linked.reduce((a, b) => b.link.updatedAt > a.link.updatedAt ? b : a).link;

/** Coordinators and assistants only follow the PR when there's a worker doing it. */
export function prWorkers(linked: Implementation[], coordinators: (id: string) => readonly string[]) {
  if (linked.length === 1) return linked;
  const leads = new Set(linked.flatMap(({ thread }) => [thread.parentId, ...coordinators(thread.id)]));
  let workers = linked.filter(({ thread, link }) => !leads.has(thread.id) || (thread.branch && thread.branch === link.pr?.target?.branch));
  if (!workers.length) workers = linked;
  if (workers.some(({ thread }) => !thread.assistant)) workers = workers.filter(({ thread }) => !thread.assistant);
  return workers;
}
