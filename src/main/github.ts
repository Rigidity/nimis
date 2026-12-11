// What nimis asks GitHub about the issues and PRs linked to threads: their state, title and kind, and
// the PRs opened from a thread's branch. The backend takes a GitHub (like it takes a Titler); GhCli
// asks through the user's own `gh`, and the sandbox and tests use a fake.

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import type { GitHubState } from "@shared/types";
import { githubFields } from "./links";

export interface GitHubItem {
  kind: "github-issue" | "github-pr";
  number: number;
  title: string;
  state: GitHubState;
}

/** What to ask about one repository ("owner/repo"). */
export interface GitHubQuery {
  repo: string;
  /** Issues and PRs by number (GitHub numbers them together). */
  numbers: number[];
  /** Branches whose PRs to find. */
  heads: string[];
}

export interface GitHubAnswer {
  /** By number; a number GitHub doesn't know is left out. */
  items: Record<number, GitHubItem>;
  /** The PRs opened from each branch in `heads`, newest first: only ones from the repository itself or the gh user's fork. */
  heads: Record<string, GitHubItem[]>;
}

export interface GitHub {
  /** Rejects with GitHubUnavailable when gh can't be used at all (not installed, not logged in). */
  query(query: GitHubQuery, cwd: string, signal: AbortSignal): Promise<GitHubAnswer>;
}

/** gh can't be used at all, for any repository, until the user does something about it. */
export class GitHubUnavailable extends Error {}

/** Whether GitHub could have an issue or PR with this number (GraphQL numbers are 32-bit). */
export function isIssueNumber(n: number): boolean {
  return Number.isSafeInteger(n) && n > 0 && n <= 2_147_483_647;
}

/** How many PRs per branch to look at; a branch rarely has more than one or two. */
const PRS_PER_HEAD = 5;

/** How long one gh call may take. */
const GH_TIMEOUT_MS = 30_000;

/** Where gh usually is, for an app started from the Finder or Dock, whose PATH has only the system folders. */
const GH_PLACES = ["/opt/homebrew/bin/gh", "/usr/local/bin/gh", "/home/linuxbrew/.linuxbrew/bin/gh"];

const ITEM_FIELDS = "__typename ... on Issue { number title state } ... on PullRequest { number title state isDraft }";
const PR_FIELDS = "number title state isDraft headRepositoryOwner { login }";

/**
 * The GraphQL query for one repository, and its variables. Numbers are written into the query (they're
 * integers); the repository and branch names are passed as variables, so no name can change the query.
 */
export function buildQuery(q: GitHubQuery): { query: string; variables: Record<string, string> } {
  const [owner, name] = q.repo.split("/");
  const variables: Record<string, string> = { owner, name };
  const params = ["$owner: String!", "$name: String!"];
  const fields: string[] = [];
  for (const n of q.numbers) {
    if (!isIssueNumber(n)) throw new Error(`Not an issue number: ${n}`);
    fields.push(`n${n}: issueOrPullRequest(number: ${n}) { ${ITEM_FIELDS} }`);
  }
  q.heads.forEach((head, i) => {
    variables[`h${i}`] = head;
    params.push(`$h${i}: String!`);
    fields.push(`h${i}: pullRequests(headRefName: $h${i}, first: ${PRS_PER_HEAD}, orderBy: {field: CREATED_AT, direction: DESC}) { nodes { ${PR_FIELDS} } }`);
  });
  return { query: `query(${params.join(", ")}) { viewer { login } repository(owner: $owner, name: $name) { ${fields.join(" ")} } }`, variables };
}

type Node = Record<string, unknown>;

function itemFrom(node: Node | null | undefined): GitHubItem | null {
  if (!node || typeof node.number !== "number") return null;
  const { title, state } = githubFields(node);
  if (title === undefined || state === undefined) return null;
  return { kind: node.__typename === "PullRequest" ? "github-pr" : "github-issue", number: node.number, title, state };
}

/**
 * Reads gh's answer to buildQuery's query. gh prints the response even when it exits with an error,
 * which it does when any one number isn't found; those numbers are just missing. Throws if the
 * repository itself couldn't be read.
 */
