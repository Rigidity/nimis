/**
 * `pnpm run relaunch [branch] [--force]`: builds nimis from `branch` (default main) as it is on
 * this checkout's origin, then hands over from the running nimis to the build (see
 * relaunchFromCli in src/main/relaunch.ts). A running nimis is left alone if the build fails.
 */
import { parseArgs } from "node:util";
import { git } from "../src/main/git";
import { defaultDatabasePath, defaultRunRoot, relaunchFromCli } from "../src/main/relaunch";

// pnpm passes on the `--` npm used to need before arguments, which would end the options here.
const argv = process.argv.slice(2);
const { values, positionals } = parseArgs({ args: argv[0] === "--" ? argv.slice(1) : argv, allowPositionals: true, options: { force: { type: "boolean", default: false } } });

try {
  const source = await git(process.cwd(), "config", "--get", "remote.origin.url").catch(() => {
    throw new Error("Run this from a Nimis checkout with an origin remote.");
  });
  await relaunchFromCli({
    root: defaultRunRoot(),
    source,
    branch: positionals[0] ?? "main",
    force: values.force,
    database: defaultDatabasePath(),
    log: (line) => console.log(line),
  });
} catch (err) {
  console.error(`\n${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
