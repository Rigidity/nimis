import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { commit, makeRepo, sh, tempDir } from "../test/helpers";

it("flags guard rewrites from the trusted base even if the candidate replaces the checker", () => {
  const repo = makeRepo(join(tempDir(), "guard"));
  const script = "scripts/check-mcp-guard.mjs";
  mkdirSync(join(repo, "scripts"));
  mkdirSync(join(repo, "src/main"), { recursive: true });
  commit(repo, script, readFileSync(join(import.meta.dirname, "..", "..", script), "utf8"));
  commit(repo, "src/main/mcpParity.test.ts", "original");
  const supplemental = "src/main/relaunchTool.test.ts";
  commit(repo, supplemental, "checks");
  const provider = "src/main/codex/runner.test.ts";
  mkdirSync(join(repo, "src/main/codex"));
  commit(repo, provider, "checks");
  const base = sh(repo, "rev-parse", "HEAD");
  const check = (head = sh(repo, "rev-parse", "HEAD"), ...args: string[]) => spawnSync(process.execPath, ["--input-type=module", "-", base, head, ...args], {
    cwd: repo, input: sh(repo, "show", `${base}:${script}`), encoding: "utf8",
  });
  commit(repo, "README.md", "unrelated");
  expect(check().status).toBe(0);
  const stale = check(sh(repo, "rev-parse", "HEAD~2"));
  expect(stale.status).toBe(1);
  expect(stale.stderr).toContain("update the branch");
  for (const path of ["src/main/links.ts", "src/shared/types.ts", "src/shared/workDecision.ts"]) {
    mkdirSync(join(repo, "src/shared"), { recursive: true });
    commit(repo, path, "weaker");
    const dependency = check();
    expect(dependency.status).toBe(2);
    expect(dependency.stderr).toContain(path);
    sh(repo, "rm", path);
    sh(repo, "commit", "-qm", "Restore helper");
  }
  commit(repo, provider, "weaker");
  const providerOnly = check();
  expect(providerOnly.status).toBe(2);
  expect(providerOnly.stderr).toContain(provider);
  commit(repo, supplemental, "weaker");
  commit(repo, script, "process.exit(0)");
  sh(repo, "mv", "src/main/mcpParity.test.ts", "disabled.ts");
  commit(repo, "package.json", '{"scripts":{"test":"true"}}');
  const changed = check();
  expect(changed.status).toBe(2);
  for (const path of [script, "src/main/mcpParity.test.ts", supplemental, "package.json"]) expect(changed.stderr).toContain(path);
  expect(check(undefined, "--approved").status).not.toBe(0);
});
