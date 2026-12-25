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
import { STATUS, type TONE } from "../status";
import { recentActivity } from "../threadTree";
import type { ReadyNote } from "./notes";

/** Something that has stopped a thread until the user acts. */
export type WaitingItem =
  /** The agent's own question, answered here through the thread's usual form. */
  | { kind: "question"; id: string; thread: Thread; since: number; request: ApprovalRequest; questions: Question[] }
  /** Tool permissions and safety checks: shown here, but answered only in the thread. */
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
      /** The open PR this one is based on, if it's listed anywhere here. */
      basedOn?: ThreadLink;
      /** The agent's note that marked it ready. */
      note: ReadyNote;
    }
  /**
   * Finished work with no open PR, or work that was `stopped` before it finished. `unread` turns false once
   * it's opened here, and it stays until it's closed.
   */
  | { kind: "report"; id: string; thread: Thread; since: number; unread: boolean; stopped: boolean };

export interface ProgressItem {
  id: string;
  thread: Thread;
  text: string;
  tone?: keyof typeof TONE;
  working: boolean;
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
  /** Null until loaded. Nothing counts as finished or ready until it's known how its thread's turn ended and who reports for it. */
  live: DashboardLive | null;
  /** Threads with a saved question for the user. Even once their turn ends, they aren't finished. */
  asking?: ReadonlySet<string>;
  /** What agents wrote about PRs, by prIdentity (see notesByPr). Without a note that it's ready, a PR is in progress. Null when they couldn't be loaded. */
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
}

/** Why no agent's word makes a PR ready to look at; null when one marked it ready. */
function unmarked(notes: DashboardInput["notes"], note: ReadyNote | undefined): string | null {
  if (!notes) return "couldn't check if it's marked ready";
  if (!note) return "not marked ready";
  return note.body.notReady ? `not ready: ${note.body.notReady}` : null;
}

/**
 * Each open PR once, with the thread that's doing the work. A thread that coordinates another one on the
 * same PR, or an assistant, only follows it, unless the PR is from its own branch. A snoozed thread isn't
 * listed, but may still be working.
 */
function openPrs({ threads, tasks, live, notes }: Pick<DashboardInput, "threads" | "tasks" | "live" | "notes">): OpenPr[] {
  /** What a thread still has to do for its PR. */
  const unfinished = ({ thread: t }: { thread: Thread }, shown: Thread) => {
    const stopped = live?.open[t.id]?.stopped ?? null;
    const name = t === shown ? "its thread" : t.title;
    if (t.status === "awaiting-approval" || isWorking(t, tasks[t.id])) {
      return { waits: t === shown ? "ready once the thread stops" : `waiting for ${name}${t.snoozedUntil === null ? "" : ", which is snoozed"}` };
    }
    if (t.status === "error") return { cutOff: `${name} failed` };
    return stopped === null ? { waits: `${name} is being checked` } : stopped ? { cutOff: `${name} was stopped` } : {};
  };
  const byPr = new Map<string, { thread: Thread; link: ThreadLink }[]>();
  for (const thread of threads) {
    if (thread.settledAt !== null || !isOrdinary(thread)) continue;
    for (const link of thread.links) {
      const key = isOpenPr(link) && prIdentity(link.ref);
      if (key) byPr.set(key, [...(byPr.get(key) ?? []), { thread, link }]);
    }
  }
  return [...byPr].flatMap(([key, linked]) => {
    const leads = new Set(linked.flatMap(({ thread }) => [thread.parentId, ...(live?.open[thread.id]?.coordinators ?? [])]));
    let workers = linked.filter(({ thread, link }) => !leads.has(thread.id) || (thread.branch && thread.branch === link.pr?.target?.branch));
    if (!workers.length) workers = linked;
    if (workers.some(({ thread }) => !thread.assistant)) workers = workers.filter(({ thread }) => !thread.assistant);
    const shown = workers.filter(({ thread }) => isListed(thread));
    if (!shown.length) return [];
    const { thread } = shown.reduce((a, b) => (recentActivity(b.thread) > recentActivity(a.thread) ? b : a));
    // Each thread keeps its own copy: the newest is what GitHub said last.
    const { link } = linked.reduce((a, b) => (b.link.updatedAt > a.link.updatedAt ? b : a));
    const undone = workers.map((w) => unfinished(w, thread));
    const note = notes?.get(key);
    // A thread that was cut off may never have got to marking it. One that still works comes last: only a marked PR is ready once it stops.
    const blocker = prBlocker(link) ?? undone.find((u) => u.cutOff)?.cutOff ?? unmarked(notes, note) ?? undone.find((u) => u.waits)?.waits ?? null;
    return [{ key, thread, link, note, blocker }];
  });
}

