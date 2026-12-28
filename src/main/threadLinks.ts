import { randomUUID } from "node:crypto";
import { GITHUB_URL_TARGET } from "@shared/links";
import { isOrdinary } from "@shared/privacy";
import { isOpenPr } from "@shared/readyMerges";
import { type BackendEvent, type ExplicitLink, type LinkRole, type LinkSource, NO_PROJECT, type Settings, type Thread, type ThreadEvent, type ThreadLink } from "@shared/types";
import { publicLink, type Store } from "./db";
import { errorMessage } from "./errorMessage";
import { listRemotes } from "./git";
import { type GitHubAsker, isIssueNumber } from "./github";
import {
  type Detection,
  DONE_STATES,
  type FoundLink,
  githubLink,
  type LinkContext,
  type LinkRecord,
  linksInToolCall,
  mayLink,
  mergeLink,
  mustLinkTarget,
  normalizeJiraSite,
  OPEN_STATES,
  parseGitHubRef,
  parseLinkTarget,
  pickGitHubRepo,
  type ToolCall,
} from "./links";
import type { PrConflicts } from "./prConflicts";
import type { PrFollowUps } from "./prFollowUps";
import type { AgentRecord } from "./runner";
import type { WatchDelivery } from "./watchDelivery";

/** What threads' links need from the rest of the backend. */
export interface ThreadLinksHost {
  /** The thread, withheld ones included. Throws if there's none. */
  thread(id: string): Thread;
  settings(): Settings;
  /** Keeps a check under way from overwriting what just changed: a thread, or one link ("threadId lowercase-ref"). */
  linkChanged(key: string): void;
  /** The thread's issues and PRs (lowercase refs) GitHub hasn't answered about since it was reopened. */
  unchecked(threadId: string): ReadonlySet<string> | undefined;
  /** Forgets the news about the link its thread wasn't told yet. */
  clearUntold(linkId: string): void;
  forgetReadyOwner(linkId: string): void;
  /** Asks GitHub about the thread's links now. */
  refreshLinks(threadId: string): Promise<void>;
  /** The thread took on new work, which it may be about now. */
  scopeChanged(id: string): void;
  /** A link was saved as GitHub, the user or an agent has it now. */
  sawLink(link: ThreadLink): void;
  /** The thread now implements a PR that it didn't before. */
  tookOn(link: ThreadLink): void;
  /** A PR the thread implements was seen being merged or closed. */
  prDone(id: string): void;
  appendEvent(id: string, event: ThreadEvent): void;
  emit(event: BackendEvent): void;
  /** Tells the windows the thread changed. */
  emitThread(id: string): void;
}

/** The issues, PRs and tickets linked to threads: by hand, by agents and by detection, which reads their projects' GitHub repositories. */
export class ThreadLinks {
  /** Each project's GitHub repository (the one gh uses, see pickGitHubRepo, or null), by project path, once looked up. */
  private githubRepos = new Map<string, { repo: string | null; sequence: number }>();
  private repoLookupSequence = 0;
  private githubRepoLookups = new Map<string, Promise<string | null>>();
  /** Tool calls that may show a link once their result arrives (see mayLink), by thread and tool-use id. */
  private linkCalls = new Map<string, Map<string, ToolCall>>();

  constructor(
    private store: Pick<Store, "fillJiraUrls" | "findLink" | "getLink" | "getProject" | "getThread" | "hasThread" | "inheritConflictHold" | "isLocalOnly" | "saveLink" | "setSetting">,
    private github: Pick<GitHubAsker, "ask">,
    private conflicts: Pick<PrConflicts, "dropCheck" | "forgetConflict">,
    private followUps: Pick<PrFollowUps, "get" | "removePrRoute">,
    private delivery: Pick<WatchDelivery, "tellWatchers">,
    private host: ThreadLinksHost,
  ) {}

