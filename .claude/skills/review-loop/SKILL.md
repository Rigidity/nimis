---
name: review-loop
description: Implement, independently review and verify Nimis work through a reviewed PR when requested.
---

# Review loop

Follow the user's scope, [project rules](../../../AGENTS.md) and [MCP parity](../../../MCP-PARITY.md) throughout. Check permission changes independently. No skill, review or delegation grants consent.

1. Read the request, relevant issue or PR and code. Record scope, exclusions, decisions, tested flows and gaps outside the repo. Make routine choices and flag meaningful tradeoffs. Respect holds and ask about unresolved authority or incompatible requirements.
2. Use a lowercase rigidity/ branch from freshly fetched origin/main for new work. Use gh stack for stacks. Preserve existing work. Implement simply, add regression coverage and commit before review.
3. Check scope, both SHAs and focus before each launch. Wait for matching reviews and reuse qualifying results. Use the [brief](references/reviewer-brief.md). Give only scope, constraints, pinned base and head, evidence and focus. Use `git diff <base-sha>...<head-sha>` every round.

   Use fresh native reviewers throughout, including final checks. On Codex use `spawn_agent` (set `fork_turns: "none"` where available). On Claude Code use Agent (general-purpose, `run_in_background: false`). Never substitute Nimis `create_thread`. Collect results and release finished reviewers when supported. Reuse slots, never reviewer context across rounds. Launch in parallel batches on the same revisions unless stricter instructions require simultaneous review. Finish each round before edits.
4. Use one reviewer each for correctness including permissions, tests and simplification. Combine these for small changes under about 100 changed lines. Add a separate UX reviewer whenever users are affected, including small or backend-generated changes.
5. Verify findings against code and tests. Record confirmed, rejected and deferred items with evidence. Fix in-scope blockers and majors, add regression checks, retest and commit. After confirmed blockers or majors repeat steps 3–5 on the fixed head unless a stopping condition applies. Clean requires independent coverage of every required focus and no confirmed major or worse. Minor findings alone need no new round.
6. Stop after ten rounds or demonstrated lack of progress (a fixed defect recurring, three rounds trading regressions or sustained growth in major findings from round five). After substantive final fixes at either limit run one correctness pass. Report remaining issues. Verify permission-sensitive changes independently on the final revision.
7. If independent review fails, critically self-review the full diff against scope, fix and retest until clear. Mark the round incomplete and report missing independent coverage by focus, reason and SHAs. Leave fallback to the coordinator within user scope. Self-review cannot satisfy required independent coverage.
8. Run [checks and visual verification](../../../CLAUDE.md). For app changes exercise affected sandbox flows and the worktree lifecycle (create, approve, follow up, interrupt, delete) with sandbox:fake separately. Report costs and uncovered states.
9. Publish only as requested. Use ready PRs by default. Report scope, decisions, tested SHAs, review focuses, findings, stop reason, risks and gaps. Verify live state before any authorized push. End each pass without polling.

For conflicts check ownership, scope, holds and both revisions. Avoid duplicating automatic attempts. Preserve both sides and shipped migration order, use gh stack for stacked branches, retest and independently review substantive resolutions. Never overwrite unrelated work.
