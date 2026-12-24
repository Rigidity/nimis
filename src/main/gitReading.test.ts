// Which runs use the git that Apple's launcher would start (see gitForReading), with a stand-in for it.

import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { makeRepo, tempDir } from "../test/helpers";
import { command } from "./commands";

const reading = vi.hoisted(() => ({ git: "" }));
vi.mock("./commands", async (original) => ({ ...(await original<typeof import("./commands")>()), gitForReading: async () => reading.git }));
// The test setup already loaded git.ts with the real one.
vi.resetModules();
const { addWorktree, countChanges } = await import("./git");

it("counts changes with it, runs what can start hooks as before, and copes when it's gone", async () => {
  const dir = tempDir();
  const repo = makeRepo(dir);
  reading.git = join(dir, "tools-git");
  const log = join(dir, "log");
  writeFileSync(reading.git, `#!/bin/sh\necho "$1" >> "${log}"\nexec "${command("git")}" "$@"\n`, { mode: 0o755 });
  const worktree = join(dir, "wt");
  await addWorktree(repo, worktree, "work", "main");
  expect(existsSync(log)).toBe(false);
  writeFileSync(join(worktree, "new.txt"), "one\ntwo\n");
  const totals = await countChanges(repo, worktree);
  expect(totals).toMatchObject({ added: 2, removed: 0 });
  expect(new Set(readFileSync(log, "utf8").trim().split("\n"))).toEqual(new Set(["diff", "ls-files"]));
  rmSync(reading.git);
  expect(await countChanges(repo, worktree)).toEqual(totals);
  // A folder that's gone still fails as one.
  await expect(countChanges(repo, join(dir, "gone"))).rejects.toThrow(/ENOENT/);
});
