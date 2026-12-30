// Runs before every test file: isolate tests from the user's own git and shell configuration,
// and remove the temporary folders they create.

import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll } from "vitest";
import { Accounts } from "../main/accounts";
import { GhCli, GitHubUnavailable } from "../main/github";
import { removeTempDirs, stopBackends, tempDir } from "./helpers";

Object.assign(process.env, {
  // Fixture repositories can have GitHub-shaped remotes for identity tests.
  // Only local fixture transports may fetch or push. Never prompt for credentials.
  GIT_ALLOW_PROTOCOL: "file",
  GIT_TERMINAL_PROMPT: "0",
  GIT_ASKPASS: "/usr/bin/false",
  GIT_CONFIG_GLOBAL: join(tmpdir(), "gitconfig"), // See tempRoot.ts.
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "nimis test",
  GIT_AUTHOR_EMAIL: "test@localhost",
  GIT_COMMITTER_NAME: "nimis test",
  GIT_COMMITTER_EMAIL: "test@localhost",
  // Setup scripts run through $SHELL -l; keep the user's profile out of tests.
  SHELL: "/bin/sh",
});

// The user's own Claude Code sessions, which Nimis can list and copy, stay out of tests (see claudeSessions.ts).
process.env.CLAUDE_CONFIG_DIR = tempDir();

// Run each test file from a temporary folder, so a relative path in a test can never write into
// the repository (or the user's real .git) the tests are run from.
process.chdir(tempDir());

// A backend made without a fake GitHub must not ask the real one, as the user, about anything. Tests
// of GhCli itself give it a stand-in gh.
const query = GhCli.prototype.query;
GhCli.prototype.query = function (this: GhCli, ...args) {
  return this.gh ? query.apply(this, args) : Promise.reject(new GitHubUnavailable("Tests don't call the real gh."));
};

// Nor look for, or open, PRs on it (Commit & PR): those calls are refused outright.
for (const name of ["branchPr", "createPr"] as const) {
  const real = GhCli.prototype[name] as (...args: unknown[]) => Promise<unknown>;
  (GhCli.prototype as unknown as Record<string, unknown>)[name] = function (this: GhCli, ...args: unknown[]) {
    return this.gh ? real.apply(this, args) : Promise.reject(new GitHubUnavailable("Tests don't call the real gh."));
  };
}

// Nor make a folder for accounts in the user's home, which one made without accountsDir would on Linux.
const guarded = Accounts.prototype.guarded;
Accounts.prototype.guarded = function (this: Accounts) {
  return this.root.startsWith(join(homedir(), ".nimis")) ? this.root : guarded.call(this);
};

// Deleting many folders on a loaded machine can take longer than a hook's usual 10 seconds.
afterAll(async () => {
  await stopBackends();
  await removeTempDirs();
}, 60_000);
