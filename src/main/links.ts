// Finding the GitHub issues and PRs and Jira tickets a thread works on or reviews, and deciding how a
// new sighting changes a link the thread already has. Pure functions, so they're tested on their own;
// the backend feeds them user messages, tool calls with their results, and branch names.

import { stripVTControlCharacters } from "node:util";
import { GITHUB_URL_SOURCE, GITHUB_URL_TARGET, JIRA_URL_SOURCE, JIRA_URL_TARGET } from "@shared/links";
import type { GitHubState, LinkKind, LinkRole, LinkSource, PrStatus, ThreadLink } from "@shared/types";
import { parseSenderNote } from "@shared/threadRefs";
import type { Remote } from "./git";

/** A link as found in a message, tool call or target typed by hand, before it's stored. */
export interface FoundLink {
  kind: LinkKind;
  ref: string;
  url: string | null;
  /** Left out by a target typed by hand without a role. */
  role?: LinkRole;
  /**
   * The thread made or changed the item (`gh pr create`, `gh pr edit`, a merge), which is strong
   * enough to upgrade nimis's own "reviewing" link to "implementing". A mention or a read isn't.
   */
  upgrades?: boolean;
  title?: string;
  state?: string;
  /** A PR's checks and reviews, from GitHub: null clears them (it was merged or closed); left out, they're kept. */
  pr?: PrStatus | null;
}

/** What links are resolved against. */
export interface LinkContext {
  /** The project's GitHub repository ("owner/repo", the one gh uses; see pickGitHubRepo), or null. */
  repo: string | null;
  /** The Jira site, or "" while unknown. */
  jiraSite: string;
  /**
   * The Jira projects ("CLD") the user's threads have links in. A bare key in a message only counts
   * in one of these (or one a Jira URL in the same message names); left out, none.
   */
  jiraProjects?: ReadonlySet<string>;
}

/** What one message or tool call showed: links, and the Jira site if it named one. */
export interface Detection {
  links: FoundLink[];
  jiraSite: string | null;
}

/** A stored link, including one the user or an agent removed (which nimis keeps so it isn't linked again). */
export type LinkRecord = ThreadLink & { dismissed: boolean };

