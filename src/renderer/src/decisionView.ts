import { prIdentity, workDecision, type PrAssignment } from "@shared/workDecision";
import { questionsIn } from "@shared/questions";
import { toolLabel, toolSummary } from "@shared/tools";
import type { ApprovalRequest, Thread } from "@shared/types";

/** Something only the user can settle: a tool call to allow or deny, questions to answer, or a PR whose worker is done with it. */
export interface Decision {
  key: string;
  request?: ApprovalRequest;
  replySeq?: number;
  /** Matching reply retained inside a work card, with its own recipient and sequence. */
  followUp?: Decision;
  work?: ReturnType<typeof workDecision>;
  visibilityKey?: string;
  kind: "approval" | "question" | "work";
  /** Where it's answered: the call's thread, or for a PR its coordinator's. */
  thread: Thread;
  /** What the user has to do, in a line. */
  action: string;
  /** What it's about, when there's more to say: the call's subject and reason, or the PR's work. */
  detail: string;
  /** When it started waiting, when known. A PR card doesn't record when it began waiting on the user. */
  since: number | null;
  /** When it has to be settled by, when known. Nothing nimis waits on carries one yet. */
  deadline: number | null;
}

export function matchesChoice(choice: string, asks: (string | undefined)[]) {
  const normalized = choice.trim().replace(/\s+/g, " ");
  return asks.some(text => text?.trim().replace(/\s+/g, " ") === normalized);
}

function clip(text: string, max = 200): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/**
 * Everything waiting on the user, oldest first. Built from what's pending right now, so an answered,
 * cancelled or settled one drops out; nothing here ever counts as answered by waiting.
 */
export function pendingDecisions(approvals: readonly ApprovalRequest[], threads: readonly Thread[], work: readonly PrAssignment[]): Decision[] {
  const live = new Map(threads.map((t) => [t.id, t]));
  const decisions: Decision[] = [];
  // A thread can have unrelated choices at once. Only fold an identical ask into a
  // structured decision for the same recipient, never by project, PR or thread alone.
  const replies = new Map<string, Decision>();
  for (const thread of threads) {
    const headline = thread.headline;
    if (!headline?.choice || thread.status !== "idle" || thread.snoozedUntil != null || thread.settledAt != null) continue;
    const key = `reply:${thread.id}:${headline.seq}`;
    replies.set(thread.id, {
      key, visibilityKey: key, kind: "question", thread, replySeq: headline.seq,
      action: headline.choice, detail: headline.text.startsWith("Your choice: ") ? "" : headline.text, since: thread.updatedAt, deadline: null,
    });
  }
  function takeReply(id: string, asks: (string | undefined)[]) {
    const reply = replies.get(id);
    if (!reply || !matchesChoice(reply.action, asks)) return;
    replies.delete(id);
    return reply;
  }
  for (const a of approvals) {
    const thread = live.get(a.threadId);
    if (!thread || thread.snoozedUntil != null) continue;
    const questions = questionsIn(a.toolName, a.input);
    if (questions) {
      takeReply(thread.id, questions.map(q => q.question));
      const more = questions.length - 1;
      decisions.push({
        request: a, key: a.id,
        kind: "question",
        thread,
        action: more ? `Answer ${questions.length} questions` : "Answer a question",
        detail: clip(questions[0]!.question) + (more ? ` (and ${more} more)` : ""),
        since: a.requestedAt ?? null,
        deadline: null,
      });
      continue;
    }
    const subject = clip(toolSummary(a.input));
    decisions.push({
      request: a, key: a.id,
      kind: "approval",
      thread,
      action: `Allow or deny ${toolLabel(a.toolName)}${a.agentId ? " for a sub-agent" : ""}`,
      detail: [subject, a.reason ? clip(a.reason) : ""].filter(Boolean).join(" — "),
      since: a.requestedAt ?? null,
      deadline: null,
    });
  }
  for (const item of work) {
    // An older paired desktop sends its tracked work here instead.
    if (typeof item?.pr !== "string" || typeof item.ownerId !== "string" || !Array.isArray(item.threadIds)) continue;
    const owner = live.get(item.ownerId);
    if (!owner || owner.settledAt != null || owner.snoozedUntil != null) continue;
    // It waits on the user once every worker on it is idle, with the PR still open.
    const workers = item.threadIds.map(id => live.get(id));
    if (!workers.length || workers.some(t => !t || t.status !== "idle" || t.settledAt != null)) continue;
    const key = prIdentity(item.pr);
    if (!workers.some(t => t!.links.some(l => l.kind === "github-pr" && l.role === "implementing"
      && prIdentity(l.ref) === key && (l.state === "open" || l.state === "draft")))) continue;
    const context = workDecision(item, threads);
    const followUp = takeReply(owner.id, [context.title, context.summary, context.prompt]);
    // A worker's snooze covers the matching follow-up too.
    if (workers.some(t => t!.snoozedUntil != null)) continue;
    decisions.push({
      followUp,
      work: context,
      visibilityKey: `work:${item.id}:${item.updatedAt}`,
      key: `work:${item.id}`,
      kind: "work",
      thread: owner,
      action: context.title,
      detail: context.summary ?? "",
      since: null,
      deadline: null,
    });
  }
  decisions.push(...replies.values());
  // Ones with a deadline first, soonest first; then the longest waiting. Unknown times go last.
  const order = (x: number | null, y: number | null) => (x === y ? 0 : x === null ? 1 : y === null ? -1 : x - y);
  return decisions.sort((a, b) => order(a.deadline, b.deadline) || order(a.since, b.since));
}

// Only the waiting version of a reply or work item can be put aside. Approvals always remain visible.
export type Hidden = Record<string, number>;
export function isHidden(d: Decision, hidden: Hidden) {
  const until = d.visibilityKey && hidden[d.visibilityKey];
  return typeof until === "number" && (until === -1 || until > Date.now());
}

// Remember whether a work action also hid its reply. An earlier independent
// dismissal must survive both snoozing and restoring the work.
export function changeVisibility(hidden: Hidden, d: Decision, until?: number): Hidden {
  const key = d.visibilityKey;
  if (!key) return hidden;
  const next = Object.fromEntries(Object.entries(hidden).filter(([, time]) => time === -1 || time > Date.now()));
  const reply = d.followUp?.visibilityKey;
  const together = `together:${key}:${reply}`;
  if (until) {
    next[key] = until;
    if (reply && !next[reply]) next[together] = next[reply] = until;
  } else {
    delete next[key];
    if (reply && next[together]) {
      delete next[reply];
      delete next[together];
    }
  }
  return next;
}