export function parseAnswer(q: GitHubQuery, output: string): GitHubAnswer {
  let body: { data?: { viewer?: { login?: unknown }; repository?: Record<string, Node | null> | null }; errors?: { message?: unknown }[] };
  try {
    body = JSON.parse(output);
  } catch {
    throw new Error("gh didn't answer with JSON.");
  }
  const repository = body.data?.repository;
  if (!repository) throw new Error(String(body.errors?.[0]?.message ?? `Couldn't read ${q.repo}.`));
  const owners = new Set([q.repo.split("/")[0].toLowerCase()]);
  if (typeof body.data?.viewer?.login === "string") owners.add(body.data.viewer.login.toLowerCase());
  const answer: GitHubAnswer = { items: {}, heads: {} };
  for (const n of q.numbers) {
    const item = itemFrom(repository[`n${n}`]);
    if (item) answer.items[n] = item;
  }
  q.heads.forEach((head, i) => {
    const nodes = (repository[`h${i}`] as { nodes?: Node[] } | null)?.nodes ?? [];
    answer.heads[head] = nodes.flatMap((node) => {
      // A branch of the same name in a stranger's fork isn't this thread's.
      const owner = (node.headRepositoryOwner as { login?: unknown } | null)?.login;
      const item = typeof owner === "string" && owners.has(owner.toLowerCase()) ? itemFrom({ ...node, __typename: "PullRequest" }) : null;
      return item ? [item] : [];
    });
  });
  return answer;
}

/** Asks GitHub through the user's own gh, logged in as they are. */
export class GhCli implements GitHub {
  private path: string | null;

  /** `gh` is the gh to run; by default the one on the PATH, or in one of the usual places. */
  constructor(readonly gh?: string) {
    this.path = gh ?? null;
  }

  async query(q: GitHubQuery, cwd: string, signal: AbortSignal): Promise<GitHubAnswer> {
    const { query, variables } = buildQuery(q);
    // -f passes each value as a plain string (-F would read "@file" values from disk).
    const args = ["api", "graphql", "-f", `query=${query}`, ...Object.entries(variables).flatMap(([k, v]) => ["-f", `${k}=${v}`])];
    const { stdout, error } = await this.run(args, cwd, signal);
    if (error && !stdout.trim()) throw error;
    return parseAnswer(q, stdout);
  }

  private run(args: string[], cwd: string, signal: AbortSignal): Promise<{ stdout: string; error: Error | null }> {
    const gh = this.ghPath();
    return new Promise((resolve, reject) => {
      execFile(
        gh,
        args,
        {
          // The query names its repository, so where gh runs only matters for its config; a project
          // folder that's gone mustn't look like gh missing (both are ENOENT).
          cwd: existsSync(cwd) ? cwd : homedir(),
          signal,
          timeout: GH_TIMEOUT_MS,
          maxBuffer: 8 * 1024 * 1024,
          // Never stop to ask anything, and keep the output plain.
          env: { ...process.env, GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1", NO_COLOR: "1" },
        },
        (err, stdout, stderr) => {
          if (!err) return resolve({ stdout, error: null });
          const code: unknown = (err as { code?: unknown }).code;
          if (code === "ENOENT") {
            this.path = this.gh ?? null;
            return reject(new GitHubUnavailable("gh isn't installed, so nimis can't check the state of linked issues and PRs."));
          }
          // gh exits with 4 when it needs `gh auth login`.
          if (code === 4 || /gh auth login/.test(stderr)) {
            return reject(new GitHubUnavailable("gh isn't logged in (run `gh auth login`), so nimis can't check the state of linked issues and PRs."));
          }
          const reason = stderr.trim().split("\n")[0] || err.message;
          resolve({ stdout, error: new Error(reason) });
        },
      );
    });
  }

  /** gh on the PATH, or where it's usually installed. */
  private ghPath(): string {
    this.path ??= onPath("gh") ? "gh" : (GH_PLACES.find((p) => existsSync(p)) ?? "gh");
    return this.path;
  }
}

function onPath(name: string): boolean {
  return (process.env.PATH ?? "").split(":").some((dir) => dir && existsSync(`${dir}/${name}`));
}