  /** The project folder's GitHub repository as last looked up; null if it has none or wasn't yet. */
  knownRepo(path: string): string | null {
    return this.githubRepos.get(path)?.repo ?? null;
  }

  /** The thread's session ended, and its tool calls with it. */
  forgetCalls(threadId: string): void {
    this.linkCalls.delete(threadId);
  }

  /**
   * Links an issue, PR or ticket to a thread by hand (see NimisApi.addLink). `source` is "agent" when
   * a thread's agent asks through nimis's tools.
   */
  async addLink(threadId: string, target: string, role?: LinkRole, source: Exclude<LinkSource, "auto"> = "user", caller?: string): Promise<ThreadLink> {
    const thread = this.host.thread(threadId);
    if (thread.projectId === NO_PROJECT) throw new Error("Links require a project.");
    // Links are shared with other threads, so private threads have none.
    if (!isOrdinary(thread)) throw new Error("Thread unavailable.");
    const ctx = await this.linkContext(thread.projectId);
    let found = mustLinkTarget(target, ctx);
    // A number alone can name a PR. Keep the issue fallback for refresh to correct if offline.
    if (found.kind === "github-issue" && !GITHUB_URL_TARGET.test(target.trim())) {
      const ref = parseGitHubRef(found.ref);
      const project = this.store.getProject(thread.projectId);
      if (project && ref && isIssueNumber(ref.number)) {
        const answer = await this.github.ask(ref.repo, project.path, [ref.number], []);
        if (answer?.items[ref.number]?.kind === "github-pr") {
          // Keep the parsed key for mergeLink and findLink, even for a padded number like #012.
          found = { ...githubLink(ref.repo, "github-pr", ref.number), ref: found.ref };
        }
      }
    }
    if (found.kind === "jira" && found.url) this.learnJiraSite(normalizeJiraSite(found.url));
    const previous = this.store.findLink(threadId, found.ref);
    const link = this.saveLinks(threadId, [{ ...found, role }], source)[0];
    if (!link) throw new Error("Unknown thread.");
    if (source === "agent") this.confirmAgentLink(link.id, link.role, caller === threadId, previous);
    return link;
  }

  // Another agent cannot grant or revoke authority to spend a turn by
  // repeating a live implementing link. A restored or changed link is new.
  private confirmAgentLink(id: string, role: LinkRole, self: boolean, previous?: LinkRecord) {
    const same = previous && !previous.dismissed && previous.role === role;
    if (!self && same && previous.source !== "user") return;
    this.store.setSetting("ownLink:" + id, role === "implementing" && (self || !!same));
  }

  /** The links create_thread was given, parsed; throws on the first target that isn't one. */
  async parseExplicitLinks(projectId: string, links: ExplicitLink[]): Promise<FoundLink[]> {
    const ctx = await this.linkContext(projectId);
    return links.map(({ target, role }) => {
      const found = mustLinkTarget(target, ctx);
      // As addLink does. A "#12" that's a PR stays an issue until the next look at GitHub.
      if (found.kind === "jira" && found.url) this.learnJiraSite(normalizeJiraSite(found.url));
      return { ...found, role };
    });
  }

  /** Removes a link from a thread. It's kept, dismissed, so detection doesn't link it again. */
  removeLink(threadId: string, linkId: string, source: Exclude<LinkSource, "auto"> = "user"): void {
    const link = this.mustLink(threadId, linkId);
    if (link.dismissed) return;
    this.host.linkChanged(threadId);
    this.conflicts.dropCheck();
    if (this.followUps.get(threadId)?.linkId === linkId) this.followUps.removePrRoute(threadId);
    this.store.saveLink({ ...link, reviewHead: undefined, dismissed: true, source, updatedAt: Date.now() });
    // Added back, it starts afresh (see mergeLink).
    this.host.clearUntold(linkId);
    this.host.forgetReadyOwner(linkId);
    this.conflicts.forgetConflict(linkId);
    this.host.emitThread(threadId);
    if (isOpenPr(link)) this.host.emit({ type: "dashboard-changed" });
  }

