// Finding the GitHub issues and PRs and Jira tickets a thread works on or reviews, and deciding how a
// new sighting changes a link the thread already has. Pure functions, so they're tested on their own;
// the backend feeds them new threads' prompts, tool calls with their results, and branch names.

import { stripVTControlCharacters } from "node:util";
export { githubLink, parseGitHubRef } from "@shared/links";
import { githubLink, parseGitHubRef, GITHUB_URL_SOURCE, GITHUB_URL_TARGET, JIRA_URL_SOURCE, JIRA_URL_TARGET } from "@shared/links";
import type { GitHubState, LinkKind, LinkRole, LinkSource, PrStatus, ThreadLink } from "@shared/types";
import { isOpenPr } from "@shared/readyMerges";
import { prIdentity } from "@shared/workDecision";
import { ownWords } from "@shared/messageRefs";
import { parseSenderNote } from "@shared/threadRefs";
import type { Remote } from "./git";

/** What a message itself asks for, without the note naming its sender or the messages it quotes. */
export const ownRequest = (text: string) => ownWords(parseSenderNote(text)?.text ?? text, "").trim();

// Match explicit requests to pause conflict resolution for a single PR.
export function scopedConflictPause(text: string) {
  const words = ownWords(text, "").trim().replace(/\s+/g, " ").toLowerCase();
  const match = /^(?:please )?(?:pause conflict resolution|stop resolving conflicts)(?: on| for)? ([\w.-]+\/[\w.-]+#\d+)[.!]?$/.exec(words)
    ?? /^(?:please )?(?:stop|hold) \w+(?: on| for)? ([\w.-]+\/[\w.-]+#\d+) and (?:pause conflict resolution|stop resolving conflicts)(?: on that PR)?[.!]?$/i.exec(words);
  if (match) return { pr: prIdentity(match[1])! };
}

export function holdsPrWork(text: string): boolean {
  return /^(?:stop|hold|pause|do not push|don['’]t push|stop resolving conflicts|pause conflict resolution)[.!]?$/i.test(ownRequest(text));
}

const LEAD_IN = "\\W*(?:(?:ok(?:ay)?|alright|yes|yeah|yep|no|nah|oh|hmm|great|good|perfect|cool|fine|well|right|whoa|hey|sorry|claude|codex|please|pls|just|actually|so|now|thanks|let's|i said|i think|i want to|(?:can|could|would|will) you|can we|(?:we|you) (?:can|should|must|need to|have to)|i (?:need|want) you to)\\b\\W*)*";
const OPENS_WITH_STOP = new RegExp(`^${LEAD_IN}(?:(?:stop|hold|pause|wait|halt|cancel|abort|quit|enough|that(?:'s| is) (?:enough|all|it)|forget it|everyone stop|hang on|one (?:sec|second|moment)|not (?:yet|now)|no more|do nothing|never ?mind|nvm|leave (?:it|this|that) (?:alone|for now))\\b`
  + "|(?:don't|dont|do not) (?:(?:do|touch|start|run|change|make) (?:any|it\\b|that\\b|this\\b)|resume|continue|proceed|go|work|commit|rebase|merge|push|ship|land)|(?:no|nope|don't|dont|do not|leave it|thanks|thank you|thx)[.!\\s]*$)", "i");
/** A whole sentence that only asks to stop or wait, unlike "Wait for CI, then ship it" or "Cancel button should be red". */
const CALLS_OFF_WORK = new RegExp(`^(?:${LEAD_IN}(?:stop|hold|pause|wait|halt|cancel|abort|quit|enough|that(?:'s| is) enough|forget it|hang on|do nothing|never ?mind|nvm|(?:don't|dont|do not) (?:do anything|resume|continue|proceed|go on|work))`
  + "(?:,? (?:it|this|that|now|here|everything|anything|all|else|more|work|working|off|on|for now|doing (?:it|this|that)|please|thanks|thank you|claude|codex))*\\s*(?:[.!]|$)|/clear(?:\\s|$))", "i");
const NOT = "(?:(?:don't|dont|do not|never|shouldn't|should not|mustn't|must not)(?: need to| want you to)?|no need to)";
// Not "fix it when users don't push the button".
const SUBJECT = "(?<!\\b(?:we|they|users|people) )";
const CONFLICTS = "(?:(?:the|any|these|those|merge|base|automatic|pr) ){0,3}conflicts?";
const FIX = "(?:resolv|fix|merg|handl|touch|resum)\\w* ";
const REFUSES_FIXES = new RegExp([
  // Not a rule about where, what or when to push, like "never push to main".
  `${SUBJECT}\\b(?:${NOT} (?:\\w+ or )?push|(?:without|no|avoid) pushing)\\b(?! (?:(?:(?:it|this|anything|directly|straight) )*(?:to|on) (?:the )?\`?(?:origin[/ ])?(?:main|master)\\b|-|(?:the |any )?(?:secrets|credentials|\\.env)\\b|(?:it )?(?:without (?:running|testing)|until (?:(?:the|all|ci|unit|tests?|checks?|build|lint) )+(?:pass|succeed|is|are))))`,
  "\\bno push(?=[.,;!]|$| (?:yet|please|for)\\b)",
  "\\bconflict resolution (?:paused|off)\\b",
  // Not "make sure there are no conflicts".
  `\\bno (?:(?:merge|base|automatic|pr) )*conflict (?:resolution|resolving|fixing)\\b|\\bno (?:resolving|fixing|merging|handling|touching) ${CONFLICTS}\\b`,
  `${SUBJECT}\\b(?:${NOT}|i'll|i will) (?:try to |automatically |auto-?)?${FIX}${CONFLICTS}\\b`,
  `(?<!${NOT} )\\b(?:stop|pause|avoid|leave|ignore|skip|disable|turn off) (?:trying to |automatically )?(?:${FIX})?${CONFLICTS}\\b`,
].join("|"), "i");
/** Commands that give the agent no work. */
const INFO_COMMAND = /^\/(?:clear|compact|context|cost|help|status|usage)(?:\s|$)/i;
const plain = (text: string) => ownRequest(text).replaceAll("’", "'");

/** Whether a message rules out resolving conflicts, or pushing, which that does, for the work to come too. A question doesn't. */
export const refusesFixes = (text: string): boolean => REFUSES_FIXES.test(plain(text)) && !plain(text).endsWith("?");

/**
 * Whether a message gives a thread work, which lifts a stop. Lifting one can start paid turns, so one that
 * opens by asking to stop or wait never does, whatever follows: words can't tell "stop, thanks" from "stop, fix this".
 */
export function givesWork(text: string): boolean {
  const words = plain(text);
  return !OPENS_WITH_STOP.test(words) && !REFUSES_FIXES.test(words) && !INFO_COMMAND.test(words);
}

/** Whether a message calls off what the thread was doing: it opens with nothing but a request to stop or wait, or clears the conversation. */
export const callsOffWork = (text: string): boolean => CALLS_OFF_WORK.test(plain(text));

/** States of a linked issue or PR. One that isn't known yet (null) is in neither. */
export const OPEN_STATES = new Set<string | null>(["open", "draft"]);
export const DONE_STATES = new Set<string | null>(["merged", "closed"]);

/** The PRs a thread implements that aren't known to be done. */
export const openWork = (links: readonly ThreadLink[]): ThreadLink[] =>
  links.filter(isOpenPr);

/** A link as found in a prompt, tool call, branch name or target typed by hand, before it's stored. */
export interface FoundLink {
  kind: LinkKind;
  ref: string;
  url: string | null;
  /** Left out by a target typed by hand without a role. */
  role?: LinkRole;
  /**
   * The thread made or changed the item (`gh pr create`, `gh pr edit`, a merge, its branch's PR), which
   * is strong enough to upgrade nimis's own "reviewing" link to "implementing", or to bring back a link
   * nimis itself removed (see mergeLink). A read never is (see existingOnly).
   */
  upgrades?: boolean;
  /** A successful creation receipt in this thread, never a mention, read or edit. */
  created?: boolean;
  /**
   * The thread only read the item (`gh pr view`, an MCP read), which says nothing about what it works
   * on: this fills in details (a title, a state, an issue turning out to be a PR) on a link the thread
   * already has, and never adds one or changes its role.
   */
  existingOnly?: boolean;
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
}

/** What one message or tool call showed: links, and the Jira site if it named one. */
export interface Detection {
  links: FoundLink[];
  jiraSite: string | null;
}

/** A stored link, including one the user or an agent removed (which nimis keeps so it isn't linked again). */
export type LinkRecord = ThreadLink & { dismissed: boolean };

const FIRST_GITHUB_URL = new RegExp(GITHUB_URL_SOURCE, "i");
const GITHUB_URLS = new RegExp(GITHUB_URL_SOURCE, "gi");
const FIRST_JIRA_URL = new RegExp(JIRA_URL_SOURCE);
const ATLASSIAN_SITE = /https:\/\/([a-z0-9][a-z0-9-]*)\.atlassian\.net(?![\w.-])/i;
const JIRA_KEY = /^[A-Z][A-Z0-9_]+-\d+$/;
/**
 * Prefixes that look like Jira keys but are standards and versions ("UTF-8", "SHA-256"). Only matters
 * for keys found in branch names; a key typed as a link target, or read through Jira's tools, is always one.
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

/** How a GitHub command or tool call sees its PR or issue: changing it links it, reading it only fills in details. */
function sighting(changes: boolean): Partial<FoundLink> {
  return changes ? { role: "implementing", upgrades: true } : { existingOnly: true };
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

/**
 * One link for each ref (refs are compared ignoring case), where it first comes: the first one, unless
 * that one only reads the item and a later one works on it (`gh pr view 12 && gh pr merge 12`).
 */
function unique(links: FoundLink[]): FoundLink[] {
  const kept = new Map<string, FoundLink>();
  for (const l of links) {
    const key = l.ref.toLowerCase();
    const first = kept.get(key);
    if (!first) kept.set(key, l);
    else if (first.existingOnly && !l.existingOnly) kept.set(key, { ...first, ...l, existingOnly: undefined });
  }
  return [...kept.values()];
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
 * The link a new thread's prompt names, if another thread's agent wrote it (it ends with
 * withSenderNote's note) and didn't pass create_thread's `links`: its first GitHub or Jira URL,
 * outside code, which is the main reference agents give first. A PR is "reviewing" when that URL's
 * sentence asks for a review, otherwise "implementing", as are issues and tickets. Everything else
 * an agent's prompt names is usually related or background work, so it isn't linked; an agent that
 * wants more links makes them itself (create_thread's `links`, the link tool).
 *
 * A prompt the user typed links nothing: it mentions work as often as it asks for it. Either way
 * the Jira site a URL names is learnt.
 */
export function linksInPrompt(text: string): Detection {
  const sent = parseSenderNote(text);
  // What a quoted message links to says nothing about what this one asks for.
  const body = ownRequest(text);
  const jiraSite = findJiraSite(body);
  if (!sent) return { links: [], jiraSite };
  // Code is quoted material (an example URL, a log, a command), not what the message asks for.
  const prose = withoutCode(body);
  const github = FIRST_GITHUB_URL.exec(prose);
  const jira = FIRST_JIRA_URL.exec(prose);
  if (github && (!jira || github.index < jira.index)) {
    const link: FoundLink = { ...githubUrlLink(github), role: "implementing" };
    // An agent's prompt is long and structured, so only the sentence with the link says what it's for.
    // "Review" counts only outside URLs, and "ready for review" says what to make, not to review.
    const reviewing = blank(blank(prose, URLS), READY_FOR_REVIEW);
    if (link.kind === "github-pr" && REVIEW_WORD.test(reviewing.slice(...sentenceAround(prose, github.index)))) link.role = "reviewing";
    return { links: [link], jiraSite };
  }
  return { links: jira ? [{ ...jiraUrlLink(jira), role: "implementing" }] : [], jiraSite };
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

/** What a target typed by hand links (see parseLinkTarget); throws, saying why, if it's none. */
export function mustLinkTarget(target: string, ctx: LinkContext): FoundLink {
  const found = parseLinkTarget(target, ctx);
  if (found) return found;
  if (!ctx.repo && /^#\d+$/.test(target.trim())) {
    throw new Error(`This project has no GitHub remote to look up ${target.trim()} in. Use owner/repo${target.trim()} or the URL.`);
  }
  throw new Error(`"${target.trim()}" isn't a GitHub issue or PR, or a Jira ticket. Use a URL, owner/repo#12, #12 or a key like ABC-123.`);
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
 * one PR or issue, PRs created individually or by a stack submission, GitHub MCP calls on one PR or
 * issue, and Atlassian MCP calls on one ticket. Of the GitHub ones, only making or changing a PR, or
 * making a branch for an issue, links it; reading one only fills in details (see
 * FoundLink.existingOnly). Only an Atlassian call teaches the Jira site: other output (a README, a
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

/**
 * What a gh command on one PR or issue says about it. "implementing": the thread works on it, so it's
 * linked (or a "reviewing" link nimis made is upgraded). "read": the thread looked at it, which is as
 * often for context (precedent, a base PR, related work) as for review, so it only fills in the title
 * and state of a link the thread already has. Filing, editing, commenting on or closing issues is
 * triage, which says nothing about what the thread works on, so those aren't looked at.
 */
type GhAction = "implementing" | "read";
const GH_PR_ACTIONS: Record<string, GhAction> = {
  view: "read",
  checkout: "read",
  diff: "read",
  review: "read",
  comment: "read",
  checks: "read",
  edit: "implementing",
  ready: "implementing",
  merge: "implementing",
};
const GH_ISSUE_ACTIONS: Record<string, GhAction> = {
  view: "read",
  develop: "implementing",
};
/** gh flags that take a value, so the value isn't read as the PR or issue. */
const GH_VALUE_FLAGS = new Set(
  "-R --repo -b --body -F --body-file -t --title --json -q --jq -T --template -B --base -H --head -a --assignee -l --label -m --milestone -p --project -r --reviewer -A --author --add-label --remove-label --add-assignee --remove-assignee --add-reviewer --remove-reviewer --add-project --remove-project --subject --match-head-commit --branch -n --name --issue-repo --base-branch --branch-repo".split(
    " ",
  ),
);

/**
 * The PR a create call opened, as made by the thread: the last PR URL in its output, which is the one
 * `gh pr create` prints when it's done (an earlier command on the same line, like a `gh pr view`, can
 * print another).
 */
export function createdPr(result: string): FoundLink | null {
  const m = Array.from(result.matchAll(GITHUB_URLS)).filter((u) => u[3].toLowerCase() === "pull").at(-1);
  return m ? { ...githubUrlLink(m), role: "implementing", upgrades: true } : null;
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
  // Link detection also considers nested and conditional commands. Only
  // the last outer command in a simple success chain can prove creation.
  const commands: string[][] = [];
  const chain: CreationChain = {};
  scanCommands(command, 0, false, commands, chain);
  const final = chain.ambiguous ? undefined : chain.last;
  let submitted = false;
  for (const words of commands) {
    // gh must be the command itself (after any VAR=value assignments), not an argument to echo, say.
    const at = words.findIndex((w) => !/^\w+=/.test(w));
    if (at < 0 || !(words[at] === "gh" || words[at].endsWith("/gh"))) continue;
    const [group, sub] = [words[at + 1], words[at + 2]];
    if (group === "stack" && sub === "submit") {
      const args = words.slice(at + 3);
      if (!args.includes("--help") && !args.includes("-h")) {
        submissions.push(args);
        if (words === final && !args.includes("--dry-run")) submitted = true;
      }
      continue;
    }
    if (group !== "pr" && group !== "issue") continue;
    // GH_REPO=owner/repo gh … picks the repository like -R does.
    const envRepo = words.slice(0, at).find((w) => w.startsWith("GH_REPO="))?.slice("GH_REPO=".length);
    if (group === "pr" && sub === "create") {
      const pr = createdPr(result);
      // A PR just opened is open, or a draft: knowing that lets a merge seen later count as one.
      const args = words.slice(at + 3);
      // A URL elsewhere in the output can be another command's. Require
      // the final create command's own receipt before scheduling a turn.
      const created = words === final && !hasFlag(args, "-h", "--help", "--dry-run", "-w", "--web")
        && stripVTControlCharacters(result).trim().split(/\r?\n/).at(-1) === pr?.url;
      if (pr) links.push({ ...pr, created, state: hasFlag(args, "-d", "--draft") ? "draft" : "open" });
      continue;
    }
    // `gh issue develop --list` only lists an issue's branches; its -l is --list, not --label.
    const listing = group === "issue" && sub === "develop" && words.slice(at + 3).some((w) => w === "-l" || w === "--list");
    const action = listing ? "read" : (group === "pr" ? GH_PR_ACTIONS : GH_ISSUE_ACTIONS)[sub];
    if (!action) continue;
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
    const seen = sighting(action === "implementing");
    if (url) links.push({ ...githubUrlLink(url), ...seen });
    else if (n && repo) links.push({ ...githubLink(repo, kind, n), ...seen });
    // Anything else is a branch name, which says nothing about which PR without asking GitHub.
  }
  // A view in the same shell command can describe a different layer. Apply its details
  // before adding newly created stack PRs.
  if (links.length === 1) Object.assign(links[0], githubDetails(result));
  if (submissions.length) {
    // With multiple submissions we cannot attribute individual creation lines to flags.
    const created = stackCreatedPrs(result, submissions.length === 1 ? submissions[0] : []);
    if (submitted) for (const row of created) row.created = true;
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

interface CreationChain { last?: string[]; ambiguous?: boolean }

/**
 * Adds the commands in `line` from `from` to `commands`, up to the end or, when `nested`, the `)`
 * that closes the `$(` before `from`. Returns the index after where it stopped.
 */
function scanCommands(line: string, from: number, nested: boolean, commands: string[][], chain?: CreationChain): number {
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
    if (words.length) {
      commands.push(words);
      if (chain) {
        // A prior read, early exit or control-flow construct can make
        // successful command output ambiguous. Allow routine setup only.
        const prior = chain.last;
        if (prior && prior[0] !== "cd" && !(prior[0] === "git" && prior[1] === "push")) chain.ambiguous = true;
        chain.last = words;
      }
    }
    commands.push(...inner.splice(0));
    words = [];
  };
  for (let i = from; i < line.length; i++) {
    const c = line[i];
    // Ignore quoted text, comments and heredocs as below. A pipeline,
    // fallback, subshell or background job can print a different URL.
    if (chain && ((c === ";" && line.slice(i + 1).trim()) || "|()`".includes(c) || (c === "&" && line[i - 1] !== "&" && line[i + 1] !== "&"))) chain.ambiguous = true;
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
    const url = parseJson(result.trim())?.html_url;
    const pr = createdPr(typeof url === "string" ? url : result);
    return pr ? [{ ...pr, created: !!url && url === pr.url, ...githubDetails(result) }] : [];
  }
  const { owner, repo } = input;
  const pr = input.pullNumber ?? input.pull_number;
  const issue = input.issue_number ?? input.issueNumber;
  const n = pr ?? issue;
  if (typeof owner !== "string" || typeof repo !== "string" || !/^\d+$/.test(String(n ?? ""))) return [];
  const isPr = pr !== undefined || tool.includes("pull");
  // Reading an issue only fills in details, as with `gh issue view`; filing, editing, commenting on
  // or assigning issues is triage, so it isn't looked at (add_issue_comment works on PRs too, and says
  // nothing about working on one either). The MCP has nothing like `gh issue develop`.
  if (!isPr && !ISSUE_READ_TOOL.test(tool)) return [];
  // Reading or reviewing a PR only fills in details (see GhAction); merging or editing it is working on it.
  const changesPr = isPr && (tool === "merge_pull_request" || tool === "update_pull_request");
  const seen = sighting(changesPr);
  return [{ ...githubLink(`${owner}/${repo}`, isPr ? "github-pr" : "github-issue", String(n)), ...seen, ...githubDetails(result) }];
}

// Merging

/**
 * How a link found again (or added by hand) changes what the thread has. Facts (a "#12" turning out
 * to be a PR, a URL, a title or state) are filled in from any source. Beyond that, nimis's own
 * detection ("auto") only adds new links and, on a sign that the thread made or changed the item
 * (`upgrades`), upgrades an auto link from reviewing to implementing, or brings back as implementing
 * one nimis itself removed; it never downgrades, never touches a link the user or an agent set, and
 * never brings back one they removed. A user or
 * agent adding it takes it over: it's theirs, with their role if they gave one, and back if it was
 * removed. `change` is "added" for a new or revived link, null if nothing changed. A sighting that
 * only fills in details (`existingOnly`) changes nothing without a link to fill in: `record` is null.
 */
export function mergeLink(
  existing: LinkRecord | undefined,
  found: FoundLink,
  source: LinkSource,
  fresh: { id: string; threadId: string; now: number },
): { record: LinkRecord | null; change: "added" | "updated" | null } {
  if (found.existingOnly && !existing) return { record: null, change: null };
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
  // Removed by a person, it stays removed. Removed by nimis itself (a link it no longer makes, or one
  // GitHub didn't know), it comes back once the thread shows it works on it.
  const revives = existing.dismissed && existing.source === "auto" && found.upgrades && found.role === "implementing";
  if (source === "auto" && existing.dismissed && !revives) return { record: existing, change: null };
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
  if (revives) {
    next.role = "implementing";
    next.dismissed = false;
    if (found.pr === undefined) next.pr = null;
  } else if (source === "auto") {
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
