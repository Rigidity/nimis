// Updates about the user's world that reach the assistant without being asked: on the GitHub
// repositories of the projects the user picks, the default branch's CI starting to fail (and passing
// again), issues other people open, issues assigned to the user, review requests, and PRs from other
// people. Off by default. Nimis checks GitHub on its own timer, through the same GitHubAsker as linked
// PRs (so it shares the pause when gh is unusable and the care for the rate limit), and delivers what's
// new as a "From Nimis:" note in the assistant's queue, the way thread watches do: batched, at most a
// few times an hour, held during quiet hours or while the user quieted them, then one digest.
//
// An update is information. It grants nothing: the assistant decides whether to tell the user or
// suggest something, with the same tools and settings it always has.

import type { AssistantUpdates, PrCommitScope, Settings, UpdateSources } from "@shared/types";
import { projectSources, projectUpdatesEnabled, PR_COMMIT_SCOPES, UPDATE_INTERVALS } from "@shared/types";
import type { Store } from "./db";
import { activityGroups, type ActivityAnswer, type ActivityItem, type GitHubAsker, type RepoActivity } from "./github";
import { quietNow } from "./quietHours";

export const DEFAULT_ASSISTANT_UPDATES: AssistantUpdates = {
  enabled: false,
  intervalMinutes: 10,
  quietHours: "hold",
  ci: true,
  issues: true,
  assigned: true,
  reviewRequests: true,
  newPrs: true,
  prCommits: "reviewing",
  projects: {},
};

/** At most this many deliveries to the assistant in any hour; each one can start a turn. */
export const MAX_DELIVERIES_PER_HOUR = 4;
/** Routine updates wait this long after the last delivery. A newly failing default branch doesn't. */
export const MIN_GAP_MS = 15 * 60_000;
/** At most this many updates are spelled out in one delivery; the rest are counted. */
export const MAX_LINES = 12;
/** At most this many updates wait at once; older routine ones beyond it are only counted. */
const MAX_PENDING = 100;
/** How many PR heads per repository are remembered, to tell new pushes. */
const MAX_HEADS = 300;
const HOUR_MS = 60 * 60_000;
/** The longest the user (or the assistant) can quiet updates for in one go. */
export const MAX_QUIET_MS = 7 * 24 * HOUR_MS;

const SOURCE_KEYS = ["ci", "issues", "assigned", "reviewRequests", "newPrs"] as const;

function isCommitScope(value: unknown): value is PrCommitScope {
  return PR_COMMIT_SCOPES.some((o) => o.value === value);
}

/** Only the source fields that are valid, from a project's overrides. */
function checkSources(value: object, strict: boolean): Partial<UpdateSources> {
  const sources: Partial<UpdateSources> = {};
  const given = value as Record<string, unknown>;
  for (const key of SOURCE_KEYS) {
    if (given[key] === undefined) continue;
    if (typeof given[key] === "boolean") sources[key] = given[key];
    else if (strict) throw new Error(`"${key}" must be on or off.`);
  }
  if (given.prCommits !== undefined) {
    if (isCommitScope(given.prCommits)) sources.prCommits = given.prCommits;
    else if (strict) throw new Error("Choose when to hear about new commits on pull requests.");
  }
  // Older settings combined openings and commits. Split both defaults and
  // project overrides without filling in fields that were inherited.
  if (given.prs !== undefined) {
    if (given.prs === "new" || isCommitScope(given.prs)) {
      sources.newPrs ??= given.prs !== "off";
      sources.prCommits ??= given.prs === "new" ? "off" : given.prs;
    } else if (strict) throw new Error("Invalid choice for pull requests from others.");
  }
  return sources;
}

/**
 * The updates settings, from what was saved or sent: with `strict`, throws on anything invalid (for
 * saving); otherwise falls back to the defaults field by field (for reading what's stored).
 */
