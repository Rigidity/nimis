import { CHECKS_LABEL, REVIEW_LABEL, githubLink, parseGitHubRef } from "./links";
import type { TrackedWork } from "./tracker";
import type { Thread } from "./types";

/** Match GitHub's aliases even when detecting duplicate targets or holds. */
export function prIdentity(pr: string | null) {
  return pr?.toLowerCase().replace(/\.git#/, "#").replace(/#0+(?=\d)/, "#");
}

function label(text: string | null | undefined) {
  const line = text?.trim().replace(/\s+/g, " ");
  if (!line || /^(?:PR\s*)?(?:[\w.-]+\/[\w.-]+)?#\d+$/i.test(line)
    || /\b(?:[a-f0-9]{7,40}|\d+ (?:tests?|passed)|grant_work_mode|track_work)\b/i.test(line)) return "";
  return line.length > 160 ? line.slice(0, 159) + "…" : line;
}

/** Inferred links help with reading, but only a unique explicit tracker PR can be authorized. */
export function workDecision(item: TrackedWork, threads: readonly Thread[], items: readonly TrackedWork[]) {
  const workers = threads.filter(t => !t.assistant && item.threadIds.includes(t.id));
  const links = threads.flatMap(t => t.links ?? []).filter(l => l.kind === "github-pr");
  const own = links.filter(l => item.threadIds.includes(l.threadId) && l.role === "implementing");
  const titleRef = item.title.trim().replace(/^PR\s+/i, "");
  const inferred = parseGitHubRef(titleRef) ? titleRef : new Set(own.map(l => prIdentity(l.ref))).size === 1 ? own[0]?.ref : null;
  const ref = item.pr || inferred;
  const target = ref && parseGitHubRef(ref);
  const allMatches = target ? links.filter(l => prIdentity(l.ref) === prIdentity(ref)).sort((a, b) => b.updatedAt - a.updatedAt) : [];
  // Settled threads stop refreshing, so keep them for context only.
  const active = new Set(threads.filter(t => t.settledAt == null).map(t => t.id));
  const matches = allMatches.filter(l => active.has(l.threadId));
  const link = matches[0] ?? allMatches[0];
  const implementation = matches.find(l => l.role === "implementing" && item.threadIds.includes(l.threadId))
    ?? matches.find(l => l.role === "implementing");
  const worker = threads.find(t => !t.assistant && t.id === implementation?.threadId)
    ?? workers[0] ?? threads.find(t => !t.assistant && t.id === link?.threadId);
  const title = allMatches.map(l => label(l.title)).find(Boolean) || label(worker?.title) || label(item.title) || label(item.doneWhen) || (target ? "Pull request review" : "Work awaiting guidance");
  const summary = [item.doneWhen, item.title, worker?.title].map(label).find(s => s && s !== title)
    ?? (target ? "Open the pull request to see what changed." : "Open the conversation for context.");
  const held = item.shippingHeld || item.mode === "walkthrough" || /\b(hold|held|do not (?:merge|ship)|don['’]t (?:merge|ship)|no (?:merge|shipping)|manual review|walkthrough|stop shipping)\b/i.test([item.title, item.doneWhen, item.nextStep].join(" "));
  const status = link?.pr;
  const conflict = matches.some(l => l.pr?.conflicts);
  const state = [
    held && "On hold",
    conflict && "Merge conflict",
    item.mode === "ship" && "Shipping authorized",
    link?.state === "draft" && "Draft",
    link?.state === "merged" && "Merged",
    link?.state === "closed" && "Closed",
    status?.checks && CHECKS_LABEL[status.checks],
    status?.review && REVIEW_LABEL[status.review],
    status?.unresolved ? "Unresolved feedback" : "",
  ].filter(Boolean).join(" · ");
  const implementers = matches.filter(l => l.role === "implementing");
  const unique = item.pr && target && Number.isSafeInteger(target.number) && target.number > 0
    && item.status === "open" && item.waitingOnUser
    && items.filter(w => w.status === "open" && w.ownerId === item.ownerId && prIdentity(w.pr) === prIdentity(item.pr)).length === 1;
  const route = unique && implementers.length === 1 && implementation && worker?.id === implementation.threadId
    && (!item.threadIds.length || item.threadIds.includes(worker.id)) && !worker.snoozedUntil && status?.head
    && matches.every(l => l.state === "open" && (!l.pr || l.pr.head === status.head))
    && implementation.pr?.head === status.head;
  const shipSent = !!status?.head && item.submittedShip === JSON.stringify([item.pr, status.head, item.updatedAt]);
  const feedbackSent = !!status?.head && item.submittedFeedback === JSON.stringify([prIdentity(item.pr), status.head, item.updatedAt]);
  const canShip = !shipSent && !item.ownerId && route && item.mode === "normal" && !held
    && status.conflicts === false && matches.every(l => l.state === "open" && (!l.pr ||
      (l.pr.head === status.head && !l.pr.conflicts && l.pr.checks !== "failing" && !l.pr.failed?.length
        && !l.pr.unresolved && l.pr.review !== "changes-requested")));
  return {
    shipSent, feedbackSent,
    hold: unique ? { id: item.id, pr: item.pr!, updatedAt: item.updatedAt } : null,
    feedback: !feedbackSent && route && item.threadIds.includes(worker.id) && worker.id !== item.ownerId && worker.status === "idle"
      ? { id: item.id, pr: item.pr!, updatedAt: item.updatedAt, worker: worker.id, head: status.head, workerAt: worker.updatedAt, holdSeq: item.holdSeq ?? 0, held: !!held, shipSent, grantId: item.grant?.id ?? null } : null,
    title, summary, state: state || (link?.state === "open" ? "Open" : target ? "Status unknown" : ""),
    worker, pr: target ? githubLink(target.repo, "github-pr", target.number) : null,
    prompt: held ? "Review the hold with the coordinator." : conflict ? "Decide how to handle the conflict."
      : canShip ? "Ship this change or request edits?" : "What should happen next?",
    ship: canShip ? { id: item.id, pr: item.pr!, updatedAt: item.updatedAt, head: status!.head! } : null,
  };
}

export type PrResponse = { kind: "hold"; target: NonNullable<ReturnType<typeof workDecision>["hold"]> }
  | { kind: "changes"; target: NonNullable<ReturnType<typeof workDecision>["feedback"]>; text: string };
export type DecisionResponse = PrResponse | { kind: "reply"; threadId: string; seq: number; text: string };

export type ShipDecision = NonNullable<ReturnType<typeof workDecision>["ship"]>;