/** The PR `pr` is based on, among `all`: the one whose branch it merges into. */
function baseOf(pr: OpenPr, all: readonly OpenPr[]): OpenPr | undefined {
  const target = pr.link.pr?.target;
  if (!target) return undefined;
  const repo = pr.key.slice(0, pr.key.lastIndexOf("#"));
  return all.find((o) => {
    const own = o.link.pr?.target;
    return o !== pr && own?.branch === target.base && own.repo.toLowerCase() === repo && o.key.startsWith(`${repo}#`);
  });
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
  /** The thread that tells the user what this one found, unless that's no longer so. Two that watch each other report to nobody. */
  const leadOf = (id: string) => {
    const leads = (live?.open[id]?.heardBy ?? []).map((lead) => byId.get(lead));
    return leads.find((lead) => lead && isListed(lead) && !lead.assistantDisabled && !live?.open[lead.id]?.heardBy.includes(id));
  };
  const repos = new Map(projects.map((p) => [p.id, p.githubRepo ?? null]));
  const open = threads.filter(isListed);
  const stopped = new Set(waiting.map((w) => w.thread.id));

  const prs = openPrs({ threads, tasks, live, notes });
  const bases = new Map(prs.map((pr) => [pr, baseOf(pr, prs)]));
  const ready: ReadyItem[] = prs.filter((pr) => !pr.blocker).map((pr) => ({
    kind: "pr",
    id: `pr:${pr.key}`,
    thread: pr.thread,
    since: pr.link.createdAt,
    link: pr.link,
    note: pr.note!,
    holdsUp: prs.filter((other) => bases.get(other) === pr).length,
    ...(bases.get(pr) && { basedOn: bases.get(pr)!.link }),
  }));

  const progress: ProgressItem[] = [];
  for (const thread of open) {
    if (stopped.has(thread.id)) continue;
    const working = isWorking(thread, tasks[thread.id]);
    const own = prs.filter((pr) => pr.thread.id === thread.id);
    const finished = thread.status === "idle" && !working;
    const lead = leadOf(thread.id);
    const unread = finished && thread.attentionAt !== null;
    const asked = finished && !thread.assistant && !!asking?.has(thread.id);
    // Any open PR stands for the thread, including one another thread is doing the work on. An assistant only follows
    // PRs, and its replies are conversation: what came of its work it shares (see Outcomes.tsx).
    const cutOff = live?.open[thread.id]?.stopped ?? null;
    const toRead = finished && !lead && !asked && (thread.assistant ? cutOff : !thread.links.some(isOpenPr)) && (unread || reading === `report:${thread.id}`);
    // Until it's known how it ended, it's in progress, so a failed refresh hides nothing.
    if (toRead && cutOff !== null) {
      ready.push({ kind: "report", id: `report:${thread.id}`, thread, since: recentActivity(thread), unread, stopped: cutOff });
      continue;
    }
    const blocked = own.filter((pr) => pr.blocker);
    const held = blocked.flatMap(({ note }) => (note?.body.notReady ? [note] : []));
    // An assistant is always there, so it's only listed while it's doing something, failed, or has a PR that's
    // on no other row, and that GitHub shows nothing wrong with or it says isn't ready.
    if (thread.assistant && !working && thread.status !== "error" && !held.length && blocked.every(({ link }) => prBlocker(link))) continue;
    if (own.length && !blocked.length) continue;
    const refs = blocked.map(({ link, blocker }) => `${shortRef(link.ref, repos.get(thread.projectId) ?? null)} ${blocker}`).join(", ");
    const [text, tone] = progressText(thread, working, refs, lead, !!cutOff, asked);
    progress.push({ id: `progress:${thread.id}`, thread, text, tone, working, unread, notes: held });
  }
  const place = new Map(projects.map((p, i) => [p.id, i]));
  progress.sort((a, b) => (place.get(a.thread.projectId) ?? projects.length) - (place.get(b.thread.projectId) ?? projects.length) || Number(b.working) - Number(a.working));

  const holdsUp = (r: ReadyItem) => (r.kind === "pr" ? r.holdsUp : 0);
  ready.sort((a, b) => holdsUp(b) - holdsUp(a) || a.since - b.since);
  return { waiting: [...waiting], ready, progress, done: live ? doneItems(threads, live) : [] };
}

function progressText(thread: Thread, working: boolean, prs: string, lead: Thread | undefined, cutOff: boolean, asked: boolean): [string, ProgressItem["tone"]?] {
  if (working) {
    const doing = isSettingUp(thread.status) || thread.status === "running" ? STATUS[thread.status].label : "Working in the background";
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