export function checkAssistantUpdates(value: unknown, strict = true): AssistantUpdates {
  const d = DEFAULT_ASSISTANT_UPDATES;
  if (!value || typeof value !== "object") {
    if (strict) throw new Error("The assistant's update settings are missing.");
    return { ...d, projects: {} };
  }
  const v = value as Record<string, unknown>;
  const fail = (message: string) => {
    if (strict) throw new Error(message);
  };
  const out: AssistantUpdates = { ...d, projects: {} };
  if ("assistantId" in v) {
    if (typeof v.assistantId === "string" && v.assistantId.trim()) out.assistantId = v.assistantId;
    else {
      fail("Choose an assistant for GitHub updates.");
      // A malformed saved destination must never become the legacy default.
      out.assistantId = "";
    }
  }
  if (typeof v.enabled === "boolean") out.enabled = v.enabled;
  else fail("Turn the assistant's updates on or off.");
  if (UPDATE_INTERVALS.includes(v.intervalMinutes as (typeof UPDATE_INTERVALS)[number])) out.intervalMinutes = v.intervalMinutes as number;
  else fail(`Check GitHub every ${UPDATE_INTERVALS.join(", ")} minutes.`);
  if (v.quietHours === "hold" || v.quietHours === "deliver") out.quietHours = v.quietHours;
  else fail("Choose whether updates wait for quiet hours to end.");
  const sources = checkSources(v, strict);
  Object.assign(out, sources);
  for (const key of SOURCE_KEYS) if (sources[key] === undefined) fail(`"${key}" must be on or off.`);
  if (sources.prCommits === undefined) fail("Choose when to hear about new commits on pull requests.");
  if (v.projects && typeof v.projects === "object" && !Array.isArray(v.projects)) {
    for (const [id, overrides] of Object.entries(v.projects as Record<string, unknown>)) {
      if (!overrides || typeof overrides !== "object" || Array.isArray(overrides)) {
        fail("A project's GitHub updates must be an object.");
        continue;
      }
      const sources = checkSources(overrides, strict);
      if ("enabled" in overrides) {
        if (typeof overrides.enabled !== "boolean") fail("Turn project updates on or off.");
        out.projects[id] = { ...sources, enabled: overrides.enabled === true };
      } else out.projects[id] = sources;
    }
  } else fail("The watched projects must be a list by project.");
  return out;
}

export function updatesActive(updates: AssistantUpdates): boolean {
  return Object.keys(updates.projects).some(id => projectUpdatesEnabled(updates, id));
}

const COMMIT_ORDER = PR_COMMIT_SCOPES.map(option => option.value);

/** A repository two watched projects share is watched for everything either is. */
export function mergeSources(a: UpdateSources, b: UpdateSources): UpdateSources {
  return {
    ci: a.ci || b.ci,
    issues: a.issues || b.issues,
    assigned: a.assigned || b.assigned,
    reviewRequests: a.reviewRequests || b.reviewRequests,
    newPrs: a.newPrs || b.newPrs,
    prCommits: COMMIT_ORDER[Math.max(COMMIT_ORDER.indexOf(a.prCommits), COMMIT_ORDER.indexOf(b.prCommits))],
  };
}

function sourceEnabled(kind: string, sources: UpdateSources): boolean {
  switch (kind) {
    case "ci": return sources.ci;
    case "issue": return sources.issues;
    case "assigned": return sources.assigned;
    case "review": return sources.reviewRequests;
    case "push": return sources.prCommits !== "off";
    case "pr": return sources.newPrs;
    default: return false;
  }
}

// What's new

/** What's remembered about one repository between looks. A field is absent while its source is off. */
export interface RepoMemory {
  /** The last settled CI outcome on the default branch that was told (or seen first). */
  ci?: { outcome: "failing" | "passing" | null; oid: string | null };
  /** Issues opened after this (ms since the epoch) are new. */
  issuesSince?: number;
  /** PRs opened after this are new. */
  prsSince?: number;
  /** The open issues assigned to the user, as last seen. */
  assigned?: number[];
  /** The open PRs the user is asked to review, as last seen. */
  reviewRequests?: number[];
  /** PR heads, by number, as last seen, for the PRs whose pushes are told. */
  heads?: Record<string, string>;
}

/** One update waiting for the assistant. */
export interface UpdateItem {
  /** A request held through snooze waits for confirmation before delivery. */
  recheck?: boolean;
  /** Identifies what it's about, so a later update on the same thing replaces it. */
  key: string;
  line: string;
  /** Whether it brings the delivery forward (the default branch starting to fail). */
  urgent: boolean;
  repo: string;
}

export function updateRef(item: UpdateItem): string | undefined {
  const number = /^(?:review|push|pr|assigned|issue)#(\d+):/.exec(item.key)?.[1];
  return number ? item.repo.toLowerCase() + "#" + number : undefined;
}

function quote(text: string, max = 120): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return JSON.stringify(flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat);
}

/** How many issue or PR numbers a search's memory keeps, at most. */
const MAX_REMEMBERED = 500;

/**
 * What a search's memory becomes: what it found, and while it found only part, what was known too
 * (newest found first), so older ones that slip in and out of the part returned aren't told again.
 */
function keep(found: number[], known: number[] | undefined, truncated: boolean | undefined): number[] {
  if (!truncated || !known) return found;
  return [...new Set([...found, ...known])].slice(0, MAX_REMEMBERED);
}

