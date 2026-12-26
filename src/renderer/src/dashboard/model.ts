// What the dashboard lists, worked out from what the window already knows: threads, their approvals and
// their PRs as GitHub last reported them. A PR is ready only once an agent's note says so: GitHub can't tell,
// since it calls a PR mergeable that only merges into another open one.
// What agents asked or decided comes from dashboardItems.ts instead.
// Kept free of React so it can be tested; DashboardPage.tsx draws it.

import { prReady } from "@shared/dashboard";
import type { DashboardLive } from "@shared/dashboardPage";
import { isOrdinary } from "@shared/privacy";
import { type Question, questionsIn } from "@shared/questions";
import { CHECKS_LABEL, REVIEW_LABEL } from "@shared/links";
import { type ApprovalRequest, isSettingUp, type Project, type TaskCounts, type Thread, type ThreadLink } from "@shared/types";
import { toolLabel } from "@shared/tools";
import { prIdentity } from "@shared/workDecision";
import { count, isWorking } from "../activity";
import { CONFLICTS_LABEL, githubState, isDone, shortRef, unresolvedLabel } from "../linkView";
import { STATUS, statusLabel, type TONE } from "../status";
import { recentActivity } from "../threadTree";
import type { ReadyNote } from "./notes";

export function cannotReply(thread: Thread): string | undefined {
  if (thread.assistantDisabled) return "Turn on the assistant in Settings to reply.";
  if (thread.workspace === "worktree" && !thread.worktreePath) return "No worktree to run in. Start a new thread in this project.";
}

export interface NextStep {
  label: string;
  message: string;
}

export const retry = { label: "Retry", message: "Retry the task from where you left off." };
export const resume = { label: "Continue", message: "Continue the interrupted task from where you left off." };
export const fixConflict = (ref: string) => ({ label: "Retry fix", message: `Try resolving the merge conflict on ${ref} again.` });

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
      /** The agent's note that marked it ready. */
      note: ReadyNote;
    }
  /**
   * Finished work with no open PR or with one no agent has said anything about, or work that was `stopped` before it
   * finished. `unread` turns false once it's opened here, and it stays until it's closed. `prs` says why its open PRs aren't ready.
   */
  | { kind: "report"; id: string; thread: Thread; since: number; unread: boolean; stopped: boolean; step?: NextStep; prs: string };

export interface ProgressItem {
  id: string;
  thread: Thread;
  text: string;
  tone?: keyof typeof TONE;
  working: boolean;
  /** A written reply, with suggested instructions when there's work to resume. */
  followUp?: true | NextStep;
  /** Agents' notes that say its open PRs aren't ready. */
  notes: ReadyNote[];
  /** It finished something the user hasn't read. */
  unread: boolean;
}

export type DoneItem =
  | { kind: "merged"; id: string; thread: Thread; at: number; link: ThreadLink }
  | { kind: "settled"; id: string; thread: Thread; at: number };

export interface DashboardModel {
  waiting: WaitingItem[];
  ready: ReadyItem[];
  progress: ProgressItem[];
  done: DoneItem[];
}

export interface DashboardInput {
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
  /** The item whose report is open on the page, which stays listed though it's been read. */
  reading?: string | null;
}

/**
 * What GitHub shows is left to do on an open PR, in a few words; null when nothing is. Anything it has never said
 * counts against it. While it works out conflicts again, as after each merge, its last answer stands (see withKnownConflicts).
 */
export function prBlocker(link: Pick<ThreadLink, "kind" | "state" | "pr">): string | null {
  if (prReady(link)) return null;
  const { pr } = link;
  if (githubState(link) === "draft") return "draft";
  if (!pr) return "checking GitHub";
  if (pr.conflicts) return CONFLICTS_LABEL.toLowerCase();
  if (pr.checks === "failing") return CHECKS_LABEL.failing.toLowerCase();
  if (pr.review === "changes-requested") return REVIEW_LABEL["changes-requested"].toLowerCase();
  if (pr.unresolved) return unresolvedLabel(pr.unresolved);
  if (pr.checks === "pending" || pr.running) return CHECKS_LABEL.pending.toLowerCase();
  return "checking for conflicts";
}

const isOpenPr = (link: ThreadLink) => link.kind === "github-pr" && link.role === "implementing" && !isDone(link);

interface OpenPr {
  key: string;
  thread: Thread;
  link: ThreadLink;
  note?: ReadyNote;
  /** Why it isn't ready to look at; null when it is. */
  blocker: string | null;
  /** The threads to report once they finish, as no agent marked it ready or said why it isn't. None while one still works on it. */
  forgottenBy: readonly Thread[];
  /** The open PR it's stacked on, by prIdentity. */
  below?: string;
}

