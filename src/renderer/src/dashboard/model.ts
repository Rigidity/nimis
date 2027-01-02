// What the dashboard lists, worked out from what the window already knows: threads, their approvals and
// their PRs as GitHub last reported them. A PR is ready only once an agent's note says so: GitHub can't tell,
// since it calls a PR mergeable that only merges into another open one.
// What agents asked or decided comes from dashboardItems.ts instead.
// Kept free of React so it can be tested; DashboardPage.tsx draws it.

import type { DesktopState, LinkedReady } from "@shared/desktop";
import { isOpenPr, latestLink, prWorkers } from "@shared/readyMerges";
import { prBlocker, prReady, reviewGap } from "@shared/dashboard";
import { currentConflict, openReviews, type DashboardAction } from "@shared/dashboardReview";
import { stackTitle } from "./notes";
import type { DashboardLive } from "@shared/dashboardPage";
import { isOrdinary } from "@shared/privacy";
import { type Question, questionsIn } from "@shared/questions";
import { type ApprovalRequest, isSettingUp, type Project, type TaskCounts, type Thread, type ThreadLink } from "@shared/types";
import { toolLabel } from "@shared/tools";
import { prIdentity } from "@shared/workDecision";
import { type CardItem, currentCard, unfinished } from "../cardAnswer";
import { count, isWorking } from "../activity";
import { isDone, shortRef } from "../linkView";
import { STATUS, statusLabel, type TONE } from "../status";
import { recentActivity } from "../threadTree";
import { timeAgoPhrase } from "../time";
import type { ReadyNote } from "@shared/dashboard";

export function cannotReply(thread: Thread): string | undefined {
  if (thread.assistantDisabled) return "Turn on the assistant in Settings to reply.";
  if (thread.workspace === "worktree" && !thread.worktreePath) return "No worktree to run in. Start a new thread in this project.";
}

/** Something that has stopped a thread until the user acts. */
export type WaitingItem =
  /** The agent's own question, answered here through the thread's usual form. */
  | { kind: "question"; id: string; thread: Thread; since: number; request: ApprovalRequest; questions: Question[] }
  /** Tool permissions and safety checks, reviewed one request at a time. */
  | { kind: "permission"; id: string; thread: Thread; since: number; requests: ApprovalRequest[] }
  /** A failure the user hasn't seen. */
  | { kind: "failed"; id: string; thread: Thread; since: number }
  /** A PR that still conflicts after Nimis tried to resolve it, until the user has seen it. */
  | { kind: "conflict"; id: string; thread: Thread; since: number; link: ThreadLink };

export type ReadyItem =
  | {
      kind: "pr";
      id: string;
      thread: Thread;
      since: number;
      link: ThreadLink;
      /** How many other open PRs are based on this one. */
      holdsUp: number;
      /** The open PR this one is stacked on, which is ready too. */
      basedOn?: string;
      incomplete?: string;
      missingAbove?: string;
      /** The agent's note that marked it ready. */
      note: ReadyNote;
    }
  /**
   * Finished work with no open PR or with one no agent has said anything about. `unread` turns false once it's
   * opened here, and it stays until it's closed. `prs` says why its open PRs aren't ready.
   */
  | { kind: "report"; id: string; thread: Thread; since: number; unread: boolean; prTitle?: string; prs: string };

/** A thread with work left that nobody is doing: it `failed`, was stopped before it finished, or left PRs that need more, as `prs` says. */
export interface StuckThread {
  kind: "thread";
  id: string;
  thread: Thread;
  failed: boolean;
  actionProblem?: string;
  question?: CardItem;
  unread: boolean;
  prTitle?: string;
  prs: string;
  notes: ReadyNote[];
}

export interface ProgressItem {
  id: string;
  thread: Thread;
  /** How it stands, then its PRs. */
  text: string;
  prTitle?: string;
  /** How `text` ends where it names PRs, or "". */
  prs: string;
  action?: boolean;
  question?: CardItem;
  tone?: keyof typeof TONE;
  working: boolean;
  /** A sibling row owns the thread's reply. */
  skipReport?: boolean;
  /** Agents' notes that say its open PRs aren't ready, where `text` gives another reason. */
  notes: ReadyNote[];
  /** It finished something the user hasn't read. */
  unread: boolean;
}

export type DoneItem =
  | { kind: "merged"; id: string; thread: Thread; at: number; link: ThreadLink }
  | { kind: "settled"; id: string; thread: Thread; at: number };

export type ReviewPr = Omit<Extract<ReadyItem, { kind: "pr" }>, "note"> & {
  note?: ReadyNote;
  afterEdit?: string;
  blocker?: string | null;
  stuck?: boolean;
  /** Whether it needs more than waiting, even if someone is on it. */
  needsWork?: boolean;
  /** What its agent is doing about it while it isn't ready, as in "is working". */
  doing?: string;
  /** A full report belongs in just one row. Other reviews mustn't mark it read. */
  report?: { unread: boolean; prs: string; notes: ReadyNote[] } | null;
};
export interface ReviewGroup {
  id: string;
  thread: Thread;
  prs: ReviewPr[];
  /** The rest of a stack, of which other PRs are in a request. `title` is the whole stack's. */
  rest?: boolean;
  title?: string;
}

export interface LinkedPr {
  kind: "linked";
  id: string;
  basedOn?: string;
  since: number;
  holdsUp: number;
  peer: DesktopState;
  row: LinkedReady;
}

export interface LinkedGroup {
  kind: "linked";
  id: string;
  prs: (ReviewPr | LinkedPr)[];
}

