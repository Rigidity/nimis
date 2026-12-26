---
name: review-loop
description: Implement and independently review a Nimis change through a verified PR when requested.
---

# Review loop

Read the request and code. Record scope, decisions and verification gaps. Follow [project rules](../../../AGENTS.md) and [MCP parity](../../../MCP-PARITY.md) throughout.

For new work use a lowercase rigidity/ branch from freshly fetched origin/main and gh stack for stacks. Implement simply, add regression coverage and commit before review.

## Review

Use three parallel reviewers for correctness, tests and simplification. For small diffs (roughly under 100 changed lines), one reviewer covers all three. Include user experience in correctness and verify the evidence in tests.

Before round one decide which special focuses the work needs, record them with the scope and launch them alongside the usual reviewers. Changes to permissions or privacy need security. Features people interact with need usability. Repeat them every round like any required focus. If a need only becomes clear later, add the focus then. On small diffs the one reviewer covers them too.

Before each launch check scope, both SHAs and focus. Wait for matching work and reuse valid results. Give fresh reviewers only the [brief](references/reviewer-brief.md), scope, constraints, evidence, focus and pinned revisions. Review the full `git diff <base-sha>...<head-sha>` every round.

Use Codex `spawn_agent` (set `fork_turns: "none"` where available) or Claude Code Agent (general-purpose, `run_in_background: false`). Never substitute Nimis `create_thread`. Collect results and release finished reviewers when supported. Reuse slots, never reviewer context across rounds. Work in parallel batches on the same revisions unless stricter instructions require simultaneous review. Finish the round before edits.

## Verify and stop

Check findings against code or tests. Record rejections and deferrals with evidence. Fix confirmed blockers and majors in scope, cover regressions, retest and commit. Repeat review on the fixed head after blockers or majors unless a limit applies.

- **Clean** requires independent coverage of every required focus and no confirmed blocker or major. Fix confirmed minors and retest before stopping. Verify permission-sensitive changes independently on the final revision.
- **Stalled or capped** — Stop if fixes cycle or after ten rounds unless the user sets another limit. After substantive final fixes at either limit run one native correctness pass, address findings and hand remaining work to the coordinator or user.
- **Incomplete** — If native review fails, report missing independent coverage by focus, reason and SHAs. Critically self-review the full diff, fix and retest until clear. Leave fallback to the coordinator. Self-review cannot clear independent gates.

Run [checks and visual verification](../../../CLAUDE.md). Exercise affected app flows and the worktree lifecycle separately in sandbox:fake. A request to make a PR includes pushing its branch and opening or updating it, including when delegated. Default to ready PRs. Report decisions, tested revisions, coverage, findings, stop reason, costs, gaps and who will follow CI and feedback.

For conflicts verify the live PR and revisions. Avoid duplicate automation. Preserve both sides and shipped migration order, retest and get independent review of substantive resolutions.