  /** User opt-in per link. Pin the reviewing role against later automatic detection. */
  async setAutoReview(threadId: string, linkId: string, on: boolean): Promise<void> {
    const link = this.mustLink(threadId, linkId);
    if (typeof on !== "boolean") throw new Error("Automatic re-review must be on or off.");
    if (link.dismissed || link.kind !== "github-pr" || link.role !== "reviewing") throw new Error("Choose a linked PR this thread is reviewing.");
    if (on && link.state === "merged") throw new Error("This PR has already merged.");
    if ((link.reviewHead !== undefined) === on) return;
    // A cached head or a request already in flight may predate the user's choice.
    this.store.saveLink({ ...link, source: "user", reviewHead: on ? "" : undefined, updatedAt: Date.now() });
    this.host.emitThread(threadId);
    if (on) {
      this.host.linkChanged(`${threadId} ${link.ref.toLowerCase()}`);
      await this.host.refreshLinks(threadId);
    }
  }

  /** Changes what the thread is doing with a link. The link becomes the user's (or agent's), so detection leaves it be. */
  setLinkRole(threadId: string, linkId: string, role: LinkRole, source: Exclude<LinkSource, "auto"> = "user", caller?: string): void {
    const link = this.mustLink(threadId, linkId);
    if (link.dismissed) throw new Error("That link was removed from the thread.");
    if (source === "agent") this.confirmAgentLink(linkId, role, caller === threadId, link);
    if (link.role === role && link.source === source) return;
    if (link.role !== role) this.host.forgetReadyOwner(linkId);
    this.host.linkChanged(threadId);
    this.conflicts.dropCheck();
    if (role === "implementing" && link.role !== role) this.store.inheritConflictHold(threadId, link.ref);
    if (role !== "implementing" && this.followUps.get(threadId)?.linkId === linkId) this.followUps.removePrRoute(threadId);
    if (role !== "implementing") this.conflicts.forgetConflict(linkId);
    this.store.saveLink({ ...link, role, source, reviewHead: role === "reviewing" ? link.reviewHead : undefined, updatedAt: Date.now() });
    this.host.emitThread(threadId);
    // The last dashboard read may have hidden a settled worker's Ship request.
    // The new implementer can't match it from thread-updated alone.
    if (link.kind === "github-pr" && role !== link.role) this.host.emit({ type: "dashboard-changed" });
  }

  /**
   * Finds one of a thread's links by what `addLink` takes (a URL, "owner/repo#12", "#12" in the
   * project's GitHub repository, a Jira key). Without a GitHub repository, "#12" matches the one link
   * numbered 12, if just one is.
   */
  async findLink(threadId: string, target: string): Promise<ThreadLink> {
    const thread = this.host.thread(threadId);
    const ref = parseLinkTarget(target, await this.linkContext(thread.projectId))?.ref.toLowerCase();
    const byRef = ref ? thread.links.filter((l) => l.ref.toLowerCase() === ref) : [];
    const wanted = target.trim();
    const matches = byRef.length || !/^#\d+$/.test(wanted) ? byRef : thread.links.filter((l) => l.kind !== "jira" && l.ref.endsWith(wanted));
    if (matches.length === 1) return matches[0];
    const refs = thread.links.map((l) => l.ref).join(", ") || "none";
    throw new Error(matches.length ? `Several links are ${wanted}: ${refs}. Use the full ref.` : `The thread has no link ${wanted}. Its links: ${refs}.`);
  }

  mustLink(threadId: string, linkId: string) {
    if (!this.store.hasThread(threadId)) throw new Error("Unknown thread.");
    const link = this.store.getLink(linkId);
    if (!link || link.threadId !== threadId) throw new Error("Unknown link.");
    return link;
  }