/** Prefer a specific fix over checking readiness, even if a different PR came first. */
function prStep(blocked: OpenPr[], notes: DashboardInput["notes"]): NextStep | undefined {
  let check: NextStep | undefined;
  for (const { link, note } of blocked) {
    const { pr, ref, state } = link;
    if (pr?.conflicts) return link.conflictGivenUp ? fixConflict(ref)
      : { label: "Resolve conflict", message: `Resolve the merge conflict on ${ref}.` };
    if (pr?.checks === "failing") return { label: "Fix checks", message: `Investigate and fix the failing checks on ${ref}.` };
    if (pr?.review === "changes-requested" || pr?.unresolved) return { label: "Address review", message: `Address outstanding review feedback on ${ref}.` };
    if (state === "draft" || (prReady(link) && notes && (!note || note.body.notReady))) {
      check ??= { label: "Check readiness", message: `Check what remains on ${ref} and report back. ${state === "draft" ? "Keep it a draft." : "Update its dashboard readiness."}` };
    }
  }
  return check;
}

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
 */
function openPrs({ threads, tasks, live, notes }: Pick<DashboardInput, "threads" | "tasks" | "live" | "notes">): OpenPr[] {
  const byPr = new Map<string, { thread: Thread; link: ThreadLink }[]>();
  for (const thread of threads) {
    if (thread.settledAt !== null || !isOrdinary(thread)) continue;
    for (const link of thread.links) {
      const key = isOpenPr(link) && prIdentity(link.ref);
      if (key) byPr.set(key, [...(byPr.get(key) ?? []), { thread, link }]);
    }
  }
  const prs = [...byPr].map(([key, linked]): OpenPr => {
    const leads = new Set(linked.flatMap(({ thread }) => [thread.parentId, ...(live?.open[thread.id]?.coordinators ?? [])]));
    let workers = linked.filter(({ thread, link }) => !leads.has(thread.id) || (thread.branch && thread.branch === link.pr?.target?.branch));
    if (!workers.length) workers = linked;
    if (workers.some(({ thread }) => !thread.assistant)) workers = workers.filter(({ thread }) => !thread.assistant);
    const shown = workers.filter(({ thread }) => isListed(thread));
    const { thread } = (shown.length ? shown : workers).reduce((a, b) => (recentActivity(b.thread) > recentActivity(a.thread) ? b : a));
    // Each thread keeps its own copy: the newest is what GitHub said last.
    const { link } = linked.reduce((a, b) => (b.link.updatedAt > a.link.updatedAt ? b : a));
    const note = notes?.get(key);
    return {
      key, thread, link, note,
      blocker: prBlocker(link) ?? unmarked(notes, note),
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
    // Once one merges, GitHub has yet to say what those on top of it merge into.
    if (!below && done.has(pr.below)) return "checking GitHub";
    if (!below) return `goes on top of #${pr.link.pr.below}, which no open thread here works on`;
    return above.includes(below.key) || blockerOf(below, [...above, pr.key]) ? `waiting for #${pr.link.pr.below} below it to be ready` : null;
  };
  return prs.map((pr) => ({ ...pr, blocker: blockerOf(pr) }));
}

/** What's stopped until the user acts, the longest wait first. The dashboard's button and the sidebar's row count these. */
export function needsYou({ threads, approvals }: { threads: readonly Thread[]; approvals: readonly ApprovalRequest[] }): WaitingItem[] {
  const items: WaitingItem[] = [];
  const conflicts = new Set<string | undefined>();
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
    const link = thread.status === "idle" && !thread.assistant && thread.links.find((l) => isOpenPr(l) && l.pr?.conflicts && l.conflictGivenUp && !conflicts.has(prIdentity(l.ref)));
    if (!link) continue;
    conflicts.add(prIdentity(link.ref));
    items.push({ kind: "conflict", id: `conflict:${thread.id}`, thread, since: recentActivity(thread), link });
  }
  return items.sort((a, b) => a.since - b.since);
}

/** Settled and snoozed threads are out of the way, and withheld private ones are never listed. */
const isListed = (t: Thread) => t.settledAt === null && t.snoozedUntil === null && isOrdinary(t);

export function dashboard({ projects, threads, waiting, tasks, live, asking, notes, reading }: DashboardInput): DashboardModel {
  const byId = new Map(threads.map((t) => [t.id, t]));
  /** The threads that tell the user what this one found, unless that's no longer so. Two that watch each other report to nobody. */
  const leadsOf = (id: string) => {
    const leads = (live?.open[id]?.heardBy ?? []).flatMap((lead) => byId.get(lead) ?? []);
    return leads.filter((lead) => isListed(lead) && !lead.assistantDisabled && !live?.open[lead.id]?.heardBy.includes(id));
  };
  const repos = new Map(projects.map((p) => [p.id, p.githubRepo ?? null]));
  const open = threads.filter(isListed);
  const stopped = new Set(waiting.map((w) => w.thread.id));

  const all = openPrs({ threads, tasks, live, notes });
  const prs = all.filter((pr) => isListed(pr.thread));
  const ready: ReadyItem[] = prs.filter((pr) => !pr.blocker).map((pr) => ({
    kind: "pr",
    id: `pr:${pr.key}`,
    thread: pr.thread,
    since: pr.link.createdAt,
    link: pr.link,
    note: pr.note!,
    holdsUp: prs.filter((other) => other.below === pr.key).length,
    basedOn: pr.below,
  }));

  const progress: ProgressItem[] = [];
  for (const thread of open) {
    if (stopped.has(thread.id)) continue;
    const working = isWorking(thread, tasks[thread.id]);
    const own = prs.filter((pr) => pr.thread.id === thread.id);
    const finished = thread.status === "idle" && !working;
    const leads = leadsOf(thread.id);
    const unread = finished && thread.attentionAt !== null;
    const asked = finished && !thread.assistant && !!asking?.has(thread.id);
    const blocked = own.filter((pr) => pr.blocker);
    /** Those among `shown` that aren't ready, with why. */
    const refsOf = (shown: readonly OpenPr[]) => shown.map(({ link, blocker }) => `${shortRef(link.ref, repos.get(thread.projectId) ?? null)} ${blocker}`).join(", ");
    // Any open PR stands for the thread, including one another thread is doing the work on, once an agent has said
    // whether it's ready. Until then nothing else would say that there's something to look at. An assistant's
    // replies are conversation: what came of its work it shares (see Outcomes.tsx).
    const forgotten = all.filter((pr) => pr.forgottenBy.includes(thread));
    // A coordinator may still mark one, but only while it works.
    const heard = forgotten.length ? leads.some((lead) => isBusy(lead, tasks)) : leads.length > 0;
    const cutOff = live?.open[thread.id]?.stopped ?? null;
    const step = cutOff ? resume : prStep(blocked, notes);
    // Reading one report must never open and mark the next turn read, even after a fast reply.
    const turn = `${thread.id}:${recentActivity(thread)}`;
    const toRead = finished && !heard && !asked && (forgotten.length > 0 || (thread.assistant ? cutOff : !thread.links.some(isOpenPr))) && (unread || reading === `report:${turn}`);
    // Until it's known how it ended, it's in progress, so a failed refresh hides nothing.
    if (toRead && cutOff !== null) {
      ready.push({ kind: "report", id: `report:${turn}`, thread, since: recentActivity(thread), unread, stopped: cutOff, step, prs: refsOf([...new Set([...blocked, ...forgotten])]) });
      continue;
    }
    const held = blocked.flatMap(({ note }) => (note?.body.notReady ? [note] : []));
    // Ready PRs stand for a thread that's known to be done, not for what else it does, asks, failed at or was stopped in.
    // An assistant is always there, so without a PR of its own it's only listed while it works, waits, failed or was interrupted.
    if (finished && !blocked.length && (own.length ? !asked && cutOff === false : thread.assistant && !cutOff)) continue;
    const [text, tone] = progressText(thread, working, refsOf(blocked), leads[0], !!cutOff, asked);
    const followUp = cannotReply(thread) ? undefined : finished && !asked ? step ?? true : thread.status === "error" && !working ? retry : undefined;
    progress.push({ followUp, id: `progress:${turn}`, thread, text, tone, working, unread, notes: held });
  }
  const place = new Map(projects.map((p, i) => [p.id, i]));
  progress.sort((a, b) => (place.get(a.thread.projectId) ?? projects.length) - (place.get(b.thread.projectId) ?? projects.length) || Number(b.working) - Number(a.working));

  const holdsUp = (r: ReadyItem) => (r.kind === "pr" ? r.holdsUp : 0);
  ready.sort((a, b) => holdsUp(b) - holdsUp(a) || a.since - b.since);
  // Each stack together, from the bottom up.
  const onTop = (r: ReadyItem) => ready.filter((o) => o.kind === "pr" && `pr:${o.basedOn}` === r.id);
  const stack = (r: ReadyItem): ReadyItem[] => [r, ...onTop(r).flatMap(stack)];
  const upper = new Set(ready.flatMap(onTop));
  return { waiting: [...waiting], ready: ready.filter((r) => !upper.has(r)).flatMap(stack), progress, done: live ? doneItems(threads, live) : [] };
}

function progressText(thread: Thread, working: boolean, prs: string, lead: Thread | undefined, cutOff: boolean, asked: boolean): [string, ProgressItem["tone"]?] {
  if (working) {
    const doing = isSettingUp(thread.status) || thread.status === "running" ? statusLabel(thread) : "Working in the background";
    return [prs ? `${doing} · ${prs}` : doing, "info"];
  }
  if (thread.status === "error") return [prs ? `Failed · ${prs}` : "Failed", "destructive"];
  if (thread.status === "awaiting-approval") return [STATUS[thread.status].label, "warning"];
  if (asked) return [prs ? `Waiting for your answer · ${prs}` : "Waiting for your answer", "warning"];
  if (prs) return [`Stopped · ${prs}`];
  if (cutOff) return ["Stopped before it finished"];
  return [lead ? `Finished, coordinated by ${lead.title}` : "Finished"];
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
      if (!key || live.merged[key] === undefined) continue;
      own = true;
      if (!merged.has(key) || merged.get(key)!.thread.assistant) merged.set(key, { kind: "merged", id: `merged:${key}`, thread, at: live.merged[key], link });
    }
    if (!own && thread.settledAt !== null && thread.settledAt >= live.since) settled.push({ kind: "settled", id: `settled:${thread.id}`, thread, at: thread.settledAt });
  }
  return [...merged.values(), ...settled].sort((a, b) => b.at - a.at);
}

