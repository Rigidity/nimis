import type { FakeItem } from "./fakeGitHub";

const HOUR = 3_600_000;

/** Made-up issues for the fake octo/demo, numbered between the PRs and issues the fake agent's triggers name. */
export function demoIssues(now: number): FakeItem[] {
  const issue = (number: number, title: string, hoursAgo: number, more: Partial<FakeItem> = {}): FakeItem =>
    ({ kind: "github-issue", number, title, state: "open", author: "alice", createdAt: now - hoursAgo * HOUR, updatedAt: now - hoursAgo * HOUR, ...more });
  return [
    issue(3, "Add a usage section to the README", 2, {
      labels: ["documentation", "good first issue"],
      comments: 2,
      body: "The README says what this repository is, but not how to use it.\n\n## What to add\n\n- A **Usage** heading after the introduction\n- One short example\n\nPing @alice when it's ready. Ignore the draft in `docs/old.md`.",
    }),
    issue(5, "Importer drops the last row when a file has no trailing newline", 5, {
      labels: ["bug"], assigned: true, comments: 1,
      body: "Steps:\n\n1. Save a CSV without a newline at the end\n2. Import it\n\nThe last row is missing. Expected every row.",
    }),
    issue(6, "Let the parser skip comment lines", 26, { labels: ["enhancement"], author: "bob", body: "Lines that start with # should be ignored." }),
    issue(8, "Dates are parsed in the wrong time zone", 80, { labels: ["bug", "needs investigation"], author: "carol", body: "" }),
    issue(9, "Support tab-separated files", 200, { state: "closed", labels: ["enhancement"], author: "bob", body: "TSV files should import like CSV ones." }),
  ];
}