export interface DashboardModel {
  waiting: WaitingItem[];
  ready: ReadyItem[];
  /** The stacks that the PRs in `ready` are in, with those that aren't ready. */
  reviews: (ReviewGroup | LinkedGroup)[];
  /** Stacks with none ready that someone or GitHub is still busy with, and PRs left out of a request about the rest of their stack. */
  held: ReviewGroup[];
  /** Work left that nobody is doing, by thread, or by stack for marked PRs. The longest first. */
  stuck: (ReviewGroup | StuckThread)[];
  /** What agents are working on, or what waits for GitHub. */
  progress: ProgressItem[];
  done: DoneItem[];
}

export interface DashboardInput {
  connected?: boolean;
  offlineBases?: Map<string, string>;
  /** Decisions owned by linked workers, including blockers and dismissals. */
  linked?: LinkedPr[];
  elsewhere?: ReadonlyMap<string, boolean>;
  /** In the sidebar's order. */
  projects: readonly Project[];
  threads: readonly Thread[];
  /** From needsYou, which the window counts too. */
  waiting: readonly WaitingItem[];
  tasks: Readonly<Record<string, TaskCounts>>;
  /** Null until loaded. No thread counts as finished until it's known how its turn ended and who reports for it. */
  live: DashboardLive | null;
  /** Threads with a saved question for the user. Even once their turn ends, they aren't finished. */
  asking?: ReadonlySet<string>;
  /** What agents wrote about PRs, by prIdentity (see notesByPr). Without a note that it's ready, a PR isn't listed as ready. Null when they couldn't be loaded. */
  notes: ReadonlyMap<string, ReadyNote> | null;
  actions?: readonly DashboardAction[];
  stale?: readonly string[];
  edits?: Record<string, string>;
  answers?: readonly CardItem[];
  itemTitles?: ReadonlyMap<string, string>;
  /** The item whose report is open on the page, which stays listed though it's been read. */
  reading?: string | null;
}

interface OpenPr {
  missingAbove?: string;
  incomplete?: string;
  key: string;
  thread: Thread;
  /** One coordinator handling this PR, even if a different worker supplies the row. */
  lead?: Thread;
  link: ThreadLink;
  note?: ReadyNote;
  /** Why it isn't ready to look at; null when it is. */
  blocker: string | null;
  /** Whether it goes nowhere until someone works on it, and nobody is, unlike one that waits for its checks, GitHub or a lower PR. */
  stuck: boolean;
  needsWork: boolean;
  /** What its agent is doing, as in "is working". */
  doing?: string;
  /** The threads to report once they finish, as no agent marked it ready or said why it isn't. None while one still works on it. */
  forgottenBy: readonly Thread[];
  /** The open PR it's stacked on, by prIdentity. */
  below?: string;
}

/** What a PR's agent is doing, not the PR, as one thread can own several and ask about or work on another. */
export const HAS_QUESTION = "has a question";
const WORKING = "is working";

/** How long a reviewed commit with no checks may only be waiting for them, in ms. */
const CHECKS_WAIT = 10 * 60_000;

/** Whether a PR itself needs more work before it's ready, whatever is below it. */
const needsWork = ({ link, note }: Pick<OpenPr, "link" | "note">, notes: DashboardInput["notes"]): boolean =>
  !!link.pr?.conflicts || link.pr?.checks === "failing" || link.pr?.review === "changes-requested" || !!link.pr?.unresolved
  || link.state === "draft" || (prReady(link) && !!notes && (!note || !!note.body.notReady))
  // Only a fresh review, or an agent that knows whether there's CI, gets it any further.
  // GitHub takes a moment to list the checks of a commit pushed just now.
  || (!!link.pr?.head && !!note && !!reviewGap(note.body, link.pr)
    && (link.pr.head !== note.body.reviewedHead || Date.now() - note.updatedAt > CHECKS_WAIT));

/** Reasons in one line, each once. */
const reasons = (...all: (string | null | undefined | false)[]): string | null => [...new Set(all.filter(Boolean))].join(" · ") || null;

/** What agents' notes say against listing a PR as ready; null when one marked it. */
function unmarked(notes: DashboardInput["notes"], note: ReadyNote | undefined): string | null {
  if (!notes) return "couldn't check if it's marked ready";
  if (!note) return "not marked ready";
  return note.body.notReady ? `not ready: ${note.body.notReady}` : null;
}

/** Whether a thread is still in its turn, or something it started is. */
const isBusy = (t: Thread, tasks: DashboardInput["tasks"]) => t.status === "awaiting-approval" || isWorking(t, tasks[t.id]);

/**
 * Each open PR once, with the thread that's doing the work. A thread that coordinates another one on the
 * same PR, or an assistant, only follows it, unless the PR is from its own branch. A snoozed thread isn't
 * listed, but its PR may have others on top. What a thread is doing never holds back a PR that's marked ready.
 * `onIt`: who sees to what a thread left, if anyone.
 */
