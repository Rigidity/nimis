import { type DashboardItem, isQuestion, notesByPr, readyGap } from "@shared/dashboard";
import { openReviews, type Description, type ReplyInput, type ReviewTarget } from "@shared/dashboardReview";
import { parseGitHubRef } from "@shared/links";
import { DASHBOARD_AUTHOR, type MessageRef, oneLine, refTime } from "@shared/messageRefs";
import { latestLink, mergeRevision, prWorkers } from "@shared/readyMerges";
import type { ThreadLink } from "@shared/types";
import { prIdentity } from "@shared/workDecision";
import type { Store } from "./db";
import type { GitHub, GitHubAsker, LivePull } from "./github";
import { oid } from "./readyMerges";

const stale = () => Error("This review changed or is unavailable. Check the dashboard again.");
const identity = (ref: string) => {
  const parsed = typeof ref === "string" && parseGitHubRef(ref);
  if (!parsed || prIdentity(ref) !== ref) throw stale();
  return parsed;
};

/** PRs as the dashboard shows them: their descriptions, and what a reply about one quotes. */
export class DashboardReviews {
  constructor(private store: Store, private github: GitHub, private asker: GitHubAsker) {}

  private thread(id: string) {
    const thread = this.store.pollThreads().find(t => t.id === id);
    if (!thread || thread.settledAt !== null || thread.snoozedUntil !== null || thread.assistantDisabled || this.store.isLocalOnly(id)) throw stale();
    return thread;
  }

  private resolve({ threadId, ref, revision }: ReviewTarget, sending: boolean, owner?: string | null) {
    const { repo, number } = identity(ref);
    this.thread(threadId);
    const linked = openReviews(this.store.pollThreads()).get(ref);
    if (!linked?.some(i => i.thread.id === threadId) || this.store.prs.wasMerged(ref)) throw stale();
    const link = latestLink(linked);
    if (mergeRevision(link) !== revision || !link.pr || !["open", "draft"].includes(link.state ?? "")) throw stale();
    const workers = prWorkers(linked, id => this.store.coordinatorsOf(id)).map(w => w.thread.id);
    // The mark stays with its worker, even when they start coordinating another implementer.
    if (sending && owner !== threadId && !workers.includes(threadId)) throw Error("Another thread works on this pull request now. Check the dashboard again.");
    return { repo, number, link, others: workers.filter(id => id !== threadId) };
  }

  private loading = new Map<string, Promise<Description>>();

  async description(target: ReviewTarget) {
    const { repo, number, link } = this.resolve(target, false);
    const key = mergeRevision(link);
    let request = this.loading.get(key);
    if (!request) {
      request = this.read(repo, number).then((pr) => {
        if (!matches(pr, link) || typeof pr.body !== "string" || pr.body.length > 100_000) throw stale();
        return { body: pr.body, checkedAt: Date.now() };
      }).finally(() => this.loading.delete(key));
      this.loading.set(key, request);
    }
    const value = await request;
    this.resolve(target, false);
    return value;
  }

  private async read(repo: string, number: number) {
    try {
      if (!this.github.description) throw stale();
      return (await this.asker.lookUp(signal => this.github.description!(repo, number, signal))).pull;
    } catch {
      throw Error("Couldn’t verify the PR on GitHub. Check access and try again.");
    }
  }

  /** The PR or stack a reply to `threadId` is about, to quote. Throws if it isn't what the user saw any more. */
  quote(threadId: string, target: ReviewTarget | { stack: ReviewTarget[] }, viewing: ReplyInput["viewing"], now: number, linked=false): MessageRef {
    const { title, status, error } = this.thread(threadId);
    const prs = "stack" in target ? target.stack : [target];
    if (!Array.isArray(prs) || !prs.length || prs.length > 50 || prs[0].threadId !== threadId || new Set(prs.map(p => p.ref)).size !== prs.length) throw stale();
    if (!this.store.isHiddenFromComputers(threadId) && prs.some(p => this.store.isHiddenFromComputers(p.threadId)))
      throw Error("This stack has a pull request from a thread hidden from linked computers. Open their threads to reply.");
    const items = this.store.dashboard.open();
    const lines = prs.map(pr => {
      if (!linked || pr.threadId!=="external") return this.line(pr,threadId,prs,items);
      identity(pr.ref);
      const [,head]=JSON.parse(pr.revision);
      return [
        pr.ref + (oid.test(head) ? " at " + head.slice(0, 12) : ", commit unknown, so don't merge it"),
        "worked on another computer",
        pr.notReady && "not marked ready or blocked",
        pr.question && "a question about it is still open on their dashboard",
      ].filter(Boolean).join(" · ");
    });
    const open = "stack" in target && prs.find(p => p.ref === prIdentity(viewing ?? ""));
    // @prompt What a reply about a PR quotes
    const text = [
      "stack" in target && "A stack of PRs, bottom first:",
      ...lines,
      open && `They have ${open.ref} open.`,
      status === "error" && error && `This thread stopped on an error: ${error}`,
    ].filter(Boolean).join("\n");
    // @endprompt
    return { threadId, seq: null, title, author: DASHBOARD_AUTHOR, sent: refTime(now), text };
  }

  /** A PR in a line, with what the user said on the dashboard that a merge has to wait for. */
  private line(pr: ReviewTarget, to: string, prs: readonly ReviewTarget[], items: DashboardItem[]): string {
    const { ref, threadId } = pr;
    const mark = notesByPr(items).get(ref);
    const { link, others } = this.resolve(pr, true, mark?.threadId);
    const { head, target, below } = link.pr!;
    // Another worker's positive mark cannot approve a replacement. Preserve
    // a co-implementer's veto without copying their private explanation.
    const note = mark?.threadId === threadId ? mark.body : undefined;
    const gap = note && readyGap(note, link);
    // A hidden thread stays unnamed in one that linked computers can read.
    const known = this.store.isHiddenFromComputers(to) ? others : others.filter(id => !this.store.isHiddenFromComputers(id));
    // @prompt A PR in a reply's quote
    return [
      // Short, as a full one looks like a secret to what screens messages for other agents.
      `${ref} “${oneLine(link.title ?? "")}”${head && oid.test(head) ? ` at ${head.slice(0, 12)}` : ", commit unknown, so don't merge it"}${target ? `, “${oneLine(target.branch)}” → “${oneLine(target.base)}”` : ""}`,
      threadId !== to && `worked on in thread ${threadId}`,
      known.length > 0 && `also worked on in ${known.filter(id => id !== to).map(id => `thread ${id}`).concat(known.includes(to) ? ["this thread"] : []).join(", ")}`,
      below && !prs.some(p => p.ref === ref.replace(/\d+$/, String(below))) && `on top of #${below}`,
      !note ? (mark?.body.notReady ? "marked not ready" : "not marked ready") : note.notReady ? `marked not ready: “${oneLine(note.notReady)}”` : gap && `marked ready, but ${gap}`,
      items.some(i => isQuestion(i) && !i.body.decided && (prIdentity(i.pr) === ref || (!i.pr && i.threadId === threadId))) && "a question about it is still open on their dashboard",
    ].filter(Boolean).join(" · ");
    // @endprompt
  }
}

function matches(pr: LivePull, link: ThreadLink) {
  const { head, target } = link.pr!;
  return pr?.state === "OPEN" && pr.headRefOid === head && !!target && pr.baseRefOid === target.baseHead &&
    pr.headRefName === target.branch && pr.baseRefName === target.base && pr.headRepository?.nameWithOwner.toLowerCase() === target.repo.toLowerCase();
}
