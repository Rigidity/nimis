// A folder of local repositories that a clone sees as github.com (see CloneOptions.env).
import { rmSync } from "node:fs";
import { join } from "node:path";
import type { Backend } from "../main/backend";
import { makeRepo } from "./helpers";

export function githubRemotes(dir: string) {
  const root = join(dir, "github");
  const path = (repo: string) => join(root, repo + ".git");
  return {
    env: { GIT_ALLOW_PROTOCOL: "file", GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: `url.file://${root}/.insteadOf`, GIT_CONFIG_VALUE_0: "https://github.com/" } as Record<string, string>,
    /** Makes "owner/repo" with one commit, and returns its folder. */
    create: (repo: string) => makeRepo(path(repo)),
    remove: (repo: string) => rmSync(path(repo), { recursive: true }),
  };
}

/** Makes a backend clone from local folders under `dir` as if they were on GitHub, into its test folder. */
export function cloneLocally(backend: Backend, dir: string) {
  const github = githubRemotes(dir);
  (backend as unknown as { clones: { options: { env: Record<string, string> } } }).clones.options = { env: github.env };
  return github;
}