/**
 * Where a first look starts counting new ones from: the newest opened so far, by GitHub's clock (so
 * this Mac's clock being off doesn't matter), or now with none.
 */
const newest = (items: ActivityItem[], now: number) => (items.length ? Math.max(...items.map((i) => i.createdAt)) : now);

const short = (oid: string | null | undefined) => (oid ? oid.slice(0, 7) : "?");
const by = (item: ActivityItem) => (item.author ? ` by @${item.author}` : "");
const link = (item: ActivityItem) => (item.url ? ` ${item.url}` : "");
const same = (a: string | null, b: string | null) => !!a && !!b && a.toLowerCase() === b.toLowerCase();

function ciOutcome(main: RepoActivity["main"]): "failing" | "passing" | null {
  if (!main || main.running > 0) return null;
  return main.checks === "failing" ? "failing" : main.checks === "passing" ? "passing" : null;
}

/**
 * What's new in one repository since `memory`, and what to remember for next time. Each source's first
 * look only takes note (nimis can't tell what the user already knows), so turning a source or project
 * on tells nothing about what was there already. PRs linked to Nimis threads are left to thread watches.
 * `reviewRequests` and `assigned` are the searches' results for this repository, null if they failed
 * (or didn't include it); `truncated` says a search found more than it returned, so what's missing
 * from it may still be there.
 */
