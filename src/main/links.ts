// Finding the GitHub issues and PRs and Jira tickets a thread works on or reviews, and deciding how a
// new sighting changes a link the thread already has. Pure functions, so they're tested on their own;
// the backend feeds them user messages, tool calls with their results, and branch names.

import type { LinkKind, LinkRole, LinkSource, ThreadLink } from "@shared/types";

/** A link as found in a message, tool call or target typed by hand, before it's stored. */
export interface FoundLink {
  kind: LinkKind;
  ref: string;
  url: string | null;
  /** Left out by a target typed by hand without a role. */
  role?: LinkRole;
  title?: string;
  state?: string;
}

/** What links are resolved against. */
export interface LinkContext {
  /** The project's GitHub repository ("owner/repo", from its origin remote), or null. */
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

const GITHUB_URL = /https?:\/\/(?:www\.)?github\.com\/([\w.-]+)\/([\w.-]+)\/(pull|issues)\/(\d+)/gi;
const JIRA_URL = /(https?:\/\/[^\s/?#]+(?:\/[^\s?#]*?)?)\/browse\/([A-Za-z][A-Za-z0-9_]+-\d+)(?![\w-])/g;
const ATLASSIAN_SITE = /https:\/\/([a-z0-9][a-z0-9-]*)\.atlassian\.net(?![\w.-])/i;
const JIRA_KEY = /^[A-Z][A-Z0-9_]+-\d+$/;
/** A Jira key standing on its own in text: not part of a word, path, version or URL. */
const BARE_JIRA_KEY = /(?<![\w/.#-])([A-Z][A-Z0-9_]+-\d+)(?![\w-]|\.\d)/g;
/**
 * Prefixes that look like Jira keys but are standards and versions ("UTF-8", "SHA-256"). Only matters
 * for keys found in text; a key typed as a link target, or read through Jira's tools, is always one.
 */
const NOT_JIRA = new Set(["UTF", "ISO", "SHA", "RFC", "CVE", "CWE", "GPT", "HTTP", "TLS", "SSL", "AES", "RSA", "PEP", "ECMA", "IEEE", "ANSI", "WCAG", "MD", "ES"]);
const REVIEW_WORD = /\breview(s|ed|ing)?\b/i;

/** "owner/repo" for a github.com remote URL (https or ssh), or null for anything else. */
export function parseGitHubRemote(url: string): string | null {
  const m = /^(?:https?:\/\/(?:[^@/\s]+@)?|ssh:\/\/git@|git@)(?:www\.)?github\.com[:/]([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i.exec(url.trim());
  return m ? `${m[1]}/${m[2]}` : null;
}

export function githubLink(repo: string, kind: "github-issue" | "github-pr", n: number | string): FoundLink {
  return { kind, ref: `${repo}#${n}`, url: `https://github.com/${repo}/${kind === "github-pr" ? "pull" : "issues"}/${n}` };
}

export function jiraUrl(site: string, key: string): string | null {
  return site ? `${site}/browse/${key}` : null;
}

function jiraLink(key: string, site: string): FoundLink {
  const ref = key.toUpperCase();
  return { kind: "jira", ref, url: jiraUrl(site, ref) };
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

function githubUrlLink(m: RegExpExecArray): FoundLink {
  return githubLink(`${m[1]}/${m[2].replace(/\.git$/, "")}`, m[3].toLowerCase() === "pull" ? "github-pr" : "github-issue", m[4]);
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

/**
 * Links in a message the user wrote: GitHub issue and PR URLs, Jira URLs, "owner/repo#12", "#12" in
 * the project's repository, and Jira keys once a Jira site is known. PRs are "reviewing" if the
 * message says "review", otherwise "implementing"; so are "#12" references, whose kind isn't known
 * yet (GitHub numbers issues and PRs together), since only a PR is reviewed. Issues and tickets are
 * "implementing".
 */
export function linksInUserText(text: string, ctx: LinkContext): Detection {
  const jiraSite = findJiraSite(text);
  const site = ctx.jiraSite || jiraSite || "";
  const prRole: LinkRole = REVIEW_WORD.test(text) ? "reviewing" : "implementing";
  const links: FoundLink[] = [];
  for (const m of text.matchAll(GITHUB_URL)) {
    const link = githubUrlLink(m);
    links.push({ ...link, role: link.kind === "github-pr" ? prRole : "implementing" });
  }
  for (const m of text.matchAll(JIRA_URL)) {
    const key = m[2].toUpperCase();
    links.push({ kind: "jira", ref: key, url: `${normalizeJiraSite(m[1]) || m[1]}/browse/${key}`, role: "implementing" });
  }
  // References inside URLs (a "#L12" anchor, say) aren't references.
  const rest = text.replace(/\bhttps?:\/\/\S+/g, " ");
  for (const m of rest.matchAll(/(?<![\w./-])([\w.-]+\/[\w.-]+)#(\d+)\b/g)) {
    links.push({ ...githubLink(m[1], "github-issue", m[2]), role: prRole });
  }
  if (ctx.repo) {
    for (const m of rest.matchAll(/(?<![\w/&#])#(\d+)\b/g)) links.push({ ...githubLink(ctx.repo, "github-issue", m[1]), role: prRole });
  }
  if (site) {
    for (const m of rest.matchAll(BARE_JIRA_KEY)) {
      if (!NOT_JIRA.has(m[1].split("-")[0])) links.push({ ...jiraLink(m[1], site), role: "implementing" });
    }
  }
  return { links: unique(links), jiraSite };
}

/**
 * What a user or agent typed to link by hand: a GitHub issue or PR URL, "owner/repo#12", "#12" (in
 * the project's repository), a Jira URL or a Jira key. Null if it's none of these.
 */
export function parseLinkTarget(target: string, ctx: LinkContext): FoundLink | null {
  const text = target.trim();
  const url = new RegExp(`^${GITHUB_URL.source}(?:[/?#]\\S*)?$`, "i").exec(text);
  if (url) return githubUrlLink(url);
  const jira = new RegExp(`^${JIRA_URL.source}(?:[/?#]\\S*)?$`).exec(text);
  if (jira) {
    const key = jira[2].toUpperCase();
    return { kind: "jira", ref: key, url: `${normalizeJiraSite(jira[1]) || jira[1]}/browse/${key}` };
  }
  const full = /^([\w.-]+\/[\w.-]+)#(\d+)$/.exec(text);
  if (full) return githubLink(full[1], "github-issue", full[2]);
  const short = /^#(\d+)$/.exec(text);
  if (short) return ctx.repo ? githubLink(ctx.repo, "github-issue", short[1]) : null;
  if (JIRA_KEY.test(text.toUpperCase())) return jiraLink(text, ctx.jiraSite);
  return null;
}

/**
 * A Jira key in a thread's branch name. nimis names branches in lowercase, so a key in any case
 * counts if its project is one the user already has links to (`projects`, like "CLD"); otherwise
 * only an uppercase key does, so "fix-2-bugs" isn't ticket FIX-2.
 */
export function jiraKeyInBranch(branch: string, projects: Set<string>): string | null {
  for (const m of branch.matchAll(/(?<![A-Za-z0-9])([A-Za-z][A-Za-z0-9_]+-\d+)(?![0-9])/g)) {
    const key = m[1].toUpperCase();
    const project = key.split("-")[0];
    if (NOT_JIRA.has(project)) continue;
    if (projects.has(project) || m[1] === key) return key;
  }
  return null;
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
 * one PR or issue, the PR `gh pr create` made, GitHub MCP calls on one PR or issue, and Atlassian
 * MCP calls on one ticket.
 */
export function linksInToolCall(call: ToolCall, result: string, ctx: LinkContext): Detection {
  const jiraSite = findJiraSite(JSON.stringify(call.input)) ?? findJiraSite(result);
  const site = ctx.jiraSite || jiraSite || "";
  let links: FoundLink[] = [];
  if (call.name === "Bash" && typeof call.input.command === "string") {
    links = ghCommandLinks(call.input.command, result, ctx);
  } else if (GITHUB_MCP.test(call.name)) {
    links = githubMcpLinks(GITHUB_MCP.exec(call.name)![1].toLowerCase(), call.input, result);
  } else if (ATLASSIAN_MCP.test(call.name)) {
    const inputs = call.input.inputs && typeof call.input.inputs === "object" ? (call.input.inputs as Record<string, unknown>) : {};
    const key = [call.input.issueIdOrKey, inputs.issueIdOrKey, call.input.issueKey, inputs.issueKey].find((k) => typeof k === "string");
    if (typeof key === "string" && JIRA_KEY.test(key.trim().toUpperCase())) {
      links = [{ ...jiraLink(key.trim(), site), role: "implementing", ...jiraDetails(result) }];
    }
  }
  return { links: unique(links), jiraSite };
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
const GH_ISSUE_COMMANDS = new Set(["view", "comment", "edit", "close", "develop"]);
/** gh flags that take a value, so the value isn't read as the PR or issue. */
const GH_VALUE_FLAGS = new Set(
  "-R --repo -b --body -F --body-file -t --title --json -q --jq -T --template -B --base -H --head -a --assignee -l --label -m --milestone -p --project -r --reviewer -A --author --add-label --remove-label --add-assignee --remove-assignee --add-reviewer --remove-reviewer --add-project --remove-project --subject --match-head-commit --branch -n --name --issue-repo --base-branch".split(
    " ",
  ),
);

/** `gh pr …` and `gh issue …` commands on one PR or issue, and the PR `gh pr create` made. */
function ghCommandLinks(command: string, result: string, ctx: LinkContext): FoundLink[] {
  const links: FoundLink[] = [];
  for (const words of shellCommands(command)) {
    // gh must be the command itself (after any VAR=value assignments), not an argument to echo, say.
    const at = words.findIndex((w) => !/^\w+=/.test(w));
    if (at < 0 || !(words[at] === "gh" || words[at].endsWith("/gh")) || (words[at + 1] !== "pr" && words[at + 1] !== "issue")) continue;
    const [group, sub] = [words[at + 1], words[at + 2]];
    if (group === "pr" && sub === "create") {
      const m = new RegExp(GITHUB_URL.source, "i").exec(result);
      if (m && m[3].toLowerCase() === "pull") links.push({ ...githubUrlLink(m), role: "implementing" });
      continue;
    }
    const role = group === "pr" ? GH_PR_ROLES[sub] : GH_ISSUE_COMMANDS.has(sub) ? "implementing" : undefined;
    if (!role) continue;
    let repo = ctx.repo;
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
      if (GH_VALUE_FLAGS.has(w)) {
        i++;
        continue;
      }
      if (w.startsWith("-")) continue;
      target ??= w;
    }
    if (!target) continue; // The current branch's PR: PR 4 finds that from the branch.
    const kind = group === "pr" ? "github-pr" : "github-issue";
    const url = new RegExp(`^${GITHUB_URL.source}`, "i").exec(target);
    const n = /^#?(\d+)$/.exec(target)?.[1];
    if (url) links.push({ ...githubUrlLink(url), role });
    else if (n && repo) links.push({ ...githubLink(repo, kind, n), role });
    // Anything else is a branch name, which says nothing about which PR without asking GitHub.
  }
  // What a single `gh pr view`/`gh issue view` printed describes that one item.
  if (links.length === 1) Object.assign(links[0], githubDetails(result));
  return links;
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
 */
export function shellCommands(line: string): string[][] {
  const commands: string[][] = [];
  let words: string[] = [];
  let word: string | null = null;
  const endWord = () => {
    if (word !== null) words.push(word);
    word = null;
  };
  const endCommand = () => {
    endWord();
    if (words.length) commands.push(words);
    words = [];
  };
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === "'") {
      const end = line.indexOf("'", i + 1);
      word = (word ?? "") + line.slice(i + 1, end < 0 ? line.length : end);
      i = end < 0 ? line.length : end;
    } else if (c === '"') {
      let j = i + 1;
      let text = "";
      while (j < line.length && line[j] !== '"') {
        if (line[j] === "\\" && j + 1 < line.length) j++;
        text += line[j++];
      }
      word = (word ?? "") + text;
      i = j;
    } else if (c === "\\" && i + 1 < line.length) {
      if (line[i + 1] !== "\n") word = (word ?? "") + line[i + 1];
      i++;
    } else if (c === ";" || c === "&" || c === "|" || c === "\n" || c === "(" || c === ")" || c === "`") {
      endCommand();
    } else if (c === " " || c === "\t") {
      endWord();
    } else if (c === "$" && line[i + 1] === "(") {
      endCommand();
      i++;
    } else {
      word = (word ?? "") + c;
    }
  }
  endCommand();
  return commands;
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
export function githubDetails(output: string): { title?: string; state?: string } {
  const json = parseJson(output.trim());
  const fields: Record<string, unknown> = json ?? {};
  if (!json) {
    for (const line of output.split("\n").slice(0, 20)) {
      const m = /^(title|state|draft):\t(.*)$/.exec(line);
      if (m) fields[m[1]] = m[2] === "true" ? true : m[2] === "false" ? false : m[2];
    }
  }
  const out: { title?: string; state?: string } = {};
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

/** GitHub MCP calls on one PR or issue (owner, repo and a number in the input), and the PR create_pull_request made. */
function githubMcpLinks(tool: string, input: Record<string, unknown>, result: string): FoundLink[] {
  if (tool.includes("create_pull_request")) {
    const m = new RegExp(GITHUB_URL.source, "i").exec(result);
    return m && m[3].toLowerCase() === "pull" ? [{ ...githubUrlLink(m), role: "implementing", ...githubDetails(result) }] : [];
  }
  const { owner, repo } = input;
  const pr = input.pullNumber ?? input.pull_number;
  const issue = input.issue_number ?? input.issueNumber;
  const n = pr ?? issue;
  if (typeof owner !== "string" || typeof repo !== "string" || !/^\d+$/.test(String(n ?? ""))) return [];
  const isPr = pr !== undefined || tool.includes("pull");
  // Reading or reviewing a PR is review; merging or updating it is working on it.
  const role: LinkRole = isPr && !/merge|update/.test(tool) ? "reviewing" : "implementing";
  return [{ ...githubLink(`${owner}/${repo}`, isPr ? "github-pr" : "github-issue", String(n)), role, ...githubDetails(result) }];
}

/** The text of a tool_result block's content. */
export function toolResultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((c) => (c && typeof c === "object" && (c as { type?: unknown }).type === "text" ? String((c as { text?: unknown }).text) : "")).join("\n");
  }
  return "";
}

// Merging

/**
 * How a link found again (or added by hand) changes what the thread has. Facts (a "#12" turning out
 * to be a PR, a URL, a title or state) are filled in from any source. Beyond that, nimis's own
 * detection ("auto") only adds new links and upgrades an auto link from reviewing to implementing;
 * it never downgrades, never touches a link the user or an agent set, and never brings back one that
 * was removed. A user or agent adding it takes it over: it's theirs, with their role if they gave
 * one, and back if it was removed. `change` is "added" for a new or revived link, null if nothing changed.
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
  if (source === "auto") {
    if (existing.source === "auto" && existing.role === "reviewing" && found.role === "implementing") next.role = "implementing";
  } else {
    next.source = source;
    if (found.role) next.role = found.role;
    next.dismissed = false;
  }
  const changed = (Object.keys(next) as (keyof LinkRecord)[]).some((k) => next[k] !== existing[k]);
  if (!changed) return { record: existing, change: null };
  next.updatedAt = fresh.now;
  return { record: next, change: existing.dismissed ? "added" : "updated" };
}