function openPrs(
  { threads, tasks, live, notes, elsewhere, stale }: Pick<DashboardInput, "threads" | "tasks" | "live" | "notes" | "elsewhere" | "stale">,
  pending: ReadonlySet<string>,
  onIt: (thread: Thread) => string | undefined,
  handling: (thread: Thread, key: string) => Thread | undefined,
): OpenPr[] {
  const byPr = openReviews(threads);
  for (const ref of stale ?? []) byPr.delete(ref);
  for (const ref of Object.keys(live?.merged ?? {})) byPr.delete(ref);
  // A newer mark or dismissal cannot move a pending request to another worker.
  for (const key of elsewhere?.keys() ?? []) if (!pending.has(key)) byPr.delete(key);
  const prs = [...byPr].map(([key, linked]): OpenPr => {
    const workers = prWorkers(linked, id => live?.open[id]?.coordinators ?? []);
    // A visible co-implementer keeps a snoozed sender’s recovery row reachable.
    const shown = (pending.has(key) ? linked : workers).filter(({ thread }) => isListed(thread));
    const mark = notes?.get(key);
    const owner = linked.find(l => l.thread.id === mark?.threadId);
    const note = mark?.threadId !== undefined && !owner ? undefined : mark;
    const preferred = pending.has(key) ? undefined : owner;
    const { thread } = preferred ?? (shown.length ? shown : workers).reduce((a, b) => (recentActivity(b.thread) > recentActivity(a.thread) ? b : a));
    // Each thread keeps its own copy: the newest is what GitHub said last.
    const link = latestLink(linked);
    const lead = workers.map(w => handling(w.thread, key)).find(Boolean);
    const doing = [thread, ...workers.map((w) => w.thread)].map(onIt).find(Boolean) ?? (lead && `is coordinated by ${lead.title}`);
    const left = prBlocker(link) ?? unmarked(notes, note);
    const reviewed = note?.body.reviewedHead && !note.body.notReady && (reviewGap(note.body, link.pr) ?? (left && "agent review done"));
    const work = needsWork({ link, note }, notes);
    return {
      key, thread, link, note, lead, doing,
      blocker: reasons(left, reviewed),
      stuck: work && !doing,
      needsWork: work,
      // An assistant only follows PRs that aren't its own.
      forgottenBy: !notes || note || workers.some((w) => isBusy(w.thread, tasks)) ? [] : linked.map((l) => l.thread).filter((t) => t === thread || !t.assistant),
      below: link.pr?.below ? key.replace(/\d+$/, String(link.pr.below)) : undefined,
    };
  });
  const all = new Map(prs.map((pr) => [pr.key, pr]));
  const done = new Set(threads.flatMap((t) => t.links.filter(isDone).map((l) => prIdentity(l.ref))));
  // A stack is reviewed as a whole, so a PR is ready only with all of those below it.
  const blockerOf = (pr: OpenPr, above: readonly string[] = []): string | null => {
    if (pr.blocker) return pr.blocker;
    if (pr.link.pr?.below === undefined) return "checking GitHub";
    if (!pr.below) return null;
    const below = all.get(pr.below);
    if (elsewhere?.has(pr.below)) return elsewhere.get(pr.below) ? null : `waiting for #${pr.link.pr.below} below it to be ready`;
    // Once one merges, GitHub has yet to say what those on top of it merge into.
    if (!below && done.has(pr.below)) return "checking GitHub";
    if (!below) return `goes on top of #${pr.link.pr.below}, which no open thread here works on`;
    return above.includes(below.key) || blockerOf(below, [...above, pr.key]) ? `waiting for #${pr.link.pr.below} below it to be ready` : null;
  };
  return prs.map((pr) => ({
    ...pr, blocker: blockerOf(pr),
    // Nor does anyone here work on what it's on top of.
    stuck: pr.stuck || (!pr.blocker && !!pr.below && !elsewhere?.has(pr.below) && !all.has(pr.below) && !done.has(pr.below) && !pr.doing),
  }));
}

/** What's stopped until the user acts, the longest wait first. The dashboard's button and the sidebar's row count these. */
export function needsYou({ threads, approvals, stale }: { threads: readonly Thread[]; approvals: readonly ApprovalRequest[]; stale?: readonly string[] }): WaitingItem[] {
  const items: WaitingItem[] = [];
  const conflicts = new Set<string | undefined>(stale);
  for (const thread of threads.filter(isListed)) {
    const permissions: ApprovalRequest[] = [];
    for (const request of approvals) {
      if (request.threadId !== thread.id) continue;
      const questions = questionsIn(request.toolName, request.input);
      if (questions) items.push({ kind: "question", id: `question:${request.id}`, thread, since: request.requestedAt ?? thread.updatedAt, request, questions });
      else permissions.push(request);
    }
    if (permissions.length) {
      items.push({ kind: "permission", id: `permission:${thread.id}`, thread, since: Math.min(...permissions.map((r) => r.requestedAt ?? thread.updatedAt)), requests: permissions });
    }
    if (thread.attentionAt === null) continue;
    if (thread.status === "error") items.push({ kind: "failed", id: `failed:${thread.id}`, thread, since: recentActivity(thread) });
    const link = thread.status === "idle" && !thread.assistant && thread.links.find((l) => isOpenPr(l) && l.pr?.conflicts && l.conflictGivenUp && !conflicts.has(prIdentity(l.ref)) && currentConflict(l, threads));
    if (!link) continue;
    conflicts.add(prIdentity(link.ref));
    items.push({ kind: "conflict", id: `conflict:${thread.id}`, thread, since: recentActivity(thread), link });
  }
  return items.sort((a, b) => a.since - b.since);
}

/** Settled and snoozed threads are out of the way, and withheld private ones are never listed. */
const isListed = (t: Thread) => t.settledAt === null && t.snoozedUntil === null && isOrdinary(t);

/** Reuse the same eligibility for the sidebar count and dashboard sections. */
export function movedAnswer(card: CardItem, threads: readonly Thread[]) {
  return "answer" in card.state && unfinished(card) && threads.some(t => t.id === (card.answer?.queuedOn ?? card.threadId) && isListed(t));
}

export function remainingWaiting(waiting: readonly WaitingItem[], actions: readonly DashboardAction[]) {
  return waiting.filter(w => w.kind === "permission" || w.kind === "question" || !actions.some(action =>
    w.kind === "failed" ? action.threadId === w.thread.id && (action.status === "failed" || action.status === "sending")
      : action.reviews.some(p => p.ref === prIdentity(w.link.ref))));
}

