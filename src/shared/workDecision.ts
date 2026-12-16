import { CHECKS_LABEL, REVIEW_LABEL, githubLink, parseGitHubRef } from "./links";
import type { Thread } from "./types";

/** Match GitHub's aliases even when detecting duplicate targets. */
export function prIdentity(pr: string | null) {
  return pr?.toLowerCase().replace(/\.git#/, "#").replace(/#0+(?=\d)/, "#");
}

/**
 * A PR a coordinator is following through, derived from what already exists: the non-assistant
 * threads it watches that have the PR linked as implementing. Never stored, never authorization.
 */
export interface PrAssignment {
  /** `<ownerId>:<PR identity>`. */
  id: string;
  ownerId: string;
  /** Whether the owner is the assistant. */
  assistant: boolean;
  /** The PR as linked, owner/repo#number. */
  pr: string;
  /** The watched workers implementing it, oldest watch first. */
  threadIds: string[];
  /** When the newest of those watches began: a decision made before it is stale. */
  updatedAt: number;
  submittedFeedback?: string;
}

function label(text: string | null | undefined) {
  const line = text?.trim().replace(/\s+/g, " ");
  if (!line || /^(?:PR\s*)?(?:[\w.-]+\/[\w.-]+)?#\d+$/i.test(line)
    || /\b(?:[a-f0-9]{7,40}|\d+ (?:tests?|passed))\b/i.test(line)) return "";
  return line.length > 160 ? line.slice(0, 159) + "…" : line;
}

/** The PR card for one assignment. Feedback needs a single idle implementer on an unchanged, clean head. */
export function workDecision(item: PrAssignment, threads: readonly Thread[]) {
  const target = parseGitHubRef(item.pr);
  const links = threads.flatMap(t => t.links ?? []).filter(l => l.kind === "github-pr");
  const allMatches = links.filter(l => prIdentity(l.ref) === prIdentity(item.pr)).sort((a, b) => b.updatedAt - a.updatedAt);
  // Settled threads stop refreshing, so keep them for context only.
  const active = new Set(threads.filter(t => t.settledAt == null).map(t => t.id));
  const matches = allMatches.filter(l => active.has(l.threadId));
  const link = matches[0] ?? allMatches[0];
  const implementation = matches.find(l => l.role === "implementing" && item.threadIds.includes(l.threadId))
    ?? matches.find(l => l.role === "implementing");
  const worker = threads.find(t => !t.assistant && t.id === implementation?.threadId)
    ?? threads.find(t => !t.assistant && item.threadIds.includes(t.id));
  const title = allMatches.map(l => label(l.title)).find(Boolean) || label(worker?.title) || "Pull request review";
  const summary = [worker?.title].map(label).find(s => s && s !== title) ?? "Open the pull request to see what changed.";
  const status = link?.pr;
  const conflict = matches.some(l => l.pr?.conflicts);
  const state = [
    conflict && "Merge conflict",
    link?.state === "draft" && "Draft",
    link?.state === "merged" && "Merged",
    link?.state === "closed" && "Closed",
    status?.checks && CHECKS_LABEL[status.checks],
    status?.review && REVIEW_LABEL[status.review],
    status?.unresolved ? "Unresolved feedback" : "",
  ].filter(Boolean).join(" · ");
  const implementers = matches.filter(l => l.role === "implementing");
  const valid = !!target && Number.isSafeInteger(target.number) && target.number > 0;
  const route = valid && implementers.length === 1 && implementation && worker?.id === implementation.threadId
    && item.threadIds.includes(worker.id) && !worker.snoozedUntil && status?.head
    && matches.every(l => l.state === "open" && (!l.pr || l.pr.head === status.head))
    && implementation.pr?.head === status.head;
  const feedbackSent = !!status?.head && item.submittedFeedback === JSON.stringify([prIdentity(item.pr), status.head, item.updatedAt]);
  return {
    feedbackSent,
    feedback: !feedbackSent && route && worker.id !== item.ownerId && worker.status === "idle"
      ? { id: item.id, pr: item.pr, updatedAt: item.updatedAt, worker: worker.id, head: status.head, workerAt: worker.updatedAt } : null,
    title, summary, state: state || (link?.state === "open" ? "Open" : target ? "Status unknown" : ""),
    worker, pr: target ? githubLink(target.repo, "github-pr", target.number) : null,
    prompt: conflict ? "Decide how to handle the conflict." : "What should happen next?",
  };
}

export type PrResponse = { kind: "changes"; target: NonNullable<ReturnType<typeof workDecision>["feedback"]>; text: string };
export type DecisionResponse = PrResponse | { kind: "reply"; threadId: string; seq: number; text: string };
