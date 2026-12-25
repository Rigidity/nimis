// How wide a thread's builds may go while threads take turns at them (see slots.ts). Cargo starts one
// compiler per core by default, and so do test runners, so a few builds at once start several times
// what the computer can run. Agents are told their share with each slot, but forget it, and build
// without a slot. So their sessions start with it set in the environment, which their commands inherit.
// The user's own terminal isn't touched, and a command can still ask for something else (`-j`).

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { availableParallelism, homedir } from "node:os";
import { dirname, join } from "node:path";

/** Each slot's share of the cores. */
export const jobsPerSlot = (limit: number, cores = availableParallelism()) => Math.max(1, Math.floor(cores / limit));

const CARGO_CONFIG = [".cargo/config.toml", ".cargo/config"];
/** Each variable, and where a project (or the user, for all of theirs) sets the same thing. The variable would override that. A wrong match only leaves the variable out. */
const LIMITS: { name: string; files: string[]; setting: RegExp }[] = [
  { name: "CARGO_BUILD_JOBS", files: CARGO_CONFIG, setting: /^[^#\n]*\bjobs"?\s*=/m },
  { name: "RUST_TEST_THREADS", files: CARGO_CONFIG, setting: /^[^#\n]*\bRUST_TEST_THREADS\b/m },
  { name: "NEXTEST_TEST_THREADS", files: [".config/nextest.toml"], setting: /^[^#\n]*\btest-threads"?\s*=/m },
];

/**
 * What to set for a session working in `cwd`, with `limit` slots. Nothing if builds don't take turns,
 * or only one runs at a time, which can have the whole computer. A limit that's already set somewhere
 * stays as it is: tests that must run one at a time would fail otherwise.
 */
export function buildJobsEnv(cwd: string, limit: number | null, env: NodeJS.ProcessEnv = process.env, cores = availableParallelism()): Record<string, string> {
  if (limit === null || limit < 2) return {};
  const folders = configFolders(cwd);
  const cargoHome = env.CARGO_HOME ?? join(homedir(), ".cargo");
  const jobs = String(jobsPerSlot(limit, cores));
  const isSet = ({ name, files, setting }: (typeof LIMITS)[number]) =>
    env[name] !== undefined ||
    [...folders.flatMap((folder) => files.map((file) => join(folder, file))), join(cargoHome, "config.toml"), join(cargoHome, "config")]
      .some((path) => setting.test(read(path)));
  return Object.fromEntries(LIMITS.filter((l) => !isSet(l)).map(({ name }) => [name, jobs]));
}

/** Where Cargo and nextest look: the folder and those above it. And those just inside it, in case the Rust project is one of them. */
function configFolders(cwd: string): string[] {
  const folders: string[] = [];
  for (let folder = cwd; ; folder = dirname(folder)) {
    folders.push(folder);
    if (dirname(folder) === folder) break;
  }
  try {
    for (const entry of readdirSync(cwd, { withFileTypes: true })) if (entry.isDirectory() && !entry.name.startsWith(".")) folders.push(join(cwd, entry.name));
  } catch {
    // Not there, or not readable: the session will say so itself.
  }
  return folders;
}

function read(path: string): string {
  try {
    return existsSync(path) ? readFileSync(path, "utf8") : "";
  } catch {
    return "";
  }
}