  /**
   * Stores links found for a thread, merged with what it has (see mergeLink). A new one is recorded
   * in the timeline where it was found. Returns each link as stored, in order; empty if the thread is gone.
   */
  saveLinks(threadId: string, found: FoundLink[], source: LinkSource): ThreadLink[] {
    if (!this.store.hasThread(threadId) || this.store.isLocalOnly(threadId)) return [];
    const now = Date.now();
    let changed = false;
    let reviewsChanged = false;
    let done = false;
    let scope = false;
    const saved = found.flatMap((f) => {
      const existing = this.store.findLink(threadId, f.ref);
      const { record, change } = mergeLink(existing, f, source, { id: randomUUID(), threadId, now });
      // A read only fills in a link the thread already has (see FoundLink.existingOnly).
      if (!record || record.dismissed) return [];
      if (f.created && record.role === "implementing") this.store.setSetting("ownLink:" + record.id, true);
      if (change) {
        if (existing && (existing.dismissed || existing.role !== record.role)) this.host.forgetReadyOwner(record.id);
        this.store.saveLink(record);
        if (isOpenPr(record) !== (!!existing && !existing.dismissed && isOpenPr(existing))) reviewsChanged = true;
        if (record.kind === "github-pr" && record.role === "implementing" &&
            (existing?.kind !== "github-pr" || existing.dismissed || existing.role !== "implementing")) {
          this.store.inheritConflictHold(threadId, record.ref);
          this.host.tookOn(publicLink(record));
        }
        if (record.role !== "implementing" && this.followUps.get(threadId)?.linkId === record.id) this.followUps.removePrRoute(threadId);
        changed = true;
        this.host.sawLink(publicLink(record));
        this.host.linkChanged(`${threadId} ${record.ref.toLowerCase()}`);
      }
      if (change === "added") this.host.appendEvent(threadId, { kind: "linked", link: publicLink(record) });
      // New work the thread implements, like a PR it opened, may be what it's about now.
      if (change && record.role === "implementing" && existing?.role !== "implementing" && !record.dismissed) scope = true;
      // Seen being merged or closed just now, not linked that way: that's what auto-settle waits for, and
      // watchers hear about. Only for a PR the thread is implementing: one it's only reviewing being
      // closed doesn't finish its work. Not news if it happened while the thread was settled.
      const implementing = change === "updated" && record.kind === "github-pr" && record.role === "implementing" && !this.host.unchecked(threadId)?.has(record.ref.toLowerCase());
      if (implementing && OPEN_STATES.has(existing!.state) && DONE_STATES.has(record.state)) {
        done = true;
        this.delivery.tellWatchers(threadId, { kind: "pr", ref: record.ref, change: record.state === "merged" ? "merged" : "closed" });
      } else if (implementing && OPEN_STATES.has(record.state) && existing!.pr?.conflicts === false && record.pr?.conflicts === true) {
        this.delivery.tellWatchers(threadId, { kind: "pr", ref: record.ref, change: "conflicts" });
      }
      return [publicLink(record)];
    });
    if (changed) this.host.emitThread(threadId);
    if (reviewsChanged) this.host.emit({ type: "dashboard-changed" });
    if (scope) this.host.scopeChanged(threadId);
    if (done) {
      this.host.prDone(threadId);
    }
    return saved;
  }

  /**
   * Runs automatic detection for a thread, if it's on, and stores what it finds. Runs at once when
   * the project's GitHub repository is known, otherwise once it has been looked up. Never throws.
   */
  detectLinks(threadId: string, detect: (ctx: LinkContext) => Detection): void {
    const thread = this.store.getThread(threadId);
    if (!thread || !isOrdinary(thread) || thread.projectId === NO_PROJECT || !this.host.settings().autoLink) return;
    const run = (ctx: LinkContext) => {
      const { links, jiraSite } = detect(ctx);
      this.learnJiraSite(jiraSite);
      // The assistant looks up work across threads. Still learn the Jira site, but leave linking to explicit requests.
      if (!thread.assistant && links.length) this.saveLinks(threadId, links, "auto");
    };
    const report = (err: unknown) => console.warn(`[nimis] Couldn't link thread ${threadId}: ${errorMessage(err)}`);
    const ctx = this.linkContext(thread.projectId);
    try {
      if (ctx instanceof Promise) ctx.then(run).catch(report);
      else run(ctx);
    } catch (err) {
      report(err);
    }
  }