const GITHUB_URLS = new RegExp(GITHUB_URL_SOURCE, "gi");
const FIRST_GITHUB_URL = new RegExp(GITHUB_URL_SOURCE, "i");
const JIRA_URLS = new RegExp(JIRA_URL_SOURCE, "g");
const ATLASSIAN_SITE = /https:\/\/([a-z0-9][a-z0-9-]*)\.atlassian\.net(?![\w.-])/i;
const JIRA_KEY = /^[A-Z][A-Z0-9_]+-\d+$/;
/** A Jira key standing on its own in text: not part of a word, path, version or URL. */
const BARE_JIRA_KEY = /(?<![\w/.#-])([A-Z][A-Z0-9_]+-\d+)(?![\w-]|\.\d)/g;
/**
 * "owner/repo#12" in text. GitHub owners can't contain dots, and a "repo" ending in a file
 * extension is a path with an anchor ("src/app.ts#42"), not a repository.
 */
const OWNER_REPO_REF = /(?<![\w./-])([A-Za-z0-9-]+\/[\w.-]+)#([1-9]\d{0,6})\b/g;
const FILE_EXTENSION = /\.(?:[cm]?[jt]sx?|md|mdx|json|ya?ml|toml|txt|html?|css|scss|py|rb|rs|go|java|kt|swift|c|h|cc|cpp|hpp|cs|sh|sql|lock)$/i;
/**
 * "#12" in text, only right after a word that says it's an issue or PR ("issue #12", "PRs #3 and #4",
 * "fixes #7"). A bare "#2" is too often an item in a numbered list ("do #2 from your list"), a step or
 * a colour. Never "#0", "#012" or a long number. Group 1 holds the "#n" list, read with SHORT_REF_NUMBER.
 */
const SHORT_REFS =
  /\b(?:issues?|prs?|pull\s+requests?|pulls?|fix(?:es|ed)?|close[sd]?|resolve[sd]?)\s+(#[1-9]\d{0,6}\b(?:\s*(?:,|&|\band\b|\bor\b|,\s*and\b)\s*#[1-9]\d{0,6}\b)*)/gi;
const SHORT_REF_NUMBER = /#(\d+)/g;
/**
 * Prefixes that look like Jira keys but are standards and versions ("UTF-8", "SHA-256"). Only matters
 * for keys found in text; a key typed as a link target, or read through Jira's tools, is always one.
 */
const NOT_JIRA = new Set([
  "UTF", "ISO", "SHA", "RFC", "CVE", "CWE", "GPT", "HTTP", "HTML", "TLS", "SSL", "AES", "RSA", "PEP", "ECMA", "IEEE", "ANSI", "WCAG", "MD", "ES", "X86", "IPV", "IE",
]);
const REVIEW_WORD = /\breview(s|ed|ing)?\b/i;

/** "owner/repo" for a github.com remote URL (https or ssh), or null for anything else. */
export function parseGitHubRemote(url: string): string | null {
  const m = /^(?:https?:\/\/(?:[^@/\s]+@)?|ssh:\/\/git@|git@)(?:www\.)?github\.com[:/]([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i.exec(url.trim());
  return m ? `${m[1]}/${m[2]}` : null;
}

/**
 * The GitHub repository gh uses for a checkout: the one `gh repo set-default` chose, otherwise the
 * first GitHub remote among "upstream", "github" and "origin" (gh's own order, so a fork's PR
 * numbers resolve against the repository they were opened in), otherwise any GitHub remote.
 */
export function pickGitHubRepo(remotes: Remote[]): string | null {
  const chosen = remotes.find((r) => r.ghResolved);
  if (chosen) {
    const named = chosen.ghResolved !== "base" && /^[\w.-]+\/[\w.-]+$/.test(chosen.ghResolved!) ? chosen.ghResolved! : null;
    const repo = named ?? parseGitHubRemote(chosen.url);
    if (repo) return repo;
  }
  const rank = (name: string) => {
    const i = ["upstream", "github", "origin"].indexOf(name);
    return i < 0 ? 3 : i;
  };
  for (const r of [...remotes].sort((a, b) => rank(a.name) - rank(b.name))) {
    const repo = parseGitHubRemote(r.url);
    if (repo) return repo;
  }
  return null;
}

/** The repository and number of a GitHub ref, "owner/repo#12", or null for anything else. */
export function parseGitHubRef(ref: string): { repo: string; number: number } | null {
  const m = /^([\w.-]+\/[\w.-]+)#(\d+)$/.exec(ref);
  return m ? { repo: m[1], number: Number(m[2]) } : null;
}

export function githubLink(repo: string, kind: "github-issue" | "github-pr", n: number | string): FoundLink {
  return { kind, ref: `${repo}#${n}`, url: `https://github.com/${repo}/${kind === "github-pr" ? "pull" : "issues"}/${n}` };
}

function githubUrlLink(m: RegExpExecArray): FoundLink {
  return githubLink(`${m[1]}/${m[2].replace(/\.git$/, "")}`, m[3].toLowerCase() === "pull" ? "github-pr" : "github-issue", m[4]);
}

function jiraLink(key: string, site: string): FoundLink {
  const ref = key.toUpperCase();
  return { kind: "jira", ref, url: site ? `${site}/browse/${ref}` : null };
}

function jiraUrlLink(m: RegExpExecArray): FoundLink {
  return jiraLink(m[2], normalizeJiraSite(m[1]) || m[1]);
}

/**
 * A Jira site as nimis stores it: the URL's origin and any path before "/browse", without a trailing
 * slash ("https://acme.atlassian.net"). A bare host gets https. "" stays "" (unknown); anything that
 * isn't an http(s) URL gives null.
 */
export function normalizeJiraSite(input: string): string | null {
  const text = input.trim();
  if (!text) return "";
  let url: URL;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`);
  } catch {
    return null;
  }
  if ((url.protocol !== "https:" && url.protocol !== "http:") || !url.hostname.includes(".")) return null;
  const path = url.pathname.replace(/\/browse(\/.*)?$/, "").replace(/\/+$/, "");
  return `${url.protocol}//${url.host.toLowerCase()}${path}`;
}

/** The first Atlassian Cloud site ("https://acme.atlassian.net") named in the text, or null. */
export function findJiraSite(text: string): string | null {
  const m = ATLASSIAN_SITE.exec(text);
  return m ? `https://${m[1].toLowerCase()}.atlassian.net` : null;
}

/** Keeps the first link for each ref (refs are compared ignoring case). */
function unique(links: FoundLink[]): FoundLink[] {
  const seen = new Set<string>();
  return links.filter((l) => {
    const key = l.ref.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** Fenced code blocks in Markdown, to their closing fence (one with nothing after it) or the end. */
const CODE_BLOCK = /^ {0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^ {0,3}\1[`~]*[ \t]*$|(?![\s\S]))/gm;
/** Inline code spans in Markdown, which don't run across a blank line. */
const CODE_SPAN = /(`+)(?!`)(?:(?!\n[ \t]*\n)[\s\S])*?[^`]\1(?!`)/g;
const URLS = /\bhttps?:\/\/\S+/g;

/** The text with what the pattern matches replaced by spaces, so nothing found spans the gap. */
function blank(text: string, pattern: RegExp): string {
  return text.replace(pattern, (match) => " ".repeat(match.length));
}

/**
 * The text with what's quoted as code left out: code blocks (a log, a command, an example), and URLs
 * in inline code (an example URL). A ref that's inline code on its own ("`owner/repo#12`", "`CLD-7`")
 * stays, since agents write refs that way in the prompts they send other threads.
 */
function withoutCode(text: string): string {
  return blank(text, CODE_BLOCK).replace(CODE_SPAN, (span) => blank(span, URLS));
}

/** Where a sentence ends: ".", "!" or "?" before whitespace, or a blank line. */
const SENTENCE_END = /[.!?](?=\s)|\n[ \t]*\n/g;
/** "ready for review" says what to make, not that the message asks for a review. */
const READY_FOR_REVIEW = /\bready[\s-]+for[\s-]+review\b/gi;

/** Where the sentence of `text` that the character at `at` is in starts and ends. */
function sentenceAround(text: string, at: number): [number, number] {
  let start = 0;
  for (const m of text.matchAll(SENTENCE_END)) {
    if (m.index >= at) return [start, m.index];
    start = m.index + m[0].length;
  }
  return [start, text.length];
}

/**
 * Links in a message: GitHub issue and PR URLs, Jira URLs, "owner/repo#12", "#12" in the project's
 * repository when a word like "issue", "PR" or "fixes" comes right before it, and bare Jira keys in a
 * project the user already has links to (ctx.jiraProjects) or that a Jira URL in the message names,
 * once a Jira site is known, leaving out code (see withoutCode). PRs are "reviewing" if the message
 * asks for a review of them (see below), otherwise "implementing"; so are "#12" references, whose
 * kind isn't known yet (GitHub numbers issues and PRs together), since only a PR is reviewed. Issues
 * and tickets are "implementing". A mention never upgrades a link that's already there.
 *
 * A message another thread's agent wrote (it ends with withSenderNote's note) names related work as
 * background as often as the work itself, and its "#12" may be in another repository. Only its first
 * GitHub or Jira URL counts: the main reference, which agents give first. An agent that wants other
 * links makes them itself (create_thread's `links`, the link tool).
 */
export function linksInUserText(text: string, ctx: LinkContext): Detection {
  const sent = parseSenderNote(text);
  const body = sent ? sent.text : text;
  const jiraSite = findJiraSite(body);
  const site = ctx.jiraSite || jiraSite || "";
  // Code is quoted material (an example URL, a log, a command), not what the message asks for.
  const prose = withoutCode(body);
  // References inside URLs (a "#L12" anchor, say) aren't references, and neither is "review" in one.
  const rest = blank(prose, URLS);
  const reviewing = blank(rest, READY_FOR_REVIEW);
  const reviewAnywhere = REVIEW_WORD.test(reviewing);
  // Sentences end where the message says (a URL can end one), but "review" counts only outside URLs.
  const reviewNear = (at: number) => REVIEW_WORD.test(reviewing.slice(...sentenceAround(prose, at)));
  /** Where each reference that may be a PR is, with the link it makes (role set below). */
  const prs: { at: number; link: FoundLink }[] = [];
  const urls: { at: number; link: FoundLink }[] = [];
  for (const m of prose.matchAll(GITHUB_URLS)) {
    const link = { ...githubUrlLink(m), role: "implementing" as LinkRole };
    urls.push({ at: m.index, link });
    if (link.kind === "github-pr") prs.push({ at: m.index, link });
  }
  for (const m of prose.matchAll(JIRA_URLS)) urls.push({ at: m.index, link: { ...jiraUrlLink(m), role: "implementing" } });
  const first = urls.reduce<(typeof urls)[number] | null>((a, b) => (a && a.at < b.at ? a : b), null);
  if (sent) {
    // An agent's prompt is long and structured, so only the sentence with the link says what it's for.
    if (first?.link.kind === "github-pr" && reviewNear(first.at)) first.link.role = "reviewing";
    return { links: first ? [first.link] : [], jiraSite };
  }
  const links = urls.map((u) => u.link);
  const push = (at: number, link: FoundLink) => {
    links.push(link);
    prs.push({ at, link });
  };
  for (const m of rest.matchAll(OWNER_REPO_REF)) {
    if (!FILE_EXTENSION.test(m[1])) push(m.index, { ...githubLink(m[1], "github-issue", m[2]), role: "implementing" });
  }
  if (ctx.repo) {
    for (const m of rest.matchAll(SHORT_REFS)) {
      for (const n of m[1].matchAll(SHORT_REF_NUMBER)) push(m.index, { ...githubLink(ctx.repo, "github-issue", n[1]), role: "implementing" });
    }
  }
  // "Can you review?\n<a PR>": with one PR (however often it's named), the message is about it. With
  // several, a review asked for in a sentence naming one is about that one; asked for in none of
  // theirs, it's about them all.
  const refs = new Set(prs.map((p) => p.link.ref.toLowerCase()));
  const near = new Set(refs.size > 1 ? prs.filter((p) => reviewNear(p.at)).map((p) => p.link.ref.toLowerCase()) : []);
  for (const p of prs) if (near.size ? near.has(p.link.ref.toLowerCase()) : reviewAnywhere) p.link.role = "reviewing";
  if (site) {
    // A key-shaped label ("finding SC-7") isn't a ticket. Only projects the user works in count.
    const projects = new Set(ctx.jiraProjects);
    for (const l of links) if (l.kind === "jira") projects.add(jiraProject(l.ref));
    for (const m of rest.matchAll(BARE_JIRA_KEY)) {
      const project = jiraProject(m[1]);
      if (projects.has(project) && !NOT_JIRA.has(project)) links.push({ ...jiraLink(m[1], site), role: "implementing" });
    }
  }
  return { links: unique(links), jiraSite };
}

/** A Jira key's project, uppercase ("CLD" for "cld-12"). */
function jiraProject(key: string): string {
  return key.split("-")[0].toUpperCase();
}

/**
 * What a user or agent typed to link by hand: a GitHub issue or PR URL, "owner/repo#12", "#12" (in
 * the project's repository), a Jira URL or a Jira key. Null if it's none of these.
 */
export function parseLinkTarget(target: string, ctx: LinkContext): FoundLink | null {
  const text = target.trim();
  const url = GITHUB_URL_TARGET.exec(text);
  if (url) return githubUrlLink(url);
  const jira = JIRA_URL_TARGET.exec(text);
  if (jira) return jiraUrlLink(jira);
  const full = parseGitHubRef(text);
  if (full) return githubLink(full.repo, "github-issue", full.number);
  const short = /^#(\d+)$/.exec(text);
  if (short) return ctx.repo ? githubLink(ctx.repo, "github-issue", short[1]) : null;
  if (JIRA_KEY.test(text.toUpperCase())) return jiraLink(text, ctx.jiraSite);
  return null;
}

/**
 * A Jira key in a thread's branch name, as "implementing". nimis names branches in lowercase, so a
 * key in any case counts if its project is one the user already has links to (`projects`, like
 * "CLD"); otherwise only an uppercase key does, so "fix-2-bugs" isn't ticket FIX-2.
 */
export function linksInBranch(branch: string, projects: Set<string>, ctx: LinkContext): Detection {
  for (const m of branch.matchAll(/(?<![A-Za-z0-9])([A-Za-z][A-Za-z0-9_]+-\d+)(?![0-9])/g)) {
    const key = m[1].toUpperCase();
    const project = jiraProject(key);
    if (NOT_JIRA.has(project)) continue;
    if (projects.has(project) || m[1] === key) return { links: [{ ...jiraLink(key, ctx.jiraSite), role: "implementing" }], jiraSite: null };
  }
  return { links: [], jiraSite: null };
}

// Tool calls

/** A tool call the thread made, as the assistant message gave it. */
export interface ToolCall {
  name: string;
  input: Record<string, unknown>;
}

const GITHUB_MCP = /^mcp__.*github.*__(.+)$/i;
const ATLASSIAN_MCP = /^mcp__.*atlassian.*__(.+)$/i;

/** Whether a tool call may show a link once it has a result, so it's worth remembering until then. */
export function mayLink(name: string): boolean {
  return name === "Bash" || GITHUB_MCP.test(name) || ATLASSIAN_MCP.test(name);
}

/**
 * Links shown by a tool call that succeeded, given the text of its result. Only specific signals
 * count, never arbitrary output (a `gh pr list` would link dozens): `gh pr`/`gh issue` commands on
 * one PR or issue, PRs created individually or by a stack submission, GitHub MCP calls on one PR or issue,
 * and Atlassian MCP calls on one ticket. Only an Atlassian call teaches the Jira site: other output (a README, a
 * grep) can mention someone else's.
 */
export function linksInToolCall(call: ToolCall, result: string, ctx: LinkContext): Detection {
  if (call.name === "Bash" && typeof call.input.command === "string") {
    return { links: unique(ghCommandLinks(call.input.command, result, ctx)), jiraSite: null };
  }
  const github = GITHUB_MCP.exec(call.name);
  if (github) return { links: githubMcpLinks(github[1].toLowerCase(), call.input, result), jiraSite: null };
  const atlassian = ATLASSIAN_MCP.exec(call.name);
  if (!atlassian) return { links: [], jiraSite: null };
  const inputs = call.input.inputs && typeof call.input.inputs === "object" ? (call.input.inputs as Record<string, unknown>) : {};
  // The site the call went to (its cloudId, when that's a site rather than an id), or the sites a
  // getAccessibleAtlassianResources call listed. Not from a ticket's content, which can link anywhere.
  const cloudId = [call.input.cloudId, inputs.cloudId].find((c): c is string => typeof c === "string" && /^(https:\/\/)?[a-z0-9-]+\.atlassian\.net\/?$/i.test(c.trim()));
  const jiraSite = cloudId ? normalizeJiraSite(cloudId) || null : /AccessibleAtlassianResources/i.test(atlassian[1]) ? findJiraSite(result) : null;
  const key = [call.input.issueIdOrKey, inputs.issueIdOrKey, call.input.issueKey, inputs.issueKey].find((k) => typeof k === "string");
  const links: FoundLink[] =
    typeof key === "string" && JIRA_KEY.test(key.trim().toUpperCase())
      ? // The ticket is on the site the call went to, which may not be the one in Settings.
        [{ ...jiraLink(key.trim(), (cloudId && jiraSite) || ctx.jiraSite || jiraSite || ""), role: "implementing", ...jiraDetails(result) }]
      : [];
  return { links, jiraSite };
}

const GH_PR_ROLES: Record<string, LinkRole> = {
  view: "reviewing",
  checkout: "reviewing",
  diff: "reviewing",
  review: "reviewing",
  comment: "reviewing",
  checks: "reviewing",
  edit: "implementing",
  ready: "implementing",
  merge: "implementing",
};
/**
 * Reading an issue is often only for context (its style, related work, a duplicate), so it's a
 * "reviewing" link at most. Creating a branch for it is working on it. Filing, editing, commenting on
 * or closing issues is triage, which says nothing about what the thread works on, so those don't link.
 */
const GH_ISSUE_ROLES: Record<string, LinkRole> = {
  view: "reviewing",
  develop: "implementing",
};
/** gh flags that take a value, so the value isn't read as the PR or issue. */
const GH_VALUE_FLAGS = new Set(
  "-R --repo -b --body -F --body-file -t --title --json -q --jq -T --template -B --base -H --head -a --assignee -l --label -m --milestone -p --project -r --reviewer -A --author --add-label --remove-label --add-assignee --remove-assignee --add-reviewer --remove-reviewer --add-project --remove-project --subject --match-head-commit --branch -n --name --issue-repo --base-branch --branch-repo".split(
    " ",
  ),
);

/** The PR a create call opened, from the URL in its output, as made by the thread. */
function createdPr(result: string): FoundLink | null {
  const m = FIRST_GITHUB_URL.exec(result);
  return m && m[3].toLowerCase() === "pull" ? { ...githubUrlLink(m), role: "implementing", upgrades: true } : null;
}

/** A submission also reports existing layers. Only its creation receipts identify new PRs. */
function stackCreatedPrs(result: string, args: string[]): FoundLink[] {
  const state = args.includes("--open") ? "open" : args.includes("--auto") ? "draft" : undefined;
  const receipt = /^[ \t]*✓ Created PR #([1-9]\d*) \(https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/\1\) for \S+[ \t]*$/gm;
  return Array.from(stripVTControlCharacters(result).matchAll(receipt), ([, number, repo]) => ({
    ...githubLink(repo, "github-pr", number), role: "implementing", upgrades: true, state,
  }));
}

function ghCommandLinks(command: string, result: string, ctx: LinkContext): FoundLink[] {
  const links: FoundLink[] = [];
  const submissions: string[][] = [];
  for (const words of shellCommands(command)) {
    // gh must be the command itself (after any VAR=value assignments), not an argument to echo, say.
    const at = words.findIndex((w) => !/^\w+=/.test(w));
    if (at < 0 || !(words[at] === "gh" || words[at].endsWith("/gh"))) continue;
    const [group, sub] = [words[at + 1], words[at + 2]];
    if (group === "stack" && sub === "submit") {
      const args = words.slice(at + 3);
      if (!args.includes("--help") && !args.includes("-h")) submissions.push(args);
      continue;
    }
    if (group !== "pr" && group !== "issue") continue;
    // GH_REPO=owner/repo gh … picks the repository like -R does.
    const envRepo = words.slice(0, at).find((w) => w.startsWith("GH_REPO="))?.slice("GH_REPO=".length);
    if (group === "pr" && sub === "create") {
      const pr = createdPr(result);
      // A PR just opened is open, or a draft: knowing that lets a merge seen later count as one.
      if (pr) links.push({ ...pr, state: hasFlag(words.slice(at + 3), "-d", "--draft") ? "draft" : "open" });
      continue;
    }
    // `gh issue develop --list` only lists an issue's branches; its -l is --list, not --label.
    const listing = group === "issue" && sub === "develop" && words.slice(at + 3).some((w) => w === "-l" || w === "--list");
    const role = listing ? "reviewing" : (group === "pr" ? GH_PR_ROLES : GH_ISSUE_ROLES)[sub];
    if (!role) continue;
    let repo = envRepo !== undefined ? ghRepoArg(envRepo) : ctx.repo;
    let target: string | undefined;
    for (let i = at + 3; i < words.length; i++) {
      const w = words[i];
      const inline = /^(?:--repo=|-R=?)(.+)$/.exec(w);
      if (inline) {
        repo = ghRepoArg(inline[1]);
        continue;
      }
      if (w === "-R" || w === "--repo") {
        repo = ghRepoArg(words[++i] ?? "");
        continue;
      }
      if (GH_VALUE_FLAGS.has(w) && !(listing && w === "-l")) {
        i++;
        continue;
      }
      if (w.startsWith("-")) continue;
      target ??= w;
    }
    if (!target) continue; // The current branch's PR: PR 4 finds that from the branch.
    const kind = group === "pr" ? "github-pr" : "github-issue";
    const url = GITHUB_URL_TARGET.exec(target);
    const n = /^#?(\d+)$/.exec(target)?.[1];
    // Editing, readying or merging a PR, or making a branch for an issue, is working on it.
    const upgrades = role === "implementing";
    if (url) links.push({ ...githubUrlLink(url), role, upgrades });
    else if (n && repo) links.push({ ...githubLink(repo, kind, n), role, upgrades });
    // Anything else is a branch name, which says nothing about which PR without asking GitHub.
  }
  // A view in the same shell command can describe a different layer. Apply its details
  // before adding newly created stack PRs.
  if (links.length === 1) Object.assign(links[0], githubDetails(result));
  if (submissions.length) {
    // With multiple submissions we cannot attribute individual creation lines to flags.
    const created = stackCreatedPrs(result, submissions.length === 1 ? submissions[0] : []);
    return [...created, ...links];
  }
  return links;
}

/** Whether a gh command's arguments include one of these flags (not as the value of another flag). */
function hasFlag(args: string[], ...flags: string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    if (flags.includes(args[i])) return true;
    if (GH_VALUE_FLAGS.has(args[i])) i++;
  }
  return false;
}

/** "owner/repo" from gh's -R value ("owner/repo", "github.com/owner/repo" or a URL), or null for another host. */
function ghRepoArg(value: string): string | null {
  const parts = value.replace(/^https?:\/\//, "").replace(/\.git$/, "").split("/").filter(Boolean);
  if (parts.length === 2) return `${parts[0]}/${parts[1]}`;
  if (parts.length === 3 && /^(www\.)?github\.com$/i.test(parts[0])) return `${parts[1]}/${parts[2]}`;
  return null;
}

/**
 * The simple commands in a shell command line, each as its words with quotes removed. Enough to find
 * `gh` invocations in what agents write (`cd x && gh pr view 12 --json title`), not a full shell parser.
 * Heredoc bodies (`cat > body.md <<'EOF'` … `EOF`) and comments are text, not commands, so they're
 * skipped. Commands in `$(…)` count, inside double quotes too (`--body "$(cat <<'EOF' …)"`).
 */
export function shellCommands(line: string): string[][] {
  const commands: string[][] = [];
  scanCommands(line, 0, false, commands);
  return commands;
}

/**
 * Adds the commands in `line` from `from` to `commands`, up to the end or, when `nested`, the `)`
 * that closes the `$(` before `from`. Returns the index after where it stopped.
 */
function scanCommands(line: string, from: number, nested: boolean, commands: string[][]): number {
  let words: string[] = [];
  let word: string | null = null;
  /** Heredocs started on the current line, whose bodies begin after its newline, in order. */
  let heredocs: { delimiter: string; stripTabs: boolean }[] = [];
  /** Open parentheses, and how many were open when arithmetic (`$((…))`, `((…))`) began, or -1 outside it. */
  let depth = 0;
  let arithmeticAt = -1;
  /** Commands in a double-quoted `$(…)`, added after the command it's part of. */
  const inner: string[][] = [];
  const endWord = () => {
    if (word !== null) words.push(word);
    word = null;
  };
  const endCommand = () => {
    endWord();
    if (words.length) commands.push(words);
    commands.push(...inner.splice(0));
    words = [];
  };
  for (let i = from; i < line.length; i++) {
    const c = line[i];
    if (c === "'") {
      const end = line.indexOf("'", i + 1);
      word = (word ?? "") + line.slice(i + 1, end < 0 ? line.length : end);
      i = end < 0 ? line.length : end;
    } else if (c === '"') {
      let j = i + 1;
      let text = "";
      while (j < line.length && line[j] !== '"') {
        if (line[j] === "$" && line[j + 1] === "(" && line[j + 2] !== "(") {
          // A command substitution, which can hold quotes and heredocs of its own.
          const end = scanCommands(line, j + 2, true, inner);
          text += line.slice(j, end);
          j = end;
          continue;
        }
        if (line[j] === "\\" && j + 1 < line.length) j++;
        text += line[j++];
      }
      word = (word ?? "") + text;
      i = j;
    } else if (c === "\\" && i + 1 < line.length) {
      if (line[i + 1] !== "\n") word = (word ?? "") + line[i + 1];
      i++;
    } else if (c === "#" && word === null && line[i - 1] !== ")" && line[i - 1] !== "`") {
      // A comment, unless the `#` goes on a word that a `$(…)` or `…` began (`$(date)#x`).
      const newline = line.indexOf("\n", i);
      i = (newline < 0 ? line.length : newline) - 1;
    } else if (c === "<" && line.startsWith("<<<", i)) {
      // A here-string, not a heredoc: its word is read as usual.
      endWord();
      i += 2;
    } else if (c === "<" && line[i + 1] === "<" && arithmeticAt < 0) {
      // A heredoc (`<<WORD`, `<<-WORD`). In arithmetic, `<<` is a shift.
      endWord();
      const stripTabs = line[i + 2] === "-";
      const heredoc = heredocDelimiter(line, i + (stripTabs ? 3 : 2));
      if (heredoc.delimiter) heredocs.push({ delimiter: heredoc.delimiter, stripTabs });
      i = heredoc.end - 1;
    } else if (c === "\n") {
      endCommand();
      i = skipHeredocBodies(line, i + 1, heredocs) - 1;
      heredocs = [];
    } else if ((c === "$" && line.startsWith("((", i + 1)) || (c === "(" && line[i + 1] === "(")) {
      endCommand();
      if (arithmeticAt < 0) arithmeticAt = depth;
      depth += 2;
      i += c === "$" ? 2 : 1;
    } else if (c === "(" || (c === "$" && line[i + 1] === "(")) {
      endCommand();
      depth++;
      if (c === "$") i++;
    } else if (c === ")") {
      endCommand();
      if (depth === 0 && nested) return i + 1;
      depth = Math.max(0, depth - 1);
      if (depth <= arithmeticAt) arithmeticAt = -1;
    } else if (c === ";" || c === "&" || c === "|" || c === "`") {
      endCommand();
    } else if (c === " " || c === "\t") {
      endWord();
    } else {
      word = (word ?? "") + c;
    }
  }
  endCommand();
  return line.length;
}

/**
 * A heredoc's delimiter word, starting at `from` (after `<<` or `<<-`), with its quotes removed
 * (`'EOF'`, `"EOF"` and `\EOF` are all "EOF"), and the index just after it. "" if there's no word.
 */
function heredocDelimiter(line: string, from: number): { delimiter: string; end: number } {
  let i = from;
  while (line[i] === " " || line[i] === "\t") i++;
  let delimiter = "";
  while (i < line.length && !/[\s;&|<>()`]/.test(line[i])) {
    const c = line[i];
    if (c === "'" || c === '"') {
      const close = line.indexOf(c, i + 1);
      const end = close < 0 ? line.length : close;
      delimiter += line.slice(i + 1, end);
      i = end + 1;
    } else if (c === "\\" && i + 1 < line.length) {
      delimiter += line[i + 1];
      i += 2;
    } else {
      delimiter += c;
      i++;
    }
  }
  return { delimiter, end: Math.min(i, line.length) };
}

/**
 * The index after the bodies of these heredocs, which start at `from` and follow each other, each
 * ending at a line that is exactly its delimiter (after leading tabs, for `<<-`), or at the end.
 */
function skipHeredocBodies(line: string, from: number, heredocs: { delimiter: string; stripTabs: boolean }[]): number {
  let at = from;
  for (const { delimiter, stripTabs } of heredocs) {
    while (at < line.length) {
      const newline = line.indexOf("\n", at);
      const end = newline < 0 ? line.length : newline;
      const text = line.slice(at, end);
      at = end + 1;
      if ((stripTabs ? text.replace(/^\t+/, "") : text) === delimiter) break;
    }
  }
  return Math.min(at, line.length);
}

function parseJson(text: string): Record<string, unknown> | null {
  try {
    const value = JSON.parse(text);
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

/**
 * A GitHub PR's or issue's title and state, from `gh … view` (JSON with --json, or its plain
 * "title:\t…" lines when not on a terminal) or a GitHub MCP read. Empty when the output has neither.
 */
export function githubDetails(output: string): { title?: string; state?: GitHubState } {
  const json = parseJson(output.trim());
  const fields: Record<string, unknown> = json ?? {};
  if (!json) {
    for (const line of output.split("\n").slice(0, 20)) {
      const m = /^(title|state|draft):\t(.*)$/.exec(line);
      if (m) fields[m[1]] = m[2] === "true" ? true : m[2] === "false" ? false : m[2];
    }
  }
  return githubFields(fields);
}

/**
 * A GitHub issue's or PR's title and state from its fields, as gh's JSON, GitHub's GraphQL or REST
 * API, or the GitHub MCP name them. Empty when it has neither.
 */
export function githubFields(fields: Record<string, unknown>): { title?: string; state?: GitHubState } {
  const out: { title?: string; state?: GitHubState } = {};
  if (typeof fields.title === "string" && fields.title.trim()) out.title = fields.title.trim();
  const state = typeof fields.state === "string" ? fields.state.toLowerCase() : null;
  if (fields.merged === true || state === "merged" || (state === "closed" && typeof fields.merged_at === "string")) out.state = "merged";
  else if (state === "closed") out.state = "closed";
  else if (state === "open") out.state = fields.isDraft === true || fields.draft === true ? "draft" : "open";
  return out;
}

/** A Jira ticket's summary and status from a tool result in Jira's REST shape, if it's one. */
function jiraDetails(output: string): { title?: string; state?: string } {
  const json = parseJson(output.trim());
  const fields = json?.fields && typeof json.fields === "object" ? (json.fields as Record<string, unknown>) : null;
  if (!fields) return {};
  const status = fields.status && typeof fields.status === "object" ? (fields.status as Record<string, unknown>).name : undefined;
  return {
    ...(typeof fields.summary === "string" && fields.summary.trim() ? { title: fields.summary.trim() } : {}),
    ...(typeof status === "string" && status ? { state: status } : {}),
  };
}

/** GitHub MCP tools that read one issue: get_issue, get_issue_comments, issue_read. */
const ISSUE_READ_TOOL = /^(?:get_issue|issue_read)/;

/** GitHub MCP calls on one PR or issue (owner, repo and a number in the input), and the PR create_pull_request made. */
function githubMcpLinks(tool: string, input: Record<string, unknown>, result: string): FoundLink[] {
  // Exact names: create_pull_request_review and update_pull_request_branch are review work.
  if (tool === "create_pull_request") {
    const pr = createdPr(result);
    return pr ? [{ ...pr, ...githubDetails(result) }] : [];
  }
  const { owner, repo } = input;
  const pr = input.pullNumber ?? input.pull_number;
  const issue = input.issue_number ?? input.issueNumber;
  const n = pr ?? issue;
  if (typeof owner !== "string" || typeof repo !== "string" || !/^\d+$/.test(String(n ?? ""))) return [];
  const isPr = pr !== undefined || tool.includes("pull");
  // Reading an issue is "reviewing" at most, as with `gh issue view`; filing, editing, commenting on
  // or assigning issues is triage, so it doesn't link (add_issue_comment works on PRs too, and says
  // nothing about working on one either). The MCP has nothing like `gh issue develop`.
  if (!isPr && !ISSUE_READ_TOOL.test(tool)) return [];
  // Reading or reviewing a PR is review; merging or editing it is working on it.
  const changesPr = isPr && (tool === "merge_pull_request" || tool === "update_pull_request");
  const role: LinkRole = changesPr ? "implementing" : "reviewing";
  return [{ ...githubLink(`${owner}/${repo}`, isPr ? "github-pr" : "github-issue", String(n)), role, upgrades: changesPr, ...githubDetails(result) }];
}

// Merging

/**
 * How a link found again (or added by hand) changes what the thread has. Facts (a "#12" turning out
 * to be a PR, a URL, a title or state) are filled in from any source. Beyond that, nimis's own
 * detection ("auto") only adds new links and, on a sign that the thread made or changed the item
 * (`upgrades`), upgrades an auto link from reviewing to implementing; it never downgrades, never
 * touches a link the user or an agent set, and never brings back one that was removed. A user or
 * agent adding it takes it over: it's theirs, with their role if they gave one, and back if it was
 * removed. `change` is "added" for a new or revived link, null if nothing changed.
 */
export function mergeLink(
  existing: LinkRecord | undefined,
  found: FoundLink,
  source: LinkSource,
  fresh: { id: string; threadId: string; now: number },
): { record: LinkRecord; change: "added" | "updated" | null } {
  if (!existing) {
    return {
      record: {
        id: fresh.id,
        threadId: fresh.threadId,
        kind: found.kind,
        ref: found.ref,
        url: found.url,
        role: found.role ?? "implementing",
        source,
        title: found.title ?? null,
        state: found.state ?? null,
        pr: found.pr ?? null,
        createdAt: fresh.now,
        updatedAt: fresh.now,
        dismissed: false,
      },
      change: "added",
    };
  }
  if (source === "auto" && existing.dismissed) return { record: existing, change: null };
  const next: LinkRecord = { ...existing };
  if (found.kind === "github-pr" && existing.kind === "github-issue") {
    next.kind = "github-pr";
    next.url = found.url ?? existing.url;
  }
  if (!next.url && found.url) next.url = found.url;
  if (found.title) next.title = found.title;
  if (found.state) next.state = found.state;
  // Kept as it was when GitHub says the same, so an unchanged status isn't a change.
  if (found.pr !== undefined && JSON.stringify(found.pr) !== JSON.stringify(existing.pr)) next.pr = found.pr;
  if (source === "auto") {
    if (found.upgrades && existing.source === "auto" && existing.role === "reviewing" && found.role === "implementing") next.role = "implementing";
  } else {
    next.source = source;
    if (found.role) next.role = found.role;
    // Not looked at while it was removed: the next look starts afresh.
    if (existing.dismissed && found.pr === undefined) next.pr = null;
    next.dismissed = false;
  }
  if (next.role !== "reviewing" || next.state === "merged") delete next.reviewHead;
  const changed = (Object.keys(next) as (keyof LinkRecord)[]).some((k) => next[k] !== existing[k]);
  if (!changed) return { record: existing, change: null };
  next.updatedAt = fresh.now;
  return { record: next, change: existing.dismissed ? "added" : "updated" };
}
