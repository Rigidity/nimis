import type { RelaunchState } from "@shared/types";
import type { Store } from "../main/db";
import { type BuildOptions, type BuiltApp, Relauncher } from "../main/relaunch";

/**
 * Relaunching in the fake sandbox: the real Relauncher, with a build that only pretends and a
 * relaunch that only logs, so the settings section can be tried without building or quitting
 * anything. Branch names drive it, like the fake agent's trigger words:
 * - "fail"  the build fails
 * - "old"   the build's code knows fewer migrations than the database, so relaunching warns
 */
/** `root` is the run folder (inside the sandbox's); `running` is the checkout the sandbox runs from. */
export function fakeRelauncher(root: string, running: string, store: Store, emit: (state: RelaunchState) => void): Relauncher {
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const build = async (o: BuildOptions): Promise<BuiltApp> => {
    for (const step of ["Fetching", `Checking out ${o.branch}`, "Installing dependencies", "Building"]) {
      o.onStep?.(step);
      await wait(1200);
    }
    if (o.branch.includes("fail")) throw new Error(`\`npm run build\` failed (exit 1):\nsrc/main/backend.ts:12:3 - error TS2304: Cannot find name 'oops'.`);
    const version = store.schemaVersion();
    return { dir: running, branch: o.branch, commit: "4f1c2e9a7b3d5e6f8a9b0c1d2e3f4a5b6c7d8e9f", subject: "Show the branch a thread runs on", migrations: o.branch.includes("old") ? version - 2 : version };
  };
  return new Relauncher({
    root,
    running,
    databaseVersion: () => store.schemaVersion(),
    emit,
    quit: () => console.log("[sandbox] relaunch: would quit and start the build now"),
    build,
    launch: () => {},
  });
}
