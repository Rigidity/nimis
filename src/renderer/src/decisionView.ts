import { workDecision } from "@shared/workDecision";
import { questionsIn } from "@shared/questions";
import { toolLabel, toolSummary } from "@shared/tools";
import type { TrackedWork } from "@shared/tracker";
import type { ApprovalRequest, Thread } from "@shared/types";

/** Something only the user can settle: a tool call to allow or deny, questions to answer, or tracked work waiting on their decision. */
export interface Decision {
  key: string;
  request?: ApprovalRequest;
  replySeq?: number;
  work?: ReturnType<typeof workDecision>;
  visibilityKey?: string;
  kind: "approval" | "question" | "work";
  /** Where it's answered: the call's thread, or for tracked work the assistant's. */
  thread: Thread;
  /** What the user has to do, in a line. */
  action: string;
  /** What it's about, when there's more to say: the call's subject and reason, or what the tracked work waits for. */
  detail: string;
  /** When it started waiting, when known. Tracked work doesn't record when it began waiting on the user. */
  since: number | null;
  /** When it has to be settled by, when known. Nothing nimis waits on carries one yet. */
  deadline: number | null;
}

function clip(text: string, max = 200): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/**
 * Everything waiting on the user, oldest first. Built from what's pending right now, so an answered,
 * cancelled or settled one drops out; nothing here ever counts as answered by waiting.
 */
export function pendingDecisions(approvals: readonly ApprovalRequest[], threads: readonly Thread[], work: readonly TrackedWork[]): Decision[] {
  const live = new Map(threads.map((t) => [t.id, t]));
  const decisions: Decision[] = [];
  // A thread can have unrelated choices at once. Only fold an identical ask into a
  // structured decision for the same recipient, never by project, PR or thread alone.
  const represented = new Set<string>();
  const askKey = (id: string, text: string) => JSON.stringify([id, text.trim().replace(/\s+/g, " ")]);
  for (const a of approvals) {
    const thread = live.get(a.threadId);
    if (!thread || thread.snoozedUntil != null) continue;
    const questions = questionsIn(a.toolName, a.input);
    if (questions) {
      for (const q of questions) represented.add(askKey(thread.id, q.question));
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
  const assistant = threads.find((t) => t.assistant);
  for (const item of work) {
    const owner = item.ownerId ? live.get(item.ownerId) : assistant;
    if (!owner || owner.settledAt != null || owner.snoozedUntil != null) continue;
    if (item.threadIds.some(id => live.get(id)?.snoozedUntil != null) || item.status !== "open" || !item.waitingOnUser) continue;
    const context = workDecision(item, threads, work);
    for (const text of [context.title, context.summary, context.prompt]) {
      if (text) represented.add(askKey(owner.id, text));
    }
    // nextStep isn't normally shown. Keep the actual choice visible when it matches.
    const choice = owner.headline?.choice;
    if (choice && askKey(owner.id, item.nextStep) === askKey(owner.id, choice)) {
      if (choice !== context.title && choice !== context.summary) context.summary = choice;
      represented.add(askKey(owner.id, choice));
    }
    decisions.push({
      work: context,
      visibilityKey: `work:${item.id}:${item.updatedAt}`,
      key: `work:${item.id}`,
      kind: "work",
      thread: owner,
      action: context.title,
      detail: context.summary ?? "",
      // progressAt also moves when its threads or PR change, so it isn't when the wait began.
      since: null,
      deadline: null,
    });
  }
  for (const thread of threads) {
    const headline = thread.headline;
    if (!headline?.choice || thread.status !== "idle" || thread.snoozedUntil != null || thread.settledAt != null) continue;
    if (represented.has(askKey(thread.id, headline.choice))) continue;
    const key = `reply:${thread.id}:${headline.seq}`;
    decisions.push({
      key, visibilityKey: key, kind: "question", thread, replySeq: headline.seq,
      action: headline.choice, detail: headline.text.startsWith("Your choice: ") ? "" : headline.text, since: thread.updatedAt, deadline: null,
    });
  }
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