export function observeRepo(
  repo: string,
  before: RepoMemory | undefined,
  activity: RepoActivity,
  searches: { reviewRequests: ActivityItem[] | null; assigned: ActivityItem[] | null; truncated?: { reviewRequests: boolean; assigned: boolean } },
  sources: UpdateSources,
  viewer: string,
  linked: ReadonlySet<string>,
  now: number,
  waiting: ReadonlySet<string> = new Set(),
): { memory: RepoMemory; items: UpdateItem[] } {
  const memory: RepoMemory = { ...before };
  const items: UpdateItem[] = [];
  const tell = (key: string, line: string, urgent = false) => items.push({ key: `${key}:${repo.toLowerCase()}`, line: `GitHub ${repo}: ${line}`, urgent, repo });
  const isLinked = (n: number) => linked.has(`${repo.toLowerCase()}#${n}`);
  const fromOthers = (item: ActivityItem) => !same(item.author, viewer);

  // The default branch's CI: told when it starts to fail, and when it passes again.
  if (!sources.ci) delete memory.ci;
  else {
    const main = activity.main;
    const outcome = ciOutcome(main);
    const refreshCI = waiting.has("ci:" + repo.toLowerCase());
    if (!memory.ci) memory.ci = { outcome, oid: main?.oid ?? null };
    if (outcome && (outcome !== memory.ci.outcome || refreshCI)) {
      if (outcome === "failing") {
        const names = main!.failed.map((c) => quote(c.name, 60));
        const shown = names.slice(0, 5).join(", ") + (names.length > 5 ? `, and ${names.length - 5} more` : "");
        tell("ci", `CI on ${quote(main!.branch, 80)} is failing at ${short(main!.oid)}${names.length ? ` (${names.length} failed: ${shown})` : ""}.`, true);
      } else if (memory.ci.outcome === "failing" || refreshCI) tell("ci", `CI on ${quote(main!.branch, 80)} passes again at ${short(main!.oid)}.`);
      memory.ci = { outcome, oid: main!.oid };
    }
  }

  // Issues assigned to the user (an issue someone opens and assigns to them is told once, as assigned).
  const newlyAssigned = new Set<number>();
  if (!sources.assigned) delete memory.assigned;
  else if (searches.assigned) {
    const current = searches.assigned.map((i) => i.number);
    if (memory.assigned) {
      const known = new Set(memory.assigned);
      for (const issue of searches.assigned) {
        // One the user opened is theirs already (they likely assigned it to themselves).
        if (known.has(issue.number) || !fromOthers(issue)) continue;
        newlyAssigned.add(issue.number);
        tell(`assigned#${issue.number}`, `issue #${issue.number} ${quote(issue.title)}${by(issue)} is assigned to you.${link(issue)}`);
      }
    }
    memory.assigned = keep(current, memory.assigned, searches.truncated?.assigned);
  }

  // Issues other people open.
  if (!sources.issues) delete memory.issuesSince;
  else if (memory.issuesSince === undefined) memory.issuesSince = newest(activity.issues, now);
  else {
    let since = memory.issuesSince;
    for (const issue of activity.issues) {
      if (issue.createdAt <= memory.issuesSince) continue;
      since = Math.max(since, issue.createdAt);
      if (fromOthers(issue) && !newlyAssigned.has(issue.number)) tell(`issue#${issue.number}`, `new issue #${issue.number} ${quote(issue.title)}${by(issue)}.${link(issue)}`);
    }
    memory.issuesSince = since;
  }

  // PRs the user is asked to review (wanted for their pushes too, at the "reviewing" level). Linked
  // PRs are remembered like the rest, only not told, so settling their thread doesn't make them new.
  const level = sources.prCommits;
  const requested = searches.reviewRequests;
  const newlyRequested = new Set<number>();
  if (!sources.reviewRequests) delete memory.reviewRequests;
  else if (requested) {
    if (memory.reviewRequests) {
      const known = new Set(memory.reviewRequests);
      for (const pr of requested) {
        if (known.has(pr.number)) continue;
        newlyRequested.add(pr.number);
        if (isLinked(pr.number)) continue;
        tell(`review#${pr.number}`, `you're asked to review PR #${pr.number} ${quote(pr.title)}${by(pr)}${pr.draft ? " (draft)" : ""}.${link(pr)}`);
      }
    }
    memory.reviewRequests = keep(requested.map((pr) => pr.number), memory.reviewRequests, searches.truncated?.reviewRequests);
  }

  // PRs other people open.
  const newPrs = new Set<number>();
  if (!sources.newPrs) delete memory.prsSince;
  else if (memory.prsSince === undefined) memory.prsSince = newest(activity.newPrs, now);
  else {
    let since = memory.prsSince;
    for (const pr of activity.newPrs) {
      if (pr.createdAt <= memory.prsSince) continue;
      since = Math.max(since, pr.createdAt);
      if (!fromOthers(pr) || isLinked(pr.number)) continue;
      newPrs.add(pr.number);
      if (!newlyRequested.has(pr.number)) tell(`pr#${pr.number}`, `new PR #${pr.number} ${quote(pr.title)}${by(pr)}${pr.draft ? " (draft)" : ""}.${link(pr)}`);
    }
    memory.prsSince = since;
  }

  // New commits on PRs from others: the ones the user reviews, or any.
  if (level === "off") delete memory.heads;
  else {
    const scope = level === "all" ? activity.prs.filter(fromOthers) : requested;
    if (scope) {
      // At "reviewing", only the PRs still awaiting the user's review are remembered, so one asked
      // again later starts from where it is then. At "all", what's out of the recent list is kept.
      const heads: Record<string, string> = level === "all" ? { ...memory.heads } : {};
      for (const pr of scope) {
        if (!pr.head) continue;
        const was = memory.heads?.[pr.number];
        const pending = waiting.has("push#" + pr.number + ":" + repo.toLowerCase());
        if ((pending || (was && was !== pr.head)) && !newlyRequested.has(pr.number) && !newPrs.has(pr.number) && !isLinked(pr.number)) {
          tell(`push#${pr.number}`, `new commits on PR #${pr.number} ${quote(pr.title)}${by(pr)}, now at ${short(pr.head)}.${link(pr)}`);
        }
        delete heads[pr.number];
        heads[pr.number] = pr.head;
      }
      const keys = Object.keys(heads);
      for (const key of keys.slice(0, Math.max(0, keys.length - MAX_HEADS))) delete heads[key];
      memory.heads = heads;
    } else memory.heads ??= {};
  }
  return { memory, items };
}

// Waiting to be delivered

export interface Outbox {
  items: UpdateItem[];
  /** Updates dropped because too many waited. */
  dropped: number;
  /** When the recent deliveries were made, oldest first (only the last hour's are kept). */
  sent: number[];
}

export const EMPTY_OUTBOX: Outbox = { items: [], dropped: 0, sent: [] };

/**
 * The outbox with `items` added: one about the same thing as a waiting one replaces it, and a default
 * branch passing again cancels its failure that was never delivered.
 */
export function addToOutbox(outbox: Outbox, items: UpdateItem[]): Outbox {
  let waiting = [...outbox.items];
  let dropped = outbox.dropped;
  for (const item of items) {
    const previous = waiting.find((w) => w.key === item.key);
    waiting = waiting.filter((w) => w.key !== item.key);
    if (previous?.urgent && item.key.startsWith("ci:") && !item.urgent) continue;
    waiting.push(item);
  }
  while (waiting.length > MAX_PENDING) {
    const i = waiting.findIndex((w) => !w.urgent);
    waiting.splice(i >= 0 ? i : 0, 1);
    dropped++;
  }
  return { ...outbox, items: waiting, dropped };
}

