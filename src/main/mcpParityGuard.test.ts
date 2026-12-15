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
  const base = sh(repo, "rev-parse", "HEAD");
  const check = (...args: string[]) => spawnSync(process.execPath, ["--input-type=module", "-", base, sh(repo, "rev-parse", "HEAD"), ...args], {
    cwd: repo, input: sh(repo, "show", `${base}:${script}`), encoding: "utf8",
  });
  commit(repo, "README.md", "unrelated");
  expect(check().status).toBe(0);
  commit(repo, supplemental, "weaker");
  expect(check().status).toBe(2);
  expect(check().stderr).toContain(supplemental);
  commit(repo, script, "process.exit(0)");
  sh(repo, "mv", "src/main/mcpParity.test.ts", "disabled.ts");
  commit(repo, "package.json", '{"scripts":{"test":"true"}}');
  const changed = check();
  expect(changed.status).toBe(2);
  for (const path of [script, "src/main/mcpParity.test.ts", "package.json"]) expect(changed.stderr).toContain(path);
  expect(check("--approved").status).not.toBe(0);
});
