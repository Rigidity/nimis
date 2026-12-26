import { basename } from "node:path";
import type { RelaunchState } from "@shared/types";
import { MIGRATIONS, migrationHash } from "../main/db";
import { type BuildOptions, type BuiltApp, fellBackAt, readDatabaseState, Relauncher } from "../main/relaunch";

/**
 * Relaunching in the fake sandbox: the real Relauncher, with a build that only pretends and a
 * relaunch that only logs, so the settings section can be tried without building or quitting
 * anything. `root` is the run folder (inside the sandbox's), `running` the checkout the sandbox
 * runs from, `database` the sandbox's database. Branch names drive it, like the fake agent's
 * trigger words:
 * - "fail"  the build fails
 * - "old"   the build's code knows fewer migrations than the database, so relaunching warns
 * Started with NIMIS_LAUNCH_FAILED_UPDATE=1, as the launcher starts the app after an update failed, it says so.
 * A thread's relaunch tool builds a worktree as the branch named after its folder, without looking at it.
 */
const FAKE_COMMIT = "4f1c2e9a7b3d5e6f8a9b0c1d2e3f4a5b6c7d8e9f";

export function fakeRelauncher(root: string, running: string, database: string, emit: (state: RelaunchState) => void): Relauncher {
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const build = async (o: BuildOptions): Promise<BuiltApp> => {
    for (const step of ["Fetching", `Checking out ${o.branch}`, "Installing dependencies", "Building"]) {
      o.onStep?.(step);
      await wait(1200);
    }
    if (o.branch.includes("fail")) throw new Error(`\`pnpm run build\` failed (exit 1):\nsrc/main/backend.ts:12:3 - error TS2304: Cannot find name 'oops'.`);
    const migrations = MIGRATIONS.map(migrationHash);
    return {
      dir: running,
      branch: o.branch,
      commit: FAKE_COMMIT,
      macSeal: process.platform === "darwin" ? "simulated-" + o.branch : undefined,
      subject: "Show the branch a thread runs on",
      migrations: o.branch.includes("old") ? migrations.slice(0, -2) : migrations,
    };
  };
  return new Relauncher({
    root,
    running,
    database: () => readDatabaseState(database),
    emit,
    quit: () => console.log("[sandbox] relaunch: would quit and start the build now"),
    build,
    launch: () => {},
    fellBackAt: fellBackAt(process.env),
    verify: async () => {},
    describeWorktree: async (path) => ({ dir: path, branch: basename(path), commit: FAKE_COMMIT }),
  });
}