/** When the waiting updates may be delivered (now or later), or null if none wait. Quiet times are the caller's. */
export function deliveryDue(outbox: Outbox, now: number): number | null {
  if (!outbox.items.length) return null;
  const recent = outbox.sent.filter((t) => t > now - HOUR_MS);
  const urgent = outbox.items.some((i) => i.urgent);
  let at = urgent || !recent.length ? now : recent[recent.length - 1] + MIN_GAP_MS;
  if (recent.length >= MAX_DELIVERIES_PER_HOUR) at = Math.max(at, recent[recent.length - MAX_DELIVERIES_PER_HOUR] + HOUR_MS);
  return Math.max(at, now);
}

/** The note's lines for the waiting updates: urgent ones first, the rest counted past MAX_LINES. */
export function deliveryLines(outbox: Outbox): string[] {
  return deliveryItems(outbox).map(item => item.line);
}

function deliveryItems(outbox: Outbox): UpdateItem[] {
  const ordered = [...outbox.items.filter((i) => i.urgent), ...outbox.items.filter((i) => !i.urgent)];
  const lines = ordered.slice(0, MAX_LINES);
  const rest = ordered.slice(MAX_LINES);
  const more = rest.length + outbox.dropped;
  if (more) {
    const counts = new Map<string, number>();
    for (const item of rest) counts.set(item.repo, (counts.get(item.repo) ?? 0) + 1);
    const where = [...counts].map(([repo, n]) => `${repo}: ${n}`).join(", ");
    lines.push({ key: "summary", repo: "", urgent: false, line: `GitHub: ${more} more update${more === 1 ? "" : "s"} not listed${where ? ` (${where})` : ""}.` });
  }
  return lines;
}

// Checking and delivering

/** What the updater needs from the backend. */
export interface UpdatesHost {
  now(): number;
  settings(): Settings;
  /** The assistant's thread id, or null with no assistant (nothing is checked then). */
  assistant(): string | null;
  paused?(): boolean;
  snoozedRefs?(): Set<string>;
  /** The GitHub repositories ("owner/repo") of these projects, by project id; a project without one is left out. */
  repos(projectIds: string[]): Promise<Map<string, string>>;
  /** The PRs linked to unsettled threads, as lowercase "owner/repo#n": thread watches tell about those. */
  linkedPrs(): Set<string>;
  /** Puts the lines in the assistant's queue as one note; throws if it can't now. */
  deliver(assistantId: string, items: UpdateItem[]): void;
}

const MEMORY_KEY = "assistantUpdatesMemory";
const OUTBOX_KEY = "assistantUpdatesOutbox";
/** How long after launch the first check waits, so it doesn't add to everything else at startup. */
const FIRST_CHECK_MS = 60_000;
/** How soon after the updates are turned on (or changed) the next check happens. */
const SOON_MS = 5_000;
/** How often waiting updates are reconsidered (quiet times end by the wall clock). */
const RECHECK_MS = 60_000;

/** Whether updates are being held for a digest now. */
export function updatesQuiet(settings: Pick<Settings, "assistantUpdates" | "assistantUpdatesQuietUntil" | "phoneQuietHours">, now: number): boolean {
  if (settings.assistantUpdatesQuietUntil !== null && now < settings.assistantUpdatesQuietUntil) return true;
  return settings.assistantUpdates.quietHours === "hold" && quietNow(settings.phoneQuietHours, now);
}

/**
 * Checks the watched repositories on a timer and delivers what's new to the assistant. Nothing is
 * asked of GitHub while the updates are off, there's no assistant, no project is watched, gh can't be
 * used, or little of the rate limit is left.
 */
export class AssistantUpdater {
  private memory: Record<string, RepoMemory>;
  private outbox: Outbox;
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private checking: Promise<void> | null = null;
  private wakeRevision = 0;
  /** Set when a check was asked for soon while one ran, so the one running doesn't push it back a whole interval. */
  private checkSoon = false;
  private stopped = false;
  /** Whether the last delivery failed, so failures in a row are logged once. */
  private deliveryFailing = false;
  /** Whether a search failed at the last look, so failures in a row are logged once. */
  private searchFailing = false;

  constructor(
    private store: Store,
    private asker: GitHubAsker,
    private host: UpdatesHost,
    /** Overrides the interval from the settings; 0 turns the timers off (tests call check() and flush()). */
    private intervalMs?: number,
  ) {
    this.memory = store.getValue<Record<string, RepoMemory>>(MEMORY_KEY) ?? {};
    this.outbox = { ...EMPTY_OUTBOX, ...store.getValue<Outbox>(OUTBOX_KEY) };
  }