  /** Remembers this message's tool calls that may link something, and checks the results of earlier ones. */
  detectInToolCalls(threadId: string, record: Extract<AgentRecord, { kind: "reply" | "tool-results" }>): void {
    // Whether automatic linking is on is checked when a result arrives (see detectLinks).
    if (record.kind === "reply") {
      for (const block of record.blocks) {
        if (block.type !== "tool" || !mayLink(block.name)) continue;
        const calls = this.linkCalls.get(threadId) ?? new Map<string, ToolCall>();
        calls.set(block.id, { name: block.name, input: (block.input ?? {}) as Record<string, unknown> });
        this.linkCalls.set(threadId, calls);
      }
      return;
    }
    for (const result of record.results) {
      const calls = this.linkCalls.get(threadId);
      const call = calls?.get(result.toolId);
      if (!call) continue;
      calls!.delete(result.toolId);
      // A call that failed (or was denied) didn't show anything about what it named.
      if (result.isError) continue;
      this.detectLinks(threadId, (ctx) => linksInToolCall(call, result.text, ctx));
    }
  }

  /** What links in a project's threads resolve against; a promise until its GitHub repository has been looked up. */
  linkContext(projectId: string): LinkContext | Promise<LinkContext> {
    const path = this.store.getProject(projectId)?.path;
    const withRepo = (repo: string | null): LinkContext => ({ repo, jiraSite: this.host.settings().jiraSite });
    if (!path) return withRepo(null);
    const repo = this.githubRepoOf(path);
    return repo instanceof Promise ? repo.then(withRepo) : withRepo(repo);
  }

  /** A project folder's GitHub repository: the last answer, else the lookup in flight or a new one. */
  private githubRepoOf(path: string): string | null | Promise<string | null> {
    const cached = this.githubRepos.get(path);
    if (cached) return cached.repo;
    return this.githubRepoLookups.get(path) ?? this.lookUpGitHubRepo(path);
  }

  /**
   * Looks up a project's GitHub repository (again, so a remote added since counts); detection uses
   * the last answer meanwhile. Done when nimis starts, when a project is added and when a thread is
   * created, so detection rarely waits for it and a thread's links land where they were found.
   */
  lookUpGitHubRepo(path: string): Promise<string | null> {
    const sequence = ++this.repoLookupSequence;
    const lookup: Promise<string | null> = listRemotes(path)
      .then(pickGitHubRepo)
      .then((repo) => {
        // A pending lookup cannot replace this answer yet, but a newer completed one wins.
        const previous = this.githubRepos.get(path);
        if (previous && previous.sequence > sequence) return previous.repo;
        const changed = (previous?.repo ?? null) !== repo;
        this.githubRepos.set(path, { repo, sequence });
        // Projects show their links' refs relative to their repository.
        if (changed) this.host.emit({ type: "projects-changed" });
        if (this.githubRepoLookups.get(path) === lookup) this.githubRepoLookups.delete(path);
        return repo;
      });
    this.githubRepoLookups.set(path, lookup);
    return lookup;
  }

  /** Saves the Jira site nimis came across, if none is set yet, and gives links waiting for it their URLs. */
  learnJiraSite(site: string | null): void {
    if (!site || this.host.settings().jiraSite) return;
    this.store.setSetting("jiraSite", site);
    this.host.emit({ type: "settings-changed" });
    this.fillJiraUrls(site);
  }

  fillJiraUrls(site: string): void {
    for (const threadId of this.store.fillJiraUrls(site)) this.host.emitThread(threadId);
  }
}