export function dashboard({ offlineBases, connected, projects, threads, waiting, tasks, live, asking, notes, reading, elsewhere, linked = [], actions = [], edits, stale, answers = [], itemTitles }: DashboardInput): DashboardModel {
  const byId = new Map(threads.map((t) => [t.id, t]));
  /** The threads that tell the user what this one found, unless that's no longer so. Two that watch each other report to nobody. */
  const leadsOf = (id: string) => {
    const leads = (live?.open[id]?.heardBy ?? []).flatMap((lead) => byId.get(lead) ?? []);
    return leads.filter((lead) => isListed(lead) && !lead.assistantDisabled && !live?.open[lead.id]?.heardBy.includes(id));
  };
  const repos = new Map(projects.map((p) => [p.id, p.githubRepo ?? null]));
  const open = threads.filter(isListed);
  waiting = remainingWaiting(waiting, actions);
  const stopped = new Set(waiting.map((w) => w.thread.id));

  const asks = (thread: Thread) => !thread.assistant && !!asking?.has(thread.id);
  // Hearing about a worker doesn't mean every turn of the coordinator is about that worker.
  const handling = (thread: Thread, key?: string) => leadsOf(thread.id).find(lead => isBusy(lead, tasks)
    && live?.open[thread.id]?.attendedBy?.some(a => a.id === lead.id && a.activityAt === lead.activityAt && (!a.pr || a.pr === key)));
  // One that waits for the user is listed there already.
  const pending = new Set(actions.flatMap(a => a.reviews.map(r => r.ref)));
  const onIt = (t: Thread) => asks(t) || waiting.some(w => w.kind === "question" && w.thread.id === t.id) ? HAS_QUESTION
    : stopped.has(t.id) ? (t.status === "error" ? "stopped on an error" : "is waiting for you") : isBusy(t, tasks) ? WORKING : undefined;
  const all = openPrs({ threads, tasks, live, notes, elsewhere, stale }, pending, onIt, handling);
  const listed = all.filter(pr => isListed(pr.thread));
  // A snoozed member still belongs to the stack when its owner checks the request.
  if (offlineBases?.size) for (const pr of listed) pr.missingAbove = offlineBases.get(pr.key);
  if (connected) {
    const visible = new Map(listed.map(p => [p.key, p]));
    for (const [ref, links] of openReviews(threads)) {
      if (visible.has(ref)) continue;
      const below = latestLink(links).pr?.below;
      const lower = below && visible.get(ref.replace(/\d+$/, String(below)));
      if (lower) lower.incomplete = all.some(p => p.key === ref && p.thread.snoozedUntil !== null)
        ? `Wake ${ref} to ship the stack` : `Check the missing review for ${ref}`;
    }
  }
  const progress: ProgressItem[] = [];
  const stuck: DashboardModel["stuck"] = [];
  // Group first. Removing one member must never turn the rest into a smaller
  // review with a Ship shortcut or a reply addressed to just part of the stack.
  const complete = reviewGroups(listed, linked.filter(p => !pending.has(prIdentity(p.row.ref)!)), edits);
  // Until an agent says something about a stack, its thread's own row or report speaks for it, unless all it does is wait.
  const spoken = (g: OpenGroup) => "kind" in g || !!g.rest || g.prs.some((p) => p.note);
  const grouped = new Set(complete.filter(spoken).flatMap(g => g.prs.map(p => p.id)));
  /** The PRs a request is for, with what to call it. Nothing for a reply to a thread's whole report. */
  const covered = new Map<string, string>();
  const represented = new Set<string>();
  const rows = new Set<string>();
  for (const card of answers) {
    const receiver = card.answer?.queuedOn ?? card.threadId;
    const thread = receiver && byId.get(receiver);
    if (!thread || !isListed(thread)) continue;
    // Keep the original owner for image lookups. Only Open follows the queue.
    const question = { ...currentCard(card, thread, tasks[thread.id]), threadTitle: thread.title };
    const { state } = question;
    if (!("answer" in state)) continue;
    const id = "answer:" + question.id;
    if (state.answer.delivery === "saved" || state.answer.delivery === "unsent" || (state.is === "changing" && state.unconfirmed)) {
      stuck.push({ kind: "thread", id, thread, question, failed: false, unread: false, notes: [], prs: "" });
    } else {
      const working = state.answer.delivery !== "queued" && isWorking(thread, tasks[thread.id]);
      progress.push({ id, thread, question, text: "", prs: "", working, unread: false, notes: [] });
      if (working) represented.add(thread.id);
    }
  }
  // The receiving thread owns the request even if a different worker now represents
  // a PR. A partial merge leaves only the open members in this row.
  for (const action of [...actions].reverse()) {
    const { threadId, reviews, item, ship } = action;
    // A second device can queue a correction before seeing the active Ship.
    // Keep both statuses on the review until the agent reads the correction.
    const earlierShip = !ship && (action.status === "queued" || action.status === "paused")
      ? actions.find(a => a.threadId === threadId && a.ship && ["queued", "paused", "sent"].includes(a.status)
        && reviews.some(r => a.reviews.some(p => p.ref === r.ref))) : undefined;
    const status = earlierShip?.status ?? action.status;
    const thread = byId.get(threadId);
    if (!thread || !isOrdinary(thread) || (!isListed(thread) && !reviews.length)) continue;
    // A report also stands for its thread's PRs with no review row of their own.
    const report = !reviews.length && !item;
    const members = report
      ? listed.filter(pr => pr.thread.id === threadId && !grouped.has("pr:" + pr.key) && !covered.has(pr.key))
      : reviews.flatMap(r => listed.filter(pr => pr.key === r.ref && !covered.has(pr.key)));
    if (reviews.length && !members.length) continue;
    let id = "action:" + (reviews[0]?.ref ?? item ?? threadId);
    // A newer request took the bottom PR. This one still stands for the rest.
    if (rows.has(id) && members.length) id = "action:" + members[0].key;
    if (rows.has(id)) continue;
    rows.add(id);
    // A previous merge can still be unconfirmed while a later turn runs or fails.
    const waitingItem = !report && (status === "queued" || status === "paused");
    if (status !== "unconfirmed" && !waitingItem) represented.add(threadId);
    const prTitle = report ? undefined : members.length > 1 ? stackTitle(members.map(p => p.note)) ?? `Stack of ${members.length} PRs`
      : members[0]?.link.title ?? (item && itemTitles?.get(item));
    const prs = prList(members, id => repos.get(id) ?? null);
    const asked = ship ? action : earlierShip;
    for (const pr of members) covered.set(pr.key, asked ? "Ship request" : report ? "" : "request");
    const shipText = asked && (asked.at ? `Ship requested ${timeAgoPhrase(asked.at)}` : "Ship request");
    const problem = !isListed(thread) ? `Request on a ${thread.settledAt !== null ? "settled" : "snoozed"} thread. Open it to check the request.`
      : status === "paused" ? "Queue paused. Check the messages in the thread before you resume."
      : status === "unknown" ? "Delivery uncertain. Check the thread before sending again."
      : status === "failed" ? "Request failed. Open the thread to retry."
      : status === "stopped" ? "Stopped before finishing. Open the thread to continue."
      : status === "unconfirmed" ? "Merge unconfirmed. Check the thread before trying again." : null;
    if (problem) {
      const blockers = members.flatMap(p => p.blocker ? [p.blocker] : []);
      stuck.push({ kind: "thread", id, thread, failed: status === "failed", unread: thread.attentionAt !== null,
        prTitle, prs, notes: [], actionProblem: [shipText, problem, earlierShip && "Follow-up paused too.", ...new Set(blockers)].filter(Boolean).join(" · ") });
      continue;
    }
    const approval = thread.status === "awaiting-approval" || stopped.has(threadId);
    const label = status === "sending" ? "Sending…" : status === "queued" ? "Queued"
      : approval ? waiting.some(w => w.thread.id === threadId && w.kind === "question") ? "Waiting for your answer" : "Waiting for approval"
      // Only that the thread has it. Working on something isn't merging.
      : asked ? "Delivered to the agent" : "Working";
    const extra = earlierShip && (action.status === "paused" ? "Follow-up paused. Open the thread to resume." : "Follow-up queued");
    const text = [label, shipText, extra, prs].filter(Boolean).join(" · ");
    progress.push({ id, thread, text, prs, prTitle, action: true, tone: approval || action.status === "paused" ? "warning" : "info",
      working: isWorking(thread, tasks[threadId]), unread: false, notes: [] });
  }
  // A request is only for the PRs it named. The rest of the stack, such as one added since, stays on the
  // page as not in it, and can't be shipped by itself meanwhile.
  const groups = complete.flatMap((group): OpenGroup[] => {
    // Mixed stacks have separate fields per member. A local reply must leave
    // the linked worker reachable, without offering a partial Ship shortcut.
    if ("kind" in group) {
      group.prs = group.prs.filter(p => p.kind === "linked" || !covered.has(prIdentity(p.link.ref)!));
      return [group];
    }
    const rest = group.prs.filter(p => !covered.has(prIdentity(p.link.ref)!));
    if (!rest.length || rest.length === group.prs.length) return rest.length ? [group] : [];
    const left = { id: `${group.id}:rest`, thread: rest[0].thread, prs: rest };
    const request = group.prs.map(p => covered.get(prIdentity(p.link.ref)!)).find(Boolean);
    if (!request) return [left];
    return [{ ...left, rest: true, title: stackTitle(group.prs.map(p => p.note)), prs: rest.map(p => ({ ...p,
      blocker: p.blocker ? `${p.blocker} · not in your ${request}` : `marked ready, but not in your ${request}`,
      ...(p.doing === WORKING && represented.has(p.thread.id) && { doing: "is busy with your request" }) })) }];
  });
  const prs = listed.filter(pr => !covered.has(pr.key));
  const reviews = groups.filter((g) => "kind" in g || g.prs.some((p) => !p.blocker));
  // One thread can be on the bottom PR while another left the top one. The stack isn't stuck then.
  const stuckReviews = groups.filter((g): g is ReviewGroup => !("kind" in g) && !reviews.includes(g) && spoken(g)
    && g.prs.some((p) => p.stuck) && !g.prs.some((p) => p.doing));
  stuck.push(...stuckReviews);
  const idsIn = (some: readonly OpenGroup[]) => new Set(some.flatMap((g) => g.prs.map((p) => p.id)));
  // A thread that waits for the user has no other row to show a marked PR on, unless it waits for that PR's conflict.
  const waits = (g: ReviewGroup) => waiting.some((w) => w.thread.id === g.thread.id && !(w.kind === "conflict" && `pr:${prIdentity(w.link.ref)}` === g.prs[0].id));
  const held = groups.filter((g): g is ReviewGroup => !("kind" in g) && !reviews.includes(g) && !stuckReviews.includes(g)
    && (g.prs.length > 1 || g.rest || asks(g.thread) || waits(g))
    && (spoken(g) || !g.prs.some((p) => p.stuck || isWorking(p.thread, tasks[p.thread.id]))));
  const [inReady, inStuck, inHeld] = [idsIn(reviews), idsIn(stuckReviews), idsIn(held)];
  const notReadyRows = [...stuckReviews, ...held].flatMap((g) => g.prs);
  const ready: ReadyItem[] = reviews.flatMap(group => group.prs.flatMap(p =>
    p.kind === "pr" && !p.blocker && p.note ? [{ ...p, note: p.note }] : []));
  for (const thread of open) {
    if (stopped.has(thread.id)) continue;
    const working = isWorking(thread, tasks[thread.id]);
    if (!working && asks(thread)) continue;
    const finished = thread.status === "idle" && !working;
    const coordinator = handling(thread);
    const unread = finished && thread.attentionAt !== null;
    const own = prs.filter((pr) => pr.thread.id === thread.id);
    const blocked = own.filter((pr) => pr.blocker);
    if (represented.has(thread.id) && !blocked.length) continue;
    // Those with no row of their own.
    let left = blocked.filter((pr) => ![inReady, inStuck, inHeld].some((ids) => ids.has(`pr:${pr.key}`)));
    // The first PR names the row. Keep other titles beside their numbers.
    const summary = (shown: readonly OpenPr[], heading = true) => ({
      prTitle: heading ? shown[0]?.link.title?.trim() || undefined : undefined,
      prs: shown.map(({ link, blocker }, i) => {
        const title = (!heading || i > 0) && link.title?.trim();
        return `${shortRef(link.ref, repos.get(thread.projectId) ?? null)}${title ? ` ${title} ·` : ""} ${blocker}`;
      }).join(", "),
    });
    const notesOf = (shown: readonly OpenPr[]) => shown.flatMap(({ note, blocker }) => (note?.body.notReady && blocker !== unmarked(notes, note) ? [note] : []));
    // Reading one report must never open and mark the next turn read, even after a fast reply.
    const turn = `${thread.id}:${recentActivity(thread)}`;
    // `also`: PRs whose reasons are on a row of their own.
    const list = (shown: readonly OpenPr[], separate = false, also = "") => {
      const detail = summary(shown);
      const lead = coordinator ?? shown[0]?.lead;
      progress.push({
        id: separate ? `progress:${turn}:${shown[0].key}` : `progress:${turn}`, thread,
        ...progressText(thread, working, [detail.prs, also].filter(Boolean).join(", "), lead), ...detail,
        working, unread: unread && !separate, ...(separate && { skipReport: true }), notes: notesOf(shown),
      });
    };
    if (working) {
      const heldPrs = blocked.filter((pr) => inHeld.has(`pr:${pr.key}`));
      if (!represented.has(thread.id)) list(blocked.filter((pr) => !heldPrs.includes(pr)), false, prList(heldPrs, id => repos.get(id) ?? null));
      else if (left.length) list(left);
      continue;
    }
    // Give PR-specific work its own status without letting it read a sibling's report.
    const cutOff = live?.open[thread.id]?.stopped ?? null;
    const failed = thread.status === "error";
    const separate = new Set<OpenPr>();
    if (!coordinator && (blocked.length > 1 || failed || cutOff)) {
      for (const pr of left) if (pr.lead) separate.add(pr);
      // Only a stuck review can carry the reply. A partially ready stack can't.
      if (left.length && !failed && !cutOff && separate.size === left.length && !blocked.some(pr => inStuck.has(`pr:${pr.key}`))) separate.delete(left[0]);
      for (const pr of separate) list([pr], true);
      left = left.filter(pr => !separate.has(pr));
    }
    // Any open PR stands for the thread, including one another thread is doing the work on, once an agent has said
    // whether it's ready. Until then nothing else would say that there's something to look at. An assistant's
    // replies are conversation: what came of its work it shares (see Outcomes.tsx).
    // One in a waiting or stuck stack's row carries the reply there.
    const inRow = (pr: OpenPr) => inHeld.has(`pr:${pr.key}`) || inStuck.has(`pr:${pr.key}`);
    const forgotten = all.filter((pr) => !covered.has(pr.key) && pr.forgottenBy.includes(thread) && !(inRow(pr) && pr.thread === thread));
    // A coordinator may still mark one, but only while it works.
    const leads = leadsOf(thread.id);
    const heard = forgotten.length ? forgotten.every(pr =>
      handling(thread, pr.key) || (pr.thread === thread && pr.lead && leads.includes(pr.lead))) : leads.length > 0;
    const reports = !represented.has(thread.id) && finished && !heard && (forgotten.length > 0 || (!thread.assistant && !thread.links.some(isOpenPr)));
    const toRead = reports && (unread || reading === `report:${turn}`);
    const reported = [...new Set([...blocked, ...forgotten])].filter(pr => !separate.has(pr) && !inHeld.has(`pr:${pr.key}`));
    // Missing a ready note alone counts as stuck only after the report is closed.
    // A review with a note can also turn red. Keep a partially ready stack together.
    const blockedReport = finished && !coordinator && cutOff !== true && (reports || !thread.assistant)
      && reported.some(pr => pr.stuck && !prReady(pr.link) && (reports || !inReady.has(`pr:${pr.key}`)));
    const row = notReadyRows.find((p) => p.thread.id === thread.id);
    // An open review mustn't read the reply during the refresh that tells us how the turn ended.
    if (blockedReport) {
      for (const group of groups) {
        for (const p of group.prs) if (p.kind === "pr" && p.thread.id === thread.id) p.report = null;
      }
      if (row && inStuck.has(row.id)) {
        row.report = { unread, prs: summary(left, false).prs, notes: notesOf(left) };
        continue;
      }
    }
    if (blockedReport && reports && (unread || reading === `stuck:${turn}`)) {
      stuck.push({ kind: "thread", id: `stuck:${turn}`, thread, failed, unread, ...summary(reported.filter(pr => !inRow(pr))), notes: notesOf(reported) });
    } else if (toRead && cutOff === false) {
      ready.push({ kind: "report", id: `report:${turn}`, thread, since: recentActivity(thread), unread, ...summary(reported.filter(pr => !inRow(pr))) });
    } else if (failed || (finished && cutOff) || left.some((pr) => pr.stuck)) {
      if (coordinator) list(left);
      // Its PR's row says why it stopped, and has the reply.
      else if (!left.length && row && inStuck.has(row.id)) row.report = { unread, prs: "", notes: [] };
      // Nor is one needed beside the request that it stopped on.
      else if (!left.length && represented.has(thread.id)) continue;
      else stuck.push({ kind: "thread", id: `stuck:${turn}`, thread, failed, unread, ...summary(left, !failed && !cutOff), notes: notesOf(left) });
    // Until it's known how it ended, it's in progress, so a failed refresh hides nothing.
    } else if (left.length || toRead || !finished) list(left);
    else if (row) row.report = { unread: unread && !coordinator, prs: "", notes: [] };
    // The rest is done, and has been read or is reported by the thread that coordinates it.
  }
  const place = new Map(projects.map((p, i) => [p.id, i]));
  progress.sort((a, b) => (place.get(a.thread.projectId) ?? projects.length) - (place.get(b.thread.projectId) ?? projects.length) || Number(b.working) - Number(a.working));
  const since = new Map(stuck.map((s) => [s, stoppedAt("kind" in s ? [s.thread] : s.prs.map((p) => p.thread))]));
  stuck.sort((a, b) => since.get(a)! - since.get(b)!);

  // Compare a stack with other entries by its first PR. Keep its own order intact.
  const order = new Map(reviews.flatMap(g => g.prs.map(p => [p.id, g.prs[0]] as const)));
  ready.sort((a, b) => (order.get(b.id)?.holdsUp ?? 0) - (order.get(a.id)?.holdsUp ?? 0)
    || (order.get(a.id) ?? a).since - (order.get(b.id) ?? b).since);
  return { waiting: [...waiting], ready, reviews, held, stuck, progress, done: live ? doneItems(threads, live) : [] };
}