  /** Starts the timers, the first check a minute from now. */
  start(): void {
    this.schedulePoll(FIRST_CHECK_MS);
    this.scheduleFlush();
  }

  private repoOf = new Map<string, string>();

  private watchedRepos(updates: AssistantUpdates) {
    const repoOf = this.repoOf;
    const byRepo = new Map<string, { repo: string; sources: UpdateSources }>();
    for (const id of Object.keys(updates.projects)) {
      if (!projectUpdatesEnabled(updates, id)) continue;
      const repo = repoOf.get(id);
      if (!repo) continue;
      const key = repo.toLowerCase();
      const sources = projectSources(updates, id);
      const known = byRepo.get(key);
      byRepo.set(key, { repo: known?.repo ?? repo, sources: known ? mergeSources(known.sources, sources) : sources });
    }
    return byRepo;
  }

  // A disable followed by an enable can happen between polls or while offline.
  // Forget only sources no longer requested by any project sharing the repo.
  private prune(updates: AssistantUpdates): void {
    const watched = this.watchedRepos(updates);
    for (const [repo, memory] of Object.entries(this.memory)) {
      const sources = watched.get(repo)?.sources;
      if (!sources) {
        delete this.memory[repo];
        continue;
      }
      if (!sources.ci) delete memory.ci;
      if (!sources.issues) delete memory.issuesSince;
      if (!sources.assigned) delete memory.assigned;
      if (!sources.reviewRequests) delete memory.reviewRequests;
      if (!sources.newPrs) delete memory.prsSince;
      if (sources.prCommits === "off") delete memory.heads;
    }
    this.outbox.items = this.outbox.items.filter(item => {
      const sources = watched.get(item.repo.toLowerCase())?.sources;
      if (!sources) return false;
      return sourceEnabled(item.key.split(/[:#]/, 1)[0], sources);
    });
    if (!this.outbox.items.length) this.outbox.dropped = 0;
    this.saveMemory();
    this.saveOutbox();
  }

  /**
   * After the settings changed. With `watching` (what's watched, or whether the updates are on,
   * changed): forgets everything when they're off, else checks soon. Either way, delivers what's
   * waiting if it may go now (a quiet time ended, say).
   */
  reconfigure(watching: boolean, repos?: Map<string, string>): void {
    if (watching) {
      // An in-flight answer reflects the old source selection. Keep pending
      // updates held until a poll verifies them against the new selection.
      this.wakeRevision++;
      for (const item of this.outbox.items) item.recheck = true;
      if (repos) this.repoOf = repos;
      // Assistant lifecycle changes can precede the first repository lookup
      // after restart. An unknown watch list cannot invalidate saved updates.
      if (repos || this.repoOf.size) this.prune(this.host.settings().assistantUpdates);
      if (this.checking) this.checkSoon = true;
      this.schedulePoll(SOON_MS);
    }
    this.flush();
  }

  /** How many updates are waiting. */
  get waiting(): number {
    return this.outbox.items.length;
  }

  stop(): void {
    this.stopped = true;
    if (this.pollTimer) clearTimeout(this.pollTimer);
    if (this.flushTimer) clearTimeout(this.flushTimer);
  }

  /** One look at GitHub; checks never overlap. Never rejects. */
  check(): Promise<void> {
    this.checking ??= this.checkNow()
      .catch((err) => console.warn(`[nimis] Couldn't check GitHub for the assistant's updates: ${err instanceof Error ? err.message : String(err)}`))
      .finally(() => {
        this.checking = null;
      });
    return this.checking;
  }

  private async checkNow(): Promise<void> {
    const revision = this.wakeRevision;
    const settings = this.host.settings();
    const updates = settings.assistantUpdates;
    const projectIds = Object.keys(updates.projects).filter(id => projectUpdatesEnabled(updates, id));
    if (this.stopped || !projectIds.length || !this.host.assistant() || this.asker.unavailable || this.asker.lowOnQuota) return;
    const repoOf = await this.host.repos(projectIds);
    if (revision !== this.wakeRevision || this.stopped) return;
    this.repoOf = repoOf;
    const byRepo = this.watchedRepos(updates);
    const observations: { watched: { repo: string; sources: UpdateSources }[]; answer: ActivityAnswer | null }[] = [];
    for (const group of activityGroups([...byRepo.values()].map((r) => r.repo))) {
      const watched = group.map((repo) => byRepo.get(repo.toLowerCase())!);
      const reviewRequests = watched.some((w) => w.sources.reviewRequests || w.sources.prCommits === "reviewing");
      const assigned = watched.some((w) => w.sources.assigned);
      const answer: ActivityAnswer | null = await this.asker.askActivity({ repos: group, reviewRequests, assigned });
      if (this.stopped || revision !== this.wakeRevision) return;
      if (answer) {
        const failed = (reviewRequests && !answer.reviewRequests) || (assigned && !answer.assigned);
        if (failed && !this.searchFailing) console.warn("[nimis] GitHub's search for review requests or assigned issues failed; the assistant's updates leave those out until it works.");
        this.searchFailing = failed;
      }
      observations.push({ watched, answer });
    }
    if (revision !== this.wakeRevision) return;
    // A flush can drain the queue while GitHub replies. Snapshot pending
    // keys only after the last await, so a delivered report stays delivered.
    const linked = this.host.linkedPrs();
    const items: UpdateItem[] = [];
    const memory: Record<string, RepoMemory> = {};
    const confirmed = new Set<string>();
    const waiting = new Set(this.outbox.items.map(item => item.key));
    const completeRequests = new Set<string>();
    for (const { watched, answer } of observations) {
      for (const { repo, sources } of watched) {
        const key = repo.toLowerCase();
        const activity = answer?.repos[key];
        // Couldn't look: remember what was known, and tell nothing.
        if (!answer || !activity || !answer.viewer) {
          if (this.memory[key]) memory[key] = this.memory[key];
          continue;
        }
        const mine = (list: ActivityItem[] | null) => list?.filter((i) => i.repo.toLowerCase() === key) ?? null;
        for (const item of this.outbox.items) {
          if (item.repo.toLowerCase() === key && /^(issue|pr)#/.test(item.key)) confirmed.add(item.key);
        }
        const searches = { reviewRequests: mine(answer.reviewRequests), assigned: mine(answer.assigned), truncated: answer.truncated };
        for (const pr of searches.reviewRequests ?? []) confirmed.add("review#" + pr.number + ":" + key);
        for (const issue of searches.assigned ?? []) confirmed.add("assigned#" + issue.number + ":" + key);
        if (searches.reviewRequests && !searches.truncated?.reviewRequests) completeRequests.add(key);
        for (const pr of (sources.prCommits === "all" ? activity.prs : searches.reviewRequests) ?? []) {
          if (pr.head) confirmed.add("push#" + pr.number + ":" + key);
        }
        if (ciOutcome(activity.main)) confirmed.add("ci:" + key);
        // Rebuild held CI and push lines from the current outcome and head.
        const seen = observeRepo(repo, this.memory[key], activity, searches, sources, answer.viewer, linked, this.host.now(), waiting);
        memory[key] = seen.memory;
        items.push(...seen.items);
      }
    }
    // Repositories no longer watched are forgotten, so watching one again starts afresh.
    if (JSON.stringify(memory) !== JSON.stringify(this.memory)) {
      this.memory = memory;
      this.saveMemory();
    }
    // Complete searches replace the corresponding membership in memory.
    // Missing/truncated searches preserve it. Drop withdrawn requests before
    // any quiet-hours or snooze backlog can start a paid assistant turn.
    const pending = this.outbox.items.filter(item => {
      const repo = item.repo.toLowerCase();
      const sources = byRepo.get(repo)?.sources;
      if (!sources) return false;
      const [kind, number] = item.key.split(":")[0].split("#");
      if (!sourceEnabled(kind, sources)) return false;
      const seen = memory[repo];
      if (kind === "ci" || kind === "issue") return true;
      if (kind === "assigned") return seen?.assigned?.includes(Number(number)) ?? true;
      if (linked.has(repo + "#" + number)) return false;
      if (kind === "review") return seen?.reviewRequests?.includes(Number(number)) ?? true;
      if (kind === "push" && sources.prCommits === "reviewing") return !completeRequests.has(repo) || confirmed.has("review#" + number + ":" + repo);
      return true;
    });
    const verified = pending.some(item => item.recheck && confirmed.has(item.key));
    if (verified) for (const item of pending) if (confirmed.has(item.key)) delete item.recheck;
    if (verified || items.length || pending.length !== this.outbox.items.length) {
      this.outbox = addToOutbox({ ...this.outbox, items: pending }, items);
      this.saveOutbox();
    }
    this.flush();
  }

  /** Older busy assistants kept these reports in the thread queue. Return
   * mutable requests to the outbox so they undergo the same live checks. */
  restoreRequest(line: string): boolean {
    const match = /^GitHub ([\w.-]+\/[\w.-]+): (?:(you're asked to review PR|issue|new commits on PR|new PR|new issue) #(\d+) |CI on )/.exec(line);
    if (!match) return false;
    const [, repo, label, number] = match;
    const kinds: Record<string, string> = {
      "you're asked to review PR": "review", issue: "assigned", "new commits on PR": "push",
      "new PR": "pr", "new issue": "issue",
    };
    const source = label ? kinds[label] + "#" + number : "ci";
    const key = source + ":" + repo.toLowerCase();
    const urgent = source === "ci" && line.includes(" is failing at ");
    return this.restoreItem({ key, line, repo, urgent });
  }

  restoreItem(item: UpdateItem): boolean {
    if (!item.repo) return false;
    if (!this.outbox.items.some(other => other.key === item.key)) {
      this.wakeRevision++;
      this.outbox = addToOutbox(this.outbox, [{ ...item, recheck: true }]);
      this.saveOutbox();
    }
    return true;
  }

  /** A request, CI failure or push can be superseded while its recipient sleeps. */
  requireFreshUpdates(refs?: Set<string>): boolean {
    const mutable = this.outbox.items.filter(item => {
      if (item.key.startsWith("ci:")) return !refs;
      const number = /^(?:review|assigned|push)#(\d+):/.exec(item.key)?.[1];
      return number && (!refs || refs.has(item.repo.toLowerCase() + "#" + number));
    });
    if (!mutable.length) return false;
    for (const item of mutable) item.recheck = true;
    this.saveOutbox();
    this.wakeRevision++;
    return true;
  }

  wake(): void {
    if (this.stopped) return;
    if (this.outbox.items.some(item => item.recheck)) {
      if (this.checking) void this.checking.then(() => this.check());
      else void this.check();
    }
    this.flush();
  }

  /** Delivers the waiting updates if they're due and not held; else sets a timer to look again. */
  flush(): void {
    if (this.stopped) return;
    if (this.outbox.items.length && !this.host.paused?.()) {
      const asleep = this.host.snoozedRefs?.();
      const held = this.outbox.items.filter(item => {
        if (item.recheck) return true;
        const ref = updateRef(item);
        return ref && asleep?.has(ref);
      });
      const ready = { ...this.outbox, items: this.outbox.items.filter(item => !held.includes(item)) };
      if (!this.deliverable(ready)) return this.scheduleFlush();
      const now = this.host.now();
      try {
        const items = deliveryItems(ready);
        this.host.deliver(this.host.assistant()!, items);
        this.outbox = { items: held, dropped: 0, sent: [...this.outbox.sent.filter((t) => t > now - HOUR_MS), now] };
        this.saveOutbox();
        this.deliveryFailing = false;
      } catch (err) {
        if (!this.deliveryFailing) console.warn(`[nimis] Couldn't give the assistant its updates; trying again every minute: ${err instanceof Error ? err.message : String(err)}`);
        this.deliveryFailing = true;
      }
    }
    this.scheduleFlush();
  }

  /** Whether the waiting updates may go to the assistant now. */
  private deliverable(ready: Outbox): boolean {
    const now = this.host.now();
    const due = deliveryDue(ready, now);
    const settings = this.host.settings();
    return due !== null && due <= now && !!this.host.assistant() && updatesActive(settings.assistantUpdates) && !updatesQuiet(settings, now);
  }

  private saveMemory(): void {
    this.store.setSetting(MEMORY_KEY, this.memory);
  }

  private saveOutbox(): void {
    this.store.setSetting(OUTBOX_KEY, this.outbox);
  }

  /**
   * Looks at the waiting updates again when they come due, or in a minute while they're held (quiet
   * times end by the wall clock) or couldn't be delivered.
   */
  private scheduleFlush(): void {
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = null;
    if (this.stopped || this.intervalMs === 0) return;
    const now = this.host.now();
    const due = deliveryDue(this.outbox, now);
    if (due === null) return;
    const delay = due > now ? Math.min(due - now, RECHECK_MS) : RECHECK_MS;
    this.flushTimer = setTimeout(() => this.flush(), delay);
    this.flushTimer.unref?.();
  }

  private schedulePoll(delay: number): void {
    if (this.pollTimer) clearTimeout(this.pollTimer);
    this.pollTimer = null;
    if (this.stopped || this.intervalMs === 0 || !updatesActive(this.host.settings().assistantUpdates)) return;
    this.pollTimer = setTimeout(() => {
      this.pollTimer = null;
      void this.check().finally(() => {
        if (this.stopped) return;
        const soon = this.checkSoon;
        this.checkSoon = false;
        this.schedulePoll(soon ? SOON_MS : (this.intervalMs ?? this.host.settings().assistantUpdates.intervalMinutes * 60_000));
      });
    }, Math.min(delay, this.intervalMs ?? delay));
    this.pollTimer.unref?.();
  }
}
