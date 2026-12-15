import { githubLink, parseGitHubRef } from "./links";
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
  const matches = target ? links.filter(l => prIdentity(l.ref) === prIdentity(ref)).sort((a,b) => b.updatedAt - a.updatedAt) : [];
  const link = matches[0];
  const implementation = matches.find(l => l.role === "implementing" && item.threadIds.includes(l.threadId))
    ?? matches.find(l => l.role === "implementing");
  const worker = threads.find(t => !t.assistant && t.id === implementation?.threadId)
    ?? workers[0] ?? threads.find(t => !t.assistant && t.id === link?.threadId);
  const title = label(link?.title) || label(worker?.title) || label(item.title) || label(item.doneWhen) || (target ? "Pull request review" : "Work awaiting guidance");
  const summary = [item.doneWhen, item.title, worker?.title].map(label).find(s => s && s !== title);
  const held = item.mode === "walkthrough" || /\b(hold|held|do not (?:merge|ship)|don['’]t (?:merge|ship)|no (?:merge|shipping)|manual review|walkthrough|stop shipping)\b/i.test([item.title,item.doneWhen,item.nextStep].join(" "));
  const status = link?.pr;
  const conflict = matches.some(l => l.pr?.conflicts);
  const blocked = held ? "On hold" : conflict ? "Merge conflict" : item.mode === "ship" ? "Shipping authorized"
    : link?.state !== "open" ? ({ draft: "Draft", merged: "Merged", closed: "Closed" } as Record<string,string>)[link?.state ?? ""] || ""
    : status?.review === "changes-requested" ? "Changes requested" : status?.unresolved ? "Unresolved feedback"
    : status?.checks === "failing" ? "Checks failed" : "";
  const state = [blocked, status?.checks === "passing" ? "Checks passed" : status?.checks === "pending" ? "Checks running" : "",
    status?.review === "approved" ? "Approved" : status?.review === "review-required" ? "Review required" : ""].filter(Boolean).join(" · ");
  const canShip = !!(item.pr && target && Number.isSafeInteger(target.number) && target.number > 0
    && item.status === "open" && item.waitingOnUser && item.mode === "normal" && !blocked && implementation
    && status?.head && status.conflicts === false && matches.every(l => l.state === "open" && (!l.pr || l.pr.head === status.head))
    && items.filter(w => w.status === "open" && prIdentity(w.pr) === prIdentity(item.pr)).length === 1);
  return {
    title, summary, state: state || (link?.state === "open" ? "Open" : target ? "Status unknown" : ""),
    worker, pr: target ? githubLink(target.repo, "github-pr", target.number) : null,
    prompt: held ? "Review the hold with the assistant." : conflict ? "Decide how to handle the conflict."
      : canShip ? "Ship this change or request edits?" : "Review and tell the assistant what to do next.",
    ship: canShip ? { id: item.id, pr: item.pr!, updatedAt: item.updatedAt, head: status!.head! } : null,
  };
}

export type ShipDecision = NonNullable<ReturnType<typeof workDecision>["ship"]>;
