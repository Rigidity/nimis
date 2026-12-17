import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { it } from "vitest";

// The hosted macOS job already installed dependencies without app postinstall.
// Never build the test variant in the release checkout or run it on a developer Mac.
it.skipIf(process.platform !== "darwin" || process.env.GITHUB_ACTIONS !== "true" || process.env.RUNNER_ENVIRONMENT !== "github-hosted")(
  "opens packaged Incognito, interrupts it and verifies restart cleanup",
  { timeout: 600_000 },
  () => {
    const root = mkdtempSync(join(process.env.RUNNER_TEMP!, "incognito."));
    const checkout = resolve(import.meta.dirname, "../..");
    const source = join(root, "source");
    const home = join(root, "home");
    const state = join(root, "state");
    try {
      mkdirSync(home);
      mkdirSync(join(state, "profile"), { recursive: true });
      execFileSync("git", ["clone", "--local", "--no-checkout", checkout, source]);
      const run = (command: string, ...args: string[]) => execFileSync(command, args, {
        cwd: source, stdio: "inherit", timeout: 240_000,
        env: { ...process.env, HOME: home, NIMIS_SMOKE_DIR: state },
      });
      run("git", "checkout", "--detach", process.env.GITHUB_SHA!);
      run("cp", "-R", join(checkout, "node_modules"), ".");
      run(process.execPath, "test/packaged-incognito/prepare.mjs");
      run("npm", "run", "build");
      // Staging uses ad-hoc signing. The placeholder only labels the unused seal.
      writeFileSync(join(state, "mac-signing.sha1"), "0".repeat(40));
      run(process.execPath, "scripts/package-mac.mjs", "--stage", "incognito-fixture");
      run(process.execPath, "test/packaged-incognito/run.mjs");
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 3 });
    }
  },
);
