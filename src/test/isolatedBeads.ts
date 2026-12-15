import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { vi } from "vitest";
import { findOnPath } from "../main/commands";

/** Run both fixture commands and backend calls with a disposable HOME and no inherited routing. */
export function isolatedBeads(dir: string, repo: string) {
  const home = join(dir, "isolated-home");
  mkdirSync(home);
  const cli = findOnPath("bd");
  if (!cli) throw new Error("NIMIS_TEST_BD needs bd on PATH");
  vi.stubEnv("HOME", home);
  vi.stubEnv("XDG_CONFIG_HOME", home);
  const wrapper = join(dir, "bd");
  const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";
  writeFileSync(wrapper, `#!/bin/sh
exec /usr/bin/env -i HOME=${quote(home)} PATH=/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin TMPDIR=${quote(home)} USER=fixture BD_DISABLE_METRICS=1 GIT_CONFIG_NOSYSTEM=1 GIT_AUTHOR_NAME=Fixture GIT_COMMITTER_NAME=Fixture GIT_AUTHOR_EMAIL=test@example.invalid GIT_COMMITTER_EMAIL=test@example.invalid BD_DOLT_SHARED_SERVER="$BD_DOLT_SHARED_SERVER" BD_ROUTING_MODE="$BD_ROUTING_MODE" BD_ROUTING_DEFAULT="$BD_ROUTING_DEFAULT" BD_DOLT_AUTO_PUSH="$BD_DOLT_AUTO_PUSH" BD_NO_REMOTE_ADOPT="$BD_NO_REMOTE_ADOPT" BD_NO_PUSH="$BD_NO_PUSH" BEADS_DIR="$BEADS_DIR" ${quote(cli)} "$@"`, { mode: 0o755 });
  // Raw fixture commands bypass the backend's project and environment guards.
  // Never forward a developer's routing defaults or automatic sync settings.
  vi.stubEnv("BD_ROUTING_MODE", "explicit");
  vi.stubEnv("BD_ROUTING_DEFAULT", ".");
  vi.stubEnv("BD_DOLT_SHARED_SERVER", "false");
  vi.stubEnv("BD_NO_REMOTE_ADOPT", "1");
  vi.stubEnv("BD_DOLT_AUTO_PUSH", "false");
  vi.stubEnv("BD_NO_PUSH", "");
  vi.stubEnv("BEADS_DIR", join(repo, ".beads"));
  vi.stubEnv("PATH", dir + ":" + process.env.PATH);
  return (...args: string[]) => execFileSync(wrapper, args, { cwd: repo, encoding: "utf8", stdio: "pipe" });
}