/** A part with more items than this groups them by project. */
export const GROUP_ABOVE = 5;

/** A project's name, told apart from others with the same one. */
export type NameOf = (projectId: string) => string;

/** Something listed by project: it's about a thread, or a saved question, whose project may be gone. */
export type InProject = { thread: Thread } | { projectId: string | null };
const projectOf = (item: InProject) => ("thread" in item ? item.thread.projectId : item.projectId ?? "");

export interface ItemGroup<T> {
  key: string;
  label: string;
  items: T[];
}

/**
 * `items` by project, in the order each project first comes up. Projects with a single item share one
 * group, unless that's all there is.
 */
export function byProject<T extends InProject>(items: readonly T[], nameOf: NameOf): ItemGroup<T>[] {
  const groups = new Map<string, ItemGroup<T>>();
  for (const item of items) {
    const key = projectOf(item);
    const group = groups.get(key) ?? { key, label: nameOf(key), items: [] };
    group.items.push(item);
    groups.set(key, group);
  }
  const all = [...groups.values()];
  const singles = all.filter((g) => g.items.length === 1);
  if (singles.length < 2 || singles.length === all.length) return all;
  return [...all.filter((g) => g.items.length > 1), { key: "others", label: `${singles.length} other projects`, items: singles.flatMap((g) => g.items) }];
}

