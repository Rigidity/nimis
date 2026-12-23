import type { Thread, ThreadLink } from "./types";
import { prIdentity } from "./workDecision";

/**
 * One piece of finished work on the user's review queue, as an agent described it. Agents add, rewrite,
 * order and remove entries, and the user can dismiss one. Nimis only stores and shows them. An entry
 * is a note: it never approves anything or grants permission.
 */
export interface ReviewEntry {
  id: number;
  /** The thread whose work it is. Null once that thread is deleted: the entry stays until someone removes it. */
  threadId: string | null;
  /** Its PR, "owner/repo#12", if it has one. */
  pr: string | null;
  /** What the user needs to do, in one line. */
  action: string;
  changed: string;
  /** What was tested, and what wasn't. */
  tested: string;
  /** What the agent is unsure about or wants looked at closely, if anything. */
  unsure: string | null;
  /** The thread that last wrote it, or null once that thread is deleted. Moving an entry doesn't count. */
  authorId: string | null;
  updatedAt: number;
}

/** Most entries the queue holds. */
export const MAX_REVIEW_ENTRIES = 30;
/** Longest action line, in characters. */
export const MAX_REVIEW_ACTION = 160;
/** Longest of the other texts, each. */
export const MAX_REVIEW_TEXT = 500;

/**
 * What Nimis knows about an entry's PR: the newest link to it on any thread. A settled thread's links
 * stop refreshing, so one counts only if it says the PR is done.
 */
export function reviewPrLink(pr: string, threads: readonly Thread[]): ThreadLink | undefined {
  return threads
    .flatMap((t) => t.links.filter((l) => t.settledAt === null || l.state === "merged" || l.state === "closed"))
    .filter((l) => l.kind === "github-pr" && prIdentity(l.ref) === prIdentity(pr))
    .sort((a, b) => b.updatedAt - a.updatedAt)[0];
}
