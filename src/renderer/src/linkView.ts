// How the issues, PRs and tickets linked to a thread are shown: their short refs, states, tooltips,
// and the GitHub and Jira URLs in messages that show as chips. Kept free of React so it can be unit
// tested; Links.tsx renders it.

import { CHECKS_LABEL, CONFLICTS_LABEL, REVIEW_LABEL, unresolvedLabel, GITHUB_URL_SOURCE, itemAtUrl, JIRA_URL_SOURCE } from "@shared/links";
import type { GitHubState, LinkKind, LinkSource, PrStatus, Thread, ThreadLink } from "@shared/types";

/** "#12" for an issue or PR in the project's own repository, else the ref as stored ("owner/repo#12", "CLD-1234"). */
export function shortRef(ref: string, repo: string | null): string {
  const hash = ref.lastIndexOf("#");
  if (hash > 0 && repo && ref.slice(0, hash).toLowerCase() === repo.toLowerCase()) return ref.slice(hash);
  return ref;
}

export const KIND_NOUN: Record<LinkKind, string> = { "github-pr": "PR", "github-issue": "issue", jira: "ticket" };

const KIND_NAME: Record<LinkKind, string> = { "github-pr": "Pull request", "github-issue": "GitHub issue", jira: "Jira ticket" };

const SOURCE_LABEL: Record<LinkSource, string> = { auto: "Linked by Nimis", agent: "Linked by an agent", user: "Linked by you" };

/**
 * The GitHub state the icon and colour show, or null when it's unknown or the link is a Jira ticket
 * (whose states are each site's own).
 */
export function githubState(link: Pick<ThreadLink, "kind" | "state">): GitHubState | null {
  if (link.kind === "jira") return null;
  const state = link.state?.toLowerCase();
  return state === "open" || state === "draft" || state === "merged" || state === "closed" ? state : null;
}

/** An open or draft PR's checks and reviews, to show next to it; null for anything else, or while GitHub hasn't been asked. */
export function prStatus(link: Pick<ThreadLink, "kind" | "state" | "pr">): PrStatus | null {
  const state = githubState(link);
  return link.kind === "github-pr" && (state === "open" || state === "draft") ? link.pr : null;
}

export { CHECKS_LABEL, CONFLICTS_LABEL, REVIEW_LABEL, unresolvedLabel };

/** A PR's checks and reviews as tooltip lines: "Checks failed: test, lint", "Changes requested · 2 unresolved comments". */
export function prStatusLines(pr: PrStatus): string[] {
  const lines: string[] = [];
  if (pr.conflicts) lines.push(CONFLICTS_LABEL);
  const failed = pr.failed.map((c) => c.name).join(", ");
  if (pr.checks === "failing" && failed) lines.push(`${CHECKS_LABEL.failing}: ${failed}`);
  else if (pr.checks === "pending" && failed) lines.push(`${CHECKS_LABEL.pending}, failed so far: ${failed}`);
  else if (pr.checks) lines.push(CHECKS_LABEL[pr.checks]);
  const review = [pr.review && REVIEW_LABEL[pr.review], unresolvedLabel(pr.unresolved)].filter(Boolean).join(" · ");
  if (review) lines.push(review);
  return lines;
}

/** Why a Jira link can't be opened: no Jira site is known yet. `machine` is the linked computer whose thread it's in. */
export const noJiraSite = (machine?: string | null): string =>
  `Nimis doesn't know your Jira site yet, so this ticket can't be opened. Set it in Settings${machine ? ` on ${machine}` : ""}.`;

/** A link's tooltip, one line each: what it is, its title, its state, what the thread does with it and who linked it. `machine` is as in noJiraSite. */
export function linkTooltip(link: ThreadLink, machine?: string | null): string[] {
  const lines = [`${KIND_NAME[link.kind]} ${link.ref}`];
  if (link.title) lines.push(link.title);
  lines.push([link.state, link.role, SOURCE_LABEL[link.source]].filter(Boolean).map((w) => `${w!.charAt(0).toUpperCase()}${w!.slice(1)}`).join(" · "));
  const pr = prStatus(link);
  if (pr) lines.push(...prStatusLines(pr));
  if (!link.url) lines.push(noJiraSite(machine));
  return lines;
}

/**
 * Where a `linked` row opens: the link's URL then, or, if it had none (a Jira ticket linked before
 * the site was known), the URL the thread's link has now.
 */
