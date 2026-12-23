// Where a PR's review threads go in the Changes panel, and which are selected to send. No React, so
// it can be tested on its own; PrDiscussion.tsx renders it.

import { CHECK_STATES, type CheckLog, type PrCheck, type PrDiscussion, prFeedbackMessage, type PrRemark, type PrThread } from "@shared/prDiscussion";
import type { FileChange, ReviewList, ThreadLink } from "@shared/types";
import { count } from "./activity";
import type { Model } from "./reviewModel";

/** The threads on each of the PR's files (by its path now, or before the PR), and those on none of them (any more). */
export function threadsByFile(files: Pick<FileChange, "path" | "oldPath">[], threads: PrThread[]) {
  const names = new Map<string, string>();
  for (const f of files) if (f.oldPath !== null) names.set(f.oldPath, f.path);
  for (const f of files) names.set(f.path, f.path);
  const byFile = new Map<string, PrThread[]>();
  const stray: PrThread[] = [];
  for (const t of threads) {
    const file = names.get(t.path);
    if (file === undefined) stray.push(t);
    else byFile.set(file, [...(byFile.get(file) ?? []), t]);
  }
  return { byFile, stray };
}

/** Whether the PR's files (their `revision`, "head.base") are of another commit than its comments' lines. */
export const pushedSince = (revision: string, head: string) => revision.split(".")[0] !== head;

/** The PR on show, and the commit its files and comments are both of; null after a push, until it's refreshed. */
export interface ShownPr {
  threadId: string;
  ref: string;
  viewed: string | null;
  files: FileChange[];
  discussion: PrDiscussion;
}

export const showPr = (threadId: string, ref: string, { revision, files }: Pick<ReviewList, "revision" | "files">, discussion: PrDiscussion): ShownPr =>
  ({ threadId, ref, viewed: pushedSince(revision, discussion.head) ? null : discussion.head, files, discussion });

/**
 * Which row of the diff each thread goes under, and those that go above the diff instead: on the whole
 * file, on lines that are gone, or on lines the diff doesn't show. `ranges` are the rows it shows (see
 * contextRanges). `placeable` is false when the diff isn't of the commit the threads' lines are about;
 * `oldSide` is false when its left side isn't the PR's base (since viewed).
 */
export function placeThreads(threads: PrThread[], model: Model, ranges: number[][], placeable: boolean, oldSide: boolean) {
  const rows = new Map<number, PrThread[]>();
  const above: PrThread[] = [];
  for (const t of threads) {
    const row = placeable && t.line !== null && (t.side === "next" || oldSide) ? model.rows.findIndex((r) => (t.side === "old" ? r.old : r.next) === t.line) : -1;
    if (row < 0 || !ranges.some(([start, end]) => row >= start && row < end)) above.push(t);
    else rows.set(row, [...(rows.get(row) ?? []), t]);
  }
  return { rows, above };
}

/** A range of rows cut after each one that has threads, so they can go in between. */
export function cutAtThreads([start, end]: number[], rows: Map<number, PrThread[]>): { start: number; end: number; threads: PrThread[] }[] {
  const pieces: { start: number; end: number; threads: PrThread[] }[] = [];
  let from = start;
  for (const row of [...rows.keys()].filter((r) => r >= start && r < end).sort((a, b) => a - b)) {
    pieces.push({ start: from, end: row + 1, threads: rows.get(row)! });
    from = row + 1;
  }
  if (from < end) pieces.push({ start: from, end, threads: [] });
  return pieces;
}

/** What a selection is made of: threads and remarks by GitHub's id, checks by their own. */
export const checkKey = (id: string) => `check:${id}`;

interface Picked {
  threads: PrThread[];
  remarks: PrRemark[];
  checks: PrCheck[];
}

export function selectedFeedback(discussion: PrDiscussion, selected: ReadonlySet<string>): Picked {
  return {
    threads: discussion.threads.filter((t) => selected.has(t.id)),
    remarks: discussion.remarks.filter((r) => selected.has(r.id)),
    checks: discussion.checks.filter((c) => c.state === "failed" && selected.has(checkKey(c.id))),
  };
}

export function feedbackLabel({ threads, remarks, checks }: Picked): string {
  const comments = threads.length + remarks.length;
  return [comments && count(comments, "comment"), checks.length && count(checks.length, "check")].filter(Boolean).join(", ");
}

/** The message for what's picked. A check goes with its log, read now if it wasn't opened, or else with its summary. */
export async function feedbackMessage(ref: string, picked: Picked, note: string, readLog: (checkId: string) => Promise<CheckLog>): Promise<string> {
  const checks = await Promise.all(picked.checks.map(async (check) => ({ check, log: check.detail ? await readLog(check.id).catch(() => null) : null })));
  return prFeedbackMessage(ref, { ...picked, checks }, note);
}

/** "2 failed · 1 running · 5 passed". */
export function checksLabel(checks: PrDiscussion["checks"]): string {
  return CHECK_STATES.flatMap((state) => {
    const n = checks.filter((c) => c.state === state).length;
    return n ? [`${n} ${state}`] : [];
  }).join(" · ");
}

/** What the link chip knows that would change a PR's comments or checks, so they're read again only when it does. */
export function chipVersion(link: Pick<ThreadLink, "state" | "pr"> | undefined): string {
  const pr = link?.pr;
  return JSON.stringify([link?.state, pr && [pr.head, pr.checks, pr.running, pr.failed.map((c) => [c.name, c.url]), pr.review, pr.unresolved]]);
}
