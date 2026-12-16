import { CHECKS_LABEL, REVIEW_LABEL, githubLink, parseGitHubRef } from "./links";
import type { Thread } from "./types";

/** Match GitHub's aliases even when detecting duplicate targets or holds. */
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
  /** Whether the owner is the assistant: only its PR cards offer Ship. */
  assistant: boolean;
  /** The PR as linked, owner/repo#number. */
  pr: string;
  /** The watched workers implementing it, oldest watch first. */
  threadIds: string[];
  /** When the newest of those watches began: a decision made before it is stale. */
  updatedAt: number;
  /** A restriction from direct stops or a Hold. */
  shippingHeld?: boolean;
  holdSeq?: number;
  submittedShip?: string;
  submittedFeedback?: string;
}

function label(text: string | null | undefined) {
  const line = text?.trim().replace(/\s+/g, " ");
  if (!line || /^(?:PR\s*)?(?:[\w.-]+\/[\w.-]+)?#\d+$/i.test(line)
    || /\b(?:[a-f0-9]{7,40}|\d+ (?:tests?|passed))\b/i.test(line)) return "";
  return line.length > 160 ? line.slice(0, 159) + "…" : line;
}

/** The PR card for one assignment. Ship needs a single idle implementer on an unchanged, clean head. */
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
  const held = !!item.shippingHeld;
  const status = link?.pr;
  const conflict = matches.some(l => l.pr?.conflicts);
  const state = [
    held && "On hold",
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
  const shipSent = !!status?.head && item.submittedShip === JSON.stringify([item.pr, status.head, item.updatedAt]);
  const feedbackSent = !!status?.head && item.submittedFeedback === JSON.stringify([prIdentity(item.pr), status.head, item.updatedAt]);
  const canShip = !shipSent && item.assistant && route && !held
    && status.conflicts === false && matches.every(l => l.state === "open" && (!l.pr ||
      (l.pr.head === status.head && !l.pr.conflicts && l.pr.checks !== "failing" && !l.pr.failed?.length
        && !l.pr.unresolved && l.pr.review !== "changes-requested")));
  return {
    shipSent, feedbackSent,
    hold: valid ? { id: item.id, pr: item.pr, updatedAt: item.updatedAt } : null,
    feedback: !feedbackSent && route && worker.id !== item.ownerId && worker.status === "idle"
      ? { id: item.id, pr: item.pr, updatedAt: item.updatedAt, worker: worker.id, head: status.head, workerAt: worker.updatedAt, holdSeq: item.holdSeq ?? 0, held, shipSent } : null,
    title, summary, state: state || (link?.state === "open" ? "Open" : target ? "Status unknown" : ""),
    worker, pr: target ? githubLink(target.repo, "github-pr", target.number) : null,
    prompt: held ? "Review the hold with the coordinator." : conflict ? "Decide how to handle the conflict."
      : canShip ? "Ship this change or request edits?" : "What should happen next?",
    ship: canShip ? { id: item.id, pr: item.pr, updatedAt: item.updatedAt, head: status!.head! } : null,
  };
}

export type PrResponse = { kind: "hold"; target: NonNullable<ReturnType<typeof workDecision>["hold"]> }
  | { kind: "changes"; target: NonNullable<ReturnType<typeof workDecision>["feedback"]>; text: string };
export type DecisionResponse = PrResponse | { kind: "reply"; threadId: string; seq: number; text: string };

export type ShipDecision = NonNullable<ReturnType<typeof workDecision>["ship"]>;