export function linkedUrl(snapshot: ThreadLink, links: ThreadLink[]): string | null {
  return snapshot.url ?? threadLinkFor(snapshot.ref, links)?.url ?? null;
}

/** The thread's link to this item, if it has one. Refs match ignoring case, as links are stored. */
export function threadLinkFor(ref: string, links: ThreadLink[]): ThreadLink | undefined {
  return links.find((l) => l.ref.toLowerCase() === ref.toLowerCase());
}

/** The most links a sidebar row shows as pills; with more, or when they don't fit, it counts them by kind (see linkGroups). */
export const MAX_ROW_PILLS = 3;

/**
 * A thread's links of one kind, for a sidebar row: the one whose state its icon shows, how many, how
 * many of those are done (merged or closed), and the links themselves, for the list it opens.
 */
export interface LinkGroup {
  kind: LinkKind;
  lead: ThreadLink;
  count: number;
  done: number;
  links: ThreadLink[];
}

/** Where each kind comes in a row's counts; a Record, so a new kind can't be left out. */
const GROUP_RANK: Record<LinkKind, number> = { "github-pr": 0, "github-issue": 1, jira: 2 };

/** Whether an issue or PR is finished with: merged or closed. Jira states are each site's own, so tickets never are. */
export function isDone(link: Pick<ThreadLink, "kind" | "state">): boolean {
  const state = githubState(link);
  return state === "merged" || state === "closed";
}

/**
 * A thread's links counted by kind, PRs first, so issues and tickets aren't counted as PRs. When only
 * some of a kind are done, the lead is the first that isn't, so its icon shows what's still open.
 */
export function linkGroups(links: ThreadLink[]): LinkGroup[] {
  const kinds = (Object.keys(GROUP_RANK) as LinkKind[]).sort((a, b) => GROUP_RANK[a] - GROUP_RANK[b]);
  return kinds.flatMap((kind) => {
    const of = links.filter((l) => l.kind === kind);
    if (!of.length) return [];
    const done = of.filter(isDone).length;
    return [{ kind, lead: of.find((l) => !isDone(l)) ?? of[0], count: of.length, done, links: of }];
  });
}

/** A group's count on a sidebar row: "1/2" when only some are done, else just how many. */
export function groupCount(group: Pick<LinkGroup, "count" | "done">): string {
  return group.done > 0 && group.done < group.count ? `${group.done}/${group.count}` : String(group.count);
}

/** A group's count in words: "2 PRs", or "2 PRs, 1 merged or closed" when only some are done. */
export function groupLabel(group: Pick<LinkGroup, "kind" | "count" | "done">): string {
  const noun = KIND_NOUN[group.kind];
  const total = `${group.count} ${group.count === 1 ? noun : `${noun}s`}`;
  if (!(group.done > 0 && group.done < group.count)) return total;
  return `${total}, ${group.done} ${group.kind === "github-pr" ? "merged or closed" : "closed"}`;
}

/** A GitHub issue or PR, or Jira ticket, URL found in text. */
export interface UrlItem {
  url: string;
  kind: LinkKind;
  ref: string;
}

/**
 * The Jira sites whose ticket URLs show as chips: the one in Settings and the ones the thread's Jira
 * links open on, unless an agent linked them (an agent could name any host). A "/browse/KEY" URL on
 * any other host is just a link, since a chip would vouch for it.
 */
export function jiraSites(setting: string, links: ThreadLink[]): string[] {
  const sites = links.flatMap((l) => (l.kind === "jira" && l.source !== "agent" && l.url?.includes("/browse/") ? [l.url.slice(0, l.url.lastIndexOf("/browse/"))] : []));
  return [...new Set([setting, ...sites].filter(Boolean).map((s) => s.toLowerCase()))];
}

/**
 * A URL to a GitHub issue or PR, or to a ticket on one of `sites`, as a chip; null to leave it a plain
 * link. Judged by where the URL really goes, as the browser resolves it ("/pull/12/../../x" is another
 * page), and the chip's `url` is that resolved URL.
 */
export function urlItem(href: string | undefined, sites: string[]): UrlItem | null {
  if (!href || !URL.canParse(href)) return null;
  const url = new URL(href).href;
  const item = itemAtUrl(url);
  if (!item) return null;
  if (item.kind === "jira" && !sites.some((site) => url.toLowerCase().startsWith(`${site}/browse/`))) return null;
  return { url, ...item };
}

