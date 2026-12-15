// Run the copy from the trusted base, never the candidate's checker. No npm,
// checkout, candidate code, approval flag, or editable exception manifest.
import { execFileSync } from "node:child_process";

const [base, head] = process.argv.slice(2);
if (process.argv.length !== 4 || ![base, head].every(id => /^[a-f0-9]{40}$/.test(id))) {
  throw new Error("Expected trusted base and candidate commit SHAs.");
}
const git = (...args) => execFileSync("git", ["--no-replace-objects", ...args], { encoding: "utf8" });
for (const id of [base, head]) {
  if (git("cat-file", "-t", id).trim() !== "commit") throw new Error("Expected a commit.");
}
git("merge-base", "--is-ancestor", base, head);
const paths = [
  "scripts/check-mcp-guard.mjs", "src/main/mcp*.ts", "src/main/scheduleTools.ts", "src/main/beads.ts",
  ...["assistant", "beads", "codeLookup", "proactive", "relaunchTool", "rotation", "schedules",
    "scheduleTools", "tracker", "watches", "workerSettlement"].map(name => `src/main/${name}.test.ts`),
  "src/test/setup.ts", "src/test/helpers.ts", "src/sandbox/fakeRunner.ts",
  "package.json", "vitest.config.*", "renderer.vite.ts", "tsconfig.node.json",
  "AGENTS.md", "CLAUDE.md", "MCP-PARITY.md", ".claude/skills/review-loop", ".github",
];
const changed = git("diff", "--no-ext-diff", "--no-renames", "--name-only", "-z", base, head, "--", ...paths)
  .split("\0").filter(Boolean);
if (changed.length) {
  console.error(`MCP parity guard review required for ${base} -> ${head}`);
  for (const file of changed) console.error(JSON.stringify(file));
  console.error("Check for lost coverage or exceptions. Any weakening requires the user's explicit informed acceptance for this revision. See MCP-PARITY.md.");
  process.exitCode = 2;
}
