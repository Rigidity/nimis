import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { tempDir } from "../test/helpers";
import { buildQuery, GhCli, GitHubUnavailable, parseAnswer } from "./github";

/** What gh printed for a query like buildQuery's against cli/cli (numbers 1 and 99999999, branch "trunk"), shortened. */
const CLI_OUTPUT = JSON.stringify({
  data: {
    viewer: { login: "Me" },
    repository: {
      n1: { __typename: "PullRequest", number: 1, title: "interactive pr list", state: "MERGED", isDraft: false },
      n99999999: null,
      h0: {
        nodes: [
          { number: 15005, title: "Someone's fork", state: "CLOSED", isDraft: false, headRepositoryOwner: { login: "stranger" } },
          { number: 14000, title: "Mine, from my fork", state: "OPEN", isDraft: true, headRepositoryOwner: { login: "me" } },
          { number: 13000, title: "From the repository itself", state: "OPEN", isDraft: false, headRepositoryOwner: { login: "cli" } },
          { number: 12000, title: "From a deleted fork", state: "OPEN", isDraft: false, headRepositoryOwner: null },
        ],
      },
    },
  },
  errors: [{ type: "NOT_FOUND", path: ["repository", "n99999999"], message: "Could not resolve to an issue or pull request with the number of 99999999." }],
});

describe("buildQuery", () => {
  it("asks for each number and branch, passing names only as variables", () => {
    const { query, variables } = buildQuery({ repo: "acme/app", numbers: [12, 3], heads: ['x") { evil }', "main"] });
    expect(variables).toEqual({ owner: "acme", name: "app", h0: 'x") { evil }', h1: "main" });
    expect(query).toContain("n12: issueOrPullRequest(number: 12)");
    expect(query).toContain("n3: issueOrPullRequest(number: 3)");
    expect(query).toContain("h1: pullRequests(headRefName: $h1,");
    expect(query).not.toContain("evil");
    expect(query).toMatch(/^query\(\$owner: String!, \$name: String!, \$h0: String!, \$h1: String!\) \{ viewer \{ login \} repository\(owner: \$owner, name: \$name\)/);
  });

  it("refuses anything but a positive whole number", () => {
    expect(() => buildQuery({ repo: "a/b", numbers: [1.5], heads: [] })).toThrow();
    expect(() => buildQuery({ repo: "a/b", numbers: [0], heads: [] })).toThrow();
  });
});

describe("parseAnswer", () => {
  const q = { repo: "cli/cli", numbers: [1, 99999999], heads: ["trunk"] };

  it("reads states and kinds, leaves out numbers GitHub doesn't know, and keeps only the repository's or the user's branch PRs", () => {
    expect(parseAnswer(q, CLI_OUTPUT)).toEqual({
      items: { 1: { kind: "github-pr", number: 1, title: "interactive pr list", state: "merged" } },
      heads: {
        trunk: [
          { kind: "github-pr", number: 14000, title: "Mine, from my fork", state: "draft" },
          { kind: "github-pr", number: 13000, title: "From the repository itself", state: "open" },
        ],
      },
    });
  });

  it("reads issues", () => {
    const output = JSON.stringify({ data: { repository: { n5: { __typename: "Issue", number: 5, title: "Bug", state: "CLOSED" }, n6: { __typename: "Issue", number: 6, title: "Other", state: "OPEN" } } } });
    expect(parseAnswer({ repo: "a/b", numbers: [5, 6], heads: [] }, output).items).toEqual({
      5: { kind: "github-issue", number: 5, title: "Bug", state: "closed" },
      6: { kind: "github-issue", number: 6, title: "Other", state: "open" },
    });
  });

  it("throws when the repository couldn't be read, or the output isn't JSON", () => {
    const missing = JSON.stringify({ data: { viewer: { login: "me" }, repository: null }, errors: [{ type: "NOT_FOUND", message: "Could not resolve to a Repository with the name 'a/b'." }] });
    expect(() => parseAnswer({ repo: "a/b", numbers: [1], heads: [] }, missing)).toThrow("Could not resolve to a Repository");
    expect(() => parseAnswer({ repo: "a/b", numbers: [1], heads: [] }, "gh: not json")).toThrow();
  });
});

describe("GhCli", () => {
  /** A stand-in gh that saves its arguments, one per line, prints `stdout` and exits with `code`. */
  function fakeGh(stdout: string, code: number, stderr = "") {
    const dir = tempDir();
    const args = join(dir, "args");
    const gh = join(dir, "gh");
    writeFileSync(join(dir, "out"), stdout);
    writeFileSync(join(dir, "err"), stderr);
    writeFileSync(gh, `#!/bin/sh\nprintf '%s\\n' "$@" > '${args}'\ncat '${join(dir, "out")}'\ncat '${join(dir, "err")}' >&2\nexit ${code}\n`);
    chmodSync(gh, 0o755);
    return { gh: new GhCli(gh), dir, args: () => readFileSync(args, "utf8").split("\n").slice(0, -1) };
  }
  const signal = new AbortController().signal;

  it("runs gh api graphql with each value as a plain string, and reads its answer even when it exits with an error", async () => {
    const { gh, dir, args } = fakeGh(CLI_OUTPUT, 1, "gh: Could not resolve to an issue or pull request with the number of 99999999.");
    const answer = await gh.query({ repo: "cli/cli", numbers: [1, 99999999], heads: ["trunk"] }, dir, signal);
    expect(Object.keys(answer.items)).toEqual(["1"]);
    const a = args();
    expect(a.slice(0, 5)).toEqual(["api", "--hostname", "github.com", "graphql", "-f"]);
    expect(a[5]).toMatch(/^query=query\(/);
    expect(a.slice(6)).toEqual(["-f", "owner=cli", "-f", "name=cli", "-f", "h0=trunk"]);
  });

  it("says gh can't be used when it isn't installed or isn't logged in", async () => {
    const missing = new GhCli(join(tempDir(), "no-gh-here"));
    await expect(missing.query({ repo: "a/b", numbers: [1], heads: [] }, tempDir(), signal)).rejects.toBeInstanceOf(GitHubUnavailable);
    const loggedOut = fakeGh("", 4, "To get started with GitHub CLI, please run:  gh auth login");
    await expect(loggedOut.gh.query({ repo: "a/b", numbers: [1], heads: [] }, loggedOut.dir, signal)).rejects.toBeInstanceOf(GitHubUnavailable);
  });

  it("runs gh from the home folder when the project's folder is gone, rather than taking that for gh missing", async () => {
    const { gh, args } = fakeGh(CLI_OUTPUT, 0);
    await expect(gh.query({ repo: "cli/cli", numbers: [1], heads: [] }, join(tempDir(), "gone"), signal)).resolves.toMatchObject({ items: { 1: { state: "merged" } } });
    expect(args()[0]).toBe("api");
  });

  it("fails with gh's reason for anything else", async () => {
    const offline = fakeGh("", 1, "error connecting to api.github.com\ncheck your internet connection");
    const err = await offline.gh.query({ repo: "a/b", numbers: [1], heads: [] }, offline.dir, signal).catch((e: unknown) => e);
    expect(err).not.toBeInstanceOf(GitHubUnavailable);
    expect((err as Error).message).toBe("error connecting to api.github.com");
  });
});