/** Keep the same compact list when a stack moves between sections. */
export function prList(prs: readonly Pick<ReviewPr, "link" | "thread">[], repoOf: (projectId: string) => string | null): string {
  const refs = prs.map((p) => shortRef(p.link.ref, repoOf(p.thread.projectId)));
  return (refs.length > 6 ? [...refs.slice(0, 5), `${refs.length - 5} more`] : refs).join(", ");
}

type OpenGroup = ReviewGroup | LinkedGroup;

/** A review can gain an unread reply without changing its PR or stack ID. */
export function hasNewReport(group: OpenGroup, previous: OpenGroup): boolean {
  return group.prs.some(p => p.kind === "pr" && p.report?.unread && !previous.prs.some(old =>
    old.kind === "pr" && old.report && old.thread.id === p.thread.id && recentActivity(old.thread) === recentActivity(p.thread)));
}

/** The stack or pull request to show open once the stack that was, `opened`, isn't listed: its bottom one merged, and the rest are listed without it. */
export function stillOpen(groups: readonly OpenGroup[], opened: OpenGroup): string | undefined {
  const rest = groups.find((g) => g.prs.some((pr) => opened.prs.some((p) => p.id === pr.id)));
  return rest && !hasNewReport(rest, opened) ? (rest.prs.length > 1 ? rest.id : rest.prs[0].id) : undefined;
}

