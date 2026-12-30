// Recognizing GitHub issue and PR URLs and Jira ticket URLs. Shared by link detection in the backend
// (src/main/links.ts) and the renderer, which shows such URLs as compact chips.

import type { ChecksState, LinkKind, ReviewState } from "./types";

/** A GitHub issue or PR URL: owner, repo, "pull" or "issues", number. */
export const GITHUB_URL_SOURCE = String.raw`https?://(?:www\.)?github\.com/([\w.-]+)/([\w.-]+)/(pull|issues)/(\d+)`;
/** A Jira ticket URL: the site (with any path before "/browse"), then the key. */
export const JIRA_URL_SOURCE = String.raw`(https?://[^\s/?#]+(?:/[^\s?#]*?)?)/browse/([A-Za-z][A-Za-z0-9_]+-\d+)(?![\w-])`;

/** A whole string that is a GitHub issue or PR URL, or a page of one (its files, a comment). */
export const GITHUB_URL_TARGET = new RegExp(String.raw`^${GITHUB_URL_SOURCE}(?:[/?#]\S*)?$`, "i");
/** A whole string that is a Jira ticket URL. */
export const JIRA_URL_TARGET = new RegExp(String.raw`^${JIRA_URL_SOURCE}(?:[/?#]\S*)?$`);

/**
 * What a URL points at, if it's a GitHub issue or PR (or a page of one, like its files) or a Jira
 * ticket: its kind and ref, as links store them ("owner/repo#12", "CLD-1234"). Null for anything else.
 */
export function itemAtUrl(url: string): { kind: LinkKind; ref: string } | null {
  const github = GITHUB_URL_TARGET.exec(url);
  if (github) {
    return { kind: github[3].toLowerCase() === "pull" ? "github-pr" : "github-issue", ref: `${github[1]}/${github[2].replace(/\.git$/, "")}#${github[4]}` };
  }
  const jira = JIRA_URL_TARGET.exec(url);
  return jira ? { kind: "jira", ref: jira[2].toUpperCase() } : null;
}

/** The repository and number of a GitHub ref, "owner/repo#12", or null for anything else. */
export function parseGitHubRef(ref: string): { repo: string; number: number } | null {
  const m = /^([\w.-]+\/[\w.-]+)#(\d+)$/.exec(ref);
  return m ? { repo: m[1], number: Number(m[2]) } : null;
}

/** Where a GitHub issue's ref, "owner/repo#12", opens. */
export const issueUrl = (ref: string) => `https://github.com/${ref.replace("#", "/issues/")}`;

export function githubLink(repo: string, kind: "github-issue" | "github-pr", n: number | string) {
  return { kind, ref: `${repo}#${n}`, url: `https://github.com/${repo}/${kind === "github-pr" ? "pull" : "issues"}/${n}` };
}

export const CHECKS_LABEL: Record<ChecksState, string> = { passing: "Checks passed", failing: "Checks failed", pending: "Checks running" };

export const REVIEW_LABEL: Record<ReviewState, string> = { approved: "Approved", "changes-requested": "Changes requested", "review-required": "Review required" };

export const CONFLICTS_LABEL = "Conflicts with the base branch";

/** "2 unresolved comments", or null for none. */
export function unresolvedLabel(n: number): string | null {
  return n ? `${n} unresolved ${n === 1 ? "comment" : "comments"}` : null;
}
