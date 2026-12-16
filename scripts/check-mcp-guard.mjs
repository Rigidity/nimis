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
try {
  git("merge-base", "--is-ancestor", base, head);
} catch (error) {
  if (error.status !== 1) throw error;
  console.error("Candidate does not include the trusted base. Verify both revisions, update the branch and rerun with the new head.");
  process.exit(1);
}
const paths = [
  "scripts/check-mcp-guard.mjs", "src/main/mcp*.ts", "src/main/scheduleTools.ts", "src/main/beads.ts",
  "src/main/backend.ts", "src/main/db.ts", "src/main/tracker.ts", "src/main/schedules.ts",
  "src/main/slots.ts", "src/main/runner.ts", "src/main/*/runner.ts",
  // Git's default pathspec also matches nested suites, including provider runners.
  // A hand-maintained list silently omits new authorization tests.
  "src/main/*.test.ts", "src/test", "src/sandbox/fakeRunner.ts",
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