/** When the last of these threads did something. */
export const stoppedAt = (threads: readonly Thread[]): number => Math.max(...threads.map(recentActivity));

/** Follow direct GitHub edges only. A missing base still groups its siblings. Manual
 * dependencies never become part of the scope of a stack. Keep blocked members visible. */
function reviewGroups(local: readonly OpenPr[], linked: readonly LinkedPr[], edits?: Record<string, string>): DashboardModel["reviews"] {
  type Member = ReviewPr | LinkedPr;
  const prs: Member[] = [...local.map((p): ReviewPr => ({
    kind: "pr", id: "pr:" + p.key, thread: p.thread, link: p.link, since: p.link.createdAt,
    holdsUp: 0, afterEdit: edits?.[p.key], basedOn: p.below, incomplete: p.incomplete, missingAbove: p.missingAbove, note: p.note, blocker: reasons(p.blocker, p.note?.body.notReady && `not ready: ${p.note.body.notReady}`), stuck: p.stuck, needsWork: p.needsWork, ...(p.blocker && p.doing && { doing: p.doing }),
  })), ...linked];
  const ids = new Set(prs.map(p => p.id));
  const groups = new Map<string, Member[]>();
  const above = new Map<string, Member[]>();
  for (const p of prs) {
    if (!p.basedOn) continue;
    const base = "pr:" + p.basedOn;
    if (!above.has(base)) above.set(base, []);
    above.get(base)!.push(p);
  }
  const seen = new Set<string>();
  function add(p: Member, root: string) {
    if (seen.has(p.id)) return;
    seen.add(p.id);
    const group = groups.get(root) ?? [];
    const children = (above.get(p.id) ?? []).sort((a, b) =>
      (above.get(b.id)?.length ?? 0) - (above.get(a.id)?.length ?? 0) || a.since - b.since);
    group.push({ ...p, holdsUp: children.length });
    groups.set(root, group);
    for (const child of children) add(child, root);
  }
  for (const p of prs) if (!p.basedOn || !ids.has("pr:" + p.basedOn)) add(p, p.basedOn ?? p.id.slice(3));
  for (const p of prs) add(p, p.id.slice(3)); // cycles stay blocked
  const result: DashboardModel["reviews"] = [];
  for (const [root, members] of groups) {
    const id = "stack:" + root;
    if (members.every(p => p.kind === "pr")) {
      // A PR an agent only held back is on its thread's row, which can't show the order of a stack.
      if (members.length > 1 || members.some(p => p.note && !p.note.body.notReady)) result.push({ id, thread: members[0].thread, prs: members });
    } else result.push({ kind: "linked", id, prs: members });
  }
  return result.sort((a, b) => b.prs[0].holdsUp - a.prs[0].holdsUp || a.prs[0].since - b.prs[0].since);
}