/** A part's items as listed and, past GROUP_ABOVE, by project. `lead` of them stay above the groups. */
export function arrange<T extends InProject>(items: readonly T[], nameOf: NameOf, lead = 0): { listed: readonly T[]; groups: ItemGroup<T>[] } {
  if (items.length <= GROUP_ABOVE) return { listed: items, groups: [] };
  const groups = byProject(items.slice(lead), nameOf);
  // Groups of one would only hide what they hold.
  return groups.every((g) => g.items.length === 1) ? { listed: items, groups: [] } : { listed: items.slice(0, lead), groups };
}

/** `items` in their order, but with those that `ids` names among the first `lead`, however many others come before them. */
export function keepAbove<T extends { id: string }>(items: readonly T[], ids: readonly string[], lead: number): readonly T[] {
  let room = lead - items.filter((i) => ids.includes(i.id)).length;
  const first = items.filter((i) => ids.includes(i.id) || room-- > 0);
  return [...first, ...items.filter((i) => !first.includes(i))];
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

/** What a permission request is for, after the thread's title: "wants to run a command". */
export function permissionText(requests: readonly ApprovalRequest[]): string {
  const [first] = requests;
  const what = first.assistantProposal ? "wants to change assistant settings" : first.roleProposal ? "wants to save a worker role"
    : first.toolName === "Bash" ? "wants to run a command" : `wants to use ${toolLabel(first.toolName)}`;
  return requests.length > 1 ? `${what}, and ${requests.length - 1} more` : what;
}