/** Words a link's text may put before an item's ref to say what it is ("PR #12"), which the chip's icon already shows. */
const KIND_WORDS: Record<LinkKind, RegExp> = {
  "github-pr": /^(?:pr|pull request)(?:\s+|(?=#))/,
  "github-issue": /^issue(?:\s+|(?=#))/,
  jira: /^(?:ticket|issue)\s+/,
};

/**
 * The text a link written in markdown shows besides its ref: null when the text is the URL (a bare,
 * autolinked URL) or just the item's own ref ("#12", "app#12", "acme/app#12", "CLD-1234", ignoring
 * case, spaces and backticks), alone or after a word for its kind ("PR #12", "issue #3"), since the
 * chip shows the ref and its kind anyway.
 */
export function writtenText(text: string | null, item: Pick<UrlItem, "url" | "ref" | "kind">): string | null {
  if (text === null) return null;
  const bare = (u: string) => u.replace(/^https?:\/\//i, "").replace(/\/$/, "");
  if (bare(text) === bare(item.url)) return null;
  const written = text.replace(/^[\s`]+|[\s`]+$/g, "").toLowerCase().replace(KIND_WORDS[item.kind], "");
  const ref = item.ref.toLowerCase();
  const hash = ref.lastIndexOf("#");
  const refs = hash > 0 ? [ref, ref.slice(ref.lastIndexOf("/") + 1), ref.slice(hash)] : [ref];
  return refs.includes(written) ? null : text;
}

/**
 * GitHub issue/PR and Jira ticket URLs in plain text, with any page, query or anchor after them, but
 * not punctuation that ends a sentence or closes brackets around the URL.
 */
const ITEM_URLS = new RegExp(String.raw`(?:${GITHUB_URL_SOURCE}|${JIRA_URL_SOURCE})(?:[/?#][^\s<>"'\`]*)?`, "gi");

/** Splits plain text (a user's message) into text and the issue, PR and ticket URLs in it (see urlItem). */
export function textWithItems(text: string, sites: string[]): (string | UrlItem)[] {
  const parts: (string | UrlItem)[] = [];
  let at = 0;
  for (const m of text.matchAll(ITEM_URLS)) {
    const url = m[0].replace(/[.,;:!?)\]}>*_]+$/, "");
    const item = urlItem(url, sites);
    if (!item) continue;
    if (m.index > at) parts.push(text.slice(at, m.index));
    parts.push(item);
    at = m.index + url.length;
  }
  if (at < text.length) parts.push(text.slice(at));
  return parts;
}

/** What happened to a merged or closed PR, for "Settled because #12 was merged". */
export function doneVerb(state: string | null): string {
  return state === "merged" ? "was merged" : "was closed";
}

/** What follows the `i`th of `n` items listed in a sentence: ",", " and", or nothing after the last. */
export function listTail(i: number, n: number): string {
  return i === n - 1 ? "" : i === n - 2 ? " and" : ",";
}

/**
 * The links a thread's sidebar row shows: what it works on. What it only reviews is someone else's
 * work, and next to the thread's own it reads as if the thread made it; the thread's header shows it.
 */
export function rowLinks(links: ThreadLink[]): ThreadLink[] {
  return links.filter((l) => l.role !== "reviewing");
}

/** A line for a sidebar row's tooltip naming the links it shows (see rowLinks), or null when there are none. */
export function linksLine(links: ThreadLink[], repo: string | null): string | null {
  const shown = rowLinks(links);
  return shown.length ? `Linked: ${shown.map((l) => shortRef(l.ref, repo)).join(", ")}` : null;
}

// Closed PRs can reopen and settled threads can resume with the rule still enabled.
export function reReviewRules(threads: Pick<Thread, "title" | "settledAt" | "links">[]) {
  const names = new Set<string>();
  const duplicates = new Set<string>();
  for (const thread of threads) {
    if (!thread.links.some((link) => link.reviewHead !== undefined)) continue;
    if (names.has(thread.title)) duplicates.add(thread.title);
    names.add(thread.title);
  }
  return threads.flatMap((thread) =>
    thread.links
      .filter((link) => link.kind === "github-pr" && link.role === "reviewing" && link.reviewHead !== undefined && githubState(link) !== "merged")
      .map((link) => ({
        reviewer: duplicates.has(thread.title) ? `${thread.title} (${link.threadId.slice(0, 8)})` : thread.title,
        settled: thread.settledAt !== null,
        link,
        // GitHub may have reported a newer head than the one sent to the reviewer.
        head: link.pr?.head || link.reviewHead,
      })),
  );
}