function progressText(thread: Thread, working: boolean, prs: string, lead: Thread | undefined): Pick<ProgressItem, "text" | "tone"> {
  const line = (text: string) => (prs ? `${text} · ${prs}` : text);
  if (working) return { text: line(isSettingUp(thread.status) || thread.status === "running" ? statusLabel(thread) : "Working in the background"), tone: "info" };
  if (thread.status === "awaiting-approval") return { text: line(STATUS[thread.status].label), tone: "warning" };
  if (lead) return { text: line(`Coordinated by ${lead.title}`) };
  return { text: prs ? `Waiting · ${prs}` : "Finished" };
}

/** PRs merged and threads settled since `since`, newest first. A thread that settled because its PR merged is listed once, by the PR. */
function doneItems(threads: readonly Thread[], live: DashboardLive): DoneItem[] {
  const merged = new Map<string, Extract<DoneItem, { kind: "merged" }>>();
  const settled: DoneItem[] = [];
  for (const thread of threads) {
    if (!isOrdinary(thread)) continue;
    let own = false;
    for (const link of thread.links) {
      const key = link.kind === "github-pr" && link.role === "implementing" && prIdentity(link.ref);
      if (!key || live.merged[key] === undefined || live.merged[key] < live.since) continue;
      own = true;
      if (!merged.has(key) || merged.get(key)!.thread.assistant) merged.set(key, { kind: "merged", id: `merged:${key}`, thread, at: live.merged[key], link });
    }
    if (!own && thread.settledAt !== null && thread.settledAt >= live.since) settled.push({ kind: "settled", id: `settled:${thread.id}`, thread, at: thread.settledAt });
  }
  return [...merged.values(), ...settled].sort((a, b) => b.at - a.at);
}

/** How many of a part's items are listed before a line for the rest. */
export const LISTED = 10;

/** `items` as listed at once and behind that line, which never hides just one. */
export function shorten<T>(items: readonly T[]): { listed: readonly T[]; rest: readonly T[] } {
  const listed = items.length <= LISTED + 1 ? items : items.slice(0, LISTED);
  return { listed, rest: items.slice(listed.length) };
}

/** A project's name, told apart from others with the same one. */
export type NameOf = (projectId: string) => string;

export interface ItemGroup<T> {
  key: string;
  label: string;
  items: T[];
}

/**
 * `items` by project, in the order each project first comes up. Projects with a single item share one
 * group, unless that's all there is.
 */
export function byProject<T extends { thread: Thread }>(items: readonly T[], nameOf: NameOf): ItemGroup<T>[] {
  const groups = new Map<string, ItemGroup<T>>();
  for (const item of items) {
    const key = item.thread.projectId;
    const group = groups.get(key) ?? { key, label: nameOf(key), items: [] };
    group.items.push(item);
    groups.set(key, group);
  }
  const all = [...groups.values()];
  const singles = all.filter((g) => g.items.length === 1);
  if (singles.length < 2 || singles.length === all.length) return all;
  return [...all.filter((g) => g.items.length > 1), { key: "others", label: `${singles.length} other projects`, items: singles.flatMap((g) => g.items) }];
}

/** "web 4 · api 3 · docs 3 · 4 more in 3 projects". */
export function projectSummary(items: readonly { thread: Thread }[], nameOf: NameOf): string {
  const counts = new Map<string, number>();
  for (const { thread } of items) counts.set(thread.projectId, (counts.get(thread.projectId) ?? 0) + 1);
  const all = [...counts].sort((a, b) => b[1] - a[1]);
  const shown = all.length <= 4 ? all : all.slice(0, 3);
  const rest = all.slice(shown.length);
  const parts = shown.map(([id, n]) => `${nameOf(id)} ${n}`);
  if (rest.length) parts.push(`${rest.reduce((n, [, c]) => n + c, 0)} more in ${count(rest.length, "project")}`);
  return parts.join(" · ");
}

/** What a permission request would do: the agent's own words for a command, else the file or tool. Agents can be wrong, so show the input too. */
export function permissionTitle({ assistantProposal, roleProposal, toolName, input }: ApprovalRequest): string {
  if (assistantProposal) return "Change assistant settings";
  if (roleProposal) return "Save a worker role";
  const { description, file_path: path } = (input ?? {}) as Record<string, unknown>;
  if (toolName === "Bash") return (typeof description === "string" && description.trim().split("\n")[0]) || "Run a command";
  const file = typeof path === "string" && path.split(/[\\/]/).pop();
  return file && ["Edit", "MultiEdit", "Write"].includes(toolName) ? `${toolName === "Write" ? "Write" : "Edit"} ${file}` : `Use ${toolLabel(toolName)}`;
}
